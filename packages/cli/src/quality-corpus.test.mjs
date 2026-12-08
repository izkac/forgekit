import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const FORGE_BIN = path.resolve(__dirname, '..', 'bin', 'forge.mjs');

function runForgeRange(range) {
  return spawnSync(process.execPath, [FORGE_BIN, 'quality', '--range', range, '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
}

test('corpus sanity: forge quality runs cleanly over recent historical forgekit commits with bounded false positives', () => {
  const shas = execFileSync('git', ['rev-list', '--max-count=4', 'HEAD'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  })
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);
  assert.ok(shas.length >= 2, 'need at least 2 commits in history');

  const range = `${shas[shas.length - 1]}..${shas[0]}`;
  const res = runForgeRange(range);
  assert.equal(res.status, 0, res.stderr);
  const report = JSON.parse(res.stdout);
  assert.equal(report.available, true);
  assert.equal(typeof report.size.total.addedSloc, 'number');
  assert.equal(typeof report.complexity.deltaCyclomatic, 'number');

  // Verify no adjacent sliding-window duplicate spam (two intra-diff items within window lines on the same file)
  const intra = report.items.filter((i) => i.kind === 'duplicate_intra_diff');
  for (let a = 0; a < intra.length; a += 1) {
    for (let b = a + 1; b < intra.length; b += 1) {
      if (intra[a].file === intra[b].file) {
        assert.ok(
          Math.abs(intra[a].line - intra[b].line) > 6,
          `adjacent duplicate spam on ${intra[a].file}: lines ${intra[a].line} and ${intra[b].line}`,
        );
      }
    }
  }
});

test('corpus sanity: TODO detector ignores regex/string literals and shallow helpers stay unflagged on real commit range', () => {
  const addedSha = execFileSync(
    'git',
    ['log', '-n', '1', '--diff-filter=A', '--format=%H', '--', 'packages/cli/src/quality-detectors.mjs'],
    { cwd: REPO_ROOT, encoding: 'utf8' },
  ).trim();
  assert.ok(addedSha, 'expected commit adding quality-detectors.mjs in git history');

  const res = runForgeRange(`${addedSha}^..${addedSha}`);
  assert.equal(res.status, 0, res.stderr);
  const report = JSON.parse(res.stdout);
  assert.ok(
    report.size.files.newFiles.includes('packages/cli/src/quality-detectors.mjs'),
    'commit range must actually scan quality-detectors.mjs (not a vacuous empty diff)',
  );

  const todoHits = report.items.filter(
    (i) => i.kind === 'unregistered_todo' && i.file.endsWith('quality-detectors.mjs'),
  );
  assert.equal(todoHits.length, 0, `unexpected TODO false positives: ${JSON.stringify(todoHits)}`);

  // Shallow helper functions (< 30 SLOC, cyclomatic < 10) must not be flagged as complex_function
  const badShortComplex = report.items.filter(
    (i) =>
      i.kind === 'complex_function' &&
      i.file.endsWith('quality-report.mjs') &&
      i.detail.includes('listGroupQualityReports'),
  );
  assert.equal(badShortComplex.length, 0, `false positive on shallow helper: ${JSON.stringify(badShortComplex)}`);
});
