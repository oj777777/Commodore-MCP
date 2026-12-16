# Commodore MCP — v2.1 Hardening & v3.0 Upgrade Roadmap

> **Status:** revised design draft after auditing the v2 implementation and the first roadmap draft  
> **Baseline:** standalone `commodore-mcp` main at `aae8d4e` (Commodore MCP v2 surface, 45 tools, 22 test files / 466 tests)  
> **Upstream source:** Commodore Studio monorepo `src/mcp` + Node-safe core, extracted with `scripts/extract-mcp.mjs`  
> **Scope:** standalone `commodore-studio-mcp` package and its upstream source. Paths below use the standalone layout (`src/core/main/...`); in the monorepo these are `src/main/...` and `src/shared/...`.

---

## 0. Revision 2 audit notes

The first draft had the right product direction, but it missed several v2 facts and internally contradicted itself. This revision corrects the following before implementation starts:

1. **Source reconciliation is a prerequisite.** The standalone repo already has patches not present in the monorepo: the README heading/intro and the `run()` fix (`useMonitorLoad` for C64 `runAddress`, `withResume` around `resetEpoch`, plus `run.integration.test.ts`). Extraction currently would overwrite them. Add an extraction-parity gate and back-port them first.
2. **Version repair needs one upstream source.** The standalone `VERSION` cannot be authored only in the generated repo. Canonical MCP version belongs in the monorepo, and extraction emits the standalone `VERSION`, generated `version.ts`, package version and docs placeholders.
3. **`pal_ntsc_test` currently prefers the running PRG over the last build.** The first draft changed the default to `last_build` and claimed backward compatibility. That is false. Default must be `auto`: verified running build if present, otherwise last build; never mix execution PRG with `lastBuild` ranges.
4. **All free-standing tests must not clobber the primary session.** Test tools (`gameplay_test`, `performance_regression`, `input_replay` replay/verify) default to an isolated temporary headless VICE session. Only explicit `target: "primary"` changes the live session.
5. **Not every tool can share one static permission.** `input_replay` needs `read` for `list` and dynamic `emulator-control` for recording/playback; `visual_regression` needs `read` with dynamic control/write; `test_report` is `read` plus optional project export `write`. The matrix is explicit below.
6. **Permission flag wording must match the v2 server.** `write` errors name `--project-write`; `emulator-control` errors name `--emulator-control or --agent`; `emulator-write` errors name `--full or --agent`. `--full` also grants write, but the v2 error message for `write` is `--project-write`. Keep tests and docs aligned.
7. **Hardware/emulator feasibility is not assumed.** `keyboard_matrix` remains a spike-first capability. `sid_analyzer` can only observe last-written register values/latches in VICE (SID is write-only; oscillator and envelope state are not readable). `sprite_conflicts` collision-latch reads can have side effects. `raster_heatmap` and `equal_game_ticks` need checkpoint/`chis` feasibility measurements before promising accuracy.
8. **Build retention needs reference policies.** Visual baselines should not pin old builds (their PNG is the baseline); performance baselines must pin the baseline PRG; reports/replays degrade gracefully if referenced builds are pruned.
9. **`npx` is not available until the package is published.** Check npm name availability, add `prepack`/`prepare` and publish automation, and define a scoped-package fallback. `init` must print client config by default; writing a client config file is opt-in.
10. **Sample-game and CI claims need honesty.** Ship an original or clearly licensed sample game, not an unlicensed Space Invaders clone. Pin VICE 3.9/64tass in a Linux real-VICE CI job; do not promise macOS/Windows real-VICE archives that do not exist.
11. **Tool count, batch allowlist and docs must be explicit.** New tools are rejected by `batch_execute` until individually reviewed. `test_report` must be cycle-free; `gameplay_test` must not recursively call composite tools.
12. **Evidence semantics were tightened.** Exact marker/budget formulas, tick contracts, replay frame ordering, visual baseline build semantics, performance workload start state, and report XSS/CSP rules are specified below.

---

## 1. Executive summary

The current server exposes **45 tools**: 19 v1 tools plus 26 v2 tools covering timing, frame stepping, snapshots, SID audio, hot reload, PAL/NTSC comparison, visual capture/diff, VICE-II/SID state, watchpoints, profiling/trace, batch/assertions, and project analysis. It runs through a serialized tool queue, strict permissions, confined artifacts, and real-VICE integration coverage.

Before new features, do these in order:

1. **Reconcile upstream and standalone repositories**, back-port the existing standalone patches, and add an extraction-parity check.
2. **Make one authoritative product version** (`3.0.0` repair for the already-shipped 45-tool v2 surface), generated across package, lockfile, MCP `serverInfo`, CLI `--version`, README and MANUAL.
3. **Add PAL/NTSC modes** (`equal_frames`, `equal_time`, `equal_game_ticks`) with exact timing/tick contracts and caps.
4. **Add build identity**, immutable build artifacts, and wrong-build prevention across execution, snapshots, tests and reports.
5. **Add one-command onboarding**: `npx commodore-studio-mcp init` and `doctor`, with no-clobber config handling and honest platform checks.

Then v3.0 adds ten testing/analysis tools—`gameplay_test`, `frame_budget`, `input_replay`, `raster_heatmap`, `sprite_conflicts`, `sid_analyzer`, `visual_regression`, `performance_regression`, `keyboard_matrix`, and `test_report`—plus a deterministic automated game-quality workflow, a sample project, strong real-VICE CI, and a GitHub showcase.

### Guiding principles

- **Deterministic emulated time, not wall time.** Frame boundaries, cycles and raster positions are the reference clocks; host duration is informational.
- **Identity travels with evidence.** Every test/report/artifact records the exact build (PRG hash + labels hash + machine/toolchain).
- **Isolate regression execution by default.** Tests and comparisons use fresh temporary VICE sessions; the primary session is untouched unless explicitly targeted.
- **One source of truth.** Version, tool registry, project config schema, build identity and docs counts are generated or validated.
- **Honest capability detection.** Unsupported machines, missing VICE features, write-only SID limits, and unverified keyboard injection fail or warn explicitly; never report fake success.
- **Strict permissions and confined artifacts.** Static permissions gate advertisement; dynamic checks re-check every action/step; writes stay inside project/artifact roots.
- **No new runtime dependencies** beyond Node built-ins + `zod` + `pngjs`; no Electron/renderer/vite imports.
- **Backward compatibility.** Existing 45 tool names, schemas and permissions remain valid; new fields are additive and old behavior is the default where specified.
- **Evidence before claims.** Each task follows TDD, unit/fake tests, real-VICE proof where claimed, typecheck, lint and full verify.

---

## 2. Current baseline and gaps

| Area | Current state (audited) | Gap addressed by this roadmap |
|---|---|---|
| Version | `package.json` / `src/mcp/version.ts` / `--version` report `1.0.0`; README/MANUAL say Version 2.0 | Canonical version source, `3.0.0` repair, generated docs/lockfile, CI drift check |
| Repo source | Standalone `commodore-mcp` has README + `run()` patches that monorepo extraction does not yet contain | Back-port patches and add extraction-parity gate |
| PAL/NTSC | Equal frame count only; execution PRG = `lastOptions.prgPath ?? lastBuildPrg`; ranges = `lastBuildPrg` | `equal_time`, `equal_game_ticks`, `auto` target resolution, one verified build for PRG + ranges + identity |
| Builds | `BuildResult` has `{ok, problems, artifacts:{prg?, labels?}}`; `build/main.prg` is mutable; no hash | `BuildIdentity`, immutable `builds/` store, hash verification, running/hot-reload identity, snapshot guard |
| Onboarding | Checkout/build/server flags required; `toolchain install` exists but is not a guided installer; no `init`/`doctor` | `npx ... init`, `doctor`, detection, client-config print, optional smoke test |
| Testing primitives | `screenshot`, `screen_diff`, `capture_region`, `cpu_profile`, `assert_memory`, `batch_execute`, `joystick_input`, text-buffer `type_text` | Scenarios/replay, frame budgets, heatmap, sprite/SID analysis, visual/perf regression, matrix keyboard, HTML/JSON reports |
| CI | Push runs unit verify on Ubuntu; no real-VICE CI job; standalone CI workflow is generated by extractor | Add pinned real-VICE job, artifacts, parity/version/docs checks, release/publish workflow |
| Docs/demo | Text-only README; no architecture diagram, sample project, demo assets | Honest demo media, screenshots, Mermaid diagram, original sample game, published real-VICE results |

### Known baseline bugs/patches to preserve

- **`run()` C64 startup fix (standalone commit `aae8d4e`):**
  - `ViceSession.start` uses monitor-load + READY/SYS for C64 PRGs with `breakpointAddr` **or** `runAddress`, avoiding a race with VICE `-autostart`.
  - `McpSession.buildDeps().startVice` wraps `control.resetEpoch()` in `withResume`, because the text-monitor stopwatch reset halts the CPU; otherwise `run()` leaves the CPU stopped even though it reports progress.
  - `run.integration.test.ts` proves the `runAddress` path writes a marker in real VICE.
- **README heading patch (standalone commit `4990c4b`):** heading `# commodore-mcp`, intro “A headless Model Context Protocol server for Commodore.” The extractor README template still has the old heading and must be updated when back-porting.
- **Trailing comma/tool descriptions:** the v2 registry was shortened to 45 descriptions ≤200 chars; new tools must obey the same limit and docs tests parse the §9 tables rather than substring-match prose.

---

## 3. Release plan

