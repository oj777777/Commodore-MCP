// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod'
import { ViceControl } from '../../core/main/vice/control'
import {
  runCpuProfile,
  validateCpuProfileRequest,
  type CpuProfileControl,
  type CpuProfileSession
} from '../../core/main/vice/profiler'
import { requireLiveness } from '../../core/main/vice/sessionErrors'
import { ViceSession } from '../../core/main/vice/session'
import { SERVER_VERSION } from '../version'
import type { McpToolDef } from './types'

const noArgs = z.object({})
const frameAdvanceArgs = z.object({
  count: z.number().int().min(0).max(1000).default(1),
  boundaryLine: z.number().int().min(1).max(0xffff).optional(),
  align: z.boolean().default(false),
  resume: z.boolean().default(false)
})
const rasterBreakpointArgs = z.object({
  line: z.number().int().min(0).max(0xffff),
  cycle: z.number().int().min(0).max(0xffff).optional(),
  maxSteps: z.number().int().min(0).default(256)
})
const memoryWatchpointArgs = z.object({
  action: z.enum(['add', 'remove', 'list', 'wait']),
  id: z.union([z.number().int().min(0), z.string().min(1)]).optional(),
  start: z.number().int().min(0).max(0xffff).optional(),
  end: z.number().int().min(0).max(0xffff).optional(),
  kind: z.enum(['read', 'write', 'access']).optional(),
  condition: z.string().max(255).optional(),
  temporary: z.boolean().default(false),
  timeoutMs: z.number().int().min(1).max(300_000).default(10_000)
})
const executionTraceArgs = z.object({
  count: z.number().int().min(1).max(100).default(20)
})
const irqRangeArgs = z
  .object({
    start: z.number().int().min(0).max(0xffff),
    end: z.number().int().min(0).max(0xffff),
    label: z.string().min(1).max(48)
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.start > value.end) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['end'],
        message: 'IRQ range end must be greater than or equal to start.'
      })
    }
  })

const cpuProfileArgs = z
  .object({
    frames: z.number().int().min(1).max(1000).default(1),
    perFrame: z.boolean().default(false),
    top: z.number().int().min(1).max(500).default(50),
    resume: z.boolean().default(false),
    warmupFrames: z.number().int().min(0).max(120).default(0),
    target: z.enum(['primary', 'isolated']).default('primary'),
    source: z.enum(['last_build', 'build_id']).optional(),
    buildId: z
      .string()
      .min(1)
      .refine((value) => value.trim().length > 0, {
        message: 'CPU profile buildId must not be blank.'
      })
      .optional(),
    snapshot: z
      .string()
      .min(1)
      .max(4096)
      .refine((value) => !value.includes('\0'), {
        message: 'CPU profile snapshot must not contain NUL bytes.'
      })
      .optional(),
    method: z.enum(['auto', 'chis', 'vice']).default('auto'),
    irqRanges: z.array(irqRangeArgs).min(1).max(8).optional(),
    irqSymbols: z
      .array(
        z
          .string()
          .min(1)
          .refine((value) => value.trim().length > 0, {
            message: 'CPU profile irqSymbols entries must not be blank.'
          })
      )
      .min(1)
      .max(8)
      .optional(),
    timeoutMs: z.number().int().min(1000).max(300_000).default(120_000)
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.perFrame && value.frames > 32) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['frames'],
        message:
          'Per-frame profiling supports at most 32 frames; use aggregate mode or fewer frames.'
      })
    }
    if (value.target === 'isolated' && value.resume) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['resume'],
        message:
          'CPU profile resume is only supported for target "primary"; omit resume or use target "primary".'
      })
    }
    if (
      value.target === 'primary' &&
      (value.source !== undefined || value.buildId !== undefined || value.snapshot !== undefined)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['target'],
        message: 'CPU profile target "primary" cannot use source, buildId or snapshot.'
      })
    }
    if (value.source === 'build_id' && value.buildId === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['buildId'],
        message: 'CPU profile source "build_id" requires buildId.'
      })
    }
    if (value.buildId !== undefined && value.source !== 'build_id') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['buildId'],
        message: 'CPU profile buildId requires source "build_id".'
      })
    }
    if (
      value.snapshot !== undefined &&
      (value.source !== undefined || value.buildId !== undefined)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['snapshot'],
        message: 'CPU profile snapshot cannot be combined with source or buildId.'
      })
    }
    if (value.irqRanges !== undefined && value.irqSymbols !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['irqSymbols'],
        message: 'CPU profile request must use either irqRanges or irqSymbols, not both.'
      })
    }
  })

