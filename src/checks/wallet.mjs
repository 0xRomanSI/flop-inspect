import { finding } from '../model.mjs';
import { validateAddress } from '../chain.mjs';
import { formatFlop, sanitizeText } from '../format.mjs';

// Each active state, the deadline that unlocks it, and the permissionless call that recovers escrow.
const RECOVERY = {
  Open: 'computeChannel.timeout',
  Settling: 'computeChannel.finalize',
  PendingAck: 'computeChannel.expire_force_open',
};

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

  data.channels = { explorerHintCount: 0, verifiedActiveOrStuck: [], coverage: 'sampled explorer hints' };
  if (!profile.explorer) {
    data.channels.coverage = 'no configured discovery source';
    return result;
  }
  let hints;
  try {
    const url = new URL('/api/compute-channels', profile.explorer);
    url.searchParams.set('agent', address);
    url.searchParams.set('limit', '25');
    const response = await provider.fetchJson(url.href);
    if (!response.ok) throw new Error();
    const rows = Array.isArray(response.data) ? response.data : response.data?.data;
    if (!Array.isArray(rows)) throw new Error();
    hints = [...new Set(rows.slice(0, 25).map(row => row?.channelId)
      .filter(id => typeof id === 'string' && /^0x[0-9a-f]{64}$/i.test(id)).map(id => id.toLowerCase()))];
  } catch {
    data.channels.coverage = 'explorer unavailable';
    errors.push({ source: 'explorer', fatal: false, message: 'Channel discovery unavailable. Inspect a known channel ID directly.' });
    return result;
  }
  data.channels.explorerHintCount = hints.length;
  const accountId = (await validateAddress(address, profile.ss58Format)).accountIdHex;
  const reads = await Promise.allSettled(hints.slice(0, 8).map(id => provider.getChannelState(id)));
  for (const read of reads) {
    if (read.status === 'rejected') {
      errors.push({ source: 'rpc', fatal: false, message: 'A hinted ComputeChannel entry could not be verified.' });
      continue;
    }
    const channel = read.value;
    if (channel.agentAccountId !== accountId || !Object.hasOwn(RECOVERY, channel.state)) continue;
    const deadline = channel.state === 'Settling' ? channel.challengeEnd
      : channel.state === 'PendingAck' ? channel.ackDeadline : channel.openedAt + channel.maxDuration;
    data.channels.verifiedActiveOrStuck.push({
      channelId: channel.channelId, state: channel.state, escrowFlop: formatFlop(channel.escrow, 18),
      deadlineBlock: raw(deadline), pastDue: deadline !== null && snapshot.finalizedNumber > deadline,
      recoveryCall: RECOVERY[channel.state],
    });
  }
  const stuck = data.channels.verifiedActiveOrStuck.filter(channel => channel.pastDue);
  if (stuck.length) {
    add('WALLET_HAS_STUCK_CHANNELS', 'wallet', 'fail', 'Verified channel(s) past a recovery deadline',
      `Escrow remains in finalized channels past their deadline. Recovery: ${[...new Set(stuck.map(c => c.recoveryCall))].join(', ')}.`,
      { channels: stuck },
      [`Inspect with flop-inspect channel ${sanitizeText(stuck[0].channelId)} for channel state and the recovery fee estimate.`]);
  }
  return result;
}
