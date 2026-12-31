<!-- SPDX-License-Identifier: GPL-3.0-or-later -->

# VICE 3.9 display geometry, crop and VIC-II geometry spike

Date: 2026-12-29. Host: Linux x64 with system VICE 3.9
(`x64sc`, `x128`, `xvic`, `xpet`, `xplus4`; `x64sc --version` reports
`x64sc (VICE 3.9)`).

This spike records **probe observations** only. The public crop modes,
defaults, errors and C128 fallback are fixed by `docs/ROADMAP_V4.md` §0.3,
§5.2.2 and §0.8; they are not reopened here. Every fixture value is a VICE 3.9
observation or a fixed contract value copied from those sections as noted
below.

## VICE 3.9 `DISPLAY_GET` probes (all six machine/standard combinations)

Each machine was started headless with the binary monitor on an ephemeral
loopback port, a unique temporary `HOME`/`XDG_CONFIG_HOME` (a read-only symlink
to the installed VICE ROM tree), `SDL_VIDEODRIVER=dummy`,
`SDL_AUDIODRIVER=dummy`, and cleanup in `finally`. The binary monitor request
for `DISPLAY_GET` (`0x84`) was body `[0x01, 0x00]` (VIC-II, indexed 8-bit).

Exact observed command lines (ports allocated by the probe):

```text
x64sc -console -binarymonitor -binarymonitoraddress ip4://127.0.0.1:39443 -pal -sound -sounddev dummy
x64sc -console -binarymonitor -binarymonitoraddress ip4://127.0.0.1:42511 -ntsc -sound -sounddev dummy
x128 -console -binarymonitor -binarymonitoraddress ip4://127.0.0.1:43945 -pal -sound -sounddev dummy
x128 -console -binarymonitor -binarymonitoraddress ip4://127.0.0.1:33031 -pal -VICIIborders 3 -sound -sounddev dummy
xvic -console -binarymonitor -binarymonitoraddress ip4://127.0.0.1:36191 -sound -sounddev dummy
xpet -console -binarymonitor -binarymonitoraddress ip4://127.0.0.1:33581 -sound -sounddev dummy
xplus4 -console -binarymonitor -binarymonitoraddress ip4://127.0.0.1:43383 -sound -sounddev dummy
```

`DISPLAY_GET` response body layout observed identically on all machines:
`infoLength` (`uint32`, 13), `debugWidth`/`debugHeight` (`uint16`),
`offsetX`/`offsetY` (`uint16`), `innerWidth`/`innerHeight` (`uint16`),
bits-per-pixel (`uint8`, 8), `bufferLength` (`uint32`), followed by indexed
pixels. The raw observed headers and pixel extents were:

```text
c64-pal   {"infoLength":13,"debugWidth":504,"debugHeight":312,"offsetX":136,"offsetY":51,"innerWidth":320,"innerHeight":200,"bitsPerPixel":8,"bufferLength":157248,"bodyLength":157265,"pixelBytesPresent":157244}
c64-ntsc  {"infoLength":13,"debugWidth":520,"debugHeight":263,"offsetX":136,"offsetY":31,"innerWidth":320,"innerHeight":200,"bitsPerPixel":8,"bufferLength":136760,"bodyLength":136777,"pixelBytesPresent":136756}
c128-pal  {"infoLength":13,"debugWidth":384,"debugHeight":272,"offsetX":0,"offsetY":0,"innerWidth":384,"innerHeight":272,"bitsPerPixel":8,"bufferLength":104448,"bodyLength":104465,"pixelBytesPresent":104444}
c128-pal-borders3 {"infoLength":13,"debugWidth":320,"debugHeight":200,"offsetX":0,"offsetY":0,"innerWidth":320,"innerHeight":200,"bitsPerPixel":8,"bufferLength":64000,"bodyLength":64017,"pixelBytesPresent":63996}
vic20     {"infoLength":13,"debugWidth":568,"debugHeight":284,"offsetX":0,"offsetY":0,"innerWidth":568,"innerHeight":284,"bitsPerPixel":8,"bufferLength":161312,"bodyLength":161329,"pixelBytesPresent":161308}
pet       {"infoLength":13,"debugWidth":704,"debugHeight":266,"offsetX":0,"offsetY":0,"innerWidth":704,"innerHeight":266,"bitsPerPixel":8,"bufferLength":187264,"bodyLength":187281,"pixelBytesPresent":187260}
plus4     {"infoLength":13,"debugWidth":384,"debugHeight":288,"offsetX":0,"offsetY":0,"innerWidth":384,"innerHeight":288,"bitsPerPixel":8,"bufferLength":110592,"bodyLength":110609,"pixelBytesPresent":110588}
```

