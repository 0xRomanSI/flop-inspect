// Network-wide ComputeChannel escrow census at one finalized block: the head or a pinned block.
//
// Each record is classified from finalized storage at the census block B, together with the per-
// channel maps that gate settlement (Disputes, ToplocEscalations, SettlementTariffPay,
// ForwardPositions, ChallengeWindowExtensions). Closed records keep their opening escrow value after
// the funds were released, so they are counted but never summed as held.
//
// Evidence for the deadline rules (runtime 1014047 metadata and @flop-labs/sdk 0.15.0):
//   timeout            B > openedAt + maxDuration   SDK oldChannelAction and the direct-session refund loop
//   expire_force_open  B > ackDeadline              SDK direct-session refund loop
//   finalize           B >= challengeEnd            SDK oldChannelAction ("mirroring the pallet's guards")
//   finalize payout    SettlementTariffPay to the miner (less the audit earmark), the rest to the agent
//                      less the refund penalty      pallet docs for finalize and SettlementTariffPay
//   escalation expiry  B > deadline                 pallet docs; strict comparison chosen conservatively
//   dispute timeout    B > respondBy                pallet docs; strict comparison chosen conservatively
// A deadline that has passed makes a permissionless call admissible by these guards. FLOP Inspect has
// no keyless dry run (the runtime exposes no DryRunApi), so "actionable" is a guard evaluation, never
// a proof that a call would succeed.

import { finding, transportFailure } from '../model.mjs';
import { formatFlop, sanitizeText } from '../format.mjs';
import { estimateTotal, keySpaceFraction, presentEstimate } from '../census-stats.mjs';

export const CENSUS_DEFAULT_RECORDS = 10_000;
export const CENSUS_MAX_RECORDS = 50_000;
const TOP = 10;

// bucket: full_agent_refund | settlement_payable | disputed | other_unverified | locked_not_actionable
const CLASSES = {
  open_active: { state: 'Open', locked: true, bucket: 'locked_not_actionable', call: null,
    release: 'settlement, or timeout after openedAt + maxDuration' },
  open_timeout_eligible: { state: 'Open', locked: true, bucket: 'full_agent_refund', call: 'computeChannel.timeout',
    release: 'full escrow refund to the agent' },
  open_forward: { state: 'Open', locked: true, bucket: 'other_unverified', call: null,
    release: 'forward-channel settlement path; deadlines not evaluated' },
  pending_ack_waiting: { state: 'PendingAck', locked: true, bucket: 'locked_not_actionable', call: null,
    release: 'force_ack, or expire_force_open after ackDeadline' },
  pending_ack_expirable: { state: 'PendingAck', locked: true, bucket: 'full_agent_refund',
    call: 'computeChannel.expire_force_open', release: 'full escrow refund to the agent' },
  settling_challenge: { state: 'Settling', locked: true, bucket: 'locked_not_actionable', call: null,
    release: 'finalize once the challenge window ends' },
  settling_finalize_eligible: { state: 'Settling', locked: true, bucket: 'settlement_payable', call: 'computeChannel.finalize',
    release: 'SettlementTariffPay to the miner less the audit earmark; the remainder to the agent less the refund penalty' },
  settling_tariff_unknown: { state: 'Settling', locked: true, bucket: 'other_unverified', call: 'computeChannel.finalize',
    release: 'no SettlementTariffPay entry: the split is unknown and finalize may fail closed' },
  settling_window_extended: { state: 'Settling', locked: true, bucket: 'other_unverified', call: null,
    release: 'challenge window extended for degraded DA; the effective deadline is not verified' },
  disputed_pending: { state: null, locked: true, bucket: 'disputed', call: null,
    release: 'dispute open; the awaited party has until respondBy' },
  disputed_timeout_resolvable: { state: null, locked: true, bucket: 'disputed', call: 'computeChannel.resolve_timeout_dispute',
    release: 'awaiting the miner: fraud default and agent refund; awaiting the challenger: dismissal' },
  toploc_escalation_open: { state: null, locked: true, bucket: 'disputed', call: null,
    release: 'settlement frozen until a verdict or the escalation deadline' },
  toploc_escalation_expirable: { state: null, locked: true, bucket: 'full_agent_refund',
    call: 'computeChannel.expire_toploc_escalation', release: 'inconclusive: full escrow refund to the agent' },
  closed: { state: 'Closed', locked: false, bucket: 'closed', call: null, release: 'already released' },
  unrecognized: { state: null, locked: false, bucket: 'unclassified', call: null, release: 'unknown' },
};
const BUCKETS = ['full_agent_refund', 'settlement_payable', 'disputed', 'other_unverified', 'locked_not_actionable'];
const ACTIONABLE = ['full_agent_refund', 'settlement_payable'];
const GATING_MAPS = ['disputes', 'toplocEscalations', 'forwardPositions', 'settlementTariffPay', 'challengeWindowExtensions'];

