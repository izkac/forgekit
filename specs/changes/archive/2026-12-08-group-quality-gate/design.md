# Design — Pre-review group quality gate

## Context

Forge currently runs task groups through: implementer (with TDD red→green) → `forge group close` (checkpoint, range, precheck, label) → group reviewer → group-tier tests. Nothing measures change size, complexity deltas, duplication, or dead/unnecessary code at group close or session end.

ForgeKit already has a deterministic, zero-dependency scanning library in `packages/cli/src/debloat/`:
- `metrics.mjs`: `analyzeFileComplexity` (cyclomatic, nesting depth, function SLOC, import fan-out), `detectDuplicates` (6-line normalized rolling window), `COMMENTED_CODE_RE`, `STALE_MARKER_RE`, `SKIPPED_TEST_RE`, `SLEEP_TEST_RE`, `ASSERTION_RE`, `LONG_FUNCTION_SLOC=60`, `OVERSIZED_FILE_SLOC=400`, `HIGH_FANOUT_IMPORTS=15`, `DUPLICATE_WINDOW_LINES=6`.
- `loc.mjs`: `countFileLines`, `analyzeDependencyLoc`.
- `classify.mjs`: `classifyFile` (`code` vs `tests` vs docs/config, ignore rules), `splitRustInlineTests`.
- `areas.mjs` / `signals.mjs`: area scoping and already-installed analyzer detection.

`debloat` itself is whole-repo, interactive, walks `node_modules`, and enforces `tests` XOR `code`. We reuse its library primitives in a new diff-scoped module (`packages/cli/src/quality.mjs`) — one engine, two scopes.

## Key Design Decisions

### 1. Measure always (CLI), clean conditionally (implementer first, fallback cleaner second)
- **Decision:** Run deterministic assessment on every group (zero tokens, sub-second). Have the implementer run `forge quality --worktree` in its TDD REFACTOR step before reporting DONE. Only dispatch a separate fallback cleaner (`quality-cleaner-prompt.md`) at group close when `act` items remain and cleanup is eligible.
- **Alternative rejected:** Always spawning an LLM assessor + cleaner per group. That would add 2 dispatches per group, exceed `budget.subagents` (default 15), and waste tokens on clean or small groups.
- **Alternative rejected:** Merging cleanup into the group reviewer. A reviewer editing code loses independence and breaks `review-census` / `review-labels`.

### 2. Delta-first metrics, raw numbers only (no per-group 0–100 score)
- **Decision:** For every modified source file, run `analyzeFileComplexity` on the base revision (`git show <base>:<path>`) and current revision, match functions by `(file, name)`, and report added/worsened complexity and newly crossed thresholds. Filter duplication and added-line smells to hunks returned by `git diff -U0`.
- **Why:** Absolute file scores punish touching legacy files, and `debloat`'s 0–100 composite is calibrated on repo-wide p95s — meaningless on a 3-function diff and easy to game by splitting clear functions into trivial wrappers.
- **When `git.checkpoint` is `off`:** Later groups diff against `session.baseCommit`, which includes earlier groups. Store per-file content hashes in each group's `quality.json` so subsequent groups attribute only newly changed files/hunks to the current group.

### 3. Two finding buckets: `act` vs `note`
- **`act` (clear, mechanical, fix before review):**
  - Intra-diff duplicate clusters overlapping added lines (prod and tests scanned separately, reported together).
  - Diff-vs-repo duplicate clusters against same-area, same-extension tracked files (full-repo match runs once at `verify` via `forge quality assess --session`).
  - Newly added private helpers or non-entrypoint files with zero references outside their definition (excluding `package.json` entrypoints and `spine.json` runtime owners).
  - Added commented-out code, debug output (`console.log`, `dbg!`, `print(` in non-CLI files), and newly added `TODO/FIXME/HACK` without a matching `forge defer` or `forge finding` entry.
  - Newly added test hygiene defects (`.skip`/`.only`/`xit`, sleeps, assertion-free new test files).
- **`note` (heuristic / design judgment — pass to reviewer, never auto-fix):**
  - Single-use abstractions (new exported symbol/class/wrapper/file with ≤1 caller).
  - Scope-creep files in the diff not named in `brief.md` or `tasks.md`.
  - Oversized group diff (`> 600` added prod SLOC).
  - New direct dependencies (with dep SLOC computed only when a manifest changed).
  - Newly added public exports/surface, extreme test:prod ratio, empty `catch` hints, smoke-level secret regex hits.
- **Verdict:** `clean` (no `act`, no `note`), `note` (notes only), or `act` (≥1 actionable item). CLI always exits `0` on a valid measurement; exit `1` only if unable to measure.

