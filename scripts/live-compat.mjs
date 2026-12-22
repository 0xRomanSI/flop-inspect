import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { encodeAddress } from '@polkadot/util-crypto';
import { getProfile } from '../src/profiles.mjs';

const network = process.argv[2] ?? 'testnet';
const profile = getProfile(network);
const entry = fileURLToPath(new URL('../bin/flop-inspect.mjs', import.meta.url));
const address = encodeAddress(new Uint8Array(32), profile.ss58Format);
const id = '0x' + '00'.repeat(32);
const run = spawnSync(process.execPath, [entry, 'check', '--network', network, '--address', address,
  '--channel', id, '--timeout', '12000', '--output', 'agent'], { encoding: 'utf8', timeout: 90_000 });
assert.ifError(run.error);
assert.ok(run.stdout, 'CLI did not return a report');
const report = JSON.parse(run.stdout);
assert.ok([0, 1].includes(run.status), JSON.stringify(report.errors));
assert.equal(report.schema, 'flop-inspect/v1');
assert.equal(report.sourceMode, 'live');
assert.equal(report.readOnly, true);
assert.equal(report.keyless, true);
assert.equal(report.data.chain?.genesisHash, profile.genesisHash);
assert.equal(report.data.runtime?.specName, profile.runtimeSpecName);
assert.equal(report.data.runtime?.transactionVersion, profile.transactionVersion);
assert.ok(report.findings.some(f => f.code === 'RUNTIME_SDK_COMPATIBLE'), 'Runtime not qualified by the locked SDK');
assert.ok(report.data.feeMultiplier?.sampleCount > 0, 'No finalized fee sample');
assert.match(report.data.feeQuote?.raw ?? '', /^\d+$/, 'Missing finalized runtime call fee quote');
assert.equal(typeof report.data.faucet?.agentLaneReady, 'boolean');
assert.equal(report.data.faucet?.signerMatches, true);
assert.match(report.data.wallet?.freeRaw ?? '', /^\d+$/, 'Finalized wallet balance unavailable');
assert.equal(report.data.channel?.onChainState, 'Absent');
assert.ok(report.findings.some(f => f.code === 'CHANNEL_NOT_FOUND'), 'Zero channel ID not reported as CHANNEL_NOT_FOUND');
const campaign = report.data.voucherCampaign?.status;
assert.ok(campaign === undefined || ['active', 'expired', 'closed', 'never_enabled'].includes(campaign),
  `Unexpected campaign status ${campaign}`);
if (network === 'testnet') {
  assert.ok(campaign, 'Testnet campaign status unavailable');
  // A Closed reference channel must be located and resolved without --at-block. A genesis change
  // invalidates the reference data, which is reported separately from a regression.
  const ref = { id: '0x9c53dab1227ed20567f9cd8ca2ed14dfeb1fca7bfdab9a75cb0fda5ed5f992f4', block: '757492' };
  const readReference = extra => {
    const closed = spawnSync(process.execPath, [entry, 'channel', ref.id, '--network', network, '--timeout', '20000',
      '--output', 'agent', ...extra], { encoding: 'utf8', timeout: 120_000 });
    assert.ifError(closed.error);
    return JSON.parse(closed.stdout);
  };
  let channel = readReference([]);
  // From runtime 1014058 the closed record is deleted after the retention window; its block still proves the outcome.
  const compacted = channel.findings.some(f => f.code === 'CHANNEL_RECORD_COMPACTED');
  if (compacted) channel = readReference(['--at-block', ref.block]);
  if (channel.findings.some(f => f.code === 'GENESIS_MISMATCH' || f.code === 'CHANNEL_NOT_FOUND')) {
    throw new Error('Reference data invalid after a Testnet genesis change: update test/helpers/reference-cases.mjs.');
  }
  assert.equal(channel.data.channel?.onChainState, compacted ? 'Absent' : 'Closed');
  assert.equal(channel.data.terminalProof?.block, ref.block, 'Closing block of the reference channel not located');
  assert.ok(channel.findings.some(f => f.code === 'CHANNEL_SETTLED_CONFIRMED'), 'Reference settlement not confirmed');
  assert.match(report.data.wallet?.agentVoucherRaw ?? '', /^\d+$/, 'Finalized Testnet voucher balance unavailable');
  assert.equal(report.data.offersSummary?.failedPages, 0, 'Could not inspect official Testnet mailbox');
  assert.ok(report.data.offers.every(offer => offer.signatureVerified), 'Unverified offer in live results');
}

