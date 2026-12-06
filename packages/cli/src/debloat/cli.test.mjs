import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEBLOAT_BIN = path.resolve(__dirname, '..', '..', 'bin', 'debloat.mjs');

function runDebloat(args, cwd) {
  return spawnSync(process.execPath, [DEBLOAT_BIN, ...args], {
    cwd,
    encoding: 'utf8',
  });
}

test('debloat CLI help, version, and mutual exclusion enforcement', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'debloat-cli-help-'));
  try {
    const help = runDebloat(['--help'], dir);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /Debloat — analyze and safely clean bloat/);

    const ver = runDebloat(['--version'], dir);
    assert.equal(ver.status, 0);
    assert.match(ver.stdout, /^debloat /);

    const both = runDebloat(['scan', '--target', 'both'], dir);
    assert.notEqual(both.status, 0);
    assert.match(both.stderr, /mutually exclusive/i);

    const missing = runDebloat(['areas'], dir);
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /Missing required --target/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('debloat CLI full analyze -> render -> export -> clean lifecycle', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'debloat-cli-flow-'));
  try {
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: 'cli-flow',
        scripts: { test: 'node --test', lint: 'echo ok' },
        devDependencies: { knip: '1.0.0' },
      }),
    );
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'index.mjs'), 'export const ok = 1;\n');
    fs.writeFileSync(path.join(dir, 'src', 'dead-unused.mjs'), 'export const dead = 2;\nexport const dead2 = 3;\n');

    // signals detects scripts + optional knip
    const sig = runDebloat(['signals', '--target', 'code', '--json'], dir);
    assert.equal(sig.status, 0, sig.stderr);
    const sigData = JSON.parse(sig.stdout);
    assert.ok(sigData.verification_commands.includes('npm run test'));
    assert.ok(sigData.optional_analyzers.some((a) => a.name === 'knip'));

    // new --mode analyze
    const created = runDebloat(['new', '--mode', 'analyze', '--target', 'code', '--no-git'], dir);
    assert.equal(created.status, 0, created.stderr);
    const analyzeFiles = fs.readdirSync(path.join(dir, '.debloat')).filter((f) => f.endsWith('-analyze.json'));
    assert.equal(analyzeFiles.length, 1);
    const analyzePath = path.join(dir, '.debloat', analyzeFiles[0]);
    const report = JSON.parse(fs.readFileSync(analyzePath, 'utf8'));
    report.summary = { headline: 'Found 1 unreferenced file.', top_findings: ['src/dead-unused.mjs is unreferenced'] };
    report.actions = [
      {
        id: 'A-001',
        category: 'unused_file',
        priority: 'high',
        risk_tier: 'safe',
        status: 'planned',
        title: 'Remove unused src/dead-unused.mjs',
        locations: ['src/dead-unused.mjs'],
        estimated_loc_saved: 2,
        evidence: 'Zero references found in repository',
        proposed_change: 'Delete src/dead-unused.mjs',
        behavior_guarantee: 'No callers exist; runtime behavior is unchanged',
      },
      {
        id: 'A-002',
        category: 'verbose_boilerplate',
        priority: 'medium',
        risk_tier: 'refactor',
        status: 'planned',
        title: 'Replace repetitive branching with lookup table',
        locations: ['src/index.mjs'],
        estimated_loc_saved: 12,
        complexity_impact: 'Flattens nesting depth 4 -> 1 and cyclomatic 8 -> 2',
        evidence: '6-branch if/else chain maps static strings',
        proposed_change: 'Replace if/else chain with a const Map lookup',
        behavior_guarantee: 'Returns identical values and fallback for all inputs',
      },
    ];
    fs.writeFileSync(analyzePath, JSON.stringify(report, null, 2));

    // render & export
    const rendered = runDebloat(['render', '--file', analyzePath], dir);
    assert.equal(rendered.status, 0, rendered.stderr);
    const mdPath = analyzePath.replace(/\.json$/, '.md');
    assert.ok(fs.existsSync(mdPath));
    const md = fs.readFileSync(mdPath, 'utf8');
    assert.match(md, /LOC without dependencies/);
    assert.match(md, /LOC with dependencies/);
    assert.match(md, /Projected LOC Reduction & Simplification Impact/);
    assert.match(md, /Complexity impact: Flattens nesting depth/);
    assert.match(md, /Behavior preserved: Returns identical values/);
    assert.match(md, /Tier 1 — Safe/);

    const expOk = runDebloat(['export', '--file', analyzePath, '--fail-on-bloat', '100'], dir);
    assert.equal(expOk.status, 0, expOk.stderr);

    // Simulate clean: delete dead file
    fs.unlinkSync(path.join(dir, 'src', 'dead-unused.mjs'));

    // clean rejects target mismatch
    const badClean = runDebloat(
      ['new', '--mode', 'clean', '--target', 'tests', '--parent', report.report_id, '--no-git'],
      dir,
    );
    assert.notEqual(badClean.status, 0);
    assert.match(badClean.stdout + badClean.stderr, /Target mismatch/i);

    // clean with matching target succeeds and captures before -> after delta
    const cleanRes = runDebloat(
      ['new', '--mode', 'clean', '--target', 'code', '--parent', report.report_id, '--no-git'],
      dir,
    );
    assert.equal(cleanRes.status, 0, cleanRes.stderr);
    const cleanFiles = fs.readdirSync(path.join(dir, '.debloat')).filter((f) => f.endsWith('-clean.json'));
    assert.equal(cleanFiles.length, 1);
    const cleanPath = path.join(dir, '.debloat', cleanFiles[0]);
    const cleanReport = JSON.parse(fs.readFileSync(cleanPath, 'utf8'));
    assert.equal(cleanReport.parent_report, report.report_id);
    assert.equal(cleanReport.delta.sloc_without_dependencies_delta, -2);
    assert.equal(cleanReport.delta.files_delta, -1);

    cleanReport.actions[0].status = 'applied';
    cleanReport.actions[0].outcome_note = 'Deleted and verified';
    cleanReport.verification = {
      baseline: [{ command: 'npm run test', status: 'pass' }],
      post_clean: [{ command: 'npm run test', status: 'pass' }],
    };
    fs.writeFileSync(cleanPath, JSON.stringify(cleanReport, null, 2));

    const cleanRender = runDebloat(['render', '--file', cleanPath], dir);
    assert.equal(cleanRender.status, 0, cleanRender.stderr);
    const cleanMd = fs.readFileSync(cleanPath.replace(/\.json$/, '.md'), 'utf8');
    assert.match(cleanMd, /\| Metric \| Before \| After \| Delta \|/);
    assert.match(cleanMd, /Verification Record/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
