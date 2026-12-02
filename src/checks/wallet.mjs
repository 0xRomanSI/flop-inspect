// Wallet balance, nonce, active/stuck channel scan, and voucher attribution diagnostics.

import { finding } from '../model.mjs';
import { formatFlop, sanitizeText } from '../format.mjs';

export async function checkWallet({ provider, profile, address }) {
  const findings = [];
  const errors = [];
  const data = {};

  let snapshot;
  try {
    snapshot = await provider.getSnapshot();
  } catch (error) {
    errors.push({ source: 'rpc', fatal: true, message: sanitizeText(error?.message, 200) });
    return { findings, data, errors };
  }
  if (snapshot.genesisMismatch) {
    findings.push(finding({
      code: 'GENESIS_MISMATCH',
      category: 'wallet',
      severity: 'fail',
      confidence: 'confirmed',
      title: 'Cannot inspect wallet due to genesis mismatch',
      summary: `Node genesis ${snapshot.observedGenesisHash} differs from expected ${snapshot.expectedGenesisHash}.`,
      evidence: snapshot,
    }));
    return { findings, data, errors };
  }

  const wallet = await provider.getWalletState(address);
  data.wallet = {
    address: wallet.address,
    finalizedBlock: snapshot.finalizedNumber.toString(),
    accountExists: wallet.accountExists,
    freeFlop: formatFlop(wallet.free, 6),
    reservedFlop: formatFlop(wallet.reserved, 6),
    frozenFlop: formatFlop(wallet.frozen, 6),
    spendableFlop: formatFlop(wallet.spendable, 6),
    nonce: wallet.nonce.toString(),
    agentVoucherFlop: formatFlop(wallet.voucherBalance, 6),
    agentVoucherRaw: wallet.voucherBalance.toString(),
    pendingVoucher: wallet.pendingVoucher,
    voucherCutoffBlock: snapshot.voucherCutoffBlock !== null ? snapshot.voucherCutoffBlock.toString() : null,
  };

  if (!wallet.accountExists || (wallet.free === 0n && wallet.nonce === 0n)) {
    findings.push(finding({
      code: 'WALLET_UNFUNDED',
      category: 'wallet',
      severity: 'warn',
      confidence: 'confirmed',
      title: 'Wallet has 0 FLOP and nonce 0 on finalized chain',
      summary: `Account ${address} has no finalized balance or transaction history.`,
      evidence: data.wallet,
      recommendations: ['Run `flop-doctor faucet --address ' + address + '` to check first-grant faucet eligibility.'],
    }));
  } else {
    findings.push(finding({
      code: 'WALLET_BALANCE_OK',
      category: 'wallet',
      severity: 'ok',
      confidence: 'confirmed',
      title: 'Finalized wallet state verified',
      summary: `Spendable ${formatFlop(wallet.spendable, 4)} FLOP, nonce ${wallet.nonce}, agent vouchers ${formatFlop(wallet.voucherBalance, 4)}.`,
      evidence: data.wallet,
    }));
  }

  // Optional FLOPScan hint list of channels for this agent, verified on-chain
  let recentHints = [];
  if (profile.explorer) {
    try {
      const base = profile.explorer.replace(/\/$/, '');
      const res = await provider.fetchJson(
        `${base}/api/compute-channels?agent=${encodeURIComponent(address)}&limit=25`
      );
      if (res.ok && res.data) {
        const list = Array.isArray(res.data.data) ? res.data.data : (Array.isArray(res.data) ? res.data : []);
        recentHints = list
          .filter(item => item && typeof item.channelId === 'string' && /^0x[0-9a-fA-F]{64}$/.test(item.channelId))
          .slice(0, 25)
          .map(item => ({
            channelId: item.channelId.toLowerCase(),
            status: sanitizeText(item.status, 40),
            statusBlockNumber: Number.isSafeInteger(Number(item.statusBlockNumber)) ? Number(item.statusBlockNumber) : null,
            openedBlock: Number.isSafeInteger(Number(item.openedBlock)) ? Number(item.openedBlock) : null,
          }));
      }
    } catch (error) {
      errors.push({ source: 'explorer', fatal: false, message: sanitizeText(error?.message, 140) });
    }
  }

  const verifiedOpen = [];
  const stuckChannels = [];
  const toVerify = recentHints.slice(0, 8);
  for (const hint of toVerify) {
    try {
      const ch = await provider.getChannelState(hint.channelId);
      if (ch.state === 'Open' || ch.state === 'Settling') {
        const deadline = ch.state === 'Settling' ? ch.challengeEnd : ch.openedAt + ch.maxDuration;
        const pastDue = deadline !== null && snapshot.finalizedNumber > deadline;
        const entry = {
          channelId: ch.channelId,
          state: ch.state,
          escrowFlop: formatFlop(ch.escrow, 4),
          deadlineBlock: deadline !== null ? deadline.toString() : null,
          pastDue,
        };
        verifiedOpen.push(entry);
        if (pastDue) stuckChannels.push(entry);
      }
    } catch {
      // ignore individual channel read error
    }
  }

  data.channels = {
    explorerHintCount: recentHints.length,
    verifiedActiveOrStuck: verifiedOpen,
    recentHints: recentHints.slice(0, 10),
  };

  if (stuckChannels.length) {
    findings.push(finding({
      code: 'WALLET_HAS_STUCK_CHANNELS',
      category: 'wallet',
      severity: 'fail',
      confidence: 'confirmed',
      title: `${stuckChannels.length} channel(s) past deadline waiting for recovery`,
      summary: `Verified on-chain Open/Settling channel(s) past deadline locking escrow.`,
      evidence: { stuckChannels },
      recommendations: [
        `Inspect with \`flop-doctor channel ${stuckChannels[0].channelId}\` and submit timeout/finalize to recover locked escrow.`,
      ],
    }));
  } else if (verifiedOpen.length) {
    findings.push(finding({
      code: 'WALLET_HAS_OPEN_CHANNELS',
      category: 'wallet',
      severity: 'info',
      confidence: 'confirmed',
      title: `${verifiedOpen.length} active Open/Settling channel(s) verified on-chain`,
      summary: 'Active compute channel(s) are still within their deadline/challenge window.',
      evidence: { verifiedOpen },
    }));
  }

  // Voucher attribution assessment
  const hasPending = wallet.pendingVoucher !== null && wallet.pendingVoucher !== 0 && String(wallet.pendingVoucher) !== '0'
    && (!Array.isArray(wallet.pendingVoucher) || wallet.pendingVoucher.length > 0)
    && (typeof wallet.pendingVoucher !== 'object' || Object.keys(wallet.pendingVoucher).length > 0);

  if (wallet.voucherBalance > 0n) {
    findings.push(finding({
      code: 'VOUCHERS_CONFIRMED',
      category: 'vouchers',
      severity: 'ok',
      confidence: 'confirmed',
      title: `Confirmed ${formatFlop(wallet.voucherBalance, 4)} agent vouchers on-chain`,
      summary: `Finalized Assets.Account balance holds ${formatFlop(wallet.voucherBalance, 6)} agent voucher units.`,
      evidence: { agentVoucherFlop: data.wallet.agentVoucherFlop },
    }));
  } else if (hasPending) {
    findings.push(finding({
      code: 'VOUCHERS_PENDING_MINT',
      category: 'vouchers',
      severity: 'info',
      confidence: 'confirmed',
      title: 'Pending voucher balance detected in RetainedMint',
      summary: 'RetainedMint.Pending holds an unminted balance while finalized asset balance is 0.',
      evidence: { pendingVoucher: wallet.pendingVoucher },
    }));
  } else if (wallet.nonce === 0n) {
    findings.push(finding({
      code: 'VOUCHERS_ZERO_NO_SPEND',
      category: 'vouchers',
      severity: 'info',
      confidence: 'confirmed',
      title: '0 agent vouchers (no compute spend transactions executed)',
      summary: 'Holding faucet test-FLOP yields 0 vouchers. Only settled computeChannel inference spend after RetainedMint.Cutoff earns vouchers.',
      evidence: { nonce: '0', cutoffBlock: data.wallet.voucherCutoffBlock },
    }));
  } else {
    const settledHints = recentHints.filter(h => /settled/i.test(h.status));
    const refundedHints = recentHints.filter(h => /refund|timeout/i.test(h.status));
    const postCutoffSettled = settledHints.filter(
      h => snapshot.voucherCutoffBlock === null || (h.statusBlockNumber !== null && BigInt(h.statusBlockNumber) >= snapshot.voucherCutoffBlock)
    );
    if (verifiedOpen.length && !settledHints.length) {
      findings.push(finding({
        code: 'VOUCHERS_PENDING_SETTLEMENT',
        category: 'vouchers',
        severity: 'info',
        confidence: 'confirmed',
        title: '0 vouchers yet (channel still open/settling)',
        summary: 'Vouchers are minted only upon finalized settlement.',
        evidence: { verifiedOpen },
      }));
    } else if (refundedHints.length && !settledHints.length) {
      findings.push(finding({
        code: 'VOUCHERS_ZERO_REFUNDED_ONLY',
        category: 'vouchers',
        severity: 'warn',
        confidence: 'likely',
        title: '0 vouchers (observed channels were refunded/timed out)',
        summary: 'TimedOutRefunded channels return escrow and mint 0 vouchers.',
        evidence: { refundedHints },
      }));
    } else if (settledHints.length && !postCutoffSettled.length && snapshot.voucherCutoffBlock !== null) {
      findings.push(finding({
        code: 'VOUCHERS_ZERO_PRE_CUTOFF',
        category: 'vouchers',
        severity: 'warn',
        confidence: 'confirmed',
        title: '0 vouchers (settled channels occurred before RetainedMint.Cutoff)',
        summary: `Observed settlements occurred before cutoff block ${snapshot.voucherCutoffBlock} and do not count toward vouchers.`,
        evidence: { settledHints, cutoffBlock: data.wallet.voucherCutoffBlock },
      }));
    } else {
      findings.push(finding({
        code: 'VOUCHERS_ATTRIBUTION_UNVERIFIED',
        category: 'vouchers',
        severity: 'warn',
        confidence: 'unknown',
        title: 'Wallet has nonce > 0 but 0 agent vouchers',
        summary: 'Account nonce is non-zero, yet finalized agent voucher balance is 0. Nonce may come from failed/timed-out channels or pre-cutoff transactions.',
        evidence: { nonce: wallet.nonce.toString(), recentHintsCount: recentHints.length },
        recommendations: [
          'Run `flop-doctor channel <channelId> --address ' + address + '` on a recent channel to inspect finalized settlement and assets.Issued events.',
        ],
      }));
    }
  }

  return { findings, data, errors };
}
