// SPDX-License-Identifier: GPL-3.0-or-later
import type { MachineId } from '../../shared/types'
import { decodeVicState, isVicCharacterRomWindow } from './state/vic'

/** Minimal session surface needed to decode live screen text. */
export interface ScreenTextReader {
  registers(): Promise<Record<string, number>>
  readMemory(start: number, end: number, io?: boolean): Promise<number[]>
  readMemoryBank?(bank: string, start: number, end: number): Promise<Buffer>
  /** Optional VICE resource reader used to verify C128 40/80 column state. */
  getResource?(name: string): Promise<{ type?: number; value: string | number }>
}

/** Decoded VIC-II/Ie display mode bits used by screen_text. */
export interface ScreenDecodeMode {
  bitmap: boolean
  multicolor: boolean
  extendedColor: boolean
  displayEnabled: boolean
  rsel: boolean
  csel: boolean
  scrollX: number
  scrollY: number
}

/** Unified screen_text response contract. */
export interface ScreenTextResult {
  text: string
  rows: number
  cols: number
  base: number
  baseHex: string
  machine: MachineId
  source: 'vic' | 'static'
  capability: 'vic-live' | 'static-default' | 'explicit'
  bank: number
  screenAddress: number
  charsetAddress: number
  rowStart: 0
  rowCount: number
  visibleRows: number
  colStart: number
  colCount: number
  stride: 40
  mode: ScreenDecodeMode
  textValid: boolean
  warnings: string[]
  vdcUnsupported?: boolean
}

/** Static screen matrix bases and geometry for every supported machine. */
export const SCREEN_BASES: Readonly<
  Record<MachineId, { base: number; cols: number; rows: number }>
> = {
  c64: { base: 0x0400, cols: 40, rows: 25 },
  c128: { base: 0x0400, cols: 40, rows: 25 },
  vic20: { base: 0x1e00, cols: 22, rows: 23 },
  pet: { base: 0x8000, cols: 40, rows: 25 },
  plus4: { base: 0x0c00, cols: 40, rows: 25 }
}

/*
 * C64 screen codes to display glyphs:
 *   0-31   @ A-Z [ £ ] ↑ ←
 *   32-63  ASCII space through ?
 *   64-95  @ A-Z [ £ ] ↑ ←
 *   96-127 ` a-z { | } ~ ?
 * Codes 128-255 are reverse video, so they decode as `code & 0x7f`.
 */
export const SCREEN_CHARS =
  '@ABCDEFGHIJKLMNOPQRSTUVWXYZ[£]↑←' +
  ' !"#$%&\'()*+,-./0123456789:;<=>?' +
  '@ABCDEFGHIJKLMNOPQRSTUVWXYZ[£]↑←' +
  '`abcdefghijklmnopqrstuvwxyz{|}~?'

/** Decode one C64 screen code; 128-255 render the same glyph as `code - 128`. */
export function screenCodeToChar(code: number): string {
  return SCREEN_CHARS.charAt(code & 0x7f)
}

export interface DecodeScreenCodesOptions {
  rows?: number
  cols?: number
  stride?: number
  colStart?: number
}

/** Decode screen codes row by row; every row is right-trimmed of spaces. */
export function decodeScreenCodes(
  bytes: Uint8Array,
  options: DecodeScreenCodesOptions = {}
): string {
  const rows = options.rows ?? 25
  const cols = options.cols ?? 40
  const stride = options.stride ?? 40
  const colStart = options.colStart ?? 0
  const lines: string[] = []
  for (let row = 0; row < rows; row += 1) {
    let line = ''
    for (let column = 0; column < cols; column += 1) {
      const index = row * stride + colStart + column
      const code = index < bytes.length ? (bytes[index] ?? 32) : 32
      line += screenCodeToChar(code)
    }
    lines.push(line.replace(/ +$/, ''))
  }
  return lines.join('\n')
}

export interface DecodeLiveScreenTextOptions {
  machine: MachineId
  source?: 'auto' | 'vic' | 'static'
  base?: number
  cols?: number
  rows?: number
  snapshotMode?: boolean
}

const VIC_II_MACHINES: ReadonlySet<MachineId> = new Set(['c64', 'c128'])
const READ_CHUNK = 4096
const MAX_STATIC_COLS = 64
const MAX_STATIC_ROWS = 32

function formatAddressHex(address: number): string {
  return `$${address.toString(16).padStart(4, '0')}`
}

