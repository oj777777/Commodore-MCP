// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { extname } from 'node:path'
import { z } from 'zod'
import { buildAndRun, buildProject } from '../../core/main/build/orchestrator'
import { toProjectRelative } from '../../core/main/project/files'
import type {
  BuildIdentity,
  BuildRequest,
  BuildResult,
  MachineId,
  Problem,
  ViceSessionState
} from '../../core/shared/types'
import { asciiToPetscii } from '../../core/main/vice/asciiPetscii'
import { RUN_UNTIL_DEFAULT_MS, runUntil } from '../../core/main/vice/runUntil'
import { requireLiveness } from '../../core/main/vice/sessionErrors'
import { disassembleAt, normaliseRegisters } from '../debug'
import {
  buildCropSidecar,
  defaultDisplayGeometry,
  parseCropSidecar,
  resolveCrop,
  validateCropForMachine,
  type CropMetadata,
  type CropMode,
  type DisplayGeometry
} from '../../core/main/vice/display'
import { decodeLiveScreenText } from '../../core/main/vice/screenDecoder'
import {
  captureExportFields,
  captureExportResultFields,
  commitCaptureExports,
  preflightCaptureExports,
  publicCropMetadata,
  validateCaptureExportOptions
} from './capture'
import type { McpToolContext, McpToolDef } from './types'

export { NO_VICE_SESSION_MESSAGE } from '../../core/main/vice/sessionErrors'
export const MEMORY_READ_MESSAGE = 'Memory reads need start <= end and cannot exceed 4096 bytes.'
export const MEMORY_WRITE_MESSAGE = 'Memory writes need 1 to 4096 bytes and must fit below $ffff.'
export const HEX_WRITE_MESSAGE = 'Write bytes as an even-length hexadecimal string.'
export const MISSING_PRG_MESSAGE = 'The build succeeded but produced no program to run.'

const MEMORY_LIMIT = 4096
const SCREENSHOT_PREFIX = 'data:image/png;base64,'

const noArgs = z.object({}).optional()
const breakpointArgs = z
  .object({
    action: z.enum(['add', 'remove', 'list']),
    address: z.number().int().min(0).max(0xffff).optional(),
    id: z.number().int().positive().optional()
  })
  .superRefine((value, ctx) => {
    if (value.action === 'add' && value.address === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'The add action needs an address.'
      })
    }
    if (value.action === 'remove' && value.id === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'The remove action needs a breakpoint id.'
      })
    }
  })
const runUntilArgs = z.object({
  address: z.number().int().min(0).max(0xffff).optional(),
  timeoutMs: z.number().optional()
})
const stepArgs = z.object({
  count: z.number().int().min(1).max(1000).default(1),
  over: z.boolean().optional()
})
const registersArgs = z.object({})
const memoryReadArgs = z.object({
  start: z.number().int().min(0).max(0xffff),
  end: z.number().int().min(0).max(0xffff),
  io: z.boolean().optional()
})
const memoryWriteArgs = z.object({
  start: z.number().int().min(0).max(0xffff),
  bytes: z.union([z.array(z.number().int().min(0).max(0xff)).min(1).max(MEMORY_LIMIT), z.string()])
})
const disassembleArgs = z.object({
  address: z.number().int().min(0).max(0xffff).optional(),
  count: z.number().int().min(1).max(64).optional()
})
const typeTextArgs = z.object({
  text: z.string().min(1).max(1000)
})
const screenshotArgs = z
  .object({
    crop: z.enum(['standard', 'legacy', 'full', 'active', 'native']).optional(),
    ...captureExportFields
  })
  .strict()
  .superRefine(validateCaptureExportOptions)
const screenTextArgs = z
  .object({
    source: z.enum(['auto', 'vic', 'static']).optional(),
    base: z.number().int().min(0).max(0xffff).optional(),
    cols: z.number().int().min(1).max(64).optional(),
    rows: z.number().int().min(1).max(32).optional()
  })
  .strict()

type NoArgs = z.infer<typeof noArgs>
type BreakpointArgs = z.infer<typeof breakpointArgs>
type RunUntilArgs = z.infer<typeof runUntilArgs>
type StepArgs = z.infer<typeof stepArgs>
type RegistersArgs = z.infer<typeof registersArgs>
type MemoryReadArgs = z.infer<typeof memoryReadArgs>
type MemoryWriteArgs = z.infer<typeof memoryWriteArgs>
type DisassembleArgs = z.infer<typeof disassembleArgs>
type TypeTextArgs = z.infer<typeof typeTextArgs>
type ScreenshotArgs = z.infer<typeof screenshotArgs>
type ScreenTextArgs = z.infer<typeof screenTextArgs>

