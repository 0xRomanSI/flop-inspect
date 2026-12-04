# Compatibility and verification

Verified on 2026-12-04 against public endpoints and published packages.

| Surface | Testnet | Devnet |
| --- | --- | --- |
| Genesis and finalized runtime | Pinned, `flop-testnet/1014047`, transaction version 2 | Pinned, `tzkv-runtime/1014047`, transaction version 2 |
| Chain state and sample fee APIs | Finality, wallet, channel, fee samples and runtime call quotes | Same public chain reads |
| Faucet | Public identity, health, funding freshness and limits | Public identity, health, funding freshness and limits |
| Gateway | Public health and unauthenticated model catalog | Public health endpoint configured. DNS did not resolve during release verification |
| Signed offer discovery | Official public Testnet mailbox | Optional operator-selected HTTPS feed. No default feed |
| Vouchers | Pinned agent asset, RetainedMint cutoff and pending storage, finalized event attribution | No voucher asset pin |
| Channel history | Explicit finalized block, with FLOPScan as an optional hint | Explicit finalized block |

The gateway client package was verified at `@flop-labs/client@0.2.3`. Inspect reads public gateway routes without the client or gateway credentials. Mainnet is unsupported.

FLOP Inspect uses the exact `SUPPORTED_SPEC_VERSIONS` export from `@flop-labs/sdk@0.15.0`. Releases `@flop-labs/cli@0.11.0` and `flop-sdk==0.6.0` were checked against published package metadata and the Python wheel. Runtime versions `1014043` through `1014046` are gaps in the current SDK allowlist. A lock or manifest range alone cannot qualify a local installation. Runtime admission is independent of current service availability. Channel events and voucher attribution are covered by offline fixtures. A separate public Testnet replay verified a successful settlement event and matching voucher issuance at block 757492. The repeatable live smoke test uses a synthetic public address and an absent channel ID.

## Official references

- Network identities, chain and public service URLs. [FLOP official links](https://docs.flop.network/docs/official-links)
- Testnet endpoints, public RPC and chain specification. [FLOP Testnet](https://docs.flop.network/docs/network-testnet)
- Mailbox, signed terms, exact quantities, endpoint proof and channel reconciliation. [Signed miner offer guide](https://docs.flop.network/docs/send-to-specific-miner)
- Protocol and settlement specification. [FLOP Yellowpaper](https://github.com/flop-labs/yellowpaper)
- Published compatibility evidence. [TypeScript SDK](https://www.npmjs.com/package/@flop-labs/sdk/v/0.15.0), [CLI](https://www.npmjs.com/package/@flop-labs/cli/v/0.11.0), [Python SDK](https://pypi.org/project/flop-sdk/0.6.0/)
- Faucet policy and operational limits. [Testnet limits](https://faucet.flop.network/limits), [Devnet limits](https://faucet.devnet.flop.network/limits), [Agent onboarding](https://docs.flop.network/docs/agent-onboarding)

## Release verification

Run `npm ci --ignore-scripts`, `npm test` and `npm run test:package`. The pack smoke test installs the candidate into a temporary standalone project and checks the CLI. Run `npm run test:live -- testnet` and `npm run test:live -- devnet` for public compatibility. Both use a synthetic public address and zero channel ID. The gateway and indexer are checked independently. They require read access to the public sources and can report upstream failures separately from runtime qualification.

Review the packed file list with `npm pack --dry-run --ignore-scripts`. The GitHub Actions workflows test the package on supported Node versions and run the public checks independently of pull requests.
