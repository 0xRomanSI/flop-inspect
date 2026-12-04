import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { getProfile } from '../src/profiles.mjs';
import { createFixtureProvider } from '../src/chain.mjs';
import { checkChannel } from '../src/checks/channel.mjs';
import { checkWallet } from '../src/checks/wallet.mjs';

const profile = getProfile('testnet');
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

test('checkChannel returns unknown confidence when channel is absent without proof', async () => {
  const provider = createFixtureProvider(fixture, { profile });
  const res = await checkChannel({
    provider,
    profile,
    channelId: '0x4444444444444444444444444444444444444444444444444444444444444444',
  });
  assert.ok(res.findings.some(f => f.code === 'CHANNEL_ABSENT_UNVERIFIED' && f.confidence === 'unknown'));
});

test('checkWallet flags stuck open channels and reports holdings independently', async () => {
  const provider = createFixtureProvider(fixture, { profile });
  const res = await checkWallet({
    provider,
    profile,
    address: '5CmWtLpjZ1vAa2aE3zyYA2Urtc7oDWFHaV4gteXcXbvM5hcj',
  });
  assert.ok(res.findings.some(f => f.code === 'WALLET_HAS_STUCK_CHANNELS' && f.severity === 'fail'));
  assert.ok(res.findings.some(f => f.code === 'VOUCHERS_ZERO'));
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
