// Runtime and SDK/CLI version compatibility diagnostics (plus optional local package inspection).

import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { finding } from '../model.mjs';
import { sanitizeText } from '../format.mjs';

function isSupportedByPackage(pkg, specVersion, txVersion) {
  if (pkg.transactionVersion !== undefined && pkg.transactionVersion !== txVersion) {
    return { supported: false, reason: `transactionVersion ${txVersion} != expected ${pkg.transactionVersion}` };
  }
  if (Array.isArray(pkg.supportedSpecVersions)) {
    const ok = pkg.supportedSpecVersions.includes(specVersion);
    return {
      supported: ok,
      reason: ok ? 'explicitly listed in SUPPORTED_SPEC_VERSIONS' : `specVersion ${specVersion} is outside pinned SUPPORTED_SPEC_VERSIONS`,
    };
  }
  if (typeof pkg.maxQualifiedSpecVersion === 'number') {
    const ok = specVersion <= pkg.maxQualifiedSpecVersion;
    return {
      supported: ok,
      reason: ok
        ? `specVersion ${specVersion} <= max qualified ${pkg.maxQualifiedSpecVersion}`
        : `specVersion ${specVersion} > max qualified ${pkg.maxQualifiedSpecVersion}`,
    };
  }
  return { supported: null, reason: 'no compatibility metadata' };
}

function readJsonSafe(filePath) {
  try {
    if (!existsSync(filePath)) return null;
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

/** Inspect only manifest/package metadata in a user-provided directory (never .env, keys, or configs). */
export function inspectProjectDirectory(dirPath) {
  const root = resolve(dirPath);
  const detected = [];

  const rootPkg = readJsonSafe(join(root, 'package.json'));
  if (rootPkg) {
    const deps = { ...(rootPkg.dependencies ?? {}), ...(rootPkg.devDependencies ?? {}) };
    for (const name of ['@flop-labs/sdk', '@flop-labs/cli']) {
      if (deps[name]) {
        detected.push({ source: 'package.json', name, declared: sanitizeText(deps[name], 40) });
      }
    }
  }
  for (const name of ['@flop-labs/sdk', '@flop-labs/cli']) {
    const installed = readJsonSafe(join(root, 'node_modules', ...name.split('/'), 'package.json'));
    if (installed?.version) {
      detected.push({ source: 'node_modules', name, installed: sanitizeText(installed.version, 40) });
    }
  }

  const pyprojectPath = join(root, 'pyproject.toml');
  if (existsSync(pyprojectPath)) {
    try {
      const raw = readFileSync(pyprojectPath, 'utf8').slice(0, 65_536);
      const match = /flop-sdk\s*([=<>!~]=?\s*[0-9.]+)/.exec(raw);
      if (match) {
        detected.push({ source: 'pyproject.toml', name: 'flop-sdk', declared: sanitizeText(match[1], 40) });
      }
    } catch {
      // ignore unreadable pyproject
    }
  }
  return detected;
}

function compareSemver(a, b) {
  const pa = String(a).replace(/^[^0-9]*/, '').split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b).replace(/^[^0-9]*/, '').split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  }
  return 0;
}

