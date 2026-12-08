// Classify redacted failure evidence without reproducing the input in the report.
import { finding } from '../model.mjs';
import { sanitizeText } from '../format.mjs';

export function extractDeclaredMinFlop(text) {
  const match =
    /"(?:min_flop_per_turn|minEscrowFlop|minimumFlop)"\s*:\s*"?([0-9]{1,18}(?:\.[0-9]{1,18})?)/.exec(text) ??
    /(?:escrow of|open with) at least ([0-9.]+) FLOP/i.exec(text) ??
    /\bmin\s+([0-9.]+)\s*FLOP\b/i.exec(text);
  return match && /^\d{1,18}(?:\.\d{1,18})?$/.test(match[1]) ? match[1] : null;
}

export function flattenErrorInput(rawInput) {
  const text = String(rawInput ?? '').trim();
  if (!text) return [];
  if (/^[{[]/.test(text)) {
    try {
      const queue = [JSON.parse(text)];
      const segments = [];
      for (let i = 0; i < queue.length && i < 40; i++) {
        const item = queue[i];
        if (Array.isArray(item)) {
          queue.push(...item.slice(0, 20));
        } else if (item && typeof item === 'object') {
          const scalar = {};
          for (const key of ['name', 'message', 'error', 'code', 'reason', 'detail', 'status', 'action', 'retryAfterSeconds',
            'retry_after_seconds', 'minEscrowFlop', 'minimumFlop', 'min_flop_per_turn', 'feeMultiplier', 'fee_multiplier']) {
            if (typeof item[key] === 'string') scalar[key] = sanitizeText(item[key], 500);
            if (typeof item[key] === 'number') scalar[key] = item[key];
          }
          segments.push(JSON.stringify(scalar));
          for (const child of ['cause', 'causes', 'errors', 'error', 'response', 'body', 'data', 'funding', 'sponsor', 'miner', 'validator']) {
            if (item[child] && typeof item[child] === 'object') queue.push(item[child]);
          }
        } else if (typeof item === 'string') {
          segments.push(sanitizeText(item, 1500));
        }
      }
      return segments.filter(segment => segment && segment !== '{}');
    } catch {
      // Log lines with non-JSON framing still contain useful reason codes.
    }
  }
  return [sanitizeText(text, 16000)];
}

// The fixed vocabulary of @flop-labs/sdk 0.15.0 `sanitizeDirectSessionDiagnostics`, emitted by
// @flop-labs/cli 0.11.0 as `diagnostics` in its SESSION_FAILED error JSON. Anything else is unrecognized.
export const DIRECT_SESSION_VOCABULARY = {
  failureStages: ['acknowledgement', 'session', 'settlement'],
  recoveryStages: ['inspect_finalized', 'expire_force_open', 'timeout', 'force_settle', 'cooperative_settlement'],
  failureCodes: ['ACK_TIMEOUT', 'TRANSACTION_FINALIZED_FAILED', 'TRANSACTION_UNCONFIRMED', 'RECONCILIATION_UNKNOWN',
    'TERMINAL_OUTCOME', 'UNCLASSIFIED'],
  recoveryCodes: ['FORCE_OPEN_EXPIRED', 'TIMED_OUT_REFUNDED', 'SETTLEMENT_POSTED', 'TRANSACTION_FINALIZED_FAILED',
    'TRANSACTION_UNCONFIRMED', 'RECONCILIATION_UNKNOWN', 'TERMINAL_OUTCOME', 'UNCLASSIFIED'],
  outcomes: ['confirmed', 'rejected', 'unknown'],
  fundingOutcomes: ['confirmed', 'rejected', 'unknown'],
};

const own = (value, key) => value !== null && typeof value === 'object' && !Array.isArray(value)
  ? Object.getOwnPropertyDescriptor(value, key)?.value : undefined;
const pick = (list, value) => typeof value === 'string' && list.includes(value) ? value : null;

/** Find a CLI SESSION_FAILED envelope in the input. Only fixed vocabulary leaves this function. */
export function parseDirectSessionEnvelope(rawInput) {
  const text = String(rawInput ?? '');
  const candidates = [text.trim()];
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first > 0 && last > first) candidates.push(text.slice(first, last + 1));
  let root = null;
  for (const candidate of candidates) {
    try { root = JSON.parse(candidate); break; } catch { /* not JSON */ }
  }
  const envelope = [root, own(root, 'error')].find(item => own(item, 'code') === 'SESSION_FAILED');
  if (!envelope) return null;
  const diagnostics = own(envelope, 'diagnostics');
  const failure = own(diagnostics, 'failure');
  const recovery = own(diagnostics, 'recovery');
  const v = DIRECT_SESSION_VOCABULARY;
  const parsed = {
    diagnosticsPresent: diagnostics !== undefined,
    diagnosticsVersion: own(diagnostics, 'version') === 1 ? 1 : null,
    failureStage: pick(v.failureStages, own(failure, 'stage')),
    failureCode: pick(v.failureCodes, own(failure, 'code')),
    recoveryStage: pick(v.recoveryStages, own(recovery, 'stage')),
    recoveryCode: pick(v.recoveryCodes, own(recovery, 'code')),
    recoveryOutcome: pick(v.outcomes, own(recovery, 'outcome')),
    channelReported: /^0x[0-9a-f]{64}$/i.test(String(own(envelope, 'channel') ?? '')),
    fundingOutcome: pick(v.fundingOutcomes, own(own(envelope, 'funding'), 'outcome')),
  };
  // Same rule as the SDK sanitizer: one unrecognized field invalidates the whole diagnostics object.
  parsed.diagnosticsValid = parsed.diagnosticsVersion === 1 && [parsed.failureStage, parsed.failureCode,
    parsed.recoveryStage, parsed.recoveryCode, parsed.recoveryOutcome].every(Boolean);
  if (!parsed.diagnosticsValid) {
    Object.assign(parsed, { failureStage: null, failureCode: null, recoveryStage: null, recoveryCode: null, recoveryOutcome: null });
  }
  return parsed;
}

function diagnoseDirectSession(envelope, add) {
  const inspect = envelope.channelReported
    ? 'Inspect the channel named in the CLI output with `flop-inspect channel <id>` before any retry.'
    : 'The CLI reported no channel. Reconcile any submitted open or funding request before a retry.';
  if (envelope.fundingOutcome === 'unknown') {
    add('DIRECT_SESSION_FUNDING_UNCONFIRMED', 'faucet', 'unknown', 'warn', 'unknown',
      'Testnet funding for the session is unconfirmed', 'The CLI reports that the funding request may have succeeded.',
      ['Reconcile the original funding request and finalized transfers before requesting again.']);
  }
  if (!envelope.diagnosticsPresent) {
    add('DIRECT_SESSION_FAILED_UNSTRUCTURED', 'channel', 'unknown', 'warn', 'unknown',
      'Direct session failed without structured diagnostics',
      'The SESSION_FAILED error carries no diagnostics object, as from a CLI before 0.11.0. The message text is classified separately.',
      [inspect], { diagnosticsVersion: null });
    return;
  }
  if (!envelope.diagnosticsValid) {
    add('DIRECT_SESSION_DIAGNOSTICS_UNRECOGNIZED', 'channel', 'compatibility', 'warn', 'unknown',
      'Direct session diagnostics use an unrecognized version or vocabulary',
      'Only diagnostics version 1 with the SDK 0.15.0 vocabulary are interpreted. Nothing from the object is reported.',
      [inspect]);
    return;
  }
  const { failureStage, failureCode, recoveryStage, recoveryCode, recoveryOutcome } = envelope;
  const evidence = { diagnosticsVersion: 1, failureStage, failureCode, recoveryStage, recoveryCode, recoveryOutcome };
  // ACK_TIMEOUT is the SDK's finalized observation that the named miner did not acknowledge before
  // ackDeadline. Every other failure code leaves the cause unattributed.
  const ack = failureCode === 'ACK_TIMEOUT';
  add('DIRECT_SESSION_FAILURE', 'channel', ack ? 'upstream' : 'unknown', 'fail', ack ? 'likely' : 'unknown',
    ack ? 'Direct session failed: the miner did not acknowledge in time' : `Direct session failed at the ${failureStage} stage`,
    `The CLI reports failure ${failureCode} at the ${failureStage} stage. These are the CLI's own diagnostics, not an independent chain observation.`,
    [inspect], evidence);
  const refund = ['FORCE_OPEN_EXPIRED', 'TIMED_OUT_REFUNDED'].includes(recoveryCode);
  if (recoveryOutcome === 'confirmed' && refund) {
    add('DIRECT_SESSION_RECOVERY_REFUNDED', 'channel', null, 'info', 'likely',
      'The CLI reports a confirmed escrow refund',
      `Recovery ${recoveryCode} via ${recoveryStage} is reported as confirmed. Verify the finalized closing event independently.`,
      [inspect], evidence);
  } else if (recoveryOutcome === 'confirmed' && recoveryCode === 'TERMINAL_OUTCOME') {
    // SDK 0.16.0 direct-session-chain: while reconciling a cooperative close, the SDK found a finalized
    // terminal event other than Settled for the channel. The channel is closed; who was paid what is
    // established only by that finalized event, which this offline report has not read.
    add('DIRECT_SESSION_TERMINAL_OUTCOME_REPORTED', 'channel', 'unknown', 'warn', 'likely',
      'The CLI reports that the channel was closed by another terminal outcome',
      `Recovery via ${recoveryStage} reports a confirmed ${recoveryCode}: the channel reached a finalized terminal event other than a cooperative Settled. This is the caller's report. The payment split and any refund stay unresolved until the finalized closing event is read.`,
      [inspect, 'Do not repeat a settlement or recovery call for this channel.'], evidence);
  } else if (recoveryOutcome === 'confirmed' && recoveryCode === 'SETTLEMENT_POSTED') {
    add('DIRECT_SESSION_SETTLEMENT_POSTED', 'channel', null, 'info', 'likely',
      'The CLI reports a posted unilateral settlement',
      'A force-settlement was posted. Escrow stays locked until finalize after the challenge window; the miner is then paid the verified tariff.',
      [inspect], evidence);
  } else if (recoveryOutcome === 'rejected') {
    add('DIRECT_SESSION_RECOVERY_REJECTED', 'channel', 'unknown', 'fail', 'likely',
      'The recovery transaction finalized as failed',
      `Recovery via ${recoveryStage} (${recoveryCode}) was rejected on chain. Escrow may still be locked in the channel.`,
      [inspect], evidence);
  } else {
    add('DIRECT_SESSION_RECOVERY_UNRESOLVED', 'channel', 'unknown', 'warn', 'unknown',
      'The recovery outcome is unresolved',
      `Recovery via ${recoveryStage} ended as ${recoveryOutcome} (${recoveryCode}). The outcome is not established; the channel may still hold escrow.`,
      [inspect, 'Do not repeat a recovery or open call until finalized state is reconciled.'], evidence);
  }
}

export function diagnoseErrorInput(rawInput) {
  const segments = flattenErrorInput(rawInput);
  const text = segments.join(' | ');
  const findings = [];
  const add = (code, category, origin, severity, confidence, title, summary, recommendations = [], evidence = {}) =>
    findings.push(finding({ code, category, origin, severity, confidence, title, summary, recommendations, evidence }));
  const envelope = parseDirectSessionEnvelope(rawInput);
  if (envelope) diagnoseDirectSession(envelope, add);
  const floor = extractDeclaredMinFlop(text);
  const isOpen = /\/session\/open/i.test(text);
  const http402 = /\b402\b/.test(text);
  const http503 = /\b503\b/.test(text);
  const fees = /fee_multiplier|feeMultiplier|fees\s+[0-9.]+\s*x\s*normal/i.test(text);

  if (http503 && (isOpen || floor) && fees) {
    add('MINER_503_FEE_CONGESTION', 'offers', 'upstream', 'fail', 'confirmed',
      'Miner reported a fee-related session refusal',
      'The response links admission to the fee level for this request.',
      ['Check flop-inspect network for current fee evidence and compare the reported escrow floor with the approved budget.'],
      { declaredMinFlop: floor });
  } else if (/escrow_below_miner_minimum|min_flop_per_turn|minEscrowFlop|minimumFlop|escrow of at least [0-9.]+ FLOP/i.test(text)) {
    add('MINER_402_BELOW_MINIMUM', 'offers', 'configuration', 'fail', 'confirmed',
      'Miner reported an escrow floor above the supplied amount',
      floor ? `The reported floor is ${floor} FLOP.` : 'The response lacks a parseable escrow amount.',
      ['Compare the floor directly with a fresh offer and the approved budget. Inspect any already-open channel separately.'],
      { declaredMinFlop: floor });
  } else if (isOpen && (http503 || http402)) {
    add(http503 ? 'MINER_503_REJECTED' : 'MINER_PAYMENT_REQUIRED', 'offers', 'unknown', 'fail', 'unknown',
      'Miner session open was refused', 'The HTTP status alone leaves the specific cause unresolved.',
      ['Inspect a redacted response reason and verify chain state for any already-open channel.']);
  }
  if (/turn tariff exceeds escrow/i.test(text)) {
    add('TURN_TARIFF_EXCEEDS_ESCROW', 'offers', 'configuration', 'fail', 'confirmed',
      'Escrow is below the computed turn tariff', 'The workload and pinned channel price can imply a tariff above the offer minimum.',
      ['Check channel price and escrow. Use the actual metered G_n for settlement analysis.']);
  }

  const retry = /(?:retry_after_seconds|retryAfterSeconds|Retry-After)["':=\s]+([0-9]{1,9})/i.exec(text);
  const retryAfterHintSeconds = retry ? Number(retry[1]) : null;
  const pending = /\bgrant_pending\b/i.test(text);
  const busy = /\bfaucet_busy\b/i.test(text);
  if (pending) {
    add('FAUCET_AMBIGUOUS_PENDING', 'faucet', 'upstream', 'warn', 'confirmed',
      'Faucet reported a pending grant', 'The request may already have been accepted.',
      ['Reconcile finalized transfers first. For an unresolved claim, follow the official same-request, same-nonce reconciliation rules.']);
  } else if (busy) {
    add('FAUCET_DEFINITIVE_REFUSAL', 'faucet', 'upstream', 'fail', 'confirmed',
      'Faucet claim queue is full', 'The service reports faucet_busy because this claim did not reach the faucet queue.',
      ['Wait at least the advertised delay and use bounded backoff. A separate authorized claimant uses a fresh higher claim nonce after a definitive refusal.'],
      { reason: 'faucet_busy', retryAfterHintSeconds });
  } else if (/\b(?:agent_daily_cap|daily_cap)\b/i.test(text)) {
    add('FAUCET_RATE_LIMIT', 'faucet', 'upstream', 'warn', 'confirmed',
      'Faucet rate or budget limit reached', 'The reported reason indicates a cap.',
      ['Check the official nextEligibleAt or nextFreeAt response and wait for the applicable window.'],
      { retryAfterHintSeconds });
  } else if (/\bagent_spend_missing\b/i.test(text)) {
    add('FAUCET_REFILL_SPEND_MISSING', 'faucet', 'configuration', 'warn', 'confirmed',
      'Faucet reported missing qualifying refill spend', 'The service did not find enough eligible finalized inference spend after the prior grant.',
      ['Verify a known settlement with flop-inspect channel --at-block and check the current faucet policy.']);
  } else if (/\b(?:signing_held|transfer_failed|transfer_preparation_failed)\b/i.test(text)) {
    add('FAUCET_SERVICE_REFUSAL', 'faucet', 'upstream', 'warn', 'confirmed',
      'Faucet reported a signing or transfer error', 'The reported reason describes a service-side problem.',
      ['Check faucet health and reconcile any ambiguous transfer before a retry.'], { retryAfterHintSeconds });
  } else if (/\bretry_later\b/i.test(text)) {
    add('RETRY_LATER_UNCLASSIFIED', 'diagnose', 'unknown', 'warn', 'unknown',
      'A service asked the caller to retry later', 'An action label alone cannot establish whether a grant was queued.',
      ['Use the service-specific reason and reconcile any potentially submitted request.'], { retryAfterHintSeconds });
  }
  if (/sponsor/i.test(String(rawInput)) && /daily_limit_reached/i.test(text)) {
    add('FAUCET_SPONSOR_HEALTH_FALSE_NEGATIVE', 'faucet', 'upstream', 'info', 'likely',
      'Sponsor quota may explain faucet health', 'Agent claims and miner or validator sponsorship use distinct lanes.',
      ['Check public faucet dependencies, signing holds, and freshness with flop-inspect faucet.']);
  }

  if (/bad signature|AncientBirthBlock|stale.*era/i.test(text)) {
    add('BAD_SIGNATURE_MORTAL_ERA', 'network', 'unknown', 'fail', 'likely',
      'Signature or era rejected', 'Possible causes include an unrecognized birth block, mismatched runtime or malformed signature.',
      ['Compare genesis, finalized runtime and the original transaction era. Treat RPC lag as a hypothesis until corroborated.']);
  }
  if (/\b(?:INCLUSION_UNCONFIRMED|TransactionUnconfirmedError)\b|transaction.{0,80}unconfirmed/i.test(text)) {
    add('TRANSACTION_INCLUSION_UNKNOWN', 'channel', 'unknown', 'warn', 'unknown',
      'Transaction inclusion is unconfirmed', 'The transaction may still have landed.',
      ['Reconcile the transaction hash, finalized channel state and the original era before any retry.']);
  }
  if (/turn \d+ timed out after \d+ms/i.test(text)) {
    add('TURN_TIMEOUT_60S', 'channel', 'unknown', 'fail', 'likely',
      'Inference turn exceeded its timeout', 'The caller reports that no verified turn was returned before its deadline. A client-side timeout alone does not separate a slow miner from a local or transport delay.',
      ['Check miner readiness and workload size. Inspect a known channel for finalized recovery eligibility.']);
  }
  if (/RUNTIME_INCOMPATIBLE|RUNTIME_UNQUALIFIED|Unsupported runtime spec version/i.test(text)) {
    add('RUNTIME_SDK_INCOMPATIBLE', 'runtime', 'compatibility', 'fail', 'confirmed',
      'SDK reported an incompatible runtime', 'The loaded release rejected the active runtime version.',
      ['Compare the installed release and exact runtime allowlist with flop-inspect runtime --check-dir.']);
  }
  const ceiling = /(?:\b([a-z][a-z ]{0,40}?) refused: )?chain fee multiplier ([0-9]{1,9}(?:\.[0-9]{1,18})?)x exceeds ceiling ([0-9]{1,9}(?:\.[0-9]{1,18})?)x/i.exec(text);
  if (ceiling || /\b(?:FEE_MULTIPLIER_EXCEEDED|FeeMultiplierExceededError)\b/.test(text)) {
    // The SDK message names its context: "direct session open" for a new session, "long session open"
    // for a long session's first open or a rollover of an already funded session.
    const context = ceiling?.[1] ? ceiling[1].toLowerCase().trim() : null;
    const scope = context === 'direct session open'
      ? 'Nothing was submitted for this attempted open, so it opened and paid nothing.'
      : context === 'long session open'
        ? 'This attempted open was not submitted. If it was a rollover, the previously funded channel is not affected by the refusal and may still hold escrow; inspect it separately.'
        : 'This attempted open was not submitted. The message does not say whether a previously funded channel exists; inspect any channel of the session separately.';
    add('FEE_MULTIPLIER_CEILING_REFUSED', 'network', 'configuration', 'warn', 'likely',
      'The client refused to open a session above its fee ceiling',
      `${ceiling ? `The caller reports a chain fee multiplier of ${ceiling[2]}x above the ceiling ${ceiling[3]}x. ` : 'The caller reports a fee-ceiling refusal. '}SDK 0.16.0 and CLI 0.11.1 check this before submitting an open (default 50x from runtime 1014049, 5,000x on older runtimes). ${scope}`,
      ['Wait for fees to fall and check `flop-inspect network --fee-history 6`. A higher ceiling also raises what a failed session costs to recover.'],
      { ...(ceiling ? { multiplier: ceiling[2], ceiling: ceiling[3] } : {}), context: ['direct session open', 'long session open'].includes(context) ? context : null });
  }
  // SDK 0.16.0 peer-info: the same message is used for a generic failed proof verification and for the
  // authenticated negative response. Only the exception name AuthenticatedMinerUnreadyError
  // distinguishes them, and offline it is still the caller's report, not a verified signature.
  if (/\bAuthenticatedMinerUnreadyError\b/.test(text)) {
    add('MINER_SIGNED_UNREADY', 'offers', 'upstream', 'warn', 'likely',
      'The caller reports that the miner signed a statement that it is not ready',
      'The input names AuthenticatedMinerUnreadyError, which SDK 0.16.0 raises only after verifying a fresh signed negative readiness response from the pinned miner. FLOP Inspect has not verified that response. The refusal comes before funding.',
      ['Choose another miner or retry this one later. Compare candidates with `flop-inspect offers --probe-miners`.']);
  } else if (/miner has no valid ready info proof/i.test(text)) {
    add('MINER_READINESS_UNVERIFIED', 'offers', 'unknown', 'warn', 'unknown',
      'The miner readiness proof did not verify',
      'SDK 0.16.0 uses this message both when a readiness proof fails verification and when a miner signs that it is unready. The text alone does not say which, or whether the miner, the transport or a local mismatch caused it. The refusal comes before funding.',
      ['Retry, then compare candidates with `flop-inspect offers --probe-miners`. Include the exception name to distinguish an authenticated refusal.']);
  }
  if (/requires a flop\.chat-turn\.v2 chat turn|accepts text messages without the developer role only/i.test(text)) {
    add('CHAT_TURN_V2_REQUIRED', 'channel', 'configuration', 'warn', 'confirmed',
      'The model accepts only structured v2 chat turns',
      'The model has a finalized hybrid profile (Qwen3.8). SDK 0.16.0 refused the request before anything was submitted, because such a miner refuses a v1 turn after the channel is paid for.',
      ['Send plain text messages without the developer role, or let SDK 0.16.0 choose the v2 wire. Do not force an explicit v1 chat for this model.']);
  }
  if (/timeout not yet due/i.test(text)) {
    add('RECOVERY_TIMEOUT_NOT_DUE', 'channel', 'configuration', 'warn', 'confirmed',
      'Timeout recovery was attempted before eligibility', 'The channel timeout requires a block beyond the open deadline.',
      ['Inspect the channel with flop-inspect channel and recheck at the reported finalized height.']);
  }
  if (/\b(?:RPC unreachable|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|fetch failed|network_unavailable)\b/i.test(text)) {
    add('RPC_TRANSPORT_UNAVAILABLE', 'network', 'unknown', 'fail', 'likely',
      'RPC or HTTP transport failed', 'The error alone does not isolate a client, DNS, transport or upstream availability issue.',
      ['Run flop-inspect network. Reconcile any uncertain write separately before retrying it.']);
  }
  if (/\bpayment_required\b|Direct public payment-proof settlement is not enabled/i.test(text) && !isOpen) {
    add('GATEWAY_PAYMENT_ADMISSION', 'network', 'configuration', 'warn', 'likely',
      'Gateway request hit a payment or admission requirement',
      'Gateway access credentials and direct wallet-funded miner sessions follow different admission paths.',
      ['Check the current official gateway access model and use flop-inspect offers to inspect direct wallet-funded candidates.']);
  }
  if (!findings.length) {
    add(text ? 'UNCLASSIFIED_ERROR' : 'EMPTY_ERROR_INPUT', 'diagnose', text ? 'unknown' : 'configuration', 'warn', 'unknown',
      text ? 'No recognized failure reason' : 'No error text provided',
      'Provide redacted service reason codes and nested causes, or run flop-inspect check for live evidence.');
  }
  const directSession = envelope ? { diagnosticsVersion: envelope.diagnosticsVersion, failureStage: envelope.failureStage,
    failureCode: envelope.failureCode, recoveryStage: envelope.recoveryStage, recoveryCode: envelope.recoveryCode,
    recoveryOutcome: envelope.recoveryOutcome, fundingOutcome: envelope.fundingOutcome, channelReported: envelope.channelReported } : null;
  return { findings, data: { matchedCodes: findings.map(item => item.code), segmentCount: segments.length,
    ...(directSession ? { directSession } : {}) }, errors: [] };
}
