<!-- SPDX-License-Identifier: GPL-3.0-or-later -->

# VICE 3.9 warp, snapshot fork and hidden-state reuse spike

Date: 2026-12-29. Host: Linux x64 with system VICE 3.9
(`x64sc --version` reports `x64sc (VICE 3.9)`).

This spike records **VICE 3.9 real-binary probe observations** for §0.5, §0.6,
§0.8, §5.4.2, §5.4.4, §6.3.1, §6.3.3, §9.2 and §9.3. Public contracts stay
fixed by `docs/ROADMAP_V4.md`; only probe-dependent implementation observations
are recorded here. The fixture `tests/fixtures/v4/snapshot-probe.json` is
portable and independent of the external PAC-MAN repository, and the values
below are labeled **Measured** (direct probe result) or **Projected**
(extrapolation, clearly not measured).

**Scope note (coverage):** Task 3 did not probe joyport/input release before restore, VICE version mismatch policy, port-collision retry, or frame/stopwatch epoch reset; those remain fixed implementation contracts for later tasks and
are explicit non-goals for this spike rather than claimed coverage. Saved
workspace probe evidence is preserved in
`.superpowers/sdd/2026-12-29-commodore-mcp-v4/task-3-probes.log` and
`task-3-evidence-rerun.json` (gitignored logs).

## Exact probe commands

Each probe used headless `x64sc` with the binary monitor and, where noted, the
text monitor on ephemeral loopback ports, a unique temporary `HOME`/`XDG`
directory with read-only ROM symlink, `SDL_VIDEODRIVER=dummy`,
`SDL_AUDIODRIVER=dummy`, `-sound -sounddev dummy`, and cleanup in `finally`.
Command template convention uses `<port>`/`<textPort>` placeholders for
freshly allocated loopback ports. Literal observed command lines from the SID
model probe run (saved output):

```text
x64sc -console -binarymonitor -binarymonitoraddress ip4://127.0.0.1:37619 -pal -sound -sounddev dummy -model c64 -sidmodel 0
x64sc -console -binarymonitor -binarymonitoraddress ip4://127.0.0.1:45855 -pal -sound -sounddev dummy -model c64 -sidmodel 1
x64sc -console -binarymonitor -binarymonitoraddress ip4://127.0.0.1:40295 -pal -sound -sounddev dummy -model c64 -sidmodel 2
x64sc -console -binarymonitor -binarymonitoraddress ip4://127.0.0.1:42091 -pal -sound -sounddev dummy -sidmodel 1 -model c64
```

Template placeholders for the other probes:

```text
x64sc -console -binarymonitor -binarymonitoraddress ip4://127.0.0.1:<port> -pal -sound -sounddev dummy
x64sc -console -binarymonitor -binarymonitoraddress ip4://127.0.0.1:<port> -remotemonitor -remotemonitoraddress ip4://127.0.0.1:<textPort> -pal -sound -sounddev dummy -autostart <seed.prg>
x64sc -console -binarymonitor -binarymonitoraddress ip4://127.0.0.1:<port> -pal -sound -sounddev dummy -model c64 -sidmodel <0|1|2>
x64sc ... -warp   # isolated warp baseline
x64sc ... -sound -sounddev wav -soundarg <out.wav>   # hidden SID/audio reuse probe
```

Binary commands used: `DUMP` (`0x41`), `UNDUMP` (`0x42`), `RESOURCE_GET`
(`0x51`), `RESOURCE_SET` (`0x52`), `BANKS_AVAILABLE` (`0x82`), `MEM_GET`
(`0x01`), `MEM_SET` (`0x02`), `CHECKPOINT_SET` (`0x12`), `CONDITION_SET`
(`0x22`), `REGISTERS_GET` (`0x31`), `REGISTERS_SET` (`0x32`), `EXIT` (`0xaa`),
`QUIT` (`0xbb`), plus `RESET` (`0xcc`) and text-monitor commands `r`,
`stopwatch`, `warp`, `warp on`, `warp off`, `chis`, `profile`.

## FL bit-5 snapshot transformation (Measured)

With PC stopped at entry, CPU `FL` was set through `REGISTERS_SET`, read back,
dumped to a 193,261-byte `.vsf`, read after `DUMP`, then restored with `UNDUMP`
and read again:

```text
FL before DUMP  5 (0x05)  -> after DUMP 5 (0x05)   -> after UNDUMP 37 (0x25)  masked 5  bytes 193261
FL before DUMP 133 (0x85) -> after DUMP 133 (0x85) -> after UNDUMP 165 (0xA5) masked 133 bytes 193261
UNDUMP PC restored = 0x0810 (entry)
```

