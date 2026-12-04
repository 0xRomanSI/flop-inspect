# Offline evidence

All inputs are local, explicitly named, bounded JSON files containing public evidence. Reports from these commands have `sourceMode: "offline"`. Use `--redact` to omit identifiers. If you control a private key for a public identity, supply only the public evidence exported by the originating client.

## Cooperative receipt

Run `flop-inspect receipt --evidence receipt.json --json`. Include these fields.

| Field | Encoding |
| --- | --- |
| `agentPublicKey`, `channelId`, `finalRoot` | 32-byte `0x` hex |
| `aggregateGn`, `payableRaw` | Unsigned decimal strings, in G_n and raw balance units |
| `signature` | 64-byte `0x` hex sr25519 signature |

Uses the official SDK's domain-tagged cooperative receipt preimage. Older untagged receipts require the historical protocol and are outside this command’s verification. Verify the authority of the supplied key independently and acquire separate chain inclusion evidence if needed.

## Saved readiness challenge

Run `flop-inspect readiness --network testnet --evidence readiness.json`. Include `minerAccountId` and `enclaveKey` as 32-byte `0x` hex, a public `modelIdentity` with `requestedSlug`, `registryModel`, `registryVersion`, `backendModelName`, numeric `precision`, and `modelHash`, `decodePolicyHash`, `measuredRoot` as 32-byte `0x` hex. Include `evidence` containing the SDK-exported `challenge` and `proof`.

The official SDK validates the signed readiness response for the expected identity. A saved response does not show current availability. Inspect only performs GET health probes live. Consult the official operator guide for fresh challenges and signed endpoint advertisements. [Signed miner offer guide](https://docs.flop.network/docs/send-to-specific-miner)

## Committee checkpoint

Run `flop-inspect checkpoint --network testnet --evidence checkpoint.json --trust trusted-committee.json`. Use the SDK’s `WeakSubjectivityCheckpoint` artifact with a `committee_signatures` proof. The trust file has this shape.

```text
chainId                 Official chain ID such as flop_testnet
referenceBlock          Independently established current block height, a JSON integer
authoritySetHash        Independently pinned 32-byte 0x hex authority set hash
authorities             Ordered array of {authorityId, stake}
authorityId             32-byte 0x hex public key
stake                   Positive decimal string
```

Provide the complete ordered set and weights from an independently trusted source. Inspect checks the set hash, network and genesis, quorum, signatures and freshness at the supplied reference height. The command cannot establish the trustworthiness of a committee or reference height supplied from the checkpoint itself. The result authenticates the signed tuple, including block hash and state root. Separate proofs are needed to authenticate state or transaction inclusion.
