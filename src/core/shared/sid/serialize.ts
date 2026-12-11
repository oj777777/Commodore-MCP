// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod'
import { AssetError } from '../c64/assets'
import {
  SID_NOTE_COUNT,
  SID_PATTERN_ROWS,
  SID_TEMPO_MAX,
  SID_TEMPO_MIN,
  SID_VERSION,
  type SidSong
} from './model'

const waveformSchema = z.enum(['triangle', 'sawtooth', 'pulse', 'noise'])
const nibbleSchema = z.number().int().min(0).max(15)

const instrumentSchema = z.object({
  id: z.number().int().min(0),
  name: z.string(),
  waveform: waveformSchema,
  attack: nibbleSchema,
  decay: nibbleSchema,
  sustain: nibbleSchema,
  release: nibbleSchema,
  pulseWidth: z.number().int().min(0).max(4095)
})

const cellSchema = z.object({
  note: z
    .number()
    .int()
    .min(0)
    .max(SID_NOTE_COUNT - 1)
    .nullable(),
  instrument: z.number().int().min(0).nullable()
})

const voiceSchema = z.array(cellSchema).length(SID_PATTERN_ROWS)

const patternSchema = z.object({
  rows: z.literal(SID_PATTERN_ROWS),
  voices: z.tuple([voiceSchema, voiceSchema, voiceSchema])
})

const orderVoiceSchema = z.array(z.number().int().min(0))

/**
 * Unknown object keys are stripped by zod (the same policy as Phase 3
 * assets), so a newer document can carry extra metadata without breaking
 * older builds and saving rewrites only the fields this version understands.
 */
const baseSongSchema = z.object({
  version: z.literal(SID_VERSION),
  title: z.string(),
  tempo: z.number().int().min(SID_TEMPO_MIN).max(SID_TEMPO_MAX),
  instruments: z.array(instrumentSchema),
  patterns: z.array(patternSchema),
  order: z.tuple([orderVoiceSchema, orderVoiceSchema, orderVoiceSchema])
})

export const sidSongSchema = baseSongSchema.superRefine((song, ctx) => {
  const instrumentIds = new Set<number>()
  song.instruments.forEach((instrument, index) => {
    if (instrumentIds.has(instrument.id)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['instruments', index, 'id'],
        message: `duplicate instrument id ${instrument.id}; instrument ids must be unique`
      })
    }
    instrumentIds.add(instrument.id)
  })

  song.order.forEach((entries, voice) => {
    entries.forEach((patternIndex, position) => {
      if (patternIndex >= song.patterns.length) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['order', voice, position],
          message:
            `order entry ${position} for voice ${voice} points at pattern ${patternIndex}, ` +
            `but only ${song.patterns.length} pattern(s) exist`
        })
      }
    })
  })

  song.patterns.forEach((pattern, patternIndex) => {
    pattern.voices.forEach((voice, voiceIndex) => {
      voice.forEach((cell, rowIndex) => {
        if (cell.instrument !== null && !instrumentIds.has(cell.instrument)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['patterns', patternIndex, 'voices', voiceIndex, rowIndex, 'instrument'],
            message: `instrument ${cell.instrument} is not present in instruments`
          })
        }
      })
    })
  })
})

function describePath(path: readonly (string | number)[]): string {
  if (path.length === 0) return 'song'
  let text = ''
  for (const segment of path) {
    if (typeof segment === 'number') {
      text += `[${segment}]`
    } else {
      text += text.length === 0 ? segment : `.${segment}`
    }
  }
  return text
}

function describeIssues(error: z.ZodError): string {
  return error.issues.map((issue) => `${describePath(issue.path)}: ${issue.message}`).join('; ')
}

function checkVersion(value: unknown): void {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return
  const version = (value as { version?: unknown }).version
  if (typeof version === 'number' && version !== SID_VERSION) {
    throw new AssetError(
      'UNSUPPORTED_VERSION',
      `Unsupported SID song version ${version}; expected version ${SID_VERSION}.`
    )
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new AssetError('INVALID', `Invalid SID song: invalid JSON (${reason}).`)
  }
}

function validateSong(value: unknown): SidSong {
  checkVersion(value)
  const result = sidSongSchema.safeParse(value)
  if (!result.success) {
    throw new AssetError('INVALID', `Invalid SID song: ${describeIssues(result.error)}`)
  }
  return result.data
}

/** Parse and normalise a `.sidsong` document. Never throws raw JSON/zod errors. */
export function parseSidSong(text: string): SidSong {
  return validateSong(parseJson(text))
}

/** Validate and serialise a song as deterministic, stable two-space JSON. */
export function serializeSidSong(song: SidSong): string {
  return `${JSON.stringify(validateSong(song), null, 2)}\n`
}
