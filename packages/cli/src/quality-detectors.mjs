/**
 * Delta complexity, duplication, bloat, and advisory note detectors for `quality.mjs`.
 *
 * All detectors operate strictly on added lines/functions in the diff so
 * pre-existing legacy code is never blamed on the current group.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

import {
  SOURCE_EXTENSIONS,
  classifyFile,
  findRustTestLineIndices,
  listRepoFiles,
  toPosix,
} from './debloat/classify.mjs';
import {
  analyzeFileComplexity,
  collectDeclaredEntrypoints,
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
  /(?<![.\w$])setTimeout\s*\(|\b(?:sleep\s*\(|time\.sleep\s*\(|time\.Sleep\s*\(|Thread\.[Ss]leep\s*\(|thread::sleep\s*\(|tokio::time::sleep\s*\(|asyncio\.sleep\s*\()/;
const RAF_STUB_RE = /\b(?:stubGlobal|spyOn|defineProperty)\s*\(\s*['"]requestAnimationFrame['"]/;
const TEST_CASE_RE =
  /\b(?:test|it)\s*\(|(?:async\s+)?def\s+test_|func\s+Test[A-Z]|#\[(?:[A-Za-z0-9_]+::)*test\b|@Test\b|\[(?:Fact|Theory|Test)\]/;
const ASSERTION_RE =
  /\b(?:assert(?:\s*\(|\.[A-Za-z_]\w*|\s+[^\s])|expect\s*\(|should\.[A-Za-z_]\w*|t\.(?:Error|Fatal|Fail)\w*\s*\(|assert_eq!|assert_ne!|assert!|debug_assert(?:_eq|_ne)?!|pytest\.raises)/;
const EMPTY_CATCH_RE = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/;
const SECRET_SMOKE_RE =
  /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/;
const PRIVATE_FN_RE = /^\s*(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/;
const EXPORT_DECL_RE = /^\s*export\s+(?:async\s+)?(?:function|const|let|class)\s+([A-Za-z_$][\w$]*)/;
const ENTRYPOINT_STEMS = new Set(['index', 'main', 'app', 'server', 'cli', 'mod', 'lib', 'build', '__init__', 'setup']);
const ARTIFACT_JSON_RE = /(^|\/)(evidence|snapshots|__snapshots__)(\/|$)/i;
const CLI_PATH_RE = /(^|\/)(bin|scripts|fuzz)(\/|$)|-cli\.[a-z]+$/i;
const SCRIPT_MAIN_RE = /^(?:#!|\s*if\s+__name__\s*==\s*['"]__main__['"]\s*:)/m;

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
 * Control-flow nesting of a function body. `analyzeFileComplexity` counts the
 * function's own opening `{` as depth 1, and braces also nest for data literals
 * (`json!({ [ { … } ] })`) and plain blocks; each real control level adds a
 * branch, so cap by branch count.
 * ponytail: brace-depth heuristic; a parser-backed depth would be exact.
 * @param {{ max_depth: number, cyclomatic: number }} f
 */
function controlDepth(f) {
  return Math.min(Math.max(0, f.max_depth - 1), Math.max(0, f.cyclomatic - 1));
}

function groupByName(functions) {
  const pool = new Map();
  for (const f of functions) pool.set(f.name, [...(pool.get(f.name) ?? []), f]);
  return pool;
}

/**
 * Base twin of a head function. Names repeat in one file (Rust's several `new`
 * in different impl blocks), so an unchanged same-name twin wins, then file
 * order; each base function pairs once.
 * ponytail: no impl/class scoping; pair by qualified name if a language needs it
 */
function takeBaseMatch(pool, fn) {
  const list = pool.get(fn.name);
  if (!list?.length) return undefined;
  const same = list.findIndex((f) => f.cyclomatic === fn.cyclomatic && f.sloc === fn.sloc);
  return list.splice(same >= 0 ? same : 0, 1)[0];
}

/**
 * Hotspot ratchet: an already-oversized prod function may not grow at all
 * (+1 branch is how 159 became 161); new logic belongs in a helper. Records a
 * `hotspot_growth` act item or a `hotspotsReduced` entry.
 * @returns {boolean} true when it emitted `hotspot_growth`, which replaces
 *   `worsened_function`; otherwise the normal worsened check still runs
 */
