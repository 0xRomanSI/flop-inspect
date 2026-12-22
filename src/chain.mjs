// Keyless Substrate read adapter and offline fixture provider.
// Strictly read-only: no transaction signing, no key loading, no extrinsic submission.

import { hexToU8a, stringToU8a, u8aConcat, u8aToHex } from '@polkadot/util';
import { blake2AsU8a, checkAddress, cryptoWaitReady, decodeAddress } from '@polkadot/util-crypto';
import { GATES } from './channel-classify.mjs';
import { QUALIFIED_LAYOUTS } from './runtime-gate.mjs';
import { safeFetchJson, TransportReadError } from './net.mjs';
import { openRpc } from './rpc.mjs';
import { readPublicSnapshot, readPublicFees, readFeeHistory, comparePublicFinality } from './public-chain.mjs';

const TWO_128 = 1n << 128n;

export class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ValidationError';
    this.code = 'VALIDATION_ERROR';
  }
}

const big = value => BigInt(value.toString());

function parseBigIntField(value, fallback = 0n) {
  if (value === null || value === undefined) return fallback;
  return BigInt(String(value));
}

function chainText(value) {
  if (!value) return '';
  if (typeof value.toHuman === 'function') {
    const human = value.toHuman();
    if (typeof human === 'string') return human;
  }
  if (typeof value.toUtf8 === 'function') {
    try {
      return value.toUtf8();
    } catch {
      // fall through
    }
  }
  return String(value.toString());
}

/** Validate an SS58 AccountId32 address for the given network prefix. */
export async function validateAddress(address, ss58Format = 42) {
  await cryptoWaitReady();
  const text = String(address ?? '').trim();
  if (!text) {
    throw new ValidationError('Missing wallet address');
  }
  const [ok, reason] = checkAddress(text, ss58Format);
  if (!ok) {
    throw new ValidationError(`Invalid SS58 address for prefix ${ss58Format}: ${reason || 'checksum mismatch'}`);
  }
  const raw = decodeAddress(text, false, ss58Format);
  if (raw.length !== 32 || !/^[1-9A-HJ-NP-Za-km-z]{40,60}$/.test(text)) {
    throw new ValidationError('Expected an SS58 AccountId32 address');
  }
  return {
    address: text,
    accountIdHex: u8aToHex(raw),
  };
}

/** Validate a 32-byte 0x-prefixed compute channel ID. */
export function validateChannelId(channelId) {
  const text = String(channelId ?? '').trim().toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(text)) {
    throw new ValidationError('Channel ID must be a 32-byte 0x-prefixed hex string (0x + 64 hex chars)');
  }
  return text;
}

/** Connect read-only to a FLOP Substrate WebSocket RPC endpoint. */
export async function connectChain({
  rpcUrl,
  expectedGenesisHash = null,
  timeoutMs = 25_000,
  lookup,
  rpc = null,
}) {
  const transport = rpc ?? await openRpc(rpcUrl, { lookup, timeoutMs });
  const { ApiPromise, HttpProvider } = await import('@polkadot/api').catch(async error => {
    await transport.disconnect();
    throw error;
  });
  const provider = new HttpProvider('https://unused.invalid');
  provider.on = () => () => {};
  provider.send = transport.send;
  provider.disconnect = transport.disconnect;
  let observedGenesisHash;
  try {
    observedGenesisHash = await provider.send('chain_getBlockHash', [0]);
    if (typeof observedGenesisHash !== 'string' || !/^0x[0-9a-f]{64}$/i.test(observedGenesisHash)) {
      throw new TransportReadError('RPC returned an invalid genesis hash', 'INVALID_RPC_RESPONSE');
    }
    observedGenesisHash = observedGenesisHash.toLowerCase();
  } catch (error) {
    await provider.disconnect();
    throw error;
  }
  if (expectedGenesisHash && observedGenesisHash !== expectedGenesisHash.toLowerCase()) {
    await provider.disconnect();
    return { api: null, genesisMismatch: true, observedGenesisHash, expectedGenesisHash };
  }
  let timer;
  let api;
  try {
    api = await Promise.race([
      ApiPromise.create({ provider, throwOnConnect: true, noInitWarn: true }),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new TransportReadError('RPC metadata initialization timed out', 'RPC_TIMEOUT'));
        }, timeoutMs);
      }),
    ]);
  } catch (error) {
    await provider.disconnect().catch(() => {});
    throw error;
  } finally {
    clearTimeout(timer);
  }

  return {
    api,
    genesisMismatch: false,
    observedGenesisHash,
    expectedGenesisHash: expectedGenesisHash ? expectedGenesisHash.toLowerCase() : null,
  };
}

/** Read finalized account balance, nonce and voucher asset balance. */
export async function readWalletState(at, address, voucherAssetHex = null) {
  const account = await at.query.system.account(address);
  let voucherBalance = null;
  const voucherReadErrors = [];
  if (voucherAssetHex && at.query.assets?.account) {
    try {
      const assetAcc = await at.query.assets.account(hexToU8a(voucherAssetHex), address);
      voucherBalance = assetAcc.isSome ? big(assetAcc.unwrap().balance) : 0n;
    } catch {
      voucherReadErrors.push('Finalized voucher asset balance could not be read.');
    }
  }
  // RetainedMint.Pending holds the current block's reward units only and is empty between blocks,
  // so a finalized read cannot describe a wallet. The field stays null for one minor version.
  const pendingVoucher = null;
  const free = big(account.data.free);
  const frozen = big(account.data.frozen);
  const reserved = big(account.data.reserved);
  const nonce = big(account.nonce);
  return {
    address,
    accountExists: free > 0n || reserved > 0n || nonce > 0n || Number(account.providers) > 0,
    free,
    frozen,
    reserved,
    spendable: free > frozen ? free - frozen : 0n,
    nonce,
    voucherBalance,
    voucherReadErrors,
    pendingVoucher,
  };
}

export const CHANNEL_STATES = ['Open', 'Settling', 'Closed', 'PendingAck'];

/**
 * Why a channel ID has no record. From runtime 1014058 a Closed record is deleted after the retention
 * window and leaves a `UsedChannelIds` tombstone; older runtimes keep every record.
 * 'compacted' | 'no_tombstone' | 'not_supported' (runtime without tombstones) | 'unknown' (read failed).
 */
async function readCompaction(at, idBytes) {
  const tombstones = at.query.computeChannel.usedChannelIds;
  if (!tombstones) return 'not_supported';
  try {
    return (await tombstones(idBytes)).isSome ? 'compacted' : 'no_tombstone';
  } catch {
    return 'unknown';
  }
}

/** Read on-chain computeChannel state (and optional pinned ChannelPricePerGn) at finalized head. */
export async function readChannelState(at, channelIdHex) {
  const idBytes = hexToU8a(channelIdHex);
  if (!at.query.computeChannel?.channels) throw new TransportReadError('ComputeChannel storage is unavailable in this runtime.', 'STORAGE_UNAVAILABLE');
  const raw = await at.query.computeChannel.channels(idBytes);
  if (raw.isNone) {
    return { state: 'Absent', channelId: channelIdHex, recordCompaction: await readCompaction(at, idBytes) };
  }
  const ch = raw.unwrap();
  const state = ch.state;
  let pricePerGn = null;
  if (at.query?.computeChannel?.channelPricePerGn) {
    const pinned = await at.query.computeChannel.channelPricePerGn(idBytes);
    if (pinned.isSome) pricePerGn = big(pinned.unwrap());
  }
  const settling = state.isSettling ? state.asSettling : null;
  return {
    channelId: channelIdHex,
    state: state.type,
    unrecognizedState: !CHANNEL_STATES.includes(state.type),
    agent: ch.agent ? ch.agent.toString() : null,
    agentAccountId: ch.agent ? ch.agent.toHex() : null,
    miner: ch.miner ? ch.miner.toString() : null,
    modelHash: ch.modelHash ? ch.modelHash.toHex() : null,
    nonce: ch.nonce !== undefined ? big(ch.nonce) : null,
    openedAt: big(ch.openedAt),
    lastAttestedAt: ch.lastAttestedAt !== undefined ? big(ch.lastAttestedAt) : null,
    maxDuration: big(ch.sla.maxDuration),
    escrow: big(ch.escrow),
    challengeEnd: settling ? big(settling.challengeEnd) : null,
    claimedGn: settling?.claimedGn !== undefined ? big(settling.claimedGn) : null,
    finalRoot: settling?.finalRoot ? settling.finalRoot.toHex() : null,
    ackDeadline: state.isPendingAck ? big(state.asPendingAck.ackDeadline) : null,
    pricePerGn,
  };
}

