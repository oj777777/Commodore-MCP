<!-- SPDX-License-Identifier: GPL-3.0-or-later -->

# commodore-studio-mcp

A headless [Model Context Protocol](https://modelcontextprotocol.io) server for
Commodore Studio. It lets an MCP client write 6502 or BASIC, build a project,
run it in VICE and debug it — without opening the desktop application. It speaks
newline-delimited JSON-RPC over stdio and is generated from the Commodore Studio
repository; do not edit this package by hand.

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
| `--read-only` | Reset to read only (the default). |
| `--project-write` | `file_write` inside the project. |
| `--emulator-control` | Build, start, stop, step and type into VICE. |
| `--full` | Read, write, emulator control and emulator memory writes. |

Other useful flags: `--entry <file>` picks the source to build, `--machine`
overrides the project machine (`c64`, `c128`, `vic20`, `pet`, `plus4`),
`--headless` hides the emulator window on Linux and macOS, and `--verbose`
writes diagnostics to stderr. Protocol frames stay on stdout.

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

`project_open`, `project_list`, `file_read`, `file_write`, `search_docs`,
`build`, `run`, `start`, `stop`, `breakpoint`, `run_until`, `step`,
`registers`, `memory_read`, `memory_write`, `disassemble`, `screenshot`,
`screen_text` and `type_text`. Tools that need a permission are neither
advertised nor callable without it.

## Development

```bash
npm run build   # tsc -p tsconfig.json
npm test        # vitest run
npm run verify  # build && test
```
