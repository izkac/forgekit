# Pre-review quality gate (`forge quality`)

`forge quality` measures change size, delta complexity, duplication, and bloat over a git diff range plus untracked files, reusing the deterministic engine in `packages/cli/src/debloat/`.

## Commands

```bash
forge quality --worktree [--session <id>] [--json]      # implementer REFACTOR self-check
forge quality assess --group <name> [--tasks <ids>]     # writes tasks/<group>/quality.{json,md}
forge quality assess --session [--session <id>]         # whole-change rollup + whole-repo dup scan
forge quality summary [--session <id>] [--json]         # renders quality-summary.{json,md}
forge quality --range <a>..<b> [--json]                 # ad-hoc range check (no session needed)
```

## Two buckets (`act` vs `note`)

- **`act` (clear, fix before review):** intra-diff duplication, diff-vs-repo duplication (same area per group; whole repo once at verify), new/worsened functions over threshold (cyclomatic `≥ 15`, SLOC `> 60`, body nesting `≥ 4`), dead new private helpers/files, commented-out code, debug prints in non-CLI files, unregistered `TODO`/`FIXME`, and new test hygiene flaws (`.skip`/`.only`, sleeps, assertion-free new test files).
- **`note` (reviewer judgment — never auto-cleaned):** single-use abstractions, scope-creep files outside `brief.md`/`tasks.md`, oversized groups (`> 600` added prod SLOC), new direct dependencies, new public exports, extreme test:prod ratios, empty `catch` hints, and smoke-level token/key patterns.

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
4. **Hard gate on process, advisory on numbers:** `forge group close` refuses before committing only on missing/stale `quality.json` (`diffHash`), unaddressed `act` items without disposition/waiver, or applied cleanup lacking a newer green `--scope group` stamp. Refusals log a `group-quality` gate fire.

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
    "exclude": []
  }
}
```

Precedence (highest first): per-group `--quality-waived "<reason>"` → session override → `.forge/preferences.local.json` (`forge prefs -- --set quality.cleanup=report-only|off`) → `.forge/config.json` → pace preset (`thorough`/`standard`: `auto`; `brisk`/`lite`: `report-only`). Setting `"quality": { "enabled": false }` in `.forge/config.json` is a hard project kill switch that local/session preferences cannot re-enable.
