import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { getProfile } from '../src/profiles.mjs';
import { createFixtureProvider } from '../src/chain.mjs';
import { checkChannel } from '../src/checks/channel.mjs';
import { checkWallet } from '../src/checks/wallet.mjs';

const profile = getProfile('testnet');
const id = byte => '0x' + byte.repeat(32);
const fixture = JSON.parse(readFileSync(new URL('./fixtures/stuck-channel-and-vouchers.json', import.meta.url), 'utf8'));

test('checkChannel identifies Open channel past maxDuration as timeout-eligible', async () => {
  const provider = createFixtureProvider(fixture, { profile });
  const res = await checkChannel({
    provider,
    profile,
    channelId: '0x1111111111111111111111111111111111111111111111111111111111111111',
  });
  assert.ok(res.findings.some(f => f.code === 'CHANNEL_STUCK_TIMEOUT_ELIGIBLE' && f.severity === 'fail'));
});

test('checkChannel identifies finalized TimedOutRefunded channel (0 vouchers)', async () => {
  const provider = createFixtureProvider(fixture, { profile });
  const res = await checkChannel({
    provider,
    profile,
    channelId: '0x2222222222222222222222222222222222222222222222222222222222222222',
  });
  assert.ok(res.findings.some(f => f.code === 'CHANNEL_REFUNDED_CONFIRMED' && f.confidence === 'confirmed'));
});

test('checkChannel identifies pre-cutoff settlement explaining 0 vouchers', async () => {
  const provider = createFixtureProvider(fixture, { profile });
  const res = await checkChannel({
    provider,
    profile,
    channelId: '0x3333333333333333333333333333333333333333333333333333333333333333',
  });
  assert.ok(res.findings.some(f => f.code === 'CHANNEL_SETTLED_CONFIRMED'));
  assert.ok(res.findings.some(f => f.code === 'VOUCHER_PRE_CUTOFF' && f.confidence === 'confirmed'));
});

test('checkChannel reports CHANNEL_NOT_FOUND for an ID with no record', async () => {
  const provider = createFixtureProvider(fixture, { profile });
  const res = await checkChannel({ provider, profile, channelId: id('44') });
  const found = res.findings.find(f => f.code === 'CHANNEL_NOT_FOUND');
  assert.ok(found && found.severity === 'warn');
  assert.equal(found.evidence.legacyCode, 'CHANNEL_ABSENT_UNVERIFIED');
});

test('checkChannel locates the closing block of a Closed channel without --at-block', async () => {
  const data = structuredClone(fixture);
  delete data.http;
  const provider = createFixtureProvider(data, { profile });
  const res = await checkChannel({ provider, profile, channelId: id('33') });
  assert.equal(res.data.channel.terminalBlockBasis, 'storage_search');
  assert.equal(res.data.terminalProof.block, '440000');
  assert.ok(res.findings.some(f => f.code === 'CHANNEL_SETTLED_CONFIRMED'));
});

test('checkChannel falls back to the explorer hint when the storage search cannot locate the block', async () => {
  const provider = createFixtureProvider(fixture, { profile });
  const res = await checkChannel({ provider, profile, channelId: id('22') });
  assert.equal(res.data.channel.terminalBlockBasis, 'explorer_hint');
  assert.equal(res.data.channel.terminalBlockSearch.reason, 'historical_state_unavailable');
});

test('a located block without a matching closing event stays unresolved', async () => {
  const data = structuredClone(fixture);
  data.terminalBlocks[id('77')] = '557000';
  const provider = createFixtureProvider(data, { profile });
  const res = await checkChannel({ provider, profile, channelId: id('77') });
  const unresolved = res.findings.find(f => f.code === 'CHANNEL_CLOSED_OUTCOME_UNRESOLVED');
  assert.equal(unresolved?.evidence.unresolvedReason, 'no_terminal_event_in_block');
  assert.ok(!res.findings.some(f => f.code.endsWith('_CONFIRMED')));
});

test('a Closed channel with no block source reports CHANNEL_CLOSED_OUTCOME_UNRESOLVED', async () => {
  const provider = createFixtureProvider(fixture, { profile });
  const res = await checkChannel({ provider, profile, channelId: id('77') });
  const unresolved = res.findings.find(f => f.code === 'CHANNEL_CLOSED_OUTCOME_UNRESOLVED');
  assert.ok(unresolved && unresolved.severity === 'warn');
  assert.equal(unresolved.evidence.unresolvedReason, 'historical_state_unavailable');
});

test('PendingAck past ackDeadline is expirable with an expire_force_open quote; within the window it is pending', async () => {
  const provider = createFixtureProvider(fixture, { profile });
  const expired = await checkChannel({ provider, profile, channelId: id('55') });
  const stuck = expired.findings.find(f => f.code === 'CHANNEL_FORCE_OPEN_EXPIRABLE');
  assert.ok(stuck && stuck.severity === 'fail');
  assert.equal(expired.data.channel.recoveryFeeQuote.call, 'computeChannel.expire_force_open');
  const pending = await checkChannel({ provider, profile, channelId: id('66') });
  assert.ok(pending.findings.some(f => f.code === 'CHANNEL_FORCE_OPEN_PENDING' && f.severity === 'info'));
  const data = structuredClone(fixture);
  data.chain.finalizedNumber = '559100';
  const boundary = await checkChannel({ provider: createFixtureProvider(data, { profile }), profile, channelId: id('55') });
  assert.ok(boundary.findings.some(f => f.code === 'CHANNEL_FORCE_OPEN_PENDING'));
});

