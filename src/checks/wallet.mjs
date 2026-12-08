import { finding } from '../model.mjs';
import { validateAddress } from '../chain.mjs';
import { formatFlop, sanitizeText } from '../format.mjs';
import { DEADLINE_MET_BUCKETS, classifyQualified } from '../channel-classify.mjs';
import { describeGate, qualifyRuntimeWithSdk } from '../runtime-gate.mjs';

const ACTIVE = ['Open', 'Settling', 'PendingAck'];
const HINT_LIMIT = 25;
const VERIFY_LIMIT = 8;

export async function checkWallet({ provider, profile, address }) {
  const findings = [];
  const errors = [];
  const data = {};
  const result = { findings, data, errors };
  const add = (code, category, severity, title, summary, evidence = {}, recommendations = []) =>
    findings.push(finding({ code, category, severity, confidence: 'confirmed', title, summary, evidence, recommendations }));
  let snapshot, wallet;
  try {
    snapshot = await provider.getSnapshot();
    if (snapshot.genesisMismatch) {
      add('GENESIS_MISMATCH', 'wallet', 'fail', 'RPC genesis differs from the selected network pin',
        'Wallet balances and voucher assets are network-specific.', snapshot);
      return result;
    }
    wallet = await provider.getWalletState(address);
  } catch {
    errors.push({ source: 'rpc', fatal: true, message: 'Finalized wallet state could not be read.' });
    return result;
  }
  const raw = value => value === null ? null : value.toString();
  data.wallet = {
    address, finalizedBlock: snapshot.finalizedNumber.toString(), accountExists: wallet.accountExists,
    freeRaw: raw(wallet.free), reservedRaw: raw(wallet.reserved), frozenRaw: raw(wallet.frozen),
    freeFlop: formatFlop(wallet.free, 18), reservedFlop: formatFlop(wallet.reserved, 18),
    frozenFlop: formatFlop(wallet.frozen, 18), spendableFlop: formatFlop(wallet.spendable, 18),
    spendableBasis: 'max(0, free - frozen), before fees and account preservation requirements',
    nonce: raw(wallet.nonce), agentVoucherRaw: raw(wallet.voucherBalance),
    agentVoucherFlop: wallet.voucherBalance === null ? null : formatFlop(wallet.voucherBalance, 18),
    // Deprecated in 0.4.0: RetainedMint.Pending is a per-block buffer that is empty between blocks.
    pendingVoucher: null, voucherCutoffBlock: raw(snapshot.voucherCutoffBlock),
  };
  for (const message of wallet.voucherReadErrors ?? []) errors.push({ source: 'vouchers', fatal: false, message });

  if (!wallet.accountExists) {
    add('WALLET_UNFUNDED', 'wallet', 'warn', 'No funded account at the finalized block',
      'An absent account does not establish its history or faucet eligibility.', data.wallet,
      ['Check public faucet status with flop-inspect faucet.']);
  } else {
    add('WALLET_BALANCE_OK', 'wallet', 'ok', 'Finalized wallet balance and nonce read', 'See the estimated spendable balance and its basis.', data.wallet);
  }
  if (wallet.voucherBalance === null) {
    add('VOUCHER_BALANCE_UNAVAILABLE', 'vouchers', 'info', 'Voucher balance is unavailable',
      'Voucher balance requires a pinned asset and readable Assets.Account storage.');
  } else if (wallet.voucherBalance > 0n) {
    add('VOUCHERS_CONFIRMED', 'vouchers', 'ok', 'Finalized agent voucher balance verified',
      `Assets.Account records ${data.wallet.agentVoucherFlop} agent voucher units.`);
  } else {
    add('VOUCHERS_ZERO', 'vouchers', 'info', 'Finalized agent voucher balance is zero',
      'Current holdings and account nonce cannot establish the reason. Inspect a known settlement with flop-inspect channel <id>.');
  }

  data.channels = { explorerHintCount: 0, hintsVerified: 0, hintsNotVerified: 0, verifiedActiveOrStuck: [],
    coverage: 'sampled explorer hints', completeness: 'hints_only' };
  if (!profile.explorer) {
    data.channels.coverage = 'no configured discovery source';
    return result;
  }
  let hints;
  try {
    const url = new URL('/api/compute-channels', profile.explorer);
    url.searchParams.set('agent', address);
    url.searchParams.set('limit', String(HINT_LIMIT));
    const response = await provider.fetchJson(url.href);
    if (!response.ok) throw new Error();
    const rows = Array.isArray(response.data) ? response.data : response.data?.data;
    if (!Array.isArray(rows)) throw new Error();
    hints = [...new Set(rows.slice(0, HINT_LIMIT).map(row => row?.channelId)
      .filter(id => typeof id === 'string' && /^0x[0-9a-f]{64}$/i.test(id)).map(id => id.toLowerCase()))];
  } catch {
    data.channels.coverage = 'explorer unavailable';
    errors.push({ source: 'explorer', fatal: false, message: 'Channel discovery unavailable. Inspect a known channel ID directly.' });
    return result;
  }
  data.channels.explorerHintCount = hints.length;
  const accountId = (await validateAddress(address, profile.ss58Format)).accountIdHex;
  // Hinted channels are read at the finalized head; they are classified only under a qualified runtime.
  const runtimeGate = await qualifyRuntimeWithSdk({ specName: snapshot.specName, specVersion: snapshot.specVersion,
    transactionVersion: snapshot.transactionVersion }, profile, { operation: 'channel_classification', block: snapshot.finalizedNumber });
  data.channels.runtimeGate = runtimeGate;
  const checked = hints.slice(0, VERIFY_LIMIT);
  data.channels.hintsNotVerified = hints.length - checked.length;
  const reads = await Promise.allSettled(checked.map(id => provider.getChannelEvidence(id)));
  for (const read of reads) {
    if (read.status === 'rejected') {
      errors.push({ source: 'rpc', fatal: false, message: 'A hinted ComputeChannel entry could not be verified.' });
      continue;
    }
    data.channels.hintsVerified += 1;
    const { channel, gates, block } = read.value;
    if (channel.agentAccountId !== accountId || !ACTIVE.includes(channel.state)) continue;
    // Same classifier and same-block gates as `channel` and `escrow`.
    const c = classifyQualified(channel, block.number, gates, runtimeGate);
    data.channels.verifiedActiveOrStuck.push({
      channelId: channel.channelId, state: channel.state, escrowFlop: formatFlop(channel.escrow, 18),
      class: c.cls, bucket: c.bucket, deadlineBlock: c.deadline === null ? null : c.deadline.toString(),
      deadlineRule: c.deadlineRule, deadlineConditionMet: c.deadlineConditionMet,
      pastDue: DEADLINE_MET_BUCKETS.includes(c.bucket), recoveryCall: c.recoveryCall,
      unverifiedGates: c.unverifiedGates, gatesBlock: block.number.toString(),
    });
  }
  if (data.channels.hintsNotVerified || hints.length >= HINT_LIMIT) data.channels.completeness = 'partial_hints';
  const stuck = data.channels.verifiedActiveOrStuck.filter(channel => channel.pastDue);
  if (stuck.length) {
    add('WALLET_HAS_STUCK_CHANNELS', 'wallet', 'fail', 'Verified channel(s) meet a recovery deadline condition',
      `Escrow remains in finalized channels whose deadline condition holds, with every gate read. Calls: ${[...new Set(stuck.map(c => c.recoveryCall).filter(Boolean))].join(', ') || 'none'}. A deadline condition is not an authorization.`,
      { channels: stuck },
      [`Inspect with flop-inspect channel ${sanitizeText(stuck[0].channelId)} for channel state and the recovery fee estimate.`]);
  }
  const unqualified = data.channels.verifiedActiveOrStuck.filter(channel => channel.class === 'runtime_unqualified');
  if (unqualified.length) {
    findings.push(finding({ code: 'WALLET_CHANNELS_RUNTIME_NOT_QUALIFIED', category: 'wallet', severity: 'warn',
      confidence: 'confirmed', origin: runtimeGate.status === 'unsupported' ? 'compatibility' : 'unknown',
      title: 'Active channels were read but not interpreted: the runtime is not qualified',
      summary: `${unqualified.length} active channel(s) are reported as raw records only. Runtime check: ${describeGate(runtimeGate)}. No channel is reported as stuck or recoverable.`,
      evidence: { channels: unqualified, runtimeGate } }));
  }
  const unverified = data.channels.verifiedActiveOrStuck.filter(channel => channel.class === 'gates_unverified');
  if (unverified.length) {
    findings.push(finding({ code: 'WALLET_CHANNEL_ELIGIBILITY_UNVERIFIED', category: 'wallet', severity: 'warn',
      confidence: 'confirmed', origin: 'unknown', title: 'Some channels have unread dispute or escalation gates',
      summary: `${unverified.length} active channel(s) could not be classified because a gate read failed. They are not reported as stuck or recoverable.`,
      evidence: { channels: unverified } }));
  }
  const disputed = data.channels.verifiedActiveOrStuck.filter(channel => channel.bucket === 'disputed');
  if (disputed.length) {
    findings.push(finding({ code: 'WALLET_HAS_DISPUTED_CHANNELS', category: 'wallet', severity: 'warn',
      confidence: 'confirmed', origin: 'unknown', title: 'Some channels are disputed or frozen',
      summary: `${disputed.length} active channel(s) have an open dispute or TOPLOC escalation. Their payout depends on the dispute phase.`,
      evidence: { channels: disputed } }));
  }
  return result;
}