type NoArgs = z.infer<typeof noArgs>
type FrameAdvanceArgs = z.infer<typeof frameAdvanceArgs>
type RasterBreakpointArgs = z.infer<typeof rasterBreakpointArgs>
type MemoryWatchpointArgs = z.infer<typeof memoryWatchpointArgs>
type ExecutionTraceArgs = z.infer<typeof executionTraceArgs>
type CpuProfileArgs = z.infer<typeof cpuProfileArgs>

/** Report the absolute cycle count, raster position and server frame position. */
export function cycleCountTool(): McpToolDef<NoArgs> {
  return {
    name: 'cycle_count',
    description:
      'Report the absolute cycle count, raster line and cycle, video geometry and server frame position.',
    parameters: {
      type: 'object',
      properties: {},
      required: []
    },
    permission: 'read',
    parse: (args) => noArgs.parse(args),
    execute: async (_args, ctx) => {
      requireLiveness(ctx.session.vice, { textMonitor: true })
      return ctx.session.withResume(() => ctx.session.control.timing())
    }
  }
}

/**
 * Advance whole frame boundaries. Unlike read-only timing calls this leaves the
 * CPU stopped at the boundary unless the caller requests a resume.
 */
export function frameAdvanceTool(): McpToolDef<FrameAdvanceArgs> {
  return {
    name: 'frame_advance',
    description:
      'Advance one or more VIC-II frame boundaries deterministically, optionally aligning first, and leave the CPU stopped unless resume is true.',
    parameters: {
      type: 'object',
      properties: {
        count: {
          type: 'number',
          description: 'Number of frame boundaries to advance, 0-1000 (default 1).'
        },
        boundaryLine: {
          type: 'number',
          description:
            'Raster line that marks a frame boundary, 1 to linesPerFrame-1. Defaults to the active boundary.'
        },
        align: {
          type: 'boolean',
          description: 'Move to the next boundary first without counting it.'
        },
        resume: {
          type: 'boolean',
          description: 'Resume the CPU after the final boundary instead of leaving it stopped.'
        }
      },
      required: []
    },
    permission: 'emulator-control',
    parse: (args) => frameAdvanceArgs.parse(args),
    execute: async (args, ctx) => {
      requireLiveness(ctx.session.vice, { textMonitor: true })
      const linesPerFrame = ctx.session.control.linesPerFrame ?? null
      if (
        args.boundaryLine !== undefined &&
        linesPerFrame !== null &&
        (args.boundaryLine < 1 || args.boundaryLine > linesPerFrame - 1)
      ) {
        throw new Error(`boundaryLine must be between 1 and ${linesPerFrame - 1}.`)
      }
      return ctx.session.control.frameAdvance({
        count: args.count,
        ...(args.boundaryLine !== undefined ? { boundaryLine: args.boundaryLine } : {}),
        align: args.align,
        resume: args.resume
      })
    }
  }
}

/**
 * Run to a VIC-II raster line and optional raster cycle. The CPU is left
 * stopped at the first instruction at or after the requested position.
 */
export function rasterBreakpointTool(): McpToolDef<RasterBreakpointArgs> {
  return {
    name: 'raster_breakpoint',
    description:
      'Run to a VIC-II raster line and optional instruction-granular raster cycle, leaving the CPU stopped.',
    parameters: {
      type: 'object',
      properties: {
        line: {
          type: 'number',
          description: 'Raster line to stop on, 0 to linesPerFrame-1.'
        },
        cycle: {
          type: 'number',
          description:
            'Optional raster cycle on that line; stops at the first instruction at or after it.'
        },
        maxSteps: {
          type: 'number',
          description:
            'Maximum instructions to step for an exact cycle (default 256); values above 1024 are capped.'
        }
      },
      required: ['line']
    },
    permission: 'emulator-control',
    parse: (args) => rasterBreakpointArgs.parse(args),
    execute: async (args, ctx) => {
      requireLiveness(ctx.session.vice, { textMonitor: true, stopped: true })
      return ctx.session.control.rasterBreakpoint({
        line: args.line,
        ...(args.cycle !== undefined ? { cycle: args.cycle } : {}),
        maxSteps: args.maxSteps
      })
    }
  }
}