function validateStaticGeometry(base: number, cols: number, rows: number): void {
  if (!Number.isInteger(base) || base < 0 || base > 0xffff) {
    throw new Error('Screen base must be an integer between 0 and 65535.')
  }
  if (!Number.isInteger(cols) || cols < 1 || cols > MAX_STATIC_COLS) {
    throw new Error(`Screen cols must be an integer between 1 and ${MAX_STATIC_COLS}.`)
  }
  if (!Number.isInteger(rows) || rows < 1 || rows > MAX_STATIC_ROWS) {
    throw new Error(`Screen rows must be an integer between 1 and ${MAX_STATIC_ROWS}.`)
  }
  if (base + rows * cols - 1 > 0xffff) {
    throw new Error(
      `Static screen range ${formatAddressHex(base)}-${formatAddressHex(base + rows * cols - 1)} exceeds the 16-bit address space (0xffff).`
    )
  }
}

async function readScreenBytes(
  session: ScreenTextReader,
  base: number,
  count: number,
  io: boolean
): Promise<Uint8Array> {
  const bytes = new Uint8Array(count)
  for (let offset = 0; offset < count; offset += READ_CHUNK) {
    const length = Math.min(READ_CHUNK, count - offset)
    const start = base + offset
    const values = await session.readMemory(start, start + length - 1, io)
    for (let index = 0; index < length; index += 1) {
      bytes[offset + index] = values[index] ?? 32
    }
  }
  return bytes
}

function defaultStaticMode(): ScreenDecodeMode {
  return {
    bitmap: false,
    multicolor: false,
    extendedColor: false,
    displayEnabled: true,
    rsel: true,
    csel: true,
    scrollX: 0,
    scrollY: 0
  }
}

/**
 * VICE 3.9 C128 probe: the `C128ColumnKey` machine resource is 1 for the
 * verified 40-column VIC-IIe display and 0 for the 80-column VDC display.
 * Without a verified 40-column value the decoder conservatively refuses to
 * claim VIC text is the live display.
 */
async function c128VdcState(session: ScreenTextReader): Promise<{ vdc: boolean; warning: string }> {
  if (typeof session.getResource !== 'function') {
    return {
      vdc: true,
      warning:
        'C128 VDC 80-column output cannot be ruled out because VICE resource state is unavailable; screen_text only decodes a verified VIC-IIe 40-column matrix.'
    }
  }
  try {
    const resource = await session.getResource('C128ColumnKey')
    const value = typeof resource.value === 'number' ? resource.value : Number(resource.value)
    if (value === 1) {
      return { vdc: false, warning: '' }
    }
    if (value === 0) {
      return {
        vdc: true,
        warning:
          'C128 VDC 80-column output is not decoded; screen_text only decodes the VIC-IIe 40-column matrix.'
      }
    }
  } catch {
    // Fall through to the conservative capability warning.
  }
  return {
    vdc: true,
    warning:
      'C128 VDC 80-column output cannot be ruled out because the VICE C128ColumnKey resource is unavailable; screen_text only decodes a verified VIC-IIe 40-column matrix.'
  }
}

async function decodeStatic(
  session: ScreenTextReader,
  options: DecodeLiveScreenTextOptions,
  explicit: boolean
): Promise<ScreenTextResult> {
  const defaults = SCREEN_BASES[options.machine]
  const base = options.base ?? defaults.base
  const cols = options.cols ?? defaults.cols
  const rows = options.rows ?? defaults.rows
  validateStaticGeometry(base, cols, rows)
  const bytes = await readScreenBytes(session, base, cols * rows, false)
  const text = decodeScreenCodes(bytes, { rows, cols, stride: cols, colStart: 0 })
  const warnings: string[] = []
  if (explicit) {
    warnings.push(
      `Static screen read at ${formatAddressHex(base)} is not live VIC-II state; glyphs use the fixed screen-code table.`
    )
  } else {
    warnings.push(
      `VIC-I/CRTC/TED screen relocation is not decoded; using static ${options.machine} defaults at ${formatAddressHex(base)}.`
    )
  }
  return {
    text,
    rows,
    cols,
    base,
    baseHex: formatAddressHex(base),
    machine: options.machine,
    source: 'static',
    capability: explicit ? 'explicit' : 'static-default',
    bank: 0,
    screenAddress: base,
    charsetAddress: 0,
    rowStart: 0,
    rowCount: rows,
    visibleRows: rows,
    colStart: 0,
    colCount: cols,
    stride: 40,
    mode: defaultStaticMode(),
    textValid: false,
    warnings
  }
}

