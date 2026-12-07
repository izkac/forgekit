# @izkac/forgekit

**Disciplined workflows, thorough code review, code/test debloating, and safe test-suite optimization for AI coding agents — portable across Claude Code, Cursor, Codex, Copilot, Gemini, Windsurf, opencode, and Antigravity.**

![npm](https://img.shields.io/npm/v/@izkac/forgekit) ![node](https://img.shields.io/node/v/@izkac/forgekit) ![license](https://img.shields.io/npm/l/@izkac/forgekit)

AI agents are fast but undisciplined: they claim success on stubs, skip verification, pile up bloat, leave test suites crawling, and quietly leave the human behind. Forgekit gives both your **agents** (via portable skills) and your **terminal/CI** (via zero-bloat CLIs) executable gates, deterministic metrics, and rollback-safe workflows.

One package, **5 CLIs** and **7 portable skills**:

| Bin | What it does |
|-----|--------------|
| **`forgekit`** | Install, list, update, and uninstall Forgekit skills across 8 AI agent harnesses |
| **`forge`** | Run the gated Forge workflow — sessions, integrity gates, scorecards, fleet control |
| **`review`** | Standalone multi-pass thorough code review with skeptic verification and CI gates |
| **`debloat`** | Measure complexity, bloat, and LOC (with & without deps) and safely clean `code` or `tests` |
| **`test-optimize`** | Profile slow test suites and speed them up safely with A/B timing proof and zero coverage loss |

---

## What's inside

### 1. `forge` — Gated development workflow & fleet control

Moves every substantial change through explicit phases — **triage → brainstorm → plan → implement → verify → review → done** — enforced by **executable gates**, not honor-system promises:

- **Operator brief** — before writing code, the agent produces a plain-language HTML explainer with diagrams that opens in your browser and gates implementation.
- **Runtime spine** — every change declares how each capability wires up (`library → runtime owner → what it writes → evidence`). No orphaned "done" code that is never called.
- **Executable product loop** — for jobs, workers, and pipelines, acceptance is a command that exits green, not prose claiming it works.
- **Registered deferrals & session scorecard** — tracked deferrals block finish until resolved, and every session leaves a graded A–F trail.
- **Fleet control (`forge fleet`)** — monitor and steer sessions running across multiple IDEs and terminals from one CLI:

```bash
forge fleet list                          # phase, task progress, engine, activity across projects
forge fleet watch                         # live dashboard (--all includes finished sessions)
forge fleet view <session>                # detail + live transcript tail
forge fleet send <session> "pause now"    # message one session (--all broadcasts)
```

### 2. `debloat` — Code & test bloat / complexity analyzer & safe cleaner

Analyze and shrink bloated codebases or test suites across **JS/TS, Rust, Go, Python, Java/Kotlin, C#, Ruby, and C/C++**:

- **Strict target isolation**: `--target code` or `--target tests` (never mixed), with automatic workspace/area discovery (`package.json`, `pnpm`, `Cargo.toml` workspaces, `crates/`, `packages/`, `tests/`, `e2e/`).
- **Deterministic metrics**: Complexity Score (`0–100`), Bloat Score (`0–100`), duplicate clusters, oversized files, long/complex functions, and **LOC both without dependencies and with dependencies** (including `node_modules/` and Rust `Cargo.lock` + `$CARGO_HOME/registry/src` / `vendor/`).
- **LOC-reduction & simplification plans**: surfaces concrete rewrites that keep identical features and behavior with less, simpler code — not just dead-code deletion.
- **Rust inline `#[cfg(test)]` awareness**: splits inline unit test modules into `--target tests` and excludes them from `--target code`, plus detects native analyzers on `PATH` (`cargo clippy`, `cargo-machete`, `staticcheck`, `ruff`, `vulture`, `knip`).
- **Safe `clean` mode**: verifies baseline first, applies tiered actions incrementally, re-verifies after every step, rolls back automatically on failure, and writes a `before → after` delta report under `.debloat/`.

```bash
debloat areas --target code
debloat scan --target code --area packages-api
debloat signals --target code --area packages-api
debloat new --mode analyze --target code --area packages-api
```

### 3. `test-optimize` — Safe test-suite speed profiler & optimizer

Turn 30-minute or hours-long test suites into fast, reliable runs **without deleting tests, weakening assertions, or introducing flakes**:

- **Real timing parsers (zero dependencies)**: parses **Jest JSON**, **Vitest JSON**, **Playwright JSON**, **JUnit XML** (`pytest`, `cargo-nextest`, Maven/Gradle, `node:test`), **`go test -json`**, **`cargo test --format json`**, and stable **`cargo test -- --report-time`** into wall clock, worker time, parallelism ratio, p50/p95/max file latency, and Pareto top-10% skew.
- **Timing-aware risk score (`0–100`)**: blends static findings with measured timing so slow Rust, Go, Python, or JVM suites are scored accurately even where JS rules don't apply.
- **Language-specific slowness detection**:
  - **JS/TS (Jest, Vitest, Playwright)**: `--runInBand` / low `workerIdleMemoryLimit`, uncapped `vmForks`/`jsdom`, `ts-jest`, `afterEach` `importActual`, all-collection `deleteMany`, pure tests trapped in `jsdom`/DB projects, `@heroicons`/`lucide-react` icon barrels, missing `userEvent.setup({ delay: null })`.
  - **Rust (Cargo / nextest)**: missing `[profile.dev.package."*"] opt-level = 2`, `--test-threads=1`, fragmented `tests/*.rs` binaries, missing `cargo-nextest`, `tokio::time::sleep` without `start_paused = true`, `#[serial]`, heavy crypto/SSH setup.
  - **Go & Python**: low `t.Parallel()` adoption, missing `pytest-xdist`, heavy function-scoped `conftest.py` fixtures.
- **Stratified sampling & strict parity**: freezes a 20-file representative sample for fast A/B inner loops, runs 2× anti-flake checks, and enforces `passed_after >= passed_before && skipped_after <= skipped_before && failed_after === 0` (also enforced in CI via `test-optimize export --fail-on-coverage-drop`).
- **Forge integration**: `forge analyze` automatically flags slow Tier-3 full `verify-runs.jsonl` runs (`>= 10 min`) and nudges you to run `test-optimize analyze`.

```bash
test-optimize areas
test-optimize scan --area crates-core --timing .test-optimize/timing.txt
test-optimize profile --report .test-optimize/timing.json
test-optimize new --mode analyze --area crates-core --timing .test-optimize/timing.txt
```

### 4. `review` — Multi-pass thorough code review

Standalone multi-pass code review pipeline (`review new | signals | carryforward | merge | render | export`) that pairs a scout pass with a skeptic verification pass to filter false positives, tracks carryforward findings across iterations, and supports CI failure gates.

### 5. All 7 bundled portable skills

| Skill | Purpose |
|-------|---------|
| `forge` | Full gated workflow (triage → brainstorm → plan → implement → verify → review → done) |
| `thorough-code-review` | Multi-pass scout + skeptic code review (explicit invocation) |
| `debloat` | Code or test bloat/complexity analysis & rollback-safe cleanup (explicit invocation) |
| `test-optimize` | Test-suite profiling & A/B-proven optimization with zero coverage loss (explicit invocation) |
| `archive-to-adr` | Generate or update Architecture Decision Records when archiving changes |
| `git-resolve-adr-conflict` | Resolve colliding ADR sequence numbers across branches |
| `plain-language` | Clear, jargon-free engineering communication style |

---

## Portable — one install, 8 agent harnesses

Installs once to `~/.agents/skills/<skill>` with native links where required:

**Claude Code · Cursor · Codex CLI · GitHub Copilot · Gemini CLI · Windsurf · opencode · Antigravity**

Planning is engine-flexible too: use the **OpenSpec** CLI if you have it, or the **built-in specs engine** (plain markdown, same layout) if you don't. Optional **ADRs** archive each finished change into an Architecture Decision Record.

---

## Install & Quick Start

```bash
npm i -g @izkac/forgekit
forgekit install            # interactive: pick skills + agents (space toggles, `a` = all)
```

Non-interactive (install everything into every supported harness):

```bash
forgekit install --all-skills --all-agents --force
```

Or pick specific skills/harnesses:

```bash
forgekit install --skills forge,debloat,test-optimize --agents claude,cursor,antigravity --force
```

Wire a project for Forge and start working:

```bash
cd your-project
forge init --claude --cursor      # slash commands, rules, hooks, .forge/

# in your agent chat:
/forge add a health endpoint that returns { ok: true }
/debloat analyze code
/test-optimize analyze
```

---

### Trust boundary

`forge evidence -- <cmd>` and `forge tdd run -- <cmd>` spawn the caller-chosen
argv under **your** privileges (`shell: false`, no allowlist) **after** an
explicit opt-in (`FORGEKIT_ALLOW_EXEC=1`, `exec.allowCallerCommands`, or a
TTY confirm). `forge init` hooks also invoke `forge` from the agent host. A
confused or compromised agent session that has already been opted in can
therefore run arbitrary programs as you — that is RCE-by-design for this
public package, not a defect. Read the
**[trust-boundary section](https://github.com/izkac/forgekit/blob/main/docs/usage.md#trust-boundary-what-forge-will-run)**
before you install.

## Docs

- **[Forge day to day](https://github.com/izkac/forgekit/blob/main/docs/day-to-day.md)** — operator's guide: what you type, what the agent does, pace, gates, fleet
- **[How to use Forgekit](https://github.com/izkac/forgekit/blob/main/docs/usage.md)** — full tutorial: install, project wiring, worked examples, integrity gates, cheat sheet
- **[Debloat guide & examples](https://github.com/izkac/forgekit/blob/main/docs/debloat.md)** — CLI + agent workflows, scoring, LOC with/without deps, safe cleanup
- **[Test Optimize guide & examples](https://github.com/izkac/forgekit/blob/main/docs/test-optimize.md)** — timing profiles, A/B sample proof, Rust/JS/Go/Python tuning
- **[Thorough Code Review](https://github.com/izkac/forgekit/blob/main/docs/thorough-code-review.md)** — multi-pass review pipeline and CI export
- **[Full Forge reference](https://github.com/izkac/forgekit/blob/main/skills/forge/docs/forge.md)** — phases, pace matrix, integrity rules
- **[Repository](https://github.com/izkac/forgekit#readme)**

## License

MIT. The Forge skill and several of its workflows are adapted from [Superpowers](https://github.com/obra/superpowers) (MIT).
