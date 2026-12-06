# Analyze Playbook — Real-World Test Speed Bottlenecks

Use `test-optimize scan` + `test-optimize profile` to ground your diagnosis in real data, then inspect the matching categories below. Hours-long test suites almost always come from **non-linear resource blowups** (DB file explosion, swap thrashing, per-test heavy hooks) rather than slow assertions.

---

## 1. Runner, Worker & Memory Configuration (`phase0_config`)

- **Forced serial runs (`--runInBand`, `maxWorkers: 1`, `fileParallelism: false`, `workers: 1`)**: leaves multi-core CPUs idle. Check *why* it was forced (usually shared DB/port/temp-dir state) before raising workers.
- **Worker memory limit too LOW (`workerIdleMemoryLimit: "512MB"` in Jest, or overly low `vmMemoryLimit` in Vitest)**: if a heavy test file naturally sits at 350–500 MB RSS, a 512–768 MB cap kills and respawns workers every 1–2 files, discarding V8 JIT and module caches. **Always A/B test memory limits** (e.g. `1024MB` vs `1536MB`) on a 20–60 file sample!
- **Worker memory limit UNCAPPED (`vmForks` + `jsdom` default)**: spawning `N = cpuCount` workers with ~3 GB recycle thresholds pushes 16–24 GB machines into **OS swap thrashing**, causing non-linear slowdowns and timing flakes. Cap `maxWorkers` (e.g. `4` on an 8-core machine) and set an explicit `vmMemoryLimit` that fits comfortably inside physical RAM.
- **Slow transforms & stdout flooding**: `ts-jest` full typechecking inside every worker (prefer `@swc/jest` / `esbuild` + separate `tsc --noEmit`); `verbose: true` dumping 10k+ lines to stdout in full runs.

## 2. Database & Harness Lifecycle (`phase1_harness_setup`)

- **Per-file DB creation without dropping (`db_worker_reuse`)**: creating 1,000+ fresh databases that run `autoIndex` on dozens of models accumulates tens/hundreds of thousands of storage files (e.g. WiredTiger `.wt` files on NTFS) and chokes checkpoints non-linearly.
  - **Fix**: reuse one DB per worker (`db_${runId}_w${WORKER_ID}`), keeping fresh per-file DB isolation **only** for the small subset of schema/migration-mutating suites, and calling `dropDatabase()` in `afterAll` only when cleanup failed or the file explicitly opted into per-file isolation.
- **Cleaning every collection/table after every test (`dirty_collection_cleanup`)**: running `deleteMany({})` or `TRUNCATE` across 80 registered collections when a test wrote to 4–5 collections costs ~100 ms per test (~20+ minutes across 12k tests!).
  - **Fix**: wrap write hooks (or use DB transactions/savepoints) to record a `dirty` set of touched collections/tables — **never mark `createIndexes` as dirty** — and clean only `dirty` collections in `afterEach` (falling back to full cleanup if an unwrapped raw command runs).
- **Hot-path disk/syscall guards (`harness_hot_path_io`)**: reading lock/ownership JSON files (`fs.readFileSync`) or calling `process.kill(pid, 0)` on every DB query adds thousands of syscalls per file. Keep in-memory target checks on every call, and throttle disk/PID checks (e.g. 500 ms TTL) while keeping strict disk checks on connect, `afterEach`, `dropDatabase`, and teardown.

## 3. Module Graph, Global Setup & Pure-Test Split (`phase1_harness_setup`)

- **Pure tests trapped in heavy DB or `jsdom` projects (`pure_test_project_split`)**: hundreds of pure unit tests (`utils/`, `domain/`, `serializers/`, `locales/`, `config/`) often pay `jsdom` realm creation or DB setup/`afterEach` cleanup even though they touch neither DOM nor DB.
  - **Fix**: route verified pure files to a dedicated fast project (`environment: 'node'`, `setupFiles: []`, `isolate: false` in Vitest; or a `pure` project with a fail-fast DB blocker in Jest).
- **Global `setup.ts` / `afterEach` forcing heavy imports (`setup_aftereach_lazy_hook`)**: `await vi.importActual('../data')` inside global `afterEach` loads the data module into every pure test and pays async lookup overhead on every `it()`.
  - **Fix**: have the heavy module register an optional synchronous cleanup callback on `globalThis` when (and only when) it is actually imported; global `afterEach` calls that callback only if registered.
