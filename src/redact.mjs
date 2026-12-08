import { DIRECT_SESSION_VOCABULARY } from './checks/diagnose.mjs';

// A shareable projection. Only enumerated fields cross this boundary.
//
// Block heights tied to one channel (its closing block, a deadline of the most overdue channel) are
// quasi-identifiers: with the outcome, a block explorer finds the channel. They never cross. Block
// references of the chain head and of an aggregate census stay, because they make a report reproducible.
//
// Redaction is not anonymity. Public chain values remain public: a census over few records, or a
// bucket that holds one channel, discloses that channel's escrow, and a block reference with an amount
// can be matched against public state.
const metrics = {
  chain: ['finalizedNumber', 'bestNumber', 'finalityLagBlocks', 'specVersion', 'transactionVersion'],
  feeMultiplier: ['sampleCount', 'requestedSamples', 'min', 'max', 'median', 'medianRaw'],
  feeQuote: ['raw', 'flop', 'illustrative'],
  feeHistory: ['hours', 'requested', 'readable', 'min', 'median', 'max', 'aboveHigh'],
  faucet: ['agentLaneReady', 'signerMatches'],
  offersSummary: ['totalOffers', 'rejected', 'withinBudget', 'failedPages', 'partial', 'pagesRequested', 'pageBudget',
    'signaturesVerified', 'passesSampledChainChecks', 'conflictingNonces', 'pagesRead', 'rowsScanned', 'tariffKnown', 'scanComplete',
    'precisionMismatches', 'identityUnverified'],
  preflight: ['chainBlocked', 'mode', 'status', 'feeCongestion', 'cheapestTotalKind', 'spendAuthorization'],
  escrowCensus: ['finalizedBlock', 'scope', 'totalsBasis', 'actionabilityBasis', 'semanticBasis', 'runtimeGateStatus',
    'lockedEscrowFlop', 'deadlineConditionMetCount', 'deadlineConditionMetEscrowFlop', 'fullAgentRefundEscrowFlop',
    'settlementTariffGrossFlop', 'disputedEscrowFlop', 'otherUnverifiedEscrowFlop', 'heldStatusUnknownCount',
    'heldStatusUnknownEscrowFlop'],
  runtime: ['specVersion', 'transactionVersion', 'expectedTransactionVersion'],
  terminalProof: ['outcome', 'paid', 'cooperative', 'authenticatedFinality', 'stateInclusionVerified',
    'receiptSignatureVerified'],
  receipt: ['signatureValid', 'channelKeyBound', 'transcriptVerified', 'authenticatedFinality'],
  readiness: ['signatureValid', 'endpointAuthorized'],
  checkpoint: ['block', 'authenticatedFinality', 'stateInclusionVerified'],
  channel: ['onChainState', 'finalizedBlock', 'terminalBlockBasis', 'runtimeGateStatus'],
  voucherCampaign: ['status', 'expiresAtMs'],
  directSession: ['diagnosticsVersion', 'failureStage', 'failureCode', 'recoveryStage', 'recoveryCode', 'recoveryOutcome',
    'fundingOutcome', 'channelReported'],
};
// Text fields cross the boundary only as one of these fixed values. Chain-provided text never does.
const ds = DIRECT_SESSION_VOCABULARY;
const enums = {
  'directSession.failureStage': ds.failureStages,
  'directSession.failureCode': ds.failureCodes,
  'directSession.recoveryStage': ds.recoveryStages,
  'directSession.recoveryCode': ds.recoveryCodes,
  'directSession.recoveryOutcome': ds.outcomes,
  'directSession.fundingOutcome': ds.fundingOutcomes,
  'channel.onChainState': ['Open', 'Settling', 'Closed', 'PendingAck', 'Absent'],
  'channel.terminalBlockBasis': ['user_supplied', 'storage_search', 'explorer_hint'],
  'terminalProof.outcome': ['settled', 'forward_settled', 'timeout_refund', 'force_open_expired',
    'degraded_refund', 'toploc_inconclusive_refund', 'audit_data_forfeited', 'transcript_voided', 'fraud_upheld',
    'toploc_fraud_upheld'],
  'voucherCampaign.status': ['active', 'expired', 'closed', 'never_enabled'],
  'preflight.mode': ['wallet', 'estimate'],
  'preflight.status': ['blocked', 'scenario_estimated', 'scenario_within_wallet', 'inconclusive'],
  'preflight.feeCongestion': ['normal', 'elevated', 'high'],
  'preflight.cheapestTotalKind': ['scenario_estimate', 'unknown'],
  'preflight.spendAuthorization': ['none'],
  'escrowCensus.scope': ['complete_enumeration', 'bounded_partial_enumeration'],
  'escrowCensus.totalsBasis': ['observed_complete', 'observed_complete_held_status_unknown_for_some', 'observed_partial'],
  'escrowCensus.actionabilityBasis': ['deadline_conditions_with_all_gates_read', 'some_gates_unverified',
    'not_assessed_runtime_unqualified'],
  'escrowCensus.semanticBasis': ['qualified_runtime_at_census_block', 'raw_observation_only'],
  'escrowCensus.runtimeGateStatus': ['supported', 'unsupported', 'unknown'],
  'channel.runtimeGateStatus': ['supported', 'unsupported', 'unknown'],
};

export function redactReport(report) {
  const data = {};
  for (const [section, fields] of Object.entries(metrics)) {
    if (!report.data[section]) continue;
    const selected = Object.fromEntries(fields.flatMap(key => {
      const value = report.data[section][key];
      const safe = value === null || typeof value === 'boolean' || Number.isSafeInteger(value) ||
        (typeof value === 'string' && /^-?\d{1,39}(?:\.\d{1,18})?$/.test(value)) ||
        Boolean(enums[`${section}.${key}`]?.includes(value));
      return safe ? [[key, value]] : [];
    }));
    if (Object.keys(selected).length) data[section] = selected;
  }
  return {
    ...report, checkedAt: null, redacted: true, data,
    findings: report.findings.map(({ code, category, severity, origin, confidence }) => ({
      code, category, severity, origin, confidence,
      title: 'Details omitted from shareable report', summary: '', evidence: {}, recommendations: [],
    })),
    recommendations: [],
    errors: report.errors.map(({ fatal, origin }) => ({
      fatal, origin, source: 'redacted', message: 'Source details omitted from shareable report.',
    })),
  };
}
