#!/usr/bin/env node
/**
 * Deterministic test timing profiler for `test-optimize`.
 *
 * Parses runner JSON / JUnit XML outputs (Jest, Vitest, Playwright, JUnit XML
 * from pytest/node:test/gotestsum) with zero external dependencies and computes:
 *   - total wall time & total worker/summed file time
 *   - pass / fail / skipped counts (for strict zero-coverage-loss verification)
 *   - p50 / p95 / max file duration & Pareto concentration (top 10% share)
 *   - top-15 slowest files and top-15 slowest individual tests
 *
 * Usage:
 *   test-optimize profile --report <path> [--format auto|jest|vitest|playwright|junit] [--cwd <dir>] [--json]
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { percentile } from '../debloat/metrics.mjs';
import { toPosix } from '../debloat/classify.mjs';

export const PROFILE_FORMATS = Object.freeze([
  'auto',
  'jest',
  'vitest',
  'playwright',
  'junit',
  'go-json',
  'cargo-json',
  'cargo-text',
]);

/**
 * Normalize a reported test file path relative to `repoRoot` when possible.
 * @param {string} filePath
 * @param {string} repoRoot
 * @returns {string}
 */
function normalizeFilePath(filePath, repoRoot) {
  if (!filePath) return '(unknown)';
  const norm = toPosix(filePath);
  const lowerNorm = process.platform === 'win32' ? norm.toLowerCase() : norm;
  const candidates = [
    toPosix(repoRoot).replace(/\/+$/, ''),
    toPosix(path.resolve(repoRoot)).replace(/\/+$/, ''),
  ];
  for (const rootPosix of candidates) {
    if (!rootPosix) continue;
    const lowerRoot = process.platform === 'win32' ? rootPosix.toLowerCase() : rootPosix;
    if (lowerNorm.startsWith(`${lowerRoot}/`)) {
      return norm.slice(rootPosix.length + 1);
    }
  }
  return norm;
}

/**
 * Parse Jest / Vitest `--json` output.
 * @param {Record<string, any>} data
 * @param {string} repoRoot
 * @param {'jest' | 'vitest'} format
 */
function parseJestOrVitestJson(data, repoRoot, format) {
  const results = Array.isArray(data.testResults) ? data.testResults : [];
  /** @type {Array<{ file: string, duration_ms: number, tests: number, failed: number, skipped: number }>} */
  const files = [];
  /** @type {Array<{ file: string, name: string, duration_ms: number, status: string }>} */
  const tests = [];

  let minStart = Infinity;
  let maxEnd = 0;
  let passed = 0;
  let failed = 0;
  let skipped = 0;

  for (const r of results) {
    const file = normalizeFilePath(r.name ?? r.filepath ?? '', repoRoot);
    const start = typeof r.startTime === 'number' ? r.startTime : null;
    const end = typeof r.endTime === 'number' ? r.endTime : null;
    if (start !== null && start > 0 && start < minStart) minStart = start;
    if (end !== null && end > maxEnd) maxEnd = end;

    const assertions = Array.isArray(r.assertionResults) ? r.assertionResults : [];
    let fileDur =
      start !== null && end !== null && end >= start
        ? end - start
        : typeof r.duration === 'number'
          ? r.duration
          : 0;
    let fileFailed = 0;
    let fileSkipped = 0;
    let assertionDurSum = 0;

    for (const a of assertions) {
      const dur = typeof a.duration === 'number' && a.duration >= 0 ? a.duration : 0;
      assertionDurSum += dur;
      const status = String(a.status ?? 'passed').toLowerCase();
      if (status === 'passed') passed += 1;
      else if (status === 'failed') {
        failed += 1;
        fileFailed += 1;
      } else {
        skipped += 1;
        fileSkipped += 1;
      }
      tests.push({
        file,
        name: a.fullName || a.title || '(unnamed)',
        duration_ms: Math.round(dur),
        status,
      });
    }

    if (fileDur === 0 && assertionDurSum > 0) fileDur = assertionDurSum;
    files.push({
      file,
      duration_ms: Math.round(fileDur),
      tests: assertions.length,
      failed: fileFailed,
      skipped: fileSkipped,
    });
  }

  // Fallback to top-level counts if assertionResults wasn't populated
  if (passed + failed + skipped === 0) {
    passed = Number(data.numPassedTests ?? 0);
    failed = Number(data.numFailedTests ?? 0);
    skipped = Number(data.numPendingTests ?? 0) + Number(data.numTodoTests ?? 0);
  }

  const summedMs = files.reduce((s, f) => s + f.duration_ms, 0);
  const startTime = typeof data.startTime === 'number' ? data.startTime : minStart;
  const wallMs =
    Number.isFinite(startTime) && maxEnd >= startTime && maxEnd > 0
      ? Math.round(maxEnd - startTime)
      : summedMs;

  return summarizeProfile(format, wallMs, files, tests, { passed, failed, skipped });
}

