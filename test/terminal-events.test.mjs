import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { getProfile } from '../src/profiles.mjs';
import { createFixtureProvider, extractTerminalProof, TERMINAL_EVENTS } from '../src/chain.mjs';
import { checkChannel } from '../src/checks/channel.mjs';
import { redactReport } from '../src/redact.mjs';

const profile = getProfile('testnet');
const fixture = JSON.parse(readFileSync(new URL('./fixtures/stuck-channel-and-vouchers.json', import.meta.url), 'utf8'));
const ID = '0x2222222222222222222222222222222222222222222222222222222222222222';
const MINER = '5DUKcejgUuKr3HYXepQAVHw5DGLdgxZNcVnMM3mhcERnasJ7';
const FLOP = 10n ** 18n;

// Argument order follows the ComputeChannel event metadata of runtime 1014047.
const CASES = {
  'computeChannel.AuditDataForfeited': { args: [ID, MINER, String(3n * FLOP), String(4n * FLOP), String(3n * FLOP)],
    code: 'CHANNEL_AUDIT_FORFEIT_CONFIRMED', outcome: 'audit_data_forfeited', paid: false, refunded: 3n * FLOP, slashed: 4n * FLOP },
  'computeChannel.UnrecoverableTranscriptVoided': { args: [ID, String(FLOP), String(2n * FLOP), '777'],
    code: 'CHANNEL_TRANSCRIPT_VOIDED_CONFIRMED', outcome: 'transcript_voided', paid: true, refunded: 2n * FLOP, minerPaid: FLOP },
  'computeChannel.FraudUpheld': { args: [ID, MINER, String(5n * FLOP)],
    code: 'CHANNEL_FRAUD_UPHELD_CONFIRMED', outcome: 'fraud_upheld', paid: false, refunded: null, slashed: 5n * FLOP },
  'computeChannel.ToplocFraudUpheld': { args: [ID, '3', MINER, String(6n * FLOP), '5'],
    code: 'CHANNEL_TOPLOC_FRAUD_UPHELD_CONFIRMED', outcome: 'toploc_fraud_upheld', paid: false, refunded: null, slashed: 6n * FLOP },
};

const withEvent = (name, args, phase) => {
  const data = structuredClone(fixture);
  data.blocks['557000'] = [phase === 'hook'
    ? { tx: null, pallet: null, phase: 'hook', height: 557000, events: [{ name, args }] }
    : { tx: '0x' + 'ab'.repeat(32), pallet: 'computeChannel', height: 557000,
      events: [{ name: 'system.ExtrinsicSuccess', args: [] }, { name, args }] }];
  return data;
};

test('runtime 1014047 closing events decode with their metadata argument positions', () => {
  for (const [name, spec] of Object.entries(CASES)) {
    assert.ok(TERMINAL_EVENTS[name], name);
    const proof = extractTerminalProof(withEvent(name, spec.args).blocks['557000'], ID, null, null);
    assert.equal(proof.outcome, spec.outcome, name);
    assert.equal(proof.paid, spec.paid, name);
    assert.equal(proof.refunded, spec.refunded, name);
    if (spec.slashed !== undefined) assert.equal(proof.slashed, spec.slashed, name);
    if (spec.minerPaid !== undefined) assert.equal(proof.minerPaid, spec.minerPaid, name);
  }
});

test('a void with a zero co-signed prefix pays the miner nothing', () => {
  const proof = extractTerminalProof(withEvent('computeChannel.UnrecoverableTranscriptVoided', [ID, '0', String(FLOP), '0'])
    .blocks['557000'], ID, null, null);
  assert.equal(proof.paid, false);
  assert.equal(proof.aggregateGn, 0n);
});

test('each new closing event is confirmed in the closing block, and fraud refunds stay unresolved', async () => {
  for (const [name, spec] of Object.entries(CASES)) {
    const provider = createFixtureProvider(withEvent(name, spec.args), { profile });
    const res = await checkChannel({ provider, profile, channelId: ID, atBlock: 557000n });
    const found = res.findings.find(f => f.code === spec.code);
    assert.ok(found, name);
    assert.equal(found.confidence, 'confirmed');
    assert.equal(res.data.terminalProof.outcome, spec.outcome);
    if (spec.refunded === null) {
      assert.equal(res.data.terminalProof.refundedFlop, null);
      assert.equal(res.data.terminalProof.refundAmountBasis, 'not_in_event');
      assert.match(found.summary, /refunded amount stays unresolved/);
    }
    assert.equal(redactReport({ data: res.data, findings: res.findings, errors: [] }).data.terminalProof.outcome, spec.outcome);
  }
});

test('a hook-phase audit forfeit is accepted; two closing events for one channel stay unresolved', async () => {
  const hook = withEvent('computeChannel.AuditDataForfeited', CASES['computeChannel.AuditDataForfeited'].args, 'hook');
  assert.equal(extractTerminalProof(hook.blocks['557000'], ID, null, null).viaHook, true);
  const twice = withEvent('computeChannel.FraudUpheld', CASES['computeChannel.FraudUpheld'].args);
  twice.blocks['557000'][0].events.push({ name: 'computeChannel.ToplocFraudUpheld', args: CASES['computeChannel.ToplocFraudUpheld'].args });
  assert.equal(extractTerminalProof(twice.blocks['557000'], ID, null, null), null);
  const res = await checkChannel({ provider: createFixtureProvider(twice, { profile }), profile, channelId: ID, atBlock: 557000n });
  assert.ok(res.findings.some(f => f.code === 'CHANNEL_CLOSED_OUTCOME_UNRESOLVED'));
});
