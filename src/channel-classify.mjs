// One evidence-based classifier for ComputeChannel records, shared by `channel`, `wallet` and `escrow`.
//
// A record is classified from its state and from the per-channel gating maps, all read at the same
// finalized block B. A gate is `present` (an entry exists), `absent` (a definitive read found none)
// or `unknown` (the map was unavailable, truncated or a read failed). An unknown gate that could
// change the outcome never counts as absence: the record lands in `gates_unverified` instead.
//
// Deadline conditions evaluated at B (runtimes 1014042, 1014047, 1014049, 1014057 and 1014058, @flop-labs/sdk 0.18.0; the warm-pool and
// direct-session refund rules below are unchanged from SDK 0.15.0):
//   timeout                   B >  openedAt + maxDuration  SDK compute-channel/warm-pool oldChannelAction and
//                                                         direct-session refund loop
//   expire_force_open         B >  ackDeadline             SDK direct-session refund loop
//   finalize                  B >= challengeEnd            SDK warm-pool oldChannelAction ("mirroring the pallet's guards")
//   expire_toploc_escalation  B >  deadline                pallet metadata docs only; strict = conservative
//   resolve_timeout_dispute   B >  respondBy               pallet metadata docs only; strict = conservative
// A met deadline condition is not a transaction authorization. The runtime exposes no DryRunApi, so no
// call is dry-run, and other pallet guards can still reject a call.

export const GATES = ['toplocEscalations', 'disputes', 'forwardPositions', 'settlementTariffPay', 'challengeWindowExtensions'];

const SDK = '@flop-labs/sdk 0.18.0';
export const DEADLINE_RULES = {
  timeout: { rule: 'B > openedAt + maxDuration', source: `${SDK} warm-pool oldChannelAction and direct-session` },
  expire_force_open: { rule: 'B > ackDeadline', source: `${SDK} direct-session` },
  finalize: { rule: 'B >= challengeEnd', source: `${SDK} warm-pool oldChannelAction` },
  expire_toploc_escalation: { rule: 'B > deadline', source: 'runtime metadata docs; strict comparison chosen conservatively' },
  resolve_timeout_dispute: { rule: 'B > respondBy', source: 'runtime metadata docs; strict comparison chosen conservatively' },
};

// bucket: full_agent_refund | settlement_payable | disputed | other_unverified | locked_not_actionable
export const CLASSES = {
  open_active: { held: true, bucket: 'locked_not_actionable', call: null, rule: 'timeout',
    release: 'settlement, or timeout once the deadline condition holds' },
  open_timeout_eligible: { held: true, bucket: 'full_agent_refund', call: 'computeChannel.timeout', rule: 'timeout',
    release: 'timeout refunds the escrow to the agent' },
  open_forward: { held: true, bucket: 'other_unverified', call: null, rule: null,
    release: 'forward-channel settlement path; deadlines not evaluated' },
  pending_ack_waiting: { held: true, bucket: 'locked_not_actionable', call: null, rule: 'expire_force_open',
    release: 'force_ack, or expire_force_open once the deadline condition holds' },
  pending_ack_expirable: { held: true, bucket: 'full_agent_refund', call: 'computeChannel.expire_force_open',
    rule: 'expire_force_open', release: 'expire_force_open refunds the full escrow to the agent' },
  settling_challenge: { held: true, bucket: 'locked_not_actionable', call: null, rule: 'finalize',
    release: 'finalize once the challenge window closes' },
  settling_finalize_eligible: { held: true, bucket: 'settlement_payable', call: 'computeChannel.finalize', rule: 'finalize',
    release: 'finalize pays the verified work amount and refunds non-penalty unused escrow; deductions are not computed here' },
  settling_tariff_unknown: { held: true, bucket: 'other_unverified', call: null, rule: 'finalize',
    release: 'no SettlementTariffPay entry: the split is unknown and finalize may fail closed' },
  settling_window_extended: { held: true, bucket: 'other_unverified', call: null, rule: null,
    release: 'challenge window extended for degraded DA; the effective deadline is not verified' },
  settling_state_contradictory: { held: true, bucket: 'other_unverified', call: null, rule: null,
    release: 'the posted tariff exceeds the escrow; the protocol rejects such a claim, so the state is not interpreted' },
  disputed_pending: { held: true, bucket: 'disputed', call: null, rule: 'resolve_timeout_dispute',
    release: 'dispute open; the awaited party has until respondBy' },
  disputed_timeout_resolvable: { held: true, bucket: 'disputed', call: null, rule: 'resolve_timeout_dispute',
    release: 'resolve_timeout_dispute: the outcome depends on which party is awaited' },
  toploc_escalation_open: { held: true, bucket: 'disputed', call: null, rule: 'expire_toploc_escalation',
    release: 'settlement frozen until a verdict or the escalation deadline' },
  toploc_escalation_expirable: { held: true, bucket: 'full_agent_refund', call: 'computeChannel.expire_toploc_escalation',
    rule: 'expire_toploc_escalation', release: 'inconclusive: expire_toploc_escalation refunds the full escrow to the agent' },
  gates_unverified: { held: true, bucket: 'other_unverified', call: null, rule: null,
    release: 'a dispute, escalation or other gate could not be read, so no release path is asserted' },
  closed: { held: false, bucket: 'closed', call: null, rule: null, release: 'already released' },
  // held: null means the held status is unknown. Such a record is never summed as held or as released.
  unrecognized: { held: null, bucket: 'unclassified', call: null, rule: null, release: 'unknown' },
  runtime_unqualified: { held: null, bucket: 'unqualified', call: null, rule: null,
    release: 'not interpreted: the runtime at this block is not qualified for channel classification' },
};

