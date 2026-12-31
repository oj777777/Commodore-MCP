# Commodore MCP — v4.0 Reliability, Scale & Game-Workbench Roadmap

> Status: historical implementation roadmap (implemented in 4.0.0); contracts below are kept for audit.
> Revision: 3 (2026-12-29) — resolved every technical, coverage and plan-readiness finding.
> Target release: **4.0.0** (single release train; all phases below ship in it)
> Baseline: Commodore MCP **3.0.0**, 55 tools, CI green
> Current user documentation: [`MANUAL.md`](../MANUAL.md), [`migration-v4.md`](migration-v4.md), [`verification.md`](verification.md)
> Sources (historical planning inputs, not shipped files):
>
> - `MCP_UPDATE_PACK.md`
> - `MCP_ISSUES.md` (MCP-001..MCP-019)
> - `MCP_ENHANCEMENTS.md` (ENH-001..ENH-007)

Source SHA-256:

| Source | SHA-256 |
|---|---|
| `MCP_UPDATE_PACK.md` | `d487401a8d5d02550f10eb05869a6395d45bdca9c1890733cfaaefd45fe91636` |
| `MCP_ISSUES.md` | `0a2f87048a3d094a89b26db76135e4d4adc8f3df2aef1cd353983ff55ba386be` |
| `MCP_ENHANCEMENTS.md` | `4eb2a0775238c6b2df63cb89e25604577722d1c83c3b8158314153540ac85913` |

Baseline repository:

| Repo | Head at roadmap time | Notes |
|---|---|---|
| Standalone `commodore-mcp` | `341caac` | historical baseline; root `VERSION` = `3.0.0` |

This roadmap changes no code. The standalone `commodore-mcp` repository is the
canonical source of truth for this project.

---

## 1. Audit findings and scope

Eight parallel read-only research tracks audited the 3.0.0 source and probed
VICE 3.9. Every issue in the pack was confirmed. Adjacent defects discovered
during the audit are folded into v4 because they share code paths:

| Adjacent defect | Evidence | Workstream |
|---|---|---|
| `gameplay_test` has a duplicate `decodeScreenCodes` in `gameplay.ts` (fixed 40×25, trims trailing spaces per row); `debug.ts` `screen_text` uses static `SCREEN_BASES`/`screenCodeToChar` with a different glyph map and no trimming; `state/vic.ts` exports only `decodeVicState` (returns `ecm/bmm/mcm/den/rsel`; CSEL must be mapped from `$d016`) | `gameplay.ts` vs `debug.ts` vs `state/vic.ts` | Extract one shared screen decoder + glyph map; extend `decodeVicState` with CSEL mapping (§5.2.1) |
| C128 screenshots are 384×272 while metadata/capture assumes 320×200; non-VIC machines return native dimensions labeled 320×200; `decodeDisplay` PAL crop is off by one line | VICE `DISPLAY_GET` probes | Display geometry and crop-mode contract (§5.2.2) |
| `cpu_profile` false attribution from VICE `profile flat` function-context rows (`$FCE2` RESET context) | VICE profiler probe | Range-limit immediately; chis-based default (§5.3.1, §6.1.1) |
| `raster_heatmap` claims `cycleAccurate` while dropping boundary-spanning instruction cycles (up to 7 per bucket) | instruction-start sampling analysis | Honest accounting and coverage metadata (§6.1.2) |
| `sprite_conflicts` ignores video standard in sprite window geometry | source/probe | Shared VIC-II geometry (§5.2.2) |
| VICE snapshot round-trip changes FL bit 5 (`0x20`) | probe (`0x05→0x25`, `0x85→0xA5`) | Normalize FL bit 5 in register comparisons (§5.4.4, §7.3) |
| VICE snapshot stores `SidModel`; `UNDUMP` overrides later model selection; `-sidmodel`/`-model` order matters | probe | Fresh per-model VICE + model plumbing (§5.4.4, §9.3) |
| `sid_analyzer` audio inherits nominal `seconds` | shared WAV path | Fix in shared audio result (§5.3.2) |
| `ArtifactStore.resolveWrite` lacks explicit `.git`/final-symlink/non-regular checks and advertises `--project-write or --full` in its write error | source audit | Hardened shared writer and canonical error message (§5.4.1) |
| Text-monitor replies over 1 MiB abort the sidecar; chis history is not in snapshots | probe/source | Bounded chis chunks + clear/warmup (§6.1.1) |
| VICE collision latches are not cleared by monitor reads and persist across frames | probe | Opt-in cumulative caveat; never policy input (§9.2) |

### 1.1 Scope decisions (fixed for this release)

- **Version 4.0.0.** Seven new public tools (55 → **62**) and several
  observable default corrections (wait rising-edge default, corrected PAL
  crop, actual audio `seconds`, persisted-wrapper FL mask, `cpu_profile`
  preferred chis method). Compatibility opt-ins are listed in §10.2.
- **All 19 issues** are addressed: 18 fixed with regression proof; MCP-014
  (`keyboard_matrix`) remains an explicit, structured VICE 3.9 WONTFIX.
- **All 7 enhancements** are delivered. New tools: `memory_checksum`,
  `memory_compare`, `run_frames`, `snapshot_fork`, `sprite_mux_check`,
  `sid_compare`, `artifact`. Other enhancements extend existing tools.
- **Batch allowlist:** 26 → **28**, adding only `memory_checksum` and
  `memory_compare` (read-only). `gameplay_test` and `test_report` are never
  batchable; all other new tools are rejected as batch steps.
- **One release train, mandatory phases.** Every phase has an exit gate and the
  plan executes phases in dependency order. Phase 5 is mandatory for the
  **62-tool 4.0.0** release; there is no cut-line variant. If schedule pressure
  appears, the release waits for Phase 5 rather than shipping a reduced tool
  set. Phase gates verify their own functional tests; only the Phase 6 gate
  checks the final 62-tool registry count.
- **No new dependencies** (Node built-ins + `zod` + `pngjs`); no VICE
  binaries/patch beyond pinned VICE 3.9; no Electron/renderer imports in
  Node-safe modules.
- **Evidence honesty:** measurements, estimates and heuristics are labeled;
  unsupported capabilities return structured errors/`supported:false`; no
  silent fallback; no false PASS.

---

## 2. Architecture, contracts and compatibility rules

### 2.1 Dependency order and foundations

To prevent forward dependencies and duplicated helpers, these **Phase 1
foundations** are implemented and tested before Phases 2–5:

| Foundation | Delivered in | Required by |
|---|---|---|
| F1. Shared memory hash/space reader (FNV-1a32, CRC32, CRC16/CCITT-FALSE, SHA-256; 64 KiB ranges with ≤4096-byte chunks; space selectors; digest validation) | §5.4.2 core, first used by memory tools in §7.1 | `memory_checksum`, `memory_compare`, `run_frames` checks/invariants, `snapshot_fork` checks/invariants, memoryHash waits/assertions, gameplay, batch |
| F2. Shared replay event schema/expansion (v1/v2 validation, compact `repeat`/`everyFrames` expansion, press release expansion, ordering) | §5.4.3 public tool changes in §7.3 | `input_replay`, `run_frames`, `snapshot_fork`, gameplay input steps |
| F3. Snapshot verify/prepare/restore helper + `sidModel` snapshot manifest plumbing + FL-bit mask helper | §5.4.4 | `run_frames`, `snapshot_fork`, `gameplay_test`, profiling snapshot inputs, `sprite_mux_check`, `input_replay`, `sid_compare` model plumbing tests |
| F4. Flat report bundle manifest + one classifier + shared writer (6 report kinds, status enum, deterministic hash rule, retention protection) | §5.4.5 consumers §8.3, §8.4.3 and Phase 5 reports | `run_frames`, `snapshot_fork`, `sid_compare`, `sprite_mux_check`, `test_report`, `artifact` |
| F5. Hardened artifact path/atomic write/confinement helper + canonical write error + startup orphan sweep | §5.4.1 | screenshot/capture export, all report/export/sidecar writers, `artifact`, `sid_compare` baseline writes, visual/performance exports |
| F6. Cancellation/timeout contract helpers (existing `AbortSignal`/`notifications/cancelled` server behavior, cooperative abort checks, bounded cleanup, wall deadlines) | §5.4.6 | waits, `run_frames`, `snapshot_fork`, `sprite_mux_check`, `sid_compare`, profiling, active budget, `gameplay_test`, long tools |
| F7. Lifecycle generation, typed stop attribution, internal checkpoint registry (including entry barrier), text-monitor parser | §5.1.1–5.1.3 | all wait/run/control tools, `run_until`, isolated target entry alignment, Phase 2–5 tools |
| F8. Shared display/crop/VIC geometry resolver and unified screen decoder | §5.2.1–5.2.2 | screenshot/capture/sequence, gameplay/replay/PAL-NTSC/visual/screen_diff, sprite geometry, `sprite_mux_check` |

Foundations are extracted from existing code where possible (`loadSnapshot`,
snapshot manifest validation, `decodeVicState` and the duplicate
`decodeScreenCodes`/`screenCodeToChar` code paths, report collection hook,
`ArtifactStore` atomic write); no parallel implementations.

### 2.2 Report, manifest and artifact layout (single normative registry)

- Artifact kinds remain exactly **8**: `snapshots`, `audio`, `frames`,
  `diffs`, `builds`, `replays`, `reports`, `benchmarks`. **No `runs` kind.**
- Flat bundle layout: all run/fork/tool report bundles live under
  `reports/<runId>/`: `report.json`, `progress.json` (latest atomic progress
  snapshot when the tool emits progress), `progress.jsonl` (append-only
  progress lines when the tool emits progress), `assets/` (referenced
  images/dumps/audio evidence). PNGs and other binary assets always live under
  `assets/`, never at the bundle root. `runId` is a safe flat name matching
  `[A-Za-z0-9][A-Za-z0-9._-]{0,127}`. When a tool accepts `reportName`, that
  name is the complete `runId` (no random suffix); an existing bundle directory
  is an actionable conflict. Without `reportName`, the server generates
  `<tool>-<UTC timestamp>-<random>`.
- Every new report manifest uses the common `ReportManifestCore` fields and
  no others at the core level:
  - `schemaVersion`: `1` (integer).
  - `kind`: one of the **6** kinds below.
  - `tool`: tool name string.
  - `runId`: safe flat name above.
  - `title`: string of at most 200 characters.
  - `createdAt`: ISO-8601 UTC timestamp string.
  - `serverVersion`: server version string.
  - `build`: `BuildIdentity` object or `null`.
  - `machine`: `MachineId` string or `null`.
  - `videoStandard`: `'PAL' | 'NTSC'` or `null`.
  - `status`: exactly `'completed' | 'failed' | 'timeout' | 'cancelled'`.
    `completed` means execution finished and a verdict was produced (the
    verdict may still be `ok:false`, for example a failed check, `NO-GO` or
    `INCONCLUSIVE`); `failed` means runtime/foreign-stop/preflight-stop
    failure; `timeout` and `cancelled` are lifecycle outcomes. Tool verdicts
    map consistently: `PASS`/`GO` → `status:'completed', ok:true`;
    `FAIL`/`NO-GO`/`INCONCLUSIVE` → `status:'completed', ok:false` with the
    verdict preserved in the result and report `summary` (`decision`); runtime
    error → `failed`; deadline → `timeout`; cancellation → `cancelled`.
  - `ok`: boolean tool/verdict outcome.
  - `summary`: JSON object with compact results (for `sid_compare` and
    `sprite_mux_check`, `summary.decision` carries `PASS`/`FAIL`/`INCONCLUSIVE`
    or `GO`/`NO-GO`/`INCONCLUSIVE`; an `INCONCLUSIVE` decision is a completed
    run with `status:'completed'`, `ok:false`).
  - `warnings`: array of strings.
- The exact **6** report kinds and their owning contracts:

| Kind | Owning contract | Bundle files |
|---|---|---|
| `test_report` | §8.3 | `report.json`, `report.html`, `assets/**`, referenced evidence under `reports/<runId>/` |
| `gameplay_test` | §7.2.2, §8.3 | `report.json`, `report.html` when legacy bundle carries it, `assets/**`, referenced evidence |
| `run_frames` | §6.3.2 | `report.json`, `progress.json`, `progress.jsonl`, `assets/**` |
| `snapshot_fork` | §6.3.3 | `report.json`, `progress.json`, `progress.jsonl`, `assets/**` |
| `sid_compare` | §9.3 | `report.json`, `assets/**` |
| `sprite_mux_check` | §9.2 | `report.json`, `assets/**` |

- Kind-specific payload fields are defined by the owning section. For
  `run_frames` and `snapshot_fork`, the tool result is compact (`reportPath`,
  `progressPath`, `exportPath` plus the compact result fields); the report JSON
  is the core manifest plus the kind payload, which embeds the compact result
  without inline image data and with evidence references only.
- Classification is single-sourced (F4) and used by `test_report`,
  `artifact list/inspect/prune`, and report retention:
  1. A manifest with `kind` is validated against that kind's required core and
     kind payload fields; status must be one of the four core values.
  2. A legacy manifest with no `kind` is schema-valid `test_report` shape →
     classified `test_report`; its legacy status maps `passed` →
     `completed` (`ok:true`), `failed`/`error` → `failed` (`ok:false`),
     `cancelled` → `cancelled`, `timeout` → `timeout`; legacy missing status
     maps `passed` semantics only when `ok:true`, else `failed`.
  3. A legacy gameplay report with `tool:'gameplay_test'` and scenario/evidence
     shape → classified `gameplay_test`, with the same status mapping.
  4. Any other file or manifest → explicit malformed warning with path/reason;
     never a crash and never a guessed kind.
- Retention/pruning protection: only recognized `test_report` bundles are
  eligible for deterministic retention/prune (existing 20-bundle/30-day policy).
  `gameplay_test`, `run_frames`, `snapshot_fork`, `sid_compare` and
  `sprite_mux_check` bundles, their `assets/**`, and every referenced evidence
  path are preserved by default and are never treated as `test_report`. F4 and
  §8.4.3 enforce this registry; no other section defines a second kind list.
- Deterministic report/image hashing rule (stated once here; referenced by
  `cpu_profile`, `raster_heatmap`, `sprite_mux_check`, `run_frames`,
  `snapshot_fork` and `sid_compare`): canonical JSON is UTF-8 JSON with object
  keys sorted by Unicode code point and no insignificant whitespace; report
  hashes are SHA-256 over that canonical JSON of the result **excluding** the
  volatile fields `runId`, `createdAt`, `reportPath`, `progressPath`,
  `exportPath`, `wallMs`, `elapsedMs`, `speedFactor`, `timeoutMs` and
  `timestamp` (nested occurrences of those names excluded). PNG hashes are
  SHA-256 over exact PNG bytes. Volatile fields remain present in the persisted
  manifest but never affect deterministic hashes.
- `exportPath` for `run_frames`/`snapshot_fork`/`sid_compare`/`sprite_mux_check`
  copies the compact `report.json` to the project atomically via F5; existing
  target files are refused unless the tool exposes `overwrite` and it is
  `true`. Export never writes baseline/source bytes.

### 2.3 Permissions — normative matrix and exact messages

Flag mapping is fixed and existing public strings are preserved:
- `write` ⇔ `--project-write`. Write errors use exactly
  `... requires the write permission; start the server with --project-write.`
  and name `--project-write` only. `--full` grants all permissions and is
  documented in CLI help, but is never advertised in write error messages.
  `--agent` does not grant project write.
- `emulator-control` ⇔ `--emulator-control or --agent`; errors use exactly
  `... requires the emulator-control permission; start the server with --emulator-control or --agent.`
- `emulator-write` ⇔ `--full or --agent`; errors use exactly
  `... requires the emulator-write permission; start the server with --full or --agent.`
- Server-level tool permission denials keep the existing
  `Tool "<name>" needs the <permission> permission; start the server with <flags>.`
  wording. Unknown/no permission → existing denied message. All dynamic
  checks run before any VICE spawn, checkpoint, snapshot, directory creation or
  write.

| Tool | Static | Dynamic / action checks (preflight) |
|---|---|---|
| `memory_checksum`, `memory_compare` | `read` | none |
| `screenshot`, `capture_region` | `read` | cache `export:true` allowed with read (`frames/`); project `exportPath` requires `write`; `overwrite:true` requires `exportPath` and `write` |
| `cpu_profile` | `emulator-control` | `emulator-write` when `snapshot` supplied; `snapshot` and `source`/`buildId` rejected for primary; preflight before spawn |
| `raster_heatmap` | `emulator-control` | `emulator-write` when `snapshot` supplied; `snapshot` isolated only; preflight before spawn |
| `frame_budget` | `emulator-control` | none (active and period modes use checkpoints only; no memory writes/snapshots) |
| `run_frames` | `emulator-control` | `emulator-write` if `snapshot` or `memoryWrites`; `write` if `exportPath`; `overwrite` only with `exportPath` |
| `snapshot_fork` | `emulator-control` | `emulator-write` always (snapshot restore or primary capture); `write` if `exportPath`; `overwrite` only with `exportPath` |
| `sprite_mux_check` | `emulator-control` | `emulator-write` if `snapshot`; `write` if `exportPath`/`overwrite` with export |
| `sid_compare` | `emulator-control` | `emulator-write` when `includeAudio` is true (default true for `compare`/`save_baseline`; required before any spawn); `write` for `delete`, `exportPath`, `audioExportDir`; `list` requires only static; `includeAudio:true` rejected by action schema for `list`/`delete` (false/omitted accepted); `save_baseline` cache artifacts need no write and replacement uses `force` |
| `artifact` | `read` | `write` for `prune {apply:true}` (preflight before listing/deleting); inspect/list need only static |
| `test_report` | `read` | `write` for `exportPath` (including `overwrite:true`) |
| `visual_regression` | `read` | `emulator-control` for live compare/approve; `write` for approve/delete/`exportPath`; `overwrite` only with `exportPath` |
| `performance_regression` | `emulator-control` | `write` for delete/`exportPath` |
| `gameplay_test` | `emulator-control` | `emulator-write` for snapshot/checkpoint/restore/memory-write; `write` for `exportPath` |
| `input_replay` | `read` | `emulator-control` for record/play/verify; `emulator-write` for snapshot recording/play/verify; `write` for delete/export |
| `sid_analyzer` | `emulator-control` | `emulator-write` for live audio snapshot dump; `write` for project audio export |
| Other v1–v3 tools | unchanged | unchanged |

Clarification for coverage: every profile (`--read-only`,
`--project-write`, `--emulator-control`, `--agent`, `--full`, combinations
with `--read-only` last) is tested and denial asserts no side effects, including
no spawn for dynamic `cpu_profile`/`raster_heatmap` snapshot and
`sid_compare` audio cases.

### 2.4 Cancellation, timeouts and cleanup

- Existing server behavior is normative and preserved: `McpServer` dispatches
  tools asynchronously, tracks in-flight `AbortController` instances, handles
  `notifications/cancelled` while a tool is in flight by aborting the matching
  controller, and supplies `ctx.signal` (`McpToolContext.signal: AbortSignal`
  is already required in `src/mcp/tools/types.ts`). The serialized tool queue
  waits for the aborted tool promise to resolve (cleanup) before starting the
  next tool; `dispose()` aborts all in-flight tools, awaits the queue chain and
  disposes the session.
- Existing cancellation result contract is kept: after an aborted tool resolves
  (or throws), the server returns a normal JSON-RPC result containing tool
  error content `isError:true` with exact text `Run cancelled.` for that
  request. The server does not suppress the response; changing that would break
  existing tests and clients. F6 adds cooperative abort checks inside long
  loops/monitor waits, bounded cleanup and guarantees that partial evidence is
  written before resolving; direct fake contexts passing an already-aborted
  signal return structured `status:'cancelled'` results where the tool contract
  defines one, while the stdio server still maps aborted executions to
  `Run cancelled.`.
- Wall timeouts: long tools accept a bounded `timeoutMs` request field or use
  the documented derived wall budget below; timeout returns a structured result
  with `status:'timeout'`, `ok:false`, `partial:true` when fields are partial,
  preserves partial artifacts/evidence (never throws evidence away), runs
  bounded stop/cleanup in `finally` (10 s cleanup grace) and performs no
  unbounded post-timeout monitor call. Long-tool bounds and defaults:

| Tool | `timeoutMs` bounds | Default / derived wall budget |
|---|---|---|
| `cpu_profile` | 1000..300000 | 120000 ms |
| `raster_heatmap` | 1000..300000 | 120000 ms |
| `frame_budget` (active) | 1000..300000 | `min(120000, max(10000, 2 * expectedEmulatedMs + 10000))`, where `expectedEmulatedMs = frames * 1000 / refreshHz`; explicit `timeoutMs` overrides within bounds |
| `gameplay_test` | 1000..900000 | 300000 ms (replaces the fixed v3 300 s wall) |
| `run_frames` | 1000..3600000 | `min(3600000, max(60000, ceil(frames * 8) + 30000))` ms |
| `snapshot_fork` per branch | 1000..3600000 | `min(3600000, max(60000, ceil(maxFrames * 8) + 30000))` ms using the largest resolved trial frame count |
| `snapshot_fork` overall | 1000..3600000 | `min(3600000, max(120000, ceil(totalTrials / effectiveConcurrency) * (timeoutMs + 5000)))` ms |
| `sprite_mux_check` | 1000..300000 | 120000 ms |
| `sid_compare` per model | 1000..300000 | 120000 ms |
| `wait_for_condition` | 1..300000 | 10000 ms (existing minimum 1 preserved) |

- `run_frames`/`snapshot_fork` chunk size is ≤1000 frames and never crosses the
  next input event, check/invariant, progress cadence or deadline; abort is
  checked at every chunk boundary and inside `frameAdvance` waits. Primary
  runs restore temporary warp state in `finally`; no failure path resumes past
  a foreign stop.
- Timeout/cancel report handling: every long tool with a cache report bundle
  writes or updates its partial `report.json`/progress files under
  `reports/<runId>/` (when reporting is enabled) before cleanup, preserving
  evidence. `exportPath` copies the compact JSON atomically for both completed
  and timeout/cancel partial results when reporting is enabled, with `status`
  recording the lifecycle outcome.
- Cleanup in `finally` for every path: release held joystick/keyboard state,
  delete owned internal checkpoints and temporary checkpoints, clear
  watchpoints, restore primary warp/resume state, stop/kill children, remove
  temp snapshots/HOME directories and clear timers. No tool leaves user
  checkpoints/inputs changed.
- Startup/session orphan cleanup (F5): sweep stale VICE children/temp
  directories/partial `.tmp` files owned by this session's runtime directory;
  enforce disk-space checks before large report/snapshot writes and report
  disk-full errors actionably after cleanup.
- Uniform primary mutation rule: primary CPU is left stopped unless
  `resume:true` (primary-only) and it was running at entry; a timeout, failure
  or foreign stop never resumes past the stop. Every primary tool restores
  temporary warp/snapshot context in `finally`.

### 2.5 Manifest/schema versioning policy

- All stored JSON artifacts stay `schemaVersion: 1` unless explicitly noted;
  new fields are additive optional; strict readers reject unknown fields only
  where the spec says `strict`, and every strict reader gains explicit
  migration tests for the additive fields listed here.
- Additive fields on existing manifests:
  - `cropMode`: accepted in visual baselines (missing legacy = `'legacy'`),
    replay v1/v2 records (old v1 missing = `'legacy'`; new recordings write
    `'standard'`), screenshot_sequence manifests (old missing = `'legacy'`;
    new writes record `'standard'`), and capture sidecar metadata.
  - `sidModel` (additive) in snapshot manifests (missing warns, never
    assumed); existing `viceVersion` remains pre-existing optional snapshot
    metadata (not additive; missing warns) and existing `model` is the VICE
    machine model, distinct from SID `sidModel`; `kind` in new report manifests
    (old test_report/gameplay manifests classified as in §2.2).
- No silent re-interpretation of old bytes; migrations are documented in §10.2.

### 2.6 Phase gates and mandatory phases

| Phase | Exit gate |
|---|---|
| 0 | Every spike has a committed `docs/spikes/v4-*.md` with exact commands/results/limits and explicit GO/NO-GO or selected fixed capability behavior; any failed capability gate selects its documented structured error/fallback; no implementation task depends on an unresolved public contract. Phase 0 outputs are probe observation values only; all public schemas/defaults/errors are fixed in this roadmap. |
| 1 | F1–F8 foundations and all Phase 1 fixes pass unit + fake-host + real-VICE regression tests; workarounds STILL work; phase-specific tests green; docs cross-reference check passes |
| 2 | Profiling/heatmap generated payload, active budget, warp/`run_frames`/`snapshot_fork` pass unit, real-VICE probes, cleanup/cancellation tests; schema/docs updated |
| 3 | Memory tools/hash waits, scenario v2, replay v2, word assertion pass unit/real-VICE; v1 compatibility tests green |
| 4 | project metadata/pagination, report classifier/export, visual/perf gaps, artifact tool + store hardening green |
| 5 | sprite mux and SID compare schemas complete; real-VICE proofs for both SID models/registers/WAV and mux traces; documented WONTFIX for keyboard matrix |
| 6 | Registry 62, docs/README/manual, migration guide, version 4.0.0 sync, packaging checks, full local suite, standalone verification tests, CI definitions, release checklist complete; no Critical/Important review findings; docs cross-reference check green |

Phase 5 is mandatory for the 62-tool 4.0.0 release. The release does not ship
without it; there is no cut-line variant. Each phase gate checks its own
functional tests; registry tool-count assertions are updated only at Phase 6.

---

## 3. Baseline and global constraints

### 3.1 Current baseline

- 55 registered tools = 19 v1 + 26 v2 + 10 v3. Tool modules in
  `src/mcp/tools/`; core logic in `src/core/main/vice/`; shared in
  `src/core/shared/`; registry in `src/mcp/tools/registry.ts`; packaging
  allowlists in `scripts/lint-mcp.mjs` and package metadata.
- Relevant existing implementations to extend/reuse:
  - `src/core/main/project/files.ts`: `collectProjectFiles`, `SKIPPED_DIRS`
    (`node_modules`, `.git`, `build`, `out`), `MAX_PROJECT_FILES=500`,
    `MAX_PROJECT_DEPTH=4`, skips dotfiles/symlinks, sorted walk; used by
    `project_list`, `project://tree`, `project_analyze`, `resolveEntry`.
  - `src/core/main/vice/state/vic.ts`: exports `decodeVicState` only (not
    `decodeScreenCodes`); `decodeVicState` returns `ecm/bmm/mcm/den/rsel` and
    has no CSEL field, which must be added/mapped from `$d016`.
    `gameplay.ts` has a duplicate `decodeScreenCodes` (fixed 25×40, trims
    trailing spaces per row); `debug.ts` has static `SCREEN_BASES` and a
    different `screenCodeToChar` glyph map with no trimming. Phase 1 extracts
    one shared decoder/glyph map and updates both tools' tests.
  - `src/core/main/vice/session.ts` + `client.ts`: screenshot display decode
    (`decodeDisplay` uses VICE header crop; PAL off by one line);
    `refreshScreenshot` shared by screenshot/capture/sequence/gameplay/replay/
    PAL-NTSC/visual. Existing `session.ts` no-session text is
    `No VICE session is running. Start the emulator first.`; the tool-facing
    `NO_VICE_SESSION_MESSAGE` (`No VICE session is running. Call run first.`)
    is duplicated in tools/hotReload/audio paths and is canonicalized in §5.1.2.
  - `src/core/main/vice/artifacts.ts`: 8 kinds; cache write atomic 0600;
    `resolveWrite` gaps for `.git`/final-symlink/non-regular and its current
    write error advertises `--project-write or --full`, which F5 changes to
    `--project-write` only with updated tests; `pruneCaptures` frames+diffs
    500 files / 200 MB; reports retention in `testReport.ts` (20 bundles /
    30 days).
  - `src/core/main/vice/testReport.ts`: `COLLECTED_REPORT_TOOLS` already has
    10 tools (`assert_memory`, `pal_ntsc_test`, `screenshot_sequence`,
    `screen_diff`, `gameplay_test`, `frame_budget`, `visual_regression`,
    `performance_regression`, `input_replay`, `batch_execute`);
    `input_replay` is collected only for action `verify`
    (`isCollectedAction`); batch child flattening one level already exists
    (`recordToolResult`). `writeReportExport` currently overwrites regular
    files and has no overwrite parameter; §8.3 adds `overwrite` default false.
  - `src/core/main/vice/control.ts`, `conditions.ts`, `frames.ts`,
    `gameplay.ts`, `replay.ts`, `frameBudget.ts`, `profiler.ts`,
    `rasterHeatmap.ts`, `spriteConflicts.ts`, `sidAnalyzer.ts`, `audio.ts`,
    `testReport.ts`, `performanceRegression.ts`: existing logic to extend;
    shared helpers must be extracted rather than duplicated. Existing
    `wait_for_condition.timeoutMs` bounds are 1..300000 default 10000
    (`agent.ts`), retained. `cpu_profile` existing caps are `frames` 1..1000
    default 1, `perFrame` frames≤32, `top` 1..500 default 50; `raster_heatmap`
    existing caps are `frames` 1..60 default 4, `stepLines` 1..32 default 8,
    `top` 1..50 default 5. `performance_regression` entries carry
    `severity:'warn'|'fail'`; CSV maps that exact field.
  - `audio.ts` creates/deletes an internal checkpoint directly through
    `ViceClient` (`setCheckpoint`/`deleteCheckpoint`), and `control.ts`
    `Control.deleteCheckpoint` calls public `removeBreakpoint`; both migrate to
    the internal checkpoint API (§5.1.3).
- Cancellation/entry facts: `McpServer` already has `AbortController`,
  in-flight request map, `notifications/cancelled` handling and serialized
  queue; `McpToolContext.signal` is required (`types.ts`). Existing server
  cancellation tests expect an `isError:true` result with `Run cancelled.`
  after the tool resolves (§2.4). `session.start()` with a monitor-loaded C64
  PRG and `breakpointAddr` returns stopped at BASIC READY with the breakpoint
  armed; `session.start()` with `runAddress` and no `breakpointAddr` performs
  READY+SYS and returns running; `session.run()` returns after the resume
  reply without itself consuming/removing an entry checkpoint; isolated tools
  wait for the entry stop then remove it (§5.1.3 pins the unified lifecycle).
- Artifact/CLI/packaging facts: this standalone repository has no external
  parity command. `docs/ROADMAP_V3.md` and `docs/ROADMAP_V4.md` are tracked
  here as project history. `scripts/sync-version.mjs` hardcodes `55 tools`
  regexes for README and MANUAL (`Version X exposes 55 tools`,
  `Version X ships **55 tools**`). Phase 6 updates those patterns to 62
  together with `version:check`. Packaging allowlists must cover every new
  core file. Hardcoded count assertions in `server.test.ts`,
  `docsShowcase.test.ts` and `registry.test.ts` are updated in the same
  change.

### 3.2 Global constraints

1. SPDX header on new files; TypeScript/ESLint/Prettier conventions.
2. No new dependencies beyond Node built-ins, `zod`, `pngjs`.
3. Core (`src/core/main`) must not import MCP modules; no Electron/renderer/vite
   imports in Node-safe code. Add new core files to packaging checks.
4. VICE evidence pinned to VICE 3.9; new real-VICE tests use existing
   `hasWorkingVice`/`REQUIRE_VICE`/`withViceLock` patterns, unique temp
   HOME/XDG, cleanup and wall budgets. CI `REQUIRE_VICE=1` jobs must fail when
   a required real-VICE test skips (assert zero skips for the gated suite and
   record VICE binary/version).
5. JSON tool schemas are objects; descriptions ≤200 chars; outputs
   JSON-serializable; errors one actionable English sentence where practical
   (structured failure results excepted).
6. Preflight validation (schema, permissions, export path, snapshot/build,
   marker/subjects, scenario compile, limits) happens before VICE spawn,
   checkpoint, directory creation or file write.
7. All side-effect cleanup in `finally`; no leaked children, checkpoints,
   watchpoints, timers, held inputs or temp files.
8. Tests must not depend on the external PAC-MAN repo; portable fixtures are
   copied into the MCP repo with provenance comments. Manual acceptance probes
   may be run from the PAC-MAN repo.
9. Coverage/correctness claims use explicit denominators and measured facts;
   no unfalsifiable “100% coverage” or deterministic claims for jitter-prone
   wall timing.
10. Do not push or publish until all tasks are complete, all gates are green
    and the user explicitly confirms.

---

## 4. Phase 0 — Feasibility spikes and contract freeze

Each spike writes `docs/spikes/v4-<topic>.md` (SPDX header) with exact VICE
commands, outputs, limits and a GO/NO-GO decision. Failed capability spikes
select the documented structured fallback; no fake support.

### 0.1 Baseline and version lock

- Confirm the standalone checkout is clean at 3.0.0, version check passes,
  typecheck/lint pass and the existing real-VICE suite passes.
- Packaging/version-sync lock (all exact):
  - Keep `docs/ROADMAP_V4.md` tracked in this repository and assert its
    packaging handling.
  - Add `docs/spikes/v4-*.md` packaging coverage so releases ship the spike
    notes, and assert those paths plus `docs/ROADMAP_V4.md` in packaging tests.
  - Plan the Phase 6 `scripts/sync-version.mjs` pattern update from `55 tools`
    to `62 tools` for README and MANUAL; update packaging allowlists for every
    new core file; update hardcoded count assertions in `server.test.ts`,
    `docsShowcase.test.ts`, `registry.test.ts`.

### 0.2 Text-monitor framing, machine prompts, error taxonomy

- Reproduce MCP-019 with a chunk-fragmenting TCP proxy; confirm persistent
  prompt-framed parser, unsolicited stop banner stripping, partial buffers
  across commands, no 100 ms empty-reply timer.
