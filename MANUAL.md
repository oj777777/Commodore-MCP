# Commodore Studio MCP — user manual

This manual explains how to install, configure and use `commodore-studio-mcp`,
the headless Model Context Protocol server for Commodore Studio. It is written
to be followed start to finish on a fresh machine.

If you only want the short version, see `README.md`. This document adds the
step-by-step walkthrough, a complete reference for all 45 version 2 tools, worked
recipes and a troubleshooting table.

---

## 1. What it is

`commodore-studio-mcp` exposes a Commodore 8-bit project to any MCP client: an
AI assistant, an editor with MCP support, or your own script. The client can

- list and read files in a project, and (with permission) write them,
- assemble a 6502 project with 64tass or tokenise BASIC with petcat,
- start a program in VICE, halt at a label, set breakpoints and watchpoints,
  step, and read or write memory,
- report exact raster and cycle position, advance whole frames deterministically,
  stop on a raster line, trace executed instructions and profile routines,
- save and restore machine snapshots with automatic checkpoint re-arming,
- inspect VIC-II and SID state, the live memory map, symbols, sprites and
  charsets,
- capture deterministic screenshot sequences, crop regions, and diff frames,
- drive joystick ports and type into the emulated keyboard,
- wait on memory/register/raster/frame/expression conditions, assert memory,
  and run batches of allowlisted debug tools,
- record SID audio as WAV, and try the experimental `hot_reload` and
  `pal_ntsc_test` workflows.

Version 2.0 ships **45 tools**: the original 19 version 1 tools plus 26 new
version 2 tools. One server process serves one project directory and one
serialised emulator session. It speaks newline-delimited JSON-RPC 2.0 over
stdin/stdout, so it works with every client that supports stdio MCP servers.

Supported machines: `c64` (default), `c128`, `vic20`, `pet`, `plus4`.
Supported assemblers: 64tass. BASIC is tokenised with petcat.

C64 is first-class. C128 supports the shared VIC-II/SID register model, with
VIC-IIe extras reported raw and only a basic 40-column memory map (MMU banking
is marked unsupported). VIC-20, PET and Plus4 work for project/build/run/file
tools, but VIC-II/SID-specific tools return explicit unsupported results or
capability errors instead of guessing.

---

## 2. Requirements

| Requirement | Details |
| --- | --- |
| Node.js | 22.22.2 or newer (`node --version`) |
| Platform | Linux x64 for the automatic toolchain download (see §4) |
| Project file | Every project needs `commodore-studio.json` at its root |
| Client | Any MCP client that launches stdio servers |

The server itself is not published to npm. You install it from a checkout.

---

## 3. Install

```bash
git clone https://github.com/oj777777/Commodore-MCP.git
cd Commodore-MCP
npm ci
npm run build
npm link          # puts `commodore-studio-mcp` on your PATH
```

Check the install:

```bash
commodore-studio-mcp --version
# 1.0.0

commodore-studio-mcp --help
```

`--help` lists every flag, including `--project`, the permission switches
(`--read-only`, `--project-write`, `--agent`, `--emulator-control`, `--full`)
and `--artifact-dir`. If `npm link` is not desirable, run the server as
`node /path/to/Commodore-MCP/dist/main.js` and use that command line in your
client configuration instead.

If the shell still cannot find `commodore-studio-mcp`, the global bin directory
is not on `PATH`. Add `$(npm prefix -g)/bin` to `PATH`, or put the absolute path
to `bin/commodore-studio-mcp.cjs` in the client configuration.

---

## 4. Install the toolchain

The server needs VICE (the emulator) and 64tass (the assembler). It looks for
them in this order and uses the first complete pair it finds:

1. `--toolchain <dir>`
2. `COMMODORE_STUDIO_TOOLCHAIN=<dir>`
3. `~/.cache/commodore-studio/toolchain/<version>` (honours `XDG_CACHE_HOME`)
4. a source checkout's `vendor/tools/<platform>`
5. `PATH`

The easiest route is the built-in installer:

```bash
commodore-studio-mcp toolchain status     # what would be used, and from where
commodore-studio-mcp toolchain install    # download the pinned build
commodore-studio-mcp toolchain status     # now reports Source: cache
```

`toolchain install` downloads
`commodore-studio-toolchain-3.9-linux-x64.tar.gz` from the
`toolchain-v3.9` GitHub release, verifies its SHA-256 digest, rejects unsafe
archive paths, and extracts it under the cache directory. Nothing is written
outside that directory.

Current limits:

- Linux x64 archives are published today.
- macOS arm64 can `toolchain install`, and needs the `*-darwin-arm64` archive in
  the same release.
- Windows is not supported by the installer; the Windows emulator build does
  not accept the console flags the verifier needs. Point `--toolchain` at a
  prepared tree or use `PATH`.

If you already have a working VICE 3.6+ and 64tass on `PATH`, you can skip the
installer entirely. Version 2.0 tools are tested against VICE 3.9.

---

## 5. Prepare a project

A project is a directory containing `commodore-studio.json`:

```json
{
  "schemaVersion": 1,
  "name": "hello-c64",
  "machine": "c64",
  "toolchain": "64tass"
}
```

`machine` is one of `c64`, `c128`, `vic20`, `pet`, `plus4`. `toolchain` must be
`64tass` for the MCP server.

The desktop application can create a sample project (**Create sample project…**);
the MCP package ships no sample of its own. Otherwise copy any existing
Commodore Studio project, or create the two files by hand:

```asm
* = $0801
        ; 10 SYS 2064
        .byte $0b,$08,$0a,$00,$9e,$32,$30,$36,$34,$00,$00,$00
* = $0810
main:
        lda #$00
        sta $d020
        sta $d021
        rts
```

Entry resolution is: `--entry <file>` if given, otherwise `main.asm`, otherwise
`main.bas`, otherwise the only `.asm`/`.bas` file in the project. If several
candidates exist and none is `main.asm`, pass `--entry`.

---

## 6. Start the server

```bash
commodore-studio-mcp --project /home/you/projects/hello-c64
```

The process reads JSON-RPC from stdin and writes replies to stdout. Nothing
else is printed to stdout; diagnostics go to stderr with `--verbose`.

### Permission flags

The default is **read-only**: the client can inspect files, build, and read the
emulator, but cannot modify files or drive it.

| Flag | Grants | Typical use |
| --- | --- | --- |
| *(none)* or `--read-only` | read tools only | review, build-only, CI inspection |
| `--project-write` | `file_write`, project snapshot/tool project exports | let the assistant edit sources |
| `--emulator-control` | run, start, stop, step, breakpoints, watchpoints, snapshots save, timing/frame/raster control, CPU profiling (`cpu_profile`), `type_text`, `joystick_input`, capture sequences, wait/PAL-NTSC workflows | drive and inspect a program |
| `--full` | read + write + emulator-control + emulator-write | full agent loop |
| `--agent` | read + emulator-control + emulator-write, **never** write | agent debugging convenience without source edits |

