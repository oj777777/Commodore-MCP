<!-- SPDX-License-Identifier: GPL-3.0-or-later -->

# VICE 3.9 keyboard matrix feasibility spike

Date: 2026-12-16. Host: Linux x64 with Debian/Ubuntu VICE 3.9 package.

## Question

Can the public interfaces of VICE 3.9 drive the C64 CIA1 keyboard matrix so a
program that scans `$dc00` (row select, active-low) and reads `$dc01` (columns,
active-low) observes keys going down and up? This must be distinct from the
KERNAL keyboard buffer used by `type_text` / `KEYBOARD_FEED`.

## Environment and inventory

- `x64sc -version` reports `x64sc (VICE 3.9)`. The binary monitor `VICE_INFO`
  response during the probe reported version `3.9.0.0`, revision `0`.
- `strings /usr/bin/x64sc` and the installed VICE 3.9 manual
  `/usr/share/doc/vice/html/vice_13.html` list the binary monitor commands.
  The relevant ones are:
  - `0x72` `MON_RESPONSE_KEYBOARD_FEED` — "Add text to the keyboard buffer"
    (body is length + PETSCII).
  - `0x51`/`0x52` `RESOURCE_GET`/`RESOURCE_SET` — read/write named resources.
  - `0xa2` `JOYPORT_SET` — "Set the simulated joyport value" (2-byte port,
    2-byte value).
  - `0xb2` `USERPORT_SET`, `0x02` `MEM_SET`, `0xcc` `RESET`. There is no
    keyboard-matrix command in the command list.
- Resource inventory: `timeout 5 x64sc -limitcycles 1000 -dumpconfig
/tmp/opencode/vice-x64sc.conf` wrote 598 lines. The only keyboard-related
  resources were `KbdbufDelay`, `KbdStatusbar`, `KeymapIndex`, `KeymapPosFile`,
  `KeymapSymFile`, `KeymapUserPosFile`, `KeymapUserSymFile`,
  `KeyboardMapping`, `KeyboardType`, `KeySet1*`/`KeySet2*` (host-key to
  joystick mappings), and `JoyPort1Device`..`JoyPort10Device`. There is no
  matrix key-state or key-injection resource.
- The polling test program is a PRG at `$0810` (BASIC stub `10 SYS 2064`)
  that executes `sei`, sets CIA1 DDRA `$dc02 = $ff` and DDRB `$dc03 = $00`,
  then loops over the eight active-low row masks
  `fe fd fb f7 ef df bf 7f` (table at `$0840`), writes each to `$dc00`,
  reads `$dc01` into `$c000..$c007`, and reads `$dc00` back into
  `$c010..$c017`. IRQs are disabled so the KERNAL scanner does not drive
  `$dc00`. VICE was started headless with the binary monitor, stopped at
  `$0810`, and sampled at deterministic frame boundaries.

## Observed probes and bytes

All `columns` values are the eight stored `$dc01` reads, one per row mask in
the order `fe fd fb f7 ef df bf 7f`. `dc00` values are the stored `$dc00`
readbacks for the same rows. Unless noted, all eight rows are shown.

| Probe                                                                        | Observed `columns` (`$dc01` x8) | Observed `dc00` (x8) / other                                       | Result                                                                                                                                                     |
| ---------------------------------------------------------------------------- | ------------------------------- | ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Baseline, no input                                                           | `ff ff ff ff ff ff ff ff`       | `fe fd fb f7 ef df bf 7f`                                          | No keys closed; all columns high.                                                                                                                          |
| `KEYBOARD_FEED` (`0x72`) `"A"`                                               | `ff ff ff ff ff ff ff ff`       | keyboard buffer `$0277..` started `c1 00 00 ...`                   | Buffer received PETSCII `$c1`; matrix lines unchanged.                                                                                                     |
| `KEYBOARD_FEED` space (`$20`)                                                | `ff ff ff ff ff ff ff ff`       | `fe fd fb f7 ef df bf 7f`                                          | Buffer path only; matrix unchanged.                                                                                                                        |
| Text monitor `keybuf "b"`                                                    | `ff ff ff ff ff ff ff ff`       | `fe fd fb f7 ef df bf 7f`                                          | Same KERNAL buffer path; matrix unchanged.                                                                                                                 |
| `RESOURCE_GET` candidate names                                               | n/a                             | error `VICE rejected command 0x51: not exist (code 0x01).` for all | `KeyMatrix`, `KeyboardMatrix`, `KeyboardState`, `KeyState`, `KeyPressed`, `PressedKeys`, `KeysDown`, `KeyboardBuffer`, `KeyBuffer`, `Keybuf` do not exist. |
| `RESOURCE_SET` `KeymapIndex=1`, `KeyboardMapping=1`                          | `ff ff ff ff ff ff ff ff`       | `fe fd fb f7 ef df bf 7f`                                          | Configuration only; matrix unchanged. Restored afterwards.                                                                                                 |
| `MEM_SET` `$dc00/$dc01` (bank 0 main RAM)                                    | `ff ff ff ff ff ff ff ff`       | `fe fd fb f7 ef df bf 7f`                                          | Writes underlying RAM, not live CIA1 line state; matrix unchanged.                                                                                         |
| `JoyPort1Device=37`, `JoyPort2Device=37`, `JOYPORT_SET` both `$1f` (neutral) | `1f 1f 1f 1f 1f 1f 1f 1f`       | `1e 1d 1b 17 0f 1f 1f 1f`                                          | Device 37 changes/shunts the lines even at neutral; $dc01 upper bits read low (`$1f`, not `$ff`) on every row.                                             |
| `JOYPORT_SET` port 1 `$1e` (PB bit 0 low)                                    | `1e 1e 1e 1e 1e 1e 1e 1e`       | `1e 1d 1b 17 0f 1f 1f 1f`                                          | Same column low on every scanned row, not one (row,column) key.                                                                                            |
| `JOYPORT_SET` port 1 `$00`                                                   | `00 00 00 00 00 00 00 00`       | `1e 1d 1b 17 0f 1f 1f 1f`                                          | All column lines forced low on every row.                                                                                                                  |
| `JOYPORT_SET` port 1 neutral `$1f`, port 2 `$1e` (PA bit 0 low)              | `1f 1f 1f 1f 1f 1f 1f 1f`       | `1e 1c 1a 16 0e 1e 1e 1e`                                          | Row bit 0 forced low in `$dc00` regardless of selected row; cannot select one row per scan.                                                                |
| `JoyPort1Device=22` (Coplin keypad) + `JOYPORT_SET` port 1 `$00`             | `ff ff ff ff ff ff ff ff`       | n/a                                                                | Keypad device does not drive the matrix.                                                                                                                   |

