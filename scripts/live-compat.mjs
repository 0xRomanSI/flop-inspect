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
  const closed = spawnSync(process.execPath, [entry, 'channel', ref.id, '--network', network, '--timeout', '20000',
    '--output', 'agent'], { encoding: 'utf8', timeout: 120_000 });
  assert.ifError(closed.error);
  const channel = JSON.parse(closed.stdout);
  if (channel.findings.some(f => f.code === 'GENESIS_MISMATCH' || f.code === 'CHANNEL_NOT_FOUND')) {
    throw new Error('Reference data invalid after a Testnet genesis change: update test/helpers/reference-cases.mjs.');
  }
  assert.equal(channel.data.channel?.onChainState, 'Closed');
  assert.equal(channel.data.terminalProof?.block, ref.block, 'Closing block of the reference channel not located');
  assert.ok(channel.findings.some(f => f.code === 'CHANNEL_SETTLED_CONFIRMED'), 'Reference settlement not confirmed');
  assert.match(report.data.wallet?.agentVoucherRaw ?? '', /^\d+$/, 'Finalized Testnet voucher balance unavailable');
  assert.equal(report.data.offersSummary?.failedPages, 0, 'Could not inspect official Testnet mailbox');
  assert.ok(report.data.offers.every(offer => offer.signatureVerified), 'Unverified offer in live results');
}
console.log(`${network}: finalized runtime ${report.data.runtime.specVersion}, fee, faucet, wallet, campaign and channel reads passed`);
console.log(`Operational findings: ${report.findings.filter(f => f.severity === 'fail' || f.severity === 'warn')
  .map(f => f.code).join(', ') || 'none'}`);
