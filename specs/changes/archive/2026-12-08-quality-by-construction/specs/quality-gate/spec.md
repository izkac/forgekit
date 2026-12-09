# Delta for quality-gate

## ADDED Requirements

### Requirement: Hotspot ratchet
`forge quality` SHALL treat a prod function whose base version has cyclomatic complexity ≥ `hotspotCyclomatic` (default `40`) or SLOC ≥ `hotspotSloc` (default `200`) as a hotspot. When a hotspot grows by cyclomatic ≥ 1 or SLOC ≥ `hotspotGrowthSloc` (default `10`), it SHALL emit an `act` item of kind `hotspot_growth` naming the before→after metrics, instead of a `worsened_function` item for that function. A hotspot whose cyclomatic or SLOC decreased SHALL be listed in `complexity.hotspotsReduced`. Test files SHALL NOT produce `hotspot_growth`. The thresholds SHALL be configurable under `.forge/config.json` → `quality`.

#### Scenario: One extra branch in a hotspot is actionable
- GIVEN a prod function with cyclomatic 41 at the group base
- WHEN the group adds one `if` to it
- THEN `forge quality assess --group` reports an `act` `hotspot_growth` item for that function
- AND no `worsened_function` item for it

#### Scenario: Shrinking a hotspot is recorded
- GIVEN a prod function with cyclomatic 45 at the group base
- WHEN the group extracts logic so it drops to 30
- THEN no `hotspot_growth` item is emitted
- AND `complexity.hotspotsReduced` lists the function with before and after cyclomatic

### Requirement: Escape hatches on added lines
`forge quality` SHALL emit an `act` item of kind `escape_hatch` for an added line in a prod file containing `eslint-disable`, `@ts-ignore`, `@ts-expect-error`, `as any`, a Rust `#[allow(` / `#![allow(` attribute, Rust `.unwrap()`, `# type: ignore`, or `# noqa`. The item SHALL be a `note` when the same line or the line above carries a justification (` -- <reason>` on an eslint-disable line, or a `why:`, `reason:` or `SAFETY:` comment). Rust `.expect("…")` SHALL be a `note`. An empty catch block (no statement and no comment) in a prod file SHALL be an `act` item; test files are not checked for it.

#### Scenario: Unjustified suppression is actionable
- GIVEN a group adds `// eslint-disable-next-line no-console` to a prod file
- WHEN `forge quality assess --group` runs
- THEN an `act` `escape_hatch` item names that file and line

#### Scenario: Justified suppression is a note
- GIVEN a group adds `// eslint-disable-next-line no-console -- CLI output is the product`
- WHEN `forge quality assess --group` runs
- THEN the `escape_hatch` item for that line is a `note`

### Requirement: Quality context for implementer briefs
`forge quality context --files <paths> [--text "<task text>"]` SHALL print a Markdown block with: a "Code rules (checked at group close)" section whose numbers come from the resolved quality thresholds; a "Hotspots in planned files" section listing existing functions in the given files that meet the hotspot thresholds with file, line, cyclomatic and SLOC; and a "Reuse candidates" section listing at most 8 existing tracked non-test files or functions that share a name word with the planned file names or identifiers in the task text, searched across the planned file's top-level directory. Missing files SHALL be reported as not found without failing; `--json` SHALL print the same data as JSON. The implementer brief template SHALL include a `{QUALITY_CONTEXT}` placeholder filled from this command.

#### Scenario: Cross-directory reuse candidate is listed
- GIVEN a repo with `crates/core/src/suggestions/store.rs`
- WHEN `forge quality context --files crates/core/src/workspace/recent_store.rs` runs
- THEN the reuse candidates include `crates/core/src/suggestions/store.rs`

#### Scenario: Rules follow configured thresholds
- GIVEN `.forge/config.json` sets `quality.maxCyclomaticActionable` to 12
- WHEN `forge quality context --files src/a.mjs` runs
- THEN the code rules state a cyclomatic limit below 12

### Requirement: Found, fixed and shipped act counts
The session quality summary SHALL report, per group and in total, `actFound` (act items in the group's initial assessment), `actShipped` (act items in its active assessment), `actFixed` (`actFound − actShipped`, floored at 0, when the group was re-assessed after cleanup, else 0) and `shippedBy` (shipped act items counted by the group's disposition). The `.forge/sessions.jsonl` quality digest SHALL carry `actFound`, `actFixed`, `actShipped` and `shippedBy`.