`emulator-write` permission covers `memory_write`, `snapshot_load`,
`sid_audio_record` and `hot_reload`. It is granted by `--full` or `--agent`.

Flags are additive unless `--read-only` appears after them, which resets the
permission set to read only and clears any earlier permission flags. A flag
after `--read-only` can add permissions again. Examples:

- `--project-write --full` is the same as `--full`.
- `--agent` adds `emulator-control` and `emulator-write`, but never project
  `write`; use `--agent --project-write` for source edits too.
- `--agent --read-only` resets to read only.
- `--agent --read-only --agent` finishes with read, emulator-control and
  emulator-write.

Tools that need a permission you did not grant are neither listed nor callable.
A refused call returns one actionable sentence naming the enabling flags:

```text
Tool "run" needs the emulator-control permission; start the server with --emulator-control or --agent.
Tool "memory_write" needs the emulator-write permission; start the server with --full or --agent.
Tool "file_write" needs the write permission; start the server with --project-write.
```

### Other flags

| Flag | Meaning |
| --- | --- |
| `--project <dir>` | Project to serve. Required for `serve`; opened at startup |
| `--entry <file>` | Build this file instead of the resolved default |
| `--machine <id>` | Override the machine from the project file |
| `--toolchain <dir>` | Use a specific toolchain tree |
| `--artifact-dir <dir>` | Replace the artifact root (see below) |
| `--headless` | Hide the emulator window (Linux/macOS) |
| `--windowed` | Force a visible window |
| `--verbose` | Diagnostics on stderr |
| `--version`, `--help` | Print and exit |

### Artifact storage

Tools write snapshots, audio, frame captures and diff images to a server-managed
artifact store. The default root is

```text
~/.cache/commodore-studio-mcp/<project-hash>/
  snapshots/
  audio/
  frames/
  diffs/
```

`<project-hash>` is the first 16 hexadecimal characters of SHA-256 over the
resolved project path. Kind directories are created as needed.

- `--artifact-dir <dir>` replaces the artifact root **exactly**; no project hash
  is appended. Use a distinct directory per project when running more than one
  server. The path is resolved and created with owner-only permissions.
- Tool-supplied output paths must stay inside either the artifact root or the
  project root. Existing symlinks are resolved and traversal, NUL bytes and
  escapes are rejected. Artifact names are sanitised flat names of at most 120
  characters; snapshot base names are limited to 115 characters so extensions
  and temporary suffixes fit.
- Project export paths additionally require the `write` permission
  (`--project-write` or `--full`); `--agent` alone can save into the artifact
  cache but cannot export into the project. This applies to `snapshot_save`
  `path` and `sid_audio_record` `path`.
- Writes use a temporary file followed by rename where possible. `frames/` and
  `diffs/` are pruned oldest-first when their combined contents exceed 500
  files or 200 MB; `snapshots/` and `audio/` are never automatically deleted.
- Snapshot manifests and capture manifests are JSON with schema/version 1.

---

## 7. Connect a client

### Generic configuration

Most clients accept a block like this:

```json
{
  "mcpServers": {
    "commodore-studio": {
      "command": "commodore-studio-mcp",
      "args": [
        "--project",
        "/home/you/projects/hello-c64",
        "--full"
      ]
    }
  }
}
```

If you did not run `npm link`, replace `command` with `node` and put the
absolute path to `dist/main.js` first in `args`.

### opencode

```json
{
  "mcp": {
    "commodore-studio": {
      "type": "local",
      "command": ["commodore-studio-mcp", "--project", "/home/you/projects/hello-c64", "--full"]
    }
  }
}
```

Restart the client after editing its configuration. The server then appears in
the client's tool list, and its resources under `project://` and `docs://`.

---

## 8. First session

A client performs the MCP handshake itself. The exchange below is what you will
see in a trace, and what you can reproduce by hand to confirm the install.

```json
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"manual","version":"1"}}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"tools/list"}
```

Then a minimal working loop:

```json
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"project_list","arguments":{}}}
{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"build","arguments":{}}}
{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"run","arguments":{}}}
{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"screen_text","arguments":{}}}
{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"stop","arguments":{}}}
```

`build` answers `{"ok":true,"problems":[],"prg":"build/main.prg"}`. `run` answers
with the emulator state, `screen_text` returns the machine text screen
(`rows`×`cols`: 25×40 on C64/C128/PET/Plus4, 23×22 on VIC-20), and `stop`
returns the session to idle. With `--full` or `--agent --project-write`,
`tools/list` advertises all 45 tools; a smaller permission set advertises only
the permitted subset.

Try the handshake without a client:

```bash
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"manual","version":"1"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
  '{"jsonrpc":"2.0","id":3,"method":"shutdown"}' \
  | commodore-studio-mcp --project ~/projects/hello-c64
```

Piping is dispatched line by line, so `shutdown` can overtake a tool call that is
still running and cancel it (`Run cancelled.`). Do real work through a client, or
keep stdin open and send `shutdown` only after the reply you are waiting for.

---

## 9. Tool reference

Every tool returns MCP `content` blocks. Structured results are JSON text; image
tools emit one or more PNG image blocks followed by a text block with the
remaining metadata. This release exposes 45 tools: 19 version 1 tools and 26
version 2 tools.

### 9.1 Version 1 tools (19)

| Tool | Permission | Arguments | Returns / purpose |
| --- | --- | --- | --- |
| `project_open` | read | `path` | `{ok,name,machine,toolchain,dir}` — open another project directory |
| `project_list` | read | — | `{entries:[{name,path,isDir}]}` (project-relative, depth ≤4, ≤500 files) |
| `file_read` | read | `path` | `{path,content}` — text only, ≤1 MiB |
| `file_write` | write | `path`, `content` | `{ok,path,bytes}` — edit a project file |
| `search_docs` | read | `query` | `{results:[{title,text}]}` — bundled docs, max 5 |
| `build` | read | — | `{ok,problems,prg?}` — build with 64tass or petcat |
| `run` | emulator-control | — | `{ok,state,problems,prg?}` — rebuild and run from scratch |
| `start` | emulator-control | — | `{ok,state,problems,prg?,entry?,pc?,error?}` — halted at entry |
| `stop` | emulator-control | — | `{ok,state}` — end the VICE session |
| `breakpoint` | emulator-control | `action` (`add`/`remove`/`list`), `address?`, `id?` | `{ok,breakpoints}` — manage execution breakpoints |
| `run_until` | emulator-control | `address?`, `timeoutMs?` | `{reason,pc,registers,elapsedMs}` — run until address or timeout |
| `step` | emulator-control | `count?` (1–1000), `over?` | `{state,registers}` — step instructions |
| `registers` | read | — | `{pc,a,x,y,sp,flags,lin,cyc,raw}` — CPU registers and raster position |
| `memory_read` | read | `start`, `end`, `io?` | `{start,end,bytes,hex}` — ≤4096 bytes |
| `memory_write` | emulator-write | `start`, `bytes` (array or hex string) | `{ok,written}` — 1–4096 bytes |
| `disassemble` | read | `address?`, `count?` (1–64) | `{lines:[{addr,bytes,text}]}` |
| `screenshot` | read | — | PNG image block, 320×200 instantaneous capture |
| `screen_text` | read | — | `{text,rows,cols,base}` — decoded machine text screen (`rows`×`cols`: 25×40 on C64/C128/PET/Plus4, 23×22 on VIC-20) |
| `type_text` | emulator-control | `text` (1–1000 chars) | `{ok,bytes}` — PETSCII keyboard feed |

