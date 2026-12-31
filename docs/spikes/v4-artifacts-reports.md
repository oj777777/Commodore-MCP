<!-- SPDX-License-Identifier: GPL-3.0-or-later -->

# v4 artifacts, reports, project walker, CLI/client and cancellation spike

Date: 2026-12-29. Host: Linux x64, Node v22.23.4. Monorepo baseline
`b3dc69e9f780bc1b52392e1f3f8631ef22e77e04`; existing built standalone output
at `/home/adminnna/Documents/commodore-mcp` HEAD `341caac`, `VERSION` and
`package.json` `3.0.0`, untouched (`?? docs/ROADMAP_V4.md` only).

This spike records probe observations and fixes from `docs/ROADMAP_V4.md` §0.7,
§0.8, §2.2, §2.3, §2.4, §2.5, §5.2.3, §5.4.1, §5.4.5, §5.4.6, §6.3.2,
§6.3.3, §8.2, §8.3, §8.4.2, §8.4.3, §9.2, §9.3, §10.1, §10.2, §10.3 and
§10.4. Public contracts remain fixed by the roadmap; this document records
probe observations, observed v3 gaps, limits and fixed GO/NO-GO rulings. All
fixtures are portable (`tests/fixtures/v4/report-manifests.json`,
`artifact-paths.json`, `cli-client-contract.json`) and independent of the
external PAC-MAN repository. Temporary probes ran only under `/tmp/opencode`
and were deleted in `finally` (`cleaned: true`); workspace logs are gitignored.

## 1. Filesystem and artifact path probes

Existing built standalone compiled `ArtifactStore` was required from
`/home/adminnna/Documents/commodore-mcp/dist/core/main/vice/artifacts.js`
(generated from `src/main/vice/artifacts.ts`) so no source was modified.

```text
node /tmp/opencode/task4-probes/paths.mjs
# temp dir: mkdtempSync('/tmp/opencode/task4-probe-')
# fs: mkdir, symlinkSync, mkfifo, writeFileSync, lstatSync, realpath mechanics
```

Observed v3 behavior (current implementation):

| Vector                                                  | v3 observation                                                                        |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| cache relative `frames/shot.png`                        | **accept** `<cache>/frames/shot.png`                                                  |
| cache absolute inside root                              | **accept** `<cache>/frames/shot.png`                                                  |
| project relative `reports/run-1/report.json` with write | **accept** `<project>/reports/run-1/report.json`                                      |
| cache/project `../` traversal                           | **reject** `... is outside the artifact root.` / `... outside the project directory.` |
| cache/project absolute outside                          | **reject** outside root/project                                                       |
| cache/project NUL `bad<U+0000>.png` / `.json`           | **reject** `Artifact path must not contain NUL bytes.`                                |
| cache `.git/config`                                     | **accept** flattened to `frames/config` (gap: `.git` segment not rejected)            |
| project `.git/config`                                   | **accept** `<project>/.git/config` (gap)                                              |
| final symlink to outside target                         | **reject** via realpath outside root/project                                          |
| final symlink to inside target (cache and project)      | **accept** (gap: final symlink must always be rejected)                               |
| ancestor symlink escaping root/project                  | **reject** via realpath outside root/project                                          |
| ancestor symlink inside root/project                    | **accept** (gap: symlink ancestor must always be rejected)                            |
| FIFO target at file path (cache and project)            | `resolveWrite` **accept**; `lstatSync().isFIFO() === true` (gap)                      |
| directory target at file path (cache and project)       | `resolveWrite` **accept**; `lstatSync().isDirectory() === true` (gap)                 |
| cache kind directory `frames` exists as regular file    | `ensureKind` throws `EEXIST` (`mkdir .../frames`) before writes                       |
| project file where a directory is expected              | **accept** lexical `<project>/file-as-dir/report.json` (gap)                          |

`lstat`/segment mechanics confirmed directly: `lstatFinalSymlink: true`,
`lstatFifoCache: true`, `lstatDirectoryTarget: true`, `lstatProjectFifo: true`,
`gitSegmentDetected: true`, `nulDetected: true`,
`realpathAncestorOutsideEscapes: true`, and all four symlink-ancestor probes
`true`.