export const BUCKETS = ['full_agent_refund', 'settlement_payable', 'disputed', 'other_unverified', 'locked_not_actionable'];
/** Buckets whose deadline condition holds and whose gates were all read. Never an authorization. */
export const DEADLINE_MET_BUCKETS = ['full_agent_refund', 'settlement_payable'];

const UNKNOWN = { status: 'unknown', reason: 'not_read' };

/**
 * Classify one record only when the runtime at block `B` is qualified for channel classification
 * (see ../runtime-gate.mjs). Otherwise the record is `runtime_unqualified`: its raw state and escrow
 * remain observable, but no deadline condition, recovery call, bucket or held status is asserted.
 * Every command interprets records through this function; `classifyChannel` is the bare rule set.
 */
export function classifyQualified(row, B, gates, runtimeGate) {
  if (runtimeGate?.status !== 'supported') {
    const spec = CLASSES.runtime_unqualified;
    return { cls: 'runtime_unqualified', bucket: spec.bucket, held: spec.held, recoveryCall: null, deadline: null,
      deadlineRule: null, deadlineRuleSource: null, deadlineConditionMet: null,
      gateStatus: Object.fromEntries(GATES.map(name => [name, gates?.[name]?.status ?? 'unknown'])),
      unverifiedGates: [], provisionalClass: null, runtimeGateStatus: runtimeGate?.status ?? 'unknown' };
  }
  return classifyChannel(row, B, gates);
}

/**
 * Classify one record at block `B`. `gates` maps a gate name to `{ status: 'present', value }`,
 * `{ status: 'absent' }` or `{ status: 'unknown', reason }`; a missing name is unknown.
 */
