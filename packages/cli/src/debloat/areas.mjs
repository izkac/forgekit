#!/usr/bin/env node
/**
 * Auto-discover logical areas/modules in a repository for `debloat`.
 *
 * Works across JS/TS monorepos (npm/yarn/pnpm workspaces), Cargo workspaces,
 * Go multi-module repos, Python packages, top-level source/service dirs, and
 * standalone test harnesses (e2e/, tests/, evals/, mocks/, perf/, load/).
 *
 * Usage:
 *   debloat areas --target <tests|code> [--cwd <dir>] [--json]
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadWorkspaces } from '../lib/workspaces.mjs';
import { assertTarget, classifyFile, listRepoFiles, splitRustInlineTests, toPosix } from './classify.mjs';
import { countFileLines } from './loc.mjs';

const CONTAINER_DIRS = ['apps', 'services', 'packages', 'libs', 'modules', 'crates', 'cmd', 'internal'];
const STANDALONE_TEST_DIRS = [
  'tests',
  'test',
  'e2e',
  'evals',
  'mocks',
  'mock-servers',
  'perf',
  'load',
  'benchmarks',
  'cypress',
  'playwright',
  'scripts/e2e',
];

/**
 * Expand a simple workspace glob like `packages/*` or `apps/*`.
 * @param {string} repoRoot
 * @param {string} pattern
 * @returns {string[]}
 */
function expandSimpleGlob(repoRoot, pattern) {
  const cleaned = toPosix(pattern).replace(/\/+$/, '');
  if (!cleaned || cleaned.startsWith('!')) return [];
  if (cleaned.endsWith('/*')) {
    const base = cleaned.slice(0, -2);
    const full = path.join(repoRoot, ...base.split('/'));
    if (!fs.existsSync(full)) return [];
    const out = [];
    for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.name.startsWith('.')) {
        out.push(`${base}/${entry.name}`);
      }
    }
    return out;
  }
  const full = path.join(repoRoot, ...cleaned.split('/'));
  return fs.existsSync(full) && fs.statSync(full).isDirectory() ? [cleaned] : [];
}

/**
 * Parse `pnpm-workspace.yaml` packages list without external YAML deps.
 * @param {string} repoRoot
 * @returns {string[]}
 */
function loadPnpmWorkspaceDirs(repoRoot) {
  const p = path.join(repoRoot, 'pnpm-workspace.yaml');
  if (!fs.existsSync(p)) return [];
  const raw = fs.readFileSync(p, 'utf8');
  const dirs = [];
  let inPackages = false;
  for (const line of raw.split(/\r?\n/)) {
    if (/^\s*packages\s*:/.test(line)) {
      inPackages = true;
      continue;
    }
    if (inPackages && /^\S/.test(line)) {
      inPackages = false;
    }
    if (inPackages) {
      const m = line.match(/^\s*-\s*['"]?([^'"#\s]+)['"]?/);
      if (m) dirs.push(...expandSimpleGlob(repoRoot, m[1]));
    }
  }
  return dirs;
}

/**
 * Parse Cargo.toml `[workspace] members = [...]` without external TOML deps.
 * @param {string} repoRoot
 * @returns {string[]}
 */
function loadCargoWorkspaceDirs(repoRoot) {
  const p = path.join(repoRoot, 'Cargo.toml');
  if (!fs.existsSync(p)) return [];
  const raw = fs.readFileSync(p, 'utf8');
  const wsMatch = raw.match(/\[workspace\][\s\S]*?members\s*=\s*\[([\s\S]*?)\]/);
  if (!wsMatch) return [];
  const dirs = [];
  for (const m of wsMatch[1].matchAll(/["']([^"']+)["']/g)) {
    dirs.push(...expandSimpleGlob(repoRoot, m[1]));
  }
  return dirs;
}

/**
 * Normalize a directory path into a stable area ID.
 * @param {string} dir
 * @returns {string}
 */
