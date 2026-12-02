// Keyless Substrate read adapter and offline fixture provider.
// Strictly read-only: no transaction signing, no key loading, no extrinsic submission.

import { ApiPromise, WsProvider } from '@polkadot/api';
import { hexToU8a, u8aToHex } from '@polkadot/util';
import { checkAddress, cryptoWaitReady, decodeAddress } from '@polkadot/util-crypto';
import { validateExternalUrl, safeFetchJson } from './net.mjs';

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
  allowPrivate = false,
  lookup,
}) {
  await validateExternalUrl(rpcUrl, { protocols: ['wss:'], allowPrivate, lookup });
  await cryptoWaitReady();

  const provider = new WsProvider(rpcUrl, 2500, {}, timeoutMs);
  let timer;
  let api;
  try {
    api = await Promise.race([
      ApiPromise.create({ provider, throwOnConnect: true, noInitWarn: true }),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`RPC connection to ${rpcUrl} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }),
    ]);
  } catch (error) {
    await provider.disconnect().catch(() => {});
    throw error;
  } finally {
    clearTimeout(timer);
  }

  const observedGenesisHash = api.genesisHash.toHex().toLowerCase();
  if (expectedGenesisHash && observedGenesisHash !== expectedGenesisHash.toLowerCase()) {
    await api.disconnect().catch(() => {});
    return {
      api: null,
      genesisMismatch: true,
      observedGenesisHash,
      expectedGenesisHash: expectedGenesisHash.toLowerCase(),
    };
  }
  return {
    api,
    genesisMismatch: false,
    observedGenesisHash,
    expectedGenesisHash: expectedGenesisHash ? expectedGenesisHash.toLowerCase() : null,
  };
}

/** Read a consistent finalized snapshot from a live Substrate API instance. */
export async function readChainSnapshot(api) {
  const [finalizedHash, bestHeader, chainName] = await Promise.all([
    api.rpc.chain.getFinalizedHead(),
    api.rpc.chain.getHeader(),
    api.rpc.system.chain(),
  ]);
  const [at, finalizedHeader] = await Promise.all([
    api.at(finalizedHash),
    api.rpc.chain.getHeader(finalizedHash),
  ]);
  const timestamp = at.query?.timestamp?.now ? await at.query.timestamp.now() : null;
  let cutoff = null;
  if (at.query?.retainedMint?.cutoff) {
    const rawCutoff = await at.query.retainedMint.cutoff();
    if (rawCutoff.isSome) cutoff = big(rawCutoff.unwrap());
  }
  const basePerTurn = at.consts?.computeChannel?.basePerTurn ? big(at.consts.computeChannel.basePerTurn) : 1n;
  const maxSettlementTurns = at.consts?.computeChannel?.maxSettlementTurns
    ? Number(at.consts.computeChannel.maxSettlementTurns.toString())
    : null;

  return {
    genesisHash: api.genesisHash.toHex().toLowerCase(),
    chainName: chainName.toString(),
    finalizedHash: finalizedHash.toHex(),
    finalizedNumber: big(finalizedHeader.number),
    bestNumber: big(bestHeader.number),
    timestampMs: timestamp ? Number(timestamp.toString()) : null,
    specName: at.runtimeVersion.specName.toString(),
    specVersion: Number(at.runtimeVersion.specVersion.toString()),
    transactionVersion: Number(at.runtimeVersion.transactionVersion.toString()),
    voucherCutoffBlock: cutoff,
    basePerTurn,
    maxSettlementTurns,
    at,
  };
}

/** Sample transactionPayment.nextFeeMultiplier across recent finalized blocks. */
export async function sampleFeeMultiplier(api, finalizedNumber, { samples = 9, spacing = 10n } = {}) {
  const heights = [];
  for (let i = 0n; i < BigInt(samples); i++) {
    const h = finalizedNumber - i * spacing;
    if (h >= 0n) heights.push(h);
  }
  if (!heights.length) return { samples: [], min: null, median: null, max: null };

  const values = [];
  for (const h of heights) {
    const hash = await api.rpc.chain.getBlockHash(h);
    const at = await api.at(hash);
    if (at.query?.transactionPayment?.nextFeeMultiplier) {
      values.push(big(await at.query.transactionPayment.nextFeeMultiplier()));
    }
  }
  if (!values.length) return { samples: [], min: null, median: null, max: null };
  const sorted = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return {
    samples: values,
    min: sorted[0],
    median: sorted[sorted.length >> 1],
    max: sorted[sorted.length - 1],
  };
}

/** Read finalized account balance, nonce, voucher asset balance, and pending voucher balance. */
export async function readWalletState(at, address, voucherAssetHex = null) {
  const account = await at.query.system.account(address);
  let voucherBalance = 0n;
  let voucherPalletAvailable = false;
  if (voucherAssetHex && at.query?.assets?.account) {
    voucherPalletAvailable = true;
    const assetAcc = await at.query.assets.account(hexToU8a(voucherAssetHex), address);
    if (assetAcc.isSome) {
      voucherBalance = big(assetAcc.unwrap().balance);
    }
  }
  let pendingVoucher = null;
  if (at.query?.retainedMint?.pending) {
    const pending = await at.query.retainedMint.pending(address);
    pendingVoucher = pending.toJSON();
  }
  const free = big(account.data.free);
  const frozen = big(account.data.frozen);
  const reserved = big(account.data.reserved);
  const nonce = big(account.nonce);
  return {
    address,
    accountExists: free > 0n || reserved > 0n || nonce > 0n,
    free,
    frozen,
    reserved,
    spendable: free > frozen ? free - frozen : 0n,
    nonce,
    voucherBalance,
    voucherPalletAvailable,
    pendingVoucher,
  };
}

/** Read on-chain computeChannel state (and optional pinned ChannelPricePerGn) at finalized head. */
export async function readChannelState(at, channelIdHex) {
  const idBytes = hexToU8a(channelIdHex);
  const raw = await at.query.computeChannel.channels(idBytes);
  if (!raw.isSome) {
    return { state: 'Absent', channelId: channelIdHex };
  }
  const ch = raw.unwrap();
  let pricePerGn = null;
  if (at.query?.computeChannel?.channelPricePerGn) {
    const pinned = await at.query.computeChannel.channelPricePerGn(idBytes);
    if (pinned.isSome) pricePerGn = big(pinned.unwrap());
  }
  return {
    channelId: channelIdHex,
    state: ch.state.type,
    agent: ch.agent ? ch.agent.toString() : null,
    miner: ch.miner ? ch.miner.toString() : null,
    openedAt: big(ch.openedAt),
    maxDuration: big(ch.sla.maxDuration),
    escrow: big(ch.escrow),
    challengeEnd: ch.state.isSettling ? big(ch.state.asSettling.challengeEnd) : null,
    pricePerGn,
  };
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
  const [signed, events] = await Promise.all([api.rpc.chain.getBlock(hash), api.query.system.events.at(hash)]);
  return signed.block.extrinsics.map((ext, index) => ({
    tx: ext.hash.toHex(),
    signer: ext.isSigned ? ext.signer.toString() : null,
    height: Number(target),
    events: events
      .filter(record => record.phase.isApplyExtrinsic && record.phase.asApplyExtrinsic.toNumber() === index)
      .map(({ event }) => {
        const name = `${event.section}.${event.method}`;
        const args = Array.from(event.data, (value, argIndex) => {
          if (argIndex === 0 && (name === 'assets.Issued' || event.section === 'computeChannel')) {
            return value.toHex().toLowerCase();
          }
          return value.toString();
        });
        return { name, args };
      }),
  }));
}

/** Extract terminal Settled / TimedOutRefunded proof and matching agent voucher mint from block rows. */
export function extractTerminalProof(rows, channelIdHex, walletAddress, voucherAssetHex) {
  const targetChannel = channelIdHex.toLowerCase();
  const targetAsset = voucherAssetHex ? voucherAssetHex.toLowerCase() : null;
  for (const row of rows) {
    const events = row.events ?? [];
    if (!events.some(e => e.name === 'system.ExtrinsicSuccess')) continue;
    const terminal = events.filter(
      e => ['computeChannel.Settled', 'computeChannel.TimedOutRefunded'].includes(e.name)
    );
    if (terminal.length !== 1 || String(terminal[0].args?.[0] ?? '').toLowerCase() !== targetChannel) continue;
    const paid = terminal[0].name === 'computeChannel.Settled';
    const mint = targetAsset
      ? events
          .filter(
            e =>
              e.name === 'assets.Issued' &&
              String(e.args?.[0] ?? '').toLowerCase() === targetAsset &&
              (!walletAddress || e.args?.[1] === walletAddress)
          )
          .reduce((sum, e) => sum + BigInt(e.args[2]), 0n)
      : 0n;
    return {
      paid,
      eventName: terminal[0].name,
      mint,
      refunded: paid ? 0n : BigInt(terminal[0].args?.[1] ?? 0),
      tx: row.tx,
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
  fetcher = fetch,
  lookup,
}) {
  let apiPromise = null;
  let snapshotCache = null;

  async function ensureApi() {
    if (!apiPromise) {
      const targetRpc = rpcUrl || profile.rpcWss;
      apiPromise = connectChain({
        rpcUrl: targetRpc,
        expectedGenesisHash: profile.genesisHash,
        timeoutMs,
        lookup,
      });
    }
    return apiPromise;
  }

  return {
    sourceMode: 'live',
    async getSnapshot() {
      if (snapshotCache) return snapshotCache;
      const conn = await ensureApi();
      if (conn.genesisMismatch) {
        snapshotCache = {
          genesisMismatch: true,
          observedGenesisHash: conn.observedGenesisHash,
          expectedGenesisHash: conn.expectedGenesisHash,
        };
        return snapshotCache;
      }
      snapshotCache = {
        genesisMismatch: false,
        ...(await readChainSnapshot(conn.api)),
      };
      return snapshotCache;
    },
    async getFeeMultiplier(finalizedNumber, opts) {
      const conn = await ensureApi();
      if (!conn.api) return { samples: [], min: null, median: null, max: null };
      return sampleFeeMultiplier(conn.api, finalizedNumber, opts);
    },
    async getWalletState(address) {
      const snap = await this.getSnapshot();
      if (snap.genesisMismatch || !snap.at) return null;
      return readWalletState(snap.at, address, profile.voucherAssets?.agent ?? null);
    },
    async getChannelState(channelId) {
      const snap = await this.getSnapshot();
      if (snap.genesisMismatch || !snap.at) return null;
      return readChannelState(snap.at, channelId);
    },
    async getModelInfo(modelHashHex) {
      const snap = await this.getSnapshot();
      if (snap.genesisMismatch || !snap.at) return null;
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
    async getSnapshot() {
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
        timestampMs: chain.timestampMs ?? (fixture.checkedAt ? Date.parse(fixture.checkedAt) : Date.now()),
        specName: chain.specName ?? profile?.runtimeSpecName ?? 'flop-testnet',
        specVersion: Number(chain.specVersion ?? 1014042),
        transactionVersion: Number(chain.transactionVersion ?? 2),
        voucherCutoffBlock: chain.voucherCutoffBlock !== undefined && chain.voucherCutoffBlock !== null
          ? parseBigIntField(chain.voucherCutoffBlock)
          : null,
        basePerTurn: parseBigIntField(chain.basePerTurn, 1n),
        maxSettlementTurns: chain.maxSettlementTurns ?? 8,
      };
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
          voucherPalletAvailable: true,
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
        voucherPalletAvailable: wallet.voucherPalletAvailable ?? true,
        pendingVoucher: wallet.pendingVoucher ?? null,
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
        miner: ch.miner ?? null,
        openedAt: parseBigIntField(ch.openedAt, 0n),
        maxDuration: parseBigIntField(ch.maxDuration, 0n),
        escrow: parseBigIntField(ch.escrow, 0n),
        challengeEnd: ch.challengeEnd !== undefined && ch.challengeEnd !== null ? parseBigIntField(ch.challengeEnd) : null,
        pricePerGn: ch.pricePerGn !== undefined && ch.pricePerGn !== null ? parseBigIntField(ch.pricePerGn) : null,
      };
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
        rawText: hit.rawText ?? (hit.data ? JSON.stringify(hit.data) : ''),
      };
    },
    async close() {},
  };
}
