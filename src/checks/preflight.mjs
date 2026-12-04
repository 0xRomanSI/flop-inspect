// Paid inference preflight and wallet-independent cost estimate.
//
// Congestion and affordability are kept apart: a high fee multiplier raises the quoted opening fee,
// which is already part of each candidate's total, so it never blocks on its own. Only findings that
// make finalized chain state untrustworthy block.

import { finding } from '../model.mjs';
import { formatFlop, toPlanck } from '../format.mjs';

const BLOCKING_NETWORK_CODES = new Set(['RPC_UNAVAILABLE', 'GENESIS_MISMATCH', 'FINALITY_LAG_HIGH', 'HEAD_TIMESTAMP_STALE']);
const CONGESTION = { FEE_CONGESTION_HIGH: 'high', FEE_LEVEL_ELEVATED: 'elevated', FEE_LEVEL_NORMAL: 'normal' };
const MAX_CANDIDATES = 12;

export async function assessPreflight({ provider, address = null, offers = [], budgetFlop = null, networkFindings = [] }) {
  const mode = address ? 'wallet' : 'estimate';
  const budget = budgetFlop == null ? null : toPlanck(budgetFlop);
  const [wallet, deposit] = address ? await Promise.all([
    provider.getWalletState(address).catch(() => null),
    provider.getExistentialDeposit().catch(() => null),
  ]) : [null, null];

  const candidates = offers.slice(0, MAX_CANDIDATES).map(offer => {
    const escrow = BigInt(offer.estimatedEscrowRaw);
    const fee = offer.openFeeRaw == null ? null : BigInt(offer.openFeeRaw);
    const total = fee === null ? null : escrow + fee;
    const tariffKnown = offer.tariff?.kind === 'upper_bound';
    const walletCanCover = !wallet ? null : escrow > wallet.spendable ? false
      : total !== null && deposit !== null ? total <= wallet.spendable && total + deposit <= wallet.free : null;
    const budgetCanCover = budget === null ? null : escrow > budget ? false : total !== null ? total <= budget : null;
    return {
      miner: offer.miner, modelHash: offer.modelHash, slug: offer.slug ?? null, admission: offer.admission,
      escrowRaw: String(escrow), escrowFlop: formatFlop(escrow, 6),
      // An upper bound only when both the tariff bound and the fee quote are known.
      escrowKind: tariffKnown ? 'upper_bound' : 'signed_minimum_only',
      openFeeRaw: offer.openFeeRaw, openFeeKind: fee === null ? 'unknown' : 'illustrative_quote',
      totalRaw: total?.toString() ?? null, totalFlop: total === null ? null : formatFlop(total, 6),
      totalKind: total === null ? 'unknown' : tariffKnown ? 'upper_bound' : 'lower_bound',
      tariffEstimateAvailable: tariffKnown,
      walletCanCover, budgetCanCover, serviceReadiness: offer.serviceReadiness,
    };
  });

  const blockingNetwork = networkFindings.filter(item => item.severity === 'fail' && BLOCKING_NETWORK_CODES.has(item.code))
    .map(item => item.code);
  const congestion = networkFindings.map(item => CONGESTION[item.code]).find(Boolean) ?? null;
  const chainBlocked = blockingNetwork.length > 0;
  const blockReasons = [...blockingNetwork.map(code => `network:${code}`)];
  if (candidates.length && candidates.every(row => row.admission === 'blocked')) blockReasons.push('all_candidates_fail_admission');
  if (candidates.length && candidates.every(row => row.walletCanCover === false)) blockReasons.push('wallet_cannot_cover_any_candidate');
  if (candidates.length && candidates.every(row => row.budgetCanCover === false)) blockReasons.push('budget_cannot_cover_any_candidate');
  const usable = row => row.admission === 'passes_sampled_chain_checks' && row.tariffEstimateAvailable && row.totalRaw !== null;
  const estimated = candidates.filter(usable);
  const affordable = estimated.filter(row => (mode === 'estimate' || row.walletCanCover === true) &&
    (budget === null || row.budgetCanCover === true));

  let status;
  if (blockReasons.length) status = 'blocked';
  else if (mode === 'estimate') status = estimated.length ? 'estimated' : 'inconclusive';
  else status = affordable.length ? 'estimated_affordable' : 'inconclusive';
  const cheapest = [...(mode === 'estimate' ? estimated : affordable)]
    .sort((a, b) => BigInt(a.totalRaw) < BigInt(b.totalRaw) ? -1 : BigInt(a.totalRaw) > BigInt(b.totalRaw) ? 1 : 0)[0] ?? null;

  const spec = {
    blocked: ['PREFLIGHT_BLOCKED', 'fail', 'likely', 'Paid inference preflight found a blocking condition',
      `Blocking: ${blockReasons.join(', ')}.`],
    estimated: ['PREFLIGHT_COST_ESTIMATE', 'info', 'likely', 'One-turn cost estimated without a wallet',
      cheapest ? `Lowest upper bound: ${cheapest.totalFlop} FLOP (escrow ${cheapest.escrowFlop} plus an illustrative opening fee) on ${cheapest.slug ?? cheapest.modelHash}. ${estimated.length} of ${candidates.length} candidate(s) have a complete estimate.` : ''],
    estimated_affordable: ['PREFLIGHT_ESTIMATED_AFFORDABLE', 'info', 'likely', 'A sampled candidate fits the opening estimate',
      `${affordable.length} candidate(s) fit the wallet${budget !== null ? ' and budget' : ''}; the lowest upper bound is ${cheapest?.totalFlop} FLOP.`],
    inconclusive: ['PREFLIGHT_INCONCLUSIVE', 'warn', 'unknown', 'Paid inference cost or readiness remains unconfirmed',
      'No candidate has a complete estimate: admission, the tariff bound or the opening fee quote is missing.'],
  }[status];
  const findings = [finding({
    code: spec[0], category: 'preflight', severity: spec[1], confidence: spec[2], title: spec[3],
    summary: `${spec[4]} Settlement and recovery fees, endpoint admission, available capacity and delivery remain separate.`,
    recommendations: status === 'inconclusive'
      ? ['Check runtime, catalog pricing and quote availability. Recheck fresh offers immediately before any spending decision.'] : [],
  })];
  if (congestion === 'high' || congestion === 'elevated') {
    findings.push(finding({
      code: 'PREFLIGHT_FEES_CONGESTED', category: 'preflight', severity: 'info', confidence: 'confirmed', origin: 'upstream',
      title: 'Fee congestion is priced into the opening fee quote',
      summary: `The fee multiplier is ${congestion}. Each candidate's opening fee is quoted at the current multiplier, so congestion raises the total but is not a block on its own. Recovery and settlement fees rise too.`,
    }));
  }
  return {
    findings,
    data: { preflight: {
      mode, status, address, budgetRaw: budget?.toString() ?? null,
      spendableRaw: wallet?.spendable?.toString() ?? null, existentialDepositRaw: deposit?.toString() ?? null,
      chainBlocked, blockReasons, feeCongestion: congestion,
      cheapestTotalRaw: cheapest?.totalRaw ?? null, cheapestTotalKind: cheapest?.totalKind ?? null,
      excludes: ['settlement_fees', 'recovery_fees', 'multi_turn_sessions', 'endpoint_admission', 'capacity'],
      candidates,
    } },
    errors: [],
  };
}
