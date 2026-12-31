<!-- SPDX-License-Identifier: GPL-3.0-or-later -->

# V4A `snapshot_fork` worker-risk spike

Date: 2026-12-31. Host: Linux x64 with system VICE 3.9 (`x64sc (VICE 3.9)`).
This spike records the bounded real-VICE worker-risk evidence for addendum V4A
before Task 38's final v4 gate. No production code was changed: the test helper
in `src/main/vice/snapshotFork.risk.test.ts` consumes the existing Task 10/20/7
primitives directly (`spawnVice`, `prepareSnapshot`, `restorePreparedSnapshot`,
`copyVerifiedSnapshotForWorkers`, `applyTrialInput`, `compareWorkerState`,
`releaseAllInputs`, `createReportProgressWriter`, internal checkpoint ownership
and worker cleanup) under `withViceLock`/`requireViceWhenDemanded`.

## Fixture provenance and licensing

- Fixture source: `tests/fixtures/v4/snapshot-fork-risk.asm`
  (`SPDX-License-Identifier: GPL-3.0-or-later`).
- Compiled fixture: `tests/fixtures/v4/snapshot-fork-risk.prg`, **96 bytes**,
  SHA-256 `ee5110bcc9768c0737efb88ca6fb02d4fbc077afc84162f968d2b859631d6f15`;
  source SHA-256
  `664dfeb4ed88368b9f6942d20545658b9f66f32f0d3e605e4c4a733c55122ceb`.
- Build command: `64tass -a -q -o snapshot-fork-risk.prg snapshot-fork-risk.asm`
  (run from `tests/fixtures/v4/`).
- **Original, portable, no PAC-MAN**: the program was written for this spike;
  it embeds a BASIC `10 SYS 2064` stub at `$0801`, entry `$0810`, initializes
  the 16-bit `$C000/$C001` frame tick, enables one SID saw voice (`$D400-$D406`),
  samples CIA joystick ports into `$C010/$C011` once per frame, and waits on
  raster line `$FA`.
- Machine-readable evidence/verdict structure:
  `tests/fixtures/v4/snapshot-fork-risk.json` (schemaVersion 1; `fixture`,
  `workerReuse`, `inputIsolation`, `checkpointLifecycle`, `cleanup`,
  `partialReport`, `longScaling`, `goNoGo`) is suitable for Task 23/38
  consumption. Its production fallback label matches
  `HIDDEN_STATE_REUSE_FALLBACK_LABEL` and its hidden-state default matches
  `DEFAULT_HIDDEN_STATE_REUSE_DETERMINISTIC`.

## Bounded real-VICE risk test (Measured)

Command (four tests: one provenance test plus three bounded real-VICE tests;
**4 passed, 0 skipped**, duration **22.66 s**):

```text
REQUIRE_VICE=1 npx vitest run src/main/vice/snapshotFork.risk.test.ts --no-file-parallelism
```

Actual V4A bounds and coverage: the reuse/input/hidden-state test invokes
`runRiskTrial` six times (4/4/4/3/3/3 frames across four workers, including
two audio cases); the cancellation/timeout test runs a 16-frame trial per mode
(aborted after frame 1) plus one queued skipped trial; the worker-failure test
runs a 30-frame concurrent trial, a killed 5-frame trial (0 frames advanced),
and a 2-frame recycled trial. V4A has **no** SID trace or sprite sample cases
(V4B covers the 15-event SID trace and 60/40/20 sprite-mux sample cases).
These bounded tests create one 193 KB-class `.vsf` from the fixture after 5
frames at boundary line 250, prepare/copy it with `prepareSnapshot` and
`copyVerifiedSnapshotForWorkers`, and clean up in `finally`. None of the runs
created leftover `commodore-snapshot-` temp directories, live children or
listening ports beyond the test's own pre-run baseline.

### Fresh vs reused worker determinism — GO (Measured)

```text
reuseVsFresh:
  {"equal":true,"ramEqual":true,"registerDiffs":[]}
input:
  {"heldPorts":[2],"releasedAfterTrial":[],"heldJoy2":15,"idleJoy2":127}
checkpoints:
  {"ownershipEnforced":true,"clearedAcrossTrial":true,"generationAdvanced":true}
hiddenState:
  freshWav {"bytes":5632,"sha256":"2c0c9df3167cb89c56ae9bbe9f8f7a1851bc004ed17f8cdaeeddaf49dd2be645"}
  reuseWav {"bytes":5632,"sha256":"2c0c9df3167cb89c56ae9bbe9f8f7a1851bc004ed17f8cdaeeddaf49dd2be645"}
  state {"equal":true,"ramEqual":true,"registerDiffs":[]}
  deterministic: true
```

