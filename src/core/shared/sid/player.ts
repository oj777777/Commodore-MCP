// SPDX-License-Identifier: GPL-3.0-or-later
import {
  SID_PATTERN_ROWS,
  SID_TEMPO_MAX,
  SID_TEMPO_MIN,
  SID_VOICE_COUNT,
  type SidSong,
  type SidInstrument,
  type Waveform
} from './model'
import { SID_MAX_PLAYABLE_NOTE, noteName, noteToSidFrequency, sidFrequencyTable } from './notes'

/** Address of the first player instruction; the stub ends exactly here. */
export const SID_PLAYER_START_ADDRESS = 0x0810

/** Label of the 96-word note frequency table in the generated source. */
export const SID_PLAYER_FREQUENCY_LABEL = 'freq_table'

/** 15-byte BASIC stub: line 10 `SYS 2064`, then the program end markers. */
const BASIC_STUB_BYTES = [
  0x0b, 0x08, 0x0a, 0x00, 0x9e, 0x32, 0x30, 0x36, 0x34, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00
]

/** Control-register waveform bits (gate bit 0 is added at note start). */
const WAVEFORM_BITS: Record<Waveform, number> = {
  triangle: 0x10,
  sawtooth: 0x20,
  pulse: 0x40,
  noise: 0x80
}

/** SID voice register bases: freq lo/hi, PW lo/hi, control, AD, SR. */
const VOICE_BASES = [0xd400, 0xd407, 0xd40e] as const

// Zero-page player state. $02-$04 are pinned and documented in the source so
// tests (and a future UI) can observe playback without touching the emulator.
const ZP_ROW = 0x02
const ZP_VOICE0_PATTERN = 0x03
const ZP_FRAME = 0x04
const ZP_ORDER = [0x05, 0x06, 0x07] as const
const ZP_INSTRUMENT = [0x08, 0x09, 0x0a] as const
const ZP_PATTERN_INDEX = [ZP_VOICE0_PATTERN, 0x0b, 0x0c] as const
const ZP_PATTERN_LO = [0x0d, 0x0f, 0x11] as const
const ZP_PATTERN_HI = [0x0e, 0x10, 0x12] as const
const ZP_NOTE = 0x13

/** `asl a` indexes a two-byte entry, so an order pointer must fit in X. */
const MAX_ORDER_LENGTH = 127

/**
 * Instrument slots are stored in one byte (0..254, because `slot + 1` is the
 * pattern byte and 0 means "keep the previous instrument").
 */
const MAX_INSTRUMENTS = 255

/**
 * Raster line used for frame sync. `$d012` is only the low eight bits of the
 * raster counter, so line 0 and line 256 both read `$00`. Comparing against
 * zero therefore counts line 256 as a second frame and plays twice as fast.
 * Line 250 (`$fa`) occurs exactly once per PAL (312-line) and NTSC (263-line)
 * frame, so it is an unambiguous frame boundary on both machines.
 */
const FRAME_SYNC_LINE = 250

export type SidPlaybackErrorCode =
  | 'INVALID_NOTE'
  | 'UNPLAYABLE_NOTE'
  | 'INVALID_INSTRUMENT'
  | 'EMPTY_INSTRUMENTS'
  | 'TOO_MANY_INSTRUMENTS'
  | 'EMPTY_PATTERNS'
  | 'EMPTY_ORDER'
  | 'ORDER_OUT_OF_RANGE'
  | 'ORDER_TOO_LONG'
  | 'INVALID_TEMPO'
  | 'INVALID_PATTERN'
  | 'DUPLICATE_INSTRUMENT'

/**
 * A refusal from the SID playback boundary.
 *
 * `playerSourceFor` throws this instead of emitting a player that would
 * mis-sound: unplayable notes are never clamped, and references that cannot be
 * resolved are never guessed.
 */
export class SidPlaybackError extends Error {
  readonly code: SidPlaybackErrorCode

  constructor(code: SidPlaybackErrorCode, message: string) {
    super(message)
    this.name = 'SidPlaybackError'
    this.code = code
  }
}

