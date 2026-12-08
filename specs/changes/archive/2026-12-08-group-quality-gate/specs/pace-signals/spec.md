# Delta for pace-signals

## ADDED Requirements

### Requirement: Pace presets scale quality cleanup while keeping measurement on
`preferences.defaults.json` and `preferences.mjs` SHALL include `quality` as a first-class knob family alongside `review`, `verify`, `models`, and `brainstorm` in both `expandPace` and `resolveEffectivePreferences`.

Every pace preset SHALL keep `quality.measure` enabled (`true`). Presets SHALL scale `quality.cleanup`:
- `thorough` and `standard`: `quality.cleanup` = `"auto"`
- `brisk` and `lite`: `quality.cleanup` = `"report-only"`

Users SHALL be able to override `quality.cleanup` via `forge prefs -- --set quality.cleanup=off|report-only|auto` and per-session `preferencesOverride`, subject to the project `.forge/config.json` `quality.enabled: false` hard kill switch.

#### Scenario: Brisk and lite presets run measurement without auto-cleanup
- GIVEN default preferences with no local overrides
- WHEN `expandPace` expands `brisk` and `lite`
- THEN `quality.measure` is `true` and `quality.cleanup` is `"report-only"`

#### Scenario: Local preference override resolves cleanly
- GIVEN `.forge/preferences.local.json` sets `quality.cleanup = "off"`
- WHEN `resolveEffectivePreferences` runs under `standard` pace
- THEN `effective.quality.cleanup` is `"off"` while `effective.quality.measure` remains `true`
