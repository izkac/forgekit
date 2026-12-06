/**
 * Shared contract, validation, scaffolding, delta calculation, and Markdown
 * rendering for the `debloat` pipeline.
 *
 * JSON is the single source of truth; paired Markdown is always generated via
 * {@link renderMarkdown} so the report and action plan can never drift.
 */

import fs from 'node:fs';
import path from 'node:path';
import { TARGETS, assertTarget } from './classify.mjs';
import { SCORE_BANDS } from './metrics.mjs';

export const DEBLOAT_DIR = '.debloat';

export const MODES = Object.freeze(['analyze', 'clean']);

export const CODE_ACTION_CATEGORIES = Object.freeze([
  'dead_code',
  'unused_export',
  'unused_file',
  'unused_dependency',
  'heavy_dependency',
  'obsolete_shim_or_flag',
  'duplication',
  'over_abstraction',
  'complexity_hotspot',
  'oversized_module',
  'verbose_boilerplate',
]);

export const TEST_ACTION_CATEGORIES = Object.freeze([
  'redundant_test_layer',
  'duplicate_test_setup',
  'stale_or_skipped_test',
  'low_signal_or_flaky_test',
  'orphaned_mock_server',
  'orphaned_perf_or_load_harness',
  'bloated_fixture_or_snapshot',
  'unused_test_helper_or_config',
  'unused_test_dependency',
  'over_mocked_or_fragile_test',
  'verbose_non_parameterized_tests',
]);

export const ALL_ACTION_CATEGORIES = Object.freeze([
  ...CODE_ACTION_CATEGORIES,
  ...TEST_ACTION_CATEGORIES,
]);

export const RISK_TIERS = Object.freeze(['safe', 'refactor', 'confirm_required']);
export const PRIORITIES = Object.freeze(['high', 'medium', 'low']);
export const ACTION_STATUSES = Object.freeze([
  'planned',
  'approved',
  'applied',
  'skipped',
  'deferred',
  'reverted',
]);
export const VERIFICATION_STATUSES = Object.freeze(['pass', 'fail', 'skipped']);

const MODE_SET = new Set(MODES);
const TARGET_SET = new Set(TARGETS);
const SCORE_BAND_SET = new Set(SCORE_BANDS);
const CODE_CAT_SET = new Set(CODE_ACTION_CATEGORIES);
const TEST_CAT_SET = new Set(TEST_ACTION_CATEGORIES);
const RISK_TIER_SET = new Set(RISK_TIERS);
const PRIORITY_SET = new Set(PRIORITIES);
const ACTION_STATUS_SET = new Set(ACTION_STATUSES);
const VERIFICATION_STATUS_SET = new Set(VERIFICATION_STATUSES);

const ACTION_ID_RE = /^A-[0-9]{3}$/;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

/**
 * @param {Date} date
 * @returns {string}
 */
export function compactStamp(date) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

/**
 * @param {string} input
 * @returns {string}
 */
export function slugify(input) {
  return (
    String(input)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'all'
  );
}

/**
 * Compute before → after deltas for a `clean` report from its `analyze` parent metrics
 * and the post-clean scan metrics.
 *
 * @param {Record<string, any>} beforeMetrics
 * @param {Record<string, any>} afterMetrics
 */
export function computeMetricsDelta(beforeMetrics, afterMetrics) {
  const bWo = beforeMetrics?.loc?.without_dependencies?.sloc ?? 0;
  const aWo = afterMetrics?.loc?.without_dependencies?.sloc ?? 0;
  const bWd = beforeMetrics?.loc?.with_dependencies?.sloc;
  const aWd = afterMetrics?.loc?.with_dependencies?.sloc;
  const bCx = beforeMetrics?.complexity?.score ?? 0;
  const aCx = afterMetrics?.complexity?.score ?? 0;
  const bBl = beforeMetrics?.bloat?.score ?? 0;
  const aBl = afterMetrics?.bloat?.score ?? 0;
  const bFiles = beforeMetrics?.loc?.without_dependencies?.files ?? 0;
  const aFiles = afterMetrics?.loc?.without_dependencies?.files ?? 0;

  return {
    sloc_without_dependencies_delta: aWo - bWo,
    sloc_with_dependencies_delta:
      typeof bWd === 'number' && typeof aWd === 'number' ? aWd - bWd : null,
    files_delta: aFiles - bFiles,
    complexity_score_delta: aCx - bCx,
    bloat_score_delta: aBl - bBl,
  };
}