| Phase | Version | Contents | Exit criteria |
|---|---|---|---|
| 0 | `3.0.0` | Back-port standalone patches, canonical version, generated files, extraction parity, CI drift checks | Extracted repo equals generated output; version agrees in package/lockfile/version.ts/README/MANUAL/`--version`/`initialize`; existing v2 tests green |
| 1 | `3.0.0` | PAL/NTSC modes, build identity + wrong-build guard, `init`/`doctor` | New unit + real-VICE tests; install-to-first-program under 5 minutes on clean Linux; no primary-session clobber by temp tests |
| 2 | `3.0.0` | Foundation tools: `input_replay`, `frame_budget`, `raster_heatmap`, `sprite_conflicts`, `sid_analyzer`, `keyboard_matrix` (after spike), visual baseline groundwork | Each tool has unit + real-VICE-gated tests, documented limits and permission tests |
| 3 | `3.0.0` | `gameplay_test`, `visual_regression`, `performance_regression`, `test_report`, automated quality workflow, original sample game, GitHub presentation | Full `REQUIRE_VICE=1 npm run verify`, real-VICE CI artifacts, sample game + report, parity/version/docs gates green |

Dependencies: build identity precedes all evidence-bearing tools; version repair precedes npm publishing; `keyboard_matrix` spike precedes replay keyboard support and any claim of matrix input.

---

## 4. Phase 0 — source reconciliation and version authority

### 4.1 Back-port and extraction parity

**Problem:** the standalone repo is a generated artifact (`scripts/extract-mcp.mjs`) but has diverged from the monorepo. The next extraction would revert the README heading and the `run()` fix (and potentially other local edits).

**Work:**

- Back-port to monorepo source/template:
  - README title/intro template in `scripts/extract-mcp.mjs` (and standalone README sync test expectation).
  - C64 `runAddress` monitor-load condition in `src/main/vice/session.ts` → standalone `src/core/main/vice/session.ts`.
  - `withResume(() => control.resetEpoch())` in `src/mcp/session.ts`.
  - `run.integration.test.ts` and any related test expectations.
- Add a monorepo script/CI job that runs `node scripts/extract-mcp.mjs <tmp>`, checks out/resolves the standalone repo at the expected commit, and diffs generated tracked files (excluding `dist`, `node_modules`, lockfile differences governed by npm version). Fail on drift.
- Document the workflow: monorepo is upstream; standalone hotfixes must be back-ported or the parity job fails. Do not edit generated standalone files manually except through an explicit back-port PR.

### 4.2 Version consistency

**Finding:** package/lock/serverInfo/CLI report `1.0.0`, while README/MANUAL advertise Version 2.0. MCP v2 is already shipped as 45 tools; repair to `3.0.0`.

**Canonical source:**

- Monorepo: `src/mcp/MCP_VERSION` (strict SemVer text, e.g. `3.0.0`; renamed from `src/mcp/VERSION` so it cannot collide with `version.ts` on case-insensitive Windows filesystems) is the sole MCP product version.
- Extractor emits standalone root `VERSION`, generated `src/mcp/version.ts` with SPDX header + “generated — do not edit”, `package.json` version, and replaces `{{version}}` placeholders in generated README/MANUAL.
- Lockfile root versions are synchronized by `sync-version.mjs` / `npm install --package-lock-only`.
- Format/schema versions (`schemaVersion: 1` for project config, build/replay/report manifests) are independent and additive.

**Script and checks:**

- `scripts/sync-version.mjs`:
  - `--write`: reads `VERSION`, updates `package.json`, `package-lock.json` root/top-level, generated `src/mcp/version.ts`, and any explicit generated version blocks. Fails if a target is missing rather than silently skipping.
  - `--check`: fails on any drift; runs in `npm run verify` and release/publish.
- `tools/list`/`initialize` `serverInfo.version`, CLI `--version`, package metadata, README/MANUAL version lines, and npm pack metadata must all match.
- Release tags `vX.Y.Z` must match `VERSION`. `prepack`/`prepublishOnly` run build + version check; publishing uses npm provenance where available.
- Add tests that fail for each drifted location (package, lockfile, version.ts, README, MANUAL, extractor template) and an MCP protocol test for `initialize`.

**Publishing prerequisite:**

- Verify availability of npm package name `commodore-studio-mcp` (or document a scoped fallback). Add `prepack` build so `npm pack`/`npx` includes `dist`; ensure `files` includes `dist`, notices and manual; test `npm pack --dry-run`.
- `npx commodore-studio-mcp ...` is documented only after publication; until then docs may mention `npx github:oj777777/Commodore-MCP` only if `prepare`/build from git is supported and tested.

**Acceptance tests:** all version drift cases; parity extraction test; `npm pack` includes executable `bin` and built dist; protocol/CLI version checks.

---

## 5. Phase 1 — v2.1 hardening

### 5.1 PAL/NTSC comparison modes

**Current limitation:** `pal_ntsc_test` advances the same frame count on PAL and NTSC. At 50.125 Hz vs 59.826 Hz, equal frames are unequal real time (~5.99 s vs ~5.01 s for 300 frames), while equal time is unequal frames (~501 vs ~598 at 10 s).

**Tool contract:** add discriminated `mode` (default `equal_frames`) while preserving existing calls.

```ts
type PalNtscMode = 'equal_frames' | 'equal_time' | 'equal_game_ticks'
type PalNtscSource = 'auto' | 'running' | 'last_build' | 'build_id'

interface PalNtscCommon {
  source?: PalNtscSource       // default 'auto'
  buildId?: string             // required for source:'build_id'
  requireRunningMatch?: boolean // default false; refuse if primary running build differs
  includeImages?: 'none' | 'first-last' | 'all' // at most 2 inline images
  compareMemory?: Array<{ start: number; end: number }> // <=16 ranges, <=4096 bytes each
}

type PalNtscOptions =
  | (PalNtscCommon & { mode?: 'equal_frames'; frames?: number }) // default 50, 1..3600
  | (PalNtscCommon & { mode: 'equal_time'; seconds?: number; durationMs?: number })
  | (PalNtscCommon & {
      mode: 'equal_game_ticks'
      gameTicks: number
      tick?: GameTickContract
      maxFrames?: number // default 1200, 1..3600
    })
```

**Mode rules:**

1. **`equal_frames`** — both standards advance exactly `frames` frame boundaries. Existing timing fields remain. `frames` keeps default 50; raise the accepted maximum to a documented cap (proposal 3600) with per-wait budget derived from actual frames.
2. **`equal_time`** — exactly one of `seconds` (0.001–60) or `durationMs` (integer 1–60000); reject both/neither/NaN/negative. Use machine profile refresh rates:
   - `palFrames = max(1, round(targetSeconds * palRefreshHz))`
   - `ntscFrames = max(1, round(targetSeconds * ntscRefreshHz))`
   - rounding = nearest, half up; report residual/actual elapsed seconds. 10 s → 501 PAL frames (9.9950 s) / 598 NTSC frames (9.9957 s). 6 s → 301/359. Reject computed frame counts above `MAX_PAL_NTSC_FRAMES` (3600).
   - Report `requested`, `pal.frames/elapsedSeconds/cycles`, `ntsc.frames/elapsedSeconds/cycles`, `timing.{palFrames,ntscFrames,palSeconds,ntscSeconds,deltaSeconds,palCycles,ntscCycles,frameRatio}`.
3. **`equal_game_ticks`** — match logical progress until exactly `gameTicks` events (1–3600; default maxFrames 1200 per standard):
   - Tick contract supplied inline or project config `testing.gameTick`:
     ```ts
     type GameTickContract =
       | { kind: 'pc'; symbol?: string; address?: number }
       | { kind: 'memoryWrite'; address: number; endAddress?: number; value?: number; mask?: number }
     ```
     Require exactly one of `symbol`/`address` for `pc`; resolve symbols from the selected build's labels; validate 16-bit addresses; `memoryWrite` is a byte/range match with optional value/mask (`(written & mask) === (value & mask)`); range ≤4096 bytes.
   - Count events with VICE checkpoints/conditions; stop at the event that completes `gameTicks`; report per standard `gameTicks`, `frames`, `elapsedSeconds`, `cycles`, `position`, `gameTicksPerSecond`, and `measurementMethod` (`checkpoint-pc`, `checkpoint-memory-write`, or explicit fallback).
   - Do not silently fall back to sampling/equal frames. A spike must prove checkpoint-based counting completes within the budget; if a lower-resolution mode is ever added, it must be explicit, report resolution, and warn it may miss ticks.
   - Missing/unresolvable tick, duplicate/unexpected stop, or `maxFrames` exceeded → per-standard `ok:false` error; cleanup checkpoints in `finally`.
   - Checkpoint hit semantics must be verified on real VICE (stops at same PC must not lose ticks; resume/step behavior documented).

**Build target resolution and wrong-build prevention:** see §5.2. `source:'auto'` (default) uses the verified running build when a live session has one, otherwise `last_build`; it never mixes PRG and ranges from different builds. `last_build` while the primary session runs a different build returns a warning + `primaryBuild`; `requireRunningMatch:true` refuses. A `running` target uses the immutable build store copy of the running identity for the fresh temporary sessions (cold-start comparison; stateful running snapshots are out of scope for this tool). The result includes `build: BuildIdentity`, `mode`, `requested`, `sourceResolved`, `primaryBuild?`.

**Budget and limits:**

- Temp sessions remain sequential, headless, `textMonitor:false`; primary untouched.
- `frameStopBudgetMs` derives from actual frame counts, with a documented per-standard cap (120 s) and note that both standards may take up to ~240 s at maximum limits; real-VICE tests use small cases.
- `includeImages` remains max 2; `includeImages:'all'` currently equals final frames; keep documented semantics or implement true all-captured frames only with explicit cap (do not promise more than returned).
- Per-standard memory-range errors remain; schema rejects ranges outside 0–$ffff and >4096 bytes.

**Tests:**

