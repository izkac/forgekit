---
name: test-optimize
description: >-
  Analyzes slow test suites and optimizes their runtime safely with measured
  A/B timing proof and strict zero-coverage-loss guarantees. Auto-discovers
  test areas/modules and asks whether to scope to all areas or one area when
  multiple exist. In `analyze` mode, combines static runner/harness scanning
  with real timing-profile parsing (Jest, Vitest, Playwright, JUnit) to persist
  a phased optimization plan under .test-optimize/. In `optimize` mode, applies
  changes incrementally with A/B sample benchmarks, anti-flake repeat runs,
  test-count parity checks, and automatic rollback if any step slows down,
  flakes, or drops coverage. Invoke ONLY when the user invokes /test-optimize
  or asks to speed up, profile, or optimize slow tests. Do not auto-run on
  unrelated coding tasks.
---

# Test Optimize

Turn hours-long test suites into fast, reliable runs — **without losing coverage, weakening assertions, or introducing flakes**.

Four rules govern every run:

1. **Area scoping first** — run `test-optimize areas` first. When multiple test areas exist (e.g. `server`, `client`, `e2e`) and the user did not name one (or `all`), show the discovered areas table (files, SLOC, runners) and ask whether to optimize **all areas** or **one specific area**.
2. **Measure before & after (never guess)** — always pair `test-optimize scan` with real timing output parsed by `test-optimize profile` (using a frozen **stratified sample** of 15–30 representative files when a full run takes too long for inner-loop A/B testing). Never keep a change that A/B measures slower.
3. **Phased, risk-tiered rollout** — separate low-risk runner/memory config wins (**Phase 0**) from harness/DB/setup/stub/pure-project refactors (**Phase 1**) and high-risk structural/library changes (**Phase 2**, `confirm_required`).
4. **Zero-coverage-loss & anti-flake invariant (`optimize`)** — never gain speed by deleting, skipping, or weakening tests (`passed_after >= passed_before` and `skipped_after <= skipped_before`). Re-run modified/parallelized samples 2× to catch shared-state flakes and revert immediately on failure.

---

## Step 1 — Resolve Mode and Area

1. **Mode** (`analyze` | `optimize`):
   - Default to **`analyze`** unless the user explicitly asked to apply/implement optimizations.
   - **`optimize`** requires a persisted `.test-optimize/*-<area>-analyze.json` report. If none exists, run **`analyze`** first and get approval before changing files.
2. **Area**:
   - Run:
     ```bash
     test-optimize areas
     ```
   - If `multiple_areas` is true and the user did not specify an area (or `all`), print the areas table and ask: **all areas** or **one specific area**?

---

## Mode A — `analyze`

Goal: pinpoint **why** tests are slow with hard numbers and persist a phased optimization plan under `.test-optimize/`.

### Workflow

1. **Run static scan + get stratified sample**:
   ```bash
   test-optimize scan --area <id|all> --json
   ```
   Inspect `config_findings`, `setup_traps`, `bottlenecks`, and `stratified_sample`.
2. **Capture or parse real timing data**:
   - If the user already has a timing artifact (Jest/Vitest/Playwright JSON, JUnit XML, `go test -json`, `cargo test --format json`, or `cargo test -- --report-time`), parse it directly:
     ```bash
     test-optimize profile --report <path>
     ```
   - Otherwise, run the area's test runner **once** on the `stratified_sample` (or the full area if it finishes in <3 min) with timing output (see `timing_command_hints` from `test-optimize scan`), then scaffold the analyze report with that timing attached (`new --timing` automatically blends measured timing into `scan.risk.score` so non-JS suites like Rust, Go, Python, and JVM get an honest risk score):
     ```bash
     test-optimize new --mode analyze --area <id|all> --timing .test-optimize/timing.json
     ```
3. **Deep-dive the actual bottlenecks** using [reference/analyze-playbook.md](reference/analyze-playbook.md):
   - Read the runner config, global setup/harness files, and the top 3–5 slowest files from `timing_profile.slowest_files`.
   - Separate **non-linear scale killers** (per-file un-dropped DBs, all-collection `afterEach` cleanup, worker kill/respawn or swap thrashing, giant icon/route barrels, `afterEach` `importActual`, pure tests trapped in `jsdom`/DB projects) from **local outliers** (`sleep`, `userEvent` missing `{ delay: null }`, repeated `spawnSync` / `new ESLint()`).
