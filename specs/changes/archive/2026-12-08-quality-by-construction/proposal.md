# Quality by construction

## Why

The group quality gate finds problems after the code is written, and until
0.3.74 its cleanup step never ran — which nobody could see, because nothing
records whether `act` items are fixed or shipped. Measured on 2026-12-08:
already-huge functions keep growing by small steps that `worsened_function`
lets through (helm `handle_command_core` 159→161, `cached_folder_search_result`
52→55), new code copies existing modules from other directories (helm's recent
store copied `suggestions/store.rs`), and escape hatches (`eslint-disable`,
`@ts-ignore`, `as any`, `#[allow]`, `.unwrap()`, `# noqa`) are not detected.

## What Changes

- New `forge quality context --files <paths> [--text "<task text>"]` prints a
  Markdown block for implementer briefs: code rules generated from the gate's
  own thresholds, hotspots in the planned files, and up to 8 reuse candidates.
  `implementer-prompt.md` gains a `{QUALITY_CONTEXT}` placeholder filled from it.
- Hotspot ratchet: a prod function whose base version is a hotspot (cyclomatic
  ≥ 40 or SLOC ≥ 200, configurable) and grows by ≥ 1 cyclomatic or ≥ 10 SLOC
  emits an `act` `hotspot_growth` item; shrinking hotspots are recorded.
- Escape-hatch detector on added prod lines (`act` `escape_hatch`), demoted to
  `note` when justified on the line or the line above; `.expect("…")` is a
  `note`. Empty catch in prod becomes `act`.
- Found / fixed / shipped `act` counts per session in the session summary and
  the `.forge/sessions.jsonl` digest, shown per session and per project in
  `forge fleet report`.

## Capabilities

- `quality-gate`: hotspot ratchet, escape hatches, brief context, found/fixed/shipped — delta at `specs/quality-gate/spec.md`
- `fleet-registry`: quality trend in `forge fleet report` — delta at `specs/fleet-registry/spec.md`

## Impact

`packages/cli/src/quality-detectors.mjs`, `quality-config.mjs`,
`quality-report.mjs`, new `quality-context.mjs`, `quality-cli.mjs`,
`fleet-report.mjs`, `skills/forge/subagents/implementer-prompt.md`,
`skills/forge/phases/implement.md`, `skills/forge/references/quality.md`.
More `act` items in existing projects (hotspot growth, escape hatches, prod
empty catch); they follow the existing disposition/waiver path, so group close
behaves as today for report-only and waived groups.