/** Class, deadline and payout split of one record at census block `B`. */
export function classifyRecord(row, B, aux) {
  const id = row.channelId.toLowerCase();
  const get = name => aux?.[name]?.entries?.get(id);
  if (row.state === 'Closed') return { cls: 'closed', deadline: null };
  if (!['Open', 'Settling', 'PendingAck'].includes(row.state)) return { cls: 'unrecognized', deadline: null };
  const escalation = get('toplocEscalations');
  if (escalation) {
    return B > escalation.deadline ? { cls: 'toploc_escalation_expirable', deadline: escalation.deadline }
      : { cls: 'toploc_escalation_open', deadline: escalation.deadline };
  }
  const dispute = get('disputes');
  if (dispute) {
    return { cls: B > dispute.respondBy ? 'disputed_timeout_resolvable' : 'disputed_pending', deadline: dispute.respondBy,
      awaiting: dispute.awaiting };
  }
  if (row.state === 'PendingAck') {
    return row.ackDeadline !== null && B > row.ackDeadline ? { cls: 'pending_ack_expirable', deadline: row.ackDeadline }
      : { cls: 'pending_ack_waiting', deadline: row.ackDeadline };
  }
  if (row.state === 'Open') {
    if (get('forwardPositions')) return { cls: 'open_forward', deadline: null };
    const due = row.openedAt + row.maxDuration;
    return B > due ? { cls: 'open_timeout_eligible', deadline: due } : { cls: 'open_active', deadline: due };
  }
  if (row.challengeEnd === null) return { cls: 'unrecognized', deadline: null };
  if ((get('challengeWindowExtensions') ?? 0) > 0) return { cls: 'settling_window_extended', deadline: row.challengeEnd };
  if (B < row.challengeEnd) return { cls: 'settling_challenge', deadline: row.challengeEnd };
  const tariff = get('settlementTariffPay');
  if (tariff === undefined) return { cls: 'settling_tariff_unknown', deadline: row.challengeEnd };
  // The SDK's completion verifier rejects a tariff above escrow; it is capped here for the split only.
  const minerPayable = tariff < row.escrow ? tariff : row.escrow;
  return { cls: 'settling_finalize_eligible', deadline: row.challengeEnd, minerPayable, agentRemainder: row.escrow - minerPayable };
}

const flop = value => formatFlop(value, 6);
const BLOCK_ERRORS = ['BLOCK_NOT_FINALIZED', 'BLOCK_UNKNOWN', 'BLOCK_HASH_MISMATCH', 'BLOCK_NOT_CANONICAL', 'BLOCK_IDENTITY_INCONSISTENT'];

