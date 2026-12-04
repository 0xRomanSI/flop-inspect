import { hexToU8a } from '@polkadot/util';
import { decodeAddress } from '@polkadot/util-crypto';
import { finding } from '../model.mjs';
import { formatFlop, sanitizeText, toPlanck } from '../format.mjs';
import { parseExternalUrl } from '../net.mjs';

const HEX32 = /^0x[0-9a-f]{64}$/i;
const HEX64 = /^0x[0-9a-f]{128}$/i;
const PAGE_SIZE = 50;
const EXPIRY_MARGIN = 30n;

function unsigned(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'string' && /^\d{1,39}$/.test(value)) return BigInt(value);
  throw new Error('Expected an exact unsigned offer quantity');
}

export function turnTariffBound({ basePerTurn, pricePerGn, promptBytes, maxTokens, gnPerToken = 1000n }) {
  return basePerTurn + pricePerGn * gnPerToken * BigInt(promptBytes + maxTokens);
}

export function evaluateOffer({ minEscrow, tariffEstimate = null, budget = null }) {
  const escrow = tariffEstimate !== null && tariffEstimate > minEscrow ? tariffEstimate : minEscrow;
  return {
    escrow,
    signedMinBelowTariff: tariffEstimate !== null && minEscrow < tariffEstimate,
    escrowFitsBudget: budget === null ? null : escrow <= budget,
  };
}

function parseOffer(row, bestNumber) {
  const raw = row?.offer;
  if (!raw || raw.forward || !/^[1-9A-HJ-NP-Za-km-z]{40,60}$/.test(raw.miner) || !HEX32.test(raw.modelHash)) return null;
  const minEscrow = unsigned(raw.minEscrow);
  const expiry = unsigned(raw.expiry);
  const maxDuration = unsigned(raw.maxDuration);
  const nonce = unsigned(raw.nonce);
  if (minEscrow <= 0n || maxDuration <= 0n || (bestNumber !== null && expiry <= bestNumber + EXPIRY_MARGIN)) return null;
  return { ...raw, minEscrow, expiry, maxDuration, nonce, modelHash: raw.modelHash.toLowerCase() };
}

function sameTerms(a, b) {
  return ['miner', 'modelHash', 'precision', 'enclaveKey', 'minEscrow', 'maxTurns', 'maxDuration',
    'reattestEvery', 'capacityHint', 'expiry', 'nonce', 'feeProfile'].every(key => a[key] === b[key]);
}

function validSignature(offer, signature, genesis, sdk) {
  if (!HEX64.test(signature) || !HEX32.test(offer.enclaveKey) ||
      ![offer.precision, offer.maxTurns, offer.reattestEvery, offer.capacityHint].every(Number.isSafeInteger)) return false;
  const message = sdk.sessionOfferMessage(hexToU8a(genesis), {
    ...offer, modelHash: hexToU8a(offer.modelHash), enclaveKey: hexToU8a(offer.enclaveKey),
  });
  return sdk.verify(decodeAddress(offer.miner), message, hexToU8a(signature));
}

function reportedVersion(value) {
  return typeof value === 'string' && /^v?\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(value) ? value : null;
}

