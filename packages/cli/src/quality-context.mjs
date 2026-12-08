/**
 * `forge quality context` — what an implementer should know before writing code:
 * the code rules the group-close gate checks (from the resolved thresholds),
 * hotspot functions already in the planned files, and existing code that looks
 * reusable. Pasted into the implementer brief as `{QUALITY_CONTEXT}`.
 */

import fs from 'node:fs';
import path from 'node:path';

import { toPosix } from './debloat/classify.mjs';
import { analyzeFileComplexity } from './debloat/metrics.mjs';
import { classifyQualityBucket, DEFAULT_THRESHOLDS, gitRun } from './quality.mjs';

const MAX_REUSE = 8;
const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'into', 'this', 'that', 'new', 'add', 'use', 'get', 'set',
  'src', 'lib', 'mod', 'index', 'main', 'test', 'tests', 'spec', 'file', 'files',
  'mjs', 'cjs', 'jsx', 'tsx', 'json', 'pub', 'impl', 'self', 'none', 'true', 'false',
]);

/**
 * Lower-case name words of an identifier or path: split on case changes, `_`, `-`, `.`, `/`.
 * @param {string} name
 */
function nameWords(name) {
  return String(name)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .map((w) => w.toLowerCase())
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w) && !/^\d+$/.test(w));
}

/**
 * Identifier-looking tokens of free task text: backticked spans plus tokens with
 * an inner case change, `_`, `.` or `-`. Plain prose words are ignored, but a
 * hyphenated one (`cross-directory`) counts, as the design splits on `-`.
 * @param {string} text
 */
function textIdentifiers(text) {
  const ticked = [...String(text).matchAll(/`([^`]+)`/g)].map((m) => m[1]);
  const codeish = String(text).match(/\b[A-Za-z][\w.-]*(?:[a-z][A-Z]|[_.-])[\w.-]*\b/g) ?? [];
  return [...ticked, ...codeish];
}

/**
 * Code rules the gate checks, worded for an implementer.
 * @param {typeof DEFAULT_THRESHOLDS} t
 */
function codeRules(t) {
  return [
    `Keep each new or changed function's cyclomatic complexity below ${t.maxCyclomaticActionable}, its body at most ${t.longFunctionSloc} SLOC and at most ${t.maxNestingDepth - 1} nested control levels — split into named helpers instead.`,
    `Hotspots (cyclomatic ≥ ${t.hotspotCyclomatic} or ≥ ${t.hotspotSloc} SLOC) must not grow by 1+ branch or ${t.hotspotGrowthSloc}+ SLOC: put new logic in a helper and call it.`,
    `Keep files at most ${t.oversizedFileSloc} SLOC; do not copy a block of ${t.duplicateWindow}+ lines — reuse or extract the existing code.`,
    'No empty catch blocks in prod code, and no escape hatches (eslint-disable, @ts-ignore, @ts-expect-error, `as any`, `#[allow]`, `.unwrap()`, `# type: ignore`, `# noqa`) without a `why:`, `reason:` or `SAFETY:` comment on the same or previous line, or ` -- <reason>` on an eslint-disable.',
    `Aim for under ${t.oversizedGroupProdSloc} added prod SLOC per task group; prefer deleting code to adding it.`,
  ];
}

/**
 * @param {string} cwd
 * @param {string} rel
 */
function readText(cwd, rel) {
  try {
    return fs.readFileSync(path.join(cwd, ...rel.split('/')), 'utf8');
  } catch {
    return null; // why: a missing or unreadable file is reported as not found, never fatal
  }
}

/**
 * @param {string[]} words
 * @param {Set<string>} wanted
 */
function shared(words, wanted) {
  return [...new Set(words.filter((w) => wanted.has(w)))];
}

/**
 * Files and functions under the planned files' top-level directories that share
 * a name word. ponytail: name-word heuristic; a symbol index would rank better.
 */
