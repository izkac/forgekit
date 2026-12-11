/**
 * Target validation, repository file discovery, and strict classification into
 * `tests` vs `code` for the `debloat` CLI.
 *
 * Targets are strictly mutually exclusive: a run operates on either `tests`
 * or `code`, never both simultaneously.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const TARGETS = Object.freeze(['tests', 'code']);
const TARGET_SET = new Set(TARGETS);

export const TEST_CATEGORIES = Object.freeze([
  'unit_or_spec',
  'integration_or_e2e',
  'perf_load_burst',
  'mock_or_stub',
  'fixture_or_snapshot',
  'test_helper_or_config',
]);

/** Directories never scanned as project code or tests. */
export const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.cache',
  '.debloat',
  '.reviews',
  '.forge',
  'coverage',
  'vendor',
  'target',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.venv',
  'venv',
  '.tox',
  '.idea',
  '.vscode',
]);

/** Recognized programming language source extensions. */
export const SOURCE_EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.jsx',
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.py',
  '.go',
  '.rs',
  '.java',
  '.kt',
  '.kts',
  '.cs',
  '.rb',
  '.php',
  '.c',
  '.cc',
  '.cpp',
  '.cxx',
  '.h',
  '.hpp',
  '.swift',
  '.scala',
  '.sh',
  '.bash',
  '.zsh',
  '.ps1',
  '.sql',
  '.vue',
  '.svelte',
]);

/** Data/snapshot/config extensions counted ONLY when classified as tests. */
export const TEST_DATA_EXTENSIONS = new Set([
  '.json',
  '.yaml',
  '.yml',
  '.toml',
  '.snap',
  '.txt',
  '.csv',
  '.xml',
  '.http',
  '.graphql',
  '.gql',
]);

/** Lockfiles and generated metadata never counted as code or test bloat. */
const IGNORED_BASENAMES = new Set([
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lockb',
  'bun.lock',
  'Cargo.lock',
  'poetry.lock',
  'Pipfile.lock',
  'go.sum',
  'composer.lock',
  'Gemfile.lock',
]);

const MINIFIED_FILE = /\.min\.(js|mjs|cjs|css)$/i;

const PERF_LOAD_DIR = /(^|\/)(perf|load|burst|stress|soak|benchmark|benchmarks|k6|artillery|locust)(\/|$)/i;
const PERF_LOAD_FILE = /\.(perf|load|burst|bench|benchmark)\.[^/.]+$/i;
const E2E_INT_DIR = /(^|\/)(e2e|integration|functional|acceptance|cypress|playwright|smoke)(\/|$)/i;
const E2E_INT_FILE = /\.(e2e|int|integration|acceptance|cy)\.[^/.]+$/i;
const MOCK_DIR = /(^|\/)(__mocks__|mocks?|mock-servers?|stubs?|fakes?|wiremock|msw)(\/|$)/i;
const MOCK_FILE = /\.(mock|mocks|stub|stubs|fake|fakes)\.[^/.]+$/i;
const FIXTURE_DIR = /(^|\/)(__fixtures__|__snapshots__|fixtures?|testdata|golden|snapshots?)(\/|$)/i;
const FIXTURE_FILE = /(\.(fixture|fixtures|snap|snapshot)\.[^/.]+$|\.snap$)/i;
const TEST_HELPER_DIR = /(^|\/)(test-support|test-utils|test-helpers|testing|evals)(\/|$)/i;
const TEST_CONFIG_FILE = /^(jest|vitest|playwright|cypress|karma|mocha|ava|pytest|conftest|k6|artillery|locust|nyc|c8|tap)(\.[^/]+)?$/i;
const TEST_DIR = /(^|\/)(__tests__|tests?|spec|specs-tests)(\/|$)/i;
const TEST_FILE = /(\.(test|spec)\.[^/.]+$|_test\.(go|py|rb|rs)$|^test_[^/]+\.(py|rb)$|Tests?\.(java|kt|cs)$)/i;

