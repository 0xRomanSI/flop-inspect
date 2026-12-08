// Regression tests for the nine findings of the independent v0.4.1 review (4 high, 5 medium).
// The escrow-census findings (H1, H2, M1 in the census) are covered in escrow.test.mjs and
// census-counterexamples.test.mjs; this file covers the channel, wallet, terminal, block and offer paths.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { getProfile } from '../src/profiles.mjs';
import { createFixtureProvider, extractTerminalProof, resolveCensusBlock } from '../src/chain.mjs';
import { classifyChannel } from '../src/channel-classify.mjs';
import { checkChannel } from '../src/checks/channel.mjs';
import { checkWallet } from '../src/checks/wallet.mjs';
import { checkOffers, modelIdentityCheck, runtimeCompatibility, sdkTurnTariff } from '../src/checks/offers.mjs';
import { assessPreflight } from '../src/checks/preflight.mjs';
import { checkNetwork } from '../src/checks/network.mjs';
import { TransportReadError } from '../src/net.mjs';
import { checkEscrow } from '../src/checks/escrow.mjs';
import { buildReport, exitCodeForReport } from '../src/model.mjs';

const profile = getProfile('testnet');
const base = JSON.parse(readFileSync(new URL('./fixtures/stuck-channel-and-vouchers.json', import.meta.url), 'utf8'));
const AGENT = '5CmWtLpjZ1vAa2aE3zyYA2Urtc7oDWFHaV4gteXcXbvM5hcj';
const MINER = '5DUKcejgUuKr3HYXepQAVHw5DGLdgxZNcVnMM3mhcERnasJ7';
const SETTLING = '0x' + 'ab'.repeat(32);
const ESCROW = '3500000000000000000';
const codes = result => result.findings.map(f => f.code);

// Fixture head is 560000. A Settling channel with the given challenge end, plus gating-map contents.
function settlingFixture({ challengeEnd = '559990', auxiliary = {}, lookupStatus = {}, escrow = ESCROW } = {}) {
  const data = structuredClone(base);
  data.channels[SETTLING] = { state: 'Settling', agent: AGENT, miner: MINER, openedAt: '558000', maxDuration: '1200',
    escrow, challengeEnd };
  data.census = { auxiliary, lookupStatus };
  data.http['https://testnet.flopscan.io/api/compute-channels'].data.data = [{ channelId: SETTLING, status: 'Settling' }];
  return data;
}

// H3: a known-open dispute must not be reported as finalize-eligible by `channel` or `wallet`.
test('H3: a Settling channel past challengeEnd with an open dispute is disputed in channel and wallet', async () => {
  const data = settlingFixture({ auxiliary: {
    settlementTariffPay: { [SETTLING]: '1000' },
    disputes: { [SETTLING]: { respondBy: '560050', awaiting: 'miner' } } } });
  const provider = createFixtureProvider(data, { profile });
  const channel = await checkChannel({ provider, profile, channelId: SETTLING });
  assert.ok(codes(channel).includes('CHANNEL_DISPUTED'));
  assert.ok(!codes(channel).includes('CHANNEL_SETTLING_FINALIZE_ELIGIBLE'));
  assert.equal(channel.data.channel.classification.authorization, 'none');
  const wallet = await checkWallet({ provider, profile, address: AGENT });
  assert.ok(codes(wallet).includes('WALLET_HAS_DISPUTED_CHANNELS'));
  assert.ok(!codes(wallet).includes('WALLET_HAS_STUCK_CHANNELS'));
  const row = wallet.data.wallet?.channels?.verifiedActiveOrStuck?.[0] ?? wallet.data.channels.verifiedActiveOrStuck[0];
  assert.deepEqual([row.class, row.pastDue, row.gatesBlock], ['disputed_pending', false, '560000']);
});

// H3 (gate evidence): a failed dispute read never counts as absence in channel or wallet.
test('H3: an unreadable dispute gate yields CHANNEL_RECOVERY_UNVERIFIED and no stuck-channel claim', async () => {
  const data = settlingFixture({ auxiliary: { settlementTariffPay: { [SETTLING]: '1000' } },
    lookupStatus: { disputes: 'failed' } });
  const provider = createFixtureProvider(data, { profile });
  const channel = await checkChannel({ provider, profile, channelId: SETTLING });
  assert.ok(codes(channel).includes('CHANNEL_RECOVERY_UNVERIFIED'));
  assert.ok(!codes(channel).includes('CHANNEL_SETTLING_FINALIZE_ELIGIBLE'));
  const wallet = await checkWallet({ provider, profile, address: AGENT });
  assert.ok(codes(wallet).includes('WALLET_CHANNEL_ELIGIBILITY_UNVERIFIED'));
  assert.ok(!codes(wallet).includes('WALLET_HAS_STUCK_CHANNELS'));
});

