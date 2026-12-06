#!/usr/bin/env node
/**
 * Deterministic metrics scan CLI for `debloat`.
 *
 * Computes LOC (without dependencies and with dependencies), complexity score,
 * bloat score, duplication, unreferenced file/dep candidates, and test hygiene
 * signals for one mutually exclusive target (`tests` OR `code`) and area.
 *
 * Usage:
 *   debloat scan --target <tests|code> [--area <id|all>] [--cwd <dir>] [--json]
 */

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertTarget, listRepoFiles } from './classify.mjs';
import { discoverAreas, resolveAreaSelection } from './areas.mjs';
import { scanTargetMetrics } from './metrics.mjs';

/**
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const opts = { target: null, area: 'all', cwd: process.cwd(), json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--target') opts.target = argv[++i];
    else if (arg === '--area') opts.area = argv[++i];
    else if (arg === '--cwd') opts.cwd = path.resolve(argv[++i]);
    else if (arg === '--json') opts.json = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

/**
 * @param {ReturnType<typeof parseArgs>} opts
 */
export function runScan(opts) {
  const target = assertTarget(opts.target);
  const allRepoFiles = listRepoFiles(opts.cwd);
  const discovered = discoverAreas(opts.cwd, target, { repoFiles: allRepoFiles });
  const selection = resolveAreaSelection(discovered, opts.area);
  const metrics = scanTargetMetrics(opts.cwd, target, selection, { allRepoFiles });

  if (opts.json) {
    return { exitCode: 0, metrics, message: JSON.stringify(metrics, null, 2) };
  }

  const wo = metrics.loc.without_dependencies;
  const wd = metrics.loc.with_dependencies;
  const withDepsLabel =
    typeof wd.sloc === 'number'
      ? `${wd.sloc.toLocaleString('en-US')} SLOC (${wo.sloc.toLocaleString('en-US')} own + ${(wd.dependencies_sloc ?? 0).toLocaleString('en-US')} deps across ${wd.total_dependency_packages} pkg(s))`
      : `unavailable (${wd.notes[0] ?? 'dependencies not materialized locally'})`;

  const lines = [
    `Debloat scan — target=${metrics.target}, area=${metrics.area} (${metrics.area_label})`,
    `  Complexity score:       ${metrics.complexity.score}/100 (${metrics.complexity.band}) — lower is simpler`,
    `  Bloat score:            ${metrics.bloat.score}/100 (${metrics.bloat.band}) — lower is leaner`,
    `  LOC without deps:       ${wo.sloc.toLocaleString('en-US')} SLOC (${wo.total_lines.toLocaleString('en-US')} total lines across ${wo.files} file(s))`,
    `  LOC with deps:          ${withDepsLabel}`,
    `  Duplication:            ${metrics.bloat.duplication.duplicated_lines} lines (${metrics.bloat.duplication.percentage}%)`,
    `  Simplification hints:   ${(metrics.simplification_candidates ?? []).length} hotspot/clone/boilerplate candidate(s)`,
    `  Unreferenced hints:     ${metrics.bloat.unreferenced_candidates.length} file(s)`,
    `  Unused direct dep hint: ${metrics.bloat.unused_direct_dependencies.length} package(s)`,
  ];

  if (target === 'tests') {
    lines.push(
      `  Test hygiene:           skipped=${metrics.bloat.skipped_tests}, sleeps=${metrics.bloat.sleep_calls}, assertion-free=${metrics.bloat.assertion_free_test_files.length}`,
    );
    if (metrics.bloat.test_to_code_ratio !== null) {
      lines.push(`  Test-to-code SLOC:      ${metrics.bloat.test_to_code_ratio}x`);
    }
  }

  return { exitCode: 0, metrics, message: lines.join('\n') };
}

function printHelp() {
  console.log(`Usage: debloat scan --target <tests|code> [options]

Compute deterministic LOC (with & without deps), complexity score, and bloat score.

Options:
  --target <tests|code>   Required. Mutually exclusive target.
  --area <id|all>         Area ID from \`debloat areas\` (default: all)
  --cwd <path>            Repository root (default: cwd)
  --json                  Machine-readable JSON output
  -h, --help              Show this help
`);
}

function main() {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      printHelp();
      process.exit(0);
    }
    const result = runScan(opts);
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
