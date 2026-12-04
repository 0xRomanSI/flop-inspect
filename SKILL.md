---
name: flop-inspect
description: Read-only FLOP Testnet and Devnet diagnostics for public services, runtime, offers, wallets, payments, channels and cryptographic evidence.
---

# FLOP Inspect

Use the verified release tarball with Node.js 22 or 24. In a source checkout, install the locked dependencies with `npm ci --ignore-scripts` and run `node bin/flop-inspect.mjs`.

1. Run `flop-inspect check --network testnet --output agent` (or explicitly select Devnet). Use `network --light` when metadata is down. Run `flop-inspect schema --output agent` for the `flop-inspect/v1` envelope.
2. Interpret `verdict`, `findings[].code`, `origin` and `confidence`. Exit 1 means blocked or a strict warning, 2 means invalid input, and 3 means a required read failed. A nonzero exit may include usable JSON on stdout. Use the fingerprint to group equivalent classified failures.
3. Use `offers --model <name-or-hash>` to compare catalog listings, signed offers and chain observations. Use `preflight --address <SS58> --budget <FLOP>` for a one-turn affordability estimate. A passing sample, health endpoint or saved proof does not supply live capacity or authority to make or retry payments.
4. Use `channel <id> --at-block <height>` to inspect historical settlement or timeout. Pass the expected public recipient to corroborate voucher attribution. Do not infer success from an absent active channel, a voucher balance, or an explorer hint alone.
5. Treat `rpc_observation` as the node’s view. Optional peer corroboration is not a proof. Use the offline signature and checkpoint commands only with the documented public evidence and independently sourced inputs. See `docs/evidence.md`.
6. Pipe already redacted error evidence into `diagnose --stdin`. Generate shareable reports with `--redact --output json`. Never supply or transmit wallet exports, passphrases, seed phrases, signing keys, API tokens or credentials.

FLOP Inspect sends public diagnostic reads only. Keep it outside any payment, signing or automated recovery path. Network observations cannot authorize a write. Confirm ambiguous outcomes from fresh finalized state.
