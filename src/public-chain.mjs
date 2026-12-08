// Storage keys are Twox128(pallet) + Twox128(item). Decode only known fixed-width SCALE values.
import { TransportReadError } from './net.mjs';
import { sanitizeText } from './format.mjs';

const STORAGE = {
  timestamp: '0xf0c365c3cf59d671eb72da0e7a4113c49f1f0515f462cdcf84e0f1d6045dfcbb',
  feeMultiplier: '0x3f1467a096bcd71a5b6a0c8155e208103f2edf3bdf381debe331ab7446addfdc',
  voucherCutoff: '0x4be156727aed98a57fd6626a3e418260cb08be6e8c4af4b36d0b218bfec450c0',
  campaign: '0x0e135795c9da461eb0a20bd9d52839000e135795c9da461eb0a20bd9d5283900',
};

// Campaign.Campaign variant order on runtime 1014047. The metadata path is authoritative.
const CAMPAIGN_VARIANTS = ['never_enabled', 'active', 'closed'];

/** Decode only the Campaign.Campaign variant byte. An absent value means never enabled under this schema. */
export function campaignStatusFromRaw(value) {
  if (value === null) return 'never_enabled';
  if (typeof value !== 'string' || !/^0x[0-9a-f]{2,}$/i.test(value)) return null;
  return CAMPAIGN_VARIANTS[parseInt(value.slice(2, 4), 16)] ?? null;
}

const HEX32 = /^0x[0-9a-f]{64}$/i;
const U32 = /^0x[0-9a-f]{1,8}$/i;
const invalid = () => new TransportReadError('Public RPC returned invalid or inconsistent finalized data', 'INVALID_RPC_RESPONSE');

function fromScale(value, bytes) {
  if (typeof value !== 'string' || !new RegExp(`^0x[0-9a-f]{${bytes * 2}}$`, 'i').test(value)) return null;
  return BigInt('0x' + Buffer.from(value.slice(2), 'hex').reverse().toString('hex'));
}

export async function readPublicSnapshot(rpc, profile) {
  const observed = await rpc.send('chain_getBlockHash', [0]);
  if (!HEX32.test(observed)) throw invalid();
  const genesisHash = observed.toLowerCase();
  if (genesisHash !== profile.genesisHash) {
    return { genesisMismatch: true, observedGenesisHash: genesisHash, expectedGenesisHash: profile.genesisHash };
  }
  const [finalizedHash, chainName] = await Promise.all([
    rpc.send('chain_getFinalizedHead'), rpc.send('system_chain').catch(() => null),
  ]);
  if (!HEX32.test(finalizedHash)) throw invalid();
  const [head, best, runtime, time, cutoff, campaign] = await Promise.all([
    rpc.send('chain_getHeader', [finalizedHash]),
    rpc.send('chain_getHeader').catch(() => null),
    rpc.send('state_getRuntimeVersion', [finalizedHash]).catch(() => null),
    rpc.send('state_getStorage', [STORAGE.timestamp, finalizedHash]).catch(() => null),
    rpc.send('state_getStorage', [STORAGE.voucherCutoff, finalizedHash]).catch(() => null),
    rpc.send('state_getStorage', [STORAGE.campaign, finalizedHash]).catch(() => undefined),
  ]);
  if (!U32.test(head?.number)) throw invalid();
  const finalizedNumber = BigInt(head.number);
  const bestNumber = U32.test(best?.number) ? BigInt(best.number) : null;
  const timestamp = fromScale(time, 8);
  return {
    genesisMismatch: false, genesisHash, finalizedHash: finalizedHash.toLowerCase(),
    chainName: typeof chainName === 'string' ? sanitizeText(chainName, 80) : null,
    bestNumber, finalizedNumber,
    timestampMs: timestamp !== null && timestamp <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(timestamp) : null,
    specName: typeof runtime?.specName === 'string' ? sanitizeText(runtime.specName, 80) : null,
    specVersion: Number.isSafeInteger(runtime?.specVersion) ? runtime.specVersion : null,
    transactionVersion: Number.isSafeInteger(runtime?.transactionVersion) ? runtime.transactionVersion : null,
    voucherCutoffBlock: fromScale(cutoff, 4),
    campaignStatus: campaign === undefined ? null : campaignStatusFromRaw(campaign),
    basePerTurn: null, maxSettlementTurns: null,
  };
}

