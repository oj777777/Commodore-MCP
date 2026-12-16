// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import {
  DEFAULT_MAX_GAME_FRAMES,
  DEFAULT_PAL_NTSC_FRAMES,
  MAX_COMPARE_RANGES,
  MAX_COMPARE_RANGE_BYTES,
  MAX_GAME_TICKS,
  MAX_PAL_NTSC_FRAMES,
  MIN_GAME_TICKS,
  MIN_PAL_NTSC_FRAMES,
  UNSUPPORTED_MACHINE_MESSAGE,
  palNtscTest,
  resolvePalNtscTarget,
  type PalNtscCompareRange,
  type PalNtscDeps,
  type PalNtscOptions,
  type PalNtscRequest,
  type PalNtscSession,
  type StandardRunResult
} from '../../core/main/vice/palNtsc'
import { ViceSession } from '../../core/main/vice/session'
import { gameTickContractSchema, type MachineId } from '../../core/shared/types'
import type { McpImage, McpToolDef } from './types'

const SUPPORTED_MACHINES: ReadonlySet<MachineId> = new Set(['c64', 'c128'])

const commonArgFields = {
  includeImages: z.enum(['none', 'first-last', 'all']).default('first-last'),
  source: z.enum(['auto', 'running', 'last_build', 'build_id']).default('auto'),
  buildId: z.string().min(1).optional(),
  requireRunningMatch: z.boolean().default(false),
  compareMemory: z
    .array(
      z.object({
        start: z.number().int().min(0).max(0xffff),
        end: z.number().int().min(0).max(0xffff)
      })
    )
    .max(MAX_COMPARE_RANGES)
    .optional()
}

const equalFramesArgs = z
  .object({
    mode: z.literal('equal_frames'),
    frames: z
      .number()
      .int()
      .min(MIN_PAL_NTSC_FRAMES)
      .max(MAX_PAL_NTSC_FRAMES)
      .default(DEFAULT_PAL_NTSC_FRAMES),
    ...commonArgFields
  })
  .strict()

const equalTimeArgs = z
  .object({
    mode: z.literal('equal_time'),
    seconds: z.number().finite().min(0.001).max(60).optional(),
    durationMs: z.number().int().min(1).max(60_000).optional(),
    ...commonArgFields
  })
  .strict()

const equalGameTicksArgs = z
  .object({
    mode: z.literal('equal_game_ticks'),
    gameTicks: z.number().int().min(MIN_GAME_TICKS).max(MAX_GAME_TICKS),
    tick: gameTickContractSchema.optional(),
    maxFrames: z
      .number()
      .int()
      .min(MIN_PAL_NTSC_FRAMES)
      .max(MAX_PAL_NTSC_FRAMES)
      .default(DEFAULT_MAX_GAME_FRAMES),
    ...commonArgFields
  })
  .strict()

const palNtscArgs = z
  .preprocess(
    (input) => {
      if (typeof input === 'object' && input !== null && !Array.isArray(input)) {
        const record = input as Record<string, unknown>
        if (record.mode === undefined) return { ...record, mode: 'equal_frames' }
      }
      return input
    },
    z.discriminatedUnion('mode', [equalFramesArgs, equalTimeArgs, equalGameTicksArgs])
  )
  .superRefine((value, ctx) => {
    if (value.mode === 'equal_time') {
      const hasSeconds = value.seconds !== undefined
      const hasDurationMs = value.durationMs !== undefined
      if (hasSeconds === hasDurationMs) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['seconds'],
          message: 'equal_time requires exactly one of seconds or durationMs.'
        })
      }
    }
    if (value.source === 'build_id' && (value.buildId === undefined || value.buildId === '')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['buildId'],
        message: "source 'build_id' requires buildId."
      })
    }
    if (value.compareMemory === undefined) return
    for (const [index, range] of value.compareMemory.entries()) {
      if (range.start > range.end) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['compareMemory', index],
          message: 'Compare ranges need start <= end.'
        })
      }
      if (range.end - range.start + 1 > MAX_COMPARE_RANGE_BYTES) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['compareMemory', index],
          message: `Compare ranges may cover at most ${MAX_COMPARE_RANGE_BYTES} bytes.`
        })
      }
    }
  })

