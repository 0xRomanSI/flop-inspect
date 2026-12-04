// Paid inference preflight and wallet-independent cost estimate.
//
// Congestion and affordability are kept apart: a high fee multiplier raises the quoted opening fee,
// which is already part of each candidate's total, so it never blocks on its own. Only findings that
// make finalized chain state untrustworthy, an unsupported runtime, or a definitive per-candidate
// failure block.
//
// Every total is a scenario estimate: an escrow bound conditional on one reference request plus an
// illustrative opening-fee quote. Neither is a guarantee for a later signed transaction, and no status
// or exit code of this command authorizes spending.

import { finding } from '../model.mjs';
import { formatFlop, toPlanck } from '../format.mjs';

const BLOCKING_NETWORK_CODES = new Set(['RPC_UNAVAILABLE', 'GENESIS_MISMATCH', 'FINALITY_LAG_HIGH', 'HEAD_TIMESTAMP_STALE']);
const CONGESTION = { FEE_CONGESTION_HIGH: 'high', FEE_LEVEL_ELEVATED: 'elevated', FEE_LEVEL_NORMAL: 'normal' };
const MAX_CANDIDATES = 12;

export async function assessPreflight({ provider, address = null, offers = [], budgetFlop = null, networkFindings = [], runtimeGate = null }) {
  const mode = address ? 'wallet' : 'estimate';
  const budget = budgetFlop == null ? null : toPlanck(budgetFlop);
  const errors = [];
  // In wallet mode the wallet and the existential deposit are required reads: a failure is reported
  // as a fatal source error (exit 3), never folded into an inconclusive warning.
  const read = async (source, run) => {
    try {
      const value = await run();
      if (value === null || value === undefined) throw new Error('empty');
      return value;
    } catch {
      errors.push({ source, fatal: true, origin: 'unknown',
        message: source === 'walletState' ? 'The finalized wallet state could not be read.'
          : 'The existential deposit could not be read.' });
      return null;
    }
  };
  const [wallet, deposit] = address ? await Promise.all([
    read('walletState', () => provider.getWalletState(address)),
    read('existentialDeposit', () => provider.getExistentialDeposit()),
  ]) : [null, null];

  const candidates = offers.slice(0, MAX_CANDIDATES).map(offer => {
    const escrow = BigInt(offer.estimatedEscrowRaw);
    const signedMinimum = offer.signedMinEscrowRaw == null ? escrow : BigInt(offer.signedMinEscrowRaw);
    const fee = offer.openFeeRaw == null ? null : BigInt(offer.openFeeRaw);
    const total = fee === null ? null : escrow + fee;
    const tariffKnown = offer.tariff?.kind === 'envelope_bound';
    // false = cannot cover the modeled scenario; null = not decidable from the evidence read. The basis
    // says whether even the signed minimum is out of reach (proven for this offer) or only the modeled
    // conservative escrow is (a smaller request might still fit).
    const shortfall = limit => signedMinimum > limit ? 'signed_minimum' : 'modeled_escrow';
    let walletCanCover = null;
    let walletShortfallBasis = null;
    if (wallet) {
      const free = deposit === null ? null : wallet.free - deposit;
      const room = free === null || wallet.spendable < free ? wallet.spendable : free;
      if (escrow > wallet.spendable || (deposit !== null && escrow + deposit > wallet.free)) {
        walletCanCover = false;
        walletShortfallBasis = shortfall(room);
      } else if (total !== null && deposit !== null) {
        walletCanCover = total <= wallet.spendable && total + deposit <= wallet.free;
        if (!walletCanCover) walletShortfallBasis = 'modeled_escrow_plus_fee';
      }
    }
    const budgetCanCover = budget === null ? null : escrow > budget ? false : total !== null ? total <= budget : null;
    const budgetShortfallBasis = budgetCanCover !== false ? null : escrow > budget ? shortfall(budget) : 'modeled_escrow_plus_fee';
    const rejectedBy = [
      ...(offer.admission === 'blocked' ? ['admission'] : []),
      ...(walletCanCover === false ? ['wallet'] : []),
      ...(budgetCanCover === false ? ['budget'] : []),
    ];
    const complete = offer.admission === 'passes_sampled_chain_checks' && tariffKnown && total !== null;
    const qualified = !rejectedBy.length && complete && (mode === 'estimate' || walletCanCover === true) &&
      (budget === null || budgetCanCover === true);
    return {
      miner: offer.miner, modelHash: offer.modelHash, slug: offer.slug ?? null, admission: offer.admission,
      escrowRaw: String(escrow), escrowFlop: formatFlop(escrow, 6),
      // The escrow bound holds for the reference request only; the fee is a separate illustrative quote.
      escrowKind: tariffKnown ? 'conditional_envelope_bound' : 'signed_minimum_only',
      signedMinEscrowRaw: String(signedMinimum),
      openFeeRaw: offer.openFeeRaw, openFeeKind: fee === null ? 'unknown' : 'illustrative_quote',
      totalRaw: total?.toString() ?? null, totalFlop: total === null ? null : formatFlop(total, 6),
      totalKind: total === null ? 'unknown' : 'scenario_estimate',
      totalBasis: total === null ? null : tariffKnown ? 'envelope_bound_escrow_plus_illustrative_fee'
        : 'signed_minimum_escrow_plus_illustrative_fee',
      tariffEstimateAvailable: tariffKnown,
      walletCanCover, walletShortfallBasis, budgetCanCover, budgetShortfallBasis, serviceReadiness: offer.serviceReadiness,
      // rejected: at least one definitive failure; qualified: complete and covered; unresolved: neither.
      verdict: rejectedBy.length ? 'rejected' : qualified ? 'qualified' : 'unresolved', rejectedBy,
    };
  });

  const blockingNetwork = networkFindings.filter(item => item.severity === 'fail' && BLOCKING_NETWORK_CODES.has(item.code))
    .map(item => item.code);
  const congestion = networkFindings.map(item => CONGESTION[item.code]).find(Boolean) ?? null;
  const runtimeUnsupported = runtimeGate?.status === 'unsupported' || offers.some(offer => offer.runtimeSupported === false);
  const chainBlocked = blockingNetwork.length > 0 || runtimeUnsupported;
  const blockReasons = [...blockingNetwork.map(code => `network:${code}`),
    ...(runtimeUnsupported ? ['runtime_unsupported_by_sdk'] : [])];
  const tally = reason => candidates.filter(row => row.rejectedBy.includes(reason)).length;
  const rejections = { admission: tally('admission'), wallet: tally('wallet'), budget: tally('budget') };
  const rejected = candidates.filter(row => row.verdict === 'rejected');
  const qualified = candidates.filter(row => row.verdict === 'qualified');
  const unresolved = candidates.filter(row => row.verdict === 'unresolved');
  // Each candidate is judged on its own: a set is blocked when every candidate fails at least one
  // definitive gate, even when the reasons differ between candidates.
  if (candidates.length && rejected.length === candidates.length) {
    blockReasons.push('every_candidate_rejected');
    for (const [reason, n] of Object.entries(rejections)) if (n === candidates.length) {
      // "cannot cover any" only when even every signed minimum is out of reach; otherwise only the
      // modeled conservative escrow is, which does not prove that no session could be funded.
      const proven = key => candidates.every(row => row[key] === 'signed_minimum');
      blockReasons.push({ admission: 'all_candidates_fail_admission',
        wallet: proven('walletShortfallBasis') ? 'wallet_cannot_cover_any_candidate' : 'wallet_below_modeled_scenario_for_every_candidate',
        budget: proven('budgetShortfallBasis') ? 'budget_cannot_cover_any_candidate' : 'budget_below_modeled_scenario_for_every_candidate',
      }[reason]);
    }
  }
  const walletReadFailed = mode === 'wallet' && (!wallet || deposit === null);

  let status;
  if (blockReasons.length) status = 'blocked';
  else if (walletReadFailed) status = 'inconclusive';
  else if (qualified.length) status = mode === 'estimate' ? 'scenario_estimated' : 'scenario_within_wallet';
  else status = 'inconclusive';
  const cheapest = [...qualified]
    .sort((a, b) => BigInt(a.totalRaw) < BigInt(b.totalRaw) ? -1 : BigInt(a.totalRaw) > BigInt(b.totalRaw) ? 1 : 0)[0] ?? null;

  const breakdown = `${candidates.length} candidate(s): ${qualified.length} qualified, ${rejected.length} rejected` +
    `${rejected.length ? ` (admission ${rejections.admission}, wallet ${rejections.wallet}, budget ${rejections.budget}; a candidate can fail several)` : ''}, ${unresolved.length} unresolved.`;
  const missing = [
    ...(unresolved.some(row => row.admission !== 'passes_sampled_chain_checks') ? ['sampled admission'] : []),
    ...(unresolved.some(row => !row.tariffEstimateAvailable) ? ['the tariff bound'] : []),
    ...(unresolved.some(row => row.totalRaw === null) ? ['the opening fee quote'] : []),
    ...(mode === 'wallet' && unresolved.some(row => row.walletCanCover === null) ? ['wallet coverage'] : []),
    ...(budget !== null && unresolved.some(row => row.budgetCanCover === null) ? ['budget coverage'] : []),
  ];
  const spec = {
    blocked: ['PREFLIGHT_BLOCKED', 'fail', 'likely', 'Paid inference preflight found a blocking condition',
      `Blocking: ${blockReasons.join(', ')}. ${chainBlocked ? '' : breakdown}`],
    scenario_estimated: ['PREFLIGHT_COST_ESTIMATE', 'info', 'likely', 'One-turn scenario cost estimated without a wallet',
      cheapest ? `Lowest scenario estimate: ${cheapest.totalFlop} FLOP, made of an escrow bound of ${cheapest.escrowFlop} FLOP for the reference request and an illustrative opening-fee quote, on ${cheapest.slug ?? cheapest.modelHash}${budget !== null ? ' within the budget' : ''}. It is neither an upper nor a lower bound for a real session. ${breakdown}` : ''],
    scenario_within_wallet: ['PREFLIGHT_ESTIMATED_AFFORDABLE', 'info', 'likely', 'A sampled candidate fits the modeled scenario',
      `${qualified.length} candidate(s) fit the wallet${budget !== null ? ' and budget' : ''} in the modeled scenario; the lowest scenario estimate is ${cheapest?.totalFlop} FLOP. This is not an authorization to spend. ${breakdown}`],
    inconclusive: ['PREFLIGHT_INCONCLUSIVE', 'warn', 'unknown', 'Paid inference cost or readiness remains unconfirmed',
      walletReadFailed ? 'The wallet state or existential deposit could not be read, so affordability is undetermined.'
        : !candidates.length ? 'No candidate offer was available to evaluate.'
          : `No candidate is both complete and covered. ${breakdown} Unresolved candidates lack ${missing.join(', ') || 'a complete estimate'}.`],
  }[status];
  const findings = [finding({
    code: spec[0], category: 'preflight', severity: spec[1], confidence: spec[2], title: spec[3],
    // Only the caller's own budget and wallet are configuration; admission and chain blocks are not attributed.
    origin: status === 'blocked' ? (runtimeUnsupported ? 'compatibility'
      : !chainBlocked && rejections.admission === 0 ? 'configuration' : 'unknown')
      : status === 'inconclusive' ? 'unknown' : null,
    summary: `${spec[4]} Settlement and recovery fees, endpoint admission, available capacity and delivery remain separate.`,
    evidence: { candidates: candidates.length, qualified: qualified.length, rejected: rejected.length,
      unresolved: unresolved.length, rejections },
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
      // No preflight status or exit code authorizes a payment or a signature.
      spendAuthorization: 'none',
      runtimeGate: runtimeGate ?? null,
      spendableRaw: wallet?.spendable?.toString() ?? null, existentialDepositRaw: deposit?.toString() ?? null,
      chainBlocked, blockReasons, feeCongestion: congestion,
      candidateCount: candidates.length, qualifiedCount: qualified.length, rejectedCount: rejected.length,
      unresolvedCount: unresolved.length, rejections,
      cheapestTotalRaw: cheapest?.totalRaw ?? null, cheapestTotalKind: cheapest?.totalKind ?? null,
      excludes: ['settlement_fees', 'recovery_fees', 'multi_turn_sessions', 'endpoint_admission', 'capacity'],
      candidates,
    } },
    errors,
  };
}
