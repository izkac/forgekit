# Optimize Protocol — Measured A/B, Zero Coverage Loss & Anti-Flake

Every optimization in `test-optimize` must **prove** it is faster, preserves every assertion/test, and introduces zero flakes.

## 1. Pre-flight gates (before editing any file)

1. **Parent analyze report required**: load `.test-optimize/*-<area>-analyze.json`. If missing, run `analyze` first.
2. **Clean git tree check**: run `git status --short`; warn and confirm if unrelated edits exist so rollbacks stay clean.
3. **Frozen benchmark sample**: use the exact `stratified_sample` from the analyze report (15–30 mixed heavy + pure files, or the full area if <3 min) for every A/B comparison. **Never change the sample mid-run.**
4. **Baseline timing + test-count lock**:
   - Run the frozen sample once with timing output and parse via `test-optimize profile`.
   - Record baseline `total_wall_ms`, `total_worker_ms`, `passed`, `failed`, and `skipped`.
   - If baseline has failing tests (`failed > 0`), **halt** and ask the user before optimizing over a broken baseline.

## 2. Phased & tiered execution

- **Phase 0 (`phase0_config`, Tier 1 `safe`)**: runner config, worker count, memory limits, transform caching, verbosity.
- **Phase 1 (`phase1_harness_setup`, Tier 2 `refactor`)**: dirty-collection cleanup, per-worker DB reuse, throttled harness I/O, `resolveId`/`load` icon stubs, lazy `afterEach` hooks, pure-test project split, `userEvent` `{ delay: null }`, fake timers, instance reuse.
- **Phase 2 (`phase2_structural`, Tier 3 `confirm_required`)**: switching DOM engine (`jsdom → happy-dom`), adding dependencies, splitting shared app mounts, moving E2E matrices to unit tests. **Skipped by default** unless explicitly approved by Action ID (`O-###`).

## 3. Per-action A/B gate & automatic rollback

Apply **one optimization at a time** (or one cohesive Phase 0 config set). After each change:

1. **A/B benchmark** on the frozen sample with timing output (`test-optimize profile`):
   - Compare `before` vs `after` wall time and worker time.
   - **If slower or negligible with added complexity**: immediately revert the change (`git checkout -- <files>`), mark the action `reverted`, and record the measured A/B regression in `measured_ab` and `outcome_note` (e.g. *"JS transform hook added +21s by bypassing OXC; reverted"*).
2. **Zero-coverage-loss parity check**:
   - Verify `passed_after >= passed_before`, `failed_after === 0`, and `skipped_after <= skipped_before`.
   - **Never** achieve speedups by deleting tests, adding `.skip`, weakening assertions, or mocking away the unit under test. If a test fails because an optimization broke isolation or a subtle assumption, fix the isolation defect or revert the optimization.
3. **Anti-flake & isolation verification**:
   - Whenever an optimization changes **worker concurrency**, **DB reuse**, **dirty-collection cleanup**, **global `afterEach` hooks**, or **`isolate: false`**, run the sample **at least 2× back-to-back** (and any existing harness/cleanup unit tests) to verify zero cross-test pollution or timing flakes.
   - If any repeat run fails or flakes, revert that action immediately and mark it `reverted`.

## 4. Post-optimize proof & report

1. Run a final clean timing pass on the frozen sample (plus relevant harness/config unit tests and linter/typecheck on touched files).
2. Scaffold the linked optimize report (automatically computes `wall_time_delta_ms`, `speedup_pct`, `risk_score_delta`, and `coverage_parity_ok`):
   ```bash
   test-optimize new --mode optimize --area <id|all> --parent <analyze-report-id> --timing .test-optimize/after-timing.json
   ```
3. Update `actions[]` with final statuses (`applied` | `skipped` | `deferred` | `reverted`), `measured_ab`, `outcome_note`, populate `verification` (`baseline`, `ab_benchmarks`, `anti_flake_runs`, `post_optimize`), and write `summary`.
4. Render and enforce the coverage-parity export gate:
   ```bash
   test-optimize render --file .test-optimize/<id>-optimize.json
   test-optimize export --file .test-optimize/<id>-optimize.json --fail-on-coverage-drop
   ```
5. Explicitly note in the final message if a full Tier-3 run (outside the stratified sample) has not yet been executed end-to-end, and name the riskiest isolation seam to watch on the first full run.
