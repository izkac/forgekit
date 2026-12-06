#!/usr/bin/env node
/**
 * Generate the paired Markdown report from a validated `.test-optimize/*.json` file.
 *
 * Usage:
 *   test-optimize render [--file <json>] [--out <md>] [--out-dir <dir>]
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  TEST_OPTIMIZE_DIR,
  findLatestReportJson,
  renderMarkdown,
  validateReport,
} from './lib.mjs';

/**
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const opts = { file: null, out: null, outDir: TEST_OPTIMIZE_DIR, cwd: process.cwd(), help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--file') opts.file = argv[++i];
    else if (arg === '--out') opts.out = argv[++i];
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
export function runRender(opts) {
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

  const mdPath = opts.out
    ? path.isAbsolute(opts.out)
      ? opts.out
      : path.resolve(opts.cwd, opts.out)
    : jsonPath.replace(/\.json$/, '.md');

  fs.mkdirSync(path.dirname(mdPath), { recursive: true });
  fs.writeFileSync(mdPath, `${renderMarkdown(validation.report)}\n`, 'utf8');

  return { exitCode: 0, mdPath, message: `Rendered ${mdPath}` };
}

function printHelp() {
  console.log(`Usage: test-optimize render [options]

Validate a test-optimize JSON report and generate its paired Markdown file.

Options:
  --file <path>      JSON report (default: latest in .test-optimize/)
  --out <path>       Markdown output path (default: sibling .md)
  --out-dir <dir>    Reports directory (default: .test-optimize)
  --cwd <path>       Working directory (default: cwd)
  -h, --help         Show this help
`);
}

function main() {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      printHelp();
      process.exit(0);
    }
    const result = runRender(opts);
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
