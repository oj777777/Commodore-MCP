<!-- SPDX-License-Identifier: GPL-3.0-or-later -->

# Orbit Scoop — original sample game

Orbit Scoop is a one-screen C64 star catcher and a working example of automated game testing. Play a round, replay the same inputs, and check what the game stored in memory and drew on screen.

Orbit Scoop is a small, original C64 game written for this repository to
exercise the Commodore MCP 4.0.2 deterministic workflow. It is licensed
under **GPL-3.0-or-later**. All code, design, text and screen art in this
directory are original to this repository; no third-party code or assets are
included. The game is intentionally tiny so every mechanism fits in a single
`main.asm` and stays deterministic in real VICE.

## Gameplay

- Controls: joystick port 2. Move left/right with the stick; fire starts a round
  from the title screen and restarts from the win/loss result screen. A fresh
  fire press (release, then press) is required after a result.
- Title screen text:
  `ORBIT SCOOP`, a blank line, `CATCH 8 STARS`, `3 MISSES END RUN`, a blank
  line, `JOYSTICK PORT 2`, `FIRE TO START`.
- A star falls one row every two frames from row 4 to row 21. The deterministic
  spawn column sequence is 19, 10, 29, 15, 24, 8, 32, 17 and repeats.
- The collector (screen code `^`, cyan on row 22) moves one column per frame
  while the stick is held. If it lines up with the star's column when the star
  reaches row 21, the catch increments `CATCHES`; otherwise the miss increments
  `MISSES`.
- The HUD shows both zero-padded counters on rows 0 and 1 exactly like
  `CATCHES 02/08` and `MISSES 01/03`. Catch 8 stars to win; miss 3 stars and
  the run ends. The result screen clears the playfield, shows `YOU WIN` or
  `YOU LOSE`, repeats both final counters, and displays `FIRE TO PLAY AGAIN`.
- Sparse static `+` starfield markers in grey sit behind the yellow `*` star.
  The title, HUD, playfield and result screen all use the same single C64
  text screen and character-cell graphics only.
- Fixed variable map: `catches=$c000`, `misses=$c001`, `game_state=$c002`
  (`0` title, `1` playing, `2` win, `3` loss), `player_col=$c003`,
  `star_index=$c004`, `star_col=$c005`, `star_row=$c006`, `star_tick=$c007`,
  `star_ptr=$c008` (two bytes, `$c008-$c009`), `fire_prev=$c00a`. The labels are
  exported by 64tass in the build's immutable labels map.
- The program syncs the game loop once per frame at raster line 128 and exposes
  the `frame_tick` label. `commodore-studio.json` configures both
  `testing.gameTick` and `testing.frameBudget.marker` to that symbol.

## Files

| Path                                                        | What it is                                                                                                                                         |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `main.asm`                                                  | 64tass source: BASIC `SYS 2064` stub, game logic, title/HUD/result screen codes.                                                                   |
| `commodore-studio.json`                                     | `schemaVersion: 1` project config (`c64`, `64tass`, `frame_tick` markers).                                                                         |
| `tests/scenarios/gameplay.json`                             | Deterministic `schemaVersion:2` `gameplay_test` scenario (95 leaf steps; covers catch, miss, win, loss, restart, `ready`, `repeat`, `memoryHash`). |
| `tests/replays/orbit-demo.json`                             | Real recorded joystick replay (153 frames, 6 events) with a checkpoint at `$c000-$c00a`.                                                           |
| `tests/visual/title.png` + `title.json`                     | Approved `visual_regression` baseline for the title screen (`cropMode: "standard"`).                                                               |
| `benchmarks/orbit-scoop.json` + `orbit-scoop-<buildId>.prg` | Committed copy of a real `performance_regression save_baseline` baseline and its pinned PRG.                                                       |
| `reports/orbit-scoop-v4-sample/`                            | Real `test_report finish` bundle under the fixed run id (`report.html`, `report.json`, `assets/`).                                                 |
| `scripts/run-sample.mjs`                                    | Runs the whole committed workflow over MCP stdio in a temporary project copy.                                                                      |
| `scripts/capture-showcase.mjs`                              | Regenerates `docs/assets/` demo GIF/gallery stills from real VICE frames.                                                                          |

The committed scenario, replay, visual baseline, benchmark, report and showcase
media were produced by real VICE 3.9 through the MCP tools in this repository;
no hash, screenshot or result is hand-written. Generated artifacts are
committed as examples/baselines and are isolated from tests (tests copy the
project and seed temporary artifact roots). The sample report's outer run id is
deterministic (`orbit-scoop-v4-sample`) and its build/test evidence hashes are
pinned, while volatile host metadata (timestamps, `hostDurationMs`, temporary
`/tmp` evidence paths) remains visible per the report manifest policy and is
intentionally not scrubbed; tests assert the run id, result summary and asset
hashes rather than byte-identical JSON across host runs.