function hex2(value: number): string {
  return `$${value.toString(16).padStart(2, '0')}`
}

function hex4(value: number): string {
  return `$${value.toString(16).padStart(4, '0')}`
}

function formatByte(value: number): string {
  return `$${value.toString(16).padStart(2, '0')}`
}

/** Deterministic `.byte` lines, eight values each. */
function byteLines(bytes: number[]): string[] {
  const source = bytes.length > 0 ? bytes : [0x00]
  const lines: string[] = []
  for (let index = 0; index < source.length; index += 8) {
    lines.push(
      `        .byte ${source
        .slice(index, index + 8)
        .map(formatByte)
        .join(',')}`
    )
  }
  return lines
}

/** Deterministic `.word` lines, eight values each (decimal keeps A-4 = 7493 greppable). */
function wordLines(words: number[]): string[] {
  const lines: string[] = []
  for (let index = 0; index < words.length; index += 8) {
    lines.push(`        .word ${words.slice(index, index + 8).join(',')}`)
  }
  return lines
}

function describeNote(note: number): string {
  if (Number.isInteger(note) && note >= 0 && note < 96) return `${noteName(note)} (note ${note})`
  return `note ${note}`
}

function sanitizeTitle(title: string): string {
  const clean = title
    .replace(/[\r\n]+/g, ' ')
    .split('')
    .map((character) => {
      const code = character.charCodeAt(0)
      return code < 0x20 || code === 0x7f ? ' ' : character
    })
    .join('')
    .trim()
  return clean.length > 0 ? clean.slice(0, 80) : 'Untitled'
}

/**
 * Convert a note to its PAL SID frequency word.
 *
 * Throws {@link SidPlaybackError} for anything outside the playable range. A
 * B-7 word is 67280, which does not fit the 16-bit register; truncating it
 * would play a completely different pitch, so callers get a refusal instead.
 */
export function noteWord(note: number): number {
  if (!Number.isInteger(note)) {
    throw new SidPlaybackError(
      'INVALID_NOTE',
      `Cannot play note ${note}; notes must be whole numbers from 0 to 95.`
    )
  }
  if (note < 0) {
    throw new SidPlaybackError(
      'INVALID_NOTE',
      `Cannot play note ${note}; notes must be whole numbers from 0 to 95.`
    )
  }
  if (note > SID_MAX_PLAYABLE_NOTE) {
    throw new SidPlaybackError(
      'UNPLAYABLE_NOTE',
      `Cannot play ${describeNote(note)} on PAL; the highest playable note is ` +
        `${noteName(SID_MAX_PLAYABLE_NOTE)} (${SID_MAX_PLAYABLE_NOTE}).`
    )
  }
  return noteToSidFrequency(note)
}

interface ValidatedSong {
  /** Instrument id -> compact table slot (0..N-1), in song order. */
  slots: Map<number, number>
}

function invalidPattern(pattern: number): SidPlaybackError {
  return new SidPlaybackError(
    'INVALID_PATTERN',
    `Cannot play pattern ${pattern}: expected ${SID_VOICE_COUNT} voices of ${SID_PATTERN_ROWS} rows.`
  )
}

/**
 * Validate everything the generated player will rely on. Locations are the
 * model's zero-based indices so they match pattern/voice/row lookups in code.
 */
