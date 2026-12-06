# Analyze Checklist — `target=code`

Inspect only **production/source code** in the selected area(s). Never bundle test-suite cleanup into a `code` run — tests belong in a separate `--target tests` run.

## What to evaluate

Use `debloat scan --target code --area <area> --json` output as your starting evidence, then inspect the actual code for:

1. **Dead & unused code (`dead_code`, `unused_file`, `unused_export`)**
   - Unreachable branches, unused private helpers, commented-out code blocks.
   - Modules flagged in `unreferenced_candidates`: check dynamic imports, CLI bins, `package.json` `exports`/`main`/`scripts`, framework file-based routes, and reflection/DI registries before calling them dead.
   - Exported functions/types only consumed internally (demote to private) or consumed nowhere (check if part of public package contract → `confirm_required` if public, `safe` if internal).

2. **Dependencies (`unused_dependency`, `heavy_dependency`)**
   - Review `unused_direct_dependencies` and `top_dependencies` from `debloat scan`.
   - Confirm whether a flagged package is loaded dynamically, used as a peer/plugin/CLI, or truly unused.
   - Flag oversized dependencies brought in for a trivial utility (e.g., pulling a 50k-SLOC package for one 10-line helper) as `heavy_dependency` (`refactor` or `confirm_required`).

3. **Obsolete shims, flags & compatibility layers (`obsolete_shim_or_flag`)**
   - Permanently enabled/disabled feature flags, expired migration fallbacks, dead version branches, polyfills for already-unsupported runtimes.
   - Always verify runtime config / env vars / deployment manifests before proposing removal (`confirm_required` if externally toggled).

4. **Duplication (`duplication`)**
   - Inspect `bloat.duplication.clusters`. Only recommend extracting shared helpers when the duplicated logic represents the **same domain concept** (avoid premature abstraction across unrelated features).

5. **Over-abstraction & complexity hotspots (`over_abstraction`, `complexity_hotspot`, `oversized_module`)**
   - Single-use wrapper layers, pass-through factories, redundant DTO/mapper classes that just copy fields 1:1, or tiny wrappers that add indirection without isolating a real boundary — recommend inlining or collapsing them directly.
   - Inspect `complexity.hotspots` (high cyclomatic complexity / deep nesting / >60-SLOC functions), `simplification_candidates`, and `complexity.oversized_files` (>400 SLOC). Propose concrete flatten/split refactors (guard clauses, early returns, extracting pure sub-steps) that lower both complexity and net SLOC while keeping public signatures and behavior identical.

6. **Verbose boilerplate & data-driven simplification (`verbose_boilerplate`)**
   - Long repetitive `if / else if` or `switch` chains mapping keys/codes/routes → replace with a concise lookup table/map (`Record`/`Map`) or declarative rule list.
   - Manual loop/accumulator boilerplate replaceable by clean native stdlib idioms (`Object.fromEntries`, `Set`, `Array.prototype.flatMap`, `URLSearchParams`, `structuredClone`, etc.).
   - Repeated validation, CLI flag parsing, or error-wrapping patterns across sibling modules → unify into one small declarative helper.
   - **Rule for every simplification recommendation**: state the concrete rewrite (`proposed_change`), estimated net SLOC reduction (`estimated_loc_saved`), `complexity_impact`, and `behavior_guarantee` (why every feature, edge case, and return contract works identically).

## Risk-tier calibration (`code`)

| Tier | Typical `code` actions |
| --- | --- |
| `safe` | Unused private helpers/imports, provably dead local branches, confirmed unused internal files with zero callers, confirmed unused internal deps. |
| `refactor` | Replacing repetitive `if`/`switch` chains with lookup tables, flattening deep nesting with guard clauses, inlining single-use pass-through wrappers, deduplicating identical internal logic, replacing trivial heavy dep usage with stdlib — all preserving exact behavior. |
| `confirm_required` | Removing/changing public exports, deleting feature flags or env-var branches, dropping compatibility shims, removing files that might be loaded dynamically or invoked externally. |
