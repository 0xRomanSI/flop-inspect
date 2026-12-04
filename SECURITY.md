# Security

FLOP Doctor reads public chain and service state. Provide public SS58 addresses, channel IDs and explicitly redacted error excerpts. Never provide a wallet export, secret key, passphrase, recovery phrase, paid gateway token or account credentials.

Live mode sends public identifiers as needed to the selected RPC and, for Testnet explorer hints, FLOPScan. These services may observe the identifier and caller IP. Use a trusted public WSS endpoint for chain reads. The genesis pin checks chain identity as reported by the RPC. Doctor uses a single RPC view and does not independently verify finality proofs. Address and transaction results can identify activity even when the identifiers themselves are public.

HTTPS reads use GET and disallow redirects. WSS RPCs are restricted to a short allowlist of read methods and named read-only runtime APIs. Connections use TLS, resolve and check public IPs, then use those same addresses for their sockets. Automated miner health requests require explicit opt-in and remain reachability evidence. Treat returned names, URLs and hints as untrusted data.

Optional project inspection reads bounded package metadata without loading project code. Offline diagnosis emits recognized patterns and numeric hints without reproducing submitted text. The tool has no signing or wallet write path.

For a suspected vulnerability, use GitHub's private vulnerability reporting on the FLOP Doctor repository when available. Include the release, command, expected behavior and a redacted reproduction. Keep secrets and live account details out of public issues.
