// Record and replay allowlisted JSON-RPC traffic so tests run the real decoders offline.
import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { isReadOnlyRpc } from '../../src/rpc.mjs';

const BLOB_THRESHOLD = 64 * 1024;
const keyOf = (method, params = []) => JSON.stringify([method, params]);

/**
 * Wrap a transport opener so every connection shares one memoized view of the chain. The first answer
 * to a request is kept and returned to every later identical request, which pins "latest" queries such
 * as chain_getFinalizedHead to a single snapshot across connections.
 */
export function createRecorder(openTransport) {
  const entries = new Map();
  const inflight = new Map();
  const open = async (url, options) => {
    const inner = await openTransport(url, options);
    return {
      send(method, params = []) {
        if (!isReadOnlyRpc(method, params)) return inner.send(method, params);
        const key = keyOf(method, params);
        if (entries.has(key)) return Promise.resolve(entries.get(key));
        if (!inflight.has(key)) {
          inflight.set(key, inner.send(method, params).then(result => {
            entries.set(key, result);
            return result;
          }).finally(() => inflight.delete(key)));
        }
        return inflight.get(key);
      },
      disconnect: () => inner.disconnect(),
    };
  };
  return { open, entries };
}

/** Memoize and record a provider's public HTTPS reads, keyed by URL. */
export function recordFetches(provider) {
  const http = new Map();
  const real = provider.fetchJson.bind(provider);
  provider.fetchJson = async (url, options) => {
    if (!http.has(url)) {
      http.set(url, real(url, options).then(({ status, ok, data, tls }) => ({ status, ok, data, tls: tls ?? null }),
        error => ({ error: error?.code ?? 'TRANSPORT_ERROR' })));
    }
    const value = await http.get(url);
    if (value.error) throw Object.assign(new Error('Recorded fetch failure'), { code: value.error });
    return structuredClone(value);
  };
  return http;
}

/** Serialize recorded entries; large values (metadata) are stored once by hash. */
export function encodeCapture(entries, meta, http = new Map()) {
  const blobs = {};
  const out = {};
  for (const [key, value] of [...entries].sort(([a], [b]) => a.localeCompare(b))) {
    if (typeof value === 'string' && value.length > BLOB_THRESHOLD) {
      const hash = createHash('sha256').update(value).digest('hex');
      blobs[hash] = value;
      out[key] = { $blob: hash };
    } else {
      out[key] = value;
    }
  }
  const fetches = {};
  return Promise.all([...http].map(async ([url, value]) => { fetches[url] = await value; }))
    .then(() => gzipSync(Buffer.from(JSON.stringify({ meta, entries: out, blobs, http: sortKeys(fetches) }) + '\n'), { level: 9 }));
}

const sortKeys = object => Object.fromEntries(Object.entries(object).sort(([a], [b]) => a.localeCompare(b)));

export function loadCapture(path) {
  const { meta, entries, blobs, http = {} } = JSON.parse(gunzipSync(readFileSync(path)).toString('utf8'));
  const map = new Map(Object.entries(entries).map(([key, value]) =>
    [key, value && typeof value === 'object' && typeof value.$blob === 'string' ? blobs[value.$blob] : value]));
  return { meta, entries: map, http: new Map(Object.entries(http)) };
}

/** Serve a provider's HTTPS reads from the capture; an unrecorded URL fails. */
export function replayFetches(provider, capture, misses = []) {
  provider.fetchJson = async url => {
    if (!capture.http.has(url)) {
      misses.push(url);
      throw Object.assign(new Error(`Unrecorded HTTPS request: ${url.slice(0, 200)}`), { code: 'REPLAY_MISS' });
    }
    const value = capture.http.get(url);
    if (value.error) throw Object.assign(new Error('Recorded fetch failure'), { code: value.error });
    return structuredClone(value);
  };
  return provider;
}

/** A transport opener that answers only recorded requests and fails loudly on anything else. */
export function createReplay(capture) {
  const misses = [];
  let connections = 0;
  const open = async () => {
    connections += 1;
    return {
      send(method, params = []) {
        if (!isReadOnlyRpc(method, params)) {
          return Promise.reject(Object.assign(new Error('RPC method refused by the read allowlist'), { code: 'RPC_METHOD_REFUSED' }));
        }
        const key = keyOf(method, params);
        if (!capture.entries.has(key)) {
          misses.push(key);
          return Promise.reject(Object.assign(new Error(`Unrecorded RPC request: ${key.slice(0, 200)}`), { code: 'REPLAY_MISS' }));
        }
        return Promise.resolve(structuredClone(capture.entries.get(key)));
      },
      disconnect: async () => {},
    };
  };
  return { open, misses, get connections() { return connections; } };
}
