import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { GATE_IDS, readGateFires, summarizeGateFires } from './gate-fires.mjs';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'forge.mjs');

function tmp(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

function runForge(cwd, args, fleetDir) {
  const env = { ...process.env, FORGEKIT_FLEET_DIR: fleetDir, FORGEKIT_ALLOW_EXEC: '1' };
  delete env.CLAUDE_CODE_SESSION_ID;
  return spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8', env });
}

function makeBehaviorProject({ config = { git: { checkpoint: 'per-group' } }, noTddOnly = false } = {}) {
  const cwd = tmp('forge-qclose-');
  const fleetHome = tmp('forge-qclose-fleet-');
  const fleetDir = path.join(fleetHome, 'sessions');
  const firesLog = path.join(fleetHome, 'gate-fires.jsonl');

  git(cwd, 'init', '-q', '-b', 'main');
  git(cwd, 'config', 'user.email', 'test@example.com');
  git(cwd, 'config', 'user.name', 'Test');
  fs.writeFileSync(path.join(cwd, 'README.md'), '# base\n', 'utf8');
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', 'base');
  const baseCommit = git(cwd, 'rev-parse', 'HEAD');
  git(cwd, 'checkout', '-q', '-b', 'feat/q');

  const sessionId = 's-qclose';
  const sessionDir = path.join(cwd, '.forge', 'sessions', sessionId);
  fs.mkdirSync(path.join(sessionDir, 'tasks', '1.1'), { recursive: true });
  const now = new Date().toISOString();
  fs.writeFileSync(
    path.join(sessionDir, 'session.json'),
    JSON.stringify({
      id: sessionId,
      slug: 'qclose',
      createdAt: now,
      updatedAt: now,
      phase: 'implement',
      planType: 'specs',
      openspecChange: 'qclose',
      tasksTotal: 1,
      tasksComplete: 1,
      baseCommit,
      branch: 'feat/q',
      features: { tddEvidence: true },
    }),
    'utf8',
  );
  fs.writeFileSync(path.join(cwd, '.forge', 'active.json'), JSON.stringify({ sessionId }), 'utf8');
  fs.writeFileSync(path.join(cwd, '.forge', 'config.json'), JSON.stringify(config), 'utf8');
  fs.writeFileSync(path.join(sessionDir, 'spine.json'), JSON.stringify({ rows: [], notApplicable: 'fixture' }), 'utf8');

  if (noTddOnly) {
    fs.writeFileSync(
      path.join(sessionDir, 'tasks', '1.1', 'test-evidence.md'),
      '<!-- forge:no-tdd-declared -->\n- **No-TDD reason:** docs only\n',
      'utf8',
    );
    fs.writeFileSync(path.join(cwd, 'README.md'), '# updated docs\n', 'utf8');
  } else {
    fs.writeFileSync(
      path.join(sessionDir, 'tasks', '1.1', 'tdd-runs.jsonl'),
      [
        JSON.stringify({ expect: 'fail', ok: true, exit: 1, startedAt: '2026-12-08T00:00:01Z', cmd: 'node', args: ['--test'] }),
        JSON.stringify({ expect: 'pass', ok: true, exit: 0, startedAt: '2026-12-08T00:00:02Z', cmd: 'node', args: ['--test'] }),
      ].join('\n') + '\n',
      'utf8',
    );
    fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(cwd, 'src', 'work.mjs'),
      'function dead() { return 1; }\nexport function work(x) { return x + 1; }\n',
      'utf8',
    );
  }
  return { cwd, sessionDir, sessionId, fleetDir, firesLog, fleetHome };
}

test('GATE_IDS and summarizeGateFires include group-quality with zero fires by default', () => {
  assert.ok(GATE_IDS.includes('group-quality'));
  const summary = summarizeGateFires([]);
  const row = summary.find((r) => r.gate === 'group-quality');
  assert.ok(row);
  assert.equal(row.fires, 0);
});

test('forge group close refuses without quality.json before committing and logs group-quality fire', () => {
  const f = makeBehaviorProject();
  try {
    const beforeHead = git(f.cwd, 'rev-parse', 'HEAD');
    const r = runForge(f.cwd, ['group', 'close', '--group', 'group-01', '--tasks', '1.1', '--session', f.sessionId], f.fleetDir);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /step "quality" failed/);
    assert.equal(git(f.cwd, 'rev-parse', 'HEAD'), beforeHead, 'no commit made when quality step fails');
    const fires = readGateFires(f.firesLog);
    assert.ok(fires.some((x) => x.gate === 'group-quality' && x.sessionId === f.sessionId));
  } finally {
    fs.rmSync(f.cwd, { recursive: true, force: true });
    fs.rmSync(f.fleetHome, { recursive: true, force: true });
  }
});

