// ComputeChannel escrow census at one finalized block: the head or a pinned block.
//
// The census is a deterministic, bounded enumeration of `ComputeChannel.Channels`. It reports exactly
// what it read: the block, the scan method and offset, the records read, their classes and the raw
// escrow sums. It makes no statement about records it did not read. A partial scan is not a statistical
// sample of the network, and v0.5.0 removed the extrapolations, standard errors and intervals that
// v0.4.x derived from it (see docs/escrow-methodology.md).
//
// Classes come from the shared classifier in ../channel-classify.mjs, with the gating maps read at the
// same block. A gate that could not be read never counts as absent: the record is `gates_unverified`.

import { finding, transportFailure } from '../model.mjs';
import { formatFlop, sanitizeText } from '../format.mjs';
import { BUCKETS, CLASSES, DEADLINE_MET_BUCKETS, DEADLINE_RULES, GATES, classifyChannel, classifyQualified } from '../channel-classify.mjs';
import { describeGate, qualifyRuntimeWithSdk } from '../runtime-gate.mjs';

export const CENSUS_DEFAULT_RECORDS = 10_000;
export const CENSUS_MAX_RECORDS = 50_000;
const TOP = 10;

/** Class of one census row at block `B`, from the census gate evidence. Kept for callers of 0.4.x. */
export function classifyRecord(row, B, gatesById) {
  return classifyChannel(row, B, gatesById?.get?.(row.channelId.toLowerCase()) ?? {});
}

const flop = value => formatFlop(value, 6);
const BLOCK_ERRORS = ['BLOCK_NOT_FINALIZED', 'BLOCK_UNKNOWN', 'BLOCK_HASH_MISMATCH', 'BLOCK_NOT_CANONICAL', 'BLOCK_IDENTITY_INCONSISTENT'];