/**
 * Build a schema-valid skeleton for `analyze` or `clean`.
 *
 * @param {{
 *   mode: 'analyze' | 'clean',
 *   target: 'tests' | 'code',
 *   area: string,
 *   areaLabel?: string,
 *   headSha?: string,
 *   parentReport?: string,
 *   metrics: Record<string, unknown>,
 *   beforeMetrics?: Record<string, unknown>,
 *   parentActions?: Array<Record<string, unknown>>,
 *   now: Date,
 * }} opts
 */
export function buildDebloatSkeleton(opts) {
  const {
    mode,
    area,
    areaLabel,
    headSha,
    parentReport,
    metrics,
    beforeMetrics,
    parentActions,
    now,
  } = opts;

  if (!MODE_SET.has(mode)) {
    throw new Error(`Invalid mode "${mode}". Expected one of: ${MODES.join(', ')}`);
  }
  const target = assertTarget(opts.target);
  if (mode === 'clean' && !parentReport) {
    throw new Error('clean reports require --parent <analyze-report-id> so actions and before/after deltas stay grounded.');
  }

  const areaSlug = slugify(area || 'all');
  const stamp = compactStamp(now);
  const reportId = `${stamp}-${target}-${areaSlug}`;
  const fileBase = `${reportId}-${mode}`;

  /** @type {Record<string, unknown>} */
  const scope = {
    area: area || 'all',
    area_label: areaLabel || area || 'all areas',
  };
  if (headSha) scope.head_sha = headSha;

  const actions =
    mode === 'clean' && Array.isArray(parentActions)
      ? parentActions.map((a) => ({ ...a }))
      : [];

  /** @type {Record<string, unknown>} */
  const report = {
    report_id: reportId,
    mode,
    target,
    created_at: now.toISOString(),
    scope,
    metrics,
    summary: {
      headline: '',
      top_findings: [],
    },
    actions,
  };

  if (parentReport) report.parent_report = parentReport;
  if (mode === 'clean') {
    if (beforeMetrics) {
      report.before_metrics = beforeMetrics;
      report.delta = computeMetricsDelta(beforeMetrics, metrics);
    }
    report.verification = {
      baseline: [],
      post_clean: [],
    };
  }

  return { reportId, fileBase, report };
}

/**
 * Validate a debloat JSON report against the runtime contract.
 * @param {unknown} report
 * @returns {{ ok: true, report: Record<string, any> } | { ok: false, errors: string[] }}
 */
