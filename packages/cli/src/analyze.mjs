/**
 * Read the durable ledgers back as numbers.
 *
 * Forge writes three things that outlive a session: `sessions.jsonl` (one
 * digest line per finished session), `scorecards.jsonl` (how disciplined it
 * was) and, while the session directory still exists, the full `metrics.json`.
 * This module joins them into one answer to "how are the workflow and the
 * models actually doing".
 *
 * TWO TIERS OF EVIDENCE, and the difference is the point. A digest survives
 * `forge cleanup` and carries totals plus compact `byModel` / `byPhase`
 * splits (when the session finished after that schema landed). The live
 * `metrics.json` is preferred when still on disk — freshest, and it still
 * holds tool tables and error counts the digest does not. When only the
 * digest remains, its splits fill per-model and per-phase request/token
 * rows. Sessions that predate digest splits still contribute model *names*
 * and grades from the digest, with `detailed` counting only sessions that
 * actually contributed a split. A row claiming fewer tokens than were really
 * spent is far worse than one that admits how much of its history it can
 * still see.
 *
 * COVERAGE IS STATED FIRST for the same reason. A project six of whose nine
 * sessions predate telemetry has a real answer and a partial one, and the
 * partial one is dangerous only if it is read as complete.
 *
 * Deterministic and read-only by contract: no timestamps in the output, no
 * files touched, same ledgers in → same object out. `/forge:analyze` owns the
 * narrative report and consumes this; two writers would compete for it.
 */

import fs from 'node:fs';
import path from 'node:path';

import { analyzeQuality, formatQualityLines } from './analyze-quality.mjs';
import { readLedger } from './ledger.mjs';

const TOKEN_FIELDS = ['input', 'output', 'cacheRead', 'cacheCreate'];

