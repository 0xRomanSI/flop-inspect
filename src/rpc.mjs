// One bounded WebSocket with a deliberately small, read-only RPC surface.
import WebSocket from 'ws';
import { resolveExternalUrl, TransportReadError } from './net.mjs';

const READ_METHODS = new Set([
  'rpc_methods', 'system_chain', 'system_properties',
  'chain_getBlockHash', 'chain_getFinalizedHead', 'chain_getHeader', 'chain_getBlock',
  'state_getRuntimeVersion', 'state_getMetadata', 'state_getStorage', 'state_getKeysPaged',
  'state_getStorageAt', 'state_queryStorageAt',
]);
const READ_CALLS = new Set([
  'Metadata_metadata_versions', 'Metadata_metadata_at_version',
  'TransactionPaymentCallApi_query_call_info',
]);

export function isReadOnlyRpc(method, params = []) {
  return READ_METHODS.has(method) || (method === 'state_call' && READ_CALLS.has(params[0]));
}

export async function openRpc(rpcUrl, options = {}) {
  // `webSocket` lets tests substitute the socket class. URL and DNS checks still run in full.
  const { timeoutMs = 20_000, webSocket: Socket = WebSocket } = options;
  const { url, lookup } = await resolveExternalUrl(rpcUrl, { ...options, protocols: ['wss:'] });
  const socket = new Socket(url, {
    lookup, handshakeTimeout: timeoutMs, maxPayload: 16 * 1024 * 1024,
    perMessageDeflate: false, followRedirects: false, rejectUnauthorized: true,
  });
  const pending = new Map();
  let id = 0;
  const unavailable = () => new TransportReadError('Public RPC connection failed or closed', 'RPC_UNAVAILABLE');
  // A refused WebSocket upgrade carries an HTTP status. 429 is the edge's rate limit, which a shared VPN or
  // NAT exit can reach without any local fault, so it is reported as such instead of as unreachable.
  let refusal = null;
  socket.on('unexpected-response', (request, response) => {
    const status = Number(response?.statusCode);
    const retry = Number.parseInt(String(response?.headers?.['retry-after'] ?? ''), 10);
    refusal = status === 429
      ? Object.assign(new TransportReadError('Public RPC refused the connection: HTTP 429 rate limit', 'RPC_RATE_LIMITED'),
        { httpStatus: 429, retryAfterSeconds: Number.isSafeInteger(retry) && retry >= 0 ? Math.min(retry, 86_400) : null })
      : Object.assign(new TransportReadError(
        `Public RPC refused the WebSocket upgrade${Number.isSafeInteger(status) ? ` with HTTP ${status}` : ''}`, 'RPC_UNAVAILABLE'),
      { httpStatus: Number.isSafeInteger(status) ? status : null });
    response?.resume?.();
    request?.destroy?.();
    socket.terminate();
  });
  socket.on('error', () => {});
  socket.on('close', () => {
    for (const job of pending.values()) job.finish(unavailable());
  });
  socket.on('message', bytes => {
    let response;
    try {
      response = JSON.parse(bytes.toString());
    } catch {
      socket.terminate();
      return;
    }
    const job = pending.get(response?.id);
    if (!job) return;
    if (response.jsonrpc !== '2.0' || !Object.hasOwn(response, 'result')) {
      const error = new TransportReadError('RPC refused the read or returned invalid data', 'RPC_READ_REJECTED');
      // Keep the node's own error code and a bounded, printable message so a caller can tell a
      // definitive answer (pruned state, unknown block) from other refusals. Never a cause by itself.
      if (response.error && typeof response.error === 'object') {
        error.rpcErrorCode = Number.isSafeInteger(response.error.code) ? response.error.code : null;
        error.rpcErrorMessage = typeof response.error.message === 'string'
          ? response.error.message.replace(/[^\x20-\x7e]/g, ' ').slice(0, 240) : null;
      }
      job.finish(error);
    } else {
      job.finish(null, response.result);
    }
  });
  await new Promise((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', () => reject(refusal ?? unavailable()));
    socket.once('close', () => reject(refusal ?? unavailable()));
  });

  const send = (method, params = []) => {
    if (!isReadOnlyRpc(method, params)) {
      return Promise.reject(new TransportReadError('RPC method refused by the read allowlist', 'RPC_METHOD_REFUSED'));
    }
    if (socket.readyState !== WebSocket.OPEN) return Promise.reject(unavailable());
    if (pending.size >= 256 || id >= 2_000) {
      return Promise.reject(new TransportReadError('Public RPC read budget exceeded', 'RPC_LIMIT'));
    }
    const requestId = ++id;
    return new Promise((resolve, reject) => {
      const finish = (error, result) => {
        if (!pending.delete(requestId)) return;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(result);
      };
      const timer = setTimeout(() => {
        finish(new TransportReadError('Public RPC read timed out', 'RPC_TIMEOUT'));
      }, timeoutMs);
      pending.set(requestId, { finish });
      socket.send(JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }), error => {
        if (error) finish(unavailable());
      });
    });
  };
  return { send, disconnect: async () => socket.terminate() };
}
