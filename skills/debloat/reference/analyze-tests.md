# Analyze Checklist — `target=tests`

Inspect everything used for testing and assuring code quality in the selected area(s): unit tests, integration tests, e2e tests, burst/load/perf harnesses, mock servers, fixtures, snapshots, and test helpers/configs. Never modify production code during a `tests` run.

## What to evaluate

Use `debloat scan --target tests --area <area> --json` output as your starting evidence, then inspect the actual test files and harnesses for:

1. **Redundant test layers (`redundant_test_layer`)**
   - Overlapping unit + integration + e2e tests asserting the exact same low-level branches when a faster lower-layer test already covers them (keep critical end-to-end happy/contract paths; trim duplicate matrix permutations).
   - Duplicate smoke scripts or legacy test runners kept alongside a newer runner.

2. **Duplicate test setup & boilerplate (`duplicate_test_setup`)**
   - Inspect `bloat.duplication.clusters` across test files: repeated server bootstrap, mock wiring, auth setup, or temp-dir fixtures copied verbatim across files that can share a small, clear helper.

3. **Stale, skipped & low-signal tests (`stale_or_skipped_test`, `low_signal_or_flaky_test`, `over_mocked_or_fragile_test`)**
   - Skipped/disabled suites (`test.skip`, `xit`, `@pytest.mark.skip`, `t.Skip`, `#[ignore]`) with no active tracking issue.
   - Assertion-free tests (`assertion_free_test_files`), tautological tests that only test mocks, or tests relying on arbitrary `sleep`/`setTimeout` waits (`sleep_calls`).
   - Tests for features/endpoints/modules that no longer exist in production code.

4. **Orphaned mock servers & burst/load/perf harnesses (`orphaned_mock_server`, `orphaned_perf_or_load_harness`)**
   - Inspect `tests_breakdown.mock_or_stub` and `tests_breakdown.perf_load_burst`.
   - Check whether mock servers, k6/artillery/locust scripts, burst/stress harnesses, or benchmark scripts are referenced by CI workflows, `package.json` scripts, Makefiles, or docs.
   - **Caution**: Load/burst harnesses and mock servers are frequently run manually or by scheduled CI jobs. Unless provably dead (e.g., targeting deleted endpoints with zero CI/doc/script references), classify removal as **`confirm_required`** (Tier 3).

5. **Fixtures, snapshots, helpers & test dependencies (`bloated_fixture_or_snapshot`, `unused_test_helper_or_config`, `unused_test_dependency`)**
   - Inspect `unreferenced_candidates` for orphaned fixtures, golden files, snapshots, and test helpers.
   - Oversized JSON/SQL/snapshot fixtures where a minimal synthetic fixture tests the same contract with 90% fewer lines.
   - Unused `devDependencies` (`unused_direct_dependencies`) left behind after migrating test frameworks (e.g., Jest packages lingering after migrating to Vitest or `node:test`).

6. **Verbose non-parameterized tests (`verbose_non_parameterized_tests`)**
   - Repeated near-identical `test(...)` / `it(...)` blocks differing only by input & expected output → collapse into concise **table-driven / parameterized** test cases (`for (const tc of cases)`) preserving every single assertion and case name while cutting 50–80% of lines.
   - Repeated multi-step arrange/act/assert boilerplate across test files → extract a tiny local fixture builder (`makeOrder({ status: 'paid' })`) so each test reads in 3–5 clear lines instead of 40.
   - **Rule for every simplification recommendation**: specify `estimated_loc_saved`, `complexity_impact`, concrete rewrite (`proposed_change`), and `behavior_guarantee` proving zero coverage or assertion loss.

## Risk-tier calibration (`tests`)

| Tier | Typical `tests` actions |
| --- | --- |
| `safe` | Deleting orphaned fixture/snapshot/helper files with zero references anywhere (tests, scripts, CI, docs); removing confirmed unused test-only deps; removing dead commented-out tests. |
| `refactor` | Collapsing repetitive tests into table-driven cases with identical inputs/assertions; extracting duplicated test setup into a shared builder/helper; shrinking verbose fixtures while keeping assertions identical; replacing `sleep` waits with deterministic readiness checks. |
| `confirm_required` | Removing any passing test case, deleting skipped tests whose intent is unclear, removing mock servers or load/burst/perf harnesses, trimming integration/e2e layers. |
