# Changelog

## 0.7.2 · 2026-12-22

A compatibility release for Testnet runtime `1014058` (1.14.58), live since Testnet block 1769695. With v0.7.1, `runtime` and `check` report `RUNTIME_UNSUPPORTED_BY_SDK` and `channel`, `wallet` and `escrow` withhold every semantic conclusion, because the bundled SDK 0.17.2 does not list the runtime. See the [migration guide](docs/migration.md#from-v071-to-v072).

- Bundles `@flop-labs/sdk` 0.18.0, which admits `1014058`. The compatibility matrix assesses `@flop-labs/cli` 0.13.0 and `flop-sdk` 0.8.0 (whose wheel allowlist equals the SDK's), and keeps SDK 0.17.2, CLI 0.12.2 and `flop-sdk` 0.7.2 as release records for `1014057`.
- Closed channels are no longer reported as never opened once their record is deleted. From `1014058` the runtime deletes a closed record after a retention window of 1,209,600 blocks and leaves a tombstone. `channel` reads it and reports `CHANNEL_RECORD_COMPACTED`; if it cannot be read, `CHANNEL_NOT_FOUND` has confidence `unknown`. No tombstone existed on Testnet at release, so this path is tested with simulated reads and the live decoding of an equivalent storage map.
- Runtime `1014058` changes no layout FLOP Inspect reads. `scripts/compare-layouts.mjs` found the 18 types read here identical at Testnet blocks 1769694/1769695, and a full recursive comparison of the finalized metadata found only additions besides the version constant.
- Layouts are qualified per network. Devnet still ran `1014057` at finalized block 6903249, so `1014058` is qualified on Testnet only.
- The rules cited from the SDK are unchanged in 0.18.0: the deadline code, the 50x (from `1014049`) and 5,000x open ceilings, the readiness and v2-turn refusals and the recovery codes.

Unchanged: the read-only and keyless design, the network allowlists, `dataContract: 3`, command names, flags and exit-code meanings. Test suite: 201 tests, including `test/v072-regressions.test.mjs`.

## 0.7.1 · 2026-12-17

A compatibility release for Testnet and Devnet runtime `1014057` (1.14.57), live since Testnet block 1497059 and Devnet block 6383031. With v0.7.0, `runtime` and `check` report `RUNTIME_UNSUPPORTED_BY_SDK` and `channel`, `wallet` and `escrow` withhold every semantic conclusion, because the bundled SDK 0.16.0 does not list the runtime. See the [migration guide](docs/migration.md#from-v070-to-v071).

- Bundles `@flop-labs/sdk` 0.17.2, which admits `1014057` alongside `1014049` and keeps `1014050`–`1014056` excluded. The compatibility matrix assesses `@flop-labs/cli` 0.12.2 and `flop-sdk` 0.7.2 (whose wheel allowlist equals the SDK's), and keeps SDK 0.16.0, CLI 0.11.1 and `flop-sdk` 0.7.1 as release records for `1014049`.
- Runtime `1014057` changes no layout FLOP Inspect reads. `scripts/compare-layouts.mjs` found the 18 types read here identical at Testnet blocks 1497058/1497059 and Devnet blocks 6383030/6383031, and a full recursive comparison of the finalized metadata found only additions: the `ProducerCommittee` pallet, the ComputeChannel cooperative-settle credit (call, events, storage), `MeteringVerifier.derive_hybrid_profile`, two `SyntheticTasks` storage items and one runtime API. Existing calls, pallet indices, transaction version 2 and the signed extensions are unchanged. `1014057` joins the verified layouts.
- The rules cited from the SDK are unchanged in 0.17.2: the warm-pool and refund deadline code, the 50x (from `1014049`) and 5,000x open ceilings, the readiness and v2-turn refusals and the recovery codes.

Unchanged: the read-only and keyless design, the allowlists, `dataContract: 3`, command names, flags and exit-code meanings. Test suite: 195 tests, including `test/v071-regressions.test.mjs`. Live checks on 2026-12-17 with `npm run test:live` passed on Testnet and Devnet at runtime `1014057`.

## 0.7.0 · 2026-12-08

A security and correctness release. It resolves the eight findings (FI-01 to FI-08) of the independent review of v0.6.1 and its historical-runtime concern. The rule throughout: missing, contradictory or unqualified evidence never yields a positive result. Reports carry `dataContract: 3`. See the [migration guide](docs/migration.md#from-v061-to-v070).

Release-blocking corrections (high):

- **FI-01 · Recovery fee coverage.** `preflight` requires the quote of the recovery call the modeled opening needs. The modeled opening is a signed-offer open (SDK 0.16.0 `offerOpenCall`), whose channel starts `Open` and is recovered by `computeChannel.timeout`. The `expireForceOpen` quote recovers a force-opened `PendingAck` channel, a different opening, and no longer stands in for it. With the review's inputs (wallet 100, deposit 10, escrow 50, fee 10, expiry quoted 20, timeout unavailable) v0.6.1 reported `scenario_within_wallet` and `walletCanRecover: true`; v0.7.0 reports the candidate `unresolved` and the run `inconclusive`. `recoveryFee` keeps each call's read status, the observation block and the raw quote. The v0.6.1 test that required the positive result is replaced by the paired regression.
- **FI-02 · Runtime admission.** One runtime identity gate (`src/runtime-gate.mjs`) is applied at the block being interpreted: the profile's spec name and transaction version, the bundled SDK allowlist and a ComputeChannel layout this release verified. `channel`, `wallet` and `escrow` (including a census pinned at a historical block) report classes, deadline conditions, recovery calls and refund buckets only under a qualified runtime; otherwise they report raw observations (`CHANNEL_RUNTIME_NOT_QUALIFIED`, `WALLET_CHANNELS_RUNTIME_NOT_QUALIFIED`, `ESCROW_RUNTIME_NOT_QUALIFIED`). A closing event is decoded only under the runtime of its own block (`CHANNEL_TERMINAL_EVENT_NOT_INTERPRETED`). Offer admission now also checks the spec name. An unrecognized or unqualified record has an unknown held status: it is never summed as held, its face escrow is reported under `heldStatusUnknown`, and a complete census then reports `totalsBasis: observed_complete_held_status_unknown_for_some` with a lower floor. With the review's fixture (spec 1014048, one Open channel past its deadline) v0.6.1 confirmed a timeout path and 3 FLOP of full refunds while `runtime` rejected the runtime; v0.7.0 asserts neither.
- **Historical closing-block search.** The search no longer decodes every probed block with the connected runtime's types. It reads the runtime at the start of the range and, when the range crosses an upgrade, at every probed block, and stops with `runtime_layout_unqualified` under an unverified layout. A record opened before the first verified runtime is searched from the first block that has one, found by bisection over the monotone spec version; if it was already closed there the result is `closed_before_qualified_history`. The verified layouts are `1014042`, `1014047` and `1014049` on both networks: a structural comparison of the finalized metadata at every upgrade boundary (Testnet blocks 745003/745004 and 1024891/1024892, Devnet 5360686/5360687 and 5655991/5655992, and across the networks) found all 18 types read here identical. The replay capture's reference settlement at block 502331 was closed under `1014042`, so v0.6.1's search crossed this transition unverified; v0.7.0 locates it with per-block runtime reads. The capture gains 22 `state_getRuntimeVersion` answers recorded read-only from the public Testnet RPC (`meta.supplements`); no recorded answer changed. `scripts/compare-layouts.mjs` reproduces the layout comparison.

Other corrections (medium, low):

- **FI-03 · Spot-channel price.** The tariff bound uses the price the chain would pin at the selected block, with SDK 0.16.0 `readModelPricePerGn` semantics: market price, legacy rate 1 on a runtime without pins, `refused` for a zero price (the chain refuses such a channel, so admission is blocked) and unknown for a missing market row. A catalog price never becomes an escrow bound; it is kept as an informative `catalogScenario` that cannot qualify a candidate.
- **FI-04 · SDK fee ceiling.** `FEE_ABOVE_SDK_OPEN_CEILING` compares the finalized head multiplier with the default SDK ceiling, as `assertFeeMultiplierWithin` does with its current read (equality is admitted). A failed head read gives `FEE_SDK_OPEN_CEILING_UNKNOWN` instead of silence. The median remains the congestion measure. `data.feeMultiplier` reports `head` and `sdkDefaultOpenAdmission`, and `preflight` reports `defaultClientPolicy` apart from affordability.
- **FI-05 · Terminal accounting.** `ForwardSettled` keeps its disposition (`Delivered`, `TakeOrPay`, `Defaulted`, `Voided`). `paid` is derived from the decoded miner amount (`null` when it is missing), and exact amounts are reported as raw decimal strings with 18-decimal FLOP strings. A `Defaulted` close with zero payment is no longer reported as paid, and a one-raw-unit refund is no longer shown as `0.000000`.
- **FI-06 · Output boundary.** Faucet fields are typed before they are stored: a malformed `stale`, `live`, `ready`, numeric or status field becomes a typed unknown with a fixed diagnostic. The human renderer sanitizes every value it writes, canonical JSON bounds nesting and size, and serialization failures are reported as a fixed error report inside the diagnostic error path.
- **FI-07 · Offline diagnosis.** The generic SDK readiness message gives `MINER_READINESS_UNVERIFIED`; only the exception name `AuthenticatedMinerUnreadyError` gives `MINER_SIGNED_UNREADY`, now `likely` and described as the caller's report. A confirmed `TERMINAL_OUTCOME` recovery gives `DIRECT_SESSION_TERMINAL_OUTCOME_REPORTED` (closed, split unresolved) instead of an unresolved recovery. The fee-ceiling refusal is scoped to the attempted open and names the rollover case.
- **FI-08 · Checkpoint domains.** Block height, spec version and checkpoint index must be exact u32 integers and the timestamp an exact nonnegative safe integer, checked before signature verification (`CHECKPOINT_FIELD_OUT_OF_DOMAIN`). The trusted reference height must be a u32.

Acceptance corrections (rc.2, after the targeted review of rc.1):

- **Historical runtime identity.** A block's events and storage are qualified under the runtime that executed it, which is the runtime whose registry `api.at(hash)` decodes them with (@polkadot/api takes it from the parent state). rc.1 used `state_getRuntimeVersion(hash)`, the runtime after the block, which differs at an upgrade block. The full identity is read at the parent (at the block itself for genesis) and reconciled with the decorated registry; a mismatch or failed read is unknown. This applies to closing events and to a pinned census, whose older registries omit the transaction version.
- **Closing-block search.** The decoder identity is the connected registry's own runtime. If it differs from the finalized runtime or the profile's spec name, the search stops before any decode (`decoder_runtime_mismatch`). Every runtime that executed a block in the searched range is enumerated by bisecting each upgrade boundary, so an unverified runtime between two probes also stops the search. The replay capture gains 89 recorded read-only answers (`meta.supplements`); no earlier answer changed.
- **Contract 3 projections.** The redacted census keeps `totalsBasis: observed_complete_held_status_unknown_for_some`, `semanticBasis`, `runtimeGateStatus` and the unknown-status count and face escrow; `actionabilityBasis` is `not_assessed_runtime_unqualified` under an unqualified runtime. An absent record under such a runtime gives `CHANNEL_ABSENT_RUNTIME_NOT_QUALIFIED` instead of `CHANNEL_NOT_FOUND`. The JSON Schema requires `dataContract`.
- **Exit status.** The exit code is derived from the report actually written; a fallback error report exits 3.
- **Faucet flags.** A present `funded` or `claimService.indexerReady` of non-boolean type is unknown, suppresses `FAUCET_AGENT_LANE_READY` and gives `FAUCET_STATUS_FIELD_INVALID`.

Unchanged: the read-only and keyless design, the RPC and HTTPS read allowlists, the redacted projection, `spendAuthorization: none`, command names, flags and exit-code meanings. Test suite: 192 tests, including `test/v070-regressions.test.mjs` and `test/v070-rc2-acceptance.test.mjs` with the reviews' counterexamples. Live checks on 2026-12-08 with `npm run test:live` passed on Testnet and Devnet at runtime `1014049`.

## 0.6.1 · 2026-12-08

A compatibility release for Testnet and Devnet runtime `1014049`, live since block 1024892 on Testnet (2026-12-07 16:27 UTC). With v0.6.0, `runtime` and `check` report the runtime as unsupported, because the bundled SDK 0.15.0 does not list it. See the [migration guide](docs/migration.md#from-v060-to-v061).

- Bundles `@flop-labs/sdk` 0.16.0, which admits `1014049` and keeps `1014048` excluded. The compatibility matrix assesses `@flop-labs/cli` 0.11.1 and `flop-sdk` 0.7.1, and keeps SDK 0.15.0 and 0.15.1, CLI 0.11.0 and `flop-sdk` 0.6.0 as release records for `1014047`.
- Runtime `1014049` changes no layout FLOP Inspect reads. A recursive type comparison of the finalized metadata at blocks 1024891 (`1014047`) and 1024892 (`1014049`) found `System.Account`, `Balances`, `Assets`, `TransactionPayment`, `ComputeChannel`, `Campaign`, `RetainedMint` and `MeteringVerifier` identical, as well as the transaction version, address, signature and signed extensions. The additions are `ModelRegistry` weight-segment calls 35–37, their events and storage, `Validators.ActiveStakes` and `DaRegistry.CustodyGeneration`. Deadline rules are unchanged: the SDK's warm-pool and refund code is identical to 0.15.0.
- New `FEE_ABOVE_SDK_OPEN_CEILING` (warn) in `network` and `check`. SDK 0.16.0 and CLI 0.11.1 refuse to open a session above a 50x fee multiplier from runtime `1014049`, whose multiplier is capped at 100x, and above 5,000x on older runtimes. `data.feeMultiplier.sdkDefaultOpenCeiling` reports the ceiling for the finalized runtime.
- `diagnose` classifies the new pre-submit refusals of SDK 0.16.0: `FEE_MULTIPLIER_CEILING_REFUSED` (the fee multiplier exceeded the caller ceiling, nothing was opened), `MINER_SIGNED_UNREADY` (`AuthenticatedMinerUnreadyError`, the miner signed that it is not ready) and `CHAT_TURN_V2_REQUIRED` (a Qwen3.8 hybrid model accepts only `flop.chat-turn.v2` turns).
- A WebSocket upgrade refused with HTTP 429 is reported as the RPC's rate limit (`errorCode: RPC_RATE_LIMITED`, origin `upstream`, with `retryAfterSeconds` when the edge sends it) instead of a possible local DNS, VPN or firewall fault. A shared VPN or NAT exit can reach the limit on its own. Other refused upgrades name their HTTP status. The finding code stays `RPC_UNAVAILABLE`, so `preflight` still blocks.

Live checks on 2026-12-08 with `npm run test:live` passed on Testnet and Devnet at runtime `1014049`, including the closing-block search for the reference settlement at block 757492 from runtime `1014047`.

## 0.6.0 · 2026-12-06

A recovery-aware preflight for congested networks. Under runtime 1014047 the fee multiplier has stayed between roughly 70x and 740x since 2026-12-04, and agents have opened channels they could not recover (flop-labs/network#2930, #2954). v0.5.0's `preflight` reported such a wallet as affordable. See the [migration guide](docs/migration.md#from-v050-to-v060).

- `preflight` quotes both recovery calls (`computeChannel.timeout` and `expireForceOpen`) at the finalized block and requires the wallet to cover the scenario total plus the larger quote. A candidate that fails only this check is rejected for `recovery`; if all are, the run blocks with `wallet_cannot_fund_recovery_for_any_candidate`. If no recovery call can be quoted, a wallet-mode candidate stays unresolved instead of qualifying. The quote uses the current fee multiplier; recovery is possible only after the channel's deadline, when fees can be higher, so it is not an upper bound. Each candidate reports `worstCaseRaw` and `walletCanRecover`. The budget still compares the opening total, and `excludes` still lists `recovery_fees` because the scenario totals never contain them.
- New `PREFLIGHT_FEE_DOMINATED` warning and per-candidate `escrowShareOfTotal`: the share of the modeled one-turn cost that is escrow. Fees earn no vouchers.
- `PREFLIGHT_FEES_CONGESTED` states the current recovery quote and that miners also pay higher fees to register evidence and settle.
- New `--fee-history <hours>` for `network` and `check`: 13 evenly spaced finalized samples of `TransactionPayment.NextFeeMultiplier` over 1–168 hours, with `FEE_HISTORY_SAMPLED` reporting range, median, samples above 2x and the last sample at a normal level. Rows the RPC cannot serve (pruned state) stay in the report without a value; on a pruning node the block time is estimated from a nearer block.

Live checks on 2026-12-06. At block 911326 (multiplier ~399x) the lowest opening total was 3.58 FLOP and the `timeout` quote 5.08 FLOP: v0.5.0 reported any wallet that covered the opening total as `PREFLIGHT_ESTIMATED_AFFORDABLE`, while v0.6.0 requires the opening total plus the recovery quote, about 8.66 FLOP. 0.0039% of the modeled cost was escrow. A 72-hour history read 3.50x–451.44x and a 6-hour history at block 912933 read 199.36x–808.26x, with no sample at a normal level. An estimate at the same time quoted `timeout` at 12.02 FLOP and `expireForceOpen` at 4.33 FLOP.

## 0.5.0 · 2026-12-05

An evidence-first reliability release. It corrects the nine findings of an independent review of v0.4.1 (four high, five medium). Where a feature's guarantee did not hold, it is removed rather than repaired. Reports carry `dataContract: 2`. Several machine-readable fields change; see the [migration guide](docs/migration.md#from-v04x-to-v050).

Escrow census (high):

- Removed the network-wide `estimates` (Horvitz-Thompson totals, standard errors, the one-sided 95% lower bound and the two-sided interval). A single hash-derived rotation of a fixed key set reads one contiguous window, so records are not independently sampled. On 1,000 evenly spaced keys with 500 FLOP in the first half, the v0.4.1 "95%" lower bound covered 525 of 1,000 windows and the interval 54 of 513 where issued. With one 1,000,000 FLOP record among 999 of 1 FLOP, the skewness gate issued intervals exactly when the large record was missed, and none covered. Both counterexamples are reproduced in `test/census-counterexamples.test.mjs` against a frozen copy of the old estimator.
- The census reports observations only: `scope` (`complete_enumeration` or `bounded_partial_enumeration`), `totalsBasis` (`observed_complete` or `observed_partial`), `coverage.method: deterministic_bounded_enumeration` and, for a partial scan, `observedFloor`, a deterministic lower floor that is not a confidence bound.
- An unavailable, truncated or failed gating map no longer turns a disputed record into a full refund. The census reads the missing gate entries by channel ID at the same block (at most 5,000 held records), and a record whose gate still cannot be read is `gates_unverified`. New findings `ESCROW_GATES_READ_PER_ID` and `ESCROW_STATE_CONTRADICTORY`. `ESCROW_ACTIONABLE_PAST_DEADLINE` becomes `ESCROW_PAST_DEADLINE_CONDITION` with origin `unknown`.

Channel and wallet (high):

- `channel`, `wallet` and `escrow` share one classifier (`src/channel-classify.mjs`). `channel` and `wallet` now read the dispute, escalation, forward, tariff and extension gates at the record's finalized block. A Settling channel with an open dispute is reported as `CHANNEL_DISPUTED`, never as finalize-eligible. An unread gate gives `CHANNEL_RECOVERY_UNVERIFIED` or `WALLET_CHANNEL_ELIGIBILITY_UNVERIFIED`.
- Finalize eligibility starts at `finalized >= challengeEnd`, as in the SDK's warm-pool `oldChannelAction`. v0.4.1 waited one block longer in `channel`.
- A met deadline condition is labeled as such and carries `authorization: none`. No call is dry-run or submitted.

Terminal events (high):

- `Settled` carries no refund field. Its refund is now `null` with `refundAmountBasis: not_in_event`; v0.4.1 reported an event-confirmed zero.

Settlement accounting (medium):

- The posted `SettlementTariffPay` is reported as a gross tariff (`tariffKind: gross_posted_tariff`) and the remainder as gross unused escrow (`gross_before_refund_penalty`). The audit earmark, refund penalty and net miner payment are not computed. A tariff above the escrow is `settling_state_contradictory` and is no longer capped.
- The methodology states that the conservation counters are a different quantity and that a difference from a census is not evidence of a chain defect.

Census block (medium):

- A pinned-header read that times out or fails is a failed read (exit 3). Only a definitive `null` header is `BLOCK_UNKNOWN`. Historical-state detection matches only the node's own error message, never a transport error.

Offers, estimate and preflight (medium):

- Admission compares each signed offer's model hash and precision with the trusted catalog identity, as the official client does (`OFFER_PRECISION_MISMATCH`), and requires the runtime spec in the SDK allowlist and the profile's transaction version (`OFFER_RUNTIME_UNSUPPORTED`). An unsupported runtime blocks preflight with `runtime_unsupported_by_sdk`.
- The SDK tariff bound is scoped to its reference request: `tariff.kind: envelope_bound` with `tariff.envelope`. Equal-length content can serialize larger through JSON escaping. Totals are `scenario_estimate` or `unknown`, escrow and opening fee are reported separately, and preflight statuses are `scenario_estimated` and `scenario_within_wallet`. Every preflight carries `spendAuthorization: none`. Shortfalls state whether they are against the signed minimum or the modeled scenario.
- Every requested offer page is tracked. A failed interior page is counted in `failedPages` and makes the scan incomplete. The eight-page budget is global across feeds and models; skipped combinations are reported (`OFFER_SCAN_BUDGET_EXHAUSTED`).

Documentation, positioning and privacy:

- Removed the "What only FLOP Inspect does" section and the redaction distinction from FLOP Doctor. The comparison credits FLOP Doctor, FLOP Watch, FLOP Lens and the official CLI's precision and signature checks.
- Stale-head findings have origin `unknown`, since a local clock error looks the same.
- The docs state that the closing-block search is verified on the captured runtime only, and that redaction is not anonymity: small censuses and single channels can reveal individual values.
- The replay capture was re-recorded from public Testnet at finalized block 774120 (runtime 1014047). The 500-record census at block 770000 reproduces unchanged: 122 held records, 796409935368423034260 planck.

The tool remains read-only and keyless.

## 0.4.1 · 2026-12-04

A corrective release that resolves the findings of an external review of v0.4.0. Where a recommendation was not adopted as suggested, the reason is given below.

Preflight and estimate:

- A nonempty candidate set is now blocked when every candidate definitively fails, even when candidates fail for different reasons: admission for one, the wallet for another, the budget for a third. v0.4.0 checked each reason across all candidates separately, and could then return an inconclusive warning with exit 0. Each candidate now carries `rejectedBy` and a `verdict` of `rejected`, `qualified` or `unresolved`, and `blockReasons` gains `every_candidate_rejected`. Unknown and incomplete estimates stay `unresolved` and never block.
- In wallet mode, a failed or empty read of the account or the existential deposit is a fatal error (exit 3) instead of a silent pass. A wallet covers a candidate only when its escrow fits the spendable balance and escrow plus the existential deposit fits the free balance.
- The cheapest total is chosen among qualified candidates only, so `estimate --budget` honours the budget. Summaries give the count of qualified, rejected and unresolved candidates and name missing data. `data.preflight` adds `candidateCount`, `qualifiedCount`, `rejectedCount`, `unresolvedCount` and `rejections`.

Package reproducibility:

- Installing the v0.4.0 tarball with npm 11.17.0 resolved `@polkadot/types` 17.0.2 at the top level next to nine nested 17.0.1 copies, because the SDK's `^17.0.1` range is re-resolved. npm does not apply a package's shrinkwrap exactly when it installs the package as a dependency or globally. The stderr warning about multiple `@polkadot/types` versions came from this drift. The v0.4.0 release note, which called the copies identical and the locked tree enforced, was wrong.
- `@polkadot/types` is now an exact dependency (`17.0.1`). Dependency and global installs resolve a single copy and print no warning. The only remaining difference from the lock is the type-only `undici-types`.
- The README documents a reproducible installation: unpack the tarball and run `npm ci --omit=dev --ignore-scripts`. The package smoke test checks both methods from the packed tarball. The unpacked install must reproduce the shrinkwrap exactly.
- Not adopted: bundling dependencies. The installed dependency tree is about 233 MB, and pinning plus unpacked `npm ci` gives an exact tree without it.

Escrow census:

- `--at-block <height>` pins the census to a finalized block, and `--at-hash <0x…>` verifies its canonical hash. A height above the finalized head, an unknown or inconsistent block or a hash mismatch reports `ESCROW_CENSUS_BLOCK_REJECTED` with the reason. If the node no longer serves the block's state, the census reports `ESCROW_HISTORICAL_STATE_UNAVAILABLE` and exits 3, and never substitutes another block. `escrowCensus.block` records the number, hash, basis, hash verification and runtime version.
- Held escrow is classified by release path, using the gating maps `Disputes`, `ToplocEscalations`, `SettlementTariffPay`, `ForwardPositions` and `ChallengeWindowExtensions`:
  - `fullAgentRefund`: `timeout`, `expire_force_open`, `expire_toploc_escalation`
  - `settlementPayable`: `finalize`, which pays the miner's posted tariff first. The agent remainder is labeled an upper bound before the refund penalty.
  - `disputed`: open disputes and TOPLOC escalations
  - `otherUnverified`: forward channels, a missing tariff, an extended challenge window
  - not yet actionable

  v0.4.0 counted every Settling channel past its challenge window as recoverable, without checking disputes, escalations or the miner's tariff. New codes are `ESCROW_DISPUTED_OR_FROZEN`, `ESCROW_PAYOUT_UNVERIFIED` and `ESCROW_GATING_MAPS_INCOMPLETE`.
- "Recoverable" is renamed to "actionable", meaning a permissionless call passes its deadline guard. There is no keyless dry run. `ESCROW_STUCK_RECOVERABLE` becomes `ESCROW_ACTIONABLE_PAST_DEADLINE`, with `evidence.legacyCode` until 0.5.0. `recoverableNow*` fields become `actionableNow*`.
- The census starts at an offset derived from the census block hash instead of the start of the key space. Channel IDs include an agent-chosen nonce, so fixed-order sampling could be targeted by grinding.
- `extrapolation` is replaced by `estimates`. v0.4.0 scaled by the rank of the n-th record, which overstates totals by n/(n − 1). The census now uses the unbiased rank-conditioning Horvitz-Thompson estimator with the (n+1)-th key's rank, an unbiased variance estimate and the standard error of every estimate.
- Escrow values are heavy-tailed, so a normal two-sided interval can undercover. Every estimate carries a one-sided 95% lower bound. A two-sided interval is shown only where Cochran's skewness rule holds and at least 30 sampled records contribute, and `intervalBasis` says otherwise. Diagnostics include skewness, effective sample size and the largest value's share. A class with no sampled record reports a count upper bound. A complete census is exact.
- Arithmetic is BigInt in planck throughout. Displays are rounded to the precision their standard error supports. Simulations in `test/census-stats.test.mjs` check the bias, the variance estimate and heavy-tail coverage.
- Not adopted as suggested: a two-sided normal interval for every escrow sum, and a count correction ((n − 1)/U₍ₙ₎) applied to value sums. Simulation showed the former undercovers under heavy tails. The latter is unbiased for counts only and gives no variance estimate. See [docs/escrow-methodology.md](docs/escrow-methodology.md).

Error origins:

- No error defaults to origin `upstream` anymore. Unclassified errors are `unknown`. Runtime, SDK and local package codes are `compatibility`. Refused methods, response size and read limits and redirects are `local_implementation`. Failures of a user-supplied endpoint are `configuration`. `upstream` is kept for answers a public service actually gave, such as an HTTP status, a degraded health report or a stale finality reading. `finding()` rejects an invalid origin.
- `HEAD_TIMESTAMP_*` findings are now `likely`, because a wrong local clock gives the same reading. `TURN_TIMEOUT_60S` is `unknown`.

Channels and diagnostics:

- Runtime `1014047` closing events `AuditDataForfeited`, `UnrecoverableTranscriptVoided`, `FraudUpheld` and `ToplocFraudUpheld` are recognized, with codes `CHANNEL_AUDIT_FORFEIT_CONFIRMED`, `CHANNEL_TRANSCRIPT_VOIDED_CONFIRMED`, `CHANNEL_FRAUD_UPHELD_CONFIRMED` and `CHANNEL_TOPLOC_FRAUD_UPHELD_CONFIRMED`. Each reports the miner payment, agent refund and slashed amount its event carries. Fraud events carry no refund amount, so `refundAmountBasis` is `not_in_event` and the refund stays unresolved.
- `diagnose` parses the CLI 0.11.0 `DirectSessionError` envelope (`code: SESSION_FAILED` with `diagnostics.failure` and `diagnostics.recovery`), from raw or framed stderr. It reports the failure stage and code and the recovery outcome: refunded, settlement posted, rejected or unresolved. Values outside the SDK's vocabulary report `DIRECT_SESSION_DIAGNOSTICS_UNRECOGNIZED`, and the channel ID is never echoed.

Redaction:

- Shareable reports no longer include a channel's closing block (`terminalProof.block`) or the census's largest overdue block count. Both could identify a channel on a public explorer. Aggregate census figures keep their census block for reproducibility. The redacted census is reduced to the bucket totals.

## 0.4.0 · 2026-12-04

0.3.1 was never released. Its fixes ship here together with the following changes.

New commands:

- `estimate` prices one session turn without a wallet. `preflight` uses the same estimate and adds wallet affordability. Each total is labeled `upper_bound`, `lower_bound` or `unknown`, and `data.preflight.mode` is `estimate` or `wallet`.
- `escrow` takes a census of ComputeChannel escrow at one finalized block: locked funds, channels past a recovery deadline, the recovery call for each and the escrow it would release. `--max-records` bounds the read (default 10,000, max 50,000). `coverage.complete` says whether every record was read. `totalsBasis` is `observed_complete` or `observed_lower_bound`: every count and sum is an observation at that block. Only `extrapolation` (`kind: estimate`) scales a partial census to the network from the uniform key-hash share covered, and the finding summary labels it as a statistical estimate, not an observation. Shareable reports keep `totalsBasis` next to the census aggregates. New codes are `ESCROW_CENSUS_COMPLETE`, `ESCROW_CENSUS_PARTIAL`, `ESCROW_STUCK_RECOVERABLE` and `ESCROW_STATE_UNRECOGNIZED`.

Security:

- IPv6 answers are now fully expanded before the address check. Compressed forms such as `2001::1` and reserved ranges (`2001::/23`, `2001:db8::/32`, `2002::/16`, `3fff::/16`, and everything outside `2000::/3`) used to pass as public and are now refused. `192.88.99.0/24` is refused too.
- `state_getKeysPaged` joins the read-only RPC allowlist for the escrow census.

Pricing and offers:

- The tariff now comes from the official SDK's worst-case turn bound (`worstCaseTurnGn` with the miner's catalog price) instead of a fixed per-byte proxy that overstated a default 7B turn about 58 times. Offers carry `tariff.kind` and the reason when it is unknown (`OFFER_TARIFF_UNKNOWN`).
- Offers are ranked across a bounded scan of up to eight pages by budget fit, known tariff and escrow before the 50 most relevant are verified. Affordable offers late in the indexer's order were previously never sampled. `offersSummary` reports `pagesRead`, `rowsScanned`, `reportedTotal`, `scanComplete`, `uniqueCandidates` and `selectionBasis`. `partial` stays true whenever fewer offers were verified than found.
- The gateway catalog outgrew the 512 KiB response cap, which made every model filter report `MODEL_FILTER_NO_MATCH`. The catalog cap is now 4 MiB, and an oversized or failed catalog is reported.
- `FEE_CONGESTION_HIGH` is now a warning with origin `upstream`. Congestion no longer blocks preflight: it raises the quoted opening fee, which is part of each total, and `PREFLIGHT_FEES_CONGESTED` says so. Preflight blocks only on untrustworthy chain state, failed admission for every candidate, or a wallet or budget that cannot cover any candidate, and lists the reasons in `blockReasons`.
- Miner probes have per-probe deadlines and report `reachable`, `http_error`, `unreachable` or `refused`. New codes are `MINER_PROBES_REACHABLE`, `MINER_PROBES_INCOMPLETE` and `MINER_PROBES_NOT_PERFORMED`.

Channels and runtime:

- `channel` now handles every on-chain state. A `Closed` record used to pass with no finding. It now locates the closing block by searching historical storage (`--at-block` becomes optional), confirms the closing event there and reports the outcome: `CHANNEL_SETTLED_CONFIRMED`, `CHANNEL_REFUNDED_CONFIRMED`, `CHANNEL_FORCE_OPEN_EXPIRED_CONFIRMED`, `CHANNEL_DEGRADED_REFUND_CONFIRMED`, `CHANNEL_TOPLOC_REFUND_CONFIRMED` or `CHANNEL_FORWARD_SETTLED_CONFIRMED`. If no event is found, it reports `CHANNEL_CLOSED_OUTCOME_UNRESOLVED` with the reason.
- Force-opened `PendingAck` channels used to pass with no finding. They now report `CHANNEL_FORCE_OPEN_PENDING`, or `CHANNEL_FORCE_OPEN_EXPIRABLE` with an `expire_force_open` fee quote once `ackDeadline` has passed. `wallet` counts them as stuck and names the recovery call for every stuck channel.
- An ID with no record reports `CHANNEL_NOT_FOUND`. Records persist after close, so this no longer suggests that the channel settled. An unknown state variant reports `CHANNEL_STATE_UNRECOGNIZED`. Every `channel` run now emits at least one channel finding.
- Voucher campaign status now comes from `Campaign.Campaign` instead of `RetainedMint.Cutoff`, which is never cleared. New codes are `VOUCHER_CAMPAIGN_ACTIVE` (with its end date), `VOUCHER_CAMPAIGN_EXPIRED`, `VOUCHER_CAMPAIGN_CLOSED` and `VOUCHER_CAMPAIGN_INACTIVE`. `--light` decodes the variant only and reports it as likely. `VOUCHER_ASSET_PIN_MISMATCH` flags a pinned asset that is not a campaign instrument. `data.voucherCampaign.firstActiveBlock` carries the cutoff value.
- Without `--address`, a same-extrinsic voucher issuance reports `VOUCHER_RECIPIENT_CANDIDATE` instead of an unresolved warning.
- DNS, connection and timeout failures report origin `unknown` with confidence `likely` instead of a confirmed upstream fault. A failing `--rpc` or `--compare-rpc` host reports origin `configuration`, and `RPC_UNAVAILABLE` names the endpoint actually used. `FAUCET_UNREACHABLE` follows the same rule.
- Runtime hook events that close a channel are now recognized. Hook rows never attribute voucher issuance.
- The recovery deadline boundary follows the official SDK: `expire_force_open` and `timeout` are eligible once the finalized block is past `ackDeadline` or `openedAt + maxDuration`.
- Runtime compatibility rows state their basis (bundled SDK export, dependency range, published wheel allowlist or release record), and the recommendation names whether the bundled SDK qualifies the runtime.

Deprecations:

- `CHANNEL_ABSENT_UNVERIFIED` is replaced by `CHANNEL_NOT_FOUND`, which carries `evidence.legacyCode` until 0.5.0.
- `RetainedMint.Pending` is a per-block buffer that is empty between blocks, so it is no longer read. `data.wallet.pendingVoucher` stays `null` until 0.5.0, and `VOUCHERS_PENDING_MINT` is removed.

Other changes:

- Added `scripts/capture-rpc.mjs` and a recorded capture of public Testnet RPC and HTTPS responses. Tests now run the real decoders, transport, offer ranking, estimate and census against it and fail on any unrecorded request.
- Shareable reports keep `channel.onChainState`, `terminalProof.outcome`, `voucherCampaign.status` and the preflight mode, status and congestion as fixed values, plus census aggregates.
- Restored the standard MIT license text and moved attribution to `NOTICE`.
- The scheduled public RPC compatibility check now also runs `estimate` and `escrow` on Testnet and Devnet, with the default offer bounds and a 500-record census.

## 0.3.0 · 2026-12-04

- Renamed the package and primary executable to FLOP Inspect. Kept the legacy alias and its schema label.
- Added metadata-independent public RPC checks, optional peer corroboration and independent gateway, faucet and indexer results.
- Compared the gateway catalog with bounded signed offer samples, added miner registration and stake evidence, and separated admission checks from service readiness.
- Added read-only paid inference preflight for estimated escrow, opening fees and wallet affordability.
- Distinguished settlement and voucher RPC observations from offline cooperative receipt, saved readiness and committee checkpoint verification.
- Added a JSON Schema, stable diagnostic fingerprint and opt-in shareable report projection.

## 0.2.0 · 2026-12-04

- Qualified Testnet and Devnet runtime `1014047` against the published SDK `0.15.0` allowlist. Added explicit compatibility results for installed packages where release evidence is available.
- Switched Testnet offer discovery to the official mailbox. Verify spot offer signatures against network genesis, and report finalized nonce, fee profile, model and calibration evidence. Keep the advertised escrow minimum separate from transaction fee pressure.
- Added runtime call fee estimates using unsigned call bytes, and historical settlement and refund inspection with `channel --at-block`.
- Hardened faucet identity, freshness and signing hold checks. Added offline diagnosis for queue pressure, cap limits, missing spend and ambiguous claim outcomes.
- Hardened transport with a read-only RPC allowlist, validated socket DNS results, TLS, bounded responses and disabled redirects. Added finding origins for agent routing.
- Added locked tarball installs, cross-platform CI and a scheduled read-only public compatibility check.
