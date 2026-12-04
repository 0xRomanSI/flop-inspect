# FLOP Inspect

**Inspect. Diagnose. Verify.**

Independent, read-only diagnostics and on-chain forensics for the FLOP Network. FLOP Inspect helps developers, miners and agents check public network state, understand why a payment might fail and report exactly what the evidence supports. It requires Node.js 22 or later and works without a wallet connection or account.

## Install

Download `flop-inspect-0.3.0.tgz` and `SHA256SUMS` from the [v0.3.0 release](https://github.com/0xRomanSI/flop-inspect/releases/tag/v0.3.0). Compare the archive’s SHA-256 with the checksum before installing. Run `shasum -a 256 flop-inspect-0.3.0.tgz` on macOS, `sha256sum -c SHA256SUMS` on Linux or `Get-FileHash flop-inspect-0.3.0.tgz -Algorithm SHA256` in PowerShell.

```sh
npm install -g --ignore-scripts ./flop-inspect-0.3.0.tgz
flop-inspect --version
flop-inspect network --network testnet --light
flop-inspect check --network testnet --output agent
```

The tarball installs locked dependencies from the public npm registry. For a project-local installation, omit `-g` and run `npx --no-install flop-inspect`. From source, use `npm ci --ignore-scripts` and `node bin/flop-inspect.mjs`.

## Commands

| Command | What it checks |
| --- | --- |
| `check` | Combined network, runtime, faucet and offer checks. Add `--address` or `--channel` for wallet and channel diagnostics. |
| `network --light` | Genesis, finalized head/runtime, lag, timestamp and fee multiplier through metadata-free RPC, plus gateway and indexer checks. Add up to two `--compare-rpc` peers to compare their common finalized block. Omit `--light` for a sample transfer fee quote. |
| `runtime` and `faucet` | Exact SDK runtime admission, optional project manifest inspection and public faucet identity, funding, health and lane diagnostics. |
| `offers` | Gateway catalog compared with a bounded sample of indexer offers. Reports signatures, expiry, nonce, fee profile, model, registration, stake, calibration, and reported reliability counters. `--probe-miners` checks up to three public HTTPS origins. |
| `preflight --address <SS58> --budget <FLOP>` | Compares a sampled candidate’s one-turn escrow plus illustrative open fee against the budget and estimated spendable wallet balance. Use `--model`, `--prompt-bytes` and `--max-tokens` to narrow the estimate. |
| `wallet <SS58>` | Finalized account, free and reserved balance, voucher asset and pending mint, plus bounded channel hints. |
| `channel <id> --at-block <height>` | Channel state, escrow, timeout or challenge window, illustrative recovery fee, and successful settlement or refund events at a finalized height. Supply `--address` to match the voucher recipient. |
| `receipt`, `readiness`, `checkpoint` | Offline verification of a receipt signature, a saved miner readiness proof or a committee checkpoint. See [evidence inputs](docs/evidence.md). |
| `diagnose --stdin` and `schema` | Offline error classification and the versioned agent report contract, including JSON Schema. |

The default is Testnet. Public Devnet reads use `--network devnet`. Common options include `--fixture`, `--timeout`, `--output human\|json\|agent`, `--redact` and `--strict`. Run `flop-inspect --help` for argument details.

## Share evidence

```sh
flop-inspect check --network testnet --output json --redact > flop-inspect-report.json
flop-inspect diagnose --error '{"reason":"faucet_busy","retryAfterSeconds":30}' --output agent
```

Use the redacted report in a bug report. It keeps diagnostic codes, confidence, the fingerprint and selected health metrics. Full output can identify public account activity, transaction IDs, hosts and service data. Copy the report only after checking what you intend to share.

| Exit | Meaning |
| --- | --- |
| 0 | Completed. Warnings may still be present. |
| 1 | Blocking finding, or a warning with `--strict`. |
| 2 | Invalid command or input. Read stderr. |
| 3 | A necessary read failed. Parse any available partial report. |

## Evidence and coverage

- A catalog listing or capacity hint is an advertisement. A verified signature authenticates the signed terms. Offer admission assesses sampled RPC checks. An HTTPS health probe records reachability and TLS. A saved signed readiness proof speaks to its challenge, while current capacity and actual delivery require separate evidence.
- A node’s finalized head, storage and event records are RPC observations. Optional peer agreement corroborates observations. Offline checkpoint quorum authenticates the checkpoint tuple only against the supplied trust anchor. Receipt signature checks cover the signed payload and supplied public key.
- Preflight’s tariff uses a workload proxy. It excludes settlement and recovery fees, and it confers no reservation or authorization to spend. Treat unknown evidence as a reason to reconcile upstream inputs before acting.

See the [comparison](docs/comparison.md), [architecture](docs/architecture.md), [compatibility matrix](docs/compatibility.md), [migration guide](docs/migration.md), [agent skill](SKILL.md) and [security policy](SECURITY.md). Released under the [MIT License](LICENSE).
