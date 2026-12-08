// Regression cases for the independent review of v0.6.1 (FI-01 is in preflight.test.mjs).
// Each finding is exercised with the review's own inputs and a paired control case.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getProfile } from '../src/profiles.mjs';
import { createFixtureProvider, extractTerminalProof, locateTerminalBlock, resolveSpotPrice } from '../src/chain.mjs';
import { checkChannel } from '../src/checks/channel.mjs';
import { checkEscrow } from '../src/checks/escrow.mjs';
import { checkWallet } from '../src/checks/wallet.mjs';
import { checkRuntime } from '../src/checks/runtime.mjs';
import { checkNetwork, sdkOpenAdmission } from '../src/checks/network.mjs';
import { checkFaucet } from '../src/checks/faucet.mjs';
import { runtimeCompatibility, sdkTurnTariff } from '../src/checks/offers.mjs';
import { assessPreflight } from '../src/checks/preflight.mjs';
import { diagnoseErrorInput } from '../src/checks/diagnose.mjs';
import { checkpointDomainViolations, verifyCheckpointEvidence } from '../src/checks/evidence.mjs';
import { qualifyRuntime } from '../src/runtime-gate.mjs';
import { canonicalJson, TRUNCATED_MARKER } from '../src/format.mjs';
import { renderHumanReport } from '../src/render.mjs';
import { buildReport } from '../src/model.mjs';

const profile = getProfile('testnet');
const FLOP = 10n ** 18n;
const X = 10n ** 18n;
const BIN = fileURLToPath(new URL('../bin/flop-inspect.mjs', import.meta.url));
const ID = '0x' + 'ab'.repeat(32);
const AGENT = '5CmWtLpjZ1vAa2aE3zyYA2Urtc7oDWFHaV4gteXcXbvM5hcj';
const MINER = '5DUKcejgUuKr3HYXepQAVHw5DGLdgxZNcVnMM3mhcERnasJ7';

// Review FI-02 fixture: finalized block 100, one ordinary Open channel created at block 1 with duration
// 5 and 3 FLOP escrow, every gate read as absent.
function stuckChannel(runtime = {}) {
  return {
    checkedAt: '2026-12-08T00:00:00.000Z',
    chain: { genesisHash: profile.genesisHash, finalizedNumber: '100', bestNumber: '100', timestampMs: Date.parse('2026-12-08T00:00:00.000Z'),
      specName: 'flop-testnet', specVersion: 1014049, transactionVersion: 2, ...runtime },
    channels: { [ID]: { state: 'Open', agent: AGENT, miner: MINER, openedAt: '1', maxDuration: '5', escrow: String(3n * FLOP) } },
    feeQuoteRaw: { timeout: '1000' },
    http: { [`${profile.explorer}/api/compute-channels`]: { data: { data: [{ channelId: ID }] } } },
  };
}
const codes = result => result.findings.map(f => f.code);

