// Keyless Substrate read adapter and offline fixture provider.
// Strictly read-only: no transaction signing, no key loading, no extrinsic submission.

import { hexToU8a, u8aToHex } from '@polkadot/util';
import { checkAddress, cryptoWaitReady, decodeAddress } from '@polkadot/util-crypto';
import { safeFetchJson, TransportReadError } from './net.mjs';
import { openRpc } from './rpc.mjs';
import { readPublicSnapshot, readPublicFees, comparePublicFinality } from './public-chain.mjs';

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

/** Read on-chain computeChannel state (and optional pinned ChannelPricePerGn) at finalized head. */
export async function readChannelState(at, channelIdHex) {
  const idBytes = hexToU8a(channelIdHex);
  if (!at.query.computeChannel?.channels) throw new TransportReadError('ComputeChannel storage is unavailable in this runtime.', 'STORAGE_UNAVAILABLE');
  const raw = await at.query.computeChannel.channels(idBytes);
  if (raw.isNone) {
    return { state: 'Absent', channelId: channelIdHex };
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

/**
 * Enumerate ComputeChannel.Channels at one finalized block in key order, `pageSize` records per page,
 * up to `maxRecords`. Each page costs two reads (keys, then values). `complete` is true only when the
 * enumeration provably reached the end.
 */
export async function readChannelCensus(at, { maxRecords = 10_000, pageSize = 250 } = {}) {
  const storage = at.query.computeChannel?.channels;
  if (!storage?.entriesPaged) throw new TransportReadError('ComputeChannel storage is unavailable in this runtime.', 'STORAGE_UNAVAILABLE');
  const records = [];
  let startKey;
  let pages = 0;
  let complete = false;
  while (records.length < maxRecords) {
    const size = Math.min(pageSize, maxRecords - records.length);
    const rows = await storage.entriesPaged({ args: [], pageSize: size, startKey });
    pages += 1;
    for (const [key, value] of rows) {
      if (value.isSome) records.push(censusRow(key.args[0].toHex(), value.unwrap()));
    }
    if (rows.length < size) { complete = true; break; }
    startKey = rows.at(-1)[0].toHex();
  }
  if (!complete) {
    // One more single-record page tells "exactly at the cap" from "more records exist".
    const next = await storage.entriesPaged({ args: [], pageSize: 1, startKey });
    pages += 1;
    complete = next.length === 0;
  }
  // Blake2_128Concat keys sort by a uniform hash of the channel ID, so the hash of the last key read
  // is the share of the key space covered: an unbiased sampling fraction for a partial census.
  let keySpaceCovered = complete ? 1 : null;
  const hasher = storage.creator?.meta?.type?.asMap?.hashers?.[0]?.toString?.();
  if (!complete && hasher === 'Blake2_128Concat' && startKey) {
    const hash = startKey.slice(2 + 64, 2 + 64 + 32);
    if (/^[0-9a-f]{32}$/i.test(hash)) keySpaceCovered = Number(BigInt('0x' + hash) * 1_000_000_000n / (1n << 128n)) / 1e9;
  }
  return { records, pages, complete, keySpaceCovered, keyHasher: hasher ?? null };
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
 * predicate is monotone between the record's openedAt and the finalized head. Values are decoded with
 * the finalized runtime type. The caller must confirm the result with a terminal event in that block.
 */
export async function locateTerminalBlock(api, channelIdHex, fromBlock, finalizedNumber, {
  maxSteps = 40, budgetMs = 40_000, now = Date.now,
} = {}) {
  const storage = api.query?.computeChannel?.channels;
  if (!storage?.creator?.meta?.type?.isMap) return { block: null, reason: 'storage_unavailable', steps: 0 };
  const key = storage.key(channelIdHex);
  const valueType = api.registry.createLookupType(storage.creator.meta.type.asMap.value);
  const deadline = now() + budgetMs;
  let steps = 0;
  const closedAt = async height => {
    if (steps >= maxSteps || now() > deadline) throw Object.assign(new Error('budget'), { reason: 'budget' });
    steps++;
    let raw;
    try {
      const hash = await api.rpc.chain.getBlockHash(height);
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
    if (await closedAt(lo)) return { block: lo, reason: null, steps };
    while (hi - lo > 1n) {
      const mid = (lo + hi) / 2n;
      if (await closedAt(mid)) hi = mid;
      else lo = mid;
    }
  } catch (error) {
    return { block: null, reason: error.reason ?? 'unavailable', steps };
  }
  return { block: hi, reason: null, steps };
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
  };
}

/** Read all extrinsics and mapped ApplyExtrinsic events at a finalized block height. */
export async function readBlockEvidence(api, finalizedNumber, height) {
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
  return rows;
}

const unsignedArg = value => /^\d{1,39}$/.test(String(value ?? '')) ? BigInt(value) : null;

/** Events that close a channel, with the argument positions this release decodes. */
export const TERMINAL_EVENTS = {
  'computeChannel.Settled': { outcome: 'settled', paid: true, minerPaidArg: 1 },
  'computeChannel.TimedOutRefunded': { outcome: 'timeout_refund', refundArg: 1 },
  'computeChannel.ForceOpenExpired': { outcome: 'force_open_expired', refundArg: 2 },
  'computeChannel.DegradedRefunded': { outcome: 'degraded_refund', refundArg: 2 },
  'computeChannel.ToplocEscalationTimedOut': { outcome: 'toploc_inconclusive_refund', refundArg: 2 },
  'computeChannel.ForwardSettled': { outcome: 'forward_settled', paid: true, minerPaidArg: 3, refundArg: 4 },
};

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
    const paid = spec.paid === true;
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
    const args = terminal[0].args ?? [];
    return {
      outcome: spec.outcome,
      paid,
      eventName: terminal[0].name,
      mint,
      voucherRecipient: issuance.length === 1 ? issuance[0].args[1] : null,
      voucherAttribution: !settled ? 'not_applicable'
        : issuance.length === 1 ? (wallet ? 'supplied_recipient_matched' : 'same_extrinsic_candidate') : 'unresolved',
      minerPaid: spec.minerPaidArg !== undefined ? unsignedArg(args[spec.minerPaidArg]) : null,
      burned: settled ? unsignedArg(args[2]) : null,
      aggregateGn: settled ? unsignedArg(args[3]) : null,
      cooperative: settled && args[4] !== undefined ? args[4] === 'true' : null,
      refunded: spec.refundArg !== undefined ? unsignedArg(args[spec.refundArg]) : paid ? 0n : null,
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
    apiPromise ??= openTransport(rpcUrl || profile.rpcWss, { timeoutMs, lookup }).then(rpc => connectChain({
      rpcUrl: rpcUrl || profile.rpcWss, expectedGenesisHash: profile.genesisHash, timeoutMs, lookup, rpc }));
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
    async getChannelCensus(options) {
      const snap = await this.getDeepSnapshot();
      return { ...await readChannelCensus(snap.at, options), at: { number: snap.finalizedNumber, hash: snap.finalizedHash } };
    },
    async getCampaignState() {
      const snap = await this.getDeepSnapshot();
      return readCampaignState(snap.at);
    },
    async locateTerminalBlock(channelId, fromBlock) {
      const snap = await this.getDeepSnapshot();
      const { api } = await ensureApi();
      return locateTerminalBlock(api, channelId, fromBlock, snap.finalizedNumber, { budgetMs: timeoutMs * 2 });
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
        specVersion: Number(chain.specVersion ?? 1014042),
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
      if (Array.isArray(fm.samples)) {
        const samples = fm.samples.map(s => BigInt(s));
        const sorted = [...samples].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        return {
          samples,
          min: sorted[0] ?? null,
          median: sorted[sorted.length >> 1] ?? null,
          max: sorted[sorted.length - 1] ?? null,
        };
      }
      const median = parseBigIntField(fm.median ?? fm, 10n ** 18n);
      return {
        samples: [median],
        min: parseBigIntField(fm.min, median),
        median,
        max: parseBigIntField(fm.max, median),
      };
    },
    async getExistentialDeposit() {
      return chain.existentialDepositRaw == null ? null : BigInt(chain.existentialDepositRaw);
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
        return { state: 'Absent', channelId: id };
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
    async getChannelCensus({ maxRecords = 10_000 } = {}) {
      if (chain.metadataUnavailable) throw new Error('Fixture metadata unavailable');
      const ids = Object.keys(fixture.channels ?? {}).sort();
      const records = [];
      for (const id of ids.slice(0, maxRecords)) {
        const row = await this.getChannelState(id);
        if (row.state !== 'Absent') records.push(row);
      }
      const snap = await this.getSnapshot();
      return { records, pages: Math.max(1, Math.ceil(Math.min(ids.length, maxRecords) / 250)),
        complete: ids.length <= maxRecords, at: { number: snap.finalizedNumber, hash: snap.finalizedHash ?? null } };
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
      };
    },
    async getBlockEvidence(height) {
      return fixture.blocks?.[String(height)] ?? [];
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
