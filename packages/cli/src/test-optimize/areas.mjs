#!/usr/bin/env node
/**
 * Discover test areas/modules and detect the test runner(s) and config files
 * per area for `test-optimize`.
 *
 * Usage:
 *   test-optimize areas [--cwd <dir>] [--json]
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { discoverAreas, resolveAreaSelection } from '../debloat/areas.mjs';
import { toPosix } from '../debloat/classify.mjs';

const RUNNER_CONFIG_PATTERNS = [
  { runner: 'jest', regex: /^jest\.config\.(js|cjs|mjs|ts|json)$/i },
  { runner: 'vitest', regex: /^vitest\.config\.(js|cjs|mjs|ts|mts)$/i },
  { runner: 'playwright', regex: /^playwright\.config\.(js|cjs|mjs|ts)$/i },
  { runner: 'cypress', regex: /^cypress\.config\.(js|cjs|mjs|ts)$/i },
  { runner: 'pytest', regex: /^(pytest\.ini|conftest\.py)$/i },
];

/**
 * @param {string} p
 * @returns {Record<string, any> | null}
 */
function readJsonSafe(p) {
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Detect test runners and runner config paths inside one area directory.
 * @param {string} repoRoot
 * @param {string} areaRelPath
 */
export function detectAreaRunners(repoRoot, areaRelPath) {
  const dir = areaRelPath === '.' ? repoRoot : path.join(repoRoot, ...areaRelPath.split('/'));
  /** @type {Set<string>} */
  const runners = new Set();
  /** @type {string[]} */
  const configFiles = [];

  if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      for (const pat of RUNNER_CONFIG_PATTERNS) {
        if (pat.regex.test(entry.name)) {
          runners.add(pat.runner);
          configFiles.push(
            areaRelPath === '.' ? entry.name : toPosix(path.posix.join(areaRelPath, entry.name)),
          );
        }
      }
    }
  }

  const pkgPath = path.join(dir, 'package.json');
  const pkg = readJsonSafe(pkgPath);
  if (pkg) {
    const allDeps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
    const testScript = String(pkg.scripts?.test ?? '');
    if (pkg.jest || allDeps.jest || /\bjest\b/.test(testScript)) {
      runners.add('jest');
      if (pkg.jest) {
        configFiles.push(areaRelPath === '.' ? 'package.json' : `${areaRelPath}/package.json`);
      }
    }
    if (allDeps.vitest || /\bvitest\b/.test(testScript)) runners.add('vitest');
    if (allDeps['@playwright/test'] || allDeps.playwright || /\bplaywright\b/.test(testScript)) {
      runners.add('playwright');
    }
    if (allDeps.cypress || /\bcypress\b/.test(testScript)) runners.add('cypress');
    if (/node\s+--test|run-tests\.mjs/.test(testScript)) runners.add('node:test');
  }

  if (fs.existsSync(path.join(dir, 'pyproject.toml'))) {
    const raw = fs.readFileSync(path.join(dir, 'pyproject.toml'), 'utf8');
    if (/pytest/i.test(raw)) {
      runners.add('pytest');
      configFiles.push(areaRelPath === '.' ? 'pyproject.toml' : `${areaRelPath}/pyproject.toml`);
    }
  }
  if (fs.existsSync(path.join(dir, 'go.mod'))) {
    runners.add('go');
    configFiles.push(areaRelPath === '.' ? 'go.mod' : `${areaRelPath}/go.mod`);
  }
  if (fs.existsSync(path.join(dir, 'Cargo.toml'))) {
    runners.add('cargo');
    configFiles.push(areaRelPath === '.' ? 'Cargo.toml' : `${areaRelPath}/Cargo.toml`);
  }
  if (fs.existsSync(path.join(dir, '.cargo', 'config.toml'))) {
    runners.add('cargo');
    configFiles.push(areaRelPath === '.' ? '.cargo/config.toml' : `${areaRelPath}/.cargo/config.toml`);
  }
  if (fs.existsSync(path.join(dir, '.config', 'nextest.toml'))) {
    runners.add('cargo');
    configFiles.push(areaRelPath === '.' ? '.config/nextest.toml' : `${areaRelPath}/.config/nextest.toml`);
  }
  if (fs.existsSync(path.join(dir, 'pom.xml'))) {
    runners.add('maven');
    configFiles.push(areaRelPath === '.' ? 'pom.xml' : `${areaRelPath}/pom.xml`);
  }
  if (fs.existsSync(path.join(dir, 'build.gradle')) || fs.existsSync(path.join(dir, 'build.gradle.kts'))) {
    runners.add('gradle');
    const gf = fs.existsSync(path.join(dir, 'build.gradle.kts')) ? 'build.gradle.kts' : 'build.gradle';
    configFiles.push(areaRelPath === '.' ? gf : `${areaRelPath}/${gf}`);
  }

  const runnerList = [...runners].sort();
  return {
    runners: runnerList,
    config_files: [...new Set(configFiles)].sort(),
    timing_command_hint: suggestTimingHint(runnerList, areaRelPath),
  };
}

/**
 * Suggest a runner command flag for emitting machine-readable timing JSON/XML.
 * @param {string[]} runners
 * @param {string} areaRelPath
 * @returns {string | null}
 */