test('FI-02: one runtime identity gate across runtime, channel, wallet, escrow and offers', async () => {
  const variants = {
    excluded_spec_1014048: { specVersion: 1014048 },
    wrong_spec_name: { specName: 'other-runtime' },
    wrong_transaction_version: { transactionVersion: 3 },
  };
  for (const [name, runtime] of Object.entries(variants)) {
    const provider = createFixtureProvider(stuckChannel(runtime), { profile });
    const rt = await checkRuntime({ provider, profile });
    assert.ok(codes(rt).some(code => ['RUNTIME_UNSUPPORTED_BY_SDK', 'RUNTIME_SPEC_NAME_MISMATCH'].includes(code)), name);
    const channel = await checkChannel({ provider, profile, channelId: ID });
    assert.ok(codes(channel).includes('CHANNEL_RUNTIME_NOT_QUALIFIED'), name);
    assert.ok(!codes(channel).includes('CHANNEL_STUCK_TIMEOUT_ELIGIBLE'), name);
    assert.equal(channel.data.channel.recoveryFeeQuote, undefined, name);
    assert.equal(channel.data.channel.runtimeGate.status, 'unsupported', name);
    const escrow = await checkEscrow({ provider, profile });
    const census = escrow.data.escrowCensus;
    assert.ok(codes(escrow).includes('ESCROW_RUNTIME_NOT_QUALIFIED'), name);
    assert.ok(!codes(escrow).includes('ESCROW_PAST_DEADLINE_CONDITION'), name);
    assert.equal(census.observed.fullAgentRefund.count, 0, name);
    assert.equal(census.observed.lockedCount, 0, name);
    assert.equal(census.observed.heldStatusUnknown.escrowRaw, String(3n * FLOP), name);
    assert.equal(census.totalsBasis, 'observed_complete_held_status_unknown_for_some', name);
    assert.equal(census.semanticBasis, 'raw_observation_only', name);
    const wallet = await checkWallet({ provider, profile, address: AGENT });
    assert.ok(!codes(wallet).includes('WALLET_HAS_STUCK_CHANNELS'), name);
    assert.ok(codes(wallet).includes('WALLET_CHANNELS_RUNTIME_NOT_QUALIFIED'), name);
    const gate = runtimeCompatibility(await provider.getSnapshot(), profile, [1014047, 1014049]);
    assert.equal(gate.status, 'unsupported', name);
  }
  // Control: the same records on a qualified runtime keep their v0.6.1 conclusions.
  const provider = createFixtureProvider(stuckChannel(), { profile });
  assert.ok(codes(await checkChannel({ provider, profile, channelId: ID })).includes('CHANNEL_STUCK_TIMEOUT_ELIGIBLE'));
  const escrow = await checkEscrow({ provider, profile });
  assert.ok(codes(escrow).includes('ESCROW_PAST_DEADLINE_CONDITION'));
  assert.equal(escrow.data.escrowCensus.observed.fullAgentRefund.escrowRaw, String(3n * FLOP));
  assert.equal(escrow.data.escrowCensus.totalsBasis, 'observed_complete');
  assert.ok(codes(await checkWallet({ provider, profile, address: AGENT })).includes('WALLET_HAS_STUCK_CHANNELS'));
});

test('FI-02: a runtime the SDK admits but whose layouts this release never verified is not interpreted', async () => {
  // A hypothetical future allowlist entry: offer admission follows the SDK, record semantics do not.
  const future = { specName: 'flop-testnet', specVersion: 1014050, transactionVersion: 2 };
  assert.equal(qualifyRuntime(future, profile, [1014050], { operation: 'offer_admission' }).status, 'supported');
  const gate = qualifyRuntime(future, profile, [1014050]);
  assert.equal(gate.status, 'unsupported');
  assert.deepEqual(gate.failedChecks, ['layoutQualified']);
  // 1014042 is qualified by the metadata comparison at the 1014042 -> 1014047 boundary.
  const provider = createFixtureProvider(stuckChannel({ specVersion: 1014042 }), { profile });
  assert.ok(codes(await checkChannel({ provider, profile, channelId: ID })).includes('CHANNEL_STUCK_TIMEOUT_ELIGIBLE'));
  // Missing observations are unknown, never supported.
  for (const runtime of [{}, { specName: 'flop-testnet', specVersion: 1014049 }, null]) {
    assert.equal(qualifyRuntime(runtime, profile, [1014049]).status, 'unknown');
  }
  assert.equal(qualifyRuntime({ specName: 'flop-testnet', specVersion: 1014049, transactionVersion: 2 }, profile, null).status, 'unknown');
});

test('FI-02: a pinned census is gated by the runtime at the pinned block, not the head', async () => {
  const data = stuckChannel();
  data.census = { blockHashes: { 90: '0x' + '90'.repeat(32) } };
  data.blockRuntimes = { 90: { specVersion: 1014048 } };
  const provider = createFixtureProvider(data, { profile });
  const pinned = await checkEscrow({ provider, profile, atBlock: 90n });
  assert.equal(pinned.data.escrowCensus.runtimeGate.status, 'unsupported');
  assert.equal(pinned.data.escrowCensus.runtimeGate.block, '90');
  assert.ok(!codes(pinned).includes('ESCROW_PAST_DEADLINE_CONDITION'));
  const head = await checkEscrow({ provider, profile });
  assert.ok(codes(head).includes('ESCROW_PAST_DEADLINE_CONDITION'));
});

