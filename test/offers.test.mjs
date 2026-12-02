import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { getProfile } from '../src/profiles.mjs';
import { createFixtureProvider } from '../src/chain.mjs';
import { checkOffers, evaluateOffer, turnTariffBound } from '../src/checks/offers.mjs';
import { PLANCK, toPlanck } from '../src/format.mjs';

const profile = getProfile('testnet');

test('turnTariffBound and evaluateOffer catch near-zero signed minEscrow and fee scaling', () => {
  const tariff = turnTariffBound({
    basePerTurn: 1n,
    pricePerGn: 20_000_000_000n,
    promptBytes: 1024,
    maxTokens: 640,
    gnPerToken: 1000n,
  });
  assert.ok(tariff > 20_000_000_001n);

  const nearZero = evaluateOffer({
    offer: { minEscrow: '20000000001' },
    feeMultiplier: PLANCK,
    budgetPlanck: toPlanck('1.0'),
  });
  assert.equal(nearZero.signedMinBelowTariff, true);
  assert.equal(nearZero.recommendedEscrow, tariff);
  assert.equal(nearZero.fitsBudget, true);

  // 3.5 FLOP offer at 1.4x (4.9 FLOP fits 5.0 FLOP budget after 0.03 fee allowance = 4.97)
  const scaled14 = evaluateOffer({
    offer: { minEscrow: toPlanck('3.5') },
    feeMultiplier: (PLANCK * 140n) / 100n,
    budgetPlanck: toPlanck('5.0'),
  });
  assert.equal(scaled14.feeScaledMinEscrow, toPlanck('4.9'));
  assert.equal(scaled14.fitsBudget, true);

  // 3.5 FLOP offer at 4.86x exceeds 5.0 FLOP budget even though it fits at 1.0x
  const scaled486 = evaluateOffer({
    offer: { minEscrow: toPlanck('3.5') },
    feeMultiplier: (PLANCK * 486n) / 100n,
    budgetPlanck: toPlanck('5.0'),
  });
  assert.equal(scaled486.fitsAtNormalFees, true);
  assert.equal(scaled486.fitsBudget, false);
});

test('congested-testnet fixture detects OFFERS_BLOCKED_BY_FEE_CONGESTION', async () => {
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/congested-testnet.json', import.meta.url), 'utf8'));
  const provider = createFixtureProvider(fixture, { profile });
  const result = await checkOffers({
    provider,
    profile,
    budgetFlop: '5.0',
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
  });
  assert.ok(result.findings.some(f => f.code === 'OFFERS_BLOCKED_BY_FEE_CONGESTION' && f.severity === 'fail'));
  assert.equal(JSON.stringify(result).includes('"_eval"'), false);
});

test('near-zero-offer fixture flags OFFER_SIGNED_MIN_BELOW_TARIFF and filters unsafe endpoints', async () => {
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/near-zero-offer.json', import.meta.url), 'utf8'));
  fixture.http['https://flopmesh.com/api/session-offers'].data.data.push({
    endpoint: 'http://127.0.0.1:9000',
    model_slug: 'qwen/qwen3-8b',
    offer: {
      miner: '5Esw5GZaLg9CyoV8rTFR9pqVranJdsBYgXDgFrFsmVSfatn7',
      modelHash: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      minEscrow: '1000000000000000000',
      expiry: '559000',
      maxDuration: '1200',
      nonce: '99',
    },
  });
  const provider = createFixtureProvider(fixture, { profile });
  const result = await checkOffers({
    provider,
    profile,
    budgetFlop: '1.0',
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
  });
  assert.ok(result.findings.some(f => f.code === 'OFFER_ENDPOINT_UNSAFE' && f.severity === 'warn'));
  assert.ok(result.findings.some(f => f.code === 'OFFER_SIGNED_MIN_BELOW_TARIFF' && f.severity === 'warn'));
  assert.ok(result.findings.some(f => f.code === 'OFFERS_VIABLE' && f.severity === 'ok'));
});