export function classifyChannel(row, B, gates = {}) {
  const block = BigInt(B);
  const gate = name => gates?.[name] ?? UNKNOWN;
  const gateStatus = Object.fromEntries(GATES.map(name => [name, gate(name).status]));
  const result = (cls, extra = {}) => {
    const spec = CLASSES[cls];
    return { cls, bucket: spec.bucket, held: spec.held, recoveryCall: spec.call, deadline: null,
      deadlineRule: spec.rule ? DEADLINE_RULES[spec.rule].rule : null,
      deadlineRuleSource: spec.rule ? DEADLINE_RULES[spec.rule].source : null,
      deadlineConditionMet: null, gateStatus, unverifiedGates: [], provisionalClass: null, ...extra };
  };
  if (row.state === 'Closed') return result('closed');
  if (!['Open', 'Settling', 'PendingAck'].includes(row.state)) return result('unrecognized');

  // Gates that can change this record's outcome, given its state and the block.
  const required = ['toplocEscalations', 'disputes'];
  if (row.state === 'Open') required.push('forwardPositions');
  if (row.state === 'Settling') {
    required.push('challengeWindowExtensions');
    if (row.challengeEnd !== null && block >= row.challengeEnd) required.push('settlementTariffPay');
  }
  const unknown = required.filter(name => gate(name).status === 'unknown');
  const unverified = provisional => result('gates_unverified', {
    provisionalClass: provisional.cls, deadline: provisional.deadline ?? null,
    deadlineConditionMet: provisional.deadlineConditionMet ?? null, unverifiedGates: unknown,
  });

  // A present escalation or dispute decides the class even when other gates are unknown, unless
  // the class would assert a refund path.
  const escalation = gate('toplocEscalations');
  if (escalation.status === 'present') {
    const deadline = BigInt(escalation.value.deadline);
    const met = block > deadline;
    if (!met) return result('toploc_escalation_open', { deadline, deadlineConditionMet: false });
    const expirable = { cls: 'toploc_escalation_expirable', deadline, deadlineConditionMet: true };
    return unknown.length ? unverified(expirable) : result(expirable.cls, expirable);
  }
  const dispute = gate('disputes');
  if (dispute.status === 'present') {
    const deadline = BigInt(dispute.value.respondBy);
    const met = block > deadline;
    return result(met ? 'disputed_timeout_resolvable' : 'disputed_pending',
      { deadline, deadlineConditionMet: met, awaiting: dispute.value.awaiting ?? null });
  }

  const provisional = stateClass(row, block, gate);
  if (unknown.length) return unverified(provisional);
  return result(provisional.cls, provisional);
}

function stateClass(row, block, gate) {
  if (row.state === 'PendingAck') {
    if (row.ackDeadline === null || row.ackDeadline === undefined) return { cls: 'unrecognized' };
    const met = block > row.ackDeadline;
    return { cls: met ? 'pending_ack_expirable' : 'pending_ack_waiting', deadline: row.ackDeadline, deadlineConditionMet: met };
  }
  if (row.state === 'Open') {
    if (gate('forwardPositions').status === 'present') return { cls: 'open_forward' };
    const deadline = row.openedAt + row.maxDuration;
    const met = block > deadline;
    return { cls: met ? 'open_timeout_eligible' : 'open_active', deadline, deadlineConditionMet: met };
  }
  // Settling
  if (row.challengeEnd === null || row.challengeEnd === undefined) return { cls: 'unrecognized' };
  const extensions = gate('challengeWindowExtensions');
  if (extensions.status === 'present' && Number(extensions.value) > 0) {
    return { cls: 'settling_window_extended', deadline: row.challengeEnd, deadlineConditionMet: null };
  }
  const met = block >= row.challengeEnd;
  if (!met) return { cls: 'settling_challenge', deadline: row.challengeEnd, deadlineConditionMet: false };
  const tariff = gate('settlementTariffPay');
  if (tariff.status !== 'present') return { cls: 'settling_tariff_unknown', deadline: row.challengeEnd, deadlineConditionMet: true };
  const tariffGross = BigInt(tariff.value);
  // The yellowpaper (Appendix G.1) and the SDK completion verifier reject a claim above the escrow.
  // Such a state is contradictory and is not corrected, capped or interpreted.
  if (tariffGross > row.escrow) {
    return { cls: 'settling_state_contradictory', deadline: row.challengeEnd, deadlineConditionMet: true,
      contradiction: 'tariff_exceeds_escrow', tariffGross };
  }
  return { cls: 'settling_finalize_eligible', deadline: row.challengeEnd, deadlineConditionMet: true,
    tariffGross, unusedEscrowGross: row.escrow - tariffGross };
}
