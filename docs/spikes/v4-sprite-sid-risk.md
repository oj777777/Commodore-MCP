<!-- SPDX-License-Identifier: GPL-3.0-or-later -->

# V4B Sprite Mux and SID Compare Portable Risk Fixtures

**Date:** 2026-12-31
**Scope:** Delayed addendum V4B after Task 37, before Task 38. Early portable
real-VICE risk fixtures/tests for `sprite_mux_check` (Task 33) and `sid_compare`
(Task 34/35). No production or model code changed. Roadmap references: §0.5,
§0.6, §9.2, §9.3, §10.4 and §12.

## Verdict

- **`sprite_mux_check` risk gate: GO.** Complete role-classified real-VICE
  evidence produces `GO` only with exact trace, complete line sampling and
  complete role coverage. Incomplete/truncated/stale/line-only policy evidence
  stays `INCONCLUSIVE`, and observational policy can only return `GO` with an
  explicit `observational-only` scope and incomplete-measurement fallback when
  the write trace is absent.
- **`sid_compare` risk gate: GO.** Fresh per-model VICE spawns produce the
  expected live `SidModel`/`SidEngine` resources, exact register write sequence
  and deterministic per-model WAV output for 6581, 8580 and 8580-digiboost. A
  decoy `.vsf` snapshot is never used or cross-loaded; model mismatch, trace
  truncation and negative-preamble audio remain `INCONCLUSIVE`, while audio
  format mismatch fails the comparison.
- **NO-GO:** incomplete/truncated/line-only policy evidence treated as `GO`
  under `mux_limits`; a decoy `.vsf` snapshot used or cross-loaded by
  `sid_compare`; model mismatch, negative-preamble audio or truncated trace
  reported as a completed match. The fixed fallbacks stay `INCONCLUSIVE` plus
  `inspect-incomplete-measurement` recommendation (or failed comparison for
  audio format mismatch).
- No blocking production bug was uncovered; no production/model fix was needed.

## Fixtures and provenance

All fixture programs are original tiny 64tass sources authored for this
addendum under GPL-3.0-or-later, with no third-party code/assets and no PAC-MAN
dependency. Pre-assembled PRG bytes, SHA-256 digests, load/run addresses,
expected register/verdict records and real VICE observations are committed in
JSON so tests are portable and do not require 64tass at test time.

- `tests/fixtures/v4/sprite-mux-risk.json`
- `tests/fixtures/v4/sprite-mux-risk.asm`
- `tests/fixtures/v4/sprite-mux-risk-stale-pointer.asm`
- `tests/fixtures/v4/sid-compare-risk.json`
- `tests/fixtures/v4/sid-compare-risk.asm`

Assembler provenance: 64tass V1.60.3243 (`64tass --output <file.prg> <source>`).
Real-VICE observations: VICE 3.9 `x64sc` PAL, headless binary monitor.
Fixture license: GPL-3.0-or-later (SPDX headers on all new tests/sources).

## Tests added

- `src/main/vice/spriteMux.risk.test.ts`
  - Validates fixture provenance, source SPDX headers, exact PRG bytes/hashes
    and recorded case/matrix expectations.
  - Fixture-driven Task 32 policy matrix (40 rows) covering observational,
    `mux_limits`, `actors_auras_never_drop` and
    `cosmetics_demote_lowest_first` decisions, scopes, fallback recommendations/
    reasons and violation kinds.
  - Real-VICE `runSpriteMuxCheck` cases for the portable multiplexer and
    stale-pointer programs: exact trace + complete roles, write trace truncation
    (`maxWriteEvents=1`), `$d018`/`$dd00` stale pointer base under both
    `mux_limits` and observational policy, line-only no-trace under `mux_limits`
    and observational, plus a bounded timeout partial-sampling case. All
    sessions/checkpoints/children are cleaned up.
- `src/main/vice/sidCompare.risk.test.ts`
  - Validates fixture provenance/source, exact PRG bytes/hash, model resource
    decode (`SidModel` 0/1/2, `SidEngine` 1), `-model c64` before `-sidmodel`
    argument order for every model and fixture expectations.
  - Real-VICE `captureSidModelTrace` for fresh 6581/8580/8580-digiboost sessions
    verifying live resources, exact 15-event register/value/frame trace,
    no-filter/no-combined-waveform risks, fresh session start options without
    snapshot input, and cleanup.
  - Real-VICE `recordSidAudioFromPrg` twice per model (6 fresh audio children
    total, 2 per model; the separate trace test also starts 3 fresh trace
    sessions, 1 per model, for 15 events each)
    with a decoy `.vsf` supplied in `AudioDeps.snapshotPath`; verifies finalised
    WAV format/sample frames/preamble, expected peak/RMS within ±0.02,
    deterministic same-model WAV hash across fresh spawns, ignored decoy
    snapshot, no snapshots directory, and clean natural child exit 0.
