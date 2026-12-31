// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod'
import { frameBudgetConfigFromConfig, frameBudgetMarkerFromConfig } from '../../core/main/project/config'
import {
  ACTIVE_BUDGET_NAME_PATTERN,
  ACTIVE_SUBSYSTEM_NAME_PATTERN,
  MAX_ACTIVE_BUDGET_CYCLES,
  MAX_ACTIVE_BUDGETS,
  MAX_ACTIVE_NAME_LENGTH,
  MAX_ACTIVE_SUBSYSTEMS,
  MAX_ACTIVE_TIMEOUT_MS,
  MIN_ACTIVE_BUDGET_CYCLES,
  MIN_ACTIVE_BUDGETS,
  MIN_ACTIVE_SUBSYSTEMS,
  MIN_ACTIVE_TIMEOUT_MS,
  resolveActiveFrameBudgetConfig
} from '../../core/main/vice/activeFrameBudget'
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

function hasNoControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code <= 0x1f || code === 0x7f) return false
  }
  return true
}

const activeSubsystemArgsSchema = z
  .object({
    name: z
      .string()
      .min(1)
      .max(MAX_ACTIVE_NAME_LENGTH)
      .regex(ACTIVE_SUBSYSTEM_NAME_PATTERN)
      .refine(hasNoControlCharacters, 'name must not contain control characters.'),
    start: frameBudgetMarkerSchema,
    end: frameBudgetMarkerSchema,
    budgetCycles: z
      .number()
      .int()
      .min(MIN_ACTIVE_BUDGET_CYCLES)
      .max(MAX_ACTIVE_BUDGET_CYCLES)
      .optional(),
    budgetMetric: z.enum(['inclusive', 'exclusive']).optional()
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.budgetMetric !== undefined && value.budgetCycles === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['budgetMetric'],
        message:
          'budgetMetric requires budgetCycles in the same subsystem; add budgetCycles or remove budgetMetric.'
      })
    }
  })

const activeBudgetArgsSchema = z
  .object({
    name: z
      .string()
      .min(1)
      .max(MAX_ACTIVE_NAME_LENGTH)
      .regex(ACTIVE_BUDGET_NAME_PATTERN)
      .refine(hasNoControlCharacters, 'name must not contain control characters.'),
    cycles: z.number().int().min(MIN_ACTIVE_BUDGET_CYCLES).max(MAX_ACTIVE_BUDGET_CYCLES)
  })
  .strict()

