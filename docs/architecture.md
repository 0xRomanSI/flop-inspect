# Architecture

The CLI dispatches diagnostics through a shared live or offline fixture provider, then emits findings, source errors and evidence in a versioned report. Each service check can report independently. The combined command keeps successful checks when a sibling fails.

| Layer | Reads and guarantees |
| --- | --- |
| Public RPC | A bounded WSS connection verifies the reported genesis and reads the finalized block, its runtime and selected fixed-width SCALE storage. Timestamp, fee multiplier and voucher cutoff decoding accepts only the expected widths. Missing values are reported as unavailable. Optional peer checks compare the same height. |
| Metadata | A separate WSS connection uses a lazy-loaded Polkadot API over the same explicit read allowlist. The deeper view uses the public snapshot’s finalized block hash. Used for metadata-dependent queries, events, constitutive limits and fee quotes. |
| Official SDK | Loaded when needed to check the exact runtime qualification list, signed offer terms, saved readiness evidence, cooperative receipts and committee checkpoint signatures. Fee call data is encoded locally and queried using the read-only transaction-payment runtime API. Fixed-size placeholders contribute to the illustrative call length. |
| Public HTTPS | The official gateway, faucet, explorer and mailbox each have specific GET paths. Caller-selected indexers and opt-in miner probes use the same DNS and TLS policies. Service names and identity claims are assessed where published. A feed without a genesis field has unknown advertised identity. |
| Report | A canonical JSON envelope has stable finding codes, deterministic failure fingerprints and explicit source mode. The redaction projection keeps only enumerated metrics and strips external prose, timestamps, identifiers and addresses. |

FLOP Inspect uses at most three indexer origins with up to four filtered model queries per origin, 50 rows per page and 50 evaluated offers per run. Preflight evaluates up to 12 candidates. Opt-in endpoint health checks cover three unique public HTTPS origins and use the default TLS port. RPC requests have per-read deadlines, message limits, and caps on outstanding and total reads. No background tasks persist after exit.

Channel history decodes events at the requested historical block and ties them to successful extrinsics. Direct settlement and a matching pinned voucher asset and recipient support an issuance observation. A candidate recipient from the same extrinsic is retained as a hint when the operator supplies no recipient. A balance alone provides no issuance attribution. Pruned state, indirect issuance, ambiguous events and missing recipients narrow what can be concluded.

Standard checks do not install a trust anchor, sign a message, submit an extrinsic, request a faucet transfer, open a session or connect to an inference endpoint. Offline checkpoints validate committee proof quorum and membership against local trust input. They do not implement native AlephBFT, trusted set rotation, state inclusion proofs or full receipt/transcript replay.
