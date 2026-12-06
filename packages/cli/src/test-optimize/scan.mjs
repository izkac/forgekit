#!/usr/bin/env node
/**
 * Deterministic static slowness & configuration audit for `test-optimize`.
 *
 * Scans runner configs, setup/harness files, and test files for the real-world
 * patterns that make test suites take hours instead of minutes:
 *   - Runner/worker/memory traps (`--runInBand`, low `workerIdleMemoryLimit`,
 *     uncapped `vmForks`/`jsdom` without `vmMemoryLimit`, `ts-jest`, `verbose: true`)
 *   - Pure tests trapped in heavy DB or DOM projects (no DB/DOM imports)
 *   - Heavy global `afterEach` / setup hooks (`importActual`, all-collection `deleteMany`,
 *     hot-path `readFileSync`, un-dropped per-file DBs)
 *   - Heavy icon / barrel imports (`@heroicons/react`, `lucide-react`, `lowlight`, route barrels)
 *   - Artificial waits & CPU sinks (`setTimeout`/`sleep`, `userEvent.setup()` without
 *     `delay: null`, `spawnSync` in unit tests, real `bcrypt`/`argon2`, repeated `new ESLint()`)
 *
 * Also builds a deterministic **stratified benchmark sample** (up to 20 files)
 * so agents can A/B benchmark optimizations in 30–60s instead of waiting hours.
 *
 * Usage:
 *   test-optimize scan [--area <id|all>] [--cwd <dir>] [--json]
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { SOURCE_EXTENSIONS, classifyFile, listRepoFiles, splitRustInlineTests } from '../debloat/classify.mjs';
import { countFileLines } from '../debloat/loc.mjs';
import { clampScore, scoreBand } from '../debloat/metrics.mjs';
import { discoverTestAreas, resolveTestAreaSelection } from './areas.mjs';
import { parseTimingReport } from './profile.mjs';
import { applyTimingRisk } from './lib.mjs';

const DOM_OR_UI_RE =
  /@testing-library\/|react-dom|jsdom|happy-dom|\bdocument\.|\bwindow\.|\blocalStorage\b|\bsessionStorage\b|\brender\s*\(|\.tsx$|\.jsx$/;
const DB_OR_NET_RE =
  /\bmongoose\b|\bmongodb\b|\bprisma\b|\btypeorm\b|\bsequelize\b|\bknex\b|\bsupertest\b|\bexpress\b|\bfastify\b|\bpg\b|\bmysql\b|\bredis\b|\bioredis\b|\bcreateServer\b|\bapp\.listen\b|routes\/|models\//i;
const HEAVY_ICON_OR_GRAMMAR_RE =
  /@heroicons\/react|lucide-react|react-icons|@mui\/icons-material|lowlight|highlight\.js/g;
const BARREL_ROUTE_OR_MODEL_RE =
  /(?:require\(|from\s+)['"][^'"]*(?:\/routes(?:\/index)?|\/models(?:\/index)?|\/app)['"]/g;
const SLEEP_RE =
  /\b(?:setTimeout\s*\(|sleep\s*\(|time\.sleep\s*\(|time\.Sleep\s*\(|Thread\.[Ss]leep\s*\(|thread::sleep\s*\(|tokio::time::sleep\s*\(|asyncio\.sleep\s*\()/g;
const USER_EVENT_SETUP_RE = /userEvent\.setup\s*\(([^)]*)\)/g;
const SPAWN_SYNC_RE = /\b(?:spawnSync|execSync|execFileSync|Command::new|exec\.Command|subprocess\.(?:run|Popen|check_output))\s*\(/g;
const HEAVY_HASH_RE =
  /\b(?:bcrypt|bcryptjs|argon2)\.(?:hash|hashSync|genSalt)|\b(?:argon2|bcrypt|pbkdf2|russh|ssh2|rsa)::/g;
const HEAVY_INSTANCE_RE =
  /\bnew\s+(?:ESLint|MongoMemoryServer|MongoMemoryReplSet)\s*\(|\b(?:russh::server|TcpListener::bind|SqliteConnection::open|PgPool::connect)\b/g;

/**
 * Parse memory size strings like `"512MB"`, `"1536MB"`, `"1GB"` to MB.
 * @param {string} str
 * @returns {number | null}
 */