- Pure math for 10 s, 6 s, 300 frames, rounding residue, min/max, invalid combos, max frames.
- Tick contract validation, symbol/address resolution, memory-write match, exact tick count, timeout, missing tick, cleanup.
- One-standard failure returns `ok:false` + other result; both ordinary failures throw.
- Backward compatibility: calls without `mode`/`source` behave like v2 except now hash-verified/labeled with build identity.
- Real VICE: Space Invaders/sample `equal_time` 10 s PAL/NTSC, `equal_game_ticks` with configured loop symbol, images ≤2; wrong-build refusal/corruption tests.
- Timer/budget test ensures max mode budgets are bounded.

---

### 5.2 Build identity and wrong-build prevention

**Goal:** every test, snapshot, replay, baseline, report and comparison identifies and executes one verified build.

**BuildIdentity model:**

```ts
interface BuildIdentity {
  schemaVersion: 1
  buildId: string               // sha256 of canonical manifest excluding buildId/createdAt/serverVersion
  prgSha256: string             // sha256 of exact PRG bytes (2-byte load address + payload)
  prgBytes: number
  loadAddress: number           // little-endian first 2 PRG bytes
  payloadLength: number         // prgBytes - 2
  entryFile: string             // normalized project-relative path
  machine: MachineId
  toolchain: ToolchainId
  toolchainVersion?: string     // metadata (not part of buildId unless decided explicitly)
  entryAddress?: number         // run/entry label used for starts, if any
  labelsSha256?: string         // sha256 of canonical sorted labels JSON, if labels produced
  createdAt: string             // metadata only
  serverVersion: string         // metadata only
}
```

- `buildId` hashes a canonical, stable JSON manifest of: `schemaVersion`, `prgSha256`, `prgBytes`, `loadAddress`, `payloadLength`, `entryFile`, `machine`, `toolchain`, `entryAddress`, `labelsSha256` (if present). Sort object keys; no whitespace; never include timestamps, server version, absolute paths or host-specific values. Same PRG+labels+context → same `buildId`; changed labels with same PRG bytes → different `buildId`.
- Compute at build completion; verify `loadAddress + payloadLength <= 0x10000`; reject malformed PRG/header overflow. `build` tool returns `build` additively; `run`/`start`/`hot_reload` report it.
- **Immutable store:** `ArtifactStore` kind `builds`: `builds/<buildId>/main.prg`, `labels.json`, `manifest.json`, written atomically (temp + rename, mode 0600). Keep `build/main.prg` only as convenience output; every test/temp session uses the immutable verified copy. Verify `prgSha256` before spawning VICE; corrupt/missing artifact → actionable refusal.
- `manifest.json` stores the identity plus metadata; if the same buildId already exists, verify hashes rather than rewriting timestamps.
- **Retention/pins:** v2.1 keeps builds retained; pruning (when added) must skip builds pinned by performance baselines/replays that declare a required build. Visual baselines are informational about the build that created them and do **not** pin it; reports/replays degrade with a clear warning if a referenced artifact is gone. Performance baseline saving pins/copies its baseline PRG (see §6.8).

**Running identity and updates:**

- Record verified running identity in session state at `start`; clear on stop/project switch; update on successful `hot_reload` (new payload applied to existing machine state; include `loadingMethod: 'hot_reload'`, `previousBuildId`).
- `snapshot_save` manifest records `build: BuildIdentity` and loading context (`prg`/`hot_reload`); `snapshot_load` verifies snapshot file as today; if a snapshot manifest declares a build that differs from the current loaded build, refuse unless `force:true` (or `allowBuildMismatch:true` if added), with an explicit warning; snapshots with no build field (legacy) warn but load. Machine/model/video-standard checks keep existing `force` rules.
- `pal_ntsc_test` resolves exactly one target:
  - `source:'auto'` (default): verified running build if live and identity exists; else verified `last_build`; if neither, error asking to build/start first. Report `sourceResolved`; if both exist and differ, warn and include `primaryBuild` (or refuse with `requireRunningMatch`).
  - `source:'running'`: require live verifiable identity; error otherwise.
  - `source:'last_build'`: require session lastBuild identity + immutable PRG; verify hash; warn/refuse if primary differs.
  - `source:'build_id'`: require `buildId`, load manifest, verify hashes.
  - Never fall back from one target to another. `compareMemory` defaults derive from the same resolved identity; explicit ranges are still validated against the selected machine/RAM rules.
- `hot_reload` failed build/refusal changes no identity/memory/options; successful reload updates last build/symbols/start options/running identity and warns about breakpoints.
- `project_analyze` lastBuild summary includes buildId/prgSha256.

**Tests:**

- Build A then B, run A, `pal_ntsc_test`: executed PRG, memory default ranges, reported buildId all identical; warning identifies mismatch.
- `auto` with live verified session vs only last build; legacy/no-identity live session behavior explicit; `running`/`last_build`/`build_id` errors; `requireRunningMatch`.
- Overwrite `build/main.prg` or corrupt `builds/` artifact → refusal before VICE spawn.
- Labels changed with same PRG → distinct ID; identical build repeat → stable ID; canonical key ordering.
- `hot_reload` updates identity, failed reload unchanged; `snapshot_save/load` build mismatch/legacy manifest behavior.
- Registry/docs/manifest identity propagation tests.

---

### 5.3 One-command installation (`init`) and diagnostics (`doctor`)

**Prerequisite:** publish `commodore-studio-mcp` with `dist/` and bin shim (see §4.2/§7.3). Until published, document local/source invocation; do not claim `npx` works from an unpublished repo.

**Commands:**

```text
commodore-studio-mcp init [dir] [options]
commodore-studio-mcp doctor [options]
commodore-studio-mcp serve --project <dir> [options]
commodore-studio-mcp toolchain install
commodore-studio-mcp toolchain status
```

**`init` options:**

| Flag | Meaning |
|---|---|
| `--dir <dir>` / positional `[dir]` | Target directory (default `.`) |
| `--yes` / `-y` | Non-interactive; accept safe defaults; never prompt |
| `--machine <id>` | c64 default; supported profile ids where toolchain exists |
| `--entry <file>` | Existing entry override |
| `--toolchain auto\|path\|download` | Dependency strategy (default `auto`) |
| `--client opencode\|claude\|codex\|none` | Print config snippet; default `none` unless requested |
| `--write-client-config <path?>` | Opt-in only: merge/write client config to an explicit client config path; refuse overwrite unless `--force`, back up existing file, never touch unrelated keys |
| `--no-install` | Detect only; skip downloads |
| `--force` | Overwrite generated scaffold/config only with explicit consent |
| `--smoke` | Build, start headless VICE, verify binary monitor `VICE_INFO`, stop, report timing |
| `--json` | Machine-readable plan/result |

**Behavior:**

1. Check Node `>=22.22.2`, OS/arch, writable cache/home, and only then network when a download is required. In non-TTY without `--yes`, fail with actionable message instead of hanging.
2. Inspect target: existing `commodore-studio.json` → validate/adopt without overwriting; existing entry (`main.asm`/`main.bas`) → detect toolchain/machine; empty dir → with `--yes`/confirmation write a minimal C64 `main.asm` and config; never overwrite existing user files without `--force`.
3. Resolve toolchain using existing precedence (`--toolchain`, env, cache, vendored, PATH); verify `x64sc` version >=3.6 (test/CI pin 3.9), `64tass`, `petcat` if BASIC, and ROM data (`ensureRomData`). Downloads use pinned checksums; unsupported platform → actionable guidance (no stack trace).
4. Write config atomically (`commodore-studio.json`) with `schemaVersion:1`, name, machine, toolchain, optional `testing` block; create `build/` only when building.
5. Optional `--smoke`: build, start temporary headless VICE, query `VICE_INFO`/binary monitor, stop child in `finally`; clean temp files.
6. Print exact next steps and MCP config: server command, `--project`, permissions (`--full` or scoped flags), client snippet. Client config files are never written by default.

**`doctor`:**

- Checks: Node/platform, package/server version consistency, VICE binary/version/binary-monitor/ROM/headless display, 64tass/petcat, config validity/entry/machine compatibility, artifact root writable/size/prunable, optional `--smoke` real VICE build+handshake+`cycle_count`, optional download connectivity with pinned checksum.
- Each check `{id, status:'ok'|'warn'|'fail', message, remediation, details}`; human summary and `--json` `{ok, version, platform, checks, timestamp}`; exit 0 for ok/warn, 1 for fail.
- Doctor never mutates project source; temp files only under cache/tmp and cleaned in `finally`.

**Tests:** CLI parser/schema, exit codes, temp-dir init/adopt/no-clobber/force, non-TTY behavior, JSON report, fake toolchain and real-VICE smoke, `npm pack`/clean-container smoke; no network in unit tests.

---

## 6. Phase 2–3 — v3.0 tools and workflows

The ten new tools raise the registry from **45 to 55** (assuming all land). All follow existing contracts: JSON object schema, description ≤200 chars, one serialized queue, JSON-serialisable output, one actionable sentence errors, SPDX headers, no new deps, tests gated appropriately. Every result includes `build: BuildIdentity` and `serverVersion` (or `requestedBuild` where no build applies).

### 6.0 Common execution and permission model

- **Session targets:** each tool states `target: 'isolated' | 'primary'` where applicable.
  - `isolated` (default for `gameplay_test`, `performance_regression`, `input_replay` play/verify): spawn fresh temporary headless VICE from the verified immutable build PRG (or a compatible snapshot), clean child in `finally`; primary session is never touched.
  - `primary` (explicit): operate on the live session; inputs/checkpoints/CPU state cleanup in `finally`; respect `resume` and existing stop handling.
  - `pal_ntsc_test` remains isolated (two sequential temps).
- **Permissions** (static advertisement + dynamic checks; errors use exact v2 flag wording):