Fixed v4 contract ruling (§5.4.1, §8.4.3, §5.2.3): `resolveWrite`/artifact
inspect/list/prune and project writes/export must reject NUL, traversal,
absolute-outside paths, any `.git` segment (never flatten it into a safe-looking
name), final symlinks, any symlink ancestor even when its realpath stays inside
the root, non-regular targets (FIFO, directory, device, socket), and
directory/file mismatches. Cache/project writes use temp files with mode
`0o600`, directories `0o700`; `mkdir`/parent checks run before any write; no
existing file is overwritten without explicit `overwrite:true`. Cache relative
and absolute-inside vectors remain allowed; project relative/nested vectors
remain allowed with dynamic `write` permission (`--project-write` preflight
before side effects; errors name `--project-write` only, §2.3). The full vector
list lives in `tests/fixtures/v4/artifact-paths.json`.

The fixture NUL vectors (`cache-reject-nul`, `project-reject-nul`) encode the
NUL as a single JSON `\u0000` escape so `JSON.parse` yields an actual U+0000
character in `vector.input` (not the literal six-character `\u0000` text). An
independent probe read the parsed fixture and passed each input to the
standalone v3 path validator:

```text
node /tmp/opencode/task4-probes/nul-vector-probe.mjs
# both vectors: parsedContainsNul=true, literalBackslashU0000=false,
# rejected=true, reasonIsNul=true,
# message="Artifact path must not contain NUL bytes."
```

Evidence: `.superpowers/sdd/2026-12-29-commodore-mcp-v4/task-4-nul-probe.json`;
the temp `/tmp/opencode/task4-nul-probe-*` directory was cleaned up
(`cleaned: true`). A path validator must reject the actual U+0000 byte by the
NUL rule, not incidentally as an outside/traversal or literal-name error.

**Ruling:** GO for F5 hardened writer with lstat/realpath/parent-chain checks
and explicit directory/file-type validation. NO-GO for the observed v3 gaps
(flattening `.git`, accepting inside-root symlinks, accepting FIFO/directory
targets, accepting file-where-directory).

## 2. Multi-file atomic export, rollback and TOCTOU probes

Same probe script also exercised Linux temp-stage/rename behavior in
`/tmp/opencode`:

```text
stage dir mode 700 -> rename stage to reports/run-1: stageExistsAfter=false,
targetExists=true, targetMode=700, fileMode=600, entries=["report.json"],
content={"ok":true}
direct rename over existing non-empty target dir: ENOTEMPTY
backup rename existing target -> .report.backup, stage -> target: target v2
rollback: target -> stage temp, backup -> target: restored {"ok":true},
backupExists=false, leftover temp followed by test cleanup
failed stage mkdir+write then rm: no failed-stage leftovers
```

TOCTOU observations:

- Final-path race: after preflight, replacing the final path with a symlink to
  an outside file and then renaming the temp file onto it replaced the symlink
  itself (`finalIsSymlink: false`, `finalContent: "new"`, outside target still
  `"outside-content"`). Rename does not follow the final symlink, but the file
  is still at the target path; preflight must reject existing final symlinks
  and avoid treating rename as a symlink-following escape.
- Ancestor swap race: replacing the verified parent directory with a symlink to
  an outside directory between preflight and write redirected the write outside
  (`wroteOutside: true`, `outsideContent: "escaped"`, real directory empty).
  Path-based checks alone cannot eliminate this TOCTOU window; the writer must
  revalidate the parent chain/realpath immediately before creating the temp
  file and before rename, create the temp in the verified target directory,
  and reject symlink ancestors at each stage. This is an implementation-safety
  observation for F5, not a new public contract.

Fixed multi-file export strategy (fixture `multiFileExport`): stage a temp
directory in the target parent (`0o700`), temp files `0o600` + atomic temp+
rename, then atomically rename the staged directory into place; for overwrite,
rename existing target to a same-filesystem backup, rename stage to target, and
restore backup on failure; clean temp/backup in `finally`. On failure no partial
target or orphan temp remains.

