#!/usr/bin/env node
/**
 * `forge quality` — diff-scoped size, complexity, duplication, and bloat assessment.
 *
 * Usage:
 *   forge quality assess --group <name> [--tasks <ids>] [--disposition report-only|reverted|applied|none-needed] [--reason "<why>"] [--session <id>] [--json]
 *   forge quality assess --session [--session <id>] [--json]
 *   forge quality summary [--session <id>] [--json]
 *   forge quality --worktree [--session <id>] [--json]
 *   forge quality --range <a>..<b> [--json]
 *   forge quality context --files <a,b> [--text "<task text>"] [--session <id>] [--json]
 */

import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { loadProjectConfig } from './config.mjs';
import { loadSession, REPO_ROOT, resolveSessionId, resolveSessionOrExit } from './lib.mjs';
import { collectPlanFacts } from './plan-facts.mjs';
import { isHighRiskText } from './preferences.mjs';
import { assessRange } from './quality.mjs';
import { resolveQualityConfig } from './quality-config.mjs';
import { buildQualityContext, renderQualityContextMarkdown } from './quality-context.mjs';
import {
  assessGroup,
  assessWorktree,
  renderGroupQualityMarkdown,
  renderGroupQualityOneLiner,
  renderSessionQualityMarkdown,
  resolveQualityCwd,
  summarizeSessionQuality,
} from './quality-report.mjs';

const USAGE = `Usage:
  forge quality assess --group <name> [--tasks <ids>] [--range <a>..<b>] [--cwd <dir>] [--disposition report-only|reverted|applied|none-needed] [--reason "<why>"] [--session <id>] [--json]
  forge quality assess --session [--cwd <dir>] [--session <id>] [--json]
  forge quality summary [--cwd <dir>] [--session <id>] [--json]
  forge quality --worktree [--cwd <dir>] [--session <id>] [--json]
  forge quality --range <a>..<b> [--cwd <dir>] [--json]
  forge quality context --files <a,b> [--text "<task text>"] [--cwd <dir>] [--session <id>] [--json]
`;

const VALID_DISPOSITIONS = new Set(['report-only', 'reverted', 'applied', 'none-needed']);
const VALUE_FLAGS = {
  '--group': 'group',
  '--tasks': 'tasks',
  '--range': 'range',
  '--reason': 'reason',
  '--text': 'text',
  '--cwd': 'worktreeCwd',
  '--worktree-path': 'worktreeCwd',
  '--workdir': 'worktreeCwd',
};

/**
 * Parse `forge quality` CLI arguments.
 * @param {string[]} argv
 */
