// Structured diagnostic report schema, finding builders, and exit-code mapping.

import { createHash } from 'node:crypto';

export const SCHEMA_VERSION = 'flop-inspect/v1';
/**
 * Version of the `data` contract inside the unchanged v1 envelope. 2 is the v0.5.0 evidence contract:
 * no escrow extrapolation, scenario-labeled preflight totals, null refunds where an event omits them.
 * 3 is the v0.7.0 contract: semantic fields only under a qualified runtime, unknown held status, the
 * required recovery quote, head-based fee policy, decoded payment status and exact event amounts.
 * See docs/migration.md.
 */
export const DATA_CONTRACT = 3;
export const LEGACY_SCHEMA_VERSION = 'flop-doctor/v1';

function fingerprint(codes) {
  return createHash('sha256').update('flop-inspect/fingerprint/v1\0' + [...new Set(codes)].sort().join(','))
    .digest('hex').slice(0, 24);
}

export const SEVERITIES = ['ok', 'info', 'warn', 'fail'];
export const CONFIDENCES = ['confirmed', 'likely', 'unknown'];

const SEVERITY_RANK = { fail: 3, warn: 2, info: 1, ok: 0 };

/**
 * Origins are never inferred from a code prefix as `upstream`: a finding is attributed upstream only
 * where its check passes `origin: 'upstream'` on verified upstream evidence (a service self-report or
 * a finalized chain observation). Everything unspecified stays `unknown`.
 */
export const ORIGINS = ['configuration', 'compatibility', 'upstream', 'local_implementation', 'unknown'];

function defaultOrigin(code, severity) {
  if (['ok', 'info'].includes(severity)) return null;
  if (/^(GENESIS_MISMATCH|FAUCET_PIN_MISMATCH|OFFERS_EXCEED_BUDGET|EMPTY_ERROR_INPUT|MODEL_FILTER_NO_MATCH)$/.test(code)) return 'configuration';
  if (/^(RUNTIME_|SDK_|LOCAL_PACKAGE_)/.test(code)) return 'compatibility';
  return 'unknown';
}

/**
 * Attribute a transport failure without overstating what the client can observe. DNS and connection
 * failures look the same from here whether the cause is the local resolver, a network policy or the
 * endpoint, so they stay `unknown` unless the endpoint was supplied by the user.
 */
