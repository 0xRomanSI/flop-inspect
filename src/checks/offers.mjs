// Miner offer discovery, escrow sizing, tariff bound checking, fee-congestion impact, and safe optional health probes.

import { finding } from '../model.mjs';
import { formatFlop, formatMultiplier, PLANCK, sanitizeText, toPlanck } from '../format.mjs';
import { UnsafeUrlError, validateExternalUrl } from '../net.mjs';

const DEFAULT_FEE_ALLOWANCE_PLANCK = 30_000_000_000_000_000n; // 0.03 FLOP margin
const DEFAULT_GN_PER_TOKEN = 1000n;
const DEFAULT_PRICE_PER_GN = 20_000_000_000n;

/**
 * Compute upper bound of one-turn force-settle tariff:
 * basePerTurn + pricePerGn * gnPerToken * (promptBytes + maxTokens)
 */
export function turnTariffBound({
  basePerTurn = 1n,
  pricePerGn = DEFAULT_PRICE_PER_GN,
  promptBytes = 1024,
  maxTokens = 640,
  gnPerToken = DEFAULT_GN_PER_TOKEN,
}) {
  return BigInt(basePerTurn) + BigInt(pricePerGn) * BigInt(gnPerToken) * BigInt(promptBytes + maxTokens);
}

/** Evaluate a single offer against signed minEscrow, turn tariff bound, and chain fee multiplier. */
export function evaluateOffer({
  offer,
  feeMultiplier = PLANCK,
  basePerTurn = 1n,
  pricePerGn = DEFAULT_PRICE_PER_GN,
  promptBytes = 1024,
  maxTokens = 640,
  gnPerToken = DEFAULT_GN_PER_TOKEN,
  budgetPlanck = null,
  feeAllowancePlanck = DEFAULT_FEE_ALLOWANCE_PLANCK,
}) {
  const signedMinEscrow = BigInt(offer.minEscrow);
  const tariffBound = turnTariffBound({ basePerTurn, pricePerGn, promptBytes, maxTokens, gnPerToken });
  const feeScaledMinEscrow = feeMultiplier > PLANCK
    ? (signedMinEscrow * feeMultiplier + PLANCK - 1n) / PLANCK
    : signedMinEscrow;
  const baseRequired = signedMinEscrow > tariffBound ? signedMinEscrow : tariffBound;
  const recommendedEscrow = feeScaledMinEscrow > baseRequired ? feeScaledMinEscrow : baseRequired;
  const maxEscrow = budgetPlanck !== null
    ? (budgetPlanck > feeAllowancePlanck ? budgetPlanck - feeAllowancePlanck : 0n)
    : null;
  const fitsAtNormalFees = maxEscrow === null ? null : baseRequired <= maxEscrow;
  const fitsBudget = maxEscrow === null ? null : recommendedEscrow <= maxEscrow;
  return {
    signedMinEscrow,
    tariffBound,
    feeScaledMinEscrow,
    recommendedEscrow,
    maxEscrow,
    fitsAtNormalFees,
    fitsBudget,
    signedMinBelowTariff: signedMinEscrow < tariffBound,
  };
}

function parseOfferRow(row, finalizedNumber) {
  const offer = row?.offer ?? row;
  if (!offer || typeof offer !== 'object') return null;
  const miner = sanitizeText(offer.miner ?? row?.miner, 80);
  const endpoint = sanitizeText(row?.endpoint ?? offer.endpoint, 240);
  const modelHash = sanitizeText(offer.modelHash ?? row?.model_hash ?? row?.modelHash, 80).toLowerCase();
  const slug = sanitizeText(row?.model_slug ?? row?.modelSlug ?? offer.modelSlug ?? modelHash.slice(0, 12), 80);
  if (!miner || !endpoint || !/^0x[0-9a-f]{64}$/.test(modelHash)) return null;
  if (offer.forward === true) return null;
  let minEscrow, expiry, maxDuration;
  try {
    minEscrow = BigInt(offer.minEscrow);
    expiry = BigInt(offer.expiry);
    maxDuration = BigInt(offer.maxDuration ?? 0);
  } catch {
    return null;
  }
  if (minEscrow <= 0n || expiry <= finalizedNumber) return null;
  return {
    miner,
    endpoint,
    modelHash,
    slug,
    minEscrow,
    expiry,
    maxDuration,
    nonce: sanitizeText(offer.nonce, 40),
  };
}

