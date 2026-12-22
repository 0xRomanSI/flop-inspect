# FLOP Inspect

[![Tests and package](https://github.com/0xRomanSI/flop-inspect/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/0xRomanSI/flop-inspect/actions/workflows/ci.yml) · [MIT](LICENSE) · [Releases](https://github.com/0xRomanSI/flop-inspect/releases)

Why did a FLOP request fail? Is channel escrow still held? FLOP Inspect is an independent, read-only CLI for developers, operators and AI agents. It classifies saved errors offline and checks public Testnet or Devnet evidence without a wallet connection.

Use the [official FLOP tools](https://github.com/flop-labs/network) for sessions and operator actions. Inspect adds a ranked offer scan, channel recovery checks and versioned JSON that distinguishes confirmed findings from missing evidence. [Compare tools](docs/comparison.md) · [Check compatibility](docs/compatibility.md)

## Install

Use Node.js 22+ with npm. The examples use a POSIX shell. CI covers Ubuntu (Node 22 and 24), macOS (22) and Windows (24).

Download `flop-inspect-0.7.2.tgz` and `SHA256SUMS` from the [v0.7.2 release](https://github.com/0xRomanSI/flop-inspect/releases/tag/v0.7.2). Compare the archive’s SHA-256 with the checksum before installing. Run `shasum -a 256 flop-inspect-0.7.2.tgz` on macOS, `sha256sum -c SHA256SUMS` on Linux or `Get-FileHash flop-inspect-0.7.2.tgz -Algorithm SHA256` in PowerShell.

For a reproducible installation, unpack the tarball and install the shipped `npm-shrinkwrap.json` with `npm ci`. This uses the locked dependency versions.

```sh
mkdir flop-inspect && tar -xzf flop-inspect-0.7.2.tgz -C flop-inspect --strip-components=1
cd flop-inspect && npm ci --omit=dev --ignore-scripts
node bin/flop-inspect.mjs --version
```

## Try an offline diagnosis

From the unpacked directory, compare two synthetic inputs. Neither command contacts the faucet. Run them separately because the first intentionally exits **1**.

```sh
echo '{"reason":"faucet_busy","retryAfterSeconds":30}' | node bin/flop-inspect.mjs diagnose --stdin --output human
```

Look for `FAUCET_DEFINITIVE_REFUSAL`. The supplied reason says the request never entered the queue. The 30 seconds are a retry hint, not evidence that service will resume. Change `human` to `agent` for these fields (excerpt):

```json
{"schema":"flop-inspect/v1","dataContract":3,"sourceMode":"offline","verdict":"blocked","data":{"matchedCodes":["FAUCET_DEFINITIVE_REFUSAL"],"segmentCount":1}}
```

```sh
echo 'unknown example' | node bin/flop-inspect.mjs diagnose --stdin --output agent
```

This exits **0** with `verdict: warn`, code `UNCLASSIFIED_ERROR` and confidence `unknown`. There is too little evidence to decide what happened. An agent should capture stdout even on exit 1, validate the schema and contract, then route unknown findings for review. Never infer permission to retry or spend from an exit code. See the [agent guide](SKILL.md) and [migration notes](docs/migration.md).

For an optional live check, run `node bin/flop-inspect.mjs network --light --network testnet`. Public services can see your IP. Read the [privacy limits](SECURITY.md) before supplying identifiers.

## Other installation options

For convenience, `npm install -g --ignore-scripts ./flop-inspect-0.7.2.tgz` installs the `flop-inspect` command, or omit `-g` and run `npx --no-install flop-inspect` for a project-local installation. npm does not apply a package's shrinkwrap exactly when it installs the tarball as a dependency or globally. It resolves transitive version ranges itself, so the tree can differ from the locked one. FLOP Inspect pins the dependency where this mattered (`@polkadot/types`, see the [changelog](CHANGELOG.md)). From a source checkout, run `npm ci --ignore-scripts` and `node bin/flop-inspect.mjs`.

The examples below use the global command. From the unpacked directory, substitute `node bin/flop-inspect.mjs` for `flop-inspect`.

## Commands

| Command | What it checks |
| --- | --- |
| `check` | Combined network, runtime, faucet and offer checks. Add `--address` or `--channel` for wallet and channel diagnostics. |
| `network --light` | Genesis, finalized head/runtime, lag, timestamp and fee multiplier through metadata-free RPC, plus gateway and indexer checks. Add up to two `--compare-rpc` peers to compare their common finalized block. Omit `--light` for a sample transfer fee quote. `--fee-history <hours>` (1–168, also on `check`) samples the finalized fee multiplier at 13 evenly spaced blocks and reports its range and the last sample at a normal level; it needs an RPC that serves older state. |
| `runtime` and `faucet` | Exact SDK runtime admission, optional project manifest inspection and public faucet identity, funding, health and lane diagnostics. |
| `offers` | Gateway catalog compared with a bounded scan of indexer offers (up to 8 pages). Offers are ranked by budget fit, known tariff and escrow before the 50 most relevant are verified, so the scan order of the indexer does not decide which offers are inspected. Reports signatures, expiry, nonce, fee profile, model, registration, stake, calibration, reliability counters and an SDK tariff bound. `--probe-miners` checks up to three public HTTPS origins and reports each probe's outcome. |
| `estimate` | One-turn session cost scenario without a wallet. The escrow is the official SDK's worst-case turn bound for one reference request (a single user message of `--prompt-bytes` ASCII bytes and `--max-tokens` output), labeled `conditional_envelope_bound`. The opening fee is a separate illustrative quote. Their sum is labeled `scenario_estimate`, never a bound. Accepts `--model`, `--budget`, `--prompt-bytes` and `--max-tokens`. |
| `preflight --address <SS58> --budget <FLOP>` | The same scenario, checked against the budget and the wallet's estimated spendable balance. Fee congestion is priced into the opening fee and never blocks by itself. The modeled opening is a signed-offer open, whose channel starts `Open` and is recovered by `computeChannel.timeout`, so the wallet must also cover that quote: a candidate the wallet could open but not recover is rejected (`recovery`), because its escrow could stay locked, and one whose `timeout` quote is unknown is not qualified. The `expireForceOpen` quote (force-opened channels) is reported but never substitutes for it. `defaultClientPolicy` reports separately whether the SDK's default fee ceiling would admit the open at the finalized head. The quote uses the current fee multiplier and can be higher by the time recovery is allowed. The budget compares the opening total only. `PREFLIGHT_FEE_DOMINATED` warns when the opening fee exceeds the modeled escrow; only settled escrow can earn vouchers. An unsupported runtime or transaction version blocks. No status grants authority to spend (`spendAuthorization: none`). |
| `escrow` | Census of ComputeChannel escrow records at one finalized block, the head or one pinned with `--at-block <height>` and optionally verified with `--at-hash <0x…>`. Each held escrow is classified by release path: full agent refund, settlement payable, disputed or frozen, unverified, or not yet due. Reads up to `--max-records` records (default 10,000, max 50,000) and states whether the enumeration is complete. Values are exact observations for the records read. A partial enumeration is not extrapolated; its sums are only a lower floor for the network. See the [methodology](docs/escrow-methodology.md). |
| `wallet <SS58>` | Finalized account, free and reserved balance and voucher asset balance, plus up to eight verified explorer channel hints. Each hinted channel is classified with its gates at the same block as `channel` and `escrow` do; disputed channels and channels with unread gates are reported apart from those whose deadline condition holds. Hint coverage is partial by design. |
| `channel <id>` | Channel state (`Open`, `Settling`, `PendingAck` or `Closed`), escrow, deadlines, dispute, escalation, tariff and forward gates read at the same finalized block, and an illustrative fee for the matching recovery call. For a `Closed` channel it searches historical storage for the closing block and confirms the closing event there. Add `--at-block <height>` to name the block yourself, and `--address` to match the voucher recipient. |
| `receipt`, `readiness`, `checkpoint` | Offline verification of a receipt signature, a saved miner readiness proof or a committee checkpoint. See [evidence inputs](docs/evidence.md). |
| `diagnose --stdin` and `schema` | Offline error classification, including the CLI 0.11.0 `DirectSessionError` diagnostics envelope with its failure and recovery codes, and the versioned agent report contract with JSON Schema. |

The default is Testnet. Public Devnet reads use `--network devnet`. Common options include `--fixture`, `--timeout`, `--output human\|json\|agent`, `--redact` and `--strict`. Run `flop-inspect --help` for argument details.

## Share evidence

```sh
flop-inspect check --network testnet --output json --redact > flop-inspect-report.json
flop-inspect diagnose --error '{"reason":"faucet_busy","retryAfterSeconds":30}' --output agent
```

Use the redacted report in a bug report. It keeps diagnostic codes, confidence, the fingerprint and selected health metrics. Full output can identify public account activity, transaction IDs, hosts and service data. Copy the report only after checking what you intend to share. Redaction is not anonymity. It removes enumerated identifiers, but chain data is public, and the values that remain can still identify an account: a small census or class can equal one channel's escrow, and a single channel or a rare model narrows the candidates.

| Exit | Meaning |
| --- | --- |
| 0 | Completed. Warnings may still be present. |
| 1 | Blocking finding, or a warning with `--strict`. |
| 2 | Invalid command or input. Read stderr. |
| 3 | A necessary read failed. Parse any available partial report. |

## Evidence and coverage

- A catalog listing or capacity hint is an advertisement. A verified signature authenticates the signed terms. Offer admission assesses sampled RPC checks. An HTTPS health probe records reachability and TLS. A saved signed readiness proof speaks to its challenge, while current capacity and actual delivery require separate evidence.
- A node’s finalized head, storage and event records are RPC observations. Optional peer agreement corroborates observations. Offline checkpoint quorum authenticates the checkpoint tuple only against the supplied trust anchor. Receipt signature checks cover the signed payload and supplied public key.
- Closed channel records stay in storage up to runtime `1014057`. From `1014058` the runtime deletes them after a retention window and leaves a tombstone, reported as `CHANNEL_RECORD_COMPACTED`: the channel was closed, but how is not established. `CHANNEL_NOT_FOUND` means the ID was never opened on this network or is not finalized yet; its confidence is `unknown` when the tombstone could not be read. Neither means settled. A `Closed` record is resolved to its outcome only when a matching closing event is found in the located block. Otherwise the report says the outcome is unresolved.
- The closing-block search reads one storage value per step at historical block hashes, at most 40 steps within the per-connection read budget. It needs an RPC that serves historical state. A pruned node gives an unresolved outcome, never a guessed one.
- Voucher campaign status comes from `Campaign.Campaign` at the finalized block: active, expired, closed or never enabled. `--light` decodes only the variant and reports it as likely.
- The cost estimate prices one reference request with the official SDK's worst-case bound (`worstCaseTurnGn` and the miner's catalog price). The bound covers that serialized request only (`envelope.scope`). Other content of the same length can serialize to more bytes, through JSON escaping or multibyte text, and need a larger escrow. Catalog price rows expire after about two minutes. The SDK's tighter `estimateSession` needs the checkpoint's architecture file, which is not a public read, so it is not used. The opening fee is a separate illustrative quote, and the sum is a scenario estimate with no guarantee in either direction for a later signed transaction. Estimates exclude settlement and recovery fees, and they confer no reservation or authorization to spend.
- Offer admission compares each signed offer's model hash and precision with the trusted gateway catalog identity, as the official client does, and requires the runtime to be in the bundled SDK's allowlist with the profile's transaction version. A mismatch blocks admission; a missing identity leaves it unverified. The offer scan has one global budget of eight pages; failed pages and skipped feed/model combinations are reported, and the scan is complete only when every requested page was read.
- Records and events are interpreted only under a qualified runtime at the block being read: the profile's spec name and transaction version, a spec version in the bundled SDK allowlist, and a ComputeChannel layout this release verified (`1014042`, `1014047`, `1014049`, `1014057`, `1014058`; on Devnet not yet `1014058`). Otherwise `channel`, `wallet` and `escrow` report raw observations (`CHANNEL_RUNTIME_NOT_QUALIFIED`, `WALLET_CHANNELS_RUNTIME_NOT_QUALIFIED`, `ESCROW_RUNTIME_NOT_QUALIFIED`) with no recovery, refund or deadline claim, and a record whose held status is unknown is never summed as held. The closing-block search reads each probed block's runtime where the range crosses an upgrade.
- `channel`, `wallet` and `escrow` share one classifier. It reads the dispute, TOPLOC escalation, forward, settlement tariff and challenge extension gates at the same finalized block as the record and distinguishes a gate that is absent from one that could not be read. An unread gate that could change the outcome yields `gates_unverified` (`CHANNEL_RECOVERY_UNVERIFIED`), never a refund or payout claim. A met deadline condition is not an authorization: no call is dry-run or submitted, and other pallet guards can still reject it. `finalize` reports the gross posted tariff and the gross unused escrow; the audit earmark, refund penalty and net miner payment are not computed.
- The escrow census reads `ComputeChannel.Channels` in key-hash order from an offset derived from the census block hash, so a run is reproducible from the block reference. A bounded run is one contiguous window of keys, not a statistical sample, and v0.5.0 reports no network-wide estimates. Details, the counterexamples that led to removing the v0.4.x estimates, and limitations are in the [escrow methodology](docs/escrow-methodology.md).
- Closing events report only the amounts they carry. `Settled` carries the miner payment, burn and aggregate G_n but no refund, so its refund is `null` with `refundAmountBasis: not_in_event`.
- The search checks runtime versions across upgrades. An unverified layout stops interpretation. A channel already closed at the start of qualified history yields `closed_before_qualified_history`. See the [v0.7.0 verification notes](CHANGELOG.md).

## Report a problem or contribute

[Report a diagnostic mismatch](https://github.com/0xRomanSI/flop-inspect/issues/new?template=diagnostic.md) with a synthetic reproduction. For vulnerabilities, follow [SECURITY.md](SECURITY.md) privately.

Maintenance focuses on correctness and compatibility. For a fix, include a small offline regression case and explain any change to public output. From a source checkout run `npm ci --ignore-scripts`, `npm test` and `npm run test:package` before opening a pull request. Push and pull request CI runs these checks separately from [live compatibility](https://github.com/0xRomanSI/flop-inspect/actions/workflows/live-compat.yml). For published builds, review the [changelog](CHANGELOG.md) and verify the release archive as above.

See the [escrow methodology](docs/escrow-methodology.md), [comparison](docs/comparison.md), [architecture](docs/architecture.md), [compatibility matrix](docs/compatibility.md), [migration guide](docs/migration.md), [agent skill](SKILL.md) and [security policy](SECURITY.md). Released under the [MIT License](LICENSE).
