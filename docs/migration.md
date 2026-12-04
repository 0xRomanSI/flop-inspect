# Migrating from FLOP Doctor v0.2.0

1. Download and verify the FLOP Inspect release archive using the checksums from [v0.3.0](https://github.com/0xRomanSI/flop-inspect/releases/tag/v0.3.0).
2. If an older global install still owns the `flop-doctor` executable, remove it with `npm uninstall -g flop-doctor`. Install the new tarball with `npm install -g --ignore-scripts ./flop-inspect-0.3.0.tgz`.
3. Switch scripts to `flop-inspect` and recognize `flop-inspect/v1`. The included `flop-doctor` alias still emits `flop-doctor/v1`. Case-sensitive finding codes, output mode flags and exit codes carry forward. Reports add fields and source coverage. Parse the envelope and tolerate new finding codes and fields.
4. For Git checkouts, run `git remote set-url origin https://github.com/0xRomanSI/flop-inspect.git` and fetch. The same repository contains the prior commits and v0.2.0 release.

The default Testnet profile remains keyless. `--light` is specific to `network`. Add `--redact` for sharing rather than filtering raw JSON by hand. See `flop-inspect schema --output agent` for the envelope and `jsonSchema`.
