import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { getProfile } from '../src/profiles.mjs';
import { createFixtureProvider, censusOffset, enumerateFromOffset, storageKeyHash } from '../src/chain.mjs';
import { checkEscrow } from '../src/checks/escrow.mjs';
import { classifyChannel } from '../src/channel-classify.mjs';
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
  const result = await checkEscrow({ profile, provider: createFixtureProvider(fixture, { profile }) });
  const census = result.data.escrowCensus;
  assert.equal(census.coverage.complete, true);
  assert.equal(census.coverage.recordsScanned, 7);
  assert.equal(census.scope, 'complete_enumeration');
  const classes = census.classes;
  assert.equal(classes.open_timeout_eligible.count, 1);
  assert.equal(classes.pending_ack_expirable.count, 1);
  assert.equal(classes.pending_ack_waiting.count, 1);
  assert.equal(classes.closed.count, 3);
  assert.equal(classes.closed.escrowRaw, null);
  assert.equal(classes.unrecognized.count, 1);
  // 3.5 FLOP Open past deadline plus 0.186 FLOP expired force-open; the waiting force-open is held, not past a deadline.
  assert.equal(census.observed.fullAgentRefund.escrowRaw, '3686000000000000000');
  assert.equal(census.observed.deadlineConditionMet.escrowRaw, '3686000000000000000');
  assert.equal(census.lockedEscrowRaw, '7186000000000000000');
  // FI-02 (v0.7.0): the unrecognized record has an unknown held status, so a complete enumeration's
  // held sum is a floor and its face escrow is reported apart.
  assert.equal(census.totalsBasis, 'observed_complete_held_status_unknown_for_some');
  assert.equal(census.observedFloor.kind, 'deterministic_lower_floor');
  assert.equal(census.observed.heldStatusUnknown.count, 1);
  assert.equal(classes.unrecognized.escrowRaw, null);
  assert.equal(classes.unrecognized.heldStatus, 'unknown');
  assert.equal(census.block.basis, 'finalized_head');
  assert.equal(census.runtimeGate.status, 'supported');
  assert.deepEqual(census.largestDeadlineMet.map(row => row.recoveryCall),
    ['computeChannel.timeout', 'computeChannel.expire_force_open']);
  assert.ok(result.findings.some(f => f.code === 'ESCROW_CENSUS_COMPLETE'));
  const met = result.findings.find(f => f.code === 'ESCROW_PAST_DEADLINE_CONDITION');
  assert.equal(met.evidence.legacyCode, 'ESCROW_ACTIONABLE_PAST_DEADLINE');
  assert.match(met.summary, /not an authorization/);
  assert.ok(result.findings.some(f => f.code === 'ESCROW_STATE_UNRECOGNIZED'));
});

test('no statistical extrapolation survives in the census contract', async () => {
  for (const maxRecords of [6, 10_000]) {
    const result = await checkEscrow({ profile, provider: createFixtureProvider(settlementFixture(), { profile }), maxRecords });
    const json = JSON.stringify(result, (key, value) => typeof value === 'bigint' ? value.toString() : value);
    for (const banned of ['estimates', 'standardError', 'interval95', 'lower95', 'confidence95', 'unbiased',
      'thresholdRank', 'sampledKeySpaceFraction', 'zeroObservationUpper95Count', 'Statistical estimate', 'uniform sample']) {
      assert.ok(!json.includes(banned), `${banned} at maxRecords ${maxRecords}`);
    }
  }
});

