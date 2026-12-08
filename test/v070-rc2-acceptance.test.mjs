// Acceptance corrections for v0.7.0-rc.2: the counterexamples of the targeted review of rc.1.
import test from 'node:test';
import assert from 'node:assert/strict';
import { getProfile } from '../src/profiles.mjs';
import { createFixtureProvider, executionRuntime, locateTerminalBlock, readBlockEvidenceWithRuntime,
  resolveCensusBlock } from '../src/chain.mjs';
import { checkChannel } from '../src/checks/channel.mjs';
import { checkEscrow } from '../src/checks/escrow.mjs';
import { checkFaucet } from '../src/checks/faucet.mjs';
import { qualifyRuntime } from '../src/runtime-gate.mjs';
import { redactReport } from '../src/redact.mjs';
import { buildReport, SCHEMA_DOC } from '../src/model.mjs';
import { runCli } from '../src/cli.mjs';

const profile = getProfile('testnet');
const FLOP = 10n ** 18n;
const ID = '0x' + 'cd'.repeat(32);
const AGENT = '5CmWtLpjZ1vAa2aE3zyYA2Urtc7oDWFHaV4gteXcXbvM5hcj';
const ALLOW = [1014042, 1014047, 1014049];
const codes = result => result.findings.map(f => f.code);

// Polkadot-shaped values for an offline chain.
const hx = n => '0x' + n.toString(16).padStart(64, '0');
const hashObj = n => ({ toHex: () => hx(n), toString: () => hx(n) });
const version = (specVersion, transactionVersion = 2, specName = 'flop-testnet') => ({
  specName: { toString: () => specName }, specVersion: { toNumber: () => specVersion },
  ...(transactionVersion === null ? {} : { transactionVersion: { toNumber: () => transactionVersion } }) });
const header = n => ({ number: { toString: () => String(n) }, parentHash: hashObj(n === 0 ? 0 : n - 1), hash: hashObj(n) });

/**
 * `post` maps a height to the runtime in that block's post-state (what state_getRuntimeVersion(hash)
 * returns); `decoder` is the runtime of the registry api.at(hash) uses, which @polkadot/api takes from
 * the parent. The defaults follow the real rule: decoder(n) = post(n - 1), genesis decodes with itself.
 */
function chainApi({ post, decoder = n => post(n === 0 ? 0 : n - 1), decoderTx = null }) {
  const heightOf = hash => Number.parseInt(String(hash.toHex?.() ?? hash).slice(2), 16);
  return {
    rpc: {
      chain: {
        getBlockHash: async n => hashObj(Number(n)),
        getHeader: async hash => header(heightOf(hash)),
        getBlock: async hash => ({ block: { header: header(heightOf(hash)), extrinsics: [] } }),
      },
      state: { getRuntimeVersion: async hash => post(heightOf(hash)) },
    },
    at: async hash => ({
      runtimeVersion: (({ specName, specVersion }) => ({ specName, specVersion, ...(decoderTx ? { transactionVersion: decoderTx } : {}) }))(decoder(heightOf(hash))),
      query: { system: { events: async () => [] }, computeChannel: { channels: { keysPaged: async () => [] } } },
    }),
  };
}
const gate = runtime => qualifyRuntime(runtime, profile, ALLOW, { operation: 'terminal_events' }).status;