export function parseQualityArgs(argv) {
  const opts = {
    subcommand: null,
    group: null,
    tasks: null,
    sessionId: null,
    range: null,
    disposition: null,
    reason: null,
    worktree: false,
    worktreeCwd: null,
    files: null,
    text: null,
    sessionScope: false,
    json: false,
    md: false,
    help: false,
  };

  let i = 0;
  if (argv[0] && !argv[0].startsWith('-')) {
    opts.subcommand = argv[0];
    i = 1;
  }

  for (; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--md') opts.md = true;
    else if (a === '--worktree') opts.worktree = true;
    else if (VALUE_FLAGS[a] && argv[i + 1]) opts[VALUE_FLAGS[a]] = argv[(i += 1)];
    else if (a === '--files' && argv[i + 1]) opts.files = argv[(i += 1)].split(',').map((f) => f.trim()).filter(Boolean);
    else if (a === '--disposition' && argv[i + 1]) {
      const val = argv[(i += 1)];
      if (!VALID_DISPOSITIONS.has(val)) throw new Error(`Invalid --disposition: ${val}`);
      opts.disposition = val;
    } else if (a === '--session') {
      const next = argv[i + 1];
      if (next && !next.startsWith('-')) {
        opts.sessionId = next;
        i += 1;
      } else {
        opts.sessionScope = true;
      }
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  return opts;
}

/**
 * Cleanup is report-only for a high-risk *group* (one holding a high-risk task
 * line, the same floor the group reviewer uses), not for every group of a
 * change whose plan mentions a risk word somewhere. The group's tasks.md number
 * comes from its `<nn>-<slug>` name; when that can't be matched, fall back to
 * the change-wide read (fail closed). A risky slug/pace signal names the whole
 * change, so it still applies to every group.
 * @param {{ highRisk: boolean, taskGroups: { number: number | null, highRiskTasks: number }[] }} facts
 * @param {Record<string, any>} session
 * @param {string} group
 */
export function groupIsHighRisk(facts, session, group) {
  if (isHighRiskText([session.paceSignal, session.slug].filter(Boolean).join(' '))) return true;
  const number = Number(String(group).match(/\d+/)?.[0]);
  const match = facts.taskGroups?.find((g) => g.number === number);
  return match ? match.highRiskTasks > 0 : facts.highRisk === true;
}

/**
 * Parse `a..b` or single base ref into `{ baseCommit, headCommit }`.
 * @param {string} range
 */
function splitRange(range) {
  const idx = range.indexOf('..');
  if (idx === -1) return { baseCommit: range, headCommit: 'HEAD' };
  const baseCommit = range.slice(0, idx);
  const headCommit = range.slice(idx + 2) || 'HEAD';
  return { baseCommit, headCommit };
}

function emitFormatted(report, opts, listItems = false) {
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else if (opts.md) {
    process.stdout.write(renderGroupQualityMarkdown(report));
  } else {
    process.stdout.write(`${renderGroupQualityOneLiner(report)}\n`);
    if (listItems) {
      for (const item of report.items ?? []) {
        process.stdout.write(`  [${item.bucket}] ${item.id} ${item.file}:${item.line} — ${item.detail}\n`);
      }
    }
  }
}

/**
 * `forge quality context`: code rules, hotspots and reuse candidates for an implementer brief.
 * @param {string} cwd
 * @param {ReturnType<typeof parseQualityArgs>} opts
 */
function runContext(cwd, opts) {
  if (!opts.files?.length) {
    process.stderr.write(`forge quality context: --files <a,b> is required
${USAGE}`);
    process.exit(1);
  }
  let session = null;
  if (opts.sessionId) session = loadSession(resolveSessionOrExit(opts.sessionId, { command: 'forge quality context', strict: false })).session;
  const qcfg = resolveQualityConfig({ cwd, session });
  const scanCwd = resolveQualityCwd(cwd, session, opts.worktreeCwd);
  const ctx = buildQualityContext({ cwd: scanCwd, files: opts.files, text: opts.text ?? '', thresholds: qcfg.thresholds, exclude: qcfg.exclude });
  process.stdout.write(opts.json ? `${JSON.stringify(ctx, null, 2)}
` : renderQualityContextMarkdown(ctx));
  process.exit(0);
}

function runCli() {
  let opts;
  try {
    opts = parseQualityArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : err}\n${USAGE}`);
    process.exit(1);
  }

  if (opts.help) {
    process.stdout.write(USAGE);
    process.exit(0);
  }

  const cwd = REPO_ROOT;

  if (opts.subcommand === 'context') runContext(cwd, opts);

  // 1. Session-less `--range <a>..<b>`
  if (opts.range && opts.subcommand !== 'assess') {
    const { baseCommit, headCommit } = splitRange(opts.range);
    const qcfg = resolveQualityConfig({ cwd });
    const scanCwd = resolveQualityCwd(cwd, null, opts.worktreeCwd);
    const report = assessRange({
      cwd: scanCwd,
      baseCommit,
      headCommit,
      includeWorktree: false,
      thresholds: qcfg.thresholds,
      exclude: qcfg.exclude,
    });
    if (!report.available) {
      process.stderr.write(`forge quality: ${report.reason}\n`);
      process.exit(1);
    }
    emitFormatted(report, opts, false);
    process.exit(0);
  }

  // 2. Implementer self-check `--worktree` (works with or without an active Forge session)
  if (opts.worktree) {
    let session = null;
    let sessionDir = null;
    try {
      const resolved = resolveSessionId(opts.sessionId);
      if (resolved?.id) {
        const loaded = loadSession(resolved.id);
        session = loaded.session;
        sessionDir = loaded.dir;
      }
    } catch {
      session = null;
      sessionDir = null;
    }
    const qcfg = resolveQualityConfig({ cwd, session });
    const report = assessWorktree({
      cwd,
      sessionDir,
      session,
      worktreeCwd: opts.worktreeCwd,
      thresholds: qcfg.thresholds,
      exclude: qcfg.exclude,
    });
    if (!report.available) {
      process.stderr.write(`forge quality: ${report.reason}\n`);
      process.exit(1);
    }
    emitFormatted(report, opts, true);
    process.exit(0);
  }

  // 3. Session summary (`forge quality summary` or `forge quality assess --session [<id>]`)
  if (
    opts.subcommand === 'summary' ||
    (opts.subcommand === 'assess' && !opts.group && (opts.sessionScope || opts.sessionId))
  ) {
    const sid = resolveSessionOrExit(opts.sessionId, { command: 'forge quality summary', strict: false });
    const { dir: sessionDir, session } = loadSession(sid);
    const qcfg = resolveQualityConfig({ cwd, session });
    const summary = summarizeSessionQuality({
      cwd,
      sessionDir,
      session,
      worktreeCwd: opts.worktreeCwd,
      wholeRepoDup: true,
      writeFiles: true,
      thresholds: qcfg.thresholds,
      exclude: qcfg.exclude,
    });
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    } else {
      process.stdout.write(renderSessionQualityMarkdown(summary));
    }
    process.exit(0);
  }

  // 4. Per-group assessment (`forge quality assess --group <name>`)
  if (opts.subcommand === 'assess' && opts.group) {
    const sid = resolveSessionOrExit(opts.sessionId, { command: 'forge quality assess', strict: false });
    const { dir: sessionDir, session } = loadSession(sid);
    const qcfg = resolveQualityConfig({ cwd, session });
    const checkpointMode = loadProjectConfig(cwd)?.git?.checkpoint ?? 'off';
    const highRisk = groupIsHighRisk(collectPlanFacts({ cwd, session }), session, opts.group);
    const autoReportOnlyReason =
      qcfg.cleanup !== 'auto'
        ? `quality.cleanup is ${qcfg.cleanup}`
        : checkpointMode === 'off'
          ? 'git.checkpoint is off (no rollback point)'
          : highRisk
            ? 'high-risk group (report-only for capable reviewer)'
            : null;
    if ((opts.disposition === 'report-only' || opts.disposition === 'reverted') && !(opts.reason && opts.reason.trim())) {
      process.stderr.write(`forge quality assess: --disposition ${opts.disposition} requires a non-empty --reason "<why>".\n`);
      process.exit(1);
    }
    if (opts.disposition === 'report-only' && !autoReportOnlyReason) {
      process.stderr.write(
        'forge quality assess: --disposition report-only is only allowed when cleanup policy is report-only ' +
          '(brisk/lite pace, quality.cleanup != auto, git.checkpoint = off, or high-risk group). ' +
          'Clean and re-assess, stamp --disposition reverted if cleanup broke tests, or waive honestly with ' +
          `\`forge group close --group ${opts.group} --quality-waived "<reason>"\`.\n`,
      );
      process.exit(1);
    }
    const explicitDisposition = opts.disposition
      ? {
          status: opts.disposition,
          ...(opts.reason ? { reason: opts.reason } : {}),
          ...(opts.disposition === 'applied' ? { appliedAt: new Date().toISOString() } : { at: new Date().toISOString() }),
        }
      : null;
    const { report } = assessGroup({
      cwd,
      sessionDir,
      session,
      group: opts.group,
      tasks: opts.tasks,
      range: opts.range ? splitRange(opts.range) : null,
      worktreeCwd: opts.worktreeCwd,
      thresholds: qcfg.thresholds,
      exclude: qcfg.exclude,
      disposition: explicitDisposition,
      autoReportOnlyReason,
    });
    emitFormatted(report, opts, false);
    process.exit(0);
  }

  process.stderr.write(USAGE);
  process.exit(1);
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) runCli();