test('forge group close refuses stale diffHash, refuses applied cleanup without newer green group stamp, and allows after re-prove', () => {
  const f = makeBehaviorProject();
  try {
    assert.equal(runForge(f.cwd, ['quality', 'assess', '--group', 'group-01', '--session', f.sessionId], f.fleetDir).status, 0);

    // Unaddressed `act` report refuses
    const unaddressed = runForge(f.cwd, ['group', 'close', '--group', 'group-01', '--tasks', '1.1', '--session', f.sessionId], f.fleetDir);
    assert.equal(unaddressed.status, 1);
    assert.match(unaddressed.stderr, /step "quality" failed/);

    // Edit file without re-assessing → stale diffHash refuses
    fs.writeFileSync(path.join(f.cwd, 'src', 'work.mjs'), 'export function work(x) { return x + 1; }\n', 'utf8');
    const stale = runForge(f.cwd, ['group', 'close', '--group', 'group-01', '--tasks', '1.1', '--session', f.sessionId], f.fleetDir);
    assert.equal(stale.status, 1);
    assert.match(stale.stderr, /stale/i);

    // Re-assess records disposition=applied at now → refuses until a newer green group stamp exists
    assert.equal(runForge(f.cwd, ['quality', 'assess', '--group', 'group-01', '--session', f.sessionId], f.fleetDir).status, 0);
    const noStamp = runForge(f.cwd, ['group', 'close', '--group', 'group-01', '--tasks', '1.1', '--session', f.sessionId], f.fleetDir);
    assert.equal(noStamp.status, 1);
    assert.match(noStamp.stderr, /group-tier/i);

    // Stamp green group-tier evidence, then group close succeeds
    const ev = runForge(
      f.cwd,
      ['evidence', '--tier3', '--scope', 'group', '--session', f.sessionId, '--', process.execPath, '-e', 'process.exit(0)'],
      f.fleetDir,
    );
    assert.equal(ev.status, 0, ev.stderr);
    const ok = runForge(f.cwd, ['group', 'close', '--group', 'group-01', '--tasks', '1.1', '--session', f.sessionId], f.fleetDir);
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /quality:/);
  } finally {
    fs.rmSync(f.cwd, { recursive: true, force: true });
    fs.rmSync(f.fleetHome, { recursive: true, force: true });
  }
});

test('forge group close honors --quality-waived, docs-only groups, and quality.enabled=false kill switch', () => {
  // 1. Waiver
  const f1 = makeBehaviorProject();
  try {
    const waived = runForge(
      f1.cwd,
      ['group', 'close', '--group', 'group-01', '--tasks', '1.1', '--session', f1.sessionId, '--quality-waived', 'hotfix deadline'],
      f1.fleetDir,
    );
    assert.equal(waived.status, 0, waived.stderr);
    const q = JSON.parse(fs.readFileSync(path.join(f1.sessionDir, 'tasks', 'group-01', 'quality.json'), 'utf8'));
    assert.equal(q.disposition.status, 'waived');
    assert.equal(q.disposition.reason, 'hotfix deadline');
  } finally {
    fs.rmSync(f1.cwd, { recursive: true, force: true });
    fs.rmSync(f1.fleetHome, { recursive: true, force: true });
  }

  // 2. Docs-only skip
  const f2 = makeBehaviorProject({ noTddOnly: true });
  try {
    const docsOk = runForge(f2.cwd, ['group', 'close', '--group', 'group-01', '--tasks', '1.1', '--session', f2.sessionId], f2.fleetDir);
    assert.equal(docsOk.status, 0, docsOk.stderr);
  } finally {
    fs.rmSync(f2.cwd, { recursive: true, force: true });
    fs.rmSync(f2.fleetHome, { recursive: true, force: true });
  }

  // 3. Hard kill switch quality.enabled=false
  const f3 = makeBehaviorProject({ config: { git: { checkpoint: 'per-group' }, quality: { enabled: false } } });
  try {
    const offOk = runForge(f3.cwd, ['group', 'close', '--group', 'group-01', '--tasks', '1.1', '--session', f3.sessionId], f3.fleetDir);
    assert.equal(offOk.status, 0, offOk.stderr);
    assert.match(offOk.stdout, /quality:\s+disabled/);
  } finally {
    fs.rmSync(f3.cwd, { recursive: true, force: true });
    fs.rmSync(f3.fleetHome, { recursive: true, force: true });
  }
});

