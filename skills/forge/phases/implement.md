# Implement phase

**Enter the phase by declaring the plan's size — before the first dispatch:**

```bash
forge phase implement --tasks-total <N>   # N = checkbox count in tasks.md
```

Pace and **ceremony** resolve from this transition. A session that never
declares stays on the full tail even when it qualifies for the combined close
(ceremony fails closed to `full` at the done gate) — two cohort-5 trials paid
the full ceremony on small changes for exactly this omission.

The same call projects the plan's subagent dispatches from `tasks.md` and warns
on stderr when the projection exceeds `budget.subagents` (default 15) — merge or
trim groups then, before dispatching. It never blocks. `forge status` and the
session reminder show the running count (`dispatches n/<budget>`); `forge status
--brief` is the low-context status read.

Read and follow [../skills/subagent-driven-development/SKILL.md](../skills/subagent-driven-development/SKILL.md).

Every implementer subagent must follow [../references/tdd-core.md](../references/tdd-core.md) (condensed TDD rules — the brief includes the pointer; full skill only when stuck).

On test failures or unexpected behavior, use [../skills/systematic-debugging/SKILL.md](../skills/systematic-debugging/SKILL.md) before proposing fixes.

**Test strategy:** [../references/test-strategy.md](../references/test-strategy.md) — tier 1 (scoped TDD) + tier 2 (narrow task evidence) during implement; **tier 3 (full workspace) runs once per workspace at verify**, not per task. At each group close you also run the **group tier** (step 9 below).

**Pace:** Read `resolvedPace` / effective knobs from `forge status` (or [../references/pace.md](../references/pace.md)). After each **work unit** (below), decide whether to dispatch a reviewer via `review.perTask` + hard floor:

| `review.perTask` | When to dispatch reviewer |
| ---------------- | ------------------------- |
| `always` | After every unit (explicit override only — no preset uses it) |
| `per-group` | When the unit closes a `tasks.md` group (`##` section — OpenSpec or specs engine) (`thorough`, `standard`) |
| `high-risk-only` / `never` | At group close, only when the group holds a hard-floor high-risk task line |

**Reviews land on group boundaries at most — never after a single task inside a
group, high-risk included.** A high-risk task line (match the **task line**, not
the change name or slug) means its group's reviewer is always dispatched — never
a self-check — on every pace, at `--tier capable`. It does not buy an extra
reviewer mid-group.

**Review labels — the rules; the reasoning is in [../references/review-labels.md](../references/review-labels.md).**

- The **final** reviewer is dispatched from [review.md](./review.md), with the
  description **exactly** what `forge review-label final` prints — nothing before
  or after. **Run the command; never type the string.** The trailing session id is
  what makes the record yours, and a mistyped id matches nothing. That rule is
  repeated in both files because forgetting it is what refuses a change.
- **Label the final reviewer, or label nothing.** Group labels
  (`forge review-label <group-dir>`) are optional and feed no number — but once
  any dispatch of yours carries a label, a *missing* `final` label reads as "no
  outside reader" rather than "not adopted", the review file's wording is never
  consulted, and `forge phase done` refuses a high-risk change that genuinely had
  an independent reviewer. Partial adoption is worse than none, and it fails
  silently.

**Head every review file with who wrote it.** A dispatched reviewer names its
resolved model (`Reviewer: claude-opus-5 (task-reviewer)`); a review you wrote
yourself must declare it in one of the phrases `forge score` recognises, and the
list is **closed**: `self-check`, `self-review`, `self-audit`, `self-authored`,
`Reviewer: coordinator`, `reviewed by the coordinator`, `APPROVED (pace …)`,
`SKIPPED (pace …)`.
Describing it in your own words — *"I wrote this myself, no subagent ran"* —
scores as an outside reader you never had.

*Head* is literal: put the phrase in the **opening two paragraphs** (blank-line
separated, any length). Below that only a line beginning `Reviewer:` is reliably
read, and it still has to carry one of the phrases — `Reviewer: coordinator`
works anywhere in the file, `Reviewed by: coordinator` does not.

