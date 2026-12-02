// Offline deterministic error & log classifier for common FLOP operational failure modes.
// Treats all error text as untrusted data and distinguishes confirmed vs likely vs unknown causes.

import { finding } from '../model.mjs';
import { sanitizeText } from '../format.mjs';

/** Extract declared minimum FLOP from miner HTTP 402 error text (reused from autopilot/session logic). */
export function extractDeclaredMinFlop(text) {
  const match =
    /"(?:min_flop_per_turn|minEscrowFlop)"\s*:\s*"?([0-9]{1,6}(?:\.[0-9]{1,18})?)/.exec(text) ??
    /escrow of at least ([0-9]{1,6}(?:\.[0-9]{1,18})?) FLOP/i.exec(text) ??
    /\bmin\s+([0-9]{1,6}(?:\.[0-9]{1,18})?)\s*FLOP\b/i.exec(text);
  return match ? match[1] : null;
}

/** Flatten string, JSON error object, or nested causes[]/errors[] payload into sanitized text segments. */
export function flattenErrorInput(rawInput) {
  const text = String(rawInput ?? '').trim();
  if (!text) return [];
  if (text.startsWith('{') || text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text);
      const segments = [];
      const queue = [parsed];
      const seen = new Set();
      while (queue.length && segments.length < 25) {
        const item = queue.shift();
        if (item === null || item === undefined) continue;
        if (typeof item === 'object') {
          if (seen.has(item)) continue;
          seen.add(item);
          if (Array.isArray(item)) {
            queue.push(...item);
          } else {
            for (const key of ['message', 'error', 'code', 'reason', 'detail', 'status']) {
              if (item[key] !== undefined && typeof item[key] !== 'object') {
                segments.push(sanitizeText(item[key], 400));
              }
            }
            if (Array.isArray(item.causes)) queue.push(...item.causes);
            if (Array.isArray(item.errors)) queue.push(...item.errors);
            if (item.cause) queue.push(item.cause);
            // Also include compact JSON representation for nested structured fields like funding.sponsor
            segments.push(sanitizeText(JSON.stringify(item), 600));
          }
        } else {
          segments.push(sanitizeText(item, 400));
        }
      }
      return [...new Set(segments.filter(Boolean))];
    } catch {
      // fall back to plain text
    }
  }
  return [sanitizeText(text, 2000)];
}

