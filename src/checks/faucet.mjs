// Faucet readiness diagnostics: distinguishes sponsor-lane exhaustion from agent-lane availability
// and evaluates rolloverRequiresSpend eligibility when a wallet address is provided.

import { finding, transportFailure } from '../model.mjs';
import { formatFlop, sanitizeText } from '../format.mjs';

const SPONSOR_EXHAUSTED_STATES = new Set([
  'daily_limit_reached',
  'automatic_full',
  'closed',
  'capacity_full',
  'budget_exhausted',
]);

/** Return true when /health funding failed solely on sponsor lanes while the agent faucet lane is open. */
export function isSponsorOnlyFundingGap(funding) {
  if (!funding || typeof funding !== 'object') return false;
  if (funding.ok !== false || funding.stale !== false) return false;
  const faucetLane = funding.faucet;
  const sponsor = funding.sponsor;
  if (!faucetLane || faucetLane.status !== 'open' || !sponsor || typeof sponsor !== 'object') return false;
  const lanes = Object.values(sponsor);
  if (!lanes.length) return false;
  return lanes.some(lane => lane && typeof lane === 'object' && SPONSOR_EXHAUSTED_STATES.has(lane.status));
}

// Remote values are typed before they are stored or rendered. A value of the wrong type becomes a
// typed unknown, never the original structure or text.
const bool = value => typeof value === 'boolean' ? value : null;
const fieldState = value => value === undefined ? 'missing' : typeof value === 'boolean' ? 'valid' : 'invalid';
const httpStatus = value => Number.isSafeInteger(value) && value >= 100 && value <= 599 ? value : null;

