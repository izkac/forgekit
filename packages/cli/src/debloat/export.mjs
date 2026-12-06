#!/usr/bin/env node
/**
 * Validate, summarize, and optionally gate CI on a `.debloat/*.json` report.
 *
 * Usage:
 *   debloat export [--file <json>] [--render-md] [--fail-on-bloat N] [--fail-on-complexity N]
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  DEBLOAT_DIR,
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
    failOnBloat: null,
    failOnComplexity: null,
    debloatDir: DEBLOAT_DIR,
    cwd: process.cwd(),
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--file') opts.file = argv[++i];
    else if (arg === '--render-md') opts.renderMd = true;
    else if (arg === '--fail-on-bloat') opts.failOnBloat = Number(argv[++i]);
    else if (arg === '--fail-on-complexity') opts.failOnComplexity = Number(argv[++i]);
    else if (arg === '--debloat-dir') opts.debloatDir = argv[++i];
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
  const debloatDir = path.resolve(opts.cwd, opts.debloatDir ?? DEBLOAT_DIR);
  const jsonPath = opts.file
    ? path.isAbsolute(opts.file)
      ? opts.file
      : path.resolve(opts.cwd, opts.file)
    : findLatestReportJson(debloatDir);

  if (!jsonPath) {
    return { exitCode: 1, message: `No debloat JSON report found in ${debloatDir}` };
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

  if (typeof opts.failOnBloat === 'number' && !Number.isNaN(opts.failOnBloat)) {
    const bloatScore = report.metrics.bloat.score;
    if (bloatScore > opts.failOnBloat) {
      lines.push(`FAIL: bloat_score ${bloatScore} exceeds threshold ${opts.failOnBloat}`);
      return { exitCode: 1, message: lines.join('\n') };
    }
  }

  if (typeof opts.failOnComplexity === 'number' && !Number.isNaN(opts.failOnComplexity)) {
    const cxScore = report.metrics.complexity.score;
    if (cxScore > opts.failOnComplexity) {
      lines.push(`FAIL: complexity_score ${cxScore} exceeds threshold ${opts.failOnComplexity}`);
      return { exitCode: 1, message: lines.join('\n') };
    }
  }

  return { exitCode: 0, message: lines.join('\n') };
}

function printHelp() {
  console.log(`Usage: debloat export [options]

Validate and summarize a debloat JSON report, with optional CI score gates.

Options:
  --file <path>              JSON report (default: latest in .debloat/)
  --render-md                (Re)generate the paired Markdown from JSON first
  --fail-on-bloat <0..100>   Exit 1 if bloat_score exceeds threshold
  --fail-on-complexity <N>   Exit 1 if complexity_score exceeds threshold
  --debloat-dir <dir>        Reports directory (default: .debloat)
  --cwd <path>               Working directory (default: cwd)
  -h, --help                 Show this help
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
