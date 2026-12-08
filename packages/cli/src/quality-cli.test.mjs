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

test('forge quality --worktree works without an active session and prints both act and note items', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-quality-nosess-'));
  try {
    git(dir, ['init']);
    git(dir, ['config', 'user.email', 'test@example.com']);
    git(dir, ['config', 'user.name', 'Test']);
    writeRel(dir, 'src/a.mjs', 'export const a = 1;\n');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-m', 'init']);

    writeRel(dir, 'src/b.mjs', 'export function b(x) {\n  console.log(x);\n  return x;\n}\n');
    const r = runForge(dir, ['quality', '--worktree']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /\[act\]/);
    assert.match(r.stdout, /\[note\]/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('forge quality assess --session <id> succeeds and idempotent group re-assess preserves after/delta', () => {
  const { dir, sessionId, sessionDir } = makeTempForgeRepo();
  try {
    writeRel(dir, 'src/x.mjs', 'function dead() { return 1; }\nexport function x(v) { return v + 1; }\n');
    assert.equal(runForge(dir, ['quality', 'assess', '--group', 'group-01', '--session', sessionId]).status, 0);

    writeRel(dir, 'src/x.mjs', 'export function x(v) { return v + 1; }\n');
    assert.equal(runForge(dir, ['quality', 'assess', '--group', 'group-01', '--session', sessionId]).status, 0);

    // Third idempotent run with no edits must preserve `after` and `delta`
    assert.equal(runForge(dir, ['quality', 'assess', '--group', 'group-01', '--session', sessionId]).status, 0);
    const saved = JSON.parse(fs.readFileSync(path.join(sessionDir, 'tasks', 'group-01', 'quality.json'), 'utf8'));
    assert.ok(saved.after, 'after snapshot preserved on idempotent re-run');
    assert.equal(saved.delta.prodSlocSaved, 1);
    assert.equal(typeof saved.delta.duplicatedLinesSaved, 'number');

    // `forge quality assess --session <id>` works with single --session flag
    const s = runForge(dir, ['quality', 'assess', '--session', sessionId, '--json']);
    assert.equal(s.status, 0, s.stderr);
    const parsed = JSON.parse(s.stdout);
    assert.equal(parsed.available, true);
    assert.equal(parsed.cleanupSlocSaved, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('groupIsHighRisk: report-only only for the group holding a high-risk task line', async () => {
  const { groupIsHighRisk } = await import('./quality-cli.mjs');
  const facts = {
    highRisk: true, // change-wide: some risk word somewhere in the plan
    taskGroups: [
      { number: 1, highRiskTasks: 0 },
      { number: 2, highRiskTasks: 1 },
    ],
  };
  const session = { slug: 'go-to-search' };
  assert.equal(groupIsHighRisk(facts, session, '01-durable-store'), false);
  assert.equal(groupIsHighRisk(facts, session, 'group-02-login'), true);
  // Unmatched group name → fail closed to the change-wide read.
  assert.equal(groupIsHighRisk(facts, session, 'cleanup'), true);
  // A risky slug names the whole change.
  assert.equal(groupIsHighRisk(facts, { slug: 'oauth-login' }, '01-durable-store'), true);
});
