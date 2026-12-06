#!/usr/bin/env node
/**
 * Test Optimize CLI — deterministic test-area & runner discovery, static
 * slowness/config scanning, timing-report profiling (Jest/Vitest/Playwright/JUnit),
 * report scaffolding, Markdown rendering, and CI validation for the
 * `test-optimize` skill.
 *
 * Usage: test-optimize <command> [args...]
 * Install: test-optimize install → forgekit install --skills test-optimize …
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { isVersionFlag, versionLine } from '../src/version.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(__dirname, '..', 'src');
const OPT_SRC = path.join(SRC, 'test-optimize');

/** @type {Record<string, { script: string, prependArgs?: string[] }>} */
const COMMANDS = {
  areas: { script: path.join(OPT_SRC, 'areas.mjs') },
  scan: { script: path.join(OPT_SRC, 'scan.mjs') },
  profile: { script: path.join(OPT_SRC, 'profile.mjs') },
  new: { script: path.join(OPT_SRC, 'new.mjs') },
  render: { script: path.join(OPT_SRC, 'render.mjs') },
  export: { script: path.join(OPT_SRC, 'export.mjs') },
  install: {
    script: path.join(SRC, 'install.mjs'),
    prependArgs: ['--skills', 'test-optimize'],
  },
};

function printHelp() {
  process.stdout.write(`Test Optimize — analyze slow test suites and optimize them safely

Usage:
  test-optimize <command> [args...]

Commands:
  areas                   Auto-discover test areas/modules and detected test runners
  scan                    Static slowness/config audit + risk score + stratified sample
  profile                 Parse Jest/Vitest/Playwright/JUnit timing reports (Pareto + slowest)
  new                     Scaffold .test-optimize/<id>-<area>-<mode>.json with scan + timing
  render                  Validate JSON and generate paired Markdown report
  export                  Validate + summarize (+ optional regression/slow-file CI gates)
  install                 Alias → forgekit install --skills test-optimize

Prefer \`forgekit install\` to pick multiple skills + agents at once.

Global:
  test-optimize --help
  test-optimize --version
  test-optimize <command> --help
`);
}

const argv = process.argv.slice(2);
if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') {
  printHelp();
  process.exit(0);
}

if (isVersionFlag(argv[0])) {
  process.stdout.write(versionLine('test-optimize'));
  process.exit(0);
}

const [cmd, ...rest] = argv;
const entry = COMMANDS[cmd];

if (!entry) {
  process.stderr.write(`Unknown command: ${cmd}\n\n`);
  printHelp();
  process.exit(1);
}

const args = [...(entry.prependArgs ?? []), ...rest];
const r = spawnSync(process.execPath, [entry.script, ...args], {
  stdio: 'inherit',
  cwd: process.cwd(),
  env: {
    ...process.env,
    FORGEKIT_ROOT: path.resolve(__dirname, '..', '..', '..'),
    FORGEKIT_CLI_ROOT: path.resolve(__dirname, '..'),
  },
});

process.exit(r.status ?? 1);
