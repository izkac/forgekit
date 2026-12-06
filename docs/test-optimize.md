# Test Optimize

Analyze slow test suites and optimize their runtime safely with **measured A/B timing proof**, **anti-flake repeat checks**, and a strict **zero-coverage-loss invariant**.

**Skill:** [`skills/test-optimize/SKILL.md`](../skills/test-optimize/SKILL.md)  
**Examples:** [`skills/test-optimize/examples.md`](../skills/test-optimize/examples.md)  
**Install:** `forgekit install --skills test-optimize` (or `test-optimize install`)  
**CLI:** `test-optimize` (part of `@izkac/forgekit`, zero extra runtime dependencies)  
**Reports:** `.test-optimize/` in the target repository (typically gitignored)

Works both via slash command (`/test-optimize`) and natural language (`"Use test-optimize to analyze server tests"`).

---

## Install (all harnesses, including Antigravity)

```bash
npm i -g @izkac/forgekit
forgekit install --skills test-optimize --all-agents --force
# or:
test-optimize install --all-agents --force
```

---

## How it complements `forge` and `debloat`

| Tool | Focus |
| --- | --- |
| **`forge`** (`test-strategy.md`) | *When* tests run during a feature session (Tier 1/2 scoped, Group changedSince, Tier 3 full once). `forge analyze` automatically flags slow Tier-3 runs (>10 min) and suggests `test-optimize analyze`. |
| **`debloat --target tests`** | *Static* bloat & LOC reduction (dead fixtures/mocks, duplicate setup, skipped/assertion-free tests, verbose non-parameterized cases). |
| **`test-optimize`** | *Runtime* speed engineering (worker concurrency & memory limits, DB/collection lifecycle, transform/module-graph overhead, `jsdom`/DB vs pure-node splits, waits/timers, A/B timing proof). |

---

## Commands

| Command | Purpose |
| --- | --- |
| `test-optimize areas` | Auto-discover test areas/modules + detected runners (`jest`, `vitest`, `playwright`, `node:test`, `pytest`, `go`, `cargo`) |
| `test-optimize scan [--area <id\|all>]` | Static slowness & runner-config audit, speed risk score (`0–100`, lower = healthier), and stratified benchmark sample |
| `test-optimize profile --report <path>` | Parse Jest/Vitest/Playwright JSON or JUnit XML timing reports (wall time, worker time, Pareto skew, slowest files & tests) |
| `test-optimize new --mode <analyze\|optimize> [--area <id\|all>] [--timing <path>] [--parent <id>]` | Scaffold `.test-optimize/<id>-<mode>.json` with scan + timing + speedup/coverage-parity deltas |
| `test-optimize render --file <json>` | Validate JSON and generate the paired Markdown report |
| `test-optimize export [--fail-on-risk N] [--fail-on-slow-file-ms N] [--fail-on-coverage-drop]` | Validate, summarize, and enforce CI gates |
| `test-optimize install […]` | Alias → `forgekit install --skills test-optimize […]` |

---

## Phased Safety Invariants (`optimize`)

1. **Measured A/B on a frozen stratified sample**: every change is benchmarked against the exact same sample; any change that measures slower (like an overly low memory cap or a JS Vite `transform` hook that bypasses native OXC) is reverted.
2. **Zero coverage loss**: `passed_after >= passed_before`, `failed_after === 0`, and `skipped_after <= skipped_before` — enforced deterministically by `coverage_parity_ok` and `--fail-on-coverage-drop`.
3. **Anti-flake repeat checks**: concurrency, DB-reuse, dirty-cleanup, and `isolate: false` changes are re-run at least 2× back-to-back to catch shared-state leaks before committing.

Worked walkthroughs: [`skills/test-optimize/examples.md`](../skills/test-optimize/examples.md).
