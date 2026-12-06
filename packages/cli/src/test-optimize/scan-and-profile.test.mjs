import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { discoverTestAreas, resolveTestAreaSelection } from './areas.mjs';
import { scanTestSpeed } from './scan.mjs';
import { parseTimingReport, formatDuration } from './profile.mjs';
import { applyTimingRisk, computeOptimizationDelta, computeTimingRisk } from './lib.mjs';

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

test('parseTimingReport auto-detects go-json, cargo-json, and cargo-text formats', () => {
  const goNdjson = [
    JSON.stringify({ Time: '2026-12-06T10:00:00Z', Action: 'start', Package: 'example.com/app/auth' }),
    JSON.stringify({ Time: '2026-12-06T10:00:04Z', Action: 'pass', Package: 'example.com/app/auth', Test: 'TestLogin', Elapsed: 3.5 }),
    JSON.stringify({ Time: '2026-12-06T10:00:05Z', Action: 'skip', Package: 'example.com/app/auth', Test: 'TestOld', Elapsed: 0.01 }),
    JSON.stringify({ Time: '2026-12-06T10:00:06Z', Action: 'pass', Package: 'example.com/app/auth', Elapsed: 6.0 }),
  ].join('\n');
  const gp = parseTimingReport(goNdjson);
  assert.equal(gp.format, 'go-json');
  assert.equal(gp.total_wall_ms, 6000);
  assert.equal(gp.passed, 1);
  assert.equal(gp.skipped, 1);
  assert.equal(gp.slowest_tests[0].name, 'TestLogin');

  const cargoJson = [
    'Running unittests src/lib.rs (target/debug/deps/helm_core-123)',
    JSON.stringify({ type: 'suite', event: 'started', test_count: 2 }),
    JSON.stringify({ type: 'test', event: 'ok', name: 'favorites::adds_10000', exec_time: 165.2 }),
    JSON.stringify({ type: 'test', event: 'ignored', name: 'sftp::slow_recovery', exec_time: 0 }),
    JSON.stringify({ type: 'suite', event: 'ok', passed: 1, failed: 0, ignored: 1, exec_time: 166.0 }),
  ].join('\n');
  const cj = parseTimingReport(cargoJson);
  assert.equal(cj.format, 'cargo-json');
  assert.equal(cj.total_wall_ms, 166000);
  assert.equal(cj.passed, 1);
  assert.equal(cj.skipped, 1);
  assert.equal(cj.slowest_tests[0].duration_ms, 165200);

  const cargoText = [
    'Running tests/integration.rs (target/debug/deps/integration-abc)',
    'test tui::add_201_favorites ... ok <284.10s>',
    'test tui::quick_open ... ok <0.25s>',
    'test sftp::skipped_case ... ignored',
    'test result: ok. 2 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out; finished in 285.00s',
  ].join('\n');
  const ct = parseTimingReport(cargoText);
  assert.equal(ct.format, 'cargo-text');
  assert.equal(ct.total_wall_ms, 285000);
  assert.equal(ct.passed, 2);
  assert.equal(ct.skipped, 1);
  assert.equal(ct.slowest_tests[0].name, 'tui::add_201_favorites');
});

test('computeTimingRisk and applyTimingRisk elevate slow non-JS suites like a 33m Rust run', () => {
  // Mirrors the real helm Rust run: 32m 50s wall, 62m worker (1.91x), 79% Pareto skew, 284s single test, static JS scan=25.
  const helmRustProfile = {
    format: 'cargo-text',
    total_wall_ms: 1_970_000,
    total_worker_ms: 3_720_000,
    parallelism_ratio: 1.91,
    files_count: 10,
    tests_total: 6621,
    passed: 6621,
    failed: 0,
    skipped: 0,
    p50_file_ms: 25_000,
    p95_file_ms: 734_000,
    max_file_ms: 734_000,
    pareto_top10_pct_share: 79,
    slowest_tests: [{ file: 'crates/helm-tui/src/lib.rs', name: 'adds_201_favorites', duration_ms: 284_000, status: 'passed' }],
  };
  const tr = computeTimingRisk(helmRustProfile);
  assert.ok(tr && tr.score >= 75, `expected high timing risk, got ${tr?.score}`);

  const blended = applyTimingRisk({ risk: { score: 25, band: 'low' } }, helmRustProfile);
  assert.equal(blended.risk.score_basis, 'static+timing');
  assert.equal(blended.risk.static_score, 25);
  assert.ok(blended.risk.score >= 60, `expected blended risk >= 60, got ${blended.risk.score}`);
  assert.ok(blended.risk.band === 'high' || blended.risk.band === 'critical');

  // Fast healthy suite stays low.
  const fastProfile = {
    format: 'cargo-text',
    total_wall_ms: 8_000,
    total_worker_ms: 28_000,
    parallelism_ratio: 3.5,
    files_count: 6,
    tests_total: 120,
    passed: 120,
    failed: 0,
    skipped: 0,
    p50_file_ms: 900,
    p95_file_ms: 2_000,
    max_file_ms: 2_000,
    pareto_top10_pct_share: 30,
    slowest_tests: [{ file: 'src/lib.rs', name: 'fast', duration_ms: 120, status: 'passed' }],
  };
  const fastBlended = applyTimingRisk({ risk: { score: 15, band: 'low' } }, fastProfile);
  assert.ok(fastBlended.risk.score <= 25);
});

