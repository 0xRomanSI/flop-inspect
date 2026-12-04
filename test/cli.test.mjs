import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BIN = fileURLToPath(new URL('../bin/flop-doctor.mjs', import.meta.url));
const FIXTURES = fileURLToPath(new URL('./fixtures/', import.meta.url));

function runCliProc(args, options = {}) {
  return spawnSync(process.execPath, [BIN, ...args], {
    encoding: 'utf8',
    ...options,
  });
}

test('agent output is single-line deterministic JSON with exit codes 0/1/2', () => {
  const a = runCliProc(['offers', '--fixture', join(FIXTURES, 'near-zero-offer.json'), '--budget', '1.0', '--output', 'agent']);
  const b = runCliProc(['offers', '--fixture', join(FIXTURES, 'near-zero-offer.json'), '--budget', '1.0', '--output', 'agent']);
  assert.equal(a.status, 0);
  assert.equal(a.stderr, '');
  assert.equal(a.stdout.trim().split('\n').length, 1);
  assert.equal(a.stdout, b.stdout);
  const parsed = JSON.parse(a.stdout);
  assert.equal(parsed.schema, 'flop-doctor/v1');
  assert.equal(parsed.readOnly, true);
  assert.equal(parsed.keyless, true);

  // --strict promotes warn to exit code 1
  const strict = runCliProc(['offers', '--fixture', join(FIXTURES, 'near-zero-offer.json'), '--budget', '1.0', '--output', 'agent', '--strict']);
  assert.equal(strict.status, 1);

  // Fee congestion alone is a warning, not a block: affordability is judged from fee quotes
  const congested = runCliProc(['network', '--fixture', join(FIXTURES, 'congested-testnet.json'), '--output', 'agent']);
  assert.equal(congested.status, 0);
  const congestedReport = JSON.parse(congested.stdout);
  assert.equal(congestedReport.verdict, 'warn');
  assert.equal(congestedReport.findings.find(f => f.code === 'FEE_CONGESTION_HIGH').severity, 'warn');
  const congestedStrict = runCliProc(['network', '--fixture', join(FIXTURES, 'congested-testnet.json'), '--output', 'agent', '--strict']);
  assert.equal(congestedStrict.status, 1);

  // Combined check on congested-testnet detects both fee congestion and blocked offers
  const combined = runCliProc(['check', '--fixture', join(FIXTURES, 'congested-testnet.json'), '--budget', '5', '--output', 'agent']);
  assert.equal(combined.status, 1);
  const combinedCodes = JSON.parse(combined.stdout).findings.map(f => f.code);
  assert.ok(combinedCodes.includes('FEE_CONGESTION_HIGH'));
  assert.ok(combinedCodes.includes('OFFERS_EXCEED_BUDGET'));

  // Unsafe URL exits 2
  const unsafe = runCliProc(['network', '--rpc', 'wss://127.0.0.1:9944']);
  assert.equal(unsafe.status, 2);

  // Invalid address exits 2
  const badAddr = runCliProc(['wallet', 'not-an-ss58-address']);
  assert.equal(badAddr.status, 2);
});

test('runtime --check-dir detects incompatible local SDK version without reading secrets', () => {
  const dir = mkdtempSync(join(tmpdir(), 'flop-doctor-dir-'));
  try {
    mkdirSync(join(dir, 'node_modules', '@flop-labs', 'sdk'), { recursive: true });
    writeFileSync(
      join(dir, 'node_modules', '@flop-labs', 'sdk', 'package.json'),
      JSON.stringify({ name: '@flop-labs/sdk', version: '0.12.1' })
    );
    const res = runCliProc([
      'runtime',
      '--fixture',
      join(FIXTURES, 'runtime-drift.json'),
      '--check-dir',
      dir,
      '--json',
    ]);
    assert.equal(res.status, 1);
    const report = JSON.parse(res.stdout);
    assert.ok(report.findings.some(f => f.code === 'RUNTIME_UNSUPPORTED_BY_SDK'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('schema and diagnose commands work offline', () => {
  const schemaOut = execFileSync(process.execPath, [BIN, 'schema', '--output', 'agent'], { encoding: 'utf8' });
  const schema = JSON.parse(schemaOut);
  assert.equal(schema.schema, 'flop-doctor/v1');

  const diag = runCliProc(['diagnose', '--error', 'turn tariff exceeds escrow', '--output', 'agent']);
  assert.equal(diag.status, 1);
  assert.equal(JSON.parse(diag.stdout).findings[0].code, 'TURN_TARIFF_EXCEEDS_ESCROW');
});

test('bad CLI numeric inputs and unsupported networks return usage errors without echoing input', () => {
  for (const args of [['network', '--timeout', '0'], ['network', '--network', 'mainnet'],
    ['network', '--network', '__proto__'], ['network', '--rpc', 'wss://example.org/?token=SENSITIVE']]) {
    const result = runCliProc(args);
    assert.equal(result.status, 2);
    assert.doesNotMatch(result.stderr, /SENSITIVE|ValidationError|at runCli/);
  }
});

test('a gap below the current runtime spec still fails exact SDK qualification', () => {
  const dir = mkdtempSync(join(tmpdir(), 'flop-doctor-gap-'));
  try {
    const path = join(dir, 'fixture.json');
    writeFileSync(path, JSON.stringify({ chain: { specVersion: 1014046 } }));
    const result = runCliProc(['runtime', '--fixture', path, '--output', 'agent']);
    assert.equal(result.status, 1);
    const report = JSON.parse(result.stdout);
    assert.ok(report.findings.some(f => f.code === 'RUNTIME_UNSUPPORTED_BY_SDK' && f.origin === 'compatibility'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