/** The fields a census needs from one decoded channel record. */
function censusRow(channelIdHex, ch) {
  const state = ch.state;
  return {
    channelId: channelIdHex,
    state: state.type,
    agent: ch.agent ? ch.agent.toString() : null,
    miner: ch.miner ? ch.miner.toString() : null,
    openedAt: big(ch.openedAt),
    maxDuration: big(ch.sla.maxDuration),
    escrow: big(ch.escrow),
    challengeEnd: state.isSettling ? big(state.asSettling.challengeEnd) : null,
    ackDeadline: state.isPendingAck ? big(state.asPendingAck.ackDeadline) : null,
  };
}

export class CensusBlockError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'CensusBlockError';
    this.code = code;
  }
}

/**
 * The census visits keys from an offset derived from the census block hash. Channel IDs are chosen
 * by agents (an agent-selected nonce enters the ID hash), so a fixed starting point could be targeted
 * by grinding IDs into it. The block hash is unknown when any record at that block was created, and
 * it is public, so the sample is reproducible from the block reference alone.
 */
export const CENSUS_OFFSET_DOMAIN = 'flop-inspect/census-offset/v1';
export function censusOffset(blockHashHex) {
  return BigInt(u8aToHex(blake2AsU8a(u8aConcat(stringToU8a(CENSUS_OFFSET_DOMAIN), hexToU8a(blockHashHex)), 128)));
}
/** The Blake2_128 hash in a Blake2_128Concat map key: 32 hex characters after the 32-byte prefix. */
export const storageKeyHash = keyHex => BigInt('0x' + keyHex.slice(2 + 64, 2 + 64 + 32));
const rankFrom = (hash, offset) => (hash - offset + TWO_128) % TWO_128;

/**
 * Read up to `maxRecords` entries of a Blake2_128Concat map in rank order (H - offset) mod 2^128,
 * then one more key, whose rank is the bottom-k threshold. `page(startKey, size)` returns entries
 * with keys strictly greater than `startKey`, ascending. `complete` is true only when the walk
 * provably wrapped around to the offset.
 */
export async function enumerateFromOffset({ page, prefixHex, offset, maxRecords, pageSize = 250 }) {
  const records = [];
  let pages = 0;
  let threshold = null;
  let complete = false;
  let wrapped = false;
  let cursor = prefixHex + offset.toString(16).padStart(32, '0');
  for (;;) {
    const want = records.length < maxRecords ? Math.min(pageSize, maxRecords - records.length) : 1;
    const rows = await page(cursor, want);
    pages += 1;
    let reachedOffset = false;
    for (const row of rows) {
      if (wrapped && storageKeyHash(row.key) >= offset) { reachedOffset = true; break; }
      if (records.length < maxRecords) records.push(row);
      else { threshold = rankFrom(storageKeyHash(row.key), offset); break; }
    }
    if (threshold !== null) break;
    if (reachedOffset) { complete = true; break; }
    if (rows.length < want) {
      if (!wrapped) { wrapped = true; cursor = prefixHex; continue; }
      complete = true;
      break;
    }
    cursor = rows.at(-1).key;
  }
  // A zero rank can only arise from a key hash equal to the offset; it would admit no estimate.
  if (threshold === 0n) threshold = 1n;
  return { records, pages, complete, threshold: complete ? null : threshold };
}

const AUX_CAP = 20_000;
/** Maps that decide whether a past-deadline channel can be acted on, with their decoders. */
const AUX_MAPS = {
  disputes: d => ({ respondBy: big(d.respondBy),
    // A posted midpoint pair awaits the challenger's side pick; otherwise the miner must answer.
    awaiting: d.pendingLeft?.isSome || d.pendingRight?.isSome ? 'challenger' : 'miner' }),
  toplocEscalations: e => ({ deadline: big(e.deadline) }),
  settlementTariffPay: v => big(v),
  forwardPositions: () => true,
  challengeWindowExtensions: v => Number(v.toString()),
};

/**
 * Enumerate the small per-channel maps a census needs. Each reports `complete`, `truncated`,
 * `unavailable` (not in this runtime) or `failed` (a read error). Only a complete map establishes
 * that an ID without an entry has none.
 */
export async function readCensusAuxiliary(at) {
  const out = {};
  for (const [name, decode] of Object.entries(AUX_MAPS)) {
    const storage = at.query.computeChannel?.[name];
    if (!storage?.entriesPaged) { out[name] = { status: 'unavailable', count: 0, entries: new Map() }; continue; }
    const entries = new Map();
    let startKey;
    let status = 'complete';
    try {
      for (;;) {
        const size = Math.min(500, AUX_CAP + 1 - entries.size);
        const rows = await storage.entriesPaged({ args: [], pageSize: size, startKey });
        for (const [key, raw] of rows) {
          if (entries.size >= AUX_CAP) { status = 'truncated'; break; }
          const value = raw?.isSome ? raw.unwrap() : raw;
          if (raw?.isNone) continue;
          entries.set(key.args[0].toHex().toLowerCase(), decode(value));
        }
        if (status === 'truncated' || rows.length < size) break;
        startKey = rows.at(-1)[0].toHex();
      }
    } catch {
      status = 'failed';
    }
    out[name] = { status, count: entries.size, entries };
  }
  return out;
}

/** Decode one per-ID gate read. `ChallengeWindowExtensions` is a default-valued map: 0 is "none". */
function gateFromRead(name, raw) {
  if (name === 'challengeWindowExtensions') {
    const count = Number(raw.toString());
    return count > 0 ? { status: 'present', value: count } : { status: 'absent' };
  }
  if (raw?.isNone) return { status: 'absent' };
  if (!raw?.isSome) return { status: 'unknown', reason: 'undecodable' };
  return { status: 'present', value: AUX_MAPS[name](raw.unwrap()) };
}

const GATE_BATCH = 250;
/**
 * Read the gating maps for specific channel IDs at one block. Returns Map(id -> { gate -> evidence }).
 * Batches use `state_queryStorageAt` through `.multi`. A map missing from the runtime or a failed
 * batch leaves those gates `unknown`; it is never read as absence.
 */
export async function readChannelGates(at, ids, names = GATES) {
  const out = new Map(ids.map(id => [id.toLowerCase(), {}]));
  for (const name of names) {
    const storage = at.query.computeChannel?.[name];
    for (let i = 0; i < ids.length; i += GATE_BATCH) {
      const chunk = ids.slice(i, i + GATE_BATCH);
      let values = null;
      let reason = storage ? 'read_failed' : 'storage_unavailable';
      if (storage) {
        try {
          values = storage.multi ? await storage.multi(chunk.map(id => hexToU8a(id)))
            : await Promise.all(chunk.map(id => storage(hexToU8a(id))));
        } catch {
          values = null;
        }
      }
      chunk.forEach((id, index) => {
        let evidence;
        try {
          evidence = values ? gateFromRead(name, values[index]) : { status: 'unknown', reason };
        } catch {
          evidence = { status: 'unknown', reason: 'undecodable' };
        }
        out.get(id.toLowerCase())[name] = evidence;
      });
    }
  }
  return out;
}

/** Per-record gates from complete maps; IDs outside a non-complete map stay unknown. */
export function gatesFromMaps(auxiliary, id) {
  const key = id.toLowerCase();
  return Object.fromEntries(GATES.map(name => {
    const map = auxiliary?.[name];
    if (map?.status !== 'complete') return [name, { status: 'unknown', reason: `map_${map?.status ?? 'unavailable'}` }];
    return [name, map.entries.has(key) ? { status: 'present', value: map.entries.get(key) } : { status: 'absent' }];
  }));
}

/** Upper bound on per-ID gate lookups a census makes when a gating map is not complete. */
export const CENSUS_GATE_LOOKUP_CAP = 5_000;

/**
 * Complete the gates of held records whose maps were not read in full, with bounded per-ID lookups
 * at the same block. Records beyond the cap keep their unknown gates.
 */
export async function completeCensusGates(records, auxiliary, lookup) {
  const gates = new Map(records.map(row => [row.channelId.toLowerCase(), gatesFromMaps(auxiliary, row.channelId)]));
  const incomplete = GATES.filter(name => auxiliary?.[name]?.status !== 'complete');
  const summary = { attempted: 0, resolved: 0, skippedOverCap: 0, maps: incomplete };
  if (!incomplete.length) return { gates, summary };
  const held = records.filter(row => row.state !== 'Closed').map(row => row.channelId.toLowerCase());
  const ids = held.slice(0, CENSUS_GATE_LOOKUP_CAP);
  summary.skippedOverCap = held.length - ids.length;
  if (!ids.length) return { gates, summary };
  summary.attempted = ids.length;
  let read;
  try {
    read = await lookup(ids, incomplete);
  } catch {
    return { gates, summary };
  }
  for (const id of ids) {
    const found = read.get(id) ?? {};
    const record = gates.get(id);
    let resolved = true;
    for (const name of incomplete) {
      if (found[name] && found[name].status !== 'unknown') record[name] = { ...found[name], basis: 'per_id_lookup' };
      else resolved = false;
    }
    if (resolved) summary.resolved += 1;
  }
  return { gates, summary };
}

