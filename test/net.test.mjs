import test from 'node:test';
import assert from 'node:assert/strict';
import { isPrivateIp, safeFetchJson, UnsafeUrlError, validateExternalUrl } from '../src/net.mjs';
import { canonicalJson, sanitizeText } from '../src/format.mjs';

test('isPrivateIp blocks IPv4, IPv6, and IPv4-mapped private/loopback/link-local ranges', () => {
  for (const ip of [
    '127.0.0.1',
    '10.0.0.1',
    '172.16.5.1',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '::1',
    '::',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:a9fe:a9fe',
  ]) {
    assert.equal(isPrivateIp(ip), true, `expected ${ip} to be private`);
  }
  for (const ip of ['1.1.1.1', '8.8.8.8', '2606:4700:4700::1111']) {
    assert.equal(isPrivateIp(ip), false, `expected ${ip} to be public`);
  }
});

test('validateExternalUrl blocks non-https, credentials, literal IPs, local names, and private DNS resolutions', async () => {
  const publicLookup = async () => [{ address: '1.1.1.1', family: 4 }];
  await validateExternalUrl('https://faucet.flop.network/health', { lookup: publicLookup });
  await validateExternalUrl('wss://testnet.flop.network/', { protocols: ['wss:'], lookup: publicLookup });

  await assert.rejects(
    () => validateExternalUrl('http://faucet.flop.network', { lookup: publicLookup }),
    UnsafeUrlError
  );
  await assert.rejects(
    () => validateExternalUrl('file:///etc/passwd', { lookup: publicLookup }),
    UnsafeUrlError
  );
  await assert.rejects(
    () => validateExternalUrl('https://user:pass@faucet.flop.network', { lookup: publicLookup }),
    UnsafeUrlError
  );
  await assert.rejects(
    () => validateExternalUrl('https://127.0.0.1/health', { lookup: publicLookup }),
    UnsafeUrlError
  );
  await assert.rejects(
    () => validateExternalUrl('https://localhost/health', { lookup: publicLookup }),
    UnsafeUrlError
  );
  await assert.rejects(
    () => validateExternalUrl('https://metadata.internal/latest', { lookup: publicLookup }),
    UnsafeUrlError
  );
  await assert.rejects(
    () => validateExternalUrl('https://rebind.example.com/', {
      lookup: async () => [{ address: '1.1.1.1', family: 4 }, { address: '10.0.0.5', family: 4 }],
    }),
    UnsafeUrlError
  );
});

test('safeFetchJson enforces GET without redirects and caps response size', async () => {
  const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
  const res = await safeFetchJson('https://example.org/ok', {
    lookup: publicLookup,
    fetcher: async (url, init) => {
      assert.equal(init.method, 'GET');
      assert.equal(init.redirect, 'error');
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.data, { ok: true });

  await assert.rejects(
    () => safeFetchJson('https://example.org/huge', {
      lookup: publicLookup,
      maxBytes: 16,
      fetcher: async () => new Response('x'.repeat(100), { status: 200 }),
    }),
    /exceeded 16 byte limit/
  );
});

test('sanitizeText strips ANSI escapes and control characters; canonicalJson sorts keys', () => {
  assert.equal(sanitizeText('hi \x1b[31mred\x1b[0m\n\tthere\x07'), 'hi red there');
  assert.equal(canonicalJson({ b: 1n, a: { d: 2, c: 3 } }, false), '{"a":{"c":3,"d":2},"b":"1"}');
});

test('socket lookup receives the exact public addresses already vetted during resolution', async () => {
  const { resolveExternalUrl } = await import('../src/net.mjs');
  let calls = 0;
  const publicIp = { address: '93.184.216.34', family: 4 };
  const target = await resolveExternalUrl('https://example.org', { lookup: async () => {
    calls++;
    return calls === 1 ? [publicIp] : [{ address: '127.0.0.1', family: 4 }];
  } });
  const addresses = await new Promise((resolve, reject) => {
    target.lookup('example.org', { all: true }, (err, list) => err ? reject(err) : resolve(list));
  });
  assert.deepEqual(addresses, [publicIp]);
  assert.equal(calls, 1);
  for (const ip of ['::ffff:0:7f00:1', '::127.0.0.1', '2001:db8::1', '64:ff9b::a9fe:a9fe', '2002:7f00:1::1']) {
    assert.equal(isPrivateIp(ip), true);
  }
});

test('RPC allowlist admits only the known read RPCs and named read-only runtime APIs', async () => {
  const { isReadOnlyRpc } = await import('../src/rpc.mjs');
  assert.equal(isReadOnlyRpc('chain_getFinalizedHead'), true);
  assert.equal(isReadOnlyRpc('state_call', ['TransactionPaymentCallApi_query_call_info']), true);
  for (const method of ['author_submitExtrinsic', 'author_submitAndWatchExtrinsic', 'author_insertKey', 'offchain_localStorageSet']) {
    assert.equal(isReadOnlyRpc(method), false);
  }
  assert.equal(isReadOnlyRpc('state_call', ['BlockBuilder_apply_extrinsic']), false);
});
