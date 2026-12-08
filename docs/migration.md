# Migration guide

## From v0.6.0 to v0.6.1

v0.6.1 adds support for runtime `1014049`. The envelope, `dataContract: 2`, command names, flags and exit codes are unchanged, and new fields are additive.

| Area | Change |
| --- | --- |
| `runtime`, `check` | On runtime `1014049` the bundled SDK row (`basis: bundled_sdk_export`, now `0.16.0`) is supported and `RUNTIME_SDK_COMPATIBLE` is reported. v0.6.0 reported the runtime as unsupported. The CLI row is `0.11.1`, the Python row `0.7.1`. |
| `data.compatibilityMatrix` | New release records: SDK `0.15.1` and `0.15.0`, CLI `0.11.0`, `flop-sdk` `0.6.0`. |
| `data.feeMultiplier` | New `sdkDefaultOpenCeiling` (`"50"` from runtime `1014049`, `"5000"` before it). |
| Findings | New `FEE_ABOVE_SDK_OPEN_CEILING` (warn) and, in `diagnose`, `FEE_MULTIPLIER_CEILING_REFUSED`, `MINER_SIGNED_UNREADY` and `CHAT_TURN_V2_REQUIRED` (warn). |
| `RPC_UNAVAILABLE` | `evidence.errorCode` can be `RPC_RATE_LIMITED`, with `httpStatus: 429` and `retryAfterSeconds`, and the origin is then `upstream`. |

## From v0.5.0 to v0.6.0

v0.6.0 makes `preflight` recovery-aware. The envelope, `dataContract: 2`, command names and exit codes stay the same, and all v0.5.0 fields keep their meaning. New fields are additive.

| Area | Change |
| --- | --- |
| `preflight` status | A wallet-mode candidate whose scenario total plus the larger recovery quote exceeds the wallet is now rejected with `rejectedBy: ['recovery']`. When every candidate is rejected, the run is `blocked` (exit 1) with block reason `wallet_cannot_fund_recovery_for_any_candidate`. v0.5.0 reported such a wallet as `scenario_within_wallet` (exit 0). The budget comparison is unchanged. |
| `data.preflight.rejections` | Gains the key `recovery`. |
| `data.preflight.candidates[]` | New: `escrowShareOfTotal`, `recoveryFeeRaw`, `recoveryFeeKind`, `worstCaseRaw`, `worstCaseFlop`, `worstCaseBasis`, `walletCanRecover`. |
| `data.preflight` | New: `cheapestWorstCaseRaw`, `recoveryFee` (`raw`, `call`, `quoted`, `kind`, `basis`, `includedInWalletCheck`). `excludes` is unchanged: it describes the scenario totals, which never contain recovery fees. |
| Findings | New `PREFLIGHT_FEE_DOMINATED` (warn) and `FEE_HISTORY_SAMPLED` (info). |
| `network`, `check` | New option `--fee-history <hours>` and `data.feeHistory`. The redacted projection keeps its aggregates only. |

When no recovery fee can be quoted (an older runtime without the call-info API, or a failed read), nothing is rejected for recovery, but a wallet-mode candidate stays `unresolved` rather than `qualified`, so the run is `inconclusive` instead of `scenario_within_wallet`. On such a runtime the opening fee cannot be quoted either, so v0.5.0 was already inconclusive there. Estimate mode is unaffected.

The recovery quote (`recoveryFee.basis: current_fee_multiplier`) is taken at the finalized block. Recovery is possible only after the channel's deadline, and the fee then can be higher, so a wallet that passes with little margin can still fall short.

## From v0.4.x to v0.5.0

v0.5.0 is a reliability release. It removes functionality whose guarantees did not hold and relabels values whose meaning was broader than their evidence. The report envelope stays `flop-inspect/v1`, command names, flags and exit codes are unchanged, and every existing finding code still exists except where noted. Several machine-readable fields change meaning, so v0.5.0 reports carry a new top-level `dataContract: 2`. Treat a report without `dataContract` as the v0.4.x contract.