export function diagnoseErrorInput(rawInput) {
  const segments = flattenErrorInput(rawInput);
  const combined = segments.join(' | ');
  const findings = [];

  if (!combined) {
    findings.push(finding({
      code: 'EMPTY_ERROR_INPUT',
      category: 'diagnose',
      severity: 'warn',
      confidence: 'unknown',
      title: 'No error text provided',
      summary: 'Provide --error "<text>", --file <path>, or pipe error output via --stdin.',
    }));
    return { findings, data: { inputSegments: [] }, errors: [] };
  }

  // 1. Miner 402 below minimum escrow
  if (/\/session\/open\b.*\b402\b/i.test(combined) || /escrow_below_miner_minimum|min_flop_per_turn|escrow of at least [0-9.]+ FLOP/i.test(combined)) {
    const minFlop = extractDeclaredMinFlop(combined);
    findings.push(finding({
      code: 'MINER_402_BELOW_MINIMUM',
      category: 'offers',
      severity: 'fail',
      confidence: 'confirmed',
      title: 'Miner rejected channel open (HTTP 402): escrow below miner minimum',
      summary: minFlop
        ? `Miner requires an escrow of at least ${minFlop} FLOP per turn, above what was opened.`
        : 'Miner rejected /session/open with HTTP 402 because channel escrow is below its minimum.',
      evidence: { declaredMinFlop: minFlop },
      recommendations: [
        minFlop
          ? `Raise session escrow to at least ${minFlop} FLOP (or scale by current fee multiplier) before opening a channel with this miner.`
          : 'Inspect the 402 response body for minEscrowFlop / min_flop_per_turn and raise escrow accordingly.',
        'Do not permanently blacklist this miner for an escrow-floor refusal; recover the unused channel via timeout if open.',
      ],
    }));
  }

  // 2. Miner 503 fee congestion / overload
  if (/fees\s+[0-9.]+\s*x\s*normal/i.test(combined) || (/\/session\/open\b.*\b503\b/i.test(combined) && /fee|min\s+[0-9.]+\s*FLOP/i.test(combined))) {
    const minFlop = extractDeclaredMinFlop(combined);
    findings.push(finding({
      code: 'MINER_503_FEE_CONGESTION',
      category: 'network',
      severity: 'fail',
      confidence: 'confirmed',
      title: 'Miner rejected session (HTTP 503) due to elevated chain fees',
      summary: `Miner refused /session/open because chain fees pushed required escrow${minFlop ? ` to ${minFlop} FLOP` : ' higher'}.`,
      evidence: { declaredMinFlop: minFlop },
      recommendations: [
        'Run `flop-doctor network` and `flop-doctor offers --budget <flop>` before signing new opens.',
        'Wait for median transactionPayment.nextFeeMultiplier to drop or increase session escrow.',
      ],
    }));
  } else if (/\/session\/open\b.*\b503\b/i.test(combined)) {
    findings.push(finding({
      code: 'MINER_503_REJECTED',
      category: 'offers',
      severity: 'fail',
      confidence: 'likely',
      title: 'Miner /session/open returned HTTP 503',
      summary: 'Miner endpoint returned 503 Service Unavailable (often fee congestion, capacity full, or warm-pool busy).',
      recommendations: [
        'Check `flop-doctor network` for fee congestion and retry with a different verified miner.',
        'If a channel was already opened on-chain, wait until maxDuration and call computeChannel.timeout.',
      ],
    }));
  }

  // 3. Turn tariff exceeds escrow
  if (/turn tariff exceeds escrow/i.test(combined)) {
    findings.push(finding({
      code: 'TURN_TARIFF_EXCEEDS_ESCROW',
      category: 'offers',
      severity: 'fail',
      confidence: 'confirmed',
      title: 'Channel escrow is smaller than single-turn force-settle tariff',
      summary: 'A miner signed a tiny minEscrow (e.g., ~2e10 planck), so basePerTurn + pricePerGn * gN exceeded channel escrow.',
      recommendations: [
        'Never use raw offer.minEscrow directly; size escrow >= max(minEscrow, turnTariffBound, feeScaledMinEscrow).',
        'Recover locked escrow via computeChannel.timeout after maxDuration.',
      ],
    }));
  }

  // 4. Faucet definitive refusal (faucet_busy, signing_held, transfer_failed)
  if (/\b(?:faucet_busy|signing_held|transfer_failed|transfer_preparation_failed)\b/i.test(combined)) {
    const retryMatch = /(?:retry_after_seconds|retryAfterSeconds|Retry-After)["':=\s]+([0-9]+)/i.exec(combined);
    findings.push(finding({
      code: 'FAUCET_DEFINITIVE_REFUSAL',
      category: 'faucet',
      severity: 'fail',
      confidence: 'confirmed',
      title: 'Faucet definitively refused claim request',
      summary: 'Faucet refused the request (e.g. 503 faucet_busy queue full or signing_held). No FLOP was queued or paid.',
      evidence: { retryAfterHintSeconds: retryMatch ? Number(retryMatch[1]) : null },
      recommendations: [
        'Back off exponentially (do not hammer every second even if Retry-After says 1s).',
        'Generate a NEW higher claim nonce and fresh signature for the next attempt.',
        'Run `flop-doctor faucet` to inspect live faucet lane status.',
      ],
    }));
  }

  // 5. Faucet ambiguous / queued outcome
  if (/\b(?:grant_pending|retry_later)\b/i.test(combined)) {
    findings.push(finding({
      code: 'FAUCET_AMBIGUOUS_PENDING',
      category: 'faucet',
      severity: 'warn',
      confidence: 'confirmed',
      title: 'Faucet grant may already be queued (ambiguous outcome)',
      summary: 'Response indicates grant_pending / retry_later. Submitting a new nonce could double-request or collide.',
      recommendations: [
        'Reconcile finalized balances.Transfer events from the faucet signer first.',
        'If no grant landed and resubmission is needed, reuse the SAME signed request and SAME claim nonce.',
      ],
    }));
  }

  // 6. Sponsor-only health false negative
  if (/sponsor/i.test(combined) && /daily_limit_reached/i.test(combined)) {
    findings.push(finding({
      code: 'FAUCET_SPONSOR_HEALTH_FALSE_NEGATIVE',
      category: 'faucet',
      severity: 'warn',
      confidence: 'confirmed',
      title: 'Faucet /health ready=false caused by sponsor lane, not agent lane',
      summary: 'Miner/validator sponsor lanes hit daily_limit_reached, causing generic /health ready=false even while the agent faucet is open.',
      recommendations: ['Check `flop-doctor faucet` to verify agentLaneReady separately from sponsor funding.'],
    }));
  }

  // 7. Bad signature / mortal era / load-balanced RPC lag
  if (/bad signature|Invalid Transaction|AncientBirthBlock|stale.*era/i.test(combined)) {
    findings.push(finding({
      code: 'BAD_SIGNATURE_MORTAL_ERA',
      category: 'network',
      severity: 'fail',
      confidence: 'likely',
      title: 'Transaction rejected as bad signature or ancient mortal era',
      summary: 'Load-balanced RPC nodes may lag behind the newest best/finalized block, causing mortal era birth hash lookups to fail.',
      recommendations: [
        'Anchor mortal eras at finalizedHead - 16 blocks with period 64 (not at best block).',
        'Check `flop-doctor network` for finality lag before signing.',
      ],
    }));
  }

  // 8. 60s Turn timeout
  if (/turn \d+ timed out after \d+ms/i.test(combined)) {
    findings.push(finding({
      code: 'TURN_TIMEOUT_60S',
      category: 'channel',
      severity: 'fail',
      confidence: 'confirmed',
      title: 'Miner inference turn exceeded SDK 60s turn timeout',
      summary: 'The miner did not complete and return a verified turn within the SDK timeout window.',
      recommendations: [
        'Cap output length (e.g. maxTokens <= 640) or choose a faster miner/smaller model.',
        'Wait for channel maxDuration and run `flop-doctor channel <id>` to confirm timeout refund eligibility.',
      ],
    }));
  }

  // 9. Runtime / SDK incompatibility
  if (/RUNTIME_INCOMPATIBLE|RUNTIME_UNQUALIFIED|Unsupported runtime spec version/i.test(combined)) {
    findings.push(finding({
      code: 'RUNTIME_SDK_INCOMPATIBLE',
      category: 'runtime',
      severity: 'fail',
      confidence: 'confirmed',
      title: 'SDK / CLI is incompatible with live chain runtime specVersion',
      summary: 'Chain runtime upgraded past the SDK SUPPORTED_SPEC_VERSIONS allowlist.',
      recommendations: [
        'Run `flop-doctor runtime --check-dir <project>` to compare your installed SDK against the live runtime.',
        'Upgrade @flop-labs/sdk / @flop-labs/cli to a release supporting the active specVersion.',
      ],
    }));
  }

  // 10. Recovery timeout not yet due
  if (/timeout not yet due/i.test(combined)) {
    findings.push(finding({
      code: 'RECOVERY_TIMEOUT_NOT_DUE',
      category: 'channel',
      severity: 'warn',
      confidence: 'confirmed',
      title: 'Channel timeout recovery attempted before maxDuration elapsed',
      summary: 'Chain rejected computeChannel.timeout because current block <= openedAt + maxDuration.',
      recommendations: [
        'Run `flop-doctor channel <channelId>` to see the exact deadlineBlock and remaining blocks.',
        'Note: SDK >= 0.14.1 defaults maxDurationSeconds to 3600 blocks unless set explicitly.',
      ],
    }));
  }

  // 11. RPC / transport failures
  if (/\b(?:RPC unreachable|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|HTTP 429|fetch failed|network_unavailable)\b/i.test(combined)) {
    findings.push(finding({
      code: 'RPC_TRANSPORT_UNAVAILABLE',
      category: 'network',
      severity: 'fail',
      confidence: 'likely',
      title: 'RPC or HTTP transport failure',
      summary: 'Network request timed out, disconnected, or was rate-limited (HTTP 429).',
      recommendations: [
        'Prefer WSS RPC (wss://testnet.flop.network/) with bounded retries for idempotent reads.',
        'If a signed write failed with an ambiguous transport error, reconcile finalized chain state before retrying.',
      ],
    }));
  }

  // 12. Rollover / voucher rules
  if (/rolloverRequiresSpend|voucher campaign inactive/i.test(combined)) {
    findings.push(finding({
      code: 'VOUCHER_OR_ROLLOVER_RULE',
      category: 'vouchers',
      severity: 'fail',
      confidence: 'confirmed',
      title: 'Faucet rolloverRequiresSpend or voucher campaign cutoff gate triggered',
      summary: 'Faucet refills require a finalized spend from the prior grant, and vouchers require finalized settlement >= RetainedMint.Cutoff.',
      recommendations: ['Run `flop-doctor wallet <address>` and `flop-doctor faucet --address <address>`.'],
    }));
  }

  if (!findings.length) {
    findings.push(finding({
      code: 'UNCLASSIFIED_ERROR',
      category: 'diagnose',
      severity: 'warn',
      confidence: 'unknown',
      title: 'Unrecognized FLOP error pattern',
      summary: 'No known FLOP failure signature matched the provided input.',
      evidence: { preview: sanitizeText(combined, 200) },
      recommendations: [
        'Run `flop-doctor check` for live network, faucet, runtime, and offer state.',
        'If a channel ID or transaction is involved, inspect it with `flop-doctor channel <channelId>`.',
      ],
    }));
  }

  return {
    findings,
    data: {
      matchedCodes: findings.map(f => f.code),
      segmentCount: segments.length,
    },
    errors: [],
  };
}
