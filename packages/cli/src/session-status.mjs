#!/usr/bin/env node
/**
 * Print the active Forge session or a specific session by id.
 *
 * Usage:
 *   forge status
 *   forge status [--session <id>] [--brief]
 *
 * `--brief` prints a few lines (health, phase, tasks, pace, dispatches) instead
 * of the JSON object; without it the output is unchanged.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  FORGE_DIR,
  loadSession,
  resolveSessionId,
  REPO_ROOT,
} from './lib.mjs';
import { resolveEffectivePreferences } from './preferences.mjs';
import { sessionHealth } from './health.mjs';
import { KINDS, openFindings, staleOpenBugs } from './findings.mjs';
import { healSessionProgress } from './plan-progress.mjs';
import { provenFacts } from './proven.mjs';
import { dispatchBudgetState } from './metrics/dispatches.mjs';
import { renderShortSummary } from './short-summary.mjs';
import { resolveQualityConfig } from './quality-config.mjs';
import { listGroupQualityReports, renderGroupQualityOneLiner } from './quality-report.mjs';

const args = process.argv.slice(2);
let sessionId = null;
const brief = args.includes('--brief');
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--session' && args[i + 1]) {
    sessionId = args[i + 1];
    i += 1;
  }
}

// Resolved the same way `forge phase` resolves it. This is what an operator
// reads to find out which session they are on, so agreeing with a pointer the
// gate would refuse is the failure — before this, `status` and `phase done`
// could name different sessions and nothing on screen said so.
const resolvedSession = resolveSessionId(sessionId);
/** Reported alongside the answer, never instead of it. */
const ambiguity = resolvedSession.ambiguous
  ? {
      ambiguous: true,
      reason: `${resolvedSession.candidates?.length ?? 0} sessions are unfinished; this is the one .forge/active.json names`,
      candidates: (resolvedSession.candidates ?? []).map((c) => ({
        sessionId: c.id,
        slug: c.slug ?? null,
        phase: c.phase ?? null,
        unreadable: c.unreadable === true,
      })),
      note: 'forge phase done|finish|skipped, checkpoint, score --write, brief stamp and review-label will refuse until you pass --session',
    }
  : null;
if (!resolvedSession.id) {
  if (brief) {
    process.stdout.write(`${resolvedSession.problem ?? 'No active Forge session.'}\n`);
    process.exit(0);
  }
  process.stdout.write(
    JSON.stringify(
      resolvedSession.problem
        ? { status: 'ambiguous', message: resolvedSession.problem, ...(ambiguity ?? {}) }
        : { status: 'none', message: 'No active Forge session.' },
      null,
      2,
    ),
  );
  process.stdout.write('\n');
  process.exit(0);
}
sessionId = resolvedSession.id;

const { dir, session } = loadSession(sessionId);
healSessionProgress({ cwd: REPO_ROOT, sessionDir: dir, session });
const statusPath = path.join(dir, 'status.json');
const status = fs.existsSync(statusPath) ? JSON.parse(fs.readFileSync(statusPath, 'utf8')) : null;

const pace = resolveEffectivePreferences({
  forgeDir: FORGE_DIR,
  session,
  signalText: session.paceSignal || session.slug || '',
});

const health = sessionHealth({ cwd: REPO_ROOT, sessionDir: dir, session });

// Open findings are project-level, not session-level: they outlive the session
// that raised them, which is the entire point of the ledger.
const findings = openFindings(FORGE_DIR);
const findingsByKind = Object.fromEntries(KINDS.map((kind) => [kind, 0]));
for (const finding of findings) {
  if (KINDS.includes(finding.kind)) findingsByKind[finding.kind] += 1;
}
const openBugs = findings.filter((finding) => finding.kind === 'bug');
const reopenedFindings = findings
  .filter((finding) => finding.reopenCount >= 1)
  .map(({ id, reopenCount, text }) => ({ id, reopenCount, text }));
const staleFindings = staleOpenBugs(FORGE_DIR);
const dispatches = {
  // The running subagent count against budget.subagents, beside the figure
  // projected when the plan was recorded. Warning only — nothing is blocked.
  ...dispatchBudgetState({ sessionDir: dir, cwd: REPO_ROOT }),
  projected: session.dispatchProjected ?? null,
};
const qualityCfg = resolveQualityConfig({
  cwd: REPO_ROOT,
  forgeDir: FORGE_DIR,
  session,
  signalText: session.paceSignal || session.slug || '',
});
const quality = {
  ...qualityCfg,
  groups: listGroupQualityReports(dir).map(({ group, report }) => {
    const active = report?.after ?? report;
    return {
      group,
      verdict: active?.verdict ?? null,
      disposition: report?.disposition?.status ?? null,
      cleanupSlocSaved: report?.delta?.totalSlocSaved ?? 0,
      line: renderGroupQualityOneLiner(report),
    };
  }),
};

if (brief) {
  process.stdout.write(renderShortSummary({ health, session, dispatches, pace: pace.resolvedPace, ambiguity }));
  process.exit(0);
}

process.stdout.write(
  JSON.stringify(
    {
      status: 'ok',
      sessionId,
      // Reported alongside the answer, never instead of it: the operator gets a
      // session *and* is told it was a pointer's guess between several.
      ...(ambiguity ? { sessionAmbiguity: ambiguity } : {}),
      sessionPath: path.relative(REPO_ROOT, dir).replace(/\\/g, '/'),
      // Verdict first: a status dump that never says "this session is red and
      // nobody has touched it since yesterday" makes the operator derive it.
      health,
      // Executed facts only, then the model-authored files by name — so a
      // resume reads what a tool proved apart from what an agent wrote.
      proven: provenFacts({ cwd: REPO_ROOT, sessionDir: dir, session }),
      dispatches,
      openFindings: {
        count: openBugs.length,
        byKind: findingsByKind,
        latest: openBugs.slice(-5).map((f) => ({ id: f.id, severity: f.severity, text: f.text, change: f.change })),
      },
      reopenedFindings,
      staleFindings,
      session,
      progress: status,
      pace: {
        requested: pace.requestedPace,
        resolved: pace.resolvedPace,
        reason: pace.paceReason,
        source: pace.source,
        effective: pace.effective,
      },
      quality,
      integrity: pace.integrity,
    },
    null,
    2,
  ),
);
process.stdout.write('\n');
