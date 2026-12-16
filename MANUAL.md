# Commodore Studio MCP — user manual

This manual explains how to install, configure and use `commodore-studio-mcp`,
the headless Model Context Protocol server for Commodore Studio. It is written
to be followed start to finish on a fresh machine.

If you only want the short version, see `README.md`. This document adds the
step-by-step walkthrough, a complete reference for all 55 tools, worked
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

Version 3.0.0 ships **55 tools**: the original 19 version 1 tools, 26 version 2
tools and 10 version 3 testing and analysis tools. One server process serves one
project directory and one serialised emulator session. It speaks
newline-delimited JSON-RPC 2.0 over stdin/stdout, so it works with every client
that supports stdio MCP servers.

Supported machines: `c64` (default), `c128`, `vic20`, `pet`, `plus4`.
Supported assemblers: 64tass. BASIC is tokenised with petcat.

C64 is first-class. C128 supports the shared VIC-II/SID register model, with
VIC-IIe extras reported raw and only a basic 40-column memory map (MMU banking
is marked unsupported). VIC-20, PET and Plus4 work for project/build/run/file
tools, but VIC-II/SID-specific tools return explicit unsupported results or
capability errors instead of guessing.

---

## 2. Requirements

| Requirement  | Details                                                 |
| ------------ | ------------------------------------------------------- |
| Node.js      | 22.22.2 or newer (`node --version`)                     |
| Platform     | Linux x64 for the automatic toolchain download (see §4) |
| Project file | Every project needs `commodore-studio.json` at its root |
| Client       | Any MCP client that launches stdio servers              |

The server itself is not published to npm. Install it from a checkout or build
a local tarball with `npm pack`.

---

## 3. Install

```bash
git clone https://github.com/oj777777/Commodore-MCP.git
cd Commodore-MCP
npm ci
npm run build
npm link          # puts `commodore-studio-mcp` on your PATH
```

The package is not published to npm. To build and install a local tarball
instead of linking:

```bash
npm pack
npm install -g ./commodore-studio-mcp-*.tgz
```

Check the install:

```bash
commodore-studio-mcp --version
# 3.0.0

commodore-studio-mcp --help
```

`--help` lists every flag, including `--project`, the permission switches
(`--read-only`, `--project-write`, `--agent`, `--emulator-control`, `--full`)
and `--artifact-dir`, plus the `init` flags below. If `npm link` is not
desirable, run the server as `node /path/to/Commodore-MCP/dist/main.js` and use
that command line in your client configuration instead. The npm package is not
published, so do not rely on an npx invocation until it is.

Quick start from a checkout (or anywhere after `npm link`/local tarball install):

```bash
commodore-studio-mcp init ~/projects/hello-c64 --yes --smoke
commodore-studio-mcp doctor --project ~/projects/hello-c64
commodore-studio-mcp --project ~/projects/hello-c64 --full
```

`init` checks Node.js, the platform and writable home/cache directories,
inspects or scaffolds the project, verifies the toolchain and ROM data, and
prints the exact next steps plus an MCP client configuration. It never writes a
client config file unless you pass `--write-client-config`.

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
installer entirely. Version 3.0.0 tools are tested against VICE 3.9.

---

## 5. Quick start: `init`, `doctor` and preparing a project

Run `init` against a new or existing directory:

```bash
commodore-studio-mcp init [dir] [options]
```

