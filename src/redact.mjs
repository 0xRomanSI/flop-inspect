// A shareable projection. Only enumerated fields cross this boundary.
const metrics = {
  chain: ['finalizedNumber', 'bestNumber', 'finalityLagBlocks', 'specVersion', 'transactionVersion'],
  feeMultiplier: ['sampleCount', 'requestedSamples', 'min', 'max', 'median', 'medianRaw'],
  feeQuote: ['raw', 'flop', 'illustrative'],
  faucet: ['agentLaneReady', 'signerMatches'],
  offersSummary: ['totalOffers', 'rejected', 'withinBudget', 'failedPages', 'partial',
    'signaturesVerified', 'passesSampledChainChecks', 'conflictingNonces', 'pagesRead', 'rowsScanned', 'tariffKnown', 'scanComplete'],
  preflight: ['chainBlocked', 'mode', 'status', 'feeCongestion', 'cheapestTotalKind'],
  escrowCensus: ['finalizedBlock', 'totalsBasis', 'lockedEscrowFlop', 'recoverableNowCount', 'recoverableNowEscrowFlop',
    'fullRefundEligibleEscrowFlop', 'recoverableDistinctAgents', 'maxBlocksOverdue'],
  runtime: ['specVersion', 'transactionVersion', 'expectedTransactionVersion'],
  terminalProof: ['block', 'outcome', 'paid', 'cooperative', 'authenticatedFinality', 'stateInclusionVerified',
    'receiptSignatureVerified'],
  receipt: ['signatureValid', 'channelKeyBound', 'transcriptVerified', 'authenticatedFinality'],
  readiness: ['signatureValid', 'endpointAuthorized'],
  checkpoint: ['block', 'authenticatedFinality', 'stateInclusionVerified'],
  channel: ['onChainState', 'finalizedBlock', 'terminalBlockBasis'],
  voucherCampaign: ['status', 'expiresAtMs'],
};
// Text fields cross the boundary only as one of these fixed values. Chain-provided text never does.
const enums = {
  'channel.onChainState': ['Open', 'Settling', 'Closed', 'PendingAck', 'Absent'],
  'channel.terminalBlockBasis': ['user_supplied', 'storage_search', 'explorer_hint'],
  'terminalProof.outcome': ['settled', 'forward_settled', 'timeout_refund', 'force_open_expired',
    'degraded_refund', 'toploc_inconclusive_refund'],
  'voucherCampaign.status': ['active', 'expired', 'closed', 'never_enabled'],
  'preflight.mode': ['wallet', 'estimate'],
  'preflight.status': ['blocked', 'estimated', 'estimated_affordable', 'inconclusive'],
  'preflight.feeCongestion': ['normal', 'elevated', 'high'],
  'preflight.cheapestTotalKind': ['upper_bound', 'lower_bound', 'unknown'],
  'escrowCensus.totalsBasis': ['observed_complete', 'observed_lower_bound'],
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
