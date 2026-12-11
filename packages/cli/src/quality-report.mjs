/**
 * Session/group orchestration, persistence, rollup, and Markdown rendering for `forge quality`.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { loadProjectConfig } from './config.mjs';
import { openFindings } from './findings.mjs';
import { loadDeferrals, resolveChangeDir, spinePath } from './integrity.mjs';
import { readJson, writeJson } from './lib.mjs';
import { toPosix } from './debloat/classify.mjs';
import { assessRange, computeDiffHash } from './quality.mjs';

const FILE_PATH_TOKEN_RE = /(?:^|[\s`("'])([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+\.[a-z0-9]+)(?=$|[\s`)"',:;])/g;

/**
 * Extract repo-relative file path mentions from prose (brief.md / tasks.md).
 * @param {string} text
 * @returns {string[]}
 */
function extractMentionedPaths(text) {
  /** @type {Set<string>} */
  const out = new Set();
  for (const m of String(text || '').matchAll(FILE_PATH_TOKEN_RE)) {
    out.add(toPosix(m[1]));
  }
  return [...out];
}

/**
 * Resolve the base commit for a group (matching `group-close.mjs` retry logic).
 * @param {Record<string, any>} session
 * @param {string | null} [group]
 * @returns {string | null}
 */
export function resolveGroupBaseCommit(session, group = null) {
  const checkpoints = Array.isArray(session?.checkpoints) ? session.checkpoints : [];
  if (group && checkpoints.length > 0) {
    let runStart = checkpoints.length;
    while (runStart > 0 && checkpoints[runStart - 1]?.group === group) runStart -= 1;
    if (runStart < checkpoints.length) {
      return checkpoints[runStart - 1]?.sha ?? session.baseCommit ?? null;
    }
  }
  if (checkpoints.length > 0) return checkpoints[checkpoints.length - 1]?.sha ?? session.baseCommit ?? null;
  return session?.baseCommit ?? null;
}

/**
 * Resolve the git working tree that `forge quality` should scan:
 * explicit `--cwd` / `--worktree-path` flag first, then `session.worktreePath`
 * (when present on disk), falling back to `cwd`.
 * @param {string} cwd
 * @param {Record<string, any> | null | undefined} session
 * @param {string | null} [explicitCwd]
 * @returns {string}
 */
export function resolveQualityCwd(cwd, session = null, explicitCwd = null) {
  if (typeof explicitCwd === 'string' && explicitCwd.trim()) {
    return path.resolve(explicitCwd.trim());
  }
  if (typeof session?.worktreePath === 'string' && session.worktreePath.trim() && fs.existsSync(session.worktreePath)) {
    return path.resolve(session.worktreePath);
  }
  return cwd;
}

/**
 * Collect file hashes already assessed by earlier groups when `git.checkpoint`
 * is `off` or when no checkpoints have been recorded on the session yet
 * (e.g. default branch or hand-committed groups without checkpoint boundaries).
 * @param {string} cwd
 * @param {string} sessionDir
 * @param {string | null} currentGroup
 * @param {Record<string, any> | null} [session]
 * @returns {Record<string, string> | null}
 */
export function collectPreviousGroupFileHashes(cwd, sessionDir, currentGroup, session = null) {
  const checkpointMode = loadProjectConfig(cwd)?.git?.checkpoint ?? 'off';
  const hasCheckpoints = Array.isArray(session?.checkpoints) && session.checkpoints.length > 0;
  if (checkpointMode !== 'off' && hasCheckpoints) return null;
  const merged = mergeOtherGroupFileHashes(sessionDir, currentGroup);
  return Object.keys(merged).length > 0 ? merged : null;
}

/**
 * Nested repositories recorded on the session (`nestedBaseCommits`), present on disk.
 * @param {string} cwd
 * @param {Record<string, any>} session
 * @returns {Array<{ rel: string, cwd: string, base: string }>}
 */
function nestedRepos(cwd, session) {
  const nested = session?.nestedBaseCommits;
  if (!nested || typeof nested !== 'object') return [];
  return Object.entries(nested)
    .filter(([, base]) => typeof base === 'string' && base)
    .map(([rel, base]) => ({ rel: toPosix(rel), cwd: path.join(cwd, ...toPosix(rel).split('/')), base }))
    .filter((repo) => fs.existsSync(repo.cwd));
}

/** Earlier groups' hashes for files under `rel/`, keyed relative to that repo. */
function scopedFileHashes(all, rel) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const [file, hash] of Object.entries(all)) if (file.startsWith(`${rel}/`)) out[file.slice(rel.length + 1)] = hash;
  return Object.keys(out).length > 0 ? out : null;
}

/** Fold a diff hash from a nested repo into the root one (group close compares the same fold). */
function foldDiffHash(rootHash, rel, subHash) {
  return createHash('sha1').update(`${rootHash}\n${rel}:${subHash}`).digest('hex').slice(0, 16);
}

/**
 * Merge a nested repo's measurement into the root one, prefixing its paths.
 * @param {Record<string, any>} main
 * @param {Record<string, any>} sub
 * @param {string} rel
 */