interface RunResult {
  ok: boolean
  state: ViceSessionState
  problems: Problem[]
  prg?: string
  build?: BuildIdentity
}

interface StartResult extends RunResult {
  entry?: number
  /** Program counter once the start handshake settled. */
  pc?: number
  /** Set when the entry point was never reached. */
  error?: string
}

/** True when a tool can issue monitor commands against a live emulator. */
function hasSession(ctx: McpToolContext): boolean {
  try {
    requireLiveness(ctx.session.vice, {})
    return true
  } catch {
    return false
  }
}

function requireSession(ctx: McpToolContext): void {
  requireLiveness(ctx.session.vice, {})
}

function sessionMachine(ctx: McpToolContext): MachineId {
  const session = ctx.session as unknown as {
    context?: () => { config?: { machine?: MachineId } }
    config?: { machine?: MachineId }
    vice?: { lastOptions?: { machine?: MachineId } }
  }
  return (
    session.context?.().config?.machine ??
    session.config?.machine ??
    session.vice?.lastOptions?.machine ??
    'c64'
  )
}

function sessionVideoStandard(ctx: McpToolContext): 'PAL' | 'NTSC' {
  const session = ctx.session as unknown as {
    videoStandard?: 'PAL' | 'NTSC'
    control?: { videoStandard?: 'PAL' | 'NTSC' }
  }
  const value = session.videoStandard ?? session.control?.videoStandard ?? 'PAL'
  return value === 'NTSC' ? 'NTSC' : 'PAL'
}

/** `main` is the conventional entry label; otherwise the first emitted label wins. */
function entryFromLabels(labels?: Record<string, number>): number | undefined {
  if (!labels) return undefined
  if (labels.main !== undefined) return labels.main
  const first = Object.keys(labels)[0]
  return first === undefined ? undefined : labels[first]
}

function isBasicEntry(entryFile: string): boolean {
  return extname(entryFile).toLowerCase() === '.bas'
}

/** VICE accepts at most 255 PETSCII bytes in one keyboard-feed command. */
const MAX_KEYBOARD_BYTES = 255

/**
 * Split text into chunks that each fit one keyboard feed. Line endings are
 * normalised first because `ViceSession.keyboardFeed` collapses CRLF to one
 * byte, and chunking between `\r` and `\n` would type a stray carriage return.
 */
function chunkKeyboardText(text: string): string[] {
  const normalised = text.replace(/\r\n/g, '\n')
  const chunks: string[] = []
  let current = ''
  let size = 0
  for (const char of normalised) {
    const bytes = asciiToPetscii(char).length
    if (size + bytes > MAX_KEYBOARD_BYTES) {
      chunks.push(current)
      current = ''
      size = 0
    }
    current += char
    size += bytes
  }
  if (current.length > 0) chunks.push(current)
  return chunks
}

function buildRequest(ctx: McpToolContext, entryFile: string): BuildRequest {
  const { projectDir, config } = ctx.session.context()
  return {
    projectDir,
    entryFile,
    machine: config.machine,
    toolchain: config.toolchain
  }
}

function withPrg(projectDir: string, result: BuildResult, output: RunResult): RunResult {
  if (result.artifacts.prg) output.prg = toProjectRelative(projectDir, result.artifacts.prg)
  return output
}

