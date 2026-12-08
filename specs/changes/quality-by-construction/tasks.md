# Tasks

## 1. Gate detectors
- [x] 1.1 Hotspot ratchet: `hotspotCyclomatic` / `hotspotSloc` / `hotspotGrowthSloc` thresholds in `packages/cli/src/quality-config.mjs` and `quality.mjs` defaults; `hotspot_growth` act item and `complexity.hotspotsReduced` in `packages/cli/src/quality-detectors.mjs` (prod only, replaces `worsened_function` for that function). Tests in `packages/cli/src/quality.test.mjs`: +1 cyclomatic on a 40+ function → act; +10 SLOC on a 200+ SLOC function → act; shrink → hotspotsReduced; non-hotspot +1 → no item; test file hotspot → no item.
- [x] 1.2 Escape-hatch detector: `escape_hatch` items on added prod lines (eslint-disable*, @ts-ignore, @ts-expect-error, `as any`, `#[allow(…)]`, `.unwrap()`, `# type: ignore`, `# noqa`), justified → note, `.expect("…")` → note; empty catch in prod → act (tests not checked). Tests in `packages/cli/src/quality.test.mjs`.

## 2. Implementer brief context
- [x] 2.1 `forge quality context --files <a,b> [--text "<task text>"] [--session <id>] [--json]` in new `packages/cli/src/quality-context.mjs`, wired through `quality-cli.mjs`: code rules from resolved thresholds, hotspots in planned files, up to 8 reuse candidates (cross-directory match). Tests in `packages/cli/src/quality-context.test.mjs`.
- [x] 2.2 `{QUALITY_CONTEXT}` placeholder in `skills/forge/subagents/implementer-prompt.md`, fill instruction in `skills/forge/phases/implement.md`, rules + new item kinds in `skills/forge/references/quality.md`.

## 3. Found / fixed / shipped
- [x] 3.1 `actFound`, `actFixed`, `actShipped`, `shippedBy` in `summarizeSessionQuality` groups/totals and `compactQualityDigest` (`packages/cli/src/quality-report.mjs`). Tests in `packages/cli/src/quality-score.test.mjs`.
- [x] 3.2 `forge fleet report` per-session `q <found>→fixed <n>→shipped <n> (<disposition> <n>)` suffix and per-project totals, `—` when absent (`packages/cli/src/fleet-report.mjs`). Tests in `packages/cli/src/fleet-report.test.mjs`.

## 4. Product loop
- [x] 4.1 `scripts/e2e/quality-by-construction.mjs` + `e2e.json`: drives the shipped binary through `forge quality context` (rules, hotspot, cross-directory reuse candidate), `forge quality assess --group` on a hotspot growth + escape hatch (act items), cleanup re-assess, `forge quality summary` counts, and `forge fleet report` line. Green `forge e2e run`.

## 5. Outcome log and analysis
- [ ] 5.1 Detection and fix outcome log: `actByKind`, `shipped` (group, disposition, reason ≤ 200 chars, kinds), `hotspotsReduced`, `briefContext` in `summarizeSessionQuality` and `compactQualityDigest`; Markdown session summary shows found / fixed / shipped per group (`packages/cli/src/quality-report.mjs`). Tests in `packages/cli/src/quality-score.test.mjs`.
- [ ] 5.2 `forge analyze` quality section: `quality` object in `buildAnalysis`, "Quality gate" text section in `formatAnalysis` (`packages/cli/src/analyze.mjs`); `/forge:analyze` guidance in `templates/project/claude/commands/forge-analyze.md` and `templates/project/cursor/commands/forge-analyze.md`. Tests in `packages/cli/src/analyze.test.mjs`; extend `scripts/e2e/quality-by-construction.mjs` to assert `forge analyze --json` quality outcomes.
