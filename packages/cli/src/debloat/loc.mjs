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
import os from 'node:os';
import path from 'node:path';
import { SOURCE_EXTENSIONS } from './classify.mjs';

const C_STYLE_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts',
  '.go', '.rs', '.java', '.kt', '.kts', '.cs', '.c', '.cc', '.cpp', '.cxx',
  '.h', '.hpp', '.swift', '.scala', '.php', '.css', '.scss', '.less',
]);

/** Extensions where single quotes delimit multi-character string literals (not Rust lifetimes or C char literals). */
const SINGLE_QUOTE_STRING_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts',
  '.php', '.rb', '.py', '.sh', '.bash', '.zsh', '.ps1', '.sql',
  '.vue', '.svelte', '.css', '.scss', '.less',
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
  if (C_STYLE_EXTS.has(ext)) return countCStyleLines(lines, ext);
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
 * Check if `line[pos]` starts a short character literal (`'a'`, `'\n'`, `'\''`, `'\u{...}'`)
 * rather than a Rust lifetime (`'a`, `'static`, `'_`). Returns the index after the closing
 * quote, or -1 if it is not a character literal.
 * @param {string} line
 * @param {number} pos
 * @returns {number}
 */
export function matchCharLiteralEnd(line, pos) {
  if (line[pos] !== "'") return -1;
  const next = line[pos + 1];
  if (!next) return -1;
  if (next === '\\') {
    // Escaped char literal like '\n', '\'', '\x7f', '\u{1F600}'
    let j = pos + 2;
    while (j < line.length && j - pos <= 14) {
      if (line[j] === "'") return j + 1;
      j += 1;
    }
    return -1;
  }
  if (line[pos + 2] === "'") {
    return pos + 3;
  }
  return -1;
}

/**
 * @param {string[]} lines
 * @param {string} [ext]
 */
