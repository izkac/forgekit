import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { discoverTestAreas, resolveTestAreaSelection } from './areas.mjs';
import { scanTestSpeed } from './scan.mjs';
import { parseTimingReport, formatDuration } from './profile.mjs';
import { computeOptimizationDelta } from './lib.mjs';

test('discoverTestAreas and scanTestSpeed detect real server & client slowness traps', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-opt-scan-'));
  try {
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'monorepo', workspaces: ['packages/*'] }),
    );
    fs.mkdirSync(path.join(dir, 'packages', 'server', 'tests'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'packages', 'client', 'src', 'test'), { recursive: true });

    // Server: Jest with low workerIdleMemoryLimit, verbose: true, all-collection cleanup, barrel routes, pure test
    fs.writeFileSync(
      path.join(dir, 'packages', 'server', 'package.json'),
      JSON.stringify({
        name: '@demo/server',
        devDependencies: { jest: '29.0.0' },
        scripts: { test: 'jest' },
        jest: { maxWorkers: 2, workerIdleMemoryLimit: '512MB', verbose: true },
      }),
    );
    fs.writeFileSync(
      path.join(dir, 'packages', 'server', 'tests', 'setup.ts'),
      'afterEach(async () => { for (const c of Object.values(mongoose.connection.collections)) { await c.deleteMany({}); } });\n',
    );
    fs.writeFileSync(
      path.join(dir, 'packages', 'server', 'tests', 'orders.test.ts'),
      'const app = require("../src/routes");\ntest("orders", async () => { await new Promise((r) => setTimeout(r, 100)); });\n',
    );
    fs.writeFileSync(
      path.join(dir, 'packages', 'server', 'tests', 'math.test.ts'),
      'export const add = (a: number, b: number) => a + b;\ntest("pure", () => { expect(add(1, 2)).toBe(3); });\n',
    );

    // Client: Vitest with vmForks + jsdom (no vmMemoryLimit), afterEach importActual, heroicons, userEvent without delay: null
    fs.writeFileSync(
      path.join(dir, 'packages', 'client', 'package.json'),
      JSON.stringify({
        name: '@demo/client',
        devDependencies: { vitest: '3.0.0' },
        scripts: { test: 'vitest run' },
      }),
    );
    fs.writeFileSync(
      path.join(dir, 'packages', 'client', 'vitest.config.js'),
      'export default { test: { environment: "jsdom", pool: "vmForks" } };\n',
    );
    fs.writeFileSync(
      path.join(dir, 'packages', 'client', 'src', 'test', 'setup.ts'),
      'afterEach(async () => { const { Resources } = await vi.importActual("../data"); Resources.evict(); });\n',
    );
    fs.writeFileSync(
      path.join(dir, 'packages', 'client', 'src', 'test', 'Page.test.tsx'),
      'import { PlusIcon } from "@heroicons/react/24/outline";\nconst user = userEvent.setup();\ntest("ui", () => {});\n',
    );
    fs.writeFileSync(
      path.join(dir, 'packages', 'client', 'src', 'test', 'pureUtil.test.ts'),
      'test("util", () => { expect(1 + 1).toBe(2); });\n',
    );

    const discovered = discoverTestAreas(dir);
    assert.equal(discovered.multiple_areas, true);
    const serverArea = discovered.areas.find((a) => a.id === 'packages-server');
    const clientArea = discovered.areas.find((a) => a.id === 'packages-client');
    assert.ok(serverArea?.runners.includes('jest'));
    assert.ok(clientArea?.runners.includes('vitest'));

    const serverScan = scanTestSpeed(dir, resolveTestAreaSelection(discovered, 'packages-server'));
    assert.ok(serverScan.config_findings.some((f) => f.id === 'cfg-low-worker-mem'));
    assert.ok(serverScan.config_findings.some((f) => f.id === 'cfg-verbose'));
    assert.ok(serverScan.setup_traps.some((t) => t.pattern === 'all_collections_cleanup'));
    assert.equal(serverScan.bottlenecks.barrel_route_or_model_imports.length, 1);
    assert.equal(serverScan.bottlenecks.pure_test_candidates.count, 1);
    assert.ok(serverScan.stratified_sample.length >= 2);

    const clientScan = scanTestSpeed(dir, resolveTestAreaSelection(discovered, 'packages-client'));
    assert.ok(clientScan.config_findings.some((f) => f.id === 'cfg-vitest-vmmem'));
    assert.ok(clientScan.setup_traps.some((t) => t.pattern === 'afterEach_importActual'));
    assert.equal(clientScan.bottlenecks.heavy_icon_or_grammar_imports.length, 1);
    assert.equal(clientScan.bottlenecks.user_event_missing_delay_null.length, 1);
    assert.equal(clientScan.bottlenecks.pure_test_candidates.count, 1);
    assert.ok(clientScan.risk.score > 30);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('parseTimingReport handles Jest JSON, Playwright JSON, and JUnit XML', () => {
  const jestRaw = JSON.stringify({
    startTime: 1000,
    numTotalTestSuites: 2,
    snapshot: {},
    testResults: [
      {
        name: '/repo/tests/slow.test.ts',
        startTime: 1000,
        endTime: 11000,
        assertionResults: [
          { fullName: 'slow case', status: 'passed', duration: 9500 },
          { fullName: 'fast case', status: 'passed', duration: 500 },
        ],
      },
      {
        name: '/repo/tests/fast.test.ts',
        startTime: 2000,
        endTime: 3000,
        assertionResults: [{ fullName: 'quick', status: 'passed', duration: 900 }],
      },
    ],
  });
  const jp = parseTimingReport(jestRaw, { repoRoot: '/repo' });
  assert.equal(jp.format, 'jest');
  assert.equal(jp.total_wall_ms, 10000);
  assert.equal(jp.total_worker_ms, 11000);
  assert.equal(jp.passed, 3);
  assert.equal(jp.failed, 0);
  assert.equal(jp.slowest_files[0].file, 'tests/slow.test.ts');
  assert.equal(jp.slowest_tests[0].name, 'slow case');

  const pwRaw = JSON.stringify({
    stats: { duration: 4200 },
    suites: [
      {
        title: 'Checkout',
        file: 'e2e/checkout.spec.ts',
        specs: [
          {
            title: 'completes payment',
            file: 'e2e/checkout.spec.ts',
            tests: [{ results: [{ status: 'passed', duration: 3800 }] }],
          },
        ],
      },
    ],
  });
  const pp = parseTimingReport(pwRaw);
  assert.equal(pp.format, 'playwright');
  assert.equal(pp.total_wall_ms, 4200);
  assert.equal(pp.passed, 1);

  const junitRaw = `<testsuites time="6.5"><testsuite name="unit"><testcase file="tests/a.test.py" name="test_slow" time="5.5"/><testcase file="tests/b.test.py" name="test_skip" time="0.1"><skipped/></testcase></testsuite></testsuites>`;
  const xp = parseTimingReport(junitRaw);
  assert.equal(xp.format, 'junit');
  assert.equal(xp.total_wall_ms, 6500);
  assert.equal(xp.passed, 1);
  assert.equal(xp.skipped, 1);
  assert.equal(formatDuration(90000), '1m 30s');
});

test('computeOptimizationDelta calculates speedup % and enforces zero-coverage-loss parity', () => {
  const before = { total_wall_ms: 100000, total_worker_ms: 200000, passed: 50, failed: 0, skipped: 1 };
  const fasterSafe = { total_wall_ms: 40000, total_worker_ms: 90000, passed: 50, failed: 0, skipped: 1 };
  const okDelta = computeOptimizationDelta({ risk: { score: 70 } }, { risk: { score: 25 } }, before, fasterSafe);
  assert.equal(okDelta.speedup_pct, 60);
  assert.equal(okDelta.wall_time_delta_ms, -60000);
  assert.equal(okDelta.risk_score_delta, -45);
  assert.equal(okDelta.coverage_parity_ok, true);

  // Fake speedup that skipped a test must fail coverage parity!
  const cheated = { total_wall_ms: 20000, total_worker_ms: 40000, passed: 49, failed: 0, skipped: 2 };
  const badDelta = computeOptimizationDelta({ risk: { score: 70 } }, { risk: { score: 25 } }, before, cheated);
  assert.equal(badDelta.coverage_parity_ok, false);
});
