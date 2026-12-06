# Debloat

Analyze and safely remove bloat in either **`tests`** or **`code`** (strictly mutually exclusive — never both in one run), scoped to **all areas** or **one specific area**.

**Skill:** [`skills/debloat/SKILL.md`](../skills/debloat/SKILL.md)  
**Examples:** [`skills/debloat/examples.md`](../skills/debloat/examples.md)  
**Install:** `forgekit install --skills debloat` (or `debloat install`)  
**CLI:** `debloat` (part of `@izkac/forgekit`, zero extra runtime dependencies)  
**Reports:** `.debloat/` in the target repository (typically gitignored)

This skill is **standalone** and works both via slash command (`/debloat`) and natural-language invocation (`"Use the debloat skill to analyze code"`).

---

## Install (all harnesses, including Antigravity)

```bash
npm i -g @izkac/forgekit

# Install debloat for every harness:
#   ~/.agents/skills/debloat (Cursor, Codex, Copilot, Gemini CLI, opencode)
#   + symlinks for Claude Code (~/.claude/skills/debloat),
#     Windsurf (~/.codeium/windsurf/skills/debloat),
#     and Antigravity (~/.gemini/config/skills/debloat)
forgekit install --skills debloat --all-agents --force

# Or install only for specific harnesses
forgekit install --skills debloat --agents cursor,claude,antigravity --force

# Shorthand alias
debloat install --all-agents --force
```

---

## How to invoke

Ask the agent explicitly and state (or let it ask for) your **target** (`tests` or `code`), **mode** (`analyze` or `clean`), and **area**:

```text
Debloat analyze code
Debloat analyze tests for packages-cli
Debloat clean code using the latest analyze report (skip Tier 3 items)
Debloat clean tests — also approve A-004
```

### Target mutual exclusion (`tests` XOR `code`)

Never run both in one pass. If you omit the target ("debloat the repo"), the agent asks you to pick one first:

| Target | Covers | Never touches |
| --- | --- | --- |
| **`tests`** | Unit tests, integration tests, e2e tests, burst/load/perf harnesses, mock servers, fixtures, snapshots, test helpers/configs, `devDependencies`, plus table-driven test & fixture simplification | Production source code |
| **`code`** | Production/source code, dead/unused code & exports, unused/heavy production `dependencies`, obsolete shims/flags, duplication, over-abstraction, complexity hotspots, and verbose boilerplate replaceable with simpler, shorter code | Test suite (except explicitly confirmed Tier 3 cleanup of a dead-code-only test) |

### Area / module scoping

`debloat areas --target <tests|code>` auto-discovers workspaces (npm/yarn/pnpm/Cargo), top-level modules (`apps/*`, `services/*`, `packages/*`, `libs/*`, `src/*`), and standalone test harnesses (`tests/`, `e2e/`, `evals/`, `mocks/`, `perf/`, `load/`, `scripts/e2e/`).

Example output on a multi-area repo:

```bash
$ debloat areas --target tests
Discovered areas for target=tests (3 area(s), 509 file(s), 72066 SLOC):

  packages-cli                 packages/cli                   138 files    38530 SLOC  [workspace]
  evals                        evals                          344 files    27480 SLOC  [test-harness]
  scripts-e2e                  scripts/e2e                     27 files     6056 SLOC  [test-harness]

Multiple areas found — ask the user whether to run for `all` or one area ID above.
```

Whenever more than one area exists and you did not name one, the skill prints this table and asks whether to run on **`all`** or **one specific area**.

---

## Workflow

```text
Resolve target (tests XOR code) + mode (analyze | clean)
  → debloat areas --target <t>     (if >1 area and unspecified, ask: all vs one area)
  → [analyze]
      debloat new --mode analyze --target <t> --area <a>   (captures deterministic metrics)
      debloat signals --target <t> --area <a>              (finds optional analyzers & verify cmds)
      Inspect hotspots, clones, dead hints, test hygiene → write prioritized tiered actions[]
      debloat render → debloat export                      (generates .md from validated .json)
  → [clean]
      Load parent .debloat/*-analyze.json + check git status
      Run baseline verification commands (must be green before editing)
      Confirm Tier 3 items (skipped by default unless approved by ID)
      Apply Tier 1 (small batches) & Tier 2 (one by one) with per-step verification + auto-revert
      Run full post-clean verification suite
      debloat new --mode clean --target <t> --area <a> --parent <analyze-id>
      debloat render → debloat export                      (before → after delta + verification record)
```

---

## Worked CLI Example

### 1. Analyze `code` in one area

