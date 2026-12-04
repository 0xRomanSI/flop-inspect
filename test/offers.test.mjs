import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { getProfile } from '../src/profiles.mjs';
import { createFixtureProvider } from '../src/chain.mjs';
import { checkOffers, evaluateOffer, turnTariffBound } from '../src/checks/offers.mjs';
import { PLANCK, toPlanck } from '../src/format.mjs';

const profile = getProfile('testnet');

test('escrow uses the offer minimum and tariff without multiplying the signed floor by chain fees', () => {
  const tariffEstimate = turnTariffBound({
    basePerTurn: 1n, pricePerGn: 20_000_000_000n, promptBytes: 1024, maxTokens: 640,
  });
  const tiny = evaluateOffer({ minEscrow: 20_000_000_001n, tariffEstimate, budget: PLANCK });
  assert.equal(tiny.signedMinBelowTariff, true);
  assert.equal(tiny.escrow, tariffEstimate);
  assert.equal(tiny.escrowFitsBudget, true);
  const advertised = evaluateOffer({ minEscrow: toPlanck('3.5'), tariffEstimate, budget: toPlanck('5') });
  assert.equal(advertised.escrow, toPlanck('3.5'));
  assert.equal(advertised.escrowFitsBudget, true);
});

test('congested-testnet fixture detects OFFERS_EXCEED_BUDGET', async () => {
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/congested-testnet.json', import.meta.url), 'utf8'));
  const provider = createFixtureProvider(fixture, { profile });
  const result = await checkOffers({
    provider,
    profile,
    budgetFlop: '5.0',
  });
  assert.ok(result.findings.some(f => f.code === 'OFFERS_EXCEED_BUDGET' && f.severity === 'fail'));
  assert.equal(JSON.stringify(result).includes('"_eval"'), false);
});

test('near-zero-offer fixture flags OFFER_SIGNED_MIN_BELOW_TARIFF and filters unsafe endpoints', async () => {
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/near-zero-offer.json', import.meta.url), 'utf8'));
  fixture.http['https://mailbox.testnet.flop.network/api/session-offers'].data.data.push({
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
  });
  assert.ok(result.findings.some(f => f.code === 'OFFER_ENDPOINT_UNSAFE' && f.severity === 'warn'));
  assert.ok(result.findings.some(f => f.code === 'OFFER_SIGNED_MIN_BELOW_TARIFF' && f.severity === 'warn'));
  assert.ok(result.findings.some(f => f.code === 'OFFERS_ESCROW_WITHIN_BUDGET' && f.severity === 'info'));
});

test('official mailbox rows without an endpoint are retained and a failed feed is not an empty feed', async () => {
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/near-zero-offer.json', import.meta.url), 'utf8'));
  const feed = fixture.http['https://mailbox.testnet.flop.network/api/session-offers'];
  delete feed.data.data[0].endpoint;
  const provider = createFixtureProvider(fixture, { profile });
  const result = await checkOffers({ provider, profile });
  assert.equal(result.data.offers.length, 1);
  assert.equal(result.data.offers[0].endpoint, null);
  assert.equal(result.data.offers[0].signatureVerified, null);
  feed.status = 503;
  const failure = await checkOffers({ provider, profile });
  assert.ok(failure.findings.some(f => f.code === 'OFFER_FEEDS_UNAVAILABLE'));
  assert.ok(!failure.findings.some(f => f.code === 'NO_LIVE_OFFERS'));
});