export async function readPublicFees(rpc, finalizedNumber, finalizedHash) {
  const heights = Array.from({ length: 9 }, (_, index) => finalizedNumber - BigInt(index) * 10n)
    .filter(height => height >= 0n);
  const reads = await Promise.allSettled(heights.map(async height => {
    const hash = height === finalizedNumber ? finalizedHash : await rpc.send('chain_getBlockHash', [Number(height)]);
    if (!HEX32.test(hash)) return null;
    return fromScale(await rpc.send('state_getStorage', [STORAGE.feeMultiplier, hash]), 16);
  }));
  const samples = reads.flatMap(read => read.status === 'fulfilled' && read.value !== null ? [read.value] : []);
  const sorted = [...samples].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  // heights[0] is the finalized head. Its value is the observation the SDK's pre-open check compares;
  // the median only describes recent congestion.
  const headRead = reads[0];
  const head = { block: finalizedNumber, raw: headRead?.status === 'fulfilled' ? headRead.value ?? null : null };
  return { samples, requestedSamples: heights.length, min: sorted[0] ?? null,
    median: sorted[sorted.length >> 1] ?? null, max: sorted.at(-1) ?? null, head };
}

export const FEE_HISTORY_MAX_HOURS = 168;
const FEE_HISTORY_POINTS = 13;

/**
 * Sample the finalized fee multiplier at evenly spaced blocks over roughly the last `hours`. The block
 * spacing is estimated from two timestamps; each row then carries its own block timestamp, so the
 * covered window is reported as observed. Pruned historical state yields rows without a multiplier.
 */
export async function readFeeHistory(rpc, finalizedNumber, finalizedHash, { hours, points = FEE_HISTORY_POINTS }) {
  const timestampAt = async hash => fromScale(await rpc.send('state_getStorage', [STORAGE.timestamp, hash]), 8);
  const headTs = await timestampAt(finalizedHash);
  // Estimate block spacing 1000 blocks back, or 100 on a pruning node that no longer serves that state
  // (the default keeps 256 blocks), so older rows can still be reported without a value.
  let msPerBlock = null;
  for (const distance of [1000n, 100n]) {
    const probeHeight = finalizedNumber > distance ? finalizedNumber - distance : 0n;
    if (probeHeight === finalizedNumber) break;
    try {
      const probeHash = await rpc.send('chain_getBlockHash', [Number(probeHeight)]);
      if (!HEX32.test(probeHash)) continue;
      const probeTs = await timestampAt(probeHash);
      if (headTs === null || probeTs === null || headTs <= probeTs) continue;
      msPerBlock = Number(headTs - probeTs) / Number(finalizedNumber - probeHeight);
      break;
    } catch {
      // Try the nearer probe.
    }
  }
  if (msPerBlock === null) throw invalid();
  const span = BigInt(Math.max(1, Math.round((hours * 3_600_000) / msPerBlock)));
  const start = finalizedNumber > span ? finalizedNumber - span : 0n;
  const step = (finalizedNumber - start) / BigInt(points - 1) || 1n;
  const heights = [...new Set(Array.from({ length: points }, (_, index) =>
    index === points - 1 ? finalizedNumber : start + step * BigInt(index)).filter(height => height <= finalizedNumber))];
  const rows = [];
  for (let offset = 0; offset < heights.length; offset += 5) {
    rows.push(...await Promise.all(heights.slice(offset, offset + 5).map(async height => {
      try {
        const hash = height === finalizedNumber ? finalizedHash : await rpc.send('chain_getBlockHash', [Number(height)]);
        if (!HEX32.test(hash)) return { block: height, timestampMs: null, multiplier: null };
        const [multiplier, ts] = await Promise.all([
          rpc.send('state_getStorage', [STORAGE.feeMultiplier, hash]).then(value => fromScale(value, 16)),
          timestampAt(hash),
        ]);
        return { block: height, timestampMs: ts !== null && ts <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(ts) : null, multiplier };
      } catch {
        return { block: height, timestampMs: null, multiplier: null };
      }
    })));
  }
  return { hours, requestedPoints: heights.length, msPerBlockEstimate: Math.round(msPerBlock), rows };
}

export async function comparePublicFinality(primaryRpc, peerRpc, primary, profile) {
  const peer = await readPublicSnapshot(peerRpc, profile);
  if (peer.genesisMismatch) return { status: 'genesis_mismatch', authenticatedFinality: false };
  const common = peer.finalizedNumber < primary.finalizedNumber ? peer.finalizedNumber : primary.finalizedNumber;
  const [a, b] = await Promise.all([
    common === primary.finalizedNumber ? primary.finalizedHash : primaryRpc.send('chain_getBlockHash', [Number(common)]),
    common === peer.finalizedNumber ? peer.finalizedHash : peerRpc.send('chain_getBlockHash', [Number(common)]),
  ]);
  if (!HEX32.test(a) || !HEX32.test(b)) throw invalid();
  return { status: a.toLowerCase() === b.toLowerCase() ? 'agree' : 'diverge',
    commonBlock: common.toString(), primaryFinalized: primary.finalizedNumber.toString(),
    peerFinalized: peer.finalizedNumber.toString(), authenticatedFinality: false };
}