test('FI-02: a closing event is decoded only under the runtime of its own block', async () => {
  const data = stuckChannel();
  data.channels[ID].state = 'Closed';
  data.terminalBlocks = { [ID]: '60' };
  data.blocks = { 60: [{ tx: '0x' + '01'.repeat(32), pallet: 'computeChannel', height: 60, events: [
    { name: 'computeChannel.TimedOutRefunded', args: [ID, String(3n * FLOP)] }, { name: 'system.ExtrinsicSuccess', args: [] }] }] };
  const qualified = await checkChannel({ provider: createFixtureProvider(data, { profile }), profile, channelId: ID });
  assert.ok(codes(qualified).includes('CHANNEL_REFUNDED_CONFIRMED'));
  data.blockRuntimes = { 60: { specVersion: 1014038 } };
  const old = await checkChannel({ provider: createFixtureProvider(data, { profile }), profile, channelId: ID });
  assert.ok(codes(old).includes('CHANNEL_TERMINAL_EVENT_NOT_INTERPRETED'));
  assert.ok(codes(old).includes('CHANNEL_CLOSED_OUTCOME_UNRESOLVED'));
  assert.equal(old.data.terminalProof, undefined);
});

// A synthetic chain for the closing-block search: spec versions by height, Closed from `closedFrom`.
function searchApi({ specs, closedFrom, head = 200 }) {
  const specAt = height => specs.filter(([from]) => height >= from).at(-1)[1];
  const hashOf = height => '0x' + height.toString(16).padStart(64, '0');
  const heightOf = hash => Number.parseInt(hash.slice(2), 16);
  const reads = { runtime: 0, storage: 0 };
  const api = {
    runtimeVersion: { specVersion: { toNumber: () => specAt(head) } },
    registry: { createLookupType: () => 'T', createType: (_type, raw) => ({ state: { type: raw } }) },
    query: { computeChannel: { channels: { key: () => '0xkey', creator: { meta: { type: { isMap: true, asMap: { value: 1 } } } } } } },
    rpc: {
      chain: { getBlockHash: async height => ({ toHex: () => hashOf(Number(height)), toString: () => hashOf(Number(height)), hash: hashOf(Number(height)) }) },
      state: {
        getRuntimeVersion: async hash => { reads.runtime++; return { specVersion: { toNumber: () => specAt(heightOf(hash.hash)) } }; },
        getStorage: async (_key, hash) => {
          reads.storage++;
          const height = heightOf(hash.hash);
          return { isNone: false, unwrap: () => height >= closedFrom ? 'Closed' : 'Open' };
        },
      },
    },
  };
  return { api, reads, head };
}

test('historical search: a runtime transition is crossed only within verified layouts', async () => {
  // Opened under 1014038 at block 10, upgraded to 1014042 at 50, closed at 70: found, from block 50.
  const a = searchApi({ specs: [[0, 1014038], [50, 1014042]], closedFrom: 70 });
  const found = await locateTerminalBlock(a.api, ID, 10n, 200n);
  assert.equal(found.block, 70n);
  assert.equal(found.qualifiedFrom, '51'); // block 51 is the first executed by 1014042
  // Closed before the first qualified block: explicitly unresolved, never decoded with the head layout.
  const b = searchApi({ specs: [[0, 1014038], [50, 1014042]], closedFrom: 30 });
  assert.deepEqual([(await locateTerminalBlock(b.api, ID, 10n, 200n)).reason], ['closed_before_qualified_history']);
  // An unverified layout between two verified ones stops the search.
  const c = searchApi({ specs: [[0, 1014047], [80, 1014048], [120, 1014049]], closedFrom: 150 });
  assert.equal((await locateTerminalBlock(c.api, ID, 10n, 200n)).reason, 'runtime_layout_unqualified');
  // Verified 1014047 -> 1014049 history decodes; equal versions at both ends need one runtime read.
  const d = searchApi({ specs: [[0, 1014047], [120, 1014049]], closedFrom: 150 });
  assert.equal((await locateTerminalBlock(d.api, ID, 10n, 200n)).block, 150n);
  const e = searchApi({ specs: [[0, 1014049]], closedFrom: 150 });
  assert.equal((await locateTerminalBlock(e.api, ID, 10n, 200n)).block, 150n);
  assert.equal(e.reads.runtime, 2); // first and last block of the range
  // An unqualified head runtime never decodes history.
  const f = searchApi({ specs: [[0, 1014048]], closedFrom: 150 });
  assert.equal((await locateTerminalBlock(f.api, ID, 10n, 200n)).reason, 'runtime_layout_unqualified');
});