/** @param {unknown} value */
function num(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/**
 * The total side of a digest's `"<complete>/<total>"` tasks field.
 *
 * @param {unknown} tasks
 */
function taskTotal(tasks) {
  const m = typeof tasks === 'string' ? /^\d+\/(\d+)$/.exec(tasks) : null;
  return m ? Number(m[1]) : 0;
}

/**
 * A session's full metrics document, if its directory outlived it.
 *
 * @param {string} forgeDir
 * @param {unknown} sessionId
 * @returns {Record<string, any> | null}
 */
function readSessionDoc(forgeDir, sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return null;
  try {
    const doc = JSON.parse(
      fs.readFileSync(path.join(forgeDir, 'sessions', sessionId, 'metrics.json'), 'utf8'),
    );
    return doc && typeof doc === 'object' ? doc : null;
  } catch {
    return null; // pruned, unreadable or corrupt — the digest still stands
  }
}

/**
 * Order a history newest-first, deterministically.
 *
 * `endedAt` is the natural key but is null on sessions that never finished and
 * absent on old lines, so `startedAt` is the fallback and `sessionId` — which
 * begins with a compact UTC stamp — is the final tie-break. Two runs over the
 * same ledger must not disagree about the order.
 *
 * @param {Record<string, any>} entry
 */
function orderKey(entry) {
  const at = Date.parse(entry?.endedAt ?? entry?.startedAt ?? '');
  return Number.isNaN(at) ? -Infinity : at;
}

/**
 * `since` as epoch milliseconds, or null when it cannot be used as a filter.
 *
 * An unusable value is ignored rather than fatal: this command is read-only
 * and its worst failure should be showing too much, not refusing to run.
 *
 * @param {unknown} since
 */
function sinceMs(since) {
  if (typeof since !== 'string' || !since.trim()) return null;
  const ms = Date.parse(since);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Aggregate the ledgers into one deterministic analysis.
 *
 * @param {{ cwd?: string, limit?: number, since?: string }} [options]
 * @returns {Record<string, any>}
 */
export const SLOW_VERIFY_RUN_MS = 10 * 60 * 1000;

/**
 * Read `verify-runs.jsonl` for one session and return numeric `durationMs`
 * entries from full tier-3 runs. Missing or corrupt files yield `[]`.
 * @param {string} forgeDir
 * @param {string} sessionId
 * @returns {number[]}
 */
function readFullVerifyDurations(forgeDir, sessionId) {
  if (!sessionId) return [];
  const p = path.join(forgeDir, 'sessions', sessionId, 'verify-runs.jsonl');
  if (!fs.existsSync(p)) return [];
  const durations = [];
  for (const row of readLedger(p)) {
    if (
      row &&
      (row.scope === 'full' || row.scope === undefined) &&
      typeof row.durationMs === 'number' &&
      Number.isFinite(row.durationMs) &&
      row.durationMs >= 0
    ) {
      durations.push(row.durationMs);
    }
  }
  return durations;
}

/** @param {number[]} values */
function medianOf(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

export function buildAnalysis(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const forgeDir = path.join(opts.cwd ?? process.cwd(), '.forge');

  /** @type {Map<string, Record<string, any>>} */
  const cards = new Map();
  for (const card of readLedger(path.join(forgeDir, 'scorecards.jsonl'))) {
    if (typeof card?.sessionId === 'string') cards.set(card.sessionId, card);
  }

  let digests = readLedger(path.join(forgeDir, 'sessions.jsonl')).filter(
    (entry) => entry && typeof entry === 'object',
  );
  digests.sort((a, b) => orderKey(b) - orderKey(a) || String(b.sessionId).localeCompare(String(a.sessionId)));

  const from = sinceMs(opts.since);
  if (from !== null) digests = digests.filter((entry) => orderKey(entry) >= from);
  const limit = Number.isFinite(opts.limit) && opts.limit > 0 ? Math.floor(opts.limit) : null;
  if (limit !== null) digests = digests.slice(0, limit);

  /** @type {Record<string, any>} */
  const byModel = Object.create(null);
  /** @type {Record<string, any>} */
  const byPhase = Object.create(null);
  /** @type {Record<string, any>} */
  const byPace = Object.create(null);
  /** @type {Record<string, number>} */
  const grades = Object.create(null);
  const dispatches = { total: 0, allowed: 0, rewritten: 0, denied: 0, skipped: 0, sessions: 0 };
  const totals = { requests: 0, outputTokens: 0, totalTokens: 0, subagents: 0 };
  /** @type {Record<string, any>[]} */
  const sessions = [];
  let toolResults = 0;
  let errorResults = 0;
  let measured = 0;
  let predatesTelemetry = 0;
  let collectionFailed = 0;
  // Brainstorm-hardening signals (design decision 4): spec churn after
  // approval, and how thorough brainstorming's assumptions capture is.
  let specChurnSessions = 0;
  let assumptionsSum = 0;
  let assumptionsSessions = 0;
  /** @type {number[]} */
  const fullVerifyDurations = [];

  for (const entry of digests) {
    const card = cards.get(entry.sessionId) ?? null;
    const compact = entry.metrics && typeof entry.metrics === 'object' ? entry.metrics : null;
    const hasMetrics = compact?.available === true;
    if (hasMetrics) measured += 1;
    else if (compact?.available === false) collectionFailed += 1;
    else predatesTelemetry += 1;
    const doc = readSessionDoc(forgeDir, entry.sessionId);
    fullVerifyDurations.push(...readFullVerifyDurations(forgeDir, entry.sessionId));
    const grade = entry.grade ?? card?.grade ?? null;

    if (hasMetrics) {
      totals.requests += num(compact.requests);
      totals.outputTokens += num(compact.outputTokens);
      totals.totalTokens += num(compact.totalTokens);
      totals.subagents += num(compact.subagents);
    }
    if (typeof grade === 'string' && grade) grades[grade] = (grades[grade] ?? 0) + 1;

    // I3-R (final review round 2, `recalibrate-triage-and-review`): a prior
    // pass here gated on `entry.phase !== 'skipped'`, reasoning that
    // `'skipped'` meant the plan-time exit ramp (D2). It does not — `phase:
    // 'skipped'` is written by every `forge phase skipped` transition, and
    // `/forge:skip` on a session already mid-work goes through that exact
    // command (`skills/forge/SKILL.md`, `templates/project/claude/commands/
    // forge-skip.md`). That excluded real sessions with real tasks and real
    // independent reviews from a table whose spec says it SHALL report them.
    //
    // The precise signal is `exitReason`: `set-phase.mjs`'s
    // `recordExitReason` only ever sets it on the `skipped` transition when
    // `--exit-reason` is passed, and the only documented producer of that
    // flag is `forge exit-check`'s printed suggestion — fired at plan time,
    // before any task ceremony has run, never by a mid-session
    // `/forge:skip`. `forge new` resolves a pace onto the session
    // immediately, so an exit-ramp row does NOT carry `pace: null` — it
    // carries a real, already-resolved pace alongside `tasks: "0/0"` (the
    // live forgekit ledger has zero `pace: null` rows in 44). That session
    // never reached review ceremony at the pace it resolved, so folding it
    // in would inflate the `sessions` column for a pace it never ran at —
    // the one column `baseline-yield.md` (which predates the exit ramp, and
    // has no such rows) cannot be compared against. Exclude rows that carry
    // `exitReason` here, not rows that merely carry `phase: "skipped"`.
    //
    // Nothing enforces that an `exitReason` row's tasks stay at `0/0` —
    // `--exit-reason` and `--tasks-total`/`--tasks-complete` are independent
    // flags on the same command — but the one documented call site never
    // pairs them, so in the flow the product drives this never happens. If a
    // hand-built invocation ever did combine them, excluding by `exitReason`
    // is still correct: the field means "this session never reached review
    // ceremony at this pace", which holds regardless of what task counts got
    // attached to the same transition. The `pace: null` check below is kept
    // as defensive, null-safe handling — it guards a shape a hand-edited or
    // pre-digest-schema ledger line could carry, not one the product emits.
    if (entry.exitReason == null && typeof entry.pace === 'string' && entry.pace) {
      const row = (byPace[entry.pace] ??= {
        sessions: 0,
        tasks: 0,
        independentReviews: 0,
        rejections: 0,
      });
      // Deliberately independent of `hasMetrics`: `reviews.*` is Forge's own
      // recorded stamp, not harvested host telemetry. A session whose
      // metrics collection failed can still have reviewed and rejected work,
      // and `subagentsDispatched` — the harvested figure — must never stand
      // in here: it is `null` or an indistinguishable harvested `0` for a
      // meaningful slice of real ledgers (see baseline-yield.md).
      row.sessions += 1;
      row.tasks += taskTotal(entry.tasks);
      row.independentReviews += num(entry.reviews?.independent);
      row.rejections += num(entry.reviews?.rejections);
    }

    // Prefer live metrics.json splits; else digest compact byModel/byPhase.
    // Name-only historical digests still contribute sessions/grades only.
    const live = doc?.available === true;
    const modelSplit = live
      ? doc.byModel && typeof doc.byModel === 'object'
        ? doc.byModel
        : null
      : compact?.byModel && typeof compact.byModel === 'object'
        ? compact.byModel
        : null;
    const phaseSplit = live
      ? doc.byPhase && typeof doc.byPhase === 'object'
        ? doc.byPhase
        : null
      : compact?.byPhase && typeof compact.byPhase === 'object'
        ? compact.byPhase
        : null;
    const named = modelSplit
      ? Object.keys(modelSplit)
      : Array.isArray(compact?.models)
        ? compact.models
        : [];
    for (const model of named) {
      if (typeof model !== 'string' || !model || model === '<synthetic>') continue;
      const row = (byModel[model] ??= {
        sessions: 0,
        detailed: 0,
        requests: 0,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheCreate: 0,
        toolResults: 0,
        errorResults: 0,
        sessionErrorRate: 0,
        grades: [],
      });
      row.sessions += 1;
      if (typeof grade === 'string' && grade) row.grades.push(grade);
      if (!modelSplit) continue;
      row.detailed += 1;
      const cell = modelSplit[model] ?? {};
      row.requests += num(cell.requests);
      for (const field of TOKEN_FIELDS) row[field] += num(cell[field]);
      // The host does not attribute a tool result to a model, so a model's
      // error rate can only be the rate of the sessions it ran in. Named
      // `sessionErrorRate` so nobody reads it as anything sharper. Only a
      // live document carries the raw tool/error counts.
      if (live) {
        row.toolResults += num(doc.errors?.toolResults);
        row.errorResults += num(doc.errors?.errorResults);
      }
    }

    if (phaseSplit) {
      for (const [phase, cell] of Object.entries(phaseSplit)) {
        const row = (byPhase[phase] ??= {
          sessions: 0,
          requests: 0,
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheCreate: 0,
        });
        row.sessions += 1;
        row.requests += num(cell?.requests);
        for (const field of TOKEN_FIELDS) row[field] += num(cell?.[field]);
      }
    }
    if (live) {
      toolResults += num(doc.errors?.toolResults);
      errorResults += num(doc.errors?.errorResults);
    }

    // Prefer the document, fall back to the digest's own copy — which is the
    // only one left once `forge cleanup` has run.
    const table = (live ? doc.dispatches : null) ?? entry.dispatches ?? null;
    if (table && typeof table === 'object') {
      dispatches.sessions += 1;
      for (const key of ['total', 'allowed', 'rewritten', 'denied', 'skipped']) {
        dispatches[key] += num(table[key]);
      }
    }

    const briefRestampsAfterImplement = entry.briefRestampsAfterImplement ?? null;
    if (typeof briefRestampsAfterImplement === 'number' && briefRestampsAfterImplement > 0) {
      specChurnSessions += 1;
    }
    const brainstorm =
      entry.brainstorm && typeof entry.brainstorm === 'object'
        ? entry.brainstorm
        : { notes: null, assumptions: 0, adrCandidates: 0 };
    if (brainstorm.notes === true) {
      assumptionsSum += num(brainstorm.assumptions);
      assumptionsSessions += 1;
    }

    sessions.push({
      sessionId: entry.sessionId ?? null,
      slug: entry.slug ?? null,
      change: entry.change ?? null,
      phase: entry.phase ?? null,
      pace: entry.pace ?? null,
      tasks: entry.tasks ?? null,
      score: entry.score ?? card?.score ?? null,
      grade,
      health: entry.health ?? null,
      durationHours: entry.durationHours ?? null,
      endedAt: entry.endedAt ?? null,
      hasMetrics,
      detailed: live,
      requests: hasMetrics ? num(compact.requests) : null,
      outputTokens: hasMetrics ? num(compact.outputTokens) : null,
      totalTokens: hasMetrics ? num(compact.totalTokens) : null,
      errorRate: hasMetrics ? num(compact.errorRate) : null,
      subagents: entry.subagentsDispatched ?? (hasMetrics ? num(compact.subagents) : null),
      models: Array.isArray(compact?.models) ? compact.models : [],
      dispatchesSkipped: entry.dispatchesSkipped ?? (table ? num(table.skipped) : null),
      briefStamps: entry.briefStamps ?? null,
      briefRestampsAfterImplement,
      brainstorm,
    });
  }

  for (const row of Object.values(byModel)) {
    row.sessionErrorRate = row.toolResults > 0 ? row.errorResults / row.toolResults : 0;
    row.grades.sort();
  }

  /** @type {Record<string, any>} */
  const reviewYield = Object.create(null);
  for (const pace of Object.keys(byPace).sort()) {
    const row = byPace[pace];
    reviewYield[pace] = {
      ...row,
      reviewsPerTask: row.tasks > 0 ? row.independentReviews / row.tasks : 0,
      rejectionsPer100Tasks: row.tasks > 0 ? (row.rejections / row.tasks) * 100 : 0,
    };
  }

  return {
    coverage: {
      sessionsTotal: digests.length,
      measured,
      predatesTelemetry,
      collectionFailed,
      sessionsWithMetrics: measured,
      ratio: digests.length > 0 ? measured / digests.length : 0,
    },
    filters: { since: opts.since ?? null, limit: limit ?? null },
    totals: {
      ...totals,
      errorRate: toolResults > 0 ? errorResults / toolResults : 0,
      specChurnSessions,
      meanAssumptions: assumptionsSessions > 0 ? assumptionsSum / assumptionsSessions : null,
    },
    sessions,
    byModel,
    byPhase,
    reviewYield,
    quality: analyzeQuality(digests),
    dispatches: {
      ...dispatches,
      skipRate: dispatches.total > 0 ? dispatches.skipped / dispatches.total : 0,
    },
    verifyRuns: {
      fullCount: fullVerifyDurations.length,
      medianDurationMs: medianOf(fullVerifyDurations),
      maxDurationMs: fullVerifyDurations.length > 0 ? Math.max(...fullVerifyDurations) : null,
      slowRuns: fullVerifyDurations.filter((ms) => ms >= SLOW_VERIFY_RUN_MS).length,
      slowThresholdMs: SLOW_VERIFY_RUN_MS,
    },
    grades,
  };
}

/* ---------- rendering ---------- */

/** @param {number} value */
function pct(value) {
  return `${(num(value) * 100).toFixed(1)}%`;
}

/** @param {number} value */
function big(value) {
  return num(value).toLocaleString('en-US');
}

/**
 * @param {string[][]} rows first row is the header
 * @param {('left'|'right')[]} align
 */
function table(rows, align) {
  if (rows.length === 0) return '';
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => String(r[i] ?? '').length)));
  return rows
    .map((row) =>
      row
        .map((cell, i) =>
          align[i] === 'right'
            ? String(cell ?? '').padStart(widths[i])
            : String(cell ?? '').padEnd(widths[i]),
        )
        .join('  ')
        .trimEnd(),
    )
    .join('\n');
}

