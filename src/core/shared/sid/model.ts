// SPDX-License-Identifier: GPL-3.0-or-later

/** SID voice waveform selection (control-register bits 4..7). */
export type Waveform = 'triangle' | 'sawtooth' | 'pulse' | 'noise'

/** A reusable instrument: waveform, ADSR envelope and pulse width. */
export interface SidInstrument {
  id: number
  name: string
  waveform: Waveform
  /** Envelope nibbles, 0..15. */
  attack: number
  decay: number
  sustain: number
  release: number
  /** 12-bit pulse width, 0..4095. */
  pulseWidth: number
}

/** One tracker cell. `null` means the cell is empty. */
export interface SidCell {
  /** Note 0..95 (C-0..B-7), or null for no note. */
  note: number | null
  /** Instrument id, or null for no instrument. */
  instrument: number | null
}

/** A fixed 64-row pattern with one cell column per voice. */
export interface SidPattern {
  rows: 64
  voices: [SidCell[], SidCell[], SidCell[]]
}

/** A complete `.sidsong` document. */
export interface SidSong {
  version: 1
  title: string
  /** Frames per row, 1..16. */
  tempo: number
  instruments: SidInstrument[]
  patterns: SidPattern[]
  /** Pattern indices per voice. */
  order: [number[], number[], number[]]
}

export const SID_VERSION = 1 as const
export const SID_PATTERN_ROWS = 64
export const SID_VOICE_COUNT = 3
export const SID_NOTE_COUNT = 96
export const SID_TEMPO_MIN = 1
export const SID_TEMPO_MAX = 16
export const SID_TEMPO_DEFAULT = 6

function emptyVoice(): SidCell[] {
  return Array.from({ length: SID_PATTERN_ROWS }, () => ({ note: null, instrument: null }))
}

function emptyPattern(): SidPattern {
  return {
    rows: SID_PATTERN_ROWS,
    voices: [emptyVoice(), emptyVoice(), emptyVoice()]
  }
}

/** Create a fresh, valid song with one default instrument and three empty patterns. */
export function createEmptySong(): SidSong {
  return {
    version: SID_VERSION,
    title: 'Untitled',
    tempo: SID_TEMPO_DEFAULT,
    instruments: [
      {
        id: 0,
        name: 'Instrument 1',
        waveform: 'triangle',
        attack: 0,
        decay: 0,
        sustain: 15,
        release: 0,
        pulseWidth: 2048
      }
    ],
    patterns: [emptyPattern(), emptyPattern(), emptyPattern()],
    order: [[0], [1], [2]]
  }
}