function reuseCandidates({ cwd, files, words, exclude }) {
  if (words.size === 0) return [];
  const planned = new Set(files);
  const roots = new Set(files.map((f) => (f.includes('/') ? `${f.split('/')[0]}/` : '')));
  const inScope = (rel) => [...roots].some((r) => rel.startsWith(r));
  const out = [];
  // Tracked files only: an untracked scratch file is not existing code to reuse.
  // `-z`: NUL-separated and unquoted, so non-ASCII paths arrive as-is.
  const tracked = gitRun(cwd, ['ls-files', '--cached', '-z']);
  const repoFiles = tracked.status === 0 ? tracked.stdout.split('\0').filter(Boolean) : [];
  for (const rel of repoFiles) {
    if (planned.has(rel) || !inScope(rel) || classifyQualityBucket(rel, exclude) !== 'prod') continue;
    const fileShared = shared(nameWords(path.posix.basename(rel).replace(/\.[^.]+$/, '')), words);
    if (fileShared.length) out.push({ kind: 'file', file: rel, shared: fileShared });
    const content = readText(cwd, rel);
    const lower = content?.toLowerCase() ?? '';
    if (![...words].some((w) => lower.includes(w))) continue;
    for (const fn of analyzeFileComplexity(rel, content, path.posix.extname(rel)).functions) {
      const fnShared = shared(nameWords(fn.name), words);
      if (fnShared.length) out.push({ kind: 'function', file: rel, name: fn.name, line: fn.line, shared: fnShared });
    }
  }
  out.sort((a, b) => b.shared.length - a.shared.length || a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0));
  return out.slice(0, MAX_REUSE);
}

/**
 * Hotspot functions in the planned prod files, plus the planned files that do not exist yet.
 */
function plannedHotspots(cwd, files, t, exclude) {
  const missing = [];
  const hotspots = [];
  for (const rel of files) {
    const content = readText(cwd, rel);
    if (content === null) missing.push(rel);
    if (content === null || classifyQualityBucket(rel, exclude) !== 'prod') continue;
    const fns = analyzeFileComplexity(rel, content, path.posix.extname(rel)).functions;
    for (const fn of fns.filter((f) => f.cyclomatic >= t.hotspotCyclomatic || f.sloc >= t.hotspotSloc)) {
      hotspots.push({ file: rel, name: fn.name, line: fn.line, cyclomatic: fn.cyclomatic, sloc: fn.sloc });
    }
  }
  return { hotspots, missing };
}

/**
 * @param {{ cwd: string, files: string[], text?: string, thresholds?: Partial<typeof DEFAULT_THRESHOLDS>, exclude?: string[] }} opts
 */
export function buildQualityContext(opts) {
  const t = { ...DEFAULT_THRESHOLDS, ...(opts.thresholds ?? {}) };
  const exclude = opts.exclude ?? [];
  const files = opts.files.map((f) => toPosix(f).replace(/^\.\//, ''));
  const { hotspots, missing } = plannedHotspots(opts.cwd, files, t, exclude);
  const words = new Set([
    ...files.flatMap((f) => nameWords(path.posix.basename(f).replace(/\.[^.]+$/, ''))),
    ...textIdentifiers(opts.text ?? '').flatMap(nameWords),
  ]);
  return {
    rules: codeRules(t),
    hotspots,
    reuse: reuseCandidates({ cwd: opts.cwd, files, words, exclude }),
    missing,
  };
}

/**
 * @param {ReturnType<typeof buildQualityContext>} ctx
 */
export function renderQualityContextMarkdown(ctx) {
  const lines = ['### Code rules (checked at group close)', ...ctx.rules.map((r) => `- ${r}`), ''];
  lines.push('### Hotspots in planned files');
  if (ctx.hotspots.length === 0) lines.push('- none');
  for (const h of ctx.hotspots) {
    lines.push(`- \`${h.file}:${h.line}\` \`${h.name}\` — cyclomatic ${h.cyclomatic}, ${h.sloc} SLOC: do not grow it; add a helper.`);
  }
  lines.push('', '### Reuse candidates (check before writing new code)');
  if (ctx.reuse.length === 0) lines.push('- none found');
  for (const c of ctx.reuse) {
    const where = c.kind === 'function' ? `\`${c.file}:${c.line}\` \`${c.name}\`` : `\`${c.file}\``;
    lines.push(`- ${where} (shares: ${c.shared.join(', ')})`);
  }
  if (ctx.missing.length) lines.push('', `Not found (new files): ${ctx.missing.map((f) => `\`${f}\``).join(', ')}`);
  return `${lines.join('\n')}\n`;
}
