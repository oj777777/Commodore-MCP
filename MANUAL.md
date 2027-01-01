# Commodore MCP — user manual

This manual explains how to install, configure and use `commodore-mcp`,
the headless Model Context Protocol server for Commodore. It is written
to be followed start to finish on a fresh machine.

If you only want the short version, see `README.md`. This document adds the
step-by-step walkthrough, a complete reference for all 62 tools, worked
recipes and a troubleshooting table.

---

## 1. What it is

`commodore-mcp` exposes a Commodore 8-bit project to any MCP client: an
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
- capture deterministic screenshot sequences, crop regions, export PNGs with
  sibling crop sidecars, and diff frames,
- drive joystick ports and type into the emulated keyboard,
- wait on memory/register/raster/frame/expression conditions, assert bytes,
  little-endian words or byte sequences, checksum and compare memory ranges
  across RAM/I/O/color RAM/named banks, and run batches of allowlisted debug
  tools,
- record SID audio as WAV, and try the experimental `hot_reload` and
  `pal_ntsc_test` workflows.

Version 4.0.2 ships **62 tools**: the original 19 version 1 tools, 26 version 2
tools, 10 version 3 testing and analysis tools and the 7 registered version 4
tools (`run_frames`, `snapshot_fork`, `memory_checksum`, `memory_compare`,
`artifact`, `sprite_mux_check` and `sid_compare`). One server process serves one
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

| Requirement  | Details                                                                                                |
| ------------ | ------------------------------------------------------------------------------------------------------ |
| Node.js      | 22.22.2 or newer (`node --version`)                                                                    |
| Platform     | Linux x64 or macOS arm64 for the automatic toolchain download (see §4); Windows uses a local toolchain |
| Project file | Every project needs `commodore-studio.json` at its root                                                |
| Client       | Any MCP client that launches stdio servers                                                             |

The server is published on npm; `commodore-mcp@4.0.1` is the latest published
release and `commodore-mcp@4.0.2` is the current release candidate pending
tag and release approval. After publication, run 4.0.2 with `npx`, install it
globally, or install from a source checkout.

---

## 3. Install

Run directly from npm without installing:

```bash
npx -y commodore-mcp@4.0.2 --version
# 4.0.2

npx -y commodore-mcp@4.0.2 --help
```

Or install it globally:

```bash
npm install -g commodore-mcp@4.0.2
commodore-mcp --version
# 4.0.2

commodore-mcp --help
```

To build from a source checkout instead:

```bash
git clone https://github.com/oj777777/Commodore-MCP.git
cd Commodore-MCP
npm ci
npm run build
npm link          # puts `commodore-mcp` on your PATH
```

Or build and install a local tarball instead of linking:

```bash
npm pack
npm install -g ./commodore-mcp-*.tgz
```

`--help` lists every flag, including `--project`, the permission switches
(`--read-only`, `--project-write`, `--agent`, `--emulator-control`, `--full`)
and `--artifact-dir`, plus the `init` flags below. If `npm link` is not
desirable, run the server as `node /path/to/Commodore-MCP/dist/main.js` and use
that command line in your client configuration instead. The npm package is not
published, so do not rely on an npx invocation until it is.

Quick start from a checkout (or anywhere after `npm link`/local tarball install):

```bash
commodore-mcp init ~/projects/hello-c64 --yes --smoke
commodore-mcp doctor --project ~/projects/hello-c64
commodore-mcp --project ~/projects/hello-c64 --full
```

`init` checks Node.js, the platform and writable home/cache directories,
inspects or scaffolds the project, verifies the toolchain and ROM data, and
prints the exact next steps plus an MCP client configuration. It never writes a
client config file unless you pass `--write-client-config`.

If the shell still cannot find `commodore-mcp`, the global bin directory
is not on `PATH`. Add `$(npm prefix -g)/bin` to `PATH`, or put the absolute path
to `bin/commodore-mcp.cjs` in the client configuration.

---

## 4. Install the toolchain

The server needs VICE (the emulator) and 64tass (the assembler). It looks for
them in this order and uses the first complete pair it finds:

1. `--toolchain <dir>`
2. `COMMODORE_MCP_TOOLCHAIN=<dir>`
3. `~/.cache/commodore-mcp/toolchain/<version>` (honours `XDG_CACHE_HOME`)
4. a source checkout's `vendor/tools/<platform>`
5. `PATH`

The easiest route is the built-in installer:

```bash
commodore-mcp toolchain status     # what would be used, and from where
commodore-mcp toolchain install    # download the pinned build
commodore-mcp toolchain status     # now reports Source: cache
```

`toolchain install` downloads the pinned
`commodore-mcp-toolchain-3.9-<platform>-<arch>.tar.gz` archive from the
`toolchain-v3.9` GitHub release, verifies its SHA-256 digest, rejects unsafe
archive paths, and extracts it under the cache directory. Nothing is written
outside that directory.

Current release assets and limits:

- The `toolchain-v3.9` release publishes Linux x64
  (`commodore-mcp-toolchain-3.9-linux-x64.tar.gz`) and macOS arm64
  (`commodore-mcp-toolchain-3.9-darwin-arm64.tar.gz`) archives with sibling
  `.sha256` files; the same release also carries legacy-named alias archives
  and their `.sha256` files. The installer selects the `commodore-mcp-*`
  archive for the current platform and architecture and verifies the adjacent
  `.sha256`.
- Windows is not supported by the installer; the Windows emulator build does
  not accept the console flags the verifier needs. Point `--toolchain` at a
  prepared tree or use `PATH`. Intel macOS is also out of scope for the
  installer.

If you already have a working VICE 3.6+ and 64tass on `PATH`, you can skip the
installer entirely. Version 4.0.2 tools are tested against VICE 3.9.

---

## 5. Quick start: `init`, `doctor` and preparing a project

Run `init` against a new or existing directory:

```bash
commodore-mcp init [dir] [options]
```

