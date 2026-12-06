import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { countFileLines, analyzeDependencyLoc } from './loc.mjs';
import { discoverAreas, resolveAreaSelection } from './areas.mjs';
import { scanTargetMetrics, scoreBand } from './metrics.mjs';

test('countFileLines handles C-style comments and strings containing comment markers', () => {
  const js = [
    '// top comment',
    '/* block',
    '   comment */',
    '',
    'const url = "https://example.com//not-a-comment";',
    'const x = 1; // inline comment',
    '/* inline block */ const y = 2;',
    '',
  ].join('\n');

  const counts = countFileLines(js, '.mjs');
  assert.equal(counts.total, 7);
  assert.equal(counts.comments, 3);
  assert.equal(counts.blank, 1);
  assert.equal(counts.sloc, 3);
});

test('countFileLines handles Python comments and docstrings', () => {
  const py = [
    '# comment',
    '"""',
    'module docstring',
    '"""',
    '',
    'def add(a, b):',
    '    return a + b',
  ].join('\n');

  const counts = countFileLines(py, '.py');
  assert.equal(counts.sloc, 2);
  assert.equal(counts.comments, 4);
  assert.equal(counts.blank, 1);
});

test('analyzeDependencyLoc measures prod deps for code and devDeps for tests separately', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'debloat-deps-'));
  try {
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: 'sample-app',
        dependencies: { 'prod-lib': '1.0.0' },
        devDependencies: { 'test-runner-lib': '2.0.0' },
      }),
    );

    // prod-lib -> transitive-lib
    fs.mkdirSync(path.join(dir, 'node_modules', 'prod-lib', 'tests'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'node_modules', 'prod-lib', 'package.json'),
      JSON.stringify({ name: 'prod-lib', version: '1.0.0', dependencies: { 'transitive-lib': '1.0.0' } }),
    );
    fs.writeFileSync(
      path.join(dir, 'node_modules', 'prod-lib', 'index.js'),
      'export function a() {\n  return 1;\n}\n',
    );
    // Third-party tests/ inside node_modules should be ignored.
    fs.writeFileSync(
      path.join(dir, 'node_modules', 'prod-lib', 'tests', 'ignore.js'),
      'const ignored = 1;\nconst ignored2 = 2;\n',
    );

    fs.mkdirSync(path.join(dir, 'node_modules', 'transitive-lib'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'node_modules', 'transitive-lib', 'package.json'),
      JSON.stringify({ name: 'transitive-lib', version: '1.0.0' }),
    );
    fs.writeFileSync(
      path.join(dir, 'node_modules', 'transitive-lib', 'index.js'),
      'export const t = 42;\nexport const u = 99;\n',
    );

    fs.mkdirSync(path.join(dir, 'node_modules', 'test-runner-lib'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'node_modules', 'test-runner-lib', 'package.json'),
      JSON.stringify({ name: 'test-runner-lib', version: '2.0.0' }),
    );
    fs.writeFileSync(
      path.join(dir, 'node_modules', 'test-runner-lib', 'index.js'),
      'export function run() {\n  return true;\n}\nexport const v = 1;\n',
    );

    const codeDeps = analyzeDependencyLoc(dir, 'code', ['.']);
    assert.equal(codeDeps.status, 'measured');
    assert.equal(codeDeps.direct_count, 1);
    assert.equal(codeDeps.transitive_count, 1);
    assert.equal(codeDeps.total_sloc, 5); // 3 from prod-lib + 2 from transitive-lib

    const testDeps = analyzeDependencyLoc(dir, 'tests', ['.']);
    assert.equal(testDeps.status, 'measured');
    assert.equal(testDeps.direct_count, 1);
    assert.equal(testDeps.transitive_count, 0);
    assert.equal(testDeps.total_sloc, 4); // 4 from test-runner-lib
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('analyzeDependencyLoc reports unavailable and null sloc when node_modules is missing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'debloat-deps-missing-'));
  try {
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'uninstalled', dependencies: { 'some-pkg': '1.0.0' } }),
    );
    const res = analyzeDependencyLoc(dir, 'code', ['.']);
    assert.equal(res.status, 'unavailable');
    assert.equal(res.total_sloc, null);
    assert.deepEqual(res.missing_packages, ['some-pkg']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cleaning bloated code measurably lowers LOC, complexity score, and bloat score', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'debloat-code-mono-'));
  try {
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: 'bloat-demo',
        dependencies: { 'used-dep': '1.0.0', 'unused-dep': '1.0.0' },
      }),
    );
    for (const dep of ['used-dep', 'unused-dep']) {
      fs.mkdirSync(path.join(dir, 'node_modules', dep), { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'node_modules', dep, 'package.json'),
        JSON.stringify({ name: dep, version: '1.0.0' }),
      );
      fs.writeFileSync(
        path.join(dir, 'node_modules', dep, 'index.js'),
        Array.from({ length: 40 }, (_, i) => `export const x${i} = ${i};`).join('\n') + '\n',
      );
    }

    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    const dupBlock = [
      '  const normalized = String(input).trim().toLowerCase();',
      '  const parts = normalized.split(":");',
      '  const head = parts[0] || "default";',
      '  const tail = parts[1] || "none";',
      '  const combined = `${head}-${tail}`;',
      '  return combined.replace(/[^a-z0-9-]/g, "");',
    ].join('\n');

    fs.writeFileSync(
      path.join(dir, 'src', 'index.mjs'),
      [
        'import { x0 } from "used-dep";',
        '// const deadLine1 = 1;',
        '// const deadLine2 = 2;',
        '// TODO remove old shim',
        'export function formatA(input) {',
        '  if (input) {',
        '    if (typeof input === "string") {',
        '      for (let i = 0; i < 3; i += 1) {',
        '        if (i === 2 && x0 === 0 || i === 1) {',
        '          if (input.length > 0) {',
        '            console.log(i);',
        '          }',
        '        }',
        '      }',
        '    }',
        '  }',
        dupBlock,
        '}',
        'export function formatB(input) {',
        dupBlock,
        '}',
      ].join('\n') + '\n',
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'orphan-legacy-helper.mjs'),
      Array.from({ length: 30 }, (_, i) => `export const unused${i} = ${i};`).join('\n') + '\n',
    );

    const discBefore = discoverAreas(dir, 'code');
    const before = scanTargetMetrics(dir, 'code', resolveAreaSelection(discBefore, 'all'));
    assert.ok(before.bloat.unreferenced_candidates.some((c) => c.file.includes('orphan-legacy-helper')));
    assert.ok(before.bloat.unused_direct_dependencies.includes('unused-dep'));
    assert.ok(before.bloat.duplication.duplicated_lines > 0);
    assert.ok(before.simplification_candidates.length > 0, 'surfaces simplification candidates');
    assert.ok(before.loc.with_dependencies.sloc > before.loc.without_dependencies.sloc);

    // Clean: remove orphan file, unused dep, duplicate block, and flatten nesting.
    fs.unlinkSync(path.join(dir, 'src', 'orphan-legacy-helper.mjs'));
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'bloat-demo', dependencies: { 'used-dep': '1.0.0' } }),
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'index.mjs'),
      [
        'import { x0 } from "used-dep";',
        'export function formatKey(input) {',
        dupBlock,
        '}',
        'export const seed = x0;',
      ].join('\n') + '\n',
    );

    const discAfter = discoverAreas(dir, 'code');
    const after = scanTargetMetrics(dir, 'code', resolveAreaSelection(discAfter, 'all'));
    assert.ok(after.loc.without_dependencies.sloc < before.loc.without_dependencies.sloc);
    assert.ok(after.loc.with_dependencies.sloc < before.loc.with_dependencies.sloc);
    assert.ok(after.complexity.score < before.complexity.score);
    assert.ok(after.bloat.score < before.bloat.score);
    assert.equal(scoreBand(0), 'low');
    assert.equal(scoreBand(40), 'moderate');
    assert.equal(scoreBand(65), 'high');
    assert.equal(scoreBand(90), 'critical');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('tests target detects skipped tests, sleeps, assertion-free tests, and orphaned mocks/fixtures', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'debloat-tests-'));
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'tests', 'fixtures'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'mocks'), { recursive: true });

    fs.writeFileSync(path.join(dir, 'src', 'math.mjs'), 'export const add = (a, b) => a + b;\n');
    fs.writeFileSync(
      path.join(dir, 'tests', 'math.test.mjs'),
      [
        'import test from "node:test";',
        'test.skip("old feature", () => {});',
        'test("no assertions", async () => {',
        '  await new Promise((r) => setTimeout(r, 50));',
        '});',
      ].join('\n') + '\n',
    );
    fs.writeFileSync(
      path.join(dir, 'tests', 'fixtures', 'orphan-payload.json'),
      JSON.stringify({ rows: Array.from({ length: 40 }, (_, i) => ({ id: i })) }, null, 2),
    );
    fs.writeFileSync(
      path.join(dir, 'mocks', 'legacy-mock-server.mjs'),
      'export function startLegacyMock() { return 3000; }\n',
    );

    const disc = discoverAreas(dir, 'tests');
    const metrics = scanTargetMetrics(dir, 'tests', resolveAreaSelection(disc, 'all'));
    assert.equal(metrics.bloat.skipped_tests, 1);
    assert.equal(metrics.bloat.sleep_calls, 1);
    assert.deepEqual(metrics.bloat.assertion_free_test_files, ['tests/math.test.mjs']);
    assert.ok(metrics.bloat.unreferenced_candidates.some((c) => c.file.includes('orphan-payload.json')));
    assert.ok(metrics.bloat.unreferenced_candidates.some((c) => c.file.includes('legacy-mock-server.mjs')));
    assert.ok(metrics.bloat.tests_breakdown.mock_or_stub.files === 1);
    assert.ok(metrics.bloat.tests_breakdown.fixture_or_snapshot.files === 1);
    assert.ok(metrics.bloat.score > 25);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
