<!-- SPDX-License-Identifier: GPL-3.0-or-later -->

# Debug walkthrough: catch a one-column movement bug with real VICE

This walkthrough starts from a built checkout (`npm run build`) and a local
Commodore toolchain. It uses the [Orbit Scoop](../examples/sample-game/README.md)
sample game: joystick port 2 moves the collector left/right on row 22, fire
starts/restarts a round, 8 catches win and 3 misses end the run. The goal is to
reproduce a realistic movement defect in a temporary copy, drive the committed
`gameplay_test` scenario against both the buggy and restored builds, and see
why the identity-checked sample runner rejects a changed build before gameplay.

All edits and artifacts stay under `/tmp/orbit-debug`; nothing under
`examples/sample-game` is modified.

## 1. Prepare a temporary copy and toolchain environment

Run from the repository root. `TOOLCHAIN_ROOT` is a directory containing
`vice/bin` (with `x64sc` and `petcat`) and `64tass`.

```bash
export TOOLCHAIN_ROOT=/path/to/toolchain
export WORK=/tmp/orbit-debug
export HOME="$WORK/vice-home"
mkdir -p "$HOME" "$WORK"

export COMMODORE_MCP_VICE_PATH="$TOOLCHAIN_ROOT/vice/bin"
export COMMODORE_MCP_64TASS_PATH="$TOOLCHAIN_ROOT/64tass"
export COMMODORE_MCP_PETCAT_PATH="$TOOLCHAIN_ROOT/vice/bin/petcat"

rm -rf "$WORK/sample-bug"
cp -a examples/sample-game "$WORK/sample-bug"
cp "$WORK/sample-bug/main.asm" "$WORK/main.asm.original"
```

The server may print `VICE data: 0 file(s) installed.` on stderr with this
environment; it is informational and the sample runs normally.

## 2. Introduce the bug only in the temporary copy

Patch `handle_player` in `$WORK/sample-bug/main.asm` so one held-left frame
moves two columns instead of one (and the left guard stops safely at column 1):

```bash
(cd "$WORK/sample-bug" && patch -p1 <<'PATCH'
--- a/main.asm
+++ b/main.asm
@@ -307,12 +307,14 @@
         and #$04
         bne check_right
         ldx player_col
-        beq check_right
+        cpx #2
+        bcc check_right
         lda #$20
         sta $0770,x
         lda #$01
         sta $db70,x
         dex
+        dex
         stx player_col
         lda #$1e
         sta $0770,x
PATCH
)
```

That patch is the complete difference against `$WORK/main.asm.original`: only
the left guard changes and one extra `dex` is added inside `handle_player`.