1. Download and verify the release archive with the checksums from [v0.5.0](https://github.com/0xRomanSI/flop-inspect/releases/tag/v0.5.0), and install it as in the README.
2. Check `dataContract === 2` before applying the field mappings below.

### Escrow census (`data.escrowCensus`)

| v0.4.x | v0.5.0 |
| --- | --- |
| `estimates` (totals, standard errors, `lower95OneSided`, `interval95`, diagnostics) | Removed. No replacement. A bounded enumeration is not a statistical sample. See the [methodology](escrow-methodology.md#why-v050-removed-the-estimates). |
| `coverage.sampledKeySpaceFraction`, `coverage.thresholdRank` | Removed. `coverage.method` is `deterministic_bounded_enumeration`. |
| `totalsBasis: observed_lower_bound` | `totalsBasis: observed_partial`, plus `scope: bounded_partial_enumeration` and `observedFloor` |
| `actionableNow`, `actionableNowCount`, `actionableNowEscrowFlop` | `observed.deadlineConditionMet`, `deadlineConditionMetCount`, `deadlineConditionMetEscrowFlop`. Only records whose relevant gates were all read count. |
| `fullRefundEligibleEscrowFlop` | `fullAgentRefundEscrowFlop` |
| `settlementMinerPayableFlop`, `observed.settlementPayable.minerPayableRaw`/`Flop` | `settlementTariffGrossFlop`, `observed.settlementPayable.tariffGrossRaw`/`Flop`, `tariffKind: gross_posted_tariff`. The tariff is gross: the audit earmark and the net miner payment are not computed. |
| `observed.settlementPayable.agentRemainder…`, `agentRemainderKind` | `unusedEscrowGrossRaw`/`Flop`, `unusedEscrowKind: gross_before_refund_penalty` |
| `largestActionable` | `largestDeadlineMet` |
| `actionabilityBasis: deadline_guards_with_gating_maps` or `deadline_guards_gating_maps_incomplete` | `actionabilityBasis: some_gates_unverified` when any held record has an unread gate; otherwise `deadline_conditions_with_all_gates_read` |
| — | New: `gateLookups`, `deadlineRules`, `observed.gatesUnverified`, `observed.lockedNotActionable`, classes `gates_unverified` and `settling_state_contradictory`, map status `failed` |
| Finding `ESCROW_ACTIONABLE_PAST_DEADLINE` | `ESCROW_PAST_DEADLINE_CONDITION` (`legacyCode: ESCROW_ACTIONABLE_PAST_DEADLINE`), severity `warn`; origin changes from `upstream` to `unknown` |
| — | New findings `ESCROW_STATE_CONTRADICTORY` and `ESCROW_GATES_READ_PER_ID` |

When a gating map is unavailable, truncated or failed, v0.4.x could still classify a disputed record as a full refund. v0.5.0 reads the missing entries by channel ID at the same block and classifies a record as `gates_unverified` when a gate it needs still cannot be read. A posted tariff above the escrow was capped in v0.4.x; it is now `settling_state_contradictory` and is not interpreted.

### Channel and wallet

- `channel` and `wallet` now use the census classifier and read the dispute, escalation, forward, tariff and extension gates at the record's finalized block. New codes: `CHANNEL_DISPUTED`, `CHANNEL_TOPLOC_ESCALATION_OPEN`, `CHANNEL_TOPLOC_ESCALATION_EXPIRABLE`, `CHANNEL_FORWARD_PATH_UNVERIFIED`, `CHANNEL_SETTLEMENT_TARIFF_UNKNOWN`, `CHANNEL_SETTLING_WINDOW_EXTENDED`, `CHANNEL_SETTLEMENT_STATE_CONTRADICTORY`, `CHANNEL_RECOVERY_UNVERIFIED`, `WALLET_HAS_DISPUTED_CHANNELS` and `WALLET_CHANNEL_ELIGIBILITY_UNVERIFIED`. A channel with an open dispute is no longer reported as finalize-eligible, and a channel with an unread gate is no longer reported as stuck.
- `CHANNEL_SETTLING_FINALIZE_ELIGIBLE` now starts at `finalized >= challengeEnd`, as in the SDK. v0.4.x waited one block longer.
- `data.channel.classification` is new. It includes `class`, `bucket`, `deadlineConditionMet`, `gateStatus`, `unverifiedGates`, `gatesBlock` and `authorization: none`.
- `wallet` channel rows add `class`, `bucket`, `deadlineConditionMet`, `unverifiedGates` and `gatesBlock`, and `data.channels` adds `hintsVerified`, `hintsNotVerified` and `completeness`. `pastDue` is true only when the deadline condition holds with every gate read.
- Terminal proofs: `refundedFlop` is `null` with `refundAmountBasis: not_in_event` for events that carry no refund field, such as `Settled`. v0.4.x reported `0` with basis `event`.

### Offers, estimate and preflight

| v0.4.x | v0.5.0 |
| --- | --- |
| `tariff.kind: upper_bound` | `tariff.kind: envelope_bound`, with `tariff.envelope` describing the one reference request it covers |
| `estimatedEscrowKind: upper_bound` | `estimatedEscrowKind: conditional_envelope_bound` |
| `preflight.status: estimated`, `estimated_affordable` | `scenario_estimated`, `scenario_within_wallet`. `blocked` and `inconclusive` are unchanged. |
| `cheapestTotalKind: upper_bound`, `lower_bound` | `scenario_estimate` or `unknown` |
| — | New: `spendAuthorization: none`, `runtimeGate`, per-candidate `escrowKind`, `signedMinEscrowRaw`, `totalKind`, `totalBasis`, `walletShortfallBasis`, `budgetShortfallBasis` |
| — | Each offer adds `signedPrecision`, `catalogPrecision`, `modelIdentity`, `runtimeSupported`, `admissionBlockers` and `admissionUnknown` |
| — | `offersSummary` adds `pagesRequested`, `pageBudget`, `skippedTasks`, `runtimeGate`, `precisionMismatches` and `identityUnverified`. `failedPages` now counts interior pages. |

New findings: `OFFER_RUNTIME_UNSUPPORTED`, `OFFER_PRECISION_MISMATCH` and `OFFER_SCAN_BUDGET_EXHAUSTED`. A precision or model-hash mismatch and an unsupported runtime or transaction version now block admission, and an unsupported runtime blocks preflight with `runtime_unsupported_by_sdk`.

No status or exit code authorizes spending. Exit 0 means the command completed. Automation must read `status`, the kinds and an external signing policy before any payment.

### Network

`HEAD_TIMESTAMP_STALE` and `HEAD_TIMESTAMP_LAGGING` now have origin `unknown` instead of `upstream`, because a local clock error produces the same observation.

### Redacted reports

The redaction allowlist follows the renamed fields. v0.4.x values such as `estimated`, `upper_bound` and `observed_lower_bound` are not accepted by the v0.5.0 projection. Redaction is not anonymity; see the README.

## From FLOP Doctor v0.2.0

1. Download and verify the FLOP Inspect release archive using the checksums from the [latest release](https://github.com/0xRomanSI/flop-inspect/releases/latest).
2. If an older global install still owns the `flop-doctor` executable, remove it with `npm uninstall -g flop-doctor`. Install the new tarball with `npm install -g --ignore-scripts ./flop-inspect-0.5.0.tgz`.
3. Switch scripts to `flop-inspect` and recognize `flop-inspect/v1`. The included `flop-doctor` alias still emits `flop-doctor/v1`. Case-sensitive finding codes, output mode flags and exit codes carry forward. Reports add fields and source coverage. Parse the envelope and tolerate new finding codes and fields, then apply the v0.5.0 changes above.
4. For Git checkouts, run `git remote set-url origin https://github.com/0xRomanSI/flop-inspect.git` and fetch. The same repository contains the prior commits and v0.2.0 release.

The default Testnet profile remains keyless. `--light` is specific to `network`. Add `--redact` for sharing rather than filtering raw JSON by hand. See `flop-inspect schema --output agent` for the envelope and `jsonSchema`.