test('settlement, disputes, escalations, extensions and forward channels follow their own release paths', async () => {
  const result = await checkEscrow({ profile, provider: createFixtureProvider(settlementFixture(), { profile }) });
  const { classes, observed } = result.data.escrowCensus;
  // a1: 4 FLOP escrow, 1 FLOP tariff. a2: a 9 FLOP tariff against 4 FLOP escrow is contradictory, never capped.
  assert.equal(classes.settling_finalize_eligible.count, 1);
  assert.equal(classes.settling_state_contradictory.count, 1);
  assert.equal(classes.settling_challenge.count, 1);
  assert.equal(classes.settling_tariff_unknown.count, 1);
  assert.equal(classes.disputed_timeout_resolvable.count, 1);
  assert.equal(classes.settling_window_extended.count, 1);
  assert.equal(classes.toploc_escalation_expirable.count, 1);
  assert.equal(classes.open_forward.count, 1);
  assert.equal(classes.open_timeout_eligible.count, 1);
  assert.equal(observed.settlementPayable.tariffGrossRaw, String(FLOP));
  assert.equal(observed.settlementPayable.tariffKind, 'gross_posted_tariff');
  assert.equal(observed.settlementPayable.unusedEscrowGrossRaw, String(3n * FLOP));
  assert.equal(observed.settlementPayable.unusedEscrowKind, 'gross_before_refund_penalty');
  assert.equal(observed.settlementPayable.escrowRaw, String(4n * FLOP));
  // Full refunds: the plain timeout, the expired force-open and the expired escalation.
  assert.equal(observed.fullAgentRefund.escrowRaw, String(7n * FLOP + 186n * 10n ** 15n));
  assert.equal(observed.disputed.count, 1);
  assert.equal(observed.otherUnverified.count, 4);
  assert.ok(result.findings.some(f => f.code === 'ESCROW_DISPUTED_OR_FROZEN'));
  assert.ok(result.findings.some(f => f.code === 'ESCROW_PAYOUT_UNVERIFIED'));
  assert.ok(result.findings.some(f => f.code === 'ESCROW_STATE_CONTRADICTORY'));
  assert.equal(result.data.escrowCensus.actionabilityBasis, 'deadline_conditions_with_all_gates_read');
});

test('review counterexample: 10 FLOP escrow and a 4 FLOP tariff report a gross tariff, not a net miner payment', () => {
  const row = { channelId: id('dd'), state: 'Settling', openedAt: 1n, maxDuration: 5n, escrow: 10n * FLOP, challengeEnd: 10n, ackDeadline: null };
  const absent = { status: 'absent' };
  const gates = { toplocEscalations: absent, disputes: absent, forwardPositions: absent, challengeWindowExtensions: absent,
    settlementTariffPay: { status: 'present', value: 4n * FLOP } };
  const c = classifyChannel(row, 20n, gates);
  assert.equal(c.cls, 'settling_finalize_eligible');
  assert.equal(c.tariffGross, 4n * FLOP);
  assert.equal(c.unusedEscrowGross, 6n * FLOP);
  const over = classifyChannel({ ...row, escrow: 4n * FLOP }, 20n, { ...gates, settlementTariffPay: { status: 'present', value: 9n * FLOP } });
  assert.equal(over.cls, 'settling_state_contradictory');
  assert.equal(over.bucket, 'other_unverified');
  assert.equal(over.unusedEscrowGross, undefined);
});

test('deadline conditions follow the SDK guards at the boundary block', () => {
  const absent = { status: 'absent' };
  const gates = { toplocEscalations: absent, disputes: absent, forwardPositions: absent, challengeWindowExtensions: absent,
    settlementTariffPay: { status: 'present', value: 0n } };
  const row = over => ({ channelId: id('cc'), state: 'Open', openedAt: 100n, maxDuration: 50n, escrow: 1n,
    challengeEnd: null, ackDeadline: null, ...over });
  assert.equal(classifyChannel(row({}), 150n, gates).cls, 'open_active');
  assert.equal(classifyChannel(row({}), 151n, gates).cls, 'open_timeout_eligible');
  assert.equal(classifyChannel(row({ state: 'PendingAck', ackDeadline: 120n }), 120n, gates).cls, 'pending_ack_waiting');
  assert.equal(classifyChannel(row({ state: 'PendingAck', ackDeadline: 120n }), 121n, gates).cls, 'pending_ack_expirable');
  assert.equal(classifyChannel(row({ state: 'Settling', challengeEnd: 200n }), 199n, gates).cls, 'settling_challenge');
  // finalize at block == challengeEnd: SDK oldChannelAction uses >=.
  const equal = classifyChannel(row({ state: 'Settling', challengeEnd: 200n }), 200n, gates);
  assert.equal(equal.cls, 'settling_finalize_eligible');
  assert.equal(equal.deadlineRule, 'B >= challengeEnd');
  // Dispute and escalation expiry stay strict.
  const disputed = { ...gates, disputes: { status: 'present', value: { respondBy: 300n, awaiting: 'miner' } } };
  assert.equal(classifyChannel(row({}), 300n, disputed).cls, 'disputed_pending');
  assert.equal(classifyChannel(row({}), 301n, disputed).cls, 'disputed_timeout_resolvable');
});