function recordHotspotChange(rec, fn, prev, thresholds, items, hotspotsReduced, effectiveBucket = rec.bucket) {
  const isHotspot =
    effectiveBucket === 'prod' && (prev.cyclomatic >= thresholds.hotspotCyclomatic || prev.sloc >= thresholds.hotspotSloc);
  if (!isHotspot) return false;
  const diffCyc = fn.cyclomatic - prev.cyclomatic;
  const diffSloc = fn.sloc - prev.sloc;
  if (diffCyc >= 1 || diffSloc >= thresholds.hotspotGrowthSloc) {
    items.push({
      bucket: 'act',
      kind: 'hotspot_growth',
      file: rec.entry.path,
      line: fn.line,
      metric: `cyclomatic ${prev.cyclomatic}→${fn.cyclomatic}, SLOC ${prev.sloc}→${fn.sloc}`,
      detail: `Hotspot \`${fn.name}\` grew — move the new logic into a helper`,
    });
    return true;
  }
  if (diffCyc < 0 || diffSloc < 0) {
    hotspotsReduced.push({
      file: rec.entry.path,
      name: fn.name,
      line: fn.line,
      beforeCyclomatic: prev.cyclomatic,
      afterCyclomatic: fn.cyclomatic,
      beforeSloc: prev.sloc,
      afterSloc: fn.sloc,
    });
  }
  return false;
}

/**
 * Compute base-vs-head per-function complexity and import fan-out deltas.
 * @param {Array<{ entry: { path: string }, bucket: string, ext: string, baseContent: string | null, headContent: string | null }>} records
 * @param {Record<string, number>} thresholds
 */
