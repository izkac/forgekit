/**
 * Deterministic lines-of-code counting:
 *   1. Without dependencies — string-aware comment/blank/SLOC counter across
 *      JS/TS, Python, Go, Rust, Java/C/C++/C#, Ruby, Shell, SQL, HTML/Vue/Svelte,
 *      and test data files.
 *   2. With dependencies — resolves direct & transitive dependencies for the
 *      chosen target (`dependencies` for `code`, `devDependencies` for `tests`)
 *      from local package manifests and installed `node_modules/` (plus honest
 *      local-vendor / lockfile handling for Python/Go/Rust).
 */

import fs from 'node:fs';
import path from 'node:path';
import { SOURCE_EXTENSIONS } from './classify.mjs';

const C_STYLE_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts',
  '.go', '.rs', '.java', '.kt', '.kts', '.cs', '.c', '.cc', '.cpp', '.cxx',
  '.h', '.hpp', '.swift', '.scala', '.php', '.css', '.scss', '.less',
]);

const HASH_EXTS = new Set(['.sh', '.bash', '.zsh', '.rb', '.yaml', '.yml', '.toml', '.ps1']);
const SQL_EXTS = new Set(['.sql']);
const HTML_EXTS = new Set(['.html', '.htm', '.xml', '.vue', '.svelte']);

/** Directories skipped inside third-party packages when counting dependency SLOC. */
const DEP_SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'test',
  'tests',
  '__tests__',
  'spec',
  'docs',
  'doc',
  'example',
  'examples',
  'benchmark',
  'benchmarks',
  '.github',
  'coverage',
]);

const MAX_DEP_FILE_BYTES = 2 * 1024 * 1024; // avoid choking on 10MB generated single-line bundles

/**
 * Count total, SLOC (non-blank, non-comment), comment-only, and blank lines.
 * @param {string} content
 * @param {string} ext lowercased extension including leading dot
 * @returns {{ total: number, sloc: number, comments: number, blank: number }}
 */
export function countFileLines(content, ext) {
  if (!content) return { total: 0, sloc: 0, comments: 0, blank: 0 };
  const lines = content.split(/\r?\n/);
  // Ignore trailing empty element caused by a final newline.
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const total = lines.length;
  if (total === 0) return { total: 0, sloc: 0, comments: 0, blank: 0 };

  if (ext === '.py') return countPythonLines(lines);
  if (C_STYLE_EXTS.has(ext)) return countCStyleLines(lines);
  if (SQL_EXTS.has(ext)) return countSqlLines(lines);
  if (HTML_EXTS.has(ext)) return countHtmlLines(lines);
  if (HASH_EXTS.has(ext)) return countHashLines(lines);

  // Data/fixture files (JSON, snap, txt, etc.): non-blank lines count as SLOC.
  let sloc = 0;
  let blank = 0;
  for (const line of lines) {
    if (line.trim().length === 0) blank += 1;
    else sloc += 1;
  }
  return { total, sloc, comments: 0, blank };
}

/**
 * @param {string[]} lines
 */
function countCStyleLines(lines) {
  let sloc = 0;
  let comments = 0;
  let blank = 0;
  let inBlock = false;

  for (const line of lines) {
    if (!inBlock && line.trim().length === 0) {
      blank += 1;
      continue;
    }

    let hasCode = false;
    let hasComment = inBlock;
    let inString = null;
    let i = 0;

    while (i < line.length) {
      const ch = line[i];
      const next = line[i + 1];

      if (inBlock) {
        hasComment = true;
        if (ch === '*' && next === '/') {
          inBlock = false;
          i += 2;
          continue;
        }
        i += 1;
        continue;
      }

      if (inString) {
        hasCode = true;
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === inString) {
          inString = null;
        }
        i += 1;
        continue;
      }

      if (ch === ' ' || ch === '\t') {
        i += 1;
        continue;
      }
      if (ch === '/' && next === '/') {
        hasComment = true;
        break;
      }
      if (ch === '/' && next === '*') {
        hasComment = true;
        inBlock = true;
        i += 2;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') {
        hasCode = true;
        inString = ch;
        i += 1;
        continue;
      }
      hasCode = true;
      i += 1;
    }

    if (hasCode) sloc += 1;
    else if (hasComment) comments += 1;
    else blank += 1;
  }

  return { total: lines.length, sloc, comments, blank };
}

/**
 * @param {string[]} lines
 */
