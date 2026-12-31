<!-- SPDX-License-Identifier: GPL-3.0-or-later -->

# VICE 3.9 text-monitor framing and error-taxonomy spike

Date: 2026-12-29. Host: Linux x64 with system VICE 3.9 binaries
(`/usr/bin/x64sc`, `x128`, `xvic`, `xpet`, `xplus4`) and real ROM data.

## Baseline lock (Step 1)

Observed before any Task 1 file changes:

- Monorepo `/home/adminnna/Documents/commodore_studio` HEAD `e8425a0`,
  canonical `src/mcp/MCP_VERSION` = `3.0.0`. `git status --short` showed exactly:

  ```text
  ?? docs/ROADMAP_V4.md
  ?? docs/superpowers/plans/2026-12-29-commodore-mcp-v4.md
  ```

- Standalone `/home/adminnna/Documents/commodore-mcp` HEAD `341caac`, root
  `VERSION` = `3.0.0`; `git status --short` showed only
  `?? docs/ROADMAP_V4.md`. The standalone repository was not modified, synced,
  or committed by this task. Both roadmap copies hash to
  `cd0fd9f887b746043ab53591c30b560bfcafbc11724cacecdc9824fe5975811c`.
- `npm run version:check` exited 0:
  `MCP version 3.0.0 is synchronized across 5 target(s).`
- `npm run parity:mcp` exited 0:
  `MCP extraction parity passed: 0 differences against /home/adminnna/Documents/commodore-mcp.`
- `npm run typecheck` exited 0 and `npm run lint` exited 0.
- `command -v x64sc && x64sc --version` printed:

  ```text
  /usr/bin/x64sc
  x64sc (VICE 3.9)
  ```

- Baseline full gate `REQUIRE_VICE=1 npm run verify` exited 0 with real VICE
  3.9 exercised. Log:
  `.superpowers/sdd/2026-12-29-commodore-mcp-v4/baseline-verify.log`.
  Recorded counts: `Test Files  205 passed | 1 skipped (206)` and
  `Tests  4028 passed | 11 skipped (4039)`, duration 584.49 s.

## Probe commands and machine observations

Each machine was started headless with both monitors on unique loopback ports,
a unique temporary `HOME`/`XDG_CONFIG_HOME`, dummy SDL drivers, and cleanup in
`finally`. Command template:

```text
<binary> -console -binarymonitor -binarymonitoraddress ip4://127.0.0.1:<binaryPort> \
  -remotemonitor -remotemonitoraddress ip4://127.0.0.1:<textPort> \
  -sound -sounddev dummy
```

Exact observed command lines (with the allocated ephemeral ports from the probe
run; the second and later machines use their own binary and ports):

```text
x64sc -console -binarymonitor -binarymonitoraddress ip4://127.0.0.1:39731 -remotemonitor -remotemonitoraddress ip4://127.0.0.1:40039 -sound -sounddev dummy
x128 -console -binarymonitor -binarymonitoraddress ip4://127.0.0.1:39531 -remotemonitor -remotemonitoraddress ip4://127.0.0.1:43445 -sound -sounddev dummy
xvic -console -binarymonitor -binarymonitoraddress ip4://127.0.0.1:40425 -remotemonitor -remotemonitoraddress ip4://127.0.0.1:34185 -sound -sounddev dummy
xpet -console -binarymonitor -binarymonitoraddress ip4://127.0.0.1:43889 -remotemonitor -remotemonitoraddress ip4://127.0.0.1:33881 -sound -sounddev dummy
xplus4 -console -binarymonitor -binarymonitoraddress ip4://127.0.0.1:40545 -remotemonitor -remotemonitoraddress ip4://127.0.0.1:42623 -sound -sounddev dummy
```

The text monitor sent no unsolicited greeting during the
initial quiet wait; the first command received the delayed prompt prefix
followed by its reply, so a warm-up `stopwatch` is required before commands.
On all five machines VICE 3.9 uses the computer address-space prompt `C:`, so
the observed machine prompt letter is `C` for every entry (the PC hex address
varies between boots, e.g. C64 `$fd7a` and `$fd81`).

Raw observations from the probe run (newlines shown as `\n`):

