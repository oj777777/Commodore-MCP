<!-- SPDX-License-Identifier: GPL-3.0-or-later -->

# Independent project trial: On the Run (original 2K)

This documents an actual end-to-end trial of the Commodore MCP onboarding and
testing workflow on an existing third-party C64 project. The trial ran on
2026-12-31 from a temporary clone under `/tmp/opencode`; the upstream project
was not modified and all trial configuration, artifacts and compatibility
files stayed in the temporary workspace.

## Candidate

| Field | Value |
| --- | --- |
| Project | On the Run (1991 original 2K version) |
| URL | <https://github.com/chrisgleissner/on-the-run> |
| Commit | `577f3610c4a1e11a9e821ad751fe6f1da1fccbee` |
| License | GPL-3.0 (`LICENSE` at the repository root; README states GPL v3) |
| Entry source | `original-2k/ontherun.asm` |
| Published binary | `original-2k/ontherun.prg`, SHA-256 `02f4dbbee365f49863d359cc4bd52aa94e4fd096f28ef538ee1232a0df8409ea` (also in `original-2k/ontherun.sha256`) |
| Project shape | 2,048-byte PRG, joystick-only two-player chase, one 64tass source file; the repository also contains two newer versions that need ZX02 and a JavaScript/VICE test harness |

The original 2K version was chosen because it builds with 64tass alone and has
a clear reproducible upstream checksum. It has joystick input: joystick port 1
is the leader and fires the title prompt in round 1, joystick port 2 is the
follower and its fire button doubles movement.

## Reproducible build

Using the vendor 64tass `V1.60.3243`:

```sh
64tass -q -a -o build/ontherun-original-2k.prg original-2k/ontherun.asm
```

Result: exit 0, 2,048 bytes. The output is byte-identical to the submitted
`original-2k/ontherun.prg` and has the same SHA-256
`02f4dbbee365f49863d359cc4bd52aa94e4fd096f28ef538ee1232a0df8409ea`. The
Commodore MCP `build` tool also produced the same PRG SHA-256 with vendor
64tass and VICE 3.9 on the `COMMODORE_MCP_TOOLCHAIN` environment root.

## Workflow steps attempted and actual results

### 1. `init` and `doctor`

- `init <temp-copy> --yes --entry original-2k/ontherun.asm --smoke --no-install --json`
  returned `ok: true`: config created, entry adopted, vendor toolchain used when
  `COMMODORE_MCP_TOOLCHAIN` pointed at the vendor toolchain root, build ok
  (2,048 bytes, 7 ms), smoke ok (VICE 3.9.0, binary monitor true, warnings []).
- With only `COMMODORE_MCP_VICE_PATH` and `COMMODORE_MCP_64TASS_PATH` set
  (no `COMMODORE_MCP_TOOLCHAIN`), `init` did not select those overrides: it
  resolved the host `/usr/bin/x64sc` and a user-local `64tass` from `PATH`
  (both happened to be 3.9 / 1.60.3243) and reported toolchain source `path`.
- `doctor --project <temp-copy> --entry original-2k/ontherun.asm --smoke --json`
  returned `ok: true`; `vice`, `vice-monitor`, `roms`, `64tass`, `config`,
  `entry`, `smoke-build` all passed with no warnings. Without `--entry` it
  failed `entry`: `No source file found; expected main.asm, main.bas or a
  single .asm/.bas file.`
- The `init` next-steps/config text printed
  `--project <temp-copy> --full` without the discovered
  `--entry original-2k/ontherun.asm`; `commodore-studio.json` itself had no
  entry field, so every later `doctor`/server command had to repeat `--entry`.

### 2. `build`, `run`, screen and state inspection

- `build {}` returned `ok: true`, 2,048 bytes, PRG SHA-256 `02f4db…09ea`.
  The build initially reported `entryAddress: 2496` (`patchCoordinateSources`,
  the first label emitted by 64tass) instead of the program entry (BASIC
  `SYS 2061` / `gameEntry` = 2061). `run {}` therefore typed `SYS 2496`,
  the program returned to `READY.`, and the screen stayed on BASIC.
- The source has no `main` label, and `--entry` selects a source file rather
  than a run address. There was no config or tool option for the entry label.
