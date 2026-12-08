/**
 * Deterministic complexity, duplication, hygiene, and bloat scoring for `debloat`.
 *
 * Score polarity (both scores):
 *   0–100 where LOWER IS BETTER (0 = minimal/lean, 100 = severe).
 *   Bands: 0–25 low | 26–50 moderate | 51–75 high | 76–100 critical.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  SOURCE_EXTENSIONS,
  TEST_CATEGORIES,
  classifyFile,
  listRepoFiles,
  splitRustInlineTests,
  toPosix,
} from './classify.mjs';
import { analyzeDependencyLoc, countFileLines, matchCharLiteralEnd } from './loc.mjs';

export const OVERSIZED_FILE_SLOC = 400;
export const LONG_FUNCTION_SLOC = 60;
export const HIGH_FANOUT_IMPORTS = 15;
export const DUPLICATE_WINDOW_LINES = 6;

export const SCORE_BANDS = Object.freeze(['low', 'moderate', 'high', 'critical']);

/**
 * Map a 0–100 severity score (lower = better) to its human band.
 * @param {number} score
 * @returns {'low' | 'moderate' | 'high' | 'critical'}
 */
export function scoreBand(score) {
  if (score <= 25) return 'low';
  if (score <= 50) return 'moderate';
  if (score <= 75) return 'high';
  return 'critical';
}

/**
 * Clamp and round a numeric score into `[0, 100]`.
 * @param {number} value
 * @returns {number}
 */
export function clampScore(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

/**
 * Percentile helper over a numeric array (0..100).
 * @param {number[]} values
 * @param {number} p
 * @returns {number}
 */
export function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

// ---------------------------------------------------------------------------
// Complexity & function analysis
// ---------------------------------------------------------------------------

const BRANCH_RE = /\b(if|else\s+if|for|while|case|catch|elif|except|match)\b|&&|\|\||\?\?|\?[^.?:\s]/g;
const IMPORT_RE = /^\s*(import\s+|export\s+.*\s+from\s+|const\s+.*=\s*require\(|from\s+\S+\s+import\s+|use\s+\S+|#include\s+)/gm;
const FUNC_START_RE =
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\s+([A-Za-z_$][\w$]*)|(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>|(?:pub(?:\([^)]*\))?\s+)?(?:default\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+(?:"[^"]*"\s+)?)?fn\s+([A-Za-z_]\w*)|func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)|(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(|(?:public|private|protected|internal|static|final|abstract|override|suspend|async|virtual|\s)*fun\s+([A-Za-z_]\w*)|(?:public|private|protected|static|async|override|\s)*([A-Za-z_$][\w$]*)\s*\([^;]*\)\s*\{)/;
const NON_FUNC_KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'with', 'return', 'else', 'try', 'match', 'loop', 'where']);

const HASH_COMMENT_EXTS = new Set(['.py', '.rb', '.sh', '.bash', '.zsh', '.yaml', '.yml', '.toml', '.ps1']);
const SINGLE_QUOTE_STRING_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts',
  '.php', '.rb', '.py', '.sh', '.bash', '.zsh', '.ps1', '.sql',
  '.vue', '.svelte',
]);

/**
 * Strip string literals and line comments from one line so branch/brace counts stay accurate
 * across JS/TS, Rust (preserving `'a` lifetimes and `#[cfg(...)]` attributes), Go, Python, and C-family languages.
 * @param {string} line
 * @param {string} [ext]
 * @returns {string}
 */