function countPythonLines(lines) {
  let sloc = 0;
  let comments = 0;
  let blank = 0;
  /** @type {string | null} */
  let tripleDelim = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!tripleDelim && trimmed.length === 0) {
      blank += 1;
      continue;
    }
    if (tripleDelim) {
      comments += 1;
      if (trimmed.includes(tripleDelim)) {
        tripleDelim = null;
      }
      continue;
    }
    if (trimmed.startsWith('#')) {
      comments += 1;
      continue;
    }
    // Standalone docstring starting the line (not assigned to a variable).
    if (trimmed.startsWith('"""') || trimmed.startsWith("'''")) {
      const delim = trimmed.slice(0, 3);
      comments += 1;
      const rest = trimmed.slice(3);
      if (!rest.includes(delim)) {
        tripleDelim = delim;
      }
      continue;
    }
    sloc += 1;
  }

  return { total: lines.length, sloc, comments, blank };
}

/**
 * @param {string[]} lines
 */
function countHashLines(lines) {
  let sloc = 0;
  let comments = 0;
  let blank = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0) blank += 1;
    else if (trimmed.startsWith('#')) comments += 1;
    else sloc += 1;
  }
  return { total: lines.length, sloc, comments, blank };
}

/**
 * @param {string[]} lines
 */
function countSqlLines(lines) {
  let sloc = 0;
  let comments = 0;
  let blank = 0;
  let inBlock = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!inBlock && trimmed.length === 0) {
      blank += 1;
      continue;
    }
    if (inBlock) {
      comments += 1;
      if (trimmed.includes('*/')) inBlock = false;
      continue;
    }
    if (trimmed.startsWith('--')) {
      comments += 1;
      continue;
    }
    if (trimmed.startsWith('/*')) {
      comments += 1;
      if (!trimmed.includes('*/')) inBlock = true;
      continue;
    }
    sloc += 1;
  }
  return { total: lines.length, sloc, comments, blank };
}

/**
 * @param {string[]} lines
 */
function countHtmlLines(lines) {
  let sloc = 0;
  let comments = 0;
  let blank = 0;
  let inComment = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!inComment && trimmed.length === 0) {
      blank += 1;
      continue;
    }
    if (inComment) {
      comments += 1;
      if (trimmed.includes('-->')) inComment = false;
      continue;
    }
    if (trimmed.startsWith('<!--')) {
      comments += 1;
      if (!trimmed.includes('-->')) inComment = true;
      continue;
    }
    sloc += 1;
  }
  return { total: lines.length, sloc, comments, blank };
}

// ---------------------------------------------------------------------------
// Dependency LOC attribution (with dependencies)
// ---------------------------------------------------------------------------

/**
 * @param {string} pkgPath
 * @returns {Record<string, unknown> | null}
 */
function readJsonSafe(pkgPath) {
  if (!fs.existsSync(pkgPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Resolve a package directory inside candidate `node_modules` roots.
 * @param {string} pkgName
 * @param {string[]} searchDirs
 * @returns {string | null}
 */
function resolveNodePackageDir(pkgName, searchDirs) {
  const parts = pkgName.split('/');
  for (const dir of searchDirs) {
    const candidate = path.join(dir, 'node_modules', ...parts);
    if (fs.existsSync(path.join(candidate, 'package.json'))) {
      try {
        return fs.realpathSync(candidate);
      } catch {
        return candidate;
      }
    }
  }
  return null;
}

/**
 * Count source SLOC and bytes inside one installed dependency directory.
 * @param {string} pkgDir
 * @returns {{ sloc: number, files: number, bytes: number }}
 */
function measurePackageDir(pkgDir) {
  let sloc = 0;
  let files = 0;
  let bytes = 0;

  /** @param {string} dir */
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (DEP_SKIP_DIRS.has(entry.name)) continue;
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (!SOURCE_EXTENSIONS.has(ext) && ext !== '.d.ts') continue;
        try {
          const st = fs.statSync(full);
          bytes += st.size;
          files += 1;
          if (st.size <= MAX_DEP_FILE_BYTES) {
            const content = fs.readFileSync(full, 'utf8');
            sloc += countFileLines(content, ext).sloc;
          } else {
            // Estimate lines cleanly for huge minified bundles without blowing memory.
            sloc += Math.max(1, Math.round(st.size / 60));
          }
        } catch {
          /* skip unreadable file */
        }
      }
    }
  };

  walk(pkgDir);
  return { sloc, files, bytes };
}

/**
 * Collect Node/JS dependency SLOC for the selected target (`code` → prod deps,
 * `tests` → devDependencies) and area directories.
 *
 * @param {string} repoRoot
 * @param {'tests' | 'code'} target
 * @param {string[]} areaPaths repo-relative area paths (e.g. `['packages/cli']` or `['.']`)
 */
