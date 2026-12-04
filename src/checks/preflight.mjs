import { finding } from '../model.mjs';
import { toPlanck } from '../format.mjs';

export async function assessPreflight({ provider, address, offers = [], budgetFlop, networkFindings = [] }) {
  const budget = budgetFlop == null ? null : toPlanck(budgetFlop);
  const [wallet, deposit] = await Promise.all([
    provider.getWalletState(address).catch(() => null),
    provider.getExistentialDeposit().catch(() => null),
  ]);
  const candidates = offers.slice(0, 12).map(offer => {
    const escrow = BigInt(offer.estimatedEscrowRaw);
    const fee = offer.openFeeRaw == null ? null : BigInt(offer.openFeeRaw);
    const total = fee === null ? null : escrow + fee;
    const walletCanCover = wallet && escrow > wallet.spendable ? false
      : wallet && total !== null && deposit !== null
        ? total <= wallet.spendable && total + deposit <= wallet.free : null;
    const budgetCanCover = budget !== null && escrow > budget ? false
      : budget !== null && total !== null ? total <= budget : null;
    return { miner: offer.miner, modelHash: offer.modelHash, admission: offer.admission,
      escrowRaw: String(escrow), openFeeRaw: offer.openFeeRaw, totalRaw: total?.toString() ?? null,
      tariffEstimateAvailable: offer.tariffEstimateRaw != null,
      walletCanCover, budgetCanCover, serviceReadiness: offer.serviceReadiness };
  });
  const chainBlocked = networkFindings.some(item => item.severity === 'fail');
  const unaffordable = candidates.length > 0 && candidates.every(row =>
    row.walletCanCover === false || row.budgetCanCover === false || row.admission === 'blocked');
  const estimatedAffordable = !chainBlocked && candidates.some(row =>
    row.admission === 'passes_sampled_chain_checks' && row.tariffEstimateAvailable &&
    row.walletCanCover === true && row.budgetCanCover === true);
  const status = chainBlocked || unaffordable ? 'blocked' : estimatedAffordable ? 'estimated_affordable' : 'inconclusive';
  return {
    findings: [finding({
      code: { blocked: 'PREFLIGHT_BLOCKED', estimated_affordable: 'PREFLIGHT_ESTIMATED_AFFORDABLE',
        inconclusive: 'PREFLIGHT_INCONCLUSIVE' }[status],
      category: 'preflight', severity: status === 'blocked' ? 'fail' : status === 'inconclusive' ? 'warn' : 'info',
      confidence: status === 'inconclusive' ? 'unknown' : 'likely',
      title: { blocked: 'Paid inference preflight found a blocking condition',
        estimated_affordable: 'A sampled candidate fits the opening estimate',
        inconclusive: 'Paid inference readiness remains unconfirmed' }[status],
      summary: 'The estimate combines one-turn escrow and an illustrative opening fee. Settlement and recovery fees, endpoint admission, available capacity and delivery remain separate.',
      recommendations: status === 'inconclusive'
        ? ['Check wallet, runtime, budget and quote availability. Recheck fresh offers immediately before making any spending decision.'] : [],
    })],
    data: { preflight: { status, address, budgetRaw: budget?.toString() ?? null,
      spendableRaw: wallet?.spendable?.toString() ?? null, existentialDepositRaw: deposit?.toString() ?? null,
      chainBlocked, candidates } },
    errors: [],
  };
}
