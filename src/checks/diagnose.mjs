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
          for (const key of ['message', 'error', 'code', 'reason', 'detail', 'status', 'action', 'retryAfterSeconds',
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

export function diagnoseErrorInput(rawInput) {
  const segments = flattenErrorInput(rawInput);
  const text = segments.join(' | ');
  const findings = [];
  const add = (code, category, origin, severity, confidence, title, summary, recommendations = [], evidence = {}) =>
    findings.push(finding({ code, category, origin, severity, confidence, title, summary, recommendations, evidence }));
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
    add('TURN_TIMEOUT_60S', 'channel', 'upstream', 'fail', 'confirmed',
      'Inference turn exceeded its timeout', 'The caller reports that no verified turn was returned before its deadline.',
      ['Check miner readiness and workload size. Inspect a known channel for finalized recovery eligibility.']);
  }
  if (/RUNTIME_INCOMPATIBLE|RUNTIME_UNQUALIFIED|Unsupported runtime spec version/i.test(text)) {
    add('RUNTIME_SDK_INCOMPATIBLE', 'runtime', 'compatibility', 'fail', 'confirmed',
      'SDK reported an incompatible runtime', 'The loaded release rejected the active runtime version.',
      ['Compare the installed release and exact runtime allowlist with flop-inspect runtime --check-dir.']);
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
  return { findings, data: { matchedCodes: findings.map(item => item.code), segmentCount: segments.length }, errors: [] };
}
