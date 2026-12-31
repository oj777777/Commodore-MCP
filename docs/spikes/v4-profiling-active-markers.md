<!-- SPDX-License-Identifier: GPL-3.0-or-later -->

# VICE 3.9 `chis`, steady-state profiling and active-marker spike

Date: 2026-12-29. Host: Linux x64 with system VICE 3.9
(`x64sc --version` reports `x64sc (VICE 3.9)`).

This spike records **VICE 3.9 real-binary probe observations** and the fixed
implementation rulings derived from them. Public contracts remain fixed by
`docs/ROADMAP_V4.md` §0.4, §0.5, §0.6, §0.8, §5.3.1, §6.1.1 and §6.1.2. The
fixture `tests/fixtures/v4/chis-profile-probe.json` is portable and independent
of the external PAC-MAN repository; every value has provenance in this spike or
in the consuming test comment.

## Exact probe commands and deterministic seed

Version command:

```text
$ x64sc --version
x64sc (VICE 3.9)
```

The seed program (`$0801` BASIC `10 SYS 2064`, `$0810` machine code) enables
`SEI`, initializes `$c000`, then loops through a 7-cycle `INC $0400,X`,
three 2-cycle instructions (`LDA #$00`, `NOP`, `NOP`), 3-cycle `BIT $00`,
4-cycle `STA $C000` and 3-cycle `JMP $0816` (23 cycles per iteration, 7 instructions):

```asm
* = $0801
    .word next, 10
    .byte $9e
    .text "2064"
    .byte 0
next:
    .word 0
* = $0810
start:
    sei
    lda #$00
    sta $c000
loop:
    inc $0400,x
    lda #$00
    nop
    nop
    bit $00
    sta $c000
    jmp loop
```

Deterministic seed values: `asmSha256 =
5de1dcb96f83c14924b9cb1a9487826b50488eef58a7836ac944a521b581e133`,
`prgSha256 = c9c1a735985e064e867e8a513471dee3b7535c94f72be570318e0ebbb1cab8b6`,
`loadAddress = $0801`, `entryAddress = $0810`, `loopAddress = $0816`,
`incAddress = $0400`, `writeAddress = $c000`, `initialX = 0`, VICE `-seed 1`,
`-autostart-delay 0`, `+autostart-delay-random`, PAL 63 cycles/line × 312
lines = 19,656 cycles/frame.

Exact VICE launch template (ephemeral loopback ports and a unique temporary
`HOME`/`XDG` directory with read-only ROM symlink; cleanup in `finally`).
`<port>`/`<textPort>` are placeholders for freshly allocated ports; one literal
observed command line from the saved rerun is:

```text
x64sc -console -binarymonitor -binarymonitoraddress ip4://127.0.0.1:38217 \
  -remotemonitor -remotemonitoraddress ip4://127.0.0.1:40011 \
  -pal -sound -sounddev dummy -autostart /tmp/opencode/probes3/seed-profile.prg
```

Template convention:

```text
x64sc -console -binarymonitor -binarymonitoraddress ip4://127.0.0.1:<port> \
  -remotemonitor -remotemonitoraddress ip4://127.0.0.1:<textPort> \
  -pal -sound -sounddev dummy -autostart /tmp/opencode/probes3/seed-profile.prg
```

Deterministic entry/warmup runs appended
`-seed 1 -autostart-delay 0 +autostart-delay-random`. Text-monitor commands
were driven over the sidecar: `stopwatch`, `stopwatch reset`, `chis`,
`chis 4096`, `chis 4097`, `chis 10000`, `chis 20000`, `chis 100000`,
`profile on`, `profile off`, `profile flat 500`, `profile graph`, and
`profile reset`. Binary-monitor CPU history was probed via command `0x86`.

## VICE 3.9 has no CPU_HISTORY binary command

The binary-monitor table names `CPU_HISTORY = 0x86`, but VICE 3.9 returns
error code 131 (`0x83`, unknown command) with an empty body for request `0x86`
with an 8-byte zero body:

```text
command=0x86 requestBody=[0,0,0,0,0,0,0,0]
responseError=131 (0x83) responseBodyLength=0 bodyHex=""
```

