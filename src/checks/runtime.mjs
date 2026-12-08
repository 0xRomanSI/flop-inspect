// Runtime and SDK/CLI version compatibility diagnostics (plus optional local package inspection).

import { readBoundedFile } from '../input.mjs';
import { join, resolve } from 'node:path';
import { finding, transportFailure } from '../model.mjs';
import { sanitizeText } from '../format.mjs';

// The bundled SDK is pinned exactly in package.json and npm-shrinkwrap.json; keep this in step.
const SDK_VERSION = '0.16.0';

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
    return specVersion > pkg.maxQualifiedSpecVersion
      ? { supported: false, reason: `specVersion exceeds known release upper limit ${pkg.maxQualifiedSpecVersion}` }
      : { supported: null, reason: 'Exact runtime qualification list unavailable for this release' };
  }
  return { supported: null, reason: 'no compatibility metadata' };
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(readBoundedFile(filePath, 512 * 1024));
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
        detected.push({ source: 'package.json', name, declared: /^[v~^<>=|.0-9 x*-]{1,40}$/.test(deps[name]) ? deps[name] : '<non-registry declaration>' });
      }
    }
  }
  for (const name of ['@flop-labs/sdk', '@flop-labs/cli']) {
    const installed = readJsonSafe(join(root, 'node_modules', ...name.split('/'), 'package.json'));
    if (installed?.version && /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(installed.version)) {
      detected.push({ source: 'node_modules', name, installed: sanitizeText(installed.version, 40) });
    }
  }

  const pyprojectPath = join(root, 'pyproject.toml');
  {
    try {
      const raw = readBoundedFile(pyprojectPath, 65_536);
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

export async function checkRuntime({ provider, profile, sdkVersion = null, checkDir = null }) {
  const findings = [];
  const errors = [];
  const data = {};

  let snapshot;
  try {
    snapshot = await provider.getSnapshot();
  } catch (error) {
    errors.push({ source: 'rpc', fatal: true, origin: transportFailure(error, { userSupplied: Boolean(provider.rpcOverridden) }).origin,
      message: sanitizeText(error?.message, 200) });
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

  if (snapshot.specVersion === null || snapshot.transactionVersion === null || snapshot.specName === null) {
    errors.push({ source: 'rpc', fatal: true, message: 'The finalized runtime version is unavailable.' });
    return { findings, data, errors };
  }
  const sdk = await import('@flop-labs/sdk').catch(() => null);
  if (!sdk) errors.push({ source: 'sdk', fatal: false, origin: 'compatibility', message: 'The SDK runtime allowlist could not be loaded.' });
  const SUPPORTED_SPEC_VERSIONS = sdk?.SUPPORTED_SPEC_VERSIONS;
  const qualified = { transactionVersion: 2, supportedSpecVersions: SUPPORTED_SPEC_VERSIONS };
  const packages = [
    { name: '@flop-labs/sdk', version: SDK_VERSION, ...qualified, basis: 'bundled_sdk_export',
      notes: 'SUPPORTED_SPEC_VERSIONS exported by the bundled SDK.' },
    { name: '@flop-labs/cli', version: '0.11.1', ...qualified, basis: 'dependency_range_assumption',
      notes: `Declares @flop-labs/sdk ^0.16.0, so its list depends on the SDK resolved at install time. Assessed with the bundled SDK ${SDK_VERSION} list; inspect an installation with --check-dir.` },
    { name: 'flop-sdk', version: '0.7.1', ...qualified, basis: 'published_wheel_allowlist',
      notes: `The published Python wheel carried the same allowlist as SDK ${SDK_VERSION} at release verification.` },
    ...(profile.sdkCompatibility?.packages ?? []),
  ];
  const matrix = packages.map(pkg => ({
    name: pkg.name,
    version: pkg.version,
    ...isSupportedByPackage(pkg, snapshot.specVersion, snapshot.transactionVersion),
    basis: pkg.basis ?? 'profile_release_record',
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
    data.localDirectory = { detected };
    for (const item of detected) {
      if (!item.installed && detected.some(other => other.name === item.name && other.installed)) continue;
      const version = item.installed ?? item.declared?.replace(/^={1,2}\s*/, '');
      const matched = packages.find(pkg => pkg.name === item.name && pkg.version === version);
      if (matched) {
        evaluated.push({ ...matched, source: `${item.source}:${item.name}` });
      } else {
        findings.push(finding({
          code: 'LOCAL_PACKAGE_QUALIFICATION_UNKNOWN', category: 'runtime', severity: 'warn', confidence: 'unknown',
          title: `Exact runtime qualification for ${item.name} is unavailable`,
          summary: 'A package range or an unlisted release does not establish the runtime versions supported by the installed code.',
          evidence: item,
          recommendations: ['Check the installed release and its published exact runtime allowlist.'],
        }));
      }
    }
    if (!detected.length) {
      findings.push(finding({
        code: 'NO_FLOP_PACKAGES_FOUND_IN_DIR',
        category: 'runtime',
        severity: 'info',
        confidence: 'confirmed',
        title: 'No FLOP SDK/CLI manifests found in directory',
        summary: `Checked package.json, node_modules/@flop-labs/*, and pyproject.toml in the selected directory.`,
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
          `Use a release explicitly qualifying specVersion ${snapshot.specVersion}. The bundled SDK ${SDK_VERSION} ${
            Array.isArray(SUPPORTED_SPEC_VERSIONS) && SUPPORTED_SPEC_VERSIONS.includes(snapshot.specVersion) ? 'qualifies' : 'does not qualify'} it.`,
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
    } else {
      findings.push(finding({
        code: 'RUNTIME_QUALIFICATION_UNKNOWN', category: 'runtime', severity: 'warn', confidence: 'unknown',
        title: `Exact runtime qualification for ${pkg.name}@${pkg.version} is unavailable`,
        summary: check.reason,
      }));
    }
  }

  return { findings, data, errors };
}
