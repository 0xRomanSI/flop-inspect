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
  if (!raw || raw.forward || typeof raw.miner !== 'string' || !HEX32.test(raw.modelHash)) return null;
  const minEscrow = unsigned(raw.minEscrow);
  const expiry = unsigned(raw.expiry);
  const maxDuration = unsigned(raw.maxDuration);
  const nonce = unsigned(raw.nonce);
  if (minEscrow <= 0n || maxDuration <= 0n || expiry <= bestNumber + EXPIRY_MARGIN) return null;
  return { ...raw, minEscrow, expiry, maxDuration, nonce, modelHash: raw.modelHash.toLowerCase() };
}

function validSignature(offer, signature, genesis, sdk) {
  if (!HEX64.test(signature) || !HEX32.test(offer.enclaveKey) ||
      ![offer.precision, offer.maxTurns, offer.reattestEvery, offer.capacityHint].every(Number.isSafeInteger)) return false;
  const message = sdk.sessionOfferMessage(hexToU8a(genesis), {
    ...offer, modelHash: hexToU8a(offer.modelHash), enclaveKey: hexToU8a(offer.enclaveKey),
  });
  return sdk.verify(decodeAddress(offer.miner), message, hexToU8a(signature));
}

export async function checkOffers({
  provider, profile, indexers = null, budgetFlop = null, modelFilter = null,
  promptBytes = 1024, maxTokens = 640, probeMiners = false,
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
  let snapshot;
  try {
    snapshot = await provider.getSnapshot();
  } catch {
    errors.push({ source: 'rpc', fatal: true, message: 'Finalized chain state was unavailable for offer comparison.' });
    return result;
  }
  if (snapshot.genesisMismatch) {
    add('GENESIS_MISMATCH', 'fail', 'RPC genesis differs from the network pin',
      'Offer signatures and on-chain facts are bound to the selected genesis.');
    return result;
  }

  const live = provider.sourceMode === 'live';
  const sdk = live ? (await import('@flop-labs/sdk')).computeChannel : null;
  if (sdk) await sdk.ready();
  const budget = budgetFlop === null ? null : toPlanck(budgetFlop);
  const filter = modelFilter?.toLowerCase();
  const catalog = new Map();
  if (filter && !HEX32.test(filter) && live) {
    try {
      const response = await provider.fetchJson(`${profile.gateway}/v1/models`);
      if (!response.ok || !Array.isArray(response.data?.data)) throw new Error();
      for (const model of response.data.data) {
        const hash = model?.['x-flop']?.model_hash;
        if (HEX32.test(hash) && typeof model.id === 'string' && model.id.toLowerCase().includes(filter)) {
          catalog.set(hash.toLowerCase(), model.id);
        }
      }
    } catch {
      errors.push({ source: 'gateway', fatal: false, message: 'Could not resolve the model filter using the public catalog. Try a model hash.' });
      return result;
    }
    if (!catalog.size) {
      add('MODEL_FILTER_NO_MATCH', 'warn', 'Model filter matched no public catalog entry',
        'Use a model hash to inspect identities outside the public catalog.');
      return result;
    }
  }
  const hashes = HEX32.test(filter) ? [filter] : [...catalog.keys()].slice(0, 4);
  const tasks = feeds.flatMap(feed => (hashes.length ? hashes : [null]).map(hash => ({ feed, hash })));
  const pages = await Promise.all(tasks.map(async ({ feed, hash }) => {
    const url = new URL(`${feed.replace(/\/$/, '')}/api/session-offers`);
    url.searchParams.set('limit', String(PAGE_SIZE));
    url.searchParams.set('minExpiry', String(snapshot.bestNumber + EXPIRY_MARGIN + 1n));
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

  const selected = new Map();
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
        offer = parseOffer(row, snapshot.bestNumber);
        if (!offer || (hash && offer.modelHash !== hash) || (sdk && !validSignature(offer, row.minerSignature, snapshot.genesisHash, sdk))) {
          rejected++;
          continue;
        }
      } catch {
        rejected++;
        continue;
      }
      const slug = sanitizeText(catalog.get(offer.modelHash) ?? row.model_slug ?? row.modelSlug ?? offer.modelHash, 120);
      if (filter && !hash && !slug.toLowerCase().includes(filter)) continue;
      const advertised = row.venue?.endpoint ?? row.endpoint;
      let endpoint = null;
      if (advertised) {
        try {
          endpoint = parseExternalUrl(advertised).origin;
        } catch {
          unsafeEndpoints++;
        }
      }
      const key = `${offer.miner}|${offer.nonce}`;
      if (!selected.has(key)) selected.set(key, { offer, slug, endpoint, feed });
    }
  }

  const modelReads = new Map();
  const minerReads = new Map();
  async function inspect({ offer, slug, endpoint, feed }) {
    const memo = async (cache, key, read) => {
      if (!cache.has(key)) cache.set(key, Promise.resolve().then(read).catch(() => null));
      return cache.get(key);
    };
    const [model, miner, nonceUnused] = await Promise.all([
      memo(modelReads, offer.modelHash, () => provider.getModelInfo(offer.modelHash)),
      live ? memo(minerReads, offer.miner, () => provider.getMinerInfo(offer.miner, sdk)) : null,
      live ? provider.isOfferNonceUnused(offer.miner, offer.nonce).catch(() => null) : null,
    ]);
    const price = model?.pricePerGn;
    const tariffEstimate = price > 0n && snapshot.basePerTurn !== null
      ? turnTariffBound({ basePerTurn: snapshot.basePerTurn, pricePerGn: price, promptBytes, maxTokens }) : null;
    const evaluation = evaluateOffer({ minEscrow: offer.minEscrow, tariffEstimate, budget });
    let feeProfileMatches = null;
    if (live) {
      try { feeProfileMatches = (await provider.getOfferFeeProfile(sdk)) === offer.feeProfile; }
      catch { /* runtime profile unavailable */ }
    }
    return {
      feed: new URL(feed).origin, miner: offer.miner, modelHash: offer.modelHash, slug, endpoint,
      signatureVerified: live ? true : null, nonceUnused, feeProfileMatches,
      maxTurnsAccepted: live && snapshot.maxSettlementTurns !== null
        ? offer.maxTurns > 0 && offer.maxTurns <= snapshot.maxSettlementTurns : null,
      modelVerified: model?.verified ?? null, minerCalibration: miner,
      expiryBlock: String(offer.expiry), maxDurationBlocks: String(offer.maxDuration),
      signedMinEscrowRaw: String(offer.minEscrow), signedMinEscrowFlop: formatFlop(offer.minEscrow, 18),
      tariffEstimateRaw: tariffEstimate?.toString() ?? null,
      estimatedEscrowRaw: String(evaluation.escrow), ...evaluation, escrow: undefined,
    };
  }

  // Process independent chain reads in small batches and bound each invocation.
  const offers = [];
  const bounded = [...selected.values()].slice(0, PAGE_SIZE);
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
        return { endpoint, status: response.status, reachable: true };
      } catch {
        return { endpoint, status: null, reachable: false };
      }
    }));
  }

  data.offers = offers;
  const withinBudget = offers.filter(offer => offer.escrowFitsBudget === true).length;
  data.offersSummary = {
    totalOffers: offers.length, rejected, withinBudget, failedPages: errors.length,
    partial: pages.some(page => page.hasMore !== false) || selected.size > PAGE_SIZE || catalog.size > 4,
    budgetRaw: budget?.toString() ?? null, includesTransactionFees: false,
  };
  if (unsafeEndpoints) add('OFFER_ENDPOINT_UNSAFE', 'warn', 'Ignored unsafe advertised miner endpoints',
    `${unsafeEndpoints} endpoint URL(s) failed public HTTPS validation.`);
  if (errors.length === pages.length) {
    add('OFFER_FEEDS_UNAVAILABLE', 'warn', 'No offer feed could be read', 'Offer availability is unknown.',
      ['Retry the official mailbox or specify a trusted HTTPS feed.'], 'unknown');
  } else if (!offers.length) {
    add('NO_LIVE_OFFERS', 'warn', 'No matching offers in the sampled pages',
      'Listings can be empty, paginated, stale, invalid or too near expiry. Check again with a model hash.');
  } else {
    add('OFFERS_DISCOVERED', 'info', `${offers.length} offer(s) examined`,
      'Check nonce, model and calibration evidence, then use the official SDK to verify endpoint authorization and session readiness.');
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
