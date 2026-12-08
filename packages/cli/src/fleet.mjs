#!/usr/bin/env node
/**
 * Fleet control terminal — see and command every forge session on this
 * machine, across projects and engines.
 *
 * Usage:
 *   forge fleet list [--json]
 *   forge fleet report [--json]     cross-project trend from the durable ledgers
 *   forge fleet watch [--interval <sec>] [--all]
 *   forge fleet view <session> [--transcript [N]]
 *   forge fleet send <session>|--all <message...>
 *   forge fleet backfill [--force]  measure quality for sessions that predate the group gate
 *
 * <session> matches by sessionId, slug, or project name; must be unique.
 * watch shows only sessions still under way — neither `done` nor `skipped`,
 * session dir present; --all includes the finished and missing ones. list
 * always shows everything.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  PHASE_ORDER,
  isTerminalPhase,
  listFleet,
  newestTranscript,
  peekInbox,
  queueMessage,
  sessionDirFor,
  syncProjectSessions,
  watchEntries,
} from './lib/fleet.mjs';
import { healthCell, sessionHealth } from './health.mjs';
import { buildFleetReport, formatFleetReport } from './fleet-report.mjs';
import {
  listGroupQualityReports,
  renderGroupQualityOneLiner,
  sessionQualityRollup,
  summarizeSessionQuality,
} from './quality-report.mjs';
import { resolveQualityConfig } from './quality-config.mjs';

function usage() {
  process.stderr.write(
    `Usage:
  forge fleet list [--json]
  forge fleet report [--json]
  forge fleet watch [--interval <sec>] [--all]
  forge fleet view <session> [--transcript [N]]
  forge fleet send <session>|--all <message...>
  forge fleet sync
  forge fleet backfill [--force]
`,
  );
  process.exit(1);
}

function relTime(iso) {
  const ms = Date.now() - new Date(iso).getTime();
  if (Number.isNaN(ms)) return '?';
  const min = Math.floor(ms / 60000);
  if (min < 1) return 'now';
  if (min < 60) return `${min}m`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

function phaseBar(phase) {
  const idx = PHASE_ORDER.indexOf(phase);
  if (phase === 'skipped') return 'skipped';
  if (idx < 0) return phase;
  const total = PHASE_ORDER.length - 1; // done = full bar
  return `${'█'.repeat(idx)}${'░'.repeat(total - idx)} ${phase}`;
}

function tasksCell(entry) {
  const total = Number(entry.tasksTotal) || 0;
  if (total === 0) return '—';
  const complete = Number(entry.tasksComplete) || 0;
  const width = 8;
  const filled = Math.round((complete / total) * width);
  return `${'█'.repeat(filled)}${'░'.repeat(width - filled)} ${complete}/${total}`;
}

/** `+412`, `+3.9k`, `−120`. */
function signedK(n) {
  const abs = Math.abs(n);
  const body = abs >= 1000 ? `${(abs / 1000).toFixed(1)}k` : String(abs);
  return `${n < 0 ? '−' : '+'}${body}`;
}

/** Read-only quality rollup for a row; null when nothing measured yet. */
function qualityFor(entry) {
  if (entry.missing) return null;
  try {
    return sessionQualityRollup(sessionDirFor(entry));
  } catch {
    return null;
  }
}

/** CODE, TESTS, CX, QUALITY cells. CODE/TESTS = net SLOC of prod and test files. */
function qualityCells(q) {
  if (!q) return { code: '—', tests: '—', cx: '—', quality: '—' };
  // Whole session: worst verdict and total act items, then how they were handled.
  const parts = [`${q.verdict === 'clean' ? 'ok' : q.verdict}${q.actCount > 0 ? ` ${q.actCount}` : ''}`];
  if (q.pending.length > 0) parts.push('fix…');
  for (const [status, label] of [
    ['report-only', 'rpt-only'],
    ['waived', 'waived'],
    ['reverted', 'reverted'],
  ]) {
    if (q.actDispositions[status]) parts.push(label);
  }
  if (q.cleanupSlocSaved > 0) parts.push(`−${q.cleanupSlocSaved}`);
  const quality = parts.join(' · ');
  return {
    code: signedK(q.prodNetSloc),
    tests: signedK(q.testNetSloc),
    cx: `${signedK(q.deltaCyclomatic)}/m${q.maxCyclomatic}`,
    quality,
  };
}