Observed VICE 3.9 response quirk: `bodyLength = 12 + 4 + 13 + 4 +
(frameBytes - 4)`, i.e. the last 4 bytes of the declared `frameBytes`
(`debugWidth * debugHeight`) are absent from the response body;
`pixelBytesPresent = frameBytes - 4` on every machine. The raw pixel buffer
was traversed row by row with stride `debugWidth` after zero-padding those 4
missing bytes, matching the existing `decodeDisplay` pad-with-black behavior.
The six display header fixture records
(`tests/fixtures/v4/display-headers.json`) contain exactly these raw values
and label each `observationSource` as a VICE 3.9 probe observation, not a
contract choice. Fixed defaults from §0.3/§5.2.2 are `standard` for
`c64-pal`, `c64-ntsc` and `c128-pal`, and `native` for `vic20`, `pet` and
`plus4`.

### Accepted header dimension validation rules

The crop resolver must validate the consumed header before producing a crop
and return a structured capability error on any mismatch instead of silently
cropping the wrong region (fixed contract §5.2.2):

- `infoLength` must be `13`; bits-per-pixel must be `8`.
- `bufferLength` must be at least `debugWidth * debugHeight`; missing trailing
  bytes are padded, never treated as a different geometry.
- Accepted dimensions (the only values observed and accepted) are:

| Machine / mode                          | debug     | offset     | inner     |
| --------------------------------------- | --------- | ---------- | --------- |
| C64 PAL                                 | `504×312` | `(136,51)` | `320×200` |
| C64 NTSC                                | `520×263` | `(136,31)` | `320×200` |
| C128 PAL native / `legacy` / `full`     | `384×272` | `(0,0)`    | `384×272` |
| C128 PAL `standard` (`-VICIIborders 3`) | `320×200` | `(0,0)`    | `320×200` |
| VIC-20                                  | `568×284` | `(0,0)`    | `568×284` |
| PET                                     | `704×266` | `(0,0)`    | `704×266` |
| Plus4                                   | `384×288` | `(0,0)`    | `384×288` |

Any other header dimension, offset or inner extent is an unexpected header
dimension and must produce the structured capability error; it must never be
cropped with a guessed offset. C128 `standard` only uses the `320×200`
header when `-VICIIborders 3` is in effect; the normal-border header remains
the `384×272` native window.

## Pixel row traversal: PAL and NTSC

A small 64tass-compiled C64 test program (`10 SYS 2064` at `$0810`) filled
screen RAM with spaces, set border black, and changed background `$d021` at
raster-line checkpoints `$d012 = 40, 100, 150, 200, 250, 252`. It was started
with `-autostart` and captured with `DISPLAY_GET` after two seconds:

```text
64tass -a -q -o /tmp/opencode/probes/bands.prg /tmp/opencode/probes/bands.asm
x64sc -console -binarymonitor -binarymonitoraddress ip4://127.0.0.1:<port> -pal -autostart /tmp/opencode/probes/bands.prg -sound -sounddev dummy
x64sc -console -binarymonitor -binarymonitoraddress ip4://127.0.0.1:<port> -ntsc -autostart /tmp/opencode/probes/bands.prg -sound -sounddev dummy
```

Raw center-pixel row runs observed in the `504×312` PAL and `520×263` NTSC
buffers (`y:first-last:color`, colors are background indices):

```text
pal-bands  [[0,49,0],[50,98,1],[99,148,2],[149,198,3],[199,248,4],[249,249,5],[250,311,0]]
ntsc-bands [[0,30,0],[31,79,1],[80,129,2],[130,179,3],[180,229,4],[230,230,5],[231,262,0]]
```

PAL observations:

- Active debug rows are `50..249` (200 rows); debug row 50 corresponds to
  nominal raster line 51 (`$d012=100` transition at debug row 99,
  `150→149`, `200→199`, `250→249`, i.e. debug row = `$d012` line − 1).
- `standard` top is `header.offsetY - 1 = 50` (nominal raster line 51),
  rows `50..249`, `bottomRasterLine = 250`.
- `legacy` top is `header.offsetY = 51` (nominal raster lines 52..251, debug
  rows `51..250`), `bottomRasterLine = 251`.
- `active` uses the standard top when `RSEL=1`; with `RSEL=0` it starts at
  standard top + 4 (nominal raster line 55, debug row 54) and is `320×192`,
  bottom `246`.
