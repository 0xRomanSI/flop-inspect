// SSRF defense and bounded read-only HTTPS/WSS transport for untrusted network endpoints.

import dns from 'node:dns/promises';
import net from 'node:net';
import https from 'node:https';
import { Readable } from 'node:stream';
import { sanitizeText } from './format.mjs';

export class UnsafeUrlError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UnsafeUrlError';
    this.code = 'UNSAFE_URL';
  }
}

export class TransportReadError extends Error {
  constructor(message, code = 'TRANSPORT_ERROR') {
    super(message);
    this.name = 'TransportReadError';
    this.code = code;
  }
}

function ipv4ToInt(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(p => !Number.isInteger(p) || p < 0 || p > 255)) return null;
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

function inCidr4(ipInt, baseStr, prefix) {
  const base = ipv4ToInt(baseStr);
  if (base === null || ipInt === null) return false;
  const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
  return (ipInt & mask) === (base & mask);
}

/** Return true if an IPv4 or IPv6 address is loopback, private, link-local, carrier-grade NAT, or multicast. */
export function isPrivateIp(rawIp) {
  const ip = String(rawIp).trim().replace(/%.*$/, '').toLowerCase();
  const kind = net.isIP(ip);
  if (kind === 4) {
    const n = ipv4ToInt(ip);
    const blockedRanges = [
      ['0.0.0.0', 8],
      ['10.0.0.0', 8],
      ['100.64.0.0', 10],
      ['127.0.0.0', 8],
      ['169.254.0.0', 16],
      ['172.16.0.0', 12],
      ['192.0.0.0', 24],
      ['192.0.2.0', 24],
      ['192.168.0.0', 16],
      ['198.18.0.0', 15],
      ['198.51.100.0', 24],
      ['203.0.113.0', 24],
      ['224.0.0.0', 4],
      ['240.0.0.0', 4],
    ];
    return blockedRanges.some(([base, prefix]) => inCidr4(n, base, prefix));
  }
  if (kind === 6) {
    // Only global unicast is eligible. Exclude documentation and transition ranges.
    const normalized = new URL(`https://[${ip}]`).hostname.slice(1, -1);
    const [first, second] = normalized.split(':').map(word => parseInt(word, 16));
    return (first & 0xe000) !== 0x2000 || first === 0x2002 ||
      (first === 0x2001 && (second < 0x200 || second === 0xdb8)) || first === 0x3fff;
  }
  return true;
}

const BLOCKED_HOSTNAMES = new Set(['localhost', 'localhost.localdomain', 'ip6-localhost', 'ip6-loopback']);

/** Validate an external URL against protocol, credentials, literal IP, local hostnames, and DNS private-IP resolution. */
export function parseExternalUrl(rawUrl, {
  protocols = ['https:'],
} = {}) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl));
  } catch {
    throw new UnsafeUrlError('Malformed URL');
  }
  if (!protocols.includes(parsed.protocol)) {
    throw new UnsafeUrlError(`Refused URL protocol ${parsed.protocol}; allowed: ${protocols.join(', ')}`);
  }
  if (parsed.username || parsed.password || parsed.hash) {
    throw new UnsafeUrlError('Refused URL containing embedded credentials or a fragment');
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) {
    throw new UnsafeUrlError('Refused URL without hostname');
  }
  if (net.isIP(host) !== 0) {
    throw new UnsafeUrlError('Refused literal IP host');
  }
  if (BLOCKED_HOSTNAMES.has(host) || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.localhost')) {
    throw new UnsafeUrlError('Refused local or internal hostname');
  }
  if (!host.includes('.') || host.endsWith('.')) {
    throw new UnsafeUrlError('Expected a public fully qualified hostname without a trailing dot');
  }
  return parsed;
}

