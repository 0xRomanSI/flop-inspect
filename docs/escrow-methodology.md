# Escrow census methodology

`flop-inspect escrow` reads `ComputeChannel.Channels` at one finalized block and reports what it observed, how each held escrow could be released and, for a partial read, a labeled statistical estimate for the whole network. This document states what each number means, what supports it and what it cannot show. It applies to runtime `1014047` and `@flop-labs/sdk` 0.15.0.

## Census block

The census block is the finalized head by default. `--at-block <height>` pins it. FLOP Inspect resolves the canonical hash for that height, checks that the header carries the same number and that the block is not above the finalized head, and probes that its state is served. `--at-hash <0x…>` additionally requires the resolved hash to equal the one supplied, for example from an independent node or explorer. The report records `block.number`, `block.hash`, `block.basis` (`finalized_head` or `pinned_block`), `block.hashVerified` and the runtime `specVersion`.

| Condition | Result |
| --- | --- |
| Height above the finalized head | `ESCROW_CENSUS_BLOCK_REJECTED`, reason `BLOCK_NOT_FINALIZED` |
| No block at the height, or the header disagrees | `BLOCK_UNKNOWN` or `BLOCK_IDENTITY_INCONSISTENT` |
| `--at-hash` differs from the canonical hash | `BLOCK_HASH_MISMATCH` |
| The node no longer serves state at that block | `ESCROW_HISTORICAL_STATE_UNAVAILABLE` and a fatal error (exit 3). No other block is substituted. |

Every count and sum is a function of the state at that hash and of `--max-records`. Two runs with the same block and bound return the same records, classes, observations and estimates.

## What is read

- `Channels`, 250 records per page, up to `--max-records` (default 10,000, max 50,000), plus one key past the last record.
- The per-channel maps that gate a release: `Disputes`, `ToplocEscalations`, `SettlementTariffPay`, `ForwardPositions` and `ChallengeWindowExtensions`. Each map is read in full up to 20,000 entries and reports `complete`, `truncated` or `unavailable`. If any map is not complete, `actionabilityBasis` becomes `deadline_guards_gating_maps_incomplete` and `ESCROW_GATING_MAPS_INCOMPLETE` is raised.
- The census needs the `Blake2_128Concat` hasher on `Channels`. Another layout is refused with `STORAGE_LAYOUT_UNSUPPORTED`.

Escrow is the value recorded in each record at the census block. `Closed` records keep their opening escrow after payout, so they are counted and never summed as held.

## Classes

Each non-closed record is assigned one class, checked in this order: TOPLOC escalation, dispute, then the record state.

| Bucket | Class | Condition at census block B | Release path |
| --- | --- | --- | --- |
| `full_agent_refund` | `open_timeout_eligible` | `Open`, B > openedAt + maxDuration | `timeout` refunds the escrow to the agent |
| | `pending_ack_expirable` | `PendingAck`, B > ackDeadline | `expire_force_open` refunds the escrow to the agent |
| | `toploc_escalation_expirable` | escalation, B > deadline | `expire_toploc_escalation`: inconclusive, escrow to the agent |
| `settlement_payable` | `settling_finalize_eligible` | `Settling`, B ≥ challengeEnd, a `SettlementTariffPay` entry | `finalize` pays the posted tariff (at most the escrow) to the miner, less the audit earmark. The remainder goes to the agent less the refund penalty, so `agentRemainderKind` is `upper_bound_before_refund_penalty`. |
| `disputed` | `disputed_pending` | a `Disputes` entry, B ≤ respondBy | depends on the dispute phase |
| | `disputed_timeout_resolvable` | a `Disputes` entry, B > respondBy | `resolve_timeout_dispute`: the outcome depends on which party is awaited |
| | `toploc_escalation_open` | escalation, B ≤ deadline | settlement frozen until a verdict or the deadline |
| `other_unverified` | `open_forward` | `Open` with a `ForwardPositions` entry | forward-channel settlement; deadlines not evaluated |
| | `settling_tariff_unknown` | `Settling` past challengeEnd, no tariff entry | split unknown; `finalize` may fail closed |
| | `settling_window_extended` | `Settling` with a challenge window extension | effective deadline not verified |
| `locked_not_actionable` | `open_active`, `pending_ack_waiting`, `settling_challenge` | deadline not reached | none yet |

Sources for the guards:

- `timeout` (B > openedAt + maxDuration) and `expire_force_open` (B > ackDeadline) follow the SDK's own refund path in `compute-channel/direct-session` and its `oldChannelAction`. The yellowpaper call table rejects them "not past max_duration" and "still within ack window".
- `finalize` (B ≥ challengeEnd) follows the SDK's `oldChannelAction`, which its source describes as mirroring the pallet's guards. The finalize split comes from the runtime metadata documentation of `finalize` and `SettlementTariffPay`.
- For escalation expiry and dispute timeout only the metadata documentation is available. The strict comparison is the conservative reading: it can report a channel late, never early.
- Settlement freezes under an escalation and the dispute phases come from the `ToplocEscalations` and `Disputes` documentation.