test('review counterexample: an unread disputes gate never turns disputed escrow into a full refund', async () => {
  // One 9 FLOP Open channel at B=10, openedAt=1, maxDuration=1, with a dispute until respondBy=100.
  const base = () => {
    const data = structuredClone(fixture);
    data.chain.finalizedNumber = '10';
    data.channels = { [id('d9')]: { ...fixture.channels[id('11')], state: 'Open', openedAt: '1', maxDuration: '1', escrow: String(9n * FLOP) } };
    data.census = { auxiliary: { disputes: { [id('d9')]: { respondBy: '100', awaiting: 'miner' } } } };
    return data;
  };
  const run = async data => (await checkEscrow({ profile, provider: createFixtureProvider(data, { profile }) }));
  const known = await run(base());
  assert.equal(known.data.escrowCensus.observed.disputed.escrowRaw, String(9n * FLOP));
  assert.equal(known.data.escrowCensus.observed.deadlineConditionMet.count, 0);

  // The map and every lookup are unavailable: the 9 FLOP are unverified, never a refund.
  const missing = base();
  missing.census.unavailableMaps = ['disputes'];
  const unread = await run(missing);
  const o = unread.data.escrowCensus.observed;
  assert.equal(o.fullAgentRefund.count, 0);
  assert.equal(o.deadlineConditionMet.count, 0);
  assert.equal(o.gatesUnverified.escrowRaw, String(9n * FLOP));
  assert.equal(o.otherUnverified.escrowRaw, String(9n * FLOP));
  assert.equal(o.lockedEscrowRaw ?? unread.data.escrowCensus.lockedEscrowRaw, String(9n * FLOP));
  assert.equal(unread.data.escrowCensus.actionabilityBasis, 'some_gates_unverified');
  assert.ok(unread.findings.some(f => f.code === 'ESCROW_GATING_MAPS_INCOMPLETE' && f.origin === 'compatibility'));
  assert.ok(!unread.findings.some(f => f.code === 'ESCROW_PAST_DEADLINE_CONDITION'));
  assert.equal(redactReport({ ...unread, recommendations: [] }).data.escrowCensus.actionabilityBasis, 'some_gates_unverified');

  // A truncated or failed map is completed with per-ID lookups at the same block.
  for (const status of ['truncated', 'failed']) {
    const partial = base();
    partial.census.mapStatus = { disputes: status };
    const resolved = await run(partial);
    assert.equal(resolved.data.escrowCensus.observed.disputed.escrowRaw, String(9n * FLOP), status);
    assert.equal(resolved.data.escrowCensus.gateLookups.resolved, 1);
    assert.ok(resolved.findings.some(f => f.code === 'ESCROW_GATES_READ_PER_ID'));
    // ...and when the lookups fail too, the record stays unverified.
    partial.census.lookupStatus = { disputes: 'failed' };
    const failed = await run(partial);
    assert.equal(failed.data.escrowCensus.observed.gatesUnverified.count, 1, status);
    assert.equal(failed.data.escrowCensus.observed.fullAgentRefund.count, 0, status);
  }
});

