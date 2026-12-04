import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { getProfile } from '../src/profiles.mjs';
import { createFixtureProvider, censusOffset, enumerateFromOffset, storageKeyHash } from '../src/chain.mjs';
import { checkEscrow, classifyRecord } from '../src/checks/escrow.mjs';
import { redactReport } from '../src/redact.mjs';
import { buildReport, exitCodeForReport } from '../src/model.mjs';

const profile = getProfile('testnet');
const fixture = JSON.parse(readFileSync(new URL('./fixtures/stuck-channel-and-vouchers.json', import.meta.url), 'utf8'));
const id = byte => '0x' + byte.repeat(32);
const FLOP = 10n ** 18n;

/** The base fixture plus one Settling channel per settlement path and a pinned earlier block. */
function settlementFixture() {
  const data = structuredClone(fixture);
  const settling = (challengeEnd, escrow = String(4n * FLOP)) => ({ agent: data.channels[id('11')].agent,
    miner: data.channels[id('11')].miner, maxDuration: '1200', escrow, state: 'Settling', openedAt: '557000', challengeEnd });
  Object.assign(data.channels, {
    [id('a1')]: settling('559000'), // past the window, tariff posted
    [id('a2')]: settling('560000'), // window ends exactly at the census block: finalize is admissible
    [id('a3')]: settling('560500'), // window still open
    [id('a4')]: settling('559000'), // past the window, no tariff entry
    [id('a5')]: settling('559000'), // disputed, response window passed
    [id('a6')]: settling('559000'), // window extended for degraded DA
    [id('a7')]: { ...data.channels[id('11')] }, // Open past maxDuration but frozen by an expired escalation
    [id('a8')]: { ...data.channels[id('11')] }, // Open past maxDuration, forward channel
  });
  data.census = {
    blockHashes: { 559500: '0x' + '59'.repeat(32) },
    auxiliary: {
      settlementTariffPay: { [id('a1')]: String(FLOP), [id('a2')]: String(9n * FLOP) },
      disputes: { [id('a5')]: { respondBy: '559900', awaiting: 'miner' } },
      challengeWindowExtensions: { [id('a6')]: 1 },
      toplocEscalations: { [id('a7')]: { deadline: '559800' } },
      forwardPositions: { [id('a8')]: true },
    },
  };
  data.chain.finalizedHash = '0x' + '60'.repeat(32);
  return data;
}

test('the census classifies every state and never sums escrow of Closed records', async () => {
  const result = await checkEscrow({ provider: createFixtureProvider(fixture, { profile }) });
  const census = result.data.escrowCensus;
  assert.equal(census.coverage.complete, true);
  assert.equal(census.coverage.recordsScanned, 7);
  const classes = census.classes;
  assert.equal(classes.open_timeout_eligible.count, 1);
  assert.equal(classes.pending_ack_expirable.count, 1);
  assert.equal(classes.pending_ack_waiting.count, 1);
  assert.equal(classes.closed.count, 3);
  assert.equal(classes.closed.escrowRaw, null);
  assert.equal(classes.unrecognized.count, 1);
  // 3.5 FLOP Open past deadline plus 0.186 FLOP expired force-open; the waiting force-open is held, not actionable.
  assert.equal(census.observed.fullAgentRefund.escrowRaw, '3686000000000000000');
  assert.equal(census.observed.actionableNow.escrowRaw, '3686000000000000000');
  assert.equal(census.lockedEscrowRaw, '7186000000000000000');
  assert.equal(census.estimates, null);
  assert.equal(census.totalsBasis, 'observed_complete');
  assert.equal(census.block.basis, 'finalized_head');
  assert.deepEqual(census.largestActionable.map(row => row.recoveryCall),
    ['computeChannel.timeout', 'computeChannel.expire_force_open']);
  assert.ok(result.findings.some(f => f.code === 'ESCROW_CENSUS_COMPLETE'));
  const actionable = result.findings.find(f => f.code === 'ESCROW_ACTIONABLE_PAST_DEADLINE');
  assert.equal(actionable.confidence, 'likely');
  assert.equal(actionable.evidence.legacyCode, 'ESCROW_STUCK_RECOVERABLE');
  assert.ok(result.findings.some(f => f.code === 'ESCROW_STATE_UNRECOGNIZED'));
});

