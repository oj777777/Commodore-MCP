// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test, vi } from 'vitest'
import type { TimingSnapshot, ViceControl } from '../../core/main/vice/control'
import {
  NO_VICE_SESSION_MESSAGE,
  SESSION_NOT_STOPPED_MESSAGE,
  TEXT_MONITOR_UNAVAILABLE_MESSAGE
} from '../../core/main/vice/sessionErrors'
import { RunAbortedError } from '../../core/main/vice/cancellation'
import { SymbolIndex } from '../../core/main/vice/symbols'
import type { McpSession } from '../session'
import type { McpToolContext } from './types'
import {
  cpuProfileTool,
  cycleCountTool,
  executionTraceTool,
  frameAdvanceTool,
  memoryWatchpointTool,
  rasterBreakpointTool
} from './timing'

const SNAPSHOT: TimingSnapshot = {
  cycles: 3577393,
  frame: 182,
  rasterLine: 250,
  rasterCycle: 9,
  videoStandard: 'PAL',
  cyclesPerLine: 63,
  linesPerFrame: 312,
  frameBoundaryLine: 250,
  atFrameBoundary: true
}

interface FakeContext {
  context: McpToolContext
  withResume: ReturnType<typeof vi.fn>
  timing: ReturnType<typeof vi.fn>
}

function fakeContext(snapshot: TimingSnapshot = SNAPSHOT): FakeContext {
  const withResume = vi.fn(async (fn: () => Promise<unknown>) => fn())
  const timing = vi.fn(async () => snapshot)
  const session = {
    vice: { state: 'stopped', live: true, textAvailable: true },
    control: { timing } as unknown as ViceControl,
    withResume
  } as unknown as McpSession
  const context: McpToolContext = {
    session,
    signal: new AbortController().signal,
    tools: new Map()
  }
  return { context, withResume, timing }
}

describe('cycle_count tool metadata', () => {
  test('is a read-only tool that takes no arguments', () => {
    const tool = cycleCountTool()

    expect(tool.name).toBe('cycle_count')
    expect(tool.permission).toBe('read')
    expect(tool.description.trim().length).toBeGreaterThan(0)
    expect(tool.parameters).toEqual({ type: 'object', properties: {}, required: [] })
    expect(tool.parse({})).toEqual({})
  })
})

describe('cycle_count tool execution', () => {
  test('returns the timing snapshot through withResume', async () => {
    const { context, withResume, timing } = fakeContext()
    const tool = cycleCountTool()

    await expect(tool.execute(tool.parse({}), context)).resolves.toBe(SNAPSHOT)
    expect(withResume).toHaveBeenCalledTimes(1)
    expect(timing).toHaveBeenCalledTimes(1)
  })
})

const FRAME_RESULT = {
  completed: true,
  from: SNAPSHOT,
  to: { ...SNAPSHOT, frame: 183 },
  framesAdvanced: 1,
  cyclesDelta: 19_656,
  cyclesPerFrame: 19_656,
  boundaryLine: 250
}

interface FakeFrameContext {
  context: McpToolContext
  frameAdvance: ReturnType<typeof vi.fn>
  withResume: ReturnType<typeof vi.fn>
}

function fakeFrameContext(
  options: { linesPerFrame?: number | null; error?: Error } = {}
): FakeFrameContext {
  const frameAdvance = vi.fn(async () => {
    if (options.error) throw options.error
    return FRAME_RESULT
  })
  const withResume = vi.fn(async (fn: () => Promise<unknown>) => fn())
  const control = {
    frameAdvance,
    linesPerFrame: options.linesPerFrame === undefined ? 312 : options.linesPerFrame
  } as unknown as ViceControl
  const session = {
    vice: { state: 'stopped', live: true, textAvailable: true },
    control,
    withResume
  } as unknown as McpSession
  const context: McpToolContext = {
    session,
    signal: new AbortController().signal,
    tools: new Map()
  }
  return { context, frameAdvance, withResume }
}

describe('frame_advance tool metadata', () => {
  test('is an emulator-control tool with bounded arguments', () => {
    const tool = frameAdvanceTool()

    expect(tool.name).toBe('frame_advance')
    expect(tool.permission).toBe('emulator-control')
    expect(tool.description.trim().length).toBeGreaterThan(0)
    expect(tool.parameters).toMatchObject({
      type: 'object',
      properties: {
        count: { type: 'number' },
        boundaryLine: { type: 'number' },
        align: { type: 'boolean' },
        resume: { type: 'boolean' }
      },
      required: []
    })
    expect(tool.parse({})).toEqual({ count: 1, align: false, resume: false })
  })

  test('accepts counts from 0 to 1000 and rejects anything outside', () => {
    const tool = frameAdvanceTool()

    expect(tool.parse({ count: 0 })).toMatchObject({ count: 0 })
    expect(tool.parse({ count: 1000 })).toMatchObject({ count: 1000 })
    expect(() => tool.parse({ count: -1 })).toThrow()
    expect(() => tool.parse({ count: 1001 })).toThrow()
  })

  test('rejects boundary line 0 at parse time', () => {
    const tool = frameAdvanceTool()

    expect(() => tool.parse({ boundaryLine: 0 })).toThrow()
  })
})

describe('frame_advance tool execution', () => {
  test('calls the control layer with defaults and leaves the CPU stopped', async () => {
    const { context, frameAdvance, withResume } = fakeFrameContext()
    const tool = frameAdvanceTool()

    await expect(tool.execute(tool.parse({}), context)).resolves.toBe(FRAME_RESULT)
    expect(frameAdvance).toHaveBeenCalledWith({ count: 1, align: false, resume: false })
    expect(withResume).not.toHaveBeenCalled()
  })

  test('passes resume and a custom boundary through', async () => {
    const { context, frameAdvance } = fakeFrameContext()
    const tool = frameAdvanceTool()

    await tool.execute(
      tool.parse({ count: 2, boundaryLine: 100, align: true, resume: true }),
      context
    )

    expect(frameAdvance).toHaveBeenCalledWith({
      count: 2,
      boundaryLine: 100,
      align: true,
      resume: true
    })
  })

  test('accepts the last valid line and rejects lines past the frame geometry', async () => {
    const accepted = fakeFrameContext({ linesPerFrame: 312 })
    const tool = frameAdvanceTool()

    await expect(tool.execute(tool.parse({ boundaryLine: 311 }), accepted.context)).resolves.toBe(
      FRAME_RESULT
    )
    expect(accepted.frameAdvance).toHaveBeenCalledTimes(1)

    const rejected = fakeFrameContext({ linesPerFrame: 312 })
    await expect(tool.execute(tool.parse({ boundaryLine: 312 }), rejected.context)).rejects.toThrow(
      'boundaryLine must be between 1 and 311.'
    )
    expect(rejected.frameAdvance).not.toHaveBeenCalled()
  })
})

const RASTER_RESULT = {
  reached: true,
  line: 250,
  cycle: 9,
  pc: 0x1000,
  registers: { PC: 0x1000, LIN: 250, CYC: 9 },
  cycles: 3_577_393,
  steps: 0
}

interface FakeRasterContext {
  context: McpToolContext
  rasterBreakpoint: ReturnType<typeof vi.fn>
  withResume: ReturnType<typeof vi.fn>
}

function fakeRasterContext(): FakeRasterContext {
  const rasterBreakpoint = vi.fn(async () => RASTER_RESULT)
  const withResume = vi.fn(async (fn: () => Promise<unknown>) => fn())
  const control = { rasterBreakpoint } as unknown as ViceControl
  const session = {
    vice: { state: 'stopped', live: true, textAvailable: true },
    control,
    withResume
  } as unknown as McpSession
  const context: McpToolContext = {
    session,
    signal: new AbortController().signal,
    tools: new Map()
  }
  return { context, rasterBreakpoint, withResume }
}

describe('raster_breakpoint tool metadata', () => {
  test('is an emulator-control tool that requires only the line', () => {
    const tool = rasterBreakpointTool()

    expect(tool.name).toBe('raster_breakpoint')
    expect(tool.permission).toBe('emulator-control')
    expect(tool.description.trim().length).toBeGreaterThan(0)
    expect(tool.parameters).toMatchObject({
      type: 'object',
      properties: {
        line: { type: 'number' },
        cycle: { type: 'number' },
        maxSteps: { type: 'number' }
      },
      required: ['line']
    })
    expect(tool.parse({ line: 250 })).toEqual({ line: 250, maxSteps: 256 })
  })

  test('accepts bounded line and cycle, and defers the maxSteps cap to control', () => {
    const tool = rasterBreakpointTool()

    expect(tool.parse({ line: 0 })).toMatchObject({ line: 0 })
    expect(tool.parse({ line: 0xffff })).toMatchObject({ line: 0xffff })
    expect(tool.parse({ line: 250, cycle: 0 })).toMatchObject({ cycle: 0 })
    expect(tool.parse({ line: 250, cycle: 0xffff })).toMatchObject({ cycle: 0xffff })
    expect(tool.parse({ line: 250, maxSteps: 0 })).toMatchObject({ maxSteps: 0 })
    expect(tool.parse({ line: 250, maxSteps: 1024 })).toMatchObject({ maxSteps: 1024 })
    expect(tool.parse({ line: 250, maxSteps: 5000 })).toMatchObject({ maxSteps: 5000 })

    expect(() => tool.parse({})).toThrow()
    expect(() => tool.parse({ line: -1 })).toThrow()
    expect(() => tool.parse({ line: 0x10000 })).toThrow()
    expect(() => tool.parse({ line: 1.5 })).toThrow()
    expect(() => tool.parse({ line: 250, cycle: -1 })).toThrow()
    expect(() => tool.parse({ line: 250, cycle: 0x10000 })).toThrow()
    expect(() => tool.parse({ line: 250, maxSteps: -1 })).toThrow()
  })
})