/**
 * Parse Playwright `--reporter=json` output.
 * @param {Record<string, any>} data
 * @param {string} repoRoot
 */
function parsePlaywrightJson(data, repoRoot) {
  /** @type {Map<string, { file: string, duration_ms: number, tests: number, failed: number, skipped: number }>} */
  const byFile = new Map();
  /** @type {Array<{ file: string, name: string, duration_ms: number, status: string }>} */
  const tests = [];
  let passed = 0;
  let failed = 0;
  let skipped = 0;

  /** @param {any} suite @param {string} prefix */
  const walkSuite = (suite, prefix = '') => {
    const title = suite.title ? (prefix ? `${prefix} > ${suite.title}` : suite.title) : prefix;
    for (const spec of suite.specs ?? []) {
      const file = normalizeFilePath(spec.file || suite.file || '', repoRoot);
      let entry = byFile.get(file);
      if (!entry) {
        entry = { file, duration_ms: 0, tests: 0, failed: 0, skipped: 0 };
        byFile.set(file, entry);
      }
      for (const t of spec.tests ?? []) {
        const last = Array.isArray(t.results) && t.results.length > 0 ? t.results[t.results.length - 1] : {};
        const dur = typeof last.duration === 'number' ? last.duration : 0;
        const status = String(last.status ?? t.status ?? 'passed').toLowerCase();
        entry.tests += 1;
        entry.duration_ms += Math.round(dur);
        if (status === 'passed' || status === 'expected') passed += 1;
        else if (status === 'skipped') {
          skipped += 1;
          entry.skipped += 1;
        } else {
          failed += 1;
          entry.failed += 1;
        }
        tests.push({
          file,
          name: title ? `${title} > ${spec.title}` : spec.title || '(unnamed)',
          duration_ms: Math.round(dur),
          status,
        });
      }
    }
    for (const child of suite.suites ?? []) {
      walkSuite(child, title);
    }
  };

  for (const s of data.suites ?? []) walkSuite(s);

  const files = [...byFile.values()];
  const summedMs = files.reduce((s, f) => s + f.duration_ms, 0);
  const wallMs =
    typeof data.stats?.duration === 'number' && data.stats.duration > 0
      ? Math.round(data.stats.duration)
      : summedMs;

  return summarizeProfile('playwright', wallMs, files, tests, { passed, failed, skipped });
}

/**
 * Extract an XML attribute value from a tag header string.
 * @param {string} attrs
 * @param {string} name
 * @returns {string}
 */
function xmlAttr(attrs, name) {
  const m = attrs.match(new RegExp(`\\b${name}="([^"]*)"`, 'i'));
  return m ? m[1] : '';
}

/**
 * Parse JUnit XML (`pytest --junitxml`, `node --test --test-reporter=junit`, `gotestsum`, etc.).
 * @param {string} xml
 * @param {string} repoRoot
 */
function parseJunitXml(xml, repoRoot) {
  /** @type {Map<string, { file: string, duration_ms: number, tests: number, failed: number, skipped: number }>} */
  const byFile = new Map();
  /** @type {Array<{ file: string, name: string, duration_ms: number, status: string }>} */
  const tests = [];
  let passed = 0;
  let failed = 0;
  let skipped = 0;

  const caseRe = /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/gi;
  for (const match of xml.matchAll(caseRe)) {
    const attrs = match[1] ?? '';
    const body = match[2] ?? '';
    const file = normalizeFilePath(xmlAttr(attrs, 'file') || xmlAttr(attrs, 'classname') || '(suite)', repoRoot);
    const name = xmlAttr(attrs, 'name') || '(unnamed)';
    const timeSec = Number.parseFloat(xmlAttr(attrs, 'time') || '0');
    const durMs = Number.isFinite(timeSec) && timeSec >= 0 ? Math.round(timeSec * 1000) : 0;

    let status = 'passed';
    if (/<(?:failure|error)\b/i.test(body)) {
      status = 'failed';
      failed += 1;
    } else if (/<skipped\b/i.test(body)) {
      status = 'skipped';
      skipped += 1;
    } else {
      passed += 1;
    }

    let entry = byFile.get(file);
    if (!entry) {
      entry = { file, duration_ms: 0, tests: 0, failed: 0, skipped: 0 };
      byFile.set(file, entry);
    }
    entry.tests += 1;
    entry.duration_ms += durMs;
    if (status === 'failed') entry.failed += 1;
    if (status === 'skipped') entry.skipped += 1;

    tests.push({ file, name, duration_ms: durMs, status });
  }

  // Try top-level <testsuites time="..."> or <testsuite time="..."> for wall time.
  let wallMs = 0;
  const rootMatch = xml.match(/<testsuites?\b([^>]*)>/i);
  if (rootMatch) {
    const t = Number.parseFloat(xmlAttr(rootMatch[1], 'time') || '0');
    if (Number.isFinite(t) && t > 0) wallMs = Math.round(t * 1000);
  }
  const files = [...byFile.values()];
  const summedMs = files.reduce((s, f) => s + f.duration_ms, 0);
  if (wallMs === 0) wallMs = summedMs;

  return summarizeProfile('junit', wallMs, files, tests, { passed, failed, skipped });
}