`run_until` returns `reason` = `breakpoint`, `stopped` or `timeout`. `elapsedMs`
is wall-clock time.

Permissions follow the flag table in §6. For example, `emulator-write` is
available with `--full` or `--agent`, and `emulator-control` with
`--emulator-control` or `--agent`.

### 9.2 Version 2 tools (26)

| Tool | Permission | Arguments | Purpose / returns |
| --- | --- | --- | --- |
| `cycle_count` | read | — | Report absolute stopwatch cycles, raster line/cycle, video standard, geometry, server frame and boundary |
| `frame_advance` | emulator-control | `count?` (0–1000, default 1), `boundaryLine?`, `align?`, `resume?` | Advance deterministic VIC-II frame boundaries; returns before/after positions, `framesAdvanced`, `cyclesDelta`, `cyclesPerFrame`; CPU stays stopped unless `resume: true` |
| `raster_breakpoint` | emulator-control | `line` (0–linesPerFrame-1), `cycle?`, `maxSteps?` (default 256, cap 1024) | Run to a raster line and optional instruction-granular cycle; returns `reached`, actual position, registers, cycles and steps; CPU stays stopped |
| `memory_watchpoint` | emulator-control | `action` (`add`/`remove`/`list`/`wait`), `id?`, `start?`, `end?`, `kind?` (`read`/`write`/`access`), `condition?`, `temporary?`, `timeoutMs?` (1–300000, default 10000) | Grouped read/write/access watchpoints; `wait` returns hit details; add/remove/list leave CPU stopped; temporary groups are deleted after the first hit |
| `execution_trace` | read | `count?` (1–100, default 20) | Last executed instructions from the text monitor with registers, flags, cycles and nearest-symbol attribution; unparseable rows stay in `raw` |
| `cpu_profile` | emulator-control | `frames?` (1–1000, default 1), `perFrame?`, `top?` (1–500, default 50), `resume?` | Profile routines over aligned VIC-II frames with symbol attribution, self/total cycles and optional per-frame series (max 32 frames per-frame); CPU stays stopped unless `resume: true` |
| `snapshot_save` | emulator-control | `name?` (≤115 chars), `path?` | Save atomic `.vsf` plus hashed JSON manifest under `snapshots/`; optional project export needs write permission; running machine stays running |
| `snapshot_load` | emulator-write | `name?` or `path?`, `force?` | Verify size/SHA-256, refuse machine/video/model mismatch unless `force`, delete and re-arm known checkpoints, UNDUMP, reset timing epoch; CPU stays stopped |
| `screen_diff` | read, plus emulator-control for `current` | `before`, `after` (capture ID/artifact path/project path/`current`), `threshold?` (0–255, default 0), `includeDiff?` (default true) | Compare screenshots pixel by pixel; changed pixels/percent/bounding box/row counts; stores highlighted diff in `diffs/` and inlines it when ≤1 MiB |
| `symbol_lookup` | read | `query`, `mode?` (`auto`/`exact`/`prefix`/`contains`/`address`/`nearest`), `limit?` (default 20, cap 200) | Resolve names or addresses from the last successful build's symbols; returns matches and `nearest` with offsets |
| `vic_state` | read | — | Decode VIC-II mode, scroll, bank, screen/bitmap/charset addresses, colours, sprites, pointers, IRQ and collision state; C64/C128 only |
| `sid_state` | read | — | Decode SID model, clock, three voices, waveform/ADSR settings and filter state with approximate Hz/times; C64/C128 only |
| `memory_map` | read | — | Report visible memory regions, CPU-port banking, overlaps and candidate free ranges; C64 full map, C128 basic 40-column map with banking warning, other machines unsupported |
| `collision_state` | read | — | Read latched sprite-sprite and sprite-background collisions as raw bytes and boolean matrices plus enabled sprites without clearing them |
| `project_analyze` | read | `build?` (default false) | Summarise entry, toolchain, sources, assets, bytes, includes, last build, PRG range, labels, problems and warnings; `build: true` runs the build pipeline first |
| `screenshot_sequence` | emulator-control | `count` (1–300), `everyFrames?` (1–300, default 1), `includeImages?` (`none`/`first-last`/`all`, default `first-last`), `resume?` | Deterministic frame-boundary PNG sequence stored in `frames/` with a manifest; inlines at most 8 sampled images; resumes only if the machine was running on entry |
| `capture_region` | read | `x` (0–319), `y` (0–199), `width`, `height`, `scale?` (1–8, default 1) | Crop and scale a region of the 320×200 VIC-II display as an inline PNG with dimensions; C64/C128 only |
| `joystick_input` | emulator-control | `port?` (1/2, default 2), `action?` (`set`/`press`/`release`), `up?`, `down?`, `left?`, `right?`, `fire?`, `frames?` (1–600, required for `press`) | Drive a joystick port's active-low CIA lines through VICE Joyport I/O simulation; apply, hold for frames (then neutralise) or release; returns logical mask and final position |
| `sprite_viewer` | read | `sprite?` (0–7 or `all`, default `all`), `address?`, `bank?` (default `ram`), `scale?` (1–8, default 4) | Render one sprite or a contact sheet of enabled sprites as an inline PNG using live colours, flags and pointers; C64/C128 only |
| `charset_viewer` | read | `address?`, `source?` (`vic`/`ram`/`rom`, default `vic`), `bank?`, `compareTo?`, `scale?` (1–8, default 2) | Render the 256-glyph VIC charset as a 16×16 PNG with per-glyph hashes, duplicates, differing indices and optional similarity; C64/C128 only |
| `sid_audio_record` | emulator-write | `seconds?` (>0, ≤300), `frames?` (1–18000), `snapshot?`, `path?` | Record a SID performance to a finalised WAV through a temporary VICE process that exits via binary-monitor Quit; exactly one of `seconds`/`frames`; stores in `audio/` or exports `.wav` to the project with write permission |
| `hot_reload` | emulator-write | `entry?` (`main`/`current`, default `main`), `resume?` | **Experimental:** rebuild and inject the running assembly program in place; refuses unsafe layouts; CPU stopped unless `resume: true` |
| `pal_ntsc_test` | emulator-control | `frames?` (1–600, default 50), `includeImages?` (`none`/`first-last`/`all`), `compareMemory?` (≤16 ranges, each ≤4096 bytes) | **Experimental:** run the last build in fresh PAL and NTSC sessions and compare final frames, timing, registers and memory; one standard failure is reported without losing the other |
| `batch_execute` | read (each step re-checked) | `steps` (1–64 `{tool, arguments?}`), `continueOnError?` (default false) | Run allowlisted debugging tools sequentially with per-step permission and argument checks; collects at most 4 inline images; never escalates permissions |
| `wait_for_condition` | emulator-control | `condition`, `timeoutMs?` (1–300000, default 10000), `resume?` | Wait for a memory, register, raster, frame or raw VICE expression condition under one overall deadline; reports the stop position and any foreign breakpoint; CPU stopped unless `resume: true` |
| `assert_memory` | read | `assertions` (1–64 `{address, expected, mask?, compare?}`), `stopOnFailure?` (default false) | Assert 1-byte or up-to-4096-byte sequences against main RAM; returns expected/actual raw hex bytes, pass/fail and first mismatch; reads through `withResume` |

