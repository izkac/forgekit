/**
 * Delta complexity, duplication, bloat, and advisory note detectors for `quality.mjs`.
 *
 * All detectors operate strictly on added lines/functions in the diff so
 * pre-existing legacy code is never blamed on the current group.
 */

import fs from 'node:fs';
import path from 'node:path';

import {
  SOURCE_EXTENSIONS,
  classifyFile,
  listRepoFiles,
  toPosix,
} from './debloat/classify.mjs';
import {
  analyzeFileComplexity,
  detectDuplicates,
  stripLiteralsAndLineComments,
} from './debloat/metrics.mjs';

const COMMENTED_CODE_LINE_RE =
  /^\s*(?:\/\/|#)\s*(?:const|let|var|function|import|export|return|if\s*\(|for\s*\(|while\s*\(|class\s+|def\s+|fn\s+|func\s+|await\s+)/;
const STALE_MARKER_LINE_RE = /(?:\/\/|#|\/\*)\s*(?:TODO|FIXME|HACK|XXX)\b/;
const DEBUG_PRINT_RE = /\b(?:console\.log|console\.debug|dbg!|fmt\.Println|System\.out\.println)\s*\(/;
const SKIPPED_TEST_LINE_RE =
  /\b(?:(?:test|it|describe|suite|context)\.(?:skip|only)|xit|xdescribe|xtest|fit|fdescribe|t\.Skip\b)|@pytest\.mark\.skip|#\[ignore\b|@(?:Disabled|Ignore)\b/;
const SLEEP_TEST_LINE_RE =
  /\b(?:setTimeout\s*\(|sleep\s*\(|time\.sleep\s*\(|time\.Sleep\s*\(|Thread\.[Ss]leep\s*\(|thread::sleep\s*\(|tokio::time::sleep\s*\(|asyncio\.sleep\s*\()/;
const TEST_CASE_RE =
  /\b(?:test|it)\s*\(|(?:async\s+)?def\s+test_|func\s+Test[A-Z]|#\[(?:[A-Za-z0-9_]+::)*test\b|@Test\b|\[(?:Fact|Theory|Test)\]/;
const ASSERTION_RE =
  /\b(?:assert(?:\s*\(|\.[A-Za-z_]\w*|\s+[^\s])|expect\s*\(|should\.[A-Za-z_]\w*|t\.(?:Error|Fatal|Fail)\w*\s*\(|assert_eq!|assert_ne!|assert!|debug_assert(?:_eq|_ne)?!|pytest\.raises)/;
const EMPTY_CATCH_RE = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/;
const SECRET_SMOKE_RE =
  /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/;
const PRIVATE_FN_RE = /^\s*(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/;
const EXPORT_DECL_RE = /^\s*export\s+(?:async\s+)?(?:function|const|let|class)\s+([A-Za-z_$][\w$]*)/;
const ENTRYPOINT_STEMS = new Set(['index', 'main', 'app', 'server', 'cli', 'mod', 'lib', '__init__', 'setup']);
const CLI_PATH_RE = /(^|\/)(bin|scripts)(\/|$)|-cli\.[a-z]+$/i;

/**
 * @param {number} lineNo
 * @param {Array<[number, number]>} ranges
 * @returns {boolean}
 */
function inRanges(lineNo, ranges) {
  return ranges.some(([s, e]) => lineNo >= s && lineNo <= e);
}

/**
 * @param {number} start
 * @param {number} end
 * @param {Array<[number, number]>} ranges
 * @returns {boolean}
 */
function overlapsRanges(start, end, ranges) {
  return ranges.some(([s, e]) => !(end < s || start > e));
}

/**
 * Parse a `file:start-end` location emitted by `detectDuplicates`.
 * @param {string} loc
 */
function parseClusterLoc(loc) {
  const idx = loc.lastIndexOf(':');
  if (idx === -1) return null;
  const file = loc.slice(0, idx);
  const parts = loc.slice(idx + 1).split('-');
  const start = Number(parts[0]);
  const end = Number(parts[1] ?? parts[0]);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return { file, start, end };
}

/**
 * Compute base-vs-head per-function complexity and import fan-out deltas.
 * @param {Array<{ entry: { path: string }, bucket: string, ext: string, baseContent: string | null, headContent: string | null }>} records
 * @param {Record<string, number>} thresholds
 */
export function detectComplexityDelta(records, thresholds) {
  let deltaCyclomatic = 0;
  let maxCyclomatic = 0;
  /** @type {Array<{ file: string, name: string, line: number, cyclomatic: number, sloc: number, maxDepth: number }>} */
  const newOverThreshold = [];
  /** @type {Array<{ file: string, name: string, line: number, beforeCyclomatic: number, afterCyclomatic: number, beforeSloc: number, afterSloc: number, beforeDepth: number, afterDepth: number }>} */
  const worsenedFunctions = [];
  /** @type {Array<{ file: string, beforeImports: number, afterImports: number }>} */
  const fanoutAlerts = [];
  /** @type {Array<{ bucket: 'act' | 'note', kind: string, file: string, line: number, metric: string, detail: string }>} */
  const items = [];

  for (const rec of records) {
    if ((rec.bucket !== 'prod' && rec.bucket !== 'tests') || !SOURCE_EXTENSIONS.has(rec.ext) || rec.headContent === null) {
      continue;
    }
    const headCx = analyzeFileComplexity(rec.entry.path, rec.headContent, rec.ext);
    const baseCx = rec.baseContent !== null
      ? analyzeFileComplexity(rec.entry.path, rec.baseContent, rec.ext)
      : { imports: 0, max_depth: 0, total_branches: 0, functions: [] };

    const baseByName = new Map(baseCx.functions.map((f) => [f.name, f]));

    for (const fn of headCx.functions) {
      const prev = baseByName.get(fn.name);
      if (!prev) {
        deltaCyclomatic += fn.cyclomatic;
        if (fn.cyclomatic > maxCyclomatic) maxCyclomatic = fn.cyclomatic;
        const overCyc = fn.cyclomatic >= thresholds.maxCyclomaticActionable;
        const overSloc = fn.sloc > thresholds.longFunctionSloc;
        const overDepth = fn.max_depth >= thresholds.maxNestingDepth;
        if (overCyc || overSloc || overDepth) {
          newOverThreshold.push({
            file: rec.entry.path,
            name: fn.name,
            line: fn.line,
            cyclomatic: fn.cyclomatic,
            sloc: fn.sloc,
            maxDepth: fn.max_depth,
          });
          items.push({
            bucket: rec.bucket === 'prod' || overCyc ? 'act' : 'note',
            kind: 'complex_function',
            file: rec.entry.path,
            line: fn.line,
            metric: `cyclomatic ${fn.cyclomatic}, ${fn.sloc} SLOC, depth ${fn.max_depth}`,
            detail: `New function \`${fn.name}\` exceeds threshold`,
          });
        }
      } else {
        const diffCyc = fn.cyclomatic - prev.cyclomatic;
        if (diffCyc > 0) {
          deltaCyclomatic += diffCyc;
          if (fn.cyclomatic > maxCyclomatic) maxCyclomatic = fn.cyclomatic;
        }
        const grewCyc = fn.cyclomatic >= thresholds.maxCyclomaticActionable && fn.cyclomatic > prev.cyclomatic;
        const grewSloc = fn.sloc > thresholds.longFunctionSloc && fn.sloc > prev.sloc;
        const grewDepth = fn.max_depth >= thresholds.maxNestingDepth && fn.max_depth > prev.max_depth;
        if (grewCyc || grewSloc || grewDepth) {
          worsenedFunctions.push({
            file: rec.entry.path,
            name: fn.name,
            line: fn.line,
            beforeCyclomatic: prev.cyclomatic,
            afterCyclomatic: fn.cyclomatic,
            beforeSloc: prev.sloc,
            afterSloc: fn.sloc,
            beforeDepth: prev.max_depth,
            afterDepth: fn.max_depth,
          });
          items.push({
            bucket: rec.bucket === 'prod' ? 'act' : 'note',
            kind: 'worsened_function',
            file: rec.entry.path,
            line: fn.line,
            metric: `cyclomatic ${prev.cyclomatic}→${fn.cyclomatic}, SLOC ${prev.sloc}→${fn.sloc}, depth ${prev.max_depth}→${fn.max_depth}`,
            detail: `Modified function \`${fn.name}\` grew past complexity threshold`,
          });
        }
      }
    }

    if (headCx.imports > thresholds.highFanoutImports && headCx.imports > baseCx.imports) {
      fanoutAlerts.push({ file: rec.entry.path, beforeImports: baseCx.imports, afterImports: headCx.imports });
      items.push({
        bucket: 'note',
        kind: 'high_fanout',
        file: rec.entry.path,
        line: 1,
        metric: `imports ${baseCx.imports}→${headCx.imports}`,
        detail: `Import fan-out grew above ${thresholds.highFanoutImports}`,
      });
    }
  }

  return {
    complexity: {
      deltaCyclomatic,
      maxCyclomatic,
      newOverThreshold,
      worsenedFunctions,
      fanoutAlerts,
    },
    items,
  };
}

/**
 * Determine the top-level area prefix (e.g. `packages/cli` or `src`) for area-scoped repo matching.
 * @param {string} relPath
 * @returns {string}
 */
function areaPrefix(relPath) {
  const parts = toPosix(relPath).split('/');
  if (parts.length >= 2 && ['packages', 'apps', 'services', 'crates', 'libs', 'skills'].includes(parts[0])) {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts.length >= 2 ? parts[0] : '';
}

/**
 * @param {'act' | 'note'} bucket
 * @param {string} kind
 * @param {string} file
 * @param {number} line
 * @param {string} metric
 * @param {string} detail
 */
function makeItem(bucket, kind, file, line, metric, detail) {
  return { bucket, kind, file, line, metric, detail };
}

/**
 * Deduplicate adjacent rolling-window duplicate hits on the same primary file.
 * @param {Array<{ file: string, line: number }>} emitted
 * @param {string} file
 * @param {number} line
 * @param {number} windowSize
 */
function isAdjacentDuplicate(emitted, file, line, windowSize) {
  return emitted.some((e) => e.file === file && Math.abs(e.line - line) <= windowSize);
}

/**
 * Detect intra-diff duplication (prod and tests separately) and diff-vs-repo duplication.
 * @param {string} cwd
 * @param {Array<{ entry: { path: string }, bucket: string, ext: string, headContent: string | null, diff: { addedRanges: Array<[number, number]> } }>} records
 * @param {{ windowSize: number, wholeRepo?: boolean }} opts
 */
export function detectDiffDuplication(cwd, records, opts) {
  const windowSize = opts.windowSize;
  const rangesByFile = new Map(records.map((r) => [r.entry.path, r.diff.addedRanges]));

  /** @type {Array<{ locations: string[], lines: number, occurrences: number, preview: string, scope: string }>} */
  const intraDiff = [];
  /** @type {Array<{ locations: string[], lines: number, occurrences: number, preview: string }>} */
  const vsRepo = [];
  /** @type {Array<{ bucket: 'act' | 'note', kind: string, file: string, line: number, metric: string, detail: string }>} */
  const items = [];
  /** @type {Array<{ file: string, line: number }>} */
  const seenIntra = [];
  /** @type {Array<{ file: string, line: number }>} */
  const seenRepo = [];
  let duplicatedLines = 0;

  for (const scope of ['prod', 'tests']) {
    const scopeItems = records
      .filter((r) => r.bucket === scope && SOURCE_EXTENSIONS.has(r.ext) && r.headContent !== null)
      .map((r) => ({ file: r.entry.path, content: /** @type {string} */ (r.headContent), ext: r.ext }));
    if (scopeItems.length === 0) continue;

    const dup = detectDuplicates(scopeItems, windowSize);
    for (const c of dup.top_clusters) {
      const parsed = c.locations.map(parseClusterLoc).filter(Boolean);
      const overlapping = parsed.filter((loc) =>
        overlapsRanges(loc.start, loc.end, rangesByFile.get(loc.file) ?? []),
      );
      if (overlapping.length < 2) continue;
      if (isAdjacentDuplicate(seenIntra, overlapping[0].file, overlapping[0].start, windowSize)) continue;
      seenIntra.push({ file: overlapping[0].file, line: overlapping[0].start });
      intraDiff.push({ ...c, scope });
      duplicatedLines += (overlapping.length - 1) * c.lines;
      items.push(
        makeItem(
          'act',
          'duplicate_intra_diff',
          overlapping[0].file,
          overlapping[0].start,
          `${overlapping.length} copies × ${c.lines}+ lines`,
          `Duplicated ${scope} block within diff: ${c.locations.join(', ')}`,
        ),
      );
    }
  }

  // Diff-vs-repo duplication for production source files
  const prodDiffRecords = records.filter(
    (r) => r.bucket === 'prod' && SOURCE_EXTENSIONS.has(r.ext) && r.headContent !== null && r.diff.addedRanges.length > 0,
  );
  if (prodDiffRecords.length > 0) {
    const diffPaths = new Set(prodDiffRecords.map((r) => r.entry.path));
    const exts = new Set(prodDiffRecords.map((r) => r.ext));
    const prefixes = new Set(prodDiffRecords.map((r) => areaPrefix(r.entry.path)));

    const repoFiles = listRepoFiles(cwd);
    /** @type {Array<{ file: string, content: string, ext: string }>} */
    const repoItems = [];
    for (const rel of repoFiles) {
      if (diffPaths.has(rel)) continue;
      const cls = classifyFile(rel);
      if (cls.kind !== 'code' || !exts.has(cls.ext)) continue;
      if (!opts.wholeRepo && !prefixes.has(areaPrefix(rel))) continue;
      const full = path.join(cwd, ...rel.split('/'));
      try {
        const st = fs.statSync(full);
        if (!st.isFile() || st.size > 512 * 1024) continue;
        repoItems.push({ file: rel, content: fs.readFileSync(full, 'utf8'), ext: cls.ext });
      } catch {
        /* skip unreadable */
      }
    }

    if (repoItems.length > 0) {
      const diffItems = prodDiffRecords.map((r) => ({
        file: r.entry.path,
        content: /** @type {string} */ (r.headContent),
        ext: r.ext,
      }));
      const combined = detectDuplicates([...diffItems, ...repoItems], windowSize);
      for (const c of combined.top_clusters) {
        const parsed = c.locations.map(parseClusterLoc).filter(Boolean);
        const inDiff = parsed.filter(
          (loc) => diffPaths.has(loc.file) && overlapsRanges(loc.start, loc.end, rangesByFile.get(loc.file) ?? []),
        );
        const inRepo = parsed.filter((loc) => !diffPaths.has(loc.file));
        if (inDiff.length === 0 || inRepo.length === 0) continue;
        if (isAdjacentDuplicate(seenRepo, inDiff[0].file, inDiff[0].start, windowSize)) continue;
        seenRepo.push({ file: inDiff[0].file, line: inDiff[0].start });
        vsRepo.push(c);
        duplicatedLines += inDiff.length * c.lines;
        items.push(
          makeItem(
            'act',
            'duplicate_vs_repo',
            inDiff[0].file,
            inDiff[0].start,
            `${c.lines}+ lines matching ${inRepo[0].file}:${inRepo[0].start}`,
            `Added block duplicates existing code at ${inRepo[0].file}:${inRepo[0].start}-${inRepo[0].end} — consider reusing it`,
          ),
        );
      }
    }
  }

  return {
    duplication: { intraDiff, vsRepo, duplicatedLines },
    items,
  };
}

/**
 * Check if a TODO/FIXME line matches a registered deferral or finding phrase.
 * @param {string} lineText
 * @param {string[]} knownDeferrals
 */
function matchesKnownDeferral(lineText, knownDeferrals) {
  const low = lineText.toLowerCase();
  return knownDeferrals.some((d) => {
    const token = String(d || '').trim().toLowerCase();
    return token.length >= 4 && (low.includes(token) || token.includes(low.replace(/^.*?todo[:\s-]*/i, '').trim()));
  });
}

/**
 * Scan added lines for commented-out code, debug output, unregistered TODOs,
 * test hygiene defects, empty catches, and smoke-level secrets.
 * @param {Array<{ entry: { path: string, status: string, untracked: boolean }, bucket: string, ext: string, headContent: string | null, diff: { addedRanges: Array<[number, number]> } }>} records
 * @param {{ knownDeferrals?: string[] }} opts
 */
export function detectAddedLineSmells(records, opts = {}) {
  const knownDeferrals = opts.knownDeferrals ?? [];
  /** @type {Array<{ bucket: 'act' | 'note', kind: string, file: string, line: number, metric: string, detail: string }>} */
  const items = [];

  for (const rec of records) {
    if ((rec.bucket !== 'prod' && rec.bucket !== 'tests') || !SOURCE_EXTENSIONS.has(rec.ext) || rec.headContent === null) {
      continue;
    }
    const lines = rec.headContent.split(/\r?\n/);
    const ranges = rec.diff.addedRanges;
    const isCli = CLI_PATH_RE.test(rec.entry.path);

    for (let idx = 0; idx < lines.length; idx += 1) {
      const lineNo = idx + 1;
      if (!inRanges(lineNo, ranges)) continue;
      const raw = lines[idx];
      const cleaned = stripLiteralsAndLineComments(raw, rec.ext);

      if (rec.bucket === 'prod') {
        if (COMMENTED_CODE_LINE_RE.test(raw)) {
          items.push(makeItem('act', 'commented_code', rec.entry.path, lineNo, 'commented-out code', `Added commented-out code: ${raw.trim().slice(0, 80)}`));
        }
        if (!isCli && DEBUG_PRINT_RE.test(cleaned)) {
          items.push(makeItem('act', 'debug_output', rec.entry.path, lineNo, 'debug print', `Added debug output in production file: ${raw.trim().slice(0, 80)}`));
        }
        if (STALE_MARKER_LINE_RE.test(raw) && !matchesKnownDeferral(raw, knownDeferrals)) {
          items.push(makeItem('act', 'unregistered_todo', rec.entry.path, lineNo, 'unregistered TODO/FIXME', `Added marker with no matching deferral/finding: ${raw.trim().slice(0, 80)}`));
        }
        if (EMPTY_CATCH_RE.test(cleaned)) {
          items.push(makeItem('note', 'empty_catch', rec.entry.path, lineNo, 'empty catch', 'Swallowed error in empty catch block'));
        }
      }

      if (rec.bucket === 'tests') {
        if (SKIPPED_TEST_LINE_RE.test(cleaned)) {
          items.push(makeItem('act', 'test_hygiene', rec.entry.path, lineNo, 'skipped/focused test', `Added skipped or focused test: ${raw.trim().slice(0, 80)}`));
        }
        if (SLEEP_TEST_LINE_RE.test(cleaned)) {
          items.push(makeItem('act', 'test_hygiene', rec.entry.path, lineNo, 'sleep in test', `Added fixed sleep/setTimeout in test: ${raw.trim().slice(0, 80)}`));
        }
      }

      if (SECRET_SMOKE_RE.test(raw)) {
        items.push(makeItem('note', 'secret_smoke', rec.entry.path, lineNo, 'token/key pattern', 'Smoke check: added line matches a credential/token pattern (verify not a real secret)'));
      }
    }

    // Assertion-free newly added test file
    if (rec.bucket === 'tests' && (rec.entry.untracked || rec.entry.status === 'A')) {
      const strippedAll = lines.map((l) => stripLiteralsAndLineComments(l, rec.ext)).join('\n');
      if (TEST_CASE_RE.test(rec.headContent) && !ASSERTION_RE.test(strippedAll)) {
        items.push({
          bucket: 'act',
          kind: 'test_hygiene',
          file: rec.entry.path,
          line: 1,
          metric: 'assertion-free test file',
          detail: 'Newly added test file declares test cases with no detected assertions',
        });
      }
    }
  }

  return items;
}

/**
 * Build a repo-wide text corpus of source/config files for reference counting.
 * @param {string} cwd
 * @param {Set<string>} excludePaths
 * @returns {string}
 */
function buildRepoReferenceCorpus(cwd, excludePaths) {
  const parts = [];
  for (const rel of listRepoFiles(cwd)) {
    if (excludePaths.has(rel)) continue;
    const ext = path.posix.extname(rel).toLowerCase();
    if (!SOURCE_EXTENSIONS.has(ext) && ext !== '.json') continue;
    const full = path.join(cwd, ...rel.split('/'));
    try {
      const st = fs.statSync(full);
      if (!st.isFile() || st.size > 512 * 1024) continue;
      parts.push(fs.readFileSync(full, 'utf8'));
    } catch {
      /* skip */
    }
  }
  return parts.join('\n');
}

/**
 * Count whole-word matches of `ident` in `text`.
 * @param {string} text
 * @param {string} ident
 */
function countWordRefs(text, ident) {
  const escaped = ident.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return (text.match(new RegExp(`\\b${escaped}\\b`, 'g')) ?? []).length;
}

/**
 * Collect package.json declared entrypoints (stem names).
 * @param {string} cwd
 * @returns {Set<string>}
 */
function readDeclaredEntrypointStems(cwd) {
  /** @type {Set<string>} */
  const stems = new Set();
  const pkgPath = path.join(cwd, 'package.json');
  if (!fs.existsSync(pkgPath)) return stems;
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const addVal = (v) => {
      if (typeof v === 'string') {
        stems.add(path.posix.basename(toPosix(v)).replace(/\.[^.]+$/, ''));
      } else if (v && typeof v === 'object') {
        for (const inner of Object.values(v)) addVal(inner);
      }
    };
    addVal(pkg.main);
    addVal(pkg.module);
    addVal(pkg.bin);
    addVal(pkg.exports);
  } catch {
    /* ignore */
  }
  return stems;
}

/**
 * Detect dead new private helpers/files, new public exports, single-use wrappers,
 * scope-creep files, oversized groups, new dependencies, and missing test diffs.
 *
 * @param {string} cwd
 * @param {Array<{ entry: { path: string, status: string, untracked: boolean }, bucket: string, ext: string, headContent: string | null, diff: { addedRanges: Array<[number, number]> } }>} records
 * @param {{
 *   size: any,
 *   thresholds: Record<string, number>,
 *   plannedFiles?: string[],
 *   spineOwners?: string[],
 * }} opts
 */
export function detectSymbolsAndNotes(cwd, records, opts) {
  /** @type {Array<{ bucket: 'act' | 'note', kind: string, file: string, line: number, metric: string, detail: string }>} */
  const items = [];
  const planned = new Set((opts.plannedFiles ?? []).map((p) => toPosix(p)));
  const spineText = (opts.spineOwners ?? []).join('\n');
  const prodRecords = records.filter(
    (r) => r.bucket === 'prod' && SOURCE_EXTENSIONS.has(r.ext) && r.headContent !== null,
  );

  const touchedPaths = new Set(records.map((r) => r.entry.path));
  const externalCorpus = prodRecords.length > 0 ? buildRepoReferenceCorpus(cwd, touchedPaths) : '';
  const allDiffText = records.map((r) => r.headContent ?? '').join('\n');
  const fullCorpus = `${externalCorpus}\n${allDiffText}`;
  const declaredEntrypoints = readDeclaredEntrypointStems(cwd);

  for (const rec of prodRecords) {
    const content = /** @type {string} */ (rec.headContent);
    const lines = content.split(/\r?\n/);
    const ranges = rec.diff.addedRanges;

    // Dead new private functions inside the file
    for (let idx = 0; idx < lines.length; idx += 1) {
      const lineNo = idx + 1;
      if (!inRanges(lineNo, ranges)) continue;
      const raw = lines[idx];
      if (/^\s*export\b/.test(raw)) {
        const em = raw.match(EXPORT_DECL_RE);
        if (em) {
          const name = em[1];
          items.push({
            bucket: 'note',
            kind: 'new_public_export',
            file: rec.entry.path,
            line: lineNo,
            metric: `export ${name}`,
            detail: `New exported symbol \`${name}\``,
          });
          // Single-use wrapper / thin pass-through check
          const otherRefs = countWordRefs(fullCorpus, name) - countWordRefs(content, name);
          const snippet = lines.slice(idx, Math.min(lines.length, idx + 4)).join(' ');
          const isThinWrapper =
            /^\s*export\s+(?:async\s+)?function\s+/.test(raw) &&
            /\{\s*return\s+[A-Za-z_$][\w$.]*\([^)]*\);\s*\}/.test(snippet);
          if (isThinWrapper || otherRefs === 0) {
            items.push({
              bucket: 'note',
              kind: 'single_use_abstraction',
              file: rec.entry.path,
              line: lineNo,
              metric: isThinWrapper ? 'thin pass-through wrapper' : '0 external call sites',
              detail: `Exported \`${name}\` looks like a single-use or thin abstraction — verify it earns its layer`,
            });
          }
        }
        continue;
      }

      const pm = raw.match(PRIVATE_FN_RE);
      if (pm) {
        const fnName = pm[1];
        if (countWordRefs(content, fnName) <= 1) {
          items.push({
            bucket: 'act',
            kind: 'dead_new_symbol',
            file: rec.entry.path,
            line: lineNo,
            metric: '0 call sites',
            detail: `Newly added private function \`${fnName}\` is never called`,
          });
        }
      }
    }

    // Dead new file check (only when file is newly added and not an entrypoint/CLI/spine owner)
    if (rec.entry.untracked || rec.entry.status === 'A') {
      const base = path.posix.basename(rec.entry.path);
      const stem = base.replace(/\.[^.]+$/, '');
      const isEntry =
        ENTRYPOINT_STEMS.has(stem.toLowerCase()) ||
        CLI_PATH_RE.test(rec.entry.path) ||
        declaredEntrypoints.has(stem) ||
        spineText.includes(rec.entry.path) ||
        spineText.includes(base);
      if (!isEntry && stem.length >= 3) {
        const otherFilesText =
          externalCorpus +
          '\n' +
          records
            .filter((other) => other.entry.path !== rec.entry.path)
            .map((other) => other.headContent ?? '')
            .join('\n');
        const escaped = stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const refRe = new RegExp(`['"/\\\\]${escaped}(?:\\.[a-z0-9]+)?['"\\s)]`, 'i');
        if (!refRe.test(otherFilesText)) {
          items.push({
            bucket: 'act',
            kind: 'dead_new_file',
            file: rec.entry.path,
            line: 1,
            metric: '0 importers',
            detail: `Newly added file \`${rec.entry.path}\` has no detected import references`,
          });
        }
      }
    }
  }

  // Scope-creep check against brief.md / tasks.md file list
  if (planned.size > 0) {
    for (const rec of records) {
      if (rec.bucket !== 'prod' && rec.bucket !== 'tests') continue;
      const matched =
        planned.has(rec.entry.path) ||
        [...planned].some((p) => rec.entry.path.endsWith(`/${p}`) || p.endsWith(`/${rec.entry.path}`));
      if (!matched) {
        items.push({
          bucket: 'note',
          kind: 'scope_creep_file',
          file: rec.entry.path,
          line: 1,
          metric: 'outside planned files',
          detail: `File \`${rec.entry.path}\` is not named in the unit brief or task list`,
        });
      }
    }
  }

  if (opts.size.prod.addedSloc > opts.thresholds.oversizedGroupProdSloc) {
    items.push(makeItem('note', 'oversized_group', '(group)', 1, `+${opts.size.prod.addedSloc} prod SLOC`, `Group added over ${opts.thresholds.oversizedGroupProdSloc} prod SLOC — consider splitting future groups`));
  }

  if (opts.size.newDeps.added.length > 0) {
    items.push(makeItem('note', 'new_dependency', 'package.json', 1, `${opts.size.newDeps.added.length} new dep(s)`, `Added direct dependency: ${opts.size.newDeps.added.join(', ')}`));
  }

  if (opts.size.prod.addedSloc >= 50 && opts.size.tests.addedSloc === 0) {
    items.push(makeItem('note', 'missing_test_diff', '(group)', 1, `+${opts.size.prod.addedSloc} prod / 0 test SLOC`, 'Significant production code added with zero test SLOC in this diff'));
  }

  return items;
}
