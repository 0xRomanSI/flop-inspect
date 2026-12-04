# Security

FLOP Inspect is keyless and read-only. Pass public SS58 addresses, channel IDs, public evidence files and redacted error excerpts. It does not require wallet exports, secrets, seed phrases, passphrases or API credentials.

The live transport limits methods, destinations, payloads and read counts. HTTPS performs GET requests with certificate and hostname verification. DNS answers are checked for public address ranges and pinned to the connection. Redirects, literal IP hosts, embedded credentials and local or private addresses are rejected. Third-party miner probes are opt-in, limited to three endpoints on the default HTTPS port, and send no wallet identifier. RPC checks use an allowlist of public WSS methods and named read-only runtime APIs. An untrusted public service can still misreport availability and observe the caller’s IP.

A live wallet or channel lookup sends its public identifier to the selected RPC and may send it to the configured explorer for hints. `--redact` is an output projection, not network anonymity. It removes external text, addresses, endpoints, hashes, timestamps and account amounts from shareable reports. Opaque diagnostic errors already avoid reproducing input. Numeric health metrics can still correlate with public network activity.

Use GitHub’s private vulnerability reporting when available. Include the installed version, diagnostic code, a redacted report and the expected behavior. Use official private disclosure channels for upstream FLOP issues involving exploitable behavior. [FLOP Network security policy](https://github.com/flop-labs/network/blob/main/SECURITY.md)