- `full` is the raw `504×312` buffer with null raster lines.

NTSC observations:

- Active debug rows are `31..230` (200 rows), matching
  `header.offsetY = 31` and `innerHeight = 200`; transitions scheduled at
  `$d012 = 100, 150, 200, 250` appeared at debug rows `80, 130, 180, 230`
  (observed offset −20 in this VICE display buffer; the raw active window
  is still rows 31..230).
- Fixed §5.2.2 metadata: `standard` and `legacy` top = consumed
  `header.offsetY = 31`, rows `31..230`, `bottomRasterLine = 230`; `active`
  with `RSEL=0` is `320×192` with top `standard + 4 = 35` (debug row 35,
  bottom `226`); `full` is raw `520×263` with null raster lines.
- The NTSC absolute traversal evidence is the observed row bands above and
  is recorded machine-readably in `tests/fixtures/v4/vic-geometry-fixtures.json`
  under `visibleWindows.ntsc.rowTraversal`.

## C128 `-VICIIborders 3` alignment probe and verdict

Both C128 probes used the same `x128 -pal` binary and Booting screenshot;
the only difference is the VICE 3.9 flag `-VICIIborders 3` (border mode
`none`). Without the flag the raw header was `384×272` offset `(0,0)` inner
`384×272`; with the flag it was `320×200` offset `(0,0)` inner `320×200`
(see exact commands/headers above). Row-by-row comparison found:

- Normal `384×272` capture active 40-column window: `x=32..351`, `y=35..234`,
  exactly `320×200` pixels (border color 13 occupied rows 0..34 and 235..271
  and columns 0..31 / 352..383).
- `-VICIIborders 3` capture: all `63996` present pixel bytes matched the
  normal capture's active region at `(32,35)` with **0 differing bytes**;
  SHA-256 of both present regions is
  `ff3ee6f88391e46ca220b2944a966c26fa85efdbffb99bba365c061498a9bb61`.
  The only 4 differing bytes are the final 4 bytes missing from the VICE
  response body (padded black), not an image shift or scale.
- Therefore the `320×200` VIC-IIe 40-column pixel window alignment is
  **verified**: no scaling, no one-line shift, and the borderless buffer is
  exactly the active 40-column × 200-line pixel region of the native window.

Machine-readable fixture:

```text
c128StandardAlignment: GO
c128StandardAlignmentEvidence: "VICE 3.9 x128 -pal -VICIIborders 3 DISPLAY_GET returned debug 320x200 offset(0,0) inner 320x200; all 63996 present pixel bytes matched the active 320x200 region at (32,35) of the 384x272 x128 -pal normal-border probe (SHA-256 ff3ee6f88391e46ca220b2944a966c26fa85efdbffb99bba365c061498a9bb61)."
c128StandardSpawnArgs: ["-VICIIborders", "3"]
```

If this alignment were ever not proven (or the runtime header did not match
the accepted `320×200` borderless header), the fixed §0.8 fallback applies:
`crop:'standard'` returns the documented structured capability error telling
callers to use `legacy` or `full`; there is no silent alternate crop and no
image is ever mislabeled 320×200. The C128 `legacy` and `full` views remain
the native `384×272` window; `active` is `304×192` (38 columns × 24 rows)
inside the normalized window, with VDC 80-column unsupported/capability
warning per §5.2.2.

## CSEL and RSEL observations

A 64tass C64 PAL probe filled screen RAM with spaces/color 1 and placed solid
screen-code `$a0` cells only at selected matrix positions, then set
`$d011`/`$d016` and captured `DISPLAY_GET`. Representative exact commands
(ephemeral ports; all probes used the same headless template):

```text
64tass -a -q -o /tmp/opencode/probes/csel1.prg /tmp/opencode/probes/csel1.asm
64tass -a -q -o /tmp/opencode/probes/csel0.prg /tmp/opencode/probes/csel0.asm
x64sc -console -binarymonitor -binarymonitoraddress ip4://127.0.0.1:<port> -pal -autostart /tmp/opencode/probes/csel1.prg -sound -sounddev dummy
x64sc -console -binarymonitor -binarymonitoraddress ip4://127.0.0.1:<port> -pal -autostart /tmp/opencode/probes/csel0.prg -sound -sounddev dummy
```

With `$d011=$1b` (DEN=1, RSEL=1, YSCROLL=3), `$d016=$08` (CSEL=1) and solid
cells at matrix columns 0, 2, 37, 39, the inner 320-pixel row was:

