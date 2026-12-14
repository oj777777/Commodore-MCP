// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test, vi } from 'vitest'
import type { TimingSnapshot, ViceControl } from '../../core/main/vice/control'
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
  const session = { control, withResume } as unknown as McpSession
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
  const session = { control, withResume } as unknown as McpSession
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
  const session = { control, withResume } as unknown as McpSession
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
  const session = { control, withResume, symbols } as unknown as McpSession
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

const PROFILE_RESULT = {
  frames: 1,
  totalCycles: 19_656,
  profiledCycles: 19_000,
  routines: [
    {
      address: 0xfd50,
      totalCycles: 19_000,
      totalPercent: 96.7,
      selfCycles: 18_500,
      selfPercent: 94.1,
      symbol: 'main',
      offset: 0
    }
  ]
}

interface FakeCpuProfileContext {
  context: McpToolContext
  cpuProfile: ReturnType<typeof vi.fn>
  withResume: ReturnType<typeof vi.fn>
}

function fakeCpuProfileContext(symbols?: SymbolIndex): FakeCpuProfileContext {
  const cpuProfile = vi.fn(async () => PROFILE_RESULT)
  const withResume = vi.fn(async (fn: () => Promise<unknown>) => fn())
  const control = { cpuProfile } as unknown as ViceControl
  const session = { control, withResume, symbols } as unknown as McpSession
  const context: McpToolContext = {
    session,
    signal: new AbortController().signal,
    tools: new Map()
  }
  return { context, cpuProfile, withResume }
}

describe('cpu_profile tool metadata', () => {
  test('is an emulator-control tool with bounded defaults', () => {
    const tool = cpuProfileTool()

    expect(tool.name).toBe('cpu_profile')
    expect(tool.permission).toBe('emulator-control')
    expect(tool.description).toMatch(/host speed/i)
    expect(tool.description).toMatch(/not emulated cycle accounting/i)
    expect(tool.description.trim().length).toBeGreaterThan(0)
    expect(tool.parameters).toMatchObject({
      type: 'object',
      properties: {
        frames: { type: 'number' },
        perFrame: { type: 'boolean' },
        top: { type: 'number' },
        resume: { type: 'boolean' }
      },
      required: []
    })
    expect(tool.parse({})).toEqual({ frames: 1, perFrame: false, top: 50, resume: false })
  })

  test('accepts the full ranges and rejects 0 or one past the maximum', () => {
    const tool = cpuProfileTool()

    expect(tool.parse({ frames: 1, top: 1 })).toMatchObject({ frames: 1, top: 1 })
    expect(tool.parse({ frames: 1000, top: 500 })).toMatchObject({ frames: 1000, top: 500 })
    expect(() => tool.parse({ frames: 0 })).toThrow()
    expect(() => tool.parse({ frames: 1001 })).toThrow()
    expect(() => tool.parse({ top: 0 })).toThrow()
    expect(() => tool.parse({ top: 501 })).toThrow()
  })
})

describe('cpu_profile tool execution', () => {
  test('passes all four options plus the session symbols to the control layer', async () => {
    const symbols = new SymbolIndex({ main: 0xfd50 })
    const { context, cpuProfile, withResume } = fakeCpuProfileContext(symbols)
    const tool = cpuProfileTool()

    await expect(
      tool.execute(tool.parse({ frames: 2, perFrame: true, top: 7, resume: true }), context)
    ).resolves.toBe(PROFILE_RESULT)
    expect(cpuProfile).toHaveBeenCalledWith(
      { frames: 2, perFrame: true, top: 7, resume: true },
      symbols
    )
    expect(withResume).not.toHaveBeenCalled()
  })

  test('passes defaults and undefined symbols through', async () => {
    const { context, cpuProfile } = fakeCpuProfileContext(undefined)
    const tool = cpuProfileTool()

    await tool.execute(tool.parse({}), context)

    expect(cpuProfile).toHaveBeenCalledWith(
      { frames: 1, perFrame: false, top: 50, resume: false },
      undefined
    )
  })
})
