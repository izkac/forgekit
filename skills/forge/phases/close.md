# Combined close (small changes: verify + review in one pass)

Applies when the session's `resolvedCeremony` is **`combined`** (`forge status`).
The resolver grants it only to small, single-capability, low-risk changes with no
wired spine rows; everything else follows [verify.md](./verify.md) then
[review.md](./review.md) as before. If `resolvedCeremony` is missing or `full`,
this file does not apply — do not choose it yourself.

**Why this exists:** measured on the sonnet-hard-v2 cohort, the tail (verify +
review + done) cost 2–4M input tokens per trial against 0.4–0.9M for implement.
Three phases each re-established context to check work that one diff-read
covers. On a small change, one closer subagent does the same checking at a
fraction of the cost — and the integrity gates at `forge phase done` are
unchanged, so nothing rides on trust.

**Request budget:** the whole close — audit, one closer dispatch, one fix round,
finish — should land around 10–15 requests. If you find yourself far above that,
you are re-running the full tail under another name; stop and check why.

**This path is enforced, not suggested.** On a combined session:
`forge phase verify` prints these instructions; `forge review-label final`
defaults the reviewer tier to `standard` and refuses `--tier capable` unless
you pass `--full-tail` (a deliberate, recorded choice to buy the full-ceremony
reviewer anyway); and `forge phase done` refuses while
`reviews/final-review.md` is missing — skipping the closer does not skip the
review, it just fails the gate later.

## Steps

1. **Mechanical audit (coordinator, no dispatch).** Confirm every task is
   ticked in `tasks.md` (or session progress), each behavior-change task has its
   red→green stamps (or `--no-tdd` declaration), and `spine.json` carries its
   `notApplicable` reason. This is reading artifacts, not re-running commands.

   ```bash
   forge phase verify
   ```

2. **Leftover sweep (both engines).** Follow [verify.md](./verify.md) §7
   **before** the closer. The closer is scoped to the session diff and must
   not grep the tree — files `tasks.md` forgot are invisible unless you sweep
   and fix them first.
   - Specs (`planType: specs`): always run `specs-verify-change`; save
     `spec-verify.md` with `Remaining: none`.
   - OpenSpec (`planType: openspec`): run the vendor skill when present; save
     `openspec-verify.md` with `Remaining: none`. Skip the OpenSpec file only
     when the vendor skill is absent. Do not invent a parallel sweep.

3. **One closer dispatch.** Take the label first — the closer **is** the
   session's final reviewer:

   ```bash
   forge review-label final --tier standard   # small change: standard, not capable
   ```

   Dispatch [../subagents/closer-prompt.md](../subagents/closer-prompt.md) with
   the Task description exactly what the command printed. Fill every
   placeholder: `{PRECHECK}` from `forge review-precheck` (verbatim; exit 1 means
   fix integrity first), `{QUALITY_SUMMARY}` from `forge quality summary` (or `quality: off|unavailable`), `{DIFF_RANGE}` from `forge checkpoint --range` (whole session;
   plus untracked files by name), `{TASK_EVIDENCE_TARGETS}` one entry per task,
   `{AFFECTED_TEST_COMMAND}` the narrowest command covering the touched
   workspace(s) (the precheck carries the guard allowances), `{KNOWN_FALSE}` from
   `forge refute list --md --for-diff <range>` (or `none recorded`). **Model:** resolve via
   `forge resolve-model --tier standard` and honor `omitModel`/`model` literally.

4. **Record.** Save the closer's report to
   `.forge/sessions/<id>/reviews/final-review.md`. **Check the first line
   before saving:** it must be the attribution — `Reviewer: <model> (closer)`.
   If the closer's report does not open with it, prepend the line yourself
   using the model the dispatch stamp recorded (`reviews/dispatches.json`) —
   `forge score` classifies this file from its opening lines, and a review
   with no attribution is graded from silence. All four combined trials in
   cohort 5 were missing it. Below that line, save the report verbatim. Write
   `.forge/sessions/<id>/verify-evidence.md` with the closer's tier-3 receipt
   (the closer ran it through `forge evidence --tier3`, so the observed exit
   code is stamped in `verify-runs.jsonl`; that run *is* the session's tier 3 —
   do not re-run it), or `BLOCKED: <reason>` if it could not run. If
   `forge status` still says `tier3 not stamped`, the closer reported a run it
   did not make through the CLI — treat its exit code as UNVERIFIED. A red
   closer run is not re-run in full: have the closer re-prove only the failing
   files with `forge evidence --tier3 --scope failed-only -- <cmd with those files>`
   (green alone = load-induced; still red = real failure — fix, then
   `failed-only` again).

   ```bash
   forge phase review
   ```

5. **Fix round (at most one).** Run `forge review-check .forge/sessions/<id>/reviews/final-review.md`
   first. **Only backed blocking items start a fix round:** an unbacked
   Critical/Important item is downgraded to Minor, and a `NOT READY` / REJECTED
   review with no parseable list items stays REJECTED. `NOT READY` → fix the named findings (dispatch a
   fix subagent for anything non-trivial), have the **same closer** re-check the
   changed files only (`--scope fix` for the tests they touch — never a second
   full run), and update both records. Still `NOT READY` → escalate to
   the human with the findings; do not loop.

6. **Finish as normal** — [finish.md](./finish.md): archive, `forge phase done`
   (runs `forge integrity-check`), cleanup. Every gate that guards the full tail
   guards this one.

## Hard floor (unchanged)

Money / auth / contracts / migrations / secrets never resolve to `combined` —
the resolver enforces it, and if you can see high-risk work that slipped through
(a mid-session scope change, say), treat the session as `full` and say so. Wired
spine rows always take the full tail: an executed product loop cannot be
replaced by a diff-read.