| Tool | Static | Dynamic checks / notes |
|---|---|---|
| `gameplay_test` | `emulator-control` | Any `restore`/snapshot/memory-write step requires `emulator-write`; project report export requires `write`; reject unsupported ops before touching emulator |
| `frame_budget` | `emulator-control` | Primary/temp markers use temporary checkpoints; no write |
| `input_replay` | `read` | `record_start/record_stop/play/verify` require `emulator-control`; `delete` requires `write`; project export requires `write`; `list` read-only |
| `raster_heatmap` | `emulator-control` | Temporary line stops/checkpoints; optional report artifact writes are cache-only |
| `sprite_conflicts` | `emulator-control` | Sampling stops; collision-latch reads only when opted in and warned |
| `sid_analyzer` | `emulator-control` | `includeAudio:true` requires `emulator-write` (live snapshot dump/audio path); project audio export requires `write`; no `write` for register sampling |
| `visual_regression` | `read` | `compare` with live capture/advance requires `emulator-control`; baseline `approve`/`delete` requires `write`; project paths confined |
| `performance_regression` | `emulator-control` | Temp baseline/candidate sessions; `save_baseline`/`compare` control; `delete` requires `write`; project export `write` |
| `keyboard_matrix` | `emulator-control` | `down`/`up` persist until release; cleanup on error/session reset; capability gate |
| `test_report` | `read` | `exportPath`/project export requires `write`; artifact-root report writes are cache-only; no project mutation |

- Error messages must name the enabling flag exactly as v2 server does: `--project-write` (write), `--emulator-control or --agent` (control), `--full or --agent` (emulator-write). Dynamic checks happen after parse but before the protected action; batch/dynamic steps re-check each step. `--agent` never grants `write`/`--project-write`.
- **New artifact kinds:** `builds`, `replays`, `reports`, `benchmarks` in the artifact store alongside `snapshots`, `audio`, `frames`, `diffs`; atomic writes, confined paths, safe names, pruning policies below.
- **Batch:** new tools are **not** added to `BATCH_ALLOWLIST` automatically; review each for reentrancy/side effects. `gameplay_test` and `test_report` are never batch-allowed (composite/recording); only stateless measurement tools may be considered later. Keep allowlist exact and permission re-checks.
- **Inline images:** existing server cap remains; v3 tools explicitly cap (visual/heatmap/sprite ≤2, gameplay_test ≤4) and use `imagesOmitted` where controlled.

### 6.1 `gameplay_test` — deterministic gameplay scenarios

**Purpose:** declarative scenario runner that executes steps deterministically, records evidence and returns structured pass/fail. No LLM inside the server; agents author scenarios/fix them.

```ts
interface GameplayTestRequest {
  name?: string
  target?: 'isolated' | 'primary'   // default isolated
  source?: 'last_build' | 'running' | 'build_id' // default last_build for isolated
  snapshot?: string                 // cache name/permitted path; requires emulator-write
  scenario: ScenarioFile | string   // inline object or confined project/artifact path
  maxFrames?: number                // default 1200, max 3600
  stopOnFailure?: boolean           // default true
  resume?: boolean                  // primary only; default false
  includeImages?: 'none' | 'failures' | 'all' // default failures, max 4 inline
}
interface ScenarioFile {
  schemaVersion: 1
  name?: string
  steps: ScenarioStep[]
}
type ScenarioStep =
  | { op: 'waitFrames'; count: number }
  | { op: 'waitUntil'; condition: WaitCondition; timeoutFrames?: number }
  | { op: 'joystick'; port?: 1 | 2; action: 'set' | 'press' | 'release'; up?: boolean; down?: boolean; left?: boolean; right?: boolean; fire?: boolean; frames?: number }
  | { op: 'keyboard'; action: 'down' | 'up' | 'tap' | 'release'; keys: string[]; frames?: number } // requires keyboard_matrix capability
  | { op: 'capture'; name: string; region?: Region; includeImage?: boolean }
  | { op: 'assert'; assertion: Assertion; message?: string }
  | { op: 'assertUntil'; condition: WaitCondition; timeoutFrames?: number; message?: string }
  | { op: 'checkpoint'; name: string }
  | { op: 'restore'; name: string } // snapshot artifact/name; requires emulator-write
  | { op: 'measure'; kind: 'budget' | 'profile' | 'sid'; name: string; options?: Record<string, unknown> }
  | { op: 'endMeasure'; name: string }
  | { op: 'label'; text: string }
type Assertion =
  | { kind: 'memory'; ...MemoryAssertion }
  | { kind: 'register'; register: 'A' | 'X' | 'Y' | 'SP' | 'PC' | 'FL'; compare: 'eq' | 'ne'; value: number }
  | { kind: 'screenText'; contains?: string; regex?: string } // escaped/anchored; no ReDoS patterns
  | { kind: 'pixel'; x: number; y: number; color: number }
  | { kind: 'symbol'; symbol: string; compare: 'eq' | 'ne'; value: number }
```

**Execution rules:**

- Validate scenario structure/limits before starting anything (steps ≤1000, scenario file ≤1 MB, paths confined). Steps map to shared primitives (`control.joystick`, `frameAdvance`, `evaluateAssertions`, `control.screenshot`, `keyboard_matrix`, etc.), not recursive MCP tool calls; `gameplay_test`/`batch_execute`/`test_report` cannot be steps.
- `target:'isolated'` starts a fresh temp session from the verified immutable build PRG (or snapshot restored into temp VICE if supported and hash/machine verified); primary untouched. `source:'running'` with isolated target: use running build identity for cold start; stateful snapshot start requires snapshot path/identity.
- `target:'primary'` requires live session; cleanup leaves CPU stopped unless `resume:true`; never leaves joystick/keyboard held, checkpoints deleted, temporary restoration cleaned.
- `restore` inside a scenario uses snapshot restore and therefore requires `emulator-write`; check permission before executing the first step that needs it (or reject the scenario during preflight). Snapshot restore of a different build follows §5.2 rules.
- `maxFrames` and a wall-clock safety budget (e.g. 300 s) abort with actionable error; frame accounting from `TimingSnapshot`; no wall-clock pass/fail.
- Failures capture evidence automatically: failing step index/op/message, build, screenshot(s), registers, last 50 instructions if `chis` available, memory dump of declared/selected ranges, optional snapshot; evidence stored under `reports/` run folder; inline images limited to 4.
- Result: `{build, serverVersion, target, ok, scenario:{name, stepsTotal, stepsPassed, stepsFailed, skipped?}, framesAdvanced, hostDurationMs, evidence:{screenshots, diffs, traces, memoryDumps, replay?}, metrics?, failure?, warnings, reportPath?}`.
- `skipped` checks are explicit when a prerequisite (e.g. keyboard backend unavailable) was not run; never mark skipped as pass.

**Tests:** schema/limit/path tests; every op and ordering; fail-fast/continue; maxFrames/timeout; cleanup after errors; permission preflight (restore/write); isolated session leaves primary untouched; real VICE sample scenario (wait title, input, assert score/memory, capture, deliberate failure evidence); screenshot/memory evidence bounds; keyboard op gated when backend unavailable.

---

### 6.2 `frame_budget` — measure per-frame work against a budget

**Purpose:** report per-frame work cycles from a declared marker and compare against an explicit budget. Total per-frame bus cycles are geometry-fixed (PAL 19,656 / NTSC 17,095); CPU-available cycles are lower because VIC badlines/sprite DMA steal cycles. Do not present total geometry cycles as “CPU available” without saying so.

**Contract:**

```ts
type FrameBudgetMarker =
  | { kind: 'pc'; symbol?: string; address?: number } // exactly one of symbol/address
  | { kind: 'memoryWrite'; address: number; endAddress?: number; value?: number; mask?: number }

interface FrameBudgetRequest {
  frames?: number                 // default 120, 1..3600
  warmupFrames?: number           // default 2, 0..frames
  marker?: FrameBudgetMarker      // else project config testing.frameBudget.marker
  markerPolicy?: 'strict' | 'tolerant' // default strict
  budgetCycles?: number           // explicit budget; sets budgetModel:'explicit'
  reservedCycles?: number         // default 0; subtracted only in geometry model
  boundaryLine?: number           // default profile boundary (250)
  perFrame?: boolean              // default true; cap rows (e.g. 3600) with summary
  includeWorstTrace?: boolean     // default false
  target?: 'primary' | 'isolated' // default primary
  resume?: boolean                // primary only; default false
}
```

- Marker from config `testing.frameBudget` if request marker omitted; if neither, fail with guidance (never invent a marker).
- **Marker events:** use execution/memory-write checkpoints with conditions; count timestamps `{frame, rasterLine, rasterCycle, cycles}`.
- **Semantics (strict):** after warmup, every measured frame must contain exactly one marker event; the first post-warmup marker is the baseline; for each subsequent marker, `workCycles = currentMarker.cycles - previousMarker.cycles` attributed to the frame ending at the current marker. Missing marker, duplicate markers in a frame, or non-monotonic cycles → strict error; tolerant mode reports anomalies and excludes ambiguous intervals, clearly marked. No guessing.
- `budgetModel`: `'geometry'` = `cyclesPerLine * linesPerFrame - reservedCycles` (total bus cycles, warning that VIC DMA is not modeled); `'explicit'` = caller-provided `budgetCycles`. Report model, frameCycles, budgetCycles, reservedCycles. A future DMA-aware model must be explicit and tested.
- Result: `{build, framesRequested, framesMeasured, warmupFrames, markersFound, workCycles:{avg,min,max,peak}, budgetCycles, budgetModel, overrunFrames, overrunPercent, overrunCyclePercent, peakOverrunCycles, worstFrames:[...], markerResolution, warnings, position}`; definitions: `overrun = max(0, workCycles - budgetCycles)`, `overrunPercent = overrunFrames / framesMeasured * 100`.
- Cleanup checkpoints in `finally`; primary `resume` default false; isolated target temp session.
- Checkpoint overhead feasibility: prove one-marker-per-frame counting on real VICE within budget; test marker set before/after warmup.