Sample fixture build metadata is normalized to the v4 sample build timestamp
`2026-12-31T11:39:42.132Z` and serverVersion `4.0.2` (including the replay
top-level `createdAt`/`serverVersion`/build metadata, benchmark build and
top-level `createdAt`, and report nested input_replay/baseline/candidate build
metadata); the visual baseline `approvedAt` retains its real approve capture
time `2026-12-31T11:39:46.346Z`, and all pinned PRG/visual/replay/benchmark
content hashes are the real generated values.

## Verification

Build and open the sample server (this checkout, `--full` for the sample
workflow):

```bash
commodore-mcp --project /absolute/path/to/examples/sample-game --full --headless
```

Expected results per MCP tool call:

1. `build {}` — assembles `main.asm` with 64tass. Expected `ok: true` and a
   `build` identity (`buildId`, `prgSha256`); writes the immutable copy under
   `<artifact-dir>/builds/<buildId>/`.
2. `run {}` — starts the title screen in a headless VICE. Expected
   `state: "running"` and the same `build.buildId`.
3. `gameplay_test { "scenario": "tests/scenarios/gameplay.json", "includeImages": "all" }`
   — runs the `schemaVersion:2` scenario in a fresh isolated VICE, default
   target `isolated`. The `ready` barrier advances 5 frames; the scenario
   steers through a full win (8 catches), verifies a fresh-fire restart resets
   both counters, then misses 3 stars to cover the loss boundary and restarts
   cleanly again; a `repeat` count 2 exercises a SHA-256 `memoryHash` assertion
   over `$c000-$c00a` (the same 11-byte state hashed by the replay checkpoint).
   Expected `ok: true`,
   `scenario: { schemaVersion: 2, compiledSteps: 95, stepsTotal: 95, stepsPassed: 95, stepsFailed: 0, stepsSkipped: 0 }` (`95/95` leaf steps),
   `framesAdvanced: 409`, the isolated startup-barrier warning, the inline
   image-cap warning (six captures; the first four are inlined in the tool
   response), six screenshots (`title.png`, `catch_02.png`, `miss_01.png`,
   `result_win.png`, `result_loss.png`, `restart.png`) and a per-run JSON report
   under `reports/gameplay-orbit-scoop-catch-…/report.json`.
4. `visual_regression { "action": "approve", "name": "title", "after": { "frames": 2, "align": true } }`
   — captures the live primary title screen and atomically writes
   `tests/visual/title.png` + `title.json`. Only run this to refresh the
   committed baseline (requires `--project-write`); normal verification uses
   `compare`:
   `visual_regression { "name": "title", "after": { "frames": 2, "align": true }, "requireSameBuild": true }`
   → expected `ok: true`, `pass: true`, `metrics.changedPixels: 0`,
   `totalPixels: 64000`.
