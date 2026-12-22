# Migration guide

## From v0.7.1 to v0.7.2

v0.7.2 adds support for runtime `1014058`. The envelope, `dataContract: 3`, command names, flags and exit codes are unchanged. One field and one finding code are added.

| Area | Change |
| --- | --- |
| `runtime`, `check` | On runtime `1014058` the bundled SDK row (`basis: bundled_sdk_export`, now `0.18.0`) is supported and `RUNTIME_SDK_COMPATIBLE` is reported. v0.7.1 reported `RUNTIME_UNSUPPORTED_BY_SDK`. The CLI row is `0.13.0`, the Python row `0.8.0`. |
| `data.compatibilityMatrix` | New release records: SDK `0.17.2`, CLI `0.12.2`, `flop-sdk` `0.7.2`. |
| `channel`, `wallet`, `escrow` | Records and closing events read under `1014058` are interpreted on Testnet. Layouts are now qualified per network, and `1014058` is not qualified on Devnet, which still ran `1014057`. `runtimeGate.qualifiedLayouts` lists the versions for the selected network. |
| `channel`, no record | New finding `CHANNEL_RECORD_COMPACTED`: the channel was closed and the runtime has deleted its record. `CHANNEL_NOT_FOUND` has confidence `unknown` when that could not be checked. |
| `data.channel.recordCompaction` | New field: `compacted`, `no_tombstone`, `not_supported` or `unknown` for an absent record, otherwise `null`. |
| Basis strings | Texts that name the SDK version behind a rule now name `0.18.0`. The rules are unchanged. |

## From v0.7.0 to v0.7.1

v0.7.1 adds support for runtime `1014057`. The envelope, `dataContract: 3`, command names, flags and exit codes are unchanged, and no field is added or removed.

| Area | Change |
| --- | --- |
| `runtime`, `check` | On runtime `1014057` the bundled SDK row (`basis: bundled_sdk_export`, now `0.17.2`) is supported and `RUNTIME_SDK_COMPATIBLE` is reported. v0.7.0 reported `RUNTIME_UNSUPPORTED_BY_SDK`. The CLI row is `0.12.2`, the Python row `0.7.2`. |
| `data.compatibilityMatrix` | New release records: SDK `0.16.0`, CLI `0.11.1`, `flop-sdk` `0.7.1`. |
| `channel`, `wallet`, `escrow` | Records and closing events read under `1014057` are interpreted; v0.7.0 reported them as raw observations under an unqualified runtime. |
| Basis strings | Texts that name the SDK version behind a rule now name `0.17.2`. The rules (deadline conditions, the 50x and 5,000x open ceilings, readiness and v2-turn diagnostics) are unchanged. |

## From v0.6.1 to v0.7.0

v0.7.0 corrects positive results that the evidence did not support. The envelope `flop-inspect/v1`, command names, flags and exit-code meanings are unchanged, but several fields change meaning, so reports carry **`dataContract: 3`**. Check `dataContract === 3` before applying the mappings below; treat `2` as the v0.5.0–v0.6.1 contract.

Outcomes that can change for the same chain state:

| Area | v0.6.1 | v0.7.0 | What to do |
| --- | --- | --- | --- |
| `preflight` recovery (FI-01) | A wallet could qualify on whichever recovery call was quoted. | Only the required call counts (`timeout` for the modeled signed-offer open). Without it the candidate is `unresolved` and the run `inconclusive` (exit 0, exit 1 with `--strict`). | Treat `recoveryFee.complete: false` as "affordability unknown". |
| Unqualified runtime (FI-02) | `channel`, `wallet` and `escrow` classified records on any runtime. | They report raw observations and new warn findings; no `CHANNEL_STUCK_TIMEOUT_ELIGIBLE`, `WALLET_HAS_STUCK_CHANNELS` or `ESCROW_PAST_DEADLINE_CONDITION`. | Read `runtimeGate.status`; only `supported` carries semantic fields. |
| Unknown held status (FI-02) | Unrecognized records had `held: false` and a complete census stayed `observed_complete`. | `held: null`, excluded from held sums, reported in `observed.heldStatusUnknown`; `totalsBasis: observed_complete_held_status_unknown_for_some` and `observedFloor` set. | Treat held totals as floors unless `totalsBasis` is `observed_complete`. |
| Closing-block search | Decoded every probed block with the head runtime's types. | Verified layouts only; new `terminalBlockSearch.reason` values `runtime_layout_unqualified`, `closed_before_qualified_history`, `historical_runtime_unavailable`, and `qualifiedFrom`. | An unresolved close can be named with `--at-block`. |
| Spot price (FI-03) | A catalog price could replace a zero or missing chain price in an `envelope_bound`. | `tariff.kind` can be `refused` (offer blocked, `chainPriceAccepted: false`) or `unknown` with `catalogScenario`. | Never read `catalogScenario` as an escrow bound. |
| SDK fee ceiling (FI-04) | Compared the median of up to nine samples. | Compares the finalized head; `FEE_SDK_OPEN_CEILING_UNKNOWN` when the head read fails. `FEE_ABOVE_SDK_OPEN_CEILING` confidence is `likely`. | Use `data.feeMultiplier.sdkDefaultOpenAdmission`. |
| Forward settlement (FI-05) | `paid: true` from the event name. | `paid` from the decoded amount; a non-delivered disposition is `warn`. | Read `terminalProof.disposition` and `paidBasis`. |
| `diagnose` (FI-07) | Generic readiness text gave `MINER_SIGNED_UNREADY` (confirmed). | `MINER_READINESS_UNVERIFIED` unless the exception name is present; `MINER_SIGNED_UNREADY` and `FEE_MULTIPLIER_CEILING_REFUSED` are `likely`. New `DIRECT_SESSION_TERMINAL_OUTCOME_REPORTED`. | Pass the exception name to keep the distinction. |
| Unqualified runtime, absent record | `CHANNEL_NOT_FOUND` (confirmed), with a record-retention statement. | `CHANNEL_ABSENT_RUNTIME_NOT_QUALIFIED` (warn, unknown confidence): the observation only. | Treat it as "not established". |
| Faucet flags | A string such as `"false"` in `funded` or `claimService.indexerReady` counted as not false. | A non-boolean flag is invalid: no `FAUCET_AGENT_LANE_READY`, new `FAUCET_STATUS_FIELD_INVALID`. | Read `fundedFlagState` and `indexerReadyFlagState`. |
| Exit status | — | Derived from the report actually written; a fallback error report exits 3. | None. |
| `checkpoint` (FI-08) | Accepted out-of-range numeric fields. | `CHECKPOINT_FIELD_OUT_OF_DOMAIN` (exit 1). | Supply exact u32 and safe-integer values. |