export async function checkRuntime({ provider, profile, sdkVersion = null, checkDir = null }) {
  const findings = [];
  const errors = [];
  const data = {};

  let snapshot;
  try {
    snapshot = await provider.getSnapshot();
  } catch (error) {
    errors.push({ source: 'rpc', fatal: true, message: sanitizeText(error?.message, 200) });
    return { findings, data, errors };
  }

  if (snapshot.genesisMismatch) {
    findings.push(finding({
      code: 'GENESIS_MISMATCH',
      category: 'runtime',
      severity: 'fail',
      confidence: 'confirmed',
      title: 'Cannot verify runtime compatibility due to genesis mismatch',
      summary: `Node genesis ${snapshot.observedGenesisHash} does not match expected ${snapshot.expectedGenesisHash}.`,
      evidence: snapshot,
      recommendations: ['Reconnect to the pinned network RPC before evaluating runtime compatibility.'],
    }));
    return { findings, data, errors };
  }

  const packages = profile.sdkCompatibility?.packages ?? [];
  const matrix = packages.map(pkg => ({
    name: pkg.name,
    version: pkg.version,
    ...isSupportedByPackage(pkg, snapshot.specVersion, snapshot.transactionVersion),
    notes: pkg.notes ?? null,
  }));

  data.runtime = {
    specName: snapshot.specName,
    specVersion: snapshot.specVersion,
    transactionVersion: snapshot.transactionVersion,
    expectedSpecName: profile.runtimeSpecName,
    expectedTransactionVersion: profile.transactionVersion,
  };
  data.compatibilityMatrix = matrix;

  if (profile.runtimeSpecName && snapshot.specName !== profile.runtimeSpecName) {
    findings.push(finding({
      code: 'RUNTIME_SPEC_NAME_MISMATCH',
      category: 'runtime',
      severity: 'fail',
      confidence: 'confirmed',
      title: 'Unexpected runtime specName',
      summary: `Chain reports specName ${snapshot.specName}, expected ${profile.runtimeSpecName}.`,
      evidence: data.runtime,
      recommendations: ['Verify that the RPC endpoint belongs to the intended network.'],
    }));
  }

  // Determine target SDK(s) to evaluate
  const evaluated = [];
  if (sdkVersion) {
    const cleanVer = sanitizeText(sdkVersion, 40).replace(/^v/i, '');
    const exact = packages.find(p => p.name === '@flop-labs/sdk' && p.version === cleanVer);
    if (exact) {
      evaluated.push({ ...exact, source: '--sdk-version' });
    } else {
      findings.push(finding({
        code: 'SDK_VERSION_UNKNOWN_TO_MATRIX',
        category: 'runtime',
        severity: 'warn',
        confidence: 'unknown',
        title: `SDK version ${cleanVer} is not in local compatibility pin table`,
        summary: `Runtime is ${snapshot.specName}/${snapshot.specVersion} (txVersion ${snapshot.transactionVersion}). Verify SUPPORTED_SPEC_VERSIONS in your installed @flop-labs/sdk package.`,
        evidence: { requestedSdkVersion: cleanVer, runtime: data.runtime },
        recommendations: ['Check node_modules/@flop-labs/sdk/dist/runtime-compatibility.js against the live specVersion.'],
      }));
    }
  } else {
    const defaultPkg = packages.find(p => `${p.name}@${p.version}` === profile.sdkCompatibility?.defaultSdk) ?? packages[0];
    if (defaultPkg) evaluated.push({ ...defaultPkg, source: 'pinned-baseline' });
  }

  if (checkDir) {
    const detected = inspectProjectDirectory(checkDir);
    data.localDirectory = { path: resolve(checkDir), detected };
    for (const item of detected) {
      const ver = item.installed ?? item.declared;
      const clean = ver?.replace(/^[=<>!~^v]+/, '').trim();
      const matched = packages.find(p => p.name === item.name && p.version === clean);
      if (matched) {
        evaluated.push({ ...matched, source: `${item.source}:${item.name}` });
      }
    }
    if (!detected.length) {
      findings.push(finding({
        code: 'NO_FLOP_PACKAGES_FOUND_IN_DIR',
        category: 'runtime',
        severity: 'info',
        confidence: 'confirmed',
        title: 'No FLOP SDK/CLI manifests found in directory',
        summary: `Checked package.json, node_modules/@flop-labs/*, and pyproject.toml under ${resolve(checkDir)}.`,
        evidence: data.localDirectory,
      }));
    }
  }

  for (const pkg of evaluated) {
    const check = isSupportedByPackage(pkg, snapshot.specVersion, snapshot.transactionVersion);
    if (check.supported === false) {
      findings.push(finding({
        code: 'RUNTIME_UNSUPPORTED_BY_SDK',
        category: 'runtime',
        severity: 'fail',
        confidence: 'confirmed',
        title: `${pkg.name}@${pkg.version} does not support live runtime ${snapshot.specVersion}`,
        summary: `Live chain runs ${snapshot.specName} specVersion ${snapshot.specVersion} (txVersion ${snapshot.transactionVersion}), but ${pkg.name}@${pkg.version} (${pkg.source}) fails qualification: ${check.reason}.`,
        evidence: { package: `${pkg.name}@${pkg.version}`, source: pkg.source, runtime: data.runtime },
        recommendations: [
          `Upgrade ${pkg.name} to a release qualifying specVersion ${snapshot.specVersion} before submitting extrinsics.`,
          'Pause automated spending across runtime upgrades until the pinned SDK supports the new specVersion.',
        ],
      }));
    } else if (check.supported === true) {
      findings.push(finding({
        code: 'RUNTIME_SDK_COMPATIBLE',
        category: 'runtime',
        severity: 'ok',
        confidence: 'confirmed',
        title: `${pkg.name}@${pkg.version} supports live runtime ${snapshot.specVersion}`,
        summary: `Runtime ${snapshot.specName}/${snapshot.specVersion} (txVersion ${snapshot.transactionVersion}) is qualified for ${pkg.name}@${pkg.version} (${check.reason}).`,
        evidence: { package: `${pkg.name}@${pkg.version}`, source: pkg.source, runtime: data.runtime },
      }));
    }

    if (pkg.name === '@flop-labs/sdk' && compareSemver(pkg.version, '0.14.1') >= 0) {
      findings.push(finding({
        code: 'SDK_0141_MAX_DURATION_ADVISORY',
        category: 'runtime',
        severity: 'info',
        confidence: 'confirmed',
        title: 'Set maxDurationSeconds explicitly on SDK >= 0.14.1',
        summary: 'SDK >= 0.14.1 defaults maxDurationSeconds to 3600 blocks when omitted (~6h wait before timeout refund on a dead miner). Always pass an explicit maxDurationSeconds such as 1200.',
        evidence: { package: `${pkg.name}@${pkg.version}` },
        recommendations: ['Pass explicit maxDurationSeconds (or --max-duration 1200) on every channel open.'],
      }));
    }
  }

  return { findings, data, errors };
}