- A reused worker ran a warm trial with a held joystick event, restored the
  prepared snapshot again through `restorePreparedSnapshot`, then ran 4 clean
  frames. Its full 64 KiB RAM and FL-bit-5-masked CPU registers matched a fresh
  worker running the same clean trial via `compareWorkerState` (`ramEqual:true`,
  `registerDiffs:[]`, `equal:true`).
- **Input isolation:** `applyTrialInput` applied joystick port 2 fire
  (`mask 0x10`) at frame 0. `heldJoystickPortsInUse()` reported `[2]` during the
  trial, the fixture sampled the active-low fire bit clear at `$C010`
  (`heldJoy2:15`), and the trial cleanup/release path cleared the held port
  (`releasedAfterTrial:[]`). The next reused trial restored the snapshot, sampled
  the idle fire bit set (`idleJoy2:127`), and matched the fresh worker state — no
  held-input leak between trials.
- **Checkpoint ownership/registry:** a `frame`-owned non-rearmable internal
  checkpoint could not be deleted by owner `replay` (rejected while remaining
  registered); `restorePreparedSnapshot` cleared it before `UNDUMP`, advanced
  `session.stateGeneration`, and left internal, breakpoint and watchpoint lists
  empty at the next trial boundary.
- **Hidden SID/audio snapshot state:** with the fixture's SID saw voice active,
  a fresh 3-frame WAV restore produced **5,632 data bytes** SHA-256
  `2c0c9df3167cb89c56ae9bbe9f8f7a1851bc004ed17f8cdaeeddaf49dd2be645`. A reused
  worker that `UNDUMP`ed and ran 3+3 frames produced the same final 5,632-byte
  segment SHA-256 and identical final RAM/registers (VICE 3.9's WAV output
  retains the last segment after `UNDUMP`, as also observed in the Task 3
  `snapshot-probe.json` spike). Verdict
  `hiddenStateReuseDeterministic: true`; **GO** for reuse on this fixture. If
  any future fixture fails this comparison, `snapshot_fork` routes it to fresh
  workers with the exact fallback label
  `uses fresh workers for gone/hidden cases` (§6.3.1).

### Forced cancellation and timeout — GO (Measured)

Both cases ran a real worker with one running trial (`JOY_FIRE_EVENTS`,
16 frames) and one queued trial, then forced the stop:

```text
[v4a-snapshot-fork-risk cancelled] trialStatus=cancelled framesAdvanced=1
  reportStatus=cancelled progressStatus=cancelled
  summary={"total":2,"completed":0,"passed":0,"failed":0,"skipped":1,"timeout":0,"cancelled":1}
[v4a-snapshot-fork-risk timeout] trialStatus=timeout framesAdvanced=1
  reportStatus=timeout progressStatus=timeout
  summary={"total":2,"completed":0,"passed":0,"failed":0,"skipped":1,"timeout":1,"cancelled":0}
```

- Cancellation (AbortController during the running trial) and wall-deadline
  timeout both stopped the worker (`state:'idle'`, `childPid` undefined), cleared
  held joystick input, exited every spawned child, closed every monitor port,
  removed the temp `HOME`, worker workspace, prepared snapshot temp copy and
  worker snapshot copy, and left no new `commodore-snapshot-` temp directories.
- **Partial report/progress via Task 20 `createReportProgressWriter`:**
  `progress.jsonl` contained a `running` line, then the final cancellation/
  timeout line; `progress.json` had the exact final status and counters
  (`skippedTrials:1`, `cancelledTrials`/`timeoutTrials` according to mode);
  `report.json` had `status`/`ok:false`, the preflight manifest summary and the
  matching partial payload with one cancelled/timeout trial and one skipped
  queued trial.

### Forced worker failure while another trial runs — GO (Measured)

```text
[v4a-snapshot-fork-risk worker-failure]
  killedTrial: status=failed needsRecycle=true
    error.kind=worker-error
    error.message="Worker error while running trial \"killed-trial\": VICE text monitor connection closed..."
  otherTrial: status=completed framesAdvanced=30
  recycledTrial: status=completed framesAdvanced=2
  aRunningAtKill: true
```

- Worker B's real `x64sc` child was sent `SIGKILL` while trial A was still
  running (asserted `aRunningAtKill:true`). Trial B failed actionably with its
  id and VICE connection error, the worker was stopped, and a replacement worker
  completed a 2-frame trial; trial A still completed all 30 frames.