Field changes:

| Field | Change |
| --- | --- |
| `data.preflight.recoveryFee` | New `modeledOpening`, `requiredCalls`, `complete`, `missingRequired`, `calls[]` (`call`, `required`, `status`: `quoted`/`unavailable`/`read_failed`, `raw`, `block`) and `observedBlock`. `raw` and `call` now describe the required quote only; `quoted` is kept. |
| `data.preflight.candidates[].worstCaseBasis` | `scenario_total_plus_required_recovery_quote` (was `…_largest_recovery_quote`). |
| `data.preflight.defaultClientPolicy` | New: `feeCeiling` (`admitted`/`refused`/`unknown`/`not_checked`), `headMultiplier`, `headBlock`, `ceiling`. |
| `data.feeMultiplier` | New `head` (`block`, `raw`, `multiplier`, `status`), `sdkDefaultOpenCeilingRaw`, `sdkDefaultOpenAdmission`, `sdkDefaultOpenAdmissionBasis`. With no readable sample on a live run, the object is present with null statistics. |
| `data.channel.runtimeGateStatus` | New, also in the redacted projection. |
| `terminalEventRuntimeGate.basis`, `terminalBlockSearch.reason` | The event identity is the runtime that executed the block (`parent_state_runtime`, `genesis_block_runtime`, `decoder_runtime_mismatch`, `execution_runtime_unreadable`). New search reason `decoder_runtime_mismatch`. |
| JSON Schema | `dataContract` is required. |
| `data.faucet` (flags) | New `fundedFlag`, `fundedFlagState`, `indexerReadyFlagState`. |
| `data.channel.runtimeGate`, `data.channel.terminalEventRuntimeGate`, `data.channels.runtimeGate`, `data.escrowCensus.runtimeGate` | New runtime qualification records. |
| `data.escrowCensus` | New `semanticBasis`, `runtimeGateStatus`, `heldStatusUnknownCount`, `heldStatusUnknownEscrowFlop`, `observed.heldStatusUnknown`, `block.runtimeBasis`; `actionabilityBasis` can be `not_assessed_runtime_unqualified`. The redacted projection keeps all of these qualifiers; class entries with unknown held status carry `faceEscrowRaw` and `heldStatus: unknown`. New class `runtime_unqualified`. |
| `data.terminalProof` | New `paidBasis`, `disposition`, `refundedRaw`, `minerPaidRaw`, `burnedRaw`, `minerSlashedRaw`, `agentVoucherMintRaw`, `deliveredGn`, `buyerDamagesRaw`. `refundedFlop` has 18 decimals (was 6). `paid` can be `null`. |
| `data.offers[]` | New `chainPriceAccepted`, `tariff.priceResolution`, `tariff.catalogScenario`; `tariff.kind` can be `refused`. `offersSummary.runtimeGate` adds `specName`, `specNameMatches`, `layoutQualified` and the failed and unknown checks. |
| `data.faucet` | New `staleFlag`, `staleFlagState`. `live`, `rawReady`, `indexerReady` are booleans or null; numeric fields are decimal strings or null; `httpHealthStatus` is an HTTP status or null. |
| `data.checkpoint.fields` | Present when `CHECKPOINT_FIELD_OUT_OF_DOMAIN` is reported. |
| New finding codes | `CHANNEL_RUNTIME_NOT_QUALIFIED`, `CHANNEL_TERMINAL_EVENT_NOT_INTERPRETED`, `WALLET_CHANNELS_RUNTIME_NOT_QUALIFIED`, `ESCROW_RUNTIME_NOT_QUALIFIED`, `FEE_SDK_OPEN_CEILING_UNKNOWN`, `MINER_READINESS_UNVERIFIED`, `DIRECT_SESSION_TERMINAL_OUTCOME_REPORTED`, `CHECKPOINT_FIELD_OUT_OF_DOMAIN`, `CHANNEL_ABSENT_RUNTIME_NOT_QUALIFIED`, `FAUCET_STATUS_FIELD_INVALID` (all warn except `CHECKPOINT_FIELD_OUT_OF_DOMAIN`, fail). |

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