**Ruling:** GO for staged directory + atomic rename with backup rollback and
parent revalidation. NO-GO for writing report files directly into the target
directory or leaving temp/partial target files on failure. Section §8.3
per-kind exported file sets and §8.4.2 format-inference rules remain fixed by
the roadmap.

## 3. Project walker and pagination probes (620-file fixture)

Probed the existing bounded walker from standalone compiled
`dist/core/main/project/files.js` (generated from `src/main/project/files.ts`):

```text
node /tmp/opencode/task4-probes/walker.mjs
# fixture: 620 visible regular files = a.txt, a/x.txt, 618 f000..f617.txt
# plus node_modules/.git/build/out, .env, .hidden/, depth 4 ok.asm,
# depth 5 too-deep.asm, linked file symlink and linked directory symlink
```

Observed current behavior:

```text
MAX_PROJECT_FILES = 500
MAX_PROJECT_DEPTH = 4
skippedDirs = ["node_modules", ".git", "build", "out"]
filesLength = 500
firstFive = ["a/x.txt","a.txt","d1/d2/d3/d4/ok.asm","f000.txt","f001.txt"]
lastFive  = ["f492.txt","f493.txt","f494.txt","f495.txt","f496.txt"]
containsF497=false, containsF498=false
containsSkipped=false, containsSymlink=false
containsDepth4=true, containsDepth5=false
```

The bounded walker stops at `MAX_PROJECT_FILES` 500 (no total/offset/cursor or
filter metadata), skips fixed dirs/dotfiles/dot-directories/symlinks, and orders
per-directory depth-first by entry name, which is not global lexical order:
`a/x.txt` precedes `a.txt` in the current output, whereas global lexical order
of project-relative POSIX paths is `a.txt` then `a/x.txt` (`.` U+002E sorts
before `/` U+002F). Keep this bounded walker for `project://tree`, `resolveEntry`
and `project_analyze`.

Fixed v4 paginated walker ruling (§8.2): separate `collectProjectFilesPage`
with `limit` 1..500 default 500, `offset` ≥0 default 0 mutually exclusive with
`cursor`, `cursor` opaque base64url JSON `{v:1, afterPath, filtersHash}`
(exclusive afterPath), `path` project-relative directory prefix, `extensions`
normalized sorted lowercase with leading dot, `exclude` sorted, `maxDepth`
1..32 default 4. `filtersHash` is full lowercase SHA-256 hex of canonical JSON
with sorted keys/no whitespace of `{path, extensions, exclude, maxDepth}`;
mismatch/tampered cursor is an actionable error. Results use **global lexical
order** (UTF-8 code point ascending on project-relative POSIX paths, tie broken
by full path), fixed skipped dirs `['node_modules','.git','build','out']`,
always skip dotfiles/dot-directories and symlinks, cap scan at
`MAX_PROJECT_SCAN_ENTRIES=100000` with an actionable cap error (silent
truncation forbidden), and return exact metadata `{entries,total,offset,limit,
returned,hasMore,truncated,nextOffset,nextCursor,effective,warnings}`. The
620-file fixture proves the current cap/order behavior and the need for
pagination; fixed contract tests in F8/§8.2 will cover pages with no gaps or
duplicates, cursor/filter binding, legacy entries shape and >100k scan cap.

**Ruling:** GO for paginated walker metadata/cursor/global lexical order; NO-GO
for reusing the 500-file bounded walker as a paginated tool or treating
depth-first per-directory order as global lexical order.

## 4. Report bundles, legacy status mapping, malformed cases and hash rule

