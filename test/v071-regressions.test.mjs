// v0.7.1: runtime 1014057 (Testnet block 1497059, Devnet block 6383031) with the then-bundled SDK 0.17.2.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getProfile } from '../src/profiles.mjs';
import { LAYOUT_EVIDENCE, OPERATIONS, loadSdkAllowlist, qualifyRuntime } from '../src/runtime-gate.mjs';
import { sdkDefaultOpenCeiling } from '../src/checks/network.mjs';

const BIN = fileURLToPath(new URL('../bin/flop-inspect.mjs', import.meta.url));
const FIXTURES = fileURLToPath(new URL('./fixtures/', import.meta.url));

function runWithFixture(args, edit) {
  const dir = mkdtempSync(join(tmpdir(), 'fi-v071-'));
  const fixture = JSON.parse(readFileSync(join(FIXTURES, 'congested-testnet.json'), 'utf8'));
  edit(fixture);
  const path = join(dir, 'fixture.json');
  writeFileSync(path, JSON.stringify(fixture));
  const result = spawnSync(process.execPath, [BIN, ...args, '--fixture', path, '--json'], { encoding: 'utf8' });
  return JSON.parse(result.stdout);
}

test('runtime reports 1014057 as supported by the 0.17.2 records, and not by the 0.16.0 records', () => {
  for (const [spec, supported] of [[1014049, true], [1014050, false], [1014056, false], [1014057, true], [1014058, false]]) {
    const report = runWithFixture(['runtime'], f => { f.chain.specVersion = spec; });
    const row = (name, version) => report.data.compatibilityMatrix.find(r => r.name === name && r.version === version);
    assert.equal(row('@flop-labs/sdk', '0.17.2').supported, supported, `sdk 0.17.2 on ${spec}`);
    // The 0.12.2 and 0.7.2 rows are release records now: they state an upper limit, not every gap below it.
    if (spec >= 1014057) {
      assert.equal(row('@flop-labs/cli', '0.12.2').supported === false, !supported, `cli 0.12.2 on ${spec}`);
      assert.equal(row('flop-sdk', '0.7.2').supported === false, !supported, `flop-sdk 0.7.2 on ${spec}`);
    }
    assert.equal(row('@flop-labs/sdk', '0.16.0').supported, spec === 1014049, `sdk 0.16.0 on ${spec}`);
    if (spec > 1014049) assert.equal(row('@flop-labs/cli', '0.11.1').supported, false, `cli 0.11.1 on ${spec}`);
    const codes = report.findings.map(f => f.code);
    assert.equal(codes.includes('RUNTIME_UNSUPPORTED_BY_SDK'), !supported && spec !== 1014058, `${spec}: ${codes}`);
  }
});

test('the runtime gate qualifies 1014057 for every semantic operation on both networks', async () => {
  const allow = await loadSdkAllowlist();
  assert.ok(allow.includes(1014057));
  for (const [net, specName] of [['testnet', 'flop-testnet'], ['devnet', 'tzkv-runtime']]) {
    const profile = getProfile(net);
    for (const operation of OPERATIONS) {
      const gate = qualifyRuntime({ specName, specVersion: 1014057, transactionVersion: 2 }, profile, allow, { operation });
      assert.equal(gate.status, 'supported', `${net} ${operation}`);
      for (const spec of [1014050, 1014056]) {
        assert.notEqual(qualifyRuntime({ specName, specVersion: spec, transactionVersion: 2 }, profile, allow, { operation }).status,
          'supported', `${net} ${operation} ${spec}`);
      }
    }
  }
  assert.deepEqual(LAYOUT_EVIDENCE.testnet['flop-testnet/1014057'], [1497059, 1769694]);
  assert.equal(LAYOUT_EVIDENCE.devnet['tzkv-runtime/1014057'], 6383031);
});

test('the SDK default open ceiling stays 50x on runtime 1014057', () => {
  assert.equal(sdkDefaultOpenCeiling(1014057), 50n * 10n ** 18n);
});
