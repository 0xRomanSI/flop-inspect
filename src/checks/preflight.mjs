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
//
// Recovery: a channel the miner never serves is returned only by a recovery call that the agent pays
// while the escrow is still held. The modeled opening is a signed-offer open
// (`openChannelWithOffer` / `openChannelWithProfiledOffer`, SDK 0.16.0 `offerOpenCall`), which creates
// the channel in `Open`; its unserved-path recovery is `computeChannel.timeout`. `expireForceOpen`
// recovers a force-opened channel in `PendingAck`, a different opening that is not modeled, so its quote
// is informative only and never stands in for the timeout quote. A wallet that can open but not recover
// can lock its escrow, so in wallet mode a candidate whose total plus the required recovery quote
// exceeds the wallet is rejected, and one whose required quote is unknown stays unresolved. The quote is
// taken at the current fee multiplier; recovery becomes possible only after the channel's deadline, when
// fees can be higher. The budget still compares the opening total only: recovery is spent only on failure.

import { finding } from '../model.mjs';
import { formatFlop, toPlanck } from '../format.mjs';

const BLOCKING_NETWORK_CODES = new Set(['RPC_UNAVAILABLE', 'GENESIS_MISMATCH', 'FINALITY_LAG_HIGH', 'HEAD_TIMESTAMP_STALE']);
const CONGESTION = { FEE_CONGESTION_HIGH: 'high', FEE_LEVEL_ELEVATED: 'elevated', FEE_LEVEL_NORMAL: 'normal' };
const MAX_CANDIDATES = 12;
// Recovery calls are weighed by call, not by channel state, so a zero channel ID suffices for a quote.
const QUOTE_CHANNEL = '0x' + '00'.repeat(32);
const RECOVERY_CALLS = ['timeout', 'expire_force_open'];
/** Recovery calls required by the modeled opening, keyed by the opening call kind. */
export const REQUIRED_RECOVERY = Object.freeze({ signed_offer_open: Object.freeze(['timeout']) });
const MODELED_OPENING = 'signed_offer_open';
const SHARE_SCALE = 1_000_000n;

/**
 * Quote every recovery call, keeping each read's status, and price the recovery the modeled opening
 * requires. `raw` is the largest required quote, and null when any required quote is unknown: a quote
 * for another call never substitutes for it.
 */
export async function quoteRecoveryFee(provider, { opening = MODELED_OPENING } = {}) {
  const required = REQUIRED_RECOVERY[opening] ?? RECOVERY_CALLS;
  let block = null;
  try {
    const snap = await provider?.getDeepSnapshot?.();
    if (snap?.finalizedNumber !== undefined && snap?.finalizedNumber !== null) block = String(snap.finalizedNumber);
  } catch { /* the observation block stays unknown */ }
  const reads = typeof provider?.getFeeQuote === 'function'
    ? await Promise.allSettled(RECOVERY_CALLS.map(kind => provider.getFeeQuote(kind, QUOTE_CHANNEL)))
    : RECOVERY_CALLS.map(() => ({ status: 'rejected' }));
  const calls = RECOVERY_CALLS.map((call, index) => {
    const read = reads[index];
    const ok = read.status === 'fulfilled' && read.value !== null && read.value !== undefined;
    return { call, required: required.includes(call),
      status: ok ? 'quoted' : read.status === 'fulfilled' ? 'unavailable' : 'read_failed',
      raw: ok ? BigInt(read.value) : null, block: ok ? block : null };
  });
  const needed = calls.filter(row => row.required);
  const complete = needed.length > 0 && needed.every(row => row.raw !== null);
  const top = complete ? needed.reduce((max, row) => max === null || row.raw > max.raw ? row : max, null) : null;
  return {
    raw: top?.raw ?? null, call: top?.call ?? null, opening, requiredCalls: [...required], complete, block,
    missingRequired: needed.filter(row => row.raw === null).map(row => row.call),
    calls: calls.map(row => ({ ...row, raw: row.raw === null ? null : row.raw.toString() })),
    // Kept for v0.6.x readers: the calls that returned a quote.
    quoted: calls.filter(row => row.raw !== null).map(row => ({ call: row.call, raw: row.raw.toString() })),
  };
}

/** Escrow as a share of escrow plus opening fee, six decimals. Only settled escrow can earn vouchers. */
export function escrowShare(escrow, total) {
  if (total === null || total <= 0n) return null;
  const scaled = (escrow * SHARE_SCALE) / total;
  return `${scaled / SHARE_SCALE}.${String(scaled % SHARE_SCALE).padStart(6, '0')}`;
}

