// ComputeChannel forensics: every channel state, recovery eligibility, closing-block search and
// finalized outcome and voucher evidence.

import { finding, transportFailure } from '../model.mjs';
import { extractTerminalProof } from '../chain.mjs';
import { classifyChannel } from '../channel-classify.mjs';
import { describeGate, qualifyRuntimeWithSdk } from '../runtime-gate.mjs';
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
  let gates = {};
  try {
    const read = await provider.getChannelEvidence(channelId);
    ch = read.channel;
    gates = read.gates ?? {};
  } catch {
    errors.push({ source: 'rpc', fatal: true, message: 'Finalized ComputeChannel storage could not be read.' });
    return { findings, data, errors };
  }

  const finalized = snapshot.finalizedNumber;
  // The record is interpreted only under a runtime qualified for channel classification at this block.
  const runtimeGate = await qualifyRuntimeWithSdk({ specName: snapshot.specName, specVersion: snapshot.specVersion,
    transactionVersion: snapshot.transactionVersion }, profile, { operation: 'channel_classification', block: finalized });
  data.channel = {
    channelId,
    finalizedBlock: finalized.toString(),
    voucherCutoffBlock: text(snapshot.voucherCutoffBlock),
    onChainState: ch.state,
    // Only for an absent record: whether the runtime left a tombstone for a closed, compacted channel.
    recordCompaction: ch.recordCompaction ?? null,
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
    runtimeGate,
    runtimeGateStatus: runtimeGate.status,
  };

  if (ch.unrecognizedState) {
    push({
      code: 'CHANNEL_STATE_UNRECOGNIZED', severity: 'warn', confidence: 'confirmed', origin: 'compatibility',
      title: 'Channel state variant is not recognized by this version',
      summary: `Finalized storage reports state "${sanitizeText(ch.state, 40)}". The runtime may be newer than this tool supports.`,
      evidence: data.channel,
      recommendations: ['Check `flop-inspect runtime` and update FLOP Inspect if a newer release supports this runtime.'],
    });
  } else if (ACTIVE_STATES.includes(ch.state) && runtimeGate.status !== 'supported') {
    push({
      code: 'CHANNEL_RUNTIME_NOT_QUALIFIED', severity: 'warn', confidence: 'confirmed',
      origin: runtimeGate.status === 'unsupported' ? 'compatibility' : 'unknown',
      title: 'Channel record read, but not interpreted: the runtime is not qualified',
      summary: `Finalized storage reports ${ch.state} with ${formatFlop(ch.escrow, 4)} FLOP escrow at block ${finalized}. Runtime check: ${describeGate(runtimeGate)}. No deadline condition, recovery call or refund is asserted.`,
      evidence: data.channel,
      recommendations: ['Check `flop-inspect runtime`. Use a release that qualifies this runtime before any recovery decision.'],
    });
  } else if (ACTIVE_STATES.includes(ch.state)) {
    await reportActive(classifyChannel(ch, finalized, gates));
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
    data.channel.terminalBlockSearch = { block: text(search.block), reason: search.reason ?? null, steps: search.steps ?? 0,
      qualifiedFrom: search.qualifiedFrom ?? null };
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
  let eventGate = null;
  if (height !== null && height > finalized) {
    errors.push({ source: 'blockEvidence', fatal: atBlock !== null, origin: 'configuration', message: 'The requested block is beyond the finalized head.' });
  } else if (height !== null) {
    try {
      const read = provider.getBlockEvidenceWithRuntime ? await provider.getBlockEvidenceWithRuntime(height)
        : { rows: await provider.getBlockEvidence(height), runtime: null };
      evidenceRead = true;
      // Event argument positions are decoded only under a runtime qualified for them at that block.
      eventGate = await qualifyRuntimeWithSdk(read.runtime, profile, { operation: 'terminal_events', block: height });
      data.channel.terminalEventRuntimeGate = eventGate;
      if (eventGate.status === 'supported') {
        proof = extractTerminalProof(read.rows, channelId, address, profile.voucherAssets?.agent ?? null);
      } else {
        push({
          code: 'CHANNEL_TERMINAL_EVENT_NOT_INTERPRETED', severity: 'warn', confidence: 'confirmed',
          origin: eventGate.status === 'unsupported' ? 'compatibility' : 'unknown',
          title: 'Block evidence read, but its events are not decoded: the runtime at that block is not qualified',
          summary: `Runtime at block ${height}: ${describeGate(eventGate)}. No closing outcome, payment or refund is asserted from this block.`,
          evidence: { block: height.toString(), runtimeGate: eventGate },
        });
      }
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
      : evidenceRead && eventGate?.status !== 'supported' ? 'terminal_event_runtime_unqualified'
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
  } else if (ch.state === 'Absent' && runtimeGate.status !== 'supported') {
    // Only the observation is reported: under an unqualified runtime neither the storage key nor the
    // retention of closed records is established.
    push({
      code: 'CHANNEL_ABSENT_RUNTIME_NOT_QUALIFIED', severity: 'warn', confidence: 'unknown',
      origin: runtimeGate.status === 'unsupported' ? 'compatibility' : 'unknown',
      title: 'No channel record was read, under a runtime that is not qualified',
      summary: `The storage read at finalized block ${finalized} returned no record for this ID. Runtime check: ${describeGate(runtimeGate)}. Whether the channel exists, existed or was closed is not established.`,
      evidence: data.channel,
      recommendations: ['Check `flop-inspect runtime`, and retry with a release that qualifies this runtime.'],
    });
  } else if (ch.state === 'Absent' && ch.recordCompaction === 'compacted') {
    push({
      code: 'CHANNEL_RECORD_COMPACTED', severity: 'warn', confidence: 'confirmed',
      title: 'The channel was closed and its record has been compacted',
      summary: 'No record at the finalized head, but the runtime holds a tombstone for this ID (`UsedChannelIds`). It writes one when it deletes the record of a closed channel after the retention window. The closing outcome, payment and refund are not established by the tombstone.',
      evidence: data.channel,
      recommendations: ['Pass the closing block via --at-block <height>, with an RPC that serves historical state, to confirm the outcome.'],
    });
  } else if (ch.state === 'Absent') {
    const unknown = ch.recordCompaction === 'unknown';
    push({
      code: 'CHANNEL_NOT_FOUND', severity: 'warn', confidence: unknown ? 'unknown' : 'confirmed',
      title: 'No channel record at the finalized head',
      summary: unknown
        ? 'No record at the finalized head, and the tombstone of closed, compacted channels could not be read. The ID was not opened on this network, is not yet finalized, or was closed and compacted.'
        : `No record at the finalized head. ${ch.recordCompaction === 'no_tombstone'
          ? 'This runtime leaves a tombstone when it deletes a closed record, and there is none for this ID'
          : 'Channel records persist after close on this runtime'}, so the ID was not opened on this network or is not yet finalized.`,
      evidence: { ...data.channel, legacyCode: 'CHANNEL_ABSENT_UNVERIFIED' },
      recommendations: ['Check the channel ID and the network profile, then retry after the opening block is finalized.'],
    });
  }
  if (!proof && atBlock !== null && evidenceRead && eventGate?.status === 'supported' && ch.state !== 'Closed') {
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

  async function reportActive(c) {
    const escrow = formatFlop(ch.escrow, 4);
    const deadline = c.deadline;
    data.channel.classification = {
      class: c.cls, bucket: c.bucket, deadlineBlock: text(deadline), deadlineRule: c.deadlineRule,
      deadlineRuleSource: c.deadlineRuleSource, deadlineConditionMet: c.deadlineConditionMet,
      recoveryCall: c.recoveryCall, gateStatus: c.gateStatus, unverifiedGates: c.unverifiedGates,
      provisionalClass: c.provisionalClass, gatesBlock: finalized.toString(),
      // A deadline condition is evaluated from finalized storage. It never authorizes a transaction.
      authorization: 'none',
      ...(c.tariffGross !== undefined ? { tariffGrossRaw: c.tariffGross.toString(), tariffGrossFlop: formatFlop(c.tariffGross, 6),
        tariffKind: 'gross_posted_tariff' } : {}),
      ...(c.unusedEscrowGross !== undefined ? { unusedEscrowGrossRaw: c.unusedEscrowGross.toString(), unusedEscrowGrossFlop: formatFlop(c.unusedEscrowGross, 6),
        unusedEscrowKind: 'gross_before_refund_penalty' } : {}),
    };
    if (ch.state === 'Open') data.channel.deadlineBlock = text(ch.openedAt + ch.maxDuration);
    if (ch.state === 'PendingAck') data.channel.expiryRule = 'finalized > ackDeadline (official SDK rule)';
    if (ch.state === 'Settling') data.channel.finalizeRule = 'finalized >= challengeEnd (official SDK rule)';
    const evidence = data.channel;
    const notAuthorization = 'A met deadline condition is not an authorization: no call was dry-run and other pallet guards can still reject it.';
    const remaining = deadline !== null && finalized <= deadline ? deadline + 1n - finalized : null;
    switch (c.cls) {
      case 'open_active':
        return push({ code: 'CHANNEL_OPEN_ACTIVE', severity: 'info', confidence: 'confirmed',
          title: 'Channel is currently Open within maxDuration',
          summary: `Channel locks ${escrow} FLOP through deadline block ${deadline}. No dispute or escalation is recorded.`, evidence,
          recommendations: [`If the miner failed to deliver a turn, recheck at finalized block ${deadline + 1n} or later (${remaining} blocks from this snapshot).`] });
      case 'open_timeout_eligible':
        await addQuote('timeout');
        return push({ code: 'CHANNEL_STUCK_TIMEOUT_ELIGIBLE', severity: 'fail', confidence: 'confirmed',
          title: 'Channel is stuck Open past maxDuration; the timeout deadline condition holds',
          summary: `Channel holds ${escrow} FLOP escrow and passed its deadline block ${deadline} (${finalized - deadline} blocks ago), with no dispute, escalation or forward position recorded. ${notAuthorization}`,
          evidence, recommendations: [
            'Verify the fee allowance and review the official operator recovery procedure for computeChannel.timeout.',
            'A timeout refund returns escrow. The recovery transaction has a separate fee.',
          ] });
      case 'open_forward':
        return push({ code: 'CHANNEL_FORWARD_PATH_UNVERIFIED', severity: 'warn', confidence: 'confirmed', origin: 'unknown',
          title: 'Forward channel: its settlement path is not evaluated',
          summary: `Channel holds ${escrow} FLOP under a ForwardPositions entry. FLOP Inspect does not evaluate forward deadlines, so no recovery path is asserted.`, evidence });
      case 'pending_ack_waiting':
        return push({ code: 'CHANNEL_FORCE_OPEN_PENDING', severity: 'info', confidence: 'confirmed',
          title: 'Force-opened channel is waiting for the miner to acknowledge',
          summary: `Channel locks ${escrow} FLOP until the miner acknowledges or ackDeadline block ${deadline} passes${remaining !== null ? ` (${remaining} blocks from this snapshot)` : ''}.`,
          evidence, recommendations: [`If the miner does not acknowledge, recheck at finalized block ${deadline + 1n} or later.`] });
      case 'pending_ack_expirable':
        await addQuote('expire_force_open');
        return push({ code: 'CHANNEL_FORCE_OPEN_EXPIRABLE', severity: 'fail', confidence: 'confirmed',
          title: 'Force-opened channel was never acknowledged; the expire_force_open deadline condition holds',
          summary: `Channel holds ${escrow} FLOP escrow. Its ackDeadline block ${deadline} passed ${finalized - deadline} blocks ago, with no dispute or escalation recorded. ${notAuthorization}`,
          evidence, recommendations: [
            'Anyone can call computeChannel.expire_force_open for this channel. Verify the fee and review the official recovery procedure first.',
            'Expiry refunds the escrow to the agent. The recovery transaction has a separate fee.',
          ] });
      case 'settling_challenge':
        return push({ code: 'CHANNEL_SETTLING_CHALLENGE', severity: 'info', confidence: 'confirmed',
          title: 'Channel is in unilateral settlement challenge period',
          summary: `Channel is Settling. finalize becomes admissible by its deadline condition at block ${deadline} (${deadline - finalized} blocks from this snapshot).`,
          evidence, recommendations: ['Recheck finalized state after the challenge window.'] });
      case 'settling_finalize_eligible':
        await addQuote('finalize');
        return push({ code: 'CHANNEL_SETTLING_FINALIZE_ELIGIBLE', severity: 'warn', confidence: 'confirmed',
          title: 'Settlement challenge window closed; the finalize deadline condition holds',
          summary: `Finalized block ${finalized} is at or past challengeEnd ${deadline}, with no dispute, escalation or window extension recorded. The posted tariff is ${formatFlop(c.tariffGross, 4)} FLOP gross, before the audit earmark; the agent side is at most ${formatFlop(c.unusedEscrowGross, 4)} FLOP before the refund penalty. ${notAuthorization}`,
          evidence, recommendations: ['Verify the current fee and review the official computeChannel.finalize recovery procedure.'] });
      case 'settling_tariff_unknown':
        return push({ code: 'CHANNEL_SETTLEMENT_TARIFF_UNKNOWN', severity: 'warn', confidence: 'confirmed', origin: 'unknown',
          title: 'Settlement window closed, but no posted tariff is recorded',
          summary: 'No SettlementTariffPay entry exists. The runtime documents that a missing tariff can fail closed, so the split and the finalize outcome are unknown.', evidence });
      case 'settling_window_extended':
        return push({ code: 'CHANNEL_SETTLING_WINDOW_EXTENDED', severity: 'warn', confidence: 'confirmed', origin: 'unknown',
          title: 'Settlement challenge window was extended',
          summary: 'A degraded-DA extension is recorded, so the effective deadline is not verified and no finalize condition is asserted.', evidence });
      case 'settling_state_contradictory':
        return push({ code: 'CHANNEL_SETTLEMENT_STATE_CONTRADICTORY', severity: 'warn', confidence: 'confirmed', origin: 'unknown',
          title: 'Posted settlement tariff exceeds the channel escrow',
          summary: `SettlementTariffPay is ${formatFlop(c.tariffGross, 4)} FLOP against ${escrow} FLOP escrow. The protocol rejects such a claim, so the state is reported as unverified and is neither corrected nor capped.`, evidence });
      case 'disputed_pending':
      case 'disputed_timeout_resolvable':
        return push({ code: 'CHANNEL_DISPUTED', severity: 'warn', confidence: 'confirmed', origin: 'unknown',
          title: 'Channel has an open dispute; settlement and timeout paths are blocked',
          summary: `A Disputes entry is recorded (awaiting the ${c.awaiting ?? 'unknown party'}, respondBy ${deadline}). ${c.deadlineConditionMet ? 'The response window has passed; resolve_timeout_dispute decides by the awaited party, and FLOP Inspect does not predict its outcome.' : 'The awaited party can still respond.'}`,
          evidence });
      case 'toploc_escalation_open':
        return push({ code: 'CHANNEL_TOPLOC_ESCALATION_OPEN', severity: 'warn', confidence: 'confirmed', origin: 'unknown',
          title: 'Settlement is frozen by an open TOPLOC escalation',
          summary: `The escalation deadline is block ${deadline}. Settlement stays frozen until a verdict or the deadline passes.`, evidence });
      case 'toploc_escalation_expirable':
        return push({ code: 'CHANNEL_TOPLOC_ESCALATION_EXPIRABLE', severity: 'fail', confidence: 'confirmed',
          title: 'TOPLOC escalation passed its deadline; the expire_toploc_escalation condition holds',
          summary: `The escalation deadline block ${deadline} has passed, and every other gate was read. The runtime documents a full escrow refund to the agent on expiry. ${notAuthorization}`, evidence });
      case 'gates_unverified':
        return push({ code: 'CHANNEL_RECOVERY_UNVERIFIED', severity: 'warn', confidence: 'confirmed', origin: 'unknown',
          title: 'Recovery eligibility is unverified because a gate could not be read',
          summary: `The ${c.unverifiedGates.join(', ')} read at block ${finalized} failed or is unavailable, so a dispute or escalation cannot be ruled out. Missing evidence is not treated as permission; the state alone would suggest ${c.provisionalClass}.`,
          evidence, recommendations: ['Retry against an RPC that serves the ComputeChannel gating maps before any recovery decision.'] });
      default:
        return push({ code: 'CHANNEL_STATE_UNRECOGNIZED', severity: 'warn', confidence: 'confirmed', origin: 'compatibility',
          title: 'Channel record is missing a field this version needs',
          summary: `Finalized storage reports ${sanitizeText(ch.state, 40)} without the deadline this version reads.`, evidence });
    }
  }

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
      // paid is derived from the decoded miner amount (true > 0, false = 0 or no payment field, null unknown).
      paid: p.paid,
      paidBasis: p.paidBasis,
      disposition: p.disposition ?? null,
      // Exact event amounts as decimal raw strings; the FLOP strings carry all 18 decimals.
      refundedRaw: text(p.refunded),
      refundedFlop: p.refunded === null ? null : formatFlop(p.refunded, 18),
      agentVoucherMintRaw: text(p.mint),
      agentVoucherMintFlop: p.mint === null ? null : formatFlop(p.mint, 18),
      agentVoucherRecipient: p.voucherRecipient,
      minerPaidRaw: text(p.minerPaid),
      minerPaidFlop: p.minerPaid === null ? null : formatFlop(p.minerPaid, 18),
      burnedRaw: text(p.burned),
      burnedFlop: p.burned === null ? null : formatFlop(p.burned, 18),
      minerSlashedRaw: text(p.slashed),
      minerSlashedFlop: p.slashed === null || p.slashed === undefined ? null : formatFlop(p.slashed, 18),
      deliveredGn: text(p.deliveredGn),
      buyerDamagesRaw: text(p.buyerDamages),
      // Settled and the fraud events carry no refund field; the refunded amount is null, never zero.
      refundAmountBasis: p.refunded !== null ? 'event' : 'not_in_event',
      aggregateGn: p.aggregateGn?.toString() ?? null,
      cooperative: p.cooperative,
    };
    let [code, severity, title] = OUTCOMES[p.outcome] ?? ['CHANNEL_CLOSED_OUTCOME_UNRESOLVED', 'warn',
      'Closing event is not recognized by this version'];
    // A forward settlement's disposition decides its meaning: only a delivered or take-or-pay outcome
    // with a positive decoded miner payment is reported as a paid settlement.
    if (p.outcome === 'forward_settled') {
      const paidOk = p.paid === true && ['Delivered', 'TakeOrPay'].includes(p.disposition);
      severity = paidOk ? 'ok' : 'warn';
      title = paidOk ? `RPC evidence records a finalized forward settlement (${p.disposition})`
        : `RPC evidence records a finalized forward close with disposition ${p.disposition ?? 'unknown'}${p.paid === true ? '' : p.paid === false ? ' and no miner payment' : ' and an unknown miner payment'}`;
    } else if (p.outcome === 'settled' && p.paid !== true) {
      severity = 'warn';
      title = p.paid === false ? 'RPC evidence records a finalized settlement with zero miner payment'
        : 'RPC evidence records a finalized settlement whose miner payment could not be decoded';
    }
    const where = p.tx ? `tx ${p.tx}` : 'block hook';
    const refund = p.outcome === 'forward_settled'
      ? ` with disposition ${p.disposition ?? 'unknown'}: miner paid ${p.minerPaid === null ? 'an unknown amount' : `${formatFlop(p.minerPaid, 18)} FLOP`}, buyer refunded ${p.refunded === null ? 'an unknown amount' : `${formatFlop(p.refunded, 18)} FLOP`}`
      : p.refunded !== null && (p.paid !== true || p.outcome === 'transcript_voided')
      ? `, refunding ${formatFlop(p.refunded, 18)} FLOP${p.outcome === 'transcript_voided' ? ` and paying the miner ${p.minerPaid === null ? 'an unknown amount' : `${formatFlop(p.minerPaid, 18)} FLOP`}` : ''}. Recovery fees are separate`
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
