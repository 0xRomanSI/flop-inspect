import test from 'node:test';
import assert from 'node:assert/strict';
import { expandIpv6, isPrivateIp, resolveExternalUrl as resolveForTest, safeFetchJson, UnsafeUrlError, validateExternalUrl } from '../src/net.mjs';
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

test('compressed and expanded IPv6 forms of reserved ranges are blocked (regression)', () => {
  const blocked = [
    // 2001::/23 IETF protocol assignments, written compressed: v0.3.0 treated these as public.
    '2001::1', '2001:0::1', '2001:0:0:0::1', '2001:0000:4136:e378:8000:63bf:3fff:fdd2', '2001:1::1',
    '2001:2::1', '2001:3::1', '2001:4:112::1', '2001:10::1', '2001:20::1', '2001:1ff:ffff::1',
    // Documentation, 6to4 and the 3fff::/20 documentation block, compressed and expanded.
    '2001:db8::', '2001:db8::1', '2001:0db8:0000:0000:0000:0000:0000:0001', '2002::1', '2002:a00:1::1',
    '3fff::', '3fff:fff:ffff::1',
    // Outside global unicast: unspecified, loopback, IPv4-compatible, -mapped, -translated, discard,
    // unique-local, link-local with zone, site-local and multicast.
    '::', '::1', '0:0:0:0:0:0:0:1', '::10.0.0.1', '::ffff:10.0.0.1', '::ffff:0a00:0001', '0:0:0:0:0:ffff:7f00:1',
    '64:ff9b::7f00:1', '64:ff9b:1::1', '100::1', 'fc00::', 'fdff:ffff::1', 'fe80::1%en0', 'fec0::1', 'ff02::1',
    'ff0e::1', '5f00::1',
    // Not an address at all.
    '2001::1::1', 'gggg::1', '', '[2001::1]',
  ];
  for (const ip of blocked) assert.equal(isPrivateIp(ip), true, `expected ${ip} to be blocked`);
  const allowed = ['2001:200::1', '2001:4860:4860::8888', '2606:4700:4700::1111', '2a00:1450:4001:80b::200e',
    '2620:fe::fe', '2400:cb00::1', '3ffe:ffff::1'];
  for (const ip of allowed) assert.equal(isPrivateIp(ip), false, `expected ${ip} to be public`);
});

test('expandIpv6 produces eight words for every valid text form and rejects invalid ones', () => {
  assert.deepEqual(expandIpv6('2001::1'), [0x2001, 0, 0, 0, 0, 0, 0, 1]);
  assert.deepEqual(expandIpv6('::ffff:1.2.3.4'), [0, 0, 0, 0, 0, 0xffff, 0x0102, 0x0304]);
  assert.deepEqual(expandIpv6('1:2:3:4:5:6:7::'), [1, 2, 3, 4, 5, 6, 7, 0]);
  assert.deepEqual(expandIpv6('[FE80::1%25eth0]'), [0xfe80, 0, 0, 0, 0, 0, 0, 1]);
  for (const bad of ['1:2:3:4:5:6:7:8:9', '1::2::3', '::ffff:999.1.1.1', '10.0.0.1', 'example.org']) {
    assert.equal(expandIpv6(bad), null, bad);
  }
});

test('DNS answers in reserved IPv6 ranges are refused before any connection', async () => {
  for (const address of ['2001::1', '2002:c0a8:101::1', '64:ff9b::a00:1', '::ffff:192.168.1.1']) {
    await assert.rejects(resolveForTest('https://example.org', { lookup: async () => [{ address, family: 6 }] }),
      { code: 'UNSAFE_URL' }, address);
  }
  await assert.rejects(resolveForTest('https://example.org', { lookup: async () =>
    [{ address: '2606:4700::1111', family: 6 }, { address: '2001::1', family: 6 }] }), { code: 'UNSAFE_URL' });
});

test('IPv4 transition and reserved ranges stay blocked', () => {
  for (const ip of ['192.88.99.1', '198.18.0.1', '192.0.0.8', '255.255.255.255', '224.0.0.251']) {
    assert.equal(isPrivateIp(ip), true, ip);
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
