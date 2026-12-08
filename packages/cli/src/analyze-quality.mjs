/**
 * Quality-gate outcomes for `forge analyze`: what the detectors found, what
 * cleanup fixed, what shipped and why — read back from the `sessions.jsonl`
 * quality digests, so a cleaned-up session still counts.
 */

const RECENT_SHIPPED = 10;

/** @param {unknown} value */
function num(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/**
 * Add each numeric field of `counts` into `target`.
 * @param {Record<string, number>} target
 * @param {Record<string, unknown> | null | undefined} counts
 */
function addCounts(target, counts) {
  for (const [k, n] of Object.entries(counts ?? {})) target[k] = (target[k] ?? 0) + num(n);
}

/**
 * Act items found per 1000 added prod SLOC over a set of sessions.
 * @param {{ found: number, prodSloc: number, sessions: number }} acc
 */
function ratePer1k(acc) {
  return { sessions: acc.sessions, rate: acc.prodSloc > 0 ? Math.round((acc.found / acc.prodSloc) * 10000) / 10 : null };
}

/**
 * @param {Record<string, any>[]} digests newest first, already filtered by `--since` / `--limit`
 */
export function analyzeQuality(digests) {
  const totals = { found: 0, fixed: 0, shipped: 0 };
  /** @type {Record<string, number>} */
  const shippedBy = {};
  /** @type {Record<string, Record<string, number>>} */
  const byKind = {};
  const split = {
    withContext: { found: 0, prodSloc: 0, sessions: 0 },
    withoutContext: { found: 0, prodSloc: 0, sessions: 0 },
  };
  const recentShipped = [];
  let sessions = 0;
  let hotspotsReduced = 0;

  for (const entry of digests) {
    const q = entry?.quality;
    if (typeof q?.actFound !== 'number') continue; // digest predates the counts
    sessions += 1;
    addCounts(totals, { found: q.actFound, fixed: q.actFixed, shipped: q.actShipped });
    addCounts(shippedBy, q.shippedBy);
    for (const [kind, counts] of Object.entries(q.actByKind ?? {})) addCounts((byKind[kind] ??= {}), counts);
    hotspotsReduced += num(q.hotspotsReduced);
    const side = num(q.briefContext?.withQualityContext) > 0 ? split.withContext : split.withoutContext;
    addCounts(side, { found: q.actFound, prodSloc: q.addedProdSloc, sessions: 1 });
    for (const s of q.shipped ?? []) {
      if (recentShipped.length < RECENT_SHIPPED) recentShipped.push({ slug: entry.slug ?? entry.sessionId ?? null, ...s });
    }
  }

  const fixRate = (row) => (row.found > 0 ? row.fixed / row.found : null);
  for (const row of Object.values(byKind)) row.fixRate = fixRate(row);
  return {
    sessions,
    ...totals,
    fixRate: fixRate(totals),
    shippedBy,
    byKind,
    hotspotsReduced,
    actPer1kProdSloc: { withContext: ratePer1k(split.withContext), withoutContext: ratePer1k(split.withoutContext) },
    recentShipped,
  };
}

/** @param {number | null} value */
function pct(value) {
  return value === null ? '—' : `${Math.round(value * 100)}%`;
}

/**
 * The "Quality gate" section of `forge analyze` text output.
 * @param {ReturnType<typeof analyzeQuality> | undefined} q
 * @returns {string[]}
 */
export function formatQualityLines(q) {
  if (!q || q.sessions === 0) {
    return ['', 'Quality gate: no analyzed session carries found/fixed/shipped outcomes yet.'];
  }
  const by = Object.entries(q.shippedBy).map(([k, n]) => `${k} ${n}`).join(', ');
  const lines = [
    '',
    `Quality gate: ${q.found} act item(s) found over ${q.sessions} session(s) — ${q.fixed} fixed (${pct(q.fixRate)}), ` +
      `${q.shipped} shipped${by ? ` (${by})` : ''}; ${q.hotspotsReduced} hotspot(s) shrank`,
  ];
  const { withContext: w, withoutContext: wo } = q.actPer1kProdSloc;
  lines.push(
    `  act per 1k added prod SLOC: ${w.rate ?? '—'} with brief quality context (${w.sessions} session(s)) · ` +
      `${wo.rate ?? '—'} without (${wo.sessions} session(s))`,
  );
  const kinds = Object.entries(q.byKind).sort((a, b) => b[1].found - a[1].found || a[0].localeCompare(b[0]));
  if (kinds.length) {
    const width = Math.max(...kinds.map(([k]) => k.length), 'detector'.length);
    lines.push(`  ${'detector'.padEnd(width)}  found  fixed  shipped  fix rate`);
    for (const [kind, r] of kinds) {
      lines.push(`  ${kind.padEnd(width)}  ${String(r.found).padStart(5)}  ${String(r.fixed).padStart(5)}  ${String(r.shipped).padStart(7)}  ${pct(r.fixRate).padStart(8)}`);
    }
  }
  if (q.recentShipped.length) {
    lines.push('  Shipped act items and their reasons (newest first):');
    for (const s of q.recentShipped) {
      lines.push(`    ${s.slug}/${s.group}  ${s.disposition}  [${(s.kinds ?? []).join(', ')}] — ${s.reason ?? '(no reason recorded)'}`);
    }
  }
  return lines;
}