export function validateReport(report) {
  /** @type {string[]} */
  const errors = [];

  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    return { ok: false, errors: ['root must be an object'] };
  }
  const r = /** @type {Record<string, any>} */ (report);

  requireNonEmptyString(r, 'report_id', errors);
  if (typeof r.mode !== 'string' || !MODE_SET.has(r.mode)) {
    errors.push(`mode must be one of: ${MODES.join(', ')}`);
  }
  if (typeof r.target !== 'string' || !TARGET_SET.has(r.target)) {
    errors.push(`target must be strictly one of: ${TARGETS.join(', ')} (mutually exclusive)`);
  }
  if (typeof r.created_at !== 'string' || !ISO_UTC_RE.test(r.created_at) || Number.isNaN(Date.parse(r.created_at))) {
    errors.push('created_at must be an ISO-8601 UTC timestamp');
  }

  if (!r.scope || typeof r.scope !== 'object' || Array.isArray(r.scope)) {
    errors.push('scope must be an object');
  } else {
    requireNonEmptyString(r.scope, 'area', errors, 'scope');
  }

  if (r.mode === 'clean' && (typeof r.parent_report !== 'string' || !r.parent_report)) {
    errors.push('clean reports require parent_report');
  }

  validateMetricsObject(r.metrics, 'metrics', errors);
  if (r.before_metrics !== undefined) {
    validateMetricsObject(r.before_metrics, 'before_metrics', errors);
  }

  if (!r.summary || typeof r.summary !== 'object' || Array.isArray(r.summary)) {
    errors.push('summary must be an object');
  } else {
    if (r.summary.headline !== undefined && typeof r.summary.headline !== 'string') {
      errors.push('summary.headline must be a string');
    }
    if (
      r.summary.top_findings !== undefined &&
      (!Array.isArray(r.summary.top_findings) || r.summary.top_findings.some((x) => typeof x !== 'string'))
    ) {
      errors.push('summary.top_findings must be an array of strings');
    }
  }

  if (!Array.isArray(r.actions)) {
    errors.push('actions must be an array');
  } else {
    const allowedCats = r.target === 'tests' ? TEST_CAT_SET : r.target === 'code' ? CODE_CAT_SET : null;
    const seenIds = new Set();
    r.actions.forEach((action, i) => {
      validateAction(action, i, allowedCats, seenIds, errors);
    });
  }

  if (r.verification !== undefined) {
    validateVerification(r.verification, errors);
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, report: r };
}

/**
 * @param {unknown} obj
 * @param {string} prefix
 * @param {string[]} errors
 */
function validateMetricsObject(obj, prefix, errors) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    errors.push(`${prefix} must be an object`);
    return;
  }
  const m = /** @type {Record<string, any>} */ (obj);
  if (!m.loc || typeof m.loc !== 'object') {
    errors.push(`${prefix}.loc must be an object`);
  } else {
    const wo = m.loc.without_dependencies;
    const wd = m.loc.with_dependencies;
    if (!wo || typeof wo.sloc !== 'number' || wo.sloc < 0) {
      errors.push(`${prefix}.loc.without_dependencies.sloc must be a non-negative number`);
    }
    if (!wd || (wd.sloc !== null && (typeof wd.sloc !== 'number' || wd.sloc < 0))) {
      errors.push(`${prefix}.loc.with_dependencies.sloc must be a non-negative number or null`);
    }
  }
  for (const key of ['complexity', 'bloat']) {
    const block = m[key];
    if (!block || typeof block !== 'object') {
      errors.push(`${prefix}.${key} must be an object`);
    } else {
      if (typeof block.score !== 'number' || block.score < 0 || block.score > 100) {
        errors.push(`${prefix}.${key}.score must be a number in 0..100`);
      }
      if (typeof block.band !== 'string' || !SCORE_BAND_SET.has(block.band)) {
        errors.push(`${prefix}.${key}.band must be one of: ${SCORE_BANDS.join(', ')}`);
      }
    }
  }
}

/**
 * @param {unknown} action
 * @param {number} index
 * @param {Set<string> | null} allowedCats
 * @param {Set<string>} seenIds
 * @param {string[]} errors
 */