The two-byte flag round-trip always sets bit 5 (`0x20`) on restore:
`0x05->0x25` and `0x85->0xA5`. The fixed comparison mask
`normalizeCpuFlags(fl) = fl & ~0x20` restores `0x05`/`0x85`; never mask other
FL bits. **GO** for FL-bit-5 masked comparison; **NO-GO** for raw FL byte
equality after snapshot restore.

## SID model resource decode and argument order (Measured)

`-sidmodel` accepts `0` (6581), `1` (8580), `2` (8580 + digiboost) and requires
`-model <machine>` before it. Raw resource reads:

```text
-model c64 -sidmodel 0 -> SidModel=0 (0x00), SidEngine=1
-model c64 -sidmodel 1 -> SidModel=1 (0x01), SidEngine=1
-model c64 -sidmodel 2 -> SidModel=2 (0x02), SidEngine=1

-sidmodel order test: -sidmodel 1 -model c64 -> SidModel=0 (0x00), SidEngine=1
```

Resource decode is exactly `0=6581`, `1=8580`, `2=8580-digiboost`; reversed
argument order silently falls back to 6581 (0), so the spawn builder must emit
exactly `-model <machine>` then `-sidmodel <id>`.

Snapshot `SidModel` restore probe:

```text
spawn -model c64 -sidmodel 1 -> SidModel=1
DUMP 193,261-byte snapshot
RESOURCE_SET SidModel 0 -> success; read back SidModel=0, SidEngine=1
UNDUMP -> SidModel=1, SidEngine=1 (snapshot value restored; later selection overridden)
```

**GO** for snapshot `SidModel` restore and model argument ordering; **NO-GO**
for emitting `-sidmodel` before `-model` or assuming a later resource selection
survives `UNDUMP`. Cross-model snapshot loading remains the documented
non-goal of §9.3.

## Memory bank spaces, color low nibble and I/O read audit (Measured)

`BANKS_AVAILABLE` (`0x82`) on C64 VICE 3.9 returned six banks, in this order:

```text
[{"id":0,"name":"default"},{"id":0,"name":"cpu"},{"id":1,"name":"ram"},{"id":2,"name":"rom"},{"id":3,"name":"io"},{"id":4,"name":"cart"}]
```

There is no VICE bank named `color`. Color RAM probe:

```text
CPU: STA $d800/$d801/$d802 with $ff/$05/$0a
default bank $d800-$d802 -> 0f 05 0a
cpu bank     $d800-$d802 -> 0f 05 0a
io bank      $d800-$d802 -> 0f 05 0a
ram bank     $d800-$d802 -> ff ff 00   (underlying RAM, not color)
MEM_SET default bank $d800-$d802 = f5 e7 39
default bank $d800-$d802 -> 05 07 09  (high nibble dropped)
io bank      $d800-$d802 -> 05 07 09
```

The contract `color` space for C64/C128 `$d800-$dbff` is realized as the
default color-RAM view with **low-nibble** normalization (`raw & 0x0f`); raw
write `0xf5` -> `0x05`. RAM bank reads are not color RAM.

I/O read side-effect audit (`MEM_GET` body byte 0 is the side-effects flag; the
client uses `0`):

```text
CPU writes $d400-$d418 = 0x20..0x38
io bank MEM_GET $d400-$d418 -> 20 21 22 23 24 25 26 27 28 29 2a 2b 2c 2d 2e 2f 30 31 32 33 34 35 36 37 38
io repeat identical
default bank returned the same SID latches; ram bank returned ff ff 00 ...
full default-bank read $0000-$ffff: declared=0, data=65536 bytes (64 KiB chunk)
$d019 io se0/se1/se0again = [0x77] / [0x77] / [0x77]
$d01e io se0/se1/se0again = [0x50] / [0x50] / [0x50]
$d01f io se0/se1/se0again = [0x50] / [0x50] / [0x50]
$dc0d io se0/se1/se0again = [0x00] / [0x00] / [0x00]
```

**Caveat:** VICE io-bank reads of write-only SID/VIC registers return the
last-written latch/value (e.g., SID `$d400-$d418` returned `0x20..0x38` after
writes), not live oscillator/envelope state. Reads through `MEM_GET` with the
side-effects flag off did not clear collision latches or change observed
register values in this audit, and byte 0 flags 0 vs 1 produced identical
values for the sampled registers; still document the write-only-latch caveat
and never treat I/O reads as live internal SID state. 64 KiB (`65536` bytes) is
the single-MEM_GET maximum; digest/read chunking still uses ≤4096-byte reads
per §5.4.2. **GO** for `default`/`ram`/`io`/VICE-bank reads, color low-nibble
normalization, 64 KiB reads and the attested side-effect-free read path;
**NO-GO** for treating `ram` bank as color RAM or claiming read-only SID
latches expose live SID internals.

## Store watchpoints for sprite mux and SID (Measured)

