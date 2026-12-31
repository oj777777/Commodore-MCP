<!-- SPDX-License-Identifier: GPL-3.0-or-later -->

# Commodore MCP 4.0 migration guide

This guide is the normative migration reference for upgrading from Commodore MCP
3.0.0 to 4.0.0. It mirrors every row of the v4 roadmap compatibility matrix
(`docs/ROADMAP_V4.md` §10.2) and names each new default, compatibility opt-in
or migration action, and item with **no opt-out**. The same matrix is repeated in
`MANUAL.md` §10.2 and release notes. For complete tool, permission and
troubleshooting reference see [`MANUAL.md`](../MANUAL.md).

## Renamed package, command and caches (3.x → 4.0)

<!-- legacy-identifiers:start -->
| Item                             | Old (3.0.0)                                                                                                                                                | New (4.0.0)                                                                                          |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Package and executable           | `commodore-studio-mcp` / `bin/commodore-studio-mcp.cjs`                                                                                                    | `commodore-mcp` / `bin/commodore-mcp.cjs`                                                            |
| MCP client server key and command | server key `"commodore-studio"` with `"command": "commodore-studio-mcp"` (`mcpServers` and opencode `mcp` layouts)                                        | server key `"commodore-mcp"` with `"command": "commodore-mcp"`                                       |
| Toolchain environment overrides  | `COMMODORE_STUDIO_TOOLCHAIN`, `COMMODORE_STUDIO_VICE_PATH`, `COMMODORE_STUDIO_64TASS_PATH`, `COMMODORE_STUDIO_PETCAT_PATH`                                 | `COMMODORE_MCP_TOOLCHAIN`, `COMMODORE_MCP_VICE_PATH`, `COMMODORE_MCP_64TASS_PATH`, `COMMODORE_MCP_PETCAT_PATH` |
| Toolchain cache                  | `~/.cache/commodore-studio/toolchain/<version>` (honours `XDG_CACHE_HOME`)                                                                                 | `~/.cache/commodore-mcp/toolchain/<version>` (honours `XDG_CACHE_HOME`; `COMMODORE_MCP_TOOLCHAIN` overrides) |
| Artifact cache                   | `~/.cache/commodore-studio-mcp/<project-hash>/`                                                                                                            | `~/.cache/commodore-mcp/<project-hash>/`                                                             |
| Project config file              | `commodore-studio.json`                                                                                                                                    | `commodore-studio.json` (kept unchanged as the legacy filename)                                      |

Legacy `COMMODORE_STUDIO_*` environment variables are ignored: there is no
compatibility alias, so set the new `COMMODORE_MCP_*` variables instead. Old
caches are not migrated automatically: reinstall or download the toolchain into
the new cache (or point `COMMODORE_MCP_TOOLCHAIN` at an existing directory) and
copy or regenerate any needed artifacts manually; old cache directories are left
untouched.
<!-- legacy-identifiers:end -->

## Upgrade actions (do these first)

1. **Waits and gameplay:** `wait_for_condition` memory, register and `memoryHash`
   eq/ne waits now default to a **rising edge** (`changed` is transition-based;
   raster/frame/expression waits stay level). A 3.0.0 script that expected an
   already-true value to pass immediately must pass `edge: 'level'`. The
   generation fence and isolated one-frame gameplay startup barrier have **no
   opt-out**; adjust retry policy with `wait_for_condition.retry` or
   `gameplay_test.retry` (`{maxAttempts:1,falseStopRetries:0}` to disable
   retries only). Update saved `schemaVersion:1` scenarios only with the additive
   fields they actually need; v2-only fields (`ready`, `vars`, `macros`,
   `repeat`, `for`, `until`, `conditions`/`mode`) require explicit
   `schemaVersion:2`.
2. **Screenshots, visual baselines and replays:** screenshots now default to
   `crop: 'standard'` on C64/C128 (`'native'` on other machines). Existing visual
   baselines and old `screenshot_sequence`/v1 replay manifests with no
   `cropMode` load as legacy. Compare uses the baseline crop and rejects a `crop`
   field; re-approve visual baselines or re-record replays to move them to
   `'standard'`. C128 standard uses `-VICIIborders 3` or returns a capability
   error. `input_replay` v2 adds `repeat`/`everyFrames`; keyboard events remain
   capability-gated.
3. **Audio duration:** `sid_audio_record` and `sid_analyzer` `seconds` now report
   the **actual WAV data duration**, not the requested nominal length. Read the
   additive `nominalSeconds`, `sampleFrames`, `nominalSampleFrames`,
   `preambleSamples` and `warnings` fields, and handle the
   `actual-duration-differs-from-nominal` warning when the difference exceeds
   one frame. There is no old nominal alias.
4. **Then check the rest:** validate `assert_memory`/gameplay scalars above 255
   as 16-bit little-endian words, update tool allowlists to 62 tools and 28
   `batch_execute` steps, and review CI for the pinned VICE 3.9 + 64tass
   zero-skip gate. `raster_heatmap` `cycleAccurate:false` is deprecated,
   `cpu_profile` defaults to `auto` (preferring `chis` with fallback warnings),
   and `run_until` stops immediately on any stop and halts the CPU on timeout.
   Treat a report with **0 failures** as having no failed checks only when its
   warnings are also reviewed: "0 failures" does not mean "all checks passed
   without warnings."