test('settlement, disputes, escalations, extensions and forward channels follow their own release paths', async () => {
  const result = await checkEscrow({ provider: createFixtureProvider(settlementFixture(), { profile }) });
  const { classes, observed } = result.data.escrowCensus;
  assert.equal(classes.settling_finalize_eligible.count, 2);
  assert.equal(classes.settling_challenge.count, 1);
  assert.equal(classes.settling_tariff_unknown.count, 1);
  assert.equal(classes.disputed_timeout_resolvable.count, 1);
  assert.equal(classes.settling_window_extended.count, 1);
  assert.equal(classes.toploc_escalation_expirable.count, 1);
  assert.equal(classes.open_forward.count, 1);
  assert.equal(classes.open_timeout_eligible.count, 1);
  // a1 pays 1 FLOP of 4 to the miner; a2's tariff of 9 FLOP is capped at its 4 FLOP escrow.
  assert.equal(observed.settlementPayable.minerPayableRaw, String(5n * FLOP));
  assert.equal(observed.settlementPayable.agentRemainderRaw, String(3n * FLOP));
  assert.equal(observed.settlementPayable.agentRemainderKind, 'upper_bound_before_refund_penalty');
  // Full refunds: the plain timeout, the expired force-open and the expired escalation.
  assert.equal(observed.fullAgentRefund.escrowRaw, String(7n * FLOP + 186n * 10n ** 15n));
  assert.equal(observed.disputed.count, 1);
  assert.equal(observed.otherUnverified.count, 3);
  assert.ok(result.findings.some(f => f.code === 'ESCROW_DISPUTED_OR_FROZEN'));
  assert.ok(result.findings.some(f => f.code === 'ESCROW_PAYOUT_UNVERIFIED'));
  assert.equal(result.data.escrowCensus.actionabilityBasis, 'deadline_guards_with_gating_maps');
});

test('deadline comparisons follow the SDK guards at the boundary block', () => {
  const row = (over) => ({ channelId: id('cc'), state: 'Open', openedAt: 100n, maxDuration: 50n, escrow: 1n,
    challengeEnd: null, ackDeadline: null, ...over });
  const aux = {};
  assert.equal(classifyRecord(row({}), 150n, aux).cls, 'open_active');
  assert.equal(classifyRecord(row({}), 151n, aux).cls, 'open_timeout_eligible');
  assert.equal(classifyRecord(row({ state: 'PendingAck', ackDeadline: 120n }), 120n, aux).cls, 'pending_ack_waiting');
  assert.equal(classifyRecord(row({ state: 'PendingAck', ackDeadline: 120n }), 121n, aux).cls, 'pending_ack_expirable');
  const tariff = { settlementTariffPay: { entries: new Map([[id('cc'), 0n]]) } };
  assert.equal(classifyRecord(row({ state: 'Settling', challengeEnd: 200n }), 199n, tariff).cls, 'settling_challenge');
  assert.equal(classifyRecord(row({ state: 'Settling', challengeEnd: 200n }), 200n, tariff).cls, 'settling_finalize_eligible');
});

test('a pinned block is verified by hash and reproduces the census at that block', async () => {
  const data = settlementFixture();
  const run = options => checkEscrow({ provider: createFixtureProvider(data, { profile }), ...options });
  const pinned = await run({ atBlock: 559500n, atHash: '0x' + '59'.repeat(32) });
  const census = pinned.data.escrowCensus;
  assert.deepEqual([census.block.number, census.block.basis, census.block.hashVerified], ['559500', 'pinned_block', true]);
  // At 559500 the escalation (deadline 559800) is still open and the dispute (respondBy 559900) pending.
  assert.equal(census.classes.toploc_escalation_open.count, 1);
  assert.equal(census.classes.disputed_pending.count, 1);
  assert.equal(census.classes.pending_ack_waiting.count, 1);
  assert.equal(census.classes.pending_ack_expirable.count, 1);
  // a3's window (560500) and a1's (559000) differ at this block: only a1, a4 and a6 have passed theirs.
  assert.equal(census.classes.settling_challenge.count, 2);
  assert.equal(census.coverage.offset, '0x' + censusOffset('0x' + '59'.repeat(32)).toString(16).padStart(32, '0'));
  const again = await run({ atHash: '0x' + '59'.repeat(32) });
  assert.deepEqual(again.data.escrowCensus.observed, census.observed);
  assert.equal(pinned.findings[0].summary.includes('pinned block 559500'), true);
});

test('a wrong hash, an unfinalized block and pruned state are reported distinctly', async () => {
  const data = settlementFixture();
  const run = options => checkEscrow({ provider: createFixtureProvider(data, { profile }), ...options });
  const mismatch = await run({ atBlock: 559500n, atHash: '0x' + '58'.repeat(32) });
  assert.equal(mismatch.findings[0].code, 'ESCROW_CENSUS_BLOCK_REJECTED');
  assert.equal(mismatch.findings[0].evidence.reason, 'BLOCK_HASH_MISMATCH');
  const future = await run({ atBlock: 600000n });
  assert.equal(future.findings[0].evidence.reason, 'BLOCK_NOT_FINALIZED');
  assert.equal(exitCodeForReport(buildReport({ command: 'escrow', network: 'testnet', ...future })), 1);
  data.census.prunedBelow = 559600;
  const pruned = await run({ atBlock: 559500n });
  assert.ok(pruned.findings.some(f => f.code === 'ESCROW_HISTORICAL_STATE_UNAVAILABLE' && f.origin === 'upstream'));
  assert.equal(pruned.data.escrowCensus, undefined);
  assert.equal(exitCodeForReport(buildReport({ command: 'escrow', network: 'testnet', ...pruned })), 3);
});

