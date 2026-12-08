#!/usr/bin/env node
/**
 * Product-loop E2E for `specs/changes/quality-by-construction/e2e.json`.
 *
 * Drives the SHIPPED `packages/cli/bin/forge.mjs` against a throwaway git repo
 * (`FORGEKIT_FLEET_DIR` points at a temp home so real user state is untouched):
 *
 *   1. `forge quality context` prints the code rules, a hotspot in a planned file,
 *      and a reuse candidate from another directory
 *   2. `forge quality assess --group` on a hotspot that grew by one branch plus an
 *      unjustified eslint-disable → `hotspot_growth` and `escape_hatch` act items
 *   3. cleanup moves the branch out, the re-assess keeps the escape hatch
 *      report-only → found 2, fixed 1, shipped 1
 *   4. `forge quality summary` and the `sessions.jsonl` digest carry the counts
 *   4b. the digest logs per-detector outcomes and the shipped reason; `forge analyze` reports them
 *   5. `forge fleet report` ends the session line with `q 2→fixed 1→shipped 1 (report-only 1)`
 *
 * Prints `PASS: quality-by-construction` on success.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const FORGE_BIN = path.join(REPO, 'packages', 'cli', 'bin', 'forge.mjs');

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-e2e-qbc-')));
const env = { ...process.env, FORGEKIT_FLEET_DIR: path.join(root, 'home', 'sessions'), FORGEKIT_ALLOW_EXEC: '1' };
for (const key of ['CLAUDE_CODE_SESSION_ID', 'CLAUDE_CONFIG_DIR', 'CURSOR_CONVERSATION_ID', 'CURSOR_TRACE_ID']) delete env[key];

function forge(cwd, args) {
  const r = spawnSync(process.execPath, [FORGE_BIN, ...args], { cwd, encoding: 'utf8', env });
  if (r.status !== 0) throw new Error(`forge ${args.join(' ')} exited ${r.status}\n${r.stdout}\n${r.stderr}`);
  return r.stdout;
}

function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

function writeRel(dir, rel, text) {
  const full = path.join(dir, ...rel.split('/'));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text, 'utf8');
}

/** `route(x)` with `branches` if-statements — cyclomatic branches + 1. */
function engine(branches, extra = '') {
  const body = Array.from({ length: branches }, (_, i) => `  if (x === ${i}) return 'r${i}';`).join('\n');
  return `export function route(x) {\n${body}\n  return 'none';\n}\n${extra}`;
}

function initProject() {
  const dir = path.join(root, 'shop');
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.email', 'e2e@example.com']);
  git(dir, ['config', 'user.name', 'E2E']);
  writeRel(dir, 'package.json', JSON.stringify({ name: 'shop', version: '1.0.0' }));
  writeRel(dir, 'src/engine.mjs', engine(45));
  writeRel(dir, 'src/util/text.mjs', 'export function formatLabel(s) {\n  return String(s).trim();\n}\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-qm', 'initial']);
  git(dir, ['checkout', '-q', '-b', 'feat/e2e']);

  // `forge new` records the base commit and registers the session in the (temp) fleet registry.
  const { sessionId } = JSON.parse(forge(dir, ['new', 'shop', '--signal', 'quality by construction e2e']));
  const sessionDir = path.join(dir, '.forge', 'sessions', sessionId);
  writeRel(dir, `.forge/sessions/${sessionId}/spine.json`, JSON.stringify({ rows: [], notApplicable: 'e2e fixture' }));
  writeRel(dir, `.forge/sessions/${sessionId}/tasks/1.1/tdd-runs.jsonl`, [
    JSON.stringify({ expect: 'fail', ok: true, exit: 1, startedAt: '2026-12-08T00:00:01Z', cmd: 'node', args: ['--test'] }),
    JSON.stringify({ expect: 'pass', ok: true, exit: 0, startedAt: '2026-12-08T00:00:02Z', cmd: 'node', args: ['--test'] }),
  ].join('\n') + '\n');
  return { dir, sessionId, sessionDir };
}

const actKinds = (report) => (report.items ?? []).filter((i) => i.bucket === 'act').map((i) => i.kind).sort();