function validateAction(action, index, allowedCats, seenIds, errors) {
  const prefix = `actions[${index}]`;
  if (!action || typeof action !== 'object' || Array.isArray(action)) {
    errors.push(`${prefix} must be an object`);
    return;
  }
  const a = /** @type {Record<string, any>} */ (action);
  if (typeof a.id !== 'string' || !ACTION_ID_RE.test(a.id)) {
    errors.push(`${prefix}.id must match A-###`);
  } else if (seenIds.has(a.id)) {
    errors.push(`${prefix}.id duplicate "${a.id}"`);
  } else {
    seenIds.add(a.id);
  }

  if (typeof a.category !== 'string' || (allowedCats && !allowedCats.has(a.category))) {
    errors.push(`${prefix}.category "${String(a.category)}" is invalid for this target`);
  }
  if (typeof a.priority !== 'string' || !PRIORITY_SET.has(a.priority)) {
    errors.push(`${prefix}.priority must be one of: ${PRIORITIES.join(', ')}`);
  }
  if (typeof a.risk_tier !== 'string' || !RISK_TIER_SET.has(a.risk_tier)) {
    errors.push(`${prefix}.risk_tier must be one of: ${RISK_TIERS.join(', ')}`);
  }
  if (typeof a.status !== 'string' || !ACTION_STATUS_SET.has(a.status)) {
    errors.push(`${prefix}.status must be one of: ${ACTION_STATUSES.join(', ')}`);
  }
  requireNonEmptyString(a, 'title', errors, prefix);
  requireNonEmptyString(a, 'evidence', errors, prefix);
  requireNonEmptyString(a, 'proposed_change', errors, prefix);
  if (!Array.isArray(a.locations) || a.locations.length < 1 || a.locations.some((l) => typeof l !== 'string' || !l)) {
    errors.push(`${prefix}.locations must be a non-empty array of strings`);
  }
  if (a.estimated_loc_saved !== undefined && (typeof a.estimated_loc_saved !== 'number' || a.estimated_loc_saved < 0)) {
    errors.push(`${prefix}.estimated_loc_saved must be a non-negative number when present`);
  }
  if (
    a.estimated_dep_loc_saved !== undefined &&
    (typeof a.estimated_dep_loc_saved !== 'number' || a.estimated_dep_loc_saved < 0)
  ) {
    errors.push(`${prefix}.estimated_dep_loc_saved must be a non-negative number when present`);
  }
  if (
    a.complexity_impact !== undefined &&
    (typeof a.complexity_impact !== 'string' || a.complexity_impact.trim().length < 1)
  ) {
    errors.push(`${prefix}.complexity_impact must be a non-empty string when present`);
  }
  if (
    a.behavior_guarantee !== undefined &&
    (typeof a.behavior_guarantee !== 'string' || a.behavior_guarantee.trim().length < 1)
  ) {
    errors.push(`${prefix}.behavior_guarantee must be a non-empty string when present`);
  }
}

/**
 * @param {unknown} verification
 * @param {string[]} errors
 */
function validateVerification(verification, errors) {
  if (!verification || typeof verification !== 'object' || Array.isArray(verification)) {
    errors.push('verification must be an object');
    return;
  }
  const v = /** @type {Record<string, any>} */ (verification);
  for (const phase of ['baseline', 'post_clean']) {
    if (v[phase] === undefined) continue;
    if (!Array.isArray(v[phase])) {
      errors.push(`verification.${phase} must be an array`);
      continue;
    }
    v[phase].forEach((entry, i) => {
      if (!entry || typeof entry !== 'object') {
        errors.push(`verification.${phase}[${i}] must be an object`);
        return;
      }
      if (typeof entry.command !== 'string' || !entry.command) {
        errors.push(`verification.${phase}[${i}].command must be a non-empty string`);
      }
      if (typeof entry.status !== 'string' || !VERIFICATION_STATUS_SET.has(entry.status)) {
        errors.push(`verification.${phase}[${i}].status must be pass|fail|skipped`);
      }
    });
  }
}

/**
 * @param {Record<string, unknown>} obj
 * @param {string} key
 * @param {string[]} errors
 * @param {string} [prefix]
 */
function requireNonEmptyString(obj, key, errors, prefix = '') {
  const p = prefix ? `${prefix}.` : '';
  if (typeof obj[key] !== 'string' || obj[key].trim().length < 1) {
    errors.push(`${p}${key} must be a non-empty string`);
  }
}

