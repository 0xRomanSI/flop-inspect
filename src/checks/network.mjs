// Network health, finality lag, fee congestion, voucher cutoff, and gateway diagnostics.

import { finding, transportFailure } from '../model.mjs';
import { formatFlop, formatMultiplier, PLANCK, sanitizeText } from '../format.mjs';
import { CATALOG_MAX_BYTES } from '../net.mjs';

const FEE_ELEVATED = (PLANCK * 115n) / 100n; // 1.15x
const FEE_HIGH = PLANCK * 2n; // 2.00x
// @flop-labs/sdk 0.16.0 and CLI 0.11.1 refuse to open a session above these multipliers unless the caller
// overrides maxFeeMultiplierRaw: 50x from runtime 1014049 (whose multiplier is capped at 100x), 5,000x on
// older runtimes, whose multiplier has no cap (compute-channel/fee-guard.js).
const SDK_FEE_CAP_SPEC_VERSION = 1_014_049;
export function sdkDefaultOpenCeiling(specVersion) {
  if (!Number.isSafeInteger(specVersion)) return null;
  return specVersion < SDK_FEE_CAP_SPEC_VERSION ? PLANCK * 5000n : PLANCK * 50n;
}

/**
 * The SDK's default pre-open decision for one multiplier observation: SDK 0.16.0
 * `assertFeeMultiplierWithin` refuses only when a positive ceiling is configured and the observed value
 * exceeds it (equality is admitted). A missing observation is `unknown` here; the SDK itself would skip
 * the check, which does not establish that the open is within policy.
 */
export function sdkOpenAdmission(multiplierRaw, ceilingRaw) {
  if (ceilingRaw === null || ceilingRaw === undefined) return 'unknown';
  if (ceilingRaw <= 0n) return 'not_checked';
  if (multiplierRaw === null || multiplierRaw === undefined) return 'unknown';
  return multiplierRaw > ceilingRaw ? 'refused' : 'admitted';
}

/** Summarize sampled fee rows. Returns null when no row carries a multiplier. */
export function summarizeFeeHistory(history) {
  const readable = history.rows.filter(row => row.multiplier !== null);
  if (!readable.length) return null;
  const sorted = readable.map(row => row.multiplier).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  const iso = ms => ms === null || ms === undefined ? null : new Date(ms).toISOString();
  const normal = [...readable].reverse().find(row => row.multiplier <= FEE_ELEVATED) ?? null;
  const timed = readable.filter(row => row.timestampMs !== null);
  return {
    hours: history.hours, requested: history.requestedPoints, readable: readable.length,
    from: iso(timed[0]?.timestampMs), to: iso(timed.at(-1)?.timestampMs),
    min: formatMultiplier(sorted[0], 2), median: formatMultiplier(sorted[sorted.length >> 1], 2), max: formatMultiplier(sorted.at(-1), 2),
    aboveHigh: readable.filter(row => row.multiplier > FEE_HIGH).length,
    lastNormal: normal ? { block: normal.block.toString(), at: iso(normal.timestampMs) } : null,
    samples: history.rows.map(row => ({ block: row.block.toString(), at: iso(row.timestampMs),
      multiplier: row.multiplier === null ? null : formatMultiplier(row.multiplier, 2) })),
  };
}