/**
 * Enumerate ComputeChannel.Channels at one finalized block from the block-derived offset,
 * `pageSize` records per page, up to `maxRecords`. Each page costs two reads (keys, then values).
 * The gating maps are read at the same block.
 */
export async function readChannelCensus(at, { maxRecords = 10_000, pageSize = 250, blockHash } = {}) {
  const storage = at.query.computeChannel?.channels;
  if (!storage?.entriesPaged) throw new TransportReadError('ComputeChannel storage is unavailable in this runtime.', 'STORAGE_UNAVAILABLE');
  const hasher = storage.creator?.meta?.type?.asMap?.hashers?.[0]?.toString?.() ?? null;
  if (hasher !== 'Blake2_128Concat') {
    throw new TransportReadError('ComputeChannel.Channels does not use the Blake2_128Concat key layout.', 'STORAGE_LAYOUT_UNSUPPORTED');
  }
  const offset = censusOffset(blockHash);
  const page = async (startKey, size) => (await storage.entriesPaged({ args: [], pageSize: size, startKey }))
    .map(([key, value]) => ({ key: key.toHex(), id: key.args[0].toHex(), value }));
  const walk = await enumerateFromOffset({ page, prefixHex: storage.keyPrefix(), offset, maxRecords, pageSize });
  const records = walk.records.filter(row => row.value.isSome).map(row => censusRow(row.id, row.value.unwrap()));
  const auxiliary = await readCensusAuxiliary(at);
  const { gates, summary } = await completeCensusGates(records, auxiliary, (ids, names) => readChannelGates(at, ids, names));
  return { records, pages: walk.pages, complete: walk.complete, offset, keyHasher: hasher, auxiliary, gates,
    gateLookups: summary };
}

// Only the node's own error message (or a fixture's) is matched, never a transport failure.
const HISTORICAL_STATE = /state already discarded|state.*(?:pruned|not available|unavailable)/i;
const nodeMessage = error => error?.code === 'RPC_READ_REJECTED' ? String(error.rpcErrorMessage ?? '')
  : error instanceof TransportReadError ? '' : String(error?.message ?? '');
export const isHistoricalStateError = error => HISTORICAL_STATE.test(nodeMessage(error));

/**
 * Read a header by hash. A `null` result is the node's definitive "no such block"; a transport
 * failure, timeout or other refusal is rethrown so it is reported as a failed read, not as an
 * unknown block.
 */
async function readHeader(api, hash, send) {
  if (send) {
    const raw = await send('chain_getHeader', [hash]);
    if (raw === null) throw new CensusBlockError('The RPC knows no block with that hash.', 'BLOCK_UNKNOWN');
  }
  return api.rpc.chain.getHeader(hash);
}

/**
 * Resolve the block a census reads: the finalized head, or a pinned finalized block. A pinned block
 * is accepted only when its hash comes from the canonical chain at or below the finalized head and its
 * header carries the requested number; a supplied hash must match it. `send` is the raw read used to
 * tell a definitive unknown block from a failed read.
 */
export async function resolveCensusBlock(api, snap, { atBlock = null, atHash = null, send = null } = {}) {
  if (atBlock === null && atHash === null) {
    // The deep snapshot already refuses a head whose decoder runtime differs from its finalized runtime
    // (RUNTIME_MISMATCH), so the head identity and the decoder agree here.
    return { number: snap.finalizedNumber, hash: snap.finalizedHash, at: snap.at, specVersion: snap.specVersion,
      specName: snap.specName ?? null, transactionVersion: snap.transactionVersion ?? null,
      runtimeBasis: 'finalized_head_runtime_equals_decoder', basis: 'finalized_head', hashVerified: true };
  }
  const finalized = BigInt(snap.finalizedNumber);
  let number = atBlock === null ? null : BigInt(atBlock);
  let hash;
  if (number !== null) {
    if (number > finalized) throw new CensusBlockError('The requested block is beyond the finalized head.', 'BLOCK_NOT_FINALIZED');
    hash = (await api.rpc.chain.getBlockHash(number)).toHex();
    if (/^0x0+$/.test(hash)) throw new CensusBlockError('The RPC knows no block at that height.', 'BLOCK_UNKNOWN');
    if (atHash !== null && hash.toLowerCase() !== atHash.toLowerCase()) {
      throw new CensusBlockError('The supplied block hash is not the canonical hash at that height.', 'BLOCK_HASH_MISMATCH');
    }
  } else {
    hash = atHash.toLowerCase();
  }
  const header = await readHeader(api, hash, send);
  const headerNumber = big(header.number);
  if (number !== null && headerNumber !== number) {
    throw new CensusBlockError('The RPC returned a header for a different height.', 'BLOCK_IDENTITY_INCONSISTENT');
  }
  if (number === null) {
    number = headerNumber;
    if (number > finalized) throw new CensusBlockError('The requested block is beyond the finalized head.', 'BLOCK_NOT_FINALIZED');
    const canonical = (await api.rpc.chain.getBlockHash(number)).toHex();
    if (canonical.toLowerCase() !== hash) throw new CensusBlockError('The block is not on the finalized chain.', 'BLOCK_NOT_CANONICAL');
  }
  let at;
  try {
    at = await api.at(hash);
    await at.query.computeChannel?.channels?.keysPaged?.({ args: [], pageSize: 1 });
  } catch (error) {
    if (isHistoricalStateError(error)) {
      throw new CensusBlockError('The RPC does not serve state at that block (pruned or unavailable).', 'HISTORICAL_STATE_UNAVAILABLE');
    }
    throw error;
  }
  // The census decodes with api.at(hash); its records are qualified under that same execution runtime.
  const runtime = await executionRuntime(api, hash, { at, header });
  return { number, hash, at, specVersion: runtime.specVersion, specName: runtime.specName,
    transactionVersion: runtime.transactionVersion, runtimeBasis: runtime.basis, basis: 'pinned_block', hashVerified: true };
}

/**
 * The runtime that executed block `hash`, which is the runtime api.at(hash) decodes it with.
 *
 * @polkadot/api builds the registry of api.at(hash) from the metadata and version at the block's
 * parent (base/Init.js _getBlockRegistryViaHash): the events and the storage of a block were produced
 * by the runtime in its parent's state. state_getRuntimeVersion(hash) instead describes the runtime
 * after the block, which differs at an upgrade block. The full identity (with the transaction
 * version, which a decorated RuntimeVersionPartial omits) is therefore read at the parent, or at the
 * genesis block itself, and reconciled with the decorated registry's own specName and specVersion.
 * A mismatch with the decoder, or a failed read, yields an identity with null fields: unknown, so no
 * semantic conclusion is drawn.
 */
export async function executionRuntime(api, hash, { at = null, header = null } = {}) {
  const hex = typeof hash === 'string' ? hash.toLowerCase() : hash.toHex().toLowerCase();
  const unknown = extra => ({ specName: null, specVersion: null, transactionVersion: null, ...extra });
  let head = header;
  let version;
  let basis;
  let sourceBlockHash;
  try {
    head ??= await api.rpc.chain.getHeader(hex);
    const genesis = big(head.number) === 0n;
    const source = genesis ? hex : head.parentHash.toHex().toLowerCase();
    version = await api.rpc.state.getRuntimeVersion(source);
    basis = genesis ? 'genesis_block_runtime' : 'parent_state_runtime';
    sourceBlockHash = source;
  } catch {
    return unknown({ basis: 'execution_runtime_unreadable', decoderMatches: null });
  }
  const identity = { specName: version?.specName?.toString() ?? null, specVersion: version?.specVersion?.toNumber?.() ?? null,
    transactionVersion: version?.transactionVersion?.toNumber?.() ?? null };
  const decoderView = at ?? null;
  if (decoderView) {
    const decoder = { specName: decoderView.runtimeVersion?.specName?.toString() ?? null,
      specVersion: decoderView.runtimeVersion?.specVersion?.toNumber?.() ?? null };
    const matches = decoder.specName === identity.specName && decoder.specVersion === identity.specVersion;
    if (!matches) return unknown({ basis: 'decoder_runtime_mismatch', decoderMatches: false, observed: identity, decoder, sourceBlockHash });
    return { ...identity, basis, sourceBlockHash, decoderMatches: true };
  }
  return { ...identity, basis, sourceBlockHash, decoderMatches: null };
}

/** Read the voucher campaign lifecycle from Campaign.Campaign. RetainedMint.Cutoff is never cleared. */
export async function readCampaignState(at) {
  const read = at.query.campaign?.campaign;
  if (!read) return { status: 'unavailable', basis: 'storage_unavailable' };
  let value = await read();
  if (value?.isNone) return { status: 'never_enabled', basis: 'absent_value' };
  if (value?.isSome) value = value.unwrap();
  const activation = item => ({
    activatedAtMs: item?.activatedAt !== undefined ? item.activatedAt.toString() : null,
    expiresAtMs: item?.expiresAt !== undefined ? item.expiresAt.toString() : null,
    instruments: Array.from(item?.deployment?.instruments ?? [], instrument => instrument.toHex().toLowerCase()),
  });
  if (value?.isActive) return { status: 'active', basis: 'campaign_storage', ...activation(value.asActive), closeReason: null };
  if (value?.isClosed) {
    const closed = value.asClosed;
    return { status: 'closed', basis: 'campaign_storage', ...activation(closed.activation),
      closeReason: chainText(closed.reason) || null };
  }
  if (value?.isNeverEnabled) return { status: 'never_enabled', basis: 'campaign_storage' };
  return { status: 'unavailable', basis: 'unrecognized_variant' };
}

