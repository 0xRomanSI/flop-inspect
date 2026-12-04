# Changelog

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
