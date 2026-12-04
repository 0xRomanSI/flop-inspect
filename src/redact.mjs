// A shareable projection. Only enumerated fields cross this boundary.
const metrics = {
  chain: ['finalizedNumber', 'bestNumber', 'finalityLagBlocks', 'specVersion', 'transactionVersion'],
  feeMultiplier: ['sampleCount', 'requestedSamples', 'min', 'max', 'median', 'medianRaw'],
  feeQuote: ['raw', 'flop', 'illustrative'],
  faucet: ['agentLaneReady', 'signerMatches'],
  offersSummary: ['totalOffers', 'rejected', 'withinBudget', 'failedPages', 'partial',
    'signaturesVerified', 'passesSampledChainChecks', 'conflictingNonces'],
  preflight: ['chainBlocked'],
  runtime: ['specVersion', 'transactionVersion', 'expectedTransactionVersion'],
  terminalProof: ['block', 'paid', 'cooperative', 'authenticatedFinality', 'stateInclusionVerified',
    'receiptSignatureVerified'],
  receipt: ['signatureValid', 'channelKeyBound', 'transcriptVerified', 'authenticatedFinality'],
  readiness: ['signatureValid', 'endpointAuthorized'],
  checkpoint: ['block', 'authenticatedFinality', 'stateInclusionVerified'],
};

export function redactReport(report) {
  const data = {};
  for (const [section, fields] of Object.entries(metrics)) {
    if (!report.data[section]) continue;
    const selected = Object.fromEntries(fields.flatMap(key => {
      const value = report.data[section][key];
      const safe = value === null || typeof value === 'boolean' || Number.isSafeInteger(value) ||
        (typeof value === 'string' && /^-?\d{1,39}(?:\.\d{1,18})?$/.test(value));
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