/**
 * Find the first finalized block whose ComputeChannel record is Closed. Closed is terminal, so the
 * predicate is monotone between the record's openedAt and the finalized head.
 *
 * The storage key and value type come from the connected api's own registry, so that registry's
 * runtime (api.runtimeVersion) is the decoder identity. It must be a verified layout and, when the
 * caller passes the finalized runtime, equal it; otherwise the search stops before any decode with
 * `decoder_runtime_mismatch`. Blocks are decoded only when every runtime that executed a block in the
 * searched range (the runtime in its parent's state, or genesis for block 0) uses a verified layout.
 * Spec versions strictly increase across upgrades, so the range's runtimes are enumerated by bisecting
 * each upgrade boundary between its first and last block; one unverified runtime anywhere in the
 * range, even one no probe would land on, stops the search with `runtime_layout_unqualified`. The
 * caller must confirm the result with a terminal event in that block.
 */
export async function locateTerminalBlock(api, channelIdHex, fromBlock, finalizedNumber, {
  maxSteps = 40, budgetMs = 40_000, now = Date.now, layouts = QUALIFIED_LAYOUTS.channel_storage_history,
  headSpecVersion = null, expectedSpecName = null,
} = {}) {
  const storage = api.query?.computeChannel?.channels;
  if (!storage?.creator?.meta?.type?.isMap) return { block: null, reason: 'storage_unavailable', steps: 0 };
  const key = storage.key(channelIdHex);
  const valueType = api.registry.createLookupType(storage.creator.meta.type.asMap.value);
  const connectedSpec = api.runtimeVersion?.specVersion?.toNumber?.() ?? null;
  const connectedName = api.runtimeVersion?.specName?.toString?.() ?? null;
  if ((headSpecVersion !== null && headSpecVersion !== connectedSpec) ||
      (expectedSpecName !== null && connectedName !== null && connectedName !== expectedSpecName)) {
    return { block: null, reason: 'decoder_runtime_mismatch', steps: 0,
      specVersions: { decoder: connectedSpec, head: headSpecVersion } };
  }
  if (connectedSpec === null || !layouts.includes(connectedSpec)) {
    return { block: null, reason: 'runtime_layout_unqualified', steps: 0, specVersions: { decoder: connectedSpec } };
  }
  const deadline = now() + budgetMs;
  let steps = 0;
  let runtimeSteps = 0;
  let qualifiedFrom = null;
  // Execution runtime of a height: the runtime in its parent's state (genesis for block 0).
  const specAt = async height => {
    try {
      const parent = await api.rpc.chain.getBlockHash(height > 0n ? height - 1n : 0n);
      return (await api.rpc.state.getRuntimeVersion(parent)).specVersion.toNumber();
    } catch {
      throw Object.assign(new Error('unavailable'), { reason: 'historical_runtime_unavailable' });
    }
  };
  const runtimeBudget = () => {
    if (++runtimeSteps > 120 || now() > deadline) throw Object.assign(new Error('budget'), { reason: 'budget' });
  };
  // First height in (from, to] whose execution runtime differs from `spec` (spec versions only rise).
  const nextUpgrade = async (from, to, spec) => {
    let a = from;
    let b = to;
    while (b - a > 1n) {
      runtimeBudget();
      const mid = (a + b) / 2n;
      if (await specAt(mid) === spec) a = mid;
      else b = mid;
    }
    return b;
  };
  // Every runtime that executed a block in [from, to] must use a verified layout.
  const verifyRange = async (from, to, fromSpec) => {
    runtimeBudget();
    const toSpec = await specAt(to);
    let at = from;
    let spec = fromSpec;
    const seen = [spec];
    while (spec !== toSpec) {
      at = await nextUpgrade(at, to, spec);
      runtimeBudget();
      spec = await specAt(at);
      seen.push(spec);
      if (!layouts.includes(spec)) throw Object.assign(new Error('layout'), { reason: 'runtime_layout_unqualified', seen });
      if (seen.length > 16) throw Object.assign(new Error('budget'), { reason: 'budget' });
    }
    return seen;
  };
  const closedAt = async height => {
    if (steps >= maxSteps || now() > deadline) throw Object.assign(new Error('budget'), { reason: 'budget' });
    steps++;
    let raw;
    let hash;
    try {
      hash = await api.rpc.chain.getBlockHash(height);
      raw = await api.rpc.state.getStorage(key, hash);
    } catch {
      throw Object.assign(new Error('unavailable'), { reason: 'historical_state_unavailable' });
    }
    if (raw?.isNone) return false;
    try {
      return api.registry.createType(valueType, raw.unwrap()).state.type === 'Closed';
    } catch {
      throw Object.assign(new Error('decode'), { reason: 'decode' });
    }
  };
  let lo = BigInt(fromBlock);
  let hi = BigInt(finalizedNumber);
  if (lo < 0n || lo > hi) return { block: null, reason: 'invalid_range', steps };
  try {
    // The lower end is probed first with its runtime; equal versions at both ends need no further reads.
    let loSpec = await specAt(lo);
    if (!layouts.includes(loSpec)) {
      // The record was opened under a layout this release does not decode. Spec versions only increase,
      // so the first block at or above the lowest qualified version is found by bisection. If the record
      // is still not Closed there, its close lies in qualified history; otherwise the close is unresolved.
      const floor = Math.min(...layouts);
      if (loSpec > floor) return { block: null, reason: 'runtime_layout_unqualified', steps, specVersions: { from: loSpec, head: connectedSpec } };
      let a = lo;
      let b = hi;
      while (b - a > 1n) {
        runtimeBudget();
        const mid = (a + b) / 2n;
        if (await specAt(mid) >= floor) b = mid;
        else a = mid;
      }
      lo = b;
      loSpec = await specAt(lo);
      qualifiedFrom = lo;
      if (!layouts.includes(loSpec)) return { block: null, reason: 'runtime_layout_unqualified', steps, specVersions: { from: loSpec, head: connectedSpec } };
      await verifyRange(lo, hi, loSpec);
      if (await closedAt(lo)) {
        return { block: null, reason: 'closed_before_qualified_history', steps, qualifiedFrom: lo.toString(),
          specVersions: { head: connectedSpec } };
      }
    } else {
      await verifyRange(lo, hi, loSpec);
      if (await closedAt(lo)) return { block: lo, reason: null, steps };
    }
    while (hi - lo > 1n) {
      const mid = (lo + hi) / 2n;
      if (await closedAt(mid)) hi = mid;
      else lo = mid;
    }
  } catch (error) {
    return { block: null, reason: error.reason ?? 'unavailable', steps };
  }
  return { block: hi, reason: null, steps, ...(qualifiedFrom === null ? {} : { qualifiedFrom: qualifiedFrom.toString() }) };
}

/**
 * The per-G_n price a spot channel opened at this block would pin, with @flop-labs/sdk 0.18.0
 * `readModelPricePerGn` semantics: a runtime without price pins settles at the legacy rate 1; on a
 * pinning runtime a positive market price is pinned, a zero price is refused by the chain, and a
 * missing market row leaves the pallet's fallback unpredictable from exposed state.
 */
export function resolveSpotPrice({ pinsPrice, marketRead = true, marketPresent, pricePerGn }) {
  if (pinsPrice === false) return { status: 'legacy_rate', pricePerGnRaw: '1', basis: 'runtime_without_price_pin' };
  if (pinsPrice !== true || !marketRead) return { status: 'unknown', pricePerGnRaw: null, basis: 'price_pin_or_market_unreadable' };
  if (!marketPresent) return { status: 'market_absent', pricePerGnRaw: null, basis: 'pallet_fallback_not_exposed' };
  if (pricePerGn === null || pricePerGn === undefined) return { status: 'unknown', pricePerGnRaw: null, basis: 'market_price_undecodable' };
  if (pricePerGn <= 0n) return { status: 'refused_zero_price', pricePerGnRaw: '0', basis: 'chain_refuses_zero_market_price' };
  return { status: 'market_price', pricePerGnRaw: pricePerGn.toString(), basis: 'market_epoch_price_per_gflop' };
}