describe('raster_breakpoint tool execution', () => {
  test('delegates to the control layer with defaults and does not resume', async () => {
    const { context, rasterBreakpoint, withResume } = fakeRasterContext()
    const tool = rasterBreakpointTool()

    await expect(tool.execute(tool.parse({ line: 250 }), context)).resolves.toBe(RASTER_RESULT)
    expect(rasterBreakpoint).toHaveBeenCalledWith({ line: 250, maxSteps: 256 })
    expect(withResume).not.toHaveBeenCalled()
  })

  test('passes an optional cycle and maxSteps through', async () => {
    const { context, rasterBreakpoint } = fakeRasterContext()
    const tool = rasterBreakpointTool()

    await tool.execute(tool.parse({ line: 250, cycle: 9, maxSteps: 32 }), context)

    expect(rasterBreakpoint).toHaveBeenCalledWith({ line: 250, cycle: 9, maxSteps: 32 })
  })

  test('passes maxSteps above 1024 through for the control layer to cap', async () => {
    const { context, rasterBreakpoint } = fakeRasterContext()
    const tool = rasterBreakpointTool()

    await tool.execute(tool.parse({ line: 250, maxSteps: 5000 }), context)

    expect(rasterBreakpoint).toHaveBeenCalledWith({ line: 250, maxSteps: 5000 })
  })
})

const WATCHPOINT_RESULT = {
  action: 'wait' as const,
  hit: true,
  timedOut: false,
  checkpoint: 5,
  groupId: 'wp-0',
  watchpoint: {
    id: 5,
    groupId: 'wp-0',
    start: 0x2000,
    end: 0x20ff,
    kind: 'read' as const,
    condition: 'A == $01',
    temporary: false,
    hits: 1
  },
  pc: 0x1000,
  registers: { PC: 0x1000, A: 0x42, LIN: 200, CYC: 5 },
  rasterLine: 200,
  rasterCycle: 5,
  cycles: 1234
}

interface FakeWatchpointContext {
  context: McpToolContext
  memoryWatchpoint: ReturnType<typeof vi.fn>
  withResume: ReturnType<typeof vi.fn>
}

function fakeWatchpointContext(): FakeWatchpointContext {
  const memoryWatchpoint = vi.fn(async () => WATCHPOINT_RESULT)
  const withResume = vi.fn(async (fn: () => Promise<unknown>) => fn())
  const control = { memoryWatchpoint } as unknown as ViceControl
  const session = {
    vice: { state: 'stopped', live: true, textAvailable: true },
    control,
    withResume
  } as unknown as McpSession
  const context: McpToolContext = {
    session,
    signal: new AbortController().signal,
    tools: new Map()
  }
  return { context, memoryWatchpoint, withResume }
}

describe('memory_watchpoint tool metadata', () => {
  test('is an emulator-control tool that only requires the action', () => {
    const tool = memoryWatchpointTool()

    expect(tool.name).toBe('memory_watchpoint')
    expect(tool.permission).toBe('emulator-control')
    expect(tool.description.trim().length).toBeGreaterThan(0)
    expect(tool.parameters).toMatchObject({
      type: 'object',
      properties: {
        action: { enum: ['add', 'remove', 'list', 'wait'] },
        id: { anyOf: [{ type: 'number' }, { type: 'string' }] },
        start: { type: 'number' },
        end: { type: 'number' },
        kind: { enum: ['read', 'write', 'access'] },
        condition: { type: 'string' },
        temporary: { type: 'boolean' },
        timeoutMs: { type: 'number' }
      },
      required: ['action']
    })
    expect(tool.parse({ action: 'list' })).toEqual({
      action: 'list',
      temporary: false,
      timeoutMs: 10_000
    })
  })

  test('bounds every optional argument', () => {
    const tool = memoryWatchpointTool()

    expect(tool.parse({ action: 'add', start: 0, end: 0xffff, kind: 'access' })).toMatchObject({
      start: 0,
      end: 0xffff,
      kind: 'access'
    })
    expect(tool.parse({ action: 'remove', id: 12 })).toMatchObject({ id: 12 })
    expect(tool.parse({ action: 'remove', id: 'wp-3' })).toMatchObject({ id: 'wp-3' })
    expect(tool.parse({ action: 'wait', timeoutMs: 300_000 })).toMatchObject({
      timeoutMs: 300_000
    })
    expect(
      tool.parse({ action: 'add', start: 0, end: 0, kind: 'read', temporary: true })
    ).toMatchObject({ temporary: true })

    expect(() => tool.parse({})).toThrow()
    expect(() => tool.parse({ action: 'nope' })).toThrow()
    expect(() => tool.parse({ action: 'add', start: -1, end: 0, kind: 'read' })).toThrow()
    expect(() => tool.parse({ action: 'add', start: 0, end: 0x10000, kind: 'read' })).toThrow()
    expect(() => tool.parse({ action: 'add', start: 0, end: 0, kind: 'exec' })).toThrow()
    expect(() =>
      tool.parse({ action: 'add', start: 0, end: 0, kind: 'read', condition: 'A'.repeat(256) })
    ).toThrow()
    expect(() => tool.parse({ action: 'remove', id: '' })).toThrow()
    expect(() => tool.parse({ action: 'remove', id: -1 })).toThrow()
    expect(() => tool.parse({ action: 'remove', id: 1.5 })).toThrow()
    expect(() => tool.parse({ action: 'wait', timeoutMs: 0 })).toThrow()
    expect(() => tool.parse({ action: 'wait', timeoutMs: 300_001 })).toThrow()
    expect(() => tool.parse({ action: 'wait', timeoutMs: 1.5 })).toThrow()
  })
})

describe('memory_watchpoint tool execution', () => {
  test('delegates add with its defaults and does not resume', async () => {
    const { context, memoryWatchpoint, withResume } = fakeWatchpointContext()
    const tool = memoryWatchpointTool()

    await expect(
      tool.execute(tool.parse({ action: 'add', start: 0x2000, end: 0x20ff, kind: 'read' }), context)
    ).resolves.toBe(WATCHPOINT_RESULT)
    expect(memoryWatchpoint).toHaveBeenCalledWith({
      action: 'add',
      start: 0x2000,
      end: 0x20ff,
      kind: 'read',
      temporary: false,
      timeoutMs: 10_000
    })
    expect(withResume).not.toHaveBeenCalled()
  })

  test('delegates remove, list and wait without withResume', async () => {
    const { context, memoryWatchpoint, withResume } = fakeWatchpointContext()
    const tool = memoryWatchpointTool()

    await tool.execute(tool.parse({ action: 'remove', id: 'wp-3' }), context)
    expect(memoryWatchpoint).toHaveBeenLastCalledWith({
      action: 'remove',
      id: 'wp-3',
      temporary: false,
      timeoutMs: 10_000
    })

    await tool.execute(tool.parse({ action: 'list' }), context)
    expect(memoryWatchpoint).toHaveBeenLastCalledWith({
      action: 'list',
      temporary: false,
      timeoutMs: 10_000
    })

    await tool.execute(tool.parse({ action: 'wait', id: 5, timeoutMs: 2500 }), context)
    expect(memoryWatchpoint).toHaveBeenLastCalledWith({
      action: 'wait',
      id: 5,
      temporary: false,
      timeoutMs: 2500
    })
    expect(withResume).not.toHaveBeenCalled()
  })
})

const TRACE_RESULT = {
  count: 2,
  instructions: [
    {
      address: 0xe5cd,
      bytes: [0xa5, 0xc6],
      instruction: 'LDA $C6',
      registers: 'A:00 X:00 Y:0a SP:f3',
      flags: '..-...Z.',
      cycles: 3_577_377,
      symbol: 'main',
      symbolOffset: 3
    },
    {
      address: 0xe5cf,
      bytes: [0x85, 0xcc],
      instruction: 'STA $CC',
      registers: 'A:00 X:00 Y:0a SP:f3',
      flags: '..-...Z.',
      cycles: 3_577_380
    }
  ],
  raw: []
}

interface FakeTraceContext {
  context: McpToolContext
  executionTrace: ReturnType<typeof vi.fn>
  withResume: ReturnType<typeof vi.fn>
}

