#!/usr/bin/env node
// Record the read-only RPC and public HTTPS traffic of the reference cases into a replay fixture.
// Usage: node scripts/capture-rpc.mjs [--rpc wss://...] [--out path]
// It uses the tool's own bounded transport, read allowlist and URL policy, and signs nothing.
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { getProfile } from '../src/profiles.mjs';
import { createLiveProvider } from '../src/chain.mjs';
import { openRpc } from '../src/rpc.mjs';
import { checkChannel } from '../src/checks/channel.mjs';
import { checkNetwork } from '../src/checks/network.mjs';
import { checkWallet } from '../src/checks/wallet.mjs';
import { checkOffers } from '../src/checks/offers.mjs';
import { checkEscrow } from '../src/checks/escrow.mjs';
import { createRecorder, encodeCapture, recordFetches } from '../test/helpers/rpc-capture.mjs';
import { REFERENCE_CASES, REFERENCE_WALLET, REFERENCE_OFFERS, REFERENCE_CENSUS } from '../test/helpers/reference-cases.mjs';

const MAX_BYTES = 4 * 1024 * 1024;
const args = process.argv.slice(2);
const flag = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
const base = getProfile('testnet');
const profile = { ...base, explorer: null };
const rpcUrl = flag('--rpc');
const out = flag('--out') ?? fileURLToPath(new URL('../test/fixtures/rpc-capture-testnet.json.gz', import.meta.url));

const recorder = createRecorder(openRpc);
const provider = createLiveProvider({ profile, rpcUrl, timeoutMs: 30_000, openTransport: recorder.open });
const http = recordFetches(provider);
const capturedAtMs = Date.now();

const summary = [];
const snapshot = await provider.getSnapshot();
if (snapshot.genesisMismatch) throw new Error('Genesis differs from the testnet pin; reference data is invalid.');
for (const light of [false, true]) {
  const result = await checkNetwork({ provider, profile, light, includeServices: false });
  summary.push({ case: light ? 'network-light' : 'network', codes: result.findings.map(f => f.code) });
}
for (const ref of REFERENCE_CASES) {
  const result = await checkChannel({ provider, profile, channelId: ref.channelId, address: ref.address ?? null });
  summary.push({ case: ref.name, codes: result.findings.map(f => f.code), block: result.data.terminalProof?.block ?? null,
    errors: result.errors.map(e => e.source) });
}
const wallet = await checkWallet({ provider, profile, address: REFERENCE_WALLET });
summary.push({ case: 'wallet', codes: wallet.findings.map(f => f.code) });
const offers = await checkOffers({ provider, profile, ...REFERENCE_OFFERS, nowMs: capturedAtMs });
summary.push({ case: 'offers', codes: offers.findings.map(f => f.code), offers: offers.data.offers.length,
  tariffKnown: offers.data.offersSummary.tariffKnown, rows: offers.data.offersSummary.rowsScanned });
const census = await checkEscrow({ provider, profile, ...REFERENCE_CENSUS });
summary.push({ case: 'escrow', codes: census.findings.map(f => f.code), coverage: census.data.escrowCensus?.coverage });

const meta = {
  capturedAt: new Date(capturedAtMs).toISOString(), capturedAtMs,
  network: 'testnet', genesisHash: base.genesisHash,
  specName: snapshot.specName ?? null, specVersion: snapshot.specVersion,
  finalizedNumber: snapshot.finalizedNumber.toString(), finalizedHash: snapshot.finalizedHash,
  requests: recorder.entries.size, httpRequests: http.size,
  note: 'Public read-only RPC and HTTPS responses. Regenerate with scripts/capture-rpc.mjs and review the diff.',
};
await provider.close?.();
const bytes = await encodeCapture(recorder.entries, meta, http);
if (bytes.length > MAX_BYTES) throw new Error(`Capture is ${bytes.length} bytes, above the ${MAX_BYTES}-byte cap.`);
writeFileSync(out, bytes);
console.log(JSON.stringify({ out, bytes: bytes.length, meta, summary }, null, 2));
process.exit(0);
