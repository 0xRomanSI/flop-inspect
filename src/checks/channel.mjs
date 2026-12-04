// ComputeChannel forensics: every channel state, recovery eligibility, closing-block search and
// finalized outcome and voucher evidence.

import { finding, transportFailure } from '../model.mjs';
import { extractTerminalProof } from '../chain.mjs';
import { formatFlop, sanitizeText } from '../format.mjs';

const ACTIVE_STATES = ['Open', 'Settling', 'PendingAck'];

// Closing events mapped to findings. Severity reflects whether the agent's work was paid.
const OUTCOMES = {
  settled: ['CHANNEL_SETTLED_CONFIRMED', 'ok', 'RPC evidence records a finalized settlement'],
  forward_settled: ['CHANNEL_FORWARD_SETTLED_CONFIRMED', 'ok', 'RPC evidence records a finalized forward settlement'],
  timeout_refund: ['CHANNEL_REFUNDED_CONFIRMED', 'warn', 'Channel closed via timeout refund (0 vouchers)'],
  force_open_expired: ['CHANNEL_FORCE_OPEN_EXPIRED_CONFIRMED', 'warn',
    'Channel closed because the miner did not acknowledge a force-open (0 vouchers)'],
  degraded_refund: ['CHANNEL_DEGRADED_REFUND_CONFIRMED', 'warn', 'Channel closed via degraded-service refund (0 vouchers)'],
  toploc_inconclusive_refund: ['CHANNEL_TOPLOC_REFUND_CONFIRMED', 'warn',
    'Channel closed via TOPLOC escalation timeout refund (0 vouchers)'],
  // Runtime 1014047 closing paths. Each is confirmed only from its event in the block that closed the record.
  audit_data_forfeited: ['CHANNEL_AUDIT_FORFEIT_CONFIRMED', 'warn',
    'Channel closed because no audit blob was published: the agent was refunded and the miner forfeited'],
  transcript_voided: ['CHANNEL_TRANSCRIPT_VOIDED_CONFIRMED', 'warn',
    'Channel closed by an unrecoverable-transcript void at the last co-signed receipt'],
  fraud_upheld: ['CHANNEL_FRAUD_UPHELD_CONFIRMED', 'warn', 'Channel closed by an upheld fraud dispute: the miner was slashed'],
  toploc_fraud_upheld: ['CHANNEL_TOPLOC_FRAUD_UPHELD_CONFIRMED', 'warn',
    'Channel closed by an upheld TOPLOC mismatch: the miner was slashed'],
};