/** `group-02 act — 4× worsened function, 2× duplicate intra diff (cleanup pending)` */
function pendingNote(p) {
  const kinds = Object.entries(p.kinds)
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `${n}× ${k.replace(/_/g, ' ')}`)
    .join(', ');
  return `${p.group} act — ${kinds} (cleanup pending)`;
}

function pad(str, len) {
  const s = String(str ?? '');
  return s.length >= len ? s.slice(0, len) : s + ' '.repeat(len - s.length);
}

/**
 * Health per entry, read from that project's session dir. A row showing a
 * healthy-looking `27/32` while its e2e run is red and nobody has touched it
 * for 14 hours is the failure this column exists to prevent.
 */
function healthFor(entry) {
  if (entry.missing) return { state: 'unknown', line: 'missing' };
  try {
    const sessionDir = sessionDirFor(entry);
    const session = JSON.parse(fs.readFileSync(path.join(sessionDir, 'session.json'), 'utf8'));
    return sessionHealth({ cwd: entry.project, sessionDir, session });
  } catch {
    return { state: 'unknown', line: 'unknown' };
  }
}

function renderTable(entries) {
  if (entries.length === 0) return 'No fleet sessions. Start one with `forge new <slug>`.\n';
  const engineWidth = entries.reduce((width, e) => Math.max(width, String(e.engine ?? '').length), 7);
  const header = `${pad('PROJECT', 18)} ${pad('SESSION', 26)} ${pad('ENGINE', engineWidth)} ${pad('PHASE', 18)} ${pad('TASKS', 16)} ${pad('HEALTH', 6)} ${pad('PACE', 9)} ${pad('CODE', 6)} ${pad('TESTS', 6)} ${pad('CX', 11)} ${pad('QUALITY', 22)} ${pad('AGE', 4)} MSGS`;
  const lines = [header, '-'.repeat(header.length)];
  /** @type {string[]} */
  const notes = [];
  for (const e of entries) {
    const pending = e.missing ? 0 : peekInbox(sessionDirFor(e)).length;
    const health = healthFor(e);
    if (health.state === 'red' || health.state === 'stale') {
      notes.push(`${e.projectName}/${e.slug}: ${health.line}`);
    }
    const q = qualityFor(e);
    // A finished session has nothing left to clean up.
    if (q && (e.missing || isTerminalPhase(e.phase))) q.pending = [];
    const qc = qualityCells(q);
    for (const p of q?.pending ?? []) notes.push(`${e.projectName}/${e.slug}: ${pendingNote(p)}`);
    lines.push(
      `${pad(e.projectName, 18)} ${pad(e.slug, 26)} ${pad(e.engine ?? '—', engineWidth)} ${pad(
        e.missing ? 'missing' : phaseBar(e.phase),
        18,
      )} ${pad(tasksCell(e), 16)} ${pad(healthCell(health.state), 6)} ${pad(e.pace ?? '—', 9)} ${pad(qc.code, 6)} ${pad(qc.tests, 6)} ${pad(qc.cx, 11)} ${pad(qc.quality, 22)} ${pad(relTime(e.lastSeen ?? e.updatedAt), 4)} ${
        pending > 0 ? `✉ ${pending}` : ''
      }`,
    );
  }
  // The column says which row; the notes say why, without a second command.
  if (notes.length) lines.push('', ...notes.map((n) => `  ! ${n}`));
  return `${lines.join('\n')}\n`;
}

