// SPDX-License-Identifier: GPL-3.0-or-later
import { SID_NOTE_COUNT } from './model'

/** PAL C64 SID clock, in Hz. */
export const SID_CLOCK_PAL = 985248

/** 16-bit SID frequency accumulator range. */
export const SID_FREQUENCY_SCALE = 16777216

/** Largest value a SID voice's 16-bit frequency register can hold. */
export const SID_MAX_FREQUENCY_WORD = 0xffff

const A4_NOTE = 57
const A4_HZ = 440

const NOTE_LABELS = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const

function assertNote(note: number): void {
  if (!Number.isInteger(note) || note < 0 || note >= SID_NOTE_COUNT) {
    throw new RangeError(`Note ${note} is outside 0..${SID_NOTE_COUNT - 1}.`)
  }
}

/**
 * Fixed-width tracker label: `C-4`, `A#3`, ... (always three characters).
 *
 * Sharps use position two for `#`; naturals use it for the `-` separator so
 * the grid stays aligned.
 */
export function noteName(note: number): string {
  assertNote(note)
  const label = NOTE_LABELS[note % 12]
  const separator = label.length === 1 ? '-' : ''
  return `${label}${separator}${Math.floor(note / 12)}`
}

/**
 * Equal-tempered frequency in Hz. Anchored on A-4 = 440 Hz, which is the
 * reference used for the pinned PAL SID frequency words (A-4 = 7493).
 * C-0 is therefore 16.3516 Hz (16.35 Hz to two decimal places).
 */
export function noteFrequencyHz(note: number): number {
  assertNote(note)
  return A4_HZ * 2 ** ((note - A4_NOTE) / 12)
}

/**
 * Convert a note to the equal-tempered word for a SID voice's frequency
 * registers.
 *
 * The result is the exact equal-tempered value and is NOT guaranteed to fit
 * the hardware register. On PAL (985248 Hz) note 95 (B-7) is 67280, which is
 * above `SID_MAX_FREQUENCY_WORD` (0xffff = 65535, about 3848.6 Hz). Callers
 * that write registers must check `isNotePlayable` or cap at
 * `SID_MAX_PLAYABLE_NOTE`; they must never silently truncate, because the low
 * 16 bits of 67280 are 1744 (about 102 Hz) — a wildly wrong pitch rather than
 * a slightly sharp top note.
 *
 * The limit is PAL-specific: on NTSC (1022727 Hz) B-7 is 64815 and does fit.
 */
export function noteToSidFrequency(note: number): number {
  return Math.round((noteFrequencyHz(note) * SID_FREQUENCY_SCALE) / SID_CLOCK_PAL)
}

/** All 96 note->frequency words. A fresh array is returned on every call. */
export function sidFrequencyTable(): number[] {
  return Array.from({ length: SID_NOTE_COUNT }, (_, note) => noteToSidFrequency(note))
}

/**
 * Highest note whose PAL frequency word fits the 16-bit register (94, A#7).
 *
 * Derived from the table instead of being hardcoded so it stays correct if the
 * equal-tempered formula or the clock ever changes.
 */
export const SID_MAX_PLAYABLE_NOTE = sidFrequencyTable().reduce(
  (highest, word, note) => (word <= SID_MAX_FREQUENCY_WORD ? note : highest),
  0
)

/**
 * True when `note` is a real tracker note (0..95) whose PAL frequency word fits
 * the 16-bit register. Out-of-range indices return `false` instead of throwing,
 * so callers can use this directly as a guard.
 */
export function isNotePlayable(note: number): boolean {
  if (!Number.isInteger(note) || note < 0 || note >= SID_NOTE_COUNT) return false
  return noteToSidFrequency(note) <= SID_MAX_FREQUENCY_WORD
}