export function analyzeDependencyLoc(repoRoot, target, areaPaths) {
  const manifestDirs = [...new Set(['.', ...areaPaths.filter(Boolean)])]
    .map((rel) => (rel === '.' ? repoRoot : path.join(repoRoot, ...rel.split('/'))))
    .filter((d) => fs.existsSync(path.join(d, 'package.json')));

  if (manifestDirs.length > 0) {
    return analyzeNodeDeps(repoRoot, target, manifestDirs);
  }

  // Non-Node fallback: check Cargo.lock / go.mod / Python manifests honestly.
  return analyzeNonNodeDeps(repoRoot, target);
}

/**
 * @param {string} repoRoot
 * @param {'tests' | 'code'} target
 * @param {string[]} manifestDirs
 */
function analyzeNodeDeps(repoRoot, target, manifestDirs) {
  /** @type {Set<string>} */
  const workspaceNames = new Set();
  /** @type {Set<string>} */
  const directDeps = new Set();
  /** @type {Set<string>} */
  const prodDeps = new Set();

  for (const dir of manifestDirs) {
    const pkg = readJsonSafe(path.join(dir, 'package.json'));
    if (!pkg) continue;
    if (typeof pkg.name === 'string') workspaceNames.add(pkg.name);
    const deps = /** @type {Record<string, string>} */ (pkg.dependencies ?? {});
    const optDeps = /** @type {Record<string, string>} */ (pkg.optionalDependencies ?? {});
    const devDeps = /** @type {Record<string, string>} */ (pkg.devDependencies ?? {});

    for (const name of [...Object.keys(deps), ...Object.keys(optDeps)]) {
      prodDeps.add(name);
      if (target === 'code') directDeps.add(name);
    }
    if (target === 'tests') {
      for (const name of Object.keys(devDeps)) {
        directDeps.add(name);
      }
    }
  }

  // Remove internal workspace self-references so we don't double-count own code as a dependency.
  for (const ws of workspaceNames) {
    directDeps.delete(ws);
    prodDeps.delete(ws);
  }

  const attribution =
    target === 'code'
      ? 'production dependencies + optionalDependencies (transitive)'
      : 'devDependencies (test/lint/quality toolchain, transitive)';

  if (directDeps.size === 0) {
    return {
      status: 'measured',
      ecosystem: 'node',
      attribution,
      direct_count: 0,
      transitive_count: 0,
      total_packages: 0,
      total_sloc: 0,
      total_files: 0,
      total_bytes: 0,
      direct_names: [],
      missing_packages: [],
      top_packages: [],
      notes: [],
    };
  }

  /** @type {Map<string, { name: string, version: string, dir: string, direct: boolean }>} */
  const visited = new Map();
  /** @type {Set<string>} */
  const missing = new Set();
  /** @type {Array<{ name: string, searchDirs: string[], direct: boolean }>} */
  const queue = [...directDeps].map((name) => ({
    name,
    searchDirs: [...manifestDirs, repoRoot],
    direct: true,
  }));

  while (queue.length > 0) {
    const item = queue.shift();
    if (!item) break;
    if (workspaceNames.has(item.name)) continue;

    const resolvedDir = resolveNodePackageDir(item.name, item.searchDirs);
    if (!resolvedDir) {
      if (item.direct) missing.add(item.name);
      continue;
    }

    const existing = visited.get(resolvedDir);
    if (existing) {
      if (item.direct) existing.direct = true;
      continue;
    }

    const pkg = readJsonSafe(path.join(resolvedDir, 'package.json'));
    const version = typeof pkg?.version === 'string' ? pkg.version : 'unknown';
    visited.set(resolvedDir, {
      name: item.name,
      version,
      dir: resolvedDir,
      direct: item.direct,
    });

    const childDeps = /** @type {Record<string, string>} */ (pkg?.dependencies ?? {});
    for (const childName of Object.keys(childDeps)) {
      queue.push({
        name: childName,
        searchDirs: [resolvedDir, ...manifestDirs, repoRoot],
        direct: false,
      });
    }
  }

  /** @type {Array<{ name: string, version: string, direct: boolean, sloc: number, files: number, bytes: number }>} */
  const measured = [];
  let totalSloc = 0;
  let totalFiles = 0;
  let totalBytes = 0;

  for (const pkg of visited.values()) {
    const stats = measurePackageDir(pkg.dir);
    totalSloc += stats.sloc;
    totalFiles += stats.files;
    totalBytes += stats.bytes;
    measured.push({
      name: pkg.name,
      version: pkg.version,
      direct: pkg.direct,
      sloc: stats.sloc,
      files: stats.files,
      bytes: stats.bytes,
    });
  }

  measured.sort((a, b) => b.sloc - a.sloc || a.name.localeCompare(b.name));

  const missingList = [...missing].sort();
  let status = 'measured';
  /** @type {string[]} */
  const notes = [];
  if (visited.size === 0 && missingList.length > 0) {
    status = 'unavailable';
    notes.push('node_modules not installed; dependency SLOC could not be measured.');
  } else if (missingList.length > 0) {
    status = 'partial';
    notes.push(`${missingList.length} direct dependency package(s) not found in node_modules.`);
  }

  const directMeasured = measured.filter((m) => m.direct).length;
  const transitiveMeasured = measured.length - directMeasured;

  return {
    status,
    ecosystem: 'node',
    attribution,
    direct_count: directDeps.size,
    transitive_count: transitiveMeasured,
    total_packages: measured.length,
    total_sloc: status === 'unavailable' ? null : totalSloc,
    total_files: totalFiles,
    total_bytes: totalBytes,
    direct_names: [...directDeps].sort(),
    missing_packages: missingList,
    top_packages: measured.slice(0, 10),
    notes,
  };
}