/**
 * Parse `go test -json ./...` NDJSON stream.
 * @param {string} raw
 * @param {string} repoRoot
 */
function parseGoTestJson(raw, repoRoot) {
  /** @type {Map<string, { file: string, duration_ms: number, tests: number, failed: number, skipped: number }>} */
  const byPkg = new Map();
  /** @type {Array<{ file: string, name: string, duration_ms: number, status: string }>} */
  const tests = [];
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let minTs = Infinity;
  let maxTs = 0;
  let pkgElapsedSum = 0;

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    let ev;
    try {
      ev = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (typeof ev.Time === 'string') {
      const ts = Date.parse(ev.Time);
      if (!Number.isNaN(ts)) {
        if (ts < minTs) minTs = ts;
        if (ts > maxTs) maxTs = ts;
      }
    }
    const pkg = normalizeFilePath(String(ev.Package || '(pkg)'), repoRoot);
    const action = String(ev.Action || '');
    const durMs = typeof ev.Elapsed === 'number' && ev.Elapsed >= 0 ? Math.round(ev.Elapsed * 1000) : 0;

    if (ev.Test) {
      if (action !== 'pass' && action !== 'fail' && action !== 'skip') continue;
      const status = action === 'pass' ? 'passed' : action === 'fail' ? 'failed' : 'skipped';
      if (status === 'passed') passed += 1;
      else if (status === 'failed') failed += 1;
      else skipped += 1;

      let entry = byPkg.get(pkg);
      if (!entry) {
        entry = { file: pkg, duration_ms: 0, tests: 0, failed: 0, skipped: 0 };
        byPkg.set(pkg, entry);
      }
      entry.tests += 1;
      entry.duration_ms += durMs;
      if (status === 'failed') entry.failed += 1;
      if (status === 'skipped') entry.skipped += 1;

      tests.push({ file: pkg, name: String(ev.Test), duration_ms: durMs, status });
    } else if (action === 'pass' || action === 'fail') {
      pkgElapsedSum += durMs;
      const entry = byPkg.get(pkg);
      if (entry && durMs > entry.duration_ms) {
        entry.duration_ms = durMs;
      } else if (!entry && durMs > 0) {
        byPkg.set(pkg, { file: pkg, duration_ms: durMs, tests: 0, failed: action === 'fail' ? 1 : 0, skipped: 0 });
      }
    }
  }

  const files = [...byPkg.values()];
  const summedMs = files.reduce((s, f) => s + f.duration_ms, 0);
  const wallMs =
    Number.isFinite(minTs) && maxTs > minTs
      ? Math.round(maxTs - minTs)
      : pkgElapsedSum > 0
        ? pkgElapsedSum
        : summedMs;

  return summarizeProfile('go-json', wallMs, files, tests, { passed, failed, skipped });
}

/**
 * Derive a logical module/file group name from a Rust test path like `foo::bar::test_x`.
 * @param {string} testName
 * @param {string} [fallbackSuite]
 * @returns {string}
 */
function rustTestGroup(testName, fallbackSuite = '(rust-tests)') {
  const parts = String(testName).split('::');
  if (parts.length >= 2) {
    return parts.slice(0, -1).join('::');
  }
  return fallbackSuite;
}

/**
 * Parse Rust libtest JSON (`cargo test -- -Z unstable-options --format json --report-time`).
 * @param {string} raw
 * @param {string} repoRoot
 */