/**
 * Enforce strict mutual exclusion for `--target`.
 * @param {unknown} target
 * @returns {'tests' | 'code'}
 */
export function assertTarget(target) {
  if (typeof target !== 'string' || !target.trim()) {
    throw new Error('Missing required --target. Specify exactly one: --target tests OR --target code.');
  }
  const normalized = target.trim().toLowerCase();
  if (normalized === 'both' || normalized === 'all' || normalized.includes(',')) {
    throw new Error(
      `Targets are mutually exclusive ("${target}" is not allowed). Run separately with --target tests OR --target code.`,
    );
  }
  if (!TARGET_SET.has(normalized)) {
    throw new Error(`Invalid --target "${target}". Expected exactly one of: tests, code.`);
  }
  return /** @type {'tests' | 'code'} */ (normalized);
}

/**
 * Normalize a path to POSIX forward slashes without leading `./`.
 * @param {string} relPath
 * @returns {string}
 */
export function toPosix(relPath) {
  return String(relPath).replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * Classify a repo-relative path into `tests`, `code`, or `other`.
 * @param {string} relPath
 * @returns {{ kind: 'tests' | 'code' | 'other', testCategory?: string, ext: string }}
 */
export function classifyFile(relPath) {
  const posix = toPosix(relPath);
  const base = path.posix.basename(posix);
  const ext = path.posix.extname(base).toLowerCase();

  if (IGNORED_BASENAMES.has(base) || MINIFIED_FILE.test(base)) {
    return { kind: 'other', ext };
  }

  const segments = posix.split('/');
  if (segments.some((seg) => IGNORED_DIRS.has(seg))) {
    return { kind: 'other', ext };
  }

  const isSource = SOURCE_EXTENSIONS.has(ext);
  const isTestData = TEST_DATA_EXTENSIONS.has(ext);

  // Check specific test sub-categories first (highest signal → lowest).
  if (PERF_LOAD_DIR.test(posix) || PERF_LOAD_FILE.test(base)) {
    if (isSource || isTestData) {
      return { kind: 'tests', testCategory: 'perf_load_burst', ext };
    }
    return { kind: 'other', ext };
  }

  if (MOCK_DIR.test(posix) || MOCK_FILE.test(base)) {
    if (isSource || isTestData) {
      return { kind: 'tests', testCategory: 'mock_or_stub', ext };
    }
    return { kind: 'other', ext };
  }

  if (FIXTURE_DIR.test(posix) || FIXTURE_FILE.test(base)) {
    if (isSource || isTestData) {
      return { kind: 'tests', testCategory: 'fixture_or_snapshot', ext };
    }
    return { kind: 'other', ext };
  }

  if (E2E_INT_DIR.test(posix) || E2E_INT_FILE.test(base)) {
    if (isSource || isTestData) {
      return { kind: 'tests', testCategory: 'integration_or_e2e', ext };
    }
    return { kind: 'other', ext };
  }

  if (TEST_CONFIG_FILE.test(base) || TEST_HELPER_DIR.test(posix)) {
    if (isSource || isTestData) {
      return { kind: 'tests', testCategory: 'test_helper_or_config', ext };
    }
    return { kind: 'other', ext };
  }

  if (TEST_FILE.test(base) || TEST_DIR.test(posix)) {
    if (isSource) {
      return { kind: 'tests', testCategory: 'unit_or_spec', ext };
    }
    if (isTestData && TEST_DIR.test(posix)) {
      return { kind: 'tests', testCategory: 'fixture_or_snapshot', ext };
    }
    return { kind: 'other', ext };
  }

  if (isSource) {
    return { kind: 'code', ext };
  }

  return { kind: 'other', ext };
}

const RUST_CFG_TEST_RE = /^\s*#\[\s*cfg\s*\(([^)]*)\)\s*\]/;

/**
 * Strip Rust comments and string/char literals from a single line for brace counting
 * while updating multiline block-comment state.
 * @param {string} line
 * @param {{ inBlock: boolean }} state
 * @returns {string}
 */
function stripRustLineForBraces(line, state) {
  let out = '';
  let inStr = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    const next = line[i + 1];
    if (state.inBlock) {
      if (ch === '*' && next === '/') {
        state.inBlock = false;
        i += 1;
      }
      continue;
    }
    if (inStr) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '/' && next === '/') break;
    if (ch === '/' && next === '*') {
      state.inBlock = true;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      continue;
    }
    if (ch === "'") {
      // Skip short char literal ('a', '\n', '\'') without swallowing lifetimes ('a, 'static).
      if (next === '\\') {
        let j = i + 2;
        while (j < line.length && j - i <= 14) {
          if (line[j] === "'") {
            i = j;
            break;
          }
          j += 1;
        }
        continue;
      }
      if (line[i + 2] === "'") {
        i += 2;
        continue;
      }
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * Split a Rust source file into production code vs inline `#[cfg(test)]` blocks.
 * Preserves non-test files unchanged via a fast substring check.
 * @param {string} content
 * @returns {{ hasInlineTests: boolean, prodContent: string, testContent: string }}
 */
export function splitRustInlineTests(content) {
  if (!content || !content.includes('cfg(')) {
    return { hasInlineTests: false, prodContent: content, testContent: '' };
  }
  const lines = content.split(/\r?\n/);
  /** @type {string[]} */
  const prodLines = [];
  /** @type {string[]} */
  const testLines = [];
  /** @type {string[]} */
  let pendingLines = [];
  let pendingAttr = false;
  let inTestBlock = false;
  let blockDepth = 0;
  let hasInlineTests = false;
  const commentState = { inBlock: false };

  for (const line of lines) {
    const cleaned = stripRustLineForBraces(line, commentState);
    let opens = 0;
    let closes = 0;
    for (const ch of cleaned) {
      if (ch === '{') opens += 1;
      else if (ch === '}') closes += 1;
    }

    if (inTestBlock) {
      testLines.push(line);
      blockDepth += opens - closes;
      if (blockDepth <= 0) {
        inTestBlock = false;
        blockDepth = 0;
      }
      continue;
    }

    if (!pendingAttr) {
      const m = line.match(RUST_CFG_TEST_RE);
      if (m && /\btest\b/.test(m[1]) && !/\bnot\s*\(\s*test\s*\)/.test(m[1])) {
        pendingAttr = true;
        pendingLines = [line];
        continue;
      }
      prodLines.push(line);
      continue;
    }

    // Inside a pending #[cfg(test)] item declaration.
    pendingLines.push(line);
    const trimmed = cleaned.trim();
    if (!trimmed || trimmed.startsWith('#[')) {
      continue;
    }

    if (opens > 0) {
      hasInlineTests = true;
      testLines.push(...pendingLines);
      pendingLines = [];
      pendingAttr = false;
      blockDepth = opens - closes;
      if (blockDepth > 0) inTestBlock = true;
      continue;
    }

    if (trimmed.endsWith(';')) {
      hasInlineTests = true;
      testLines.push(...pendingLines);
      pendingLines = [];
      pendingAttr = false;
      continue;
    }
  }

  if (pendingLines.length > 0) {
    prodLines.push(...pendingLines);
  }

  if (!hasInlineTests) {
    return { hasInlineTests: false, prodContent: content, testContent: '' };
  }
  return {
    hasInlineTests: true,
    prodContent: prodLines.join('\n'),
    testContent: testLines.join('\n'),
  };
}

/**
 * Count `{`, `}`, `(`, `)` characters in a stripped Rust code fragment.
 * @param {string} text
 */
function countRustDelims(text) {
  let opens = 0;
  let closes = 0;
  let parenDelta = 0;
  for (const ch of text) {
    if (ch === '{') opens += 1;
    else if (ch === '}') closes += 1;
    else if (ch === '(') parenDelta += 1;
    else if (ch === ')') parenDelta -= 1;
  }
  return { opens, closes, parenDelta };
}

/**
 * Return the 0-based line indices belonging to Rust `#[cfg(test)]` items and
 * modules (`mod tests { ... }`, `mod foo;`, `use ...;`, `fn ... { ... }`,
 * `thread_local! { ... }`, test-only struct fields, etc.), without treating
 * production code after an early `#[cfg(test)]` declaration as test code.
 *
 * @param {string[]} lines
 * @returns {Set<number>}
 */
export function findRustTestLineIndices(lines) {
  /** @type {Set<number>} */
  const testLines = new Set();
  if (!lines.some((l) => l.includes('cfg('))) return testLines;

  const commentState = { inBlock: false };
  let pendingAttr = false;
  /** @type {number[]} */
  let pendingIndices = [];
  let pendingParens = 0;
  let pendingHasFn = false;
  let inTestBlock = false;
  let blockDepth = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const cleaned = stripRustLineForBraces(line, commentState);
    const { opens, closes, parenDelta } = countRustDelims(cleaned);

    if (inTestBlock) {
      testLines.add(i);
      blockDepth += opens - closes;
      if (blockDepth <= 0) {
        inTestBlock = false;
        blockDepth = 0;
      }
      continue;
    }

    if (!pendingAttr) {
      const m = line.match(RUST_CFG_TEST_RE);
      if (!m || !/\btest\b/.test(m[1]) || /\bnot\s*\(\s*test\s*\)/.test(m[1])) continue;
      const rest = stripRustLineForBraces(line.slice(m[0].length), { inBlock: false }).trim();
      if (!rest || rest.startsWith('#[')) {
        pendingAttr = true;
        pendingIndices = [i];
        pendingParens = 0;
        pendingHasFn = false;
        continue;
      }
      const rd = countRustDelims(rest);
      testLines.add(i);
      if (rd.opens > 0) {
        blockDepth = rd.opens - rd.closes;
        if (blockDepth > 0) inTestBlock = true;
      } else if (!rest.endsWith(';') && !(rd.parenDelta <= 0 && !/\bfn\s+/.test(rest) && rest.endsWith(','))) {
        pendingAttr = true;
        pendingIndices = [i];
        pendingParens = rd.parenDelta;
        pendingHasFn = /\bfn\s+/.test(rest);
      }
      continue;
    }

    pendingIndices.push(i);
    const trimmed = cleaned.trim();
    if (!trimmed || trimmed.startsWith('#[')) continue;

    pendingParens += parenDelta;
    if (/\bfn\s+/.test(trimmed)) pendingHasFn = true;

    if (opens > 0) {
      for (const idx of pendingIndices) testLines.add(idx);
      pendingIndices = [];
      pendingAttr = false;
      blockDepth = opens - closes;
      if (blockDepth > 0) inTestBlock = true;
      continue;
    }

    if (trimmed.endsWith(';') || (pendingParens <= 0 && !pendingHasFn && trimmed.endsWith(','))) {
      for (const idx of pendingIndices) testLines.add(idx);
      pendingIndices = [];
      pendingAttr = false;
    }
  }

  return testLines;
}

/**
 * List repo-relative files, honoring `.gitignore` when inside a git repo.
 * @param {string} repoRoot
 * @returns {string[]}
 */
export function listRepoFiles(repoRoot) {
  try {
    const out = execFileSync(
      'git',
      ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
      {
        cwd: repoRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        maxBuffer: 64 * 1024 * 1024,
      },
    );
    return out
      .split('\0')
      .filter(Boolean)
      .map(toPosix)
      .filter((rel) => {
        const full = path.join(repoRoot, ...rel.split('/'));
        try {
          return fs.statSync(full).isFile();
        } catch {
          return false;
        }
      })
      .sort();
  } catch {
    return walkDirFallback(repoRoot, repoRoot).sort();
  }
}

/**
 * @param {string} dir
 * @param {string} root
 * @returns {string[]}
 */
function walkDirFallback(dir, root) {
  /** @type {string[]} */
  const files = [];
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return files;
  }
  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      files.push(...walkDirFallback(full, root));
    } else if (entry.isFile()) {
      files.push(toPosix(path.relative(root, full)));
    }
  }
  return files;
}
