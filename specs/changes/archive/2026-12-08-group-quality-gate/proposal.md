# Pre-review group quality gate and change-size rollup

## Why

When a change finishes in Forge today, neither the operator nor the reviewer has deterministic numbers for how much code was added, how complex the change became, or how much duplication and bloat slipped in. `task-reviewer-prompt.md` mentions *"Simplicity — no over-engineering"* in prose, with no measurements behind it, so bloat findings either go unnoticed or burn a full reviewer rejection round. Meanwhile, ForgeKit already ships a zero-dependency, language-agnostic complexity, duplication, and SLOC engine under `packages/cli/src/debloat/`, but it only runs whole-repo and by manual invocation.

Adding a diff-scoped quality check before group review — plus a bounded, behavior-preserving cleanup path and a session-end rollup — solves both problems: clean code reaches the reviewer on the first pass, and every finished session records exact change size, complexity deltas, and cleanup savings.

## What Changes

- **Deterministic diff-scoped quality scanner (`forge quality`):** New `packages/cli/src/quality.mjs` and `quality-cli.mjs` reusing `debloat` primitives over exact group/worktree/session diff ranges (`checkpoint.mjs`). Reports prod/test/docs/config added, deleted, and net SLOC, base-vs-head function complexity deltas, intra-diff and diff-vs-repo duplicate clusters, dead new private symbols/files, added-line leftovers, test hygiene flaws, and advisory notes (single-use abstractions, scope-creep files outside `brief.md`/`tasks.md`, oversized groups, new exports, new dependencies, smoke checks).
- **Implementer self-clean + conditional fallback cleaner:** Implementers run `forge quality --worktree` during their TDD REFACTOR step (zero extra dispatches) to clear `act` items before reporting DONE. If `act` items still remain at group close, one bounded cleaner dispatch (`skills/forge/subagents/quality-cleaner-prompt.md`) applies Tier 1/2 behavior-preserving edits inside the group diff, re-proves group-tier tests (reverting via `git restore` on red), and re-assesses to record `before → after` deltas.
- **Process gate in `forge group close` + `{QUALITY}` in reviewer packets:** `group-close.mjs` checks that a current `quality.json` (`diffHash` match) exists, `act` items have a disposition, and any applied cleanup has a newer green `--scope group` test stamp — logging refusals to `gate-fires.jsonl` (`group-quality`) and supporting `--quality-waived "<reason>"`. Reviewers receive `{QUALITY}` / `{QUALITY_SUMMARY}` and judge remaining `note` items and skip reasons without re-running the scanner.
- **End-of-change rollup:** `forge quality summary` / `score.mjs` appends an informational quality section to `scorecard.md`/`scorecard.json` (no points or caps in v1), records compact totals in `.forge/sessions.jsonl`, and surfaces a 3–5 line headline in `finish.md`.
- **On by default, configurable at every level:** Measurement defaults on when `.forge/config.json` omits `quality`. Pace presets scale cleanup (`thorough`/`standard` → `auto`; `brisk`/`lite` → `report-only`). Project `quality.enabled: false` is a hard off-switch; checkout prefs, session overrides, and per-group waivers provide granular opt-out.

## Capabilities

- `quality-gate`: new — diff-scoped assessment, implementer self-clean + conditional fallback cleaner, `forge group close` process gate, configuration and waivers — delta at `specs/quality-gate/spec.md`
- `session-score`: informational quality rollup in scorecard and `sessions.jsonl` digest — delta at `specs/session-score/spec.md`
- `pace-signals`: `quality` knob family (`measure`, `cleanup`) in presets and `preferences.mjs` resolution — delta at `specs/pace-signals/spec.md`
- `gate-fires`: register `group-quality` gate id in `GATE_IDS` — delta at `specs/gate-fires/spec.md`

## Impact

- **CLI:** new `packages/cli/src/quality.mjs`, `quality-cli.mjs`, `quality-config.mjs`; edits to `bin/forge.mjs`, `group-close.mjs`, `review-precheck.mjs`, `score.mjs`, `ledger.mjs`, `preferences.defaults.json`, `preferences.mjs`, `gate-fires.mjs`, `set-phase.mjs`, `session-status.mjs`, `config.mjs`.
- **Skills & prompts:** new `skills/forge/subagents/quality-cleaner-prompt.md` and `skills/forge/references/quality.md`; edits to `implementer-prompt.md`, `task-reviewer-prompt.md`, `final-reviewer-prompt.md`, `closer-prompt.md`, `phases/implement.md`, `phases/verify.md`, `phases/close.md`, `phases/finish.md`, `references/pace.md`, `docs/forge.md`.
- **Safety & backward compatibility:** Existing sessions without `quality.json` degrade cleanly (`unavailable` in scorecard). Numeric thresholds are advisory in v1 and never lower a session's L2 score. High-risk groups and sessions with `git.checkpoint: off` default to report-only for the separate fallback cleaner so sensitive or uncommitted work is never mutated without clean rollback.