/**
 * Find the latest `.debloat/*.json` report matching optional filters.
 * @param {string} debloatDir
 * @param {{ mode?: 'analyze' | 'clean', target?: 'tests' | 'code', area?: string }} [filter]
 * @returns {string | null}
 */
export function findLatestReportJson(debloatDir, filter = {}) {
  if (!fs.existsSync(debloatDir)) return null;
  const suffix = filter.mode ? `-${filter.mode}.json` : '.json';
  const candidates = fs
    .readdirSync(debloatDir)
    .filter((name) => name.endsWith(suffix))
    .map((name) => {
      const full = path.join(debloatDir, name);
      return { full, mtime: fs.statSync(full).mtimeMs };
    })
    .sort((a, b) => b.mtime - a.mtime);

  for (const c of candidates) {
    if (!filter.target && !filter.area) return c.full;
    try {
      const parsed = JSON.parse(fs.readFileSync(c.full, 'utf8'));
      if (filter.target && parsed.target !== filter.target) continue;
      if (filter.area && parsed.scope?.area !== filter.area) continue;
      return c.full;
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * Resolve a parent report by ID or path inside `debloatDir`.
 * @param {string} debloatDir
 * @param {string} parentRef
 * @returns {string | null}
 */
export function resolveParentReportPath(debloatDir, parentRef) {
  if (fs.existsSync(parentRef) && fs.statSync(parentRef).isFile()) {
    return path.resolve(parentRef);
  }
  const direct = path.join(debloatDir, `${parentRef}-analyze.json`);
  if (fs.existsSync(direct)) return direct;
  const exact = path.join(debloatDir, parentRef.endsWith('.json') ? parentRef : `${parentRef}.json`);
  if (fs.existsSync(exact)) return exact;
  return null;
}

/**
 * @param {Record<string, any>} report
 * @returns {string}
 */
export function formatSummary(report) {
  const wo = report.metrics?.loc?.without_dependencies ?? {};
  const wd = report.metrics?.loc?.with_dependencies ?? {};
  const cx = report.metrics?.complexity ?? {};
  const bl = report.metrics?.bloat ?? {};
  const actions = Array.isArray(report.actions) ? report.actions : [];

  const byStatus = {};
  for (const s of ACTION_STATUSES) byStatus[s] = 0;
  for (const a of actions) {
    if (a.status in byStatus) byStatus[a.status] += 1;
  }

  const lines = [
    `report_id: ${report.report_id}`,
    `mode: ${report.mode}`,
    `target: ${report.target}`,
    `area: ${report.scope?.area ?? 'all'} (${report.scope?.area_label ?? 'all areas'})`,
    `complexity_score: ${cx.score}/100 (${cx.band})`,
    `bloat_score: ${bl.score}/100 (${bl.band})`,
    `loc_without_deps: ${wo.sloc ?? 0} SLOC (${wo.files ?? 0} files)`,
    `loc_with_deps: ${typeof wd.sloc === 'number' ? `${wd.sloc} SLOC` : `unavailable (${wd.status ?? 'unknown'})`}`,
    `actions: ${actions.length} (planned=${byStatus.planned}, applied=${byStatus.applied}, skipped=${byStatus.skipped}, deferred=${byStatus.deferred}, reverted=${byStatus.reverted})`,
  ];
  return lines.join('\n');
}

/**
 * Format a signed delta for Markdown tables.
 * @param {number | null | undefined} n
 * @param {string} [unit]
 * @returns {string}
 */
function fmtDelta(n, unit = '') {
  if (typeof n !== 'number') return '—';
  const sign = n > 0 ? '+' : '';
  return `${sign}${n.toLocaleString('en-US')}${unit}`;
}

/**
 * Render the concise human-readable Markdown report from a validated JSON object.
 * @param {Record<string, any>} report
 * @returns {string}
 */
export function renderMarkdown(report) {
  const m = report.metrics;
  const wo = m.loc.without_dependencies;
  const wd = m.loc.with_dependencies;
  const cx = m.complexity;
  const bl = m.bloat;
  const actions = /** @type {Array<Record<string, any>>} */ (report.actions ?? []);

  const out = [];
  out.push(
    `# Debloat ${report.mode} — \`${report.target}\` (${report.scope.area_label ?? report.scope.area})`,
  );
  out.push('');
  out.push(`**Report ID:** ${report.report_id}`);
  out.push(`**Mode:** ${report.mode} | **Target:** \`${report.target}\` | **Area:** \`${report.scope.area}\``);
  out.push(`**Created:** ${report.created_at}`);
  if (report.scope.head_sha) out.push(`**HEAD SHA:** \`${report.scope.head_sha}\``);
  if (report.parent_report) out.push(`**Parent analyze report:** \`${report.parent_report}\``);
  out.push('');

  if (report.summary?.headline) {
    out.push('## Summary');
    out.push('');
    out.push(report.summary.headline);
    out.push('');
  }

  // Scorecard table
  out.push('## Scorecard');
  out.push('');
  if (report.mode === 'clean' && report.before_metrics && report.delta) {
    const bm = report.before_metrics;
    const d = report.delta;
    out.push('| Metric | Before | After | Delta |');
    out.push('| ------ | ------ | ----- | ----- |');
    out.push(
      `| **Complexity score** (0–100, lower is simpler) | ${bm.complexity.score} (${bm.complexity.band}) | ${cx.score} (${cx.band}) | ${fmtDelta(d.complexity_score_delta)} |`,
    );
    out.push(
      `| **Bloat score** (0–100, lower is leaner) | ${bm.bloat.score} (${bm.bloat.band}) | ${bl.score} (${bl.band}) | ${fmtDelta(d.bloat_score_delta)} |`,
    );
    out.push(
      `| **LOC without dependencies** | ${bm.loc.without_dependencies.sloc.toLocaleString('en-US')} SLOC (${bm.loc.without_dependencies.files} files) | ${wo.sloc.toLocaleString('en-US')} SLOC (${wo.files} files) | ${fmtDelta(d.sloc_without_dependencies_delta, ' SLOC')} |`,
    );
    const bWdStr =
      typeof bm.loc.with_dependencies.sloc === 'number'
        ? `${bm.loc.with_dependencies.sloc.toLocaleString('en-US')} SLOC`
        : 'unavailable';
    const aWdStr =
      typeof wd.sloc === 'number'
        ? `${wd.sloc.toLocaleString('en-US')} SLOC`
        : 'unavailable';
    out.push(
      `| **LOC with dependencies** | ${bWdStr} | ${aWdStr} | ${fmtDelta(d.sloc_with_dependencies_delta, ' SLOC')} |`,
    );
    out.push('');
  } else {
    out.push('| Metric | Value | Notes |');
    out.push('| ------ | ----- | ----- |');
    out.push(
      `| **Complexity score** (0–100, lower is simpler) | **${cx.score}** (${cx.band}) | mean cyclo ${cx.mean_cyclomatic}, p95 ${cx.p95_cyclomatic}, max depth ${cx.max_nesting_depth} |`,
    );
    out.push(
      `| **Bloat score** (0–100, lower is leaner) | **${bl.score}** (${bl.band}) | dup ${bl.duplication.percentage}%, unreferenced hints ${bl.unreferenced_candidates.length} |`,
    );
    out.push(
      `| **LOC without dependencies** | **${wo.sloc.toLocaleString('en-US')}** SLOC | ${wo.total_lines.toLocaleString('en-US')} total lines (${wo.comments} comments, ${wo.blank} blank) across ${wo.files} file(s) |`,
    );
    const wdVal =
      typeof wd.sloc === 'number'
        ? `**${wd.sloc.toLocaleString('en-US')}** SLOC`
        : `unavailable (${wd.status})`;
    const wdNotes =
      typeof wd.sloc === 'number'
        ? `${(wd.dependencies_sloc ?? 0).toLocaleString('en-US')} dep SLOC across ${wd.total_dependency_packages} pkg(s) (${wd.direct_dependencies} direct, ${wd.transitive_dependencies} transitive; ${wd.attribution})`
        : wd.notes?.join('; ') || wd.attribution;
    out.push(`| **LOC with dependencies** | ${wdVal} | ${wdNotes} |`);
    out.push('');
  }

  // Top findings
  const topFindings = report.summary?.top_findings ?? [];
  if (topFindings.length > 0) {
    out.push('### Key findings');
    out.push('');
    for (const f of topFindings) out.push(`- ${f}`);
    out.push('');
  }

  // Projected LOC reduction & simplification summary (analyze mode)
  if (report.mode === 'analyze' && actions.length > 0) {
    const totalOwnSaved = actions.reduce(
      (sum, a) => sum + (typeof a.estimated_loc_saved === 'number' ? a.estimated_loc_saved : 0),
      0,
    );
    const totalDepSaved = actions.reduce(
      (sum, a) => sum + (typeof a.estimated_dep_loc_saved === 'number' ? a.estimated_dep_loc_saved : 0),
      0,
    );
    const pctSaved = wo.sloc > 0 ? ((totalOwnSaved / wo.sloc) * 100).toFixed(1) : '0.0';
    const simplifyCategories = new Set([
      'duplication',
      'over_abstraction',
      'complexity_hotspot',
      'oversized_module',
      'verbose_boilerplate',
      'duplicate_test_setup',
      'verbose_non_parameterized_tests',
      'bloated_fixture_or_snapshot',
      'over_mocked_or_fragile_test',
    ]);
    const simplifyCount = actions.filter((a) => simplifyCategories.has(a.category)).length;
    const removalCount = actions.length - simplifyCount;

    out.push('## Projected LOC Reduction & Simplification Impact');
    out.push('');
    out.push('| Lever | Actions | Estimated Reduction |');
    out.push('| ----- | ------- | ------------------- |');
    out.push(
      `| **Total projected reduction (same features & behavior)** | ${actions.length} (${removalCount} removal, ${simplifyCount} simplify/refactor) | **-${totalOwnSaved.toLocaleString('en-US')} own SLOC (-${pctSaved}%)**${totalDepSaved > 0 ? `, **-${totalDepSaved.toLocaleString('en-US')} dep SLOC**` : ''} |`,
    );
    out.push('');
  }

  // Tests breakdown when target === 'tests'
  if (report.target === 'tests' && bl.tests_breakdown) {
    out.push('## Test Suite Breakdown');
    out.push('');
    out.push('| Category | Files | SLOC |');
    out.push('| -------- | ----- | ---- |');
    for (const [cat, stats] of Object.entries(bl.tests_breakdown)) {
      if (stats.files > 0) {
        out.push(`| \`${cat}\` | ${stats.files} | ${stats.sloc.toLocaleString('en-US')} |`);
      }
    }
    out.push('');
    const hygieneBits = [];
    if (bl.test_to_code_ratio !== null && bl.test_to_code_ratio !== undefined) {
      hygieneBits.push(`test-to-code ratio: **${bl.test_to_code_ratio}x** (prod SLOC: ${bl.companion_code_sloc?.toLocaleString('en-US')})`);
    }
    hygieneBits.push(`skipped tests: **${bl.skipped_tests ?? 0}**`);
    hygieneBits.push(`sleep/timer calls: **${bl.sleep_calls ?? 0}**`);
    hygieneBits.push(`assertion-free test files: **${(bl.assertion_free_test_files ?? []).length}**`);
    out.push(`Hygiene signals: ${hygieneBits.join(' | ')}`);
    out.push('');
  }

  // Heaviest dependencies
  if (Array.isArray(wd.top_dependencies) && wd.top_dependencies.length > 0) {
    out.push('## Heaviest Dependencies');
    out.push('');
    out.push('| Package | Version | Direct? | SLOC | Files |');
    out.push('| ------- | ------- | ------- | ---- | ----- |');
    for (const dep of wd.top_dependencies.slice(0, 8)) {
      out.push(
        `| \`${dep.name}\` | ${dep.version} | ${dep.direct ? 'yes' : 'no'} | ${dep.sloc.toLocaleString('en-US')} | ${dep.files} |`,
      );
    }
    out.push('');
  }

  // Complexity hotspots
  if (Array.isArray(cx.hotspots) && cx.hotspots.length > 0) {
    out.push('## Complexity Hotspots');
    out.push('');
    out.push('| Location | Function | Cyclomatic | SLOC | Max Depth |');
    out.push('| -------- | -------- | ---------- | ---- | --------- |');
    for (const h of cx.hotspots.slice(0, 8)) {
      out.push(`| \`${h.file}:${h.line}\` | \`${h.name}\` | ${h.cyclomatic} | ${h.sloc} | ${h.max_depth} |`);
    }
    out.push('');
  }

  // Action plan
  out.push(report.mode === 'clean' ? '## Clean Actions & Outcomes' : '## Prioritized Action Plan');
  out.push('');
  if (actions.length === 0) {
    out.push('_No actions recorded._');
    out.push('');
  } else {
    const tierOrder = ['safe', 'refactor', 'confirm_required'];
    const tierHeading = {
      safe: 'Tier 1 — Safe / Mechanical',
      refactor: 'Tier 2 — Behavior-Preserving Refactor',
      confirm_required: 'Tier 3 — Confirmation Required (Ambiguous / High-Risk)',
    };
    for (const tier of tierOrder) {
      const grouped = actions.filter((a) => a.risk_tier === tier);
      if (grouped.length === 0) continue;
      out.push(`### ${tierHeading[tier]}`);
      out.push('');
      for (const a of grouped) {
        const savedParts = [];
        if (typeof a.estimated_loc_saved === 'number' && a.estimated_loc_saved > 0) {
          savedParts.push(`-${a.estimated_loc_saved.toLocaleString('en-US')} SLOC`);
        }
        if (typeof a.estimated_dep_loc_saved === 'number' && a.estimated_dep_loc_saved > 0) {
          savedParts.push(`-${a.estimated_dep_loc_saved.toLocaleString('en-US')} dep SLOC`);
        }
        const locHint = savedParts.length > 0 ? ` (${savedParts.join(', ')})` : '';
        out.push(`- **${a.id}** [${a.priority} | \`${a.category}\` | status: \`${a.status}\`] **${a.title}**${locHint}`);
        out.push(`  - Locations: ${a.locations.map((l) => `\`${l}\``).join(', ')}`);
        out.push(`  - Evidence: ${a.evidence}`);
        out.push(`  - How to simplify / change: ${a.proposed_change}`);
        if (a.complexity_impact) out.push(`  - Complexity impact: ${a.complexity_impact}`);
        if (a.behavior_guarantee) out.push(`  - Behavior preserved: ${a.behavior_guarantee}`);
        if (a.outcome_note) out.push(`  - Outcome: ${a.outcome_note}`);
      }
      out.push('');
    }
  }

  // Verification record for clean mode
  if (report.mode === 'clean' && report.verification) {
    out.push('## Verification Record');
    out.push('');
    out.push('| Phase | Command | Status |');
    out.push('| ----- | ------- | ------ |');
    for (const phase of ['baseline', 'post_clean']) {
      for (const entry of report.verification[phase] ?? []) {
        out.push(`| ${phase} | \`${entry.command}\` | **${entry.status}** |`);
      }
    }
    out.push('');
  }

  return out.join('\n').trimEnd();
}