function suggestTimingHint(runners, areaRelPath) {
  const prefix = areaRelPath === '.' ? '' : ` (in ${areaRelPath})`;
  if (runners.includes('jest')) {
    return `npx jest --json --outputFile=.test-optimize/timing.json <sample-files>${prefix}`;
  }
  if (runners.includes('vitest')) {
    return `npx vitest run --reporter=json --outputFile=.test-optimize/timing.json <sample-files>${prefix}`;
  }
  if (runners.includes('playwright')) {
    return `npx playwright test --reporter=json <sample-files> > .test-optimize/timing.json${prefix}`;
  }
  if (runners.includes('pytest')) {
    return `pytest --junitxml=.test-optimize/timing.xml --durations=20 <sample-files>${prefix}`;
  }
  if (runners.includes('node:test')) {
    return `node --test --test-reporter=junit --test-reporter-destination=.test-optimize/timing.xml <sample-files>${prefix}`;
  }
  if (runners.includes('cargo')) {
    return `cargo nextest run --profile ci (JUnit XML) or cargo test -- --report-time > .test-optimize/timing.txt${prefix}`;
  }
  if (runners.includes('go')) {
    return `go test -json ./... > .test-optimize/timing.json${prefix}`;
  }
  if (runners.includes('maven')) {
    return `mvn test (parse target/surefire-reports/TEST-*.xml via --format junit)${prefix}`;
  }
  if (runners.includes('gradle')) {
    return `./gradlew test (parse build/test-results/test/TEST-*.xml via --format junit)${prefix}`;
  }
  return null;
}

/**
 * Discover test areas enriched with runner & config metadata.
 * @param {string} repoRoot
 * @param {{ repoFiles?: string[] }} [opts]
 */
export function discoverTestAreas(repoRoot, opts = {}) {
  const base = discoverAreas(repoRoot, 'tests', opts);
  const rootMeta = detectAreaRunners(repoRoot, '.');

  const areas = base.areas.map((a) => {
    const meta = detectAreaRunners(repoRoot, a.path);
    const runners = meta.runners.length > 0 ? meta.runners : rootMeta.runners;
    const configFiles =
      meta.config_files.length > 0
        ? meta.config_files
        : a.path === '.'
          ? rootMeta.config_files
          : [];
    return {
      ...a,
      runners,
      config_files: configFiles,
      timing_command_hint: meta.timing_command_hint ?? rootMeta.timing_command_hint,
    };
  });

  return {
    multiple_areas: areas.length > 1,
    total_files: base.total_files,
    total_sloc: base.total_sloc,
    areas,
  };
}

/**
 * Resolve `--area` (`all` or one area ID/path) over discovered test areas.
 * @param {ReturnType<typeof discoverTestAreas>} discovered
 * @param {string | null | undefined} requestedArea
 */
export function resolveTestAreaSelection(discovered, requestedArea) {
  const sel = resolveAreaSelection(
    /** @type {any} */ ({ ...discovered, target: 'tests' }),
    requestedArea,
  );
  const matched =
    sel.areaId === 'all'
      ? discovered.areas
      : discovered.areas.filter((a) => a.id === sel.areaId);
  return {
    ...sel,
    runners: [...new Set(matched.flatMap((a) => a.runners))].sort(),
    configFiles: [...new Set(matched.flatMap((a) => a.config_files))].sort(),
    timingHints: [...new Set(matched.map((a) => a.timing_command_hint).filter(Boolean))],
  };
}

/**
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const opts = { cwd: process.cwd(), json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--cwd') opts.cwd = path.resolve(argv[++i]);
    else if (arg === '--json') opts.json = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

/**
 * @param {ReturnType<typeof parseArgs>} opts
 */
export function runAreas(opts) {
  const discovered = discoverTestAreas(opts.cwd);
  const publicView = {
    multiple_areas: discovered.multiple_areas,
    total_files: discovered.total_files,
    total_sloc: discovered.total_sloc,
    areas: discovered.areas.map(({ files: _files, ...rest }) => rest),
  };

  if (opts.json) {
    return { exitCode: 0, data: publicView, message: JSON.stringify(publicView, null, 2) };
  }

  const lines = [
    `Discovered test areas (${discovered.areas.length} area(s), ${discovered.total_files} test file(s), ${discovered.total_sloc} SLOC):`,
    '',
  ];
  if (discovered.areas.length === 0) {
    lines.push('  (no test files found)');
  } else {
    for (const a of discovered.areas) {
      const runners = a.runners.length ? a.runners.join(',') : 'unknown';
      lines.push(
        `  ${a.id.padEnd(26)} ${a.path.padEnd(24)} ${String(a.file_count).padStart(5)} files  ${String(a.sloc).padStart(7)} SLOC  runners=${runners}`,
      );
    }
    if (discovered.multiple_areas) {
      lines.push('');
      lines.push('Multiple test areas found — ask the user whether to run for `all` or one area ID above.');
    }
  }

  return { exitCode: 0, data: publicView, message: lines.join('\n') };
}

function printHelp() {
  console.log(`Usage: test-optimize areas [options]

Auto-discover test areas/modules and their detected test runners.

Options:
  --cwd <path>    Repository root (default: cwd)
  --json          Machine-readable JSON output
  -h, --help      Show this help
`);
}

function main() {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      printHelp();
      process.exit(0);
    }
    const result = runAreas(opts);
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
