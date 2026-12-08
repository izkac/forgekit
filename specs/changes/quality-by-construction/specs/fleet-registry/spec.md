# Delta for fleet-registry

## ADDED Requirements

### Requirement: Fleet report shows quality outcomes
`forge fleet report` SHALL append to each session line whose ledger digest has quality counts a suffix `q <found>→fixed <fixed>→shipped <shipped>`, followed by the non-zero `shippedBy` counts in parentheses, and SHALL print per-project totals of found, fixed and shipped act items. Sessions without the counts SHALL render no suffix, and `--json` SHALL include the counts.

#### Scenario: Session with shipped report-only items
- GIVEN a ledger digest with `actFound` 19, `actFixed` 6, `actShipped` 13 and `shippedBy` `{ "report-only": 13 }`
- WHEN `forge fleet report` runs
- THEN that session line ends with `q 19→fixed 6→shipped 13 (report-only 13)`
