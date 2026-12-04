import { readFileSync } from 'node:fs';

const PROFILES = JSON.parse(readFileSync(new URL('./profiles.json', import.meta.url), 'utf8'));

/** Return a pinned network profile ('testnet' or 'devnet'). */
export function getProfile(network = 'testnet') {
  const key = String(network).toLowerCase();
  const profile = PROFILES[key];
  if (!Object.hasOwn(PROFILES, key)) {
    throw new Error(`Unsupported network ${JSON.stringify(network)}; expected one of: ${Object.keys(PROFILES).join(', ')}`);
  }
  return structuredClone(profile);
}

/** Return all supported network names. */
export function listNetworks() {
  return Object.keys(PROFILES);
}