type PalNtscArgs = z.infer<typeof palNtscArgs>

const commonParameterProperties = {
  source: {
    type: 'string',
    enum: ['auto', 'running', 'last_build', 'build_id'],
    default: 'auto',
    description:
      'Verified build target: auto prefers the running build, otherwise last_build; or running, last_build or build_id.'
  },
  buildId: {
    type: 'string',
    description: "Required 64-character build ID when source is 'build_id'."
  },
  requireRunningMatch: {
    type: 'boolean',
    default: false,
    description:
      'Refuse when the selected build differs from the running primary session build (default false).'
  },
  includeImages: {
    type: 'string',
    enum: ['none', 'first-last', 'all'],
    default: 'first-last',
    description:
      'Inline none, or the final frame from each standard; at most two images (default first-last).'
  },
  compareMemory: {
    type: 'array',
    maxItems: MAX_COMPARE_RANGES,
    description:
      'Up to 16 inclusive memory ranges to compare, each at most 4096 bytes; defaults to the resolved build PRG range.',
    items: {
      type: 'object',
      properties: {
        start: {
          type: 'integer',
          minimum: 0,
          maximum: 0xffff,
          description: 'First address, 0-$ffff.'
        },
        end: {
          type: 'integer',
          minimum: 0,
          maximum: 0xffff,
          description: 'Last inclusive address, 0-$ffff.'
        }
      },
      required: ['start', 'end']
    }
  }
}

/** Injection seams so tool tests never spawn a real VICE child. */
export interface PalNtscToolDeps extends PalNtscDeps {
  createSession: () => PalNtscSession
  readPrg: (path: string) => Buffer
}

const NO_STORE_MESSAGE =
  'PAL/NTSC comparison needs the session artifact store; reopen the project before retrying.'
const NO_GAME_TICK_MESSAGE =
  'PAL/NTSC equal_game_ticks needs a tick contract; pass tick inline or configure testing.gameTick in commodore-studio.json.'

const tickParameterSchema = {
  oneOf: [
    {
      type: 'object',
      properties: {
        kind: { type: 'string', const: 'pc' },
        symbol: {
          type: 'string',
          minLength: 1,
          pattern: '\\S',
          description: 'Non-whitespace label name resolved from the selected resolved build labels.'
        },
        address: {
          type: 'integer',
          minimum: 0,
          maximum: 0xffff,
          description: 'Exact 16-bit program counter address.'
        }
      },
      required: ['kind'],
      additionalProperties: false,
      oneOf: [
        { required: ['symbol'], not: { required: ['address'] } },
        { required: ['address'], not: { required: ['symbol'] } }
      ]
    },
    {
      type: 'object',
      properties: {
        kind: { type: 'string', const: 'memoryWrite' },
        address: {
          type: 'integer',
          minimum: 0,
          maximum: 0xffff,
          description: 'First inclusive watched address.'
        },
        endAddress: {
          type: 'integer',
          minimum: 0,
          maximum: 0xffff,
          description: 'Last inclusive watched address; range at most 4096 bytes.'
        },
        value: {
          type: 'integer',
          minimum: 0,
          maximum: 255,
          description: 'Written byte value to match after masking.'
        },
        mask: {
          type: 'integer',
          minimum: 0,
          maximum: 255,
          description: 'Byte mask for value matching; requires value (default 255 when value set).'
        }
      },
      required: ['kind', 'address'],
      additionalProperties: false,
      $comment:
        'Runtime validation enforces address <= endAddress and endAddress - address <= 4095 (inclusive range at most 4096 bytes) before any session starts; JSON Schema cannot compare two numeric properties.',
      allOf: [
        {
          if: { required: ['mask'] },
          then: { required: ['value'] }
        }
      ]
    }
  ]
}

