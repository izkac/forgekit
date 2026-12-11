/**
 * Diff-scoped quality assessment engine for Forge task groups and sessions.
 *
 * Reuses the deterministic, zero-dependency primitives from `src/debloat/`
 * (`classifyFile`, `countFileLines`, `analyzeFileComplexity`, `detectDuplicates`,
 * `analyzeDependencyLoc`) and range/tree helpers from `checkpoint.mjs` over an
 * exact diff range + untracked files — never scanning the whole repo per group.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';

import {
  IGNORED_DIRS,
  SOURCE_EXTENSIONS,
  classifyFile,
  listRepoFiles,
  toPosix,
} from './debloat/classify.mjs';
import { analyzeDependencyLoc, countFileLines } from './debloat/loc.mjs';
import {
  DUPLICATE_WINDOW_LINES,
  HIGH_FANOUT_IMPORTS,
  LONG_FUNCTION_SLOC,
  OVERSIZED_FILE_SLOC,
} from './debloat/metrics.mjs';
import {
  detectAddedLineSmells,
  detectComplexityDelta,
  detectDiffDuplication,
  detectSymbolsAndNotes,
} from './quality-detectors.mjs';

export const DEFAULT_THRESHOLDS = Object.freeze({
  minSloc: 30,
  maxCyclomaticActionable: 15,
  longFunctionSloc: LONG_FUNCTION_SLOC,
  oversizedFileSloc: OVERSIZED_FILE_SLOC,
  highFanoutImports: HIGH_FANOUT_IMPORTS,
  maxNestingDepth: 4,
  duplicateWindow: DUPLICATE_WINDOW_LINES,
  oversizedGroupProdSloc: 600,
  hotspotCyclomatic: 40,
  hotspotSloc: 200,
  hotspotGrowthSloc: 10,
});

const DOC_EXTENSIONS = new Set(['.md', '.mdx', '.rst', '.adoc', '.txt']);
const CONFIG_EXTENSIONS = new Set(['.json', '.jsonc', '.yml', '.yaml', '.toml', '.ini', '.env', '.editorconfig']);
const LOCKFILE_BASENAMES = new Set([
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lockb',
  'bun.lock',
  'Cargo.lock',
  'poetry.lock',
  'Pipfile.lock',
  'go.sum',
  'composer.lock',
  'Gemfile.lock',
]);
const MANIFEST_BASENAMES = new Set(['package.json', 'Cargo.toml', 'go.mod', 'pyproject.toml']);
const MINIFIED_RE = /\.min\.(js|mjs|cjs|css)$/i;
const GENERATED_RE = /(^|\/)(generated|__generated__|gen)(\/|$)/i;
const ARTIFACT_DATA_RE = /(^|\/)(evidence|snapshots|__snapshots__)(\/|$)/i;
const EXTRA_TEST_PATH_RE =
  /(?:^|\/)(?:tests?|__tests__|testkit|[^/]*[-_]testkit)(?:\/|$)|(?:_tests?|\.test|\.spec)\.[^./]+$|(?:^|\/)test_[^/]+\.[^./]+$/i;

/**
 * Extra test-file patterns (e.g. Rust `*_tests.rs` plural and `*-testkit` crates)
 * beyond `debloat/classify.mjs`'s baseline test detector.
 * @param {string} posixPath
 * @returns {boolean}
 */
export function isQualityTestPath(posixPath) {
  return EXTRA_TEST_PATH_RE.test(toPosix(posixPath));
}

/**
 * Convert a simple glob pattern (`**`, `*`, `?`) to a RegExp over POSIX paths.
 * @param {string} glob
 * @returns {RegExp}
 */