function foldNestedReport(main, sub, rel) {
  const prefix = (f) => `${rel}/${f}`;
  for (const key of ['prod', 'tests', 'docs', 'config']) {
    for (const field of ['files', 'addedLines', 'deletedLines', 'netLines', 'addedSloc', 'deletedSloc', 'netSloc']) {
      main.size[key][field] += sub.size[key][field];
    }
  }
  main.size.total.addedSloc += sub.size.total.addedSloc;
  main.size.total.deletedSloc += sub.size.total.deletedSloc;
  main.size.total.netSloc += sub.size.total.netSloc;
  for (const fKey of ['added', 'modified', 'deleted', 'renamed', 'newFiles', 'ignored']) {
    main.size.files[fKey].push(...sub.size.files[fKey].map(prefix));
  }
  main.size.testToProdRatio =
    main.size.prod.addedSloc > 0 ? Number((main.size.tests.addedSloc / main.size.prod.addedSloc).toFixed(2)) : null;
  main.complexity.deltaCyclomatic += sub.complexity.deltaCyclomatic;
  if (sub.complexity.maxCyclomatic > main.complexity.maxCyclomatic) {
    main.complexity.maxCyclomatic = sub.complexity.maxCyclomatic;
    main.complexity.maxFunction = sub.complexity.maxFunction
      ? { ...sub.complexity.maxFunction, file: prefix(sub.complexity.maxFunction.file) }
      : null;
  }
  main.complexity.newOverThreshold.push(...sub.complexity.newOverThreshold.map((f) => ({ ...f, file: prefix(f.file) })));
  main.complexity.worsenedFunctions.push(...sub.complexity.worsenedFunctions.map((f) => ({ ...f, file: prefix(f.file) })));
  main.complexity.hotspotsReduced.push(...(sub.complexity.hotspotsReduced ?? []).map((f) => ({ ...f, file: prefix(f.file) })));
  main.duplication.intraDiff.push(...sub.duplication.intraDiff);
  main.duplication.vsRepo.push(...sub.duplication.vsRepo);
  main.duplication.duplicatedLines += sub.duplication.duplicatedLines;
  main.items.push(...sub.items.map((it) => ({ ...it, file: prefix(it.file) })));
  if (sub.verdict === 'act') main.verdict = 'act';
  else if (sub.verdict === 'note' && main.verdict === 'clean') main.verdict = 'note';
  if (main.fileHashes && sub.fileHashes) {
    for (const [f, h] of Object.entries(sub.fileHashes)) main.fileHashes[prefix(f)] = h;
  }
  if (main.diffHash && sub.diffHash) main.diffHash = foldDiffHash(main.diffHash, rel, sub.diffHash);
}

/** All other groups' recorded file hashes, merged (root and `nested/` paths alike). */
function mergeOtherGroupFileHashes(sessionDir, currentGroup) {
  const tasksDir = path.join(sessionDir, 'tasks');
  /** @type {Record<string, string>} */
  const merged = {};
  if (!fs.existsSync(tasksDir)) return merged;
  const entries = fs
    .readdirSync(tasksDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name !== currentGroup)
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const qPath = path.join(tasksDir, entry.name, 'quality.json');
    if (!fs.existsSync(qPath)) continue;
    try {
      const q = readJson(qPath);
      if (q?.fileHashes && typeof q.fileHashes === 'object') {
        Object.assign(merged, q.fileHashes);
      }
    } catch {
      /* ignore unreadable */
    }
  }
  return merged;
}

/**
 * Gather Forge session context (deferrals, findings, spine owners, planned files).
 * @param {{ cwd: string, sessionDir: string, session: Record<string, any>, group?: string | null }} opts
 */
export function gatherSessionContext({ cwd, sessionDir, session, group = null }) {
  /** @type {string[]} */
  const knownDeferrals = [];
  try {
    for (const d of loadDeferrals(sessionDir) ?? []) {
      if (d?.reason) knownDeferrals.push(String(d.reason));
    }
  } catch {
    /* optional */
  }
  try {
    const forgeDir = path.resolve(sessionDir, '..', '..');
    for (const f of openFindings(forgeDir) ?? []) {
      if (f?.text) knownDeferrals.push(String(f.text));
    }
  } catch {
    /* optional */
  }

  /** @type {string[]} */
  const spineOwners = [];
  /** @type {string[]} */
  const plannedFiles = [];
  try {
    const changeDir = resolveChangeDir({ cwd, session });
    if (changeDir) {
      const sp = spinePath(changeDir);
      if (fs.existsSync(sp)) {
        const spine = readJson(sp);
        for (const row of spine?.rows ?? []) {
          if (row?.runtimeOwner) spineOwners.push(String(row.runtimeOwner));
          if (row?.library) spineOwners.push(String(row.library));
        }
      }
      const tasksMd = path.join(changeDir, 'tasks.md');
      if (fs.existsSync(tasksMd)) {
        plannedFiles.push(...extractMentionedPaths(fs.readFileSync(tasksMd, 'utf8')));
      }
    }
  } catch {
    /* optional */
  }
  if (group) {
    const briefMd = path.join(sessionDir, 'tasks', group, 'brief.md');
    if (fs.existsSync(briefMd)) {
      try {
        plannedFiles.push(...extractMentionedPaths(fs.readFileSync(briefMd, 'utf8')));
      } catch {
        /* optional */
      }
    }
  }

  return { knownDeferrals, spineOwners, plannedFiles: [...new Set(plannedFiles)] };
}