function validateSong(song: SidSong): ValidatedSong {
  if (!Array.isArray(song.patterns) || song.patterns.length === 0) {
    throw new SidPlaybackError(
      'EMPTY_PATTERNS',
      'Cannot play the song: it has no patterns. Add at least one pattern.'
    )
  }
  if (song.patterns.length > 256) {
    throw new SidPlaybackError(
      'INVALID_PATTERN',
      `Cannot play the song: ${song.patterns.length} patterns exceed the 256 supported by the player.`
    )
  }

  if (song.instruments.length > MAX_INSTRUMENTS) {
    throw new SidPlaybackError(
      'TOO_MANY_INSTRUMENTS',
      `Cannot play the song: it has ${song.instruments.length} instruments; ` +
        `the player supports at most ${MAX_INSTRUMENTS} (each slot is one byte). ` +
        'Remove or merge instruments before playing.'
    )
  }

  if (!Number.isInteger(song.tempo) || song.tempo < SID_TEMPO_MIN || song.tempo > SID_TEMPO_MAX) {
    throw new SidPlaybackError(
      'INVALID_TEMPO',
      `Cannot play the song: tempo ${song.tempo} is outside ${SID_TEMPO_MIN}..${SID_TEMPO_MAX} frames per row.`
    )
  }

  if (!Array.isArray(song.order) || song.order.length !== SID_VOICE_COUNT) {
    throw new SidPlaybackError(
      'EMPTY_ORDER',
      `Cannot play the song: expected ${SID_VOICE_COUNT} order lists, one per voice.`
    )
  }

  song.order.forEach((entries, voice) => {
    if (!Array.isArray(entries) || entries.length === 0) {
      throw new SidPlaybackError(
        'EMPTY_ORDER',
        `Cannot play the song: voice ${voice} has an empty order list. ` +
          'Add at least one pattern to every voice.'
      )
    }
    if (entries.length > MAX_ORDER_LENGTH) {
      throw new SidPlaybackError(
        'ORDER_TOO_LONG',
        `Cannot play the song: voice ${voice} has ${entries.length} order entries; ` +
          `at most ${MAX_ORDER_LENGTH} are supported.`
      )
    }
    entries.forEach((patternIndex, position) => {
      if (
        !Number.isInteger(patternIndex) ||
        patternIndex < 0 ||
        patternIndex >= song.patterns.length
      ) {
        throw new SidPlaybackError(
          'ORDER_OUT_OF_RANGE',
          `Cannot play the song: voice ${voice} order entry ${position} points at pattern ` +
            `${patternIndex}, but only ${song.patterns.length} pattern(s) exist.`
        )
      }
    })
  })

  const slots = new Map<number, number>()
  song.instruments.forEach((instrument, slot) => {
    if (slots.has(instrument.id)) {
      throw new SidPlaybackError(
        'DUPLICATE_INSTRUMENT',
        `Cannot play the song: instrument id ${instrument.id} is defined more than once.`
      )
    }
    slots.set(instrument.id, slot)
  })

  song.patterns.forEach((pattern, patternIndex) => {
    if (!pattern || !Array.isArray(pattern.voices) || pattern.voices.length !== SID_VOICE_COUNT) {
      throw invalidPattern(patternIndex)
    }
    pattern.voices.forEach((cells, voice) => {
      if (!Array.isArray(cells) || cells.length !== SID_PATTERN_ROWS) {
        throw invalidPattern(patternIndex)
      }
      cells.forEach((cell, row) => {
        if (!cell || cell.note === null) return

        const location = `pattern ${patternIndex}, voice ${voice}, row ${row}`
        if (!Number.isInteger(cell.note) || cell.note < 0) {
          throw new SidPlaybackError(
            'INVALID_NOTE',
            `Cannot play note ${cell.note} at ${location}; ` +
              'notes must be whole numbers from 0 to 95.'
          )
        }
        if (cell.note > SID_MAX_PLAYABLE_NOTE) {
          throw new SidPlaybackError(
            'UNPLAYABLE_NOTE',
            `Cannot play ${describeNote(cell.note)} at ${location} on PAL; ` +
              `the highest playable note is ${noteName(SID_MAX_PLAYABLE_NOTE)} ` +
              `(${SID_MAX_PLAYABLE_NOTE}).`
          )
        }
        if (song.instruments.length === 0) {
          throw new SidPlaybackError(
            'EMPTY_INSTRUMENTS',
            `Cannot play ${location}: the song has no instruments. ` +
              'Add an instrument or clear the note.'
          )
        }
        if (cell.instrument !== null && !slots.has(cell.instrument)) {
          throw new SidPlaybackError(
            'INVALID_INSTRUMENT',
            `Cannot play ${location}: instrument ${cell.instrument} is not defined. ` +
              'Add it to the instrument list or choose an existing instrument.'
          )
        }
      })
    })
  })

  return { slots }
}