export async function assessPreflight({ provider, address = null, offers = [], budgetFlop = null, networkFindings = [], runtimeGate = null,
  feeMultiplier = null }) {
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
  const recovery = await quoteRecoveryFee(provider);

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
    let walletCanRecover = null;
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
      if (walletCanCover === true && recovery.raw !== null) {
        const worst = total + recovery.raw;
        walletCanRecover = worst <= wallet.spendable && worst + deposit <= wallet.free;
      }
    }
    const worstCase = total === null || recovery.raw === null ? null : total + recovery.raw;
    const budgetCanCover = budget === null ? null : escrow > budget ? false : total !== null ? total <= budget : null;
    const budgetShortfallBasis = budgetCanCover !== false ? null : escrow > budget ? shortfall(budget) : 'modeled_escrow_plus_fee';
    const rejectedBy = [
      ...(offer.admission === 'blocked' ? ['admission'] : []),
      ...(walletCanCover === false ? ['wallet'] : []),
      ...(walletCanRecover === false ? ['recovery'] : []),
      ...(budgetCanCover === false ? ['budget'] : []),
    ];
    const complete = offer.admission === 'passes_sampled_chain_checks' && tariffKnown && total !== null;
    const qualified = !rejectedBy.length && complete && (mode === 'estimate' || (walletCanCover === true && walletCanRecover === true)) &&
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
      // Fees earn no vouchers: this share of the modeled opening cost is escrow, the rest is the opening fee.
      escrowShareOfTotal: escrowShare(escrow, total),
      recoveryFeeRaw: recovery.raw?.toString() ?? null, recoveryFeeKind: recovery.raw === null ? 'unknown' : 'illustrative_quote',
      worstCaseRaw: worstCase?.toString() ?? null, worstCaseFlop: worstCase === null ? null : formatFlop(worstCase, 6),
      worstCaseBasis: worstCase === null ? null : 'scenario_total_plus_required_recovery_quote',
      walletCanCover, walletCanRecover, walletShortfallBasis, budgetCanCover, budgetShortfallBasis, serviceReadiness: offer.serviceReadiness,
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
  const rejections = { admission: tally('admission'), wallet: tally('wallet'), recovery: tally('recovery'), budget: tally('budget') };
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
        recovery: 'wallet_cannot_fund_recovery_for_any_candidate',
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
    `${rejected.length ? ` (admission ${rejections.admission}, wallet ${rejections.wallet}, recovery ${rejections.recovery}, budget ${rejections.budget}; a candidate can fail several)` : ''}, ${unresolved.length} unresolved.`;
  const recoveryText = recovery.raw === null
    ? `The required recovery fee (${recovery.missingRequired.join(', ') || 'timeout'}) could not be quoted${mode === 'wallet' ? ', so no candidate can qualify' : ' and is not included'}; a quote for another recovery call does not substitute for it.`
    : `Recovering a failed signed-offer session costs about ${formatFlop(recovery.raw, 6)} FLOP more for ${recovery.call === 'timeout' ? 'timeout' : 'expireForceOpen'} (illustrative quote at finalized block ${recovery.block ?? 'unknown'} and the current fee multiplier${mode === 'wallet' ? ', included in the wallet check' : ''}); recovery is possible only after the channel's deadline, when fees can be higher.`;
  const missing = [
    ...(unresolved.some(row => row.admission !== 'passes_sampled_chain_checks') ? ['sampled admission'] : []),
    ...(unresolved.some(row => !row.tariffEstimateAvailable) ? ['the tariff bound'] : []),
    ...(unresolved.some(row => row.totalRaw === null) ? ['the opening fee quote'] : []),
    ...(mode === 'wallet' && unresolved.some(row => row.walletCanCover === null) ? ['wallet coverage'] : []),
    ...(mode === 'wallet' && unresolved.some(row => row.walletCanCover === true && row.walletCanRecover === null) ? ['the recovery fee quote'] : []),
    ...(budget !== null && unresolved.some(row => row.budgetCanCover === null) ? ['budget coverage'] : []),
  ];
  // Default client policy is reported apart from affordability: a scenario can fit the wallet while the
  // SDK's default fee ceiling would refuse the open, and the reverse.
  const feePolicy = feeMultiplier?.sdkDefaultOpenAdmission ?? 'unknown';
  const defaultClientPolicy = {
    feeCeiling: feePolicy,
    headMultiplier: feeMultiplier?.head?.multiplier ?? null, headBlock: feeMultiplier?.head?.block ?? null,
    ceiling: feeMultiplier?.sdkDefaultOpenCeiling ?? null,
    basis: 'finalized head multiplier against the default @flop-labs/sdk 0.16.0 ceiling for the finalized runtime',
  };
  const policyText = feePolicy === 'refused'
    ? ` With its default fee ceiling (${defaultClientPolicy.ceiling}x), the SDK would refuse this open now: the finalized head multiplier is ${defaultClientPolicy.headMultiplier}x.`
    : feePolicy === 'unknown' ? ' Whether the default SDK fee ceiling would admit the open is unknown.' : '';
  const spec = {
    blocked: ['PREFLIGHT_BLOCKED', 'fail', 'likely', 'Paid inference preflight found a blocking condition',
      `Blocking: ${blockReasons.join(', ')}. ${chainBlocked ? '' : breakdown}`],
    scenario_estimated: ['PREFLIGHT_COST_ESTIMATE', 'info', 'likely', 'One-turn scenario cost estimated without a wallet',
      cheapest ? `Lowest scenario estimate: ${cheapest.totalFlop} FLOP, made of an escrow bound of ${cheapest.escrowFlop} FLOP for the reference request and an illustrative opening-fee quote, on ${cheapest.slug ?? cheapest.modelHash}${budget !== null ? ' within the budget' : ''}. It is neither an upper nor a lower bound for a real session. ${breakdown}` : ''],
    scenario_within_wallet: ['PREFLIGHT_ESTIMATED_AFFORDABLE', 'info', 'likely', 'A sampled candidate fits the modeled scenario',
      `${qualified.length} candidate(s) fit the wallet${budget !== null ? ' and budget' : ''} in the modeled scenario, including the current recovery quote; the lowest scenario estimate is ${cheapest?.totalFlop} FLOP${cheapest?.worstCaseFlop ? ` (${cheapest.worstCaseFlop} FLOP if the session fails and must be recovered)` : ''}. This is not an authorization to spend. ${breakdown}`],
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
    summary: `${spec[4]} ${recoveryText}${status === 'blocked' ? '' : policyText} Settlement fees, endpoint admission, available capacity and delivery remain separate.`,
    evidence: { candidates: candidates.length, qualified: qualified.length, rejected: rejected.length,
      unresolved: unresolved.length, rejections },
    recommendations: status === 'inconclusive'
      ? ['Check runtime, catalog pricing and quote availability. Recheck fresh offers immediately before any spending decision.']
      : status === 'blocked' && rejections.recovery ? ['Do not open a channel the wallet could not recover. Wait for lower fees or a larger balance.'] : [],
  })];
  // Fee domination: compare the cheapest candidate that clears every definitive gate except, possibly,
  // the wallet. Only escrow that settles can earn vouchers, so a scenario dominated by fees is poor value.
  const valued = cheapest ?? [...candidates].filter(row => row.totalRaw !== null && !row.rejectedBy.includes('admission'))
    .sort((a, b) => BigInt(a.totalRaw) < BigInt(b.totalRaw) ? -1 : BigInt(a.totalRaw) > BigInt(b.totalRaw) ? 1 : 0)[0];
  if (valued?.escrowShareOfTotal !== null && valued?.escrowShareOfTotal !== undefined && Number(valued.escrowShareOfTotal) < 0.5) {
    const pct = (Number(valued.escrowShareOfTotal) * 100).toFixed(Number(valued.escrowShareOfTotal) < 0.01 ? 4 : 1);
    findings.push(finding({
      code: 'PREFLIGHT_FEE_DOMINATED', category: 'preflight', severity: 'warn', confidence: 'confirmed', origin: 'upstream',
      title: 'Fees dominate the modeled session cost',
      summary: `Only ${pct}% of the lowest modeled one-turn cost (${valued.totalFlop} FLOP) is escrow; the rest is the opening fee. Transaction fees earn no vouchers, and a larger escrow raises the share. The share is for the reference request only.`,
      evidence: { escrowRaw: valued.escrowRaw, openFeeRaw: valued.openFeeRaw, escrowShareOfTotal: valued.escrowShareOfTotal },
      recommendations: ['Compare the expected value of a session with its fees before spending. Lower congestion raises the share.'],
    }));
  }
  if (congestion === 'high' || congestion === 'elevated') {
    findings.push(finding({
      code: 'PREFLIGHT_FEES_CONGESTED', category: 'preflight', severity: 'info', confidence: 'confirmed', origin: 'upstream',
      title: 'Fee congestion is priced into the opening fee quote',
      summary: `The fee multiplier is ${congestion}. Each candidate's opening fee is quoted at the current multiplier, so congestion raises the total but is not a block on its own. Recovery fees rise with it${recovery.raw === null ? '' : ` (now up to ${formatFlop(recovery.raw, 6)} FLOP)`}, and miners pay higher fees to register evidence and settle.`,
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
      chainBlocked, blockReasons, feeCongestion: congestion, defaultClientPolicy,
      candidateCount: candidates.length, qualifiedCount: qualified.length, rejectedCount: rejected.length,
      unresolvedCount: unresolved.length, rejections,
      cheapestTotalRaw: cheapest?.totalRaw ?? null, cheapestTotalKind: cheapest?.totalKind ?? null,
      cheapestWorstCaseRaw: cheapest?.worstCaseRaw ?? null,
      recoveryFee: { raw: recovery.raw?.toString() ?? null, call: recovery.call, quoted: recovery.quoted,
        modeledOpening: recovery.opening, requiredCalls: recovery.requiredCalls, complete: recovery.complete,
        missingRequired: recovery.missingRequired, calls: recovery.calls, observedBlock: recovery.block,
        kind: recovery.raw === null ? 'unknown' : 'illustrative_quote', basis: recovery.raw === null ? null : 'current_fee_multiplier', includedInWalletCheck: mode === 'wallet' && recovery.raw !== null },
      // Describes the scenario totals, which never contain recovery; worstCaseRaw adds the recovery quote.
      excludes: ['settlement_fees', 'recovery_fees', 'multi_turn_sessions', 'endpoint_admission', 'capacity'],
      candidates,
    } },
    errors,
  };
}