- Temporary compatibility workaround: added `main = gameEntry` to the
  temporary copy of `original-2k/ontherun.asm` (no bytes emitted). The PRG
  remained byte-identical (`02f4db…09ea`), `entryAddress` became 2061, and
  `buildId` changed from `84393457…2d08` to `e713d8ea…ea008` because the
  labels hash changed.
- After the workaround, `run {}` returned `ok: true`, `state: "running"`.
  `screen_text` showed the title (`ON    THE`, `(C)1991 BY GREEZ`,
  `PRESS FIRE,PL.1!`). `screenshot` export was 320x200, 2,221 bytes,
  SHA-256 `4afbed60a25582536047320e6d84ea87b6477accd448155158c6465574cb7cb9`.
- Joystick port 1 fire (70-frame press) started the round; `screen_text`
  showed `PLAYER1 SCORE:0`, `LEADER:PL.1`, `DISTANCE:60`, and `screen_text`
  warned: `Custom charset at $1800 is not decoded as glyphs; text uses the
  fixed screen-code glyph table.` `textValid` was `false` and the playfield
  rendered as `1111…` while the HUD remained readable.
- `registers`, `cycle_count`, `vic_state`, `memory_read`, and `sprite_viewer`
  worked. After round start `sprite_viewer` reported 8 enabled sprites,
  non-blank output and a 384x672 contact sheet. `project_analyze` also warned
  about missing includes from the untouched newer versions
  (`build/sprites-2k.bin`, `build/sprites-extended.bin`, `build/game.zx02`),
  67 labels outside the PRG range, and duplicate labels.

### 3. Deterministic gameplay scenario (`gameplay_test`)

Created `tests/scenarios/ontherun-original-2k.json` in the temporary project
(`schemaVersion: 2`, 21 compiled steps): title assertions, title capture,
port 1 fire for 70 frames, wait 2 frames, in-round HUD assertions, start
capture, joystick movement assertions against `leaderTrail` ($c800) and
`followerTrail` ($c900) memory coordinates, and a label.

Actual result on isolated VICE:

- `ok: true`, `status: "completed"`, `21/21` steps passed, 0 failed, 0 skipped.
- `framesAdvanced: 105`, 2 screenshots captured (`title`, `game-start`).
- Leader X moved 140 -> 135 (port 1 left, 5 frames), leader Y 92 -> 89
  (port 1 up, 3 frames), follower X 200 -> 205 (port 2 right, 5 frames);
  follower Y stayed 188.
- One warning: `Isolated gameplay startup barrier advanced 1 warmup frame to
  initialize RAM and registers before the scenario timeline; the barrier frame
  is not counted in framesAdvanced or maxFrames.`
- An initial attempt failed because the scenario used decimal `$c000`/`$c100`
  instead of `$c800`/`$c900`; after fixing the test addresses it passed. No
  keyboard steps were used (the project is joystick-driven), so no keyboard
  capability skips occurred.

### 4. Visual regression

- `visual_regression {action:"approve", name:"title", after:{frames:5, align:true}}`
  succeeded and wrote `tests/visual/title.png` (2,221 bytes, SHA-256
  `4afbed60…7cb9`) and `tests/visual/title.json`.
- `visual_regression {name:"title", after:{frames:5, align:true}, requireSameBuild:true}`
  passed with 0 changed pixels / 64,000, max channel delta 0, no warnings.
- Comparing the live in-round screen against the title baseline correctly
  reported `ok: false`, `pass: false`, 18,887 changed pixels (29.5109%),
  max channel delta 255, with no warnings (expected when comparing different
  game states).

### 5. Input replay

- Recorded on the primary session with
  `input_replay {action:"record_start", id:"ontherun-fire"}`, then port 1 fire
  held for 80 frames and `frame_advance {count:10}`. `record_stop` exported
  `tests/replays/ontherun-fire.json` (931 bytes, 90 frames, 2 events:
  press at frame 0, release at frame 80, 0 checkpoints).
- `input_replay {action:"verify", id:"ontherun-fire"}` on isolated VICE
  returned `ok: true`, `passed: true`, `framesRequested: 90`,
  `framesAdvanced: 90`, `eventsApplied: 2`, `checkpointsChecked: 0`,
  `mismatches: []`, no warnings.
- Because the recording had no memory/screen/register checkpoints,
  `passed: true` only proves the timeline was applied without an execution
  error; it did not assert final game state. The MCP request schema exposes
  no way to add a checkpoint while recording.