Fixed registry and layout (§2.2, §2.5, §5.4.5): flat bundle
`reports/<runId>/report.json` with optional `progress.json`,
`progress.jsonl`, `assets/**`; asset binaries live under `assets/`; `runId`
matches `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`; `reportName` is the complete
`runId` with existing-directory conflict, otherwise
`<tool>-<UTC timestamp>-<random>`. Exactly six report kinds:
`test_report`, `gameplay_test`, `run_frames`, `snapshot_fork`, `sid_compare`,
`sprite_mux_check`. New manifests contain all 14 core fields
`schemaVersion` (1), `kind`, `tool`, `runId`, `title` (≤200 chars), `createdAt`
(ISO-8601 UTC), `serverVersion`, `build` (object or null), `machine` (string
or null), `videoStandard` (`PAL`|`NTSC`|null), `status`
(`completed`|`failed`|`timeout`|`cancelled`), `ok`, `summary` (object with
compact results; `sid_compare`/`sprite_mux_check` `summary.decision` carries
`PASS`/`FAIL`/`INCONCLUSIVE` or `GO`/`NO-GO`/`INCONCLUSIVE`), `warnings`
(string[]) plus owning-section kind payload fields:
`test_report` adds `results` and `artifacts` (`html`/`json`/`assetsDir` under
`reports/<runId>/`); `gameplay_test` adds `target`, `scenario`, `evidence`
(screenshots/diffs/traces/memoryDumps arrays), `framesAdvanced`,
`hostDurationMs` and `imagesOmitted`; `run_frames` adds compact `payload` and
`evidence` refs; `snapshot_fork` adds compact `payload` with `trials` rows and
`evidence` refs; `sid_compare` adds compact compare-result `payload` and
`evidence` refs; `sprite_mux_check` adds compact result `payload` and
`evidence` refs. `PASS`/`GO` maps to `completed, ok:true`;
`FAIL`/`NO-GO`/`INCONCLUSIVE` maps to `completed, ok:false`; runtime error to
`failed`; deadline to `timeout`; cancellation to `cancelled`. Artifact kinds
remain exactly the eight listed in §2.2 with no `runs` kind.

Legacy classification (§2.2, §8.3): no-`kind` schema-valid test_report shape is
classified `test_report`; no-`kind` `tool:'gameplay_test'` with scenario/
evidence shape is classified `gameplay_test`; legacy status mapping is
`passed` → `completed` (`ok:true`), `failed`/`error` → `failed` (`ok:false`),
`cancelled` → `cancelled`, `timeout` → `timeout`; missing legacy status maps to
passed semantics only when `ok:true`, otherwise `failed` (`ok:false`). Any
other file/manifest produces an explicit malformed warning with path and reason
(never a crash and never a guessed kind). Only recognized `test_report` bundles
are retention-prunable; gameplay/run_frames/snapshot_fork/sid_compare/
sprite_mux_check bundles and assets remain protected.

Fixture `tests/fixtures/v4/report-manifests.json` contains all six new kind
examples with their owning-section payloads, legacy fixtures explicitly marked
by `shapeProvenance`, and malformed cases (`malformed-invalid-json`,
`malformed-unknown-kind` with `kind:"runs"`, `malformed-invalid-status` with
explicit kind + legacy status, `malformed-title-too-long` 201+ chars,
`malformed-unsafe-run-id` `../escape`, `malformed-missing-summary`). Malformed
warning strings pin the `path: reason` shape.

Legacy fixture provenance is split deliberately:

- **Real v3 writer shapes** (`shapeProvenance:"v3-writer"`):
  `legacy-test_report-v3-writer` follows the actual v3 TestReportManifest
  writer shape (no `kind`, no top-level `status` or `ok`, `results`/`summary`/
  `artifacts`, artifact paths `reports/<runId>/report.html|report.json|assets`);
  because it has no top-level `ok:true`, missing status maps to
  `failed, ok:false` per §2.2. Actual v3 gameplay writer shapes
  `legacy-gameplay-v3-writer-pass` and `legacy-gameplay-v3-writer-fail` include
  `target`, `framesAdvanced`, `hostDurationMs`, `imagesOmitted`,
  `reportPath`/`reportCachePath`, `scenario`, `evidence`, and have no `title`,
  `status` or `summary`; missing status maps by their `ok` value (`true` →
  `completed, ok:true`; `false` → `failed, ok:false`).
- **Synthetic mapping fixtures**: these synthetic legacy mapping fixtures
  (`shapeProvenance:"synthetic-legacy-mapping"`) include `legacy-test_report-*`
  status cases for `passed`/`failed`/`error`/
  `cancelled`/`timeout` plus missing-status `ok:true`/`ok:false` and
  `legacy-gameplay-passed` deliberately layer legacy status/ok fields on the
  writer basics to pin the §2.2 mapping table; they are not claimed to be
  byte-for-byte current v3 writer output.

