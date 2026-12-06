---
name: debloat
description: >-
  Analyzes and safely cleans bloat in either tests OR production code (strictly
  mutually exclusive — never both in one run). Auto-discovers repository areas
  and asks whether to scope to all areas or a single area when multiple exist.
  In `analyze` mode, produces a concise persisted report under .debloat/ with
  complexity score (0-100, lower is simpler), bloat score (0-100, lower is
  leaner), lines of code without dependencies and with dependencies, and a
  prioritized risk-tiered action plan. In `clean` mode, executes the persisted
  plan with baseline and post-clean verification, tiered confirmation, and
  automatic rollback on failure so nothing ever breaks or loses active features.
  Invoke ONLY when the user explicitly invokes /debloat or asks to debloat,
  trim, audit bloat, find dead code/tests, clean up unused tests/mocks/fixtures/harnesses,
  or reduce code/test complexity. Do not auto-run on unrelated coding tasks.
---

# Debloat

Analyze and safely remove bloat in a repository — for **either `tests` or `code`**, scoped to **all areas or one area**, in **either `analyze` or `clean` mode**.

Four hard rules govern every run:

1. **Mutually exclusive targets** — every run targets **either `tests` or `code`**, never both at the same time. If the user asks to "debloat everything" or omits the target, ask them to pick **`tests`** or **`code`** first (and run the other in a separate pass if desired).
2. **Area scoping** — run `debloat areas --target <tests|code>` first. Whenever **more than one area** exists and the user did not explicitly name an area (or `all`), show the discovered areas table (files + SLOC) and ask whether to run for **all areas** or **one specific area**.
3. **Grounded metrics** — never guess or hand-count LOC, complexity, or bloat scores. Always run `debloat new` / `debloat scan` so metrics are deterministic and reproducible, and always render `.md` from the validated `.json` via `debloat render`.
4. **Zero-regression safety invariant (`clean`)** — `clean` must **never** break behavior, introduce regressions, or delete an active feature. Always run baseline checks before editing, enforce tiered confirmation (never auto-delete Tier 3 items), verify after each batch/action, revert immediately on failure, and prove `before → after` delta with a post-clean scan.

---

## Step 1 — Resolve Target, Mode, and Area

Resolve these three inputs before inspecting or changing files:

1. **Target** (`tests` XOR `code`):
   - **`tests`**: unit tests, integration tests, e2e tests, burst/load/perf harnesses, mock servers, fixtures, snapshots, test helpers/configs — anything used for testing and assuring code quality.
   - **`code`**: production/source code — dead/unused code, unused exports/files/dependencies, obsolete shims/flags, duplication, over-abstraction, complexity hotspots, oversized modules.
   - If omitted or ambiguous ("clean up the repo"), **stop and ask** the user: `tests` or `code`?
2. **Mode** (`analyze` | `clean`):
   - Default to **`analyze`** unless the user explicitly asked to clean/apply/remove bloat.
   - **`clean`** requires a persisted `.debloat/*-<target>-<area>-analyze.json` report. If none exists for the chosen target & area, run **`analyze`** first and get approval before switching to `clean`.
3. **Area**:
   - Run:
     ```bash
     debloat areas --target <tests|code>
     ```
   - If `multiple_areas` is true and the user did not already specify an area (or `all`), list the areas returned by `debloat areas` and ask: **all areas** or **one specific area**?

---

## Mode A — `analyze`

Goal: produce a clean, concise, evidence-backed report + prioritized action plan persisted in `.debloat/` — covering **both** dead/unused bloat removal **and** concrete, actionable recommendations on **how to reduce lines of code and simplify the codebase/test suite while keeping the exact same behavior and features**.

### Workflow

1. **Scaffold report with deterministic metrics**:
   ```bash
   debloat new --mode analyze --target <tests|code> --area <id|all>
   ```
   This captures `head_sha`, computes LOC without dependencies and LOC with dependencies, Complexity Score (`0–100`, lower = simpler), Bloat Score (`0–100`, lower = leaner), `simplification_candidates` (complex/long functions, duplicate blocks, oversized files, heavy direct deps), unreferenced file hints, unused direct dep hints, and (for `tests`) test hygiene breakdown, writing `.debloat/<stamp>-<target>-<area>-analyze.json`.
2. **Check optional analyzers**:
   ```bash
   debloat signals --target <tests|code> --area <id|all>
   ```
   If optional static analyzers (`knip`, `depcheck`, `ts-prune`, `jscpd`, `madge`, etc.) are already installed in the repo, run the relevant read-only command(s) for extra precision. Never install new packages just to analyze.
3. **Inspect hotspots & design concrete LOC-reduction / simplification recommendations**:
   - For `target=code`: read [reference/analyze-code.md](reference/analyze-code.md).
   - For `target=tests`: read [reference/analyze-tests.md](reference/analyze-tests.md).
   - For score formulas and bands: see [reference/scoring-rubric.md](reference/scoring-rubric.md).
   - **Never stop at dead-code hints.** Always inspect `complexity.hotspots`, `simplification_candidates`, `bloat.duplication.clusters`, and oversized files to recommend **concrete ways to write less code and simpler code with the exact same behavior and features** (e.g., lookup tables instead of repetitive `if`/`else` chains, guard clauses to flatten nesting, collapsing pass-through wrappers, extracting shared helpers for genuine duplicates, replacing heavy single-feature deps with stdlib, converting repetitive tests into table-driven tests).
   - Verify deterministic hints before promoting them into actions — distinguish truly dead/unused items from dynamically loaded code, public package APIs, or manually invoked harnesses.
