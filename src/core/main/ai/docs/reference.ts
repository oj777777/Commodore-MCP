// SPDX-License-Identifier: GPL-3.0-or-later

/**
 * Bundled machine and toolchain reference for the agent's `search_docs` tool.
 *
 * Plain data only: no imports and no side effects, so the client never
 * accidentally pulls main-process code and tests can inspect it directly.
 */
export interface DocSection {
  id: string
  title: string
  aliases: string[]
  text: string
}

export const REFERENCE_SECTIONS: DocSection[] = [
  {
    id: 'c64-memory-map',
    title: 'C64 memory map',
    aliases: ['memory map', 'memory', 'ram', 'rom', 'zero page', 'zeropage', 'stack'],
    text: [
      'C64 address space (16-bit, $0000-$ffff):',
      '$0000-$00ff zero page (fast RAM; BASIC and KERNAL workspace, CHRGET at $0073).',
      '$0100-$01ff 6502 stack.',
      '$0200-$03ff KERNAL/BASIC workspace and vectors.',
      '$0400-$07ff default screen RAM (1000 bytes).',
      '$0801 standard BASIC program start (PRG load address).',
      '$0801-$9fff BASIC RAM (free for programs; the BASIC ROM is banked over $a000).',
      '$a000-$bfff BASIC ROM.',
      '$c000-$cfff free RAM (4 KiB).',
      '$d000-$dfff I/O: VIC-II $d000, SID $d400, colour RAM $d800, CIA1 $dc00, CIA2 $dd00.',
      '$e000-$ffff KERNAL ROM (jump table at $ff81-$fff3).',
      'The $01 processor port controls ROM/I/O banking: $37 = default (BASIC, KERNAL, I/O).'
    ].join('\n')
  },
  {
    id: 'vic2-registers',
    title: 'VIC-II registers ($d000-$d02e)',
    aliases: [
      'vic',
      'vic-ii',
      'video',
      'border',
      'background',
      'raster',
      'irq',
      '$d000',
      '$d011',
      '$d012',
      '$d015',
      '$d016',
      '$d018',
      '$d019',
      '$d01a',
      '$d020',
      '$d021'
    ],
    text: [
      'VIC-II registers live at $d000-$d02e (mirrored every $40 bytes up to $d3ff).',
      '$d000/$d001 sprite 0 X/Y; $d002-$d00f sprite 1-7 X/Y (X MSB in $d010).',
      '$d011 control 1: raster compare MSB, screen blank, 24/25 rows, y-scroll, text/bitmap mode.',
      '$d012 raster counter / raster compare low byte.',
      '$d013/$d014 light pen X/Y.',
      '$d015 sprite enable mask (bit 0 = sprite 0).',
      '$d016 control 2: x-scroll, 38/40 columns, multicolour mode, reset bit.',
      '$d017 sprite y-expansion mask; $d01b sprite priority; $d01c sprite multicolour;',
      '$d01d sprite x-expansion; $d01e sprite-sprite collision; $d01f sprite-data collision.',
      '$d018 memory pointers: video matrix (high nibble) and character/bitmap base (low nibble).',
      '$d019 IRQ flag register (raster, sprite-data, sprite-sprite, light pen); writing 1 clears.',
      '$d01a IRQ mask register: bit 0 raster, bit 1 sprite-data, bit 2 sprite-sprite, bit 3 light pen.',
      '$d020 border colour (0-15).',
      '$d021 background colour 0 (0-15); $d022-$d024 background colours 1-3 (multicolour text).',
      '$d025/$d026 sprite multicolour 0/1; $d027-$d02e sprite 0-7 colours.',
      'Colours are 4-bit VIC-II palette indices (0 black, 1 white, 2 red, 5 green, 6 blue, 14 light blue).',
      'The raster IRQ compares $d012 with the current raster line; acknowledge by writing $d019.'
    ].join('\n')
  },
  {
    id: 'sprite-pointers',
    title: 'Sprite pointers ($07f8-$07ff)',
    aliases: ['sprite', 'sprites', 'sprite pointer', 'sprite pointers', '$07f8', '$07ff'],
    text: [
      'The eight sprite shape pointers are the last eight bytes of screen RAM:',
      '$07f8-$07ff for the default screen at $0400 (sprite 0-7).',
      'Each pointer is a sprite data block number: data address = VIC bank base + pointer * 64.',
      'With the default VIC bank $0000-$3fff, pointer 0x20 means data at $0800, pointer 0x40 at $1000.',
      'Enable sprites through $d015, position them with $d000/$d001 and set colours in $d027-$d02e.',
      'If the screen moves, the pointer table moves with it: screen base + $03f8.'
    ].join('\n')
  },
  {
    id: 'sid-registers',
    title: 'SID registers ($d400-$d41c)',
    aliases: ['sid', 'sound', 'audio', 'music', 'voice', '$d400', '$d418', '$d41c'],
    text: [
      'SID (6581/8580) registers are at $d400-$d41c; each of the three voices uses 7 bytes.',
      'Voice 1 $d400-$d406, voice 2 $d407-$d40d, voice 3 $d40e-$d414:',
      'frequency low/high, pulse width low/high, control register, attack/decay, sustain/release.',
      'Control register bits: 0 gate, 1 sync, 2 ring mod, 3 test, 4 triangle, 5 sawtooth,',
      '6 pulse, 7 noise.',
      '$d415 filter cutoff low, $d416 cutoff high, $d417 resonance/routing, $d418 volume/filter mode.',
      '$d419/$d41a POTX/POTY (read-only paddle inputs), $d41b OSC3, $d41c ENV3.',
      '$d418 bit 4 is filter select; bit 7 disconnects voice 3 from the audio output (used for samples).'
    ].join('\n')
  },
  {
    id: 'cia-registers',
    title: 'CIA1 and CIA2 ($dc00/$dd00)',
    aliases: [
      'cia',
      'cia1',
      'cia2',
      'timer',
      'timers',
      'irq',
      'nmi',
      'vic bank',
      '$dc00',
      '$dd00',
      '$dc0d',
      '$dd0d'
    ],
    text: [
      'CIA1 is at $dc00-$dc0f; CIA2 is at $dd00-$dd0f. Registers repeat every 16 bytes.',
      'Per CIA: $+0 port A, $+1 port B, $+2/$+3 timer A low/high, $+4/$+5 timer B low/high,',
      '$+6 TOD tenths, $+7 TOD seconds, $+8 TOD minutes, $+9 TOD hours,',
      '$+a serial shift, $+b interrupt control, $+c control register, $+d interrupt status.',
      'CIA1 port A ($dc00) is the keyboard matrix column select; port B ($dc01) reads rows.',
      'CIA1 timer A generates the 60 Hz IRQ (jiffy clock); the KERNAL IRQ vector is $0314/$0315.',
      'CIA1 interrupt control ($dc0d): write $7f to clear, $81 enables timer A IRQ, bit 7 set = enabled.',
      'CIA2 port A ($dd00) bits 0-1 select the VIC-II bank: 00 = $c000, 01 = $8000, 10 = $4000, 11 = $0000.',
      'CIA2 port A bits 3-5 are the serial bus; CIA2 port B is the user port.',
      'CIA2 timer A is one NMI source (not the RESTORE key, which is separate); the NMI vector is $0318/$0319.',
      'CIA2 interrupt control ($dd0d) masks NMI sources; timer B is often used for raster timing.'
    ].join('\n')
  },
  {
    id: 'screen-and-color-ram',
    title: 'Screen and colour RAM ($0400, $d800)',
    aliases: [
      'screen',
      'screen ram',
      'screen memory',
      'color ram',
      'colour ram',
      'colors',
      'colours',
      '$0400',
      '$d800'
    ],
    text: [
      'Default screen RAM is $0400-$07e7 (40 columns x 25 rows = 1000 bytes; $07e8-$07ff hold sprite pointers).',
      'Each screen byte is a PETSCII/screen code; the high bit selects reverse video in text mode.',
      'Colour RAM is $d800-$dbe7: one 4-bit foreground colour per screen cell.',
      'Colour RAM is only 4 bits wide; reading returns the low nibble in bits 0-3, upper bits are undefined.',
      'The VIC-II video matrix base is set by $d018 bits 4-7, e.g. $14 = screen at $0400, chars at $1000.',
      'In bitmap mode the screen RAM holds the two colour nibbles per 8x8 cell instead of character codes.',
      'The KERNAL clears the screen with CHROUT $93 or by filling $0400 with $20 and $d800 with the current colour.'
    ].join('\n')
  },
  {
    id: 'kernal-routines',
    title: 'KERNAL routines',
    aliases: [
      'kernal',
      'chrout',
      'chrin',
      'getin',
      'clrchn',
      'setlfs',
      'setnam',
      'load',
      'save',
      '$ffd2',
      '$ffcf',
      '$ffe4',
      '$ffcc',
      '$ffba',
      '$ffbd',
      '$ffd5',
      '$ffd8'
    ],
    text: [
      'Stable KERNAL jump-table entry points (call with JSR):',
      'CHROUT $ffd2: output the character in A to the current output channel (screen or open file).',
      'CHRIN $ffcf: input one character from the current input channel into A.',
      'GETIN $ffe4: non-blocking keyboard read; returns 0 in A when no key is waiting.',
      'CLRCHN $ffcc: restore the default input/output channels after OPEN/CLOSE.',
      'SETLFS $ffba: set logical file, device and secondary address (A=logical, X=device, Y=secondary).',
      'SETNAM $ffbd: set the filename; A=length, X/Y=pointer to the PETSCII name (A=0 for none).',
      'LOAD $ffd5: load a file; A=0 load, A=1 verify, X/Y=address (0 = file header address).',
      'SAVE $ffd8: save memory; A=0, X/Y=start address, then store end address in $ae/$af.',
      'OPEN $ffc0, CLOSE $ffc3, CHKIN $ffc6 and CHKOUT $ffc9 manage logical files.',
      'PLOT $fff0 sets/reads the cursor position; SCNKEY $ff9f scans the keyboard matrix.'
    ].join('\n')
  },
  {
    id: 'basic-entry-vectors',
    title: 'BASIC entry and vectors ($0801)',
    aliases: [
      'basic',
      'basic start',
      'basic program',
      'vectors',
      'sys',
      'run',
      '$0801',
      '$0314',
      '$0318'
    ],
    text: [
      'A C64 BASIC PRG normally loads at $0801 (the load address stored in the first two PRG bytes).',
      'Program layout: two-byte link to the next line, two-byte line number, tokenised statements,',
      'terminated by a zero link. The next line follows immediately; the end marker is 00 00.',
      'Start a machine-code program from BASIC with SYS <decimal or address expression>, e.g. SYS 2064 for $0810.',
      'BASIC ROM occupies $a000-$bfff; the BASIC command loop is reached through the KERNAL.',
      'RAM vectors: $0314/$0315 IRQ handler, $0316/$0317 BRK handler, $0318/$0319 NMI handler.',
      'USR function vector: $0310/$0311; jump through it with JMP ($0310).',
      'The KERNAL jiffy clock is at $a0-$a2 (TI$), and the current cursor row/column are at $d6/$d3.'
    ].join('\n')
  },
  {
    id: 'assembler-directives',
    title: 'Assembler directives (64tass, KickAss, ACME)',
    aliases: [
      '64tass',
      'tass64',
      'kickass',
      'kick assembler',
      'acme',
      'directives',
      'assembler',
      'pseudo op',
      'pseudo-op',
      'org',
      'byte',
      'word',
      'text',
      'macro',
      'incbin'
    ],
    text: [
      'This studio builds 64tass projects; the reference also covers KickAss and ACME syntax.',
      '64tass: set the program counter with `* = $0801`; emit bytes with `.byte`, words with `.word`,',
      'text with `.text "HELLO"`, and include binaries with `.binary "file"`.',
      '64tass defines labels as `name = value` or `name:`; local labels start with a dot;',
      '`.macro name ... .endmacro` declares macros, and `-a` emits a C64 PRG with a load address.',
      'KickAss: `.pc = $0801` sets the PC; `.byte`, `.word`, `.text`, `.fill`, `.import`,',
      '`.macro name() { ... }`, and `!byte`/`!word` are also accepted. Labels use `label:`.',
      'ACME: `!to "out.prg", cbm` writes a PRG; `!byte`, `!word`, `!text`, `!fill`, `!bin`,',
      '`!macro name { ... }`, and `* = $0801` set the PC.',
      'KickAss uses `//` line and `/* */` block comments; 64tass and ACME use `;`.',
      'All three support `$` hexadecimal and `%` binary literals.'
    ].join('\n')
  }
]
