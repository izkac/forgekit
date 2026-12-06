#!/usr/bin/env node
/**
 * Forgekit meta CLI — install / list / update / uninstall skills across agents.
 *
 * Skill day-to-day commands stay on `forge` and `review`.
 *
 * Usage: forgekit <command> [args...]
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { isVersionFlag, versionLine } from '../src/version.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(__dirname, '..', 'src');

/** @type {Record<string, { script: string, prependArgs?: string[] }>} */
const COMMANDS = {
  install: { script: 'install.mjs' },
  list: { script: 'install.mjs', prependArgs: ['--list'] },
  update: { script: 'install.mjs', prependArgs: ['--update'] },
  uninstall: { script: 'install.mjs', prependArgs: ['--uninstall'] },
};

function printHelp() {
  process.stdout.write(`Forgekit — portable agent skills

Usage:
  forgekit <command> [args...]

Commands:
  install                 Install skills into ~/.agents/skills/ (Claude/Windsurf/Antigravity: symlink from vendor path)
  list                    Show installed / missing / outdated (unique dest + harness aliases)
  update                  Refresh outdated skills; npm i -g a newer @izkac/forgekit if published
  uninstall               Remove installed skill directories

Install picks skills and agents (interactive on TTY, or via flags).
Also asks about planning engine (OpenSpec vs specs) and ADRs:

  forgekit install
  forgekit install --skills forge,thorough-code-review --agents cursor,claude
  forgekit install --adr --adr-dir docs/adr --adr-project
  forgekit install --all-skills --all-agents --force
  forgekit list
  forgekit update
  forgekit uninstall --skills forge --agents cursor

Day-to-day skill CLIs (same package):

  forge …                 Forge workflow sessions
  review …                Thorough code review pipeline
  debloat …               Analyze and safely clean code or test bloat
  test-optimize …         Analyze slow test suites and optimize runtime safely

  forge install …         Alias → forgekit install --skills forge …
  review install …        Alias → forgekit install --skills thorough-code-review …
  debloat install …       Alias → forgekit install --skills debloat …
  test-optimize install … Alias → forgekit install --skills test-optimize …

Global:
  forgekit --help
  forgekit --version
`);
}

const argv = process.argv.slice(2);
if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') {
  printHelp();
  process.exit(0);
}

if (isVersionFlag(argv[0])) {
  process.stdout.write(versionLine('forgekit'));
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
const r = spawnSync(process.execPath, [path.join(SRC, entry.script), ...args], {
  stdio: 'inherit',
  cwd: process.cwd(),
  env: {
    ...process.env,
    FORGEKIT_ROOT: path.resolve(__dirname, '..', '..', '..'),
    FORGEKIT_CLI_ROOT: path.resolve(__dirname, '..'),
  },
});

process.exit(r.status ?? 1);
