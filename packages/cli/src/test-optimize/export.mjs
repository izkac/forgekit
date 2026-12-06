#!/usr/bin/env node
/**
 * Validate, summarize, and optionally enforce CI gates on a `.test-optimize/*.json` report.
 *
 * Usage:
 *   test-optimize export [--file <json>] [--render-md] [--fail-on-risk N] [--fail-on-slow-file-ms N] [--fail-on-coverage-drop]
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  TEST_OPTIMIZE_DIR,
  findLatestReportJson,
  formatSummary,
  renderMarkdown,
  validateReport,
} from './lib.mjs';

/**
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const opts = {
    file: null,
    renderMd: false,
    failOnRisk: null,
    failOnSlowFileMs: null,
    failOnCoverageDrop: false,
    outDir: TEST_OPTIMIZE_DIR,
    cwd: process.cwd(),
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--file') opts.file = argv[++i];
    else if (arg === '--render-md') opts.renderMd = true;
    else if (arg === '--fail-on-risk') opts.failOnRisk = Number(argv[++i]);
    else if (arg === '--fail-on-slow-file-ms') opts.failOnSlowFileMs = Number(argv[++i]);
    else if (arg === '--fail-on-coverage-drop') opts.failOnCoverageDrop = true;
    else if (arg === '--out-dir') opts.outDir = argv[++i];
    else if (arg === '--cwd') opts.cwd = path.resolve(argv[++i]);
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

/**
 * @param {ReturnType<typeof parseArgs>} opts
 */
export function runExport(opts) {
  const outDir = path.resolve(opts.cwd, opts.outDir ?? TEST_OPTIMIZE_DIR);
  const jsonPath = opts.file
    ? path.isAbsolute(opts.file)
      ? opts.file
      : path.resolve(opts.cwd, opts.file)
    : findLatestReportJson(outDir);

  if (!jsonPath) {
    return { exitCode: 1, message: `No test-optimize JSON report found in ${outDir}` };
  }
  if (!fs.existsSync(jsonPath)) {
    return { exitCode: 1, message: `File not found: ${jsonPath}` };
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  } catch (err) {
    return { exitCode: 1, message: `Invalid JSON: ${/** @type {Error} */ (err).message}` };
  }

  const validation = validateReport(parsed);
  if (!validation.ok) {
    return {
      exitCode: 1,
      message: `Validation failed for ${jsonPath}:\n${validation.errors.map((e) => `  - ${e}`).join('\n')}`,
    };
  }

  const report = validation.report;
  const lines = [`OK ${jsonPath}`, formatSummary(report)];

  if (opts.renderMd) {
    const mdPath = jsonPath.replace(/\.json$/, '.md');
    fs.writeFileSync(mdPath, `${renderMarkdown(report)}\n`, 'utf8');
    lines.push(`rendered: ${mdPath}`);
  }

  if (opts.failOnCoverageDrop && report.delta?.coverage_parity_ok === false) {
    lines.push('FAIL: coverage parity failed (passed tests dropped, skipped increased, or failures introduced)');
    return { exitCode: 1, message: lines.join('\n') };
  }

  if (typeof opts.failOnRisk === 'number' && !Number.isNaN(opts.failOnRisk)) {
    const score = report.scan.risk.score;
    if (score > opts.failOnRisk) {
      lines.push(`FAIL: speed_risk_score ${score} exceeds threshold ${opts.failOnRisk}`);
      return { exitCode: 1, message: lines.join('\n') };
    }
  }

  if (typeof opts.failOnSlowFileMs === 'number' && !Number.isNaN(opts.failOnSlowFileMs)) {
    const maxMs = report.timing_profile?.max_file_ms;
    if (typeof maxMs === 'number' && maxMs > opts.failOnSlowFileMs) {
      lines.push(`FAIL: slowest file ${maxMs}ms exceeds threshold ${opts.failOnSlowFileMs}ms`);
      return { exitCode: 1, message: lines.join('\n') };
    }
  }

  return { exitCode: 0, message: lines.join('\n') };
}

function printHelp() {
  console.log(`Usage: test-optimize export [options]

Validate and summarize a test-optimize JSON report, with optional CI gates.

Options:
  --file <path>                 JSON report (default: latest in .test-optimize/)
  --render-md                   (Re)generate paired Markdown from JSON first
  --fail-on-risk <0..100>       Exit 1 if speed_risk_score exceeds threshold
  --fail-on-slow-file-ms <ms>   Exit 1 if slowest profiled file exceeds threshold
  --fail-on-coverage-drop       Exit 1 if optimize report violated zero-coverage-loss parity
  --out-dir <dir>               Reports directory (default: .test-optimize)
  --cwd <path>                  Working directory (default: cwd)
  -h, --help                    Show this help
`);
}

function main() {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      printHelp();
      process.exit(0);
    }
    const result = runExport(opts);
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