export async function checkEscrow({ provider, maxRecords = CENSUS_DEFAULT_RECORDS, atBlock = null, atHash = null }) {
  const findings = [];
  const errors = [];
  const data = {};
  let snapshot;
  try {
    snapshot = await provider.getSnapshot();
  } catch (error) {
    errors.push({ source: 'rpc', fatal: true, origin: transportFailure(error, { userSupplied: Boolean(provider.rpcOverridden) }).origin,
      message: sanitizeText(error?.message, 200) });
    return { findings, data, errors };
  }
  if (snapshot.genesisMismatch) {
    findings.push(finding({ code: 'GENESIS_MISMATCH', category: 'escrow', severity: 'fail', confidence: 'confirmed',
      title: 'Cannot take an escrow census due to genesis mismatch', summary: 'The RPC serves a different network.' }));
    return { findings, data, errors };
  }
  let census;
  try {
    census = await provider.getChannelCensus({ maxRecords, atBlock, atHash });
  } catch (error) {
    if (BLOCK_ERRORS.includes(error?.code)) {
      findings.push(finding({ code: 'ESCROW_CENSUS_BLOCK_REJECTED', category: 'escrow', severity: 'fail', confidence: 'confirmed',
        origin: 'configuration', title: 'The requested census block was rejected', summary: `${error.message} (${error.code})`,
        evidence: { reason: error.code },
        recommendations: ['Pass a finalized block height, optionally with its canonical hash from an independent source.'] }));
      return { findings, data, errors };
    }
    if (error?.code === 'HISTORICAL_STATE_UNAVAILABLE') {
      const origin = provider.rpcOverridden ? 'configuration' : 'upstream';
      findings.push(finding({ code: 'ESCROW_HISTORICAL_STATE_UNAVAILABLE', category: 'escrow', severity: 'warn',
        confidence: 'likely', origin, title: 'The RPC does not serve state at the pinned block',
        summary: 'The census cannot be reproduced at this block from this endpoint. A pruned node keeps only recent state.',
        recommendations: ['Use an archive RPC with --rpc, or pin a more recent finalized block.'] }));
      errors.push({ source: 'escrowCensus', fatal: true, origin, message: 'Historical state at the pinned block is unavailable.' });
      return { findings, data, errors };
    }
    errors.push({ source: 'escrowCensus', fatal: true, origin: transportFailure(error).origin,
      message: error?.code === 'RPC_LIMIT' ? 'The census exceeded the per-connection read budget. Lower --max-records.'
        : 'Finalized ComputeChannel records could not be enumerated.' });
    return { findings, data, errors };
  }

  const B = BigInt(census.at.number);
  const aux = census.auxiliary ?? {};
  const auxStatus = Object.fromEntries(GATING_MAPS.map(name => [name, { status: aux[name]?.status ?? 'unavailable',
    count: aux[name]?.count ?? 0 }]));
  const auxComplete = GATING_MAPS.every(name => auxStatus[name].status === 'complete');
  const records = census.records;
  const rows = records.map(row => ({ row, ...classifyRecord(row, B, aux) }));

  // One zero-filled value per sampled record and quantity: the estimators need every sampled record.
  const vectors = {
    records: rows.map(() => 1n),
    lockedCount: rows.map(r => CLASSES[r.cls].locked ? 1n : 0n),
    lockedEscrow: rows.map(r => CLASSES[r.cls].locked ? r.row.escrow : 0n),
    ...Object.fromEntries(BUCKETS.flatMap(bucket => [
      [`${bucket}Count`, rows.map(r => CLASSES[r.cls].bucket === bucket ? 1n : 0n)],
      [`${bucket}Escrow`, rows.map(r => CLASSES[r.cls].bucket === bucket ? r.row.escrow : 0n)],
    ])),
    settlementMinerPayable: rows.map(r => r.minerPayable ?? 0n),
    settlementAgentRemainder: rows.map(r => r.agentRemainder ?? 0n),
    actionableCount: rows.map(r => ACTIONABLE.includes(CLASSES[r.cls].bucket) ? 1n : 0n),
    actionableEscrow: rows.map(r => ACTIONABLE.includes(CLASSES[r.cls].bucket) ? r.row.escrow : 0n),
  };
  const sum = values => values.reduce((a, b) => a + b, 0n);
  const n = values => Number(sum(values));

  const totals = Object.fromEntries(Object.keys(CLASSES).map(key => [key, { count: 0, escrow: 0n }]));
  for (const r of rows) { totals[r.cls].count += 1; if (CLASSES[r.cls].locked) totals[r.cls].escrow += r.row.escrow; }
  const actionable = rows.filter(r => ACTIONABLE.includes(CLASSES[r.cls].bucket));
  const agents = new Set(rows.filter(r => CLASSES[r.cls].bucket === 'full_agent_refund' && r.row.agent).map(r => r.row.agent));
  actionable.sort((a, b) => a.row.escrow === b.row.escrow ? (a.row.channelId < b.row.channelId ? -1 : 1)
    : a.row.escrow > b.row.escrow ? -1 : 1);

  const bucketView = bucket => ({ count: n(vectors[`${bucket}Count`]), escrowRaw: sum(vectors[`${bucket}Escrow`]).toString(),
    escrowFlop: flop(sum(vectors[`${bucket}Escrow`])) });
  const observed = {
    lockedCount: n(vectors.lockedCount), lockedEscrowRaw: sum(vectors.lockedEscrow).toString(), lockedEscrowFlop: flop(sum(vectors.lockedEscrow)),
    fullAgentRefund: bucketView('full_agent_refund'),
    settlementPayable: { ...bucketView('settlement_payable'),
      minerPayableRaw: sum(vectors.settlementMinerPayable).toString(), minerPayableFlop: flop(sum(vectors.settlementMinerPayable)),
      agentRemainderRaw: sum(vectors.settlementAgentRemainder).toString(), agentRemainderFlop: flop(sum(vectors.settlementAgentRemainder)),
      agentRemainderKind: 'upper_bound_before_refund_penalty' },
    disputed: bucketView('disputed'),
    otherUnverified: bucketView('other_unverified'),
    lockedNotActionable: bucketView('locked_not_actionable'),
    actionableNow: { count: n(vectors.actionableCount), escrowRaw: sum(vectors.actionableEscrow).toString(),
      escrowFlop: flop(sum(vectors.actionableEscrow)) },
  };

  let estimates = null;
  if (!census.complete) {
    const est = (key, unit) => presentEstimate(estimateTotal(vectors[key], census.threshold), { unit });
    estimates = census.threshold === null ? { available: false, reason: 'no_threshold_key' } : {
      available: true,
      method: 'bottom_k_rank_conditioning_horvitz_thompson',
      thresholdRank: '0x' + census.threshold.toString(16).padStart(32, '0'),
      sampledKeySpaceFraction: Number(keySpaceFraction(census.threshold).toPrecision(6)),
      totalRecords: est('records', 'count'),
      lockedCount: est('lockedCount', 'count'),
      lockedEscrow: est('lockedEscrow'),
      fullAgentRefundCount: est('full_agent_refundCount', 'count'),
      fullAgentRefundEscrow: est('full_agent_refundEscrow'),
      settlementPayableCount: est('settlement_payableCount', 'count'),
      settlementMinerPayable: est('settlementMinerPayable'),
      settlementAgentRemainder: est('settlementAgentRemainder'),
      disputedEscrow: est('disputedEscrow'),
      otherUnverifiedEscrow: est('other_unverifiedEscrow'),
      actionableNowCount: est('actionableCount', 'count'),
      actionableNowEscrow: est('actionableEscrow'),
      assumptions: [
        'Key hashes are uniform and independent of channel values (Blake2_128 of the channel ID).',
        'The offset is derived from the census block hash, which no record at that block could know when it was created.',
        'Estimates describe the census block only; deadlines pass and channels close afterwards.',
      ],
      limitations: [
        'Two-sided intervals are withheld where Cochran\'s rule fails or fewer than 30 sampled records contribute; the one-sided lower bound remains.',
        'No interval accounts for a large mass in records the sample did not reach.',
        'A block author choosing among candidate blocks could influence the offset; this needs collusion with channel openers.',
      ],
    };
  }

  data.escrowCensus = {
    evidenceBasis: provider.sourceMode === 'live' ? 'rpc_observation' : 'fixture',
    // Observed values are exact for the records read. Only `estimates` are statistical.
    totalsBasis: census.complete ? 'observed_complete' : 'observed_lower_bound',
    finalizedBlock: B.toString(), finalizedHash: census.at.hash ?? null,
    block: { number: B.toString(), hash: census.at.hash ?? null, basis: census.at.basis ?? 'finalized_head',
      hashVerified: census.at.hashVerified ?? false, specVersion: census.at.specVersion ?? null,
      finalizedHeadAtRun: census.at.finalizedHead?.toString() ?? null },
    coverage: {
      complete: census.complete, recordsScanned: records.length, pagesRead: census.pages, maxRecords,
      order: 'Blake2_128 key-hash order from an offset derived from the census block hash',
      offset: census.offset !== undefined ? '0x' + census.offset.toString(16).padStart(32, '0') : null,
      offsetDerivation: 'blake2_128("flop-inspect/census-offset/v1" || census block hash)',
      interpretation: census.complete ? 'all records at this block' : 'a uniform sample of records; observed totals are lower bounds',
    },
    auxiliaryMaps: auxStatus,
    actionabilityBasis: auxComplete ? 'deadline_guards_with_gating_maps' : 'deadline_guards_gating_maps_incomplete',
    classes: Object.fromEntries(Object.entries(totals).map(([key, value]) => [key, {
      count: value.count, escrowRaw: CLASSES[key].locked ? value.escrow.toString() : null,
      escrowFlop: CLASSES[key].locked ? flop(value.escrow) : null, bucket: CLASSES[key].bucket,
      releasedBy: CLASSES[key].release, recoveryCall: CLASSES[key].call,
    }])),
    observed,
    lockedEscrowRaw: observed.lockedEscrowRaw, lockedEscrowFlop: observed.lockedEscrowFlop,
    actionableNowCount: observed.actionableNow.count, actionableNowEscrowFlop: observed.actionableNow.escrowFlop,
    fullRefundEligibleEscrowFlop: observed.fullAgentRefund.escrowFlop,
    settlementMinerPayableFlop: observed.settlementPayable.minerPayableFlop,
    disputedEscrowFlop: observed.disputed.escrowFlop,
    fullRefundDistinctAgents: agents.size,
    estimates,
    largestActionable: actionable.slice(0, TOP).map(r => ({ channelId: r.row.channelId, class: r.cls, state: r.row.state,
      escrowRaw: r.row.escrow.toString(), escrowFlop: flop(r.row.escrow), deadlineBlock: r.deadline?.toString() ?? null,
      blocksPastDeadline: r.deadline === null ? null : (B - r.deadline).toString(), recoveryCall: CLASSES[r.cls].call,
      ...(r.minerPayable !== undefined ? { minerPayableFlop: flop(r.minerPayable), agentRemainderFlop: flop(r.agentRemainder) } : {}) })),
    notes: [
      'Escrow is the value recorded in each record at the census block. Closed records are counted but not summed.',
      'Actionable means a permissionless call passes its deadline guard at the census block; no call was dry-run. Each call costs a transaction fee.',
      'Only timeout, expire_force_open and expire_toploc_escalation refund the agent in full. finalize pays the miner its posted tariff first.',
      'Disputed and frozen channels are reported apart: their payout depends on the dispute phase.',
    ],
  };

  const blockRef = `${census.at.basis === 'pinned_block' ? 'pinned' : 'finalized'} block ${B}`;
  const scope = census.complete ? `all ${records.length} channel records` : `a ${records.length}-record sample`;
  const e = estimates?.available ? estimates : null;
  findings.push(finding({
    code: census.complete ? 'ESCROW_CENSUS_COMPLETE' : 'ESCROW_CENSUS_PARTIAL', category: 'escrow', severity: 'info',
    confidence: 'confirmed', origin: null,
    title: census.complete ? 'Escrow census covers every channel record' : 'Escrow census covers a uniform sample of channel records',
    summary: `Observed: ${observed.lockedEscrowFlop} FLOP is held by ${observed.lockedCount} channel(s) that are not closed, in ${scope} at ${blockRef}${
      census.complete ? '.' : '. Observed totals are lower bounds for the network.'}${
      e ? ` Statistical estimate, not an observation: about ${e.totalRecords.display.estimate} records (SE ${e.totalRecords.display.standardError}) and ${e.lockedEscrow.display.estimate} FLOP held (SE ${e.lockedEscrow.display.standardError}; one-sided 95% lower bound ${e.lockedEscrow.display.lower95OneSided}).` : ''}`,
    evidence: data.escrowCensus.coverage,
    recommendations: census.complete ? [] : [`Raise --max-records (up to ${CENSUS_MAX_RECORDS}) for a larger sample.`],
  }));
  if (observed.actionableNow.count) {
    findings.push(finding({
      code: 'ESCROW_ACTIONABLE_PAST_DEADLINE', category: 'escrow', severity: 'warn', confidence: 'likely', origin: 'upstream',
      title: 'Escrow sits in channels whose recovery or settlement deadline has passed',
      summary: `Observed: ${observed.actionableNow.count} channel(s) holding ${observed.actionableNow.escrowFlop} FLOP${census.complete ? '' : ' (at least, in the sample)'} pass a permissionless call's deadline guard at ${blockRef}. ${observed.fullAgentRefund.count} would refund ${observed.fullAgentRefund.escrowFlop} FLOP to the agents in full; ${observed.settlementPayable.count} await finalize, which pays ${observed.settlementPayable.minerPayableFlop} FLOP to miners and at most ${observed.settlementPayable.agentRemainderFlop} FLOP to agents.${
        auxComplete ? '' : ' Some gating maps were not fully read, so disputes or escalations may be missed.'}`,
      evidence: { legacyCode: 'ESCROW_STUCK_RECOVERABLE', actionabilityBasis: data.escrowCensus.actionabilityBasis,
        classes: Object.fromEntries(Object.keys(CLASSES).filter(key => ACTIONABLE.includes(CLASSES[key].bucket))
          .map(key => [key, data.escrowCensus.classes[key]])),
        largestActionable: data.escrowCensus.largestActionable },
      recommendations: ['Inspect one channel with `flop-inspect channel <id>` before acting. FLOP Inspect never submits a call.'],
    }));
  }
  if (observed.disputed.count) {
    findings.push(finding({ code: 'ESCROW_DISPUTED_OR_FROZEN', category: 'escrow', severity: 'info', confidence: 'confirmed', origin: null,
      title: 'Some escrow is held by disputed or frozen channels',
      summary: `Observed: ${observed.disputed.count} channel(s) holding ${observed.disputed.escrowFlop} FLOP have an open dispute or TOPLOC escalation. Their payout depends on the dispute phase.` }));
  }
  if (observed.otherUnverified.count) {
    findings.push(finding({ code: 'ESCROW_PAYOUT_UNVERIFIED', category: 'escrow', severity: 'info', confidence: 'confirmed', origin: null,
      title: 'Some held escrow has an unverified release path',
      summary: `Observed: ${observed.otherUnverified.count} channel(s) holding ${observed.otherUnverified.escrowFlop} FLOP are forward channels, extended windows or past-window settlements without a tariff entry. They are not counted as actionable.` }));
  }
  if (!auxComplete) {
    findings.push(finding({ code: 'ESCROW_GATING_MAPS_INCOMPLETE', category: 'escrow', severity: 'warn', confidence: 'confirmed',
      origin: Object.values(auxStatus).some(item => item.status === 'unavailable') ? 'compatibility' : 'local_implementation',
      title: 'Not every settlement-gating map was read in full',
      summary: `Map status: ${GATING_MAPS.map(name => `${name} ${auxStatus[name].status}`).join(', ')}. Actionable classes rest on deadlines alone.` }));
  }
  if (totals.unrecognized.count) {
    findings.push(finding({ code: 'ESCROW_STATE_UNRECOGNIZED', category: 'escrow', severity: 'warn', confidence: 'confirmed',
      origin: 'compatibility', title: 'Some channel records use an unknown state',
      summary: `${totals.unrecognized.count} record(s) were not classified and are excluded from the totals.` }));
  }
  return { findings, data, errors };
}
