// Network-wide ComputeChannel escrow census at one finalized block.
//
// Every record is classified by state and by whether its deadline has passed. Only records that are
// not Closed hold escrow: a Closed record keeps its opening escrow value after the funds were paid
// out or refunded, so it is counted but never summed as locked.

import { finding } from '../model.mjs';
import { formatFlop, sanitizeText } from '../format.mjs';

export const CENSUS_DEFAULT_RECORDS = 10_000;
export const CENSUS_MAX_RECORDS = 50_000;
const TOP = 10;

// Class → how escrow is released, per the yellowpaper call table (Appendix, ComputeChannel calls).
const CLASSES = {
  open_active: { state: 'Open', locked: true, recoverable: false, call: null, release: 'settlement or timeout after maxDuration' },
  open_timeout_eligible: { state: 'Open', locked: true, recoverable: true, call: 'computeChannel.timeout',
    release: 'full refund to the agent' },
  settling_challenge: { state: 'Settling', locked: true, recoverable: false, call: null, release: 'finalize after challengeEnd' },
  settling_finalize_eligible: { state: 'Settling', locked: true, recoverable: true, call: 'computeChannel.finalize',
    release: 'claimed payment to the miner, the rest to the agent less the refund penalty' },
  pending_ack_waiting: { state: 'PendingAck', locked: true, recoverable: false, call: null, release: 'force_ack or expiry after ackDeadline' },
  pending_ack_expirable: { state: 'PendingAck', locked: true, recoverable: true, call: 'computeChannel.expire_force_open',
    release: 'full refund to the agent' },
  closed: { state: 'Closed', locked: false, recoverable: false, call: null, release: 'already released' },
  unrecognized: { state: null, locked: false, recoverable: false, call: null, release: 'unknown' },
};

function classify(row, finalized) {
  if (row.state === 'Open') return finalized > row.openedAt + row.maxDuration ? ['open_timeout_eligible', row.openedAt + row.maxDuration]
    : ['open_active', row.openedAt + row.maxDuration];
  if (row.state === 'Settling') return row.challengeEnd !== null && finalized > row.challengeEnd
    ? ['settling_finalize_eligible', row.challengeEnd] : ['settling_challenge', row.challengeEnd];
  // Same rule as the official SDK's recovery path: expiry once the finalized block is past ackDeadline.
  if (row.state === 'PendingAck') return row.ackDeadline !== null && finalized > row.ackDeadline
    ? ['pending_ack_expirable', row.ackDeadline] : ['pending_ack_waiting', row.ackDeadline];
  if (row.state === 'Closed') return ['closed', null];
  return ['unrecognized', null];
}