```bash
# Inspect deterministic metrics quickly (stdout or --json)
debloat scan --target code --area packages-cli

# Scaffold persisted report under .debloat/
debloat new --mode analyze --target code --area packages-cli

# Plan verification commands and detect optional installed tools (knip, depcheck, jscpd, ...)
debloat signals --target code --area packages-cli

# After filling summary + actions[] in .debloat/<id>-analyze.json:
debloat render --file .debloat/<id>-analyze.json
debloat export --file .debloat/<id>-analyze.json
```

Sample `debloat scan` output:

```text
Debloat scan — target=code, area=packages-cli (@izkac/forgekit)
  Complexity score:       47/100 (moderate) — lower is simpler
  Bloat score:            16/100 (low) — lower is leaner
  LOC without deps:       22,614 SLOC (35,589 total lines across 113 file(s))
  LOC with deps:          31,840 SLOC (22,614 own + 9,226 deps across 18 pkg(s))
  Duplication:            1621 lines (7.2%)
  Unreferenced hints:     0 file(s)
  Unused direct dep hint: 0 package(s)
```

*(If `node_modules` / local vendor sources are not installed, `LOC with deps` honestly reports `unavailable` instead of inventing a number.)*

### 2. Clean with zero-regression verification

```bash
# After baseline verification passes and approved actions are applied & verified:
debloat new --mode clean --target code --area packages-cli --parent <analyze-report-id>
debloat render --file .debloat/<id>-clean.json
debloat export --file .debloat/<id>-clean.json
```

Sample rendered `before → after` scorecard in `.debloat/<id>-clean.md`:

| Metric | Before | After | Delta |
| --- | --- | --- | --- |
| **Complexity score** (0–100, lower is simpler) | 54 (high) | 49 (moderate) | -5 |
| **Bloat score** (0–100, lower is leaner) | 48 (moderate) | 23 (low) | -25 |
| **LOC without dependencies** | 9,840 SLOC (58 files) | 9,435 SLOC (57 files) | -405 SLOC |
| **LOC with dependencies** | 64,320 SLOC | 49,715 SLOC | -14,605 SLOC |

---

## Safety Tiers in `clean`

| Risk Tier | Examples | Clean behavior |
| --- | --- | --- |
| **`safe` (Tier 1)** | Unused private helpers/imports, dead local files, orphaned fixtures/snapshots, confirmed unused deps | Applied in small batches; verified after each batch; auto-reverted on failure |
| **`refactor` (Tier 2)** | Deduplicating helpers/test setup, flattening high-complexity functions, shrinking verbose fixtures with identical assertions | Applied one action at a time; verified after each; auto-reverted on failure |
| **`confirm_required` (Tier 3)** | Public exports, feature flags/shims, mock servers, burst/load/perf harnesses, passing or unclear skipped tests | **Never auto-deleted**; skipped unless explicitly approved by Action ID (`A-###`) |

---

## Scoring Polarity & Bands

Both **Complexity score** and **Bloat score** use `0–100` where **lower is better**:

| Score | Band |
| --- | --- |
| `0–25` | `low` |
| `26–50` | `moderate` |
| `51–75` | `high` |
| `76–100` | `critical` |

Full formulas and LOC attribution rules: [`skills/debloat/reference/scoring-rubric.md`](../skills/debloat/reference/scoring-rubric.md).

---

## Commands & CI Export

| Command | Purpose |
| --- | --- |
| `debloat areas --target <tests\|code>` | Auto-discover areas/modules with file & SLOC preview |
| `debloat scan --target <tests\|code> [--area <id\|all>]` | Compute LOC (with/without deps), complexity score, and bloat score |
| `debloat signals --target <tests\|code> [--area <id\|all>]` | Plan baseline/post-clean verification commands & detect optional analyzers |
| `debloat new --mode <analyze\|clean> --target <tests\|code> [--area <id\|all>] [--parent <id>]` | Scaffold a schema-valid JSON report pre-populated with scan metrics |
| `debloat render --file <json>` | Validate JSON and generate the paired Markdown report |
| `debloat export [--file <json>] [--render-md] [--fail-on-bloat N] [--fail-on-complexity N]` | Validate, summarize, and optionally enforce CI score thresholds |
| `debloat install […]` | Alias → `forgekit install --skills debloat […]` |

**GitHub Actions sketch:**

```yaml
- name: Check debloat report thresholds
  run: debloat export --file .debloat/latest-code-clean.json --render-md --fail-on-bloat 50 --fail-on-complexity 60
```

More end-to-end examples: [`skills/debloat/examples.md`](../skills/debloat/examples.md).
