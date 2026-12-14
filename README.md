<!-- SPDX-License-Identifier: GPL-3.0-or-later -->

# commodore-studio-mcp

A headless [Model Context Protocol](https://modelcontextprotocol.io) server for
Commodore Studio. Version 2.0 exposes 45 tools that let an MCP client write 6502
or BASIC, build a project, run it in VICE, and debug or test it deterministically
— without opening the desktop application. It speaks newline-delimited JSON-RPC
over stdio and is generated from the Commodore Studio repository; do not edit
this package by hand.

Capabilities include deterministic frame stepping and raster/cycle reporting,
snapshots with checkpoint re-arming, grouped watchpoints, wait and assert
helpers, execution tracing, CPU profiling, VIC/SID/memory-map inspection,
symbol lookup, sprite and charset viewers, screenshot sequences, region capture,
screen diff, joystick input, SID audio recording, batch execution, project
analysis, and the experimental `hot_reload` and `pal_ntsc_test` tools.

Requires Node.js 22.22.2 or newer. The package is not published to npm; install
it from a checkout.

For a full walkthrough — installation, toolchain setup, client configuration,
every tool, worked recipes and troubleshooting — read [`MANUAL.md`](MANUAL.md).

## Install and run

```bash
npm install
npm run build
npm install -g .        # or: npm link
commodore-studio-mcp --project /absolute/path/to/project
```

Each project must contain `commodore-studio.json`. The server is read-only by
default; pass permission flags explicitly:

| Flag | Grants |
| --- | --- |
| `--read-only` | Reset permissions to read only (the default); later flags can add permissions again. |
| `--project-write` | `file_write` inside the project and project exports of snapshots and audio. |
| `--emulator-control` | Run/stop/step/breakpoint, input, CPU profiling and deterministic timing control tools. |
| `--full` | Read, write, emulator control and emulator memory/state writes. |
| `--agent` | Emulator control and emulator writes, never project write; combine with `--project-write` for source edits. |

Flags are additive: `--read-only` resets to read only when it appears last, and
a later `--agent` re-adds `emulator-control` and `emulator-write`. Permission
errors name the enabling flag (`--emulator-control` or `--agent`, `--full` or
`--agent`, and `--project-write`).

Other useful flags: `--artifact-dir <dir>` replaces the default artifact root
`~/.cache/commodore-studio-mcp/<project-hash>/`, where the hash is the first
16 hex characters of SHA-256 over the resolved project path. Snapshots, audio,
frames and diffs live under `snapshots/`, `audio/`, `frames/` and `diffs/`;
paths are confined to the artifact root or project root, project exports
require write permission, and `frames/` plus `diffs/` are pruned oldest-first
at 500 files or 200 MB while snapshots and audio are kept. `--entry <file>`
picks the source to build, `--machine` overrides the project machine (`c64`,
`c128`, `vic20`, `pet`, `plus4`), `--headless` hides the emulator window on
Linux and macOS, and `--verbose` writes diagnostics to stderr. Protocol frames
stay on stdout.

## Client configuration

Point the client at the project with an absolute path:

```json
{
  "mcpServers": {
    "commodore-studio": {
      "command": "commodore-studio-mcp",
      "args": ["--project", "/home/you/projects/hello-c64", "--project-write"]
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
      "command": ["commodore-studio-mcp", "--project", "/home/you/projects/hello-c64"]
    }
  }
}
```

## Toolchain

The server resolves VICE and 64tass in this order: `--toolchain <dir>`, the
`COMMODORE_STUDIO_TOOLCHAIN` environment variable, the per-user cache, a
checkout's `vendor/tools` directory, then `PATH`. VICE ROM data is installed
into the standard VICE data directory at startup.

```bash
commodore-studio-mcp toolchain status
commodore-studio-mcp toolchain install
```

`toolchain install` downloads the pinned VICE 3.9 and 64tass builds from this
repository's `toolchain-v3.9` release after verifying their SHA-256 digests.
The published archive is Linux x64 today; on other platforms pass `--toolchain`
or set `COMMODORE_STUDIO_TOOLCHAIN`.

## Tools

Version 2.0 preserves the 19 v1 tools (`project_open`, `project_list`,
`file_read`, `file_write`, `search_docs`, `build`, `run`, `start`, `stop`,
`breakpoint`, `run_until`, `step`, `registers`, `memory_read`,
`memory_write`, `disassemble`, `screenshot`, `screen_text`, `type_text`) and
adds 26 v2 tools for timing, snapshots, watchpoints, tracing, profiling, state
inspection, viewers, capture, input, audio, batch execution, assertions and
analysis. Tools that need a permission are neither advertised nor callable
without it.

## Limits and trust

- C64 is first-class; C128 shares the base VIC-II/SID model with VIC-IIe extras
  raw and a basic 40-column memory map, while VIC-20, PET and Plus4 return
  explicit unsupported responses for VIC-II/SID tools.
- `hot_reload` and `pal_ntsc_test` are experimental. Hot reload refuses BASIC,
  unsupported machines, moved load addresses and ROM/I/O targets, and warns that
  moved code can invalidate absolute breakpoints; PAL/NTSC comparison uses
  sequential cold-start temporary emulators and reports a one-standard failure
  without discarding the other result.
- The server serialises all calls through one session queue and serves one
  project and emulator per process. Text-monitor output is capped at 1 MiB;
  `pal_ntsc_test` and `sid_audio_record` may own short-lived internal VICE
  processes but never become additional MCP sessions. Inline image caps are 8
  for screenshot sequences, 2 for PAL/NTSC comparisons and 4 for batches.
- The primary session's internal text monitor is an unauthenticated debug
  interface bound to `127.0.0.1` on an ephemeral port. Like the binary monitor
  it uses a loopback-only trust model, is never advertised over MCP, and is used
  for absolute cycles, CPU history, profiling and setting the PC. `r pc=<addr>`
  is sent by `hot_reload` when it applies a new entry label; if the text monitor
  is unavailable, `hot_reload` still writes the payload but sets
  `entryResolved: false`, leaves the PC unchanged and warns that the entry label
  could not be applied. Its failure degrades only text-backed tools to a
  capability error, and `snapshot_load` still succeeds with the
  stopwatch-unavailable warning (cycles 0, raster position from registers) or the
  old-epoch warning when only `stopwatch reset` fails.

## Development

```bash
npm run build   # tsc -p tsconfig.json
npm test        # vitest run
npm run verify  # build && test
```