| Machine | Prompt       | Stopwatch reset                     | Idempotent retry replies                                                                       | Protocol error (`bogus`)                                |
| ------- | ------------ | ----------------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| c64     | `(C:$fd81) ` | `Stopwatch reset to 0.\n(C:$fd81) ` | `Stopwatch:     530712` then `Stopwatch:     530712`; after stop `Stopwatch:         50` twice | `ERROR -- Wrong syntax:\n  bogus\n       ^\n(C:$fd81) ` |
| c128    | `(C:$ce2a) ` | `Stopwatch reset to 0.\n(C:$ce2a) ` | `Stopwatch:     530716` twice; after stop `Stopwatch:         86` twice                        | `ERROR -- Wrong syntax:\n  bogus\n       ^\n(C:$ce2a) ` |
| vic20   | `(C:$e5ef) ` | `Stopwatch reset to 0.\n(C:$e5ef) ` | `Stopwatch:     642411` twice; after stop `Stopwatch:         13` twice                        | `ERROR -- Wrong syntax:\n  bogus\n       ^\n(C:$e5ef) ` |
| pet     | `(C:$e6c0) ` | `Stopwatch reset to 0.\n(C:$e6c0) ` | `Stopwatch:     543549` twice; after stop `Stopwatch:          5` twice                        | `ERROR -- Wrong syntax:\n  bogus\n       ^\n(C:$e6c0) ` |
| plus4   | `(C:$d90c) ` | `Stopwatch reset to 0.\n(C:$d90c) ` | `Stopwatch:    1025202` twice; after stop `Stopwatch:         10` twice                        | `ERROR -- Wrong syntax:\n  bogus\n       ^\n(C:$d90c) ` |

The zero stopwatch reply after `stopwatch reset` was observed identically on
all five machines as `Stopwatch:          0`; the first non-zero reply after a
fresh command was e.g.
`(C:$fd81) Stopwatch:     530712\n(C:$fd81) ` (the leading prompt is the
delayed greeting prompt). Stopwatch reads are idempotent while stopped: two
consecutive `stopwatch` reads returned byte-identical values before and after
the breakpoint stop on every machine, so a single retry of the read command is
safe. `stopwatch reset` is mutating and must never be retried.

Breakpoint stop banners were captured by sending `break $<pc>` then
`g $<pc>`. Observed raw banners, each ending in its own machine prompt:

```text
c64:
#1 (Stop on  exec fd81)    0/$000,  50/$32
.C:fd81  91 C1       STA ($C1),Y    - A:00 X:00 Y:06 SP:fd ..-..IZC         50
(C:$fd81)

c128:
#1 (Stop on  exec ce2a)    1/$001,  27/$1b
.C:ce2a  20 CA CD    JSR $CDCA      - A:99 X:00 Y:02 SP:fb N.-..I..         86
(C:$ce2a)

vic20:
#1 (Stop on  exec e5ef)    0/$000,  16/$10
.C:e5ef  F0 F7       BEQ $E5E8      - A:00 X:00 Y:0A SP:f3 ..-...Z.         13
(C:$e5ef)

pet:
#1 (Stop on  exec e6c0)   42/$02a,   2/$02
.C:e6c0  D0 FD       BNE $E6BF      - A:08 X:02 Y:0A SP:fb ..-..I.C          5
(C:$e6c0)

plus4:
#1 (Stop on  exec d90c)  257/$101,  10/$0a
.C:d90c  0D 5D 05    ORA $055D      - A:00 X:00 Y:00 SP:f2 ..-...ZC         10
(C:$d90c)
```

These exact observed values (prompt, stop banner, zero stopwatch reply,
protocol error command) are stored in the five-entry fixture
`tests/fixtures/v4/text-monitor-prompts.json`. The stopwatch reply width is
right-aligned by VICE (`Stopwatch:` followed by multiple spaces), so the
existing `Stopwatch:\s*([\d,]+)` parser shape is required.

## MCP-019 fragmented-TCP-proxy reproduction

Reproduction used real `x64sc` in the same headless configuration, the actual
baseline `TextMonitorClient` from `src/main/vice/textMonitor.ts`, and a
loopback TCP proxy between the client and VICE. The proxy forwarded every
VICE-to-client write as 2-byte TCP fragments with a 1 ms delay. It held the
unsolicited breakpoint stop banner until the client sent `stopwatch`, then
delivered the fragmented banner followed by a 260 ms gap before delivering the
real VICE stopwatch reply. A second binary monitor connection resumed the CPU
with `EXIT` (`0xaa`) after `break $fd81` so the breakpoint stop produced a real
unsolicited text-monitor banner.

Warm-up, `r` and `break $fd81` all completed successfully through the
fragmenting proxy, proving ordinary chunk splitting is parsed. The reproduced
failure was:

