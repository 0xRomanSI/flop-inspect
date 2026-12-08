import { hexToU8a } from '@polkadot/util';
import { decodeAddress } from '@polkadot/util-crypto';
import { finding, transportFailure } from '../model.mjs';
import { formatFlop, sanitizeText, toPlanck } from '../format.mjs';
import { CATALOG_MAX_BYTES, parseExternalUrl } from '../net.mjs';
import { describeGate, qualifyRuntime } from '../runtime-gate.mjs';

const HEX32 = /^0x[0-9a-f]{64}$/i;
const HEX64 = /^0x[0-9a-f]{128}$/i;
const PAGE_SIZE = 50;
const MAX_PAGES = 8; // per run, shared across feeds and model filters: at most 400 rows
const MAX_PRICED_MODELS = 20;
const PROBE_LIMIT = 3;
const PROBE_TIMEOUT_MS = 8000;
const EXPIRY_MARGIN = 30n;

function unsigned(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'string' && /^\d{1,39}$/.test(value)) return BigInt(value);
  throw new Error('Expected an exact unsigned offer quantity');
}

/**
 * One-turn tariff bound from the official SDK direct-path pricing: the miner's published per-token
 * G_n rates for this model (gateway catalog), bounded by `worstCaseTurnGn` over ONE reference request
 * (a single user message of `promptBytes` ASCII "x" bytes and `maxTokens` output), priced at
 * `BasePerTurn + pricePerGn * G_n`. The bound holds for that serialized envelope only: other content
 * of the same length can serialize to more bytes (JSON escaping, multibyte text) and need more work.
 * Returns `{ kind: 'unknown', reason }` instead of guessing when any input is missing.
 */
