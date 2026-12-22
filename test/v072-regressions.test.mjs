// v0.7.2: runtime 1014058 (Testnet block 1769695) with the bundled SDK 0.18.0. Devnet still ran 1014057.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getProfile } from '../src/profiles.mjs';
import { LAYOUT_EVIDENCE, OPERATIONS, QUALIFIED_LAYOUTS, loadSdkAllowlist, qualifyRuntime } from '../src/runtime-gate.mjs';
import { sdkDefaultOpenCeiling } from '../src/checks/network.mjs';
import { checkChannel } from '../src/checks/channel.mjs';
import { createFixtureProvider, readChannelState } from '../src/chain.mjs';

const BIN = fileURLToPath(new URL('../bin/flop-inspect.mjs', import.meta.url));
const FIXTURES = fileURLToPath(new URL('./fixtures/', import.meta.url));

function runtimeReport(spec) {
  const fixture = JSON.parse(readFileSync(join(FIXTURES, 'congested-testnet.json'), 'utf8'));
  fixture.chain.specVersion = spec;
  const path = join(mkdtempSync(join(tmpdir(), 'fi-v072-')), 'fixture.json');
  writeFileSync(path, JSON.stringify(fixture));
  return JSON.parse(spawnSync(process.execPath, [BIN, 'runtime', '--fixture', path, '--json'], { encoding: 'utf8' }).stdout);
}

test('runtime reports 1014058 as supported by the current releases and not by the 0.17.2 records', () => {
  for (const [spec, supported] of [[1014049, true], [1014056, false], [1014057, true], [1014058, true], [1014059, false]]) {
    const report = runtimeReport(spec);
    const row = (name, version) => report.data.compatibilityMatrix.find(r => r.name === name && r.version === version);
    assert.equal(row('@flop-labs/sdk', '0.18.0').supported, supported, `sdk 0.18.0 on ${spec}`);
    assert.equal(row('@flop-labs/cli', '0.13.0').supported, supported, `cli 0.13.0 on ${spec}`);
    assert.equal(row('flop-sdk', '0.8.0').supported, supported, `flop-sdk 0.8.0 on ${spec}`);
    if (spec >= 1014058) {
      for (const [name, version] of [['@flop-labs/sdk', '0.17.2'], ['@flop-labs/cli', '0.12.2'], ['flop-sdk', '0.7.2']]) {
        assert.equal(row(name, version).supported, false, `${name} ${version} on ${spec}`);
      }
    }
    const codes = report.findings.map(f => f.code);
    assert.equal(codes.includes('RUNTIME_UNSUPPORTED_BY_SDK'), !supported, `${spec}: ${codes}`);
  }
});

test('1014058 layouts are qualified on Testnet only, where the upgrade was read', async () => {
  const allow = await loadSdkAllowlist();
  assert.ok(allow.includes(1014058));
  const gate = (net, specName, operation) =>
    qualifyRuntime({ specName, specVersion: 1014058, transactionVersion: 2 }, getProfile(net), allow, { operation });
  for (const operation of OPERATIONS) {
    assert.equal(gate('testnet', 'flop-testnet', operation).status, 'supported', operation);
    const devnet = gate('devnet', 'tzkv-runtime', operation);
    if (QUALIFIED_LAYOUTS[operation] === null) assert.equal(devnet.status, 'supported', operation);
    else {
      assert.equal(devnet.status, 'unsupported', operation);
      assert.deepEqual(devnet.failedChecks, ['layoutQualified'], operation);
      assert.ok(!devnet.qualifiedLayouts.includes(1014058), operation);
    }
  }
  assert.equal(LAYOUT_EVIDENCE.testnet['flop-testnet/1014058'], 1769695);
  assert.equal(LAYOUT_EVIDENCE.devnet['tzkv-runtime/1014058'], undefined);
});

test('every verified layout has Testnet evidence', () => {
  for (const version of QUALIFIED_LAYOUTS.channel_classification) assert.ok(LAYOUT_EVIDENCE.testnet[`flop-testnet/${version}`], String(version));
});

test('the SDK default open ceiling stays 50x on runtime 1014058', () => {
  assert.equal(sdkDefaultOpenCeiling(1014058), 50n * 10n ** 18n);
});

const ID = '0x' + '5a'.repeat(32);
const codec = present => ({ isSome: present, isNone: !present });

test('an absent record is told apart from a compacted one by the UsedChannelIds tombstone', async () => {
  const read = usedChannelIds => readChannelState({ query: { computeChannel: { channels: async () => codec(false), usedChannelIds } } }, ID);
  assert.equal((await read(async () => codec(true))).recordCompaction, 'compacted');
  assert.equal((await read(async () => codec(false))).recordCompaction, 'no_tombstone');
  assert.equal((await read(undefined)).recordCompaction, 'not_supported');
  assert.equal((await read(async () => { throw new Error('rpc'); })).recordCompaction, 'unknown');
});

test('a compacted channel is never reported as not opened', async () => {
  const profile = getProfile('testnet');
  const fixture = JSON.parse(readFileSync(join(FIXTURES, 'congested-testnet.json'), 'utf8'));
  fixture.chain.specVersion = 1014058;
  const run = async recordCompaction => {
    fixture.channels = { [ID]: { state: 'Absent', recordCompaction } };
    const result = await checkChannel({ provider: createFixtureProvider(fixture, { profile }), profile, channelId: ID });
    return result.findings.find(f => f.category === 'channel');
  };
  const compacted = await run('compacted');
  assert.equal(compacted.code, 'CHANNEL_RECORD_COMPACTED');
  assert.doesNotMatch(compacted.summary, /not opened/);
  const missing = await run('no_tombstone');
  assert.equal(missing.code, 'CHANNEL_NOT_FOUND');
  assert.equal(missing.confidence, 'confirmed');
  const unknown = await run('unknown');
  assert.equal(unknown.code, 'CHANNEL_NOT_FOUND');
  assert.equal(unknown.confidence, 'unknown');
});