test('FI-03: zero and absent chain prices never become a catalog-priced escrow bound', () => {
  const pricing = {
    CHAT_TURN_VERSION: 1,
    directModelFromCatalog: () => ({ price: {}, contextLength: 4096, maxOutputTokens: 64 }),
    worstCaseTurnGn: () => 114n,
    encodeChatTurnEnvelope: () => new Uint8Array(10),
  };
  const entry = { id: 'm', 'x-flop': { price_sources: [{ miner_address: MINER, flop_per_gn: '0.000000000000000001' }] } };
  const base = { pricing, entry, miner: MINER, basePerTurn: 1n, promptBytes: 2, maxTokens: 4, nowMs: 0 };
  const zero = sdkTurnTariff({ ...base, chainPricePerGn: 0n, priceResolution: resolveSpotPrice({ pinsPrice: true, marketPresent: true, pricePerGn: 0n }) });
  assert.equal(zero.kind, 'refused');
  const absent = sdkTurnTariff({ ...base, chainPricePerGn: null, priceResolution: resolveSpotPrice({ pinsPrice: true, marketPresent: false, pricePerGn: null }) });
  assert.equal(absent.kind, 'unknown');
  assert.equal(absent.reason, 'market_price_absent_unpredictable');
  assert.equal(absent.catalogScenario.qualifies, false);
  assert.equal(sdkTurnTariff({ ...base, priceResolution: null }).kind, 'unknown');
  // Controls: a positive market price and a runtime without pins (legacy rate 1) give a bound.
  const market = sdkTurnTariff({ ...base, chainPricePerGn: 7n, priceResolution: resolveSpotPrice({ pinsPrice: true, marketPresent: true, pricePerGn: 7n }) });
  assert.equal(market.kind, 'envelope_bound');
  assert.equal(market.valueRaw, 1n + 7n * 114n);
  const legacy = sdkTurnTariff({ ...base, priceResolution: resolveSpotPrice({ pinsPrice: false }) });
  assert.equal(legacy.kind, 'envelope_bound');
  assert.equal(legacy.priceSource, 'legacy_rate_runtime_without_pin');
  assert.equal(legacy.valueRaw, 115n);
});

test('FI-03: a refused chain price blocks the candidate and an unknown one cannot qualify it', async () => {
  const wallet = { getWalletState: async () => ({ spendable: 10n ** 30n, free: 10n ** 30n }), getExistentialDeposit: async () => 1n,
    getFeeQuote: async () => 1n };
  const offer = over => ({ estimatedEscrowRaw: '100', openFeeRaw: '10', serviceReadiness: 'unverified', ...over });
  const refused = await assessPreflight({ provider: wallet, address: 'sample',
    offers: [offer({ admission: 'blocked', tariff: { kind: 'refused' } })] });
  assert.equal(refused.data.preflight.status, 'blocked');
  const unknown = await assessPreflight({ provider: wallet, address: 'sample',
    offers: [offer({ admission: 'unconfirmed', tariff: { kind: 'unknown', reason: 'market_price_absent_unpredictable' } })] });
  assert.equal(unknown.data.preflight.status, 'inconclusive');
});