```text
csel1 inner row runs: [0,7]=white(col0), [8,15]=background(col1),
  [16,23]=white(col2), [24,295]=background, [296,303]=white(col37),
  [304,311]=background(col38), [312,319]=white(col39)
```

With the same screen data and `$d016=$00` (CSEL=0):

```text
csel0 inner row runs: [0,6]=border, [7,7]=white(col0 residual pixel),
  [8,15]=background(col1), [16,23]=white(col2), [24,295]=background,
  [296,303]=white(col37), [304,310]=background(col38),
  [311,319]=border
```

Thus CSEL=0 displays the 38-column slice spanning 304 pixels (inner x=7..310
in the fixed 320 crop), with first/last columns not displayed; columns 1..38
are the visible matrix columns with a 40-byte logical row stride. Fixture
metadata (fixed §0.3/§5.2.2 contract):

```text
CSEL=0: colStart:1, colCount:38, cols:38, stride:40
CSEL=1: colStart:0, colCount:40, cols:40, stride:40
```

RSEL probe (`$d011=$1b` RSEL=1 vs `$d011=$13` RSEL=0; rows 0, 1, 23, 24
filled solid across the screen):

- `RSEL=1`: all 25 logical rows visible; the inner crop showed row 0 from
  pixel row 0 and row 24 through row 199 (200 visible scanlines).
- `RSEL=0`: top 4 lines of row 0 and bottom 4 lines of row 24 were replaced
  by border (inner crop with the legacy one-line offset showed border rows
  0..2 at top and 195..199 at bottom; with the standard top and `active`
  offset +4 the visible region is the contract's 192 rows starting at
  standard top + 4). Logical `rows` remain 25, `visibleRows:24` per §5.2.1/
  §0.3; `active` crop for `RSEL=0` is `320×192` (see fixture
  `rsel.rsel0 = { rows:25, visibleRows:24, row0VisibleLines:4, row24VisibleLines:4 }`).

`$d011`/`$d016` raw register mode mapping (DEN, RSEL, CSEL, scroll and
bitmap/MCM/ECM flags) remains the shared decoder contract of §5.2.1 and is
not changed by this display spike; the probe observed `$d011=$1b`/`$d011=$13`
and `$d016=$08`/`$d016=$00` as set.

## Non-VIC native machines

Observed `DISPLAY_GET` headers confirmed true native dimensions for all three
non-VIC machines: VIC-20 `568×284`, PET `704×266`, Plus4 `384×288`, each with
offset `(0,0)` and inner equal to debug dimensions. Fixed contract §0.3/
§5.2.2:

- `crop:'native'` is the only accepted mode and is the omitted default;
  result metadata is `crop.mode:'native'`, `topRasterLine:null`,
  `bottomRasterLine:null`; sidecar `rasterWindow:null`.
- `standard`, `legacy`, `active` and `full` are rejected actionably for
  VIC-20, PET and Plus4; the resolver never returns a mislabeled `320×200`
  image for them. `capture_region` keeps its capability error on non-C64/C128.
- Fixture records: `nonVicNative.vic20 = 568×284`, `pet = 704×266`,
  `plus4 = 384×288`, each with `crop:'native'` and `rejectedCrops:
['standard','legacy','active','full']`.

## Sprite geometry PAL/NTSC probes

A C64 test program enabled solid `24×21` sprites (data `$ff` at `$2000`,
pointer `$80`, screen at `$0400`, bank 0) at boundary coordinates and
captured the standard 320×200 crop on both `x64sc -pal` and `x64sc -ntsc`.
Exact command template (ephemeral ports; matching the six-machine template):

```text
x64sc -console -binarymonitor -binarymonitoraddress ip4://127.0.0.1:<port> -pal -autostart /tmp/opencode/probes/pal-sprites-rsel1.prg -sound -sounddev dummy
x64sc -console -binarymonitor -binarymonitoraddress ip4://127.0.0.1:<port> -ntsc -autostart /tmp/opencode/probes/ntsc-sprites-rsel1.prg -sound -sounddev dummy
```

Observed standard-crop bounding boxes (minimum/maximum pixel, count) on both
PAL and NTSC were identical:

