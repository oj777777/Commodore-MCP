# Commodore Studio MCP — user manual

This manual explains how to install, configure and use `commodore-studio-mcp`,
the headless Model Context Protocol server for Commodore Studio. It is written
to be followed start to finish on a fresh machine.

If you only want the short version, see `README.md`. This document adds the
step-by-step walkthrough, a complete tool reference, worked recipes and a
troubleshooting table.

---

## 1. What it is

`commodore-studio-mcp` exposes a Commodore 8-bit project to any MCP client: an
AI assistant, an editor with MCP support, or your own script. The client can

- list and read files in a project, and (with permission) write them,
- assemble a 6502 project with 64tass or tokenise BASIC with petcat,
- start a program in VICE, halt at a label, set breakpoints, step, and read or
  write memory,
- capture the screen as a PNG or as text,
- type into the emulated keyboard.

One server process serves one project directory and one emulator session. It
speaks newline-delimited JSON-RPC 2.0 over stdin/stdout, so it works with every
client that supports stdio MCP servers.

Supported machines: `c64` (default), `c128`, `vic20`, `pet`, `plus4`.
Supported assemblers: 64tass. BASIC is tokenised with petcat.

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

`--help` lists every flag, including `--project` and the permission switches.
If `npm link` is not desirable, run the server as `node /path/to/Commodore-MCP/dist/main.js`
and use that command line in your client configuration instead.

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
installer entirely.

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
| `--project-write` | `file_write` | let the assistant edit sources |
| `--emulator-control` | build, run, start, stop, step, breakpoints, `type_text` | drive a program |
| `--full` | read + write + emulator control + `memory_write` | full agent loop |

Flags are additive unless `--read-only` appears after them, which resets the
set. For example `--project-write --full` is the same as `--full`.

Tools that need a permission you did not grant are neither listed nor callable.
A refused call returns the sentence
`Tool "run" needs the emulator-control permission. Start the server with --emulator-control.`

### Other flags

| Flag | Meaning |
| --- | --- |
| `--project <dir>` | Project to serve. Required for `serve`; opened at startup |
| `--entry <file>` | Build this file instead of the resolved default |
| `--machine <id>` | Override the machine from the project file |
| `--toolchain <dir>` | Use a specific toolchain tree |
| `--headless` | Hide the emulator window (Linux/macOS) |
| `--windowed` | Force a visible window |
| `--verbose` | Diagnostics on stderr |
| `--version`, `--help` | Print and exit |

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
with the emulator state, `screen_text` returns the 25×40 text screen, and `stop`
returns the session to idle.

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

Every tool returns MCP `content` blocks. Structured results are JSON text.

| Tool | Permission | Arguments | Returns |
| --- | --- | --- | --- |
| `project_open` | read | `path` | `{ok,name,machine,toolchain,dir}` |
| `project_list` | read | — | `{entries:[{name,path,isDir}]}` (project-relative, depth ≤4, ≤500 files) |
| `file_read` | read | `path` | `{path,content}` — text only, ≤1 MiB |
| `file_write` | write | `path`, `content` | `{ok,path,bytes}` |
| `search_docs` | read | `query` | `{results:[{title,text}]}` — max 5 |
| `build` | read | — | `{ok,problems,prg?}` |
| `run` | emulator-control | — | `{ok,state,problems,prg?}` |
| `start` | emulator-control | — | `{ok,state,problems,prg?,entry?,pc?,error?}` — halted at entry |
| `stop` | emulator-control | — | `{ok,state}` |
| `breakpoint` | emulator-control | `action` (`add`\|`remove`\|`list`), `address?`, `id?` | `{ok,breakpoints}` |
| `run_until` | emulator-control | `address?`, `timeoutMs?` | `{reason,pc,registers,elapsedMs}` |
| `step` | emulator-control | `count?` (1–1000), `over?` | `{state,registers}` |
| `registers` | read | — | `{pc,a,x,y,sp,flags,lin,cyc,raw}` |
| `memory_read` | read | `start`, `end`, `io?` | `{start,end,bytes,hex}` — ≤4096 bytes |
| `memory_write` | emulator-write | `start`, `bytes` (array or hex string) | `{ok,written}` — 1–4096 bytes |
| `disassemble` | read | `address?`, `count?` (1–64) | `{lines:[{addr,bytes,text}]}` |
| `screenshot` | read | — | PNG image block, 320×200 |
| `screen_text` | read | — | `{text,rows,cols,base}` |
| `type_text` | emulator-control | `text` (1–1000 chars) | `{ok,bytes}` — PETSCII byte count |

