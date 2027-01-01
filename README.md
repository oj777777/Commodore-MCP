# Commodore MCP

**Build a C64 program. Replay the bug. Check the fix on the same frame.**

Commodore MCP connects an MCP client to 64tass and the VICE emulator. Assemble a program, stop at a label, inspect memory, or replay joystick input frame by frame. Save a screenshot baseline or turn the session into a regression test you can run again after the next change.

![Orbit Scoop gameplay captured from real VICE](docs/assets/hero/orbit-scoop-demo.gif)

Real VICE frames of the original [Orbit Scoop sample](examples/sample-game/README.md): title screen, fire to start, left/right to catch, and the HUD updating. Generated from live emulator frames with `screenshot_sequence`/`capture_region`; hashes and exact tool calls are in [`docs/assets/MANIFEST.json`](docs/assets/MANIFEST.json).

Try the same workflow on a deliberate bug: [debug walkthrough](docs/debug-walkthrough.md).

[![CI](https://github.com/oj777777/Commodore-MCP/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/oj777777/Commodore-MCP/actions/workflows/ci.yml)
[![real-VICE CI](https://img.shields.io/badge/real--VICE%20CI-VICE%203.9%20%2B%2064tass-blue)](https://github.com/oj777777/Commodore-MCP/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/badge/npm%20version-4.0.2-blue)](https://www.npmjs.com/package/commodore-mcp)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.22.2-blue)](https://nodejs.org)
[![License](https://img.shields.io/badge/license-GPL--3.0--or-later-blue)](LICENSE)

## Try it

`commodore-mcp@4.0.2` is the current release candidate; the latest release
published on npm is `commodore-mcp@4.0.1`. After 4.0.2 publication, run it
directly with `npx`
(Node.js 22.22.2 or newer; `init` can download the pinned Linux x64 / macOS
arm64 toolchain, or use VICE 3.6+ and 64tass on `PATH`):

```bash
npx -y commodore-mcp@4.0.2 init ~/projects/hello-c64 --yes --smoke
npx -y commodore-mcp@4.0.2 doctor --project ~/projects/hello-c64 --smoke
npx -y commodore-mcp@4.0.2 --project ~/projects/hello-c64 --full
```

Or install globally (`npm install -g commodore-mcp@4.0.2`) and use
`commodore-mcp` directly. To build from a source checkout instead:

```bash
git clone https://github.com/oj777777/Commodore-MCP.git
cd Commodore-MCP
npm ci
npm run build
npm link
commodore-mcp init ~/projects/hello-c64 --yes --smoke
commodore-mcp doctor --project ~/projects/hello-c64 --smoke
commodore-mcp --project ~/projects/hello-c64 --full
```

Or build and install a local tarball instead of linking: `npm pack` writes
`commodore-mcp-4.0.2.tgz` and `npm install -g ./commodore-mcp-4.0.2.tgz`
installs it globally.

To run the full Orbit Scoop sample workflow with one command, without configuring
an MCP client, first make sure a VICE 3.9 + 64tass toolchain is available:
install the pinned build once into the per-user cache
(`~/.cache/commodore-mcp/toolchain/3.9`) with `commodore-mcp toolchain install`,
pass `--toolchain <dir>`, or put VICE 3.9 and 64tass on `PATH`. From the
repository root after `npm run build`:

```bash
node examples/sample-game/scripts/run-sample.mjs --server dist/main.js --out /tmp/orbit-scoop-report
```

The run writes `/tmp/orbit-scoop-report/report.html` (with `report.json`,
`summary.json` and `assets/`). Success looks like gameplay 95/95 steps, visual
0/64000 changed pixels, replay 1 checkpoint / 0 mismatches, performance 0
regressions, and a report summary of total 4, pass 2, fail 0, warn 2. A summary
with 0 failures is **not** warning-free: the two warnings come from the
gameplay startup barrier and inline image cap, and from performance geometry
and profile attribution.

`init` scaffolds `commodore-studio.json` and a minimal `main.asm` (or adopts
existing files without overwriting them), checks the toolchain, and prints the
client configuration without writing client files unless `--write-client-config`
is passed. Point your client at the absolute project path:

```json
{
  "mcpServers": {
    "commodore-mcp": {
      "command": "commodore-mcp",
      "args": ["--project", "/home/you/projects/hello-c64", "--full"]
    }
  }
}
```

opencode uses the same server under its "mcp" key. The server is read-only by
default; use `--project-write`, `--emulator-control` or `--agent` instead of
`--full` when you want a narrower permission set. The full flag table,
client configuration and first-session walkthrough are in
[`MANUAL.md`](MANUAL.md).

## Entry points and build metadata

`init`, `doctor`, the server and every build/run/debug/analysis path share one
entry resolution order: explicit `runEntry` in `commodore-studio.json`
(`{"kind":"label","label":"gameEntry"}` or
`{"kind":"address","address":2061}`), then `main`, then a detected C64 BASIC
`SYS` startup stub in the compiled PRG, then the first emitted label (with an
actionable warning), then BASIC autostart. Source selection uses `--entry`
(project-relative or an inside-project absolute path), then persisted
`entryFile`, then deterministic auto-discovery of `main.asm`/`main.bas` or the
sole nested source. The resolved address is computed once per build, exposed as
additive non-hashed `resolvedEntry` metadata, and recorded as
`BuildIdentity.entryAddress` without changing existing hashes or manifest
schema. Explicit entry mistakes are build errors; malformed or out-of-payload
BASIC stubs are warnings that fall through. Legacy manifests without
`entryAddress` remain readable and warn when the old `main`/first-label fallback
is used. See [`docs/entry-point-resolution.md`](docs/entry-point-resolution.md)
for the schema, path contract, BASIC parser limits and rebuild notes.

## Debug a program

Assemble with `build`, start a session with `run` or `start`, stop at a label
with `breakpoint` or `run_until`, step with `step`, and read registers, memory
and disassembly (`registers`, `memory_read`, `disassemble`). Inspect live VIC-II
and SID state (`vic_state`, `sid_state`, `memory_map`), look up symbols
(`symbol_lookup`), capture the screen (`screen_text`, `screenshot`,
`sprite_viewer`, `charset_viewer`) and see where time went with `cpu_profile`
or `execution_trace`.

## Replay a bug

Drive joystick port 1 or 2 with `joystick_input` and advance exact frames with
`frame_advance` or `run_frames`. Record the inputs with `input_replay`:
`record_start` -> inputs/advances -> `frame_advance` leaving the emulator
stopped at a tracked frame boundary -> `record_checkpoint` -> advance before
further same-frame input -> `record_stop`. `record_checkpoint` accepts only
selectors (`memory` inclusive ranges, `screen: true`, `registers`) and captures
hashes from the stopped emulator; callers never supply hashes, frames or paths.
Leave `maxFrames` headroom for the final checkpoint, and capture the final
checkpoint before stopping. Add state assertions with `record_checkpoint`, then
play or verify the same frame timeline on the next build.

`verify` is strict by default: at least one meaningful memory, screen or
register checkpoint is required. Empty legacy checkpoints are skipped and
reported (`checkpointsSkipped`), a final-frame checkpoint is expected for full
coverage (`finalCheckpointChecked`), and a replay with zero meaningful
checkpoints fails verification. Use `play` for timeline-only regression
playback, or pass `allowTimelineOnly: true` to `verify` for an explicit
warning-bearing timeline-only pass (reported as `WARN`, never `PASS`).
Verification reports `verificationMode`, `stateVerified`,
`checkpointsChecked`, `checkpointsSkipped`, `finalCheckpointChecked`,
`warnings` and `mismatches`; selected assertions prove only the selected state,
not full emulator equivalence, and screen checkpoints validate a non-empty PNG
by exact SHA-256 rather than pixel intent. MCP calls are serialized through one
emulator queue, and checkpoint capture rechecks timing/state fingerprints before
appending; direct non-MCP concurrent mutations are outside that guard. Save and
restore machine snapshots (`snapshot_save` / `snapshot_load`) or branch one
snapshot across trials with `snapshot_fork`.

## Catch a regression

Approve a screenshot baseline with `visual_regression`, then compare later
builds and see changed pixels; run a deterministic `gameplay_test` scenario;
compare `performance_regression` baselines; or assert ranges with
`memory_checksum` and `memory_compare`. `run_frames` checks memory and registers
over long runs, `sprite_mux_check` and `sid_compare` cover sprite and audio
behavior, and `test_report` collects results into a self-contained HTML/JSON
report. Evidence carries a build identity (`BuildIdentity`), so results belong
to the exact verified PRG rather than an ambiguous rebuild.

Version 4.0.2 exposes 62 tools across these workflows. The complete tool
inventory, permission details, supported machines and limitations are in
[`MANUAL.md`](MANUAL.md).

## Orbit Scoop sample

[`examples/sample-game/`](examples/sample-game/README.md) is Orbit Scoop, a
one-screen C64 star catcher and a working example of automated game testing
(original 64tass game, GPL-3.0-or-later, no third-party assets). Joystick
port 2 controls it: fire starts a round, left/right move the collector, 8
catches win and 3 misses lose; the HUD shows `CATCHES 02/08` and
`MISSES 01/03`, and fire restarts from the result screen.

- [`tests/scenarios/gameplay.json`](examples/sample-game/tests/scenarios/gameplay.json)
  — `schemaVersion:2` `gameplay_test` scenario with a `ready` barrier, `repeat`
  loop and `memoryHash` assertion.
- [`tests/replays/orbit-demo.json`](examples/sample-game/tests/replays/orbit-demo.json)
  — real recorded joystick replay with a memory checkpoint; verify reports 0
  mismatches.
- [`tests/visual/title.png`](examples/sample-game/tests/visual/title.png) plus
  `title.json` — approved `visual_regression` baseline; compare reports 0
  changed pixels.
- [`benchmarks/orbit-scoop.json`](examples/sample-game/benchmarks/orbit-scoop.json)
  plus its pinned PRG — `performance_regression` baseline.
- [`examples/sample-game/reports/orbit-scoop-v4-sample/report.html`](examples/sample-game/reports/orbit-scoop-v4-sample/report.html)
  — committed `test_report` bundle under run id `orbit-scoop-v4-sample`:
  4 results, 2 pass, 0 fail, 2 warn.

A zero-failure summary does **not** mean every check passed without warnings.
The `warn` count is the number of results carrying at least one warning: here
the gameplay result carries the isolated startup-barrier and inline image-cap
warnings, and the performance result carries geometry-budget, profile row-cap,
function-context attribution and unmapped-context warnings. Run the committed
workflow in a temporary copy:

```bash
node examples/sample-game/scripts/run-sample.mjs --server dist/main.js --out /tmp/orbit-scoop-report
```

The sample README has controls, every MCP request and expected result, plus
honest notes about unconfigured checks (for example VICE 3.9 has no keyboard
matrix injection, so keyboard scenario steps are skipped, never counted as
passed).

## Gallery and architecture

| Title screen | Gameplay |
| --- | --- |
| ![Title screen](docs/assets/gallery/title-2x.png) | ![Orbit Scoop gameplay](docs/assets/gallery/gameplay-2x.png) |

Every gallery image is an original 320×200 VICE capture scaled 2× with
nearest-neighbour sampling; none is hand-drawn. See
[`docs/assets/MANIFEST.json`](docs/assets/MANIFEST.json).

![Architecture diagram](docs/assets/architecture.svg)

The checked-in [Mermaid source](docs/assets/architecture.mmd) and
[SVG fallback](docs/assets/architecture.svg) show the path from an MCP client
over stdio JSON-RPC 2.0 to the registry/session, control/artifacts and VICE
3.9/64tass/core. One server process serves one project and one serialized
emulator queue.

## Verification and current status

Version `4.0.2` is the current input-replay verification repair candidate on
the `fix/input-replay-state-verification` branch; it has passed local mandatory
verification with **66 test files / 1,413 tests** and **11 required real-VICE
files / 41 tests** (0 failed, 0 skipped), plus independent QA and the On the
Run positive/negative checkpoint acceptance. Tagging, GitHub Release creation,
and npm publication remain separate approvals.

Version `4.0.1` remains the latest tagged and published release:
[`v4.0.1`](https://github.com/oj777777/Commodore-MCP/releases/tag/v4.0.1) is
published on npm as
[`commodore-mcp@4.0.1`](https://www.npmjs.com/package/commodore-mcp). Release
workflow run
[`53042315227`](https://github.com/oj777777/Commodore-MCP/actions/runs/53042315227)
passed all five jobs on the tagged commit: package verification, pinned
real-VICE proof, clean-container smoke, npm publication with provenance, and
GitHub Release creation. This entry-point resolution patch passed local
mandatory verification with **63 test files / 1,353 tests** and **10 required
real-VICE files / 36 tests** (0 failed, 0 skipped), plus independent QA and
the On the Run trial (resolved entry `2061`, PRG unchanged, 21/21 gameplay
steps). The preceding 4.0.0 release workflow run
[`53011174215`](https://github.com/oj777777/Commodore-MCP/actions/runs/53011174215)
passed package verification, pinned real-VICE proof, clean-container smoke,
npm publication and GitHub release creation on the tagged 4.0.0 commit. The
separate `toolchain-v3.9` release carries VICE 3.9 and 64tass 1.60.3243
archives for Linux x64 and macOS arm64 (plus matching `.sha256` files).

[`docs/verification.md`](docs/verification.md) keeps the evidence separated:
local pre-release gate results, the release proof and CI runs, current
tags/releases and npm availability (observed 2026-12-31), and the historical
3.0.0 verification record. A green run or a report with
0 failures is reported alongside its warnings; it is never described as
warning-free. The generated CI workflow builds pinned VICE 3.9 and 64tass
1.60.3243 from SHA-256-verified source archives and runs
`REQUIRE_VICE=1 npm run verify` with JUnit/JSON reporters and the zero-skip
required real-VICE checker; see
[`docs/development-workflow.md`](docs/development-workflow.md) for the
verification and review workflow.

## Toolchain

The server resolves VICE and 64tass in this order: `--toolchain <dir>`, the
`COMMODORE_MCP_TOOLCHAIN` environment variable, the per-user cache
`~/.cache/commodore-mcp/toolchain/3.9`, a checkout's `vendor/tools` directory,
then `PATH`; explicit `COMMODORE_MCP_VICE_PATH`, `COMMODORE_MCP_64TASS_PATH`
and `COMMODORE_MCP_PETCAT_PATH` overrides take precedence for lookups. VICE ROM
data is read from the standard VICE data directory.

```bash
commodore-mcp toolchain status
commodore-mcp toolchain install
```

`toolchain install` downloads the pinned VICE 3.9 and 64tass builds from the
`toolchain-v3.9` release after verifying the published SHA-256 checksum,
rejects unsafe archive paths, and extracts them into the cache. The release
publishes Linux x64 and macOS arm64 archives today; Windows is not supported
by the installer (pass `--toolchain` or use `PATH`).

## Documentation

- [`MANUAL.md`](MANUAL.md) — full walkthrough, all 62 tools (§9), permissions,
  artifact layout, limits, security model and troubleshooting.
- [`examples/sample-game/README.md`](examples/sample-game/README.md) — Orbit
  Scoop controls, commands and artifact notes.
- [`docs/assets/MANIFEST.json`](docs/assets/MANIFEST.json) — demo media hashes,
  build identity, source project and generating tool calls.
- [`docs/entry-point-resolution.md`](docs/entry-point-resolution.md) — entry precedence, config schema, BASIC `SYS` limits, warnings versus failures and legacy rebuild notes.
- [`docs/verification.md`](docs/verification.md) — local results, current
  comparisons, pinned toolchain checksums, measured/projected figures and CI
  notes.
- [`docs/debug-walkthrough.md`](docs/debug-walkthrough.md) — break Orbit Scoop
  in a temporary copy, reproduce the first failing assertion, restore and
  verify the fix.
- [`docs/independent-project-trial.md`](docs/independent-project-trial.md) —
  onboarding trial on an existing GPL-3.0 64tass project, with observed
  friction and follow-up ideas.
- [`docs/migration-v4.md`](docs/migration-v4.md) — practical 3.0.0 → 4.0.0
  upgrade actions and compatibility matrix.
- [`docs/development-workflow.md`](docs/development-workflow.md) — verification,
  review and standalone workflow.
- [`docs/spikes/keyboard-matrix-vice39.md`](docs/spikes/keyboard-matrix-vice39.md)
  — VICE 3.9 keyboard-matrix feasibility spike.
- [`LICENSE`](LICENSE) and [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).

## Development

```bash
npm run version:check
npm run typecheck
npm run lint
npm run build
npm test
npm run verify
```

This standalone repository is the canonical source of truth for Commodore MCP;
edit source, tests, scripts, workflows and documentation directly here. Run
`REQUIRE_VICE=1 npm run verify` for the full real-VICE gate (the unit suite
requires no network). The standalone package intentionally keeps only
TypeScript/Vitest dev dependencies: `npm run lint` runs `scripts/lint-mcp.mjs`,
a dependency-free static checker for JavaScript syntax, SPDX headers, forbidden
desktop/host references and package/VERSION/tool-count consistency. `prepack`
runs build and version checks; nothing is published to npm until credentials and
the release workflow are explicitly used.
