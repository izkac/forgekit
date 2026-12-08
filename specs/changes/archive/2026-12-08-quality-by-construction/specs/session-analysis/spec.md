# Delta for session-analysis

## ADDED Requirements

### Requirement: Analyze reports quality gate outcomes
`forge analyze` SHALL aggregate the quality digests of the analyzed sessions into a `quality` object: the number of sessions carrying found/fixed/shipped counts, total `found`, `fixed`, `shipped` and fix rate (`fixed / found`), `shippedBy` totals, `byKind` (per act item kind: found, fixed, shipped, fix rate), `hotspotsReduced`, act items found per 1000 added prod SLOC split by sessions whose briefs carried the quality context and sessions whose briefs did not, and the 10 newest `shipped` entries with their session slug. The text output SHALL print a "Quality gate" section with these; when no analyzed session carries the counts it SHALL say so in one line instead. The `/forge:analyze` command SHALL tell the analyst to read this section for noisy detectors (high ship rate), effective ones (high fix rate), weak shipping reasons, and the effect of the brief quality context.

#### Scenario: Detector outcomes across sessions
- GIVEN two sessions.jsonl rows whose quality digests report `hotspot_growth` found 3 / fixed 3 and `escape_hatch` found 2 / shipped 2 as `report-only`
- WHEN `forge analyze --json` runs
- THEN `quality.byKind.hotspot_growth.fixRate` is 1 and `quality.byKind.escape_hatch.shipped` is 2
- AND the text output contains a "Quality gate" section listing both kinds

#### Scenario: Sessions before the counts
- GIVEN sessions.jsonl rows without `actFound` in their quality digest
- WHEN `forge analyze` runs
- THEN the text output says no session carries quality gate outcomes yet
