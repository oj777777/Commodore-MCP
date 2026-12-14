// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { C64_PALETTE } from '../../../shared/c64/palette'
import { encodePng } from '../client'

/** The rendered charset PNG plus per-glyph hashes and comparison statistics. */
export interface CharsetRenderResult {
  png: Buffer
  width: number
  height: number
  hashes: string[]
  blank: number
  allFF: number
  duplicates: number[][]
  differing: number[]
  similarity?: number
}

const GLYPH_COUNT = 256
const GLYPH_BYTES = 8
const GLYPH_WIDTH = 8
const GLYPH_HEIGHT = 8
const COLUMNS = 16
const ROWS = 16
const CANVAS_WIDTH = COLUMNS * GLYPH_WIDTH
const CANVAS_HEIGHT = ROWS * GLYPH_HEIGHT
const MIN_SCALE = 1
const MAX_SCALE = 8
const FNV_OFFSET = 0x811c9dc5
const FNV_PRIME = 0x01000193

/** Encode an indexed canvas with the fixed C64 palette. */
const PALETTE: [number, number, number][] = C64_PALETTE.map(
  ({ r, g, b }): [number, number, number] => [r, g, b]
)

function validateScale(scale: number): void {
  if (!Number.isInteger(scale) || scale < MIN_SCALE || scale > MAX_SCALE) {
    throw new Error('scale must be an integer between 1 and 8.')
  }
}

/** A missing or short source is zero-filled rather than masking the glyph. */
function byteAt(data: Buffer, offset: number): number {
  return data[offset] ?? 0
}

function glyphByte(base: number, row: number, data: Buffer): number {
  return byteAt(data, base + row)
}

/** FNV-1a 32-bit hash of one glyph's eight bytes, rendered as lowercase hex. */
function hashGlyph(data: Buffer, glyph: number): string {
  const base = glyph * GLYPH_BYTES
  let hash = FNV_OFFSET
  for (let row = 0; row < GLYPH_BYTES; row += 1) {
    hash ^= glyphByte(base, row, data)
    hash = Math.imul(hash, FNV_PRIME) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

/**
 * Exact zero-filled bytes of one glyph. Duplicate groups are keyed by these
 * bytes rather than the FNV hash so a hash collision cannot merge glyphs.
 */
function glyphKey(data: Buffer, glyph: number): string {
  const base = glyph * GLYPH_BYTES
  let key = ''
  for (let row = 0; row < GLYPH_BYTES; row += 1) {
    key += glyphByte(base, row, data).toString(16).padStart(2, '0')
  }
  return key
}

function glyphsDiffer(data: Buffer, compare: Buffer, glyph: number): boolean {
  const base = glyph * GLYPH_BYTES
  for (let row = 0; row < GLYPH_BYTES; row += 1) {
    if (glyphByte(base, row, data) !== glyphByte(base, row, compare)) return true
  }
  return false
}

/**
 * Render 256 8x8 characters as a 16x16 grid. Set bits are palette index 1
 * (white) and clear bits are index 0 (black); bit 7 is the leftmost pixel.
 */
export function renderCharset(data: Buffer, scale: number, compare?: Buffer): CharsetRenderResult {
  validateScale(scale)

  const width = CANVAS_WIDTH * scale
  const height = CANVAS_HEIGHT * scale
  const canvas = Buffer.alloc(width * height)
  const hashes: string[] = []
  const groups = new Map<string, number[]>()
  const differing: number[] = []
  let blank = 0
  let allFF = 0

  for (let glyph = 0; glyph < GLYPH_COUNT; glyph += 1) {
    const base = glyph * GLYPH_BYTES
    const hash = hashGlyph(data, glyph)
    hashes.push(hash)
    const key = glyphKey(data, glyph)
    const group = groups.get(key)
    if (group === undefined) groups.set(key, [glyph])
    else group.push(glyph)

    let allZero = true
    let allOnes = true
    for (let row = 0; row < GLYPH_BYTES; row += 1) {
      const value = glyphByte(base, row, data)
      if (value !== 0) allZero = false
      if (value !== 0xff) allOnes = false
    }
    if (allZero) blank += 1
    if (allOnes) allFF += 1

    if (compare !== undefined && glyphsDiffer(data, compare, glyph)) differing.push(glyph)

    const originX = (glyph % COLUMNS) * GLYPH_WIDTH * scale
    const originY = Math.floor(glyph / COLUMNS) * GLYPH_HEIGHT * scale
    for (let row = 0; row < GLYPH_HEIGHT; row += 1) {
      const bits = glyphByte(base, row, data)
      for (let column = 0; column < GLYPH_WIDTH; column += 1) {
        if (((bits >> (7 - column)) & 1) === 0) continue
        const startY = originY + row * scale
        for (let offsetY = 0; offsetY < scale; offsetY += 1) {
          const start = (startY + offsetY) * width + originX + column * scale
          canvas.fill(1, start, start + scale)
        }
      }
    }
  }

  const duplicates = [...groups.values()]
    .filter((indices) => indices.length > 1)
    .sort((a, b) => a[0] - b[0])

  const result: CharsetRenderResult = {
    png: encodePng(width, height, canvas, PALETTE),
    width,
    height,
    hashes,
    blank,
    allFF,
    duplicates,
    differing
  }
  if (compare !== undefined) {
    // Percentage of identical glyphs out of 256, rounded to two decimals.
    result.similarity = Math.round(((GLYPH_COUNT - differing.length) / GLYPH_COUNT) * 10000) / 100
  }
  return result
}
