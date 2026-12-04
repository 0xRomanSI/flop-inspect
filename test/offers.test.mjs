import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { getProfile } from '../src/profiles.mjs';
import { createFixtureProvider } from '../src/chain.mjs';
import { checkOffers, evaluateOffer, sdkTurnTariff } from '../src/checks/offers.mjs';
import { PLANCK, toPlanck } from '../src/format.mjs';

const profile = getProfile('testnet');

test('escrow uses the offer minimum and the SDK tariff bound without multiplying the signed floor by chain fees', async () => {
  const { computeChannel: pricing } = await import('@flop-labs/sdk');
  const miner = '5EB8LxedQnjXWYWqFdpnpZPHXvZUAQsTeWW1oT1ngrwE5mYj';
  const entry = JSON.parse(readFileSync(new URL('./fixtures/near-zero-offer.json', import.meta.url), 'utf8'))
    .http['https://gateway.testnet.flop.network/v1/models'].data.data[0];
  const tariff = sdkTurnTariff({ pricing, entry, miner, basePerTurn: 1n, chainPricePerGn: 20_000_000_000n,
    promptBytes: 1024, maxTokens: 640 });
  assert.equal(tariff.kind, 'envelope_bound');
  assert.equal(tariff.basis, 'sdk_worst_case_turn_gn');
  assert.equal(tariff.envelope.contentShape, 'ascii_x_repeated');
  assert.equal(tariff.envelope.scope, 'this serialized request only');
  // 16 G_n per token over the canonical request bytes and 640 output tokens, not a constant 1000 per byte.
  const bytes = BigInt(pricing.encodeChatTurnEnvelope({ version: pricing.CHAT_TURN_VERSION, model: entry.id,
    messages: [{ role: 'user', content: 'x'.repeat(1024) }], max_tokens: 640 }).length);
  assert.equal(tariff.gnBound, 16n * (bytes + 640n));
  assert.ok(tariff.gnBound < 1000n * (1024n + 640n) / 50n, 'far below the v0.3.0 constant-1000 heuristic');
  assert.equal(tariff.valueRaw, 1n + 20_000_000_000n * tariff.gnBound);
  const tiny = evaluateOffer({ minEscrow: 20_000_000_001n, tariffEstimate: tariff.valueRaw, budget: PLANCK });
  assert.equal(tiny.signedMinBelowTariff, true);
  assert.equal(tiny.escrow, tariff.valueRaw);
  assert.equal(tiny.escrowFitsBudget, true);
  const advertised = evaluateOffer({ minEscrow: toPlanck('3.5'), tariffEstimate: tariff.valueRaw, budget: toPlanck('5') });
  assert.equal(advertised.escrow, toPlanck('3.5'));
  assert.equal(advertised.escrowFitsBudget, true);
});

