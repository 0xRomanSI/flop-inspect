import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'flop-inspect-package-'));
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const npm = process.env.npm_execpath;
assert.ok(npm, 'Run with npm run test:package');
function run(args, cwd, timeout = 120_000) {
  const result = spawnSync(process.execPath, args, { cwd, encoding: 'utf8', timeout });
  assert.equal(result.error, undefined, result.stderr || result.error?.message);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout;
}
try {
  const [pack] = JSON.parse(run([npm, 'pack', '--ignore-scripts', '--json', '--pack-destination', dir], root));
  const files = pack.files.map(file => file.path);
  assert.ok(files.includes('npm-shrinkwrap.json'));
  for (const path of files) assert.match(path, /^(?:src\/|bin\/|docs\/|README\.md$|SECURITY\.md$|LICENSE$|NOTICE$|SKILL\.md$|llms\.txt$|CHANGELOG\.md$|package\.json$|npm-shrinkwrap\.json$)/);
  run([npm, 'install', '--ignore-scripts', '--no-audit', '--no-fund', '--no-save',
    '--prefer-offline', '--fetch-retries=1', '--fetch-timeout=25000', join(dir, pack.filename)], dir, 240_000);
  const entry = join(dir, 'node_modules', pkg.name, pkg.bin[pkg.name]);
  assert.equal(run([entry, '--version'], dir).trim(), pkg.version);
  const report = JSON.parse(run([entry, 'diagnose', '--error', 'unclassified smoke sample', '--output', 'agent'], dir));
  assert.equal(report.readOnly, true);
  assert.equal(report.schema, 'flop-inspect/v1');
  const legacy = join(dir, 'node_modules', pkg.name, pkg.bin['flop-doctor']);
  assert.equal(JSON.parse(run([legacy, 'schema', '--output', 'agent'], dir)).schema, 'flop-doctor/v1');
  assert.equal(report.sourceMode, 'offline');
  console.log(`Packed and installed ${pkg.name}@${pkg.version}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
