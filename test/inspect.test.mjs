import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { u8aToHex } from '@polkadot/util';
import { sr25519PairFromSeed, sr25519Sign } from '@polkadot/util-crypto';
import * as sdk from '@flop-labs/sdk';
import { getProfile } from '../src/profiles.mjs';
import { createFixtureProvider } from '../src/chain.mjs';
import { readPublicSnapshot, comparePublicFinality } from '../src/public-chain.mjs';
import { checkNetwork } from '../src/checks/network.mjs';
import { checkOffers } from '../src/checks/offers.mjs';
import { assessPreflight } from '../src/checks/preflight.mjs';
import { verifyReceiptEvidence, verifyCheckpointEvidence } from '../src/checks/evidence.mjs';

const profile = getProfile();
const hash = byte => '0x' + byte.repeat(32);
const fixturePath = fileURLToPath(new URL('./fixtures/near-zero-offer.json', import.meta.url));
const fixture = () => JSON.parse(readFileSync(fixturePath, 'utf8'));

function mockRpc({ head = '0x64', headHash = hash('ab'), blocks = {} } = {}) {
  const calls = [];
  return { calls, async send(method, params = []) {
    calls.push([method, params]);
    if (method === 'chain_getBlockHash') return params[0] === 0 ? profile.genesisHash : blocks[params[0]];
    if (method === 'chain_getFinalizedHead') return headHash;
    if (method === 'chain_getHeader') return { number: params.length ? head : '0x66' };
    if (method === 'system_chain') return 'FLOP Testnet';
    if (method === 'state_getRuntimeVersion') return { specName: 'flop-testnet', specVersion: 1014047, transactionVersion: 2 };
    if (method === 'state_getStorage') {
      if (params[0].startsWith('0xf0c365')) return '0x7856341200000000';
      return null;
    }
    throw new Error('Unsupported runtime or metadata call');
  } };
}

test('light RPC reads the runtime and timestamp without metadata and compares a common finalized block', async () => {
  const primary = mockRpc({ blocks: { 99: hash('aa') } });
  const snapshot = await readPublicSnapshot(primary, profile);
  assert.equal(snapshot.finalizedNumber, 100n);
  assert.equal(snapshot.specVersion, 1014047);
  assert.equal(snapshot.timestampMs, 0x12345678);
  const peer = mockRpc({ head: '0x63', headHash: hash('aa') });
  const agreement = await comparePublicFinality(primary, peer, snapshot, profile);
  assert.deepEqual(agreement, { status: 'agree', commonBlock: '99', primaryFinalized: '100',
    peerFinalized: '99', authenticatedFinality: false });
  assert.equal((await comparePublicFinality(primary,
    mockRpc({ head: '0x63', headHash: hash('ee') }), snapshot, profile)).status, 'diverge');
  assert.equal(primary.calls.some(([method]) => method === 'state_getMetadata' || method === 'state_call'), false);
});

test('RPC failure preserves gateway and indexer observations', async () => {
  const data = fixture();
  data.chain.rpcUnavailable = true;
  data.http['/health'] = { data: { status: 'ok', network: { observed_genesis_hash: profile.genesisHash } } };
  data.http['/v1/models'] = { data: { data: [] } };
  const provider = createFixtureProvider(data, { profile });
  const result = await checkNetwork({ provider, profile, light: true });
  assert.equal(result.data.gateway.genesisMatches, true);
  assert.equal(result.data.indexers[0].healthy, true);
  assert.ok(result.errors.some(error => error.source === 'rpc' && error.fatal));
  const offers = await checkOffers({ provider, profile });
  assert.equal(offers.data.offers[0].fresh, null);
  assert.equal(offers.data.offers[0].admission, 'unconfirmed');
});

test('catalog, fixture listing and independently verified offers retain separate counts', async () => {
  const data = fixture();
  const [row] = data.http['https://mailbox.testnet.flop.network/api/session-offers'].data.data;
  data.http['https://gateway.testnet.flop.network/v1/models'] = { data: { data: [
    { id: 'one', 'x-flop': { model_hash: row.offer.modelHash } },
    { id: 'two', 'x-flop': { model_hash: hash('aa') } },
  ] } };
  const result = await checkOffers({ provider: createFixtureProvider(data, { profile }), profile });
  assert.equal(result.data.market.models[0].sampled, 1);
  assert.equal(result.data.market.models[0].signaturesVerified, 0);
  assert.equal(result.data.market.models[1].sampled, 0);
});

