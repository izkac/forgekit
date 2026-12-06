#!/usr/bin/env node
/**
 * Run evals/harbor/*.test.mjs via node --test in a per-run temp dir that is removed afterwards.
 * The tests' mkdtemp fixtures mostly never clean up; one run left ~50 dirs in %TEMP%.
 * Same approach as packages/cli/scripts/run-tests.mjs.
 *
 * ponytail: a killed run still leaves this one dir behind.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const evalsDir = path.join(repoRoot, 'evals', 'harbor');
const files = fs.readdirSync(evalsDir).filter((n) => n.endsWith('.test.mjs')).sort().map((n) => path.join(evalsDir, n));

const runTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'forgekit-eval-run-'));
const result = spawnSync(process.execPath, ['--test', ...files], {
  cwd: repoRoot,
  stdio: 'inherit',
  env: { ...process.env, TMPDIR: runTmp, TEMP: runTmp, TMP: runTmp },
});
// rmSync unlinks junctions/symlinks without following them.
fs.rmSync(runTmp, { recursive: true, force: true, maxRetries: 5 });
process.exit(result.status ?? 1);