### 9.3 Timing, frames and raster caveats

- `cycle_count({})` returns the VICE stopwatch value, `LIN`/`CYC` raster
  registers, video standard and configured geometry, plus the server's frame
  counter and active boundary. Example:

  ```text
  cycle_count {}
  -> {
       "cycles": 3577393,
       "frame": 182,
       "rasterLine": 250,
       "rasterCycle": 9,
       "videoStandard": "PAL",
       "cyclesPerLine": 63,
       "linesPerFrame": 312,
       "frameBoundaryLine": 250,
       "atFrameBoundary": true
     }
  ```

- `frame_advance({count:10})` advances exactly 10 frame-boundary crossings and
  leaves the CPU stopped at the final boundary. Add `"align": true` to reach the
  boundary once first without counting that alignment, and `"resume": true` to
  continue afterwards. Example:

  ```text
  frame_advance { "count": 10, "align": true }
  -> { "completed": true, "framesAdvanced": 10,
       "cyclesPerFrame": 19656, "boundaryLine": 250, ... }
  ```

  A full PAL frame is 63 × 312 = **19,656 cycles** (~50.125 Hz); a full NTSC
  frame is 65 × 263 = **17,095 cycles** (~59.826 Hz). The measured
  `cyclesPerFrame` is reported only when all counted crossings were full frames;
  otherwise it is `null` and callers use `cyclesDelta` and `framesAdvanced`.
  With `align: true` from a mid-frame position, `cyclesDelta` also includes that
  partial alignment interval.

- The default active frame boundary is line 250 on C64/C128; `boundaryLine`
  (valid 1..linesPerFrame-1) changes the active boundary for subsequent
  frame-numbered tools until the next start, reset or snapshot load. `frame`
  advances only through deterministic frame operations, so callers running
  freely should use `rasterLine`/`cycles`.
- Raster line/cycle stops are instruction-granular: VICE cannot stop
  mid-instruction, so `raster_breakpoint` with a requested `cycle` stops at the
  first instruction at or after that cycle. If the line changes first or
  `maxSteps` is exhausted, it returns `reached: false` with the actual position.
  VICE's `CY` condition is unreliable on 3.9 and is not used internally.
- A user breakpoint or watchpoint that fires during `frame_advance` or
  `wait_for_condition` aborts the deterministic wait and reports the foreign
  stop instead of resuming past it. `cpu_profile` refuses to start from a
  foreign stop and reports a partial frame advance in `coverageNote`.
  `screenshot_sequence` aborts with a generic stopped-early error (without
  checkpoint or PC details) and leaves the CPU stopped.
- Machines without VIC-II raster geometry (VIC-20, PET, Plus4) reject
  `frame_advance` and `raster_breakpoint` with an actionable capability error
  before arming any checkpoint.

### 9.4 Snapshots

- `snapshot_save` requires `emulator-control`. It DUMPs the machine to a
  same-directory temporary `.vsf`, verifies it is non-empty, computes its
  SHA-256, atomically renames it into `snapshots/<name>.vsf` and writes a schema
  1 `<name>.json` manifest containing byte count, hash, timestamp, VICE version,
  machine, model, video standard and project directory. Generated names look
  like `snap-YYYYMMDD-HHMMSS-<random>`; an explicit `name` overwrites the
  previous snapshot and manifest atomically. A running machine resumes after
  the dump; a stopped machine stays stopped. Supplying `path` exports a copy
  into the project (extensionless paths gain `.vsf`; `.json` and other
  non-`.vsf` extensions are rejected) and requires project write permission.
- `snapshot_load` requires `emulator-write`. It resolves the `.vsf` by cache
  `name` or permitted `path`, reads the sidecar manifest, rejects size or
  SHA-256 mismatches, and refuses a machine, video-standard or model mismatch
  unless `force: true` (hash/size verification is never bypassed). It deletes
  known user breakpoints/watchpoints before UNDUMP, then clears metadata and
  re-arms every known execution breakpoint, watchpoint and watchpoint group
  because UNDUMP can invalidate checkpoint IDs. Partial re-arm failures are
  reported in `warnings` with re-armed/failed counts. It resets the server frame
  counter to 0, the active boundary to 250 and the stopwatch epoch. If timing
  cannot be read (for example without the text monitor), the load still succeeds
  with `The stopwatch is unavailable; cycles are reported as 0 and the raster
  position came from registers.` If `stopwatch reset` fails while stopwatch
  queries still work, it instead warns `The stopwatch could not be reset; cycle
  values are relative to the previous epoch.` (the old-epoch warning is
  suppressed when timing also failed). The CPU is left stopped.
- Snapshots are tied to machine, model, video standard and VICE version.
  Compatibility limits and checkpoint ID churn are why re-arming is automatic
  and why `force` only bypasses context checks, never integrity checks.

### 9.5 SID audio recording

`sid_audio_record` requires `emulator-write`. Provide exactly one of `seconds`
(`> 0`, at most 300) or `frames` (integer 1–18000); seconds are converted with
the geometry-derived refresh rate and rounded up. The total is capped at 300
emulated seconds, 18000 frames and 100 MB of WAV output.

- `snapshot` accepts a cache snapshot name or a permitted `.vsf` path. When it
  is omitted the tool dumps the current primary state to a temporary snapshot
  through `withResume`, so a running primary session is not left halted.