test('preflight uses separate budget, wallet preservation and quoted-fee gates', async () => {
  const provider = { getWalletState: async () => ({ spendable: 100n, free: 100n }),
    getExistentialDeposit: async () => 10n,
    getFeeQuote: async () => 0n };
  const offer = { estimatedEscrowRaw: '70', openFeeRaw: '15', tariffEstimateRaw: '60', tariff: { kind: 'envelope_bound' },
    admission: 'passes_sampled_chain_checks', serviceReadiness: 'unverified' };
  const run = (offers, budgetFlop = '0.000000000000000085') => assessPreflight({ provider, offers, budgetFlop, address: 'sample' });
  assert.equal((await run([offer])).data.preflight.status, 'scenario_within_wallet');
  assert.equal((await run([offer], '0.000000000000000084')).data.preflight.status, 'blocked');
  assert.equal((await run([{ ...offer, openFeeRaw: '25' }], '1')).data.preflight.candidates[0].walletCanCover, false);
  assert.equal((await run([{ ...offer, openFeeRaw: null }])).data.preflight.status, 'inconclusive');
});

test('fee congestion never blocks preflight; only untrustworthy chain state does', async () => {
  const provider = { getWalletState: async () => ({ spendable: 100n, free: 100n }), getExistentialDeposit: async () => 10n,
    getFeeQuote: async () => 0n };
  const offer = { estimatedEscrowRaw: '70', openFeeRaw: '15', tariff: { kind: 'envelope_bound' },
    admission: 'passes_sampled_chain_checks', serviceReadiness: 'unverified' };
  const congested = [{ code: 'FEE_CONGESTION_HIGH', severity: 'fail' }];
  const result = await assessPreflight({ provider, offers: [offer], address: 'sample', networkFindings: congested });
  assert.equal(result.data.preflight.status, 'scenario_within_wallet');
  assert.equal(result.data.preflight.feeCongestion, 'high');
  assert.ok(result.findings.some(f => f.code === 'PREFLIGHT_FEES_CONGESTED' && f.severity === 'info'));
  const down = await assessPreflight({ provider, offers: [offer], address: 'sample',
    networkFindings: [{ code: 'RPC_UNAVAILABLE', severity: 'fail' }] });
  assert.deepEqual([down.data.preflight.status, down.data.preflight.blockReasons], ['blocked', ['network:RPC_UNAVAILABLE']]);
});

test('estimate mode prices candidates without reading any wallet', async () => {
  let walletReads = 0;
  const provider = { getWalletState: async () => { walletReads++; return null; }, getExistentialDeposit: async () => { walletReads++; return 0n; } };
  const offers = [
    { estimatedEscrowRaw: '900', openFeeRaw: '10', tariff: { kind: 'envelope_bound' }, admission: 'passes_sampled_chain_checks', slug: 'b' },
    { estimatedEscrowRaw: '500', openFeeRaw: '10', tariff: { kind: 'envelope_bound' }, admission: 'passes_sampled_chain_checks', slug: 'a' },
    { estimatedEscrowRaw: '100', openFeeRaw: '10', tariff: { kind: 'unknown' }, admission: 'passes_sampled_chain_checks', slug: 'c' },
  ];
  const result = await assessPreflight({ provider, offers });
  assert.equal(walletReads, 0);
  assert.equal(result.data.preflight.mode, 'estimate');
  assert.equal(result.data.preflight.status, 'scenario_estimated');
  assert.deepEqual([result.data.preflight.cheapestTotalRaw, result.data.preflight.cheapestTotalKind], ['510', 'scenario_estimate']);
  assert.equal(result.data.preflight.candidates[2].totalKind, 'scenario_estimate');
  assert.ok(result.findings.some(f => f.code === 'PREFLIGHT_COST_ESTIMATE'));
  const none = await assessPreflight({ provider, offers: [offers[2]] });
  assert.equal(none.data.preflight.status, 'inconclusive');
});