/**
 * One pattern/voice block: 64 `(note, instrument)` pairs.
 *
 * `$ff` means an empty cell. The instrument byte is `slot + 1`, so `0` can mean
 * "keep this voice's previous instrument" without stealing a real slot. A
 * `note: null` cell is normalised to `$ff,0` even if it carries an instrument.
 */
function patternBytes(
  song: SidSong,
  pattern: number,
  voice: number,
  slots: Map<number, number>
): number[] {
  const bytes: number[] = []
  for (const cell of song.patterns[pattern].voices[voice]) {
    if (cell.note === null) {
      bytes.push(0xff, 0)
      continue
    }
    const slot = cell.instrument === null ? 0 : (slots.get(cell.instrument) as number) + 1
    bytes.push(cell.note, slot)
  }
  return bytes
}

function instrumentTable(
  instruments: SidInstrument[],
  read: (instrument: SidInstrument) => number
): number[] {
  return instruments.map(read)
}

/** The five-step hard-restart note routine for one voice. */
function playRoutine(voice: number): string[] {
  const base = VOICE_BASES[voice]
  const orderLow = ZP_PATTERN_LO[voice]
  const instrument = ZP_INSTRUMENT[voice]
  const keep = `play_voice_${voice}_keep`
  const done = `play_voice_${voice}_done`

  return [
    `play_voice_${voice}:`,
    `        lda ${hex2(ZP_ROW)}`,
    '        asl a',
    '        tay',
    `        lda (${hex2(orderLow)}),y`,
    '        cmp #$ff',
    `        beq ${done}`,
    `        sta ${hex2(ZP_NOTE)}`,
    '        iny',
    `        lda (${hex2(orderLow)}),y`,
    `        beq ${keep}`,
    '        sec',
    '        sbc #1',
    `        sta ${hex2(instrument)}`,
    `${keep}:`,
    `        lda ${hex2(instrument)}`,
    '        tax',
    '        lda inst_wave,x',
    // Gate off explicitly: never rely on the waveform table's bit 0 staying 0.
    '        and #$fe',
    `        sta ${hex4(base + 4)}`,
    '        lda inst_ad,x',
    `        sta ${hex4(base + 5)}`,
    '        lda inst_sr,x',
    `        sta ${hex4(base + 6)}`,
    '        lda inst_pw_lo,x',
    `        sta ${hex4(base + 2)}`,
    '        lda inst_pw_hi,x',
    `        sta ${hex4(base + 3)}`,
    `        lda ${hex2(ZP_NOTE)}`,
    '        asl a',
    '        tax',
    `        lda ${SID_PLAYER_FREQUENCY_LABEL},x`,
    `        sta ${hex4(base)}`,
    `        lda ${SID_PLAYER_FREQUENCY_LABEL}+1,x`,
    `        sta ${hex4(base + 1)}`,
    `        lda ${hex2(instrument)}`,
    '        tax',
    '        lda inst_wave,x',
    '        ora #$01',
    `        sta ${hex4(base + 4)}`,
    `${done}:`,
    '        rts'
  ]
}

/** Advance one voice's order position and reload its pattern pointer. */
function advanceRoutine(voice: number): string[] {
  const base = VOICE_BASES[voice]
  const orderPosition = ZP_ORDER[voice]
  const patternIndex = ZP_PATTERN_INDEX[voice]
  const low = ZP_PATTERN_LO[voice]
  const high = ZP_PATTERN_HI[voice]
  const update = `advance_voice_${voice}_update`

  return [
    `advance_voice_${voice}:`,
    `        inc ${hex2(orderPosition)}`,
    `        lda ${hex2(orderPosition)}`,
    `        cmp order_len_${voice}`,
    `        bcc ${update}`,
    '        lda #0',
    `        sta ${hex2(orderPosition)}`,
    // Wrapping an order list starts the voice's song over: silence it first so
    // the loop point cannot hold a note from the previous pass.
    '        lda #0',
    `        sta ${hex4(base + 4)}`,
    `${update}:`,
    `        lda ${hex2(orderPosition)}`,
    '        asl a',
    '        tax',
    `        lda order_voice_${voice},x`,
    `        sta ${hex2(low)}`,
    `        lda order_voice_${voice}+1,x`,
    `        sta ${hex2(high)}`,
    `        ldx ${hex2(orderPosition)}`,
    `        lda order_index_voice_${voice},x`,
    `        sta ${hex2(patternIndex)}`,
    '        rts'
  ]
}

