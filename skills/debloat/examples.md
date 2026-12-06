# Debloat — worked examples

## 1. Omitted target (mutual exclusion prompt)

**User:** "Debloat this repo — it feels bloated."

**Agent:**

Targets are mutually exclusive (`tests` or `code`, never both in one run). Before scanning, ask:

> Which target should I analyze first: **`tests`** (unit/integration/e2e tests, burst/load harnesses, mock servers, fixtures, snapshots, test helpers) or **`code`** (production source code, unused deps/exports/files, duplication, complexity)? We can run the other in a separate pass afterward.

---

## 2. Multi-area discovery & scoping (`code` analyze)

**User:** "Analyze code bloat."

**Agent:**

1. Run area discovery:
   ```bash
   debloat areas --target code
   ```
   Output:
   ```text
   Discovered areas for target=code (3 area(s), 142 file(s), 19420 SLOC):

     services-billing             services/billing               58 files     9840 SLOC  [workspace]
     services-checkout            services/checkout              51 files     7210 SLOC  [workspace]
     packages-shared              packages/shared                33 files     2370 SLOC  [workspace]

   Multiple areas found — ask the user whether to run for `all` or one area ID above.
   ```
2. Ask the user: run for **all areas** or **one area** (e.g., `services-billing`)?
3. **User:** "Just `services-billing`."
4. Scaffold deterministic report + check optional tools:
   ```bash
   debloat new --mode analyze --target code --area services-billing
   debloat signals --target code --area services-billing
   ```
5. Inspect hotspots, duplicate clusters, unreferenced files, and unused direct deps using `reference/analyze-code.md`, then populate `summary` and risk-tiered `actions[]` in `.debloat/20261206T110000Z-code-services-billing-analyze.json`.
6. Render and validate:
   ```bash
   debloat render --file .debloat/20261206T110000Z-code-services-billing-analyze.json
   debloat export --file .debloat/20261206T110000Z-code-services-billing-analyze.json
   ```

**Excerpt — concise report summary presented to the user:**

| Metric | Value | Notes |
| --- | --- | --- |
| **Complexity score** (0–100, lower is simpler) | **54** (high) | mean cyclo 6.2, p95 18, max depth 6 |
| **Bloat score** (0–100, lower is leaner) | **48** (moderate) | dup 11.4%, 3 unreferenced file hints, 2 unused deps |
| **LOC without dependencies** | **9,840** SLOC | 12,110 total lines across 58 files |
| **LOC with dependencies** | **64,320** SLOC | 54,480 dep SLOC across 29 pkg(s) (8 direct, 21 transitive) |

Prioritized actions (projected **-525 own SLOC (-5.3%)**, **-14,200 dep SLOC**, same features & behavior):
- **Tier 1 (`safe`)**:
  - `A-001` (`unused_file`, **-310 SLOC**): Delete dead `services/billing/src/legacy-tax-v1.ts` (zero references).
  - `A-002` (`unused_dependency`, **-14,200 dep SLOC**): Remove unused direct dep `lodash`.
- **Tier 2 (`refactor` — simplify & cut LOC, exact same behavior)**:
  - `A-003` (`duplication`, **-95 SLOC**): Extract duplicated invoice normalization block across 3 handlers into `normalizeInvoiceInput()`. *Behavior preserved*: identical output fields and validation errors.
  - `A-004` (`complexity_hotspot`, **-45 SLOC**): Flatten deeply nested `reconcileLedger` using early-return guard clauses and extract `applyCreditDelta()`. *Complexity impact*: max depth `6 → 2`, cyclomatic `24 → 8`. *Behavior preserved*: all 18 ledger edge-case tests pass unchanged.
  - `A-005` (`verbose_boilerplate`, **-75 SLOC**): Replace 90-line `if/else if` tax-jurisdiction status mapper with a 15-line lookup table (`TAX_RULES_BY_COUNTRY`). *Complexity impact*: cyclomatic `16 → 2`. *Behavior preserved*: identical mapping for every jurisdiction code and fallback error.
- **Tier 3 (`confirm_required`)**:
  - `A-006` (`obsolete_shim_or_flag`, **-40 SLOC**): Remove exported `USE_LEGACY_INVOICE_PDF` flag & branch (externally toggleable env var — requires explicit approval).

---

## 3. Test-suite analysis (`tests` analyze)

**User:** "Analyze test bloat across all areas."

