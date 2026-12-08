# Verify phase

**Ceremony check first:** if `forge status` shows `resolvedCeremony: combined`,
follow [close.md](./close.md) instead of this file and [review.md](./review.md) —
one closer pass covers both. This file is the `full` tail.

Read and follow [../skills/verification-before-completion/SKILL.md](../skills/verification-before-completion/SKILL.md) and [../references/test-strategy.md](../references/test-strategy.md).

## Required checks

**Order:** audit tier 2 (step 1) → **leftover sweep (step 7) + session quality rollup (`forge quality assess --session`)** → tier 3 (step 2). Running the leftover sweep and whole-session quality check before the full test run ensures any cleanup edits are covered by that one tier-3 run.

### 1. Audit tier 2 evidence (per task)

For each completed task under `.forge/sessions/<id>/tasks/<nn>-<slug>/`:

- `test-evidence.md` exists with command, exit code `0`, and pass summary (or key output lines).
- `task-review.md` shows **APPROVED** (legacy sessions: `spec-review.md` + `quality-review.md`).
- Evidence uses tier 2 scope (narrow) unless the task documented a tier-2 full-workspace exception.

If any task lacks evidence, shows non-zero exit, or reviewers rejected test coverage → **stop** and fix or re-dispatch that task's implementer.

**Do not** re-run tier 2 commands here — audit the artifacts.

### 2. Tier 3 (scope from pace)

After the tier 2 audit **and the leftover sweep (step 7, with its fixes)** are done, honor `verify.tier3` from [../references/pace.md](../references/pace.md) / `forge status`:

| `verify.tier3` | Action |
| -------------- | ------ |
| `full-workspace` | One full test per affected workspace, one workspace after another (default thorough/standard) |
| `affected-only` | Full test only for workspaces touched by this change |
| `audit-tier2-only` | Do **not** run the suite; record deferral to push/CI in `verify-evidence.md` |

```bash
forge evidence --tier3 -- npm test [-- --workspace <affected>]   # once per affected workspace, sequentially
```

Run each affected workspace's full suite **exactly once**, one after another —
never in parallel. Full runs (`--scope full`, the default) take a cross-session
lock at `<git-common-dir>/forge/leases/tier3.lock` (`.forge/leases/tier3.lock` outside git),
shared by every worktree of the repo. If another session holds it, you see
`lease tier3 held by <slug> (pid N, since T) — waiting` and the run proceeds when
it frees; a dead holder is taken over, and if the lock cannot be created the run
proceeds with a warning. Scoped runs never wait. A full run that waits behind
another session's can outlast a host shell timeout — run it in the background
when your host offers that.

**Run it through `forge evidence --tier3`, not bare.** The CLI executes the
command and stamps the observed exit code and output tail into
`.forge/sessions/<id>/verify-runs.jsonl`; it prints a receipt block to paste.
A tier-3 exit code you typed into `verify-evidence.md` yourself is a claim —
`forge status` reports `tier3 not stamped` until a stamp exists, and the final
reviewer reads that. (The command after `--` is spawned as an argv array, no
shell; on Windows name the `.cmd` shim or run through `node`.)

When contracts changed and tier3 is not `audit-tier2-only`, also run tests in downstream consumer workspaces (project ecosystem-impact policy).

Save to `.forge/sessions/<id>/verify-evidence.md`, pasting the receipt:

```markdown
# Verify evidence — tier 3

- **Workspaces:** your-workspace, …
- **Command:** `npm test -- path/to/scoped.test.ts`
- **Exit code:** 0
- **Run at:** 2026-06-07T12:00:00Z
- **Recorded by:** forge evidence (executed — …) → `verify-runs.jsonl`
```

Cite this file when claiming the implementation passes. Exit code must be `0` before leaving verify (or the red run cleared by a green `failed-only` re-run, below). A red tier 3 refutes something: before fixing, record it — `forge refute add --task <task-id> --claim "…" --actual "…" --source tier3` — so the fix-round brief carries it.

**Stamp scopes.** `forge evidence --tier3 --scope full|failed-only|fix|group -- <cmd>` (`--scope` needs `--tier3`; default `full`). `forge status` → `proven.tier3` judges by the last `full` stamp: green is ok; red followed by a green `failed-only` is ok "via failed-only"; `fix` and `group` stamps never change the verdict; no full stamp reads "not stamped".

**Red full run.** Do not run the full suite again. Re-run only the failing files:

```bash
forge evidence --tier3 --scope failed-only -- npm test -- <failing files>
```