/** Strip the binary screenshot so only the selected image seam carries pixels. */
function publicStandard(result: StandardRunResult): Omit<StandardRunResult, 'screenshot'> {
  return {
    standard: result.standard,
    ok: result.ok,
    ...(result.error !== undefined ? { error: result.error } : {}),
    ...(result.frames !== undefined ? { frames: result.frames } : {}),
    ...(result.elapsedSeconds !== undefined ? { elapsedSeconds: result.elapsedSeconds } : {}),
    ...(result.cycles !== undefined ? { cycles: result.cycles } : {}),
    ...(result.gameTicks !== undefined ? { gameTicks: result.gameTicks } : {}),
    ...(result.gameTicksPerSecond !== undefined
      ? { gameTicksPerSecond: result.gameTicksPerSecond }
      : {}),
    ...(result.measurementMethod !== undefined
      ? { measurementMethod: result.measurementMethod }
      : {}),
    ...(result.position !== undefined ? { position: result.position } : {}),
    ...(result.registers !== undefined ? { registers: result.registers } : {}),
    ...(result.memory !== undefined ? { memory: result.memory } : {})
  }
}

function finalImages(
  mode: PalNtscArgs['includeImages'],
  pal: StandardRunResult,
  ntsc: StandardRunResult
): McpImage[] {
  if (mode === 'none') return []
  const images: McpImage[] = []
  for (const result of [pal, ntsc]) {
    if (!result.ok || result.screenshot === undefined) continue
    images.push({ data: result.screenshot.toString('base64'), mimeType: 'image/png' })
  }
  return images
}

/**
 * Run `pal_ntsc_test` in two temporary headless sessions without touching the
 * primary session. The tool only reads the primary's last build and start
 * options; it never starts, stops, pauses or reads the primary emulator.
 */