/**
 * Format a compact one-line summary for CLI / `group close` / `precheck`.
 * @param {Record<string, any>} report
 * @returns {string}
 */
export function renderGroupQualityOneLiner(report) {
  if (!report || report.available === false) {
    return `quality: unavailable (${report?.reason ?? 'no measurement'})`;
  }
  const active = report.after ?? report;
  const actCount = (active.items ?? []).filter((i) => i.bucket === 'act').length;
  const noteCount = (active.items ?? []).filter((i) => i.bucket === 'note').length;
  const prod = active.size?.prod ?? { addedSloc: 0, deletedSloc: 0 };
  const tests = active.size?.tests ?? { addedSloc: 0 };
  const net = active.size?.total?.netSloc ?? 0;
  const sign = net >= 0 ? '+' : '';
  const deltaStr = report.delta
    ? `; cleanup saved ${report.delta.totalSlocSaved} SLOC (act ${report.delta.actBefore}→${report.delta.actAfter})`
    : '';
  return `quality: ${active.verdict} (${actCount} act, ${noteCount} note) — net ${sign}${net} SLOC (prod +${prod.addedSloc}/−${prod.deletedSloc}, tests +${tests.addedSloc}); Δcyclomatic +${active.complexity?.deltaCyclomatic ?? 0}${deltaStr}`;
}

/**
 * Render a group quality JSON document into readable Markdown for `{QUALITY}` packets.
 * @param {Record<string, any>} report
 * @returns {string}
 */
export function renderGroupQualityMarkdown(report) {
  if (!report || report.available === false) {
    return `# Quality report\n\n- **Status:** unavailable (${report?.reason ?? 'no base commit'})\n`;
  }
  const active = report.after ?? report;
  const s = active.size;
  const c = active.complexity;
  const d = active.duplication;
  const lines = [
    `# Quality report — ${report.group ?? 'diff'}`,
    '',
    `- **Verdict:** \`${active.verdict}\``,
    `- **Range:** \`${report.range}\` (diffHash \`${report.diffHash}\`)`,
    `- **Size:** net ${s.total.netSloc >= 0 ? '+' : ''}${s.total.netSloc} SLOC (+${s.total.addedSloc} / −${s.total.deletedSloc}) — prod +${s.prod.addedSloc}/−${s.prod.deletedSloc}, tests +${s.tests.addedSloc}/−${s.tests.deletedSloc}, docs +${s.docs.addedSloc}, config +${s.config.addedSloc}`,
    `- **Files:** ${s.files.newFiles.length} new, ${s.files.modified.length} modified, ${s.files.deleted.length} deleted${s.testToProdRatio !== null ? ` · test:prod ${s.testToProdRatio}x` : ''}`,
    `- **Complexity (delta):** Δcyclomatic +${c.deltaCyclomatic}, max new/worsened ${c.maxCyclomatic}, ${c.newOverThreshold.length} new over threshold, ${c.worsenedFunctions.length} worsened`,
    `- **Duplication:** ${d.duplicatedLines} duplicated lines (${d.intraDiff.length} intra-diff, ${d.vsRepo.length} vs-repo cluster(s))`,
  ];

  if (report.delta) {
    lines.push(
      `- **Cleanup delta:** prod SLOC saved ${report.delta.prodSlocSaved}, total SLOC saved ${report.delta.totalSlocSaved}, act items ${report.delta.actBefore}→${report.delta.actAfter}`,
    );
  }
  if (report.disposition?.status) {
    const why = report.disposition.reason ? ` — ${report.disposition.reason}` : '';
    lines.push(`- **Disposition:** \`${report.disposition.status}\`${why}`);
  }

  const actItems = (active.items ?? []).filter((i) => i.bucket === 'act');
  const noteItems = (active.items ?? []).filter((i) => i.bucket === 'note');

  lines.push('', '## Actionable items (`act`)');
  if (actItems.length === 0) lines.push('- none');
  for (const item of actItems) {
    lines.push(`- **${item.id}** [${item.kind}] \`${item.file}:${item.line}\` (${item.metric}) — ${item.detail}`);
  }

  lines.push('', '## Advisory notes (`note` — reviewer judgment)');
  if (noteItems.length === 0) lines.push('- none');
  for (const item of noteItems) {
    lines.push(`- **${item.id}** [${item.kind}] \`${item.file}:${item.line}\` (${item.metric}) — ${item.detail}`);
  }

  return `${lines.join('\n')}\n`;
}

/**
 * Implementer self-check over the working tree (including nested repos and any
 * session `worktreePath` / explicit `--cwd`), without mutating session state.
 *
 * @param {{
 *   cwd: string,
 *   sessionDir?: string | null,
 *   session?: Record<string, any> | null,
 *   worktreeCwd?: string | null,
 *   thresholds?: Record<string, number>,
 *   exclude?: string[],
 * }} opts
 */
