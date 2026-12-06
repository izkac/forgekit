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