test('FI-04: the SDK fee ceiling is compared with the head observation, not the median', async () => {
  const run = async samples => {
    const provider = createFixtureProvider({ chain: { genesisHash: profile.genesisHash, finalizedNumber: '1000', bestNumber: '1000',
      timestampMs: 0, specName: 'flop-testnet', specVersion: 1014049, transactionVersion: 2 }, feeMultiplier: { samples } }, { profile });
    return checkNetwork({ provider, profile, now: 0, light: true, includeServices: false });
  };
  // Review case: head 51x after eight 49x readings, and head 49x after eight 51x readings.
  const rising = await run([51n * X, ...Array(8).fill(49n * X)].map(String));
  assert.ok(codes(rising).includes('FEE_ABOVE_SDK_OPEN_CEILING'));
  assert.equal(rising.data.feeMultiplier.sdkDefaultOpenAdmission, 'refused');
  assert.equal(rising.data.feeMultiplier.median, '49.00');
  const falling = await run([49n * X, ...Array(8).fill(51n * X)].map(String));
  assert.ok(!codes(falling).includes('FEE_ABOVE_SDK_OPEN_CEILING'));
  assert.equal(falling.data.feeMultiplier.sdkDefaultOpenAdmission, 'admitted');
  assert.equal(falling.data.feeMultiplier.head.block, '1000');
  // Equality is admitted, as in assertFeeMultiplierWithin.
  assert.equal((await run([String(50n * X)])).data.feeMultiplier.sdkDefaultOpenAdmission, 'admitted');
  // A failed head read is unknown, never admitted.
  const provider = createFixtureProvider({ chain: { genesisHash: profile.genesisHash, finalizedNumber: '1000', bestNumber: '1000',
    timestampMs: 0, specVersion: 1014049 }, feeMultiplier: { samples: [String(10n * X)], head: null } }, { profile });
  const missing = await checkNetwork({ provider, profile, now: 0, light: true, includeServices: false });
  assert.equal(missing.data.feeMultiplier.sdkDefaultOpenAdmission, 'unknown');
  assert.ok(codes(missing).includes('FEE_SDK_OPEN_CEILING_UNKNOWN'));
  // Custom ceilings follow the same rule; a non-positive ceiling disables the SDK check.
  assert.equal(sdkOpenAdmission(101n * X, 100n * X), 'refused');
  assert.equal(sdkOpenAdmission(100n * X, 100n * X), 'admitted');
  assert.equal(sdkOpenAdmission(10n * X, 0n), 'not_checked');
  assert.equal(sdkOpenAdmission(null, 50n * X), 'unknown');
  // Preflight reports affordability and default client policy apart.
  const wallet = { getWalletState: async () => ({ spendable: 1000n, free: 1000n }), getExistentialDeposit: async () => 1n,
    getFeeQuote: async () => 1n };
  const pre = await assessPreflight({ provider: wallet, address: 'sample', feeMultiplier: rising.data.feeMultiplier,
    offers: [{ estimatedEscrowRaw: '50', openFeeRaw: '10', tariff: { kind: 'envelope_bound' }, admission: 'passes_sampled_chain_checks' }] });
  assert.equal(pre.data.preflight.status, 'scenario_within_wallet');
  assert.equal(pre.data.preflight.defaultClientPolicy.feeCeiling, 'refused');
  assert.match(pre.findings[0].summary, /the SDK would refuse this open now/);
});

test('FI-05: payment comes from the decoded amount and the forward disposition is kept', () => {
  const block = (name, args) => [{ tx: '0x' + '02'.repeat(32), pallet: 'computeChannel', height: 9, events: [
    { name, args }, { name: 'system.ExtrinsicSuccess', args: [] }] }];
  // Review case: a Defaulted forward close with zero miner payment and a one-raw-unit refund.
  const defaulted = extractTerminalProof(block('computeChannel.ForwardSettled', [ID, 'Defaulted', '0', '0', '1', '0', '0', '0', '0']), ID, null, null);
  assert.equal(defaulted.paid, false);
  assert.equal(defaulted.disposition, 'Defaulted');
  assert.equal(defaulted.refunded, 1n);
  const delivered = extractTerminalProof(block('computeChannel.ForwardSettled', [ID, 'Delivered', '9', '5', '0', '0', '0', '0', '0']), ID, null, null);
  assert.deepEqual([delivered.paid, delivered.disposition, delivered.minerPaid, delivered.deliveredGn], [true, 'Delivered', 5n, 9n]);
  const voided = extractTerminalProof(block('computeChannel.ForwardSettled', [ID, 'Voided', '0', '0', '7', '0', '0', '0', '0']), ID, null, null);
  assert.equal(voided.disposition, 'Voided');
  const odd = extractTerminalProof(block('computeChannel.ForwardSettled', [ID, 'Surprise', '0', 'x', '7']), ID, null, null);
  assert.deepEqual([odd.disposition, odd.paid, odd.paidBasis], ['unrecognized', null, 'amount_missing_or_malformed']);
  const zeroSettled = extractTerminalProof(block('computeChannel.Settled', [ID, '0', '0', '0', 'true']), ID, null, null);
  assert.equal(zeroSettled.paid, false);
  assert.equal(zeroSettled.refunded, null);
  assert.equal(extractTerminalProof(block('computeChannel.TimedOutRefunded', [ID, '5']), ID, null, null).paid, false);
});

