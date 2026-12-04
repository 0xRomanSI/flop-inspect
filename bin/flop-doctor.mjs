#!/usr/bin/env node

import { runCli } from '../src/cli.mjs';

const code = await runCli(process.argv.slice(2), { legacySchema: true });
process.exitCode = code;