test('rc.2 #1: closing events are qualified under the runtime that executed the block', async () => {
  // Astra's counterexample: block 100 executed by excluded 1014048, post-block runtime supported 1014049.
  const upgrade = chainApi({ post: n => n >= 100 ? version(1014049) : version(1014048) });
  const at100 = await readBlockEvidenceWithRuntime(upgrade, 1000n, 100);
  assert.equal(at100.runtime.specVersion, 1014048);
  assert.equal(at100.runtime.basis, 'parent_state_runtime');
  assert.equal(gate(at100.runtime), 'unsupported');
  // The next block is executed by 1014049.
  assert.equal(gate((await readBlockEvidenceWithRuntime(upgrade, 1000n, 101)).runtime), 'supported');
  // Opposite direction: executed by verified 1014049, post-block runtime an unverified successor.
  const forward = chainApi({ post: n => n >= 100 ? version(1014050) : version(1014049) });
  assert.equal(gate((await readBlockEvidenceWithRuntime(forward, 1000n, 100)).runtime), 'supported');
  assert.equal(gate((await readBlockEvidenceWithRuntime(forward, 1000n, 101)).runtime), 'unsupported');
  // Genesis is decoded with its own runtime.
  const genesis = await executionRuntime(upgrade, hx(0), { header: header(0) });
  assert.equal(genesis.basis, 'genesis_block_runtime');
  assert.equal(genesis.specVersion, 1014048);
});

test('rc.2 #1: an identity that disagrees with the decoder registry is unknown', async () => {
  const api = chainApi({ post: () => version(1014049), decoder: () => version(1014048) });
  const result = await readBlockEvidenceWithRuntime(api, 1000n, 50);
  assert.equal(result.runtime.basis, 'decoder_runtime_mismatch');
  assert.equal(result.runtime.decoderMatches, false);
  assert.equal(gate(result.runtime), 'unknown');
  const failing = { ...api, rpc: { ...api.rpc, state: { getRuntimeVersion: async () => { throw new Error('x'); } } } };
  assert.equal(gate((await readBlockEvidenceWithRuntime(failing, 1000n, 50)).runtime), 'unknown');
});

test('rc.2 #1: a pinned census under an older registry and a newer connected runtime keeps its full identity', async () => {
  // Decorated RuntimeVersionPartial of a 1014042 block omits the transaction version.
  const api = chainApi({ post: n => n >= 500 ? version(1014049) : version(1014042) });
  const snap = { finalizedNumber: 1000n, finalizedHash: hx(1000), specVersion: 1014049, specName: 'flop-testnet', transactionVersion: 2 };
  const block = await resolveCensusBlock(api, snap, { atBlock: 300n, send: async () => ({}) });
  assert.deepEqual([block.specName, block.specVersion, block.transactionVersion, block.runtimeBasis],
    ['flop-testnet', 1014042, 2, 'parent_state_runtime']);
  assert.equal(qualifyRuntime(block, profile, ALLOW).status, 'supported');
  // A pinned upgrade block is identified by the runtime that executed it.
  const boundary = await resolveCensusBlock(chainApi({ post: n => n >= 300 ? version(1014049) : version(1014048) }), snap,
    { atBlock: 300n, send: async () => ({}) });
  assert.equal(boundary.specVersion, 1014048);
  assert.equal(qualifyRuntime(boundary, profile, ALLOW).status, 'unsupported');
});

// Closing-block search harness: execution runtime by height, record Closed from `closedFrom`.
function searchApi({ exec, closedFrom, connected = exec(200), connectedName = 'flop-testnet' }) {
  const reads = { runtime: 0, storage: 0, decode: 0 };
  const heightOf = hash => Number.parseInt(hash.toHex().slice(2), 16);
  return { reads, api: {
    runtimeVersion: { specVersion: { toNumber: () => connected }, specName: { toString: () => connectedName } },
    registry: { createLookupType: () => 'T', createType: (_t, raw) => { reads.decode++; return { state: { type: raw } }; } },
    query: { computeChannel: { channels: { key: () => '0xkey', creator: { meta: { type: { isMap: true, asMap: { value: 1 } } } } } } },
    rpc: {
      chain: { getBlockHash: async n => hashObj(Number(n)) },
      state: {
        // The runtime in the state of block h executes block h + 1.
        getRuntimeVersion: async hash => { reads.runtime++; return version(exec(heightOf(hash) + 1)); },
        getStorage: async (_k, hash) => { reads.storage++; return { isNone: false, unwrap: () => heightOf(hash) >= closedFrom ? 'Closed' : 'Open' }; },
      },
    },
  } };
}

