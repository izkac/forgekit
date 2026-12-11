import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { formatScorecardMarkdown, scoreSession, writeSessionScorecard } from './score.mjs';
import { readLedger } from './ledger.mjs';
import { assessGroup, compactQualityDigest, summarizeSessionQuality } from './quality-report.mjs';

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
      actFound: 1,
      actFixed: 1,
      actShipped: 0,
      shippedBy: {},
      actByKind: { dead_new_symbol: { found: 1, fixed: 1, shipped: 0 } },
      shipped: [],
      hotspotsReduced: 0,
      briefContext: { briefs: 0, withQualityContext: 0 },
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

/** Write a synthetic group `quality.json` with `found` initial and optional re-assessed act items. */
function writeGroupReport(sessionDir, group, { found, shipped = null, disposition = null }) {
  const acts = (n) => Array.from({ length: n }, (_, i) => ({ bucket: 'act', kind: 'dead_code', file: 'src/a.mjs', line: i + 1 }));
  const report = {
    available: true,
    verdict: found ? 'act' : 'clean',
    items: acts(found),
    ...(shipped === null ? {} : { after: { available: true, verdict: shipped ? 'act' : 'clean', items: acts(shipped) } }),
    ...(disposition ? { disposition: { status: disposition } } : {}),
  };
  fs.mkdirSync(path.join(sessionDir, 'tasks', group), { recursive: true });
  fs.writeFileSync(path.join(sessionDir, 'tasks', group, 'quality.json'), JSON.stringify(report), 'utf8');
}

test('session quality reports act items found, fixed and shipped per group and in total', () => {
  const { dir, sessionDir, session } = makeScoredRepo({ withBaseCommit: true });
  try {
    writeGroupReport(sessionDir, '01-cleaned', { found: 5, shipped: 2, disposition: 'applied' });
    writeGroupReport(sessionDir, '02-kept', { found: 3, disposition: 'report-only' });
    writeGroupReport(sessionDir, '03-clean', { found: 0 });

    const summary = summarizeSessionQuality({ cwd: dir, sessionDir, session });
    const byGroup = Object.fromEntries(summary.groups.map((g) => [g.group, g]));
    assert.deepEqual(
      ['actFound', 'actFixed', 'actShipped', 'shippedBy'].map((k) => byGroup['01-cleaned'][k]),
      [5, 3, 2, { applied: 2 }],
    );
    assert.deepEqual(
      ['actFound', 'actFixed', 'actShipped', 'shippedBy'].map((k) => byGroup['02-kept'][k]),
      [3, 0, 3, { 'report-only': 3 }],
    );
    assert.deepEqual(byGroup['03-clean'].shippedBy, {});
    assert.deepEqual(
      ['actFound', 'actFixed', 'actShipped', 'shippedBy'].map((k) => summary[k]),
      [8, 3, 5, { applied: 2, 'report-only': 3 }],
    );

    const digest = compactQualityDigest(summary);
    assert.deepEqual(
      ['actFound', 'actFixed', 'actShipped', 'shippedBy'].map((k) => digest[k]),
      [8, 3, 5, { applied: 2, 'report-only': 3 }],
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the digest logs act outcomes per detector kind, shipped reasons and brief quality context', async () => {
  const { renderSessionQualityMarkdown } = await import('./quality-report.mjs');
  const { dir, sessionDir, session } = makeScoredRepo({ withBaseCommit: true });
  try {
    const item = (kind, line) => ({ bucket: 'act', kind, file: 'src/a.mjs', line });
    fs.mkdirSync(path.join(sessionDir, 'tasks', '01-gate'), { recursive: true });
    fs.writeFileSync(
      path.join(sessionDir, 'tasks', '01-gate', 'quality.json'),
      JSON.stringify({
        available: true,
        verdict: 'act',
        items: [item('hotspot_growth', 1), item('hotspot_growth', 2), item('escape_hatch', 3), { bucket: 'note', kind: 'new_public_export' }],
        after: { available: true, verdict: 'act', items: [item('escape_hatch', 3)] },
        disposition: { status: 'report-only', reason: 'lint rule is wrong here' },
      }),
      'utf8',
    );
    fs.writeFileSync(path.join(sessionDir, 'tasks', '01-gate', 'brief.md'), '# Brief\n\n### Code rules (checked at group close)\n- x\n', 'utf8');
    fs.mkdirSync(path.join(sessionDir, 'tasks', '02-plain'), { recursive: true });
    fs.writeFileSync(path.join(sessionDir, 'tasks', '02-plain', 'brief.md'), '# Brief\n\nno context\n', 'utf8');

    const { card } = writeSessionScorecard({ cwd: dir, sessionDir, session });
    const q = readLedger(path.join(dir, '.forge', 'sessions.jsonl')).at(-1).quality;
    assert.deepEqual(q.actByKind, {
      hotspot_growth: { found: 2, fixed: 2, shipped: 0 },
      escape_hatch: { found: 1, fixed: 0, shipped: 1 },
    });
    assert.deepEqual(q.shipped, [
      { group: '01-gate', disposition: 'report-only', reason: 'lint rule is wrong here', kinds: ['escape_hatch'] },
    ]);
    assert.equal(q.hotspotsReduced, 0);
    assert.deepEqual(q.briefContext, { briefs: 2, withQualityContext: 1 });

    const md = renderSessionQualityMarkdown(card.quality);
    assert.match(md, /\| Group \| Verdict \| Prod SLOC \| Test SLOC \| Found \| Fixed \| Shipped \| Disposition \| Saved \|/);
    assert.match(md, /\| 01-gate \| act \| [^|]+ \| [^|]+ \| 3 \| 2 \| 1 \| report-only \|/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('briefContext counts ## Quality context summaries and referenced common-brief.md', () => {
  const { dir, sessionDir, session } = makeScoredRepo({ withBaseCommit: true });
  try {
    fs.writeFileSync(path.join(sessionDir, 'tasks', 'common-brief.md'), '# Common\n\n### Code rules (checked at group close)\n- rule\n', 'utf8');
    fs.mkdirSync(path.join(sessionDir, 'tasks', '01-summary'), { recursive: true });
    fs.writeFileSync(path.join(sessionDir, 'tasks', '01-summary', 'brief.md'), '# Unit 1\n\n## Quality context\n- cyc < 15\n', 'utf8');
    fs.mkdirSync(path.join(sessionDir, 'tasks', '02-common'), { recursive: true });
    fs.writeFileSync(path.join(sessionDir, 'tasks', '02-common', 'brief.md'), '# Unit 2\n\nRead common-brief.md first.\n', 'utf8');
    fs.mkdirSync(path.join(sessionDir, 'tasks', '03-none'), { recursive: true });
    fs.writeFileSync(path.join(sessionDir, 'tasks', '03-none', 'brief.md'), '# Unit 3\n\nPlain brief.\n', 'utf8');

    const summary = summarizeSessionQuality({ cwd: dir, sessionDir, session });
    assert.deepEqual(summary.briefContext, { briefs: 3, withQualityContext: 2 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
