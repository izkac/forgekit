import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'forge.mjs');

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

test('forge status surfaces effective quality config and assessed group summaries', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-qstatus-')));
  try {
    git(dir, ['init', '-q']);
    git(dir, ['config', 'user.email', 'test@example.com']);
    git(dir, ['config', 'user.name', 'Test']);
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'a.mjs'), 'export const a = 1;\n', 'utf8');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'base']);
    const baseCommit = git(dir, ['rev-parse', 'HEAD']);

    const sessionId = '20261208T030303Z-qstat-333333';
    const sessionDir = path.join(dir, '.forge', 'sessions', sessionId);
    fs.mkdirSync(path.join(sessionDir, 'tasks'), { recursive: true });
    fs.writeFileSync(
      path.join(sessionDir, 'session.json'),
      JSON.stringify({ id: sessionId, slug: 'qstat', phase: 'implement', baseCommit, resolvedPace: 'standard' }),
      'utf8',
    );
    fs.writeFileSync(path.join(dir, '.forge', 'active.json'), JSON.stringify({ sessionId }), 'utf8');
    fs.writeFileSync(
      path.join(dir, '.forge', 'config.json'),
      JSON.stringify({ quality: { cleanup: 'report-only', minSloc: 40 } }),
      'utf8',
    );

    fs.writeFileSync(path.join(dir, 'src', 'b.mjs'), 'export function b(x) { return x + 1; }\n', 'utf8');
    const assess = spawnSync(process.execPath, [BIN, 'quality', 'assess', '--group', 'group-01', '--session', sessionId], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(assess.status, 0, assess.stderr);

    const r = spawnSync(process.execPath, [BIN, 'status', '--session', sessionId], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.status, 'ok');
    assert.equal(out.quality.enabled, true);
    assert.equal(out.quality.cleanup, 'report-only');
    assert.equal(out.quality.thresholds.minSloc, 40);
    assert.equal(out.quality.groups.length, 1);
    assert.equal(out.quality.groups[0].group, 'group-01');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