test('forge group close refuses unaddressed act report with disposition=null even when cleanup is report-only or checkpoints are off', () => {
  const f = makeBehaviorProject({
    config: { git: { checkpoint: 'off' }, quality: { cleanup: 'report-only' } },
  });
  try {
    // Plant an unaddressed act report with disposition: null (bypassing auto-record)
    assert.equal(runForge(f.cwd, ['quality', 'assess', '--group', 'group-01', '--session', f.sessionId], f.fleetDir).status, 0);
    const qPath = path.join(f.sessionDir, 'tasks', 'group-01', 'quality.json');
    const qDoc = JSON.parse(fs.readFileSync(qPath, 'utf8'));
    // First confirm assess automatically recorded report-only when cleanup=report-only
    assert.equal(qDoc.disposition?.status, 'report-only');

    // Now clear disposition to null — group close MUST still refuse and log group-quality fire
    qDoc.disposition = null;
    fs.writeFileSync(qPath, JSON.stringify(qDoc, null, 2), 'utf8');
    const refused = runForge(f.cwd, ['group', 'close', '--group', 'group-01', '--tasks', '1.1', '--session', f.sessionId], f.fleetDir);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /step "quality" failed/);

    // Explicit --disposition report-only restores a recorded disposition and allows close
    const stamped = runForge(
      f.cwd,
      ['quality', 'assess', '--group', 'group-01', '--disposition', 'report-only', '--reason', 'brisk pace', '--session', f.sessionId],
      f.fleetDir,
    );
    assert.equal(stamped.status, 0, stamped.stderr);
    const ok = runForge(f.cwd, ['group', 'close', '--group', 'group-01', '--tasks', '1.1', '--session', f.sessionId], f.fleetDir);
    assert.equal(ok.status, 0, ok.stderr);
  } finally {
    fs.rmSync(f.cwd, { recursive: true, force: true });
    fs.rmSync(f.fleetHome, { recursive: true, force: true });
  }
});

test('high-risk group auto-records report-only disposition during assess and closes cleanly', () => {
  const f = makeBehaviorProject({ config: { git: { checkpoint: 'per-group' } } });
  try {
    const sessPath = path.join(f.sessionDir, 'session.json');
    const sess = JSON.parse(fs.readFileSync(sessPath, 'utf8'));
    sess.paceSignal = 'stripe payment checkout billing handler';
    fs.writeFileSync(sessPath, JSON.stringify(sess), 'utf8');

    const a = runForge(f.cwd, ['quality', 'assess', '--group', 'group-01', '--tasks', '1.1', '--session', f.sessionId], f.fleetDir);
    assert.equal(a.status, 0, a.stderr);
    const qDoc = JSON.parse(fs.readFileSync(path.join(f.sessionDir, 'tasks', 'group-01', 'quality.json'), 'utf8'));
    assert.equal(qDoc.verdict, 'act');
    assert.equal(qDoc.disposition?.status, 'report-only');
    assert.match(qDoc.disposition?.reason ?? '', /high-risk/i);

    const ok = runForge(f.cwd, ['group', 'close', '--group', 'group-01', '--tasks', '1.1', '--session', f.sessionId], f.fleetDir);
    assert.equal(ok.status, 0, ok.stderr);
  } finally {
    fs.rmSync(f.cwd, { recursive: true, force: true });
    fs.rmSync(f.fleetHome, { recursive: true, force: true });
  }
});

test('forge group close adopts HEAD when a group was already committed by hand so the next group does not double-count', () => {
  const f = makeBehaviorProject({ config: { git: { checkpoint: 'per-group' } } });
  try {
    // Clean group-01 (import work.mjs from index.mjs so it is not an orphan dead_new_file) and commit by hand
    fs.writeFileSync(path.join(f.cwd, 'src', 'work.mjs'), 'export function work(x) { return x + 1; }\n', 'utf8');
    fs.writeFileSync(path.join(f.cwd, 'src', 'index.mjs'), 'import { work } from "./work.mjs";\nexport const run = () => work(1);\n', 'utf8');
    git(f.cwd, 'add', '-A');
    git(f.cwd, 'commit', '-q', '-m', 'manual group 1 commit');
    const g1Head = git(f.cwd, 'rev-parse', 'HEAD');

    assert.equal(runForge(f.cwd, ['quality', 'assess', '--group', 'group-01', '--session', f.sessionId], f.fleetDir).status, 0);
    const close1 = runForge(f.cwd, ['group', 'close', '--group', 'group-01', '--tasks', '1.1', '--session', f.sessionId], f.fleetDir);
    assert.equal(close1.status, 0, close1.stderr);
    assert.match(close1.stdout, /adopted HEAD /);

    const sessAfter1 = JSON.parse(fs.readFileSync(path.join(f.sessionDir, 'session.json'), 'utf8'));
    assert.equal(sessAfter1.checkpoints.length, 1);
    assert.equal(sessAfter1.checkpoints[0].sha, g1Head);
    assert.equal(sessAfter1.checkpoints[0].adopted, true);

    // Group 2 adds a new file; assessing group-02 must measure ONLY group 2, not group 1
    fs.writeFileSync(path.join(f.cwd, 'src', 'second.mjs'), 'export function second() { return 2; }\n', 'utf8');
    const assess2 = runForge(f.cwd, ['quality', 'assess', '--group', 'group-02', '--session', f.sessionId, '--json'], f.fleetDir);
    assert.equal(assess2.status, 0, assess2.stderr);
    const q2 = JSON.parse(assess2.stdout);
    assert.equal(q2.baseCommit, g1Head);
    assert.deepEqual(q2.size.files.newFiles, ['src/second.mjs']);
  } finally {
    fs.rmSync(f.cwd, { recursive: true, force: true });
    fs.rmSync(f.fleetHome, { recursive: true, force: true });
  }
});