// H3 (deadline equality): finalize is admissible at B >= challengeEnd (SDK oldChannelAction).
test('H3: finalize eligibility starts at head == challengeEnd, not one block later', async () => {
  const at = await checkChannel({ provider: createFixtureProvider(settlingFixture({ challengeEnd: '560000',
    auxiliary: { settlementTariffPay: { [SETTLING]: '1000' } } }), { profile }), profile, channelId: SETTLING });
  assert.ok(codes(at).includes('CHANNEL_SETTLING_FINALIZE_ELIGIBLE'));
  const before = await checkChannel({ provider: createFixtureProvider(settlingFixture({ challengeEnd: '560001',
    auxiliary: { settlementTariffPay: { [SETTLING]: '1000' } } }), { profile }), profile, channelId: SETTLING });
  assert.ok(codes(before).includes('CHANNEL_SETTLING_CHALLENGE'));
  // The other deadlines stay strict: timeout and expire_force_open need B > deadline.
  const open = { state: 'Open', openedAt: 100n, maxDuration: 50n, escrow: 1n };
  const all = { toplocEscalations: { status: 'absent' }, disputes: { status: 'absent' }, forwardPositions: { status: 'absent' } };
  assert.equal(classifyChannel(open, 150n, all).cls, 'open_active');
  assert.equal(classifyChannel(open, 151n, all).cls, 'open_timeout_eligible');
});

// M1: the posted tariff is gross; a tariff above the escrow is contradictory, never capped.
test('M1: finalize-eligible amounts are gross, and a tariff above the escrow is not capped', async () => {
  const ok = await checkChannel({ provider: createFixtureProvider(settlingFixture({
    auxiliary: { settlementTariffPay: { [SETTLING]: '1000' } } }), { profile }), profile, channelId: SETTLING });
  const cls = ok.data.channel.classification;
  assert.equal(cls.tariffGrossRaw, '1000');
  assert.equal(cls.tariffKind, 'gross_posted_tariff');
  assert.equal(cls.unusedEscrowGrossRaw, (BigInt(ESCROW) - 1000n).toString());
  const over = await checkChannel({ provider: createFixtureProvider(settlingFixture({ escrow: '500',
    auxiliary: { settlementTariffPay: { [SETTLING]: '1000' } } }), { profile }), profile, channelId: SETTLING });
  assert.ok(codes(over).includes('CHANNEL_SETTLEMENT_STATE_CONTRADICTORY'));
  assert.doesNotMatch(JSON.stringify(over.data), /"unusedEscrowGrossRaw":"0"|capped/);
});

// H4: the Settled event carries no refund field, so the refund is unknown, not zero.
test('H4: a Settled event yields a null refund with basis not_in_event', async () => {
  const ID = '0x' + '22'.repeat(32);
  const block = [{ tx: '0x' + 'cd'.repeat(32), pallet: 'computeChannel', height: 557000, events: [
    { name: 'system.ExtrinsicSuccess', args: [] },
    { name: 'computeChannel.Settled', args: [ID, '60', '0', '4', false] }] }];
  const proof = extractTerminalProof(block, ID, null, null);
  assert.equal(proof.outcome, 'settled');
  assert.equal(proof.minerPaid, 60n);
  assert.equal(proof.refunded, null);
  const data = structuredClone(base);
  data.blocks['557000'] = block;
  const result = await checkChannel({ provider: createFixtureProvider(data, { profile }), profile, channelId: ID, atBlock: 557000n });
  assert.equal(result.data.terminalProof.refundAmountBasis, 'not_in_event');
  assert.equal(result.data.terminalProof.refundedFlop ?? null, null);
});

// M2: a transport failure while reading the pinned header stays a failed read, not BLOCK_UNKNOWN.
test('M2: a failed pinned-header read is rethrown; only a null header is an unknown block', async () => {
  const hash = '0x' + '77'.repeat(32);
  const api = { rpc: { chain: {
    getBlockHash: async () => ({ toHex: () => hash }),
    getHeader: async () => { throw new Error('unreachable: raw read decides first'); } } } };
  const snap = { finalizedNumber: 1000n, finalizedHash: '0x' + '00'.repeat(31) + '01' };
  const timeout = new TransportReadError('RPC request timed out', 'RPC_TIMEOUT');
  await assert.rejects(resolveCensusBlock(api, snap, { atBlock: 900n, send: async () => { throw timeout; } }),
    error => error === timeout && error.code !== 'BLOCK_UNKNOWN');
  await assert.rejects(resolveCensusBlock(api, snap, { atBlock: 900n, send: async () => null }),
    error => error.code === 'BLOCK_UNKNOWN');
});