export function sdkTurnTariff({ pricing, entry, miner, basePerTurn, chainPricePerGn = null, priceResolution = null, promptBytes, maxTokens, nowMs }) {
  if (!pricing) return { kind: 'unknown', reason: 'sdk_pricing_unavailable' };
  if (!entry) return { kind: 'unknown', reason: 'model_not_in_catalog' };
  if (basePerTurn === null || basePerTurn === undefined) return { kind: 'unknown', reason: 'base_per_turn_unavailable' };
  let model;
  try {
    model = pricing.directModelFromCatalog(entry, miner, nowMs);
  } catch {
    return { kind: 'unknown', reason: 'miner_price_not_in_catalog' };
  }
  const source = entry['x-flop'].price_sources.find(row => row?.miner_address === miner) ?? null;
  // The bound uses the price the chain would pin at the selected block (SDK readModelPricePerGn
  // semantics). A catalog price never substitutes for an unknown, absent or refused chain price; it can
  // only describe an informative scenario that cannot qualify a candidate.
  const resolution = priceResolution ?? (chainPricePerGn === null || chainPricePerGn === undefined
    ? { status: 'unknown', basis: 'price_resolution_not_read' }
    : chainPricePerGn > 0n ? { status: 'market_price', basis: 'market_epoch_price_per_gflop' }
      : { status: 'refused_zero_price', basis: 'chain_refuses_zero_market_price' });
  const catalogPrice = typeof source?.flop_per_gn === 'string' && /^\d{1,20}(?:\.\d{1,18})?$/.test(source.flop_per_gn)
    ? toPlanck(source.flop_per_gn) : null;
  let pricePerGn = null;
  let priceSource = null;
  if (resolution.status === 'market_price') {
    pricePerGn = BigInt(resolution.pricePerGnRaw ?? chainPricePerGn);
    priceSource = 'chain_model_price';
  } else if (resolution.status === 'legacy_rate') {
    pricePerGn = 1n;
    priceSource = 'legacy_rate_runtime_without_pin';
  } else if (resolution.status === 'refused_zero_price') {
    return { kind: 'refused', reason: 'chain_refuses_zero_market_price', priceResolution: resolution };
  }
  if (!pricePerGn) {
    return { kind: 'unknown', reason: resolution.status === 'market_absent' ? 'market_price_absent_unpredictable' : 'chain_price_unknown',
      priceResolution: resolution,
      // Informative only: never an escrow bound, never qualifies a candidate.
      catalogScenario: catalogPrice ? { kind: 'catalog_price_scenario', catalogPricePerGnRaw: catalogPrice.toString(),
        qualifies: false, note: 'catalog flop_per_gn is not the price the chain pins' } : null };
  }
  // The reference request must fit the model's published output cap, or no request of that shape is supported.
  if (Number.isSafeInteger(model.maxOutputTokens) && maxTokens > model.maxOutputTokens) {
    return { kind: 'unknown', reason: 'max_tokens_exceeds_model_output_cap' };
  }
  const envelope = { version: pricing.CHAT_TURN_VERSION, model: entry.id,
    messages: [{ role: 'user', content: 'x'.repeat(promptBytes) }], max_tokens: maxTokens };
  let gn;
  let encodedBytes = null;
  try {
    gn = pricing.worstCaseTurnGn(model.price, model.contextLength, envelope);
    encodedBytes = pricing.encodeChatTurnEnvelope ? pricing.encodeChatTurnEnvelope(envelope).length : null;
  } catch {
    return { kind: 'unknown', reason: 'worst_case_gn_unavailable' };
  }
  return {
    kind: 'envelope_bound', basis: 'sdk_worst_case_turn_gn', valueRaw: basePerTurn + pricePerGn * gn,
    envelope: { messages: 1, role: 'user', contentBytes: promptBytes, contentShape: 'ascii_x_repeated',
      encodedBytes, maxTokens, scope: 'this serialized request only' },
    gnBound: gn, pricePerGnRaw: pricePerGn, priceSource, priceResolution: resolution,
    gnPerPromptToken: source?.gn_per_prompt_token ?? null, gnPerCompletionToken: source?.gn_per_completion_token ?? null,
    contextLength: model.contextLength ?? null, priceExpiresAt: model.priceExpiresAt ?? null, reason: null,
  };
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

/**
 * Runtime identity gate for offer admission: the profile's spec name and transaction version and the
 * exact SDK spec allowlist, the same identity the separate `runtime` command checks.
 */
export function runtimeCompatibility(snapshot, profile, supported) {
  return qualifyRuntime(snapshot, profile, supported, { operation: 'offer_admission',
    block: snapshot?.finalizedNumber ?? null });
}

/**
 * Compare a signed offer with the trusted model identity of the gateway catalog, as the official
 * client does: the model hash and the precision discriminant must be equal. A missing or malformed
 * identity leaves the comparison unknown.
 */
export function modelIdentityCheck(offer, entry, pricing) {
  if (!entry || !pricing?.directIdentityFromCatalog || !Number.isInteger(offer.precision)) {
    return { status: 'unverified', catalogPrecision: null };
  }
  let identity;
  try {
    identity = pricing.directIdentityFromCatalog(entry);
  } catch {
    return { status: 'unverified', catalogPrecision: null };
  }
  const hash = '0x' + Buffer.from(identity.modelHash).toString('hex');
  if (hash !== offer.modelHash) return { status: 'model_hash_mismatch', catalogPrecision: identity.precision };
  if (identity.precision !== offer.precision) return { status: 'precision_mismatch', catalogPrecision: identity.precision };
  return { status: 'matches', catalogPrecision: identity.precision };
}

export async function checkOffers({
  provider, profile, indexers = null, budgetFlop = null, modelFilter = null,
  promptBytes = 1024, maxTokens = 640, probeMiners = false, quoteOpen = false,
  nowMs = provider.sourceMode === 'live' ? Date.now() : undefined,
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
    ? provider.fetchJson(`${profile.gateway}/v1/models`, { maxBytes: CATALOG_MAX_BYTES })
      .catch(error => ({ ok: false, failure: error?.code ?? 'TRANSPORT_ERROR' })) : null;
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

  // Pricing functions are pure and also run offline. Signature checks stay live-only.
  const pricingLoad = import('@flop-labs/sdk').then(({ computeChannel }) => computeChannel).catch(() => null);
  const sdkLoad = live ? import('@flop-labs/sdk').then(async ({ computeChannel }) => {
    await computeChannel.ready();
    return computeChannel;
  }).catch(() => null) : null;
  const deepRead = snapshot ? provider.getDeepSnapshot().catch(() => null) : null;
  const budget = budgetFlop === null ? null : toPlanck(budgetFlop);
  const filter = modelFilter?.toLowerCase();
  const catalog = new Map();
  const catalogEntries = new Map();
  const catalogAvailable = catalogResponse?.ok === true && Array.isArray(catalogResponse.data?.data);
  if (profile.gateway && !catalogAvailable) {
    // Without the catalog there are no per-miner G_n rates, so every tariff bound is unknown.
    errors.push({ source: 'gateway', fatal: false,
      // A transport failure is attributed by its code; a received non-success response is the service's.
      origin: catalogResponse?.failure ? transportFailure({ code: catalogResponse.failure }).origin : catalogResponse ? 'upstream' : 'unknown',
      message: catalogResponse?.failure === 'RESPONSE_TOO_LARGE'
      ? 'Gateway catalog exceeded the response size limit; tariff bounds are unavailable.'
      : 'Gateway catalog unavailable; tariff bounds are unavailable.' });
  }
  if (catalogAvailable) {
    for (const model of catalogResponse.data.data.slice(0, 200)) {
      const hash = model?.['x-flop']?.model_hash;
      if (HEX32.test(hash) && typeof model.id === 'string') {
        const key = hash.toLowerCase();
        const ids = catalog.get(key) ?? [];
        ids.push(sanitizeText(model.id, 120));
        catalog.set(key, ids);
        if (!catalogEntries.has(key)) catalogEntries.set(key, model);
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
  // The feeds have no price ordering or filter, so a bounded number of pages is scanned and ranked
  // locally before the expensive per-offer chain checks. MAX_PAGES is one budget for the whole run,
  // across feeds and model filters. Tasks beyond it are skipped and reported, never silently dropped.
  const budgeted = tasks.slice(0, MAX_PAGES);
  const skippedTasks = tasks.slice(MAX_PAGES).map(({ feed, hash }) => ({ feed: new URL(feed).origin, model: hash }));
  const extraPerTask = budgeted.length ? Math.floor((MAX_PAGES - budgeted.length) / budgeted.length) : 0;
  async function readPage(feed, hash, offset) {
    const url = new URL(`${feed.replace(/\/$/, '')}/api/session-offers`);
    url.searchParams.set('limit', String(PAGE_SIZE));
    if (offset) url.searchParams.set('offset', String(offset));
    if (snapshot?.bestNumber != null) url.searchParams.set('minExpiry', String(snapshot.bestNumber + EXPIRY_MARGIN + 1n));
    if (hash) url.searchParams.set('model', hash);
    try {
      const response = await provider.fetchJson(url.href);
      if (response.ok && Array.isArray(response.data?.data)) {
        const total = Number.isSafeInteger(response.data.pagination?.total) ? response.data.pagination.total : null;
        return { offset, rows: response.data.data.slice(0, PAGE_SIZE), total,
          hasMore: response.data.pagination?.hasMore === true || response.data.data.length >= PAGE_SIZE };
      }
    } catch {
      // All unavailable responses use the same diagnostic and preserve partial results.
    }
    return { offset, rows: null, total: null, hasMore: null };
  }
  const pages = await Promise.all(budgeted.map(async ({ feed, hash }) => {
    const first = await readPage(feed, hash, 0);
    const requested = [first];
    if (first.rows && first.hasMore && extraPerTask > 0) {
      const more = first.total !== null ? Math.min(extraPerTask, Math.ceil(first.total / PAGE_SIZE) - 1) : extraPerTask;
      requested.push(...await Promise.all(Array.from({ length: Math.max(more, 0) },
        (_, i) => readPage(feed, hash, (i + 1) * PAGE_SIZE))));
    }
    // Every requested offset is accounted for; a failed interior page makes the scan incomplete even
    // when a later page answers.
    const ok = requested.filter(page => page.rows);
    const failedOffsets = requested.filter(page => !page.rows).map(page => page.offset);
    const last = requested.at(-1);
    const coveredTotal = first.total === null || ok.reduce((n, page) => n + page.rows.length, 0) >= first.total;
    const exhausted = !failedOffsets.length && last.rows !== null && last.hasMore === false && coveredTotal;
    return { feed, hash, rows: first.rows ? ok.flatMap(page => page.rows) : null, total: first.total,
      hasMore: exhausted ? false : true, pagesRequested: requested.length, pagesRead: ok.length, failedOffsets,
      complete: exhausted };
  }));

  const [sdk, deep, pricing, sdkRoot] = await Promise.all([sdkLoad, deepRead, pricingLoad,
    import('@flop-labs/sdk').catch(() => null)]);
  // The official client refuses a runtime outside its exact allowlist or another transaction version,
  // so no candidate can be admitted, priced as supported or qualified on such a runtime.
  const runtimeGate = runtimeCompatibility(snapshot, profile, sdkRoot?.SUPPORTED_SPEC_VERSIONS);
  if (live && !sdk) add('OFFER_CRYPTO_UNAVAILABLE', 'warn', 'Offer signature verifier unavailable',
    'Treat sampled listings as advertised supply.', [], 'unknown');
  if (live && snapshot && !deep) add('OFFER_METADATA_UNAVAILABLE', 'warn', 'Offer admission metadata unavailable',
    'Signature checks can still run. Nonce, registration, calibration, runtime limits and tariff may be unavailable.', [], 'unknown');

  const selected = new Map();
  const conflicting = new Set();
  let rejected = 0;
  let unsafeEndpoints = 0;
  for (const { feed, hash, rows, failedOffsets } of pages) {
    if (!rows) {
      errors.push({ source: new URL(feed).origin, fatal: false, message: 'Offer feed unavailable or returned an unexpected payload.' });
      continue;
    }
    if (failedOffsets.length) {
      errors.push({ source: new URL(feed).origin, fatal: false,
        message: `${failedOffsets.length} offer page(s) failed (offsets ${failedOffsets.join(', ')}); discovery is incomplete.` });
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
  const memo = async (cache, key, read) => {
    if (!cache.has(key)) cache.set(key, Promise.resolve().then(read).catch(() => null));
    return cache.get(key);
  };
  // Phase 1: price every unique verified offer from per-model reads only, then rank.
  const pricedModels = new Set();
  async function price(candidate) {
    const { offer } = candidate;
    if (!pricedModels.has(offer.modelHash) && pricedModels.size >= MAX_PRICED_MODELS) {
      return { ...candidate, model: null, tariff: { kind: 'unknown', reason: 'model_price_read_limit' } };
    }
    pricedModels.add(offer.modelHash);
    const model = await memo(modelReads, offer.modelHash, () => provider.getModelInfo(offer.modelHash));
    const tariff = runtimeGate.status === 'unsupported' ? { kind: 'unknown', reason: 'runtime_unsupported_by_sdk' }
      : sdkTurnTariff({ pricing, entry: catalogEntries.get(offer.modelHash), miner: offer.miner,
        basePerTurn: deep?.basePerTurn ?? null, chainPricePerGn: model?.pricePerGn ?? null,
        priceResolution: model ? model.priceResolution ?? null : { status: 'unknown', basis: 'model_registry_unreadable' }, promptBytes, maxTokens, nowMs });
    return { ...candidate, model, tariff };
  }
  const priced = [];
  const unique = [...selected.values()];
  for (let offset = 0; offset < unique.length; offset += 25) {
    priced.push(...await Promise.all(unique.slice(offset, offset + 25).map(price)));
  }
  for (const row of priced) {
    row.evaluation = evaluateOffer({ minEscrow: row.offer.minEscrow,
      tariffEstimate: row.tariff.kind === 'envelope_bound' ? row.tariff.valueRaw : null, budget });
  }
  // Within budget first, then a known tariff bound, then the lowest estimated escrow; ties are stable.
  const rank = row => [budget !== null && row.evaluation.escrowFitsBudget ? 0 : 1, row.tariff.kind === 'envelope_bound' ? 0 : 1];
  priced.sort((a, b) => {
    const [ra, rb] = [rank(a), rank(b)];
    if (ra[0] !== rb[0]) return ra[0] - rb[0];
    if (ra[1] !== rb[1]) return ra[1] - rb[1];
    if (a.evaluation.escrow !== b.evaluation.escrow) return a.evaluation.escrow < b.evaluation.escrow ? -1 : 1;
    return `${a.offer.miner}|${a.offer.nonce}` < `${b.offer.miner}|${b.offer.nonce}` ? -1 : 1;
  });

  // Phase 2: per-offer chain admission checks for the best-ranked candidates only.
  async function inspect({ offer, slug, endpoint, feed, signature, facts, model, tariff, evaluation }) {
    const [miner, nonceUnused] = await Promise.all([
      deep && sdk ? memo(minerReads, offer.miner, () => provider.getMinerInfo(offer.miner, sdk)) : null,
      deep && live ? provider.isOfferNonceUnused(offer.miner, offer.nonce).catch(() => null) : null,
    ]);
    const tariffEstimate = tariff.kind === 'envelope_bound' ? tariff.valueRaw : null;
    let feeProfileMatches = null;
    if (live && deep && sdk) {
      try { feeProfileMatches = (await provider.getOfferFeeProfile(sdk)) === offer.feeProfile; }
      catch { /* runtime profile unavailable */ }
    }
    const maxTurnsAccepted = live && deep?.maxSettlementTurns != null
      ? offer.maxTurns > 0 && offer.maxTurns <= deep.maxSettlementTurns : null;
    const fresh = snapshot?.bestNumber != null ? offer.expiry > snapshot.bestNumber + EXPIRY_MARGIN : null;
    const identity = modelIdentityCheck(offer, catalogEntries.get(offer.modelHash), pricing);
    const identityMatches = identity.status === 'matches' ? true : identity.status === 'unverified' ? null : false;
    const runtimeSupported = runtimeGate.status === 'supported' ? true : runtimeGate.status === 'unsupported' ? false : null;
    // A zero market price on a pinning runtime is refused by the chain: the opening cannot succeed.
    const priceStatus = tariff.priceResolution?.status ?? model?.priceResolution?.status ?? null;
    const chainPriceAccepted = tariff.kind === 'refused' || priceStatus === 'refused_zero_price' ? false
      : ['market_price', 'legacy_rate'].includes(priceStatus) ? true : null;
    const gates = { runtimeSupported, identityMatches, fresh, nonceUnused, feeProfileMatches, maxTurnsAccepted, chainPriceAccepted,
      modelVerified: model?.verified ?? null, minerActive: miner?.active ?? null,
      calibrationCurrent: miner?.calibration?.current ?? null };
    const checks = Object.values(gates);
    const admission = checks.includes(false) ? 'blocked' : sdk && checks.every(check => check === true)
      ? 'passes_sampled_chain_checks' : 'unconfirmed';
    const admissionBlockers = Object.entries(gates).filter(([, value]) => value === false).map(([key]) => key);
    const admissionUnknown = Object.entries(gates).filter(([, value]) => value === null).map(([key]) => key);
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
      signedPrecision: offer.precision, catalogPrecision: identity.catalogPrecision, modelIdentity: identity.status,
      runtimeSupported, admissionBlockers, admissionUnknown,
      modelVerified: model?.verified ?? null, minerCalibration: miner?.calibration ?? null, minerRegistration: miner,
      indexerObservations: summarizeIndexerFacts(facts), admission, openFeeRaw,
      advertisedCapacityHint: Number.isSafeInteger(offer.capacityHint) ? offer.capacityHint : null,
      serviceReadiness: 'unverified',
      expiryBlock: String(offer.expiry), maxDurationBlocks: String(offer.maxDuration),
      signedMinEscrowRaw: String(offer.minEscrow), signedMinEscrowFlop: formatFlop(offer.minEscrow, 18),
      tariffEstimateRaw: tariffEstimate?.toString() ?? null,
      tariff: {
        kind: tariff.kind, basis: tariff.basis ?? null, reason: tariff.reason ?? null,
        valueRaw: tariffEstimate?.toString() ?? null, gnBound: tariff.gnBound?.toString() ?? null,
        pricePerGnRaw: tariff.pricePerGnRaw?.toString() ?? null, priceSource: tariff.priceSource ?? null,
        gnPerPromptToken: tariff.gnPerPromptToken ?? null, gnPerCompletionToken: tariff.gnPerCompletionToken ?? null,
        promptBytes, maxTokens, envelope: tariff.envelope ?? null,
        priceResolution: tariff.priceResolution ?? model?.priceResolution ?? null,
        catalogScenario: tariff.catalogScenario ?? null,
      },
      chainPriceAccepted,
      // Conditional on the reference envelope when the tariff is known; otherwise only the signed floor,
      // which may under-size the escrow. Neither is a guarantee for another request.
      estimatedEscrowKind: tariffEstimate !== null ? 'conditional_envelope_bound' : 'signed_minimum_only',
      estimatedEscrowRaw: String(evaluation.escrow), ...evaluation, escrow: undefined,
    };
  }

  const offers = [];
  const limit = quoteOpen ? 12 : PAGE_SIZE;
  const bounded = priced.slice(0, limit);
  for (let offset = 0; offset < bounded.length; offset += 10) {
    offers.push(...await Promise.all(bounded.slice(offset, offset + 10).map(inspect)));
  }

  if (probeMiners) {
    // Optional reachability only. URL ownership and session readiness require SDK evidence.
    const advertised = [...new Set(offers.map(offer => offer.endpoint).filter(Boolean))];
    const endpoints = advertised.slice(0, PROBE_LIMIT);
    const probe = async endpoint => {
      let timer;
      try {
        const response = await Promise.race([
          provider.fetchJson(`${endpoint}/health`, { timeoutMs: PROBE_TIMEOUT_MS, maxBytes: 32768 }),
          new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('Probe timed out'),
            { code: 'PROBE_TIMEOUT' })), PROBE_TIMEOUT_MS + 2000); }),
        ]);
        return { endpoint, outcome: response.ok ? 'reachable' : 'http_error', status: response.status, reachable: true,
          tls: response.tls ?? null, dns: live ? 'public_pinned' : null, softwareVersion: reportedVersion(response.data?.version),
          softwareCompatibility: 'unknown', serviceReadiness: 'unverified' };
      } catch (error) {
        const failure = transportFailure(error);
        return { endpoint, outcome: error?.code === 'UNSAFE_URL' ? 'refused' : 'unreachable', status: null, reachable: false,
          failureCode: failure.code ?? 'TRANSPORT_ERROR', origin: failure.origin, serviceReadiness: 'unverified' };
      } finally {
        clearTimeout(timer);
      }
    };
    data.minerHealth = await Promise.all(endpoints.map(probe));
    const count = outcome => data.minerHealth.filter(row => row.outcome === outcome).length;
    data.minerProbes = {
      offersExamined: offers.length, offersWithoutEndpoint: offers.filter(offer => !offer.endpoint).length,
      unsafeEndpointsIgnored: unsafeEndpoints, endpointsAdvertised: advertised.length, probed: endpoints.length,
      skippedOverLimit: Math.max(advertised.length - PROBE_LIMIT, 0),
      reachable: count('reachable'), httpError: count('http_error'), unreachable: count('unreachable'), refused: count('refused'),
    };
    const probes = data.minerProbes;
    if (!probes.probed) {
      add('MINER_PROBES_NOT_PERFORMED', 'info', 'No miner endpoint could be probed',
        `None of the ${offers.length} examined offer(s) advertised a public HTTPS endpoint${unsafeEndpoints ? ` (${unsafeEndpoints} unsafe endpoint(s) ignored)` : ''}. Reachability is unknown, not failed.`,
        ['Use the official SDK session flow, which discovers and authenticates the miner endpoint.'], 'unknown');
    } else if (probes.unreachable || probes.httpError || probes.refused) {
      findings.push(finding({ code: 'MINER_PROBES_INCOMPLETE', category: 'offers', severity: 'warn', confidence: 'likely',
        origin: 'unknown', title: 'Some miner endpoints did not answer the health probe',
        summary: `${probes.reachable} of ${probes.probed} probed endpoint(s) answered; ${probes.unreachable} unreachable, ${probes.httpError} returned an HTTP error, ${probes.refused} refused by URL policy. A failed probe can be local network policy, the endpoint or the miner.`,
        evidence: probes, recommendations: ['Retry later before treating a miner as unavailable. A probe never establishes session readiness.'] }));
    } else {
      add('MINER_PROBES_REACHABLE', 'info', `${probes.reachable} miner endpoint(s) answered the health probe`,
        'Reachability and TLS only. Endpoint authorization, capacity and session readiness remain unverified.');
    }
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
    failedPages: pages.reduce((sum, page) => sum + page.failedOffsets.length, 0),
    pagesRequested: pages.reduce((sum, page) => sum + page.pagesRequested, 0),
    pageBudget: MAX_PAGES, skippedTasks,
    pagesRead: pages.reduce((sum, page) => sum + (page.pagesRead ?? 0), 0),
    rowsScanned: pages.reduce((sum, page) => sum + (page.rows?.length ?? 0), 0),
    reportedTotal: pages.every(page => page.total !== null && page.total !== undefined)
      ? pages.reduce((sum, page) => sum + page.total, 0) : null,
    // Every unique row the scan found is ranked; only the first `limit` of them are verified.
    uniqueCandidates: selected.size,
    scanComplete: !skippedTasks.length && pages.every(page => page.complete),
    selectionBasis: budget !== null ? 'within_budget_then_lowest_estimated_escrow' : 'lowest_estimated_escrow',
    tariffBasis: 'sdk_worst_case_turn_gn',
    tariffKnown: offers.filter(offer => offer.tariff.kind === 'envelope_bound').length,
    partial: skippedTasks.length > 0 || pages.some(page => !page.complete) || selected.size > limit || matchedHashes.length > 4,
    coverage: 'bounded_indexer_sample: absence from the sample does not establish absence from the market',
    budgetRaw: budget?.toString() ?? null, includesTransactionFees: false,
    runtimeGate,
    precisionMismatches: offers.filter(offer => offer.modelIdentity === 'precision_mismatch').length,
    identityUnverified: offers.filter(offer => offer.modelIdentity === 'unverified').length,
  };
  if (unsafeEndpoints) add('OFFER_ENDPOINT_UNSAFE', 'warn', 'Ignored unsafe advertised miner endpoints',
    `${unsafeEndpoints} endpoint URL(s) failed public HTTPS validation.`);
  if (conflicting.size) add('OFFER_NONCE_CONFLICT', 'warn', 'Conflicting offers share a miner nonce',
    'Conflicting listings were omitted from the candidate sample.');
  if (runtimeGate.status === 'unsupported') {
    findings.push(finding({ code: 'OFFER_RUNTIME_UNSUPPORTED', category: 'offers', severity: 'warn', confidence: 'confirmed',
      origin: 'compatibility', title: 'The live runtime is outside the bundled SDK qualification',
      summary: `Runtime ${runtimeGate.specName ?? 'unknown'}/${runtimeGate.specVersion} (transaction version ${runtimeGate.transactionVersion}) is not qualified: ${describeGate(runtimeGate)}. No offer is admitted and no tariff is priced.`,
      evidence: runtimeGate }));
  }
  if (data.offersSummary.precisionMismatches) {
    add('OFFER_PRECISION_MISMATCH', 'warn', 'Signed offer precision differs from the trusted model identity',
      `${data.offersSummary.precisionMismatches} offer(s) sign a precision other than the catalog identity's. The official client never opens such an offer, so they are blocked.`);
  }
  if (skippedTasks.length) {
    findings.push(finding({ code: 'OFFER_SCAN_BUDGET_EXHAUSTED', category: 'offers', severity: 'info', confidence: 'confirmed',
      origin: null, title: 'Some feed and model combinations were not read',
      summary: `The ${MAX_PAGES}-page budget covers ${budgeted.length} of ${tasks.length} feed/model combination(s). The scan is partial.`,
      evidence: { skippedTasks } }));
  }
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
    add('OFFER_SIGNED_MIN_BELOW_TARIFF', 'warn', 'A listed minimum falls below the one-turn tariff bound',
      `The escrow must also cover BasePerTurn + price x G_n, so the signed minimum alone under-sizes it. The bound uses the SDK worst-case G_n for ${promptBytes} prompt bytes and ${maxTokens} output tokens at the miner's published per-token rates.`, [], 'likely');
  }
  const unknownTariff = offers.filter(offer => offer.tariff.kind !== 'envelope_bound');
  if (offers.length && unknownTariff.length) {
    add('OFFER_TARIFF_UNKNOWN', 'info', `${unknownTariff.length} examined offer(s) have no tariff bound`,
      `Their estimated escrow is only the signed minimum, which can be too low. Reasons: ${[...new Set(unknownTariff.map(o => o.tariff.reason))].join(', ')}.`, [], 'confirmed');
  }
  if (budget !== null && offers.length && !withinBudget) {
    add('OFFERS_EXCEED_BUDGET', 'fail', 'Sampled escrow requirements exceed the configured budget',
      `Comparison uses the signed minimum and the one-turn tariff bound across ${data.offersSummary.uniqueCandidates} ranked candidate(s), with transaction fees excluded.`,
      ['Wait for an affordable offer or select another model. Keep a separate allowance for open and recovery fees.']);
  } else if (withinBudget) {
    add('OFFERS_ESCROW_WITHIN_BUDGET', 'info', `${withinBudget} sampled escrow estimate(s) fit the budget`,
      'This comparison excludes transaction fees. Admission, endpoint readiness and current capacity require separate verification.');
  }
  return result;
}