function fakeTraceContext(symbols?: SymbolIndex): FakeTraceContext {
  const executionTrace = vi.fn(async () => TRACE_RESULT)
  const withResume = vi.fn(async (fn: () => Promise<unknown>) => fn())
  const control = { executionTrace } as unknown as ViceControl
  const session = {
    vice: { state: 'stopped', live: true, textAvailable: true },
    control,
    withResume,
    symbols
  } as unknown as McpSession
  const context: McpToolContext = {
    session,
    signal: new AbortController().signal,
    tools: new Map()
  }
  return { context, executionTrace, withResume }
}

describe('execution_trace tool metadata', () => {
  test('is a read-only tool with a bounded count that defaults to 20', () => {
    const tool = executionTraceTool()

    expect(tool.name).toBe('execution_trace')
    expect(tool.permission).toBe('read')
    expect(tool.description).toMatch(/last executed instructions/i)
    expect(tool.description).toMatch(/symbol/i)
    expect(tool.parameters).toMatchObject({
      type: 'object',
      properties: { count: { type: 'number' } },
      required: []
    })
    expect(tool.parse({})).toEqual({ count: 20 })
    expect(tool.parse({ count: 1 })).toEqual({ count: 1 })
    expect(tool.parse({ count: 100 })).toEqual({ count: 100 })
  })

  test('rejects counts outside 1-100', () => {
    const tool = executionTraceTool()

    expect(() => tool.parse({ count: 0 })).toThrow()
    expect(() => tool.parse({ count: 101 })).toThrow()
    expect(() => tool.parse({ count: 1.5 })).toThrow()
  })
})

describe('execution_trace tool execution', () => {
  test('calls the control layer with the count and session symbols through withResume', async () => {
    const symbols = new SymbolIndex({ main: 0xe5ca })
    const { context, executionTrace, withResume } = fakeTraceContext(symbols)
    const tool = executionTraceTool()

    await expect(tool.execute(tool.parse({ count: 7 }), context)).resolves.toBe(TRACE_RESULT)
    expect(executionTrace).toHaveBeenCalledWith(7, symbols)
    expect(withResume).toHaveBeenCalledTimes(1)
  })

  test('passes the default count and undefined symbols through', async () => {
    const { context, executionTrace } = fakeTraceContext(undefined)
    const tool = executionTraceTool()

    await tool.execute(tool.parse({}), context)

    expect(executionTrace).toHaveBeenCalledWith(20, undefined)
  })
})

const CPU_PROFILE_BUILD = {
  schemaVersion: 1 as const,
  buildId: 'a'.repeat(64),
  prgSha256: 'b'.repeat(64),
  prgBytes: 0x0102,
  loadAddress: 0x0801,
  payloadLength: 0x00ff,
  entryFile: 'main.asm',
  machine: 'c64' as const,
  toolchain: '64tass' as const,
  createdAt: '2026-01-01T00:00:00.000Z',
  serverVersion: '4.0.2'
}
const CPU_PROFILE_LABELS = { main: 0x0810, irq: 0x0820 }

function chisRow(address: number, cycle: number): string {
  return `.C:${address.toString(16).padStart(4, '0')}  EA          NOP            A:00 X:00 Y:00 SP:f6 ..-..IZ.      ${cycle}`
}

const CHIS_OUTPUT = [
  chisRow(0x0810, 100),
  chisRow(0x0812, 103),
  chisRow(0x0820, 107),
  chisRow(0x0822, 110)
].join('\n')
const VICE_OUTPUT = [
  '        Total      %          Self      %',
  '------------- ------ ------------- ------',
  '       10,000 100.0%        10,000 100.0% 0810'
].join('\n')

interface FakeProfileOptions {
  textAvailable?: boolean
  permissions?: string[]
  textCommand?: (
    command: string,
    timeoutMs?: number,
    options?: { discardUnsolicited?: boolean }
  ) => Promise<string> | string
  profileOutput?: string
  chisOutput?: string
  frameAdvanceError?: Error
  interruptAfterFrame?: number
  onAdvance?: (advance: { count: number }) => void
  signal?: AbortSignal
}

interface FakeCpuProfileContext {
  context: McpToolContext
  textCommand: ReturnType<typeof vi.fn>
  frameAdvance: ReturnType<typeof vi.fn>
  run: ReturnType<typeof vi.fn>
  stop: ReturnType<typeof vi.fn>
  runToEntry: ReturnType<typeof vi.fn>
  commands: string[]
  advances: Array<{ count: number; align: boolean; resume: boolean }>
  clock: { now: number }
}

function fakeCpuProfileContext(options: FakeProfileOptions = {}): FakeCpuProfileContext {
  const commands: string[] = []
  const advances: Array<{ count: number; align: boolean; resume: boolean }> = []
  const clock = { now: 1_000 }
  let frame = 0
  let cycles = 0
  let measuredFrames = 0
  const textCommand = vi.fn(
    async (
      command: string,
      timeoutMs?: number,
      commandOptions?: { discardUnsolicited?: boolean }
    ) => {
      commands.push(command)
      if (options.textCommand) {
        return await options.textCommand(command, timeoutMs, commandOptions)
      }
      if (command === 'chis 1') return ''
      if (command === 'chis 4096') return options.chisOutput ?? CHIS_OUTPUT
      if (command === 'profile on') return 'Profiling restarted.'
      if (command === 'profile off') return 'Profiling stopped.'
      if (command.startsWith('profile flat')) return options.profileOutput ?? VICE_OUTPUT
      return ''
    }
  )
  const frameAdvance = vi.fn(
    async (advance: { count: number; align: boolean; resume: boolean }) => {
      advances.push({ count: advance.count, align: advance.align, resume: advance.resume })
      options.onAdvance?.({ count: advance.count })
      const from = {
        cycles,
        frame,
        rasterLine: 250,
        rasterCycle: 0,
        videoStandard: 'PAL' as const,
        cyclesPerLine: 63,
        linesPerFrame: 312,
        frameBoundaryLine: 250,
        atFrameBoundary: true
      }
      if (advance.count === 0) {
        return {
          completed: true,
          from,
          to: from,
          framesAdvanced: 0,
          cyclesDelta: 0,
          cyclesPerFrame: null,
          boundaryLine: 250
        }
      }
      measuredFrames += 1
      if (
        options.frameAdvanceError &&
        (options.interruptAfterFrame === undefined || measuredFrames > options.interruptAfterFrame)
      ) {
        throw options.frameAdvanceError
      }
      const delta = advance.count * 19_656
      frame += advance.count
      cycles += delta
      const to = { ...from, cycles, frame }
      return {
        completed: true,
        from,
        to,
        framesAdvanced: advance.count,
        cyclesDelta: delta,
        cyclesPerFrame: 19_656,
        boundaryLine: 250
      }
    }
  )
  const run = vi.fn(async () => undefined)
  const stop = vi.fn(async () => undefined)
  const runToEntry = vi.fn(async () => ({ pc: 0x0810, registers: {} }))
  const timing = vi.fn(async () => ({
    cycles,
    frame,
    rasterLine: 250,
    rasterCycle: 0,
    videoStandard: 'PAL' as const,
    cyclesPerLine: 63,
    linesPerFrame: 312,
    frameBoundaryLine: 250,
    atFrameBoundary: true
  }))
  const permissions = new Set(
    options.permissions ?? ['read', 'write', 'emulator-control', 'emulator-write']
  )
  const control = {
    frameAdvance,
    timing,
    runToEntry,
    videoStandard: 'PAL' as const,
    machine: 'c64' as const,
    resetEpoch: vi.fn(async () => undefined)
  } as unknown as ViceControl
  const vice = {
    state: 'stopped',
    live: true,
    textAvailable: options.textAvailable ?? true,
    textCommand,
    run,
    stop,
    runningBuild: CPU_PROFILE_BUILD,
    lastOptions: { model: 'c64' }
  }
  const session = {
    vice,
    control,
    symbols: new SymbolIndex(CPU_PROFILE_LABELS),
    lastBuild: {
      ok: true,
      problems: [],
      artifacts: { build: CPU_PROFILE_BUILD, labels: CPU_PROFILE_LABELS }
    },
    artifacts: undefined,
    config: { machine: 'c64' },
    videoStandard: 'PAL',
    headless: true,
    projectDir: '/tmp/commodore-profile-test',
    allows: (permission: string) => permissions.has(permission)
  } as unknown as McpSession
  const context: McpToolContext = {
    session,
    signal: options.signal ?? new AbortController().signal,
    tools: new Map()
  }
  return { context, textCommand, frameAdvance, run, stop, runToEntry, commands, advances, clock }
}