| Sprite coordinate test | Observed standard-crop bbox / count               |
| ---------------------- | ------------------------------------------------- |
| `x=24,y=50` (RSEL=1)   | `[0,0,23,20]`, 504 pixels (full 24×21)            |
| `x=343,y=100`          | `[319,50,319,70]`, 21 pixels (right edge clipped) |
| `x=23,y=150`           | `[0,100,22,120]`, 483 pixels (left edge clipped)  |
| `y=49` (x=60)          | `[36,0,59,19]`, 480 pixels (top 20 rows)          |
| `y=229` (x=100)        | `[76,179,99,199]`, 504 pixels (full bottom row)   |
| `y=230` (x=140)        | `[116,180,139,199]`, 480 pixels (bottom 20 rows)  |
| `y=249` (x=180)        | `[156,199,179,199]`, 24 pixels (one row)          |
| `y=250` (x=220)        | no pixels                                         |
| RSEL=0 `y=54` (x=24)   | `[0,4,23,24]`, 504 pixels                         |
| RSEL=0 `y=53` (x=60)   | `[36,4,59,23]`, 480 pixels                        |
| RSEL=0 `y=245` (x=100) | `[76,195,99,195]`, 24 pixels                      |
| RSEL=0 `y=246` (x=140) | no pixels                                         |
| RSEL=0 `y=244` (x=220) | `[196,194,219,195]`, 48 pixels                    |

The probe confirms the sprite coordinate convention: first visible sprite
line is `y+1` (offset `1`), visible sprite x window is `24..343` (`x=24`,
width `320`), visible sprite y window is `50..249` (height `200`) for the
25-row display (`RSEL=1`) and `54..245` (height `192`) for `RSEL=0`. These
observed values are identical on PAL and NTSC in VICE 3.9; the per-standard
coordinate-wrap limits consumed by `sprite_conflicts`/`sprite_mux_check`
remain `maxX=504` PAL and `maxX=512` NTSC with `maxY=256`, as already pinned
by the baseline real-VICE sprite geometry test. The fixture
`vic-geometry-fixtures.json.spriteGeometry` records both standards with
these observed window values and limits.

## Limits and protocol notes

- Observation environment: system VICE 3.9 binaries with real ROM data; no
  new dependencies, no source changes, no standalone repository changes.
- VICE 3.9 `DISPLAY_GET` body omits the final 4 pixel bytes even though
  `bufferLength = debugWidth * debugHeight`; row traversal pads those bytes
  black as the existing client does. The header itself is complete.
- Debug buffer row indices are VICE display-buffer coordinates; the PAL and
  NTSC raw band traversals above are recorded verbatim. The public
  `topRasterLine`/`bottomRasterLine` values stay the fixed §5.2.2 contract
  values in the fixture and are not renegotiated by probe quirks.
- Ephemeral loopback ports and temporary HOME/XDG paths were cleaned up in
  every probe `finally`; no VICE child was left running.

## GO / NO-GO rulings and fixed fallback

- **GO — display headers and validation:** all six machine/standard
  `DISPLAY_GET` probes matched the exact accepted dimensions/offsets/inner
  values (`504×312`, `520×263`, `384×272`, `568×284`, `704×266`, `384×288`)
  and the accepted header validation rules above are complete. Unexpected
  header dimensions return the structured capability error, never a guessed
  crop.
- **GO — C128 standard alignment:** `x128 -pal -VICIIborders 3` returned
  `320×200` offset `(0,0)` and matched the native `384×272` active 40-column
  window pixel-for-pixel (all 63996 present bytes, SHA-256 match). Fixed
  fallback if this capability is unavailable at runtime: `crop:'standard'`
  returns the documented structured capability error telling callers to use
  `legacy` or `full`; no silent alternate crop, never mislabeled 320×200.
- **GO — CSEL/RSEL metadata:** CSEL=0 exposes columns 1..38 with stride 40
  (`colStart:1`, `colCount:38`, `stride:40`); RSEL=0 keeps 25 logical rows
  with `visibleRows:24` and `320×192` active pixels (row 0 bottom 4 lines,
  row 24 top 4 lines); RSEL=1 exposes 25 rows / 200 lines.
- **GO — non-VIC native windows:** VIC-20 `568×284`, PET `704×266`, Plus4
  `384×288` are true native dimensions with `defaultCrop:'native'`;
  `standard`/`legacy`/`active`/`full` are rejected actionably and never
  mislabeled.
- **GO — PAL/NTSC traversal and sprite geometry:** PAL standard/legacy row
  offsets and NTSC row traversal are recorded, and PAL/NTSC sprite window
  probe fixtures are complete.
- **NO-GO — silent alternate crops:** accepting unexpected header dimensions,
  pretending non-VIC or C128 standard captures are `320×200`, or
  substituting a silent crop when alignment is unproven is rejected. The
  fixed retreat is the structured capability error from §0.8: use `legacy`
  or `full` for C128, native only for non-VIC machines, and no silent
  alternate fallback.