- Record prompt/banner fixtures for C64/C128/VIC-20/PET/Plus4 monitor prompt
  letters; verify `stopwatch` idempotent retry and exact machine-specific
  errors.
- Error taxonomy constants: `NO_VICE_SESSION_MESSAGE` canonical
  `No VICE session is running. Call run first.` replaces the existing
  `session.ts` wording `No VICE session is running. Start the emulator first.`
  and every duplicate (tools/hotReload/audio) with tests;
  `SESSION_NOT_STOPPED_MESSAGE`, `TEXT_MONITOR_UNAVAILABLE_MESSAGE`,
  `TEXT_MONITOR_PROTOCOL_ERROR`, timeout distinct; check precedence.

### 0.3 Display geometry and crop

- Record VICE 3.9 `DISPLAY_GET` headers and verify the fixed crop contracts
  (probe observation values are recorded; public crop behavior below is
  fixed):
  - C64 PAL: debug 504×312, offset (136,51), inner 320×200. `standard`
    320×200 starts at `header.offsetY - 1` (nominal top raster line 51,
    debug row 50); `legacy` 320×200 starts at `header.offsetY` (nominal raster
    lines 52..251, debug buffer rows 51..250); `active` is 320×200 when
    RSEL=1 and 320×192 when RSEL=0 with top `standard+4`; `full` is raw
    504×312.
  - C64 NTSC: debug 520×263, offset (136,31), inner 320×200. `standard` and
    `legacy` are 320×200 aligned with top = consumed `header.offsetY`
    (nominal 31); `active` is 320×192 when RSEL=0 with top `standard+4`;
    `full` is raw 520×263. Pin absolute raster-line traversal in the Phase 0
    real-VICE test; validate consumed header dimensions and return a
    structured capability error if unexpected, never a wrong crop.
  - C128 PAL: raw/native 384×272 offset 0 inner 384×272. `standard` spawns
    `x128` with `-VICIIborders 3` and normalizes to a 320×200 VIC-IIe 40-col
    pixel window; Phase 0 verifies exact 320×200 pixel alignment. If Phase 0
    cannot verify it, `standard` returns a structured capability error telling
    callers to use `legacy` or `full`; this becomes an explicit recorded
    ruling and there is no silent alternate crop. `legacy` is the old 384×272
    native window; `full` is raw 384×272; `active` is 304×192 (38 cols × 24
    rows) inside the normalized 320×200 window when supported; VDC 80-col is
    unsupported with a capability warning.
  - VIC-20 568×284, PET 704×266, Plus4 384×288: only `crop:'native'`
    (default when crop is omitted) with these true native dimensions,
    `crop.mode:'native'`, `topRasterLine:null`, `bottomRasterLine:null`
    (capture sidecar `rasterWindow:null`); `standard`/`legacy`/`active`/
    `full` are rejected actionably; `capture_region` keeps its capability error
    on non-C64/C128.
- Verify CSEL=0 visible matrix columns 1..38 (colStart 1, stride 40); RSEL=0
  keeps 25 logical rows with visibleRows=24 (row 0 bottom 4 lines, row 24 top
  4 lines); scroll/bitmap/MCM/ECM/DEN flags.
- C64/C128 omit-crop default is `'standard'`; non-VIC omit-crop default is
  `'native'`.

### 0.4 Chis / steady-state profiling

- Confirm VICE 3.9 has no CPU_HISTORY binary command; chis reply caps and
  1 MiB sidecar limit; instruction-start timestamps; boundary-spanning
  instruction accounting; stale history after snapshot restore; chunk drain
  ≤4096 rows. Fixed contract: `MAX_INSTRUCTION_SPAN_CYCLES=7`, gaps >7 cycles
  are unattributed; spanning instruction full delta stays in the bucket of its
  start line with `spanningCyclesCarried`.
- Verify `profile flat` function-context rows and RESET/RESET-destination
  behavior for warmup/profile reset; confirm range filtering excludes
  `$FCE2`/out-of-range contexts.
- Verify isolated entry-stop alignment/warmup determinism.

### 0.5 Active budget / memory spaces / snapshots

- Verify multiple/nested checkpoint conditions, close-before-open ordering at
  a stop, same-address repeated hits, event ordering and marker overhead.
- Confirm 2-byte FL bit-5 snapshot normalization; snapshot `SidModel` restore;
  `-model` must precede `-sidmodel`; resource decode for 6581/8580/digiboost.
- Confirm memory bank spaces: `default`, `ram`, `io`, `color` ($d800-$dbff
  low nibble), VICE bank names; 64 KiB chunking; I/O read side-effect audit.
- Confirm sprite/SID store watchpoints (address/PC/line/cycle), rasters stop
  at cycle 0, collision latches cumulative; VIC sprite register list.

### 0.6 Warp, snapshot fork and soak

- Record measured baseline: ~6.8× warp speed (100 frames 1.84 s normal vs
  1000 frames 2.9 s warp; ~10.8 M cycles/s); 8 workers × 500 frames ~3.1 s
  total; one snapshot ~193 KB; restore ~2–7 ms; headless VICE start ~1.1 s,
  RSS ~51 MB. (This is a measured 8-branch probe, not a 500-trial
  measurement; 500-trial estimates are projections and must be labeled.)
- Verify worker reuse (`UNDUMP` multiple times) vs fresh processes; FL bit-5
  normalization; joyport/input release before every restore; VICE version
  match policy; port-collision retry; frame/stopwatch epoch reset.
- Verify `-warp` and text `warp on/off` restoration on primary.

### 0.7 Artifacts, reports, project walker, CLI/client contracts

- Verify hardened path rules (`.git`, symlink, non-regular, traversal, temp
  cleanup) and atomic multi-file report export strategy.
- Verify project pagination >500 files, filters, cursor binding, global lexical
  order; keep bounded walker for resources/resolveEntry/analysis.
- Verify report bundle shapes: flat `reports/<runId>/report.json`, gameplay
  bundle shape, legacy test_report shape, new run/fork/sid/sprite shapes under
  the §2.2 registry, legacy status mapping and deterministic hash rule.
- Verify existing MCP cancellation behavior (aborted tool resolves, server
  returns `isError:true` `Run cancelled.`, queue waits cleanup), AbortSignal
  plumbing and orphan cleanup approach; do not change the cancellation reply
  contract.

### 0.8 Spike fallbacks

If a spike cannot prove a capability, the fixed fallback applies:
- text-monitor framing: keep prompt-framed parser with explicit bounded
  protocol error (no empty-reply heuristic).
- C128 crop: if `-VICIIborders 3` 320×200 pixel alignment cannot be proven,
  `crop:'standard'` returns a structured capability error (use `legacy`/`full`);
  never mislabeled 320×200 and no silent alternate.
- chis: `method:'chis'` (or `sample:'chis'`) errors actionably if unsupported;
  `method:'auto'` falls back to range-filtered legacy `profile flat` with
  warning `chis-unavailable` and attribution `vice-function-context`.
- active markers: only `pc` and `memoryWrite` markers are supported in v4;
  raster/cycle boundary markers are explicit non-goals (frame boundary/geometry
  timestamps remain).
- warp: explicit `warp:true` on primary requires a live text monitor and warp
  query support; otherwise actionable capability error. Isolated always
  supports `-warp`.
- All public requests/defaults/limits/errors are fixed in this roadmap; Phase
  0 records only probe-dependent implementation observations (measured header
  offsets, C128 alignment verdict, VICE chis caps) and never reopens contract
  choices.

---

## 5. Phase 1 — Trust fixes and shared foundations

### 5.1 Execution, waits, `run_until`, text monitor

#### 5.1.1 Persistent text-monitor framing (MCP-019)

Implement in `textMonitor.ts`:
- Persistent receive buffer/frame parser across commands; prompt delimiters
  per machine prompt letter; preserve partial replies across TCP chunks.
- Strip framed unsolicited stop banners while idle and between replies; never
  discard all idle bytes.
- Remove the 100 ms empty-completion timer; wait for prompt/machine delimiter
  or explicit command timeout.
- On close/timeout/disconnect, fail active command and reset parser; resend
  only idempotent read commands on retry.
- Unify `textCommand` signatures across session/control (one argument order).
- Exact retry/error taxonomy from 0.2; retry once for idempotent `stopwatch`
  read inside waits; avoid redundant position reads.
- Tests: fragmented proxy/large reply/idle banner, machine prompt fixtures,
  no framing race (0 errors over 100 fragmented stopwatch waits), session
  cleanup on disconnect.

#### 5.1.2 Liveness and error precedence (MCP-007)

Central `requireSession`/error helpers:
1. No live session (`idle`/`error`) →
   `No VICE session is running. Call run first.` (canonical
   `NO_VICE_SESSION_MESSAGE`), before any capability check. The existing
   `session.ts` constant (`No VICE session is running. Start the emulator first.`)
   and duplicate `NO_VICE_SESSION_MESSAGE` copies in the tool/hotReload/audio
   paths are updated to this single canonical sentence with tests.
2. Live session but required text-monitor sidecar missing/unsupported → existing
   text-monitor capability message.
3. Live but wrong state (stopped-only operation while running) → existing
   `The emulator is not stopped.` message.
4. Apply consistently to `cycle_count`, `frame_advance`, `raster_breakpoint`,
   `memory_watchpoint`, `execution_trace`, `cpu_profile`, `wait_for_condition`,
   `input_replay`, `run_until`, `screen_text`/capture and control/batch direct
   paths. Existing successful responses/schemas unchanged.
Tests: idle vs stopped-textless vs stopped-only across tools; raw errors never
surface.

#### 5.1.3 Lifecycle generations, entry barrier, stop attribution, internal checkpoints

- Public `ViceSession.stateGeneration` (read-only monotonic counter) increments
  synchronously on start, stop, reset, run-from-idle, snapshot load/restore,
  build/identity change and disconnect. It **never resets or decrements**;
  snapshot restore increments it as well as resetting the separate control
  epoch/frames/stopwatch timing.
- Typed stop info `{seq:number, pc:number, registers:ViceRegisterMap, checkpoint (optional):number, checkpointKind (optional):
  'internal'|'user-exec'|'watchpoint'|'monitor-halt'|'entry'|'foreign',
  cause:'checkpoint'|'halt'|'timeout'|'abort',
  source:'target-checkpoint'|'user-checkpoint'|'watchpoint'|'monitor-halt'|
  'entry'|'foreign'|'timeout'|'abort'}`. Extend additive
  `VICE_SESSION_EVENT` payload (`stopInfo`) while keeping existing fields for
  desktop/IPC consumers with compatibility tests. Pair stop/checkpoint-info
  frames FIFO, support multiple checkpoint-info frames per stop, clear pending
  metadata on EXIT/RESUMED/new command, and guard state updates with
  generation/stopEpoch so stale async stops are discarded.
- Internal checkpoint registry:
  - Public `breakpoint`/`memory_watchpoint` operations manage user metadata and
    reject unknown IDs with actionable messages (MCP-010).
  - Internal `createInternalCheckpoint(owner, options)`/`deleteInternalCheckpoint`
    tracks every hidden checkpoint with ownership tag (`entry`, `frame`, `wait`,
    `run_until`, `profile`, `raster`, `audio`, `pal`, `performance`, `sprite`,
    `sid`, `replay`, `gameplay`). Internal checkpoints never appear in user
    breakpoint/watchpoint lists and are never removed by user tools; cleanup
    deletes only the caller's owned internal IDs.
  - All existing core subsystems migrate to the internal API, including
    `control.ts` (`Control.deleteCheckpoint` no longer calls public
    `removeBreakpoint`), `frames.ts`, `frameBudget.ts`, `rasterHeatmap.ts`,
    `palNtsc.ts`, `performanceRegression.ts`, `spriteConflicts.ts`,
    `sidAnalyzer.ts`, `replay.ts`, `gameplay.ts` and **`audio.ts`** (which
    currently calls `ViceClient.setCheckpoint`/`deleteCheckpoint` directly).
    Public `removeBreakpoint` validates local metadata before any VICE command,
    translates race `not exist` replies into the same actionable message and
    rejects IDs owned by the internal registry without calling VICE.
  - Public `memory_watchpoint remove` preserves the existing synthetic behavior
    for externally-created IDs VICE knows about, but first checks the local
    watchpoint groups, user breakpoints **and internal checkpoint registry**:
    an ID owned by an active internal checkpoint (including the hidden entry
    checkpoint) is rejected actionably and never deleted through the public
    path. Tests pin user synthetic removal, hidden-entry protection and
    `Control.deleteCheckpoint` migration.
  - Snapshot prepare/clear/rearm includes internal checkpoints: the snapshot
    helper captures the user breakpoints/watchpoints plus active owned internal
    hook descriptors (with ownership and rearm policy), clears all of them
    before `UNDUMP`, and re-arms them with fresh IDs through the registry after
    restore (or fails actionably if rearm fails). Public snapshot load/save
    rejects actionably while an in-flight tool owns an active internal
    checkpoint; the hidden entry barrier is never rearmed by snapshot restore.
- Entry/program barrier — exact lifecycle table (all callers):

| Caller / API | Who injects SYS/RUN | Hidden entry checkpoint | Who waits / removes | Returned state | `programStarted` |
|---|---|---|---|---|---|
| `ViceSession.start(options)` with `breakpointAddr` | none during start | armed as hidden internal `entry` checkpoint; not in user lists | caller via `runToEntry()` | `stopped` at monitor/BASIC READY | false |
| `ViceSession.start(options)` with `runAddress` and no `breakpointAddr` | start performs READY wait + `SYS <entry>` itself | none | none | `running` after program begins | true |
| `ViceSession.start(options)` BASIC monitor-loaded PRG without `runAddress` | `run()` performs `RUN` keyboard feed | none | `run()` feeds RUN and resumes | `stopped` from start with `basicRunPending`, then `running` from `run()` | false until `run()` |
| `runToEntry(timeoutMs)` (new core helper) | performs READY+SYS handshake if not yet injected | consumes the armed hidden entry stop, removes it from VICE and registry | helper removes checkpoint | `stopped` exactly at entry | true |
| `ViceSession.run()` stopped with hidden entry checkpoint | performs READY+SYS if needed | waits for hidden entry stop, deletes checkpoint, then resumes past it via raw resume | `run()` messages entry stop, removes checkpoint and resumes so same-PC cannot retrigger | `running` after program execution begins (stopped only if a later user/foreign stop occurs) | true |
| `ViceSession.run()` without entry checkpoint | READY+SYS if `runAddress` pending; BASIC `RUN` if `basicRunPending`; else resume | none | none | `running` (or stopped at an asynchronous later stop event) | true |
| `ViceSession.resumeCpu()` | none (hot-reload raw resume) | never injects, waits, consumes or deletes the entry checkpoint | none | `running` after resume reply | unchanged |
| `ViceSession.resetMachine()` | none | removes/clears pending entry checkpoint and clears `sysInjected`/`basicRunPending` (BASIC pending restored from last options) | API clears | `stopped` | false |
| Snapshot load/restore (`loadSnapshot`/`restorePreparedSnapshot`) | none | clears pending entry checkpoint and never re-arms it; restored program is initialized | F3 helper clears/rearms user+internal hooks | `stopped` at restored state | true when restored snapshot has verified build/identity, else false |
| `buildAndRun` (Run tool) | assembly: `startVice` path performs READY+SYS during `session.start`; BASIC: `runVice()` feeds RUN | none for assembly; none for BASIC | `buildAndRun` calls `runVice()` only for BASIC and returns after `run()` resume | `running` | true |
| `start` tool (Build & Debug) | `runToEntry()` performs READY+SYS | `session.start` arms hidden checkpoint; start tool calls `runToEntry()` which stops/consumes/removes it | start tool via `runToEntry()` | `stopped` at entry with `pc` entry | true |
| Isolated tools (gameplay, frame_budget, raster_heatmap, cpu_profile, performance_regression, sprite_conflicts, pal_ntsc_test, sid_analyzer, run_frames, snapshot_fork, sprite_mux_check, sid_compare) | `runToEntry()`/helper performs READY+SYS for C64 monitor-loaded PRG | hidden `entry` checkpoint; each tool calls `runToEntry()` once and removes it before timing/scenario frame 0 (cpu_profile before alignment/warmup) | tool/helper | `stopped` at entry before alignment/timing; snapshot-start targets restore initialized and skip entry wait | true after entry consumed, false until then |

  - `programStarted` means the program has actually passed its entry/start
    handshake (entry stop consumed, or SYS/RUN handshake delivered with
    program running); it is reset by `resetMachine`/`start`/`stop` and set to
    true by snapshot restore only when the snapshot carries a verified build
    identity. `run()` must not return before program execution begins and must
    consume/remove the hidden entry checkpoint so returning does not leave a
    same-PC retrigger.
  - `start` tool/isolated tools use `runToEntry()` (or an equivalent shared
    helper built on it); they no longer call the public `runUntil` path for the
    entry barrier. Public `run_until` (§5.1.4) operates on a stopped session
    and uses its own one-shot internal checkpoint.
  - Primary `run()` tests cover immediate `screen_text`, wait and register
    checks after return. Hidden entry checkpoint migration is documented in
    §10.2 and tested (breakpoint list excludes it; user remove cannot delete
    it; snapshot clear/rearm preserves only active hooks; stale stops
    discarded).
- Stop attribution: `run_until`, waits and frame steppers distinguish user
  breakpoint vs internal checkpoint vs foreign/unknown; internal bookkeeping
  never counts as a user breakpoint hit. `Control.deleteCheckpoint` is internal
  only.
Tests: stateGeneration increments on every edge including restore and never
resets; async stale stop discarded; internal checkpoint list isolation; public
remove unknown no VICE call; public remove internal/entry rejected; snapshot
clear/rearm of user+internal; public snapshot rejected while internal active;
exact lifecycle table for all callers; `run()` returns running past entry
without same-PC retrigger; `start` tool stopped at entry; isolated `cpu_profile`
consumes/removes entry via `runToEntry()` before alignment/warmup and snapshot
start skips entry wait; `resetMachine` clears timing/programStarted/entry; stop
info payload/IPC compatibility; fake client multi-event ordering + real VICE
probes.

#### 5.1.4 `run_until` auto-arm / immediate stop (MCP-006, MCP-013)

Replace `debug.ts` listener-only implementation with core stop operation:
- Requires stopped session (after liveness/state checks).
- If `address` supplied:
  - existing user execution breakpoint at `address`: reuse (`autoArmed:false`),
    do not remove later;
  - else arm hidden one-shot internal checkpoint at `address`
    (`autoArmed:true`), always remove in `finally` (never touches user
    checkpoints).
- Attach stop listener before resuming; resolve on **any** stop. Timeout halts
  CPU deterministically; cleanup listeners/timers/checkpoints for
  success/timeout/abort/error. Do not resume past a foreign stop.
- Result adds additively: `address (optional)`, `matchedAddress (optional): boolean` (present when
  address supplied; whether stopped PC == requested address),
  `cause:'requested-address'|'other-checkpoint'|'halt'|'monitor-halt'|
  'timeout'|'abort'`, `autoArmed`, `targetCheckpoint (optional)`,
  `autoCheckpointRemoved (optional)`, `stoppedByCheckpoint (optional)`. Existing fields (`reason`,
  `pc`, `elapsedMs`, registers) keep meaning. `reason` is `'breakpoint'` for
  any checkpoint stop (target/other/user/watchpoint), `'stopped'` for halt,
  `'timeout'` for deadline; `matchedAddress`/`cause` disambiguate.
- Matrix tests:
  | address | existing BP at target | stop source | result |
  |---|---|---|---|
  | provided | yes | target | reason breakpoint, matched true, autoArmed false, BP intact |
  | provided | no | target | reason breakpoint, matched true, autoArmed true, cleaned |
  | provided | any | other breakpoint/watchpoint | reason breakpoint, matched false, cause other-checkpoint, elapsed << timeout, target cleaned |
  | absent | n/a | any checkpoint | reason breakpoint, cause other-checkpoint |
  | absent | n/a | halt/stopped | reason stopped, cause halt |
  | timeout | any | none | reason timeout, cause timeout, halts, cleanup |
- Update manual; old test asserting timeout bug replaced.

#### 5.1.5 Freshness, edge waits, retries (MCP-012/017/018/019)

This section is the single normative definition of wait conditions, memory
spaces, edge behavior, granularity, freshness and retries; §7.1 and §7.2.2
reference it without redefining it.

`WaitCondition` types:
- Existing memory condition shape is preserved:
  `{type:'memory', address:0..65535, size:1|2, compare:
  'eq'|'ne'|'lt'|'lte'|'gt'|'gte'|'changed', value (optional):0..65535}` with
  `value` required unless `compare:'changed'`, value max `0xff` for size 1 and
  `0xffff` for size 2, and `address + size - 1 <= 0xffff`. Add optional space
  selectors `bank (optional): string` default `'default'` (VICE bank name such as `ram`,
  `io`, or a readable `banksAvailable()` name), `io (optional): true`, `colorRam (optional): true`;
  at most one selector per condition; conflicting selectors rejected before
  reads.
- Existing register condition unchanged:
  `{type:'register', register:'A'|'X'|'Y'|'SP'|'PC'|'FL', compare:same enum,
  value (optional):0..65535}` with value max `0xffff` for PC and `0xff` otherwise,
  required unless `changed`.
- `raster` (line 0..65535, optional cycle 0..65535), `frame` (frame integer
  ≥0), `expression` (non-empty string ≤255 UTF-8 bytes) unchanged.
- New `memoryHash`:
  `{type:'memoryHash', address:0..65535, length:1..4096, algorithm (optional):
  'fnv1a32'|'crc32'|'crc16ccitt'|'sha256' default 'fnv1a32', compare:
  'eq'|'ne'|'changed', expected (optional): string, bank (optional): string, io (optional): true,
  colorRam (optional): true}`. Default space rules match memory conditions; at most one
  selector; overflow `address + length - 1 <= 0xffff`; `expected` required
  for `eq`/`ne` and forbidden for `changed`; digest normalization accepts
  optional `0x`/case and must match exact algorithm width; `lt|lte|gt|gte`
  are rejected actionably. `changed` captures the baseline digest at wait
  start and succeeds when a later poll differs; no ordering comparisons for
  hashes. Space semantics use F1 (§5.4.2): `color` low-nibble normalized only
  on C64/C128 `$d800-$dbff`; `io` side-effect-free reads only, otherwise
  capability error; non-default spaces are host-evaluated frame-poll (never
  VICE expressions).

Edge contract (all tools and gameplay v1/v2):
- `memory`, `register`, `memoryHash` accept `edge (optional): 'rising'|'level'`,
  default **`'rising'`** for MCP tools and gameplay v1/v2. Rising: if the
  predicate is true at arm time, wait until it becomes false then true,
  honoring gates; `level`: existing already-true behavior. Edge applies to
  boolean predicate comparisons (`eq/ne/lt/lte/gt/gte` for memory/register;
  `eq/ne` for memoryHash); `compare:'changed'` is already transition-based and
  rejects explicit `edge` (its default edge is not applied).
- `memoryHash` `edge` applies only to `eq`/`ne`; `changed` rejects `edge`.
- `raster`, `frame`, `expression`: level only; supplying `edge` is rejected
  with an actionable error.
- Restored snapshots are initialized state: default rising still requires
  false→true after restore; `edge:'level'` observes already-true restored
  state. Document and test both.

Freshness/gates:
- `minFrames (optional): integer 0..3600` (default 0), `afterFrame (optional): integer >=0`
  (absolute server frame floor; default absent). Checked before `alreadyTrue`
  short-circuit; if condition is true but a gate is unmet, advance frames
  deterministically under the same deadline and recheck; results report
  `framesAdvanced`, `minFrameSatisfied`, `sessionGeneration`.
- `wait_for_condition` adds `maxFrames (optional): integer 1..3600` (no
  default; when set, exceeding fails with actionable error, no retry);
  `timeoutMs` keeps **1..300000 default 10000** (existing minimum 1 preserved)
  and bounds the whole call including retries/polls.
- Gameplay `maxFrames` remains the global scenario cap; `waitUntil`/
  `assertUntil` accept `minFrames` 0..3600 and `edge` additive in v1/v2;
  scenario v1/v2 isolated startup barrier (§7.2.2) eliminates pre-init stale
  waits.

Granularity and multi-condition matrix:
- Single condition or multi-set granularity:
  - `memory`/`register` in default space, and combinations of only
    `memory`/`register` default-space conditions → `'stop'` via combined VICE
    expression/checkpoint (combined expression ≤255 bytes; if exceeded,
    actionable error suggests sequential waits). Host verifies after stop.
  - Single `raster` or single `expression` → `'stop'` via existing raster/
    expression checkpoint.
  - Single `frame` → `'frame-poll'`.
  - Single `memoryHash` → `'frame-poll'`.
  - Multi-condition sets are allowed only when every member is one of
    `memory`, `register`, `memoryHash`, `frame`; `mode (optional): 'all'|'any'` default
    `'all'`; `mode` rejected with single `condition`. A multi-set is `'stop'`
    only when all members are default-space `memory`/`register`; otherwise
    (any `memoryHash`, `frame`, or non-default-space `memory`/`register`) it is
    `'frame-poll'`. Mixing `raster` or `expression` into a multi-set is
    rejected actionably suggesting sequential waits.
- Multi-condition request shape: XOR `condition` vs `conditions` (1..8), `mode`
  only with `conditions`. Frame-poll advances deterministic frame boundaries
  one by one (no free-running wall polling), checks host-side values and
  generation, reports `granularity:'frame-poll'` and `framesAdvanced`.
- Retry policy request `retry (optional): {maxAttempts (optional): integer 1..5 default 3 (total
  attempts including initial); falseStopRetries (optional): integer 0..5 default 2}`.
  This field is valid on `wait_for_condition` and on the `gameplay_test`
  request (`retry` applies to all scenario wait/assert waits; gameplay v1/v2
  both accept it as an additive request field). `maxAttempts:1,
  falseStopRetries:0` disables retries.
  - Retry only classified transient errors: stopwatch/position missing or
    transient text-monitor timeout/busy/disconnect during setup/read; and
    host-verified false stop (our stop fired while host conditions are false).
  - Before declaring a false stop, host-verify every host-verifiable condition
    at stopped state (all for `all`, one for `any`; expression/raster trusted
    from checkpoint stop). False stop: delete own internal checkpoint, record
    retry `reason:'condition-not-met-at-stop'`, re-arm and continue same
    deadline, up to `falseStopRetries`; exhaustion returns structured
    retry-limit failure (never timeout-safe success).
  - Never retry validation, capability, invalid range, foreign checkpoint,
    `maxFrames` or deliberate timeout; never reset the wall deadline. Internal
    resume between retry attempts is allowed; only the user-facing
    `resume:true`/leave-running behavior is deferred to final exit (never
    between attempts). Result `attempts` and `retries:[{attempt,
    reason:'stopwatch-read'|'position-read'|'transport-transient'|
    'session-generation-changed'|'condition-not-met-at-stop', detail (optional)}]`.
- Generation fence: capture `stateGeneration`; if changed before
  success/report, discard stale result and re-arm/re-evaluate within remaining
  deadline up to attempts; never report stale `conditionMet:true`.
- `resetMachine` resets control epoch/frames/stopwatch; isolated process entry
  stop is consumed before timing start.
- v1 scenario semantics: syntax remains accepted (all existing v1 scenarios
  parse), with additive optional `edge`/`minFrames` fields and additive
  memoryHash condition/assertion (§7.2.2); default behavior corrected to
  rising-edge/generation/retry/isolated startup barrier; escape
  `edge:'level'` for level waits; isolated barrier has no opt-out.
Result additions: `conditions` (array of `{index,type,met}`),
`matchedIndex`, `granularity:'stop'|'frame-poll'`, `framesAdvanced`,
`attempts`, `retries`, `minFrameSatisfied`, `sessionGeneration`; existing
fields preserved. Wait cost notes and frame-poll granularity documented.
Tests: matrices for edge/gates/granularity/multi/retry/generation; fragmented
stopwatch; stale reset RAM/restore semantics; repeated cold isolated gameplay
prologues; mixed-set rejection; maxFrames; no retry on foreign
checkpoint/timeout; cleanup every path; resume only final exit; retry opt-out
locations in both wait and gameplay.

#### 5.1.6 Gameplay isolated tool-use facts reused

- `gameplay.ts` already uses `control.vicState()` + RAM read; its screen
  decoder is unified with `screen_text` in §5.2.1 (no new parallel decoder).
- Existing profiler handling in gameplay stays; active budget support is
  specified in §6.2 and consumed by scenario `measure` in §7.2.2.

### 5.2 Screen text, screenshot geometry, capture/export

#### 5.2.1 Shared live screen decoder (MCP-001)

Extract one shared live screen decoder and glyph map used by `screen_text` and
gameplay `screenText` assertions. Current state: `state/vic.ts` exports
`decodeVicState` only (its mode has `ecm/bmm/mcm/den/rsel`; CSEL is absent and
is added/mapped from `$d016` bit 3); `gameplay.ts` has a duplicate
`decodeScreenCodes` (fixed 25×40, trims trailing spaces per row);
`debug.ts` has static `SCREEN_BASES` and a different `screenCodeToChar` glyph
map with no trimming. The shared helper replaces both duplicate decoders and
extends `VicState` with `csel` and the full raw register mapping; existing
tool tests are updated for the unified contract.

