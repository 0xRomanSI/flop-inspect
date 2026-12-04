# FLOP tooling comparison

Reviewed 2026-12-04 from public project documentation, released packages and public interfaces. The tools serve different users and may evolve. This page compares FLOP Inspect with the official tooling and three community projects. It makes no claim about tools it does not list.

## Overlap with official tooling

The official CLI, SDK and services come first for operator actions, sessions and inference. FLOP Inspect reuses their read primitives and does not replace them.

| Official capability | Relationship |
| --- | --- |
| CLI offer listing (`flop session offers`) | Since CLI 0.10.6 it checks the exact model hash and precision, offer signatures, fee profile, turn bound, duration, `minEscrow`, expiry and unused nonce without a signer. FLOP Inspect applies the same identity and signature checks (the precision check since v0.5.0) and adds miner registration, stake and calibration evidence and a ranked bounded scan. The official CLI remains the reference for these checks. |
| SDK session estimation (`estimateSession`, `worstCaseTurnGn`) | FLOP Inspect calls the SDK's pure pricing functions. `estimateSession` needs the checkpoint's architecture file, which is not a public read, so FLOP Inspect reports the worst-case bound for one reference request and labels it as conditional on that envelope. |
| SDK recovery path (`expire_force_open`, `timeout`, `finalize`) | FLOP Inspect applies the same deadline rules and reports whether the deadline condition holds. That is not an authorization or a dry run. It never submits a call. |
| Hosted read-only MCP service (`mcp.flop.network`) | An official agent integration, Devnet only at review time. FLOP Inspect is a local, keyless CLI for both networks, with a versioned JSON report and an agent skill. |

## Community tools

| Project | Documented strengths | Where FLOP Inspect fits |
| --- | --- | --- |
| [abarto666/flop-doctor](https://github.com/abarto666/flop-doctor) | Zero-dependency Node watchdog with read-only probes, miner checks, diagnosis, JSON output and documented report redaction. | Adds metadata-dependent channel and escrow reads, signed offer and receipt checks and optional peer corroboration. Both offer redacted reports. |
| [tarikcaykara/flop-watch](https://github.com/tarikcaykara/flop-watch) | Long-running Prometheus and Grafana observability for public FLOP endpoints, cadence, finality and service health. | Point-in-time command output for scoped operator or agent investigations with wallet, escrow, settlement and offline evidence checks. |
| [yu3ver/flop-lens](https://github.com/yu3ver/flop-lens) | Browser-based Testnet wallet explorer, indexed history, watchlists, channel inspection and miner preflight with a fresh readiness challenge. The app source is unpublished. | Scriptable reports, two network profiles, explicit trust inputs for offline evidence, a shareable projection and no hosted account requirement. |

## What FLOP Inspect adds in this release

These are operations verified for v0.5.0. They are not claims of exclusivity.

- **Closing-block forensics.** A `Closed` channel record is traced to the block that closed it by searching historical storage, and the outcome is confirmed from the closing event there. The search depends on historical state and is tested on the recorded runtime `1014047` capture.
- **Block-pinned escrow census.** A deterministic, reproducible enumeration of channel records at one finalized or pinned block, classified by release path with gate reads at that block. It reports observations only and is complete only when the whole map was read.
- **One classifier for channel, wallet and census.** The same gates and deadline rules decide each class, and unread gates are reported as unverified.
- **Signer-free cost scenario.** The official SDK's worst-case bound for one reference request plus a separate fee quote, labeled as a scenario estimate.
- **Replay-tested decoding.** The decoders and transport run in tests against a recorded public Testnet capture, and any unrecorded request fails the test.

FLOP Watch, FLOP Lens and FLOP Doctor each cover ground FLOP Inspect does not, such as continuous metrics history, an indexed wallet explorer with a fresh miner readiness challenge, and a long-running watchdog.

FLOP Inspect uses its existing MIT-licensed code and published dependencies. The community projects informed the comparison. Their source code and assets were not incorporated.