function parseCargoJson(raw, repoRoot) {
  /** @type {Map<string, { file: string, duration_ms: number, tests: number, failed: number, skipped: number }>} */
  const byGroup = new Map();
  /** @type {Array<{ file: string, name: string, duration_ms: number, status: string }>} */
  const tests = [];
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let suiteWallMs = 0;
  let currentSuite = '(rust-tests)';

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    const runMatch = trimmed.match(/^Running\s+(?:unittests\s+)?([^\s(]+)/);
    if (runMatch) {
      currentSuite = normalizeFilePath(runMatch[1], repoRoot);
      continue;
    }
    if (!trimmed.startsWith('{')) continue;
    let ev;
    try {
      ev = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (ev.type === 'suite' && (ev.event === 'ok' || ev.event === 'failed')) {
      if (typeof ev.exec_time === 'number' && ev.exec_time > 0) {
        suiteWallMs += Math.round(ev.exec_time * 1000);
      }
      continue;
    }
    if (ev.type !== 'test') continue;
    if (ev.event !== 'ok' && ev.event !== 'failed' && ev.event !== 'ignored') continue;

    const status = ev.event === 'ok' ? 'passed' : ev.event === 'failed' ? 'failed' : 'skipped';
    if (status === 'passed') passed += 1;
    else if (status === 'failed') failed += 1;
    else skipped += 1;

    const name = String(ev.name || '(unnamed)');
    const durMs = typeof ev.exec_time === 'number' && ev.exec_time >= 0 ? Math.round(ev.exec_time * 1000) : 0;
    const file = currentSuite !== '(rust-tests)' ? currentSuite : rustTestGroup(name, currentSuite);

    let entry = byGroup.get(file);
    if (!entry) {
      entry = { file, duration_ms: 0, tests: 0, failed: 0, skipped: 0 };
      byGroup.set(file, entry);
    }
    entry.tests += 1;
    entry.duration_ms += durMs;
    if (status === 'failed') entry.failed += 1;
    if (status === 'skipped') entry.skipped += 1;

    tests.push({ file, name, duration_ms: durMs, status });
  }

  const files = [...byGroup.values()];
  const summedMs = files.reduce((s, f) => s + f.duration_ms, 0);
  const wallMs = suiteWallMs > 0 ? suiteWallMs : summedMs;

  return summarizeProfile('cargo-json', wallMs, files, tests, { passed, failed, skipped });
}

/**
 * Parse stable Rust `cargo test -- --report-time` (or standard `cargo test`) text output.
 * @param {string} raw
 * @param {string} repoRoot
 */
function parseCargoText(raw, repoRoot) {
  /** @type {Map<string, { file: string, duration_ms: number, tests: number, failed: number, skipped: number }>} */
  const byGroup = new Map();
  /** @type {Array<{ file: string, name: string, duration_ms: number, status: string }>} */
  const tests = [];
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let suiteWallMs = 0;
  let currentSuite = '(rust-tests)';

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    const runMatch = trimmed.match(/^Running\s+(?:unittests\s+)?([^\s(]+)/);
    if (runMatch) {
      currentSuite = normalizeFilePath(runMatch[1], repoRoot);
      continue;
    }
    const resultMatch = trimmed.match(/^test result:\s+(?:ok|FAILED)\..*finished in\s+([0-9.]+)s/i);
    if (resultMatch) {
      const sec = Number.parseFloat(resultMatch[1]);
      if (Number.isFinite(sec) && sec > 0) suiteWallMs += Math.round(sec * 1000);
      continue;
    }
    const testMatch = trimmed.match(/^test\s+(.+?)\s+\.\.\.\s+(ok|FAILED|ignored)(?:\s+<([0-9.]+)s>)?$/);
    if (!testMatch) continue;

    const name = testMatch[1].trim();
    const rawStatus = testMatch[2];
    const sec = testMatch[3] ? Number.parseFloat(testMatch[3]) : 0;
    const durMs = Number.isFinite(sec) && sec >= 0 ? Math.round(sec * 1000) : 0;

    const status = rawStatus === 'ok' ? 'passed' : rawStatus === 'FAILED' ? 'failed' : 'skipped';
    if (status === 'passed') passed += 1;
    else if (status === 'failed') failed += 1;
    else skipped += 1;

    const file = currentSuite !== '(rust-tests)' ? currentSuite : rustTestGroup(name, currentSuite);
    let entry = byGroup.get(file);
    if (!entry) {
      entry = { file, duration_ms: 0, tests: 0, failed: 0, skipped: 0 };
      byGroup.set(file, entry);
    }
    entry.tests += 1;
    entry.duration_ms += durMs;
    if (status === 'failed') entry.failed += 1;
    if (status === 'skipped') entry.skipped += 1;

    tests.push({ file, name, duration_ms: durMs, status });
  }

  const files = [...byGroup.values()];
  const summedMs = files.reduce((s, f) => s + f.duration_ms, 0);
  const wallMs = suiteWallMs > 0 ? suiteWallMs : summedMs;

  return summarizeProfile('cargo-text', wallMs, files, tests, { passed, failed, skipped });
}

/**
 * Aggregate summary metrics and Pareto concentration from parsed files & tests.
 * @param {string} format
 * @param {number} wallMs
 * @param {Array<{ file: string, duration_ms: number, tests: number, failed: number, skipped: number }>} files
 * @param {Array<{ file: string, name: string, duration_ms: number, status: string }>} tests
 * @param {{ passed: number, failed: number, skipped: number }} counts
 */
function summarizeProfile(format, wallMs, files, tests, counts) {
  const sortedFiles = [...files].sort((a, b) => b.duration_ms - a.duration_ms || a.file.localeCompare(b.file));
  const sortedTests = [...tests].sort((a, b) => b.duration_ms - a.duration_ms || a.name.localeCompare(b.name));
  const durations = sortedFiles.map((f) => f.duration_ms);
  const workerMs = durations.reduce((a, b) => a + b, 0);

  // Pareto: what % of total file time is consumed by the slowest 10% (min 1) of files?
  const top10Count = sortedFiles.length > 0 ? Math.max(1, Math.ceil(sortedFiles.length * 0.1)) : 0;
  const top10Ms = sortedFiles.slice(0, top10Count).reduce((s, f) => s + f.duration_ms, 0);
  const paretoShare = workerMs > 0 ? Number(((top10Ms / workerMs) * 100).toFixed(1)) : 0;

  return {
    format,
    total_wall_ms: wallMs,
    total_worker_ms: workerMs,
    parallelism_ratio: wallMs > 0 ? Number((workerMs / wallMs).toFixed(2)) : 1,
    files_count: sortedFiles.length,
    tests_total: counts.passed + counts.failed + counts.skipped,
    passed: counts.passed,
    failed: counts.failed,
    skipped: counts.skipped,
    p50_file_ms: percentile(durations, 50),
    p95_file_ms: percentile(durations, 95),
    max_file_ms: sortedFiles[0]?.duration_ms ?? 0,
    pareto_top10_pct_share: paretoShare,
    slowest_files: sortedFiles.slice(0, 15),
    slowest_tests: sortedTests.slice(0, 15),
  };
}

/**
 * Parse a timing report string (JSON or JUnit XML) into normalized timing metrics.
 * @param {string} raw
 * @param {{ format?: string, repoRoot?: string }} [opts]
 */
export function parseTimingReport(raw, opts = {}) {
  const format = opts.format ?? 'auto';
  const repoRoot = opts.repoRoot ?? process.cwd();
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) throw new Error('Timing report file is empty');

  if (format === 'junit' || (format === 'auto' && trimmed.startsWith('<'))) {
    return parseJunitXml(trimmed, repoRoot);
  }
  if (format === 'go-json') return parseGoTestJson(trimmed, repoRoot);
  if (format === 'cargo-json') return parseCargoJson(trimmed, repoRoot);
  if (format === 'cargo-text') return parseCargoText(trimmed, repoRoot);

  // Auto-detect NDJSON streams (`go test -json` or `cargo test --format json`) and cargo text before single-object JSON.
  if (format === 'auto') {
    const firstJsonLine = trimmed.split(/\r?\n/).find((l) => l.trim().startsWith('{'));
    if (firstJsonLine && trimmed.includes('\n')) {
      try {
        const sample = JSON.parse(firstJsonLine.trim());
        if (sample && typeof sample === 'object') {
          if ('Action' in sample && 'Package' in sample) {
            return parseGoTestJson(trimmed, repoRoot);
          }
          if ((sample.type === 'suite' || sample.type === 'test') && 'event' in sample) {
            return parseCargoJson(trimmed, repoRoot);
          }
        }
      } catch {
        /* fall through to single-object JSON */
      }
    }
    if (!trimmed.startsWith('{') && /^test\s+.+\s+\.\.\.\s+(?:ok|FAILED|ignored)/m.test(trimmed)) {
      return parseCargoText(trimmed, repoRoot);
    }
  }

  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    throw new Error(`Could not parse timing report as JSON: ${/** @type {Error} */ (err).message}`);
  }

  if (format === 'playwright' || (format === 'auto' && Array.isArray(parsed.suites))) {
    return parsePlaywrightJson(parsed, repoRoot);
  }
  if (format === 'vitest' || format === 'jest' || (format === 'auto' && Array.isArray(parsed.testResults))) {
    const detected = format === 'auto' ? (parsed.snapshot && parsed.numTotalTestSuites !== undefined ? 'jest' : 'vitest') : format;
    return parseJestOrVitestJson(parsed, repoRoot, /** @type {'jest' | 'vitest'} */ (detected));
  }

  throw new Error(
    'Unrecognized timing report format. Supported: Jest JSON, Vitest JSON, Playwright JSON, JUnit XML, go-json, cargo-json, cargo-text.',
  );
}

