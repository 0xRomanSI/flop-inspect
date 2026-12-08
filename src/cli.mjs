// CLI parser, command dispatcher, and safe orchestration for flop-inspect.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { getProfile } from './profiles.mjs';
import { canonicalJson, toPlanck } from './format.mjs';
import { buildReport, exitCodeForReport, SCHEMA_DOC, SCHEMA_VERSION, LEGACY_SCHEMA_VERSION } from './model.mjs';
import { UnsafeUrlError, parseExternalUrl } from './net.mjs';
import { readBoundedDescriptor, readBoundedFile } from './input.mjs';
import {
  createFixtureProvider,
  createLiveProvider,
  validateAddress,
  validateChannelId,
  ValidationError,
} from './chain.mjs';
import { checkNetwork } from './checks/network.mjs';
import { checkRuntime } from './checks/runtime.mjs';
import { checkFaucet } from './checks/faucet.mjs';
import { checkOffers } from './checks/offers.mjs';
import { checkChannel } from './checks/channel.mjs';
import { checkEscrow, CENSUS_DEFAULT_RECORDS, CENSUS_MAX_RECORDS } from './checks/escrow.mjs';
import { FEE_HISTORY_MAX_HOURS } from './public-chain.mjs';
import { checkWallet } from './checks/wallet.mjs';
import { diagnoseErrorInput } from './checks/diagnose.mjs';
import { renderHumanReport } from './render.mjs';
import { redactReport } from './redact.mjs';
import { assessPreflight } from './checks/preflight.mjs';
import { verifyCheckpointEvidence, verifyReceiptEvidence, verifyReadinessEvidence } from './checks/evidence.mjs';

const PKG = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

export const HELP_TEXT = `flop-inspect v${PKG.version} — Inspect. Diagnose. Verify.

Usage:
  flop-inspect <command> [options]

Commands:
  check       Run combined network, runtime, faucet, offers, and optional wallet/channel checks
  network     Check pinned genesis, finality lag, fee multiplier congestion, cutoff, and gateway
  faucet      Check faucet readiness (distinguishes sponsor exhaustion from agent lane)
  offers      Compare gateway catalog, sampled offers and verified chain checks
  preflight   Check a one-turn cost scenario against a wallet and budget (never a spend authorization)
  estimate    One-turn cost scenario from signed offers and the SDK envelope bound, no wallet needed
  escrow      Observed ComputeChannel escrow by release path at one finalized block (bounded, no extrapolation)
  wallet      Inspect finalized balance, nonce, voucher holdings and available channel hints
  channel     Inspect ComputeChannel state, gates, deadline conditions, and the located closing event
  runtime     Check chain runtime specVersion against SDK compatibility (and optional --check-dir)
  diagnose    Classify FLOP error messages, HTTP 402/503 payloads, or AggregateError JSON offline
  receipt     Verify an offline cooperative receipt signature with a supplied agent public key
  readiness   Verify a saved miner readiness challenge proof offline
  checkpoint  Verify an offline committee checkpoint with an independently trusted set
  schema      Print machine-readable JSON schema, exit codes, and output contract

Global options:
  --network <testnet|devnet>   Target network profile (default: testnet)
  --output <human|json|agent>  Output format ('agent' = compact single-line deterministic JSON)
  --json                       Shorthand for --output json
  --strict                     Exit 1 on warnings as well as failures
  --redact                     Project the report to shareable codes and selected health metrics
  --light                      Use metadata-free RPC and public services in network
  --timeout <ms>               Network read timeout in ms (1000..60000, default: 20000)
  --fixture <path>             Run offline against a JSON fixture file
  --rpc <wss-url>              Override WSS RPC endpoint (must be public wss://)
  --compare-rpc <wss-url>      Compare up to two public peers in network or check
  --no-color                   Disable ANSI color in human output
  -h, --help                   Show help
  -v, --version                Show version

Command-specific options:
  --address <ss58>             Public wallet address (required by preflight)
  --budget <flop>              Session budget in FLOP (required by preflight, optional for estimate)
  --model <slug|hash>          Filter by gateway model slug substring or exact model hash
  --prompt-bytes <n>           Reference request content in ASCII bytes (default: 1024)
  --max-tokens <n>             Reference request output token limit (default: 640)
  --indexer <https-origin>     Select a public offer feed (up to 3)
  --probe-miners               Perform bounded read-only GET /health probes on top safe miner endpoints
  --channel <0x...>            Channel ID to include in 'check'
  --max-records <n>            Channel records the escrow census reads (default: 10000, max: 50000)
  --fee-history <hours>        network/check: sample the finalized fee multiplier over the last 1..168 hours
  --sdk-version <semver>       Evaluate a specific @flop-labs/sdk version in 'runtime'
  --check-dir <path>           Inspect package.json/node_modules/pyproject.toml in a directory
  --at-block <height>          channel/check: check this finalized block for the closing event
                               escrow: take the census at this finalized block (needs historical state)
  --at-hash <0x...>            escrow: pin the census block by hash, or verify the --at-block hash
  --error <text>               Redacted error string or JSON to classify in 'diagnose'
  --stdin                      Read error text or JSON from stdin in 'diagnose'
  --evidence <path>            Bounded public receipt or checkpoint JSON file
  --trust <path>               Independently trusted public committee JSON for 'checkpoint'

Exit codes:
  0  ok (or warn when --strict is omitted)
  1  blocked (fail finding, or warn with --strict)
  2  invalid CLI usage, invalid address/channel ID, or unsafe URL
  3  fatal upstream unavailability preventing verification`;