// estimate and escrow run with conservative bounds: default offer scan limits and a 500-record census
// (two 250-record pages plus one completeness read). Both stay keyless and wallet-free.
function runCommand(args, timeout) {
  const result = spawnSync(process.execPath, [entry, ...args, '--network', network, '--output', 'agent'],
    { encoding: 'utf8', timeout });
  assert.ifError(result.error);
  assert.ok(result.stdout, `${args[0]} did not return a report`);
  const parsed = JSON.parse(result.stdout);
  assert.ok([0, 1].includes(result.status), JSON.stringify(parsed.errors));
  assert.equal(parsed.schema, 'flop-inspect/v1');
  assert.equal(parsed.command, args[0]);
  assert.equal(parsed.sourceMode, 'live');
  assert.equal(parsed.readOnly, true);
  assert.equal(parsed.keyless, true);
  assert.ok(!parsed.errors.some(e => e.fatal), JSON.stringify(parsed.errors));
  return parsed;
}

const estimate = runCommand(['estimate', '--timeout', '12000'], 90_000);
const pre = estimate.data.preflight;
assert.equal(pre?.mode, 'estimate');
assert.equal(pre.address, null);
assert.equal(pre.spendableRaw, null, 'estimate must not read a wallet');
assert.ok(['blocked', 'scenario_estimated', 'inconclusive'].includes(pre.status), `Unexpected estimate status ${pre.status}`);
assert.equal(pre.spendAuthorization, 'none');
assert.ok(pre.cheapestTotalKind === null || pre.cheapestTotalKind === 'scenario_estimate');
assert.ok(pre.candidates.length <= 12, 'More than 12 estimate candidates');
assert.ok(pre.candidates.every(row => ['scenario_estimate', 'unknown'].includes(row.totalKind)));
assert.ok(estimate.findings.some(f => f.code.startsWith('PREFLIGHT_')), 'No estimate finding');

const maxRecords = 500;
const escrow = runCommand(['escrow', '--max-records', String(maxRecords), '--timeout', '20000'], 120_000);
const census = escrow.data.escrowCensus;
assert.equal(census?.evidenceBasis, 'rpc_observation');
assert.match(census.finalizedBlock, /^\d+$/);
assert.ok(census.coverage.recordsScanned <= maxRecords, 'Census read past --max-records');
assert.equal(escrow.dataContract, 3);
assert.equal(census.totalsBasis, census.coverage.complete ? 'observed_complete' : 'observed_partial');
assert.equal(census.coverage.method, 'deterministic_bounded_enumeration');
assert.equal(census.estimates, undefined, 'v0.5.0 reports no extrapolation');
assert.match(census.lockedEscrowRaw, /^\d+$/);
assert.match(census.block.hash ?? '', /^0x[0-9a-f]{64}$/, 'Census block hash missing');
assert.equal(census.block.basis, 'finalized_head');
assert.match(census.coverage.offset ?? '', /^0x[0-9a-f]{32}$/, 'Census offset missing');
const met = BigInt(census.observed.deadlineConditionMet.escrowRaw);
assert.ok(met <= BigInt(census.lockedEscrowRaw), 'Deadline-met escrow exceeds locked escrow');
assert.ok(BigInt(census.observed.fullAgentRefund.escrowRaw) <= met, 'Full-refund escrow exceeds deadline-met escrow');
assert.ok(Object.values(census.auxiliaryMaps).every(map => ['complete', 'truncated', 'unavailable', 'failed'].includes(map.status)));
assert.ok(escrow.findings.some(f => f.code === (census.coverage.complete ? 'ESCROW_CENSUS_COMPLETE' : 'ESCROW_CENSUS_PARTIAL')));
assert.ok(!escrow.findings.some(f => f.code === 'ESCROW_STATE_UNRECOGNIZED'), 'Unknown ComputeChannel state in live data');
// v0.7.0: semantic census fields only under a runtime qualified at the census block.
assert.equal(census.runtimeGate?.status, 'supported', `Census runtime not qualified: ${JSON.stringify(census.runtimeGate)}`);
assert.equal(census.semanticBasis, 'qualified_runtime_at_census_block');
assert.equal(census.observed.heldStatusUnknown.count, 0, 'Live census records with unknown held status');
const fee = report.data.feeMultiplier;
assert.ok(fee?.head?.block, 'No finalized head fee observation');
assert.ok(['admitted', 'refused', 'unknown'].includes(fee.sdkDefaultOpenAdmission), `Unexpected fee policy ${fee?.sdkDefaultOpenAdmission}`);
assert.ok(['admitted', 'refused', 'unknown'].includes(pre.defaultClientPolicy?.feeCeiling));

console.log(`${network}: finalized runtime ${report.data.runtime.specVersion}, fee, faucet, wallet, campaign, channel, estimate and escrow reads passed`);
console.log(`Estimate: ${pre.status}${pre.cheapestTotalKind ? ` (${pre.cheapestTotalKind})` : ''}. Escrow census: ${census.coverage.recordsScanned} records at block ${census.finalizedBlock}, ${census.totalsBasis}.`);
console.log(`Operational findings: ${report.findings.filter(f => f.severity === 'fail' || f.severity === 'warn')
  .map(f => f.code).join(', ') || 'none'}`);
