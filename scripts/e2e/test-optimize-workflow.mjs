#!/usr/bin/env node
/**
 * Fast end-to-end eval & contract verification for `test-optimize` +
 * Forge slow Tier-3 hint + Antigravity harness installation.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { installSkillsToAgents, AGENTS } from '../../packages/cli/src/install.mjs';
import { buildAnalysis, formatAnalysis, SLOW_VERIFY_RUN_MS } from '../../packages/cli/src/analyze.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BIN = path.join(REPO_ROOT, 'packages', 'cli', 'bin', 'test-optimize.mjs');

function runOpt(args, cwd) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8' });
}

function verifyInstall() {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'fk-testopt-home-'));
  try {
    const res = installSkillsToAgents(['test-optimize'], ['cursor', 'claude', 'antigravity'], {
      home: fakeHome,
      force: true,
    });
    assert.equal(res.length, 1);
    const agyLink = AGENTS.antigravity.vendorLink(fakeHome, 'test-optimize');
    assert.ok(fs.lstatSync(agyLink).isSymbolicLink());
    assert.ok(fs.existsSync(path.join(agyLink, 'SKILL.md')));
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
}

function verifyForgeSlowVerifyNudge() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fk-slow-verify-'));
  try {
    const sessDir = path.join(dir, '.forge', 'sessions', 's-slow');
    fs.mkdirSync(sessDir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.forge', 'sessions.jsonl'),
      JSON.stringify({ sessionId: 's-slow', slug: 'slow-feat', endedAt: '2026-12-06T12:00:00.000Z' }) + '\n',
    );
    fs.writeFileSync(
      path.join(sessDir, 'verify-runs.jsonl'),
      JSON.stringify({ scope: 'full', command: 'npm test', exit: 0, ok: true, durationMs: SLOW_VERIFY_RUN_MS + 300000 }) + '\n',
    );
    const analysis = buildAnalysis({ cwd: dir });
    assert.equal(analysis.verifyRuns.fullCount, 1);
    assert.equal(analysis.verifyRuns.slowRuns, 1);
    const text = formatAnalysis(analysis);
    assert.match(text, /test-optimize analyze/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function verifyEndToEndWorkflow() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'fk-testopt-e2e-'));
  try {
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'fx', workspaces: ['packages/*'] }));
    fs.mkdirSync(path.join(repo, 'packages', 'server', 'tests'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'packages', 'client', 'src', 'test'), { recursive: true });

    fs.writeFileSync(
      path.join(repo, 'packages', 'server', 'package.json'),
      JSON.stringify({
        name: '@fx/server',
        devDependencies: { jest: '29.0.0' },
        jest: { maxWorkers: 1, workerIdleMemoryLimit: '512MB', verbose: true },
      }),
    );
    fs.writeFileSync(
      path.join(repo, 'packages', 'server', 'tests', 'setup.ts'),
      'afterEach(async () => { for (const c of Object.values(mongoose.connection.collections)) await c.deleteMany({}); });\n',
    );
    fs.writeFileSync(
      path.join(repo, 'packages', 'server', 'tests', 'pure.test.ts'),
      'test("pure", () => { expect(1).toBe(1); });\n',
    );

    fs.writeFileSync(
      path.join(repo, 'packages', 'client', 'package.json'),
      JSON.stringify({ name: '@fx/client', devDependencies: { vitest: '3.0.0' } }),
    );
    fs.writeFileSync(
      path.join(repo, 'packages', 'client', 'vitest.config.js'),
      'export default { test: { environment: "jsdom", pool: "vmForks" } };\n',
    );
    fs.writeFileSync(
      path.join(repo, 'packages', 'client', 'src', 'test', 'ui.test.tsx'),
      'import { PlusIcon } from "@heroicons/react/24/outline";\ntest("ui", () => {});\n',
    );

    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'eval@forgekit.dev'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Forgekit Eval'], { cwd: repo });
    execFileSync('git', ['add', '-A'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo });

    const areas = JSON.parse(runOpt(['areas', '--json'], repo).stdout);
    assert.equal(areas.multiple_areas, true);

    const beforePath = path.join(repo, 'before-server.json');
    fs.writeFileSync(
      beforePath,
      JSON.stringify({
        startTime: 1000,
        testResults: [
          {
            name: path.join(repo, 'packages', 'server', 'tests', 'pure.test.ts'),
            startTime: 1000,
            endTime: 31000,
            assertionResults: [{ fullName: 'pure', status: 'passed', duration: 30000 }],
          },
        ],
      }),
    );

    const an = runOpt(['new', '--mode', 'analyze', '--area', 'packages-server', '--timing', beforePath], repo);
    assert.equal(an.status, 0, an.stderr);
    const analyzeFile = fs.readdirSync(path.join(repo, '.test-optimize')).find((f) => f.endsWith('-analyze.json'));
    const analyzePath = path.join(repo, '.test-optimize', analyzeFile);
    const analyzeJson = JSON.parse(fs.readFileSync(analyzePath, 'utf8'));
    assert.equal(runOpt(['render', '--file', analyzePath], repo).status, 0);

    // Apply Phase 0 + Phase 1 fixes on server
    fs.writeFileSync(
      path.join(repo, 'packages', 'server', 'package.json'),
      JSON.stringify({
        name: '@fx/server',
        devDependencies: { jest: '29.0.0' },
        jest: { maxWorkers: 4, workerIdleMemoryLimit: '1536MB', verbose: false, projects: ['pure', 'mongo'] },
      }),
    );
    fs.writeFileSync(
      path.join(repo, 'packages', 'server', 'tests', 'setup.ts'),
      'afterEach(async () => { await cleanDirtyCollections(); });\n',
    );
    const afterPath = path.join(repo, 'after-server.json');
    fs.writeFileSync(
      afterPath,
      JSON.stringify({
        startTime: 1000,
        testResults: [
          {
            name: path.join(repo, 'packages', 'server', 'tests', 'pure.test.ts'),
            startTime: 1000,
            endTime: 7000,
            assertionResults: [{ fullName: 'pure', status: 'passed', duration: 6000 }],
          },
        ],
      }),
    );

    const opt = runOpt(
      ['new', '--mode', 'optimize', '--area', 'packages-server', '--parent', analyzeJson.report_id, '--timing', afterPath],
      repo,
    );
    assert.equal(opt.status, 0, opt.stderr);
    const optFile = fs.readdirSync(path.join(repo, '.test-optimize')).find((f) => f.endsWith('-optimize.json'));
    const optPath = path.join(repo, '.test-optimize', optFile);
    const optJson = JSON.parse(fs.readFileSync(optPath, 'utf8'));
    assert.equal(optJson.delta.speedup_pct, 80);
    assert.equal(optJson.delta.coverage_parity_ok, true);
    assert.ok(optJson.delta.risk_score_delta < 0);
    assert.equal(runOpt(['export', '--file', optPath, '--render-md', '--fail-on-coverage-drop'], repo).status, 0);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
}

verifyInstall();
verifyForgeSlowVerifyNudge();
verifyEndToEndWorkflow();
process.stdout.write('TEST-OPTIMIZE E2E GREEN\n');
