/**
 * Shared contract, validation, scaffolding, speedup/coverage-parity delta
 * calculation, and Markdown rendering for the `test-optimize` pipeline.
 *
 * JSON is the single source of truth; paired Markdown is always generated via
 * {@link renderMarkdown} so timing numbers, actions, and outcomes never drift.
 */

import fs from 'node:fs';
import path from 'node:path';
import { SCORE_BANDS, clampScore, scoreBand } from '../debloat/metrics.mjs';
import { formatDuration } from './profile.mjs';

export const TEST_OPTIMIZE_DIR = '.test-optimize';

export const MODES = Object.freeze(['analyze', 'optimize']);

export const OPTIMIZE_PHASES = Object.freeze([
  'phase0_config',
  'phase1_harness_setup',
  'phase2_structural',
]);

export const ACTION_CATEGORIES = Object.freeze([
  'worker_and_memory_config',
  'transform_and_cache',
  'db_worker_reuse',
  'dirty_collection_cleanup',
  'harness_hot_path_io',
  'pure_test_project_split',
  'heavy_module_or_icon_stub',
  'setup_aftereach_lazy_hook',
  'timers_waits_and_delays',
  'barrel_or_app_mount_split',
  'dom_engine_switch',
  'subprocess_or_instance_reuse',
  'layering_or_e2e_shift',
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
const PHASE_SET = new Set(OPTIMIZE_PHASES);
const CATEGORY_SET = new Set(ACTION_CATEGORIES);
const SCORE_BAND_SET = new Set(SCORE_BANDS);
const RISK_TIER_SET = new Set(RISK_TIERS);
const PRIORITY_SET = new Set(PRIORITIES);
const ACTION_STATUS_SET = new Set(ACTION_STATUSES);
const VERIFICATION_STATUS_SET = new Set(VERIFICATION_STATUSES);

const ACTION_ID_RE = /^O-[0-9]{3}$/;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

/** @param {Date} date */
export function compactStamp(date) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

/** @param {string} input */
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
 * Piecewise linear interpolation helper over sorted `[x, y]` knots.
 * @param {number} value
 * @param {Array<[number, number]>} knots
 * @returns {number}
 */
function piecewiseLinear(value, knots) {
  if (!Number.isFinite(value) || value <= knots[0][0]) return knots[0][1];
  for (let i = 1; i < knots.length; i += 1) {
    const [x0, y0] = knots[i - 1];
    const [x1, y1] = knots[i];
    if (value <= x1) {
      const t = (value - x0) / (x1 - x0);
      return y0 + t * (y1 - y0);
    }
  }
  return knots[knots.length - 1][1];
}

/**
 * Compute a language-agnostic `0–100` speed risk score directly from measured timing
 * profile data (wall clock, single-test/file outliers, Pareto concentration, and
 * parallelism ratio). Ensures slow Rust, Go, Python, JVM, or C# suites never report
 * a misleading "low" risk score when static JS rules don't fire.
 *
 * @param {Record<string, any> | null | undefined} profile
 * @returns {{ score: number, band: string, factors: { wall_clock: number, outliers: number, pareto_skew: number, low_parallelism: number } } | null}
 */
export function computeTimingRisk(profile) {
  if (!profile || typeof profile.total_wall_ms !== 'number') return null;

  const wallMs = Math.max(0, profile.total_wall_ms);
  const maxFileMs = typeof profile.max_file_ms === 'number' ? Math.max(0, profile.max_file_ms) : 0;
  const maxTestMs =
    Array.isArray(profile.slowest_tests) && typeof profile.slowest_tests[0]?.duration_ms === 'number'
      ? Math.max(0, profile.slowest_tests[0].duration_ms)
      : 0;
  const filesCount = typeof profile.files_count === 'number' ? profile.files_count : 0;
  const testsTotal = typeof profile.tests_total === 'number' ? profile.tests_total : 0;
  const pareto = typeof profile.pareto_top10_pct_share === 'number' ? profile.pareto_top10_pct_share : 0;
  const parallel = typeof profile.parallelism_ratio === 'number' ? profile.parallelism_ratio : 1;

  // 1. Wall-clock severity (15s -> 0, 2m -> 22, 5m -> 40, 10m -> 58, 20m -> 76, 30m -> 90, 45m+ -> 100)
  const wallScore = piecewiseLinear(wallMs, [
    [15_000, 0],
    [60_000, 14],
    [120_000, 22],
    [300_000, 40],
    [600_000, 58],
    [1_200_000, 76],
    [1_800_000, 90],
    [2_700_000, 100],
  ]);

  // 2. Single-test / single-file outlier severity
  const testOutlier = piecewiseLinear(maxTestMs, [
    [1_000, 0],
    [5_000, 25],
    [15_000, 50],
    [60_000, 78],
    [180_000, 95],
    [300_000, 100],
  ]);
  const fileOutlier = piecewiseLinear(maxFileMs, [
    [5_000, 0],
    [20_000, 25],
    [60_000, 50],
    [180_000, 75],
    [480_000, 95],
    [600_000, 100],
  ]);
  const outlierScore = Math.max(testOutlier, fileOutlier);

  // 3. Pareto skew (only meaningful when wall time >= 30s and >= 3 files/groups)
  const paretoScore =
    wallMs >= 30_000 && filesCount >= 3
      ? piecewiseLinear(pareto, [
          [35, 0],
          [55, 35],
          [70, 65],
          [85, 90],
          [95, 100],
        ])
      : 0;

  // 4. Low parallelism (only meaningful when wall time >= 30s and suite has >= 2 files or >= 10 tests)
  const parallelScore =
    wallMs >= 30_000 && (filesCount >= 2 || testsTotal >= 10)
      ? piecewiseLinear(parallel, [
          [1.0, 85],
          [1.5, 65],
          [2.0, 48],
          [3.0, 22],
          [4.0, 0],
        ])
      : 0;

  const score = clampScore(
    wallScore * 0.4 + outlierScore * 0.3 + paretoScore * 0.15 + parallelScore * 0.15,
  );
  return {
    score,
    band: scoreBand(score),
    factors: {
      wall_clock: clampScore(wallScore),
      outliers: clampScore(outlierScore),
      pareto_skew: clampScore(paretoScore),
      low_parallelism: clampScore(parallelScore),
    },
  };
}

/**
 * Blend a static scan's `risk` with measured timing profile risk when timing data exists.
 * Never mutates the input scan object.
 *
 * @param {Record<string, any>} scan
 * @param {Record<string, any> | null | undefined} timingProfile
 * @returns {Record<string, any>}
 */
export function applyTimingRisk(scan, timingProfile) {
  if (!scan || !scan.risk) return scan;
  const staticScore = typeof scan.risk.static_score === 'number' ? scan.risk.static_score : scan.risk.score;
  const timingRisk = computeTimingRisk(timingProfile);
  if (!timingRisk) {
    return {
      ...scan,
      risk: {
        ...scan.risk,
        static_score: staticScore,
        score_basis: 'static',
      },
    };
  }

  // When timing reveals real slowness beyond static heuristics (common for Rust/Go/Python/JVM),
  // let measured timing carry 70% weight so slow suites never look falsely "low".
  // When timing is faster than static risk, keep static visible (75% static / 25% timing).
  const blended =
    timingRisk.score > staticScore
      ? clampScore(timingRisk.score * 0.7 + staticScore * 0.3)
      : clampScore(staticScore * 0.75 + timingRisk.score * 0.25);

  return {
    ...scan,
    risk: {
      ...scan.risk,
      score: blended,
      band: scoreBand(blended),
      static_score: staticScore,
      timing_score: timingRisk.score,
      score_basis: 'static+timing',
      timing_factors: timingRisk.factors,
    },
  };
}

/**
 * Compute before → after wall-time speedup, risk delta, and strict
 * zero-coverage-loss parity for an `optimize` report.
 *
 * @param {Record<string, any> | null | undefined} beforeScan
 * @param {Record<string, any>} afterScan
 * @param {Record<string, any> | null | undefined} beforeProfile
 * @param {Record<string, any> | null | undefined} afterProfile
 */
export function computeOptimizationDelta(beforeScan, afterScan, beforeProfile, afterProfile) {
  const bRisk = beforeScan?.risk?.score ?? null;
  const aRisk = afterScan?.risk?.score ?? null;

  const bWall = beforeProfile?.total_wall_ms ?? null;
  const aWall = afterProfile?.total_wall_ms ?? null;
  const wallDeltaMs = typeof bWall === 'number' && typeof aWall === 'number' ? aWall - bWall : null;
  const speedupPct =
    typeof bWall === 'number' && bWall > 0 && typeof aWall === 'number'
      ? Number((((bWall - aWall) / bWall) * 100).toFixed(1))
      : null;

  const bWorker = beforeProfile?.total_worker_ms ?? null;
  const aWorker = afterProfile?.total_worker_ms ?? null;
  const workerDeltaMs =
    typeof bWorker === 'number' && typeof aWorker === 'number' ? aWorker - bWorker : null;

  const bPassed = beforeProfile?.passed ?? null;
  const aPassed = afterProfile?.passed ?? null;
  const bSkipped = beforeProfile?.skipped ?? null;
  const aSkipped = afterProfile?.skipped ?? null;
  const aFailed = afterProfile?.failed ?? null;

  /** @type {boolean | null} */
  let coverageParityOk = null;
  if (typeof bPassed === 'number' && typeof aPassed === 'number') {
    const noPassedDrop = aPassed >= bPassed;
    const noSkipIncrease =
      typeof bSkipped === 'number' && typeof aSkipped === 'number' ? aSkipped <= bSkipped : true;
    const noFailures = typeof aFailed === 'number' ? aFailed === 0 : true;
    coverageParityOk = noPassedDrop && noSkipIncrease && noFailures;
  }

  return {
    risk_score_delta: typeof bRisk === 'number' && typeof aRisk === 'number' ? aRisk - bRisk : null,
    wall_time_delta_ms: wallDeltaMs,
    worker_time_delta_ms: workerDeltaMs,
    speedup_pct: speedupPct,
    passed_delta:
      typeof bPassed === 'number' && typeof aPassed === 'number' ? aPassed - bPassed : null,
    skipped_delta:
      typeof bSkipped === 'number' && typeof aSkipped === 'number' ? aSkipped - bSkipped : null,
    coverage_parity_ok: coverageParityOk,
  };
}

/**
 * Scaffold a schema-valid `analyze` or `optimize` report.
 *
 * @param {{
 *   mode: 'analyze' | 'optimize',
 *   area: string,
 *   areaLabel?: string,
 *   headSha?: string,
 *   parentReport?: string,
 *   scan: Record<string, any>,
 *   timingProfile?: Record<string, any> | null,
 *   beforeScan?: Record<string, any> | null,
 *   beforeProfile?: Record<string, any> | null,
 *   parentActions?: Array<Record<string, any>>,
 *   now: Date,
 * }} opts
 */
export function buildOptimizeSkeleton(opts) {
  const {
    mode,
    area,
    areaLabel,
    headSha,
    parentReport,
    scan,
    timingProfile = null,
    beforeScan = null,
    beforeProfile = null,
    parentActions,
    now,
  } = opts;

  if (!MODE_SET.has(mode)) {
    throw new Error(`Invalid mode "${mode}". Expected one of: ${MODES.join(', ')}`);
  }
  if (mode === 'optimize' && !parentReport) {
    throw new Error('optimize reports require --parent <analyze-report-id> so actions and before/after speedup deltas stay grounded.');
  }

  const areaSlug = slugify(area || 'all');
  const stamp = compactStamp(now);
  const reportId = `${stamp}-${areaSlug}`;
  const fileBase = `${reportId}-${mode}`;

  /** @type {Record<string, unknown>} */
  const scope = {
    area: area || 'all',
    area_label: areaLabel || area || 'all areas',
  };
  if (headSha) scope.head_sha = headSha;

  const actions =
    mode === 'optimize' && Array.isArray(parentActions)
      ? parentActions.map((a) => ({ ...a }))
      : [];

  const effectiveScan = applyTimingRisk(scan, timingProfile);
  const effectiveBeforeScan = beforeScan ? applyTimingRisk(beforeScan, beforeProfile) : null;

  /** @type {Record<string, unknown>} */
  const report = {
    report_id: reportId,
    mode,
    created_at: now.toISOString(),
    scope,
    scan: effectiveScan,
    timing_profile: timingProfile,
    summary: {
      headline: '',
      top_findings: [],
    },
    actions,
  };

  if (parentReport) report.parent_report = parentReport;
  if (mode === 'optimize') {
    if (effectiveBeforeScan) report.before_scan = effectiveBeforeScan;
    if (beforeProfile) report.before_timing_profile = beforeProfile;
    report.delta = computeOptimizationDelta(effectiveBeforeScan, effectiveScan, beforeProfile, timingProfile);
    report.verification = {
      baseline: [],
      ab_benchmarks: [],
      anti_flake_runs: [],
      post_optimize: [],
    };
  }

  return { reportId, fileBase, report };
}

/**
 * Validate a `test-optimize` JSON report.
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
  if (typeof r.created_at !== 'string' || !ISO_UTC_RE.test(r.created_at) || Number.isNaN(Date.parse(r.created_at))) {
    errors.push('created_at must be an ISO-8601 UTC timestamp');
  }
  if (!r.scope || typeof r.scope !== 'object' || Array.isArray(r.scope)) {
    errors.push('scope must be an object');
  } else {
    requireNonEmptyString(r.scope, 'area', errors, 'scope');
  }

  if (r.mode === 'optimize' && (typeof r.parent_report !== 'string' || !r.parent_report)) {
    errors.push('optimize reports require parent_report');
  }

  validateScanObject(r.scan, 'scan', errors);
  if (r.before_scan !== undefined && r.before_scan !== null) {
    validateScanObject(r.before_scan, 'before_scan', errors);
  }
  if (r.timing_profile !== undefined && r.timing_profile !== null) {
    validateTimingProfile(r.timing_profile, 'timing_profile', errors);
  }
  if (r.before_timing_profile !== undefined && r.before_timing_profile !== null) {
    validateTimingProfile(r.before_timing_profile, 'before_timing_profile', errors);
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
    const seenIds = new Set();
    r.actions.forEach((a, i) => validateAction(a, i, seenIds, errors));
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
function validateScanObject(obj, prefix, errors) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    errors.push(`${prefix} must be an object`);
    return;
  }
  const s = /** @type {Record<string, any>} */ (obj);
  if (!s.risk || typeof s.risk !== 'object') {
    errors.push(`${prefix}.risk must be an object`);
  } else {
    if (typeof s.risk.score !== 'number' || s.risk.score < 0 || s.risk.score > 100) {
      errors.push(`${prefix}.risk.score must be a number in 0..100`);
    }
    if (typeof s.risk.band !== 'string' || !SCORE_BAND_SET.has(s.risk.band)) {
      errors.push(`${prefix}.risk.band must be one of: ${SCORE_BANDS.join(', ')}`);
    }
  }
}

/**
 * @param {unknown} obj
 * @param {string} prefix
 * @param {string[]} errors
 */
function validateTimingProfile(obj, prefix, errors) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    errors.push(`${prefix} must be an object`);
    return;
  }
  const p = /** @type {Record<string, any>} */ (obj);
  for (const numKey of ['total_wall_ms', 'passed', 'failed', 'skipped']) {
    if (typeof p[numKey] !== 'number' || p[numKey] < 0) {
      errors.push(`${prefix}.${numKey} must be a non-negative number`);
    }
  }
}