const text = value => value === undefined || value === null ? null : value.toString();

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
  const push = spec => findings.push(finding({ category: 'channel', ...spec }));

  let snapshot;
  try {
    snapshot = await provider.getSnapshot();
  } catch (error) {
    errors.push({ source: 'rpc', fatal: true, origin: transportFailure(error, { userSupplied: Boolean(provider.rpcOverridden) }).origin,
      message: sanitizeText(error?.message, 200) });
    return { findings, data, errors };
  }
  if (snapshot.genesisMismatch) {
    push({
      code: 'GENESIS_MISMATCH', severity: 'fail', confidence: 'confirmed',
      title: 'Cannot inspect channel due to genesis mismatch',
      summary: `Node genesis ${snapshot.observedGenesisHash} differs from expected ${snapshot.expectedGenesisHash}.`,
      evidence: snapshot,
    });
    return { findings, data, errors };
  }

  let ch;
  try {
    ch = await provider.getChannelState(channelId);
  } catch {
    errors.push({ source: 'rpc', fatal: true, message: 'Finalized ComputeChannel storage could not be read.' });
    return { findings, data, errors };
  }

  const finalized = snapshot.finalizedNumber;
  data.channel = {
    channelId,
    finalizedBlock: finalized.toString(),
    voucherCutoffBlock: text(snapshot.voucherCutoffBlock),
    onChainState: ch.state,
    evidenceBasis: provider.sourceMode === 'live' ? 'rpc_observation' : 'fixture',
    authenticatedFinality: false,
    agent: ch.agent ?? null,
    miner: ch.miner ?? null,
    // For a Closed record this is the opening escrow, which has been paid out or refunded.
    escrowFlop: ch.escrow !== undefined && ch.escrow !== null ? formatFlop(ch.escrow, 6) : null,
    openedAt: text(ch.openedAt),
    maxDuration: text(ch.maxDuration),
    challengeEnd: text(ch.challengeEnd),
    ackDeadline: text(ch.ackDeadline),
    pricePerGn: text(ch.pricePerGn),
    terminalBlockSearch: null,
    explorerHint: null,
  };

  if (ch.unrecognizedState) {
    push({
      code: 'CHANNEL_STATE_UNRECOGNIZED', severity: 'warn', confidence: 'confirmed', origin: 'compatibility',
      title: 'Channel state variant is not recognized by this version',
      summary: `Finalized storage reports state "${sanitizeText(ch.state, 40)}". The runtime may be newer than this tool supports.`,
      evidence: data.channel,
      recommendations: ['Check `flop-inspect runtime` and update FLOP Inspect if a newer release supports this runtime.'],
    });
  } else if (ch.state === 'Open') {
    const deadline = ch.openedAt + ch.maxDuration;
    data.channel.deadlineBlock = deadline.toString();
    if (finalized > deadline) {
      await addQuote('timeout');
      push({
        code: 'CHANNEL_STUCK_TIMEOUT_ELIGIBLE', severity: 'fail', confidence: 'confirmed',
        title: 'Channel is stuck Open past maxDuration and eligible for timeout refund',
        summary: `Channel holds ${formatFlop(ch.escrow, 4)} FLOP escrow and passed its deadline block ${deadline} (${finalized - deadline} blocks ago).`,
        evidence: data.channel,
        recommendations: [
          'Verify the fee allowance and review the official operator recovery procedure for computeChannel.timeout.',
          'A timeout refund returns escrow. The recovery transaction has a separate fee.',
        ],
      });
    } else {
      push({
        code: 'CHANNEL_OPEN_ACTIVE', severity: 'info', confidence: 'confirmed',
        title: 'Channel is currently Open within maxDuration',
        summary: `Channel locks ${formatFlop(ch.escrow, 4)} FLOP through deadline block ${deadline}.`,
        evidence: data.channel,
        recommendations: [
          `If the miner failed to deliver a turn, recheck at finalized block ${deadline + 1n} or later (${deadline + 1n - finalized} blocks from this snapshot).`,
        ],
      });
    }
  } else if (ch.state === 'Settling') {
    if (ch.challengeEnd !== null && finalized > ch.challengeEnd) {
      await addQuote('finalize');
      push({
        code: 'CHANNEL_SETTLING_FINALIZE_ELIGIBLE', severity: 'warn', confidence: 'confirmed',
        title: 'Unilateral settlement challenge window ended; ready to finalize',
        summary: `Channel passed challengeEnd block ${ch.challengeEnd} and can now be finalized on-chain.`,
        evidence: data.channel,
        recommendations: ['Verify the current fee and review the official computeChannel.finalize recovery procedure.'],
      });
    } else {
      const remaining = ch.challengeEnd !== null ? ch.challengeEnd + 1n - finalized : null;
      push({
        code: 'CHANNEL_SETTLING_CHALLENGE', severity: 'info', confidence: 'confirmed',
        title: 'Channel is in unilateral settlement challenge period',
        summary: `Channel is Settling until block ${ch.challengeEnd}${remaining !== null ? ` (${remaining} blocks remaining)` : ''}.`,
        evidence: data.channel,
        recommendations: ['Recheck finalized state after the challenge window.'],
      });
    }
  } else if (ch.state === 'PendingAck') {
    // Same rule as the official SDK recovery path (@flop-labs/sdk 0.15.0, compute-channel/direct-session):
    // expire_force_open only once the finalized block is past ackDeadline. The yellowpaper rejects the
    // call "still within ack window". The pallet source is not public, so the exact comparison at the
    // deadline block itself is not observed; this rule never reports a channel expirable too early.
    data.channel.expiryRule = 'finalized > ackDeadline (official SDK rule)';
    if (ch.ackDeadline !== null && finalized > ch.ackDeadline) {
      await addQuote('expire_force_open');
      push({
        code: 'CHANNEL_FORCE_OPEN_EXPIRABLE', severity: 'fail', confidence: 'confirmed',
        title: 'Force-opened channel was never acknowledged; escrow is locked until expire_force_open',
        summary: `Channel holds ${formatFlop(ch.escrow, 4)} FLOP escrow. Its ackDeadline block ${ch.ackDeadline} passed ${finalized - ch.ackDeadline} blocks ago.`,
        evidence: data.channel,
        recommendations: [
          'Anyone can call computeChannel.expire_force_open for this channel. Verify the fee and review the official recovery procedure first.',
          'Expiry refunds the escrow to the agent. The recovery transaction has a separate fee.',
        ],
      });
    } else {
      const remaining = ch.ackDeadline !== null ? ch.ackDeadline + 1n - finalized : null;
      push({
        code: 'CHANNEL_FORCE_OPEN_PENDING', severity: 'info', confidence: 'confirmed',
        title: 'Force-opened channel is waiting for the miner to acknowledge',
        summary: `Channel locks ${formatFlop(ch.escrow, 4)} FLOP until the miner acknowledges or ackDeadline block ${ch.ackDeadline} passes${remaining !== null ? ` (${remaining} blocks from this snapshot)` : ''}.`,
        evidence: data.channel,
        recommendations: [`If the miner does not acknowledge, recheck at finalized block ${ch.ackDeadline + 1n} or later.`],
      });
    }
  }

  // Find the closing block: a user-supplied block, then the storage search, then the explorer hint.
  let height = null;
  let basis = null;
  if (atBlock !== null) {
    height = atBlock;
    basis = 'user_supplied';
  } else if (ch.state === 'Closed') {
    let search;
    try {
      search = await provider.locateTerminalBlock(channelId, ch.openedAt ?? 0n);
    } catch {
      search = { block: null, reason: 'historical_state_unavailable', steps: 0 };
    }
    data.channel.terminalBlockSearch = { block: text(search.block), reason: search.reason ?? null, steps: search.steps ?? 0 };
    if (search.block !== null && search.block !== undefined) {
      height = search.block;
      basis = 'storage_search';
    } else {
      const hint = await explorerHint();
      if (hint?.statusBlockNumber != null) {
        height = BigInt(hint.statusBlockNumber);
        basis = 'explorer_hint';
      }
    }
  }
  data.channel.terminalBlockBasis = basis;

  let proof = null;
  let evidenceRead = false;
  if (height !== null && height > finalized) {
    errors.push({ source: 'blockEvidence', fatal: atBlock !== null, origin: 'configuration', message: 'The requested block is beyond the finalized head.' });
  } else if (height !== null) {
    try {
      const rows = await provider.getBlockEvidence(height);
      evidenceRead = true;
      proof = extractTerminalProof(rows, channelId, address, profile.voucherAssets?.agent ?? null);
    } catch {
      errors.push({ source: 'blockEvidence', fatal: atBlock !== null,
        message: 'Finalized block evidence unavailable. The RPC may require archived state.' });
    }
  }

  if (proof) {
    // Decide from the closing event, not from whether the record exists.
    if (ACTIVE_STATES.includes(ch.state)) {
      push({
        code: 'CHANNEL_TERMINAL_STATE_CONTRADICTION', severity: 'fail', confidence: 'confirmed',
        title: 'Terminal event contradicts finalized channel storage',
        summary: `The block contains a matching closing event, while finalized storage still reports ${ch.state}. Cross-check an independent archive RPC.`,
      });
    }
    reportOutcome(proof, basis);
  } else if (ch.state === 'Closed') {
    const reason = !evidenceRead && height === null
      ? data.channel.terminalBlockSearch?.reason ?? 'no_block_source'
      : evidenceRead ? 'no_terminal_event_in_block' : 'block_evidence_unavailable';
    push({
      code: 'CHANNEL_CLOSED_OUTCOME_UNRESOLVED', severity: 'warn', confidence: 'confirmed',
      title: 'Channel is Closed, but its closing outcome could not be confirmed',
      summary: `Finalized storage reports Closed. The closing block and event were not confirmed (${reason}).`,
      evidence: { ...data.channel, unresolvedReason: reason },
      recommendations: [
        'Pass the closing block via --at-block <height>, or use an RPC that serves historical state.',
      ],
    });
  } else if (ch.state === 'Absent') {
    push({
      code: 'CHANNEL_NOT_FOUND', severity: 'warn', confidence: 'confirmed',
      title: 'No channel record at the finalized head',
      summary: 'No record at the finalized head. Channel records persist after close on this runtime, so the ID was not opened on this network or is not yet finalized.',
      evidence: { ...data.channel, legacyCode: 'CHANNEL_ABSENT_UNVERIFIED' },
      recommendations: ['Check the channel ID and the network profile, then retry after the opening block is finalized.'],
    });
  }
  if (!proof && atBlock !== null && evidenceRead && ch.state !== 'Closed') {
    push({
      code: 'CHANNEL_TERMINAL_EVENT_NOT_FOUND', severity: 'warn', confidence: 'confirmed',
      title: 'Requested block did not contain a matching terminal event',
      summary: 'Check the channel ID and the finalized status block given by the source of your hint.',
    });
  }

  const fatal = errors.some(error => error.fatal);
  if (!fatal && !findings.some(f => f.category === 'channel')) {
    throw new Error(`Channel check produced no finding for state ${sanitizeText(ch.state, 40)}.`);
  }
  return { findings, data, errors };

  function reportOutcome(p, blockBasis) {
    data.terminalProof = {
      outcome: p.outcome,
      event: p.eventName,
      evidenceBasis: provider.sourceMode === 'live' ? 'rpc_observation' : 'fixture',
      blockBasis,
      authenticatedFinality: false,
      stateInclusionVerified: false,
      receiptSignatureVerified: false,
      voucherAttribution: p.voucherAttribution,
      block: p.block.toString(),
      txHash: p.tx,
      viaHook: p.viaHook,
      paid: p.paid,
      refundedFlop: p.refunded === null ? null : formatFlop(p.refunded, 6),
      agentVoucherMintFlop: p.mint === null ? null : formatFlop(p.mint, 18),
      agentVoucherRecipient: p.voucherRecipient,
      minerPaidFlop: p.minerPaid === null ? null : formatFlop(p.minerPaid, 18),
      burnedFlop: p.burned === null ? null : formatFlop(p.burned, 18),
      minerSlashedFlop: p.slashed === null || p.slashed === undefined ? null : formatFlop(p.slashed, 18),
      // The fraud events do not carry the refunded amount; it is reported as unresolved, not as zero.
      refundAmountBasis: p.refunded !== null ? 'event' : ['fraud_upheld', 'toploc_fraud_upheld'].includes(p.outcome)
        ? 'not_in_event' : 'not_applicable',
      aggregateGn: p.aggregateGn?.toString() ?? null,
      cooperative: p.cooperative,
    };
    const [code, severity, title] = OUTCOMES[p.outcome] ?? ['CHANNEL_CLOSED_OUTCOME_UNRESOLVED', 'warn',
      'Closing event is not recognized by this version'];
    const where = p.tx ? `tx ${p.tx}` : 'block hook';
    const refund = p.refunded !== null && (!p.paid || p.outcome === 'transcript_voided')
      ? `, refunding ${formatFlop(p.refunded, 4)} FLOP${p.outcome === 'transcript_voided' ? ` and paying the miner ${formatFlop(p.minerPaid ?? 0n, 4)} FLOP` : ''}. Recovery fees are separate`
      : ['fraud_upheld', 'toploc_fraud_upheld'].includes(p.outcome)
        ? `. The event records a ${formatFlop(p.slashed ?? 0n, 4)} FLOP slash and does not state the agent refund, so the refunded amount stays unresolved`
        : '';
    push({
      code, severity, confidence: 'confirmed', title,
      summary: `Finalized ${p.eventName} confirmed at block ${p.block} (${where})${refund}.`,
      evidence: data.terminalProof,
    });
    if (p.outcome !== 'settled') return;

    const firstActive = snapshot.voucherCutoffBlock;
    if (p.mint !== null && p.mint > 0n) {
      push({
        code: 'VOUCHER_MINT_CONFIRMED', severity: 'ok', confidence: 'confirmed',
        title: 'Settlement extrinsic records issuance to the supplied recipient',
        summary: `Issued ${formatFlop(p.mint, 4)} agent voucher units in block ${p.block}.`,
        evidence: data.terminalProof,
      });
    } else if (p.voucherAttribution === 'same_extrinsic_candidate' && !address) {
      push({
        code: 'VOUCHER_RECIPIENT_CANDIDATE', severity: 'info', confidence: 'likely',
        title: 'Settlement extrinsic issued agent vouchers to a candidate recipient',
        summary: `Issuance to ${sanitizeText(p.voucherRecipient, 64)} in the same extrinsic; pass \`--address\` to confirm.`,
        evidence: data.terminalProof,
      });
    } else if (firstActive !== null && p.block < firstActive) {
      push({
        code: 'VOUCHER_PRE_CUTOFF', severity: 'warn', confidence: 'confirmed',
        title: 'Settlement occurred before the voucher campaign was active; 0 vouchers minted',
        summary: `Channel settled at block ${p.block}, before block ${firstActive}, the first block that observed the campaign active.`,
        evidence: { settledBlock: p.block.toString(), firstActiveBlock: firstActive.toString() },
      });
    } else if (profile.voucherAssets?.agent) {
      push({
        code: 'VOUCHER_MINT_NOT_OBSERVED_IN_TX', severity: 'warn', confidence: 'likely',
        title: 'Voucher attribution remains unresolved',
        summary: `Settlement succeeded at block ${p.block}, and no agent voucher issuance to ${address ? 'the supplied address' : 'any recipient'} was found in the same extrinsic.`,
        evidence: data.terminalProof,
        recommendations: ['Inspect the agent wallet with `flop-inspect wallet <address>` to see its voucher asset balance.'],
      });
    }
  }

  async function explorerHint() {
    if (!profile.explorer) return null;
    try {
      const base = profile.explorer.replace(/\/$/, '');
      const res = await provider.fetchJson(`${base}/api/compute-channels/${encodeURIComponent(channelId)}`);
      if (res.ok && res.data && typeof res.data === 'object') {
        const raw = res.data.data ?? res.data;
        const block = raw.statusBlockNumber;
        data.channel.explorerHint = {
          status: sanitizeText(raw.status, 40) || null,
          openedBlock: Number.isSafeInteger(Number(raw.openedBlock)) ? Number(raw.openedBlock) : null,
          statusBlockNumber: block != null && Number.isSafeInteger(Number(block)) && Number(block) >= 0 ? Number(block) : null,
          agent: sanitizeText(raw.agent, 64) || null,
          miner: sanitizeText(raw.miner, 64) || null,
        };
        return data.channel.explorerHint;
      }
      if (res.status !== 404) {
        errors.push({ source: 'explorer', fatal: false, origin: 'upstream', message: `Channel hint unavailable (HTTP ${res.status}).` });
      }
    } catch {
      errors.push({ source: 'explorer', fatal: false, message: 'Channel hint endpoint unavailable.' });
    }
    return null;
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
}
