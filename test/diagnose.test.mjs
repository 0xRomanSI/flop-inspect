import test from 'node:test';
import assert from 'node:assert/strict';
import { diagnoseErrorInput } from '../src/checks/diagnose.mjs';

test('classifies miner 402 min_flop_per_turn and minEscrowFlop payloads', () => {
  const r1 = diagnoseErrorInput('/session/open -> 402 {"error":"escrow of at least 3.5 FLOP per turn","min_flop_per_turn":3.5}');
  assert.equal(r1.findings[0].code, 'MINER_402_BELOW_MINIMUM');
  assert.equal(r1.findings[0].evidence.declaredMinFlop, '3.5');

  const r2 = diagnoseErrorInput('/session/open → 402 {"error":"escrow_below_miner_minimum","minEscrowFlop":"4.4"}');
  assert.equal(r2.findings[0].code, 'MINER_402_BELOW_MINIMUM');
  assert.equal(r2.findings[0].evidence.declaredMinFlop, '4.4');
});

test('classifies miner 503 fee congestion, turn tariff exceeds escrow, and 60s timeout', () => {
  const rFee = diagnoseErrorInput('/session/open -> 503 "fees 2.6x normal, min 8 FLOP"');
  assert.equal(rFee.findings[0].code, 'MINER_503_FEE_CONGESTION');
  assert.equal(rFee.findings[0].confidence, 'confirmed');

  const rTariff = diagnoseErrorInput('channel failed: turn tariff exceeds escrow');
  assert.equal(rTariff.findings[0].code, 'TURN_TARIFF_EXCEEDS_ESCROW');

  const rTimeout = diagnoseErrorInput('turn 0 timed out after 60005ms');
  assert.equal(rTimeout.findings[0].code, 'TURN_TIMEOUT_60S');
});

test('classifies faucet_busy vs grant_pending/retry_later vs sponsor health false negative', () => {
  const busy = diagnoseErrorInput('HTTP 503 {"error":"faucet_busy","retryAfterSeconds":1}');
  assert.equal(busy.findings[0].code, 'FAUCET_DEFINITIVE_REFUSAL');
  assert.equal(busy.findings[0].evidence.retryAfterHintSeconds, 1);

  const pending = diagnoseErrorInput('{"status":"grant_pending","action":"retry_later"}');
  assert.equal(pending.findings[0].code, 'FAUCET_AMBIGUOUS_PENDING');

  const sponsor = diagnoseErrorInput('{"funding":{"sponsor":{"miner":{"status":"daily_limit_reached"}}}}');
  assert.equal(sponsor.findings[0].code, 'FAUCET_SPONSOR_HEALTH_FALSE_NEGATIVE');
});

test('classifies nested AggregateError causes, bad signature, runtime drift, and unknown fallback', () => {
  const nested = diagnoseErrorInput(JSON.stringify({
    message: 'direct session failed',
    causes: ['turn 0: /session/open -> 503', 'timeout not yet due'],
  }));
  const codes = nested.findings.map(f => f.code);
  assert.ok(codes.includes('MINER_503_REJECTED'));
  assert.ok(codes.includes('RECOVERY_TIMEOUT_NOT_DUE'));

  assert.equal(diagnoseErrorInput('invalid transaction: bad signature').findings[0].code, 'BAD_SIGNATURE_MORTAL_ERA');
  assert.equal(diagnoseErrorInput('RUNTIME_INCOMPATIBLE: Unsupported runtime spec version 1014099').findings[0].code, 'RUNTIME_SDK_INCOMPATIBLE');
  assert.equal(diagnoseErrorInput('something completely unrelated xyz123').findings[0].code, 'UNCLASSIFIED_ERROR');
  assert.equal(diagnoseErrorInput('something completely unrelated xyz123').findings[0].confidence, 'unknown');
});

test('faucet refusal reason and unknown outcomes are distinct and logs are never reproduced', () => {
  const map = { daily_cap: 'FAUCET_RATE_LIMIT', agent_spend_missing: 'FAUCET_REFILL_SPEND_MISSING',
    retry_later: 'RETRY_LATER_UNCLASSIFIED' };
  for (const [reason, code] of Object.entries(map)) {
    const report = diagnoseErrorInput(JSON.stringify({ cause: { status: 429, reason, message: 'SENSITIVE_MARKER' } }));
    assert.deepEqual(report.data.matchedCodes, [code]);
    assert.doesNotMatch(JSON.stringify(report), /SENSITIVE_MARKER/);
  }
  const fee = diagnoseErrorInput('HTTP 503 {"minimumFlop":"8","escrowFlop":"3","fee_multiplier":2.5}');
  assert.equal(fee.findings[0].evidence.declaredMinFlop, '8');
  assert.equal(fee.findings[0].code, 'MINER_503_FEE_CONGESTION');
});
