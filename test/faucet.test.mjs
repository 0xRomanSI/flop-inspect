import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { getProfile } from '../src/profiles.mjs';
import { createFixtureProvider } from '../src/chain.mjs';
import { checkFaucet, isSponsorOnlyFundingGap } from '../src/checks/faucet.mjs';

const profile = getProfile('testnet');

test('isSponsorOnlyFundingGap matches sponsor exhaustion only when agent faucet lane is open', () => {
  assert.equal(
    isSponsorOnlyFundingGap({
      ok: false,
      stale: false,
      faucet: { status: 'open' },
      sponsor: { miner: { status: 'daily_limit_reached' } },
    }),
    true
  );
  assert.equal(
    isSponsorOnlyFundingGap({
      ok: false,
      stale: false,
      faucet: { status: 'closed' },
      sponsor: { miner: { status: 'daily_limit_reached' } },
    }),
    false
  );
});

test('sponsor-only-faucet fixture detects sponsor false-negative without assuming refill eligibility', async () => {
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/sponsor-only-faucet.json', import.meta.url), 'utf8'));
  const provider = createFixtureProvider(fixture, { profile });
  const result = await checkFaucet({
    provider,
    profile,
    address: '5CmWtLpjZ1vAa2aE3zyYA2Urtc7oDWFHaV4gteXcXbvM5hcj',
    now: Date.parse(fixture.checkedAt),
  });
  assert.equal(result.data.faucet.agentLaneReady, true);
  assert.ok(result.findings.some(f => f.code === 'FAUCET_SPONSOR_EXHAUSTED_AGENT_OPEN' && f.severity === 'warn'));
  assert.ok(result.findings.some(f => f.code === 'FAUCET_CHAT_STARTER_PRESENT' && f.severity === 'info'));
  assert.ok(result.findings.some(f => f.code === 'FAUCET_REFILL_SERVER_DEPENDENT' && f.severity === 'info'));
});

test('faucet check flags signing.held as fail', async () => {
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/sponsor-only-faucet.json', import.meta.url), 'utf8'));
  fixture.http['https://faucet.flop.network/health'].data.dependencies.signing = { ok: false, held: true };
  const provider = createFixtureProvider(fixture, { profile });
  const result = await checkFaucet({ provider, profile, now: Date.parse(fixture.checkedAt) });
  assert.ok(result.findings.some(f => f.code === 'FAUCET_SIGNING_HELD' && f.severity === 'fail'));
});

test('faucet does not report ready when current signing status is held or identity mismatches', async () => {
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/sponsor-only-faucet.json', import.meta.url), 'utf8'));
  const health = fixture.http['https://faucet.flop.network/health'].data;
  health.signing = { held: true };
  const provider = createFixtureProvider(fixture, { profile });
  const held = await checkFaucet({ provider, profile, now: Date.parse(fixture.checkedAt) });
  assert.equal(held.data.faucet.agentLaneReady, false);
  assert.ok(held.findings.some(f => f.code === 'FAUCET_SIGNING_HELD'));
  fixture.http['https://faucet.flop.network/chain'].data.network = 'devnet';
  const wrong = await checkFaucet({ provider, profile, now: Date.parse(fixture.checkedAt) });
  assert.ok(wrong.findings.some(f => f.code === 'FAUCET_PIN_MISMATCH'));
  assert.equal(wrong.data.faucet, undefined);
});