- `src/main/vice/sidCompare.test.ts`
  - Extended comparison decision matrix from the fixture: all three models
    same-model identical PASS (3 same + 3 cross comparisons), audio format
    mismatch FAIL, negative-preamble incomplete audio INCONCLUSIVE partial,
    `sid-model-mismatch` INCONCLUSIVE, truncated trace INCONCLUSIVE, and
    cross-model audio difference informational PASS.

## Real-VICE observations

Recorded via `REQUIRE_VICE=1 npx vitest run ... --no-file-parallelism`; full
logs live in `.superpowers/sdd/2026-12-29-commodore-mcp-v4/v4b-*`.

### `sprite_mux_check`

| Case                                                    | Decision / scope                      | Evidence                                                                                                                                                              |
| ------------------------------------------------------- | ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `exact-role-complete`                                   | `GO` / `role-classified`, ok          | 60/60 samples, missed 0, 18 trace events, armed 32, complete true, role coverage complete, exact slot 0 line 120 swap `$80`→`$81` (y 110, role cosmetic, pc non-null) |
| `truncated-write-trace`                                 | `INCONCLUSIVE` / `observational-only` | 40/40 samples, trace truncated at 1 event, complete false, fallback inspect-incomplete-measurement                                                                    |
| `stale-pointer-base` (`mux_limits` and `observational`) | `INCONCLUSIVE` / `observational-only` | 40/40 samples, 12 trace events, pointerTracking `screen-base-changed`, complete false, stale warning/limitation                                                       |
| `line-only` (`mux_limits`)                              | `INCONCLUSIVE` / `observational-only` | 20/20 samples, armed 0/events 0, coarse swaps, no write trace                                                                                                         |
| `line-only` (`observational`)                           | `GO` / `observational-only`           | 20/20 samples, armed 0/events 0, honest scope/coarse limitations, fallback inspect-incomplete-measurement                                                             |
| timeout partial                                         | `timeout`, `INCONCLUSIVE`, ok false   | 0/46800 samples, missedStops 46800, complete false                                                                                                                    |

Policy matrix: all 40 fixture rows passed for every policy; `GO` never appears
for incomplete/truncated/stale/line-only `mux_limits`/role-policy rows.

### `sid_compare`

| Model          | Live `SidModel`/`SidEngine` | Trace events | WAV peak / RMS      | Deterministic across two fresh spawns |
| -------------- | --------------------------- | ------------ | ------------------- | ------------------------------------- |
| 6581           | 0 / 1                       | 15           | 0.350311 / 0.130560 | yes (`51fdacce…`)                     |
| 8580           | 1 / 1                       | 15           | 0.192719 / 0.071343 | yes (`2df51090…`)                     |
| 8580-digiboost | 2 / 1                       | 15           | 0.427307 / 0.158779 | yes (`663e38ad…`)                     |

All models: WAV 48000 Hz mono 16-bit, 3830 data bytes / 1915 sample frames,
preamble 0; exact write trace registers/values/frames match fixture; decoy
`.vsf` untouched and `snapshotUsed: ""`; no `snapshots` artifact directory.
Comparison matrix rows match contract verdicts (see fixture JSON observations).

## Limitations

- Fixture programs are minimal synthetic SID/VIC register writers, not full
  games; sprite collision latches, audio analog hardware fidelity, badline/DMA
  cycle stealing and broader software behavior remain out of scope.
- Real VICE raster conditions normally hit requested lines exactly. Natural
  missed-line-stop handling is retained in Task 32/33 model and fake-session
  unit tests plus the explicit policy matrix; the real-VICE risk fixture covers
  partial sampling via deterministic timeout (`missedStops > 0`), deterministic
  trace truncation (`maxWriteEvents=1`), stale pointer tracking and line-only
  no-trace modes rather than injecting an artificial VICE fault.
- SID WAV peak/RMS expectations are recorded from VICE 3.9 real output with
  ±0.02 tolerances; exact PCM hashes are recorded as observations and asserted
  for same-model reproducibility across fresh spawns, not as cross-build
  constants.
- `sid_compare` trace fixture uses a single 3-frame register sequence; wider
  sample-mode/audio tolerance matrices remain covered by Task 34/35 unit tests.
- The full trace document SHA-256 includes line/cycle values that can vary
  slightly with VICE boot timing; risk tests assert the exact
  frame/register/value sequence plus a valid SHA-256 shape, while WAV hashes are
  deterministic across fresh same-model spawns.
- Test scope is bounded; full `REQUIRE_VICE=1 npm run verify` was intentionally
  not run for this delayed addendum.

## Commands and evidence

Logs are stored under `.superpowers/sdd/2026-12-29-commodore-mcp-v4/`:

- `v4b-red-vitest.log` — fixture-absent RED control.
- `v4b-green-real-vice.log` — targeted `REQUIRE_VICE=1` GREEN with zero skips.
- `v4b-typecheck.log`, `v4b-lint.log`, `v4b-prettier.log`, `v4b-diff-check.log`,
  `v4b-docs-refs.log` — static checks.
- `task-v4b-report.md` — implementation report, commit and standalone/no-push
  confirmation.