- Recording launches a short-lived internal VICE process with the same machine,
  model and video standard plus `-sound -sounddev wav -soundarg <temp.wav>`.
  It UNDUMPs the snapshot, aligns to the frame boundary, runs the requested
  frames, deletes its recording checkpoint, then sends the binary-monitor Quit
  command (`0xbb`). Quit flushes and finalises the RIFF/data sizes and exits the
  process with status 0; EXIT (`0xaa`) only resumes the CPU and does not finalise
  the WAV. The server waits up to 10 seconds for the child to exit naturally
  before reading and validating the produced RIFF/PCM WAV (non-empty `data`
  chunk, coherent format fields, plausible duration and size). A Quit error or
  exit timeout falls back to SIGTERM/SIGKILL and fails the recording instead of
  accepting a truncated file.
- Output is stored as `audio/<generated>.wav`; a supplied `path` is a project
  WAV export (extensionless paths gain `.wav`, other extensions are rejected)
  and requires project write permission. The result reports `path`, `seconds`,
  `frames`, `sampleRate`, `channels`, `bytes`, `snapshotUsed` and `warnings`.
- The primary session's sound device, video standard and CPU state are never
  reconfigured. On failure the temporary child is terminated and the partial
  WAV is removed.

### 9.6 Hot reload (experimental)

`hot_reload` requires `emulator-write`, is limited to C64/C128 assembly
projects, and rebuilds the project with 64tass before injecting the new PRG
payload into the running machine. It is **experimental**: code whose addresses
moved can crash or behave incorrectly.

Refusal rules (checked before stopping the CPU or changing memory, and a failed
build or refusal leaves memory and session metadata untouched):

- the entry is BASIC (`.bas` tokenised by petcat) rather than assembly;
- the machine is not C64 or C128;
- there is no live session or no previous running build;
- the build fails or produces no usable PRG;
- the new PRG load address differs from the running build's load address;
- the payload extends beyond `$ffff`;
- the payload overlaps ROM or I/O ranges in the modeled C64/C128 map rather
  than RAM (for C64: `$a000-$bfff`, `$d000-$dfff`, `$e000-$ffff`; for C128 the
  lower ROM windows and I/O are refused conservatively).

On success it writes the payload (excluding the two-byte load address) to RAM
in chunks of at most 4096 bytes and zero-fills any removed tail when the new
payload is shorter. `entry: "main"` (default) resolves the `main` label or the
first label and sets PC via the text monitor (`r pc=<addr>`); `entry: "current"`
keeps the current PC. If the text monitor is unavailable when applying a
resolved entry label, the payload is still written but setting PC fails: the CPU
stays at its old PC, `entryResolved` is false and `warnings` reports that the
entry label could not be applied. It updates the session's last build, symbol
index and restart options so a later restart uses the new PRG. It returns
`experimental: true`, old/new load address, bytes written, zero-filled bytes,
PC, warnings and build summary. The CPU stays stopped unless `resume: true`.

Existing breakpoints and watchpoints stay at their absolute addresses and are
not relocated; the result adds a warning when any are armed. Address-moving
reloads can therefore stop at the wrong code or miss stops.

### 9.7 PAL/NTSC comparison (experimental)

`pal_ntsc_test` requires `emulator-control` and is supported only on C64 and
C128. It uses the last successful build's PRG (and the primary session's run
address/entry breakpoint when recorded) and runs two sequential short-lived
headless VICE sessions with the text monitor disabled, one `-pal` and one
`-ntsc`. It never starts, stops or mutates the primary session; temporary
children are stopped in `finally`.

- `frames` defaults to 50 and is 1–600. Each standard aligns to the active
  boundary, advances the same number of frames, then captures the final frame,
  timing, registers and selected memory ranges.
- `compareMemory` accepts up to 16 inclusive `{start, end}` ranges. The tool
  schema validates `0 <= start <= end <= $ffff` and at most 4096 bytes per range
  before either standard runs, rejecting invalid input as a whole-call
  validation error. When omitted, the last PRG's load range is split into
  contiguous chunks of at most 4096 bytes and the first 16 chunks are compared,
  with a warning if more are needed. The core comparator's per-standard
  out-of-RAM error path exists internally but is unreachable through the tool
  schema.
- Each standard starts cold, so only programs that behave deterministically from
  a cold start produce a meaningful comparison. Results carry warnings about
  VIC-II model/timing differences, cold-start behaviour and derived cycle counts.
- If one standard fails (for example a run failure), its result is
  `{ok:false, error}` while the other standard's result is still returned. The
  call throws only when both standard runs fail.
- `includeImages` accepts `none`, `first-last` (default) or `all`; at most the two
  final frames are inlined. The result includes `experimental: true`, per-standard
  results, optional screen diff, per-standard `timing` (`palCycles` and/or
  `ntscCycles`, not a difference), `memoryRanges` and warnings.

### 9.8 Batch execution

`batch_execute` has static `read` permission and accepts 1–64 ordered
`{tool, arguments?}` steps. It uses a strict allowlist of 26 tools:

`cycle_count`, `frame_advance`, `raster_breakpoint`, `memory_read`,
`memory_write`, `registers`, `disassemble`, `memory_watchpoint`,
`wait_for_condition`, `assert_memory`, `execution_trace`, `cpu_profile`,
`vic_state`, `sid_state`, `memory_map`, `symbol_lookup`, `sprite_viewer`,
`charset_viewer`, `collision_state`, `screenshot_sequence`, `capture_region`,
`screen_diff`, `snapshot_save`, `snapshot_load`, `joystick_input`,
`project_analyze`.

Every other tool is rejected even with full permissions, including recursive
`batch_execute`, lifecycle (`run`, `start`, `stop`, `step`, `run_until`),
`breakpoint`, `type_text`, project/file tools (`project_open`, `project_list`,
`file_read`, `file_write`), `search_docs`, `build`, `screenshot`, `hot_reload`,
`sid_audio_record` and `pal_ntsc_test`. A batch therefore cannot escalate
lifecycle, build, file or write access.

Each step is re-checked against the live session's permissions before execution,
then parsed and run through the shared tool registry with the target tool's own
argument validation. The emulator must already be running for emulator steps;
`batch_execute` never starts or stops it. It stops at the first failure by
default; `continueOnError: true` collects later step failures. Results contain
per-step `{tool, ok, result|error}` and a `summary` of ok/failed counts. Denied
steps name the step, tool and enabling flags, for example:

```text
Step 2 (frame_advance) needs the emulator-control permission; start the server with --emulator-control or --agent.
```

Image seams from steps are stripped from nested results and collected at the top
level, capped at **4 inline images**; excess images set `imagesOmitted` and add a
warning. Malformed image entries are omitted with a warning.

### 9.9 Memory assertions

`assert_memory` is read-only and accepts 1–64 assertions. Each assertion has:

- `address` (0–65535) and `expected`: one byte (`0–255`) or an array of up to
  **4096** bytes starting at `address`; `address + length <= $10000`, so the last
  byte is at most `$ffff`;
- optional `mask` (0–255), allowed **only with a numeric expected value**, never
  with a sequence; it affects only comparison, while results always report raw
  bytes;
- optional `compare`: `eq` (default) or `ne` (passes when at least one compared
  byte differs).

