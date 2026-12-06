#!/usr/bin/env node
/**
 * Fast end-to-end eval & contract verification for the `debloat` skill + CLI
 * and Antigravity harness installation.
 *
 * Exercises a realistic multi-area git repository fixture through:
 *   1. Installing `debloat` across harnesses including Antigravity (~/.gemini/config/skills)
 *   2. Mutual exclusion enforcement (`tests` XOR `code`)
 *   3. Multi-area discovery & single-area scoping
 *   4. Separate `code` analyze -> baseline tests -> clean -> post-clean tests -> delta report
 *   5. Separate `tests` analyze -> baseline tests -> clean -> post-clean tests -> delta report
 *   6. Verifying zero regressions (fixture test suite passes before & after every clean)
 *      and strict score/LOC improvement.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { installSkillsToAgents, AGENTS } from '../../packages/cli/src/install.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const DEBLOAT_BIN = path.join(REPO_ROOT, 'packages', 'cli', 'bin', 'debloat.mjs');

function runDebloat(args, cwd) {
  const r = spawnSync(process.execPath, [DEBLOAT_BIN, ...args], {
    cwd,
    encoding: 'utf8',
  });
  return r;
}

function runFixtureTests(cwd) {
  const r = spawnSync(process.execPath, ['--test', 'packages/api/src/calc.test.mjs'], {
    cwd,
    encoding: 'utf8',
  });
  return r;
}

function initGitRepo(dir) {
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'eval@forgekit.dev'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Forgekit Eval'], { cwd: dir });
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'initial fixture'], { cwd: dir });
}

function createFixtureRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgekit-debloat-e2e-'));
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify(
      {
        name: 'fixture-monorepo',
        private: true,
        type: 'module',
        workspaces: ['packages/*'],
        scripts: { test: 'node --test packages/api/src/calc.test.mjs' },
        dependencies: { 'tiny-math': '1.0.0', 'unused-prod-pkg': '1.0.0' },
        devDependencies: { 'unused-test-pkg': '1.0.0' },
      },
      null,
      2,
    ),
  );

  // Materialize tiny node_modules packages for real dep-LOC accounting
  for (const dep of ['tiny-math', 'unused-prod-pkg', 'unused-test-pkg']) {
    const depDir = path.join(dir, 'node_modules', dep);
    fs.mkdirSync(depDir, { recursive: true });
    fs.writeFileSync(path.join(depDir, 'package.json'), JSON.stringify({ name: dep, version: '1.0.0', type: 'module', main: 'index.js' }));
    fs.writeFileSync(
      path.join(depDir, 'index.js'),
      `export const add = (a, b) => a + b;\n` +
        Array.from({ length: 25 }, (_, i) => `export const c${i} = ${i};`).join('\n') +
        '\n',
    );
  }

  fs.mkdirSync(path.join(dir, 'packages', 'api', 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'packages', 'billing', 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'mocks'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tests', 'fixtures'), { recursive: true });

  fs.writeFileSync(path.join(dir, 'packages', 'api', 'package.json'), JSON.stringify({ name: '@fx/api', type: 'module' }));
  fs.writeFileSync(path.join(dir, 'packages', 'billing', 'package.json'), JSON.stringify({ name: '@fx/billing', type: 'module' }));

  const dupBlock = [
    '  const raw = String(val ?? "").trim();',
    '  const clean = raw.toLowerCase();',
    '  const parts = clean.split("-");',
    '  const left = parts[0] || "zero";',
    '  const right = parts[1] || "one";',
    '  return `${left}:${right}`;',
  ].join('\n');

  fs.writeFileSync(
    path.join(dir, 'packages', 'api', 'src', 'calc.mjs'),
    [
      'import { add } from "tiny-math";',
      '// const deadShim = true;',
      '// TODO delete legacy path',
      'export function sum(a, b) {',
      '  if (a !== null && b !== null) {',
      '    if (typeof a === "number") {',
      '      if (typeof b === "number") {',
      '        return add(a, b);',
      '      }',
      '    }',
      '  }',
      '  return 0;',
      '}',
      'export function normA(val) {',
      dupBlock,
      '}',
      'export function normB(val) {',
      dupBlock,
      '}',
    ].join('\n') + '\n',
  );
  fs.writeFileSync(
    path.join(dir, 'packages', 'api', 'src', 'dead-legacy.mjs'),
    Array.from({ length: 30 }, (_, i) => `export const legacy${i} = ${i};`).join('\n') + '\n',
  );
  fs.writeFileSync(
    path.join(dir, 'packages', 'billing', 'src', 'index.mjs'),
    'export const tax = (n) => n * 0.2;\n',
  );

  // Tests + orphaned fixtures/mocks
  fs.writeFileSync(
    path.join(dir, 'packages', 'api', 'src', 'calc.test.mjs'),
    [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { sum, normA } from "./calc.mjs";',
      'test("sum adds numbers", () => { assert.equal(sum(2, 3), 5); });',
      'test("normA formats key", () => { assert.equal(normA("Ab-Cd"), "ab:cd"); });',
      'test.skip("stale skipped test", () => {});',
    ].join('\n') + '\n',
  );
  fs.writeFileSync(
    path.join(dir, 'mocks', 'unused-mock-server.mjs'),
    'export const startMock = () => ({ port: 9999 });\n',
  );
  fs.writeFileSync(
    path.join(dir, 'tests', 'fixtures', 'orphan-data.json'),
    JSON.stringify({ items: Array.from({ length: 40 }, (_, i) => ({ id: i })) }, null, 2),
  );

  fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\n.debloat/\n');
  initGitRepo(dir);
  return dir;
}

function verifyAntigravityInstall() {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'forgekit-agy-home-'));
  try {
    const results = installSkillsToAgents(['debloat'], ['cursor', 'claude', 'antigravity'], {
      home: fakeHome,
      force: true,
    });
    assert.equal(results.length, 1);
    assert.equal(results[0].status, 'installed');
    const canonical = path.join(fakeHome, '.agents', 'skills', 'debloat', 'SKILL.md');
    const agyLink = AGENTS.antigravity.vendorLink(fakeHome, 'debloat');
    assert.ok(fs.existsSync(canonical), 'canonical SKILL.md exists');
    assert.ok(fs.lstatSync(agyLink).isSymbolicLink(), 'antigravity vendorLink is a symlink/junction');
    assert.ok(fs.existsSync(path.join(agyLink, 'SKILL.md')), 'SKILL.md readable through Antigravity path');
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
}

function main() {
  verifyAntigravityInstall();

  const repo = createFixtureRepo();
  try {
    // 1. Mutual exclusion
    const bad = runDebloat(['scan', '--target', 'both'], repo);
    assert.notEqual(bad.status, 0, 'combined target must be rejected');

    // 2. Multi-area discovery
    const areasRes = runDebloat(['areas', '--target', 'code', '--json'], repo);
    assert.equal(areasRes.status, 0, areasRes.stderr);
    const areasData = JSON.parse(areasRes.stdout);
    assert.equal(areasData.multiple_areas, true);

    // 3. Baseline tests green
    assert.equal(runFixtureTests(repo).status, 0, 'baseline tests must pass');

    // 4. CODE pass (scoped to packages-api): analyze -> clean -> verify
    const codeAnalyze = runDebloat(
      ['new', '--mode', 'analyze', '--target', 'code', '--area', 'packages-api'],
      repo,
    );
    assert.equal(codeAnalyze.status, 0, codeAnalyze.stderr);
    const codeAnalyzePath = path.join(
      repo,
      '.debloat',
      fs.readdirSync(path.join(repo, '.debloat')).find((f) => f.includes('-code-packages-api-analyze.json')),
    );
    const codeAnalyzeJson = JSON.parse(fs.readFileSync(codeAnalyzePath, 'utf8'));
    codeAnalyzeJson.summary = { headline: 'Dead file, duplicate function, unused dep.', top_findings: ['dead-legacy.mjs unused'] };
    codeAnalyzeJson.actions = [
      {
        id: 'A-001',
        category: 'unused_file',
        priority: 'high',
        risk_tier: 'safe',
        status: 'planned',
        title: 'Remove packages/api/src/dead-legacy.mjs',
        locations: ['packages/api/src/dead-legacy.mjs'],
        estimated_loc_saved: 30,
        evidence: 'Zero references in repo',
        proposed_change: 'Delete file',
      },
    ];
    fs.writeFileSync(codeAnalyzePath, JSON.stringify(codeAnalyzeJson, null, 2));
    assert.equal(runDebloat(['render', '--file', codeAnalyzePath], repo).status, 0);
    assert.equal(runDebloat(['export', '--file', codeAnalyzePath], repo).status, 0);

    // Apply safe code clean
    fs.unlinkSync(path.join(repo, 'packages', 'api', 'src', 'dead-legacy.mjs'));
    fs.writeFileSync(
      path.join(repo, 'packages', 'api', 'src', 'calc.mjs'),
      [
        'import { add } from "tiny-math";',
        'export const sum = (a, b) => (typeof a === "number" && typeof b === "number" ? add(a, b) : 0);',
        'export function normA(val) {',
        '  const [left = "zero", right = "one"] = String(val ?? "").trim().toLowerCase().split("-");',
        '  return `${left || "zero"}:${right || "one"}`;',
        '}',
      ].join('\n') + '\n',
    );
    const pkg = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'));
    delete pkg.dependencies['unused-prod-pkg'];
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify(pkg, null, 2));

    assert.equal(runFixtureTests(repo).status, 0, 'post-code-clean tests must stay green');

    const codeClean = runDebloat(
      ['new', '--mode', 'clean', '--target', 'code', '--area', 'packages-api', '--parent', codeAnalyzeJson.report_id],
      repo,
    );
    assert.equal(codeClean.status, 0, codeClean.stderr);
    const codeCleanPath = path.join(
      repo,
      '.debloat',
      fs.readdirSync(path.join(repo, '.debloat')).find((f) => f.includes('-code-packages-api-clean.json')),
    );
    const codeCleanJson = JSON.parse(fs.readFileSync(codeCleanPath, 'utf8'));
    assert.ok(codeCleanJson.delta.sloc_without_dependencies_delta < 0, 'code SLOC without deps decreased');
    assert.ok(codeCleanJson.delta.sloc_with_dependencies_delta < 0, 'code SLOC with deps decreased');
    assert.ok(codeCleanJson.delta.complexity_score_delta <= 0, 'complexity did not worsen');
    assert.ok(codeCleanJson.delta.bloat_score_delta < 0, 'code bloat score decreased');
    assert.equal(runDebloat(['render', '--file', codeCleanPath], repo).status, 0);
    assert.equal(runDebloat(['export', '--file', codeCleanPath], repo).status, 0);

    // 5. TESTS pass (separate run, all areas): analyze -> clean -> verify
    const testsAnalyze = runDebloat(['new', '--mode', 'analyze', '--target', 'tests', '--area', 'all'], repo);
    assert.equal(testsAnalyze.status, 0, testsAnalyze.stderr);
    const testsAnalyzePath = path.join(
      repo,
      '.debloat',
      fs.readdirSync(path.join(repo, '.debloat')).find((f) => f.includes('-tests-all-analyze.json')),
    );
    const testsAnalyzeJson = JSON.parse(fs.readFileSync(testsAnalyzePath, 'utf8'));

    // Apply safe test clean: remove orphaned fixture, unused mock server, skipped test, unused devDep
    fs.unlinkSync(path.join(repo, 'tests', 'fixtures', 'orphan-data.json'));
    fs.unlinkSync(path.join(repo, 'mocks', 'unused-mock-server.mjs'));
    fs.writeFileSync(
      path.join(repo, 'packages', 'api', 'src', 'calc.test.mjs'),
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { sum, normA } from "./calc.mjs";',
        'test("sum adds numbers", () => { assert.equal(sum(2, 3), 5); });',
        'test("normA formats key", () => { assert.equal(normA("Ab-Cd"), "ab:cd"); });',
      ].join('\n') + '\n',
    );
    const pkg2 = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'));
    delete pkg2.devDependencies['unused-test-pkg'];
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify(pkg2, null, 2));

    assert.equal(runFixtureTests(repo).status, 0, 'post-tests-clean tests must stay green');

    const testsClean = runDebloat(
      ['new', '--mode', 'clean', '--target', 'tests', '--area', 'all', '--parent', testsAnalyzeJson.report_id],
      repo,
    );
    assert.equal(testsClean.status, 0, testsClean.stderr);
    const testsCleanPath = path.join(
      repo,
      '.debloat',
      fs.readdirSync(path.join(repo, '.debloat')).find((f) => f.includes('-tests-all-clean.json')),
    );
    const testsCleanJson = JSON.parse(fs.readFileSync(testsCleanPath, 'utf8'));
    assert.ok(testsCleanJson.delta.sloc_without_dependencies_delta < 0, 'test SLOC without deps decreased');
    assert.ok(testsCleanJson.delta.sloc_with_dependencies_delta < 0, 'test SLOC with deps decreased');
    assert.ok(testsCleanJson.delta.bloat_score_delta < 0, 'test bloat score decreased');
    assert.equal(runDebloat(['render', '--file', testsCleanPath], repo).status, 0);
    assert.equal(runDebloat(['export', '--file', testsCleanPath], repo).status, 0);

    process.stdout.write('DEBLOAT E2E GREEN\n');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
}

main();
