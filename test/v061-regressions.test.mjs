// Runtime 1014049 / SDK 0.16.0 compatibility (v0.6.1).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { diagnoseErrorInput } from '../src/checks/diagnose.mjs';
import { sdkDefaultOpenCeiling } from '../src/checks/network.mjs';

const BIN = fileURLToPath(new URL('../bin/flop-inspect.mjs', import.meta.url));
const FIXTURES = fileURLToPath(new URL('./fixtures/', import.meta.url));
const X = n => (BigInt(Math.round(n * 100)) * 10n ** 16n).toString();

function runWithFixture(args, edit) {
  const dir = mkdtempSync(join(tmpdir(), 'fi-v061-'));
  const fixture = JSON.parse(readFileSync(join(FIXTURES, 'congested-testnet.json'), 'utf8'));
  edit(fixture);
  const path = join(dir, 'fixture.json');
  writeFileSync(path, JSON.stringify(fixture));
  const result = spawnSync(process.execPath, [BIN, ...args, '--fixture', path, '--json'], { encoding: 'utf8' });
  return JSON.parse(result.stdout);
}

test('the bundled SDK admits runtime 1014049 and still excludes 1014048', () => {
  for (const [spec, supported] of [[1014047, true], [1014048, false], [1014049, true], [1014050, false]]) {
    const report = runWithFixture(['runtime'], f => { f.chain.specVersion = spec; });
    const bundled = report.data.compatibilityMatrix.find(row => row.basis === 'bundled_sdk_export');
    assert.equal(bundled.version, '0.17.2');
    assert.equal(bundled.supported, supported, `spec ${spec}`);
    const cli = report.data.compatibilityMatrix.find(row => row.name === '@flop-labs/cli' && row.basis === 'dependency_range_assumption');
    assert.equal(cli.version, '0.12.2');
    // Releases that predate 1014049 stay in the matrix with their own allowlist.
    const old = report.data.compatibilityMatrix.find(row => row.name === '@flop-labs/sdk' && row.version === '0.15.0');
    assert.equal(old.supported, spec === 1014047, `0.15.0 on ${spec}`);
    const previous = report.data.compatibilityMatrix.find(row => row.name === '@flop-labs/sdk' && row.version === '0.16.0');
    assert.equal(previous.supported, supported, `0.16.0 on ${spec}`);
  }
});

test('the SDK default open ceiling is 50x from runtime 1014049 and 5,000x before it', () => {
  const U = 10n ** 18n;
  assert.equal(sdkDefaultOpenCeiling(1014049), 50n * U);
  assert.equal(sdkDefaultOpenCeiling(1014050), 50n * U);
  assert.equal(sdkDefaultOpenCeiling(1014047), 5000n * U);
  assert.equal(sdkDefaultOpenCeiling(null), null);
});

test('network reports FEE_ABOVE_SDK_OPEN_CEILING only above the runtime-specific SDK ceiling', () => {
  const at = (spec, multiplier) => runWithFixture(['network'], f => {
    f.chain.specVersion = spec;
    f.feeMultiplier = { samples: [X(multiplier), X(multiplier), X(multiplier)] };
  });
  const capped = at(1014049, 60);
  const item = capped.findings.find(row => row.code === 'FEE_ABOVE_SDK_OPEN_CEILING');
  assert.ok(item, JSON.stringify(capped.findings.map(row => row.code)));
  assert.equal(item.severity, 'warn');
  assert.equal(capped.data.feeMultiplier.sdkDefaultOpenCeiling, '50');
  assert.ok(capped.findings.some(row => row.code === 'FEE_CONGESTION_HIGH'));
  assert.ok(!at(1014049, 40).findings.some(row => row.code === 'FEE_ABOVE_SDK_OPEN_CEILING'));
  const older = at(1014047, 60);
  assert.ok(!older.findings.some(row => row.code === 'FEE_ABOVE_SDK_OPEN_CEILING'));
  assert.equal(older.data.feeMultiplier.sdkDefaultOpenCeiling, '5000');
});

test('diagnose classifies the new SDK 0.16.0 pre-submit refusals', () => {
  const fee = diagnoseErrorInput('direct session open refused: chain fee multiplier 63.25x exceeds ceiling 50x');
  assert.equal(fee.findings[0].code, 'FEE_MULTIPLIER_CEILING_REFUSED');
  assert.deepEqual(fee.findings[0].evidence, { multiplier: '63.25', ceiling: '50', context: 'direct session open' });
  // v0.7.0 (FI-07): the statement is scoped to the attempted open.
  assert.match(fee.findings[0].summary, /Nothing was submitted for this attempted open/);
  assert.equal(diagnoseErrorInput('{"code":"FEE_MULTIPLIER_EXCEEDED"}').findings[0].code, 'FEE_MULTIPLIER_CEILING_REFUSED');

  const unready = diagnoseErrorInput('AuthenticatedMinerUnreadyError: miner has no valid ready info proof for its pinned identity');
  assert.equal(unready.findings[0].code, 'MINER_SIGNED_UNREADY');

  for (const message of ['this model requires a flop.chat-turn.v2 chat turn; nothing was submitted',
    'this model accepts text messages without the developer role only; nothing was submitted']) {
    assert.equal(diagnoseErrorInput(message).findings[0].code, 'CHAT_TURN_V2_REQUIRED');
  }
  // The older miner-side fee refusal keeps its own code.
  assert.equal(diagnoseErrorInput('/session/open -> 503 "fees 2.6x normal, min 8 FLOP"').findings[0].code, 'MINER_503_FEE_CONGESTION');
});