Unified response contract (single exact key list; `optional` omitted when not
applicable): `{text, rows, cols, base, baseHex, machine, source:'vic'|'static',
capability:'vic-live'|'static-default'|'explicit', bank, screenAddress,
charsetAddress, rowStart:0, rowCount:25, visibleRows, colStart, colCount,
stride:40, mode:{bitmap,multicolor,extendedColor,displayEnabled,rsel,csel,
scrollX,scrollY}, textValid, warnings, vdcUnsupported (optional):boolean}`.
Existing `{text, rows, cols, base}` keys are preserved: `base` remains the
existing numeric 0..65535 matrix address (no breaking change to v3
consumers), and additive `baseHex` is that same address formatted per §8.1
(`$` + lowercase 4-digit hex). `source` mirrors the resolved decode path
(`'vic'` for live C64/C128 VIC-II/Ie registers, `'static'` for non-VIC defaults
or explicit static reads) and is never `'auto'`. `vdcUnsupported` is present
exactly when `machine==='c128'` and the live display is VDC 80-col (undecoded;
value `true`, `textValid:false`, capability warning); it is omitted for C128
VIC-IIe 40-col and all other machines. `screenAddress` and `charsetAddress` are
numeric addresses; `bank` is the resolved bank base. `text` uses one C64 glyph
table (0..31 `@A-Z[£]↑←`, 32..63 ASCII, 64..95 `@A-Z[£]↑←`, 96..127
`` `a-z{|}~ ``), maps 128..255 by masking bit 7, and right-trims trailing
spaces on every row. `textValid` is `true` only for C64/C128 live text mode
with DEN=1 and default charset glyph representation; it is `false` (with a
warning) for bitmap, multicolor, extended-color, DEN=0, custom charset glyph
approximations, and non-VIC static defaults.

C64/C128 VIC-II/Ie live path:
- Resolve VIC bank `$dd00 & 3` (`3 - (dd00 & 3)` 16 KiB bank base), screen
  offset from `$d018` bits 7..4, charset offset bits 3..1, display mode bits
  from `$d011/$d016`; read the full logical screen with stride 40 per row
  using 4096-byte chunk reads (one `withResume`).
- CSEL=0: read 40-byte row stride but return visible columns 1..38:
  `colStart:1`, `colCount:38`, `cols:38`, `stride:40`; `text` rows contain 38
  visible chars with no hidden trailing columns. CSEL=1: `colStart:0`,
  `colCount:40`, `cols:40`, `stride:40`. `csel` is exposed in `mode` from
  `$d016` bit 3.
- RSEL=0: keep `rows:25` logical rows (partial row 0 bottom 4 lines and row
  24 top 4 lines); report `visibleRows:24`, `mode.rsel:false`, warning; do not
  drop rows. RSEL=1 reports `visibleRows:25`.
- Warnings: bitmap/MCM/ECM modes (`text` is best-effort screen-code mapping,
  not glyph truth; `textValid:false`), DEN=0 (`textValid:false`), custom
  charset (`textValid:false`, glyph table fixed to ASCII approximations;
  decoding is screen-code based, not glyph rendering), character-ROM overlap
  (screen matrix in ROM window read through translated ROM bank or warning).
- C128: supports VIC-IIe 40-col path; VDC 80-col is not decoded — capability
  warning with exact `vdcUnsupported:true`, `textValid:false` (key present only
  for this case), never pretends VDC text.
- Non-VIC machines: `source:'auto'` uses the shared static defaults
  (`SCREEN_BASES` tables: vic20 22×23 base `$1e00`, pet 40×25 base `$8000`,
  plus4 40×25 base `$0c00`) with `capability:'static-default'`,
  `source:'static'`, `textValid:false`, warning that VIC-I/CRTC/TED
  relocation is not decoded; `source:'vic'` errors on them.
- Request args (strict): `source (optional):'auto'|'vic'|'static'` default auto;
  `base (optional)` 0..65535, `cols (optional)` 1..64, `rows (optional)` 1..32 only for static/default
  override; reject hardware overrides with `source:'vic'`; validate
  `base + rows*cols - 1 <= 0xffff`. Explicit static sets
  `capability:'explicit'`, `textValid:false` unless text mode/default glyph
  override is proven; response `source` is always the resolved `'vic'|'static'`.
- Gameplay `screenText` uses the same helper result text; non-VIC behavior
  aligned with tool docs/tests.
Tests: real VICE C64 screen at `$2000`/`$d018=$8A`; bank/charset relocation;
CSEL 38 slice; RSEL metadata; static/non-VIC warnings; C128 VDC warning;
gameplay assertion at relocated screen; unified glyph/trim/trailing-space
tests across `screen_text` and gameplay; existing `screen_text` tests keep
numeric `base` and are updated additively for `baseHex`, `source`, optional
`vdcUnsupported` and trimmed rows; migration test pins numeric `base`
compatibility.

#### 5.2.2 Display geometry, crop modes and C128/NTSC (MCP-011 + new)

Refactor display decode into raw geometry + pure crop resolver (`capture.ts` /
shared `display.ts`) used by `refreshScreenshot`. `ViceDisplay` retains raw
debug buffer metadata (`debugWidth`, `debugHeight`, `offsetX`, `offsetY`,
`innerWidth`, `innerHeight`, `states`, consumed header dimensions). The
resolver validates consumed header dimensions; an unexpected header returns a
structured capability error rather than a wrong crop.

Crop modes (public `crop` values are `'standard'|'legacy'|'full'|'active'`
for C64/C128 and `'native'` for VIC-20/PET/Plus4; C64/C128 omitted default is
`'standard'`, non-VIC omitted default is `'native'`):

| Machine / crop | Output view | Geometry / raster window |
|---|---|---|
| C64 PAL `standard` | 320×200 | top `header.offsetY - 1` (nominal top raster line 51, debug row 50); `topRasterLine:51`, `bottomRasterLine:250`, `rows:200`, `cols:320` |
| C64 PAL `legacy` | 320×200 | top `header.offsetY` (nominal raster lines 52..251, debug buffer rows 51..250); `topRasterLine:52`, `bottomRasterLine:251` |
| C64 PAL `active` | 320×200 when RSEL=1; 320×192 when RSEL=0 | 200 rows when RSEL=1 starting at standard top (`topRasterLine:51`); 192 rows when RSEL=0 with top `standard+4` (nominal top raster line 55); `bottomRasterLine = topRasterLine + rows - 1` |
| C64 PAL `full` | 504×312 | raw debug buffer; `topRasterLine:null`, `bottomRasterLine:null` (sidecar `rasterWindow:null`) |
| C64 NTSC `standard` / `legacy` | 320×200 | aligned top = consumed `header.offsetY` (nominal raster 31); Phase 0 real-VICE test pins absolute traversal; unexpected header capability error; `bottomRasterLine = topRasterLine + rows - 1` |
| C64 NTSC `active` | 320×200 when RSEL=1; 320×192 when RSEL=0 | 192 rows when RSEL=0 with top `standard+4`; `bottomRasterLine = topRasterLine + rows - 1` |
| C64 NTSC `full` | 520×263 | raw debug buffer; `topRasterLine:null`, `bottomRasterLine:null` (sidecar `rasterWindow:null`) |
| C128 `standard` | 320×200 | spawn `x128` with `-VICIIborders 3`; normalize to 320×200 VIC-IIe 40-col window (Phase 0 verifies pixel alignment); failure returns structured capability error for `standard` telling callers to use `legacy`/`full`, no silent alternate; `topRasterLine:null`/`bottomRasterLine:null` (pixel-normalized, sidecar `rasterWindow:null`) |
| C128 `legacy` | 384×272 | old native window; `topRasterLine:null`, `bottomRasterLine:null` (sidecar `rasterWindow:null`) |
| C128 `full` | 384×272 | raw debug buffer; `topRasterLine:null`, `bottomRasterLine:null` (sidecar `rasterWindow:null`) |
| C128 `active` | 304×192 | 38 cols × 24 rows inside the normalized 320×200 window when supported; otherwise capability error; VDC 80-col unsupported with capability warning; `topRasterLine:null`, `bottomRasterLine:null` (sidecar `rasterWindow:null`) |
| VIC-20 `native` | 568×284 | native dimensions only; `crop.mode:'native'`, `topRasterLine:null`, `bottomRasterLine:null` (sidecar `rasterWindow:null`) |
| PET `native` | 704×266 | native dimensions only; `topRasterLine:null`, `bottomRasterLine:null` (sidecar `rasterWindow:null`) |
| Plus4 `native` | 384×288 | native dimensions only; `topRasterLine:null`, `bottomRasterLine:null` (sidecar `rasterWindow:null`) |

- For non-VIC machines `standard`, `legacy`, `active`, `full` are rejected
  actionably; `native` is the only valid mode. Result crop metadata has no
  `rasterWindow` key and reports `topRasterLine:null, bottomRasterLine:null`;
  the capture sidecar records `rasterWindow:null` for those rows.
  `capture_region` keeps its capability error on non-C64/C128.
- `screen_text` separates text visibility (CSEL/RSEL metadata) from pixel crop
  modes; 24/38-row actual pixel crops are expressed by `active` for C64/C128.
- Result crop metadata shape is exactly `{mode, topRasterLine:number|null,
  bottomRasterLine:number|null, rows, cols}`; it never contains a
  `rasterWindow` key. `topRasterLine` and `bottomRasterLine` are 1-based/raster-line
  numbers for C64 modes with a nominal raster window, and both are null for C64
  `full`, pixel-normalized C128, and non-VIC native modes. Whenever
  `topRasterLine` is non-null, `bottomRasterLine = topRasterLine + rows - 1`.
  `display` geometry and raw header values are persisted in the capture sidecar
  metadata, not added as required result keys.
- Capture sidecar metadata source (normative): every MCP export
  (`screenshot`/`capture_region` with `export:true` or `exportPath`, and
  `screenshot_sequence` capture files) writes a companion JSON file next to
  the PNG named `<png-filename>.crop.json` with
  `{schemaVersion:1, machine, videoStandard, crop:{mode,topRasterLine,
  bottomRasterLine,rows,cols}, display:{debugWidth,debugHeight,offsetX,offsetY,
  innerWidth,innerHeight}, rasterWindow:null|{topRasterLine,bottomRasterLine,
  rows,cols}}`. `rasterWindow` is sidecar-only (never a tool result key): it is
  `{topRasterLine,bottomRasterLine,rows,cols}` using the crop values when
  `crop.topRasterLine` is non-null, else `null` for C64 `full`, C128
  pixel-normalized and non-VIC native rows. `screen_diff` loads the sibling sidecar for each input path;
  it includes `crop`/`display` metadata in its result only when both sides have
  valid schemaVersion 1 sidecars, otherwise it omits crop metadata and emits
  warning `crop-metadata-unavailable`; it never guesses crop from PNG pixels.
  Artifact pruning treats a `<png>.crop.json` sidecar as owned by its PNG and
  removes it only with that PNG. Cache `frames/` and project exports both
  write sidecars; hit fixtures without sidecars are handled by the warning.

Consumers and migration:
- `refreshScreenshot({crop})` uses session machine/video standard; default
  `'standard'` for C64/C128 and `'native'` for others.
- `screenshot`/`capture_region`: accept the crop values in §5.2.3, exact
  response and export contract in §5.2.3, always return crop metadata;
  `capture_region` coordinates are relative to the resulting view dimensions
  (`standard`/`legacy` 320×200; `active` 304×192 for C128 38/24, 320×192 for
  C64 RSEL=0, 320×200 otherwise; `full` debug dimensions; C128 standard
  320×200), and region bounds are validated against that view before capture.
- `screenshot_sequence`: manifest records `cropMode` (`'standard'` for new
  captures) and geometry per capture; old manifests missing `cropMode` are
  accepted by strict readers with effective `'legacy'` metadata; no project
  bulk export in v4 (cache frames + manifest already exported). Tests pin
  strict-reader migration.
- `gameplay_test`: captures/evidence use standard crop; result/evidence
  records crop metadata.
- `replay`: **v1 schemaVersion accepts optional additive
  `cropMode (optional): 'legacy'|'standard'`**. New v1 recordings default `'standard'`
  and record it; when verifying/replaying an old v1 manifest without
  `cropMode`, effective crop is `'legacy'` for compatibility; explicit
  `cropMode` is used for `screenSha256` checkpoints/captures. v1 rejects only
  v2 `repeat`/`everyFrames`. v2 requires/records `cropMode` default
  `'standard'`. The same rule applies to replay screen checks and migration
  tests.
- `pal_ntsc_test`: screenshots/diffs use standard; no stored baseline; docs
  note visual shift.
- `visual_regression`: baseline crop only; manifest adds optional
  `cropMode (optional):'legacy'|'standard'` (old missing = `'legacy'`); approve uses
  `crop (optional):'standard'|'legacy'` default `'standard'` and records it; compare
  always uses the baseline's `cropMode` for live capture; compare has **no**
  `crop` override (schema/parse rejects it); mismatch is impossible; old
  baselines compare unchanged legacy; strict baseline manifest migration tests
  accept `cropMode` and reject unknown fields.
- `screen_diff`: sidecar rule above.
- `sprite_conflicts`: uses shared VIC-II geometry and video standard; fix
  NTSC visible window and RSEL metadata; real-VICE NTSC test.
Tests: pure crop resolver vectors for PAL/NTSC/C128/native/active; real-VICE
PAL row-color probe standard row0/raster51..row24/raster250 and legacy raster
lines 52..251; NTSC absolute traversal; header mismatch capability error;
CSEL/RSEL metadata; C128 standard/borders3 succeeds or recorded capability
error; C128 active/native dimensions; non-VIC truthful dimensions and mode
errors; sidecar emission and screen_diff discovery/warning; strict-reader
migrations for visual/replay/screenshot_sequence; sprite conflicts geometry;
consumer metadata/migration tests.

#### 5.2.3 Screenshot/capture export (MCP-003 + ENH-006)

Strict request schemas:
- `screenshot`: `{export (optional): boolean default false, exportPath (optional): string,
  includeImage (optional): boolean default true, crop (optional): 'standard'|'legacy'|'full'|'active'|'native'
  (default 'standard' for C64/C128, 'native' for others), overwrite (optional): boolean
  default false}`.
- `capture_region`: `{x: integer 0..(view.cols-1), y: integer
  0..(view.rows-1), width: integer 1..view.cols, height: integer
  1..view.rows, scale: integer 1..8 default 1}` plus the same
  `export/exportPath/includeImage/crop/overwrite` options. Bounds
  `x + width <= view.cols`, `y + height <= view.rows` are validated against
  the selected crop's resulting view dimensions from §5.2.2; non-C64/C128
  `capture_region` returns its capability error before capture.
- Crop-mode validation is strict per machine: on C64/C128 accepted values are
  `standard|legacy|full|active` and `native` is rejected with an actionable
  error; on VIC-20/PET/Plus4 only `native` is accepted (the default) and
  `standard|legacy|full|active` are rejected with an actionable capability
  error. `capture_region` is supported only on C64/C128 and rejects `native`.
- `overwrite` is accepted only together with `exportPath`; supplying it
  otherwise is a validation error. `includeImage:false` with neither
  `export:true` nor `exportPath` supplied is rejected actionably.
- `exportPath` validation: project-relative `.png` file, dynamic `write`
  preflight before any capture/read; F5 confinement (no traversal, absolute,
  NUL, `.git`, symlink, non-regular target). Existing target is refused before
  capture when `overwrite:false`; `overwrite:true` writes temp + atomic rename
  with mode 0600 replacing the target. Cache `export:true` uses `frames/`
  unique name and requires only read; when both flags are present preflight
  both before capture.
- No request `path` alias; use `exportPath`.

Exact response keys (`screenshot`):
- Always: `width`, `height` (output PNG dimensions; full view dimensions for
  screenshot), `machine`, `videoStandard`, `crop:{mode, topRasterLine:
  number|null, bottomRasterLine:number|null, rows, cols}` (no `rasterWindow`
  result key; `rasterWindow` is sidecar-only per §5.2.2).
- `__mcpImage: {data,mimeType:'image/png'}` present iff `includeImage` is true;
  omitted entirely when false.
- `artifactPath` and `artifact:{id, kind:'frames', path, bytes, sha256,
  createdAt}` present iff `export:true`.
- `exportPath` and `export:{path, bytes, sha256}` present iff `exportPath` is
  supplied.
- Every exported PNG has its sibling `<png-filename>.crop.json` sidecar per
  §5.2.2; sidecar write uses the same atomic writer and is included in export
  preflight.
- `capture_region` returns the same keys plus `region:{x,y,width,height}`,
  `scale`, and uses `__mcpImages:[{data,mimeType:'image/png'}]` iff
  `includeImage` is true; `width` and `height` are the scaled output
  dimensions (`region.width * scale`, `region.height * scale`). It includes the
  same optional artifact/export fields under the same conditions. Cache export
  uses hardened F5; region captures do not modify running state beyond
  `withResume`.

- `screenshot_sequence` manifest additive fields only; old manifests missing
  `cropMode` are accepted with effective legacy metadata; no `exportPath` in
  v4.
Tests: default/capture exact keys and metadata, `includeImage:false` without
export rejection, cache export file/hash/dims/sidecar, project export
permission error exact `--project-write`, traversal/symlink/non-regular/
overwrite pre-capture refusal, overwrite atomic replace, crop
standard/legacy/full/active/native geometry and region bounds per mode, C128
export, non-VIC screenshot native and capture rejection (native rejected on
C64/C128; standard/legacy/full/active rejected on non-VIC), result crop has no
`rasterWindow` and native/top-null modes report `topRasterLine:null,
bottomRasterLine:null` while sidecar `rasterWindow:null`, real-VICE bytes and
sidecar discovery.

### 5.3 Quick safety/correctness fixes

#### 5.3.1 Immediate `cpu_profile` attribution honesty (MCP-004 part 1)

Immediate Phase 1 fix before the Phase 2 chis migration:
- Range-limit symbol mapping to verified build PRG payload range; never map
  out-of-range/context addresses (`$FCE2`, IO_END, reset contexts) to program
  symbols.
- Add result metadata `attribution:'vice-function-context'`,
  `contextRows` raw mapping info and warnings explaining VICE 3.9
  `profile flat` uses call contexts (JS/IRQ/RESET destination), not
  instruction PCs; map in-range contexts to symbols, omit/warn out-of-range
  context rows; never invent attribution.
- Shared helper used by performance/gameplay profile metrics; they carry
  `attribution` and warnings until chis replacement.
Tests: synthetic profile text with fce2/out-of-range + in-range rows; real
VICE reproduction CPU at `$4004` gives warning, no false IO_END symbol;
existing profile tests updated additively.

#### 5.3.2 SID audio actual seconds (MCP-008)

- `recordSidAudio` result keeps `seconds` but sets it to
  `wavDataBytes / wav.byteRate` (sample-accurate actual WAV data duration);
  add `nominalSeconds = frames / refreshHz`, `sampleFrames = dataBytes /
  (channels * bits/8)`, `nominalSampleFrames = round(frames * sampleRate /
  refreshHz)`, and `preambleSamples = sampleFrames - nominalSampleFrames`;
  `frames` remains requested frames. Result always includes
  `warnings: string[]`; if `abs(seconds - nominalSeconds) > 1 / refreshHz`
  include warning `actual-duration-differs-from-nominal` (no error).
- Propagate the same fields into `sid_analyzer` audio result and into
  `sid_compare` audio artifacts.
- Validation uses actual duration; tests: 1/5/50-frame real/synthetic WAV
  (1 PAL frame data 3328 B = 0.034667 s actual vs nominal `1/50.125 =
  0.019950 s`), exact formula assertions, analyzer fixture, warning presence/
  absence.

#### 5.3.3 Watchpoint leak/rollback (MCP-009)

- Metadata notify/listener exceptions must not abort add after VICE created a
  group; wrap notification; rollback newly created group on any post-add
  failure (delete VICE group + metadata); never affect other groups; verify
  cleanup succeeds before throwing; no residual `wp-*` before/after sequence.
Tests: listener throw/post-add list failure/rollback/unaffected groups/repeated
failed adds.

#### 5.3.4 Breakpoint removal validation (MCP-010)

Split public/internal APIs in §5.1.3:
- Public `breakpoint remove` prechecks local metadata, never calls VICE for
  unknown ID; actionable sentence naming ID and list; race VICE `not exist`
  translated similarly; watchpoint/execution cross-type messages preserved.
  Public memory watchpoint remove also rejects IDs owned by the internal
  registry (including the hidden entry checkpoint) before any VICE call while
  preserving existing external synthetic-ID deletion for IDs VICE knows.
- Internal callers use `deleteInternalCheckpoint`, including
  `Control.deleteCheckpoint`, `audio.ts` and the hidden entry barrier; tests
  prove frame/wait/profile/raster/pal/performance/sprite/sid/audio/replay/
  gameplay cleanup still works (no regression from validation).
- Public list unaffected; externally-created untracked monitor checkpoints
  remain removable through the existing synthetic watchpoint path (documented)
  unless they collide with a registered internal ID.

### 5.4 Phase 1 foundations consumed by Phases 2–6

#### 5.4.1 Hardened artifact/confinement writer + orphan sweep (F5)

- In `ArtifactStore`/shared helper:
  - `resolveWrite` rejects `.git` segment, NUL, traversal, final symlink or
    existing non-regular target; validates realpath ancestor inside root;
    atomic temp+rename 0600, mkdir 0700; no overwrite unless explicit. The
    project-write error changes from `--project-write or --full` to the
    canonical `... requires the write permission; start the server with
    --project-write.` with all existing tests updated; `--full` still grants
    the permission but is not advertised in write errors.
  - Shared `writeProjectExport(projectDir, relativePath, bytes, {overwrite})`
    preflights parent chain (no symlink, no `.git`), rejects directories when
    a file is expected, stages temp in target directory, atomic rename;
    supports directory bundle export with temp dir + rename strategy and
    partial failure cleanup/rollback (no orphan temp). Existing target refusal
    is preflight before any capture/spawn; overwrite replaces atomically.
  - Sidecar/capture/report/baseline writers all use the helper.
  - Existing performance/testReport/replay/gameplay writers migrated to the
    helper; no behavior break beyond the canonical error string.
- Startup/session orphan cleanup: remove stale temp files/dirs owned by tool
  naming prefix in artifact root and temp dirs older than current process
  startup; never delete user files; check available disk before report writes
  and return actionable disk-full error after cleanup.
Tests: `.git`/symlink/non-regular/traversal cases for cache and project,
canonical write error exact, atomic temp cleanup, concurrent no-clobber, report
bundle rollback, overwrite atomic replace, disk-full injection, orphan sweep
fixture.

#### 5.4.2 Memory hash and space primitives (F1)

Implement pure `checksum.ts` + shared space reader (used in §7.1, §5.1.5,
§6.3.2/§6.3.3 checks/invariants and §7.2.2 gameplay assertions):
- Algorithms and exact vectors (`123456789`):
  - `fnv1a32`: offset `0x811c9dc5`, prime `0x01000193`, XOR then 32-bit
    multiply; digest 8 hex lowercase; vector `bb86b11c`.
  - `crc32`: IEEE reflected `0xedb88320`, init/xorout `0xffffffff`; 8 hex;
    vector `cbf43926`.
  - `crc16ccitt`: **CRC-16/CCITT-FALSE** poly `0x1021`, init `0xffff`,
    refin/refout false, xorout 0; 4 hex; vector `29b1`.
  - `sha256`: FIPS 180-4; 64 hex lowercase; vector
    `15e2b0d3c33891ebb0f1ef609ec419420c20e320ce94c65fbc8c3312448eb225`.
- Digest input is exactly ascending addresses `address..address+length-1`
  (no address/length framing); length 1..65536; end inclusive; overflow test is
  `address + length - 1 <= 0xffff` (so a one-byte range at `$ffff` is valid);
  out-of-range rejected. Chunk reads ≤4096 bytes over `Buffer`/`Uint8Array`,
  one `withResume` (resume once at end), no partial digest on failure.
- Expected digest normalization: accepts optional `0x` prefix and upper/lower
  case, must be exact width for the algorithm (8/8/4/64 hex), normalizes to
  lowercase; invalid digest is an actionable validation error before reads.
- Space selector contract (all consumers: memory_checksum, memory_compare,
  memoryHash conditions/assertions, run_frames/snapshot_fork checks/invariants):
  - default `bank:'default'`; aliases `io:true` (= bank `'io'`) and
    `colorRam:true` (= `'color'`); at most one selector; conflicting selectors
    rejected before reads.
  - `color` allowed only C64/C128, absolute address range within
    `$d800..$dbff`, value normalized `byte & 0x0f`; result
    `normalized:'low-nibble'` (or null outside color), `space:'color'`.
  - any VICE `banksAvailable()` bank name accepted if readable; unknown bank
    errors listing available banks.
  - `io` reads use side-effect-free VICE monitor read path verified in spike
    0.5; write-only VIC/SID latches return last latch where applicable, else
    capability error; caveat documented.
  - result echoes `space` (`'default'|'ram'|'io'|'color'|<bank>`), `bank`
    actual name, `address`, `end` inclusive, `length`, `bytesRead`.
- `memoryHash` condition/checksum/compare/gameplay hash assertions use the same
  reader; `assert_memory` stays RAM/default-byte semantics (does not gain
  spaces).
Tests: all vectors + all-zero/all-FF + chunk boundaries 4095/4096/4097 +
64 KiB; overflow boundary one-byte `$ffff` accepted and `$ffff` length 2
rejected; digest normalization/error; error messages; spaces; color
normalization; chunk read count; fake withResume resume-once.

#### 5.4.3 Replay event schema/expansion shared core (F2)

- Extract `ReplayEvent` validation, compact `repeat`/`everyFrames` expansion,
  ordering and synthetic press release helpers into shared core used by
  `input_replay` v1/v2, `run_frames`, `snapshot_fork`, and gameplay input
  steps.
- Rules in §7.3; Phase 1 lands core + unit tests including v1/v2 validation,
  press overlap/collision, expanded cap 1,000,000, JSON cap 16 MiB and
  deterministic compact serialization; public tool wiring lands in Phase 3.

#### 5.4.4 Snapshot prepare/restore + sidModel plumbing (F3)

- Extract existing `loadSnapshot` verification (manifest/hash/size/schema,
  machine/videoStandard/model/build) into reusable `prepareSnapshot` +
  `restorePreparedSnapshot(session, control, prepared)`.
- Snapshot restore uses the F7 registry: capture user breakpoints/watchpoints
  plus active owned internal hooks, clear all before `UNDUMP`, re-arm after
  restore with fresh IDs, and never re-arm a pending hidden entry checkpoint.
  Public snapshot load/save rejects while an in-flight tool owns an active
  internal checkpoint. Restore increments `stateGeneration` (never resets it),
  resets control epoch/frame/stopwatch, joyport cache and held inputs, sets
  running build state before undump for fresh workers; snapshot temp copy 0600
  created by callers; `programStarted` true when restored snapshot carries a
  verified build identity else false.
- Add additive snapshot manifest field `sidModel (optional): '6581'|'8580'|'8580-digiboost'`
  (old snapshots absent = unknown warning; no assumed model). Existing
  `viceVersion (optional)` metadata is retained/read as already written by v3
  (pre-existing optional metadata, not additive; missing warns); existing
  `model` is the VICE machine model and is distinct from SID `sidModel`; verify
  compatibility; never bypass hash checks.
- Add FL normalization helper `normalizeCpuFlags(fl) = fl & ~0x20` used by
  fork/replay comparisons; document.
- `sidModel` plumbing: spawn arg order pinned `-model <machine>` before
  `-sidmodel <id>`; decode `SidModel`/`SidEngine` resources distinguishing
  0=6581, 1=8580, 2=8580-digiboost; add `sidModel` start option optional;
  reuse for `sid_compare` model runs and tests.
Tests: prepare/restore fake + real VICE; hash mismatch/refusal; FL mask;
model flags/argument order; old snapshot absent sidModel warning; active
internal checkpoint snapshot clear/rearm and public rejection; generation
increment on restore; pending entry not rearmed.

#### 5.4.5 Report bundle manifest/classifier (F4)

- Shared report manifest types/classifier from §2.2 supporting all **6**
  kinds: `test_report`, `gameplay_test`, `run_frames`, `snapshot_fork`,
  `sid_compare`, `sprite_mux_check`; validate `ReportManifestCore` and
  kind-specific required fields; legacy test_report/gameplay classification
  and status mapping; malformed warnings.
- One classifier used by `test_report` list/export, `artifact`
  list/inspect/prune, and retention; only `test_report` bundles are eligible
  for deterministic retention/prune; all other kinds and their assets/evidence
  are protected by default.
- Manifest writers for all report kinds write flat
  `reports/<runId>/report.json` (+ `progress.json`/`progress.jsonl` where
  applicable, `assets/**` for binaries) using the deterministic hash rule in
  §2.2; `exportPath` copies compact report atomically via F5.
- Phase 1 tests for shape classification/status mapping/legacy fallback/
  malformed warnings/canonical hashing/retention protection; full consumers
  Phase 4/5.

#### 5.4.6 Cancellation/timeout helpers (F6)

- `McpServer` existing cancellation behavior is preserved (§2.4):
  `McpToolContext.signal` is already required; server creates per-request
  `AbortController`, aborts on `notifications/cancelled` while in flight,
  waits for the tool promise/cleanup, returns the existing JSON-RPC tool-error
  result `isError:true` text `Run cancelled.` after the tool resolves, and
  serializes the next queued tool behind cleanup; `dispose()` aborts all,
  awaits the queue chain and disposes the session. No response suppression is
  introduced.
- Shared `createWallDeadline(ms)` and `raceAbort` helpers used by long tools;
  every large loop, frame chunk and monitor wait checks `ctx.signal` and
  checks timeout without issuing unbounded post-deadline monitor calls;
  cleanup always runs in `finally` with 10 s grace.
- Tests: existing server cancellation tests (result `Run cancelled.` after
  tool resolves, queue cleanup, next queued tool runs, disconnect aborts)
  remain green; add cooperative abort checks in long tools, partial
  report/progress write on cancel, timeout structured result, direct
  pre-aborted signal structured status cancelled, no stray children/temp/
  checkpoints, and no post-timeout monitor calls.

---

## 6. Phase 2 — Observation, budgets and scale

### 6.1 Steady-state profiling and honest raster heatmaps (ENH-002 + MCP-004)

#### 6.1.1 `cpu_profile` contract

Strict request (existing fields retained with existing caps):
- `frames`: integer 1..1000 default 1.
- `perFrame`: boolean default false; when true, `frames` must be ≤32 (existing
  per-frame limit).
- `top`: integer 1..500 default 50.
- `resume`: boolean default false; valid only for `target:'primary'`
  (`target:'isolated'` rejects `resume:true`).
- `warmupFrames`: integer 0..120 default 0.
- `target`: `'primary'|'isolated'` default `'primary'`.
- `source`: `'last_build'|'build_id'` default `'last_build'`; valid only with
  target isolated; `buildId` string required iff `source:'build_id'` and
  rejected otherwise; primary rejects `source`, `buildId` and `snapshot`.
- `snapshot`: string (cache name or permitted `.vsf` path); valid only with
  `target:'isolated'`; dynamic `emulator-write` preflight before spawn;
  snapshot and explicit `source`/`buildId` are mutually exclusive; snapshot
  manifest build/labels are verified through F3.
- `method`: `'auto'|'chis'|'vice'` default `'auto'`.
- `irqRanges` XOR `irqSymbols` (both omitted = no IRQ separation; both
  supplied rejected actionably):
  - `irqRanges`: array 1..8 of `{start: integer 0..65535, end: integer
    0..65535, label: string 1..48}` with `start <= end`; inclusive ranges.
  - `irqSymbols`: array 1..8 of non-empty symbol names resolved from the
    verified build labels; unknown/ambiguous symbol is a preflight error; each
    resolves to range start = label address, end = next higher label address
    minus 1 (or verified PRG payload end), inclusive; label defaults to the
    symbol name. Resolved ranges are sorted by start then label.
- `timeoutMs`: integer 1000..300000 default 120000 (§2.4).

Method matrix (exact):
- `chis`: requires text monitor and working chis; fails with actionable
  capability error if the text monitor is missing or chis is unsupported.
  Never falls back.
- `vice`: legacy VICE `profile flat`; requires text monitor; range-filtered
  attribution with `attributionMethod:'vice-function-context'` and
  explanation warning. Never maps `$FCE2`/IO_END/out-of-range contexts to
  program symbols.
- `auto` (default): uses chis when text monitor is present and chis succeeds.
  If chis is unsupported or fails, falls back to range-filtered `vice` with
  warning `chis-unavailable` and attribution `vice-function-context`. If no
  text monitor is available at all, returns an actionable capability error
  (profiling cannot run). Never mixes chis and vice semantics in one result;
  `methodUsed` states which ran.

Sampling/attribution (exact):
- Isolated targets consume/remove the hidden entry checkpoint once via
  `runToEntry()` before boundary alignment and warmup; snapshot targets restore
  initialized state and skip entry wait. Align to boundary, advance
  `warmupFrames` complete frames before enabling profile/chis capture; snapshot
  targets restore first then warmup; profile epoch starts after warmup and is
  always turned off in `finally`.
- Chis: drain in chunks of ≤4096 rows and ≤1 MiB reply bytes (never close the
  sidecar); samples are instruction-start timestamps. `MAX_INSTRUCTION_SPAN_CYCLES
  = 7`: the delta from a sample to the next sample is attributed to the
  instruction at its start when ≤7 cycles; gaps >7 cycles are added to
  `unattributedGapCycles` and are not attributed. A boundary-spanning
  instruction keeps its full delta in the routine/bucket of its start and
  contributes to `spanningCyclesCarried`; no cycles are silently dropped.
  Samples/routines are range-limited to the verified build PRG payload;
  out-of-range samples/routines are excluded, counted and warned. IRQ ranges
  classify routines whose start address lies in a declared range as
  `irq:'irq'`; other verified program routines are `'main'`; `'unattributed'`
  is used for any unresolved row emitted from VICE context filtering.
- Vice: parse `profile flat` rows and range-filter contexts to the verified
  PRG payload; expose raw context rows in `viceContext` mapped by
  `'address-range'` or `'unresolved'`; relabel VICE percentages as context
  percentages; IRQ separation uses the same declared ranges when a row
  address lies inside a range (otherwise `irq:'main'`), never stack-based.
- Per-frame mode (`perFrame:true`) preserves existing aggregate fields plus
  per-frame `frame`, `totalCycles`, `profiledCycles`, `routines`, `coverage`,
  `methodUsed` and `warnings`; caps remain frames≤32. `top` caps emitted
  `routines` sorted by descending selfCycles (tie address ascending); coverage,
  samples and IRQ totals cover all samples before the top cap. `warmupFrames`
  and `framesRequested` report requested values; `frames` (existing field)
  reports frames actually advanced.
- Result (all keys present; numbers are JSON numbers or explicit `null`, never
  omitted):
  - `status`: `'completed'|'failed'|'timeout'|'cancelled'`
  - `ok`: boolean (`status==='completed'` and `error` null)
  - `build`: `BuildIdentity`
  - `serverVersion`: string
  - `machine`: `MachineId`
  - `videoStandard`: `'PAL'|'NTSC'`
  - `target`: `'primary'|'isolated'`
  - `frames`: integer (advanced frames; existing field)
  - `totalCycles`: integer (emulated delta; existing field)
  - `profiledCycles`: integer (sum of reported self cycles/profiled contexts;
    existing field)
  - `framesRequested`: integer
  - `warmupFrames`: integer
  - `methodRequested`: `'auto'|'chis'|'vice'`
  - `methodUsed`: `'chis'|'vice'`
  - `attributionMethod`: `'instruction-sampling'|'vice-function-context'`
  - `sampleCount`: integer (chis instruction samples; vice context rows)
  - `coverage`: `{samples:number, attributedCycles:number,
    unattributedGapCycles:number, coveragePercent:number|null,
    instructionStartCoverage:'instruction-starts'}`
  - `routines`: array of `{symbol:string|null, address:number, addressHex:string,
    endAddress:number, endAddressHex:string, samples:number,
    selfCycles:number|null, selfPercent:number|null,
    inclusiveCycles:number|null, inclusivePercent:number|null,
    irq:'main'|'irq'|'unattributed'}`. For chis: `selfCycles`/`selfPercent`
    are populated and `inclusiveCycles`/`inclusivePercent` are `null` (sampling
    cannot prove inclusive call totals). For vice: VICE context
    self/inclusive percentages populate `selfPercent`/`inclusivePercent` and
    cycle fields are `null`; documented in result/manual.
  - `irqAttribution` present when IRQ ranges/symbols were requested:
    `{method:'pc-range', ranges:Array<{label:string,start:number,end:number,
    samples:number,selfCycles:number|null,selfPercent:number|null}>,
    irqSelfCycles:number|null, irqSelfPercent:number|null, irqSamples:number}`
    (cycles/percent null for vice context).
  - `viceContext` present for `vice` results:
    `Array<{contextAddress:number, contextSymbol:string|null,
    selfPercent:number, totalPercent:number,
    mappedBy:'address-range'|'unresolved'}>`.
  - `perFrame` present iff `perFrame:true`: array of the per-frame objects
    above.
  - `coverageNote` present when partial/coverage mismatch applies (existing
    string field preserved).
  - `warnings`: string array.
  - `timedOut`: boolean (`status==='timeout'`).
  - `error`: `{code:'timeout'|'cancelled'|'runtime', message:string}|null`
    (null iff status `'completed'`; timeout/cancelled use matching codes;
    runtime failures after start return status `'failed'`, error code
    `'runtime'`; validation, capability and permission failures throw before
    spawning or measuring and therefore never appear as a result).
- `cpu_profile` creates no report bundle kind, has no `includeReport` request
  field or `reportPath`, and returns no inline images; if any result hash is
  reported it uses the §2.2 deterministic hash rule.
- Cleanup/timeouts: profile off and checkpoints removed in `finally`; primary
  resume rules; timeout/cancel returns structured partial result (fields
  computed to that point, null/0 for unavailable scalar aggregates) and no
  unbounded monitor calls after the deadline.
- Exact non-goals: inclusive call-graph totals from chis sampling and exact
  IRQ entry/exit latency are not claimed; `execution_trace` or labeled VICE
  context percentages are documented alternatives.

Tests: request bounds incl perFrame≤32, top≤500, frames≤1000; warmup/snapshot
matrix; isolated `runToEntry()` entry consumption/removal before alignment and
warmup and snapshot-start skipping entry wait; status `'failed'` with error
code `'runtime'`, `timedOut` semantics and pre-spawn throw precedence;
chis/vice/auto fallback/no-text errors; IRQ ranges XOR symbols,
resolution, PC-range classification; instruction span 7-cycle boundary,
spanning carry, gap coverage; range-limited symbols no `$FCE2`/IO_END;
result null fields; perFrame; timeout/cancel partial + cleanup; real-VICE
steady-state warmup/snapshot, IRQ range attribution, coverage denominators,
legacy vice warning, snapshot permission.

#### 6.1.2 `raster_heatmap` contract

Strict request (existing fields retained with existing caps):
- `frames` 1..60 default 4; `stepLines` 1..32 default 8; `lineRange`
  `{start:0..65535,end:0..65535}` with `start<=end`, within profile lines;
  `sample` `'chis'|'pc'|'auto'` default `'auto'`; `includeImage` boolean default
  false; `includeReport` boolean default false; `top` 1..50 default 5;
  `target` `'primary'|'isolated'` default `'primary'`; `resume` boolean default
  false (isolated rejects true).
- Added: `warmupFrames` integer 0..120 default 0; `snapshot` string valid only
  with target isolated (dynamic `emulator-write`, F3 verify, mutually
  exclusive with `source`/`buildId`); `source` `'last_build'|'build_id'`
  default `'last_build'` isolated only, `buildId` required iff `source:'build_id'`
  and rejected otherwise; primary rejects `snapshot`/`source`/`buildId`;
  `timeoutMs` integer 1000..300000 default 120000.

Behavior:
- Isolated entry alignment is deterministic: C64 monitor-loaded PRG starts
  with hidden entry checkpoint, calls `runToEntry()` and consumes/removes it
  before boundary alignment/warmup; snapshot starts restore initialized state
  and skip entry wait. No asynchronous pause at an arbitrary point.
- Chis chunking and instruction-start accounting use the same shared sampler
  as §6.1.1: `MAX_INSTRUCTION_SPAN_CYCLES=7`, boundary-spanning instruction
  keeps its full delta in the bucket of its start line and contributes to
  `spanningCyclesCarried`; gaps >7 cycles go to `unattributedGapCycles`; no
  cycles dropped. Range-limited symbols only to verified PRG payload.
- `sample:'auto'` tries validated chis with text monitor; falls back to `pc`
  with warning if chis unavailable/fails; `sample:'chis'` errors actionably if
  unavailable; `pc` uses stop-PC sampling with the same interval alignment.
- `routines` aggregated per symbol across all sampled lines/frames: array of
  `{symbol:string|null, address:number, addressHex:string, endAddress:number,
  endAddressHex:string, samples:number, selfCycles:number|null,
  selfPercent:number|null, inclusiveCycles:null, inclusivePercent:null}`;
  symbols outside verified payload excluded with warning/count; `pc` mode
  self cycles from stop-PC interval attribution, chis from capped instruction
  deltas; inclusive fields always null.
- `cycleAccurate` is retained as a deprecated boolean field and is **always
  false** for sampled methods (`chis` and `pc`), with
  `cycleAccurateReason:'sampled-instruction-start-not-cycle-exact'`; add
  `measurement:{method:'chis'|'pc', timebase:'vic-raster-geometry',
  granularity:'instruction-boundary'|'stop-pc', instructionStartTimestamps:
  boolean, maxInstructionSpanCycles:7, attribution:
  'instruction-sampling'|'stop-pc', rangeLimitedSymbols:true,
  spanningCyclesCarried:number}`.
- Result fields exact: preserve all existing fields (`build`, `serverVersion`,
  `target`, `method`, `requestedSample`, `resolutionLines`, `frames`,
  `lineRange`, `lines`, `peak`, `averageUtilizationPercent`, `samplesPerLine`,
  `coverage`, `cycleAccurate`, `warnings`, `vicDma`, `renderInfo`, `png`
  stripped from JSON) and add:
  - `status:'completed'|'timeout'|'cancelled'`, `ok:boolean` (`status==='completed'`)
  - `warmupFrames`: integer
  - `samplesRequested`: integer, `samplesCollected`: integer
  - `attributedCycles`: integer, `unattributedGapCycles`: integer,
    `spanningCyclesCarried`: integer
  - `coveragePercent:number|null` with explicit denominator
    `attributedCycles + unattributedGapCycles` (null when denominator 0)
  - `measurement` metadata above
  - `cycleAccurateReason` string above
  - `routines`: array above
  - `coverage` keeps existing fields and adds explicit
    `cycleAccurate:false` semantics; `lines[].cyclesMeasured`, `samples`,
    `topSymbols` (range-limited), `badline`, `spriteDmaEstimate` preserved.
- `includeImage` inlines at most one PNG ≤1 MiB through `__mcpImages`; inline
  cap respected. `includeReport` preserves the existing standalone
  deterministic PNG report under `reports/` with existing deterministic
  filename, and `renderInfo` reports `{width,height,sha256}`; PNG hash is exact
  bytes per §2.2 (no timestamps in pixels) and finalization occurs before
  primary resume. `raster_heatmap` is not one of the 6 report-bundle kinds and
  does not create a report manifest; its JSON result uses the §2.2
  deterministic hash rule if a result hash is reported.
- Timeout/cancel: structured status timeout/cancelled `ok:false` with partial
  fields; checkpoints/text profiler cleaned in `finally`; no unbounded monitor
  calls; primary resume rules.
- Tests: unit accounting/vectors/chunk limits; span boundary/gap; range-limited
  symbols; fake fallback matrix; result null/field presence; real-VICE
  warmup/snapshot eliminates boot dilution, entry alignment, IRQ ranges not
  applicable here, 100% defined coverage example, boundary-spanning fixture,
  no-sidecar errors, cleanup/cancellation/timeout, legacy vice method warning,
  snapshot permission and preflight no spawn, deterministic hash rule, PNG
  exact hash, includeImage cap.
Documentation for raster heatmap and cpu_profile plus manual limits.

### 6.2 True active CPU-work budget (`frame_budget` mode `'active'`, ENH-001)

Extend `frame_budget`; effective period mode preserves exact existing
successful behavior and result (byte-compatible). Core pure logic in
`activeFrameBudget.ts`, reusing existing target/marker/session/cleanup helpers.

Effective mode and validation matrix:
- Effective mode is `request.mode` when supplied, else `config.mode` when supplied, else `'period'`.
- Period mode rejects request `subsystems`, `budgets`, `includeVicDmaEstimate`
  and `timeoutMs` (active-only fields), rejects `mode:'active'` via effective
  mode, and uses request `marker` when supplied else config `marker`; config `active` block is
  ignored in period mode. Existing period args (`frames` 1..3600 default120,
  `warmupFrames` 0..120 default2, `boundaryLine` 1..linesPerFrame-1 default250,
  `budgetModel` geometry, nonzero `reservedCycles`, `markerPolicy`, `perFrame`,
  `includeWorstTrace`, `target`, `resume`) are unchanged. Period success result
  has no `mode`, `status`, `ok` or active fields; on timeout/cancel it returns
  a structured result with additive `status:'timeout'|'cancelled'`, `ok:false`,
  `partial:true` and the existing partial fields, preserving existing tests.
- Active mode rejects inline `marker`, nonzero `reservedCycles`, and
  `budgetModel` geometry; a config period `marker` present with active
  effective mode is ignored with warning; request `subsystems` replaces
  config.active.subsystems; request `budgets` replaces config.active.budgets;
  request `budgetCycles` adds total budget named `budget`
  and collides actionably with any explicit/config budget named `budget`;
  `includeVicDmaEstimate` = request value when supplied, else
  `config.active.includeVicDmaEstimate` when supplied, else false; active requires at least one
  effective subsystem (1..16); missing error names inline `subsystems` and
  `testing.frameBudget.active.subsystems`.

Request active additions (strict):
- `mode`: `'period'|'active'` optional (no new default in parse; effective
  default period).
- `subsystems`: array 1..16 of `{name: string 1..48 matching
  ^[A-Za-z0-9][A-Za-z0-9._-]*$, start: FrameBudgetMarker, end:
  FrameBudgetMarker, budgetCycles: optional integer 1..1000000, budgetMetric:
  optional 'inclusive'|'exclusive'}`; names unique, no control chars;
  `budgetMetric` valid only with `budgetCycles` (default `'inclusive'`);
  markers use existing `FrameBudgetMarker` (`pc` exactly one `symbol` or
  `address`, or `memoryWrite` range ≤4096 bytes with value/mask rules);
  resolve symbols only from verified build labels; normalized start/end
  markers must differ; reject marker reused as start by more than one subsystem
  or as end by more than one subsystem (end of one + start of another chain is
  allowed); total unique resolved checkpoint specs ≤64, where `memoryWrite`
  markers expand per byte and a request whose per-byte expansion exceeds 64
  specs is rejected pre-spawn with an actionable checkpoint cap message
  (a range is effectively bounded by that count; marker schema still allows
  ≤4096 bytes); observed marker events ≤250,000; combined condition expression
  ≤255 bytes.
- `budgets`: array 1..8 of `{name: string 1..48 same regex, cycles: integer
  1..1000000}`; names unique and not `'budget'` when `budgetCycles` shorthand
  is also supplied; `budgetCycles` top-level is shorthand for total budget
  named `'budget'`; collision rejected.
- `includeVicDmaEstimate`: boolean default false (opt-in estimate only).
- `timeoutMs`: integer 1000..300000 active only; omitted uses derived wall
  budget `min(120000, max(10000, 2 * expectedEmulatedMs + 10000))` where
  `expectedEmulatedMs = frames * 1000 / refreshHz`; first boundary alignment
  excluded from the emulated budget as existing period convention; cleanup
  grace 10 s.
- Config extension strict: `testing.frameBudget.mode` optional default
  `'period'`; `testing.frameBudget.active` optional strict object
  `{subsystems, budgets, includeVicDmaEstimate}`; existing `marker` remains;
  validation errors name exact `testing.frameBudget.active.<field>` paths.
- Permission static `emulator-control`; no dynamic permission; never batch.

Timeline/semantics (normative):
1. Align boundary line once, then advance exactly
   `totalWindows = warmupFrames + 1 + frames` complete frame windows using
   two-phase boundary checkpoints. Windows are indexed `0..totalWindows-1`;
   windows `0..warmupFrames` are warmup/baseline and excluded from analysis
   (their marker stops count only in `markersFound`); measured windows are
   `warmupFrames+1..warmupFrames+frames`; result
   `position.frame = warmupFrames + 1 + frames`.
2. Marker stop timestamp `{frame: windowIndex, line, cycle, cycles}` uses the
   existing period geometry formula. Tied event ordering is exact: sort events
   by timestamp ascending; at equal timestamps process all **end** events
   before **start** events; within ends or starts order by subsystem
   declaration order (then marker role); a marker that is both an end and a
   start at the same timestamp closes first then opens (chain); an end at a
   timestamp equal to its matched start is a `zero-length-interval` anomaly,
   and an end at a timestamp strictly earlier than its matched start is a
   `non-monotonic-cycles` anomaly; neither is recorded as an interval.
   Duplicate-stop/progress failure remains fatal; warmup anomalies are ignored.
3. Per-frame stack resets empty at each measured frame start. Start with the
   same subsystem already open → `self-nested-interval` anomaly; push
   otherwise. End with empty stack → `unmatched-end`; top not matching →
   `crossed-interval`; end time equal to start time → `zero-length-interval`;
   end time strictly earlier than start time → `non-monotonic-cycles`; else pop
   and record `{subsystem,start,end,duration}`. Unclosed stack at frame end →
   `unclosed-interval`. Intervals must close in the same measured frame;
   out-of-window/monotonic violations are `out-of-window-interval` /
   `non-monotonic-cycles` anomalies.
4. Per frame `inclusiveCycles[s]` is the sum of matched interval durations for
   `s`; `exclusiveCycles[s]` is time where `s` is stack top (nested child time
   subtracted); `activeCycles` is time where stack is non-empty = union of
   intervals = sum of exclusive cycles; `idleCycles = frameCycles -
   activeCycles`; validation requires `activeCycles + idleCycles === frameCycles`
   and `activeCycles >= 0`.
5. Anomaly handling: `markerPolicy:'strict'` fails with an actionable error
   naming anomaly, frame, subsystem and marker (no PASS). `tolerant` records
   `anomalies` entries `{kind:'unmatched-end'|'unclosed-interval'|
   'crossed-interval'|'self-nested-interval'|'zero-length-interval'|
   'non-monotonic-cycles'|'out-of-window-interval', frame, subsystem,
   marker:'start'|'end', message}`, excludes the entire affected frame into
   `excludedFrames`, warns, and computes stats/pass over remaining valid
   frames. If zero valid frames remain, tolerant mode does not throw: it returns
   `framesMeasured:0`, all stats/percentages `0`, `pass:false` for declared
   budgets (top `pass` is `false` when any budgets declared, `null` when none),
   warnings explaining zero valid frames, and `excludedFrames` listing the
   excluded frames. Tests pin this zero-valid-frames behavior.
6. Budgets: subsystem budget work is inclusive or exclusive cycles of that
   subsystem per declared metric (default inclusive); total active budget work
   is `activeCycles` union. `overrunCycles = max(0, work - budget)`;
   `overrunFrames` = frames with overrun; per-frame `overrunPercent =
   round6(overrun/budget*100) when overrun>0 else 0`; summary
   `overrunPercent = round6(overrunFrames/framesMeasured*100) when
   framesMeasured>0 else 0`; `overrunCyclePercent =
   round6(totalOverrun/totalWork*100) when totalWork>0 else 0`; `peakOverrunCycles = max`; `worstFrames` up to 10 positive rows sorted
   overrun desc, work desc, frame asc. Budget `pass = framesMeasured>0 &&
   overrunFrames===0`. Top `pass` = `null` when no total and no subsystem
   budgets, else AND of every total and subsystem budget pass.
7. Stats `{avg round6, min int, max int, peak:number (= max)}` over
   `framesMeasured` (subsystem averages denominator includes frames with zero
   activity; documented per-frame amortized cost). Rounding helper is
   `round6(v) = Math.round((v + Number.EPSILON) * 1_000_000) / 1_000_000`.
8. `measurement` exact: `{kind:'active-work', timebase:'vic-raster-geometry',
   granularity:'instruction-boundary', includesVicDmaStalls:true,
   activeDefinition:'union-of-matched-interval-durations',
   idleDefinition:'outside-active-intervals'}`. Manual documents active
   includes VIC DMA stalls inside marked intervals; idle includes all unmarked
   time, not proof of CPU idle; `idleCycles` name retained with explicit
   definition.
9. `includeVicDmaEstimate:true` reuses rasterHeatmap VIC register/DMA helpers
   calibrated for PAL/NTSC; samples at most one VIC state read per measured
   frame; failures degrade to `available:false, reason` + warning; never
   affects pass. Exact `vicDmaEstimate`: `{available:boolean, reason (optional):string,
   kind:'estimate', model:'vic-ii-register-static-frame', basis:'per-frame VIC
   register sample + standard VIC-II DMA timing model', sampledFrames:number,
   badlineCycles:Stats, spriteDmaCycles:Stats, totalCycles:Stats,
   activeOverlapCycles:Stats, idleOverlapCycles:Stats,
   activeExcludingStallsEstimate:Stats, assumptions:string[]}`; per-frame
   `vicDmaEstimate` optional object `{badlineCycles, spriteDmaCycles,
   totalCycles, activeOverlapCycles, idleOverlapCycles}`.
10. Exact active result fields (all present unless marked optional):
    `mode:'active'`, `status:'completed'|'timeout'|'cancelled'`, `ok:boolean`
    (`status==='completed'`), `build:BuildIdentity`, `serverVersion:string`,
    `target:'primary'|'isolated'`, `framesRequested:number`,
    `framesMeasured:number`, `warmupFrames:number`, `markersFound:number`,
    `frameCycles:number`, `cyclesPerLine:number`, `linesPerFrame:number`,
    `videoStandard:'PAL'|'NTSC'`, `boundaryLine:number`, `measurement`,
    `activeCycles:Stats`, `idleCycles:Stats`, `subsystems:Array<{name:string,
    start:FrameBudgetMarkerResolution, end:FrameBudgetMarkerResolution,
    intervalsMeasured:number, inclusiveCycles:Stats, exclusiveCycles:Stats,
    budget (optional):{metric:'inclusive'|'exclusive', budgetCycles:number,
    pass:boolean, overrunFrames:number, overrunPercent:number,
    overrunCyclePercent:number, peakOverrunCycles:number,
    worstFrames:FrameBudgetFrameRow[]}}>`, `budgets:Array<{name:string,
    budgetCycles:number, pass:boolean, overrunFrames:number,
    overrunPercent:number, overrunCyclePercent:number,
    peakOverrunCycles:number, worstFrames:FrameBudgetFrameRow[]}>`,
    `pass:boolean|null`, `perFrame` optional array (present when requested,
    default true) `{frame:number, activeCycles:number, idleCycles:number,
    subsystems:Record<string,{inclusiveCycles:number,
    exclusiveCycles:number}>, vicDmaEstimate (optional):object}`, `vicDmaEstimate`
    optional when requested, `markerPolicy`, `anomalies:Array<{kind,frame,
    subsystem,marker,message}>`, `excludedFrames:number[]`, `warnings:string[]`,
    `worstTrace` optional existing shape (worst frame = highest activeCycles
    tie earliest, collected after final frame with existing caveat),
    `position:TimingSnapshot`, and `partial:true` only on timeout/cancel.
    `FrameBudgetMarkerResolution` is the existing period resolution shape plus
    `source:'request'|'project-config'`. `FrameBudgetFrameRow` is
    `{frame:number, workCycles:number, budgetCycles:number,
    overrunCycles:number, overrunPercent:number}`.
11. Timeout/cancel: active mode returns structured partial result
    `status:'timeout'|'cancelled'`, `ok:false`, `partial:true` with fields
    computed so far (unavailable aggregates zero/null per exact schema, pass
    false when budgets declared else null), stops timers/checkpoints/children
    in `finally` within 10 s grace, and makes no post-deadline monitor call;
    server cancellation still replies `Run cancelled.` per §2.4.
12. Gameplay `measure {kind:'budget'}` accepts active config/request options
    through §7.2.2 inline measure options, uses the same active engine over the
    frames advanced between `measure` and `endMeasure`, preserves
    `framesAdvanced`/`maxFrames` accounting and result normalization; frames
    is not an inline field. `performance_regression` period metric unchanged;
    active metric is not part of v4 and is a documented non-goal.

Tests: pure interval/nesting/shared-boundary/tied-end-before-start/zero-length/
ambiguity/anomaly/budget/stats formulas; strict/tolerant including zero valid
frames; marker cap per-byte expansion pre-spawn; fake
cleanup/timeouts/cancel/partial; config validation/precedence/collision;
real-VICE nested markers (main + IRQ) no double count, active totals < frame
geometry, explicit budgets overrun/pass/equality (12,690/16,280/17,500-style
values), PAL/NTSC, same-PC repeated hits, isolated temp entry alignment,
primary resume, optional DMA labeled/non-failing, config marker ignored
warning, inline marker rejection, 250k/checkpoint caps, deterministic field
order.

### 6.3 Deterministic warp, `run_frames`, `snapshot_fork` and soaks (ENH-003)

#### 6.3.1 Shared spawn/restore/input primitives

- Add `warp (optional): boolean` spawn option mapped to `-warp`; for `run_frames` and
  `snapshot_fork`, isolated default is `true` and primary default is `false`.
  Existing tools' defaults are unchanged. `SoundEmulateOnWarp` remains default;
  text-monitor `warp on/off` is used for explicit primary warp with prior-state
  query and restore in `finally`; unsupported primary warp is an actionable
  capability error.
- Reuse `prepareSnapshot`/`restorePreparedSnapshot` F3; copy the verified
  snapshot to a temp 0600 file once for all workers; verify VICE version
  compatibility (`viceVersion` manifest mismatch rejects unless
  `allowViceVersionMismatch:true`, then warning; missing `viceVersion` warns
  and continues), same machine/video/model; fail actionably before spawn when
  incompatible.
- Shared event expansion F2; apply joystick/keyboard via control primitives;
  release joystick/keys before every snapshot restore/UNDUMP and in `finally`;
  keyboard events remain capability-gated with explicit actionable error (no
  silent skip/drop) because VICE KEYBOARD_FEED fills only the KERNAL buffer.
- Emulate timeline at frame boundaries; monitor polls/telemetry only between
  segments; no per-frame MCP round trips; chunk ≤1000 frames and abort/deadline
  checked each chunk. Persistent/hidden internal checkpoints from F7; snapshot
  restore clears/rearms known hooks; primary foreign stops are never resumed
  past.
- Shared report/progress writer F4: flat `reports/<runId>/report.json`,
  `progress.json` (latest atomic snapshot), `progress.jsonl` (append lines),
  `assets/`; deterministic report hashing follows §2.2; `reportName` maps
  directly to `runId`; export copy atomic F5.
- FL register compare uses `FL & ~0x20`; cycles/frames relative to session
  epoch; snapshot restore resets epoch/frame/stopwatch and increments
  `stateGeneration`. Worker reuse determinism is pinned by comparing RAM and
  effective registers (FL masked) against fresh workers; `workerMode:'fresh'`
  is always available. Snapshot audio/SID hidden state is checked in Phase 0;
  if reuse cannot prove determinism for a tested case, that test fails and the
  implementation must route that case to fresh workers rather than shipping a
  nondeterministic default.

#### 6.3.2 `run_frames` (new tool)

Static `emulator-control`; dynamic permissions in §2.3. Request (strict):
- `target`: `'isolated'|'primary'` default `'isolated'`.
- Isolated source:
  - `source`: `'last_build'|'running'|'build_id'` default `'last_build'`.
    `'running'` means the verified running build identity if a live session
    exists, else actionable error; `'build_id'` requires `buildId` and
    `buildId` is rejected for other sources.
  - `buildId`: string required iff `source:'build_id'`, rejected otherwise.
  - `snapshot`: string (cache name or permitted `.vsf` path), allowed only
    with `target:'isolated'`; mutually exclusive with explicit `source` or
    `buildId` (omitted source is allowed; snapshot manifest build resolves the
    verified source/build identity and labels); requires dynamic
    `emulator-write`; missing/invalid snapshot manifest build is actionable.
  - `allowViceVersionMismatch`: boolean default false; valid only with
    `snapshot`; snapshot manifest `viceVersion` mismatch rejects before spawn
    unless true (then warning); absent manifest version warns and continues.
- Primary source validation: primary target requires a live session and a
  verified running build identity (else actionable); `snapshot` and `buildId`
  rejected; `source` allowed only when omitted or `'running'`; `resume` default
  false valid only primary and isolated rejects `resume:true`; `warp` default
  false for primary, explicit `warp:true` allowed only when text monitor is
  present and warp query support exists (query prior state, restore in
  `finally`, else actionable error).
- `frames`: required integer 1..1,000,000.
- `boundaryLine`: integer 1..(linesPerFrame-1) default 250.
- `align`: boolean default true (align boundary line before frame 0; isolated
  still consumes entry barrier first; snapshot starts aligned if true).
- `warp`: boolean default true for isolated, false for primary.
- `resume`: boolean default false, primary only.
- `timeoutMs`: integer 1000..3600000 default
  `min(3600000, max(60000, ceil(frames * 8) + 30000))` (§2.4). The 1,000,000
  frame cap is feasible only at the maximum timeout under measured ~6.8× warp
  (1e6 frames at 50 Hz ≈ 20,000 emulated s ≈ 2,941 s wall at 6.8×, within
  3,600,000 ms); full 1e6-frame soak tests are nightly-only, CI bounded; an
  explicit lower timeout returns a structured timeout partial result.
- `input`: `{events (optional): ReplayEvent[], replayId (optional): string}` exactly one member
  when present. Expanded events ≤1,000,000; input JSON ≤16 MiB; keyboard
  events capability error; every event frame 0..(frames-1) and every press
  release end ≤ frames; stored replay via `replayId` uses F2 expansion and the
  same bounds against the request's `frames`. Reject invalid events, unknown
  replay, duplicate keys/overlap pre-spawn.
- `memoryWrites`: array 1..16 of `{address: integer 0..65535, bytes: number[]
  | hex string}` each 1..4096 bytes, total ≤65536 bytes, each range fits
  `$ffff`; requires dynamic `emulator-write`; applied sequentially in array
  order after snapshot restore/entry stop and before frame 0 boundary (later
  writes overwrite earlier bytes); cleaned/never leaks across restores.
- `checks`: `{everyFrames (optional): integer 1..1,000,000 (omitted = final frame only;
  zero rejected), memory (optional): array 1..64 of hash items, assertions (optional): array
  1..64 of memory/register conditions}`.
  - Hash item exact: `{name (optional): string 1..64 matching ^[A-Za-z0-9][A-Za-z0-9._-]*$, duplicate names rejected; address: 0..65535, length:
    1..65536, algorithm (optional): 'fnv1a32'|'crc32'|'crc16ccitt'|'sha256' (default
    'fnv1a32'), expected (optional): string, compare (optional): 'eq'|'ne' (default 'eq'), bank (optional):
    string, io (optional): true, colorRam (optional): true}`; same selectors/overflow/digest rules
    as F1 (§5.4.2); sum of memory hash lengths ≤65536 bytes; expected optional
    (absent records digest without failure; present compares per compare);
    `expected` with changed rejected (only eq/ne allowed).
  - Assertions exact: existing memory/register `WaitCondition` shapes only
    (memory `{type:'memory',address,size:1|2,compare,value}`, register
    `{type:'register',register,compare,value}`) with default space only; no
    raster/frame/memoryHash/expression/edge fields; evaluated host-side at
    check boundaries; failures recorded.
  - Total check items = memory hash items + assertions ≤64. Checks run at
    each multiple of `everyFrames` within `0..frames` and at the final frame,
    with no duplicate evaluation when the final frame is already a multiple;
    omitted `everyFrames` evaluates only the final frame. Each failure adds
    `{frame, kind:'check', message}` to `checksSummary.failures` and top-level
    `failures`.
- `invariants`: `{tickCounter (optional): {address (optional) integer 0..65535 XOR symbol (optional) string
  exactly one; width: 1|2 default 2; ticksPerFrame: integer 1..100 default 1;
  maxMissed: integer 0..1,000,000 default 0; modulo: integer 2..65536 default
  256^width}, memory (optional): array 1..64 of hash items with the same shape/selectors
  as checks (expected optional; total lengths ≤65536), maxCycleDrift (optional):
  integer 0..1,000,000,000 default 0, checkEveryFrames (optional): integer 1..1,000,000
  default 1000, progressEveryFrames (optional): integer 1..1,000,000 default 1000}`.
  - Tick counter: read at entry and each invariant checkpoint (multiples of
    `checkEveryFrames` and final frame, deduped); `intervalFrames` from
    previous checkpoint; wrap-aware
    `actualTicks = (((current - previous) % modulo) + modulo) % modulo`;
    `expectedTicks = intervalFrames * ticksPerFrame`;
    `missedTicks += max(0, expectedTicks - actualTicks)`;
    `missedVBlanks` adds 1 for each interval where `actualTicks < intervalFrames`;
    `maxDeltaError = max(abs(actualTicks - expectedTicks))` over intervals;
    failure if `missedTicks > maxMissed`; `wraps` increments when
    `current < previous`; `totalDelta` accumulates actual wrapped deltas;
    `start`/`end` are raw first/last values.
  - Memory invariants record latest `{address,length,algorithm,digest,
    sampleCount}`; each check updates sampleCount.
  - Cycle drift: timing result `expectedCycles = 0` when `cyclesPerFrame===null`
    else `framesRequested*cyclesPerFrame`; `cycleDrift = 0` when
    `cyclesPerFrame===null` else `cyclesDelta - expectedCycles`; invariant check compares cumulative
    `cyclesDelta - framesAdvanced*cyclesPerFrame` against `maxCycleDrift` at
    each invariant checkpoint using absolute value (if cyclesPerFrame null,
    drift 0), failure kind `'invariant'`.
  - `progressEveryFrames`: top-level field default 1000; if invariants also
    supplies `progressEveryFrames`, both must be equal when both supplied else
    validation error; effective cadence applies to progress files for both
    target modes.
- `progressEveryFrames`: integer 1..1,000,000 default 1000.
- Reporting: `includeReport (optional): boolean default false`, `reportName (optional): safe
  string 1..80 matching ^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$`, `exportPath (optional):
  project-relative .json`, `overwrite (optional): boolean default false`.
  `reportName` requires reporting (`includeReport:true` or `exportPath`
  supplied; reject otherwise). `overwrite` is valid only when `exportPath` is
  supplied (reject otherwise, including `includeReport:true` without
  `exportPath`); `exportPath` requires dynamic `write` preflight before spawn.
  Reporting is enabled iff `includeReport` is true OR `exportPath` is supplied.
  When enabled, write flat `reports/<runId>/report.json` (core manifest + kind
  payload compact result without inline images), `progress.json`,
  `progress.jsonl`, `assets/`; `runId` = `reportName` when supplied (existing
  directory conflict error) or generated `run_frames-<UTC timestamp>-<random>`
  per §2.2. When reporting is disabled, `reportPath` and `progressPath` are
  `null` and no cache bundle is created. `exportPath` copies compact
  `report.json` atomically via F5 after report generation (write preflight
  before spawn); existing target refused unless `overwrite:true`.

Behavior:
- Preflight schema, strict unknown-field rejection, permissions (dynamic
  emulator-write for snapshot/memoryWrites; write for exportPath), build/
  snapshot verification (F3), labels/symbol resolution for tick symbol and
  source, inputs expansion, report/export path confinement, disk space before
  any spawn/report dir.
- Isolated: headless temp VICE, verified immutable PRG/store copy, text
  monitor, `-warp` when warp true; start with hidden entry checkpoint and use
  `runToEntry()` to consume/remove it before alignment/frame0; snapshot source
  restores initialized state with no entry wait; reset epoch/frame to 0;
  apply memoryWrites after restore/entry before frame0; align boundary line if
  align true.
- Primary: live session with verified running build identity; if running at
  entry pause/hold control; run frames under saved resume rule (resume only on
  clean completion when `resume:true` and was running at entry); query/restore
  warp in finally; checkpoints/inputs cleaned; on failure/timeout/foreign stop
  leave CPU stopped and report original state.
- Loop chunks bounded by next input/check/invariant/progress/deadline; apply
  events at exact frame boundaries with synthetic press releases; execute
  checks/invariants at cadence. Primary foreign stop (user breakpoint/
  watchpoint/monitor halt) is a deterministic stop: `ok:false,
  status:'failed'`, top-level failure object `{kind:'foreign-stop',
  checkpoint:number|null, pc:number, frame:number, message:string}` (message
  names checkpoint when present and PC), partial `framesAdvanced`, never
  resume past, cleanup. Isolated unexpected stop reports the same
  `foreign-stop` failure.
- Timeout/cancel via §2.4: stop within one chunk ≤1000 frames or next
  event/check/progress; cleanup in finally; write partial report/progress if
  reporting enabled; timeout returns structured result `status:'timeout'`,
  `ok:false`, failure kind `'timeout'`; direct signal returns
  `status:'cancelled'` with kind `'cancelled'`; server cancellation replies
  `Run cancelled.` after cleanup; partial evidence preserved.
- Success `ok:true` iff `status==='completed'`, `framesAdvanced===
  framesRequested`, `checksSummary.passed`, no invariant failures, and no
  foreign stop/failure. Reports status completed even when checks fail (ok
  false) per §2.2 semantics.

Exact result schema (all keys present; `optional` means omitted only where
stated):
- `schemaVersion: 1`
- `tool: 'run_frames'`
- `ok: boolean`
- `status: 'completed'|'failed'|'timeout'|'cancelled'`
- `target: 'primary'|'isolated'`
- `build: BuildIdentity`
- `snapshot: {name (optional): string, path: string, sha256: string, bytes: number} | null`
- `machine: MachineId`
- `videoStandard: 'PAL'|'NTSC'`
- `model (optional): string` only when known from machine/build metadata
- `warpUsed: boolean`
- `framesRequested: number`
- `framesAdvanced: number`
- `aligned: boolean`
- `timing: {from: TimingSnapshot, to: TimingSnapshot, cyclesDelta: number,
  cyclesPerFrame: number|null, expectedCycles: number, cycleDrift: number}`
- `wallMs: number`
- `emulatedSeconds: number` (`framesAdvanced / refreshHz`, rounded6)
- `speedFactor: number` (`emulatedSeconds / wallSeconds`, rounded3; 0 when
  wallSeconds 0)
- `inputEventsApplied: number`
- `checksSummary: {samples: number, passed: boolean, failures:
  Array<{frame:number, kind:'check', message:string}>, memory:
  Array<{name:string|null, address:number, length:number, algorithm:string,
  digest:string}>}` (`digest` is the last evaluated digest for every memory
  hash item, including items with no `expected`, in deterministic item order;
  failures contain one entry per failed check evaluation; `passed` is true iff
  `failures` is empty; `memory[].name` is `null` when unnamed and items are in
  request order)
- `invariantsSummary` optional present iff `invariants` supplied:
  `{samples:number, tick:{start:number,end:number,totalDelta:number,
  wraps:number,missedTicks:number,missedVBlanks:number,maxDeltaError:number} |
  null, memory:Array<{address:number,length:number,algorithm:string,
  digest:string,sampleCount:number}>, maxCycleDrift:number,
  boundaryStops:number, foreignStops:number}`
- `failures`: array of failure entries: `{kind:'check'|'invariant'|'timeout'|
  'cancelled'|'runtime', message:string, frame:number (optional)}` or the
  foreign-stop discriminant `{kind:'foreign-stop', checkpoint:number|null,
  pc:number, frame:number, message:string}`
- `warnings: string[]`
- `reportPath: string|null`
- `progressPath: string|null`
- `exportPath` present iff supplied: string

Report JSON for `run_frames` is `ReportManifestCore` (§2.2, kind
`run_frames`) plus `payload` = compact result without inline images plus
`evidence` references; its deterministic hash excludes §2.2 volatile fields.
Progress files: `progress.json` latest atomic `{schemaVersion:1, runId, tool:
'run_frames', status:'running'|core status, framesRequested, framesAdvanced,
percent:number, checksPassed:boolean|null, updatedAt:ISO}`;
`progress.jsonl` appends one JSON line `{framesAdvanced,status,updatedAt}` at
each progress cadence and final update. Report/progress writes between chunks;
report compact cap 5 MiB (long arrays truncated with summary flags/warnings).

Tests: strict schema/defaults/caps incl 1e6 cap and timeout formula; source
matrix incl snapshot exclusive; primary foreign stop/partial; memoryWrites
placement/no leak/overwrite order; checks everyFrames/final dedupe/assertion
limits/selectors/overflow `$ffff`; invariants tick wrap/missed/drift/memory/
progress cadence; input expansion/replayId/keyboard error/press end bounds;
reportName/runId/exportPath/overwrite/confinement; overwrite rejected with
includeReport:true and no exportPath; exportPath write permission preflight no
side effects; includeReport false vs exportPath implies report; checksSummary
memory digest recorded including expected-absent items and null names;
cancellation/timeout partial report/progress;
cleanup every path; FL mask; real-VICE warp/soak smoke bounded + documented
nightly full soak; permissions all profiles no side effects.
#### 6.3.3 `snapshot_fork` (new tool)

Static `emulator-control`; **dynamic `emulator-write` always** (preflight
before spawn/dir) because every branch captures/restores a snapshot; dynamic
`write` for `exportPath`; no templates. Request (strict):
- Source: exactly one of `snapshot (optional): string` (cache name or permitted `.vsf`)
  XOR `from (optional): 'primary'`; reject both or neither. `from:'primary'` requires a
  live primary session with a verified running build identity, captures a temp
  snapshot while preserving primary state (pause if needed, dump, restore
  prior state; temp snapshot deleted in `finally`) and requires
  `emulator-write`. Source snapshot is verified through F3; manifest build
  identity is required and verified; `allowViceVersionMismatch (optional): boolean
  default false` is valid only with `snapshot`: manifest `viceVersion`
  mismatch rejects before spawn unless true (then warning); missing version
  warns and continues.
- Trials selection: `branches (optional): integer 1..1000` XOR `trials (optional): Trial[] 1..1000`
  exactly one; reject both or neither. With `branches`, `run.frames` is
  required and trial ids are generated zero-padded `branch-0001` through
  `branch-NNNN` (4-digit zero-padded index) in index order. With `trials`, ids are unique safe strings
  `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$` (reject duplicates/invalid), optional
  `label` string 1..80 characters, and each resolved trial must have
  `frames` from `trial.frames` or `run.frames`.
- `run`: shared defaults object with fields `frames (optional): integer 1..1,000,000`,
  `boundaryLine (optional): integer 1..(linesPerFrame-1)`, `warp (optional): boolean`,
  `input (optional): {events (optional): ReplayEvent[], replayId (optional): string}`, `memoryWrites (optional):
  array 1..16 (each 1..4096 bytes, total ≤65536)`, `checks (optional)`, `invariants (optional)`
  using the exact `run_frames` item shapes/limits, and no `id`/`label`.
- `Trial`: `{id, label (optional): string 1..80, frames (optional): integer 1..1,000,000,
  boundaryLine (optional), warp (optional), input (optional), memoryWrites (optional), checks (optional), invariants (optional)}`; trial
  fields override `run` fields by **shallow replacement** (arrays/objects
  replace whole; no deep merge). Unknown fields strict rejected. Resolved
  defaults: `boundaryLine` = trial value when present, else run value when
  present, else 250; `warp` = trial value when present, else run value when
  present, else true; input/memoryWrites/checks/
  invariants = trial value if present else run value; frames as above.
- Caps validated before spawn: total trials ≤1000; expanded input events
  across all resolved trials ≤1,000,000; request JSON ≤16 MiB; per-trial
  memoryWrites/check/invariant limits same as `run_frames` (memory hash sum
  lengths ≤65536 and check items ≤64 per trial); `framesSummary.total` sum of
  resolved trial frames; frames max 1,000,000 per trial.
- `concurrency`: integer 1..32; requested default
  `min(8, max(1, availableParallelism() - 1))`; `effectiveConcurrency =
  min(requested, min(totalTrials, max(1, floor(freeMemBytes * 0.5 /
  (128 * 1024 * 1024)))))`, minimum 1. Result reports both.
- `workerMode`: `'reuse'|'fresh'` default `'reuse'`; `failFast`: boolean
  default false; `progressEveryTrials`: integer 1..1000 default 1.
- `timeoutMs`: integer 1000..3600000 per branch default
  `min(3600000, max(60000, ceil(maxResolvedTrialFrames * 8) + 30000))` using
  the largest resolved trial frame count; `overallTimeoutMs`: integer
  1000..3600000 default
  `min(3600000, max(120000, ceil(totalTrials / effectiveConcurrency) *
  (timeoutMs + 5000)))`.
- Reporting: `includeReport (optional): boolean default false`; `reportName (optional): safe name
  1..80 matching ^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$`; `exportPath (optional): project-relative .json`; `overwrite (optional): boolean default
  false` valid only with `exportPath` (reject otherwise). `reportName` requires
  reporting (`includeReport:true` or `exportPath`; reject otherwise). Reporting
  enabled iff `includeReport` or `exportPath`; `runId = reportName` (existing
  directory conflict error) or generated
  `snapshot_fork-<UTC timestamp>-<random>` per §2.2; flat bundle
  `reports/<runId>/report.json`, `progress.json`, `progress.jsonl`, `assets/`.
  When disabled reportPath/progressPath are `null`. `exportPath` copies compact
  report atomically F5 preflight before spawn.

Worker behavior:
- Copy verified snapshot to one temp 0600 file for all workers; spawn pool
  (headless, text monitor, `-warp` when warp true; warp false real-time).
  Each worker starts fresh with machine/video/model/build, restores snapshot
  (clears/rearms hooks through F3/F7), resets epoch/frame/stopwatch to 0,
  applies trial memoryWrites after restore before frame0, runs the same
  input/checks/invariants loop as `run_frames`, releases inputs, then next
  trial undumps (reuse) or stops/starts (fresh).
- Reuse failure handling: if worker restore/start/communication fails, mark
  the current trial `ok:false, status:'failed', error:{kind:'worker-error',
  message}`; recycle the worker (stop + fresh spawn) before the next trial;
  never automatically retry the failed trial. If a recycled/fresh worker
  fails preflight/start for a subsequent trial, that trial is `failed` with
  `worker-error` and all remaining unscheduled trials are `status:'skipped'`
  with `error:{kind:'worker-preflight-error', message}`; already running
  workers finish unless failFast; overall `ok:false`, top status `'failed'`.
  `workerMode:'fresh'` spawns/stops per trial; global spawn preflight failure
  marks remaining trials skipped and overall failed.
- `failFast:true`: the first trial finishing with `ok:false` (failed/timeout/
  cancelled or check/invariant failure) stops scheduling new trials; running
  workers abort at the next chunk boundary and report `status:'cancelled'`,
  `ok:false`, `error:{kind:'cancelled', message}`; unscheduled remaining
  trials report `status:'skipped'`, `ok:false`, `error:{kind:'skipped',
  message}`; overall `status:'failed'` unless outer cancellation/timeout
  applies, `ok:false`. `failFast:false` runs all trials.
- Trial results array is always in input/generated index order independent of
  completion order.
- Cleanup all workers, temp snapshot, HOME dirs, ports and held inputs in
  `finally`; port-collision start retry bounded to 3 attempts per worker;
  checkpoints/watchpoints removed; no stray x64sc/temp.
- Timeout/cancel: per-trial timeout yields trial `status:'timeout'`, `ok:false`,
  `error:{kind:'timeout', message}` and continues other trials unless
  overall timeout/cancel; overall timeout/cancel aborts running trials to
  `cancelled`, skips unscheduled, writes partial report/progress if enabled,
  returns structured partial result with top `status:'timeout'|'cancelled'`,
  `ok:false`; server cancellation still replies `Run cancelled.` (§2.4).

Exact result schema (all keys present):
- `schemaVersion: 1`
- `tool: 'snapshot_fork'`
- `ok: boolean` (true iff every trial has `status:'completed'` and `ok:true`,
  and top status completed)
- `status: 'completed'|'failed'|'timeout'|'cancelled'`
- `source: 'snapshot'|'primary'`
- `snapshot: {name (optional): string, path: string, sha256: string, bytes: number,
  base (optional): string}` (`base` present when snapshot manifest records a base name)
- `build: BuildIdentity`
- `machine: MachineId`
- `videoStandard: 'PAL'|'NTSC'`
- `model (optional): string` when known
- `warpUsed: boolean` (top-level true iff at least one resolved trial has
  `warp:true`; false iff all resolved trials use `warp:false`; each trial's
  `warpUsed` is that trial's resolved `warp` value)
- `concurrencyRequested: number`
- `effectiveConcurrency: number`
- `workerMode: 'reuse'|'fresh'`
- `framesSummary: {min: number, max: number, total: number, requested:
  number|null}` (`min`/`max`/`total` over resolved trial frames; `requested` =
  `run.frames` when supplied else `null`)
- `wallMs: number`
- `summary: {total: number, completed: number, passed: number, failed: number,
  skipped: number, timeout: number, cancelled: number}` with exact predicates:
  `total` = number of trials; `completed` = count of trials with
  `status==='completed'` (regardless of `ok`); `passed` = count with
  `status==='completed' && ok===true`; `failed` = count with
  `status==='failed' || (status==='completed' && ok===false)`;
  `skipped` = count `status==='skipped'`; `timeout` = count
  `status==='timeout'`; `cancelled` = count `status==='cancelled'`. Counter
  categories are independent and may overlap (`completed` and `failed` for a
  completed trial with `ok:false`).
- top-level `status` derivation (precedence order): `'cancelled'` if outer
  cancellation occurred; else `'timeout'` if overall timeout occurred; else
  `'failed'` if `failFast` stopped scheduling because a trial finished
  `ok:false`, or any trial has `status:'failed'` or `'skipped'`, or a
  worker/global preflight failure occurred; else `'completed'` (including runs
  whose only non-ok trials are `status:'completed', ok:false`
  check/invariant failures or per-trial `status:'timeout'` with
  `failFast:false`). Top-level `ok` is true iff top-level
  `status==='completed'` and every trial has `status==='completed' && ok===true`.
- `trials`: array of `{index: number, id: string, label (optional): string,
  warpUsed: boolean, ok: boolean,
  status: 'completed'|'failed'|'timeout'|'cancelled'|'skipped',
  framesRequested: number, framesAdvanced: number, cyclesDelta: number,
  cyclesPerFrame: number|null, cycleDrift: number, wallMs: number,
  checksSummary (optional): {samples:number, passed:boolean,
  failures:Array<{frame:number,kind:'check',message:string}>,
  memory:Array<{name:string|null, address:number, length:number,
  algorithm:string, digest:string}>},
  invariantsSummary (optional): {samples:number, tick:{start:number,end:number,
  totalDelta:number,wraps:number,missedTicks:number,missedVBlanks:number,
  maxDeltaError:number}|null, memory:Array<{address:number,length:number,
  algorithm:string,digest:string,sampleCount:number}>, maxCycleDrift:number,
  boundaryStops:number, foreignStops:number}, inputEventsApplied: number,
  error (optional): {kind: string, message: string}}` (trial checksSummary and
  invariantsSummary are exactly the same shapes as `run_frames` result fields;
  each optional summary is present iff the resolved trial supplied the
  corresponding `checks`/`invariants` field; `memory[].name` is null when
  unnamed and memory digests follow `run_frames` rules).
- `warnings: string[]`
- `reportPath: string|null`
- `progressPath: string|null`
- `exportPath` present iff supplied: string

Report JSON is `ReportManifestCore` (§2.2, kind `snapshot_fork`) plus compact
payload (`trials` rows, no byte arrays) and evidence refs; report/progress
files write `progress.json` latest atomic
`{schemaVersion:1, runId, tool:'snapshot_fork', status:'running'|'completed'|'failed'|'timeout'|'cancelled', totalTrials, completedTrials, passedTrials, failedTrials, skippedTrials, timeoutTrials, cancelledTrials, updatedAt:ISO}` and `progress.jsonl` appends one JSON line per `progressEveryTrials` cadence and final update with the exact same object shape/keys (no per-trial detail fields). Counter fields use the exact summary predicates above (`timeoutTrials` = count `status==='timeout'`; `cancelledTrials` = count `status==='cancelled'`); `status` is `'running'` while in progress and the derived top-level status on final update; deterministic hash uses §2.2 exclusions; report compact cap 5 MiB.

Tests: strict request/source XOR/branches XOR/trial merge override/unknown
fields/caps across trials/effectiveConcurrency formula/memory clamp; worker
reuse vs fresh determinism RAM/effective regs FL masked; worker failure
recycle/skip preflight; failFast running cancelled + remaining skipped + order;
timeout per-branch vs overall partial report/progress; memoryWrites placement/
no leak across UNDUMP; input events/release; foreign stop reporting; VICE
version absent/warn/mismatch reject/allow; reportName/exportPath/overwrite
(overwrite rejected without exportPath); includeReport false vs exportPath
implies report; progress.json/progress.jsonl exact shape and counters;
mixed-warp trials per-trial warpUsed and top-level true iff any resolved trial
warp true; top-level status completed for completed ok:false check failures
with failFast:false vs failed for failFast/failed/skipped/worker failure,
timeout/cancelled precedence; exact checksSummary/invariantsSummary shapes;
permissions all profiles/no side effects; cleanup no stray x64sc/temp/ports;
real-VICE 8-worker probe + 500-trial scaling smoke (measured vs projected
labeled); port-collision retry; `from:'primary'` preserves running state and
temp cleanup.

---

## 7. Phase 3 — Memory, waits/scenarios and replay

### 7.1 `memory_checksum` and `memory_compare` (ENH-004)

Both new tools use static `read`, are batch-allowlisted (26→28), strict JSON
object schemas, produce no artifacts/images and add no spaces beyond F1
(§5.4.2). Result fields below are always present; optional sub-object fields
are noted explicitly.

`memory_checksum` request (strict):
```
{
  "address": integer 0..65535,
  "length": integer 1..65536,                 // address + length - 1 <= 0xffff
  "algorithm": "fnv1a32"|"crc32"|"crc16ccitt"|"sha256" (default fnv1a32),
  "bank" (optional): string, "io" (optional): true, "colorRam" (optional): true,  // at most one; default bank "default"
  "includeHex" (optional): boolean default false,        // allowed only when length <= 4096
  "expected" (optional): string,                         // exact digest width; optional 0x/case normalized
  "compare" (optional): "eq"|"ne" default "eq"           // valid only with expected; compare without expected rejected
}
```
Result: `{address, end, length, algorithm, digest, bytesRead, space, bank,
io:boolean, colorRam:boolean, normalized:'low-nibble'|null}` plus `hex`
present only when `includeHex:true` (lowercase), and `expected` (normalized
lowercase), `compare` (`'eq'|'ne'`) and `matches:boolean` present iff
`expected` was supplied. `end = address + length - 1` inclusive; overflow
`address + length - 1 > 65535` rejected (`$ffff` length 1 is valid);
`includeHex` with length >4096 rejected actionably; expected mismatch is a
normal result (`matches:false`), while validation/read failures throw one
actionable sentence. Space echo: `space/bank` are `'default'`, `'ram'`,
`'io'`, `'color'` or the named VICE bank; `io`/`colorRam` booleans reflect the
requested selector.

`memory_compare` request (strict):
```
{
  "a": { "address": 0..65535, "length": 1..65536,
         "bank" (optional): string, "io" (optional): true, "colorRam" (optional): true },
  "b": { "address": 0..65535, "length": 1..65536,
         "bank" (optional): string, "io" (optional): true, "colorRam" (optional): true },
  "maxMismatches" (optional): integer 1..256 default 64,
  "includeValues" (optional): boolean default true
}
```
Only the `a`/`b` shape is accepted (manual shows the mapping from flat
`addressA`/`addressB` examples). Behavior:
- Validate both sides, spaces and overflow before reads; read streaming chunks
  ≤4096 under one `withResume`; compare `comparedBytes = min(lengthA,
  lengthB)` bytes; count every mismatch across compared bytes.
- Result (always includes all keys; no `matches` field):
  `{identical:boolean, lengthA:number, lengthB:number, comparedBytes:number,
  lengthEqual:boolean, lengthMismatch:boolean, mismatchCount:number,
  firstMismatch:{offset:number, addressA:number, addressB:number,
  a (optional):number, b (optional):number}|null, mismatches:Array<{offset:number,
  addressA:number, addressB:number, a (optional):number, b (optional):number}>,
  mismatchesTruncated:boolean, maxMismatches:number,
  includeValues:boolean, a:{address:number, endAddressInclusive:number,
  length:number, space:string, bank:string, io:boolean,
  colorRam:boolean}, b:{same}}`.
  `lengthMismatch = lengthA !== lengthB`; `identical = !lengthMismatch &&
  mismatchCount === 0`; `firstMismatch` is `null` when identical (also null
  when comparedBytes is 0); `mismatches` is the first `maxMismatches` entries
  ascending by offset; `mismatchesTruncated = mismatchCount >
  mismatches.length`; `includeValues:false` omits both `a` and `b` from
  `firstMismatch` and from every `mismatches` entry (only offset/addresses
  remain).
- Hashes/vectors/spaces/color normalization follow F1; color low-nibble
  normalize only C64/C128 `$d800-$dbff`; unknown bank error lists available
  banks; I/O side-effect caveat documented. **Wait/gameplay integration is
  defined normatively in §5.1.5 and §7.2.2**; this section does not redefine
  edge/memoryHash rules. Batch: both tools allowed, static read, read-only
  profile allowed, no image.
- Tests: vectors/expected normalization/overflow `$ffff` byte accepted and
  length-2 rejected/spaces/color/io conflicts, chunk reads 64KiB, compare
  length mismatch/truncation/firstMismatch null/includeValues false omits
  values everywhere/no matches field, batch, no artifacts, condition/assertion
  integration tests from §5.1.5/§7.2.2.

### 7.2 `wait_for_condition` extensions and gameplay scenario v2 (ENH-005)

#### 7.2.1 `wait_for_condition` additions

Build on the single normative §5.1.5:
- XOR `condition` / `conditions` 1..8 with `mode` only with `conditions`;
  `memoryHash` condition cap 4096; reject multi-sets mixing raster/expression
  with other types; stop vs frame-poll granularity matrix as §5.1.5.
- Request adds `minFrames`, `afterFrame`, `maxFrames`, `retry` per §5.1.5;
  `timeoutMs` remains 1..300000 default 10000.
- Result adds `conditions` array of `{index,type,met}`, `matchedIndex`,
  `granularity:'stop'|'frame-poll'`, `framesAdvanced`, `attempts`, `retries`,
  `minFrameSatisfied`, `sessionGeneration`; existing fields preserved.
- Permission static `emulator-control`; already batch-allowlisted; dynamic
  step permission checked by batch as emulator-control.
Tests: matrices all/any/multi, hash polls, mixed rejection, retries, generation/
stale, timeout/no-retry, min/max frames, cleanup/abort, maxFrames, retry
opt-out location, summary metadata.

#### 7.2.2 Gameplay scenario schemaVersion 2 (and v1 compatibility)

Versioning (fixed):
- **v1** accepts existing syntax plus these additive fields only:
  - optional condition fields `edge (optional):'rising'|'level'`, `minFrames (optional):0..3600`;
  - additive `memoryHash` condition and additive `memoryHash` assertion;
  - additive request field `retry` (below).
  v1 is single-condition only: `conditions`, `mode`, `ready`, `vars`, `macros`,
  `repeat`, `for`, `until` are rejected as unknown/invalid fields. v1 default
  condition edge is `'rising'` for `memory`/`register`/`memoryHash` (eq/ne),
  `'level'` for `raster`/`frame`/`expression`; `compare:'changed'` is
  transition-based and rejects explicit `edge`. v1 behavior fixes (generation
  fence, edge default, retries, isolated startup barrier) are documented in
  §10.2; `edge:'level'` is the compatibility escape for level waits; the
  generation fence and isolated startup barrier have **no opt-out**. v1 result
  shape is otherwise unchanged except additive `sourcePointer`/`callPointers`
  where relevant and metadata; v1 `stepsTotal` remains static as before.
- **v2** requires explicit `schemaVersion:2`; strict validation/compile before
  any VICE session/file/artifact side effect. Adds top-level `vars`, `macros`,
  `ready`, and new ops/fields below; conditions with `conditions`/`mode` are
  allowed in `waitUntil`/`assertUntil`/`until`/`ready`.
- **Retry request location (v1 and v2):** `gameplay_test` request accepts
  `retry (optional): {maxAttempts (optional): integer 1..5 default 3,
  falseStopRetries (optional): integer 0..5 default 2}` identical to §5.1.5, applying
  to every scenario condition wait/assertUntil/until iteration. It is an
  additive request field; scenario step objects do not carry per-condition
  retry. `retry:{maxAttempts:1,falseStopRetries:0}` disables retries.
- **Request timeout/status (v1 and v2):** `gameplay_test` request adds
  `timeoutMs (optional): integer 1000..900000 default 300000` (replaces the fixed 300 s
  wall; cleanup grace 10 s). Timeout returns a structured result with
  `status:'timeout'`, `ok:false`, `partial:true`, failure kind `'timeout'` and
  preserved evidence; cancellation returns `status:'cancelled'`, `ok:false`,
  `partial:true`, failure kind `'cancelled'` after cleanup; normal results
  include `status:'completed'|'failed'` and `partial:false` additively.
  Server-level `notifications/cancelled` still replies `Run cancelled.` per
  §2.4 after cleanup; no case silently loses evidence.
- **Continue-on-error (v1 and v2):** the existing request flag
  `stopOnFailure (optional): boolean default true` is the continue-on-error contract.
  When `stopOnFailure:false`, non-fatal step failures (assertions, waitUntil/
  assertUntil failures, non-fatal step errors) are recorded in `failures`,
  increment `stepsFailed`, add failed/skipped entries with reasons, and
  execution continues through all remaining steps collecting every failure.
  Fatal conditions always stop execution even when false: compile/validation
  errors, `maxFrames` exceed, wall timeout, cancellation, backend/session
  failure, cleanup failure, invalid permissions (preflight). Result keeps
  `failures`, `stepsFailed`, `stepsSkipped`, `skipped` and adds `status`/
  `partial`; tests pin collection of multiple failures and fatal precedence.

v2 top-level and request schema:
- `vars`: object ≤64 entries. Names match `^[A-Za-z_][A-Za-z0-9_]{0,63}$`;
  reject names `__proto__`, `prototype`, `constructor`; values are boolean,
  finite number (integer/float finite within IEEE-754, no NaN/Infinity), or
  string ≤1024 characters. Tool request `gameplay_test` adds optional `vars`
  with the same scalar bounds; overrides must name declared scenario vars
  (unknown error lists declared names). Substitution is single-pass,
  non-recursive and applies to string **values** only (never object keys):
  whole-string `"${name}"` injects the typed scalar then schema validation;
  embedded `${name}` replaces with `String(value)`; `$${` escapes to literal
  `${`; undefined variable is a validation error with JSON path and declared
  names; no object/array/eval/arithmetic substitution.
- `macros`: object ≤64 macros; names match identifier regex; each
  `{params (optional): string[] (1..16 unique identifiers), steps: Step[] (1..1000)}`
  strict. Macro call op `{op:'macro', name, args (optional): Record<string, scalar>}`:
  all declared params required, extra args and missing args rejected
  actionably; no default args; compile-time expansion, lexical parameter
  scope; no recursion/cycles (detected), expansion depth ≤8; params/vars obey
  the same scalar rules; compiled macro steps count toward compiled plan
  limits; step provenance uses RFC6901 `sourcePointer` and `callPointers`
  (below).
- `ready`: `{frames (optional): integer 0..600 default 0, condition (optional): WaitCondition,
  conditions (optional): WaitCondition[] 1..8, mode (optional):'all'|'any', timeoutFrames (optional):
  integer 1..3600 default 120, minFrames (optional): 0..3600 default 0}`; require at
  least one of `frames>0`/`condition`/`conditions`; XOR condition vs
  conditions; mode only with conditions; condition restrictions match
  `waitUntil` (multi only memory/register/memoryHash/frame; single raster/
  expression allowed only alone; default edges per §5.1.5; hash cap 4096).
  Barrier runs after backend ready and isolated entry barrier, before initial
  reference screenshot and step 0: advance `frames` (counted in
  `framesAdvanced`/`maxFrames`), then wait conditions under `timeoutFrames`
  and global `maxFrames`; failure returns structured initial failure with
  step index 0, phase `'ready'`, evidence, and no steps run.
- Loops/ops (v2 only, strict union):
  - `{op:'repeat', count: integer 1..1000, body: Step[] (1..500)}` compile-time
    expansion.
  - `{op:'for', var: identifier, from: integer|string template, to:
    integer|string template, step (optional): integer nonzero (default 1), body}`:
    after substitution bounds are integers in -1,000,000..1,000,000; step
    direction must match (`step>0` with `from<=to`, or `step<0` with
    `from>=to`); iteration count 1..1000 validated preflight; empty/infinite
    loops rejected; loop variable shadows outer variables for body expansion.
  - `{op:'until', condition (optional) | conditions (optional) (1..8) + mode (optional), atLeastOnce (optional):
    boolean default false, timeoutFrames (optional): 1..3600 default 120, maxIterations (optional):
    integer 1..1000 default 100, minFrames (optional): 0..3600 default 0, body:
    Step[]}`: conditions restricted to host-evaluable `memory`, `register`,
    `frame`, `memoryHash` (raster/expression rejected actionably, suggesting
    `waitUntil` inside body). `atLeastOnce:false` (default) evaluates the
    condition before the first iteration and skips the body when met;
    `atLeastOnce:true` executes the body once, then checks after each
    iteration. `timeoutFrames`, `maxIterations`, `minFrames` and global
    `maxFrames` are enforced; timeout/maxIterations/global maxFrames are fatal
    step failures; body frames count globally; `measure` cannot cross an
    `until`/loop/macro expansion boundary; no nested `until` + measure
    pairing across boundaries.
  - `{op:'waitUntil'|'assertUntil'}` accept multi conditions + `edge`/
    `minFrames`/retry semantics per §5.1.5; `assert` adds `memoryHash`
    exact shape below and `memory` scalar word support (§7.4); condition
    restrictions match `wait_for_condition`.
  - `measure`/`endMeasure`: one active measure at a time globally per
    execution; must pair within the same scope/loop iteration/macro expansion
    (opened in body and closed outside rejected); compile validation catches
    unmatched/boundary-crossing pairs. `measure {kind:'budget'}` inline budget
    options exact (same shapes as §6.2 `subsystems`/`budgets`; `subsystems` is
    an array 1..16 of the exact `ActiveSubsystem` shape from §6.2, `budgets`
    an array 1..8 of `{name,cycles}`, all validation/collision rules identical):
    `{mode (optional): 'period'|'active', subsystems (optional): ActiveSubsystem[],
    budgets (optional): Array<{name:string, cycles:integer 1..1000000}>,
    budgetCycles (optional): integer 1..1000000, includeVicDmaEstimate (optional): boolean,
    markerPolicy (optional): 'strict'|'tolerant', perFrame (optional): boolean}`;
    `frames` is rejected inline.
    Effective config defaults apply unless overridden; an active budget
    measure runs over the frames advanced between `measure` and `endMeasure`
    (window bounded by scenario backend frame advancement, boundary handling
    delegated to the shared active engine/backend), and the normalized active
    result attaches to the measurement result. Inline `marker` is not accepted
    (same active-only restrictions as §6.2).
- **`memoryHash` assertion (v1 and v2 additive):** exact
  `{kind:'memoryHash', address:0..65535, length:1..65536 (condition cap 4096),
  algorithm (optional): 'fnv1a32'|'crc32'|'crc16ccitt'|'sha256' default 'fnv1a32',
  expected: string required, compare (optional): 'eq'|'ne' default 'eq', bank (optional): string,
  io (optional): true, colorRam (optional): true}`; selectors same F1 at most one; overflow
  `address+length-1<=0xffff`; expected normalized. Failure details include
  address range, algorithm, expected/actual digest, space; failure memory dump
  policy includes the hash range subject to existing caps with warning when
  omitted.
- Limits table (v1 unchanged where existing; v2 additions enforced preflight):
  | Item | Limit |
  |---|---|
  | input JSON bytes | 1 MiB |
  | declared step nodes | ≤1000 |
  | compiled leaf plan steps | ≤5000 |
  | runtime executed leaf steps | ≤10000 (error when exceeded) |
  | loop/macro nesting depth | ≤8 |
  | repeat/for iterations | 1..1000 each loop |
  | until maxIterations | 1..1000 (default 100) |
  | macros | ≤64, body ≤1000 steps, params ≤16 |
  | conditions per set | ≤8; combined expression ≤255 bytes |
  | vars | ≤64; identifier regex `^[A-Za-z_][A-Za-z0-9_]{0,63}$`; finite number or boolean or string ≤1024 |
  | maxFrames | 1..3600 default1200 (existing) |
  | timeoutMs | 1000..900000 default300000 + 10 s cleanup |
  | action `vars` request | ≤64 entries |
- Compile/validation order: strict load → v2 var merge/validate → macros/for/
  repeat compile → leaf validation/measure pairing/scope checks → limits →
  preflight permissions/exports/snapshot/checkpoints → start VICE → ready/
  entry barriers → initial screenshot → execute. Provenance uses exact
  `sourcePointer: string` (RFC6901 pointer into authored scenario document:
  `/steps/<index>`, or `/macros/<name>/steps/<index>` for macro definitions) and
  `callPointers (optional): string[]` chain up to depth 8 when macro-expanded;
  failure/skipped entries retain `step` execution ordinal and `stepIndex` plan
  index and add `sourcePointer`/`callPointers`. Result `scenario.schemaVersion`,
  `scenario.compiledSteps`, `scenario.stepsTotal` executed leaf count,
  `stepsPassed`, `stepsFailed`, `skipped`/skipped count, retry counts,
  `status`, `partial`.
- Execution/report:
  - Track `framesAdvanced` through barrier/ready/loops/until/waits/waitFrames;
    enforce global `maxFrames`; timeout/abort fatal with structured partial
    result and cleanup; retries surfaced in counts/warnings; readiness barrier
    executed per semantics above.
  - Result `stepsTotal` for v2 counts executed leaf steps; v1 static as before.
  - `profile`/`sid` measurements carry new method/attribution/actual-duration
    metadata; `measure`/`endMeasure` results normalize active budget per §6.2.
- **Isolated startup barrier (all isolated scenarios v1/v2):** after the
  isolated entry stop is consumed through `runToEntry()` (hidden entry
  checkpoint removed), reset control epoch/frame/stopwatch, then advance
  **one full frame** to initialize RAM/registers before the scenario timeline
  zero. This barrier frame is **not** counted in `framesAdvanced` or
  `maxFrames`; it is reported in warnings and metadata `warmupFrames:1` (plus
  metadata `barrierFrameAdvanced:true`); the initial reference screenshot is
  taken after the barrier. Primary scenarios keep live session timing with no
  implicit warmup; generation fence/edge fixes apply. Reference screenshots
  and v2 ready use post-barrier state.
- Tests: v1 compatibility suite incl memoryHash/edge/minFrames/retry/single-
  condition rejection of v2 fields and behavior fixes; v2 vars/macro bounds/
  prototype/substitution/escape/no key interpolation; loops/provenance/
  limits/measure pairing/until atLeastOnce default false; ready barriers
  repeated real-VICE first-run; multi conditions/hash; stopOnFailure false
  multi-failure collection and fatal precedence; timeout/cancel partial result
  and evidence; active budget measure over measure window; 25-run stress with
  stable conditions; docs/examples.

### 7.3 `input_replay` schema cleanup and v2 loops (MCP-015 + ENH-005)

Schema cleanup:
- Per-action parser accepts advertised union fields with proper action errors:
  - `record_start`: adds `target (optional): 'primary'|'isolated'` parsed
    both; record_start is static read plus dynamic emulator-control as
    existing; if target `'isolated'`
    reject actionably before side effect:
    `Input replay record_start records the live primary session; omit target
    or use target "primary".` target `'primary'` works like default.
  - `record_stop`: adds `id (optional): string`; if supplied must equal active
    recording base id; mismatch error names active id and leaves recording
    active (no side effect); no id works. Response returns stored actual id
    (including collision suffix if any; document base id vs stored id).
  - Unknown fields still rejected with actionable action message; existing
    `play/verify/delete/list` schemas unchanged; unified JSON schema
    descriptions/comments updated; manual input_replay action table corrected
    (`target` record_start, `id` record_stop).
- Replay v1/v2 format and migration:
  - Top-level `schemaVersion: 1|2`. **Both v1 and v2 accept optional additive
    `cropMode (optional): 'standard'|'legacy'`.** New v1 and v2 recordings default
    `cropMode:'standard'` and write the field; an old v1 manifest without
    `cropMode` has effective crop `'legacy'` for `screenSha256` checkpoints/
    captures; an explicit recorded `cropMode` is used for those checks. v2
    records `cropMode` default `'standard'` (field always written on record).
    v1 rejects only v2 `repeat`/`everyFrames`; `cropMode` is additive in v1
    and accepted by strict readers with migration tests. For v1 compatibility
    keep `frames` `0..1,000,000` (existing v1 accepts 0); v2 uses the same
    `0..1,000,000` bounds; JSON ≤16 MiB; events total expanded ≤1,000,000. Keyboard
    events remain capability-gated with an explicit actionable error because
    VICE has no matrix injection (the `type_text` KERNAL-buffer limit in §9.1
    applies equally).
  - Event fields unchanged except v2 `repeat (optional): integer 1..1000`
    default 1 and `everyFrames (optional): integer 1..1,000,000` required iff repeat>1
    (if repeat===1, everyFrames rejected).
  - Bounds/expansion:
    - For all events, expanded base frame `frame + (repeat-1)*everyFrames`
      must be ≤ replay.frames (for press also plus press duration:
      `frame + (repeat-1)*everyFrames + frames <= replay.frames` where
      `frames` = press duration 1..600).
    - For `press`: require `everyFrames > frames` (when repeat>1) so repeated
      presses cannot overlap and each synthetic release frame is strictly
      before the next expanded press (equality would collide on
      `(frame,sequence)`); validate each expanded press release frame
      `expandedFrame + frames`; synthetic release emitted at release frame
      with same sequence/registered synthetic marker; collision with any
      declared/expanded event at same `(frame,sequence)` after expansion is
      validation error (names event index/expanded index).
    - `set` persists; no synthetic release; `release` no duration; `frames`
      field on non-press as existing schema rules.
    - Ordering after expansion: frame asc, joystick before keyboard, sequence
      asc, repeat index asc; deterministic; reject duplicate declared
      `(frame,sequence)` across events for all event types; the key is unique.
    - Expanded event cap 1e6; error names original event + expansion count.
    - Compact JSON stored on disk retains repeat fields (not expanded);
      canonical deterministic serialization; runtime expands; round-trip
      stable.
  - Verify/compare:
    - Register comparisons normalize FL bit 5 (`normalizeCpuFlags`) for
      snapshot-origin restores (applies v1/v2 verification; documented false-
      failure fix; tests v1 fixture).
    - Screen SHA compare uses the effective `cropMode` rule above: old v1
      without field → legacy; new v1/v2 recordings standard and field written;
      explicit cropMode used for checkpoints/captures.
    - Play/verify v1/v2 uniform; context/snapshot/build rules unchanged.
Tests: per-action schema/target isolated no recorder/no file; record_stop id
mismatch leaves active; v1 byte-stable round-trip and v1 frames=0 accepted;
v1 additive cropMode missing legacy/new written standard; v2
repeat/everyFrames validation bounds/end/press overlap (everyFrames===frames
rejected)/collision/duplicate/expanded cap; order and synthetic
releases; play/verify loop fixtures real-VICE; v1 rejects repeat/everyFrames
only; FL mask/register and crop compatibility; strict replay manifest reader
migration; keyboard events capability error; batch/permission unchanged.

### 7.4 Scalar word memory assertions (MCP-016)

- Shared assertion parser (`assertions.ts` and gameplay normalization):
  scalar expected 0..65535; 0..255 one byte; 256..65535 little-endian
  two-byte word at address; byte arrays unchanged 1..4096; overflow test is
  `address + length - 1 <= 0xffff` (valid one-byte assertion at `$ffff`;
  reject `$ffff` word/length-2). `mask` remains 0..255 only with single-byte
  scalar (reject with word or array actionable). Failure offsets report byte
  offset/address; dump length 2 for word.
- Tool schemas (`assert_memory`, `gameplay_test` memory assertion): numeric
  max 65535; descriptions/`$comment` clarify word little-endian and mask rule;
  JSON Schema cross-field runtime note; existing array semantics unchanged.
- Tests: scalar values 0/255/256/0x1234, equality/ne/mask, mismatch offset,
  dump length, schema reject 65536/word+mask, boundary one-byte `$ffff`
  accepted and `$ffff`-word rejected, gameplay word assertion, registry
  snapshot update, manual docs for assert_memory and gameplay memory
  assertions.

---

## 8. Phase 4 — Artifacts, reports and metadata

### 8.1 `project_analyze` metadata (MCP-002)

Additive result fields:
- top-level `machine` (from project config).
- `lastBuild.endAddress` = `loadAddress + size - 1` inclusive number when
  `lastBuild` exists with a PRG payload (`size > 0`); the field is absent when
  `lastBuild` is absent, failed, or has no payload. Existing lastBuild
  failure/no-build shapes are preserved.
- `lastBuild.prgRange = {start, end, startHex, endHex}` inclusive, present when
  payload is known; hex convention is fixed globally for 16-bit addresses:
  `$` plus lowercase zero-padded 4 digits (`$0400`, `$2000`, `$ffff`); longer
  values are not padded. `addressHex`/`startHex`/`endHex` follow this rule.
- `lastBuild.labelList = [{name,address,addressHex}]` sorted by address
  ascending then name ascending; cap 1000 entries with
  `labelsTruncated:boolean`; existing `labels:number` total count preserved.
  Fields are omitted consistently when no build/labels exist.
Tests: machine, range/end inclusive (`$ffff` one-byte boundary), hex format,
sorting/cap/truncation, no-build shape, docs schema tests.

### 8.2 `project_list` pagination/filtering (ENH-006)

Keep existing `collectProjectFiles` bounded helper for `project://tree`,
`resolveEntry`, `project_analyze` (bounded default documented). Add separate
paginated walker `collectProjectFilesPage` for the tool. Request (strict):
- `limit`: integer 1..500 default 500.
- `offset`: integer ≥0 default 0; mutually exclusive with `cursor` (both
  rejected).
- `cursor`: opaque base64url JSON `{v:1, afterPath:string,
  filtersHash:string}`; invalid JSON/base64/version/fields is an actionable
  error; cursor and offset are mutually exclusive. Cursor is exclusive
  (`afterPath` itself is not returned).
- `path`: project-relative directory prefix, default root; validate normalized
  relative POSIX path, reject absolute, NUL, `..`, symlink escape.
- `extensions`: array 1..16 of strings each 1..16 chars matching
  `[A-Za-z0-9]+` with optional leading dot; normalized to lowercase with a
  leading dot (deduplicated/validated); required shape.
- `exclude`: array 0..32 (when present 1..32) project-relative prefixes or
  directory component names; matches any component or prefix; max 32.
- `maxDepth`: integer 1..32 default 4.
- Fixed immutable skipped directories: `skippedDirs = ['node_modules','.git',
  'build','out']` (not configurable); dotfiles/dot-directories and symlinks are
  always skipped. Deterministic global lexicographic sort of project-relative
  POSIX path strings by UTF-8 code point ascending (standard code-point order,
  tie broken by full path).

Cursor/filter binding and pagination:
- `filtersHash` = full lowercase SHA-256 hex of canonical JSON (sorted keys,
  no whitespace) of `{path, extensions: normalized sorted lowercase with
  leading dot, exclude: sorted, maxDepth}`. Validate cursor parse and
  `filtersHash` equality against current effective filters; mismatch or
  tampered cursor → actionable error.
- `total` is the number of matching files after filters; entries are sliced by
  effective start index: `offset` when offset is used, or the index after
  `afterPath` when cursor is used (response `offset` is that effective start
  index). `returned = entries.length`; `hasMore = effectiveOffset + returned <
  total`; `truncated = hasMore`; `nextOffset` is `effectiveOffset + returned`
  when hasMore else null; `nextCursor` is `base64url({v:1, afterPath:
  lastReturned.path, filtersHash})` when hasMore else null. Offset beyond total returns empty
  entries/total with hasMore false and null next fields.
- Scan safety cap: `MAX_PROJECT_SCAN_ENTRIES = 100000`; if traversal visits
  more than 100,000 entries before finishing the filtered walk, return an
  actionable error naming the cap and suggesting `path`/`exclude` filters (no
  silent truncation). Paths outside project root/realpath confinement rejected.
- Response exact: `{entries:[{name,path,isDir:false}], total, offset, limit,
  returned, hasMore, truncated, nextOffset:number|null,
  nextCursor:string|null, effective:{path,extensions,exclude,maxDepth,
  skippedDirs}, warnings:string[]}`. No-arg `project_list` returns the same
  legacy entries shape plus metadata; existing tests updated additively.
Tests: >500 file fixture (620), pages no gaps/duplicates with offset and
cursor, filters each, cursor binding/invalid/tamper, offset+cursor error,
maxDepth, symlink/dot/SKIPPED skip, >100k scan limit fake, effective offset
when cursor supplied, legacy entries, all hex/path conventions.

### 8.3 `test_report` gameplay/v4 bundles, list/export (MCP-005 + ENH-006)

- Use F4 shared classifier/manifest per §2.2 (single registry):
  - `list` supports `kind` filter of all 6 kinds: `kind (optional): ReportKind |
    ReportKind[]` (1..6 unique values; single existing string remains
    accepted). Returns `{kind,tool,runId,title,status,ok,createdAt,build,
    machine,videoStandard,summary}` where `status` is normalized to the §2.2
    core enum (`completed|failed|timeout|cancelled`) with legacy mapping;
    existing entry fields preserved and additive `kind/tool/status/ok`.
  - Gameplay bundles validate scenario/evidence shape — no false malformed
    warning; corrupt/unknown produce explicit warning with path/reason; legacy
    test_report manifests without comments/kind accepted by schema shape as
    `test_report`.
  - Deterministic listing order existing convention; `list` action requires
    static `read` only; dynamic write only for export.
- `export` action exact:
  - Request adds `action:'export'`, required `runId` (safe `runId`), required
    `exportPath` project-relative directory (dynamic `write` preflight before
    reads/writes), `includeEvidence (optional): boolean default true`,
    `overwrite (optional): boolean default false` (allowed only export). Existing
    target planned files conflict → preflight error when `overwrite:false`;
    `overwrite:true` replaces atomically per staged directory/files; target
    directory may exist with unrelated files but planned file conflicts obey
    overwrite; confinement/symlink/non-regular rejection via F5; staged temp
    directory + atomic rename/rollback leaves no partial target/cache
    mutation.
  - Exact per-kind exported file sets (all paths relative to export
    directory):
    - `test_report`: `report.json`, `report.html`, plus with `includeEvidence`
      true `assets/**` and referenced evidence files under
      `reports/<runId>/` plus referenced `frames/`/`diffs/` paths.
    - `gameplay_test`: `report.json`, `report.html` when the bundle contains
      it (legacy), plus with `includeEvidence` true `assets/**` and referenced
      evidence under `reports/<runId>/` plus referenced `frames/`/`diffs/`.
    - `run_frames` / `snapshot_fork`: `report.json`, `progress.json`,
      `progress.jsonl`, plus with `includeEvidence` true `assets/**` and
      referenced evidence paths.
    - `sid_compare` / `sprite_mux_check`: `report.json`, plus with
      `includeEvidence` true `assets/**` and referenced evidence paths.
    - Never export snapshots/builds/benchmarks/replays binaries; evidence
      allowlist is `report.json`, `report.html`, `progress.json`,
      `progress.jsonl`, `assets/**`, referenced evidence files under
      `reports/<runId>/`, referenced `frames/`/`diffs/` paths.
    - `includeEvidence:false` exports only `report.json`/`report.html` (when
      present). Total export byte cap is `maxArtifactBytes` 25 MB: when
      `includeEvidence:true` and optional evidence would exceed the cap, omit
      optional evidence files oldest/largest deterministic order, warn with
      omitted paths/counts, never truncate `report.json`/`report.html`; if core
      files alone exceed cap, actionable error. `report.json` compact cap
      5 MiB (existing legacy 2 MiB manifests accepted).
  - Response exact: `{action:'export', ok:true, runId, kind, exportPath,
    files:[{path,bytes,sha256}], omitted:[{path,bytes,reason}],
    warnings:string[]}`; exported files include `report.json` and permitted
    optional files.
  - Export never modifies baselines/source; failure leaves no partial target
    or cache mutation; works for all 6 recognized kinds and rejects malformed
    bundles actionably.
- Collection hook exact:
  - `COLLECTED_REPORT_TOOLS` exact final set (16): `assert_memory`,
    `pal_ntsc_test`, `screenshot_sequence`, `screen_diff`, `gameplay_test`,
    `frame_budget`, `visual_regression`, `performance_regression`,
    `input_replay`, `memory_checksum`, `memory_compare`, `run_frames`,
    `snapshot_fork`, `sprite_mux_check`, `sid_compare`, `batch_execute`.
  - Exclusions: `test_report` never collects itself; nested
    gameplay/batch/test_report steps are not collected recursively; setup/
    control tools, `screenshot`, `capture_region`, `sid_audio_record`,
    `artifact` and `test_report` are excluded. Action filters: `input_replay`
    collects only action `verify` (preserve existing; play is not a test
    assertion); `visual_regression`/`performance_regression` exclude `list`
    and `delete`; `sid_compare` collects only `compare` and `save_baseline`
    (not `list`/`delete`); all other listed tools collect every completed
    call. Failed calls of collected actions record `recordToolError` failure
    entries.
  - `batch_execute` is recorded as a container with flattened collected child
    results one level only; child result attribution uses child tool name; no
    double counting of the parent result; child failures recorded; missing/
    non-collected child results add a compact summary warning, not a result
    entry. Report content hook attaches the compact result with no inline
    image data, evidence refs only, and images stored as assets under the
    existing size cap.
  - Inactive test_report start/finish/abort/generate/list behavior unchanged;
    active run memory-only.
- Report HTML/JSON report generation:
  - Self-contained CSP `default-src 'none'; img-src data:; style-src
    'unsafe-inline'`, no JavaScript/external URLs, escape every dynamic string
    (names/messages/paths/symbols/warnings), data-URI images only under
    `maxArtifactBytes` 25 MB default, never truncate HTML. Header includes
    serverVersion/build IDs/hashes/machine/standard/frames/cycles/status
    counts and timestamps; add sections for new kinds; `report.json` uses the
    §2.2 core manifest + kind payload.
- Retention: existing test_report retention (20 bundles/30 days) applies only
  to recognized `test_report` bundles; `gameplay_test`, `run_frames`,
  `snapshot_fork`, `sid_compare`, `sprite_mux_check` bundles and their
  assets/evidence are preserved by default and never pruned as test_report;
  artifact prune (§8.4.3) protects referenced evidence/assets/pinned paths.
- Tests: mixed 6-kind list/status normalization/no false warning/corrupt;
  export each kind exact file sets, evidence cap omission warnings, overwrite/
  no-overwrite, permission, symlink/traversal/atomic rollback; collection set
  exact incl action filters/batch flatten/no double count; CSP/XSS/escaping/
  image budget/corrupt evidence; docs/manual table; legacy classifier/migration.

### 8.4 Visual/performance gaps and new `artifact` tool (ENH-006)

#### 8.4.1 `visual_regression`

Existing v3 features retained; additive:
- Request additions: `exportPath (optional): string` project-relative **directory**;
  `exportCurrent (optional): boolean default false`; `overwrite (optional): boolean default
  false`; `includeDiff (optional): boolean default true`. `exportPath` writes
  deterministic `difference.png` (rendered for compare even when inline diff
  is omitted) and, when `exportCurrent:true`, `current.png`; requires dynamic
  `write` (static tool `read`), `overwrite` only with `exportPath`; preflight
  target parent chain/confinement/`.git`/symlink/non-regular before capture;
  refuses existing target files when `overwrite:false`; `overwrite:true`
  replaces atomically temp+rename; returns `exportedFiles:[{path,bytes,
  sha256}]`; compare never modifies baselines; approve/delete unchanged.
- Per-mask/region diagnostics: result `metrics.masks` array of `{index,x,y,
  width,height,excludedPixels,changedPixelsInsideMask,maxChannelDelta}`
  computed from raw diff inside masks for evidence; overall metrics continue
  excluding masks and thresholds unchanged; baseline region single region
  reported in `metrics.region`.
- Crop contract (baseline crop only): manifest adds optional
  `cropMode (optional):'legacy'|'standard'` (old baseline missing = `'legacy'`); approve
  accepts `crop (optional):'legacy'|'standard'` default `'standard'` and records it;
  compare always uses the baseline's `cropMode` for live capture and reports
  `cropMode`; the compare request has **no** crop override (`crop` rejected at
  schema/parse); crop mismatch is impossible; old baselines continue legacy;
  strict baseline manifest migration tests accept `cropMode` and reject
  unknown fields.
- Tests: mask breakdown/max delta, export `difference.png`/`current.png`
  paths/bytes/sha/overwrite/permission/preflight/atomic, compare rejects crop
  field, old baseline legacy vs new standard approve/compare, strict manifest
  migration, existing integrity/tolerance tests.

#### 8.4.2 `performance_regression`

v3 already has thresholds, diff table, JSON report/export, save/list/delete.
Audit/close gaps:
- Add `format (optional): 'json'|'html'|'csv'` with `exportPath` (project file; write
  preflight on compare/save_baseline). When `format` is omitted, infer from
  extension: `.csv` → `csv`, `.html` → `html`, `.json` or other extension →
  `json` (other extension must still be a safe file path; `.json`/`.html`/
  `.csv` accepted; explicit format must match extension or actionable error).
  Dynamic write preflight, atomic existing rules. No change to default
  metrics/thresholds or period active-budget behavior; jitter caveat retained.
- CSV exact contract: single table only (no metadata preamble rows), header
  row exactly `metric,baseline,candidate,delta,percent,threshold,severity,note`
  followed by one row per regression entry in existing deterministic order;
  UTF-8, RFC4180 quoting, LF line endings. `severity` maps the entry's exact
  `severity:'warn'|'fail'` field (`performanceRegression.ts:367`); numbers are
  canonical decimal strings, `unavailable` for unavailable baseline/candidate,
  empty string for null delta/percent and absent note. Workload/build metadata
  lives in JSON/HTML only.
- HTML includes build metadata/workload and diff table with escaping; JSON
  keeps existing schema unchanged. Tests: CSV header/row/quoting/severity
  mapping, HTML content/escaping, extension/format mismatch, export
  permissions, existing threshold outcomes unchanged; no false determinism
  claims.

#### 8.4.3 `artifact` new tool

Strict request; action-specific validation rejects fields belonging to other
actions with actionable errors:
```
{
  "action": "list"|"inspect"|"prune" (default "list"),
  "kind": ArtifactKind | ArtifactKind[] (1..8 unique; list/prune),
  "prefix": string (artifact-root-relative normalized POSIX path prefix),
  "extension": string matching ^\.[a-z0-9]{1,15}$ (normalized lowercase leading dot),
  "sort": "newest"|"oldest"|"largest"|"ref" (default "newest"),
  "limit": integer 1..500 (default 100),
  "offset": integer >=0 (default 0),
  "cursor": string opaque base64url JSON {v:1, afterRef, sort, filtersHash},
  "ref": string (inspect only; artifact-root-relative POSIX path format <kind>/<subpath>),
  "hash": boolean (default false; inspect only),
  "maxAgeDays": integer 1..3650 (prune only),
  "maxFiles": integer 1..1000000 (prune only),
  "maxBytes": integer 1..10000000000000 (prune only),
  "apply": boolean (default false; prune only)
}
```
- `list`: recursively walks the artifact root across all 8 kinds including
  nested `builds/<buildId>/*`, `reports/<runId>/*` and `assets/**`; skips temp
  files and symlinks with warnings; confined realpath; filters by kind (single
  or array), prefix (artifact-root-relative POSIX), extension. Entries exact:
  `{ref, path, kind, bytes, createdAt, modifiedAt, extension}` where `ref` is
  the artifact-root-relative POSIX identifier `<kind>/<subpath>` and `path` is
  the same canonical normalized POSIX path; `extension` normalized lowercase
  with leading dot. Sort `newest` (createdAt desc, tie ref asc), `oldest`
  (createdAt asc, tie ref asc), `largest` (bytes desc, tie ref asc), `ref`
  (ref lexicographic asc); deterministic tie ref asc. Cursor is exclusive
  after `afterRef`, validates `sort` and `filtersHash` = lowercase SHA-256 hex
  of canonical JSON of effective filters `{kind normalized sorted, prefix,
  extension}`; offset and cursor mutually exclusive; invalid/tampered cursor
  actionable error. Response exact: `{action:'list', ok:true, root,
  entries, totalEntries, totalBytes, byKind:Record<ArtifactKind,
  {entries:number,bytes:number}>, limit, offset, returned, hasMore,
  truncated, nextOffset:number|null, nextCursor:string|null, warnings}`;
  `totalEntries`/`totalBytes`/`byKind` are after filters; `offset` is the
  effective start index; `hasMore = offset + returned < totalEntries`;
  `truncated = hasMore`; `nextOffset` is `offset + returned` when hasMore else
  null; `nextCursor` is the encoded cursor after the last returned ref when
  hasMore else null.
- `inspect`: `ref` only; resolves via read confinement, rejects
  project/absolute/outside/NUL/traversal, lstat rejects symlink (no follow) and
  non-regular files. `hash:true` computes SHA-256 only for regular files
  ≤100,000,000 bytes; larger files return `sha256:null, hashSkipped:true` with
  warning; `hash:false` returns `sha256:null, hashSkipped:false`. Reads at
  most 256 KiB for manifest classification; `manifestSummary` is present for
  JSON manifest candidates and exact:
  `{kind:'build'|'snapshot'|'replay'|'report'|'unknown', schemaVersion:
  number|null, validated:boolean, buildId:string|null, prgSha256:string|null,
  status:string|null, tool:string|null, runId:string|null, errors:string[]}`
  (bounded errors; oversized/invalid JSON yields kind `'unknown'`,
  validated:false, errors naming cause). `mime` maps by extension (`image/png`
  for `.png`, `application/json` for `.json`, `text/plain` for text types,
  `application/octet-stream` otherwise). Response exact: `{action:'inspect',
  ok:true, ref, path, kind, bytes, createdAt, modifiedAt, extension, mime,
  sha256: string|null, hashSkipped:boolean, manifestSummary (optional):object,
  warnings:string[]}`. `kind` is the top-level artifact kind; `path` canonical
  artifact-root-relative POSIX.
- `prune`: dry-run default (`apply:false` no writes); `apply:true` requires
  dynamic `write` preflight before listing/deleting. Allowed kinds only
  `frames`, `diffs`, `audio`, `reports`; default `kind` when omitted is
  `['frames','diffs']`. Any explicit `kind` containing protected kinds
  (`snapshots`, `builds`, `replays`, `benchmarks`) is rejected with
  `protected kind cannot be pruned` before side effects. At most one of
  `maxAgeDays`, `maxFiles`, `maxBytes` may be supplied (multiple rejected
  actionably). `reports` prune applies only to recognized `test_report`
  bundles (legacy/current) using existing test-report retention when no
  explicit limit is supplied; never deletes `gameplay_test`, `run_frames`,
  `snapshot_fork`, `sid_compare`, `sprite_mux_check` bundles/assets or unknown
  bundles. For `reports`, the pruning unit is the whole recognized `test_report`
  bundle directory (`reports/<runId>/`), not individual files: `maxAgeDays`
  compares the bundle manifest `createdAt`, `maxFiles` keeps the newest N
  bundles, `maxBytes` sums all files in each bundle, and candidate/removed
  entries report the bundle directory path with `kind:'reports'` and total
  bundle bytes: `ref` and `path` both equal `reports/<runId>`, `bytes` = sum
  of all regular files in the bundle, candidate `createdAt` = manifest
  `createdAt`, candidate `modifiedAt` = latest mtime in the bundle, removed
  entry `{ref,path,bytes}` uses the same values. `audio` requires at least one explicit limit
  (`maxAgeDays`/`maxFiles`/`maxBytes`); when `audio` is combined with other
  kinds, the explicit limit applies to all selected kinds (missing limit is a
  validation error naming `audio`), and `audio` selects regular files under
  `audio/` excluding any path protected as a baseline-pinned artifact.
  Explicit filters:
  `maxAgeDays` selects files older than threshold; `maxFiles` keeps newest N
  across selected eligible files and selects oldest excess; `maxBytes` keeps
  newest files until total bytes ≤ cap and selects oldest excess; candidates
  deterministic oldest-first (mtime asc, ref asc). Default frames+diffs policy
  with no explicit limit keeps newest 500 files and ≤200 MB total (existing
  retention; candidate union of both excess criteria). Protection: never
  delete pinned/current files; protect every artifact path referenced by
  retained report manifests/evidence/asset lists, current running/last build,
  and sid baseline pins/manifests (bounded reference scan; scan failure skips
  candidates with warning). Delete is best-effort oldest-first per-file atomic
  unlink; failures recorded, no cross-file rollback; remove empty owned
  directories only; symlinks rejected/skipped. `candidates` and `removed`
  arrays cap 1000 entries with truncation flags while counts/bytes cover all
  candidates/removals. Response exact: `{action:'prune', ok:true,
  applied:boolean, dryRun:boolean, candidates:Array<{ref,path,kind,bytes,
  createdAt,modifiedAt}>, candidateCount:number, candidateBytes:number,
  candidatesTruncated:boolean, removed:Array<{ref,path,bytes}>,
  removedCount:number, removedTruncated:boolean, removedBytes:number,
  freedBytes:number, keptCount:number, errors:Array<{path,message}>,
  warnings:string[]}`. No automatic background deletion.
- Tests: nested list/filter/sort/pagination/cursor/sort ref tie/invalid/
  symlink skip; inspect hash cap/skipped/summary schema/oversize/symlink/path;
  prune dry-run no writes, apply permission exact/no side effects denied,
  protected refusal, reports only test_report (gameplay/run/fork/sid/sprite
  preserved), default frames+diffs combined limits, explicit single-criterion
  rejection of multiple, audio explicit only, reference/pin protection,
  candidates cap/truncation, partial error reporting, temp cleanup;
  registry/docs count updates.

---

## 9. Phase 5 — Sprite multiplexer and SID regression workbench (ENH-007)

### 9.1 `MCP-014` keyboard matrix WONTFIX and `type_text` limitation

- Keep `keyboard_matrix` tool structured `{supported:false,machine,reason}`
  for VICE 3.9 (KEYBOARD_FEED is KERNAL buffer only; no public matrix
  injection; JOYPORT_SET device37 corrupts shared CIA lines). No fake backend,
  no joyport mapping.
- `type_text` uses VICE `KEYBOARD_FEED`, which fills only the KERNAL keyboard
  buffer after the program's IRQ scanner consumes it. It works for BASIC/
  editor input but cannot inject raw CIA keyboard-matrix scan codes and cannot
  drive programs that read the keyboard matrix directly; the limitation is
  stated in tool description, manual and tests. Scenario/replay keyboard
  operations remain capability-gated with actionable error/unsupported result
  (already present in v1 scenarios; verified and documented); `run_frames`,
  `snapshot_fork`, `input_replay` and `run_until` reject keyboard events/input
  actionably rather than silently dropping them.
- No keyboard-matrix backend is added in v4; a future VICE capability requires
  a new spike and explicit contract before changing this ruling.

### 9.2 `sprite_mux_check` (new tool)

Static `emulator-control`; dynamic `emulator-write` if `snapshot`; dynamic
`write` if `exportPath`; preflight all permissions and paths before spawn or
artifact creation. Strict request:
- `frames`: integer 1..600 default 60.
- `sampleEveryLines`: integer 1..(linesPerFrame - 1) default 16 (PAL
  linesPerFrame=312 max 311; NTSC linesPerFrame=263 max 262).
- `captureSpriteWrites`: boolean default true.
- `maxWriteEvents`: integer 1..50000 default 20000.
- `sprites`: array of unique integers 0..7 default `[0,1,2,3,4,5,6,7]`.
- `roleRules (optional): RoleRule[]` default `[]`; omitted or empty array is
  valid and means no role rules (`roleCoverage:'none'`); null/non-array
  rejected; at most 64 rules and at most 64 total matcher entries across all
  rules and selector arrays; each rule is
  `{name (optional): string 1..48, role:'actor'|'aura'|'cosmetic', priority (optional): integer
  0..255 default 0, addresses (optional): Array<number 0..65535 | hex string> max 16,
  pointers (optional): Array<integer 0..255> max 16, dataSha256 (optional): Array<string 64 hex>
  max 16}`. Each rule requires at least one non-empty selector array
  (`addresses`/`pointers`/`dataSha256`; empty selector arrays count as absent
  and a rule with none is rejected); duplicate supplied names and duplicate
  default names are rejected; default name is
  `rule-<1-based-index>`. Selectors within one rule are OR; the first matching
  rule in array order wins. Hex addresses accept `$xxxx`/`0x` case-insensitive
  and normalize to integers; hex digests normalize lowercase. `priority` is
  required for every rule when `policy:'cosmetics_demote_lowest_first'`
  (validation error if missing); otherwise optional default 0. Higher numeric
  priority means higher retention priority.
- `policy`: `'observational'|'mux_limits'|'actors_auras_never_drop'|
  'cosmetics_demote_lowest_first'` default `'observational'`.
- `limits`: strict object with `maxHardwareSlotsPerLine (optional): integer 1..8 default
  8`, `maxVirtualSpritesPerLine (optional): integer 1..64 default 8`,
  `maxSwapsPerFrame (optional): integer 1..64 default 8`, `maxSwapWriteSpanCycles (optional):
  integer 1..100000` (report-only when absent; violation when set and
  exceeded), `requireRolesForFullProof (optional): boolean default false`.
- `includeCollisions`, `includeReport`, `includeImage`, `includeSpriteSheet`,
  `includePerLine`: booleans default false.
- `reportName (optional)`: safe string 1..80 matching
  `^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$`; requires reporting (`includeReport:true`
  or `exportPath` supplied; reject otherwise); when supplied it is the
  complete `runId` (existing `reports/<runId>/` directory conflict is an
  actionable preflight error), else `runId` is generated
  `sprite_mux_check-<UTC timestamp>-<random>` per §2.2.
- `exportPath`: project-relative `.json`, requires write; `overwrite (optional):
  boolean default false` valid only with `exportPath` (reject otherwise);
  existing target refused unless `overwrite:true`.
- `snapshot`: string (cache name/permitted `.vsf`) only with
  `target:'isolated'`, dynamic emulator-write, F3 verification; mutually
  exclusive with `source`/`buildId`; `allowViceVersionMismatch (optional): boolean
  default false` only with snapshot (mismatch rejects unless true with
  warning, absent version warns).
- `target`: `'isolated'|'primary'` default `'isolated'`; `source`:
  `'last_build'|'running'|'build_id'` default `'last_build'` for isolated;
  `'running'` uses the verified running build identity if a live session
  exists, else actionable error; `buildId`: string required iff
  `source:'build_id'`, rejected otherwise; primary allows source only when
  omitted or `'running'` (requires a live session with verified running build
  identity) and rejects `snapshot`/`buildId`; `resume`: boolean default false,
  primary only (isolated rejects true).
- `timeoutMs`: integer 1000..300000 default 120000.

Validation/preflight:
- Only C64/C128 (shared VIC-II) is supported; other machines return
  `{supported:false, machine, reason}` before VICE spawn/artifacts/store
  access (schema still validated first).
- Resolve video standard/linesPerFrame; sample count =
  `frames * ceil(linesPerFrame / sampleEveryLines)` must be ≤60,000; reject
  pre-spawn with actionable message suggesting larger step/fewer frames;
  validate `sampleEveryLines <= linesPerFrame - 1` and `sprites` unique.
- RoleRule validation as above before spawn; role coverage computed from all
  observed configurations: `'none'` when no observed configuration matches
  (or no rules/zero observed configs), `'complete'` when every observed
  configuration matches a rule, `'partial'` otherwise.
- Snapshot only isolated; verified F3; dynamic permission preflight; export
  path F5 preflight; reportName requires reporting and report bundle
  directory (`reports/<runId>/`) conflict is rejected preflight; overwrite only
  with exportPath; reportName/export conflicts preflight.

Measurement (honest split):
- Line sampling exact: at each requested line `k * sampleEveryLines` for every
  integer `k >= 0` with `k * sampleEveryLines < linesPerFrame` (line 0 then
  every `sampleEveryLines`), at line start (VICE stops at cycle 0, documented), read VIC
  bank/pointers/data/flags: `$d000-$d01d` relevant registers, `$dd00/$dd02`,
  `$d018`, screen RAM pointer bytes `screenBase+$3f8..$3ff`; `samplesRequested
  = frames * ceil(linesPerFrame / sampleEveryLines)`; `samplesCollected` =
  number of distinct requested sample points successfully stopped/read (each
  requested point counted at most once); `missedStops = samplesRequested -
  samplesCollected`; `duplicateStops` = redundant stop notifications for an
  already-collected sample (ignored for collection and never increment
  `samplesCollected`); `sampleEveryLines`, `resolutionLines = linesPerFrame`;
  exact completeness definitions are the single source in the Policy decision
  matrix below (`lineComplete`, `exactTrace`, `measurementComplete`; result
  `measurement.complete = measurementComplete`).
- Write trace exact (when `captureSpriteWrites:true`): one store watchpoint
  per register `$d000-$d010` (17), `$d015` (1), `$d017` (1), `$d01b-$d01d`
  (3), `$d018` (1), `$dd00` (1) and 8 pointer-byte watchpoints on
  `screenBase+$3f8..$3ff` = **32 armed watchpoints**; a separate raster
  execution checkpoint delimits frames and is not counted in `armed`. `$d01c`
  is included in the range. Each hit records `{frame,line,cycle,pc,register,
  value}` where `register` is `$d000`-style hex for VIC registers or
  `pointer:0`..`pointer:7` for pointer bytes. `maxWriteEvents` caps events;
  overflow truncates with warning and `writeTrace.complete:false`. When a
  write to `$d018` or `$dd00` is observed, pointer watchpoints are marked
  stale (`pointerTracking:'screen-base-changed'`), warning emitted,
  `writeTrace.complete:false`; no dynamic rearm; subsequent line sampling
  still reports pointer changes with coarse timing. Policies requiring a
  complete trace return `INCONCLUSIVE`. Frame delimiter distinguishes frames
  deterministically; stop/resume preserves writes.
- Collision latches: never read by default; only `includeCollisions:true`
  reads `$d01e/$d01f` at samples and reports raw cumulative observations with
  `cumulativeLatchCaveat:true` and warning; never used in decision/policy.
- Derived geometry: reuse `decodeVicState` and shared VIC-II geometry/display
  helpers (§5.2.2); sprite Y first visible line convention `y+1`; wrap/
  offscreen; expanded X/Y; multicolor widths; canonical 63-byte sprite data
  for SHA-256/role matching. `SpriteConfiguration` object exact:
  `{x:number, y:number, pointer:number, dataAddress:number, expandX:boolean,
  expandY:boolean, multicolor:boolean, priority:boolean, enabled:boolean,
  widthPx:number, heightPx:number, visibleLineStart:number,
  visibleLineEnd:number, dataSha256:string}`.
- Config/swap/drop metrics exact: a swap is a transition where a slot's
  visible configuration key changes (exact from write trace; line-only swaps
  marked `coarse:true`). `swapWriteSpanCycles` is the watched-write span from
  first to last register write in a swap burst, explicitly not full handler
  cost. Early-overwrite hazard: slot config replaced while previous visible
  config extends beyond swap line → `kind:'early-overwrite'` with
  `remainingLines`. Overlap hazard: distinct same-slot/frame configs whose Y
  ranges overlap → `kind:'overlapping-range'`. Projected virtual demand per
  line dedupes observed configurations intersecting that line by role
  identity when role coverage is complete, else by slot/config identity;
  hardware slots always ≤8. Excess demand over `maxVirtualSpritesPerLine`
  emits `kind:'line-demand-overflow'` (`unclassified-drop` when coverage
  incomplete is tracked as `unclassifiedDrops`). Drops/swap/violation ordering
  deterministic: frame asc, line/cycle asc, slot asc, rule order. Storage
  caps: perFrame array length ≤600; perLine stored ≤10,000 rows with omitted
  count when requested; swaps stored ≤5,000 with omitted count; drops and
  violations stored ≤1,000 each with total/omitted counts. Jitter/badline:
  reuse `rasterHeatmap` DMA helpers with sampled VIC registers; report
  `badlineEligibleLines`, `swapsOnBadlineEligibleLines`, `swapTimingDrift`
  observed swap timing variance and `swapWriteSpanCycles`; estimates labeled,
  not measured stolen cycles.

Policy decision matrix (single exact definitions: `lineComplete = samplesCollected === samplesRequested` (equivalently `missedStops === 0`; duplicate stops are ignored); `exactTrace = captureSpriteWrites === true && writeTrace.complete === true`; `measurementComplete = lineComplete && (captureSpriteWrites === false || writeTrace.complete === true)`; result `measurement.complete = measurementComplete`):

| Policy | Measurement / roles | Decision and scope |
|---|---|---|
| `observational` | `measurementComplete` true | `GO`, scope `observational-only`; never NO-GO; false → `INCONCLUSIVE`, scope `observational-only` |
| `mux_limits` | `exactTrace` false or measurement incomplete | `INCONCLUSIVE`, scope `observational-only` |
| `mux_limits` | `exactTrace` true; `requireRolesForFullProof:true` and roleCoverage not complete | `INCONCLUSIVE`, scope `observational-only` |
| `mux_limits` | `exactTrace` true and role condition satisfied | `NO-GO` if any limit violation: `summary.maxHardwareSlotsUsedPerLine > limits.maxHardwareSlotsPerLine` (`kind:'hardware-slot-limit'`; enabled hardware slots on a line exceed the limit), `summary.maxProjectedVirtualDemandPerLine > limits.maxVirtualSpritesPerLine` (`kind:'virtual-demand-limit'`), `summary.maxSwapsPerFrame > limits.maxSwapsPerFrame` (`kind:'swap-count-limit'`), or `limits.maxSwapWriteSpanCycles !== null && summary.maxSwapWriteSpanCycles !== null && summary.maxSwapWriteSpanCycles > limits.maxSwapWriteSpanCycles` (`kind:'swap-write-span-limit'`); else `GO`; scope `role-classified` when roleCoverage complete else `observational-only` |
| `actors_auras_never_drop` | `exactTrace` false or measurement incomplete | `INCONCLUSIVE`, scope `observational-only` |
| `actors_auras_never_drop` | exactTrace, roleCoverage not complete, `requireRolesForFullProof:true` | `INCONCLUSIVE`, scope `observational-only` |
| `actors_auras_never_drop` | exactTrace, roleCoverage not complete, `requireRolesForFullProof:false` | `NO-GO` if any observable early-overwrite/overlap/line-demand-overflow hazard; else `GO` with role-coverage warning; scope `observational-only` (does not prove protected roles un-dropped) |
| `actors_auras_never_drop` | exactTrace, roleCoverage complete | `NO-GO` if any hazard involves a config with role `actor` or `aura` (including line-demand-overflow where an actor/aura config participates on that line); else `GO`; scope `role-classified` |
| `cosmetics_demote_lowest_first` | `exactTrace` false, measurement incomplete, or roleCoverage not complete (priority required by schema) | `INCONCLUSIVE`, scope `observational-only` (always, regardless of `requireRolesForFullProof`) |
| `cosmetics_demote_lowest_first` | exactTrace, roleCoverage complete | `NO-GO` if any dropped/truncated config is actor/aura or unclassified, or if any dropped config has priority greater than any retained config's priority (higher-priority dropped while lower retained); else `GO`; scope `role-classified` |

- `requireRolesForFullProof` therefore adds a proof requirement to
  `mux_limits` and `actors_auras_never_drop`; `cosmetics_demote_lowest_first`
  always requires complete role+priority coverage; `observational` ignores it.
- `fallback` exact object always present:
  `{recommended:boolean, reasons:string[], recommendation:'none'|
  'disable-mux-for-protected-roles'|'fix-cosmetic-priority'|
  'inspect-incomplete-measurement'}`. Recommendation precedence:
  1. measurement incomplete or exact trace incomplete →
     `'inspect-incomplete-measurement'`;
  2. else decision NO-GO due cosmetic priority order violation →
     `'fix-cosmetic-priority'`;
  3. else decision NO-GO due actor/aura hazard/limit overflow/actor-aura drop
     or decision INCONCLUSIVE with incomplete role coverage for a role-based
     policy → `'disable-mux-for-protected-roles'`;
  4. else → `'none'`.
  `recommended = recommendation !== 'none'`. `reasons` contains only
  applicable codes in this fixed order: `'measurement-incomplete'`,
  `'line-sampling-incomplete'`, `'write-trace-incomplete'`,
  `'write-trace-truncated'`, `'pointer-tracking-stale'`,
  `'role-coverage-none'`, `'role-coverage-partial'`,
  `'require-roles-for-full-proof'`, `'actor-aura-hazard'`,
  `'actor-aura-drop'`, `'mux-limits-violation'`,
  `'cosmetic-priority-violation'`, `'unclassified-hazard'`,
  `'observational-only'`.

Reports/artifacts:
- Reporting is enabled iff `includeReport:true` or `exportPath` is supplied.
  When enabled, write flat report bundle per §2.2: `reports/<runId>/report.json`
  (kind `sprite_mux_check`, core manifest fields) and PNGs under
  `reports/<runId>/assets/`; `runId` = `reportName` when supplied (existing
  directory conflict is an actionable preflight error) or generated
  `sprite_mux_check-<UTC timestamp>-<random>`; deterministic report hash
  excludes §2.2 volatile fields; PNG hashes exact bytes. When reporting is
  disabled, `reportPath:null` and no report bundle directory is created
  (`reportName` is rejected without reporting).
- Timeline PNG (`timeline.png`) is generated iff `includeImage:true` or
  reporting is enabled. When reporting is enabled it is stored at
  `reports/<runId>/assets/timeline.png`; when reporting is disabled (only
  possible when `includeImage:true`) it is stored as a cache artifact at
  `frames/sprite-mux-timeline-<UTC timestamp>-<random>.png` (kind `frames`).
  `artifacts.timelinePng` is exact `{path:string, bytes:number, sha256:string}`
  with that path, or `null` iff timeline PNG was not generated.
- Sprite sheet PNG (`sprite-sheet.png`) is generated iff
  `includeSpriteSheet:true`. When reporting is enabled it is stored at
  `reports/<runId>/assets/sprite-sheet.png`; when reporting is disabled it is
  stored as a cache artifact at
  `frames/sprite-mux-sheet-<UTC timestamp>-<random>.png` (kind `frames`).
  `artifacts.spriteSheet` is exact `{path,bytes,sha256}` with that path, or
  `null` iff `includeSpriteSheet:false`.
- `includeImage` inlines at most 2 PNGs, each ≤1 MiB, through standard
  `__mcpImages` (`Array<{data:string,mimeType:'image/png'}>`), in fixed order
  timeline PNG first then sprite sheet PNG (only PNGs actually generated are
  candidates). Result key `__mcpImages` is present iff `includeImage:true` and
  at least one candidate is inlined; otherwise it is omitted. PNGs >1 MiB are
  not inlined; `imagesOmitted` counts generated PNGs not inlined due to the
  1 MiB cap or 2-PNG cap when `includeImage:true` (0 when `includeImage:false`).
  When `includeImage:false`, `__mcpImages` is omitted and `imagesOmitted` is 0.
- `includePerLine` includes perLine rows up to cap. `exportPath` copies compact
  JSON report to project atomically via F5 (write preflight before spawn,
  overwrite default false valid only with exportPath; PNGs are not copied).
- Inline image seam uses standard `__mcpImages`; `artifacts.timelinePng`
  and `artifacts.spriteSheet` are exact `{path,bytes,sha256}|null` as above.
  Collision observations when opted in:
  `collisions:{observed:true, samples:Array<{frame:number, line:number,
  cycle:number, spriteSprite:number, spriteBackground:number}>,
  cumulativeLatchCaveat:true, warning:string}`; omitted when
  `includeCollisions:false`.

Exact supported-machine result schema (all keys present; optional-only keys
marked; unsupported machines return the early `{supported:false,machine,
reason}` object):
- `schemaVersion:1`, `tool:'sprite_mux_check'`, `status:'completed'|'failed'|
  'timeout'|'cancelled'`, `ok:boolean` (true iff status completed and decision
  GO), `supported:true`
- `build:BuildIdentity`, `serverVersion:string`, `machine:'c64'|'c128'`,
  `videoStandard:'PAL'|'NTSC'`, `target:'isolated'|'primary'`
- `frames:number`, `sampleEveryLines:number`
- `measurement:{method:'line-sampling+sprite-write-trace',
  samplesRequested:number, samplesCollected:number, missedStops:number,
  duplicateStops:number, complete:boolean, writeTrace:{armed:number,
  events:number, complete:boolean, truncated:boolean,
  pointerTracking:'current-screen-address'|'screen-base-changed'},
  limitations:string[]}`
- `policy`, `decision:'GO'|'NO-GO'|'INCONCLUSIVE'`, `scope:
  'observational-only'|'role-classified'`, `roleCoverage:'none'|'partial'|
  'complete'`
- `limits:{maxHardwareSlotsPerLine:number, maxVirtualSpritesPerLine:number,
  maxSwapsPerFrame:number, maxSwapWriteSpanCycles:number|null,
  requireRolesForFullProof:boolean}`
- `summary:{maxEnabledPerSample:number, maxHardwareSlotsUsedPerLine:number,
  maxProjectedVirtualDemandPerLine:number, totalSwaps:number,
  maxSwapsPerFrame:number, maxSwapWriteSpanCycles:number|null,
  swapTimingDrift:{eventsCompared:number,
  maxLineDelta:number, maxCycleDelta:number}, badlineEligibleLines:number,
  swapsOnBadlineEligibleLines:number, earlyOverwriteHazards:number,
  overlappingRangeHazards:number, unclassifiedDrops:number}`
  (`maxHardwareSlotsUsedPerLine` = max over collected line samples of enabled
  hardware slots on that sampled line, 0 when no samples; `maxSwapWriteSpanCycles`
  = max observed swap write span in cycles, null when no swap was observed)
- `perFrame:Array<{frame:number, samples:number, maxEnabled:number,
  swaps:number, firstSwap:{line:number,cycle:number}|null,
  lastSwap:{line:number,cycle:number}|null, swapWriteSpanCycles:number|null,
  earlyOverwrites:number, overlappingRanges:number, badlineEligible:boolean,
  spriteDmaEstimate:number}>`
- `perLine` present iff `includePerLine:true`: array of `{frame:number,
  line:number, enabled:number, slots:number[], swaps:number,
  sampled:boolean, derived:boolean}` capped 10,000 rows
- `swaps:Array<{seq:number, frame:number, line:number, cycle:number,
  slot:number, from:SpriteConfiguration|null, to:SpriteConfiguration,
  role:'actor'|'aura'|'cosmetic'|'unclassified', pc:number|null,
  coarse:boolean}>` capped 5,000 entries
- `drops:Array<{seq:number, kind:'early-overwrite'|'overlapping-range'|
  'line-demand-overflow'|'unclassified-drop', frame:number, line:number,
  cycle:number|null, slot:number|null,
  role:'actor'|'aura'|'cosmetic'|'unclassified', remainingLines:number|null,
  from:SpriteConfiguration|null, to:SpriteConfiguration|null,
  detail:string}>` capped 1,000 entries
- `violations:Array<{policy:'mux_limits'|'actors_auras_never_drop'|'cosmetics_demote_lowest_first', kind:'hardware-slot-limit'|'virtual-demand-limit'|'swap-count-limit'|'swap-write-span-limit'|'early-overwrite'|'overlapping-range'|'line-demand-overflow'|'cosmetic-priority-violation'|'actor-aura-drop'|'unclassified-hazard', severity:'fail',
  detail:string, frame (optional):number, line (optional):number, slot (optional):number}>` capped 1,000
  entries (optional location fields present when applicable; each
  `hardware-slot-limit` violation records the offending frame/line and enabled
  slot count in `detail`, one per run at the maximum-exceeding sample; other
  `mux_limits` violations use their exact limit kind above)
- `totals:{violations:number, storedViolations:number, omittedViolations:number,
  totalSwaps:number, storedSwaps:number, omittedSwaps:number,
  totalDrops:number, storedDrops:number, omittedDrops:number,
  omittedLines:number}`
- `fallback:{recommended:boolean, reasons:string[], recommendation:'none'|
  'disable-mux-for-protected-roles'|'fix-cosmetic-priority'|
  'inspect-incomplete-measurement'}`
- `collisions` present iff `includeCollisions:true` with exact shape above
- `artifacts:{timelinePng:{path:string,bytes:number,sha256:string}|null,
  spriteSheet:{path:string,bytes:number,sha256:string}|null}`
- `__mcpImages (optional): Array<{data:string,mimeType:'image/png'}>` present
  iff `includeImage:true` and at least one generated PNG was inlined per rules
  above
- `imagesOmitted:number`
- `reportPath:string|null`
- `exportPath` present iff supplied: string
- `error` present only failed/timeout/cancelled: `{code:string, message:string}`
- `warnings:string[]`

Timeout/cancel returns structured partial result with `status:'timeout'|
'cancelled'`, `ok:false`, `partial:true` (additive when partial), available
fields preserved, cleanup of watchpoints/checkpoints/children in `finally`,
no post-deadline monitor call; server cancellation remains `Run cancelled.`.

Tests: pure geometry/role matching OR/first-match/roleCoverage/policy matrix
all rows/fallback precedence and reasons ordering/caps/order/deterministic
hash/PNG exact bytes; exact `lineComplete`/`exactTrace`/`measurementComplete`
definitions and duplicates/misses; `maxHardwareSlotsPerLine` violation
(`hardware-slot-limit`) when `summary.maxHardwareSlotsUsedPerLine > limit`,
summary `maxSwapWriteSpanCycles`, virtual-demand/swap-count/span violation
kinds; roleRules omitted/empty `[]` valid, empty selector array rejected;
source enum includes `running` with live verified identity else actionable
error; reportName/runId/reportPath/exportPath/overwrite rules and report
bundle directory conflict preflight; artifact generation/clear `null` vs cache
`frames/` paths when reporting disabled, `includeImage` inlines timeline then
sprite sheet ≤2/≤1 MiB and imagesOmitted/`__mcpImages` presence; fake
cleanup/preflight/permissions/snapshot/export;
real-VICE multiplexer stress, exact between-line swaps via write trace vs
line-only, pointer/base-change stale trace, multicolor/X-expand swaps, no
sprites observational GO, role missing INCONCLUSIVE/require flag/GO
observational, cosmetics priority direction both ways, collision opt-in
cumulative caveat/no reads default, NTSC/PAL/step bounds (NTSC max 262)/sample cap, sprite
sheet/report artifacts under assets/, primary isolation/resume, unsupported
machine early return; verify checkpoints/watchpoints cleared and timeout/
cancel partial report.

### 9.3 `sid_compare` (new tool)

Static `emulator-control`; action permissions per §2.3. `sid_compare` never
accepts snapshot input; it always boots the verified candidate and baseline
PRG copies fresh per model in isolated VICE. F3 snapshot `sidModel` manifest
plumbing is implemented and tested for snapshot tools separately; cross-model
snapshot loading is a documented non-goal. Model plumbing: spawn `-model
<machine>` before `-sidmodel <id>`; decode live `SidModel`/`SidEngine`
resources distinguishing 0=6581, 1=8580, 2=8580-digiboost; verify the requested
model matches live resource and report mismatch as model failure.

Strict request schema (action-specific fields rejected with actionable
errors):
- `action`: `'compare'|'save_baseline'|'list'|'delete'` default `'compare'`.
- `name` / `baseline`: aliases; pattern `^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$`.
  `compare`/`save_baseline`/`delete` require at least one; both supplied must
  match; `list` accepts either as optional filter (both must match). Other
  actions reject mismatched values.
- `source`: `'last_build'|'running'|'build_id'` default `'last_build'` for
  `compare`/`save_baseline`; isolated only; `buildId` required iff
  `source:'build_id'` and rejected otherwise; `running` requires a verified
  live running build identity. Reject on `list`/`delete`.
- `models`: array 1..3 unique of `'6581'|'8580'|'8580-digiboost'`.
  `save_baseline` default `['8580']`; `compare` default = baseline.models and
  supplied models must be a subset of baseline.models (missing model preflight
  error naming absent models); `list`/`delete` reject models.
- `frames`: integer 1..1800 default 300 for compare/save_baseline; compare
  must equal baseline.frames (mismatch actionable preflight error).
- `traceMode`: `'writes'|'samples'` default `'writes'`; compare must equal
  baseline traceMode (mismatch preflight error); save stores it.
- `sampleMode`: `'frame'|'line'`; allowed only with `traceMode:'samples'`
  (rejected with `writes`); `save_baseline` default `'frame'`; for `compare`,
  omitted inherits baseline manifest `sampleMode` and supplied value must match
  baseline (mismatch preflight error naming field).
- `sampleEvery`: integer; allowed only with `traceMode:'samples'`; in `frame`
  mode 1..600 (frames between samples), in `line` mode
  1..(linesPerFrame-1) (PAL max 311, NTSC max 262); rejected with `writes`;
  `save_baseline` defaults 1 for `frame` and 16 for `line`; for `compare`,
  omitted inherits baseline manifest `sampleEvery` and supplied value must
  match baseline (mismatch preflight error naming field).
- `voices`: `1|2|3|'all'`; allowed only with `traceMode:'samples'` (rejected
  with `writes`, which traces all voices); `save_baseline` default `'all'`; for
  `compare`, omitted inherits baseline manifest `voices` and supplied value
  must match baseline (mismatch preflight error naming field).
- `detectInterruptions`: boolean; accepted both modes (samples mode controls
  interruption sampling; writes mode false omits interruption analysis from
  the derived trace while raw writes remain); `save_baseline` default true;
  for `compare`, omitted inherits baseline manifest `detectInterruptions` and
  supplied value must match baseline (mismatch preflight error naming field).
- `maxEvents`: integer 1..50000, samples only; rejected with `writes`;
  `save_baseline` default 5000; for `compare`, omitted inherits baseline
  manifest `maxEvents` and supplied value must match baseline (mismatch
  preflight error naming field).
- `maxWriteEvents`: integer 1..50000 default 20000, writes only; rejected
  with samples.
- `includeAudio`: boolean default true for `compare`/`save_baseline`; for
  `list`/`delete`, `true` is rejected by the action schema and `false` or
  omitted is accepted.
- `timeoutMs`: integer 1000..300000 default 120000 per model; valid only
  compare/save_baseline.
- `includeReport`: boolean default false; valid only with `compare`; other
  actions accept only omitted/false and reject true.
- `exportPath`: project-relative `.json`, valid only `compare`, requires write;
  existing file refused unless `overwrite:true`. `audioExportDir`:
  project-relative directory, valid only `compare` with `includeAudio:true`,
  requires write; may be created 0700 when absent after preflight; existing
  path must be a directory (not symlink); exports `candidate-<model>.wav` for
  each selected model; existing files refused unless `overwrite:true`.
- `overwrite`: boolean default false; valid only `compare` when `exportPath`
  or `audioExportDir` is supplied; rejected otherwise.
- `force`: boolean default false; valid only `save_baseline` (replace existing
  baseline atomically); rejected for other actions.
- `tolerances`: valid for `compare` and `save_baseline`; saved in baseline
  manifest; compare uses request tolerances when supplied else baseline stored
  tolerances else defaults. Strict object with `timingFrames` 0..1800 default
  0, `timingLines` 0..312 default 0, `timingCycles` 0..65535 default 0,
  `frequencyRegister` 0..4095 default 0, `pulseRegister` 0..4095 default 0,
  `volumeSteps` 0..15 default 0, `adsrIndexes` 0..15 default 0,
  `cutoffRegister` 0..2047 default 0, `audioDurationSeconds` 0..5 default
  0.05, `audioRmsDb` 0..60 default 1, `audioPeakDb` 0..60 default 1.
- `rules`: valid for `compare` and `save_baseline`; strict object with
  `noCombinedWaveforms` boolean default true, `forbidFilter` boolean default
  false, `requireRegisterTimingExact` boolean default true; effective rules
  use request else baseline stored else defaults. If effective
  `requireRegisterTimingExact` is true, any nonzero `timingFrames`/`timingLines`/
  `timingCycles` is rejected actionably before spawn; if false they are
  allowed.
- `allowViceVersionMismatch`: boolean default false, valid only `compare`.
  Missing baseline `viceVersion` warns; mismatch rejects before spawn unless
  true (then warning). There is no build-mismatch rejection: baseline vs
  candidate build differences are normal regressions reported in the result;
  machine/videoStandard mismatch rejects actionably before spawn.

Baseline storage and actions:
- `save_baseline`: requires effective name; models default `['8580']`; frames
  default 300; includeAudio default true requires dynamic emulator-write
  preflight before any spawn (false uses only emulator-control); no project
  write is required for cache artifacts. For each model, spawn fresh isolated
  VICE from verified source PRG, align entry/boundary deterministically, capture
  trace/audio. Artifact layout (all manifest paths are artifact-root-relative
  POSIX):
  - manifest `benchmarks/sid-<name>.json`;
  - pinned PRG `benchmarks/sid-<name>/prg.bin`;
  - per-model `benchmarks/sid-<name>/<model>/trace.json`;
  - per-model `benchmarks/sid-<name>/<model>/audio.wav` when audio included.
  Manifest `schemaVersion:1`, `kind:'sid_compare_baseline'`, `name`,
  `createdAt` ISO-8601, `serverVersion`, `build` (verified identity),
  `pinnedPrg:{path,sha256,bytes,loadAddress,runAddress}`,
  `viceVersion`, `machine`, `videoStandard`, `models:{[model]:{sidModelRaw,
  sidEngine, resid, traceMode, sampleMode:'frame'|'line'|null,
  sampleEvery:number|null, voices:1|2|3|'all'|null,
  detectInterruptions:boolean, maxEvents:number|null, frames, trace:
  {path,sha256,bytes,eventCount,complete}, audio:{path,sha256,bytes,seconds,
  nominalSeconds,sampleRate,channels,bits,sampleFrames,peak,rms}|null}}`,
  `tolerances`, `rules`, `frames`, `traceMode`. Sampling manifest validation:
  for `traceMode:'writes'`, `sampleMode`/`sampleEvery`/`voices`/`maxEvents` are
  `null` and `detectInterruptions` is boolean; for `traceMode:'samples'`,
  `sampleMode`/`sampleEvery`/`voices`/`maxEvents` are non-null and valid for
  the baseline video standard, and `detectInterruptions` is boolean; all
  stored models must agree on `traceMode`/`frames`/sampling metadata and match
  top-level `frames`/`traceMode`, else the manifest is malformed (preflight
  error, never guessed). Existing name without `force`
  errors pre-spawn; `force:true` stages all new files in a temp sibling
  directory and temp manifest, atomically replaces manifest/directory with
  backup rollback on failure, and deletes temp/backup on all outcomes.
  Response exact for save: `{action:'save_baseline', ok:true, name, models,
  frames, sampling:{sampleMode:'frame'|'line'|null, sampleEvery:number|null,
  voices:1|2|3|'all'|null, detectInterruptions:boolean, maxEvents:number|null},
  build, baseline:{manifest:{path,sha256,bytes},
  prg:{path,sha256,bytes}, models:Record<model,{trace:{path,sha256,bytes,
  eventCount,complete}, audio:{path,sha256,bytes,seconds,nominalSeconds,
  sampleFrames,peak,rms}|null}>}, warnings:string[]}`.
- `list`: no spawn; static emulator-control only; rejects write/audio/export
  fields per action schema; reads `benchmarks/sid-*.json` manifests confined,
  validates shape/hashes/sizes/paths (invalid manifests skipped with warning);
  returns `{action:'list', ok:true, baselines:Array<{name, buildId, build,
  frames, traceMode:'writes'|'samples', sampling:{sampleMode:'frame'|'line'|null,
  sampleEvery:number|null, voices:1|2|3|'all'|null,
  detectInterruptions:boolean, maxEvents:number|null}, models:string[],
  viceVersion, machine, videoStandard, createdAt,
  artifactPaths:{manifest, prg, traces:Record<model,string>,
  audio:Record<model,string|null>}}>, warnings:string[]}` sorted by name
  ascending.
- `delete`: requires effective name (name/baseline; both match); static
  emulator-control plus dynamic write preflight; validates name/confinement;
  missing baseline actionable error; validates no symlink/traversal/non-regular
  owned paths; atomically renames manifest and owned directory
  `benchmarks/sid-<name>/` (including pinned `prg.bin`, all model traces and
  WAVs) to a same-filesystem temp trash, removes trash, and returns
  `{action:'delete', ok:true, name, removed:Array<{path:string,
  bytes:number}>, warnings:string[]}`; rename failure leaves original intact.

`compare` behavior:
- Preflight (throws actionable before any spawn): baseline manifest/artifacts
  must exist and be schema-valid; hash/size/symlink validation of pinned PRG,
  trace files and required audio WAVs; missing/corrupt/mismatch always throws
  (never INCONCLUSIVE for missing/corrupt baseline); version/machine/
  videoStandard/traceMode/frames/models/tolerance/rules validation per above.
  Effective `sampleMode`/`sampleEvery`/`voices`/`detectInterruptions`/
  `maxEvents` for compare are the request value when supplied else the
  baseline manifest stored value (validated consistent across selected models);
  any supplied value that differs from baseline rejects actionably pre-spawn
  naming the field, and sample-only fields are rejected when traceMode is
  `writes`. Source PRG verified immutable; candidate running build identity
  pinned copy used. `includeAudio:true` when baseline manifest lacks audio for
  any selected model is an actionable preflight error naming model (never
  spawn); compare `includeAudio:false` skips audio comparison entirely: every
  `models[model].audio` is `null` and every `comparisons[].audio` is exactly
  `{included:false, reason:'compare-audio-disabled'}` with no other keys, and
  audio cannot fail the decision; when `includeAudio:true`, every
  `comparisons[].audio` uses the exact included shape below with all keys
  present. Documented/tests.
- Capture per selected model (continue remaining models after a model runtime
  failure/timeout unless overall cancellation): fresh isolated VICE per model
  with `-model` before `-sidmodel`; verify live model resource; baseline run
  uses baseline pinned PRG; candidate run uses verified candidate PRG; align
  deterministic boundary (boundaryLine 250 profile geometry); trace capture:
  - `writes`: 25 store watchpoints on `$d400-$d418` one per register; frame
    delimiter raster checkpoint; record `{seq,frame,line,cycle,pc,register,
    value}`; read latches side-effect-free; cap `maxWriteEvents`; overflow
    marks `complete:false` and result model status incomplete → INCONCLUSIVE.
  - `samples`: reuse `sid_analyzer` sample schedule using the effective
    baseline-validated sampling values (`frame` sampleEvery 1..600 or `line`
    sampleEvery 1..linesPerFrame-1 with NTSC max 262, matching baseline
    `sampleMode`/`sampleEvery`/`voices`/`detectInterruptions`/`maxEvents`),
    voices restriction, detectInterruptions, maxEvents cap; record
    `observedAtSample:true` and `missedWritesPossible:true`;
    incomplete/truncated → INCONCLUSIVE.
- Audio capture when included: fresh per-model isolated child using extended
  `recordSidAudio` options exact `{prgPath:string, runAddress:number 0..65535,
  machine:MachineId, videoStandard:'PAL'|'NTSC',
  sidModel:'6581'|'8580'|'8580-digiboost', frames:integer 1..1800, path
  (optional):string}` (sid_compare supplies `prgPath`, `runAddress`, `machine`,
  `videoStandard`, `sidModel`, `frames`; `path` is omitted) so audio uses the
  same verified PRG/entry/build as the trace; never snapshot cross-load.
  Validate WAV header/format; compute
  `actualSeconds = dataBytes / byteRate`, `sampleFrames`, `nominalSeconds =
  frames / refreshHz`, `nominalSampleFrames = round(frames * sampleRate /
  refreshHz)`, `preambleSamples = sampleFrames - nominalSampleFrames`; if
  `preambleSamples < 0`, mark that model's audio incomplete → INCONCLUSIVE
  (`partial:true`). Per-frame window k sample range is `[preamble + round(k *
  sampleRate / refreshHz), preamble + round((k+1) * sampleRate / refreshHz))`
  clipped to `[0, sampleFrames)`; windows used for per-window RMS/peak
  comparison. Full metrics: `peak`/`rms` linear 0..1, dBFS
  `20*log10(max(v,1e-9))`, PCM SHA-256 over sample bytes, WAV file SHA-256,
  normalized `maxSampleDelta` 0..1, per-window RMS/peak medians/worst. Audio
  format mismatch (sampleRate/channels/bits) is a same-model failure unless
  cross-model informational; clearly labeled audio-derived.
- Comparisons:
  - Same-model (`kind:'same-model'`, `informational:false`, `model` set,
    `from:'baseline'`, `to:'candidate'`): compare event sequence/order/timing
    within tolerances; register/value/frequency/pulse/ADSR/filter/volume
    within tolerances; `requireRegisterTimingExact:true` is enforced by
    rejecting nonzero timing tolerances preflight, so exact timing is default;
    value mismatches capped 100 with omitted count. Audio compare requires
    format match, actual duration within `audioDurationSeconds`, per-window
    and full audio RMS/peak dB deltas within `audioRmsDb`/`audioPeakDb`,
    reports `maxSampleDelta`, `rmsDbDelta`, `peakDbDelta`, `withinTolerance`
    (delta field names are exactly `rmsDbDelta` and `peakDbDelta` everywhere;
    no alias delta names).
  - Cross-model (`kind:'cross-model'`, canonical pairs among selected models
    i<j in order `['6581','8580','8580-digiboost']`, `informational:true`,
    `ok:null`, `model:null`, `from`, `to`): compares trace/audio metrics and
    reports differences; cross-model audio differences are informational and
    never fail decision; rules/rule violations are evaluated globally across
    all candidate models and can fail decision.
  - Rules/violations across all candidate models: `noCombinedWaveforms:true`
    and combined waveform (control waveform bits `0x10|0x20|0x40|0x80`
    popcount ≥2) observed → violation; `forbidFilter:true` and filter active
    (filter mode bits `$d418` bits 4..6 nonzero or voice routing `$d417` bits
    0..3 nonzero at any captured event) → violation;
    `requireRegisterTimingExact:true` exact timing mismatch → violation (in
    addition to tolerance rules). Ring/sync/test-bit/pulse-extremes risks are
    reported in `risks` but not failures unless they breach a listed rule;
    filter cutoff frequency is labeled approximation; voice ownership/no-FIFO
    is heuristic with `inferred:true` and warning, never pass/fail.
- Decision table exact:
  - `INCONCLUSIVE` if any selected model missing/failed/timeout/incomplete
    trace/audio truncated/`preambleSamples<0`/required comparison incomplete;
    `ok:false`; `partial:true` when at least one model produced usable data and
    at least one failed/partial; runtime model failures continue remaining
    models unless overall cancellation.
  - `FAIL` if complete and any same-model tolerance breach (timing/value/audio
    duration/RMS/peak/format) or any global rule violation; `ok:false`.
  - `PASS` if complete and no FAIL condition; `ok:true`. `ok === (decision ===
    'PASS')`; cross-model differences never fail.
  - Validation/preflight errors throw before spawn (not INCONCLUSIVE).
- Reports/exports: `includeReport:true` writes flat
  `reports/<runId>/report.json` (kind `sid_compare` per §2.2, core manifest
  plus compact result without inline PCM); deterministic hash per §2.2;
  `exportPath` copies compact report JSON atomically via F5 requires write;
  `audioExportDir` writes `candidate-<model>.wav` atomically mode 0600 with
  preflight conflict/overwrite rules; `artifacts.report/wavs/audioExports`
  and `exportPaths` report paths. The cache report bundle is generated when
  `includeReport:true` or `exportPath` is supplied (`exportPath` implies
  compact report generation and copy even when `includeReport:false`);
  otherwise `reportPath` is `null` and no bundle is written.

Exact result schemas (all keys present; optional-only keys marked):
- Compare result:
  - `action:'compare'`, `ok:boolean`, `decision:'PASS'|'FAIL'|'INCONCLUSIVE'`,
    `status:'completed'|'failed'|'timeout'|'cancelled'`, `partial:boolean`
  - `build:BuildIdentity`, `serverVersion:string`, `machine:MachineId`,
    `videoStandard:'PAL'|'NTSC'`, `frames:number`,
    `source:'last_build'|'running'|'build_id'`
  - `baseline:{name:string, viceVersion:string|null, createdAt:string,
    build:BuildIdentity|null, models:string[], frames:number,
    traceMode:'writes'|'samples', sampleMode:'frame'|'line'|null,
    sampleEvery:number|null, voices:1|2|3|'all'|null,
    detectInterruptions:boolean, maxEvents:number|null}`
  - `candidate:{buildId:string|null, build:BuildIdentity|null,
    source:'last_build'|'running'|'build_id'}`
  - `models:Record<model,{status:'completed'|'failed'|'timeout'|'cancelled',
    ok:boolean, sidModelRaw:number, sidEngine:number, resid:object|null,
    traceMode:'writes'|'samples', complete:boolean, eventCount:number,
    traceSha256:string|null, trace:{mode:string, path:string|null,
    sha256:string|null, bytes:number, eventCount:number, complete:boolean},
    audio:{included:boolean, format:{sampleRate:number, channels:number,
    bits:number}|null, actualSeconds:number|null, nominalSeconds:number|null,
    sampleFrames:number|null, preambleSamples:number|null, peak:number|null,
    rms:number|null, peakDbfs:number|null, rmsDbfs:number|null,
    pcmSha256:string|null, wavSha256:string|null, path:string|null}|null,
    artifacts:{trace:{path:string,sha256:string,bytes:number}|null,
    wav:{path:string,sha256:string,bytes:number}|null},
    error:{code:string, message:string}|null}>` (status completed means
    capture completed; ok is false for runtime failure/truncation; error null
    when completed; `models[model].audio` is `null` iff `includeAudio:false`
    or that model's audio capture produced no WAV, otherwise the exact object
    above with all keys present)
  - `comparisons:Array<{kind:'same-model'|'cross-model', model:string|null,
    from:string, to:string, informational:boolean, ok:boolean|null,
    trace:{mode:'writes'|'samples', eventsA:number, eventsB:number,
    exactTiming:boolean, orderMatch:boolean,
    firstMismatch:{kind:string, frame:number|null, line:number|null,
    cycle:number|null, register:string|null, expected:unknown,
    actual:unknown}|null, timingDelta:{maxFrames:number, maxLines:number,
    maxCycles:number}, valueMismatches:Array<{frame:number|null,
    line:number|null, cycle:number|null, register:string, voice:number|null,
    expected:unknown, actual:unknown, delta:number|null}>,
    cues:Array<{voice:number, kind:'gate-rise'|'gate-fall',
    frame:number|null, line:number|null, cycle:number|null,
    deltaFrames:number|null, deltaLines:number|null, deltaCycles:number|null,
    withinTolerance:boolean}>, duckSteps:{count:number,
    withinTolerance:boolean, maxVolumeDelta:number},
    filter:{active:boolean, cutoffCodes:number[], mode:string|null,
    resonance:number|null, routing:number|null},
    risks:{combinedWaveforms:Array<{frame:number|null, line:number|null,
    cycle:number|null, voice:number, control:number}>,
    filter:{active:boolean, mode:string|null, routing:number|null,
    cutoffCodes:number[]}, ringSync:Array<{frame:number|null,
    line:number|null, cycle:number|null, voice:number, control:number}>,
    testBit:Array<{frame:number|null, line:number|null, cycle:number|null,
    voice:number, control:number}>, pulseExtremes:Array<{frame:number|null,
    line:number|null, cycle:number|null, voice:number, pulseWidth:number}>,
    voiceOwnership:{inferred:true, transitions:Array<{voice:number,
    frame:number|null, line:number|null, cycle:number|null, from:string|null,
    to:string|null}>, possibleFifoRisks:Array<{voice:number,
    frame:number|null, line:number|null, cycle:number|null,
    detail:string}>}}},
    audio:{included:false, reason:'compare-audio-disabled'} |
    {included:true, reason:null, formatMatch:boolean,
    actualDurationSeconds:number[], nominalSeconds:number[],
    sampleFrames:number[], preambleSamples:number[], peak:number[],
    rms:number[], peakDbfs:number[], rmsDbfs:number[],
    rmsDbDelta:number|null, peakDbDelta:number|null,
    maxSampleDelta:number|null,
    pcmComparisons:Array<{model:string, withinTolerance:boolean,
    durationDeltaSeconds:number|null, rmsDbDelta:number|null,
    peakDbDelta:number|null, maxSampleDelta:number|null}>,
    withinTolerance:boolean}}>`
  - `violations:Array<{kind:string, model:string|null, message:string,
    frame:number|null, line:number|null, voice:number|null,
    register:string|null}>`
  - `totals:{models:number, events:number, mismatches:number,
    omittedMismatches:number, violations:number}`
  - `warnings:string[]`
  - `artifacts:{report:{path:string,sha256:string,bytes:number}|null,
    wavs:Array<{model:string, path:string, sha256:string, bytes:number}>,
    audioExports:Array<{model:string, path:string, sha256:string,
    bytes:number}>}`
  - `reportPath:string|null`, `exportPaths:string[]`
- Save/list/delete result shapes are defined in their action bullets above.

Timeout/cancellation: per-model timeout marks that model status `timeout` and
continues remaining models unless overall cancellation; overall timeout/cancel
stops children, writes partial report if enabled, returns structured partial
result with top status `timeout`/`cancelled` and `partial:true`; server
cancellation replies `Run cancelled.` after cleanup; cleanup children/temp/
snapshots/checkpoints/WAVs in `finally`.

Tests: strict action schema and action-specific rejection/name alias/name
pattern/models subset/source/buildId/frames/traceMode/sample fields/voices/
limits/audio/export/report/overwrite/force/allowViceVersionMismatch; model
enum/arg order/resource decode digiboost; baseline manifest stores/validates
sampleMode/sampleEvery/voices/detectInterruptions/maxEvents, compare inherits
omitted values from baseline and rejects supplied mismatches pre-spawn,
baseline result exposes sampling metadata; baseline save/list/delete exact
paths/hashes/force staged rollback/missing/corrupt/hash-size mismatch/symlink
confinement/delete removes pinned PRG/traces/audio; trace decoder/FSM,
same-value writes/truncation; comparator tolerances/order/value/cues/duck/
filter/risks/ownership invariant; rules failures vs cross-model informational;
decision matrix PASS/FAIL/INCONCLUSIVE incl model runtime failure, truncated
trace/audio, preamble<0, includeAudio:false baseline audio and exact disabled
audio shape `{included:false,reason:'compare-audio-disabled'}`, includeAudio:true
baseline missing audio preflight error; audio actual duration/window mapping/
RMS/dB/format mismatch/maxSampleDelta and single delta pair
(`rmsDbDelta`/`peakDbDelta`); recordSidAudio exact option fields; NTSC sample
line max 262; fake session watchpoint cleanup/
preflight/permissions all profiles/export; real VICE 6581/8580/digiboost boot
verified, same-model WAV deterministic hash, 6581 vs 8580 filter/RMS
difference reported risk not false PASS, synthetic note on/off/gate retrigger/
filter/duck trace; cleanup/no snapshot cross-load; deterministic report hash;
docs.

---

## 10. Phase 6 — Integration, docs, packaging, CI, release

### 10.1 Registry, schemas, batch and permissions

- `buildToolRegistry()` returns exactly **62** unique tools:
  old 55 unchanged names + 7 new names (`artifact`, `memory_checksum`,
  `memory_compare`, `run_frames`, `sid_compare`, `snapshot_fork`,
  `sprite_mux_check`).
- Update registry/server snapshots and tests: `server.listTools()` returns 62
  with `--full`, permission filters work, instructions unchanged; every tool
  JSON object schema, description ≤200, static permission valid, JSON-
  serializable. Update docs tables/generated counts from one registry source.
- `BATCH_ALLOWLIST` exact 28 (existing 26 + `memory_checksum` +
  `memory_compare`); tests assert exact list, all other new tools rejected,
  read-only batch allows memory checksum/compare and rejects control/write,
  `gameplay_test`/`test_report` blocked, nested image seams stripped, batch
  image cap/warnings unchanged. Batch error for denied dynamic step names tool
  and flags consistent.
- Permission tests all profiles + preflight no side effects; error messages
  canonical flags.

### 10.2 Compatibility/migration matrix

Document in manual and release notes; tests pin each:
| Change | New default | Compatibility opt-in / migration |
|---|---|---|
| Structured waits | rising edge for memory/register/memoryHash eq/ne; `changed` transition-based; raster/frame/expression level | `edge:'level'`; `changed` rejects explicit edge; raster/frame/expression reject edge; v1/v2 conditions additive edge/minFrames |
| Wait/gameplay freshness | generation fence, isolated one-frame startup barrier, retries (default 3/2), v1 semantics fixed | `edge:'level'` for waits; retry opt-out location is `wait_for_condition.retry` and `gameplay_test.retry` with `{maxAttempts:1,falseStopRetries:0}`; generation fence/barrier have no opt-out; v1 single-condition only |
| PAL/C128 screenshots & consumers | `crop:'standard'` on C64/C128 (`'native'` on others); C128 standard via `-VICIIborders 3` or capability error | `crop:'legacy'`, `'active'` new; old visual baselines and old screenshot_sequence manifests missing cropMode = legacy; replay v1 old missing cropMode = legacy while new v1/v2 recordings write standard; v1 accepts additive cropMode |
| Audio duration | `seconds` actual WAV data duration; `nominalSeconds`, `sampleFrames`, `nominalSampleFrames`, `preambleSamples`, `warnings` added; warning `actual-duration-differs-from-nominal` if >1 frame | no old nominal alias; breaking semantic documented |
| `screen_text` response | numeric `base` retained unchanged; additive `source` (`vic`|`static`), `baseHex` (§8.1 hex), optional `vdcUnsupported` (C128 VDC 80-col only), unified decoder/trim | no migration needed for `base`; existing tests updated additively for new keys |
| `cpu_profile` method | `auto` prefers chis with fallback warning `chis-unavailable` and attribution `vice-function-context`; result exact new fields/inclusive null semantics | `method:'vice'` legacy range-filtered profile flat; snapshot isolated only |
| `raster_heatmap` | `cycleAccurate:false` deprecated with reason; `measurement`, routines, coverage/unattributed/spanning fields; active crop irrelevant | none (old `true` was inaccurate); snapshot isolated only |
| `run_until` timeout/foreign stop | immediate stop on any stop, timeout halts CPU, new fields; hidden entry checkpoint not in user list | `reason` existing values preserved; update tests/docs |
| FL bit 5 register compare | masked (`FL & ~0x20`) in snapshot-origin replay/fork comparisons | none (fixes false mismatch) |
| `assert_memory`/gameplay memory scalar | >255 becomes 16-bit little-endian word; overflow is `address+length-1<=0xffff` so one-byte at `$ffff` valid | byte arrays unchanged; mask only byte scalar; `$ffff` word rejected |
| `input_replay` actions/formats | record_start accepts target primary only; record_stop accepts id match; v1/v2 additive cropMode (new records standard, old v1 absent legacy); v2 repeat/everyFrames (press repeat requires everyFrames > frames) | v1 accepts cropMode additive and retains frames 0..1,000,000; rejects only repeat/everyFrames; isolated target rejected clearly; input_replay collected verify-only |
| `project_list` | paginated metadata/cursor binding with full SHA-256 filtersHash, effective offset, MAX_PROJECT_SCAN_ENTRIES 100000 error | entries shape unchanged; limit up to500/depth32; fixed skipped dirs |
| `memory_checksum`/`memory_compare`/conditions | CCITT-FALSE; overflow `$ffff` byte accepted; compare keys all present/no `matches`; memoryHash in v1/v2 | documented vectors; `includeValues:false` omits values everywhere |
| `artifact`/report layouts | flat `reports/<runId>/` bundles, assets/; 6 report kinds; status enum completed/failed/timeout/cancelled; deterministic hash rule; only test_report prunable | legacy test_report/gameplay manifests classified; legacy status passed→completed, error→failed; sid/sprite/gameplay/run/fork protected |
| `visual_regression` | compare uses baseline crop always; compare rejects crop field; approve crop default standard | old baselines legacy; re-approve to move standard; strict manifest accepts cropMode |
| `performance_regression` | CSV 8-column exact `metric,baseline,candidate,delta,percent,threshold,severity,note` | JSON/HTML unchanged; format inferred from extension when omitted |
| `sid_compare` baselines | baselines under `benchmarks/sid-<name>.json` + `benchmarks/sid-<name>/` pinned PRG/traces/WAVs; manifest stores traceMode/frames/sampleMode/sampleEvery/voices/detectInterruptions/maxEvents; compare inherits omitted sampling fields from baseline and rejects mismatches pre-spawn; delete removes all owned; artifact prune protects | old no prior schema; includeAudio:false compare skips audio comparison with exact disabled audio shape; baseline saved without audio + compare includeAudio:true preflight error |
| Session lifecycle/entry | hidden entry internal checkpoint; `stateGeneration` monotonic incl restore; snapshot clear/rearm user+internal; public remove protects internal IDs | `start` tool entry breakpoint removed from user list (migration note/tests); `run_until` internal one-shot; `session.ts` no-session message canonicalized to `Call run first.` with tests |
| `type_text`/keyboard | `type_text` KERNAL-buffer limitation documented; keyboard matrix WONTFIX structured unsupported | scenario/replay/run/fork keyboard operations capability error |
| Cancellation | existing server result `isError:true` `Run cancelled.` after tool resolves; queue waits cleanup | no response suppression; cooperative abort checks added long tools |
| `keyboard_matrix` | WONTFIX structured unsupported | documented |

### 10.3 Docs, README, manual, sample

- Update `MANUAL.md`:
  - full tool reference for 62 tools (new sections + extended args/results/
    limits/permissions/examples); §9 tables validated against registry;
  - permission matrix including all profiles and dynamic audio/snapshot
    preflight; artifact kinds/layout/retention/pruning; cancellation/timeouts
    (existing cancellation reply); memory spaces/checksums/scenario v2/replay
    v2; active budget formula/DMA caveat; profiling method matrix/coverage/
    call-graph limitations; warp/soak/fork progress/cancel/limits; sprite
    policies/role rules/fallback/collision caveats; SID model/fresh
    boot/WAV/write-only limits; migration guide; WONTFIX keyboard matrix and
    `type_text` KERNAL limitation; troubleshooting updated.
- Update `README.md`: version 4.0.0, 62 tools, new capabilities,
  permissions/limits summary, showcase assets links unchanged/current counts;
  update hardcoded `55 tools` occurrences in README to 62; no unpublished npm
  claims, no false remote CI links.
- Update `docs/verification.md` with local/CI gates, pinned VICE 3.9,
  measured vs projected fork numbers, coverage denominators.
- Commit spike docs `docs/spikes/v4-*.md` and add packaging tests asserting
  they ship; include `docs/ROADMAP_V4.md` in packaging assertions; assert
  `docs/assets/sample` ships consistently; update architecture
  Mermaid/SVG/asset METADATA `55 tools` → `62 tools` and asset MANIFEST
  hashes.
- Add a docs cross-reference checker (unit test/script) that extracts every
  `§x.y` / `§x.y.z` reference from roadmap and manual and verifies the target
  heading exists in the same document; wire it into docs tests and Phase 1/6
  gates; fail on stale references.
- Update sample project/tests to exercise at least one v4 capability (memory
  checksum, scenario v2 readiness/loop, active budget or fork smoke) with
  deterministic artifacts/pinned build; update sample report.
- Update docs tests (`docsShowcase`, manifest/README/MANUAL/lint counts) and
  hardcoded count assertions in `server.test.ts`, `docsShowcase.test.ts` and
  `registry.test.ts`.

### 10.4 Packaging, version 4.0.0, CI and release

- Packaging exact:
  - Add all new core files/helpers/tests to packaging allowlists and add
    `docs/spikes/v4-*.md` packaging coverage.
  - Keep `docs/ROADMAP_V3.md` and `docs/ROADMAP_V4.md` tracked as standalone
    history; packaging preserves `.git`, `node_modules`, `dist` and tracked
    docs.
- Version bump to **4.0.0**: canonical root `VERSION` (case-safe) and
  generated `src/mcp/version.ts`; update `scripts/sync-version.mjs` hardcoded
  `55 tools` regexes for README and MANUAL to 62; sync
  package.json/lock/README/MANUAL/badges/version markers/tests;
  `version:check`/`sync-version --check`; `initialize` returns 4.0.0; pack
  dry-run includes new files/docs/spikes (252+ expected counted listing).
- Tests/CI:
  - Unit/fake tests for all modules/schemas/docs/registry/packaging; full
    sequential suite (no parallel VICE); existing cancellation tests preserved
    plus new cooperative abort/timeout tests.
  - Real-VICE gated suites (`REQUIRE_VICE=1`, `withViceLock`): all phase
    real-VICE tests; CI Linux pinned VICE 3.9 + 64tass checksummed job runs
    `REQUIRE_VICE=1` and asserts zero skipped required real-VICE tests (parse
    JUnit/JSON reporter counts; record VICE binary/version); heavy soak/perf
    (30k/180k frames, 1e6-frame max-frame soak, 500-trial full, long SID)
    behind `RUN_LONG_VICE_TESTS=1` nightly/manual job while CI smoke keeps
    bounded frames; Windows/macOS unit portability matrix green (POSIX/CRLF/
    path/mode/symlink guards); sample workflow updated; artifacts/JUnit/report
    uploaded.
  - Release workflow: `version:check`, typecheck, build, lint, test, pack dry
    run, clean tree required, provenance/tag `v4.0.0` matching VERSION/GitHub
    release; no push/npm publish before explicit user confirmation.
- Portability specifics: new lockfile/package sync LF, canonical VERSION
  case safety, script entry realpath, macOS symlink prefixes, Windows path/
  mode test guards continue; standalone lint `scripts/lint-mcp.mjs` updated to
  check forbidden strings/tool counts/SPDX.

---

## 11. Test and verification strategy

### 11.1 Layers and gates

1. Pure unit tests: checksum vectors/framing/overflow `$ffff`; active interval
   math/tied ordering/zero valid frames; wait edge/retry state machines;
   scenario compiler/var/macro/loop limits/provenance; replay
   expansion/validation/cropMode; screen/crop geometry/sidecar; sprite
   rules/policy/geometry/fallback; SID trace/compare/audio math; report
   classifier/status mapping/HTML escaping/CSP/deterministic hashing; artifact
   pagination/retention/protection; project cursor filters; docs
   cross-reference checker.
2. Fake-host/tool tests: schemas, permission preflight ordering/no side effects
   on denial, cleanup, warnings/metadata, cancellation/abort existing
   `Run cancelled.` contract, server queue, lifecycle/entry table, registry 62,
   batch 28, docs tests, version sync; migration fixtures for old manifests.
3. Real VICE 3.9 integration tests (`REQUIRE_VICE=1`): text monitor framing/
   waits repeated; run_until; screen bank/char/C128 standard/active/crop/native
   and header validation; chis profiler/sampler with span/gap/warmup/snapshot;
   active budget tied intervals/nested markers; warp/run_frames/snapshot_fork
   determinism/worker reuse/cancel/cleanup; checksum spaces; scenario
   v2/replay v2/crop compatibility; report/artifact/sidecar; sprite mux
   stress/role policies/fallback; SID model fresh boot/WAV/trace/baselines.
   Portable fixture PRGs copied into repo with provenance.
4. Phase gates and final gates: focused tests + typecheck + lint/Prettier +
   version check per task; full sequential suite once per completed task/phase;
   standalone build/lint/tests; pack dry-run; real-VICE CI with zero skipped
   gated tests; docs cross-reference check. CI heavy tests
   separated to nightly/manual.

### 11.2 Determinism/flake rules

- No host wall-clock decisions in emulation; host wall only safety deadline.
- Repeated tests for wait/stale/framing/fork/snapshot (50 cold runs for
  MCP-012/017/018/019 in local stress/nightly; bounded repeats in CI) with
  deterministic assertions.
- Cleanup/timeout/cancel tests every path; no stray VICE processes; check
  unique temp HOME/XDG and lock serialization for multi-worker test inside one
  `withViceLock`.
- Mask only documented FL bit 5; never mask real state differences.
- Coverage claims include explicit denominator; projection vs measurement
  labeled.

---

## 12. Risks and rulings

| Topic | Risk | Mitigation / ruling |
|---|---|---|
| Scope / one release | Seven tools + fixes large | Mandatory Phase 5 for 62-tool 4.0.0 (no cut-line variant; release waits if slipped); Phase gates; dependency table; incremental commits/reviews per task |
| Wait default edge change | Existing already-true waits may time out | `edge:'level'` documented/compatible; v1 syntax accepted with additive edge/minFrames/memoryHash; migration tests; expression/raster unchanged level |
| External contracts | Report/artifact layout, permissions, paths drift | Single normative sections §2.1–2.5; one 6-kind registry/status/hash rule; tests parse docs tables/registry; docs cross-reference check; shared helpers |
| Text monitor | Chunked banners/prompts vary | Persistent parser + machine fixtures + fragmentation proxy + bounded retry |
| PAL crop/C128 | Baselines shift; display dimensions vary | `crop:'legacy'` opt-in; old visual baselines/replay/screenshot_sequence default legacy; C128 standard `-VICIIborders 3` verified or capability error (no silent fallback); non-VIC truthful native |
| Active budget | Misinterpretation of active/stalls/DMA | Explicit measurement definitions; consistent tied end-before-start ordering; tolerant zero-valid-frames deterministic result; includesVicDmaStalls; opt-in labeled estimate never pass; strict/tolerant anomaly rules; Phase0 marker probe |
| Profiling limiter | Chis caps/coverage/attribution; VICE profile contexts | Range-limited context honesty; chis coverage/gaps/spanning metadata; method matrix; exact inclusive/IRQ entry-exit declared non-goal with labeled ranges |
| Long soak/fork | Serialized queue blocks; OOM/port leaks/consumer assumptions | Existing cancellation `Run cancelled.` after cleanup, AbortSignal cooperative aborts, flat progress files, bounded timeouts/cleanup, worker memory clamp, port retry, measured-vs-projected numbers; heavy tests nightly; 1e6-frame feasibility documented |
| Snapshot state | FL bit, hidden state reuse, SID model cross-load | FL mask helper; workerMode fresh/reuse determinism tests; fresh per-model SID VICE; snapshot sidModel manifest/verify; no snapshot input to sid_compare; snapshot clear/rearm user+internal hooks |
| Sprite/SID claims | Heuristics mistaken for hardware truth | Explicit measurement vs derived; role coverage/decisions/fallback matrix; collision caveat; SID write-only/audio-derived labels; no false PASS |
| Artifact prune/report | Data loss/path escape/partial export | Dry-run default, apply requires write, protected kinds (incl sid/sprite/gameplay/run/fork), only recognized test_report prunable, reference/pin protection, hardened writer, rollback/stage, tests |
| VICE constraints | keyboard matrix WONTFIX, type_text KERNAL buffer, no CPU_HISTORY binary, physics | Structured unsupported/WONTFIX; documented type_text limit; chis caps; no fake support; docs |
| Tests/CI | Flakes, Windows/macOS differences, network | Portable fixtures, withViceLock, zero-skip CI assertion, path/mode/case guards, pinned VICE, bound heavy tests |

### Non-goals (v4)

- Keyboard matrix injection (MCP-014); raw matrix scan-code injection through
  `type_text`; no VICE patch/new native deps.
- Exact call-graph inclusive cycles from chis sampling or exact IRQ stack
  entry/exit timing (use labeled VICE context percentages/ranges/execution_trace).
- Raster/cycle-boundary active-budget markers (only pc/memoryWrite markers;
  frame/raster geometry still timestamps intervals).
- Direct `.vsf` parsing in read-only memory tools; `sid_compare` snapshot
  input; active metric in `performance_regression`; snapshot cross-model load.
- Arbitrary code/eval in scenarios/replays; expanding batch beyond 28 or
  batching gameplay/test_report; per-condition retry fields inside scenario
  steps (retry lives on the request).
- Automatic npm publish/push/tag; modifying desktop package version boundary.

---

## 13. Traceability

### 13.1 Issues

| ID | Fix contract | Workstream | Proof |
|---|---|---|---|
| MCP-001 | shared live VIC screen decoder, CSEL/RSEL/mode warnings | 5.2.1 | real VICE screen $2000/$d018=$8A, 38/40 modes, gameplay |
| MCP-002 | project_analyze machine/prgRange/endAddress/labelList | 8.1 | shape/range/sort/cap |
| MCP-003 | screenshot/capture cache+project export | 5.2.3 | paths/hash/permission/confinement |
| MCP-004 | range-limited immediate; chis preferred method | 5.3.1, 6.1.1 | real VICE $4004, synthetic rows, method matrix |
| MCP-005 | flat report classifier, gameplay bundle list/export | 5.4.5, 8.3 | mixed bundles no false warning/export |
| MCP-006 | run_until auto hidden checkpoint | 5.1.4 | zero-BP stop at target |
| MCP-007 | liveness precedence centralized | 5.1.2 | idle vs textless vs state errors |
| MCP-008 | actual WAV seconds + nominalSeconds | 5.3.2 | 1/5/50-frame formula, analyzer |
| MCP-009 | listener-safe rollback | 5.3.3 | listener/post-add failure cleanup |
| MCP-010 | public removal precheck; internal API split | 5.1.3, 5.3.4 | no raw VICE error; cleanup migration incl audio/Control.deleteCheckpoint |
| MCP-011 | standard crop + consumer migration/C128 | 5.2.2 | PAL/NTSC/C128 probes, legacy opt-in |
| MCP-012 | generation fence, rising edge, freshness | 5.1.5 | repeated cold waits no early pass |
| MCP-013 | stop on any checkpoint immediately + metadata | 5.1.4 | foreign BP elapsed≪timeout matrix |
| MCP-014 | WONTFIX structured unsupported + type_text KERNAL limit | 9.1 | capability/type_text tests/docs |
| MCP-015 | action schemas + v2 loops | 7.3 | schema actions/edge rules |
| MCP-016 | scalar word little-endian assertions | 7.4 | word pass/fail/mask/overflow $ffff tests |
| MCP-017 | generation/barrier/rising reset freshness | 5.1.5, 7.2.2 | repeated reset/start gameplay/wait |
| MCP-018 | isolated startup barrier + v2 ready | 5.1.5, 7.2.2 | 25-run first-turn cold prologues |
| MCP-019 | persistent text framing + bounded retry | 5.1.1, 5.1.5 | fragmented proxy/stopwatch stress |

### 13.2 Enhancements

| ID | Contract | Workstream | Proof |
|---|---|---|---|
| ENH-001 | frame_budget active mode subsystems/nested/budgets | 6.2 | math unit, real nested markers, budgets/DMA honesty |
| ENH-002 | steady-state chis/warmup/snapshot profiling, heatmap honest | 6.1.1, 6.1.2 | real warmup/snapshot/IRQ ranges/coverage |
| ENH-003 | run_frames + snapshot_fork warp/trials/soaks | 6.3.1–6.3.3 | real probe, FL mask, progress/cancel/cleanup |
| ENH-004 | checksum/compare + hash waits/assertions/batch 28 | 5.4.2, 7.1 | vectors, spaces, compare, batch |
| ENH-005 | multi/edge/retry waits, scenario v2, replay v2, schema cleanup; run_until auto-arm/foreign stop; stopOnFailure continue-on-error | 5.1.4, 5.1.5, 7.2, 7.3 | compiler/runtime/real stress/multi-failure |
| ENH-006 | pagination/exports/report/artifact management/baseline gaps | 5.2.3, 8.2–8.4 | fixtures/real captures/retention |
| ENH-007 | sprite_mux_check + sid_compare | 9.2, 9.3 | real VICE traces/WAV/policy |

### 13.3 Implementation map (proposed files; exact names in plan)

| Area | Extend existing | New focused files |
|---|---|---|
| Execution/waits | `debug.ts`, `control.ts`, `conditions.ts`, `session.ts`, `client.ts`, `textMonitor.ts`, `frames.ts`, `agent.ts`, `emulator.ts`, `timing.ts` | wait/retry helper, typed stop/internal checkpoint modules |
| Screen/capture | `emulator.ts`, `capture.ts`, `client.ts`, `session.ts`, `gameplay.ts`, `replay.ts`, `palNtsc.ts`, `visualRegression.ts`, `spriteConflicts.ts`, `state/vic.ts` | shared display/crop resolver, screen decoder, hardened export helpers |
| Foundations | `artifacts.ts`, `testReport.ts`, snapshot/control helpers, server/session | checksum/space reader, replay event expansion, report manifest classifier, cancellation helpers |
| Profiling/budget | `profiler.ts`, `rasterHeatmap.ts`, `frameBudget.ts`, config/types | `chisSampler.ts`, `activeFrameBudget.ts` |
| Scale | `discovery.ts`, `spawn.ts`, `session.ts`, `artifacts.ts` | `runFrames.ts`, `snapshotFork.ts`, tool modules |
| Memory/scenario/replay | `assertions.ts`, `gameplay.ts`, `replay.ts`, `agent.ts`, `tools/replay.ts`, `tools/gameplay.ts`, `tools/agent.ts` | tool memory files, scenario compiler helpers |
| Reports/artifacts | `project.ts`, `analysis.ts`, `visualRegression.ts`, `performanceRegression.ts`, `testReport.ts`, `files.ts` | paginated walker, `artifact.ts` tool/core |
| Sprite/SID | `spriteConflicts.ts`, `sidAnalyzer.ts`, `audio.ts`, spawn/session/snapshot | `spriteMux.ts`, `sidCompare.ts`, tool files |
| Packaging/docs | `package.json`, `sync-version.mjs`, `lint-mcp.mjs`, manual/README/verification/assets | `docs/spikes/v4-*.md`, migration guide, showcase updates |

---

## 14. Release acceptance checklist

- [ ] All Phase 0 spikes committed with GO/NO-GO/fallback, exact commands/
      measurements and limits.
- [ ] F1–F8 foundations delivered, shared (no duplicates), tested; MCP
      cancellation/AbortSignal and queue cleanup proven.
- [ ] All 19 issues dispositioned (18 fixed with regression + real-VICE proof;
      MCP-014 WONTFIX documented); adjacent listed defects fixed.
- [ ] All 7 enhancements delivered; mandatory Phase 5 complete; phase gates
      green; no false PASS claims; active budget, profiling, fork/soak,
      sprite/SID honesty fields present.
- [ ] 62 tools registered/schemas/descriptions/permissions/docs tables; batch
      allowlist exactly 28; permission matrix tests all profiles/no side
      effects.
- [ ] Wait/run/screen/capture/audio/profile/checkpoint fixes repeated-test
      green; v1 compatibility/migration tests green; PAC-MAN workarounds
      still valid and obsolete ones documented.
- [ ] Memory tools/vectors/spaces + hash waits/assertions/batch green; scenario
      v2/ready/loops/limits + replay v2/schema cleanup + word assertions green.
- [ ] project pagination >500, report classifier/export, visual perf gaps,
      artifact inspect/prune + store hardening, no malformed warnings green.
- [ ] sprite_mux_check and sid_compare complete real-VICE proofs and cleanup/
      permissions/artifacts green; keyboard matrix remains structured
      unsupported.
- [ ] Version 4.0.0 synced standalone root `VERSION` + generated
      `src/mcp/version.ts`/package/lock/README/MANUAL/badges/version:check;
      initialize 4.0.0.
- [ ] Visible docs/README/manual/showcase assets updated (62 tools, new
      features, migration, roadmap/spikes packaging); assets architecture
      counts/manifest refreshed; version-sync patterns/literals updated to 62;
      docs cross-reference check green; verification truthful (measured vs
      projected).
- [ ] Typecheck/lint/prettier/full sequential tests/standalone
      build+lint+tests/pack dry-run/pinned VICE real-VICE CI zero-skip green.
- [ ] No push/publish/tag until user confirms after all gates.
