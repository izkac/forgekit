import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.resolve(__dirname, '..', '..', 'bin', 'test-optimize.mjs');

function runOpt(args, cwd) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8' });
}

test('test-optimize CLI help, version, analyze -> render -> optimize -> export lifecycle', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-opt-cli-'));
  try {
    assert.equal(runOpt(['--help'], dir).status, 0);
    const ver = runOpt(['--version'], dir);
    assert.equal(ver.status, 0);
    assert.match(ver.stdout, /^test-optimize /);

    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: 'slow-app',
        devDependencies: { jest: '29.0.0' },
        scripts: { test: 'jest' },
        jest: { maxWorkers: 1, workerIdleMemoryLimit: '512MB' },
      }),
    );
    fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'tests', 'app.test.mjs'), 'test("ok", () => { expect(1).toBe(1); });\n');

    const beforeTiming = path.join(dir, 'before.json');
    fs.writeFileSync(
      beforeTiming,
      JSON.stringify({
        startTime: 1000,
        testResults: [
          {
            name: path.join(dir, 'tests', 'app.test.mjs'),
            startTime: 1000,
            endTime: 21000,
            assertionResults: [{ fullName: 'ok', status: 'passed', duration: 20000 }],
          },
        ],
      }),
    );

    const created = runOpt(
      ['new', '--mode', 'analyze', '--area', 'all', '--timing', beforeTiming, '--no-git'],
      dir,
    );
    assert.equal(created.status, 0, created.stderr);
    const analyzeFile = fs
      .readdirSync(path.join(dir, '.test-optimize'))
      .find((f) => f.endsWith('-analyze.json'));
    const analyzePath = path.join(dir, '.test-optimize', analyzeFile);
    const report = JSON.parse(fs.readFileSync(analyzePath, 'utf8'));
    report.summary = { headline: 'Serial Jest config caps throughput.', top_findings: ['maxWorkers=1'] };
    report.actions = [
      {
        id: 'O-001',
        phase: 'phase0_config',
        category: 'worker_and_memory_config',
        priority: 'high',
        risk_tier: 'safe',
        status: 'planned',
        title: 'Raise maxWorkers to 4 and workerIdleMemoryLimit to 1536MB',
        locations: ['package.json'],
        estimated_speedup: '-50%',
        coverage_guarantee: 'Runner config only; identical tests executed',
        evidence: 'package.json sets maxWorkers: 1 and workerIdleMemoryLimit: 512MB',
        proposed_change: 'Set maxWorkers: 4 and workerIdleMemoryLimit: 1536MB',
      },
    ];
    fs.writeFileSync(analyzePath, JSON.stringify(report, null, 2));

    assert.equal(runOpt(['render', '--file', analyzePath], dir).status, 0);
    const analyzeMd = fs.readFileSync(analyzePath.replace(/\.json$/, '.md'), 'utf8');
    assert.match(analyzeMd, /Phase 0 — Runner, Worker & Memory Config/);
    assert.match(analyzeMd, /Stratified Benchmark Sample/);

    // Apply optimization & record faster after-timing with identical passed count
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: 'slow-app',
        devDependencies: { jest: '29.0.0' },
        scripts: { test: 'jest' },
        jest: { maxWorkers: 4, workerIdleMemoryLimit: '1536MB' },
      }),
    );
    const afterTiming = path.join(dir, 'after.json');
    fs.writeFileSync(
      afterTiming,
      JSON.stringify({
        startTime: 1000,
        testResults: [
          {
            name: path.join(dir, 'tests', 'app.test.mjs'),
            startTime: 1000,
            endTime: 9000,
            assertionResults: [{ fullName: 'ok', status: 'passed', duration: 8000 }],
          },
        ],
      }),
    );

    const optRes = runOpt(
      ['new', '--mode', 'optimize', '--area', 'all', '--parent', report.report_id, '--timing', afterTiming, '--no-git'],
      dir,
    );
    assert.equal(optRes.status, 0, optRes.stderr);
    const optFile = fs
      .readdirSync(path.join(dir, '.test-optimize'))
      .find((f) => f.endsWith('-optimize.json'));
    const optPath = path.join(dir, '.test-optimize', optFile);
    const optJson = JSON.parse(fs.readFileSync(optPath, 'utf8'));
    assert.equal(optJson.delta.speedup_pct, 60);
    assert.equal(optJson.delta.coverage_parity_ok, true);
    assert.ok(optJson.delta.risk_score_delta < 0);

    const expPass = runOpt(['export', '--file', optPath, '--render-md', '--fail-on-coverage-drop'], dir);
    assert.equal(expPass.status, 0, expPass.stderr);
    const optMd = fs.readFileSync(optPath.replace(/\.json$/, '.md'), 'utf8');
    assert.match(optMd, /PASS \(zero loss\)/);

    // Verify --fail-on-coverage-drop rejects a fake speedup that drops a test
    optJson.delta.coverage_parity_ok = false;
    fs.writeFileSync(optPath, JSON.stringify(optJson, null, 2));
    const expFail = runOpt(['export', '--file', optPath, '--fail-on-coverage-drop'], dir);
    assert.notEqual(expFail.status, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
