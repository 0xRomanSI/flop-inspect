# flop-doctor

**Keyless, read-only operational diagnostics for the FLOP Network ecosystem — built for humans and autonomous AI agents.**

`flop-doctor` complements `@flop-labs/cli` (`flop agent doctor`, `flop miner doctor`) by diagnosing the operational failures agents and operators actually hit on FLOP Testnet before and after spending tokens:

- **Chain Fee Congestion & Miner Escrow Refusals**: Measures median `transactionPayment.nextFeeMultiplier` over finalized blocks and computes `max(signedMinEscrow, turnTariffBound, feeScaledMinEscrow)`, explaining why a `3.0 FLOP` signed offer gets rejected with HTTP `503`/`402` when chain fees spike to `3x–5x`.
- **Near-Zero `minEscrow` Trap Detection**: Flags offers whose signed `minEscrow` is below the single-turn force-settle tariff (`basePerTurn + pricePerGn * gN`), preventing `"turn tariff exceeds escrow"` failures.
- **Faucet Sponsor-vs-Agent Nuance**: Distinguishes `dependencies.funding.sponsor.* = daily_limit_reached` (which flips `/health` `ready=false`) from an actual agent-lane outage, and checks `rolloverRequiresSpend` when a wallet is supplied.
- **Stuck / Failed Channel Forensics & Voucher Attribution**: Inspects finalized `computeChannel` storage (`Open`, `Settling`, `Absent`), computes exact timeout/finalize eligibility blocks, verifies `TimedOutRefunded` vs `Settled` + `assets.Issued` voucher mints, and explains `0` voucher balances (no spend, pre-cutoff `RetainedMint.Cutoff`, or refunded channels).
- **Runtime / SDK Compatibility**: Compares live finalized `specName`, `specVersion`, and `transactionVersion` against pinned `@flop-labs/sdk`, `@flop-labs/cli`, and `flop-sdk` compatibility tables, plus safe local directory manifest inspection (`--check-dir`).
- **Offline Error & Log Classifier (`diagnose`)**: Classifies HTTP `402` (`min_flop_per_turn` / `minEscrowFlop`), `503 faucet_busy`, `grant_pending` / `retry_later`, `bad signature` mortal-era lag, `turn N timed out`, `RUNTIME_INCOMPATIBLE`, and nested `AggregateError` JSON payloads offline.

---

## Security & Safety Guarantees

1. **Strictly Keyless & Read-Only**: Never reads private keys, PEM files, Keychain entries, `.env`, or keystores. Contains zero signing or extrinsic submission paths.
2. **Untrusted-Data & SSRF Defense**: All indexer rows, miner endpoints, explorer hints, and error strings are treated as untrusted data. Outbound HTTP/WSS requests enforce `https:`/`wss:`, `redirect: 'error'`, bounded response sizes, private/loopback/link-local/DNS-rebinding IP blocking, and ANSI/control-character sanitization.
3. **Deterministic Agent Contract**: `--output agent` emits single-line canonical JSON (sorted keys, stringified `BigInt`s, zero banners on stdout/stderr) with explicit confidence labels (`confirmed`, `likely`, `unknown`) and stable POSIX exit codes.

---

## Requirements & Installation

- **Node.js >= 22**

```bash
git clone <your-repo-url> flop-doctor
cd flop-doctor
npm install --ignore-scripts
```

Or run directly:

```bash
node ./bin/flop-doctor.mjs --help
```

---

## Quick Start

### Combined Pre-Flight Check

```bash
# Human-readable summary against live FLOP Testnet
node ./bin/flop-doctor.mjs check --budget 5

# Include wallet state & channel scan
node ./bin/flop-doctor.mjs check --address <SS58_ADDRESS> --budget 5

# Machine-readable single-line JSON for AI agents
node ./bin/flop-doctor.mjs check --budget 5 --output agent
```

### Targeted Subcommands

```bash
# Network finality lag, fee multiplier congestion, cutoff, and gateway
node ./bin/flop-doctor.mjs network

# Faucet readiness (agent lane vs sponsor lane) + optional wallet eligibility
node ./bin/flop-doctor.mjs faucet --address <SS58_ADDRESS>

# Active offers, tariff bounds, fee-scaled escrow, and optional safe GET /health probes
node ./bin/flop-doctor.mjs offers --budget 5 --model qwen3-14b --probe-miners

# Wallet balance, active/stuck channel scan, and voucher attribution
node ./bin/flop-doctor.mjs wallet <SS58_ADDRESS>

# ComputeChannel forensics & settlement / refund proof
node ./bin/flop-doctor.mjs channel <0x_CHANNEL_ID> --address <SS58_ADDRESS>

# Runtime & SDK compatibility (optionally inspect package.json / node_modules in a dir)
node ./bin/flop-doctor.mjs runtime --check-dir /path/to/agent-project

# Classify an error string or JSON payload offline
node ./bin/flop-doctor.mjs diagnose --error '/session/open -> 402 {"minEscrowFlop":"4.4"}'

# Print machine-readable JSON schema & exit codes
node ./bin/flop-doctor.mjs schema
```

### Offline Fixture Mode

Every online check supports `--fixture <path>` for reproducible offline testing and CI:

```bash
node ./bin/flop-doctor.mjs check --fixture ./test/fixtures/congested-testnet.json --budget 5 --output agent
node ./bin/flop-doctor.mjs faucet --fixture ./test/fixtures/sponsor-only-faucet.json --address 5CmWtLpjZ1vAa2aE3zyYA2Urtc7oDWFHaV4gteXcXbvM5hcj
```

---

## Output Contract & Exit Codes

Every finding carries:
- `severity`: `ok` | `info` | `warn` | `fail`
- `confidence`: `confirmed` (verified on-chain or direct signed/first-party read) | `likely` (strong operational match, server/RPC state may vary) | `unknown` (missing evidence; `flop-doctor` refuses to guess)

| Exit Code | Meaning |
|---|---|
| `0` | `ok` (or `warn`/`info` when `--strict` is omitted) |
| `1` | `blocked` (at least one `fail` finding, or `warn` when `--strict` is set) |
| `2` | Invalid CLI usage, invalid SS58/channel ID, or refused unsafe URL |
| `3` | Fatal upstream unavailability preventing verification |

---

## Testing

```bash
npm test
```

Runs 22+ `node:test` checks covering SSRF/URL validation, tariff bounds, fee scaling, sponsor-vs-agent faucet logic, stuck/refunded/pre-cutoff channel attribution, error classification, and deterministic CLI output.

---

## Limitations (MVP v0.1.0)

- **Pin Maintenance**: `src/profiles.json` pins known Testnet runtime `specVersion` compatibility (`<= 1014042` for `@flop-labs/sdk@0.14.1`) and the Testnet genesis hash. New SDK releases or breaking runtime upgrades require updating `src/profiles.json`.
- **Single-Block Terminal Forensics**: For `Absent` channels, `channel` relies on FLOPScan's `statusBlockNumber` hint to inspect the finalized block's `Settled` / `TimedOutRefunded` and `assets.Issued` events rather than scanning arbitrary historical blocks.
- **No Signature Verification of Offers**: `offers` verifies indexer rows against SSRF safety and on-chain `modelRegistry` market prices, but does not verify Ed25519/Sr25519 offer signatures locally (leave cryptographic offer verification to `@flop-labs/sdk` before signing).
- **Devnet Profile**: `devnet` has RPC/gateway/faucet endpoints pinned, but no default indexer or voucher asset pin.

---

## License

[MIT](LICENSE)