export async function resolveExternalUrl(rawUrl, {
  lookup = dns.lookup, timeoutMs = 15_000, ...options
} = {}) {
  const url = parseExternalUrl(rawUrl, options);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  let timer;
  let addresses;
  try {
    addresses = await Promise.race([
      lookup(host, { all: true }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('DNS lookup timed out')), timeoutMs);
      }),
    ]);
  } catch {
    throw new TransportReadError('Endpoint DNS resolution failed or timed out', 'DNS_FAILED');
  } finally {
    clearTimeout(timer);
  }
  if (!Array.isArray(addresses) || !addresses.length) {
    throw new TransportReadError('Endpoint DNS returned no address', 'DNS_FAILED');
  }
  if (addresses.some(({ address }) => !net.isIP(address) || isPrivateIp(address))) {
    throw new UnsafeUrlError('Endpoint resolves to a private or reserved address');
  }
  return {
    url,
    // Node reuses this exact validated DNS answer for the socket, including TLS and SNI.
    lookup: (_host, opts, callback) => {
      const eligible = addresses.filter(({ family }) => !opts.family || family === opts.family);
      if (!eligible.length) return callback(new Error('No eligible address family'));
      if (opts.all) return callback(null, eligible);
      return callback(null, eligible[0].address, eligible[0].family);
    },
  };
}

export async function validateExternalUrl(rawUrl, options) {
  return (await resolveExternalUrl(rawUrl, options)).url;
}

function getPinned({ url, lookup }, { headers, signal }) {
  return new Promise((resolve, reject) => {
    const request = https.get(url, { lookup, headers, signal, agent: false, rejectUnauthorized: true }, response => {
      const { statusCode: status, headers: rawHeaders } = response;
      if (status >= 300 && status < 400) {
        response.destroy();
        reject(new TransportReadError('HTTP redirects are disabled', 'REDIRECT'));
        return;
      }
      resolve({
        status,
        ok: status >= 200 && status < 300,
        headers: new Headers(rawHeaders),
        body: Readable.toWeb(response),
        tls: {
          protocol: response.socket.getProtocol(),
          authorized: response.socket.authorized,
        },
      });
    });
    request.once('error', reject);
  });
}

/** Read a response body up to maxBytes to prevent memory exhaustion from untrusted endpoints. */
async function readBoundedText(response, maxBytes) {
  const contentLength = response.headers?.get?.('content-length');
  if (contentLength && Number(contentLength) > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new TransportReadError(`Response exceeded ${maxBytes} byte limit`, 'RESPONSE_TOO_LARGE');
  }
  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new TransportReadError(`Response exceeded ${maxBytes} byte limit`, 'RESPONSE_TOO_LARGE');
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new TransportReadError(`Response exceeded ${maxBytes} byte limit`, 'RESPONSE_TOO_LARGE');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map(c => Buffer.from(c))).toString('utf8');
}

/** Perform a strict read-only GET request (no redirects, bounded size/timeout, SSRF checked) and parse JSON. */
export async function safeFetchJson(rawUrl, {
  timeoutMs = 15_000,
  maxBytes = 512 * 1024,
  fetcher,
  lookup = dns.lookup,
  accept = 'application/json',
} = {}) {
  const target = await resolveExternalUrl(rawUrl, { protocols: ['https:'], lookup, timeoutMs });
  const parsed = target.url;
  const started = Date.now();
  let response;
  try {
    const options = {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        Accept: accept,
        'User-Agent': 'flop-inspect',
      },
    };
    response = await (fetcher ? fetcher(parsed.href, options) : getPinned(target, options));
  } catch (error) {
    if (error instanceof TransportReadError) throw error;
    throw new TransportReadError(`GET ${parsed.origin} failed or timed out`, 'FETCH_FAILED');
  }
  const latencyMs = Date.now() - started;
  const rawText = await readBoundedText(response, maxBytes);
  let data = null;
  if (rawText.trim()) {
    try {
      data = JSON.parse(rawText);
    } catch {
      data = null;
    }
  }
  const headers = {};
  if (response.headers && typeof response.headers.forEach === 'function') {
    response.headers.forEach((value, key) => {
      headers[String(key).toLowerCase()] = sanitizeText(value, 200);
    });
  }
  return {
    url: parsed.href,
    status: response.status,
    ok: Boolean(response.ok),
    latencyMs,
    headers,
    data,
    tls: response.tls ?? null,
    rawText,
  };
}