test('discoverTestAreas and scanTestSpeed discover Rust inline #[cfg(test)] modules and cargo hints', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-opt-rust-'));
  try {
    fs.mkdirSync(path.join(dir, 'crates', 'core', 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'Cargo.toml'), '[workspace]\nmembers = ["crates/*"]\n');
    fs.writeFileSync(path.join(dir, 'crates', 'core', 'Cargo.toml'), '[package]\nname = "core"\n');
    fs.writeFileSync(
      path.join(dir, 'crates', 'core', 'src', 'sftp.rs'),
      [
        'pub fn connect() {}',
        '#[cfg(test)]',
        'mod tests {',
        '    #[tokio::test]',
        '    async fn retry_waits() {',
        '        tokio::time::sleep(std::time::Duration::from_secs(10)).await;',
        '        let _ = std::process::Command::new("ssh").status();',
        '    }',
        '}',
      ].join('\n'),
    );

    const discovered = discoverTestAreas(dir);
    const core = discovered.areas.find((a) => a.id === 'crates-core');
    assert.ok(core, 'inline Rust test crate should be discovered');
    assert.ok(core.runners.includes('cargo'));
    assert.match(core.timing_command_hint ?? '', /cargo nextest|cargo test/);

    const scan = scanTestSpeed(dir, resolveTestAreaSelection(discovered, 'crates-core'));
    assert.equal(scan.test_files_scanned, 1);
    assert.equal(scan.bottlenecks.sleep_or_timer_files.length, 1);
    assert.equal(scan.bottlenecks.spawn_sync_unit_files.length, 1);
    assert.ok(scan.config_findings.some((f) => f.id === 'cfg-cargo-unopt-deps'));
    assert.ok(scan.setup_traps.some((t) => t.pattern === 'rust_tokio_sleep_unpaused'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Layer 2 rule packs detect Rust Cargo/nextest, Go t.Parallel, and pytest xdist/fixture traps', () => {
  // 1. Rust workspace with fragmented tests/*.rs, --test-threads=1, #[serial], and russh
  const rustDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-opt-l2-rust-'));
  try {
    fs.mkdirSync(path.join(rustDir, '.cargo'), { recursive: true });
    fs.mkdirSync(path.join(rustDir, 'tests'), { recursive: true });
    fs.writeFileSync(rustDir + '/Cargo.toml', '[package]\nname = "demo"\n');
    fs.writeFileSync(path.join(rustDir, '.cargo', 'config.toml'), '[alias]\nt = "test -- --test-threads=1"\n');
    for (let i = 1; i <= 8; i += 1) {
      fs.writeFileSync(
        path.join(rustDir, 'tests', `int_${i}.rs`),
        i === 1
          ? '#[serial]\n#[test]\nfn ssh_check() { let _ = russh::server::Config::default(); }\n'
          : '#[test]\nfn ok() { assert_eq!(1, 1); }\n',
      );
    }

    const disc = discoverTestAreas(rustDir);
    const scan = scanTestSpeed(rustDir, resolveTestAreaSelection(disc, 'all'));
    const ids = scan.config_findings.map((f) => f.id);
    assert.ok(ids.includes('cfg-cargo-unopt-deps'));
    assert.ok(ids.includes('cfg-cargo-serial-threads'));
    assert.ok(ids.includes('cfg-cargo-fragmented-int-tests'));
    assert.ok(ids.includes('cfg-cargo-no-nextest'));
    assert.ok(scan.setup_traps.some((t) => t.pattern === 'rust_serial_test'));
    assert.equal(scan.bottlenecks.heavy_hash_files.length, 1);
    assert.ok(scan.risk.score > 40);

    // Adding [profile.dev.package."*"] opt-level = 2 clears cfg-cargo-unopt-deps
    fs.writeFileSync(
      path.join(rustDir, 'Cargo.toml'),
      '[package]\nname = "demo"\n\n[profile.dev.package."*"]\nopt-level = 2\n',
    );
    const afterScan = scanTestSpeed(rustDir, resolveTestAreaSelection(discoverTestAreas(rustDir), 'all'));
    assert.ok(!afterScan.config_findings.some((f) => f.id === 'cfg-cargo-unopt-deps'));
  } finally {
    fs.rmSync(rustDir, { recursive: true, force: true });
  }

  // 2. Go module missing t.Parallel()
  const goDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-opt-l2-go-'));
  try {
    fs.writeFileSync(path.join(goDir, 'go.mod'), 'module example.com/demo\n');
    for (let i = 1; i <= 5; i += 1) {
      fs.writeFileSync(
        path.join(goDir, `pkg${i}_test.go`),
        `package demo\nimport "testing"\nfunc TestA${i}(t *testing.T) {}\n`,
      );
    }
    const goScan = scanTestSpeed(goDir, resolveTestAreaSelection(discoverTestAreas(goDir), 'all'));
    assert.ok(goScan.config_findings.some((f) => f.id === 'cfg-go-missing-parallel'));
  } finally {
    fs.rmSync(goDir, { recursive: true, force: true });
  }

  // 3. Python pytest missing xdist + function-scoped heavy DB fixture in conftest.py
  const pyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-opt-l2-py-'));
  try {
    fs.mkdirSync(path.join(pyDir, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(pyDir, 'pyproject.toml'), '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n');
    fs.writeFileSync(
      path.join(pyDir, 'conftest.py'),
      'import pytest\n@pytest.fixture\ndef db_session():\n    engine = create_app()\n    return engine\n',
    );
    for (let i = 1; i <= 8; i += 1) {
      fs.writeFileSync(path.join(pyDir, 'tests', `test_mod_${i}.py`), 'def test_ok():\n    assert True\n');
    }
    const pyScan = scanTestSpeed(pyDir, resolveTestAreaSelection(discoverTestAreas(pyDir), 'all'));
    assert.ok(pyScan.config_findings.some((f) => f.id === 'cfg-pytest-no-xdist'));
    assert.ok(pyScan.setup_traps.some((t) => t.pattern === 'pytest_function_scope_heavy_fixture'));
  } finally {
    fs.rmSync(pyDir, { recursive: true, force: true });
  }
});
