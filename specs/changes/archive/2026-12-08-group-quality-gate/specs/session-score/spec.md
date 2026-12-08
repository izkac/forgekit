# Delta for session-score

## ADDED Requirements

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
