import test from 'node:test';
import assert from 'node:assert/strict';
import { redactReport } from '../src/redact.mjs';

const report = data => ({ data, findings: [], errors: [], recommendations: [] });

test('shareable reports keep enumerated channel and campaign values and drop free text', () => {
  const out = redactReport(report({
    channel: { onChainState: 'Closed', terminalBlockBasis: 'storage_search', finalizedBlock: '761737',
      channelId: '0x' + 'ab'.repeat(32), agent: '5GHL7Djr8S2pMuZTkZ6hSnULioTaqCouTUVsZP98E1xZU1o6' },
    terminalProof: { outcome: 'force_open_expired', block: '758221', txHash: '0x' + 'cd'.repeat(32) },
    voucherCampaign: { status: 'active', expiresAtMs: '1803826260000', closeReason: 'free text' },
  }));
  assert.deepEqual(out.data.channel, { onChainState: 'Closed', finalizedBlock: '761737', terminalBlockBasis: 'storage_search' });
  // The closing block plus the outcome finds the channel in an explorer, so it never crosses.
  assert.deepEqual(out.data.terminalProof, { outcome: 'force_open_expired' });
  assert.deepEqual(out.data.voucherCampaign, { status: 'active', expiresAtMs: '1803826260000' });
});

test('an unrecognized chain-provided state never crosses the shareable boundary', () => {
  const out = redactReport(report({ channel: { onChainState: '<script>' }, voucherCampaign: { status: 'Active!' } }));
  assert.equal(out.data.channel, undefined);
  assert.equal(out.data.voucherCampaign, undefined);
});

test('shareable reports keep estimate status and census aggregates but not channel rows', () => {
  const out = redactReport(report({
    preflight: { mode: 'estimate', status: 'scenario_estimated', feeCongestion: 'high', cheapestTotalKind: 'scenario_estimate',
      spendAuthorization: 'none', chainBlocked: false, address: null,
      candidates: [{ miner: '5EB8LxedQnjXWYWqFdpnpZPHXvZUAQsTeWW1oT1ngrwE5mYj' }] },
    escrowCensus: { finalizedBlock: '763267', scope: 'bounded_partial_enumeration', totalsBasis: 'observed_partial',
      actionabilityBasis: 'some_gates_unverified', lockedEscrowFlop: '59134.5',
      deadlineConditionMetCount: 11381, deadlineConditionMetEscrowFlop: '71573.25', fullRefundDistinctAgents: 40, maxBlocksOverdue: '120000',
      finalizedHash: '0x' + 'ef'.repeat(32), largestDeadlineMet: [{ channelId: '0x' + 'ab'.repeat(32) }] },
  }));
  assert.deepEqual(out.data.preflight, { chainBlocked: false, mode: 'estimate', status: 'scenario_estimated',
    feeCongestion: 'high', cheapestTotalKind: 'scenario_estimate', spendAuthorization: 'none' });
  // The aggregate census block and its evidence basis stay; the most overdue channel's age does not.
  assert.deepEqual(out.data.escrowCensus, { finalizedBlock: '763267', scope: 'bounded_partial_enumeration',
    totalsBasis: 'observed_partial', actionabilityBasis: 'some_gates_unverified', lockedEscrowFlop: '59134.5',
    deadlineConditionMetCount: 11381, deadlineConditionMetEscrowFlop: '71573.25' });
  const bad = redactReport(report({ preflight: { mode: 'wallet<x>', status: 'ok' },
    escrowCensus: { totalsBasis: 'network_total' } }));
  assert.equal(bad.data.preflight, undefined);
  assert.equal(bad.data.escrowCensus, undefined);
  // 0.4.x values never pass as current ones.
  const old = redactReport(report({ preflight: { status: 'estimated_affordable', cheapestTotalKind: 'upper_bound' },
    escrowCensus: { totalsBasis: 'observed_lower_bound' } }));
  assert.equal(old.data.preflight, undefined);
  assert.equal(old.data.escrowCensus, undefined);
});

test('no channel-specific block height crosses the shareable boundary', () => {
  const out = redactReport(report({
    channel: { onChainState: 'Closed', finalizedBlock: '761737', terminalBlockSearch: { block: '758221' } },
    terminalProof: { outcome: 'settled', block: '758221', paid: true },
    escrowCensus: { finalizedBlock: '763267', maxBlocksOverdue: '1200', largestRecoverable: [{ deadlineBlock: '762000' }] },
  }));
  const text = JSON.stringify(out.data);
  for (const value of ['758221', '1200', '762000']) assert.ok(!text.includes(value), value);
  assert.equal(out.data.escrowCensus.finalizedBlock, '763267');
});