Armed 57 store (`OP=2`) watchpoints in one VICE 3.9 process and ran a program
that stores to every address; `CHECKPOINT_LIST` reported `hitCount=1` on
57/57. The 32 sprite-mux candidates (24 VIC/CIA registers + 8 pointer bytes)
are:

```text
$d000 $d001 $d002 $d003 $d004 $d005 $d006 $d007 $d008
$d009 $d00a $d00b $d00c $d00d $d00e $d00f $d010
$d015 $d017 $d01b $d01c $d01d $d018 $dd00
pointer:0 pointer:1 pointer:2 pointer:3 pointer:4 pointer:5 pointer:6 pointer:7
```

and the 25 SID store watchpoints cover `$d400-$d418` (25 registers). A single
stopping watchpoint probe on `$d000` recorded:

```text
STA $d000 with A=$42 -> stop PC=$0815
registers: A=0x42, LIN=64, CYC=58; text r LIN 064 CYC 058; stopwatch=4,957,402
io $d000 read = 0x42
```

The fixed watchpoint contract (§9.2) is therefore confirmed: 32 armed
sprite-mux watchpoint candidates (not counting the separate frame-delimiting
raster execution checkpoint), 17 sprite register stores `$d000-$d010`, `$d015`,
`$d017`, `$d01b-$d01d`, `$d018`, `$dd00`, 8 pointer bytes
`screenBase+$3f8..$3ff`, and 25 SID registers `$d400-$d418`. **GO** for store
watchpoints with address/PC/line/cycle/value capture.

## Raster stops and cumulative collision latches (Measured)

Saved rerun raw `r` rows for conditions `RL == $32/$64/$96/$c8/$fa` on the
23-cycle loop:

```text
.;0819 00 00 00 f6 2f 37 00100010 050 001    4917151
.;0810 00 00 00 f6 2f 37 00100010 100 000    4920300
.;081c 00 00 00 f6 2f 37 00100010 150 002    4923452
.;0817 00 00 00 f6 2f 37 00100010 200 001    4926601
.;0815 00 00 00 f6 2f 37 00100010 250 001    4929751
```

Line 100 stopped at cycle 0; lines 50/150/200/250 stopped at cycle
1/2/1/1, because VICE evaluates checkpoint conditions at instruction
boundaries. **cycle 0** is therefore observed when an instruction boundary
coincides with line start, while the general guarantee is first-instruction-
boundary-on-target-line. Keep the fixed "rasters stop at cycle 0" sample for
aligned loops and document the instruction-boundary caveat in implementation
notes.

Collision latch probe with two solid overlapping sprites (`$d015=3`, x=0 and
x=16, data at `$2000` = `$ff`):

```text
immediately after enabling -> io $d01e/$d01f = [0,0]
after 250 ms overlap frames -> io $d01e/$d01f = [3,0] (se0, se1, se0again all 3/0)
write $d015=0 and run 200 ms with sprites disabled -> still [3,0] on all reads
```

VICE 3.9 collision latches are **cumulative** and are not cleared by monitor
or `MEM_GET` reads (side-effects flag 0 or 1), and persist after collisions
stop. Raw observations must carry `cumulativeLatchCaveat: true` and a warning
and are never policy input. **GO** for raw cumulative observation with caveat;
**NO-GO** for treating $d01e/$d01f reads as per-frame collision counts.

## Measured baseline vs projected scaling

**Measured (this host, VICE 3.9, direct probes):**

- **Warp baseline:** 100 frames normal (`warp off`) took **2.058 s** (0.97×
  real-time, 955,302 emulated cycles/s); 1,000 frames with `-warp` took
  **2.737 s** (**7.288×** speed factor, 7,180,573 cycles/s). The roadmap
  reference was ~6.8× / 1.84 s / 2.9 s; these measured host timings are
  reported as measured and are not silently replaced by the reference.
- **8-worker × 500-frame fork:** 8 concurrent fresh `x64sc -warp` workers each
  restored the same 193,261-byte snapshot and ran 500 frames; total wall from
  spawn through cleanup was **3.276 s** (worker totals 2.202–2.272 s; per-worker
  run 1.736–1.782 s; restores 2.9–3.7 ms).
