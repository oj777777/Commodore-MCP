// SPDX-License-Identifier: GPL-3.0-or-later

/** A single 8-bit-per-channel RGB colour. */
export interface Rgb {
  r: number
  g: number
  b: number
}

/**
 * The exact 16-colour Commodore 64 palette (Pepto), indexed 0-15.
 * Asset files store palette indices, never freestyle colour values.
 */
export const C64_PALETTE: readonly Rgb[] = [
  { r: 0x00, g: 0x00, b: 0x00 }, // 0 black
  { r: 0xff, g: 0xff, b: 0xff }, // 1 white
  { r: 0x68, g: 0x37, b: 0x2b }, // 2 red
  { r: 0x70, g: 0xa4, b: 0xb2 }, // 3 cyan
  { r: 0x6f, g: 0x3d, b: 0x86 }, // 4 purple
  { r: 0x58, g: 0x8d, b: 0x43 }, // 5 green
  { r: 0x35, g: 0x28, b: 0x79 }, // 6 blue
  { r: 0xb8, g: 0xc7, b: 0x6f }, // 7 yellow
  { r: 0x6f, g: 0x4f, b: 0x25 }, // 8 orange
  { r: 0x43, g: 0x39, b: 0x00 }, // 9 brown
  { r: 0x9a, g: 0x67, b: 0x59 }, // 10 light red
  { r: 0x44, g: 0x44, b: 0x44 }, // 11 dark grey
  { r: 0x6c, g: 0x6c, b: 0x6c }, // 12 grey
  { r: 0x9a, g: 0xd2, b: 0x84 }, // 13 light green
  { r: 0x6c, g: 0x5e, b: 0xb5 }, // 14 light blue
  { r: 0x95, g: 0x95, b: 0x95 } // 15 light grey
]
