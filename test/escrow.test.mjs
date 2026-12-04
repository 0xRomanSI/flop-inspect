import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { getProfile } from '../src/profiles.mjs';
import { createFixtureProvider } from '../src/chain.mjs';
import { checkEscrow } from '../src/checks/escrow.mjs';

const profile = getProfile('testnet');
const fixture = JSON.parse(readFileSync(new URL('./fixtures/stuck-channel-and-vouchers.json', import.meta.url), 'utf8'));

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
  // 3.5 FLOP Open past deadline plus 0.186 FLOP expired force-open; the waiting force-open is locked, not recoverable.
  assert.equal(census.recoverableNowEscrowRaw, '3686000000000000000');
  assert.equal(census.lockedEscrowRaw, '7186000000000000000');
  assert.equal(census.extrapolation, null);
  assert.equal(census.totalsBasis, 'observed_complete');
  assert.deepEqual(census.largestRecoverable.map(row => row.recoveryCall),
    ['computeChannel.timeout', 'computeChannel.expire_force_open']);
  assert.ok(result.findings.some(f => f.code === 'ESCROW_CENSUS_COMPLETE'));
  assert.ok(result.findings.some(f => f.code === 'ESCROW_STUCK_RECOVERABLE' && f.confidence === 'confirmed'));
  assert.ok(result.findings.some(f => f.code === 'ESCROW_STATE_UNRECOGNIZED'));
});

test('a bounded census is marked partial with lower-bound totals', async () => {
  const result = await checkEscrow({ provider: createFixtureProvider(fixture, { profile }), maxRecords: 2 });
  assert.equal(result.data.escrowCensus.coverage.complete, false);
  assert.equal(result.data.escrowCensus.totalsBasis, 'observed_lower_bound');
  const partial = result.findings.find(f => f.code === 'ESCROW_CENSUS_PARTIAL');
  assert.match(partial.summary, /^Observed: .*lower bounds for the network\./);
  const stuck = result.findings.find(f => f.code === 'ESCROW_STUCK_RECOVERABLE');
  if (stuck) assert.equal(stuck.confidence, 'likely');
});

test('a uniform key-space fraction yields a labelled estimate, never a confirmed total', async () => {
  const provider = createFixtureProvider(fixture, { profile });
  const census = await provider.getChannelCensus({});
  const sampled = { ...provider, getChannelCensus: async () => ({ ...census, complete: false, keySpaceCovered: 0.25,
    keyHasher: 'Blake2_128Concat' }) };
  const result = await checkEscrow({ provider: sampled });
  const estimate = result.data.escrowCensus.extrapolation;
  assert.equal(estimate.kind, 'estimate');
  assert.equal(estimate.estimatedTotalRecords, 28);
  assert.equal(estimate.estimatedRecoverableCount, 8);
  assert.equal(estimate.estimatedRecoverableEscrowFlop, '14.744000');
  // Observed totals stay unscaled; the estimate is labelled separately in the summary.
  assert.equal(result.data.escrowCensus.totalsBasis, 'observed_lower_bound');
  assert.equal(result.data.escrowCensus.lockedEscrowRaw, '7186000000000000000');
  const summary = result.findings.find(f => f.code === 'ESCROW_CENSUS_PARTIAL').summary;
  assert.ok(summary.indexOf('Observed:') < summary.indexOf('Statistical estimate, not an observation:'));
});

test('the census reports a read failure instead of empty totals', async () => {
  const provider = { ...createFixtureProvider(fixture, { profile }),
    getChannelCensus: async () => { throw Object.assign(new Error('budget'), { code: 'RPC_LIMIT' }); } };
  const result = await checkEscrow({ provider });
  assert.equal(result.data.escrowCensus, undefined);
  assert.match(result.errors[0].message, /read budget/);
});