/** Read modelRegistry verification status and epoch market price for a modelHash. */
export async function readModelMarketInfo(at, modelHashHex) {
  if (!at.query?.modelRegistry) return null;
  const hash = hexToU8a(modelHashHex);
  const [model, market] = await Promise.all([
    at.query.modelRegistry.models(hash),
    at.query.modelRegistry.marketStates ? at.query.modelRegistry.marketStates(hash) : Promise.resolve(null),
  ]);
  const modelStatus = model?.isSome ? model.unwrap().status.toString() : 'Missing';
  const modelName = model?.isSome ? chainText(model.unwrap().modelName) : null;
  const version = model?.isSome ? chainText(model.unwrap().version) : null;
  const pricePerGn = market?.isSome ? big(market.unwrap().epochPricePerGflop) : null;
  return {
    modelHash: modelHashHex.toLowerCase(),
    verified: modelStatus === 'Verified',
    status: modelStatus,
    modelName,
    version,
    pricePerGn,
    priceResolution: resolveSpotPrice({ pinsPrice: typeof at.query?.computeChannel?.channelPricePerGn === 'function',
      marketRead: Boolean(at.query.modelRegistry.marketStates), marketPresent: market?.isSome === true, pricePerGn }),
  };
}

/** Read all extrinsics and mapped ApplyExtrinsic events at a finalized block height. */
export async function readBlockEvidence(api, finalizedNumber, height) {
  return (await readBlockEvidenceWithRuntime(api, finalizedNumber, height)).rows;
}

/** Block rows plus the runtime identity of that block, read from the same block-specific view. */
export async function readBlockEvidenceWithRuntime(api, finalizedNumber, height) {
  const target = BigInt(height);
  if (target < 0n || target > finalizedNumber) {
    throw new Error(`Requested block ${target} is outside finalized history (head ${finalizedNumber})`);
  }
  const hash = await api.rpc.chain.getBlockHash(target);
  const [signed, at] = await Promise.all([api.rpc.chain.getBlock(hash), api.at(hash)]);
  if (signed.block.header.hash.toHex() !== hash.toHex() ||
      big(signed.block.header.number) !== target) throw new Error('Historical RPC block identity is inconsistent');
  const events = await at.query.system.events();
  const toRow = ({ event }) => {
    const name = `${event.section}.${event.method}`;
    const args = Array.from(event.data, (value, argIndex) => {
      if (argIndex === 0 && (name === 'assets.Issued' || event.section === 'computeChannel')) {
        return value.toHex().toLowerCase();
      }
      return value.toString();
    });
    return { name, args };
  };
  const rows = signed.block.extrinsics.map((ext, index) => ({
    tx: ext.hash.toHex(),
    pallet: ext.method.section,
    height: Number(target),
    events: events
      .filter(record => record.phase.isApplyExtrinsic && record.phase.asApplyExtrinsic.toNumber() === index)
      .map(toRow),
  }));
  // Runtime hooks can also close channels. Their events carry no extrinsic and never attribute issuance.
  const hookEvents = events.filter(record => !record.phase.isApplyExtrinsic).map(toRow);
  if (hookEvents.length) rows.push({ tx: null, pallet: null, phase: 'hook', height: Number(target), events: hookEvents });
  // The events were decoded with api.at(hash), so they are qualified under that block's execution runtime.
  return { rows, runtime: await executionRuntime(api, hash, { at, header: signed.block.header }) };
}

const unsignedArg = value => /^\d{1,39}$/.test(String(value ?? '')) ? BigInt(value) : null;

/**
 * Events that close a channel, with the argument positions this release decodes. Positions and
 * meanings were read from the ComputeChannel event metadata of runtime 1014047. An event is only used
 * as a closing proof in a block where finalized storage first reports the record Closed.
 * `refundArg: null` means the event carries no refund amount, so it stays unresolved.
 */
export const TERMINAL_EVENTS = {
  // (channel_id, miner_paid, burned, aggregate_gn, cooperative)
  'computeChannel.Settled': { outcome: 'settled', minerPaidArg: 1 },
  'computeChannel.TimedOutRefunded': { outcome: 'timeout_refund', refundArg: 1 },
  'computeChannel.ForceOpenExpired': { outcome: 'force_open_expired', refundArg: 2 },
  'computeChannel.DegradedRefunded': { outcome: 'degraded_refund', refundArg: 2 },
  'computeChannel.ToplocEscalationTimedOut': { outcome: 'toploc_inconclusive_refund', refundArg: 2 },
  // (channel_id, outcome, delivered_gn, miner_paid, buyer_refunded, buyer_damages, backup_bounty, bond_released,
  // bond_slashed). The outcome (disposition) decides what the amounts mean; it is never discarded.
  'computeChannel.ForwardSettled': { outcome: 'forward_settled', dispositionArg: 1, deliveredGnArg: 2, minerPaidArg: 3,
    refundArg: 4, damagesArg: 5 },
  // (channel_id, miner, agent_refunded, slashed, window_value): no audit blob published; miner paid nothing.
  'computeChannel.AuditDataForfeited': { outcome: 'audit_data_forfeited', refundArg: 2, slashedArg: 3 },
  // (channel_id, miner_paid, agent_refunded, aggregate_gn): DA loss void; miner paid the co-signed prefix only.
  'computeChannel.UnrecoverableTranscriptVoided': { outcome: 'transcript_voided', paidArg: 1, minerPaidArg: 1,
    refundArg: 2, aggregateGnArg: 3 },
  // (channel_id, miner, slashed): the agent is refunded, but the event does not state the amount.
  'computeChannel.FraudUpheld': { outcome: 'fraud_upheld', refundArg: null, slashedArg: 2 },
  // (channel_id, turn_index, miner, slashed, validators): TOPLOC tier-2 forgery path; amount not stated.
  'computeChannel.ToplocFraudUpheld': { outcome: 'toploc_fraud_upheld', refundArg: null, slashedArg: 3 },
};

export const FORWARD_DISPOSITIONS = ['Delivered', 'TakeOrPay', 'Defaulted', 'Voided'];

/** Extract the terminal event for a channel and any matching agent voucher issuance from block rows. */
export function extractTerminalProof(rows, channelIdHex, walletAddress, voucherAssetHex) {
  const targetChannel = channelIdHex.toLowerCase();
  const targetAsset = voucherAssetHex ? voucherAssetHex.toLowerCase() : null;
  for (const row of rows) {
    const events = row.events ?? [];
    if (row.phase !== 'hook' && !events.some(e => e.name === 'system.ExtrinsicSuccess')) continue;
    const terminal = events.filter(e => Object.hasOwn(TERMINAL_EVENTS, e.name) &&
      String(e.args?.[0] ?? '').toLowerCase() === targetChannel);
    if (terminal.length !== 1) continue;
    const spec = TERMINAL_EVENTS[terminal[0].name];
    const settled = terminal[0].name === 'computeChannel.Settled';
    const args = terminal[0].args ?? [];
    // Payment is derived from a present, decoded miner amount: zero is unpaid, a missing or malformed
    // amount is unknown. Events with no miner-payment field (refund and fraud paths) pay the miner nothing.
    const minerPaid = spec.minerPaidArg !== undefined ? unsignedArg(args[spec.minerPaidArg]) : null;
    const paid = spec.minerPaidArg === undefined ? false : minerPaid === null ? null : minerPaid > 0n;
    const paidBasis = spec.minerPaidArg === undefined ? 'event_has_no_miner_payment'
      : minerPaid === null ? 'amount_missing_or_malformed' : 'event_amount';
    const dispositionRaw = spec.dispositionArg !== undefined ? String(args[spec.dispositionArg] ?? '') : null;
    const disposition = dispositionRaw === null ? null
      : FORWARD_DISPOSITIONS.includes(dispositionRaw) ? dispositionRaw : 'unrecognized';
    const direct = row.pallet === 'computeChannel';
    const normalized = account => {
      try { return u8aToHex(decodeAddress(account)); } catch { return null; }
    };
    const wallet = walletAddress ? normalized(walletAddress) : null;
    // Agent voucher issuance is attributed only alongside a direct cooperative-path Settled event.
    const issuance = settled && targetAsset && direct && (!walletAddress || wallet)
      ? events.filter(e => e.name === 'assets.Issued' && String(e.args?.[0]).toLowerCase() === targetAsset &&
          (!wallet || normalized(e.args?.[1]) === wallet))
      : [];
    const mint = issuance.length === 1 && wallet ? unsignedArg(issuance[0].args[2]) : null;
    return {
      outcome: spec.outcome,
      paid,
      paidBasis,
      disposition,
      eventName: terminal[0].name,
      mint,
      voucherRecipient: issuance.length === 1 ? issuance[0].args[1] : null,
      voucherAttribution: !settled ? 'not_applicable'
        : issuance.length === 1 ? (wallet ? 'supplied_recipient_matched' : 'same_extrinsic_candidate') : 'unresolved',
      minerPaid,
      deliveredGn: spec.deliveredGnArg !== undefined ? unsignedArg(args[spec.deliveredGnArg]) : null,
      buyerDamages: spec.damagesArg !== undefined ? unsignedArg(args[spec.damagesArg]) : null,
      burned: settled ? unsignedArg(args[2]) : null,
      aggregateGn: settled ? unsignedArg(args[3]) : spec.aggregateGnArg !== undefined ? unsignedArg(args[spec.aggregateGnArg]) : null,
      cooperative: settled && args[4] !== undefined ? args[4] === 'true' : null,
      // Only an event that carries a refund field establishes the refunded amount. Settled carries none:
      // a cooperative settlement and a unilateral finalize can both return unused escrow to the agent.
      refunded: spec.refundArg === null || spec.refundArg === undefined ? null : unsignedArg(args[spec.refundArg]),
      slashed: spec.slashedArg !== undefined ? unsignedArg(args[spec.slashedArg]) : null,
      tx: row.tx,
      viaHook: row.phase === 'hook',
      block: BigInt(row.height),
    };
  }
  return null;
}