test('FI-05: channel output keeps exact amounts and does not call a defaulted close paid', async () => {
  const data = stuckChannel();
  data.channels[ID].state = 'Closed';
  data.terminalBlocks = { [ID]: '60' };
  data.blocks = { 60: [{ tx: '0x' + '03'.repeat(32), pallet: 'computeChannel', height: 60, events: [
    { name: 'computeChannel.ForwardSettled', args: [ID, 'Defaulted', '0', '0', '1', '0', '0', '0', '0'] },
    { name: 'system.ExtrinsicSuccess', args: [] }] }] };
  const result = await checkChannel({ provider: createFixtureProvider(data, { profile }), profile, channelId: ID });
  const proof = result.data.terminalProof;
  assert.equal(proof.paid, false);
  assert.equal(proof.disposition, 'Defaulted');
  assert.equal(proof.refundedRaw, '1');
  assert.equal(proof.refundedFlop, '0.000000000000000001');
  assert.equal(proof.minerPaidRaw, '0');
  const found = result.findings.find(f => f.code === 'CHANNEL_FORWARD_SETTLED_CONFIRMED');
  assert.equal(found.severity, 'warn');
  assert.match(found.title, /Defaulted and no miner payment/);
});

test('FI-06: a malformed faucet field yields a fixed diagnostic and a typed unknown', async () => {
  const base = 'https://faucet.example.test';
  const marker = 'alphabeticmarker';
  const data = { chain: { genesisHash: profile.genesisHash }, http: {
    [`${base}/chain`]: { data: { network: 'testnet', genesisHash: profile.genesisHash } },
    [`${base}/limits`]: { data: { stale: marker, asOf: new Date(0).toISOString(),
      faucet: { status: 'open', signer: profile.faucet.signer, pendingGrants: ['5'], dailyCap: { remainingFlop: { nested: true } } } } },
    [`${base}/health`]: { data: { live: { nested: marker }, ready: true, dependencies: {} } } } };
  const testProfile = { ...profile, faucet: { ...profile.faucet, url: base } };
  const result = await checkFaucet({ provider: createFixtureProvider(data, { profile: testProfile }), profile: testProfile, now: 0 });
  const stale = result.findings.find(f => f.code === 'FAUCET_DATA_STALE');
  assert.match(stale.summary, /invalid stale field, so freshness is unknown/);
  assert.equal(stale.evidence.stale, null);
  assert.equal(stale.evidence.staleFlagState, 'invalid');
  assert.equal(result.data.faucet.live, null);
  assert.equal(result.data.faucet.pendingGrants, null);
  assert.equal(result.data.faucet.remainingDailyFlop, null);
  assert.doesNotMatch(JSON.stringify(result), new RegExp(marker));
});

test('FI-06: the human renderer and canonical JSON bound external values at the output boundary', () => {
  const report = buildReport({ command: 'faucet', network: 'testnet', sourceMode: 'fixture', findings: [{ code: 'X_Y', category: 'faucet',
    severity: 'warn', origin: 'unknown', confidence: 'unknown', title: 'title\u001b[2J‮', summary: 'line\nbreak\u001b]0;t\u0007',
    evidence: {}, recommendations: ['r\u0000'] }], errors: [{ source: 's\u001b[1m', fatal: false, origin: 'unknown', message: 'm\r\n' }] });
  const text = renderHumanReport(report, { color: false });
  assert.doesNotMatch(text, /[\u0000-\u0008\u000b-\u001f\u007f‪-‮]/);
  let deep = { leaf: 1 };
  for (let i = 0; i < 100_000; i++) deep = { deep };
  const json = canonicalJson({ data: deep }, false);
  assert.ok(json.includes(TRUNCATED_MARKER));
});

test('FI-07: a generic readiness failure is not attributed to a signed miner response', () => {
  const generic = diagnoseErrorInput('Error: miner has no valid ready info proof for its pinned identity');
  assert.deepEqual(generic.data.matchedCodes, ['MINER_READINESS_UNVERIFIED']);
  assert.equal(generic.findings[0].origin, 'unknown');
  assert.equal(generic.findings[0].confidence, 'unknown');
  const named = diagnoseErrorInput(JSON.stringify({ name: 'AuthenticatedMinerUnreadyError', message: 'miner has no valid ready info proof for its pinned identity' }));
  assert.deepEqual(named.data.matchedCodes, ['MINER_SIGNED_UNREADY']);
  assert.equal(named.findings[0].confidence, 'likely');
  assert.match(named.findings[0].title, /caller reports/);
});

