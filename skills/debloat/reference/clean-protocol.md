# Clean Protocol — Strict Zero-Regression Safety Invariant

`debloat` in `clean` mode must **never** break behavior, introduce regressions, or delete an active feature. Follow every gate below in order.

## 1. Pre-flight gates (before editing any file)

1. **Parent analyze report required**:
   - Load the latest `.debloat/*-<target>-<area>-analyze.json` matching the requested `target` and `area`.
   - If none exists, stop and run `analyze` first.
   - Compare `scope.head_sha` against current `git rev-parse HEAD`. If `HEAD` moved significantly, warn the user and re-run `analyze` (or confirm before proceeding).
2. **Clean working tree check**:
   - Run `git status --short`. If unrelated uncommitted changes exist, warn the user and ask before editing so a rollback never collides with their WIP.
3. **Target isolation**:
   - When `target=tests`: touch **only** test files, fixtures, mocks, harnesses, test configs, and test-only `devDependencies`. Never alter production source behavior.
   - When `target=code`: touch **only** production source code, production `dependencies`, and strictly corresponding import/test updates only if an explicitly approved removal of dead code requires updating a dead-code-only unit test (always Tier 3 confirmation if a test must be removed!).
4. **Baseline verification**:
   - Plan verification commands via `debloat signals --target <tests|code> --area <area>`.
   - Execute the baseline commands (typecheck, lint, test, build) **before** making any edit and record every result for `verification.baseline`.
   - If any baseline command fails, **halt** and report the failure to the user. Never clean on top of a red baseline without explicit user authorization.

## 2. Tiered confirmation

Before applying changes, present the action plan grouped by risk tier:

- **Tier 1 (`safe`)**: mechanical dead-code / orphaned-fixture / unused-dep cleanup with verified zero references. May proceed once `clean` is requested.
- **Tier 2 (`refactor`)**: behavior-preserving refactors (deduplication, complexity reduction, fixture trimming, table-driven test consolidation). Must preserve every observable contract and assertion.
- **Tier 3 (`confirm_required`)**: ambiguous or high-risk removals (public exports, feature flags, mock servers, burst/load harnesses, passing tests, skipped tests of unknown value). **Skipped by default** — apply ONLY items the user explicitly approves by Action ID (`A-###`).

## 3. Incremental execution & automatic rollback

- Apply Tier 1 actions in small cohesive batches (typically 1–3 related actions per batch).
- Apply Tier 2 and approved Tier 3 actions **one action at a time**.
- After each batch/action:
  1. Run the relevant verification command(s) (at minimum scoped tests + typecheck/lint).
  2. **If everything passes**: mark action(s) `applied` with a short `outcome_note`.
  3. **If anything fails**:
     - Do **not** paper over the failure by weakening assertions, skipping tests, or adding hacks.
     - Immediately revert only the files modified by that failed batch/action (`git checkout -- <files>` for tracked files; remove any newly created helper files from that step).
     - Re-verify the tree is green.
     - Mark the action `reverted` with the exact failure reason in `outcome_note`.

## 4. Post-clean verification & delta report

1. Run the **full** baseline verification command set after all edits and record results in `verification.post_clean`. Every command that passed at baseline must pass post-clean.
2. Re-scan and scaffold the clean report:
   ```bash
   debloat new --mode clean --target <tests|code> --area <area> --parent <analyze-report-id>
   ```
   `debloat new --mode clean` re-runs `debloat scan`, copies `before_metrics` from the parent report, and computes deterministic `delta` values automatically.
3. Update `actions[]` with final statuses (`applied` | `skipped` | `deferred` | `reverted`) and `outcome_note`, populate `verification.baseline` and `verification.post_clean`, and write `summary.headline` + `summary.top_findings`.
4. Render and validate:
   ```bash
   debloat render --file .debloat/<id>-clean.json
   debloat export --file .debloat/<id>-clean.json
   ```
