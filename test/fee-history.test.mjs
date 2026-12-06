import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { summarizeFeeHistory } from '../src/checks/network.mjs';
import { readFeeHistory } from '../src/public-chain.mjs';
import { redactReport } from '../src/redact.mjs';

const BIN = fileURLToPath(new URL('../bin/flop-inspect.mjs', import.meta.url));
const FIXTURES = fileURLToPath(new URL('./fixtures/', import.meta.url));
const X = n => BigInt(Math.round(n * 100)) * 10n ** 16n;

test('the summary reports range, samples above 2x and the last normal-level sample', () => {
  const rows = [[100, 1.0], [200, 1.1], [300, 5], [400, null], [500, 300], [600, 494.5]].map(([block, m], index) => ({
    block: BigInt(block), timestampMs: 1_700_000_000_000 + index * 3_600_000, multiplier: m === null ? null : X(m) }));
  const summary = summarizeFeeHistory({ hours: 5, requestedPoints: 6, rows });
  assert.equal(summary.readable, 5);
  assert.equal(summary.min, '1.00');
  assert.equal(summary.median, '5.00');
  assert.equal(summary.max, '494.50');
  assert.equal(summary.aboveHigh, 3);
  assert.deepEqual(summary.lastNormal, { block: '200', at: new Date(1_700_000_000_000 + 3_600_000).toISOString() });
  assert.equal(summary.samples[3].multiplier, null);
  assert.equal(summarizeFeeHistory({ hours: 1, requestedPoints: 1, rows: [{ block: 1n, timestampMs: null, multiplier: null }] }), null);
});

test('history sampling spaces blocks by the observed block time and keeps pruned rows', async () => {
  const le = (value, bytes) => '0x' + Buffer.from(value.toString(16).padStart(bytes * 2, '0'), 'hex').reverse().toString('hex');
  const hashOf = n => '0x' + n.toString(16).padStart(64, '0');
  const requested = [];
  const rpc = { send: async (method, params) => {
    if (method === 'chain_getBlockHash') { requested.push(params[0]); return hashOf(params[0]); }
    const height = BigInt(params[1]);
    if (params[0].startsWith('0xf0c365')) return le(1_000_000n + height * 1000n, 8); // one block per second
    if (height < 7_000n) throw new Error('State already discarded');
    return le(X(2), 16);
  } };
  const history = await readFeeHistory(rpc, 10_000n, hashOf(10_000), { hours: 1, points: 5 });
  assert.equal(history.msPerBlockEstimate, 1000);
  assert.deepEqual(history.rows.map(row => row.block), [6400n, 7300n, 8200n, 9100n, 10000n]);
  assert.equal(history.rows[0].multiplier, null);
  assert.equal(history.rows[4].multiplier, X(2));
  assert.equal(history.rows[4].timestampMs, 11_000_000);
});

test('a pruning node that drops the 1000-block probe falls back to a nearer probe', async () => {
  const le = (value, bytes) => '0x' + Buffer.from(value.toString(16).padStart(bytes * 2, '0'), 'hex').reverse().toString('hex');
  const hashOf = n => '0x' + n.toString(16).padStart(64, '0');
  const rpc = { send: async (method, params) => {
    if (method === 'chain_getBlockHash') return hashOf(params[0]);
    const height = BigInt(params[1]);
    if (height < 9_744n) throw new Error('State already discarded'); // 256 blocks kept
    if (params[0].startsWith('0xf0c365')) return le(1_000_000n + height * 1000n, 8);
    return le(X(3), 16);
  } };
  const history = await readFeeHistory(rpc, 10_000n, hashOf(10_000), { hours: 1, points: 5 });
  assert.equal(history.msPerBlockEstimate, 1000);
  assert.equal(history.rows.length, 5);
  assert.deepEqual(history.rows.map(row => row.multiplier === null), [true, true, true, true, false]);
  assert.equal(summarizeFeeHistory(history).readable, 1);
});

function run(args) {
  return spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8' });
}

test('network --fee-history reports FEE_HISTORY_SAMPLED from a fixture and redacts to aggregates', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fi-history-'));
  const fixture = JSON.parse(readFileSync(join(FIXTURES, 'congested-testnet.json'), 'utf8'));
  fixture.feeHistory = { rows: [
    { block: 1000, timestampMs: 1_700_000_000_000, multiplier: X(1).toString() },
    { block: 2000, timestampMs: 1_700_003_600_000, multiplier: X(410).toString() },
  ] };
  const path = join(dir, 'fixture.json');
  writeFileSync(path, JSON.stringify(fixture));
  const result = run(['network', '--fixture', path, '--fee-history', '24', '--json']);
  const report = JSON.parse(result.stdout);
  const item = report.findings.find(row => row.code === 'FEE_HISTORY_SAMPLED');
  assert.ok(item, result.stdout);
  assert.match(item.summary, /2 of 2 evenly spaced finalized samples/);
  assert.match(item.summary, /Last sample at a normal level \(at most 1\.15x\): block 1000/);
  assert.equal(report.data.feeHistory.max, '410.00');
  const redacted = redactReport(report);
  assert.deepEqual(Object.keys(redacted.data.feeHistory ?? redacted.metrics?.feeHistory ?? {}).sort(),
    ['aboveHigh', 'hours', 'max', 'median', 'min', 'readable', 'requested']);
});

test('--fee-history is validated and limited to network and check', () => {
  assert.equal(run(['wallet', '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY', '--fee-history', '2']).status, 2);
  assert.equal(run(['network', '--fee-history', '0']).status, 2);
  assert.equal(run(['network', '--fee-history', '169']).status, 2);
});