All legacy shapes still classify as `test_report` or `gameplay_test` and never
guess another kind.

Fixture cross-field invariants (also pinned by tests):

- `new-sprite_mux_check` is PAL (`linesPerFrame=312`), `frames:60`,
  `sampleEveryLines:16`, so `samplesRequested = samplesCollected = 60 *
ceil(312/16) = 60 * 20 = 1200` with `missedStops:0`, `duplicateStops:0`.
  With `measurement.complete:false` (stale write trace
  `pointerTracking:'screen-base-changed'`, `writeTrace.complete:false`) under
  `policy:'observational'`, the decision is `INCONCLUSIVE`,
  `scope:'observational-only'`; fallback is `recommended:true`,
  `recommendation:'inspect-incomplete-measurement'` with applicable reasons in
  fixed order `['measurement-incomplete', 'write-trace-incomplete',
'pointer-tracking-stale', 'role-coverage-partial', 'observational-only']`.
  `perFrame` has 60 complete frame rows (frames 0..59, 20 samples each) and
  `bundleFiles` is `['report.json', 'assets/timeline.png']`, matching
  `payload.artifacts.timelinePng.path` and evidence refs.
- `new-snapshot_fork` models a per-trial timeout with `failFast:false`: trial
  `branch-0002` has `status:'timeout'`, `ok:false`,
  `error.kind:'timeout'`; summary counters are `total:2, completed:1,
passed:1, failed:0, skipped:0, timeout:1, cancelled:0`; top-level status is
  `completed` (per §6.3.3 per-trial timeout does not make top status timeout),
  top-level `ok:false` (not every trial is completed ok), warning names the
  existing trial `branch-0002`, and framesSummary totals match the two trials.
- `new-test_report` bundles only its referenced files (`report.json`,
  `report.html`; empty images/evidence refs), and `new-gameplay_test` bundles
  only `report.json` with empty evidence arrays; no unreferenced asset is
  listed. All new-kind top-level `evidence` refs (when present) map one-to-one
  to `bundleFiles` under `reports/<runId>/`.

Deterministic hash probe:

```text
node /tmp/opencode/task4-probes/hash.mjs
canonical JSON = UTF-8, object keys sorted by Unicode code point, no
insignificant whitespace; exclude at any depth: runId, createdAt, reportPath,
progressPath, exportPath, wallMs, elapsedMs, speedFactor, timeoutMs, timestamp
baseCanonical  = {"checksSummary":{"failures":[],"passed":true,"samples":1},"framesAdvanced":100,"framesRequested":100,"nested":{"stable":"value"},"ok":true,"schemaVersion":1,"status":"completed","tool":"run_frames","warnings":[]}
baseSha256     = 240051193de7922e3c797328402f87ad04e1094bc05051d290fa93a09bb44837
withVolatile   = 240051193de7922e3c797328402f87ad04e1094bc05051d290fa93a09bb44837
changedNonVolatile = 58dd3a3a39ef02a18146f01750b1bb2c132c381fd5368cde2547cbec969786b8
rawWithVolatileSha256 = 15038268f8253e5e49ce682a96393b1e4b0bebdabb6384616a9cad59cf3824b4
```

Volatile fields remain present in the persisted manifest but never affect the
deterministic hash; PNG hashes are SHA-256 over exact PNG bytes. The spike test
independently recomputes all four fixture SHA-256 values
(`baseSha256`, `withVolatileFieldsSha256`, `changedNonVolatileSha256`,
`rawWithVolatileSha256`) from the canonical JSON and exclusion set so they
cannot drift silently. **Ruling:** GO for canonical JSON + exact exclusion set
and SHA-256; NO-GO for hashing raw pretty-printed JSON or including volatile
fields.

## 5. Existing cancellation behavior probe

Existing tests/source first:

```text
npx vitest run src/mcp/server.test.ts -t "cancellation|dispose" --reporter=verbose
# 4 passed | 55 skipped (59): 3 cancellation tests + dispose test
#   aborts an in-flight call and reports Run cancelled after the tool resolves
#   keys cancellations by the exact JSON-RPC id type
#   ignores cancellations for unknown request ids
#   aborts in-flight calls, waits for them and disposes the session once
```

