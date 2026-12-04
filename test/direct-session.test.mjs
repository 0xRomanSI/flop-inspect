import test from 'node:test';
import assert from 'node:assert/strict';
import { diagnoseErrorInput, parseDirectSessionEnvelope, DIRECT_SESSION_VOCABULARY } from '../src/checks/diagnose.mjs';
import { redactReport } from '../src/redact.mjs';
import { buildReport, exitCodeForReport } from '../src/model.mjs';

const CHANNEL = '0x' + 'ab'.repeat(32);
// Shape printed by @flop-labs/cli 0.11.0 `session run` on failure (printError adds ok:false).
const envelope = (diagnostics, extra = {}) => JSON.stringify({ ok: false, code: 'SESSION_FAILED',
  message: `miner acknowledgement timed out (channel ${CHANNEL})`, ...(diagnostics ? { diagnostics } : {}),
  channel: CHANNEL, recovery: 'inspect finalized channel and terminal events before retrying', ...extra }, null, 2);
const diag = (failure, recovery) => ({ version: 1, failure, recovery });
const codes = result => result.findings.map(f => f.code);

test('the vocabulary matches the SDK 0.15.0 sanitizer exactly', async () => {
  const { DirectSessionError, getDirectSessionDiagnostics } = await import('@flop-labs/sdk');
  const sanitize = diagnostics => getDirectSessionDiagnostics(new DirectSessionError('m', new Uint8Array(32), { diagnostics }));
  const v = DIRECT_SESSION_VOCABULARY;
  for (const fs of v.failureStages) for (const fc of v.failureCodes) {
    assert.ok(sanitize(diag({ stage: fs, code: fc }, { stage: 'timeout', code: 'TIMED_OUT_REFUNDED', outcome: 'confirmed' })), `${fs}/${fc}`);
  }
  for (const rs of v.recoveryStages) for (const rc of v.recoveryCodes) for (const o of v.outcomes) {
    assert.ok(sanitize(diag({ stage: 'session', code: 'UNCLASSIFIED' }, { stage: rs, code: rc, outcome: o })), `${rs}/${rc}/${o}`);
  }
  // Values outside the list are rejected by both.
  for (const value of ['other', 'SESSION_FAILED', 'confirmed ']) {
    assert.equal(sanitize(diag({ stage: value, code: 'ACK_TIMEOUT' }, { stage: 'timeout', code: 'UNCLASSIFIED', outcome: 'unknown' })), undefined);
    assert.equal(sanitize(diag({ stage: 'session', code: 'ACK_TIMEOUT' }, { stage: 'timeout', code: value, outcome: 'unknown' })), undefined);
  }
});

test('ACK_TIMEOUT with a confirmed force-open expiry is a reported refund, not an independent proof', () => {
  const result = diagnoseErrorInput(envelope(diag({ stage: 'acknowledgement', code: 'ACK_TIMEOUT' },
    { stage: 'expire_force_open', code: 'FORCE_OPEN_EXPIRED', outcome: 'confirmed' })));
  assert.deepEqual(codes(result).slice(0, 2), ['DIRECT_SESSION_FAILURE', 'DIRECT_SESSION_RECOVERY_REFUNDED']);
  const failure = result.findings[0];
  assert.deepEqual([failure.origin, failure.confidence], ['upstream', 'likely']);
  assert.equal(result.findings[1].confidence, 'likely');
  assert.deepEqual(result.data.directSession, { diagnosticsVersion: 1, failureStage: 'acknowledgement', failureCode: 'ACK_TIMEOUT',
    recoveryStage: 'expire_force_open', recoveryCode: 'FORCE_OPEN_EXPIRED', recoveryOutcome: 'confirmed', fundingOutcome: null,
    channelReported: true });
  assert.ok(!JSON.stringify(result).includes(CHANNEL), 'the channel ID must not be echoed');
});

test('unknown and rejected recovery outcomes stay unresolved or failed', () => {
  const unknown = diagnoseErrorInput(envelope(diag({ stage: 'session', code: 'TRANSACTION_UNCONFIRMED' },
    { stage: 'timeout', code: 'TRANSACTION_UNCONFIRMED', outcome: 'unknown' })));
  assert.ok(codes(unknown).includes('DIRECT_SESSION_RECOVERY_UNRESOLVED'));
  assert.equal(unknown.findings.find(f => f.code === 'DIRECT_SESSION_FAILURE').origin, 'unknown');
  const rejected = diagnoseErrorInput(envelope(diag({ stage: 'settlement', code: 'UNCLASSIFIED' },
    { stage: 'force_settle', code: 'TRANSACTION_FINALIZED_FAILED', outcome: 'rejected' })));
  assert.ok(codes(rejected).includes('DIRECT_SESSION_RECOVERY_REJECTED'));
  assert.equal(exitCodeForReport(buildReport({ command: 'diagnose', network: 'testnet', ...rejected })), 1);
  const posted = diagnoseErrorInput(envelope(diag({ stage: 'session', code: 'UNCLASSIFIED' },
    { stage: 'force_settle', code: 'SETTLEMENT_POSTED', outcome: 'confirmed' })));
  assert.ok(codes(posted).includes('DIRECT_SESSION_SETTLEMENT_POSTED'));
});

test('an unrecognized version or value invalidates the diagnostics object, as in the SDK', () => {
  for (const bad of [{ ...diag({ stage: 'session', code: 'UNCLASSIFIED' }, { stage: 'timeout', code: 'UNCLASSIFIED', outcome: 'unknown' }), version: 2 },
    diag({ stage: 'session', code: '<script>' }, { stage: 'timeout', code: 'UNCLASSIFIED', outcome: 'unknown' })]) {
    const result = diagnoseErrorInput(envelope(bad));
    assert.ok(codes(result).includes('DIRECT_SESSION_DIAGNOSTICS_UNRECOGNIZED'));
    assert.equal(result.data.directSession.failureCode, null);
    assert.ok(!JSON.stringify(result).includes('<script>'));
  }
});

test('a legacy envelope, framed stderr and unknown funding are handled', () => {
  const legacy = diagnoseErrorInput(envelope(null, { funding: { outcome: 'unknown', nonce: 7 } }));
  assert.ok(codes(legacy).includes('DIRECT_SESSION_FAILED_UNSTRUCTURED'));
  assert.ok(codes(legacy).includes('DIRECT_SESSION_FUNDING_UNCONFIRMED'));
  const framed = parseDirectSessionEnvelope('Error: session\n' + envelope(diag({ stage: 'session', code: 'RECONCILIATION_UNKNOWN' },
    { stage: 'inspect_finalized', code: 'UNCLASSIFIED', outcome: 'unknown' })));
  assert.equal(framed.failureCode, 'RECONCILIATION_UNKNOWN');
  assert.equal(parseDirectSessionEnvelope('{"code":"OTHER"}'), null);
});

test('shareable reports keep only the enumerated diagnostics', () => {
  const result = diagnoseErrorInput(envelope(diag({ stage: 'acknowledgement', code: 'ACK_TIMEOUT' },
    { stage: 'expire_force_open', code: 'FORCE_OPEN_EXPIRED', outcome: 'confirmed' })));
  const shared = redactReport({ ...result, recommendations: [] });
  assert.deepEqual(shared.data.directSession, result.data.directSession);
  const forged = redactReport({ data: { directSession: { failureCode: 'free text', recoveryOutcome: 'maybe' } }, findings: [], errors: [] });
  assert.equal(forged.data.directSession, undefined);
});