**Tests:** arithmetic/warmup/marker policy/missing/duplicate/timeout/cleanup; fake clock and host; real VICE synthetic program marker once per frame below/above budget, PAL vs NTSC geometry; sample game marker configured via symbols; explicit budget/reserved; no-marker error.

---

### 6.3 `input_replay` — record and reproduce inputs

**Format (`replays/<id>.json`):**

```ts
interface InputReplay {
  schemaVersion: 1
  id: string
  name?: string
  createdAt: string
  serverVersion: string
  build: BuildIdentity
  machine: MachineId
  videoStandard: 'PAL' | 'NTSC'
  model?: string
  boundaryLine: number
  start: { kind: 'fresh' } | { kind: 'snapshot'; snapshot: string; snapshotSha256?: string; snapshotBuildId?: string }
  frames: number
  events: Array<{
    frame: number                // frame index relative to start, >=0, non-decreasing
    sequence: number             // stable tie-break within same frame
    type: 'joystick' | 'keyboard'
    port?: 1 | 2                 // joystick
    action: 'set' | 'press' | 'release'
    mask?: number                // logical joystick bits 0..4
    keys?: string[]              // keyboard_matrix keys
  }>
  checkpoints?: Array<{
    frame: number
    memory?: Array<{ start: number; end: number; sha256: string }>
    screenSha256?: string
    registers?: Record<string, number>
  }>
}
```

**Semantics:**

- Record inputs at exact frame boundaries from control primitives (`joystick`, `keyboardMatrix`, `frameAdvance`), not by sampling wall time. A `press` with frames N records press at current boundary and release at boundary+N; `set` persists until changed; `release` clears. Same-frame events preserve recorded `sequence`; on replay apply joystick then keyboard in `sequence` order, with deterministic tie-break documented.
- `record_start` requires a live verified run (build identity, boundary position); `record_stop` writes atomically under `replays/<id>.json` with name/ID collision handling. Auto-stop on session stop/build change/max frames/events; max 1,000,000 frames/events and 16 MB JSON (schema validation).
- `play`/`verify` default `target:'isolated'` fresh temp VICE from replay build; optional `target:'primary'` requires `emulator-control`. Replay from snapshot requires verified snapshot/machine/video standard and `emulator-write` for restore; snapshot build mismatch rules from §5.2.
- Replay normalizes held inputs at end/failure; cleanup in `finally`. `verify` compares recorded checkpoints at frame boundaries (memory SHA-256, screen SHA-256, registers); returns deterministic pass/fail with first mismatch + expected/actual.
- Build mismatch: default `play`/`verify` warns and reports `replay.build` vs `running/candidate build`; strict `verify` can refuse unless `force`/`allowDifferentBuild`. For regression replay on a new build, caller explicitly allows different build and the result records both identities. `force` never skips invalid JSON/limits.
- Keyboard events require `keyboard_matrix` capability; if unavailable, replay/record rejects keyboard events with capability error rather than silently dropping them. `joystick` remains fully supported.
- Tool actions: `record_start`, `record_stop`, `list`, `play`, `verify`, `delete` (`delete` requires `write`); return metadata/path/build; paths confined; no secrets.

**Tests:** pure timeline ordering/limits/validation; real VICE sample record move/fire replay twice equal hashes; snapshot-origin replay; build/memory mismatch detection; keyboard capability error; cleanup/permission/path tests.

---

### 6.4 `raster_heatmap` — CPU activity across raster lines

**Purpose:** show where in the raster frame work happens and peak lines, honestly labeling measurement resolution.

**Request:** `{frames?: 1..60 (default 4), stepLines?: 1..32 (default 8), lineRange?: {start,end}, sample?: 'chis'|'pc'|'auto', includeImage?: boolean, includeReport?: boolean, top?: 1..50, target?: 'primary'|'isolated' (default primary), resume?: boolean}`.

**Methods (spike-first):**

- VICE 3.9 has no binary `CPU_HISTORY`; text monitor `chis` history depth is limited (current `execution_trace` caps at 100 rows) and calling monitor commands halts CPU. A spike must measure: max `chis` depth, overhead, and whether per-line conditioned checkpoint stops (line L → re-arm to L+1) can sample `stepLines` resolution without missing lines or exceeding budget.
- `chis`: stop at sampled line boundaries, fetch instruction history since transfer, bucket executed instructions/cycles by raster line/PC; only claim cycle-accurate percentages when the history covers the interval; otherwise label incomplete.
- `pc`: at each sampled line stop, read raster/cycle/PC and attribute time between consecutive stops to the stop line/PC; count samples/symbols. Never call this cycle-accurate.
- Report `method: 'chis'|'pc'`, `resolutionLines`, `samplesPerLine`, `coverage`, warnings on missed/duplicated lines/overhead limits.
- Per-line `utilizationPercent`: clearly defined against measured cycles/budget (and method); for `pc` mode, use share of samples or measured interval cycles, not instruction-level claims.
- VIC DMA context: compute badline eligibility and sprite DMA estimate from VIC raster/register state; mark as estimate; coordinate formulas with `frame_budget`; do not claim exact CPU cycles without validating.
- Render deterministic PNG (x = lines/buckets, y = sample frame/utilization, color scale, labels); write under `reports/` when `includeReport`, return `{path,width,height,sha256}`; inline via `__mcpImages` with existing cap (≤2 inline images); result `{build, method, resolutionLines, frames, lineRange, lines:[{line, cyclesMeasured?, samples, utilizationPercent, topSymbols, badline, spriteDmaEstimate?}], peak, averageUtilizationPercent, image?, warnings}`.
- Permission `emulator-control`; temporary checkpoints deleted in `finally`; unsupported machine returns `{supported:false}`.

**Tests:** method honesty with no text monitor; synthetic IRQ/busy-loop program; line range/step bounds; image dimensions/determinism; timeout/cleanup; PAL/NTSC line counts; performance measurement for max 60×312.

---

### 6.5 `sprite_conflicts` — sprite allocation/multiplexing analysis

**Purpose:** find sprite overlaps, multiplexer hazards, stale pointers and collision anomalies across frames.

**Request:** `{frames?: 1..600 (default 60), sampleEveryLines?: 1..312 (default 16), sprites?: 0..7[], includeCollisions?: boolean (default false), resolvePixels?: boolean (default true), includeImage?: boolean, target?: 'primary'|'isolated' (default primary), resume?: boolean}`.

**Semantics:**

- Sample VIC-II state via existing `vicState`/`memoryRead` I/O helpers; resolve VIC bank using CIA2 `$dd00`/DDR `$dd02`, screen RAM, sprite pointers, `$d015` enable, `$d010` X high bits, `$d017`/`$d01d` expansion, `$d01b` priority; stated as sampled resolution (mid-line changes between samples are visible as register changes only at sample resolution).
- Sprite geometry: standard 24×21, expanded 48/42; bounding boxes; optional pixel masks from sprite data at VIC-visible addresses; detect overlap pairs, duplicate pointers/data blocks, pointer to non-VIC-visible memory, off-screen/wrap/edge issues, multiplexer detection (same hardware index changes X/Y/pointer across line samples while scanline ranges overlap; insufficient vertical separation).
- Collision latches `$d01e/$d01f` are read-to-clear on hardware and may affect the running program; only read when `includeCollisions:true`, document side effect, warn that sampling reads can consume latches; prefer VICE side-effect-free facility if verified, otherwise opt-in. Compare geometric collision predictions with observed latches with tolerance/resolution caveats; never claim no collision if sampling could miss.
- Cap stored conflicts (e.g. 1000) with total counts; deterministic ordering. Permission `emulator-control`; cleanup in `finally`; unsupported machines `{supported:false}`.
- Optional PNG rendering of sampled frames or overlap map under `reports/` (inline cap).

**Tests:** real VICE programs with overlapping sprites, mid-frame multiplexer, no sprites, collision latch case/opt-in behavior, pointer/edge cases; multi-frame aggregation/order/determinism; sampling warnings; unsupported machine; cleanup.

---

### 6.6 `sid_analyzer` — SID register activity analysis

**Purpose:** explain SID register-level activity over time: voice note/gate/waveform/frequency/pulse/filter/volume changes, retriggers, and likely interruptions, with explicit limits.

**Important hardware/VICE limit:** SID registers are write-only. `sid_state` reads the VICE I/O bank and reports last-written register values as exposed by VICE's monitor; it cannot read oscillator phase, envelope generator state or audio output. Do not claim envelope/oscillator observation from register reads. Short writes between samples can be missed; polling resolution must be reported. A write-watchpoint feasibility spike is required before claiming exact event capture.

**Request:** `{frames?: 1..1800 (default 300), sampleMode?: 'frame'|'line' (default frame; line requires feasibility bounds), sampleEvery?: number, voices?: 1|2|3|'all', detectInterruptions?: boolean, includeAudio?: boolean, seconds?: number, maxEvents?: number (default 5000), target?: 'primary'|'isolated' (default primary), resume?: boolean}`.

**Analysis:**