/**
 * @param {unknown} action
 * @param {number} index
 * @param {Set<string>} seenIds
 * @param {string[]} errors
 */
function validateAction(action, index, seenIds, errors) {
  const prefix = `actions[${index}]`;
  if (!action || typeof action !== 'object' || Array.isArray(action)) {
    errors.push(`${prefix} must be an object`);
    return;
  }
  const a = /** @type {Record<string, any>} */ (action);
  if (typeof a.id !== 'string' || !ACTION_ID_RE.test(a.id)) {
    errors.push(`${prefix}.id must match O-###`);
  } else if (seenIds.has(a.id)) {
    errors.push(`${prefix}.id duplicate "${a.id}"`);
  } else {
    seenIds.add(a.id);
  }
  if (typeof a.phase !== 'string' || !PHASE_SET.has(a.phase)) {
    errors.push(`${prefix}.phase must be one of: ${OPTIMIZE_PHASES.join(', ')}`);
  }
  if (typeof a.category !== 'string' || !CATEGORY_SET.has(a.category)) {
    errors.push(`${prefix}.category "${String(a.category)}" is invalid`);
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
  if (a.estimated_speedup !== undefined && (typeof a.estimated_speedup !== 'string' || !a.estimated_speedup.trim())) {
    errors.push(`${prefix}.estimated_speedup must be a non-empty string when present`);
  }
  if (a.measured_ab !== undefined && (typeof a.measured_ab !== 'string' || !a.measured_ab.trim())) {
    errors.push(`${prefix}.measured_ab must be a non-empty string when present`);
  }
  if (a.coverage_guarantee !== undefined && (typeof a.coverage_guarantee !== 'string' || !a.coverage_guarantee.trim())) {
    errors.push(`${prefix}.coverage_guarantee must be a non-empty string when present`);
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
  for (const phase of ['baseline', 'ab_benchmarks', 'anti_flake_runs', 'post_optimize']) {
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
 * Find the latest `.test-optimize/*.json` report.
 * @param {string} dir
 * @param {{ mode?: 'analyze' | 'optimize', area?: string }} [filter]
 * @returns {string | null}
 */
export function findLatestReportJson(dir, filter = {}) {
  if (!fs.existsSync(dir)) return null;
  const suffix = filter.mode ? `-${filter.mode}.json` : '.json';
  const candidates = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(suffix))
    .map((name) => {
      const full = path.join(dir, name);
      return { full, mtime: fs.statSync(full).mtimeMs };
    })
    .sort((a, b) => b.mtime - a.mtime);

  for (const c of candidates) {
    if (!filter.area) return c.full;
    try {
      const parsed = JSON.parse(fs.readFileSync(c.full, 'utf8'));
      if (parsed.scope?.area === filter.area) return c.full;
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * Resolve parent analyze report by ID or path.
 * @param {string} dir
 * @param {string} parentRef
 * @returns {string | null}
 */
export function resolveParentReportPath(dir, parentRef) {
  if (fs.existsSync(parentRef) && fs.statSync(parentRef).isFile()) {
    return path.resolve(parentRef);
  }
  const direct = path.join(dir, `${parentRef}-analyze.json`);
  if (fs.existsSync(direct)) return direct;
  const exact = path.join(dir, parentRef.endsWith('.json') ? parentRef : `${parentRef}.json`);
  if (fs.existsSync(exact)) return exact;
  return null;
}

/**
 * @param {Record<string, any>} report
 * @returns {string}
 */
export function formatSummary(report) {
  const s = report.scan ?? {};
  const p = report.timing_profile ?? null;
  const d = report.delta ?? null;
  const actions = Array.isArray(report.actions) ? report.actions : [];

  const byStatus = {};
  for (const st of ACTION_STATUSES) byStatus[st] = 0;
  for (const a of actions) {
    if (a.status in byStatus) byStatus[a.status] += 1;
  }

  const lines = [
    `report_id: ${report.report_id}`,
    `mode: ${report.mode}`,
    `area: ${report.scope?.area ?? 'all'} (${report.scope?.area_label ?? 'all areas'})`,
    `speed_risk_score: ${s.risk?.score ?? 0}/100 (${s.risk?.band ?? 'low'})${typeof s.risk?.timing_score === 'number' ? ` [static=${s.risk.static_score ?? s.risk.score}, timing=${s.risk.timing_score}]` : ''}`,
    `timing_wall: ${p ? formatDuration(p.total_wall_ms) : 'not captured yet'}`,
    `tests: ${p ? `passed=${p.passed}, failed=${p.failed}, skipped=${p.skipped}` : `${s.test_files_scanned ?? 0} files scanned`}`,
  ];
  if (d && typeof d.speedup_pct === 'number') {
    lines.push(`speedup: ${d.speedup_pct}% (${formatDuration(d.wall_time_delta_ms)})`);
    lines.push(`coverage_parity_ok: ${String(d.coverage_parity_ok)}`);
  }
  lines.push(
    `actions: ${actions.length} (planned=${byStatus.planned}, applied=${byStatus.applied}, skipped=${byStatus.skipped}, deferred=${byStatus.deferred}, reverted=${byStatus.reverted})`,
  );
  return lines.join('\n');
}

/**
 * Render concise human-readable Markdown from a validated report JSON.
 * @param {Record<string, any>} report
 * @returns {string}
 */
export function renderMarkdown(report) {
  const s = report.scan ?? {};
  const p = report.timing_profile ?? null;
  const actions = /** @type {Array<Record<string, any>>} */ (report.actions ?? []);
  const out = [];

  out.push(`# Test Optimize (${report.mode}) — ${report.scope.area_label ?? report.scope.area}`);
  out.push('');
  out.push(`**Report ID:** ${report.report_id}`);
  out.push(`**Mode:** ${report.mode} | **Area:** \`${report.scope.area}\` | **Runners:** ${(s.runners ?? []).join(', ') || 'unknown'}`);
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

  out.push('## Scorecard');
  out.push('');
  if (report.mode === 'optimize' && report.delta) {
    const bp = report.before_timing_profile ?? null;
    const bs = report.before_scan ?? null;
    const d = report.delta;
    out.push('| Metric | Before | After | Delta |');
    out.push('| ------ | ------ | ----- | ----- |');
    out.push(
      `| **Wall-clock time** | ${bp ? formatDuration(bp.total_wall_ms) : '—'} | ${p ? formatDuration(p.total_wall_ms) : '—'} | ${typeof d.speedup_pct === 'number' ? `**${d.speedup_pct >= 0 ? '-' : '+'}${Math.abs(d.speedup_pct)}%** (${d.wall_time_delta_ms <= 0 ? '-' : '+'}${formatDuration(Math.abs(d.wall_time_delta_ms))})` : '—'} |`,
    );
    out.push(
      `| **Summed worker time** | ${bp ? formatDuration(bp.total_worker_ms) : '—'} | ${p ? formatDuration(p.total_worker_ms) : '—'} | ${typeof d.worker_time_delta_ms === 'number' ? `${d.worker_time_delta_ms <= 0 ? '-' : '+'}${formatDuration(Math.abs(d.worker_time_delta_ms))}` : '—'} |`,
    );
    out.push(
      `| **Speed risk score** (0–100, lower is better) | ${bs ? `${bs.risk.score} (${bs.risk.band})` : '—'} | ${s.risk.score} (${s.risk.band}) | ${typeof d.risk_score_delta === 'number' ? `${d.risk_score_delta > 0 ? '+' : ''}${d.risk_score_delta}` : '—'} |`,
    );
    out.push(
      `| **Coverage parity (passed / skipped)** | ${bp ? `${bp.passed} passed / ${bp.skipped} skipped` : '—'} | ${p ? `${p.passed} passed / ${p.skipped} skipped` : '—'} | ${d.coverage_parity_ok === true ? '**PASS (zero loss)**' : d.coverage_parity_ok === false ? '**FAIL (coverage drop!)**' : '—'} |`,
    );
    out.push('');
  } else {
    out.push('| Metric | Value | Notes |');
    out.push('| ------ | ----- | ----- |');
    const timingNote =
      typeof s.risk?.timing_score === 'number'
        ? `static=${s.risk.static_score ?? s.risk.score}, timing=${s.risk.timing_score} (wall=${s.risk.timing_factors?.wall_clock ?? 0}, outliers=${s.risk.timing_factors?.outliers ?? 0}, pareto=${s.risk.timing_factors?.pareto_skew ?? 0}, parallel=${s.risk.timing_factors?.low_parallelism ?? 0})`
        : `config=${s.risk.factors?.runner_and_worker_config ?? 0}, setup=${s.risk.factors?.setup_and_db_lifecycle ?? 0}, modules=${s.risk.factors?.module_graph_and_env_split ?? 0}, waits=${s.risk.factors?.waits_subprocesses_and_cpu_sinks ?? 0}`;
    out.push(
      `| **Speed risk score** (0–100, lower is better) | **${s.risk.score}** (${s.risk.band}) | ${timingNote} |`,
    );
    out.push(
      `| **Measured wall time** | ${p ? `**${formatDuration(p.total_wall_ms)}**` : '_not timed yet_'} | ${p ? `worker=${formatDuration(p.total_worker_ms)} (${p.parallelism_ratio}x parallelism), p50=${formatDuration(p.p50_file_ms)}, p95=${formatDuration(p.p95_file_ms)}, max=${formatDuration(p.max_file_ms)}` : 'Run timing command on stratified sample and attach via `test-optimize profile`'} |`,
    );
    out.push(
      `| **Test counts** | ${p ? `${p.passed} passed, ${p.failed} failed, ${p.skipped} skipped` : `${s.test_files_scanned ?? 0} test files`} | ${p ? `Pareto skew: slowest 10% of files take **${p.pareto_top10_pct_share}%** of worker time` : `${(s.test_sloc ?? 0).toLocaleString('en-US')} SLOC across test files`} |`,
    );
    out.push('');
  }

  const topFindings = report.summary?.top_findings ?? [];
  if (topFindings.length > 0) {
    out.push('### Key findings');
    out.push('');
    for (const f of topFindings) out.push(`- ${f}`);
    out.push('');
  }

  if (p && Array.isArray(p.slowest_files) && p.slowest_files.length > 0) {
    out.push('## Slowest Files');
    out.push('');
    out.push('| Duration | File | Tests |');
    out.push('| -------- | ---- | ----- |');
    for (const f of p.slowest_files.slice(0, 10)) {
      out.push(`| **${formatDuration(f.duration_ms)}** | \`${f.file}\` | ${f.tests} |`);
    }
    out.push('');
  }

  if (Array.isArray(s.config_findings) && s.config_findings.length > 0) {
    out.push('## Runner Config Findings');
    out.push('');
    for (const cf of s.config_findings) {
      out.push(`- **[${cf.severity}] \`${cf.file}\` — ${cf.title}**: ${cf.detail} → *${cf.recommendation}*`);
    }
    out.push('');
  }

  // Phased action plan
  out.push(report.mode === 'optimize' ? '## Optimization Actions & Measured A/B Outcomes' : '## Phased Optimization Plan');
  out.push('');
  if (actions.length === 0) {
    out.push('_No optimization actions recorded._');
    out.push('');
  } else {
    const phaseHeading = {
      phase0_config: 'Phase 0 — Runner, Worker & Memory Config (Lowest Risk, Fast Wins)',
      phase1_harness_setup: 'Phase 1 — Harness, DB/Setup Lifecycle, Stubs & Pure-Test Split',
      phase2_structural: 'Phase 2 — Structural & Layering Changes (Confirmation Required)',
    };
    for (const phase of OPTIMIZE_PHASES) {
      const grouped = actions.filter((a) => a.phase === phase);
      if (grouped.length === 0) continue;
      out.push(`### ${phaseHeading[phase]}`);
      out.push('');
      for (const a of grouped) {
        const est = a.estimated_speedup ? ` (est. ${a.estimated_speedup})` : '';
        out.push(`- **${a.id}** [${a.priority} | \`${a.risk_tier}\` | \`${a.category}\` | status: \`${a.status}\`] **${a.title}**${est}`);
        out.push(`  - Locations: ${a.locations.map((l) => `\`${l}\``).join(', ')}`);
        out.push(`  - Evidence: ${a.evidence}`);
        out.push(`  - Change: ${a.proposed_change}`);
        if (a.coverage_guarantee) out.push(`  - Coverage preserved: ${a.coverage_guarantee}`);
        if (a.measured_ab) out.push(`  - Measured A/B: ${a.measured_ab}`);
        if (a.outcome_note) out.push(`  - Outcome: ${a.outcome_note}`);
      }
      out.push('');
    }
  }

  if (Array.isArray(s.stratified_sample) && s.stratified_sample.length > 0 && report.mode === 'analyze') {
    out.push('## Stratified Benchmark Sample');
    out.push('');
    out.push(`Use these ${s.stratified_sample.length} representative file(s) for fast 30–60s A/B benchmarks before running full Tier-3 verification:`);
    out.push('');
    for (const file of s.stratified_sample) out.push(`- \`${file}\``);
    out.push('');
  }

  if (report.mode === 'optimize' && report.verification) {
    out.push('## Verification & Anti-Flake Record');
    out.push('');
    out.push('| Phase | Command | Status | Summary |');
    out.push('| ----- | ------- | ------ | ------- |');
    for (const phase of ['baseline', 'ab_benchmarks', 'anti_flake_runs', 'post_optimize']) {
      for (const entry of report.verification[phase] ?? []) {
        out.push(`| ${phase} | \`${entry.command}\` | **${entry.status}** | ${entry.summary ?? ''} |`);
      }
    }
    out.push('');
  }

  return out.join('\n').trimEnd();
}