- Every spawned child exited, every port closed, and no `commodore-snapshot-`
  temp directories were left behind.

## Limits and scope

- V4A bounded tests use tiny original C64 PRG programs and bounded trials
  (reuse/input/hidden 4/4/4/3/3/3 frames; cancellation/timeout 16-frame trials
  aborted after frame 1; worker failure 30/5/2 frames); they are not a
  full-game soak or hardware timing proof.
- The Task 23 `RUN_LONG_VICE_TESTS=1` 500-trial/5-frame smoke
  (`snapshotFork.integration.test.ts`) is **separate** from V4A bounded tests
  and never runs in the regular gate; V4A only observes its measured/projected
  labels and does not claim its numbers as V4A bounded results. Long 180k/1e6
  frame soaks and the 500-trial scaling are likewise nightly/manual only.
- VICE 3.9 WAV output after `UNDUMP` retains the last segment; the hidden-state
  comparison uses the final segment only as observed in the Task 3 spike.
- The 500-trial/500-frame duration is **projected only** (206.39 s); the
  direct 8x500-frame phase-0 probe measured 3.276 s. The Task 23 long smoke
  (8 workers x 500 trials x 5 frames) measured `wallMs 2856`, `hostMs 2901`
  only when that long test is enabled, not in V4A bounded tests.

## Task 23 long scaling smoke observation (separate from V4A, observed not duplicated)

The Task 23 integration test
`src/main/vice/snapshotFork.integration.test.ts` already contains the 500-trial
8-worker smoke gated by `RUN_LONG_VICE_TESTS=1` (8 workers x 500 trials x 5
frames). It is **not** part of the V4A bounded risk fixture and was not run in
the regular gate. Its recorded log
(`.superpowers/sdd/2026-12-29-commodore-mcp-v4/task-23-long-vice.log`, **5
passed** including the long test) labels the measurements explicitly:

```text
[snapshot-fork-long] {
  "measured":{"label":"measured","workers":8,"trials":500,"framesPerTrial":5,"wallMs":2856,"hostMs":2901},
  "projected":{"label":"projected","fixtureWorkers":8,"fixtureSeconds":206.39,
    "basis":"Projected only, not measured: ceil(500 trials / 8 workers) * measured 3.276 s = 63 * 3.276 s = 206.388 s -> 206.39 s; assumes each trial is 500 frames and linear scaling; the measured probe is 8 branches (one per worker), not 500 trials."}
}
```

**Task 23 long smoke measured (only with `RUN_LONG_VICE_TESTS=1`):** 8 workers
x 500 trials x 5 frames = `wallMs 2856`, `hostMs 2901`; this is not a V4A
bounded result. **Projected (not measured):** the fixture's 500-trial/500-frame
estimate `206.39 s` from the measured 8x500-frame probe. V4A keeps this long
run out of the regular gate and does not duplicate it;
`tests/fixtures/v4/snapshot-fork-risk.json` `longScaling` points to the
existing path and labels.

## GO / NO-GO / fallback

- **GO:** bounded real-VICE fixture (tiny original C64 PRG; actual bounds:
  4/4/4/3/3/3-frame reuse/audio invocations, 16-frame cancellation/timeout
  trials aborted after frame 1, and 30/5/2-frame worker-failure trials; no
  SID trace/sample cases in V4A); reuse-vs-fresh deterministic RAM and FL-bit-5-masked registers via
  `compareWorkerState`; hidden SID/audio snapshot reuse deterministic for this
  fixture; joystick input release/no held-input leak; checkpoint ownership
  enforced and registry/hooks cleared across restore/`UNDUMP` with generation
  advance; cancellation/timeout cleanup of workers, children, ports, temp
  `HOME`/workspace/prepared copies and partial report/progress accuracy via
  `createReportProgressWriter`; worker-exit failure actionability, recycling and
  no stray children/temp dirs; measured-vs-projected labels on the existing
  Task 23 500-trial long smoke (separate from V4A bounded tests).
- **NO-GO:** presenting the 500-trial projected duration as measured or running
  it in the regular gate; shipping reuse when fresh-vs-reuse RAM/masked registers
  or hidden SID/audio state differ; leaking held input, checkpoints,
  workers/children, ports, temp `HOME` or snapshot temp directories across
  trials/cancellation/failure.
- **Fallback:** `uses fresh workers for gone/hidden cases` — when hidden state
  reuse is not proven deterministic, route the case to fresh workers
  (`workerMode:'fresh'` remains available) and emit the warning per §6.3.1.
