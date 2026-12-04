# Escrow census methodology

`flop-inspect escrow` reads `ComputeChannel.Channels` at one finalized block and reports what it observed and how each held escrow could be released. It reports observations only. It does not extrapolate to records it did not read. This document states what each number means, what supports it and what it cannot show. It applies to runtime `1014047`, `@flop-labs/sdk` 0.15.0 and report `dataContract: 2` (FLOP Inspect v0.5.0).

## Census block

The census block is the finalized head by default. `--at-block <height>` pins it. FLOP Inspect resolves the canonical hash for that height, checks that the header carries the same number and that the block is not above the finalized head, and probes that its state is served. `--at-hash <0x…>` additionally requires the resolved hash to equal the one supplied, for example from an independent node or explorer. The report records `block.number`, `block.hash`, `block.basis` (`finalized_head` or `pinned_block`), `block.hashVerified` and the runtime `specVersion`.

| Condition | Result |
| --- | --- |
| Height above the finalized head | `ESCROW_CENSUS_BLOCK_REJECTED`, reason `BLOCK_NOT_FINALIZED` |
| The node returns no header for the hash, or the header disagrees | `BLOCK_UNKNOWN` or `BLOCK_IDENTITY_INCONSISTENT` |
| `--at-hash` differs from the canonical hash | `BLOCK_HASH_MISMATCH` |
| A header read times out or the transport fails | A fatal read error (exit 3). The block's existence is unknown, so it is not reported as unknown. |
| The node no longer serves state at that block | `ESCROW_HISTORICAL_STATE_UNAVAILABLE` and a fatal error (exit 3). No other block is substituted. |

Every count and sum is a function of the state at that hash and of `--max-records`. Two runs with the same block and bound return the same records, classes and observations.

## What is read

- `Channels`, 250 records per page, up to `--max-records` (default 10,000, max 50,000), in a deterministic order described below.
- The per-channel maps that gate a release: `Disputes`, `ToplocEscalations`, `SettlementTariffPay`, `ForwardPositions` and `ChallengeWindowExtensions`, all at the census block. Each map is first enumerated up to 20,000 entries and reports `complete`, `truncated`, `unavailable` or `failed`.
- When a map is not `complete`, its entries for the held records that were read are looked up by channel ID at the same block (`gateLookups`, at most 5,000 records). A lookup that succeeds gives definitive presence or absence. A lookup that fails, or a record over the lookup cap, leaves that gate `unknown`.
- The census needs the `Blake2_128Concat` hasher on `Channels`. Another layout is refused with `STORAGE_LAYOUT_UNSUPPORTED`.

Escrow is the value recorded in each record at the census block. `Closed` records keep their opening escrow after payout, so they are counted and never summed as held.

## Enumeration order

Channel IDs are `blake2_256` over a domain tag, the genesis, agent, miner and a nonce the agent chooses. The census therefore does not start at the lowest key. It starts at an offset derived from the census block hash and reads in key-hash order from there, wrapping once:

```
offset = blake2_128("flop-inspect/census-offset/v1" || census block hash)
```

The order makes a run reproducible from the block reference alone (`coverage.method: deterministic_bounded_enumeration`). It is not a sampling design. A bounded run reads one contiguous window of key hashes, and every run at the same block reads the same window. The records read are not a statistical sample of the network, and nothing is inferred about the records outside the window.

## Scope and observed totals

`scope` is `complete_enumeration` when the walk returned to its offset, and `bounded_partial_enumeration` otherwise. `totalsBasis` is `observed_complete` or `observed_partial` accordingly.

- A complete enumeration gives exact totals for the network at the census block.
- A partial enumeration gives exact totals for the records read. Because escrow is nonnegative, each observed sum is a deterministic lower floor for the network-wide value of the same quantity at that block (`observedFloor.kind: deterministic_lower_floor`). It is not a confidence bound, and no upper bound follows from it.

All `…Raw` values are exact BigInt planck strings. `…Flop` values are truncated to six decimals for display. Use the raw strings for accounting.

## Classes

Every record is classified by the shared classifier (`src/channel-classify.mjs`) that the `channel` and `wallet` commands also use. A gate that can change a record's outcome must be read as present or absent; if it is `unknown`, the record goes to `gates_unverified` with its `provisionalClass` and the names of the unread gates. A present escalation or dispute decides the class even when other gates are unknown, unless the class would assert a refund path.

| Bucket | Class | Condition at census block B | Release path |
| --- | --- | --- | --- |
| `full_agent_refund` | `open_timeout_eligible` | `Open`, no forward position, B > openedAt + maxDuration | `timeout` refunds the escrow to the agent |
| | `pending_ack_expirable` | `PendingAck`, B > ackDeadline | `expire_force_open` refunds the escrow to the agent |
| | `toploc_escalation_expirable` | escalation, B > deadline | `expire_toploc_escalation`: inconclusive, escrow to the agent |
| `settlement_payable` | `settling_finalize_eligible` | `Settling`, B ≥ challengeEnd, no extension, a `SettlementTariffPay` entry not above the escrow | `finalize` pays the verified work amount and refunds non-penalty unused escrow. Reported: the gross posted tariff (`tariffKind: gross_posted_tariff`) and the gross unused escrow (`unusedEscrowKind: gross_before_refund_penalty`). The audit earmark, refund penalty and net miner payment are not computed. |
| `disputed` | `disputed_pending` | a `Disputes` entry, B ≤ respondBy | depends on the dispute phase |
| | `disputed_timeout_resolvable` | a `Disputes` entry, B > respondBy | `resolve_timeout_dispute`: the outcome depends on which party is awaited |
| | `toploc_escalation_open` | escalation, B ≤ deadline | settlement frozen until a verdict or the deadline |
| `other_unverified` | `open_forward` | `Open` with a `ForwardPositions` entry | forward-channel settlement; deadlines not evaluated |
| | `settling_tariff_unknown` | `Settling` past challengeEnd, no tariff entry | split unknown; `finalize` may fail closed |
| | `settling_window_extended` | `Settling` with a challenge window extension | effective deadline not verified |
| | `settling_state_contradictory` | `Settling` past challengeEnd, tariff above the escrow | the protocol rejects such a claim; the state is reported, never capped or interpreted |
| | `gates_unverified` | a gate that could change the outcome was not read | no release path asserted |
| `locked_not_actionable` | `open_active`, `pending_ack_waiting`, `settling_challenge` | deadline not reached | none yet |

