#!/usr/bin/env node
/**
 * Signals pre-flight for `debloat`:
 *   1. Plans baseline & post-clean verification commands (typecheck, lint, test,
 *      build) for the chosen target & area(s) so `clean` can prove zero regressions.
 *   2. Detects optional static analysis / dead-code tools already installed in
 *      the target repo (`knip`, `depcheck`, `ts-prune`, `jscpd`, `madge`, etc.)
 *      that `analyze` can run for deeper grounding without requiring extra deps.
 *
 * Usage:
 *   debloat signals --target <tests|code> [--area <id|all>] [--cwd <dir>] [--json]
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadWorkspaces } from '../lib/workspaces.mjs';
import { assertTarget } from './classify.mjs';
import { discoverAreas, resolveAreaSelection } from './areas.mjs';

const OPTIONAL_NODE_TOOLS = [
  { name: 'knip', cmd: 'npx knip --no-progress', targets: ['code', 'tests'], purpose: 'Unused files, exports, and dependencies' },
  { name: 'depcheck', cmd: 'npx depcheck', targets: ['code', 'tests'], purpose: 'Unused package.json dependencies' },
  { name: 'ts-prune', cmd: 'npx ts-prune', targets: ['code'], purpose: 'Unused TypeScript exports' },
  { name: 'jscpd', cmd: 'npx jscpd --silent', targets: ['code', 'tests'], purpose: 'Copy/paste duplicate code detection' },
  { name: 'madge', cmd: 'npx madge --circular .', targets: ['code'], purpose: 'Circular dependency & orphan module detection' },
];

const OPTIONAL_POLYGLOT_TOOLS = [
  // Rust
  { ecosystem: 'rust', bin: 'cargo', name: 'cargo-clippy', cmd: 'cargo clippy --all-targets -- -W dead_code -W clippy::cognitive_complexity', targets: ['code', 'tests'], purpose: 'Dead code, unused imports, and complexity lints (built into Rust toolchain)' },
  { ecosystem: 'rust', bin: 'cargo-machete', name: 'cargo-machete', cmd: 'cargo machete', targets: ['code', 'tests'], purpose: 'Unused Cargo.toml dependencies' },
  { ecosystem: 'rust', bin: 'cargo-udeps', name: 'cargo-udeps', cmd: 'cargo +nightly udeps --all-targets', targets: ['code', 'tests'], purpose: 'Unused Cargo.toml dependencies (compiler-backed)' },
  { ecosystem: 'rust', bin: 'cargo-bloat', name: 'cargo-bloat', cmd: 'cargo bloat --release --crates', targets: ['code'], purpose: 'Crate and function binary-size breakdown' },
  // Go
  { ecosystem: 'go', bin: 'staticcheck', name: 'staticcheck', cmd: 'staticcheck ./...', targets: ['code', 'tests'], purpose: 'Unused symbols, simplifications, and static checks' },
  { ecosystem: 'go', bin: 'deadcode', name: 'deadcode', cmd: 'deadcode ./...', targets: ['code'], purpose: 'Unreachable Go functions' },
  // Python
  { ecosystem: 'python', bin: 'ruff', name: 'ruff', cmd: 'ruff check --select F401,F841,C901 .', targets: ['code', 'tests'], purpose: 'Unused imports/locals and cyclomatic complexity' },
  { ecosystem: 'python', bin: 'vulture', name: 'vulture', cmd: 'vulture .', targets: ['code', 'tests'], purpose: 'Dead Python functions, classes, and variables' },
  { ecosystem: 'python', bin: 'radon', name: 'radon', cmd: 'radon cc -s -n C .', targets: ['code'], purpose: 'Cyclomatic complexity hotspots' },
];

/**
 * Check whether an executable exists on PATH (zero-spawn, cross-platform).
 * @param {string} binName
 * @param {string} [pathEnv]
 * @returns {boolean}
 */
