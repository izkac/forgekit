#!/usr/bin/env node
/**
 * Product-loop E2E acceptance test for `specs/changes/group-quality-gate/e2e.json`.
 *
 * Drives the SHIPPED `packages/cli/bin/forge.mjs` binary against throwaway git
 * repositories (with `FORGEKIT_FLEET_DIR` pointed at a temp home so real user
 * state is never touched):
 *
 *   1. `forge quality --worktree` detects `act` + `note` items (with and without session)
 *   2. `forge group close` refuses before committing when `quality.json` is missing
 *      and logs a `group-quality` gate fire (`forge fires --json`)
 *   3. `forge quality assess --group` writes `quality.json` + `quality.md`
 *   4. `forge group close` refuses unaddressed `act`, then refuses stale `diffHash`
 *      after cleanup edits without re-assessment
 *   5. Re-running `forge quality assess --group` records `before -> after` delta
 *   6. `forge group close` refuses applied cleanup until a newer green `--scope group`
 *      evidence stamp exists; after stamping, `forge group close` succeeds & commits
 *   7. Group 2 exercises `--quality-waived "<reason>"` and persists the waiver
 *   8. Hard project kill switch (`quality.enabled: false`) overrides local prefs
 *   9. `forge quality summary` + `forge score --write` roll up totals, cleanup savings,
 *      and waivers into `scorecard.md`, `scorecard.json`, and `.forge/sessions.jsonl`
 *      without adding points or caps
 *
 * Prints `PASS: group-quality-gate` on success.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const FORGE_BIN = path.join(REPO, 'packages', 'cli', 'bin', 'forge.mjs');

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-e2e-quality-')));
const fleet = path.join(root, 'home', 'sessions');

const baseEnv = { ...process.env, FORGEKIT_FLEET_DIR: fleet, FORGEKIT_ALLOW_EXEC: '1' };
for (const key of ['CLAUDE_CODE_SESSION_ID', 'CLAUDE_CONFIG_DIR', 'CURSOR_CONVERSATION_ID', 'CURSOR_TRACE_ID']) {
  delete baseEnv[key];
}

function forge(cwd, args, { ok = true } = {}) {
  const r = spawnSync(process.execPath, [FORGE_BIN, ...args], { cwd, encoding: 'utf8', env: baseEnv });
  if (ok && r.status !== 0) {
    throw new Error(`forge ${args.join(' ')} exited ${r.status}\nSTDOUT:\n${r.stdout}\nSTDERR:\n${r.stderr}`);
  }
  return r;
}

function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: baseEnv });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

function writeRel(dir, rel, text) {
  const full = path.join(dir, ...rel.split('/'));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text, 'utf8');
}

function initProject(name, config) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.email', 'e2e@example.com']);
  git(dir, ['config', 'user.name', 'E2E']);
  writeRel(dir, 'package.json', JSON.stringify({ name, version: '1.0.0' }, null, 2));
  writeRel(
    dir,
    'src/existing.mjs',
    [
      'export function calcTotals(items) {',
      '  const active = items.filter((i) => i.enabled && i.price > 0);',
      '  const subtotal = active.reduce((s, i) => s + i.price * i.qty, 0);',
      '  const tax = Math.round(subtotal * 0.2);',
      '  const shipping = subtotal >= 100 ? 0 : 10;',
      '  const grand = subtotal + tax + shipping;',
      '  return { count: active.length, subtotal, tax, shipping, grand };',
      '}',
    ].join('\n') + '\n',
  );
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-qm', 'initial']);
  git(dir, ['checkout', '-q', '-b', 'feat/e2e']);
  const baseCommit = git(dir, ['rev-parse', 'HEAD']);

  const sessionId = `20261208T100000Z-${name}-abcdef`;
  const sessionDir = path.join(dir, '.forge', 'sessions', sessionId);
  fs.mkdirSync(path.join(sessionDir, 'tasks', '1.1'), { recursive: true });
  const now = new Date().toISOString();
  writeRel(
    dir,
    `.forge/sessions/${sessionId}/session.json`,
    JSON.stringify({
      id: sessionId,
      slug: name,
      createdAt: now,
      updatedAt: now,
      phase: 'implement',
      planType: 'specs',
      openspecChange: name,
      tasksTotal: 2,
      tasksComplete: 2,
      pace: 'standard',
      resolvedPace: 'standard',
      baseCommit,
      branch: 'feat/e2e',
      features: { tddEvidence: true },
    }),
  );
  writeRel(dir, '.forge/active.json', JSON.stringify({ sessionId }));
  writeRel(dir, '.forge/config.json', JSON.stringify(config));
  writeRel(dir, `.forge/sessions/${sessionId}/spine.json`, JSON.stringify({ rows: [], notApplicable: 'e2e fixture' }));
  writeRel(
    dir,
    `.forge/sessions/${sessionId}/tasks/1.1/tdd-runs.jsonl`,
    [
      JSON.stringify({ expect: 'fail', ok: true, exit: 1, startedAt: '2026-12-08T00:00:01Z', cmd: 'node', args: ['--test'] }),
      JSON.stringify({ expect: 'pass', ok: true, exit: 0, startedAt: '2026-12-08T00:00:02Z', cmd: 'node', args: ['--test'] }),
    ].join('\n') + '\n',
  );
  return { dir, sessionId, sessionDir, baseCommit };
}

try {
  // 1. Main project loop (checkpoints enabled)
  const p = initProject('main-loop', { git: { checkpoint: 'per-group' } });
  writeRel(
    p.dir,
    'src/feature.mjs',
    [
      'function deadHelper(v) { return v + 1; }',
      'export function runFeature(x) {',
      '  console.log("debug", x);',
      '  return x * 2;',
      '}',
    ].join('\n') + '\n',
  );
  writeRel(
    p.dir,
    'src/feature.test.mjs',
    'import assert from "node:assert/strict";\nimport { runFeature } from "./feature.mjs";\nassert.equal(runFeature(3), 6);\n',
  );

  // 1a. Implementer --worktree self-check sees act + note items
  const wt = forge(p.dir, ['quality', '--worktree', '--session', p.sessionId]);
  assert.match(wt.stdout, /\[act\]/);
  assert.match(wt.stdout, /\[note\]/);

  // 2. Group close refuses without quality.json before making a commit and logs group-quality fire
  const headBefore = git(p.dir, ['rev-parse', 'HEAD']);
  const missingRes = forge(p.dir, ['group', 'close', '--group', 'group-01', '--tasks', '1.1', '--session', p.sessionId], {
    ok: false,
  });
  assert.equal(missingRes.status, 1);
  assert.match(missingRes.stderr, /step "quality" failed/);
  assert.equal(git(p.dir, ['rev-parse', 'HEAD']), headBefore, 'must not commit on quality failure');

  const firesOut = JSON.parse(forge(p.dir, ['fires', '--json']).stdout);
  const gqFire = (firesOut.gates ?? firesOut).find((g) => g.gate === 'group-quality');
  assert.ok(gqFire && gqFire.fires >= 1, 'expected group-quality gate fire');

  // 3. Assess group-01 -> verdict act
  const assess1 = forge(p.dir, ['quality', 'assess', '--group', 'group-01', '--tasks', '1.1', '--session', p.sessionId]);
  assert.match(assess1.stdout, /quality: act/);

  // 4. Unaddressed act refuses; cleaning without re-assess refuses as stale
  const unaddressed = forge(p.dir, ['group', 'close', '--group', 'group-01', '--tasks', '1.1', '--session', p.sessionId], {
    ok: false,
  });
  assert.equal(unaddressed.status, 1);

  writeRel(p.dir, 'src/feature.mjs', 'export function runFeature(x) {\n  return x * 2;\n}\n');
  const stale = forge(p.dir, ['group', 'close', '--group', 'group-01', '--tasks', '1.1', '--session', p.sessionId], {
    ok: false,
  });
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /stale/i);

  // 5. Re-assess records before -> after cleanup delta
  const assess2 = forge(p.dir, ['quality', 'assess', '--group', 'group-01', '--tasks', '1.1', '--session', p.sessionId, '--json']);
  const q1 = JSON.parse(assess2.stdout);
  assert.equal(q1.delta.prodSlocSaved, 2);
  assert.equal(q1.disposition.status, 'applied');

  // 6. Applied cleanup refuses until newer green group-tier test stamp exists
  const needsStamp = forge(p.dir, ['group', 'close', '--group', 'group-01', '--tasks', '1.1', '--session', p.sessionId], {
    ok: false,
  });
  assert.equal(needsStamp.status, 1);
  assert.match(needsStamp.stderr, /group-tier/i);

  forge(p.dir, [
    'evidence',
    '--tier3',
    '--scope',
    'group',
    '--session',
    p.sessionId,
    '--',
    process.execPath,
    'src/feature.test.mjs',
  ]);
  const closed1 = forge(p.dir, ['group', 'close', '--group', 'group-01', '--tasks', '1.1', '--session', p.sessionId]);
  assert.match(closed1.stdout, /quality:/);
  assert.match(closed1.stdout, /checkpoint:\s+committed/);

  // 7. Group 2 exercises --quality-waived
  writeRel(
    p.dir,
    `.forge/sessions/${p.sessionId}/tasks/2.1/tdd-runs.jsonl`,
    [
      JSON.stringify({ expect: 'fail', ok: true, exit: 1, startedAt: '2026-12-08T00:01:01Z', cmd: 'node', args: ['--test'] }),
      JSON.stringify({ expect: 'pass', ok: true, exit: 0, startedAt: '2026-12-08T00:01:02Z', cmd: 'node', args: ['--test'] }),
    ].join('\n') + '\n',
  );
  writeRel(p.dir, 'src/hotfix.mjs', 'export function hotfix() { console.log("trace"); return 1; }\n');
  const waived = forge(p.dir, [
    'group',
    'close',
    '--group',
    'group-02',
    '--tasks',
    '2.1',
    '--session',
    p.sessionId,
    '--quality-waived',
    'urgent hotfix; reviewer notified',
  ]);
  assert.match(waived.stdout, /waived: urgent hotfix/);

  // 8. Session rollup + scorecard + durable sessions.jsonl digest
  const summary = JSON.parse(forge(p.dir, ['quality', 'summary', '--session', p.sessionId, '--json']).stdout);
  assert.equal(summary.available, true);
  assert.equal(summary.groupsAssessed, 2);
  assert.equal(summary.cleanupSlocSaved, 2);
  assert.equal(summary.waived, true);

  forge(p.dir, ['score', '--write', '--session', p.sessionId]);
  const cardMd = fs.readFileSync(path.join(p.sessionDir, 'scorecard.md'), 'utf8');
  assert.match(cardMd, /## Quality \(informational/);
  assert.match(cardMd, /cleanup saved 2 SLOC/);
  const sessionsLines = fs
    .readFileSync(path.join(p.dir, '.forge', 'sessions.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  assert.equal(sessionsLines.length, 1);
  assert.equal(sessionsLines[0].quality.cleanupSlocSaved, 2);
  assert.equal(sessionsLines[0].quality.waived, true);

  // 9. Hard project kill switch (quality.enabled: false) overrides local prefs
  const off = initProject('kill-switch', { git: { checkpoint: 'per-group' }, quality: { enabled: false } });
  forge(off.dir, ['prefs', '--', '--set', 'quality.cleanup=auto']);
  writeRel(off.dir, 'src/bypass.mjs', 'export function bypass() { console.log(1); return 1; }\n');
  const offClose = forge(off.dir, ['group', 'close', '--group', 'group-01', '--tasks', '1.1', '--session', off.sessionId]);
  assert.match(offClose.stdout, /quality:\s+disabled/);

  process.stdout.write('PASS: group-quality-gate\n');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
