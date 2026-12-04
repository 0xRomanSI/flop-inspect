import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { getProfile } from '../src/profiles.mjs';
import { createFixtureProvider } from '../src/chain.mjs';
import { transportFailure } from '../src/model.mjs';
import { TransportReadError, UnsafeUrlError } from '../src/net.mjs';
import { checkNetwork } from '../src/checks/network.mjs';
import { checkFaucet } from '../src/checks/faucet.mjs';

const profile = getProfile('testnet');
const fixture = JSON.parse(readFileSync(new URL('./fixtures/stuck-channel-and-vouchers.json', import.meta.url), 'utf8'));
const dns = () => new TransportReadError('Endpoint DNS resolution failed or timed out', 'DNS_FAILED');

function failingProvider(error, extra = {}) {
  const provider = createFixtureProvider(structuredClone(fixture), { profile });
  return { ...provider, getSnapshot: async () => { throw error; }, ...extra };
}

async function rpcFinding(provider) {
  const result = await checkNetwork({ provider, profile, includeServices: false });
  return result.findings.find(f => f.code === 'RPC_UNAVAILABLE');
}

test('a DNS failure on the pinned RPC is attributed to an unknown origin', async () => {
  const found = await rpcFinding(failingProvider(dns()));
  assert.equal(found.origin, 'unknown');
  assert.equal(found.confidence, 'likely');
  assert.match(found.summary, /local resolver, a network policy or the endpoint/);
  assert.equal(found.evidence.rpc, profile.rpcWss);
});

test('a DNS failure on a user-supplied --rpc host is a configuration problem and names that URL', async () => {
  const url = 'wss://rpc.invalid.example/';
  const found = await rpcFinding(failingProvider(dns(), { rpcOverridden: true, rpcEndpoint: url }));
  assert.equal(found.origin, 'configuration');
  assert.equal(found.evidence.rpc, url);
  assert.ok(found.summary.includes(url));
});

test('timeouts and closed connections stay unknown; unsafe URLs stay configuration', async () => {
  const timeout = await rpcFinding(failingProvider(new TransportReadError('Public RPC read timed out', 'RPC_TIMEOUT')));
  assert.deepEqual([timeout.origin, timeout.confidence], ['unknown', 'likely']);
  const unsafe = await rpcFinding(failingProvider(new UnsafeUrlError('Endpoint resolves to a private or reserved address')));
  assert.deepEqual([unsafe.origin, unsafe.confidence], ['configuration', 'confirmed']);
  assert.equal(transportFailure(new TransportReadError('x', 'RPC_LIMIT')).origin, 'local_implementation');
});

test('an unreachable faucet is not asserted to be an upstream outage', async () => {
  const provider = { ...createFixtureProvider(structuredClone(fixture), { profile }), fetchJson: async () => { throw dns(); } };
  const result = await checkFaucet({ provider, profile });
  const found = result.findings.find(f => f.code === 'FAUCET_UNREACHABLE');
  assert.deepEqual([found.origin, found.confidence], ['unknown', 'likely']);
});

test('a failing --compare-rpc peer is attributed to configuration on DNS failure', async () => {
  const provider = { ...createFixtureProvider(structuredClone(fixture), { profile }), compareRpc: async () => { throw dns(); } };
  const result = await checkNetwork({ provider, profile, includeServices: false, peers: ['wss://peer.invalid.example/'] });
  const found = result.findings.find(f => f.code === 'RPC_PEER_UNAVAILABLE');
  assert.equal(found.origin, 'configuration');
});