test('rc.2 #1: the search stops before decoding when the decoder differs from the finalized runtime', async () => {
  // Astra's counterexample: connected runtime 1014050, finalized runtime 1014049.
  const mismatch = searchApi({ exec: () => 1014049, connected: 1014050, closedFrom: 150 });
  const result = await locateTerminalBlock(mismatch.api, ID, 10n, 200n, { headSpecVersion: 1014049 });
  assert.equal(result.reason, 'decoder_runtime_mismatch');
  assert.equal(result.block, null);
  assert.deepEqual([mismatch.reads.storage, mismatch.reads.decode], [0, 0]);
  const wrongName = searchApi({ exec: () => 1014049, connectedName: 'other', closedFrom: 150 });
  assert.equal((await locateTerminalBlock(wrongName.api, ID, 10n, 200n, { headSpecVersion: 1014049, expectedSpecName: 'flop-testnet' })).reason,
    'decoder_runtime_mismatch');
  // Control: matching identities search as before.
  const match = searchApi({ exec: () => 1014049, closedFrom: 150 });
  assert.equal((await locateTerminalBlock(match.api, ID, 10n, 200n, { headSpecVersion: 1014049, expectedSpecName: 'flop-testnet' })).block, 150n);
  // Probes are qualified by their execution runtime: block 120 executed by 1014048 stops the search.
  const middle = searchApi({ exec: n => n < 120 ? 1014047 : n < 121 ? 1014048 : 1014049, closedFrom: 150 });
  assert.equal((await locateTerminalBlock(middle.api, ID, 10n, 200n)).reason, 'runtime_layout_unqualified');
});

function excluded(state) {
  return {
    checkedAt: '2026-12-08T00:00:00.000Z',
    chain: { genesisHash: profile.genesisHash, finalizedNumber: '100', bestNumber: '100', timestampMs: 0,
      specName: 'flop-testnet', specVersion: 1014048, transactionVersion: 2 },
    channels: state === 'Absent' ? {} : { [ID]: { state, agent: AGENT, miner: AGENT, openedAt: '1', maxDuration: '5', escrow: String(3n * FLOP) } },
  };
}

test('rc.2 #2: the redacted census keeps the unknown-evidence qualifiers', async () => {
  const result = await checkEscrow({ profile, provider: createFixtureProvider(excluded('Open'), { profile }) });
  const report = buildReport({ command: 'escrow', network: 'testnet', sourceMode: 'fixture', ...result });
  const census = redactReport(report).data.escrowCensus;
  assert.equal(census.totalsBasis, 'observed_complete_held_status_unknown_for_some');
  assert.equal(census.actionabilityBasis, 'not_assessed_runtime_unqualified');
  assert.equal(census.semanticBasis, 'raw_observation_only');
  assert.equal(census.runtimeGateStatus, 'unsupported');
  assert.equal(census.heldStatusUnknownCount, 1);
  assert.equal(census.heldStatusUnknownEscrowFlop, '3.000000');
  assert.equal(census.lockedEscrowFlop, '0.000000');
  // Qualified control keeps the v0.6.1 actionability value.
  const ok = excluded('Open');
  ok.chain.specVersion = 1014049;
  const control = await checkEscrow({ profile, provider: createFixtureProvider(ok, { profile }) });
  assert.equal(control.data.escrowCensus.actionabilityBasis, 'deadline_conditions_with_all_gates_read');
});