const VALUE_FLAGS = new Set([
  'network', 'output', 'timeout', 'fixture', 'rpc',
  'address', 'budget', 'model', 'prompt-bytes', 'max-tokens', 'indexer',
  'channel', 'sdk-version', 'check-dir', 'error', 'at-block', 'at-hash', 'evidence', 'trust', 'compare-rpc', 'max-records',
  'fee-history',
]);

export function parseArgs(argv) {
  const positionals = [];
  const flags = { indexers: [], peers: [] };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '-h' || token === '--help') {
      flags.help = true;
    } else if (token === '-v' || token === '--version') {
      flags.version = true;
    } else if (token === '--json') {
      flags.output = 'json';
    } else if (token === '--strict') {
      flags.strict = true;
    } else if (token === '--redact') {
      flags.redact = true;
    } else if (token === '--light') {
      flags.light = true;
    } else if (token === '--no-color') {
      flags.noColor = true;
    } else if (token === '--probe-miners') {
      flags.probeMiners = true;
    } else if (token === '--stdin') {
      flags.stdin = true;
    } else if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      const name = eq >= 0 ? token.slice(2, eq) : token.slice(2);
      if (!VALUE_FLAGS.has(name)) {
        throw new ValidationError('Unknown flag. Run --help for usage.');
      }
      const value = eq >= 0 ? token.slice(eq + 1) : argv[++i];
      if (value === undefined || (eq < 0 && value.startsWith('--'))) {
        throw new ValidationError(`Flag --${name} requires a value`);
      }
      if (name === 'indexer') {
        flags.indexers.push(value);
      } else if (name === 'compare-rpc') {
        flags.peers.push(value);
      } else {
        flags[name] = value;
      }
    } else {
      positionals.push(token);
    }
  }

  const command = positionals[0] ?? (flags.help || flags.version ? null : 'check');
  return { command, positionals: positionals.slice(1), flags };
}

function parsePositiveInt(raw, name, min, max) {
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num < min || num > max) {
    throw new ValidationError(`--${name} must be an integer between ${min} and ${max}`);
  }
  return num;
}

function mergeCheckOutputs(results) {
  const findings = [];
  const data = {};
  const errors = [];
  for (const res of results) {
    if (!res) continue;
    findings.push(...(res.findings ?? []));
    Object.assign(data, res.data ?? {});
    errors.push(...(res.errors ?? []));
  }
  return { findings, data, errors };
}

