// Pack the release tarball and install it the two documented ways:
//   1. `npm install <tarball>`: convenient; npm resolves transitive ranges itself, so the tree may
//      differ from npm-shrinkwrap.json in positions the pins do not fix.
//   2. Unpacked `npm ci --omit=dev`: reproducible; the installed tree must equal the shrinkwrap.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'flop-inspect-package-'));
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const npm = process.env.npm_execpath;
assert.ok(npm, 'Run with npm run test:package');
const NPM_FLAGS = ['--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline', '--fetch-retries=1', '--fetch-timeout=25000'];

function run(args, cwd, timeout = 120_000) {
  const result = spawnSync(process.execPath, args, { cwd, encoding: 'utf8', timeout });
  assert.equal(result.error, undefined, result.stderr || result.error?.message);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result;
}

/** name@version of every installed package below `base/node_modules`, nested copies included. */
function installedTree(base) {
  const found = [];
  const walk = modules => {
    if (!existsSync(modules)) return;
    for (const entry of readdirSync(modules)) {
      if (entry.startsWith('.')) continue;
      const scoped = entry.startsWith('@') ? readdirSync(join(modules, entry)).map(sub => join(modules, entry, sub)) : [join(modules, entry)];
      for (const path of scoped) {
        const manifest = join(path, 'package.json');
        if (!existsSync(manifest)) continue;
        const { name, version } = JSON.parse(readFileSync(manifest, 'utf8'));
        found.push(`${name}@${version}`);
        walk(join(path, 'node_modules'));
      }
    }
  };
  walk(join(base, 'node_modules'));
  return found.sort();
}

function checkEntry(base) {
  const entry = join(base, pkg.bin[pkg.name]);
  assert.equal(run([entry, '--version'], dir).stdout.trim(), pkg.version);
  const diagnose = run([entry, 'diagnose', '--error', 'unclassified smoke sample', '--output', 'agent'], dir);
  const report = JSON.parse(diagnose.stdout);
  assert.equal(report.readOnly, true);
  assert.equal(report.schema, 'flop-inspect/v1');
  assert.equal(report.sourceMode, 'offline');
  assert.doesNotMatch(diagnose.stderr, /multiple versions/);
  const legacy = join(base, pkg.bin['flop-doctor']);
  assert.equal(JSON.parse(run([legacy, 'schema', '--output', 'agent'], dir).stdout).schema, 'flop-doctor/v1');
}

try {
  const [pack] = JSON.parse(run([npm, 'pack', '--ignore-scripts', '--json', '--pack-destination', dir], root).stdout);
  const files = pack.files.map(file => file.path);
  assert.ok(files.includes('npm-shrinkwrap.json'));
  for (const path of files) assert.match(path, /^(?:src\/|bin\/|docs\/|README\.md$|SECURITY\.md$|LICENSE$|NOTICE$|SKILL\.md$|llms\.txt$|CHANGELOG\.md$|package\.json$|npm-shrinkwrap\.json$)/);
  const tarball = join(dir, pack.filename);

  // 1. Dependency install of the tarball: one @polkadot/types version, the pinned one.
  const asDependency = join(dir, 'as-dependency');
  mkdirSync(asDependency);
  run([npm, 'install', ...NPM_FLAGS, '--no-save', tarball], asDependency, 300_000);
  const types = installedTree(asDependency).filter(item => item.startsWith('@polkadot/types@'));
  assert.deepEqual([...new Set(types)], [`@polkadot/types@${pkg.dependencies['@polkadot/types']}`],
    `@polkadot/types drifted: ${types.join(', ')}`);
  checkEntry(join(asDependency, 'node_modules', pkg.name));

  // 2. Unpacked npm ci: the installed tree equals the shipped shrinkwrap exactly.
  const unpacked = join(dir, 'unpacked');
  mkdirSync(unpacked);
  run(['-e', `require('node:child_process').execFileSync('tar', ['-xzf', ${JSON.stringify(tarball)}, '-C', ${JSON.stringify(unpacked)}, '--strip-components=1'])`], dir);
  run([npm, 'ci', '--omit=dev', ...NPM_FLAGS], unpacked, 300_000);
  const lock = JSON.parse(readFileSync(join(unpacked, 'npm-shrinkwrap.json'), 'utf8'));
  const locked = Object.entries(lock.packages).filter(([key, value]) => key && !value.dev)
    .map(([key, value]) => `${key.split('node_modules/').pop()}@${value.version}`).sort();
  assert.deepEqual(installedTree(unpacked), locked, 'npm ci did not reproduce the shrinkwrap');
  checkEntry(unpacked);

  console.log(`Packed ${pack.filename} (${pack.size} bytes) and installed it as a dependency and with npm ci (${locked.length} locked packages)`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