The committed scenario presses left for 9 frames starting from column 19 and
expects the collector at column 10 (the second star's spawn column). The bug
puts it at column 1 instead, so the same input sequence exposes the defect.

## 3. Drive `build`, `run` and `gameplay_test` over MCP stdio

Save this small newline-delimited JSON-RPC driver as `$WORK/drive.mjs`:

```js
import { spawn } from 'node:child_process'

const [server, project, artifactDir, includeImages = 'none'] = process.argv.slice(2)
const child = spawn(
  process.execPath,
  [server, '--project', project, '--full', '--headless', '--artifact-dir', artifactDir],
  { stdio: ['pipe', 'pipe', 'inherit'] }
)
let buf = ''
let id = 0
const waiters = new Map()
child.stdout.setEncoding('utf8')
child.stdout.on('data', (chunk) => {
  buf += chunk
  for (;;) {
    const nl = buf.indexOf('\n')
    if (nl < 0) return
    const line = buf.slice(0, nl).trim()
    buf = buf.slice(nl + 1)
    if (!line) continue
    const msg = JSON.parse(line)
    if (waiters.has(msg.id)) {
      waiters.get(msg.id)(msg)
      waiters.delete(msg.id)
    }
  }
})
const rpc = (method, params) =>
  new Promise((resolve, reject) => {
    const n = ++id
    waiters.set(n, resolve)
    setTimeout(() => reject(new Error(`${method} timeout`)), 240000).unref()
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n')
  })
const tool = async (name, args = {}) => {
  const reply = await rpc('tools/call', { name, arguments: args })
  if (reply.error) throw new Error(reply.error.message)
  const text = reply.result?.content?.find((block) => block.type === 'text')?.text ?? 'null'
  if (reply.result?.isError) throw new Error(text)
  return JSON.parse(text)
}

await rpc('initialize', {
  protocolVersion: '2025-06-18',
  capabilities: {},
  clientInfo: { name: 'debug-walkthrough', version: '1.0.0' }
})
child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
try {
  const build = await tool('build')
  const run = await tool('run')
  const gameplay = await tool('gameplay_test', {
    scenario: 'tests/scenarios/gameplay.json',
    includeImages
  })
  console.log(
    JSON.stringify(
      {
        buildId: build.build?.buildId,
        prgSha256: build.build?.prgSha256,
        runState: run.state,
        ok: gameplay.ok,
        status: gameplay.status,
        framesAdvanced: gameplay.framesAdvanced,
        scenario: gameplay.scenario && {
          compiledSteps: gameplay.scenario.compiledSteps,
          stepsTotal: gameplay.scenario.stepsTotal,
          stepsPassed: gameplay.scenario.stepsPassed,
          stepsFailed: gameplay.scenario.stepsFailed,
          stepsSkipped: gameplay.scenario.stepsSkipped
        },
        failure: gameplay.failure,
        warnings: gameplay.warnings,
        reportPath: gameplay.reportPath
      },
      null,
      2
    )
  )
} finally {
  try {
    await tool('stop')
  } catch {}
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'exit' }) + '\n')
  await new Promise((resolve) => child.once('exit', resolve))
}
```

Run it from the repository root against the modified copy:

```bash
node "$WORK/drive.mjs" "$PWD/dist/main.js" "$WORK/sample-bug" "$WORK/artifacts-bug" none
```

Observed result with the bug:

```text
buildId:       1ba5b7dacce3cbfa4c1186c39a2096610a973bb35bcbe5b017c951b70b176700
prgSha256:     feab67947af9d6e4041d0efcb52284c4329c3b51423d3c97ce4cc3db0af2d611
ok:            false
status:        completed
framesAdvanced: 133
scenario:      compiledSteps 95, stepsTotal 17, stepsPassed 16,
               stepsFailed 1, stepsSkipped 78
failure:
  step:          17
  stepIndex:     16
  op:            waitUntil
  kind:          waitUntil
  sourcePointer: /steps/16
  message:       "WaitUntil condition timed out after 80 frames at step 17 (memory $c000 eq 2)."
  details.condition:
    type: memory, address: 49152, size: 1, compare: eq, value: 2, edge: rising
  details.timeoutFrames: 80
```

The first 16 leaf steps pass (title screen, fire start, first star caught at
column 19, initial HUD checks and the 9-frame left press). Step 17 is the
scenario's `waitUntil` for `$c000` (`catches`) to become `2`; it expects
`catches == 2`, but the failure evidence records `step-17-c000-c000.bin = 1`
(`catches = 1`), `c001 = 2` (`misses = 2`), `c002 = 1` (`game_state =
playing`) and `c003 = 1` (`player_col`). The failure screenshot
`failure-step-17.png` shows `CATCHES 01/08` and `MISSES 02/03`. The 78 skipped
steps are explicitly marked "not run after earlier failure because
stopOnFailure is true"; they are not passes. The only gameplay warning is the
usual isolated startup-barrier warmup notice.

A second fresh run of the same command produced identical identity, step 17,
message, `framesAdvanced: 133`, scenario counts and failure registers (`PC
2191`, `A 55`, `X 3`, `Y 0`, `SP 245`), confirming the failure is
deterministic in real VICE.

## 4. Why the sample runner rejects the modified build

`run-sample.mjs` verifies the build identity before running gameplay, visual,
replay or performance checks. Against the modified copy it exits 1 with:

```text
Sample build 1ba5b7dacce3cbfa4c1186c39a2096610a973bb35bcbe5b017c951b70b176700 does not match the committed replay build 967cb5d99da2d1481b43b3eb6244d7131b249470a208c21f0090095147c2ab5c; rebuild and refresh sample artifacts.
```

Reproduce with:

```bash
node examples/sample-game/scripts/run-sample.mjs \
  --server dist/main.js \
  --project "$WORK/sample-bug" \
  --out "$WORK/run-sample-bug-out" \
  --toolchain "$TOOLCHAIN_ROOT"
```

That rejection is intentional: the replay, visual baseline, benchmark and
report are bound to the approved build/PRG identity. Refreshing those
baselines would rewrite approved fixtures and hide the regression. The
walkthrough therefore uses `gameplay_test` directly to drive the same
scenario input sequence against the modified and restored builds without
touching any approved baseline or build identity.

## 5. Restore the source and confirm the clean result

Restore the temporary copy from the saved original and rerun the same driver:

```bash
cp "$WORK/main.asm.original" "$WORK/sample-bug/main.asm"
cmp "$WORK/main.asm.original" "$WORK/sample-bug/main.asm"

node "$WORK/drive.mjs" "$PWD/dist/main.js" "$WORK/sample-bug" "$WORK/artifacts-restored" all
```

Observed restored result:

```text
buildId:        967cb5d99da2d1481b43b3eb6244d7131b249470a208c21f0090095147c2ab5c
prgSha256:      fa5457144b2992dff74e1add1e4446a8fe0555650584fc8d24d218441635f9e4
runState:       running
ok:             true
status:         completed
framesAdvanced: 409
scenario:       compiledSteps 95, stepsTotal 95, stepsPassed 95,
                stepsFailed 0, stepsSkipped 0
```

With `includeImages: "all"` the restored run also warns that inline images are
capped at 4 while all six screenshots remain under the report assets
(`imagesOmitted: true`). The startup-barrier warning remains informational.

Confirm the committed sample was not edited:

```bash
git status --short -- examples/sample-game
```

That command is empty. The committed sample's full `run-sample.mjs` workflow
also still succeeds with summary `{ "total": 4, "pass": 2, "fail": 0, "warn":
2 }`: gameplay 95/95, visual `changedPixels: 0`, replay passed with 1
checkpoint over 153 frames, and performance `regressions: []`.
