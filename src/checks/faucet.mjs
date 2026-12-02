// Faucet readiness diagnostics: distinguishes sponsor-lane exhaustion from agent-lane availability
// and evaluates rolloverRequiresSpend eligibility when a wallet address is provided.

import { finding } from '../model.mjs';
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
    errors.push({ source: 'faucet', fatal: true, message: sanitizeText(error?.message, 200) });
    findings.push(finding({
      code: 'FAUCET_UNREACHABLE',
      category: 'faucet',
      severity: 'fail',
      confidence: 'confirmed',
      title: 'Faucet service unreachable',
      summary: `Failed reading ${base}: ${sanitizeText(error?.message, 160)}`,
      evidence: { url: base },
      recommendations: ['Retry later; do not submit faucet claims while /chain, /limits, and /health cannot be read.'],
    }));
    return { findings, data, errors };
  }

  const chain = chainRes.data && typeof chainRes.data === 'object' ? chainRes.data : {};
  const limits = limitsRes.data && typeof limitsRes.data === 'object' ? limitsRes.data : {};
  const health = healthRes.data && typeof healthRes.data === 'object' ? healthRes.data : {};

  // Pin verification
  if (profile.genesisHash && chain.genesisHash && String(chain.genesisHash).toLowerCase() !== profile.genesisHash.toLowerCase()) {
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
  }

  const faucetLimits = limits.faucet && typeof limits.faucet === 'object' ? limits.faucet : {};
  const agentLimits = faucetLimits.agent && typeof faucetLimits.agent === 'object' ? faucetLimits.agent : {};
  if (profile.faucet.signer && faucetLimits.signer && faucetLimits.signer !== profile.faucet.signer) {
    findings.push(finding({
      code: 'FAUCET_SIGNER_MISMATCH',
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
    .map(([name]) => sanitizeText(name, 40))
    .sort();
  const signingHeld = deps.signing?.held === true;
  const sponsorOnlyGap = failing.length === 1 && failing[0] === 'funding' && isSponsorOnlyFundingGap(deps.funding);
  const laneStatus = sanitizeText(faucetLimits.status, 40) || 'unknown';
  const healthReady = healthRes.status === 200 && health.live === true && health.ready === true && !failing.length && !signingHeld;
  const agentLaneReady = (healthReady || (healthRes.status === 200 && health.live === true && !signingHeld && sponsorOnlyGap))
    && laneStatus === 'open' && fresh;

  data.faucet = {
    url: base,
    httpHealthStatus: healthRes.status,
    status: laneStatus,
    live: health.live ?? null,
    rawReady: health.ready ?? null,
    agentLaneReady,
    sponsorOnlyGap,
    failingDependencies: failing,
    signingHeld,
    fresh,
    ageSeconds,
    grantFlop: agentLimits.grantFlop ?? profile.faucet.grantFlop ?? null,
    refillFlop: agentLimits.refillFlop ?? profile.faucet.refillFlop ?? null,
    rolling24hCapFlop: agentLimits.rolling24hCapFlop ?? profile.faucet.rolling24hCapFlop ?? null,
    rolloverRequiresSpend: agentLimits.rolloverRequiresSpend ?? null,
    hasChatStarter: Boolean(agentLimits.chatStarter || limits.chatStarter),
  };

  if (signingHeld) {
    findings.push(finding({
      code: 'FAUCET_SIGNING_HELD',
      category: 'faucet',
      severity: 'fail',
      confidence: 'confirmed',
      title: 'Faucet signing is currently held',
      summary: 'Faucet /health reports dependencies.signing.held = true; claims will not be signed or distributed.',
      evidence: data.faucet,
      recommendations: ['Wait until dependencies.signing.held clears before sending a faucet claim.'],
    }));
  } else if (sponsorOnlyGap && laneStatus === 'open') {
    findings.push(finding({
      code: 'FAUCET_SPONSOR_EXHAUSTED_AGENT_OPEN',
      category: 'faucet',
      severity: 'warn',
      confidence: 'confirmed',
      title: 'Faucet /health reports ready=false due to sponsor quota, but agent lane is open',
      summary: 'Generic /health checks show ready=false because miner/validator sponsor quotas reached daily_limit_reached. The agent faucet lane itself is open.',
      evidence: { failingDependencies: failing, funding: deps.funding, agentLaneReady },
      recommendations: [
        'Do not treat sponsor daily_limit_reached as an agent faucet outage; agent claim readiness depends on the agent lane and server queue.',
        'If a signed claim returns 503 faucet_busy, back off exponentially and generate a NEW higher claim nonce for the next attempt.',
      ],
    }));
  } else if (failing.length > 0 || healthRes.status !== 200 || health.live !== true) {
    findings.push(finding({
      code: 'FAUCET_HEALTH_DEGRADED',
      category: 'faucet',
      severity: 'fail',
      confidence: 'confirmed',
      title: 'Faucet health check failing',
      summary: `Faucet /health returned HTTP ${healthRes.status} (live=${health.live}, ready=${health.ready}, failing=${failing.join(',') || 'none'}).`,
      evidence: data.faucet,
      recommendations: ['Wait for failing faucet dependencies to recover before claiming.'],
    }));
  }

  if (laneStatus !== 'open') {
    findings.push(finding({
      code: 'FAUCET_LANE_NOT_OPEN',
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
      code: 'FAUCET_DATA_STALE',
      category: 'faucet',
      severity: 'warn',
      confidence: 'confirmed',
      title: 'Faucet /limits status snapshot is stale',
      summary: `Faucet /limits reports stale=${limits.stale} (asOf age ${ageSeconds ?? 'unknown'}s).`,
      evidence: { stale: limits.stale ?? null, ageSeconds },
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
      summary: `Faucet /health and /limits report open and fresh (first grant ${data.faucet.grantFlop} FLOP, refill ${data.faucet.refillFlop} FLOP, 24h cap ${data.faucet.rolling24hCapFlop} FLOP).`,
      evidence: data.faucet,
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
      const wallet = await provider.getWalletState(address);
      if (wallet) {
        data.walletFaucetEligibility = {
          address,
          freeFlop: formatFlop(wallet.free, 6),
          nonce: wallet.nonce.toString(),
          rolloverRequiresSpend: data.faucet.rolloverRequiresSpend,
        };
        if (wallet.free === 0n && wallet.nonce === 0n) {
          findings.push(finding({
            code: 'FAUCET_ELIGIBLE_FIRST_GRANT',
            category: 'faucet',
            severity: 'ok',
            confidence: 'likely',
            title: 'Wallet appears eligible for first faucet grant',
            summary: `Wallet has 0 FLOP and nonce 0. Server still enforces IP/rate limits and queue capacity (503 faucet_busy).`,
            evidence: data.walletFaucetEligibility,
          }));
        } else if (wallet.free > 0n && wallet.nonce === 0n && data.faucet.rolloverRequiresSpend === true) {
          findings.push(finding({
            code: 'FAUCET_REFILL_BLOCKED_NO_SPEND',
            category: 'faucet',
            severity: 'fail',
            confidence: 'confirmed',
            title: 'Refill claim blocked until wallet spends from prior grant',
            summary: `Wallet holds ${formatFlop(wallet.free, 4)} FLOP at account nonce 0, and faucet enforces rolloverRequiresSpend=true. A qualifying finalized computeChannel spend is required before requesting a refill.`,
            evidence: data.walletFaucetEligibility,
            recommendations: [
              'Complete a cooperatively settled computeChannel session before attempting a refill faucet claim.',
            ],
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
              'If a refill claim returns 503 faucet_busy, back off exponentially and use a new higher claim nonce.',
              'If a claim returns grant_pending or retry_later, reconcile finalized transfers on-chain first and reuse the SAME nonce if resubmitting.',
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