export function stripLiteralsAndLineComments(line, ext = '') {
  const hashIsComment = HASH_COMMENT_EXTS.has(ext);
  const singleQuoteIsString = !ext || SINGLE_QUOTE_STRING_EXTS.has(ext);
  let out = '';
  let inStr = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    const next = line[i + 1];
    if (inStr) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '/' && next === '/') break;
    if (hashIsComment && ch === '#') break;
    if (ch === '"' || ch === '`') {
      inStr = ch;
      out += '""';
      continue;
    }
    if (ch === "'") {
      if (singleQuoteIsString) {
        inStr = ch;
        out += '""';
        continue;
      }
      const charEnd = matchCharLiteralEnd(line, i);
      if (charEnd !== -1) {
        out += "''";
        i = charEnd - 1;
        continue;
      }
      out += ch;
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * Analyze cyclomatic complexity, nesting depth, function lengths, and import fan-out for one file.
 * @param {string} relPath
 * @param {string} content
 * @param {string} ext
 */
export function analyzeFileComplexity(relPath, content, ext) {
  const lines = content.split(/\r?\n/);
  const imports = (content.match(IMPORT_RE) ?? []).length;

  let maxDepth = 0;
  let currentDepth = 0;
  let totalBranches = 0;

  /** @type {Array<{ file: string, name: string, line: number, cyclomatic: number, sloc: number, max_depth: number }>} */
  const functions = [];
  /** @type {{ name: string, line: number, startDepth: number, cyclomatic: number, sloc: number, maxDepth: number, isPython: boolean, indent: number } | null} */
  let activeFn = null;

  const isPython = ext === '.py';

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed) continue;

    const cleaned = stripLiteralsAndLineComments(raw, ext);
    const cleanedTrim = cleaned.trim();
    if (!cleanedTrim) continue;

    const indent = raw.search(/\S/);
    const branches = (cleaned.match(BRANCH_RE) ?? []).length;
    totalBranches += branches;

    // Close Python function when indentation drops back to or below def indent.
    if (activeFn && activeFn.isPython && indent <= activeFn.indent) {
      functions.push({
        file: relPath,
        name: activeFn.name,
        line: activeFn.line,
        cyclomatic: activeFn.cyclomatic,
        sloc: activeFn.sloc,
        max_depth: activeFn.maxDepth,
      });
      activeFn = null;
    }

    // Check function declaration start.
    const fm = cleaned.match(FUNC_START_RE);
    if (fm) {
      const fnName = fm[1] || fm[2] || fm[3] || fm[4] || fm[5] || fm[6] || fm[7];
      if (fnName && !NON_FUNC_KEYWORDS.has(fnName)) {
        if (activeFn) {
          functions.push({
            file: relPath,
            name: activeFn.name,
            line: activeFn.line,
            cyclomatic: activeFn.cyclomatic,
            sloc: activeFn.sloc,
            max_depth: activeFn.maxDepth,
          });
        }
        activeFn = {
          name: fnName,
          line: i + 1,
          startDepth: currentDepth,
          cyclomatic: 1,
          sloc: 0,
          maxDepth: 0,
          isPython,
          indent,
        };
      }
    }

    if (isPython) {
      const depth = Math.floor(Math.max(0, indent) / 4);
      if (depth > maxDepth) maxDepth = depth;
      if (activeFn) {
        activeFn.sloc += 1;
        activeFn.cyclomatic += branches;
        const relDepth = Math.max(0, depth - Math.floor(activeFn.indent / 4));
        if (relDepth > activeFn.maxDepth) activeFn.maxDepth = relDepth;
      }
    } else {
      let opens = 0;
      let closes = 0;
      for (const ch of cleaned) {
        if (ch === '{') opens += 1;
        else if (ch === '}') closes += 1;
      }
      const linePeakDepth = currentDepth + opens;
      if (linePeakDepth > maxDepth) maxDepth = linePeakDepth;
      currentDepth = Math.max(0, currentDepth + opens - closes);

      if (activeFn) {
        activeFn.sloc += 1;
        activeFn.cyclomatic += branches;
        const relDepth = Math.max(0, linePeakDepth - activeFn.startDepth);
        if (relDepth > activeFn.maxDepth) activeFn.maxDepth = relDepth;
        if (activeFn.sloc > 1 && currentDepth <= activeFn.startDepth && closes > 0) {
          functions.push({
            file: relPath,
            name: activeFn.name,
            line: activeFn.line,
            cyclomatic: activeFn.cyclomatic,
            sloc: activeFn.sloc,
            max_depth: activeFn.maxDepth,
          });
          activeFn = null;
        }
      }
    }
  }

  if (activeFn) {
    functions.push({
      file: relPath,
      name: activeFn.name,
      line: activeFn.line,
      cyclomatic: activeFn.cyclomatic,
      sloc: activeFn.sloc,
      max_depth: activeFn.maxDepth,
    });
  }

  return {
    imports,
    max_depth: maxDepth,
    total_branches: totalBranches,
    functions,
  };
}

// ---------------------------------------------------------------------------
// Normalized duplicate block detector (rolling window)
// ---------------------------------------------------------------------------

/**
 * Normalize one line for clone comparison: trim, collapse whitespace, replace
 * string and numeric literals with placeholders so copy-pasted blocks match
 * even when literals differ slightly.
 * @param {string} line
 * @returns {string}
 */
function normalizeCloneLine(line, ext = '') {
  const stripped = stripLiteralsAndLineComments(line, ext).trim();
  if (!stripped) return '';
  if (/^[{}()[\];,]+$/.test(stripped)) return '';
  return stripped
    .replace(/\b\d+(?:\.\d+)?\b/g, '0')
    .replace(/\s+/g, ' ');
}

/**
 * Detect duplicated normalized code/test blocks across a set of files.
 * @param {Array<{ file: string, content: string, ext: string }>} items
 * @param {number} [windowSize]
 */