After neutralising both simulated ports and restoring the original
`JoyPort1Device`/`JoyPort2Device` resources (default `1`), the matrix returned
to `ff ff ff ff ff ff ff ff`.

The same probe is preserved as a `REQUIRE_VICE=1`-gated integration test in
`src/main/vice/keyboardMatrix.integration.test.ts`; the spike transcript was
captured with:

```text
REQUIRE_VICE=1 npx vitest run src/main/vice/keyboardMatrix.integration.test.ts --no-file-parallelism
```

Observed transcript excerpt from the standalone probe run:

```text
[kbd-spike] version=3.9.0.0 revision=0
[kbd-spike] baseline columns=ff ff ff ff ff ff ff ff dc00=fe fd fb f7 ef df bf 7f io=f7 ff
[kbd-spike] KEYBOARD_FEED "A" columns=ff ff ff ff ff ff ff ff dc00=fe fd fb f7 ef df bf 7f io=fd ff
[kbd-spike] keyboard buffer $0277..=c1 00 00 00 ...
[kbd-spike] JOYPORT_SET neutral 1=$1f 2=$1f columns=1f 1f 1f 1f 1f 1f 1f 1f
[kbd-spike] JOYPORT_SET port1=$1e columns=1e 1e 1e 1e 1e 1e 1e 1e
[kbd-spike] JOYPORT_SET port2=$1e columns=1f 1f 1f 1f 1f 1f 1f 1f dc00=1e 1c 1a 16 0e 1e 1e 1e
[kbd-spike] JoyPort1Device=22 keypad + JOYPORT_SET port1=$00 columns=ff ff ff ff ff ff ff ff
[kbd-spike] RESOURCE_GET KeyMatrix failed: VICE rejected command 0x51: not exist (code 0x01).
[kbd-spike] RESOURCE_SET KeymapIndex/KeyboardMapping columns=ff ff ff ff ff ff ff ff
[kbd-spike] keybuf "b" columns=ff ff ff ff ff ff ff ff
[kbd-spike] MEM_SET $dc00/$dc01 (main RAM) columns=ff ff ff ff ff ff ff ff
```

## Conclusions and ruling

No verified public VICE 3.9 mechanism drives the CIA1 keyboard matrix.

- `KEYBOARD_FEED` (`0x72`) and text-monitor `keybuf` only fill the KERNAL
  keyboard buffer; a direct matrix scan still sees `ff ff ff ff ff ff ff ff`.
- No resource exposes or injects key state; candidate names return `not exist`
  (`0x01`), the dump-config inventory has no such resource, and keymap
  configuration writes do not change matrix reads.
- `JOYPORT_SET` with device 37 manipulates the shared CIA1 lines (and masks
  upper lines) but cannot represent a single active-low matrix (row, column)
  closure: port 1 forces a column low on every row, and port 2 forces row
  lines regardless of the selected row. It also changes joystick input and the
  matrix lines even when neutral, so it is **not** mapped as keyboard input.
  Joyport keypad devices do not drive the matrix either.
- A maintained VICE extension or patch exposing matrix injection would be
  needed for a real backend; none is available in scope. No supported backend
  is claimed.

Consequently `keyboard_matrix` is implemented as an honest capability tool
returning an unsupported result (`keyboardMatrixTool`, registered in 3.0.0,
static permission `emulator-control`, never batch-allowlisted).

**Historical note:** the 3.0.0 registration statement above is historical. In
4.0.0 this probe remains the basis of the MCP-014 **WONTFIX** ruling: the
tool stays structured unsupported (`{supported:false,machine,reason}`), and the
normative migration entry is recorded in [`../migration-v4.md`](../migration-v4.md)
(row `keyboard_matrix` and row `type_text`/keyboard) and in the manual keyboard matrix and limitations sections (manual section 9.1 and 9.19).
No raw matrix injection through `type_text` is supported on VICE 3.9. Every
schema-valid request on any
machine returns `{supported: false, machine, reason}` with a reason naming
VICE 3.9, `$dc00/$dc01`, `KEYBOARD_FEED`, `type_text` for KERNAL/BASIC input,
`joystick_input` for joystick-port programs, and this spike report. It never
fakes input, never starts an emulator, and `type_text` remains unchanged.