export async function checkFaucet({ provider, profile, address = null, now = Date.now() }) {
  const findings = [];
  const errors = [];
  const data = {};

  if (!profile.faucet?.url) {
    findings.push(finding({
      code: 'FAUCET_NOT_CONFIGURED',
      category: 'faucet',
      severity: 'info',
      confidence: 'confirmed',
      title: 'No faucet endpoint pinned for this network',
      summary: `Network profile ${profile.network} has no pinned faucet URL.`,
    }));
    return { findings, data, errors };
  }

  const base = profile.faucet.url.replace(/\/$/, '');
  let chainRes, limitsRes, healthRes;
  try {
    [chainRes, limitsRes, healthRes] = await Promise.all([
      provider.fetchJson(`${base}/chain`),
      provider.fetchJson(`${base}/limits`),
      provider.fetchJson(`${base}/health`),
    ]);
  } catch (error) {
    const failure = transportFailure(error);
    errors.push({ source: 'faucet', origin: failure.origin, fatal: true, message: sanitizeText(error?.message, 200) });
    findings.push(finding({
      code: 'FAUCET_UNREACHABLE',
      category: 'faucet',
      severity: 'fail',
      origin: failure.origin,
      confidence: failure.confidence,
      title: 'Faucet service unreachable',
      summary: `Failed reading ${base}: ${sanitizeText(error?.message, 160)}`,
      evidence: { url: base, errorCode: failure.code },
      recommendations: ['Retry later; do not submit faucet claims while /chain, /limits, and /health cannot be read.'],
    }));
    return { findings, data, errors };
  }

  const chain = chainRes.data && typeof chainRes.data === 'object' ? chainRes.data : {};
  const limits = limitsRes.data && typeof limitsRes.data === 'object' ? limitsRes.data : {};
  const health = healthRes.data && typeof healthRes.data === 'object' ? healthRes.data : {};

  if (!chainRes.ok || !limitsRes.ok || !chain.genesisHash || !limits.faucet?.status) {
    // A response arrived but lacks required fields: attributable to the service only when it answered.
    errors.push({ source: 'faucet', fatal: true, origin: chainRes.ok && limitsRes.ok ? 'upstream' : 'unknown',
      message: 'Missing or invalid faucet identity or limits response.' });
    return { findings, data, errors };
  }

  // Pin verification
  if (chain.network !== profile.network || String(chain.genesisHash).toLowerCase() !== profile.genesisHash ||
      (limits.claimService?.genesisHash && String(limits.claimService.genesisHash).toLowerCase() !== profile.genesisHash)) {
    findings.push(finding({
      code: 'FAUCET_PIN_MISMATCH',
      category: 'faucet',
      severity: 'fail',
      confidence: 'confirmed',
      title: 'Faucet genesis hash differs from pinned network',
      summary: `Faucet /chain returned genesis ${sanitizeText(chain.genesisHash, 80)}, expected ${profile.genesisHash}.`,
      evidence: { observed: sanitizeText(chain.genesisHash, 80), expected: profile.genesisHash },
      recommendations: ['Refuse signing faucet claims against an unpinned genesis hash.'],
    }));
    return { findings, data, errors };
  }

  const faucetLimits = limits.faucet && typeof limits.faucet === 'object' ? limits.faucet : {};
  const agentLimits = faucetLimits.agent && typeof faucetLimits.agent === 'object' ? faucetLimits.agent : {};
  const signerMatches = Boolean(profile.faucet.signer && faucetLimits.signer === profile.faucet.signer &&
    (!health.signer || health.signer === profile.faucet.signer));
  if (!signerMatches) {
    findings.push(finding({
      code: 'FAUCET_SIGNER_MISMATCH', origin: 'unknown',
      category: 'faucet',
      severity: 'warn',
      confidence: 'confirmed',
      title: 'Faucet signer address changed from pinned profile',
      summary: `Faucet /limits reports signer ${sanitizeText(faucetLimits.signer, 64)}, pinned profile expects ${profile.faucet.signer}.`,
      evidence: { observedSigner: sanitizeText(faucetLimits.signer, 64), pinnedSigner: profile.faucet.signer },
      recommendations: ['Verify the updated faucet signer in first-party docs before trusting grant transfers.'],
    }));
  }

  // Freshness check on /limits asOf
  const asOfMs = limits.asOf ? Date.parse(limits.asOf) : NaN;
  const ageSeconds = Number.isFinite(asOfMs) ? Math.round((now - asOfMs) / 1000) : null;
  const fresh = limits.stale === false && ageSeconds !== null && ageSeconds >= -30 && ageSeconds <= 300;

  // /health dependency inspection
  const deps = health.dependencies && typeof health.dependencies === 'object' ? health.dependencies : {};
  const failing = Object.entries(deps)
    .filter(([, dep]) => dep && typeof dep === 'object' && dep.ok === false)
    .map(([name]) => /^[A-Za-z0-9_.-]{1,40}$/.test(name) ? name : 'unnamed_dependency')
    .sort()
    .slice(0, 32);
  const signingHeld = health.signing?.held === true || deps.signing?.held === true;
  const sponsorOnlyGap = failing.length === 1 && failing[0] === 'funding' && isSponsorOnlyFundingGap(deps.funding);
  const laneStatus = typeof faucetLimits.status === 'string' && /^[a-z0-9_-]{1,40}$/i.test(faucetLimits.status)
    ? faucetLimits.status : 'unknown';
  const healthReady = healthRes.status === 200 && health.live === true && health.ready === true && !failing.length && !signingHeld;
  // A present flag of the wrong type is unknown: it never counts as "not false". Readiness needs a
  // valid or absent funded/indexerReady flag, and an explicit false still blocks it.
  const fundedState = fieldState(faucetLimits.funded);
  const indexerState = fieldState(limits.claimService?.indexerReady);
  const flagsValid = fundedState !== 'invalid' && indexerState !== 'invalid';
  const agentLaneReady = flagsValid && signerMatches && faucetLimits.funded !== false && limits.claimService?.indexerReady !== false && (healthReady || (healthRes.status === 200 && health.live === true && !signingHeld && sponsorOnlyGap))
    && laneStatus === 'open' && fresh;

  // Only a scalar decimal is kept; arrays and objects that stringify to digits are rejected.
  const numberOrNull = value => (typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))) &&
    /^\d{1,30}(?:\.\d{1,18})?$/.test(String(value)) ? String(value) : null;
  data.faucet = {
    url: base,
    httpHealthStatus: httpStatus(healthRes.status),
    status: laneStatus,
    live: bool(health.live),
    rawReady: bool(health.ready),
    staleFlag: bool(limits.stale),
    staleFlagState: fieldState(limits.stale),
    agentLaneReady,
    sponsorOnlyGap,
    failingDependencies: failing,
    signingHeld,
    signerMatches,
    pendingGrants: numberOrNull(faucetLimits.pendingGrants),
    minimumRefillSpendFlop: numberOrNull(agentLimits.minimumRefillSpendFlop),
    indexerReady: limits.claimService?.indexerReady === false ? false : bool(deps.indexer?.ok),
    fundedFlag: bool(faucetLimits.funded),
    fundedFlagState: fundedState,
    indexerReadyFlagState: indexerState,
    remainingDailyFlop: numberOrNull(faucetLimits.dailyCap?.remainingFlop),
    fresh,
    ageSeconds,
    grantFlop: numberOrNull(agentLimits.grantFlop) ?? profile.faucet.grantFlop ?? null,
    refillFlop: numberOrNull(agentLimits.refillFlop) ?? profile.faucet.refillFlop ?? null,
    rolling24hCapFlop: numberOrNull(agentLimits.rolling24HourCapFlop) ?? profile.faucet.rolling24hCapFlop ?? null,
    rolloverRequiresSpend: typeof agentLimits.rolloverRequiresSpend === 'boolean' ? agentLimits.rolloverRequiresSpend : null,
    hasChatStarter: Boolean(agentLimits.chatStarter || limits.chatStarter),
  };

  if (signingHeld) {
    findings.push(finding({
      code: 'FAUCET_SIGNING_HELD', origin: 'upstream',
      category: 'faucet',
      severity: 'fail',
      confidence: 'confirmed',
      title: 'Faucet signing is currently held',
      summary: 'Faucet /health reports that signing is on hold.',
      evidence: data.faucet,
      recommendations: ['Wait until dependencies.signing.held clears before sending a faucet claim.'],
    }));
  } else if (sponsorOnlyGap && agentLaneReady && health.ready === false) {
    findings.push(finding({
      code: 'FAUCET_SPONSOR_EXHAUSTED_AGENT_OPEN', origin: 'upstream',
      category: 'faucet',
      severity: 'warn',
      confidence: 'confirmed',
      title: 'Faucet /health reports ready=false due to sponsor quota, but agent lane is open',
      summary: 'Generic /health checks show ready=false because miner/validator sponsor quotas reached daily_limit_reached. The agent faucet lane itself is open.',
      evidence: { failingDependencies: failing, agentLaneReady },
      recommendations: [
        'Do not treat sponsor daily_limit_reached as an agent faucet outage; agent claim readiness depends on the agent lane and server queue.',
        'A healthy lane can still return faucet_busy. Follow the service retry interval and bounded backoff.',
      ],
    }));
  } else if (!healthReady || limits.claimService?.indexerReady === false) {
    findings.push(finding({
      code: 'FAUCET_HEALTH_DEGRADED', origin: 'upstream',
      category: 'faucet',
      severity: 'fail',
      confidence: 'confirmed',
      title: 'Faucet health check failing',
      summary: `Faucet /health returned HTTP ${httpStatus(healthRes.status) ?? 'unknown'} (live=${health.live === true}, ready=${health.ready === true}, failing=${failing.join(',') || 'none'}).`,
      evidence: data.faucet,
      recommendations: ['Wait for failing faucet dependencies to recover before claiming.'],
    }));
  }

  if (laneStatus !== 'open') {
    findings.push(finding({
      code: 'FAUCET_LANE_NOT_OPEN', origin: 'upstream',
      category: 'faucet',
      severity: 'fail',
      confidence: 'confirmed',
      title: `Faucet agent lane status is ${laneStatus}`,
      summary: `Faucet /limits reports status=${laneStatus} instead of open.`,
      evidence: data.faucet,
      recommendations: ['Wait for faucet status to return to open.'],
    }));
  }

  if (!fresh) {
    findings.push(finding({
      code: 'FAUCET_DATA_STALE', origin: 'upstream',
      category: 'faucet',
      severity: 'warn',
      confidence: 'confirmed',
      title: 'Faucet /limits status snapshot is stale',
      summary: fieldState(limits.stale) === 'valid'
        ? `Faucet /limits reports stale=${limits.stale} (asOf age ${ageSeconds ?? 'unknown'}s).`
        : `Faucet /limits has a ${fieldState(limits.stale)} stale field, so freshness is unknown (asOf age ${ageSeconds ?? 'unknown'}s).`,
      evidence: { stale: bool(limits.stale), staleFlagState: fieldState(limits.stale), ageSeconds },
      recommendations: ['Re-check /limits before deciding whether a claim is safe to submit.'],
    }));
  }

  if (agentLaneReady && !sponsorOnlyGap) {
    findings.push(finding({
      code: 'FAUCET_AGENT_LANE_READY',
      category: 'faucet',
      severity: 'ok',
      confidence: 'confirmed',
      title: 'Faucet agent lane is open and healthy',
      summary: `The public status is open and fresh. The service decides address eligibility and queue admission when it receives a claim.`,
      evidence: data.faucet,
    }));
  }

  if (!flagsValid) {
    findings.push(finding({
      code: 'FAUCET_STATUS_FIELD_INVALID', origin: 'upstream', category: 'faucet', severity: 'warn', confidence: 'confirmed',
      title: 'Faucet status flags have an invalid type, so readiness is unknown',
      summary: `Faucet /limits reports ${[fundedState === 'invalid' ? 'funded' : null, indexerState === 'invalid' ? 'claimService.indexerReady' : null].filter(Boolean).join(' and ')} with a non-boolean value. The agent lane is not reported as ready.`,
      evidence: { fundedFlagState: fundedState, indexerReadyFlagState: indexerState },
      recommendations: ['Re-check /limits before relying on a grant.'],
    }));
  }

  if (faucetLimits.funded === false) {
    findings.push(finding({
      code: 'FAUCET_FUNDING_LOW', origin: 'upstream', category: 'faucet', severity: 'warn', confidence: 'confirmed',
      title: 'Faucet reports insufficient funding',
      summary: 'The limits snapshot reports funded=false. Recheck the latest public status before relying on a grant.',
    }));
  }

  if (data.faucet.hasChatStarter) {
    findings.push(finding({
      code: 'FAUCET_CHAT_STARTER_PRESENT',
      category: 'faucet',
      severity: 'info',
      confidence: 'confirmed',
      title: 'Faucet advertises Turnstile chatStarter configuration',
      summary: 'Faucet /limits includes a chatStarter Turnstile field. If the server requires a chatStarterToken for initial grants, complete the human check interactively; never automate Turnstile.',
      evidence: { hasChatStarter: true },
    }));
  }

  // Optional wallet-specific faucet eligibility assessment
  if (address) {
    try {
      const snapshot = await provider.getSnapshot();
      if (snapshot.genesisMismatch) {
        findings.push(finding({
          code: 'GENESIS_MISMATCH', category: 'faucet', severity: 'fail', confidence: 'confirmed',
          title: 'RPC genesis differs from the faucet network pin',
          summary: 'Address-specific checks require the matching finalized chain.',
        }));
        return { findings, data, errors };
      }
      const wallet = await provider.getWalletState(address);
      if (wallet) {
        data.walletFaucetEligibility = {
          address,
          freeFlop: formatFlop(wallet.free, 6),
          nonce: wallet.nonce.toString(),
          rolloverRequiresSpend: data.faucet.rolloverRequiresSpend,
        };
        if (!wallet.accountExists) {
          findings.push(finding({
            code: 'FAUCET_ADDRESS_WITHOUT_ACCOUNT',
            category: 'faucet',
            severity: 'ok',
            confidence: 'likely',
            title: 'No finalized account found for this address',
            summary: `Account storage alone cannot establish previous grants, claim eligibility, rate limits or queue capacity.`,
            evidence: data.walletFaucetEligibility,
          }));
        } else {
          findings.push(finding({
            code: 'FAUCET_REFILL_SERVER_DEPENDENT',
            category: 'faucet',
            severity: 'info',
            confidence: 'likely',
            title: 'Wallet refill eligibility depends on faucet rolling 24h window',
            summary: `Wallet holds ${formatFlop(wallet.free, 4)} FLOP with nonce ${wallet.nonce}. Qualifying spend history and 24h rolling limits are enforced server-side on signed claim submission.`,
            evidence: data.walletFaucetEligibility,
            recommendations: [
              'Classify a redacted refusal using flop-inspect diagnose and reconcile ambiguous grants against finalized transfers.',
            ],
          }));
        }
      }
    } catch (error) {
      errors.push({ source: 'wallet', fatal: false, message: sanitizeText(error?.message, 160) });
    }
  }

  return { findings, data, errors };
}
