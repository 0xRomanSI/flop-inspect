// SSRF defense and bounded read-only HTTPS/WSS transport for untrusted network endpoints.

import dns from 'node:dns/promises';
import net from 'node:net';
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
    if (ip === '::' || ip === '::1') return true;
    // Dotted IPv4-mapped IPv6 e.g. ::ffff:127.0.0.1
    const dottedMapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
    if (dottedMapped) return isPrivateIp(dottedMapped[1]);
    // Hex-encoded IPv4-mapped IPv6 e.g. ::ffff:7f00:1
    const hexMapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip);
    if (hexMapped) {
      const hi = parseInt(hexMapped[1], 16);
      const lo = parseInt(hexMapped[2], 16);
      const v4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isPrivateIp(v4);
    }
    const firstWord = parseInt(ip.split(':')[0] || '0', 16);
    if ((firstWord & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((firstWord & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((firstWord & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    return false;
  }
  return true;
}

const BLOCKED_HOSTNAMES = new Set(['localhost', 'localhost.localdomain', 'ip6-localhost', 'ip6-loopback']);

/** Validate an external URL against protocol, credentials, literal IP, local hostnames, and DNS private-IP resolution. */
export async function validateExternalUrl(rawUrl, {
  protocols = ['https:'],
  allowPrivate = false,
  lookup = dns.lookup,
} = {}) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl));
  } catch {
    throw new UnsafeUrlError(`Malformed URL: ${sanitizeText(rawUrl, 120)}`);
  }
  if (!protocols.includes(parsed.protocol)) {
    throw new UnsafeUrlError(`Refused URL protocol ${parsed.protocol}; allowed: ${protocols.join(', ')}`);
  }
  if (parsed.username || parsed.password) {
    throw new UnsafeUrlError('Refused URL containing embedded credentials');
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) {
    throw new UnsafeUrlError('Refused URL without hostname');
  }
  if (!allowPrivate) {
    if (net.isIP(host) !== 0) {
      throw new UnsafeUrlError(`Refused literal IP host ${host}`);
    }
    if (BLOCKED_HOSTNAMES.has(host) || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.localhost')) {
      throw new UnsafeUrlError(`Refused local/internal hostname ${host}`);
    }
    if (!host.includes('.')) {
      throw new UnsafeUrlError(`Refused single-label hostname ${host}`);
    }
    let resolved;
    try {
      resolved = await lookup(host, { all: true });
    } catch (error) {
      throw new TransportReadError(`DNS lookup failed for ${host}: ${sanitizeText(error?.message, 120)}`, 'DNS_FAILED');
    }
    const list = Array.isArray(resolved) ? resolved : [resolved];
    if (!list.length) {
      throw new TransportReadError(`DNS lookup returned no addresses for ${host}`, 'DNS_FAILED');
    }
    for (const entry of list) {
      const addr = typeof entry === 'string' ? entry : entry?.address;
      if (!addr || isPrivateIp(addr)) {
        throw new UnsafeUrlError(`Refused host ${host} resolving to private or reserved IP`);
      }
    }
  }
  return parsed;
}

/** Read a response body up to maxBytes to prevent memory exhaustion from untrusted endpoints. */
async function readBoundedText(response, maxBytes) {
  const contentLength = response.headers?.get?.('content-length');
  if (contentLength && Number(contentLength) > maxBytes) {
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
  fetcher = fetch,
  lookup = dns.lookup,
  allowPrivate = false,
  accept = 'application/json',
} = {}) {
  const parsed = await validateExternalUrl(rawUrl, { protocols: ['https:'], allowPrivate, lookup });
  const started = Date.now();
  let response;
  try {
    response = await fetcher(parsed.href, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        Accept: accept,
        'User-Agent': 'flop-doctor/0.1.0',
      },
    });
  } catch (error) {
    throw new TransportReadError(
      `GET ${parsed.origin}${parsed.pathname} failed: ${sanitizeText(error?.message, 160)}`,
      'FETCH_FAILED'
    );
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
    rawText,
  };
}
