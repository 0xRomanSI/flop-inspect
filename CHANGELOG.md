# Changelog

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
