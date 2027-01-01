<!-- SPDX-License-Identifier: GPL-3.0-or-later -->

# Verification and CI notes (Commodore MCP 4.0.2)

This document records the verification actually performed for Commodore MCP
4.0.2, the pinned real-VICE toolchain, measured versus projected performance
figures, coverage denominators, and the GitHub Actions gates defined for it.
The normative upgrade guide is [`migration-v4.md`](migration-v4.md); the
verification/review workflow is in
[`development-workflow.md`](development-workflow.md). It separates the 4.0.2
input-replay strict verification and tagged release proof, the previous tagged
4.0.1 release proof, the previous tagged 4.0.0 release proof, current
standalone CI observations, the tags/releases and npm state observed on
2027-01-01, and the historical 3.0.0 verification record. Local, historical,
and tagged GitHub Actions results are identified separately.

## Current 4.0.2 verification state

- The MCP product version is `4.0.2` (root `VERSION`, `package.json` and
  generated `src/mcp/version.ts`) with exactly **62 tools** and a **28-tool**
  `batch_execute` allowlist.
- **Input replay strict verification repair:** default isolated
  `input_replay verify` requires at least one meaningful checkpoint result.
  Empty legacy checkpoints are skipped and counted; default zero-checkpoint
  verification fails with `verificationMode: "timeline_only"` and a warning.
  Explicit `allowTimelineOnly: true` is an opt-in timeline-only pass that
  remains report WARN, never PASS. `stateVerified`, `checkpointsSkipped`, and
  `finalCheckpointChecked` distinguish complete, partial, timeline-only, and
  mismatching results; missing actual evidence fails closed, `force` and
  `allowDifferentBuild` never bypass state checks, and `play` remains unchanged.
  `record_checkpoint` captures memory ranges, screen hash, and named registers
  through read-only chunked capture with strict selector limits, stopped-frame
  boundary checks, pre/post fingerprints, and stop/capture race handling.
- **Local mandatory verification (before 4.0.2 tagging):** full
  `REQUIRE_VICE=1 npm run verify` passed **66 test files / 1,413 tests, 0 failed, 0 skipped** with
  JUnit/JSON reporters; the zero-skip checker confirmed **11 required real-VICE
  files / 41 required tests, 0 skipped required, 0 allowed baseline skips**.
  The Orbit Scoop sample passed with `stateVerified: true`,
  `finalCheckpointChecked: true`, `checkpointsSkipped: 0`, one checkpoint,
  zero mismatches, and report summary `{ total: 4, pass: 2, fail: 0, warn: 2 }`.
  The On the Run trial (commit `577f3610c4a1e11a9e821ad751fe6f1da1fccbee`,
  PRG 2,048 bytes SHA-256
  `02f4dbbee365f49863d359cc4bd52aa94e4fd096f28ef538ee1232a0df8409ea`,
  resolved entry `2061` by `basic-sys`) passed positive state verification and
  failed as expected for a deliberately corrupted memory checkpoint without
  upstream source edits. Independent Agent B QA returned PASS after fixing
  legacy-selector and concurrent-capture findings.