**Agent:**

1. Target (`tests`) and area (`all`) are both explicit — proceed directly:
   ```bash
   debloat areas --target tests
   debloat new --mode analyze --target tests --area all
   debloat signals --target tests --area all
   ```
2. Inspect `tests_breakdown` (`unit_or_spec`, `integration_or_e2e`, `perf_load_burst`, `mock_or_stub`, `fixture_or_snapshot`, `test_helper_or_config`) and hygiene signals (`skipped_tests`, `sleep_calls`, `assertion_free_test_files`, `unreferenced_candidates`).
3. Classify actions carefully:
   - `A-001` (`safe` / `bloated_fixture_or_snapshot`): delete 3 unreferenced JSON fixtures under `tests/__fixtures__/v1-archive/` (~1,420 SLOC).
   - `A-002` (`safe` / `unused_test_dependency`): remove lingering `jest` + `ts-jest` from `devDependencies` after Vitest migration (~28,900 dep SLOC).
   - `A-003` (`refactor` / `duplicate_test_setup`): extract identical 22-line test server bootstrap repeated across 9 integration specs into `tests/helpers/boot-app.ts` (~160 SLOC).
   - `A-004` (`confirm_required` / `orphaned_perf_or_load_harness`): `perf/burst-v1.k6.js` targets removed `/v1/quote` route and is not in CI — ask before deleting.
   - `A-005` (`confirm_required` / `orphaned_mock_server`): `mocks/legacy-stripe-mock.mjs` has no imports — ask before deleting in case developers run it manually.
4. `debloat render` + `debloat export`.

---

## 4. Safe `clean` with tiered confirmation & automatic rollback

**User:** "Clean `services-billing` code based on that analyze report. Skip A-005 for now."

**Agent:**

1. **Pre-flight**:
   - Load `.debloat/20261206T110000Z-code-services-billing-analyze.json`.
   - Confirm `git status` is clean.
   - Run baseline verification from `debloat signals`:
     - `npm run typecheck --workspace=@acme/billing` → **pass**
     - `npm run lint --workspace=@acme/billing` → **pass**
     - `npm run test --workspace=@acme/billing` → **pass** (118 passed)
2. **Tiered execution**:
   - **Tier 1 batch (`A-001`, `A-002`)**: delete `legacy-tax-v1.ts` and remove `lodash` → re-run typecheck + lint + tests → **pass** → mark both `applied`.
   - **Tier 2 (`A-003`)**: extract shared invoice normalizer → re-run tests → **pass** → mark `applied`.
   - **Tier 2 (`A-004`)**: flatten `reconcileLedger` → 1 edge-case test fails (`rounding tie-break`) → **immediately revert** `reconcile-ledger.ts`, re-run tests (green again), mark `A-004` `reverted` with failure detail.
   - **Tier 3 (`A-005`)**: user asked to skip → mark `skipped`.
3. **Post-clean verification & delta report**:
   - Run full baseline verification suite → all **pass**.
   - Scaffold clean report (automatically re-scans metrics and computes `delta`):
     ```bash
     debloat new --mode clean --target code --area services-billing --parent 20261206T110000Z-code-services-billing
     ```
   - Record action outcomes and `verification.baseline` / `verification.post_clean`, then run:
     ```bash
     debloat render --file .debloat/20261206T112000Z-code-services-billing-clean.json
     debloat export --file .debloat/20261206T112000Z-code-services-billing-clean.json
     ```

**Excerpt — generated `clean` scorecard:**

| Metric | Before | After | Delta |
| --- | --- | --- | --- |
| **Complexity score** (0–100, lower is simpler) | 54 (high) | 49 (moderate) | -5 |
| **Bloat score** (0–100, lower is leaner) | 48 (moderate) | 23 (low) | -25 |
| **LOC without dependencies** | 9,840 SLOC (58 files) | 9,435 SLOC (57 files) | -405 SLOC |
| **LOC with dependencies** | 64,320 SLOC | 49,715 SLOC | -14,605 SLOC |

---

## 5. CI validation & score threshold gates

```bash
# Validate latest report under .debloat/
debloat export

# Regenerate Markdown from JSON and fail CI if bloat > 50 or complexity > 60
debloat export \
  --file .debloat/20261206T112000Z-code-services-billing-clean.json \
  --render-md \
  --fail-on-bloat 50 \
  --fail-on-complexity 60
```