Source `src/mcp/server.ts` confirms: `notifications/cancelled` aborts the
matching controller keyed by exact id type; `enqueue()` serializes tool calls
on one promise chain; an aborted tool that resolves or throws returns
`errorContent(CANCELLED_MESSAGE)` where `CANCELLED_MESSAGE = 'Run cancelled.'`;
`dispose()` aborts every in-flight controller, awaits the queue chain and
disposes the session. The stdio server does not suppress or drop the response
for the aborted request.

Standalone probe (compiled `dist/mcp/server.js`, isolated temp project/HOME):

```text
node /tmp/opencode/task4-probes/cancel.mjs
eventsBeforeCleanup = ["tool1:start","tool1:aborted"]
response1IsError    = true
response1Content    = "Run cancelled."
response1JsonRpc    = "2.0", response1Id = 1
responseSuppressed  = false
eventsAfterQueue    = ["tool1:start","tool1:aborted","tool1:cleanup-complete","tool2:start"]
queueWaitedForCleanup = true
cancelReply         = null (notification gets no reply)
eventsAfterDispose  = [...,"tool2:start","session:dispose"]
```

**Ruling (fixed §2.4):** preserve the existing reply contract exactly: after
the aborted tool resolves/cleans up, return a normal JSON-RPC result with
`isError:true` and text `Run cancelled.` for that request; there is no response suppression; the serialized queue waits for cleanup before starting the next
queued tool; `dispose()` aborts all in-flight tools, awaits the queue chain and
disposes the session. F6 adds cooperative abort checks and bounded cleanup
inside long tools without changing this server reply, and direct fake contexts
with a pre-aborted signal may return structured `status:'cancelled'` where the
tool contract defines one.

## 6. CLI and MCP client contract probe

Existing built standalone output at `/home/adminnna/Documents/commodore-mcp`
was probed without modifying it (standalone HEAD `341caac`, only
`?? docs/ROADMAP_V4.md`; `VERSION`/`package.json` `3.0.0`):

```text
node /home/adminnna/Documents/commodore-mcp/dist/main.js --version
# stdout: 3.0.0   exit 0   stderr empty
# shorthand documented contract: node dist/main.js --version

node /home/adminnna/Documents/commodore-mcp/dist/main.js --help
# exit 0, 89 lines; contains --project, --entry, --toolchain, --machine,
# --headless, --windowed, --verbose, --read-only, --project-write, --agent,
# --artifact-dir, --emulator-control, --full, --help, --version

node /home/adminnna/Documents/commodore-mcp/dist/main.js serve
# exit 1, stderr: The serve command requires --project <dir>.

node /home/adminnna/Documents/commodore-mcp/dist/main.js --bogus
# exit 1, stderr: Unknown option "--bogus"; run --help for the supported flags.
```

Observed permission help lines:

```text
--read-only           Reset permissions to read only; clears earlier permission flags (the default).
--project-write       Allow file_write and project exports of snapshots and audio.
--emulator-control    Allow emulator control tools (run, input, capture, snapshots, cpu_profile and frame control).
--agent               Enable emulator control and emulator writes (not project writes).
--full                Allow read, write, emulator-control and emulator-write.
```

MCP probe script:

```text
node /tmp/opencode/task4-probes/cli.mjs
# spawns node /home/adminnna/Documents/commodore-mcp/dist/mcp/main.js
#   --project <temp project> <profile flags> with isolated HOME/XDG under
#   /tmp/opencode; sends initialize (protocolVersion 2025-06-18),
#   notifications/initialized, tools/list, exit.
```

Observed `initialize`:

```text
protocolVersion = "2025-06-18"
capabilities = {"tools":{"listChanged":false},"resources":{"subscribe":false,"listChanged":false}}
serverInfo = {"name":"commodore-studio","version":"3.0.0"}
instructions = "Build, run and debug Commodore 64, C128, VIC-20, PET and Plus4 projects with Commodore Studio."
```

Observed `tools/list`: each tool projects exactly `name`, `description`,
`inputSchema` (no `permission`/`parse`/`execute`); max description length 196
(≤200); unique names; fixture records help line count 89, max description 196,
six primary profiles and both combination probes in
`observed.toolsList.byProfile`; counts:

