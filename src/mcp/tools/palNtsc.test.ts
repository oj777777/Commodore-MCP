// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { PNG } from 'pngjs'
import { describe, expect, test, vi } from 'vitest'
import type { BuildResult, MachineId } from '../../core/shared/types'
import type { CheckpointOptions, ViceRegisterMap } from '../../core/main/vice/client'
import type { PalNtscSession } from '../../core/main/vice/palNtsc'
import type { StopInfo, ViceSessionStartOptions } from '../../core/main/vice/session'
import type { McpSession } from '../session'
import { palNtscTestTool, type PalNtscToolDeps } from './palNtsc'
import type { McpToolContext } from './types'

const PRG_PATH = '/project/build/main.prg'
const RUN_ADDRESS = 0x0801

function makePrg(loadAddress: number, payload: Buffer | number): Buffer {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.alloc(payload, 0xea)
  const header = Buffer.alloc(2)
  header.writeUInt16LE(loadAddress, 0)
  return Buffer.concat([header, body])
}

function makeBuild(prg: string | undefined = PRG_PATH): BuildResult {
  return { ok: true, problems: [], artifacts: { ...(prg ? { prg } : {}) } }
}

function makePng(color: [number, number, number]): Buffer {
  const png = new PNG({ width: 4, height: 4 })
  for (let index = 0; index < 16; index += 1) {
    const offset = index * 4
    png.data[offset] = color[0]
    png.data[offset + 1] = color[1]
    png.data[offset + 2] = color[2]
    png.data[offset + 3] = 0xff
  }
  return PNG.sync.write(png)
}

class FakeSession implements PalNtscSession {
  readonly startOptions: ViceSessionStartOptions[] = []
  readonly stopCalls: number[] = []
  readonly removedCheckpoints: number[] = []
  line = 100
  private boundaryCheckpoint = 0
  private entryCheckpoint?: number
  private targetLine = 250
  private pending?: { resolve: (stop: StopInfo) => void }

  constructor(private readonly failStart?: Error) {}

  get checkpoint(): number | undefined {
    return this.entryCheckpoint
  }

  async start(options: ViceSessionStartOptions): Promise<void> {
    this.startOptions.push(options)
    if (this.failStart) throw this.failStart
    this.line = 100
    this.entryCheckpoint = options.breakpointAddr !== undefined ? 1000 : undefined
  }

  async stop(): Promise<void> {
    this.stopCalls.push(Date.now())
  }

  async registers(): Promise<ViceRegisterMap> {
    return { PC: RUN_ADDRESS, LIN: this.line, CYC: 0 }
  }

  async setCheckpoint(options: CheckpointOptions): Promise<number> {
    if (options.operation !== 0x04) throw new Error('expected an execution checkpoint')
    this.boundaryCheckpoint += 1
    return this.boundaryCheckpoint
  }

  async setCondition(checkpoint: number, expression: string): Promise<void> {
    if (checkpoint !== this.boundaryCheckpoint) throw new Error('expected the boundary checkpoint')
    const match = /\$([0-9a-f]+)$/i.exec(expression)
    this.targetLine = match ? Number.parseInt(match[1], 16) : 250
  }

  async removeBreakpoint(checkpoint: number): Promise<void> {
    if (checkpoint < 1) throw new Error('expected a checkpoint')
    this.removedCheckpoints.push(checkpoint)
    if (this.entryCheckpoint === checkpoint) this.entryCheckpoint = undefined
  }

  waitForStop(): Promise<StopInfo> {
    return new Promise<StopInfo>((resolve) => {
      this.pending = { resolve }
    })
  }

  async run(): Promise<void> {
    if (!this.pending) throw new Error('run without wait')
    const pending = this.pending
    this.pending = undefined
    this.line = this.targetLine
    const stopCheckpoint = this.entryCheckpoint ?? this.boundaryCheckpoint
    this.entryCheckpoint = undefined
    pending.resolve({
      registers: await this.registers(),
      pc: RUN_ADDRESS,
      checkpoint: stopCheckpoint
    })
  }

  async step(): Promise<void> {
    // Unused by the frame stepper.
  }

  async refreshScreenshot(): Promise<string> {
    const png = makePng(this.startOptions[0]?.videoStandard === 'ntsc' ? [0, 0, 255] : [255, 0, 0])
    return `data:image/png;base64,${png.toString('base64')}`
  }

  async readMemory(start: number, end: number): Promise<number[]> {
    return new Array<number>(end - start + 1).fill(0x42)
  }
}

class FakeVice {
  lastOptions?: ViceSessionStartOptions = {
    machine: 'c64',
    prgPath: PRG_PATH,
    headless: true,
    runAddress: RUN_ADDRESS,
    breakpointAddr: RUN_ADDRESS
  }