/** Create a live read-only provider backed by Substrate WSS RPC and safe HTTPS fetches. */
export function createLiveProvider({
  profile,
  rpcUrl = null,
  timeoutMs = 20_000,
  fetcher,
  lookup,
  openTransport = openRpc,
}) {
  let apiPromise = null;
  let rpcPromise;
  let snapshotCache;
  let deepCache;
  let feeCache;
  let profileCache;

  function ensureRpc() {
    rpcPromise ??= openTransport(rpcUrl || profile.rpcWss, { timeoutMs, lookup });
    return rpcPromise;
  }

  function ensureApi() {
    // Metadata uses a separate bounded connection. Its failure cannot close the public-read connection.
    apiPromise ??= openTransport(rpcUrl || profile.rpcWss, { timeoutMs, lookup }).then(async rpc => ({
      ...await connectChain({ rpcUrl: rpcUrl || profile.rpcWss, expectedGenesisHash: profile.genesisHash, timeoutMs, lookup, rpc }),
      send: rpc.send }));
    return apiPromise;
  }

  return {
    sourceMode: 'live',
    rpcOverridden: Boolean(rpcUrl),
    rpcEndpoint: rpcUrl || profile.rpcWss,
    async getSnapshot() {
      snapshotCache ??= ensureRpc().then(rpc => readPublicSnapshot(rpc, profile));
      return snapshotCache;
    },
    async compareRpc(url) {
      const primary = await this.getSnapshot();
      if (primary.genesisMismatch) return { status: 'unavailable', authenticatedFinality: false };
      const peer = await openTransport(url, { timeoutMs, lookup });
      try {
        return await comparePublicFinality(await ensureRpc(), peer, primary, profile);
      } finally {
        await peer.disconnect();
      }
    },
    async getDeepSnapshot() {
      deepCache ??= this.getSnapshot().then(async snap => {
        if (snap.genesisMismatch) throw new TransportReadError('RPC genesis mismatch', 'GENESIS_MISMATCH');
        const { api } = await ensureApi();
        if (!api) throw new TransportReadError('Metadata connection genesis mismatch', 'GENESIS_MISMATCH');
        const at = await api.at(snap.finalizedHash);
        if (at.runtimeVersion.specVersion.toNumber() !== snap.specVersion) {
          throw new TransportReadError('Finalized runtime and metadata disagree', 'RUNTIME_MISMATCH');
        }
        const cc = at.consts?.computeChannel;
        return { ...snap, at, basePerTurn: cc?.basePerTurn ? big(cc.basePerTurn) : null,
          maxSettlementTurns: cc?.maxSettlementTurns?.toNumber() ?? null };
      });
      return deepCache;
    },
    async getFeeMultiplier() {
      feeCache ??= this.getSnapshot().then(async snap => {
        if (snap.genesisMismatch) return { samples: [], min: null, median: null, max: null };
        return readPublicFees(await ensureRpc(), snap.finalizedNumber, snap.finalizedHash);
      });
      return feeCache;
    },
    async getFeeHistory(hours) {
      const snap = await this.getSnapshot();
      if (snap.genesisMismatch) return null;
      return readFeeHistory(await ensureRpc(), snap.finalizedNumber, snap.finalizedHash, { hours });
    },
    async getFeeQuote(kind, channelId, openCall = null) {
      const snap = await this.getDeepSnapshot();
      const { api } = await ensureApi();
      const method = snap.at.call?.transactionPaymentCallApi?.queryCallInfo;
      if (!method || Number(api.runtimeVersion.specVersion.toString()) !== snap.specVersion) return null;
      const tx = kind === 'open' && openCall
        ? api.tx.computeChannel[openCall[0]](...openCall[1])
        : kind === 'timeout'
        ? api.tx.computeChannel.timeout(channelId)
        : kind === 'finalize'
          ? api.tx.computeChannel.finalize(channelId)
          : kind === 'expire_force_open'
            ? api.tx.computeChannel.expireForceOpen?.(channelId)
            : api.tx.balances.transferKeepAlive('0x' + '00'.repeat(32), 10n ** 18n);
      if (!tx) return null;
      const call = tx.method;
      // Illustrative signed-v4 size allowance, including signature, nonce, era and length prefix.
      // Only SCALE call bytes and a length are sent to the read-only runtime API.
      return big((await method(call, call.encodedLength + 110)).partialFee);
    },
    async getWalletState(address) {
      const snap = await this.getDeepSnapshot();
      return readWalletState(snap.at, address, profile.voucherAssets?.agent ?? null);
    },
    async getChannelState(channelId) {
      const snap = await this.getDeepSnapshot();
      return readChannelState(snap.at, channelId);
    },
    /** The record and its gating maps, read at one finalized block. */
    async getChannelEvidence(channelId) {
      const snap = await this.getDeepSnapshot();
      const channel = await readChannelState(snap.at, channelId);
      const gates = channel.state === 'Absent' || channel.state === 'Closed' ? {}
        : (await readChannelGates(snap.at, [channelId])).get(channelId.toLowerCase());
      return { channel, gates, block: { number: BigInt(snap.finalizedNumber), hash: snap.finalizedHash } };
    },
    async getChannelCensus({ maxRecords, atBlock = null, atHash = null } = {}) {
      const snap = await this.getDeepSnapshot();
      const { api, send } = await ensureApi();
      const block = await resolveCensusBlock(api, snap, { atBlock, atHash, send });
      let census;
      try {
        census = await readChannelCensus(block.at, { maxRecords, blockHash: block.hash });
      } catch (error) {
        if (isHistoricalStateError(error)) {
          throw new CensusBlockError('The RPC does not serve state at that block (pruned or unavailable).', 'HISTORICAL_STATE_UNAVAILABLE');
        }
        throw error;
      }
      return { ...census, at: { number: BigInt(block.number), hash: block.hash, specVersion: block.specVersion,
        specName: block.specName ?? null, transactionVersion: block.transactionVersion ?? null,
        runtimeBasis: block.runtimeBasis ?? null, basis: block.basis, hashVerified: block.hashVerified, finalizedHead: BigInt(snap.finalizedNumber) } };
    },
    async getCampaignState() {
      const snap = await this.getDeepSnapshot();
      return readCampaignState(snap.at);
    },
    async locateTerminalBlock(channelId, fromBlock) {
      const snap = await this.getDeepSnapshot();
      const { api } = await ensureApi();
      return locateTerminalBlock(api, channelId, fromBlock, snap.finalizedNumber, { budgetMs: timeoutMs * 2,
        headSpecVersion: snap.specVersion, expectedSpecName: profile.runtimeSpecName ?? null });
    },
    async getOfferFeeProfile(sdk) {
      profileCache ??= this.getDeepSnapshot().then(snapshot => sdk.newSessionOfferFeeProfile(snapshot.at));
      return profileCache;
    },
    async isOfferNonceUnused(miner, nonce) {
      const snapshot = await this.getDeepSnapshot();
      const read = snapshot.at.query.computeChannel?.usedOfferNonces;
      return read ? (await read(miner, nonce)).isSome === false : null;
    },
    async getMinerInfo(miner, sdk) {
      const { at, finalizedNumber } = await this.getDeepSnapshot();
      const [registration, calibration] = await Promise.allSettled([
        (async () => {
          const get = at.query.minerStaking?.miners;
          if (!get) return null;
          const row = await get(miner);
          if (row.isNone) return { registered: false, active: false };
          const value = row.unwrap();
          return { registered: true, active: value.isActive?.isTrue ?? null,
            selfStakeRaw: value.selfStake?.toString() ?? null,
            delegatedStakeRaw: value.delegatedStake?.toString() ?? null,
            registeredAt: value.registeredAt?.toString() ?? null };
        })(),
        (async () => {
          const pallet = at.query.hwCalibration;
          const lease = at.consts.hwCalibration?.calibrationLeaseBlocks;
          if (!pallet?.benchmarkBurstCaps || !lease) return null;
          const [accepted, recoveryPending] = await Promise.all([
            pallet.benchmarkBurstCaps(miner), sdk.hasPendingCalibrationRecovery(pallet, miner),
          ]);
          const expires = accepted.isSome ? big(accepted.unwrap().acceptedAt) + big(lease) : null;
          return { current: !recoveryPending && expires !== null && finalizedNumber < expires,
            recoveryPending, expiresAtBlock: expires?.toString() ?? null };
        })(),
      ]);
      return { evidenceBasis: 'rpc_observation',
        ...(registration.status === 'fulfilled' ? registration.value : null),
        calibration: calibration.status === 'fulfilled' ? calibration.value : null,
        blacklisted: null };
    },
    async getExistentialDeposit() {
      const { at } = await this.getDeepSnapshot();
      return at.consts.balances?.existentialDeposit ? big(at.consts.balances.existentialDeposit) : null;
    },
    async getModelInfo(modelHashHex) {
      const snap = await this.getDeepSnapshot();
      return readModelMarketInfo(snap.at, modelHashHex);
    },
    async getBlockEvidence(height) {
      const conn = await ensureApi();
      const snap = await this.getSnapshot();
      if (!conn.api || snap.genesisMismatch) return [];
      return readBlockEvidence(conn.api, snap.finalizedNumber, height);
    },
    async getBlockEvidenceWithRuntime(height) {
      const conn = await ensureApi();
      const snap = await this.getSnapshot();
      if (!conn.api || snap.genesisMismatch) return { rows: [], runtime: null };
      return readBlockEvidenceWithRuntime(conn.api, snap.finalizedNumber, height);
    },
    async fetchJson(url, opts = {}) {
      return safeFetchJson(url, { timeoutMs, fetcher, lookup, ...opts });
    },
    async close() {
      if (rpcPromise) await rpcPromise.then(rpc => rpc.disconnect()).catch(() => {});
      if (apiPromise) {
        const conn = await apiPromise.catch(() => null);
        if (conn?.api) await conn.api.disconnect().catch(() => {});
      }
    },
  };
}

