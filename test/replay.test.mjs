// Runs the real connectChain, channel decoding, closing-block search, block evidence and campaign
// readers against recorded public Testnet responses. Any request missing from the capture fails.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { getProfile } from '../src/profiles.mjs';
import { censusOffset, createLiveProvider } from '../src/chain.mjs';
import { checkChannel } from '../src/checks/channel.mjs';
import { checkNetwork } from '../src/checks/network.mjs';
import { checkWallet } from '../src/checks/wallet.mjs';
import { checkOffers } from '../src/checks/offers.mjs';
import { checkEscrow } from '../src/checks/escrow.mjs';
import { assessPreflight } from '../src/checks/preflight.mjs';
import { createReplay, loadCapture, replayFetches } from './helpers/rpc-capture.mjs';
import { REFERENCE_CASES, REFERENCE_WALLET, REFERENCE_OFFERS, REFERENCE_CENSUS } from './helpers/reference-cases.mjs';

const capture = loadCapture(fileURLToPath(new URL('./fixtures/rpc-capture-testnet.json.gz', import.meta.url)));
const profile = { ...getProfile('testnet'), explorer: null };

function replayProvider() {
  const replay = createReplay(capture);
  const provider = replayFetches(createLiveProvider({ profile, openTransport: replay.open }), capture, replay.httpMisses = []);
  return { provider, replay };
}

test('the capture matches the pinned network and runtime', () => {
  assert.equal(capture.meta.genesisHash, profile.genesisHash);
  assert.equal(capture.meta.specVersion, 1014047);
});

for (const ref of REFERENCE_CASES) {
  test(`replay: ${ref.name} (${ref.state}) reports ${ref.outcome}`, async () => {
    const { provider, replay } = replayProvider();
    const result = await checkChannel({ provider, profile, channelId: ref.channelId, address: ref.address ?? null });
    assert.deepEqual(replay.misses, []);
    assert.deepEqual(result.errors, []);
    const codes = result.findings.map(f => f.code);
    assert.ok(codes.includes(ref.outcome), codes.join(','));
    for (const code of ref.alsoExpect ?? []) assert.ok(codes.includes(code), code);
    assert.equal(result.data.channel.onChainState, ref.state);
    if (ref.block) {
      assert.equal(result.data.terminalProof.block, ref.block);
      assert.equal(result.data.channel.terminalBlockBasis, 'storage_search');
      assert.ok(result.data.channel.terminalBlockSearch.steps <= 40);
    }
  });
}

test('replay: the expired PendingAck channel carries an expire_force_open fee quote', async () => {
  const { provider } = replayProvider();
  const ref = REFERENCE_CASES.find(r => r.state === 'PendingAck');
  const result = await checkChannel({ provider, profile, channelId: ref.channelId });
  assert.equal(result.data.channel.ackDeadline, '712418');
  assert.equal(result.data.channel.recoveryFeeQuote?.call, 'computeChannel.expire_force_open');
  assert.match(result.data.channel.recoveryFeeQuote.raw, /^[1-9][0-9]*$/);
});

test('replay: the voucher mint is attributed to the supplied agent address', async () => {
  const { provider } = replayProvider();
  const ref = REFERENCE_CASES[0];
  const result = await checkChannel({ provider, profile, channelId: ref.channelId, address: ref.address });
  assert.equal(result.data.terminalProof.voucherAttribution, 'supplied_recipient_matched');
  assert.ok(Number(result.data.terminalProof.agentVoucherMintFlop) > 0);
});

test('replay: campaign status comes from Campaign.Campaign on the deep and light paths', async () => {
  const deep = await checkNetwork({ provider: replayProvider().provider, profile, now: capture.meta.capturedAtMs, includeServices: false });
  assert.equal(deep.data.voucherCampaign.status, 'active');
  assert.equal(deep.data.voucherCampaign.basis, 'campaign_storage');
  assert.equal(new Date(Number(deep.data.voucherCampaign.expiresAtMs)).toISOString().slice(0, 10), '2027-02-28');
  assert.equal(deep.data.voucherCampaign.firstActiveBlock, '448897');
  assert.ok(deep.findings.some(f => f.code === 'VOUCHER_CAMPAIGN_ACTIVE' && f.confidence === 'confirmed'));
  const light = await checkNetwork({ provider: replayProvider().provider, profile, now: capture.meta.capturedAtMs, light: true, includeServices: false });
  assert.ok(light.findings.some(f => f.code === 'VOUCHER_CAMPAIGN_ACTIVE' && f.confidence === 'likely'));
});

