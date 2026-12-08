import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { formatScorecardMarkdown, scoreSession, writeSessionScorecard } from './score.mjs';
import { readLedger } from './ledger.mjs';
import { assessGroup } from './quality-report.mjs';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function makeScoredRepo({ withBaseCommit = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-qscore-'));
  git(dir, ['init']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test']);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'base.mjs'), 'export const base = 1;\n', 'utf8');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', 'base']);
  const baseCommit = git(dir, ['rev-parse', 'HEAD']);

  const sessionId = '20261208T010101Z-qscore-111111';
  const sessionDir = path.join(dir, '.forge', 'sessions', sessionId);
  fs.mkdirSync(path.join(sessionDir, 'tasks', '1.1'), { recursive: true });
  const now = new Date().toISOString();
  const session = {
    id: sessionId,
    slug: 'qscore',
    createdAt: now,
    updatedAt: now,
    phase: 'verify',
    planType: 'direct',
    openspecChange: null,
    tasksTotal: 1,
    tasksComplete: 1,
    pace: 'standard',
    resolvedPace: 'standard',
    baseCommit: withBaseCommit ? baseCommit : null,
    features: { tddEvidence: true },
  };
  fs.writeFileSync(path.join(sessionDir, 'session.json'), JSON.stringify(session, null, 2), 'utf8');
  fs.writeFileSync(
    path.join(dir, '.forge', 'active.json'),
    JSON.stringify({ sessionId, sessionPath: `.forge/sessions/${sessionId}` }, null, 2),
    'utf8',
  );
  fs.writeFileSync(
    path.join(sessionDir, 'spine.json'),
    JSON.stringify({ version: 1, rows: [], notApplicable: 'test fixture' }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(sessionDir, 'tasks', '1.1', 'tdd-runs.jsonl'),
    [
      JSON.stringify({ expect: 'fail', ok: true, exit: 1, startedAt: '2026-12-08T00:00:01Z', cmd: 'node', args: ['--test'] }),
      JSON.stringify({ expect: 'pass', ok: true, exit: 0, startedAt: '2026-12-08T00:00:02Z', cmd: 'node', args: ['--test'] }),
    ].join('\n') + '\n',
    'utf8',
  );
  return { dir, sessionDir, session, baseCommit };
}

test('scoreSession and writeSessionScorecard include informational quality rollup and digest without altering score', () => {
  const { dir, sessionDir, session } = makeScoredRepo({ withBaseCommit: true });
  try {
    fs.writeFileSync(
      path.join(dir, 'src', 'feat.mjs'),
      'function dead() { return 0; }\nexport function run(x) {\n  return x + 1;\n}\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'feat.test.mjs'),
      'import assert from "node:assert/strict";\nimport { run } from "./feat.mjs";\nassert.equal(run(1), 2);\n',
      'utf8',
    );

    // Assess group-01, then clean 1 line and re-assess so cleanupSlocSaved = 1
    assessGroup({ cwd: dir, sessionDir, session, group: 'group-01' });
    fs.writeFileSync(
      path.join(dir, 'src', 'feat.mjs'),
      'export function run(x) {\n  return x + 1;\n}\n',
      'utf8',
    );
    assessGroup({ cwd: dir, sessionDir, session, group: 'group-01' });

    const { card } = writeSessionScorecard({ cwd: dir, sessionDir, session });
    assert.equal(card.quality.available, true);
    assert.equal(card.quality.size.prod.addedSloc, 3);
    assert.equal(card.quality.size.tests.addedSloc, 3);
    assert.equal(card.quality.cleanupSlocSaved, 1);
    assert.equal(card.quality.groupsAssessed, 1);
    // Informational only — never adds a check or cap
    assert.equal(card.checks.some((c) => c.id === 'quality'), false);
    assert.equal(card.caps.some((c) => c.id === 'quality'), false);

    const md = formatScorecardMarkdown(card);
    assert.match(md, /## Quality/);
    assert.match(md, /prod \+3/);
    assert.match(md, /cleanup saved 1 SLOC/i);

    const digests = readLedger(path.join(dir, '.forge', 'sessions.jsonl'));
    assert.equal(digests.length, 1);
    assert.deepEqual(digests[0].quality, {
      netSloc: 6,
      addedProdSloc: 3,
      addedTestSloc: 3,
      deletedSloc: 0,
      maxCyclomatic: 1,
      duplicatedLines: 0,
      cleanupSlocSaved: 1,
      groupsAssessed: 1,
      waived: false,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('scoreSession degrades quality cleanly when baseCommit is null', () => {
  const { dir, sessionDir, session } = makeScoredRepo({ withBaseCommit: false });
  try {
    const card = scoreSession({ cwd: dir, sessionDir, session });
    assert.equal(card.quality.available, false);
    assert.ok(typeof card.quality.reason === 'string' && card.quality.reason.length > 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