### 6. Performance measurement

- `frame_budget` on the primary session after starting the round, with project
  config `testing.frameBudget.marker = {kind:"pc", symbol:"upperRasterPass"}`
  (address `$0944`) and `frames: 30`, `warmupFrames: 2`:
  `framesMeasured: 30`, `markersFound: 33`, work cycles avg 19,656 / min
  19,652 / max 19,661, geometry budget 19,656, `overrunFrames: 11`
  (36.666667%), peak overrun 5 cycles. It carried the documented warning that
  the geometry budget does not model VIC-II bad-line/sprite DMA steals;
  default `strict` marker policy resolved the project marker.
- `performance_regression save_baseline` with a fresh-boot workload scenario
  (`ontherun-perf.json`: wait 5 frames, port 1 fire 70 frames, wait 120
  frames) failed before saving any baseline:
  `The strict frame budget run is missing a marker in measured frame 0;
  ensure the marker fires once per frame or use markerPolicy "tolerant".`
  The title has no per-frame marker (no raster IRQ until the round starts),
  and the performance workload has no start-offset/tolerant option.
  The following `compare` failed because the baseline had not been saved.
  `performance_regression list` returned an empty baseline list.

### 7. `test_report` cycle

Started `test_report {action:"start", name:"ontherun-original-2k-trial"}`,
then ran `visual_regression compare` (pass), `input_replay verify` (pass) and
`gameplay_test` (pass with startup-barrier warning) while active, and finished
with `includeImages: true` and a project export under `reports/<runId>/`.

Actual result: `ok: true`, summary `{total: 3, pass: 2, fail: 0, warn: 1}`,
outer warnings `[]`; bundle contains `report.html` (41,592 bytes),
`report.json` (11,611 bytes) and two embedded PNG assets (2,221 and 17,183
bytes). `test_report list` found the integrated report plus the earlier
standalone gameplay runs; nothing was pruned or failed.

## Friction and blockers observed

1. **Run address/entry label resolution blocks projects without `main`.**
   `--entry` picks the source file, but the run address falls back to the
   first emitted 64tass label when there is no `main`. This project's first
   label is `patchCoordinateSources` ($09c0), not the BASIC `SYS`/`gameEntry`
   address ($080d), so unmodified `build` reports a wrong `entryAddress` and
   `run` executes the wrong address. There is no CLI/config field for an entry
   label or run address, and `init` does not persist the adopted `--entry`.
2. **Direct toolchain override variables were ignored by `init` resolution.**
   Setting `COMMODORE_MCP_VICE_PATH` / `COMMODORE_MCP_64TASS_PATH` alone did
   not select the vendor toolchain; it fell back to `PATH`. Setting
   `COMMODORE_MCP_TOOLCHAIN` to a root was what selected the vendor VICE and
   64tass. The precedence/documentation should make this distinction explicit
   or honor the direct overrides consistently.
3. **A label-only compatibility change changed build identity.** Adding
   `main = gameEntry` changed `labelsSha256` and `buildId` while the PRG
   SHA-256 stayed byte-identical. Tools that pin/compare `buildId` (replay
   build matching, `requireSameBuild`, performance baselines) cannot treat
   that as the same build even though the executable is identical.
4. **Replay verification can pass with zero checkpoints.** Recording produced
   no checkpoints and `verify` returned `passed: true` with
   `checkpointsChecked: 0` and no warning. Input timing/application is covered,
   but final state is not. There is no MCP schema affordance to capture
   memory/screen/register checkpoints during recording.
5. **Performance baselines require the marker in measured frame 0.** The
   project only enables its raster-IRQ frame marker after title fire and
   round setup; the title wait loop has no per-frame marker. `frame_budget`
   works on a primary session after the round starts, but
   `performance_regression` uses a strict marker policy from the first
   measured workload frame and offers no workload start offset or tolerant
   mode; the fresh-boot baseline therefore fails. The geometry budget also
   reports overruns from instruction-granular marker jitter (11/30 frames at
   <=5 cycles over budget) under the default full-frame budget.