**For the files this phase writes — `task-review.md` and `group-review.md` — that
wording is not a fallback. It is the whole answer, always.** Host evidence is
scoped to the *final* review only, so a group review is classified from its words
even when the session has full host evidence including that group's own dispatch.
An unrecognised phrasing is scored as an outside reader you never had, and lands
permanently in `sessions.jsonl` and the fleet totals.

Mid-group units get no review and no review file. When pace skips the reviewer at a group close, write `group-review.md` with `Reviewer: coordinator — APPROVED (pace self-check)`; tier-2 evidence stays mandatory for behavior changes. For `per-group` reviews, cover all tasks in that section in one reviewer pass; save as `group-review.md` next to the group’s tasks (or under `.forge/sessions/<id>/tasks/group-<nn>-<slug>/group-review.md`). Prefer `--tier fast` when `models.bias` is `prefer-fast` and the task is mechanical. Cap fix→re-review loops at `review.maxRounds`. Keep each earlier round as `group-review-round<N>.md` beside `group-review.md` (`final-review-round<N>.md` for the final review): the review census counts every one that did not approve as a rejection.

## Plan source

| planType | Task list |
| -------- | --------- |
| `openspec` | `openspec/changes/<name>/tasks.md` via **`/forge:apply`** (preferred), **`openspec-apply-change`** / `/opsx:apply` |
| `specs` | `<specsDir>/changes/<name>/tasks.md` (default `specs/`) — read directly; no vendor CLI steps |

Legacy sessions with planType `throwaway` or `direct`: resume from the session's own artefacts (`plan.md` / `brainstorm/notes.md`); new work always uses the configured engine (`openspec` or `specs`).

For OpenSpec: follow `openspec-apply-change` for CLI steps, but **wrap each task** in the subagent loop (do not implement all tasks inline in coordinator context). For specs: read `proposal.md` / `design.md` / `tasks.md` from the change dir as context, then run the same subagent loop.

## Runtime integrity (hard)

Honor [../references/runtime-integrity.md](../references/runtime-integrity.md) in every brief and review packet:

- Briefs **must never** contain “stub OK”, “later task”, “minimal poll loop only”, or equivalent. Shrink scope only by stopping and asking the user.
- Capability specs beat narrow task wording. Fill reviewer `{CAPABILITY_SPEC_EXCERPT}` from the change's capability specs — not only the task line.
- Do not mark a section complete if libraries exist but nothing in the production path calls them.
- **Deferrals:** if wiring genuinely lands in a later task, register it — `forge defer add --task <id> --reason "…"` — and resolve it when that task lands. Unregistered "later" is a REJECT; unresolved deferrals block `forge phase done`.
- **Spine:** when a task wires a capability into production, update its `spine.json` row (runtimeOwner / writes / evidence). `forge spine check` must pass before verify ends.
- **E2E:** the product-loop acceptance task (last implement task) delivers working `e2e.json` steps and a green `forge e2e run` — steps that would pass against a stubbed handler are invalid.

## Briefs: mark what you measured, and never quote an expected value

A brief is read by a subagent with no chat history, so every sentence in it
lands as established fact. Two habits, both bought the hard way:

- **Tag each load-bearing claim `measured: <how>` or `assumed — verify`.** A
  brief once stated a data-format rule flatly, alongside genuinely measured
  facts, and the implementer had no way to tell which was which. It was an
  assumption, it was wrong, and it survived TDD, self-review and a corpus check
  because every fixture had been built from the brief's own premise. If you did
  not run the command, say so and say what would settle it.
- **State the rule and the fixture; never state the expected number.** The
  implementer derives expected values in code (see
  [../references/tdd-core.md](../references/tdd-core.md)). A quoted figure that
  is wrong produces an assertion that passes against buggy code and looks like
  coverage — three of them appeared in one change's briefs, two caught only
  because an implementer recomputed rather than trusting the brief.

