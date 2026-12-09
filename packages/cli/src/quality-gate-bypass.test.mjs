/**
 * The group quality gate cannot be skipped silently: `forge group close`
 * still runs (and records) the gate on a default branch where the checkpoint
 * refuses to commit, and `forge integrity-check` refuses a session whose
 * groups carry unaddressed act items or were reviewed without a group close.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'forge.mjs');

function tmp(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), prefix)));
}

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

function forge(cwd, args) {
  const env = { ...process.env, FORGEKIT_FLEET_DIR: path.join(tmp('forge-bypass-fleet-'), 's') };
  delete env.CLAUDE_CODE_SESSION_ID;
  return spawnSync(process.execPath, [BIN, ...args], { cwd, env, encoding: 'utf8' });
}

/** A project on `main` with checkpoints on and uncommitted work. */
function makeProject(extraSession = {}) {
  const cwd = tmp('forge-bypass-');
  git(cwd, 'init', '-q', '-b', 'main');
  git(cwd, 'config', 'user.email', 'test@example.com');
  git(cwd, 'config', 'user.name', 'Test');
  fs.writeFileSync(path.join(cwd, 'README.md'), '# base\n', 'utf8');
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', 'base');
  const sessionDir = path.join(cwd, '.forge', 'sessions', 's1');
  fs.mkdirSync(path.join(sessionDir, 'tasks'), { recursive: true });
  const now = new Date().toISOString();
  fs.writeFileSync(
    path.join(sessionDir, 'session.json'),
    `${JSON.stringify({
      id: 's1',
      slug: 'bypass',
      createdAt: now,
      updatedAt: now,
      phase: 'implement',
      planType: 'specs',
      openspecChange: 'bypass',
      tasksTotal: 2,
      tasksComplete: 2,
      baseCommit: git(cwd, 'rev-parse', 'HEAD'),
      branch: 'main',
      ...extraSession,
    })}\n`,
    'utf8',
  );
  fs.writeFileSync(path.join(cwd, '.forge', 'active.json'), `${JSON.stringify({ sessionId: 's1' })}\n`, 'utf8');
  fs.writeFileSync(path.join(cwd, '.forge', 'config.json'), `${JSON.stringify({ git: { checkpoint: 'per-group' } })}\n`, 'utf8');
  fs.writeFileSync(path.join(sessionDir, 'spine.json'), JSON.stringify({ version: 1, rows: [], notApplicable: 'fixture' }), 'utf8');
  fs.appendFileSync(path.join(cwd, 'README.md'), 'edited\n');
  return { cwd, sessionDir };
}

function writeGroup(sessionDir, group, files) {
  const dir = path.join(sessionDir, 'tasks', group);
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), typeof content === 'string' ? content : JSON.stringify(content), 'utf8');
  }
}

const actReport = (disposition) => ({
  verdict: 'act',
  items: [{ id: 'Q-001', bucket: 'act', kind: 'complex_function', file: 'src/a.mjs', line: 1 }],
  disposition,
});

test('group close on the default branch skips the commit but still runs and records the quality gate', () => {
  const { cwd, sessionDir } = makeProject();
  try {
    const head = git(cwd, 'rev-parse', 'HEAD');
    const r = forge(cwd, ['group', 'close', '--group', 'group-01']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(git(cwd, 'rev-parse', 'HEAD'), head, 'nothing is committed on main');
    assert.match(r.stdout, /^checkpoint:\s+skipped \(default branch "main"/m);
    assert.match(r.stdout, /^reviewTarget:\s+git diff /m);
    const session = JSON.parse(fs.readFileSync(path.join(sessionDir, 'session.json'), 'utf8'));
    assert.ok(session.qualityGate?.['group-01']?.at, 'the gate is recorded for the group');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('integrity-check refuses act items with no disposition and a reviewed group that never went through group close', () => {
  const { cwd, sessionDir } = makeProject();
  try {
    writeGroup(sessionDir, 'group-01', { 'quality.json': actReport(null), 'group-review.md': 'Reviewer: x\nAPPROVED\n' });
    writeGroup(sessionDir, 'group-02', { 'group-review.md': 'Reviewer: x\nAPPROVED\n' });
    writeGroup(sessionDir, '1.1', { 'test-evidence.md': 'task dir, not a group\n' });
    const r = forge(cwd, ['integrity-check', '--session', 's1']);
    assert.equal(r.status, 1, r.stdout);
    const { problems } = JSON.parse(r.stdout);
    assert.ok(problems.some((p) => /group-01: 1 act quality item\(s\) with no disposition/.test(p)), problems.join('\n'));
    assert.ok(problems.some((p) => /group-02 was reviewed but never closed with forge group close/.test(p)), problems.join('\n'));
    assert.ok(!problems.some((p) => /1\.1/.test(p)), 'task dirs without a group review are not groups');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('integrity-check accepts a disposition, an after re-assessment without act, and a recorded group close', () => {
  const { cwd, sessionDir } = makeProject({ qualityGate: { 'group-03': { at: '2026-12-09T00:00:00Z', line: 'skipped (docs-only)' } } });
  try {
    writeGroup(sessionDir, 'group-01', { 'quality.json': actReport({ status: 'report-only', reason: 'analyzer artifact' }) });
    writeGroup(sessionDir, 'group-02', { 'quality.json': { ...actReport(null), after: { verdict: 'clean', items: [] } } });
    writeGroup(sessionDir, 'group-03', { 'group-review.md': 'Reviewer: x\nAPPROVED\n' });
    const r = forge(cwd, ['integrity-check', '--session', 's1']);
    const { problems } = JSON.parse(r.stdout);
    assert.deepEqual(problems.filter((p) => /group-0/.test(p)), []);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('integrity-check skips the group quality rules when quality is disabled', () => {
  const { cwd, sessionDir } = makeProject();
  try {
    fs.writeFileSync(path.join(cwd, '.forge', 'config.json'), JSON.stringify({ git: { checkpoint: 'per-group' }, quality: { enabled: false } }), 'utf8');
    writeGroup(sessionDir, 'group-01', { 'quality.json': actReport(null), 'group-review.md': 'Reviewer: x\nAPPROVED\n' });
    writeGroup(sessionDir, 'group-02', { 'group-review.md': 'Reviewer: x\nAPPROVED\n' });
    const r = forge(cwd, ['integrity-check', '--session', 's1']);
    const { problems } = JSON.parse(r.stdout);
    assert.deepEqual(problems.filter((p) => /group-0/.test(p)), []);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
