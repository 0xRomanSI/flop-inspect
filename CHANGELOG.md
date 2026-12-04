# Changelog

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