Sources for the deadline conditions (`deadlineRules` in the report):

- `timeout` (B > openedAt + maxDuration) and `expire_force_open` (B > ackDeadline) follow the SDK's own refund path in `compute-channel/direct-session` and its warm-pool `oldChannelAction`. The yellowpaper call table rejects them "not past max_duration" and "still within ack window".
- `finalize` (B ≥ challengeEnd) follows the SDK's warm-pool `oldChannelAction`, which its source describes as mirroring the pallet's guards. The finalize split comes from the runtime metadata documentation of `finalize` and `SettlementTariffPay`.
- For escalation expiry and dispute timeout only the metadata documentation is available. The strict comparison is the conservative reading: it can report a channel late, never early.

**A met deadline condition is not an authorization.** `deadlineConditionMet` means the deadline comparison holds at the census block with every relevant gate read. The runtime exposes no `DryRunApi`, so no call was dry-run, and other pallet guards can still reject a call. Each call costs a transaction fee paid by its sender. FLOP Inspect never submits one. Escrow in the full-refund classes belongs to each channel's agent.

## Why v0.5.0 removed the estimates

v0.4.0 and v0.4.1 added network-wide `estimates` to a partial census: a rank-conditioning Horvitz-Thompson total, a standard error, a one-sided 95% lower bound and, behind a skewness gate, a two-sided 95% interval. An independent review showed that these guarantees do not hold for this design, and v0.5.0 removes them rather than repair them. `test/census-counterexamples.test.mjs` reproduces both counterexamples against a frozen copy of the v0.4.1 estimator.

- **A single rotation of a fixed key set is not independent sampling.** The offset rotates every key by the same amount, so the spacing between keys is preserved and the records read are always one contiguous window. A key's inclusion probability is the combined length of the gaps before it, not a common τ. With 1,000 evenly spaced keys, 1 FLOP on indices 0–499 and 100 adjacent records read from each of the 1,000 possible window starts (true total 500 FLOP), the v0.4.1 "95%" lower bound covered the true total for 525 of 1,000 windows. The two-sided interval was issued for 513 windows and covered for 54. In 401 windows no positive record was read.
- **The interval gate selected misleading intervals even under independent ranks.** With 999 records of 1 FLOP and one of 1,000,000 FLOP, 100 records drawn by fresh ranks in each of 1,000 trials (32-bit LCG, seed 98041), the skewness gate issued an interval exactly when the large record was missed. The review reports 899 issued intervals; the rank mapping in the test issues 897. In both, none of them covered the true total.

A design with known inclusion probabilities, such as independently seeded key-space partitions that are enumerated in full, would be new statistical work. It is out of scope for this release.

## Conservation counters

`ComputeChannel` keeps cumulative counters such as `TotalEscrowReserved`, `TotalMinerPaid`, `TotalRefunded`, `TotalBurned`, `TotalAuditEarmarked` and `TotalAuditPaid`. The census does not use them. The yellowpaper (§6.4) describes conservation across net miner payouts, buyer refunds, routed penalties or burns, cumulative audit earmarks and funds still held, and runtime metadata describes `TotalAuditPaid` as paid out of the earmark. The exact definitions of the deployed counters, their migration history and the routing of penalties are not verified here. A residual computed from those counters is a different quantity from a census total, and a difference between them is not evidence of a chain defect.

## Privacy

The census reports aggregates and, in full output, the largest channels whose deadline condition holds, with their IDs. `--redact` keeps only enumerated aggregate fields. Redaction is not anonymity: channel records are public chain state, and in a small census or a small class an aggregate can equal one channel's escrow.

## Limitations

- The observations describe the census block only. Deadlines pass and channels close afterwards.
- A partial enumeration says nothing about the records it did not read, except that network-wide sums are at least the observed sums.
- A block author who can choose among candidate blocks could influence the offset, and so the window read. The census block and hash are published, so anyone can repeat the scan or read the complete map.
- The refund penalty, audit earmark and net miner payment are not computed for settlement-payable records.
- Escrow on Testnet and Devnet is test value.

## Reproducing a census

```sh
flop-inspect escrow --network testnet --at-block 770000 \
  --at-hash 0xe3bbba57022bfe05ada643f58c22f704c1db6904692cff7a24e4c2039a0d2c60 \
  --max-records 500 --output json
```

At release time the public Testnet RPC served this block's state. The run reads 500 records from offset `0xa468dc64de5271056e50757af629c41f`: 378 `Closed` and 122 held. With all five gating maps complete, all 122 held records met a full-agent-refund deadline condition, for a total of 796,409,935,368,423,034,260 planck (796.409935368423034260 test FLOP). That is a statement about those 500 records at that block. It is not a network-wide figure, and it shows neither that any recovery call would succeed nor who may submit one.
