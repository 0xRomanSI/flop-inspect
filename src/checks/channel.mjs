// ComputeChannel forensics: open/settling/stuck channels, timeout eligibility, finalized settlement & voucher mint proof.

import { finding } from '../model.mjs';
import { extractTerminalProof } from '../chain.mjs';
import { formatFlop, sanitizeText } from '../format.mjs';

export async function checkChannel({
  provider,
  profile,
  channelId,
  address = null,
  atBlock = null,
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

  let ch;
  try {
    ch = await provider.getChannelState(channelId);
  } catch {
    errors.push({ source: 'rpc', fatal: true, message: 'Finalized ComputeChannel storage could not be read.' });
    return { findings, data, errors };
  }
  let explorerHint = null;
  if (profile.explorer && atBlock === null && ch.state === 'Absent') {
    try {
      const base = profile.explorer.replace(/\/$/, '');
      const res = await provider.fetchJson(`${base}/api/compute-channels/${encodeURIComponent(channelId)}`);
      if (res.ok && res.data && typeof res.data === 'object') {
        const raw = res.data.data ?? res.data;
        explorerHint = {
          status: sanitizeText(raw.status, 40) || null,
          openedBlock: Number.isSafeInteger(Number(raw.openedBlock)) ? Number(raw.openedBlock) : null,
          statusBlockNumber: raw.statusBlockNumber != null && Number.isSafeInteger(Number(raw.statusBlockNumber))
            && Number(raw.statusBlockNumber) >= 0 ? Number(raw.statusBlockNumber) : null,
          agent: sanitizeText(raw.agent, 64) || null,
          miner: sanitizeText(raw.miner, 64) || null,
        };
      } else if (res.status !== 404) {
        errors.push({ source: 'explorer', fatal: false, message: `Channel hint unavailable (HTTP ${res.status}).` });
      }
    } catch {
      errors.push({ source: 'explorer', fatal: false, message: 'Channel hint endpoint unavailable.' });
    }
  }

  data.channel = {
    channelId,
    finalizedBlock: snapshot.finalizedNumber.toString(),
    voucherCutoffBlock: snapshot.voucherCutoffBlock !== null ? snapshot.voucherCutoffBlock.toString() : null,
    onChainState: ch.state,
    evidenceBasis: provider.sourceMode === 'live' ? 'rpc_observation' : 'fixture',
    authenticatedFinality: false,
    agent: ch.agent ?? null,
    miner: ch.miner ?? null,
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
      await addQuote('timeout');
      findings.push(finding({
        code: 'CHANNEL_STUCK_TIMEOUT_ELIGIBLE',
        category: 'channel',
        severity: 'fail',
        confidence: 'confirmed',
        title: 'Channel is stuck Open past maxDuration and eligible for timeout refund',
        summary: `Channel holds ${formatFlop(ch.escrow, 4)} FLOP escrow and passed its deadline block ${deadline} (${past} blocks ago).`,
        evidence: data.channel,
        recommendations: [
          'Verify the fee allowance and review the official operator recovery procedure for computeChannel.timeout.',
          'A timeout refund returns escrow. The recovery transaction has a separate fee.',
        ],
      }));
    } else {
      const remaining = deadline + 1n - snapshot.finalizedNumber;
      findings.push(finding({
        code: 'CHANNEL_OPEN_ACTIVE',
        category: 'channel',
        severity: 'info',
        confidence: 'confirmed',
        title: 'Channel is currently Open within maxDuration',
        summary: `Channel locks ${formatFlop(ch.escrow, 4)} FLOP through deadline block ${deadline}.`,
        evidence: data.channel,
        recommendations: [
          `If the miner failed to deliver a turn, recheck at finalized block ${deadline + 1n} or later (${remaining} blocks from this snapshot).`,
        ],
      }));
    }
    if (atBlock === null) return { findings, data, errors };
  }

  if (ch.state === 'Settling') {
    if (ch.challengeEnd !== null && snapshot.finalizedNumber > ch.challengeEnd) {
      await addQuote('finalize');
      findings.push(finding({
        code: 'CHANNEL_SETTLING_FINALIZE_ELIGIBLE',
        category: 'channel',
        severity: 'warn',
        confidence: 'confirmed',
        title: 'Unilateral settlement challenge window ended; ready to finalize',
        summary: `Channel passed challengeEnd block ${ch.challengeEnd} and can now be finalized on-chain.`,
        evidence: data.channel,
        recommendations: ['Verify the current fee and review the official computeChannel.finalize recovery procedure.'],
      }));
    } else {
      const remaining = ch.challengeEnd !== null ? ch.challengeEnd + 1n - snapshot.finalizedNumber : null;
      findings.push(finding({
        code: 'CHANNEL_SETTLING_CHALLENGE',
        category: 'channel',
        severity: 'info',
        confidence: 'confirmed',
        title: 'Channel is in unilateral settlement challenge period',
        summary: `Channel is Settling until block ${ch.challengeEnd}${remaining !== null ? ` (${remaining} blocks remaining)` : ''}.`,
        evidence: data.channel,
        recommendations: ['Recheck finalized state after the challenge window.'],
      }));
    }
    if (atBlock === null) return { findings, data, errors };
  }

  // A user-supplied block takes precedence over an explorer hint.
  let proof = null;
  const height = atBlock ?? (explorerHint?.statusBlockNumber == null ? null : BigInt(explorerHint.statusBlockNumber));
  if (height !== null && height > snapshot.finalizedNumber) {
    errors.push({ source: 'blockEvidence', fatal: atBlock !== null, message: 'The requested block is beyond the finalized head.' });
  } else if (height !== null) {
    try {
      const rows = await provider.getBlockEvidence(height);
      proof = extractTerminalProof(rows, channelId, address, profile.voucherAssets?.agent ?? null);
    } catch {
      errors.push({ source: 'blockEvidence', fatal: atBlock !== null,
        message: 'Finalized block evidence unavailable. The RPC may require archived state.' });
    }
  }

  if (proof) {
    if (['Open', 'Settling'].includes(ch.state)) {
      findings.push(finding({
        code: 'CHANNEL_TERMINAL_STATE_CONTRADICTION', category: 'channel', severity: 'fail', confidence: 'confirmed',
        title: 'Terminal event contradicts finalized channel storage',
        summary: 'The requested block contains a matching terminal event, while finalized storage still reports an active channel. Cross-check an independent archive RPC.',
      }));
    }
    data.terminalProof = {
      event: proof.eventName,
      evidenceBasis: provider.sourceMode === 'live' ? 'rpc_observation' : 'fixture',
      authenticatedFinality: false,
      stateInclusionVerified: false,
      receiptSignatureVerified: false,
      voucherAttribution: proof.voucherAttribution,
      block: proof.block.toString(),
      txHash: proof.tx,
      paid: proof.paid,
      refundedFlop: formatFlop(proof.refunded, 6),
      agentVoucherMintFlop: proof.mint === null ? null : formatFlop(proof.mint, 18),
      agentVoucherRecipient: proof.voucherRecipient,
      minerPaidFlop: proof.minerPaid === null ? null : formatFlop(proof.minerPaid, 18),
      burnedFlop: proof.burned === null ? null : formatFlop(proof.burned, 18),
      aggregateGn: proof.aggregateGn?.toString() ?? null,
      cooperative: proof.cooperative,
    };
    if (proof.paid) {
      findings.push(finding({
        code: 'CHANNEL_SETTLED_CONFIRMED',
        category: 'channel',
        severity: 'ok',
        confidence: 'confirmed',
        title: 'RPC evidence records a finalized settlement',
        summary: `Finalized ${proof.eventName} confirmed at block ${proof.block} (tx ${proof.tx}).`,
        evidence: data.terminalProof,
      }));
      if (proof.mint > 0n) {
        findings.push(finding({
          code: 'VOUCHER_MINT_CONFIRMED',
          category: 'channel',
          severity: 'ok',
          confidence: 'confirmed',
          title: 'Settlement extrinsic records issuance to the supplied recipient',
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
      } else if (profile.voucherAssets?.agent) {
        findings.push(finding({
          code: 'VOUCHER_MINT_NOT_OBSERVED_IN_TX',
          category: 'channel',
          severity: 'warn',
          confidence: 'likely',
          title: 'Voucher attribution remains unresolved',
          summary: `Settlement succeeded at block ${proof.block}, and attribution for an agent voucher issuance could not be established.`,
          evidence: data.terminalProof,
          recommendations: ['Inspect the wallet with `flop-inspect wallet <address>` to verify retainedMint.pending and asset balance.'],
        }));
      }
    } else {
      findings.push(finding({
        code: 'CHANNEL_REFUNDED_CONFIRMED',
        category: 'channel',
        severity: 'warn',
        confidence: 'confirmed',
        title: 'Channel closed via timeout refund (0 vouchers)',
        summary: `Finalized TimedOutRefunded confirmed at block ${proof.block}, refunding ${formatFlop(proof.refunded, 4)} FLOP. The RPC records a refund of escrow. Recovery fees are separate.`,
        evidence: data.terminalProof,
      }));
    }
  } else if (ch.state === 'Absent') {
    findings.push(finding({
      code: 'CHANNEL_ABSENT_UNVERIFIED',
      category: 'channel',
      severity: 'warn',
      confidence: 'unknown',
      title: 'Channel is absent from active chain state and terminal block was not verified',
      summary: 'Active storage has no entry for this channel ID (either already settled/refunded or never opened), and no finalized terminal block event could be retrieved.',
      evidence: data.channel,
      recommendations: [
        'Pass the known finalized event block via --at-block <height> and use an archive RPC if the block state is pruned.',
      ],
    }));
  } else if (atBlock !== null && !errors.some(error => error.source === 'blockEvidence')) {
    findings.push(finding({
      code: 'CHANNEL_TERMINAL_EVENT_NOT_FOUND', category: 'channel', severity: 'warn', confidence: 'confirmed',
      title: 'Requested block did not contain a matching terminal event',
      summary: 'Check the channel ID and the finalized status block given by the source of your hint.',
    }));
  }

  async function addQuote(kind) {
    try {
      const raw = await provider.getFeeQuote(kind, channelId);
      data.channel.recoveryFeeQuote = raw === null ? null : { call: `computeChannel.${kind}`,
        raw: raw.toString(), flop: formatFlop(raw, 18), illustrative: true };
    } catch {
      errors.push({ source: 'feeQuote', fatal: false, message: 'Recovery call fee quote unavailable.' });
    }
  }

  return { findings, data, errors };
}
