# Session Score Spec

## Purpose

Describe this capability.

## Requirements

### Requirement: Caps distinguish applied reductions from notes
Each entry in a scorecard's `caps` array SHALL be an object
`{ id, applied, before, after, text }` (or a legacy string from older
ledgers). When a cap condition is observed but the score is not lowered,
`applied` SHALL be false. Fleet aggregation SHALL treat a session as capped
only when at least one entry has `applied: true` (legacy strings count as
applied).

#### Scenario: Noted cap does not mark capped

- GIVEN a session whose score is already at or below the outcome cap
- AND a high-risk / health condition would have capped it
- WHEN the scorecard is written and fleet report aggregates it
- THEN the caps entry has `applied: false`
- AND the session is not counted in fleet `totals.capped`

#### Scenario: Applied cap lowers score and marks capped

- GIVEN a session scoring above the outcome cap that triggers a real cap
- WHEN the scorecard is written
- THEN score equals the cap ceiling
- AND the caps entry has `applied: true` with before/after reflecting the
  reduction

### Requirement: Scorecard and durable digest surface informational quality rollup
`scoreSession` and `writeSessionScorecard` SHALL include an informational `quality` summary derived from the session's diff range and per-group quality artifacts (`scorecard.json`, a `## Quality` section in `scorecard.md`, and a compact `quality` object in `.forge/sessions.jsonl` containing `netSloc`, `addedProdSloc`, `addedTestSloc`, `deletedSloc`, `maxCyclomatic`, `duplicatedLines`, `cleanupSlocSaved`, `groupsAssessed`, and `waived`).

In v1, the quality section SHALL be strictly informational: it SHALL NOT add or deduct scorecard points and SHALL NOT trigger or alter any score cap. When a session has no readable base commit or git context, the quality section SHALL degrade cleanly to `{ available: false, reason }` without failing scorecard generation.

#### Scenario: Completed session scorecard includes quality numbers without changing score
- GIVEN a completed session with base commit and two assessed task groups
- WHEN `forge score --write` runs
- THEN `scorecard.md` includes a `## Quality` section with added/deleted/net SLOC (prod and tests), max cyclomatic delta, duplication, and cleanup SLOC saved
- AND `.forge/sessions.jsonl` persists the compact `quality` rollup
- AND the numeric L2 score and caps are identical to scoring without quality metrics

#### Scenario: Session without git base degrades gracefully
- GIVEN a session with `baseCommit: null`
- WHEN `scoreSession` runs
- THEN `card.quality.available` is `false` with a `reason` string
- AND `scoreSession` succeeds without throwing