## Who should read this

- Existing MCP clients, scripts and CI that call the original 3.0.0 tool set.
- Projects with saved scenarios, replays, visual/performance/SID baselines or
  `test_report` bundles created under 3.0.0.
- Operators running `wait_for_condition`, `gameplay_test`, screenshot/diff
  comparisons, `input_replay`, `cpu_profile`, `raster_heatmap`, `run_until`,
  `assert_memory` or `project_list`.

## What changed at a glance

- The registry grows from 55 to **62 tools** (seven v4 additions: `run_frames`,
  `snapshot_fork`, `memory_checksum`, `memory_compare`, `artifact`,
  `sprite_mux_check`, `sid_compare`). The `batch_execute` allowlist is exactly
  **28** tools (adds `memory_checksum` and `memory_compare`; all other v4 tools
  are rejected as batch steps).
- New static permissions are `read` for `artifact`, `memory_checksum` and
  `memory_compare`, and `emulator-control` for `run_frames`, `snapshot_fork`,
  `sprite_mux_check` and `sid_compare`, with dynamic `emulator-write`/`write`
  preflight where audio, snapshots, pruning or project exports require it.
- New artifact kinds and flat `reports/<runId>/` bundles use the shared report
  manifest/classifier; only recognized `test_report` bundles are prunable.
- Existing 3.0.0 manifests and fixtures remain readable under explicit legacy
  mappings where listed below (for example old visual baselines missing
  `cropMode` are legacy; legacy report status `passed`/`error` maps to
  `completed`/`failed`).

## Compatibility and migration matrix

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
| `input_replay` actions/formats                | `record_start` accepts target primary only; `record_stop` accepts id match; v1/v2 additive cropMode (new records standard, old v1 absent legacy); v2 repeat/everyFrames (press repeat requires everyFrames > frames)                                                                                                                            | v1 accepts cropMode additive and retains frames 0..1,000,000; rejects only repeat/everyFrames; isolated target rejected clearly; input_replay collected verify-only                                                                             |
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

## No-opt-out changes

The following behaviour changes have no compatibility switch and must be
handled by clients that depended on the old behaviour:

- **Wait/gameplay freshness:** the session generation fence and the isolated
  one-frame startup barrier are always active. Retries can be reduced or
  disabled with `wait_for_condition.retry` / `gameplay_test.retry` using
  `{maxAttempts:1,falseStopRetries:0}`, but the fence and barrier cannot be
  disabled. A 3.0.0 client that assumed an already-true memory wait could pass
  immediately must opt into `edge:'level'` where a level wait is intended.
- **Audio duration:** `seconds` now reports actual WAV data duration (with
  additive `nominalSeconds`, `sampleFrames`, `nominalSampleFrames`,
  `preambleSamples` and warnings). There is no old nominal alias.
- **`screen_text` response:** numeric `base` is retained unchanged, while
  additive `source`, `baseHex` and optional `vdcUnsupported` are always present
  where applicable. Existing key-only readers continue to work.
- **FL bit 5 register compare:** snapshot-origin replay/fork comparisons mask
  VICE's injected FL bit 5 (`FL & ~0x20`); raw equality is intentionally gone
  because it produced false mismatches.
- **Cancellation:** the server still returns `isError:true` with the exact
  `Run cancelled.` message after tool cleanup; cooperative abort checks were
  added to long tools. Responses are never suppressed.
- **Keyboard matrix / `type_text`:** `keyboard_matrix` remains structured
  unsupported (`{supported:false,machine,reason}`) and is the documented
  WONTFIX (MCP-014); `type_text` remains limited to the KERNAL keyboard buffer,
  so matrix-scanning programs need joystick input or a future verified backend.
- **Report/artifact collision and protection rules:** protected report kinds
  (`sid_compare`, `sprite_mux_check`, `gameplay_test`, `run_frames`,
  `snapshot_fork`) are never deleted by `test_report` retention pruning.

## Recommended upgrade checklist

1. Run `wait_for_condition`/`gameplay_test` tests with `edge` and `retry`
   explicitly set where timing matters; use `edge:'level'` for level semantics.
2. Re-record or explicitly mark screenshot/replay/visual consumers: old
   baselines and old v1 replays without `cropMode` load as legacy; new
   recordings use `crop:'standard'`/`cropMode:'standard'`.
3. Validate saved scenarios: `schemaVersion:1` remains accepted with additive
   `edge`, `minFrames`, `memoryHash` and request `retry`, but v2-only fields
   (`ready`, `vars`, `macros`, `repeat`, `for`, `until`, `conditions`/`mode`)
   require explicit `schemaVersion:2` and are rejected in v1.
4. Update `assert_memory`/gameplay memory scalars >255 for 16-bit little-endian
   word semantics and avoid `$ffff` words (one-byte at `$ffff` is valid).
5. Update tool inventory/allowlists to 62 tools and 28 batch tools; keep
   `test_report`/`gameplay_test` rejected from batch execution.
6. Review CI for the pinned VICE 3.9 + 64tass toolchain and zero-skip real-VICE
   gate, and use `REQUIRE_VICE=1 npm run verify`.
