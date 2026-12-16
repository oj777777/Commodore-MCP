// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod'
import { frameBudgetMarkerFromConfig } from '../../core/main/project/config'
import {
  DEFAULT_FRAME_BUDGET_BOUNDARY_LINE,
  DEFAULT_FRAME_BUDGET_FRAMES,
  DEFAULT_FRAME_BUDGET_WARMUP,
  MAX_FRAME_BUDGET_CYCLES,
  MAX_FRAME_BUDGET_FRAMES,
  MAX_FRAME_BUDGET_RESERVED,
  MAX_FRAME_BUDGET_WARMUP,
  MIN_FRAME_BUDGET_CYCLES,
  MIN_FRAME_BUDGET_FRAMES,
  MIN_FRAME_BUDGET_WARMUP,
  resolveFrameBudgetTarget,
  runFrameBudget,
  type FrameBudgetMarkerSource,
  type FrameBudgetRequest,
  type FrameBudgetResult,
  type FrameBudgetSession,
  type FrameBudgetTarget
} from '../../core/main/vice/frameBudget'
import { ViceSession } from '../../core/main/vice/session'
import {
  frameBudgetMarkerSchema,
  parseFrameBudgetMarker,
  type FrameBudgetMarker
} from '../../core/shared/types'
import { SERVER_VERSION } from '../version'
import type { McpToolDef } from './types'

const NO_STORE_MESSAGE =
  'Frame budget analysis needs the session artifact store; reopen the project before retrying.'
const MISSING_MARKER_MESSAGE =
  'Frame budget analysis needs a marker; pass marker inline or configure testing.frameBudget.marker in commodore-studio.json.'

const frameBudgetArgs = z
  .object({
    frames: z
      .number()
      .int()
      .min(MIN_FRAME_BUDGET_FRAMES)
      .max(MAX_FRAME_BUDGET_FRAMES)
      .default(DEFAULT_FRAME_BUDGET_FRAMES),
    warmupFrames: z
      .number()
      .int()
      .min(MIN_FRAME_BUDGET_WARMUP)
      .max(MAX_FRAME_BUDGET_WARMUP)
      .default(DEFAULT_FRAME_BUDGET_WARMUP),
    marker: frameBudgetMarkerSchema.optional(),
    markerPolicy: z.enum(['strict', 'tolerant']).default('strict'),
    budgetCycles: z
      .number()
      .int()
      .min(MIN_FRAME_BUDGET_CYCLES)
      .max(MAX_FRAME_BUDGET_CYCLES)
      .optional(),
    reservedCycles: z.number().int().min(0).max(MAX_FRAME_BUDGET_RESERVED).default(0),
    boundaryLine: z.number().int().min(1).max(0xffff).optional(),
    perFrame: z.boolean().default(true),
    includeWorstTrace: z.boolean().default(false),
    target: z.enum(['primary', 'isolated']).default('primary'),
    resume: z.boolean().default(false)
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.target === 'isolated' && value.resume === true) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['resume'],
        message: 'resume is only supported when target is "primary".'
      })
    }
  })

export type FrameBudgetArgs = z.infer<typeof frameBudgetArgs>

/** Injection seam so tool tests never spawn a real VICE child. */
export interface FrameBudgetToolDeps {
  createSession?: () => FrameBudgetSession
}