export function assessWorktree(opts) {
  const { cwd, sessionDir = null, session = null } = opts;
  const scanCwd = resolveQualityCwd(cwd, session, opts.worktreeCwd ?? null);
  const baseCommit = (session ? resolveGroupBaseCommit(session) : null) ?? 'HEAD';
  const ctx = session && sessionDir ? gatherSessionContext({ cwd, sessionDir, session }) : null;
  const previousFileHashes =
    session && sessionDir ? collectPreviousGroupFileHashes(cwd, sessionDir, null, session) : null;
  const report = assessRange({
    cwd: scanCwd,
    baseCommit,
    includeWorktree: true,
    previousFileHashes,
    thresholds: opts.thresholds,
    exclude: opts.exclude,
    knownDeferrals: ctx?.knownDeferrals,
    plannedFiles: ctx?.plannedFiles,
    spineOwners: ctx?.spineOwners,
  });
  if (report.available && session) {
    const earlier = sessionDir ? mergeOtherGroupFileHashes(sessionDir, null) : {};
    for (const repo of nestedRepos(scanCwd, session)) {
      const sub = assessRange({
        cwd: repo.cwd,
        baseCommit: repo.base,
        includeWorktree: true,
        previousFileHashes: scopedFileHashes(earlier, repo.rel),
        thresholds: opts.thresholds,
        exclude: opts.exclude,
      });
      if (sub.available) foldNestedReport(report, sub, repo.rel);
    }
  }
  return report;
}

/**
 * Run and persist a group-level quality assessment (recording `before → after` delta on re-assess).
 *
 * @param {{
 *   cwd: string,
 *   sessionDir: string,
 *   session: Record<string, any>,
 *   group: string,
 *   tasks?: string | null,
 *   thresholds?: Record<string, number>,
 *   exclude?: string[],
 *   disposition?: Record<string, any> | null,
 *   autoReportOnlyReason?: string | null,
 * }} opts
 */
export function assessGroup(opts) {
  const { cwd, sessionDir, session, group } = opts;
  const scanCwd = resolveQualityCwd(cwd, session, opts.worktreeCwd ?? null);
  const explicitRange = opts.range ?? null;
  const baseCommit = explicitRange?.baseCommit ?? resolveGroupBaseCommit(session, group);
  const headCommit = explicitRange?.headCommit ?? null;
  const includeWorktree = !explicitRange;
  const groupDir = path.join(sessionDir, 'tasks', group);
  const jsonPath = path.join(groupDir, 'quality.json');
  const mdPath = path.join(groupDir, 'quality.md');

  if (!baseCommit) {
    const unavailable = {
      version: 1,
      available: false,
      group,
      assessedAt: new Date().toISOString(),
      reason: 'no base commit recorded on session',
    };
    writeJson(jsonPath, unavailable);
    fs.writeFileSync(mdPath, renderGroupQualityMarkdown(unavailable), 'utf8');
    return { report: unavailable, jsonPath, mdPath };
  }

  const ctx = gatherSessionContext({ cwd, sessionDir, session, group });
  const previousFileHashes = explicitRange ? null : collectPreviousGroupFileHashes(cwd, sessionDir, group, session);
  const measured = assessRange({
    cwd: scanCwd,
    baseCommit,
    headCommit,
    includeWorktree,
    previousFileHashes,
    thresholds: opts.thresholds,
    exclude: opts.exclude,
    knownDeferrals: ctx.knownDeferrals,
    plannedFiles: ctx.plannedFiles,
    spineOwners: ctx.spineOwners,
  });
  // Nested repos aren't checkpointed: diff from the session's nested base and
  // skip files an earlier group already measured unchanged.
  // ponytail: a file touched again re-counts its earlier-group lines (same as checkpoint: off).
  if (measured.available && includeWorktree) {
    const earlier = mergeOtherGroupFileHashes(sessionDir, group);
    for (const repo of nestedRepos(scanCwd, session)) {
      const sub = assessRange({
        cwd: repo.cwd,
        baseCommit: repo.base,
        includeWorktree: true,
        previousFileHashes: scopedFileHashes(earlier, repo.rel),
        thresholds: opts.thresholds,
        exclude: opts.exclude,
      });
      if (sub.available) foldNestedReport(measured, sub, repo.rel);
    }
  }

  if (!measured.available) {
    const unavailable = {
      version: 1,
      available: false,
      group,
      assessedAt: new Date().toISOString(),
      reason: measured.reason,
    };
    writeJson(jsonPath, unavailable);
    fs.writeFileSync(mdPath, renderGroupQualityMarkdown(unavailable), 'utf8');
    return { report: unavailable, jsonPath, mdPath };
  }

  const now = new Date().toISOString();
  let existing = null;
  if (fs.existsSync(jsonPath)) {
    try {
      existing = readJson(jsonPath);
    } catch {
      existing = null;
    }
  }

  let report;
  if (existing && existing.available === true && existing.diffHash === measured.diffHash) {
    // Idempotent re-run on unchanged diff: preserve initial snapshot, after, and delta.
    report = {
      ...existing,
      ...(opts.disposition ? { disposition: opts.disposition } : {}),
    };
  } else if (existing && existing.available === true && existing.diffHash !== measured.diffHash) {
    const actBefore = (existing.items ?? []).filter((i) => i.bucket === 'act').length;
    const actAfter = (measured.items ?? []).filter((i) => i.bucket === 'act').length;
    const prodSlocSaved = Math.max(0, (existing.size?.prod?.addedSloc ?? 0) - (measured.size?.prod?.addedSloc ?? 0));
    const testSlocSaved = Math.max(0, (existing.size?.tests?.addedSloc ?? 0) - (measured.size?.tests?.addedSloc ?? 0));
    const totalSlocSaved = Math.max(0, (existing.size?.total?.addedSloc ?? 0) - (measured.size?.total?.addedSloc ?? 0));
    const dupBefore = existing.duplication?.duplicatedLines ?? 0;
    const dupAfter = measured.duplication?.duplicatedLines ?? 0;
    const duplicatedLinesSaved = Math.max(0, dupBefore - dupAfter);
    const keepDisposition =
      opts.disposition ??
      (measured.verdict === 'act' && existing.disposition?.status === 'none-needed'
        ? null
        : existing.disposition ?? (measured.verdict === 'act' ? { status: 'applied', appliedAt: now } : { status: 'applied', appliedAt: now }));
    report = {
      ...existing,
      diffHash: measured.diffHash,
      fileHashes: measured.fileHashes,
      currentVerdict: measured.verdict,
      after: {
        assessedAt: now,
        verdict: measured.verdict,
        size: measured.size,
        complexity: measured.complexity,
        duplication: measured.duplication,
        items: measured.items,
      },
      delta: {
        prodSlocSaved,
        testSlocSaved,
        totalSlocSaved,
        duplicatedLinesSaved,
        deltaDuplicatedLines: dupAfter - dupBefore,
        deltaCyclomatic: (measured.complexity?.deltaCyclomatic ?? 0) - (existing.complexity?.deltaCyclomatic ?? 0),
        actBefore,
        actAfter,
      },
      disposition: keepDisposition,
    };
  } else {
    const defaultDisposition =
      measured.verdict === 'act'
        ? opts.autoReportOnlyReason
          ? { status: 'report-only', reason: opts.autoReportOnlyReason, at: now }
          : null
        : { status: 'none-needed', at: now };
    report = {
      ...measured,
      group,
      tasks: opts.tasks ?? null,
      ...(explicitRange ? { rangeBase: explicitRange.baseCommit, rangeHead: explicitRange.headCommit } : {}),
      ...(scanCwd !== cwd ? { scanCwd } : {}),
      assessedAt: now,
      currentVerdict: measured.verdict,
      disposition: opts.disposition ?? existing?.disposition ?? defaultDisposition,
      after: null,
      delta: null,
    };
  }

  writeJson(jsonPath, report);
  fs.writeFileSync(mdPath, renderGroupQualityMarkdown(report), 'utf8');
  return { report, jsonPath, mdPath };
}