Green alone means the failures were load-induced and tier 3 counts as passed. Still red is a real failure: record it with `forge refute add … --source tier3`, fix, and re-run those files with `--scope failed-only`.

**Fixes after the full run** (sweep or review findings): run only the tests for what the fix touched, `forge evidence --tier3 --scope fix -- <cmd>`. The one exception: a fix that touches test harness, setup files, runner config, package manifests or lockfiles earns one more `full` run.

### 2b. Strict typecheck — enforced at the gate, not here

Tier 3 runs **tests**, and Vitest transpiles without type-checking — so green tests do
**not** prove the code compiles under strict `tsc`. You do **not** need to run the full
build gate to leave verify — strict typecheck is enforced automatically by the `pre-push`
hook (diff-scoped, on every push / launcher **Publish**) and the full typecheck + tests on
`development` by CI. If you want local certainty on the types you touched, optionally run:

```bash
npm run build:packages           # fresh dist/ so dependents resolve current .d.ts
node scripts/agent-check.mjs     # strict typecheck + tests for the diff-affected workspaces
```

— but a clean tier-3 test audit is the bar to leave verify; the Publish/push + CI gate
(`shared-build-gate` capability) catches any strict-mode breakage before it's shared.

### 3. Runtime wiring audit

Honor [../references/runtime-integrity.md](../references/runtime-integrity.md).

For each requirement in the change's **capability specs** (not only `tasks.md`):

- Name the **production caller** (job kind, endpoint, CLI, …) that invokes the implementing code.
- Library-only / stub handler / false success / enqueueable-but-unhandled kind → **stop**. Add wiring or mark explicit gaps; do not advance.

Record the trace in `verify-evidence.md` (a short REQ → caller table is enough).

### 4. Product-loop E2E — executed, skipped, or BLOCKED

Before leaving verify / claiming the change complete, pick **one**:

1. **Run.** Confirm `e2e.json` (scaffolded at plan time via `forge e2e init`) drives the **closed product loop** — not a single job slice. When the design has a producer/consumer split (analyze vs execute, proposals vs ratify), the loop is: produce artifact → consumer reads it → decision/state change → **next run's output differs from baseline**. Steps must assert domain side effects; a step list that would pass against a stubbed handler is invalid. Then `forge e2e run` — it covers **this change's own steps**; a project's full e2e smoke suite belongs in CI, not in each change. A **green run** is required; results go stale if `e2e.json` changes afterwards (re-run). Prose in `verify-evidence.md` no longer satisfies the done gate.
2. **Skip.** If the project is `forge e2e disable`'d or this session was `forge e2e skip`'d (user asked this conversation), do **not** run E2E and do **not** write `BLOCKED`. Record the skip reason under `## Product loop`. A missing recorded harness is not a skip — still author a cheap `e2e.json` unless skip/disable is set.
3. **BLOCKED.** Only when the required loop could not run. Leave an explicit **`BLOCKED`** list in `verify-evidence.md`. The done gate then refuses `done` until unblocked or the user signs `--allow-incomplete`. Known debt uses `## Known debt` / `## Out of scope`, never `BLOCKED`. (`e2e.json` `notApplicable` is only for loops no command can drive — reviewers police the reason.)

Keep a short loop narrative under `## Product loop` in `verify-evidence.md` as reviewer context — the gate checks the executed results, not the heading. A leftover `BLOCKED` heading is ignored when the loop is skipped or `e2e-results.json` is green and current.

Also enforce **job-kind closure**: every product-surface job kind is wired end-to-end or deleted from enums/API/UI before complete. And the **consumer–producer rule**: anything the UI/API reads must be proven written by the production path.

Do **not** mark the change complete or advance to `done` while a critical path is stubbed, unwired, or unverified without `BLOCKED`. Green unit/tier-3 suites alone are not enough when jobs/workers/orchestration are in scope (`integrity.requireE2E`).

### 5. Mechanical gate

```bash
forge spine check        # every capability row wired (library → runtime owner → writes → evidence)
forge e2e check          # green, current e2e-results.json (steps hash matches e2e.json)
forge defer list         # no unresolved deferrals
forge integrity-check    # combined; forge phase done runs the same checks
```

`forge integrity-check` also enforces the test-tamper guard and (for sessions
carrying `features.tddEvidence`) the red→green pairing gate: a guarded test
tracked at `baseCommit` and modified, deleted, or renamed with no recorded
allowance refuses here, on every host — hooked or not, since this check reads
`git diff` directly rather than depending on the `PreToolUse` hook. Untracked
session artifacts (`session.json`, `.forge/active.json`, session-dir
integrity files) are covered by the integrity seal compared at this same
gate and at every `forge phase` boundary; a mismatch fails closed. A completed
task missing an ok `forge tdd run --expect fail` stamp chronologically before
its ok `--expect pass` stamp — with no `--no-tdd` declaration in its
`test-evidence.md` — also refuses here. A session that tampered with its own
tracked tests cannot reach `done` by skipping the hook.

