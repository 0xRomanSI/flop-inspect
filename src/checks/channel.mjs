// ComputeChannel forensics: open/settling/stuck channels, timeout eligibility, finalized settlement & voucher mint proof.

import { finding } from '../model.mjs';
import { extractTerminalProof } from '../chain.mjs';
import { formatFlop, sanitizeText } from '../format.mjs';

export async function checkChannel({
  provider,
  profile,
  channelId,
  address = null,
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
      category: 'channel',
      severity: 'fail',
      confidence: 'confirmed',
      title: 'Cannot inspect channel due to genesis mismatch',
      summary: `Node genesis ${snapshot.observedGenesisHash} differs from expected ${snapshot.expectedGenesisHash}.`,
      evidence: snapshot,
    }));
    return { findings, data, errors };
  }

  const ch = await provider.getChannelState(channelId);
  let explorerHint = null;
  if (profile.explorer) {
    try {
      const base = profile.explorer.replace(/\/$/, '');
      const res = await provider.fetchJson(`${base}/api/compute-channels/${encodeURIComponent(channelId)}`);
      if (res.ok && res.data && typeof res.data === 'object') {
        const raw = res.data.data ?? res.data;
        explorerHint = {
          status: sanitizeText(raw.status, 40) || null,
          openedBlock: Number.isSafeInteger(Number(raw.openedBlock)) ? Number(raw.openedBlock) : null,
          statusBlockNumber: Number.isSafeInteger(Number(raw.statusBlockNumber)) ? Number(raw.statusBlockNumber) : null,
          agent: sanitizeText(raw.agent, 64) || null,
          miner: sanitizeText(raw.miner, 64) || null,
        };
      }
    } catch (error) {
      errors.push({ source: 'explorer', fatal: false, message: sanitizeText(error?.message, 140) });
    }
  }

  data.channel = {
    channelId,
    finalizedBlock: snapshot.finalizedNumber.toString(),
    voucherCutoffBlock: snapshot.voucherCutoffBlock !== null ? snapshot.voucherCutoffBlock.toString() : null,
    onChainState: ch.state,
    agent: ch.agent ?? explorerHint?.agent ?? null,
    miner: ch.miner ?? explorerHint?.miner ?? null,
    escrowFlop: ch.escrow !== undefined ? formatFlop(ch.escrow, 6) : null,
    openedAt: ch.openedAt !== undefined ? ch.openedAt.toString() : null,
    maxDuration: ch.maxDuration !== undefined ? ch.maxDuration.toString() : null,
    challengeEnd: ch.challengeEnd !== undefined && ch.challengeEnd !== null ? ch.challengeEnd.toString() : null,
    pricePerGn: ch.pricePerGn !== undefined && ch.pricePerGn !== null ? ch.pricePerGn.toString() : null,
    explorerHint,
  };

  if (ch.state === 'Open') {
    const deadline = ch.openedAt + ch.maxDuration;
    data.channel.deadlineBlock = deadline.toString();
    if (snapshot.finalizedNumber > deadline) {
      const past = snapshot.finalizedNumber - deadline;
      findings.push(finding({
        code: 'CHANNEL_STUCK_TIMEOUT_ELIGIBLE',
        category: 'channel',
        severity: 'fail',
        confidence: 'confirmed',
        title: 'Channel is stuck Open past maxDuration and eligible for timeout refund',
        summary: `Channel holds ${formatFlop(ch.escrow, 4)} FLOP escrow and passed its deadline block ${deadline} (${past} blocks ago).`,
        evidence: data.channel,
        recommendations: [
          `Submit computeChannel.timeout(${channelId}) from the channel agent/miner to recover ${formatFlop(ch.escrow, 4)} FLOP escrow.`,
          'Note: a timed-out refund returns escrow (minus transaction fees) and mints 0 vouchers.',
        ],
      }));
    } else {
      const remaining = deadline - snapshot.finalizedNumber;
      findings.push(finding({
        code: 'CHANNEL_OPEN_ACTIVE',
        category: 'channel',
        severity: 'info',
        confidence: 'confirmed',
        title: 'Channel is currently Open within maxDuration',
        summary: `Channel locks ${formatFlop(ch.escrow, 4)} FLOP until deadline block ${deadline} (${remaining} blocks remaining).`,
        evidence: data.channel,
        recommendations: [
          `If the miner failed to deliver a turn, wait ${remaining} blocks until block ${deadline} before calling computeChannel.timeout.`,
        ],
      }));
    }
    return { findings, data, errors };
  }

  if (ch.state === 'Settling') {
    if (ch.challengeEnd !== null && snapshot.finalizedNumber > ch.challengeEnd) {
      findings.push(finding({
        code: 'CHANNEL_SETTLING_FINALIZE_ELIGIBLE',
        category: 'channel',
        severity: 'warn',
        confidence: 'confirmed',
        title: 'Unilateral settlement challenge window ended; ready to finalize',
        summary: `Channel passed challengeEnd block ${ch.challengeEnd} and can now be finalized on-chain.`,
        evidence: data.channel,
        recommendations: [`Call computeChannel.finalize(${channelId}) to complete settlement.`],
      }));
    } else {
      const remaining = ch.challengeEnd !== null ? ch.challengeEnd - snapshot.finalizedNumber : null;
      findings.push(finding({
        code: 'CHANNEL_SETTLING_CHALLENGE',
        category: 'channel',
        severity: 'info',
        confidence: 'confirmed',
        title: 'Channel is in unilateral settlement challenge period',
        summary: `Channel is Settling until block ${ch.challengeEnd}${remaining !== null ? ` (${remaining} blocks remaining)` : ''}.`,
        evidence: data.channel,
        recommendations: ['Wait for challengeEnd before calling computeChannel.finalize.'],
      }));
    }
    return { findings, data, errors };
  }

  // State is Absent on chain: inspect finalized block evidence if explorer gave a candidate terminal block
  let proof = null;
  if (explorerHint?.statusBlockNumber && BigInt(explorerHint.statusBlockNumber) <= snapshot.finalizedNumber) {
    try {
      const rows = await provider.getBlockEvidence(BigInt(explorerHint.statusBlockNumber));
      const voucherAsset = profile.voucherAssets?.agent ?? null;
      proof = extractTerminalProof(rows, channelId, address ?? explorerHint.agent, voucherAsset);
    } catch (error) {
      errors.push({ source: 'blockEvidence', fatal: false, message: sanitizeText(error?.message, 160) });
    }
  }

  if (proof) {
    data.terminalProof = {
      event: proof.eventName,
      block: proof.block.toString(),
      txHash: proof.tx,
      paid: proof.paid,
      refundedFlop: formatFlop(proof.refunded, 6),
      agentVoucherMintFlop: formatFlop(proof.mint, 6),
    };
    if (proof.paid) {
      findings.push(finding({
        code: 'CHANNEL_SETTLED_CONFIRMED',
        category: 'channel',
        severity: 'ok',
        confidence: 'confirmed',
        title: 'Channel settled on finalized chain',
        summary: `Finalized ${proof.eventName} confirmed at block ${proof.block} (tx ${proof.tx}).`,
        evidence: data.terminalProof,
      }));
      if (proof.mint > 0n) {
        findings.push(finding({
          code: 'VOUCHER_MINT_CONFIRMED',
          category: 'channel',
          severity: 'ok',
          confidence: 'confirmed',
          title: 'Agent voucher mint confirmed in settlement extrinsic',
          summary: `Issued ${formatFlop(proof.mint, 4)} agent voucher units in block ${proof.block}.`,
          evidence: data.terminalProof,
        }));
      } else if (snapshot.voucherCutoffBlock !== null && proof.block < snapshot.voucherCutoffBlock) {
        findings.push(finding({
          code: 'VOUCHER_PRE_CUTOFF',
          category: 'channel',
          severity: 'warn',
          confidence: 'confirmed',
          title: 'Settlement occurred before RetainedMint.Cutoff; 0 vouchers minted',
          summary: `Channel settled at block ${proof.block}, before voucher campaign cutoff block ${snapshot.voucherCutoffBlock}.`,
          evidence: { settledBlock: proof.block.toString(), cutoffBlock: snapshot.voucherCutoffBlock.toString() },
        }));
      } else {
        findings.push(finding({
          code: 'VOUCHER_MINT_NOT_OBSERVED_IN_TX',
          category: 'channel',
          severity: 'warn',
          confidence: 'likely',
          title: 'No matching assets.Issued voucher event observed in settlement extrinsic',
          summary: `Settlement succeeded at block ${proof.block}, but 0 matching agent voucher mint events were found in that extrinsic.`,
          evidence: data.terminalProof,
          recommendations: ['Inspect the wallet with `flop-doctor wallet <address>` to verify retainedMint.pending and asset balance.'],
        }));
      }
    } else {
      findings.push(finding({
        code: 'CHANNEL_REFUNDED_CONFIRMED',
        category: 'channel',
        severity: 'warn',
        confidence: 'confirmed',
        title: 'Channel closed via timeout refund (0 vouchers)',
        summary: `Finalized TimedOutRefunded confirmed at block ${proof.block}, refunding ${formatFlop(proof.refunded, 4)} FLOP. Timed-out channels do not mint vouchers.`,
        evidence: data.terminalProof,
      }));
    }
  } else {
    findings.push(finding({
      code: 'CHANNEL_ABSENT_UNVERIFIED',
      category: 'channel',
      severity: 'warn',
      confidence: 'unknown',
      title: 'Channel is absent from active chain state and terminal block was not verified',
      summary: 'Active storage has no entry for this channel ID (either already settled/refunded or never opened), and no finalized terminal block event could be retrieved.',
      evidence: data.channel,
      recommendations: [
        'Check your local transaction hash / explorer statusBlockNumber to verify whether the channel settled, refunded, or never opened.',
      ],
    }));
  }

  return { findings, data, errors };
}