test('rc.2 #2: an absent record under an unqualified runtime is only an observation', async () => {
  const result = await checkChannel({ profile, channelId: ID, provider: createFixtureProvider(excluded('Absent'), { profile }) });
  assert.deepEqual(codes(result), ['CHANNEL_ABSENT_RUNTIME_NOT_QUALIFIED']);
  assert.equal(result.findings[0].confidence, 'unknown');
  assert.doesNotMatch(result.findings[0].summary, /persist/);
  const report = buildReport({ command: 'channel', network: 'testnet', sourceMode: 'fixture', ...result });
  assert.equal(redactReport(report).data.channel.runtimeGateStatus, 'unsupported');
  const ok = excluded('Absent');
  ok.chain.specVersion = 1014049;
  assert.deepEqual(codes(await checkChannel({ profile, channelId: ID, provider: createFixtureProvider(ok, { profile }) })), ['CHANNEL_NOT_FOUND']);
});

test('rc.2 #2: the published JSON Schema requires dataContract', () => {
  const schema = SCHEMA_DOC.jsonSchema;
  assert.ok(schema.required.includes('dataContract'));
  assert.deepEqual(schema.properties.dataContract, { const: 3 });
  const report = buildReport({ command: 'diagnose', network: 'testnet', sourceMode: 'offline' });
  assert.equal(report.dataContract, 3);
});

test('rc.2 #3: the exit status is that of the report actually emitted', async () => {
  for (const extra of [[], ['--redact']]) {
    let out = '';
    const stdout = { get isTTY() { throw new Error('renderer failure'); }, write: text => { out += text; } };
    const code = await runCli(['diagnose', '--error', 'unclassified sample', ...extra], { stdout, stderr: { write() {} } });
    assert.equal(code, 3, extra.join(' '));
    assert.match(out, /Source errors|Source details omitted/);
    assert.match(out, /ERROR/);
  }
  // Control: the same diagnostic without the failure exits as its own report.
  let out = '';
  const code = await runCli(['diagnose', '--error', 'unclassified sample'], { stdout: { isTTY: false, write: t => { out += t; } }, stderr: { write() {} } });
  assert.equal(code, 0);
});

test('rc.2 #4: a faucet flag of invalid type never yields confirmed readiness', async () => {
  const base = 'https://faucet.example.test';
  const testProfile = { ...profile, faucet: { ...profile.faucet, url: base } };
  const run = async (faucetExtra = {}, claimService = undefined) => checkFaucet({ profile: testProfile, now: 0,
    provider: createFixtureProvider({ chain: { genesisHash: profile.genesisHash }, http: {
      [`${base}/chain`]: { data: { network: 'testnet', genesisHash: profile.genesisHash } },
      [`${base}/limits`]: { data: { stale: false, asOf: new Date(0).toISOString(), ...(claimService === undefined ? {} : { claimService }),
        faucet: { status: 'open', signer: profile.faucet.signer, ...faucetExtra } } },
      [`${base}/health`]: { data: { live: true, ready: true, dependencies: {} } } } }, { profile: testProfile }) });
  // Control: valid flags give readiness, an explicit false blocks it.
  assert.ok(codes(await run()).includes('FAUCET_AGENT_LANE_READY'));
  assert.ok(codes(await run({ funded: true })).includes('FAUCET_AGENT_LANE_READY'));
  assert.ok(!codes(await run({ funded: false })).includes('FAUCET_AGENT_LANE_READY'));
  // Astra's counterexample: the string "false".
  const string = await run({ funded: 'false' });
  assert.ok(!codes(string).includes('FAUCET_AGENT_LANE_READY'));
  assert.ok(codes(string).includes('FAUCET_STATUS_FIELD_INVALID'));
  assert.equal(string.data.faucet.agentLaneReady, false);
  assert.equal(string.data.faucet.fundedFlagState, 'invalid');
  for (const value of ['false', 0, { ready: true }]) {
    const indexer = await run({}, { indexerReady: value });
    assert.ok(!codes(indexer).includes('FAUCET_AGENT_LANE_READY'), String(value));
    assert.equal(indexer.data.faucet.indexerReadyFlagState, 'invalid');
  }
  assert.ok(codes(await run({}, { indexerReady: true })).includes('FAUCET_AGENT_LANE_READY'));
});