test('M2: a census whose pinned-header read times out exits 3 and is never BLOCK_UNKNOWN', async () => {
  const provider = createFixtureProvider(structuredClone(base), { profile });
  provider.getChannelCensus = async () => { throw new TransportReadError('RPC request timed out', 'RPC_TIMEOUT'); };
  const result = await checkEscrow({ provider, maxRecords: 10, atBlock: 559000n });
  assert.ok(!codes(result).includes('ESCROW_CENSUS_BLOCK_REJECTED'));
  assert.ok(result.errors.some(error => error.fatal && error.source === 'escrowCensus'));
  assert.equal(exitCodeForReport(buildReport({ command: 'escrow', network: 'testnet', ...result })), 3);
});

// M3: exact signed-model precision against the trusted catalog identity, plus runtime gates.
test('M3: a precision or model-hash mismatch blocks; a missing identity stays unverified', () => {
  const modelHash = new Uint8Array(32).fill(0xbb);
  const pricing = { directIdentityFromCatalog: () => ({ modelHash, precision: 3 }) };
  const offer = { modelHash: '0x' + 'bb'.repeat(32), precision: 2 };
  assert.deepEqual(modelIdentityCheck(offer, {}, pricing), { status: 'precision_mismatch', catalogPrecision: 3 });
  assert.equal(modelIdentityCheck({ ...offer, precision: 3 }, {}, pricing).status, 'matches');
  assert.equal(modelIdentityCheck({ ...offer, modelHash: '0x' + 'cc'.repeat(32), precision: 3 }, {}, pricing).status,
    'model_hash_mismatch');
  assert.equal(modelIdentityCheck({ ...offer, precision: undefined }, {}, pricing).status, 'unverified');
  assert.equal(modelIdentityCheck(offer, null, pricing).status, 'unverified');
});

test('M3: an unlisted spec or a different transaction version is unsupported and blocks preflight', async () => {
  const supported = [1014047];
  assert.equal(runtimeCompatibility({ specName: 'flop-testnet', specVersion: 1014047, transactionVersion: 2 }, profile, supported).status, 'supported');
  assert.equal(runtimeCompatibility({ specName: 'flop-testnet', specVersion: 1014047, transactionVersion: 3 }, profile, supported).status, 'unsupported');
  assert.equal(runtimeCompatibility({ specName: 'flop-testnet', specVersion: 1014048, transactionVersion: 2 }, profile, supported).status, 'unsupported');
  assert.equal(runtimeCompatibility({ specName: 'flop-testnet', specVersion: null, transactionVersion: 2 }, profile, supported).status, 'unknown');
  const runtimeGate = runtimeCompatibility({ specName: 'flop-testnet', specVersion: 1014047, transactionVersion: 3 }, profile, supported);
  const offer = { estimatedEscrowRaw: '50', openFeeRaw: '10', tariff: { kind: 'envelope_bound' },
    admission: 'passes_sampled_chain_checks', serviceReadiness: 'unverified' };
  const result = await assessPreflight({ provider: {}, offers: [offer], runtimeGate });
  assert.equal(result.data.preflight.status, 'blocked');
  assert.ok(result.data.preflight.blockReasons.includes('runtime_unsupported_by_sdk'));
  assert.equal(result.data.preflight.spendAuthorization, 'none');
});

test('M3: the offers check reports an unsupported transaction version and blocks admission', async () => {
  const data = JSON.parse(readFileSync(new URL('./fixtures/near-zero-offer.json', import.meta.url), 'utf8'));
  data.chain.transactionVersion = 3;
  const result = await checkOffers({ provider: createFixtureProvider(data, { profile }), profile });
  assert.ok(codes(result).includes('OFFER_RUNTIME_UNSUPPORTED'));
  assert.equal(result.data.offersSummary.runtimeGate.status, 'unsupported');
  assert.ok(result.data.offers.every(offer => offer.admission === 'blocked' && offer.runtimeSupported === false));
});

