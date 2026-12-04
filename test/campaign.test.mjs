import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { getProfile } from '../src/profiles.mjs';
import { createFixtureProvider } from '../src/chain.mjs';
import { campaignStatusFromRaw } from '../src/public-chain.mjs';
import { checkNetwork } from '../src/checks/network.mjs';

const profile = getProfile('testnet');
const base = JSON.parse(readFileSync(new URL('./fixtures/stuck-channel-and-vouchers.json', import.meta.url), 'utf8'));
const CODES = ['VOUCHER_CAMPAIGN_ACTIVE', 'VOUCHER_CAMPAIGN_EXPIRED', 'VOUCHER_CAMPAIGN_CLOSED', 'VOUCHER_CAMPAIGN_INACTIVE'];

async function run(mutate = () => {}, options = {}) {
  const data = structuredClone(base);
  mutate(data);
  const provider = createFixtureProvider(data, { profile });
  const result = await checkNetwork({ provider, profile, includeServices: false, ...options });
  return { result, campaign: result.findings.filter(f => CODES.includes(f.code)) };
}

test('an active campaign before expiresAt reports VOUCHER_CAMPAIGN_ACTIVE with its end date', async () => {
  const { result, campaign } = await run();
  assert.deepEqual(campaign.map(f => [f.code, f.confidence]), [['VOUCHER_CAMPAIGN_ACTIVE', 'confirmed']]);
  assert.match(campaign[0].summary, /until 2027-02-28T/);
  assert.equal(result.data.voucherCampaign.firstActiveBlock, '448897');
});

test('an active campaign past expiresAt reports VOUCHER_CAMPAIGN_EXPIRED', async () => {
  const { campaign } = await run(data => { data.chain.timestampMs = 1803826260000; });
  assert.deepEqual(campaign.map(f => f.code), ['VOUCHER_CAMPAIGN_EXPIRED']);
});

test('a closed campaign reports VOUCHER_CAMPAIGN_CLOSED with its reason, despite a Cutoff value', async () => {
  const { campaign } = await run(data => {
    data.chain.campaign = { status: 'closed', closeReason: 'Expired', instruments: [] };
  });
  assert.equal(campaign.length, 1);
  assert.equal(campaign[0].code, 'VOUCHER_CAMPAIGN_CLOSED');
  assert.match(campaign[0].summary, /Expired/);
});

test('a never-enabled campaign reports VOUCHER_CAMPAIGN_INACTIVE', async () => {
  const { campaign } = await run(data => { data.chain.campaign = { status: 'never_enabled' }; });
  assert.deepEqual(campaign.map(f => f.code), ['VOUCHER_CAMPAIGN_INACTIVE']);
});

test('an unreadable campaign gives no campaign finding and never falls back to Cutoff', async () => {
  const { result, campaign } = await run(data => { delete data.chain.campaign; });
  assert.deepEqual(campaign, []);
  assert.equal(result.data.voucherCampaign, undefined);
  const light = await run(data => { delete data.chain.campaign; }, { light: true });
  assert.deepEqual(light.campaign, []);
});

test('light mode reports the variant with likely confidence', async () => {
  const { campaign } = await run(() => {}, { light: true });
  assert.deepEqual(campaign.map(f => [f.code, f.confidence]), [['VOUCHER_CAMPAIGN_ACTIVE', 'likely']]);
});

test('a pinned voucher asset missing from the campaign instruments is flagged', async () => {
  const { result } = await run(data => { data.chain.campaign.instruments = ['0x' + 'ab'.repeat(32)]; });
  assert.ok(result.findings.some(f => f.code === 'VOUCHER_ASSET_PIN_MISMATCH' && f.severity === 'warn'));
});

test('the light-path decoder maps the variant byte and treats an absent value as never enabled', () => {
  assert.equal(campaignStatusFromRaw(null), 'never_enabled');
  assert.equal(campaignStatusFromRaw('0x00'), 'never_enabled');
  assert.equal(campaignStatusFromRaw('0x01aabb'), 'active');
  assert.equal(campaignStatusFromRaw('0x02'), 'closed');
  assert.equal(campaignStatusFromRaw('0x07'), null);
});
