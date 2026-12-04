# FLOP Doctor

FLOP Doctor is an independent, read-only CLI for diagnosing FLOP Testnet and Devnet. It inspects public state and explains which evidence points to configuration, runtime compatibility, upstream failures or an unresolved cause. It works without a wallet, signer, gateway key or account.

## Install

Use Node.js 22 or later and npm. From a checked-out release:

```sh
npm ci --ignore-scripts
node bin/flop-doctor.mjs check
```

To install the CLI, download the tarball from the [FLOP Doctor v0.2.0 release](https://github.com/0xRomanSI/flop-doctor/releases/tag/v0.2.0).

```sh
npm install -g --ignore-scripts ./flop-doctor-0.2.0.tgz
flop-doctor --version
```

To make that tarball from a source checkout, run `npm pack --ignore-scripts`. The included npm shrinkwrap pins transitive dependencies.

## Use

Testnet is the default. Pass `--network devnet` for Devnet. Mainnet is unsupported. Both verified networks use test FLOP.

| Command | Evidence |
| --- | --- |
| `check` | Network, runtime, public gateway, faucet and available offer sources. Add `--address` or `--channel` for account or channel reads. |
| `network` | Pinned genesis, finalized head age and lag, recent fee multiplier samples, a runtime fee estimate and public gateway status. |
| `runtime --check-dir PROJECT` | Finalized runtime, transaction version and recognized local SDK or CLI manifests. Use `--sdk-version 0.14.1` to diagnose a specific TypeScript release. |
| `faucet --address ADDRESS` | Faucet identity, signer pin, health dependencies, fresh limits, queue depth when exposed, and optional finalized account context. Only the service can establish grant eligibility. |
| `offers --budget 5 --model qwen3-8b` | Bounded mailbox sample, signature and finalized offer evidence, published escrow minimum and an estimated one-turn tariff. Use `--model HASH` to filter directly by registry identity. |
| `wallet ADDRESS` | Finalized free, reserved and frozen balances, estimated spendable balance, nonce, Testnet voucher holdings and sampled explorer channel hints verified against storage. |
| `channel CHANNEL_ID --at-block HEIGHT` | Finalized storage, escrow and open or challenge deadline. When due, includes an illustrative recovery fee. For closed channels, verify settlement, refund or matching issuance in the specified finalized block. |
| `diagnose --stdin` | Offline classification of redacted FLOP errors, including nested causes. |
| `schema --output json` | Report contract, finding origins and exit codes. |

```sh
flop-doctor check --output agent
flop-doctor runtime --network testnet --sdk-version 0.14.1
flop-doctor offers --budget 5 --prompt-bytes 2048 --max-tokens 512 --json
flop-doctor diagnose --error '{"reason":"faucet_busy","retryAfterSeconds":30}'
```

`--timeout` bounds individual remote reads in milliseconds. Supply a trusted public WSS endpoint with `--rpc` if you need historical state from an archive node. `--indexer` selects a public HTTPS origin for offer discovery. `--probe-miners` optionally requests up to three advertised HTTPS `/health` endpoints and measures reachability only. See [security and report handling](SECURITY.md).

## Interpret the evidence

- **Runtime.** `RUNTIME_UNSUPPORTED_BY_SDK` means the finalized spec or transaction version failed the known release qualification. Install a release that explicitly qualifies that spec. A missing release entry yields an unknown result.
- **Fees and escrow.** The fee multiplier describes variable transaction fee pressure. The fee quote is an illustrative `TransactionPaymentCallApi` estimate at the finalized block with an explicit signed-length allowance. Offer comparison uses the stated minimum and a one-turn estimate based on market price, prompt bytes, output tokens and a workload proxy of 1,000 Gₙ per token. Actual execution depends on metered work, the channel price pin and inclusion-time fees. Keep open and recovery fees separate from escrow.
- **Miners.** A valid signature binds the signed terms to the network and miner. Nonce, fee profile, model status and calibration are observed at finality. Offer pages are sampled, and advertised venue data carries no endpoint authorization. Consult the official SDK guide for signed endpoint ads, miner readiness evidence and routing.
- **Faucet.** An open agent lane with fresh limits can still return `faucet_busy` when the queue is full. Sponsor quota, signing holds, caps and refill spend are distinct conditions. For pending or ambiguous claims, reconcile finalized transfers before repeating any request. For a known refusal, follow its official reason and retry interval.
- **Channels and vouchers.** An absent channel may already have closed or may never have opened. Provide the known finalized event block using `--at-block` when the explorer is unavailable. A terminal event establishes settlement or refund. A separate matching `Assets.Issued` event establishes a voucher mint; use `--address` to filter the recipient. Wallet holdings alone cannot explain prior settlement. Voucher units record Testnet activity.

## Use from an agent

Use `--output agent` for one line of JSON, or `--output json` for indented output. Inspect the verdict, origin, confidence, evidence and source errors before acting. Exact amounts use decimal strings. Unknown values are `null` or omitted when the source is inapplicable. Reports can contain public addresses and transaction hashes supplied to or discovered by the check. Use [SKILL.md](SKILL.md) for invocation guidance.

| Exit | Meaning |
| --- | --- |
| 0 | Checks completed with an `ok` or `warn` verdict. |
| 1 | A finding blocks the requested check, or `--strict` promoted a warning. |
| 2 | Invalid CLI input. Usage errors go to stderr. |
| 3 | A required read or diagnostic could not be completed. Inspect the JSON `errors` array. |

## Test and contribute

```sh
npm ci --ignore-scripts
npm test
npm run test:package
npm run test:live -- testnet
npm run test:live -- devnet
```

The unit suite uses synthetic JSON fixtures. `--fixture PATH` replays supported reads offline from a bounded local JSON file. The live commands use public read endpoints and can expose upstream service changes. The workflows in `.github/workflows` run tests, pack and install the candidate, and check the public Testnet and Devnet separately. See [verified compatibility and official sources](docs/compatibility.md) and [release changes](CHANGELOG.md).

MIT licensed. See [LICENSE](LICENSE).
