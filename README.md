<!-- SPDX-License-Identifier: GPL-3.0-or-later -->

# commodore-mcp

A headless [Model Context Protocol](https://modelcontextprotocol.io) server for Commodore. Version 3.0.0 exposes 55 tools that let an MCP client write 6502
or BASIC, build a project, run it in VICE, and debug or test it deterministically
— without opening the desktop application. It speaks newline-delimited JSON-RPC
over stdio and is generated from the Commodore Studio repository; do not edit
this package by hand.

[![CI](https://github.com/oj777777/Commodore-MCP/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/oj777777/Commodore-MCP/actions/workflows/ci.yml)
[![real-VICE CI](https://img.shields.io/badge/real--VICE%20CI-VICE%203.9%20%2B%2064tass-blue)](https://github.com/oj777777/Commodore-MCP/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/badge/npm%20version-3.0.0%20%28unpublished%29-blue)](#install-and-run)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.22.2-blue)](https://nodejs.org)
[![License](https://img.shields.io/badge/license-GPL--3.0--or-later-blue)](LICENSE)

> **Status:** version 3.0.0 passed local real-VICE verification and the
> standalone push CI
> ([run 49843503736](https://github.com/oj777777/Commodore-MCP/actions/runs/49843503736))
> (see [`docs/verification.md`](docs/verification.md)). The package is **not yet
> published to npm**, so this repository does not promise `npx` installation.
> Build a checkout or a local tarball as shown below.

Capabilities include deterministic frame stepping and raster/cycle reporting,
snapshots with checkpoint re-arming, grouped watchpoints, wait and assert
helpers, execution tracing, CPU profiling, VIC/SID/memory-map inspection,
symbol lookup, sprite and charset viewers, screenshot sequences, region capture,
screen diff, joystick input, SID audio recording, batch execution, project
analysis, the experimental `hot_reload` and `pal_ntsc_test` tools, and ten
version 3 testing/analysis tools: `gameplay_test`, `frame_budget`,
`input_replay`, `raster_heatmap`, `sprite_conflicts`, `sid_analyzer`,
`visual_regression`, `performance_regression`, `keyboard_matrix` and
`test_report`.

Requires Node.js 22.22.2 or newer. The package is not published to npm; install
it from a checkout or a local `npm pack` tarball.

## Demo

![Orbit Scoop gameplay captured from real VICE](docs/assets/hero/orbit-scoop-demo.gif)

Real VICE frames of the original [Orbit Scoop sample](examples/sample-game/README.md):
the title screen, fire to start, the star falling, the collector moving left and
the score updating on catches. The animation is generated from live emulator
frames by `screenshot_sequence`/`capture_region`, not hand-edited; its manifest,
build identity and exact tool calls live in
[`docs/assets/MANIFEST.json`](docs/assets/MANIFEST.json).

## What it does

Version 3.0.0 preserves the 19 v1 tools, adds 26 v2 timing, state,
capture and analysis tools and ten v3 testing/analysis tools:
`gameplay_test`, `frame_budget`, `input_replay`, `raster_heatmap`,
`sprite_conflicts`, `sid_analyzer`, `visual_regression`,
`performance_regression`, `keyboard_matrix` and `test_report`.

- **Deterministic timing.** Frame boundaries, raster positions, cycles and
  input events are the reference clock; host wall time is informational.
- **Build-identified evidence.** Every build gets an immutable
  `BuildIdentity` and `builds/<buildId>/` artifact; tests, replays, baselines
  and reports carry the verified build hash.
- **Confined artifacts and permissions.** Read-only by default; writes,
  emulator control and emulator writes are separate flags; artifacts stay under
  the configured artifact root or explicit project exports.
- **Honest limits.** C64 is first-class. C128 supports the shared VIC-II/SID
  model with raw VIC-IIe extras and an unmodelled MMU; VIC-20, PET and Plus4
  return explicit unsupported responses for VIC-II/SID tools. `keyboard_matrix`
  is capability-honest on VICE 3.9 and returns `{supported:false,machine,reason}`.

## Quick start

Requires Node.js 22.22.2 or newer. The package is not published to npm; use a
checkout, a local `npm pack` tarball or `npm link`.

### Install and run

```bash
npm ci
npm run build
npm link            # puts commodore-studio-mcp on PATH
# or build and install a local tarball:
npm pack
npm install -g ./commodore-studio-mcp-3.0.0.tgz
```

Run `init` and `doctor` before connecting a client. `init` checks the host,
scaffolds or adopts a project, verifies the toolchain, optionally smoke-tests
VICE, and prints the client configuration without writing client files unless
`--write-client-config` is passed:

```bash
commodore-studio-mcp init ~/projects/hello-c64 --yes --smoke
commodore-studio-mcp doctor --project ~/projects/hello-c64 --smoke
commodore-studio-mcp --project ~/projects/hello-c64 --full
```

`init --yes` scaffolds `commodore-studio.json` and a minimal `main.asm` (or
adopts existing files without overwriting them), so the first program is ready
to build. Point the client at the absolute project path:

```json
{
  "mcpServers": {
    "commodore-studio": {
      "command": "commodore-studio-mcp",
      "args": ["--project", "/home/you/projects/hello-c64", "--full"]
    }
  }
}
```

opencode uses the same server under its `mcp` key:

```json
{
  "mcp": {
    "commodore-studio": {
      "type": "local",
      "command": [
        "commodore-studio-mcp",
        "--project",
        "/home/you/projects/hello-c64",
        "--project-write",
        "--emulator-control"
      ]
    }
  }
}
```

Use scoped flags instead of `--full` when you want to limit writes; see
[Permissions](#permissions). A first session is usually `project_analyze`,
`build`, `run`, `screen_text`, `screenshot`, then `stop`. The full walkthrough —
installation, toolchain setup, client configuration, every tool, worked recipes
and troubleshooting — is in [`MANUAL.md`](MANUAL.md).

## Permissions

The server is read-only by default. Permissions apply to the advertised tool
list and every call:

| Flag | Grants |
| --- | --- |
| `--read-only` | Reset permissions to read only (the default); a later flag can add permissions again. |
| `--project-write` | `file_write` and project exports of snapshots, audio, replays, visual baselines, performance reports and test reports. |
| `--emulator-control` | Run/stop/step/breakpoint, input, CPU profiling, deterministic timing control and emulator-control v3 testing/analysis tools. |
| `--full` | Read, project write, emulator control and emulator memory/state writes. |
| `--agent` | Emulator control and emulator writes, never project write; combine with `--project-write` for source edits. |

Flags are additive: `--read-only` resets to read only when it appears last, and a
later `--agent` re-adds `emulator-control` and `emulator-write`. Permission
errors name the enabling flag (`--emulator-control` or `--agent`, `--full` or
`--agent`, and `--project-write`).

Other useful flags: `--artifact-dir <dir>` replaces the default artifact root
`~/.cache/commodore-studio-mcp/<project-hash>/`; `--entry <file>` picks the
source to build; `--machine` overrides the project machine (`c64`, `c128`,
`vic20`, `pet`, `plus4`); `--headless` hides the emulator window on Linux and
macOS; `--verbose` writes diagnostics to stderr. Artifacts stay under
`snapshots/`, `audio/`, `frames/`, `diffs/`, `builds/`, `replays/`, `reports/`
and `benchmarks/`, confined to the artifact root or project root (symlinks and
traversal are rejected).

## Gallery

| Title screen | Gameplay |
| --- | --- |
| ![Title screen](docs/assets/gallery/title-2x.png) | ![Orbit Scoop gameplay](docs/assets/gallery/gameplay-2x.png) |
| `build` → `run` → `frame_advance` → `capture_region { "x":0, "y":0, "width":320, "height":200, "scale":2 }` | `build` → `run` → `joystick_input`/`screenshot_sequence` → `capture_region { "scale":2 }` |

Every gallery image is an original 320×200 VICE capture scaled 2× with
nearest-neighbour sampling; none is hand-drawn. Hashes, dimensions, captions
and the generating tool calls are recorded in
[`docs/assets/MANIFEST.json`](docs/assets/MANIFEST.json) and reproduced by
[`examples/sample-game/scripts/capture-showcase.mjs`](examples/sample-game/scripts/capture-showcase.mjs).

## Architecture

![Architecture diagram](docs/assets/architecture.svg)

The checked-in [Mermaid source](docs/assets/architecture.mmd) and
[SVG fallback](docs/assets/architecture.svg) show the path from an MCP client
over stdio JSON-RPC 2.0 to the registry/session, control/artifacts and
VICE 3.9/64tass/core. One server process serves one project and one serialized
emulator queue.

## Sample project and tests

[`examples/sample-game/`](examples/sample-game/README.md) is Orbit Scoop, an
original 64tass C64 game written for this repository (GPL-3.0-or-later; no
third-party code or assets). It demonstrates the complete deterministic
workflow:

- [`tests/scenarios/gameplay.json`](examples/sample-game/tests/scenarios/gameplay.json)
  — isolated `gameplay_test` scenario (title, fire, movement, catches, score,
  two captures); 12/12 steps pass.
- [`tests/replays/orbit-demo.json`](examples/sample-game/tests/replays/orbit-demo.json)
  — real recorded joystick replay with a build-identified memory checkpoint;
  `input_replay verify` passes with 1 checkpoint and 0 mismatches.
- [`tests/visual/title.png`](examples/sample-game/tests/visual/title.png) plus
  `title.json` — approved `visual_regression` baseline; compare passes with 0
  changed pixels.
- [`benchmarks/orbit-scoop.json`](examples/sample-game/benchmarks/orbit-scoop.json)
  plus its pinned PRG — `performance_regression` baseline (120 fresh-boot
  frames, 2 warmup, frameBudget/profile metrics); compare passes with 0
  regressions.
- [`examples/sample-game/reports/orbit-scoop-sample-20261216-125619-3819372b/report.html`](examples/sample-game/reports/orbit-scoop-sample-20261216-125619-3819372b/report.html)
  (and `report.json`/`assets/`) — real `test_report finish` bundle (4 results:
  3 pass, 0 fail, 1 warn from the documented performance warnings).

Run the committed workflow in a temporary copy without modifying the sample:

```bash
node examples/sample-game/scripts/run-sample.mjs --server dist/main.js --out /tmp/orbit-scoop-report
```

Or drive the MCP tools step by step (`build`, `run`, `gameplay_test`,
`visual_regression`, `input_replay`, `performance_regression`, `test_report`);
the [sample README](examples/sample-game/README.md) has every request and
expected result. Unconfigured checks are honest: the keyboard matrix is
unavailable on VICE 3.9 so no keyboard scenario steps run, and the sample does
not configure SID music, sprite-conflict, raster-heatmap or PAL/NTSC baselines.

## Verification

Version 3.0.0 is pushed to
[`oj777777/Commodore-MCP`](https://github.com/oj777777/Commodore-MCP).
[GitHub Actions run 49843503736](https://github.com/oj777777/Commodore-MCP/actions/runs/49843503736)
for commit `bbf5d7b` passed both jobs:

- `verify (ubuntu-latest)`: 38 passed / 4 skipped test files (42 files),
  945 passed / 16 skipped tests (961).
- `real VICE 3.9 (Linux)`: built pinned VICE 3.9 and 64tass 1.60.3243 sources
  from SHA-256-verified archives, passed 42/42 test files and 961 tests, ran the
  sample scenario/report successfully, and uploaded the
  [`real-vice-results` artifact](https://github.com/oj777777/Commodore-MCP/actions/runs/49843503736/artifacts/17022430322)
  (artifact ID 17022430322) with JUnit XML, sample `summary.json`,
  `report.html`, `report.json` and screenshots. Only a non-fatal Node 20
  actions deprecation annotation appeared.

Local pre-release verification (2026-12-16, Ubuntu Linux x64, Node.js 22.23.4,
VICE 3.9, 64tass 1.60.3243) ran `REQUIRE_VICE=1 npm run verify` in both the
monorepo and the extracted standalone package, plus extraction parity, pack
dry-run and stdio smoke checks; exact results are recorded in
[`docs/verification.md`](docs/verification.md). The monorepo CI matrix will run
after the Windows-portability/docs follow-up push; no monorepo CI run URL is
claimed here.

The generated CI workflow (`ci.yml`) keeps the fast unit job and adds a
Linux-only real-VICE job that builds VICE 3.9 and 64tass 1.60.3243 from pinned
SHA-256 source archives, runs `REQUIRE_VICE=1 npm run verify`, runs the sample
scenario/report workflow, and uploads JUnit XML, JSON, HTML reports and
screenshots. The generated release workflow (`release.yml`) checks
`VERSION`/tag agreement, typecheck/lint/build/tests, `npm pack --dry-run`, a gated
`--provenance` npm publish, a GitHub release and a clean-container smoke.
The package remains **not published to npm**.

## Toolchain

The server resolves VICE and 64tass in this order: `--toolchain <dir>`, the
`COMMODORE_STUDIO_TOOLCHAIN` environment variable, the per-user cache, a
checkout's `vendor/tools` directory, then `PATH`; explicit
`COMMODORE_STUDIO_VICE_PATH`, `COMMODORE_STUDIO_64TASS_PATH` and
`COMMODORE_STUDIO_PETCAT_PATH` overrides take precedence for lookups. VICE ROM
data is read from the standard VICE data directory.

```bash
commodore-studio-mcp toolchain status
commodore-studio-mcp toolchain install
```

`toolchain install` downloads the pinned VICE 3.9 and 64tass builds from the
repository's `toolchain-v3.9` release after verifying the published SHA-256
checksums. The published archive is Linux x64 today; on other platforms pass
`--toolchain` or set `COMMODORE_STUDIO_TOOLCHAIN`.

## Limits and trust

- C64 is first-class; C128 shares the base VIC-II/SID model with raw VIC-IIe
  extras and a basic 40-column memory map, while VIC-20, PET and Plus4 return
  explicit unsupported responses for VIC-II/SID tools.
- `hot_reload` and `pal_ntsc_test` are experimental. Hot reload refuses BASIC,
  unsupported machines, moved load addresses and ROM/I/O targets, and PAL/NTSC
  comparison uses sequential cold-start temporary emulators and reports a
  one-standard failure without discarding the other result.
- The server serialises all calls through one session queue and serves one
  project and emulator per process. Text-monitor output is capped at 1 MiB;
  isolated `pal_ntsc_test`, `sid_audio_record`, `input_replay`, `frame_budget`,
  `raster_heatmap`, `sprite_conflicts`, `sid_analyzer`,
  `performance_regression` and `gameplay_test` runs own short-lived internal
  VICE processes without becoming additional MCP sessions. Artifacts stay under
  the confined root `snapshots/`, `audio/`, `frames/`, `diffs/`, `builds/`,
  `replays/`, `reports/` and `benchmarks/`.
- The primary session's internal text monitor is an unauthenticated debug
  interface bound to `127.0.0.1` on an ephemeral port. Like the binary monitor
  it uses a loopback-only trust model, is never advertised over MCP, and is
  used for absolute cycles, CPU history, profiling and setting the PC.
  `r pc=<addr>` is sent by `hot_reload` when it applies a new entry label; if
  the text monitor is unavailable, `hot_reload` still writes the payload but
  sets `entryResolved: false`, leaves the PC unchanged and warns that the entry
  label could not be applied. Its failure degrades only text-backed tools to a
  capability error, and `snapshot_load` still succeeds with the
  stopwatch-unavailable warning (cycles 0, raster position from registers) or
  the old-epoch warning when only `stopwatch reset` fails.
- The ten v3 tools are not in `batch_execute`: its 26-tool v2 allowlist is
  unchanged and every v3 step is rejected. `keyboard_matrix` is capability-honest
  on VICE 3.9 and returns `{supported:false,machine,reason}`; `gameplay_test`
  keyboard steps are skipped explicitly. `visual_regression`, `input_replay`
  and `test_report` have static `read` permission with dynamic
  `emulator-control`/`write` checks where needed; `test_report` HTML is
  JavaScript-free, self-contained and CSP-restricted. `visual_regression`
  captures the live primary screen only while `performance_regression` uses
  isolated fresh-boot runs and emulated metrics.

## Documentation

- [`MANUAL.md`](MANUAL.md) — full walkthrough, all 55 tools (§9), permissions,
  artifact layout, limits, security model and troubleshooting.
- [`examples/sample-game/README.md`](examples/sample-game/README.md) — sample
  game, commands and artifact notes.
- [`docs/assets/MANIFEST.json`](docs/assets/MANIFEST.json) — demo media hashes,
  build identity, source project and generating tool calls.
- [`docs/assets/architecture.mmd`](docs/assets/architecture.mmd) and
  [`docs/assets/architecture.svg`](docs/assets/architecture.svg) — architecture
  source and fallback.
- [`docs/verification.md`](docs/verification.md) — local real-VICE results and
  CI matrix notes.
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

This repository is generated from the Commodore Studio monorepo by
`scripts/extract-mcp.mjs`; do not hand-edit generated files. Back-port changes
to the upstream source, re-extract, and verify extraction parity and
`REQUIRE_VICE=1 npm run verify` (the unit suite requires no network). The
standalone package intentionally keeps only TypeScript/Vitest dev dependencies:
`npm run lint` runs `scripts/lint-mcp.mjs`, a dependency-free static checker for
JavaScript syntax, SPDX headers, forbidden desktop/host references and
package/VERSION/tool-count consistency; ESLint still runs in the upstream
monorepo CI. `prepack` runs build and version checks; nothing is published to
npm until credentials and the release workflow are explicitly used.
