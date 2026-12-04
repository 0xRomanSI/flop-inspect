// Structured diagnostic report schema, finding builders, and exit-code mapping.

export const SCHEMA_VERSION = 'flop-doctor/v1';

export const SEVERITIES = ['ok', 'info', 'warn', 'fail'];
export const CONFIDENCES = ['confirmed', 'likely', 'unknown'];

const SEVERITY_RANK = { fail: 3, warn: 2, info: 1, ok: 0 };

function defaultOrigin(code, severity) {
  if (['ok', 'info'].includes(severity)) return null;
  if (/^(GENESIS_MISMATCH|FAUCET_PIN_MISMATCH|OFFERS_EXCEED_BUDGET|EMPTY_ERROR_INPUT|MODEL_FILTER_NO_MATCH)/.test(code)) return 'configuration';
  if (/^(RUNTIME_|SDK_|LOCAL_PACKAGE_)/.test(code)) return 'compatibility';
  if (/^(RPC_|FAUCET_|GATEWAY_|FEE_|FINALITY_|HEAD_TIMESTAMP_|OFFER_FEEDS_|MINER_)/.test(code)) return 'upstream';
  return 'unknown';
}

/** Create a normalized diagnostic finding. */
export function finding({
  code,
  category,
  severity,
  confidence,
  title,
  summary,
  evidence = {},
  recommendations = [],
  origin = defaultOrigin(code, severity),
}) {
  if (!SEVERITIES.includes(severity)) {
    throw new Error(`Invalid finding severity: ${severity}`);
  }
  if (!CONFIDENCES.includes(confidence)) {
    throw new Error(`Invalid finding confidence: ${confidence}`);
  }
  return {
    code,
    category,
    severity,
    origin,
    confidence,
    title,
    summary,
    evidence,
    recommendations,
  };
}

/** Build a complete deterministic report envelope. */
export function buildReport({
  command,
  network,
  sourceMode = 'live',
  checkedAt = new Date().toISOString(),
  findings = [],
  data = {},
  errors = [],
}) {
  const sortedFindings = [...findings].sort(
    (a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || a.code.localeCompare(b.code)
  );

  let verdict = 'ok';
  if (errors.some(e => e.fatal)) {
    verdict = 'error';
  } else if (sortedFindings.some(f => f.severity === 'fail')) {
    verdict = 'blocked';
  } else if (sortedFindings.some(f => f.severity === 'warn') || errors.length > 0) {
    verdict = 'warn';
  }

  const seenRecs = new Set();
  const recommendations = [];
  for (const item of sortedFindings) {
    for (const rec of item.recommendations ?? []) {
      const normalized = String(rec).trim();
      if (normalized && !seenRecs.has(normalized)) {
        seenRecs.add(normalized);
        recommendations.push(normalized);
      }
    }
  }

  const counts = { ok: 0, info: 0, warn: 0, fail: 0 };
  for (const item of sortedFindings) counts[item.severity] += 1;

  return {
    schema: SCHEMA_VERSION,
    readOnly: true,
    keyless: true,
    command,
    network,
    sourceMode,
    checkedAt,
    verdict,
    counts,
    findings: sortedFindings,
    recommendations,
    data,
    errors: errors.map(error => ({ origin: 'upstream', ...error })),
  };
}

/** Map a diagnostic report to a POSIX exit code. */
export function exitCodeForReport(report, { strict = false } = {}) {
  if (report.verdict === 'error') return 3;
  if (report.verdict === 'blocked') return 1;
  if (strict && report.verdict === 'warn') return 1;
  return 0;
}

/** Machine-readable schema documentation returned by `flop-doctor schema`. */
export const SCHEMA_DOC = {
  schema: SCHEMA_VERSION,
  exitCodes: {
    0: 'ok (or warn/info when --strict is not set)',
    1: 'blocked (at least one fail finding, or warn when --strict is set)',
    2: 'invalid CLI arguments, invalid address/channel ID, or unsafe URL input',
    3: 'required read or diagnostic could not be completed',
  },
  verdicts: ['ok', 'warn', 'blocked', 'error'],
  severities: SEVERITIES,
  confidences: CONFIDENCES,
  origins: ['configuration', 'compatibility', 'upstream', 'local_implementation', 'unknown', null],
  commands: ['check', 'network', 'faucet', 'offers', 'wallet', 'channel', 'runtime', 'diagnose', 'schema'],
  outputModes: ['human', 'json', 'agent'],
  guarantees: {
    readOnly: true,
    keyless: true,
    noTransactionSigning: true,
    publicAddressTransport: true,
  },
};