export async function checkEscrow({ provider, maxRecords = CENSUS_DEFAULT_RECORDS }) {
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
    findings.push(finding({ code: 'GENESIS_MISMATCH', category: 'escrow', severity: 'fail', confidence: 'confirmed',
      title: 'Cannot take an escrow census due to genesis mismatch', summary: 'The RPC serves a different network.' }));
    return { findings, data, errors };
  }
  let census;
  try {
    census = await provider.getChannelCensus({ maxRecords });
  } catch (error) {
    errors.push({ source: 'escrowCensus', fatal: true,
      message: error?.code === 'RPC_LIMIT' ? 'The census exceeded the per-connection read budget. Lower --max-records.'
        : 'Finalized ComputeChannel records could not be enumerated.' });
    return { findings, data, errors };
  }

  const finalized = census.at.number;
  const totals = Object.fromEntries(Object.keys(CLASSES).map(key => [key, { count: 0, escrow: 0n }]));
  const recoverable = [];
  const agents = new Set();
  let maxOverdue = 0n;
  for (const row of census.records) {
    const [cls, deadline] = classify(row, finalized);
    totals[cls].count += 1;
    if (CLASSES[cls].locked) totals[cls].escrow += row.escrow;
    if (CLASSES[cls].recoverable) {
      const overdue = finalized - deadline;
      if (overdue > maxOverdue) maxOverdue = overdue;
      if (row.agent) agents.add(row.agent);
      recoverable.push({ channelId: row.channelId, class: cls, state: row.state, escrow: row.escrow,
        deadlineBlock: deadline, blocksOverdue: overdue, recoveryCall: CLASSES[cls].call });
    }
  }
  const sum = keys => keys.reduce((acc, key) => acc + totals[key].escrow, 0n);
  const count = keys => keys.reduce((acc, key) => acc + totals[key].count, 0);
  const recoverableKeys = Object.keys(CLASSES).filter(key => CLASSES[key].recoverable);
  const lockedKeys = Object.keys(CLASSES).filter(key => CLASSES[key].locked);
  const refundKeys = ['open_timeout_eligible', 'pending_ack_expirable'];
  recoverable.sort((a, b) => a.escrow === b.escrow ? (a.channelId < b.channelId ? -1 : 1) : a.escrow > b.escrow ? -1 : 1);

  const flop = value => formatFlop(value, 6);
  function extrapolate() {
    const f = census.keySpaceCovered;
    if (census.complete || !(f > 0 && f < 1)) return null;
    const scale = value => BigInt(Math.round(Number(value) / f));
    const recoverableCount = count(recoverableKeys);
    return {
      kind: 'estimate', basis: 'uniform_key_hash_prefix', keyHasher: census.keyHasher, keySpaceCovered: f,
      estimatedTotalRecords: Math.round(census.records.length / f),
      estimatedRecoverableCount: Math.round(recoverableCount / f),
      estimatedRecoverableEscrowFlop: flop(scale(sum(recoverableKeys))),
      estimatedLockedEscrowFlop: flop(scale(sum(lockedKeys))),
      // Binomial relative error of a count; escrow values are heavy-tailed, so their error is larger.
      countRelativeStdError: recoverableCount ? Number((1 / Math.sqrt(recoverableCount)).toFixed(4)) : null,
      note: 'Scaled from a uniform sample of channel IDs. Escrow estimates are less precise than counts because a few large channels dominate.',
    };
  }
  data.escrowCensus = {
    evidenceBasis: provider.sourceMode === 'live' ? 'rpc_observation' : 'fixture',
    // The counts and sums below are observed. Only `extrapolation` is a statistical estimate.
    totalsBasis: census.complete ? 'observed_complete' : 'observed_lower_bound',
    finalizedBlock: finalized.toString(), finalizedHash: census.at.hash ?? null,
    coverage: {
      complete: census.complete, recordsScanned: census.records.length, pagesRead: census.pages,
      maxRecords, order: 'storage key order (hashed channel ID), not time or value',
      interpretation: census.complete ? 'all records at this block' : 'the first records in key order; totals are lower bounds for the network',
    },
    classes: Object.fromEntries(Object.entries(totals).map(([key, value]) => [key, {
      count: value.count, escrowRaw: CLASSES[key].locked ? value.escrow.toString() : null,
      escrowFlop: CLASSES[key].locked ? flop(value.escrow) : null, releasedBy: CLASSES[key].release,
      recoveryCall: CLASSES[key].call,
    }])),
    lockedEscrowRaw: sum(lockedKeys).toString(), lockedEscrowFlop: flop(sum(lockedKeys)),
    recoverableNowCount: count(recoverableKeys), recoverableNowEscrowRaw: sum(recoverableKeys).toString(),
    recoverableNowEscrowFlop: flop(sum(recoverableKeys)),
    fullRefundEligibleEscrowFlop: flop(sum(refundKeys)),
    recoverableDistinctAgents: agents.size, maxBlocksOverdue: maxOverdue.toString(),
    extrapolation: extrapolate(),
    largestRecoverable: recoverable.slice(0, TOP).map(row => ({ ...row, escrow: undefined, escrowFlop: flop(row.escrow),
      escrowRaw: row.escrow.toString(), deadlineBlock: row.deadlineBlock.toString(), blocksOverdue: row.blocksOverdue.toString() })),
    notes: [
      'Escrow is the value recorded in each record at this block. Closed records are counted but not summed.',
      'Recoverable means a permissionless call is valid now. Each recovery call costs its own transaction fee.',
      'finalize splits escrow between miner and agent, so only timeout and expire_force_open refund the agent in full.',
    ],
  };

  const scope = census.complete ? `all ${census.records.length} channel records` : `the first ${census.records.length} channel records in key order (partial)`;
  findings.push(finding({
    code: census.complete ? 'ESCROW_CENSUS_COMPLETE' : 'ESCROW_CENSUS_PARTIAL', category: 'escrow', severity: 'info',
    confidence: 'confirmed', origin: null,
    title: census.complete ? 'Escrow census covers every channel record' : 'Escrow census covers a bounded prefix of channel records',
    summary: `Observed: ${flop(sum(lockedKeys))} FLOP is held by ${count(lockedKeys)} channel(s) that are not closed, in ${scope} at finalized block ${finalized}${
      census.complete ? '.' : '. These observed totals are lower bounds for the network.'}${
      data.escrowCensus.extrapolation ? ` Statistical estimate, not an observation: the scan covers ${(data.escrowCensus.extrapolation.keySpaceCovered * 100).toFixed(1)}% of the uniform key space, which scales to about ${data.escrowCensus.extrapolation.estimatedTotalRecords} records and ${data.escrowCensus.extrapolation.estimatedRecoverableEscrowFlop} FLOP recoverable network-wide.` : ''}`,
    evidence: data.escrowCensus.coverage,
    recommendations: census.complete ? [] : [`Raise --max-records (up to ${CENSUS_MAX_RECORDS}) for fuller coverage.`],
  }));
  if (count(recoverableKeys)) {
    findings.push(finding({
      code: 'ESCROW_STUCK_RECOVERABLE', category: 'escrow', severity: 'warn', confidence: census.complete ? 'confirmed' : 'likely',
      origin: 'upstream', title: 'Escrow sits in channels past their recovery deadline',
      summary: `${count(recoverableKeys)} channel(s) holding ${flop(sum(recoverableKeys))} FLOP${census.complete ? '' : ' (at least)'} are past a deadline: ${totals.open_timeout_eligible.count} Open past maxDuration, ${totals.pending_ack_expirable.count} unacknowledged force-opens, ${totals.settling_finalize_eligible.count} Settling past the challenge window. ${flop(sum(refundKeys))} FLOP of it returns to the agents in full once the recovery call is made.`,
      evidence: { classes: Object.fromEntries(recoverableKeys.map(key => [key, data.escrowCensus.classes[key]])),
        largestRecoverable: data.escrowCensus.largestRecoverable },
      recommendations: ['Agents can recover their own escrow with the named permissionless call. Inspect one channel with `flop-inspect channel <id>` first. FLOP Inspect never submits it.'],
    }));
  }
  if (totals.unrecognized.count) {
    findings.push(finding({ code: 'ESCROW_STATE_UNRECOGNIZED', category: 'escrow', severity: 'warn', confidence: 'confirmed',
      origin: 'compatibility', title: 'Some channel records use an unknown state',
      summary: `${totals.unrecognized.count} record(s) were not classified and are excluded from the totals.` }));
  }
  return { findings, data, errors };
}