test('the estimate command runs offline from a fixture without --address', () => {
  const run = spawnSync(process.execPath, [fileURLToPath(new URL('../bin/flop-inspect.mjs', import.meta.url)), 'estimate',
    '--fixture', fixturePath, '--output', 'agent'], { encoding: 'utf8' });
  const report = JSON.parse(run.stdout);
  assert.equal(report.command, 'estimate');
  assert.equal(report.data.preflight.mode, 'estimate');
  assert.equal(report.data.preflight.address, null);
});

test('offline receipt verifies the signed amounts and rejects a modified payload', async () => {
  await sdk.computeChannel.ready();
  // Synthetic test-only key. No live address, key file or network is involved.
  const pair = sr25519PairFromSeed(new Uint8Array(32).fill(17));
  const channel = new Uint8Array(32).fill(12);
  const root = new Uint8Array(32).fill(34);
  const sig = sr25519Sign(sdk.computeChannel.receiptMessage(channel, root, 10n, 99n), pair);
  const bundle = { agentPublicKey: u8aToHex(pair.publicKey), channelId: u8aToHex(channel), finalRoot: u8aToHex(root),
    aggregateGn: '10', payableRaw: '99', signature: u8aToHex(sig) };
  const result = await verifyReceiptEvidence(bundle);
  assert.equal(result.data.receipt.signatureValid, true);
  assert.equal(result.data.receipt.authenticatedFinality, false);
  assert.equal(result.data.receipt.channelKeyBound, false);
  assert.equal((await verifyReceiptEvidence({ ...bundle, payableRaw: '100' })).data.receipt.signatureValid, false);
});

test('checkpoint accepts trusted quorum and rejects an altered stake denominator or future height', async () => {
  await sdk.wsReady();
  const keys = [1, 2, 3, 4].map(n => sdk.authorityFromSeed(new Uint8Array(32).fill(n), 1n));
  const authorities = keys.map(key => ({ authorityId: u8aToHex(key.publicKey), stake: '1' }));
  const authoritySetHash = sdk.hashAuthoritySet(authorities.map(row => row.authorityId));
  const tuple = { version: sdk.WS_ARTIFACT_VERSION, genesisHash: profile.genesisHash,
    chainId: profile.chainId, blockNumber: 80, specVersion: 1014047, checkpointIndex: 1, blockTimeMs: 0,
    reason: 'interval', blockHash: hash('ee'), stateRoot: hash('ff'), authoritySetHash };
  const proof = sdk.buildCommitteeProof(sdk.encodeCheckpointTuple(tuple), keys, keys.slice(0, 3));
  const artifact = { ...tuple, proof };
  const anchor = { chainId: profile.chainId, authoritySetHash, authorities, referenceBlock: 90 };
  const verified = await verifyCheckpointEvidence(artifact, anchor, profile);
  assert.equal(verified.data.checkpoint.authenticatedFinality, true);
  assert.equal(verified.data.checkpoint.stateInclusionVerified, false);
  const altered = structuredClone(anchor);
  altered.authorities[3].stake = '3';
  assert.equal((await verifyCheckpointEvidence(artifact, altered, profile)).data.checkpoint.outcome, 'rejected');
  assert.equal((await verifyCheckpointEvidence(artifact, { ...anchor, referenceBlock: 79 }, profile)).data.checkpoint.outcome, 'rejected');
});

test('shareable CLI strips addresses, endpoints, identifiers and time while keeping a stable fingerprint', () => {
  const bin = fileURLToPath(new URL('../bin/flop-inspect.mjs', import.meta.url));
  const args = ['offers', '--fixture', fixturePath, '--budget', '0', '--output', 'agent'];
  const run = (...extra) => spawnSync(process.execPath, [bin, ...args, ...extra], { encoding: 'utf8' });
  const full = JSON.parse(run().stdout);
  const redacted = run('--redact');
  const report = JSON.parse(redacted.stdout);
  assert.equal(report.schema, 'flop-inspect/v1');
  assert.equal(report.fingerprint, full.fingerprint);
  assert.equal(report.redacted, true);
  assert.equal(report.checkedAt, null);
  assert.equal(redacted.status, 1);
  assert.doesNotMatch(redacted.stdout, /0x[a-f0-9]{64}|https?:\/\/|[1-9A-HJ-NP-Za-km-z]{45,}/i);
});