/**
 * Read all per-group `quality.json` artifacts for a session.
 * @param {string} sessionDir
 */
export function listGroupQualityReports(sessionDir) {
  const tasksDir = path.join(sessionDir, 'tasks');
  if (!fs.existsSync(tasksDir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(tasksDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const qPath = path.join(tasksDir, entry.name, 'quality.json');
    if (!fs.existsSync(qPath)) continue;
    try {
      out.push({ group: entry.name, file: qPath, report: readJson(qPath) });
    } catch {
      /* skip corrupt */
    }
  }
  return out.sort((a, b) => a.group.localeCompare(b.group));
}

const VERDICT_RANK = { clean: 0, note: 1, act: 2 };

/**
 * Act items a group's gate found (initial report), shipped (active report) and
 * fixed by cleanup (only when re-assessed), in total and per item kind, with
 * shipped counted by disposition.
 * @param {Record<string, any>} report
 */
function groupActOutcome(report) {
  const initial = actKinds(report.items);
  const active = actKinds((report.after ?? report).items);
  const fixedOf = (found, shipped) => (report.after ? Math.max(0, found - shipped) : 0);
  /** @type {Record<string, { found: number, fixed: number, shipped: number }>} */
  const byKind = {};
  for (const kind of new Set([...Object.keys(initial), ...Object.keys(active)])) {
    const found = initial[kind] ?? 0;
    const shipped = active[kind] ?? 0;
    byKind[kind] = { found, fixed: fixedOf(found, shipped), shipped };
  }
  const sum = (counts) => Object.values(counts).reduce((n, v) => n + v, 0);
  const actFound = sum(initial);
  const actShipped = sum(active);
  const shippedBy = actShipped ? { [report.disposition?.status ?? 'none']: actShipped } : {};
  return { actFound, actFixed: fixedOf(actFound, actShipped), actShipped, shippedBy, byKind };
}

/** The outcome-log fields of a summary, defaulted for summaries written before them. */
function outcomeLogOf({
  actFound = 0,
  actFixed = 0,
  actShipped = 0,
  shippedBy = {},
  actByKind = {},
  shipped = [],
  hotspotsReduced = 0,
  briefContext = { briefs: 0, withQualityContext: 0 },
}) {
  return { actFound, actFixed, actShipped, shippedBy, actByKind, shipped, hotspotsReduced, briefContext };
}

/**
 * What a group shipped and the reason it gave, for the durable log.
 * @param {Record<string, any>} g a `summarizeSessionQuality` group row
 */
function shippedEntry(g) {
  return {
    group: g.group,
    disposition: g.disposition ?? 'none',
    reason: g.dispositionReason ? String(g.dispositionReason).slice(0, 200) : null,
    kinds: Object.keys(g.byKind).filter((k) => g.byKind[k].shipped > 0).sort(),
  };
}

/** Sum group act outcomes into session totals, per kind, plus what shipped and why. */
function totalActOutcome(groups) {
  const total = { actFound: 0, actFixed: 0, actShipped: 0, shippedBy: {}, actByKind: {}, shipped: [] };
  const add = (target, counts) => {
    for (const [k, n] of Object.entries(counts)) target[k] = (target[k] ?? 0) + n;
  };
  for (const g of groups) {
    add(total, { actFound: g.actFound, actFixed: g.actFixed, actShipped: g.actShipped });
    add(total.shippedBy, g.shippedBy);
    for (const [kind, counts] of Object.entries(g.byKind)) add((total.actByKind[kind] ??= {}), counts);
    if (g.actShipped > 0) total.shipped.push(shippedEntry(g));
  }
  return total;
}

/**
 * One group's row in the session summary: active report size and verdict,
 * disposition, cleanup savings and act outcomes.
 * @param {string} group
 * @param {Record<string, any>} report
 */
function groupSummaryRow(group, report) {
  const active = report.after ?? report;
  return {
    group,
    verdict: active.verdict ?? 'clean',
    addedProdSloc: active.size?.prod?.addedSloc ?? 0,
    deletedProdSloc: active.size?.prod?.deletedSloc ?? 0,
    addedTestSloc: active.size?.tests?.addedSloc ?? 0,
    actCount: (active.items ?? []).filter((i) => i.bucket === 'act').length,
    disposition: report.disposition?.status ?? null,
    dispositionReason: report.disposition?.reason ?? null,
    cleanupSlocSaved: report.delta?.totalSlocSaved ?? 0,
    ...groupActOutcome(report),
  };
}

const QUALITY_CONTEXT_BRIEF_RE =
  /###\s+Code rules \(checked at group close\)|^#{2,3}\s+Quality context\b|###\s+Hotspots in planned files/im;

/**
 * How many unit briefs exist and how many carry quality context (either pasted
 * verbatim from `forge quality context`, summarized under `## Quality context`,
 * or inherited from a `common-brief.md` they reference).
 * @param {string} sessionDir
 */
function briefContextCounts(sessionDir) {
  const counts = { briefs: 0, withQualityContext: 0 };
  const tasksDir = path.join(sessionDir, 'tasks');
  if (!fs.existsSync(tasksDir)) return counts;
  const commonBriefPath = path.join(tasksDir, 'common-brief.md');
  const commonHasContext =
    fs.existsSync(commonBriefPath) && QUALITY_CONTEXT_BRIEF_RE.test(fs.readFileSync(commonBriefPath, 'utf8'));
  for (const entry of fs.readdirSync(tasksDir, { withFileTypes: true })) {
    const brief = path.join(tasksDir, entry.name, 'brief.md');
    if (!entry.isDirectory() || !fs.existsSync(brief)) continue;
    counts.briefs += 1;
    const body = fs.readFileSync(brief, 'utf8');
    if (QUALITY_CONTEXT_BRIEF_RE.test(body) || (commonHasContext && body.includes('common-brief.md'))) {
      counts.withQualityContext += 1;
    }
  }
  return counts;
}

/** Count act items by kind: `{ worsened_function: 4, duplicate_intra_diff: 2 }`. */
function actKinds(items) {
  /** @type {Record<string, number>} */
  const out = {};
  for (const i of items ?? []) if (i.bucket === 'act') out[i.kind] = (out[i.kind] ?? 0) + 1;
  return out;
}

/**
 * Cheap read-only rollup for `forge fleet`: sums the per-group reports already
 * on disk (no git, no scan), falling back to `quality-summary.json` (written by
 * `forge quality summary` / `forge fleet backfill`). Null when neither exists.
 * @param {string} sessionDir
 */
export function sessionQualityRollup(sessionDir) {
  let source = 'groups';
  /** @type {Array<{ group: string | null, report: Record<string, any> }>} */
  let reports = listGroupQualityReports(sessionDir).filter((r) => r.report?.available !== false);
  if (reports.length === 0) {
    const file = path.join(sessionDir, 'quality-summary.json');
    let summary = null;
    try {
      summary = fs.existsSync(file) ? readJson(file) : null;
    } catch {
      /* corrupt snapshot = nothing measured */
    }
    if (summary?.available !== true) return null;
    source = 'summary';
    reports = [{ group: null, report: summary }];
  }
  const rollup = {
    source,
    netSloc: 0,
    prodNetSloc: 0,
    testNetSloc: 0,
    deltaCyclomatic: 0,
    maxCyclomatic: 0,
    /** @type {{ file: string, name: string, line: number, cyclomatic: number } | null} */
    maxFunction: null,
    duplicatedLines: 0,
    cleanupSlocSaved: 0,
    verdict: 'clean',
    actCount: 0,
    /** @type {Record<string, number>} act groups per disposition (report-only, applied, …) */
    actDispositions: {},
    /** @type {any} */
    latest: null,
    /** @type {Array<{ group: string, kinds: Record<string, number> }>} */
    pending: [],
    /** @type {any[]} */
    worst: [],
  };
  for (const { group, report } of reports) {
    const active = report.after ?? report;
    rollup.netSloc += active.size?.total?.netSloc ?? 0;
    rollup.prodNetSloc += active.size?.prod?.netSloc ?? 0;
    rollup.testNetSloc += active.size?.tests?.netSloc ?? 0;
    rollup.deltaCyclomatic += active.complexity?.deltaCyclomatic ?? 0;
    const max = active.complexity?.maxCyclomatic ?? 0;
    if (max > rollup.maxCyclomatic) {
      rollup.maxCyclomatic = max;
      // Reports written before maxFunction existed leave the owner unnamed.
      rollup.maxFunction = active.complexity?.maxFunction ?? null;
    }
    rollup.duplicatedLines += active.duplication?.duplicatedLines ?? 0;
    rollup.cleanupSlocSaved += report.delta?.totalSlocSaved ?? report.cleanupSlocSaved ?? 0;
    rollup.worst.push(...(active.complexity?.newOverThreshold ?? []), ...(active.complexity?.worsenedFunctions ?? []));
    if (active.complexity?.maxFunction) rollup.worst.push(active.complexity.maxFunction);
    const kinds = actKinds(active.items);
    const actCount = Object.values(kinds).reduce((a, b) => a + b, 0);
    const disposition = report.disposition?.status ?? null;
    rollup.latest = { group, verdict: active.verdict ?? 'clean', actCount, disposition, kinds };
    // Session-wide: worst verdict, total act items, and how act groups were handled.
    rollup.verdict = VERDICT_RANK[rollup.latest.verdict] > VERDICT_RANK[rollup.verdict] ? rollup.latest.verdict : rollup.verdict;
    rollup.actCount += actCount;
    if (actCount > 0 && disposition) rollup.actDispositions[disposition] = (rollup.actDispositions[disposition] ?? 0) + 1;
  }
  // Only the newest group can still be waiting on cleanup; older undecided ones
  // are history, and a whole-session snapshot has no cleanup step to wait on.
  const { latest } = rollup;
  if (source === 'groups' && latest.actCount > 0 && !latest.disposition) {
    rollup.pending.push({ group: latest.group, kinds: latest.kinds });
  }
  return rollup;
}

/**
 * Render the session-wide quality summary into Markdown.
 * @param {Record<string, any>} summary
 * @returns {string}
 */
export function renderSessionQualityMarkdown(summary) {
  if (!summary || summary.available === false) {
    return `# Session quality summary\n\n- **Status:** unavailable (${summary?.reason ?? 'no base commit'})\n`;
  }
  const s = summary.size;
  const c = summary.complexity;
  const lines = [
    '# Session quality summary',
    '',
    `- **Change size:** net ${s.total.netSloc >= 0 ? '+' : ''}${s.total.netSloc} SLOC (+${s.total.addedSloc} / −${s.total.deletedSloc}) — prod +${s.prod.addedSloc}/−${s.prod.deletedSloc}, tests +${s.tests.addedSloc}/−${s.tests.deletedSloc}, docs +${s.docs.addedSloc}, config +${s.config.addedSloc}`,
    `- **Files:** ${s.files.newFiles.length} new, ${s.files.modified.length} modified, ${s.files.deleted.length} deleted`,
    `- **Complexity (delta):** Δcyclomatic +${c.deltaCyclomatic}, max ${c.maxCyclomatic}, ${c.newOverThreshold.length} new over threshold, ${c.worsenedFunctions.length} worsened`,
    `- **Duplication:** ${summary.duplication.duplicatedLines} duplicated lines (${summary.duplication.intraDiff.length} intra-diff, ${summary.duplication.vsRepo.length} vs-repo)`,
    `- **Groups assessed:** ${summary.groupsAssessed} · **Cleanup SLOC saved:** ${summary.cleanupSlocSaved}${summary.waived ? ' · **Waived:** yes' : ''}`,
  ];
  if (summary.groups.length > 0) {
    lines.push('', '| Group | Verdict | Prod SLOC | Test SLOC | Found | Fixed | Shipped | Disposition | Saved |');
    lines.push('| ----- | ------- | --------- | --------- | ----- | ----- | ------- | ----------- | ----- |');
    for (const g of summary.groups) {
      lines.push(
        `| ${g.group} | ${g.verdict} | +${g.addedProdSloc}/−${g.deletedProdSloc} | +${g.addedTestSloc} | ${g.actFound} | ${g.actFixed} | ${g.actShipped} | ${g.disposition ?? '—'} | ${g.cleanupSlocSaved} |`,
      );
    }
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Compute (and optionally persist) the session-wide quality rollup over `baseCommit..HEAD` + worktree
 * plus any `nestedBaseCommits`.
 *
 * @param {{
 *   cwd: string,
 *   sessionDir: string,
 *   session: Record<string, any>,
 *   wholeRepoDup?: boolean,
 *   writeFiles?: boolean,
 *   headCommit?: string | null,
 *   thresholds?: Record<string, number>,
 *   exclude?: string[],
 * }} opts
 */
export function summarizeSessionQuality(opts) {
  const { cwd, sessionDir, session, wholeRepoDup = false, writeFiles = false } = opts;
  if (!session?.baseCommit) {
    return { available: false, reason: 'no base commit recorded on session' };
  }

  const scanCwd = resolveQualityCwd(cwd, session, opts.worktreeCwd ?? null);
  const ctx = gatherSessionContext({ cwd, sessionDir, session });
  // headCommit pins a finished session's range (backfill); otherwise measure up to the worktree.
  const headCommit = opts.headCommit ?? null;
  const main = assessRange({
    cwd: scanCwd,
    baseCommit: session.baseCommit,
    headCommit,
    includeWorktree: !headCommit,
    wholeRepoDup,
    thresholds: opts.thresholds,
    exclude: opts.exclude,
    knownDeferrals: ctx.knownDeferrals,
    plannedFiles: ctx.plannedFiles,
    spineOwners: ctx.spineOwners,
  });

  if (!main.available) {
    return { available: false, reason: main.reason };
  }

  // ponytail: a pinned (backfill) range skips nested repos; use session.nestedCommitRanges if that gap matters.
  if (!headCommit) {
    for (const repo of nestedRepos(scanCwd, session)) {
      const sub = assessRange({
        cwd: repo.cwd,
        baseCommit: repo.base,
        includeWorktree: true,
        wholeRepoDup,
        thresholds: opts.thresholds,
        exclude: opts.exclude,
      });
      if (sub.available) foldNestedReport(main, sub, repo.rel);
    }
  }

  const groupReports = listGroupQualityReports(sessionDir);
  let cleanupSlocSaved = 0;
  let waived = false;
  const groups = [];
  for (const { group, report } of groupReports) {
    if (!report || report.available === false) continue;
    const row = groupSummaryRow(group, report);
    cleanupSlocSaved += row.cleanupSlocSaved;
    if (row.disposition === 'waived') waived = true;
    groups.push(row);
  }

  const summary = {
    version: 1,
    available: true,
    sessionId: session.id ?? null,
    summarizedAt: new Date().toISOString(),
    range: main.range,
    verdict: main.verdict,
    size: main.size,
    complexity: main.complexity,
    duplication: main.duplication,
    items: main.items,
    groupsAssessed: groups.length,
    cleanupSlocSaved,
    waived,
    ...totalActOutcome(groups),
    hotspotsReduced: main.complexity?.hotspotsReduced?.length ?? 0,
    briefContext: briefContextCounts(sessionDir),
    groups,
  };

  if (writeFiles) {
    writeJson(path.join(sessionDir, 'quality-summary.json'), summary);
    fs.writeFileSync(path.join(sessionDir, 'quality-summary.md'), renderSessionQualityMarkdown(summary), 'utf8');
  }

  return summary;
}

/**
 * Compact digest shape stored in `.forge/sessions.jsonl`.
 * @param {Record<string, any> | null | undefined} summary
 */
export function compactQualityDigest(summary) {
  if (!summary || summary.available !== true) return null;
  return {
    netSloc: summary.size?.total?.netSloc ?? 0,
    addedProdSloc: summary.size?.prod?.addedSloc ?? 0,
    addedTestSloc: summary.size?.tests?.addedSloc ?? 0,
    deletedSloc: summary.size?.total?.deletedSloc ?? 0,
    maxCyclomatic: summary.complexity?.maxCyclomatic ?? 0,
    duplicatedLines: summary.duplication?.duplicatedLines ?? 0,
    cleanupSlocSaved: summary.cleanupSlocSaved ?? 0,
    groupsAssessed: summary.groupsAssessed ?? 0,
    waived: summary.waived === true,
    ...outcomeLogOf(summary),
  };
}

/**
 * Compute current diffHash for a group to verify freshness in `group-close.mjs`.
 * @param {{ cwd: string, sessionDir: string, session: Record<string, any>, group: string, exclude?: string[] }} opts
 */
export function currentGroupDiffHash({ cwd, sessionDir, session, group, exclude = [], report = null }) {
  const scanCwd = resolveQualityCwd(cwd, session, report?.scanCwd ?? null);
  if (report?.rangeBase && report?.rangeHead) {
    return computeDiffHash({
      cwd: scanCwd,
      baseCommit: report.rangeBase,
      headCommit: report.rangeHead,
      includeWorktree: false,
      exclude,
    });
  }
  const baseCommit = resolveGroupBaseCommit(session, group);
  if (!baseCommit) return null;
  const previousFileHashes = collectPreviousGroupFileHashes(cwd, sessionDir, group, session);
  let hash = computeDiffHash({ cwd: scanCwd, baseCommit, includeWorktree: true, previousFileHashes, exclude });
  if (!hash) return hash;
  // Same nested fold as assessGroup, or every nested-repo session reads as stale.
  const earlier = mergeOtherGroupFileHashes(sessionDir, group);
  for (const repo of nestedRepos(scanCwd, session)) {
    const sub = computeDiffHash({
      cwd: repo.cwd,
      baseCommit: repo.base,
      includeWorktree: true,
      previousFileHashes: scopedFileHashes(earlier, repo.rel),
      exclude,
    });
    if (sub) hash = foldDiffHash(hash, repo.rel, sub);
  }
  return hash;
}