try {
  const p = initProject();

  // 1. Brief context: rules, hotspot in a planned file, cross-directory reuse candidate.
  const ctxMd = forge(p.dir, ['quality', 'context', '--files', 'src/engine.mjs,src/report/label_report.mjs', '--text', 'print with `formatLabel`']);
  assert.match(ctxMd, /### Code rules \(checked at group close\)/);
  assert.match(ctxMd, /cyclomatic complexity below 15/);
  assert.match(ctxMd, /`src\/engine\.mjs:1` `route` — cyclomatic 46/);
  assert.match(ctxMd, /`src\/util\/text\.mjs:1` `formatLabel`/);
  assert.match(ctxMd, /Not found \(new files\): `src\/report\/label_report\.mjs`/);

  // 2. Hotspot grows by one branch + unjustified escape hatch → two act items.
  const hatch = '// eslint-disable-next-line no-param-reassign\nexport function bump(o) { o.n += 1; return o; }\n';
  writeRel(p.dir, 'src/engine.mjs', engine(46, hatch));
  const first = JSON.parse(forge(p.dir, ['quality', 'assess', '--group', '01-loop', '--tasks', '1.1', '--json']));
  assert.deepEqual(actKinds(first), ['escape_hatch', 'hotspot_growth'], JSON.stringify(first.items));

  // 3. Cleanup: the extra branch moves out of the hotspot; the escape hatch ships report-only.
  writeRel(p.dir, 'src/engine.mjs', engine(45, `${hatch}export function routeExtra(x) {\n  return x === 45 ? 'r45' : route(x);\n}\n`));
  const second = JSON.parse(forge(p.dir, [
    'quality', 'assess', '--group', '01-loop', '--tasks', '1.1',
    '--disposition', 'report-only', '--reason', 'lint rule is wrong for this mutable counter', '--json',
  ]));
  assert.deepEqual(actKinds(second.after ?? second), ['escape_hatch']);

  // 4. Session summary and the durable sessions.jsonl digest carry found / fixed / shipped.
  const summary = JSON.parse(forge(p.dir, ['quality', 'summary', '--json']));
  const counts = (o) => [o.actFound, o.actFixed, o.actShipped, o.shippedBy];
  assert.deepEqual(counts(summary), [2, 1, 1, { 'report-only': 1 }]);
  forge(p.dir, ['score', '--write', '--session', p.sessionId]);
  const digest = fs.readFileSync(path.join(p.dir, '.forge', 'sessions.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).at(-1);
  assert.deepEqual(counts(digest.quality), [2, 1, 1, { 'report-only': 1 }]);
  // 4b. The outcome log keeps per-detector results and the shipped reason; forge analyze reads it back.
  assert.deepEqual(digest.quality.actByKind, {
    hotspot_growth: { found: 1, fixed: 1, shipped: 0 },
    escape_hatch: { found: 1, fixed: 0, shipped: 1 },
  });
  assert.deepEqual(digest.quality.shipped.map((s) => [s.disposition, s.kinds, s.reason]), [
    ['report-only', ['escape_hatch'], 'lint rule is wrong for this mutable counter'],
  ]);
  const analysis = JSON.parse(forge(p.dir, ['analyze', '--json']));
  assert.equal(analysis.quality.byKind.hotspot_growth.fixRate, 1);
  assert.equal(analysis.quality.byKind.escape_hatch.shipped, 1);
  assert.equal(analysis.quality.recentShipped[0].reason, 'lint rule is wrong for this mutable counter');
  assert.match(forge(p.dir, ['analyze']), /Quality gate: 2 act item\(s\) found over 1 session\(s\) — 1 fixed \(50%\), 1 shipped \(report-only 1\)/);

  // 5. Fleet report shows the outcome on the session line and in the project total.
  const fleet = forge(p.dir, ['fleet', 'report']).split('\n');
  const line = fleet.find((l) => l.startsWith('  shop '));
  assert.ok(line?.endsWith('q 2→fixed 1→shipped 1 (report-only 1)'), `fleet line: ${line}\n${fleet.join('\n')}`);
  assert.ok(fleet.some((l) => /^shop — .*q 2→fixed 1→shipped 1/.test(l)), fleet.join('\n'));

  process.stdout.write('PASS: quality-by-construction\n');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