/**
 * Optional generator refinements. Absent options leave the generated source
 * byte-identical to the original player (the pre-Task-4.4 output).
 */
export interface PlayerSourceOptions {
  /**
   * Emit this label immediately before the song data block (frequency table,
   * instruments, patterns, order lists). `insertSnippet` uses `sid_song` so
   * hand-written code can reference the whole song; an export without the
   * option keeps the historical layout.
   */
  songLabel?: string
}

/**
 * Build a deterministic, self-contained 64tass player for `song`.
 *
 * The BASIC stub runs `SYS 2064` at $0810. The runtime plays row 0 immediately,
 * then syncs on raster line 250 (unique in an 8-bit `$d012` frame), advances a
 * shared row counter every `tempo` frames, and keeps one order position per
 * voice. Song position is exposed at `$02` (row), `$03` (voice 0's pattern
 * index) and `$04` (frame counter in the row).
 *
 * Every value the player would read is validated first. Anything unplayable
 * throws {@link SidPlaybackError} with a location-bearing message; no note is
 * ever clamped and no unresolved instrument is ever guessed.
 */
export function playerSourceFor(song: SidSong, options: PlayerSourceOptions = {}): string {
  const { slots } = validateSong(song)
  // 64tass stores 16-bit words. Note 95 (B-7) is 67280 on PAL, above the
  // register range; it is refused before generation, so the final table entry
  // only needs to be well-formed. Keep the low 16 bits rather than inventing a
  // pitch, because no generated player can ever index it.
  const frequencies = sidFrequencyTable().map((word) => word & 0xffff)
  const title = sanitizeTitle(song.title)

  const lines: string[] = [
    '; Commodore Studio SID player',
    `; Song: ${title}`,
    `; tempo: ${song.tempo} frames per row`,
    '; Song position bytes (read the running emulator):',
    ';   $02 = current row (0..63)',
    ";   $03 = voice 0's current pattern index",
    ';   $04 = frame counter within the row (0..tempo-1)',
    '* = $0801',
    `        .byte ${BASIC_STUB_BYTES.map(formatByte).join(',')}`,
    '* = $0810',
    'start:',
    // The player owns the machine; the KERNAL jiffy IRQ is not needed and must
    // not disturb the zero-page song state.
    '        sei',
    '        lda #$0f',
    `        sta ${hex4(0xd418)}`,
    '        lda #0',
    `        sta ${hex4(0xd404)}`,
    `        sta ${hex4(0xd40b)}`,
    `        sta ${hex4(0xd412)}`,
    `        sta ${hex2(ZP_ROW)}`,
    `        sta ${hex2(ZP_FRAME)}`
  ]

  // Clear the per-voice state (order positions, instrument slots, pattern
  // index bytes) and load the first pattern pointer + index for each voice.
  for (const zp of [...ZP_ORDER, ...ZP_INSTRUMENT, ...ZP_PATTERN_INDEX]) {
    lines.push(`        sta ${hex2(zp)}`)
  }
  song.order.forEach((_entries, voice) => {
    lines.push(
      `        lda order_voice_${voice}`,
      `        sta ${hex2(ZP_PATTERN_LO[voice])}`,
      `        lda order_voice_${voice}+1`,
      `        sta ${hex2(ZP_PATTERN_HI[voice])}`,
      `        lda order_index_voice_${voice}`,
      `        sta ${hex2(ZP_PATTERN_INDEX[voice])}`
    )
  })

  const frameSync = `$${FRAME_SYNC_LINE.toString(16).padStart(2, '0')}`

  lines.push(
    // Row 0 must sound on the first frame. Entering the wait straight from init
    // would skip it until the order wraps, so play it once before waiting.
    '        jsr play_row',
    '        jmp frame_wait',
    '; Frame sync: $d012 holds only the low 8 bits of the raster counter.',
    '; line 0 and line 256 both read $00. Sync on line 250 ($fa), which occurs',
    '; once per PAL (312-line) and NTSC (263-line) frame, and leave the line',
    '; first so the frame that just ticked can never tick a second time.',
    'frame_wait:',
    'wait_frame_leave:',
    `        lda ${hex4(0xd012)}`,
    `        cmp #${frameSync}`,
    '        beq wait_frame_leave',
    'wait_frame_line:',
    `        lda ${hex4(0xd012)}`,
    `        cmp #${frameSync}`,
    '        bne wait_frame_line',
    `        inc ${hex2(ZP_FRAME)}`,
    `        lda ${hex2(ZP_FRAME)}`,
    `        cmp #${song.tempo}`,
    '        bcc frame_wait',
    '        lda #0',
    `        sta ${hex2(ZP_FRAME)}`,
    `        inc ${hex2(ZP_ROW)}`,
    `        lda ${hex2(ZP_ROW)}`,
    `        cmp #${SID_PATTERN_ROWS}`,
    '        bcc play_row_now',
    '        lda #0',
    `        sta ${hex2(ZP_ROW)}`
  )
  for (let voice = 0; voice < SID_VOICE_COUNT; voice++) {
    lines.push(`        jsr advance_voice_${voice}`)
  }
  lines.push('play_row_now:', '        jsr play_row', '        jmp frame_wait', 'play_row:')
  for (let voice = 0; voice < SID_VOICE_COUNT; voice++) {
    lines.push(`        jsr play_voice_${voice}`)
  }
  lines.push('        rts')

  for (let voice = 0; voice < SID_VOICE_COUNT; voice++) {
    lines.push(...advanceRoutine(voice))
  }
  for (let voice = 0; voice < SID_VOICE_COUNT; voice++) {
    lines.push(...playRoutine(voice))
  }

  if (options.songLabel) lines.push(`${options.songLabel}:`)
  lines.push(`${SID_PLAYER_FREQUENCY_LABEL}:`, ...wordLines(frequencies))

  // Instrument data in compact slot order (0..N-1), never by instrument id.
  const instruments = song.instruments
  lines.push(
    'inst_wave:',
    ...byteLines(instrumentTable(instruments, (instrument) => WAVEFORM_BITS[instrument.waveform])),
    'inst_ad:',
    ...byteLines(
      instrumentTable(instruments, (instrument) => (instrument.attack << 4) | instrument.decay)
    ),
    'inst_sr:',
    ...byteLines(
      instrumentTable(instruments, (instrument) => (instrument.sustain << 4) | instrument.release)
    ),
    'inst_pw_lo:',
    ...byteLines(instrumentTable(instruments, (instrument) => instrument.pulseWidth & 0xff)),
    'inst_pw_hi:',
    ...byteLines(instrumentTable(instruments, (instrument) => (instrument.pulseWidth >> 8) & 0x0f))
  )

  // Every pattern is emitted, including ones no order list references, so the
  // source is a complete representation of the song data.
  song.patterns.forEach((_pattern, patternIndex) => {
    for (let voice = 0; voice < SID_VOICE_COUNT; voice++) {
      lines.push(
        `pattern_${patternIndex}_voice_${voice}:`,
        ...byteLines(patternBytes(song, patternIndex, voice, slots))
      )
    }
  })

  song.order.forEach((entries, voice) => {
    const labels = entries.map((patternIndex) => `pattern_${patternIndex}_voice_${voice}`)
    lines.push(`order_voice_${voice}:`, `        .word ${labels.join(',')}`)
    lines.push(`order_len_${voice}:`, `        .byte ${entries.length}`)
    lines.push(`order_index_voice_${voice}:`, ...byteLines(entries))
  })

  return `${lines.join('\n')}\n`
}