function countCStyleLines(lines, ext = '.js') {
  const allowSingleQuoteStr = SINGLE_QUOTE_STRING_EXTS.has(ext);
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
      if (ch === '"' || ch === '`') {
        hasCode = true;
        inString = ch;
        i += 1;
        continue;
      }
      if (ch === "'") {
        hasCode = true;
        if (allowSingleQuoteStr) {
          inString = ch;
          i += 1;
        } else {
          const charEnd = matchCharLiteralEnd(line, i);
          i = charEnd !== -1 ? charEnd : i + 1;
        }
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
 * Collect dependency SLOC for the selected target (`code` → runtime deps,
 * `tests` → dev/test deps) and area directories.
 *
 * Respects area-local manifests first so a Rust crate inside a mixed JS+Rust
 * monorepo measures Cargo dependencies rather than root `package.json`.
 *
 * @param {string} repoRoot
 * @param {'tests' | 'code'} target
 * @param {string[]} areaPaths repo-relative area paths (e.g. `['packages/cli']` or `['.']`)
 * @param {{ cargoHome?: string }} [opts]
 */
export function analyzeDependencyLoc(repoRoot, target, areaPaths, opts = {}) {
  const scopedDirs = [...new Set(areaPaths.filter((p) => p && p !== '.'))].map((rel) =>
    path.join(repoRoot, ...rel.split('/')),
  );
  const allDirs = [...new Set(['.', ...areaPaths.filter(Boolean)])].map((rel) =>
    rel === '.' ? repoRoot : path.join(repoRoot, ...rel.split('/')),
  );

  const scopedPkgDirs = scopedDirs.filter((d) => fs.existsSync(path.join(d, 'package.json')));
  const scopedCargoDirs = scopedDirs.filter((d) => fs.existsSync(path.join(d, 'Cargo.toml')));
  const scopedGoDirs = scopedDirs.filter((d) => fs.existsSync(path.join(d, 'go.mod')));

  // If the selected area(s) are purely Cargo (no local package.json), measure Rust deps directly.
  if (scopedCargoDirs.length > 0 && scopedPkgDirs.length === 0) {
    return analyzeCargoDeps(repoRoot, target, scopedCargoDirs, opts);
  }
  if (scopedGoDirs.length > 0 && scopedPkgDirs.length === 0) {
    return analyzeNonNodeDeps(repoRoot, target, scopedDirs, opts);
  }

  const manifestDirs = allDirs.filter((d) => fs.existsSync(path.join(d, 'package.json')));
  if (manifestDirs.length > 0) {
    return analyzeNodeDeps(repoRoot, target, manifestDirs);
  }

  // Non-Node fallback: check Cargo.toml/Cargo.lock, go.mod, Python manifests.
  return analyzeNonNodeDeps(repoRoot, target, allDirs, opts);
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
 * Parse a `Cargo.toml` file's `[package]` name and direct dependencies for `code`
 * (`[dependencies]`) or `tests` (`[dev-dependencies]`) without external TOML deps.
 * @param {string} tomlRaw
 * @returns {{ pkgName: string | null, deps: string[], devDeps: string[] }}
 */
function parseCargoTomlDeps(tomlRaw) {
  let section = '';
  /** @type {string | null} */
  let pkgName = null;
  /** @type {string[]} */
  const deps = [];
  /** @type {string[]} */
  const devDeps = [];

  for (const rawLine of tomlRaw.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const secMatch = line.match(/^\[([^\]]+)\]$/);
    if (secMatch) {
      section = secMatch[1].trim();
      continue;
    }

    if (section === 'package') {
      const nm = line.match(/^name\s*=\s*"([^"]+)"/);
      if (nm) pkgName = nm[1];
      continue;
    }

    const isDevSection = section === 'dev-dependencies' || /\.dev-dependencies$/.test(section);
    const isProdSection = section === 'dependencies' || (/\.dependencies$/.test(section) && !isDevSection && !section.startsWith('workspace.'));
    const isSubDep = /^(?:.+\.)?(dev-dependencies|dependencies)\.([A-Za-z0-9_-]+)$/.exec(section);
    if (isSubDep) {
      const targetList = isSubDep[1] === 'dev-dependencies' ? devDeps : deps;
      const pkgAlias = line.match(/^package\s*=\s*"([^"]+)"/);
      const crateName = pkgAlias ? pkgAlias[1] : isSubDep[2];
      if (!targetList.includes(crateName)) targetList.push(crateName);
      continue;
    }

    if (isProdSection || isDevSection) {
      const kv = line.match(/^([A-Za-z0-9_-]+)\s*=\s*(.+)$/);
      if (!kv) continue;
      const rhs = kv[2];
      const pkgAlias = rhs.match(/\bpackage\s*=\s*"([^"]+)"/);
      const crateName = pkgAlias ? pkgAlias[1] : kv[1];
      const targetList = isDevSection ? devDeps : deps;
      if (!targetList.includes(crateName)) targetList.push(crateName);
    }
  }

  return { pkgName, deps, devDeps };
}

/**
 * Parse `Cargo.lock` `[[package]]` blocks into a map of name → package entries.
 * @param {string} lockRaw
 * @returns {Array<{ name: string, version: string, source: string | null, dependencies: string[] }>}
 */
function parseCargoLock(lockRaw) {
  /** @type {Array<{ name: string, version: string, source: string | null, dependencies: string[] }>} */
  const pkgs = [];
  const blocks = lockRaw.split(/^\[\[package\]\]\s*$/m).slice(1);
  for (const block of blocks) {
    const nameMatch = block.match(/^\s*name\s*=\s*"([^"]+)"/m);
    const verMatch = block.match(/^\s*version\s*=\s*"([^"]+)"/m);
    if (!nameMatch || !verMatch) continue;
    const srcMatch = block.match(/^\s*source\s*=\s*"([^"]+)"/m);
    const depsBlock = block.match(/^\s*dependencies\s*=\s*\[([\s\S]*?)\]/m);
    /** @type {string[]} */
    const dependencies = [];
    if (depsBlock) {
      for (const m of depsBlock[1].matchAll(/"([^"]+)"/g)) {
        dependencies.push(m[1]);
      }
    }
    pkgs.push({
      name: nameMatch[1],
      version: verMatch[1],
      source: srcMatch ? srcMatch[1] : null,
      dependencies,
    });
  }
  return pkgs;
}

