// Human-readable terminal report renderer with optional ANSI colors.

const COLORS = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  yellow: '\x1b[33m',
  green: '\x1b[32m',
  cyan: '\x1b[36m',
};

function badge(severity, colorize) {
  const label = severity.toUpperCase().padEnd(4, ' ');
  if (!colorize) return `[${label}]`;
  const color =
    severity === 'fail' ? COLORS.red :
    severity === 'warn' ? COLORS.yellow :
    severity === 'ok' ? COLORS.green :
    COLORS.cyan;
  return `${color}[${label}]${COLORS.reset}`;
}

function verdictBadge(verdict, colorize) {
  const upper = verdict.toUpperCase();
  if (!colorize) return upper;
  const color =
    verdict === 'blocked' || verdict === 'error' ? COLORS.red :
    verdict === 'warn' ? COLORS.yellow :
    COLORS.green;
  return `${COLORS.bold}${color}${upper}${COLORS.reset}`;
}

export function renderHumanReport(report, { color = true } = {}) {
  const lines = [];
  lines.push(
    `flop-inspect (${report.command} | ${report.network} | ${report.sourceMode}) -> ${verdictBadge(report.verdict, color)}`
  );
  lines.push(`Checked: ${report.checkedAt ?? 'redacted'}  |  Read-only: yes  |  Keyless: yes`);

  lines.push(`Fingerprint: ${report.fingerprint}`);
  if (report.redacted) lines.push('Shareable report with identifying details omitted.');

  const summaryBits = [];
  const d = report.data ?? {};
  if (d.chain && !report.redacted) {
    summaryBits.push(`Block: #${d.chain.finalizedNumber} (lag ${d.chain.finalityLagBlocks})`);
    summaryBits.push(`Runtime: ${d.chain.specName}/${d.chain.specVersion}`);
  }
  if (d.feeMultiplier) {
    summaryBits.push(`Fees: ${d.feeMultiplier.median}x (${d.feeMultiplier.min}x-${d.feeMultiplier.max}x)`);
  }
  if (d.feeHistory) {
    summaryBits.push(`Fee history (${d.feeHistory.hours} h, ${d.feeHistory.readable} samples): ${d.feeHistory.min}x-${d.feeHistory.max}x, median ${d.feeHistory.median}x`);
  }
  if (d.feeQuote && !report.redacted) summaryBits.push(`Illustrative ${d.feeQuote.call} fee: ${d.feeQuote.flop} FLOP`);
  if (d.faucet && !report.redacted) {
    summaryBits.push(`Faucet: status=${d.faucet.status}, agentReady=${d.faucet.agentLaneReady}`);
  }
  if (d.wallet) {
    summaryBits.push(`Wallet: ${d.wallet.spendableFlop} FLOP, nonce ${d.wallet.nonce}, vouchers ${d.wallet.agentVoucherFlop ?? 'unavailable'}`);
  }
  if (d.offersSummary) {
    summaryBits.push(`Offers: ${d.offersSummary.totalOffers} sampled, ${d.offersSummary.signaturesVerified ?? 0} signatures verified`);
  }
  if (d.channel) {
    // A Closed record keeps its opening escrow, which is no longer locked.
    const escrow = !d.channel.escrowFlop ? ''
      : d.channel.onChainState === 'Closed' ? ` (opened with ${d.channel.escrowFlop} FLOP escrow)`
        : ` (${d.channel.escrowFlop} FLOP escrow)`;
    summaryBits.push(`Channel: ${d.channel.onChainState}${escrow}`);
  }
  if (summaryBits.length) {
    lines.push('');
    for (const bit of summaryBits) lines.push(`  ${bit}`);
  }

  if (report.findings?.length) {
    lines.push('');
    lines.push('Findings:');
    for (const item of report.findings) {
      lines.push(`  ${badge(item.severity, color)} (${item.confidence}) ${item.code}: ${item.title}`);
      if (item.summary) lines.push(`         ${item.summary}`);
    }
  }

  if (report.recommendations?.length) {
    lines.push('');
    lines.push('Recommendations:');
    report.recommendations.forEach((rec, index) => {
      lines.push(`  ${index + 1}. ${rec}`);
    });
  }

  if (report.errors?.length) {
    lines.push('');
    lines.push('Source errors:');
    for (const err of report.errors) {
      lines.push(`  - [${err.source}] ${err.message}`);
    }
  }

  return lines.join('\n');
}