```text
default (no flags):              27  (includes project_list, screenshot; excludes file_write, run)
--read-only:                     27  (same as default; clears earlier flags)
--project-write:                 28  (adds file_write; still excludes run)
--emulator-control:              50  (adds run/gameplay_test; excludes file_write)
--agent:                         54  (adds emulator-write; still excludes file_write)
--full:                          55  (all registry tools, unique)
--full --read-only probe:        27  (read-only resets earlier flags)
--agent --project-write probe:   55  (agent + project-write combine)
```

**Fixed ruling:** **no CLI/client protocol contract change in v4** beyond
Task 36/37 version and tool surface plus documented flags. The newline-delimited
JSON-RPC stdio protocol, CLI commands, help/version behavior, initialize/
tools/list result shapes, permission flag names/semantics and permission
filtering stay unchanged. Task 36 (`§10.1`) wires all seven new tools so
`tools/list --full` grows from 55 to 62 tools while version remains `3.0.0`
(adding `artifact`, `memory_checksum`, `memory_compare`, `run_frames`,
`sid_compare`, `snapshot_fork`, `sprite_mux_check`; `BATCH_ALLOWLIST` 26 → 28
adding `memory_checksum`/`memory_compare`). Task 37 (`§10.4`) bumps the MCP
product version from `3.0.0` to `4.0.0` in `src/mcp/MCP_VERSION`, standalone
`VERSION`/`package.json`/`package-lock.json`, `initialize` `serverInfo.version`
and CLI `--version`, plus version-dependent fixtures/docs. Documented flags
remain `--project`, `--entry`, `--toolchain`, `--machine`, `--headless`,
`--windowed`, `--verbose`, `--read-only`, `--project-write`, `--agent`,
`--artifact-dir`, `--emulator-control`, `--full`; manual/docs table updates
(§10.3) do not add a CLI protocol surface. Cancellation reply `Run cancelled.`
is preserved. `tests/fixtures/v4/cli-client-contract.json` records all observed
values (including `--full --read-only` and `--agent --project-write`
combination probes in `byProfile`, `help.lineCount` and
`toolsList.maxDescriptionLength`) and the ruling.

## 7. Rulings and limits summary

- Hardened path validation: **GO** for F5 lstat/realpath/segment/type checks
  and staged atomic export; **NO-GO** for v3 gaps (`.git` flattening, inside
  final/ancestor symlinks, FIFO/directory targets, file-where-directory).
- Atomic multi-file export: **GO** for temp directory `0o700` + files `0o600` +
  atomic rename + backup rollback + parent revalidation; **NO-GO** for partial
  target or leftover temp on failure. Ancestor-swap TOCTOU observed; writer
  must revalidate at each stage and document residual path-race limits.
- Project pagination: **GO** for §8.2 paginated walker with offset/cursor,
  `filtersHash`, global lexical order, fixed skipped dirs/dot/symlink skipping
  and 100000 scan cap; **NO-GO** for changing the bounded walker semantics.
- Reports: **GO** for six-kind registry, §2.2 core fields, legacy status
  mapping, malformed path/reason warnings and deterministic canonical hash
  exclusions; **NO-GO** for guessing kinds or pruning protected bundles.
- Cancellation: **GO** for preserving exact `Run cancelled.` after cleanup,
  queue waiting for cleanup and `dispose()` aborting all; **NO-GO** for
  response suppression or changing the reply contract.
- CLI/client: **GO** for no CLI/client protocol contract change in v4 beyond
  Task 36/37 tool surface 55→62 and version 3.0.0→4.0.0 plus documented flags;
  **NO-GO** for adding a new CLI/client protocol in Phase 0.

Limits: probes are POSIX/Linux only (Windows mode bits/symlink behavior remain
guarded by existing portability conventions); no real VICE was needed for this
spike; filesystem TOCTOU observations are race reproductions in `/tmp/opencode`
and not claims of a kernel-atomic portable API. The probe temp directories were
cleaned up (`cleaned: true`); the workspace-only probe JSON/log files are
gitignored and not committed.