`stopOnFailure` defaults to false: all assertions are evaluated and returned.
With `stopOnFailure: true`, evaluation stops at the first failure and returns
only the evaluated results. Each result includes `address`, expected/actual raw
`$xx` hex bytes, `pass` and a first-mismatch `offset` where applicable. Reads
target main RAM through `withResume`, so a running machine stays running.

### 9.10 Machine support

| Machine | Support |
| --- | --- |
| `c64` | First-class: VIC-II, SID, memory map, snapshots, frame/raster timing, viewers, audio, hot reload and PAL/NTSC comparison |
| `c128` | Shares base VIC-II/SID registers; VIC-IIe extras are reported raw, `memory_map` gives a basic 40-column map with `banking: "unsupported"` and a warning; frame/raster timing, viewers, hot reload and PAL/NTSC comparison work on the shared geometry/model |
| `vic20`, `pet`, `plus4` | Project, build, run and basic debug tools work; VIC-II/SID state tools (`vic_state`, `sid_state`, `collision_state`) return `{supported:false, machine, reason}`; `memory_map` returns an unsupported shape; VIC-II-dependent viewers, `capture_region`, `frame_advance`, `raster_breakpoint`, `pal_ntsc_test` and SID recording return capability errors instead of guessing |

### 9.11 Text-monitor sidecar and trust model

The primary MCP session starts VICE with an internal text-monitor sidecar used
only for the absolute stopwatch, `chis` CPU history, `profile` commands and
setting the PC for hot reload (`stopwatch`, `stopwatch reset`, `chis <n>`,
`profile on`, `profile off`, `profile flat <n>` and `r pc=<addr>`).
`r pc=<addr>` is sent by `hot_reload` via `setPc` when it applies the new entry
label; no other tool sends it.

- VICE binds the text monitor and binary monitor to loopback (`127.0.0.1`) on
  independent ephemeral ports. The text monitor is an unauthenticated debug
  interface with the same loopback-only trust model as the binary monitor. It is
  never advertised as an MCP resource or tool.
- Text monitor output is capped at **1 MiB**; longer replies are rejected with a
  truncation error rather than growing without bound. Commands are serialised
  and default to a 5-second timeout; `profile flat <n>` table reads use a
  30-second timeout.
- If the sidecar cannot start, the session retries spawn once without it and
  keeps the binary session. If it disconnects later, only the sidecar becomes
  unavailable. Text-backed timing/trace/profile operations then return
  `This VICE build does not expose the text monitor needed for cycles and
  profiling.` or a profiler capability error; file, build, run, memory,
  breakpoint, snapshot-save, viewer and other binary-monitor tools keep working.
  `hot_reload` still writes the new payload, but when it needs `r pc=<addr>` to
  apply an entry label it leaves the PC unchanged, sets `entryResolved: false`
  and warns `The entry label $… could not be applied, so the CPU stayed at $….`
  (`entry: "current"` needs no text-monitor command). `snapshot_load` still
  succeeds: when timing cannot be read it warns `The stopwatch is unavailable;
  cycles are reported as 0 and the raster position came from registers.`; when
  only `stopwatch reset` fails while stopwatch queries still work it warns `The
  stopwatch could not be reset; cycle values are relative to the previous
  epoch.` Watchpoint waits fall back to register positions with null cycles.

### 9.12 Limits and cleanup

- One server process owns one project and one emulator session, and every tool
  call is serialised through one async queue. `ping` and notifications bypass
  the queue; concurrent tool calls run in arrival order.
- Text-monitor output is capped at 1 MiB. Temporary checkpoints, enabled
  profilers and held joystick directions are cleaned up in `finally` paths so a
  failed call does not poison the session; user breakpoints/watchpoints are
  never modified by timing helpers. `joystick_input` switches the selected
  `JoyPort1Device`/`JoyPort2Device` resource to Joyport I/O simulation (device
  37), writes active-low `JOYPORT_SET` lines (neutral `0x1f`), and restores the
  original device on `release` and at the end of `press`; a `set` with a
  non-zero mask keeps device 37 selected until release. Remembered joystick
  devices are cleared on snapshot restore, stop, reconfigure and emulator
  start/replacement/respawn, while an in-place reset preserves the remembered
  pre-drive original (VICE RESET keeps resources in place). The live resource
  is re-read before every write; if a restore changed the resource, that
  restored value becomes the original restored by later cleanup.
- Artifact pruning keeps `frames/` plus `diffs/` at most 500 files and 200 MB
  (oldest removed first); `snapshots/` and `audio/` are kept. File reads are
  capped at 1 MiB; memory reads/writes at 4096 bytes.
- Tool limits include: frame advance 1000 frames per call (10-second default
  per stop); raster breakpoint 1024 steps; trace 100 instructions; CPU profile
  1000 aggregate frames or 32 per-frame; screenshot sequence 300 captures;
  audio 300 seconds/18000 frames/100 MB; watchpoint and condition waits 300
  seconds; batch 64 steps; assertions 64 with 4096-byte sequences; inline
  images 8 for screenshot sequences, 2 for PAL/NTSC and 4 for batches.
- `pal_ntsc_test` and `sid_audio_record` may own short-lived internal VICE
  processes, but they never become MCP sessions and do not touch the primary
  session except for the temporary snapshot read used by audio recording.

### 9.13 Version 1 behaviour worth knowing

- `run` rebuilds first, stops any live session, then starts a fresh emulator.
  For assembly it injects `SYS <entry>`; for BASIC it resumes the autostart.
- `start` also rebuilds, but stops the CPU at the entry label so breakpoints
  armed afterwards are live before the first instruction. Assembly entries are
  reached through the BASIC `SYS` path, so `start` returns with `pc` equal to
  the entry address. BASIC entries start and run immediately.
- `run_until` requires a stopped session. It arms its stop listener before
  resuming, and on timeout halts the CPU before reading registers.
- Reads (`registers`, `memory_read`, `disassemble`, `screenshot`, `screen_text`)
  resume a running emulator after reading, because every monitor command halts
  the CPU. Version 2 read tools follow the same `withResume` policy.
- `type_text` writes at most 255 PETSCII bytes per keyboard feed and chunks
  longer text automatically. CRLF is normalised to LF. It types into the KERNAL
  keyboard buffer used by BASIC, the editor and `GETIN`/`CHRIN`, not the keyboard
  matrix (`$dc00`/`$dc01`); matrix-level key injection is not available. For
  programs that poll the joystick ports, use `joystick_input`.
- `screenshot` captures the emulator's framebuffer instantaneously at the moment
  it is called. For deterministic frame-boundary captures use
  `screenshot_sequence`, which stores every frame and a manifest.
- `file_write` refuses paths inside `.git` (including via a symlink) and can
  create parent directories inside the project. File paths are always confined
  to the project; `../` and absolute paths outside it are refused.

---

## 10. Resources