Both apply to **reviewer** packets too: a reviewer told "the totals are 43" will
check for 43.

## Per-unit loop

**A work unit is one implementer dispatch, and by default it is one `tasks.md`
group** — see [Work units](../skills/subagent-driven-development/SKILL.md#work-units-what-one-implementer-dispatch-covers)
for when to split one (high-risk task, more than 4 tasks, a real dependency on a
review verdict, or nothing shared between them). Dispatching task-by-task pays
the subagent ramp-up once per task, and that ramp-up — not review verdicts — is
where Forge's input tokens go.

1. Extract full task text + file paths + relevant **capability** spec sections (not only the task checkbox line) for every task in the unit.
2. Write the unit's brief using [../subagents/implementer-prompt.md](../subagents/implementer-prompt.md) — `.forge/sessions/<id>/tasks/<nn>-<slug>/brief.md` for a single-task unit, `.forge/sessions/<id>/tasks/group-<nn>-<slug>/brief.md` for a multi-task one. Fill `{SESSION_ID}` with the current session id, `{TASK_LIST}` with one block per task (full text, in order, each naming its own task id), and `{TASK_IDS}` with those ids; never leave a target for the implementer to infer from `.forge/active.json`. Fill `{KNOWN_FALSE}` from `forge refute list --task <task-id> --md` (or `none recorded`) — a re-dispatch that omits the refutations from the last round is how the same wrong assumption gets implemented twice. Fill `{QUALITY_CONTEXT}` from `forge quality context --files <the unit's files, comma-separated> --text "<the task text>"` (or `quality: off` when quality is disabled): it prints the code rules from the same thresholds the gate checks, hotspots in those files, and existing code to reuse. **Name each task's tier-2 command in its block**, as a filter for the tests that task adds or changes (`cargo test -p helm-core --lib keymap::`, `node --test src/foo.test.mjs`), never a whole package suite, even when `tasks.md` says "verify `cargo test -p X`": that run belongs to the group tier at group close ([../references/test-strategy.md](../references/test-strategy.md#tier-2--task-completion-evidence)).
3. Dispatch **implementer** subagent — brief includes [../references/tdd-core.md](../references/tdd-core.md). **Model:** follow [../references/model-selection.md](../references/model-selection.md) — resolve via `forge resolve-model --tier <fast|standard|capable>` (billing defaults to **`included`**). Use `fast` when the whole unit is mechanical (1–2 files, complete spec); `standard` for multi-file integration; escalate one capability tier (still `included`) when re-dispatching after `BLOCKED`. Judge the tier from the unit, not from its easiest task. If `omitModel` is true, **omit** the Task `model` parameter entirely (never pass a host-list slug); otherwise pass `model` exactly.
4. **Reviewer** (unless pace skips it):
   - **Mid-group unit (any pace but `always`, high-risk included):** no reviewer, no review file — continue to the next unit.
   - **Group boundary:** dispatch [../subagents/task-reviewer-prompt.md](../subagents/task-reviewer-prompt.md) once, covering **all tasks in the just-finished `tasks.md` group** → `group-review.md` (include each task id + paths). Under `brisk`/`lite` only when the group holds a high-risk task line; otherwise a self-check `group-review.md`.
   - **`always` (explicit override):** dispatch after every unit → `task-review.md`.
   - **Docs-only groups get no dispatched reviewer, on every pace.** A group whose every task carries a valid docs-only `--no-tdd` declaration (instruction text, README, changelog — no handler, no test, no harness step) is reviewed by a coordinator self-check `group-review.md` (`Reviewer: coordinator — APPROVED (pace self-check)`). Measured: a full sonnet reviewer on a docs group read every line and found nothing. A group with even one behavior task, or any high-risk task, still gets its reviewer.
   - `{PRECHECK}` is **required** — run `forge review-precheck` and paste its output verbatim. It verifies every ledger pair, no-TDD declaration, allowance and integrity gate so the reviewer judges reasons instead of re-running suites; an exit 1 means fix the integrity problems before paying for a reviewer.
   - `{DIFF_RANGE}` is **required** — the reviewer returns `NEEDS_CONTEXT` without it and you pay for the dispatch twice. Get it from `forge checkpoint --range --last` (`reviewTarget`), which also names the untracked files a diff hides. At a group close, run `forge group close` (step 8) **before** dispatching the group reviewer — it commits the group (when checkpoints are on), stamps the label, and prints the `reviewTarget` the reviewer reads. After a fix round, run it again before the re-review; a retry keeps the group's whole range.
   - `{KNOWN_FALSE}` — fill from `forge refute list --md --for-diff <range>` (this session's refutations plus up to 20 project entries that mention the changed files), or `none recorded`.
   - `{QUALITY}` — paste `.forge/sessions/<id>/tasks/<group>/quality.md` (including disposition and `before → after` delta), or `quality: off|unavailable|waived (<reason>)`. See [../references/quality.md](../references/quality.md).
   - If `review.depth` is `spec-only`, focus on spec + tests evidence. Fill `{TASK_EVIDENCE_TARGETS}` with one entry per reviewed task (task id, executed-evidence gate state, and exact session/task ledger path), plus `{DIFF_RANGE}`, `{CAPABILITY_SPEC_EXCERPT}`, and `{PRECHECK}` (`forge review-precheck` output — it carries the guard allowances) — read actual code, not the implementer's summary. **Model:** [../references/model-selection.md](../references/model-selection.md) — `forge resolve-model --tier standard` (or `capable` for money/auth/contracts; use `fast` when `models.bias` is `prefer-fast` and not high-risk). Honor `omitModel` / `model` literally. Do **not** skip high-risk tasks.
5. Fix loop until the reviewer approves (max `review.maxRounds` from pace; then escalate to the human). For group reviews, fix any rejected task in the group before continuing to the next group.
   **Run `forge review-check <group-review.md>` on the saved review first, and only backed blocking items start a fix round.** An unbacked Critical/Important item is downgraded to Minor (reported, not fixed in a round); a REJECTED review with no parseable list items stays REJECTED.
   **On REJECT, record what was refuted before re-dispatching:** for each concrete wrong assumption the review contradicted (a claimed behaviour, a data shape, a contract), run
   ```bash
   forge refute add --task <task-id> --claim "<what the implementer believed>" --actual "<what the review/evidence showed>" --source reviewer
   ```
   A rejection in prose is not negative memory — the fix-round brief carries `{KNOWN_FALSE}` from this ledger, and a fresh implementer (or a fresh context after compaction) cannot re-propose a claim it can see was already refuted. Same for a red `forge gate check` / `forge e2e run` (`--source gate|e2e`).
6. **Tier-2 evidence — two paths, know which one this task takes:**
   - **Behavior-change tasks (TDD applies):** evidence comes from
     `forge tdd run --session <id> --task <task-id>` stamps the implementer
     produced during the loop — a red stamp (`--expect fail`) before production
     code, a green stamp (`--expect pass`) after (see
     [../references/tdd-core.md](../references/tdd-core.md)). Each call executes
     the command itself and appends to
     `.forge/sessions/<id>/tasks/<task-id>/tdd-runs.jsonl`; there is nothing for the coordinator to
     stamp by hand here — do **not** also run `forge evidence` for the same
     command; `forge score` reads the stamps directly (an ok pass-stamp counts
     as tier-2 coverage even with no `test-evidence.md`), so this costs
     nothing on the scorecard. For sessions carrying `features.tddEvidence`,
     `forge phase done|finish` refuses a completed task with no fail-stamp
     chronologically before a pass-stamp in that file.
   - **Non-TDD artifacts (docs-only, config, other work with no red/green
     cycle):** do **not** just run the plain evidence command — declare it, so
     the pairing gate knows this task has no red→green cycle to demand:
     ```bash
     forge evidence --task <nn>-<slug> --no-tdd --reason "<why no test cycle applies>"
     # or, with a command that still ran (e.g. a lint pass) — let forge run it:
     forge evidence --task <nn>-<slug> --no-tdd --reason "<why>" -- <lint cmd> [args…]
     ```
     Everything after `--` is executed by the CLI and the exit code is captured,
     not transcribed. The old `--command "<cmd>" --exit 0 --summary` shape still
     works but warns and is labelled `UNVERIFIED` in the file and in
     `forge review-precheck` — an exit code typed by the coordinator is a claim.
     `--no-tdd` writes a durable, reviewer-visible marker that exempts the
     task from the pairing gate; evidence recorded without it does **not**
     exempt anything. A completed task with neither a red→green stamp pair
     nor a `--no-tdd` declaration refuses at `forge phase done`, with no way
     through except producing one of the two. (Template + rules in
     [../references/test-evidence.md](../references/test-evidence.md).)

   **Add `--session <id>` to either command when more than one session is open
   in the project.** Without it the session comes from `.forge/active.json`,
   which is a hint — and both commands write into `sessions/<id>/tasks/<task>/`,
   where `forge score` reads them into that session's scorecard and durable
   ledger. `forge evidence` refuses rather than replace evidence a previous run
   produced, so a wrong guess costs you a re-run rather than somebody else's
   record; naming the session removes the refusal for later runs of the same
   task.

   If an implementer's edit is denied by the test-tamper guard mid-task, see
   **Guarded files** below before re-dispatching.
   **Gates enabled — coordinator re-verify.** When `.forge/config.json` →
   `gates.enabled` is true and the just-finished group's `gates.json` entry
   has a non-empty check, an implementer's task report is self-certification,
   not acceptance: run `forge gate check --group <id>` yourself and require
   green **before** the next step ticks that group's boxes.
7. Mark every task the unit finished complete in `tasks.md` (`- [ ]` → `- [x]`) — tick them from the implementer's per-task report, not from its overall status; a unit that stopped part way leaves the rest unticked. That checklist is the source of truth — fleet/status/health derive `tasksComplete` from it (and heal the session cache). Still run the progress command below when you want `--subagents` updated. Detect group boundary: next line in `tasks.md` is a new `##` heading, or no remaining tasks under the current heading.
8. **Pre-review quality gate + Checkpoint** — see [../references/quality.md](../references/quality.md).
   Before closing a behavior group (when `quality.enabled` is true — on by default):
   ```bash
   forge quality assess --group <nn>-<slug> --tasks <ids>
   ```
   - Implementers already ran `forge quality --worktree` during their REFACTOR step.
   - **Fast-path skip** (no fallback cleaner): verdict is `clean`/`note`, docs-only group (`--no-tdd`), added prod SLOC `< minSloc` (30), high-risk group (holds a high-risk task line — report-only), `quality.cleanup` is `report-only`/`off`, or `git.checkpoint` is `off` (no clean rollback point).
   - **Conditional fallback cleaner (at most 1 pass):** when `act` items remain and cleanup is eligible, checkpoint the implementer's green state first, dispatch [../subagents/quality-cleaner-prompt.md](../subagents/quality-cleaner-prompt.md) (`--tier fast` for simple removals, `standard` for multi-file merges), re-run group-tier tests (`forge evidence --tier3 --scope group -- <cmd>` — if red, `git restore` to the pre-clean checkpoint and mark `reverted`), and re-run `forge quality assess --group <nn>-<slug>` to record the `before → after` delta.
   - **At a group close, make one call instead of four:**
   ```bash
   forge group close --group <nn>-<slug> --tasks <ids>
   # escape hatch when needed: --quality-waived "<reason>"
   # (a false positive: --quality-waived "false positive: <Q-id> <kind> <file:line>: <evidence>")
   # how to tell a real act item from a false positive: references/quality.md "Is an act item real?"
   ```
   It verifies the quality process invariant (fresh `quality.json`, disposition on `act`, newer green group-tier stamp after cleanup), checkpoints (when enabled), computes the group's diff range, checks the
   precheck and takes the review label, then prints one short block:
   `quality`, `reviewTarget` → `{DIFF_RANGE}`, the precheck verdict, and the `label` to use
   as the reviewer's Task description. It stops at the first failing step. The
   checkpoint comes first, so `reviewTarget` already covers exactly this group.
   Paste the full `forge review-precheck` output into `{PRECHECK}` and `quality.md` into `{QUALITY}`.
   The single steps remain for a per-task checkpoint:
   ```bash
   forge checkpoint --group <nn>-<slug> --tasks <ids>   # per-group: at the boundary; per-task: after each task
   ```
   Commits the group's work and records the sha on the session. Never pushes,
   refuses on the default branch (`forge group close` then skips only the commit: the quality gate, range, precheck and label still run), and leaves `.forge/` scratch out of the
   commit. Default is `off`: nothing is committed and reviewers read the
   working tree, as before.

   **Reviewer scope (step 4), without `forge group close`.** The group review runs *before* this
   checkpoint, so fill `{DIFF_RANGE}` from `forge checkpoint --range --last` →
   its **`reviewTarget`** field. While the group is uncommitted that is
   `git diff <last checkpoint>` plus the untracked files named explicitly (a
   diff never shows them); once checkpointed it collapses to a plain commit
   range. Do **not** paste `range` during a pre-checkpoint review — it is
   empty until the group lands. Without checkpoints, every reviewer after task
   1 re-reads all previous tasks' diffs.
9. **Group tier — tests for the group's diff.** At each group close, run the tests related to the group's diff, not the full suite — Jest `--changedSince=<base>`, Vitest `run --changed <base>`. `<base>` is `session.baseCommit` for the outer repo, `session.nestedBaseCommits[<repo>]` for a nested git repo, or the last checkpoint sha when checkpoints are on. Stamp it: `forge evidence --tier3 --scope group -- <cmd>` (never changes the `proven.tier3` verdict). If the group's diff touches test harness, setup files, runner config, package manifests or lockfiles, do **not** run the full suite here — note it in `group-review.md`; verify's single full run covers it. Runner blind spots (locale/translation files Vitest can't trace, name-registered model lists Jest can't see): add explicit test paths; projects list theirs in `AGENTS.md`. Details: [test-strategy.md](../references/test-strategy.md).
10. Repeat.

**Unit sizing:** the rules live in [subagent-driven-development](../skills/subagent-driven-development/SKILL.md#work-units-what-one-implementer-dispatch-covers). One group per dispatch by default; at most 4 tasks; split when a later task needs an earlier one's *review* verdict or when the tasks share no files or spec. **Never put a money/auth/contract/migration task in a multi-task unit** — those keep a 1:1 implementer dispatch, whatever the pace says. Their review is still the group's review at group close.

```bash
forge phase implement --tasks-complete <N> --subagents <total dispatched so far>
```

## Guarded files

A test file that already existed at the session's `baseCommit` (matching
`guard.testGlobs`), plus Forge's own integrity artifacts (`spine.json`,
`e2e.json`, `e2e-results.json`, `verify-evidence.md`, `openspec-verify.md`,
`spec-verify.md`, `test-evidence.md`, `tdd-runs.jsonl`), is **guarded** against
tool-call edits: a `PreToolUse` hook on `Edit`/`Write`/`NotebookEdit`/`MultiEdit`
denies implementer edits to it
during implement/verify/review/finish. Tests an implementer writes fresh
during this session are not guarded — TDD still works. `verify-evidence.md`,
`openspec-verify.md`, and `spec-verify.md` are the exception to the
implement-onward window: they are authored during verify itself (see
[verify.md](./verify.md)), so they stay editable through implement and verify
and freeze starting review.

