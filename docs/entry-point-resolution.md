<!-- SPDX-License-Identifier: GPL-3.0-or-later -->

# Entry-point resolution, config and legacy builds

Commodore MCP resolves one build entry point per build and records it in
`BuildIdentity.entryAddress`. This document describes the shared resolution
order, the optional `commodore-studio.json` fields, path confinement, BASIC
startup detection, warnings versus failures, and compatibility with old builds.

## Resolution order

Every surface (init, doctor, `serve`, build/run/start/debug, hot reload,
`project_analyze` and isolated analysis tools) uses the same resolution order:

1. **Explicit numeric `runEntry.address`** from `commodore-studio.json`.
   Must be an integer `0..65535` inside the loaded PRG payload.
2. **Explicit `runEntry.label`**. Must exist in the generated labels and
   resolve to an address inside the loaded PRG payload (exact assembler case).
3. **Conventional `main` label**, preserving existing behavior. If `main` is
   outside the loaded payload it is still used, with an actionable warning.
4. **C64 BASIC `SYS` startup stub** parsed from the compiled PRG bytes when no
   explicit entry or `main` label applies.
5. **First emitted label**, preserving legacy behavior. This emits an
   actionable warning explaining that no explicit entry, `main` or valid BASIC
   `SYS` stub was found and advising configuration of `runEntry`. It also warns
   when the selected address is outside the loaded payload.
6. **No entry**: standard BASIC `RUN`/autostart (`address: null`,
   `source: "autostart"`).

Source-file precedence is separate from entry-address precedence:

1. request-level source (where an API supports it),
2. CLI `--entry <file>`,
3. persisted `entryFile` in `commodore-studio.json`,
4. deterministic automatic discovery: `main.asm`, then `main.bas`, then the
   single `.asm`/`.bas` file under the bounded recursive project scan (depth 4,
   generated/cache directories excluded, sorted project-relative POSIX names).

A missing or invalid persisted `entryFile` is an error only when config is the
selected source; a higher-precedence CLI/request override may use another source
and ignore a missing or filesystem-invalid configured path. Lexically or
schema-invalid config always fails loading.

## Config schema

`commodore-studio.json` keeps `schemaVersion: 1` and remains non-strict for
unknown **top-level** keys on read. New optional fields:

```json
{
  "schemaVersion": 1,
  "name": "my-game",
  "machine": "c64",
  "toolchain": "64tass",
  "entryFile": "src/game.asm",
  "runEntry": { "kind": "label", "label": "gameEntry" }
}
```

or

```json
"runEntry": { "kind": "address", "address": 2061 }
```

- `entryFile` is a normalized project-relative POSIX path with `.asm` or `.bas`
  extension (case-insensitive), no leading slash, no Windows drive/backslashes,
  no NUL and no empty, `.` or `..` segments. It is persisted by `init`.
- `runEntry` is a strict discriminated union: label (non-empty, no ASCII
  controls/NUL, not whitespace-only) or integer address `0..65535`; unknown
  keys, both fields together and malformed types are rejected.
- `.bas` `entryFile` combined with `runEntry` is rejected at schema/load time
  and again at runtime when a CLI override or auto-discovery selects a `.bas`
  source while `runEntry` is in effect. BASIC sources always use standard
  RUN/autostart.
- `testing` remains strict; unknown top-level keys are preserved by non-force
  `init` rewrites. `init --force` is the destructive reset that ignores the
  existing config selection and clears `entryFile`, `runEntry`, `aiModel`,
  `testing` and unknown keys.

`--entry` accepts a project-relative path or an absolute path whose canonical
target is inside the project; absolute paths outside the project, traversal
(`..`), backslashes/Windows forms and symlinks below the canonical project root
are rejected. A symlinked project root and symlinked system ancestors are
allowed. Persisted `entryFile` is always project-relative POSIX.

## C64 BASIC `SYS` startup detection

Only compiled PRGs on `c64` with load address `$0801` are inspected. The parser
is bounded and never byte-scans:

- Non-C64, wrong load address and empty payload are silently `not-applicable`.
- Normal machine-code PRGs whose first-line content after the line number is not
  `$9E` are `not-applicable` with no warning.
- A first-line `$9E` token starts strict validation: valid line number
  `0..63999`, valid next-line pointer, decimal target (`10 SYS 2061`,
  `10 SYS2061` and spaced forms; no leading zeros except `0`, signs,
  expressions, colons, extra statements or additional BASIC lines), and a
  `$0000` end marker.
- Bytes after the `$0000` end marker are opaque machine code/data and are
  accepted unparsed; the end marker need not be the final payload byte.
- A valid decimal target must lie inside the loaded payload. `>65535`, leading
  zeros, missing digits, truncation and malformed pointers are `malformed`;
  expression/extra-statement and additional-line forms are `unsupported`; a
  valid target outside the payload is `out-of-payload`.

A malformed, unsupported or out-of-payload BASIC stub is **not** a build
failure: it emits an actionable warning and falls through to `main`/first-label
fallback. Explicit `runEntry` errors (missing label, invalid address, address
outside payload, `.bas`+`runEntry`, unreadable PRG) are always build errors
(`ok: false`) and never silently fall back.

## Warnings versus failures

- `BuildResult.resolvedEntry.warnings` and `BuildResult.problems` carry the same
  warning messages once (problems prefix each with `entry:`).
- `resolvedEntry` is additive, non-hashed metadata; it is never stored inside
  `BuildIdentity` manifests and does not change
  `BuildIdentity.schemaVersion`, `BuildIdFields`, `prgSha256` or
  `labelsSha256`.
- The same PRG bytes, labels, entry file, machine, toolchain and effective
  `entryAddress` produce the same `buildId` whether resolved through an
  explicit label, explicit address, `main` or BASIC `SYS`. A different
  effective address changes `buildId`.
- Existing manifests with an old `entryAddress` remain authoritative and
  readable with no legacy warning. Old manifests without `entryAddress` keep
  the legacy `main`/first-label fallback and now emit an actionable warning
  advising `runEntry` configuration and a rebuild.
- Rebuild old projects if you want deterministic entry metadata recorded; no
  stored artifacts are rewritten or invalidated automatically.