/**
 * Report the last executed instructions from the text monitor's CPU history,
 * attributing each address to the nearest build symbol at or below it.
 */
export function executionTraceTool(): McpToolDef<ExecutionTraceArgs> {
  return {
    name: 'execution_trace',
    description:
      'Report the last executed instructions from the CPU, with registers, flags, cycles and attribution to the nearest build symbol at or below each address.',
    parameters: {
      type: 'object',
      properties: {
        count: {
          type: 'number',
          description: 'Number of executed instructions to report, 1-100 (default 20).'
        }
      },
      required: []
    },
    permission: 'read',
    parse: (args) => executionTraceArgs.parse(args),
    execute: async (args, ctx) => {
      requireLiveness(ctx.session.vice, { textMonitor: true })
      return ctx.session.withResume(() =>
        ctx.session.control.executionTrace(args.count, ctx.session.symbols)
      )
    }
  }
}

/** Injection seams so cpu_profile tool tests never need a real isolated child. */
export interface CpuProfileToolDeps {
  createSession?: () => CpuProfileSession
  createControl?: (
    session: CpuProfileSession,
    artifacts: NonNullable<McpSessionArtifacts>,
    machine: Parameters<typeof runCpuProfile>[1]['machine'],
    videoStandard: 'PAL' | 'NTSC'
  ) => CpuProfileControl
  now?: () => number
  cleanupGraceMs?: number
}

type McpSessionArtifacts = Parameters<typeof runCpuProfile>[1]['artifacts']

/**
 * Profile routines over aligned VIC-II frames. Steady-state chis sampling is
 * preferred with a documented vice-function-context fallback; the CPU stays
 * stopped unless resume is true.
 */
export function cpuProfileTool(overrides: CpuProfileToolDeps = {}): McpToolDef<CpuProfileArgs> {
  const createSession: () => CpuProfileSession =
    overrides.createSession ?? (() => new ViceSession() as unknown as CpuProfileSession)
  const createControl =
    overrides.createControl ??
    ((
      session: CpuProfileSession,
      artifacts: NonNullable<McpSessionArtifacts>,
      machine: Parameters<typeof runCpuProfile>[1]['machine'],
      videoStandard: 'PAL' | 'NTSC'
    ) =>
      new ViceControl({
        session: session as unknown as ViceSession,
        artifacts,
        machine,
        videoStandard
      }) as unknown as CpuProfileControl)
  return {
    name: 'cpu_profile',
    description:
      'Profile routines over VIC-II frames with steady-state chis instruction sampling, vice-function-context fallback, coverage and optional IRQ ranges; CPU stays stopped unless resume.',
    parameters: {
      type: 'object',
      properties: {
        frames: {
          type: 'number',
          description: 'Number of whole frames to profile, 1-1000 (default 1).'
        },
        perFrame: {
          type: 'boolean',
          description:
            'Return one profile per frame instead of one aggregate sample (max 32 frames).'
        },
        top: {
          type: 'number',
          description: 'Number of routines to report, 1-500 (default 50).'
        },
        resume: {
          type: 'boolean',
          description:
            'Resume the primary CPU after successful profiling instead of leaving it stopped.'
        },
        warmupFrames: {
          type: 'number',
          description:
            'Complete frames to advance after alignment before profiling, 0-120 (default 0).'
        },
        target: {
          type: 'string',
          enum: ['primary', 'isolated'],
          description:
            'Profile the live primary session or an isolated temporary VICE from the verified build.'
        },
        source: {
          type: 'string',
          enum: ['last_build', 'build_id'],
          description: 'Isolated build source (default last_build); primary rejects source.'
        },
        buildId: {
          type: 'string',
          description:
            'Verified build ID for source "build_id" (required iff build_id, rejected otherwise).'
        },
        snapshot: {
          type: 'string',
          description:
            'Isolated-only snapshot cache name or permitted .vsf path; restores initialized state and skips entry wait.'
        },
        method: {
          type: 'string',
          enum: ['auto', 'chis', 'vice'],
          description:
            'Sampling method: auto prefers chis with vice fallback, chis never falls back, vice uses legacy profile flat.'
        },
        irqRanges: {
          type: 'array',
          description:
            '1-8 inclusive IRQ address ranges (label 1-48) used for PC-range separation; XOR irqSymbols.',
          items: {
            type: 'object',
            properties: {
              start: { type: 'number', description: 'Inclusive start address 0-65535.' },
              end: { type: 'number', description: 'Inclusive end address 0-65535 (>= start).' },
              label: { type: 'string', description: 'Range label, 1-48 characters.' }
            },
            required: ['start', 'end', 'label']
          }
        },
        irqSymbols: {
          type: 'array',
          description: '1-8 verified build symbols resolved to PC ranges; XOR irqRanges.',
          items: { type: 'string' }
        },
        timeoutMs: {
          type: 'number',
          description: 'Wall deadline in milliseconds, 1000-300000 (default 120000).'
        }
      },
      required: []
    },
    permission: 'emulator-control',
    parse: (args) => cpuProfileArgs.parse(args),
    execute: async (args, ctx) => {
      validateCpuProfileRequest(args)
      const allowsEmulatorWrite =
        typeof ctx.session.allows === 'function' ? ctx.session.allows('emulator-write') : false
      if (args.snapshot !== undefined && !allowsEmulatorWrite) {
        throw new Error(
          'CPU profile snapshot requires the emulator-write permission; start the server with --full or --agent.'
        )
      }
      const vice = ctx.session.vice
      const control = ctx.session.control
      const lastBuild = ctx.session.lastBuild
      const primaryBuild = vice.runningBuild ?? lastBuild?.artifacts.build
      const machine =
        primaryBuild?.machine ?? ctx.session.config?.machine ?? control.machine ?? ('c64' as const)
      const videoStandard = control.videoStandard ?? ctx.session.videoStandard ?? 'PAL'
      const primaryControl = control as unknown as CpuProfileControl
      return runCpuProfile(args, {
        signal: ctx.signal,
        serverVersion: SERVER_VERSION,
        primarySession: vice as unknown as CpuProfileSession,
        primaryControl,
        ...(ctx.session.symbols !== undefined ? { primarySymbols: ctx.session.symbols } : {}),
        ...(primaryBuild !== undefined ? { primaryBuild } : {}),
        ...(lastBuild?.artifacts.labels !== undefined
          ? { primaryLabels: lastBuild.artifacts.labels }
          : {}),
        ...(lastBuild !== undefined ? { primaryLastBuild: lastBuild } : {}),
        ...(ctx.session.artifacts !== undefined ? { artifacts: ctx.session.artifacts } : {}),
        machine,
        videoStandard,
        headless: ctx.session.headless ?? true,
        ...(vice.lastOptions?.model !== undefined ? { model: vice.lastOptions.model } : {}),
        allowSnapshot: allowsEmulatorWrite,
        createSession,
        createControl,
        ...(overrides.now !== undefined ? { now: overrides.now } : {}),
        ...(overrides.cleanupGraceMs !== undefined
          ? { cleanupGraceMs: overrides.cleanupGraceMs }
          : {})
      })
    }
  }
}

