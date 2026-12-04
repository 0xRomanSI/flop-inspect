# FLOP tooling comparison

Reviewed 2026-12-04 from public project documentation, released packages and public interfaces. The tools serve different users and may evolve.

## Overlap with official tooling

The official CLI, SDK and services come first for operator actions, sessions and inference. FLOP Inspect reuses their read primitives and does not replace them.

| Official capability | Relationship |
| --- | --- |
| CLI offer listing (`flop session offers`) | Since CLI 0.10.6 it checks offer signatures, fee profile, turn bound, duration, `minEscrow`, expiry and unused nonce without a signer. FLOP Inspect runs comparable checks and adds catalog cross-checks, miner registration, stake and calibration evidence, and ranks the whole bounded scan before sampling. |
| SDK session estimation (`estimateSession`, `worstCaseTurnGn`) | FLOP Inspect calls the SDK's pure pricing functions for its tariff bound. `estimateSession` needs the checkpoint's architecture file, which is not a public read, so FLOP Inspect reports the worst-case bound and labels it as one. |
| SDK recovery path (`expire_force_open`, `timeout`, `finalize`) | FLOP Inspect applies the same deadline rules to report eligibility. It never submits a call. |
| Hosted read-only MCP service (`mcp.flop.network`) | An official agent integration, Devnet only at review time. FLOP Inspect is a local, keyless CLI for both networks, with a versioned JSON report and an agent skill. |

## Community tools

| Project | Documented strengths | Where FLOP Inspect fits |
| --- | --- | --- |
| [abarto666/flop-doctor](https://github.com/abarto666/flop-doctor) | Zero-dependency Node watchdog with read-only probes, diagnosis and a machine-readable report. | Adds metadata-dependent protocol analysis, signed offer and receipt checks, optional peer corroboration and report redaction. |
| [tarikcaykara/flop-watch](https://github.com/tarikcaykara/flop-watch) | Long-running Prometheus and Grafana observability for public FLOP endpoints, cadence, finality and service health. | Point-in-time command output for scoped operator or agent investigations with wallet, escrow, settlement and offline evidence checks. |
| [yu3ver/flop-lens](https://github.com/yu3ver/flop-lens) | Browser-based Testnet wallet explorer, indexed history, watchlists, channel inspection and miner preflight with a fresh readiness challenge. The app source is unpublished. | Scriptable reports, two network profiles, explicit trust inputs for offline evidence, a shareable projection and no hosted account requirement. |

## What only FLOP Inspect does, as of this review

- **Closing-block forensics.** A `Closed` channel record is traced to the block that closed it by searching historical storage, and the outcome is confirmed from the closing event there.
- **Network escrow census.** It classifies held escrow by release path across all channel records at one finalized or pinned block, with explicit completeness and, for a bounded scan, an unbiased estimate with standard errors and a heavy-tail-aware lower bound.
- **Honest origins.** Every finding says whether the fault is upstream, in the caller's configuration, a compatibility issue or unknown. Local network failures are never blamed on the network.
- **SDK-bound pricing.** Cost estimates use the official worst-case turn bound and label each value an upper bound, a lower bound or unknown.
- **Replay-tested decoding.** The decoders and transport run in tests against a recorded public Testnet capture, and any unrecorded request fails the test.

FLOP Inspect uses its existing MIT-licensed code and published dependencies. The community projects informed the comparison. Their source code and assets were not incorporated.