Forge's own control surface is guarded too, unconditionally, regardless of
`guard.testGlobs` or tracking state: `.forge/config.json`, `.forge/active.json`,
and any session's `session.json`. These are what the guard itself reads to
decide what to guard and which session to guard against — an implementer (or
an agent routing around a denied edit) cannot turn the guard off by rewriting
its configuration or its trust anchors instead of the file it was told not to
touch.

`guard.testGlobs` in `.forge/config.json` overrides the default glob set
(`**/*.test.*`, `**/*.spec.*`, `**/__tests__/**`, `**/test/**`,
`**/tests/**`) — a project override **replaces** the defaults, it does not
add to them, so `{ "guard": { "testGlobs": ["tests/**"] } }` silently drops
guard coverage for `*.test.*` files living outside `tests/`. Read the
project's `.forge/config.json` before assuming the default globs apply. An
override that resolves to zero usable globs (`[]`, or all-blank strings) is
treated as a configuration error, not an opt-out — the guard falls back to
the defaults and warns loudly rather than silently guarding nothing; a
genuine opt-out has to be an explicit, reviewable glob list.

The hook's session resolution does not trust `.forge/active.json` alone: with
no explicit `--session`, it considers every unfinished session in the
enforcement window and denies if **any** of them guards the file, even when
the pointer currently names a different (non-guarding, or out-of-window)
session. A second concurrent session — including a throwaway one created by
`forge new` — cannot turn the guard off for the session actually doing the
work.

