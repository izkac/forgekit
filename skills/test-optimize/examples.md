# Test Optimize — worked examples

## 1. Multi-area discovery & scoped `analyze`

**User:** "Our full test suite takes hours. Analyze how to speed it up."

**Agent:**

1. Discover test areas and runners:
   ```bash
   test-optimize areas
   ```
   ```text
   Discovered test areas (2 area(s), 2695 test file(s), 184200 SLOC):

     server                     server                     1450 files   102400 SLOC  runners=jest
     client                     client                     1245 files    81800 SLOC  runners=vitest

   Multiple test areas found — ask the user whether to run for `all` or one area ID above.
   ```
2. Ask the user: analyze **`all`**, **`server`**, or **`client`**?
3. **User:** "Start with `server`."
4. Run static scan (gets config traps, setup traps, pure-test count, and a 17-file stratified sample):
   ```bash
   test-optimize scan --area server --json
   ```
5. Run Jest once on the 17-file stratified sample with JSON timing output, then scaffold the analyze report:
   ```bash
   npx jest --json --outputFile=.test-optimize/server-sample.json <17 sample files>
   test-optimize new --mode analyze --area server --timing .test-optimize/server-sample.json
   ```
6. Inspect the top slow files, `setup.ts`, and `jest.config` / `package.json`, fill phased actions (`O-001`..`O-005`), render, and validate:
   ```bash
   test-optimize render --file .test-optimize/20261206T150000Z-server-analyze.json
   test-optimize export --file .test-optimize/20261206T150000Z-server-analyze.json
   ```

**Phased plan produced:**
- **Phase 0 (`phase0_config`, `safe`)**: `O-001` raise `maxWorkers: 2 → 4` and `workerIdleMemoryLimit: 512MB → 1536MB` (stops worker respawns every 1–2 files; est. `-40%`).
- **Phase 1 (`phase1_harness_setup`, `refactor`)**:
  - `O-002` track dirty collections written during each test and clean only those in `afterEach` (est. `12×` faster cleanup).
  - `O-003` throttle hot-path `readFileSync('owned.json')` to 500 ms while keeping strict lifecycle checks.
  - `O-004` reuse one DB per worker (`reuseWorkerDb: true`), keeping fresh per-file DBs only for schema-mutating suites.
  - `O-005` move ~200 verified pure tests out of `mongo` into the `pure` Jest project.
- **Phase 2 (`phase2_structural`, `confirm_required`)**: `O-006` mount single routers instead of the 55-router barrel in route tests.

---

## 2. Measured A/B `optimize` with automatic rollback on regression

**User:** "Run `test-optimize` optimize on `client` for Phase 0 and Phase 1."

**Agent:**

1. Baseline on frozen 60-file client sample: `132.0s` wall, `625.0s` worker time, `5.6 GB` RAM, `60/60` files passed (`482 passed, 0 failed, 0 skipped`).
2. **A/B test `O-001` (`maxWorkers: 4`, `vmMemoryLimit`)**:
   - Trial `'768MB'`: `132s`, 2 timing flakes (recycled workers too early) → **rejected**.
   - Trial `'1536MB'`: **430s worker time (-31%)**, **~2.6 GB RAM (-54%)**, `60/60` passed (2× repeat anti-flake pass) → **applied**.
3. **A/B test `O-002` (icon stubs for `@heroicons/react` & `lucide-react`)**:
   - JS `transform` hook trial: `+21s` slower (forced Vite off native Rust OXC) → **reverted**.
   - `resolveId`/`load` virtual module exporting only icons statically imported in `src/`: **-15% wall / -20% test time**, `482/482` passed → **applied**.
4. **A/B test `O-003` (lazy `afterEach` hook removing `await vi.importActual('../data')`)**:
   - Pure test execution: `2.80s → 1.17s` (**-58%**), `482/482` passed → **applied**.
5. Scaffold optimize report with post-optimize timing and enforce the zero-coverage-loss gate:
   ```bash
   test-optimize new --mode optimize --area client --parent 20261206T150000Z-client --timing .test-optimize/client-after.json
   test-optimize render --file .test-optimize/20261206T153000Z-client-optimize.json
   test-optimize export --file .test-optimize/20261206T153000Z-client-optimize.json --fail-on-coverage-drop
   ```

---

## 3. Standalone CLI profiling & CI gates

```bash
# Parse any existing Jest / Vitest / Playwright JSON or JUnit XML timing report
test-optimize profile --report ./junit.xml
test-optimize profile --report ./vitest-report.json --format vitest --json

# Fail CI if slowest test file exceeds 30s or optimize dropped coverage
test-optimize export \
  --file .test-optimize/latest-optimize.json \
  --render-md \
  --fail-on-slow-file-ms 30000 \
  --fail-on-coverage-drop
```