There is no binary CPU-history path in VICE 3.9. CPU history is available only
through the text-monitor `chis` command. **GO** for text-monitor `chis`;
**NO-GO** for binary `CPU_HISTORY` (never depend on it).

## `chis` reply caps and the 1 MiB sidecar limit

`chis` with no count returned 8,192 rows / 647,167 bytes. Explicit counts were
honored up to VICE's available history buffer; explicit replies can exceed the
1 MiB text-monitor sidecar cap (`MAX_TEXT_OUTPUT_BYTES = 1,048,576` (`1048576` bytes; 1 MiB)):

```text
cmd             rows    body bytes (prompt stripped)   first/last summary
chis            8192    647167                         first $0822 JMP, last $0816 INC
chis 4096       4096    323583                         first/last $0816 INC
chis 4097       4097    323662                         first $0822 JMP, last $0816 INC
chis 10000      10000   789999                         first $081d BIT, last $0816 INC
chis 20000      20000   1579999                        > 1 MiB; first $0816 INC
chis 100000     22624   1787295                        all available history; raw incl prompt 1787306; first $0819 LDA at 5228498, last $0816 INC at 5307115
chis 500000     22624   1787295                        identical to chis 100000
```

The 22,624-row history covered timestamps 5,228,498..5,307,115 (span 78,617
cycles, about four PAL frames), so VICE's history buffer—not the requested
count—bounds the largest reply. Explicit rows above ~13,000 cross the 1 MiB
sidecar cap, and the sidecar rejects/truncates replies beyond 1,048,576 bytes;
therefore the fixed drain rule is **chunk drain <=4096 rows (4096)
and ≤1 MiB reply bytes** (`1048576` bytes). Observed 4,096 rows = 323,583 body bytes (prompt stripped; including the trailing
prompt adds 11 bytes), safely bounded. The sidecar must never be closed to handle a large
`chis` reply. **GO** for `chis` with ≤4096-row drain chunks; **NO-GO** for
unbounded `chis` replies or closing the sidecar.

## Instruction-start timestamps, boundary spanning and `MAX_INSTRUCTION_SPAN_CYCLES=7`

Every `chis` row is stamped with the **instruction-start** cycle count. Raw
sample (`chis 16` after the loop ran for 350 ms):

```text
.C:0822  4C 16 08    JMP $0816      A:00 X:00 Y:00 SP:f6 ..-..IZ.      5346377
.C:0816  FE 00 04    INC $0400,X    A:00 X:00 Y:00 SP:f6 ..-..IZ.      5346380
.C:0819  A9 00       LDA #$00       A:00 X:00 Y:00 SP:f6 N.-..I..      5346387
.C:081b  EA          NOP            A:00 X:00 Y:00 SP:f6 ..-..IZ.      5346389
.C:081c  EA          NOP            A:00 X:00 Y:00 SP:f6 ..-..IZ.      5346391
.C:081d  24 00       BIT $00        A:00 X:00 Y:00 SP:f6 ..-..IZ.      5346393
.C:081f  8D 00 C0    STA $C000      A:00 X:00 Y:00 SP:f6 ..-..IZ.      5346396
.C:0822  4C 16 08    JMP $0816      A:00 X:00 Y:00 SP:f6 ..-..IZ.      5346400
.C:0816  FE 00 04    INC $0400,X    A:00 X:00 Y:00 SP:f6 ..-..IZ.      5346403
.C:0819  A9 00       LDA #$00       A:00 X:00 Y:00 SP:f6 N.-..I..      5346410
.C:081b  EA          NOP            A:00 X:00 Y:00 SP:f6 ..-..IZ.      5346412
.C:081c  EA          NOP            A:00 X:00 Y:00 SP:f6 ..-..IZ.      5346414
.C:081d  24 00       BIT $00        A:00 X:00 Y:00 SP:f6 ..-..IZ.      5346416
.C:081f  8D 00 C0    STA $C000      A:00 X:00 Y:00 SP:f6 ..-..IZ.      5346419
.C:0822  4C 16 08    JMP $0816      A:00 X:00 Y:00 SP:f6 ..-..IZ.      5346423
.C:0816  FE 00 04    INC $0400,X    A:00 X:00 Y:00 SP:f6 ..-..IZ.      5346426
```