- Sample deterministic frame/line boundaries via frame stepping/checkpoints; decode using `decodeSidState` (existing SID helpers): frequency→Hz/note/cent offset, pulse, waveform, ADSR register values, filter cutoff/resonance/mode, volume, model/clock from VICE resource.
- Report **register-level events**: gate rising/falling, frequency/waveform/pulse change, ADSR register change, filter/volume change; "retrigger while gate held", "waveform/frequency change during held gate", "unexpected gate-off", voice silent (waveform off/volume 0/filter closed) as *observed-at-sample* events with sample frame/resolution; recover approximate note lengths in frames/emulated seconds from transitions, not true envelope timeline. If `includeAudio:true`, use existing temporary WAV pipeline (`sid_audio_record`) to analyze actual PCM peak/RMS; requires dynamic `emulator-write` for live snapshot dump and project path export write; temp cleanup. This is the only way to report amplitude/envelope approximations; label them audio-derived, not register-derived.
- Output: `{build, serverVersion, machine, videoStandard, model, clockHz, frames, sampleMode, sampleEvery, sampleIntervalSeconds, measurementMethod, voices:{1..3:{noteEvents, activeFrames, activePercent, interruptions, ...}}, filter, volume, interruptions[], audio?:{path,sampleRate,channels,peak,rms,analysis}, warnings}`; cap events, report truncation.
- Permission static `emulator-control`; dynamic `emulator-write` for `includeAudio`; unsupported machines `{supported:false}`; cleanup checkpoints/children.

**Tests:** real VICE synthetic SID program (note on/off, frequency, waveform, gate retrigger, filter, volume fade); sample-resolution warnings; Space Invaders/sample music smoke with honest limitations; unsupported machines; optional audio path/permission/cleanup; no false envelope claims.

---

### 6.7 `visual_regression` — approved visual baselines

**Baseline layout:** project `tests/visual/<name>.png` + `<name>.json` manifest:

```json
{
  "schemaVersion": 1,
  "name": "title",
  "png": "title.png",
  "sha256": "…",
  "width": 320,
  "height": 200,
  "region": { "x": 0, "y": 0, "width": 320, "height": 200 },
  "machine": "c64",
  "videoStandard": "PAL",
  "createdWithBuild": { "buildId": "…", "prgSha256": "…" },
  "tolerance": { "channelDelta": 0, "maxChangedPixels": 0, "maxPercent": 0 },
  "masks": [{ "x": 0, "y": 0, "width": 8, "height": 8 }],
  "approvedAt": "2026-…",
  "approvedBy": "local"
}
```

- `createdWithBuild` is provenance only; comparisons run current build vs baseline PNG and report both identities. Optional `requireSameBuild` compares `createdWithBuild` if set. Do not pin old builds for visual baselines.
- Manifest validation: relative confined PNG path, SHA-256, dimensions/region, machine/video-standard match (force override warns), masks inside region; no symlink/path traversal; region capture via existing `captureRegion`/`diffPng` semantics.
- Tolerance: changed pixel = max RGB channel delta > `channelDelta` (match `diffPng`), apply masks, thresholds `maxChangedPixels` and `maxPercent` (pass if both within limits); report changedPixels/percent/bbox/rows, pass, thresholds, baseline/current identities, diff artifact path; write diff under `diffs/`, inline ≤2 images; compare never modifies baselines.
- Actions:
  - `compare` (default): optional deterministic `after:{frames?,align?}` advance/align and live capture on primary (requires `emulator-control`), or compare existing screenshot artifact if added later; static `read`; no write.
  - `approve`: requires `write`; captures current screen after optional deterministic timing; writes PNG+manifest atomically into `tests/visual/`; refuses overwrite without `force`; path confined; records build/machine/standard.
  - `list` read; `delete` requires `write`, refuses missing, confined.
- Permission errors use exact flags; `approve`/`delete` do not alter source/game files.
- Tests: diff/mask/tolerance/bbox; manifest tamper/SHA mismatch/dimensions/path traversal/symlink; approve no-clobber/force/atomic; machine/standard mismatch; permissions; real VICE sample capture/approve/compare identical→pass, changed frame→fail with diff; repeated captures deterministic.

---

### 6.8 `performance_regression` — compare deterministic performance between builds

**Purpose:** compare emulated workload metrics between a pinned baseline build and a candidate build; never compare host wall time.

**Workload and start state:**

- Builds run from verified immutable PRGs in fresh temporary headless VICE sessions (primary untouched). Baseline artifacts are pinned/copied when `save_baseline` runs (e.g. `benchmarks/<name>.json` + `benchmarks/<name>-<buildId>.prg`, or a build-store pin verified by hash) so pruning cannot destroy the baseline.
- Workload is one of:
  1. `replay` (InputReplay) or `scenario` starting from fresh boot of each selected build's PRG (no cross-build snapshot);
  2. deterministic fresh-boot frames + configured `testing.frameBudget` marker;
  3. explicit `frames` with optional per-frame marker/profile (marker required for frameBudget metrics; profile optional if text monitor available).
- **Do not** play a replay/scenario that restores a snapshot built from baseline bytes against a candidate build; if snapshot origin is supported later, it must be state-only and explicitly validated, otherwise reject with guidance to use fresh boot.
- Same machine, model, video standard, VICE version, boundary line and warmup for baseline and candidate. Different VICE version/toolchain is reported and may warn/refuse comparison unless explicitly allowed (deterministic cycles can differ across emulator versions).
- Metrics: frame budget avg/peak work cycles, overrun frames/cycles, total emulated cycles; `cpu_profile` aggregate (and bounded per-frame rows) when text monitor available; optional heatmap peak / SID metrics. If a metric is unavailable, mark `unavailable` with warning, never substitute 0.

**Request:**

```ts
performance_regression({
  action?: 'compare' | 'save_baseline' | 'list' | 'delete',
  name?: string,
  baseline?: string,                  // baseline name
  candidate?: 'last_build' | 'running' | 'build_id', // default last_build
  buildId?: string,
  scenario?: string,
  replay?: string,
  frames?: number,                    // default 120, 1..3600
  warmupFrames?: number,              // default 2
  videoStandard?: 'PAL' | 'NTSC',     // default machine/profile standard
  metrics?: Array<'frameBudget' | 'profile' | 'overruns' | 'heatmapPeak' | 'sid'>,
  thresholds?: {
    frameBudgetRegressionPercent?: number, // default 5 when metrics include frameBudget
    totalCyclesRegressionPercent?: number, // default 5
    routineRegressionPercent?: Record<string, number>,
    maxOverrunFramesDelta?: number         // default 0
  },
  allowViceVersionMismatch?: boolean, // default false (warn/refuse)
  includeReport?: boolean,
  exportPath?: string                 // project export requires write
})
```

- Result: `{build, serverVersion, baseline:{identity, artifactRef, metrics, viceVersion}, candidate:{identity, metrics, viceVersion}, ok, regressions:[{metric, baseline, candidate, delta, percent, threshold, severity:'warn'|'fail'}], metrics, warnings, reportPath?}`. Define `ok=false` when a threshold is exceeded; if thresholds omitted use documented defaults above (explicitly stated in output). Percent delta = `(candidate - baseline)/baseline*100`; baseline 0 uses absolute delta with note.
- Baseline store includes build identity + pinned PRG hash, machine/model/standard, VICE version, workload definition hash (scenario/replay/frames/marker), metrics, thresholds, createdAt; `save_baseline` requires baseline build immutable copy and records it; `delete` requires `write`; `list` read? Tool static emulator-control; list action could be dynamic read but keep simple/documented.
- Missing baseline artifact/hash mismatch → actionable error; never run candidate as baseline.

**Tests:** threshold math/defaults/ok/warnings/missing metrics; real VICE build A vs B with deliberate busy loop (deterministic regression); identical builds equal; mutated `build/main.prg` doesn't affect baseline; dominated/pruned store behavior; replay/scenario workload; VICE version mismatch policy; cleanup temp children; primary untouched.

---

### 6.9 `keyboard_matrix` — raw matrix-key input (spike-first)

**Problem:** `type_text` feeds the KERNAL keyboard buffer; matrix-scanning games/demos ignore it. This tool must drive the CIA1 keyboard matrix (or return an explicit capability error).

**Mandatory feasibility spike (before implementation):**

1. Probe VICE 3.9 binary monitor commands/resources (`KEYBOARD_FEED` 0x72, `RESOURCE_*`, joyport devices, etc.) and experimentally test whether any public API drives matrix rows/columns (not just KERNAL buffer).
2. If absent, evaluate a maintained VICE extension/patch exposing matrix injection behind an adapter, or another verified injection mechanism. Do not map matrix scanning to joyport key emulation unless the program's matrix scan actually observes it.
3. Write a spike report with VICE version, exact probes, observed `$dc00/$dc01` behavior; if no supported path exists, return `{supported:false, reason}` (and document no matrix tool in that release) rather than faking success.

**Proposed contract if backend exists:** `keyboard_matrix({action:'down'|'up'|'tap'|'release', keys:string[], frames?:1..600, keymap?:'c64'|'c128', target?:'primary'|'isolated', resume?:boolean})`.
- C64/C128 8×8 active-low matrix map; named keys (letters/digits, SHIFT, C=, CTRL, RETURN, SPACE, F1–F8, cursor, etc.), optional row/column coordinates; verify key map against test programs.
- `tap`/`press` holds for exact frame boundaries then releases in `finally`; `down`/`up` persist until `release`; session stop/reset/snapshot_load/emulator change clears/reconciles tracked keys (like joystick device state) to avoid stuck keys. Error paths neutralise.
- Return `{build, keys, matrixState, held, position, backend}`; permission `emulator-control`; unsupported/capability errors explicit. `type_text` unchanged.

**Tests:** real VICE C64 program polling rows/columns verifies every key/multi-key/release/cleanup, C128 only if backend/matrix verified; error paths; capability response; fake backend unit tests; no stuck keys after snapshot/reset/stop.

---

### 6.10 `test_report` — HTML + JSON evidence reports

**Purpose:** collect deterministic test results/evidence into a self-contained HTML report and stable JSON manifest.

**Session run model:**