export function hasExecutableOnPath(binName, pathEnv = process.env.PATH ?? '') {
  if (!binName || !pathEnv) return false;
  const exts = process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : [''];
  for (const rawDir of pathEnv.split(path.delimiter)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
    if (!dir) continue;
    for (const ext of exts) {
      try {
        if (fs.existsSync(path.join(dir, `${binName}${ext}`))) return true;
      } catch {
        /* ignore unreadable PATH entry */
      }
    }
  }
  return false;
}

/**
 * Check whether any manifest filename exists at repo root or inside any selected area dir.
 * @param {string} repoRoot
 * @param {string[]} areaPaths
 * @param {string[]} filenames
 * @returns {boolean}
 */
function hasManifestInScope(repoRoot, areaPaths, filenames) {
  const dirs = [...new Set(['.', ...areaPaths])];
  for (const rel of dirs) {
    const dir = rel === '.' ? repoRoot : path.join(repoRoot, ...rel.split('/'));
    for (const file of filenames) {
      if (fs.existsSync(path.join(dir, file))) return true;
    }
  }
  return false;
}

/**
 * @param {string} pkgPath
 * @returns {Record<string, unknown> | null}
 */
function readJson(pkgPath) {
  if (!fs.existsSync(pkgPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Plan verification commands and optional analyzer commands for a scoped area.
 * @param {string} repoRoot
 * @param {'tests' | 'code'} target
 * @param {string | null} [requestedArea]
 * @param {{ pathEnv?: string }} [opts]
 */
export function planSignals(repoRoot, target, requestedArea = 'all', opts = {}) {
  const validTarget = assertTarget(target);
  const discovered = discoverAreas(repoRoot, validTarget);
  const selection = resolveAreaSelection(discovered, requestedArea);
  const pathEnv = opts.pathEnv ?? process.env.PATH ?? '';

  /** @type {string[]} */
  const verifyCommands = [];
  const addCmd = (c) => {
    if (c && !verifyCommands.includes(c)) verifyCommands.push(c);
  };

  let workspaces = [];
  try {
    workspaces = loadWorkspaces(repoRoot);
  } catch {
    /* non-JS or no workspaces */
  }

  const rootPkg = readJson(path.join(repoRoot, 'package.json'));
  const rootScripts = /** @type {Record<string, string>} */ (rootPkg?.scripts ?? {});

  // Match workspaces inside the selected area(s).
  const matchedWorkspaces = workspaces.filter((ws) =>
    selection.areaId === 'all'
      ? true
      : selection.areaPaths.some((p) => p === ws.dir || ws.dir.startsWith(`${p}/`) || p.startsWith(`${ws.dir}/`)),
  );

  const scriptOrder = ['typecheck', 'check-types', 'lint', 'test', 'build'];
  for (const ws of matchedWorkspaces) {
    for (const key of scriptOrder) {
      if (ws.scripts?.[key]) {
        addCmd(`npm run ${key} --workspace=${ws.name}`);
      }
    }
  }

  // Always include root scripts when no workspace scripts matched or when `all` / `root` is in scope.
  if (verifyCommands.length === 0 || selection.areaId === 'all' || selection.areaPaths.includes('.')) {
    for (const key of scriptOrder) {
      if (rootScripts[key]) {
        addCmd(`npm run ${key}`);
      }
    }
  }

  // Non-Node verification command hints (root or selected area).
  const hasRust = hasManifestInScope(repoRoot, selection.areaPaths, ['Cargo.toml']);
  const hasGo = hasManifestInScope(repoRoot, selection.areaPaths, ['go.mod']);
  const hasPython = hasManifestInScope(repoRoot, selection.areaPaths, [
    'pyproject.toml',
    'pytest.ini',
    'requirements.txt',
  ]);
  const hasMaven = hasManifestInScope(repoRoot, selection.areaPaths, ['pom.xml']);
  const hasGradle = hasManifestInScope(repoRoot, selection.areaPaths, ['build.gradle', 'build.gradle.kts']);
  const hasRuby = hasManifestInScope(repoRoot, selection.areaPaths, ['Gemfile']);

  if (hasRust) {
    addCmd('cargo test');
    addCmd('cargo clippy --all-targets');
  }
  if (hasGo) {
    addCmd('go test ./...');
    addCmd('go vet ./...');
  }
  if (hasPython) {
    addCmd('pytest');
  }
  if (hasMaven) {
    addCmd('mvn test');
  }
  if (hasGradle) {
    addCmd('./gradlew test');
  }
  if (hasRuby) {
    addCmd('bundle exec rspec');
  }

  // Detect optional JS analyzers installed in node_modules/.bin or package.json.
  const allDeclaredDeps = new Set([
    ...Object.keys(/** @type {Record<string, string>} */ (rootPkg?.dependencies ?? {})),
    ...Object.keys(/** @type {Record<string, string>} */ (rootPkg?.devDependencies ?? {})),
  ]);
  const binDir = path.join(repoRoot, 'node_modules', '.bin');

  const optionalAnalyzers = OPTIONAL_NODE_TOOLS.filter((tool) => {
    if (!tool.targets.includes(validTarget)) return false;
    const hasBin =
      fs.existsSync(path.join(binDir, tool.name)) ||
      fs.existsSync(path.join(binDir, `${tool.name}.cmd`));
    return hasBin || allDeclaredDeps.has(tool.name);
  });

  // Detect optional native polyglot analyzers available on PATH for matching ecosystems.
  const activeEcosystems = new Set();
  if (hasRust) activeEcosystems.add('rust');
  if (hasGo) activeEcosystems.add('go');
  if (hasPython) activeEcosystems.add('python');

  for (const tool of OPTIONAL_POLYGLOT_TOOLS) {
    if (!activeEcosystems.has(tool.ecosystem)) continue;
    if (!tool.targets.includes(validTarget)) continue;
    if (hasExecutableOnPath(tool.bin, pathEnv)) {
      optionalAnalyzers.push({
        name: tool.name,
        cmd: tool.cmd,
        targets: tool.targets,
        purpose: tool.purpose,
      });
    }
  }

  return {
    target: validTarget,
    area: selection.areaId,
    area_label: selection.label,
    verification_commands: verifyCommands,
    optional_analyzers: optionalAnalyzers,
  };
}

/**
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const opts = { target: null, area: 'all', cwd: process.cwd(), json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--target') opts.target = argv[++i];
    else if (arg === '--area') opts.area = argv[++i];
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
export function runSignals(opts) {
  const plan = planSignals(opts.cwd, opts.target, opts.area);
  if (opts.json) {
    return { exitCode: 0, plan, message: JSON.stringify(plan, null, 2) };
  }
  const lines = [
    `Debloat signals — target=${plan.target}, area=${plan.area}`,
    '',
    'Verification commands (baseline before clean, and after clean):',
  ];
  if (plan.verification_commands.length === 0) {
    lines.push('  (no standard verification scripts detected — confirm test/build command with user)');
  } else {
    for (const c of plan.verification_commands) lines.push(`  ${c}`);
  }
  lines.push('');
  lines.push('Optional static analyzers available in this repo:');
  if (plan.optional_analyzers.length === 0) {
    lines.push('  (none detected — rely on `debloat scan` + direct code inspection)');
  } else {
    for (const t of plan.optional_analyzers) {
      lines.push(`  ${t.cmd}   # ${t.purpose}`);
    }
  }
  return { exitCode: 0, plan, message: lines.join('\n') };
}

function printHelp() {
  console.log(`Usage: debloat signals --target <tests|code> [options]

Plan baseline/post-clean verification commands and detect optional analyzers.

Options:
  --target <tests|code>   Required. Mutually exclusive target.
  --area <id|all>         Area ID from \`debloat areas\` (default: all)
  --cwd <path>            Repository root (default: cwd)
  --json                  Machine-readable JSON output
  -h, --help              Show this help
`);
}

function main() {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      printHelp();
      process.exit(0);
    }
    const result = runSignals(opts);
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