test('a pinned block is verified by hash and reproduces the census at that block', async () => {
  const data = settlementFixture();
  const run = options => checkEscrow({ profile, provider: createFixtureProvider(data, { profile }), ...options });
  const pinned = await run({ atBlock: 559500n, atHash: '0x' + '59'.repeat(32) });
  const census = pinned.data.escrowCensus;
  assert.deepEqual([census.block.number, census.block.basis, census.block.hashVerified], ['559500', 'pinned_block', true]);
  // At 559500 the escalation (deadline 559800) is still open and the dispute (respondBy 559900) pending.
  assert.equal(census.classes.toploc_escalation_open.count, 1);
  assert.equal(census.classes.disputed_pending.count, 1);
  assert.equal(census.classes.pending_ack_waiting.count, 1);
  assert.equal(census.classes.pending_ack_expirable.count, 1);
  // a3's window (560500) and a2's (560000) are still open at this block.
  assert.equal(census.classes.settling_challenge.count, 2);
  assert.equal(census.coverage.offset, '0x' + censusOffset('0x' + '59'.repeat(32)).toString(16).padStart(32, '0'));
  const again = await run({ atHash: '0x' + '59'.repeat(32) });
  assert.deepEqual(again.data.escrowCensus.observed, census.observed);
  assert.equal(pinned.findings[0].summary.includes('pinned block 559500'), true);
});

test('a wrong hash, an unfinalized block and pruned state are reported distinctly', async () => {
  const data = settlementFixture();
  const run = options => checkEscrow({ profile, provider: createFixtureProvider(data, { profile }), ...options });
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

test('a bounded census reports only what it read, with deterministic floors', async () => {
  const result = await checkEscrow({ profile, provider: createFixtureProvider(settlementFixture(), { profile }), maxRecords: 6 });
  const census = result.data.escrowCensus;
  assert.equal(census.coverage.complete, false);
  assert.equal(census.scope, 'bounded_partial_enumeration');
  assert.equal(census.totalsBasis, 'observed_partial');
  assert.equal(census.coverage.method, 'deterministic_bounded_enumeration');
  assert.match(census.coverage.interpretation, /not a statistical sample/);
  assert.equal(census.observedFloor.kind, 'deterministic_lower_floor');
  assert.match(census.observedFloor.note, /not a confidence bound/);
  assert.equal(census.coverage.recordsScanned, 6);
  const summary = result.findings.find(f => f.code === 'ESCROW_CENSUS_PARTIAL').summary;
  assert.match(summary, /not a network-wide estimate/);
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
  }
  const exact = await enumerateFromOffset({ page, prefixHex: prefix, offset: 5n, maxRecords: 40, pageSize: 7 });
  assert.equal(exact.complete, true);
});

test('zero eligible channels and the shareable projection are handled', async () => {
  const data = structuredClone(fixture);
  for (const key of Object.keys(data.channels)) if (data.channels[key].state !== 'Closed') delete data.channels[key];
  const result = await checkEscrow({ profile, provider: createFixtureProvider(data, { profile }) });
  assert.equal(result.data.escrowCensus.observed.deadlineConditionMet.count, 0);
  assert.equal(result.data.escrowCensus.lockedEscrowRaw, '0');
  assert.ok(!result.findings.some(f => f.code === 'ESCROW_PAST_DEADLINE_CONDITION'));
  const shared = redactReport({ ...result, recommendations: [] });
  assert.deepEqual(Object.keys(shared.data.escrowCensus).sort(),
    ['actionabilityBasis', 'deadlineConditionMetCount', 'deadlineConditionMetEscrowFlop', 'disputedEscrowFlop', 'finalizedBlock',
      'fullAgentRefundEscrowFlop', 'heldStatusUnknownCount', 'heldStatusUnknownEscrowFlop', 'lockedEscrowFlop',
      'otherUnverifiedEscrowFlop', 'runtimeGateStatus', 'scope', 'semanticBasis', 'settlementTariffGrossFlop', 'totalsBasis']);
});

test('the census reports a read failure instead of empty totals', async () => {
  const provider = { ...createFixtureProvider(fixture, { profile }),
    getChannelCensus: async () => { throw Object.assign(new Error('budget'), { code: 'RPC_LIMIT' }); } };
  const result = await checkEscrow({ provider });
  assert.equal(result.data.escrowCensus, undefined);
  assert.match(result.errors[0].message, /read budget/);
  assert.equal(result.errors[0].origin, 'local_implementation');
});