test('a bounded census is a labelled sample: observed lower bounds plus separate estimates', async () => {
  const result = await checkEscrow({ provider: createFixtureProvider(settlementFixture(), { profile }), maxRecords: 6 });
  const census = result.data.escrowCensus;
  assert.equal(census.coverage.complete, false);
  assert.equal(census.totalsBasis, 'observed_lower_bound');
  const e = census.estimates;
  assert.equal(e.available, true);
  assert.equal(e.method, 'bottom_k_rank_conditioning_horvitz_thompson');
  assert.ok(e.sampledKeySpaceFraction > 0 && e.sampledKeySpaceFraction < 1);
  // Six records sampled: the estimate scales by 1/tau exactly, and its lower bound never falls below the observation.
  assert.equal(e.totalRecords.observedRaw, '6');
  assert.ok(BigInt(e.lockedEscrow.lower95OneSidedRaw) >= BigInt(census.lockedEscrowRaw));
  assert.equal(e.lockedEscrow.interval95Raw, null);
  assert.equal(e.lockedEscrow.intervalBasis, 'too_few_nonzero_observations');
  const summary = result.findings.find(f => f.code === 'ESCROW_CENSUS_PARTIAL').summary;
  assert.ok(summary.indexOf('Observed:') < summary.indexOf('Statistical estimate, not an observation:'));
});

test('the walk from the offset wraps around the key space and visits every key once', async () => {
  const prefix = '0x' + '0c'.repeat(32);
  const keys = Array.from({ length: 40 }, (_, i) => prefix + (BigInt(i) * (1n << 122n) + 7n).toString(16).padStart(32, '0') + 'ee'.repeat(32));
  const page = async (start, size) => keys.filter(key => key > start).slice(0, size).map(key => ({ key }));
  for (const offset of [0n, 13n * (1n << 122n), (1n << 128n) - 1n]) {
    const full = await enumerateFromOffset({ page, prefixHex: prefix, offset, maxRecords: 100, pageSize: 7 });
    assert.equal(full.complete, true);
    assert.equal(new Set(full.records.map(row => row.key)).size, 40);
    const part = await enumerateFromOffset({ page, prefixHex: prefix, offset, maxRecords: 30, pageSize: 7 });
    assert.equal(part.complete, false);
    assert.equal(part.records.length, 30);
    const ranks = part.records.map(row => (storageKeyHash(row.key) - offset + (1n << 128n)) % (1n << 128n));
    assert.deepEqual(ranks, [...ranks].sort((a, b) => a < b ? -1 : a > b ? 1 : 0));
    assert.ok(part.threshold > ranks.at(-1));
  }
  const exact = await enumerateFromOffset({ page, prefixHex: prefix, offset: 5n, maxRecords: 40, pageSize: 7 });
  assert.equal(exact.complete, true);
});

test('zero eligible channels and the shareable projection are handled', async () => {
  const data = structuredClone(fixture);
  for (const key of Object.keys(data.channels)) if (data.channels[key].state !== 'Closed') delete data.channels[key];
  const result = await checkEscrow({ provider: createFixtureProvider(data, { profile }) });
  assert.equal(result.data.escrowCensus.observed.actionableNow.count, 0);
  assert.equal(result.data.escrowCensus.lockedEscrowRaw, '0');
  assert.ok(!result.findings.some(f => f.code === 'ESCROW_ACTIONABLE_PAST_DEADLINE'));
  const shared = redactReport({ ...result, recommendations: [] });
  assert.deepEqual(Object.keys(shared.data.escrowCensus).sort(),
    ['actionableNowCount', 'actionableNowEscrowFlop', 'disputedEscrowFlop', 'finalizedBlock', 'fullRefundEligibleEscrowFlop',
      'lockedEscrowFlop', 'settlementMinerPayableFlop', 'totalsBasis']);
});

test('the census reports a read failure instead of empty totals', async () => {
  const provider = { ...createFixtureProvider(fixture, { profile }),
    getChannelCensus: async () => { throw Object.assign(new Error('budget'), { code: 'RPC_LIMIT' }); } };
  const result = await checkEscrow({ provider });
  assert.equal(result.data.escrowCensus, undefined);
  assert.match(result.errors[0].message, /read budget/);
  assert.equal(result.errors[0].origin, 'local_implementation');
});

test('missing gating maps downgrade actionability instead of passing silently', async () => {
  const data = settlementFixture();
  data.census.unavailableMaps = ['disputes'];
  const result = await checkEscrow({ provider: createFixtureProvider(data, { profile }) });
  assert.equal(result.data.escrowCensus.actionabilityBasis, 'deadline_guards_gating_maps_incomplete');
  assert.ok(result.findings.some(f => f.code === 'ESCROW_GATING_MAPS_INCOMPLETE' && f.origin === 'compatibility'));
});
