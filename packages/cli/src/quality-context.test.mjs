import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FORGE_BIN = path.resolve(__dirname, '..', 'bin', 'forge.mjs');

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function runForge(cwd, args) {
  return spawnSync(process.execPath, [FORGE_BIN, ...args], { cwd, encoding: 'utf8' });
}

function writeRel(dir, rel, content) {
  const full = path.join(dir, ...rel.split('/'));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

/** A JS function with `branches` if-statements (cyclomatic = branches + 1). */
function jsFunction(name, branches) {
  const body = Array.from({ length: branches }, (_, i) => `  if (x === ${i}) return ${i};`).join('\n');
  return `export function ${name}(x) {\n${body}\n  return -1;\n}\n`;
}

/** Temp repo with tracked files; returns its dir. */
function makeRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-quality-context-'));
  git(dir, ['init']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test User']);
  for (const [rel, content] of Object.entries(files)) writeRel(dir, rel, content);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', 'init']);
  return dir;
}

test('quality context lists a cross-directory reuse candidate and reports a new planned file as not found', () => {
  const dir = makeRepo({
    'crates/core/src/suggestions/store.rs': 'pub fn save(x: u32) -> u32 {\n    x + 1\n}\n',
    'crates/core/src/workspace/mod.rs': 'pub fn open() {}\n',
    'crates/core/tests/store_tests.rs': 'fn store_roundtrip() {}\n',
    'web/store.ts': 'export const store = 1;\n',
  });
  try {
    const res = runForge(dir, ['quality', 'context', '--files', 'crates/core/src/workspace/recent_store.rs', '--json']);
    assert.equal(res.status, 0, res.stderr);
    const ctx = JSON.parse(res.stdout);
    const reuse = ctx.reuse.map((c) => c.file);
    assert.ok(reuse.includes('crates/core/src/suggestions/store.rs'), JSON.stringify(ctx.reuse));
    assert.ok(!reuse.includes('crates/core/tests/store_tests.rs'), 'test files are not reuse candidates');
    assert.ok(!reuse.includes('web/store.ts'), 'search stays inside the planned top-level directory');
    assert.deepEqual(ctx.missing, ['crates/core/src/workspace/recent_store.rs']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('quality context code rules follow configured thresholds (markdown)', () => {
  const dir = makeRepo({
    '.forge/config.json': JSON.stringify({ quality: { maxCyclomaticActionable: 12 } }),
    'src/a.mjs': 'export const a = 1;\n',
  });
  try {
    const res = runForge(dir, ['quality', 'context', '--files', 'src/a.mjs']);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /### Code rules \(checked at group close\)/);
    assert.match(res.stdout, /cyclomatic complexity below 12/);
    assert.match(res.stdout, /### Hotspots in planned files/);
    assert.match(res.stdout, /### Reuse candidates/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('quality context lists hotspots in planned prod files with line, cyclomatic and SLOC', () => {
  const dir = makeRepo({
    'src/big.mjs': `${jsFunction('small', 2)}\n${jsFunction('huge', 45)}`,
  });
  try {
    const res = runForge(dir, ['quality', 'context', '--files', 'src/big.mjs', '--json']);
    assert.equal(res.status, 0, res.stderr);
    const ctx = JSON.parse(res.stdout);
    assert.equal(ctx.hotspots.length, 1, JSON.stringify(ctx.hotspots));
    const [h] = ctx.hotspots;
    assert.equal(h.file, 'src/big.mjs');
    assert.equal(h.name, 'huge');
    assert.ok(h.line > 1);
    assert.ok(h.cyclomatic >= 40);
    assert.ok(h.sloc > 40);
    assert.deepEqual(ctx.missing, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('quality context matches functions by identifiers in --text and caps candidates at 8', () => {
  const files = { 'src/util/time.mjs': 'export function formatDuration(ms) {\n  return `${ms}ms`;\n}\n' };
  for (let i = 0; i < 12; i += 1) files[`src/report/report_${i}.mjs`] = `export const r${i} = ${i};\n`;
  const dir = makeRepo(files);
  try {
    const res = runForge(dir, [
      'quality', 'context', '--files', 'src/report/summary_report.mjs',
      '--text', 'Show elapsed time with `formatDuration` in the summary', '--json',
    ]);
    assert.equal(res.status, 0, res.stderr);
    const ctx = JSON.parse(res.stdout);
    assert.equal(ctx.reuse.length, 8);
    const fn = ctx.reuse.find((c) => c.name === 'formatDuration');
    assert.ok(fn, JSON.stringify(ctx.reuse));
    assert.equal(fn.file, 'src/util/time.mjs');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('quality context without --files fails with usage', () => {
  const dir = makeRepo({ 'src/a.mjs': 'export const a = 1;\n' });
  try {
    const res = runForge(dir, ['quality', 'context']);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /--files/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('review round 1: only tracked files are reuse candidates; rules state the gate exact growth and justification rules', () => {
  const dir = makeRepo({ 'src/keep.mjs': 'export const keep = 1;\n' });
  try {
    writeRel(dir, 'src/scratch/store.mjs', 'export const scratch = 1;\n'); // untracked
    const res = runForge(dir, ['quality', 'context', '--files', 'src/app/recent_store.mjs', '--json']);
    assert.equal(res.status, 0, res.stderr);
    const ctx = JSON.parse(res.stdout);
    assert.deepEqual(ctx.reuse, [], 'an untracked file is not an existing tracked file');
    const rules = ctx.rules.join('\n');
    assert.match(rules, /by 1\+ branch or 10\+ SLOC/);
    assert.match(rules, /@ts-expect-error/);
    assert.match(rules, /`why:`, `reason:` or `SAFETY:` comment .* ` -- <reason>` on an eslint-disable/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('review round 2: a tracked non-ASCII path is offered as a reuse candidate', () => {
  const dir = makeRepo({ 'src/util/café_store.mjs': 'export const s = 1;\n' });
  try {
    const res = runForge(dir, ['quality', 'context', '--files', 'src/app/recent_store.mjs', '--json']);
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(JSON.parse(res.stdout).reuse.map((c) => c.file), ['src/util/café_store.mjs']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
