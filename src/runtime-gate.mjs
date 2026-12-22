// Runtime qualification for semantic conclusions.
//
// Two views agreeing on a spec version establish internal consistency, not that this release knows
// what the runtime's records mean. A semantic conclusion (a recovery class, a deadline condition, a
// refund bucket, a decoded closing event, an admitted offer) is drawn only when the runtime at the
// block being interpreted passes every identity check:
//
//   specName            equals the network profile's runtimeSpecName
//   transactionVersion  equals the network profile's transactionVersion
//   specVersion         is in the bundled @flop-labs/sdk SUPPORTED_SPEC_VERSIONS allowlist
//   layout              is one this release verified for the operation (QUALIFIED_LAYOUTS)
//
// A failed check is `unsupported`; a missing observation or allowlist is `unknown`. Both suppress
// semantic conclusions: unknown never counts as supported. Raw observations stay reportable.

/**
 * ComputeChannel layouts verified by this release, per operation. Evidence: a structural, name-resolved
 * comparison of the finalized metadata at each upgrade boundary (LAYOUT_EVIDENCE) found every type read
 * here identical: ComputeChannel.Channels, ToplocEscalations, Disputes, ForwardPositions,
 * SettlementTariffPay and ChallengeWindowExtensions, the ten closing events, Assets.Issued and
 * System.ExtrinsicSuccess. A version outside the list is never decoded with these layouts, and a listed
 * version counts as verified on a network only with LAYOUT_EVIDENCE from that network.
 */
const VERIFIED = Object.freeze([1014042, 1014047, 1014049, 1014057, 1014058]);
export const QUALIFIED_LAYOUTS = Object.freeze({
  channel_classification: VERIFIED,
  terminal_events: VERIFIED,
  channel_storage_history: VERIFIED,
  offer_admission: null, // admission follows the SDK allowlist alone, as the official client does
});

/** Upgrade-boundary blocks whose metadata established QUALIFIED_LAYOUTS (verified 2026-12-08; 1014057 on 2026-12-17;
 * 1014058 on 2026-12-22, Testnet only: Devnet still ran 1014057 at finalized block 6903249). */
export const LAYOUT_EVIDENCE = Object.freeze({
  testnet: Object.freeze({ 'flop-testnet/1014042': 745003, 'flop-testnet/1014047': [745004, 1024891], 'flop-testnet/1014049': [1024892, 1497058],
    'flop-testnet/1014057': [1497059, 1769694], 'flop-testnet/1014058': 1769695 }),
  devnet: Object.freeze({ 'tzkv-runtime/1014042': [5009844, 5360686], 'tzkv-runtime/1014047': [5360687, 5655991],
    'tzkv-runtime/1014049': [5655992, 6383030], 'tzkv-runtime/1014057': 6383031 }),
});

export const OPERATIONS = Object.keys(QUALIFIED_LAYOUTS);

let allowlistPromise = null;
/** The bundled SDK allowlist, or null when the SDK cannot be loaded. */
export function loadSdkAllowlist() {
  allowlistPromise ??= import('@flop-labs/sdk')
    .then(sdk => Array.isArray(sdk?.SUPPORTED_SPEC_VERSIONS) ? [...sdk.SUPPORTED_SPEC_VERSIONS] : null)
    .catch(() => null);
  return allowlistPromise;
}

const tri = (observed, expected) => observed === null || observed === undefined || expected === null || expected === undefined
  ? null : observed === expected;

/**
 * Qualify the runtime observed at one block for one operation. `runtime` carries specName,
 * specVersion and transactionVersion as read at that block.
 */
export function qualifyRuntime(runtime, profile, supported, { operation = 'channel_classification', block = null } = {}) {
  const specName = typeof runtime?.specName === 'string' ? runtime.specName : null;
  const specVersion = Number.isSafeInteger(runtime?.specVersion) ? runtime.specVersion : null;
  const transactionVersion = Number.isSafeInteger(runtime?.transactionVersion) ? runtime.transactionVersion : null;
  const expectedSpecName = profile?.runtimeSpecName ?? null;
  const expectedTransactionVersion = profile?.transactionVersion ?? null;
  const specNameMatches = tri(specName, expectedSpecName);
  const txMatches = tri(transactionVersion, expectedTransactionVersion);
  const specQualified = specVersion === null || !Array.isArray(supported) ? null : supported.includes(specVersion);
  const layouts = QUALIFIED_LAYOUTS[operation];
  if (layouts === undefined) throw new Error(`Unknown runtime operation: ${operation}`);
  // A spec version is qualified per network: the layouts were read from that network's own metadata.
  const evidence = LAYOUT_EVIDENCE[profile?.network];
  const verified = layouts === null ? null
    : layouts.filter(version => !evidence || Object.hasOwn(evidence, `${expectedSpecName}/${version}`));
  const layoutQualified = verified === null ? true : specVersion === null ? null : verified.includes(specVersion);
  const checks = { specNameMatches, txMatches, specQualified, layoutQualified };
  const values = Object.values(checks);
  const status = values.includes(false) ? 'unsupported' : values.every(value => value === true) ? 'supported' : 'unknown';
  const failed = Object.entries(checks).filter(([, value]) => value === false).map(([key]) => key);
  const unknown = Object.entries(checks).filter(([, value]) => value === null).map(([key]) => key);
  return {
    status, operation, block: block === null || block === undefined ? null : String(block),
    specName, specVersion, transactionVersion, expectedSpecName, expectedTransactionVersion,
    ...checks, failedChecks: failed, unknownChecks: unknown,
    qualifiedLayouts: verified,
    basis: 'profile specName and transaction version, bundled @flop-labs/sdk SUPPORTED_SPEC_VERSIONS' +
      (layouts === null ? '' : ', and the layouts this release verified for the operation'),
  };
}

/** Convenience: qualify a runtime with the bundled SDK allowlist. */
export async function qualifyRuntimeWithSdk(runtime, profile, options) {
  return qualifyRuntime(runtime, profile, await loadSdkAllowlist(), options);
}

/** One sentence that names the failed or unknown checks, for finding summaries. */
export function describeGate(gate) {
  const label = { specNameMatches: `specName ${gate.specName ?? 'unknown'} (expected ${gate.expectedSpecName ?? 'unknown'})`,
    txMatches: `transaction version ${gate.transactionVersion ?? 'unknown'} (expected ${gate.expectedTransactionVersion ?? 'unknown'})`,
    specQualified: `spec version ${gate.specVersion ?? 'unknown'} in the bundled SDK allowlist`,
    layoutQualified: `a ${gate.operation} layout verified by this release for spec ${gate.specVersion ?? 'unknown'}` };
  const parts = [...gate.failedChecks.map(key => `failed: ${label[key]}`), ...gate.unknownChecks.map(key => `unknown: ${label[key]}`)];
  return parts.length ? parts.join('; ') : 'all identity checks passed';
}