// M4: the SDK bound covers the serialized envelope that was priced, not "any prompt of that length".
test('M4: equal-length content can serialize larger, so the bound is scoped to its envelope', async () => {
  const { computeChannel: sdk } = await import('@flop-labs/sdk');
  const envelope = content => ({ version: sdk.CHAT_TURN_VERSION, model: 'm', messages: [{ role: 'user', content }], max_tokens: 64 });
  const plain = sdk.encodeChatTurnEnvelope(envelope('x'.repeat(256))).length;
  const escaped = sdk.encodeChatTurnEnvelope(envelope('"'.repeat(256))).length;
  assert.ok(escaped > plain, `JSON escaping grows the envelope (${escaped} > ${plain})`);
  const tariff = sdkTurnTariff({ pricing: null });
  assert.equal(tariff.kind, 'unknown');
  const source = readFileSync(new URL('../src/checks/offers.mjs', import.meta.url), 'utf8');
  assert.match(source, /contentShape: 'ascii_x_repeated'/);
  assert.match(source, /scope: 'this serialized request only'/);
  assert.doesNotMatch(source, /'upper_bound'/);
});

// M5: interior page failures are counted and the page budget is global across feeds and models.
const MAILBOX = 'https://mailbox.testnet.flop.network/api/session-offers';
function offerRows(count) {
  const data = JSON.parse(readFileSync(new URL('./fixtures/near-zero-offer.json', import.meta.url), 'utf8'));
  const [template] = data.http[MAILBOX].data.data;
  return { data, rows: Array.from({ length: count }, (_, i) => ({ ...template, endpoint: undefined,
    offer: { ...template.offer, nonce: String(1000 + i) } })) };
}
function feedProvider(data, serve) {
  const provider = createFixtureProvider(data, { profile });
  const fetchJson = provider.fetchJson.bind(provider);
  return { ...provider, async fetchJson(url, options) {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith('/api/session-offers')) return serve(parsed, url);
    return fetchJson(url, options);
  } };
}

test('M5: a failed interior page is counted and the scan is not complete', async () => {
  const { data, rows } = offerRows(101);
  const provider = feedProvider(data, (parsed, url) => {
    const offset = Number(parsed.searchParams.get('offset') ?? 0);
    if (offset === 50) throw new TransportReadError('Endpoint request failed', 'HTTP_FAILED');
    return { url, status: 200, ok: true, data: { data: rows.slice(offset, offset + 50),
      pagination: { total: rows.length, limit: 50, offset, hasMore: offset + 50 < rows.length } } };
  });
  const result = await checkOffers({ provider, profile });
  const summary = result.data.offersSummary;
  assert.equal(summary.failedPages, 1);
  assert.equal(summary.scanComplete, false);
  assert.equal(summary.rowsScanned, 51);
  assert.ok(result.errors.some(error => /offsets 50/.test(error.message)));
});

test('M5: three feeds by four model hashes never exceed the global page budget', async () => {
  const { data, rows } = offerRows(1);
  let requests = 0;
  const provider = feedProvider(data, (parsed, url) => {
    requests += 1;
    return { url, status: 200, ok: true, data: { data: rows, pagination: { total: 1, limit: 50, offset: 0, hasMore: false } } };
  });
  const feeds = ['https://a.example.org', 'https://b.example.org', 'https://c.example.org'];
  const result = await checkOffers({ provider, profile, indexers: feeds,
    modelFilter: '0x' + 'bb'.repeat(32) });
  assert.ok(requests <= 8);
  const many = await checkOffers({ provider: feedProvider(data, (parsed, url) => {
    requests += 1;
    return { url, status: 200, ok: true, data: { data: rows, pagination: { total: 1, limit: 50, offset: 0, hasMore: false } } };
  }), profile, indexers: Array.from({ length: 12 }, (_, i) => `https://f${i}.example.org`) });
  const summary = many.data.offersSummary;
  assert.ok(summary.pagesRequested <= summary.pageBudget);
  assert.equal(summary.skippedTasks.length, 4);
  assert.equal(summary.scanComplete, false);
  assert.ok(codes(many).includes('OFFER_SCAN_BUDGET_EXHAUSTED'));
  assert.ok(result.data.offersSummary.pagesRequested <= 8);
});

// Documentation contradiction fixed in code: a stale head is not attributed to the upstream.
test('a stale finalized-head timestamp has an unknown origin', async () => {
  const provider = createFixtureProvider(structuredClone(base), { profile });
  const result = await checkNetwork({ provider, profile, now: base.chain.timestampMs + 10 * 60_000, includeServices: false });
  const stale = result.findings.find(f => f.code === 'HEAD_TIMESTAMP_STALE');
  assert.equal(stale?.origin, 'unknown');
});