test('an unknown state variant is reported as a compatibility warning', async () => {
  const provider = createFixtureProvider(fixture, { profile });
  const res = await checkChannel({ provider, profile, channelId: id('88') });
  assert.ok(res.findings.some(f => f.code === 'CHANNEL_STATE_UNRECOGNIZED' && f.origin === 'compatibility'));
});

test('every channel state yields at least one channel finding', async () => {
  const provider = createFixtureProvider(fixture, { profile });
  for (const channelId of [...Object.keys(fixture.channels), id('44')]) {
    const res = await checkChannel({ provider, profile, channelId });
    assert.ok(res.findings.some(f => f.category === 'channel'), channelId);
  }
});

test('a same-extrinsic issuance without --address is reported as a candidate', async () => {
  const data = structuredClone(fixture);
  const row = data.blocks['440000'][0];
  row.pallet = 'computeChannel';
  row.events.push({ name: 'assets.Issued', args: [profile.voucherAssets.agent, fixture.channels[id('11')].agent, '75'] });
  const res = await checkChannel({ provider: createFixtureProvider(data, { profile }), profile, channelId: id('33') });
  assert.ok(res.findings.some(f => f.code === 'VOUCHER_RECIPIENT_CANDIDATE' && f.severity === 'info'));
  assert.ok(!res.findings.some(f => f.code === 'VOUCHER_MINT_NOT_OBSERVED_IN_TX'));
});

test('checkWallet flags stuck open channels and reports holdings independently', async () => {
  const provider = createFixtureProvider(fixture, { profile });
  const res = await checkWallet({
    provider,
    profile,
    address: '5CmWtLpjZ1vAa2aE3zyYA2Urtc7oDWFHaV4gteXcXbvM5hcj',
  });
  const stuck = res.findings.find(f => f.code === 'WALLET_HAS_STUCK_CHANNELS');
  assert.equal(stuck?.severity, 'fail');
  assert.deepEqual(stuck.evidence.channels.map(c => [c.state, c.recoveryCall]).sort(),
    [['Open', 'computeChannel.timeout'], ['PendingAck', 'computeChannel.expire_force_open']]);
  assert.ok(res.findings.some(f => f.code === 'VOUCHERS_ZERO'));
  assert.equal(res.data.wallet.pendingVoucher, null);
  assert.ok(!res.findings.some(f => f.code === 'VOUCHERS_PENDING_MINT'));
});

test('historical proof works without explorer access and attributes issuance only to the matching asset', async () => {
  const data = structuredClone(fixture);
  const id = '0x' + '33'.repeat(32);
  const row = data.blocks['440000'][0];
  const recipient = '5CmWtLpjZ1vAa2aE3zyYA2Urtc7oDWFHaV4gteXcXbvM5hcj';
  row.pallet = 'computeChannel';
  row.events.push({ name: 'assets.Issued', args: [profile.voucherAssets.agent, recipient, '75'] });
  row.events.push({ name: 'assets.Issued', args: ['0x' + 'ff'.repeat(32), recipient, '999'] });
  data.chain.voucherCutoffBlock = '439000';
  delete data.http;
  const provider = createFixtureProvider(data, { profile });
  const result = await checkChannel({ provider, profile, channelId: id, atBlock: 440000n, address: recipient });
  assert.equal(result.data.terminalProof.agentVoucherMintFlop, '0.000000000000000075');
  assert.ok(result.findings.some(f => f.code === 'VOUCHER_MINT_CONFIRMED'));
  const wrong = await checkChannel({ provider, profile, channelId: id, atBlock: 440000n,
    address: '5DUKcejgUuKr3HYXepQAVHw5DGLdgxZNcVnMM3mhcERnasJ7' });
  assert.equal(wrong.data.terminalProof.agentVoucherMintFlop, null);
  assert.ok(wrong.findings.some(f => f.code === 'CHANNEL_SETTLED_CONFIRMED'));
});

test('timeout starts strictly after the finalized deadline and uses a separate recovery fee', async () => {
  const data = structuredClone(fixture);
  const id = '0x' + '11'.repeat(32);
  data.chain.finalizedNumber = '559200';
  data.feeQuoteRaw = { timeout: '42' };
  const provider = createFixtureProvider(data, { profile });
  const boundary = await checkChannel({ provider, profile, channelId: id });
  assert.ok(boundary.findings.some(f => f.code === 'CHANNEL_OPEN_ACTIVE'));
  data.chain.finalizedNumber = '559201';
  const overdue = await checkChannel({ provider, profile, channelId: id });
  assert.equal(overdue.data.channel.recoveryFeeQuote.raw, '42');
});
