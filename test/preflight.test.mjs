import test from 'node:test';
import assert from 'node:assert/strict';
import { assessPreflight } from '../src/checks/preflight.mjs';
import { buildReport, exitCodeForReport } from '../src/model.mjs';

const wallet = (spendable = 100n, free = spendable) => ({ getWalletState: async () => ({ spendable, free }),
  getExistentialDeposit: async () => 10n, getFeeQuote: async () => 0n });
const offer = (over = {}) => ({ estimatedEscrowRaw: '50', openFeeRaw: '10', tariff: { kind: 'envelope_bound' },
  admission: 'passes_sampled_chain_checks', serviceReadiness: 'unverified', ...over });
const exit = result => exitCodeForReport(buildReport({ command: 'preflight', network: 'testnet', ...result }));

test('mixed definitive rejections block even though no single reason covers every candidate', async () => {
  const offers = [
    offer({ admission: 'blocked', slug: 'admission' }),
    offer({ estimatedEscrowRaw: '95', slug: 'wallet' }),
    offer({ estimatedEscrowRaw: '60', slug: 'budget' }),
  ];
  const result = await assessPreflight({ provider: wallet(), address: 'sample', offers, budgetFlop: '0.000000000000000065' });
  const pre = result.data.preflight;
  assert.equal(pre.status, 'blocked');
  assert.deepEqual(pre.blockReasons, ['every_candidate_rejected']);
  assert.deepEqual(pre.candidates.map(row => row.rejectedBy), [['admission'], ['wallet', 'budget'], ['budget']]);
  assert.deepEqual(pre.rejections, { admission: 1, wallet: 1, recovery: 0, budget: 2 });
  assert.equal(exit(result), 1);
  assert.match(result.findings[0].summary, /3 rejected \(admission 1, wallet 1, recovery 0, budget 2/);
});

test('one unresolved candidate keeps the outcome inconclusive rather than blocked', async () => {
  const offers = [offer({ admission: 'blocked' }), offer({ admission: 'unverified' })];
  const result = await assessPreflight({ provider: wallet(), address: 'sample', offers });
  assert.equal(result.data.preflight.status, 'inconclusive');
  assert.equal(result.data.preflight.candidates[1].verdict, 'unresolved');
  assert.match(result.findings[0].summary, /lack sampled admission/);
  assert.equal(exit(result), 0);
  assert.equal(exitCodeForReport(buildReport({ command: 'preflight', network: 'testnet', ...result }), { strict: true }), 1);
});

test('unknown admission and a missing fee quote stay unresolved, never qualified', async () => {
  const result = await assessPreflight({ provider: wallet(), address: 'sample',
    offers: [offer({ admission: 'unverified' }), offer({ openFeeRaw: null })] });
  assert.equal(result.data.preflight.status, 'inconclusive');
  assert.deepEqual(result.data.preflight.candidates.map(row => row.verdict), ['unresolved', 'unresolved']);
  assert.match(result.findings[0].summary, /sampled admission, the opening fee quote/);
});

test('a wallet or existential deposit read failure is a fatal error, not a successful exit', async () => {
  for (const provider of [
    { getWalletState: async () => { throw new Error('socket closed'); }, getExistentialDeposit: async () => 10n },
    { getWalletState: async () => ({ spendable: 100n, free: 100n }), getExistentialDeposit: async () => { throw new Error('x'); } },
    { getWalletState: async () => null, getExistentialDeposit: async () => 10n },
  ]) {
    const result = await assessPreflight({ provider, address: 'sample', offers: [offer()] });
    assert.equal(result.data.preflight.status, 'inconclusive');
    assert.ok(result.errors.length >= 1 && result.errors.every(error => error.fatal && error.origin === 'unknown'));
    assert.equal(exit(result), 3);
    assert.match(result.findings[0].summary, /could not be read/);
  }
});

test('a genuinely affordable candidate is reported among rejected ones, cheapest first', async () => {
  const offers = [offer({ admission: 'blocked', estimatedEscrowRaw: '5' }), offer({ estimatedEscrowRaw: '70', slug: 'b' }),
    offer({ estimatedEscrowRaw: '40', slug: 'a' })];
  const result = await assessPreflight({ provider: wallet(), address: 'sample', offers, budgetFlop: '0.0000000000000001' });
  const pre = result.data.preflight;
  assert.equal(pre.status, 'scenario_within_wallet');
  assert.equal(pre.cheapestTotalRaw, '50');
  assert.deepEqual([pre.qualifiedCount, pre.rejectedCount, pre.unresolvedCount], [2, 1, 0]);
  assert.equal(exit(result), 0);
});

test('estimate mode honours the budget when choosing the cheapest candidate', async () => {
  const offers = [offer({ estimatedEscrowRaw: '500' }), offer({ estimatedEscrowRaw: '40' })];
  const within = await assessPreflight({ provider: {}, offers, budgetFlop: '0.0000000000000001' });
  assert.equal(within.data.preflight.status, 'scenario_estimated');
  assert.equal(within.data.preflight.cheapestTotalRaw, '50');
  const over = await assessPreflight({ provider: {}, offers, budgetFlop: '0.00000000000000003' });
  assert.equal(over.data.preflight.status, 'blocked');
  assert.deepEqual(over.data.preflight.blockReasons, ['every_candidate_rejected', 'budget_cannot_cover_any_candidate']);
  assert.equal(over.findings[0].origin, 'configuration');
});

test('escrow alone above free balance less the existential deposit is a definitive wallet rejection', async () => {
  const result = await assessPreflight({ provider: wallet(100n, 100n), address: 'sample',
    offers: [offer({ estimatedEscrowRaw: '95', openFeeRaw: null })] });
  assert.deepEqual(result.data.preflight.candidates[0].rejectedBy, ['wallet']);
  assert.equal(result.data.preflight.status, 'blocked');
});

const quoting = (quotes, spendable = 100n) => ({ ...wallet(spendable),
  getFeeQuote: async kind => quotes[kind] === undefined ? null : quotes[kind] });

test('a candidate the wallet can open but not recover is rejected for recovery', async () => {
  // escrow 50 + open fee 10 = 60 fits 100; plus the larger recovery quote (45) does not.
  const result = await assessPreflight({ provider: quoting({ timeout: 45n, expire_force_open: 20n }), address: 'sample', offers: [offer()] });
  const pre = result.data.preflight;
  assert.equal(pre.status, 'blocked');
  assert.deepEqual(pre.blockReasons, ['every_candidate_rejected', 'wallet_cannot_fund_recovery_for_any_candidate']);
  assert.deepEqual(pre.candidates[0].rejectedBy, ['recovery']);
  assert.equal(pre.candidates[0].walletCanCover, true);
  assert.equal(pre.candidates[0].walletCanRecover, false);
  assert.equal(pre.candidates[0].worstCaseRaw, '105');
  assert.deepEqual(pre.recoveryFee, { raw: '45', call: 'timeout', kind: 'illustrative_quote', basis: 'current_fee_multiplier', includedInWalletCheck: true,
    quoted: [{ call: 'timeout', raw: '45' }, { call: 'expire_force_open', raw: '20' }] });
  // The scenario totals never contain recovery, so the v0.5.0 meaning of `excludes` is kept.
  assert.ok(pre.excludes.includes('recovery_fees'));
  assert.match(result.findings[0].summary, /recovery 1/);
  assert.match(result.findings[0].summary, /about .* FLOP more for timeout \(illustrative quote at the current fee multiplier/);
  assert.match(result.findings[0].summary, /fees can be higher/);
  assert.equal(exit(result), 1);
});

test('recovery that fits keeps the candidate qualified and reports the worst case', async () => {
  const result = await assessPreflight({ provider: quoting({ timeout: 20n }), address: 'sample', offers: [offer()] });
  const pre = result.data.preflight;
  assert.equal(pre.status, 'scenario_within_wallet');
  assert.equal(pre.candidates[0].walletCanRecover, true);
  assert.equal(pre.cheapestWorstCaseRaw, '80');
  assert.equal(exit(result), 0);
});

test('an unquotable recovery fee never rejects but leaves a wallet candidate unresolved', async () => {
  const result = await assessPreflight({ provider: quoting({}), address: 'sample', offers: [offer()] });
  const pre = result.data.preflight;
  assert.equal(pre.status, 'inconclusive');
  assert.deepEqual(pre.candidates[0].rejectedBy, []);
  assert.equal(pre.candidates[0].verdict, 'unresolved');
  assert.equal(pre.candidates[0].walletCanRecover, null);
  assert.equal(pre.recoveryFee.kind, 'unknown');
  assert.ok(pre.excludes.includes('recovery_fees'));
  assert.match(result.findings[0].summary, /lack the recovery fee quote/);
  assert.match(result.findings[0].summary, /Recovery fees could not be quoted, so no candidate can qualify/);
  // Estimate mode never needs the recovery quote.
  const estimate = await assessPreflight({ provider: { getFeeQuote: async () => null }, offers: [offer()] });
  assert.equal(estimate.data.preflight.status, 'scenario_estimated');
});

test('a failing recovery quote read is tolerated like a missing one', async () => {
  const provider = { ...wallet(), getFeeQuote: async kind => { if (kind === 'timeout') throw new Error('x'); return 30n; } };
  const result = await assessPreflight({ provider, address: 'sample', offers: [offer()] });
  assert.equal(result.data.preflight.recoveryFee.call, 'expire_force_open');
  assert.equal(result.data.preflight.candidates[0].walletCanRecover, true);
});

test('the budget compares the opening total only, not the recovery worst case', async () => {
  const result = await assessPreflight({ provider: quoting({ timeout: 20n }, 1000n), address: 'sample', offers: [offer()],
    budgetFlop: '0.00000000000000006' });
  assert.equal(result.data.preflight.candidates[0].budgetCanCover, true);
  assert.equal(result.data.preflight.status, 'scenario_within_wallet');
});

test('a fee-dominated scenario warns with the escrow share, a balanced one does not', async () => {
  const dominated = await assessPreflight({ provider: {}, offers: [offer({ estimatedEscrowRaw: '1', openFeeRaw: '999' })] });
  const warn = dominated.findings.find(item => item.code === 'PREFLIGHT_FEE_DOMINATED');
  assert.ok(warn);
  assert.equal(warn.severity, 'warn');
  assert.equal(dominated.data.preflight.candidates[0].escrowShareOfTotal, '0.001000');
  assert.match(warn.summary, /Only 0\.1000% of the lowest modeled one-turn cost/);
  const balanced = await assessPreflight({ provider: {}, offers: [offer()] });
  assert.equal(balanced.data.preflight.candidates[0].escrowShareOfTotal, '0.833333');
  assert.ok(!balanced.findings.some(item => item.code === 'PREFLIGHT_FEE_DOMINATED'));
});

test('fee domination is still reported when the wallet rejects every candidate', async () => {
  const result = await assessPreflight({ provider: wallet(5n), address: 'sample',
    offers: [offer({ estimatedEscrowRaw: '1', openFeeRaw: '50' })] });
  assert.equal(result.data.preflight.status, 'blocked');
  assert.ok(result.findings.some(item => item.code === 'PREFLIGHT_FEE_DOMINATED'));
});