test('replay: the agent wallet reads balance and vouchers without the RetainedMint.Pending buffer', async () => {
  const { provider, replay } = replayProvider();
  const result = await checkWallet({ provider, profile, address: REFERENCE_WALLET });
  assert.deepEqual(replay.misses, []);
  assert.equal(result.data.wallet.pendingVoucher, null);
  assert.ok(result.findings.some(f => f.code === 'VOUCHERS_CONFIRMED'));
});

test('replay: an unrecorded request fails instead of passing silently', async () => {
  const { provider, replay } = replayProvider();
  const result = await checkChannel({ provider, profile, channelId: '0x' + '01'.repeat(32) });
  assert.ok(replay.misses.length > 0);
  assert.ok(result.errors.some(e => e.fatal));
});

test('replay: offers are ranked and priced with the SDK worst-case bound from the real catalog', async () => {
  const { provider, replay } = replayProvider();
  const result = await checkOffers({ provider, profile, ...REFERENCE_OFFERS, nowMs: capture.meta.capturedAtMs });
  assert.deepEqual(replay.misses, []);
  assert.deepEqual(replay.httpMisses, []);
  const offers = result.data.offers;
  assert.ok(offers.length > 0);
  assert.ok(offers.every(offer => offer.signatureVerified === true));
  assert.ok(offers.every(offer => offer.tariff.kind === 'upper_bound' && offer.tariff.basis === 'sdk_worst_case_turn_gn'));
  // Real per-token rates are model-specific and far below the v0.3.0 constant of 1000 G_n per byte.
  assert.ok(offers.every(offer => Number(offer.tariff.gnPerPromptToken) > 0 && Number(offer.tariff.gnPerPromptToken) < 1000));
  const escrows = offers.map(offer => BigInt(offer.estimatedEscrowRaw));
  const fits = offers.map(offer => offer.escrowFitsBudget);
  // Ranked: everything within budget comes first, each group by ascending escrow.
  assert.deepEqual(fits, [...fits].sort((a, b) => Number(b) - Number(a)));
  for (let i = 1; i < offers.length; i += 1) {
    if (fits[i] === fits[i - 1]) assert.ok(escrows[i - 1] <= escrows[i]);
  }
  assert.ok(result.data.offersSummary.rowsScanned >= offers.length);
});

test('replay: the wallet-independent estimate reports an upper-bound total', async () => {
  const { provider } = replayProvider();
  const offers = await checkOffers({ provider, profile, ...REFERENCE_OFFERS, nowMs: capture.meta.capturedAtMs });
  const network = await checkNetwork({ provider, profile, now: capture.meta.capturedAtMs, light: true, includeServices: false });
  const estimate = await assessPreflight({ provider, offers: offers.data.offers, networkFindings: network.findings });
  assert.equal(estimate.data.preflight.mode, 'estimate');
  assert.notEqual(estimate.data.preflight.status, 'blocked');
  if (estimate.data.preflight.cheapestTotalRaw) assert.equal(estimate.data.preflight.cheapestTotalKind, 'upper_bound');
});

test('replay: a pinned-block escrow census is reproducible from the block reference', async () => {
  const { provider, replay } = replayProvider();
  const result = await checkEscrow({ provider, ...REFERENCE_CENSUS });
  assert.deepEqual(replay.misses, []);
  const census = result.data.escrowCensus;
  assert.deepEqual([census.block.number, census.block.basis, census.block.hashVerified], ['770000', 'pinned_block', true]);
  assert.match(census.block.hash, /^0x[0-9a-f]{64}$/);
  // The sampling offset is a function of the block hash alone.
  assert.equal(census.coverage.offset, '0x' + censusOffset(census.block.hash).toString(16).padStart(32, '0'));
  assert.equal(census.coverage.recordsScanned, 500);
  assert.equal(census.coverage.complete, false);
  assert.ok(Object.values(census.auxiliaryMaps).every(map => map.status === 'complete'));
  assert.equal(census.estimates.method, 'bottom_k_rank_conditioning_horvitz_thompson');
  assert.ok(census.estimates.sampledKeySpaceFraction > 0 && census.estimates.sampledKeySpaceFraction < 0.01);
  const total = Object.values(census.classes).reduce((sum, row) => sum + row.count, 0);
  assert.equal(total, 500);
  assert.equal(census.classes.closed.escrowRaw, null);
  // A second replay of the same pinned block yields identical observations and estimates.
  const again = await checkEscrow({ provider: replayProvider().provider, ...REFERENCE_CENSUS });
  assert.deepEqual(again.data.escrowCensus.observed, census.observed);
  assert.deepEqual(again.data.escrowCensus.estimates, census.estimates);
});