export function detectComplexityDelta(records, thresholds) {
  let deltaCyclomatic = 0;
  let maxCyclomatic = 0;
  /** Owner of `maxCyclomatic`: can be a function not flagged (already over, grew by 1). */
  /** @type {{ file: string, name: string, line: number, cyclomatic: number } | null} */
  let maxFunction = null;
  /** @type {Array<{ file: string, name: string, line: number, cyclomatic: number, sloc: number, maxDepth: number }>} */
  const newOverThreshold = [];
  /** @type {Array<{ file: string, name: string, line: number, beforeCyclomatic: number, afterCyclomatic: number, beforeSloc: number, afterSloc: number, beforeDepth: number, afterDepth: number }>} */
  const worsenedFunctions = [];
  /** @type {Array<{ file: string, beforeImports: number, afterImports: number }>} */
  const fanoutAlerts = [];
  /** @type {Array<{ file: string, name: string, line: number, beforeCyclomatic: number, afterCyclomatic: number, beforeSloc: number, afterSloc: number }>} */
  const hotspotsReduced = [];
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
    const rustTestLines =
      rec.bucket === 'prod' && RS_EXTS.has(rec.ext)
        ? findRustTestLineIndices(rec.headContent.split(/\r?\n/))
        : null;

    const basePool = groupByName(baseCx.functions);

    for (const fn of headCx.functions) {
      const prev = takeBaseMatch(basePool, fn);
      const effectiveBucket = rustTestLines?.has(fn.line - 1) ? 'tests' : rec.bucket;
      const bodyDepth = controlDepth(fn);
      const prevBodyDepth = prev ? controlDepth(prev) : 0;
      if (!prev) {
        deltaCyclomatic += fn.cyclomatic;
        if (fn.cyclomatic > maxCyclomatic) {
          maxCyclomatic = fn.cyclomatic;
          maxFunction = { file: rec.entry.path, name: fn.name, line: fn.line, cyclomatic: fn.cyclomatic };
        }
        const overCyc = fn.cyclomatic >= thresholds.maxCyclomaticActionable;
        const overSloc = fn.sloc > thresholds.longFunctionSloc;
        const overDepth = bodyDepth >= thresholds.maxNestingDepth;
        if (overCyc || overSloc || overDepth) {
          newOverThreshold.push({
            file: rec.entry.path,
            name: fn.name,
            line: fn.line,
            cyclomatic: fn.cyclomatic,
            sloc: fn.sloc,
            maxDepth: bodyDepth,
          });
          items.push({
            bucket: effectiveBucket === 'prod' || overCyc ? 'act' : 'note',
            kind: 'complex_function',
            file: rec.entry.path,
            line: fn.line,
            metric: `cyclomatic ${fn.cyclomatic}, ${fn.sloc} SLOC, depth ${bodyDepth}`,
            detail: `New function \`${fn.name}\` exceeds threshold`,
          });
        }
      } else {
        const diffCyc = fn.cyclomatic - prev.cyclomatic;
        const diffSloc = fn.sloc - prev.sloc;
        const diffDepth = bodyDepth - prevBodyDepth;
        if (diffCyc > 0) {
          deltaCyclomatic += diffCyc;
          if (fn.cyclomatic > maxCyclomatic) {
            maxCyclomatic = fn.cyclomatic;
            maxFunction = { file: rec.entry.path, name: fn.name, line: fn.line, cyclomatic: fn.cyclomatic };
          }
        }
        // hotspot_growth replaces worsened_function for that function.
        if (recordHotspotChange(rec, fn, prev, thresholds, items, hotspotsReduced, effectiveBucket)) continue;
        const wasOver =
          prev.cyclomatic >= thresholds.maxCyclomaticActionable ||
          prev.sloc > thresholds.longFunctionSloc ||
          prevBodyDepth >= thresholds.maxNestingDepth;
        const nowOverCyc = fn.cyclomatic >= thresholds.maxCyclomaticActionable;
        const nowOverSloc = fn.sloc > thresholds.longFunctionSloc;
        const nowOverDepth = bodyDepth >= thresholds.maxNestingDepth;
        const crossedIntoOver = !wasOver && (nowOverCyc || nowOverSloc || nowOverDepth);
        const meaningfullyWorsened =
          wasOver &&
          ((nowOverCyc && diffCyc >= 2) ||
            (nowOverSloc && diffSloc >= 10) ||
            (nowOverDepth && diffDepth >= 1));
        if (crossedIntoOver || meaningfullyWorsened) {
          worsenedFunctions.push({
            file: rec.entry.path,
            name: fn.name,
            line: fn.line,
            beforeCyclomatic: prev.cyclomatic,
            afterCyclomatic: fn.cyclomatic,
            beforeSloc: prev.sloc,
            afterSloc: fn.sloc,
            beforeDepth: prevBodyDepth,
            afterDepth: bodyDepth,
          });
          items.push({
            bucket: effectiveBucket === 'prod' ? 'act' : 'note',
            kind: 'worsened_function',
            file: rec.entry.path,
            line: fn.line,
            metric: `cyclomatic ${prev.cyclomatic}→${fn.cyclomatic}, SLOC ${prev.sloc}→${fn.sloc}, depth ${prevBodyDepth}→${bodyDepth}`,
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
      maxFunction,
      newOverThreshold,
      worsenedFunctions,
      hotspotsReduced,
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
 * Extract normalized rolling-window digests for one source file.
 * When `firstNormFilter` is provided, only windows whose first significant line
 * appears in the filter set are hashed — mathematically identical matches at a
 * fraction of the CPU cost on large repos.
 * @param {string} content
 * @param {string} ext
 * @param {number} windowSize
 * @param {Set<string> | null} [firstNormFilter]
 */
function fileWindowDigests(content, ext, windowSize, firstNormFilter = null) {
  const rawLines = content.split(/\r?\n/);
  /** @type {Array<{ lineNo: number, norm: string, raw: string }>} */
  const sig = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const stripped = stripLiteralsAndLineComments(rawLines[i], ext).trim();
    if (!stripped || /^[{}()[\];,]+$/.test(stripped)) continue;
    const norm = stripped.replace(/\b\d+(?:\.\d+)?\b/g, '0').replace(/\s+/g, ' ');
    if (norm.length >= 6) sig.push({ lineNo: i + 1, norm, raw: rawLines[i].trim() });
  }
  /** @type {Array<{ digest: string, start: number, end: number, preview: string, firstNorm: string }>} */
  const out = [];
  for (let i = 0; i <= sig.length - windowSize; i += 1) {
    const firstNorm = sig[i].norm;
    if (firstNormFilter && !firstNormFilter.has(firstNorm)) continue;
    const slice = sig.slice(i, i + windowSize);
    const digest = createHash('sha1').update(slice.map((s) => s.norm).join('\n')).digest('hex').slice(0, 16);
    out.push({
      digest,
      start: slice[0].lineNo,
      end: slice[windowSize - 1].lineNo,
      preview: slice[0].raw.slice(0, 90),
      firstNorm,
    });
  }
  return out;
}

/**
 * Match added diff windows directly against repo files without being blinded by
 * pre-existing repo-vs-repo duplicate clusters.
 * @param {Array<{ file: string, content: string, ext: string }>} diffItems
 * @param {Array<{ file: string, content: string, ext: string }>} repoItems
 * @param {Map<string, Array<[number, number]>>} rangesByFile
 * @param {number} windowSize
 */
function findDiffVsRepoDuplicates(diffItems, repoItems, rangesByFile, windowSize, rustTestByFile = new Map()) {
  /** @type {Map<string, Array<{ file: string, start: number, end: number, preview: string }>>} */
  const diffIndex = new Map();
  /** @type {Set<string>} */
  const firstNorms = new Set();
  for (const item of diffItems) {
    const ranges = rangesByFile.get(item.file) ?? [];
    const testLines = rustTestByFile.get(item.file);
    for (const w of fileWindowDigests(item.content, item.ext, windowSize)) {
      if (!overlapsRanges(w.start, w.end, ranges)) continue;
      if (testLines && testLines.has(w.start - 1)) continue;
      firstNorms.add(w.firstNorm);
      const list = diffIndex.get(w.digest);
      const entry = { file: item.file, start: w.start, end: w.end, preview: w.preview };
      if (list) list.push(entry);
      else diffIndex.set(w.digest, [entry]);
    }
  }
  if (diffIndex.size === 0) return [];

  /** @type {Map<string, { inDiff: Array<{ file: string, start: number, end: number, preview: string }>, inRepo: Array<{ file: string, start: number, end: number }> }>} */
  const matched = new Map();
  for (const repo of repoItems) {
    for (const w of fileWindowDigests(repo.content, repo.ext, windowSize, firstNorms)) {
      const hits = diffIndex.get(w.digest);
      if (!hits) continue;
      let rec = matched.get(w.digest);
      if (!rec) {
        rec = { inDiff: hits, inRepo: [] };
        matched.set(w.digest, rec);
      }
      if (rec.inRepo.length < 5) rec.inRepo.push({ file: repo.file, start: w.start, end: w.end });
    }
  }

  const clusters = [];
  for (const { inDiff, inRepo } of matched.values()) {
    clusters.push({
      inDiff,
      inRepo,
      locations: [
        ...inDiff.slice(0, 2).map((d) => `${d.file}:${d.start}-${d.end}`),
        ...inRepo.slice(0, 3).map((r) => `${r.file}:${r.start}-${r.end}`),
      ],
      lines: windowSize,
      occurrences: inDiff.length + inRepo.length,
      preview: inDiff[0].preview,
    });
  }
  return clusters;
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

  /** @type {Map<string, Set<number>>} */
  const rustTestByFile = new Map();
  for (const rec of records) {
    if (rec.bucket === 'prod' && RS_EXTS.has(rec.ext) && rec.headContent !== null) {
      const testLines = findRustTestLineIndices(rec.headContent.split(/\r?\n/));
      if (testLines.size > 0) rustTestByFile.set(rec.entry.path, testLines);
    }
  }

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
      const allInRustTests =
        scope === 'prod' &&
        overlapping.every((loc) => rustTestByFile.get(loc.file)?.has(loc.start - 1) === true);
      const effectiveScope = allInRustTests ? 'tests' : scope;
      intraDiff.push({ ...c, scope: effectiveScope });
      duplicatedLines += (overlapping.length - 1) * c.lines;
      items.push(
        makeItem(
          effectiveScope === 'prod' ? 'act' : 'note',
          'duplicate_intra_diff',
          overlapping[0].file,
          overlapping[0].start,
          `${overlapping.length} copies × ${c.lines}+ lines`,
          `Duplicated ${effectiveScope} block within diff: ${c.locations.join(', ')}`,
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
    const isTestPath = typeof opts.isTestPath === 'function' ? opts.isTestPath : () => false;

    const repoFiles = Array.isArray(opts.repoFiles) ? opts.repoFiles : listRepoFiles(cwd);
    /** @type {Array<{ file: string, content: string, ext: string }>} */
    const repoItems = [];
    for (const rel of repoFiles) {
      if (diffPaths.has(rel)) continue;
      const cls = classifyFile(rel);
      if (cls.kind !== 'code' || !exts.has(cls.ext) || isTestPath(rel)) continue;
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
      const repoClusters = findDiffVsRepoDuplicates(diffItems, repoItems, rangesByFile, windowSize, rustTestByFile);
      for (const c of repoClusters) {
        if (isAdjacentDuplicate(seenRepo, c.inDiff[0].file, c.inDiff[0].start, windowSize)) continue;
        seenRepo.push({ file: c.inDiff[0].file, line: c.inDiff[0].start });
        vsRepo.push({ locations: c.locations, lines: c.lines, occurrences: c.occurrences, preview: c.preview });
        duplicatedLines += c.inDiff.length * c.lines;
        items.push(
          makeItem(
            'act',
            'duplicate_vs_repo',
            c.inDiff[0].file,
            c.inDiff[0].start,
            `${c.lines}+ lines matching ${c.inRepo[0].file}:${c.inRepo[0].start}`,
            `Added block duplicates existing code at ${c.inRepo[0].file}:${c.inRepo[0].start}-${c.inRepo[0].end} — consider reusing it`,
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
 * Check if a stale marker line matches a registered deferral or finding phrase.
 * Bare markers or tiny suffixes never match.
 * @param {string} lineText
 * @param {string[]} knownDeferrals
 */
function matchesKnownDeferral(lineText, knownDeferrals) {
  const low = lineText.toLowerCase();
  const suffix = low.replace(/^.*?\b(?:todo|fixme|hack|xxx)\b[:\s-]*/i, '').trim();
  if (suffix.length < 6) return false;
  return knownDeferrals.some((d) => {
    const token = String(d || '').trim().toLowerCase();
    return token.length >= 6 && (low.includes(token) || token.includes(suffix));
  });
}

const JS_EXTS = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx']);
const RS_EXTS = new Set(['.rs']);
const PY_EXTS = new Set(['.py', '.pyi']);
/**
 * Suppressions and shortcuts that silence a check instead of satisfying it.
 * `on: 'raw'` patterns live in comments, so the comment marker must start the
 * line or follow whitespace (a quoted `'// eslint-disable'` is not one);
 * `'code'` patterns are matched with strings and comments stripped. `note`
 * marks idioms that state their reason.
 */
const ESCAPE_HATCHES = [
  { exts: JS_EXTS, on: 'raw', re: /(?:^|\s)(?:\/\/|\/\*)\s*eslint-disable/, label: 'eslint-disable' },
  { exts: JS_EXTS, on: 'raw', re: /(?:^|\s)(?:\/\/|\/\*)\s*@ts-(?:ignore|expect-error)\b/, label: '@ts-ignore / @ts-expect-error' },
  { exts: JS_EXTS, on: 'code', re: /\bas\s+any\b/, label: 'as any' },
  { exts: RS_EXTS, on: 'code', re: /#!?\[allow\(/, label: '#[allow(...)]' },
  { exts: RS_EXTS, on: 'code', re: /\.unwrap\(\)/, label: '.unwrap()' },
  { exts: RS_EXTS, on: 'code', re: /\.expect\(/, label: '.expect("…")', note: true },
  { exts: PY_EXTS, on: 'raw', re: /(?:^|\s)#\s*type:\s*ignore\b/, label: '# type: ignore' },
  { exts: PY_EXTS, on: 'raw', re: /(?:^|\s)#\s*noqa\b/, label: '# noqa' },
];
/**
 * A `why:` / `reason:` / `SAFETY:` justification inside a comment: `#` in
 * Python, `//` or `/*` elsewhere (a TS `#reason: string` field is code), with
 * the marker starting the line or following whitespace.
 */
const JUSTIFIED_PY_RE = /(?:^|\s)#.*\b(?:why|reason|SAFETY)\s*:/i;
const JUSTIFIED_C_RE = /(?:^|\s)(?:\/\/|\/\*).*\b(?:why|reason|SAFETY)\s*:/i;
/** A catch whose block opens at line end (`catch (e) {` with no comment after it). */
const CATCH_OPEN_RE = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*$/;
const ESLINT_REASON_RE = /eslint-disable.*\s--\s+\S/;

/**
 * Escape hatch on one added prod line, or null. Justified on the line or the
 * line above (`why:` / `reason:` / `SAFETY:`, or `-- reason` on an
 * eslint-disable) demotes it to a note.
 * @param {string} raw
 * @param {string} code line with strings and comments stripped
 * @param {string} prevRaw
 * @param {string} ext
 * @returns {{ bucket: 'act' | 'note', label: string } | null}
 */
function escapeHatchOnLine(raw, code, prevRaw, ext) {
  const hit = ESCAPE_HATCHES.find((h) => h.exts.has(ext) && h.re.test(h.on === 'raw' ? raw : code));
  if (!hit) return null;
  const justifiedRe = PY_EXTS.has(ext) ? JUSTIFIED_PY_RE : JUSTIFIED_C_RE;
  const justified = justifiedRe.test(raw) || justifiedRe.test(prevRaw) || ESLINT_REASON_RE.test(raw);
  return { bucket: hit.note || justified ? 'note' : 'act', label: hit.label };
}

/**
 * Swallowed errors and escape hatches on one added prod line.
 * @param {{ entry: { path: string }, ext: string }} rec
 * @param {string[]} lines
 * @param {number} idx 0-based line index
 * @param {string} cleaned the line with strings and comments stripped
 * @param {boolean} inRustTest whether this line sits inside a Rust `#[cfg(test)]` item/module
 */
function shortcutItems(rec, lines, idx, cleaned, inRustTest) {
  const out = [];
  const raw = lines[idx];
  // ponytail: per-line view; a `catch (e) {` sample inside a multi-line template still matches.
  const emptyNextLine = CATCH_OPEN_RE.test(raw) && CATCH_OPEN_RE.test(cleaned) && lines[idx + 1]?.trim() === '}';
  if (EMPTY_CATCH_RE.test(cleaned) || emptyNextLine) {
    out.push(makeItem('act', 'empty_catch', rec.entry.path, idx + 1, 'empty catch', 'Swallowed error in empty catch block'));
  }
  const hatch = !inRustTest ? escapeHatchOnLine(raw, cleaned, lines[idx - 1] ?? '', rec.ext) : null;
  if (hatch) {
    const why = hatch.bucket === 'act' ? ' without a written reason' : '';
    out.push(makeItem(hatch.bucket, 'escape_hatch', rec.entry.path, idx + 1, hatch.label, `Added ${hatch.label}${why}: ${raw.trim().slice(0, 80)}`));
  }
  return out;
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
    const rustTestLines =
      rec.bucket === 'prod' && RS_EXTS.has(rec.ext) ? findRustTestLineIndices(lines) : null;

    for (let idx = 0; idx < lines.length; idx += 1) {
      const lineNo = idx + 1;
      if (!inRanges(lineNo, ranges)) continue;
      const raw = lines[idx];
      const cleaned = stripLiteralsAndLineComments(raw, rec.ext);
      const inRustTest = rustTestLines?.has(idx) === true;

      if (rec.bucket === 'prod' && !inRustTest) {
        if (COMMENTED_CODE_LINE_RE.test(raw)) {
          items.push(makeItem('act', 'commented_code', rec.entry.path, lineNo, 'commented-out code', `Added commented-out code: ${raw.trim().slice(0, 80)}`));
        }
        if (!isCli && DEBUG_PRINT_RE.test(cleaned)) {
          items.push(makeItem('act', 'debug_output', rec.entry.path, lineNo, 'debug print', `Added debug output in production file: ${raw.trim().slice(0, 80)}`));
        }
        if (STALE_MARKER_LINE_RE.test(raw) && !matchesKnownDeferral(raw, knownDeferrals)) {
          items.push(makeItem('act', 'unregistered_todo', rec.entry.path, lineNo, 'unregistered TODO/FIXME', `Added marker with no matching deferral/finding: ${raw.trim().slice(0, 80)}`));
        }
        items.push(...shortcutItems(rec, lines, idx, cleaned, false));
      }

      if (rec.bucket === 'tests' || inRustTest) {
        if (SKIPPED_TEST_LINE_RE.test(cleaned)) {
          items.push(makeItem('act', 'test_hygiene', rec.entry.path, lineNo, 'skipped/focused test', `Added skipped or focused test: ${raw.trim().slice(0, 80)}`));
        }
        if (SLEEP_TEST_LINE_RE.test(cleaned) && !RAF_STUB_RE.test(raw)) {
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
 * Escape a literal string for RegExp construction.
 * @param {string} s
 */
function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Count whole-word matches of `ident` in `text`.
 * @param {string} text
 * @param {string} ident
 */
function countWordRefs(text, ident) {
  const escaped = escapeRegExp(ident);
  return (text.match(new RegExp(`\\b${escaped}\\b`, 'g')) ?? []).length;
}

/**
 * Build a reference-matching RegExp for a newly added source file.
 * Supports JS/TS/Python path imports as well as Rust `mod <stem>;` and `::<stem>`.
 * @param {string} stem
 * @param {string} ext
 * @returns {RegExp}
 */
function buildFileRefRegExp(stem, ext) {
  const escaped = escapeRegExp(stem);
  if (ext === '.rs') {
    return new RegExp(
      `(?:^|[\\s;])(?:pub(?:\\s*\\([^)]*\\))?\\s+)?mod\\s+${escaped}\\s*[;{]|::${escaped}\\b|['"/\\\\]${escaped}(?:\\.rs)?['"\\s)]`,
      'm',
    );
  }
  return new RegExp(`['"/\\\\]${escaped}(?:\\.[a-z0-9]+)?['"\\s)]`, 'i');
}

/**
 * Collect package.json declared entrypoints (stem names) across root and workspaces.
 * @param {string} cwd
 * @param {string[]} repoFiles
 * @returns {Set<string>}
 */
function readDeclaredEntrypointStems(cwd, repoFiles) {
  const areaPaths = repoFiles
    .filter((rel) => rel === 'package.json' || rel.endsWith('/package.json'))
    .map((rel) => {
      const dir = path.posix.dirname(rel);
      return dir === '.' ? '.' : dir;
    });
  return collectDeclaredEntrypoints(cwd, areaPaths.length > 0 ? areaPaths : ['.']);
}

/**
 * Resolve which exported symbols and newly added files have at least one
 * external reference in other diff files or the rest of the repo, streaming
 * file-by-file with early exit once all targets are resolved.
 *
 * @param {string} cwd
 * @param {string[]} repoFiles
 * @param {Array<{ entry: { path: string }, headContent: string | null }>} records
 * @param {Array<{ file: string, line: number, name: string, isThinWrapper: boolean }>} exportChecks
 * @param {Array<{ file: string, stem: string, ext: string, refRe: RegExp }>} fileChecks
 */
function resolveExternalReferences(cwd, repoFiles, records, exportChecks, fileChecks) {
  /** @type {Set<string>} */
  const foundExports = new Set();
  /** @type {Set<string>} */
  const foundFiles = new Set();

  // Only non-thin-wrapper exports need an external call-site check
  const pendingExports = new Set(
    exportChecks.filter((e) => !e.isThinWrapper).map((e) => e.name),
  );
  /** @type {Map<string, { file: string, refRe: RegExp }>} */
  const pendingFiles = new Map(fileChecks.map((f) => [f.file, f]));

  if (pendingExports.size === 0 && pendingFiles.size === 0) {
    return { foundExports, foundFiles };
  }

  /**
   * Scan one candidate text (from another file `sourcePath`) against unresolved targets.
   * @param {string} text
   * @param {string} sourcePath
   */
  const scanText = (text, sourcePath) => {
    if (pendingExports.size > 0) {
      for (const name of [...pendingExports]) {
        // Don't count self-file occurrences for exports defined in sourcePath
        const isSelf = exportChecks.some((e) => e.name === name && e.file === sourcePath);
        if (isSelf) continue;
        if (text.includes(name) && new RegExp(`\\b${escapeRegExp(name)}\\b`).test(text)) {
          foundExports.add(name);
          pendingExports.delete(name);
        }
      }
    }
    if (pendingFiles.size > 0) {
      for (const [file, check] of [...pendingFiles]) {
        if (file === sourcePath) continue;
        if (text.includes(check.stem) && check.refRe.test(text)) {
          foundFiles.add(file);
          pendingFiles.delete(file);
        }
      }
    }
  };

  // Phase 1: check other files in the same diff first (zero disk I/O, resolves most Rust `mod foo;` immediately)
  for (const other of records) {
    if (other.headContent === null) continue;
    scanText(other.headContent, other.entry.path);
    if (pendingExports.size === 0 && pendingFiles.size === 0) {
      return { foundExports, foundFiles };
    }
  }

  // Phase 2: stream remaining repo source/config files with early exit
  const touchedPaths = new Set(records.map((r) => r.entry.path));
  for (const rel of repoFiles) {
    if (pendingExports.size === 0 && pendingFiles.size === 0) break;
    if (touchedPaths.has(rel)) continue;
    const ext = path.posix.extname(rel).toLowerCase();
    if (!SOURCE_EXTENSIONS.has(ext) && ext !== '.json') continue;
    if (ext === '.json' && ARTIFACT_JSON_RE.test(rel)) continue;
    const full = path.join(cwd, ...rel.split('/'));
    try {
      const st = fs.statSync(full);
      if (!st.isFile() || st.size > 512 * 1024) continue;
      scanText(fs.readFileSync(full, 'utf8'), rel);
    } catch {
      /* skip */
    }
  }

  return { foundExports, foundFiles };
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
 *   repoFiles?: string[],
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

  const repoFiles = Array.isArray(opts.repoFiles) ? opts.repoFiles : prodRecords.length > 0 ? listRepoFiles(cwd) : [];
  const declaredEntrypoints = prodRecords.length > 0 ? readDeclaredEntrypointStems(cwd, repoFiles) : new Set();

  /** @type {Array<{ file: string, line: number, name: string, isThinWrapper: boolean }>} */
  const exportChecks = [];
  /** @type {Array<{ file: string, stem: string, ext: string, refRe: RegExp }>} */
  const fileChecks = [];

  for (const rec of prodRecords) {
    const content = /** @type {string} */ (rec.headContent);
    const lines = content.split(/\r?\n/);
    const ranges = rec.diff.addedRanges;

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
          const snippet = lines.slice(idx, Math.min(lines.length, idx + 4)).join(' ');
          const isThinWrapper =
            /^\s*export\s+(?:async\s+)?function\s+/.test(raw) &&
            /\{\s*return\s+[A-Za-z_$][\w$.]*\([^)]*\);\s*\}/.test(snippet);
          exportChecks.push({ file: rec.entry.path, line: lineNo, name, isThinWrapper });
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
        SCRIPT_MAIN_RE.test(content) ||
        declaredEntrypoints.has(stem) ||
        spineText.includes(rec.entry.path) ||
        spineText.includes(base);
      if (!isEntry && stem.length >= 3) {
        fileChecks.push({
          file: rec.entry.path,
          stem,
          ext: rec.ext,
          refRe: buildFileRefRegExp(stem, rec.ext),
        });
      }
    }
  }

  const { foundExports, foundFiles } = resolveExternalReferences(cwd, repoFiles, records, exportChecks, fileChecks);

  for (const exp of exportChecks) {
    if (exp.isThinWrapper || !foundExports.has(exp.name)) {
      items.push({
        bucket: 'note',
        kind: 'single_use_abstraction',
        file: exp.file,
        line: exp.line,
        metric: exp.isThinWrapper ? 'thin pass-through wrapper' : '0 external call sites',
        detail: `Exported \`${exp.name}\` looks like a single-use or thin abstraction — verify it earns its layer`,
      });
    }
  }

  for (const fc of fileChecks) {
    if (!foundFiles.has(fc.file)) {
      items.push({
        bucket: 'act',
        kind: 'dead_new_file',
        file: fc.file,
        line: 1,
        metric: '0 importers',
        detail: `Newly added file \`${fc.file}\` has no detected import references`,
      });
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
    const manifestFile = opts.size.newDeps.manifestFiles?.[0] ?? 'package.json';
    items.push(makeItem('note', 'new_dependency', manifestFile, 1, `${opts.size.newDeps.added.length} new dep(s)`, `Added direct dependency: ${opts.size.newDeps.added.join(', ')}`));
  }

  if (opts.size.prod.addedSloc >= 50 && opts.size.tests.addedSloc === 0) {
    items.push(makeItem('note', 'extreme_test_ratio', '(group)', 1, `+${opts.size.prod.addedSloc} prod / 0 test SLOC`, 'Significant production code added with zero test SLOC in this diff'));
  } else if (
    opts.size.prod.addedSloc >= 50 &&
    opts.size.testToProdRatio !== null &&
    (opts.size.testToProdRatio < 0.1 || opts.size.testToProdRatio > 5.0)
  ) {
    items.push(makeItem('note', 'extreme_test_ratio', '(group)', 1, `test:prod ${opts.size.testToProdRatio}x`, `Extreme test-to-prod ratio (${opts.size.testToProdRatio}x: +${opts.size.tests.addedSloc} test vs +${opts.size.prod.addedSloc} prod SLOC)`));
  }

  return items;
}