| Flag                                     | Meaning                                                                                                                        |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `--dir <dir>` / positional `[dir]`       | Target directory (default `.`); pass only one of positional or `--dir`.                                                        |
| `--yes` / `-y`                           | Non-interactive: accept safe defaults and never prompt. Required when stdin is not a TTY.                                      |
| `--machine <id>`                         | `c64` default, or `c128`, `vic20`, `pet`, `plus4` for a new scaffold.                                                          |
| `--entry <file>`                         | Adopt an existing confined `.asm`/`.bas` source file instead of `main.asm`/`main.bas`.                                         |
| `--toolchain auto\|path\|download`       | Dependency strategy (default `auto`). `path` and `--no-install` detect local toolchains only and never download.               |
| `--client opencode\|claude\|codex\|none` | Print a client-specific config snippet (default `none`; the generic MCP config is always printed).                             |
| `--write-client-config [path]`           | Opt-in only: merge/write an explicit absolute client config path (or the selected client's default path). Requires `--client`. |
| `--no-install`                           | Detect only; skip toolchain downloads.                                                                                         |
| `--force`                                | Explicitly overwrite an existing generated `main.asm` and/or `commodore-studio.json` (and a conflicting client server entry).  |
| `--smoke`                                | Build, start a temporary headless VICE, verify binary monitor `VICE_INFO`, stop it, and report timing/warnings.                |
| `--json`                                 | Print a stable machine-readable plan/result JSON object on stdout; diagnostics stay on stderr.                                 |

Options accepted by other commands (`--project` and `--artifact-dir` for
`serve`/`doctor`; `--headless`, `--windowed`, `--verbose` and the permission
switches for `serve`) are rejected for `init` rather than silently ignored;
pass the target directory positionally or with `--dir <dir>`.

What `init` does:

1. **Host checks.** Requires Node.js `>=22.22.2`, supports `linux`, `darwin`
   and `win32` on `x64`/`arm64`, and checks that the home and cache directories
   are writable before any project write. In a non-TTY without `--yes` it exits
   nonzero with remediation instead of blocking on a prompt. In an interactive
   terminal it asks for confirmation before writing project files.
2. **Project inspection.** An existing valid `commodore-studio.json` is
   adopted without rewriting it. Existing `main.asm` or `main.bas` is detected
   (a load-address stub can identify the machine as a best-effort hint), and an
   existing single `.asm`/`.bas` file is adopted; multiple candidates require
   `--entry`. A new or empty directory gets a deterministic minimal scaffold:
   `commodore-studio.json` (`schemaVersion: 1`, `name`, `machine`, `toolchain`)
   and `main.asm` with a BASIC `SYS` stub for the chosen machine. Existing user
   files are never overwritten unless `--force` is given. `--entry` must name an
   existing confined regular `.asm`/`.bas` file: symlinked files or symlinked
   path components are rejected, and auto-detection uses `lstat` so symlinked
   `main.asm`/`main.bas` or single top-level sources are never followed. Config
   writes are atomic.
3. **Toolchain verification.** Uses the existing precedence
   (`COMMODORE_STUDIO_TOOLCHAIN`, per-user cache, checkout `vendor/tools`,
   then `PATH`) and verifies `x64sc` version `>=3.6` (3.9 recommended),
   `64tass`, `petcat` for BASIC entries, and VICE ROM data (installing bundled
   ROM data into the standard VICE data directory when needed). When no local
   toolchain exists and downloads are allowed, `auto`/`download` use the
   existing pinned `toolchain install` path, including its published SHA-256
   checksum verification; unsupported platforms get actionable guidance with no
   stack trace. `path` and `--no-install` never download.
4. **Build and smoke.** `build/` is only created when building. With `--smoke`,
   `init` builds the entry, spawns a temporary headless VICE, checks the binary
   monitor (`PING` and `VICE_INFO`), always stops the child in `finally`, removes
   its temporary directory, and reports build/smoke durations and warnings. A
   failed build never starts VICE; a failed smoke never leaks the child. During
   `init` (including `--smoke`), temporary `SIGINT`/`SIGTERM` handlers terminate
   any temporary VICE child with bounded SIGTERM/SIGKILL escalation, remove the
   temporary directory, restore the handlers and re-raise the signal for a
   nonzero exit; normal completion removes the handlers, and `serve` is
   unaffected.
5. **Next steps and MCP config.** Human output lists the project, machine,
   entry, toolchain, actions, warnings, exact next commands and the MCP config
   JSON (`command`, `--project`, `--full`, with a note to use scoped permission
   flags instead when desired). `--client` adds an opencode, Claude or Codex
   snippet. Client config files are never written by default.
6. **Opt-in client config write.** `--write-client-config [path]` requires a
   client other than `none`. The path must be absolute, outside the project
   directory after canonicalizing symlinks (symlinked targets or path
   components are rejected), not a directory or unsupported file type, and an
   existing file must be valid UTF-8 JSON (or valid TOML for a `.toml` Codex
   config). Existing JSON files are read as raw bytes and strictly decoded as
   UTF-8 before parsing; malformed JSON or invalid UTF-8 (including encoded
   surrogates, overlong encodings and truncated or lone continuation bytes) is
   rejected untouched with an actionable `not valid JSON (not valid UTF-8)`
   error and no backup, and `--force` does not bypass validation. Existing
   `.toml` files are read as raw bytes, strictly decoded as UTF-8 and
   validated before any backup or mutation: malformed TOML (including invalid
   UTF-8, duplicate keys/tables, dotted-key/header table redefinitions that
   violate TOML table-definition rules, invalid date/time values such as leap
   seconds or year 0000, bad escapes or values, and prohibited raw control
   characters in comments or strings) is rejected untouched with an actionable
   error and no backup. The built-in strict TOML 1.0 subset validator supports
   comments, bare/quoted keys, dotted keys, `[table]`/`[[array-table]]` headers
   (including dotted keys scoped independently within each array-table
   element), basic/literal/multiline strings, numbers, booleans, dates/times,
   arrays and inline tables, including implicit super-tables and immutable
   inline tables. A
   `commodore-studio` server is detected in any standard representation
   (`[mcp_servers.commodore-studio]` with bare or quoted keys, inline entries
   under `[mcp_servers]`, dotted keys, or a root inline
   `mcp_servers = { ... }` table), and replaced with valid TOML while
   preserving unrelated comments, keys and sections. Unrelated keys and
   unrelated server entries are preserved. Adding the `commodore-studio` entry
   to a valid existing config is merged; replacing a different existing
   `commodore-studio` entry requires `--force`. Every changed existing file is
   backed up to `<path>.bak` first, then written atomically. Without a path the
   defaults are `$XDG_CONFIG_HOME/opencode/opencode.json` or
   `~/.config/opencode/opencode.json` (opencode), `~/.claude.json` (Claude), and
   `~/.codex/config.toml` (Codex).
7. **Exit codes and JSON.** Validation/toolchain/build/smoke/client-config
   failures exit `1` with one actionable sentence on stderr; success exits `0`.
   With `--json`, stdout contains only the JSON result (or
   `{schemaVersion:1,command:"init",ok:false,error}` on failure) and warnings,
   diagnostics and errors go to stderr. CLI parse failures for `init ... --json`
   (unknown flags/machines, missing values, flags rejected for the command) also emit that
   same JSON failure object on stdout, diagnostics on stderr, and exit `1`;
   non-init commands keep plain stderr parse errors.

`--smoke` is a real VICE check: it needs a working headless VICE and ROM data,
which is why local unit tests inject fakes and gate the real-VICE smoke test.

### Diagnostics: `doctor`

`doctor` diagnoses an existing project and host without modifying project
source, project config, client config or global state:

```bash
commodore-studio-mcp doctor --project ~/projects/hello-c64
commodore-studio-mcp doctor --project ~/projects/hello-c64 --smoke --json
```

| Flag                   | Meaning                                                                                                                                                                                                         |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--project <dir>`      | Project directory to inspect (default: the current working directory).                                                                                                                                          |
| `--machine <id>`       | Override the project machine for checks: `c64`, `c128`, `vic20`, `pet`, `plus4`.                                                                                                                                |
| `--entry <file>`       | Override the entry source checked and used by `--smoke` (confined project-relative `.asm`/`.bas`).                                                                                                              |
| `--toolchain <dir>`    | Toolchain root containing `vice/bin` and `64tass` (same precedence as serve: flag, `COMMODORE_STUDIO_TOOLCHAIN`, cache, checkout vendor, PATH).                                                                 |
| `--artifact-dir <dir>` | Artifact root to inspect (default: `~/.cache/commodore-studio-mcp/<project-hash>/`, matching the server).                                                                                                       |
| `--smoke`              | Build a temporary copy and run a temporary headless VICE handshake plus `cycle_count`, then stop VICE and clean up.                                                                                             |
| `--check-download`     | Explicit opt-in network check: fetch the pinned toolchain release's published `.sha256` metadata only and verify it is reachable and contains a digest (the archive itself is not downloaded or hash-verified). |
| `--json`               | Print only a stable machine-readable diagnostics summary on stdout; diagnostics stay on stderr.                                                                                                                 |

Init-only flags (`--dir`, `--yes`/`-y`, `--no-install`, `--force`, `--client`,
`--write-client-config`) and serve-only flags (`--headless`, `--windowed`,
`--verbose` and the permission switches) are rejected by `doctor` with
actionable guidance instead of being ignored. `--toolchain` for `doctor` takes a
directory, not an `init` download strategy.

Fixed check IDs in output order:

- `node`: Node.js `>=22.22.2`; older versions fail with upgrade remediation.
- `platform`: supported Linux, macOS or Windows on x64/arm64; unsupported OS or
  architecture fails with guidance (Windows is supported with a local toolchain
  and windowed VICE).
- `version`: locates the verified installed MCP package root from the module or
  executable location (a standalone `package.json` named `commodore-studio-mcp`
  with `VERSION`/`version.ts`, or a monorepo with `src/mcp/MCP_VERSION` and
  `src/mcp/version.ts`) and checks consistency across `VERSION`/`MCP_VERSION`,
  `src/mcp/version.ts`, `package.json`/`package-lock.json` and built
  `dist/mcp/version.js` when present. A user project's own `VERSION` file is
  not treated as MCP metadata. Drift fails with
  `scripts/sync-version.mjs --write` remediation; the desktop monorepo package
  version is intentionally not treated as the MCP version.
- `vice`: locates the machine-specific emulator binary (`c64` → `x64sc`,
  `c128` → `x128`, `vic20` → `xvic`, `pet` → `xpet`, `plus4` → `xplus4`) in
  precedence order: `COMMODORE_STUDIO_VICE_PATH` (an exact emulator path or
  directory; invalid overrides fail with remediation), then `--toolchain`,
  `COMMODORE_STUDIO_TOOLCHAIN`, cache, checkout vendor and `PATH`. Missing
  binaries fail with machine-specific install/`--toolchain` remediation and
  never fall back to `x64sc`.
- `vice-version`: parses the located machine binary's `--version`; `<3.6` fails,
  `3.6`–`3.8` warns and recommends 3.9 (the CI/test pin), `>=3.9` passes;
  unparseable output fails.
- `vice-monitor`: starts a short temporary headless VICE for the effective
  machine, confirms the binary monitor `PING` and `VICE_INFO`, and always
  terminates the child; failure or timeout fails with remediation. Child HOME
  and XDG config/cache/data/state directories live in a temporary tree under
  the cache `tmp/` path (never the user's real HOME/XDG state); ROM data is
  supplied through an explicit `-directory` argument.
- `roms`: checks VICE ROM data for the required machine in the VICE user data
  directory or the resolved toolchain's bundled share tree. Doctor never copies
  or downloads ROMs silently; missing ROMs fail with an `init`/toolchain
  remediation.
- `display`: validates headless viability. Linux/macOS report `ok` (using the
  detected display, or console/SDL dummy mode when no display is set); Windows
  warns that VICE runs windowed; unsupported platforms fail.
- `64tass`: locates `64tass` (`COMMODORE_STUDIO_64TASS_PATH` first, then the
  toolchain/PATH precedence) and verifies `--version`; missing, invalid
  overrides or silent tools fail with install/toolchain remediation.
- `petcat`: locates `petcat` (`COMMODORE_STUDIO_PETCAT_PATH` first, then a
  VICE sibling, toolchain/PATH); an explicitly set but unusable override fails
  (or warns for optional assembly projects) with the variable and value named
  instead of falling back to sibling/PATH copies. Missing `petcat` fails when
  the resolved/overridden entry is BASIC (`.bas`), warns when optional for an
  assembly project, and ships with VICE.
- `config`: validates `commodore-studio.json` as schemaVersion 1 via the
  project config loader, including `toolchain: "64tass"`; missing, malformed,
  invalid or unsupported configs fail without mutation and recommend `init` or
  a fix.
- `entry`: validates the configured/overridden/auto-detected entry exists, is
  a confined regular `.asm`/`.bas` file (symlinked files/components rejected),
  and resolves ambiguity with `--entry`.
- `artifact-root`: verifies the artifact root is outside the project and
  writable using a temporary probe file that is removed in a `finally` block;
  newly created empty directories are removed again while pre-existing user
  directories are left in place. Reports file/capture counts, sizes, free space
  when available, and warns when capture files exceed prune thresholds (500
  files or 200 MB in `frames/`/`diffs/`) or the root is large.

With `--smoke`, two additive checks run after the default checks:

- `smoke-build`: copies regular project files to a temporary directory under
  the cache `tmp/` path and builds there with the resolved toolchain paths.
  `.git`, `build` and `node_modules` are excluded **only at the project root**
  (nested directories with those names are copied), and **all symlinks are
  skipped at every level**. A project with a valid symlinked include directory
  can build normally but fail staged smoke with missing includes, so verify
  such projects manually. Nothing is written into the project directory and no
  `build/` is created there. The staged build is bounded by a timeout;
  64tass/petcat run in a dedicated process group whose `SIGTERM`/`SIGKILL`
  escalation covers the whole group and descendant processes on timeout or
  `SIGINT`/`SIGTERM`, even if the direct compiler child exits early or a
  descendant ignores `SIGTERM`. Build failures report the compiler diagnostic
  (paths normalized relative to the staging tree) and remediation; a timeout
  fails as `smoke-build` with an actionable message.
- `smoke-handshake`: starts a temporary headless VICE for the effective machine
  from the temporary PRG, with isolated temporary HOME/XDG child directories
  and an explicit ROM `.directory`, verifies the binary monitor and
  `VICE_INFO`, calls the existing `cycle_count` primitive
  (`ViceControl.timing`) and stops VICE cleanly. If the text monitor sidecar is
  unavailable, the handshake still succeeds with a warning and binary-monitor
  register fallback (showing that `cycle_count` itself was unavailable). If
  `smoke-build` fails, `smoke-handshake` is reported as a `warn` "skipped"
  check; both IDs stay present. Temporary VICE children and temp directories
  (including newly created empty cache parent directories) are cleaned up in
  `finally`, on timeout and on `SIGINT`/`SIGTERM`, including bounded
  `SIGTERM`/`SIGKILL` escalation.

With `--check-download` only, an additional `download` check fetches the
pinned toolchain release's `.sha256` metadata for this platform/arch and reports
whether the checksum file is reachable and contains a 64-hex SHA-256 digest. It
checks release metadata reachability/format only: it does not download the
archive and does not verify the archive's digest against that metadata. This is
the only `doctor` code path that uses the network; default runs and `--smoke`
make no network requests and unit tests inject fakes.

Every check has the shape
`{id, status: "ok"|"warn"|"fail", message, remediation, details?}`.
`remediation` is an actionable string (empty for `ok`). `--json` emits only:

```json
{
  "schemaVersion": 1,
  "command": "doctor",
  "ok": true,
  "version": "3.0.0",
  "platform": "linux/x64",
  "checks": [
    {
      "id": "node",
      "status": "ok",
      "message": "Node.js 22.23.0 is supported (requires >= 22.22.2).",
      "remediation": "",
      "details": { "found": "22.23.0", "required": "22.22.2" }
    }
  ],
  "timestamp": "2026-12-15T12:00:00.000Z"
}
```

`ok` is `true` when no check has status `fail` (warnings are allowed). Exit code
is `0` for `ok`/warn-only reports and `1` for any `fail`. JSON mode writes
warnings/failure diagnostics to stderr while stdout stays parseable JSON; human
mode lists every check's status, message, remediation, details and a summary.
Argument/parse failures for `doctor ... --json` emit
`{schemaVersion: 1, command: "doctor", ok: false, error}` on stdout, the same
message on stderr, and exit `1` (mirroring `init`); non-JSON parse failures stay
plain stderr errors. The `version` summary field is the generated
`SERVER_VERSION`.

### Project format and entry resolution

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
the MCP package ships no sample of its own (use `init` above to scaffold one).
Otherwise copy any existing Commodore Studio project, or create the two files
by hand:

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
candidates exist and none is `main.asm`, pass `--entry`. Entry files and path
components must be regular confined files inside the real project directory;
symlinked entries are rejected rather than followed by either `--entry` or
auto-detection.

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

| Flag                      | Grants                                                                                                                                                                                                  | Typical use                                      |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| _(none)_ or `--read-only` | read tools only                                                                                                                                                                                         | review, build-only, CI inspection                |
| `--project-write`         | `file_write`, project snapshot/tool project exports                                                                                                                                                     | let the assistant edit sources                   |
| `--emulator-control`      | run, start, stop, step, breakpoints, watchpoints, snapshots save, timing/frame/raster control, CPU profiling (`cpu_profile`), `type_text`, `joystick_input`, capture sequences, wait/PAL-NTSC workflows | drive and inspect a program                      |
| `--full`                  | read + write + emulator-control + emulator-write                                                                                                                                                        | full agent loop                                  |
| `--agent`                 | read + emulator-control + emulator-write, **never** write                                                                                                                                               | agent debugging convenience without source edits |

`emulator-write` permission covers `memory_write`, `snapshot_load`,
`sid_audio_record` and `hot_reload`. It is granted by `--full` or `--agent`.
The `input_replay` tool has static `read` permission and re-checks permissions
per action: `record_start`, `record_stop`, `play` and `verify` require
`emulator-control`, `delete` and project export require `write`, `list` is
read-only, and replaying a snapshot-origin replay requires `emulator-write` to
restore the snapshot.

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

| Flag                   | Meaning                                                   |
| ---------------------- | --------------------------------------------------------- |
| `--project <dir>`      | Project to serve. Required for `serve`; opened at startup |
| `--entry <file>`       | Build this file instead of the resolved default           |
| `--machine <id>`       | Override the machine from the project file                |
| `--toolchain <dir>`    | Use a specific toolchain tree                             |
| `--artifact-dir <dir>` | Replace the artifact root (see below)                     |
| `--headless`           | Hide the emulator window (Linux/macOS)                    |
| `--windowed`           | Force a visible window                                    |
| `--verbose`            | Diagnostics on stderr                                     |
| `--version`, `--help`  | Print and exit                                            |

### Artifact storage

Tools write snapshots, audio, frame captures and diff images to a server-managed
artifact store. The default root is

```text
~/.cache/commodore-studio-mcp/<project-hash>/
  snapshots/
  audio/
  frames/
  diffs/
  builds/
  replays/
  reports/
  benchmarks/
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
  files or 200 MB; `snapshots/`, `audio/` and `replays/` are never automatically
  deleted.
- Snapshot manifests and capture manifests are JSON with schema/version 1.
- Replays are stored as `replays/<id>.json` with mode `0600`, written atomically
  to a fresh flattened id; a colliding id is suffixed (`-2`, `-3`, …) rather
  than overwriting an existing replay. Replay ids and names reject traversal,
  separators, NUL bytes and control characters; symlinked replay or snapshot
  paths are rejected, and project replay exports require `write` and are
  confined to the project directory without overwriting existing files.
- Visual regression baselines are project files at `tests/visual/<name>.png` and
  `tests/visual/<name>.json` (not in the artifact cache): `approve`/`delete`
  require `write` (`--project-write`), writes use mode `0600` files (new
  directories mode `0700`), names/paths are confined without symlinks, and
  `compare` never modifies baselines. Highlighted diff images still go to the
  artifact cache `diffs/`; see §9.20.
- Performance baselines are stored under `benchmarks/` as `<name>.json` plus a
  pinned immutable PRG copy `<name>-<buildId>.prg`; `save_baseline` writes both
  atomically with mode `0600` and refuses overwrite, `compare` verifies the
  pinned SHA-256 before executing it, and `delete` requires `write`. Performance
  JSON reports are cache-only under `reports/` for `includeReport`, while
  `exportPath` requires `write`; see §9.21.
- Test reports are bundles under `reports/<runId>/` containing `report.html`,
  `report.json` and `assets/` (mode `0600` files, `0700` directories), written
  by staging a temporary directory and atomically renaming it; active runs live
  only in memory and an unfinished run is never persisted. The HTML is
  self-contained with a strict CSP, no JavaScript and no external resources;
  PNG evidence is inlined as data URIs only while under `maxArtifactBytes`
  (default 25 MiB, maximum 100 MiB) and otherwise referenced with an omission
  warning. `finish`/`generate` prune only old `test_report` bundles under
  `reports/` (default latest 20 and 30 days, overridable per call); baselines,
  replays, benchmarks, builds and unknown report files are never touched.
  `exportPath` copies the bundle into a project directory and requires `write`
  (`--project-write`); cache-only report writes need only the static `read`
  permission. See §9.22.

---

## 7. Connect a client

### Generic configuration

Most clients accept a block like this:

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
`tools/list` advertises all 55 tools; a smaller permission set advertises only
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
remaining metadata. This release exposes 55 tools: 19 version 1 tools, 26
version 2 tools and 10 version 3 testing and analysis tools.

### 9.1 Version 1 tools (19)

| Tool           | Permission       | Arguments                                           | Returns / purpose                                                                                                   |
| -------------- | ---------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `project_open` | read             | `path`                                              | `{ok,name,machine,toolchain,dir}` — open another project directory                                                  |
| `project_list` | read             | —                                                   | `{entries:[{name,path,isDir}]}` (project-relative, depth ≤4, ≤500 files)                                            |
| `file_read`    | read             | `path`                                              | `{path,content}` — text only, ≤1 MiB                                                                                |
| `file_write`   | write            | `path`, `content`                                   | `{ok,path,bytes}` — edit a project file                                                                             |
| `search_docs`  | read             | `query`                                             | `{results:[{title,text}]}` — bundled docs, max 5                                                                    |
| `build`        | read             | —                                                   | `{ok,problems,prg?,build?}` — build with 64tass or petcat; `build` is the immutable `BuildIdentity`                 |
| `run`          | emulator-control | —                                                   | `{ok,state,problems,prg?,build?}` — rebuild and run from scratch, reporting the verified running build              |
| `start`        | emulator-control | —                                                   | `{ok,state,problems,prg?,build?,entry?,pc?,error?}` — halted at entry with the verified build identity              |
| `stop`         | emulator-control | —                                                   | `{ok,state}` — end the VICE session                                                                                 |
| `breakpoint`   | emulator-control | `action` (`add`/`remove`/`list`), `address?`, `id?` | `{ok,breakpoints}` — manage execution breakpoints                                                                   |
| `run_until`    | emulator-control | `address?`, `timeoutMs?`                            | `{reason,pc,registers,elapsedMs}` — run until address or timeout                                                    |
| `step`         | emulator-control | `count?` (1–1000), `over?`                          | `{state,registers}` — step instructions                                                                             |
| `registers`    | read             | —                                                   | `{pc,a,x,y,sp,flags,lin,cyc,raw}` — CPU registers and raster position                                               |
| `memory_read`  | read             | `start`, `end`, `io?`                               | `{start,end,bytes,hex}` — ≤4096 bytes                                                                               |
| `memory_write` | emulator-write   | `start`, `bytes` (array or hex string)              | `{ok,written}` — 1–4096 bytes                                                                                       |
| `disassemble`  | read             | `address?`, `count?` (1–64)                         | `{lines:[{addr,bytes,text}]}`                                                                                       |
| `screenshot`   | read             | —                                                   | PNG image block, 320×200 instantaneous capture                                                                      |
| `screen_text`  | read             | —                                                   | `{text,rows,cols,base}` — decoded machine text screen (`rows`×`cols`: 25×40 on C64/C128/PET/Plus4, 23×22 on VIC-20) |
| `type_text`    | emulator-control | `text` (1–1000 chars)                               | `{ok,bytes}` — PETSCII keyboard feed                                                                                |

`run_until` returns `reason` = `breakpoint`, `stopped` or `timeout`. `elapsedMs`
is wall-clock time.

Permissions follow the flag table in §6. For example, `emulator-write` is
available with `--full` or `--agent`, and `emulator-control` with
`--emulator-control` or `--agent`.

### 9.2 Version 2 tools (26)

| Tool                  | Permission                                | Arguments                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Purpose / returns                                                                                                                                                                                                                                                                                                                                                                                               |
| --------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cycle_count`         | read                                      | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Report absolute stopwatch cycles, raster line/cycle, video standard, geometry, server frame and boundary                                                                                                                                                                                                                                                                                                        |
| `frame_advance`       | emulator-control                          | `count?` (0–1000, default 1), `boundaryLine?`, `align?`, `resume?`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Advance deterministic VIC-II frame boundaries; returns before/after positions, `framesAdvanced`, `cyclesDelta`, `cyclesPerFrame`; CPU stays stopped unless `resume: true`                                                                                                                                                                                                                                       |
| `raster_breakpoint`   | emulator-control                          | `line` (0–linesPerFrame-1), `cycle?`, `maxSteps?` (default 256, cap 1024)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Run to a raster line and optional instruction-granular cycle; returns `reached`, actual position, registers, cycles and steps; CPU stays stopped                                                                                                                                                                                                                                                                |
| `memory_watchpoint`   | emulator-control                          | `action` (`add`/`remove`/`list`/`wait`), `id?`, `start?`, `end?`, `kind?` (`read`/`write`/`access`), `condition?`, `temporary?`, `timeoutMs?` (1–300000, default 10000)                                                                                                                                                                                                                                                                                                                                                                                                                     | Grouped read/write/access watchpoints; `wait` returns hit details; add/remove/list leave CPU stopped; temporary groups are deleted after the first hit                                                                                                                                                                                                                                                          |
| `execution_trace`     | read                                      | `count?` (1–100, default 20)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Last executed instructions from the text monitor with registers, flags, cycles and nearest-symbol attribution; unparseable rows stay in `raw`                                                                                                                                                                                                                                                                   |
| `cpu_profile`         | emulator-control                          | `frames?` (1–1000, default 1), `perFrame?`, `top?` (1–500, default 50), `resume?`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Profile routines over aligned VIC-II frames with symbol attribution, self/total cycles and optional per-frame series (max 32 frames per-frame); CPU stays stopped unless `resume: true`                                                                                                                                                                                                                         |
| `snapshot_save`       | emulator-control                          | `name?` (≤115 chars), `path?`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Save atomic `.vsf` plus hashed JSON manifest under `snapshots/`, recording the verified `build` identity and `loadingMethod`; optional project export needs write permission; running machine stays running                                                                                                                                                                                                     |
| `snapshot_load`       | emulator-write                            | `name?` or `path?`, `force?`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Verify size/SHA-256, refuse machine/video/model or build mismatch unless `force` (legacy snapshots without a build warn and load), delete and re-arm known checkpoints, UNDUMP, reset timing epoch; CPU stays stopped                                                                                                                                                                                           |
| `screen_diff`         | read, plus emulator-control for `current` | `before`, `after` (capture ID/artifact path/project path/`current`), `threshold?` (0–255, default 0), `includeDiff?` (default true)                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Compare screenshots pixel by pixel; changed pixels/percent/bounding box/row counts; stores highlighted diff in `diffs/` and inlines it when ≤1 MiB                                                                                                                                                                                                                                                              |
| `symbol_lookup`       | read                                      | `query`, `mode?` (`auto`/`exact`/`prefix`/`contains`/`address`/`nearest`), `limit?` (default 20, cap 200)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Resolve names or addresses from the last successful build's symbols; returns matches and `nearest` with offsets                                                                                                                                                                                                                                                                                                 |
| `vic_state`           | read                                      | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Decode VIC-II mode, scroll, bank, screen/bitmap/charset addresses, colours, sprites, pointers, IRQ and collision state; C64/C128 only                                                                                                                                                                                                                                                                           |
| `sid_state`           | read                                      | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Decode SID model, clock, three voices, waveform/ADSR settings and filter state with approximate Hz/times; C64/C128 only                                                                                                                                                                                                                                                                                         |
| `memory_map`          | read                                      | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Report visible memory regions, CPU-port banking, overlaps and candidate free ranges; C64 full map, C128 basic 40-column map with banking warning, other machines unsupported                                                                                                                                                                                                                                    |
| `collision_state`     | read                                      | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Read latched sprite-sprite and sprite-background collisions as raw bytes and boolean matrices plus enabled sprites without clearing them                                                                                                                                                                                                                                                                        |
| `project_analyze`     | read                                      | `build?` (default false)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Summarise entry, toolchain, sources, assets, bytes, includes, last build (including `buildId`/`prgSha256` when known), PRG range, labels, problems and warnings; `build: true` runs the build pipeline first                                                                                                                                                                                                    |
| `screenshot_sequence` | emulator-control                          | `count` (1–300), `everyFrames?` (1–300, default 1), `includeImages?` (`none`/`first-last`/`all`, default `first-last`), `resume?`                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Deterministic frame-boundary PNG sequence stored in `frames/` with a manifest; inlines at most 8 sampled images; resumes only if the machine was running on entry                                                                                                                                                                                                                                               |
| `capture_region`      | read                                      | `x` (0–319), `y` (0–199), `width`, `height`, `scale?` (1–8, default 1)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Crop and scale a region of the 320×200 VIC-II display as an inline PNG with dimensions; C64/C128 only                                                                                                                                                                                                                                                                                                           |
| `joystick_input`      | emulator-control                          | `port?` (1/2, default 2), `action?` (`set`/`press`/`release`), `up?`, `down?`, `left?`, `right?`, `fire?`, `frames?` (1–600, required for `press`)                                                                                                                                                                                                                                                                                                                                                                                                                                          | Drive a joystick port's active-low CIA lines through VICE Joyport I/O simulation; apply, hold for frames (then neutralise) or release; returns logical mask and final position                                                                                                                                                                                                                                  |
| `sprite_viewer`       | read                                      | `sprite?` (0–7 or `all`, default `all`), `address?`, `bank?` (default `ram`), `scale?` (1–8, default 4)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Render one sprite or a contact sheet of enabled sprites as an inline PNG using live colours, flags and pointers; C64/C128 only                                                                                                                                                                                                                                                                                  |
| `charset_viewer`      | read                                      | `address?`, `source?` (`vic`/`ram`/`rom`, default `vic`), `bank?`, `compareTo?`, `scale?` (1–8, default 2)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Render the 256-glyph VIC charset as a 16×16 PNG with per-glyph hashes, duplicates, differing indices and optional similarity; C64/C128 only                                                                                                                                                                                                                                                                     |
| `sid_audio_record`    | emulator-write                            | `seconds?` (>0, ≤300), `frames?` (1–18000), `snapshot?`, `path?`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Record a SID performance to a finalised WAV through a temporary VICE process that exits via binary-monitor Quit; exactly one of `seconds`/`frames`; stores in `audio/` or exports `.wav` to the project with write permission                                                                                                                                                                                   |
| `hot_reload`          | emulator-write                            | `entry?` (`main`/`current`, default `main`), `resume?`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | **Experimental:** rebuild, verify and inject the running assembly program in place; refuses unsafe layouts or corrupt artifacts; reports `buildIdentity` and updates the running identity; CPU stopped unless `resume: true`                                                                                                                                                                                    |
| `pal_ntsc_test`       | emulator-control                          | `mode?` (`equal_frames`/`equal_time`/`equal_game_ticks`, default `equal_frames`), `frames?` (1–3600, default 50), `seconds?` (0.001–60) or `durationMs?` (integer 1–60000), `gameTicks?` (1–3600, required for `equal_game_ticks`), `tick?` (`pc` symbol/address or `memoryWrite` range/value/mask), `maxFrames?` (1–3600, default 1200), `includeImages?` (`none`/`first-last`/`all`), `compareMemory?` (≤16 ranges, each ≤4096 bytes), `source?` (`auto`/`running`/`last_build`/`build_id`, default `auto`), `buildId?` (required for `build_id`), `requireRunningMatch?` (default false) | **Experimental:** resolve one verified build target, run its immutable PRG in fresh PAL and NTSC sessions using `equal_frames`, `equal_time` or checkpoint-counted `equal_game_ticks`, and compare final results, timing, registers and memory; results include `mode`, `requested`, `timing`, `build`, `sourceResolved` and optional `primaryBuild`; one standard failure is reported without losing the other |
| `batch_execute`       | read (each step re-checked)               | `steps` (1–64 `{tool, arguments?}`), `continueOnError?` (default false)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Run allowlisted debugging tools sequentially with per-step permission and argument checks; collects at most 4 inline images; never escalates permissions                                                                                                                                                                                                                                                        |
| `wait_for_condition`  | emulator-control                          | `condition`, `timeoutMs?` (1–300000, default 10000), `resume?`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Wait for a memory, register, raster, frame or raw VICE expression condition under one overall deadline; reports the stop position and any foreign breakpoint; CPU stopped unless `resume: true`                                                                                                                                                                                                                 |
| `assert_memory`       | read                                      | `assertions` (1–64 `{address, expected, mask?, compare?}`), `stopOnFailure?` (default false)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Assert 1-byte or up-to-4096-byte sequences against main RAM; returns expected/actual raw hex bytes, pass/fail and first mismatch; reads through `withResume`                                                                                                                                                                                                                                                    |

### 9.2.1 Version 3 tools (10)

| Tool                     | Permission       | Arguments                                                                                                                                                                                                                                                                                       | Purpose / returns                                                                                                                                                                                                                   |
| ------------------------ | ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gameplay_test`          | emulator-control | `name?`, `scenario` (object or path), `target?` (`isolated`/`primary`), `source?`, `buildId?`, `snapshot?`, `maxFrames?`, `stopOnFailure?`, `resume?`, `includeImages?`, `includeImage?`, `reportName?`, `exportPath?`                                                                          | Run deterministic scenarios with waits, joystick, capture, assertions and measures plus bounded failure evidence; defaults to isolated temporary VICE; never batch-allowlisted (§9.23)                                              |
| `frame_budget`           | emulator-control | `frames?`, `warmupFrames?`, `marker?`, `markerPolicy?`, `budgetCycles?`, `reservedCycles?`, `boundaryLine?`, `perFrame?`, `includeWorstTrace?`, `target?` (`primary`/`isolated`), `resume?`                                                                                                     | Measure per-frame VIC-II work cycles between marker checkpoints, compare against geometry or explicit budgets and report overruns; never batch-allowlisted (§9.15)                                                                  |
| `input_replay`           | read             | `action` (`record_start`/`record_stop`/`list`/`play`/`verify`/`delete`), `id?`, `name?`, `snapshot?`, `maxFrames?`, `maxEvents?`, `exportPath?`, `target?`, `source?`, `buildId?`, `force?`, `allowDifferentBuild?`, `resume?`                                                                  | Record joystick input at frame boundaries and list, play, verify against checkpoints or delete stored replays; dynamic `emulator-control`, `emulator-write` and `write` checks per action; never batch-allowlisted (§9.14)          |
| `raster_heatmap`         | emulator-control | `frames?`, `stepLines?`, `lineRange?`, `sample?` (`auto`/`chis`/`pc`), `includeImage?`, `includeReport?`, `top?`, `target?` (`primary`/`isolated`), `resume?`                                                                                                                                   | Sample CPU activity across VIC-II raster lines with capability-honest `chis` or PC stops, coverage warnings, symbol attribution and DMA estimates plus optional deterministic PNG report; never batch-allowlisted (§9.16)           |
| `sprite_conflicts`       | emulator-control | `frames?`, `sampleEveryLines?`, `sprites?`, `includeCollisions?`, `resolvePixels?`, `includeImage?`, `includeReport?`, `target?` (`primary`/`isolated`), `resume?`                                                                                                                              | Analyze VIC-II sprite geometry, overlaps, duplicate pointers/data, visibility and multiplexer hazards with optional opt-in collision latches and deterministic PNG report; never batch-allowlisted (§9.17)                          |
| `sid_analyzer`           | emulator-control | `frames?`, `sampleMode?` (`frame`/`line`), `sampleEvery?`, `voices?` (`1`/`2`/`3`/`all`), `detectInterruptions?`, `includeAudio?`, `seconds?`, `path?`, `maxEvents?`, `target?`, `resume?`                                                                                                      | Analyze observed SID register-latch samples across frames or lines (gate/frequency/waveform/pulse/ADSR/filter/volume changes, retriggers, inferred interruptions) with optional WAV audio analysis; never batch-allowlisted (§9.18) |
| `visual_regression`      | read             | `action?` (`compare`/`approve`/`list`/`delete`), `name?`, `tolerance?`, `masks?`, `region?`, `after?`, `frames?`, `align?`, `force?`, `requireSameBuild?`, `includeDiff?`, `includeImage?`                                                                                                      | Compare live primary VIC-II captures with approved project baselines or approve, list and delete confined baseline PNG/manifest pairs; dynamic `emulator-control` and `write` checks; never batch-allowlisted (§9.20)               |
| `performance_regression` | emulator-control | `action?` (`compare`/`save_baseline`/`list`/`delete`), `name?`, `baseline?`, `candidate?`, `buildId?`, `scenario?`, `replay?`, `frames?`, `warmupFrames?`, `videoStandard?`, `model?`, `boundaryLine?`, `metrics?`, `thresholds?`, `allowViceVersionMismatch?`, `includeReport?`, `exportPath?` | Compare deterministic fresh-boot emulated performance against pinned workload baselines or save/list/delete benchmarks with thresholds and active reports; dynamic `write` checks; never batch-allowlisted (§9.21)                  |
| `keyboard_matrix`        | emulator-control | `action` (`down`/`up`/`tap`/`release`), `keys` (1-64 unique safe names), `frames?`, `keymap?` (`c64`/`c128`), `target?`, `resume?`                                                                                                                                                              | Capability-honest CIA1 matrix probe: VICE 3.9 has no verified matrix backend, so every schema-valid request returns `{supported:false,machine,reason}` without faking input; never batch-allowlisted (§9.19)                        |
| `test_report`            | read             | `action` (`start`/`finish`/`abort`/`generate`/`list`), `name?`, `title?`, `results?`, `includeImages?`, `maxArtifactBytes?`, `exportPath?`, `maxReports?`, `maxReportAgeDays?`                                                                                                                  | Collect active-run results or explicit entries and write a self-contained JavaScript-free HTML report plus stable JSON manifest under `reports/`; export requires dynamic `write`; never batch-allowlisted (§9.22)                  |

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
  machine, model when the session has an explicit `-model`, video standard and
  project directory, plus the verified `build` identity, `loadingMethod` (`prg`
  or `hot_reload`) and `previousBuildId`
  when the session knows them. Generated names look
  like `snap-YYYYMMDD-HHMMSS-<random>`; an explicit `name` overwrites the
  previous snapshot and manifest atomically. A running machine resumes after
  the dump; a stopped machine stays stopped. Supplying `path` exports a copy
  into the project (extensionless paths gain `.vsf`; `.json` and other
  non-`.vsf` extensions are rejected) and requires project write permission.
- `snapshot_load` requires `emulator-write`. It resolves the `.vsf` by cache
  `name` or permitted `path`, reads the sidecar manifest, rejects size or
  SHA-256 mismatches, and refuses a machine, video-standard, model or build
  mismatch unless `force: true` (hash/size verification is never bypassed). A
  snapshot that declares a different build from the running session (or a build
  when the running session has no verified identity) refuses without `force`;
  with `force: true` it warns and adopts the snapshot's build identity and
  loading context. A legacy snapshot manifest without a `build` field warns and
  loads, clearing the session's running identity because the build is unknown.
  It deletes
  known user breakpoints/watchpoints before UNDUMP, then clears metadata and
  re-arms every known execution breakpoint, watchpoint and watchpoint group
  because UNDUMP can invalidate checkpoint IDs. Partial re-arm failures are
  reported in `warnings` with re-armed/failed counts. It resets the server frame
  counter to 0, the active boundary to 250 and the stopwatch epoch. If timing
  cannot be read (for example without the text monitor), the load still succeeds
  with
  `The stopwatch is unavailable; cycles are reported as 0 and the raster position came from registers.`
  If `stopwatch reset` fails while stopwatch queries still work, it instead warns
  `The stopwatch could not be reset; cycle values are relative to the previous epoch.`
  (the old-epoch warning is suppressed when timing also failed). The CPU is left
  stopped.
- Snapshots are tied to machine, model, video standard, VICE version and build
  identity. Compatibility limits and checkpoint ID churn are why re-arming is
  automatic and why `force` only bypasses context/build checks, never integrity
  checks. After a successful restore, the session's running identity and
  loading method come from the snapshot manifest; a legacy manifest clears them.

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
  Other headless VICE processes default to `-sounddev dummy` when no sound
  device is requested, so they do not fail on hosts without an audio server and
  snapshots keep sound enabled for later recording.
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

Before touching memory it verifies the new build's immutable `builds/` artifact
and PRG hash; a corrupt or mismatched artifact is refused with memory and
session metadata unchanged. On success it writes the payload (excluding the
two-byte load address) to RAM in chunks of at most 4096 bytes and zero-fills any
removed tail when the new payload is shorter. `entry: "main"` (default)
resolves the `main` label or the first label and sets PC via the text monitor
(`r pc=<addr>`); `entry: "current"` keeps the current PC. If the text monitor is
unavailable when applying a resolved entry label, the payload is still written
but setting PC fails: the CPU stays at its old PC, `entryResolved` is false and
`warnings` reports that the entry label could not be applied. It updates the
session's last build, symbol index, restart options and verified running
identity (`loadingMethod: "hot_reload"`, `previousBuildId`) so a later restart
uses the new PRG. A failed build or refusal changes no identity, memory or
options. It returns `experimental: true`, old/new load address, bytes written,
zero-filled bytes, PC, warnings, build summary, and `buildIdentity` plus
`previousBuildId` when identities are present. The CPU stays stopped unless
`resume: true`.

Existing breakpoints and watchpoints stay at their absolute addresses and are
not relocated; the result adds a warning when any are armed. Address-moving
reloads can therefore stop at the wrong code or miss stops.

### 9.7 PAL/NTSC comparison (experimental)

`pal_ntsc_test` requires `emulator-control` and is supported only on C64 and
C128. It resolves exactly one verified build target before creating any
session and runs its immutable `builds/<buildId>/main.prg` copy (and the
entry address derived from that build's labels/identity) in two sequential
short-lived headless VICE sessions with the text monitor disabled, one `-pal`
and one `-ntsc`. It never starts, stops or mutates the primary session;
temporary children are stopped in `finally`. Every run reports `build`
(`BuildIdentity`), `sourceResolved` (`running`, `last_build` or `build_id`) and
optional `primaryBuild` when it differs from the selected target.

- `source: "auto"` (default) uses the verified running build when the primary
  session is live and has a running identity; otherwise it uses the verified
  last build. If neither exists it errors asking to build or start first. If a
  live running build and last build both exist and differ, it uses the running
  build, warns about the mismatch and includes `primaryBuild`.
- `source: "running"` requires a live primary session with a verified running
  identity and re-verifies its immutable store artifact; it never falls back to
  the last build.
- `source: "last_build"` requires a successful last build carrying a build
  identity, verifies the immutable store artifact and the convenience PRG hash
  when present, and selects that build. If the primary session runs a different
  build it warns and includes `primaryBuild`; pass `requireRunningMatch: true` to
  refuse instead.
- `source: "build_id"` requires `buildId`, loads and validates the stored
  manifest, and verifies its PRG/labels hashes. It also honors
  `requireRunningMatch` against the primary running build.
- Targets are never mixed or borrowed across sources: the executed PRG, entry
  address, default `compareMemory` ranges and reported `build` all derive from
  the same resolved identity. Corrupt, missing or mutated store artifacts or
  convenience PRGs refuse before any VICE process is spawned.

- `mode` is a discriminated union of `equal_frames` (the default when omitted),
  `equal_time` and `equal_game_ticks`. The schema rejects `equal_frames`
  combined with `seconds`/`durationMs`, `equal_time` combined with `frames`,
  both or neither of `seconds`/`durationMs`, non-finite values, negative values
  and out-of-range values before any temporary session is created. The
  `equal_game_ticks` branch requires `gameTicks` (integer 1–3600), accepts an
  optional inline `tick` contract and `maxFrames` (integer 1–3600, default
  1200), and rejects `frames`/`seconds`/`durationMs` and malformed or extra
  tick fields.
- `equal_frames` advances exactly `frames` boundaries on both standards; `frames`
  defaults to 50 and accepts integers from 1 to 3600. Each standard aligns to the
  active boundary, advances that count, then captures the final frame, timing,
  registers and selected memory ranges. `requested` is
  `{mode:"equal_frames", frames}`.
- `equal_time` accepts exactly one of `seconds` (finite, 0.001–60) or
  `durationMs` (integer 1–60000) and echoes the supplied field in `requested`
  (`{mode:"equal_time", seconds}` or `{mode:"equal_time", durationMs}`). It uses
  the machine profile refresh rates (PAL 50.125 Hz, NTSC 59.826 Hz) and computes
  `targetSeconds = seconds` or `durationMs / 1000`, then
  `frames = max(1, floor(targetSeconds * refreshHz + 0.5))` — nearest rounding,
  half up — for each standard. Computed counts above 3600 frames are rejected.
  For example, 10 seconds resolves to 501 PAL frames (9.995012 s) and 598 NTSC
  frames (9.995654 s), while 6 seconds resolves to 301 PAL frames (6.004988 s)
  and 359 NTSC frames (6.000735 s). Arrays are not truncated to a common count:
  each standard runs its own resolved frame count.
- Timing is derived from the actual aligned frames: `palSeconds`/`ntscSeconds`
  are `frames / refreshHz` rounded to six decimal places, `deltaSeconds` is the
  absolute difference between those actual elapsed durations rounded to six
  decimal places, `palCycles`/`ntscCycles` are
  `frames * cyclesPerLine * linesPerFrame` (19,656 cycles per PAL frame, 17,095
  per NTSC frame), and `frameRatio` is `palFrames / ntscFrames` rounded to six
  decimal places. For 10 seconds, `deltaSeconds` is 0.000642 and `frameRatio` is
  0.837793; for 6 seconds, `deltaSeconds` is 0.004252 and `frameRatio` is
  0.83844; for 300 equal frames, `palSeconds` is 5.985037, `ntscSeconds` is
  5.014542, `deltaSeconds` is 0.970495 and `frameRatio` is 1. The result reports
  top-level `mode` and `requested`, plus `timing` with all of those fields and
  per-standard `frames`, `elapsedSeconds` and `cycles` on each successful result.
  A failed standard omits its per-standard metrics and its `timing` cycle field,
  while the other standard's result is preserved.
- `compareMemory` accepts up to 16 inclusive `{start, end}` ranges. The JSON
  Schema bounds each field to `0..$ffff`, and the runtime parser validates
  `start <= end` and at most 4096 bytes per range before either standard runs,
  rejecting invalid input as a whole-call validation error. (Standard JSON
  Schema cannot compare two numeric properties, so those cross-field checks are
  enforced by the tool parser.) When omitted, the resolved build PRG's load
  range is split into contiguous chunks of at most 4096 bytes and the first 16
  chunks are compared, with a warning if more are needed. The core comparator's
  per-standard out-of-RAM error path exists internally but is unreachable
  through the tool schema.
- `equal_game_ticks` counts exact matching logical tick events with VICE binary
  monitor checkpoints/conditions, never by frame or text sampling and never by
  silently falling back to `equal_frames`. A `tick` contract is either
  `{kind:"pc", symbol}`/`{kind:"pc", address}` (exactly one non-empty `symbol`
  or integer 16-bit `address`; reject empty symbols and unknown/extra keys) or
  `{kind:"memoryWrite", address, endAddress?, value?, mask?}`. `memoryWrite`
  requires an integer 16-bit `address`, optional `endAddress` with
  `address <= endAddress <= $ffff` and inclusive range length at most 4096
  bytes, and optional byte `value`/`mask` (integers 0–255). The JSON Schema
  rejects a `mask` without `value`, a whitespace-only `pc` symbol, unknown
  properties and the `oneOf` pc symbol/address combinations, and bounds both
  addresses to 16 bits. Because standard JSON Schema cannot compare two numeric
  properties, `address <= endAddress` and `endAddress - address + 1 <= 4096`
  are enforced by the authoritative runtime parser before any temporary session
  is created and are documented in the tick schema's `$comment`; a schema-only
  client must apply the same cross-field bounds (or let the call reach the
  parser). Omitting `value` matches any write in the range;
  supplying `value` with `mask` omitted defaults `mask` to `0xff`; matching is
  `(written & mask) === (value & mask)`. Inline `tick` overrides project config
  `testing.gameTick` from `commodore-studio.json` (validated strictly under
  `schemaVersion: 1`); if neither is present the call errors before any
  temporary session is created. A `pc` symbol resolves from the selected
  resolved build identity's verified labels; missing/empty labels or an
  unresolved symbol produce per-standard `ok:false` errors rather than
  falling back to an address.
- Tick counting mechanics (`measurementMethod` is `checkpoint-pc` or
  `checkpoint-memory-write`): a `pc` tick arms a non-temporary execution
  checkpoint at the resolved address; same-PC loops are exact because when
  resumed from a VICE 3.9 execution breakpoint at the current PC, VICE executes
  that instruction and stops on the next arrival at the loop PC (one tick per
  iteration, no lost repeated hits and no manual step required). An unfiltered
  `memoryWrite` range arms one store watchpoint over `address..endAddress`. A
  masked/value `memoryWrite` uses a store watchpoint with the VICE condition
  `(@default:$<addr> & $<mask>) == $<(value & mask)>` evaluated after the write
  for a single address, or one such single-address watchpoint per byte for a
  range (up to 4096 watchpoints), so non-matching writes are filtered by VICE
  and never count. VICE has no write-address/value pseudo-register in monitor
  conditions, so the exact per-byte range strategy is kept; arming a 4096-byte
  masked range takes about 1.2 s and cleanup deletes newest checkpoints first
  in about 0.5 s on the test host (reverse order avoids VICE's quadratic
  renumbering walk). The wall deadline is checked before issuing each setup,
  tick-wait and final-capture monitor command; each tick wait races both the
  resume call and the stop wait against that deadline, so a hung resume cannot
  wedge a standard. Cleanup shares one bounded 10 s grace per standard across
  checkpoint deletion (newest first) and stopping the temporary session; part
  of the grace is reserved for stop, which is always initiated even if
  deletion consumed its share. A frame-boundary execution checkpoint
  (`RL == boundary-1`
  then `RL == boundary`) tracks deterministic frame crossings while tick
  stops can occur in between; the run stops immediately at the tick stop that
  completes `gameTicks`.
- Timing and result fields for `equal_game_ticks`: on success each standard
  reports `gameTicks` (the requested count), `frames` (completed deterministic
  frame-boundary crossings after program entry, with a minimum of 1 so elapsed
  time and rate are defined), `elapsedSeconds` (`frames / refreshHz` rounded to
  six decimals), `cycles` (`frames * cyclesPerLine * linesPerFrame`),
  `gameTicksPerSecond` (`gameTicks / elapsedSeconds` rounded to six decimals),
  `measurementMethod`, `position`, registers, screenshot and selected memory.
  `frames` has a minimum of 1 for ticks that complete before the first frame
  boundary. `position` carries the actual stop raster/cycle registers and uses
  the same `timingSnapshot` formula as `derivedCycles`:
  `frames * cyclesPerLine * linesPerFrame + raster offset from line 250`
  (the boundary line contributes zero and lines before it wrap into the
  previous frame). Thus `position.cycles` differs from the whole-frame `cycles`
  field by the stop raster offset from line 250, which can approach one full
  frame. `requested` is `{mode:"equal_game_ticks", gameTicks, maxFrames, tick}`
  with the resolved inline or configured tick. Top-level `timing` uses the
  actual per-standard frames/seconds/cycles for `palFrames`, `ntscFrames`,
  `palSeconds`, `ntscSeconds`, `deltaSeconds`, `palCycles`, `ntscCycles` and
  `frameRatio`; if one standard fails, only the successful standard's frame,
  second and cycle fields are reported and the failed standard omits all
  metrics/ticks fields (including `gameTicks` and `measurementMethod`). A
  screen diff is produced only when both final screenshots are valid.
- `equal_game_ticks` limits and failures: `maxFrames` defaults to 1200 and
  accepts 1–3600 completed frame-boundary crossings per standard; reaching that
  many crossings without completing `gameTicks`,
  a wall-clock timeout based on `frameStopBudgetMs(maxFrames, refreshHz)` (10 s
  floor, 120 s cap per standard) enforced during start, checkpoint arming,
  tick waits and final capture, missing/unresolved tick labels, or an
  unexpected/duplicate stop produce per-standard `{ok:false, error}`
  one-sentence errors. Cleanup shares one bounded 10 s grace deadline per
  standard across checkpoint deletion and temporary-session stop, so worst-case
  teardown is bounded at about 10 s per standard and the two sequential
  standards are capped at about 240 s of run budget plus at most 20 s of
  cleanup grace across both. One actual
  standard failure preserves the other standard's result unchanged; when both
  standards fail with expected per-standard tick/timing/range errors the
  per-standard errors are returned, while two ordinary run failures (for
  example both temporary VICE sessions fail to start) throw the combined
  error as in v2. All checkpoints/watchpoints created for entry, ticks and
  frame tracking are explicitly deleted (newest first) before each temporary
  session is stopped on success, failure or timeout; the primary session is
  never touched.
- Each standard start is bounded by `frameStopBudgetMs` derived from its actual
  frame count and refresh rate (twice the expected wall time plus a 10 s margin,
  with a 10 s floor and a 120 s cap per standard). Equal-time runs therefore use
  the resolved per-standard frames, and a maximum 3600-frame comparison can take
  up to about 240 s across both sequential standards; real-VICE calls should use
  small durations or frame counts where possible.
- Each standard starts cold, so only programs that behave deterministically from
  a cold start produce a meaningful comparison. Results carry warnings about
  VIC-II model/timing differences, cold-start behaviour and derived cycle counts.
- If one standard fails (for example a run failure), its result is
  `{ok:false, error}` while the other standard's result is still returned. The
  call throws only when both standard runs fail. Temporary sessions are still
  stopped in `finally`.
- `includeImages` accepts `none`, `first-last` (default) or `all`; at most the two
  final frames are inlined (`all` currently means the same two final frames, not
  every captured frame). The result includes `experimental: true`, `mode`,
  `requested`, per-standard results, optional screen diff, `timing`, `memoryRanges`
  and warnings. Calls without `mode` remain backward-compatible with v2 behavior
  (`equal_frames`, 50 frames) plus the build-identity fields and timing fields.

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

| Machine                 | Support                                                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `c64`                   | First-class: VIC-II, SID, memory map, snapshots, frame/raster timing, viewers, audio, hot reload and PAL/NTSC comparison                                                                                                                                                                                                                                                                                        |
| `c128`                  | Shares base VIC-II/SID registers; VIC-IIe extras are reported raw, `memory_map` gives a basic 40-column map with `banking: "unsupported"` and a warning; frame/raster timing, viewers, hot reload and PAL/NTSC comparison work on the shared geometry/model                                                                                                                                                     |
| `vic20`, `pet`, `plus4` | Project, build, run and basic debug tools work; VIC-II/SID state tools (`vic_state`, `sid_state`, `collision_state`) return `{supported:false, machine, reason}`; `memory_map` returns an unsupported shape; VIC-II-dependent viewers, `capture_region`, `frame_advance`, `raster_breakpoint`, `pal_ntsc_test`, `visual_regression` live capture and SID recording return capability errors instead of guessing |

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
  succeeds: when timing cannot be read it warns
  `The stopwatch is unavailable; cycles are reported as 0 and the raster position came from registers.`;
  when only `stopwatch reset` fails while stopwatch queries still work it warns
  `The stopwatch could not be reset; cycle values are relative to the previous epoch.`
  Watchpoint waits fall back to register positions with null cycles.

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
  images 8 for screenshot sequences, 2 for PAL/NTSC, 2 for `visual_regression`
  (current + diff, at most 1 MiB each) and 4 for batches.
- `pal_ntsc_test` and `sid_audio_record` may own short-lived internal VICE
  processes, but they never become MCP sessions and do not touch the primary
  session except for the temporary snapshot read used by audio recording.
  Isolated `input_replay` play/verify sessions likewise own short-lived
  headless VICE children, always release held joystick/keyboard inputs in
  `finally`, and stop the child on every success or failure path.
- `input_replay` creates one `replays/<id>.json` file per recording and accepts
  at most 1,000,000 frames, 1,000,000 events and 16 MB of JSON; press events
  hold for 1–600 frames.
- `frame_budget` isolated runs own one short-lived headless VICE child and
  stop it in `finally`; primary runs keep the live child but clean every
  internal checkpoint and leave the CPU stopped unless `resume: true`.
  Frame-budget limits are 3600 measured frames, 120 warmup frames, at most
  3600 per-frame rows, 10 worst frames, 50 `chis` instructions and a 120 s wall
  cap plus a shared 10 s cleanup grace per run.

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

### 9.14 Input replay (`input_replay` core and tool contract)

The `input_replay` core module and its exported `inputReplayTool` factory are
part of 3.0.0 and registered in the tool registry. The contract below is shared
with gameplay and report tooling. The tool has static `read` permission and
re-checks action permissions as documented below; it is never batch-allowlisted.

**Replay format (`schemaVersion: 1`, `replays/<id>.json`)**

```json
{
  "schemaVersion": 1,
  "id": "move-fire",
  "name": "Move and fire",
  "createdAt": "2026-12-15T00:00:00.000Z",
  "serverVersion": "3.0.0",
  "build": { "schemaVersion": 1, "buildId": "…", "prgSha256": "…" },
  "machine": "c64",
  "videoStandard": "PAL",
  "model": "c64",
  "boundaryLine": 250,
  "start": { "kind": "fresh" },
  "frames": 8,
  "events": [
    {
      "frame": 0,
      "sequence": 0,
      "type": "joystick",
      "port": 2,
      "action": "press",
      "mask": 24,
      "frames": 4
    },
    { "frame": 4, "sequence": 1, "type": "joystick", "port": 2, "action": "release", "mask": 0 }
  ],
  "checkpoints": [
    {
      "frame": 8,
      "memory": [{ "start": 49152, "end": 49153, "sha256": "…" }],
      "screenSha256": "…",
      "registers": { "PC": 2049, "A": 0 }
    }
  ]
}
```

- `start` is either `{ "kind": "fresh" }` or
  `{ "kind": "snapshot", "snapshot": "<name-or-confined-relative-path>",
"snapshotSha256"?: "…", "snapshotBuildId"?: "…" }`.
- Joystick masks use logical bits up (1), down (2), left (4), right (8) and fire
  (16). `set` persists until changed, `release` clears, and a `press` with
  `frames: N` holds the mask for N frames and releases at frame `frame + N`.
  Frame indices are relative to the recording start boundary and are
  non-decreasing. Same-frame events keep their `sequence`; on replay, joystick
  events are applied before keyboard events, each in `sequence` order.
- Keyboard events (`type: "keyboard"`, `keys: [...]`, optional `frames` for
  `press`) are gated by a `keyboard_matrix` capability seam. With no verified
  keyboard backend, recording or replaying a keyboard event fails with an
  actionable capability error instead of silently dropping it; joystick replay
  is fully supported.
- Limits: frames and events are capped at **1,000,000** each, serialized JSON is
  capped at **16 MB**, memory checkpoint ranges are inclusive `$0000`–`$ffff`
  pairs with SHA-256 hashes, and all unknown fields, bad schema versions,
  unsafe ids/names/references, unsorted frames or duplicate same-frame
  sequences are rejected even when `force: true`.
- Replay files are written atomically under `replays/<id>.json` with mode
  `0600`. Colliding ids are suffixed deterministically instead of overwriting.
  Project replay exports use the same no-clobber install (atomic hard link with
  an exclusive-create `O_CREAT|O_EXCL` fallback on filesystems without hard
  links), so an existing or raced target is refused and never overwritten.
  Corrupted or oversized files, symlinked paths and path escapes are rejected.

**Actions**

| Action         | Dynamic permission                                            | Behaviour                                                                                                                                                                                                                                                                                                                                                                                               |
| -------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `record_start` | `emulator-control`                                            | Requires a live running emulator with a verified `BuildIdentity`; aligns to the configured frame boundary if needed. Options: `id?`, `name?`, `snapshot?`, `maxFrames?`, `maxEvents?`. Records `joystick_input`/`frame_advance` primitives at exact relative frame boundaries.                                                                                                                          |
| `record_stop`  | `emulator-control` (plus `write` for `exportPath`)            | Finalizes and atomically writes the replay, returning id, path, build, byte size and SHA-256 metadata. Auto-stopped recordings are returned with `autoStopped: true` and their reason.                                                                                                                                                                                                                  |
| `list`         | read-only                                                     | Returns replay metadata only (`id`, name, createdAt, buildId, machine, standard, frames, event/checkpoint counts, bytes, relative path) and warnings for skipped invalid files.                                                                                                                                                                                                                         |
| `play`         | `emulator-control` (plus `emulator-write` for snapshot start) | Replays inputs in a fresh isolated headless VICE session from the immutable replay build by default (`target: "isolated"`), or on the live session with `target: "primary"`. Options: `id`, `target?`, `source?` (`auto`/`replay`/`last_build`/`running`/`build_id`, default `auto`), `buildId?`, `resume?` (primary only, default false).                                                              |
| `verify`       | `emulator-control` (plus `emulator-write` for snapshot start) | Replays inputs and compares checkpoints at frame boundaries: memory SHA-256 over inclusive ranges, screen PNG SHA-256 and registers. Returns deterministic `ok`/`passed` with `checkpointsChecked`, `mismatches` and the first mismatch's `frame`, `checkpointIndex`, `kind`, range/register and expected/actual values. Strict build-mismatch refusal unless `force` or `allowDifferentBuild` is true. |
| `delete`       | `write`                                                       | Deletes a confined `replays/<id>.json` artifact; symlinks and missing files are refused.                                                                                                                                                                                                                                                                                                                |

`record_start` auto-stops and writes the replay on session stop, running/last
build change, or when `maxFrames`/`maxEvents` is reached. Recording requires a
verified running identity and frame boundary, and rejects idle/stopped
sessions, missing builds and corrupt build-store artifacts before touching the
emulator.

`play`/`verify` default `target: "isolated"`: the temporary headless VICE is
spawned from the verified immutable `builds/<buildId>/main.prg` copy, never
from the mutable `build/main.prg`, and is stopped in `finally`. The primary
session is untouched. `target: "primary"` requires a live verified primary
build, leaves the CPU stopped after cleanup unless `resume: true`, and always
releases held inputs. `source: "auto"` (default) uses the replay build for
isolated targets (or `buildId` when supplied) and the live running build for
primary targets; an explicit `buildId` implies `build_id`, cannot be combined
with `replay`/`last_build`/`running`, and on primary targets must match the
live running build (as must `source: "last_build"`/`"build_id"` and an explicit
`source: "replay"`); mismatches are refused with guidance to use
`target: "isolated"`. `force` and `allowDifferentBuild` only govern the
build-mismatch policy for `verify` after the target and candidate are resolved;
they never change target selection or choose a different build. A
snapshot-origin replay verifies the snapshot manifest schema, size, SHA-256,
machine, video standard, model and build rules against the replay metadata and
the actual target (primary profile/options and model, or isolated candidate
build machine and `replay.model ?? manifest.model` start model) before
restoring or spawning; restoring requires `emulator-write`, and context
mismatches are refused on `play` (no force option) and on `verify` unless
`verify.force: true`. Build mismatch policy is separate: a build mismatch
always reports both `replayBuild` and `candidateBuild` and warns on `play`;
`verify` refuses unless `force: true` or `allowDifferentBuild: true`, and
`allowDifferentBuild` only bypasses build identity mismatch after context
compatibility passes. For fresh replays and snapshots whose manifest records a
verified `build`, top-level `build` reports the executed identity (the
candidate for fresh runs, or the snapshot manifest build for snapshot starts,
including a primary restore that adopts it). For a legacy snapshot whose
manifest has no `build`, top-level `build` is omitted and `buildUnknown: true`
is returned with a warning because the executed build cannot be verified;
`replayBuild` and `candidateBuild` still report the replay and candidate
identities. Neither flag ever skips invalid JSON, schema, limit or hash
validation. All replay/verify results include `serverVersion`.

### 9.15 Frame budget (`frame_budget` core and tool contract)

The `frame_budget` core module and its exported `frameBudgetTool` factory are
part of 3.0.0 and registered in the tool registry. The contract below is shared
with gameplay, regression and report tooling. The tool has static
`emulator-control` permission and a JSON schema object with
`additionalProperties: false`; it is never batch-allowlisted.

**Marker contract (`testing.frameBudget.marker` or inline `marker`)**

```ts
type FrameBudgetMarker =
  | { kind: 'pc'; symbol?: string; address?: number } // exactly one of symbol/address
  | { kind: 'memoryWrite'; address: number; endAddress?: number; value?: number; mask?: number }
```

- A `pc` marker requires exactly one non-empty `symbol` or a 16-bit `address`
  (`0`–`65535`). A symbol resolves only from the selected verified build's
  labels, never from another build or an unverified convenience artifact;
  an unresolved symbol or missing labels is an actionable error.
- A `memoryWrite` marker watches an inclusive byte or range (`address <=
endAddress`, at most 4096 bytes; `value`/`mask` are `0`–`255`; `mask`
  requires `value`). Omitted `value` matches any write in the range; `mask`
  defaults to `255` when `value` is present; `mask: 0` matches any write;
  otherwise the match is `(written & mask) === (value & mask)`. Ranges with a
  value/mask use one conditioned store watchpoint per byte; unmasked/any-write
  ranges use one store watchpoint.
- Inline `marker` overrides project config. When neither is supplied the call
  fails with guidance naming `testing.frameBudget.marker` and the inline
  `marker` option; no marker is invented. Project config example:

```json
{
  "schemaVersion": 1,
  "name": "demo",
  "machine": "c64",
  "toolchain": "64tass",
  "testing": {
    "frameBudget": {
      "marker": { "kind": "pc", "symbol": "frame_done" }
    }
  }
}
```

- Config validation rejects invalid marker shapes, extra fields and invalid
  ranges/values/masks with `INVALID_CONFIG`; `testing.frameBudget.marker` is
  optional and `testing` keeps strict unknown-field rejection.

**Request defaults and limits**

- `frames?` defaults to `120` (`1`–`3600`): number of measured frame intervals
  requested.
- `warmupFrames?` defaults to `2` (`0`–`120`): initial frame windows excluded
  before the baseline marker.
- `marker?` inline contract; `markerPolicy?` defaults to `strict`
  (`strict`/`tolerant`).
- `budgetCycles?` explicit positive integer budget (`1`–`1,000,000`), selects
  `budgetModel: "explicit"`. `reservedCycles?` defaults to `0`
  (`0`–`1,000,000`) and is subtracted only in the geometry model.
- `boundaryLine?` defaults to the profile boundary (`250`); must be an integer
  from `1` to `linesPerFrame - 1` (PAL `1`–`311`, NTSC `1`–`262`).
- `perFrame?` defaults to `true` (rows capped at 3600).
  `includeWorstTrace?` defaults to `false`.
- `target?` defaults to `primary` (`primary`/`isolated`); `resume?` defaults to
  `false` and is valid only for `primary` (`resume: true` with `isolated` is
  rejected).
- Reference VICE checkpoints are memory-write store watchpoints for
  `memoryWrite` and execution breakpoints for `pc`; timestamps are
  `{frame, line, cycle, cycles}` where `line`/`cycle` come from the stop
  registers and `cycles` is deterministic from VIC-II geometry relative to the
  aligned boundary line:
  `frame * cyclesPerLine * linesPerFrame + relativeLine * cyclesPerLine + cycle`,
  with `relativeLine = line >= boundaryLine ? line - boundaryLine : line +
linesPerFrame - boundaryLine`. VICE 3.9 stops are instruction-granular: the
  timestamp is exact for the instruction boundary where VICE halted, but a
  marker inside a polling loop can land a few cycles differently between fresh
  boots, so per-frame work cycles and overrun counts near a budget can vary
  slightly even for an identical build; total measured frame-window cycles
  remain deterministic from the geometry.

**Exact timeline semantics**

1. The runner aligns to the raster boundary line first, then advances exactly
   `warmupFrames + 1 + frames` complete frame windows. Frame numbers are
   absolute 0-based windows from that aligned boundary (`0` through
   `warmupFrames + frames`).
2. Warmup windows `0 .. warmupFrames - 1` are excluded from validation and
   work statistics. Marker events in them are still counted in `markersFound`
   (which counts every marker event observed during the run, including warmup
   markers and duplicates).
3. Window `warmupFrames` is the baseline window: strict mode requires exactly
   one marker event in it, and that marker is the baseline. Each of the
   `frames` following windows (`warmupFrames + 1 .. warmupFrames + frames`) is a
   measured interval; strict mode requires exactly one marker in each and
   computes `workCycles = currentMarker.cycles - previousMarker.cycles`
   attributed to the frame ending at the current marker. The baseline marker
   itself does not produce a work interval, so a healthy strict run reports
   `framesMeasured = frames` and `markersFound` normally equals
   `warmupFrames + 1 + frames` when warmup also has one marker per window.
4. `strict` mode errors on a missing marker in any measured window, duplicate
   markers in one measured window, or non-monotonic cycles (`current <=
previous`) between consecutive measured markers. Warmup anomalies do not
   fail strict mode.
5. `tolerant` mode never guesses: it reports `anomalies` with kinds
   `missing-marker`, `duplicate-markers` and `non-monotonic-cycles`, and
   `excludedFrames` lists the frame intervals excluded from statistics. An
   interval ending at frame `f` is measured only when both `f - 1` and `f` are
   post-warmup windows with exactly one marker each and
   `marker[f].cycles > marker[f-1].cycles`; every other interval is excluded.
   Valid consecutive intervals after an anomaly are measured again. With zero
   measurable intervals, `workCycles` statistics and all percentages/peaks are
   `0` and a warning is emitted.
6. `position` is the final `TimingSnapshot` at the run boundary with
   `frame = warmupFrames + 1 + frames` and cycles derived by the same formula.

**Budget models, overrun formulas and result**

- `budgetModel: "geometry"`: `frameCycles = cyclesPerLine * linesPerFrame`
  (PAL `63 * 312 = 19,656`; NTSC `65 * 263 = 17,095`) and
  `budgetCycles = frameCycles - reservedCycles`; `reservedCycles` must be less
  than `frameCycles`. This is **total per-frame VIC-II bus cycles**, not
  "CPU available": VIC-II badline and sprite DMA cycle steals are not modeled
  and a warning says so. A future DMA-aware model must be explicit and tested.
- `budgetModel: "explicit"`: `budgetCycles` is used exactly as supplied;
  `reservedCycles` is reported but not subtracted, and a nonzero
  `reservedCycles` emits a warning that it was ignored.
- `workCycles`: `{avg, min, max, peak}` over measured intervals; `avg` is
  rounded to 6 decimal places, `min`/`max` are exact integer cycle values, and
  `peak` equals `max` (both are reported by the contract).
- `overrun = max(0, workCycles - budgetCycles)` per measured frame;
  `overrunFrames` counts measured frames with positive overrun;
  `overrunPercent = round6(overrunFrames / framesMeasured * 100)` (0 when
  `framesMeasured` is 0);
  `overrunCyclePercent = round6(sum(overrunCycles) / sum(workCycles) * 100)`
  (0 when total work is 0); `peakOverrunCycles` is the maximum single-frame
  overrun (0 when none).
- `worstFrames` contains up to 10 measured frames with positive overrun,
  sorted by `overrunCycles` descending, then `workCycles` descending, then
  `frame` ascending. Each per-frame/worst row is
  `{frame, workCycles, budgetCycles, overrunCycles, overrunPercent}` where the
  row `overrunPercent = round6(overrunCycles / budgetCycles * 100)` (0 when no
  overrun). `perFrame` is present only when `perFrame: true`, contains the
  valid measured rows in frame order (at most 3600), and omits excluded
  tolerant intervals.
- Result fields: `build`, `serverVersion`, `target`, `framesRequested`,
  `framesMeasured`, `warmupFrames`, `markersFound`,
  `workCycles{avg,min,max,peak}`, `budgetCycles`, `budgetModel`, `frameCycles`,
  `reservedCycles`, `overrunFrames`, `overrunPercent`, `overrunCyclePercent`,
  `peakOverrunCycles`, `worstFrames`, optional `perFrame`, `markerPolicy`,
  `markerResolution` (`source: "request"|"project-config"`, kind, symbol,
  address, optional endAddress/value/mask, `method` and `checkpointCount`),
  `anomalies`, `excludedFrames`, `warnings` and `position`.
- **Targets and cleanup:** `primary` requires a live primary session with a
  verified running build in the immutable build store; it pauses the CPU,
  arms/removes only its own checkpoints, never starts/stops the emulator or
  touches inputs, leaves the CPU stopped after cleanup, and resumes only after
  a successful run when `resume: true` (failures always leave it stopped).
  `isolated` prefers the live verified running build when present, otherwise
  the verified last build, and starts a fresh headless temporary VICE from the
  immutable `builds/<buildId>/` PRG; the primary session is untouched and the
  temporary child is stopped on every success/failure/timeout path. All
  created checkpoints are deleted newest-first in `finally` within a shared
  10 s cleanup grace that reserves time for stop; late checkpoint IDs from
  timed-out arming/start calls are cleaned up, and hung resume/stop waits are
  raced against the deadline with rejection handlers attached. The wall budget
  is `min(120 s, max(10 s, 2 * expectedEmulatedMs + 10 s))`.
- `includeWorstTrace: true` attempts a best-effort text-monitor `chis 50`
  snapshot after the final measured frame (requiring the text-monitor sidecar
  in the temporary session). Because VICE only exposes recent CPU history at
  the final stop, the returned `worstTrace` is honestly labelled as captured at
  the final frame rather than at the worst frame and includes decoded
  instructions with symbol attribution plus raw rows. If the text monitor or
  `chis` is unavailable or the query fails/times out, the measurement still
  succeeds, `worstTrace.available` is `false` with a reason, and a warning is
  emitted; it never silently claims a trace.
- C64/C128 only (VIC-II PAL/NTSC geometry); other machines return an
  actionable capability error. The primary test probe runs a raster-synchronized
  marker once per frame under real VICE for PAL/NTSC geometry, explicit budgets
  below/above work, symbol/memory markers, warmup settings and cleanup.

### 9.16 Raster heatmap (`raster_heatmap` core and tool contract)

The `raster_heatmap` core module and its exported `rasterHeatmapTool` factory
are part of 3.0.0 and registered in the tool registry. The tool has static
`emulator-control` permission and a JSON schema object with
`additionalProperties: false`; it is never batch-allowlisted. It is only
supported on C64 and C128 (VIC-II PAL/NTSC geometry); other machines return
`{supported: false, machine, reason}` with an actionable reason and never
invent fake data.

**Request defaults and limits**

- `frames?` defaults to `4` (`1`–`60`): frames sampled after alignment.
- `stepLines?` defaults to `8` (`1`–`32`): raster lines per sampling bucket.
- `lineRange?`: inclusive `{start, end}` within the profile's raster lines
  (`0`–`311` PAL, `0`–`262` NTSC, with `start <= end`); defaults to the whole
  frame. Out-of-profile bounds fail with an actionable error before a session
  is touched.
- `sample?` defaults to `auto` (`chis`, `pc` or `auto`).
- `includeImage?` defaults to `false`: inline at most one layout-deterministic
  PNG through `__mcpImages` (the v3 inline cap is two; this tool renders one)
  and report `imagesOmitted` (`false` unless the PNG exceeds the 1 MiB inline
  limit, in which case a warning is added and the image is omitted).
- `includeReport?` defaults to `false`: write the layout-deterministic PNG
  under `reports/` through the confined `ArtifactStore` and return
  `image: {path, width, height, sha256}`. `includeImage: true` with
  `includeReport: false` inlines the same PNG from that rendering without
  writing a report file; both may be combined and reuse one rendering.
- `top?` defaults to `5` (`1`–`50`): maximum symbols reported per line bucket,
  resolved only from the selected verified build's labels.
- `target?` defaults to `primary` (`primary` or `isolated`); `resume?` defaults
  to `false` and is rejected when `target` is `isolated`.
- `resolutionLines` is `min(stepLines, lineRange.end - lineRange.start + 1)`.
  Buckets start at `lineRange.start` and advance by `stepLines`; a bucket's
  `line` is its first raster line and its width is `min(stepLines, end - line + 1)`.

**Methods and capability honesty (VICE 3.9 feasibility bounds)**

The real-VICE spike for this task measured VICE 3.9 `x64sc` (binary `3.9.0.0`,
revision `0`) on the installed VICE 3.9 build:

- Text-monitor `chis` is an instruction history table whose `cycles` column is
  the absolute `maincpu_clk` at the start of each instruction; consecutive
  rows include inter-instruction gaps such as badline/sprite DMA stalls. A
  bare `chis` (or `chis 0`) returned the last 8,192 rows; explicit counts worked
  up to the 1 MiB text-monitor reply limit (12,000 rows measured), and a raw
  probe with 19,396 available instructions returned all 19,396 rows for larger
  requests, so the ring holds at least that many rows. `chis` and other text
  monitor commands halt the CPU; the heatmap issues initial `chis 1` validation
  while the CPU is paused (before the raster checkpoint is created) and issues
  per-interval `chis`/`stopwatch` commands only while the CPU is already
  stopped at that checkpoint.
- Per-line conditioned stops used one full-range execution checkpoint re-armed
  with `RL == $line`. A 312-stop step-1 probe hit every requested line with no
  misses or duplicates in about 0.51 ms/stop; a step-8 probe over 80 stops hit
  every target with 0 misses. Stops are instruction-granular, so the observed
  raster cycle can be a few cycles into the target line (0–5 cycles observed),
  producing small bucket-boundary jitter; `coverage.stopRatio` and warnings
  report any miss or duplicate.
- Stopwatch readings matched raster-geometry deltas between stops exactly in
  the probe (`stopwatchDelta === rasterDelta`). `badline` eligibility uses the
  sampled VIC-II registers and standard display window: `DEN`, raster line in
  `$30`–`$f7`, and `(line & 7) === YSCROLL`. The probe observed ~42–43 extra
  cycles on those lines. Sprite DMA active lines are `Y .. Y+20` (or `Y..Y+41`
  with Y-expand); X-expand did not change the observed fetch cycles.

Method selection contract:

- `sample: 'pc'` never calls the text monitor or `chis`, even if the session
  has one. It starts an isolated session with `textMonitor: false`. It stops at
  each sampled line boundary, reads the raster registers and PC, and attributes
  the elapsed interval clock cycles and PC sample to the bucket start that
  preceded the interval (the PC observed at the start of the interval
  represents the interval until the next stop). This is line-stop sampling, not
  cycle-accurate; every PC result says `cycleAccurate: false` and warns.
- `sample: 'chis'` requires the text monitor and a working `chis`/`stopwatch`
  capability. Unavailable or unsupported `chis` is an actionable capability
  error; it never silently becomes PC. At each bucket interval it fetches an
  adaptive `chis` count (`min(4096, max(16, ceil(elapsedCycles/2) + 8))`),
  checks that the earliest returned row is at or before the interval start
  (`historyCovered`), attributes instruction cycles across actual raster lines
  from instruction timestamps (splitting cycles across line boundaries), and
  resolves PCs through the build label index. If history does not cover an
  interval it reports `coverage.historyCoveredIntervals`,
  `coverage.cycleAccurate: false` and a warning; percentages are not claimed as
  cycle-accurate. Only complete coverage reports `cycleAccurate: true`.
- `sample: 'auto'` (default) uses `chis` only when the text monitor is
  available, `chis 1` validation succeeds and every sampled interval has full
  history coverage. When the text monitor is absent, `chis` is unavailable or
  any interval coverage is incomplete, it falls back to `pc` with a warning
  describing the reason (the captured line-stop samples remain usable) and
  reports `requestedSample: "auto"` plus the actual `method: "pc"`. Explicit
  `sample: "chis"` errors instead of falling back silently.
- Unsupported machines (VIC-20, PET, Plus4) return
  `{supported: false, machine, reason}` without touching the emulator.

**Result fields and formulas**

- `build`, `serverVersion`, `target`, `method` (`chis`/`pc`),
  `requestedSample`, `resolutionLines`, `frames`, `lineRange`, `samplesPerLine`,
  `coverage`, `cycleAccurate`, `lines`, `peak`, `averageUtilizationPercent`,
  `warnings`, `vicDma` and optional report `image` metadata.
- Each `lines` row is
  `{line, cyclesMeasured, samples, utilizationPercent, topSymbols, badline, spriteDmaEstimate}`.
  `samples` counts the sampled frame intervals contributing to that bucket
  (normally `frames`; fewer only if an anomaly skipped an interval).
  `cyclesMeasured` is the interval elapsed clock cycles attributed to the bucket
  (`chis` maps each instruction's timestamp span across real raster lines;
  `pc` uses the elapsed interval clock between bucket stops). `cyclesBudget` is
  implicitly `bucketWidth * cyclesPerLine * samples` (PAL 63 cycles/line, NTSC
  65 cycles/line). `utilizationPercent = round6(cyclesMeasured / cyclesBudget *
100)` (0 when `samples` is 0); it is not clamped, so instruction-granular stop
  boundary jitter can produce values slightly above 100%. For `chis` with full
  coverage this is cycle-accurate attribution of measured bus/CPU clock spans
  (including inter-instruction stall gaps); for `pc` it is measured-interval
  accounting, never an instruction-level claim.
- `averageUtilizationPercent = round6(sum(cyclesMeasured across rows) /
sum(bucketWidth * cyclesPerLine * samples across rows) * 100)` (weighted by
  each row's cycle budget/samples). `peak` is
  `{line, cyclesMeasured, samples, utilizationPercent}` for the highest
  utilization row, tie-broken by the lower line.
- `samplesPerLine = round6(total samples across rows / number of reported
buckets)` (the average samples per reported line bucket; equals `frames` on a
  complete run).
- `topSymbols` entries are
  `{symbol, address, offset?, cyclesMeasured, samples, percent}`. PCs resolve
  with the existing `SymbolIndex.nearest` convention (nearest label at or below
  the PC; `offset` is the exact byte offset from that label); PCs below every
  label use the deterministic address label `$xxxx`. Each distinct PC is kept
  as a separate entry even when several PCs share one label, so `offset` is
  never a merged first-seen value. `chis` sorts by `cyclesMeasured` desc, then
  `samples` desc, then symbol, address and offset; `pc` sorts by `samples`
  desc, then `cyclesMeasured` desc, then symbol, address and offset. For `chis`,
  `cyclesMeasured` and `samples` accumulate the instruction rows attributed to
  that PC in the bucket (`samples` counts instruction executions, not frames);
  for `pc`, they accumulate sampled intervals. `percent` is the entry's share of
  the row's cycles (`chis`) or samples (`pc`), rounded to 6 decimals; entries
  are capped by `top`.
- `coverage` reports `{expectedIntervals, measuredIntervals, stopRatio, ratio,
complete, cycleAccurate}` and, for `chis`, also
  `{historyIntervals, historyCoveredIntervals, historyRatio}`.
  `expectedIntervals = frames * bucketCount`; `measuredIntervals` counts sampled
  bucket intervals; `stopRatio = matchedStops / (matchedStops + missedStops)`;
  `ratio` is `historyRatio * stopRatio` for `chis` or interval/stop ratio for
  `pc`; `complete` requires all intervals, matched stops and (for `chis`) full
  history coverage; `cycleAccurate` is true only for complete `chis` runs.
  Any missed/duplicate stops, overhead threshold (>5,000 intervals), incomplete
  history, failed VIC-II register reads, DMA estimate caveat and `pc`
  non-accuracy are surfaced in `warnings`.
- VIC DMA context: `badline` is true when any line in the bucket satisfies the
  sampled badline condition. `spriteDmaEstimate` is the average per-frame
  estimated sprite DMA cycles over the bucket's lines from that sample's
  sampled latch-free register read `$d000`–`$d01d` (collision latches
  `$d01e/$d01f` are never read): per line, count enabled sprites whose Y range
  covers the line (`21` lines, or `42` when Y-expanded) and estimate
  `activeSprites > 0 ? 2 * activeSprites + 2 : 0` cycles (X-expand sampled but
  does not alter the estimate). If a register read fails, that interval is
  skipped and a warning reports how many sampled intervals lacked VIC-II DMA
  context, so zero `badline`/`spriteDmaEstimate` values are not silently
  presented as measured. `vicDma` labels the model
  `{estimate: true, badlineRange: {start: 48, end: 247}, spriteDmaFormula}` and
  no exact CPU cycle steal is claimed; this coordinates with the `frame_budget`
  geometry caveat that badline/sprite DMA are not modeled there.

**Deterministic PNG layout, targets, cleanup and limits**

- The PNG layout and encoding are deterministic with a 5x7 bitmap font drawn in
  code (no OS fonts, timestamps or random values):
  `width = max(240, 32 + buckets * cellWidth)` with
  `cellWidth = clamp(floor(624 / buckets), 2, 16)`;
  `height = 44 + frames * 8 + 48`. X is line buckets, Y is sampled frames;
  cells use the fixed scale `0% (8,12,24) -> 25% (24,60,140) -> 50%
(16,150,140) -> 75% (230,196,36) -> 100% (232,52,40)`, with a legend bar,
  title/method/resolution/frames/line-range labels. The maximum 312-bucket by
  60-frame image is 656x572 pixels (encoding well under 2 MiB PNG).
- `includeReport: true` writes atomically under `reports/` with a deterministic
  name (`raster-heatmap-<buildId12>-<method>-<frames>f-<resolution>s-<start>-<end>.png`)
  and returns `{path, width, height, sha256}`. Rendering is deterministic for
  identical heatmap input (same measured cycles, samples and frame
  utilizations), so repeated runs that sample identical values produce identical
  bytes and sha256. Live VICE runs are not guaranteed byte-identical: line-stop
  cycle jitter can shift measured cycles and utilization slightly between runs
  (for example a bucket boundary landing a few cycles early or late), which can
  change cell colors and the PNG sha256. Inline images are capped at one (within
  the v3 two-image cap).
- `primary` requires a live primary session with a verified running build; it
  pauses, arms/removes only its own raster checkpoint, leaves the CPU stopped
  by default and resumes only after a successful run and any `includeReport`
  write when `resume: true`; failures (including report write failures) always
  leave it stopped. `isolated` prefers the verified running
  build when present, otherwise the verified last build, starts a fresh
  headless temporary VICE from the immutable `builds/` PRG/labels, never touches
  the primary session, and always stops the child in cleanup.
- All created checkpoints are deleted newest-first within a shared 10 s cleanup
  grace that reserves time for stopping the temporary child; late checkpoint
  IDs from timed-out arming calls are cleaned up, resume/stop waits are raced
  against the deadline with rejection handlers attached, and timeouts give one
  actionable sentence. The wall budget is
  `min(120 s, max(10 s, 2 * expectedEmulatedMs + 4 ms * stopCount + 10 s))`,
  where `expectedEmulatedMs` is the frame time for the requested frames at the
  profile refresh rate, and
  `stopCount = 1 + frames * bucketCount + max(0, frames - 1) * (gapStop ? 1 : 0)`
  counts the alignment stop, per-bucket stops and inter-frame gap stops when
  `(lineRange.end + 1) % linesPerFrame !== lineRange.start`.
  The maximum 60-frame by 312-line step-1 PC cap workload (18,720 intervals,
  312 rows x 60 samples) completed in about 13 s on the test host and is
  covered by a bounded real-VICE integration test; the same maximum workload
  with `sample: "chis"` completed in about 22 s with full history coverage and
  `cycleAccurate: true` in a separate probe, so both methods stay well inside
  the 120 s cap. Smaller `chis` runs verify full coverage and cycle-accurate
  attribution in the integration suite.
- Tests pin no-text-monitor honesty, explicit `pc` never invoking `chis`,
  `chis` fallback warnings and capability errors, utilization math, weighted
  average, peak tie-break, top-symbol ordering/offset separation/unresolved
  addresses, line range/step/geometry bounds, PAL/NTSC line counts,
  deterministic PNG layout/colors (and byte-identical scripted fake-session
  runs), report/inline behavior and caps, cleanup on error/timeout/foreign
  stops, a real-VICE synthetic raster-polling busy-loop program (polls `$D012`
  with no IRQ handler) in both `chis` and `pc` modes, and the max-cap
  performance bound.

### 9.17 Sprite conflicts (`sprite_conflicts` core and tool contract)

The `sprite_conflicts` core module and its exported `spriteConflictTool` factory
are part of 3.0.0 and registered in the tool registry. The tool has static
`emulator-control` permission and a JSON schema object with
`additionalProperties: false`; it is never batch-allowlisted. It is only
supported on C64 and C128 (VIC-II sprite hardware); other machines return
`{supported: false, machine, reason}` before the store, build or emulator is
touched.

**Request defaults and limits**

- `frames?` defaults to `60` (`1`–`600`): frames sampled after alignment at
  raster line 0.
- `sampleEveryLines?` defaults to `16` (`1`–`312`): raster lines between
  samples. Sample lines for a frame are `0, step, 2*step, ...` below the
  profile `linesPerFrame` (PAL `312`, NTSC `263`); for example PAL step `16`
  samples 20 lines (`0..304`). A step that leaves only line 0 per frame adds an
  intermediate non-sample stop at line 1 between frames so consecutive frames
  are not sampled at the same stopped line, and emits a warning that only line
  0 is sampled.
- `sprites?`: optional non-empty array of unique sprite indices `0`–`7`
  (default all eight); parsed results are sorted ascending.
- `includeCollisions?` defaults to `false`: reads sprite collision latches
  `$d01e` (sprite–sprite) and `$d01f` (sprite–background) at each sample only
  when true. Default runs never read any address range covering `$d01e/$d01f`
  and are side-effect-free.
- `resolvePixels?` defaults to `true`: overlap conflicts use opaque pixel masks
  decoded from the 63-byte sprite data block through VIC-visible memory (the
  `ram` bank, or the character-ROM overlay through the `rom` bank); `false`
  uses bounding boxes only and warns that it can report false
  positives when transparent pixels do not actually overlap.
- `includeImage?` defaults to `false`: inline at most one deterministic PNG
  through `__mcpImages` (within the v3 two-image cap), reporting
  `imagesOmitted: false` unless the PNG exceeds 1 MiB, in which case it is
  omitted with a warning. `includeReport?` defaults to `false` (additive report
  trigger matching `raster_heatmap`): write the deterministic PNG under
  `reports/` through the confined `ArtifactStore` and return
  `image: {path, width, height, sha256}`. Both may be combined and reuse one
  rendering; `includeImage` alone does not write a report file.
- `target?` defaults to `primary` (`primary`/`isolated`); `resume?` defaults to
  `false` and is rejected when `target` is `isolated`.

**Sampling contract and geometry**

- Sampling uses one full-range execution checkpoint re-armed with
  `RL == $<hex>` at each sampled line, exactly like `raster_heatmap`'s line
  stops. At each stop it reads `$d000`–`$d01d` through the `io` bank (safe
  slice that excludes collision latches), CIA2 `$dd00`/`$dd02` through `io`,
  the eight sprite pointer bytes from `screenAddress + $3f8` through the `ram`
  bank, and 63-byte sprite data blocks from
  `vicBank * $4000 + pointer * 64` through VIC-visible memory. Sprite data
  blocks in the VIC character-ROM overlay (VIC bank 0/2 offset `$1000-$1fff`,
  absolute `$1000-$1fff` or `$9000-$9fff`) are read through the `rom` bank at
  `$d000 + (address & $0fff)` because the VIC sees character ROM there, not
  underlying RAM; using this overlay emits a warning. Other sprite data blocks
  are read through the `ram` bank. Sprite data blocks are cached per sampled
  address within a frame and refreshed on the next frame. VIC bank/screen
  address decode reuses `decodeVicState` (bank
  `3 - (dd00 & 3)`, screen `bankBase + ((d018 >> 4) & 15) * $400`, pointer
  values from the screen pointer table); a non-output CIA2 DDR warning is
  surfaced. Only enabled selected sprites participate in conflict detection;
  disabled sprites still appear in `sprites` summaries with `activeSamples: 0`
  when selected.
- Geometry uses the 9-bit X register (`$d000-$d00e` plus `$d010` MSB) and
  8-bit Y register (`$d001-$d00f`), `$d015` enable, `$d017` Y-expand, `$d01d`
  X-expand, `$d01b` priority, and `$d01c` multicolor. Base sprite size is
  `24x21`; X-expand doubles width to `48`, Y-expand doubles height to `42`.
  Pixel masks treat set sprite bits as opaque; in multicolor sprites a bit pair
  `00` is transparent and `01`/`10`/`11` is opaque (each pair covers two
  pixels). Masks are expanded horizontally/vertically to the effective box.
- Visible grid in VIC sprite coordinates uses the displayed raster window
  offset by one line (a sprite register Y appears at raster line Y+1): the
  25-row display (`$d011` bit 3 RSEL=1, raster lines 51-250) is
  `{x: 24, y: 50, width: 320, height: 200}` on **both** PAL and NTSC, and the
  24-row display (RSEL=0, raster lines 55-246) is
  `{x: 24, y: 54, width: 320, height: 192}`. The 40-column horizontal window
  is `x=24..343` (`width: 320`) on both standards. `offscreen` means the
  bounding box does not intersect that rectangle; `edge` means it intersects
  but is clipped (`edges` lists `left`/`right`/`top`/`bottom`); `wrap` means
  the bbox exceeds the per-standard X coordinate limit (PAL `504` =
  63 cycles * 8 pixels; NTSC `512`) and/or the 8-bit sprite Y limit `256`
  (`axes: ['x']|['y']|['x','y']`, `boundaries.maxX` is `504` or `512`).
- **Sampled-resolution caveat:** sampling can miss register changes, sprite
  data changes, multiplexing, overlaps or collisions between sample lines and
  can miss mid-line effects; every result warns with the sample step and
  sample count. `missedStops` counts only requested sample stops whose observed
  raster line differed; non-sample gap/alignment stops are excluded from that
  accounting and mismatch warning. Duplicate stops are retried up to 3 times;
  recovered retries are counted in `duplicateStops` and surfaced with a warning
  without reducing `samplesCollected` or clearing `complete`. Unresolved
  repeated stops fail with an actionable error, and unexpected/foreign
  checkpoints fail with an actionable error.

**Resolution and result fields**

- Result shape:
  `{build, serverVersion, machine, frames, resolution, sprites, conflicts, totals, multiplexers, collisions?, image?, warnings}`.
- `resolution` is
  `{sampleEveryLines, linesPerFrame, samplesPerFrame, sampledLines, samplesRequested, samplesCollected, missedStops, duplicateStops, complete, overlapMode}`
  where `overlapMode` is `'pixels'` or `'bbox'`, `samplesRequested =
frames * samplesPerFrame`, `duplicateStops` counts recovered duplicate-stop
  retries, and `complete` requires every requested sample to be collected with
  zero missed sample stops (recovered retries do not clear `complete`;
  unresolved duplicates abort the run).
- `sprites` contains one summary per selected index (sorted ascending, all 8 by
  default): `index`, `activeSamples`, `framesActive`, optional
  `xRange{min,max}`/`yRange{min,max}`, sorted unique `pointers` and
  `addresses`, observed `expandX`/`expandY`/`priority`/`multicolor` booleans,
  conflict counters (`overlaps`, `duplicatePointers`, `duplicateData`,
  `pointerNonVisible`, `offscreenSamples`, `edgeSamples`, `wrapSamples`,
  `multiplexerFrames`), and `positions` (up to 64 unique
  `{x,y,width,height,samples}` boxes sorted by y/x/width/height, with
  `positionsOmitted` for overflow).
- `conflicts` is capped at **1000** stored entries in deterministic sort order
  `(frame, line, kind rank, sprite index, second sprite index)`, with kind rank
  `overlap < duplicate-pointer < duplicate-data < pointer-non-visible <
offscreen < edge < wrap`. `totals` retains the full counts:
  `{conflicts, storedConflicts, omittedConflicts, multiplexers,
storedMultiplexers, omittedMultiplexers, samples, byKind}`; `multiplexers` is
  also capped at 1000 entries with totals retained, and capping emits a warning.
- Conflict shapes:
  - overlap: `{kind:'overlap', frame, line, sprites:[a,b], mode:'pixels'|'bbox',
pixelCount?, overlap:{x,y,width,height}}`; `overlap` is the bounding-box
    intersection and `pixelCount` is the opaque pixel intersection (omitted in
    `bbox` mode). Only enabled selected pairs are compared.
  - duplicate pointer: `{kind:'duplicate-pointer', frame, line, sprites:[a,b],
pointer, address}` when two enabled sprites in one sample share the same
    pointer byte/data block (disabled sprites ignored).
  - duplicate data: `{kind:'duplicate-data', frame, line, sprites:[a,b],
pointers:[pa,pb], addresses:[aa,ab], dataSha256}` when two different
    pointer blocks contain identical 63-byte data (same pointer is reported as
    duplicate-pointer instead).
  - pointer non-visible: `{kind:'pointer-non-visible', frame, line,
sprites:[a], pointer, address, reason}` when a sprite data block is
    unreadable or outside the current VIC-visible 16 KiB bank
    (`bank*$4000..bank*$4000+$3fff`). Every 8-bit sprite pointer `0-255`
    already lands inside the selected 16 KiB bank, so a stale pointer cannot
    be distinguished from valid VIC-visible data; this conflict only means the
    selected block could not be read (for example a monitor read failure or
    invalid bank/address state).
  - offscreen: `{kind:'offscreen', frame, line, sprites:[a], x, y, width,
height, visible:{x,y,width,height}}`.
  - edge: `{kind:'edge', frame, line, sprites:[a], x, y, width, height,
edges:[...]}`.
  - wrap: `{kind:'wrap', frame, line, sprites:[a], x, y, width, height,
axes:[...], boundaries:{maxX:504|512,maxY:256}}` (`maxX` is PAL `504`,
    NTSC `512`).
- `multiplexers`: for each frame/sprite index whose enabled sampled
  configuration (`x`, `y`, `pointer`, data address, expand flags) changes
  within that frame, one deterministic entry:
  `{sprite, frame, samples, changes, configurations, configurationsOmitted,
minVerticalGapLines, overlappingRanges, hazard}`. Each configuration is
  `{x, y, pointer, address, width, height, expandX, expandY, firstLine,
lastLine, samples}` (up to 64 stored configurations with overflow counted); a
  frame with only one configuration is not multiplexing, and cross-frame motion
  alone is not multiplexed. `overlappingRanges`/`hazard` is true when two
  distinct configurations' vertical intervals `[y, y+height)` overlap
  (`minVerticalGapLines` is the minimum nonnegative gap between disjoint
  intervals, 0 when overlapping/touching); a hazard emits a warning.
- Collision latches (`includeCollisions: true` only): `collisions` is
  `{latchReads, spriteSpriteRaw, spriteBackgroundRaw,
observedSpriteSpriteSamples, observedSpriteBackgroundSamples,
geometricSpriteSpriteSamples, matchedSamples, latchOnlySamples,
geometricOnlySamples, predictedSprites, observedSprites, note}`. Raw latch
  reads are OR-accumulated per byte; `predictedSprites`/`observedSprites` are
  sorted bit indices; each sample compares the observed `$d01e` byte against
  the geometric sprite-sprite overlap mask (`matchedSamples` when equal,
  `latchOnlySamples` for latch bits with no predicted overlap,
  `geometricOnlySamples` for predicted overlap bits absent from the latch).
  Background collisions are observed (`$d01f`) but not predicted. Because
  latches are read-to-clear on hardware and sampling can miss collisions or
  consume latches expected by the running program, enabling this option always
  emits a warning; sampling reads can affect program behavior. VICE's binary
  monitor `mem_get` uses side effects off, but this tool still requires the
  opt-in because hardware latch semantics and other transports can clear on
  read. The result compares geometric predictions with latches only as sampled
  observations with resolution caveats and never claims that no collision
  occurred if sampling could have missed it.
- Warnings always include the sampled-resolution caveat and the side-effect
  statement (collision latches not read by default, or the read-to-clear
  warning when opted in), plus bbox-only, restricted-selection latch warning,
  multiplexer hazard, stop mismatch, DDR and cap warnings as applicable.

**Deterministic PNG layout, targets, cleanup and tests**

- The PNG is `352x284` with a fixed 5x7 bitmap font drawn in code (no OS
  fonts, timestamps or randomness): a `320x200` visible-screen board at 1:1
  scale shows each observed sprite position box in its fixed sprite-index
  color, stored overlap rectangles outlined in yellow, and
  title/frame/step/mode/conflict/multiplexer labels and a sprite legend.
  Rendering is deterministic for identical sampled summaries/conflicts, so
  identical sampled input produces identical bytes and sha256; live VICE runs
  are not guaranteed byte-identical because sampled positions/conflicts can
  vary with boot timing and sampling jitter. `includeReport: true` writes under
  `reports/` with deterministic name
  `sprite-conflicts-<buildId12>-<frames>f-<sampleEveryLines>l-<pixels|boxes><-coll if includeCollisions>.png`
  and returns `{path,width,height,sha256}`. Inline images are capped at one
  (within the v3 two-image cap) and 1 MiB.
- `primary` requires a live primary session with a verified running build in
  the immutable build store; it pauses, arms/removes only its own sampling
  checkpoint, leaves the CPU stopped by default and resumes only after a
  successful run and optional report write when `resume: true`; failures
  (including report write failures) always leave it stopped. `isolated`
  prefers the verified live running build when present, otherwise the verified
  last build (warning if running and last differ), starts a fresh headless
  temporary VICE from the immutable `builds/` PRG/labels with
  `textMonitor: false`, never touches the primary session, and always stops the
  child in cleanup. For C64 machine-code entries the isolated start arms an
  entry breakpoint, waits bounded by the run deadline until the injected `SYS`
  program actually reaches its entry address, removes the entry checkpoint,
  then pauses and takes a non-sample raster-line-1 alignment stop before frame
  0 line 0 so pre-entry/boot state is never counted as a frame-0 sample. All
  created checkpoints are deleted newest-first in a
  shared 10 s cleanup grace that reserves time for stopping the temporary
  child; late checkpoint IDs from timed-out arming/start calls are cleaned up,
  hung wait/stop calls are raced against deadlines with rejection handlers
  attached, and timeouts give one actionable sentence. The wall budget is
  `min(120 s, max(10 s, 2 * expectedEmulatedMs + 4 ms * stopCount + 10 s))`,
  where `stopCount = frames * samplesPerFrame + max(0, frames - 1) * (gapStop ? 1 : 0)`.
- Tests pin geometry/masks/expansion, pixel vs bounding-box overlap, PAL/NTSC
  25-row and RSEL 24-row visible windows, per-standard X wrap limits, edge/
  offscreen/wrap cases, duplicate pointers/data, unreadable/out-of-bank
  pointer visibility, character-ROM overlay sprite data reads, gap/alignment
  stop exclusion and recovered duplicate retries, multiplexer
  detection/hazard separation and cross-frame exclusion, deterministic
  ordering/cap/truncation totals, collision opt-in and
  warning/latch-only/geometric-only comparisons, default side-effect-free
  no-latch reads, sampling/bbox/selection warnings, schema/bounds/permissions,
  target resolution/entry synchronization/primary resume/cleanup/timeouts,
  deterministic PNG bytes, confined report/inline behavior, and
  `REQUIRE_VICE`-gated real-VICE probes for overlapping sprites (including
  isolated single-line entry alignment), mid-frame multiplexing, no sprites,
  collision latch opt-in behavior, PAL/NTSC/RSEL geometry and pointer/edge
  cases.

### 9.18 SID analyzer (`sid_analyzer` core and tool contract)

The `sid_analyzer` core module and its exported `sidAnalyzerTool` factory are
part of 3.0.0 and registered in the tool registry. The tool has static
`emulator-control` permission and a JSON schema object with
`additionalProperties: false`; it is never batch-allowlisted. Only C64 and C128
have a SID chip; other machines return `{supported: false, machine, reason}`
before the store, build
or emulator is touched.

**Write-only hardware/VICE limit and spike findings**

- SID registers are write-only on VICE and on real hardware. A VICE 3.9 probe
  wrote voice 1 registers (`$1000` frequency, `$0800` pulse, triangle+gate
  control, ADSR, volume 15), then read `$d400`-`$d418` through the I/O bank
  after the initial stop and again after five further frame stops: both reads
  returned the identical last-written latch bytes
  `[52,18,0,8,17,0,240,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,15]` while the
  oscillator and envelope continued running internally. `SidModel` reported
  value `1` (`8580`). There are no readable oscillator-phase or envelope-level
  registers, and VICE I/O reads expose last-written register values only.
- Register sampling therefore reports **observed-at-sample** register events
  and never claims envelope/oscillator/audio observation from register reads.
  Writes between samples (including brief gate-low retriggers) can be missed;
  every result warns about the write-only limit and the sampling resolution.
  Interruptions are explicitly inferred from observed-at-sample transitions:
  `retrigger-while-gate-held` is reported when control/waveform bits are
  rewritten while the observed gate bit stays set, and may indicate a retrigger
  write between samples rather than proving a physical gate pulse.
- The same VICE 3.9 probe measured conditioned raster-line checkpoint stops:
  80 stops at step 16 over 4 frames took 82 ms (1.02 ms/stop, 0 missed) and
  312 step-1 stops over 1 frame took 172.7 ms (0.55 ms/stop, 0 missed). Based
  on that measurement line mode is capped at **20,000 samples per run**
  (`frames * lines sampled per frame`) and accepted line steps are `1..312`;
  a request above the bound is rejected before any child, checkpoint or
  snapshot is created. The derived wall budget is
  `min(120 s, max(10 s, 2 * expectedEmulatedMs + 4 ms * stopCount + 10 s))`,
  using the same checkpoint/cleanup deadline and 10 s cleanup grace pattern as
  the other v3 sampling tools.

**Request defaults and limits**

- `frames?` defaults to `300` (`1`-`1800`).
- `sampleMode?` defaults to `'frame'` (`'frame'`/`'line'`). In frame mode
  sampling occurs at the frame boundary line (`250` on C64/C128 PAL and NTSC);
  in line mode samples occur at deterministic raster lines
  `0, sampleEvery, 2*sampleEvery, ...` below the profile `linesPerFrame`
  (PAL `312`, NTSC `263`).
- `sampleEvery?` is a positive integer: frame mode defaults to `1` (max
  `1800`) and line mode defaults to `16` (max `312`). When `sampleEvery` is at
  least the profile `linesPerFrame` (for example NTSC `sampleEvery` `264`-`312`)
  the line schedule contains only raster line 0, sampled once per frame; the
  reported interval and warnings use that effective spacing of `linesPerFrame`
  raster lines (`1 / refreshHz`), not the requested `sampleEvery`. An
  intermediate non-sample stop at line 1 separates frames, and warnings state
  that only raster line 0 is sampled and report the effective spacing.
- `voices?` is `1`, `2`, `3` or `'all'` (default `'all'`); only selected
  voices appear in the result `voices` object, while filter/volume summaries
  remain global.
- `detectInterruptions?` defaults to `true`; `false` keeps raw register events
  and note events but omits derived interruptions.
- `maxEvents?` defaults to `5000` and is bounded `1`-`50000`. Stored register
  events across voice events and filter/volume changes are capped in
  deterministic sample/voice order; `totals` retains detected/stored/omitted
  counts and a truncation warning is emitted. Derived note events and
  interruptions are projections of stored events.
- `includeAudio?` defaults to `false`; `seconds?` (greater than 0, at most 60)
  optionally sets the temporary WAV recording duration and requires
  `includeAudio: true` (default recording length follows the analyzed `frames`).
  `path?` is an optional project WAV export path (1-4096 characters) and
  requires `includeAudio: true`; non-`.wav` extensions are rejected and path
  confinement is checked before sampling.
- `target?` defaults to `primary` (`primary`/`isolated`); `resume?` defaults to
  `false` and is rejected when `target` is `isolated`.
- Permissions: static `emulator-control`; `includeAudio: true` dynamically
  requires `emulator-write` (`--full or --agent`) before any snapshot, child or
  sampling work; a project export `path` additionally requires `write`
  (`--project-write`). Register sampling without audio requires no write
  permission.

**Decoding, events and result shape**

- Each sample reads `$d400`-`$d418` through the VICE I/O bank and reads the
  `SidModel` resource once (numeric `0` = 6581, `1`/`2` = 8580; an unavailable
  or unrecognized resource/value degrades to `unknown` with a single warning
  and the 6581 cutoff approximation). Registers are decoded with the existing
  `decodeSidState` helper: 16-bit frequency register to Hz using the 24-bit
  phase-accumulator denominator, plus equal-tempered note name/signed cents,
  12-bit pulse width, waveform/test/ring/sync/gate flags, attack/decay/sustain/
  release indices and approximate ms values, filter cutoff/resonance/routing/
  mode and volume, and PAL/NTSC `clockHz` (`985248`/`1022727`).
- Result shape:
  `{build, serverVersion, machine, videoStandard, model, clockHz, frames, sampleMode, sampleEvery, sampleIntervalSeconds, measurementMethod, sampling, voices, filter, volume, interruptions, totals, audio?, warnings}`.
  `measurementMethod` is `'checkpoint-sid-register-sampling'`.
  `sampling` reports `{sampleMode, sampleEvery, intervalSeconds, linesPerFrame, samplesPerFrame, sampledLines, frameBoundaryLine, samplesRequested, samplesCollected, missedStops, duplicateStops, complete, writeOnlyRegisterReads: true, missedWritesPossible: true}`.
- Per voice summary: `{index, noteEvents, events, interruptions, activeFrames, activePercent, silentFrames, silentPercent, gateRises, gateFalls, retriggers, heldGateChanges, samplesObserved, initial, final}`.
  `activeFrames` counts distinct requested frames where the gate bit was
  observed set at a sample (percent is against requested `frames`); silent
  frames count frames observed silent from waveform-off, volume zero or
  filter-closed routing (`filter.mode === 'off'` with that voice routed through
  the filter). Initial/final decoded observed states include all decoded fields.
- Raw voice events are observed-at-sample transitions: `gate-rise`, `gate-fall`,
  `freq-change` (raw + Hz + note/cents), `waveform-change` (control bits
  excluding gate, before/after flags/control bytes), `pulse-change`,
  `adsr-change`, and `voice-silent`/`voice-audible` transitions with reasons.
  Global `filter-change` and `volume-change` events live in
  `filter.changeEvents` and `volume.changeEvents`; `filter`/`volume` summaries
  carry `initial`, `final`, `changes` and stored `changeEvents`.
- `noteEvents` are gate-derived observed note spans: `note-on` on gate rise
  (with `retrigger` true for any observed gate rise after a prior observed
  gate-on) and `note-off` on gate fall with approximate
  `durationFrames`/`durationSeconds`/`durationSamples` only between observed
  gate transitions (null when no observed start exists). No true envelope
  timeline is claimed.
- Interruption kinds (`detectInterruptions: true`):
  - `held-gate-frequency-change`, `held-gate-waveform-change`: frequency or
    control/waveform bits changed while the gate bit stayed observed set.
  - `retrigger-while-gate-held` (`inferred: true`): control register rewrite
    while the gate bit stayed observed set; may indicate a retrigger write
    between samples.
  - `unexpected-gate-off`: gate fell in the same sample interval as another
    voice register change (compound rewrite), or was observed high at one
    sample and low at the immediately following sample (a single-sample
    observed pulse; the actual high duration between samples is unknown).
  - `voice-silent-while-gated`: observed silence (waveform-off/volume-zero/
    filter-closed) while the gate bit was observed set.
- `totals` is `{samples, events, storedEvents, omittedEvents, noteEvents, storedNoteEvents, interruptions, storedInterruptions}`.
- Build identity/target rules match the other v3 tools: `primary` requires a
  live primary session with a verified running build in the immutable `builds/`
  store; `isolated` prefers the verified running build, otherwise the verified
  last build (warning when both exist and differ), never falls back/mixes
  builds, starts a fresh headless temporary VICE (`textMonitor: false`) from
  the verified PRG/labels, and always stops the child and removes checkpoints
  newest-first within the shared 10 s cleanup grace. `primary` pauses, leaves
  the CPU stopped by default, and resumes only after a fully successful run
  (including optional audio finalization) when `resume: true`; failures and
  foreign stops leave it stopped. C64 isolated entry alignment waits for the
  verified entry stop before frame 0 line sampling so pre-entry boot state is
  not counted.

**Optional audio analysis**

- With `includeAudio: true`, a temporary snapshot is dumped at the sampling
  start (primary after pause or isolated session setup/entry) and handed to
  the existing `sid_audio_record` temporary WAV pipeline (temporary VICE WAV
  child, binary-monitor Quit finalization, existing cleanup). The temporary
  snapshot is deleted in `finally`; project export `path` uses the existing
  confined project WAV writer and requires `write`.
- The returned WAV is parsed with the shared PCM WAV validator and analyzed in
  pure code for normalized `peak` and `rms` (0..1 across all channels),
  `analysis: {audioDerived: true, bitsPerSample, sampleFrames, durationSeconds, peak, rms, peakDbfs, rmsDbfs, clippedSamples, silent, note}`.
  Result `audio` includes `{path, sampleRate, channels, peak, rms, seconds, frames, analysis}`.
  These values are explicitly audio-derived from PCM samples, not
  register-level, oscillator or envelope observations, and add a warning.
- Tests pin pure decode/note naming, exact gate/freq/wave/pulse/ADSR/filter/
  volume events, held-gate inference, unexpected gate-off, silence reasons,
  observed note lengths, voice filtering, active/silent frame accounting,
  maxEvents truncation/warning, write-only warnings, line bounds/validation,
  timeout/foreign-stop/error cleanup, dynamic permission matrix before any
  snapshot/child, WAV peak/RMS math, schema/serialization, unsupported
  machines, and `REQUIRE_VICE`-gated real-VICE probes for the synthetic SID
  sequence (note on/off, freq/waveform/pulse/ADSR/filter/volume fade, held-gate
  retrigger pattern), deterministic line sampling, write-only latch readback,
  optional audio peak/RMS sanity, and cleanup/no stray children.

### 9.19 Keyboard matrix capability (`keyboard_matrix` core and tool contract)

The `keyboard_matrix` core module and its exported `keyboardMatrixTool` factory
are part of 3.0.0 and registered in the tool registry; the tool is not in
`batch_execute`'s allowlist. The tool has static `emulator-control` permission
and a strict JSON schema object.

**VICE 3.9 feasibility result and ruling**

- A mandatory real-VICE spike probed VICE 3.9.0.0 (`x64sc`) binary monitor
  commands, resources and joyport devices with a 6502 program that disables
  IRQs, writes each active-low row mask (`fe fd fb f7 ef df bf 7f`) to `$dc00`
  and records `$dc01` for all eight rows. The complete probes, commands and
  observed bytes are recorded in `docs/spikes/keyboard-matrix-vice39.md`.
- `KEYBOARD_FEED` (0x72) and the text-monitor `keybuf` command only fill the
  KERNAL keyboard buffer (`$0277` held PETSCII `$c1` for `"A"`); every row
  still read `$dc01 = $ff`. Candidate matrix-state resources (`KeyMatrix`,
  `KeyboardMatrix`, `KeyboardState`, `KeyState`, `KeyPressed`, `PressedKeys`,
  `KeysDown`, `KeyboardBuffer`, `KeyBuffer`, `Keybuf`) returned `not exist`
  (error 0x01), and the dumped resource inventory has no key-state resource;
  `KeymapIndex`/`KeyboardMapping` writes left the matrix unchanged.
- `JOYPORT_SET` with Joyport I/O simulation device 37 is not matrix emulation.
  Even neutral (`$1f`) makes every row read `$1f` due to upper-line masking,
  port 1 `$1e` drives the same column low on every row
  (`1e 1e 1e 1e 1e 1e 1e 1e`), port 1 `$00` drives all rows `$00`, and port 2
  `$1e` forces the row line in `$dc00` regardless of the scanned row; keypad
  device 22 had no matrix effect. `JOYPORT_SET` is therefore never mapped as
  keyboard input.
- No verified public VICE 3.9 mechanism exists to drive CIA1 matrix rows and
  columns, and no maintained extension/adaptor is available in scope. The tool
  therefore never fakes input: every schema-valid request (any machine, action
  `down`/`up`/`tap`/`release`, `keys` 1-64 unique safe names, `frames` 1-600,
  `keymap` `c64`/`c128`, `target` `primary`/`isolated`, `resume`) returns
  `{supported: false, machine, reason}`. The reason names VICE 3.9,
  `$dc00/$dc01`, `KEYBOARD_FEED`, points to the spike report and tells callers
  to use `type_text` for BASIC/editor/KERNAL prompts or `joystick_input` for
  joystick-port programs.
- Validation happens before the capability result: missing/empty/duplicate or
  overlong keys, unknown actions, `frames` outside 1-600, invalid keymap/target
  and `resume: true` with `target: "isolated"` are rejected as actionable
  argument errors. No emulator command, frame step, snapshot or child process
  is executed. `type_text` remains unchanged for KERNAL-buffer input and never
  claims matrix-level input.
- A future verified backend (for example a maintained VICE extension/patch) can
  replace the capability gate and implement the planned contract: 8x8
  active-low named keys/row-column coordinates, `down`/`up` persist until
  `release`, `tap` holds exact frames and releases in `finally`, cleanup on
  stop/reset/snapshot/emulator change, and structured
  `{build, serverVersion, keys, matrixState, held, position, backend}` results.
  Until then no input behavior is claimed.

### 9.20 Visual regression (`visual_regression` core and tool contract)

The `visual_regression` core module and its exported `visualRegressionTool`
factory are part of 3.0.0 and registered in the tool registry; the tool is not
in `batch_execute`'s allowlist. The tool has static `read` permission, a strict
JSON schema object with `additionalProperties: false`, and a description of at
most 200 characters.

**Actions and permissions**

| Action              | Permission                                                                                       | Behaviour                                                                                                                                                                                                                                |
| ------------------- | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `compare` (default) | `read`, plus dynamic `emulator-control` (`--emulator-control or --agent`)                        | Capture the live primary VIC-II display/region after optional deterministic timing, validate the approved baseline, diff it and return metrics/pass; writes only an optional cache diff under `diffs/` and never modifies baseline files |
| `approve`           | dynamic `write` (`--project-write`) **and** `emulator-control` (`--emulator-control or --agent`) | Capture the live screen and atomically write the baseline PNG and manifest pair under the project's `tests/visual/`; refuses overwrite unless `force: true`                                                                              |
| `list`              | `read`                                                                                           | List valid baselines under `tests/visual/` without starting VICE or touching files                                                                                                                                                       |
| `delete`            | dynamic `write` (`--project-write`)                                                              | Delete the named confined PNG + manifest pair; refuses missing names, traversal and symlinks                                                                                                                                             |

Dynamic permission checks run before build resolution, capture, filesystem or
artifact side effects. Permission errors name the exact flags:
`Visual regression compare requires the emulator-control permission; start the server with --emulator-control or --agent.`,
`Visual regression approve requires the write permission; start the server with --project-write.`,
`Visual regression approve requires the emulator-control permission; start the server with --emulator-control or --agent.`
and
`Visual regression delete requires the write permission; start the server with --project-write.`
`--agent` never grants project `write`; `list` needs only the static `read`
permission. Live `compare`/`approve` additionally require a live primary MCP
session with a verified running build identity whose immutable artifact is
still present in the build store; they refuse an idle session, missing running
identity, or missing/corrupt build artifact before touching the emulator.
Machines without a VIC-II display (VIC-20, PET, Plus4) fail live capture with
`Visual regression live capture is not supported on <machine>; it requires a
VIC-II display (C64 or C128).` The machine comes from the verified running build
identity and the video standard from the session.

**Request fields and defaults**

- `action?`: `compare` (default), `approve`, `list` or `delete`.
- `name?`: required for `compare`, `approve` and `delete`. Safe flat baseline
  name: 1-80 characters from letters, digits, dot, underscore and dash, starting
  with a letter or digit, not ending with `.png` or `.json`; separators,
  absolute paths, traversal, NUL bytes and unsafe bytes are rejected before any
  path is resolved.
- `region?`: optional display rectangle `{x,y,width,height}` in 320x200 screen
  coordinates (integers, `x >= 0`, `y >= 0`, `width >= 1`, `height >= 1`,
  `x + width <= 320`, `y + height <= 200`). Defaults to the full `320x200`
  display. Capture always runs through `captureRegion` at `scale: 1`, so the
  baseline PNG dimensions are `region.width x region.height`. On `compare`, an
  explicit `region` must equal the manifest region (or omit it); an override
  that differs is rejected before capture.
- `masks?`: optional array of up to 256 rectangles `{x,y,width,height}` in
  captured-image (region-local) pixel coordinates; every mask must be an
  integer rectangle with `width/height >= 1` that fits inside the captured PNG
  (`x + width <= width`, `y + height <= height`). On `approve` the masks are
  stored in the manifest; on `compare` an explicit `masks` array overrides the
  manifest masks for that comparison only and is validated against the baseline
  dimensions. Masked pixels are treated as unchanged baseline data: they are
  excluded from changed-pixel counts, percent, bounding box, rows, max channel
  delta and diff highlighting. `totalPixels` remains the full image area.
- `tolerance?`: optional object `{channelDelta?, maxChangedPixels?, maxPercent?}`.
  `channelDelta` is an integer 0-255 (default 0), `maxChangedPixels` an integer
  0-64000 (default 0) and `maxPercent` a finite number 0-100 (default 0). On
  `approve`, omitted fields default to 0 and the complete tolerance is stored in
  the manifest. On `compare`, omitted fields keep the manifest values and any
  provided fields override them for that comparison only without modifying the
  baseline. `channelDelta` uses the `diffPng` rule: a pixel changes when its
  largest absolute R/G/B channel delta is **strictly greater** than
  `channelDelta`. Masked pixels excluded, comparison passes iff
  `changedPixels <= maxChangedPixels` **and**
  `changedPercent <= maxPercent`; reported `changedPercent` is
  `changedPixels / (width * height) * 100` rounded to four decimal places like
  `diffPng`. Row counts and bounding boxes use image coordinates.
- `after?` (canonical roadmap field): optional deterministic timing object
  `{frames?, align?}`; `frames` is an integer 0-3600 (default 0) and `align` a
  boolean (default `true`). When `after` is omitted, capture runs immediately
  (the CPU is paused only while the screen is read and restored if it was
  running). When `after` is present, the machine is paused, aligned to the active
  frame boundary when `align: true`, advanced exactly `frames` boundaries in
  chunks of at most 1000 using `frameAdvance({align, resume:false})` with
  cleanup of its temporary checkpoint, then captured; a foreign breakpoint
  stopping the advance fails with an actionable error. A machine that was
  running resumes afterwards (including after a failed capture); a machine that
  was stopped stays stopped like `withResume`. Top-level `frames?` and `align?`
  are accepted as aliases only when `after` is omitted; combining them with
  `after` is rejected.
- `force?` (default `false`): on `approve` allows overwriting an existing
  baseline pair; on `compare` allows comparing when the manifest's machine and/or
  video standard differs from the current verified session, emitting a warning
  for each mismatch. `force` never bypasses manifest/PNG integrity checks,
  path/symlink confinement, name validation or `requireSameBuild`.
- `requireSameBuild?` (default `false`): when true, compares the manifest's
  `createdWithBuild` `{buildId,prgSha256}` with the current verified running
  build and refuses on either difference with an actionable error naming both
  values; it is not bypassed by `force`. `createdWithBuild` is provenance only:
  visual comparisons never pin, restore or execute the old build's PRG, and all
  captures run the current verified running session. The result reports both the
  current `build` and `baselineBuild` provenance.
- `includeDiff?` (default `true`): render the highlighted diff PNG and store it
  under the artifact cache `diffs/` at the deterministic content-addressed name
  `visual-<name>-<first-16-hex-of-diff-sha256>.png` (repeating an identical
  compare yields the same path/bytes; `pruneCaptures` runs best effort
  afterwards), returning `diff: {path,id,bytes,width,height,sha256}`. Set false
  to skip diff rendering/storage and any inline diff image.
- `includeImage?` (default `false`): inline the current captured PNG on
  `compare` (before the diff image in `__mcpImages`) or the captured baseline PNG
  on `approve`. Inline images are capped at **2** (current + diff) and each must
  be at most **1 MiB**; oversized images are omitted with a warning and
  `imagesOmitted: true`. When neither `includeImage` nor `includeDiff` requests
  an image (or on `approve` without `includeImage`), `__mcpImages` and
  `imagesOmitted` are omitted. `list`/`delete` never return images, and failures
  never leak images.

**Baseline layout and manifest**

Baselines live in the open project at `tests/visual/<name>.png` and
`tests/visual/<name>.json` (schemaVersion 1). Files are written with mode `0600`
(newly created directories use `0700`) through same-directory exclusive temporary
files. `approve` refuses overwrite without `force: true`; with `force` it backs
up existing pair files, atomically renames both temporary files into place,
restores the backups on failure and removes temporary files, so a failure never
leaves a partial pair. Existing symlinks or non-file targets are refused even
with `force`. `compare` never writes or rewrites baseline files, and neither
`approve`/`compare` nor `delete` modifies project source/game files.

```json
{
  "schemaVersion": 1,
  "name": "title",
  "png": "title.png",
  "sha256": "<hex sha256 of the exact PNG bytes>",
  "width": 320,
  "height": 200,
  "region": { "x": 0, "y": 0, "width": 320, "height": 200 },
  "machine": "c64",
  "videoStandard": "PAL",
  "createdWithBuild": { "buildId": "<64 hex>", "prgSha256": "<64 hex>" },
  "tolerance": { "channelDelta": 0, "maxChangedPixels": 0, "maxPercent": 0 },
  "masks": [{ "x": 0, "y": 0, "width": 8, "height": 8 }],
  "approvedAt": "2026-02-03T04:05:06.000Z",
  "approvedBy": "local"
}
```

`approve` records the deterministic UTC clock time in `approvedAt`, `local` in
`approvedBy`, the verified running build's `{buildId,prgSha256}` in
`createdWithBuild`, the running build's machine, the session video standard,
the selected region, normalized tolerance, validated masks, PNG dimensions,
exact byte SHA-256 and relative PNG file name. `createdWithBuild` is provenance
only; baseline comparisons do not pin old builds.

Manifest validation is strict and rejects malformed or tampered baselines with
an actionable one-sentence error: every field/type must be present (unknown
fields rejected), `schemaVersion` must be 1, `name` must match the requested
baseline, `png` must be the confined relative `<name>.png` inside `tests/visual`
(no absolute paths, traversal or other names), `sha256` must be 64 lowercase
hex characters matching the actual PNG bytes, `region` must fit the 320x200
display, `width`/`height` must equal both the region dimensions and the decoded
PNG dimensions, `machine` must be a known machine id, `videoStandard` `PAL` or
`NTSC`, `createdWithBuild` must contain 64-hex `buildId`/`prgSha256`, tolerance
fields and ranges must be valid, masks must fit inside the PNG, and
`approvedAt`/`approvedBy` must be valid. Any symlink in the `tests`/`tests/visual`
path components or in the PNG/manifest target is rejected, as is any realpath
escape outside the project. On `compare`, a manifest machine or video-standard
mismatch refuses before capture unless `force: true` (which warns);
`requireSameBuild` mismatch refuses regardless of `force`.

**Action result shapes**

- `compare` returns
  `{action:'compare', ok: pass, pass, build, serverVersion, machine, videoStandard, name, baseline, baselineBuild, current:{build, sha256, width, height}, metrics:{changedPixels, changedPercent, totalPixels, maxChannelDelta, bbox, rows}, thresholds:{channelDelta,maxChangedPixels,maxPercent}, masks, diff?:{path,id,bytes,width,height,sha256}, warnings, __mcpImages?, imagesOmitted?}`.
  `baseline` is the validated manifest plus absolute `pngPath` and
  `manifestPath`; `baselineBuild` is `createdWithBuild`. `ok` mirrors `pass`.
  Comparing a missing baseline, malformed/tampered manifest or PNG, symlink,
  unsupported machine or mismatched context fails as an error; a changed screen
  is a successful tool call with `pass: false`/`ok: false`. Comparing existing
  screenshot artifacts is not implemented; `compare` always captures the live
  primary screen.
- `approve` returns
  `{action:'approve', ok:true, build, serverVersion, machine, videoStandard, name, baseline:<manifest with pngPath/manifestPath>, overwritten, warnings, __mcpImages?, imagesOmitted?}`.
  `overwritten` is true only when a forced approve replaced existing files. The
  capture PNG is validated (valid PNG and exact region dimensions) before any
  file is written; invalid capture, invalid options, conflict without `force` or
  capture failure leaves no baseline files or temporary files behind.
- `list` returns
  `{action:'list', ok:true, build: <running or last verified BuildIdentity or null>, serverVersion, baselines:[...], warnings:[...]}`.
  `baselines` are validated manifests (sorted by name) with `pngPath` and
  `manifestPath`; corrupt/invalid manifests, missing counterpart files, orphan
  PNGs and symlinked entries are skipped with warnings rather than throwing,
  while unrelated stray files are ignored. A missing `tests/visual` directory
  lists empty; symlinked `tests`/`tests/visual` directories are rejected. `list`
  runs no emulator commands and never mutates files.
- `delete` returns
  `{action:'delete', ok:true, build, serverVersion, name, deleted:{pngPath,manifestPath}, warnings}`.
  It requires `write`, validates the name, rejects traversal/symlinks/confined
  escapes and refuses a missing baseline; both existing files are renamed to
  hidden same-directory temporaries (restored on rename failure) then removed,
  with a warning if only one counterpart existed.

**Limits and examples**

- Limits: name 1-80 safe characters; region inside 320x200; masks up to 256
  image-local rectangles; `after.frames` 0-3600; tolerance ranges above; inline
  images at most 2 and 1 MiB each; `diffs/` retains the existing 500-file /
  200 MB prune policy. VIC-20/PET/Plus4 live capture returns the capability error
  above; missing text-monitor/checkpoint support surfaces the underlying
  `frame_advance` error when deterministic timing is requested.

```text
visual_regression { "action": "approve", "name": "title", "after": { "frames": 30, "align": true } }
visual_regression { "name": "title", "after": { "frames": 30 }, "includeDiff": true, "includeImage": true }
visual_regression { "name": "title", "tolerance": { "channelDelta": 8, "maxChangedPixels": 12, "maxPercent": 0.5 }, "masks": [{ "x": 0, "y": 0, "width": 8, "height": 8 }] }
visual_regression { "action": "list" }
visual_regression { "action": "delete", "name": "title" }
```

### 9.21 Performance regression (`performance_regression` core and tool contract)

The `performance_regression` core module and its exported
`performanceRegressionTool` factory are part of 3.0.0 and registered in the tool
registry; the tool is not in `batch_execute`'s allowlist. The tool has static
`emulator-control` permission, a strict JSON schema object with
`additionalProperties: false`, and a description of at most 200 characters. It
compares deterministic **emulated**
metrics only; host wall time is never compared.

**Actions and permissions**

| Action              | Permission                                                                              | Behaviour                                                                                                                                                                                                 |
| ------------------- | --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `compare` (default) | static `emulator-control`, dynamic `emulator-control` (`--emulator-control or --agent`) | Verify the baseline manifest and pinned PRG, resolve and verify the candidate build, measure both builds in isolated fresh-boot temporary VICE sessions, compare thresholds and return regressions/report |
| `save_baseline`     | static `emulator-control`, dynamic `emulator-control` (`--emulator-control or --agent`) | Measure the selected build (candidate source) and atomically save `benchmarks/<name>.json` plus pinned `benchmarks/<name>-<buildId>.prg`; refuses overwrite                                               |
| `list`              | static `emulator-control` (read-only; no dynamic check)                                 | List valid baselines with provenance/metrics and skip corrupt or orphan entries with warnings; never starts VICE or writes files                                                                          |
| `delete`            | static `emulator-control`, dynamic `write` (`--project-write`)                          | Delete the named manifest and pinned PRG after permission/name confinement checks; refuses missing baselines and symlinks                                                                                 |

Dynamic checks and export-target preflight run before candidate resolution,
measurement sessions, baseline writes, artifact cache reports or report
exports. Error messages name the exact flags:
`Performance regression compare requires the emulator-control permission; start the server with --emulator-control or --agent.`,
`Performance regression save_baseline requires the emulator-control permission; start the server with --emulator-control or --agent.`,
`Performance regression delete requires the write permission; start the server with --project-write.`
and
`Performance regression project export requires the write permission; start the server with --project-write.`
`--agent` never grants project `write`. `compare` and `save_baseline` accept
`exportPath` only with dynamic `write`; `includeReport` writes the JSON report
to the artifact cache `reports/` and needs no project-write. `list` and `delete`
reject `exportPath` and `includeReport` instead of ignoring them. Before any
measurement, baseline write or cache report artifact, `exportPath` is
preflighted: an existing symlink or non-regular target is refused, and every
existing parent component must be a real directory (not a symlink or file)
whose resolved path stays inside the project directory; missing parent
directories are created only at write time, and the final write re-checks the
target to close TOCTOU races. Missing/tampered baselines are refused before any
measurement session starts, so a candidate is never executed as the baseline.

**Request fields and defaults**

- `action?`: `compare` (default), `save_baseline`, `list` or `delete`.
- `baseline?` / `name?`: baseline name, required for `compare`, `save_baseline`
  and `delete` (alias fields; if both are supplied they must match). Safe flat
  name: 1-48 characters from letters, digits, dot, underscore and dash, starting
  with a letter or digit, not ending in `.json` or `.prg`; separators, absolute
  paths, traversal, NUL bytes and unsafe bytes are rejected before any path is
  resolved.
- `candidate?`: `last_build` (default), `running` or `build_id`. `running`
  reads the live primary session's verified build identity and immutable build
  artifact without touching primary inputs/memory/CPU; `build_id` requires
  `buildId` and loading/verifying that immutable build (missing/corrupt store
  artifacts refuse before any temporary session starts). Supplying `buildId`
  without `candidate` implies `build_id`; combining `buildId` with another
  explicit candidate is rejected. For `save_baseline`, this selects the build
  being pinned and measured.
- `scenario?`: confined project/artifact path to a scenario JSON workload file
  (at most 1 MB, schemas below). `replay?`: stored `input_replay` id. They are
  mutually exclusive. Scenario workload files support the fresh-boot subset
  `waitFrames` (1-3600), `joystick` (`port`, `action`, button booleans,
  `frames`), and `label` steps; total scenario frames must be 1-3600. Keyboard
  steps report the `keyboard_matrix` capability error; `restore`/`checkpoint`
  snapshot steps are refused with fresh-boot guidance; other roadmap scenario
  ops (`capture`/`assert`/`measure`/`endMeasure`) are rejected as unsupported
  performance workload steps, so use `gameplay_test` scenarios for them.
  Scenario path components/targets are confined and symlinks are rejected.
- `frames?`: integer 1-3600, default 120. For frames workloads it is the
  measured frame count; replay and scenario workloads use their own frame count
  after validation (the default/explicit `frames` value is still schema-checked
  and the effective workload frame count is reported in `workload`).
- `warmupFrames?`: integer 0-120, default 2. Fresh-boot warmup frames run and
  are excluded before measurement starts for baseline and candidate alike.
- `videoStandard?`: `PAL` or `NTSC`; defaults to the session video standard
  (PAL unless configured/project start uses NTSC). Replay workloads require the
  replay's recorded video standard and reject conflicting requests.
- `model?`: optional single-line VICE machine model (1-64 chars) shared by both
  runs. Replay workloads reject a model that conflicts with or was absent from
  the recorded replay.
- `boundaryLine?`: optional integer VIC-II raster frame boundary for both runs;
  default 250 and validated inside `1..linesPerFrame-1` for the selected video
  standard. Frames/replay/scenario measurement requires C64/C128 VIC-II
  geometry; other machines return an explicit capability error.
- `metrics?`: optional non-empty unique subset of `frameBudget`, `profile`,
  `overruns`, `heatmapPeak`, `sid`; omitted defaults to
  `["frameBudget","overruns","profile"]`. Explicit `frameBudget`/`overruns`
  require a configured marker; with default metrics and no marker those metrics
  are reported `{available:false, reason}` with a warning instead of failing
  the whole comparison.
- `thresholds?`: optional object `{frameBudgetRegressionPercent?,
totalCyclesRegressionPercent?, routineRegressionPercent?,
maxOverrunFramesDelta?}`. Defaults: 5% for average/peak frame-budget work
  cycles, 5% for total emulated cycles, and absolute delta 0 for overrun
  frames. Percentages are finite non-negative numbers; `maxOverrunFramesDelta`
  is a non-negative integer (VICE 3.9 instruction-granular marker stops can
  shift frame-budget work cycles and overrun counts slightly between fresh
  boots; use a phase-stable marker or raise this tolerance, for example to `1`,
  for identical-build comparisons); `routineRegressionPercent` maps a routine symbol
  or address to a non-negative percent (at most 100 entries; keys are 1-128
  single-line characters without NUL/newline bytes). Address keys accept
  case-insensitive `$`/`0x`/`0X`-prefixed hex with optional leading zeros
  (`$0828`, `$828`, `0x0828`, `0X828`), plain 4-digit zero-padded hex (`0828`),
  or decimal (`"2088"`); symbols match the displayed profile symbol. The JSON
  Schema enforces the key `minLength`/`maxLength`/newline pattern through
  `propertyNames`, while cross-field runtime rules (including that supplying
  `buildId` with an omitted `candidate` implies `build_id` even though the
  schema default is `last_build`) are documented in the schema `$comment`.
  `save_baseline` stores resolved thresholds in the manifest; `compare` uses
  the baseline's stored thresholds when omitted and merges any provided fields
  over them (thresholds are not part of the workload hash).
- `allowViceVersionMismatch?`: boolean default `false`. If the recorded
  baseline VICE version differs from either measured run's VICE version (or the
  two measured runs disagree), comparison refuses with an actionable error
  unless this is `true`, in which case a warning reports all three versions.
  Baseline/candidate toolchain differences are always reported as warnings.
- `includeReport?`: boolean default `false` (`compare`/`save_baseline` only;
  rejected for `list`/`delete`); writes a deterministic JSON report
  (`schemaVersion: 1`, `tool: "performance_regression"`) under artifact cache
  `reports/performance…json` and returns `reportPath`/`reportArtifact`.
- `exportPath?`: optional project-confined path for the same JSON report
  (`compare`/`save_baseline` only; rejected for `list`/`delete`; atomic
  temp+rename, mode `0600`, preflighted before measurement/baseline/cache
  writes and re-checked at write time, refuses symlink targets and
  symlink/non-directory parent chains, overwrites only regular files) and
  returns it as `reportPath`; requires `write` (`--project-write`). When both
  `includeReport` and `exportPath` are provided, the cache artifact is also
  returned as `reportArtifact`/`reportArtifactPath` while `reportPath` is the
  project export path.

**Workload execution and determinism**

Every measurement pass starts a fresh temporary headless VICE session from the
verified immutable PRG (never a cross-build snapshot), boots/starts the program
at its entry, aligns to the configured raster boundary line, runs warmup frames,
then executes the workload:

1. `replay`: a stored `input_replay` with `start.kind === "fresh"`; frame
   events/joystick inputs are applied from fresh boot and the recorded
   `frames`, `boundaryLine`, `videoStandard` and optional `model` are validated
   against the workload context. Snapshot-start replays are refused with
   guidance to use fresh boot. Keyboard events require a verified
   `keyboard_matrix` capability (unavailable on VICE 3.9).
2. `scenario`: a confined scenario JSON file executed with `waitFrames`,
   `joystick` (set/press/release; `press` holds for exactly its frame count and
   always releases in `finally`) and `label` from fresh boot; held joystick
   inputs and the Joyport simulation device resource are restored in cleanup.
3. `frames`: deterministic fresh-boot frames, optionally with the configured
   `testing.frameBudget.marker` (pc symbol/address or memoryWrite
   range/value/mask) used to measure per-frame work cycles and overrun metrics.
   Marker rules match `frame_budget`: one marker per measured frame verified in
   strict mode by checkpoint events; marker checkpoints, boundary checkpoints
   and entry breakpoints are removed in `finally`.

VICE 3.9 stops at instruction granularity, so a marker inside a raster-polling
or otherwise jitter-prone loop can land a few cycles differently between fresh
boots; when that marker sits near the frame budget, average/peak work cycles
and `overrunFrames` can shift slightly (for example 0↔1) even for an identical
build. Complete-frame `totalCycles` remains exact for the workload geometry.
For identical-build comparisons, use a phase-stable marker (for example a
hardware raster IRQ or fixed-cycle offset) or an appropriate
`maxOverrunFramesDelta` tolerance (for example `1`); the default remains `0`
and product threshold semantics are unchanged.

Replay/scenario workloads also collect marker metrics when a marker is
configured and frame-budget/overrun metrics are requested; one closing frame
window captures the final marker interval. Baseline and candidate always share
the same machine, model, video standard, boundary line, warmup, marker and
workload hash. The workload hash is SHA-256 over canonical JSON of the workload
definition (kind, frames, warmup, boundary line, video standard, model, marker,
replay id/sha256/frames or scenario name/sha256/frames). `compare` refuses when
the requested workload hash differs from the stored baseline workload hash
(actionable error names both summaries), so a baseline is never compared
against a different workload silently.

Temporary sessions are headless and isolated: the primary MCP VICE session is
never started, paused, resumed, stepped or read by performance measurement.
Cleanup runs in `finally` on every success/failure/timeout path: profiler off,
joystick release, checkpoint removal, and temporary child stop within the
shared 10-second cleanup grace. Each pass has a wall deadline derived from
frames/refresh rate (10-second floor, 120-second cap); timeout still attempts
bounded cleanup and returns an actionable timeout error.

**Metrics**

Each measured snapshot has `schemaVersion: 1`, always reports `totalCycles`
(exact emulated cycles for the measured full frames: frames ×
cyclesPerLine × linesPerFrame), and includes only requested metric groups:

- `frameBudget` (`available: true`): `{framesMeasured, avgWorkCycles,
minWorkCycles, peakWorkCycles, overrunFrames, overrunCycles,
peakOverrunCycles, budgetCycles, budgetModel:"geometry"}`. Work cycles are
  checkpoint-timestamp differences between successive marker events; overrun =
  `max(0, workCycles - geometryFrameCycles)` (PAL 19,656 / NTSC 17,095 total
  VIC-II bus cycles; badline/sprite DMA cycle steals are not modelled and a
  warning says so). Marker checkpoints stop at instruction granularity, so
  work cycles and overrun counts near the budget can jitter slightly between
  fresh boots; `totalCycles` for complete measured frames stays deterministic.
  Missing marker config returns `{available:false,
reason:"no testing.frameBudget.marker is configured"}` plus a warning when
  frame metrics were only defaulted; explicit requests required a marker.
- `profile` (`available: true` when the VICE text monitor is available):
  aggregate `{frames, totalCycles, profiledCycles, routineCount, routines,
perFrame?, perFrameTruncated?, coverageNote?}` from VICE `profile flat 500`.
  `routines` contains at most 100 entries sorted by self cycles with
  `{address, symbol?, offset?, totalCycles, selfCycles, totalPercent,
selfPercent}`; percentages for the merged aggregate are relative to
  aggregate self cycles. The top-100 cap applies only to the serialized and
  reported `routines` array: the measurement keeps the full parsed routine map
  in memory for routine-threshold lookup/evaluation, so a routine below the top
  100 can still trigger a regression threshold (with a truncation warning
  noting that the reported array was capped). Symbol/offset attribution is only
  applied to profile rows whose address falls inside the workload PRG's loaded
  address range (`loadAddress`..`loadAddress+payloadLength`), avoiding
  misleading offsets for VICE 3.9's opaque top-level function identifiers;
  routine thresholds can therefore target JSR-called routine
  addresses/symbols (or hex addresses) and rows outside the PRG range remain
  valid but symbol-less. Per-frame profile rows are capped at the first 32
  measured frames and at most 50 routines per frame (`perFrameTruncated: true`
  with a warning naming the applicable cap whenever either the frame cap trims
  frames or the routine cap trims routines in a frame). If the text monitor is
  unavailable or a profiler command fails, `profile` is
  `{available:false, reason}` with a warning and never substituted with 0;
  `coverageNote` reports when profiled self cycles differ from emulated cycles.
- `overruns`: uses the same available `frameBudget` group; overrun frame/cycle
  deltas are compared separately.
- Optional `sid`/`heatmapPeak` metrics: `sid` when requested samples the 25 SID register bytes at
  measurement start and each measured frame boundary through the I/O bank,
  reporting `{available:true, method:"frame-boundary-register-sampling",
resolution:"frame-boundary", samples, changedSamples, maxActiveVoices}` plus
  a warning that writes between frame boundaries can be missed; read failures
  produce `{available:false, reason}` and a warning. `heatmapPeak` is accepted
  but currently reports `{available:false, reason}` with a warning directing
  callers to `raster_heatmap` rather than faking a raster-line sample.
  Unrequested groups are omitted, and unavailable groups are never reported as
  zero.

**Thresholds, regressions and result shapes**

For each compared numeric metric, `delta = candidate - baseline` and, when
baseline is non-zero, `percent = round6(delta / baseline * 100)`. A metric
exceeds a threshold only when strictly greater (`percent > threshold` for
percent-threshold metrics, or `delta > maxOverrunFramesDelta` for the
absolute-delta overrun-frames metric; equality passes), producing an entry
`{metric, baseline, candidate, delta, percent, threshold, severity:"fail"}` and
`ok:false`. For percent-threshold metrics, a zero baseline reports
`percent: null`, the absolute `delta` and a note/warning (`severity:"warn"`,
`ok` remains true) without division by zero or Infinity. The absolute-delta
`frameBudget.overrunFrames` metric is still enforced with a zero baseline:
`delta > maxOverrunFramesDelta` fails (`severity:"fail"`, `ok:false`) even when
the baseline is 0 (for example baseline 0, candidate 1 with the default
threshold 0), `delta == maxOverrunFramesDelta` passes, and `percent` stays
`null` with an explanatory note. Unavailable metrics (for example unavailable
frameBudget/profile) produce `baseline`/`candidate` marked `"unavailable"`,
`delta: null`, `percent: null`, `severity:"warn"` with a warning, and never
fail. Compared metric names are `totalCycles`, `frameBudget.avgWorkCycles`,
`frameBudget.peakWorkCycles` (both use `frameBudgetRegressionPercent`),
`frameBudget.overrunFrames` (absolute delta vs `maxOverrunFramesDelta`),
`profile.routine.<key>.totalCycles` (each `routineRegressionPercent` key), and
informational `frameBudget.overrunCycles` in top-level `metrics` without a
fail threshold.

`compare` returns
`{action:"compare", ok, build:<candidate BuildIdentity>, serverVersion,
baseline:{identity, artifactRef, metrics, viceVersion, measuredViceVersion,
machine, model?, videoStandard, workloadHash, thresholds, createdAt},
candidate:{identity, metrics, viceVersion, machine, model?, videoStandard,
workloadHash}, thresholds, workload, metrics:<comparison map>, regressions,
warnings, reportPath?, reportArtifact?, reportArtifactPath?}`.
`baseline.metrics` and `candidate.metrics` are the fresh measurements from the
pinned baseline PRG and candidate PRG used for the fair same-session A/B
comparison; the saved manifest retains the baseline's original metrics.
Top-level `metrics` is the comparison map keyed by metric name with
`{baseline, candidate, delta, percent, status, threshold?, note?}` plus
`routines` keyed by routine threshold key. `regressions` lists only exceeded
thresholds and unavailable/zero-baseline warnings in deterministic order.

`save_baseline` returns `{action:"save_baseline", ok:true, build, serverVersion,
baseline:{identity, artifactRef, metrics, viceVersion, machine, model?,
videoStandard, workloadHash, thresholds, createdAt}, thresholds, workload,
metrics, warnings, reportPath?, reportArtifact?, reportArtifactPath?}`.
`list` returns `{action:"list", ok:true, build:<running or last verified build
or null>, serverVersion, baselines:[{name, buildId, prgSha256, machine, model?,
videoStandard, viceVersion, serverVersion, workload, thresholds, createdAt,
metrics, artifactRef}], warnings}`. `delete` returns `{action:"delete", ok:true,
build, serverVersion, name, deleted:{manifestPath?, prgPath?}, warnings}`.

**Baseline layout and manifest**

`benchmarks/<name>.json` and `benchmarks/<name>-<buildId>.prg` are written with
mode `0600` (directory mode `0700`) via exclusive same-directory temporary
files then atomic links, refusing overwrite and any symlink in the benchmarks
path; the pinned PRG is an exact immutable copy verified against the build
identity hash/length/header before writing. The manifest is strict
`schemaVersion: 1` JSON:

```json
{
  "schemaVersion": 1,
  "name": "speed",
  "build": { "schemaVersion": 1, "buildId": "…", "prgSha256": "…" },
  "labels": { "main": 2064, "marker": 2079 },
  "pinnedPrg": {
    "file": "speed-<buildId>.prg",
    "sha256": "<exact PRG sha256>",
    "bytes": 49
  },
  "machine": "c64",
  "model": "c64c",
  "videoStandard": "PAL",
  "viceVersion": "3.9.0",
  "workload": {
    "kind": "frames",
    "frames": 120,
    "warmupFrames": 2,
    "boundaryLine": 250,
    "videoStandard": "PAL",
    "marker": { "kind": "pc", "symbol": "marker" },
    "hash": "<workload sha256>"
  },
  "thresholds": {
    "frameBudgetRegressionPercent": 5,
    "totalCyclesRegressionPercent": 5,
    "maxOverrunFramesDelta": 0
  },
  "metrics": { "schemaVersion": 1, "totalCycles": 2358720 },
  "createdAt": "2026-02-03T04:05:06.000Z",
  "serverVersion": "3.0.0"
}
```

Manifest validation rejects unknown fields, wrong names, malformed build
identity, label/hash mismatch, wrong/missing pinned file or hash, invalid
machine/video standard/model, invalid workload hash, missing thresholds, and
malformed metrics; missing/corrupt manifest or missing/hash-mismatched pinned
PRG errors are actionable and occur before any VICE spawn. `list` skips corrupt
manifests and orphans with warnings; `delete` removes the manifest and matching
pinned PRG(s), restoring renamed files on failure and warning about corrupt
manifests or missing counterparts. `builds/` pruning must retain builds
referenced by performance pins (baseline runs use their own pinned PRG copy,
so pruning the build store does not destroy a saved baseline).

**Limits and examples**

- Limits: baseline name 1-48 safe chars; frames 1-3600; warmup 0-120; scenario
  ≤1 MB/1000 steps; profile output capped at 100 aggregate routines, 32
  per-frame rows, 50 routines per frame row; SID sampling ≤1 sample/frame;
  payload/report JSON deterministic; temporary child cleanup grace 10 s and
  measurement wall cap 120 s. Per-frame frame-budget work cycles and overrun
  counts can vary slightly between fresh boots at instruction-granular VICE
  3.9 marker stops (especially for polling markers near the budget); use a
  phase-stable marker or an explicit `maxOverrunFramesDelta` tolerance (for
  example `1`) for identical-build comparisons. Total emulated cycles for
  complete measured frames are deterministic. C64/C128 are supported;
  VIC-20/PET/Plus4 return an explicit capability error. VICE 3.9's
  `keyboard_matrix` capability is unavailable, so keyboard replay/scenario
  steps are rejected.

```text
performance_regression { "action": "save_baseline", "name": "speed", "frames": 120, "warmupFrames": 2 }
performance_regression { "action": "compare", "baseline": "speed", "candidate": "last_build", "thresholds": { "frameBudgetRegressionPercent": 5, "routineRegressionPercent": { "busy": 50 } } }
performance_regression { "baseline": "speed", "candidate": "build_id", "buildId": "<64 hex>", "allowViceVersionMismatch": false, "includeReport": true, "exportPath": "reports/speed.json" }
performance_regression { "action": "save_baseline", "name": "drive", "scenario": "tests/scenarios/drive.json", "metrics": ["frameBudget", "overruns", "profile"] }
performance_regression { "action": "save_baseline", "name": "replay-speed", "replay": "drive-replay", "metrics": ["profile"] }
performance_regression { "action": "list" }
performance_regression { "action": "delete", "baseline": "speed" }
```

### 9.22 Test reports (`test_report` core and tool contract)

`test_report` collects deterministic test results and evidence into a
self-contained HTML report plus a stable JSON manifest. The tool is registered
in 3.0.0 and is never batch-allowlisted. Its static permission is `read`:
artifact-cache report writes are allowed with `read`, while a project export
(`exportPath`) dynamically requires `write` (`--project-write`).

**Request**

`{action:"start"|"finish"|"abort"|"generate"|"list", name?, title?, results?,
includeImages? (default true), maxArtifactBytes? (default 25 MiB, 0-100 MiB),
exportPath?, maxReports? (default 20, 1-200), maxReportAgeDays? (default 30,
1-3650)}`.

- `name?`: optional display name and safe runId slug; `title?`: optional display
  title. Both are HTML/JSON escaped, not used raw as file names.
- `results?`: explicit upstream results accepted only for `generate`
  (≤500 entries). Each entry is schema-limited:
  `{tool (1-120 chars), timestamp? (ISO), build? (build identity or null),
ok (required boolean), summary? (≤2000), warnings? (≤100 entries of ≤1000
chars), evidenceRefs? (≤100 strings of 1-1000 chars), details? (JSON object,
≤64 KiB, nesting depth ≤12)}`. Unknown fields are rejected. Explicit result
  timestamps default to the report `createdAt`; unknown builds are `null`.
- `includeImages?` / `maxArtifactBytes?`: PNG evidence embedding policy;
  `maxArtifactBytes` bounds the total raw bytes of embedded PNGs.
- `exportPath?`: project directory to receive `report.html`, `report.json` and
  `assets/`; only `finish`/`generate`, gated by `write` with the exact message
  `Test report project export requires the write permission; start the server
with --project-write.` The target must be inside the project, its parent
  chain must not contain symlinks, the target must be a directory if it already
  exists, and every planned output (`report.html`, `report.json`, the `assets/`
  directory and each planned `assets/<name>` file) is preflighted as a
  regular non-symlink file if present (the empty `assets/` directory is still
  validated/created). The preflight runs before any cache report write and is
  re-checked at write time; all export files are staged as temporary files and
  then renamed, cleaning temporaries on failure.
- `maxReports?` / `maxReportAgeDays?`: retention override for pruning on
  `finish`/`generate`.

**Active run lifecycle and collection**

- `start` creates a safe unique `runId` in session memory only and starts
  collecting results; only one run may be active at once. An unfinished run is
  discarded by `abort`, project switch, `dispose`, or server stop — no partial
  report is ever written.
- `finish` requires an active run, writes
  `reports/<runId>/{report.html,report.json,assets/}` atomically by renaming a
  staged directory plus the optional project export, and clears the active run
  only after both cache persistence and project export succeed. If a project
  export fails after the cache bundle was written, the new cache bundle is
  removed and the active run is preserved for retry or `abort`; `generate`
  likewise removes its cache bundle on export failure. On success it returns
  `reportPath`, `reportJsonPath`, `assetsPath`, `reportDir`, summary counts and
  artifact descriptors. `abort` discards the active run without writing
  (idempotent: returns `aborted:false` when none is active). `finish` without an
  active run returns an actionable error.
- `generate` requires no active run and accepts explicit `results` (default
  empty); it does not disturb an active run.
- `list` reads stored bundles under `reports/`, ignores unrelated flat report
  files, returns newest-first metadata, and degrades missing/corrupt/malformed
  bundles into warnings rather than crashing.

The tool dispatch hook automatically records every completed and failed call
to a result-producing tool while a run is active (no per-call opt-in). Collected
tools are `assert_memory`, `pal_ntsc_test`,
`screenshot_sequence`, `screen_diff`, `gameplay_test`, `frame_budget`,
`visual_regression`, `performance_regression`, `input_replay` (only `verify`),
and `batch_execute`. `visual_regression`/`performance_regression` `list` and
`delete` calls are ignored; `test_report` itself and all admin/control tools are
never recorded. A failed collected tool call is recorded with `ok:false` and its
error as the summary. `batch_execute` child results are flattened one level only
in step order (including failed collected children); the batch envelope itself
is not recorded, nested batches are rejected by the batch policy, and non-collected
children are ignored. Future tools are handled gracefully: unknown names are
ignored and `gameplay_test` results normalize from their result shape.
The collector caps a run at 500 results (adding a run warning when capped).

**Result entries and JSON manifest**

Each normalized result entry has `{tool, timestamp, build, ok, summary,
warnings, evidenceRefs}` plus optional `details` with selected metrics,
assertions, captures, replay/benchmark pointers or sanitized generic fields
(no inline image data/Buffers). Normalization derives `ok`/summary/warnings/
`evidenceRefs` from each tool's real result shape (for example `assert_memory`
requires every assertion to pass, `frame_budget` is `ok:false` when
`overrunFrames > 0`, `screenshot_sequence` collects capture/manifest paths,
`screen_diff` collects `diffPath`, `visual_regression`/`performance_regression`
preserve metrics and report pointers, `input_replay` preserves checkpoint
mismatches, and `gameplay_test` collects evidence paths/failure).

The manifest is `schemaVersion: 1` stable JSON (deterministic key order with
injected timestamps/ids; pretty two-space JSON with trailing newline):

```json
{
  "schemaVersion": 1,
  "runId": "<safe flat id>",
  "title": "<escaped title>",
  "createdAt": "2026-06-01T12:00:00.000Z",
  "serverVersion": "3.0.0",
  "build": {
    "primary": { "schemaVersion": 1, "buildId": "sha256:…", "prgSha256": "…" },
    "list": [{ "buildId": "sha256:…", "prgSha256": "…" }]
  },
  "machine": "c64",
  "videoStandard": "PAL",
  "results": [
    {
      "tool": "assert_memory",
      "timestamp": "2026-06-01T12:00:00.000Z",
      "build": null,
      "ok": true,
      "summary": "1 assertion evaluated, 0 failed.",
      "warnings": [],
      "evidenceRefs": [],
      "details": { "assertions": [] }
    }
  ],
  "summary": { "total": 1, "pass": 1, "fail": 0, "warn": 0 },
  "artifacts": {
    "html": "reports/<runId>/report.html",
    "json": "reports/<runId>/report.json",
    "assetsDir": "reports/<runId>/assets",
    "startedAt": "2026-06-01T11:59:00.000Z",
    "images": [],
    "warnings": []
  }
}
```

`build.primary` is the primary verified build at finish/generate (or null) and
`build.list` contains the primary plus unique per-result builds in encounter
order. `summary` counts `pass` (`ok:true`, no warnings), `warn` (`ok:true` with
at least one warning, including evidence omission/degradation warnings) and
`fail` (`ok:false`), with `total`. Result evidence references that are absolute
paths inside the artifact root/project root are normalized to relative POSIX
paths in the manifest. Unsafe URI schemes (`javascript:`, `data:`, `http:`,
`https:`, `file:`, etc.), NUL bytes and references that cannot be
resolved/confined are dropped from `evidenceRefs` with explicit result
warnings. Resolvable references that are missing, symlinks, non-regular files,
corrupt PNGs or oversized evidence remain listed in `evidenceRefs` as
normalized pointers with explicit warnings and are not embedded or copied into
`assets/`.

**HTML safety, images and budget**

The HTML report is self-contained: one inline `<style>` block, no `<script>`
tags, no event handlers, no `<link>`, no external fonts/scripts/images or
network URLs, no `<a href>` links (all paths/references are escaped text), and
a strict CSP meta tag exactly
`default-src 'none'; img-src data:; style-src 'unsafe-inline'`. Every dynamic
value — title, runId, tool/machine/standard, timestamps, build ids/hashes,
summaries, warnings, evidence paths, detail keys/values, JSON snippets, image
alt text and captions — is HTML-escaped for text and attribute contexts; no
dynamic value enters CSS. Images are embedded only as validated PNG
`data:image/png;base64,…` URIs when `includeImages` is true and the raw PNG
bytes fit within `maxArtifactBytes`; otherwise the image is omitted from inline
embedding, the result gains a warning naming the path/reason, and the HTML
references the artifact path as escaped text. Images are never truncated and
the HTML is always a complete document. Valid PNG evidence is also copied into
`assets/image-<n>.png` (manifest `artifacts.images` records index, source ref,
asset path, bytes, sha256, dimensions, `embedded`/`omitted` and omission
reason). Missing or corrupt evidence degrades with warnings instead of crashing.
The summary header includes server version, primary build id/hash, machine,
video standard, start/finish timestamps and PASS/FAIL/WARN/total counts;
sections include per-result metadata, warnings, evidence/image panels and
metric/assertion tables. Missing, symlink, non-regular, corrupt or oversized
evidence remains a normalized pointer in `evidenceRefs` with explicit warnings
and is rendered as text/omission notes rather than embedded or copied.

**Retention**

On `finish`/`generate`, `reports/` pruning recognizes only complete
`test_report` bundles (`report.json` schemaVersion 1 whose `runId` matches its
directory and whose `artifacts.html`/`artifacts.json` paths match
`reports/<runId>/…`) and removes those beyond `maxReports` (default 20) or
older than `maxReportAgeDays` (default 30 days), newest first. Unknown
directories/files, flat performance reports, `benchmarks/`, `replays/`,
`builds/`, visual baselines and other artifact kinds are never touched, so
pinned baselines/replays/benchmarks always survive. Prune failures are reported
as warnings without discarding the new report.

**Limits and examples**

- Limits: runId safe flat 1-80 chars; explicit results ≤500; title/name ≤300;
  summary ≤2000; details ≤64 KiB/depth 12; warnings ≤100×1000 chars;
  evidence refs ≤100×1000 chars; evidence PNG ≤16 MiB; report JSON listing
  cap 2 MiB; `maxArtifactBytes` 0-100 MiB default 25 MiB; retention count
  1-200 and days 1-3650. Report HTML/JSON deterministic given inputs, injected
  timestamps/ids and evidence bytes.
- Errors are one actionable sentence; permission refusals include
  `--project-write`; writes are atomic temp+rename with mode `0600`/`0700`.

```text
test_report { "action": "start", "name": "nightly", "title": "Nightly C64 checks" }
test_report { "action": "finish", "includeImages": true, "maxArtifactBytes": 26214400 }
test_report { "action": "abort" }
test_report { "action": "generate", "title": "Explicit", "results": [{ "tool": "assert_memory", "ok": true, "summary": "passed" }], "exportPath": "reports/latest" }
test_report { "action": "list" }
```

---

### 9.23 Gameplay tests (`gameplay_test` core and tool contract)

The `gameplay_test` core module and its exported `gameplayTestTool` factory are
part of 3.0.0 and registered in the tool registry; the tool is never
batch-allowlisted. The tool runs declarative gameplay scenarios
deterministically through shared core primitives (frame stepping, joystick,
snapshot save/load, screenshot capture, assertions, frame-budget, profiler and
SID register sampling). It never calls another MCP tool recursively and rejects
`gameplay_test`, `batch_execute` and `test_report` as scenario ops before
starting anything. The server never invents game rules or plays with an LLM.

**Request**

`{name?, target?:"isolated"|"primary" (default "isolated"), source?:
"last_build"|"running"|"build_id", buildId?, snapshot?, scenario: object|path,
maxFrames? (default 1200, 1-3600), stopOnFailure? (default true), resume?
(primary only, default false), includeImages?:"none"|"failures"|"all"
(default "failures"), includeImage?, reportName?, exportPath?}`.

- `target: "isolated"` (default) spawns a fresh temporary headless VICE from the
  verified immutable build PRG or a compatible snapshot, cleans it in `finally`
  and never touches the primary session. `target: "primary"` requires the live
  primary session with a verified running build; the CPU is halted for the run,
  inputs/checkpoints are cleaned in `finally`, and the CPU is left stopped
  unless `resume: true` completes normally (timeouts, maxFrames aborts and
  foreign-stop errors leave it stopped).
- `source` selects the isolated build: `last_build` (default), `running` (uses
  the primary's verified running identity for a cold isolated start; requires a
  live primary), or `build_id` (requires `buildId`; omitting `source` with
  `buildId` implies `build_id`). Primary always uses the live running build and
  rejects other explicit sources or `buildId`.
- `snapshot` is a confined snapshot cache name or `.vsf` path (at most 4096
  chars, no NUL/traversal/symlinks). Its manifest hash, byte count, machine,
  videoStandard, model and build identity are verified before any emulator
  starts. An isolated snapshot adopts its recorded videoStandard/model; a
  primary snapshot must match the live machine/video/model. Cross-build
  snapshots are refused (no force bypass); legacy manifests without a build
  identity load with an explicit warning. `snapshot` requires dynamic
  `emulator-write` (`--full or --agent`).
- `maxFrames` bounds cumulative frames advanced by `waitFrames`, joystick
  `press`, keyboard `tap`, `waitUntil`/`assertUntil` waits and budget
  measures (alignment is not counted). Exceeding it aborts the scenario with an
  actionable failure. `waitFrames` counts 1-3600 per step but is executed in
  chunks of at most 1000 frames (`control.frameAdvance`'s limit) under the same
  wall deadline, preserving exact frame-boundary semantics; if a chunk fails or
  times out after advancing some frames, that partial progress is counted
  (capped at the requested chunk) before reporting the failure, with
  post-failure timing reads bounded by the cleanup grace rather than preempted
  by the step wall deadline, so continued scenarios and `maxFrames` use the
  actual total. Each backend operation carries its own wall-deadline bound, so
  step execution is not double-raced by an outer step timeout. Raster/expression waits count
  emulated frame-boundary crossings from timing/stopwatch progress toward
  `framesAdvanced` and abort if they exceed `maxFrames`. Because
  `wait_for_condition` may let the CPU free-run briefly while it reads its
  timeout position, a timed-out raster/expression wait can overshoot the
  requested `timeoutFrames` by roughly 1-2 frames; `framesAdvanced` reports the
  actual crossings and `maxFrames` is enforced against them, so overshoot can
  abort the run rather than bypass the cap. A 300 s wall-clock safety budget
  (plus a shared 10 s cleanup grace) bounds every backend operation and aborts
  with actionable failure evidence. Assertions compare emulated state plus
  `framesAdvanced`/`maxFrames` accounting; host wall time is not an assertion
  metric, although the frame-derived wait timeout and wall safety abort can
  still end a wait with a timeout failure.
- `stopOnFailure: true` stops remaining steps after the first failure and marks
  them in `scenario.skipped` (never passed). `false` continues on ordinary step
  and assertion failures and reports every failure in `failure` (first) and
  `failures` (all). Fatal aborts (wall budget, `maxFrames`, foreign checkpoint,
  frame-stepping stop timeout or unexpected stop) stop remaining steps even
  when `stopOnFailure` is `false`. Unexecuted or capability-skipped steps are
  explicit skipped entries and are never counted as passed; `ok` is true only
  when there are no failed or skipped steps and no fatal abort/cleanup failure.
- `scenario` is an inline scenario object (at most 1 MiB serialised) or a
  confined project/artifact JSON path (at most 1 MiB; no traversal/symlink
  escape; regular file). The scenario is strictly validated before any session,
  snapshot load or file artifact is created; invalid scenarios refuse without
  side effects.
- `includeImages` defaults to `"failures"`; `includeImage: true/false` is an
  alias when `includeImages` is omitted (conflicting explicit values are
  rejected). Successful-capture images are inlined only with `"all"` (a capture step
  with `includeImage: false` opts out); failure
  screenshots/diffs are inlined for `"failures"` and `"all"`. At most 4 inline
  PNG images (each at most 1 MiB) are returned as image blocks; `imagesOmitted`
  is true whenever stored evidence images were omitted by policy or cap, with a
  warning when the cap is reached. All evidence files remain under `reports/`.
- `reportName?` is an optional safe flat label (1-48 chars) used in the
  `reports/gameplay-<slug>-<timestamp>-<id>/` run folder. A compact JSON report
  (`schemaVersion: 1`, `tool: "gameplay_test"`) is always written to
  `reports/<run>/report.json` (cache-only, allowed with read/emulator-control)
  and `reportPath` points at it.
- `exportPath?` optionally copies the JSON report to a confined project path;
  it requires dynamic `write` (`--project-write`), is preflighted before any
  VICE/side effect (existing symlink/non-file/parent escapes refused) and
  re-checked at atomic write time. A failed export rolls back the newly created
  `reports/` run folder. On success `reportPath`/`exportPath` point at the
  exported file and `reportCachePath` retains the cache report path.

**Permissions**

Static permission is `emulator-control`; the tool errors with exact flags:
`Gameplay test requires the emulator-control permission; start the server with --emulator-control or --agent.`,
`Gameplay test snapshot restore requires the emulator-write permission; start the server with --full or --agent.`,
`Gameplay test checkpoint step requires the emulator-write permission; start the server with --full or --agent.`,
`Gameplay test restore step requires the emulator-write permission; start the server with --full or --agent.`
and
`Gameplay test project report export requires the write permission; start the server with --project-write.`
Scenario validation and dynamic permission/export/snapshot/marker preflights run
before any emulator starts or evidence folder is created. `--agent` never grants
project `write`.

**Scenario schema (`schemaVersion: 1`)**

`{schemaVersion: 1, name?: string (1-120 chars), steps: ScenarioStep[]}` with at
most 1000 steps and strict unknown-field rejection. Supported ops:

- `waitFrames {count}`: advance exactly `count` deterministic frame boundaries
  (1-3600 per step), internally chunked into <=1000-frame `frameAdvance` calls
  under one wall deadline.
- `waitUntil {condition, timeoutFrames?}`: wait for the structured condition
  (memory, register, raster, frame, or raw VICE expression), bounded by
  `timeoutFrames` (default 120, 1-3600); timeout is a step failure. Memory,
  register and frame conditions are polled once then one frame at a time.
  Raster and raw-expression conditions are delegated once to the shared
  `wait_for_condition` primitive under a frame-derived wall timeout: raster
  waits stop at the requested raster line (and optional cycle), including
  non-boundary lines, and expression waits may match mid-frame. A timed-out
  raster/expression wait may overshoot `timeoutFrames` by roughly 1-2 frames
  because `wait_for_condition` reads its position after the timeout while the
  CPU briefly free-runs. Both count actual consumed frame-boundary
  crossings/cycles toward `framesAdvanced` and `maxFrames`, abort on foreign
  checkpoints or `maxFrames` overrun (including overshoot), and rely on the
  primitive to delete its temporary checkpoint in `finally`. Conditions use
  the existing `wait_for_condition` shapes.
- `joystick {port? (default 2), action:"set"|"press"|"release", up?, down?,
left?, right?, fire?, frames?}`: active-low joystick primitives. `press`
  requires `frames` 1-600 and is decomposed into set, deterministic frame
  advance and release in `finally`, so overruns/timeouts release the port.
  Persistent `set` state is released in scenario cleanup too.
- `keyboard {action:"down"|"up"|"tap"|"release", keys, frames?}`: keys are
  1-64 safe names (1-32 chars, no duplicates; `frames` 1-600 for `tap`).
  Requires the verified `keyboard_matrix` capability; VICE 3.9 currently reports
  `{supported:false}`, so keyboard steps are explicitly marked skipped with the
  capability reason, warned, and never counted as passed. A future verified
  backend executes them through the capability gate and releases held keys in
  cleanup.
- `capture {name, region?, includeImage?}`: stores a PNG under the run folder
  `screenshots/<name>.png` (safe flat name 1-80 chars) with optional validated
  320x200 region crop/scale. `includeImage` marks per-capture inline eligibility
  (subject to `includeImages`: only `"all"` inlines successful captures).
  Auto-generated failure evidence names (`failure-step-N.png`) are reserved;
  a colliding capture name is suffixed with its step number instead of
  overwriting failure evidence (and duplicate capture names are made unique).
- `assert {assertion, message?}`: assertions are strict union kinds:
  `memory {address, expected: byte|byte[], mask?, compare?:"eq"|"ne"}` (reuses
  `evaluateAssertions`; 1-4096 bytes, no mask with sequences),
  `register {register:"A"|"X"|"Y"|"SP"|"PC"|"FL", compare:"eq"|"ne", value}`,
  `screenText {contains?|regex?}` (at least one; `contains` <=200 chars; `regex`
  <=128 chars and must be ReDoS-safe), `pixel {x:0-319, y:0-199, color:0-15}`
  (C64 palette index compared against the live PNG RGB, matching nearest
  Pepto reference colour to tolerate VICE palette variants), and
  `symbol {symbol, compare:"eq"|"ne", value}` (label resolved from the selected
  verified build). Failures report step/index/op, expected and actual, and use
  the optional custom `message` verbatim.
- `assertUntil {condition, timeoutFrames?, message?}`: waits like `waitUntil`
  and fails with the condition/timeout message if not met.
- `checkpoint {name}` / `restore {name}`: save/load snapshots via the shared
  snapshot primitives (requiring `emulator-write`). Names are safe flat names
  that must not end in `.vsf` or `.json` (case-insensitive); checkpoints are
  stored as run-private `snapshots/gameplay-<runid>-<name>.vsf/.json` pairs and
  deleted in cleanup (normalising any suffix and also deleting late-completing
  saves within the shared cleanup grace; waiting for late saves and deleting
  late-completed snapshots report distinct timeout cleanup failures, and late
  delete failures are surfaced as cleanup failures instead of being swallowed).
  `restore` either restores an earlier successful checkpoint or a
  preflighted snapshot cache name (same hash/context/build rules as `snapshot`);
  if an earlier checkpoint with that name failed, `restore` fails explicitly
  rather than falling back to an unvalidated external snapshot. Restore resets
  the frame epoch; alignment before the next frame advance is not counted.
  Restore failures preserve the original error and cleanup still runs.
- `measure {kind:"budget"|"profile"|"sid", name, options?}` and `endMeasure
{name}`: paired and non-nested (mismatched, nested or unclosed pairs are
  rejected before execution). `budget` options accept the frame-budget subset
  `{frames?, warmupFrames?, marker?, markerPolicy?, budgetCycles?,
reservedCycles?, boundaryLine?, perFrame?, includeWorstTrace?}` and execute the
  shared `run_frame_budget` primitive on the current session at `measure`
  (marker from options or project `testing.frameBudget.marker`, preflighted
  before execution); its requested frame windows count toward `maxFrames` on
  success, and a failed budget measure counts only the frame-boundary progress
  actually reached (never the full unchunked request). `profile {top?}` turns
  the text-monitor profiler on at `measure`, off at `endMeasure` and reports
  parsed self-cycle routines; `sid` samples `$d400-$d418` registers at measure
  start and each frame boundary. Unavailable text monitor/SID reads are
  reported as `{available:false, reason}` with a warning, never as zeros.
  Profiling state is tracked independently of the metric/measure lifecycle: if
  `profileOff` fails or times out at `endMeasure`, a warning is reported and
  cleanup retries; the state is only cleared after `profileOff` succeeds, a
  persistent failure becomes a blocking cleanup failure that prevents primary
  resume, and the profiler is turned off on every exit path. In-flight
  `profileStart` calls are tracked across wall timeouts: a late successful
  start, or a startup error/timeout after the backend may have enabled
  profiling, triggers `profileOff` cleanup (or the same blocking cleanup
  failure if it cannot be confirmed off) so no enabled profiler state leaks.
  A wall-budget timeout during profile start/flat/end timing/profile off or
  SID register sampling is a fatal wall-budget abort (failed step, remaining
  steps skipped, bounded cleanup) rather than an unavailable warning; genuine
  backend unavailability still reports `{available:false}` with a warning and
  lets the scenario continue. Serialized `profileOff` attempts issue at most
  one backend `profileOff` call at a time: if a timed-out call is still
  pending, retries wait for or observe that pending call without overlapping
  it, a late successful settlement clears the active-profiler state while any
  recorded failure remains, and no backend calls start after the shared
  cleanup grace expires or after the run returns. Retries recompute the
  remaining wall/cleanup budget lazily so they cannot extend cleanup past the
  grace deadline.
- `label {text}`: non-empty no-op marker of at most 200 chars, counted as a
  passed step.

**Safe screenText regexes**

`screenText.regex` is bounded to 128 chars and must stay inside a deliberately
small backtracking-safe subset validated before any emulator work; the screen
text sample is a fixed 1000-character 40x25 C64 screen (25 lines joined with
`\n`, trailing spaces trimmed per line), decoded from VIC-II screen RAM at the
current bank/screen address. Supported syntax: literal characters, `.`,
anchors `^ $`, word boundaries `\b \B`, character classes and ranges
`[A-Z0-9 ]`, `[^...]`, escapes `\d \D \w \W \s \S \n \r \t \f \v` and escaped
punctuation, plain `(...)` and non-capturing `(?:...)` groups, and quantifiers
`* + ? {m} {m,n} {m,}` (optional lazy `?` suffix). Characters are
case-sensitive; there are no flags. Exact `{m}` repeats are deterministic and
multiple may be used; variable-width quantifiers are limited to 8 total and
**every pair of variable-width quantifiers must have disjoint character sets**
(so `\d+\s+[A-Z]+` and `\d{2}:\d{2}` are accepted while adjacent or overlapping
repeat/star patterns such as `a*a*`, `.*.*`, `a+.*a+`, `.*a.*a.*`,
`[ab]*[bc]*`, `a?a?a?` are rejected). Bounded repeats are capped at 1000.
Rejected with an actionable ReDoS/unsupported error: alternation (`|`, e.g.
`(a|aa)+`), nested quantifiers over groups (`(a+)+`, `(.*)*`), backreferences
(`\1`), lookaround/named groups/inline flags (`(?=`, `(?!`, `(?<=`, `(?<!`,
`(?<name>`, `(?i)`), unsupported escapes, dangling escapes, unclosed
groups/classes and malformed quantifiers. A single variable quantifier or
ordered disjoint quantifiers cannot create exponential backtracking on the
1000-character sample; hostile regexes fail validation before emulation.

**Result**

`{build, serverVersion, target, machine, videoStandard, ok,
scenario:{name, stepsTotal, stepsPassed, stepsFailed, stepsSkipped, skipped?},
framesAdvanced, hostDurationMs,
evidence:{screenshots, diffs, traces, memoryDumps, snapshot?}, metrics?,
failure?, failures?, warnings, reportPath, reportCachePath?, exportPath?,
imagesOmitted}`.

- `scenario.skipped` lists `{step (1-based), stepIndex (0-based), op, reason}`;
  skipped steps are never included in `stepsPassed`.
- On failure the runner automatically captures evidence under the
  `reports/<run>/` folder (cap 10 failing steps): a failure screenshot
  (`screenshots/failure-step-N.png`), a diff against the scenario's initial
  reference frame (`diffs/failure-step-N-diff.png` with changed pixel metrics),
  the failing registers in `failure.registers`, the last 50 `chis` instructions
  when the text monitor is available (`traces/failure-step-N-trace.json`;
  unavailable/degraded cases add warnings instead of failing), memory dumps of
  declared memory assertion ranges plus the loaded program range
  (`memory/*.bin`, bounded to 128 KiB/16 ranges/64 files), and one optional
  failure snapshot (`snapshots/failure-step-N.vsf`) written to a unique
  temporary `.vsf` inside `snapshots/`, validated non-empty, chmodded to 0600
  and atomically renamed into place (temp/final are removed on failure).
  Missing or corrupt evidence degrades with warnings; paths are confined,
  written atomically with mode 0600 and never escape the run folder.
- `metrics` lists completed measure records in order `{name, kind, available,
...kind fields}`. Budget entries carry the frame-budget result fields;
  profile entries carry `{frames, totalCycles, profiledCycles, routineCount,
routines}`; SID entries carry `method:
"frame-boundary-register-sampling"`, `resolution:"frame-boundary"`, `samples`,
  `changedSamples`, `maxActiveVoices` and `frames`.
- `failure` is `{step, stepIndex, op, message, expected?, actual?, registers?,
details?}`; `failures` contains all failures when continuing. One actionable
  sentence errors are used for validation/preflight/tool errors; scenario step
  failures return a structured `ok:false` result with evidence and report.

**Example**

```json
{
  "name": "title-fire",
  "includeImages": "all",
  "exportPath": "reports/gameplay.json",
  "scenario": {
    "schemaVersion": 1,
    "name": "title-fire",
    "steps": [
      { "op": "waitFrames", "count": 30 },
      { "op": "assert", "assertion": { "kind": "screenText", "contains": "PRESS FIRE" } },
      { "op": "capture", "name": "title", "includeImage": true },
      { "op": "measure", "kind": "sid", "name": "music" },
      { "op": "joystick", "port": 2, "action": "press", "fire": true, "frames": 3 },
      { "op": "waitFrames", "count": 10 },
      { "op": "endMeasure", "name": "music" },
      {
        "op": "assert",
        "assertion": { "kind": "symbol", "symbol": "score", "compare": "eq", "value": 1 }
      },
      { "op": "label", "text": "fire verified" }
    ]
  }
}
```

```text
gameplay_test { "scenario": "tests/scenarios/title.json", "includeImages": "failures" }
gameplay_test { "target": "isolated", "source": "build_id", "buildId": "…", "scenario": "tests/scenarios/title.json" }
gameplay_test { "target": "primary", "resume": true, "scenario": { "schemaVersion": 1, "steps": [ { "op": "waitFrames", "count": 2 } ] } }
```

**Limits and cleanup**

Scenarios are capped at 1000 steps/1 MiB; `maxFrames` is 1-3600 (default 1200);
wall budget 300 s plus 10 s cleanup grace; inline images at most 4 x 1 MiB;
failure evidence at most 10 failed steps (memory dumps at most 64 files). The
runner always releases held joystick ports, keyboard keys, retries/clears
profiler state until `profileOff` succeeds, deletes internal
checkpoints/snapshots (including late-completing saves and `.vsf`/`.json`
suffix variants) and stops temporary VICE children in `finally` on
success, failure, maxFrames/wall abort and foreign-checkpoint stops. Primary
cleanup never stops the live child; it leaves the CPU stopped unless `resume`
completes normally. The tool is registered in 3.0.0 and is never in
`batch_execute`. VIC-20/PET/Plus4 lack VIC-II raster frame stepping and are
refused with an explicit capability error.

## 10. Resources

| URI                      | Contents                                                          |
| ------------------------ | ----------------------------------------------------------------- |
| `project://tree`         | JSON list of project files                                        |
| `project://file/{+path}` | Text of one project file (percent-encoded path)                   |
| `docs://c64`             | Bundled C64 reference: memory map, registers, opcodes, directives |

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

### 11.10 Input replay

```text
input_replay { "action": "record_start", "id": "move-fire", "name": "Move and fire" }
joystick_input { "port": 2, "action": "press", "right": true, "fire": true, "frames": 4 }
frame_advance { "count": 4, "align": false }
input_replay { "action": "record_stop" }
               -> { id:"move-fire", path:".../replays/move-fire.json", build:{buildId}, ... }
input_replay { "action": "list" }
input_replay { "action": "play", "id": "move-fire" }
input_replay { "action": "verify", "id": "move-fire" }
               -> { ok:true, passed:true, checkpointsChecked, build, replayBuild, ... }
input_replay { "action": "delete", "id": "move-fire" }   # requires --project-write
```

Run `record_start` while the emulator is running (`run`/`start`); it aligns to
the active frame boundary and records relative event frames. `play` and
`verify` default to an isolated fresh VICE session using the immutable replay
build, leaving the primary session untouched; pass `"target": "primary"` only
when you intentionally want to drive the live session. To verify a replay
against a newly built candidate, pass `"buildId": "<buildId>"` (or
`"source": "last_build"`) and, for `verify`, also
`"allowDifferentBuild": true` (or `"force": true`); the result reports both
identities. Snapshot-origin replays need `--full` or `--agent` for
`emulator-write`, and project exports need `--project-write`. Keyboard replay
events require a verified `keyboard_matrix` backend and fail with a capability
error otherwise.

### 11.11 Sample project workflow (Orbit Scoop)

The checked-in sample at `examples/sample-game/` is an original 64tass C64
game (GPL-3.0-or-later, no third-party code or assets) that demonstrates the
complete deterministic v3 workflow. Its `commodore-studio.json` sets
`testing.gameTick` and `testing.frameBudget.marker` to the `frame_tick` symbol,
its scenario is `tests/scenarios/gameplay.json`, its recorded replay is
`tests/replays/orbit-demo.json`, its approved visual baseline is
`tests/visual/title.png` + `title.json`, its committed performance baseline
copy is `benchmarks/orbit-scoop.json` + the pinned PRG, and a real generated
report bundle lives under `reports/<runId>/`.

Step-by-step MCP tool workflow (use a server started with `--full` for the
sample, or scoped `--project-write`/`--emulator-control`):

1. `build {}` → `ok: true` with a `build` identity written to
   `builds/<buildId>/`.
2. `gameplay_test { "scenario": "tests/scenarios/gameplay.json", "includeImages": "all" }`
   → isolated real-VICE scenario, `12/12` steps pass (`framesAdvanced: 97`),
   two screenshots and a `reports/gameplay-orbit-scoop-catch-…/report.json`
   summary.
3. `run {}` then
   `visual_regression { "name": "title", "after": { "frames": 2, "align": true }, "requireSameBuild": true }`
   → `pass: true`, `changedPixels: 0` out of `64000`; run
   `visual_regression { "action": "approve", "name": "title", ... }` only when
   explicitly refreshing the committed baseline.
4. Record/replay: while the primary runs,
   `input_replay { "action": "record_start", "id": "orbit-demo" }`,
   `joystick_input { "port": 2, "action": "press", "fire": true, "frames": 3 }`,
   `frame_advance { "count": 40, "align": false }`,
   `joystick_input { "port": 2, "action": "press", "left": true, "frames": 9 }`,
   `frame_advance { "count": 40, "align": false }`,
   `input_replay { "action": "record_stop", "exportPath": "tests/replays/orbit-demo.json" }`.
   The committed replay has 92 frames, 4 joystick events and one end memory
   checkpoint over `$c000-$c006`; `input_replay { "action": "verify", "id": "orbit-demo" }`
   in an isolated session (seed a temporary artifact root `replays/` with the
   committed file) returns `passed: true`, `checkpointsChecked: 1`,
   `mismatches: []`.
5. `performance_regression { "action": "save_baseline", "name": "orbit-scoop", "frames": 120, "warmupFrames": 2, "metrics": ["frameBudget", "profile"] }`
   writes `benchmarks/orbit-scoop.json` and the pinned PRG; compare with the
   same workload/`baseline: "orbit-scoop"` returns `ok: true`,
   `regressions: []` and two documented warnings (geometry budgets do not model
   VIC-II DMA; per-frame profile rows cap at 32). Copy both committed benchmark
   files into a fresh artifact root's `benchmarks/` to verify the committed
   copy.
6. `test_report { "action": "start", "name": "orbit-scoop-sample" }`, run the
   four checks above, then
   `test_report { "action": "finish", "includeImages": true, "exportPath": "reports/<runId>" }`
   → `summary: { total: 4, pass: 3, fail: 0, warn: 1 }`, with self-contained
   JavaScript-free `report.html`, `report.json` and `assets/` screenshots.

`examples/sample-game/scripts/run-sample.mjs` performs the committed workflow
in a temporary project/artifact copy without modifying the sample;
`examples/sample-game/scripts/capture-showcase.mjs` regenerates the README hero
GIF/gallery PNG stills and `docs/assets/MANIFEST.json` from real VICE frames via
`screenshot_sequence` and `capture_region`; it uses the declared `pngjs` runtime
dependency for PNG decode/encode and a small built-in GIF encoder. Unconfigured checks are honest:
`keyboard_matrix` is unavailable on VICE 3.9 so the sample has no keyboard
scenario steps (they would be reported skipped, never passed), the game has no
SID music for `sid_analyzer`, and sprite-conflict, raster-heatmap and PAL/NTSC
comparisons are not part of the committed baseline. The sample README documents
every request, expected value and skipped/unconfigured note.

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
- `init` never writes client config files by default. `--write-client-config`
  is explicit opt-in, rejects relative/inside-project/directory/symlink targets,
  preserves unrelated keys, refuses to replace a conflicting
  `commodore-studio` entry without `--force`, backs up the existing file to
  `<path>.bak`, and writes atomically. Existing project config and source files
  are adopted without rewriting; `--force` is required for explicit overwrite.
- `doctor` never modifies project source, `commodore-studio.json`, client
  configs or persistent global state. Its VICE probe and `--smoke` children run
  with isolated temporary HOME/XDG config/cache/data/state directories under
  the cache `tmp/` tree (passing ROMs via an explicit `-directory`), so no VICE
  config, logs, pulse cookies or autostart images are written to the user's
  home. `--smoke` builds a temporary copy of regular project files under the
  cache `tmp/` directory (root-only `.git`/`build`/`node_modules` exclusions;
  all symlinks skipped at every level, so symlinked-include projects may need
  manual verification) with a bounded timeout and whole-process-group cleanup;
  temporary probe files/tree and VICE children are cleaned up in `finally` (and on timeout/`SIGINT`/`SIGTERM`),
  newly created empty cache parents are removed, pre-existing directories are
  kept, and no `build/` directory is created in the project. `doctor` uses no
  network by default; only the explicit `--check-download` flag fetches the
  pinned toolchain release's published `.sha256` metadata (not the archive) to
  check reachability/format.
- The MCP server process listens on no network port and makes no outbound
  requests except `toolchain install` (and `init` when a local toolchain is
  missing and downloads are not disabled by `--no-install`/`--toolchain path`,
  or `doctor --check-download` for its explicit checksum-metadata probe).
  It spawns VICE, whose binary and
  text-monitor debug sockets bind only to `127.0.0.1` on ephemeral ports. The
  text monitor is unauthenticated and internal, never advertised as an MCP
  resource or tool, and uses the same loopback-only trust model as the binary
  monitor.
- `test_report` HTML output contains no JavaScript, no external resources and a
  strict CSP (`default-src 'none'; img-src data:; style-src 'unsafe-inline'`);
  all dynamic strings are HTML-escaped, evidence images are embedded only as
  validated PNG data URIs within budget; unsafe URI schemes and
  unresolvable/traversal references are dropped with warnings, while missing,
  symlink, non-regular, corrupt or oversized evidence degrades with warnings
  and is never embedded. Report bundles are confined to
  `reports/<safe-runId>/` and atomically staged; project exports preflight
  every planned file, re-check symlink/directory/regular-file constraints,
  stage/rename files with temp cleanup and require `--project-write`.
- Tool errors are returned as data (`isError: true`), never by exiting.
  Permission refusals and project-export refusals are one actionable sentence
  naming the enabling flags; validation, capability and timeout errors may
  include longer context and recovery steps.

---

## 13. Troubleshooting

| Symptom                                                                                                               | Cause and fix                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `No Commodore toolchain found`                                                                                        | No complete VICE+64tass pair. Run `toolchain install`, pass `--toolchain`, or put both on `PATH`.                                                                                                                                                                                                                                                                                                                                |
| `stdin is not a TTY; re-run init with --yes…`                                                                         | `init` needs `--yes` in scripts/CI (or run it interactively) so it never blocks on a prompt.                                                                                                                                                                                                                                                                                                                                     |
| `Node.js >= 22.22.2 is required…` or `Unsupported platform…`                                                          | Upgrade Node.js or use a supported `linux`/`darwin`/`win32` `x64`/`arm64` host; check `HOME`/`XDG_CACHE_HOME` writability if the home/cache check fails.                                                                                                                                                                                                                                                                         |
| `Refusing to overwrite existing file…` or `Existing commodore-studio.json…`                                           | `init` adopts valid existing files. Re-run with `--force` only when you explicitly want to replace generated `main.asm`/`commodore-studio.json`, or fix an invalid config first.                                                                                                                                                                                                                                                 |
| `Client config at … already defines "commodore-studio"`                                                               | The target already has a different MCP entry; pass `--force` to replace it after the automatic `.bak` backup, or merge it by hand.                                                                                                                                                                                                                                                                                               |
| `--write-client-config path must be absolute…` / `inside the project…` / `symlink` / `not valid JSON`                 | Pass an explicit absolute regular config file outside the project; fix invalid JSON or UTF-8 before retrying. Client config is never written unless this flag is used.                                                                                                                                                                                                                                                           |
| `Build failed: …` or `Smoke test failed: …`                                                                           | Fix the compiler diagnostic or VICE/toolchain/ROM issue; `--smoke` always stops its temporary VICE child and cleans its temp directory before returning. Build artifacts in `build/` remain from a successful build.                                                                                                                                                                                                             |
| `doctor` reports `vice`/`vice-version`/`roms`/`64tass`/`petcat` failures                                              | Follow the check's remediation: install the pinned toolchain (`toolchain install` or `init`) including the machine-specific VICE binary (`x64sc`, `x128`, `xvic`, `xpet` or `xplus4`), pass `--toolchain <dir>`, or set `COMMODORE_STUDIO_TOOLCHAIN`/`COMMODORE_STUDIO_*_PATH`; `doctor` never downloads tools or ROMs implicitly.                                                                                               |
| `doctor --smoke` fails on `smoke-build` or `smoke-handshake`                                                          | Fix the compiler diagnostic or headless VICE/ROM/binary-monitor issue and re-run `doctor --smoke`; staged compiler process groups, temporary staging, probe files, isolated VICE HOME/XDG trees and timers are cleaned up in `finally`, on timeout and on signals. Staging excludes `.git`/`build`/`node_modules` only at the project root and skips all symlinks at every level, so verify symlinked-include projects manually. |
| `Version consistency check failed` from `doctor`                                                                      | Run `node scripts/sync-version.mjs --write` (or `npm run version:write`) and rebuild/reinstall so the MCP package's `VERSION`, `version.ts` and package metadata agree. A user project's own `VERSION` file is not MCP metadata.                                                                                                                                                                                                 |
| `Artifact root … is inside the project directory` / `not writable`                                                    | Pass a writable `--artifact-dir` outside the project (or omit it for the default cache) and fix directory permissions. Doctor uses a temporary probe file that it removes before returning and removes newly created empty directories only.                                                                                                                                                                                     |
| `Toolchain download connectivity check failed` from `doctor --check-download`                                         | Check network/proxy access to the pinned toolchain release and retry; the check only fetches `.sha256` metadata for reachability/format and does not download or hash-verify the archive. Default `doctor` runs never use the network.                                                                                                                                                                                           |
| `Toolchain install is only supported on Linux and macOS.`                                                             | Windows is out of scope in 3.0.0. Use `--toolchain` or `PATH`.                                                                                                                                                                                                                                                                                                                                                                   |
| `Toolchain archive checksum does not match the published sha256.`                                                     | Download was corrupted or the release asset changed. Delete the archive and retry.                                                                                                                                                                                                                                                                                                                                               |
| `Toolchain release has no … asset`                                                                                    | The release lacks an archive for your platform/arch. Check `gh release view toolchain-v3.9 -R oj777777/Commodore-MCP`.                                                                                                                                                                                                                                                                                                           |
| `The serve command requires --project <dir>.`                                                                         | `--project` is mandatory for `serve`; add it to the client configuration.                                                                                                                                                                                                                                                                                                                                                        |
| `No project is open. Call project_open first.`                                                                        | The process has no active project; call `project_open` with an absolute path.                                                                                                                                                                                                                                                                                                                                                    |
| `No source file to build. Pass --entry or create main.asm.`                                                           | Add `main.asm`/`main.bas` or pass `--entry`.                                                                                                                                                                                                                                                                                                                                                                                     |
| `No VICE session is running. Call run first.`                                                                         | `registers`, memory, disassembly, screenshots, `type_text`, `hot_reload` and `sid_audio_record` need a session.                                                                                                                                                                                                                                                                                                                  |
| `The emulator is not stopped.`                                                                                        | `run_until` and `step` need a halted CPU; wait for a breakpoint or call `stop` then `start`.                                                                                                                                                                                                                                                                                                                                     |
| `Tool "…" needs the … permission; start the server with …`                                                            | Grant the named permission (`--emulator-control` or `--agent`, `--full` or `--agent`, or `--project-write`). Remember `--read-only` last resets earlier flags and `--agent` never grants project write.                                                                                                                                                                                                                          |
| `Project export requires the project-write permission; start the server with --project-write or --full.`              | Exporting a snapshot or WAV into the project needs `--project-write` (or `--full`); artifact-cache writes do not.                                                                                                                                                                                                                                                                                                                |
| `Artifact path "…" is outside the artifact root.`                                                                     | Use a flat artifact name or a path inside the artifact root or project root; traversal, NUL bytes and symlink escapes are refused.                                                                                                                                                                                                                                                                                               |
| `This VICE build does not expose the text monitor needed for cycles and profiling.`                                   | The text-monitor sidecar failed to start or disconnected. Binary-monitor tools still work; use the bundled VICE 3.9 toolchain or restart to retry the sidecar.                                                                                                                                                                                                                                                                   |
| `Frame stepping is not supported on …; VIC-II raster geometry is unavailable.`                                        | `frame_advance` and raster timing need C64 or C128; VIC-20, PET and Plus4 do not have modelled VIC-II raster geometry.                                                                                                                                                                                                                                                                                                           |
| `Snapshot machine "…" does not match the running "…" machine.`                                                        | Load the snapshot on the matching machine/video standard/model, or pass `force: true` to override context checks (integrity checks still apply).                                                                                                                                                                                                                                                                                 |
| `Snapshot build "…" does not match the running build "…".`                                                            | The snapshot came from another build; rebuild the running program, or pass `force: true` to warn and restore the snapshot's build identity.                                                                                                                                                                                                                                                                                      |
| `Snapshot SHA-256 … does not match …`                                                                                 | The `.vsf` was modified or corrupted; re-save it with `snapshot_save`.                                                                                                                                                                                                                                                                                                                                                           |
| `The built PRG at "…" does not match build "…"`                                                                       | The convenience `build/main.prg` or store artifact was changed after the build; rebuild the project so the immutable `builds/` copy and identity agree before running or testing.                                                                                                                                                                                                                                                |
| `source 'last_build' requires …` or another PAL/NTSC target refusal                                                   | Build/start a verified project, choose the right `source`/`buildId`, or rebuild a missing/corrupt `builds/<buildId>/` artifact before calling `pal_ntsc_test`.                                                                                                                                                                                                                                                                   |
| `PAL/NTSC equal_time …`, `equal_game_ticks …` or PAL/NTSC frames/mode validation error                                | Pass `equal_time` with exactly one of `seconds` (0.001–60, finite) or `durationMs` (integer 1–60000), `equal_frames` with `frames` 1–3600, or `equal_game_ticks` with `gameTicks` 1–3600 and a valid `tick` (inline or config `testing.gameTick`) and optional `maxFrames` 1–3600.                                                                                                                                               |
| `Frame budget analysis needs a marker; pass marker inline or configure testing.frameBudget.marker…`                   | Pass a valid `marker` (`pc` symbol/address or `memoryWrite` range/value/mask) inline or add `testing.frameBudget.marker` to `commodore-studio.json`; `frame_budget` never invents a marker.                                                                                                                                                                                                                                      |
| `Frame-budget marker symbol "…" is not defined in the selected build labels`                                          | Use the exact label name from the selected verified build, rebuild with labels, or pass a `pc` address; check that `target`/`isolated` selects the intended build.                                                                                                                                                                                                                                                               |
| `strict frame budget run is missing a marker` / `found N markers` / `non-monotonic marker cycles`                     | Make the marker fire exactly once per frame at a stable point (not on the frame boundary line), move warmup before the measured windows, or use `markerPolicy: "tolerant"` to report anomalies and exclude ambiguous intervals explicitly.                                                                                                                                                                                       |
| `Frame budget reservedCycles must be less than …` / `reservedCycles is ignored…`                                      | Reduce `reservedCycles` below the PAL/NTSC geometry cycles (`19656`/`17095`), or use `budgetCycles` for an explicit budget (which ignores `reservedCycles` with a warning). Remember geometry budgets are total bus cycles and do not model VIC-II DMA.                                                                                                                                                                          |
| `Frame budget target "primary" requires a live primary session…`                                                      | Call `run` or `start` so a verified running build exists, or use `target: "isolated"` after building; `resume: true` is only accepted for the primary target.                                                                                                                                                                                                                                                                    |
| `Frame budget analysis timed out…` or cleanup/checkpoint removal error                                                | Reduce `frames`, simplify the marker/program, or retry; timeouts still remove created checkpoints and stop temporary children within the shared 10 s cleanup grace (late checkpoint IDs are deleted when they arrive).                                                                                                                                                                                                           |
| `includeWorstTrace requested but the CPU history trace is unavailable…`                                               | The text-monitor sidecar or `chis` is unavailable (or the optional query failed); the frame-budget measurement is still valid. Restart with the bundled VICE 3.9 text monitor or set `includeWorstTrace: false` to avoid the warning.                                                                                                                                                                                            |
| `Step N (tool) needs the … permission; start the server with …`                                                       | A `batch_execute` step is not permitted in this launch profile; grant the named flag or remove the step. Non-allowlisted tools are always rejected.                                                                                                                                                                                                                                                                              |
| `Hot reload is only supported on C64 and C128…` or another `hot_reload` refusal                                       | BASIC entries, unsupported machines, moved load addresses, out-of-range payloads and ROM/I/O targets are refused before any memory changes; rebuild with the original layout.                                                                                                                                                                                                                                                    |
| `The entry label $… could not be applied, so the CPU stayed at $….`                                                   | The text monitor was unavailable for `r pc=<addr>` during `hot_reload`; the payload was still written. Restart with the text monitor available, use `entry: "current"`, or restart the program.                                                                                                                                                                                                                                  |
| A single PAL or NTSC result shows `ok: false`                                                                         | One cold-start comparison run failed while the other succeeded; read `pal`/`ntsc` results and warnings. If both runs fail, the call throws a combined error.                                                                                                                                                                                                                                                                     |
| `The WAV file has no audio data…` or audio validation error                                                           | The temporary VICE recording did not produce complete PCM audio; check the snapshot/machine and retry with fewer frames or seconds.                                                                                                                                                                                                                                                                                              |
| `VICE could not start headless on this build.`                                                                        | The build lacks a headless UI. Use `--windowed` on a machine with a display, or install the current toolchain.                                                                                                                                                                                                                                                                                                                   |
| Nothing appears on screen / screenshots are black                                                                     | The program was built but `run` was not called, or the CPU is halted on a breakpoint.                                                                                                                                                                                                                                                                                                                                            |
| A screenshot shows a half-drawn or garbled frame                                                                      | It was taken while the machine was still booting or the program was mid-redraw. Wait a moment (or poll `screen_text`) and take it again, or use `screenshot_sequence` with `frame_advance` for deterministic captures.                                                                                                                                                                                                           |
| `type_text` has no effect in a game                                                                                   | The game reads the keyboard matrix, not the KERNAL buffer; matrix key injection is unavailable. Use `joystick_input` for programs reading the joystick ports.                                                                                                                                                                                                                                                                    |
| `Keyboard replay requires a verified keyboard_matrix capability…`                                                     | The build has no verified matrix-level keyboard backend; use joystick-only replays or wait for a verified backend.                                                                                                                                                                                                                                                                                                               |
| `Performance regression … requires the emulator-control permission…` / `…delete requires the write permission…`       | Grant `--emulator-control` (or `--agent`) for compare/save_baseline, and `--project-write` for delete or a project `exportPath`; dynamic checks run before sessions or writes.                                                                                                                                                                                                                                                   |
| `Performance baseline "…" was not found…` / `… pinned PRG … hash mismatch` / `… already exists`                       | Save a baseline first with `save_baseline`, delete/recreate it if its manifest or pinned PRG is missing/tampered, and delete before reusing a name; a candidate PRG is never substituted for a missing baseline.                                                                                                                                                                                                                 |
| `Baseline "…" was recorded with workload … but the requested workload is …`                                           | Use the same frames/warmup/videoStandard/model/boundaryLine/marker/replay/scenario as the saved baseline; thresholds are not part of the workload hash (compare reuses the stored thresholds and merges supplied overrides), or save a new baseline for a different workload.                                                                                                                                                    |
| `Performance regression measurement timed out…` / cleanup/checkpoint error                                            | Reduce frames or simplify the workload/scenario/replay; timeouts still remove checkpoints, release inputs/profiler, and stop temporary children within the shared 10 s cleanup grace.                                                                                                                                                                                                                                            |
| `Profile metrics are unavailable…` / `Frame budget metrics are unavailable…` / `heatmapPeak metrics are unavailable…` | Check the VICE text monitor, configure `testing.frameBudget.marker` for frameBudget/overruns, or run `raster_heatmap` for raster-line peaks; unavailable metrics are marked with warnings and never reported as 0.                                                                                                                                                                                                               |
| `Baseline "…" was recorded with VICE …` / `… VICE version mismatch`                                                   | Install/use the recorded VICE version for comparisons or pass `allowViceVersionMismatch: true` to compare across versions with a warning.                                                                                                                                                                                                                                                                                        |
| `Performance regression scenario op "…" is not supported` / `… fresh boot …` / `… keyboard_matrix …`                  | Use only fresh-boot `waitFrames`, `joystick` and `label` scenario steps, joystick-only replays, and keyboard_matrix capability limitations; other gameplay ops belong to `gameplay_test`.                                                                                                                                                                                                                                        |
| `Replay build "…" differs from candidate build "…"`                                                                   | Build a matching candidate or pass `buildId`/`source` deliberately; for `verify` add `allowDifferentBuild: true` or `force: true` to continue and record both identities. Invalid JSON and limits are never skipped by `force`.                                                                                                                                                                                                  |
| `No test report run is active; call test_report with action "start" first.` / `A test report run is already active…`  | Call `test_report start` before `finish`, or finish/abort the existing run before starting another; `abort` discards an active run without writing files and active runs are never persisted across a server stop.                                                                                                                                                                                                               |
| `Test report project export requires the write permission; start the server with --project-write.`                    | Cache-only report generation needs only `read`; add `--project-write` (or `--full`) for `exportPath`, and pass a confined project directory without symlinks or non-directory targets.                                                                                                                                                                                                                                           |
| A tool call never returns                                                                                             | `run_until` without a reachable address waits 10 s by default; timing/raster/condition waits also accept timeouts. The client can send `notifications/cancelled` with the request id.                                                                                                                                                                                                                                            |
| Client shows no tools                                                                                                 | Wrong `command`/`args`, or the server failed to start. Run the same command in a terminal and check stderr.                                                                                                                                                                                                                                                                                                                      |
| `Server not initialized.`                                                                                             | The client skipped `initialize`; every client does this automatically.                                                                                                                                                                                                                                                                                                                                                           |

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
- The `visual_regression` tool (registered in 3.0.0, never batch-allowlisted)
  works on the live primary VIC-II screen only:
  `compare`/`approve` capture the current running session (no isolated temp
  run, no old-build baseline execution) and `compare` has no existing-screenshot
  input; see §9.20. Baseline `createdWithBuild` is provenance only, and
  `createdWithBuild` is informational until performance baselines add their own
  build pins.
- The `performance_regression` tool (registered in 3.0.0, never
  batch-allowlisted) always runs fresh-boot isolated temporary VICE sessions
  from verified immutable PRGs and leaves the primary untouched. It
  never compares host wall time; metrics are emulated cycles/checkpoints/
  profiler/SID frame-boundary samples. Frame-budget work cycles use total
  VIC-II bus cycles as the geometry budget (DMA not modeled). Scenario
  workloads support only `waitFrames`, `joystick` and `label` (no snapshot
  restore/capture/assert/measure ops; keyboard steps are capability-gated).
  `heatmapPeak` reports unavailable with guidance to use `raster_heatmap`;
  SID metrics are frame-boundary register samples and can miss writes between
  frames. Compare re-measures the pinned baseline PRG and candidate PRG in the
  same environment; VICE version mismatch is refused unless
  `allowViceVersionMismatch` is true, and VICE 3.9's profile flat function IDs
  are only symbol-attributed when the reported address lies inside the PRG's
  loaded range (JSR-called routines). Profile self-cycle totals and per-frame
  frame-budget work cycles/overrun counts can vary slightly between otherwise
  identical fresh boots at instruction-granular VICE 3.9 stops (especially for
  polling markers near a budget), while complete-frame `totalCycles` is
  deterministic; use a phase-stable marker or an explicit
  `maxOverrunFramesDelta` tolerance (for example `1`) for identical-build
  comparisons. See §9.21.
- The `gameplay_test` tool (registered in 3.0.0, never batch-allowlisted)
  defaults to fresh isolated temporary VICE and never calls other MCP tools
  recursively. Keyboard steps are skipped explicitly on the
  VICE 3.9 backend (no verified matrix capability), budget measures advance
  their own requested frame windows via the shared frame-budget primitive, SID
  measures sample frame-boundary register latches only, and failure evidence is
  bounded (10 failures, 128 KiB/16 memory dump ranges, 64 dump files, 4 inline
  images). See §9.23.
- The `test_report` tool (registered in 3.0.0, never batch-allowlisted) keeps
  active runs in session memory only; a server stop before `finish` leaves no
  partial report. HTML reports are self-contained and
  never render external links; images over `maxArtifactBytes` or with
  `includeImages:false` are omitted from inline embedding with warnings and
  artifact path references. Retention pruning applies only to recognized
  `test_report` bundles under `reports/` on finish/generate (latest 20 and 30
  days by default); other artifact kinds and pins are untouched. See §9.22.
- No matrix-level keyboard input: `type_text` reaches the KERNAL buffer only.
  The `keyboard_matrix` capability tool (registered in 3.0.0, never
  batch-allowlisted) returns `{supported: false, machine, reason}` on VICE 3.9
  instead of faking input; see §9.19 and the bundled spike report
  `docs/spikes/keyboard-matrix-vice39.md`.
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
- Builds are identified by a canonical `BuildIdentity` (`buildId`, `prgSha256`,
  load address, labels hash, machine/toolchain and metadata). `run`/`start`
  verify the immutable `builds/<buildId>/` copy before spawning VICE and clear
  the running identity on stop/project switch; `build`, `run`, `start`,
  `hot_reload` and `project_analyze` report identity fields additively, and
  `pal_ntsc_test`/`snapshot_load` enforce wrong-build guards.
- `hot_reload` is experimental and cannot prove layout safety; address-moving
  reloads can crash and leave absolute breakpoints/watchpoints at stale
  addresses. `pal_ntsc_test` is experimental, cold-start only, supports
  `equal_frames`, `equal_time` and checkpoint-counted `equal_game_ticks`, rounds
  equal-time durations to the nearest frame per standard, caps each standard at
  3600 frames, `maxFrames` 1–3600 and 120 s, and only compares behavior that is
  deterministic from boot. `equal_game_ticks` never falls back to sampling;
  masked `memoryWrite` ranges create one watchpoint per byte (up to the full
  4096-byte contract, which is wall-deadline bounded and fast enough in
  practice), but keep watched ranges small or use an unmasked range when the
  extra arming cost is not needed.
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
  `diffs/`; snapshots, audio and replays are not auto-deleted. `pal_ntsc_test`,
  `sid_audio_record`, isolated `input_replay` play/verify and isolated
  `frame_budget` runs own short-lived internal VICE processes and do not add
  concurrent MCP sessions. Replays are limited to 1,000,000 frames/events and
  16 MB JSON; keyboard events fail with an explicit capability error until a
  verified `keyboard_matrix` backend is available.
- `frame_budget` geometry budgets are **total per-frame VIC-II bus cycles**
  (PAL 19,656 / NTSC 17,095) minus `reservedCycles`, not guaranteed
  CPU-available cycles; VIC-II badline and sprite DMA cycle steals are not
  modeled and a warning says so. Marker timestamps are instruction-granular
  checkpoint stops, strict mode requires exactly one marker per post-warmup
  frame, and tolerant mode reports anomalies and excludes ambiguous intervals
  without guessing. The optional `includeWorstTrace` is a best-effort `chis`
  snapshot captured after the final frame (not at the worst frame), and the
  default 120 s wall cap plus 10 s cleanup grace bound both primary and
  isolated runs.