export function areaIdFromPath(dir) {
  const clean = toPosix(dir).replace(/^\/+|\/+$/g, '');
  if (!clean || clean === '.') return 'root';
  return clean
    .toLowerCase()
    .replace(/[^a-z0-9/_-]+/g, '-')
    .replace(/\//g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Discover candidate area directories (most-specific first when matching files).
 * @param {string} repoRoot
 * @param {'tests' | 'code'} target
 * @returns {Array<{ id: string, label: string, path: string, kind: string }>}
 */
function discoverRawAreas(repoRoot, target) {
  /** @type {Map<string, { id: string, label: string, path: string, kind: string }>} */
  const byPath = new Map();
  const add = (relDir, label, kind) => {
    const clean = toPosix(relDir).replace(/^\/+|\/+$/g, '');
    if (!clean || clean === '.') return;
    if (byPath.has(clean)) return;
    byPath.set(clean, {
      id: areaIdFromPath(clean),
      label: label || clean,
      path: clean,
      kind,
    });
  };

  // 1. npm/yarn workspaces from package.json
  try {
    for (const ws of loadWorkspaces(repoRoot)) {
      add(ws.dir, ws.name || ws.dir, 'workspace');
    }
  } catch {
    /* repo may have no root package.json */
  }

  // 2. pnpm workspaces
  for (const dir of loadPnpmWorkspaceDirs(repoRoot)) {
    add(dir, dir, 'workspace');
  }

  // 3. Cargo workspaces
  for (const dir of loadCargoWorkspaceDirs(repoRoot)) {
    add(dir, dir, 'cargo-member');
  }

  // 4. Monorepo container folders (apps/*, services/*, packages/*, ...)
  for (const container of CONTAINER_DIRS) {
    const full = path.join(repoRoot, container);
    if (!fs.existsSync(full) || !fs.statSync(full).isDirectory()) continue;
    for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      add(`${container}/${entry.name}`, `${container}/${entry.name}`, 'module');
    }
  }

  // 5. Standalone test/harness roots for `tests` target
  if (target === 'tests') {
    for (const dir of STANDALONE_TEST_DIRS) {
      const full = path.join(repoRoot, ...dir.split('/'));
      if (fs.existsSync(full) && fs.statSync(full).isDirectory()) {
        add(dir, dir, 'test-harness');
      }
    }
  }

  // 6. Fallback: if still no areas discovered, check subdirectories under `src/`
  if (byPath.size === 0) {
    const srcFull = path.join(repoRoot, 'src');
    if (fs.existsSync(srcFull) && fs.statSync(srcFull).isDirectory()) {
      const subdirs = fs
        .readdirSync(srcFull, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith('.'));
      if (subdirs.length >= 2) {
        for (const sub of subdirs) {
          add(`src/${sub.name}`, `src/${sub.name}`, 'src-module');
        }
      }
    }
  }

  return [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * Match a repo-relative file path to its most specific area (or `root`).
 * @param {string} relFile
 * @param {Array<{ id: string, path: string }>} areas
 * @returns {string}
 */
export function matchFileToArea(relFile, areas) {
  const posix = toPosix(relFile);
  let best = null;
  for (const area of areas) {
    if (area.path === '.') continue;
    if (posix === area.path || posix.startsWith(`${area.path}/`)) {
      if (!best || area.path.length > best.path.length) {
        best = area;
      }
    }
  }
  return best ? best.id : 'root';
}

/**
 * Discover areas and populate target-specific file & SLOC counts.
 * @param {string} repoRoot
 * @param {'tests' | 'code'} target
 * @param {{ repoFiles?: string[] }} [opts]
 */
export function discoverAreas(repoRoot, target, opts = {}) {
  const validTarget = assertTarget(target);
  const rawAreas = discoverRawAreas(repoRoot, validTarget);
  const repoFiles = opts.repoFiles ?? listRepoFiles(repoRoot);

  /** @type {Map<string, { id: string, label: string, path: string, kind: string, files: string[], sloc: number }>} */
  const buckets = new Map();
  for (const area of rawAreas) {
    buckets.set(area.id, { ...area, files: [], sloc: 0 });
  }
  buckets.set('root', {
    id: 'root',
    label: 'root',
    path: '.',
    kind: 'root',
    files: [],
    sloc: 0,
  });

  for (const rel of repoFiles) {
    const cls = classifyFile(rel);
    const isRustProdFile = cls.kind === 'code' && cls.ext === '.rs';
    if (cls.kind !== validTarget && !(validTarget === 'tests' && isRustProdFile)) continue;

    let content = null;
    if (isRustProdFile) {
      try {
        const raw = fs.readFileSync(path.join(repoRoot, ...rel.split('/')), 'utf8');
        const split = splitRustInlineTests(raw);
        if (validTarget === 'tests') {
          if (!split.hasInlineTests) continue;
          content = split.testContent;
        } else {
          content = split.prodContent;
        }
      } catch {
        continue;
      }
    }

    const areaId = matchFileToArea(rel, rawAreas);
    const bucket = buckets.get(areaId);
    if (!bucket) continue;
    bucket.files.push(rel);
    try {
      const text = content ?? fs.readFileSync(path.join(repoRoot, ...rel.split('/')), 'utf8');
      bucket.sloc += countFileLines(text, cls.ext).sloc;
    } catch {
      /* skip unreadable file */
    }
  }

  const populated = [...buckets.values()]
    .filter((b) => b.files.length > 0)
    .map((b) => ({
      id: b.id,
      label: b.label,
      path: b.path,
      kind: b.kind,
      file_count: b.files.length,
      sloc: b.sloc,
      files: b.files,
    }))
    .sort((a, b) => b.sloc - a.sloc || a.id.localeCompare(b.id));

  return {
    target: validTarget,
    multiple_areas: populated.length > 1,
    total_files: populated.reduce((sum, a) => sum + a.file_count, 0),
    total_sloc: populated.reduce((sum, a) => sum + a.sloc, 0),
    areas: populated,
  };
}

/**
 * Resolve an `--area` argument (`all` or specific area id/path) against discovered areas.
 * @param {ReturnType<typeof discoverAreas>} discovered
 * @param {string | null | undefined} requestedArea
 */
export function resolveAreaSelection(discovered, requestedArea) {
  if (!requestedArea || requestedArea === 'all') {
    return {
      areaId: 'all',
      label: 'all areas',
      areas: discovered.areas,
      files: discovered.areas.flatMap((a) => a.files),
      areaPaths: discovered.areas.map((a) => a.path),
    };
  }

  const norm = toPosix(requestedArea).replace(/^\/+|\/+$/g, '');
  const match = discovered.areas.find(
    (a) => a.id === requestedArea || a.id === areaIdFromPath(norm) || a.path === norm || a.label === requestedArea,
  );
  if (!match) {
    const known = discovered.areas.map((a) => a.id).join(', ') || '(none)';
    throw new Error(`Unknown area "${requestedArea}" for target=${discovered.target}. Available: ${known}, all`);
  }

  return {
    areaId: match.id,
    label: match.label,
    areas: [match],
    files: [...match.files],
    areaPaths: [match.path],
  };
}

/**
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const opts = { target: null, cwd: process.cwd(), json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--target') opts.target = argv[++i];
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
export function runAreas(opts) {
  const discovered = discoverAreas(opts.cwd, opts.target);
  const publicView = {
    target: discovered.target,
    multiple_areas: discovered.multiple_areas,
    total_files: discovered.total_files,
    total_sloc: discovered.total_sloc,
    areas: discovered.areas.map(({ files: _files, ...rest }) => rest),
  };

  if (opts.json) {
    return { exitCode: 0, data: publicView, message: JSON.stringify(publicView, null, 2) };
  }

  const lines = [
    `Discovered areas for target=${discovered.target} (${discovered.areas.length} area(s), ${discovered.total_files} file(s), ${discovered.total_sloc} SLOC):`,
    '',
  ];
  if (discovered.areas.length === 0) {
    lines.push('  (no matching files found)');
  } else {
    for (const a of discovered.areas) {
      lines.push(
        `  ${a.id.padEnd(28)} ${a.path.padEnd(28)} ${String(a.file_count).padStart(5)} files  ${String(a.sloc).padStart(7)} SLOC  [${a.kind}]`,
      );
    }
    if (discovered.multiple_areas) {
      lines.push('');
      lines.push('Multiple areas found — ask the user whether to run for `all` or one area ID above.');
    }
  }

  return { exitCode: 0, data: publicView, message: lines.join('\n') };
}

function printHelp() {
  console.log(`Usage: debloat areas --target <tests|code> [options]

Auto-discover repository areas/modules for the selected target.

Options:
  --target <tests|code>   Required. Mutually exclusive target.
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
