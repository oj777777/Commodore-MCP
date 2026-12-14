// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod'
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
const cpuProfileArgs = z.object({
  frames: z.number().int().min(1).max(1000).default(1),
  perFrame: z.boolean().default(false),
  top: z.number().int().min(1).max(500).default(50),
  resume: z.boolean().default(false)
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
    execute: async (_args, ctx) => ctx.session.withResume(() => ctx.session.control.timing())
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
    execute: async (args, ctx) =>
      ctx.session.control.rasterBreakpoint({
        line: args.line,
        ...(args.cycle !== undefined ? { cycle: args.cycle } : {}),
        maxSteps: args.maxSteps
      })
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
    execute: async (args, ctx) =>
      ctx.session.withResume(() =>
        ctx.session.control.executionTrace(args.count, ctx.session.symbols)
      )
  }
}

/**
 * Profile executed routines with the VICE text monitor. Aggregate mode samples
 * whole frames; per-frame mode returns one series entry per frame. `resume` is
 * explicit and defaults false, so a profile leaves the CPU stopped.
 */
export function cpuProfileTool(): McpToolDef<CpuProfileArgs> {
  return {
    name: 'cpu_profile',
    description:
      'Profile executed routines over VIC-II frames: total, self and percentage cycles by nearest build symbol, optional per-frame series. Overhead affects host speed, not emulated cycle accounting.',
    parameters: {
      type: 'object',
      properties: {
        frames: {
          type: 'number',
          description: 'Number of whole frames to profile, 1-1000 (default 1).'
        },
        perFrame: {
          type: 'boolean',
          description: 'Return one profile per frame instead of one aggregate sample.'
        },
        top: {
          type: 'number',
          description: 'Number of routines to report, 1-500 (default 50).'
        },
        resume: {
          type: 'boolean',
          description: 'Resume the CPU after successful profiling instead of leaving it stopped.'
        }
      },
      required: []
    },
    permission: 'emulator-control',
    parse: (args) => cpuProfileArgs.parse(args),
    execute: async (args, ctx) =>
      ctx.session.control.cpuProfile(
        {
          frames: args.frames,
          perFrame: args.perFrame,
          top: args.top,
          resume: args.resume
        },
        ctx.session.symbols
      )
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
    execute: async (args, ctx) => ctx.session.control.memoryWatchpoint(args)
  }
}