export async function runCli(argv, { stdout = process.stdout, stderr = process.stderr, stdinText = null, legacySchema = false } = {}) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    stderr.write(`${error.message}\n`);
    return 2;
  }

  const { command, positionals, flags } = parsed;
  if (flags.help) {
    stdout.write(`${HELP_TEXT}\n`);
    return 0;
  }
  if (flags.version) {
    stdout.write(`${PKG.version}\n`);
    return 0;
  }

  const outputMode = flags.output ?? 'human';
  if (!['human', 'json', 'agent'].includes(outputMode)) {
    stderr.write('Invalid --output mode. Expected human, json, or agent.\n');
    return 2;
  }

  const schema = legacySchema ? LEGACY_SCHEMA_VERSION : SCHEMA_VERSION;
  const reportFormat = { noColor: flags.noColor, redact: flags.redact, stdout };
  if (command === 'schema') {
    const schemaDoc = { ...SCHEMA_DOC, schema,
      jsonSchema: { ...SCHEMA_DOC.jsonSchema, properties: { ...SCHEMA_DOC.jsonSchema.properties, schema: { const: schema } } } };
    stdout.write(`${canonicalJson(schemaDoc, outputMode !== 'agent')}\n`);
    return 0;
  }

  const validCommands = new Set(SCHEMA_DOC.commands);
  const evidenceCommands = ['receipt', 'checkpoint', 'readiness'];
  if (!validCommands.has(command)) {
    stderr.write('Unknown command. Run --help for usage.\n');
    return 2;
  }

  let profile;
  try {
    profile = getProfile(flags.network ?? 'testnet');
  } catch (error) {
    stderr.write('Unsupported network. Expected testnet or devnet.\n');
    return 2;
  }

  let timeoutMs, promptBytes, maxTokens, maxRecords, atBlock = null, atHash = null, feeHistoryHours = null;
  // Validate locally. Fixture and diagnose modes do not perform DNS lookups.
  let address = flags.address ?? null;
  let channelId = flags.channel ?? null;
  try {
    timeoutMs = flags.timeout !== undefined ? parsePositiveInt(flags.timeout, 'timeout', 1000, 60000) : 20_000;
    promptBytes = flags['prompt-bytes'] !== undefined ? parsePositiveInt(flags['prompt-bytes'], 'prompt-bytes', 1, 1_000_000) : 1024;
    maxTokens = flags['max-tokens'] !== undefined ? parsePositiveInt(flags['max-tokens'], 'max-tokens', 1, 100_000) : 640;
    maxRecords = flags['max-records'] !== undefined
      ? parsePositiveInt(flags['max-records'], 'max-records', 1, CENSUS_MAX_RECORDS) : CENSUS_DEFAULT_RECORDS;
    if (flags['max-records'] !== undefined && command !== 'escrow') throw new ValidationError('--max-records is available for escrow');

    if (command !== 'diagnose' && positionals.length > (['wallet', 'channel'].includes(command) ? 1 : 0)) {
      throw new ValidationError('Unexpected positional argument');
    }
    if (flags.light && command !== 'network') throw new ValidationError('--light is available for network');
    if (flags['fee-history'] !== undefined) {
      if (!['network', 'check'].includes(command)) throw new ValidationError('--fee-history is available for network and check');
      feeHistoryHours = parsePositiveInt(flags['fee-history'], 'fee-history', 1, FEE_HISTORY_MAX_HOURS);
    }
    if (command === 'preflight' && (!address || flags.budget === undefined)) {
      throw new ValidationError('Preflight requires --address and --budget');
    }
    if (evidenceCommands.includes(command) && (!flags.evidence || (command === 'checkpoint' && !flags.trust))) {
      throw new ValidationError('Provide --evidence, and --trust for checkpoint');
    }
    if (command === 'wallet') {
      address = positionals[0] ?? address;
      if (!address) throw new ValidationError('Usage: flop-inspect wallet <ss58-address>');
    }
    if (command === 'channel') {
      channelId = positionals[0] ?? channelId;
      if (!channelId) throw new ValidationError('Usage: flop-inspect channel <0x-channel-id>');
    }
    if (flags['at-block'] !== undefined) {
      if (!/^\d{1,10}$/.test(flags['at-block']) ||
          !(command === 'escrow' || (['channel', 'check'].includes(command) && channelId))) {
        throw new ValidationError('--at-block requires an unsigned block height, and a channel ID outside escrow');
      }
      atBlock = BigInt(flags['at-block']);
      if (atBlock > 4294967295n) throw new ValidationError('Block height exceeds u32');
    }
    if (flags['at-hash'] !== undefined) {
      if (command !== 'escrow') throw new ValidationError('--at-hash is available for escrow');
      if (!/^0x[0-9a-fA-F]{64}$/.test(flags['at-hash'])) throw new ValidationError('--at-hash requires a 0x-prefixed 32-byte hex block hash');
      atHash = flags['at-hash'].toLowerCase();
    }
    if (flags['sdk-version'] && !/^v?\d+\.\d+\.\d+(?:[-+][a-z0-9.-]{1,24})?$/i.test(flags['sdk-version'])) {
      throw new ValidationError('--sdk-version requires an exact version');
    }
    if (flags.indexers.length > 3) throw new ValidationError('Select at most three indexer origins');
    if (address) {
      const checked = await validateAddress(address, profile.ss58Format);
      address = checked.address;
    }
    if (channelId) {
      channelId = validateChannelId(channelId);
    }
    if (flags.budget !== undefined) {
      toPlanck(flags.budget);
    }
    if (flags.peers.length > 2 || (flags.peers.length && !['network', 'check'].includes(command))) {
      throw new ValidationError('Select up to two --compare-rpc endpoints for network or check');
    }
    const primary = flags.rpc ? parseExternalUrl(flags.rpc, { protocols: ['wss:'] }) : new URL(profile.rpcWss);
    const peers = flags.peers.map(peer => parseExternalUrl(peer, { protocols: ['wss:'] }));
    if ([primary, ...peers].some(url => url.search)) throw new ValidationError('RPC URLs cannot contain query parameters');
    if (new Set([primary, ...peers].map(url => url.origin)).size !== peers.length + 1) {
      throw new ValidationError('RPC comparison requires distinct endpoint origins');
    }
    flags.peers = peers.map(url => url.href);
    for (const idx of flags.indexers) {
      const feed = parseExternalUrl(idx);
      if (feed.pathname !== '/' || feed.search) throw new ValidationError('--indexer requires a public HTTPS origin');
    }
  } catch (error) {
    if (error instanceof ValidationError || error instanceof UnsafeUrlError || /Invalid FLOP decimal/.test(error?.message)) {
      stderr.write(`${/Invalid FLOP decimal/.test(error.message) ? 'Invalid FLOP decimal amount' : error.message}\n`);
      return 2;
    }
    stderr.write('Invalid diagnostic input.\n');
    return 2;
  }

  if (evidenceCommands.includes(command)) {
    let artifact, anchor;
    try {
      artifact = JSON.parse(readBoundedFile(resolve(flags.evidence), 256 * 1024));
      if (command === 'checkpoint') anchor = JSON.parse(readBoundedFile(resolve(flags.trust), 128 * 1024));
    } catch {
      stderr.write('Invalid or unreadable public evidence JSON.\n');
      return 2;
    }
    const verification = { receipt: () => verifyReceiptEvidence(artifact),
      readiness: () => verifyReadinessEvidence(artifact, profile),
      checkpoint: () => verifyCheckpointEvidence(artifact, anchor, profile) };
    const result = await verification[command]();
    const report = buildReport({ command, schema, network: profile.network, sourceMode: 'offline', ...result });
    // The exit status follows the report actually emitted, which can be the fixed fallback report.
    return exitCodeForReport(emitReport(report, outputMode, reportFormat), { strict: flags.strict });
  }

  if (command === 'diagnose') {
    let rawInput = flags.error ?? (positionals.length ? positionals.join(' ') : '');
    try {
      if (flags.stdin) rawInput = stdinText ?? readBoundedDescriptor(0, 256 * 1024);
      if (Buffer.byteLength(rawInput) > 256 * 1024) throw new Error();
    } catch {
      stderr.write('Provide at most 256 KiB of redacted error text.\n');
      return 2;
    }
    const result = diagnoseErrorInput(rawInput);
    const report = buildReport({
      command: 'diagnose', schema,
      network: profile.network,
      sourceMode: 'offline',
      ...result,
    });
    return exitCodeForReport(emitReport(report, outputMode, reportFormat), { strict: Boolean(flags.strict) });
  }

  // Build live or fixture provider
  let provider;
  let fixtureCheckedAt = undefined;
  let fixtureNow = Date.now();
  if (flags.fixture) {
    try {
      const fixtureData = JSON.parse(readBoundedFile(resolve(flags.fixture), 2 * 1024 * 1024));
      if (!fixtureData || typeof fixtureData !== 'object' || Array.isArray(fixtureData)) throw new Error();
      fixtureCheckedAt = fixtureData.checkedAt ?? '1970-01-01T00:00:00.000Z';
      if (fixtureCheckedAt) {
        const ms = Date.parse(fixtureCheckedAt);
        if (!Number.isFinite(ms)) throw new Error();
        fixtureNow = ms;
        fixtureCheckedAt = new Date(ms).toISOString();
      }
      provider = createFixtureProvider(fixtureData, { profile });
    } catch (error) {
      stderr.write('Invalid or unreadable --fixture JSON.\n');
      return 2;
    }
  } else {
    provider = createLiveProvider({
      profile,
      rpcUrl: flags.rpc ?? null,
      timeoutMs,
    });
  }

  let report;
  try {
    const networkCheck = (options = {}) => checkNetwork({ provider, profile, now: fixtureNow, peers: flags.peers, feeHistoryHours,
      ...(flags.indexers.length ? { indexers: flags.indexers } : {}), ...options });
    const offerCheck = (options = {}) => checkOffers({
      provider, profile, indexers: flags.indexers.length ? flags.indexers : null,
      budgetFlop: flags.budget ?? null, modelFilter: flags.model ?? null, promptBytes, maxTokens,
      probeMiners: Boolean(flags.probeMiners), ...options,
    });
    const runtimeCheck = () => checkRuntime({ provider, profile,
      sdkVersion: flags['sdk-version'] ?? null, checkDir: flags['check-dir'] ?? null });
    const faucetCheck = () => checkFaucet({ provider, profile, address, now: fixtureNow });
    const walletCheck = () => checkWallet({ provider, profile, address });
    const channelCheck = () => checkChannel({ provider, profile, channelId, address, atBlock });
    let result;
    if (command === 'preflight' || command === 'estimate') {
      const [network, offers] = await Promise.all([
        networkCheck({ light: true, includeServices: false }), offerCheck({ quoteOpen: true }),
      ]);
      const preflight = await assessPreflight({ provider, address: command === 'preflight' ? address : null,
        offers: offers.data.offers, budgetFlop: flags.budget ?? null, networkFindings: network.findings,
        runtimeGate: offers.data.offersSummary?.runtimeGate ?? null, feeMultiplier: network.data.feeMultiplier ?? null });
      result = mergeCheckOutputs([network, offers, preflight]);
    } else if (command === 'check') {
      const checks = [['network', () => networkCheck()], ['faucet', faucetCheck],
        ['runtime', runtimeCheck], ['offers', offerCheck]];
      if (address) checks.push(['wallet', walletCheck]);
      if (channelId) checks.push(['channel', channelCheck]);
      const results = await Promise.allSettled(checks.map(([, run]) => run()));
      result = mergeCheckOutputs(results.map((item, index) => item.status === 'fulfilled' ? item.value : {
        errors: [{ source: checks[index][0], fatal: true, message: 'This diagnostic could not interpret a result.',
          origin: flags.fixture ? 'configuration' : 'local_implementation' }],
      }));
    } else {
      const actions = { network: () => networkCheck({ light: flags.light }),
        runtime: runtimeCheck, faucet: faucetCheck, offers: offerCheck, wallet: walletCheck, channel: channelCheck,
        escrow: () => checkEscrow({ provider, profile, maxRecords, atBlock, atHash }) };
      result = await actions[command]();
    }

    report = buildReport({
      command, schema,
      network: profile.network,
      sourceMode: provider.sourceMode,
      checkedAt: fixtureCheckedAt ?? new Date().toISOString(),
      ...result,
    });
  } catch {
    report = buildReport({
      command, schema, network: profile.network, sourceMode: provider.sourceMode, checkedAt: fixtureCheckedAt,
      errors: [{ source: flags.fixture ? 'fixture' : 'inspect', fatal: true,
        origin: flags.fixture ? 'configuration' : 'local_implementation',
        message: flags.fixture ? 'Fixture fields could not be interpreted.' : 'Inspect could not interpret a diagnostic result. Report the command and release version.' }],
    });
  } finally {
    await provider.close();
  }

  return exitCodeForReport(emitReport(report, outputMode, reportFormat), { strict: Boolean(flags.strict) });
}

