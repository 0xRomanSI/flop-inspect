// Network health, finality lag, fee congestion, voucher cutoff, and gateway diagnostics.

import { finding } from '../model.mjs';
import { formatFlop, formatMultiplier, PLANCK, sanitizeText } from '../format.mjs';

const FEE_ELEVATED = (PLANCK * 115n) / 100n; // 1.15x
const FEE_HIGH = PLANCK * 2n; // 2.00x

export async function checkNetwork({ provider, profile, now = Date.now(), light = false, includeServices = true, indexers = profile.defaultIndexers, peers = [] }) {
  const findings = [];
  const errors = [];
  const data = {};

  const peerReads = Promise.all(peers.map(async url => {
    try {
      return { url, ...await provider.compareRpc(url) };
    } catch {
      return { url, status: 'unavailable', authenticatedFinality: false };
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
    const origin = error?.code === 'UNSAFE_URL' ? 'configuration' : 'upstream';
    errors.push({ source: 'rpc', origin, fatal: true, message: sanitizeText(error?.message, 200) });
    findings.push(finding({
      code: 'RPC_UNAVAILABLE',
      origin,
      category: 'network',
      severity: 'fail',
      confidence: 'confirmed',
      title: 'RPC endpoint unreachable',
      summary: `Could not connect or read finalized state from ${profile.rpcWss}: ${sanitizeText(error?.message, 160)}`,
      evidence: { rpc: profile.rpcWss },
      recommendations: [
        'Retry with --timeout 30000 or verify network connectivity to the pinned WSS RPC.',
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
      code: 'RPC_FINALIZED_EVIDENCE_PARTIAL', category: 'network', severity: 'warn', confidence: 'unknown',
      title: 'Some public chain observations are incomplete or inconsistent',
      summary: 'Check the best height, finalized runtime and finalized timestamp in the chain report.',
    }));
  }
  if (lag > 32n) {
    findings.push(finding({
      code: 'FINALITY_LAG_HIGH',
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
      code: 'FINALITY_LAG_ELEVATED',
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
        code: 'HEAD_TIMESTAMP_STALE',
        category: 'network',
        severity: 'fail',
        confidence: 'confirmed',
        title: 'Finalized block timestamp is stale',
        summary: `Finalized block timestamp is ${Math.round(ageMs / 1000)}s behind wall clock.`,
        evidence: { ageSeconds: Math.round(ageMs / 1000) },
        recommendations: ['Wait for fresh block finalization before opening time-bounded offers.'],
      }));
    } else if (ageMs > 40_000) {
      findings.push(finding({
        code: 'HEAD_TIMESTAMP_LAGGING',
        category: 'network',
        severity: 'warn',
        confidence: 'confirmed',
        title: 'Finalized block timestamp is slightly behind',
        summary: `Finalized block timestamp lags wall clock by ${Math.round(ageMs / 1000)}s.`,
        evidence: { ageSeconds: Math.round(ageMs / 1000) },
      }));
    }
  }

  // Fee multiplier congestion check
  try {
    const fee = await provider.getFeeMultiplier(snapshot.finalizedNumber);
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
      };
      if (fee.median > FEE_HIGH) {
        findings.push(finding({
          code: 'FEE_CONGESTION_HIGH',
          category: 'network',
          severity: 'fail',
          confidence: 'confirmed',
          title: 'High chain fee congestion',
          summary: `Median nextFeeMultiplier is ${medianStr}x normal (range ${minStr}x-${maxStr}x over ${fee.samples.length} finalized samples). Variable transaction fees are elevated. Miner escrow requirements are published separately.`,
          evidence: data.feeMultiplier,
          recommendations: [
            'Check current call-specific fees and your fee allowance before opening or recovering a channel.',
            'Run `flop-inspect offers --budget <flop>` to compare published escrow requirements with your budget.',
          ],
        }));
      } else if (fee.median > FEE_ELEVATED) {
        findings.push(finding({
          code: 'FEE_LEVEL_ELEVATED',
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

  // Voucher campaign status
  if (snapshot.voucherCutoffBlock !== null) {
    const active = snapshot.finalizedNumber >= snapshot.voucherCutoffBlock;
    data.voucherCampaign = {
      active,
      cutoffBlock: snapshot.voucherCutoffBlock.toString(),
    };
    findings.push(finding({
      code: active ? 'VOUCHER_CAMPAIGN_ACTIVE' : 'VOUCHER_CAMPAIGN_INACTIVE',
      category: 'network',
      severity: active ? 'ok' : 'warn',
      confidence: 'confirmed',
      title: active ? 'On-chain voucher campaign is active' : 'On-chain voucher campaign not yet active',
      summary: active
        ? `Finalized block ${snapshot.finalizedNumber} is past RetainedMint.Cutoff (${snapshot.voucherCutoffBlock}). Eligible settlements can earn Testnet vouchers.`
        : `Finalized block ${snapshot.finalizedNumber} has not reached RetainedMint.Cutoff (${snapshot.voucherCutoffBlock}).`,
      evidence: data.voucherCampaign,
    }));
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
          const cat = await provider.fetchJson(`${profile.gateway}/v1/models`);
          if (cat.ok && Array.isArray(cat.data?.data)) {
            models = cat.data.data
              .map(m => sanitizeText(m?.id, 80))
              .filter(Boolean)
              .sort();
          } else {
            errors.push({ source: 'gateway', fatal: false, message: 'Public model catalog returned an invalid or unsuccessful response.' });
          }
        } catch {
          errors.push({ source: 'gateway', fatal: false, message: 'Public model catalog unavailable.' });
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