export async function checkEscrow({ provider, profile = null, maxRecords = CENSUS_DEFAULT_RECORDS, atBlock = null, atHash = null }) {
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
    // A failed read is reported as a failed read (exit 3), never as an unknown or rejected block.
    const failure = transportFailure(error, { userSupplied: Boolean(provider.rpcOverridden) });
    errors.push({ source: 'escrowCensus', fatal: true, origin: failure.origin,
      message: error?.code === 'RPC_LIMIT' ? 'The census exceeded the per-connection read budget. Lower --max-records.'
        : `Finalized ComputeChannel records or the census block could not be read${failure.code ? ` (${failure.code})` : ''}.` });
    return { findings, data, errors };
  }

  const B = BigInt(census.at.number);
  const aux = census.auxiliary ?? {};
  const mapStatus = Object.fromEntries(GATES.map(name => [name, { status: aux[name]?.status ?? 'unavailable',
    count: aux[name]?.count ?? 0 }]));
  const records = census.records;
  // Records are interpreted only under a runtime qualified at the census block itself.
  const runtimeGate = await qualifyRuntimeWithSdk({ specName: census.at.specName ?? null, specVersion: census.at.specVersion ?? null,
    transactionVersion: census.at.transactionVersion ?? null }, profile, { operation: 'channel_classification', block: B });
  const rows = records.map(row => ({ row,
    ...classifyQualified(row, B, census.gates?.get?.(row.channelId.toLowerCase()) ?? {}, runtimeGate) }));

  const sum = list => list.reduce((a, b) => a + b, 0n);
  const inBucket = bucket => rows.filter(r => r.bucket === bucket);
  const bucketView = list => ({ count: list.length, escrowRaw: sum(list.map(r => r.row.escrow)).toString(),
    escrowFlop: flop(sum(list.map(r => r.row.escrow))) });
  const held = rows.filter(r => r.held === true);
  // Unrecognized and runtime-unqualified records: neither held nor released is established.
  const heldUnknown = rows.filter(r => r.held === null);
  const settlement = inBucket('settlement_payable');
  const deadlineMet = rows.filter(r => DEADLINE_MET_BUCKETS.includes(r.bucket));
  const unverifiedGates = rows.filter(r => r.cls === 'gates_unverified');
  const tariffGross = sum(settlement.map(r => r.tariffGross ?? 0n));
  const unusedGross = sum(settlement.map(r => r.unusedEscrowGross ?? 0n));

  const observed = {
    lockedCount: held.length, lockedEscrowRaw: sum(held.map(r => r.row.escrow)).toString(),
    lockedEscrowFlop: flop(sum(held.map(r => r.row.escrow))),
    fullAgentRefund: bucketView(inBucket('full_agent_refund')),
    settlementPayable: { ...bucketView(settlement),
      // finalize pays the verified work amount; the runtime then deducts an audit earmark from the miner
      // side and a refund penalty from the agent side. Neither deduction is computed here.
      tariffGrossRaw: tariffGross.toString(), tariffGrossFlop: flop(tariffGross), tariffKind: 'gross_posted_tariff',
      unusedEscrowGrossRaw: unusedGross.toString(), unusedEscrowGrossFlop: flop(unusedGross),
      unusedEscrowKind: 'gross_before_refund_penalty' },
    disputed: bucketView(inBucket('disputed')),
    otherUnverified: bucketView(inBucket('other_unverified')),
    lockedNotActionable: bucketView(inBucket('locked_not_actionable')),
    deadlineConditionMet: bucketView(deadlineMet),
    gatesUnverified: bucketView(unverifiedGates),
    // Face escrow of records whose held status is unknown. Never part of lockedEscrow.
    heldStatusUnknown: bucketView(heldUnknown),
  };
  const totals = Object.fromEntries(Object.keys(CLASSES).map(key => [key, { count: 0, escrow: 0n }]));
  for (const r of rows) { totals[r.cls].count += 1; if (r.held !== false) totals[r.cls].escrow += r.row.escrow; }
  const agents = new Set(inBucket('full_agent_refund').filter(r => r.row.agent).map(r => r.row.agent));
  deadlineMet.sort((a, b) => a.row.escrow === b.row.escrow ? (a.row.channelId < b.row.channelId ? -1 : 1)
    : a.row.escrow > b.row.escrow ? -1 : 1);
  const allGatesRead = unverifiedGates.length === 0;
  const qualified = runtimeGate.status === 'supported';
  // A held sum is exact only when every record read has a known held status.
  const exactHeld = census.complete && heldUnknown.length === 0;

  data.escrowCensus = {
    evidenceBasis: provider.sourceMode === 'live' ? 'rpc_observation' : 'fixture',
    scope: census.complete ? 'complete_enumeration' : 'bounded_partial_enumeration',
    // Every value below is an exact observation of the records read.
    totalsBasis: exactHeld ? 'observed_complete' : census.complete ? 'observed_complete_held_status_unknown_for_some' : 'observed_partial',
    runtimeGate,
    semanticBasis: qualified ? 'qualified_runtime_at_census_block' : 'raw_observation_only',
    finalizedBlock: B.toString(), finalizedHash: census.at.hash ?? null,
    block: { number: B.toString(), hash: census.at.hash ?? null, basis: census.at.basis ?? 'finalized_head',
      hashVerified: census.at.hashVerified ?? false, specVersion: census.at.specVersion ?? null,
      finalizedHeadAtRun: census.at.finalizedHead?.toString() ?? null },
    coverage: {
      complete: census.complete, recordsScanned: records.length, pagesRead: census.pages, maxRecords,
      method: 'deterministic_bounded_enumeration',
      order: 'Blake2_128 key-hash order, starting at an offset derived from the census block hash and wrapping once',
      offset: census.offset !== undefined ? '0x' + census.offset.toString(16).padStart(32, '0') : null,
      offsetDerivation: 'blake2_128("flop-inspect/census-offset/v1" || census block hash)',
      interpretation: census.complete
        ? 'every record at this block'
        : 'only the records read; not a statistical sample, and nothing is inferred about records outside the scan',
    },
    // For a partial scan, each observed sum is a floor for the same quantity over all records at this
    // block: the values are nonnegative and every counted record exists and is classified with read gates.
    observedFloor: exactHeld ? null : {
      kind: 'deterministic_lower_floor',
      appliesTo: ['lockedEscrow', 'fullAgentRefund', 'settlementPayable', 'disputed', 'deadlineConditionMet'],
      note: census.complete
        ? 'Every record was read, but some have an unknown held status and are excluded from the held sums, so each sum is a floor. heldStatusUnknown reports their face escrow.'
        : 'The network-wide value at this block is at least the observed value. This is not a confidence bound, and no upper bound follows.',
    },
    auxiliaryMaps: mapStatus,
    gateLookups: census.gateLookups ?? null,
    // Actionability is assessed only under a qualified runtime; otherwise no deadline condition was evaluated.
    actionabilityBasis: !qualified ? 'not_assessed_runtime_unqualified'
      : allGatesRead ? 'deadline_conditions_with_all_gates_read' : 'some_gates_unverified',
    runtimeGateStatus: runtimeGate.status,
    heldStatusUnknownCount: heldUnknown.length,
    heldStatusUnknownEscrowFlop: observed.heldStatusUnknown.escrowFlop,
    deadlineRules: DEADLINE_RULES,
    classes: Object.fromEntries(Object.entries(totals).map(([key, value]) => [key, {
      count: value.count, escrowRaw: CLASSES[key].held ? value.escrow.toString() : null,
      escrowFlop: CLASSES[key].held ? flop(value.escrow) : null,
      ...(CLASSES[key].held === null ? { faceEscrowRaw: value.escrow.toString(), heldStatus: 'unknown' } : {}),
      bucket: CLASSES[key].bucket,
      releasedBy: CLASSES[key].release, recoveryCall: CLASSES[key].call,
      deadlineRule: CLASSES[key].rule ? DEADLINE_RULES[CLASSES[key].rule].rule : null,
    }])),
    observed,
    lockedEscrowRaw: observed.lockedEscrowRaw, lockedEscrowFlop: observed.lockedEscrowFlop,
    deadlineConditionMetCount: observed.deadlineConditionMet.count,
    deadlineConditionMetEscrowFlop: observed.deadlineConditionMet.escrowFlop,
    fullAgentRefundEscrowFlop: observed.fullAgentRefund.escrowFlop,
    settlementTariffGrossFlop: observed.settlementPayable.tariffGrossFlop,
    disputedEscrowFlop: observed.disputed.escrowFlop,
    otherUnverifiedEscrowFlop: observed.otherUnverified.escrowFlop,
    fullRefundDistinctAgents: agents.size,
    largestDeadlineMet: deadlineMet.slice(0, TOP).map(r => ({ channelId: r.row.channelId, class: r.cls, state: r.row.state,
      escrowRaw: r.row.escrow.toString(), escrowFlop: flop(r.row.escrow), deadlineBlock: r.deadline?.toString() ?? null,
      deadlineRule: r.deadlineRule, blocksPastDeadline: r.deadline === null ? null : (B - r.deadline).toString(),
      recoveryCall: r.recoveryCall,
      ...(r.tariffGross !== undefined ? { tariffGrossFlop: flop(r.tariffGross), unusedEscrowGrossFlop: flop(r.unusedEscrowGross) } : {}) })),
    notes: [
      'Escrow is the value recorded in each record at the census block. Closed records are counted but not summed.',
      'A met deadline condition means the SDK predicate holds at the census block. It is not an authorization, no call was dry-run, and other pallet guards can still reject a call. Each call costs a fee.',
      'Only timeout, expire_force_open and expire_toploc_escalation refund the agent in full. finalize pays the verified work amount first; tariffs are gross, before the audit earmark and the refund penalty.',
      'Disputed and frozen channels, and records whose gates could not be read, are reported apart and never counted as past a deadline.',
      'A small census can disclose individual public-record values. Redaction removes identifiers, not those values.',
    ],
  };

  const blockRef = `${census.at.basis === 'pinned_block' ? 'pinned' : 'finalized'} block ${B}`;
  const scope = census.complete ? `all ${records.length} channel records` : `${records.length} records read by a bounded scan`;
  findings.push(finding({
    code: census.complete ? 'ESCROW_CENSUS_COMPLETE' : 'ESCROW_CENSUS_PARTIAL', category: 'escrow', severity: 'info',
    confidence: 'confirmed', origin: null,
    title: census.complete ? 'Escrow census covers every channel record' : 'Escrow census read a bounded subset of channel records',
    summary: qualified
      ? `Observed: ${observed.lockedEscrowFlop} FLOP is held by ${observed.lockedCount} channel(s) that are not closed, in ${scope} at ${blockRef}.${
        census.complete ? '' : ' This describes the records read only. It is not a network-wide estimate, and records outside the scan may hold more.'}${
        heldUnknown.length ? ` ${heldUnknown.length} record(s) with ${observed.heldStatusUnknown.escrowFlop} FLOP face escrow have an unknown held status and are excluded, so the held sum is a floor.` : ''}`
      : `Read ${scope} at ${blockRef}. The runtime at that block is not qualified for channel classification, so no record is classified and no held, refund or deadline total is asserted.`,
    evidence: data.escrowCensus.coverage,
    recommendations: census.complete ? [] : [`Raise --max-records (up to ${CENSUS_MAX_RECORDS}) to read more records.`],
  }));
  if (!qualified) {
    findings.push(finding({
      code: 'ESCROW_RUNTIME_NOT_QUALIFIED', category: 'escrow', severity: 'warn', confidence: 'confirmed',
      origin: runtimeGate.status === 'unsupported' ? 'compatibility' : 'unknown',
      title: 'Census records are not interpreted: the runtime at the census block is not qualified',
      summary: `Runtime at ${blockRef}: ${describeGate(runtimeGate)}. ${heldUnknown.length} record(s) with ${observed.heldStatusUnknown.escrowFlop} FLOP face escrow are reported as raw observations only. No recovery, refund or settlement condition is asserted.`,
      evidence: { runtimeGate, heldStatusUnknown: observed.heldStatusUnknown },
      recommendations: ['Check `flop-inspect runtime`, and use a release that qualifies this runtime before relying on census classes.'],
    }));
  }
  if (observed.deadlineConditionMet.count) {
    findings.push(finding({
      code: 'ESCROW_PAST_DEADLINE_CONDITION', category: 'escrow', severity: 'warn', confidence: 'confirmed', origin: 'unknown',
      title: 'Escrow sits in channels whose recovery or settlement deadline condition holds',
      summary: `Observed: ${observed.deadlineConditionMet.count} read channel(s) holding ${observed.deadlineConditionMet.escrowFlop} FLOP meet a permissionless call's deadline condition at ${blockRef}, with every gate read. ${observed.fullAgentRefund.count} hold ${observed.fullAgentRefund.escrowFlop} FLOP on a full-refund path; ${observed.settlementPayable.count} await finalize, with ${observed.settlementPayable.tariffGrossFlop} FLOP of gross posted tariff. A deadline condition is not an authorization and does not show that a call would succeed.`,
      evidence: { legacyCode: 'ESCROW_ACTIONABLE_PAST_DEADLINE', actionabilityBasis: data.escrowCensus.actionabilityBasis,
        classes: Object.fromEntries(Object.keys(CLASSES).filter(key => DEADLINE_MET_BUCKETS.includes(CLASSES[key].bucket))
          .map(key => [key, data.escrowCensus.classes[key]])),
        largestDeadlineMet: data.escrowCensus.largestDeadlineMet },
      recommendations: ['Inspect one channel with `flop-inspect channel <id>` before any decision. FLOP Inspect never submits a call.'],
    }));
  }
  if (observed.disputed.count) {
    findings.push(finding({ code: 'ESCROW_DISPUTED_OR_FROZEN', category: 'escrow', severity: 'info', confidence: 'confirmed', origin: null,
      title: 'Some escrow is held by disputed or frozen channels',
      summary: `Observed: ${observed.disputed.count} channel(s) holding ${observed.disputed.escrowFlop} FLOP have an open dispute or TOPLOC escalation. Their payout depends on the dispute phase.` }));
  }
  const pathUnverified = observed.otherUnverified.count - observed.gatesUnverified.count;
  if (pathUnverified > 0) {
    findings.push(finding({ code: 'ESCROW_PAYOUT_UNVERIFIED', category: 'escrow', severity: 'info', confidence: 'confirmed', origin: null,
      title: 'Some held escrow has an unverified release path',
      summary: `Observed: ${pathUnverified} channel(s) are forward channels, extended windows, past-window settlements without a tariff entry or contradictory settlements. They are not counted as past a deadline.` }));
  }
  if (totals.settling_state_contradictory.count) {
    findings.push(finding({ code: 'ESCROW_STATE_CONTRADICTORY', category: 'escrow', severity: 'warn', confidence: 'confirmed',
      origin: 'unknown', title: 'Some settlements post a tariff above their escrow',
      summary: `${totals.settling_state_contradictory.count} Settling record(s) carry a SettlementTariffPay value above the channel escrow, which the protocol rejects. They are reported as unverified, neither corrected nor capped. This does not by itself establish a chain defect.` }));
  }
  if (!allGatesRead) {
    const notComplete = GATES.filter(name => mapStatus[name].status !== 'complete');
    findings.push(finding({ code: 'ESCROW_GATING_MAPS_INCOMPLETE', category: 'escrow', severity: 'warn', confidence: 'confirmed',
      origin: notComplete.some(name => mapStatus[name].status === 'unavailable') ? 'compatibility' : 'unknown',
      title: 'Some dispute, escalation or settlement gates could not be read',
      summary: `Map status: ${GATES.map(name => `${name} ${mapStatus[name].status}`).join(', ')}. ${observed.gatesUnverified.count} held record(s) holding ${observed.gatesUnverified.escrowFlop} FLOP have an unread gate and are counted as unverified, not as past a deadline.` }));
  } else if (GATES.some(name => mapStatus[name].status !== 'complete')) {
    findings.push(finding({ code: 'ESCROW_GATES_READ_PER_ID', category: 'escrow', severity: 'info', confidence: 'confirmed', origin: null,
      title: 'Some gating maps were read per channel instead of in full',
      summary: `Map status: ${GATES.map(name => `${name} ${mapStatus[name].status}`).join(', ')}. Every held record's gates were read individually at the census block.` }));
  }
  if (totals.unrecognized.count) {
    findings.push(finding({ code: 'ESCROW_STATE_UNRECOGNIZED', category: 'escrow', severity: 'warn', confidence: 'confirmed',
      origin: 'compatibility', title: 'Some channel records use an unknown state',
      summary: `${totals.unrecognized.count} record(s) were not classified. Their held status is unknown: they are excluded from every held and refund total and reported under heldStatusUnknown, and the totals are floors.` }));
  }
  return { findings, data, errors };
}

export { BUCKETS };
