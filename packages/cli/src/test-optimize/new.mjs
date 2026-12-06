#!/usr/bin/env node
/**
 * Scaffold a schema-valid `.test-optimize/<stamp>-<area>-<mode>.json` report
 * pre-populated with static scan metrics and optional parsed timing profile.
 *
 * Usage:
 *   test-optimize new --mode <analyze|optimize> [--area <id|all>] [--timing <path>] [--parent <id|path>]
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { listRepoFiles } from '../debloat/classify.mjs';
import { discoverTestAreas, resolveTestAreaSelection } from './areas.mjs';
import { scanTestSpeed } from './scan.mjs';
import { formatDuration, parseTimingReport } from './profile.mjs';
import {
  MODES,
  TEST_OPTIMIZE_DIR,
  buildOptimizeSkeleton,
  resolveParentReportPath,
} from './lib.mjs';

/**
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const opts = {
    mode: 'analyze',
    area: 'all',
    timing: null,
    timingFormat: 'auto',
    parent: null,
    outDir: TEST_OPTIMIZE_DIR,
    cwd: process.cwd(),
    git: true,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--mode') opts.mode = argv[++i];
    else if (arg === '--area') opts.area = argv[++i];
    else if (arg === '--timing' || arg === '--profile') opts.timing = argv[++i];
    else if (arg === '--format') opts.timingFormat = argv[++i];
    else if (arg === '--parent') opts.parent = argv[++i];
    else if (arg === '--out-dir') opts.outDir = argv[++i];
    else if (arg === '--cwd') opts.cwd = path.resolve(argv[++i]);
    else if (arg === '--no-git') opts.git = false;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

/** @param {string} cwd */
function captureHeadSha(cwd) {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return undefined;
  }
}

/**
 * @param {ReturnType<typeof parseArgs>} opts
 * @param {{ now?: Date }} [ctx]
 */
export function runNew(opts, ctx = {}) {
  const now = ctx.now ?? new Date();
  if (!MODES.includes(opts.mode)) {
    return { exitCode: 1, message: `Invalid --mode "${opts.mode}". Expected: ${MODES.join('|')}` };
  }

  const outDir = path.resolve(opts.cwd, opts.outDir ?? TEST_OPTIMIZE_DIR);
  /** @type {Record<string, any> | null} */
  let parentData = null;
  let parentReportId = opts.parent ?? undefined;

  if (opts.mode === 'optimize') {
    if (!opts.parent) {
      return {
        exitCode: 1,
        message: 'optimize mode requires --parent <analyze-report-id|path> so before/after deltas stay grounded.',
      };
    }
    const parentPath = resolveParentReportPath(outDir, opts.parent);
    if (!parentPath) {
      return { exitCode: 1, message: `Parent analyze report not found: ${opts.parent}` };
    }
    try {
      parentData = JSON.parse(fs.readFileSync(parentPath, 'utf8'));
    } catch (err) {
      return { exitCode: 1, message: `Invalid parent report JSON: ${/** @type {Error} */ (err).message}` };
    }
    parentReportId = parentData.report_id ?? opts.parent;
  }

  let timingProfile = null;
  if (opts.timing) {
    const timingPath = path.isAbsolute(opts.timing)
      ? opts.timing
      : path.resolve(opts.cwd, opts.timing);
    if (!fs.existsSync(timingPath)) {
      return { exitCode: 1, message: `Timing report not found: ${timingPath}` };
    }
    try {
      timingProfile = parseTimingReport(fs.readFileSync(timingPath, 'utf8'), {
        format: opts.timingFormat,
        repoRoot: opts.cwd,
      });
    } catch (err) {
      return { exitCode: 1, message: `Failed to parse timing report: ${/** @type {Error} */ (err).message}` };
    }
  }

  const allRepoFiles = listRepoFiles(opts.cwd);
  const discovered = discoverTestAreas(opts.cwd, { repoFiles: allRepoFiles });
  let selection;
  try {
    selection = resolveTestAreaSelection(discovered, opts.area);
  } catch (err) {
    return { exitCode: 1, message: /** @type {Error} */ (err).message };
  }

  const scan = scanTestSpeed(opts.cwd, selection);
  const headSha = opts.git ? captureHeadSha(opts.cwd) : undefined;

  const built = buildOptimizeSkeleton({
    mode: /** @type {'analyze' | 'optimize'} */ (opts.mode),
    area: selection.areaId,
    areaLabel: selection.label,
    headSha,
    parentReport: parentReportId,
    scan,
    timingProfile,
    beforeScan: parentData?.scan ?? null,
    beforeProfile: parentData?.timing_profile ?? null,
    parentActions: parentData?.actions,
    now,
  });

  fs.mkdirSync(outDir, { recursive: true });
  const jsonPath = path.join(outDir, `${built.fileBase}.json`);
  if (fs.existsSync(jsonPath)) {
    return { exitCode: 1, message: `Refusing to overwrite existing report: ${jsonPath}` };
  }

  fs.writeFileSync(jsonPath, `${JSON.stringify(built.report, null, 2)}\n`, 'utf8');

  const effectiveRisk = /** @type {Record<string, any>} */ (built.report.scan).risk;
  const riskBreakdown =
    typeof effectiveRisk.timing_score === 'number'
      ? ` [static=${effectiveRisk.static_score}, timing=${effectiveRisk.timing_score}]`
      : '';
  const lines = [
    `Scaffolded test-optimize ${opts.mode} report: ${jsonPath}`,
    `  report_id:        ${built.reportId}`,
    `  area:             ${selection.areaId} (${selection.label})`,
    `  runners:          ${scan.runners.join(', ') || 'unknown'}`,
    `  speed_risk_score: ${effectiveRisk.score}/100 (${effectiveRisk.band})${riskBreakdown}`,
    `  timing_wall:      ${timingProfile ? `${formatDuration(timingProfile.total_wall_ms)} (${timingProfile.passed} passed, ${timingProfile.skipped} skipped)` : 'not attached yet (pass --timing <report>)'}`,
    `  sample_files:     ${scan.stratified_sample.length} file(s)`,
    '',
    'Next: fill summary & phased actions in the JSON, then:',
    `  test-optimize render --file ${path.relative(opts.cwd, jsonPath)}`,
    `  test-optimize export --file ${path.relative(opts.cwd, jsonPath)}`,
  ];

  return { exitCode: 0, message: lines.join('\n'), jsonPath, reportId: built.reportId };
}

function printHelp() {
  console.log(`Usage: test-optimize new --mode <analyze|optimize> [options]

Scaffold a schema-valid JSON report under .test-optimize/ with static scan
results and optional parsed runner timing metrics.

Options:
  --mode <analyze|optimize>   Report mode (default: analyze)
  --area <id|all>             Test area ID from \`test-optimize areas\` (default: all)
  --timing <path>             Runner timing file (Jest/Vitest/Playwright JSON, JUnit XML, go-json, cargo-json, cargo-text)
  --format <fmt>              Timing format: auto|jest|vitest|playwright|junit|go-json|cargo-json|cargo-text (default: auto)
  --parent <id|path>          Parent analyze report ID/path (required for --mode optimize)
  --out-dir <dir>             Output directory (default: .test-optimize)
  --cwd <path>                Repository root (default: cwd)
  --no-git                    Skip git HEAD SHA capture
  -h, --help                  Show this help
`);
}

function main() {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      printHelp();
      process.exit(0);
    }
    const result = runNew(opts);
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
