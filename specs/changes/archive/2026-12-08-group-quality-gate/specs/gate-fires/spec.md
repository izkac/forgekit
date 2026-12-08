# Delta for gate-fires

## ADDED Requirements

### Requirement: Group quality gate refusals are registered and logged
`GATE_IDS` in `packages/cli/src/gate-fires.mjs` SHALL include `group-quality`. Whenever `forge group close` refuses at the `quality` process gate (missing/stale `quality.json`, unaddressed `act` report without disposition/waiver, or applied cleanup lacking a newer green `--scope group` stamp), it SHALL record a `group-quality` gate fire via `recordGateFire`. `forge fires` SHALL list `group-quality` even when its count is zero.

#### Scenario: Zero-fire list includes group-quality
- GIVEN an empty gate-fires log
- WHEN `forge fires --json` runs
- THEN `group-quality` appears with `fires: 0`

#### Scenario: Group close quality refusal logs a fire
- GIVEN a behavior group closing without `quality.json`
- WHEN `forge group close` refuses at step `"quality"`
- THEN a `group-quality` line carrying `sessionId` is appended to `gate-fires.jsonl`