4. **Author concrete, behavior-preserving actions (`A-001`, `A-002`, …)**:
   - Every action must specify:
     - `estimated_loc_saved` (own SLOC reduction) and/or `estimated_dep_loc_saved` (dep SLOC reduction)
     - `proposed_change`: exact, concrete rewrite/simplification or removal step — never vague advice like "refactor this module"
     - `complexity_impact`: how branching, nesting, indirection, or cognitive load drops (e.g., `"flattens depth 6 → 2, cyclomatic 24 → 8"`)
     - `behavior_guarantee`: why observable behavior, API contracts, and active features remain 100% identical
   - Assign a risk tier to every action:
     - `safe` (**Tier 1**): provably dead/unused private code, imports, orphaned fixtures/snapshots, or unused deps with zero references.
     - `refactor` (**Tier 2**): behavior-preserving LOC reduction & simplification (cutting verbose boilerplate, flattening deep nesting, collapsing pass-through abstractions, deduplicating helpers/test setup, table-driven test consolidation, replacing trivial heavy deps with stdlib).
     - `confirm_required` (**Tier 3**): ambiguous or externally reachable items (public exports, feature flags, mock servers, load/burst harnesses, tests that may guard subtle edge cases).
5. **Persist, render, and validate**:
   - Fill `summary.headline`, `summary.top_findings`, and `actions[]` in the scaffolded JSON (conforming to [reference/report-schema.json](reference/report-schema.json)). Never edit the deterministic `metrics` block by hand.
   - Generate Markdown and validate:
     ```bash
     debloat render --file .debloat/<id>-analyze.json
     debloat export --file .debloat/<id>-analyze.json
     ```
6. **Present concise results** to the user:
   - Complexity score (`0–100`, band)
   - Bloat score (`0–100`, band)
   - LOC without dependencies and LOC with dependencies (noting `unavailable` honestly if deps aren't materialized)
   - Projected LOC reduction (`-N own SLOC`, `-M dep SLOC`) and top concrete **simplification & LOC-reduction recommendations** grouped by risk tier (explicitly noting how behavior stays identical)
   - Link to the generated `.debloat/<id>-analyze.md` report and ask if they want to proceed with `clean` (and which Tier 3 items, if any, they approve).

**Never modify repository source or test files during `analyze`.**

---

## Mode B — `clean`

Goal: execute the persisted analyze action plan so the codebase/test suite works **identically** while being leaner and more efficient — with zero regressions.

Read [reference/clean-protocol.md](reference/clean-protocol.md) in full before making any edit.

### Summary of the mandatory clean sequence

1. **Locate parent analyze report** (`.debloat/*-<target>-<area>-analyze.json`) and check `git status` + whether `HEAD` moved since analysis. Warn and confirm if the working tree has unrelated edits.
2. **Run baseline verification first** using the commands from `debloat signals --target <tests|code> --area <id|all>` (typecheck, lint, test, build). If baseline fails, **stop** and report to the user — never clean over a broken baseline without explicit sign-off.
3. **Confirm scope & Tier 3 items** before touching code:
   - Tier 1 (`safe`) and Tier 2 (`refactor`) can proceed once the user invokes `clean`.
   - Tier 3 (`confirm_required`) items are **skipped by default** unless the user explicitly approves them by ID.
4. **Apply in small verified increments**:
   - Tier 1 in small cohesive batches; Tier 2 one action at a time.
   - Verify after every batch/action. If any check fails or a test regresses, **revert only that batch/action immediately**, mark its status `reverted` with the failure summary, and keep the tree green.
   - Never weaken assertions, skip tests, or remove active features to make a check pass.
5. **Post-clean verification + delta report**:
   - Run the full baseline verification suite after all edits.
   - Scaffold the linked clean report (which automatically re-scans metrics and computes `before → after` delta):
     ```bash
     debloat new --mode clean --target <tests|code> --area <id|all> --parent <analyze-report-id>
     ```
   - Update each action's final `status` (`applied` | `skipped` | `deferred` | `reverted`) and `outcome_note`, record `verification.baseline` and `verification.post_clean`, fill `summary`, then run:
     ```bash
     debloat render --file .debloat/<id>-clean.json
     debloat export --file .debloat/<id>-clean.json
     ```
6. **Report `before → after` results** concisely: LOC without deps, LOC with deps, complexity score, bloat score, actions applied/skipped/reverted, and verification proof.

---

## Additional resources

- [reference/analyze-code.md](reference/analyze-code.md) — checklist for `--target code`
- [reference/analyze-tests.md](reference/analyze-tests.md) — checklist for `--target tests`
- [reference/clean-protocol.md](reference/clean-protocol.md) — strict safety invariant, tiered confirmation, verification & rollback protocol
- [reference/scoring-rubric.md](reference/scoring-rubric.md) — how complexity score, bloat score, and LOC with/without deps are computed
- [reference/report-schema.json](reference/report-schema.json) — JSON schema for `.debloat/` reports
- [examples.md](examples.md) — worked analyze, clean, rollback, and CI examples