| URI | Contents |
| --- | --- |
| `project://tree` | JSON list of project files |
| `project://file/{+path}` | Text of one project file (percent-encoded path) |
| `docs://c64` | Bundled C64 reference: memory map, registers, opcodes, directives |

`resources/list`, `resources/templates/list` and `resources/read` are supported.
Binary files are refused rather than returned as blobs.

---

## 11. Recipes

### 11.1 Write, build, run, look

```text
file_write  { "path": "main.asm", "content": "* = $0801\n..." }
build       {}
run         {}
screen_text {}
screenshot  {}
stop        {}
```

### 11.2 Debug at a label

```text
start                     {}                       -> { state:"stopped", entry:2064, pc:2064 }
breakpoint                { "action":"add", "address": 2066 }
breakpoint                { "action":"list" }      -> [{ id:1, addr:2064 }, { id:2, addr:2066 }]
run_until                 { "address": 2066 }      -> { reason:"breakpoint", pc:2066, ... }
registers                 {}
disassemble               { "address": 2064, "count": 8 }
step                      { "count": 3 }
memory_read               { "start": 53280, "end": 53280, "io": true }   -> border colour
stop                      {}
```

### 11.3 Inspect a running program

```text
run
type_text   { "text": "PRINT \"HELLO\"\n" }
screen_text {}
memory_read { "start": 1024, "end": 2023 }   -> 1000 screen codes
```

### 11.4 Patch memory (needs `--full` or `--agent`)

```text
memory_write { "start": 53280, "bytes": "00" }   -> black border
screenshot   {}
```

### 11.5 Frame stepping and cycle checks

```text
start        {}
frame_advance { "count": 0, "align": true }
              -> { completed:true, framesAdvanced:0, cyclesPerFrame:null, ... }
frame_advance { "count": 10 }
              -> { completed:true, framesAdvanced:10, cyclesPerFrame:19656, ... }
frame_advance { "count": 10 }
              -> { completed:true, framesAdvanced:10, cyclesPerFrame:19656, ... }
cycle_count  {}
              -> { frame:20, rasterLine:250, atFrameBoundary:true, ... }
raster_breakpoint { "line": 100, "cycle": 20 }   -> instruction-granular stop
```

`start {}` halts mid-frame, so align with `count: 0, align: true` before
advancing whole frames. From an aligned frame boundary, `frame_advance` with
`count: 10` on a PAL C64 reports 19,656 cycles per full frame; on NTSC expect
17,095. An unaligned mid-frame start makes the first crossing partial, so
`cyclesPerFrame` is `null`; use `align: true` first or read `cyclesDelta` with
`framesAdvanced`. A user breakpoint that fires during the advance returns
`completed: false` and leaves the CPU stopped at that stop.

### 11.6 Snapshot-based regression test

```text
run                             {}
snapshot_save                   { "name": "before-boss" }
joystick_input                  { "port": 2, "action": "press", "fire": true, "frames": 5 }
frame_advance                   { "count": 30 }
assert_memory                   { "assertions": [ { "address": 53280, "expected": 2 } ] }
snapshot_load                   { "name": "before-boss" }
```

`snapshot_load` restores memory/registers/PC, re-arms known breakpoints and
watchpoints where possible, and resets `frame` to 0 and `cycle_count`'s
stopwatch epoch so the next run repeats from the same origin. Add `"path":
"exports/before-boss.vsf"` to export into the project on save (requires
`--project-write`).

### 11.7 Capture and compare frames

```text
screenshot_sequence { "count": 2, "everyFrames": 30, "includeImages": "first-last" }
                    -> captures: [{ id:"frames/frame-...png", ... }, ...]
screen_diff         { "before": "frames/frame-...png", "after": "frames/frame-...png", "threshold": 8 }
```

`screen_diff` accepts capture IDs, artifact paths, project paths or `"current"`
(which needs `--emulator-control` or `--agent`). It returns changed-pixel
metrics, a bounding box, per-row counts and a highlighted diff PNG stored under
`diffs/`.

### 11.8 Wait and assert workflow

```text
wait_for_condition { "condition": { "type": "memory", "address": 53280, "size": 1, "compare": "eq", "value": 0 }, "timeoutMs": 5000 }
assert_memory      { "assertions": [
                       { "address": 1024, "expected": 1, "mask": 15 },
                       { "address": 1025, "expected": [8, 5, 12, 12, 15] }
                     ] }
```

`wait_for_condition` also supports `register` (`A`, `X`, `Y`, `SP`, `PC`, `FL`),
`raster`, `frame` and raw VICE `expression` conditions. The timeout is one
overall deadline, not per wait. `assert_memory` masks only apply to numeric
expected bytes, and sequences are limited to 4096 bytes.

### 11.9 SID recording

```text
snapshot_save    { "name": "music-start" }
sid_audio_record { "snapshot": "music-start", "seconds": 5 }
                 -> { path:".../audio/audio-....wav", sampleRate, channels, bytes, ... }
```

Omit `snapshot` to dump the primary state automatically. Add `"path":
"build/music.wav"` to export to the project (requires `--project-write`).

---

## 12. Security model

- Read-only by default; the permission flags you pass are the whole permission
  set. `--agent` grants emulator control and emulator writes but never project
  write, and `--read-only` last resets everything to read only.
- Every project file path is resolved inside the project, with symlink
  resolution, so a link cannot be used to reach outside it. Artifact reads and
  writes are confined to the artifact root or project root, with traversal, NUL
  bytes and symlink escapes rejected. Project exports additionally require
  project write permission.
- Writes inside `.git` are refused.
- File reads are capped at 1 MiB and must be valid UTF-8.
- The MCP server process listens on no network port and makes no outbound
  requests except `toolchain install`. It spawns VICE, whose binary and
  text-monitor debug sockets bind only to `127.0.0.1` on ephemeral ports. The
  text monitor is unauthenticated and internal, never advertised as an MCP
  resource or tool, and uses the same loopback-only trust model as the binary
  monitor.
- Tool errors are returned as data (`isError: true`), never by exiting.
  Permission refusals and project-export refusals are one actionable sentence
  naming the enabling flags; validation, capability and timeout errors may
  include longer context and recovery steps.

---