```text
REGS: "  ADDR A  X  Y  SP 00 01 NV-BDIZC LIN CYC  STOPWATCH\n.;fd70 00 00 b9 fd 2f 37 00100111 000 002      78626"
PC: fd81 BREAK_REPLY: "BREAK: 1  C:$fd81  (Stop on exec)"
RAW_STOP_BANNER: "#1 (Stop on  exec fd81)    0/$000,  36/$24\n.C:fd81  91 C1       STA ($C1),Y    - A:00 X:00 Y:B9 SP:fd ..-..IZC      78660\n(C:$fd81) "
STOPWATCH_REPLY: ""
STOPWATCH_ERROR: null
STOPWATCH_ELAPSED_MS: 180
STOPWATCH_PARSE_RESULT: The VICE stopwatch did not report a cycle count.
AVAILABLE: true
```

The baseline parser treated the banner's trailing prompt as an empty reply for
the active `stopwatch` command after `stripLeadingUnsolicited()` removed the
banner, then its `DISCARD_EMPTY_GRACE_MS = 100` timer resolved the command with
`""` at about 180 ms (about 80 ms of fragmented banner delivery plus 100 ms
grace). The real `Stopwatch: ...` reply arrived after the 260 ms gap and was
dropped because no command was active. `Control.parseStopwatch("")` then
throws `The VICE stopwatch did not report a cycle count.`, which is the
MCP-019 symptom. The baseline 100 ms empty-reply heuristic is therefore unsafe
under chunked banners; the fixed parser must not create empty replies on a
banner prompt and must use an explicit bounded protocol error instead.

## Error taxonomy and precedence

Exact contract constants and observed transport/protocol errors:

- `NO_VICE_SESSION_MESSAGE = 'No VICE session is running. Call run first.'` —
  canonical sentence; replaces the baseline `session.ts` wording
  `No VICE session is running. Start the emulator first.` and duplicate copies.
- `SESSION_NOT_STOPPED_MESSAGE = 'The emulator is not stopped.'`
- `TEXT_MONITOR_UNAVAILABLE_MESSAGE = 'This VICE build does not expose the text monitor needed for cycles and profiling.'`
- `TEXT_MONITOR_PROTOCOL_ERROR = 'The VICE text monitor reply ended without its prompt; no empty-reply fallback is used.'`
- Timeout error (distinct, existing shape):
  `VICE text monitor timed out after <timeoutMs> ms.` (default 5000 ms).
- VICE protocol/error reply observed on all five machines:
  `ERROR -- Wrong syntax:\n  bogus\n       ^` (the client rejects with the
  first `ERROR -- ...` line; unknown-command tests use the same line shape).
- Transport errors are distinct: connection closed/disconnected replies use
  `VICE text monitor connection closed (<reason>).` and output over the cap
  uses `VICE text monitor output exceeded 1048576 bytes and was truncated.`

Precedence fixed by §5.1.2: (1) no live session (`idle`/`error`) returns the
canonical `NO_VICE_SESSION_MESSAGE` before any capability check; (2) a live
session whose text-monitor sidecar is missing returns
`TEXT_MONITOR_UNAVAILABLE_MESSAGE`; (3) a live session in the wrong state
returns `SESSION_NOT_STOPPED_MESSAGE`. Protocol errors and timeouts remain
distinct from all three capability/liveness errors and raw VICE errors are
never surfaced to MCP callers.

## Limits

- Text-monitor output cap remains 1 MiB (`MAX_TEXT_OUTPUT_BYTES = 1048576`);
  larger replies reject and tear down the sidecar.
- Default command timeout remains 5 s (`DEFAULT_TEXT_TIMEOUT_MS = 5000`).
- Prompt delimiter observations: `C:` computer address-space prompt on all five
  VICE 3.9 machines; prompt hex PC varies by boot and is not pinned.
- Loopback-only sidecar on independent ports; no new dependencies.
- The 100 ms empty-completion grace is rejected by this spike (NO-GO below).

## GO / NO-GO and fixed fallback

- **GO:** prompt-framed persistent parser across fragmented TCP chunks for all
  five VICE 3.9 machines (c64, c128, vic20, pet, plus4); prompt/banner fixtures
  recorded in `tests/fixtures/v4/text-monitor-prompts.json`; unsolicited stop
  banner stripping; and one bounded retry of idempotent `stopwatch` reads
  (identical observed retry replies). Mutating `stopwatch reset` is not retried.
- **NO-GO:** accepting an empty reply via the 100 ms empty-completion timer.
  It reproduces MCP-019 as an empty `stopwatch` reply and downstream
  `The VICE stopwatch did not report a cycle count.` error.
- **Fixed fallback selected from §0.8:** keep prompt-framed parser with explicit bounded protocol error (no empty-reply heuristic). A reply ending
  without its prompt raises `TEXT_MONITOR_PROTOCOL_ERROR`; timeout and VICE
  `ERROR --` replies remain distinct and are never converted to empty success.
