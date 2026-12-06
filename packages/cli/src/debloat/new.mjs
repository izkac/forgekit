#!/usr/bin/env node
/**
 * Scaffold a schema-valid `.debloat/<stamp>-<target>-<area>-<mode>.json` report
 * pre-populated with deterministic metrics from `debloat scan`.
 *
 * Usage:
 *   debloat new --mode <analyze|clean> --target <tests|code> [--area <id|all>] [--parent <id|path>]
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { assertTarget, listRepoFiles } from './classify.mjs';
import { discoverAreas, resolveAreaSelection } from './areas.mjs';
import { scanTargetMetrics } from './metrics.mjs';
import {
  DEBLOAT_DIR,
  MODES,
  buildDebloatSkeleton,
  resolveParentReportPath,
} from './lib.mjs';

/**
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const opts = {
    mode: 'analyze',
    target: null,
    area: 'all',
    parent: null,
    debloatDir: DEBLOAT_DIR,
    cwd: process.cwd(),
    git: true,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--mode') opts.mode = argv[++i];
    else if (arg === '--target') opts.target = argv[++i];
    else if (arg === '--area') opts.area = argv[++i];
    else if (arg === '--parent') opts.parent = argv[++i];
    else if (arg === '--debloat-dir') opts.debloatDir = argv[++i];
    else if (arg === '--cwd') opts.cwd = path.resolve(argv[++i]);
    else if (arg === '--no-git') opts.git = false;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

/**
 * @param {string} cwd
 * @returns {string | undefined}
 */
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

  let target;
  try {
    target = assertTarget(opts.target);
  } catch (err) {
    return { exitCode: 1, message: /** @type {Error} */ (err).message };
  }

  const debloatDir = path.resolve(opts.cwd, opts.debloatDir ?? DEBLOAT_DIR);

  /** @type {Record<string, any> | null} */
  let parentData = null;
  let parentReportId = opts.parent ?? undefined;
  if (opts.mode === 'clean') {
    if (!opts.parent) {
      return {
        exitCode: 1,
        message: 'clean mode requires --parent <analyze-report-id|path> so actions and before/after deltas stay grounded.',
      };
    }
    const parentPath = resolveParentReportPath(debloatDir, opts.parent);
    if (!parentPath) {
      return { exitCode: 1, message: `Parent analyze report not found: ${opts.parent}` };
    }
    try {
      parentData = JSON.parse(fs.readFileSync(parentPath, 'utf8'));
    } catch (err) {
      return { exitCode: 1, message: `Invalid parent report JSON: ${/** @type {Error} */ (err).message}` };
    }
    if (parentData.target !== target) {
      return {
        exitCode: 1,
        message: `Target mismatch: parent report is for target="${parentData.target}", not "${target}".`,
      };
    }
    parentReportId = parentData.report_id ?? opts.parent;
  }

  const allRepoFiles = listRepoFiles(opts.cwd);
  const discovered = discoverAreas(opts.cwd, target, { repoFiles: allRepoFiles });
  let selection;
  try {
    selection = resolveAreaSelection(discovered, opts.area);
  } catch (err) {
    return { exitCode: 1, message: /** @type {Error} */ (err).message };
  }

  const metrics = scanTargetMetrics(opts.cwd, target, selection, { allRepoFiles });
  const headSha = opts.git ? captureHeadSha(opts.cwd) : undefined;

  const built = buildDebloatSkeleton({
    mode: /** @type {'analyze' | 'clean'} */ (opts.mode),
    target,
    area: selection.areaId,
    areaLabel: selection.label,
    headSha,
    parentReport: parentReportId,
    metrics,
    beforeMetrics: parentData?.metrics,
    parentActions: parentData?.actions,
    now,
  });

  fs.mkdirSync(debloatDir, { recursive: true });
  const jsonPath = path.join(debloatDir, `${built.fileBase}.json`);
  if (fs.existsSync(jsonPath)) {
    return { exitCode: 1, message: `Refusing to overwrite existing report: ${jsonPath}` };
  }

  fs.writeFileSync(jsonPath, `${JSON.stringify(built.report, null, 2)}\n`, 'utf8');

  const lines = [
    `Scaffolded debloat ${opts.mode} report: ${jsonPath}`,
    `  report_id:        ${built.reportId}`,
    `  target:           ${target}`,
    `  area:             ${selection.areaId} (${selection.label})`,
    `  complexity_score: ${metrics.complexity.score}/100 (${metrics.complexity.band})`,
    `  bloat_score:      ${metrics.bloat.score}/100 (${metrics.bloat.band})`,
    `  loc_without_deps: ${metrics.loc.without_dependencies.sloc} SLOC (${metrics.loc.without_dependencies.files} files)`,
    `  loc_with_deps:    ${typeof metrics.loc.with_dependencies.sloc === 'number' ? `${metrics.loc.with_dependencies.sloc} SLOC` : `unavailable (${metrics.loc.with_dependencies.status})`}`,
    '',
    'Next: fill summary & prioritized actions in the JSON, then:',
    `  debloat render --file ${path.relative(opts.cwd, jsonPath)}`,
    `  debloat export --file ${path.relative(opts.cwd, jsonPath)}`,
  ];

  return { exitCode: 0, message: lines.join('\n'), jsonPath, reportId: built.reportId };
}

function printHelp() {
  console.log(`Usage: debloat new --mode <analyze|clean> --target <tests|code> [options]

Scaffold a schema-valid JSON report under .debloat/ pre-populated with scan metrics.

Options:
  --mode <analyze|clean>    Report mode (default: analyze)
  --target <tests|code>     Required. Mutually exclusive target.
  --area <id|all>           Area ID from \`debloat areas\` (default: all)
  --parent <id|path>        Parent analyze report ID/path (required for --mode clean)
  --debloat-dir <dir>       Output directory (default: .debloat)
  --cwd <path>              Repository root (default: cwd)
  --no-git                  Skip git HEAD SHA capture
  -h, --help                Show this help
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