const frameBudgetArgs = z
  .object({
    mode: z.enum(['period', 'active']).optional(),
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
    resume: z.boolean().default(false),
    subsystems: z
      .array(activeSubsystemArgsSchema)
      .min(MIN_ACTIVE_SUBSYSTEMS)
      .max(MAX_ACTIVE_SUBSYSTEMS)
      .optional(),
    budgets: z
      .array(activeBudgetArgsSchema)
      .min(MIN_ACTIVE_BUDGETS)
      .max(MAX_ACTIVE_BUDGETS)
      .optional(),
    includeVicDmaEstimate: z.boolean().optional(),
    timeoutMs: z.number().int().min(MIN_ACTIVE_TIMEOUT_MS).max(MAX_ACTIVE_TIMEOUT_MS).optional()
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
    if (value.mode === 'active' && value.marker !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['marker'],
        message:
          'Frame budget active mode does not accept an inline marker; remove marker and declare start and end markers in subsystems instead.'
      })
    }
    if (value.mode === 'period') {
      for (const field of [
        'subsystems',
        'budgets',
        'includeVicDmaEstimate',
        'timeoutMs'
      ] as const) {
        if (value[field] !== undefined) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [field],
            message: `Frame budget active-only field "${field}" is not supported in period mode; remove ${field} or use mode "active".`
          })
        }
      }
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
      'Measure per-frame work cycles between markers (period) or active subsystem intervals with an optional VIC DMA estimate (active), and report budgets.',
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
        },
        mode: {
          type: 'string',
          enum: ['period', 'active'],
          description:
            'Effective measurement mode; defaults to period unless request/config selects active.'
        },
        subsystems: {
          type: 'array',
          minItems: MIN_ACTIVE_SUBSYSTEMS,
          maxItems: MAX_ACTIVE_SUBSYSTEMS,
          description:
            'Active mode subsystems (1-16) with start/end marker contracts and optional inclusive/exclusive budget.',
          items: {
            type: 'object',
            properties: {
              name: {
                type: 'string',
                minLength: 1,
                maxLength: MAX_ACTIVE_NAME_LENGTH,
                pattern: '^[A-Za-z0-9][A-Za-z0-9._-]*$',
                description: 'Unique subsystem name without control characters.'
              },
              start: {
                ...markerParameterSchema,
                description: 'Subsystem start marker contract.'
              },
              end: {
                ...markerParameterSchema,
                description: 'Subsystem end marker contract.'
              },
              budgetCycles: {
                type: 'integer',
                minimum: MIN_ACTIVE_BUDGET_CYCLES,
                maximum: MAX_ACTIVE_BUDGET_CYCLES,
                description: 'Optional subsystem per-frame budget cycles.'
              },
              budgetMetric: {
                type: 'string',
                enum: ['inclusive', 'exclusive'],
                description:
                  'Subsystem budget metric; requires budgetCycles and defaults to inclusive.'
              }
            },
            required: ['name', 'start', 'end'],
            additionalProperties: false
          }
        },
        budgets: {
          type: 'array',
          minItems: MIN_ACTIVE_BUDGETS,
          maxItems: MAX_ACTIVE_BUDGETS,
          description: 'Active mode total per-frame budgets (1-8).',
          items: {
            type: 'object',
            properties: {
              name: {
                type: 'string',
                minLength: 1,
                maxLength: MAX_ACTIVE_NAME_LENGTH,
                pattern: '^[A-Za-z0-9][A-Za-z0-9._-]*$',
                description: 'Unique budget name without control characters.'
              },
              cycles: {
                type: 'integer',
                minimum: MIN_ACTIVE_BUDGET_CYCLES,
                maximum: MAX_ACTIVE_BUDGET_CYCLES,
                description: 'Budget cycles per frame.'
              }
            },
            required: ['name', 'cycles'],
            additionalProperties: false
          }
        },
        includeVicDmaEstimate: {
          type: 'boolean',
          default: false,
          description: 'Active mode opt-in static VIC register DMA estimate; never affects pass.'
        },
        timeoutMs: {
          type: 'integer',
          minimum: MIN_ACTIVE_TIMEOUT_MS,
          maximum: MAX_ACTIVE_TIMEOUT_MS,
          description:
            'Active mode wall timeout override 1000-300000 ms; defaults to min(120000, max(10000, 2*expectedEmulatedMs+10000)).'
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

      const configView = frameBudgetConfigFromConfig(ctx.session.config)
      const modeResolution = resolveActiveFrameBudgetConfig({
        ...(args.mode !== undefined ? { requestMode: args.mode } : {}),
        ...(configView.mode !== undefined ? { configMode: configView.mode } : {}),
        ...(args.subsystems !== undefined ? { requestSubsystems: args.subsystems } : {}),
        ...(configView.subsystems !== undefined ? { configSubsystems: configView.subsystems } : {}),
        ...(args.budgets !== undefined ? { requestBudgets: args.budgets } : {}),
        ...(configView.budgets !== undefined ? { configBudgets: configView.budgets } : {}),
        ...(args.budgetCycles !== undefined ? { requestBudgetCycles: args.budgetCycles } : {}),
        ...(configView.includeVicDmaEstimate !== undefined
          ? { configIncludeVicDmaEstimate: configView.includeVicDmaEstimate }
          : {}),
        ...(args.includeVicDmaEstimate !== undefined
          ? { requestIncludeVicDmaEstimate: args.includeVicDmaEstimate }
          : {}),
        ...(args.marker !== undefined ? { requestMarker: args.marker } : {}),
        ...(configView.marker !== undefined ? { configMarker: configView.marker } : {}),
        requestReservedCycles: args.reservedCycles,
        ...(args.timeoutMs !== undefined ? { requestTimeoutMs: args.timeoutMs } : {})
      })

      let marker: FrameBudgetMarker | undefined
      let markerSource: FrameBudgetMarkerSource = 'request'
      if (modeResolution.mode === 'period') {
        if (args.marker !== undefined) {
          marker = parseFrameBudgetMarker(args.marker)
          markerSource = 'request'
        } else {
          const configured = frameBudgetMarkerFromConfig(ctx.session.config)
          if (configured === undefined) throw new Error(MISSING_MARKER_MESSAGE)
          marker = configured
          markerSource = 'project-config'
        }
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

      const baseRequest = {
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
        markerPolicy: args.markerPolicy,
        ...(args.budgetCycles !== undefined ? { budgetCycles: args.budgetCycles } : {}),
        reservedCycles: args.reservedCycles,
        ...(args.boundaryLine !== undefined ? { boundaryLine: args.boundaryLine } : {}),
        perFrame: args.perFrame,
        includeWorstTrace: args.includeWorstTrace,
        resume: args.resume,
        serverVersion: SERVER_VERSION
      }

      if (modeResolution.mode === 'period') {
        const request: FrameBudgetRequest = {
          ...baseRequest,
          ...(marker !== undefined ? { marker } : {}),
          markerSource
        }
        const result = await runFrameBudget(request, {
          createSession,
          ...(target === 'primary' ? { primary: vice as unknown as FrameBudgetSession } : {}),
          signal: ctx.signal
        })
        return {
          ...result,
          warnings: [...resolved.warnings, ...modeResolution.warnings, ...result.warnings]
        }
      }

      const active = modeResolution.active
      if (active === null) {
        throw new Error(
          'Frame budget active mode requires 1 to 16 subsystems; provide inline subsystems or configure testing.frameBudget.active.subsystems in commodore-studio.json.'
        )
      }
      const request: FrameBudgetRequest & { mode: 'active' } = {
        ...baseRequest,
        mode: 'active',
        markerSource: args.subsystems !== undefined ? 'request' : 'project-config',
        subsystems: active.subsystems,
        ...(active.budgets.length > 0 ? { budgets: active.budgets } : {}),
        includeVicDmaEstimate: active.includeVicDmaEstimate,
        ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {})
      }
      delete (request as { budgetCycles?: number }).budgetCycles
      const result = await runFrameBudget(request, {
        createSession,
        ...(target === 'primary' ? { primary: vice as unknown as FrameBudgetSession } : {}),
        signal: ctx.signal
      })
      return {
        ...result,
        warnings: [...resolved.warnings, ...modeResolution.warnings, ...result.warnings]
      }
    }
  }
}