function toHex(bytes: number[]): string {
  return bytes.map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

function parseWriteBytes(value: number[] | string): number[] {
  if (typeof value !== 'string') return value
  if (value.length === 0 || value.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(value)) {
    throw new Error(HEX_WRITE_MESSAGE)
  }
  const bytes: number[] = []
  for (let index = 0; index < value.length; index += 2) {
    bytes.push(Number.parseInt(value.slice(index, index + 2), 16))
  }
  return bytes
}

/** Emulator lifecycle, debugging, memory and screen tools. */
export function emulatorTools(): McpToolDef[] {
  const runTool: McpToolDef<NoArgs> = {
    name: 'run',
    description:
      'Build the open project and start it in the emulator, running to completion. Use start instead when you need to halt at the entry point for debugging.',
    parameters: {
      type: 'object',
      properties: {},
      required: []
    },
    permission: 'emulator-control',
    parse: (args) => noArgs.parse(args),
    execute: async (_args, ctx) => {
      const entryFile = await ctx.session.resolveEntry()
      const request = buildRequest(ctx, entryFile)
      const result = await buildAndRun(request, ctx.session.buildDeps())
      ctx.session.recordBuild(result)
      const output = withPrg(request.projectDir, result, {
        ok: result.ok,
        state: ctx.session.vice.state,
        problems: result.problems
      })
      const build = ctx.session.vice.runningBuild ?? result.artifacts.build
      if (build) output.build = build
      return output
    }
  }

  const startTool: McpToolDef<NoArgs> = {
    name: 'start',
    description:
      'Build the open project and start it halted at the entry label so breakpoints can be armed before the CPU moves. BASIC programs start and run immediately.',
    parameters: {
      type: 'object',
      properties: {},
      required: []
    },
    permission: 'emulator-control',
    parse: (args) => noArgs.parse(args),
    execute: async (_args, ctx) => {
      const entryFile = await ctx.session.resolveEntry()
      const request = buildRequest(ctx, entryFile)
      const result = await buildProject(request, ctx.session.buildDeps())
      // Failed builds are recorded as a no-op so the previous successful build
      // and its symbols stay available.
      ctx.session.recordBuild(result)
      if (!result.ok) {
        return {
          ok: false,
          state: ctx.session.vice.state,
          problems: result.problems
        } satisfies RunResult
      }

      const prgPath = result.artifacts.prg
      if (!prgPath) throw new Error(MISSING_PRG_MESSAGE)

      const entry = isBasicEntry(entryFile) ? undefined : entryFromLabels(result.artifacts.labels)

      // A fresh emulator must never inherit the previous program's memory.
      await ctx.session.vice.stop()
      const videoStandard = ctx.session.videoStandard === 'NTSC' ? 'ntsc' : 'pal'
      await ctx.session.vice.start({
        machine: request.machine,
        prgPath,
        headless: ctx.session.headless,
        runAddress: entry,
        breakpointAddr: entry,
        textMonitor: true,
        videoStandard,
        ...(result.artifacts.build ? { build: result.artifacts.build } : {})
      })

      // This path starts VICE directly instead of through buildDeps.startVice,
      // so it must reset the control epoch itself or the previous program's
      // frame count and geometry leak into the new run.
      ctx.session.control.reconfigure(request.machine, ctx.session.videoStandard)
      try {
        await ctx.session.control.resetEpoch()
      } catch (error) {
        // A missing text monitor must not turn a live start into a failure.
        console.warn('Could not reset the VICE stopwatch epoch:', error)
      }

      const output: StartResult = {
        ok: true,
        state: ctx.session.vice.state,
        problems: result.problems
      }
      withPrg(request.projectDir, result, output)
      const runningBuild = ctx.session.vice.runningBuild ?? result.artifacts.build
      if (runningBuild) output.build = runningBuild

      if (entry === undefined) {
        // BASIC autostart is resumed by the session; nothing to wait for.
        await ctx.session.vice.run()
      } else {
        // Assembly starts through the BASIC SYS path and a hidden entry
        // checkpoint; runToEntry() performs READY+SYS, consumes the stop and
        // removes the hidden checkpoint so the CPU halts exactly at entry.
        output.entry = entry
        try {
          const reached = await ctx.session.vice.runToEntry(RUN_UNTIL_DEFAULT_MS)
          output.pc = reached.pc
        } catch (error) {
          if (
            !(error instanceof Error) ||
            !/did not stop within/i.test(error.message) ||
            /Entry cleanup failed/i.test(error.message)
          ) {
            throw error
          }
          output.ok = false
          output.error = 'The program did not reach its entry point within 10 seconds.'
        }
      }

      output.state = ctx.session.vice.state
      return output
    }
  }

  const stopTool: McpToolDef<NoArgs> = {
    name: 'stop',
    description: 'Stop the emulator and dispose of its child process.',
    parameters: {
      type: 'object',
      properties: {},
      required: []
    },
    permission: 'emulator-control',
    parse: (args) => noArgs.parse(args),
    execute: async (_args, ctx) => {
      await ctx.session.vice.stop()
      return { ok: true, state: ctx.session.vice.state }
    }
  }

  const breakpointTool: McpToolDef<BreakpointArgs> = {
    name: 'breakpoint',
    description:
      'Manage execution breakpoints: add one at an address, remove one by checkpoint id, or list the active breakpoints.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['add', 'remove', 'list'],
          description: 'Operation to perform.'
        },
        address: {
          type: 'number',
          description: 'Breakpoint address for add, 0-65535.'
        },
        id: {
          type: 'number',
          description: 'Checkpoint id for remove.'
        }
      },
      required: ['action']
    },
    permission: 'emulator-control',
    parse: (args) => breakpointArgs.parse(args),
    execute: async (args, ctx) => {
      if (args.action === 'list') {
        if (!hasSession(ctx)) return { ok: true, breakpoints: [] }
        return { ok: true, breakpoints: ctx.session.vice.breakpoints }
      }

      requireSession(ctx)
      if (args.action === 'add') {
        await ctx.session.vice.setBreakpoint(args.address as number)
      } else {
        await ctx.session.vice.removeBreakpoint(args.id as number)
      }
      return { ok: true, breakpoints: ctx.session.vice.breakpoints }
    }
  }

  const runUntilTool: McpToolDef<RunUntilArgs> = {
    name: 'run_until',
    description:
      'Resume the stopped emulator and return at the requested address, on any stop, or after the timeout. Requires a stopped session.',
    parameters: {
      type: 'object',
      properties: {
        address: {
          type: 'number',
          description: 'Address to stop at, 0-65535. Omit to stop on any halt.'
        },
        timeoutMs: {
          type: 'number',
          description: 'Wall-clock budget in milliseconds, default 10000.'
        }
      },
      required: []
    },
    permission: 'emulator-control',
    parse: (args) => runUntilArgs.parse(args),
    execute: async (args, ctx) => {
      requireLiveness(ctx.session.vice, { stopped: true })
      return runUntil(ctx.session.vice, {
        address: args.address,
        timeoutMs: args.timeoutMs,
        signal: ctx.signal
      })
    }
  }

  const stepTool: McpToolDef<StepArgs> = {
    name: 'step',
    description:
      'Step the stopped CPU one or more instructions, optionally stepping over subroutine calls, and return the new registers.',
    parameters: {
      type: 'object',
      properties: {
        count: {
          type: 'number',
          description: 'Number of instructions to step, 1-1000 (default 1).'
        },
        over: {
          type: 'boolean',
          description: 'Step over JSR calls instead of into them.'
        }
      },
      required: []
    },
    permission: 'emulator-control',
    parse: (args) => stepArgs.parse(args),
    execute: async (args, ctx) => {
      for (let index = 0; index < args.count; index += 1) {
        if (args.over === true) await ctx.session.vice.stepOver()
        else await ctx.session.vice.step()
      }
      const registers = normaliseRegisters(await ctx.session.vice.registers())
      return { state: ctx.session.vice.state, registers }
    }
  }

  const registersTool: McpToolDef<RegistersArgs> = {
    name: 'registers',
    description: 'Read the current CPU registers as stable lower-case names.',
    parameters: {
      type: 'object',
      properties: {},
      required: []
    },
    permission: 'read',
    parse: (args) => registersArgs.parse(args),
    execute: async (_args, ctx) => {
      requireSession(ctx)
      return ctx.session.withResume(async () =>
        normaliseRegisters(await ctx.session.vice.registers())
      )
    }
  }

  const memoryReadTool: McpToolDef<MemoryReadArgs> = {
    name: 'memory_read',
    description:
      'Read 1-4096 bytes of emulator memory as byte values and lowercase hex. Set io to read live VIC/SID/CIA registers instead of RAM.',
    parameters: {
      type: 'object',
      properties: {
        start: { type: 'number', description: 'First address, 0-65535.' },
        end: { type: 'number', description: 'Last address (inclusive), 0-65535.' },
        io: {
          type: 'boolean',
          description: 'Read the I/O bank rather than main memory.'
        }
      },
      required: ['start', 'end']
    },
    permission: 'read',
    parse: (args) => memoryReadArgs.parse(args),
    execute: async (args, ctx) => {
      if (args.start > args.end || args.end - args.start + 1 > MEMORY_LIMIT) {
        throw new Error(MEMORY_READ_MESSAGE)
      }
      requireSession(ctx)
      const bytes = await ctx.session.withResume(() =>
        ctx.session.vice.readMemory(args.start, args.end, args.io === true)
      )
      return {
        start: args.start,
        end: args.end,
        bytes,
        hex: toHex(bytes)
      }
    }
  }

  const memoryWriteTool: McpToolDef<MemoryWriteArgs> = {
    name: 'memory_write',
    description:
      'Write 1-4096 bytes of main memory. Bytes may be an array of 0-255 values or an even-length hexadecimal string.',
    parameters: {
      type: 'object',
      properties: {
        start: { type: 'number', description: 'First address, 0-65535.' },
        bytes: {
          description: 'Byte values or an even-length hexadecimal string.',
          anyOf: [
            { type: 'array', items: { type: 'number' }, minItems: 1, maxItems: MEMORY_LIMIT },
            { type: 'string' }
          ]
        }
      },
      required: ['start', 'bytes']
    },
    permission: 'emulator-write',
    parse: (args) => memoryWriteArgs.parse(args),
    execute: async (args, ctx) => {
      const bytes = parseWriteBytes(args.bytes)
      if (bytes.length < 1 || bytes.length > MEMORY_LIMIT) {
        throw new Error(MEMORY_WRITE_MESSAGE)
      }
      if (args.start + bytes.length - 1 > 0xffff) {
        throw new Error(MEMORY_WRITE_MESSAGE)
      }
      requireSession(ctx)
      await ctx.session.withResume(() =>
        ctx.session.vice.writeMemory(args.start, Buffer.from(bytes))
      )
      return { ok: true, written: bytes.length }
    }
  }

  const disassembleTool: McpToolDef<DisassembleArgs> = {
    name: 'disassemble',
    description:
      'Disassemble 1-64 instructions from memory, defaulting to the current PC and 32 lines.',
    parameters: {
      type: 'object',
      properties: {
        address: {
          type: 'number',
          description: 'Start address, 0-65535. Defaults to PC.'
        },
        count: {
          type: 'number',
          description: 'Number of instructions, 1-64 (default 32).'
        }
      },
      required: []
    },
    permission: 'read',
    parse: (args) => disassembleArgs.parse(args),
    execute: async (args, ctx) => {
      requireSession(ctx)
      return ctx.session.withResume(async () => {
        const address = args.address ?? normaliseRegisters(await ctx.session.vice.registers()).pc
        const count = args.count ?? 32
        return { lines: await disassembleAt(ctx.session.vice, address, count) }
      })
    }
  }

  const screenshotTool: McpToolDef<ScreenshotArgs> = {
    name: 'screenshot',
    description: 'Capture the emulator screen as a PNG image with crop metadata.',
    parameters: {
      type: 'object',
      properties: {
        crop: {
          type: 'string',
          enum: ['standard', 'legacy', 'full', 'active', 'native'],
          description:
            'Display crop mode; defaults to standard for C64/C128 and native for other machines.'
        },
        export: {
          type: 'boolean',
          default: false,
          description: 'Store the PNG and sidecar under cache frames/ (default false).'
        },
        exportPath: {
          type: 'string',
          description: 'Optional project-relative .png path; needs write permission.'
        },
        includeImage: {
          type: 'boolean',
          default: true,
          description: 'Inline the PNG; may be false only with export or exportPath (default true).'
        },
        overwrite: {
          type: 'boolean',
          default: false,
          description: 'Replace an existing exportPath PNG and sidecar (default false).'
        }
      },
      required: []
    },
    permission: 'read',
    parse: (args) => screenshotArgs.parse(args),
    execute: async (args, ctx) => {
      requireSession(ctx)
      const machine = sessionMachine(ctx)
      const videoStandard = sessionVideoStandard(ctx)
      const mode = validateCropForMachine(machine, args.crop)
      const prepared = await preflightCaptureExports(args, ctx, 'Screenshot')
      const captured = await ctx.session.withResume(async () => {
        const vice = ctx.session.vice as unknown as {
          captureScreenshot?: (options?: { crop?: CropMode }) => Promise<{
            dataUrl: string
            crop: CropMetadata
            display: DisplayGeometry
            sidecar: unknown
          }>
          refreshScreenshot: (options?: { crop?: CropMode }) => Promise<string>
        }
        if (typeof vice.captureScreenshot === 'function') {
          return vice.captureScreenshot(args.crop !== undefined ? { crop: args.crop } : {})
        }
        const dataUrl = await vice.refreshScreenshot(
          args.crop !== undefined ? { crop: args.crop } : undefined
        )
        const geometry = defaultDisplayGeometry(machine, videoStandard)
        const resolved = resolveCrop({
          machine,
          videoStandard,
          geometry,
          crop: mode,
          rsel: true
        })
        return {
          dataUrl,
          crop: resolved.crop,
          display: geometry,
          sidecar: buildCropSidecar(machine, videoStandard, geometry, resolved)
        }
      })
      const data = captured.dataUrl.startsWith(SCREENSHOT_PREFIX)
        ? captured.dataUrl.slice(SCREENSHOT_PREFIX.length)
        : captured.dataUrl
      const png = Buffer.from(data, 'base64')
      const crop = publicCropMetadata(captured.crop)
      const sidecar =
        parseCropSidecar(captured.sidecar) ??
        buildCropSidecar(machine, videoStandard, captured.display, {
          crop,
          view: { x: 0, y: 0, width: crop.cols, height: crop.rows }
        })
      const exportResult = await commitCaptureExports(prepared, png, sidecar)
      const response: Record<string, unknown> = {
        width: crop.cols,
        height: crop.rows,
        machine,
        videoStandard,
        crop
      }
      if (args.includeImage) {
        response.__mcpImage = { data, mimeType: 'image/png' }
      }
      Object.assign(response, captureExportResultFields(exportResult))
      return response
    }
  }

  const screenTextTool: McpToolDef<ScreenTextArgs> = {
    name: 'screen_text',
    description: 'Read the visible text screen for the project machine as rows of glyphs.',
    parameters: {
      type: 'object',
      properties: {
        source: {
          type: 'string',
          enum: ['auto', 'vic', 'static'],
          description: 'Decode source: auto uses live VIC-II when available, else static defaults.'
        },
        base: {
          type: 'integer',
          minimum: 0,
          maximum: 65535,
          description: 'Static screen base address override (not with source vic).'
        },
        cols: {
          type: 'integer',
          minimum: 1,
          maximum: 64,
          description: 'Static screen columns override, 1-64.'
        },
        rows: {
          type: 'integer',
          minimum: 1,
          maximum: 32,
          description: 'Static screen rows override, 1-32.'
        }
      },
      required: []
    },
    permission: 'read',
    parse: (args) => screenTextArgs.parse(args),
    execute: async (args, ctx) => {
      requireSession(ctx)
      const machine = sessionMachine(ctx)
      return ctx.session.withResume(() =>
        decodeLiveScreenText(ctx.session.vice, {
          machine,
          ...(args.source !== undefined ? { source: args.source } : {}),
          ...(args.base !== undefined ? { base: args.base } : {}),
          ...(args.cols !== undefined ? { cols: args.cols } : {}),
          ...(args.rows !== undefined ? { rows: args.rows } : {})
        })
      )
    }
  }

  const typeTextTool: McpToolDef<TypeTextArgs> = {
    name: 'type_text',
    description:
      'Type text via VICE KEYBOARD_FEED: fills only the KERNAL buffer after the IRQ scanner; works for BASIC/editor input, cannot inject raw CIA matrix scan codes or drive matrix-scanning programs.',
    parameters: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description: 'Text to type, 1-1000 characters.'
        }
      },
      required: ['text']
    },
    permission: 'emulator-control',
    parse: (args) => typeTextArgs.parse(args),
    execute: async (args, ctx) => {
      requireSession(ctx)
      // `ViceSession.keyboardFeed` resumes the CPU itself, so wrapping this in
      // `withResume` would send a second EXIT and also start a stopped session.
      const wasRunning = ctx.session.vice.state === 'running'
      let bytes = 0
      for (const chunk of chunkKeyboardText(args.text)) {
        await ctx.session.vice.keyboardFeed(chunk)
        bytes += asciiToPetscii(chunk).length
      }
      // Typing into a paused emulator must not silently resume it.
      if (!wasRunning) await ctx.session.vice.registers()
      return { ok: true, bytes }
    }
  }

  return [
    runTool,
    startTool,
    stopTool,
    breakpointTool,
    runUntilTool,
    stepTool,
    registersTool,
    memoryReadTool,
    memoryWriteTool,
    disassembleTool,
    screenshotTool,
    screenTextTool,
    typeTextTool
  ] as McpToolDef[]
}