export async function checkNetwork({ provider, profile, now = Date.now(), light = false, includeServices = true, indexers = profile.defaultIndexers, peers = [], feeHistoryHours = null }) {
  const findings = [];
  const errors = [];
  const data = {};

  const peerReads = Promise.all(peers.map(async url => {
    try {
      return { url, ...await provider.compareRpc(url) };
    } catch (error) {
      return { url, status: 'unavailable', authenticatedFinality: false,
        failure: transportFailure(error, { userSupplied: true }) };
    }
  }));
  const services = includeServices ? checkServices({ provider, profile, indexers }) : null;
  async function finish(snapshot) {
    if (services) {
      const serviceResult = await services;
      findings.push(...serviceResult.findings);
      errors.push(...serviceResult.errors);
      Object.assign(data, serviceResult.data);
    }
    if (peers.length) {
      data.rpcPeers = await peerReads;
      for (const peer of data.rpcPeers) {
        const disagree = ['diverge', 'genesis_mismatch'].includes(peer.status);
        findings.push(finding({
          code: disagree ? 'RPC_PEER_CONTRADICTION' : peer.status === 'agree' ? 'RPC_PEER_AGREEMENT' : 'RPC_PEER_UNAVAILABLE',
          ...(peer.failure ? { origin: peer.failure.origin } : {}),
          category: 'network', severity: disagree ? 'fail' : peer.status === 'agree' ? 'info' : 'warn',
          confidence: peer.status === 'unavailable' ? 'unknown' : 'confirmed',
          title: disagree ? 'RPC observations contradict each other' : peer.status === 'agree'
            ? 'RPCs agree at their common finalized height' : 'RPC comparison unavailable',
          summary: 'Cross-RPC agreement is corroboration. An authenticated checkpoint is a separate form of evidence.',
          evidence: peer,
        }));
      }
    }
    return { findings, data, errors, snapshot };
  }

  let snapshot;
  try {
    snapshot = await provider.getSnapshot();
  } catch (error) {
    const endpoint = provider.rpcEndpoint ?? profile.rpcWss;
    const failure = transportFailure(error, { userSupplied: Boolean(provider.rpcOverridden) });
    errors.push({ source: 'rpc', origin: failure.origin, fatal: true, message: sanitizeText(error?.message, 200) });
    findings.push(finding({
      code: 'RPC_UNAVAILABLE',
      origin: failure.origin,
      category: 'network',
      severity: 'fail',
      confidence: failure.confidence,
      title: 'RPC endpoint unreachable',
      summary: `Could not connect or read finalized state from ${endpoint}: ${sanitizeText(error?.message, 160)}${
        failure.origin === 'unknown' ? ' The cause may be the local resolver, a network policy or the endpoint.' : ''}${
        failure.code === 'RPC_RATE_LIMITED' ? ' The endpoint is reachable but limits this client address; a shared VPN or NAT exit can reach the limit on its own.' : ''}`,
      evidence: { rpc: endpoint, rpcOverridden: Boolean(provider.rpcOverridden), errorCode: failure.code,
        ...(failure.code === 'RPC_RATE_LIMITED' ? { httpStatus: 429, retryAfterSeconds: error?.retryAfterSeconds ?? null } : {}) },
      recommendations: [
        failure.code === 'RPC_RATE_LIMITED'
          ? `Wait ${error?.retryAfterSeconds ? `at least ${error.retryAfterSeconds} s` : 'a few minutes'} before the next read and avoid parallel runs from the same address.`
          : provider.rpcOverridden
            ? 'Check the --rpc URL, then retry with --timeout 30000.'
            : 'Retry with --timeout 30000 and check local DNS, VPN or firewall rules before assuming an outage.',
        'Do not submit new transactions while finalized chain state cannot be read.',
      ],
    }));
    return finish(null);
  }

  if (snapshot.genesisMismatch) {
    findings.push(finding({
      code: 'GENESIS_MISMATCH',
      category: 'network',
      severity: 'fail',
      confidence: 'confirmed',
      title: 'RPC genesis hash mismatch',
      summary: `Connected node serves genesis ${snapshot.observedGenesisHash}, expected ${snapshot.expectedGenesisHash}.`,
      evidence: {
        observedGenesisHash: snapshot.observedGenesisHash,
        expectedGenesisHash: snapshot.expectedGenesisHash,
      },
      recommendations: [
        'Refuse signing or spending against an unpinned genesis hash.',
        'Point --rpc back to the official network endpoint.',
      ],
    }));
    data.snapshot = snapshot;
    return finish(snapshot);
  }

  data.chain = {
    chainName: snapshot.chainName,
    genesisHash: snapshot.genesisHash,
    finalizedNumber: snapshot.finalizedNumber.toString(),
    bestNumber: snapshot.bestNumber?.toString() ?? null,
    finalityLagBlocks: snapshot.bestNumber === null ? null : Number(snapshot.bestNumber - snapshot.finalizedNumber),
    finalizedHash: snapshot.finalizedHash,
    evidenceBasis: provider.sourceMode === 'live' ? 'rpc_observation' : 'fixture',
    authenticatedFinality: false,
    timestampMs: snapshot.timestampMs,
    specName: snapshot.specName,
    specVersion: snapshot.specVersion,
    transactionVersion: snapshot.transactionVersion,
    voucherCutoffBlock: snapshot.voucherCutoffBlock !== null ? snapshot.voucherCutoffBlock.toString() : null,
    basePerTurn: snapshot.basePerTurn?.toString() ?? null,
  };

  findings.push(finding({
    code: 'GENESIS_VERIFIED',
    category: 'network',
    severity: 'ok',
    confidence: 'confirmed',
    title: 'RPC reports the pinned genesis and a finalized head',
    summary: `Chain ${snapshot.chainName} finalized at block ${snapshot.finalizedNumber} (runtime ${snapshot.specName}/${snapshot.specVersion}).`,
    evidence: { genesisHash: snapshot.genesisHash, finalizedNumber: snapshot.finalizedNumber.toString() },
  }));

  const lag = snapshot.bestNumber === null ? null : snapshot.bestNumber - snapshot.finalizedNumber;
  if (lag === null || lag < 0n || snapshot.specVersion === null || snapshot.timestampMs === null) {
    findings.push(finding({
      code: 'RPC_FINALIZED_EVIDENCE_PARTIAL', origin: 'unknown', category: 'network', severity: 'warn', confidence: 'unknown',
      title: 'Some public chain observations are incomplete or inconsistent',
      summary: 'Check the best height, finalized runtime and finalized timestamp in the chain report.',
    }));
  }
  if (lag > 32n) {
    findings.push(finding({
      code: 'FINALITY_LAG_HIGH', origin: 'upstream',
      category: 'network',
      severity: 'fail',
      confidence: 'confirmed',
      title: 'Finality lag is dangerously high',
      summary: `Best block (${snapshot.bestNumber}) is ${lag} blocks ahead of finalized (${snapshot.finalizedNumber}). Mortal era signatures may fail or miss inclusion.`,
      evidence: { finalizedNumber: snapshot.finalizedNumber.toString(), bestNumber: snapshot.bestNumber.toString(), lagBlocks: lag.toString() },
      recommendations: ['Wait for finality lag to drop below 16 blocks before opening channels.'],
    }));
  } else if (lag > 16n) {
    findings.push(finding({
      code: 'FINALITY_LAG_ELEVATED', origin: 'upstream',
      category: 'network',
      severity: 'warn',
      confidence: 'confirmed',
      title: 'Finality lag is elevated',
      summary: `Best block is ${lag} blocks ahead of finalized head.`,
      evidence: { finalizedNumber: snapshot.finalizedNumber.toString(), bestNumber: snapshot.bestNumber.toString(), lagBlocks: lag.toString() },
      recommendations: ['Anchor mortal transaction eras slightly behind finalized head if load-balanced RPC nodes lag.'],
    }));
  }

  if (snapshot.timestampMs !== null) {
    const ageMs = now - snapshot.timestampMs;
    if (ageMs > 120_000) {
      findings.push(finding({
        code: 'HEAD_TIMESTAMP_STALE', origin: 'unknown',
        category: 'network',
        severity: 'fail',
        confidence: 'likely',
        title: 'Finalized block timestamp is stale',
        summary: `Finalized block timestamp is ${Math.round(ageMs / 1000)}s behind the local clock. A wrong local clock produces the same reading.`,
        evidence: { ageSeconds: Math.round(ageMs / 1000) },
        recommendations: ['Wait for fresh block finalization before opening time-bounded offers.'],
      }));
    } else if (ageMs > 40_000) {
      findings.push(finding({
        code: 'HEAD_TIMESTAMP_LAGGING', origin: 'unknown',
        category: 'network',
        severity: 'warn',
        confidence: 'likely',
        title: 'Finalized block timestamp is slightly behind',
        summary: `Finalized block timestamp lags the local clock by ${Math.round(ageMs / 1000)}s. A wrong local clock produces the same reading.`,
        evidence: { ageSeconds: Math.round(ageMs / 1000) },
      }));
    }
  }

  // Fee multiplier: the head observation decides the SDK default-policy comparison; the median of the
  // sampled heights describes congestion only.
  try {
    const fee = await provider.getFeeMultiplier(snapshot.finalizedNumber);
    const sdkCeiling = sdkDefaultOpenCeiling(snapshot.specVersion);
    const headRaw = fee.head?.raw ?? null;
    const admission = sdkOpenAdmission(headRaw, sdkCeiling);
    const policy = {
      head: { block: fee.head?.block?.toString() ?? snapshot.finalizedNumber.toString(), raw: headRaw?.toString() ?? null,
        multiplier: headRaw === null ? null : formatMultiplier(headRaw, 2), status: headRaw === null ? 'unknown' : 'observed' },
      sdkDefaultOpenCeiling: sdkCeiling === null ? null : formatMultiplier(sdkCeiling, 0),
      sdkDefaultOpenCeilingRaw: sdkCeiling?.toString() ?? null,
      sdkDefaultOpenAdmission: admission,
      sdkDefaultOpenAdmissionBasis: 'finalized head multiplier compared with the default SDK ceiling for the finalized runtime (refused only when strictly above)',
    };
    if (fee.median === null && provider.sourceMode !== 'live' && headRaw === null) {
      // No observation at all in a fixture: nothing to report.
    } else if (fee.median === null) {
      data.feeMultiplier = { sampleCount: 0, requestedSamples: fee.requestedSamples ?? 0, min: null, median: null, max: null,
        medianRaw: null, ...policy };
    }
    if (fee.median !== null) {
      const medianStr = formatMultiplier(fee.median, 2);
      const minStr = formatMultiplier(fee.min, 2);
      const maxStr = formatMultiplier(fee.max, 2);
      data.feeMultiplier = {
        sampleCount: fee.samples.length,
        requestedSamples: fee.requestedSamples ?? fee.samples.length,
        min: minStr,
        median: medianStr,
        max: maxStr,
        medianRaw: fee.median.toString(),
        ...policy,
      };
    }
    if (data.feeMultiplier && admission === 'refused') {
      findings.push(finding({
        code: 'FEE_ABOVE_SDK_OPEN_CEILING',
        category: 'network',
        severity: 'warn',
        confidence: 'likely',
        origin: 'upstream',
        title: 'Default SDK and CLI session opens are refused at this fee level',
        summary: `The finalized head nextFeeMultiplier ${policy.head.multiplier}x at block ${policy.head.block} is above the ${policy.sdkDefaultOpenCeiling}x default ceiling that @flop-labs/sdk 0.16.0 and @flop-labs/cli 0.11.1 apply on runtime ${snapshot.specVersion}. With the default policy they refuse to open a new session before anything is submitted, unless the caller overrides maxFeeMultiplierRaw. The SDK reads the value again when it opens, and it can differ by then.`,
        evidence: { ...data.feeMultiplier, specVersion: snapshot.specVersion },
        recommendations: [
          'Wait for the multiplier to fall instead of raising the ceiling: recovering a failed session costs more at this level.',
          'Track the trend with `flop-inspect network --fee-history 6`.',
        ],
      }));
    } else if (data.feeMultiplier && admission === 'unknown' && sdkCeiling !== null) {
      findings.push(finding({
        code: 'FEE_SDK_OPEN_CEILING_UNKNOWN', category: 'network', severity: 'warn', confidence: 'unknown', origin: 'unknown',
        title: 'Whether the default SDK policy would admit a session open is unknown',
        summary: `The finalized head fee multiplier could not be read, so it cannot be compared with the ${policy.sdkDefaultOpenCeiling}x default ceiling. Older samples do not stand in for it.`,
        evidence: data.feeMultiplier,
        recommendations: ['Retry the read before relying on the default client policy.'],
      }));
    }
    if (fee.median !== null) {
      const medianStr = formatMultiplier(fee.median, 2);
      const minStr = formatMultiplier(fee.min, 2);
      const maxStr = formatMultiplier(fee.max, 2);
      if (fee.median > FEE_HIGH) {
        findings.push(finding({
          code: 'FEE_CONGESTION_HIGH',
          category: 'network',
          // Congestion raises fees; it does not by itself stop a transaction. Affordability is judged from
          // call-specific fee quotes, which already include the multiplier.
          severity: 'warn',
          confidence: 'confirmed',
          origin: 'upstream',
          title: 'High chain fee congestion',
          summary: `Median nextFeeMultiplier is ${medianStr}x normal (range ${minStr}x-${maxStr}x over ${fee.samples.length} finalized samples). Variable transaction fees are elevated. This is not a block on its own: compare the call-specific fee quote with your allowance. Miner escrow requirements are published separately.`,
          evidence: data.feeMultiplier,
          recommendations: [
            'Check current call-specific fees and your fee allowance before opening or recovering a channel.',
            'Run `flop-inspect offers --budget <flop>` to compare published escrow requirements with your budget.',
          ],
        }));
      } else if (fee.median > FEE_ELEVATED) {
        findings.push(finding({
          code: 'FEE_LEVEL_ELEVATED', origin: 'upstream',
          category: 'network',
          severity: 'warn',
          confidence: 'confirmed',
          title: 'Chain fees are moderately elevated',
          summary: `Median nextFeeMultiplier is ${medianStr}x normal (range ${minStr}x-${maxStr}x).`,
          evidence: data.feeMultiplier,
          recommendations: [
            'Keep a separate fee allowance and check the current signed offer minimum.',
          ],
        }));
      } else {
        findings.push(finding({
          code: 'FEE_LEVEL_NORMAL',
          category: 'network',
          severity: 'ok',
          confidence: 'confirmed',
          title: 'Chain fee multiplier is normal',
          summary: `Median nextFeeMultiplier is ${medianStr}x normal (range ${minStr}x-${maxStr}x).`,
          evidence: data.feeMultiplier,
        }));
      }
    } else if (provider.sourceMode === 'live') {
      errors.push({ source: 'feeMultiplier', fatal: false, message: 'No fixed-width finalized fee multiplier was readable.' });
    }
  } catch (error) {
    errors.push({ source: 'feeMultiplier', fatal: false, message: sanitizeText(error?.message, 160) });
  }

  if (feeHistoryHours !== null) {
    try {
      const history = await provider.getFeeHistory(feeHistoryHours);
      const summary = history ? summarizeFeeHistory(history) : null;
      if (summary) {
        data.feeHistory = summary;
        findings.push(finding({
          code: 'FEE_HISTORY_SAMPLED', category: 'network', severity: 'info', confidence: 'confirmed', origin: null,
          title: `Fee multiplier over the last ${feeHistoryHours} h`,
          summary: `${summary.readable} of ${summary.requested} evenly spaced finalized samples were readable${summary.from ? ` (${summary.from} to ${summary.to})` : ''}. The multiplier ranged ${summary.min}x-${summary.max}x, median ${summary.median}x; ${summary.aboveHigh} sample(s) were above 2x. ${summary.lastNormal ? `Last sample at a normal level (at most 1.15x): block ${summary.lastNormal.block}${summary.lastNormal.at ? ` at ${summary.lastNormal.at}` : ''}.` : 'No sample in the window was at a normal level.'}`,
          evidence: { readable: summary.readable, requested: summary.requested, min: summary.min, median: summary.median,
            max: summary.max, aboveHigh: summary.aboveHigh, lastNormal: summary.lastNormal },
        }));
      } else {
        errors.push({ source: 'feeHistory', fatal: false, message: 'No historical fee multiplier was readable (the RPC may not serve older state).' });
      }
    } catch {
      errors.push({ source: 'feeHistory', fatal: false, message: 'The fee multiplier history could not be read.' });
    }
  }

  if (!light) {
    try {
      const [fee, deep] = await Promise.all([
        provider.getFeeQuote('transfer'), provider.getDeepSnapshot().catch(() => null),
      ]);
      data.chain.basePerTurn = deep?.basePerTurn?.toString() ?? data.chain.basePerTurn;
      data.feeQuote = fee === null ? null : { call: 'balances.transferKeepAlive', raw: fee.toString(),
        flop: formatFlop(fee, 18), block: snapshot.finalizedNumber.toString(), illustrative: true };
      if (fee === null && provider.sourceMode === 'live') {
        errors.push({ source: 'feeQuote', fatal: false, message: 'The finalized runtime cannot quote this sample call.' });
      }
    } catch {
      errors.push({ source: 'feeQuote', fatal: false, message: 'The finalized runtime fee quote was unavailable.' });
    }
  }

  // Voucher campaign status. RetainedMint.Cutoff is only the first block that observed the campaign
  // active and is never cleared, so it cannot show expiry or closure.
  let campaign = null;
  let campaignConfidence = 'confirmed';
  if (!light) {
    try {
      campaign = await provider.getCampaignState();
    } catch {
      campaign = null;
    }
  }
  if (!campaign || campaign.status === 'unavailable') {
    if (snapshot.campaignStatus) {
      campaign = { status: snapshot.campaignStatus, basis: 'variant_byte', activatedAtMs: null, expiresAtMs: null,
        instruments: [], closeReason: null };
      campaignConfidence = 'likely';
    } else {
      campaign = null;
      if (provider.sourceMode === 'live') {
        errors.push({ source: 'voucherCampaign', fatal: false, message: 'Campaign.Campaign could not be read.' });
      }
    }
  }
  if (campaign) {
    const expired = campaign.status === 'active' && campaign.expiresAtMs !== null && snapshot.timestampMs !== null &&
      BigInt(snapshot.timestampMs) >= BigInt(campaign.expiresAtMs);
    const status = expired ? 'expired' : campaign.status;
    data.voucherCampaign = {
      status, basis: campaign.basis, activatedAtMs: campaign.activatedAtMs ?? null, expiresAtMs: campaign.expiresAtMs ?? null,
      closeReason: campaign.closeReason ?? null, instruments: campaign.instruments ?? [],
      firstActiveBlock: snapshot.voucherCutoffBlock?.toString() ?? null,
    };
    const until = campaign.expiresAtMs ? ` until ${new Date(Number(campaign.expiresAtMs)).toISOString()}` : '';
    const pin = profile.voucherAssets?.agent;
    if (pin && campaign.instruments?.length && !campaign.instruments.includes(pin)) {
      findings.push(finding({
        code: 'VOUCHER_ASSET_PIN_MISMATCH', category: 'network', severity: 'warn', confidence: 'confirmed',
        origin: 'compatibility', title: 'Pinned agent voucher asset is not a campaign instrument',
        summary: 'The finalized campaign deployment lists different instruments. Voucher balances may use the wrong asset.',
        evidence: { pinnedAgentAsset: pin, instruments: campaign.instruments },
      }));
    }
    const spec = {
      active: ['VOUCHER_CAMPAIGN_ACTIVE', 'ok', 'On-chain voucher campaign is active',
        `Campaign.Campaign reports Active${until}. The runtime enforces eligibility for each settlement.`],
      expired: ['VOUCHER_CAMPAIGN_EXPIRED', 'warn', 'On-chain voucher campaign has expired',
        `Campaign.Campaign is Active, but the finalized timestamp is past expiresAt${until.replace(' until', '')}. The runtime does not mint for an expired campaign.`],
      closed: ['VOUCHER_CAMPAIGN_CLOSED', 'warn', 'On-chain voucher campaign is closed',
        `Campaign.Campaign reports Closed${campaign.closeReason ? ` (${sanitizeText(campaign.closeReason, 80)})` : ''}. New settlements earn no vouchers.`],
      never_enabled: ['VOUCHER_CAMPAIGN_INACTIVE', 'warn', 'On-chain voucher campaign is not enabled',
        'Campaign.Campaign has never been enabled on this network.'],
    }[status];
    if (spec) {
      findings.push(finding({
        code: spec[0], category: 'network', severity: spec[1], confidence: campaignConfidence,
        origin: spec[1] === 'ok' ? null : 'upstream', title: spec[2],
        summary: campaignConfidence === 'likely' ? `${spec[3]} Light mode decoded the variant only.` : spec[3],
        evidence: data.voucherCampaign,
      }));
    }
  }

  return finish(snapshot);
}