/** Resolve a user-supplied needle to exactly one fleet entry. */
function findEntry(needle) {
  const entries = listFleet();
  const matches = entries.filter(
    (e) =>
      e.sessionId === needle ||
      e.sessionId.includes(needle) ||
      e.slug === needle ||
      e.projectName === needle,
  );
  if (matches.length === 1) return matches[0];
  if (matches.length === 0) {
    process.stderr.write(`No fleet session matches "${needle}". Try: forge fleet list\n`);
  } else {
    process.stderr.write(
      `Ambiguous "${needle}" — matches:\n${matches
        .map((m) => `  ${m.sessionId} (${m.projectName})`)
        .join('\n')}\n`,
    );
  }
  process.exit(1);
}

function cmdList(args) {
  const entries = listFleet();
  if (args.includes('--json')) {
    process.stdout.write(`${JSON.stringify(entries, null, 2)}\n`);
  } else {
    process.stdout.write(renderTable(entries));
  }
}

function cmdReport(args) {
  const report = buildFleetReport(listFleet());
  if (args.includes('--json')) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }
  process.stdout.write(formatFleetReport(report));
}

function cmdWatch(args) {
  const i = args.indexOf('--interval');
  const interval = Math.max(1, Number(i >= 0 ? args[i + 1] : 3) || 3) * 1000;
  const all = args.includes('--all');
  // No full-screen clear per tick (that blinks): home the cursor, overwrite each
  // line in place (\x1b[K trims leftovers), clear only below the frame, and send
  // it as one write. Cursor hidden while watching, restored on exit.
  const frame = (text) =>
    `\x1b[H${text
      .replace(/\n$/, '')
      .split('\n')
      .map((line) => `${line}\x1b[K`)
      .join('\n')}\n\x1b[J`;
  const render = () => {
    const entries = watchEntries(listFleet(), all);
    process.stdout.write(
      frame(
        `forge fleet — ${new Date().toLocaleTimeString()} (Ctrl+C to exit${all ? '' : ', --all for finished/missing'})\n\n${renderTable(entries)}`,
      ),
    );
  };
  const restore = () => process.stdout.write('\x1b[?25h');
  process.on('exit', restore);
  process.on('SIGINT', () => process.exit(0));
  process.stdout.write('\x1b[?25l\x1b[2J');
  render();
  setInterval(render, interval);
}

/**
 * ponytail: transcript view is best-effort — newest jsonl in the project's
 * Claude dir, not a verified session link. Upgrade path: SessionStart hook
 * records claudeSessionId in the registry entry.
 */
function tailTranscript(entry, count) {
  const file = newestTranscript(entry.project);
  if (!file) {
    process.stdout.write('No Claude Code transcript found for this project.\n');
    return;
  }
  process.stdout.write(`Transcript (newest in project): ${file}\n\n`);
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  const turns = [];
  for (const line of lines) {
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (rec.type !== 'user' && rec.type !== 'assistant') continue;
    const content = rec.message?.content;
    let text = '';
    if (typeof content === 'string') text = content;
    else if (Array.isArray(content)) {
      text = content
        .map((c) => (c.type === 'text' ? c.text : c.type === 'tool_use' ? `[tool: ${c.name}]` : ''))
        .filter(Boolean)
        .join(' ');
    }
    text = text.replace(/\s+/g, ' ').trim();
    if (text) turns.push(`${rec.type === 'user' ? '>' : '<'} ${text.slice(0, 300)}`);
  }
  process.stdout.write(`${turns.slice(-count).join('\n\n')}\n`);
}

function cmdView(args) {
  if (!args[0]) usage();
  const entry = findEntry(args[0]);
  const ti = args.indexOf('--transcript');
  const sessionDir = sessionDirFor(entry);

  process.stdout.write(`${entry.projectName} · ${entry.slug}\n`);
  process.stdout.write(`  Session:  ${entry.sessionId}\n`);
  process.stdout.write(`  Project:  ${entry.project}\n`);
  process.stdout.write(`  Engine:   ${entry.engine ?? 'unknown'}\n`);
  process.stdout.write(`  Phase:    ${phaseBar(entry.phase)}\n`);
  process.stdout.write(`  Tasks:    ${tasksCell(entry)}\n`);
  process.stdout.write(`  Pace:     ${entry.pace ?? '—'}\n`);
  process.stdout.write(`  Change:   ${entry.openspecChange ?? '—'} (${entry.planType ?? 'pending'})\n`);
  const rel = relTime(entry.updatedAt);
  process.stdout.write(`  Updated:  ${entry.updatedAt}${rel === 'now' ? '' : ` (${rel} ago)`}\n`);

  const pending = entry.missing ? [] : peekInbox(sessionDir);
  if (pending.length > 0) {
    process.stdout.write(`\n  Pending fleet messages (${pending.length}):\n`);
    for (const m of pending) process.stdout.write(`    • ${m.text.split('\n')[0]}\n`);
  }
  if (!entry.missing) {
    const groups = listGroupQualityReports(sessionDir);
    const q = qualityFor(entry);
    if (q) {
      const c = qualityCells(q);
      process.stdout.write(`  Quality:  ${c.quality} · code ${c.code} / tests ${c.tests} SLOC · Δcyclomatic ${c.cx} · ${q.duplicatedLines} duplicated lines${q.source === 'summary' ? ' (session snapshot)' : ''}\n`);
      for (const { group, report } of groups) process.stdout.write(`    ${group}: ${renderGroupQualityOneLiner(report)}\n`);
      const cc = (w) => w.cyclomatic ?? w.afterCyclomatic ?? 0;
      const byFn = new Map();
      for (const w of q.worst) {
        const key = `${w.file}#${w.name}`; // same function seen by several groups
        if (!byFn.has(key) || cc(w) > cc(byFn.get(key))) byFn.set(key, w);
      }
      const worst = [...byFn.values()].sort((a, b) => cc(b) - cc(a)).slice(0, 3);
      if (worst.length) {
        process.stdout.write('    most complex:\n');
        for (const w of worst) process.stdout.write(`      ${w.file}:${w.line} ${w.name} (cyclomatic ${cc(w)})\n`);
      }
      if (!q.maxFunction && q.maxCyclomatic > (worst[0] ? cc(worst[0]) : 0)) {
        process.stdout.write(`      (max ${q.maxCyclomatic} is in a function this older report doesn't name)\n`);
      }
    }
  }
  const evidence = path.join(sessionDir, 'verify-evidence.md');
  if (fs.existsSync(evidence)) process.stdout.write(`  Evidence: ${evidence}\n`);

  if (ti >= 0) {
    const count = Number(args[ti + 1]) || 20;
    process.stdout.write('\n');
    tailTranscript(entry, count);
  }
}

function cmdSend(args) {
  const all = args[0] === '--all';
  const message = (all ? args.slice(1) : args.slice(1)).join(' ').trim();
  if (!args[0] || !message) usage();

  const targets = all ? listFleet().filter((e) => !e.missing) : [findEntry(args[0])];
  for (const entry of targets) {
    const file = queueMessage(sessionDirFor(entry), message);
    process.stdout.write(
      `Queued for ${entry.projectName}/${entry.slug} → delivered on its next turn (${file})\n`,
    );
  }
  if (targets.length === 0) process.stdout.write('No reachable fleet sessions.\n');
}

function cmdSync() {
  const result = syncProjectSessions(process.cwd());
  process.stdout.write(
    `Fleet sync: ${result.registered}/${result.total} registered` +
      (result.failed ? `, ${result.failed} failed` : '') +
      (result.pending ? `, ${result.pending} still pending` : '') +
      '\n',
  );
  if (result.failed > 0 || result.pending > 0) process.exitCode = 1;
}

/**
 * Where a finished session's work ends: the recorded range head, else its last
 * checkpoint, else the last commit before it was last updated. Null = nothing
 * committed inside the session.
 * ponytail: the time fallback can pull in commits from parallel work in the same
 * window; sessions done since commitRange was recorded don't need it.
 */
function sessionEndCommit(project, session) {
  const base = session.baseCommit;
  const recorded = session.commitRange?.head;
  if (recorded && recorded !== base) return recorded;
  const checkpoint = session.checkpoints?.at(-1)?.sha;
  if (checkpoint && checkpoint !== base) return checkpoint;
  if (!session.updatedAt) return null;
  const r = spawnSync('git', ['rev-list', '-1', `--before=${session.updatedAt}`, 'HEAD'], { cwd: project, encoding: 'utf8' });
  const sha = r.status === 0 ? r.stdout.trim() : '';
  return sha && sha !== base ? sha : null;
}

/**
 * Write `quality-summary.json` for finished sessions with no group reports (they
 * predate the group gate), pinned to the session's own commit range so later
 * commits don't leak in. In-flight sessions are left to their group reports.
 */
function cmdBackfill(args) {
  const force = args.includes('--force');
  const counts = { written: 0, skipped: 0, failed: 0 };
  for (const entry of listFleet()) {
    if (entry.missing) {
      counts.skipped += 1;
      continue;
    }
    const sessionDir = sessionDirFor(entry);
    const label = `${entry.projectName}/${entry.slug}`;
    const hasGroups = listGroupQualityReports(sessionDir).length > 0;
    if (hasGroups || (!force && fs.existsSync(path.join(sessionDir, 'quality-summary.json')))) {
      counts.skipped += 1;
      continue;
    }
    try {
      const session = JSON.parse(fs.readFileSync(path.join(sessionDir, 'session.json'), 'utf8'));
      let why = null;
      let headCommit = null;
      if (session.phase === 'skipped') why = 'skipped session';
      else if (session.phase !== 'done') why = 'still running — group reports will fill in';
      else if (!session.baseCommit) why = 'no recorded base commit';
      else if (!(headCommit = sessionEndCommit(entry.project, session))) why = 'no commits inside the session';
      if (why) {
        process.stdout.write(`  - ${label}: ${why}\n`);
        counts.skipped += 1;
        continue;
      }
      const qcfg = resolveQualityConfig({ cwd: entry.project, forgeDir: path.resolve(sessionDir, '..', '..'), session, warn: () => {} });
      const summary = summarizeSessionQuality({
        cwd: entry.project,
        sessionDir,
        session,
        headCommit,
        writeFiles: true,
        thresholds: qcfg.thresholds,
        exclude: qcfg.exclude,
      });
      if (!summary.available) throw new Error(summary.reason);
      const c = qualityCells(sessionQualityRollup(sessionDir));
      process.stdout.write(`  ✓ ${label}: code ${c.code} / tests ${c.tests} SLOC, ${c.cx}, ${c.quality}\n`);
      counts.written += 1;
    } catch (err) {
      process.stdout.write(`  ✗ ${label}: ${err instanceof Error ? err.message : String(err)}\n`);
      counts.failed += 1;
    }
  }
  process.stdout.write(`Backfill: ${counts.written} measured, ${counts.skipped} skipped, ${counts.failed} failed\n`);
  if (counts.failed > 0) process.exitCode = 1;
}

const [cmd, ...rest] = process.argv.slice(2);
switch (cmd) {
  case 'list':
    cmdList(rest);
    break;
  case 'report':
    cmdReport(rest);
    break;
  case 'watch':
    cmdWatch(rest);
    break;
  case 'view':
    cmdView(rest);
    break;
  case 'send':
    cmdSend(rest);
    break;
  case 'sync':
    cmdSync();
    break;
  case 'backfill':
    cmdBackfill(rest);
    break;
  default:
    usage();
}