test('the tariff is unknown, never guessed, when the miner has no catalog price', async () => {
  const { computeChannel: pricing } = await import('@flop-labs/sdk');
  const entry = JSON.parse(readFileSync(new URL('./fixtures/near-zero-offer.json', import.meta.url), 'utf8'))
    .http['https://gateway.testnet.flop.network/v1/models'].data.data[0];
  const base = { pricing, entry, basePerTurn: 1n, chainPricePerGn: 1n, promptBytes: 10, maxTokens: 10 };
  assert.deepEqual(sdkTurnTariff({ ...base, miner: '5DUKcejgUuKr3HYXepQAVHw5DGLdgxZNcVnMM3mhcERnasJ7' }),
    { kind: 'unknown', reason: 'miner_price_not_in_catalog' });
  assert.equal(sdkTurnTariff({ ...base, entry: null, miner: 'x' }).reason, 'model_not_in_catalog');
  assert.equal(sdkTurnTariff({ ...base, pricing: null, miner: 'x' }).reason, 'sdk_pricing_unavailable');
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

const MAILBOX = 'https://mailbox.testnet.flop.network/api/session-offers';
function manyOffers(count, cheapIndex, { endpoint = null } = {}) {
  const data = JSON.parse(readFileSync(new URL('./fixtures/near-zero-offer.json', import.meta.url), 'utf8'));
  const [template] = data.http[MAILBOX].data.data;
  const rows = Array.from({ length: count }, (_, i) => ({
    ...template, endpoint: endpoint ? endpoint(i) : undefined,
    offer: { ...template.offer, nonce: String(1000 + i),
      minEscrow: i === cheapIndex ? '500000000000000000' : '100000000000000000000' },
  }));
  return { data, rows };
}
function pagedProvider(data, rows, overrides = {}) {
  const provider = createFixtureProvider(data, { profile });
  const fetchJson = provider.fetchJson.bind(provider);
  return { ...provider, async fetchJson(url, options) {
    const parsed = new URL(url);
    if (parsed.origin + parsed.pathname === MAILBOX) {
      const offset = Number(parsed.searchParams.get('offset') ?? 0);
      const page = rows.slice(offset, offset + 50);
      return { url, status: 200, ok: true, data: { data: page,
        pagination: { total: rows.length, limit: 50, offset, hasMore: offset + 50 < rows.length } } };
    }
    if (overrides.fetchJson) return overrides.fetchJson(url, options, fetchJson);
    return fetchJson(url, options);
  } };
}

test('an affordable offer late in the feed is ranked into the sample instead of being cut by feed order', async () => {
  const { data, rows } = manyOffers(140, 131);
  const result = await checkOffers({ provider: pagedProvider(data, rows), profile, budgetFlop: '1.0', quoteOpen: true });
  assert.equal(result.data.offersSummary.rowsScanned, 140);
  assert.equal(result.data.offersSummary.pagesRead, 3);
  assert.equal(result.data.offersSummary.reportedTotal, 140);
  assert.equal(result.data.offersSummary.scanComplete, true);
  assert.equal(result.data.offersSummary.uniqueCandidates, 140);
  assert.equal(result.data.offersSummary.partial, true, 'only 12 of 140 candidates were verified');
  assert.equal(result.data.offers.length, 12);
  assert.equal(result.data.offers[0].signedMinEscrowRaw, '500000000000000000');
  assert.equal(result.data.offers[0].escrowFitsBudget, true);
  assert.ok(result.findings.some(f => f.code === 'OFFERS_ESCROW_WITHIN_BUDGET'));
  assert.ok(!result.findings.some(f => f.code === 'OFFERS_EXCEED_BUDGET'));
});

test('feed scanning is bounded and reports partial coverage', async () => {
  const { data, rows } = manyOffers(1000, 999);
  const result = await checkOffers({ provider: pagedProvider(data, rows), profile });
  assert.equal(result.data.offersSummary.pagesRead, 8);
  assert.equal(result.data.offersSummary.rowsScanned, 400);
  assert.equal(result.data.offersSummary.scanComplete, false);
  assert.equal(result.data.offersSummary.partial, true);
});

test('miner probe failures are classified and summarized without claiming an outage', async () => {
  const { data, rows } = manyOffers(3, 0, { endpoint: i => `https://miner${i}.example.org` });
  const { TransportReadError } = await import('../src/net.mjs');
  const provider = pagedProvider(data, rows, { fetchJson: async url => {
    if (url.startsWith('https://miner0.')) return { url, status: 200, ok: true, data: { version: '1.2.3' } };
    if (url.startsWith('https://miner1.')) return { url, status: 503, ok: false, data: null };
    throw new TransportReadError('Endpoint DNS resolution failed or timed out', 'DNS_FAILED');
  } });
  const result = await checkOffers({ provider, profile, probeMiners: true });
  const probes = result.data.minerProbes;
  assert.deepEqual([probes.probed, probes.reachable, probes.httpError, probes.unreachable], [3, 1, 1, 1]);
  const found = result.findings.find(f => f.code === 'MINER_PROBES_INCOMPLETE');
  assert.deepEqual([found.severity, found.origin, found.confidence], ['warn', 'unknown', 'likely']);
  assert.equal(result.data.minerHealth.find(row => row.endpoint.includes('miner2')).failureCode, 'DNS_FAILED');
});

test('offers without a public endpoint report probes as not performed, not failed', async () => {
  const { data, rows } = manyOffers(2, 0);
  const result = await checkOffers({ provider: pagedProvider(data, rows), profile, probeMiners: true });
  assert.ok(result.findings.some(f => f.code === 'MINER_PROBES_NOT_PERFORMED' && f.severity === 'info'));
  assert.equal(result.data.minerProbes.offersWithoutEndpoint, 2);
});
