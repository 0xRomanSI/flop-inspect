// Exercises the bounded read-only WebSocket transport against an in-process fake socket.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { openRpc } from '../src/rpc.mjs';

// A public address is required: reserved ranges, TEST-NET included, are refused. No socket opens.
const lookup = async () => [{ address: '8.8.4.4', family: 4 }];

function fakeSocket({ respond = (msg, socket) => socket.reply({ jsonrpc: '2.0', id: msg.id, result: msg.method }),
  fail = false } = {}) {
  const sockets = [];
  class Socket extends EventEmitter {
    constructor(url, options) {
      super();
      this.url = url;
      this.options = options;
      this.readyState = 0;
      this.sent = [];
      sockets.push(this);
      setImmediate(() => {
        if (fail) { this.emit('error', new Error('refused')); return; }
        this.readyState = 1;
        this.emit('open');
      });
    }
    send(data, callback) {
      const msg = JSON.parse(data);
      this.sent.push(msg);
      callback?.();
      setImmediate(() => respond(msg, this));
    }
    reply(value) { this.emit('message', Buffer.from(typeof value === 'string' ? value : JSON.stringify(value))); }
    terminate() { this.readyState = 3; this.emit('close'); }
  }
  return { Socket, sockets };
}

test('openRpc sends allowlisted reads and pins the validated address for the socket', async () => {
  const { Socket, sockets } = fakeSocket();
  const rpc = await openRpc('wss://rpc.example/', { lookup, webSocket: Socket });
  assert.equal(await rpc.send('chain_getFinalizedHead'), 'chain_getFinalizedHead');
  assert.equal(await rpc.send('state_call', ['Metadata_metadata_versions', '0x']), 'state_call');
  const options = sockets[0].options;
  assert.equal(options.followRedirects, false);
  assert.equal(options.rejectUnauthorized, true);
  await new Promise((resolve, reject) => options.lookup('rpc.example', {}, (error, address) =>
    error ? reject(error) : resolve(assert.equal(address, '8.8.4.4'))));
  await rpc.disconnect();
});

test('openRpc refuses methods outside the read allowlist without sending them', async () => {
  const { Socket, sockets } = fakeSocket();
  const rpc = await openRpc('wss://rpc.example/', { lookup, webSocket: Socket });
  await assert.rejects(rpc.send('author_submitExtrinsic', ['0x00']), { code: 'RPC_METHOD_REFUSED' });
  await assert.rejects(rpc.send('state_call', ['AccountNonceApi_account_nonce', '0x']), { code: 'RPC_METHOD_REFUSED' });
  assert.equal(sockets[0].sent.length, 0);
});

test('openRpc maps JSON-RPC errors and malformed frames to transport errors', async () => {
  const { Socket } = fakeSocket({ respond: (msg, socket) => msg.method === 'system_chain'
    ? socket.reply({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'nope' } })
    : socket.reply('not json') });
  const rpc = await openRpc('wss://rpc.example/', { lookup, webSocket: Socket });
  await assert.rejects(rpc.send('system_chain'), { code: 'RPC_READ_REJECTED' });
  await assert.rejects(rpc.send('rpc_methods'), { code: 'RPC_UNAVAILABLE' });
  await assert.rejects(rpc.send('rpc_methods'), { code: 'RPC_UNAVAILABLE' });
});

test('openRpc times out unanswered reads', async () => {
  const { Socket } = fakeSocket({ respond: () => {} });
  const rpc = await openRpc('wss://rpc.example/', { lookup, webSocket: Socket, timeoutMs: 20 });
  await assert.rejects(rpc.send('system_chain'), { code: 'RPC_TIMEOUT' });
});

test('openRpc enforces the per-connection read budget', async () => {
  const { Socket } = fakeSocket();
  const rpc = await openRpc('wss://rpc.example/', { lookup, webSocket: Socket });
  for (let i = 0; i < 2_000; i += 1) await rpc.send('system_chain');
  await assert.rejects(rpc.send('system_chain'), { code: 'RPC_LIMIT' });
});

test('openRpc reports a failed connection and rejects non-WSS or private endpoints', async () => {
  const { Socket } = fakeSocket({ fail: true });
  await assert.rejects(openRpc('wss://rpc.example/', { lookup, webSocket: Socket }), { code: 'RPC_UNAVAILABLE' });
  await assert.rejects(openRpc('ws://rpc.example/', { lookup, webSocket: Socket }));
  await assert.rejects(openRpc('wss://rpc.example/', { lookup: async () => [{ address: '10.0.0.1', family: 4 }],
    webSocket: Socket }), { code: 'UNSAFE_URL' });
});

test('openRpc reports an HTTP 429 upgrade refusal as a rate limit, other statuses as unavailable', async () => {
  const refusing = (status, headers = {}) => class extends EventEmitter {
    constructor() {
      super();
      setImmediate(() => {
        const response = Object.assign(new EventEmitter(), { statusCode: status, headers, resume() {} });
        this.emit('unexpected-response', { destroy() {} }, response);
      });
    }
    terminate() { this.emit('close'); }
  };
  await assert.rejects(openRpc('wss://rpc.example/', { lookup, webSocket: refusing(429, { 'retry-after': '30' }) }),
    { code: 'RPC_RATE_LIMITED', httpStatus: 429, retryAfterSeconds: 30 });
  await assert.rejects(openRpc('wss://rpc.example/', { lookup, webSocket: refusing(429) }),
    { code: 'RPC_RATE_LIMITED', retryAfterSeconds: null });
  await assert.rejects(openRpc('wss://rpc.example/', { lookup, webSocket: refusing(503) }),
    { code: 'RPC_UNAVAILABLE', httpStatus: 503 });
});