- `action:'start'` creates `runId` in session state and begins collecting results from result-producing tools (`assert_memory`, `pal_ntsc_test`, `screenshot_sequence`, `screen_diff`, `gameplay_test`, `frame_budget`, `visual_regression`, `performance_regression`, `input_replay` verify, `batch_execute` child results where applicable). Avoid recording `test_report` itself; no recursion/double-counting of batch child tests (define one level).
- `finish` writes report artifacts and clears active run; `abort` discards; `generate` accepts explicit `results` (schema-limited) without an active session; `list` lists stored reports. Active run is in-memory only; if server stops before finish, no partial report unless a future persistence option is added (document).
- `exportPath` project export requires `write`; artifact-root `reports/<runId>/report.html|report.json|assets/` is cache-only. `action:'finish'` always returns artifact paths; report retention configurable.

**Request:** `{action:'start'|'finish'|'generate'|'abort'|'list', name?, title?, results?: unknown[], includeImages?: boolean (default true), maxArtifactBytes?: number (default 25 MB, bounded), exportPath?}`.

**HTML/JSON requirements:**

- Self-contained HTML: inline CSS, data-URI images only within size budget, **no JavaScript**, no external fonts/scripts/images/network requests; CSP meta `default-src 'none'; img-src data:; style-src 'unsafe-inline'` (or stricter); escape every dynamic string (test names/messages/paths/symbols/warnings) against HTML injection; safe filenames; no path traversal; reject/skip `javascript:` links; external links only as escaped text or clearly allowed `https?` (prefer no links).
- Summary header: server version, build IDs/hashes, machine/standard, frames/cycles, PASS/FAIL/WARN counts, start/end timestamps; sections per test with metrics tables, image/diff panels, assertion details, replay/benchmark pointers, warnings/errors.
- JSON manifest stable `schemaVersion:1`: `{runId, title, createdAt, serverVersion, build, machine, videoStandard, results, summary, artifacts}`; result entries `{tool, timestamp, build, ok, summary, warnings, evidenceRefs}`; build may be a list/primary + per-result identities.
- Size budget: embed images only while under `maxArtifactBytes`; otherwise reference artifact paths and add warning/omission flag; never truncate HTML mid-document. Missing/corrupt evidence references degrade with explicit warning, not crash.
- `reports/` pruning keeps latest N by count/age; never deletes baselines/replays/benchmarks/builds referenced by pins.

**Tests:** HTML escaping/XSS vectors; self-contained/CSP checks; no external asset refs; image budget/truncation/reference fallback; JSON schema; corrupt evidence; permission/path confinement/export; active-run record/finish/abort/generate; deterministic ordering; sample report from real-VICE scenario.

---

## 7. Automated game-testing workflow

The quality report is **composed** from deterministic tools; the server never invents game rules or plays with an LLM internally. Agents author scenarios/assertions and use evidence.

| Layer | Tools | Output |
|---|---|---|
| Execution | `build`/`run`/`start`, `frame_advance`, `snapshot_save/load`, `gameplay_test` | Deterministic frames, inputs, snapshots, assertions |
| Input/time | `joystick_input`, `keyboard_matrix`, `input_replay`, `wait_for_condition` | Reproducible sessions/scenarios |
| Measurements | `frame_budget`, `cpu_profile`, `raster_heatmap`, `sid_analyzer`, `sprite_conflicts`, `pal_ntsc_test` modes | CPU/frame/SID/sprite/timing metrics |
| Visual | `screenshot`, `capture_region`, `screen_diff`, `visual_regression` | Approved baselines/diffs |
| Comparison | `performance_regression`, `pal_ntsc_test` | Baseline/candidate deltas |
| Reporting | `test_report` | HTML + JSON evidence bundle |

### Example Space Invaders/sample workflow

1. Back-port/verify baseline; `build` → `build.buildId`/`prgSha256`.
2. Configure `testing.gameTick` and `testing.frameBudget` markers in project config (or scenario) using symbols from `symbol_lookup`; use `auto`/last_build consistently.
3. Run `gameplay_test` scenarios in isolated temp VICE: wait title, fire, move, shoot, verify wave/score/lives via project symbols/assertions; capture evidence; deliberate failure test.
4. Record a gameplay session with `input_replay` on the primary (or replay from a scenario), then replay/verify against builds.
5. Measure `frame_budget` (PAL/NTSC), `pal_ntsc_test` with `equal_time`/`equal_game_ticks`, `cpu_profile`, `raster_heatmap`, `sprite_conflicts`, `sid_analyzer`.
6. Compare visual baselines, save/compare performance baseline; finish `test_report` HTML/JSON.
7. Agent loop: explore via frame stepping, inspect memory/screens, turn a found bug into a replay + scenario + regression; deterministic tests use frames/replays, not wall-clock “20 minutes”. Unconfigured game checks are reported `skipped`, never `pass`.

Example quality JSON (use real fields; do not put a fake server version):

```json
{
  "serverVersion": "3.0.0",
  "buildId": "sha256:…",
  "prgSha256": "…",
  "framesTested": 60000,
  "checks": [
    { "name": "player_movement", "status": "pass" },
    { "name": "projectile_collision", "status": "pass" },
    { "name": "shield_destruction", "status": "pass" },
    { "name": "enemy_diving", "status": "skipped", "reason": "scenario assertion not configured" },
    { "name": "sprite_corruption", "status": "pass" },
    { "name": "sid_playback", "status": "pass" },
    { "name": "pal_timing", "status": "pass" },
    { "name": "ntsc_timing", "status": "warning", "reason": "one frame budget overrun" }
  ],
  "cpu": { "peakPercent": 94.2, "frameOverruns": 3 },
  "memory": { "corruption": "none_detected" },
  "evidence": { "reportHtml": "reports/<runId>/report.html", "replays": ["replays/<id>.json"] }
}
```

---

## 8. GitHub presentation, CI and release

### 8.1 README structure

1. Hero: short actual emulator clip/GIF (≤4 MB or linked clip) generated from the sample game; one-sentence description (`# commodore-mcp`, “A headless Model Context Protocol server for Commodore.”); `npx` quick start only if published.
2. Badges: CI, real-VICE CI, npm version (from `VERSION`), Node requirement, license.
3. What it does: 45→55 tools, deterministic timing, build-identified evidence, supported machines/limits.
4. Quick start: `init` → `doctor` → client config snippet → first program; source/dev alternative until npm publish.
5. Gallery: actual 320×200 frames upscaled nearest-neighbor, captions with generating tool calls; manifest/build hash.
6. Architecture diagram: Mermaid (with checked-in SVG fallback) `client ↔ stdio JSON-RPC ↔ registry/session ↔ control/artifacts ↔ VICE/64tass/core`.
7. Sample project/tests: `examples/`, deterministic scenario/replay/baselines, generated `test_report` artifact.
8. Published verification: real-VICE matrix (OS/Node/VICE versions, test counts, duration, run URL/artifacts); no hardcoded test counts unless generated/checked.
9. Docs links: MANUAL.md, tool reference, limitations/trust model; development/extraction note.

### 8.2 Assets and honesty rules

| Asset | Spec | Production |
|---|---|---|
| Hero animation | ≤4 MB GIF/APNG/WebM or linked clip; real gameplay | Script using `screenshot_sequence`/`capture_region`; commit asset + manifest/build hash |
| Screenshots | 320×200 PNG upscaled 2× nearest; real frames | Generated from real VICE via tools; never edited |
| 90-second video | Scripted init/build/run/debug/gameplay test/report; captions | Recorded against released package/sample; link in release/README |
| Diagram | Mermaid + SVG fallback | Checked in `docs/assets`; tool count synced by docs tests |
| Sample game | Small original 64tass C64 game with config, scenario, replay, baselines, README | `examples/`; license/attribution verified; do not ship an unlicensed Space Invaders clone; tests run in CI |
| Results | Real `REQUIRE_VICE=1 npm run verify` + report | CI artifacts/summary linked from README; generated badge/result doc |

### 8.3 CI and release

- Update CI template in `scripts/extract-mcp.mjs` and standalone generated workflow; parity gate keeps them in sync.
- Existing unit `verify` job stays fast on Ubuntu; optionally unit matrix on macOS/Windows.
- Add **real-VICE Linux job**: install pinned VICE 3.9 and 64tass (toolchain release/cache with checksum; verify license notices), run `REQUIRE_VICE=1 npm run verify`, run sample scenarios/report, upload test output/JUnit/JSON/HTML/screenshots; Linux only until real-VICE archives exist elsewhere. Serialize real-VICE tests via `withViceLock`; configure timeouts for VICE lock budget; no network in unit tests.
- Release workflow: `version:check`, typecheck/lint/tests, `npm pack --dry-run`, build, provenance publish, tag `vX.Y.Z` matching `VERSION`, GitHub release; clean-container smoke (`init --yes`, `doctor --smoke`, build/run sample) where feasible.
- NPM name availability check; scoped fallback documented if unavailable. Do not promise `npx` before publication.

---

## 9. Architecture, artifacts and cross-cutting changes

### 9.1 Modules (standalone paths; monorepo equivalents)

| Area | Files (proposed) |
|---|---|
| Version/parity | `VERSION`, `scripts/sync-version.mjs`, generated `src/mcp/version.ts`; monorepo `src/mcp/MCP_VERSION`, extractor template + parity script |
| Build identity | `src/core/shared/types.ts` (`BuildIdentity`), `src/core/main/build/identity.ts`, `orchestrator.ts`, `src/core/main/vice/artifacts.ts` (`builds` kind), `session.ts`, `control.ts`, `src/mcp/tools/build.ts`, `emulator.ts`, `reload.ts`, snapshot/audio/capture manifest writers |
| PAL/NTSC | `src/core/main/vice/palNtsc.ts`, `src/mcp/tools/palNtsc.ts`, project config `testing` schema |
| CLI/onboarding | `src/mcp/cli.ts`, `main.ts`, new `init.ts`/`doctor.ts` or core onboarding modules |
| v3 tools | New core modules `{gameplay,frameBudget,replay,rasterHeatmap,spriteConflicts,sidAnalyzer,visualRegression,performanceRegression,keyboardMatrix,testReport}.ts` + `src/mcp/tools/*.ts` + tests; registry 55 |
| Keyboard spike | Probe/adapter isolated behind capability check; no unverified backend claims |
| Packaging | `scripts/extract-mcp.mjs` allowlist/templates/version injection; docs/manual updates; GitHub templates |