`run_until` returns `reason` = `breakpoint`, `stopped` or `timeout`. `elapsedMs`
is wall-clock time.

Permissions in the result column follow the flag table in §6: `emulator-write`
requires `--full`.

### Behaviour worth knowing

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
  the CPU.
- `type_text` writes at most 255 PETSCII bytes per keyboard feed and chunks
  longer text automatically. CRLF is normalised to LF.
- `type_text` types into the KERNAL keyboard buffer, which is what BASIC, the
  editor and any program using `GETIN`/`CHRIN` read. It does **not** press keys
  for programs that scan the keyboard matrix (`$dc00`/`$dc01`) or poll the
  joystick ports — many games do exactly that, so `type_text` cannot press
  "fire" or move a sprite in them. VICE's binary monitor exposes no
  matrix-level or joystick input, so that limitation cannot be worked around
  from the server.
- `screenshot` captures the emulator's framebuffer at the moment it is called.
  Right after `run` the machine is still booting or the program is still
  drawing, so take it after a short wait (typically 1–6 s depending on the
  program) or poll `screen_text` until the expected text appears.
- `file_write` refuses paths inside `.git` (including via a symlink) and can
  create parent directories inside the project.
- File paths are always confined to the project; `../` and absolute paths
  outside it are refused.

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

### 11.4 Patch memory (needs `--full`)

```text
memory_write { "start": 53280, "bytes": "00" }   -> black border
screenshot   {}
```

---

## 12. Security model

- Read-only by default; the flags you pass are the whole permission set.
- Every path is resolved inside the project, with symlink resolution, so a
  link cannot be used to reach outside it.
- Writes inside `.git` are refused.
- File reads are capped at 1 MiB and must be valid UTF-8.
- The server starts no network listener and makes no outbound requests except
  `toolchain install`.
- Tool errors are returned as data (`isError: true`), never by exiting.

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
| `No VICE session is running. Call run first.` | `registers`, memory, disassembly, screenshots and `type_text` need a session. |
| `The emulator is not stopped.` | `run_until` and `step` need a halted CPU; wait for a breakpoint or call `stop` then `start`. |
| `VICE could not start headless on this build.` | The build lacks a headless UI. Use `--windowed` on a machine with a display, or install the current toolchain. |
| Nothing appears on screen / screenshots are black | The program was built but `run` was not called, or the CPU is halted on a breakpoint. |
| A screenshot shows a half-drawn or garbled frame | It was taken while the machine was still booting or the program was mid-redraw. Wait a moment (or poll `screen_text`) and take it again. |
| `type_text` has no effect in a game | The game reads the keyboard matrix or joystick directly, not the KERNAL buffer. Matrix/joystick injection is not available over the binary monitor. |
| A tool call never returns | `run_until` without a reachable address waits 10 s by default; pass `timeoutMs`. The client can send `notifications/cancelled` with the request id. |
| Client shows no tools | Wrong `command`/`args`, or the server failed to start. Run the same command in a terminal and check stderr. |
| `Server not initialized.` | The client skipped `initialize`; every client does this automatically. |

Enable `--verbose` first when diagnosing anything: startup logs the resolved
toolchain, the ROM install result and the tool count on stderr.

---

## 14. Limitations

- One project and one emulator per process. Run a second server for a second
  project.
- stdio transport only; no HTTP/SSE endpoint.
- 64tass only; KickAssembler and ACME are not exposed by the MCP server.
- Asset editors (sprite, charset, char-map, SID) are desktop-application
  features; the server works on the files they produce.
- Windows `--headless` parses but reports `headless: false`; the emulator opens
  a window.
- `screen_text` decodes text glyphs; graphics characters show as their text
  equivalents.
- No matrix-level keyboard or joystick input: `type_text` reaches the KERNAL
  buffer only, so input-driven games cannot be played or driven through the
  server.
- Screenshots are instantaneous, not synchronized with drawing: give the
  program time to finish its frame before capturing.
