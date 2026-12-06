#!/usr/bin/env node
/**
 * Debloat CLI — deterministic area discovery, LOC (with & without deps),
 * complexity & bloat scoring, verification signals, report scaffolding,
 * Markdown rendering, and validation for the `debloat` skill.
 *
 * Usage: debloat <command> [args...]
 * Install: debloat install → forgekit install --skills debloat …
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { isVersionFlag, versionLine } from '../src/version.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(__dirname, '..', 'src');
const DEBLOAT_SRC = path.join(SRC, 'debloat');

/** @type {Record<string, { script: string, prependArgs?: string[] }>} */
const COMMANDS = {
  areas: { script: path.join(DEBLOAT_SRC, 'areas.mjs') },
  scan: { script: path.join(DEBLOAT_SRC, 'scan.mjs') },
  signals: { script: path.join(DEBLOAT_SRC, 'signals.mjs') },
  new: { script: path.join(DEBLOAT_SRC, 'new.mjs') },
  render: { script: path.join(DEBLOAT_SRC, 'render.mjs') },
  export: { script: path.join(DEBLOAT_SRC, 'export.mjs') },
  install: {
    script: path.join(SRC, 'install.mjs'),
    prependArgs: ['--skills', 'debloat'],
  },
};

function printHelp() {
  process.stdout.write(`Debloat — analyze and safely clean bloat in tests or code

Usage:
  debloat <command> [args...]

Commands:
  areas                   Auto-discover repo areas/modules for --target tests|code
  scan                    Compute LOC (with/without deps), complexity & bloat scores
  signals                 Plan baseline/post-clean verification & optional analyzer commands
  new                     Scaffold .debloat/<id>-<target>-<area>-<mode>.json with metrics
  render                  Validate JSON and generate paired Markdown report
  export                  Validate + summarize (+ optional score threshold gates)
  install                 Alias → forgekit install --skills debloat

Targets are strictly mutually exclusive: always pass --target tests OR --target code.
Prefer \`forgekit install\` to pick multiple skills + agents at once.

Global:
  debloat --help
  debloat --version
  debloat <command> --help
`);
}

const argv = process.argv.slice(2);
if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') {
  printHelp();
  process.exit(0);
}

if (isVersionFlag(argv[0])) {
  process.stdout.write(versionLine('debloat'));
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