- **Tagged 4.0.2 release (observed 2027-01-01):** PR #2 merged to `main` at
  `5e492604b1833a93102d93f5f126b199477cdedc` (`5e49260`), preserving commit
  `2aa85ff`. Annotated tag `v4.0.2` (tag object
  `bd29af428c598597287fa5c3305f653b713a7c1d`, peeled to `5e49260`) triggered
  release workflow run
  [`53181686433`](https://github.com/oj777777/Commodore-MCP/actions/runs/53181686433),
  which passed all five jobs: `verify release package`, `real VICE 3.9 release
  proof (Linux)`, `clean-container smoke`, `publish npm package with
  provenance`, and `create GitHub release`. GitHub Release
  [`v4.0.2`](https://github.com/oj777777/Commodore-MCP/releases/tag/v4.0.2)
  was published on 2027-01-01 with `commodore-mcp-4.0.2.tgz` (1,412,118 bytes,
  SHA-256
  `dd7d2e701c83bf76f1efc8335059fcd84ee744364538a6b9f10761663699dda3`).
  npm `commodore-mcp@4.0.2` is published as `latest` (versions
  `0.0.0-stage`, `4.0.0`, `4.0.1`, `4.0.2`); a fresh-cache
  `npx --yes commodore-mcp@4.0.2 --version` prints `4.0.2`, and the npm
  tarball SHA-256 matches the GitHub Release asset. Main CI run
  `53179947081` and verification-only release dispatch `53180913799` passed
  on the same commit before tagging. The historical tagged `4.0.1` release
  record and `4.0.2` npm/CI evidence are kept separate.

## Previous 4.0.1 release record

- The MCP product version is `4.0.1` (root `VERSION`, `package.json` and
  generated `src/mcp/version.ts`) with exactly **62 tools** and a **28-tool**
  `batch_execute` allowlist.
- **Entry-point resolution fix:** the shared resolver applies this order:
  explicit numeric entry address, explicit entry label, conventional `main`
  label, valid C64 BASIC `SYS` startup stub from compiled PRG bytes,
  first-label fallback with a warning, then existing autostart. Project config
  can persist `entryFile` and `runEntry` (label or address); explicit missing
  labels and out-of-payload addresses fail instead of silently falling back.
  `BuildIdentity.entryAddress` remains the existing hashed field and is the
  address actually used by execution; `resolvedEntry` is non-hashed build
  result metadata and is not persisted in manifests.
- **On the Run external trial (P0.6):** in a temporary checkout at commit
  `577f3610c4a1e11a9e821ad751fe6f1da1fccbee` (source unchanged, no
  `main = gameEntry` workaround), the built PRG is 2,048 bytes with SHA-256
  `02f4dbbee365f49863d359cc4bd52aa94e4fd096f28ef538ee1232a0df8409ea`.
  Both automatic `basic-sys` detection and persisted explicit-label
  configuration resolve entry `2061` and produce the same build identity.
  Reopening without repeating `--entry` passes the title check (`ON    THE`,
  `(C)1991 BY GREEZ`, `PRESS FIRE,PL.1!`; 320x200 screenshot 2,221 bytes,
  SHA-256
  `4afbed60a25582536047320e6d84ea87b6477accd448155158c6465574cb7cb9`), the
  port-1 fire start, HUD, and 21/21 gameplay steps over 105 frames.
- **Local mandatory pre-release gates (P0.1–P0.7):** on Ubuntu Linux x64 with
  pinned VICE 3.9 and 64tass 1.60.3243, static checks passed; targeted P0.2
  ran 4 files / 136 tests, P0.3 5 files / 48 tests, P0.4 7 files / 149 tests,
  and P0.5 synthetic real-VICE integration passed with the marker verified
  through the VICE binary monitor. Full `REQUIRE_VICE=1 npm run verify` passed
  **63 test files / 1,353 tests, 0 failed, 0 skipped**; the zero-skip checker
  confirmed **10 required real-VICE files / 36 required tests, 0 skipped**
  against the baseline 54 files / 1,255 tests at `104d438` with no tests
  removed or weakened. Independent Agent B QA/security review returned PASS
  with no blocking findings. Warning honesty remains: Orbit Scoop's report
  summary is `{ total: 4, pass: 2, fail: 0, warn: 2 }`; `0 failures` does not
  mean all checks passed without warnings.
- **Tagged 4.0.1 release (observed 2026-12-31):** PR #1 was merged to `main`
  at `9ba42d088e2bb44ff48629216354a6b1fb1ee665` (`9ba42d0`), preserving commits
  `ac24383` (entry-point resolution) and `6fbccba` (version 4.0.1). Annotated
  tag `v4.0.1` (tag object `6b29939925a1ed39b8fcddd6da50e5b20b30acb1`, peeled
  to `9ba42d0`) was pushed and triggered release workflow run
  [53042315227](https://github.com/oj777777/Commodore-MCP/actions/runs/53042315227),
  which passed all five jobs: `verify release package` (45s), `real VICE 3.9
  release proof (Linux)` (5m20s), `clean-container smoke` (56s), `publish npm
  package with provenance` (11s), and `create GitHub release` (12s). GitHub
  Release [`v4.0.1`](https://github.com/oj777777/Commodore-MCP/releases/tag/v4.0.1)
  was published on 2026-12-31 with `commodore-mcp-4.0.1.tgz` (1,386,172 bytes,
  SHA-256
  `21c0b34db037ed5060007fab7b85ff326cf04496a0d3df8e15d979804d86ff96`). The npm
  package `commodore-mcp@4.0.1` is published as `latest` (`npm view
  commodore-mcp version dist-tags --json` returned version `4.0.1`, dist-tag
  `latest: 4.0.1`; registry versions include `0.0.0-stage`, `4.0.0`, and
  `4.0.1`). A fresh-cache `npx --yes commodore-mcp@4.0.1 --version` printed
  `4.0.1`, and a temporary `npm install commodore-mcp@4.0.1` produced working
  bin links and `4.0.1`; the packed tarball contains the executable
  `bin/commodore-mcp.cjs`. The verification-only manual dispatch run
  [53041492892](https://github.com/oj777777/Commodore-MCP/actions/runs/53041492892)
  on the same commit passed verify, real-VICE, and clean-container jobs with
  publish and GitHub release skipped, and main CI run
  [53040735421](https://github.com/oj777777/Commodore-MCP/actions/runs/53040735421)
  at `9ba42d0` passed the Ubuntu verify and real-VICE jobs (nightly skipped by
  design).

## Previous 4.0.0 release record

- For the 4.0.0 release, the MCP product version was `4.0.0` (root `VERSION`
  and generated `src/mcp/version.ts`) with exactly **62 tools** and a
  **28-tool** `batch_execute` allowlist.
- **Package/release availability (observed 2026-12-31):** annotated tag
  `v4.0.0` points to commit
  `7a8090e3c62493da9c3f9ae073b66df542dc3e1e` (`fix: set package repository
  metadata for provenance`) on `main`. Release workflow run
  [53011174215](https://github.com/oj777777/Commodore-MCP/actions/runs/53011174215)
  succeeded for all five jobs (`verify release package`, `real VICE 3.9
  release proof (Linux)`, `clean-container smoke`, `publish npm package with
  provenance`, `create GitHub release`). GitHub Release
  [`v4.0.0`](https://github.com/oj777777/Commodore-MCP/releases/tag/v4.0.0)
  was published on 2026-12-31 with the `commodore-mcp-4.0.0.tgz` asset, and
  the npm package
  [`commodore-mcp@4.0.0`](https://www.npmjs.com/package/commodore-mcp) is
  published as `latest` (`npm view commodore-mcp version dist-tags --json`
  returned version `4.0.0`, dist-tag `latest: 4.0.0`). The README badge shows
  `npm%20version-4.0.0` and links to the npm package; `npx -y
  commodore-mcp@4.0.0` is documented and `npx --yes commodore-mcp@4.0.0
  --version` printed `4.0.0`. The separate `toolchain-v3.9` release remains
  published with the pinned toolchain archives.
- **Current standalone CI observation (checked 2026-12-31):** the latest
  completed standalone `main` push CI run
  [53011170821](https://github.com/oj777777/Commodore-MCP/actions/runs/53011170821)
  (commit `7a8090e`, 2026-12-31) succeeded in both the `verify
  (ubuntu-latest)` job and the pinned `real VICE 3.9 (Linux)` job; the nightly
  job was skipped by design. The preceding CI run
  [52973453526](https://github.com/oj777777/Commodore-MCP/actions/runs/52973453526)
  (commit `ba66809`, 2026-12-31) succeeded in both the `verify
  (ubuntu-latest)` job (49 passed / 4 skipped test files, 1220 passed / 23
  skipped tests, with real-VICE files skipped outside the real-VICE job) and
  the pinned `real VICE 3.9 (Linux)` job (**53 test files / 1243 tests passed,
  0 failed, 0 skipped**, sample report `summary: { total: 4, pass: 2, fail: 0,
  warn: 2 }`); the nightly job was skipped by design. The earlier run
  [52965116706](https://github.com/oj777777/Commodore-MCP/actions/runs/52965116706)
  (commit `7753fd4`) failed only the `snapshotFork.risk.test.ts` timeout test
  (`expected 'completed' to be 'timeout'`) in the real-VICE job and passed
  `verify (ubuntu-latest)`; `ba66809` made that snapshot-fork timeout risk
  deterministic. The earlier completed run
  [52947589528](https://github.com/oj777777/Commodore-MCP/actions/runs/52947589528)
  (commit `121c2ce`, 2026-12-31) succeeded in both the `verify (ubuntu-latest)`
  job and the pinned `real VICE 3.9 (Linux)` job; the nightly job was skipped
  as designed. Its uploaded `real-vice-results` artifact (ID `18321494868`)
  contained JUnit/JSON reports with **53 test files / 1243 tests passed, 0
  failed, 0 skipped** and a sample report run with `summary: { total: 4, pass:
  2, fail: 0, warn: 2 }`. That run is on standalone main and includes standalone
  follow-up commits after the original separation point; it is reported as
  current standalone CI evidence, not as a v4.0.0 release-tag run or a run of
  this documentation working tree. The earlier completed run
  [52937788559](https://github.com/oj777777/Commodore-MCP/actions/runs/52937788559)
  (commit `e9a709f`) also succeeded and reported 52 files / 1232 tests, 0
  failures, 0 skips.
- **Warnings are not failures, and 0 failures is not warning-free:** the
  current sample report summary has 2 `warn` results alongside 2 passes and 0
  failures. The `warn` count is the number of results carrying at least one
  warning (gameplay startup barrier and inline image-cap; performance
  geometry/profile warnings), so "0 failures" does **not** mean "all checks
  passed without warnings."
- **Local pre-release gates** on Ubuntu Linux x64 (Node.js v22.23.4, npm 10.9.9,
  TypeScript 5.9.3, Vitest 5.0.5, `x64sc (VICE 3.9)` and 64tass `V1.60.3243`)
  ran the standalone full gate (`REQUIRE_VICE=1 npm run verify` with JUnit/JSON
  output): **52 test files passed, 1232 tests passed, 0 skipped** at the
  pre-release separation record; the zero-skip checker confirmed **9 required
  real-VICE files / 34 required tests / 0 skipped required / 0 allowed baseline
  skips** (strings/comments ignored in discovery; unique identities normalized
  across JUnit/JSON so reporters are not double-counted); standalone docs links
  checked **39 links / 0 broken**; `npm pack --dry-run --json --ignore-scripts`
  produced `commodore-mcp-4.0.0.tgz` (no required file missing); stdio
  `initialize` reported `serverInfo.version: 4.0.0` and `--full`
  `tools/list` returned exactly 62 tools. Those 52-file/1232-test counts are the
  historical pre-release separation record, not current CI counts. For the
  Orbit Scoop sample and docs update, the local standalone gate
  (`REQUIRE_VICE=1 npm run verify` with JUnit/JSON output) passed **53 test
  files / 1243 tests, 0 failed, 0 skipped**; the zero-skip checker confirmed
  **9 required real-VICE files / 35 required tests / 0 skipped required / 0
  allowed baseline skips**; `npm pack --dry-run --json --ignore-scripts`
  produced `commodore-mcp-4.0.0.tgz` (**332 files**, no required file missing);
  and `node bin/commodore-mcp.cjs --version` printed `4.0.0`. The observed
  standalone-main CI run `52947589528` is recorded above. No future CI run URL
  is invented here.
- **Release-readiness working-tree gate:** the final untagged working tree
  (`ba66809` plus the release/onboarding changes, with 334 packed entries) ran
  `REQUIRE_VICE=1 npm run verify` against the pinned VICE 3.9 and 64tass
  1.60.3243 binaries: **54 test files / 1253 tests passed, 0 failed, 0
  skipped**, including the new `tests/releaseWorkflow.test.ts` contract tests.
  `npm run version:check` passed, `node bin/commodore-mcp.cjs --version`
  printed `4.0.0`, and `npm pack --dry-run --json --ignore-scripts` produced
  `commodore-mcp-4.0.0.tgz` with 334 files. The exact README sample command
  (`node examples/sample-game/scripts/run-sample.mjs --server dist/main.js
  --out /tmp/orbit-scoop-report`) exited 0 with the same 95/95 gameplay, 0
  changed title pixels, 1 replay checkpoint, 0 performance regressions and
  `total 4 / pass 2 / fail 0 / warn 2` report summary. The debug walkthrough in
  [`debug-walkthrough.md`](debug-walkthrough.md) was reproduced on real VICE
  (first failure at step 17), and the independent-project trial is recorded in
  [`independent-project-trial.md`](independent-project-trial.md). These are
  local pre-release results, not a tag or CI run.

## Local pre-release environment

| Component | Value                                                                   |
| --------- | ----------------------------------------------------------------------- |
| OS / host | Ubuntu Linux x64 (Ubuntu 26.04.1 LTS)                                   |
| Node.js   | v22.23.4 (`>=22.22.2`)                                                  |
| npm       | 10.9.9                                                                  |
| VICE      | `x64sc (VICE 3.9)` (3.9.0.0), system `/usr/bin/x64sc` and pinned CI 3.9 |
| 64tass    | Turbo Assembler Macro V1.60.3243                                        |
| Test gate | `REQUIRE_VICE=1 npm run verify` (real VICE required)                    |

## Pinned Linux real-VICE toolchain and checksums

The real-VICE CI/release jobs pin and build the exact source archives verified
in `scripts/vendor/manifest.mjs`:

- VICE 3.9 source:
  `https://sourceforge.net/projects/vice-emu/files/releases/vice-3.9.tar.gz/download`
  — SHA-256 `40202b63455e26b87ecc63eb5a52322c6fa3f57cab12acf0c227cf9f4daec370`
- 64tass 1.60.3243 source:
  `https://sourceforge.net/projects/tass64/files/source/64tass-1.60.3243-src.zip/download`
  — SHA-256 `9d83be3d23a2c55e085b7c7a7856c2f96080447ea120a6a8c21a217ed76427f0`

Both workflows verify the archives with `sha256sum -c -` before building,
record `x64sc --version` and `64tass --version`, copy VICE ROM data for
headless tests, run `REQUIRE_VICE=1 npm run verify` with JUnit XML and JSON
reporter output (`MCP_JUNIT_OUTPUT` / `MCP_JSON_OUTPUT`), and run the zero-skip
checker against both reports. No offline prebuilt Linux binary checksum is
invented; `toolchain install` verifies the published `.sha256` beside its
release asset at download time instead.

## Local gate commands and artefacts

Run in the standalone checkout:

```bash
npm run version:check
npm run typecheck
npm run lint
REQUIRE_VICE=1 npm run verify
```

For zero-skip evidence, set reporter outputs and check them after the suite:

```bash
MCP_JUNIT_OUTPUT=test-results/junit.xml \
MCP_JSON_OUTPUT=test-results/results.json \
REQUIRE_VICE=1 npm run verify
node scripts/check-required-tests.mjs \
  --junit test-results/junit.xml \
  --json test-results/results.json \
  --root .
```

The checker discovers required real-VICE test files, verifies every required
file is represented with executed tests, and fails on any skipped required
test. Baseline skips in non-required files are reported explicitly as allowed,
never hidden. A fixture test proves a deliberately skipped required real-VICE
test fails. The sample workflow proof is reproduced with:

```bash
node examples/sample-game/scripts/run-sample.mjs \
  --server dist/main.js --out /tmp/orbit-scoop-v4-report
```

The built server entry is `dist/main.js`; the sample runner excludes committed
`reports/` and `build/` from its temporary project copy, fixes its internal
report run id to `orbit-scoop-v4-sample`, and atomically replaces `--out` using
a clean sibling staging directory. The committed report bundle is
`examples/sample-game/reports/orbit-scoop-v4-sample/`.

## Measured versus projected performance and timing

All figures below are from the committed v4 phase-0/risk spikes on VICE 3.9;
values labelled **Measured** are direct probe results and values labelled
**Projected** are extrapolations that are never presented as measurements.

| Measurement                                                            | Value / label                                                                                                                      | Denominator / coverage                                                                                                                                                                                                                                          |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Warp speed baseline (direct probe)                                     | **Measured:** 100 normal frames 2.058 s (0.97× real-time); 1,000 `-warp` frames 2.737 s (**7.288×** speed factor)                  | 1,000 frames × 19,656 cycles PAL / wall time                                                                                                                                                                                                                    |
| 8-worker snapshot fork scaling (direct probe)                          | **Measured:** 8 workers × 500 frames = wall **3.276 s** (worker totals 2.202–2.272 s)                                              | 8 concurrent workers, one restored 193,261-byte snapshot each                                                                                                                                                                                                   |
| 500-trial `snapshot_fork` scaling estimate                             | **Projected (not measured):** **206.39 s** (206.388 s = `ceil(500/8) * 3.276 s`), assumes 500 frames/trial                         | 500 trials / 8 workers projection; only the 8-branch probe was measured                                                                                                                                                                                         |
| Task 23 long snapshot scaling smoke (`RUN_LONG_VICE_TESTS=1`, not V4A) | **Measured only when the nightly/manual long test runs:** 8 workers × 500 trials × 5 frames `wallMs 2856`, `hostMs 2901`           | 500 completed trials, 2,500 total frames, 8 reused workers (Task 23 integration test; separate from V4A bounded tests)                                                                                                                                          |
| Snapshot restore latency / jitter range                                | **Measured:** repeated `UNDUMP` 2.375–2.502 ms (12 calls); 8 concurrent restores 2.9–3.7 ms                                        | 12 sequential + 8 concurrent restores; snapshot 193,261 bytes                                                                                                                                                                                                   |
| Headless start timing                                                  | **Measured:** 0.923 s spawn→binary+text monitor; 0.435–0.450 s raw binary ping; 1.42–1.47 s to entry stop                          | 8-worker/headless probe runs; RSS 48.6–50.3 MB (50.25 MB warp run)                                                                                                                                                                                              |
| V4B sprite-mux risk coverage                                           | **Measured:** `GO` case 60/60 line samples, 0 missed; truncated case 40/40; line-only 20/20; policy matrix 40/40 rows              | Every policy row × fixture program; incomplete/truncated/stale/line-only stays `INCONCLUSIVE` where required                                                                                                                                                    |
| V4B SID risk coverage                                                  | **Measured:** 15/15 trace events per model on 3 fresh trace sessions, 6 fresh audio spawns (2 per model), deterministic WAV hashes | 6581/8580/8580-digiboost; WAV 48000 Hz mono 16-bit, 3830 data bytes / 1915 samples, preamble 0                                                                                                                                                                  |
| V4A bounded worker-risk tests                                          | **Measured:** 4/4 tests passed (1 provenance + 3 bounded real-VICE), 0 skipped in 22.66 s                                          | 6 `runRiskTrial` invocations (4/4/4/3/3/3 frames) across 4 workers; cancellation/timeout 16-frame trials aborted after frame 1 + queued skip; worker failure 30/5/2 frames; **no SID trace/sample cases** (V4B owns 15-event trace and 60/40/20 sprite samples) |
| Active-marker overhead probe                                           | **Measured:** 100 host stops at `$0819` = 21.0016 ms (0.210016 ms/stop); dense marked slowdown recorded                            | Dense marker probe documented as `NO-GO` for unbounded default use; sparse markers GO                                                                                                                                                                           |
| Chis/profiling fixture coverage                                        | **Measured:** 8,192-row default reply, 4,096-row/≤1 MiB drain chunks, span cap 7 cycles                                            | Raw rows/events recorded in `tests/fixtures/v4/chis-profile-probe.json`; gaps >7 un-attributed                                                                                                                                                                  |

The roadmap's 500-trial/500-frame 206.39 s figure is explicitly a projection
from the measured 8-worker/500-frame direct probe (3.276 s). The Task 23 long
smoke (8 workers × 500 trials × 5 frames, `wallMs 2856`/`hostMs 2901`) is a
separate `RUN_LONG_VICE_TESTS=1` observation, not a V4A bounded risk result,
and is only measured when that nightly/manual test runs. V4A bounded tests
cover 4 tests (one provenance + three real-VICE: reuse/input/hidden 4/4/4/3/3/3
frames, cancellation/timeout 16-frame trials aborted after frame 1, worker
failure 30/5/2 frames) and have no SID trace/sample cases; V4B owns the
15-event/3-model SID trace, 6 audio spawns and sprite-mux 60/40/20 sample
cases plus 40/40 policy matrix rows. Per-frame profile and frame-budget work
cycles can jitter slightly between fresh boots at instruction-granular VICE
stops, while complete-frame `totalCycles` is deterministic; comparisons use
`maxOverrunFramesDelta`/thresholds or phase-stable markers as documented in the
manual performance regression section.

Sample report identity ruling: the committed bundle fixes the outer run id
(`orbit-scoop-v4-sample`) and build/evidence hashes, while host timestamps,
`hostDurationMs` and temporary host evidence paths (for example `/tmp/...`)
remain volatile per the report visibility policy (roadmap §2.2/§5.4.5) and are
not scrubbed. Tests assert deterministic identity, results and asset hashes
rather than byte-identical JSON across host runs. The current sample fixture
build metadata carries the v4 sample build timestamp
`2026-12-31T11:39:42.132Z` and serverVersion `4.0.1` (build
`967cb5d99da2d1481b43b3eb6244d7131b249470a208c21f0090095147c2ab5c`, PRG SHA-256
`fa5457144b2992dff74e1add1e4446a8fe0555650584fc8d24d218441635f9e4`): replay
top-level `createdAt`/`serverVersion` and nested build metadata, benchmark
build and top-level `createdAt`, and report nested build metadata all carry
that timestamp/version; the visual baseline `approvedAt` is
`2026-12-31T11:39:46.346Z`, and scenario/replay/visual/benchmark/report artifact
hashes are regenerated together for the redesigned 95-step Orbit Scoop sample.
The report summary remains `{ total: 4, pass: 2, fail: 0, warn: 2 }`; gameplay
carries startup-barrier and inline image-cap warnings, and performance carries
geometry/profile warnings.

## Coverage denominators and honest limits

- Real-VICE proofs include every gated bounded integration suite and the V4A
  snapshot-fork risk fixture plus V4B sprite-mux/SID risk fixtures, with the
  50-cold wait/framing stress, 30k/180k-frame runs, 1e6-frame max soak,
  500-trial snapshot scaling and long SID compare gated behind
  `RUN_LONG_VICE_TESTS=1` in the nightly/manual job rather than the regular
  gate.
- Long-VICE workloads are bounded in the regular gate; the 180k/1e6-frame and
  500-trial runs are labelled measured only when the nightly job executes
  them. The 1e6-frame soak and 500-trial scaling are not claimed as measured by
  the regular local gate.
- Spike/fixture denominators are recorded per spike: display geometry 6/6
  machine-standard headers; text monitor 5/5 machine prompts and fragmented
  TCP proxy reproduction; profiling 8,192 default rows and >13,000-row cap
  boundary; V4B 40/40 policy matrix rows, 60/40/20 sprite-mux sample cases and
  15/15 SID trace events per model; V4A 4/4 bounded tests (provenance + 3
  real-VICE) with the actual 4/3, 16-frame-aborted and 30/5/2-frame trial
  bounds; Task 23 500-trial long scaling smoke is separate and nightly-gated.
- Non-goals remain explicit: no keyboard-matrix injection (MCP-014 WONTFIX),
  no raw matrix scan-code injection via `type_text`, no exact inclusive
  call-graph cycles or IRQ entry-exit timing, no raster/cycle active-budget
  markers, no direct `.vsf` parsing in read-only memory tools, no `sid_compare`
  snapshot input, no active metric in `performance_regression`, and no
  automatic npm publish/push/tag.

## Historical 3.0.0 published verification record

The standalone `commodore-mcp` repository is published at
<https://github.com/oj777777/Commodore-MCP>. Version 3.0.0 was published on
`main` at commit `bbf5d7b` (the v3 feature work is `e9ce192..a070063`, the
docs/plan completion commit is `8231f61`, and the Windows-portability/docs
follow-up commit was pushed after them). This historical record is retained for
audit; it is **not** a 4.0.0 CI run.

- The historical standalone push CI run for `bbf5d7b` is
  [GitHub Actions run 49843503736](https://github.com/oj777777/Commodore-MCP/actions/runs/49843503736),
  and both jobs passed for 3.0.0:
  - `verify (ubuntu-latest)` — 38 passed / 4 skipped test files (42 files),
    945 passed / 16 skipped tests (961).
  - `real VICE 3.9 (Linux)` — pinned VICE 3.9 and 64tass 1.60.3243 sources were
    built from the SHA-256-verified archives below; 42/42 test files and 961
    tests passed; the sample scenario/report workflow succeeded; and the
    [`real-vice-results` artifact](https://github.com/oj777777/Commodore-MCP/actions/runs/49843503736/artifacts/17022430322)
    (artifact ID 17022430322, 48,936 bytes) uploaded JUnit XML, sample
    `summary.json`, `report.html`, `report.json` and screenshots. Only a
    non-fatal Node 20 actions deprecation annotation was reported.
- Historical 3.0.0 local sample workflow: `gameplay_test` 12/12 steps (97
  frames), `input_replay verify` 1 checkpoint / 0 mismatches / 92 frames,
  `visual_regression compare` 0/64000 changed pixels,
  `performance_regression compare` 0 regressions, `test_report finish` 4
  results (3 pass, 0 fail, 1 warn from documented performance warnings). The
  4.x sample adds `schemaVersion:2` ready/repeat/memoryHash
  coverage (95/95 leaf steps covering catch, miss, win, loss and restart) and
  records its gameplay warnings (startup barrier and inline image cap) in
  addition to the performance warnings.
- At the time of the historical 3.0.0 record the unscoped npm name was still
  unclaimed (`npm view commodore-mcp version` returned HTTP 404 on
  2026-12-31), so the 3.0.0 docs claimed no `npx` command. That historical
  status was superseded later by the `v4.0.0` tag, GitHub Release and
  `commodore-mcp@4.0.0` npm publication documented above; the 3.0.0
  verification record itself is unchanged.
- The historical 3.0.0 verification doc noted full local 3.0.0 runs at
  `a070063`/`af03853` with 205 files passed / 1 skipped (206), 4025 tests
  passed / 11 skipped (4036), and standalone 42 files / 961 tests; those counts
  belong to the 3.0.0 code base and are not reused as 4.0.0 evidence.

## GitHub Actions CI (`ci.yml`)

The standalone `ci.yml` defines:

- **Fast unit job (`verify`)** — Ubuntu on push; Windows/macOS arms on manual
  dispatch and tag runs. Runs dependency-free unit tests with no
  network-requiring tests; real-VICE tests skip only outside the Linux real-VICE
  job.
- **Pinned real-VICE job (`real-vice`)** — Ubuntu Linux,
  builds VICE 3.9 and 64tass 1.60.3243 from the SHA-256-pinned sources above,
  records `x64sc --version` and `64tass --version`, runs
  `REQUIRE_VICE=1 npm run verify` with `MCP_JUNIT_OUTPUT` and
  `MCP_JSON_OUTPUT`, runs `scripts/check-required-tests.mjs` to assert zero
  skipped required real-VICE tests, runs the sample scenario/report workflow
  (`run-sample.mjs --out test-results/sample`), and uploads
  `test-results/` (JUnit XML, JSON, HTML, sample `summary.json`, report and
  screenshots) with `actions/upload-artifact@v7.0.2` (Node.js 24 runtime).
- **Heavy nightly/manual job (`heavy-vice`)** — scheduled/`workflow_dispatch`
  only with `RUN_LONG_VICE_TESTS=1`, covering 30k/180k-frame runs, the
  1e6-frame max soak, 500-trial `snapshot_fork` scaling with measured versus
  projected labels, long `sid_compare` and 50-cold wait/framing stress.
- The historical green run `49843503736` above was produced by the 3.0.0
  workflow and is not a 4.0.0 run. The earlier standalone-main run
  `52947589528` (2026-12-31, commit `121c2ce`) is recorded above with its
  counts, and `52973453526` (`ba66809`) was a later completed main run. The
  tagged `v4.0.0` release workflow run `53011174215` completed successfully in
  all five jobs, and the tag's push CI run `53011170821` was green. The PR #1
  branch CI runs
  [53039713279](https://github.com/oj777777/Commodore-MCP/actions/runs/53039713279)
  and
  [53039718592](https://github.com/oj777777/Commodore-MCP/actions/runs/53039718592)
  passed the Ubuntu verify and real-VICE jobs (nightly skipped by design).
  After merge, main CI run `53040735421` at `9ba42d0` passed both required
  jobs, and the verification-only release workflow dispatch
  [53041492892](https://github.com/oj777777/Commodore-MCP/actions/runs/53041492892)
  on `9ba42d0` passed verify, real-VICE, and clean-container smoke with
  publish and GitHub release skipped. The tag-push release workflow run
  `53042315227` then passed all five jobs, including provenance publication
  and GitHub Release creation for `v4.0.1`.

## Release workflow (`release.yml`)

- The standalone release workflow (`.github/workflows/release.yml`) triggers on
  `push` of `v*` tags and has a `workflow_dispatch` verification-only path.
  Manual dispatch validates the version without requiring a tag and never
  reaches the publish or GitHub Release jobs; release tag pushes require strict
  agreement between the tag (`v<VERSION>`), root `VERSION` and `package.json`
  version.
- `verify` runs `version:check`, typecheck, build, lint, tests, the
  `npm pack --dry-run --json --ignore-scripts` content check (asserting the
  `commodore-mcp-<version>.tgz` filename/version and required files including
  `docs/migration-v4.md`, `docs/spikes/v4-*.md`, `MANUAL.md`,
  `THIRD_PARTY_NOTICES.md`, sample and new v4 source), checks the clean working
  tree, and packs the tarball once; that `npm-package` artifact is reused by
  `clean-container-smoke` instead of repacking.
- `clean-container-smoke` installs the exact packed tarball in a clean
  `node:22-bookworm` container, asserts no preinstalled toolchain or cache is
  present, verifies the CLI version, uses the normal `init --toolchain
  download` pinned installer, runs `doctor --smoke`, and runs the Orbit Scoop
  sample with the installed CLI, uploading diagnostics and the report.
- `real-vice` builds pinned VICE 3.9 and 64tass 1.60.3243 from the
  SHA-256-verified sources above, records the tool versions, runs the
  `REQUIRE_VICE=1` zero-skip real-VICE gate and the sample workflow, and
  uploads the real-VICE artifacts.
- Publication requires `verify`, `real-vice` and `clean-container-smoke`;
  `publish-npm` is restricted to release tag pushes, requires `NPM_TOKEN` and
  publishes with provenance; `github-release` requires successful publication
  and attaches the same packed tarball.
- The workflow was exercised in GitHub Actions by the 4.0.0 release run
  [`53011174215`](https://github.com/oj777777/Commodore-MCP/actions/runs/53011174215),
  which passed all five jobs (verify, real VICE, clean-container smoke, npm
  publication and GitHub release). Local validation included `PyYAML` parsing
  of all five jobs and `bash -n` on the workflow shell scripts. A local Docker
  reproduction of the `clean-container-smoke` job on a fresh
  `node:22-bookworm` container (no preinstalled `x64sc`/`64tass`, no warm
  cache, no toolchain override variables) installed the packed tarball,
  downloaded and SHA-256-verified `toolchain-v3.9`, passed `doctor --smoke`
  (15 ok / 0 warn / 0 fail), and ran Orbit Scoop with the installed CLI:
  buildId `967cb5…`, PRG SHA-256 `fa5457…`, gameplay 95/95, 0/64000 changed
  title pixels, 1 replay checkpoint, 0 performance regressions, report
  `total 4 / pass 2 / fail 0 / warn 2` (2 warning results remain). The output
  files were readable from the host via the cleanup trap. This local Docker
  run was a reproduction, not the GitHub Actions execution itself. The
  repository contains the `toolchain-v3.9` release, the previous `v4.0.0`
  application release, and the published `v4.0.1` application release created
  by release workflow run `53042315227` with all five jobs successful.

## `toolchain-v3.9` release assets

Checked 2026-12-31 via the GitHub releases API: the `toolchain-v3.9` release
has eight assets: the current
`commodore-mcp-toolchain-3.9-linux-x64.tar.gz` and
`commodore-mcp-toolchain-3.9-darwin-arm64.tar.gz` archives (both the
`commodore-mcp-toolchain-3.9-linux-x64` and
`commodore-mcp-toolchain-3.9-darwin-arm64` names) plus their `.sha256` files,
and matching legacy-named alias archives plus `.sha256` files. The standalone
`toolchain install` implementation requests the `commodore-mcp-*` names and
verifies the adjacent `.sha256`; the Linux x64 and macOS arm64 archives are
both published. Both the previous `v4.0.0` and current tagged `v4.0.1` standalone application
releases exist separately from the toolchain release.

## Windows portability and reliability rulings

- All text files are normalized to LF in Git via `.gitattributes`
  (`* text=auto eol=lf`); binary assets are explicitly marked binary and are
  not rewritten.
- The canonical MCP version file is root `VERSION`; the generated
  `src/mcp/version.ts` lives beside it without a case-only colliding
  `src/mcp/VERSION` path, which avoids collisions on case-insensitive Windows
  filesystems and in Vite/Rolldown module resolution.
- Artifact path assertions accept either `/` or `\` separators, and POSIX
  mode-bit assertions are skipped on Windows without weakening Linux/macOS
  coverage.
- The standalone package's dependency-free lint (`npm run lint` → `scripts/lint-mcp.mjs`)
  checks syntax, SPDX headers, forbidden references and version/tool counts.
- Headless VICE sessions default to `-sounddev dummy` unless an explicit sound
  device is requested (WAV recording still passes `-sounddev wav`), avoiding
  empty WAV data on runners without PulseAudio/ALSA. `ViceSession.setPc` uses
  binary-monitor `REGISTERS_SET` (`0x32`) instead of text-monitor `r pc=` to
  avoid cross-monitor races. Checkpoint waits ignore unattributed monitor-open
  stopped events, and gameplay cleanup freezes an expired cleanup deadline so
  a late profile start after a wall timeout cannot start a new `profileOff`
  call.

## npm name and publication

`commodore-mcp@4.0.2` is published on npm as `latest` from annotated tag
`v4.0.2` at merge commit `5e492604b1833a93102d93f5f126b199477cdedc` by release
workflow run [`53181686433`](https://github.com/oj777777/Commodore-MCP/actions/runs/53181686433)
(GitHub Release [`v4.0.2`](https://github.com/oj777777/Commodore-MCP/releases/tag/v4.0.2)).
The registry reports `version` `4.0.2` and `dist-tags.latest` `4.0.2`, with
published versions `0.0.0-stage`, `4.0.0`, `4.0.1`, and `4.0.2`. A fresh-cache
`npx --yes commodore-mcp@4.0.2 --version` prints `4.0.2`; the downloaded npm
tarball has SHA-256
`dd7d2e701c83bf76f1efc8335059fcd84ee744364538a6b9f10761663699dda3`, matching
the GitHub Release asset. The previous `commodore-mcp@4.0.1` remains published
from annotated tag `v4.0.1` at merge commit
`9ba42d088e2bb44ff48629216354a6b1fb1ee665` by release workflow run
[`53042315227`](https://github.com/oj777777/Commodore-MCP/actions/runs/53042315227)
(GitHub Release [`v4.0.1`](https://github.com/oj777777/Commodore-MCP/releases/tag/v4.0.1)).
The previous `commodore-mcp@4.0.0` remains published from annotated tag
`v4.0.0` at commit `7a8090e` by release workflow run `53011174215` (GitHub
Release `v4.0.0`). Publication remains tag-driven and requires the full
workflow and npm credentials as guarded in `release.yml`. Local and manual
`workflow_dispatch` runs remain verification-only. If a future release needs a
different package name, update the README install command, badge and release
workflow together.

## Input replay strict verification repair (4.0.2 release)

This section documents the input-replay repair included in the 4.0.2 release;
it does not change the published 4.0.1 release record, historical run IDs/links
or checksum evidence above.

- `input_replay verify` is strict by default: meaningful memory/screen/register
  checkpoints are required, zero meaningful checkpoints fail with the
  zero-default warning, and `allowTimelineOnly: true` is the explicit opt-in
  that returns a warning-bearing timeline-only pass (report WARN, never PASS).
  `play` is unchanged and remains the timeline-only playback path; migration
  options are re-recording with `record_checkpoint`, using `play`, or explicit
  `allowTimelineOnly: true`.
- `record_checkpoint` captures selected state at a stopped tracked frame
  boundary using selectors only (memory ranges, screen boolean, registers),
  with strict unknown-field rejection, live 1,024-checkpoint cap, up to 64
  memory ranges (<=65,536 bytes total) and up to 64 register names. Capture is
  read-only chunked memory/register/screenshot access with pre/post
  fingerprints, no partial append, and stop/capture race handling.
- `verify` adds `verificationMode`, `stateVerified`, `checkpointsSkipped` and
  `finalCheckpointChecked` plus merged/deduplicated warnings, and preserves
  legacy replay readability by skipping empty checkpoints with
  `checkpointsSkipped` and original mismatch indices. Exact warning and summary
  literals, the outcome table, selected-assertion semantics, screenshot hash
  validation, `maxFrames` headroom and serialized-MCP limits are documented in
  `MANUAL.md` §9.14. Reports and `run-sample.mjs` carry and require the strict
  fields while the committed sample summary remains
  `{ total: 4, pass: 2, fail: 0, warn: 2 }`.
- The coordinator full verified gate on the 4.0.2 release tree passed (66 test
  files / 1,413 tests; 11 required real-VICE files / 41 tests, 0 skipped), and
  release workflow run `53181686433` completed all five jobs for tag `v4.0.2`.
