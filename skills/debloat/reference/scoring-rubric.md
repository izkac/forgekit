# Scoring Rubric & LOC Accounting

All numeric scores and line counts in `.debloat/` reports are computed deterministically by `debloat scan` (implemented in `packages/cli/src/debloat/loc.mjs` and `metrics.mjs`).

## Polarity & Bands

Both scores use the same `0–100` scale where **lower is better**:

| Range | Band | Meaning |
| --- | --- | --- |
| `0–25` | `low` | Lean and straightforward |
| `26–50` | `moderate` | Manageable; targeted cleanup worthwhile |
| `51–75` | `high` | Notable complexity or bloat dragging velocity |
| `76–100` | `critical` | Heavy structural bloat or complexity hotspots |

When `clean` reduces bloat or complexity, both scores move **down** (negative delta = improvement).

## Lines of Code (LOC)

1. **Without dependencies**:
   - `sloc`: non-blank, non-comment source lines counted by a string-aware multi-language scanner (JS/TS, Python, Go, Rust, Java/C/C++/C#, Ruby, Shell, SQL, HTML/Vue/Svelte, plus non-blank lines for test data/fixtures/snapshots when `target=tests`).
   - Also records `total_lines`, `comments`, `blank`, and `files`.
2. **With dependencies**:
   - `sloc = own SLOC + attributed dependency SLOC`.
   - **JS/TS repos**:
     - `target=code` attributes `dependencies` + `optionalDependencies` (transitive graph in `node_modules/`, excluding workspace self-references and third-party `test/`/`docs/`/`examples/` folders).
     - `target=tests` attributes `devDependencies` (transitive test/lint/quality toolchain graph in `node_modules/`).
   - **Non-JS repos / unmaterialized deps**: scans local `vendor/` when present; otherwise sets `status = "unavailable"` and `sloc = null` with an honest note rather than fabricating a number.

## Code Complexity Score (`0–100`)

Weighted composite over scanned source files:

- **35% Cyclomatic complexity**: mean and p95 per-function cyclomatic complexity (`1 + branches`).
- **20% Nesting depth**: p95 peak block/indentation depth across files.
- **20% Function length**: p95 function SLOC and share of functions exceeding 60 SLOC.
- **15% Oversized files**: share of total SLOC in files exceeding 400 SLOC.
- **10% Import fan-out**: share of files with more than 15 imports.

## Bloat Score (`0–100`)

Target-specific weighted composite:

### `target=code`
- **25% Duplication**: percentage of SLOC participating in normalized 6-line duplicate blocks.
- **25% Dead / unreferenced signal**: share of SLOC in non-entrypoint files with zero stem references across the repo.
- **20% Oversized modules**: share of SLOC in files >400 SLOC.
- **15% Dependency burden**: unused direct `dependencies` share + log-scaled dependency-to-own-SLOC ratio.
- **15% Stale comments & markers**: density of commented-out code lines and `TODO`/`FIXME`/`HACK`/`DEPRECATED`/`OBSOLETE` markers.

### `target=tests`
- **25% Duplication**: percentage of test SLOC in normalized 6-line duplicate blocks (duplicated setup/assertions).
- **25% Test hygiene**: skipped/disabled tests (`.skip`/`xit`/`@pytest.mark.skip`/`t.Skip`/`#[ignore]`), sleep/timer calls (`setTimeout`/`sleep`), and assertion-free test files.
- **25% Fixtures, mocks & unreferenced artifacts**: unreferenced fixture/mock/helper SLOC share + excess fixture/mock SLOC above 25% of total test SLOC.
- **25% Size ratio & test deps**: oversized test files (>400 SLOC), test-to-code SLOC ratio above 2.0x, unused direct `devDependencies`, and heavy test-toolchain dependency burden.