/**
 * Add, remove, list or wait for grouped read/write/access memory watchpoints.
 * `wait` resumes once; every other action leaves the CPU stopped.
 */
export function memoryWatchpointTool(): McpToolDef<MemoryWatchpointArgs> {
  return {
    name: 'memory_watchpoint',
    description:
      'Add, remove, list or wait for grouped read/write/access memory watchpoints, leaving the CPU stopped except while wait runs.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['add', 'remove', 'list', 'wait'],
          description: 'Watchpoint operation to perform.'
        },
        id: {
          anyOf: [{ type: 'number' }, { type: 'string' }],
          description: 'Checkpoint number, group primary or group ID used by remove and wait.'
        },
        start: {
          type: 'number',
          description: 'Inclusive start address, 0-65535.'
        },
        end: {
          type: 'number',
          description: 'Inclusive end address, 0-65535 (at least start).'
        },
        kind: {
          type: 'string',
          enum: ['read', 'write', 'access'],
          description: 'Access type; access creates a read and a write checkpoint.'
        },
        condition: {
          type: 'string',
          description: 'Optional VICE condition expression (at most 255 bytes).'
        },
        temporary: {
          type: 'boolean',
          description: 'Delete the watchpoint after its first hit (default false).'
        },
        timeoutMs: {
          type: 'number',
          description: 'Wait timeout in milliseconds, 1-300000 (default 10000).'
        }
      },
      required: ['action']
    },
    permission: 'emulator-control',
    parse: (args) => memoryWatchpointArgs.parse(args),
    execute: async (args, ctx) => {
      requireLiveness(ctx.session.vice, { stopped: true })
      return ctx.session.control.memoryWatchpoint(args)
    }
  }
}
