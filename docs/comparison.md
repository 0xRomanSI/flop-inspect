# FLOP tooling comparison

Reviewed 2026-12-04 from public project documentation, released packages and public interfaces. The tools serve different users and may evolve.

| Project | Documented strengths | Where FLOP Inspect fits |
| --- | --- | --- |
| [abarto666/flop-doctor](https://github.com/abarto666/flop-doctor) | Zero-dependency Node watchdog with read-only probes, diagnosis and a machine-readable report. | Adds metadata-dependent protocol analysis, signed offer and receipt checks, optional peer corroboration and report redaction. The lightweight path still uses the packaged WSS transport. |
| [tarikcaykara/flop-watch](https://github.com/tarikcaykara/flop-watch) | Long-running Prometheus and Grafana observability for public FLOP endpoints, cadence, finality and service health. | Point-in-time command output for scoped operator or agent investigations with wallet, escrow, settlement and offline evidence checks. |
| [yu3ver/flop-lens](https://github.com/yu3ver/flop-lens) | Browser-based Testnet wallet explorer, indexed history, watchlists, channel inspection and miner preflight with a fresh readiness challenge. The app source is unpublished. | Scriptable reports, two network profiles, explicit trust inputs for offline evidence, a shareable projection and no hosted account requirement. |
| [FLOP Network](https://github.com/flop-labs/network), [official CLI, SDK and client](https://docs.flop.network/docs/sdk-references) | The project provides public release notes and feedback intake, operator tooling, signer-free offer inspection, runtime qualification, official codecs, and gateway client integration. | Composes upstream read and verification primitives with independent cross-checks and stable diagnostic findings. Use official tooling for operator actions and inference. |

FLOP Inspect uses its existing MIT-licensed code and published dependencies. The community projects informed the comparison. Their source code and assets were not incorporated.