/**
 * Locate cached crate source roots (`vendor/` or `$CARGO_HOME/registry/src/<index>/`).
 * @param {string} repoRoot
 * @param {{ cargoHome?: string }} [opts]
 * @returns {string[]}
 */
function findCargoSourceRoots(repoRoot, opts = {}) {
  /** @type {string[]} */
  const roots = [];
  const vendorDir = path.join(repoRoot, 'vendor');
  if (fs.existsSync(vendorDir)) roots.push(vendorDir);

  const cargoHome = opts.cargoHome ?? process.env.CARGO_HOME ?? path.join(os.homedir(), '.cargo');
  const regSrc = path.join(cargoHome, 'registry', 'src');
  if (fs.existsSync(regSrc)) {
    try {
      for (const entry of fs.readdirSync(regSrc, { withFileTypes: true })) {
        if (entry.isDirectory()) roots.push(path.join(regSrc, entry.name));
      }
    } catch {
      /* ignore unreadable registry dir */
    }
  }
  return roots;
}

/**
 * Measure Rust Cargo dependency SLOC (direct + transitive via `Cargo.lock` and local
 * `vendor/` or `$CARGO_HOME/registry/src/<index>/`). Never fabricates SLOC if sources aren't cached.
 * @param {string} repoRoot
 * @param {'tests' | 'code'} target
 * @param {string[]} cargoDirs
 * @param {{ cargoHome?: string }} [opts]
 */