export function detectDuplicates(items, windowSize = DUPLICATE_WINDOW_LINES) {
  /** @type {Map<string, Array<{ file: string, startLine: number, endLine: number, preview: string }>>} */
  const buckets = new Map();

  for (const item of items) {
    const rawLines = item.content.split(/\r?\n/);
    /** @type {Array<{ lineNo: number, norm: string, raw: string }>} */
    const sigLines = [];
    for (let i = 0; i < rawLines.length; i += 1) {
      const norm = normalizeCloneLine(rawLines[i], item.ext);
      if (norm.length >= 6) {
        sigLines.push({ lineNo: i + 1, norm, raw: rawLines[i].trim() });
      }
    }
    if (sigLines.length < windowSize) continue;

    for (let i = 0; i <= sigLines.length - windowSize; i += 1) {
      const slice = sigLines.slice(i, i + windowSize);
      const joined = slice.map((s) => s.norm).join('\n');
      const digest = createHash('sha1').update(joined).digest('hex').slice(0, 16);
      const entry = {
        file: item.file,
        startLine: slice[0].lineNo,
        endLine: slice[windowSize - 1].lineNo,
        preview: slice[0].raw.slice(0, 90),
      };
      const list = buckets.get(digest);
      if (list) list.push(entry);
      else buckets.set(digest, [entry]);
    }
  }

  /** @type {Map<string, Set<number>>} */
  const duplicatedLinesByFile = new Map();
  /** @type {Array<{ locations: string[], lines: number, occurrences: number, preview: string }>} */
  const rawClusters = [];

  for (const occs of buckets.values()) {
    // Require either multiple distinct files OR non-overlapping regions in the same file.
    /** @type {typeof occs} */
    const unique = [];
    for (const occ of occs) {
      const overlaps = unique.some(
        (u) => u.file === occ.file && !(occ.endLine < u.startLine || occ.startLine > u.endLine),
      );
      if (!overlaps) unique.push(occ);
    }
    if (unique.length < 2) continue;

    for (const occ of unique) {
      let set = duplicatedLinesByFile.get(occ.file);
      if (!set) {
        set = new Set();
        duplicatedLinesByFile.set(occ.file, set);
      }
      for (let ln = occ.startLine; ln <= occ.endLine; ln += 1) {
        set.add(ln);
      }
    }

    rawClusters.push({
      locations: unique.slice(0, 5).map((u) => `${u.file}:${u.startLine}-${u.endLine}`),
      lines: windowSize,
      occurrences: unique.length,
      preview: unique[0].preview,
    });
  }

  // Deduplicate adjacent overlapping window clusters sharing the same file pair.
  /** @type {Set<string>} */
  const seenClusterKeys = new Set();
  const topClusters = [];
  rawClusters.sort((a, b) => b.occurrences - a.occurrences || a.locations[0].localeCompare(b.locations[0]));
  for (const c of rawClusters) {
    const key = c.locations.map((loc) => loc.split(':')[0]).sort().join('|') + '|' + c.preview.slice(0, 24);
    if (seenClusterKeys.has(key)) continue;
    seenClusterKeys.add(key);
    topClusters.push(c);
    if (topClusters.length >= 10) break;
  }

  let duplicatedLines = 0;
  for (const set of duplicatedLinesByFile.values()) {
    duplicatedLines += set.size;
  }

  return {
    duplicated_lines: duplicatedLines,
    cluster_count: topClusters.length,
    top_clusters: topClusters,
  };
}

// ---------------------------------------------------------------------------
// Target-specific bloat signals
// ---------------------------------------------------------------------------

const ENTRYPOINT_BASENAMES = new Set([
  'index',
  'main',
  'app',
  'server',
  'cli',
  'mod',
  'lib',
  '__init__',
  'setup',
  'conftest',
]);