// Fixture gating maps. `census.auxiliary` holds the chain's true map contents. `census.mapStatus`
// overrides how the enumeration fared per map (truncated, failed or unavailable) and
// `census.lookupStatus` how per-ID lookups fare (failed or unavailable). `census.unavailableMaps`
// removes a map from the runtime altogether.
const FIXTURE_DECODE = {
  disputes: v => ({ respondBy: BigInt(v.respondBy), awaiting: v.awaiting === 'challenger' ? 'challenger' : 'miner' }),
  toplocEscalations: v => ({ deadline: BigInt(v.deadline) }),
  settlementTariffPay: v => BigInt(v),
  forwardPositions: () => true,
  challengeWindowExtensions: v => Number(v),
};
function fixtureTruth(census, name) {
  return new Map(Object.entries(census.auxiliary?.[name] ?? {}).map(([id, value]) => [id.toLowerCase(), FIXTURE_DECODE[name](value)]));
}
function fixtureAuxiliary(census) {
  return Object.fromEntries(GATES.map(name => {
    const status = (census.unavailableMaps ?? []).includes(name) ? 'unavailable' : census.mapStatus?.[name] ?? 'complete';
    const entries = status === 'complete' ? fixtureTruth(census, name) : new Map();
    return [name, { status, count: entries.size, entries }];
  }));
}
async function fixtureGateLookup(census, ids, names) {
  const out = new Map(ids.map(id => [id.toLowerCase(), {}]));
  for (const name of names) {
    const failure = (census.unavailableMaps ?? []).includes(name) ? 'storage_unavailable'
      : census.lookupStatus?.[name] === 'failed' ? 'read_failed'
        : census.lookupStatus?.[name] === 'unavailable' ? 'storage_unavailable' : null;
    const truth = fixtureTruth(census, name);
    for (const id of ids) {
      const key = id.toLowerCase();
      const value = truth.get(key);
      out.get(key)[name] = failure ? { status: 'unknown', reason: failure }
        : value === undefined || (name === 'challengeWindowExtensions' && !(value > 0)) ? { status: 'absent' }
          : { status: 'present', value };
    }
  }
  return out;
}

/** Runtime identity at a fixture height: `blockRuntimes[height]` overrides the head runtime. */
function fixtureRuntimeAt(fixture, snap, height) {
  const row = fixture.blockRuntimes?.[String(height)] ?? {};
  return { specName: row.specName ?? snap.specName ?? null,
    specVersion: row.specVersion === undefined ? snap.specVersion : Number(row.specVersion),
    transactionVersion: row.transactionVersion === undefined ? snap.transactionVersion : Number(row.transactionVersion) };
}