#### Scenario: Cleanup that fixes some items
- GIVEN a group whose initial assessment had 5 act items and whose re-assessment after cleanup has 2, with disposition `applied`
- WHEN the session quality summary is computed
- THEN the group reports `actFound` 5, `actFixed` 3, `actShipped` 2 and `shippedBy.applied` 2

### Requirement: Detection and fix outcome log
The session quality summary and the `.forge/sessions.jsonl` quality digest SHALL log, so outcomes stay analyzable after the session directory is cleaned up:
- `actByKind`: per act item kind, `found`, `fixed` and `shipped`, counted per group with the same rules as the totals (fixed only when the group was re-assessed);
- `shipped`: for each group that shipped act items, its group name, disposition, the disposition reason (at most 200 characters) and the shipped item kinds;
- `hotspotsReduced`: the number of hotspot functions that shrank;
- `briefContext`: the number of unit briefs (`tasks/*/brief.md`) and how many of them carry the quality context (`### Code rules (checked at group close)`).
The Markdown session summary SHALL show found, fixed and shipped per group.

#### Scenario: Per-kind outcomes and shipped reasons are logged
- GIVEN a group that found 2 `hotspot_growth` and 1 `escape_hatch` act items, and after cleanup ships only the `escape_hatch` as `report-only` with reason "lint rule is wrong here"
- WHEN the session is scored
- THEN the digest's `actByKind.hotspot_growth` is `{ found: 2, fixed: 2, shipped: 0 }` and `actByKind.escape_hatch` is `{ found: 1, fixed: 0, shipped: 1 }`
- AND `shipped` holds that group with disposition `report-only`, the reason and kinds `["escape_hatch"]`

## MODIFIED Requirements

### Requirement: Actionable bloat items are separated from advisory notes
Every finding emitted by `forge quality` SHALL carry a stable id (`Q-001`, …), a location (`file`, `line`), a metric, and a bucket: `act` (clear, mechanical, fix before review) or `note` (heuristic or design judgment for the reviewer).

The `act` bucket SHALL cover:
- intra-diff duplicate blocks overlapping added lines (scanning prod and test files separately)
- diff-vs-repo duplicate blocks overlapping added lines against same-area, same-extension tracked files (with whole-repo matching run once at session level)
- newly added private helpers or non-entrypoint files with zero references outside their definition (excluding declared `package.json` entrypoints and `spine.json` runtime owners)
- added commented-out code, debug output statements in non-CLI code, and newly added `TODO`/`FIXME`/`HACK` markers with no matching `forge defer` or `forge finding` entry
- newly added test hygiene defects (`.skip`/`.only`, sleep calls, assertion-free new test files)
- `hotspot_growth` (see "Hotspot ratchet") and unjustified `escape_hatch` items on added prod lines (see "Escape hatches on added lines")
- an empty `catch` block with no statement and no comment in a prod file (test files are not checked for it)

The `note` bucket SHALL cover single-use abstractions (new exported symbol/wrapper/file with at most one caller), files outside `brief.md`/`tasks.md` scope, oversized group diffs (`> 600` added prod SLOC), new direct dependencies, newly added public exports, extreme test-to-prod ratios, escape hatches with a written reason and Rust `.expect("…")`, and smoke-level token/secret pattern matches.

The report verdict SHALL be `act` when at least one `act` item exists, `note` when only `note` items exist, and `clean` otherwise.

#### Scenario: Added duplicate and debug print produce an actionable verdict
- GIVEN a group diff that duplicates an 8-line block from a sibling module in the same area and adds a `console.log`
- WHEN `forge quality assess --group group-02 --json` runs
- THEN `verdict` is `"act"`
- AND `items` lists both findings with bucket `"act"`, file paths, and line numbers

#### Scenario: Unregistered TODO is flagged while deferred TODO is not
- GIVEN a group diff with two added `TODO` lines, one registered via `forge defer add` and one unregistered
- WHEN `forge quality assess` runs
- THEN only the unregistered `TODO` is emitted as an `act` item
