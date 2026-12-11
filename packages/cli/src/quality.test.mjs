import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import {
  assessRange,
  classifyQualityBucket,
  computeDiffHash,
  parseAddedLineRanges,
} from './quality.mjs';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function makeTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-quality-'));
  git(dir, ['init']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test User']);
  return dir;
}

function writeRel(dir, rel, content) {
  const full = path.join(dir, ...rel.split('/'));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

function commitAll(dir, message) {
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', message]);
  return git(dir, ['rev-parse', 'HEAD']);
}

test('classifyQualityBucket splits prod, tests, docs, config, and ignores lockfiles', () => {
  assert.equal(classifyQualityBucket('src/app.mjs'), 'prod');
  assert.equal(classifyQualityBucket('src/app.test.mjs'), 'tests');
  assert.equal(classifyQualityBucket('README.md'), 'docs');
  assert.equal(classifyQualityBucket('docs/guide.mdx'), 'docs');
  assert.equal(classifyQualityBucket('package.json'), 'config');
  assert.equal(classifyQualityBucket('.github/workflows/ci.yml'), 'config');
  assert.equal(classifyQualityBucket('package-lock.json'), 'ignored');
  assert.equal(classifyQualityBucket('dist/bundle.min.js'), 'ignored');
});

test('parseAddedLineRanges extracts added 1-based line intervals from git diff -U0 output', () => {
  const diff = [
    'diff --git a/src/a.mjs b/src/a.mjs',
    '--- a/src/a.mjs',
    '+++ b/src/a.mjs',
    '@@ -3,0 +4,3 @@',
    '+const a = 1;',
    '+const b = 2;',
    '+const c = 3;',
    '@@ -10,2 +13 @@',
    '-old1',
    '-old2',
    '+new1',
    '@@ -20,2 +22,0 @@',
    '-removed1',
    '-removed2',
  ].join('\n');
  assert.deepEqual(parseAddedLineRanges(diff), [
    [4, 6],
    [13, 13],
  ]);
});

test('assessRange splits prod/tests/docs/config SLOC, tracks untracked files, and computes deterministic diffHash', () => {
  const dir = makeTempRepo();
  try {
    writeRel(dir, 'src/existing.mjs', 'export function keep(x) {\n  return x + 1;\n}\n');
    writeRel(dir, 'package.json', JSON.stringify({ name: 'demo', version: '1.0.0' }, null, 2));
    const base = commitAll(dir, 'initial');

    // Modify prod, add untracked prod + test + doc + lockfile
    writeRel(
      dir,
      'src/existing.mjs',
      '// comment\nexport function keep(x) {\n  const y = x + 1;\n  return y * 2;\n}\n',
    );
    writeRel(dir, 'src/new-mod.mjs', 'export function add(a, b) {\n  return a + b;\n}\n');
    writeRel(
      dir,
      'src/new-mod.test.mjs',
      'import assert from "node:assert/strict";\nimport { add } from "./new-mod.mjs";\nassert.equal(add(1, 2), 3);\n',
    );
    writeRel(dir, 'README.md', '# Demo\n\nLine one.\n');
    writeRel(dir, 'package-lock.json', '{\n  "lockfileVersion": 3\n}\n');

    const first = assessRange({ cwd: dir, baseCommit: base, includeWorktree: true });
    const second = assessRange({ cwd: dir, baseCommit: base, includeWorktree: true });

    assert.equal(first.available, true);
    assert.equal(first.size.prod.addedSloc > 0, true);
    assert.equal(first.size.tests.addedSloc, 3);
    assert.equal(first.size.docs.addedSloc, 2);
    assert.equal(first.size.files.newFiles.includes('src/new-mod.mjs'), true);
    assert.equal(first.size.files.newFiles.includes('src/new-mod.test.mjs'), true);
    assert.equal(first.size.files.ignored.includes('package-lock.json'), true);
    assert.ok(first.size.testToProdRatio > 0);
    assert.equal(first.diffHash, second.diffHash);
    assert.ok(first.fileHashes['src/new-mod.mjs']);

    // Mutating an untracked file changes diffHash
    writeRel(dir, 'src/new-mod.mjs', 'export function add(a, b) {\n  return a + b + 1;\n}\n');
    const third = assessRange({ cwd: dir, baseCommit: base, includeWorktree: true });
    assert.notEqual(third.diffHash, first.diffHash);
    assert.equal(computeDiffHash({ cwd: dir, baseCommit: base, includeWorktree: true }), third.diffHash);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('assessRange detects files crossing 400 SLOC and manifest-gated new direct dependencies', () => {
  const dir = makeTempRepo();
  try {
    const baseLines = Array.from({ length: 395 }, (_, i) => `const v${i} = ${i};`).join('\n') + '\n';
    writeRel(dir, 'src/growing.mjs', baseLines);
    writeRel(
      dir,
      'package.json',
      JSON.stringify({ name: 'demo', version: '1.0.0', dependencies: { existing: '1.0.0' } }, null, 2),
    );
    const base = commitAll(dir, 'base');

    const extra = Array.from({ length: 12 }, (_, i) => `const extra${i} = ${i};`).join('\n') + '\n';
    writeRel(dir, 'src/growing.mjs', baseLines + extra);
    writeRel(
      dir,
      'package.json',
      JSON.stringify(
        {
          name: 'demo',
          version: '1.0.0',
          dependencies: { existing: '1.0.0', 'tiny-pkg': '1.0.0' },
        },
        null,
        2,
      ),
    );
    writeRel(
      dir,
      'node_modules/tiny-pkg/package.json',
      JSON.stringify({ name: 'tiny-pkg', version: '1.0.0' }),
    );
    writeRel(dir, 'node_modules/tiny-pkg/index.js', 'export const x = 1;\nexport const y = 2;\n');
    const head = commitAll(dir, 'grow and add dep');

    const report = assessRange({ cwd: dir, baseCommit: base, headCommit: head });
    assert.equal(report.size.crossedOversizedFiles.length, 1);
    assert.equal(report.size.crossedOversizedFiles[0].file, 'src/growing.mjs');
    assert.equal(report.size.crossedOversizedFiles[0].beforeSloc, 395);
    assert.equal(report.size.crossedOversizedFiles[0].afterSloc, 407);
    assert.deepEqual(report.size.newDeps.added, ['tiny-pkg']);
    assert.equal(report.size.newDeps.manifestChanged, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('assessRange skips previously hashed unchanged files when excludeFileHashes is passed', () => {
  const dir = makeTempRepo();
  try {
    writeRel(dir, 'src/a.mjs', 'export const a = 1;\n');
    const base = commitAll(dir, 'base');

    writeRel(dir, 'src/g1.mjs', 'export const g1 = 1;\nexport const g2 = 2;\n');
    const group1 = assessRange({ cwd: dir, baseCommit: base, includeWorktree: true });
    assert.equal(group1.size.prod.addedSloc, 2);

    // Group 2 adds another file while checkpoints are off (same baseCommit)
    writeRel(dir, 'src/g2.mjs', 'export const g3 = 3;\n');
    const group2 = assessRange({
      cwd: dir,
      baseCommit: base,
      includeWorktree: true,
      previousFileHashes: group1.fileHashes,
    });
    assert.equal(group2.size.prod.addedSloc, 1);
    assert.deepEqual(group2.size.files.newFiles, ['src/g2.mjs']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('delta complexity ignores pre-existing legacy complexity and flags new/worsened functions', () => {
  const dir = makeTempRepo();
  try {
    const legacyBranches = Array.from({ length: 18 }, (_, i) => `  if (x === ${i}) return ${i};`).join('\n');
    const legacyFile = `export function legacyMess(x) {\n${legacyBranches}\n  return -1;\n}\n`;
    writeRel(dir, 'src/legacy.mjs', legacyFile);
    const base = commitAll(dir, 'legacy base');

    // Add a clean 3-line helper to the legacy file — should NOT blame legacyMess
    writeRel(dir, 'src/legacy.mjs', `${legacyFile}\nexport function tidy(v) {\n  return v + 1;\n}\n`);
    const cleanReport = assessRange({ cwd: dir, baseCommit: base, includeWorktree: true });
    assert.equal(cleanReport.complexity.newOverThreshold.length, 0);
    assert.equal(cleanReport.complexity.worsenedFunctions.length, 0);
    assert.equal(cleanReport.items.some((i) => i.detail.includes('legacyMess')), false);

    // Now add a genuinely complex new function (cyclomatic >= 15)
    const complexBranches = Array.from({ length: 16 }, (_, i) => `  if (a === ${i}) return ${i};`).join('\n');
    writeRel(dir, 'src/new-complex.mjs', `export function gnarly(a) {\n${complexBranches}\n  return 0;\n}\n`);
    const complexReport = assessRange({ cwd: dir, baseCommit: base, includeWorktree: true });
    assert.equal(complexReport.complexity.newOverThreshold.length, 1);
    assert.equal(complexReport.complexity.newOverThreshold[0].name, 'gnarly');
    assert.ok(complexReport.complexity.deltaCyclomatic >= 16);
    assert.equal(complexReport.verdict, 'act');
    assert.ok(complexReport.items.some((i) => i.bucket === 'act' && i.kind === 'complex_function' && i.id.startsWith('Q-')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('duplication detects intra-diff clones and diff-vs-repo clones overlapping added lines', () => {
  const dir = makeTempRepo();
  try {
    const helperBlock = [
      'export function formatInvoice(order) {',
      '  const subtotal = order.items.reduce((s, x) => s + x.price * x.qty, 0);',
      '  const tax = Math.round(subtotal * 0.22);',
      '  const shipping = subtotal > 100 ? 0 : 12;',
      '  const discount = order.coupon ? Math.min(subtotal, order.coupon) : 0;',
      '  const total = subtotal + tax + shipping - discount;',
      '  return { subtotal, tax, shipping, discount, total };',
      '}',
    ].join('\n');
    writeRel(dir, 'src/existing-helper.mjs', `${helperBlock}\n`);
    const base = commitAll(dir, 'base with helper');

    // Duplicate the existing repo block inside a new file
    writeRel(
      dir,
      'src/copy.mjs',
      helperBlock.replace('formatInvoice', 'computeReceipt') + '\n',
    );

    const report = assessRange({ cwd: dir, baseCommit: base, includeWorktree: true });
    assert.equal(report.verdict, 'act');
    assert.ok(report.duplication.vsRepo.length >= 1);
    assert.ok(report.items.some((i) => i.bucket === 'act' && i.kind === 'duplicate_vs_repo'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bloat detectors flag debug prints, commented code, unregistered TODOs, dead private helpers, and test hygiene', () => {
  const dir = makeTempRepo();
  try {
    writeRel(dir, 'package.json', JSON.stringify({ name: 'demo', main: 'src/index.mjs' }, null, 2));
    writeRel(dir, 'src/index.mjs', 'export const ok = true;\n');
    const base = commitAll(dir, 'base');

    writeRel(
      dir,
      'src/feature.mjs',
      [
        'function unusedPrivateHelper(v) {',
        '  return v * 2;',
        '}',
        'export function runFeature(x) {',
        '  console.log("debug", x);',
        '  // const deadLine = x + 1;',
        '  // TODO: unregistered follow-up',
        '  // TODO: deferred item tracked in deferrals',
        '  return x + 1;',
        '}',
      ].join('\n') + '\n',
    );
    writeRel(
      dir,
      'src/feature.test.mjs',
      [
        'import test from "node:test";',
        'test.skip("skipped case", () => {',
        '  setTimeout(() => {}, 50);',
        '});',
      ].join('\n') + '\n',
    );

    const report = assessRange({
      cwd: dir,
      baseCommit: base,
      includeWorktree: true,
      knownDeferrals: ['deferred item tracked in deferrals'],
      plannedFiles: ['src/feature.mjs', 'src/feature.test.mjs'],
    });
    assert.equal(report.verdict, 'act');
    const kinds = new Set(report.items.filter((i) => i.bucket === 'act').map((i) => i.kind));
    assert.ok(kinds.has('debug_output'));
    assert.ok(kinds.has('commented_code'));
    assert.ok(kinds.has('unregistered_todo'));
    assert.ok(kinds.has('dead_new_symbol'));
    assert.ok(kinds.has('test_hygiene'));

    // Only the unregistered TODO should be flagged, not the deferred one
    const todoItems = report.items.filter((i) => i.kind === 'unregistered_todo');
    assert.equal(todoItems.length, 1);
    assert.match(todoItems[0].detail, /unregistered follow-up/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('note checks flag scope-creep files, single-use wrappers, new exports, empty catch, and smoke secret patterns', () => {
  const dir = makeTempRepo();
  try {
    writeRel(dir, 'src/planned.mjs', 'export function baseFn(x) { return x; }\n');
    const base = commitAll(dir, 'base');

    writeRel(
      dir,
      'src/planned.mjs',
      [
        'export function baseFn(x) { return x; }',
        'export function thinWrapper(x) {',
        '  return baseFn(x);',
        '}',
        'export function safeRun(fn) {',
        '  try { return fn(); } catch {}',
        '}',
        'export const TOKEN = "ghp_1234567890abcdefghij1234567890abcd";',
      ].join('\n') + '\n',
    );
    writeRel(dir, 'src/unplanned.mjs', 'export const extra = 1;\n');

    const report = assessRange({
      cwd: dir,
      baseCommit: base,
      includeWorktree: true,
      plannedFiles: ['src/planned.mjs'],
    });
    const noteKinds = new Set(report.items.filter((i) => i.bucket === 'note').map((i) => i.kind));
    assert.ok(noteKinds.has('scope_creep_file'));
    assert.ok(noteKinds.has('single_use_abstraction'));
    // Empty catch in a prod file is actionable (quality-by-construction); it stays a note in tests.
    assert.ok(report.items.some((i) => i.kind === 'empty_catch' && i.bucket === 'act'));
    assert.ok(noteKinds.has('secret_smoke'));
    assert.ok(noteKinds.has('new_public_export'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('diff-vs-repo duplication is not blinded by >=10 pre-existing repo clone clusters', () => {
  const dir = makeTempRepo();
  try {
    // Seed 12 pre-existing duplicate clusters across unrelated files
    for (let k = 0; k < 12; k += 1) {
      const body = [
        `export function preA_${k}(x) {`,
        `  const p1 = x.a${k} + 1;`,
        `  const p2 = p1 * 2 + x.b${k};`,
        `  const p3 = p2 - x.c${k};`,
        `  const p4 = p3 + x.d${k};`,
        `  const p5 = p4 * x.e${k};`,
        `  return { p1, p2, p3, p4, p5 };`,
        `}`,
      ].join('\n');
      writeRel(dir, `src/pre_${k}_a.mjs`, `${body}\n`);
      writeRel(dir, `src/pre_${k}_b.mjs`, `${body.replace(`preA_${k}`, `preB_${k}`)}\n`);
    }
    const targetBlock = [
      'export function targetLedger(rows) {',
      '  const cleaned = rows.filter((r) => r.active && r.amount > 0);',
      '  const gross = cleaned.reduce((sum, r) => sum + r.amount, 0);',
      '  const fee = Math.round(gross * 0.03);',
      '  const net = gross - fee;',
      '  const avg = cleaned.length ? net / cleaned.length : 0;',
      '  return { count: cleaned.length, gross, fee, net, avg };',
      '}',
    ].join('\n');
    writeRel(dir, 'src/target.mjs', `${targetBlock}\n`);
    const base = commitAll(dir, 'many pre-existing clones');

    writeRel(dir, 'src/dup-target.mjs', `${targetBlock.replace('targetLedger', 'copyLedger')}\n`);
    const report = assessRange({ cwd: dir, baseCommit: base, includeWorktree: true });
    assert.ok(report.duplication.vsRepo.length >= 1, 'must detect diff-vs-repo clone despite >10 repo clones');
    assert.ok(report.items.some((i) => i.kind === 'duplicate_vs_repo'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('renamed file with 1-line edit reports small delta rather than whole-file added SLOC', () => {
  const dir = makeTempRepo();
  try {
    const body = Array.from({ length: 80 }, (_, i) => `export const item_${i} = ${i};`).join('\n') + '\n';
    writeRel(dir, 'src/old-name.mjs', body);
    const base = commitAll(dir, 'original file');

    fs.rmSync(path.join(dir, 'src', 'old-name.mjs'));
    writeRel(dir, 'src/new-name.mjs', `${body}export const added_one = 999;\n`);
    const head = commitAll(dir, 'rename + 1 line');

    const report = assessRange({ cwd: dir, baseCommit: base, headCommit: head });
    assert.equal(report.size.prod.addedSloc, 1);
    assert.equal(report.size.files.renamed.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bare TODO is never suppressed by unrelated deferrals, and extreme non-zero test:prod ratio emits note', () => {
  const dir = makeTempRepo();
  try {
    writeRel(dir, 'src/base.mjs', 'export const a = 1;\n');
    const base = commitAll(dir, 'base');

    const prodLines = Array.from({ length: 60 }, (_, i) => `export const p${i} = ${i};`).join('\n');
    writeRel(dir, 'src/big.mjs', `${prodLines}\n// TODO:\n// FIXME: short\n`);
    writeRel(dir, 'src/big.test.mjs', 'import assert from "node:assert/strict";\nassert.equal(1, 1);\n');

    const report = assessRange({
      cwd: dir,
      baseCommit: base,
      includeWorktree: true,
      knownDeferrals: ['wire score rollup into ledger'],
    });
    const todos = report.items.filter((i) => i.kind === 'unregistered_todo');
    assert.equal(todos.length, 2, 'bare TODO and unmatched FIXME must both be flagged');
    assert.ok(report.items.some((i) => i.bucket === 'note' && i.kind === 'extreme_test_ratio'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('classifyQualityBucket classifies Rust *_tests.rs, *-testkit, snapshots, and evidence JSON accurately', () => {
  assert.equal(classifyQualityBucket('crates/helm-core/src/managed/exec_tests.rs'), 'tests');
  assert.equal(classifyQualityBucket('crates/helm-testkit/src/trash_fixture.rs'), 'tests');
  assert.equal(classifyQualityBucket('apps/helm-cli/tests/snapshots/help.snap'), 'ignored');
  assert.equal(classifyQualityBucket('design/workspace-refresh/evidence/run/output.json'), 'ignored');
  // Real source files in an evidence/ folder stay prod
  assert.equal(classifyQualityBucket('src/evidence/collector.ts'), 'prod');
});

test('Rust mod declarations satisfy dead_new_file while genuinely orphan .rs files still trigger', () => {
  const dir = makeTempRepo();
  try {
    writeRel(dir, 'crates/app/src/lib.rs', 'pub fn root() -> i32 { 1 }\n');
    const base = commitAll(dir, 'rust base');

    writeRel(dir, 'crates/app/src/lib.rs', 'pub mod wired_mod;\npub fn root() -> i32 { wired_mod::val() }\n');
    writeRel(dir, 'crates/app/src/wired_mod.rs', 'pub fn val() -> i32 { 42 }\n');
    writeRel(dir, 'crates/app/src/orphan_mod.rs', 'pub fn unused() -> i32 { 0 }\n');
    writeRel(dir, 'crates/app/build.rs', 'fn main() {}\n');

    const report = assessRange({ cwd: dir, baseCommit: base, includeWorktree: true });
    const deadFiles = report.items.filter((i) => i.kind === 'dead_new_file').map((i) => i.file);
    assert.equal(deadFiles.includes('crates/app/src/wired_mod.rs'), false);
    assert.equal(deadFiles.includes('crates/app/build.rs'), false);
    assert.equal(deadFiles.includes('crates/app/src/orphan_mod.rs'), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('worsened_function ignores tiny edits to already-long functions but flags crossings and major growth', () => {
  const dir = makeTempRepo();
  try {
    const makeLines = (prefix, n) => Array.from({ length: n }, (_, i) => `  const ${prefix}${i} = ${i};`).join('\n');
    const baseSrc = [
      'export function alreadyLong(x) {',
      makeLines('a', 68),
      '  return x;',
      '}',
      'export function nearLimit(y) {',
      makeLines('b', 54),
      '  return y;',
      '}',
    ].join('\n') + '\n';
    writeRel(dir, 'src/mod.mjs', baseSrc);
    const base = commitAll(dir, 'base');

    // Tiny +3 SLOC edit to alreadyLong with zero cyclomatic/depth jump should NOT trigger
    const tinyEdit = baseSrc.replace('  return x;', '  const extra1 = x + 1;\n  const extra2 = extra1 + 1;\n  return extra2;');
    writeRel(dir, 'src/mod.mjs', tinyEdit);
    const tinyReport = assessRange({ cwd: dir, baseCommit: base, includeWorktree: true });
    assert.equal(tinyReport.complexity.worsenedFunctions.length, 0);

    // Crossing 60 SLOC from below (nearLimit: 57 -> 65) + big growth (+12 SLOC) on alreadyLong SHOULD trigger both
    const bigEdit = baseSrc
      .replace('  return x;', `${makeLines('big', 12)}\n  return x;`)
      .replace('  return y;', `${makeLines('cross', 8)}\n  return y;`);
    writeRel(dir, 'src/mod.mjs', bigEdit);
    const bigReport = assessRange({ cwd: dir, baseCommit: base, includeWorktree: true });
    const names = bigReport.complexity.worsenedFunctions.map((f) => f.name).sort();
    assert.deepEqual(names, ['alreadyLong', 'nearLimit']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('same-name functions in one file pair with their own base twin (Rust-style several `new`)', () => {
  const dir = makeTempRepo();
  try {
    const long = Array.from({ length: 70 }, (_, i) => `    const v${i} = ${i};`).join('\n');
    const src = [
      'export class Plan {',
      `  build(x) {\n${long}\n    return x;\n  }`,
      '}',
      'export class Engine {',
      '  build() { return 1; }',
      '}',
    ].join('\n') + '\n';
    writeRel(dir, 'src/two.mjs', src);
    const base = commitAll(dir, 'base');
    // Only a new line above both: the long `build` moves but does not change.
    writeRel(dir, 'src/two.mjs', `export const added = 1;\n${src}`);
    const report = assessRange({ cwd: dir, baseCommit: base, includeWorktree: true });
    assert.equal(report.complexity.worsenedFunctions.length, 0, JSON.stringify(report.complexity.worsenedFunctions));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('test-file duplicate_intra_diff is demoted to note while prod duplicate_intra_diff stays act', () => {
  const dir = makeTempRepo();
  try {
    writeRel(dir, 'src/seed.mjs', 'export const seed = 1;\n');
    const base = commitAll(dir, 'base');

    const block = [
      'function setupFixture(input) {',
      '  const alpha = input.items.filter((x) => x.enabled);',
      '  const beta = alpha.map((x) => x.value * 3);',
      '  const gamma = beta.reduce((s, n) => s + n, 0);',
      '  const delta = Math.max(gamma, 10);',
      '  const epsilon = delta - alpha.length;',
      '  return { alpha, beta, gamma, delta, epsilon };',
      '}',
    ].join('\n');
    writeRel(dir, 'src/a.test.mjs', `import assert from "node:assert/strict";\n${block}\nassert.ok(setupFixture({ items: [] }));\n`);
    writeRel(dir, 'src/b.test.mjs', `import assert from "node:assert/strict";\n${block}\nassert.ok(setupFixture({ items: [] }));\n`);

    const testOnly = assessRange({ cwd: dir, baseCommit: base, includeWorktree: true });
    const testDup = testOnly.items.filter((i) => i.kind === 'duplicate_intra_diff');
    assert.ok(testDup.length >= 1);
    assert.equal(testDup.every((i) => i.bucket === 'note'), true);
    assert.equal(testOnly.verdict, 'note');

    writeRel(dir, 'src/a.mjs', `export ${block}\n`);
    writeRel(dir, 'src/b.mjs', `export ${block.replace('setupFixture', 'buildFixture')}\n`);
    const withProd = assessRange({ cwd: dir, baseCommit: base, includeWorktree: true });
    assert.equal(withProd.verdict, 'act');
    assert.ok(withProd.items.some((i) => i.kind === 'duplicate_intra_diff' && i.bucket === 'act'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('test_hygiene ignores Playwright test.setTimeout and rAF stubs while catching real setTimeout sleeps', () => {
  const dir = makeTempRepo();
  try {
    writeRel(dir, 'src/base.mjs', 'export const x = 1;\n');
    const base = commitAll(dir, 'base');

    writeRel(
      dir,
      'e2e/sample.spec.ts',
      [
        'import { test, expect } from "@playwright/test";',
        'test.setTimeout(180_000);',
        'test("ok", async () => {',
        '  vi.stubGlobal("requestAnimationFrame", (cb) => setTimeout(cb, 0));',
        '  expect(1).toBe(1);',
        '});',
      ].join('\n') + '\n',
    );
    const clean = assessRange({ cwd: dir, baseCommit: base, includeWorktree: true });
    const cleanSleeps = clean.items.filter((i) => i.kind === 'test_hygiene' && i.metric === 'sleep in test');
    assert.equal(cleanSleeps.length, 0);

    writeRel(
      dir,
      'e2e/sample.spec.ts',
      [
        'import { test, expect } from "@playwright/test";',
        'test.setTimeout(180_000);',
        'test("slow", async () => {',
        '  await new Promise((resolve) => setTimeout(resolve, 50));',
        '  expect(1).toBe(1);',
        '});',
      ].join('\n') + '\n',
    );
    const dirty = assessRange({ cwd: dir, baseCommit: base, includeWorktree: true });
    const dirtySleeps = dirty.items.filter((i) => i.kind === 'test_hygiene' && i.metric === 'sleep in test');
    assert.equal(dirtySleeps.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('data-literal nesting is not control-flow depth, and maxFunction names the max owner', () => {
  const dir = makeTempRepo();
  writeRel(dir, 'src/keep.mjs', 'export const keep = 1;\n');
  const base = commitAll(dir, 'base');
  writeRel(
    dir,
    'src/config.mjs',
    [
      'export function others() {',
      '  return {',
      '    hooks: {',
      '      start: [',
      '        { hooks: [{ type: "command", command: "forge hook" }] },',
      '      ],',
      '    },',
      '  };',
      '}',
      'export function pick(a, b, c) {',
      '  if (a) return 1;',
      '  if (b) return 2;',
      '  if (c) return 3;',
      '  return 0;',
      '}',
      '',
    ].join('\n'),
  );
  const report = assessRange({ cwd: dir, baseCommit: base, includeWorktree: true });
  assert.ok(!report.complexity.newOverThreshold.some((f) => f.name === 'others'), 'object literal is not nesting');
  assert.equal(report.complexity.maxFunction?.name, 'pick');
  assert.equal(report.complexity.maxFunction?.cyclomatic, report.complexity.maxCyclomatic);
});

test('group assessment folds nested repos, and group close recomputes the same diffHash', async () => {
  const { assessGroup, currentGroupDiffHash } = await import('./quality-report.mjs');
  const root = makeTempRepo();
  writeRel(root, 'README.md', '# root\n');
  const base = commitAll(root, 'base');
  const nestedDir = path.join(root, 'web');
  fs.mkdirSync(nestedDir);
  git(nestedDir, ['init']);
  git(nestedDir, ['config', 'user.email', 'test@example.com']);
  git(nestedDir, ['config', 'user.name', 'Test User']);
  writeRel(nestedDir, 'src/keep.mjs', 'export const keep = 1;\n');
  const nestedBase = commitAll(nestedDir, 'base');
  writeRel(
    nestedDir,
    'src/route.mjs',
    'export function route(a) {\n  if (a) return 1;\n  return 0;\n}\n',
  );
  const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-quality-session-'));
  const session = { id: 's', baseCommit: base, nestedBaseCommits: { web: nestedBase } };

  const { report } = assessGroup({ cwd: root, sessionDir, session, group: '01-route' });
  assert.ok(report.size.prod.addedSloc > 0, 'nested code is measured');
  assert.ok(report.size.files.added.includes('web/src/route.mjs'));
  assert.equal(currentGroupDiffHash({ cwd: root, sessionDir, session, group: '01-route' }), report.diffHash);
  writeRel(nestedDir, 'src/route.mjs', 'export function route(a) {\n  return a ? 2 : 0;\n}\n');
  assert.notEqual(currentGroupDiffHash({ cwd: root, sessionDir, session, group: '01-route' }), report.diffHash);
});

/** A function with `branches` ifs (cyclomatic branches + 1) and `pad` extra flat lines. */
function jsFunction(name, branches, pad = 0) {
  const lines = [`export function ${name}(x) {`];
  for (let i = 0; i < branches; i += 1) lines.push(`  if (x === ${i}) return ${i};`);
  for (let i = 0; i < pad; i += 1) lines.push(`  const v${i} = x + ${i};`);
  lines.push('  return -1;', '}');
  return lines.join('\n');
}

test('hotspot ratchet: +1 branch in a 40+ function is an act hotspot_growth, not worsened_function', () => {
  const dir = makeTempRepo();
  writeRel(dir, 'src/big.mjs', `${jsFunction('big', 42)}\n${jsFunction('small', 3)}\n`);
  const base = commitAll(dir, 'base');
  writeRel(dir, 'src/big.mjs', `${jsFunction('big', 43)}\n${jsFunction('small', 4)}\n`);
  const report = assessRange({ cwd: dir, baseCommit: base, includeWorktree: true });
  const growth = report.items.filter((i) => i.kind === 'hotspot_growth');
  assert.equal(growth.length, 1);
  assert.equal(growth[0].bucket, 'act');
  assert.match(growth[0].detail, /big/);
  assert.ok(!report.items.some((i) => i.kind === 'worsened_function' && i.line === growth[0].line));
  // A non-hotspot growing by one branch stays below every threshold: no item.
  assert.ok(!report.items.some((i) => /small/.test(i.detail ?? '')));
});

test('hotspot ratchet: +10 SLOC in a 200+ SLOC function is act; a shrink lands in hotspotsReduced', () => {
  const dir = makeTempRepo();
  writeRel(dir, 'src/long.mjs', `${jsFunction('long', 1, 210)}\n`);
  writeRel(dir, 'src/shrink.mjs', `${jsFunction('shrink', 45)}\n`);
  const base = commitAll(dir, 'base');
  writeRel(dir, 'src/long.mjs', `${jsFunction('long', 1, 222)}\n`);
  writeRel(dir, 'src/shrink.mjs', `${jsFunction('shrink', 30)}\n`);
  const report = assessRange({ cwd: dir, baseCommit: base, includeWorktree: true });
  const growth = report.items.filter((i) => i.kind === 'hotspot_growth');
  assert.deepEqual(growth.map((i) => i.file), ['src/long.mjs']);
  const reduced = report.complexity.hotspotsReduced;
  assert.equal(reduced.length, 1);
  assert.equal(reduced[0].name, 'shrink');
  assert.ok(reduced[0].afterCyclomatic < reduced[0].beforeCyclomatic);
});

test('hotspot ratchet: test files and custom thresholds', () => {
  const dir = makeTempRepo();
  writeRel(dir, 'src/big.test.mjs', `${jsFunction('bigTest', 42)}\n`);
  writeRel(dir, 'src/mid.mjs', `${jsFunction('mid', 12)}\n`);
  const base = commitAll(dir, 'base');
  writeRel(dir, 'src/big.test.mjs', `${jsFunction('bigTest', 43)}\n`);
  writeRel(dir, 'src/mid.mjs', `${jsFunction('mid', 13)}\n`);
  const report = assessRange({
    cwd: dir,
    baseCommit: base,
    includeWorktree: true,
    thresholds: { hotspotCyclomatic: 10, maxCyclomaticActionable: 30 },
  });
  assert.deepEqual(
    report.items.filter((i) => i.kind === 'hotspot_growth').map((i) => i.file),
    ['src/mid.mjs'],
  );
});

test('escape hatches on added prod lines are act; justified ones and .expect are notes; tests skipped', () => {
  const dir = makeTempRepo();
  writeRel(dir, 'src/keep.mjs', 'export const keep = 1;\n');
  writeRel(dir, 'src/lib.rs', 'pub fn keep() {}\n');
  const base = commitAll(dir, 'base');
  writeRel(
    dir,
    'src/app.ts',
    [
      'export function run(x: unknown) {',
      '  // eslint-disable-next-line no-console',
      '  console.info(x);',
      '  // eslint-disable-next-line no-console -- CLI output is the product',
      '  console.info(x);',
      '  // @ts-ignore',
      '  const y = (x as any).value;',
      '  // why: the SDK types are wrong for this overload',
      '  const z = (x as any).other;',
      '  try { return y + z; } catch {}',
      '}',
      '',
    ].join('\n'),
  );
  writeRel(
    dir,
    'src/lib.rs',
    [
      'pub fn keep() {}',
      '#[allow(dead_code)]',
      'pub fn parse(s: &str) -> u32 {',
      '    let a: u32 = s.parse().unwrap();',
      '    let b: u32 = s.parse().expect("validated by caller");',
      '    a + b',
      '}',
      '#[cfg(test)]',
      'mod tests {',
      '    #[test]',
      '    fn t() { assert_eq!(super::parse("1"), 2); "1".parse::<u32>().unwrap(); }',
      '}',
      '',
    ].join('\n'),
  );
  writeRel(dir, 'src/tool.py', 'import os  # noqa\nVALUE = os.environ["X"]  # type: ignore\n');
  writeRel(dir, 'src/app.test.ts', '// @ts-ignore\nconst t = (1 as any);\n');
  const report = assessRange({ cwd: dir, baseCommit: base, includeWorktree: true });
  const hatches = report.items.filter((i) => i.kind === 'escape_hatch');
  const at = (file, line) => hatches.find((i) => i.file === file && i.line === line);
  assert.equal(at('src/app.ts', 2)?.bucket, 'act', 'unjustified eslint-disable');
  assert.equal(at('src/app.ts', 4)?.bucket, 'note', 'eslint-disable with -- reason');
  assert.equal(at('src/app.ts', 6)?.bucket, 'act', '@ts-ignore');
  assert.equal(at('src/app.ts', 7)?.bucket, 'act', 'as any');
  assert.equal(at('src/app.ts', 9)?.bucket, 'note', 'as any justified on the line above');
  assert.equal(at('src/lib.rs', 2)?.bucket, 'act', '#[allow]');
  assert.equal(at('src/lib.rs', 4)?.bucket, 'act', '.unwrap()');
  assert.equal(at('src/lib.rs', 5)?.bucket, 'note', '.expect("…")');
  assert.equal(at('src/lib.rs', 11), undefined, 'inline #[cfg(test)] module is test code');
  assert.equal(at('src/tool.py', 1)?.bucket, 'act', '# noqa');
  assert.equal(at('src/tool.py', 2)?.bucket, 'act', '# type: ignore');
  assert.ok(!hatches.some((i) => i.file === 'src/app.test.ts'), 'test files are skipped');
  const emptyCatch = report.items.find((i) => i.kind === 'empty_catch' && i.file === 'src/app.ts');
  assert.equal(emptyCatch?.bucket, 'act', 'empty catch in prod is act');
});

test('a catch that explains itself, or one in a test file, is not an act empty_catch', () => {
  const dir = makeTempRepo();
  writeRel(dir, 'src/keep.mjs', 'export const keep = 1;\n');
  const base = commitAll(dir, 'base');
  writeRel(dir, 'src/a.mjs', 'export function a(f) {\n  try { f(); } catch { /* best effort: cache warmup */ }\n}\n');
  writeRel(dir, 'src/a.test.mjs', "import test from 'node:test';\ntest('x', () => { try { JSON.parse('x'); } catch {} });\n");
  const report = assessRange({ cwd: dir, baseCommit: base, includeWorktree: true });
  const catches = report.items.filter((i) => i.kind === 'empty_catch');
  assert.deepEqual(catches, [], 'a commented catch is not empty; test files are not scanned for it');
});

test('review round 1: justification must be a comment, multi-line empty catch is act, quoted directives are not hatches', () => {
  const dir = makeTempRepo();
  writeRel(dir, 'src/keep.mjs', 'export const keep = 1;\n');
  const base = commitAll(dir, 'base');
  writeRel(
    dir,
    'src/run.ts',
    [
      'export function run(reason: string) {',
      '  // eslint-disable-next-line no-console',
      '  console.info(reason);',
      '  const s = `// eslint-disable-next-line no-console`;',
      '  try { JSON.parse(s); } catch (err) {',
      '  }',
      '  try { JSON.parse(s); } catch (err) {',
      '    // why: malformed input is expected here',
      '  }',
      '}',
      '',
    ].join('\n'),
  );
  const report = assessRange({ cwd: dir, baseCommit: base, includeWorktree: true });
  const hatches = report.items.filter((i) => i.kind === 'escape_hatch');
  assert.equal(hatches.find((i) => i.line === 2)?.bucket, 'act', '`reason:` in code above is not a justification');
  assert.equal(hatches.find((i) => i.line === 4), undefined, 'a directive quoted in a string is not a hatch');
  const catches = report.items.filter((i) => i.kind === 'empty_catch');
  assert.deepEqual(catches.map((i) => [i.line, i.bucket]), [[5, 'act']], 'multi-line empty catch is act; a commented one is not');
});

test('review round 1: a hotspot that did not grow still gets worsened_function for deeper nesting', () => {
  const dir = makeTempRepo();
  const flat = jsFunction('hot', 44);
  writeRel(dir, 'src/hot.mjs', `${flat}\n`);
  const base = commitAll(dir, 'base');
  // Same branch count, fewer SLOC, but four flat branches now nest four deep.
  const nested = flat.replace(
    '  if (x === 0) return 0;\n  if (x === 1) return 1;\n  if (x === 2) return 2;\n  if (x === 3) return 3;',
    '  if (x === 0) { if (x === 1) { if (x === 2) { if (x === 3) { return 3; } } } }',
  );
  assert.notEqual(nested, flat);
  writeRel(dir, 'src/hot.mjs', `${nested}\n`);
  const report = assessRange({ cwd: dir, baseCommit: base, includeWorktree: true });
  assert.equal(report.items.filter((i) => i.kind === 'hotspot_growth').length, 0);
  assert.ok(report.items.some((i) => i.kind === 'worsened_function' && /hot/.test(i.detail)), JSON.stringify(report.items));
});

test('review round 2: `#` is a comment only in Python; a commented-out catch is not an empty catch', () => {
  const dir = makeTempRepo();
  writeRel(dir, 'src/keep.mjs', 'export const keep = 1;\n');
  const base = commitAll(dir, 'base');
  writeRel(
    dir,
    'src/box.ts',
    [
      'export class Box {',
      '  #reason: string = "";',
      '  // eslint-disable-next-line no-console',
      '  log() { console.info(this.#reason); }',
      '  // " // why: quoted" is not a comment either',
      '}',
      '// try { a(); } catch (e) {',
      '// }',
      '',
    ].join('\n'),
  );
  writeRel(dir, 'src/tool.py', '# why: vendored module has no stubs\nimport vendored  # type: ignore\n');
  const report = assessRange({ cwd: dir, baseCommit: base, includeWorktree: true });
  const hatch = (file, line) => report.items.find((i) => i.kind === 'escape_hatch' && i.file === file && i.line === line);
  assert.equal(hatch('src/box.ts', 3)?.bucket, 'act', 'a TS private field above is not a justification');
  assert.equal(hatch('src/tool.py', 2)?.bucket, 'note', 'a Python # why: comment above still justifies');
  assert.deepEqual(report.items.filter((i) => i.kind === 'empty_catch'), [], 'a commented-out catch is not code');
});

test('Rust #[cfg(test)] handles both directions: early test decls do not hide prod escape hatches, and inline mod tests are not prod act items', () => {
  const dir = makeTempRepo();
  try {
    const bigTestBody = Array.from({ length: 205 }, (_, i) => `        let x${i} = ${i};`).join('\n');
    writeRel(
      dir,
      'src/lib.rs',
      [
        '#[cfg(test)]',
        'mod external_tests;',
        '#[cfg(test)]',
        'use std::fmt;',
        'pub struct App {',
        '    #[cfg(test)]',
        '    pub probe: usize,',
        '    pub count: usize,',
        '}',
        'pub fn run(val: Option<i32>) -> i32 {',
        '    val.unwrap_or(0)',
        '}',
        '#[cfg(test)]',
        'mod tests {',
        '    #[test]',
        '    fn giant_test_harness() {',
        bigTestBody,
        '        assert_eq!(x0, 0);',
        '    }',
        '}',
        '',
      ].join('\n'),
    );
    const base = commitAll(dir, 'base');

    // Add an unjustified `.unwrap()` in prod AFTER the early `#[cfg(test)]` lines,
    // grow the inline test function by 12 lines (would be `hotspot_growth` if misclassified as prod),
    // add a long inline test function (65 SLOC), and duplicate an 8-line block inside `mod tests`.
    const extraTestLines = Array.from({ length: 12 }, (_, i) => `        let y${i} = ${i};`).join('\n');
    const longNewTest = Array.from({ length: 65 }, (_, i) => `        let z${i} = ${i};`).join('\n');
    const dupBlock = [
      '        let a = build_fixture("one");',
      '        let b = build_fixture("two");',
      '        let c = build_fixture("three");',
      '        let d = build_fixture("four");',
      '        let e = build_fixture("five");',
      '        let f = build_fixture("six");',
      '        assert_eq!(a + b + c + d + e + f, 6);',
    ].join('\n');
    writeRel(
      dir,
      'src/lib.rs',
      [
        '#[cfg(test)]',
        'mod external_tests;',
        '#[cfg(test)]',
        'use std::fmt;',
        'pub struct App {',
        '    #[cfg(test)]',
        '    pub probe: usize,',
        '    pub count: usize,',
        '}',
        'pub fn run(val: Option<i32>) -> i32 {',
        '    val.unwrap()',
        '}',
        '#[cfg(test)]',
        'mod tests {',
        '    #[test]',
        '    fn giant_test_harness() {',
        bigTestBody,
        extraTestLines,
        '        assert_eq!(x0, 0);',
        '    }',
        '    #[test]',
        '    fn long_inline_test() {',
        longNewTest,
        '        assert_eq!(z0, 0);',
        '    }',
        '    #[test]',
        '    fn dup_one() {',
        dupBlock,
        '    }',
        '    #[test]',
        '    fn dup_two() {',
        dupBlock,
        '    }',
        '}',
        '',
      ].join('\n'),
    );

    const report = assessRange({ cwd: dir, baseCommit: base, includeWorktree: true });
    // 1. Prod `.unwrap()` after early `#[cfg(test)]` decls MUST still be caught as act `escape_hatch`
    assert.ok(
      report.items.some((i) => i.bucket === 'act' && i.kind === 'escape_hatch' && i.file === 'src/lib.rs' && i.line === 11),
      `expected act escape_hatch on prod line 11; got ${JSON.stringify(report.items)}`,
    );
    // 2. Inline `#[cfg(test)] mod tests` must NOT emit prod `hotspot_growth` or act `complex_function`/`worsened_function`/`duplicate_intra_diff`
    assert.equal(report.items.filter((i) => i.kind === 'hotspot_growth').length, 0, 'inline test growth is not hotspot_growth');
    assert.equal(
      report.items.filter((i) => i.bucket === 'act' && (i.kind === 'complex_function' || i.kind === 'worsened_function' || i.kind === 'duplicate_intra_diff')).length,
      0,
      `inline test complexity/duplication must be note, not act: ${JSON.stringify(report.items)}`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('dead_new_file exempts fuzz generators and standalone executable scripts', () => {
  const dir = makeTempRepo();
  try {
    writeRel(dir, 'src/keep.mjs', 'export const keep = 1;\n');
    const base = commitAll(dir, 'base');
    writeRel(dir, 'crates/vfs/fuzz/generate_corpus.py', 'def gen():\n    return b"ok"\n');
    writeRel(dir, 'tools/check_all.py', 'def main():\n    pass\n\nif __name__ == "__main__":\n    main()\n');
    writeRel(dir, 'src/orphan_helper.mjs', 'export function nobodyCallsMe() { return 1; }\n');

    const report = assessRange({ cwd: dir, baseCommit: base, includeWorktree: true });
    const deadFiles = report.items.filter((i) => i.kind === 'dead_new_file').map((i) => i.file);
    assert.deepEqual(deadFiles, ['src/orphan_helper.mjs']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