export function globToRegExp(glob) {
  const norm = toPosix(String(glob || '').trim());
  let out = '^';
  for (let i = 0; i < norm.length; i += 1) {
    const ch = norm[i];
    if (ch === '*' && norm[i + 1] === '*') {
      if (norm[i + 2] === '/') {
        out += '(?:.*/)?';
        i += 2;
      } else {
        out += '.*';
        i += 1;
      }
    } else if (ch === '*') {
      out += '[^/]*';
    } else if (ch === '?') {
      out += '[^/]';
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  out += '$';
  return new RegExp(out);
}

/**
 * Classify a repo-relative path into `prod`, `tests`, `docs`, `config`, or `ignored`.
 * @param {string} relPath
 * @param {string[]} [excludeGlobs]
 * @returns {'prod' | 'tests' | 'docs' | 'config' | 'ignored'}
 */
export function classifyQualityBucket(relPath, excludeGlobs = []) {
  const posix = toPosix(relPath);
  const base = path.posix.basename(posix);
  const ext = path.posix.extname(base).toLowerCase();
  const segments = posix.split('/');

  if (
    LOCKFILE_BASENAMES.has(base) ||
    MINIFIED_RE.test(base) ||
    ext === '.snap' ||
    segments.some((s) => IGNORED_DIRS.has(s)) ||
    GENERATED_RE.test(posix) ||
    (!SOURCE_EXTENSIONS.has(ext) && ARTIFACT_DATA_RE.test(posix))
  ) {
    return 'ignored';
  }
  for (const g of excludeGlobs) {
    if (g && globToRegExp(g).test(posix)) return 'ignored';
  }

  const cls = classifyFile(posix);
  if (cls.kind === 'tests' || (cls.kind === 'code' && isQualityTestPath(posix))) return 'tests';
  if (cls.kind === 'code') return 'prod';
  if (DOC_EXTENSIONS.has(ext) || /(^|\/)(docs?|specs?|openspec)(\/|$)/i.test(posix)) return 'docs';
  if (CONFIG_EXTENSIONS.has(ext) || base.startsWith('.') || MANIFEST_BASENAMES.has(base)) return 'config';
  return 'ignored';
}

/**
 * Parse 1-based added line intervals from `git diff -U0` output.
 * @param {string} diffText
 * @returns {Array<[number, number]>}
 */
export function parseAddedLineRanges(diffText) {
  /** @type {Array<[number, number]>} */
  const ranges = [];
  const hunkRe = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm;
  for (const match of String(diffText || '').matchAll(hunkRe)) {
    const start = Number(match[1]);
    const count = match[2] === undefined ? 1 : Number(match[2]);
    if (count > 0) ranges.push([start, start + count - 1]);
  }
  return ranges;
}

/**
 * Run a git command safely without throwing.
 * @param {string} cwd
 * @param {string[]} args
 */
export function gitRun(cwd, args) {
  return spawnSync('git', ['-c', 'core.quotePath=false', ...args], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
}

/**
 * List repo-relative POSIX paths once via `git ls-files` (respecting `.gitignore`
 * and skipping build trees like `target/` and `node_modules/`), falling back to
 * `listRepoFiles(cwd)` outside git repos.
 * @param {string} cwd
 * @returns {string[]}
 */
function listTrackedRepoFiles(cwd) {
  const tracked = gitRun(cwd, ['ls-files', '--cached', '--others', '--exclude-standard']);
  if (tracked.status !== 0) return listRepoFiles(cwd);
  const out = [];
  for (const raw of tracked.stdout.split(/\r?\n/)) {
    const rel = toPosix(raw.trim());
    if (!rel) continue;
    if (rel.split('/').some((s) => IGNORED_DIRS.has(s))) continue;
    out.push(rel);
  }
  return out;
}

/**
 * Read a file at a git revision, or return null if absent.
 * @param {string} cwd
 * @param {string} ref
 * @param {string} relPath
 * @returns {string | null}
 */
export function readFileAtRef(cwd, ref, relPath) {
  const res = gitRun(cwd, ['show', `${ref}:${toPosix(relPath)}`]);
  return res.status === 0 ? res.stdout : null;
}

/**
 * Read many files at one git revision via a single `git cat-file --batch`
 * process instead of spawning `git show` once per file.
 * @param {string} cwd
 * @param {string} ref
 * @param {string[]} relPaths
 * @returns {Map<string, string | null>}
 */
export function readFilesAtRef(cwd, ref, relPaths) {
  /** @type {Map<string, string | null>} */
  const out = new Map();
  const unique = [...new Set(relPaths.map((p) => toPosix(p)).filter(Boolean))];
  if (unique.length === 0) return out;

  const input = `${unique.map((p) => `${ref}:${p}`).join('\n')}\n`;
  const res = spawnSync('git', ['cat-file', '--batch'], {
    cwd,
    input,
    maxBuffer: 256 * 1024 * 1024,
  });
  if (res.status !== 0 || !Buffer.isBuffer(res.stdout)) {
    for (const p of unique) out.set(p, readFileAtRef(cwd, ref, p));
    return out;
  }

  const buf = res.stdout;
  let offset = 0;
  for (const p of unique) {
    if (offset >= buf.length) {
      out.set(p, null);
      continue;
    }
    const nl = buf.indexOf(0x0a, offset);
    if (nl === -1) {
      out.set(p, null);
      break;
    }
    const header = buf.subarray(offset, nl).toString('utf8').replace(/\r$/, '');
    offset = nl + 1;
    if (header.endsWith(' missing') || header.endsWith(' ambiguous')) {
      out.set(p, null);
      continue;
    }
    const parts = header.split(' ');
    const type = parts[1];
    const size = Number(parts[2]);
    if (!Number.isFinite(size) || size < 0 || offset + size > buf.length) {
      out.set(p, null);
      break;
    }
    const slice = buf.subarray(offset, offset + size);
    offset += size + 1; // trailing LF after object payload
    if (type === 'blob' && size <= 2 * 1024 * 1024 && !slice.includes(0)) {
      out.set(p, slice.toString('utf8'));
    } else {
      out.set(p, null);
    }
  }
  return out;
}

/**
 * Split one unified `git diff -U0 -M` output into a map keyed by destination POSIX path.
 * @param {string} cwd
 * @param {string} baseCommit
 * @param {string | null} headCommit
 * @param {boolean} includeWorktree
 * @returns {Map<string, string> | null}
 */
function collectDiffTextByFile(cwd, baseCommit, headCommit, includeWorktree) {
  const diffArgs = headCommit && !includeWorktree
    ? ['diff', '-U0', '-M', '--no-color', `${baseCommit}..${headCommit}`, '--', '.', ':(exclude).forge']
    : ['diff', '-U0', '-M', '--no-color', baseCommit, '--', '.', ':(exclude).forge'];
  const res = gitRun(cwd, diffArgs);
  if (res.status !== 0) return null;

  /** @type {Map<string, string>} */
  const byFile = new Map();
  const lines = res.stdout.split(/\r?\n/);
  /** @type {string[]} */
  let chunk = [];
  const flush = () => {
    if (chunk.length === 0) return;
    let target = null;
    for (const line of chunk) {
      if (line.startsWith('+++ b/')) {
        target = line.slice(6);
        break;
      }
      if (line.startsWith('rename to ') || line.startsWith('copy to ')) {
        target = line.slice(line.indexOf(' to ') + 4);
      }
    }
    if (!target) {
      const m = chunk[0].match(/^diff --git a\/.+ b\/(.+)$/);
      if (m) target = m[1];
    }
    if (target) byFile.set(toPosix(target), chunk.join('\n'));
    chunk = [];
  };

  for (const line of lines) {
    if (line.startsWith('diff --git ')) flush();
    if (line.startsWith('diff --git ') || chunk.length > 0) chunk.push(line);
  }
  flush();
  return byFile;
}

/**
 * Read a file from the working tree, or return null if missing/unreadable/binary.
 * @param {string} cwd
 * @param {string} relPath
 * @returns {string | null}
 */
function readWorktreeFile(cwd, relPath) {
  const full = path.join(cwd, ...toPosix(relPath).split('/'));
  try {
    const st = fs.statSync(full);
    if (!st.isFile() || st.size > 2 * 1024 * 1024) return null;
    const buf = fs.readFileSync(full);
    if (buf.includes(0)) return null; // binary
    return buf.toString('utf8');
  } catch {
    return null;
  }
}

/**
 * Compute a short SHA-1 hash of string content.
 * @param {string | null} content
 * @returns {string}
 */
function hashText(content) {
  if (content === null) return 'DELETED';
  return createHash('sha1').update(content).digest('hex').slice(0, 16);
}

/**
 * Collect changed + untracked file entries for a range.
 * @param {{
 *   cwd: string,
 *   baseCommit: string,
 *   headCommit?: string | null,
 *   includeWorktree?: boolean,
 * }} opts
 * @returns {{ ok: true, entries: Array<{ path: string, oldPath: string | null, status: string, untracked: boolean }> } | { ok: false, reason: string }}
 */
export function collectChangedEntries(opts) {
  const { cwd, baseCommit, headCommit = null, includeWorktree = false } = opts;
  if (!baseCommit) return { ok: false, reason: 'no base commit recorded' };

  const diffArgs = headCommit && !includeWorktree
    ? ['diff', '--name-status', '-M', `${baseCommit}..${headCommit}`, '--', '.', ':(exclude).forge']
    : ['diff', '--name-status', '-M', baseCommit, '--', '.', ':(exclude).forge'];

  const diffRes = gitRun(cwd, diffArgs);
  if (diffRes.status !== 0) {
    return { ok: false, reason: `git diff failed: ${(diffRes.stderr || '').trim() || 'unknown error'}` };
  }

  /** @type {Map<string, { path: string, oldPath: string | null, status: string, untracked: boolean }>} */
  const byPath = new Map();

  for (const rawLine of diffRes.stdout.split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    const parts = rawLine.split('\t');
    const code = parts[0] || '';
    if ((code.startsWith('R') || code.startsWith('C')) && parts.length >= 3) {
      const oldPath = toPosix(parts[1]);
      const newPath = toPosix(parts[2]);
      byPath.set(newPath, { path: newPath, oldPath, status: code[0], untracked: false });
    } else if (parts.length >= 2) {
      const file = toPosix(parts[1]);
      byPath.set(file, { path: file, oldPath: null, status: code[0] || 'M', untracked: false });
    }
  }

  if (includeWorktree) {
    const lsRes = gitRun(cwd, ['ls-files', '--others', '--exclude-standard', '--', '.', ':(exclude).forge']);
    if (lsRes.status === 0) {
      for (const rawLine of lsRes.stdout.split(/\r?\n/)) {
        const file = toPosix(rawLine.trim());
        if (!file || byPath.has(file)) continue;
        byPath.set(file, { path: file, oldPath: null, status: 'A', untracked: true });
      }
    }
  }

  const entries = [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
  return { ok: true, entries };
}

/**
 * Read current content for a changed entry (from worktree or headCommit).
 * @param {string} cwd
 * @param {string | null} headCommit
 * @param {boolean} includeWorktree
 * @param {{ path: string, status: string }} entry
 * @returns {string | null}
 */
function readCurrentContent(cwd, headCommit, includeWorktree, entry, prefetchedHead = null) {
  if (entry.status === 'D') return null;
  if (includeWorktree || !headCommit) return readWorktreeFile(cwd, entry.path);
  if (prefetchedHead && prefetchedHead.has(entry.path)) return prefetchedHead.get(entry.path) ?? null;
  return readFileAtRef(cwd, headCommit, entry.path);
}

/**
 * Compute deterministic diffHash over changed + untracked files.
 * @param {{
 *   cwd: string,
 *   baseCommit: string,
 *   headCommit?: string | null,
 *   includeWorktree?: boolean,
 *   previousFileHashes?: Record<string, string> | null,
 *   exclude?: string[],
 * }} opts
 * @returns {string | null}
 */
export function computeDiffHash(opts) {
  const collected = collectChangedEntries(opts);
  if (!collected.ok) return null;
  const prevHashes = opts.previousFileHashes ?? null;
  const excludeGlobs = Array.isArray(opts.exclude) ? opts.exclude : [];
  const includeWorktree = Boolean(opts.includeWorktree);
  const headCommit = opts.headCommit ?? null;
  const relevant = collected.entries.filter((e) => classifyQualityBucket(e.path, excludeGlobs) !== 'ignored');
  const prefetchedHead =
    !includeWorktree && headCommit
      ? readFilesAtRef(opts.cwd, headCommit, relevant.filter((e) => e.status !== 'D').map((e) => e.path))
      : null;
  const rows = [];
  for (const entry of relevant) {
    const content = readCurrentContent(opts.cwd, headCommit, includeWorktree, entry, prefetchedHead);
    const h = hashText(content);
    if (prevHashes && prevHashes[entry.path] === h) continue;
    rows.push(`${entry.status}:${entry.path}:${h}`);
  }
  return createHash('sha1').update(rows.join('\n')).digest('hex').slice(0, 16);
}

/**
 * Parse added/deleted raw lines and added line ranges for one file.
 * @param {{
 *   cwd: string,
 *   baseCommit: string,
 *   headCommit?: string | null,
 *   includeWorktree?: boolean,
 *   entry: { path: string, oldPath: string | null, status: string, untracked: boolean },
 *   baseContent: string | null,
 *   headContent: string | null,
 *   prefetchedDiffText?: string,
 * }} args
 */
function computeFileDiffLines(args) {
  const { cwd, baseCommit, headCommit, includeWorktree, entry, baseContent, headContent, prefetchedDiffText } = args;
  const ext = path.posix.extname(entry.path).toLowerCase();

  if (entry.untracked || entry.status === 'A') {
    const headCounts = countFileLines(headContent ?? '', ext);
    const ranges = headCounts.total > 0 ? /** @type {Array<[number, number]>} */ ([[1, headCounts.total]]) : [];
    return {
      addedLines: headCounts.total,
      deletedLines: 0,
      addedSloc: headCounts.sloc,
      deletedSloc: 0,
      addedRanges: ranges,
      addedLineTexts: (headContent ?? '').split(/\r?\n/),
    };
  }

  if (entry.status === 'D') {
    const baseCounts = countFileLines(baseContent ?? '', ext);
    return {
      addedLines: 0,
      deletedLines: baseCounts.total,
      addedSloc: 0,
      deletedSloc: baseCounts.sloc,
      addedRanges: /** @type {Array<[number, number]>} */ ([]),
      addedLineTexts: [],
    };
  }

  let diffText = prefetchedDiffText;
  if (diffText === undefined) {
    const pathArgs = entry.status === 'R' && entry.oldPath ? [entry.oldPath, entry.path] : [entry.path];
    const diffArgs = headCommit && !includeWorktree
      ? ['diff', '-U0', '-M', `${baseCommit}..${headCommit}`, '--', ...pathArgs]
      : ['diff', '-U0', '-M', baseCommit, '--', ...pathArgs];
    const res = gitRun(cwd, diffArgs);
    diffText = res.status === 0 ? res.stdout : '';
  }
  const addedRanges = parseAddedLineRanges(diffText);

  /** @type {string[]} */
  const addedRaw = [];
  /** @type {string[]} */
  const deletedRaw = [];
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) addedRaw.push(line.slice(1));
    else if (line.startsWith('-')) deletedRaw.push(line.slice(1));
  }

  const addedCounts = countFileLines(addedRaw.join('\n'), ext);
  const deletedCounts = countFileLines(deletedRaw.join('\n'), ext);

  return {
    addedLines: addedRaw.length,
    deletedLines: deletedRaw.length,
    addedSloc: addedCounts.sloc,
    deletedSloc: deletedCounts.sloc,
    addedRanges,
    addedLineTexts: addedRaw,
  };
}

/**
 * Parse direct dependency names from a manifest text.
 * @param {string} baseName
 * @param {string | null} text
 * @returns {Set<string>}
 */
function parseManifestDeps(baseName, text) {
  /** @type {Set<string>} */
  const out = new Set();
  if (!text) return out;
  if (baseName === 'package.json') {
    try {
      const pkg = JSON.parse(text);
      for (const sec of ['dependencies', 'devDependencies', 'optionalDependencies']) {
        const obj = pkg?.[sec];
        if (obj && typeof obj === 'object') {
          for (const k of Object.keys(obj)) out.add(k);
        }
      }
    } catch {
      /* ignore malformed json */
    }
    return out;
  }
  if (baseName === 'Cargo.toml') {
    let inDeps = false;
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.replace(/#.*$/, '').trim();
      if (!line) continue;
      const sec = line.match(/^\[([^\]]+)\]$/);
      if (sec) {
        inDeps = /(?:^|\.)(?:dev-)?dependencies$/.test(sec[1].trim());
        continue;
      }
      if (inDeps) {
        const kv = line.match(/^([A-Za-z0-9_-]+)\s*=/);
        if (kv) out.add(kv[1]);
      }
    }
    return out;
  }
  if (baseName === 'go.mod') {
    for (const m of text.matchAll(/^\s*([a-zA-Z0-9._-]+\/[a-zA-Z0-9._/-]+)\s+v\d/gm)) {
      out.add(m[1]);
    }
  }
  if (baseName === 'pyproject.toml') {
    const depsBlock = text.match(/dependencies\s*=\s*\[([\s\S]*?)\]/m);
    if (depsBlock) {
      for (const m of depsBlock[1].matchAll(/["']([A-Za-z0-9_.-]+)/g)) {
        out.add(m[1]);
      }
    }
  }
  return out;
}

/**
 * Detect newly added direct dependencies only when a manifest changed.
 * @param {string} cwd
 * @param {Array<{ entry: { path: string }, baseContent: string | null, headContent: string | null }>} records
 */
function detectNewDependencies(cwd, records) {
  const manifestRecords = records.filter((r) => MANIFEST_BASENAMES.has(path.posix.basename(r.entry.path)));
  if (manifestRecords.length === 0) {
    return { manifestChanged: false, added: [], depSloc: null, manifestFiles: [] };
  }

  /** @type {Set<string>} */
  const added = new Set();
  /** @type {Set<string>} */
  const dirs = new Set();
  /** @type {string[]} */
  const manifestFiles = [];
  for (const r of manifestRecords) {
    const baseName = path.posix.basename(r.entry.path);
    const before = parseManifestDeps(baseName, r.baseContent);
    const after = parseManifestDeps(baseName, r.headContent);
    let fileAdded = false;
    for (const dep of after) {
      if (!before.has(dep)) {
        added.add(dep);
        fileAdded = true;
      }
    }
    if (fileAdded) manifestFiles.push(r.entry.path);
    const dir = path.posix.dirname(r.entry.path);
    dirs.add(dir === '.' ? '.' : dir);
  }

  const addedList = [...added].sort();
  let depSloc = null;
  if (addedList.length > 0) {
    try {
      const measured = analyzeDependencyLoc(cwd, 'code', [...dirs]);
      depSloc = typeof measured.total_sloc === 'number' ? measured.total_sloc : null;
    } catch {
      depSloc = null;
    }
  }

  return { manifestChanged: true, added: addedList, depSloc, manifestFiles };
}

function emptyBucket() {
  return {
    files: 0,
    addedLines: 0,
    deletedLines: 0,
    netLines: 0,
    addedSloc: 0,
    deletedSloc: 0,
    netSloc: 0,
  };
}

/**
 * Assess one git range (+ optional worktree/untracked files) for change size,
 * complexity deltas, duplication, and bloat candidates.
 *
 * @param {{
 *   cwd: string,
 *   baseCommit: string,
 *   headCommit?: string | null,
 *   includeWorktree?: boolean,
 *   previousFileHashes?: Record<string, string> | null,
 *   exclude?: string[],
 *   thresholds?: Partial<typeof DEFAULT_THRESHOLDS>,
 *   knownDeferrals?: string[],
 *   plannedFiles?: string[],
 *   spineOwners?: string[],
 *   wholeRepoDup?: boolean,
 * }} opts
 */
export function assessRange(opts) {
  const cwd = opts.cwd;
  const baseCommit = opts.baseCommit;
  const headCommit = opts.headCommit ?? null;
  const includeWorktree = Boolean(opts.includeWorktree);
  const excludeGlobs = Array.isArray(opts.exclude) ? opts.exclude : [];
  const thresholds = { ...DEFAULT_THRESHOLDS, ...(opts.thresholds ?? {}) };

  const collected = collectChangedEntries({ cwd, baseCommit, headCommit, includeWorktree });
  if (!collected.ok) {
    return { available: false, reason: collected.reason };
  }

  const prevHashes = opts.previousFileHashes ?? null;
  /** @type {Record<string, string>} */
  const fileHashes = {};
  const hashRows = [];

  const buckets = {
    prod: emptyBucket(),
    tests: emptyBucket(),
    docs: emptyBucket(),
    config: emptyBucket(),
  };

  /** @type {{ added: string[], modified: string[], deleted: string[], renamed: string[], newFiles: string[], ignored: string[] }} */
  const files = { added: [], modified: [], deleted: [], renamed: [], newFiles: [], ignored: [] };
  /** @type {Array<{ file: string, beforeSloc: number, afterSloc: number }>} */
  const crossedOversizedFiles = [];

  /** @type {Array<{ entry: { path: string, oldPath: string | null, status: string, untracked: boolean }, bucket: string, ext: string, baseContent: string | null, headContent: string | null, diff: ReturnType<typeof computeFileDiffLines> }>} */
  const records = [];

  const nonIgnored = [];
  for (const entry of collected.entries) {
    const bucket = classifyQualityBucket(entry.path, excludeGlobs);
    if (bucket === 'ignored') {
      files.ignored.push(entry.path);
      continue;
    }
    nonIgnored.push({ entry, bucket });
  }

  const prefetchedHead =
    !includeWorktree && headCommit
      ? readFilesAtRef(cwd, headCommit, nonIgnored.filter((x) => x.entry.status !== 'D').map((x) => x.entry.path))
      : null;

  /** @type {Array<{ entry: { path: string, oldPath: string | null, status: string, untracked: boolean }, bucket: string, headContent: string | null }>} */
  const activeEntries = [];
  for (const { entry, bucket } of nonIgnored) {
    const headContent = readCurrentContent(cwd, headCommit, includeWorktree, entry, prefetchedHead);
    const h = hashText(headContent);
    fileHashes[entry.path] = h;
    if (prevHashes && prevHashes[entry.path] === h) continue;
    hashRows.push(`${entry.status}:${entry.path}:${h}`);
    activeEntries.push({ entry, bucket, headContent });
  }

  const baseLookups = activeEntries
    .filter(({ entry }) => !entry.untracked && entry.status !== 'A')
    .map(({ entry }) => entry.oldPath ?? entry.path);
  const prefetchedBase = readFilesAtRef(cwd, baseCommit, baseLookups);
  const needsDiff = activeEntries.some(({ entry }) => !entry.untracked && entry.status !== 'A' && entry.status !== 'D');
  const diffByFile = needsDiff ? collectDiffTextByFile(cwd, baseCommit, headCommit, includeWorktree) : null;

  for (const { entry, bucket, headContent } of activeEntries) {
    const baseLookup = entry.oldPath ?? entry.path;
    const baseContent =
      entry.untracked || entry.status === 'A' ? null : (prefetchedBase.get(baseLookup) ?? null);
    const diff = computeFileDiffLines({
      cwd,
      baseCommit,
      headCommit,
      includeWorktree,
      entry,
      baseContent,
      headContent,
      prefetchedDiffText: diffByFile?.get(entry.path),
    });

    const ext = path.posix.extname(entry.path).toLowerCase();
    const target = buckets[bucket];
    target.files += 1;
    target.addedLines += diff.addedLines;
    target.deletedLines += diff.deletedLines;
    target.netLines += diff.addedLines - diff.deletedLines;
    target.addedSloc += diff.addedSloc;
    target.deletedSloc += diff.deletedSloc;
    target.netSloc += diff.addedSloc - diff.deletedSloc;

    if (entry.untracked || entry.status === 'A') {
      files.added.push(entry.path);
      files.newFiles.push(entry.path);
    } else if (entry.status === 'D') {
      files.deleted.push(entry.path);
    } else if (entry.status === 'R') {
      files.renamed.push(`${entry.oldPath} -> ${entry.path}`);
    } else {
      files.modified.push(entry.path);
    }

    if ((bucket === 'prod' || bucket === 'tests') && SOURCE_EXTENSIONS.has(ext) && headContent !== null) {
      const beforeSloc = baseContent !== null ? countFileLines(baseContent, ext).sloc : 0;
      const afterSloc = countFileLines(headContent, ext).sloc;
      if (beforeSloc <= thresholds.oversizedFileSloc && afterSloc > thresholds.oversizedFileSloc) {
        crossedOversizedFiles.push({ file: entry.path, beforeSloc, afterSloc });
      }
    }

    records.push({ entry, bucket, ext, baseContent, headContent, diff });
  }

  const diffHash = createHash('sha1').update(hashRows.join('\n')).digest('hex').slice(0, 16);
  const totalAddedSloc =
    buckets.prod.addedSloc + buckets.tests.addedSloc + buckets.docs.addedSloc + buckets.config.addedSloc;
  const totalDeletedSloc =
    buckets.prod.deletedSloc + buckets.tests.deletedSloc + buckets.docs.deletedSloc + buckets.config.deletedSloc;
  const testToProdRatio =
    buckets.prod.addedSloc > 0
      ? Number((buckets.tests.addedSloc / buckets.prod.addedSloc).toFixed(2))
      : null;
  const newDeps = detectNewDependencies(cwd, records);
  const size = {
    prod: buckets.prod,
    tests: buckets.tests,
    docs: buckets.docs,
    config: buckets.config,
    total: {
      addedSloc: totalAddedSloc,
      deletedSloc: totalDeletedSloc,
      netSloc: totalAddedSloc - totalDeletedSloc,
    },
    files,
    crossedOversizedFiles,
    testToProdRatio,
    newDeps,
  };

  const hasProdRecords = records.some(
    (r) => r.bucket === 'prod' && SOURCE_EXTENSIONS.has(r.ext) && r.headContent !== null,
  );
  const repoFiles = hasProdRecords ? listTrackedRepoFiles(cwd) : [];

  const cx = detectComplexityDelta(records, thresholds);
  const dup = detectDiffDuplication(cwd, records, {
    windowSize: thresholds.duplicateWindow,
    wholeRepo: Boolean(opts.wholeRepoDup),
    repoFiles,
    isTestPath: isQualityTestPath,
  });
  const smellItems = detectAddedLineSmells(records, { knownDeferrals: opts.knownDeferrals });
  const symbolItems = detectSymbolsAndNotes(cwd, records, {
    size,
    thresholds,
    plannedFiles: opts.plannedFiles,
    spineOwners: opts.spineOwners,
    repoFiles,
  });

  const rawItems = [...cx.items, ...dup.items, ...smellItems, ...symbolItems];
  // Sort act items before note items, then by file & line for stable Q-NNN numbering.
  rawItems.sort((a, b) => {
    if (a.bucket !== b.bucket) return a.bucket === 'act' ? -1 : 1;
    return a.file.localeCompare(b.file) || a.line - b.line || a.kind.localeCompare(b.kind);
  });
  const items = rawItems.map((item, i) => ({
    id: `Q-${String(i + 1).padStart(3, '0')}`,
    ...item,
  }));

  const hasAct = items.some((i) => i.bucket === 'act');
  const hasNote = items.some((i) => i.bucket === 'note');
  const verdict = hasAct ? 'act' : hasNote ? 'note' : 'clean';

  return {
    version: 1,
    available: true,
    range: headCommit && !includeWorktree ? `${baseCommit}..${headCommit}` : `${baseCommit}..WORKTREE`,
    baseCommit,
    headCommit,
    diffHash,
    fileHashes,
    size,
    complexity: cx.complexity,
    duplication: dup.duplication,
    items,
    verdict,
  };
}