  readonly start = vi.fn()
  readonly stop = vi.fn()
  readonly run = vi.fn()
  readonly registers = vi.fn()
  readonly readMemory = vi.fn()
  readonly refreshScreenshot = vi.fn()
  readonly setCheckpoint = vi.fn()
  readonly setCondition = vi.fn()
  readonly removeBreakpoint = vi.fn()
  readonly waitForStop = vi.fn()
}

interface Harness {
  tool: ReturnType<typeof palNtscTestTool>
  context: McpToolContext
  vice: FakeVice
  createSession: ReturnType<typeof vi.fn>
  readPrg: ReturnType<typeof vi.fn>
  sessions: FakeSession[]
}

function makeHarness(
  options: {
    sessions?: FakeSession[]
    machine?: MachineId
    liveMachine?: MachineId
    build?: BuildResult | undefined
    prg?: Buffer
  } = {}
): Harness {
  const vice = new FakeVice()
  vice.lastOptions = {
    ...vice.lastOptions!,
    machine: options.liveMachine ?? options.machine ?? 'c64'
  }
  const sessions = options.sessions ?? [new FakeSession(), new FakeSession()]
  let index = 0
  const createSession = vi.fn(() => {
    const session = sessions[index]
    index += 1
    if (!session) throw new Error('Unexpected extra session creation.')
    return session
  })
  const prg = options.prg ?? makePrg(0x0801, 0x20)
  const readPrg = vi.fn(() => prg)
  const config = {
    schemaVersion: 1 as const,
    name: 'demo',
    machine: options.machine ?? ('c64' as const),
    toolchain: '64tass' as const
  }
  const session = {
    vice,
    config,
    lastBuild: options.build === undefined ? makeBuild() : options.build
  } as unknown as McpSession
  const context: McpToolContext = {
    session,
    signal: new AbortController().signal,
    tools: new Map()
  }
  const tool = palNtscTestTool({
    createSession,
    readPrg
  } as PalNtscToolDeps)

  return { tool, context, vice, createSession, readPrg, sessions }
}

describe('pal_ntsc_test metadata', () => {
  test('is an experimental emulator-control tool with the documented schema', () => {
    const tool = palNtscTestTool()

    expect(tool.name).toBe('pal_ntsc_test')
    expect(tool.permission).toBe('emulator-control')
    expect(tool.description).toMatch(/experimental/i)
    expect(tool.parameters).toMatchObject({
      type: 'object',
      properties: {
        frames: { type: 'integer', minimum: 1, maximum: 600, default: 50 },
        includeImages: {
          type: 'string',
          enum: ['none', 'first-last', 'all'],
          default: 'first-last'
        },
        compareMemory: { type: 'array', maxItems: 16 }
      },
      required: []
    })
  })

  test('parses defaults and validates the range limits', () => {
    const tool = palNtscTestTool()

    expect(tool.parse({})).toEqual({ frames: 50, includeImages: 'first-last' })
    expect(tool.parse({ frames: 1, includeImages: 'none' })).toEqual({
      frames: 1,
      includeImages: 'none'
    })
    expect(() => tool.parse({ frames: 0 })).toThrow()
    expect(() => tool.parse({ frames: 601 })).toThrow()
    expect(() =>
      tool.parse({
        compareMemory: Array.from({ length: 17 }, (_value, index) => ({
          start: index,
          end: index
        }))
      })
    ).toThrow()
    expect(() => tool.parse({ compareMemory: [{ start: 0x0801, end: 0x1801 }] })).toThrow(/4096/)
    expect(() => tool.parse({ compareMemory: [{ start: 0x0802, end: 0x0801 }] })).toThrow()
  })
})