export function transportFailure(error, { userSupplied = false } = {}) {
  const code = error?.code ?? null;
  if (code === 'UNSAFE_URL') return { code, origin: 'configuration', confidence: 'confirmed' };
  if (code === 'DNS_FAILED' && userSupplied) return { code, origin: 'configuration', confidence: 'likely' };
  // Local limits and policies: the client refused or capped the read itself.
  if (['RPC_METHOD_REFUSED', 'RPC_LIMIT', 'RESPONSE_TOO_LARGE', 'REDIRECT'].includes(code)) {
    return { code, origin: 'local_implementation', confidence: 'confirmed' };
  }
  if (code === 'RPC_READ_REJECTED') return { code, origin: 'upstream', confidence: 'likely' };
  if (code === 'RPC_RATE_LIMITED') return { code, origin: 'upstream', confidence: 'confirmed' };
  return { code, origin: 'unknown', confidence: 'likely' };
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
  if (origin !== null && !ORIGINS.includes(origin)) {
    throw new Error(`Invalid finding origin: ${origin}`);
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
  schema = SCHEMA_VERSION,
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
    schema,
    dataContract: DATA_CONTRACT,
    fingerprint: fingerprint(sortedFindings.filter(item => item.severity === 'warn' || item.severity === 'fail')
      .map(item => item.code).concat(errors.map(error => error.fatal ? 'FATAL_SOURCE_ERROR' : 'SOURCE_ERROR'))),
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
    // An error without an explicit origin is unattributed, never assumed upstream.
    errors: errors.map(error => ({ ...error, origin: ORIGINS.includes(error.origin) ? error.origin : 'unknown' })),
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
  dataContract: DATA_CONTRACT,
  verdicts: ['ok', 'warn', 'blocked', 'error'],
  // Exit 0 means a report was produced without a blocking finding. No exit code or status authorizes
  // a payment, a signature or a recovery call.
  authorization: 'none',
  evidenceContract: {
    escrowCensus: 'Exact observations of the records read at one pinned block. A partial scan supports only deterministic lower floors for the same block; no estimates, standard errors, intervals or network-wide totals are reported.',
    channelClassification: 'One classifier for channel, wallet and escrow. A gate that was not read is unknown, never absent; such records are gates_unverified.',
    terminalAmounts: 'An amount is reported only when the closing event carries it. Settled and fraud events carry no refund, so refunded amounts are null with basis not_in_event.',
    preflightTotals: 'Escrow bounds hold for one reference request; opening fees are illustrative quotes; totals are scenario estimates, never upper or lower bounds.',
    offerCoverage: 'Bounded indexer sample. scanComplete is true only when every requested page succeeded and every feed/model task was read.',
    runtimeQualification: 'Classes, deadline conditions, recovery calls, refund buckets and decoded closing events are reported only when the runtime at the interpreted block matches the profile spec name and transaction version, is in the bundled SDK allowlist and uses a layout this release verified. Otherwise records are raw observations with an unknown held status.',
    heldStatus: 'A record whose held status is unknown is never summed as held or released; held totals are then floors.',
    recoveryQuote: 'preflight requires the quote of the recovery call the modeled opening needs (timeout for a signed-offer open). A quote for another call never substitutes for it.',
    feePolicy: 'The default SDK fee ceiling is compared with the finalized head multiplier; a missing head read is unknown. The median describes congestion only.',
    payments: 'paid is derived from a decoded miner amount: true above zero, false at zero or where the event has no payment field, null when the amount is missing. Event amounts are exact raw decimal strings.',
  },
  severities: SEVERITIES,
  confidences: CONFIDENCES,
  origins: [...ORIGINS, null],
  commands: ['check', 'network', 'faucet', 'offers', 'preflight', 'estimate', 'escrow', 'wallet', 'channel', 'runtime', 'diagnose', 'receipt', 'readiness', 'checkpoint', 'schema'],
  outputModes: ['human', 'json', 'agent'],
  guarantees: {
    readOnly: true,
    keyless: true,
    noTransactionSigning: true,
    publicAddressTransport: true,
  },
};

SCHEMA_DOC.jsonSchema = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  title: 'FLOP Inspect diagnostic report v1',
  type: 'object',
  required: ['schema', 'dataContract', 'fingerprint', 'readOnly', 'keyless', 'command', 'network', 'sourceMode',
    'checkedAt', 'verdict', 'counts', 'findings', 'recommendations', 'data', 'errors'],
  properties: {
    schema: { const: SCHEMA_VERSION },
    dataContract: { const: DATA_CONTRACT },
    fingerprint: { type: 'string', pattern: '^[a-f0-9]{24}$' },
    readOnly: { const: true },
    keyless: { const: true },
    redacted: { type: 'boolean' },
    command: { enum: SCHEMA_DOC.commands.filter(command => command !== 'schema') },
    network: { enum: ['devnet', 'testnet'] },
    sourceMode: { enum: ['live', 'fixture', 'offline'] },
    checkedAt: { type: ['string', 'null'], format: 'date-time' },
    verdict: { enum: SCHEMA_DOC.verdicts },
    counts: {
      type: 'object', required: SEVERITIES, additionalProperties: false,
      properties: Object.fromEntries(SEVERITIES.map(severity => [severity, { type: 'integer', minimum: 0 }])),
    },
    findings: { type: 'array', items: {
      type: 'object', required: ['code', 'category', 'severity', 'origin', 'confidence', 'title', 'summary',
        'evidence', 'recommendations'],
      properties: {
        code: { type: 'string', pattern: '^[A-Z0-9_]+$' }, category: { type: 'string' },
        severity: { enum: SEVERITIES }, origin: { enum: SCHEMA_DOC.origins }, confidence: { enum: CONFIDENCES },
        title: { type: 'string' }, summary: { type: 'string' }, evidence: { type: 'object' },
        recommendations: { type: 'array', items: { type: 'string' } },
      },
    } },
    recommendations: { type: 'array', items: { type: 'string' } },
    data: { type: 'object' },
    errors: { type: 'array', items: {
      type: 'object', required: ['source', 'origin', 'fatal', 'message'],
      properties: { source: { type: 'string' }, origin: { enum: SCHEMA_DOC.origins },
        fatal: { type: 'boolean' }, message: { type: 'string' } },
    } },
  },
};