function counter(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function summarizeIndexerFacts(facts) {
  if (!facts || typeof facts !== 'object') return null;
  const reliability = facts.reliability;
  return {
    evidenceBasis: 'indexer_response',
    active: typeof facts.active === 'boolean' ? facts.active : null,
    blacklisted: typeof facts.blacklisted === 'boolean' ? facts.blacklisted : null,
    reliability: reliability ? {
      settledCount: counter(reliability.settledCount), timeoutCount: counter(reliability.timeoutCount),
      voidedCount: counter(reliability.voidedCount), offerOpenFailedCount: counter(reliability.offerOpenFailedCount),
      fraudUpheld: counter(reliability.fraudUpheld),
    } : null,
  };
}

export async function checkOffers({
  provider, profile, indexers = null, budgetFlop = null, modelFilter = null,
  promptBytes = 1024, maxTokens = 640, probeMiners = false, quoteOpen = false,
}) {
  const findings = [];
  const errors = [];
  const data = {};
  const add = (code, severity, title, summary, recommendations = [], confidence = 'confirmed') =>
    findings.push(finding({ code, category: 'offers', severity, confidence, title, summary, recommendations }));
  const result = { findings, data, errors };
  const feeds = indexers ?? profile.defaultIndexers;
  if (!feeds.length) {
    add('NO_INDEXERS_CONFIGURED', 'info', 'No default offer feed for this network',
      'An explicitly selected HTTPS feed can be inspected with --indexer.');
    return result;
  }
  const live = provider.sourceMode === 'live';
  const catalogRead = profile.gateway
    ? provider.fetchJson(`${profile.gateway}/v1/models`).catch(() => null) : null;
  const [snapshot, catalogResponse] = await Promise.all([
    provider.getSnapshot().catch(() => null), catalogRead,
  ]);
  if (snapshot?.genesisMismatch) {
    add('GENESIS_MISMATCH', 'fail', 'RPC genesis differs from the network pin',
      'Offer signatures and on-chain facts are bound to the selected genesis.');
    return result;
  }
  if (!snapshot || snapshot.bestNumber === null) {
    errors.push({ source: 'rpc', fatal: true, message: 'Offer expiry and chain admission could not be assessed. Listings remain available as hints.' });
  }

  const sdkLoad = live ? import('@flop-labs/sdk').then(async ({ computeChannel }) => {
    await computeChannel.ready();
    return computeChannel;
  }).catch(() => null) : null;
  const deepRead = snapshot ? provider.getDeepSnapshot().catch(() => null) : null;
  const budget = budgetFlop === null ? null : toPlanck(budgetFlop);
  const filter = modelFilter?.toLowerCase();
  const catalog = new Map();
  const catalogAvailable = catalogResponse?.ok === true && Array.isArray(catalogResponse.data?.data);
  if (catalogAvailable) {
    for (const model of catalogResponse.data.data.slice(0, 200)) {
      const hash = model?.['x-flop']?.model_hash;
      if (HEX32.test(hash) && typeof model.id === 'string') {
        const key = hash.toLowerCase();
        const ids = catalog.get(key) ?? [];
        ids.push(sanitizeText(model.id, 120));
        catalog.set(key, ids);
      }
    }
  }
  const matchedHashes = filter ? [...catalog].filter(([, ids]) =>
    ids.some(id => id.toLowerCase().includes(filter))).map(([hash]) => hash) : [];
  if (filter && !HEX32.test(filter) && !matchedHashes.length) {
    add('MODEL_FILTER_NO_MATCH', 'warn', 'No matching model identity in the sampled gateway catalog',
      'Inspect matches by indexer label or supply an exact model hash.', [], 'unknown');
  }
  const hashes = HEX32.test(filter) ? [filter] : matchedHashes.slice(0, 4);
  const tasks = feeds.flatMap(feed => (hashes.length ? hashes : [null]).map(hash => ({ feed, hash })));
  const pages = await Promise.all(tasks.map(async ({ feed, hash }) => {
    const url = new URL(`${feed.replace(/\/$/, '')}/api/session-offers`);
    url.searchParams.set('limit', String(PAGE_SIZE));
    if (snapshot?.bestNumber != null) url.searchParams.set('minExpiry', String(snapshot.bestNumber + EXPIRY_MARGIN + 1n));
    if (hash) url.searchParams.set('model', hash);
    try {
      const response = await provider.fetchJson(url.href);
      if (response.ok && Array.isArray(response.data?.data)) {
        return { feed, hash, rows: response.data.data.slice(0, PAGE_SIZE),
          hasMore: response.data.pagination?.hasMore === true || response.data.data.length >= PAGE_SIZE };
      }
    } catch {
      // All unavailable responses use the same diagnostic and preserve partial results.
    }
    return { feed, hash, rows: null, hasMore: null };
  }));

  const [sdk, deep] = await Promise.all([sdkLoad, deepRead]);
  if (live && !sdk) add('OFFER_CRYPTO_UNAVAILABLE', 'warn', 'Offer signature verifier unavailable',
    'Treat sampled listings as advertised supply.', [], 'unknown');
  if (live && snapshot && !deep) add('OFFER_METADATA_UNAVAILABLE', 'warn', 'Offer admission metadata unavailable',
    'Signature checks can still run. Nonce, registration, calibration, runtime limits and tariff may be unavailable.', [], 'unknown');

  const selected = new Map();
  const conflicting = new Set();
  let rejected = 0;
  let unsafeEndpoints = 0;
  for (const { feed, hash, rows } of pages) {
    if (!rows) {
      errors.push({ source: new URL(feed).origin, fatal: false, message: 'Offer feed unavailable or returned an unexpected payload.' });
      continue;
    }
    for (const row of rows) {
      let offer;
      try {
        offer = parseOffer(row, snapshot?.bestNumber ?? null);
        if (!offer || (hash && offer.modelHash !== hash) || (sdk && !validSignature(offer, row.minerSignature, profile.genesisHash, sdk))) {
          rejected++;
          continue;
        }
      } catch {
        rejected++;
        continue;
      }
      const slug = sanitizeText(catalog.get(offer.modelHash)?.find(id => !filter || id.toLowerCase().includes(filter)) ?? row.model_slug ?? row.modelSlug ?? offer.modelHash, 120);
      if (filter && !hash && !slug.toLowerCase().includes(filter)) continue;
      const advertised = row.venue?.endpoint ?? row.endpoint;
      let endpoint = null;
      if (advertised) {
        try {
          const url = parseExternalUrl(advertised);
          if (url.port || url.search) throw new Error('Expected default HTTPS port and no query');
          endpoint = url.origin;
        } catch {
          unsafeEndpoints++;
        }
      }
      const key = `${offer.miner}|${offer.nonce}`;
      const signature = row.minerSignature;
      const prior = selected.get(key);
      if (prior && !sameTerms(prior.offer, offer)) {
        conflicting.add(key);
        selected.delete(key);
      } else if (!prior && !conflicting.has(key)) {
        selected.set(key, { offer, slug, endpoint, feed, signature, facts: row.onChainFacts });
      }

    }
  }

  const modelReads = new Map();
  const minerReads = new Map();
  async function inspect({ offer, slug, endpoint, feed, signature, facts }) {
    const memo = async (cache, key, read) => {
      if (!cache.has(key)) cache.set(key, Promise.resolve().then(read).catch(() => null));
      return cache.get(key);
    };
    const [model, miner, nonceUnused] = await Promise.all([
      memo(modelReads, offer.modelHash, () => provider.getModelInfo(offer.modelHash)),
      deep && sdk ? memo(minerReads, offer.miner, () => provider.getMinerInfo(offer.miner, sdk)) : null,
      deep && live ? provider.isOfferNonceUnused(offer.miner, offer.nonce).catch(() => null) : null,
    ]);
    const price = model?.pricePerGn;
    const tariffEstimate = price > 0n && deep?.basePerTurn != null
      ? turnTariffBound({ basePerTurn: deep.basePerTurn, pricePerGn: price, promptBytes, maxTokens }) : null;
    const evaluation = evaluateOffer({ minEscrow: offer.minEscrow, tariffEstimate, budget });
    let feeProfileMatches = null;
    if (live && deep && sdk) {
      try { feeProfileMatches = (await provider.getOfferFeeProfile(sdk)) === offer.feeProfile; }
      catch { /* runtime profile unavailable */ }
    }
    const maxTurnsAccepted = live && deep?.maxSettlementTurns != null
      ? offer.maxTurns > 0 && offer.maxTurns <= deep.maxSettlementTurns : null;
    const fresh = snapshot?.bestNumber != null ? offer.expiry > snapshot.bestNumber + EXPIRY_MARGIN : null;
    const checks = [fresh, nonceUnused, feeProfileMatches, maxTurnsAccepted,
      model?.verified ?? null, miner?.active ?? null, miner?.calibration?.current ?? null];
    const admission = checks.includes(false) ? 'blocked' : sdk && checks.every(check => check === true)
      ? 'passes_sampled_chain_checks' : 'unconfirmed';
    let openFeeRaw = null;
    if (quoteOpen && (admission === 'passes_sampled_chain_checks' || !live)) {
      try {
        // Placeholder fixed-size keys, hashes and agent signature contribute to the call's encoded length only.
        const call = sdk ? sdk.offerOpenCall({ offer: { ...offer, modelHash: hexToU8a(offer.modelHash),
          enclaveKey: hexToU8a(offer.enclaveKey) }, minerSignature: hexToU8a(signature),
          measuredRoot: new Uint8Array(32), decodePolicyHash: new Uint8Array(32),
          agentKey: new Uint8Array(32), agentSignature: new Uint8Array(64), escrow: evaluation.escrow }) : null;
        openFeeRaw = (await provider.getFeeQuote('open', null, call))?.toString() ?? null;
      } catch { /* fee quote remains unavailable */ }
    }
    return {
      feed: new URL(feed).origin, miner: offer.miner, modelHash: offer.modelHash, slug, endpoint,
      signatureVerified: sdk ? true : null, nonceUnused, feeProfileMatches, maxTurnsAccepted, fresh,
      modelVerified: model?.verified ?? null, minerCalibration: miner?.calibration ?? null, minerRegistration: miner,
      indexerObservations: summarizeIndexerFacts(facts), admission, openFeeRaw,
      advertisedCapacityHint: Number.isSafeInteger(offer.capacityHint) ? offer.capacityHint : null,
      serviceReadiness: 'unverified',
      expiryBlock: String(offer.expiry), maxDurationBlocks: String(offer.maxDuration),
      signedMinEscrowRaw: String(offer.minEscrow), signedMinEscrowFlop: formatFlop(offer.minEscrow, 18),
      tariffEstimateRaw: tariffEstimate?.toString() ?? null,
      estimatedEscrowRaw: String(evaluation.escrow), ...evaluation, escrow: undefined,
    };
  }

  // Process independent chain reads in small batches and bound each invocation.
  const offers = [];
  const limit = quoteOpen ? 12 : PAGE_SIZE;
  const bounded = [...selected.values()].slice(0, limit);
  for (let offset = 0; offset < bounded.length; offset += 10) {
    offers.push(...await Promise.all(bounded.slice(offset, offset + 10).map(inspect)));
  }
  offers.sort((a, b) => BigInt(a.estimatedEscrowRaw) < BigInt(b.estimatedEscrowRaw) ? -1
    : BigInt(a.estimatedEscrowRaw) > BigInt(b.estimatedEscrowRaw) ? 1 : 0);

  if (probeMiners) {
    // Optional reachability only. URL ownership and session readiness require SDK evidence.
    const endpoints = [...new Set(offers.map(offer => offer.endpoint).filter(Boolean))].slice(0, 3);
    data.minerHealth = await Promise.all(endpoints.map(async endpoint => {
      try {
        const response = await provider.fetchJson(`${endpoint}/health`, { timeoutMs: 8000, maxBytes: 32768 });
        return { endpoint, status: response.status, reachable: true, tls: response.tls ?? null,
          dns: live ? 'public_pinned' : null, softwareVersion: reportedVersion(response.data?.version),
          softwareCompatibility: 'unknown', serviceReadiness: 'unverified' };
      } catch (error) {
        return { endpoint, status: null, reachable: false, failureCode: error?.code ?? 'TRANSPORT_ERROR' };
      }
    }));
  }

  data.offers = offers;
  data.market = {
    catalogAvailable, catalogCoverage: 'gateway_catalog', offerCoverage: 'bounded_indexer_sample',
    models: [...catalog].map(([modelHash, ids]) => {
      const matching = offers.filter(offer => offer.modelHash === modelHash);
      return { modelHash, ids, sampled: matching.length,
        signaturesVerified: matching.filter(offer => offer.signatureVerified === true).length,
        passesSampledChainChecks: matching.filter(offer => offer.admission === 'passes_sampled_chain_checks').length };
    }),
  };
  const withinBudget = offers.filter(offer => offer.escrowFitsBudget === true).length;
  data.offersSummary = {
    totalOffers: offers.length, rejected, conflictingNonces: conflicting.size, withinBudget,
    signaturesVerified: offers.filter(offer => offer.signatureVerified === true).length,
    passesSampledChainChecks: offers.filter(offer => offer.admission === 'passes_sampled_chain_checks').length,
    failedPages: pages.filter(page => !page.rows).length,
    partial: pages.some(page => page.hasMore !== false) || selected.size > limit || matchedHashes.length > 4,
    budgetRaw: budget?.toString() ?? null, includesTransactionFees: false,
  };
  if (unsafeEndpoints) add('OFFER_ENDPOINT_UNSAFE', 'warn', 'Ignored unsafe advertised miner endpoints',
    `${unsafeEndpoints} endpoint URL(s) failed public HTTPS validation.`);
  if (conflicting.size) add('OFFER_NONCE_CONFLICT', 'warn', 'Conflicting offers share a miner nonce',
    'Conflicting listings were omitted from the candidate sample.');
  if (pages.every(page => !page.rows)) {
    add('OFFER_FEEDS_UNAVAILABLE', 'warn', 'No offer feed could be read', 'Offer availability is unknown.',
      ['Retry the official mailbox or specify a trusted HTTPS feed.'], 'unknown');
  } else if (!offers.length) {
    add('NO_LIVE_OFFERS', 'warn', 'No matching offers in the sampled pages',
      'Listings can be empty, paginated, stale, invalid or too near expiry. Check again with a model hash.');
  } else {
    add('OFFERS_DISCOVERED', 'info', `${offers.length} offer(s) examined`,
      'Check nonce, model and calibration evidence, then use the official SDK to verify endpoint authorization and session readiness.');
  }
  if (catalogAvailable && data.market.models.some(model => model.passesSampledChainChecks === 0)) {
    add('CATALOG_MODELS_WITHOUT_CONFIRMED_OFFER', 'info', 'Catalog entries lack a passing offer in the sample',
      'A listed model and a currently usable direct offer are different observations. Bounded coverage leaves global availability unknown.');
  }
  if (offers.some(offer => offer.signedMinBelowTariff)) {
    add('OFFER_SIGNED_MIN_BELOW_TARIFF', 'warn', 'A listed minimum falls below the estimated one-turn tariff',
      'The estimate uses finalized market price and a workload proxy. Recheck actual metered G_n and any pinned channel price.', [], 'likely');
  }
  if (budget !== null && offers.length && !withinBudget) {
    add('OFFERS_EXCEED_BUDGET', 'fail', 'Sampled escrow requirements exceed the configured budget',
      'Comparison uses the published minimum and estimated one-turn tariff, with transaction fees excluded.',
      ['Wait for an affordable offer or select another model. Keep a separate allowance for open and recovery fees.']);
  } else if (withinBudget) {
    add('OFFERS_ESCROW_WITHIN_BUDGET', 'info', `${withinBudget} sampled escrow estimate(s) fit the budget`,
      'This comparison excludes transaction fees. Admission, endpoint readiness and current capacity require separate verification.');
  }
  return result;
}