4. **Author phased actions (`O-001`, `O-002`, …)** in the scaffolded JSON:
   - Assign `phase`: `phase0_config` | `phase1_harness_setup` | `phase2_structural`.
   - Assign `risk_tier`: `safe` | `refactor` | `confirm_required`.
   - Include concrete `evidence`, exact `proposed_change`, `estimated_speedup`, and `coverage_guarantee` (why assertions and test coverage remain intact).
5. **Render & validate**:
   ```bash
   test-optimize render --file .test-optimize/<id>-analyze.json
   test-optimize export --file .test-optimize/<id>-analyze.json
   ```
6. **Present concise summary** to the user:
   - Speed risk score (`0–100`, lower = healthier)
   - Measured wall-clock time, worker time, parallelism ratio, and Pareto skew (`top 10% files = X% of time`)
   - Top root causes + phased rollout table (Phase 0 / Phase 1 / Phase 2)
   - Link to `.test-optimize/<id>-analyze.md` and ask which phase(s) they want to optimize first.

**Never modify test or config files during `analyze`.**

---

## Mode B — `optimize`

Goal: execute approved phase(s) from the analyze plan with measured A/B timing proof, zero coverage loss, and zero flakes.

Read [reference/optimize-protocol.md](reference/optimize-protocol.md) in full before editing.

### Summary of the mandatory optimize loop

1. **Verify clean git state & frozen baseline**:
   - Load the parent `.test-optimize/*-<area>-analyze.json`.
   - Confirm baseline timing & exact `passed` / `failed` / `skipped` counts on the frozen `stratified_sample` (and any harness/config unit tests). Halt if baseline is already red unless the user explicitly approves.
2. **Apply one action (or cohesive Phase 0 config tweak) at a time**:
   - Skip `confirm_required` (`phase2_structural`) items unless explicitly approved by Action ID (`O-###`).
   - After each change, re-run the **exact same stratified sample** with timing output and compare A/B:
     - **Speed check**: did wall time and/or worker time actually improve? If it regressed (e.g., overly aggressive memory recycling or a JS `transform` hook slowing down native Rust/OXC transforms), **revert it** and record why in `measured_ab` / `outcome_note`.
     - **Coverage parity check**: confirm `passed_after >= passed_before`, `failed_after === 0`, and `skipped_after <= skipped_before`.
     - **Anti-flake / isolation check**: for concurrency, DB-reuse, dirty-cleanup, or `isolate: false` changes, run the sample **at least 2× back-to-back** (and any cleanup/isolation probes) to verify zero cross-test state leaks. Revert immediately on any flake.
3. **Persist post-optimize report & proof**:
   - Capture final post-optimize timing on the frozen sample:
     ```bash
     test-optimize new --mode optimize --area <id|all> --parent <analyze-report-id> --timing .test-optimize/after-timing.json
     ```
   - Update each action's `status` (`applied` | `skipped` | `deferred` | `reverted`), `measured_ab`, `outcome_note`, and populate `verification` (`baseline`, `ab_benchmarks`, `anti_flake_runs`, `post_optimize`).
   - Validate with the coverage-parity gate and render:
     ```bash
     test-optimize render --file .test-optimize/<id>-optimize.json
     test-optimize export --file .test-optimize/<id>-optimize.json --fail-on-coverage-drop
     ```
4. **Report `before → after` proof**: wall-clock speedup (`%` and time saved), worker-time delta, exact pass/skip count parity, and any remaining full-suite verification caveats.

---

## Additional resources

- [reference/analyze-playbook.md](reference/analyze-playbook.md) — real-world bottleneck catalog (server DB/Jest + client Vitest/jsdom + E2E/Playwright + Python/Go)
- [reference/optimize-protocol.md](reference/optimize-protocol.md) — A/B benchmarking, anti-flake checks, zero-coverage-loss invariant, and rollback rules
- [reference/report-schema.json](reference/report-schema.json) — JSON schema for `.test-optimize/` reports
- [examples.md](examples.md) — worked server + client analyze, A/B optimize, rollback, and CI examples
