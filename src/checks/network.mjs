// Network health, finality lag, fee congestion, voucher cutoff, and gateway diagnostics.

import { finding } from '../model.mjs';
import { formatMultiplier, PLANCK, sanitizeText } from '../format.mjs';

const FEE_ELEVATED = (PLANCK * 115n) / 100n; // 1.15x
const FEE_HIGH = PLANCK * 2n; // 2.00x

export async function checkNetwork({ provider, profile, now = Date.now() }) {
  const findings = [];
  const errors = [];
  const data = {};

  let snapshot;
  try {
    snapshot = await provider.getSnapshot();
  } catch (error) {
    errors.push({ source: 'rpc', fatal: true, message: sanitizeText(error?.message, 200) });
    findings.push(finding({
      code: 'RPC_UNAVAILABLE',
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
    return { findings, data, errors, snapshot: null };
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
    return { findings, data: { snapshot }, errors, snapshot };
  }

  data.chain = {
    chainName: snapshot.chainName,
    genesisHash: snapshot.genesisHash,
    finalizedNumber: snapshot.finalizedNumber.toString(),
    bestNumber: snapshot.bestNumber.toString(),
    finalityLagBlocks: Number(snapshot.bestNumber - snapshot.finalizedNumber),
    timestampMs: snapshot.timestampMs,
    specName: snapshot.specName,
    specVersion: snapshot.specVersion,
    transactionVersion: snapshot.transactionVersion,
    voucherCutoffBlock: snapshot.voucherCutoffBlock !== null ? snapshot.voucherCutoffBlock.toString() : null,
    basePerTurn: snapshot.basePerTurn.toString(),
  };

  findings.push(finding({
    code: 'GENESIS_VERIFIED',
    category: 'network',
    severity: 'ok',
    confidence: 'confirmed',
    title: 'Pinned genesis and finalized head verified',
    summary: `Chain ${snapshot.chainName} finalized at block ${snapshot.finalizedNumber} (runtime ${snapshot.specName}/${snapshot.specVersion}).`,
    evidence: { genesisHash: snapshot.genesisHash, finalizedNumber: snapshot.finalizedNumber.toString() },
  }));

  const lag = snapshot.bestNumber - snapshot.finalizedNumber;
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
          summary: `Median nextFeeMultiplier is ${medianStr}x normal (range ${minStr}x-${maxStr}x over ${fee.samples.length} finalized samples). Miners frequently reject /session/open with 503/402 unless escrow covers ~minEscrow * multiplier.`,
          evidence: data.feeMultiplier,
          recommendations: [
            'Wait for median fee multiplier to cool down (< 1.5x) or raise your per-session escrow cap to cover fee-scaled miner minimums.',
            'Run `flop-doctor offers --budget <flop>` to check which offers remain affordable at the current multiplier.',
          ],
        }));
      } else if (fee.median > FEE_ELEVATED) {
        findings.push(finding({
          code: 'FEE_LEVEL_ELEVATED',
          category: 'network',
          severity: 'warn',
          confidence: 'confirmed',
          title: 'Chain fees are moderately elevated',
          summary: `Median nextFeeMultiplier is ${medianStr}x normal (range ${minStr}x-${maxStr}x). Some miners scale required escrow proportionally.`,
          evidence: data.feeMultiplier,
          recommendations: [
            'Size channel escrow to at least minEscrow * current fee multiplier to reduce /session/open refusals.',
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
    }
  } catch (error) {
    errors.push({ source: 'feeMultiplier', fatal: false, message: sanitizeText(error?.message, 160) });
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
        ? `Finalized block ${snapshot.finalizedNumber} is past RetainedMint.Cutoff (${snapshot.voucherCutoffBlock}). Cooperatively settled compute spend earns vouchers.`
        : `Finalized block ${snapshot.finalizedNumber} has not reached RetainedMint.Cutoff (${snapshot.voucherCutoffBlock}).`,
      evidence: data.voucherCampaign,
    }));
  }

  // Gateway health (advisory: direct wallet sessions do not require gateway)
  if (profile.gateway) {
    try {
      const res = await provider.fetchJson(`${profile.gateway}/health`);
      const body = res.data && typeof res.data === 'object' ? res.data : {};
      const observedGen = body.network?.observed_genesis_hash?.toLowerCase?.() ?? null;
      const genesisOk = observedGen === null || !snapshot.genesisHash || observedGen === snapshot.genesisHash;
      let models = [];
      if (res.ok && genesisOk) {
        try {
          const cat = await provider.fetchJson(`${profile.gateway}/v1/models`);
          if (cat.ok && Array.isArray(cat.data?.data)) {
            models = cat.data.data
              .map(m => sanitizeText(m?.id, 80))
              .filter(Boolean)
              .sort();
          }
        } catch {
          // gateway models catalog failure is non-fatal
        }
      }
      data.gateway = {
        url: profile.gateway,
        httpStatus: res.status,
        status: sanitizeText(body.status, 40) || 'unknown',
        genesisMatches: genesisOk,
        publicModels: models,
      };
      if (!res.ok || !genesisOk) {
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

  return { findings, data, errors, snapshot };
}
