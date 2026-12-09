/**
 * Earlier review rounds saved as sibling files (`group-review-round1.md`,
 * `group-review-round-2.md`, `group-review-r1.md`, `final-review-r1.md`) are
 * rounds that sent work back: the census counts each one that did not approve.
 * The layouts are the ones real sessions wrote (volo, helm).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';

import { reviewCensus } from './review-census.mjs';

function sessionWith(files) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'forge-census-rounds-'));
  for (const [rel, body] of Object.entries(files)) {
    const file = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body, 'utf8');
  }
  return dir;
}

const approved = 'Reviewer: grok-4.7 (task-reviewer)\n\nAPPROVED\n\n## Critical\n\nNone.\n';

test('superseded round files that did not approve count as rejections, in every naming real sessions used', () => {
  const dir = sessionWith({
    // volo: bare REJECTED line, findings with an unrecognised evidence form
    'tasks/group-05/group-review.md': approved,
    'tasks/group-05/group-review-round1.md':
      'Reviewer: grok-4.7 (task-reviewer)\n\nREJECTED\n\n## Important\n\n- Evidence: `a.tsx:81` — wrong notice\n',
    'tasks/group-05/group-review-round2.md': 'Reviewer: grok-4.7 (task-reviewer)\n\nREJECTED\n',
    // helm: numbered findings, `**REJECTED**` at the end
    'tasks/group-02/group-review.md': approved,
    'tasks/group-02/group-review-r1.md': 'Reviewer: gpt (task-reviewer)\n\n1. **P1 — a bug.** Fix it.\n\n**REJECTED**\n',
    // helm: dashed round number, backed Verdict line
    'tasks/02-core/group-review.md': approved,
    'tasks/02-core/group-review-round-1.md': '**Verdict: REJECTED**\n\n## Critical\n\n- x\n  Command: node t → exit 1\n',
    // a final review round with findings and no verdict line at all
    'reviews/final-review.md': 'Reviewer: gpt (final reviewer)\n\n**Verdict: APPROVED**\n',
    'reviews/final-review-r1.md': 'Reviewer: gpt (final reviewer)\n\nI found two issues.\n\n### Findings\n\n1. lost results\n',
    // not round files
    'tasks/02-core/review-round-1-dispositions.md': 'REJECTED\n',
    'tasks/group-05/review-packet-round2.md': 'REJECTED\n',
  });
  try {
    const census = reviewCensus(dir);
    assert.equal(census.rejections, 5);
    assert.equal(census.total, 3, 'round files are rounds of a unit, not extra units');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a superseded round that approved is not a rejection', () => {
  const dir = sessionWith({
    'tasks/group-01/group-review.md': approved,
    'tasks/group-01/group-review-round1.md': approved,
    'tasks/group-01/group-review-r2.md': '**Verdict: APPROVED**\n',
    'tasks/group-01/group-review-round-3.md': 'Verdict: READY\n',
  });
  try {
    assert.equal(reviewCensus(dir).rejections, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