Deltas match instruction cycle counts: `INC` 5346403 → `LDA` 5346410 = 7,
`LDA` → `NOP` = 2, `NOP` → `NOP` = 2, `STA` 5346396 → `JMP` 5346400 = 4,
`JMP` → `INC` = 3; `INC` 5346380 → `LDA` 5346387 = 7. Row timestamps also
align with raster geometry (`timestamp mod 19656 = line*63 + cycle`, verified
against the stop's `LIN`/`CYC`/stopwatch).

Delta histogram across 8,192 rows:

```text
delta: 2 -> 3494, 3 -> 2333, 4 -> 1167, 7 -> 1163,
       45 -> 16, 46 -> 9, 47 -> 2, 48 -> 2, 50 -> 5
```

At-cap raw rows (delta 7, attributed):

```text
.C:0816  FE 00 04    INC $0400,X    A:00 X:00 Y:00 SP:f6 ..-..IZ.      5318059
.C:0819  A9 00       LDA #$00       A:00 X:00 Y:00 SP:f6 ..-..I..      5318066
```

Over-cap raw rows (delta 50; spans VIC-II badline/DMA stalls; not a single
7-cycle instruction):

```text
.C:0816  FE 00 04    INC $0400,X    A:00 X:00 Y:00 SP:f6 ..-..IZ.      5318404
.C:0819  A9 00       LDA #$00       A:00 X:00 Y:00 SP:f6 ..-..I..      5318454
```

Boundary-spanning 7-cycle instruction raw rows (start timestamp 5,318,266 mod
19,656 = 11,146 = line 176 × 63 + cycle 58; delta 7 ends at line 177 cycle 2):

```text
.C:0816  FE 00 04    INC $0400,X    A:00 X:00 Y:00 SP:f6 ..-..IZ.      5318266
.C:0819  A9 00       LDA #$00       A:00 X:00 Y:00 SP:f6 ..-..I..      5318273
```

**GO** for `MAX_INSTRUCTION_SPAN_CYCLES=7`: normal 6502/6510 instruction
deltas are 2/3/4/7 in this loop (the maximum ordinary instruction observed is
the 7-cycle `INC $0400,X`), and the 7-cycle boundary-spanning instruction keeps
its full delta in the bucket of its start line (`spanningCyclesCarried: 7`).
The fixed accounting rule from §6.1.1 is applied unchanged: deltas ≤7 are
attributed to the instruction at their start line; **gaps >7 cycles (observed
45–50 here at badlines) are added to `unattributedGapCycles` and are not
attributed**. **NO-GO** for guessing attribution of >7 gaps or carrying their
cycles into the next line; fixed fallback is to account them as
`unattributedGapCycles` (no silent drop, no invented attribution).

## Stale history after snapshot restore

The CPU-history buffer is **not** restored or cleared by `UNDUMP`. A snapshot
saved with PC `$0819` was followed by running a different loop at `$0900`
(`NOP; JMP $0900`), then `UNDUMP` restored PC `$0819`, but `chis 6` still
returned the pre-restore `$0900/$0901` rows:

```text
UNDUMP -> pc=$0819; chis 6:
.C:0901  4C 00 09    JMP $0900      A:00 X:00 Y:00 SP:f6 ..-..IZ.      5189169
.C:0900  EA          NOP            A:00 X:00 Y:00 SP:f6 ..-..IZ.      5189172
.C:0901  4C 00 09    JMP $0900 ...                                      5189174
.C:0900  EA          NOP ...                                              5189177
.C:0901  4C 00 09    JMP $0900 ...                                      5189179
.C:0900  EA          NOP ...                                              5189182
```

Host tooling must treat post-restore `chis` history as stale (discard or wait
for fresh rows after restore); never attribute pre-restore rows to the restored
epoch.

## `profile flat` contexts and RESET behavior

`profile reset` is not a VICE 3.9 command:

```text
profile reset -> ERROR -- Unexpected token:
  profile reset
          ^
```

`profile on` restarts and flushes profiling data; immediately after
`profile on`, `profile flat 20` reported only `0 -nan% ROOT`. `profile flat`
prints **call-context** rows, not instruction PCs. The loop run showed:

```text
        Total      %          Self      %
------------- ------ ------------- ------
      564,526 197.1%       282,263  98.5% a7ed
        4,161   1.5%         1,957   0.7% ff48
        1,121   0.4%         1,121   0.4% ea87
        1,083   0.4%         1,083   0.4% ffea
      286,424 100.0%             0   0.0% ROOT
      282,263  98.5%             0   0.0% e422
      282,263  98.5%             0   0.0% fce2
```

`profile graph` for the same run:

```text
    [1] START                                286,424 100.0%             0   0.0%
      [2] RST  -> fce2                       282,263  98.5%             0   0.0%
        [3] e39a -> e422                     282,263  98.5%             0   0.0%
          [4] a7e7 -> a7ed                   282,263  98.5%             0   0.0%
>           [5] a7e7 -> a7ed                 282,263  98.5%       282,263  98.5%
      [6] IRQ  -> ff48                         4,161   1.5%         1,957   0.7%
```

A reset while profiling produced the RESET/RESET-destination contexts:

```text
profile on; reset; run; profile off; profile flat 500:
      315,718  93.7%       315,718  93.7% fd50
      336,957 100.0%        21,085   6.3% fce2
          135   0.0%           135   0.0% fda3
           19   0.0%            19   0.0% fd02
      336,957 100.0%             0   0.0% ROOT
```

The fixture stores raw rows by run (`normalRun`, `jsrRun`,
`resetDuringProfile`) with trailing column padding trimmed. A JSR-based loop
additionally made an in-range context row (`0817`) visible alongside
out-of-range `a7ed`, `e422` and `fce2`:

```text
      209,872  70.3%       209,872  70.3% 0817
      597,328 200.0%        88,792  29.7% a7ed
      298,664 100.0%             0   0.0% ROOT
      298,664 100.0%             0   0.0% e422
      298,664 100.0%             0   0.0% fce2
```

**GO** for legacy `profile flat` only as explicitly labeled
`vice-function-context` attribution after range-filtering contexts to the
verified PRG payload; **NO-GO** for mapping `$FCE2`, `e422`, `a7ed` or other
out-of-range contexts to program symbols or treating VICE percentages as
instruction-level `selfPercent`. Fixed fallback from §0.8: when `chis` is
unavailable/fails, `method:'auto'` falls back to range-filtered legacy
`profile flat` with warning `chis-unavailable` and attribution
`vice-function-context`; `method:'chis'` errors actionably and never falls
back; no text monitor at all returns an actionable capability error.

## Isolated entry-stop alignment and warmup determinism

With default autostart flags, VICE 3.9 randomized autostart delay: repeated
fresh runs stopped at entry PC `$0810` with varying raster phase (LIN 18..301)
and differing RAM initialization. With the deterministic seed and flags
`-seed 1 -autostart-delay 0 +autostart-delay-random`, two fresh runs stopped at
entry with identical registers and raster phase (`PC=$0810`, `LIN=69`,
`CYC=47`, `A=0`, `X=0`, `Y=0`, `SP=$f6`, `FL=0`). After consuming the entry stop,
aligning to raster line 250 (`RL == $fa`), advancing 2 warmup frames and 4
measured complete frames, both runs produced identical registers, full 64 KiB
RAM SHA-256
`f8bc84cb45e41aba3a74d6bd8153e8a4fe9410c0cdcdcba3845938579afeb10c`, and
normalized 32-row `chis` SHA-256
`ddf65c69e9262370dc008bf459c03d63d1232733385a57f7a514ca1870c4921b`.
**GO** for isolated entry-stop alignment/warmup determinism when the isolated
probe uses deterministic VICE seed/random-delay flags and consumes/removes the
hidden entry checkpoint via `runToEntry()` before boundary alignment; record
the default random-delay caveat rather than silently claiming determinism
without the seed flags.

## Checkpoint conditions, ordering, repeated hits and marker overhead

Nested Boolean condition probe:

```text
condition on checkpoint $081c: (A == $00) && ((X == $00) || (Y == $01))
CONDITION_SET error=0; stopped at PC=$081c
```

Two stop checkpoints at the same address `$0819` with conditions `A == $00`
and `X == $00` produced two `0x11` hit frames and one stop; raw event order for
one stop (with the consumed stop frame included) was:

```text
0x63 resumed -> 0x11 checkpoint-info hit frame(s) -> 0x31 registers -> 0x62 stopped
multiple conditions: ids [1,2], infoFrames [#1,#2] at stopPC=$819
same-address repeated hits: checkpoint $0810 stopped 3 times at PC $0810;
  CHECKPOINT_LIST hitCount=3; each stop repeated [0x63, 0x11, 0x31]
```

VICE emits multi-checkpoint `0x11` hit frames in checkpoint-ID/creation order.
Saved rerun raw result: `endCreatedFirst` created `[end#1, start#2]` emitted
`[{id:1,role:'end'}, {id:2,role:'start'}]`; `startCreatedFirst` created
`[start#1, end#2]` emitted `[{id:1,role:'start'}, {id:2,role:'end'}]`.
Therefore VICE emits in creation order and does **not** guarantee semantic
close-before-open ordering:
`viceGuaranteesCloseBeforeOpen: false`, `hostCloseBeforeOpenRequired: true`.
**GO** for nested/multiple conditions and same-address repeated hits (all
observed); **NO-GO** for depending on VICE notification order for equal
timestamps; the host active engine must apply deterministic close-before-open
ordering (ends before starts) at tied timestamps per §6.2.

Marker overhead probe (see raw numbers in fixture `markerOverhead`):

```text
unmarked two 1000 ms windows: 1,012,131 / 1,013.89 ms and
  1,003,236 / 1,016.51 ms -> 992,603.6 cycles/s
marked (7 hot-loop stop=false exec checkpoints at $0810,$0813,$0815,$0816,
  $0817,$0819,$081c): 110,851 / 1,088.96 ms and 118,390 / 1,109.90 ms
  -> 104,230.9 cycles/s
fixed 100-frame derived times: unmarkedMs 1980.25, markedMs 18858.13
time overhead 852.31% (throughput loss 89.50%)
100 host stops at $0819 (saved rerun): 21.0016 ms total = 0.210016 ms/stop
```

Dense hot-loop markers are expensive (VICE evaluates and notifies on every
hit), so active markers must stay sparse and cleanup must always remove them.
**GO** for measured marker overhead recording; **NO-GO** for unbounded dense
markers as a performance default.

## Active-marker ruling and fixed fallbacks

- Only `pc` and `memoryWrite` active markers are supported in v4. `raster` and
  `cycle` boundary markers are explicit **NO-GO** non-goals (frame boundary and
  raster geometry timestamps remain as §6.2 documents).
- `chis` unavailable/failure fallback from §0.8: `method:'chis'` (or
  `sample:'chis'`) returns an actionable capability error; `method:'auto'`
  falls back to range-filtered legacy `profile flat` with warning
  `chis-unavailable` and attribution `vice-function-context`. No text monitor
  at all returns the actionable text-monitor capability error. Never mix chis
  and vice semantics in one result.
- Instruction-span fallback: deltas >7 go to `unattributedGapCycles`; never
  attribute them silently (fixed by §6.1.1).
- Cross-reference fallback label (recorded in the warp/fork snapshot spike):
  if worker reuse determinism ever fails, §6.3.1 requires routing that case to
  fresh workers. The exact quoted label
  `uses fresh workers for gone/hidden cases` is a Task 3 spike/fixture label,
  not literal §0.8 wording.
- **GO**: text-monitor `chis` instruction-start sampling, default 8,192-row
  reply, ≤4,096-row/≤1 MiB drain chunks, 7-cycle span cap with
  `spanningCyclesCarried`, `unattributedGapCycles` for >7 gaps, stale-history
  discard after restore, range-filtered `profile flat` with `$FCE2`/RESET
  contexts excluded from symbol mapping, deterministic seeded entry-stop
  alignment/warmup, nested/multiple checkpoint conditions, repeated hits,
  measured marker overhead, and the `pc`/`memoryWrite`-only marker ruling.
- **NO-GO**: binary `CPU_HISTORY` (unsupported in VICE 3.9), unbounded `chis`
  replies or closing the sidecar, attributing >7-cycle gaps, mapping
  `$FCE2`/out-of-range contexts to program symbols, relying on VICE event order
  for close-before-open, or supporting raster/cycle active markers.