describe('cpu_profile tool metadata', () => {
  test('is an emulator-control tool with the full steady-state schema and defaults', () => {
    const tool = cpuProfileTool()

    expect(tool.name).toBe('cpu_profile')
    expect(tool.permission).toBe('emulator-control')
    expect(tool.description).toMatch(/chis|steady-state/i)
    expect(tool.description).toMatch(/coverage|attribution|method/i)
    expect(tool.description.length).toBeLessThanOrEqual(200)
    expect(tool.description.trim().length).toBeGreaterThan(0)
    expect(tool.parameters).toMatchObject({
      type: 'object',
      properties: {
        frames: { type: 'number' },
        perFrame: { type: 'boolean' },
        top: { type: 'number' },
        resume: { type: 'boolean' },
        warmupFrames: { type: 'number' },
        target: { type: 'string' },
        source: { type: 'string' },
        buildId: { type: 'string' },
        snapshot: { type: 'string' },
        method: { type: 'string' },
        irqRanges: { type: 'array' },
        irqSymbols: { type: 'array' },
        timeoutMs: { type: 'number' }
      },
      required: []
    })
    expect(tool.parse({})).toMatchObject({
      frames: 1,
      perFrame: false,
      top: 50,
      resume: false,
      warmupFrames: 0,
      target: 'primary',
      method: 'auto',
      timeoutMs: 120_000
    })
    expect(tool.parse({})).not.toHaveProperty('source')
    expect(tool.parse({})).not.toHaveProperty('buildId')
    expect(tool.parse({})).not.toHaveProperty('snapshot')
  })

  test('enforces bounds, per-frame limit, target/source/snapshot matrix and IRQ XOR', () => {
    const tool = cpuProfileTool()

    expect(tool.parse({ frames: 1, top: 1, warmupFrames: 0, timeoutMs: 1000 })).toMatchObject({
      frames: 1,
      top: 1,
      warmupFrames: 0,
      timeoutMs: 1000
    })
    expect(
      tool.parse({ frames: 1000, top: 500, warmupFrames: 120, timeoutMs: 300_000 })
    ).toMatchObject({ frames: 1000, top: 500, warmupFrames: 120, timeoutMs: 300_000 })
    expect(tool.parse({ frames: 32, perFrame: true })).toMatchObject({
      frames: 32,
      perFrame: true
    })
    expect(() => tool.parse({ frames: 0 })).toThrow()
    expect(() => tool.parse({ frames: 1001 })).toThrow()
    expect(() => tool.parse({ frames: 33, perFrame: true })).toThrow()
    expect(() => tool.parse({ top: 0 })).toThrow()
    expect(() => tool.parse({ top: 501 })).toThrow()
    expect(() => tool.parse({ warmupFrames: -1 })).toThrow()
    expect(() => tool.parse({ warmupFrames: 121 })).toThrow()
    expect(() => tool.parse({ timeoutMs: 999 })).toThrow()
    expect(() => tool.parse({ timeoutMs: 300_001 })).toThrow()
    expect(() => tool.parse({ source: 'last_build' })).toThrow()
    expect(() => tool.parse({ buildId: CPU_PROFILE_BUILD.buildId })).toThrow()
    expect(() => tool.parse({ snapshot: 'slot' })).toThrow()
    expect(() => tool.parse({ target: 'isolated', resume: true })).toThrow()
    expect(() => tool.parse({ target: 'isolated', source: 'build_id' })).toThrow()
    expect(() =>
      tool.parse({ target: 'isolated', source: 'last_build', buildId: CPU_PROFILE_BUILD.buildId })
    ).toThrow()
    expect(() =>
      tool.parse({
        target: 'isolated',
        source: 'last_build',
        snapshot: 'slot'
      })
    ).toThrow()
    expect(() =>
      tool.parse({ target: 'isolated', buildId: CPU_PROFILE_BUILD.buildId, snapshot: 'slot' })
    ).toThrow()
    expect(() =>
      tool.parse({ irqRanges: [{ start: 0x0810, end: 0x081f, label: 'a' }], irqSymbols: ['main'] })
    ).toThrow()
    expect(() => tool.parse({ irqRanges: [{ start: 0x0820, end: 0x0810, label: 'a' }] })).toThrow()
    expect(() => tool.parse({ irqRanges: [] })).toThrow()
    expect(() => tool.parse({ irqRanges: [{ start: 0, end: 1, label: 'x'.repeat(49) }] })).toThrow()
    expect(() => tool.parse({ irqSymbols: [] })).toThrow()
    expect(() =>
      tool.parse({
        irqRanges: Array.from({ length: 9 }, (_, index) => ({
          start: index,
          end: index,
          label: `r${index}`
        }))
      })
    ).toThrow()
    expect(
      tool.parse({
        target: 'isolated',
        source: 'build_id',
        buildId: CPU_PROFILE_BUILD.buildId,
        irqSymbols: ['main']
      })
    ).toMatchObject({ target: 'isolated', source: 'build_id', irqSymbols: ['main'] })
    expect(tool.parse({ target: 'isolated', snapshot: 'steady', warmupFrames: 2 })).toMatchObject({
      target: 'isolated',
      snapshot: 'steady',
      warmupFrames: 2
    })
    expect(() => tool.parse({ target: 'isolated', source: 'build_id', buildId: '   ' })).toThrow()
    expect(() => tool.parse({ irqSymbols: ['   '] })).toThrow()
    expect(() => tool.parse({ target: 'isolated', snapshot: 'x'.repeat(4097) })).toThrow()
  })
})