function parseMemoryMb(str) {
  const m = String(str).match(/(\d+(?:\.\d+)?)\s*(mb|gb|m|g)/i);
  if (!m) return null;
  const val = Number.parseFloat(m[1]);
  return /^g/i.test(m[2]) ? Math.round(val * 1024) : Math.round(val);
}

/**
 * Audit runner config files in the selected area(s) for known slowness traps
 * across JS/TS (Jest, Vitest, Playwright), Rust (Cargo / nextest), Python (pytest), and Go.
 * @param {string} repoRoot
 * @param {string[]} configFiles
 * @param {string[]} areaPaths
 * @param {{ runners?: string[], files?: string[] }} [ctx]
 */
export function inspectRunnerConfigs(repoRoot, configFiles, areaPaths, ctx = {}) {
  /** @type {Array<{ id: string, severity: 'high' | 'medium' | 'low', file: string, title: string, detail: string, recommendation: string }>} */
  const findings = [];
  let hasJsdomDefault = false;
  let hasNodeProject = false;
  let hasPureProject = false;

  const runners = ctx.runners ?? [];
  const selectedFiles = ctx.files ?? [];

  const pkgFiles = [...new Set(['.', ...areaPaths])]
    .map((p) => (p === '.' ? 'package.json' : `${p}/package.json`))
    .filter((rel) => fs.existsSync(path.join(repoRoot, ...rel.split('/'))));

  // Always include root Cargo.toml / .cargo/config.toml / .config/nextest.toml for Cargo suites
  // because `[profile.dev.package."*"]` lives in the workspace root Cargo.toml.
  const extraRustConfigs = runners.includes('cargo')
    ? ['Cargo.toml', '.cargo/config.toml', '.config/nextest.toml'].filter((rel) =>
        fs.existsSync(path.join(repoRoot, ...rel.split('/'))),
      )
    : [];

  const extraPyConfigs = runners.includes('pytest')
    ? ['pyproject.toml', 'pytest.ini', ...areaPaths.map((p) => `${p}/pyproject.toml`), ...areaPaths.map((p) => `${p}/pytest.ini`)]
        .map((r) => r.replace(/^\.\//, ''))
        .filter((rel) => fs.existsSync(path.join(repoRoot, ...rel.split('/'))))
    : [];

  const filesToInspect = [...new Set([...configFiles, ...pkgFiles, ...extraRustConfigs, ...extraPyConfigs])];

  let cargoRootChecked = false;
  let hasCargoDepOptLevel = false;
  let hasNextestConfig = false;
  let hasPytestXdist = false;
  let pytestConfigRel = null;

  for (const rel of filesToInspect) {
    const full = path.join(repoRoot, ...rel.split('/'));
    if (!fs.existsSync(full)) continue;
    let raw;
    try {
      raw = fs.readFileSync(full, 'utf8');
    } catch {
      continue;
    }

    const base = path.posix.basename(rel).toLowerCase();
    const isJest = base.includes('jest') || (base === 'package.json' && /"jest"\s*:/.test(raw));
    const isVitest = base.includes('vitest');
    const isPlaywright = base.includes('playwright');
    const isCargoToml = base === 'cargo.toml';
    const isCargoConfig = rel.toLowerCase().endsWith('.cargo/config.toml');
    const isNextestConfig = base === 'nextest.toml';
    const isPytestConfig = base === 'pytest.ini' || (base === 'pyproject.toml' && /pytest/i.test(raw));

    // Serial execution flags
    if (/--runInBand|--workers[=\s]+1\b|maxWorkers\s*[:=]\s*['"]?1['"]?(?:\s|,|$)/m.test(raw)) {
      findings.push({
        id: 'cfg-serial',
        severity: 'high',
        file: rel,
        title: 'Test runner forced to serial execution (`--runInBand` / `maxWorkers: 1`)',
        detail: 'Running single-threaded leaves multi-core CPUs idle and scales wall time linearly with suite size.',
        recommendation: 'Enable parallel workers (e.g. `maxWorkers: 4` or `50%`) with worker-scoped DB/state isolation.',
      });
    }

    if (isCargoToml || isCargoConfig || isNextestConfig) {
      if (rel === 'Cargo.toml' || !cargoRootChecked) {
        if (rel === 'Cargo.toml') cargoRootChecked = true;
      }
      if (isNextestConfig) hasNextestConfig = true;
      if (
        /\[profile\.(?:dev|test)\.package\./i.test(raw) &&
        /opt-level\s*=\s*[123s]/i.test(raw)
      ) {
        hasCargoDepOptLevel = true;
      }
      if (/--test-threads(?:=|\s+)1\b|test-threads\s*=\s*1\b/.test(raw)) {
        findings.push({
          id: 'cfg-cargo-serial-threads',
          severity: 'high',
          file: rel,
          title: 'Cargo tests forced to single thread (`--test-threads=1`)',
          detail: 'Serializing all Rust tests in a binary leaves CPU cores idle and amplifies slow I/O or CPU tests.',
          recommendation: 'Isolate shared global state (env vars, temp dirs, process-wide locks) or use `cargo-nextest` for per-test process isolation instead of `--test-threads=1`.',
        });
      }
    }

    if (isPytestConfig) {
      pytestConfigRel = pytestConfigRel ?? rel;
      if (/(?:^|\s)-n(?:\s+|=)(?:auto|\d+)|pytest-xdist|\bxdist\b/i.test(raw)) {
        hasPytestXdist = true;
      }
    }

    if (isJest) {
      const memMatch = raw.match(/workerIdleMemoryLimit['"]?\s*[:=]\s*['"]([^'"]+)['"]/i);
      if (memMatch) {
        const mb = parseMemoryMb(memMatch[1]);
        if (mb !== null && mb <= 768) {
          findings.push({
            id: 'cfg-low-worker-mem',
            severity: 'high',
            file: rel,
            title: `Low Jest workerIdleMemoryLimit (${memMatch[1]})`,
            detail: 'Heavy test files routinely sit at 350–500 MB RSS; limits <= 768MB kill & respawn workers every 1–2 files, discarding V8 JIT and module caches.',
            recommendation: 'Benchmark raising `workerIdleMemoryLimit` (e.g. `1536MB`) alongside `maxWorkers: 4` on a 15–20 file sample.',
          });
        }
      }
      if (/ts-jest/.test(raw)) {
        findings.push({
          id: 'cfg-ts-jest',
          severity: 'medium',
          file: rel,
          title: 'Jest uses `ts-jest` transform',
          detail: '`ts-jest` runs full TypeScript compilation/typechecking inside workers.',
          recommendation: 'Switch to `@swc/jest` or `esbuild` transform (or set `isolatedModules: true`) and keep full typechecking in `tsc --noEmit`.',
        });
      }
      if (/verbose['"]?\s*:\s*true/.test(raw)) {
        findings.push({
          id: 'cfg-verbose',
          severity: 'low',
          file: rel,
          title: 'Jest `verbose: true` enabled',
          detail: 'Printing every test case adds noticeable terminal I/O overhead on suites with thousands of tests.',
          recommendation: 'Pass `--no-verbose` / `verbose: false` in full/CI runs.',
        });
      }
      if (/pure/i.test(raw) && /projects/.test(raw)) hasPureProject = true;
    }

    if (isVitest) {
      const usesJsdom = /environment\s*:\s*['"]jsdom['"]/.test(raw);
      const usesVmForks = /pool\s*:\s*['"]vmForks['"]|vmThreads/.test(raw);
      if (usesJsdom) hasJsdomDefault = true;
      if (/environment\s*:\s*['"]node['"]/.test(raw)) hasNodeProject = true;
      if ((usesVmForks || usesJsdom) && !/vmMemoryLimit/.test(raw)) {
        findings.push({
          id: 'cfg-vitest-vmmem',
          severity: 'high',
          file: rel,
          title: 'Vitest `vmForks`/`jsdom` has no `vmMemoryLimit` or `maxWorkers` cap',
          detail: 'Default worker counts + large VM recycle thresholds can exhaust RAM on large suites, triggering OS swap thrashing and timing flakes.',
          recommendation: 'Set explicit `maxWorkers` (e.g. 4–5 on 8-core boxes) and benchmark `vmMemoryLimit` (e.g. `1024MB`–`1536MB`) on a 40–60 file sample.',
        });
      }
      if (/fileParallelism\s*:\s*false/.test(raw)) {
        findings.push({
          id: 'cfg-vitest-serial',
          severity: 'high',
          file: rel,
          title: 'Vitest `fileParallelism: false` disables parallel file execution',
          detail: 'All test files execute sequentially.',
          recommendation: 'Isolate shared state and re-enable `fileParallelism: true` (or isolate only stateful files into a small serial project).',
        });
      }
    }

    if (isPlaywright && /fullyParallel\s*:\s*false|workers\s*:\s*1\b/.test(raw)) {
      findings.push({
        id: 'cfg-playwright-serial',
        severity: 'high',
        file: rel,
        title: 'Playwright configured for serial execution (`workers: 1` / `fullyParallel: false`)',
        detail: 'Browser E2E suites scale very poorly when limited to a single worker.',
        recommendation: 'Reuse storageState auth across workers and enable `fullyParallel: true` with worker-scoped test data.',
      });
    }
  }

  // Rust workspace/crate-level config checks
  if (runners.includes('cargo')) {
    const cargoTargetFile = fs.existsSync(path.join(repoRoot, 'Cargo.toml'))
      ? 'Cargo.toml'
      : filesToInspect.find((f) => f.toLowerCase().endsWith('cargo.toml')) ?? 'Cargo.toml';

    if (!hasCargoDepOptLevel) {
      findings.push({
        id: 'cfg-cargo-unopt-deps',
        severity: 'high',
        file: cargoTargetFile,
        title: 'Cargo test/dev dependencies compile unoptimized (`opt-level = 0`)',
        detail: 'Without `[profile.dev.package."*"] opt-level = 2` (or `[profile.test.package."*"]`), third-party crates like serde, TOML parsers, regex, SSH/crypto, and SQLite run 10–50x slower inside test builds.',
        recommendation: 'Add `[profile.dev.package."*"]` with `opt-level = 2` (or `opt-level = 3` for crypto/parsing deps) in workspace `Cargo.toml` and A/B benchmark.',
      });
    }

    const rustFiles = selectedFiles.filter((f) => f.endsWith('.rs'));
    if (rustFiles.length >= 8 && !hasNextestConfig) {
      findings.push({
        id: 'cfg-cargo-no-nextest',
        severity: 'medium',
        file: cargoTargetFile,
        title: 'No `cargo-nextest` config detected for multi-file Rust test suite',
        detail: '`cargo test` runs test binaries sequentially and shares one process per binary (magnifying global lock contention and hiding per-test timing).',
        recommendation: 'Adopt `cargo nextest` with `.config/nextest.toml` for per-test process isolation, cross-binary scheduling, and native JUnit XML timing reports.',
      });
    }

    // Count standalone `tests/*.rs` integration binaries per crate (each compiles & links a separate binary).
    /** @type {Map<string, number>} */
    const intBinsByCrate = new Map();
    for (const rel of rustFiles) {
      const m = rel.match(/^(.*?)(?:^|\/)tests\/[^/]+\.rs$/);
      if (m) {
        const crateRoot = m[1] || '.';
        intBinsByCrate.set(crateRoot, (intBinsByCrate.get(crateRoot) ?? 0) + 1);
      }
    }
    for (const [crateRoot, count] of intBinsByCrate.entries()) {
      if (count >= 4) {
        findings.push({
          id: 'cfg-cargo-fragmented-int-tests',
          severity: 'medium',
          file: crateRoot === '.' ? 'tests/' : `${crateRoot}/tests/`,
          title: `${count} separate Cargo integration test binaries in \`${crateRoot}/tests/*.rs\``,
          detail: 'Every top-level `.rs` file in `tests/` compiles and links as its own binary, multiplying link time and cold startup overhead.',
          recommendation: 'Consolidate related integration files into a single `tests/integration/main.rs` entry binary with submodules (`mod ...;`).',
        });
      }
    }
  }

  // Python pytest-xdist check
  if (runners.includes('pytest')) {
    const pyTests = selectedFiles.filter((f) => f.endsWith('.py'));
    if (pyTests.length >= 8 && !hasPytestXdist) {
      findings.push({
        id: 'cfg-pytest-no-xdist',
        severity: 'medium',
        file: pytestConfigRel ?? 'pyproject.toml',
        title: 'pytest has no parallel execution (`pytest-xdist` `-n auto`) configured',
        detail: `Found ${pyTests.length} Python test files without xdist worker parallelism in pytest config.`,
        recommendation: 'Install `pytest-xdist` and benchmark `pytest -n auto --dist worksteal` on a stratified sample.',
      });
    }
  }

  return {
    findings,
    hasJsdomDefault,
    hasNodeProject,
    hasPureProject,
  };
}

/**
 * Scan setup/harness files and test files in scope for static slowness bottlenecks.
 * @param {string} repoRoot
 * @param {{ areaId: string, label: string, files: string[], areaPaths: string[], runners: string[], configFiles: string[], timingHints: string[] }} selection
 */
export function scanTestSpeed(repoRoot, selection) {
  const cfgAudit = inspectRunnerConfigs(repoRoot, selection.configFiles, selection.areaPaths, {
    runners: selection.runners,
    files: selection.files,
  });

  let totalTestFiles = 0;
  let totalSloc = 0;
  let goTestFiles = 0;
  let goParallelFiles = 0;

  /** @type {Array<{ file: string, sloc: number, category: string }>} */
  const pureCandidates = [];
  /** @type {Array<{ file: string, count: number }>} */
  const sleepFiles = [];
  /** @type {Array<{ file: string, count: number }>} */
  const userEventDelayFiles = [];
  /** @type {Array<{ file: string, count: number }>} */
  const spawnSyncFiles = [];
  /** @type {Array<{ file: string, count: number }>} */
  const heavyIconFiles = [];
  /** @type {Array<{ file: string, count: number }>} */
  const barrelImportFiles = [];
  /** @type {Array<{ file: string, count: number }>} */
  const heavyHashFiles = [];
  /** @type {Array<{ file: string, count: number }>} */
  const heavyInstanceFiles = [];
  /** @type {Array<{ file: string, pattern: string, detail: string }>} */
  const setupTraps = [];

  /** @type {Array<{ file: string, sloc: number, category: string, isRunnable: boolean, isPure: boolean, isHeavy: boolean }>} */
  const fileIndex = [];

  for (const rel of selection.files) {
    const cls = classifyFile(rel);
    const isRustInlineHost = cls.kind === 'code' && cls.ext === '.rs';
    if (!SOURCE_EXTENSIONS.has(cls.ext)) continue;
    if (cls.kind !== 'tests' && !isRustInlineHost) continue;

    let content;
    let testCategory = cls.testCategory;
    try {
      const raw = fs.readFileSync(path.join(repoRoot, ...rel.split('/')), 'utf8');
      if (isRustInlineHost) {
        const split = splitRustInlineTests(raw);
        if (!split.hasInlineTests) continue;
        content = split.testContent;
        testCategory = 'unit_or_spec';
      } else {
        content = raw;
      }
    } catch {
      continue;
    }

    const sloc = countFileLines(content, cls.ext).sloc;
    totalTestFiles += 1;
    totalSloc += sloc;

    const isSetupOrHarness =
      testCategory === 'test_helper_or_config' ||
      /(?:^|\/)(?:setup|harness|teardown|globalSetup|testSetup)[^/]*\.[a-z]+$/i.test(rel);

    if (isSetupOrHarness) {
      if (/afterEach[\s\S]{0,400}importActual/.test(content)) {
        setupTraps.push({
          file: rel,
          pattern: 'afterEach_importActual',
          detail: 'Global `afterEach` calls `importActual(...)`, loading the module into every test file and running on every test case.',
        });
      }
      if (/Object\.values\([^)]*collections[^)]*\)[\s\S]{0,250}deleteMany|for\s*\([^)]*collections[\s\S]{0,250}deleteMany/i.test(content)) {
        setupTraps.push({
          file: rel,
          pattern: 'all_collections_cleanup',
          detail: 'Cleanup iterates over ALL registered collections instead of tracking dirty collections actually written during the test.',
        });
      }
      if (/beforeEach[\s\S]{0,300}(?:dropDatabase|migrate|seed|createConnection|MongoMemoryServer)/i.test(content)) {
        setupTraps.push({
          file: rel,
          pattern: 'heavy_beforeEach_db',
          detail: '`beforeEach` appears to recreate/migrate/seed a database per test case instead of per worker.',
        });
      }
      if (/readFileSync\([^)]*\)/.test(content) && /prototype|wrap|guard|assert/i.test(content)) {
        setupTraps.push({
          file: rel,
          pattern: 'hot_path_readFileSync',
          detail: 'Harness wrapper calls `readFileSync` on potentially hot-path operations; consider caching/throttling disk checks.',
        });
      }
      if (
        cls.ext === '.py' &&
        /@pytest\.fixture(?:\s*\(\s*\))?\s*\r?\n\s*(?:async\s+)?def\s+\w+[\s\S]{0,300}(?:create_app|migrate|seed|session|engine|client|server|database|db_)/i.test(
          content,
        )
      ) {
        setupTraps.push({
          file: rel,
          pattern: 'pytest_function_scope_heavy_fixture',
          detail: 'Default function-scoped `@pytest.fixture` appears to create/migrate/seed heavy DB or app resources before every single test.',
        });
      }
    }

    // Rust-specific test traps (apply to both standalone tests/*.rs and inline #[cfg(test)] modules)
    if (cls.ext === '.rs') {
      if (
        /#\[tokio::test(?:\s*\([^)]*\))?\]/.test(content) &&
        /\btokio::time::sleep\s*\(/.test(content) &&
        !/start_paused\s*=\s*true/.test(content)
      ) {
        setupTraps.push({
          file: rel,
          pattern: 'rust_tokio_sleep_unpaused',
          detail: '`tokio::time::sleep` runs in real wall-clock time without `#[tokio::test(start_paused = true)]`.',
        });
      }
      if (/#\[(?:serial_test::)?serial(?:\s*\(|\s*\])/.test(content)) {
        setupTraps.push({
          file: rel,
          pattern: 'rust_serial_test',
          detail: '`#[serial]` forces tests to run one-at-a-time instead of isolating state per test.',
        });
      }
    }

    // Go `t.Parallel()` adoption tracking
    if (cls.ext === '.go' && /_test\.go$/i.test(rel)) {
      goTestFiles += 1;
      if (/\bt\.Parallel\s*\(\s*\)/.test(content)) goParallelFiles += 1;
    }

    const sleeps = (content.match(SLEEP_RE) ?? []).length;
    if (sleeps > 0) sleepFiles.push({ file: rel, count: sleeps });

    let missingDelayNull = 0;
    for (const m of content.matchAll(USER_EVENT_SETUP_RE)) {
      if (!/delay\s*:\s*null/.test(m[1] ?? '')) missingDelayNull += 1;
    }
    if (missingDelayNull > 0) userEventDelayFiles.push({ file: rel, count: missingDelayNull });

    const spawns = (content.match(SPAWN_SYNC_RE) ?? []).length;
    if (spawns > 0 && testCategory === 'unit_or_spec') {
      spawnSyncFiles.push({ file: rel, count: spawns });
    }

    const heavyIcons = (content.match(HEAVY_ICON_OR_GRAMMAR_RE) ?? []).length;
    if (heavyIcons > 0) heavyIconFiles.push({ file: rel, count: heavyIcons });

    const barrels = (content.match(BARREL_ROUTE_OR_MODEL_RE) ?? []).length;
    if (barrels > 0) barrelImportFiles.push({ file: rel, count: barrels });

    const hashes = (content.match(HEAVY_HASH_RE) ?? []).length;
    if (hashes > 0) heavyHashFiles.push({ file: rel, count: hashes });

    const heavyInst = (content.match(HEAVY_INSTANCE_RE) ?? []).length;
    if (heavyInst > 0) heavyInstanceFiles.push({ file: rel, count: heavyInst });

    const touchesDom = DOM_OR_UI_RE.test(content) || /\.(tsx|jsx)$/.test(rel);
    const touchesDbOrNet = DB_OR_NET_RE.test(content) || barrels > 0;
    const isRunnableTest =
      !isSetupOrHarness &&
      (testCategory === 'unit_or_spec' || testCategory === 'integration_or_e2e');
    const isPure = isRunnableTest && !touchesDom && !touchesDbOrNet;
    if (isPure) {
      pureCandidates.push({ file: rel, sloc, category: testCategory ?? 'unit_or_spec' });
    }

    fileIndex.push({
      file: rel,
      sloc,
      category: testCategory ?? 'unit_or_spec',
      isRunnable: isRunnableTest,
      isPure,
      isHeavy: sloc >= 250 || barrels > 0 || sleeps > 0 || spawns > 0 || heavyIcons > 0,
    });
  }

  // Go suite-level parallelism check
  if (selection.runners.includes('go') && goTestFiles >= 5 && goParallelFiles / goTestFiles < 0.2) {
    cfgAudit.findings.push({
      id: 'cfg-go-missing-parallel',
      severity: 'medium',
      file: 'go.mod',
      title: `Low \`t.Parallel()\` adoption in Go tests (${goParallelFiles}/${goTestFiles} test files)`,
      detail: 'Go runs tests within each package sequentially unless they opt in with `t.Parallel()`.',
      recommendation: 'Add `t.Parallel()` to stateless tests and subtests (paired with `t.TempDir()` for isolated files) to unlock multi-core speedups within heavy packages.',
    });
  }

  // Risk score (0–100, lower = faster/healthier)
  const highCfg = cfgAudit.findings.filter((f) => f.severity === 'high').length;
  const medCfg = cfgAudit.findings.filter((f) => f.severity === 'medium').length;
  const lowCfg = cfgAudit.findings.filter((f) => f.severity === 'low').length;
  const rConfig = Math.min(100, highCfg * 35 + medCfg * 20 + lowCfg * 10);

  const rSetup = Math.min(
    100,
    setupTraps.length * 30 +
      Math.min(40, barrelImportFiles.length * 5) +
      Math.min(30, heavyInstanceFiles.length * 10),
  );

  const runnable = fileIndex.filter((f) => f.isRunnable);
  const pureShare = runnable.length > 0 ? pureCandidates.length / runnable.length : 0;
  const pureMisplacementPenalty =
    (cfgAudit.hasJsdomDefault && !cfgAudit.hasNodeProject) ||
    (selection.runners.includes('jest') && !cfgAudit.hasPureProject)
      ? Math.min(60, pureShare * 140)
      : 0;
  const rModules = Math.min(
    100,
    pureMisplacementPenalty +
      Math.min(45, heavyIconFiles.length * 8) +
      Math.min(35, barrelImportFiles.length * 4),
  );

  const rWaits = Math.min(
    100,
    sleepFiles.reduce((s, x) => s + x.count, 0) * 6 +
      userEventDelayFiles.length * 8 +
      spawnSyncFiles.length * 12 +
      heavyHashFiles.length * 15,
  );

  const hasJsRunner =
    selection.runners.length === 0 ||
    selection.runners.some((r) => ['jest', 'vitest', 'playwright', 'cypress', 'node:test'].includes(r));

  const riskScore =
    totalTestFiles === 0
      ? 0
      : hasJsRunner
        ? clampScore(rConfig * 0.25 + rSetup * 0.25 + rModules * 0.25 + rWaits * 0.25)
        : clampScore(rConfig * 0.4 + rSetup * 0.3 + rWaits * 0.3);

  // Build deterministic stratified benchmark sample (up to 20 files: heavy + mixed + pure)
  const heavySample = runnable
    .filter((f) => f.isHeavy)
    .sort((a, b) => b.sloc - a.sloc || a.file.localeCompare(b.file))
    .slice(0, 10);
  const heavySet = new Set(heavySample.map((f) => f.file));
  const pureSample = runnable
    .filter((f) => f.isPure && !heavySet.has(f.file))
    .sort((a, b) => b.sloc - a.sloc || a.file.localeCompare(b.file))
    .slice(0, 5);
  const taken = new Set([...heavySet, ...pureSample.map((f) => f.file)]);
  const midSample = runnable
    .filter((f) => !taken.has(f.file))
    .sort((a, b) => b.sloc - a.sloc || a.file.localeCompare(b.file))
    .slice(0, 5);

  const stratifiedSample = [...heavySample, ...midSample, ...pureSample].map((f) => f.file);

  const sortByCount = (arr) => [...arr].sort((a, b) => b.count - a.count || a.file.localeCompare(b.file));

  return {
    area: selection.areaId,
    area_label: selection.label,
    runners: selection.runners,
    config_files: selection.configFiles,
    timing_command_hints: selection.timingHints,
    test_files_scanned: totalTestFiles,
    test_sloc: totalSloc,
    risk: {
      score: riskScore,
      band: scoreBand(riskScore),
      factors: {
        runner_and_worker_config: clampScore(rConfig),
        setup_and_db_lifecycle: clampScore(rSetup),
        module_graph_and_env_split: clampScore(rModules),
        waits_subprocesses_and_cpu_sinks: clampScore(rWaits),
      },
    },
    config_findings: cfgAudit.findings,
    setup_traps: setupTraps,
    bottlenecks: {
      pure_test_candidates: {
        count: pureCandidates.length,
        share_pct: totalTestFiles > 0 ? Number((pureShare * 100).toFixed(1)) : 0,
        has_dedicated_fast_project: cfgAudit.hasNodeProject || cfgAudit.hasPureProject,
        sample_files: pureCandidates.slice(0, 15).map((c) => c.file),
      },
      heavy_icon_or_grammar_imports: sortByCount(heavyIconFiles).slice(0, 15),
      barrel_route_or_model_imports: sortByCount(barrelImportFiles).slice(0, 15),
      sleep_or_timer_files: sortByCount(sleepFiles).slice(0, 15),
      user_event_missing_delay_null: sortByCount(userEventDelayFiles).slice(0, 15),
      spawn_sync_unit_files: sortByCount(spawnSyncFiles).slice(0, 15),
      heavy_hash_files: sortByCount(heavyHashFiles).slice(0, 10),
      heavy_instance_files: sortByCount(heavyInstanceFiles).slice(0, 10),
    },
    stratified_sample: stratifiedSample,
  };
}

/**
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const opts = {
    area: 'all',
    timing: null,
    timingFormat: 'auto',
    cwd: process.cwd(),
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--area') opts.area = argv[++i];
    else if (arg === '--timing' || arg === '--profile') opts.timing = argv[++i];
    else if (arg === '--format') opts.timingFormat = argv[++i];
    else if (arg === '--cwd') opts.cwd = path.resolve(argv[++i]);
    else if (arg === '--json') opts.json = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

/**
 * @param {ReturnType<typeof parseArgs>} opts
 */
export function runScan(opts) {
  let timingProfile = null;
  if (opts.timing) {
    const timingPath = path.isAbsolute(opts.timing)
      ? opts.timing
      : path.resolve(opts.cwd, opts.timing);
    if (!fs.existsSync(timingPath)) {
      return { exitCode: 1, message: `Timing report not found: ${timingPath}` };
    }
    timingProfile = parseTimingReport(fs.readFileSync(timingPath, 'utf8'), {
      format: opts.timingFormat,
      repoRoot: opts.cwd,
    });
  }

  const allRepoFiles = listRepoFiles(opts.cwd);
  const discovered = discoverTestAreas(opts.cwd, { repoFiles: allRepoFiles });
  const selection = resolveTestAreaSelection(discovered, opts.area);
  const rawScan = scanTestSpeed(opts.cwd, selection);
  const result = timingProfile ? applyTimingRisk(rawScan, timingProfile) : rawScan;

  if (opts.json) {
    return { exitCode: 0, scan: result, message: JSON.stringify(result, null, 2) };
  }

  const b = result.bottlenecks;
  const riskDetail =
    typeof result.risk.timing_score === 'number'
      ? ` [static=${result.risk.static_score}, timing=${result.risk.timing_score}]`
      : '';
  const lines = [
    `Test Optimize scan — area=${result.area} (${result.area_label}), runners=${result.runners.join(',') || 'unknown'}`,
    `  Speed risk score:         ${result.risk.score}/100 (${result.risk.band})${riskDetail} — lower is healthier`,
    `  Test files scanned:       ${result.test_files_scanned} (${result.test_sloc.toLocaleString('en-US')} SLOC)`,
    `  Runner config findings:   ${result.config_findings.length}`,
    `  Setup/harness traps:      ${result.setup_traps.length}`,
    `  Pure-test candidates:     ${b.pure_test_candidates.count} (${b.pure_test_candidates.share_pct}% of suite; fast project=${b.pure_test_candidates.has_dedicated_fast_project ? 'yes' : 'no'})`,
    `  Heavy barrels / icons:    barrels=${b.barrel_route_or_model_imports.length}, icons/grammars=${b.heavy_icon_or_grammar_imports.length}`,
    `  Waits / delays / spawns:  sleeps=${b.sleep_or_timer_files.length}, userEvent=${b.user_event_missing_delay_null.length}, spawns=${b.spawn_sync_unit_files.length}`,
    `  Stratified sample:        ${result.stratified_sample.length} file(s) ready for fast A/B benchmarking`,
  ];

  return { exitCode: 0, scan: result, message: lines.join('\n') };
}

function printHelp() {
  console.log(`Usage: test-optimize scan [options]

Run deterministic static slowness & runner-config audit and build a
stratified benchmark sample. Pass --timing <path> to blend measured
timing risk into the score (recommended for Rust, Go, Python, JVM, etc.).

Options:
  --area <id|all>    Test area ID from \`test-optimize areas\` (default: all)
  --timing <path>    Optional timing report to blend into speed risk score
  --format <fmt>     auto|jest|vitest|playwright|junit|go-json|cargo-json|cargo-text
  --cwd <path>       Repository root (default: cwd)
  --json             Machine-readable JSON output
  -h, --help         Show this help
`);
}

function main() {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      printHelp();
      process.exit(0);
    }
    const result = runScan(opts);
    console.log(result.message);
    process.exit(result.exitCode);
  } catch (err) {
    console.error(/** @type {Error} */ (err).message);
    process.exit(1);
  }
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  main();
}