/**
 * The analysis as a terminal report.
 *
 * Coverage leads, always — measured / predates-telemetry / collection-failed
 * so a blended history is never mistaken for full telemetry. Every number
 * below describes only the measured sessions.
 *
 * @param {Record<string, any>} analysis
 * @returns {string}
 */
export function formatAnalysis(analysis) {
  const a = analysis && typeof analysis === 'object' ? analysis : {};
  const coverage = a.coverage ?? {
    sessionsTotal: 0,
    measured: 0,
    predatesTelemetry: 0,
    collectionFailed: 0,
    sessionsWithMetrics: 0,
    ratio: 0,
  };
  const out = [];

  const measured = coverage.measured ?? coverage.sessionsWithMetrics ?? 0;
  const predates = coverage.predatesTelemetry ?? 0;
  const failed = coverage.collectionFailed ?? 0;
  const total = coverage.sessionsTotal ?? 0;
  out.push(
    `Coverage: ${measured} measured, ${predates} predates telemetry, ${failed} collection failed (of ${total}; measured ${pct(coverage.ratio)})`,
  );
  if (a.filters?.since) out.push(`  since ${a.filters.since}`);
  if (a.filters?.limit) out.push(`  most recent ${a.filters.limit}`);

  if (!coverage.sessionsTotal) {
    out.push('');
    out.push('Nothing to analyse yet — no finished sessions in .forge/sessions.jsonl.');
    out.push('Numbers appear once a session reaches `forge phase done`.');
    return `${out.join('\n')}\n`;
  }

  const totals = a.totals ?? {};
  out.push('');
  out.push(
    `Totals across measured sessions: ${big(totals.requests)} requests, ` +
      `${big(totals.totalTokens)} tokens (${big(totals.outputTokens)} out), ` +
      `${big(totals.subagents)} subagents, ${pct(totals.errorRate)} tool errors`,
  );
  out.push(
    `Spec churn: ${big(totals.specChurnSessions)} session(s) re-stamped the brief after implement started; ` +
      `mean assumptions captured: ${typeof totals.meanAssumptions === 'number' ? totals.meanAssumptions.toFixed(1) : 'n/a'}`,
  );

  const models = Object.entries(a.byModel ?? {});
  if (models.length) {
    out.push('');
    out.push(
      'By model  (requests, tokens, sess err: detailed-split sessions only; sessions, grades: digest-wide)',
    );
    out.push(
      table(
        [
          ['model', 'sessions', 'detailed', 'requests', 'output', 'total', 'sess err', 'grades'],
          ...models
            .sort((x, y) => y[1].requests - x[1].requests || x[0].localeCompare(y[0]))
            .map(([model, row]) => [
              model,
              String(row.sessions),
              String(row.detailed),
              big(row.requests),
              big(row.output),
              big(row.input + row.output + row.cacheRead + row.cacheCreate),
              pct(row.sessionErrorRate),
              row.grades.join('') || '—',
            ]),
        ],
        ['left', 'right', 'right', 'right', 'right', 'right', 'right', 'left'],
      ),
    );
  }

  const phases = Object.entries(a.byPhase ?? {});
  if (phases.length) {
    out.push('');
    out.push('By phase');
    out.push(
      table(
        [
          ['phase', 'sessions', 'requests', 'output', 'total'],
          ...phases
            .sort((x, y) => y[1].requests - x[1].requests || x[0].localeCompare(y[0]))
            .map(([phase, row]) => [
              phase,
              String(row.sessions),
              big(row.requests),
              big(row.output),
              big(row.input + row.output + row.cacheRead + row.cacheCreate),
            ]),
        ],
        ['left', 'right', 'right', 'right', 'right'],
      ),
    );
  }

  const yieldRows = Object.entries(a.reviewYield ?? {});
  if (yieldRows.length) {
    out.push('');
    out.push('Review yield by pace  (from recorded review stamps, never harvested dispatch counts)');
    out.push(
      table(
        [
          ['pace', 'sessions', 'tasks', 'reviews', 'reviews/task', 'rejections', 'rej/100 tasks'],
          ...yieldRows.map(([pace, row]) => [
            pace,
            String(row.sessions),
            String(row.tasks),
            String(row.independentReviews),
            num(row.reviewsPerTask).toFixed(2),
            String(row.rejections),
            num(row.rejectionsPer100Tasks).toFixed(1),
          ]),
        ],
        ['left', 'right', 'right', 'right', 'right', 'right', 'right'],
      ),
    );
  }

  out.push(...formatQualityLines(a.quality));

  const d = a.dispatches ?? {};
  out.push('');
  if (num(d.total) > 0) {
    out.push(
      `Model policy: ${big(d.total)} dispatches over ${big(d.sessions)} sessions — ` +
        `${big(d.allowed)} allowed, ${big(d.rewritten)} rewritten, ${big(d.denied)} denied. ` +
        `forge resolve-model bypassed on ${pct(d.skipRate)}.`,
    );
  } else if (num(d.sessions) > 0) {
    out.push(`Model policy: ${big(d.sessions)} sessions reported no dispatches.`);
  } else {
    out.push(
      'Model policy: no dispatches recorded. Wire the PreToolUse hook (forge init) to measure them.',
    );
  }

  const vr = a.verifyRuns ?? {};
  if (num(vr.slowRuns) > 0 && typeof vr.maxDurationMs === 'number') {
    const maxMin = (vr.maxDurationMs / 60000).toFixed(1);
    const medMin = typeof vr.medianDurationMs === 'number' ? (vr.medianDurationMs / 60000).toFixed(1) : '—';
    out.push(
      `Tier-3 verify runs: max ${maxMin}m (median ${medMin}m across ${big(vr.fullCount)} full run(s)) — ` +
        'consider running `test-optimize analyze` to speed up the suite.',
    );
  }

  const sessions = Array.isArray(a.sessions) ? a.sessions : [];
  if (sessions.length) {
    out.push('');
    out.push('Sessions  (newest first)');
    out.push(
      table(
        [
          ['session', 'grade', 'tasks', 'requests', 'tokens', 'subagents', 'skipped'],
          ...sessions.map((s) => [
            s.slug ?? s.sessionId ?? '—',
            s.grade ?? '—',
            s.tasks ?? '—',
            s.hasMetrics ? big(s.requests) : '—',
            s.hasMetrics ? big(s.totalTokens) : '—',
            s.subagents === null || s.subagents === undefined ? '—' : big(s.subagents),
            s.dispatchesSkipped === null || s.dispatchesSkipped === undefined
              ? '—'
              : big(s.dispatchesSkipped),
          ]),
        ],
        ['left', 'left', 'right', 'right', 'right', 'right', 'right'],
      ),
    );
    out.push('');
    out.push('—  means the session predates telemetry or its numbers were never measured.');
  }

  return `${out.join('\n')}\n`;
}
