# Pre-review quality gate (`forge quality`)

`forge quality` measures change size, delta complexity, duplication, and bloat over a git diff range plus untracked files, reusing the deterministic engine in `packages/cli/src/debloat/`.

## Commands

```bash
forge quality --worktree [--cwd <dir>] [--session <id>] [--json]      # implementer REFACTOR self-check
forge quality assess --group <name> [--tasks <ids>] [--range <a>..<b>] [--cwd <dir>]  # writes tasks/<group>/quality.{json,md}
forge quality assess --session [--cwd <dir>] [--session <id>]         # whole-change rollup + whole-repo dup scan
forge quality summary [--cwd <dir>] [--session <id>] [--json]         # renders quality-summary.{json,md}
forge quality --range <a>..<b> [--cwd <dir>] [--json]                 # ad-hoc range check (no session needed)
forge quality context --files <a,b> [--text "<task>"] [--cwd <dir>]   # implementer brief: rules, hotspots, reuse candidates
```

When edits live in a separate git worktree (e.g. a multi-repo worktree whose session stays in the main checkout), pass `--worktree-path <dir>` to `forge new` (recorded as `session.worktreePath`) or `--cwd <dir>` to any `forge quality` subcommand so quality checks scan that worktree and its nested repos instead of the main checkout.

Manual `--disposition report-only` is accepted only when policy is already report-only (`quality.cleanup != auto`, `git.checkpoint = off`, or a high-risk group); on eligible `auto` groups, clean and re-assess, mark `--disposition reverted --reason "<why>"` if cleanup broke tests, or waive explicitly via `forge group close --group <name> --quality-waived "<reason>"`.

## Two buckets (`act` vs `note`)

- **`act` (clear, fix before review):** intra-diff duplication, diff-vs-repo duplication (same area per group; whole repo once at verify), new/worsened functions over threshold (cyclomatic `≥ 15`, SLOC `> 60`, body nesting `≥ 4`), dead new private helpers/files, commented-out code, debug prints in non-CLI files, unregistered `TODO`/`FIXME`, new test hygiene flaws (`.skip`/`.only`, sleeps, assertion-free new test files), `hotspot_growth` (growth by Δcyclomatic `≥ 1` or ΔSLOC `≥ 10` of a prod function that already had cyclomatic `≥ 40` or `≥ 200` SLOC; replaces `worsened_function` for it, and a shrink is recorded in `complexity.hotspotsReduced`), `escape_hatch` without a written reason on an added prod line (`eslint-disable*`, `@ts-ignore`, `@ts-expect-error`, `as any`, `#[allow(…)]`, `.unwrap()`, `# type: ignore`, `# noqa`; Rust `#[cfg(test)]` modules skipped), and an empty `catch` with no statement and no comment in a prod file.
- **`note` (reviewer judgment — never auto-cleaned):** single-use abstractions, scope-creep files outside `brief.md`/`tasks.md`, oversized groups (`> 600` added prod SLOC), new direct dependencies, new public exports, extreme test:prod ratios, escape hatches with a reason (`why:` / `reason:` / `SAFETY:` comment on the same or previous line, or ` -- reason` on an eslint-disable line) and `.expect("…")`, and smoke-level token/key patterns.

### Is an `act` item real?

Each item names a `file:line`, a kind and a before→after metric. Check it against the diff (`git diff <base> -- <file>`) before fixing or waiving:

- **The code at that line is added or changed in this diff:** the item is real. Fix it inside the diff.
- **The code at that line is unchanged (only moved), yet the metric says it grew:** it is a detector false positive. Do not refactor untouched code. Close with `--quality-waived "false positive: <Q-id> <kind> <file:line>: <evidence, e.g. unchanged in git diff>"`. The reviewer and `forge analyze` read that reason.
- **Still unsure after that check:** treat it as real and fix it. Do not stall on it.

## Implementer brief context (`forge quality context`)

`forge quality context --files <a,b> [--text "<task text>"] [--json]` fills the implementer brief's `{QUALITY_CONTEXT}` so code is written to the rules instead of cleaned afterwards:

- **Code rules (checked at group close)** — worded from the resolved thresholds, so brief and gate never disagree.
- **Hotspots in planned files** — existing prod functions at or over `hotspotCyclomatic` / `hotspotSloc`, with line, cyclomatic and SLOC; they must not grow.
- **Reuse candidates** — up to 8 tracked prod source files (not tests, docs or config) or functions in them, under the planned files' top-level directory (the whole repo for a planned file at the repo root), that share a name word with the planned file names or identifiers in `--text` (backticked spans and `camelCase` / `snake_case` / dotted tokens). Heuristic; a bad match costs a brief line.

Planned files that do not exist yet are listed as not found; the command never fails on them.

## Outcome log

`forge score --write` / `forge phase done` store each session's act outcomes in the `.forge/sessions.jsonl` quality digest: `actFound` / `actFixed` / `actShipped` / `shippedBy`, per-kind `actByKind`, `shipped` (group, disposition, reason, kinds), `hotspotsReduced` and `briefContext`. `forge analyze` reads them back as its "Quality gate" section; `forge fleet report` shows the `q found→fixed→shipped` suffix.

## Cleanup guardrails and fast-path skips

1. **Implementer cleans first** via `forge quality --worktree` during TDD REFACTOR (zero extra dispatches).
2. **Fallback cleaner (`quality-cleaner-prompt.md`) runs at most once per group**, and is **skipped** (assessment still writes `quality.json`) when:
   - `verdict` is `clean` or `note`,
   - the group is docs-only (`--no-tdd`),
   - added prod SLOC `< minSloc` (default `30`),
   - the group is **high-risk** (it holds a high-risk task line — report-only so the `capable` reviewer decides; other groups of a risky change still get cleanup),
   - `quality.cleanup` is `report-only` or `off`, or
   - `git.checkpoint` is `off` (no clean rollback point — fallback cleaner defaults to report-only).
3. **Rollback safety when eligible:** checkpoint the implementer's green state first, run one cleaner pass, re-prove with `forge evidence --tier3 --scope group`, and re-assess (`before → after` delta). If tests turn red, `git restore` back to the pre-clean checkpoint, mark `reverted`, and pass the report to the reviewer.
4. **Hard gate on process, advisory on numbers:** `forge group close` refuses before committing only on missing/stale `quality.json` (`diffHash`), unaddressed `act` items without disposition/waiver, or applied cleanup lacking a newer green `--scope group` stamp. Refusals log a `group-quality` gate fire. On the default branch, where the checkpoint refuses to commit, `forge group close` still runs and records the gate (`session.qualityGate`) and leaves the commit to you. `forge integrity-check` (and so `forge phase done`) refuses a group whose `act` items have no disposition, or a reviewed group that never went through `forge group close`.

## Configuration (on by default)

```json
// .forge/config.json (all keys optional; absent = enabled)
{
  "quality": {
    "enabled": true,
    "cleanup": "auto",
    "minSloc": 30,
    "maxCyclomaticActionable": 15,
    "duplicateWindow": 6,
    "hotspotCyclomatic": 40,
    "hotspotSloc": 200,
    "hotspotGrowthSloc": 10,
    "exclude": []
  }
}
```

Precedence (highest first): per-group `--quality-waived "<reason>"` → session override → `.forge/preferences.local.json` (`forge prefs -- --set quality.cleanup=report-only|off`) → `.forge/config.json` → pace preset (`thorough`/`standard`: `auto`; `brisk`/`lite`: `report-only`). Setting `"quality": { "enabled": false }` in `.forge/config.json` is a hard project kill switch that local/session preferences cannot re-enable.
