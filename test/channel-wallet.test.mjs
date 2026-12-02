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

test('checkWallet flags stuck open channels and pending voucher settlement', async () => {
  const provider = createFixtureProvider(fixture, { profile });
  const res = await checkWallet({
    provider,
    profile,
    address: '5CmWtLpjZ1vAa2aE3zyYA2Urtc7oDWFHaV4gteXcXbvM5hcj',
  });
  assert.ok(res.findings.some(f => f.code === 'WALLET_HAS_STUCK_CHANNELS' && f.severity === 'fail'));
  assert.ok(res.findings.some(f => f.code === 'VOUCHERS_PENDING_SETTLEMENT'));
});