const COMMENTED_CODE_RE = /^\s*(?:\/\/|#)\s*(?:const|let|var|function|import|export|return|if\s*\(|for\s*\(|while\s*\(|class\s+|def\s+|fn\s+|func\s+|await\s+)/gm;
const STALE_MARKER_RE = /\b(TODO|FIXME|HACK|XXX|DEPRECATED|OBSOLETE|TEMP)\b/g;

const SKIPPED_TEST_RE =
  /\b(?:(?:test|it|describe|suite|context)\.skip|xit|xdescribe|xtest|t\.Skip\b)|@pytest\.mark\.skip|#\[ignore\b|@(?:Disabled|Ignore)\b/g;
const SLEEP_TEST_RE =
  /\b(?:setTimeout\s*\(|sleep\s*\(|time\.sleep\s*\(|time\.Sleep\s*\(|Thread\.[Ss]leep\s*\(|thread::sleep\s*\(|tokio::time::sleep\s*\(|asyncio\.sleep\s*\()/g;
const TEST_CASE_RE =
  /\b(?:test|it)\s*\(|(?:async\s+)?def\s+test_|func\s+Test[A-Z]|#\[(?:[A-Za-z0-9_]+::)*test\b|@Test\b|\[(?:Fact|Theory|Test)\]/g;
const ASSERTION_RE =
  /\b(?:assert(?:\s*\(|\.[A-Za-z_]\w*|\s+[^\s])|expect\s*\(|should\.[A-Za-z_]\w*|t\.(?:Error|Fatal|Fail)\w*\s*\(|assert_eq!|assert_ne!|assert!|debug_assert(?:_eq|_ne)?!|pytest\.raises)/;

/**
 * Collect declared entrypoints from package.json (`bin`, `main`, `module`, `exports`, `scripts`).
 * @param {string} repoRoot
 * @param {string[]} areaPaths
 * @returns {Set<string>}
 */
export function collectDeclaredEntrypoints(repoRoot, areaPaths) {
  /** @type {Set<string>} */
  const refs = new Set();
  const dirs = [...new Set(['.', ...areaPaths])];
  for (const rel of dirs) {
    const dir = rel === '.' ? repoRoot : path.join(repoRoot, ...rel.split('/'));
    const pkgPath = path.join(dir, 'package.json');
    if (!fs.existsSync(pkgPath)) continue;
    try {
      const raw = fs.readFileSync(pkgPath, 'utf8');
      const pkg = JSON.parse(raw);
      const addVal = (v) => {
        if (typeof v === 'string') {
          refs.add(path.posix.basename(toPosix(v)).replace(/\.[^.]+$/, ''));
        } else if (v && typeof v === 'object') {
          for (const inner of Object.values(v)) addVal(inner);
        }
      };
      addVal(pkg.main);
      addVal(pkg.module);
      addVal(pkg.bin);
      addVal(pkg.exports);
      if (pkg.scripts && typeof pkg.scripts === 'object') {
        for (const cmd of Object.values(pkg.scripts)) {
          if (typeof cmd === 'string') {
            for (const m of cmd.matchAll(/([A-Za-z0-9_-]+)\.(?:m?js|cjs|ts|py|sh)\b/g)) {
              refs.add(m[1]);
            }
          }
        }
      }
    } catch {
      /* ignore unreadable package.json */
    }
  }
  return refs;
}

/**
 * Find scoped files whose stem is never referenced by any other file in the repo.
 * Deterministic hint (not an automatic delete — `clean` verifies before touching).
 *
 * @param {Array<{ file: string, sloc: number, testCategory?: string }>} targetFiles
 * @param {string} allRepoText
 * @param {Set<string>} declaredEntrypoints
 * @param {'tests' | 'code'} target
 */
function findUnreferencedCandidates(targetFiles, allRepoText, declaredEntrypoints, target) {
  /** @type {Array<{ file: string, sloc: number, reason: string }>} */
  const candidates = [];

  for (const f of targetFiles) {
    const base = path.posix.basename(f.file);
    const stem = base.replace(/\.[^.]+$/, '');

    if (target === 'code') {
      if (ENTRYPOINT_BASENAMES.has(stem.toLowerCase())) continue;
      if (f.file.includes('/bin/') || f.file.startsWith('bin/')) continue;
      if (declaredEntrypoints.has(stem)) continue;
    } else {
      // For tests, only flag support files (fixtures, mocks, helpers) — test files are discovered by runner.
      if (
        f.testCategory !== 'fixture_or_snapshot' &&
        f.testCategory !== 'mock_or_stub' &&
        f.testCategory !== 'test_helper_or_config'
      ) {
        continue;
      }
      if (/^(jest|vitest|playwright|cypress|pytest|conftest|karma|mocha)\./i.test(base)) continue;
    }

    if (stem.length < 3) continue;
    const escapedStem = stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const refRe = new RegExp(`['"/\\\\]${escapedStem}(?:\\.[a-z0-9]+)?['"\\s)]`, 'i');
    if (!refRe.test(allRepoText)) {
      candidates.push({
        file: f.file,
        sloc: f.sloc,
        reason:
          target === 'code'
            ? 'No import/path reference to this module stem found across repository files'
            : `No reference to this ${f.testCategory} file stem found across repository files`,
      });
    }
  }

  return candidates.sort((a, b) => b.sloc - a.sloc || a.file.localeCompare(b.file));
}

/**
 * Find direct package.json dependencies never referenced in source/scripts/config.
 * @param {string[]} directNames
 * @param {string} searchCorpus
 * @returns {string[]}
 */
function findUnusedDirectDeps(directNames, searchCorpus) {
  /** @type {string[]} */
  const unused = [];
  for (const name of directNames) {
    // Type packages, ESLint/plugin packages, and Rust crates (hyphen -> underscore in `use` statements).
    const shortName = name.startsWith('@') ? name.split('/')[1] || name : name;
    const rustIdent = name.replace(/-/g, '_');
    if (
      searchCorpus.includes(name) ||
      (rustIdent !== name && searchCorpus.includes(rustIdent)) ||
      (name.startsWith('@types/') && searchCorpus.includes(shortName))
    ) {
      continue;
    }
    unused.push(name);
  }
  return unused.sort();
}

// ---------------------------------------------------------------------------
// Main scan entry point
// ---------------------------------------------------------------------------

/**
 * Run a full deterministic scan for one mutually exclusive target & area selection.
 *
 * @param {string} repoRoot
 * @param {'tests' | 'code'} target
 * @param {{ areaId: string, label: string, files: string[], areaPaths: string[] }} selection
 * @param {{ allRepoFiles?: string[] }} [opts]
 */
export function scanTargetMetrics(repoRoot, target, selection, opts = {}) {
  const allRepoFiles = opts.allRepoFiles ?? listRepoFiles(repoRoot);

  /** @type {Array<{ file: string, content: string, ext: string, total: number, sloc: number, comments: number, blank: number, testCategory?: string, imports: number, max_depth: number, functions: Array<{ file: string, name: string, line: number, cyclomatic: number, sloc: number, max_depth: number }> }>} */
  const scanned = [];

  let totalLines = 0;
  let totalSloc = 0;
  let totalComments = 0;
  let totalBlank = 0;
  let commentedCodeLines = 0;
  let staleMarkers = 0;

  // Tests-specific counters
  /** @type {Record<string, { files: number, sloc: number }>} */
  const testBreakdown = {};
  for (const cat of TEST_CATEGORIES) testBreakdown[cat] = { files: 0, sloc: 0 };
  let skippedTests = 0;
  let sleepCalls = 0;
  /** @type {string[]} */
  const assertionFreeTestFiles = [];

  for (const rel of selection.files) {
    const cls = classifyFile(rel);
    const isRustProdFile = cls.kind === 'code' && cls.ext === '.rs';
    if (cls.kind !== target && !(target === 'tests' && isRustProdFile)) continue;
    let content;
    let testCategory = cls.testCategory;
    try {
      const raw = fs.readFileSync(path.join(repoRoot, ...rel.split('/')), 'utf8');
      if (isRustProdFile) {
        const split = splitRustInlineTests(raw);
        if (target === 'tests') {
          if (!split.hasInlineTests) continue;
          content = split.testContent;
          testCategory = 'unit_or_spec';
        } else {
          content = split.prodContent;
        }
      } else {
        content = raw;
      }
    } catch {
      continue;
    }
    const counts = countFileLines(content, cls.ext);
    totalLines += counts.total;
    totalSloc += counts.sloc;
    totalComments += counts.comments;
    totalBlank += counts.blank;

    const isSource = SOURCE_EXTENSIONS.has(cls.ext);
    const cx = isSource
      ? analyzeFileComplexity(rel, content, cls.ext)
      : { imports: 0, max_depth: 0, total_branches: 0, functions: [] };

    if (isSource) {
      commentedCodeLines += (content.match(COMMENTED_CODE_RE) ?? []).length;
      staleMarkers += (content.match(STALE_MARKER_RE) ?? []).length;
    }

    if (target === 'tests' && testCategory) {
      testBreakdown[testCategory].files += 1;
      testBreakdown[testCategory].sloc += counts.sloc;
      if (isSource) {
        skippedTests += (content.match(SKIPPED_TEST_RE) ?? []).length;
        sleepCalls += (content.match(SLEEP_TEST_RE) ?? []).length;
        if (
          (testCategory === 'unit_or_spec' || testCategory === 'integration_or_e2e') &&
          TEST_CASE_RE.test(content) &&
          !ASSERTION_RE.test(
            content
              .split(/\r?\n/)
              .map((line) => stripLiteralsAndLineComments(line, cls.ext))
              .join('\n'),
          )
        ) {
          assertionFreeTestFiles.push(rel);
        }
        TEST_CASE_RE.lastIndex = 0;
      }
    }

    scanned.push({
      file: rel,
      content,
      ext: cls.ext,
      ...counts,
      testCategory,
      imports: cx.imports,
      max_depth: cx.max_depth,
      functions: cx.functions,
    });
  }

  // Reference prod code SLOC when scanning tests (to compute test-to-code ratio honestly).
  let companionCodeSloc = null;
  if (target === 'tests') {
    let codeSloc = 0;
    for (const rel of allRepoFiles) {
      const cls = classifyFile(rel);
      if (cls.kind !== 'code') continue;
      if (
        selection.areaId !== 'all' &&
        !selection.areaPaths.some((p) => p === '.' || rel === p || rel.startsWith(`${p}/`))
      ) {
        continue;
      }
      try {
        const raw = fs.readFileSync(path.join(repoRoot, ...rel.split('/')), 'utf8');
        const content = cls.ext === '.rs' ? splitRustInlineTests(raw).prodContent : raw;
        codeSloc += countFileLines(content, cls.ext).sloc;
      } catch {
        /* skip */
      }
    }
    companionCodeSloc = codeSloc;
  }

  // Dependency LOC (with dependencies)
  const depLoc = analyzeDependencyLoc(repoRoot, target, selection.areaPaths);
  const locWithDeps =
    typeof depLoc.total_sloc === 'number' ? totalSloc + depLoc.total_sloc : null;

  // Duplicate detection across source files in selection
  const sourceItems = scanned.filter((s) => SOURCE_EXTENSIONS.has(s.ext));
  const duplicates = detectDuplicates(sourceItems);
  const dupPct = totalSloc > 0 ? Number(((duplicates.duplicated_lines / totalSloc) * 100).toFixed(1)) : 0;

  // Build two corpora:
  //   1. `repoCorpus` (source + non-manifest configs) for file-stem references
  //   2. `depUsageCorpus` (source + config files + package.json `scripts` only, NOT dependency declarations)
  const refParts = [];
  const depParts = [];
  for (const rel of allRepoFiles) {
    const base = path.posix.basename(rel);
    const ext = path.posix.extname(rel).toLowerCase();
    if (!SOURCE_EXTENSIONS.has(ext) && ext !== '.json' && ext !== '.yml' && ext !== '.yaml' && ext !== '.toml') {
      continue;
    }
    try {
      const st = fs.statSync(path.join(repoRoot, ...rel.split('/')));
      if (st.size > 512 * 1024) continue;
      const text = fs.readFileSync(path.join(repoRoot, ...rel.split('/')), 'utf8');
      refParts.push(text);
      if (base === 'package.json') {
        try {
          const pkg = JSON.parse(text);
          if (pkg.scripts && typeof pkg.scripts === 'object') {
            depParts.push(Object.values(pkg.scripts).join('\n'));
          }
        } catch {
          /* ignore malformed package.json */
        }
      } else {
        depParts.push(text);
      }
    } catch {
      /* skip */
    }
  }
  const repoCorpus = refParts.join('\n');
  const depUsageCorpus = depParts.join('\n');
  const declaredEntrypoints = collectDeclaredEntrypoints(repoRoot, selection.areaPaths);
  const unreferencedCandidates = findUnreferencedCandidates(
    scanned,
    repoCorpus,
    declaredEntrypoints,
    target,
  );
  const unusedDirectDeps = findUnusedDirectDeps(depLoc.direct_names ?? [], depUsageCorpus);

  // Complexity aggregates
  const allFunctions = scanned.flatMap((s) => s.functions);
  const fnCyclomatics = allFunctions.map((f) => f.cyclomatic);
  const fnLengths = allFunctions.map((f) => f.sloc);
  const meanCyclomatic =
    fnCyclomatics.length > 0
      ? Number((fnCyclomatics.reduce((a, b) => a + b, 0) / fnCyclomatics.length).toFixed(2))
      : 0;
  const p95Cyclomatic = percentile(fnCyclomatics, 95);
  const maxCyclomatic = fnCyclomatics.length > 0 ? Math.max(...fnCyclomatics) : 0;
  const p95FnSloc = percentile(fnLengths, 95);
  const maxFnSloc = fnLengths.length > 0 ? Math.max(...fnLengths) : 0;
  const longFnCount = allFunctions.filter((f) => f.sloc > LONG_FUNCTION_SLOC).length;
  const maxDepth = scanned.length > 0 ? Math.max(...scanned.map((s) => s.max_depth)) : 0;
  const p95Depth = percentile(scanned.map((s) => s.max_depth), 95);

  const oversizedFiles = scanned
    .filter((s) => s.sloc > OVERSIZED_FILE_SLOC)
    .sort((a, b) => b.sloc - a.sloc)
    .map((s) => ({ file: s.file, sloc: s.sloc, max_depth: s.max_depth, imports: s.imports }));
  const oversizedSloc = oversizedFiles.reduce((sum, f) => sum + f.sloc, 0);
  const oversizedShare = totalSloc > 0 ? oversizedSloc / totalSloc : 0;

  const highFanoutFiles = scanned.filter((s) => s.imports > HIGH_FANOUT_IMPORTS).length;
  const highFanoutShare = scanned.length > 0 ? highFanoutFiles / scanned.length : 0;

  // Complexity score (0–100, lower = simpler)
  const cCyclo = Math.min(100, ((Math.max(0, meanCyclomatic - 2) / 10) * 50) + ((Math.max(0, p95Cyclomatic - 5) / 20) * 50));
  const cDepth = Math.min(100, (Math.max(0, p95Depth - 2) / 6) * 100);
  const cFnLen = Math.min(
    100,
    (Math.max(0, p95FnSloc - 25) / 80) * 70 + (allFunctions.length > 0 ? (longFnCount / allFunctions.length) * 100 : 0) * 0.3,
  );
  const cOversized = Math.min(100, oversizedShare * 140);
  const cFanout = Math.min(100, highFanoutShare * 200);

  const complexityScore =
    totalSloc === 0
      ? 0
      : clampScore(cCyclo * 0.35 + cDepth * 0.2 + cFnLen * 0.2 + cOversized * 0.15 + cFanout * 0.1);

  const complexityHotspots = [...allFunctions]
    .sort((a, b) => b.cyclomatic - a.cyclomatic || b.sloc - a.sloc)
    .slice(0, 10);

  // Deterministic simplification & LOC-reduction candidates so analyze always has
  // concrete starting points for shrinking code and cutting complexity (even when dead code is 0).
  /** @type {Array<{ kind: string, location: string, metric: string, suggestion: string }>} */
  const simplificationCandidates = [];
  for (const h of complexityHotspots) {
    if (h.cyclomatic >= 10 || h.sloc >= LONG_FUNCTION_SLOC || h.max_depth >= 4) {
      simplificationCandidates.push({
        kind: 'complex_or_long_function',
        location: `${h.file}:${h.line}`,
        metric: `fn ${h.name} — cyclomatic ${h.cyclomatic}, ${h.sloc} SLOC, depth ${h.max_depth}`,
        suggestion:
          'Flatten nesting with guard clauses, replace repetitive branching with lookup tables/maps, or extract focused helpers to cut branching and lines.',
      });
    }
  }
  for (const c of duplicates.top_clusters.slice(0, 5)) {
    const saveable = (c.occurrences - 1) * c.lines;
    simplificationCandidates.push({
      kind: 'duplicate_block',
      location: c.locations.join(', '),
      metric: `${c.occurrences} occurrences × ${c.lines}+ lines (~${saveable}+ SLOC saveable)`,
      suggestion:
        target === 'tests'
          ? 'Extract shared test helper/builder or collapse repetitive cases into a table-driven test.'
          : 'Extract one shared helper if these copies represent the same domain concept.',
    });
  }
  for (const f of oversizedFiles.slice(0, 5)) {
    simplificationCandidates.push({
      kind: 'oversized_file',
      location: f.file,
      metric: `${f.sloc} SLOC, max depth ${f.max_depth}, ${f.imports} imports`,
      suggestion:
        'Look for redundant wrappers, verbose boilerplate, or mixed responsibilities that can be simplified or split cleanly.',
    });
  }
  for (const dep of (depLoc.top_packages ?? []).filter((d) => d.direct && d.sloc >= 2000).slice(0, 3)) {
    simplificationCandidates.push({
      kind: 'heavy_direct_dependency',
      location: dep.name,
      metric: `${dep.sloc.toLocaleString('en-US')} dep SLOC (${dep.files} files)`,
      suggestion:
        'Check if only a small subset is used and can be replaced with native stdlib or a much lighter alternative.',
    });
  }

  // Bloat score (0–100, lower = leaner)
  const unrefSloc = unreferencedCandidates.reduce((sum, c) => sum + c.sloc, 0);
  const unrefShare = totalSloc > 0 ? unrefSloc / totalSloc : 0;
  const unusedDepShare =
    (depLoc.direct_count ?? 0) > 0 ? unusedDirectDeps.length / depLoc.direct_count : 0;
  const depBurden =
    typeof depLoc.total_sloc === 'number' && totalSloc > 0
      ? Math.min(100, (Math.log10(1 + depLoc.total_sloc / Math.max(100, totalSloc)) / 3) * 100)
      : 0;

  let bloatScore = 0;
  /** @type {Record<string, number>} */
  let bloatFactors = {};

  if (totalSloc > 0) {
    if (target === 'code') {
      const bDup = Math.min(100, dupPct * 3.5);
      const bDead = Math.min(100, unrefShare * 220);
      const bOversized = Math.min(100, oversizedShare * 130);
      const bDeps = Math.min(100, unusedDepShare * 140 + depBurden * 0.45);
      const bStale = Math.min(100, ((commentedCodeLines * 3 + staleMarkers) / Math.max(100, totalSloc)) * 400);
      bloatFactors = {
        duplication: clampScore(bDup),
        dead_or_unreferenced: clampScore(bDead),
        oversized_files: clampScore(bOversized),
        dependency_burden: clampScore(bDeps),
        stale_comments_and_markers: clampScore(bStale),
      };
      bloatScore = clampScore(bDup * 0.25 + bDead * 0.25 + bOversized * 0.2 + bDeps * 0.15 + bStale * 0.15);
    } else {
      const fixtureSloc = testBreakdown.fixture_or_snapshot.sloc + testBreakdown.mock_or_stub.sloc;
      const fixtureShare = totalSloc > 0 ? fixtureSloc / totalSloc : 0;
      const testCodeRatio =
        companionCodeSloc && companionCodeSloc > 0 ? totalSloc / companionCodeSloc : 0;

      const bDup = Math.min(100, dupPct * 3.5);
      const bHygiene = Math.min(
        100,
        skippedTests * 12 + sleepCalls * 8 + assertionFreeTestFiles.length * 18,
      );
      const bArtifacts = Math.min(100, unrefShare * 200 + Math.max(0, fixtureShare - 0.25) * 140);
      const bSizeAndDeps = Math.min(
        100,
        oversizedShare * 110 +
          Math.max(0, testCodeRatio - 2.0) * 20 +
          unusedDepShare * 100 +
          depBurden * 0.25,
      );

      bloatFactors = {
        duplication: clampScore(bDup),
        test_hygiene: clampScore(bHygiene),
        fixtures_mocks_and_unreferenced: clampScore(bArtifacts),
        size_ratio_and_deps: clampScore(bSizeAndDeps),
      };
      bloatScore = clampScore(bDup * 0.25 + bHygiene * 0.25 + bArtifacts * 0.25 + bSizeAndDeps * 0.25);
    }
  }

  return {
    target,
    area: selection.areaId,
    area_label: selection.label,
    files_scanned: scanned.length,
    loc: {
      without_dependencies: {
        sloc: totalSloc,
        total_lines: totalLines,
        comments: totalComments,
        blank: totalBlank,
        files: scanned.length,
      },
      with_dependencies: {
        sloc: locWithDeps,
        dependencies_sloc: depLoc.total_sloc,
        status: depLoc.status,
        ecosystem: depLoc.ecosystem,
        attribution: depLoc.attribution,
        direct_dependencies: depLoc.direct_count,
        transitive_dependencies: depLoc.transitive_count,
        total_dependency_packages: depLoc.total_packages,
        top_dependencies: depLoc.top_packages,
        missing_packages: depLoc.missing_packages,
        notes: depLoc.notes,
      },
    },
    complexity: {
      score: complexityScore,
      band: scoreBand(complexityScore),
      function_count: allFunctions.length,
      mean_cyclomatic: meanCyclomatic,
      p95_cyclomatic: p95Cyclomatic,
      max_cyclomatic: maxCyclomatic,
      p95_function_sloc: p95FnSloc,
      max_function_sloc: maxFnSloc,
      long_functions: longFnCount,
      max_nesting_depth: maxDepth,
      oversized_files: oversizedFiles.slice(0, 10),
      high_fanout_files: highFanoutFiles,
      hotspots: complexityHotspots,
    },
    simplification_candidates: simplificationCandidates.slice(0, 15),
    bloat: {
      score: bloatScore,
      band: scoreBand(bloatScore),
      factors: bloatFactors,
      duplication: {
        duplicated_lines: duplicates.duplicated_lines,
        percentage: dupPct,
        clusters: duplicates.top_clusters,
      },
      unreferenced_candidates: unreferencedCandidates.slice(0, 20),
      unused_direct_dependencies: unusedDirectDeps,
      commented_code_lines: commentedCodeLines,
      stale_markers: staleMarkers,
      ...(target === 'tests'
        ? {
            tests_breakdown: testBreakdown,
            companion_code_sloc: companionCodeSloc,
            test_to_code_ratio:
              companionCodeSloc && companionCodeSloc > 0
                ? Number((totalSloc / companionCodeSloc).toFixed(2))
                : null,
            skipped_tests: skippedTests,
            sleep_calls: sleepCalls,
            assertion_free_test_files: assertionFreeTestFiles.slice(0, 15),
          }
        : {}),
    },
  };
}