### 9.2 Artifact layout and retention

```text
<artifact-root>/
  snapshots/   existing (.vsf/.json; manifests gain build identity)
  audio/       existing (.wav/.json)
  frames/      existing (pruned)
  diffs/       existing (pruned)
  builds/      <buildId>/{main.prg,labels.json,manifest.json} (immutable, verify hashes)
  replays/     <replayId>.json
  reports/     <runId>/{report.html,report.json,assets/}
  benchmarks/  <name>.json + pinned baseline PRG artifact
<project>/
  tests/visual/{name.png,name.json}       (baselines; write permission)
  tests/scenarios/*.json                  (optional, read-confined)
```

- Atomic temp+rename writes, mode 0600 where sensitive, no symlink/path escape; project exports require `write`; artifact cache writes allowed for read tools.
- Retention: `frames`/`diffs` existing pruning; `reports`/`replays`/`benchmarks` configurable by count/size; `builds` retained or pruned only when unreferenced by performance pins; visual baseline `createdWithBuild` is informational; missing referenced artifacts produce clear warnings/errors, never silent substitution.

### 9.3 Registry/docs/batch

- Registry tests update 45→55; descriptions ≤200 chars; JSON object schemas; exact permissions from §6.0; docs tests parse manual tables and compare against registry; extractor/README/MANUAL version placeholders sync-checked.
- `batch_execute`: keep exact allowlist; new tools initially rejected; add only stateless measurement/read tools after explicit review; never `gameplay_test`, `test_report`, or recursive tools; per-step permission checks remain.
- `project_analyze` and all manifests/docs include build identity where relevant; legacy manifests without identity handled with explicit warnings.

---

## 10. Test, quality and verification strategy

1. **Unit/fake tests** for version sync, hashing/canonicalization, mode math, tick contract, budget arithmetic, replay timeline, visual/tolerance manifests, report escaping, path confinement, permission checks, init/doctor plans.
2. **Fake-host orchestration tests** for tool lifecycle, cleanup, errors, limits, primary-session isolation, checkpoint deletion, image caps, batch rules.
3. **Real-VICE integration tests** with existing `requireViceWhenDemanded()`/`hasWorkingVice()` and `withViceLock`; `REQUIRE_VICE=1` makes unavailable VICE a hard failure. Avoid parallel heavy VICE runs; use documented lock/timeout budget.
4. **Sample test suite** under `examples/` with deterministic scenario, replay, visual baselines, benchmark, and generated report; run in real-VICE CI.
5. **Protocol/packaging/parity** tests: 55 tools, version sync, extractor parity against standalone, standalone build/test, README/MANUAL sync, `npm pack`.
6. **CI gates:** unit verify, real-VICE verify, parity/version/docs checks, standalone extraction compile/test, artifacts. No network in unit tests; real-VICE uses local pinned VICE.
7. **Platforms/machines:** C64 first-class; C128 where shared VIC-II/SID features exist; VIC-20/PET/Plus4 capability responses for unsupported tools; document untested platforms (macOS/Windows real VICE) honestly.
8. **Definition of done per task:** failing test first, implementation, targeted tests + typecheck + lint, real-VICE proof where claimed, full verify green, docs/manual updated, no new deps, no hidden deviations.

---

## 11. Risks and decisions

| Risk / decision | Impact | Handling |
|---|---|---|
| Standalone/monorepo drift | Next extraction reverts hotfixes | Back-port now; extraction-parity gate; document source of truth |
| Version source drift | Clients see wrong version; npm/tag mismatch | Canonical `src/mcp/MCP_VERSION`, generated outputs, `sync-version --check` in verify/release |
| `equal_time` rounding/caps | Different frame counts; long runs | Nearest rounding + residue; explicit max frame/seconds; per-standard budget and docs note total time |
| `equal_game_ticks` checkpoint cost/accuracy | Slow or missed ticks | Real-VICE spike first; checkpoint counting with exact contract; no silent sampling; maxFrames/error |
| Build store pruning/references | Missing baseline/replay evidence | Pins/copies for performance baselines; informational build for visual; explicit missing-artifact errors |
| `run()`/reset start behavior | Existing standalone fix could regress | Back-port + regression tests in monorepo/extracted repo |
| Test tools disturbing primary | Nondeterminism/user disruption | Isolated temp target default for gameplay/performance/replay; explicit primary only |
| `keyboard_matrix` VICE 3.9 feasibility | Feature may be impossible via public API | Spike first; capability error if unsupported; adapter if verified; never fake success |
| `raster_heatmap` `chis` depth/overhead | Misleading accuracy/performance | Method/resolution/coverage reported; spike bounds; PC sampled mode honest; cap frames/lines |
| `sprite_conflicts` sampling/collision latches | False clean result; latch side effects | Report resolution; opt-in latch reads with warning; pixel-mask resolution; conflicts cap |
| `sid_analyzer` write-only SID | Cannot observe envelope/oscillator or short writes | Register-latch analysis only; sample resolution warnings; optional audio analysis for PCM; write-watch spike later |
| `performance_regression` determinism | Host/VICE differences | Emulated cycles only; same VICE version check; pinned baseline PRG; fresh-boot workload; explicit thresholds |
| `gameplay_test` scenario safety/recursion | Permission escalation, emulator corruption | Strict schema/step allowlist; preflight permissions; no recursive tool calls; cleanup; isolated default; size limits |
| Report size/XSS | Security/bloat | No JS, CSP, escape all strings, data-URI cap, reference fallback, path confinement |
| npm publication/name | `npx` unavailable or name taken | Check name; `prepack`; scoped fallback; test `npm pack`; document source invocation |
| Real-VICE CI platform | Windows/macOS archives absent; CI time | Pin VICE 3.9/64tass on Linux first; matrix only supported platforms; cache; timeouts |
| Sample game licensing | Legal/IP risk | Original or licensed sample; no unlicensed clone; attribution |
| Scope/complexity of 10 tools | Timeline/spec drift | Phase 2/3 split; spike gates; each tool independently tested/shielded; defer extras not in contract |

---

## 12. Suggested issue breakdown

**Phase 0 — reconciliation/version repair**
- [ ] Back-port standalone README heading and `run()` fixes to monorepo; add extraction-parity job to match standalone tracked files.
- [ ] Add canonical `src/mcp/MCP_VERSION` + extractor emission + `sync-version.mjs --write/--check`; repair package/lock/version.ts/README/MANUAL/serverInfo/CLI to `3.0.0`; tests for drift.
- [ ] npm publish readiness: `prepack`, `npm pack --dry-run`, name check/fallback, version/tag release checks.

**Phase 1 — v2.1**
- [ ] Build identity model/canonical hashing + immutable `builds/` store + session running identity + hot-reload/snapshot/build/run propagation + wrong-build guard.
- [ ] `pal_ntsc_test` `auto`/`running`/`last_build`/`build_id` resolution + hash verification + `primaryBuild` warning/refusal.
- [ ] `pal_ntsc_test` `equal_frames`/`equal_time`/`equal_game_ticks` contracts, caps, math, real-VICE proof; project `testing.gameTick` schema.
- [ ] `init` and `doctor` commands, config print/no-clobber/force, smoke, JSON, docs/tests.
- [ ] Phase 1 real-VICE regression suite + full verify + standalone extraction parity.

**Phase 2 — v3 foundation tools**
- [ ] `input_replay` format/record/play/verify/delete + keyboard capability gating + artifacts/tests.
- [ ] `frame_budget` marker/budget contract + real VICE proof.
- [ ] `raster_heatmap` `chis`/line-stop spike bounds + PNG/JSON + tests.
- [ ] `sprite_conflicts` sampling/geometry/multiplexer/collision opt-in + tests.
- [ ] `sid_analyzer` register-latch analysis + optional audio + tests.
- [ ] `keyboard_matrix` VICE 3.9 feasibility spike → implementation or documented capability gate.
- [ ] Visual baseline groundwork + `performance_regression` baseline store groundwork if not split into Phase 3.
- [ ] Registry/docs/permissions update for Phase 2 tools; batch policy review; full verify.

**Phase 3 — v3.0 complete surface/presentation**
- [ ] `gameplay_test` scenario runner/evidence/isolation + `visual_regression` compare/approve/delete.
- [ ] `performance_regression` complete metrics/thresholds/pinned baseline comparison.
- [ ] `test_report` session collector + safe HTML/JSON + CI artifacts.
- [ ] Registry 55 tools, MANUAL/README/docs/tests/permissions/batch policy final; version `3.0.0`.
- [ ] `examples/` original sample game + deterministic scenario/replay/visual baselines/benchmark/report.
- [ ] README hero/demo/screenshots/Mermaid/published real-VICE results; CI real-VICE job + npm release workflow.
- [ ] Full `REQUIRE_VICE=1 npm run verify`, extraction parity/build/test, tag `v3.0.0`.

---

*This revised roadmap is a proposal; API names, limits and schemas should be finalized with TDD and real-VICE verification. Game-specific assertions, tick and budget markers require explicit project symbols/configuration; unspecified checks are reported skipped/unsupported, never passed.*