/**
 * Format milliseconds into a clean human duration string (`42.3s`, `12m 15s`, `1h 04m`).
 * @param {number | null | undefined} ms
 * @returns {string}
 */
export function formatDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSec = ms / 1000;
  if (totalSec < 60) return `${totalSec.toFixed(1)}s`;
  const mins = Math.floor(totalSec / 60);
  const remSec = Math.round(totalSec % 60);
  if (mins < 60) return `${mins}m ${String(remSec).padStart(2, '0')}s`;
  const hrs = Math.floor(mins / 60);
  const remMin = mins % 60;
  return `${hrs}h ${String(remMin).padStart(2, '0')}m`;
}

/**
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const opts = { report: null, format: 'auto', cwd: process.cwd(), json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--report' || arg === '--file') opts.report = argv[++i];
    else if (arg === '--format') opts.format = argv[++i];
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
export function runProfile(opts) {
  if (!opts.report) {
    return { exitCode: 1, message: 'Missing required --report <path> to Jest/Vitest/Playwright JSON or JUnit XML.' };
  }
  if (!PROFILE_FORMATS.includes(opts.format)) {
    return { exitCode: 1, message: `Unsupported --format "${opts.format}". Expected: ${PROFILE_FORMATS.join('|')}` };
  }
  const reportPath = path.isAbsolute(opts.report) ? opts.report : path.resolve(opts.cwd, opts.report);
  if (!fs.existsSync(reportPath)) {
    return { exitCode: 1, message: `Timing report not found: ${reportPath}` };
  }

  const profile = parseTimingReport(fs.readFileSync(reportPath, 'utf8'), {
    format: opts.format,
    repoRoot: opts.cwd,
  });

  if (opts.json) {
    return { exitCode: 0, profile, message: JSON.stringify(profile, null, 2) };
  }

  const lines = [
    `Test timing profile (${profile.format}) — ${profile.files_count} file(s), ${profile.tests_total} test(s)`,
    `  Wall clock:          ${formatDuration(profile.total_wall_ms)} (summed worker time: ${formatDuration(profile.total_worker_ms)}, parallelism: ${profile.parallelism_ratio}x)`,
    `  Results:             passed=${profile.passed}, failed=${profile.failed}, skipped=${profile.skipped}`,
    `  File latency:        p50=${formatDuration(profile.p50_file_ms)}, p95=${formatDuration(profile.p95_file_ms)}, max=${formatDuration(profile.max_file_ms)}`,
    `  Pareto skew:         slowest 10% of files take ${profile.pareto_top10_pct_share}% of total worker time`,
  ];
  if (profile.slowest_files.length > 0) {
    lines.push('');
    lines.push('Top slowest files:');
    for (const f of profile.slowest_files.slice(0, 10)) {
      lines.push(`  ${formatDuration(f.duration_ms).padStart(9)}  ${f.file} (${f.tests} tests)`);
    }
  }

  return { exitCode: 0, profile, message: lines.join('\n') };
}

function printHelp() {
  console.log(`Usage: test-optimize profile --report <path> [options]

Parse runner timing output (Jest/Vitest JSON, Playwright JSON, or JUnit XML)
into wall time, parallelism ratio, Pareto skew, and top slowest files/tests.

Options:
  --report <path>    Path to timing output file (required)
  --format <fmt>     auto | jest | vitest | playwright | junit | go-json | cargo-json | cargo-text (default: auto)
  --cwd <path>       Repository root for relative path normalization (default: cwd)
  --json             Machine-readable JSON output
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
    const result = runProfile(opts);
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