function analyzeCargoDeps(repoRoot, target, cargoDirs, opts = {}) {
  const attribution =
    target === 'code'
      ? 'Cargo [dependencies] (direct + transitive)'
      : 'Cargo [dev-dependencies] (test/bench toolchain, direct + transitive)';

  /** @type {Set<string>} */
  const workspaceCrates = new Set();
  /** @type {Set<string>} */
  const directDeps = new Set();

  const dirsToRead = [...new Set([repoRoot, ...cargoDirs])].filter((d) =>
    fs.existsSync(path.join(d, 'Cargo.toml')),
  );
  // Collect all workspace member names so internal crates aren't double-counted as third-party deps.
  for (const dir of dirsToRead) {
    try {
      const parsed = parseCargoTomlDeps(fs.readFileSync(path.join(dir, 'Cargo.toml'), 'utf8'));
      if (parsed.pkgName) workspaceCrates.add(parsed.pkgName);
    } catch {
      /* skip */
    }
  }

  const targetDirs = cargoDirs.length > 0 ? cargoDirs : [repoRoot];
  for (const dir of targetDirs) {
    const tomlPath = path.join(dir, 'Cargo.toml');
    if (!fs.existsSync(tomlPath)) continue;
    try {
      const parsed = parseCargoTomlDeps(fs.readFileSync(tomlPath, 'utf8'));
      const list = target === 'code' ? parsed.deps : parsed.devDeps;
      for (const name of list) directDeps.add(name);
    } catch {
      /* skip */
    }
  }

  for (const ws of workspaceCrates) directDeps.delete(ws);

  const lockPath = path.join(repoRoot, 'Cargo.lock');
  const lockPkgs = fs.existsSync(lockPath)
    ? parseCargoLock(fs.readFileSync(lockPath, 'utf8'))
    : [];
  for (const p of lockPkgs) {
    if (!p.source) workspaceCrates.add(p.name);
  }
  for (const ws of workspaceCrates) directDeps.delete(ws);

  if (directDeps.size === 0) {
    return {
      status: 'measured',
      ecosystem: 'rust',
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

  /** @type {Map<string, Array<{ name: string, version: string, source: string | null, dependencies: string[] }>>} */
  const byName = new Map();
  for (const p of lockPkgs) {
    const arr = byName.get(p.name);
    if (arr) arr.push(p);
    else byName.set(p.name, [p]);
  }

  /** @type {Map<string, { name: string, version: string, direct: boolean }>} */
  const resolved = new Map();
  /** @type {Array<{ name: string, version?: string, direct: boolean }>} */
  const queue = [...directDeps].map((name) => ({ name, direct: true }));

  while (queue.length > 0) {
    const item = queue.shift();
    if (!item || workspaceCrates.has(item.name)) continue;
    const candidates = byName.get(item.name) ?? [];
    const match = item.version
      ? candidates.find((c) => c.version === item.version) ?? candidates[0]
      : candidates[0];
    if (!match || !match.source) continue;

    const key = `${match.name}@${match.version}`;
    const existing = resolved.get(key);
    if (existing) {
      if (item.direct) existing.direct = true;
      continue;
    }
    resolved.set(key, { name: match.name, version: match.version, direct: item.direct });

    for (const depSpec of match.dependencies) {
      const parts = depSpec.split(/\s+/);
      queue.push({ name: parts[0], version: parts[1], direct: false });
    }
  }

  const sourceRoots = findCargoSourceRoots(repoRoot, opts);
  const findCrateDir = (name, version) => {
    for (const root of sourceRoots) {
      const withVer = path.join(root, `${name}-${version}`);
      if (fs.existsSync(withVer)) return withVer;
      const plain = path.join(root, name);
      if (fs.existsSync(plain)) return plain;
    }
    return null;
  };

  /** @type {Array<{ name: string, version: string, direct: boolean, sloc: number, files: number, bytes: number }>} */
  const measured = [];
  /** @type {string[]} */
  const missing = [];
  let totalSloc = 0;
  let totalFiles = 0;
  let totalBytes = 0;

  for (const pkg of resolved.values()) {
    const dir = findCrateDir(pkg.name, pkg.version);
    if (!dir) {
      missing.push(`${pkg.name}@${pkg.version}`);
      continue;
    }
    const stats = measurePackageDir(dir);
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
  const notes = [];
  let status = 'measured';
  if (measured.length === 0) {
    status = 'unavailable';
    notes.push(
      resolved.size > 0
        ? `Cargo.lock resolves ${resolved.size} crate(s), but sources were not found in vendor/ or local Cargo registry cache.`
        : 'Cargo.lock missing or crate sources not cached locally; run `cargo fetch` to measure crate SLOC.',
    );
  } else if (missing.length > 0) {
    status = 'partial';
    notes.push(`${missing.length} resolved crate(s) not found in local Cargo registry cache.`);
  } else {
    notes.push('Measured from local Cargo registry cache / vendor directory.');
  }

  const directMeasured = measured.filter((m) => m.direct).length;
  return {
    status,
    ecosystem: 'rust',
    attribution,
    direct_count: directDeps.size,
    transitive_count: Math.max(0, measured.length - directMeasured),
    total_packages: status === 'unavailable' ? resolved.size || lockPkgs.length : measured.length,
    total_sloc: status === 'unavailable' ? null : totalSloc,
    total_files: totalFiles,
    total_bytes: totalBytes,
    direct_names: [...directDeps].sort(),
    missing_packages: missing.sort(),
    top_packages: measured.slice(0, 10),
    notes,
  };
}

/**
 * Best-effort dependency LOC summary for Go/Rust/Python repos.
 * Never fabricates numbers when dependency sources aren't materialized locally.
 * @param {string} repoRoot
 * @param {'tests' | 'code'} target
 * @param {string[]} [candidateDirs]
 * @param {{ cargoHome?: string }} [opts]
 */
function analyzeNonNodeDeps(repoRoot, target, candidateDirs = [repoRoot], opts = {}) {
  const attribution =
    target === 'code'
      ? 'runtime dependencies'
      : 'test/dev dependencies';

  // Rust Cargo.toml + Cargo.lock + local registry/vendor cache
  const cargoDirs = candidateDirs.filter((d) => fs.existsSync(path.join(d, 'Cargo.toml')));
  if (cargoDirs.length > 0 || fs.existsSync(path.join(repoRoot, 'Cargo.toml'))) {
    return analyzeCargoDeps(repoRoot, target, cargoDirs.length > 0 ? cargoDirs : [repoRoot], opts);
  }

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