5. Input replay: with the primary running after `build`/`run`:
   `input_replay { "action": "record_start", "id": "orbit-demo", "name": "Orbit Scoop demo" }`,
   `joystick_input { "port": 2, "action": "press", "fire": true, "frames": 3 }`,
   `frame_advance { "count": 40, "align": false }`,
   `joystick_input { "port": 2, "action": "press", "left": true, "frames": 5 }`,
   `frame_advance { "count": 97, "align": false }`,
   `joystick_input { "port": 2, "action": "press", "fire": true, "frames": 3 }`,
   `frame_advance { "count": 5, "align": false }`,
   then `input_replay { "action": "record_checkpoint", "id": "orbit-demo", "checkpoint": { "memory": [ { "start": 49152, "end": 49162 } ] } }`,
   and `input_replay { "action": "record_stop", "exportPath": "tests/replays/orbit-demo.json" }`.
   Expected `frames: 153`, `eventCount: 6`. The sequence catches the first star,
   moves left to miss the next three stars and reach the `YOU LOSE` result
   screen, then restarts with a fresh fire press; the committed replay has a
   SHA-256 checkpoint over `$c000-$c00a` at frame 153. The checkpoint workflow
   is `record_start` -> inputs/advances -> `frame_advance` leaving the emulator
   stopped at a tracked frame boundary -> `record_checkpoint` -> advance before
   further same-frame input -> `record_stop`; `record_checkpoint` accepts only
   selectors (`memory`, `screen`, `registers`) and never caller hashes or
   frames. Leave `maxFrames` headroom above the final checkpoint frame. Strict
   `verify` by default requires meaningful checkpoints; zero-checkpoint replays
   fail unless you pass `allowTimelineOnly: true` for an explicit warning/`WARN`
   timeline-only pass, while `play` is unchanged for timeline-only playback.
   Legacy replays with empty checkpoints still load, are skipped
   (`checkpointsSkipped`) and warn.
   Verify it in an isolated VICE with
   `input_replay { "action": "verify", "id": "orbit-demo" }` (seed a temporary
   artifact root's `replays/` with the committed file) → expected
   `ok: true`, `passed: true`, `verificationMode: "state"`,
   `stateVerified: true`, `framesAdvanced: 153`, `eventsApplied: 6`,
   `checkpointsChecked: 1`, `checkpointsSkipped: 0`,
   `finalCheckpointChecked: true`, `mismatches: []`, `warnings: []`.
   `run-sample.mjs` requires these live strict-verification fields and exposes
   them in `checks.input_replay`; the committed historical summary remains
   `{ total: 4, pass: 2, fail: 0, warn: 2 }`.
6. Performance baseline: `performance_regression { "action": "save_baseline", "name": "orbit-scoop", "frames": 120, "warmupFrames": 2, "metrics": ["frameBudget", "profile"] }`
   runs fresh isolated VICE sessions and writes `benchmarks/orbit-scoop.json`
   plus the pinned PRG under the artifact root. Compare with
   `performance_regression { "action": "compare", "baseline": "orbit-scoop", "candidate": "last_build", "frames": 120, "warmupFrames": 2, "metrics": ["frameBudget", "profile"] }`
   → expected `ok: true`, `regressions: []`, `totalCycles: 2358720`, with the
   documented warnings (geometry budget does not model VIC-II DMA; per-frame
   profile rows are capped at 32; profile attribution is function-context;
   out-of-range contexts may be unmapped). The committed copies in
   `benchmarks/` are the exact store artifacts; to use them in a fresh session,
   copy both files into `<artifact-dir>/benchmarks/` (the sample test and
   `run-sample.mjs` do this).
7. Test report:
   `test_report { "action": "start", "name": "orbit-scoop-v4-sample", "title": "Orbit Scoop sample workflow" }`,
   then run `gameplay_test`, `visual_regression compare`, `input_replay verify`
   and `performance_regression compare` while the run is active, then
   `test_report { "action": "finish", "includeImages": true, "exportPath": "reports/<runId>" }`.
   `run-sample.mjs` sets the internal child-server env
   `COMMODORE_MCP_SAMPLE_REPORT_RUN_ID=orbit-scoop-v4-sample` so the run id
   is deterministic (`test_report`'s public request schema is unchanged and
   still has no user-supplied runId). Expected
   `summary: { total: 4, pass: 2, fail: 0, warn: 2 }`: the gameplay result
   carries the isolated startup-barrier and inline image-cap warnings and the
   performance result carries its documented warnings. The committed bundle at
   `reports/orbit-scoop-v4-sample/` contains `report.html` (self-contained,
   JavaScript-free, strict CSP), `report.json` and `assets/` with the six
   captured gameplay screenshots plus the visual diff PNG.

One command runs this verification in a temporary copy without changing the
sample directory (committed `reports/` and `build/` are excluded from the
temporary project copy, and `--out` is replaced atomically from a clean
staging directory):

```bash
node examples/sample-game/scripts/run-sample.mjs \
  --server dist/main.js \
  --toolchain /path/to/toolchain \
  --out /tmp/orbit-scoop-report
```

(`--server` accepts the built standalone `dist/main.js` or an installed
`commodore-mcp` executable. Pass `--toolchain /path/to/toolchain` for a local
VICE/64tass tree.)

Regenerate the README demo media and manifest from real VICE frames with:

```bash
node examples/sample-game/scripts/capture-showcase.mjs \
  --server dist/main.js --toolchain /path/to/toolchain
```

The script drives a temporary copy through `build`, `run`, `joystick_input`,
`screenshot_sequence` and `capture_region`, then writes
`docs/assets/hero/orbit-scoop-demo.gif`, `docs/assets/gallery/title-2x.png`,
`docs/assets/gallery/gameplay-2x.png` and `docs/assets/MANIFEST.json`. The
demo GIF shows the title screen, fire starting a round, steering, the first
star being caught, three misses ending the run, and the `YOU LOSE` result
screen (caption and hashes are recorded in `docs/assets/MANIFEST.json`).

## Unconfigured or skipped checks (honest notes)

- `keyboard_matrix` is unavailable on VICE 3.9 (documented in
  [`docs/spikes/keyboard-matrix-vice39.md`](../../docs/spikes/keyboard-matrix-vice39.md)), so the sample scenario uses only
  joystick port 2 input; keyboard scenario steps would be reported skipped and
  are deliberately not part of the passing scenario.
- The sample has no SID music or audio, so `sid_analyzer` / `sid_audio_record`
  are not configured for it.
- `sprite_conflicts` and `raster_heatmap` are not exercised by the committed
  sample; the game uses character-cell graphics only.
- `pal_ntsc_test` equal-time/equal-ticks comparisons are not part of the
  committed baseline; the `frame_tick` game-tick marker is configured and can
  be used for manual `pal_ntsc_test` recipes.
- `performance_regression` reports its documented warnings (total VIC-II
  bus-cycle geometry model, 32-row per-frame profile cap, function-context
  profile attribution and unmapped out-of-range contexts); the gameplay result
  carries the isolated startup-barrier warning plus an inline image-cap warning
  because it captures six screenshots, so the report summary shows 2 `warn`
  alongside 2 passes and 0 failures.
- The committed replay is v1 with `cropMode: "standard"`, and the visual
  baseline also records `cropMode: "standard"`; the pinned PRG, visual, replay
  and benchmark identities were regenerated together for the redesigned game.
