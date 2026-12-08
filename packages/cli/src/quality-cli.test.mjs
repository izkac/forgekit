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

function makeTempForgeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-quality-cli-'));
  git(dir, ['init']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test User']);
  writeRel(dir, 'package.json', JSON.stringify({ name: 'demo', version: '1.0.0' }, null, 2));
  writeRel(dir, 'src/base.mjs', 'export function greet(n) { return `hi ${n}`; }\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', 'init']);
  const baseCommit = git(dir, ['rev-parse', 'HEAD']);

  const sessionId = '20261208T000000Z-demo-111111';
  const sessionDir = path.join(dir, '.forge', 'sessions', sessionId);
  fs.mkdirSync(path.join(sessionDir, 'tasks'), { recursive: true });
  fs.writeFileSync(
    path.join(sessionDir, 'session.json'),
    JSON.stringify({ id: sessionId, slug: 'demo', phase: 'implement', baseCommit }, null, 2),
    'utf8',
  );
  fs.writeFileSync(
    path.join(dir, '.forge', 'active.json'),
    JSON.stringify({ sessionId, sessionPath: `.forge/sessions/${sessionId}` }, null, 2),
    'utf8',
  );
  return { dir, baseCommit, sessionId, sessionDir };
}

test('forge quality --range works without a Forge session', () => {
  const { dir, baseCommit } = makeTempForgeRepo();
  try {
    writeRel(dir, 'src/add.mjs', 'export function sum(a, b) {\n  return a + b;\n}\n');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-m', 'add sum']);
    const head = git(dir, ['rev-parse', 'HEAD']);

    const r = runForge(dir, ['quality', '--range', `${baseCommit}..${head}`, '--json']);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.available, true);
    assert.equal(out.size.prod.addedSloc, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('forge quality --worktree inspects uncommitted changes and exits 0', () => {
  const { dir, sessionId } = makeTempForgeRepo();
  try {
    writeRel(
      dir,
      'src/work.mjs',
      'export function run(x) {\n  console.log(x);\n  return x;\n}\n',
    );
    const r = runForge(dir, ['quality', '--worktree', '--session', sessionId, '--json']);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.verdict, 'act');
    assert.ok(out.items.some((i) => i.kind === 'debug_output'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('forge quality assess --group writes artifacts and records before->after delta on re-assess', () => {
  const { dir, sessionId, sessionDir } = makeTempForgeRepo();
  try {
    writeRel(
      dir,
      'src/cleanme.mjs',
      [
        'function deadHelper() { return 1; }',
        'export function work(x) {',
        '  console.log(x);',
        '  return x + 1;',
        '}',
      ].join('\n') + '\n',
    );
    writeRel(
      dir,
      'src/cleanme.test.mjs',
      'import assert from "node:assert/strict";\nimport { work } from "./cleanme.mjs";\nassert.equal(work(1), 2);\n',
    );

    const first = runForge(dir, ['quality', 'assess', '--group', 'group-01', '--session', sessionId]);
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /quality: act/);

    const jsonPath = path.join(sessionDir, 'tasks', 'group-01', 'quality.json');
    const mdPath = path.join(sessionDir, 'tasks', 'group-01', 'quality.md');
    assert.equal(fs.existsSync(jsonPath), true);
    assert.equal(fs.existsSync(mdPath), true);
    const initial = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    assert.equal(initial.verdict, 'act');
    assert.equal(initial.size.prod.addedSloc, 5);

    // Clean the file and re-assess
    writeRel(dir, 'src/cleanme.mjs', 'export function work(x) {\n  return x + 1;\n}\n');
    const second = runForge(dir, ['quality', 'assess', '--group', 'group-01', '--session', sessionId, '--json']);
    assert.equal(second.status, 0, second.stderr);
    const updated = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    assert.equal(updated.size.prod.addedSloc, 5); // original preserved
    assert.equal(updated.after.size.prod.addedSloc, 3);
    assert.equal(updated.delta.prodSlocSaved, 2);
    assert.notEqual(updated.diffHash, initial.diffHash);

    // Session summary rolls up total change + cleanup savings
    const sum = runForge(dir, ['quality', 'summary', '--session', sessionId, '--json']);
    assert.equal(sum.status, 0, sum.stderr);
    const summary = JSON.parse(sum.stdout);
    assert.equal(summary.available, true);
    assert.equal(summary.cleanupSlocSaved, 2);
    assert.equal(summary.groupsAssessed, 1);
    assert.equal(fs.existsSync(path.join(sessionDir, 'quality-summary.md')), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
