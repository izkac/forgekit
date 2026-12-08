# Design

## Context

Brainstorm: `.forge/sessions/20261208T192000Z-quality-by-construction-79749f/brainstorm/notes.md`.
Implementer briefs are written by the coordinator from
`skills/forge/subagents/implementer-prompt.md`; placeholders such as
`{KNOWN_FALSE}` are filled from CLI output. The quality gate measures a
base-vs-head diff per group (`assessRange` → `detectComplexityDelta`, added-line
scanners) and records `quality.json` per group.

## Decisions

- Decision: brief context is a CLI (`forge quality context`) pasted into
  `{QUALITY_CONTEXT}`, not a hook.
  - Alternatives considered: coordinator writes it by hand; a hook injects it.
  - Rationale: deterministic, testable, and the rules are generated from the
    same resolved thresholds the gate checks, so brief and gate cannot disagree.
- Decision: hotspot = base function cyclomatic ≥ `hotspotCyclomatic` (40) or
  SLOC ≥ `hotspotSloc` (200); growth = Δcyclomatic ≥ 1 or ΔSLOC ≥
  `hotspotGrowthSloc` (10). Prod only. `hotspot_growth` replaces
  `worsened_function` for that function.
  - Alternatives considered: any change at all (too noisy for renames /
    argument passing); cyclomatic only (misses long flat functions).
  - Rationale: +1 is exactly the measured creep.
- Decision: reuse candidates by shared name words. Words come from planned
  file basenames and identifiers in `--text` (split on case, `_`, `-`, `.`;
  words shorter than 3 chars and a small stop list dropped). Candidates are
  tracked files in the same top-level directory as a planned file (or the whole
  repo when the planned file is at the root), excluding the planned files and
  tests, ranked by shared-word count, then path; plus functions of those files
  whose name shares a word. Cap 8 entries.
  - Alternatives considered: sibling files only (misses the measured helm case,
    which was in another directory); skip (detect only after writing).
- Decision: escape hatches are matched per added prod line by language
  family (JS/TS, Rust, Python). Justification = text after ` -- ` on an
  eslint-disable line, or a `why:` / `reason:` / `SAFETY:` comment on the same
  line or the line above → `note`. `.expect("…")` → `note`.
- Decision: found / fixed / shipped come from existing group reports: found =
  act items in the initial report; shipped = act items in the active (after ??
  initial) report; fixed = max(0, found − shipped) when the report has an
  `after`, else 0. `shippedBy` counts shipped items by group disposition
  (`report-only`, `waived`, `reverted`, `applied`, `none`).

## Risks / Trade-offs

- More `act` items on existing projects → more cleanup dispatches. Bounded by
  the existing one-pass cleaner and the report-only/waiver path.
- Name-word reuse matching is heuristic; capped at 8 so a bad match costs a
  few brief lines. `ponytail:` comment names the upgrade path (symbol index).
- Function matching is by name, so a renamed hotspot that grows is seen as new.
