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
  assert.deepEqual(out.data.terminalProof, { block: '758221', outcome: 'force_open_expired' });
  assert.deepEqual(out.data.voucherCampaign, { status: 'active', expiresAtMs: '1803826260000' });
});

test('an unrecognized chain-provided state never crosses the shareable boundary', () => {
  const out = redactReport(report({ channel: { onChainState: '<script>' }, voucherCampaign: { status: 'Active!' } }));
  assert.equal(out.data.channel, undefined);
  assert.equal(out.data.voucherCampaign, undefined);
});

test('shareable reports keep estimate status and census aggregates but not channel rows', () => {
  const out = redactReport(report({
    preflight: { mode: 'estimate', status: 'estimated', feeCongestion: 'high', cheapestTotalKind: 'upper_bound',
      chainBlocked: false, address: null, candidates: [{ miner: '5EB8LxedQnjXWYWqFdpnpZPHXvZUAQsTeWW1oT1ngrwE5mYj' }] },
    escrowCensus: { finalizedBlock: '763267', totalsBasis: 'observed_lower_bound', lockedEscrowFlop: '59134.5',
      recoverableNowCount: 11381, recoverableNowEscrowFlop: '71573.25', recoverableDistinctAgents: 40, maxBlocksOverdue: '120000',
      finalizedHash: '0x' + 'ef'.repeat(32), largestRecoverable: [{ channelId: '0x' + 'ab'.repeat(32) }] },
  }));
  assert.deepEqual(out.data.preflight, { chainBlocked: false, mode: 'estimate', status: 'estimated',
    feeCongestion: 'high', cheapestTotalKind: 'upper_bound' });
  assert.deepEqual(out.data.escrowCensus, { finalizedBlock: '763267', totalsBasis: 'observed_lower_bound', lockedEscrowFlop: '59134.5',
    recoverableNowCount: 11381, recoverableNowEscrowFlop: '71573.25', recoverableDistinctAgents: 40, maxBlocksOverdue: '120000' });
  const bad = redactReport(report({ preflight: { mode: 'wallet<x>', status: 'ok' },
    escrowCensus: { totalsBasis: 'network_total' } }));
  assert.equal(bad.data.preflight, undefined);
  assert.equal(bad.data.escrowCensus, undefined);
});