### 4. Cleanup guardrails and checkpoint ordering
- **Fast-path skip of the fallback cleaner** (assessment still runs and writes `quality.json` with disposition `none-needed` or `report-only`):
  1. Verdict is `clean` or `note`.
  2. Group is docs-only (every task carries a valid docs-only `--no-tdd` declaration).
  3. Net added prod SLOC `< minSloc` (default `30`).
  4. Group is high-risk (`pre.highRisk` — report-only so the `capable` reviewer decides).
  5. `quality.cleanup` is `report-only` or `off`.
  6. `git.checkpoint` is `off` (no clean rollback point; report-only for the fallback cleaner, while the implementer's `--worktree` self-check still runs).
- **Cleanup sequence when eligible:**
  1. Pre-clean checkpoint commits the implementer's green state (`forge checkpoint --group <name> --tasks <ids>`).
  2. Dispatch one cleaner (`--tier fast` for simple removals, `--tier standard` for multi-file merges). Constraints: only files in the group diff; Tier 1/2 behavior-preserving edits only; cap 5 actions; never weaken tests or edit guarded pre-existing tests; emit per-candidate disposition (`Q-NNN`: `applied`/`skipped` + reason + debloat's 4 fields for applied items).
  3. Re-prove group-tier tests (`forge evidence --tier3 --scope group -- <cmd>`). If red → `git restore` working tree to pre-clean checkpoint, record `cleanup.status = "reverted"`, hand report to reviewer.
  4. Re-assess once (`forge quality assess --group <name>`) to write `after` metrics and `before → after` delta. No second cleanup round.
  5. `forge group close` validates the process invariants before committing; its existing `retryBase` (lines 129–136 of `group-close.mjs`) folds pre-clean + cleanup commits into one `reviewTarget` range for the reviewer.

### 5. Process gate (hard) vs thresholds (advisory)
- `closeGroup` adds a pre-commit cheap check `"quality"` (before step 1 checkpoint, so failures never leave orphan commits):
  - Skip when `quality.enabled === false` or group is docs-only.
  - Refuse (and call `recordGateFire('group-quality', ...)`) when:
    1. `tasks/<group>/quality.json` is missing or its `diffHash` does not match the current group diff.
    2. Verdict is `act` and neither a disposition nor a `--quality-waived "<reason>"` is recorded.
    3. `cleanup.status === "applied"` and no green `--scope group` evidence stamp in `verify-runs.jsonl` is newer than `cleanup.appliedAt`.
- Numeric thresholds never block in v1 and never deduct scorecard points or apply caps. Future hardening requires `forge fires` and `sessions.jsonl` evidence.

### 6. Configuration and precedence
```jsonc
// .forge/config.json (all keys optional; absent = enabled)
"quality": {
  "enabled": true,
  "cleanup": "auto",               // auto | report-only | off
  "minSloc": 30,
  "maxCyclomaticActionable": 15,
  "duplicateWindow": 6,
  "exclude": []
}
```
- Pace presets (`preferences.defaults.json`, plus `'quality'` added to the explicit knob-family lists in `preferences.mjs`):
  - `thorough` / `standard`: `{ "measure": true, "cleanup": "auto" }`
  - `brisk` / `lite`: `{ "measure": true, "cleanup": "report-only" }`
- Precedence (highest first): per-group `--quality-waived "<reason>"` → `session.preferencesOverride` → `.forge/preferences.local.json` → `.forge/config.json` → pace preset defaults.
- **Hard project off-switch:** `.forge/config.json` `"quality": { "enabled": false }` cannot be overridden back on by local/session prefs.
- **Invalid config values:** warn on stderr and fall back to defaults (never silently disable), matching `guard.testGlobs`.

## Artifact Schemas

- **Per-group:** `.forge/sessions/<id>/tasks/<group>/quality.json` + `quality.md`
  - `version: 1`, `group`, `range`, `baseCommit`, `diffHash`, `fileHashes`, `verdict`, `size` (`prod`, `tests`, `docs`, `config`, `files`, `newFiles`, `crossedOversizedFiles`, `testToProdRatio`, `newDeps`), `complexity` (`deltaCyclomatic`, `newOverThreshold`, `worsenedFunctions`, `fanoutAlerts`), `duplication` (`intraDiff`, `vsRepo`), `items[]` (`id: "Q-001"`, `bucket: "act"|"note"`, `kind`, `file`, `line`, `metric`, `detail`), `disposition` (`status: "none-needed"|"report-only"|"applied"|"reverted"|"waived"`, `reason`, `appliedAt`, `actions[]`), `after`, `delta`.
- **Session rollup:** `.forge/sessions/<id>/quality-summary.json` + `quality-summary.md`, mirrored as informational `quality` object on `scorecard.json` / `scorecard.md` and compact summary in `.forge/sessions.jsonl`.

## Risks and Mitigations

| Risk | Mitigation |
| --- | --- |
| Regex heuristics emit false positives | Split `act` vs `note`; thresholds are advisory; cleaner verifies before acting; log `group-quality` gate fires to tune |
| Cleanup breaks working code | Scope-locked to group diff, Tier 1/2 only, pre-existing tests guarded, mandatory post-clean group-tier test stamp, instant `git restore` revert on red |
| Goodhart's Law (cosmetic function splitting) | No 0–100 score or scorecard points; report single-use wrappers and net SLOC delta to the reviewer |
| Slow diff-vs-repo scan on large repos | Per-group scans only same-area, same-extension files (512 KB cap); full-repo scan runs once at `verify` |
| Windows paths and CRLF | Normalize git paths to POSIX forward slashes; split lines with `/\r?\n/`; handle `nestedBaseCommits` per repo |