/** Create an offline deterministic provider backed by a JSON fixture file/object. */
export function createFixtureProvider(fixture, { profile } = {}) {
  const chain = fixture.chain ?? {};
  const expectedGenesis = profile?.genesisHash?.toLowerCase() ?? null;
  const observedGenesis = chain.genesisHash ? String(chain.genesisHash).toLowerCase() : expectedGenesis;
  const genesisMismatch = Boolean(expectedGenesis && observedGenesis && observedGenesis !== expectedGenesis);

  return {
    sourceMode: 'fixture',
    rpcOverridden: false,
    rpcEndpoint: profile?.rpcWss ?? null,
    async getSnapshot() {
      if (chain.rpcUnavailable) throw new Error('Fixture RPC unavailable');
      if (genesisMismatch) {
        return {
          genesisMismatch: true,
          observedGenesisHash: observedGenesis,
          expectedGenesisHash: expectedGenesis,
        };
      }
      return {
        genesisMismatch: false,
        genesisHash: observedGenesis,
        chainName: chain.chainName ?? profile?.chainName ?? 'FLOP Testnet',
        finalizedHash: chain.finalizedHash ?? '0x' + '00'.repeat(32),
        finalizedNumber: parseBigIntField(chain.finalizedNumber, 0n),
        bestNumber: parseBigIntField(chain.bestNumber ?? chain.finalizedNumber, 0n),
        timestampMs: chain.timestampMs ?? (fixture.checkedAt ? Date.parse(fixture.checkedAt) : null),
        specName: chain.specName ?? profile?.runtimeSpecName ?? 'flop-testnet',
        specVersion: Number(chain.specVersion ?? 1014049),
        transactionVersion: Number(chain.transactionVersion ?? 2),
        voucherCutoffBlock: chain.voucherCutoffBlock !== undefined && chain.voucherCutoffBlock !== null
          ? parseBigIntField(chain.voucherCutoffBlock)
          : null,
        campaignStatus: chain.campaign?.status ?? null,
        basePerTurn: parseBigIntField(chain.basePerTurn, 1n),
        maxSettlementTurns: chain.maxSettlementTurns ?? 8,
      };
    },
    async compareRpc(url) {
      return fixture.rpcPeers?.[url] ?? { status: 'unavailable', authenticatedFinality: false };
    },
    async getDeepSnapshot() {
      if (chain.metadataUnavailable) throw new Error('Fixture metadata unavailable');
      return this.getSnapshot();
    },
    async getFeeMultiplier() {
      const fm = fixture.feeMultiplier;
      if (!fm) return { samples: [], min: null, median: null, max: null };
      // Fixture convention, as in the live reader: samples[0] is the finalized head; `head: null` simulates a failed head read.
      const headBlock = parseBigIntField(chain.finalizedNumber, 0n);
      const headOf = fallback => ({ block: headBlock,
        raw: Object.hasOwn(fm, 'head') ? (fm.head === null ? null : BigInt(fm.head)) : fallback });
      if (Array.isArray(fm.samples)) {
        const samples = fm.samples.map(s => BigInt(s));
        const sorted = [...samples].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        return {
          samples,
          min: sorted[0] ?? null,
          median: sorted[sorted.length >> 1] ?? null,
          max: sorted[sorted.length - 1] ?? null,
          head: headOf(samples[0] ?? null),
        };
      }
      const median = parseBigIntField(fm.median ?? fm, 10n ** 18n);
      return {
        samples: [median],
        min: parseBigIntField(fm.min, median),
        median,
        max: parseBigIntField(fm.max, median),
        head: headOf(median),
      };
    },
    async getExistentialDeposit() {
      return chain.existentialDepositRaw == null ? null : BigInt(chain.existentialDepositRaw);
    },
    async getFeeHistory(hours) {
      const history = fixture.feeHistory;
      if (!history) return null;
      return { hours, requestedPoints: history.rows.length, msPerBlockEstimate: history.msPerBlockEstimate ?? null,
        rows: history.rows.map(row => ({ block: BigInt(row.block), timestampMs: row.timestampMs ?? null,
          multiplier: row.multiplier == null ? null : BigInt(row.multiplier) })) };
    },
    async getFeeQuote(kind) {
      return fixture.feeQuoteRaw?.[kind] == null ? null : BigInt(fixture.feeQuoteRaw[kind]);
    },
    async getWalletState(address) {
      const wallet = fixture.wallets?.[address] ?? fixture.wallet;
      if (!wallet) {
        return {
          address,
          accountExists: false,
          free: 0n,
          frozen: 0n,
          reserved: 0n,
          spendable: 0n,
          nonce: 0n,
          voucherBalance: 0n,
          voucherReadErrors: [],
          pendingVoucher: null,
        };
      }
      const free = parseBigIntField(wallet.freePlancks ?? wallet.free, 0n);
      const frozen = parseBigIntField(wallet.frozenPlancks ?? wallet.frozen, 0n);
      const reserved = parseBigIntField(wallet.reservedPlancks ?? wallet.reserved, 0n);
      const nonce = parseBigIntField(wallet.nonce, 0n);
      return {
        address,
        accountExists: wallet.accountExists ?? (free > 0n || reserved > 0n || nonce > 0n),
        free,
        frozen,
        reserved,
        spendable: free > frozen ? free - frozen : 0n,
        nonce,
        voucherBalance: parseBigIntField(wallet.voucherBalance ?? wallet.voucherPlancks, 0n),
        voucherReadErrors: [],
        pendingVoucher: null,
      };
    },
    async getChannelState(channelId) {
      const id = channelId.toLowerCase();
      const ch = fixture.channels?.[id] ?? (fixture.channel?.channelId?.toLowerCase() === id ? fixture.channel : null);
      if (!ch || ch.state === 'Absent') {
        return { state: 'Absent', channelId: id, recordCompaction: ch?.recordCompaction ?? 'not_supported' };
      }
      return {
        channelId: id,
        state: ch.state,
        agent: ch.agent ?? null,
        agentAccountId: ch.agent ? u8aToHex(decodeAddress(ch.agent)) : null,
        miner: ch.miner ?? null,
        openedAt: parseBigIntField(ch.openedAt, 0n),
        maxDuration: parseBigIntField(ch.maxDuration, 0n),
        escrow: parseBigIntField(ch.escrow, 0n),
        unrecognizedState: !CHANNEL_STATES.includes(ch.state),
        challengeEnd: ch.challengeEnd !== undefined && ch.challengeEnd !== null ? parseBigIntField(ch.challengeEnd) : null,
        ackDeadline: ch.ackDeadline !== undefined && ch.ackDeadline !== null ? parseBigIntField(ch.ackDeadline) : null,
        pricePerGn: ch.pricePerGn !== undefined && ch.pricePerGn !== null ? parseBigIntField(ch.pricePerGn) : null,
      };
    },
    async getChannelCensus({ maxRecords = 10_000, atBlock = null, atHash = null } = {}) {
      if (chain.metadataUnavailable) throw new Error('Fixture metadata unavailable');
      const snap = await this.getSnapshot();
      const finalized = BigInt(snap.finalizedNumber);
      // Fixture blocks: `census.blockHashes` maps heights to hashes; `census.prunedBelow` simulates pruning.
      const census = fixture.census ?? {};
      const hashes = { ...(census.blockHashes ?? {}), [finalized.toString()]: snap.finalizedHash };
      let number = atBlock === null ? null : BigInt(atBlock);
      if (number === null && atHash !== null) {
        const found = Object.entries(hashes).find(([, hash]) => hash?.toLowerCase() === atHash.toLowerCase());
        if (!found) throw new CensusBlockError('The RPC knows no block with that hash.', 'BLOCK_UNKNOWN');
        number = BigInt(found[0]);
      }
      number ??= finalized;
      if (number > finalized) throw new CensusBlockError('The requested block is beyond the finalized head.', 'BLOCK_NOT_FINALIZED');
      const hash = hashes[number.toString()];
      if (!hash) throw new CensusBlockError('The RPC knows no block at that height.', 'BLOCK_UNKNOWN');
      if (atHash !== null && hash.toLowerCase() !== atHash.toLowerCase()) {
        throw new CensusBlockError('The supplied block hash is not the canonical hash at that height.', 'BLOCK_HASH_MISMATCH');
      }
      if (census.prunedBelow !== undefined && number < BigInt(census.prunedBelow)) {
        throw new CensusBlockError('The RPC does not serve state at that block (pruned or unavailable).', 'HISTORICAL_STATE_UNAVAILABLE');
      }
      const prefix = '0x' + '0c'.repeat(32);
      const keys = Object.keys(fixture.channels ?? {}).map(id => ({ id,
        key: prefix + u8aToHex(blake2AsU8a(hexToU8a(id), 128)).slice(2) + id.slice(2).toLowerCase() }))
        .sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
      const page = async (startKey, size) => keys.filter(row => row.key > startKey).slice(0, size);
      const walk = await enumerateFromOffset({ page, prefixHex: prefix, offset: censusOffset(hash), maxRecords });
      const records = [];
      for (const { id } of walk.records) {
        const row = await this.getChannelState(id);
        if (row.state !== 'Absent') records.push(row);
      }
      const auxiliary = fixtureAuxiliary(census);
      const { gates, summary } = await completeCensusGates(records, auxiliary,
        async (ids, names) => fixtureGateLookup(census, ids, names));
      return { records, pages: walk.pages, complete: walk.complete, offset: censusOffset(hash),
        keyHasher: 'Blake2_128Concat', auxiliary, gates, gateLookups: summary,
        at: { number, hash, ...fixtureRuntimeAt(fixture, snap, number), basis: atBlock === null && atHash === null ? 'finalized_head' : 'pinned_block',
          hashVerified: true, finalizedHead: finalized } };
    },
    async getChannelEvidence(channelId) {
      if (chain.metadataUnavailable) throw new Error('Fixture metadata unavailable');
      const snap = await this.getSnapshot();
      const channel = await this.getChannelState(channelId);
      const gates = channel.state === 'Absent' || channel.state === 'Closed' ? {}
        : (await fixtureGateLookup(fixture.census ?? {}, [channelId.toLowerCase()], GATES)).get(channelId.toLowerCase());
      return { channel, gates, block: { number: BigInt(snap.finalizedNumber), hash: snap.finalizedHash } };
    },

    async getCampaignState() {
      if (chain.metadataUnavailable) throw new Error('Fixture metadata unavailable');
      if (!chain.campaign) return { status: 'unavailable', basis: 'fixture_absent' };
      const c = chain.campaign;
      return { status: c.status, basis: 'fixture', activatedAtMs: c.activatedAtMs ?? null, expiresAtMs: c.expiresAtMs ?? null,
        instruments: c.instruments ?? [], closeReason: c.closeReason ?? null };
    },
    async locateTerminalBlock(channelId) {
      const height = fixture.terminalBlocks?.[channelId.toLowerCase()];
      return height == null ? { block: null, reason: 'historical_state_unavailable', steps: 0 }
        : { block: BigInt(height), reason: null, steps: 1 };
    },
    async getModelInfo(modelHashHex) {
      const key = modelHashHex.toLowerCase();
      const entry = fixture.models?.[key];
      if (!entry) return null;
      return {
        modelHash: key,
        verified: entry.verified ?? entry.status === 'Verified',
        status: entry.status ?? (entry.verified ? 'Verified' : 'Unverified'),
        modelName: entry.modelName ?? null,
        version: entry.version ?? null,
        pricePerGn: entry.pricePerGn !== undefined && entry.pricePerGn !== null ? parseBigIntField(entry.pricePerGn) : null,
        // Fixture runtimes pin prices unless `chain.pinsChannelPrice` is false; a missing pricePerGn is an absent market row.
        priceResolution: resolveSpotPrice({ pinsPrice: chain.pinsChannelPrice !== false, marketPresent: entry.pricePerGn !== undefined && entry.pricePerGn !== null,
          pricePerGn: entry.pricePerGn !== undefined && entry.pricePerGn !== null ? parseBigIntField(entry.pricePerGn) : null }),
      };
    },
    async getBlockEvidence(height) {
      return fixture.blocks?.[String(height)] ?? [];
    },
    async getBlockEvidenceWithRuntime(height) {
      return { rows: fixture.blocks?.[String(height)] ?? [], runtime: fixtureRuntimeAt(fixture, await this.getSnapshot(), height) };
    },
    async fetchJson(url) {
      const httpMap = fixture.http ?? {};
      const parsed = new URL(url);
      const exact = httpMap[url];
      const byPath = httpMap[parsed.origin + parsed.pathname] ?? httpMap[parsed.pathname];
      const hit = exact ?? byPath;
      if (!hit) {
        return { url, status: 404, ok: false, latencyMs: 1, headers: {}, data: null, rawText: '' };
      }
      if (hit.error) {
        throw new Error(hit.error);
      }
      const status = hit.status ?? 200;
      return {
        url,
        status,
        ok: status >= 200 && status < 300,
        latencyMs: hit.latencyMs ?? 5,
        headers: hit.headers ?? {},
        data: hit.data ?? null,
        tls: hit.tls ?? null,
        rawText: hit.rawText ?? (hit.data ? JSON.stringify(hit.data) : ''),
      };
    },
    async close() {},
  };
}