export function palNtscTestTool(overrides: Partial<PalNtscToolDeps> = {}): McpToolDef<PalNtscArgs> {
  const deps: PalNtscToolDeps = {
    createSession: overrides.createSession ?? (() => new ViceSession()),
    readPrg: overrides.readPrg ?? ((path: string) => readFileSync(path))
  }

  return {
    name: 'pal_ntsc_test',
    description:
      'Experimental: run one resolved build in fresh PAL and NTSC sessions with equal_frames, equal_time or checkpoint-counted equal_game_ticks timing, then compare results.',
    parameters: {
      type: 'object',
      oneOf: [
        {
          type: 'object',
          properties: {
            mode: {
              type: 'string',
              const: 'equal_frames',
              default: 'equal_frames',
              description:
                'Comparison mode; equal_frames advances the same frame count on both standards (default when omitted).'
            },
            frames: {
              type: 'integer',
              minimum: MIN_PAL_NTSC_FRAMES,
              maximum: MAX_PAL_NTSC_FRAMES,
              default: DEFAULT_PAL_NTSC_FRAMES,
              description: `Frame boundaries to advance per standard, ${MIN_PAL_NTSC_FRAMES}-${MAX_PAL_NTSC_FRAMES} (default ${DEFAULT_PAL_NTSC_FRAMES}).`
            },
            ...commonParameterProperties
          },
          additionalProperties: false
        },
        {
          type: 'object',
          properties: {
            mode: {
              type: 'string',
              const: 'equal_time',
              description:
                'Comparison mode; equal_time advances different frame counts so both standards run for the requested duration.'
            },
            seconds: {
              type: 'number',
              minimum: 0.001,
              maximum: 60,
              description:
                'Requested duration in seconds, 0.001-60; pass exactly one of seconds or durationMs.'
            },
            durationMs: {
              type: 'integer',
              minimum: 1,
              maximum: 60_000,
              description:
                'Requested duration in whole milliseconds, 1-60000; pass exactly one of seconds or durationMs.'
            },
            ...commonParameterProperties
          },
          required: ['mode'],
          additionalProperties: false,
          oneOf: [
            { required: ['seconds'], not: { required: ['durationMs'] } },
            { required: ['durationMs'], not: { required: ['seconds'] } }
          ]
        },
        {
          type: 'object',
          properties: {
            mode: {
              type: 'string',
              const: 'equal_game_ticks',
              description:
                'Comparison mode; equal_game_ticks counts matching checkpoint events until gameTicks completes per standard.'
            },
            gameTicks: {
              type: 'integer',
              minimum: MIN_GAME_TICKS,
              maximum: MAX_GAME_TICKS,
              description: `Exact matching tick events to count per standard, ${MIN_GAME_TICKS}-${MAX_GAME_TICKS}.`
            },
            tick: {
              ...tickParameterSchema,
              description:
                'Inline tick contract; overrides project config testing.gameTick and requires a pc address/symbol or memoryWrite range.'
            },
            maxFrames: {
              type: 'integer',
              minimum: MIN_PAL_NTSC_FRAMES,
              maximum: MAX_PAL_NTSC_FRAMES,
              default: DEFAULT_MAX_GAME_FRAMES,
              description: `Frame-boundary cap per standard before failing, 1-3600 (default ${DEFAULT_MAX_GAME_FRAMES}).`
            },
            ...commonParameterProperties
          },
          required: ['mode', 'gameTicks'],
          additionalProperties: false
        }
      ]
    },
    permission: 'emulator-control',
    parse: (args) => palNtscArgs.parse(args),
    execute: async (args, ctx) => {
      const vice = ctx.session.vice
      const primaryMachine = vice.lastOptions?.machine ?? ctx.session.config?.machine
      if (primaryMachine !== undefined && !SUPPORTED_MACHINES.has(primaryMachine)) {
        throw new Error(UNSUPPORTED_MACHINE_MESSAGE)
      }
      const store = ctx.session.artifacts
      if (!store) throw new Error(NO_STORE_MESSAGE)

      const live =
        typeof vice.live === 'boolean'
          ? vice.live
          : vice.state === 'running' || vice.state === 'stopped'
      const target = await resolvePalNtscTarget(
        {
          source: args.source,
          ...(args.buildId !== undefined ? { buildId: args.buildId } : {}),
          requireRunningMatch: args.requireRunningMatch
        },
        {
          store,
          primary: {
            live,
            ...(vice.runningBuild !== undefined ? { runningBuild: vice.runningBuild } : {})
          },
          ...(ctx.session.lastBuild !== undefined ? { lastBuild: ctx.session.lastBuild } : {})
        }
      )

      const request: PalNtscRequest = {
        machine: target.machine,
        prgPath: target.prgPath,
        build: target.identity,
        buildStore: store,
        labels: target.labels,
        sourceResolved: target.sourceResolved,
        ...(target.primaryBuild !== undefined ? { primaryBuild: target.primaryBuild } : {}),
        ...(target.runAddress !== undefined ? { runAddress: target.runAddress } : {}),
        ...(target.breakpointAddr !== undefined ? { breakpointAddr: target.breakpointAddr } : {}),
        ...(vice.lastOptions?.model !== undefined ? { model: vice.lastOptions.model } : {})
      }

      let options: PalNtscOptions = args
      if (args.mode === 'equal_game_ticks') {
        const tick = args.tick ?? ctx.session.config?.testing?.gameTick
        if (tick === undefined) throw new Error(NO_GAME_TICK_MESSAGE)
        options = args.tick !== undefined ? args : { ...args, tick }
      }

      const result = await palNtscTest(request, options, deps)
      return {
        ...result,
        warnings: [...target.warnings, ...result.warnings],
        pal: publicStandard(result.pal),
        ntsc: publicStandard(result.ntsc),
        __mcpImages: finalImages(args.includeImages, result.pal, result.ntsc)
      }
    }
  }
}

export type { PalNtscArgs, PalNtscCompareRange }
