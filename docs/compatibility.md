# Compatibility and verification

Verified on 2026-12-04 against public endpoints and published packages.

| Surface | Testnet | Devnet |
| --- | --- | --- |
| Genesis and finalized runtime | Pinned, `flop-testnet/1014047`, transaction version 2 | Pinned, `tzkv-runtime/1014047`, transaction version 2 |
| Chain state and sample fee APIs | Finality, wallet, channel, fee samples and runtime call quotes | Same public chain reads |
| Faucet | Public identity, health, funding freshness and limits | Public identity, health, funding freshness and limits |
| Gateway | Public health and unauthenticated model catalog | Public health endpoint configured. DNS did not resolve during release verification |
| Signed offer discovery | Official public Testnet mailbox | Optional operator-selected HTTPS feed. No default feed |
| Vouchers | Pinned agent asset, `Campaign.Campaign` status and instruments, `RetainedMint.Cutoff` as the first active block, finalized event attribution | No voucher asset pin |
| Channel history | Closing-block search over historical storage, explicit finalized block, FLOPScan as an optional fallback hint | Closing-block search and explicit finalized block |

The gateway client package was verified at `@flop-labs/client@0.2.3`. Inspect reads public gateway routes without the client or gateway credentials. Mainnet is unsupported.

FLOP Inspect uses the exact `SUPPORTED_SPEC_VERSIONS` export from `@flop-labs/sdk@0.15.0`. Releases `@flop-labs/cli@0.11.0` and `flop-sdk==0.6.0` were checked against published package metadata and the Python wheel. The `DirectSessionError` diagnostics envelope is parsed with the SDK's failure and recovery vocabulary and tested against envelopes built by the SDK's exported `DirectSessionError`. The terminal events `AuditDataForfeited`, `UnrecoverableTranscriptVoided`, `FraudUpheld` and `ToplocFraudUpheld` are decoded with the argument layout of runtime `1014047` metadata. Runtime versions `1014043` through `1014046` are gaps in the current SDK allowlist. A lock or manifest range alone cannot qualify a local installation. Runtime admission is independent of current service availability. Offer admission and preflight also require the finalized transaction version to equal the profile's (2 on both networks); a different version is reported as unsupported. Channel decoding, the closing-block search, block evidence and campaign status are tested against a recorded capture of public Testnet responses (`test/fixtures/rpc-capture-testnet.json.gz`, runtime `1014047`). The capture covers two settlements (blocks 757492 and 502331), a `ForceOpenExpired` close (758221), a timeout refund (760584), an `Open` channel past its deadline, an expired `PendingAck` channel, an ID with no record and a 500-record escrow census pinned at block 770000 with its gating maps. Regenerate it with `node scripts/capture-rpc.mjs` and review the diff. The v0.5.0 capture was recorded on 2026-12-04 at finalized block 774120. The live check also locates the 757492 settlement without `--at-block`. The closing-block search decodes historical records with the connected node's current type registry. It is verified for the captured blocks only. An older storage layout could make the search miss a real close, which is then reported as unresolved, not as a different outcome; compatibility with historical runtimes beyond the capture is not established.

Deadline conditions follow the official SDK (`@flop-labs/sdk` 0.15.0): `timeout` once the finalized block is past `openedAt + maxDuration` and `expire_force_open` once it is past `ackDeadline` (`compute-channel/direct-session` and the warm-pool `oldChannelAction`), and `finalize` once it is at or past `challengeEnd` (`oldChannelAction`, which its source describes as mirroring the pallet's guards). The yellowpaper's call table agrees for the first two: `expire_force_open` is rejected "still within ack window" and `timeout` while "not past max_duration". For `expire_toploc_escalation` and `resolve_timeout_dispute` only the metadata documentation is available, and FLOP Inspect uses the strict comparison, which can report late but never early. The runtime pallet source is not public, so the comparison at the deadline block itself is not directly observed, and the runtime exposes no `DryRunApi`. A met deadline condition is not an authorization: the dispute, escalation, forward, tariff and extension gates are read at the same block, and other pallet guards can still reject a call.

## Official references

- Network identities, chain and public service URLs. [FLOP official links](https://docs.flop.network/docs/official-links)
- Testnet endpoints, public RPC and chain specification. [FLOP Testnet](https://docs.flop.network/docs/network-testnet)
- Mailbox, signed terms, exact quantities, endpoint proof and channel reconciliation. [Signed miner offer guide](https://docs.flop.network/docs/send-to-specific-miner)
- Protocol and settlement specification. [FLOP Yellowpaper](https://github.com/flop-labs/yellowpaper)
- Published compatibility evidence. [TypeScript SDK](https://www.npmjs.com/package/@flop-labs/sdk/v/0.15.0), [CLI](https://www.npmjs.com/package/@flop-labs/cli/v/0.11.0), [Python SDK](https://pypi.org/project/flop-sdk/0.6.0/)
- Faucet policy and operational limits. [Testnet limits](https://faucet.flop.network/limits), [Devnet limits](https://faucet.devnet.flop.network/limits), [Agent onboarding](https://docs.flop.network/docs/agent-onboarding)

## Release verification

Run `npm ci --ignore-scripts`, `npm test` and `npm run test:package`. The pack smoke test installs the packed tarball twice: as a dependency, where it asserts a single pinned `@polkadot/types`, and unpacked with `npm ci --omit=dev`, where the installed tree must equal the shipped shrinkwrap exactly. Both installs run the CLI and must print no duplicate-package warning. Run `npm run test:live -- testnet` and `npm run test:live -- devnet` for public compatibility. Both use a synthetic public address and zero channel ID. They also run `estimate` without a wallet and an `escrow` census bounded to 500 records (`--max-records 500`). The gateway and indexer are checked independently. They require read access to the public sources and can report upstream failures separately from runtime qualification.

Review the packed file list with `npm pack --dry-run --ignore-scripts`. The GitHub Actions workflows test the package on supported Node versions and run the public checks independently of pull requests.