## 13. Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| `No Commodore toolchain found` | No complete VICE+64tass pair. Run `toolchain install`, pass `--toolchain`, or put both on `PATH`. |
| `Toolchain install is only supported on Linux and macOS.` | Windows is out of scope in 1.0.0. Use `--toolchain` or `PATH`. |
| `Toolchain archive checksum does not match the published sha256.` | Download was corrupted or the release asset changed. Delete the archive and retry. |
| `Toolchain release has no … asset` | The release lacks an archive for your platform/arch. Check `gh release view toolchain-v3.9 -R oj777777/Commodore-MCP`. |
| `The serve command requires --project <dir>.` | `--project` is mandatory for `serve`; add it to the client configuration. |
| `No project is open. Call project_open first.` | The process has no active project; call `project_open` with an absolute path. |
| `No source file to build. Pass --entry or create main.asm.` | Add `main.asm`/`main.bas` or pass `--entry`. |
| `No VICE session is running. Call run first.` | `registers`, memory, disassembly, screenshots, `type_text`, `hot_reload` and `sid_audio_record` need a session. |
| `The emulator is not stopped.` | `run_until` and `step` need a halted CPU; wait for a breakpoint or call `stop` then `start`. |
| `Tool "…" needs the … permission; start the server with …` | Grant the named permission (`--emulator-control` or `--agent`, `--full` or `--agent`, or `--project-write`). Remember `--read-only` last resets earlier flags and `--agent` never grants project write. |
| `Project export requires the project-write permission; start the server with --project-write or --full.` | Exporting a snapshot or WAV into the project needs `--project-write` (or `--full`); artifact-cache writes do not. |
| `Artifact path "…" is outside the artifact root.` | Use a flat artifact name or a path inside the artifact root or project root; traversal, NUL bytes and symlink escapes are refused. |
| `This VICE build does not expose the text monitor needed for cycles and profiling.` | The text-monitor sidecar failed to start or disconnected. Binary-monitor tools still work; use the bundled VICE 3.9 toolchain or restart to retry the sidecar. |
| `Frame stepping is not supported on …; VIC-II raster geometry is unavailable.` | `frame_advance` and raster timing need C64 or C128; VIC-20, PET and Plus4 do not have modelled VIC-II raster geometry. |
| `Snapshot machine "…" does not match the running "…" machine.` | Load the snapshot on the matching machine/video standard/model, or pass `force: true` to override context checks (integrity checks still apply). |
| `Snapshot SHA-256 … does not match …` | The `.vsf` was modified or corrupted; re-save it with `snapshot_save`. |
| `Step N (tool) needs the … permission; start the server with …` | A `batch_execute` step is not permitted in this launch profile; grant the named flag or remove the step. Non-allowlisted tools are always rejected. |
| `Hot reload is only supported on C64 and C128…` or another `hot_reload` refusal | BASIC entries, unsupported machines, moved load addresses, out-of-range payloads and ROM/I/O targets are refused before any memory changes; rebuild with the original layout. |
| `The entry label $… could not be applied, so the CPU stayed at $….` | The text monitor was unavailable for `r pc=<addr>` during `hot_reload`; the payload was still written. Restart with the text monitor available, use `entry: "current"`, or restart the program. |
| A single PAL or NTSC result shows `ok: false` | One cold-start comparison run failed while the other succeeded; read `pal`/`ntsc` results and warnings. If both runs fail, the call throws a combined error. |
| `The WAV file has no audio data…` or audio validation error | The temporary VICE recording did not produce complete PCM audio; check the snapshot/machine and retry with fewer frames or seconds. |
| `VICE could not start headless on this build.` | The build lacks a headless UI. Use `--windowed` on a machine with a display, or install the current toolchain. |
| Nothing appears on screen / screenshots are black | The program was built but `run` was not called, or the CPU is halted on a breakpoint. |
| A screenshot shows a half-drawn or garbled frame | It was taken while the machine was still booting or the program was mid-redraw. Wait a moment (or poll `screen_text`) and take it again, or use `screenshot_sequence` with `frame_advance` for deterministic captures. |
| `type_text` has no effect in a game | The game reads the keyboard matrix, not the KERNAL buffer; matrix key injection is unavailable. Use `joystick_input` for programs reading the joystick ports. |
| A tool call never returns | `run_until` without a reachable address waits 10 s by default; timing/raster/condition waits also accept timeouts. The client can send `notifications/cancelled` with the request id. |
| Client shows no tools | Wrong `command`/`args`, or the server failed to start. Run the same command in a terminal and check stderr. |
| `Server not initialized.` | The client skipped `initialize`; every client does this automatically. |

Enable `--verbose` first when diagnosing anything: startup logs the resolved
toolchain, the ROM install result and the tool count on stderr.

---

## 14. Limitations

- One project and one emulator per process. Run a second server for a second
  project; all calls share one serialised queue.
- stdio transport only; no HTTP/SSE endpoint.
- 64tass only; KickAssembler and ACME are not exposed by the MCP server.
- Asset editors (sprite, charset, char-map, SID) are desktop-application
  features; the server can inspect live sprites/charsets and SID registers but
  works on the files those editors produce.
- Windows `--headless` parses but reports `headless: false`; the emulator opens
  a window.
- `screen_text` decodes text glyphs; graphics characters show as their text
  equivalents.
- No matrix-level keyboard input: `type_text` reaches the KERNAL buffer only.
  `joystick_input` drives the joystick ports' active-low CIA lines through the
  binary monitor (`JOYPORT_SET` with VICE's Joyport I/O simulation device 37).
  Port 1 is `$dc01` and port 2 is `$dc00`; `release` and the end of `press`
  restore the original VICE joystick device, while a persistent `set` keeps
  device 37 selected until released. After `snapshot_load` or emulator
  reset/replacement, the live device resource is re-read and device 37 is
  selected again before driving, so cleanup restores the snapshot-restored
  device. Keyboard/numpad joystick emulation is replaced on a simulated port
  while it is active.
- `screenshot` is instantaneous; use `screenshot_sequence` for deterministic
  frame-boundary captures. VICE 3.9 cannot stop mid-instruction, so exact raster
  cycle stops are instruction-granular, and the server frame counter advances
  only through deterministic frame operations.
- Snapshots are tied to machine/model/video standard/VICE version and checkpoint
  IDs may change after UNDUMP (they are re-armed where possible).
- `hot_reload` is experimental and cannot prove layout safety; address-moving
  reloads can crash and leave absolute breakpoints/watchpoints at stale
  addresses. `pal_ntsc_test` is experimental, cold-start only, and only compares
  behavior that is deterministic from boot.
- C64 is first-class. C128 has base VIC-II/SID support with raw VIC-IIe extras
  and an unmodelled MMU; VIC-20, PET and Plus4 have explicit unsupported
  responses for VIC-II/SID tools.
- The text-monitor sidecar may be unavailable (for example on another VICE
  build); text-backed tools then return capability errors. `snapshot_load` still
  succeeds with the stopwatch-unavailable warning (cycles 0, raster position from
  registers) when timing cannot be read, or the old-epoch warning only when
  `stopwatch reset` fails while queries still work. `hot_reload` still writes the
  payload but warns and leaves the PC unchanged when it cannot apply an entry
  label via `r pc=<addr>`.
- Artifact capture history is pruned at 500 files/200 MB across `frames/` and
  `diffs/`; snapshots and audio are not auto-deleted. `pal_ntsc_test` and
  `sid_audio_record` own short-lived internal VICE processes and do not add
  concurrent MCP sessions.