| Flag                                     | Meaning                                                                                                                        |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `--dir <dir>` / positional `[dir]`       | Target directory (default `.`); pass only one of positional or `--dir`.                                                        |
| `--yes` / `-y`                           | Non-interactive: accept safe defaults and never prompt. Required when stdin is not a TTY.                                      |
| `--machine <id>`                         | `c64` default, or `c128`, `vic20`, `pet`, `plus4` for a new scaffold.                                                          |
| `--entry <file>`                         | Adopt an existing confined `.asm`/`.bas` source (project-relative or absolute inside the project) instead of automatic discovery. |
| `--toolchain auto\|path\|download`       | Dependency strategy (default `auto`). `path` and `--no-install` detect local toolchains only and never download.               |
| `--client opencode\|claude\|codex\|none` | Print a client-specific config snippet (default `none`; the generic MCP config is always printed).                             |
| `--write-client-config [path]`           | Opt-in only: merge/write an explicit absolute client config path (or the selected client's default path). Requires `--client`. |
| `--no-install`                           | Detect only; skip toolchain downloads.                                                                                         |
| `--force`                                | Destructively reset generated `main.asm`/`commodore-studio.json` (clears `entryFile`, `runEntry`, `aiModel`, `testing` and unknown top-level keys) and a conflicting client server entry. |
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
2. **Project inspection.** Source precedence is request/CLI `--entry`, then an
   existing persisted `entryFile`, then the shared deterministic discovery
   (`main.asm`, `main.bas`, or the sole `.asm`/`.bas` file under a bounded
   recursive depth-4 scan; multiple candidates require `--entry`). The selected
   source is persisted as normalized project-relative `entryFile` in
   `commodore-studio.json`; non-force rewrites preserve unknown top-level keys,
   `runEntry`, `aiModel` and `testing`, compare semantic JSON equality plus
   source state, and report `updated` only when a write was needed or
   `unchanged` when no write was needed (`adopted` remains for adopting an
   existing source). A new or empty directory gets a deterministic minimal
   scaffold: `commodore-studio.json` (`schemaVersion: 1`, `name`, `machine`,
   `toolchain`, `entryFile`) and `main.asm` with a BASIC `SYS` stub for the
   chosen machine. Existing user files are never overwritten unless `--force`
   is given; `--force` ignores the existing config selection and clears
   `entryFile`, `runEntry`, `aiModel`, `testing` and unknown keys. A `.bas`
   source combined with inherited/requested `runEntry` is rejected before any
   write. `--entry` accepts a project-relative path or an absolute path whose
   canonical target is inside the project; symlinked files or symlinked
   components below the project root are rejected while a symlinked project
   root and system ancestors are allowed. Config writes are atomic.
3. **Toolchain verification.** Uses the existing precedence
   (`COMMODORE_MCP_TOOLCHAIN`, per-user cache, checkout `vendor/tools`,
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
   `commodore-mcp` server is detected in any standard representation
   (`[mcp_servers.commodore-mcp]` with bare or quoted keys, inline entries
   under `[mcp_servers]`, dotted keys, or a root inline
   `mcp_servers = { ... }` table), and replaced with valid TOML while
   preserving unrelated comments, keys and sections. Unrelated keys and
   unrelated server entries are preserved. Adding the `commodore-mcp` entry
   to a valid existing config is merged; replacing a different existing
   `commodore-mcp` entry requires `--force`. Every changed existing file is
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
commodore-mcp doctor --project ~/projects/hello-c64
commodore-mcp doctor --project ~/projects/hello-c64 --smoke --json
```

| Flag                   | Meaning                                                                                                                                                                                                         |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--project <dir>`      | Project directory to inspect (default: the current working directory).                                                                                                                                          |
| `--machine <id>`       | Override the project machine for checks: `c64`, `c128`, `vic20`, `pet`, `plus4`.                                                                                                                                |
| `--entry <file>`       | Override the persisted/auto-discovered entry checked and used by `--smoke` (project-relative or absolute path inside the project).                                                                               |
| `--toolchain <dir>`    | Toolchain root containing `vice/bin` and `64tass` (same precedence as serve: flag, `COMMODORE_MCP_TOOLCHAIN`, cache, checkout vendor, PATH).                                                                 |
| `--artifact-dir <dir>` | Artifact root to inspect (default: `~/.cache/commodore-mcp/<project-hash>/`, matching the server).                                                                                                       |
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
  executable location (a standalone `package.json` named `commodore-mcp`
  with `VERSION`/`version.ts`) and checks consistency across `VERSION`,
  `src/mcp/version.ts`, `package.json`/`package-lock.json` and built
  `dist/mcp/version.js` when present. A user project's own `VERSION` file is
  not treated as MCP metadata. Drift fails with
  `scripts/sync-version.mjs --write` remediation.
- `vice`: locates the machine-specific emulator binary (`c64` → `x64sc`,
  `c128` → `x128`, `vic20` → `xvic`, `pet` → `xpet`, `plus4` → `xplus4`) in
  precedence order: `COMMODORE_MCP_VICE_PATH` (an exact emulator path or
  directory; invalid overrides fail with remediation), then `--toolchain`,
  `COMMODORE_MCP_TOOLCHAIN`, cache, checkout vendor and `PATH`. Missing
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
- `64tass`: locates `64tass` (`COMMODORE_MCP_64TASS_PATH` first, then the
  toolchain/PATH precedence) and verifies `--version`; missing, invalid
  overrides or silent tools fail with install/toolchain remediation.
- `petcat`: locates `petcat` (`COMMODORE_MCP_PETCAT_PATH` first, then a
  VICE sibling, toolchain/PATH); an explicitly set but unusable override fails
  (or warns for optional assembly projects) with the variable and value named
  instead of falling back to sibling/PATH copies. Missing `petcat` fails when
  the resolved/overridden entry is BASIC (`.bas`), warns when optional for an
  assembly project, and ships with VICE.
- `config`: validates `commodore-studio.json` as schemaVersion 1 via the
  project config loader, including `toolchain: "64tass"`; missing, malformed,
  invalid or unsupported configs fail without mutation and recommend `init` or
  a fix.
- `entry`: uses `--entry`, then persisted config `entryFile`, then shared
  deterministic discovery; reports the source (`flag`, `config`, `default`,
  `detected`), validates a confined regular `.asm`/`.bas` file (symlinked
  files/components rejected) and names the config path when a selected
  configured source is invalid.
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
  "version": "4.0.0",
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
  "toolchain": "64tass",
  "entryFile": "src/game.asm",
  "runEntry": { "kind": "label", "label": "gameEntry" }
}
```

`machine` is one of `c64`, `c128`, `vic20`, `pet`, `plus4`. `toolchain` must be
`64tass` for the MCP server. `entryFile` is an optional normalized
project-relative POSIX `.asm`/`.bas` path persisted by `init`; `runEntry` is an
optional strict `{ "kind": "label", "label": "gameEntry" }` or
`{ "kind": "address", "address": 2061 }` selection union. Unknown top-level keys
remain readable, while `testing` stays strict. `.bas` combined with `runEntry`
is rejected.

The MCP package ships no sample project of its own (use `init` above to
scaffold one). Copy an existing project, or create the two files by hand:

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

Source selection everywhere is: request-level path where supported, then
`--entry <file>` (project-relative or an absolute path inside the project),
then persisted `entryFile`, then deterministic auto-discovery (`main.asm`,
`main.bas`, or the sole `.asm`/`.bas` file under the bounded recursive scan).
A higher-precedence override may ignore a missing or filesystem-invalid
configured path; when config is selected, its error names the config path and
reason. Entry files below the project root must be regular confined files;
symlinked entries/components are rejected, while a symlinked project root and
system ancestors are allowed.

Entry-address resolution happens once per build in this order:

1. explicit numeric `runEntry.address` (integer `0..65535`, inside the loaded
   PRG payload),
2. explicit `runEntry.label` (existing label, exact case, inside the payload),
3. conventional `main` label (legacy behavior; warns if outside the payload),
4. detected C64 BASIC `SYS` startup stub in the compiled PRG at `$0801`,
5. first emitted label (legacy fallback; actionable warning advising
   `runEntry`, plus an outside-payload warning when applicable),
6. no entry: BASIC `RUN`/autostart (`address: null`).

Explicit-entry mistakes (missing label, invalid address, outside payload,
`.bas`+`runEntry`, unreadable PRG) are build errors (`ok: false`) and never
fall back. A C64 BASIC `SYS` stub is validated strictly after seeing the first
line's `$9E` token (line number `0..63999`, decimal target without leading
zeros/signs/expressions/colons/extra statements, complete next-pointer chain
and `$0000` end marker; bytes after the end marker are opaque data). Only the
first NUL/bounds-checked chain is read, never a byte scan. Malformed,
unsupported or out-of-payload stubs emit a warning and fall through to the
legacy fallback; non-C64, non-`$0801` and ordinary machine-code PRGs are
silently `not-applicable`. `resolvedEntry` is additive non-hashed build
metadata (never stored in manifests); `BuildIdentity.schemaVersion`,
`BuildIdFields`, `prgSha256` and `labelsSha256` are unchanged, equivalent
effective addresses produce the same `buildId`, and a different effective
address changes it. Old manifests with `entryAddress` stay authoritative; old
manifests without it keep the legacy fallback and warn once that configuration
and a rebuild are recommended. See
[`docs/entry-point-resolution.md`](docs/entry-point-resolution.md).

---

## 6. Start the server

```bash
commodore-mcp --project /home/you/projects/hello-c64
```

The process reads JSON-RPC from stdin and writes replies to stdout. Nothing
else is printed to stdout; diagnostics go to stderr with `--verbose`.

### Permission flags

The default is **read-only**: the client can inspect files, build, and read the
emulator, but cannot modify files or drive it.

| Flag                      | Grants                                                                                                                       | Typical use                                      |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| _(none)_ or `--read-only` | read tools only                                                                                                              | review, build-only, CI inspection                |
| `--project-write`         | `file_write` and project exports of snapshots, audio, replays, visual baselines, performance reports and test reports.       | let the assistant edit sources                   |
| `--emulator-control`      | Run/stop/step/breakpoint, input, CPU profiling, deterministic timing control and emulator-control v3 testing/analysis tools. | drive and inspect a program                      |
| `--full`                  | Read, project write, emulator control and emulator memory/state writes                                                       | full agent loop                                  |
| `--agent`                 | Emulator control and emulator writes, **never** project write; combine with `--project-write` to allow source edits          | agent debugging convenience without source edits |

`emulator-write` permission covers `memory_write`, `snapshot_load`,
`sid_audio_record` and `hot_reload`. It is granted by `--full` or `--agent`.
The `input_replay` tool has static `read` permission and re-checks permissions
per action: `record_start`, `record_stop`, `record_checkpoint`, `play` and
`verify` require `emulator-control`, `delete` and project export require
`write`, `list` is read-only, and replaying a snapshot-origin replay requires
`emulator-write` to restore the snapshot. For `input_replay`, the dynamic
permission check runs before schema parsing on the server path; directly called
handlers check permission first as well.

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
| `--entry <file>`       | Build this file (project-relative or absolute inside project) instead of the resolved default |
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
~/.cache/commodore-mcp/<project-hash>/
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
  (`--project-write`); the `export` action lists all six report kinds and
  exports only permitted bundle/evidence files under the same write gate;
  cache-only report writes need only the static `read` permission. See §9.22.

---

## 7. Connect a client

### Generic configuration

Most clients accept a block like this:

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

If you did not run `npm link`, replace `command` with `node` and put the
absolute path to `dist/main.js` first in `args`.

### opencode

```json
{
  "mcp": {
    "commodore-mcp": {
      "type": "local",
      "command": ["commodore-mcp", "--project", "/home/you/projects/hello-c64", "--full"]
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
`tools/list` advertises all 62 tools; a smaller permission set advertises only
the permitted subset.

Try the handshake without a client:

```bash
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"manual","version":"1"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
  '{"jsonrpc":"2.0","id":3,"method":"shutdown"}' \
  | commodore-mcp --project ~/projects/hello-c64
```

Piping is dispatched line by line, so `shutdown` can overtake a tool call that is
still running and cancel it (`Run cancelled.`). Do real work through a client, or
keep stdin open and send `shutdown` only after the reply you are waiting for.

---

## 9. Tool reference

Every tool returns MCP `content` blocks. Structured results are JSON text; image
tools emit one or more PNG image blocks followed by a text block with the
remaining metadata. This release exposes 62 tools: 19 version 1 tools, 26
version 2 tools, 10 version 3 testing and analysis tools and 7 version 4 tools:

### 9.1 Version 1 tools (19)

| Tool           | Permission       | Arguments                                                                                                                                                                              | Returns / purpose                                                                                                                                                                                                                                               |
| -------------- | ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `project_open` | read             | `path`                                                                                                                                                                                 | `{ok,name,machine,toolchain,dir}` — open another project directory                                                                                                                                                                                              |
| `project_list` | read             | `limit?` (1–500, default 500), `offset?` (≥0, default 0), `cursor?` (opaque; exclusive with `offset`), `path?`, `extensions?` (1–16), `exclude?` (1–32), `maxDepth?` (1–32, default 4) | `{entries:[{name,path,isDir:false}], total, offset, limit, returned, hasMore, truncated, nextOffset, nextCursor, effective:{path,extensions,exclude,maxDepth,skippedDirs}, warnings}` — deterministic paginated project-relative file listing (see below)       |
| `file_read`    | read             | `path`                                                                                                                                                                                 | `{path,content}` — text only, ≤1 MiB                                                                                                                                                                                                                            |
| `file_write`   | write            | `path`, `content`                                                                                                                                                                      | `{ok,path,bytes}` — edit a project file                                                                                                                                                                                                                         |
| `search_docs`  | read             | `query`                                                                                                                                                                                | `{results:[{title,text}]}` — bundled docs, max 5                                                                                                                                                                                                                |
| `build`        | read             | —                                                                                                                                                                                      | `{ok,problems,prg?,build?}` — build with 64tass or petcat; `build` is the immutable `BuildIdentity`                                                                                                                                                             |
| `run`          | emulator-control | —                                                                                                                                                                                      | `{ok,state,problems,prg?,build?}` — rebuild and run from scratch, reporting the verified running build                                                                                                                                                          |
| `start`        | emulator-control | —                                                                                                                                                                                      | `{ok,state,problems,prg?,build?,entry?,pc?,error?}` — halted at entry with the verified build identity                                                                                                                                                          |
| `stop`         | emulator-control | —                                                                                                                                                                                      | `{ok,state}` — end the VICE session                                                                                                                                                                                                                             |
| `breakpoint`   | emulator-control | `action` (`add`/`remove`/`list`), `address?`, `id?`                                                                                                                                    | `{ok,breakpoints}` — manage execution breakpoints                                                                                                                                                                                                               |
| `run_until`    | emulator-control | `address?`, `timeoutMs?`                                                                                                                                                               | `{reason,pc,registers,elapsedMs,address?,matchedAddress?,cause,autoArmed,targetCheckpoint?,autoCheckpointRemoved?,stoppedByCheckpoint?}` — run until any stop, address or timeout                                                                               |
| `step`         | emulator-control | `count?` (1–1000), `over?`                                                                                                                                                             | `{state,registers}` — step instructions                                                                                                                                                                                                                         |
| `registers`    | read             | —                                                                                                                                                                                      | `{pc,a,x,y,sp,flags,lin,cyc,raw}` — CPU registers and raster position                                                                                                                                                                                           |
| `memory_read`  | read             | `start`, `end`, `io?`                                                                                                                                                                  | `{start,end,bytes,hex}` — ≤4096 bytes                                                                                                                                                                                                                           |
| `memory_write` | emulator-write   | `start`, `bytes` (array or hex string)                                                                                                                                                 | `{ok,written}` — 1–4096 bytes                                                                                                                                                                                                                                   |
| `disassemble`  | read             | `address?`, `count?` (1–64)                                                                                                                                                            | `{lines:[{addr,bytes,text}]}`                                                                                                                                                                                                                                   |
| `screenshot`   | read             | `crop?` (`standard`/`legacy`/`full`/`active`/`native`), `includeImage?` (default true), `export?` (default false), `exportPath?`, `overwrite?` (default false)                         | PNG image block plus always-present `width`, `height`, `machine`, `videoStandard`, `crop` metadata (`{mode,topRasterLine,bottomRasterLine,rows,cols}`, no `rasterWindow`); optional cache artifact or project export with sibling `.crop.json` sidecar (§9.2.2) |
| `screen_text`  | read             | —                                                                                                                                                                                      | `{text,rows,cols,base}` — decoded machine text screen (`rows`×`cols`: 25×40 on C64/C128/PET/Plus4, 23×22 on VIC-20)                                                                                                                                             |
| `type_text`    | emulator-control | `text` (1–1000 chars)                                                                                                                                                                  | `{ok,bytes}` — PETSCII KERNAL-buffer feed via VICE `KEYBOARD_FEED` after the IRQ scanner; BASIC/editor only, cannot inject raw CIA matrix scan codes or drive matrix-scanning programs (§9.19)                                                                  |

`project_list` accepts only the strict fields above (unknown keys are rejected)
and returns project-relative file entries (`isDir:false`, no directories). It
uses the separate paginated walker while `project://tree`, `resolveEntry` and
`project_analyze` keep the bounded helper (at most 500 files, four directory
levels). `limit` is an integer 1–500 (default 500); `offset` is an integer ≥0
(default 0) and is mutually exclusive with `cursor` (supplying both is
rejected). `cursor` is an opaque base64url JSON object
`{v:1, afterPath, filtersHash}`: the `afterPath` entry is exclusive (never
returned twice), `offset` in the response is the effective start index (the
index after `afterPath` when a cursor is used), and `filtersHash` is the full
lowercase SHA-256 hex of canonical JSON (sorted keys, no whitespace) of
`{path, extensions, exclude, maxDepth}`. Invalid base64url/JSON, wrong cursor
version or fields, a non-present `afterPath`, or a `filtersHash` mismatch
(filters changed or cursor tampered) fails with an actionable error. `path`
defaults to the project root and must be a normalized project-relative POSIX
directory prefix: absolute paths, NUL, `..` traversal and symlink escapes are
rejected. `extensions` is an array of 1–16 strings, each 1–16 characters
matching `[A-Za-z0-9]+` with an optional leading dot, normalized to lowercase
with a leading dot and deduplicated/sorted. `exclude` is an array of 1–32
project-relative prefixes or directory component names when present, matching
any directory component or prefix and normalized/sorted. `maxDepth` is an
integer 1–32 (default 4). The fixed immutable
`skippedDirs` is `['node_modules','.git','build','out']` (not configurable);
dotfiles, dot-directories and symlinks are always skipped. Matching paths are
globally sorted deterministically by UTF-8 code point ascending. `total` is
the full filtered match count, `returned` is the page entry count,
`hasMore`/`truncated` are true when more matches remain, and
`nextOffset`/`nextCursor` are non-null only then; an offset beyond `total`
returns an empty page with `hasMore:false` and null next fields. Traversal
visiting more than `MAX_PROJECT_SCAN_ENTRIES` (100000) entries fails with an
actionable error naming the cap and suggesting `path`/`exclude` filters instead
of silently truncating. `warnings` is an array (normally empty). A no-argument
call returns the same legacy `entries` object shape plus this metadata.

`project_analyze` additive metadata uses the globally fixed address hex format:
`$` plus lowercase hex zero-padded to a minimum of 4 digits (`$0400`, `$2000`,
`$ffff`); longer values are not padded (for example `$10000`). `endAddress` is
inclusive (`loadAddress + size - 1`) and `prgRange` is
`{start,end,startHex,endHex}` inclusive, both present only when a valid build
has a readable PRG payload with `size>0`. `labelList` is
`[{name,address,addressHex}]` sorted by address ascending then name ascending,
capped at 1000 entries with `labelsTruncated:true` only when more than 1000
labels exist (the existing `labels` total count is preserved). Payload and
label metadata are omitted consistently when there is no valid build, build
failed, no payload is known, or no labels exist.

`run_until` requires a stopped live session and resolves on **any** stop, not
only the requested address. `reason` is `breakpoint`, `stopped` or `timeout`.
`address` and `matchedAddress` are present when an address was supplied, and
`matchedAddress` is true only when the stopped PC equals the requested address.
`cause` is `requested-address`, `other-checkpoint`, `halt`, `monitor-halt`,
`timeout` or `abort`. When the requested address has no existing user
execution breakpoint, a hidden one-shot internal checkpoint is armed
(`autoArmed:true`, `targetCheckpoint` shows its ID) and always removed in
cleanup (`autoCheckpointRemoved:true`). An existing user breakpoint at the
target is reused (`autoArmed:false`) and never removed. Other user
breakpoints/watchpoints are preserved; a stop at any of them returns
immediately with `reason:"breakpoint"`, `cause:"other-checkpoint"` and
`matchedAddress:false`. On timeout the CPU is halted deterministically with a
fresh register read (an actionable error is returned if the halt cannot be
verified) and the hidden checkpoint, listeners and timers are cleaned up.
`elapsedMs` is wall-clock time.

Permissions follow the flag table in §6. For example, `emulator-write` is
available with `--full` or `--agent`, and `emulator-control` with
`--emulator-control` or `--agent`.

### 9.2 Version 2 tools (26)

| Tool                  | Permission                                | Arguments                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Purpose / returns                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| --------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cycle_count`         | read                                      | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Report absolute stopwatch cycles, raster line/cycle, video standard, geometry, server frame and boundary                                                                                                                                                                                                                                                                                                                                                                                      |
| `frame_advance`       | emulator-control                          | `count?` (0–1000, default 1), `boundaryLine?`, `align?`, `resume?`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Advance deterministic VIC-II frame boundaries; returns before/after positions, `framesAdvanced`, `cyclesDelta`, `cyclesPerFrame`; CPU stays stopped unless `resume: true`                                                                                                                                                                                                                                                                                                                     |
| `raster_breakpoint`   | emulator-control                          | `line` (0–linesPerFrame-1), `cycle?`, `maxSteps?` (default 256, cap 1024)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Run to a raster line and optional instruction-granular cycle; returns `reached`, actual position, registers, cycles and steps; CPU stays stopped                                                                                                                                                                                                                                                                                                                                              |
| `memory_watchpoint`   | emulator-control                          | `action` (`add`/`remove`/`list`/`wait`), `id?`, `start?`, `end?`, `kind?` (`read`/`write`/`access`), `condition?`, `temporary?`, `timeoutMs?` (1–300000, default 10000)                                                                                                                                                                                                                                                                                                                                                                                                                     | Grouped read/write/access watchpoints; `wait` returns hit details; add/remove/list leave CPU stopped; temporary groups are deleted after the first hit                                                                                                                                                                                                                                                                                                                                        |
| `execution_trace`     | read                                      | `count?` (1–100, default 20)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Last executed instructions from the text monitor with registers, flags, cycles and nearest-symbol attribution; unparseable rows stay in `raw`                                                                                                                                                                                                                                                                                                                                                 |
| `cpu_profile`         | emulator-control                          | `frames?` (1–1000, default 1), `perFrame?` (frames ≤32), `top?` (1–500, default 50), `resume?` (primary), `warmupFrames?` (0–120, default 0), `target?` (`primary`/`isolated`, default primary), `source?` (`last_build`/`build_id`, isolated), `buildId?`, `snapshot?` (isolated), `method?` (`auto`/`chis`/`vice`, default auto), `irqRanges?` XOR `irqSymbols?` (1–8), `timeoutMs?` (1000–300000, default 120000)                                                                                                                                                                        | Steady-state profiling over aligned VIC-II frames: `chis` instruction sampling or range-filtered `vice-function-context` fallback, warmup, snapshot start, IRQ PC-range separation, coverage/accounting fields, optional per-frame series; CPU stays stopped unless primary `resume: true`; no report bundle/image                                                                                                                                                                            |
| `snapshot_save`       | emulator-control                          | `name?` (≤115 chars), `path?`, `base?`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Save atomic `.vsf` plus hashed JSON manifest under `snapshots/`, recording the verified `build` identity and `loadingMethod`; optional project export needs write permission; running machine stays running                                                                                                                                                                                                                                                                                   |
| `snapshot_load`       | emulator-write                            | `name?` or `path?`, `force?`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Verify size/SHA-256, refuse machine/video/model or build mismatch unless `force` (legacy snapshots without a build/sidModel/viceVersion warn and load), delete and re-arm known user/rearmable internal checkpoints with conditions, UNDUMP transactionally (failed UNDUMP leaves state/hooks unchanged), reset timing epoch; CPU stays stopped                                                                                                                                               |
| `screen_diff`         | read, plus emulator-control for `current` | `before`, `after` (capture ID/artifact path/project path/`current`), `threshold?` (0–255, default 0), `includeDiff?` (default true)                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Compare screenshots pixel by pixel; changed pixels/percent/bounding box/row counts; stores highlighted diff in `diffs/` and inlines it when ≤1 MiB                                                                                                                                                                                                                                                                                                                                            |
| `symbol_lookup`       | read                                      | `query`, `mode?` (`auto`/`exact`/`prefix`/`contains`/`address`/`nearest`), `limit?` (default 20, cap 200)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Resolve names or addresses from the last successful build's symbols; returns matches and `nearest` with offsets                                                                                                                                                                                                                                                                                                                                                                               |
| `vic_state`           | read                                      | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Decode VIC-II mode, scroll, bank, screen/bitmap/charset addresses, colours, sprites, pointers, IRQ and collision state; C64/C128 only                                                                                                                                                                                                                                                                                                                                                         |
| `sid_state`           | read                                      | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Decode SID model, clock, three voices, waveform/ADSR settings and filter state with approximate Hz/times; C64/C128 only                                                                                                                                                                                                                                                                                                                                                                       |
| `memory_map`          | read                                      | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Report visible memory regions, CPU-port banking, overlaps and candidate free ranges; C64 full map, C128 basic 40-column map with banking warning, other machines unsupported                                                                                                                                                                                                                                                                                                                  |
| `collision_state`     | read                                      | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Read latched sprite-sprite and sprite-background collisions as raw bytes and boolean matrices plus enabled sprites without clearing them                                                                                                                                                                                                                                                                                                                                                      |
| `project_analyze`     | read                                      | `build?` (default false)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Summarise top-level `machine`, entry, toolchain, sources, assets, bytes, includes, last build (`buildId`/`prgSha256` when known; inclusive `endAddress` and `prgRange:{start,end,startHex,endHex}` when a valid build has PRG payload `size>0`; sorted `labelList:[{name,address,addressHex}]` capped at 1000 with `labelsTruncated`, existing `labels` total preserved; fields omitted when no valid build/labels exist), problems and warnings; `build: true` runs the build pipeline first |
| `screenshot_sequence` | emulator-control                          | `count` (1–300), `everyFrames?` (1–300, default 1), `includeImages?` (`none`/`first-last`/`all`, default `first-last`), `resume?`                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Deterministic frame-boundary PNG sequence stored in `frames/` with a manifest; inlines at most 8 sampled images; resumes only if the machine was running on entry                                                                                                                                                                                                                                                                                                                             |
| `capture_region`      | read                                      | `x`, `y`, `width`, `height`, `scale?` (1–8, default 1), `crop?`, `includeImage?` (default true), `export?` (default false), `exportPath?`, `overwrite?` (default false)                                                                                                                                                                                                                                                                                                                                                                                                                     | Crop and scale a region relative to the selected crop view (bounds validated against its rows/cols before capture), returning scaled `width`/`height`, `region`, `scale`, crop metadata and optional cache/project export with sibling sidecar; C64/C128 only (§9.2.2)                                                                                                                                                                                                                        |
| `joystick_input`      | emulator-control                          | `port?` (1/2, default 2), `action?` (`set`/`press`/`release`), `up?`, `down?`, `left?`, `right?`, `fire?`, `frames?` (1–600, required for `press`)                                                                                                                                                                                                                                                                                                                                                                                                                                          | Drive a joystick port's active-low CIA lines through VICE Joyport I/O simulation; apply, hold for frames (then neutralise) or release; returns logical mask and final position                                                                                                                                                                                                                                                                                                                |
| `sprite_viewer`       | read                                      | `sprite?` (0–7 or `all`, default `all`), `address?`, `bank?` (default `ram`), `scale?` (1–8, default 4)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Render one sprite or a contact sheet of enabled sprites as an inline PNG using live colours, flags and pointers; C64/C128 only                                                                                                                                                                                                                                                                                                                                                                |
| `charset_viewer`      | read                                      | `address?`, `source?` (`vic`/`ram`/`rom`, default `vic`), `bank?`, `compareTo?`, `scale?` (1–8, default 2)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Render the 256-glyph VIC charset as a 16×16 PNG with per-glyph hashes, duplicates, differing indices and optional similarity; C64/C128 only                                                                                                                                                                                                                                                                                                                                                   |
| `sid_audio_record`    | emulator-write                            | `seconds?` (>0, ≤300), `frames?` (1–18000), `snapshot?`, `path?`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Record a SID performance to a finalised WAV through a temporary VICE process that exits via binary-monitor Quit; exactly one of `seconds`/`frames`; result reports actual WAV `seconds`, `nominalSeconds`, `sampleFrames`, `nominalSampleFrames`, `preambleSamples` and warnings; stores in `audio/` or exports `.wav` with write permission                                                                                                                                                  |
| `hot_reload`          | emulator-write                            | `entry?` (`main`/`current`, default `main`), `resume?`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | **Experimental:** rebuild, verify and inject the running assembly program in place; refuses unsafe layouts or corrupt artifacts; reports `buildIdentity` and updates the running identity; CPU stopped unless `resume: true`                                                                                                                                                                                                                                                                  |
| `pal_ntsc_test`       | emulator-control                          | `mode?` (`equal_frames`/`equal_time`/`equal_game_ticks`, default `equal_frames`), `frames?` (1–3600, default 50), `seconds?` (0.001–60) or `durationMs?` (integer 1–60000), `gameTicks?` (1–3600, required for `equal_game_ticks`), `tick?` (`pc` symbol/address or `memoryWrite` range/value/mask), `maxFrames?` (1–3600, default 1200), `includeImages?` (`none`/`first-last`/`all`), `compareMemory?` (≤16 ranges, each ≤4096 bytes), `source?` (`auto`/`running`/`last_build`/`build_id`, default `auto`), `buildId?` (required for `build_id`), `requireRunningMatch?` (default false) | **Experimental:** resolve one verified build target, run its immutable PRG in fresh PAL and NTSC sessions using `equal_frames`, `equal_time` or checkpoint-counted `equal_game_ticks`, and compare final results, timing, registers and memory; results include `mode`, `requested`, `timing`, `build`, `sourceResolved` and optional `primaryBuild`; one standard failure is reported without losing the other                                                                               |
| `batch_execute`       | read (each step re-checked)               | `steps` (1–64 `{tool, arguments?}`), `continueOnError?` (default false)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Run allowlisted debugging tools sequentially with per-step permission and argument checks; collects at most 4 inline images; never escalates permissions                                                                                                                                                                                                                                                                                                                                      |
| `wait_for_condition`  | emulator-control                          | `condition`, `timeoutMs?` (1–300000, default 10000), `resume?`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Wait for a memory, register, raster, frame or raw VICE expression condition under one overall deadline; reports the stop position and any foreign breakpoint; CPU stopped unless `resume: true`                                                                                                                                                                                                                                                                                               |
| `assert_memory`       | read                                      | `assertions` (1–64 `{address, expected, mask?, compare?}`; `expected` is one byte 0–255, a little-endian two-byte word 256–65535, or a byte array 1–4096), `stopOnFailure?` (default false)                                                                                                                                                                                                                                                                                                                                                                                                 | Assert bytes, little-endian words or sequences against main RAM; returns expected/actual raw hex bytes, pass/fail and first byte offset; mask applies only to single-byte numeric expected values; reads through `withResume`                                                                                                                                                                                                                                                                 |

### 9.2.1 Version 3 tools (10)

| Tool                     | Permission       | Arguments                                                                                                                                                                                                                                                                                                                                            | Purpose / returns                                                                                                                                                                                                                                                                                                                                                |
| ------------------------ | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gameplay_test`          | emulator-control | `name?`, `scenario` (v1/v2 object or path), `target?` (`isolated`/`primary`), `source?`, `buildId?`, `snapshot?`, `maxFrames?`, `stopOnFailure?`, `resume?`, `includeImages?`, `includeImage?`, `reportName?`, `exportPath?`, `retry?`, `timeoutMs?`, `vars?`                                                                                        | Run deterministic v1/v2 scenarios with waits, vars/macros/loops/ready, input, capture, assertions, measures and bounded partial/evidence/status results; defaults to isolated temporary VICE; never batch-allowlisted (§9.23)                                                                                                                                    |
| `frame_budget`           | emulator-control | `frames?`, `warmupFrames?`, `marker?`, `markerPolicy?`, `budgetCycles?`, `reservedCycles?`, `boundaryLine?`, `perFrame?`, `includeWorstTrace?`, `target?` (`primary`/`isolated`), `resume?`, `mode?` (`period`/`active`), `subsystems?`, `budgets?`, `includeVicDmaEstimate?`, `timeoutMs?`                                                          | Measure per-frame VIC-II work cycles between marker checkpoints (period) or active subsystem intervals with optional VIC DMA estimate (active); compare against geometry/explicit or active budgets and report overruns; never batch-allowlisted (§9.15)                                                                                                         |
| `input_replay`           | read             | `action` (`record_start`/`record_stop`/`record_checkpoint`/`list`/`play`/`verify`/`delete`), `id?` (`record_stop`/`record_checkpoint` active base-id guard), `name?`, `snapshot?`, `maxFrames?`, `maxEvents?`, `checkpoint?` (`record_checkpoint` selectors: `memory?`, `screen?`, `registers?`), `target?` (`record_start` only `primary`; `play`/`verify` `isolated` default or `primary`), `exportPath?`, `source?`, `buildId?`, `force?`, `allowDifferentBuild?`, `allowTimelineOnly?` (`verify` opt-in), `resume?` | Record joystick input at frame boundaries, add state checkpoints with `record_checkpoint`, and list, play/verify v1/v2 replays (including v2 loop replay) or delete stored replays; dynamic `emulator-control`, `emulator-write` and `write` checks per action; strict default verification requires meaningful checkpoints; `record_start` rejects `isolated` before side effects and `record_stop` returns the stored collision-suffixed id; never batch-allowlisted (§9.14) |
| `raster_heatmap`         | emulator-control | `frames?`, `stepLines?`, `lineRange?`, `sample?` (`auto`/`chis`/`pc`), `includeImage?`, `includeReport?`, `top?`, `target?` (`primary`/`isolated`), `resume?`, `warmupFrames?`, `snapshot?`, `source?` (`last_build`/`build_id`), `buildId?`, `timeoutMs?`                                                                                           | Sample CPU activity across VIC-II raster lines with honest instruction-start or stop-PC accounting, measurement metadata, coverage denominators, routines and DMA estimates plus optional deterministic standalone PNG report; never batch-allowlisted (§9.16)                                                                                                   |
| `sprite_conflicts`       | emulator-control | `frames?`, `sampleEveryLines?`, `sprites?`, `includeCollisions?`, `resolvePixels?`, `includeImage?`, `includeReport?`, `target?` (`primary`/`isolated`), `resume?`                                                                                                                                                                                   | Analyze VIC-II sprite geometry, overlaps, duplicate pointers/data, visibility and multiplexer hazards with optional opt-in collision latches and deterministic PNG report; never batch-allowlisted (§9.17)                                                                                                                                                       |
| `sid_analyzer`           | emulator-control | `frames?`, `sampleMode?` (`frame`/`line`), `sampleEvery?`, `voices?` (`1`/`2`/`3`/`all`), `detectInterruptions?`, `includeAudio?`, `seconds?`, `path?`, `maxEvents?`, `target?`, `resume?`                                                                                                                                                           | Analyze observed SID register-latch samples across frames or lines (gate/frequency/waveform/pulse/ADSR/filter/volume changes, retriggers, inferred interruptions) with optional WAV audio analysis; never batch-allowlisted (§9.18)                                                                                                                              |
| `visual_regression`      | read             | `action?` (`compare`/`approve`/`list`/`delete`), `name?`, `tolerance?`, `masks?`, `region?`, `crop?`, `after?`, `frames?`, `align?`, `force?`, `requireSameBuild?`, `includeDiff?`, `includeImage?`, `exportPath?`, `exportCurrent?`, `overwrite?`                                                                                                   | Compare live primary VIC-II captures with approved project baselines, export compare images, or approve, list and delete confined baseline PNG/manifest pairs; dynamic `emulator-control` and `write` checks; never batch-allowlisted (§9.20)                                                                                                                    |
| `performance_regression` | emulator-control | `action?` (`compare`/`save_baseline`/`list`/`delete`), `name?`, `baseline?`, `candidate?`, `buildId?`, `scenario?`, `replay?`, `frames?`, `warmupFrames?`, `videoStandard?`, `model?`, `boundaryLine?`, `metrics?`, `thresholds?`, `allowViceVersionMismatch?`, `includeReport?`, `exportPath?`, `format?`                                           | Compare deterministic fresh-boot emulated performance against pinned workload baselines or save/list/delete benchmarks with thresholds, active reports and JSON/HTML/CSV project exports; dynamic `write` checks; never batch-allowlisted (§9.21)                                                                                                                |
| `keyboard_matrix`        | emulator-control | `action` (`down`/`up`/`tap`/`release`), `keys` (1-64 unique safe names), `frames?`, `keymap?` (`c64`/`c128`), `target?`, `resume?`                                                                                                                                                                                                                   | Capability-honest CIA1 matrix probe: VICE 3.9 has no verified matrix backend, so every schema-valid request returns `{supported:false,machine,reason}` without faking input; never batch-allowlisted (§9.19)                                                                                                                                                     |
| `test_report`            | read             | `action` (`start`/`finish`/`abort`/`generate`/`list`/`export`), `name?`, `title?`, `results?`, `includeImages?`, `maxArtifactBytes?`, `exportPath?`, `maxReports?`, `maxReportAgeDays?`, `kind?`, `runId?`, `includeEvidence?`, `overwrite?`                                                                                                         | Collect active-run results or explicit entries, write JavaScript-free HTML/JSON under `reports/`, list all six report kinds and export bundles/evidence to a project directory; export requires dynamic `write`; never batch-allowlisted (§9.22)                                                                                                                 |

### 9.2.2 Screenshot and capture_region export contracts

Both `screenshot` and `capture_region` use strict request schemas (unknown keys
such as the old `path` alias are rejected) and share these options:

- `crop?`: `standard`, `legacy`, `full`, `active` or `native`. C64/C128 accept
  `standard`/`legacy`/`full`/`active` and reject `native`; the default is
  `standard`. VIC-20/PET/Plus4 accept only `native`, which is the default; the
  other modes return an actionable capability error. `capture_region` is
  C64/C128 only and rejects `native`.
- `includeImage?` (default `true`): inlines the PNG as `__mcpImage` for
  `screenshot` or `__mcpImages` for `capture_region`. Setting it to `false`
  requires `export:true` or `exportPath`, otherwise the request is rejected.
- `export?` (default `false`): writes the PNG plus sibling sidecar to a unique
  `frames/` artifact cache name. It requires only the static `read` permission.
- `exportPath?`: project-relative `.png` path (adds `exportPath` and
  `export:{path,bytes,sha256}` to the result). It requires dynamic `write`
  permission; without it the error ends with
  ` requires the write permission; start the server with --project-write.`
  (the message never advertises `--full`). Parent traversal, absolute paths,
  NUL, `.git`, ancestors or targets that are symlinks, and non-regular targets
  are rejected before capture. Existing PNG or sidecar targets are refused
  unless `overwrite:true` is supplied; overwrite writes temp + atomic rename
  with mode `0600`. The PNG and sibling sidecar are committed as one
  transaction: a failed sidecar write removes newly created files and parent
  directories, or restores the previous overwrite pair (reporting any restore
  or backup-cleanup failure).
- `overwrite?` (default `false`): accepted only together with `exportPath`.
  When both cache `export:true` and `exportPath` are supplied, both
  destinations (and both sidecars) are preflighted before capture. Preflight or
  capture failure writes nothing.

`capture_region` coordinates are relative to the selected crop view and must
satisfy `x + width <= view.cols` and `y + height <= view.rows` before capture:
`standard`/`legacy` are 320×200; C64 `active` is 320×200 (RSEL=1) or 320×192
(RSEL=0); C128 `active` is 304×192; `full` is the raw debug dimensions (C64
PAL 504×312, C64 NTSC 520×263, C128 384×272). `capture_region` is C64/C128
only and rejects `native`; the non-VIC native display dimensions (568×284 for
VIC-20, 704×266 for PET and 384×288 for Plus4) apply only to non-VIC
`screenshot` results and crop/display metadata. The `capture_region` result
always has `width`, `height`, `machine`, `videoStandard`, `crop`,
`region:{x,y,width,height}` and `scale`; `width`/`height` are the scaled output
dimensions (`region.width * scale`, `region.height * scale`).

Neither tool returns a top-level `display` or `rasterWindow` key. The crop
object is exactly `{mode,topRasterLine,bottomRasterLine,rows,cols}`;
`topRasterLine`/`bottomRasterLine` are `null` for `full`, C128 pixel-normalized
modes and non-VIC native captures. Every exported PNG (`export:true` cache or
`exportPath`, and `screenshot_sequence` frames) has a sibling
`<png-filename>.crop.json` sidecar written atomically with:

```json
{
  "schemaVersion": 1,
  "machine": "c64",
  "videoStandard": "PAL",
  "crop": {
    "mode": "standard",
    "topRasterLine": 51,
    "bottomRasterLine": 250,
    "rows": 200,
    "cols": 320
  },
  "display": {
    "debugWidth": 504,
    "debugHeight": 312,
    "offsetX": 136,
    "offsetY": 51,
    "innerWidth": 320,
    "innerHeight": 200
  },
  "rasterWindow": {
    "topRasterLine": 51,
    "bottomRasterLine": 250,
    "rows": 200,
    "cols": 320
  }
}
```

`rasterWindow` is `null` for C64 `full`, C128 pixel-normalized modes and
non-VIC native captures. `screen_diff` reads each input's sibling sidecar and
includes `crop`/`display` only when both are valid schemaVersion 1 sidecars,
otherwise it omits them and emits the warning `crop-metadata-unavailable`.
Artifact pruning treats a `.crop.json` sidecar as owned by its PNG and removes
it only with that PNG. `screenshot_sequence` manifests record
`cropMode:"standard"` and per-capture `crop`/`display` geometry for new
captures; old manifests without `cropMode` are read as effective `legacy`, and
v4 does not add a bulk `exportPath` option to `screenshot_sequence`.

### 9.2.3 Version 4 tools (7)

| Tool               | Permission       | Arguments                                                                                                                                                                                                                                                                                                                                                                                                  | Purpose / returns                                                                                                                                                                                                                                                                             |
| ------------------ | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run_frames`       | emulator-control | `target?`, `source?`, `buildId?`, `snapshot?`, `allowViceVersionMismatch?`, `frames`, `boundaryLine?`, `align?`, `warp?`, `resume?`, `timeoutMs?`, `progressEveryFrames?`, `input?`, `memoryWrites?`, `checks?`, `invariants?`, `includeReport?`, `reportName?`, `exportPath?`, `overwrite?`                                                                                                               | Advance deterministic frames in isolated or primary VICE with warp, input/replay expansion, memory writes, checks, invariants, progress, deterministic reports and project export; static `emulator-control` with dynamic `emulator-write`/`write` preflight; never batch-allowlisted (§9.24) |
| `snapshot_fork`    | emulator-control | `snapshot?`, `from?`, `allowViceVersionMismatch?`, `branches?`, `trials?`, `run?`, `concurrency?`, `workerMode?`, `failFast?`, `progressEveryTrials?`, `timeoutMs?`, `overallTimeoutMs?`, `includeReport?`, `reportName?`, `exportPath?`, `overwrite?`                                                                                                                                                     | Run a restored snapshot across up to 1000 trials on a bounded VICE worker pool with checks, invariants, progress, cancellation and reports; always requires dynamic `emulator-write` plus `write` for exports; never batch-allowlisted (§9.25)                                                |
| `memory_checksum`  | read             | `address`, `length`, `algorithm?`, `bank?` XOR `io?` XOR `colorRam?`, `includeHex?`, `expected?`, `compare?`                                                                                                                                                                                                                                                                                               | Checksum a memory range with FNV-1a32, CRC32, CRC16/CCITT-FALSE or SHA-256 and optional expected comparison; strict read-only batch-allowed tool (§9.26)                                                                                                                                      |
| `memory_compare`   | read             | `a`, `b` (each `address`, `length` and optional space selector), `maxMismatches?`, `includeValues?`                                                                                                                                                                                                                                                                                                        | Compare two memory ranges across RAM, I/O, color RAM or named banks with bounded mismatch output and no `matches` key; strict read-only batch-allowed tool (§9.26)                                                                                                                            |
| `artifact`         | read             | `action?` (`list`/`inspect`/`prune`), `kind?`, `prefix?`, `extension?`, `sort?`, `limit?`, `offset?`, `cursor?`, `ref?`, `hash?`, `maxAgeDays?`, `maxFiles?`, `maxBytes?`, `apply?`                                                                                                                                                                                                                        | List, inspect or prune confined cached artifacts with filters, pagination, manifests, pin protection and dry-run/apply prune; dynamic `write` for `prune` with `apply:true`; never batch-allowlisted (§9.27)                                                                                  |
| `sprite_mux_check` | emulator-control | `target?`, `source?`, `buildId?`, `snapshot?`, `allowViceVersionMismatch?`, `frames?`, `sampleEveryLines?`, `captureSpriteWrites?`, `maxWriteEvents?`, `sprites?`, `roleRules?`, `policy?`, `limits?`, `includeCollisions?`, `includeReport?`, `includeImage?`, `includeSpriteSheet?`, `includePerLine?`, `reportName?`, `exportPath?`, `overwrite?`, `resume?`, `timeoutMs?`                              | Trace VIC-II sprite line state and register writes, evaluate mux policies/roles/limits/collisions and emit deterministic reports, PNGs and inline images; dynamic `emulator-write` for snapshots and `write` for exports; never batch-allowlisted (§9.28)                                     |
| `sid_compare`      | emulator-control | `action?` (`compare`/`save_baseline`/`list`/`delete`), `name?`, `baseline?`, `source?`, `buildId?`, `models?`, `frames?`, `traceMode?`, `sampleMode?`, `sampleEvery?`, `voices?`, `detectInterruptions?`, `maxEvents?`, `maxWriteEvents?`, `includeAudio?`, `timeoutMs?`, `includeReport?`, `exportPath?`, `audioExportDir?`, `overwrite?`, `force?`, `tolerances?`, `rules?`, `allowViceVersionMismatch?` | Compare deterministic SID register traces and optional audio across 6581/8580 models against saved baselines, save/list/delete baselines and export reports/audio; dynamic `emulator-write` for audio and `write` for delete/exports; never batch-allowlisted (§9.29)                         |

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
- **Profiler attribution honesty and steady-state methods:** `cpu_profile`
  has an exact method matrix. `method: "auto"` (default) uses steady-state
  `chis` instruction-start sampling when the text monitor and `chis` work, and
  falls back to range-filtered legacy `profile flat` with warning
  `chis-unavailable` and `attributionMethod: "vice-function-context"`.
  `method: "chis"` requires the text monitor and a working `chis`; it returns
  an actionable capability error and never falls back. `method: "vice"` uses
  legacy range-filtered `profile flat` with attribution
  `vice-function-context` and an explanation warning. With no text monitor at
  all, profiling returns the text-monitor capability error. The `chis`
  capability probe runs before boundary alignment/warmup so timeout/cancel
  results do not claim instruction sampling without a probe; an `auto` run
  that fails mid-measurement discards partial chis data, resets frame
  accounting, re-aligns/re-warms as needed and runs the vice path with the
  `chis-unavailable` warning. A result never mixes `chis` and `vice`
  semantics; `methodUsed` and `attributionMethod` state which ran.
- **Chis accounting and coverage:** VICE 3.9 has no binary CPU-history
  command; `chis` is the text-monitor instruction history. Replies are drained
  in chunks of at most 4096 rows and at most 1 MiB per reply without closing
  the sidecar. Every row is an instruction-start timestamp. `chis` profiles
  align to a frame boundary, advance `warmupFrames` complete frames, and then
  measure; the epoch starts after warmup and is always cleaned up in
  `finally`. The delta from a sample to the next sample is attributed to the
  instruction at its start when it is at most 7 cycles
  (`MAX_INSTRUCTION_SPAN_CYCLES = 7`); deltas greater than 7 cycles are added
  to `coverage.unattributedGapCycles` and not attributed. An instruction that
  spans a routine/frame boundary keeps its full delta in the bucket of its
  start and contributes to `spanningCyclesCarried`; no defined cycles are
  silently dropped. Samples and routines are range-limited to the verified
  build PRG payload `[loadAddress, loadAddress + payloadLength - 1]`;
  out-of-range samples are excluded, counted and warned. Only non-negative
  integer `chis` deltas are attributable; fractional, negative and non-finite
  deltas are warned and never added to self cycles or gaps. Measured drain
  parse warnings, row-cap/byte-cap truncation and repeated-window
  `complete:false` warnings are surfaced. A repeated window is treated as
  complete when it already contains every post-warmup row (`oldest <= warmup
marker`); otherwise truncation stays visible. Zero new/parsable chis
  samples fail with `status: "failed"`/`error.code: "runtime"` in explicit
  `method: "chis"`, while `method: "auto"` discards partial chis data,
  re-aligns/re-warms as needed and falls back to vice with `chis-unavailable`.
  In explicit `method: "chis"`, samples that all parse but lie outside the
  verified payload complete with exclusion warnings/zero coverage rather than
  the "no parsable samples" failure. IRQ classification is by routine start
  address in a declared PC range (`irq: "irq"`), other verified program
  routines are `"main"`, and unresolved rows are `"unattributed"`. IRQ
  symbols must resolve from verified build labels inside the verified PRG
  payload; unknown, ambiguous or out-of-payload symbols are rejected before
  spawning. Chis `routines` populate `selfCycles`/`selfPercent` and
  keep `inclusiveCycles`/`inclusivePercent` as `null`; `top` caps emitted
  routines after all coverage, sample and IRQ totals are computed.
  `coverage.coveragePercent` is
  `attributedCycles / (attributedCycles + unattributedGapCycles) * 100` or
  `null` when that denominator is zero; `coverage.instructionStartCoverage`
  is always `"instruction-starts"`.
- **Legacy vice contexts:** `profile flat` rows are function call contexts
  (JS/IRQ/RESET destinations), not instruction PCs. In `method: "vice"` (and
  `auto` fallback) results, `viceContext` exposes
  `{contextAddress, contextSymbol, selfPercent, totalPercent, mappedBy}`
  rows with `mappedBy: "address-range"|"unresolved"`. Symbol mapping is
  limited to the verified PRG payload; out-of-range contexts such as `$fce2`,
  reset/IRQ destinations, or `$4004` are never mapped to a program label such
  as `IO_END`. Routine cycle fields are `null` and VICE percentages populate
  `selfPercent`/`inclusivePercent` as context percentages (not
  instruction-level timing). IRQ separation uses the same declared PC ranges
  when a row address lies inside a range, never stack-based.
- **`cpu_profile` targets, warmup and snapshot:** `target: "primary"`
  profiles the live verified primary build and rejects `source`, `buildId` and
  `snapshot`; primary keeps the CPU stopped unless `resume: true` and the run
  completed. `target: "isolated"` uses a temporary headless VICE from the
  verified last build, a `build_id`, or a verified `snapshot` cache name /
  permitted `.vsf` path; snapshot and explicit `source`/`buildId` are
  mutually exclusive. Snapshot start requires the dynamic `emulator-write`
  permission (preflighted before any spawn) and verifies the manifest
  build/labels through the snapshot foundation. Isolated runs consume the
  hidden entry barrier once via `runToEntry()` before boundary alignment and
  warmup; snapshot targets restore initialized state and skip entry wait.
  Alignment precedes warmup complete frames; after warmup the profile/chis
  epoch starts and is always turned off and isolated children stopped in
  `finally`.
- **`cpu_profile` result and failures:** Results always include `status`
  (`completed`/`failed`/`timeout`/`cancelled`), `ok`, `build`,
  `serverVersion`, `machine`, `videoStandard`, `target`, `frames` (actually
  advanced), `totalCycles`, `profiledCycles`, `framesRequested`,
  `warmupFrames`, `methodRequested`, `methodUsed`, `attributionMethod`,
  `sampleCount`, `coverage`, `routines`, `warnings`, `timedOut` and `error`
  (`{code:"timeout"|"cancelled"|"runtime",message}` or `null` only when
  completed). `irqAttribution` is present when IRQ ranges/symbols were
  requested (`method: "pc-range"`, per-range and aggregate sample/cycle
  fields), `viceContext` is present only for vice results, and `perFrame` is
  present iff `perFrame: true` (max 32 frames) with
  `{frame,totalCycles,profiledCycles,routines,coverage,methodUsed,warnings}`.
  `coverageNote` appears when partial or coverage mismatch applies. Validation,
  capability and permission failures throw before spawning or measuring.
  Timeout/cancel returns a structured partial result (`timedOut: true` only
  for timeout) with cleanup in `finally` and no unbounded monitor calls after
  the deadline; runtime failures after start return `status: "failed"` with
  `error.code: "runtime"`. Cancellation during a frame advance signals the
  host, waits boundedly for settlement, halts the CPU and removes the boundary
  checkpoint before returning. Once `profile on` is sent, `profile off` is
  always attempted (and retried on later cleanup stages) even if cancellation
  interrupts the start; cleanup failures, frame-advance cleanup rejections
  and settlement grace expiries are surfaced as warnings and a runtime
  `failed` result instead of being masked by timeout/cancel; after a frame
  abort, any non-`RunAbortedError` host rejection (including a typed
  `FrameAdvanceCleanupError`) is treated as checkpoint cleanup uncertainty.
  If the dedicated text-monitor sidecar command stream is genuinely hung, a serialized
  `profile off` may only reach VICE after that command's own timeout/abort;
  the bounded cleanup then reports the timeout as a runtime failure so callers
  know the profiler state is not confirmed clean. `cpu_profile` creates no report bundle kind, has no
  `includeReport`/`reportPath` field and returns no inline images.
- **Profiling limitations and non-goals:** `chis` sampling cannot prove
  inclusive call-graph totals, so `inclusiveCycles`/`inclusivePercent` are
  always `null`; exact IRQ entry/exit stack latency is not claimed — declared
  PC ranges are inclusive and labelled. Instructions whose start-to-next
  sample gap exceeds 7 cycles (for example VIC-II badline/DMA stalls) are
  honestly counted in `unattributedGapCycles` instead of guessed into a
  routine. Bounded `chis` history/drain can leave coverage partial, reflected
  in warnings/`coverageNote`. `execution_trace` or labelled `profile flat`
  context percentages remain documented alternatives for call-context views.
  Host speed overhead never changes emulated cycle accounting.
- Machines without VIC-II raster geometry (VIC-20, PET, Plus4) reject
  `frame_advance` and `raster_breakpoint` with an actionable capability error
  before arming any checkpoint.

#### I/O write-only register caveat

I/O-space reads use VICE's side-effect-free monitor `MEM_GET` path (side-effects
flag off) and never write registers. For write-only VIC-II and SID registers,
VICE returns the last-written latch/value it exposes (for example SID
`$d400-$d418` after CPU writes), not live oscillator or envelope state; reads do
not clear collision latches (`$d01e`/`$d01f` are cumulative across frames). When
a VICE build cannot expose a side-effect-free latch read for the requested
register, the read fails with one actionable capability error naming the
register and performs no read with side effects; use `ram` for underlying memory
instead, because the `default` bank follows the CPU memory map and may return
the I/O view or the same latches. Never treat I/O reads as live internal SID or
VIC state. Color RAM has no VICE bank: `colorRam` reads the C64/C128 default
`$d800-$dbff` view normalized to its low nibble (`byte & 0x0f`), while the `ram`
bank returns underlying RAM.

### 9.4 Snapshots

- `snapshot_save` requires `emulator-control`. It DUMPs the machine to a
  same-directory temporary `.vsf`, verifies it is non-empty, computes its
  SHA-256, atomically renames it into `snapshots/<name>.vsf` and writes a schema
  1 `<name>.json` manifest containing byte count, hash, timestamp, VICE version,
  machine, model when the session has an explicit `-model`, video standard and
  project directory, plus the verified `build` identity, `loadingMethod` (`prg`
  or `hot_reload`) and `previousBuildId`
  when the session knows them. The manifest also records the live `sidModel`
  decoded from VICE's `SidModel`/`SidEngine` resources when known (preferring
  the live resource over stale start options and returning the same value in
  the tool result) and optional `base`. Generated names look
  like `snap-YYYYMMDD-HHMMSS-<random>`; an explicit `name` overwrites the
  previous snapshot and manifest atomically. A running machine resumes after
  the dump; a stopped machine stays stopped. Supplying `path` exports a copy
  into the project (extensionless paths gain `.vsf`; `.json` and other
  non-`.vsf` extensions are rejected) and requires project write permission.
- `snapshot_load` requires `emulator-write`. It resolves the `.vsf` by cache
  `name` or permitted `path` (rejecting symlinked ancestors and non-regular
  files), reads the strict sidecar manifest, rejects unknown fields and size or
  SHA-256 mismatches, and refuses a machine, video-standard, model or build
  mismatch unless `force: true` (hash/size verification is never bypassed). A
  snapshot that declares a different build from the running session (or a build
  when the running session has no verified identity) refuses without `force`;
  with `force: true` it warns and adopts the snapshot's build identity and
  loading context. Legacy snapshot manifests missing `build` warn and load;
  missing `sidModel`/`viceVersion` warn and are never assumed. It deletes known
  user breakpoints/watchpoints and rearmable internal hooks before UNDUMP, then
  re-arms them with fresh checkpoint IDs and preserves attached condition
  expressions; the hidden entry barrier is cleared and never re-armed. Partial
  user re-arm failures are reported in `warnings` with re-armed/failed counts,
  while internal re-arm failures are actionable errors. A failed UNDUMP is
  transactional: generation, flags, entry checkpoint, build metadata and hooks
  are restored or a combined rollback error is reported. A successful restore
  increments `stateGeneration` exactly once, resets server frame counter to 0,
  active boundary to 250, stopwatch epoch, joyport cache and held inputs, and
  updates the tracked SID model from the restored live resource. If timing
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
  and requires project write permission. The result reports `path`, `seconds`
  (actual sample-accurate WAV data duration: `wavDataBytes / wav.byteRate`, not
  the requested nominal duration), `frames` (the requested frames),
  `nominalSeconds` (`frames / refreshHz`), `sampleRate`, `channels`, `bytes`
  (WAV data-chunk bytes), `sampleFrames`
  (`dataBytes / (channels * bits / 8)`), `nominalSampleFrames`
  (`round(frames * sampleRate / refreshHz)`), `preambleSamples`
  (`sampleFrames - nominalSampleFrames`), `snapshotUsed` and `warnings`
  (always an array). If `abs(seconds - nominalSeconds) > 1 / refreshHz`, the
  result adds the exact warning `actual-duration-differs-from-nominal`
  without failing; a within-one-frame difference has no warning. Validation of
  short or overlong recordings uses the actual WAV duration. The snapshot-mode
  options, `recordSidAudio(deps, options)` API and `sid_audio_record` schema
  are unchanged.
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
`{tool, arguments?}` steps. It uses a strict allowlist of 28 tools:

`cycle_count`, `frame_advance`, `raster_breakpoint`, `memory_read`,
`memory_write`, `registers`, `disassemble`, `memory_watchpoint`,
`wait_for_condition`, `assert_memory`, `execution_trace`, `cpu_profile`,
`vic_state`, `sid_state`, `memory_map`, `symbol_lookup`, `sprite_viewer`,
`charset_viewer`, `collision_state`, `screenshot_sequence`, `capture_region`,
`screen_diff`, `snapshot_save`, `snapshot_load`, `joystick_input`,
`project_analyze`, `memory_checksum`, `memory_compare`.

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

- `address` (0–65535) and `expected`: one byte (`0–255`), a **little-endian
  two-byte word** (`256–65535`, low byte at `address`, high byte at
  `address + 1`), or an array of 1–**4096** bytes starting at `address`. The
  resolved length must satisfy `address + length - 1 <= $ffff`: a one-byte
  assertion at `$ffff` is valid, while a two-byte word or length-2 sequence at
  `$ffff` is rejected;
- optional `mask` (0–255), allowed **only with a single-byte numeric expected
  value** (`0–255`), never with a two-byte word or any sequence; it affects only
  comparison, while results always report raw bytes;
- optional `compare`: `eq` (default) or `ne` (passes when at least one compared
  byte differs).

`stopOnFailure` defaults to false: all assertions are evaluated and returned.
With `stopOnFailure: true`, evaluation stops at the first failure and returns
only the evaluated results. Each result includes `address`, expected/actual raw
`$xx` hex bytes (a word is shown as its two raw little-endian bytes, for example
`$34 $12`), `pass` and a first-mismatch byte `offset` where applicable. Failure
memory dumps use the resolved length (2 bytes for a word). Reads target main RAM
through `withResume`, so a running machine stays running.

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
  hold for 1–600 frames. Live recordings accept at most 1,024 checkpoints.
  `record_checkpoint` selectors allow up to 64 memory ranges covering at most
  65,536 bytes total (inclusive `$0000`–`$ffff`, read in chunks of at most 4096
  bytes) and up to 64 registers; `screen` is an optional boolean.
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
- `run_until` requires a stopped session. It attaches its stop listener before
  resuming, reuses an existing user breakpoint at the requested address or
  arms a hidden one-shot internal checkpoint, and resolves on any stop; other
  breakpoints/watchpoints return immediately with `cause:"other-checkpoint"`.
  Timeout and cancellation halt the CPU deterministically, verify the halt
  with a fresh register read, and remove the hidden checkpoint, listener and
  timer.
- Reads (`registers`, `memory_read`, `disassemble`, `screenshot`, `screen_text`)
  resume a running emulator after reading, because every monitor command halts
  the CPU. Version 2 read tools follow the same `withResume` policy.
- `type_text` writes at most 255 PETSCII bytes per keyboard feed and chunks
  longer text automatically. CRLF is normalised to LF. It uses VICE
  `KEYBOARD_FEED`, which fills only the KERNAL keyboard buffer after the
  program's IRQ scanner consumes it; it works for BASIC/editor input and
  `GETIN`/`CHRIN`, but cannot inject raw CIA matrix scan codes or drive
  matrix-scanning programs that read `$dc00`/`$dc01` directly. No public matrix
  injection is available on VICE 3.9. For programs that poll the joystick ports,
  use `joystick_input`.
- `screenshot` captures the emulator's framebuffer instantaneously at the moment
  it is called, returning crop metadata and optionally inlining the PNG or
  exporting it with a sibling `.crop.json` sidecar (§9.2.2). For deterministic
  frame-boundary captures use `screenshot_sequence`, which stores every frame,
  its crop sidecar and a manifest with `cropMode:"standard"` and per-capture
  geometry.
- `file_write` refuses paths inside `.git` (including via a symlink) and can
  create parent directories inside the project. File paths are always confined
  to the project; `../` and absolute paths outside it are refused.

### 9.14 Input replay (`input_replay` core and tool contract)

The `input_replay` core module and its exported `inputReplayTool` factory are
part of 4.0.0 and registered in the tool registry. The contract below is shared
with gameplay and report tooling. The tool has static `read` permission and
re-checks action permissions as documented below; it is never batch-allowlisted.

**Replay format (`schemaVersion: 1|2`, `replays/<id>.json`)**

```json
{
  "schemaVersion": 1,
  "id": "move-fire",
  "name": "Move and fire",
  "createdAt": "2026-12-15T00:00:00.000Z",
  "serverVersion": "4.0.0",
  "build": { "schemaVersion": 1, "buildId": "…", "prgSha256": "…" },
  "machine": "c64",
  "videoStandard": "PAL",
  "model": "c64",
  "cropMode": "standard",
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
- `schemaVersion` is `1` or `2`. Both versions accept optional additive
  `cropMode: "standard"|"legacy"`; new recordings default to
  `cropMode: "standard"` and write the field (v2 defaults to `"standard"` and
  writes it too). An old v1 manifest without `cropMode` keeps effective crop
  `"legacy"` for `screenSha256` checkpoints/captures, while an explicit
  recorded `cropMode` is used. v1 rejects only v2 `repeat`/`everyFrames` event
  fields; `cropMode` is accepted by strict v1 readers with migration.
- Joystick masks use logical bits up (1), down (2), left (4), right (8) and fire
  (16). `set` persists until changed, `release` clears, and a `press` with
  `frames: N` holds the mask for N frames and releases at frame `frame + N`.
  Frame indices are relative to the recording start boundary and are
  non-decreasing. Same-frame events keep their `sequence`; on replay, joystick
  events are applied before keyboard events, each in `sequence` order.
- v2 events may add `repeat` (integer `1..1000`, default `1`) and
  `everyFrames` (integer `1..1,000,000`, required iff `repeat > 1`; rejected
  when `repeat === 1`). Expanded base frames must satisfy
  `frame + (repeat-1)*everyFrames <= replay.frames`; a repeated `press` also
  requires `everyFrames > frames` (strictly greater so repeated presses do not
  overlap; equality is rejected) and each syntactic release frame
  `expandedFrame + frames` must fit within `replay.frames`. Each expanded
  press emits a synthetic release at its release frame with the same
  `sequence` and a synthetic marker; `set` persists without a synthetic release
  and `release` carries no duration. Expanded ordering is frame ascending,
  joystick before keyboard, sequence ascending, then repeat index ascending;
  duplicate declared `(frame, sequence)` keys and synthetic/declared collisions
  after expansion are rejected naming the event/expanded index, and the
  expanded cap error names the original event and expansion count. Compact
  JSON on disk retains the repeat fields and is deterministically serialized;
  runtime expands the timeline.
- Keyboard events (`type: "keyboard"`, `keys: [...]`, optional `frames` for
  `press`) are gated by a `keyboard_matrix` capability seam. With no verified
  keyboard backend, recording or replaying a keyboard event fails with an
  actionable capability error instead of silently dropping it; joystick replay
  is fully supported.
- Limits: frames are `0..1,000,000` (both v1 and v2), declared events up to
  **1,000,000**, expanded events up to **1,000,000**, and serialized JSON is
  capped at **16 MB**. Memory checkpoint ranges are inclusive `$0000`–`$ffff`
  pairs with SHA-256 hashes. All unknown fields, bad schema versions, bad
  `cropMode` values, unsafe ids/names/references, unsorted frames, duplicate
  declared keys or post-expansion collisions are rejected even when
  `force: true`. Strict replay readers migrate old v1 manifests without
  `cropMode` to effective legacy and reject unknown fields.
- Verify/compare normalizes only the `FL` register bit 5 (`0x20`) via
  `normalizeCpuFlags` so VICE snapshot-origin restores that set that bit during
  undump do not produce false failures in v1 or v2 verification; all other FL
  bits and all non-flag registers remain exact. Screen SHA-256 checkpoints and
  captures use the effective crop rule above for v1/v2 uniformly.
- A meaningful checkpoint has non-empty `memory`, a defined `screenSha256` or
  non-empty `registers`. Empty legacy checkpoints remain loadable and are
  skipped with a warning
  (`checkpointsSkipped`); they never count in `checkpointsChecked`, are never
  evaluated, and original checkpoint indices are preserved in mismatch reports.
  Live `record_checkpoint` captures use `cropMode: "standard"`; existing v1/v2
  files keep their recorded or legacy-effective crop behavior, and schema
  version, event expansion and artifact serialization are unchanged.
- `verify` compares only the selected assertions: memory ranges by exact
  `start`/`end`/SHA-256 (not array position), the screen PNG by exact SHA-256
  under the effective crop mode, and requested registers by exact value with
  only `FL` bit-5 normalization. Missing actual evidence in the comparator is a
  mismatch. Malformed runtime capture evidence (empty or invalid PNG, short
  memory read, invalid/missing selected register) fails closed and can never
  return `ok: true`. Screen capture validation proves a non-empty valid PNG and
  exact byte hash, not pixel-by-pixel intent. `force` and
  `allowDifferentBuild` govern build/snapshot identity only and never bypass
  mismatches, missing evidence or the strict zero-checkpoint default.
- Replay files are written atomically under `replays/<id>.json` with mode
  `0600`. Colliding ids are suffixed deterministically instead of overwriting.
  Project replay exports use the same no-clobber install (atomic hard link with
  an exclusive-create `O_CREAT|O_EXCL` fallback on filesystems without hard
  links), so an existing or raced target is refused and never overwritten.
  Corrupted or oversized files, symlinked paths and path escapes are rejected.

**Actions**

| Action         | Dynamic permission                                            | Behaviour                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| -------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `record_start` | `emulator-control`                                            | Requires a live running emulator with a verified `BuildIdentity`; aligns to the configured frame boundary if needed. Options: `id?` (requested base id), `name?`, `snapshot?`, `maxFrames?`, `maxEvents?`, `target?` (only `"primary"`; omit or use `"primary"`; `"isolated"` is rejected before side effects with `Input replay record_start records the live primary session; omit target or use target "primary".`). Records `joystick_input`/`frame_advance` primitives at exact relative frame boundaries. Leave `maxFrames` headroom above the final checkpoint frame.    |
| `record_checkpoint` | `emulator-control`                                       | Captures selected state at the current stopped frame boundary: `{ "action": "record_checkpoint", "id"?, "checkpoint": { "memory"?, "screen"?, "registers"? } }`. Selectors only; callers never supply hashes, frames or paths. Captures read-only memory/register/screen evidence after live stopped-boundary fingerprint checks and appends synchronously. Response keys are exactly `action`, `ok`, `id`, `frame`, `checkpointCount`, `checkpoint` (actual selected fields only). Rejects capture/stop races and appends nothing on failure; one capture at a time. |
| `record_stop`  | `emulator-control` (plus `write` for project `exportPath`)    | Finalizes and atomically writes the replay, returning stored actual id (including any collision suffix), path, build, byte size and SHA-256 metadata. Options: `id?` (must equal the active recording base id; a mismatch error names the active base id and leaves the recording active with no side effects while `exportPath` write permission/confinement is not checked), `exportPath?`. Auto-stopped recordings are returned with `autoStopped: true` and their reason. Rejects while a checkpoint capture is in flight. Adds deduplicated `warnings` when there is no meaningful checkpoint or no meaningful checkpoint at the final frame. |
| `list`         | read-only                                                     | Returns replay metadata only (`id`, name, createdAt, buildId, machine, standard, frames, event/checkpoint counts, bytes, relative path) and warnings for skipped invalid files.                                                                                                                                                                                                                                                                                                                                    |
| `play`         | `emulator-control` (plus `emulator-write` for snapshot start) | Replays inputs in a fresh isolated headless VICE session from the immutable replay build by default (`target: "isolated"`), or on the live session with `target: "primary"`. Options: `id`, `target?`, `source?` (`auto`/`replay`/`last_build`/`running`/`build_id`, default `auto`), `buildId?`, `resume?` (primary only, default false). Timeline playback remains unchanged and omits the new verification fields; it is the migration path for timeline-only playback. |
| `verify`       | `emulator-control` (plus `emulator-write` for snapshot start) | Replays inputs and compares meaningful checkpoints at frame boundaries: memory SHA-256 over inclusive ranges, screen PNG SHA-256 under the replay's effective `cropMode`, and registers (`FL` bit 5 normalized for snapshot-origin restores across v1/v2). Strict by default: zero meaningful checkpoints fails unless `allowTimelineOnly: true` is passed, which returns an explicit warning-bearing timeline-only pass (never PASS). Returns deterministic `ok`/`passed`, `verificationMode`, `stateVerified`, `checkpointsChecked`, `checkpointsSkipped`, `finalCheckpointChecked`, `warnings` and `mismatches` with the first mismatch's `frame`, `checkpointIndex`, `kind`, range/register and expected/actual values. Strict build-mismatch refusal unless `force` or `allowDifferentBuild` is true. |
| `delete`       | `write`                                                       | Deletes a confined `replays/<id>.json` artifact; symlinks and missing files are refused.                                                                                                                                                                                                                                                                                                                                                                                                                           |

`record_start`'s `id` is the requested base id. If `replays/<id>.json` already
exists when stopping, the stored replay and the `record_stop` response use the
deterministic suffixed stored id (for example `rec-2`); `record_stop` `id` must
match the active recording base id (`rec`), not the suffixed stored id. Omit
`record_stop` `id` to stop the active recording without an id guard. Unknown or
wrong-action fields are rejected with an action-specific error listing the
allowed fields for that action.

`record_start` auto-stops and writes the replay on session stop, running/last
build change, or when `maxFrames`/`maxEvents` is reached. Recording requires a
verified running identity and frame boundary, and rejects idle/stopped
sessions, missing builds, corrupt build-store artifacts and
`target: "isolated"` before touching the emulator.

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

**Checkpoint workflow and `record_checkpoint`**

- Workflow: `record_start` -> inputs/advances -> `frame_advance` leaving the
  emulator stopped at a tracked frame boundary -> `record_checkpoint` -> advance
  at least one frame before any further same-frame input -> `record_stop`.
  Capture requires a live session with the CPU stopped at a tracked boundary
  and a usable text monitor; a running frame 0 is not checkpointable. Leave
  `maxFrames` headroom above the desired final checkpoint frame. Checkpoints are
  recorded at the actual current relative frame, and joystick input at or below
  the last committed checkpoint frame is rejected until the frame advances
  (same-frame ordering is enforced before any joystick device write).
- `record_checkpoint` request fields are exactly `action`, optional `id` and
  required `checkpoint`; `checkpoint` fields are exactly `memory`, `screen` and
  `registers`. Unknown or misspelled fields are rejected at both levels,
  including caller-supplied hashes, frames or paths. `id`, when present, must
  equal the active recording base id. Error precedence is permission -> schema/
  selector validation -> active recording/base id/lifecycle (including a
  capture already in flight) -> capture state.
- Selector limits: `memory` is a non-empty array of 1–64 strict
  `{start,end}` integer ranges within `0..65535`, `start <= end`, inclusive
  length `end-start+1`, and total length at most 65,536 bytes (duplicates and
  overlaps are allowed within those limits); `screen` is a boolean (`true` is
  meaningful, `false` alone is not); `registers` is a non-empty array of 1–64
  names matching `/^[A-Za-z][A-Za-z0-9_]{0,31}$/` with case-insensitive
  duplicates rejected. A meaningful selection requires non-empty `memory`,
  `screen: true` or non-empty `registers`; `{}` and `{screen:false}` are
  rejected before active/emulator checks. Output register keys are uppercase.
- A successful response has exactly `{ "action": "record_checkpoint", "ok":
  true, "id", "frame", "checkpointCount", "checkpoint" }`, where `id` is the
  active base id, `frame` is the actual relative frame, `checkpointCount` is the
  count after synchronous append, and `checkpoint` contains only the selected
  actual fields (`memory` `{start,end,sha256}` entries, `screenSha256`, and
  uppercase `registers`). Caller hashes/frames are never echoed or copied.
- Capture is read-only: memory is read in inclusive chunks of at most 4096
  bytes through `readMemory`, registers through stopped `registers()`, and the
  screen through `refreshScreenshot({crop:"standard"})` with PNG validation;
  it never resumes, steps, resets, writes memory, drives joystick input or
  restores snapshots. Screenshot presentation/snapshot refresh is
  presentation-only and is ignored by recording/fingerprint observers. Before
  reads and after the last read, full fingerprints recheck live/stopped state,
  build id, machine, video standard, boundary line, `stateGeneration`, timing
  fields, recorder current frame and checkpoint count; only after matching
  checks is the checkpoint appended synchronously. Any failure appends nothing
  and clears the `capturing` guard in `finally`.
- `record_stop` rejects cleanly while a capture is in flight. Auto-stop may fire
  during capture, but finalizes only checkpoints already synchronously appended
  and invalidates the in-flight capture. A partial joystick press failure
  neutralizes/restores input, invalidates/desynchronizes the active recording,
  and cannot produce a fictitious-frame checkpoint; live recordings reject a
  checkpoint with a stale/future frame, non-meaningful assertions, frame beyond
  `maxFrames`, or more than 1,024 checkpoints. `record_stop` returns deduplicated
  `warnings`: no meaningful checkpoints ->
  `input_replay recording has no meaningful checkpoints; add memory, screen, or register assertions before record_stop`;
  otherwise no meaningful checkpoint at final frame `F` ->
  `input_replay recording has no meaningful checkpoint at final frame F`.
  Volatile state is never captured automatically.

**Strict verify fields, warnings and migration**

- `verify` responses and `ReplayExecutionSummary` add `verificationMode`
  (`"state"` or `"timeline_only"`), `stateVerified`, `checkpointsSkipped` and
  `finalCheckpointChecked`; summary `warnings` is omitted when empty and
  top-level `warnings` remains `string[]`. `play` omits these fields and keeps
  its existing response, summary and artifact schema behavior.
- Outcome contract: meaningful checkpoints all match -> `ok`/`passed` true,
  `verificationMode: "state"`, `stateVerified: true`,
  `finalCheckpointChecked` true iff a meaningful checkpoint exists at
  `replay.frames`; report PASS if no warnings, WARN if missing-final or
  skipped-empty warnings. Any mismatch or missing actual comparator evidence ->
  false, state, `stateVerified: false`, `finalCheckpointChecked` true iff a
  meaningful final checkpoint was evaluated; report FAIL. Zero meaningful
  checkpoints with default (`allowTimelineOnly` false/omitted) -> false,
  `timeline_only`, `stateVerified: false`, `finalCheckpointChecked: false`; FAIL
  with the zero-default warning. Zero meaningful checkpoints with
  `allowTimelineOnly: true` -> true, `timeline_only`, `stateVerified: false`,
  `finalCheckpointChecked: false`; WARN, never PASS. Empty legacy checkpoints
  only follow the zero row plus the skipped-empty warning (`S > 0`). `play` is
  unchanged.
- `stateVerified = verify && verificationMode === "state" &&
  checkpointsChecked > 0 && mismatches.length === 0`. `finalCheckpointChecked`
  is true when a meaningful checkpoint at `frame === replay.frames` is
  evaluated, whether it matches or fails; a missing-final warning does not clear
  `stateVerified`. `checkpointsChecked` counts only meaningful evaluated
  checkpoints; skipped empty checkpoints increment `checkpointsSkipped` and
  never `checkpointsChecked`.
- Validation warnings (merged into top-level warnings with first-occurrence
  dedupe, ordered zero/timeline -> skipped -> missing-final):
  - zero meaningful default:
    `input_replay verification found no meaningful checkpoints; add memory, screen, or register assertions or pass allowTimelineOnly: true for an explicit timeline-only pass`
  - explicit timeline-only:
    `input_replay timeline-only verification passed without state assertions (allowTimelineOnly: true)`
  - skipped empties (`N` decimal):
    `input_replay skipped N empty legacy checkpoint(s)`
  - missing final (`F` decimal):
    `input_replay verification checked no meaningful checkpoint at final frame F`
- Verification result/report summaries:
  - zero-checkpoint default failure:
    `Replay verification failed: no meaningful checkpoints (skipped S empty checkpoint(s)).`
  - state mode:
    `Replay verified N checkpoint(s), M mismatch(es), skipped S empty checkpoint(s).`
  - timeline-only explicit pass:
    `Replay timeline-only pass: 0 state checkpoints checked, skipped S empty checkpoint(s).`
- Migration: zero-checkpoint replays previously returned success; now they fail
  by default. Use `play` for timeline-only playback, re-record with
  `record_checkpoint`, or pass `allowTimelineOnly: true` to `verify` for an
  explicit `WARN` timeline-only pass. Legacy v1/v2 manifests with empty
  checkpoints still load and are skipped with a warning; original checkpoint
  indices are preserved in mismatches. `test_report` input_replay details carry
  the new verification fields and use the new summaries; historical results
  missing `verificationMode` keep the old summary
  `Replay verified N checkpoint(s), M mismatch(es).` and old readability, and
  defensive WARN synthesis (when new fields are present, deduplicated) keeps
  timeline-only passes as WARN, missing-final/skipped-empty state runs as WARN,
  and zero-default failures as FAIL.
- Sample runner: `examples/sample-game/scripts/run-sample.mjs` requires live
  `input_replay verify` checks to have `verificationMode === "state"`,
  `stateVerified === true`, `finalCheckpointChecked === true`,
  `checkpointsSkipped === 0`, `checkpointsChecked >= 1`, empty/zero
  `mismatches`, and no warnings; `checks.input_replay` exposes those fields
  alongside `passed`, `checkpointsChecked` and `framesAdvanced`. The committed
  historical report summary stays `{ total: 4, pass: 2, fail: 0, warn: 2 }`.
- Limits and guards: MCP `input_replay` calls serialize through one
  emulator queue, and capture uses pre/post timing/fingerprint rechecks.
  `stateGeneration` bumps lifecycle transitions only, not `step`/`pause`/`run`/
  `writeMemory`; direct non-MCP or concurrent mutation races are not fully
  guarded, and there is no session-wide runtime-change event or exhaustive
  concurrency matrix. Verification proves selected assertions only, not full
  emulator-state equivalence.

### 9.15 Frame budget (`frame_budget` core and tool contract)

The `frame_budget` core module and its exported `frameBudgetTool` factory are
part of 4.0.0 and registered in the tool registry. The contract below is shared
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

**Active mode (`mode: "active"`, ENH-001)**

`frame_budget` also supports true active-work budgets. Effective mode is
`request.mode` when supplied, else `testing.frameBudget.mode` when supplied,
else `period`; successful period results remain byte-compatible with no
`mode`, `status`, `ok` or active fields. Active-only request fields are
`subsystems`, `budgets`, `includeVicDmaEstimate` and `timeoutMs`; supplying
them in period mode is rejected before any VICE spawn. Active mode rejects an
inline `marker`, nonzero `reservedCycles` and `budgetModel: "geometry"`; a
config period `marker` present in active mode is ignored with a warning and
all active start/end markers are declared in subsystems. Static permission is
still only `emulator-control` (no dynamic permission) and the tool is never
batch-allowlisted.

- **Request/config extension:** `mode?: "period" | "active"` has no parse
  default (effective default is `period`). Config extends
  `testing.frameBudget.mode` and strict `testing.frameBudget.active` with
  `{subsystems, budgets, includeVicDmaEstimate?}` validated with exact
  `testing.frameBudget.active.<field>` errors. `subsystems` is 1–16 entries
  `{name, start, end, budgetCycles?, budgetMetric?}` where names are unique
  1–48 characters matching `^[A-Za-z0-9][A-Za-z0-9._-]*$` without control
  characters, markers reuse the `FrameBudgetMarker` contract, normalized
  start/end must differ, a marker may start at most one subsystem and end at
  most one subsystem (an end and start may chain), and `budgetMetric`
  (`inclusive` default, `exclusive`) requires `budgetCycles` (1–1,000,000).
  `budgets` is 1–8 `{name, cycles}` total budgets and `budgetCycles` is
  shorthand for a total budget named `budget` that collides actionably with
  any existing `budget` name. Request `subsystems`/`budgets` replace config
  lists; `includeVicDmaEstimate` defaults to `false` when neither request nor
  config supplies it.
- **Pre-spawn caps:** resolved symbols come only from the selected verified
  build labels; total unique resolved checkpoint specs are capped at **64**
  before spawn (`memoryWrite` ranges expand per byte, so a 65-byte masked
  range is rejected even though the marker schema allows up to 4096 bytes);
  combined checkpoint condition expressions are non-empty and at most **255**
  UTF-8 bytes; observed marker events are capped at **250,000** during the
  run (exceeding the cap fails with an actionable error).
- **Timeout formula:** active-only `timeoutMs` must be an integer
  `1000..300000` and overrides the derived wall budget. Otherwise the derived
  budget is
  `min(120000, max(10000, 2 * expectedEmulatedMs + 10000))` where
  `expectedEmulatedMs = frames * 1000 / refreshHz` (first boundary alignment
  is excluded from the emulated budget; cleanup grace is 10 s).
- **Timeline:** align to the raster boundary line once, then advance exactly
  `totalWindows = warmupFrames + 1 + frames` complete frame windows with
  two-phase boundary checkpoints. Windows are indexed `0..totalWindows-1`;
  windows `0..warmupFrames` are warmup/baseline and excluded from analysis
  (their marker stops still count in `markersFound`), and measured windows
  are `warmupFrames + 1 .. warmupFrames + frames`. Marker timestamps are
  `{frame: windowIndex, line, cycle, cycles}` using the same VIC-II geometry
  formula as period mode; `position.frame = warmupFrames + 1 + frames` on
  completion.
- **Active semantics and anomalies:** at equal timestamps all `end` events
  are ordered before `start` events, within each role by subsystem declaration
  order (then role), so a shared marker chains close-then-open. A per-frame
  stack resets empty each measured frame. Start with the same subsystem open
  is `self-nested-interval`; end with an empty stack is `unmatched-end`; end
  when the top is another subsystem is `crossed-interval`; end equal to its
  start is `zero-length-interval`; end earlier than start is
  `non-monotonic-cycles`; unclosed stack entries at frame end are
  `unclosed-interval`; out-of-window markers are `out-of-window-interval`.
  `markerPolicy: "strict"` fails with an actionable error naming anomaly,
  frame, subsystem and marker; `tolerant` records
  `anomalies: [{kind, frame, subsystem, marker, message}]`, excludes each
  affected frame into `excludedFrames`, warns, and computes stats/pass over
  the remaining valid frames. With zero valid frames tolerant mode does not
  throw: it returns `framesMeasured: 0`, all stats/percentages `0`, pass
  `false` for declared budgets (or `null` when none), warnings and
  `excludedFrames`.
- **Cycles and stats:** per frame, `inclusiveCycles[s]` sums matched interval
  durations for subsystem `s`; `exclusiveCycles[s]` is time where `s` is on
  top of the stack (nested child time subtracted); `activeCycles` is the
  union of matched intervals (sum of exclusive cycles) and
  `idleCycles = frameCycles - activeCycles` with
  `activeCycles + idleCycles === frameCycles` enforced. Active cycles
  **include VIC DMA stalls inside marked intervals**; `idleCycles` means time
  outside all marked intervals and is **not** proof of CPU idle. Stats are
  `{avg (round6), min, max, peak: number (= max)}` over `framesMeasured`
  (subsystem averages include zero-activity frames). `measurement` is exactly
  `{kind: "active-work", timebase: "vic-raster-geometry", granularity:
"instruction-boundary", includesVicDmaStalls: true,
activeDefinition: "union-of-matched-interval-durations",
idleDefinition: "outside-active-intervals"}`.
- **Budgets/overruns:** subsystem budget work uses its declared metric
  (default `inclusive`); total budget work is union `activeCycles`. Formulas
  match period mode: `overrunCycles = max(0, work - budget)`;
  `overrunPercent = round6(overrunFrames / framesMeasured * 100)` (0 when
  none); `overrunCyclePercent = round6(totalOverrun / totalWork * 100)` (0
  when total work is 0); per-frame row `overrunPercent = round6(overrun /
budget * 100)` when positive else 0; `worstFrames` caps at 10 positive rows
  sorted overrun desc, work desc, frame asc; each budget passes when
  `framesMeasured > 0 && overrunFrames === 0`; top `pass` is `null` with no
  declared total/subsystem budgets, otherwise AND of every declared budget.
- **Result shape:** `mode: "active"`, `status`
  (`completed`/`timeout`/`cancelled`), `ok` (`status === "completed"`),
  `build`, `serverVersion`, `target`, `framesRequested`, `framesMeasured`,
  `warmupFrames`, `markersFound`, `frameCycles`, `cyclesPerLine`,
  `linesPerFrame`, `videoStandard`, `boundaryLine`, `measurement`,
  `activeCycles`, `idleCycles`, `subsystems` (`{name, start, end,
intervalsMeasured, inclusiveCycles, exclusiveCycles, budget?}` where
  `start`/`end` use the period marker resolution shape plus source and
  `budget` is optional with `metric, budgetCycles, pass, overrunFrames,
overrunPercent, overrunCyclePercent, peakOverrunCycles, worstFrames`),
  `budgets` (`{name, budgetCycles, pass, overrunFrames, overrunPercent,
overrunCyclePercent, peakOverrunCycles, worstFrames}`), `pass`, optional
  `perFrame` (present when requested, default `true`, rows `{frame,
activeCycles, idleCycles, subsystems, vicDmaEstimate?}`), optional
  `vicDmaEstimate`, `markerPolicy`, `anomalies`, `excludedFrames`,
  `warnings`, optional `worstTrace` (`worstFrame` is the highest
  `activeCycles`, ties earliest; still captured with `chis 50` after the final
  measured frame with the same caveat), `position`, and `partial: true` only
  on timeout/cancel.
- **VIC DMA estimate (opt-in, always an estimate):** with
  `includeVicDmaEstimate: true` the runner samples at most **one** VIC state
  read (`$d000-$d01d`) per measured frame and reuses the raster-heatmap
  VIC-II register/DMA helpers and standard PAL/NTSC geometry. The estimate is
  labeled `kind: "estimate"`, `model: "vic-ii-register-static-frame"`,
  `basis: "per-frame VIC register sample + standard VIC-II DMA timing
model"` with fixed assumptions; its exact shape includes `available`,
  optional `reason`, `sampledFrames`, `badlineCycles`, `spriteDmaCycles`,
  `totalCycles`, `activeOverlapCycles`, `idleOverlapCycles`,
  `activeExcludingStallsEstimate` (all stats) and `assumptions`. Sample
  failures or an unavailable VIC register read degrade to `available: false`
  with `reason` and a warning; the estimate (and per-frame `vicDmaEstimate`
  `{badlineCycles, spriteDmaCycles, totalCycles, activeOverlapCycles,
idleOverlapCycles}`) never affects `pass`.
- **Timeout/cancel:** active (and period) timeout/cancel returns a structured
  partial result with `status: "timeout" | "cancelled"`, `ok: false`,
  `partial: true` and computed fields zero/null per schema (active pass is
  `false` when budgets are declared, otherwise `null`), stops timers,
  checkpoints, and isolated children in `finally` within the 10 s grace,
  makes no post-deadline monitor calls and never resumes a primary session;
  server-level cancellation still replies `Run cancelled.` through the server cancellation mapping.

### 9.16 Raster heatmap (`raster_heatmap` core and tool contract)

The `raster_heatmap` core module and its exported `rasterHeatmapTool` factory
are part of 4.0.0 and registered in the tool registry. The tool has static
`emulator-control` permission and a JSON schema object with
`additionalProperties: false`; it is never batch-allowlisted. It is only
supported on C64 and C128 (VIC-II PAL/NTSC geometry); other machines return
`{supported: false, machine, reason}` with an actionable reason and never
invent fake data.

**Request defaults and limits**

- `frames?` defaults to `4` (`1`–`60`): frames sampled after alignment/warmup.
- `stepLines?` defaults to `8` (`1`–`32`): raster lines per sampling bucket.
- `lineRange?`: inclusive `{start, end}` within the profile's raster lines
  (`0`–`311` PAL, `0`–`262` NTSC, with `start <= end`); defaults to the whole
  frame. Out-of-profile bounds fail with an actionable error before a session
  is spawned.
- `sample?` defaults to `auto` (`chis`, `pc` or `auto`).
- `includeImage?` defaults to `false`: inline at most one layout-deterministic
  PNG through `__mcpImages` when it is ≤1 MiB; an oversized PNG is omitted with
  a warning and `imagesOmitted: true`.
- `includeReport?` defaults to `false`: write the layout-deterministic standalone
  PNG under `reports/` through the confined `ArtifactStore`, with deterministic
  filename `raster-heatmap-<buildId12>-<method>-<frames>f-<resolution>s-<start>-<end>.png`.
  It returns `renderInfo: {width, height, sha256}` (exact bytes hash) and
  `image: {path, width, height, sha256}`. This is not one of the six report-bundle
  kinds and creates no report manifest. Report finalization happens before an
  optional primary resume, including for timeout/cancel partial results.
- `top?` defaults to `5` (`1`–`50`): maximum symbols reported per line bucket,
  resolved only from the selected verified build's labels within the verified
  PRG payload.
- `target?` defaults to `primary` (`primary` or `isolated`); `resume?` defaults
  to `false` and is rejected when `target` is `isolated`.
- `warmupFrames?` defaults to `0` (`0`–`120`): complete frames advanced from
  deterministic frame alignment after entry consumption and before sampling.
- `snapshot?`: isolated-only verified cache snapshot name or `.vsf` path
  (mutually exclusive with `source`/`buildId`). It requires dynamic
  `emulator-write` permission preflight with the exact suffix ` requires the
emulator-write permission; start the server with --full or --agent.` before
  any spawn or snapshot preparation. The manifest build identity/labels are
  verified through the shared snapshot contract; the restored initialized state
  skips the entry wait, then aligns/warms before sampling.
- `source?`: `last_build` (default) or `build_id`, isolated-only. `buildId` is
  required iff `source` is `build_id` and rejected otherwise. Primary rejects
  `snapshot`, `source` and `buildId` in schema/core validation before spawning.
- `timeoutMs?`: integer `1000`–`300000`, default `120000` ms. Validation,
  capability and permission failures throw before spawning; post-start timeout
  and cancellation return a structured partial result with `status:
"timeout"`/`"cancelled"` and `ok: false`.
- `resolutionLines` is `min(stepLines, lineRange.end - lineRange.start + 1)`.
  Buckets start at `lineRange.start` and advance by `stepLines`; a bucket's
  `line` is its first raster line and its width is `min(stepLines, end - line + 1)`.

**Methods and capability honesty (VICE 3.9 feasibility bounds)**

- Isolated C64 runs start with the hidden entry checkpoint, consume/remove it
  once through `runToEntry()` before boundary alignment/warmup, and use
  deterministic frame alignment for warmup; snapshot runs restore initialized
  state and skip entry wait. The CPU is never paused at an arbitrary point.
- `sample: "pc"` never calls the text monitor or `chis`, even if the session
  has one. It starts an isolated session with `textMonitor: false` (unless
  warmup frame stepping needs it), stops at each sampled line boundary, reads
  the raster registers and PC, and attributes the elapsed interval clock cycles
  and PC sample to the bucket start that preceded the interval. It is line-stop
  sampling, not cycle-accurate; every PC result says `cycleAccurate: false` and
  warns.
- `sample: "chis"` requires the text monitor and working `chis` capability.
  Unavailable or unsupported `chis` is an actionable capability error; it never
  silently becomes PC. History is drained through the shared bounded sampler
  (at most 4096 rows per command and 1 MiB reply bytes, never closing the
  sidecar), and accounting uses instruction-start timestamps: deltas ≤7 cycles
  (the shared `MAX_INSTRUCTION_SPAN_CYCLES = 7` cap) are attributed to the
  instruction at their start; a boundary-spanning instruction keeps its full
  delta in the bucket of its start line and contributes to
  `spanningCyclesCarried`; gaps >7 cycles are added to `unattributedGapCycles`
  and are not attributed. Samples/routines are range-limited to the verified PRG
  payload; out-of-range samples are excluded, counted and warned.
- `sample: "auto"` (default) uses `chis` only when the text monitor is present,
  `chis 1` validation succeeds and sampled intervals have complete history
  coverage. If the text monitor is absent, `chis` is unavailable/fails, or
  coverage is incomplete, it falls back to `pc` with a warning and reports
  `requestedSample: "auto"` plus actual `method: "pc"`. Explicit `sample:
"chis"` errors instead of silently falling back.
- Unsupported machines (VIC-20, PET, Plus4) return
  `{supported: false, machine, reason}` without touching the emulator.

**Result fields and formulas**

- Existing fields are preserved: `build`, `serverVersion`, `target`, `method`
  (`chis`/`pc`), `requestedSample`, `resolutionLines`, `frames`, `lineRange`,
  `samplesPerLine`, `coverage`, `cycleAccurate`, `lines`, `peak`,
  `averageUtilizationPercent`, `warnings`, `vicDma`, optional `renderInfo`,
  `png` (stripped from JSON) and optional `image`. Added fields: `status`
  (`completed`/`timeout`/`cancelled`), `ok` (`status === "completed"`),
  `warmupFrames`, `samplesRequested`, `samplesCollected`, `attributedCycles`,
  `unattributedGapCycles`, `spanningCyclesCarried`, `coveragePercent`
  (`round6(attributedCycles / (attributedCycles + unattributedGapCycles) * 100)`
  or `null` when the denominator is 0), `measurement`,
  `cycleAccurateReason` and `routines`.
- `cycleAccurate` is retained as a deprecated boolean and is always `false` for
  both sampled methods, with `cycleAccurateReason:
"sampled-instruction-start-not-cycle-exact"`. `measurement` is exactly
  `{method, timebase: "vic-raster-geometry", granularity:
"instruction-boundary"|"stop-pc", instructionStartTimestamps,
maxInstructionSpanCycles: 7, attribution:
"instruction-sampling"|"stop-pc", rangeLimitedSymbols: true,
spanningCyclesCarried}`.
- `samplesRequested = frames * bucketCount`; `samplesCollected` counts collected
  bucket intervals. `attributedCycles` and `unattributedGapCycles` cover all
  included instruction delta cycles (attributed + >7-cycle gaps); PC mode
  attributes interval cycles with zero gaps. `coverage.cycleAccurate` is always
  `false`; `coverage` keeps its existing interval/stop/history fields and
  `complete` semantics.
- Each `lines` row is
  `{line, cyclesMeasured, samples, utilizationPercent, topSymbols, badline, spriteDmaEstimate}`.
  `samples` counts the sampled frame intervals contributing to that bucket.
  `cyclesMeasured` is elapsed interval cycles for `pc`; for `chis` it is the
  full capped instruction-start delta (≤7 cycles) assigned to the bucket of the
  instruction's start line, not split across lines. `cyclesBudget` is implicitly
  `bucketWidth * cyclesPerLine * samples` (PAL 63 cycles/line, NTSC 65
  cycles/line). `utilizationPercent = round6(cyclesMeasured / cyclesBudget *
100)` (0 when `samples` is 0); it is not clamped, so instruction-granular stop
  boundary jitter can produce values slightly above 100%. `chis` line
  utilization reflects attributed instruction cycles; >7-cycle gaps are counted
  in `unattributedGapCycles` and not attributed to a line/routine.
- `averageUtilizationPercent = round6(sum(cyclesMeasured across rows) /
sum(bucketWidth * cyclesPerLine * samples across rows) * 100)` (weighted by
  each row's cycle budget/samples). `peak` is
  `{line, cyclesMeasured, samples, utilizationPercent}` for the highest
  utilization row, tie-broken by the lower line.
- `samplesPerLine = round6(total samples across rows / number of reported
buckets)` (the average samples per reported line bucket; equals `frames` on a
  complete run).
- `routines` aggregates per routine/symbol across all sampled lines/frames with
  exact fields `{symbol: string|null, address, addressHex, endAddress,
endAddressHex, samples, selfCycles: number|null, selfPercent: number|null,
inclusiveCycles: null, inclusivePercent: null}`. `chis` self cycles come from
  capped instruction-start deltas; `pc` self cycles come from stop-PC interval
  attribution. Routines/symbols outside the verified PRG payload are excluded
  with a counted warning; inclusive fields are always `null` (sampling cannot
  prove call-graph inclusive totals). Sorting is descending self cycles then
  ascending address.
- `topSymbols` entries are
  `{symbol, address, offset?, cyclesMeasured, samples, percent}`, range-limited
  to the verified PRG payload. In-payload PCs resolve with the existing
  `SymbolIndex.nearest` convention (nearest label at or below the PC; `offset`
  is the exact byte offset); in-payload PCs below every label use the
  deterministic address label `$xxxx`. Each distinct PC is kept separate even
  when several PCs share one label. `chis` sorts by `cyclesMeasured` desc, then
  `samples` desc, then symbol, address and offset; `pc` sorts by `samples`
  desc, then `cyclesMeasured` desc, then symbol, address and offset. Entries
  are capped by `top`.
- `vicDma` reports the existing estimate model
  `{estimate: true, badlineRange: {start: 48, end: 247}, spriteDmaFormula}`.
  `badline` requires any bucket line meeting the sampled DEN, line `$30`–`$f7`
  and `(line & 7) === YSCROLL` condition. `spriteDmaEstimate` averages per-frame
  estimated sprite DMA cycles from latch-free `$d000`–`$d01d` reads (Y-expand
  doubles 21 lines to 42; X-expand does not change the estimate). Failed
  register reads are counted and warned; these are estimates, not measured CPU
  cycle steals.

**Deterministic PNG layout, targets, cleanup and limits**

- The PNG layout and encoding are deterministic with a 5x7 bitmap font drawn in
  code (no OS fonts, timestamps or random values):
  `width = max(240, 32 + buckets * cellWidth)` with
  `cellWidth = clamp(floor(624 / buckets), 2, 16)`;
  `height = 44 + frames * 8 + 48`. X is line buckets, Y is sampled frames;
  cells use the fixed scale `0% (8,12,24) -> 25% (24,60,140) -> 50%
(16,150,140) -> 75% (230,196,36) -> 100% (232,52,40)`, with a legend bar,
  title/method/resolution/frames/line-range labels. The maximum 312-bucket by
  60-frame image is 656x572 pixels. Rendering is deterministic for identical
  heatmap input; `renderInfo.sha256` is the SHA-256 of the exact PNG bytes.
  Live VICE runs are not guaranteed byte-identical across separate runs because
  line-stop cycle jitter can change measured cycles/utilization slightly.
- `primary` requires a live primary session with a verified running build; it
  pauses, arms/removes only its own internal raster checkpoint, leaves the CPU
  stopped by default and resumes only after a completed run and any
  `includeReport` finalization when `resume: true`. Failures, timeouts,
  cancellations and report write failures always leave it stopped. `isolated`
  resolves `source: "last_build"` from the verified last build or `source:
"build_id"` from the requested verified build (or a verified snapshot),
  starts a fresh headless temporary VICE from the immutable `builds/` PRG/labels
  or restores the snapshot, never touches primary and always stops the child in
  cleanup.
- All created checkpoints are deleted newest-first within a shared 10 s cleanup
  grace that reserves time for stopping the temporary child; late checkpoint
  IDs from timed-out arming calls are cleaned up, resume/stop waits are raced
  against the deadline with rejection handlers attached, and timeout/cancel
  results preserve partial arrays/metrics while no unbounded monitor call is
  issued after the deadline.
- Tests pin exact span/gap/carry accounting, coverage denominator 100% and null
  zero, range-limited symbols/routines, measurement/cycleAccurateReason exact,
  fallback matrix, warmup/snapshot validation/permission preflight with no
  spawn, deterministic PNG hash and inline cap, report standalone/no manifest,
  cleanup on timeout/cancel, PAL/NTSC geometry and the bounded 60-frame by
  312-line step-1 PC cap workload on real VICE.

### 9.17 Sprite conflicts (`sprite_conflicts` core and tool contract)

The `sprite_conflicts` core module and its exported `spriteConflictTool` factory
are part of 4.0.0 and registered in the tool registry. The tool has static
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
part of 4.0.0 and registered in the tool registry. The tool has static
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
  Result `audio` includes `{path, sampleRate, channels, peak, rms, seconds, frames, nominalSeconds, sampleFrames, nominalSampleFrames, preambleSamples, warnings, analysis}`,
  using the same actual WAV `seconds` and nominal/preamble fields as
  `sid_audio_record`; recorded audio warnings (including
  `actual-duration-differs-from-nominal`) are copied to `audio.warnings` and
  also surfaced in the top-level `warnings` array.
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
are part of 4.0.0 and registered in the tool registry; the tool is not in
`batch_execute`'s allowlist. The tool has static `emulator-control` permission
and a strict JSON schema object.

**VICE 3.9 feasibility result and ruling**

- A mandatory real-VICE spike probed VICE 3.9.0.0 (`x64sc`) binary monitor
  commands, resources and joyport devices with a 6502 program that disables
  IRQs, writes each active-low row mask (`fe fd fb f7 ef df bf 7f`) to `$dc00`
  and records `$dc01` for all eight rows. The complete probes, commands and
  observed bytes are recorded in [`keyboard-matrix-vice39.md`](docs/spikes/keyboard-matrix-vice39.md).
- `KEYBOARD_FEED` (0x72) only fills the KERNAL keyboard buffer after the
  program's IRQ scanner consumes it (`$0277` held PETSCII `$c1` for `"A"`);
  every matrix row still read `$dc01 = $ff`. There is no verified public matrix
  injection path in VICE 3.9. Candidate matrix-state resources (`KeyMatrix`,
  `KeyboardMatrix`, `KeyboardState`, `KeyState`, `KeyPressed`, `PressedKeys`,
  `KeysDown`, `KeyboardBuffer`, `KeyBuffer`, `Keybuf`) returned `not exist`
  (error 0x01), and the dumped resource inventory has no key-state resource;
  `KeymapIndex`/`KeyboardMapping` writes left the matrix unchanged.
- `JOYPORT_SET` device 37 corrupts shared CIA lines rather than emulating keys:
  even neutral (`$1f`) makes every row read `$1f` due to upper-line masking,
  port 1 `$1e` drives the same column low on every row
  (`1e 1e 1e 1e 1e 1e 1e 1e`), port 1 `$00` drives all rows `$00`, and port 2
  `$1e` forces the row line in `$dc00` regardless of the scanned row; keypad
  device 22 had no matrix effect. `JOYPORT_SET` is therefore never mapped as keyboard input, and no fake backend is added.
- No verified public VICE 3.9 mechanism exists to drive CIA1 matrix rows and
  columns, and no maintained extension/adaptor is available in scope. The tool
  therefore never fakes input: every schema-valid request (any machine, action
  `down`/`up`/`tap`/`release`, `keys` 1-64 unique safe names, `frames` 1-600,
  `keymap` `c64`/`c128`, `target` `primary`/`isolated`, `resume`) returns
  `{supported: false, machine, reason}`. The reason names VICE 3.9,
  `$dc00/$dc01`, no verified public matrix injection, `KEYBOARD_FEED` only
  filling the KERNAL keyboard buffer after the program IRQ scanner consumes it,
  and `JOYPORT_SET` device 37 corrupting shared CIA lines; it points to the
  spike report and tells callers to use `type_text` for BASIC/editor/KERNAL
  prompts or `joystick_input` for joystick-port programs. No fake backend and
  no joyport keyboard mapping are used.
- Validation happens before the capability result: missing/empty/duplicate or
  overlong keys, unknown actions, `frames` outside 1-600, invalid keymap/target
  and `resume: true` with `target: "isolated"` are rejected as actionable
  argument errors. No emulator command, frame step, snapshot or child process
  is executed.
- `type_text` uses VICE `KEYBOARD_FEED`, which fills only the KERNAL keyboard
  buffer after the program's IRQ scanner consumes it. It works for BASIC/editor
  input but cannot inject raw CIA matrix scan codes and cannot drive programs
  that read the keyboard matrix directly; matrix-scanning programs need
  `joystick_input` or a future verified capability. Running scenarios,
  gameplay/replay keyboard operations and input replay remain capability-gated;
  `run_frames`, `snapshot_fork`, `input_replay` and `run_until` reject keyboard
  events/input actionably rather than silently dropping them. No keyboard
  matrix backend is added in v4.
- A future verified backend (for example a maintained VICE extension/patch) can
  replace the capability gate and implement the planned contract: 8x8
  active-low named keys/row-column coordinates, `down`/`up` persist until
  `release`, `tap` holds exact frames and releases in `finally`, cleanup on
  stop/reset/snapshot/emulator change, and structured
  `{build, serverVersion, keys, matrixState, held, position, backend}` results.
  Until then no input behavior is claimed.

### 9.20 Visual regression (`visual_regression` core and tool contract)

The `visual_regression` core module and its exported `visualRegressionTool`
factory are part of 4.0.0 and registered in the tool registry; the tool is not
in `batch_execute`'s allowlist. The tool has static `read` permission, a strict
JSON schema object with `additionalProperties: false`, and a description of at
most 200 characters.

**Actions and permissions**

| Action              | Permission                                                                                                             | Behaviour                                                                                                                                                                                                                                                                            |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `compare` (default) | `read`, plus dynamic `emulator-control` (`--emulator-control or --agent`) and dynamic `write` when `exportPath` is set | Capture the live primary VIC-II display/region after optional deterministic timing, validate the approved baseline, diff it and return metrics/pass; writes only an optional cache diff under `diffs/` and optional confined project export files, and never modifies baseline files |
| `approve`           | dynamic `write` (`--project-write`) **and** `emulator-control` (`--emulator-control or --agent`)                       | Capture the live screen and atomically write the baseline PNG and manifest pair under the project's `tests/visual/`; refuses overwrite unless `force: true`                                                                                                                          |
| `list`              | `read`                                                                                                                 | List valid baselines under `tests/visual/` without starting VICE or touching files                                                                                                                                                                                                   |
| `delete`            | dynamic `write` (`--project-write`)                                                                                    | Delete the named confined PNG + manifest pair; refuses missing names, traversal and symlinks                                                                                                                                                                                         |

Dynamic permission checks run before build resolution, capture, filesystem or
artifact side effects. Permission errors name the exact flags:
`Visual regression compare requires the emulator-control permission; start the server with --emulator-control or --agent.`,
`Visual regression export requires the write permission; start the server with --project-write.`,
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
  excluded from overall changed-pixel counts, percent, bounding box, rows, max
  channel delta and diff highlighting. `totalPixels` remains the full image
  area. The result's `metrics.masks` reports one raw-diff diagnostic per
  effective mask (`index` 0-based, rectangle `x/y/width/height`,
  `excludedPixels` = mask area, `changedPixelsInsideMask` from raw before/after
  pixels above `channelDelta`, and raw `maxChannelDelta` inside the mask) for
  evidence only; thresholds and overall metrics still exclude masks.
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
- `crop?` (`approve` only): `standard` (default) or `legacy`; recorded in the
  baseline manifest as `cropMode`. Old manifests missing `cropMode` are read as
  effective `legacy`. `compare` always uses the baseline manifest's `cropMode`
  for live capture and reports it; the compare request has no `crop` override
  and `/crop` is rejected.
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
  to skip cache diff storage and any inline diff image, provided `exportPath`
  is not set; with `exportPath`, `difference.png` is still rendered and
  exported deterministically.
- `exportPath?` (`compare` only): project-relative export **directory**.
  Requires dynamic `write`; preflights the parent chain, project confinement,
  `.git` segments, symlinks, non-regular entries and existing target files
  before any baseline read/capture/artifact side effect. Always writes
  deterministic `difference.png` (even when `includeDiff: false`) and, when
  `exportCurrent: true`, `current.png`; compare never modifies baselines.
- `exportCurrent?` (default `false`): also write `current.png` into
  `exportPath`; requires `exportPath`.
- `overwrite?` (default `false`): only allowed with `exportPath`; false refuses
  existing `difference.png`/`current.png` targets. True replaces the specified
  files atomically via a staged confined directory swap while preserving
  unrelated files and cleaning temporary entries on failure.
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
  "cropMode": "standard",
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
the selected region, normalized tolerance, validated masks, `cropMode`
(`standard` by default or `legacy` from `crop`), PNG dimensions, exact byte
SHA-256 and relative PNG file name. `createdWithBuild` is provenance only;
baseline comparisons do not pin old builds.

Manifest validation is strict and rejects malformed or tampered baselines with
an actionable one-sentence error: every field/type must be present (unknown
fields rejected), `schemaVersion` must be 1, `name` must match the requested
baseline, `png` must be the confined relative `<name>.png` inside `tests/visual`
(no absolute paths, traversal or other names), `sha256` must be 64 lowercase
hex characters matching the actual PNG bytes, `region` must fit the 320x200
display, `width`/`height` must equal both the region dimensions and the decoded
PNG dimensions, `machine` must be a known machine id, `videoStandard` `PAL` or
`NTSC`, `cropMode` (optional; old manifests missing it migrate to effective
`legacy`, explicit values must be `legacy` or `standard`, unknown fields are
rejected), `createdWithBuild` must contain 64-hex `buildId`/`prgSha256`,
tolerance fields and ranges must be valid, masks must fit inside the PNG, and
`approvedAt`/`approvedBy` must be valid. Any symlink in the `tests`/`tests/visual`
path components or in the PNG/manifest target is rejected, as is any realpath
escape outside the project. On `compare`, a manifest machine or video-standard
mismatch refuses before capture unless `force: true` (which warns);
`requireSameBuild` mismatch refuses regardless of `force`.

**Action result shapes**

- `compare` returns
  `{action:'compare', ok: pass, pass, build, serverVersion, machine, videoStandard, cropMode, name, baseline, baselineBuild, current:{build, sha256, width, height}, metrics:{changedPixels, changedPercent, totalPixels, maxChannelDelta, bbox, rows, region, masks:[{index,x,y,width,height,excludedPixels,changedPixelsInsideMask,maxChannelDelta}]}, thresholds:{channelDelta,maxChangedPixels,maxPercent}, masks, diff?:{path,id,bytes,width,height,sha256}, exportedFiles:[{path,bytes,sha256}], warnings, __mcpImages?, imagesOmitted?}`.
  `baseline` is the validated manifest plus absolute `pngPath` and
  `manifestPath`; `baselineBuild` is `createdWithBuild`; `metrics.region` is the
  baseline single region. `exportedFiles` is always present (empty without
  `exportPath`) with project-relative POSIX paths in deterministic order
  (`difference.png`, then `current.png` when requested), actual byte counts and
  SHA-256 of the written content. `ok` mirrors `pass`.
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
visual_regression { "name": "title", "exportPath": "exports/title", "exportCurrent": true, "includeDiff": false }
visual_regression { "name": "title", "tolerance": { "channelDelta": 8, "maxChangedPixels": 12, "maxPercent": 0.5 }, "masks": [{ "x": 0, "y": 0, "width": 8, "height": 8 }] }
visual_regression { "action": "list" }
visual_regression { "action": "delete", "name": "title" }
```

### 9.21 Performance regression (`performance_regression` core and tool contract)

The `performance_regression` core module and its exported
`performanceRegressionTool` factory are part of 4.0.0 and registered in the tool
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
`exportPath` only with dynamic `write`; `includeReport` writes the unchanged
JSON report to the artifact cache `reports/` and needs no project-write.
`list` and `delete` reject `exportPath`, `includeReport` and `format` instead of
ignoring them. Before any measurement, baseline write or cache report artifact,
`exportPath` is preflighted through the hardened project export path rules: the
path must be project-relative without traversal or `.git` segments; an existing
symlink or non-regular target is refused; every existing parent component must
be a real directory (not a symlink or file) whose resolved path stays inside the
project directory; missing parent directories are created only at write time,
and the atomic temp+rename write re-checks the target to close TOCTOU races.
Missing/tampered baselines are refused before any measurement session starts, so
a candidate is never executed as the baseline.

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
- `exportPath?`: optional project-relative file path for the report in the
  selected format (`compare`/`save_baseline` only; rejected for `list`/`delete`;
  atomic temp+rename through the hardened project export writer, mode `0600`,
  preflighted before measurement/baseline/cache writes and re-checked at write
  time, refuses symlink targets and symlink/non-directory parent chains,
  overwrites only regular files) and returns it as `reportPath`; requires
  `write` (`--project-write`). When both `includeReport` and `exportPath` are
  provided, the cache artifact is also returned as
  `reportArtifact`/`reportArtifactPath` as unchanged JSON while `reportPath` is
  the project export path.
- `format?`: optional `json`, `html` or `csv` for `exportPath`
  (`compare`/`save_baseline` only; rejected for `list`/`delete`; requires
  `exportPath`). When omitted it is inferred from the extension
  (case-insensitive): `.csv` → `csv`, `.html` → `html`, `.json` or any other
  extension → `json` (other extensions remain safe project file paths). An
  explicit `format` must match the inferred format or the request is rejected
  with an actionable error before measurement/writes.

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
attribution, contextRows, warnings, perFrame?, perFrameTruncated?,
coverageNote?}` from VICE `profile flat 500`. `attribution` is
  `"vice-function-context"`; `contextRows` carries the shared raw context
  mapping `{rawAddress, rawSymbol, mappedBy, withinPayload}` and `warnings`
  (also surfaced in top-level result warnings) explains the function-context
  attribution and any out-of-range contexts. `routines` contains at most 100
  entries sorted by self cycles with `{address, symbol?, offset?, totalCycles,
selfCycles, totalPercent, selfPercent}`; percentages for the merged aggregate
  are relative to aggregate self cycles. The top-100 cap applies only to the
  serialized and reported `routines` array: the measurement keeps the full
  parsed routine map in memory for routine-threshold
  lookup/evaluation, so a routine below the top 100 can still trigger a
  regression threshold (with a truncation warning noting that the reported
  array was capped). Symbol/offset attribution is only applied to profile rows
  whose address falls inside the verified workload PRG payload
  (`loadAddress`..`loadAddress+payloadLength-1`), avoiding misleading offsets
  and false labels such as `IO_END` for VICE 3.9's opaque top-level function
  identifiers and out-of-range contexts (`$FCE2`, IRQ/RESET destinations);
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

**CSV and HTML exports**

JSON exports keep the exact existing report schema
(`schemaVersion: 1`, `tool: "performance_regression"`, plus the action result)
and deterministic pretty JSON with trailing newline.

CSV exports are a single table only with no metadata preamble rows: the exact
header `metric,baseline,candidate,delta,percent,threshold,severity,note`
followed by one row per regression entry in the existing deterministic order.
Output is UTF-8 with RFC4180 quoting (fields containing comma, quote or newline
are quoted and embedded quotes doubled), LF line endings and a trailing LF;
embedded CR/CRLF in a field, if any, stays quoted. `severity` maps the entry's
exact `warn` or `fail` field. Numbers are canonical decimal strings without
unnecessary trailing zeroes or float artefacts; unavailable baseline/candidate
values are `unavailable`; null delta/percent are empty fields; an absent or
empty note is an empty field. Workload/build metadata is not present in CSV.
No formula-injection prefixing is added beyond RFC4180 quoting.

HTML exports are self-contained (inline style only, no external assets,
scripts or URLs, strict CSP meta) and include build/baseline/candidate
metadata, workload, thresholds, warnings and an escaped diff table in the same
deterministic regression order using the same canonical values. Every dynamic
string (build fields, model, warnings, metrics, notes, paths) is HTML-escaped.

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
  "serverVersion": "4.0.0"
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
performance_regression { "baseline": "speed", "candidate": "last_build", "exportPath": "reports/speed.csv" }
performance_regression { "action": "save_baseline", "name": "speed", "exportPath": "reports/speed.html", "format": "html" }
performance_regression { "action": "save_baseline", "name": "drive", "scenario": "tests/scenarios/drive.json", "metrics": ["frameBudget", "overruns", "profile"] }
performance_regression { "action": "save_baseline", "name": "replay-speed", "replay": "drive-replay", "metrics": ["profile"] }
performance_regression { "action": "list" }
performance_regression { "action": "delete", "baseline": "speed" }
```

### 9.22 Test reports (`test_report` core and tool contract)

`test_report` collects deterministic test results and evidence into a
self-contained HTML report plus a stable JSON manifest, lists all six report
kinds (`test_report`, `gameplay_test`, `run_frames`, `snapshot_fork`,
`sid_compare`, `sprite_mux_check`) and exports stored bundles. The tool is
registered in 4.0.0 and is never batch-allowlisted. Its static permission is
`read`: artifact-cache report writes are allowed with `read`, `list` is
read-only, and project export (`exportPath` on `finish`/`generate` or the
`export` action) dynamically requires `write` (`--project-write`).

**Request**

`{action:"start"|"finish"|"abort"|"generate"|"list"|"export", name?, title?,
results?, includeImages? (default true), maxArtifactBytes? (default 25 MiB,
0-100 MiB), exportPath?, maxReports? (default 20, 1-200), maxReportAgeDays?
(default 30, 1-3650), kind?, runId?, includeEvidence? (default true),
overwrite? (default false)}`.

- `name?`: optional display name and safe runId slug; `title?`: optional display
  title for new reports (≤200 chars). Both are HTML/JSON escaped, not used raw
  as file names. Legacy `test_report`/`gameplay_test` manifests with titles of
  201-300 chars are still accepted and listed with a `legacy-title-over-200`
  warning; new kinded manifests over 200 chars are malformed.
- `results?`: explicit upstream results accepted only for `generate`
  (≤500 entries). Each entry is schema-limited:
  `{tool (1-120 chars), timestamp? (ISO), build? (build identity or null),
ok (required boolean), summary? (≤2000), warnings? (≤100 entries of ≤1000
chars), evidenceRefs? (≤100 strings of 1-1000 chars), details? (JSON object,
≤64 KiB, nesting depth ≤12)}`. Unknown fields are rejected. Explicit result
  timestamps default to the report `createdAt`; unknown builds are `null`.
- `includeImages?` / `maxArtifactBytes?`: PNG evidence embedding policy;
  `maxArtifactBytes` bounds the total raw bytes of embedded PNGs and is also
  the total export byte cap (default 25 MiB).
- `kind?`: `list`-only filter, either one report kind or an array of 1-6 unique
  report kinds (`test_report`, `gameplay_test`, `run_frames`, `snapshot_fork`,
  `sid_compare`, `sprite_mux_check`). Empty arrays, duplicates, unknown kinds
  and `kind` on other actions are rejected with actionable errors.
- `exportPath?`: project directory to receive the exported files; allowed for
  `finish`/`generate` and required for `export`, gated by `write` with the
  exact message `Test report project export requires the write permission;
start the server with --project-write.` The preflight runs before cache reads
  or writes and before staging. The target must be project-relative and inside
  the project, its parent chain must not contain symlinks, and it must be a
  directory if it already exists. `export` also validates the safe `runId`
  (1-128 characters, letters/digits/dot/underscore/dash), classifies the stored
  bundle before any write, and preflights every planned file; conflicting
  planned files fail with `already exists` unless `overwrite:true`, while
  unrelated existing files are preserved. Malformed, unknown-kind,
  missing-file or mismatched-`runId` bundles are rejected actionably. Export
  files are staged in a temporary directory in the target parent and renamed
  atomically (rollback on failure, no partial target or cache mutation).
- `runId?`, `includeEvidence?`, `overwrite?`: `export`-only fields; other
  actions reject them. `includeEvidence:false` exports only `report.json` and
  `report.html` when present; `overwrite:true` atomically replaces conflicting
  planned files (never deletes unrelated files).
- `maxReports?` / `maxReportAgeDays?`: retention override for pruning on
  `finish`/`generate`.

**List and export shapes**

`list` returns newest-first entries with existing fields preserved plus
`{kind, tool, runId, title, status, ok, createdAt, build, machine,
videoStandard, summary}`. `status` is normalized to the core enum
`completed|failed|timeout|cancelled` with legacy mapping (`passed`→`completed`,
`failed`/`error`→`failed`, `cancelled`/`timeout` preserved; missing legacy
status maps from `ok`). Classification is single-sourced through the shared
report classifier: gameplay scenario/evidence bundles classify without false
malformed warnings, corrupt or unknown manifests produce explicit
path/reason warnings, and a legacy no-kind `test_report`/`gameplay_test`
manifest is accepted by shape. No bundle kind is guessed.

`export` response is exactly `{action:"export", ok:true, runId, kind,
exportPath, files:[{path,bytes,sha256}], omitted:[{path,bytes,reason}],
warnings}`. `files[].path` values are stable sorted paths relative to the
export directory. Per-kind exported sets are:

- `test_report`: `report.json`, `report.html`; with `includeEvidence:true` add
  `assets/**`, referenced evidence under `reports/<runId>/` and referenced
  `frames/`/`diffs/` paths.
- `gameplay_test`: `report.json`, plus `report.html` only when the bundle
  contains it (legacy), plus `includeEvidence` assets/referenced evidence.
- `run_frames` / `snapshot_fork`: `report.json`, `progress.json`,
  `progress.jsonl` (with `includeEvidence:true`); with `includeEvidence:true`
  add `assets/**` and referenced evidence. Progress files participate in the
  deterministic export-cap omission below when the cap is reached.
- `sid_compare` / `sprite_mux_check`: `report.json`; with
  `includeEvidence:true` add `assets/**` and referenced evidence.

Evidence is limited to the allowlist `report.json`, `report.html`,
`progress.json`, `progress.jsonl`, `assets/**`, referenced evidence under
`reports/<runId>/` and referenced `frames/`/`diffs/` paths. Referenced bundle
evidence under `reports/<runId>/` keeps that `reports/<runId>/...` path in the
export directory so byte-for-byte `report.json` references resolve inside the
export; bundle base files (`report.json`, `report.html`, `progress.json`,
`progress.jsonl`) keep their root names and `reports/<runId>/assets/**`
references are served by the explicit `assets/**` mapping without duplicate
core/asset exports. Snapshots, builds, benchmarks, replays and arbitrary
project/source/baseline files are never exported (references under
`snapshots/`, `builds/`, `benchmarks/` and `replays/` are silently outside the
allowlist). Unsafe or non-allowlisted evidence references — dangerous URI
schemes, NUL bytes, traversal, `.git`, absolute paths outside the artifact
root, other outside prefixes and missing files — produce explicit warnings
with the reference/reason; source paths with intermediate symlink components or
non-regular targets are rejected with warnings. When the 25 MiB export cap
(`maxArtifactBytes`) is exceeded with `includeEvidence:true`, optional
evidence (including `progress.json`/`progress.jsonl` for run/fork bundles) is
omitted deterministically oldest first (then largest, then path code-point
order) with `omitted` entries and a warning naming omitted paths/counts;
`report.json`/`report.html` are never truncated, and core files
(`report.json`/`report.html` alone) over the cap fail actionably. The compact
manifest cap is 5 MiB (legacy 2 MiB manifests remain accepted).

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
- `list` reads stored bundles under `reports/` for all six kinds, ignores
  unrelated flat report files, returns newest-first metadata, and degrades
  missing/corrupt/malformed bundles into warnings rather than crashing.

The tool dispatch hook automatically records every completed and failed call
to a result-producing tool while a run is active (no per-call opt-in). Collected
tools are exactly 16: `assert_memory`, `pal_ntsc_test`, `screenshot_sequence`,
`screen_diff`, `gameplay_test`, `frame_budget`, `visual_regression`,
`performance_regression`, `input_replay`, `memory_checksum`, `memory_compare`,
`run_frames`, `snapshot_fork`, `sprite_mux_check`, `sid_compare` and
`batch_execute`. `input_replay` collects only action `verify`;
`visual_regression`/`performance_regression` ignore `list` and `delete`;
`sid_compare` collects only `compare` and `save_baseline`; all other listed
tools collect every completed call. `test_report` itself and setup/control
tools (`screenshot`, `capture_region`, `sid_audio_record`, `artifact`, etc.)
are never recorded. A failed collected tool call is recorded with `ok:false`
and its error as the summary. `batch_execute` child results are flattened one
level only in step order (child attribution uses the child tool name; failed
collected children are recorded); the batch envelope itself is not counted,
nested `gameplay_test`/`batch_execute`/`test_report` steps are not collected
recursively, and non-collected or missing child results add a compact summary
warning rather than a result entry. Collected results are compact (no inline
image data or Buffers; evidence refs only; images stored under `assets/`
within `maxArtifactBytes`). The collector caps a run at 500 results (adding a
run warning when capped).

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
mismatches and carries `verificationMode`, `stateVerified`,
`checkpointsSkipped` and `finalCheckpointChecked`, `memory_checksum`/
`memory_compare` preserve digest/mismatch results,
`run_frames`/`snapshot_fork` preserve frames/checks/trials pointers,
`sid_compare`/`sprite_mux_check` preserve decision/summary pointers, and
`gameplay_test` collects evidence paths/failure). `input_replay` report
classification uses the existing rule (`!ok` -> fail, `ok` with warnings ->
warn, else pass). For result records carrying the new verification fields,
defensive WARN synthesis also adds deduplicated warnings when
`verificationMode === "timeline_only"` (zero-default warning when `!ok` and
`checkpointsChecked === 0`, or explicit timeline-only warning when `ok`),
`checkpointsSkipped > 0` (skipped warning), and `finalCheckpointChecked ===
false` in state mode (missing-final warning with final frame from
`framesRequested`, or `0` if not finite). Historical records missing
`verificationMode` keep their old summary and readability.

New `test_report` manifests use the shared v4 core fields plus the
kind payload (`schemaVersion`, `kind`, `tool`, `runId`, `title`, `createdAt`,
`serverVersion`, `build`, `machine`, `videoStandard`, `status`, `ok`, `summary`,
`warnings`, `results`, `artifacts`). `build` is the primary verified build
identity or `null`; `status` is `completed` and `ok` is true when no result
failed. The manifest is stable two-space JSON with trailing newline:

```json
{
  "schemaVersion": 1,
  "kind": "test_report",
  "tool": "test_report",
  "runId": "<safe flat id>",
  "title": "<escaped title>",
  "createdAt": "2026-06-01T12:00:00.000Z",
  "serverVersion": "4.0.0",
  "build": { "schemaVersion": 1, "buildId": "sha256:…", "prgSha256": "…" },
  "machine": "c64",
  "videoStandard": "PAL",
  "status": "completed",
  "ok": true,
  "summary": { "total": 1, "pass": 1, "fail": 0, "warn": 0 },
  "warnings": [],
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

`summary` counts `pass` (`ok:true`, no warnings), `warn` (`ok:true` with at
least one warning, including evidence omission/degradation warnings) and `fail`
(`ok:false`), with `total`. Result evidence references that are absolute paths
inside the artifact root/project root are normalized to relative POSIX paths
in the manifest. Unsafe URI schemes (`javascript:`, `data:`, `http:`,
`https:`, `file:`, etc.), NUL bytes and references that cannot be
resolved/confined are dropped from `evidenceRefs` with explicit result
warnings. Resolvable references that are missing, symlinks, non-regular files,
corrupt PNGs or oversized evidence remain listed in `evidenceRefs` as
normalized pointers with explicit warnings and are not embedded or copied into
`assets/`. Legacy no-kind v3 manifests are classified as `test_report` with
legacy status mapping.

**HTML safety, images and budget**

The HTML report is self-contained: one inline `<style>` block, no `<script>`
tags, no event handlers, no `<link>`, no external fonts/scripts/images or
network URLs, no `<a href>` links (all paths/references are escaped text), and
a strict CSP meta tag exactly
`default-src 'none'; img-src data:; style-src 'unsafe-inline'`. Every dynamic
value — title, kind/tool/status, runId, tool/machine/standard, timestamps,
build ids/hashes, summaries, warnings, evidence paths, detail keys/values, JSON
snippets, image alt text and captions — is HTML-escaped for text and attribute
contexts; no dynamic value enters CSS. Images are embedded only as validated
PNG `data:image/png;base64,…` URIs when `includeImages` is true and the raw PNG
bytes fit within `maxArtifactBytes`; otherwise the image is omitted from inline
embedding, the result gains a warning naming the path/reason, and the HTML
references the artifact path as escaped text. Images are never truncated and
the HTML is always a complete document. Valid PNG evidence is also copied into
`assets/image-<n>.png` (manifest `artifacts.images` records index, source ref,
asset path, bytes, sha256, dimensions, `embedded`/`omitted` and omission
reason). Missing or corrupt evidence degrades with warnings instead of crashing.
The summary header includes server version, kind/tool/status, primary build
id/hash, machine, video standard, frames/cycles, start/finish timestamps and
PASS/FAIL/WARN/total counts; sections include per-result metadata, warnings,
evidence/image panels and metric/assertion tables. Generic HTML rendering for
the other report kinds adds escaped sections for gameplay scenario/evidence,
run-frames timing/checks, snapshot-fork trials/frames, SID models/comparisons/
violations/totals and sprite-mux measurement/limits/fallback/totals. Missing,
symlink, non-regular, corrupt or oversized evidence remains a normalized pointer
in `evidenceRefs` with explicit warnings and is rendered as text/omission notes
rather than embedded or copied.

**Retention**

On `finish`/`generate`, `reports/` pruning recognizes only complete
`test_report` bundles (`report.json` schemaVersion 1 whose `runId` matches its
directory) and removes those beyond `maxReports` (default 20) or older than
`maxReportAgeDays` (default 30 days), newest first. `gameplay_test`,
`run_frames`, `snapshot_fork`, `sid_compare`, `sprite_mux_check`, their assets
and referenced evidence, unknown directories/files, flat performance reports,
`benchmarks/`, `replays/`, `builds/`, visual baselines and other artifact kinds
are never touched, so pinned baselines/replays/benchmarks always survive. Prune
failures are reported as warnings without discarding the new report.

**Limits and examples**

- Limits: new title ≤200 chars (legacy 201-300 listed with warning); runId safe
  flat 1-80 chars for generated test reports and 1-128 for export lookup;
  explicit results ≤500; name ≤300; summary ≤2000; details ≤64 KiB/depth 12;
  warnings ≤100×1000 chars; evidence refs ≤100×1000 chars; evidence PNG ≤16
  MiB; report JSON compact cap 5 MiB (legacy 2 MiB accepted); `maxArtifactBytes`
  0-100 MiB default 25 MiB (inline image budget and export cap); retention
  count 1-200 and days 1-3650. Report HTML/JSON deterministic given inputs,
  injected timestamps/ids and evidence bytes.
- Errors are one actionable sentence; permission refusals include
  `--project-write`; writes are atomic temp+rename with mode `0600`/`0700`.

```text
test_report { "action": "start", "name": "nightly", "title": "Nightly C64 checks" }
test_report { "action": "finish", "includeImages": true, "maxArtifactBytes": 26214400 }
test_report { "action": "abort" }
test_report { "action": "generate", "title": "Explicit", "results": [{ "tool": "assert_memory", "ok": true, "summary": "passed" }], "exportPath": "reports/latest" }
test_report { "action": "list", "kind": ["test_report", "gameplay_test"] }
test_report { "action": "export", "runId": "orbit-scoop-v4-sample", "exportPath": "reports/exported", "includeEvidence": true, "overwrite": false }
```

---

### 9.23 Gameplay tests (`gameplay_test` core and tool contract)

The `gameplay_test` core module and its exported `gameplayTestTool` factory are
part of 4.0.0 and registered in the tool registry; the tool is never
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
(default "failures"), includeImage?, reportName?, exportPath?, retry?:
{maxAttempts?: integer 1-5 default 3, falseStopRetries?: integer 0-5 default 2},
timeoutMs? (integer 1000-900000 default 300000), vars? (≤64 scalar overrides)}`.

- `retry` applies to every scenario condition wait/assertUntil/until
  iteration; `{maxAttempts:1,falseStopRetries:0}` disables retries. Retry
  counts and warnings surface in the result; stale session generations are
  discarded and retried within the remaining deadline. Scenario steps never
  carry per-condition `retry`.
- `timeoutMs` replaces the fixed 300 s wall budget (default 300000 ms) and adds
  the shared 10 s cleanup grace. Timeout returns a structured partial result
  with `status:"timeout"`, `ok:false`, `partial:true`, failure kind `"timeout"`
  and preserved evidence; cancellation returns `status:"cancelled"`,
  `ok:false`, `partial:true`, failure kind `"cancelled"` after cleanup.
- `vars` overrides declared `schemaVersion:2` scenario variables only; unknown
  names are rejected listing the declared names, and values follow the same
  scalar bounds as declarations.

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
  `press`, keyboard `tap`, `waitUntil`/`assertUntil` waits, `ready` frames,
  `until` body/wait progress and budget measures (alignment is not counted).
  Exceeding it is a fatal failure even when `stopOnFailure:false`. `waitFrames`
  counts 1-3600 per step but is executed in chunks of at most 1000 frames
  (`control.frameAdvance`'s limit) under the same wall deadline, preserving
  exact frame-boundary semantics; if a chunk fails or times out after advancing
  some frames, that partial progress is counted (capped at the requested chunk)
  before reporting the failure, with post-failure timing reads bounded by the
  cleanup grace rather than preempted by the step wall deadline, so continued
  scenarios and `maxFrames` use the actual total. Each backend operation
  carries its own wall-deadline bound, so step execution is not double-raced by
  an outer step timeout. Raster/expression waits count emulated frame-boundary
  crossings from timing/stopwatch progress toward `framesAdvanced` and abort if
  they exceed `maxFrames`. A timed-out raster/expression wait can overshoot the
  requested `timeoutFrames` by roughly 1-2 frames; `framesAdvanced` reports the
  actual crossings and `maxFrames` is enforced against them, so overshoot can
  abort the run rather than bypass the cap.
- **Isolated startup barrier (all isolated v1/v2 scenarios, no opt-out):**
  after the hidden entry stop is consumed through `runToEntry()` (and its
  checkpoint removed), the control epoch/frame/stopwatch are reset and one full
  warmup frame is advanced to initialize RAM/registers before scenario timeline
  zero. This barrier frame is never counted in `framesAdvanced` or `maxFrames`;
  the result reports warning text plus `metadata:{warmupFrames:1,
barrierFrameAdvanced:true}`. The initial reference screenshot, captures and
  v2 `ready` run after the barrier. Primary scenarios keep live timing with no
  implicit warmup; the generation fence, rising-edge default and retry fixes
  apply to both targets.
- `stopOnFailure: true` stops remaining steps after the first failure and marks
  them in `scenario.skipped` (never passed). `false` continues on ordinary step
  and assertion failures and reports every failure in `failure` (first
  lifecycle failure when present, otherwise first failure) and `failures`
  (all). Fatal conditions (compile/validation errors, `maxFrames` exceed, wall
  timeout, cancellation, backend/session failure, cleanup failure, permissions
  preflight, `until` timeout/maxIterations) stop remaining steps even when
  `stopOnFailure` is `false`. Unexecuted or capability-skipped steps are
  explicit skipped entries (with `sourcePointer`/`callPointers` where
  available) and are never counted as passed; `ok` is true only when there are
  no failed or skipped steps and no fatal abort/cleanup failure. Normal results
  report `status:"completed"|"failed"` with `partial:false`; timeout/cancel
  report their lifecycle status with `partial:true`.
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
- `reportName?` is an optional safe flat label (1-48 chars) used as the
  complete flat report `runId` (no random suffix; an existing bundle directory
  is rejected actionably before emulation). Without it the server generates
  `gameplay-<UTC timestamp>-<random>`. The flat bundle under
  `reports/<runId>/` contains `report.json` and referenced evidence under
  `assets/` (never binaries at the bundle root). `report.json` is a Task 11
  `ReportManifestCore` with `schemaVersion:1`, `kind:"gameplay_test"`,
  `tool:"gameplay_test"`, safe `runId`, `title` ≤200 chars, strict ISO UTC
  `createdAt`, build/machine/videoStandard, mapped `status`
  (`completed`+verdict `ok` for normal pass/fail, `failed` runtime error,
  `timeout`, `cancelled`), `summary`, `warnings`, plus `deterministicHash`
  computed by `gameplayReportDeterministicHash` over a stable projection
  excluding `hostDurationMs`, `reportCachePath`, `reportPath`, `exportPath`,
  the hash itself, run ids/timestamps and volatile fields, with evidence
  `path`/`ref` values normalized to `assets/<basename>` so identical runs in
  different temp roots hash identically. Evidence
  assets are stored only when referenced by evidence entries under
  `reports/<runId>/assets/`. Legacy gameplay manifests remain readable by the
  shared classifier.
- `exportPath?` optionally copies the flat JSON report to a confined project
  path; it requires dynamic `write` (`--project-write`), is preflighted before
  any VICE/side effect (existing symlink/non-file/parent escapes refused) and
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
most 1000 steps and strict unknown-field rejection. v1 remains single-condition
(`conditions`, `mode`, `ready`, `vars`, `macros`, `repeat`, `for`, `until` are
rejected) but accepts additive condition `edge:"rising"|"level"` and
`minFrames:0..3600`, additive `memoryHash` conditions/assertions, and request
`retry`. Default condition edges are `rising` for memory/register/memoryHash
boolean predicates and `level` for raster/frame/expression; `compare:"changed"`
is transition-based and rejects explicit `edge`; use `edge:"level"` as the
compatibility escape for level waits. The generation fence, rising-edge default
and isolated startup barrier have no opt-out. v1 `stepsTotal` remains the static
top-level step count. Supported ops:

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
  primitive to delete its temporary checkpoint in `finally`. Injected
  backends without the full wait path use the primitive fallback, which
  enforces `minFrames`, generation fencing and retry accounting (including
  retry counts/warnings when stale retries exhaust). Conditions use the
  existing `wait_for_condition` shapes.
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
- `capture {name, region?, includeImage?}`: stores a PNG under the flat run
  bundle `assets/` (safe flat name 1-80 chars) with optional validated
  320x200 region crop/scale. `includeImage` marks per-capture inline eligibility
  (subject to `includeImages`: only `"all"` inlines successful captures).
  Auto-generated failure evidence names (`failure-step-N.png`) are reserved;
  a colliding capture name is suffixed with its step number instead of
  overwriting failure evidence (and duplicate capture names are made unique).
- `assert {assertion, message?}`: assertions are strict union kinds:
  `memory {address, expected: byte|word|byte[], mask?, compare?:"eq"|"ne"}`
  (reuses the shared assertion parser/`evaluateAssertions`: 0-255 is one byte,
  256-65535 is a little-endian two-byte word at `address`, arrays are up to 4096
  bytes, `address + resolved length - 1 <= $ffff`, and `mask` applies only to a
  single-byte scalar),
  `register {register:"A"|"X"|"Y"|"SP"|"PC"|"FL", compare:"eq"|"ne", value}`,
  `screenText {contains?|regex?}` (at least one; `contains` <=200 chars; `regex`
  <=128 chars and must be ReDoS-safe), `pixel {x:0-319, y:0-199, color:0-15}`
  (C64 palette index compared against the live PNG RGB, matching nearest
  Pepto reference colour to tolerate VICE palette variants), and
  `symbol {symbol, compare:"eq"|"ne", value}` (label resolved from the selected
  verified build), and additive `memoryHash {address, length:1..65536,
algorithm?:"fnv1a32"|"crc32"|"crc16ccitt"|"sha256" (default "fnv1a32"),
expected, compare?:"eq"|"ne" (default "eq"), bank?|io?:true|colorRam?:true}`
  (condition cap 4096, at most one space selector, `address+length-1<=$ffff`,
  normalized digest). A failing memoryHash assertion reports range/length,
  algorithm, expected/actual digest and space; its hash range is included in
  failure memory dumps subject to the existing 16-range/128 KiB caps with a
  warning when omitted, and failure dumps preserve the `bank`/`io`/`colorRam`
  selector through `readMemorySpace` (or `readIoMemory`) rather than reading
  default memory, warning when a selected space is unavailable. Failures report
  step/index/op, expected and actual,
  and use the optional custom `message` verbatim.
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
  the frame epoch and increments the generation fence; alignment before the
  next frame advance is not counted. Restore failures preserve the original
  error and cleanup still runs.
- `measure {kind:"budget"|"profile"|"sid", name, options?}` and `endMeasure
{name}`: paired and non-nested (mismatched, nested or unclosed pairs are
  rejected before execution). `budget` options accept the frame-budget subset
  `{frames?, warmupFrames?, marker?, markerPolicy?, budgetCycles?,
reservedCycles?, boundaryLine?, perFrame?, includeWorstTrace?}` and execute the
  shared `run_frame_budget` primitive on the current session at `measure`
  (marker from options or project `testing.frameBudget.marker`, preflighted
  before execution); its requested frame windows count toward `maxFrames` on
  success, and a failed budget measure counts only the frame-boundary progress
  actually reached (never the full unchunked request). In schemaVersion 2
  budget options use the active/period shapes from §9.15 (`mode`, `subsystems`
  1..16, `budgets` 1..8, `budgetCycles`, `includeVicDmaEstimate`,
  `markerPolicy`, `perFrame`; inline `frames`/`marker` rejected); effective
  project config defaults apply. An active measurement summarizes the frames
  advanced between `measure` and `endMeasure` through the shared active engine
  over scenario backend advancement, attaching the normalized active result
  (`mode:"active"`, frames/warmup/measurement/activeCycles/idleCycles/
  subsystems/budgets/pass/...) to the metric. While an active window is open,
  scenario waits are routed through the active frame-poll advancement path
  instead of arming marker-conflicting checkpoints, so `waitUntil`/
  `assertUntil`/`until` progress is counted and marker events are preserved;
  subsystem marker resolutions record `source:"request"` or
  `"project-config"`, and `includeVicDmaEstimate` attaches the optional
  static-register VIC DMA estimate (`vicDmaEstimate` plus per-frame rows) or an
  explicit `{available:false, reason}` warning when samples are unavailable.
  Because the active window owns its marker/boundary checkpoints, waits inside
  an active measure are limited to host-evaluable memory, register, frame and
  memoryHash conditions; raster/expression waits inside an active window fail
  with a structured validation failure (run them outside the measure).
  `profile {top?}` turns the
  text-monitor profiler on at `measure`, off at `endMeasure` and reports
  parsed self-cycle routines with `method:"vice-profile-flat"`,
  `attribution:"vice-function-context"`, `contextRows`, `warnings`,
  `actualDurationSeconds`/`seconds`, `nominalSeconds` and `frames`; `sid`
  samples `$d400-$d418` registers at measure start and each frame boundary and
  reports `method:"frame-boundary-register-sampling"`,
  `attribution:"sid-register-sampling"`, `actualDurationSeconds`/`seconds`,
  `nominalSeconds` and honest sample aggregates. Unavailable text monitor/SID
  reads are reported as `{available:false, reason}` with a warning, never as
  zeros.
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

**Scenario schema (`schemaVersion: 2`)**

`schemaVersion: 2` is explicit and strictly compiled/validated before any
VICE/session/file/artifact side effect. Top-level additions are `vars` (≤64
identifier keys, finite number/boolean/string≤1024), `macros` (≤64;
`{params?: string[] 1..16 unique, steps: Step[] 1..1000}`, lexical compile-time
expansion with no recursion/cycles and depth≤8), and `ready`. Variable
substitution is single-pass on string values only (never keys); whole-string
`"${name}"` injects the typed scalar, embedded `"${name}"` uses
`String(value)`, `$${` escapes literal `${`, and unknown variables report the
JSON path and declared names. Compiled macro steps count toward the 5000-leaf
compiled plan limit; provenance uses RFC6901 `sourcePointer`
(`/steps/<i>` or `/macros/<name>/steps/<i>`) and `callPointers` up to depth 8.

- `ready {frames? 0..600 default 0, condition? | conditions? 1..8, mode?
"all"|"any" (only with conditions), timeoutFrames? 1..3600 default 120,
minFrames? 0..3600 default 0}` requires at least one of `frames>0`/condition/
  conditions; condition restrictions match `waitUntil` (multi only
  memory/register/memoryHash/frame; single raster/expression alone). It runs
  after backend ready and the isolated barrier, before the initial reference
  screenshot and step 0; `frames` and condition progress count toward
  `framesAdvanced`/`maxFrames`. Failure returns a structured initial failure
  with `stepIndex:0`, `phase:"ready"`, evidence, and no steps executed.
- `repeat {count 1..1000, body 1..500}` and `for {var, from, to, step?
nonzero}` expand at compile time (integer bounds -1000000..1000000, direction
  validated, iterations 1..1000, loop variable shadows outer vars).
- `until {condition? | conditions? 1..8 + mode?, atLeastOnce? default false,
timeoutFrames? 1..3600 default 120, maxIterations? 1..1000 default 100,
minFrames? 0..3600 default 0, body}` runs a runtime loop with host-evaluable
  memory/register/frame/memoryHash conditions only (raster/expression rejected
  with a `waitUntil` suggestion). `atLeastOnce:false` skips the body when the
  condition is already met; `timeoutFrames`/`maxIterations` are fatal
  `untilTimeout`/`untilMaxIterations` failures.
- `waitUntil`/`assertUntil`/`ready`/`until` accept multi-condition sets and
  `edge`/`minFrames` with the shared wait semantics (generation fence,
  retries, freshness gates, including until body generation resets and
  transient read retries); `until` is a runtime loop while `repeat`/`for`/
  `macro` are compile expansions. Runtime executes at most 10000 leaf steps;
  exceeding the limit is a fatal validation failure on the next leaf with
  provenance and explicit skipped remaining entries.
- Expanded joystick/keyboard input plans from the shared F2 validation are
  applied in compiled `expandedIndex` order (frame ascending, joystick before
  keyboard, sequence ordering) with synthetic press releases; runtime never
  expands a second time and consumes skipped keyboard events. Re-executed
  `until` body iterations receive fresh input occurrences so joystick/keyboard
  steps (including synthetic releases) run again on every iteration; nested
  loop contexts restore the outer occurrence. **Ruling:** same-frame expanded
  events separated by an intervening non-input step execute in authored step
  order (not prefetched early across that step), preserving step outcomes and
  timing; contiguous input steps still use global expanded order. Keyboard
  capability remains explicit-gated: unsupported steps are skipped with a
  warning/reason and never counted as passed.
- Result additions for both versions: `status:"completed"|"failed"|"timeout"|
"cancelled"`, `partial:boolean`, `scenario.schemaVersion`,
  `scenario.compiledSteps`, `scenario.stepsTotal` (v2 executed leaf count; v1
  static as before), `scenario.retries`/`retries`, `metadata:
{warmupFrames, barrierFrameAdvanced}`, failure/skipped `sourcePointer` and
  optional `callPointers`, and failure `kind` (including `timeout`,
  `cancelled`, `maxFrames`, `untilTimeout`, `untilMaxIterations`). `profile`
  and `sid` measures carry the method/attribution/actual-duration metadata
  described above; active budget measures attach their normalized active
  result.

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
status, partial,
scenario:{name, schemaVersion, compiledSteps, stepsTotal, stepsPassed,
stepsFailed, stepsSkipped, retries, skipped?},
framesAdvanced, hostDurationMs, retries, metadata:{warmupFrames,
barrierFrameAdvanced},
evidence:{screenshots, diffs, traces, memoryDumps, snapshot?}, metrics?,
failure?, failures?, warnings, reportPath, reportCachePath?, exportPath?,
imagesOmitted}`.

- `scenario.skipped` lists `{step (1-based execution ordinal), stepIndex
(0-based plan index), op, reason, sourcePointer?, callPointers?}`; skipped
  steps are never included in `stepsPassed`. Failures add the same provenance
  fields plus `kind` and optional `phase:"ready"`.
- `metadata` is `{warmupFrames:1, barrierFrameAdvanced:true}` for isolated
  scenarios (the uncounted startup barrier frame) and
  `{warmupFrames:0, barrierFrameAdvanced:false}` for primary.
- On failure the runner automatically captures referenced evidence under
  `reports/<runId>/assets/` (cap 10 failing steps): a failure screenshot
  (`failure-step-N.png`), a diff against the scenario's initial reference frame
  (`failure-step-N-diff.png` with changed pixel metrics), the failing registers
  in `failure.registers`, the last 50 `chis` instructions when the text monitor
  is available (`failure-step-N-trace.json`; unavailable/degraded cases add
  warnings instead of failing), memory dumps of declared memory/memoryHash
  assertion ranges (word assertions dump both bytes) plus the loaded program
  range (`step-N-xxxx-yyyy.bin`, bounded to 128 KiB/16 ranges/64 files), and one
  optional failure snapshot (`failure-step-N.vsf`) written through a unique
  temporary `.vsf` in the artifact root, validated non-empty, chmodded to 0600
  and stored in the flat assets/ bundle. Failure evidence capture uses one
  shared evidence budget across ordinary failures, clamped to the request wall
  deadline and cleanup grace; timeout/cancel evidence shares the
  lifecycle cleanup grace deadline and reserves cleanup time. Remaining
  evidence is skipped with an explicit warning when the budget is exhausted,
  and if the request wall deadline expires during ordinary evidence capture,
  evidence stops with an explicit wall-deadline warning and the result becomes
  a structured `status:"timeout"`/`partial:true` failure kind `"timeout"`.
  Missing or corrupt evidence degrades with warnings; paths are confined,
  written atomically with mode 0600 and never escape the run folder.
  Unreferenced or temporary files are never left in the bundle; no binaries
  are written at the bundle root.
- `metrics` lists completed measure records in order `{name, kind, available,
...kind fields}`. Budget entries carry the frame-budget result fields
  (period) or the normalized active result (`mode:"active"`, `framesRequested/
framesMeasured`, `measurement`, `activeCycles`, `idleCycles`, `subsystems`,
  `budgets`, `pass`, optional `perFrame`); profile entries carry `{method:
"vice-profile-flat", frames, totalCycles, profiledCycles, routineCount,
routines, attribution, contextRows, warnings, actualDurationSeconds, seconds,
nominalSeconds}` (shared range-limited `vice-function-context` attribution,
  also surfaced in top-level warnings); SID entries carry `method:
"frame-boundary-register-sampling"`, `attribution:"sid-register-sampling"`,
  `resolution:"frame-boundary"`, `samples`, `changedSamples`, `maxActiveVoices`,
  `frames`, `actualDurationSeconds`, `seconds` and `nominalSeconds`.
- `failure` is `{step, stepIndex, op, kind?, phase?, sourcePointer?,
callPointers?, message, expected?, actual?, registers?, details?}`; `failures`
  contains all failures when continuing. Timeout/cancel lifecycle failures retain
  their kind and status/partial result rather than throwing away evidence. One
  actionable sentence errors are used for validation/preflight/tool errors;
  scenario step failures return a structured `ok:false` result with evidence and
  report.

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

Scenarios are capped at 1000 authored step nodes/1 MiB and (v2) 5000 compiled
leaf plan steps, 10000 runtime executed leaf steps, nesting depth 8, ≤64
macros/16 params/1000 body steps, ≤8 conditions per set (combined expression
≤255 bytes), ≤64 vars; `maxFrames` is 1-3600 (default 1200); `timeoutMs` is
1000-900000 (default 300000) plus 10 s cleanup grace; inline images at most
4 x 1 MiB; failure evidence at most 10 failed steps (memory dumps at most 64
files). The
runner always releases held joystick ports, keyboard keys, retries/clears
profiler state until `profileOff` succeeds, deletes internal
checkpoints/snapshots (including late-completing saves and `.vsf`/`.json`
suffix variants) and stops temporary VICE children in `finally` on
success, failure, maxFrames/wall abort and foreign-checkpoint stops. Primary
cleanup never stops the live child; it leaves the CPU stopped unless `resume`
completes normally. The tool is registered in 4.0.0 and is never in
`batch_execute`. VIC-20/PET/Plus4 lack VIC-II raster frame stepping and are
refused with an explicit capability error.

### 9.24 Run frames (`run_frames` core and tool contract)

The `run_frames` core module (`src/main/vice/runFrames.ts`) and exported
`runFramesTool` factory implement deterministic frame advancement in the
62-tool registry; the tool is never batch-allowlisted. It has static
`emulator-control` permission and dynamic
`emulator-write` when `snapshot` or `memoryWrites` is supplied and `write` when
`exportPath` is supplied (`overwrite:true` is legal only with `exportPath`).
Every permission, export path, snapshot/build identity, input/replay expansion
and reporting conflict is preflighted before any spawn, checkpoint, report
directory or temp artifact is created.

**Request defaults and limits**

- `target` defaults to `isolated`; isolated `source` defaults to `last_build`
  (`running` requires a live primary verified running build, `build_id`
  requires `buildId` and rejects `buildId` with any other source). `snapshot`
  is isolated-only and exclusive with explicit `source`/`buildId`; its manifest
  must carry a verified build identity, and `allowViceVersionMismatch` is valid
  only with `snapshot`. Primary requires a live verified running build, accepts
  only omitted/`running` source, rejects snapshot/buildId and supports
  `resume:true` (isolated rejects `resume:true`). `warp` defaults to `true` on
  isolated and `false` on primary; explicit primary `warp:true` requires a live
  text monitor with warp query support and restores the prior warp state in
  `finally`.
- `frames` is required, integer `1..1,000,000`; `boundaryLine` defaults to
  `250` and must be `1..linesPerFrame-1` for the resolved machine/video
  standard; `align` defaults `true`; `timeoutMs` is `1000..3600000` and defaults
  to `min(3600000, max(60000, ceil(frames * 8) + 30000))`.
- `input` accepts exactly one of `events` or `replayId`. Events are expanded
  with the shared replay rules (expanded cap 1,000,000, input JSON cap 16 MiB,
  joystick-only; keyboard events are a capability error because VICE 3.9
  `KEYBOARD_FEED` only fills the KERNAL buffer), event frames must be
  `0..frames-1`, press release end must be `<= frames`, and duplicate/overlapping
  or unsorted events reject pre-spawn. Stored replays expand with the same
  bounds against the requested `frames`.
- `memoryWrites` is `1..16` objects `{address, bytes}` where `bytes` is an array
  of `0..255` bytes or an even-length hexadecimal string, each write `1..4096`
  bytes, total `<= 65536` bytes, and each range fits `$ffff`. Writes apply
  sequentially after snapshot restore/entry (or primary pause) and before frame
  0/alignment, so later writes overwrite earlier bytes and snapshot files are
  never modified.
- `checks` uses the Task 21 memory/register shape: `everyFrames` is
  `1..1,000,000` (omitted evaluates only the final frame; zero rejected),
  memory hash items and default-space memory/register assertions total at most
  64, memory hash lengths sum `<= 65536`, names are unique, selectors follow the
  shared checksum rules, and failures record `{frame, kind:"check", message}` in
  `checksSummary.failures` and top-level `failures`. Digests are recorded for
  every memory item in request order, including expected-absent items and null
  names. Register `FL` comparisons mask only VICE's snapshot-injected bit 5
  (`FL & ~0x20`).
- `invariants` adds tick counter wrap-aware missed-tick/VBlank/delta accounting
  (`address` XOR `symbol`, width `1|2`, `ticksPerFrame` `1..100`, `maxMissed`
  `0..1,000,000`, modulo `2..65536`), memory hash invariants with per-sample
  counts, `maxCycleDrift` `0..1,000,000,000` (default `0`),
  `checkEveryFrames`/`progressEveryFrames` `1..1,000,000` (default `1000`).
  Top-level `progressEveryFrames` defaults to `1000` and must equal
  `invariants.progressEveryFrames` when both are supplied.
- Reporting: `includeReport` defaults `false`; `exportPath` is a
  project-relative `.json` path; `reportName` matches
  `^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$` and requires reporting; reporting is
  enabled iff `includeReport` or `exportPath` is supplied. Disabled reporting
  returns `reportPath`/`progressPath` `null` and creates no `reports/`
  directory. Enabled reporting writes the flat `reports/<runId>/` bundle
  (`report.json`, `progress.json`, `progress.jsonl`, `assets/`), with `runId`
  equal to `reportName` or generated `run_frames-<UTC timestamp>-<random>`;
  `exportPath` copies the compact report atomically via the project exporter,
  refusing existing targets unless `overwrite:true`.

**Behavior, results and cleanup**

Isolated runs spawn headless temporary VICE with a verified immutable build or
snapshot copy, text monitor, and `-warp` when requested; the hidden entry
checkpoint is consumed via `runToEntry()` before resetting epoch/frame to 0,
applying memory writes and aligning to the boundary line. Snapshot starts
restore initialized state with no entry wait. Primary runs pause/hold the live
session at entry, reset epoch/frame, apply writes, and resume only after a clean
successful run when `resume:true` and the session was running at entry; failures,
timeouts, cancellations and foreign stops leave the CPU stopped and never resume
past a foreign stop. Chunks are at most 1000 frames and never cross the next
input event, check/invariant cadence, progress cadence or wall deadline; abort is
checked at each chunk boundary and inside frame waits. Held inputs are released,
temporary checkpoints/snapshot copies/workspaces are removed, and primary warp
state is restored in `finally` on every path.

Foreign stops (user breakpoints/watchpoints or unexpected isolated stops) return
`ok:false, status:"failed"` with partial `framesAdvanced` and a top-level
`{kind:"foreign-stop", checkpoint:number|null, pc, frame, message}` naming the
checkpoint when present and the PC. Wall timeout returns `status:"timeout"`,
`ok:false`, failure kind `"timeout"`; direct cancellation returns
`status:"cancelled"` with failure kind `"cancelled"`; the server maps aborted
stdio calls to `Run cancelled.` after cleanup. Partial report/progress files are
written when reporting is enabled, and `exportPath` copies the partial compact
report too. `progress.json` is the atomic latest
`{schemaVersion:1, runId, tool:"run_frames", status, framesRequested,
framesAdvanced, percent, checksPassed, updatedAt}`, and `progress.jsonl` appends
one `{framesAdvanced, status, updatedAt}` line per progress cadence and for the
final update. Reports use the shared core manifest (`kind:"run_frames"`) with
the compact result as `payload`, `evidence` references and the 5 MiB compact
cap with truncation flags/warnings. Success `ok:true` requires
`status:"completed"`, `framesAdvanced===framesRequested`,
`checksSummary.passed`, no invariant failures and no failures/foreign stops;
check failures still produce `status:"completed"` with `ok:false`. The result
contains `schemaVersion:1`, `tool:"run_frames"`, `ok`, `status`, `target`,
`build`, `snapshot`, `machine`, `videoStandard`, optional `model`, `warpUsed`,
`framesRequested`, `framesAdvanced`, `aligned`, `timing` (`from`, `to`,
`cyclesDelta`, `cyclesPerFrame`, `expectedCycles`, `cycleDrift`), `wallMs`,
`emulatedSeconds`, `speedFactor`, `inputEventsApplied`, `checksSummary`,
optional `invariantsSummary`, `failures`, `warnings`, `reportPath`,
`progressPath` and `exportPath` iff supplied. C64/C128 VIC-II raster geometry is
required; other machines return an actionable capability error.

**Examples**

```text
run_frames { "frames": 300, "warp": true, "checks": { "everyFrames": 100, "memory": [ { "name": "screen", "address": 1024, "length": 1000 } ] }, "includeReport": true }
run_frames { "target": "primary", "frames": 60, "resume": true, "invariants": { "tickCounter": { "symbol": "tick", "width": 2, "ticksPerFrame": 1, "maxMissed": 0 } } }
```

### 9.25 Snapshot fork (`snapshot_fork` core and tool contract)

The `snapshot_fork` core module (`src/main/vice/snapshotFork.ts`) and exported
`snapshotForkTool` factory run the same restored snapshot as up to 1000
independent trials across a bounded pool of headless temporary VICE workers;
the tool is registered in the 62-tool registry and is never batch-allowlisted.
It has static `emulator-control` permission and **always** requires
dynamic `emulator-write` (restoring/capturing the snapshot), plus dynamic `write`
when `exportPath` is supplied; missing permissions report the canonical flags
`--emulator-control` or `--agent`, `--full` or `--agent`, and `--project-write`. Permissions, export confinement/overwrite,
reportName conflicts, snapshot/build/version verification and all trial caps are
preflighted before any worker spawn, temp directory, report directory or file
is created.

**Request defaults and limits**

- Source is exactly one of `snapshot` (cache name or permitted `.vsf` path) XOR
  `from:"primary"`. Snapshot sources resolve like `run_frames`: `.json`
  manifests are rejected, cache names resolve under the artifact store's
  `snapshots/` directory, and the manifest must carry a build identity that is
  verified and matches the snapshot machine. `allowViceVersionMismatch`
  defaults `false` and is valid only with `snapshot`; a manifest VICE version
  mismatch rejects before spawn unless allowed (then warns), and a missing
  manifest version warns and continues. `from:"primary"` requires a live primary
  session with a verified running build identity; it pauses the primary if
  needed, dumps a temporary snapshot preserving the prior running or paused
  state, restores that state immediately after capture, and deletes the
  temporary snapshot and directory in cleanup without creating persistent
  artifact or report side effects for the capture.
- Trials selection is exactly one of `branches` (`1..1000`, generates
  `branch-0001`..`branch-NNNN` in index order and requires `run.frames`) XOR
  `trials` (`1..1000` objects with unique ids matching
  `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$` and optional `label` of 1..80 characters).
  Every trial must resolve a `frames` value from the trial or `run`.
- `run` holds shared defaults (no `id`/`label`): `frames` integer
  `1..1,000,000`, `boundaryLine` `1..linesPerFrame-1`, `warp` boolean,
  `input`, `memoryWrites`, `checks` and `invariants` using the exact
  `run_frames` shapes and limits. A trial field overrides the matching field in
  `run` by **shallow replacement** (arrays and objects replace the whole value;
  there is no deep merge). Resolved defaults are `boundaryLine` trial then run
  then `250`, `warp` trial then run then `true`, and `input`/`memoryWrites`/
  `checks`/`invariants` from the trial when present else `run`.
- Caps are validated before spawn: at most 1000 trials; request JSON at most
  16 MiB; expanded input events across all resolved trials at most 1,000,000;
  per-trial `memoryWrites` 1..16 writes, each 1..4096 bytes, total at most 65536
  bytes, each range fitting `$ffff`; per-trial `checks`/`invariants` share the
  Task 21 limits (64 items, 65536 hash bytes, selector/overflow/digest rules,
  tick counter, cycle drift and cadence rules). `input` accepts exactly one of
  `events` or `replayId`; keyboard events are a capability error because VICE
  `KEYBOARD_FEED` only fills the KERNAL buffer. Stored replays expand with the
  same bounds against each trial's resolved `frames`.
- `concurrency` is an integer `1..32`; requested defaults to
  `min(8, max(1, availableParallelism() - 1))`. Effective concurrency is
  `min(requested, min(totalTrials, max(1, floor(freeMemBytes * 0.5 /
(128 * 1024 * 1024)))))` with minimum 1. Both values are reported.
- `workerMode` is `'reuse'` (default) or `'fresh'`; `failFast` defaults `false`;
  `progressEveryTrials` is `1..1000` and defaults `1`. `timeoutMs` is per trial,
  integer `1000..3600000`, default
  `min(3600000, max(60000, ceil(maxResolvedTrialFrames * 8) + 30000))`.
  `overallTimeoutMs` is integer `1000..3600000`, default
  `min(3600000, max(120000, ceil(totalTrials / effectiveConcurrency) *
(timeoutMs + 5000)))`.
- Reporting: `includeReport` defaults `false`; `reportName` matches
  `^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$` and requires reporting;
  `exportPath` is a project-relative `.json` path; `overwrite` defaults `false`
  and is legal only with `exportPath`. Reporting is enabled iff
  `includeReport` or `exportPath` is supplied; disabled reporting returns
  `reportPath:null` and `progressPath:null` and creates no `reports/`
  directory. Enabled runs write the flat `reports/<runId>/` bundle
  (`report.json`, `progress.json`, `progress.jsonl`, `assets/`) with `runId`
  equal to `reportName` or generated
  `snapshot_fork-<UTC timestamp>-<random>`; `exportPath` copies the compact
  report atomically after report generation, refusing existing targets unless
  `overwrite:true`.

**Workers, policy, progress and cleanup**

The verified snapshot is copied once to a single temp `0600` file for all
workers. A worker pool of at most the effective concurrency starts headless
VICE text-monitor instances with the resolved machine, video standard, model
and build identity, passing `-warp` when the trial resolves `warp:true` (warp
`false` runs real-time). Each trial restores the snapshot (clearing and
re-arming hooks), resets epoch/frame/stopwatch to 0, applies `memoryWrites`
after restore and before frame 0/alignment, then runs the same
input/checks/invariants frame loop as `run_frames` in chunks of at most 1000
frames with abort/deadline checks. Held inputs are released after each trial
and before every restore. `workerMode:'reuse'` restores the same worker for the
next trial (UNDUMP resets RAM/register state so memory writes never leak);
`workerMode:'fresh'` spawns and stops a worker per trial. Port-collision start
retries are bounded to 3 attempts per worker.

SID/audio hidden-state reuse determinism is consumed from the Task 3 snapshot
probe verdict (`hiddenStateReuseDeterministic:true`). When an injected policy
sets that verdict false while `workerMode:'reuse'` is requested, trials using
hidden SID/audio snapshot state are routed to fresh workers and a warning
includes `uses fresh workers for gone/hidden cases` (the fixed fallback label);
`workerMode:'fresh'` is always available.

If a worker restore/start/communication fails, the current trial is
`ok:false, status:"failed"` with `error:{kind:"worker-error",message}` and the
worker is recycled (stop plus fresh spawn) before the next trial; failed trials
are never retried. If a recycled or fresh worker fails preflight/start for a
subsequent trial, that trial fails with `worker-error` and all remaining
unscheduled trials are `status:"skipped"` with `error:{kind:
"worker-preflight-error",message}`, while already running workers finish unless
`failFast`; initial pool start failure follows the global preflight rule and
skips all trials. With `failFast:true`, the first trial finishing `ok:false`
stops scheduling: running workers abort at the next chunk boundary as
`status:"cancelled"` with error kind `cancelled`, unscheduled trials become
`skipped` with error kind `skipped`, and the top status is `failed`. Trial
results are always returned in input/generated index order independent of
completion order.

A per-trial timeout yields `status:"timeout"`, `ok:false`, error kind `timeout`
and continues other trials unless an overall timeout/cancellation or failFast
applies. Overall timeout/cancel aborts running trials to `cancelled` (error
kind `cancelled`), marks unscheduled trials `skipped` (error kind `skipped`),
writes partial report/progress when reporting is enabled, and returns top
status `timeout` or `cancelled` with `ok:false`; the server still replies
`Run cancelled.` after cleanup for direct cancellation. Cleanup runs in
`finally` on every path and stops all workers, releases held inputs, removes
checkpoints/watchpoints, the shared snapshot copy, temp HOME/workspace/primary
capture temp files and ports; cleanup failures are surfaced as warnings without
masking the original failure.

Progress files use the exact same object shape in `progress.json` and each
`progress.jsonl` line (one line per `progressEveryTrials` cadence and always a
final update, with no per-trial detail):
`{schemaVersion:1,runId,tool:"snapshot_fork",status:"running"|"completed"|
"failed"|"timeout"|"cancelled",totalTrials,completedTrials,passedTrials,
failedTrials,skippedTrials,timeoutTrials,cancelledTrials,updatedAt}`.
Counters use the exact summary predicates (`completedTrials` counts
`status:"completed"` regardless of `ok`; `passedTrials` requires completed and
`ok:true`; `failedTrials` counts `status:"failed"` or completed with `ok:false`;
`timeoutTrials`/`cancelledTrials` count those statuses). Reports use the shared
core manifest (`kind:"snapshot_fork"`, `ReportManifestCore`) with compact trial
rows as `payload`, `evidence` references, the 5 MiB compact cap with truncation
flags/warnings, and the deterministic report hash excluding volatile fields
(`runId`, `createdAt`, `reportPath`, `progressPath`, `exportPath`, `wallMs`,
`elapsedMs`, `speedFactor`, `timeoutMs`, `timestamp`, including nested).

**Result and status derivation**

The result contains `schemaVersion:1`, `tool:"snapshot_fork"`, `ok`, `status`,
`source`, `snapshot:{name?,path,sha256,bytes,base?}` (`base` present when the
manifest records a base name), `build`, `machine`, `videoStandard`, optional
`model`, `warpUsed` (true iff at least one resolved trial uses warp true; each
trial reports its own resolved `warpUsed`), `concurrencyRequested`,
`effectiveConcurrency`, `workerMode`, `framesSummary:{min,max,total,requested}`
(`requested` is `run.frames` when supplied else `null`), `wallMs`, `summary:
{total,completed,passed,failed,skipped,timeout,cancelled}` with the exact
predicates above, `trials`, `warnings`, `reportPath`, `progressPath`, and
`exportPath` present iff supplied. Each trial row contains
`{index,id,label?,warpUsed,ok,status,framesRequested,framesAdvanced,
cyclesDelta,cyclesPerFrame,cycleDrift,wallMs,checksSummary?,invariantsSummary?,
inputEventsApplied,error?}`; `checksSummary`/`invariantsSummary` are exactly
the `run_frames` shapes and are present iff the resolved trial supplied
`checks`/`invariants`. Foreign stops report `status:"failed"`, `ok:false` and
`error:{kind:"foreign-stop",message}` naming checkpoint when present, PC and
frame; checks/invariant failures keep `status:"completed"` with `ok:false` and
their summary failures. Top-level status precedence is `cancelled` > `timeout` >
`failed` (failFast stopped scheduling, any failed/skipped trial, or
worker/global preflight failure) > `completed` (including completed `ok:false`
check/invariant failures or per-trial timeouts with `failFast:false`).
Top-level `ok` is true iff top status is `completed` and every trial is
`status:"completed"` with `ok:true`.

**Examples**

```text
snapshot_fork { "snapshot": "boss-before-fight", "branches": 8, "run": { "frames": 500, "warp": true }, "concurrency": 8, "includeReport": true }
snapshot_fork { "snapshot": "base", "trials": [ { "id": "warp-on", "frames": 120, "checks": { "memory": [ { "name": "score", "address": 1024, "length": 2 } ] } }, { "id": "warp-off", "frames": 120, "warp": false } ], "workerMode": "fresh", "progressEveryTrials": 1, "exportPath": "reports/fork.json" }
snapshot_fork { "from": "primary", "trials": [ { "id": "frame-tick", "frames": 60 } ], "workerMode": "reuse" }
```

### 9.26 Memory checksum and compare (`memory_checksum`, `memory_compare` core and tool contract)

The memory tool core module (`src/main/vice/memoryTools.ts`) and exported
`memoryChecksumTool`/`memoryCompareTool` factories implement the memory
helpers over the shared checksum and memory-space readers. Both tools are
registered in the 62-tool registry, have static `read` permission, strict JSON
object schemas (unknown fields rejected), and are
allowed in read-only `batch_execute` (the allowlist is now 28 tools), create no
artifacts or inline images, and are wrapped by the MCP caller in one
`ctx.session.withResume` around the whole operation; the core helpers never
resume or write memory. They read RAM, I/O, color RAM and named VICE banks with
chunks of at most 4096 bytes. Color RAM (`colorRam:true`) is available only on
C64/C128 for `$d800-$dbff` and returns low nibbles (`normalized:"low-nibble"`);
`io:true` reads live registers through VICE's latch/I/O read path, where reads
can have hardware side effects on some builds (use the RAM bank when you need
underlying memory without side effects).

**`memory_checksum` request and result**

Request fields (strict):

- `address` integer `0..65535`; `length` integer `1..65536` with
  `address + length - 1 <= $ffff` (`$ffff` length 1 is valid, length 2 is
  rejected);
- `algorithm` one of `fnv1a32` (default), `crc32`, `crc16ccitt`
  (CCITT-FALSE), `sha256`;
- at most one selector: `bank` (non-empty VICE bank name, default `"default"`),
  `io: true` or `colorRam: true`;
- `includeHex` boolean default `false`, allowed only when `length <= 4096`
  (4096 accepted, 4097 rejected); when true the result includes lowercase `hex`;
- optional `expected` string at the exact digest width for the algorithm
  (FNV-1a32/CRC32 8 hex chars, CRC16 4, SHA-256 64), with optional `0x` prefix
  and any case normalized to lowercase. Miscompare is a normal result, not an
  error;
- `compare` `"eq"` (default) or `"ne"`, valid only with `expected`; providing
  `compare` without `expected` is rejected.

The result always has `{address, end, length, algorithm, digest, bytesRead,
space, bank, io, colorRam, normalized}` where `end = address + length - 1`
inclusive and `space/bank` echo `"default"`, `"ram"`, `"io"`, `"color"` or the
named VICE bank. `hex` is present only when `includeHex:true`. The keys
`expected` (normalized lowercase), `compare` and `matches:boolean` are present
together if and only if `expected` was supplied; when absent all three keys are
omitted. Validation and read failures throw one actionable sentence.

**`memory_compare` request and result**

Request fields (strict):

- `a` and `b`, each an object containing only `address` (`0..65535`), `length`
  (`1..65536`) and at most one of `bank`, `io:true`, `colorRam:true`, with the
  same overflow and space rules as `memory_checksum`. The flat
  `addressA`/`addressB` form is not accepted; map old examples into `a` and `b`;
- `maxMismatches` integer `1..256` default `64`;
- `includeValues` boolean default `true`.

Both sides, spaces and overflow are validated before any memory read. The
comparison reads in chunks of at most 4096 bytes, compares
`comparedBytes = min(lengthA, lengthB)` byte positions, and counts every
mismatch even after the listed mismatch list is full. The result always has
all keys and **no `matches` key**: `{identical, lengthA, lengthB, comparedBytes,
lengthEqual, lengthMismatch, mismatchCount, firstMismatch, mismatches,
mismatchesTruncated, maxMismatches, includeValues, a, b}`. Here
`lengthMismatch = lengthA !== lengthB`, `lengthEqual = !lengthMismatch`,
`identical = !lengthMismatch && mismatchCount === 0`; `firstMismatch` is `null`
when identical or no compared byte differs (including a length mismatch with a
matching prefix), otherwise the first mismatch; `mismatches` lists the first
`maxMismatches` entries ascending by offset as
`{offset, addressA, addressB, a?, b?}`; `mismatchesTruncated = mismatchCount >
mismatches.length`. With `includeValues:false`, both `a` and `b` values are
omitted from `firstMismatch` and every `mismatches` entry. Side metadata `a`/`b`
is `{address, endAddressInclusive, length, space, bank, io, colorRam}`.

```text
memory_checksum { "address": 4096, "length": 9, "algorithm": "crc32", "expected": "0xCBF43926" }
memory_checksum { "address": 55296, "length": 3, "colorRam": true, "includeHex": true }
memory_compare { "a": { "address": 4096, "length": 9 }, "b": { "address": 8192, "length": 9 }, "maxMismatches": 8 }
```

### 9.27 Artifact tool (`artifact` core and tool contract)

The artifact core module (`src/main/vice/artifactTool.ts`) and exported
`artifactTool` MCP factory expose a strict `read`-permission tool over the
server-managed artifact root (`snapshots/`, `audio/`, `frames/`, `diffs/`,
`builds/`, `replays/`, `reports/`, `benchmarks/`). The tool is registered in
the 62-tool registry and is never batch-allowlisted. `list` and `inspect` are
read-only. `prune` is a
dry-run by default; `prune` with `apply:true` checks the dynamic `write`
permission before listing or deleting anything and fails with
`Artifact prune requires the write permission; start the server with
--project-write.` when denied (no side effects). Unknown fields, wrong types,
out-of-range values, duplicate kinds, fields belonging to another action and
other invalid requests are rejected with actionable errors before side effects.
The artifact core has no desktop UI or Vite imports.

**Request**

`{action?:"list"|"inspect"|"prune" (default "list"), kind?: ArtifactKind |
ArtifactKind[], prefix?, extension?, sort? (default "newest"), limit?
(default 100), offset? (default 0), cursor?, ref?, hash? (default false),
maxAgeDays?, maxFiles?, maxBytes?, apply? (default false)}`.

- `kind`: list accepts one artifact kind or an array of 1-8 unique kinds;
  prune accepts only `frames`, `diffs`, `audio` and `reports` (default
  `["frames","diffs"]` when omitted). Any explicit prune kind containing
  `snapshots`, `builds`, `replays` or `benchmarks` (alone or mixed) is rejected
  with the exact message `protected kind cannot be pruned` before side effects.
- `prefix`: list-only normalized artifact-root-relative POSIX path prefix
  (absolute paths, backslashes, NUL, traversal, `.git` segments and empty
  segments are rejected; trailing slash is normalized away). `extension`:
  list-only lowercase dot-prefixed extension matching `^\.[a-z0-9]{1,15}$`.
  `sort`: `newest` (createdAt desc, tie ref asc), `oldest` (createdAt asc, tie
  ref asc), `largest` (bytes desc, tie ref asc) or `ref` (lexicographic asc).
  `limit` integer 1-500 (default 100); `offset` integer >=0 (default 0) and
  mutually exclusive with `cursor`.
- `cursor`: opaque unpadded base64url JSON `{v:1,afterRef,sort,filtersHash}`.
  `afterRef` is exclusive; `sort` must match the request; `filtersHash` is
  lowercase SHA-256 hex of canonical JSON of the effective filters
  `{kind: sorted normalized kinds (all eight when omitted), prefix, extension}`
  with absent filter values as `null`. Invalid base64url/JSON, unknown fields,
  wrong version, sort mismatch, filter mismatch, an absent `afterRef` or
  tampered values reject with actionable errors.
- `ref`/`hash`: inspect-only. `ref` must be a normalized artifact-root-relative
  POSIX path `<kind>/<subpath>` (relative to the artifact root, never a project
  or absolute path, NUL, backslash, `.git`, `.`/`..` or empty segments).
  `hash` defaults false.
- `maxAgeDays` integer 1-3650, `maxFiles` integer 1-1000000 and `maxBytes`
  integer 1-10000000000000 are prune-only and at most one may be supplied
  (multiple are rejected). `audio` requires at least one explicit limit (the
  error names `audio`); when `audio` is combined with other kinds the explicit
  limit applies to every selected kind. `apply` boolean defaults false.
- Action-specific validation rejects fields from other actions (for example
  `ref` on list, `kind` on inspect, `prefix`/`sort`/`limit` on prune).

**`list`**

`list` walks the eight kind directories recursively, including nested
`builds/<buildId>/*`, `reports/<runId>/*` and `assets/**`. Temporary names
(`.tmp-`, `.del-`, `.bak-`, shared `commodore-snapshot-` entries) and symlinks
are skipped with warnings, symlinks are never followed, and every directory and
file is confined with `realpath` inside the artifact root. Entries are exact
`{ref,path,kind,bytes,createdAt,modifiedAt,extension}` where `ref` and `path`
are the same canonical artifact-root-relative POSIX `<kind>/<subpath>`,
timestamps are ISO-8601 strings and `extension` is normalized lowercase with a
leading dot (empty when there is no extension). `totalEntries`, `totalBytes`
and `byKind` (always all eight kind keys with `{entries,bytes}`) are computed
after filters. The exact response is `{action:"list",ok:true,root,entries,
totalEntries,totalBytes,byKind,limit,offset,returned,hasMore,truncated,
nextOffset,nextCursor,warnings}`: `offset` is the effective start index,
`hasMore = offset + returned < totalEntries`, `truncated = hasMore`,
`nextOffset` is `offset + returned` or `null`, and `nextCursor` encodes the
last returned `ref` with the active sort and `filtersHash` only when more
entries remain. An offset beyond the total returns an empty page with totals
preserved and null next fields.

**`inspect`**

`inspect` resolves a single `ref` through read confinement and no-follow lstat:
project/absolute/outside/NUL/traversal references, symlinks (including ancestor
symlinks), non-regular files and missing files are rejected actionably without
reading outside the artifact root. `hash:true` computes SHA-256 only for
regular files of at most 100,000,000 bytes (inclusive); larger files return
`sha256:null`, `hashSkipped:true` and a warning without reading the file body.
`hash:false` returns `sha256:null`, `hashSkipped:false`. For `.json` files at
most 256 KiB is read to classify `manifestSummary`: `{kind:"build"|"snapshot"|
"replay"|"report"|"unknown", schemaVersion:number|null, validated:boolean,
buildId:string|null, prgSha256:string|null, status:string|null, tool:string|
null, runId:string|null, errors:string[]}` with bounded error strings. Valid
build, snapshot, replay and current/legacy report manifests validate through
the shared readers and set `validated:true` with populated core fields;
invalid JSON, oversized JSON and unrecognized JSON return `kind:"unknown"` and
`validated:false` with errors naming the cause (malformed detected manifests
keep their detected kind with validation errors), and arbitrary JSON never
throws. `mime` maps `.png` to `image/png`, `.json` to `application/json`,
common text extensions to `text/plain` and everything else to
`application/octet-stream`. The exact response is `{action:"inspect",ok:true,
ref,path,kind,bytes,createdAt,modifiedAt,extension,mime,sha256,
hashSkipped,manifestSummary?,warnings}`, where `path` equals the canonical
ref, `kind` is the top-level artifact kind, and `manifestSummary` is present
only for `.json` candidates.

**`prune`**

`prune` is dry-run unless `apply:true`; dry-run performs no writes, returns
`applied:false`, `dryRun:true`, empty `removed`/`errors` and zero bytes/freed
counts. With `apply:true` the dynamic `write` preflight runs before any listing
or deletion. The exact response is `{action:"prune",ok:true,applied,dryRun,
candidates:Array<{ref,path,kind,bytes,createdAt,modifiedAt}>,candidateCount,
candidateBytes,candidatesTruncated,removed:Array<{ref,path,bytes}>,
removedCount,removedTruncated,removedBytes,freedBytes,keptCount,
errors:Array<{path,message}>,warnings}`. `applied` is `apply`, `dryRun =
!apply`; `candidates` and `removed` list at most 1000 entries in deterministic
oldest-first order (`modifiedAt` asc, then `ref` asc) with truncation flags
while counts/bytes cover all candidates or removals. `removedBytes` and
`freedBytes` sum successfully removed bytes when applied (zero on dry-run).
`keptCount` is the selected-scope unit count remaining after planned candidates
(dry-run) or successful removals (apply), including protected units and failed
removals; protected units are never candidates. No deletion happens in the
background.

Prune file kinds (`frames`, `diffs`, `audio`) select regular non-temp files
oldest-first; protected files are excluded from candidate selection.
`maxAgeDays` selects files whose mtime is older than `now - days`.
`maxFiles` keeps the newest N files across the selected file kinds (ties by ref
ascending as oldest) and selects the oldest excess. `maxBytes` removes oldest
files until the remaining total is at most the cap (a single file larger than
the cap is selected too). With no explicit limit the default `frames`/`diffs`
policy keeps the newest 500 files and at most 200 MB total (the union of both
excess sets); `audio` is never allowed without an explicit limit.
`reports` pruning operates only on recognized `test_report` bundles
(legacy/current) and never touches `gameplay_test`, `run_frames`,
`snapshot_fork`, `sid_compare`, `sprite_mux_check` or unknown bundles/assets.
A report candidate is the whole `reports/<runId>` bundle directory:
`ref`/`path` equal `reports/<runId>`, `bytes` sums all regular files in the
bundle, `createdAt` is the manifest `createdAt`, `modifiedAt` is the latest
mtime in the bundle, and removed entries reuse `{ref,path,bytes}`. Without an
explicit limit reports use the existing retention defaults (latest 20 and 30
days); with an explicit limit `maxAgeDays` compares manifest `createdAt`,
`maxFiles` keeps the newest bundles and `maxBytes` keeps newest bundles until
the summed bundle bytes fit the cap.

Before selection a bounded reference-protection scan parses JSON under
`reports/` and `benchmarks/` (at most 4096 files, 8 MiB each, depth 16 and
20,000 references) and collects artifact-root-relative paths from retained
report manifests/evidence/asset lists, performance baseline pins and SID
baseline manifests/pins (including `pinnedPrg` files and referenced audio);
the current running/last build identity from the tool session is protected too.
Self-references inside the same report bundle are ignored so the bundle itself
is not protected by its own manifest. If the scan fails or exceeds a bound, all
candidates are skipped with a warning and no files are removed. Pinned or
referenced paths are never candidates; baseline-pinned audio under `audio/` is
never selected. Apply performs best-effort atomic per-file `unlink` oldest
first with no cross-file rollback; failures are recorded in `errors` and later
candidates continue. Report bundles are removed through the existing test
report bundle remover after confirming the bundle directory is a real
non-symlink directory inside `reports/`. Only empty owned directories under the
artifact root are cleaned up after file removals; symlinks and temp entries are
skipped and never followed.

### 9.28 Sprite multiplexer check (`sprite_mux_check` core and tool contract)

The `sprite_mux_check` core module (`src/main/vice/spriteMux.ts`) and exported
`spriteMuxTool` factory trace VIC-II sprite line state and sprite register
writes over a requested frame span, evaluate the Task 32 mux policy model, and
emit optional deterministic reports, PNGs and inline images. The tool is
registered in the 62-tool registry and is never batch-allowlisted. The module
has no desktop UI
imports. Only C64 and C128 (shared VIC-II) are supported; other machines
return `{supported:false,machine,reason}` before store access, artifact
creation or VICE spawn after schema validation.

**Permissions and preflight**

Static permission is `emulator-control`; dynamic `emulator-write` is required
when `snapshot` is supplied and dynamic `write` is required when `exportPath`
is supplied. Canonical errors end with
` requires the emulator-control permission; start the server with --emulator-control or --agent.`,
` requires the emulator-write permission; start the server with --full or --agent.`
and ` requires the write permission; start the server with --project-write.`
Every permission, export path (F5 project-relative `.json`, overwrite rule and
confinement), reporting conflict (`reportName` completeness, pattern and
existing `reports/<runId>/` directory), snapshot/build identity and version
compatibility, and sample-plan bound is preflighted before any spawn, report
directory, cache artifact or store write. `overwrite` defaults false and is
valid only with `exportPath`; `reportName` requires `includeReport:true` or
`exportPath`; `allowViceVersionMismatch` defaults false and is valid only with
`snapshot`.

**Request defaults and bounds**

- `frames` integer 1-600 default 60; `sampleEveryLines` integer 1..(linesPerFrame-1)
  default 16 (PAL linesPerFrame 312 max 311; NTSC linesPerFrame 263 max 262);
  `samplesRequested = frames * ceil(linesPerFrame / sampleEveryLines) <= 60000`
  rejects pre-spawn with an actionable suggestion to increase the step or
  reduce frames.
- `captureSpriteWrites` boolean default true; `maxWriteEvents` integer
  1-50000 default 20000; `sprites` unique integers 0-7 default all eight;
  `timeoutMs` integer 1000-300000 default 120000.
- `roleRules` optional array default `[]` (omitted/empty valid, null/non-array
  rejected): at most 64 rules and 64 total matcher entries across all rules and
  selector arrays, each rule `{name? string 1-48, role:'actor'|'aura'|'cosmetic',
priority? integer 0-255 default 0, addresses? array max 16 of integer 0-65535
or `$xxxx`/`0x` hex, pointers? array max 16 of 0-255, dataSha256? array max 16
of 64 hex}`. Each rule needs at least one non-empty selector array (empty
  arrays count as absent); selectors OR within a rule and the first matching
  rule in array order wins; supplied and default names (`rule-<1-based-index>`)
  must be unique; hex addresses normalize to integers and digests to lowercase;
  `priority` is required on every rule when policy is
  `cosmetics_demote_lowest_first` and otherwise defaults 0 (higher numeric
  priority means higher retention priority).
- `policy` is `observational` (default), `mux_limits`,
  `actors_auras_never_drop` or `cosmetics_demote_lowest_first`.
- `limits` strict object with `maxHardwareSlotsPerLine` 1-8 default 8,
  `maxVirtualSpritesPerLine` 1-64 default 8, `maxSwapsPerFrame` 1-64 default 8,
  `maxSwapWriteSpanCycles` 1-100000 or null default null (report-only when
  absent) and `requireRolesForFullProof` boolean default false.
- `includeCollisions`, `includeReport`, `includeImage`, `includeSpriteSheet`,
  `includePerLine` booleans default false.
- Target/source: `target` defaults `isolated`; isolated `source` defaults
  `last_build` (`running` uses the live primary's verified running build,
  `build_id` requires `buildId` and rejects `buildId` with other sources).
  `primary` accepts omitted/`running` source only, requires a live session with
  a verified running build identity, rejects `snapshot`/`buildId`, and is the
  only target accepting `resume:true` (isolated rejects true). `snapshot` is an
  isolated-only verified F3 snapshot (cache name or permitted `.vsf`, never a
  JSON manifest) mutually exclusive with `source`/`buildId`; a manifest build
  identity is required and verified, machine must match, version mismatch
  rejects unless `allowViceVersionMismatch:true` (then warns), and absent
  manifest version warns. Primary resumes only after a completed run and
  report/export finalization when `resume:true` and it was running; failures,
  timeouts, cancellations and cleanup errors leave it stopped.

**Measurement and write trace**

- Line sampling samples requested raster lines `k * sampleEveryLines` for
  integer `k >= 0` with line `< linesPerFrame` (line 0 then every step) at line
  start (documented stop at cycle 0). Each sample reads `$d000-$d01d` through
  the I/O bank, `$dd00`/`$dd02`, and the eight sprite pointer bytes
  `screenBase+$3f8..$3ff` through `ram`; `decodeVicState` supplies VIC bank,
  screen address, sprite geometry and pointers, and 63-byte sprite data blocks
  are read from VIC-visible memory (character-ROM overlay via the ROM bank) for
  canonical SHA-256 and role matching. Sprite geometry reuses the shared Task
  32 `SpriteConfiguration` fields with Y first visible line `y+1`, wrap,
  expansion, multicolor and priority. `samplesCollected` counts distinct
  requested sample points, `missedStops = samplesRequested - samplesCollected`,
  duplicate stop notifications are ignored for collection and reported in
  `duplicateStops`, and `measurement.complete` requires
  `lineComplete` plus either no write trace or a complete write trace.
- When `captureSpriteWrites` is true, exactly **32 store watchpoints** are
  armed: 17 for `$d000-$d010`, one each for `$d015`, `$d017`, `$d018` and
  `$dd00`, three for `$d01b-$d01d`, plus eight pointer-byte watchpoints on
  `screenBase+$3f8..$3ff` (a separate raster execution checkpoint delimits
  frames and is not counted in `armed`). Each hit records
  `{frame,line,cycle,pc,register,value}` with `$d000`-style register names or
  `pointer:0`..`pointer:7`; `maxWriteEvents` caps stored events, truncates with
  a warning and sets `writeTrace.truncated`/`writeTrace.complete:false`.
  Observing a write to `$d018` or `$dd00` marks pointer watchpoints stale
  (`pointerTracking:'screen-base-changed'`), warns and sets
  `writeTrace.complete:false` without dynamic re-arming; line sampling still
  reports later pointer changes coarsely. Policies requiring an exact trace
  return `INCONCLUSIVE` when it is stale/truncated/incomplete.
- Collision latches `$d01e/$d01f` are never read by default. Only
  `includeCollisions:true` reads them at samples and returns raw cumulative
  observations `{observed:true, samples:[{frame,line,cycle,spriteSprite,
spriteBackground}], cumulativeLatchCaveat:true, warning}` with a warning that
  the latches are cumulative/read-to-clear; collision values are never policy
  inputs.

**Policy matrix, roles, fallback, hazards and caps**

`lineComplete = samplesCollected === samplesRequested`;
`exactTrace = captureSpriteWrites && writeTrace.complete`;
`measurementComplete = lineComplete && (!captureSpriteWrites || writeTrace.complete)`.
`roleCoverage` is `none` when no observed configuration matches (or no rules /
zero observed configs), `complete` when every observed configuration matches a
rule, otherwise `partial`. Decisions and scopes follow the exact matrix:

- `observational`: `GO` with scope `observational-only` when measurement is
  complete, else `INCONCLUSIVE` (`observational-only`); it is never NO-GO.
- `mux_limits`: `INCONCLUSIVE` (`observational-only`) without an exact trace or
  complete measurement, or when `requireRolesForFullProof:true` and coverage is
  not complete; otherwise `NO-GO` if any limit violation
  (`maxHardwareSlotsUsedPerLine > maxHardwareSlotsPerLine`,
  `maxProjectedVirtualDemandPerLine > maxVirtualSpritesPerLine`,
  `maxSwapsPerFrame > maxSwapsPerFrame`, or
  `maxSwapWriteSpanCycles > limits.maxSwapWriteSpanCycles` when set), else
  `GO`; scope is `role-classified` only when coverage is complete.
- `actors_auras_never_drop`: `INCONCLUSIVE` without exact trace/complete
  measurement, or with incomplete roles when `requireRolesForFullProof:true`;
  with incomplete roles and false it returns `NO-GO` for any observable
  early-overwrite/overlap/line-demand-overflow hazard else `GO` with a role
  coverage warning (scope `observational-only`, not proof protected roles
  survived); with complete roles it is `NO-GO` if any hazard involves an
  `actor` or `aura` configuration else `GO` (scope `role-classified`).
- `cosmetics_demote_lowest_first`: always requires an exact trace, complete
  measurement and complete role coverage (otherwise `INCONCLUSIVE`,
  `observational-only`); with them it is `NO-GO` if any dropped/truncated
  configuration is actor/aura/unclassified or if a dropped configuration has
  priority greater than a retained configuration's priority, else `GO`
  (`role-classified`).

Derived metrics include exact swaps from the write trace (line-only swaps are
marked `coarse:true`), `swapWriteSpanCycles` watched-write span (not full
handler cost), `early-overwrite` hazards with `remainingLines`,
`overlapping-range` hazards, projected virtual demand deduped by role identity
when coverage is complete (else slot/config identity), hardware slots always
<=8, and deterministic ordering frame/line/cycle/slot/rule. Storage caps are
`perFrame <= 600`, optional `perLine <= 10,000` rows with `omittedLines`,
stored swaps <=5,000, stored drops/violations <=1,000 with full `totals` and
omission counts. `badlineEligibleLines`, `swapsOnBadlineEligibleLines`,
`swapTimingDrift`, `spriteDmaEstimate` and `badlineEligible` are labeled
estimates from sampled VIC state, not measured stolen cycles.

`fallback` is always `{recommended, reasons, recommendation}` with
recommendation precedence `inspect-incomplete-measurement` when measurement or
the exact trace is incomplete, then `fix-cosmetic-priority` for a NO-GO
cosmetic priority-order violation, then `disable-mux-for-protected-roles` for
actor/aura hazards/limits/drops or INCONCLUSIVE sole-role-coverage policies,
else `none`; `recommended = recommendation !== 'none'`. `reasons` uses the
fixed order `measurement-incomplete`, `line-sampling-incomplete`,
`write-trace-incomplete`, `write-trace-truncated`, `pointer-tracking-stale`,
`role-coverage-none`, `role-coverage-partial`, `require-roles-for-full-proof`,
`actor-aura-hazard`, `actor-aura-drop`, `mux-limits-violation`,
`cosmetic-priority-violation`, `unclassified-hazard`, `observational-only`.

**Reports, artifacts, inline images and result**

Reporting is enabled iff `includeReport:true` or `exportPath` is supplied.
Enabled runs write a flat `reports/<runId>/report.json` (kind
`sprite_mux_check`, shared core manifest fields, payload/evidence and a
deterministic hash excluding the shared report manifest volatile fields
(`runId`, `createdAt`, `reportPath`, `exportPath` and timing fields) and
normalizing `reports/<runId>/assets/...` evidence/artifact paths so the same
analysis under different report names or generated runIds hashes identically)
with PNG assets under `reports/<runId>/assets/`; `runId` is `reportName` (existing directory
conflict rejects preflight) or generated
`sprite_mux_check-<UTC timestamp>-<random>`. Disabled reporting returns
`reportPath:null` and creates no report directory. Timeline PNG
(`timeline.png`) is generated iff `includeImage:true` or reporting is enabled:
with reporting it is an asset at `reports/<runId>/assets/timeline.png`; without
reporting it is a `frames/` cache artifact
`sprite-mux-timeline-<UTC timestamp>-<random>.png`. Sprite sheet PNG
(`sprite-sheet.png`) is generated iff `includeSpriteSheet:true`: a report asset
when reporting, else `frames/sprite-mux-sheet-<UTC timestamp>-<random>.png`.
Both artifact refs are `{path,bytes,sha256}` or null exactly as generated.
`includeImage` inlines at most 2 PNGs of at most 1 MiB each through
`__mcpImages` in fixed order timeline then sheet; `__mcpImages` is present iff
`includeImage:true` and at least one candidate is inlined, and `imagesOmitted`
counts generated PNGs not inlined due to the 1 MiB or 2-PNG cap (0 when
`includeImage:false`, in which case `__mcpImages` is omitted). Inline omission
counts and warnings are computed before report serialization and reflected in
both the result and report payload/manifest. The report's compact JSON bound is
the structural caps above (perFrame <=600, perLine <=10,000 with omittedLines,
swaps <=5,000, drops/violations <=1,000 with totals/omitted counts, collision
samples bounded by the 60,000 requested-sample cap); there is no separate byte
truncation metadata, and the deterministic hash covers the full structurally
capped payload. `exportPath` copies the compact JSON report to the project
atomically through F5 project write after bundle creation; PNGs are not copied.
The result always has
`schemaVersion:1`, `tool:"sprite_mux_check"`, `status`, `ok` (true iff
completed and GO), `supported:true`, `build`, `serverVersion`, `machine`,
`videoStandard`, `target`, `frames`, `sampleEveryLines`, `measurement`,
`policy`, `decision`, `scope`, `roleCoverage`, `limits`, `summary`,
`perFrame`, optional `perLine`, `swaps`, `drops`, `violations`, `totals`,
`fallback`, optional `collisions`, `artifacts`, optional `__mcpImages`,
`imagesOmitted`, `reportPath`, optional `exportPath`, optional `error` for
failed/timeout/cancelled, `warnings`; timeout/cancel results add
`partial:true`, preserve available fields, clean all watchpoints/checkpoints/
children in cleanup, and the server reply remains `Run cancelled.`.

```text
sprite_mux_check { "frames": 60, "sampleEveryLines": 16, "policy": "mux_limits", "limits": { "maxSwapsPerFrame": 4, "maxSwapWriteSpanCycles": 200 }, "includeCollisions": true }
sprite_mux_check { "frames": 30, "sampleEveryLines": 8, "roleRules": [ { "name": "hero", "role": "actor", "priority": 50, "pointers": [128] }, { "name": "aura", "role": "aura", "priority": 20, "addresses": ["$2040"] } ], "policy": "cosmetics_demote_lowest_first", "includeReport": true, "includeImage": true, "exportPath": "reports/mux.json" }
```

### 9.29 SID compare (`sid_compare` core and tool contract)

The `sid_compare` core module (`src/main/vice/sidCompare.ts`) and exported
`sidCompareTool` factory compare SID model behavior against saved baselines
using fresh isolated VICE processes, deterministic register traces, optional
PCM audio metrics, reports, exports and baseline actions. The tool is
registered in the 62-tool registry and is never batch-allowlisted. `sid_compare`
never accepts a snapshot
input and never cross-loads a snapshot; every trace and audio capture boots a
fresh isolated VICE process per model from the verified PRG. Model plumbing
spawns `-model <machine>` before `-sidmodel <id>`, decodes the live
`SidModel`/`SidEngine` resources (`0=6581`, `1=8580`, `2=8580-digiboost`) and
reports a live model mismatch as that model's failure rather than a PASS.

**Permissions and preflight**

Static permission is `emulator-control` for every action. Dynamic
`emulator-write` is required whenever `includeAudio` is true (default true for
`compare`/`save_baseline`) and is checked before any spawn; `includeAudio:false`
uses only `emulator-control` and skips audio capture/compare entirely. Dynamic
`write` is required for `delete`, `exportPath` and `audioExportDir`;
`save_baseline` writes only cache artifacts under `benchmarks/` and needs no
project write (replacement uses `force`); `list` requires only static
`emulator-control`. Canonical errors end with
` requires the emulator-control permission; start the server with --emulator-control or --agent.`,
` requires the emulator-write permission; start the server with --full or --agent.`
and ` requires the write permission; start the server with --project-write.`
All permissions, request/action fields, baseline manifest and artifact
hashes/sizes/symlinks/confinement, baseline audio presence for
`includeAudio:true`, sampling context, VICE version policy, report bundle
conflict, export/audio-export path conflicts (including combined
`exportPath`/`audioExportDir` duplicate and file-versus-directory ancestor
collisions across all planned report/WAV export files) and save-baseline
`force` state are preflighted before any VICE spawn, directory creation,
report bundle or file write. `includeAudio:true` is rejected by the action schema for
`list`/`delete` (false or omitted is accepted). No side effects occur on
denial.

**Actions, request fields and defaults**

- `action` is `compare` (default), `save_baseline`, `list` or `delete`.
- `name` and `baseline` are aliases matching
  `^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$`; compare/save/delete require at least
  one, both supplied values must match, and list accepts either as an optional
  filter (both must match). `list`/`delete` reject `models`, `frames`,
  `traceMode`, sampling fields, `source`, `buildId`, `timeoutMs`, tolerances,
  rules, `force`, export fields, `overwrite` and `allowViceVersionMismatch`.
- `source` is `last_build` (default), `running` (requires a live primary with
  a verified running build identity) or `build_id` (requires `buildId`, a
  64-character lowercase build ID); `buildId` is rejected with other sources.
- `models` is 1-3 unique values from `6581`, `8580`, `8580-digiboost`; save
  defaults `['8580']`; compare defaults to baseline models and supplied models
  must be a subset of the baseline (missing models reject pre-spawn naming the
  absent model). Model result/capture order is canonical
  `6581`, `8580`, `8580-digiboost`.
- `frames` is integer 1-1800 (default 300); compare must equal baseline frames.
  `traceMode` is `writes` (default) or `samples`; compare must equal baseline
  trace mode.
- `sampleMode` (`frame`|`line`), `sampleEvery` (frame 1-600; line
  1..linesPerFrame-1 with PAL max 311 and NTSC max 262), `voices`
  (`1|2|3|"all"`) and `maxEvents` (1-50000) are samples-only and rejected
  with `writes`. Save defaults are `frame`, `sampleEvery` 1 (frame) or 16
  (line), `voices:"all"`, `maxEvents:5000`. Compare omits inherit the
  baseline manifest sampling values; supplied values that differ reject
  pre-spawn naming the field. `validateSidSamplingForStandard` is applied
  after the resolved machine/video-standard/baseline context.
- `detectInterruptions` is boolean in both modes (default true; save stores
  it; compare omits inherit baseline or must match); `maxWriteEvents` is
  integer 1-50000 (default 20000) and writes-only.
- `includeAudio` is boolean (default true for compare/save); `timeoutMs` is
  integer 1000-300000 per model (default 120000; compare/save only).
- `includeReport` defaults false and is compare-only (other actions accept
  omitted/false and reject true). `exportPath` is a project-relative `.json`
  path (compare only, requires write); `audioExportDir` is a project-relative
  directory (compare only with `includeAudio:true`, requires write). Existing
  export files are refused unless `overwrite:true`; `overwrite` is valid only
  for compare with `exportPath` or `audioExportDir`.
- `force` defaults false and is `save_baseline`-only for atomic replacement.
  `allowViceVersionMismatch` defaults false and is compare-only.
- `tolerances` and `rules` are strict objects with exact bounds/defaults:
  timing tolerances `timingFrames` 0-1800, `timingLines` 0-312,
  `timingCycles` 0-65535, `frequencyRegister`/`pulseRegister` 0-4095,
  `volumeSteps`/`adsrIndexes` 0-15, `cutoffRegister` 0-2047,
  `audioDurationSeconds` 0-5 (default 0.05), `audioRmsDb`/`audioPeakDb` 0-60
  (default 1); rules `noCombinedWaveforms` (default true), `forbidFilter`
  (default false), `requireRegisterTimingExact` (default true). Compare uses
  request tolerances/rules when supplied, else baseline stored values, else
  defaults. Any nonzero timing tolerance with effective
  `requireRegisterTimingExact:true` rejects actionably before spawn. For
  `compare` requests that omit `rules`, parse validates tolerance structure and
  bounds but defers the nonzero-timing cross-check until the effective
  baseline rules are resolved, so an inherited
  `requireRegisterTimingExact:false` allows nonzero timing tolerances;
  `save_baseline` keeps strict default-rules validation.

**Capture, comparison and decision matrix**

`compare` preflights the baseline manifest and artifacts (pinned PRG, traces
and required WAVs: hash, size, confinement and symlink validation; missing or
corrupt baseline always throws, never `INCONCLUSIVE`), machine and
video-standard compatibility (mismatch rejects before spawn), effective
sampling fields, VICE version policy (missing baseline `viceVersion` warns;
mismatch rejects unless `allowViceVersionMismatch:true`, then warns), and
`includeAudio:true` baseline audio presence (missing audio rejects naming the
model before spawn). Candidate builds may differ from baseline builds; build
differences are normal regressions reported in the result. The verified
candidate PRG copy is used for fresh per-model candidate trace capture;
baseline traces/audio come from the validated stored baseline. Each model
captures a trace in a fresh isolated VICE with `-model` before `-sidmodel`
and, when audio is included, a fresh per-model PRG audio recording (never a
snapshot cross-load). Writes mode arms 25 store watchpoints on `$d400-$d418`
plus a raster frame delimiter and records `{seq,frame,line,cycle,pc,register,
value}`, reading latches side-effect-free; overflow marks the trace incomplete.
Samples mode reuses the `sid_analyzer` sampling schedule with the effective
baseline-validated sampling values, voice restriction, interruption sampling
and `maxEvents` cap, recording `observedAtSample:true` and
`missedWritesPossible:true`; incomplete/truncated sampling is `INCONCLUSIVE`.
Audio capture validates the PCM WAV and computes `actualSeconds =
dataBytes/byteRate`, `sampleFrames`, `nominalSeconds = frames/refreshHz`,
`nominalSampleFrames = round(frames*sampleRate/refreshHz)` and
`preambleSamples = sampleFrames - nominalSampleFrames`; negative preamble
marks that model's audio incomplete. Full metrics include linear `peak`/`rms`,
dBFS `20*log10(max(v,1e-9))`, per-frame window RMS/peak medians/worst, PCM
SHA-256, WAV SHA-256 and aligned normalized `maxSampleDelta`. Audio-derived
differences are labeled as such; format/duration/RMS/peak breaches are
same-model failures while cross-model audio differences are informational.

Same-model comparisons (`kind:"same-model"`, `informational:false`,
`model`, `from:"baseline"`, `to:"candidate"`) compare trace order, timing and
register/value/frequency/pulse/ADSR/filter/volume values within tolerances,
cues and volume duck steps, capped at 100 stored value mismatches with omitted
counts. Cross-model comparisons (`kind:"cross-model"`, canonical i<j pairs,
`informational:true`, `ok:null`, `model:null`, `from`/`to`) report trace and
audio differences but never fail the decision. Global rules evaluate all
candidate models: combined waveform control bits (`0x10|0x20|0x40|0x80`
popcount >= 2) violate `noCombinedWaveforms`; active filter mode/routing
violates `forbidFilter`; exact-timing mismatch violates
`requireRegisterTimingExact`. Ring/sync/test-bit/pulse-extremes risks and
inferred voice-ownership/no-FIFO warnings are heuristic reports, never
pass/fail unless a listed rule applies. Decision table:

- `INCONCLUSIVE` (`ok:false`): any selected model is missing/failed/timeout/
  incomplete trace or audio truncated/negative preamble/required comparison
  incomplete. `partial:true` when at least one model produced usable data and
  at least one failed/partial; runtime failures and per-model timeouts continue
  remaining models unless the overall run is cancelled or times out.
- `FAIL` (`ok:false`): complete and any same-model tolerance breach or global
  rule violation.
- `PASS` (`ok:true`): complete and no failure condition; cross-model
  differences never fail. `ok === (decision === "PASS")`.

With `includeAudio:false`, audio capture/compare is skipped entirely:
`models[model].audio` is `null` and every `comparisons[].audio` is exactly
`{included:false,reason:"compare-audio-disabled"}` with no other keys; audio
cannot fail the decision. With `includeAudio:true`, every
`comparisons[].audio` has the exact included shape
`{included:true,reason:null,formatMatch,actualDurationSeconds,nominalSeconds,
sampleFrames,preambleSamples,peak,rms,peakDbfs,rmsDbfs,rmsDbDelta,peakDbDelta,
maxSampleDelta,pcmComparisons,withinTolerance}` with all keys present (delta
names are exactly `rmsDbDelta`/`peakDbDelta`). `models[model].audio` is null
only when audio is disabled or that model produced no WAV (runtime failure);
otherwise it is the exact Task 34 metrics object with all keys. Per-model
runtime failure/timeout continues remaining models. Overall cancellation or
overall timeout stops all children, writes a partial report when reporting is
enabled, and returns the structured partial result with top `status`
`"cancelled"` or `"timeout"`, `ok:false`, `partial:true`, `decision:
"INCONCLUSIVE"` and preserved captured evidence. Server cancellation replies
`Run cancelled.` after cleanup. Children, temporary checkpoints/WAV drafts and
partial export temp files are cleaned in `finally` on every path.

**Baseline actions and artifact layout**

`save_baseline` requires an effective name, defaults models to `['8580']`,
frames to 300, and includeAudio to true (requiring `emulator-write` before
spawn; false needs only `emulator-control`). It resolves and verifies the
source build PRG, requires c64, validates sampling against the resolved
video standard, and stores all artifacts in the cache:
`benchmarks/sid-<name>.json` (manifest `schemaVersion:1`,
`kind:"sid_compare_baseline"`, name, createdAt, serverVersion, verified build,
pinned PRG `{path,sha256,bytes,loadAddress,runAddress}`, viceVersion, machine,
videoStandard, per-model metadata/trace/audio, tolerances, rules, frames and
traceMode), `benchmarks/sid-<name>/prg.bin`,
`benchmarks/sid-<name>/<model>/trace.json` and (when audio is included)
`benchmarks/sid-<name>/<model>/audio.wav`. Existing names reject pre-spawn
unless `force:true`; `force` stages all new files in temp siblings and
atomically replaces the directory and manifest with backup rollback, deleting
temp/backup on all outcomes. The exact save response is
`{action:"save_baseline",ok:true,name,models,frames,sampling:{sampleMode,
sampleEvery,voices,detectInterruptions,maxEvents},build,baseline:{manifest:
{path,sha256,bytes},prg:{path,sha256,bytes},models:Record<model,{trace:{path,
sha256,bytes,eventCount,complete},audio:{path,sha256,bytes,seconds,
nominalSeconds,sampleFrames,peak,rms}|null}>},warnings}`.

`list` never spawns VICE and requires only static `emulator-control`; it reads
`benchmarks/sid-*.json` confined, validates shape/hashes/sizes/paths, skips
invalid manifests with warnings, sorts by name ascending and returns
`{action:"list",ok:true,baselines:Array<{name,buildId,build,frames,traceMode,
sampling:{sampleMode,sampleEvery,voices,detectInterruptions,maxEvents},models,
viceVersion,machine,videoStandard,createdAt,artifactPaths:{manifest,prg,
traces,audio}}>,warnings}`. `delete` requires static `emulator-control` plus
dynamic `write`; it requires an effective name, validates confinement and
symlink/non-regular/owned paths, atomically renames the manifest and owned
`benchmarks/sid-<name>/` directory to same-filesystem temp trash, removes the
trash, leaves the original intact if rename fails, and returns
`{action:"delete",ok:true,name,removed:Array<{path,bytes}>,warnings}`.

**Reports, exports and result**

Reporting is enabled iff `includeReport:true` or `exportPath` is supplied
(`exportPath` implies a compact report copy even when `includeReport` is
false); otherwise `reportPath` is `null` and no bundle is written. Enabled
runs write a flat `reports/<runId>/report.json` with kind `sid_compare` and
the shared core manifest fields (`runId` is generated
`sid_compare-<UTC timestamp>-<random>`; `reportName` is not part of the
`sid_compare` schema), compact compare-result `payload` without inline PCM,
`evidence` references and candidate trace assets
`reports/<runId>/assets/model-<model>-trace.json` when the reconstructed trace
bytes match the capture digest. The report JSON obeys the shared 5 MiB compact
cap: when the payload exceeds the cap, arrays/strings are deterministically
truncated and the report carries `truncated:true`,
`truncation:{capBytes,arrays,strings?}` and a truncation warning (an
impossibly small cap fails actionably). A `deterministicHash` covers canonical
JSON excluding the shared volatile fields and normalizing report/asset/audio
paths so identical results hash stably across run ids. `exportPath` copies the
compact report JSON atomically through the F5 project exporter and requires
`write`; existing targets refuse unless `overwrite:true`. `audioExportDir`
exports `candidate-<model>.wav` atomically (0600 files, 0700 created
directory) for captured selected models, refuses existing files unless
`overwrite:true`, rejects non-directory/symlink targets pre-spawn, and rolls
back the project export group on failure. Result `artifacts` contains
`{report:{path,sha256,bytes}|null,wavs:Array<{model,path,sha256,bytes}>,
audioExports:Array<{model,path,sha256,bytes}>}`, `reportPath` and
`exportPaths` (deduplicated project export paths in report-then-canonical-model
order).

The compare result has exact top-level keys `action:"compare"`, `ok`,
`decision`, `status`, `partial`, `build` (candidate identity), `serverVersion`,
`machine`, `videoStandard`, `frames`, `source`,
`baseline:{name,viceVersion,createdAt,build,models,frames,traceMode,
sampleMode,sampleEvery,voices,detectInterruptions,maxEvents}`,
`candidate:{buildId,build,source}`, `models` keyed by selected model with
`{status,ok,sidModelRaw,sidEngine,resid,traceMode,complete,eventCount,
traceSha256,trace:{mode,path,sha256,bytes,eventCount,complete},audio,
artifacts:{trace,wav},error}`, `comparisons` (same/cross-model trace and audio
shapes above), `violations`, `totals:{models,events,mismatches,
omittedMismatches,violations}`, `warnings`, `artifacts`, `reportPath` and
`exportPaths`. `models[model].status` is `completed` for a completed capture
(`ok` false for runtime failure/truncation, `error` null when completed);
per-model failures report `status:"failed"|"timeout"|"cancelled"` with
`error:{code,message}`.

```text
sid_compare { "action": "save_baseline", "name": "orbit-scoop", "models": ["6581", "8580"], "frames": 300, "includeAudio": true }
sid_compare { "name": "orbit-scoop", "includeAudio": true, "includeReport": true, "exportPath": "reports/sid-compare.json", "audioExportDir": "reports/audio" }
sid_compare { "name": "orbit-scoop", "includeAudio": false }
sid_compare { "action": "list" }
sid_compare { "action": "delete", "name": "orbit-scoop" }
```

## 10. Resources

### 10.1 Resources

| URI                      | Contents                                                          |
| ------------------------ | ----------------------------------------------------------------- |
| `project://tree`         | JSON list of project files                                        |
| `project://file/{+path}` | Text of one project file (percent-encoded path)                   |
| `docs://c64`             | Bundled C64 reference: memory map, registers, opcodes, directives |

`resources/list`, `resources/templates/list` and `resources/read` are supported.
Binary files are refused rather than returned as blobs.

### 10.2 Compatibility and migration matrix

The normative upgrade guide is [`migration-v4.md`](docs/migration-v4.md); it mirrors
the roadmap §10.2 matrix row for row, lists every opt-in and no-opt-out change,
and is copied into the standalone package as `docs/migration-v4.md`. Local/CI
evidence is in [`verification.md`](docs/verification.md). The table below is pinned
by tests against the registry and migration rows:

| Change                                        | New default                                                                                                                                                                                                                                                                                                                                     | Compatibility opt-in / migration                                                                                                                                                                                                                |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Structured waits                              | Rising edge for memory/register/memoryHash eq/ne; `changed` is transition-based; raster/frame/expression use level                                                                                                                                                                                                                              | `edge:'level'` opts back to level; `changed` rejects explicit edge; raster/frame/expression reject edge; v1/v2 conditions add edge/minFrames                                                                                                    |
| Wait/gameplay freshness                       | Generation fence, isolated one-frame startup barrier and retries (default 3/2); v1 semantics fixed                                                                                                                                                                                                                                              | `edge:'level'` for waits; retry opt-out is `wait_for_condition.retry` and `gameplay_test.retry` with `{maxAttempts:1,falseStopRetries:0}`; generation fence/barrier have no opt-out; v1 single-condition only                                   |
| PAL/C128 screenshots & consumers              | `crop:'standard'` on C64/C128 (`'native'` on others); C128 standard via `-VICIIborders 3` or capability error                                                                                                                                                                                                                                   | `crop:'legacy'` and `'active'` are new; old visual baselines and old `screenshot_sequence` manifests missing cropMode = legacy; replay v1 old missing cropMode = legacy while new v1/v2 recordings write standard; v1 accepts additive cropMode |
| Audio duration                                | `seconds` is actual WAV data duration; `nominalSeconds`, `sampleFrames`, `nominalSampleFrames`, `preambleSamples`, `warnings` added; warning `actual-duration-differs-from-nominal` if >1 frame                                                                                                                                                 | No old nominal alias; breaking semantic change documented                                                                                                                                                                                       |
| `screen_text` response                        | numeric `base` is retained unchanged; additive `source` (`vic`/`static`), `baseHex` (hex format) and optional `vdcUnsupported` (C128 VDC 80-col only); unified decoder/trim                                                                                                                                                                     | No migration needed for `base`; existing tests updated additively for new keys                                                                                                                                                                  |
| `cpu_profile` method                          | `auto` prefers chis with fallback warning `chis-unavailable` and attribution `vice-function-context`; exact new result fields and inclusive null semantics                                                                                                                                                                                      | `method:'vice'` keeps the legacy range-filtered flat profile; snapshot is isolated only                                                                                                                                                         |
| `raster_heatmap`                              | `cycleAccurate:false` is deprecated with reason; measurement, routines, coverage/unattributed/spanning fields; active crop irrelevant                                                                                                                                                                                                           | None (old `true` was inaccurate); snapshot is isolated only                                                                                                                                                                                     |
| `run_until` timeout/foreign stop              | Immediate stop on any stop, timeout halts CPU, new fields; hidden entry checkpoint is not in the user list                                                                                                                                                                                                                                      | Existing `reason` values preserved; update tests/docs                                                                                                                                                                                           |
| FL bit 5 register compare                     | Masked (`FL & ~0x20`) in snapshot-origin replay/fork comparisons                                                                                                                                                                                                                                                                                | None (fixes false mismatch)                                                                                                                                                                                                                     |
| `assert_memory`/gameplay memory scalar        | Values >255 become 16-bit little-endian words; overflow is `address+length-1<=0xffff`, so one byte at `$ffff` is valid                                                                                                                                                                                                                          | Byte arrays unchanged; mask only byte scalar; `$ffff` word rejected                                                                                                                                                                             |
| `input_replay` actions/formats                | Strict default `verify` requires meaningful checkpoints (zero-checkpoint default fails); `record_checkpoint` selectors-only action; `record_start` accepts target primary only; `record_stop` accepts id match; v1/v2 additive cropMode (new records standard, old v1 absent legacy); v2 repeat/everyFrames (press repeat requires everyFrames > frames) | Re-record with `record_checkpoint`, use `play` for timeline-only playback, or opt in with `verify.allowTimelineOnly:true` (explicit WARN); legacy checkpoints remain loadable and empty ones are skipped with warnings; v1 accepts cropMode additive and retains frames 0..1,000,000; rejects only repeat/everyFrames; isolated target rejected clearly; input_replay collected verify-only |
| `project_list`                                | Pagination metadata/cursor binding with full SHA-256 filtersHash, effective offset, MAX_PROJECT_SCAN_ENTRIES 100000 error                                                                                                                                                                                                                       | Entries shape unchanged; limit up to 500/depth 32; fixed skipped dirs                                                                                                                                                                           |
| `memory_checksum`/`memory_compare`/conditions | CCITT-FALSE; overflow `$ffff` byte accepted; compare keys all present with no `matches`; memoryHash in v1/v2                                                                                                                                                                                                                                    | Documented vectors; `includeValues:false` omits values everywhere                                                                                                                                                                               |
| `artifact`/report layouts                     | Flat `reports/<runId>/` bundles with `assets/`; 6 report kinds; status enum completed/failed/timeout/cancelled; deterministic hash rule; only test_report prunable                                                                                                                                                                              | Legacy test_report/gameplay manifests classified; legacy status passed→completed and error→failed; sid/sprite/gameplay/run/fork reports protected                                                                                               |
| `visual_regression`                           | Compare uses baseline crop always; compare rejects crop field; approve crop default standard                                                                                                                                                                                                                                                    | Old baselines legacy; re-approve to move standard; strict manifest accepts cropMode                                                                                                                                                             |
| `performance_regression`                      | CSV 8-column exact `metric,baseline,candidate,delta,percent,threshold,severity,note`                                                                                                                                                                                                                                                            | JSON/HTML unchanged; format inferred from extension when omitted                                                                                                                                                                                |
| `sid_compare` baselines                       | Baselines under `benchmarks/sid-<name>.json` and `benchmarks/sid-<name>/` with pinned PRG/traces/WAVs; manifest stores traceMode/frames/sampleMode/sampleEvery/voices/detectInterruptions/maxEvents; compare inherits omitted sampling fields from baseline and rejects mismatches pre-spawn; delete removes all owned; artifact prune protects | Old no prior schema; `includeAudio:false` compare skips audio comparison with exact disabled audio shape; baseline saved without audio plus compare `includeAudio:true` is a preflight error                                                    |
| Session lifecycle/entry                       | Hidden entry internal checkpoint; `stateGeneration` monotonic including restore; snapshot clear/rearm user+internal; public remove protects internal IDs                                                                                                                                                                                        | `start` tool entry breakpoint removed from user list (migration note/tests); run_until internal one-shot; `session.ts` no-session message canonicalized to `Call run first.` with tests                                                         |
| `type_text`/keyboard                          | `type_text` KERNAL-buffer limitation documented; keyboard matrix WONTFIX structured unsupported                                                                                                                                                                                                                                                 | Scenario/replay/run/fork keyboard operations return a capability error                                                                                                                                                                          |
| Cancellation                                  | Existing server result `isError:true` and `Run cancelled.` after tool resolves; queue waits cleanup                                                                                                                                                                                                                                             | No response suppression; cooperative abort checks added to long tools                                                                                                                                                                           |
| `keyboard_matrix`                             | WONTFIX structured unsupported                                                                                                                                                                                                                                                                                                                  | Documented; capability-honest `{supported:false,machine,reason}`                                                                                                                                                                                |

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
run_until                 { "address": 2066 }      -> { reason:"breakpoint", pc:2066, matchedAddress:true, cause:"requested-address", ... }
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
screenshot          { "exportPath": "shots/title.png", "includeImage": false }
                    -> { width:320, height:200, exportPath:"shots/title.png", export:{path,bytes,sha256}, crop:{...} }
screenshot_sequence { "count": 2, "everyFrames": 30, "includeImages": "first-last" }
                    -> captures: [{ id:"frames/frame-...png", ... }, ...]
screen_diff         { "before": "frames/frame-...png", "after": "frames/frame-...png", "threshold": 8 }
```

`screen_diff` accepts capture IDs, artifact paths, project paths or `"current"`
(which needs `--emulator-control` or `--agent`). It returns changed-pixel
metrics, a bounding box, per-row counts and a highlighted diff PNG stored under
`diffs/`. When both inputs have valid sibling `.crop.json` sidecars it includes
their `crop` and `display` metadata; otherwise it emits the
`crop-metadata-unavailable` warning.

### 11.8 Wait and assert workflow

```text
wait_for_condition { "condition": { "type": "memory", "address": 53280, "size": 1, "compare": "eq", "value": 0 }, "timeoutMs": 5000 }
assert_memory      { "assertions": [
                       { "address": 1024, "expected": 1, "mask": 15 },
                       { "address": 1025, "expected": [8, 5, 12, 12, 15] },
                       { "address": 2048, "expected": 4660 }
                     ] }
```

`wait_for_condition` also supports `register` (`A`, `X`, `Y`, `SP`, `PC`, `FL`),
`raster`, `frame` and raw VICE `expression` conditions. The timeout is one
overall deadline, not per wait. `assert_memory` numeric values `256–65535` are
little-endian two-byte words (`4660` is `$1234`, stored `$34 $12`); masks apply
only to single-byte numeric values (`0–255`), never words or sequences, and
sequences are limited to 4096 bytes. See §9.9.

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
input_replay { "action": "record_start", "id": "move-fire", "name": "Move and fire", "target": "primary" }
joystick_input { "port": 2, "action": "press", "right": true, "fire": true, "frames": 4 }
frame_advance { "count": 4, "align": false }
input_replay { "action": "record_checkpoint", "id": "move-fire",
               "checkpoint": { "memory": [ { "start": 1024, "end": 2023 } ],
                               "screen": true,
                               "registers": ["A", "X", "Y", "FL"] } }
               -> { action:"record_checkpoint", ok:true, id:"move-fire", frame:8,
                    checkpointCount:1, checkpoint:{ frame:8, memory:[...], screenSha256:"...", registers:{...} } }
input_replay { "action": "record_stop", "id": "move-fire" }
               -> { id:"move-fire", path:".../replays/move-fire.json", build:{buildId}, warnings:[], ... }
input_replay { "action": "list" }
input_replay { "action": "play", "id": "move-fire" }
input_replay { "action": "verify", "id": "move-fire" }
               -> { ok:true, passed:true, verificationMode:"state", stateVerified:true,
                    checkpointsChecked:1, checkpointsSkipped:0, finalCheckpointChecked:true,
                    mismatches:[], warnings:[], build, replayBuild, ... }
input_replay { "action": "delete", "id": "move-fire" }   # requires --project-write
```

Run `record_start` while the emulator is running (`run`/`start`); it aligns to
the active frame boundary and records relative event frames. `record_start`
always records the live primary session: omit `target` or pass
`"target": "primary"`; `"target": "isolated"` is rejected before any side
effect. Leave `maxFrames` headroom above the final checkpoint frame. Call
`frame_advance` so the emulator is stopped at a tracked frame boundary, call
`record_checkpoint`, then advance before any further same-frame input and call
`record_stop`; a recording with no meaningful checkpoints or no final-frame
checkpoint still stops but returns warnings, and a capture in flight blocks
`record_stop`. `record_checkpoint` takes selectors only (no caller hashes,
frames or paths); selector/request limits and response keys are listed in
§9.14. `record_stop` returns the stored id (including a deterministic collision
suffix) and accepts optional `id` only when it equals the active recording base
id. `play` and `verify` default to an isolated fresh VICE session using the
immutable replay build, leaving the primary session untouched; pass
`"target": "primary"` only when you intentionally want to drive the live
session. Stored v2 replays use compact `repeat`/`everyFrames` loops expanded at
runtime. To verify a replay
against a newly built candidate, pass `"buildId": "<buildId>"` (or
`"source": "last_build"`) and, for `verify`, also
`"allowDifferentBuild": true` (or `"force": true`); the result reports both
identities. `verify` is strict by default: zero meaningful checkpoints fails
unless you pass `"allowTimelineOnly": true`, which returns `ok:true` with a
warning and report `WARN` (never `PASS`); use `play` for timeline-only playback
or re-record with `record_checkpoint`. Empty legacy checkpoints are skipped and
reported with `checkpointsSkipped`. Snapshot-origin replays need `--full` or
`--agent` for `emulator-write`, and project exports need
`--project-write`. Keyboard replay events require a verified `keyboard_matrix`
backend and fail with a capability error otherwise.

### 11.11 Sample project workflow (Orbit Scoop)

The checked-in sample at `examples/sample-game/` is Orbit Scoop, a one-screen
C64 star catcher and a working example of automated game testing
(GPL-3.0-or-later, no third-party code or assets) that demonstrates the
complete deterministic v4 workflow. Joystick port 2 controls it: fire starts a
round from the title screen, left/right move the collector, 8 catches win and
3 misses lose; the HUD shows `CATCHES 02/08` and `MISSES 01/03`, and fire
restarts from the result screen. Its `commodore-studio.json` sets
`testing.gameTick` and `testing.frameBudget.marker` to the `frame_tick` symbol,
its `schemaVersion:2` scenario is `tests/scenarios/gameplay.json` (with a
`frames:5` ready barrier, a `repeat` loop and a `memoryHash` assertion over
`$c000-$c00a`), its recorded replay is `tests/replays/orbit-demo.json` (v1 with
`cropMode: "standard"`), its approved visual baseline is
`tests/visual/title.png` + `title.json` (`cropMode: "standard"`), its committed
performance baseline copy is `benchmarks/orbit-scoop.json` + the pinned PRG,
and its real generated report bundle is committed under
`reports/orbit-scoop-v4-sample/`.

Step-by-step MCP tool workflow (use a server started with `--full` for the
sample, or scoped `--project-write`/`--emulator-control`):

1. `build {}` → `ok: true` with a `build` identity written to
   `builds/<buildId>/`.
2. `gameplay_test { "scenario": "tests/scenarios/gameplay.json", "includeImages": "all" }`
   → isolated real-VICE `schemaVersion:2` scenario, `95/95` compiled leaf
   steps pass (`framesAdvanced: 409`, ready barrier `5` frames, catch/miss and
   win/loss/restart coverage with `repeat 2` memoryHash assertions), six
   screenshots (first four inlined, image-cap warning), the isolated
   startup-barrier warning and a `reports/gameplay-orbit-scoop-catch-…/report.json`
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
   `joystick_input { "port": 2, "action": "press", "left": true, "frames": 5 }`,
   `frame_advance { "count": 97, "align": false }`,
   `joystick_input { "port": 2, "action": "press", "fire": true, "frames": 3 }`,
   `frame_advance { "count": 5, "align": false }`,
   `input_replay { "action": "record_checkpoint", "id": "orbit-demo",
   "checkpoint": { "memory": [ { "start": 49152, "end": 49162 } ] } }`,
   `input_replay { "action": "record_stop", "exportPath": "tests/replays/orbit-demo.json" }`.
   The committed replay has 153 frames, 6 joystick events and one end memory
   checkpoint over `$c000-$c00a` (frame 153); `input_replay { "action": "verify", "id": "orbit-demo" }`
   in an isolated session (seed a temporary artifact root `replays/` with the
   committed file) returns `passed: true`, `verificationMode: "state"`,
   `stateVerified: true`, `checkpointsChecked: 1`, `checkpointsSkipped: 0`,
   `finalCheckpointChecked: true`, `mismatches: []`, `warnings: []`.
   `run-sample.mjs` requires those live strict-verification fields and exposes
   them (plus `passed`, `checkpointsChecked` and `framesAdvanced`) in
   `checks.input_replay`; the committed report summary remains
   `{ total: 4, pass: 2, fail: 0, warn: 2 }`.
5. `performance_regression { "action": "save_baseline", "name": "orbit-scoop", "frames": 120, "warmupFrames": 2, "metrics": ["frameBudget", "profile"] }`
   writes `benchmarks/orbit-scoop.json` and the pinned PRG; compare with the
   same workload/`baseline: "orbit-scoop"` returns `ok: true`,
   `regressions: []` with the documented warnings (geometry budget does not
   model VIC-II DMA; per-frame profile rows are capped at 32; profile
   attribution is function-context and out-of-range contexts may be unmapped).
   Copy both committed benchmark files into a fresh artifact root's
   `benchmarks/` to verify the committed copy.
6. `test_report { "action": "start", "name": "orbit-scoop-v4-sample", "title": "Orbit Scoop sample workflow" }`
   (the sample harness child server also sets the internal
   `COMMODORE_MCP_SAMPLE_REPORT_RUN_ID=orbit-scoop-v4-sample` override so the
   run id is deterministic without changing the public schema), run the four
   checks above, then
   `test_report { "action": "finish", "includeImages": true, "exportPath": "reports/<runId>" }`
   → `summary: { total: 4, pass: 2, fail: 0, warn: 2 }` (`warn` counts the two
   results that carry warnings: the gameplay result's isolated startup-barrier
   and inline image-cap warnings, and the performance result's documented
   warnings), with self-contained JavaScript-free `report.html`, `report.json`
   and `assets/` screenshots.
   "0 failures" is not the same as "all checks passed without warnings": review
   the per-result warning lists before treating a report as clean.

`examples/sample-game/scripts/run-sample.mjs` performs the committed workflow
in a temporary project/artifact copy without modifying the sample (excluding
committed `reports/` and `build/`, passing the fixed sample run id to its child
server, and cleanly replacing `--out` via a staged sibling directory);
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
  `commodore-mcp` entry without `--force`, backs up the existing file to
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
  monitor. `r pc=<addr>` is sent by `hot_reload` when it applies a new entry
  label; if the text monitor is unavailable, `hot_reload` still writes the
  payload but sets `entryResolved: false`, leaves the PC unchanged and warns
  that the entry label could not be applied.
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
| `Client config at … already defines "commodore-mcp"`                                                               | The target already has a different MCP entry; pass `--force` to replace it after the automatic `.bak` backup, or merge it by hand.                                                                                                                                                                                                                                                                                               |
| `--write-client-config path must be absolute…` / `inside the project…` / `symlink` / `not valid JSON`                 | Pass an explicit absolute regular config file outside the project; fix invalid JSON or UTF-8 before retrying. Client config is never written unless this flag is used.                                                                                                                                                                                                                                                           |
| `Build failed: …` or `Smoke test failed: …`                                                                           | Fix the compiler diagnostic or VICE/toolchain/ROM issue; `--smoke` always stops its temporary VICE child and cleans its temp directory before returning. Build artifacts in `build/` remain from a successful build.                                                                                                                                                                                                             |
| `doctor` reports `vice`/`vice-version`/`roms`/`64tass`/`petcat` failures                                              | Follow the check's remediation: install the pinned toolchain (`toolchain install` or `init`) including the machine-specific VICE binary (`x64sc`, `x128`, `xvic`, `xpet` or `xplus4`), pass `--toolchain <dir>`, or set `COMMODORE_MCP_TOOLCHAIN`/`COMMODORE_MCP_*_PATH`; `doctor` never downloads tools or ROMs implicitly.                                                                                               |
| `doctor --smoke` fails on `smoke-build` or `smoke-handshake`                                                          | Fix the compiler diagnostic or headless VICE/ROM/binary-monitor issue and re-run `doctor --smoke`; staged compiler process groups, temporary staging, probe files, isolated VICE HOME/XDG trees and timers are cleaned up in `finally`, on timeout and on signals. Staging excludes `.git`/`build`/`node_modules` only at the project root and skips all symlinks at every level, so verify symlinked-include projects manually. |
| `Version consistency check failed` from `doctor`                                                                      | Run `node scripts/sync-version.mjs --write` (or `npm run version:write`) and rebuild/reinstall so the MCP package's `VERSION`, `version.ts` and package metadata agree. A user project's own `VERSION` file is not MCP metadata.                                                                                                                                                                                                 |
| `Artifact root … is inside the project directory` / `not writable`                                                    | Pass a writable `--artifact-dir` outside the project (or omit it for the default cache) and fix directory permissions. Doctor uses a temporary probe file that it removes before returning and removes newly created empty directories only.                                                                                                                                                                                     |
| `Toolchain download connectivity check failed` from `doctor --check-download`                                         | Check network/proxy access to the pinned toolchain release and retry; the check only fetches `.sha256` metadata for reachability/format and does not download or hash-verify the archive. Default `doctor` runs never use the network.                                                                                                                                                                                           |
| `Toolchain install is only supported on Linux and macOS.`                                                             | Windows is out of scope in 4.0.2. Use `--toolchain` or `PATH`.                                                                                                                                                                                                                                                                                                                                                                   |
| `Toolchain archive checksum does not match the published sha256.`                                                     | Download was corrupted or the release asset changed. Delete the archive and retry.                                                                                                                                                                                                                                                                                                                                               |
| `Toolchain release has no … asset`                                                                                    | The release lacks an archive for your platform/arch. Check `gh release view toolchain-v3.9 -R oj777777/Commodore-MCP`.                                                                                                                                                                                                                                                                                                           |
| `The serve command requires --project <dir>.`                                                                         | `--project` is mandatory for `serve`; add it to the client configuration.                                                                                                                                                                                                                                                                                                                                                        |
| `No project is open. Call project_open first.`                                                                        | The process has no active project; call `project_open` with an absolute path.                                                                                                                                                                                                                                                                                                                                                    |
| `No source file found; expected main.asm, main.bas or a single .asm/.bas file.`                                       | Add `main.asm`/`main.bas`, add a single nested source, or pass `--entry` (multiple sources are listed in the error).                                                                                                                                                                                                                                                                                                              |
| `entry: …` build error or warning                                                                                      | Explicit `runEntry`/`.bas`/PRG errors fail the build; malformed/unsupported/out-of-payload BASIC `SYS` stubs and first-label fallback only warn. Fix `runEntry`, the BASIC stub, or configure `runEntry`; see `docs/entry-point-resolution.md`.                                                                                                                                                                                    |
| `No VICE session is running. Call run first.`                                                                         | `registers`, memory, disassembly, screenshots, `type_text`, `hot_reload` and `sid_audio_record` need a session.                                                                                                                                                                                                                                                                                                                  |
| `The emulator is not stopped.`                                                                                        | `run_until` and `step` need a halted CPU; wait for a breakpoint or call `stop` then `start`.                                                                                                                                                                                                                                                                                                                                     |
| `Tool "…" needs the … permission; start the server with …`                                                            | Grant the named permission (`--emulator-control` or `--agent`, `--full` or `--agent`, or `--project-write`). Remember `--read-only` last resets earlier flags and `--agent` never grants project write.                                                                                                                                                                                                                          |
| `Project export requires the write permission; start the server with --project-write.`                                | Exporting a snapshot or WAV into the project needs `--project-write` (or `--full`); artifact-cache writes do not.                                                                                                                                                                                                                                                                                                                |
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
- The `visual_regression` tool (registered in 4.0.0, never batch-allowlisted)
  works on the live primary VIC-II screen only:
  `compare`/`approve` capture the current running session (no isolated temp
  run, no old-build baseline execution) and `compare` has no existing-screenshot
  input; see §9.20. Baseline `createdWithBuild` is provenance only, and
  `createdWithBuild` is informational until performance baselines add their own
  build pins.
- The `performance_regression` tool (registered in 4.0.0, never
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
  `allowViceVersionMismatch` is true, and VICE 3.9's profile flat rows are
  `vice-function-context` call contexts with function IDs only symbol-attributed
  when the reported address lies inside the verified PRG payload
  (JSR-called routines); out-of-range contexts are reported as unresolved
  `contextRows` with warnings. Profile self-cycle totals and per-frame
  frame-budget work cycles/overrun counts can vary slightly between otherwise
  identical fresh boots at instruction-granular VICE 3.9 stops (especially for
  polling markers near a budget), while complete-frame `totalCycles` is
  deterministic; use a phase-stable marker or an explicit
  `maxOverrunFramesDelta` tolerance (for example `1`) for identical-build
  comparisons. See §9.21.
- The `gameplay_test` tool (registered in 4.0.0, never batch-allowlisted)
  defaults to fresh isolated temporary VICE and never calls other MCP tools
  recursively. Keyboard steps are skipped explicitly on the
  VICE 3.9 backend (no verified matrix capability), budget measures advance
  their own requested frame windows via the shared frame-budget primitive, SID
  measures sample frame-boundary register latches only, and failure evidence is
  bounded (10 failures, 128 KiB/16 memory dump ranges, 64 dump files, 4 inline
  images). See §9.23.
- The `test_report` tool (registered in 4.0.0, never batch-allowlisted) keeps
  active runs in session memory only; a server stop before `finish` leaves no
  partial report. HTML reports are self-contained and
  never render external links; images over `maxArtifactBytes` or with
  `includeImages:false` are omitted from inline embedding with warnings and
  artifact path references. Retention pruning applies only to recognized
  `test_report` bundles under `reports/` on finish/generate (latest 20 and 30
  days by default); other artifact kinds and pins are untouched. See §9.22.
- No matrix-level keyboard input: `type_text` uses VICE `KEYBOARD_FEED`, which
  fills only the KERNAL keyboard buffer after the program's IRQ scanner
  consumes it; it cannot inject raw CIA matrix scan codes or drive
  matrix-scanning programs. The `keyboard_matrix` capability tool (registered
  in 4.0.0, never batch-allowlisted) returns `{supported: false, machine,
reason}` on VICE 3.9 instead of faking input; the reason records that no
  verified public matrix injection exists and that `JOYPORT_SET` device 37
  corrupts shared CIA lines rather than emulating keys (never mapped as
  keyboard input); see §9.19 and the bundled spike report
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
  without guessing. Active mode measures union-of-matched-interval cycles
  (including VIC DMA stalls inside marked intervals; idle is unmarked time,
  not proof of CPU idle) with strict/tolerant anomaly handling, explicit
  1–8 totals and optional subsystem inclusive/exclusive budgets, 64 unique
  resolved checkpoint specs (per-byte `memoryWrite` expansion) and 250,000
  marker events caps, and an opt-in static-register VIC DMA estimate that is
  labeled as an estimate, never affects pass, and degrades with a warning when
  unavailable. Active `timeoutMs` is 1000–300000 ms with derived
  `min(120000, max(10000, 2 * expectedEmulatedMs + 10000))`; period remains
  the default with byte-compatible successful results. The optional
  `includeWorstTrace` is a best-effort `chis` snapshot captured after the
  final frame (not at the worst frame; active worst frame is highest
  `activeCycles`, tie earliest), and the 120 s default wall cap plus 10 s
  cleanup grace bound both primary and isolated runs.