const markerParameterSchema = {
  oneOf: [
    {
      type: 'object',
      properties: {
        kind: { type: 'string', const: 'pc' },
        symbol: {
          type: 'string',
          minLength: 1,
          pattern: '\\S',
          description: 'Non-whitespace label name resolved from the selected build labels.'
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

/**
 * Analyze a marker timeline in either the live primary session (default) or
 * an isolated temporary VICE session running the verified immutable build.
 * Registered in 3.0.0 and never batch-allowlisted.
 */
export function frameBudgetTool(
  overrides: Partial<FrameBudgetToolDeps> = {}
): McpToolDef<FrameBudgetArgs> {
  const createSession: () => FrameBudgetSession =
    overrides.createSession ?? (() => new ViceSession())

  return {
    name: 'frame_budget',
    description:
      'Measure per-frame work cycles between checkpoint markers, compare against PAL/NTSC geometry or an explicit budget, and report overruns.',
    parameters: {
      type: 'object',
      properties: {
        frames: {
          type: 'integer',
          minimum: MIN_FRAME_BUDGET_FRAMES,
          maximum: MAX_FRAME_BUDGET_FRAMES,
          default: DEFAULT_FRAME_BUDGET_FRAMES,
          description: `Measured frame intervals requested, ${MIN_FRAME_BUDGET_FRAMES}-${MAX_FRAME_BUDGET_FRAMES} (default ${DEFAULT_FRAME_BUDGET_FRAMES}).`
        },
        warmupFrames: {
          type: 'integer',
          minimum: MIN_FRAME_BUDGET_WARMUP,
          maximum: MAX_FRAME_BUDGET_WARMUP,
          default: DEFAULT_FRAME_BUDGET_WARMUP,
          description: `Initial frame windows excluded before the baseline marker, ${MIN_FRAME_BUDGET_WARMUP}-${MAX_FRAME_BUDGET_WARMUP} (default ${DEFAULT_FRAME_BUDGET_WARMUP}).`
        },
        marker: {
          ...markerParameterSchema,
          description:
            'Inline marker contract; overrides project config testing.frameBudget.marker.'
        },
        markerPolicy: {
          type: 'string',
          enum: ['strict', 'tolerant'],
          default: 'strict',
          description:
            'strict fails on missing, duplicate or non-monotonic markers; tolerant reports anomalies and excludes ambiguous intervals.'
        },
        budgetCycles: {
          type: 'integer',
          minimum: MIN_FRAME_BUDGET_CYCLES,
          maximum: MAX_FRAME_BUDGET_CYCLES,
          description:
            'Explicit per-frame budget cycles; sets budgetModel "explicit" and ignores reservedCycles.'
        },
        reservedCycles: {
          type: 'integer',
          minimum: 0,
          maximum: MAX_FRAME_BUDGET_RESERVED,
          default: 0,
          description:
            'Cycles subtracted from the geometry frame budget only (default 0; must stay below the frame geometry).'
        },
        boundaryLine: {
          type: 'integer',
          minimum: 1,
          maximum: 0xffff,
          description: `VIC-II raster frame boundary line, 1 to linesPerFrame-1 (default ${DEFAULT_FRAME_BUDGET_BOUNDARY_LINE}).`
        },
        perFrame: {
          type: 'boolean',
          default: true,
          description: 'Include per-frame measurement rows (capped at 3600 rows).'
        },
        includeWorstTrace: {
          type: 'boolean',
          default: false,
          description:
            'Attempt an optional text-monitor chis CPU history trace; degrades with a warning when unavailable.'
        },
        target: {
          type: 'string',
          enum: ['primary', 'isolated'],
          default: 'primary',
          description:
            'primary measures the live verified session; isolated runs a fresh temporary VICE from the verified build without touching primary.'
        },
        resume: {
          type: 'boolean',
          default: false,
          description:
            'Resume the primary CPU after a successful primary run (primary only; default false).'
        }
      },
      required: [],
      additionalProperties: false
    },
    permission: 'emulator-control',
    parse: (args) => frameBudgetArgs.parse(args),
    execute: async (args, ctx) => {
      const vice = ctx.session.vice
      const store = ctx.session.artifacts
      if (!store) throw new Error(NO_STORE_MESSAGE)

      let marker: FrameBudgetMarker
      let markerSource: FrameBudgetMarkerSource
      if (args.marker !== undefined) {
        marker = parseFrameBudgetMarker(args.marker)
        markerSource = 'request'
      } else {
        const configured = frameBudgetMarkerFromConfig(ctx.session.config)
        if (configured === undefined) throw new Error(MISSING_MARKER_MESSAGE)
        marker = configured
        markerSource = 'project-config'
      }

      const control = ctx.session.control as unknown as
        { videoStandard?: 'PAL' | 'NTSC' } | undefined
      const videoStandard = control?.videoStandard ?? ctx.session.videoStandard ?? 'PAL'
      const live =
        typeof vice.live === 'boolean'
          ? vice.live
          : vice.state === 'running' || vice.state === 'stopped'
      const target: FrameBudgetTarget = args.target
      const resolved = await resolveFrameBudgetTarget(target, {
        store,
        primary: {
          live,
          ...(vice.runningBuild !== undefined ? { runningBuild: vice.runningBuild } : {})
        },
        ...(ctx.session.lastBuild !== undefined ? { lastBuild: ctx.session.lastBuild } : {}),
        videoStandard,
        ...(vice.lastOptions?.model !== undefined ? { model: vice.lastOptions.model } : {})
      })

      const request: FrameBudgetRequest = {
        target,
        build: resolved.identity,
        machine: resolved.machine,
        videoStandard: resolved.videoStandard,
        labels: resolved.labels,
        prgPath: resolved.prgPath,
        buildStore: store,
        ...(resolved.model !== undefined ? { model: resolved.model } : {}),
        ...(resolved.runAddress !== undefined ? { runAddress: resolved.runAddress } : {}),
        ...(resolved.breakpointAddr !== undefined
          ? { breakpointAddr: resolved.breakpointAddr }
          : {}),
        frames: args.frames,
        warmupFrames: args.warmupFrames,
        marker,
        markerSource,
        markerPolicy: args.markerPolicy,
        ...(args.budgetCycles !== undefined ? { budgetCycles: args.budgetCycles } : {}),
        reservedCycles: args.reservedCycles,
        ...(args.boundaryLine !== undefined ? { boundaryLine: args.boundaryLine } : {}),
        perFrame: args.perFrame,
        includeWorstTrace: args.includeWorstTrace,
        resume: args.resume,
        serverVersion: SERVER_VERSION
      }

      const result: FrameBudgetResult = await runFrameBudget(request, {
        createSession,
        ...(target === 'primary' ? { primary: vice as unknown as FrameBudgetSession } : {})
      })
      return {
        ...result,
        warnings: [...resolved.warnings, ...result.warnings]
      }
    }
  }
}