describe('cpu_profile tool execution', () => {
  test('uses chis by default and returns the exact steady-state result shape', async () => {
    const harness = fakeCpuProfileContext()
    const tool = cpuProfileTool()

    const result = (await tool.execute(tool.parse({}), harness.context)) as Record<string, unknown>

    expect(harness.advances.map((advance) => [advance.count, advance.align])).toEqual([
      [0, true],
      [1, false]
    ])
    expect(harness.commands).toContain('chis 1')
    expect(harness.commands).toContain('chis 4096')
    expect(harness.commands).not.toContain('profile on')
    expect(result).toMatchObject({
      status: 'completed',
      ok: true,
      build: CPU_PROFILE_BUILD,
      serverVersion: '4.0.2',
      machine: 'c64',
      videoStandard: 'PAL',
      target: 'primary',
      frames: 1,
      framesRequested: 1,
      warmupFrames: 0,
      methodRequested: 'auto',
      methodUsed: 'chis',
      attributionMethod: 'instruction-sampling',
      sampleCount: 4,
      timedOut: false,
      error: null,
      coverage: {
        samples: 4,
        attributedCycles: 10,
        unattributedGapCycles: 0,
        instructionStartCoverage: 'instruction-starts'
      }
    })
    expect(result.profiledCycles).toBe(10)
    expect(result.totalCycles).toBe(19_656)
    expect(result.coverage).toMatchObject({ coveragePercent: 100 })
    expect(result.routines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          symbol: 'main',
          address: 0x0810,
          addressHex: '$0810',
          selfCycles: 7,
          inclusiveCycles: null,
          inclusivePercent: null,
          irq: 'main'
        }),
        expect.objectContaining({ symbol: 'irq', address: 0x0820, irq: 'main' })
      ])
    )
    expect(result).not.toHaveProperty('perFrame')
    expect(result).not.toHaveProperty('viceContext')
    expect(result).not.toHaveProperty('irqAttribution')
    expect(result).not.toHaveProperty('reportPath')
    expect(result).not.toHaveProperty('includeReport')
    expect(result).not.toHaveProperty('__mcpImages')
    expect(result).not.toHaveProperty('attribution')
    expect(result).not.toHaveProperty('contextRows')
  })

  test('auto falls back to range-filtered vice with chis-unavailable warning', async () => {
    const harness = fakeCpuProfileContext({
      textCommand: (command) => {
        if (command === 'chis 1') throw new Error('ERROR -- unknown command chis')
        if (command === 'profile on') return 'Profiling restarted.'
        if (command === 'profile off') return 'Profiling stopped.'
        if (command.startsWith('profile flat')) return VICE_OUTPUT
        return ''
      }
    })
    const tool = cpuProfileTool()

    const result = (await tool.execute(tool.parse({ method: 'auto' }), harness.context)) as Record<
      string,
      unknown
    >

    expect(result).toMatchObject({
      methodRequested: 'auto',
      methodUsed: 'vice',
      attributionMethod: 'vice-function-context',
      sampleCount: 1,
      status: 'completed',
      ok: true,
      error: null
    })
    expect((result.warnings as string[]).join(' ')).toMatch(/chis-unavailable/i)
    expect((result.warnings as string[]).join(' ')).toMatch(/vice-function-context/i)
    expect(result.viceContext).toEqual([
      {
        contextAddress: 0x0810,
        contextSymbol: 'main',
        selfPercent: 100,
        totalPercent: 100,
        mappedBy: 'address-range'
      }
    ])
    expect(result.routines).toEqual([
      expect.objectContaining({
        symbol: 'main',
        address: 0x0810,
        samples: 1,
        selfCycles: null,
        selfPercent: 100,
        inclusiveCycles: null,
        inclusivePercent: 100,
        irq: 'main'
      })
    ])
    expect(harness.commands).toEqual(
      expect.arrayContaining(['chis 1', 'profile on', 'profile flat 500', 'profile off'])
    )
  })

  test('explicit chis failure is an actionable capability error with no fallback', async () => {
    const harness = fakeCpuProfileContext({
      textCommand: (command) => {
        if (command.startsWith('chis')) throw new Error('ERROR -- unknown command chis')
        return ''
      }
    })
    const tool = cpuProfileTool()

    await expect(tool.execute(tool.parse({ method: 'chis' }), harness.context)).rejects.toThrow(
      /chis/i
    )
    expect(harness.commands.some((command) => command.startsWith('profile'))).toBe(false)
  })

  test('vice method uses legacy attribution explanation and null cycle fields', async () => {
    const harness = fakeCpuProfileContext()
    const tool = cpuProfileTool()

    const result = (await tool.execute(tool.parse({ method: 'vice' }), harness.context)) as Record<
      string,
      unknown
    >

    expect(result).toMatchObject({
      methodRequested: 'vice',
      methodUsed: 'vice',
      attributionMethod: 'vice-function-context'
    })
    expect((result.warnings as string[]).join(' ')).toMatch(/vice-function-context/i)
    expect(result.coverageNote).toMatch(/Profiled 10000 of 19656/)
    expect(result.routines).toEqual([
      expect.objectContaining({
        selfCycles: null,
        inclusiveCycles: null,
        selfPercent: 100,
        inclusivePercent: 100
      })
    ])
  })

  test('no text monitor returns the capability error before issuing profile commands', async () => {
    const harness = fakeCpuProfileContext({ textAvailable: false })
    const tool = cpuProfileTool()

    await expect(tool.execute(tool.parse({}), harness.context)).rejects.toThrow(
      TEXT_MONITOR_UNAVAILABLE_MESSAGE
    )
    expect(harness.advances).toEqual([])
    expect(harness.commands).toEqual([])
  })

  test('resolves irqSymbols, classifies routines by declared PC range and exposes irqAttribution', async () => {
    const harness = fakeCpuProfileContext({
      chisOutput: [
        chisRow(0x0810, 100),
        chisRow(0x0812, 103),
        chisRow(0x0820, 107),
        chisRow(0x0822, 110)
      ].join('\n')
    })
    const tool = cpuProfileTool()

    const result = (await tool.execute(
      tool.parse({ irqSymbols: ['irq'] }),
      harness.context
    )) as Record<string, unknown>

    const routines = result.routines as Array<Record<string, unknown>>
    expect(routines.find((routine) => routine.symbol === 'main')).toMatchObject({ irq: 'main' })
    expect(routines.find((routine) => routine.symbol === 'irq')).toMatchObject({ irq: 'irq' })
    expect(result.irqAttribution).toMatchObject({
      method: 'pc-range',
      ranges: [
        {
          label: 'irq',
          start: 0x0820,
          end: 0x08ff,
          samples: 2,
          selfCycles: 3
        }
      ],
      irqSelfCycles: 3,
      irqSamples: 2
    })
  })

  test('unknown irqSymbols fail preflight before any frame advance', async () => {
    const harness = fakeCpuProfileContext()
    const tool = cpuProfileTool()

    await expect(
      tool.execute(tool.parse({ irqSymbols: ['missing'] }), harness.context)
    ).rejects.toThrow(/missing/i)
    expect(harness.advances).toEqual([])
    expect(harness.commands).toEqual([])
  })

  test('snapshot permission denial is preflighted before any isolated session is created', async () => {
    const harness = fakeCpuProfileContext({ permissions: ['read', 'emulator-control'] })
    const createSession = vi.fn(() => {
      throw new Error('must not spawn')
    })
    const tool = cpuProfileTool({ createSession })

    await expect(
      tool.execute(tool.parse({ target: 'isolated', snapshot: 'steady' }), harness.context)
    ).rejects.toThrow(
      'CPU profile snapshot requires the emulator-write permission; start the server with --full or --agent.'
    )
    expect(createSession).not.toHaveBeenCalled()
  })

  test('per-frame mode returns perFrame entries with the exact fields and aggregate fields', async () => {
    const harness = fakeCpuProfileContext()
    const tool = cpuProfileTool()

    const result = (await tool.execute(
      tool.parse({ frames: 2, perFrame: true, method: 'vice', top: 1 }),
      harness.context
    )) as Record<string, unknown>

    expect(result.frames).toBe(2)
    expect(result.totalCycles).toBe(39_312)
    expect(result.routines).toEqual([])
    const perFrame = result.perFrame as Array<Record<string, unknown>>
    expect(perFrame).toHaveLength(2)
    for (const entry of perFrame) {
      expect(Object.keys(entry).sort()).toEqual(
        [
          'frame',
          'totalCycles',
          'profiledCycles',
          'routines',
          'coverage',
          'methodUsed',
          'warnings'
        ].sort()
      )
      expect(entry).toMatchObject({ methodUsed: 'vice', totalCycles: 19_656 })
    }
    expect(harness.commands.filter((command) => command === 'profile on')).toHaveLength(2)
    expect(harness.commands.filter((command) => command === 'profile off')).toHaveLength(2)
  })

  test('timeout returns structured partial result and turns the profiler off in cleanup', async () => {
    let timedOnce = false
    const harness = fakeCpuProfileContext({
      textCommand: (command) => {
        if (command === 'profile on') return 'Profiling restarted.'
        if (command === 'profile off') {
          if (!timedOnce) {
            timedOnce = true
            harness.clock.now += 2_000
          }
          return 'Profiling stopped.'
        }
        if (command.startsWith('profile flat')) return VICE_OUTPUT
        if (command === 'chis 1') return ''
        if (command === 'chis 4096') return CHIS_OUTPUT
        return ''
      }
    })
    const tool = cpuProfileTool({ now: () => harness.clock.now })
    const context = harness.context

    const result = (await tool.execute(
      tool.parse({ frames: 2, perFrame: true, method: 'vice', timeoutMs: 1000 }),
      context
    )) as Record<string, unknown>

    expect(result).toMatchObject({
      status: 'timeout',
      ok: false,
      timedOut: true,
      frames: 1,
      framesRequested: 2,
      error: { code: 'timeout' }
    })
    expect(result.perFrame).toHaveLength(1)
    expect(
      harness.commands.filter((command) => command === 'profile off').length
    ).toBeGreaterThanOrEqual(1)
    expect(harness.run).not.toHaveBeenCalled()
  })

  test('runtime failure returns status failed with runtime error and cleaned-up state', async () => {
    const harness = fakeCpuProfileContext({
      frameAdvanceError: new Error('frame stop failed'),
      interruptAfterFrame: 1
    })
    const tool = cpuProfileTool()

    const result = (await tool.execute(
      tool.parse({ frames: 2, method: 'vice' }),
      harness.context
    )) as Record<string, unknown>

    expect(result).toMatchObject({
      status: 'failed',
      ok: false,
      timedOut: false,
      frames: 1,
      framesRequested: 2,
      error: { code: 'runtime', message: expect.stringMatching(/frame stop failed/i) }
    })
    expect(harness.commands).toContain('profile off')
  })

  test('pre-aborted signal returns structured cancelled result without measuring', async () => {
    const controller = new AbortController()
    controller.abort()
    const harness = fakeCpuProfileContext({ signal: controller.signal })
    const tool = cpuProfileTool()

    const result = (await tool.execute(tool.parse({ perFrame: true }), harness.context)) as Record<
      string,
      unknown
    >

    expect(result).toMatchObject({
      status: 'cancelled',
      ok: false,
      timedOut: false,
      frames: 0,
      error: { code: 'cancelled' }
    })
    expect(result.perFrame).toEqual([])
    expect(harness.advances).toEqual([])
  })

  test('resumes primary only after a completed successful run', async () => {
    const harness = fakeCpuProfileContext()
    const tool = cpuProfileTool()

    await tool.execute(tool.parse({ resume: true }), harness.context)
    expect(harness.run).toHaveBeenCalledTimes(1)

    const failing = fakeCpuProfileContext({
      frameAdvanceError: new Error('boom'),
      interruptAfterFrame: 0
    })
    const result = (await tool.execute(
      tool.parse({ resume: true, method: 'vice' }),
      failing.context
    )) as Record<string, unknown>
    expect(result.status).toBe('failed')
    expect(failing.run).not.toHaveBeenCalled()
  })

  test('cancel during profile on still awaits profile off and cleans up before resolving', async () => {
    const controller = new AbortController()
    let offCompleted = false
    const harness = fakeCpuProfileContext({
      signal: controller.signal,
      textCommand: async (command) => {
        if (command === 'profile on') {
          await new Promise((resolve) => setTimeout(resolve, 10))
          return 'Profiling restarted.'
        }
        if (command === 'profile off') {
          await new Promise((resolve) => setTimeout(resolve, 5))
          offCompleted = true
          return 'Profiling stopped.'
        }
        if (command.startsWith('profile flat')) return VICE_OUTPUT
        return ''
      }
    })
    const tool = cpuProfileTool()
    setTimeout(() => controller.abort(), 1)

    const result = (await tool.execute(
      tool.parse({ method: 'vice', frames: 1, timeoutMs: 1000 }),
      harness.context
    )) as Record<string, unknown>

    expect(result).toMatchObject({ status: 'cancelled', ok: false, timedOut: false })
    expect(harness.commands).toContain('profile off')
    expect(offCompleted).toBe(true)
  })

  test('profile off cleanup failures surface as runtime failure instead of cancellation', async () => {
    const controller = new AbortController()
    const harness = fakeCpuProfileContext({
      signal: controller.signal,
      textCommand: async (command) => {
        if (command === 'profile on') {
          await new Promise((resolve) => setTimeout(resolve, 10))
          return 'Profiling restarted.'
        }
        if (command === 'profile off') throw new Error('profile off failed')
        return ''
      }
    })
    const tool = cpuProfileTool()
    setTimeout(() => controller.abort(), 1)

    const result = (await tool.execute(
      tool.parse({ method: 'vice', frames: 1, timeoutMs: 1000 }),
      harness.context
    )) as Record<string, unknown>

    expect(result).toMatchObject({ status: 'failed', ok: false, timedOut: false })
    expect(result.error).toMatchObject({
      code: 'runtime',
      message: expect.stringMatching(/profile off failed|cleanup/i)
    })
    expect((result.warnings as string[]).join(' ')).toMatch(/profile off failed|cleanup/i)
  })

  test('profile off cleanup retries on a later attempt and surfaces the earlier warning', async () => {
    const controller = new AbortController()
    let offAttempts = 0
    const harness = fakeCpuProfileContext({
      signal: controller.signal,
      textCommand: async (command) => {
        if (command === 'profile on') {
          await new Promise((resolve) => setTimeout(resolve, 10))
          return 'Profiling restarted.'
        }
        if (command === 'profile off') {
          offAttempts += 1
          if (offAttempts === 1) throw new Error('transient profile off failure')
          return 'Profiling stopped.'
        }
        if (command.startsWith('profile flat')) return VICE_OUTPUT
        return ''
      }
    })
    const tool = cpuProfileTool()
    setTimeout(() => controller.abort(), 1)

    const result = (await tool.execute(
      tool.parse({ method: 'vice', frames: 1, timeoutMs: 1000 }),
      harness.context
    )) as Record<string, unknown>

    expect(result.status).toBe('cancelled')
    expect(offAttempts).toBeGreaterThanOrEqual(2)
    expect((result.warnings as string[]).join(' ')).toMatch(
      /transient profile off failure|cleanup/i
    )
  })

  test('auto falls back to vice for garbage-only and repeated-window chis drains', async () => {
    const tool = cpuProfileTool()
    for (const chisOutput of [
      'not a chis row',
      Array.from({ length: 4096 }, (_, index) =>
        chisRow(0x0810 + (index % 4), 50_000 + index)
      ).join('\n')
    ]) {
      const harness = fakeCpuProfileContext({
        textCommand: (command) => {
          if (command === 'chis 1') return ''
          if (command === 'chis 4096') return chisOutput
          if (command === 'profile on') return 'Profiling restarted.'
          if (command === 'profile off') return 'Profiling stopped.'
          if (command.startsWith('profile flat')) return VICE_OUTPUT
          return ''
        }
      })
      const result = (await tool.execute(
        tool.parse({ method: 'auto', frames: 1 }),
        harness.context
      )) as Record<string, unknown>
      expect(result).toMatchObject({
        status: 'completed',
        ok: true,
        methodUsed: 'vice',
        attributionMethod: 'vice-function-context',
        error: null
      })
      expect((result.warnings as string[]).join(' ')).toMatch(/chis-unavailable/i)
      expect(harness.commands).toEqual(
        expect.arrayContaining(['profile on', 'profile flat 500', 'profile off'])
      )
    }
  })

  test('explicit chis with only out-of-range samples completes with exclusion warnings', async () => {
    const harness = fakeCpuProfileContext({
      textCommand: (command) => {
        if (command === 'chis 1') return ''
        if (command === 'chis 4096') {
          return `${chisRow(0x4004, 100)}\n${chisRow(0x4005, 103)}`
        }
        return ''
      }
    })
    const tool = cpuProfileTool()
    const result = (await tool.execute(
      tool.parse({ method: 'chis', frames: 1 }),
      harness.context
    )) as Record<string, unknown>

    expect(result).toMatchObject({ status: 'completed', ok: true, sampleCount: 0, error: null })
    const warnings = (result.warnings as string[]).join(' ')
    expect(warnings).toMatch(/out-of-range/i)
    expect(warnings).not.toMatch(/no parsable chis instruction samples/i)
    expect(result.coverageNote).toMatch(/Profiled 0 of 19656/)
  })

  test('cancel during a pending frame advance signals the host and waits for checkpoint cleanup', async () => {
    const controller = new AbortController()
    const harness = fakeCpuProfileContext({ signal: controller.signal })
    let cleaned = false
    let settled = false
    const control = harness.context.session.control as unknown as {
      frameAdvance: (options: { signal?: AbortSignal; count: number }) => Promise<unknown>
    }
    control.frameAdvance = vi.fn(
      async (options: { signal?: AbortSignal; count: number }) =>
        await new Promise((_resolve, reject) => {
          options.signal?.addEventListener(
            'abort',
            () => {
              setTimeout(() => {
                cleaned = true
                settled = true
                reject(new RunAbortedError('cancelled', 'frame advance'))
              }, 5)
            },
            { once: true }
          )
        })
    )
    const tool = cpuProfileTool()
    setTimeout(() => controller.abort(), 1)

    const result = (await tool.execute(
      tool.parse({ method: 'chis', frames: 1, timeoutMs: 1000 }),
      harness.context
    )) as Record<string, unknown>

    expect(result).toMatchObject({ status: 'cancelled', ok: false, timedOut: false })
    expect(cleaned).toBe(true)
    expect(settled).toBe(true)
    expect(control.frameAdvance).toHaveBeenCalledWith(
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    )
  })

  test('auto falls back to vice when chis yields only out-of-range samples', async () => {
    const harness = fakeCpuProfileContext({
      textCommand: (command) => {
        if (command === 'chis 1') return ''
        if (command === 'chis 4096') {
          return `${chisRow(0x4004, 100)}\n${chisRow(0x4005, 103)}`
        }
        if (command === 'profile on') return 'Profiling restarted.'
        if (command === 'profile off') return 'Profiling stopped.'
        if (command.startsWith('profile flat')) return VICE_OUTPUT
        return ''
      }
    })
    const tool = cpuProfileTool()
    const result = (await tool.execute(
      tool.parse({ method: 'auto', frames: 1 }),
      harness.context
    )) as Record<string, unknown>

    expect(result).toMatchObject({
      status: 'completed',
      ok: true,
      methodUsed: 'vice',
      attributionMethod: 'vice-function-context'
    })
    expect((result.warnings as string[]).join(' ')).toMatch(/chis-unavailable/i)
  })

  test('hung profile off cleanup times out visibly as runtime failure', async () => {
    const harness = fakeCpuProfileContext({
      textCommand: (command) => {
        if (command === 'profile on') return 'Profiling restarted.'
        if (command === 'profile off') {
          return new Promise<string>(() => undefined)
        }
        if (command.startsWith('profile flat')) return VICE_OUTPUT
        return ''
      }
    })
    const tool = cpuProfileTool({ cleanupGraceMs: 20 })
    const result = (await tool.execute(
      tool.parse({ method: 'vice', frames: 1, timeoutMs: 1000 }),
      harness.context
    )) as Record<string, unknown>

    expect(result).toMatchObject({ status: 'failed', ok: false, timedOut: false })
    expect(result.error).toMatchObject({
      code: 'runtime',
      message: expect.stringMatching(/cleanup|timed out/i)
    })
    expect((result.warnings as string[]).join(' ')).toMatch(/cleanup|timed out/i)
    expect(harness.commands).toContain('profile off')
  })

  test('auto does not fall back to vice on unrelated frame advance runtime errors', async () => {
    const harness = fakeCpuProfileContext()
    let measured = 0
    const control = harness.context.session.control as unknown as {
      frameAdvance: (options: { count: number; align: boolean }) => Promise<unknown>
    }
    const original = control.frameAdvance
    control.frameAdvance = vi.fn(async (options: { count: number; align: boolean }) => {
      harness.advances.push({ count: options.count, align: options.align, resume: false })
      if (options.count === 1) {
        measured += 1
        if (measured === 1) throw new Error('frame stop failed')
      }
      return await original(options)
    })
    const tool = cpuProfileTool()
    const result = (await tool.execute(
      tool.parse({ method: 'auto', frames: 1 }),
      harness.context
    )) as Record<string, unknown>

    expect(result).toMatchObject({
      status: 'failed',
      ok: false,
      timedOut: false,
      error: { code: 'runtime', message: expect.stringMatching(/frame stop failed/i) }
    })
    expect(harness.commands.some((command) => command.startsWith('profile'))).toBe(false)
    expect((result.warnings as string[]).join(' ')).not.toMatch(/chis-unavailable/i)
    expect(measured).toBe(1)
  })

  test('auto does not fall back when chis frame advance stops early', async () => {
    const harness = fakeCpuProfileContext()
    const control = harness.context.session.control as unknown as {
      frameAdvance: (options: { count: number; align: boolean }) => Promise<unknown>
    }
    const original = control.frameAdvance
    control.frameAdvance = vi.fn(async (options: { count: number; align: boolean }) => {
      if (options.count === 1) {
        return {
          completed: false,
          from: {
            cycles: 0,
            frame: 0,
            rasterLine: 250,
            rasterCycle: 0,
            videoStandard: 'PAL' as const,
            cyclesPerLine: 63,
            linesPerFrame: 312,
            frameBoundaryLine: 250,
            atFrameBoundary: true
          },
          to: {
            cycles: 0,
            frame: 0,
            rasterLine: 250,
            rasterCycle: 0,
            videoStandard: 'PAL' as const,
            cyclesPerLine: 63,
            linesPerFrame: 312,
            frameBoundaryLine: 250,
            atFrameBoundary: true
          },
          framesAdvanced: 0,
          cyclesDelta: 0,
          breakpoint: { checkpoint: 9, pc: 0x0810 }
        }
      }
      return await original(options)
    })
    const tool = cpuProfileTool()
    const result = (await tool.execute(
      tool.parse({ method: 'auto', frames: 1 }),
      harness.context
    )) as Record<string, unknown>

    expect(result).toMatchObject({
      status: 'failed',
      ok: false,
      error: { code: 'runtime', message: expect.stringMatching(/stopped early/i) }
    })
    expect(harness.commands.some((command) => command.startsWith('profile'))).toBe(false)
    expect((result.warnings as string[]).join(' ')).not.toMatch(/chis-unavailable/i)
  })

  test('generic frame adapt delete failure after abort is recorded as cleanup uncertainty', async () => {
    const controller = new AbortController()
    const harness = fakeCpuProfileContext({ signal: controller.signal })
    const control = harness.context.session.control as unknown as {
      frameAdvance: (options: { signal?: AbortSignal; count: number }) => Promise<unknown>
    }
    control.frameAdvance = vi.fn(async (options: { signal?: AbortSignal; count: number }) => {
      return await new Promise((_resolve, reject) => {
        options.signal?.addEventListener(
          'abort',
          () => {
            setTimeout(() => reject(new Error('delete failed')), 5)
          },
          { once: true }
        )
      })
    })
    const tool = cpuProfileTool()
    setTimeout(() => controller.abort(), 1)
    const result = (await tool.execute(
      tool.parse({ method: 'chis', frames: 1, timeoutMs: 1000 }),
      harness.context
    )) as Record<string, unknown>

    expect(result).toMatchObject({ status: 'failed', ok: false, timedOut: false })
    expect(result.error).toMatchObject({
      code: 'runtime',
      message: expect.stringMatching(/delete failed|cleanup/i)
    })
    expect((result.warnings as string[]).join(' ')).toMatch(/delete failed|cleanup/i)
  })

  test('frame advance cleanup rejection surfaces as runtime failure with warnings', async () => {
    const controller = new AbortController()
    const harness = fakeCpuProfileContext({ signal: controller.signal })
    let sawSignal = false
    const control = harness.context.session.control as unknown as {
      frameAdvance: (options: { signal?: AbortSignal; count: number }) => Promise<unknown>
    }
    control.frameAdvance = vi.fn(async (options: { signal?: AbortSignal; count: number }) => {
      return await new Promise((_resolve, reject) => {
        options.signal?.addEventListener(
          'abort',
          () => {
            sawSignal = true
            setTimeout(
              () =>
                reject(new Error('Frame advance cleanup failed after cancellation: delete failed')),
              5
            )
          },
          { once: true }
        )
      })
    })
    const tool = cpuProfileTool()
    setTimeout(() => controller.abort(), 1)

    const result = (await tool.execute(
      tool.parse({ method: 'chis', frames: 1, timeoutMs: 1000 }),
      harness.context
    )) as Record<string, unknown>

    expect(sawSignal).toBe(true)
    expect(result).toMatchObject({ status: 'failed', ok: false, timedOut: false })
    expect(result.error).toMatchObject({
      code: 'runtime',
      message: expect.stringMatching(/delete failed|cleanup/i)
    })
    expect((result.warnings as string[]).join(' ')).toMatch(/delete failed|cleanup/i)
  })

  test('frame advance that ignores abort past the cleanup grace fails visibly', async () => {
    const controller = new AbortController()
    const harness = fakeCpuProfileContext({ signal: controller.signal })
    let finished = false
    const control = harness.context.session.control as unknown as {
      frameAdvance: (options: { signal?: AbortSignal; count: number }) => Promise<unknown>
    }
    control.frameAdvance = vi.fn(
      async () =>
        await new Promise((resolve) => {
          setTimeout(() => {
            finished = true
            resolve({
              completed: true,
              from: {
                cycles: 0,
                frame: 0,
                rasterLine: 250,
                rasterCycle: 0,
                videoStandard: 'PAL' as const,
                cyclesPerLine: 63,
                linesPerFrame: 312,
                frameBoundaryLine: 250,
                atFrameBoundary: true
              },
              to: {
                cycles: 0,
                frame: 0,
                rasterLine: 250,
                rasterCycle: 0,
                videoStandard: 'PAL' as const,
                cyclesPerLine: 63,
                linesPerFrame: 312,
                frameBoundaryLine: 250,
                atFrameBoundary: true
              },
              framesAdvanced: 0,
              cyclesDelta: 0
            })
          }, 80)
        })
    )
    const tool = cpuProfileTool({ cleanupGraceMs: 20 })
    setTimeout(() => controller.abort(), 1)

    const result = (await tool.execute(
      tool.parse({ method: 'chis', frames: 1, timeoutMs: 1000 }),
      harness.context
    )) as Record<string, unknown>

    expect(result).toMatchObject({ status: 'failed', ok: false, timedOut: false })
    expect(result.error).toMatchObject({
      code: 'runtime',
      message: expect.stringMatching(/settle|grace|cleanup/i)
    })
    expect((result.warnings as string[]).join(' ')).toMatch(/settle|grace|cleanup/i)
    expect(finished).toBe(false)
  })

  test('timeout during a pending frame advance waits for host cancellation cleanup', async () => {
    const harness = fakeCpuProfileContext()
    let cleaned = false
    let settled = false
    const control = harness.context.session.control as unknown as {
      frameAdvance: (options: { signal?: AbortSignal; count: number }) => Promise<unknown>
    }
    control.frameAdvance = vi.fn(async (options: { signal?: AbortSignal; count: number }) => {
      harness.clock.now += 5_000
      return await new Promise((_resolve, reject) => {
        options.signal?.addEventListener(
          'abort',
          () => {
            setTimeout(() => {
              cleaned = true
              settled = true
              reject(new RunAbortedError('cancelled', 'frame advance'))
            }, 5)
          },
          { once: true }
        )
      })
    })
    const tool = cpuProfileTool({ now: () => harness.clock.now })

    const result = (await tool.execute(
      tool.parse({ method: 'auto', frames: 1, timeoutMs: 1000 }),
      harness.context
    )) as Record<string, unknown>

    expect(result).toMatchObject({ status: 'timeout', ok: false, timedOut: true })
    expect(cleaned).toBe(true)
    expect(settled).toBe(true)
  })

  test('repeated full window with all post-warmup rows present is not falsely truncated', async () => {
    const initialRows = Array.from({ length: 4096 }, (_, index) =>
      chisRow(0x0810 + (index % 4), index)
    ).join('\n')
    const measuredRows = Array.from({ length: 4096 }, (_, index) =>
      chisRow(0x0810 + (index % 4), 1000 + index)
    ).join('\n')
    let calls = 0
    const harness = fakeCpuProfileContext({
      textCommand: (command) => {
        if (command === 'chis 1') return ''
        if (command === 'chis 4096') {
          calls += 1
          return calls === 1 ? initialRows : measuredRows
        }
        return ''
      }
    })
    const tool = cpuProfileTool()
    const result = (await tool.execute(
      tool.parse({ method: 'chis', frames: 1 }),
      harness.context
    )) as Record<string, unknown>

    expect(result).toMatchObject({ status: 'completed', ok: true, error: null })
    expect(result.sampleCount).toBe(1000)
    const warnings = (result.warnings as string[]).join(' ')
    expect(warnings).not.toMatch(/same \d+-row window|truncat|bounded drain/i)
    expect((result.coverageNote as string | undefined) ?? '').not.toMatch(/truncat/i)
  })

  test('consumes measured chis parse warnings and rejects garbage-only samples', async () => {
    const malformed = fakeCpuProfileContext({
      textCommand: (command) => {
        if (command === 'chis 1') return ''
        if (command === 'chis 4096') {
          return [
            chisRow(0x0810, 100),
            'GARBAGE ROW',
            chisRow(0x0812, 103),
            chisRow(0x0820, 107),
            chisRow(0x0822, 110)
          ].join('\n')
        }
        return ''
      }
    })
    const tool = cpuProfileTool()
    const malformedResult = (await tool.execute(
      tool.parse({ method: 'chis', frames: 1 }),
      malformed.context
    )) as Record<string, unknown>
    expect(malformedResult).toMatchObject({ status: 'completed', ok: true })
    expect((malformedResult.warnings as string[]).join(' ')).toMatch(/unparsable|ignored/i)

    const garbage = fakeCpuProfileContext({
      textCommand: (command) => {
        if (command === 'chis 1') return ''
        if (command === 'chis 4096') return 'not a chis row'
        return ''
      }
    })
    const garbageResult = (await tool.execute(
      tool.parse({ method: 'chis', frames: 1 }),
      garbage.context
    )) as Record<string, unknown>
    expect(garbageResult).toMatchObject({
      status: 'failed',
      ok: false,
      timedOut: false,
      error: { code: 'runtime' }
    })
    expect((garbageResult.warnings as string[]).join(' ')).toMatch(/unparsable|ignored|samples/i)
  })

  test('consumes repeated-window complete:false warnings and does not report clean success', async () => {
    const long = Array.from({ length: 4096 }, (_, index) =>
      chisRow(0x0810 + (index % 4), 50_000 + index)
    ).join('\n')
    const harness = fakeCpuProfileContext({
      textCommand: (command) => {
        if (command === 'chis 1') return ''
        if (command === 'chis 4096') return long
        return ''
      }
    })
    const tool = cpuProfileTool()
    const result = (await tool.execute(
      tool.parse({ method: 'chis', frames: 1 }),
      harness.context
    )) as Record<string, unknown>

    expect(result.ok).toBe(false)
    expect(result.status).toBe('failed')
    expect(result.sampleCount).toBe(0)
    expect((result.warnings as string[]).join(' ')).toMatch(/window|drain|truncat|samples/i)
  })

  test('auto falls back to vice when chis fails after measurement starts', async () => {
    let drains = 0
    const harness = fakeCpuProfileContext({
      textCommand: (command) => {
        if (command === 'chis 1') return ''
        if (command === 'chis 4096') {
          drains += 1
          if (drains >= 2) throw new Error('ERROR -- chis failed')
          return [
            chisRow(0x0810, 100),
            chisRow(0x0812, 103),
            chisRow(0x0820, 107),
            chisRow(0x0822, 110)
          ].join('\n')
        }
        if (command === 'profile on') return 'Profiling restarted.'
        if (command === 'profile off') return 'Profiling stopped.'
        if (command.startsWith('profile flat')) return VICE_OUTPUT
        return ''
      }
    })
    const tool = cpuProfileTool()
    const result = (await tool.execute(
      tool.parse({ method: 'auto', frames: 1 }),
      harness.context
    )) as Record<string, unknown>

    expect(result).toMatchObject({
      status: 'completed',
      ok: true,
      methodRequested: 'auto',
      methodUsed: 'vice',
      attributionMethod: 'vice-function-context',
      frames: 1,
      error: null
    })
    expect((result.warnings as string[]).join(' ')).toMatch(/chis-unavailable/i)
    expect(harness.commands).toEqual(
      expect.arrayContaining(['profile on', 'profile flat 500', 'profile off'])
    )
    expect(result.viceContext).toBeDefined()
    expect(result.routines).toEqual([
      expect.objectContaining({ selfCycles: null, inclusiveCycles: null })
    ])
  })

  test('pre-probe cancellation does not claim instruction-sampling for auto', async () => {
    const controller = new AbortController()
    controller.abort()
    const harness = fakeCpuProfileContext({ signal: controller.signal })
    const tool = cpuProfileTool()
    const result = (await tool.execute(
      tool.parse({ method: 'auto', frames: 1 }),
      harness.context
    )) as Record<string, unknown>

    expect(result).toMatchObject({ status: 'cancelled', ok: false })
    expect(result.attributionMethod).toBe('vice-function-context')
    expect(result.methodUsed).toBe('vice')
    expect(harness.commands).not.toContain('chis 1')
  })

  test('probes chis capability before alignment so timed-out runs report the probed method', async () => {
    const harness = fakeCpuProfileContext()
    const control = harness.context.session.control as unknown as {
      frameAdvance: (options: { count: number }) => Promise<unknown>
    }
    control.frameAdvance = vi.fn(async () => {
      harness.clock.now += 5_000
      return {
        completed: true,
        from: {
          cycles: 0,
          frame: 0,
          rasterLine: 250,
          rasterCycle: 0,
          videoStandard: 'PAL' as const,
          cyclesPerLine: 63,
          linesPerFrame: 312,
          frameBoundaryLine: 250,
          atFrameBoundary: true
        },
        to: {
          cycles: 0,
          frame: 0,
          rasterLine: 250,
          rasterCycle: 0,
          videoStandard: 'PAL' as const,
          cyclesPerLine: 63,
          linesPerFrame: 312,
          frameBoundaryLine: 250,
          atFrameBoundary: true
        },
        framesAdvanced: 0,
        cyclesDelta: 0
      }
    })
    const tool = cpuProfileTool({ now: () => harness.clock.now })
    const result = (await tool.execute(
      tool.parse({ method: 'auto', frames: 1, timeoutMs: 1000 }),
      harness.context
    )) as Record<string, unknown>

    expect(result).toMatchObject({
      status: 'timeout',
      ok: false,
      methodUsed: 'chis',
      attributionMethod: 'instruction-sampling'
    })
    expect(harness.commands).toContain('chis 1')
  })
})