export async function checkOffers({
  provider,
  profile,
  indexers = null,
  budgetFlop = null,
  modelFilter = null,
  promptBytes = 1024,
  maxTokens = 640,
  probeMiners = false,
  lookup,
}) {
  const findings = [];
  const errors = [];
  const data = {};

  let snapshot;
  try {
    snapshot = await provider.getSnapshot();
  } catch (error) {
    errors.push({ source: 'rpc', fatal: true, message: sanitizeText(error?.message, 200) });
    return { findings, data, errors };
  }
  if (snapshot.genesisMismatch) {
    findings.push(finding({
      code: 'GENESIS_MISMATCH',
      category: 'offers',
      severity: 'fail',
      confidence: 'confirmed',
      title: 'Cannot evaluate offers due to RPC genesis mismatch',
      summary: `Node genesis ${snapshot.observedGenesisHash} differs from ${snapshot.expectedGenesisHash}.`,
      evidence: snapshot,
    }));
    return { findings, data, errors };
  }

  let multiplier = PLANCK;
  let multiplierSamples = 0;
  try {
    const fee = await provider.getFeeMultiplier(snapshot.finalizedNumber);
    if (fee.median !== null) {
      multiplier = fee.median;
      multiplierSamples = fee.samples.length;
    }
  } catch (error) {
    errors.push({ source: 'feeMultiplier', fatal: false, message: sanitizeText(error?.message, 160) });
  }

  const budgetPlanck = budgetFlop !== null && budgetFlop !== undefined ? toPlanck(budgetFlop) : null;
  const activeIndexers = (indexers?.length ? indexers : profile.defaultIndexers) ?? [];
  if (!activeIndexers.length) {
    findings.push(finding({
      code: 'NO_INDEXERS_CONFIGURED',
      category: 'offers',
      severity: 'warn',
      confidence: 'confirmed',
      title: 'No offer indexers configured',
      summary: `Network profile ${profile.network} has no default indexer URLs. Pass --indexer <https-url> to inspect offers.`,
    }));
    return { findings, data, errors };
  }

  const rawOffers = [];
  const indexerReports = [];
  const unsafeEndpoints = [];

  for (const indexerUrl of activeIndexers) {
    const base = String(indexerUrl).replace(/\/$/, '');
    const query = new URLSearchParams({
      limit: '100',
      offset: '0',
      minExpiry: (snapshot.finalizedNumber + 30n).toString(),
    });
    try {
      const res = await provider.fetchJson(`${base}/api/session-offers?${query.toString()}`);
      const list = Array.isArray(res.data?.data) ? res.data.data : (Array.isArray(res.data) ? res.data : null);
      if (!res.ok || !list) {
        indexerReports.push({ indexer: base, ok: false, status: res.status, count: 0 });
        errors.push({ source: `indexer:${base}`, fatal: false, message: `HTTP ${res.status} or invalid offer payload` });
        continue;
      }
      indexerReports.push({ indexer: base, ok: true, status: res.status, count: list.length });
      for (const row of list.slice(0, 100)) {
        const parsed = parseOfferRow(row, snapshot.finalizedNumber);
        if (!parsed) continue;
        if (modelFilter && !parsed.slug.toLowerCase().includes(String(modelFilter).toLowerCase())) continue;
        // Validate untrusted miner endpoint URL before accepting or probing it
        try {
          await validateExternalUrl(parsed.endpoint, { protocols: ['https:'], lookup });
        } catch (err) {
          if (err instanceof UnsafeUrlError) {
            unsafeEndpoints.push({ miner: parsed.miner, endpoint: parsed.endpoint, reason: err.message });
            continue;
          }
          // DNS failure on an unprobed listing should not fail the whole scan, record safely
        }
        rawOffers.push({ ...parsed, indexer: base });
      }
    } catch (error) {
      indexerReports.push({ indexer: base, ok: false, error: sanitizeText(error?.message, 160), count: 0 });
      errors.push({ source: `indexer:${base}`, fatal: false, message: sanitizeText(error?.message, 160) });
    }
  }

  // Deduplicate by miner + modelHash + endpoint + minEscrow
  const dedup = new Map();
  for (const item of rawOffers) {
    const key = `${item.miner}|${item.modelHash}|${item.endpoint}|${item.minEscrow}`;
    if (!dedup.has(key)) dedup.set(key, item);
  }
  const offers = [...dedup.values()];

  if (unsafeEndpoints.length) {
    findings.push(finding({
      code: 'OFFER_ENDPOINT_UNSAFE',
      category: 'offers',
      severity: 'warn',
      confidence: 'confirmed',
      title: `Filtered ${unsafeEndpoints.length} offer(s) with unsafe or private miner endpoints`,
      summary: 'One or more untrusted indexer rows advertised non-HTTPS, IP-literal, or private-network URLs and were rejected.',
      evidence: { count: unsafeEndpoints.length, sample: unsafeEndpoints.slice(0, 3) },
    }));
  }

  // Query on-chain modelRegistry info per unique modelHash
  const modelCache = new Map();
  for (const hash of new Set(offers.map(o => o.modelHash))) {
    try {
      modelCache.set(hash, await provider.getModelInfo(hash));
    } catch {
      modelCache.set(hash, null);
    }
  }

  const evaluated = offers.map(offer => {
    const modelInfo = modelCache.get(offer.modelHash) ?? null;
    const pricePerGn = modelInfo?.pricePerGn ?? DEFAULT_PRICE_PER_GN;
    const evalResult = evaluateOffer({
      offer,
      feeMultiplier: multiplier,
      basePerTurn: snapshot.basePerTurn,
      pricePerGn,
      promptBytes,
      maxTokens,
      budgetPlanck,
    });
    return {
      indexer: offer.indexer,
      miner: offer.miner,
      endpoint: offer.endpoint,
      slug: offer.slug,
      modelHash: offer.modelHash,
      modelVerifiedOnChain: modelInfo?.verified ?? null,
      expiryBlock: offer.expiry.toString(),
      maxDurationBlocks: offer.maxDuration.toString(),
      signedMinEscrowFlop: formatFlop(evalResult.signedMinEscrow, 6),
      tariffBoundFlop: formatFlop(evalResult.tariffBound, 6),
      feeScaledMinEscrowFlop: formatFlop(evalResult.feeScaledMinEscrow, 6),
      recommendedEscrowFlop: formatFlop(evalResult.recommendedEscrow, 4),
      signedMinBelowTariff: evalResult.signedMinBelowTariff,
      fitsAtNormalFees: evalResult.fitsAtNormalFees,
      fitsBudget: evalResult.fitsBudget,
      _eval: evalResult,
    };
  });

  evaluated.sort((a, b) =>
    (a._eval.recommendedEscrow < b._eval.recommendedEscrow ? -1 : a._eval.recommendedEscrow > b._eval.recommendedEscrow ? 1 : 0)
  );

  // Optional bounded read-only miner endpoint probe (never /session/open)
  if (probeMiners && evaluated.length) {
    const uniqueHosts = [];
    const seenOrigins = new Set();
    for (const item of evaluated) {
      const origin = new URL(item.endpoint).origin;
      if (!seenOrigins.has(origin)) {
        seenOrigins.add(origin);
        uniqueHosts.push(origin);
      }
      if (uniqueHosts.length >= 5) break;
    }
    const probeMap = new Map();
    await Promise.all(uniqueHosts.map(async origin => {
      try {
        const res = await provider.fetchJson(`${origin}/health`, { timeoutMs: 8_000, maxBytes: 32 * 1024 });
        probeMap.set(origin, { reachable: res.status < 500, httpStatus: res.status, latencyMs: res.latencyMs });
      } catch (error) {
        probeMap.set(origin, { reachable: false, error: sanitizeText(error?.message, 120) });
      }
    }));
    for (const item of evaluated) {
      const origin = new URL(item.endpoint).origin;
      if (probeMap.has(origin)) item.probe = probeMap.get(origin);
    }
  }

  const publicOffers = evaluated.map(({ _eval, ...rest }) => rest);
  data.offersSummary = {
    finalizedBlock: snapshot.finalizedNumber.toString(),
    feeMultiplier: formatMultiplier(multiplier, 2),
    feeMultiplierSamples: multiplierSamples,
    budgetFlop: budgetPlanck !== null ? formatFlop(budgetPlanck, 4) : null,
    indexers: indexerReports,
    totalOffers: publicOffers.length,
  };
  data.offers = publicOffers.slice(0, 20);

  if (!evaluated.length) {
    const anyIndexerOk = indexerReports.some(r => r.ok);
    findings.push(finding({
      code: 'NO_LIVE_OFFERS',
      category: 'offers',
      severity: 'fail',
      confidence: anyIndexerOk ? 'confirmed' : 'unknown',
      title: anyIndexerOk ? 'No active unexpired offers found' : 'Could not fetch offers from any indexer',
      summary: anyIndexerOk
        ? `Indexer(s) returned 0 unexpired offers${modelFilter ? ` matching model "${sanitizeText(modelFilter, 40)}"` : ''}.`
        : 'All configured offer indexers failed or were unreachable.',
      evidence: data.offersSummary,
      recommendations: anyIndexerOk
        ? ['Wait for miners to publish fresh signed offers or broaden the --model filter.']
        : ['Check indexer connectivity or supply another public indexer via --indexer.'],
    }));
    return { findings, data, errors };
  }

  const nearZero = evaluated.filter(o => o.signedMinBelowTariff);
  if (nearZero.length) {
    findings.push(finding({
      code: 'OFFER_SIGNED_MIN_BELOW_TARIFF',
      category: 'offers',
      severity: 'warn',
      confidence: 'confirmed',
      title: `${nearZero.length} offer(s) have signed minEscrow below single-turn tariff bound`,
      summary: `Using raw offer minEscrow (lowest: ${nearZero[0].signedMinEscrowFlop} FLOP) fails with "turn tariff exceeds escrow". Raise escrow to at least ${nearZero[0].tariffBoundFlop} FLOP.`,
      evidence: { count: nearZero.length, exampleMiner: nearZero[0].miner, signedMinEscrowFlop: nearZero[0].signedMinEscrowFlop, tariffBoundFlop: nearZero[0].tariffBoundFlop },
      recommendations: [
        'Size channel escrow as max(minEscrow, turnTariffBound, feeScaledMinEscrow) instead of trusting raw offer.minEscrow.',
      ],
    }));
  }

  const cheapest = publicOffers[0];
  if (budgetPlanck !== null) {
    const viable = evaluated.filter(o => o.fitsBudget);
    const viableNormal = evaluated.filter(o => o.fitsAtNormalFees);
    if (viable.length) {
      findings.push(finding({
        code: 'OFFERS_VIABLE',
        category: 'offers',
        severity: 'ok',
        confidence: 'confirmed',
        title: `${viable.length} of ${evaluated.length} offer(s) fit your ${formatFlop(budgetPlanck, 2)} FLOP budget`,
        summary: `Cheapest viable offer (${viable[0].slug}, miner ${viable[0].miner.slice(0, 10)}...) recommends ${viable[0].recommendedEscrowFlop} FLOP escrow at ${data.offersSummary.feeMultiplier}x chain fees.`,
        evidence: { viableCount: viable.length, cheapestViable: publicOffers.find(o => o.fitsBudget) },
      }));
    } else if (viableNormal.length) {
      findings.push(finding({
        code: 'OFFERS_BLOCKED_BY_FEE_CONGESTION',
        category: 'offers',
        severity: 'fail',
        confidence: 'confirmed',
        title: 'Offers exceed budget due to current chain fee multiplier',
        summary: `${viableNormal.length} offer(s) fit ${formatFlop(budgetPlanck, 2)} FLOP at 1.0x fees (signed min ${cheapest.signedMinEscrowFlop} FLOP), but at ${data.offersSummary.feeMultiplier}x fees miners typically demand ~${cheapest.feeScaledMinEscrowFlop} FLOP.`,
        evidence: { budgetFlop: formatFlop(budgetPlanck, 2), feeMultiplier: data.offersSummary.feeMultiplier, cheapest },
        recommendations: [
          `Wait for chain fee multiplier to drop, or raise --budget above ${cheapest.recommendedEscrowFlop} FLOP.`,
        ],
      }));
    } else {
      findings.push(finding({
        code: 'OFFERS_EXCEED_BUDGET',
        category: 'offers',
        severity: 'fail',
        confidence: 'confirmed',
        title: 'All live offers exceed your session budget',
        summary: `Cheapest offer requires ${cheapest.recommendedEscrowFlop} FLOP escrow (signed min ${cheapest.signedMinEscrowFlop} FLOP), above your ${formatFlop(budgetPlanck, 2)} FLOP budget (after fee allowance).`,
        evidence: { budgetFlop: formatFlop(budgetPlanck, 2), cheapest },
        recommendations: [
          `Increase session budget above ${cheapest.recommendedEscrowFlop} FLOP or wait for lower-minimum offers.`,
        ],
      }));
    }
  } else {
    findings.push(finding({
      code: 'OFFERS_DISCOVERED',
      category: 'offers',
      severity: 'ok',
      confidence: 'confirmed',
      title: `Found ${evaluated.length} active unexpired offer(s)`,
      summary: `Cheapest recommended escrow is ${cheapest.recommendedEscrowFlop} FLOP (${cheapest.slug}) at ${data.offersSummary.feeMultiplier}x chain fees. Pass --budget <flop> to check cap affordability.`,
      evidence: { count: evaluated.length, cheapest },
    }));
  }

  return { findings, data, errors };
}