async function decodeVicLive(
  session: ScreenTextReader,
  options: DecodeLiveScreenTextOptions
): Promise<ScreenTextResult> {
  const registerBytes = Buffer.from(await session.readMemory(0xd000, 0xd02e, true))
  const ciaBytes = await session.readMemory(0xdd00, 0xdd02, true)
  const vic = decodeVicState(
    options.machine,
    registerBytes,
    Buffer.from([ciaBytes[0] ?? 0]),
    Buffer.from([ciaBytes[2] ?? 0]),
    Buffer.alloc(0x400),
    'PAL'
  )
  const vdcState =
    options.machine === 'c128' ? await c128VdcState(session) : { vdc: false, warning: '' }
  const vdc = vdcState.vdc

  const bank = vic.vicBank * 0x4000
  const screenAddress = vic.screenAddress
  const charsetAddress = vic.charsetAddress
  const mode: ScreenDecodeMode = {
    bitmap: vic.mode.bmm,
    multicolor: vic.mode.mcm,
    extendedColor: vic.mode.ecm,
    displayEnabled: vic.mode.den,
    rsel: vic.mode.rsel,
    csel: vic.mode.csel,
    scrollX: vic.scrollX,
    scrollY: vic.scrollY
  }
  const warnings: string[] = []
  let textValid = true
  let vdcUnsupported = false

  if (vdc) {
    vdcUnsupported = true
    textValid = false
    warnings.push(vdcState.warning)
  }
  if (mode.bitmap) {
    textValid = false
    warnings.push(
      'Bitmap mode is active; text is a best-effort screen-code mapping, not glyph truth.'
    )
  }
  if (mode.multicolor) {
    textValid = false
    warnings.push(
      'Multicolor mode is active; text is a best-effort screen-code mapping, not glyph truth.'
    )
  }
  if (mode.extendedColor) {
    textValid = false
    warnings.push(
      'Extended color mode is active; text is a best-effort screen-code mapping, not glyph truth.'
    )
  }
  if (!mode.displayEnabled) {
    textValid = false
    warnings.push('Display is disabled (DEN=0); text contents may not be visible.')
  }
  if (!mode.rsel) {
    warnings.push(
      'RSEL=0 displays 24 of 25 logical rows; logical row 0 and row 24 are partially visible.'
    )
  }
  const charsetOffset = charsetAddress - bank
  const defaultCharset = charsetOffset === 0x1000 && (vic.vicBank === 0 || vic.vicBank === 2)
  if (!defaultCharset) {
    textValid = false
    warnings.push(
      `Custom charset at ${formatAddressHex(charsetAddress)} is not decoded as glyphs; text uses the fixed screen-code glyph table.`
    )
  }
  if (isVicCharacterRomWindow(screenAddress)) {
    textValid = false
    warnings.push(
      `Screen matrix at ${formatAddressHex(screenAddress)} overlaps the VIC character ROM window; text may be wrong.`
    )
  }
  for (const warning of vic.warnings) {
    if (!warnings.includes(warning)) warnings.push(warning)
  }

  const colStart = mode.csel ? 0 : 1
  const colCount = mode.csel ? 40 : 38
  const visibleRows = mode.rsel ? 25 : 24
  const rows = 25
  let text = ''
  if (!vdcUnsupported) {
    const bytes = await readScreenBytes(session, screenAddress, 40 * rows, false)
    text = decodeScreenCodes(bytes, {
      rows,
      cols: colCount,
      stride: 40,
      colStart
    })
  }

  return {
    text,
    rows,
    cols: colCount,
    base: screenAddress,
    baseHex: formatAddressHex(screenAddress),
    machine: options.machine,
    source: 'vic',
    capability: 'vic-live',
    bank,
    screenAddress,
    charsetAddress,
    rowStart: 0,
    rowCount: rows,
    visibleRows,
    colStart,
    colCount,
    stride: 40,
    mode,
    textValid,
    warnings,
    ...(vdcUnsupported ? { vdcUnsupported: true } : {})
  }
}

/**
 * Decode screen text from a live VIC-II/Ie session or the shared static table.
 * The caller owns any resume policy and must wrap this call once when needed.
 */
export async function decodeLiveScreenText(
  session: ScreenTextReader,
  options: DecodeLiveScreenTextOptions
): Promise<ScreenTextResult> {
  const source = options.source ?? 'auto'
  if (source !== 'auto' && source !== 'vic' && source !== 'static') {
    throw new Error('Screen source must be "auto", "vic" or "static".')
  }
  const hasOverrides =
    options.base !== undefined || options.cols !== undefined || options.rows !== undefined
  const isVicMachine = VIC_II_MACHINES.has(options.machine)

  if (source === 'vic') {
    if (!isVicMachine) {
      throw new Error(
        `Live VIC-II screen decoding is not available on ${options.machine}; use source "auto" or "static" for static defaults.`
      )
    }
    if (hasOverrides) {
      throw new Error(
        'Screen base/cols/rows overrides are only allowed for static reads; omit them or use source "static" instead of source "vic".'
      )
    }
    return decodeVicLive(session, options)
  }

  if (!isVicMachine) {
    if (source === 'static' || hasOverrides) {
      return decodeStatic(session, options, true)
    }
    return decodeStatic(session, options, false)
  }

  if (source === 'static') {
    return decodeStatic(session, options, true)
  }

  if (hasOverrides) {
    throw new Error(
      'Screen base/cols/rows overrides require source "static" on C64/C128; omit them for live VIC-II decoding.'
    )
  }
  return decodeVicLive(session, options)
}