6. **`screen_text` and `project_analyze` are noisy for this repository.**
   `screen_text` cannot decode the custom charset at `$1800` (warning,
   `textValid: false`, playfield shown as `1111…`) although HUD text and
   `screenText` assertions work. `project_analyze` scans all sibling versions
   and warns about unrelated missing includes/labels; entry scoping is limited
   to compilation.

## Proposed follow-up improvements (not implemented here)

- Persist the adopted entry source in the project config (or clearly include
  the required `--entry` flag in generated next-step/server instructions), and
  allow an explicit entry label/run address override; consider deriving the
  run address from a BASIC `SYS` stub before falling back to the first
  arbitrary label and surface an actionable warning when no `main` label is
  found.
- Make toolchain resolution respect the documented direct path overrides
  during `init`/`serve`, or report clearly when they are superseded by root
  resolution.
- Let `input_replay` recording capture (or auto-append) at least a final
  memory/screen/register checkpoint, and warn when verification has zero
  checkpoints.
- Allow performance workloads to measure only after a supplied workload start
  offset/warmup or make strict marker policy configurable for such
  workloads, with error guidance that explains markers which begin mid-workload
  (such as title screens without raster IRQs).
- Scope `project_analyze` include/label warnings to the selected entry where
  practical, and document build-identity behavior for label-only changes when
  the binary hash is unchanged.

## Follow-up (2027-01-01): input replay checkpoints and strict verification

The original 2026-12-31 trial record above is preserved unchanged. This dated
follow-up records the input-replay repair direction for friction item 4
("Replay verification can pass with zero checkpoints") and its proposed
follow-up: `input_replay` now has an MCP action to capture checkpoints during
recording and strict default verification of them.

- Checkpoint workflow: `record_start` -> inputs/advances -> `frame_advance`
  leaving the emulator stopped at a tracked frame boundary ->
  `record_checkpoint` -> advance before further same-frame input ->
  `record_stop`. Capture requires a live stopped boundary with a usable text
  monitor; leave `maxFrames` headroom above the final checkpoint frame. Same
  frame joystick input after a checkpoint is rejected until the frame advances.
- `record_checkpoint` accepts selectors only (`memory` inclusive ranges up to
  64 ranges / 65,536 bytes total, `screen: true`, `registers` up to 64 names);
  callers cannot supply hashes, frames or paths, unknown fields and
  meaningless selections are rejected, one capture runs at a time, and
  `record_stop` rejects while a capture is in flight. Capture is read-only
  chunked memory/register/screenshot access with pre/post state fingerprints;
  failures append nothing, and auto-stop commits only already-appended
  checkpoints. Live recordings cap at 1,024 checkpoints, and partial joystick
  press failures desynchronize the recording so stale-frame checkpoints cannot
  succeed.
- `verify` is strict by default: a replay with no meaningful memory, screen or
  register checkpoint fails instead of returning `passed: true`. The trial's
  zero-checkpoint `ontherun-fire` recording can be re-recorded with
  `record_checkpoint`, verified with explicit `allowTimelineOnly: true` for a
  warning-bearing timeline-only pass (report WARN, never PASS), or played with
  `play` (unchanged) for timeline-only playback. Verification reports
  `verificationMode`, `stateVerified`, `checkpointsChecked`,
  `checkpointsSkipped`, `finalCheckpointChecked`, `warnings` and `mismatches`;
  missing actual evidence is a mismatch, malformed capture fails closed, and
  `force`/`allowDifferentBuild` never bypass mismatches or strict zero-checkpoint
  failure.
- Legacy v1/v2 replays remain readable: empty checkpoints are skipped with a
  warning, counted in `checkpointsSkipped`, never evaluated, and original
  indices are preserved in mismatch reports; new live captures use
  `cropMode: "standard"` while old v1 files without `cropMode` keep legacy
  effective crop. Verification proves only selected assertions, screen
  checkpoints validate a non-empty valid PNG by exact SHA-256 rather than pixel
  intent, MCP calls are serialized through one emulator queue with pre/post
  fingerprints, and direct non-MCP concurrent mutation remains outside that
  guard.
- Reports carry the new verification fields with defensive WARN synthesis for
  timeline-only/missing-final/skipped-empty cases and keep historical summaries
  readable; `run-sample.mjs` requires the strict live fields and exposes them
  in `checks.input_replay`, while the committed sample report summary remains
  `{ total: 4, pass: 2, fail: 0, warn: 2 }`.