test('FI-07: a confirmed TERMINAL_OUTCOME is a reported close, not an unresolved recovery', () => {
  const report = diagnoseErrorInput(JSON.stringify({ error: { code: 'SESSION_FAILED', channel: '0x' + '11'.repeat(32),
    diagnostics: { version: 1, failure: { stage: 'settlement', code: 'TERMINAL_OUTCOME' },
      recovery: { stage: 'cooperative_settlement', code: 'TERMINAL_OUTCOME', outcome: 'confirmed' } } } }));
  const found = report.data.matchedCodes;
  assert.ok(found.includes('DIRECT_SESSION_TERMINAL_OUTCOME_REPORTED'));
  assert.ok(!found.includes('DIRECT_SESSION_RECOVERY_UNRESOLVED'));
  const closed = report.findings.find(f => f.code === 'DIRECT_SESSION_TERMINAL_OUTCOME_REPORTED');
  assert.match(closed.summary, /payment split and any refund stay unresolved/);
  assert.doesNotMatch(closed.summary, /may still hold escrow/);
});

test('FI-07: fee-ceiling refusals are scoped to the attempted open', () => {
  const direct = diagnoseErrorInput('direct session open refused: chain fee multiplier 63.25x exceeds ceiling 50x');
  assert.match(direct.findings[0].summary, /Nothing was submitted for this attempted open/);
  const rollover = diagnoseErrorInput('long session open refused: chain fee multiplier 63.25x exceeds ceiling 50x');
  assert.match(rollover.findings[0].summary, /previously funded channel is not affected .* may still hold escrow/);
  assert.doesNotMatch(rollover.findings[0].summary, /nothing was opened or paid/i);
  assert.equal(rollover.findings[0].evidence.context, 'long session open');
});

test('FI-08: checkpoint numbers outside the signed encoding are rejected before verification', async () => {
  const valid = { blockNumber: 80, specVersion: 1014049, checkpointIndex: 1, blockTimeMs: 0 };
  assert.deepEqual(checkpointDomainViolations(valid), []);
  const cases = {
    blockNumber: [-1, 1.5, 2 ** 32, Number.MAX_SAFE_INTEGER + 1, '80'],
    specVersion: [-1, 1014049.5, 2 ** 32, null],
    checkpointIndex: [-1, 0.5, 2 ** 32],
    blockTimeMs: [-1, 0.25, 2 ** 53, Number.NaN],
  };
  for (const [field, values] of Object.entries(cases)) {
    for (const value of values) {
      assert.deepEqual(checkpointDomainViolations({ ...valid, [field]: value }), [field], `${field}=${value}`);
    }
  }
  const anchor = { chainId: profile.chainId, authoritySetHash: '0x' + '11'.repeat(32), referenceBlock: 100,
    authorities: [{ authorityId: '0x' + '22'.repeat(32), stake: '1' }] };
  const rejected = await verifyCheckpointEvidence({ ...valid, specVersion: 2 ** 32 + 1014049 }, anchor, profile);
  assert.equal(rejected.findings[0].code, 'CHECKPOINT_FIELD_OUT_OF_DOMAIN');
  assert.deepEqual(rejected.data.checkpoint.fields, ['specVersion']);
  const badAnchor = await verifyCheckpointEvidence(valid, { ...anchor, referenceBlock: 2 ** 32 }, profile);
  assert.equal(badAnchor.findings[0].code, 'CHECKPOINT_TRUST_INVALID');
});

test('the CLI keeps emitting a parseable report for a malformed fixture faucet response', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fi-v070-'));
  const path = join(dir, 'fixture.json');
  writeFileSync(path, JSON.stringify({ checkedAt: '2026-12-08T00:00:00.000Z', chain: { genesisHash: profile.genesisHash },
    http: { [`${profile.faucet.url}/chain`]: { data: { network: 'testnet', genesisHash: profile.genesisHash } },
      [`${profile.faucet.url}/limits`]: { data: { stale: 'alphabeticmarker', faucet: { status: 'open' } } },
      [`${profile.faucet.url}/health`]: { data: { live: true, ready: true } } } }));
  const human = spawnSync(process.execPath, [BIN, 'faucet', '--fixture', path, '--no-color'], { encoding: 'utf8' });
  assert.match(human.stdout, /invalid stale field, so freshness is unknown/);
  assert.doesNotMatch(human.stdout, /alphabeticmarker/);
  const json = spawnSync(process.execPath, [BIN, 'faucet', '--fixture', path, '--json'], { encoding: 'utf8' });
  const report = JSON.parse(json.stdout);
  assert.equal(report.dataContract, 3);
  assert.equal(report.data.faucet.staleFlagState, 'invalid');
});