**Actionable** (`actionableNow`) means a permissionless call passes its deadline guard at the census block. The runtime exposes no `DryRunApi`, so no call was dry-run and actionability is a guard evaluation, not a proof that the call would succeed. Each call costs a transaction fee paid by its sender. FLOP Inspect never submits one. Escrow in the full-refund classes belongs to each channel's agent. It is described as releasable by a call, not as recoverable by a third party.

## Sampling design

A partial census must not read records in raw storage order. Channel IDs are `blake2_256` over a domain tag, the genesis, agent, miner and a nonce the agent chooses. An opener can therefore grind nonces to place channels at a chosen key-hash prefix, and the first keys in a fixed order are not a fair sample.

FLOP Inspect starts each census at an offset derived from the census block hash:

```
s = blake2_128("flop-inspect/census-offset/v1" || block hash)
rank(record) = (H - s) mod 2^128      H = the record's Blake2_128 key hash
```

It reads records in increasing rank, wrapping around the key space, and stops after n records or when it returns to the offset. The rank of the next key, as a fraction τ of the key space, is the threshold. When the scan wraps fully, the census is complete and τ is not used. Records created at or before the census block could not know its hash. The design is therefore a bottom-k sample with uniform, value-independent ranks.

## Estimator

For each quantity, one value y is taken per sampled record: escrow, an indicator for a count, or zero outside the class. Conditioned on all other ranks, a record is in the sample exactly when its own rank is below τ, so its inclusion probability is τ (rank conditioning; Cohen and Kaplan, *Summarizing data using bottom-k sketches*, PODC 2007).

```
estimate  T = Σ y / τ
variance  V = Σ y² (1 − τ) / τ²        SE = √V
```

T is unbiased for any fixed population, and V is an unbiased estimate of its variance, because the rank-conditioned weights have zero covariance. v0.4.0 divided by the rank of the n-th record instead of the (n+1)-th. That estimator is biased up by the factor n/(n − 1). For a count, (n − 1)/τ₍ₙ₎ is the classic unbiased correction. The rank-conditioning form is used because it is unbiased for value sums too and comes with a variance estimate. Simulations in `test/census-stats.test.mjs` reproduce the n/(n − 1) bias of the old form, the unbiasedness of the new one and the match between V and the empirical variance.

## Uncertainty and heavy tails

Channel escrow is heavy-tailed. A few large channels can dominate a sum, and a normal two-sided interval can then badly undercover. The report therefore separates three statements:

- **One-sided 95% lower bound**, `max(observed, T − 1.645·SE)`, for every estimate. In simulations with Pareto tails down to α = 1.1 it covered the true total in at least 93% of runs, at a nominal 95%.
- **Two-sided 95% interval**, `T ± 1.96·SE`. It is shown only when Cochran's rule n > 25·G₁² holds, where G₁ is the sample skewness of the zero-filled values, and at least 30 sampled records are nonzero. Otherwise `interval95` is `null` and `intervalBasis` says why: `heavy_tail_cochran_rule`, `too_few_nonzero_observations` or `no_nonzero_observation`.
- **Diagnostics**: skewness, the sample size Cochran's rule requires, the effective sample size (Σy)²/Σy² and the largest single value's share of the observed sum.

With no nonzero sampled record, the estimate is 0 and the report gives only `zeroObservationUpper95Count`, ln(0.05)/ln(1 − τ): with more records than that in the class, missing all of them would have a chance below 5%. A complete census reports `basis: complete_census`, with SE 0 and the observed totals as exact values.

No interval protects against a large mass in records the sample never reached. The lower bound is the conservative statement to quote.

## Precision

Raw values (`…Raw`) are exact BigInt planck strings, and estimates and standard errors are computed in integer arithmetic. Only skewness and diagnostic shares use floating point. `display` values are rounded to the second significant digit of their standard error. Observed sums are exact and keep six decimals.

## Assumptions and limitations

- Key hashes are uniform and independent of channel values. Blake2_128 of an ID that is itself a hash supports this.
- A block author who can choose among candidate blocks could influence the offset. Exploiting this needs collusion with channel openers who placed channels in advance. The census block and its hash are published, so anyone can repeat the scan from another offset, for example at another block.
- The estimate describes the census block only. Deadlines pass and channels close afterwards.
- Actionable classes rest on deadline guards and the gating maps, not on a dry run. The refund penalty and audit earmark on `finalize` are not subtracted from the remainder, which is labeled as an upper bound.
- Escrow on Testnet and Devnet is test value.
- The conservation counters (`TotalEscrowReserved`, `TotalMinerPaid`, `TotalRefunded` and others) are not used. Their exact semantics are not documented publicly, and their residual does not equal the census estimate.

## Reproducing a census

```sh
flop-inspect escrow --network testnet --at-block 770000 \
  --at-hash 0xe3bbba57022bfe05ada643f58c22f704c1db6904692cff7a24e4c2039a0d2c60 \
  --max-records 50000 --output json
```

The RPC must serve historical state for that block. The public Testnet RPC served state more than 300,000 blocks back at release time. The offset, threshold, classes, observations and estimates are deterministic for a given block and `--max-records`.