- **Implementers must never run `forge test-allow`.** A denied edit is not an
  obstacle to route around; it means the task, as briefed, requires changing a
  file that isn't the implementer's to change. **The hook only intercepts tool
  calls** (`Edit`/`Write`/`NotebookEdit`/`MultiEdit`) — a shell `rm`, `sed -i`,
  or `>` redirect against a guarded file is not intercepted and must never be
  used to route around a deny either; the rule is about the file, not the tool.
- A denied edit comes back as `NEEDS_CONTEXT` or `BLOCKED` with the guard's
  deny message verbatim — read it before re-dispatching; it names the file and
  the escape hatch.
- Only the **coordinator** decides whether the change is legitimate (a test
  genuinely needs to change alongside a contract) and records the allowance
  with a reason:
  ```bash
  forge test-allow <path> --reason "<why this edit is legitimate>"
  ```
  That reason is not private — it lands at
  `.forge/sessions/<id>/guard-allowances.json` and in the reviewer's packet
  (there is no `forge guard list`; paste the ledger file's contents into
  `{GUARD_ALLOWANCES}` yourself), and a weak reason is a review finding (see
  [../subagents/task-reviewer-prompt.md](../subagents/task-reviewer-prompt.md)).
- **The integrity backstop covers tracked files via `git diff` and untracked
  session artifacts via a seal.**
  `forge integrity-check` / `forge phase done|finish` re-check guarded files
  from `git diff` (tracked tests, committed change-dir artifacts, a tracked
  `.forge/config.json`) and from `integrity-seal.json` (untracked
  `session.json`, `.forge/active.json`, session-dir integrity artifacts).
  The seal is written by legitimate Forge writes and compared at every
  `forge phase` boundary; a mismatch fails closed. The hook is still the
  real-time defense.

## Forge constraints (include in every brief)

- **No** autonomous `git commit` or `git push` — implementer subagents never commit. Checkpoints are the coordinator's job and only when `git.checkpoint` is enabled (`forge checkpoint`, which still never pushes)
- **Tier 2 tests only** before claiming task done — narrowest command for this task ([test-strategy.md](../references/test-strategy.md)); **not** the full workspace suite unless the task requires it
- Trace ecosystem consumers when contracts change
- Minimal diff — surgical changes only
- Runtime integrity: no stubs / false success; name the runtime caller; tests must fail on a no-op ([runtime-integrity.md](../references/runtime-integrity.md))

## After all tasks

Proceed to [verify.md](./verify.md) then [review.md](./review.md).
