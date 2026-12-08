import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { collectPrecheck, renderPrecheck } from './review-precheck.mjs';
import { assessGroup } from './quality-report.mjs';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

test('collectPrecheck and renderPrecheck surface recorded group quality summaries and waivers', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-qprecheck-'));
  try {
    git(dir, ['init']);
    git(dir, ['config', 'user.email', 'test@example.com']);
    git(dir, ['config', 'user.name', 'Test']);
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'a.mjs'), 'export const a = 1;\n', 'utf8');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-m', 'base']);
    const baseCommit = git(dir, ['rev-parse', 'HEAD']);

    const sessionId = '20261208T020202Z-qpre-222222';
    const sessionDir = path.join(dir, '.forge', 'sessions', sessionId);
    fs.mkdirSync(path.join(sessionDir, 'tasks'), { recursive: true });
    const session = { id: sessionId, slug: 'qpre', phase: 'implement', baseCommit };
    fs.writeFileSync(path.join(sessionDir, 'session.json'), JSON.stringify(session), 'utf8');
    fs.writeFileSync(path.join(sessionDir, 'spine.json'), JSON.stringify({ rows: [], notApplicable: 'fixture' }), 'utf8');

    fs.writeFileSync(path.join(dir, 'src', 'b.mjs'), 'export function b(x) { return x + 1; }\n', 'utf8');
    assessGroup({
      cwd: dir,
      sessionDir,
      session,
      group: 'group-01',
      disposition: { status: 'waived', reason: 'hotfix window' },
    });

    const pre = collectPrecheck({ cwd: dir, sessionDir, session });
    assert.equal(Array.isArray(pre.quality), true);
    assert.equal(pre.quality.length, 1);
    assert.equal(pre.quality[0].group, 'group-01');
    assert.equal(pre.quality[0].disposition, 'waived');
    assert.equal(pre.quality[0].waiverReason, 'hotfix window');

    const md = renderPrecheck(pre);
    assert.match(md, /### Quality reports/);
    assert.match(md, /group-01/);
    assert.match(md, /waived: hotfix window/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('collectPrecheck degrades gracefully when no group quality reports exist', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-qprecheck-empty-'));
  try {
    const sessionDir = path.join(dir, '.forge', 'sessions', 's1');
    fs.mkdirSync(path.join(sessionDir, 'tasks'), { recursive: true });
    const session = { id: 's1', slug: 'empty', phase: 'implement' };
    const pre = collectPrecheck({ cwd: dir, sessionDir, session, integrity: false });
    assert.deepEqual(pre.quality, []);
    const md = renderPrecheck(pre);
    assert.match(md, /### Quality reports/);
    assert.match(md, /none recorded/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