- **Snapshot:** **193,261 bytes** (0x2f2ed; ~188.7 KiB / ~193 KB decimal).
- **Restore:** 12 repeated `UNDUMP` calls: **2.375–2.502 ms**; 8 concurrent
  worker restores: **2.9–3.7 ms** (overall observed 2.375–3.7 ms, inside the
  brief's 2–7 ms range).
- **Headless start:** 0.923 s from spawn to binary+text monitor ready
  (0.435–0.450 s raw binary ping ready; 1.42–1.47 s to program entry stop).
- **RSS:** **50.25 MB** in the warp run; observed range 48.6–50.3 MB.

**Projected (not measured):**

- 500-trial `snapshot_fork` scaling: projected **206.39 s** (exact 206.388 s)
  for 8 workers × 500 trials of 500 frames each, computed as
  `ceil(500 trials / 8 workers) * 3.276 s = 63 * 3.276 s = 206.388 s -> 206.39 s`
  from the measured 8-worker/500-frame batch. This is explicitly a projection;
  only the 8-branch probe was measured. **GO** for measured baseline figures
  and labeled projections; **NO-GO** for presenting the 500-trial projection as
  a measured result.

## Warp mode control and restoration (Measured)

The text monitor supports state query `warp` (no argument) and `warp on` /
`warp off`:

```text
default spawn after entry: warp -> "Warp mode is off."
warp on -> ""; warp -> "Warp mode is on."
warp off -> ""; warp -> "Warp mode is off."
spawn with -warp after entry: warp -> "Warp mode is on."
restore after toggling: warp on -> "Warp mode is on." (restored to initial on)
```

**GO** for isolated `-warp` and primary text `warp on/off` with prior-state
query/restore (query `warp`, restore in `finally`). Fixed fallback from §0.8:
explicit `warp: true` on primary requires a live text monitor and warp query
support; if unavailable/unsupported return an actionable capability error
(sound-emulation-on-warp remains the default).

## Worker reuse, `UNDUMP` and hidden SID/audio state (Measured)

Determinism protocol: source snapshot at line 250 after 10 frames of a program
driving saw/pulse/noise SID voices with filter enabled; source snapshot
193,261 bytes. Fresh worker and reused worker both restored via `UNDUMP`, then
ran exact frame segments via boundary checkpoints (`RL == $f9` then
`RL == $fa` per frame). Fresh-vs-fresh and reused-vs-fresh results:

```text
fresh 5-frame WAV: 9,516 bytes; data 9,472 bytes
dataSha256 b45c7e9be4c958a837a07ec02fc6ffd6e5a50ecd4104b7fdf292e6987fac5469
reuse 5+5 (UNDUMP, run 5, UNDUMP, run 5) WAV/data: identical to fresh 5-frame
  (9,516 / 9,472 bytes; same dataSha256)
final registers identical; FL=0x20 at line 250 CYC=0; RAM SHA-256
  d72fccd783324ace1081d87691c6674e64b7cab3647e18ce2ba85c4feed76edd identical
saw-only and noise-only tone variants also matched byte-for-byte
```

Observed VICE caveat: with `-sounddev wav`, after multiple `UNDUMP`s the WAV
file retained only the last segment (reuse 5+5 file size 9,516 bytes = 5
frames, not 10); the final segment after reuse still matched a fresh restore
byte-for-byte, including the noise LFSR waveform. RAM and effective registers
(FL masked) also matched fresh workers across repeated `UNDUMP`s. Verdict:
`hiddenStateReuseDeterministic: true` for the tested SID/audio hidden state.
If any future case fails this comparison, §6.3.1 requires routing that case to
fresh workers; the exact quoted fallback label
`uses fresh workers for gone/hidden cases` is a Task 3 spike/fixture label,
not literal §0.8 wording. `workerMode:'fresh'` remains always available. **GO**
for reuse on the tested deterministic SID cases; **NO-GO** for shipping a reuse
default that fails a hidden-state comparison.

## GO / NO-GO summary and fixed fallbacks

- **GO:** FL-bit-5 masked comparison (`0x05->0x25`, `0x85->0xA5`);
  `SidModel`/`SidEngine` resource decode `0=6581`, `1=8580`,
  `2=8580-digiboost`; spawn order `-model <machine>` before `-sidmodel <id>`;
  snapshot `SidModel` restore; memory spaces `default`, `ram`, `io`, VICE
  bank names and `color` `$d800-$dbff` low-nibble semantics; 64 KiB reads;
  side-effect-free I/O read path with write-only-latch caveat; 32 sprite-mux
  store watchpoint candidates and 25 SID store watchpoints `$d400-$d418`;
  raster stop at cycle 0 for aligned boundaries; cumulative collision latch
  caveat; measured warp/fork/snapshot/restore/start/RSS figures; `-warp` and
  text `warp on`/`warp off` query/restore; repeated `UNDUMP` reuse with
  deterministic SID/audio state for tested cases.
- **NO-GO:** raw FL equality without masking; `-sidmodel` before `-model`;
  treating `ram` bank as color RAM; claiming SID writes are readable live
  oscillator state; ignoring the cumulative collision-latch caveat; treating
  per-frame collision reads as counts; treating the projected 500-trial time as
  measured; primary explicit warp without text-monitor query support (fixed
  fallback: actionable capability error); nondeterministic worker reuse (routed
  to fresh workers per §6.3.1; Task 3 label
  `uses fresh workers for gone/hidden cases`).
- All fixtures are portable and independent of the external PAC-MAN
  repository; provenance is recorded in the consuming test and in this spike.