export async function checkServices({ provider, profile, indexers = profile.defaultIndexers }) {
  const findings = [];
  const errors = [];
  const data = {};
  const indexerChecks = Promise.all(indexers.map(async origin => {
    try {
      const res = await provider.fetchJson(new URL('/api/session-offers?limit=1', origin).href);
      const declaredGenesis = res.data?.network?.genesisHash;
      const genesisMatches = typeof declaredGenesis === 'string'
        ? declaredGenesis.toLowerCase() === profile.genesisHash : null;
      return { origin, httpStatus: res.status, healthy: res.ok && Array.isArray(res.data?.data),
        genesisMatches, evidenceBasis: 'indexer_response' };
    } catch {
      return { origin, httpStatus: null, healthy: false, genesisMatches: null, evidenceBasis: 'indexer_response' };
    }
  }));
  // Gateway health (advisory: direct wallet sessions do not require gateway)
  if (profile.gateway) {
    try {
      const res = await provider.fetchJson(`${profile.gateway}/health`);
      const body = res.data && typeof res.data === 'object' ? res.data : {};
      const observedGen = body.network?.observed_genesis_hash?.toLowerCase?.() ?? null;
      const genesisOk = observedGen === null ? null : observedGen === profile.genesisHash;
      const healthy = res.ok && body.status === 'ok' && body.connected !== false && body.syncing !== true && genesisOk !== false;
      let models = [];
      {
        try {
          const cat = await provider.fetchJson(`${profile.gateway}/v1/models`, { maxBytes: CATALOG_MAX_BYTES });
          if (cat.ok && Array.isArray(cat.data?.data)) {
            models = cat.data.data
              .map(m => sanitizeText(m?.id, 80))
              .filter(Boolean)
              .sort();
          } else {
            errors.push({ source: 'gateway', fatal: false, origin: 'upstream',
              message: 'Public model catalog returned an invalid or unsuccessful response.' });
          }
        } catch (error) {
          errors.push({ source: 'gateway', fatal: false, origin: transportFailure(error).origin, message: error?.code === 'RESPONSE_TOO_LARGE'
            ? 'Public model catalog exceeded the response size limit.' : 'Public model catalog unavailable.' });
        }
      }
      data.gateway = {
        url: profile.gateway,
        httpStatus: res.status,
        status: sanitizeText(body.status, 40) || 'unknown',
        genesisMatches: genesisOk,
        publicModels: models,
      };
      if (!healthy) {
        findings.push(finding({
          code: 'GATEWAY_UNHEALTHY',
          category: 'network',
          severity: 'info',
          confidence: 'confirmed',
          title: 'Public gateway degraded or mismatched',
          summary: `Gateway ${profile.gateway}/health returned HTTP ${res.status} (genesisMatches=${genesisOk}). Direct wallet-paid computeChannel sessions bypass the gateway.`,
          evidence: data.gateway,
        }));
      } else {
        findings.push(finding({
          code: 'GATEWAY_REACHABLE',
          category: 'network',
          severity: 'ok',
          confidence: 'confirmed',
          title: 'Public gateway is reachable',
          summary: `Gateway ${profile.gateway} reports healthy (${models.length} public model(s) listed).`,
          evidence: data.gateway,
        }));
      }
    } catch (error) {
      errors.push({ source: 'gateway', fatal: false, message: sanitizeText(error?.message, 160) });
      findings.push(finding({
        code: 'GATEWAY_UNREACHABLE',
        category: 'network',
        severity: 'info',
        confidence: 'unknown',
        title: 'Public gateway unreachable',
        summary: `Could not reach ${profile.gateway}/health: ${sanitizeText(error?.message, 140)}. Direct wallet-paid sessions do not depend on the gateway.`,
        evidence: { url: profile.gateway },
      }));
    }
  }

  data.indexers = await indexerChecks;
  if (data.indexers.some(indexer => !indexer.healthy || indexer.genesisMatches === false)) {
    findings.push(finding({
      code: 'INDEXER_SERVICE_DEGRADED', category: 'network', severity: 'warn', confidence: 'confirmed',
      title: 'An offer indexer is unavailable, malformed or reports a different genesis',
      summary: 'Treat indexer listings as discovery hints and independently check offer signatures against the network pin.',
    }));
  }
  return { findings, data, errors };
}