function emitReport(report, outputMode, { noColor, redact, stdout }) {
  // The output boundary is inside the diagnostic error path: a report that cannot be redacted,
  // serialized or rendered is replaced by a fixed error report instead of an unhandled exception. The
  // caller derives the exit status from the returned report, the one actually written.
  let text;
  let emitted = report;
  try {
    if (redact) emitted = redactReport(report);
    const color = outputMode === 'human' && Boolean(stdout.isTTY && !noColor && !process.env.NO_COLOR);
    text = renderOutput(emitted, outputMode, color);
  } catch {
    const fallback = buildReport({ command: report?.command ?? 'check', schema: report?.schema ?? SCHEMA_VERSION,
      network: report?.network ?? 'testnet', sourceMode: report?.sourceMode ?? 'offline', checkedAt: null,
      errors: [{ source: 'output', fatal: true, origin: 'local_implementation',
        message: 'The report could not be serialized. Report the command and release version.' }] });
    emitted = redact ? redactReport(fallback) : fallback;
    text = renderOutput(emitted, outputMode, false);
  }
  stdout.write(`${text}\n`);
  return emitted;
}

function renderOutput(report, outputMode, color) {
  if (outputMode === 'agent') return canonicalJson(report, false);
  if (outputMode === 'json') return canonicalJson(report, true);
  return renderHumanReport(report, { color });
}