Fix any failure before proceeding — `forge phase done|finish` refuses on the same problems.

### 6. Plan completeness

- Confirm every plan task is marked complete.
- Confirm no tier 2 evidence contradicts another.
- For OpenSpec: `openspec instructions apply --change "<name>" --json` shows expected progress.
- Requirements met = line-by-line vs **capability specs**, not vs a narrowed task reading.

### 7. Leftover sweep (before tier 3 and final review)

Forge's implementers and reviewers stay inside `tasks.md` and the session
diff. That is why leftover consumers, docs, and files nobody listed survive a
green verify. This step catches them. **It runs before tier 3 (so the single full run covers its fixes) and before final review.**

#### Specs (`planType: specs`) — always on

Follow [../skills/specs-verify-change/SKILL.md](../skills/specs-verify-change/SKILL.md).
You (the coordinator) run this — not the final reviewer. Search the tree,
including files `tasks.md` never named. Fix **every** finding: CRITICAL,
WARNING, **and SUGGESTION**. Skip only an explicit no-action or a recorded
design decision. Save the report plus this block to
`.forge/sessions/<id>/spec-verify.md`:

```markdown
## Forge disposition

- Fixed: <what you changed, or none>
- Skipped: <finding> — <design-decision / explicit no-action reason>
- Remaining: none
```

Do not run the vendor OpenSpec sweep on a specs session, even if that skill
is on disk. Specs leftover is `spec-verify.md` only.

#### OpenSpec (`planType: openspec`) — when the vendor skill is present

Available means the vendor skill or slash command exists in the project
(`.cursor/skills/openspec-verify-change/`, `/opsx:verify`, …) **and** this
session's `planType` is `openspec`. If the skill is missing, skip it — do not invent a parallel sweep. Do not ask an OpenSpec session for
`spec-verify.md`.

1. Follow the vendor `openspec-verify-change` skill (or `/opsx:verify`) for
   the session's change. You (the coordinator) run this — not the final
   reviewer, who is forbidden from directory sweeps. Search the tree,
   including files `tasks.md` never named.
2. Fix **every** finding: CRITICAL, WARNING, **and SUGGESTION**. Leftover
   local copies, stale imports, missed files, and docs examples count.
   Dispatch a fix subagent for anything non-trivial.
3. Skip a finding only when it explicitly says no action, or it matches a
   recorded design decision that fixing would contradict. Record those under
   **Skipped** with the reason. Do not skip "nice to have" leftovers.
4. Prove the fixes before tier 3 runs (it covers them); if tier 3 is already
   stamped, run only the touched tests with `--scope fix` (see step 2). Then
   re-run OpenSpec verify. Cap at two extra passes (three total). Still dirty →
   stop and ask the user; do not loop.
5. Save the vendor report plus this block to
   `.forge/sessions/<id>/openspec-verify.md`:

```markdown
## Forge disposition

- Fixed: <what you changed, or none>
- Skipped: <finding> — <design-decision / explicit no-action reason>
- Remaining: none
```

`forge phase review` and `forge phase done` refuse while the engine's report
is missing or lacks a `Remaining: none` line. The vendor's "ready for archive
(with noted improvements)" is **not** enough — that is how SUGGESTION
leftovers used to ship.

```bash
forge phase verify
```

## Re-proving after tier 3 (no second full run)

- Tier 3 failed → re-run only the failing files, `--scope failed-only` (green alone = load-induced; still red = real failure: refute, fix, `failed-only` again)
- Sweep, quality-review or final-review fixes → run only the touched tests, `--scope fix`
- Fix touched test harness, setup, runner config, package manifests or lockfiles → one more `full` run (the only exception)
- Reviewer flagged a test gap → add the test and run it with `--scope fix`
- User explicitly asks for a fresh full run → run it

## When NOT to re-run

- Tier 2 narrow commands — already audited; duplicating them is slow and redundant
- Tier 3 passed and nothing changed since — do not run full suite again "for freshness"
- A second full suite because code was edited after `verify-evidence.md` was recorded — use `--scope fix`

Then proceed to [review.md](./review.md). Leftover findings must already be
fixed — the final reviewer reads the **post-fix** diff.