- **Giant icon / syntax-grammar packages (`heavy_module_or_icon_stub`)**: `@heroicons/react/*` (324 files), `lucide-react` (4,050 files), `lowlight` (37 grammars) evaluated in fresh VM contexts per test file eat 25–40% of total worker time.
  - **CRITICAL TRAP**: in Vite/Vitest, **do NOT use a JS `transform` hook** (`enforce: 'pre'`) to rewrite imports — crossing from native Rust (OXC) into JS and rebuilding source maps often makes runs *slower*! Instead, intercept the package specifier in `resolveId`/`load` and serve one tiny virtual module exporting only the icon names statically imported in `src/`.
- **Mounting the entire app/route barrel in single-feature tests (`barrel_or_app_mount_split`)**: `require('../../src/routes')` pulls in all 50+ routers, 80+ models, PDF/Excel/Stripe/Swagger libs per file. Add a tiny helper mounting only auth/org middleware + the single router under test.

## 4. Artificial Waits, Delays, CPU Sinks & Structural Layering (`phase1_harness_setup` / `phase2_structural`)

- **Real waits & typing delays (`timers_waits_and_delays`)**: replace `setTimeout`/`sleep` with event/condition waits or fake timers (`vi.useFakeTimers` / `jest.useFakeTimers`); pass `{ delay: null }` to `userEvent.setup()`.
- **Repeated heavy instances & subprocesses (`subprocess_or_instance_reuse`)**: hoist `new ESLint()` / server bootstrap to `beforeAll`; replace 6 `spawnSync` CLI calls with 5 in-process function calls + 1 CLI smoke test; lower `bcrypt`/`argon2` cost rounds in `NODE_ENV=test`.
- **DOM engine & E2E layering (`dom_engine_switch`, `layering_or_e2e_shift` — `confirm_required`)**: evaluate `happy-dom` for non-ProseMirror/Tiptap UI suites (keeping a small `jsdom` project for rich-editor outliers); reuse Playwright `storageState` auth across workers; move exhaustive edge-case matrices from E2E down to fast unit tests while keeping critical end-to-end happy/contract paths.

## 5. Rust (Cargo / nextest), Go & Python (pytest)

- **Rust — Unoptimized dependencies in debug/test builds (`phase0_config`, `transform_and_cache`)**: by default `cargo test` compiles third-party crates (`serde`, `toml`, `regex`, `russh`/`ssh2`, `argon2`, `rusqlite`, `image`) at `opt-level = 0`, making CPU-heavy tests 10–50× slower.
  - **Fix**: add `[profile.dev.package."*"] opt-level = 2` (or `opt-level = 3` on specific crypto/parsing crates) in workspace `Cargo.toml`. First compile takes slightly longer once; incremental rebuilds of your own crates stay at `opt-level = 0` while test runtime drops dramatically.
- **Rust — Repeated immutable setup & process-wide locks (`phase1_harness_setup`, `subprocess_or_instance_reuse`)**: rebuilding command catalogs, keymaps, regex sets, or schemas 500–1,000× across tests adds minutes. Cache immutable defaults in `std::sync::OnceLock` / `LazyLock`. Watch for process-wide worker caps or global mutexes shared across all tests in a binary — under load they cause 10s timeouts and intermittent flakes.
- **Rust — `tokio::time::sleep` without paused time (`timers_waits_and_delays`)**: use `#[tokio::test(start_paused = true)]` so retry/backoff/recovery tests advance simulated time instantly instead of sleeping 10+ wall-clock seconds.
- **Rust — `cargo-nextest` & integration binary consolidation (`worker_and_memory_config`)**: every `tests/*.rs` top-level file compiles and links as a separate binary. Consolidating into `tests/integration/main.rs` with submodules cuts link time, and running via `cargo nextest` gives per-test process isolation, cross-binary scheduling, and JUnit XML timing reports.
- **Go — `t.Parallel()` & `t.TempDir()` (`worker_and_memory_config`)**: Go runs tests inside a package sequentially unless they opt in with `t.Parallel()`. Profile with `go test -json ./...` and add `t.Parallel()` + isolated `t.TempDir()` to slow stateless tests first.
- **Python (`pytest`) — `pytest-xdist` & fixture scopes (`worker_and_memory_config`, `db_worker_reuse`)**: run `pytest --junitxml=.test-optimize/timing.xml --durations=20`; promote read-only/heavy DB or app setup fixtures in `conftest.py` from default `scope="function"` to `scope="session"`/`scope="module"` with per-test transaction rollback, and benchmark `pytest -n auto --dist worksteal`.