/**
 * Best-effort dependency LOC summary for Go/Rust/Python repos.
 * Never fabricates numbers when dependency sources aren't materialized locally.
 * @param {string} repoRoot
 * @param {'tests' | 'code'} target
 */
function analyzeNonNodeDeps(repoRoot, target) {
  const attribution =
    target === 'code'
      ? 'runtime dependencies'
      : 'test/dev dependencies';

  // Go vendor/
  if (fs.existsSync(path.join(repoRoot, 'go.mod'))) {
    const vendorDir = path.join(repoRoot, 'vendor');
    if (fs.existsSync(vendorDir)) {
      const stats = measurePackageDir(vendorDir);
      return {
        status: 'measured',
        ecosystem: 'go',
        attribution: 'vendored Go modules (vendor/)',
        direct_count: 0,
        transitive_count: 0,
        total_packages: 0,
        total_sloc: stats.sloc,
        total_files: stats.files,
        total_bytes: stats.bytes,
        direct_names: [],
        missing_packages: [],
        top_packages: [],
        notes: ['Measured from checked-in vendor/ directory.'],
      };
    }
    return {
      status: 'unavailable',
      ecosystem: 'go',
      attribution,
      direct_count: 0,
      transitive_count: 0,
      total_packages: 0,
      total_sloc: null,
      total_files: 0,
      total_bytes: 0,
      direct_names: [],
      missing_packages: [],
      top_packages: [],
      notes: ['No local vendor/ directory; run `go mod vendor` or inspect GOPATH module cache for dependency SLOC.'],
    };
  }

  // Rust Cargo.lock
  if (fs.existsSync(path.join(repoRoot, 'Cargo.toml'))) {
    let lockPackages = 0;
    const lockPath = path.join(repoRoot, 'Cargo.lock');
    if (fs.existsSync(lockPath)) {
      const raw = fs.readFileSync(lockPath, 'utf8');
      lockPackages = (raw.match(/^\[\[package\]\]/gm) ?? []).length;
    }
    return {
      status: 'unavailable',
      ecosystem: 'rust',
      attribution,
      direct_count: 0,
      transitive_count: lockPackages,
      total_packages: lockPackages,
      total_sloc: null,
      total_files: 0,
      total_bytes: 0,
      direct_names: [],
      missing_packages: [],
      top_packages: [],
      notes: [
        lockPackages > 0
          ? `Cargo.lock lists ${lockPackages} crate(s), but sources are outside the repo.`
          : 'Cargo crate sources are outside the repo; dependency SLOC not locally materialized.',
      ],
    };
  }

  // Python pyproject.toml / requirements.txt
  if (
    fs.existsSync(path.join(repoRoot, 'pyproject.toml')) ||
    fs.existsSync(path.join(repoRoot, 'requirements.txt'))
  ) {
    return {
      status: 'unavailable',
      ecosystem: 'python',
      attribution,
      direct_count: 0,
      transitive_count: 0,
      total_packages: 0,
      total_sloc: null,
      total_files: 0,
      total_bytes: 0,
      direct_names: [],
      missing_packages: [],
      top_packages: [],
      notes: ['Python site-packages outside repo were not scanned; dependency SLOC reported as unavailable.'],
    };
  }

  return {
    status: 'unavailable',
    ecosystem: 'unknown',
    attribution,
    direct_count: 0,
    transitive_count: 0,
    total_packages: 0,
    total_sloc: null,
    total_files: 0,
    total_bytes: 0,
    direct_names: [],
    missing_packages: [],
    top_packages: [],
    notes: ['No supported package manifest detected for dependency SLOC measurement.'],
  };
}
