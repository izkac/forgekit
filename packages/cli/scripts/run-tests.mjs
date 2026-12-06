#!/usr/bin/env node
/**
 * Run all src test files (*.test.mjs) via node --test.
 *
 * Node 20 does not expand globs passed to `node --test`; Node 22+ does.
 * Explicit file discovery keeps CI green on the engines.node >=20 matrix.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cliRoot = path.resolve(__dirname, '..');
const srcRoot = path.join(cliRoot, 'src');

/**
 * @param {string} dir
 * @returns {string[]}
 */
function findTestFiles(dir) {
  /** @type {string[]} */
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...findTestFiles(full));
    else if (entry.name.endsWith('.test.mjs')) out.push(full);
  }
  return out;
}

const files = findTestFiles(srcRoot).sort();
if (files.length === 0) {
  console.error(`No *.test.mjs files under ${srcRoot}`);
  process.exit(1);
}

// One temp dir per run: tests' mkdtemp fixtures (git repos, replay worktrees) land in it and
// go with it. Most fixtures never clean up; on a busy day they left hundreds of dirs in %TEMP%.
// ponytail: a killed run still leaves this one dir behind.
const runTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'forgekit-test-run-'));

const concurrency = process.env.FORGEKIT_TEST_CONCURRENCY;
const testArgs = [
  '--test',
  ...(concurrency ? [`--test-concurrency=${concurrency}`] : []),
  ...files,
];

const result = spawnSync(process.execPath, testArgs, {
  cwd: cliRoot,
  stdio: 'inherit',
  env: {
    ...process.env,
    TMPDIR: runTmp,
    TEMP: runTmp,
    TMP: runTmp,
    // Keep saveSession's fleet-registry mirroring away from ~/.forgekit
    // when tests exercise session saves with scratch projects.
    // `<tmp>/sessions`, so the gate-fires log beside it stays in this run's dir.
    FORGEKIT_FLEET_DIR: path.join(runTmp, 'sessions'),
  },
});
// rmSync unlinks junctions without following them, so linked node_modules targets are safe.
fs.rmSync(runTmp, { recursive: true, force: true, maxRetries: 5 });
process.exit(result.status ?? 1);
