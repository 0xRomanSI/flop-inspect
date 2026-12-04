# FLOP Inspect

**Inspect. Diagnose. Verify.**

Independent, read-only diagnostics and on-chain forensics for the FLOP Network. FLOP Inspect helps developers, miners and agents check public network state, understand why a payment might fail and report exactly what the evidence supports. It requires Node.js 22 or later and works without a wallet connection or account.

## Install

Download `flop-inspect-0.4.0.tgz` and `SHA256SUMS` from the [v0.4.0 release](https://github.com/0xRomanSI/flop-inspect/releases/tag/v0.4.0). Compare the archive’s SHA-256 with the checksum before installing. Run `shasum -a 256 flop-inspect-0.4.0.tgz` on macOS, `sha256sum -c SHA256SUMS` on Linux or `Get-FileHash flop-inspect-0.4.0.tgz -Algorithm SHA256` in PowerShell.

```sh
npm install -g --ignore-scripts ./flop-inspect-0.4.0.tgz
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
| `offers` | Gateway catalog compared with a bounded scan of indexer offers (up to 8 pages). Offers are ranked by budget fit, known tariff and escrow before the 50 most relevant are verified, so the scan order of the indexer does not decide which offers are inspected. Reports signatures, expiry, nonce, fee profile, model, registration, stake, calibration, reliability counters and an SDK tariff bound. `--probe-miners` checks up to three public HTTPS origins and reports each probe's outcome. |
| `estimate` | One-turn session cost without a wallet: escrow from the official SDK's worst-case turn bound plus an illustrative opening fee. Each total is labeled `upper_bound`, `lower_bound` or `unknown`. Accepts `--model`, `--budget`, `--prompt-bytes` and `--max-tokens`. |
| `preflight --address <SS58> --budget <FLOP>` | The same estimate, checked against the budget and the wallet's estimated spendable balance. Fee congestion is priced into the opening fee and never blocks by itself. |
| `escrow` | Network-wide census of ComputeChannel escrow at one finalized block: locked funds, channels past a recovery deadline, their recovery call and the escrow each would release. Reads up to `--max-records` records (default 10,000, max 50,000) and states whether the census is complete. Counted totals are observations at that block (`totalsBasis`), lower bounds when the census is partial. A partial census adds a separate `extrapolation`, a statistical network-wide estimate that is never an observation. |
| `wallet <SS58>` | Finalized account, free and reserved balance and voucher asset balance, plus bounded channel hints. Channels past a recovery deadline are listed with their recovery call. |
| `channel <id>` | Channel state (`Open`, `Settling`, `PendingAck` or `Closed`), escrow, deadlines and an illustrative fee for the matching recovery call. For a `Closed` channel it searches historical storage for the closing block and confirms the closing event there. Add `--at-block <height>` to name the block yourself, and `--address` to match the voucher recipient. |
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
- Channel records stay in storage after they close. `CHANNEL_NOT_FOUND` therefore means the ID was never opened on this network or is not finalized yet. It does not mean settled. A `Closed` record is resolved to its outcome only when a matching closing event is found in the located block. Otherwise the report says the outcome is unresolved.
- The closing-block search reads one storage value per step at historical block hashes, at most 40 steps within the per-connection read budget. It needs an RPC that serves historical state. A pruned node gives an unresolved outcome, never a guessed one.
- Voucher campaign status comes from `Campaign.Campaign` at the finalized block: active, expired, closed or never enabled. `--light` decodes only the variant and reports it as likely.
- The cost estimate prices one turn with the official SDK's worst-case bound (`worstCaseTurnGn` and the miner's catalog price). The bound covers the context window, so it is an upper bound for that turn. Catalog price rows expire after about two minutes. The SDK's tighter `estimateSession` needs the checkpoint's architecture file, which is not a public read, so it is not used. Estimates exclude settlement and recovery fees, and they confer no reservation or authorization to spend. Treat unknown evidence as a reason to reconcile upstream inputs before acting.
- The escrow census reads `ComputeChannel.Channels` in storage key order. The keys are hashes of the channel IDs, so a partial scan is a uniform sample of the key space. Escrow counts as locked only in records that are not `Closed`. Closed records keep their opening escrow value after payout and are never summed. Recovery deadlines use the official SDK's rule: a call is valid once the finalized block is past the deadline.

See the [comparison](docs/comparison.md), [architecture](docs/architecture.md), [compatibility matrix](docs/compatibility.md), [migration guide](docs/migration.md), [agent skill](SKILL.md) and [security policy](SECURITY.md). Released under the [MIT License](LICENSE).