describe('timing tool liveness precedence', () => {
  function withVice(
    context: McpToolContext,
    vice: { state: string; live: boolean; textAvailable: boolean; textClient?: unknown }
  ): void {
    ;(context.session as unknown as { vice: typeof vice }).vice = vice
  }

  test('idle session reports call run first before capability checks', async () => {
    const cycle = fakeContext()
    withVice(cycle.context, { state: 'idle', live: false, textAvailable: false })
    const tool = cycleCountTool()

    await expect(tool.execute(tool.parse({}), cycle.context)).rejects.toThrow(
      NO_VICE_SESSION_MESSAGE
    )
    expect(cycle.timing).not.toHaveBeenCalled()

    const profile = fakeCpuProfileContext()
    withVice(profile.context, { state: 'error', live: false, textAvailable: false })
    await expect(
      cpuProfileTool().execute(cpuProfileTool().parse({}), profile.context)
    ).rejects.toThrow(NO_VICE_SESSION_MESSAGE)
    expect(profile.advances).toEqual([])
    expect(profile.commands).toEqual([])
  })

  test('live stopped textless reports text monitor capability message', async () => {
    const cycle = fakeContext()
    withVice(cycle.context, { state: 'stopped', live: true, textAvailable: false })
    await expect(
      cycleCountTool().execute(cycleCountTool().parse({}), cycle.context)
    ).rejects.toThrow(TEXT_MONITOR_UNAVAILABLE_MESSAGE)
    expect(cycle.timing).not.toHaveBeenCalled()

    const profile = fakeCpuProfileContext()
    withVice(profile.context, { state: 'stopped', live: true, textAvailable: false })
    await expect(
      cpuProfileTool().execute(cpuProfileTool().parse({}), profile.context)
    ).rejects.toThrow(TEXT_MONITOR_UNAVAILABLE_MESSAGE)
    expect(profile.advances).toEqual([])
    expect(profile.commands).toEqual([])
  })

  test('stopped-only operation while running reports The emulator is not stopped.', async () => {
    const raster = fakeRasterContext()
    withVice(raster.context, { state: 'running', live: true, textAvailable: true })
    await expect(
      rasterBreakpointTool().execute(rasterBreakpointTool().parse({ line: 250 }), raster.context)
    ).rejects.toThrow(SESSION_NOT_STOPPED_MESSAGE)
    expect(raster.rasterBreakpoint).not.toHaveBeenCalled()

    const wait = fakeWatchpointContext()
    withVice(wait.context, { state: 'running', live: true, textAvailable: true })
    await expect(
      memoryWatchpointTool().execute(memoryWatchpointTool().parse({ action: 'list' }), wait.context)
    ).rejects.toThrow(SESSION_NOT_STOPPED_MESSAGE)
    expect(wait.memoryWatchpoint).not.toHaveBeenCalled()
  })

  test('raw VICE errors never surface', async () => {
    const cycle = fakeContext()
    const raw = new Error('ERROR -- Wrong syntax:\n  bogus\n       ^')
    withVice(cycle.context, {
      state: 'idle',
      live: false,
      textAvailable: false,
      textClient: { command: async () => Promise.reject(raw) }
    })
    cycle.timing.mockRejectedValue(raw)

    const rejection = cycleCountTool().execute(cycleCountTool().parse({}), cycle.context)
    await expect(rejection).rejects.toThrow(NO_VICE_SESSION_MESSAGE)
    await expect(rejection).rejects.not.toThrow(/ERROR --/)
    expect(cycle.timing).not.toHaveBeenCalled()
  })
})
