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

test('unspecified findings and errors are never assumed upstream', async () => {
  const { finding, buildReport } = await import('../src/model.mjs');
  for (const code of ['RPC_SOMETHING_NEW', 'FAUCET_NEW_STATE', 'GATEWAY_X', 'MINER_Y', 'FEE_Z', 'OFFER_FEEDS_W']) {
    assert.equal(finding({ code, category: 'x', severity: 'warn', confidence: 'unknown', title: '', summary: '' }).origin, 'unknown', code);
  }
  assert.equal(finding({ code: 'RUNTIME_X', category: 'x', severity: 'fail', confidence: 'confirmed', title: '', summary: '' }).origin, 'compatibility');
  assert.equal(finding({ code: 'GENESIS_MISMATCH', category: 'x', severity: 'fail', confidence: 'confirmed', title: '', summary: '' }).origin, 'configuration');
  assert.equal(finding({ code: 'RPC_X', category: 'x', severity: 'warn', confidence: 'confirmed', title: '', summary: '', origin: 'upstream' }).origin, 'upstream');
  assert.throws(() => finding({ code: 'X', category: 'x', severity: 'warn', confidence: 'unknown', title: '', summary: '', origin: 'remote' }));
  const report = buildReport({ command: 'network', network: 'testnet', errors: [
    { source: 'rpc', fatal: false, message: 'a' }, { source: 'gateway', fatal: false, message: 'b', origin: 'upstream' },
    { source: 'x', fatal: false, message: 'c', origin: 'bogus' }] });
  assert.deepEqual(report.errors.map(error => error.origin), ['unknown', 'upstream', 'unknown']);
});

test('local limits, configuration errors, ambiguous transport and verified upstream stay distinct', () => {
  const origin = code => transportFailure(new TransportReadError('x', code)).origin;
  assert.equal(origin('RESPONSE_TOO_LARGE'), 'local_implementation');
  assert.equal(origin('REDIRECT'), 'local_implementation');
  assert.equal(origin('RPC_METHOD_REFUSED'), 'local_implementation');
  assert.equal(origin('RPC_TIMEOUT'), 'unknown');
  assert.equal(origin('TRANSPORT_ERROR'), 'unknown');
  assert.equal(origin('DNS_FAILED'), 'unknown');
  assert.equal(transportFailure(new TransportReadError('x', 'DNS_FAILED'), { userSupplied: true }).origin, 'configuration');
  assert.equal(origin('RPC_READ_REJECTED'), 'upstream');
  assert.equal(transportFailure(new Error('plain')).origin, 'unknown');
});

test('a client-side turn timeout is not attributed to the miner', async () => {
  const { diagnoseErrorInput } = await import('../src/checks/diagnose.mjs');
  const found = diagnoseErrorInput('turn 1 timed out after 60000ms').findings.find(f => f.code === 'TURN_TIMEOUT_60S');
  assert.deepEqual([found.origin, found.confidence], ['unknown', 'likely']);
});

test('a non-success gateway catalog response is upstream; a size cap is a local limit', async () => {
  const { checkOffers } = await import('../src/checks/offers.mjs');
  for (const [response, expected] of [[async () => ({ ok: false, status: 500 }), 'upstream'],
    [async () => { throw new TransportReadError('big', 'RESPONSE_TOO_LARGE'); }, 'local_implementation']]) {
    const base = createFixtureProvider(structuredClone(fixture), { profile });
    const provider = { ...base, fetchJson: async url => url.includes('/v1/models') ? response() : base.fetchJson(url) };
    const result = await checkOffers({ provider, profile });
    const error = result.errors.find(item => item.source === 'gateway');
    assert.equal(error?.origin, expected);
  }
});