describe('pal_ntsc_test tool behaviour', () => {
  test('inlines at most the two final frames through __mcpImages', async () => {
    const h = makeHarness()
    const result = (await h.tool.execute(
      { frames: 1, includeImages: 'all', compareMemory: [{ start: 0x0801, end: 0x0802 }] },
      h.context
    )) as Record<string, unknown> & {
      __mcpImages: Array<{ data: string; mimeType: string }>
      pal: Record<string, unknown>
      ntsc: Record<string, unknown>
      diff?: unknown
    }

    expect(result.__mcpImages).toHaveLength(2)
    expect(result.__mcpImages[0]).toMatchObject({ mimeType: 'image/png' })
    expect(typeof result.__mcpImages[0].data).toBe('string')
    expect(result.pal.screenshot).toBeUndefined()
    expect(result.ntsc.screenshot).toBeUndefined()
    expect(result.diff).toBeDefined()
    expect(() => JSON.stringify(result)).not.toThrow()
  })

  test('first-last and all inline the same two final frames', async () => {
    for (const includeImages of ['first-last', 'all'] as const) {
      const h = makeHarness()
      const result = (await h.tool.execute(
        { frames: 1, includeImages, compareMemory: [{ start: 0x0801, end: 0x0802 }] },
        h.context
      )) as { __mcpImages: unknown[] }

      expect(result.__mcpImages).toHaveLength(2)
    }

    const h = makeHarness()
    const none = (await h.tool.execute(
      { frames: 1, includeImages: 'none', compareMemory: [{ start: 0x0801, end: 0x0802 }] },
      h.context
    )) as { __mcpImages: unknown[] }
    expect(none.__mcpImages).toEqual([])
  })

  test('uses the last build PRG range for default compareMemory', async () => {
    const h = makeHarness({ prg: makePrg(0x0801, 9000) })

    const result = (await h.tool.execute({ frames: 1, includeImages: 'none' }, h.context)) as {
      memoryRanges: Array<{ start: number; end: number }>
    }

    expect(h.readPrg).toHaveBeenCalledWith(PRG_PATH)
    expect(result.memoryRanges).toEqual([
      { start: 0x0801, end: 0x1800 },
      { start: 0x1801, end: 0x2800 },
      { start: 0x2801, end: 0x2b28 }
    ])
  })

  test('returns one image and no diff when one standard fails', async () => {
    const h = makeHarness({
      sessions: [new FakeSession(), new FakeSession(new Error('ntsc boot failed'))]
    })

    const result = (await h.tool.execute(
      { frames: 1, includeImages: 'first-last', compareMemory: [{ start: 0x0801, end: 0x0802 }] },
      h.context
    )) as {
      __mcpImages: unknown[]
      pal: { ok: boolean }
      ntsc: { ok: boolean; error?: string }
      diff?: unknown
    }

    expect(result.pal.ok).toBe(true)
    expect(result.ntsc.ok).toBe(false)
    expect(result.ntsc.error).toMatch(/ntsc boot failed/)
    expect(result.__mcpImages).toHaveLength(1)
    expect(result.diff).toBeUndefined()
  })

  test('does not touch the primary session', async () => {
    const h = makeHarness()

    await h.tool.execute(
      { frames: 1, includeImages: 'none', compareMemory: [{ start: 0x0801, end: 0x0802 }] },
      h.context
    )

    expect(h.vice.start).not.toHaveBeenCalled()
    expect(h.vice.stop).not.toHaveBeenCalled()
    expect(h.vice.run).not.toHaveBeenCalled()
    expect(h.vice.registers).not.toHaveBeenCalled()
    expect(h.vice.readMemory).not.toHaveBeenCalled()
    expect(h.vice.refreshScreenshot).not.toHaveBeenCalled()
    expect(h.vice.setCheckpoint).not.toHaveBeenCalled()
    expect(h.vice.setCondition).not.toHaveBeenCalled()
    expect(h.vice.removeBreakpoint).not.toHaveBeenCalled()
    expect(h.vice.waitForStop).not.toHaveBeenCalled()
  })

  test('refuses unsupported machines before creating a session', async () => {
    const h = makeHarness({ machine: 'vic20' })

    await expect(
      h.tool.execute(
        { frames: 1, includeImages: 'none', compareMemory: [{ start: 1, end: 1 }] },
        h.context
      )
    ).rejects.toThrow(/only supported on C64 and C128/i)
    expect(h.createSession).not.toHaveBeenCalled()
  })

  test('validates the live machine from the primary start options', async () => {
    const h = makeHarness({ machine: 'c64', liveMachine: 'pet' })

    await expect(
      h.tool.execute(
        { frames: 1, includeImages: 'none', compareMemory: [{ start: 1, end: 1 }] },
        h.context
      )
    ).rejects.toThrow(/only supported on C64 and C128/i)
    expect(h.createSession).not.toHaveBeenCalled()
  })

  test('requires a successful build before creating a session', async () => {
    const h = makeHarness({ build: { ok: false, problems: [], artifacts: {} } })

    await expect(h.tool.execute({ frames: 1, includeImages: 'none' }, h.context)).rejects.toThrow(
      /build/i
    )
    expect(h.createSession).not.toHaveBeenCalled()
  })

  test('passes the primary run address and monitor-load entry to both sessions', async () => {
    const h = makeHarness()

    await h.tool.execute(
      { frames: 1, includeImages: 'none', compareMemory: [{ start: 0x0801, end: 0x0802 }] },
      h.context
    )

    expect(h.sessions.map((session) => session.startOptions[0])).toEqual([
      expect.objectContaining({
        videoStandard: 'pal',
        textMonitor: false,
        headless: true,
        prgPath: PRG_PATH,
        runAddress: RUN_ADDRESS,
        breakpointAddr: RUN_ADDRESS
      }),
      expect.objectContaining({
        videoStandard: 'ntsc',
        textMonitor: false,
        headless: true,
        prgPath: PRG_PATH,
        runAddress: RUN_ADDRESS,
        breakpointAddr: RUN_ADDRESS
      })
    ])
  })
})
