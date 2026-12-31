// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PNG } from 'pngjs'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { BuildIdentity, BuildResult, MachineId } from '../../core/shared/types'
import { computeBuildIdentity } from '../../core/main/build/identity'
import { ArtifactStore } from '../../core/main/vice/artifacts'
import { storeBuild } from '../../core/main/vice/buildStore'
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

const tempRoots: string[] = []
afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function makeBuild(
  prg: string | undefined = PRG_PATH,
  identity?: BuildIdentity,
  labels?: Record<string, number>
): BuildResult {
  return {
    ok: true,
    problems: [],
    artifacts: {
      ...(prg ? { prg } : {}),
      ...(labels ? { labels } : {}),
      ...(identity ? { build: identity } : {})
    }
  }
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
      checkpoint: stopCheckpoint,
      seq: 0,
      cause: 'checkpoint',
      source: 'target-checkpoint'
    })
  }

  async step(): Promise<void> {
    // Unused by the frame stepper.
  }

  async refreshScreenshot(options?: { crop?: 'legacy' | 'standard' }): Promise<string> {
    void options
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
  sessions: Array<FakeSession | SimpleTickSession>
  storedPrgPath: string
}

/** Minimal checkpoint-driven fake for tool-level equal_game_ticks tests. */
class SimpleTickSession implements PalNtscSession {
  readonly startOptions: ViceSessionStartOptions[] = []
  readonly created: Array<{ id: number; options: CheckpointOptions }> = []
  readonly removedCheckpoints: number[] = []
  readonly conditions: Array<{ checkpoint: number; expression: string }> = []
  readonly stopCalls: number[] = []
  private nextId = 100
  private entryCheckpoint?: number
  private entryReturned = false
  private ticksRemaining: number
  private checkpoints = new Map<number, { options: CheckpointOptions; condition?: string }>()
  private pending?: { resolve: (stop: StopInfo) => void }
  private registersState: ViceRegisterMap = {
    PC: RUN_ADDRESS,
    LIN: 100,
    CYC: 0,
    A: 0,
    X: 0,
    Y: 0,
    SP: 0xff
  }

  constructor(ticks = 1) {
    this.ticksRemaining = ticks
  }

  get checkpoint(): number | undefined {
    return this.entryCheckpoint
  }

  async start(options: ViceSessionStartOptions): Promise<void> {
    this.startOptions.push(options)
    if (options.breakpointAddr !== undefined) {
      this.entryCheckpoint = 900
      this.checkpoints.set(900, {
        options: {
          start: options.breakpointAddr,
          end: options.breakpointAddr,
          operation: 0x04
        }
      })
    }
  }

  async stop(): Promise<void> {
    this.stopCalls.push(Date.now())
  }

  async registers(): Promise<ViceRegisterMap> {
    return { ...this.registersState }
  }

  async setCheckpoint(options: CheckpointOptions): Promise<number> {
    const id = this.nextId
    this.nextId += 1
    this.checkpoints.set(id, { options })
    this.created.push({ id, options })
    return id
  }

  async setCondition(checkpoint: number, expression: string): Promise<void> {
    const entry = this.checkpoints.get(checkpoint)
    if (!entry) throw new Error('unknown checkpoint')
    entry.condition = expression
    this.conditions.push({ checkpoint, expression })
  }

  async removeBreakpoint(checkpoint: number): Promise<void> {
    this.removedCheckpoints.push(checkpoint)
    this.checkpoints.delete(checkpoint)
    if (this.entryCheckpoint === checkpoint) this.entryCheckpoint = undefined
  }

  waitForStop(): Promise<StopInfo> {
    return new Promise<StopInfo>((resolve) => {
      this.pending = { resolve }
    })
  }

  async run(): Promise<void> {
    const pending = this.pending
    if (!pending) throw new Error('run without wait')
    this.pending = undefined
    if (this.entryCheckpoint !== undefined && !this.entryReturned) {
      this.entryReturned = true
      const pc = this.startOptions[0]?.breakpointAddr ?? RUN_ADDRESS
      this.registersState = { ...this.registersState, PC: pc }
      pending.resolve({
        registers: await this.registers(),
        pc,
        checkpoint: this.entryCheckpoint,
        seq: 0,
        cause: 'checkpoint',
        source: 'entry'
      })
      return
    }
    if (this.ticksRemaining <= 0) throw new Error('no scripted tick left')
    this.ticksRemaining -= 1
    const tickEntry = [...this.checkpoints.entries()].find(([id, entry]) => {
      if (id === this.entryCheckpoint) return false
      return (
        entry.options.operation === 0x02 ||
        (entry.options.operation === 0x04 &&
          !(entry.options.start === 0x0000 && entry.options.end === 0xffff))
      )
    })
    if (!tickEntry) throw new Error('no tick checkpoint armed')
    const [id, entry] = tickEntry
    const pc = entry.options.operation === 0x04 ? entry.options.start : RUN_ADDRESS + 0x15
    const cycle = ((this.registersState.CYC ?? 0) + 7) % 63
    this.registersState = { ...this.registersState, PC: pc, LIN: 100, CYC: cycle }
    pending.resolve({
      registers: await this.registers(),
      pc,
      checkpoint: id,
      seq: 0,
      cause: 'checkpoint',
      source: 'target-checkpoint'
    })
  }

  async step(): Promise<void> {
    await Promise.resolve()
  }

  async refreshScreenshot(options?: { crop?: 'legacy' | 'standard' }): Promise<string> {
    void options
    return `data:image/png;base64,${makePng([0x11, 0x22, 0x33]).toString('base64')}`
  }

  async readMemory(start: number, end: number): Promise<number[]> {
    return new Array<number>(end - start + 1).fill(0x42)
  }
}

async function makeHarness(
  options: {
    sessions?: Array<FakeSession | SimpleTickSession>
    machine?: MachineId
    liveMachine?: MachineId
    build?: BuildResult | undefined
    prg?: Buffer
    labels?: Record<string, number>
    testing?: unknown
    omitEntryAddress?: boolean
  } = {}
): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), 'cs-palntsc-tool-'))
  tempRoots.push(root)
  const projectDir = join(root, 'project')
  mkdirSync(join(projectDir, 'build'), { recursive: true })
  const machine = options.machine ?? 'c64'
  const prg = options.prg ?? makePrg(0x0801, 0x20)
  const prgPath = join(projectDir, 'build', 'main.prg')
  writeFileSync(prgPath, prg)
  const labels = options.labels ?? { main: RUN_ADDRESS }
  const identity = computeBuildIdentity({
    projectDir,
    entryFile: 'main.asm',
    machine,
    toolchain: '64tass',
    prg,
    labels,
    ...(options.omitEntryAddress ? {} : { entryAddress: RUN_ADDRESS })
  })
  const store = new ArtifactStore({
    projectDir,
    root: join(root, 'artifacts'),
    projectWrite: false
  })
  const stored = await storeBuild(store, identity, prg, labels)

  const vice = new FakeVice()
  vice.lastOptions = {
    ...vice.lastOptions!,
    machine: options.liveMachine ?? machine
  }
  const sessions: Array<FakeSession | SimpleTickSession> = options.sessions ?? [
    new FakeSession(),
    new FakeSession()
  ]
  let index = 0
  const createSession = vi.fn(() => {
    const session = sessions[index]
    index += 1
    if (!session) throw new Error('Unexpected extra session creation.')
    return session
  })
  const readPrg = vi.fn(() => prg)
  const config = {
    schemaVersion: 1 as const,
    name: 'demo',
    machine,
    toolchain: '64tass' as const,
    ...(options.testing !== undefined ? { testing: options.testing } : {})
  }
  const session = {
    vice,
    config,
    artifacts: store,
    lastBuild: options.build === undefined ? makeBuild(prgPath, identity, labels) : options.build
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

  return { tool, context, vice, createSession, readPrg, sessions, storedPrgPath: stored.prgPath }
}

describe('pal_ntsc_test metadata', () => {
  test('is an experimental emulator-control tool with the documented discriminated schema', () => {
    const tool = palNtscTestTool()

    expect(tool.name).toBe('pal_ntsc_test')
    expect(tool.permission).toBe('emulator-control')
    expect(tool.description).toMatch(/experimental/i)
    expect(tool.description.length).toBeLessThanOrEqual(200)
    expect(tool.parameters).toMatchObject({
      type: 'object',
      oneOf: [
        {
          type: 'object',
          properties: {
            mode: { type: 'string', const: 'equal_frames', default: 'equal_frames' },
            frames: { type: 'integer', minimum: 1, maximum: 3600, default: 50 },
            source: { type: 'string', enum: ['auto', 'running', 'last_build', 'build_id'] },
            buildId: { type: 'string' },
            requireRunningMatch: { type: 'boolean', default: false },
            includeImages: {
              type: 'string',
              enum: ['none', 'first-last', 'all'],
              default: 'first-last'
            },
            compareMemory: { type: 'array', maxItems: 16 }
          }
        },
        {
          type: 'object',
          properties: {
            mode: { type: 'string', const: 'equal_time' },
            seconds: { type: 'number', minimum: 0.001, maximum: 60 },
            durationMs: { type: 'integer', minimum: 1, maximum: 60_000 },
            source: { type: 'string', enum: ['auto', 'running', 'last_build', 'build_id'] },
            buildId: { type: 'string' },
            requireRunningMatch: { type: 'boolean', default: false },
            includeImages: {
              type: 'string',
              enum: ['none', 'first-last', 'all'],
              default: 'first-last'
            },
            compareMemory: { type: 'array', maxItems: 16 }
          },
          required: ['mode']
        },
        {
          type: 'object',
          properties: {
            mode: { type: 'string', const: 'equal_game_ticks' },
            gameTicks: { type: 'integer', minimum: 1, maximum: 3600 },
            maxFrames: { type: 'integer', minimum: 1, maximum: 3600, default: 1200 },
            tick: { oneOf: expect.any(Array) },
            source: { type: 'string', enum: ['auto', 'running', 'last_build', 'build_id'] },
            buildId: { type: 'string' },
            requireRunningMatch: { type: 'boolean', default: false },
            includeImages: {
              type: 'string',
              enum: ['none', 'first-last', 'all'],
              default: 'first-last'
            },
            compareMemory: { type: 'array', maxItems: 16 }
          },
          required: ['mode', 'gameTicks']
        }
      ]
    })
    expect(JSON.stringify(tool.parameters)).toContain('equal_game_ticks')
    expect(tool.description).toContain('equal_game_ticks')
  })

  test('parses defaults, equal_time modes and validates limits and combinations', () => {
    const tool = palNtscTestTool()

    expect(tool.parse({})).toEqual({
      mode: 'equal_frames',
      frames: 50,
      includeImages: 'first-last',
      source: 'auto',
      requireRunningMatch: false
    })
    expect(tool.parse({ frames: 1, includeImages: 'none' })).toEqual({
      mode: 'equal_frames',
      frames: 1,
      includeImages: 'none',
      source: 'auto',
      requireRunningMatch: false
    })
    expect(tool.parse({ mode: 'equal_frames', frames: 3600 })).toMatchObject({
      mode: 'equal_frames',
      frames: 3600
    })
    expect(tool.parse({ mode: 'equal_time', seconds: 10 })).toEqual({
      mode: 'equal_time',
      seconds: 10,
      includeImages: 'first-last',
      source: 'auto',
      requireRunningMatch: false
    })
    expect(tool.parse({ mode: 'equal_time', durationMs: 60_000 })).toEqual({
      mode: 'equal_time',
      durationMs: 60_000,
      includeImages: 'first-last',
      source: 'auto',
      requireRunningMatch: false
    })
    expect(() => tool.parse({ frames: 0 })).toThrow()
    expect(() => tool.parse({ frames: 3601 })).toThrow()
    expect(() => tool.parse({ frames: 1.5 })).toThrow()
    expect(() => tool.parse({ mode: 'equal_game_ticks' })).toThrow()
    expect(() => tool.parse({ mode: 'equal_time' })).toThrow(/exactly one/i)
    expect(() => tool.parse({ mode: 'equal_time', seconds: 10, durationMs: 10_000 })).toThrow(
      /exactly one/i
    )
    expect(() => tool.parse({ mode: 'equal_time', seconds: 0.0005 })).toThrow()
    expect(() => tool.parse({ mode: 'equal_time', seconds: 60.1 })).toThrow()
    expect(() => tool.parse({ mode: 'equal_time', seconds: Number.NaN })).toThrow()
    expect(() => tool.parse({ mode: 'equal_time', seconds: Number.POSITIVE_INFINITY })).toThrow()
    expect(() => tool.parse({ mode: 'equal_time', seconds: -1 })).toThrow()
    expect(() => tool.parse({ mode: 'equal_time', durationMs: 1.5 })).toThrow()
    expect(() => tool.parse({ mode: 'equal_time', durationMs: 0 })).toThrow()
    expect(() => tool.parse({ mode: 'equal_time', durationMs: 60_001 })).toThrow()
    expect(() => tool.parse({ mode: 'equal_time', seconds: 1, frames: 1 })).toThrow()
    expect(() => tool.parse({ frames: 1, seconds: 1 })).toThrow()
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

  test('parses equal_game_ticks defaults, strict tick contracts and rejects invalid combinations', () => {
    const tool = palNtscTestTool()
    expect(tool.parse({ mode: 'equal_game_ticks', gameTicks: 5 })).toEqual({
      mode: 'equal_game_ticks',
      gameTicks: 5,
      maxFrames: 1200,
      includeImages: 'first-last',
      source: 'auto',
      requireRunningMatch: false
    })
    expect(
      tool.parse({
        mode: 'equal_game_ticks',
        gameTicks: 3600,
        maxFrames: 3600,
        tick: { kind: 'pc', symbol: 'loop' }
      })
    ).toMatchObject({
      mode: 'equal_game_ticks',
      gameTicks: 3600,
      maxFrames: 3600,
      tick: { kind: 'pc', symbol: 'loop' }
    })
    expect(
      tool.parse({
        mode: 'equal_game_ticks',
        gameTicks: 1,
        tick: {
          kind: 'memoryWrite',
          address: 0xc000,
          endAddress: 0xc00f,
          value: 0x25,
          mask: 0x0f
        }
      })
    ).toMatchObject({ tick: { kind: 'memoryWrite', address: 0xc000 } })

    expect(() => tool.parse({ mode: 'equal_game_ticks' })).toThrow()
    for (const gameTicks of [0, 3601, 1.5, -1]) {
      expect(() => tool.parse({ mode: 'equal_game_ticks', gameTicks })).toThrow()
    }
    for (const maxFrames of [0, 3601, 1.5]) {
      expect(() => tool.parse({ mode: 'equal_game_ticks', gameTicks: 1, maxFrames })).toThrow()
    }
    expect(() => tool.parse({ mode: 'equal_game_ticks', gameTicks: 1, frames: 1 })).toThrow()
    expect(() =>
      tool.parse({ mode: 'equal_game_ticks', gameTicks: 1, tick: { kind: 'pc' } })
    ).toThrow(/exactly one/i)
    expect(() =>
      tool.parse({
        mode: 'equal_game_ticks',
        gameTicks: 1,
        tick: { kind: 'pc', symbol: 'loop', address: 0x0810 }
      })
    ).toThrow(/exactly one/i)
    expect(() =>
      tool.parse({
        mode: 'equal_game_ticks',
        gameTicks: 1,
        tick: { kind: 'pc', address: 0x0810, extra: true }
      })
    ).toThrow()
    expect(() =>
      tool.parse({
        mode: 'equal_game_ticks',
        gameTicks: 1,
        tick: { kind: 'pc', symbol: '   ' }
      })
    ).toThrow(/symbol/i)
    expect(() =>
      tool.parse({
        mode: 'equal_game_ticks',
        gameTicks: 1,
        tick: { kind: 'memoryWrite', address: 0xc100, endAddress: 0xc000 }
      })
    ).toThrow(/endAddress/i)
    expect(() =>
      tool.parse({
        mode: 'equal_game_ticks',
        gameTicks: 1,
        tick: { kind: 'memoryWrite', address: 0xc000, endAddress: 0xd000 }
      })
    ).toThrow(/4096/i)
    expect(() =>
      tool.parse({
        mode: 'equal_game_ticks',
        gameTicks: 1,
        tick: { kind: 'memoryWrite', address: 0xc000, mask: 0x0f }
      })
    ).toThrow(/mask/i)
    expect(() =>
      tool.parse({
        mode: 'equal_game_ticks',
        gameTicks: 1,
        tick: { kind: 'memoryWrite', address: 0xc000, value: 0x100 }
      })
    ).toThrow()
    expect(() =>
      tool.parse({ mode: 'equal_frames', frames: 1, tick: { kind: 'pc', address: 1 } })
    ).toThrow()
  })
})

describe('pal_ntsc_test tool behaviour', () => {
  test('inlines at most the two final frames through __mcpImages', async () => {
    const h = await makeHarness()
    const result = (await h.tool.execute(
      {
        mode: 'equal_frames',
        source: 'auto',
        requireRunningMatch: false,
        frames: 1,
        includeImages: 'all',
        compareMemory: [{ start: 0x0801, end: 0x0802 }]
      },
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
      const h = await makeHarness()
      const result = (await h.tool.execute(
        {
          mode: 'equal_frames',
          source: 'auto',
          requireRunningMatch: false,
          frames: 1,
          includeImages,
          compareMemory: [{ start: 0x0801, end: 0x0802 }]
        },
        h.context
      )) as { __mcpImages: unknown[] }

      expect(result.__mcpImages).toHaveLength(2)
    }

    const h = await makeHarness()
    const none = (await h.tool.execute(
      {
        mode: 'equal_frames',
        source: 'auto',
        requireRunningMatch: false,
        frames: 1,
        includeImages: 'none',
        compareMemory: [{ start: 0x0801, end: 0x0802 }]
      },
      h.context
    )) as { __mcpImages: unknown[] }
    expect(none.__mcpImages).toEqual([])
  })

  test('uses the last build PRG range for default compareMemory', async () => {
    const h = await makeHarness({ prg: makePrg(0x0801, 9000) })

    const result = (await h.tool.execute(
      {
        mode: 'equal_frames',
        source: 'auto',
        requireRunningMatch: false,
        frames: 1,
        includeImages: 'none'
      },
      h.context
    )) as {
      memoryRanges: Array<{ start: number; end: number }>
    }

    expect(h.readPrg).toHaveBeenCalledWith(h.storedPrgPath)
    expect(result.memoryRanges).toEqual([
      { start: 0x0801, end: 0x1800 },
      { start: 0x1801, end: 0x2800 },
      { start: 0x2801, end: 0x2b28 }
    ])
  })

  test('equal_time runs per-standard frame counts and reports mode, requested and timing', async () => {
    const h = await makeHarness()
    const parsed = h.tool.parse({
      mode: 'equal_time',
      durationMs: 200,
      includeImages: 'none'
    })
    const result = (await h.tool.execute(parsed, h.context)) as {
      mode: string
      requested: Record<string, unknown>
      pal: { ok: boolean; frames?: number; elapsedSeconds?: number; cycles?: number }
      ntsc: { ok: boolean; frames?: number; elapsedSeconds?: number; cycles?: number }
      timing: Record<string, unknown>
      build?: { buildId: string }
      sourceResolved?: string
      __mcpImages: unknown[]
    }

    expect(result.mode).toBe('equal_time')
    expect(result.requested).toEqual({ mode: 'equal_time', durationMs: 200 })
    expect(result.pal).toMatchObject({
      ok: true,
      frames: 10,
      elapsedSeconds: 0.199501,
      cycles: 196_560
    })
    expect(result.ntsc).toMatchObject({
      ok: true,
      frames: 12,
      elapsedSeconds: 0.200582,
      cycles: 205_140
    })
    expect(result.timing).toEqual({
      palFrames: 10,
      ntscFrames: 12,
      palSeconds: 0.199501,
      ntscSeconds: 0.200582,
      deltaSeconds: 0.00108,
      palCycles: 196_560,
      ntscCycles: 205_140,
      frameRatio: 0.833333
    })
    expect(result.build?.buildId).toBeDefined()
    expect(result.sourceResolved).toBe('last_build')
    expect(result.__mcpImages).toEqual([])
  })

  test('equal_time reports one standard failure with images and cleans up', async () => {
    const h = await makeHarness({
      sessions: [new FakeSession(), new FakeSession(new Error('ntsc boot failed'))]
    })
    const parsed = h.tool.parse({
      mode: 'equal_time',
      durationMs: 200,
      includeImages: 'first-last'
    })

    const result = (await h.tool.execute(parsed, h.context)) as {
      mode: string
      requested: Record<string, unknown>
      pal: { ok: boolean; frames?: number }
      ntsc: { ok: boolean; frames?: number; error?: string }
      timing: Record<string, unknown>
      __mcpImages: unknown[]
      diff?: unknown
    }

    expect(result.mode).toBe('equal_time')
    expect(result.requested).toEqual({ mode: 'equal_time', durationMs: 200 })
    expect(result.pal.ok).toBe(true)
    expect(result.pal.frames).toBe(10)
    expect(result.ntsc.ok).toBe(false)
    expect(result.ntsc.frames).toBeUndefined()
    expect(result.ntsc.error).toMatch(/ntsc boot failed/)
    expect(result.__mcpImages).toHaveLength(1)
    expect(result.diff).toBeUndefined()
    expect(h.sessions[0].stopCalls).toHaveLength(1)
    expect(h.sessions[1].stopCalls).toHaveLength(1)
  })

  test('returns one image and no diff when one standard fails', async () => {
    const h = await makeHarness({
      sessions: [new FakeSession(), new FakeSession(new Error('ntsc boot failed'))]
    })

    const result = (await h.tool.execute(
      {
        mode: 'equal_frames',
        source: 'auto',
        requireRunningMatch: false,
        frames: 1,
        includeImages: 'first-last',
        compareMemory: [{ start: 0x0801, end: 0x0802 }]
      },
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
    const h = await makeHarness()

    await h.tool.execute(
      {
        mode: 'equal_frames',
        source: 'auto',
        requireRunningMatch: false,
        frames: 1,
        includeImages: 'none',
        compareMemory: [{ start: 0x0801, end: 0x0802 }]
      },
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
    const h = await makeHarness({ machine: 'vic20' })

    await expect(
      h.tool.execute(
        {
          mode: 'equal_frames',
          source: 'auto',
          requireRunningMatch: false,
          frames: 1,
          includeImages: 'none',
          compareMemory: [{ start: 1, end: 1 }]
        },
        h.context
      )
    ).rejects.toThrow(/only supported on C64 and C128/i)
    expect(h.createSession).not.toHaveBeenCalled()
  })

  test('validates the live machine from the primary start options', async () => {
    const h = await makeHarness({ machine: 'c64', liveMachine: 'pet' })

    await expect(
      h.tool.execute(
        {
          mode: 'equal_frames',
          source: 'auto',
          requireRunningMatch: false,
          frames: 1,
          includeImages: 'none',
          compareMemory: [{ start: 1, end: 1 }]
        },
        h.context
      )
    ).rejects.toThrow(/only supported on C64 and C128/i)
    expect(h.createSession).not.toHaveBeenCalled()
  })

  test('requires a successful build before creating a session', async () => {
    const h = await makeHarness({ build: { ok: false, problems: [], artifacts: {} } })

    await expect(
      h.tool.execute(
        {
          mode: 'equal_frames',
          source: 'auto',
          requireRunningMatch: false,
          frames: 1,
          includeImages: 'none'
        },
        h.context
      )
    ).rejects.toThrow(/build/i)
    expect(h.createSession).not.toHaveBeenCalled()
  })

  test('passes the primary run address and monitor-load entry to both sessions', async () => {
    const h = await makeHarness()

    await h.tool.execute(
      {
        mode: 'equal_frames',
        source: 'auto',
        requireRunningMatch: false,
        frames: 1,
        includeImages: 'none',
        compareMemory: [{ start: 0x0801, end: 0x0802 }]
      },
      h.context
    )

    expect(h.sessions.map((session) => session.startOptions[0])).toEqual([
      expect.objectContaining({
        videoStandard: 'pal',
        textMonitor: false,
        headless: true,
        prgPath: h.storedPrgPath,
        runAddress: RUN_ADDRESS,
        breakpointAddr: RUN_ADDRESS
      }),
      expect.objectContaining({
        videoStandard: 'ntsc',
        textMonitor: false,
        headless: true,
        prgPath: h.storedPrgPath,
        runAddress: RUN_ADDRESS,
        breakpointAddr: RUN_ADDRESS
      })
    ])
  })
})

describe('pal_ntsc_test equal_game_ticks tool behaviour', () => {
  test('uses config testing.gameTick when inline tick is omitted and reports mode/result fields', async () => {
    const configTick = { kind: 'pc' as const, symbol: 'loop' }
    const h = await makeHarness({
      sessions: [new SimpleTickSession(2), new SimpleTickSession(2)],
      labels: { loop: RUN_ADDRESS },
      testing: { gameTick: configTick }
    })
    const parsed = h.tool.parse({
      mode: 'equal_game_ticks',
      gameTicks: 2,
      includeImages: 'first-last',
      compareMemory: [{ start: 0x0801, end: 0x0802 }]
    })
    const result = (await h.tool.execute(parsed, h.context)) as {
      mode: string
      requested: Record<string, unknown>
      pal: Record<string, unknown>
      ntsc: Record<string, unknown>
      timing: Record<string, unknown>
      build?: { buildId: string }
      sourceResolved?: string
      diff?: unknown
      __mcpImages: Array<{ data: string; mimeType: string }>
    }

    expect(result.mode).toBe('equal_game_ticks')
    expect(result.requested).toEqual({
      mode: 'equal_game_ticks',
      gameTicks: 2,
      maxFrames: 1200,
      tick: configTick
    })
    expect(result.pal).toMatchObject({
      standard: 'PAL',
      ok: true,
      gameTicks: 2,
      frames: 1,
      elapsedSeconds: 0.01995,
      cycles: 19_656,
      measurementMethod: 'checkpoint-pc'
    })
    expect(result.ntsc).toMatchObject({
      standard: 'NTSC',
      ok: true,
      gameTicks: 2,
      frames: 1,
      elapsedSeconds: 0.016715,
      cycles: 17_095,
      measurementMethod: 'checkpoint-pc'
    })
    expect(result.pal.gameTicksPerSecond).toBe(
      Math.round((2 / 0.01995 + Number.EPSILON) * 1_000_000) / 1_000_000
    )
    expect(result.ntsc.gameTicksPerSecond).toBe(
      Math.round((2 / 0.016715 + Number.EPSILON) * 1_000_000) / 1_000_000
    )
    expect(result.timing).toEqual({
      palFrames: 1,
      ntscFrames: 1,
      palSeconds: 0.01995,
      ntscSeconds: 0.016715,
      deltaSeconds: 0.003235,
      palCycles: 19_656,
      ntscCycles: 17_095,
      frameRatio: 1
    })
    expect(result.build?.buildId).toBeDefined()
    expect(result.sourceResolved).toBe('last_build')
    expect(result.diff).toBeDefined()
    expect(result.__mcpImages).toHaveLength(2)
    expect(result.pal.screenshot).toBeUndefined()
    expect(result.ntsc.screenshot).toBeUndefined()
    expect(result.pal.memory).toEqual({ '$0801-$0802': '4242' })
    expect(() => JSON.stringify(result)).not.toThrow()

    const pal = h.sessions[0] as SimpleTickSession
    expect(
      pal.created.some(
        (entry) =>
          entry.options.operation === 0x04 &&
          entry.options.start === RUN_ADDRESS &&
          entry.options.end === RUN_ADDRESS
      )
    ).toBe(true)
    expect(pal.removedCheckpoints).toEqual(expect.arrayContaining([900, 100, 101]))
    expect(pal.stopCalls).toHaveLength(1)
    expect((h.sessions[1] as SimpleTickSession).stopCalls).toHaveLength(1)
  })

  test('inline tick overrides configured testing.gameTick for both sessions', async () => {
    const configTick = { kind: 'pc' as const, address: 0x0810 }
    const inlineTick = { kind: 'pc' as const, address: 0x0820 }
    const h = await makeHarness({
      sessions: [new SimpleTickSession(1), new SimpleTickSession(1)],
      labels: { loop: RUN_ADDRESS },
      testing: { gameTick: configTick }
    })
    const parsed = h.tool.parse({
      mode: 'equal_game_ticks',
      gameTicks: 1,
      includeImages: 'none',
      tick: inlineTick
    })
    const result = (await h.tool.execute(parsed, h.context)) as {
      requested: Record<string, unknown>
      pal: { ok: boolean }
      ntsc: { ok: boolean }
    }

    expect(result.requested.tick).toEqual(inlineTick)
    expect(result.pal.ok).toBe(true)
    expect(result.ntsc.ok).toBe(true)
    for (const session of h.sessions) {
      const tick = (session as SimpleTickSession).created.find(
        (entry) =>
          entry.options.operation === 0x04 &&
          !(entry.options.start === 0x0000 && entry.options.end === 0xffff)
      )
      expect(tick?.options).toMatchObject({ start: 0x0820, end: 0x0820 })
    }
  })

  test('preserves the synthetic $0000 breakpoint path when no resolved entry address exists', async () => {
    const sessions = [new SimpleTickSession(1), new SimpleTickSession(1)]
    const h = await makeHarness({
      sessions,
      labels: {},
      omitEntryAddress: true
    })
    const parsed = h.tool.parse({
      mode: 'equal_game_ticks',
      gameTicks: 1,
      includeImages: 'none',
      source: 'last_build',
      tick: { kind: 'pc', address: RUN_ADDRESS }
    })
    const result = (await h.tool.execute(parsed, h.context)) as {
      pal: { ok: boolean }
      ntsc: { ok: boolean }
    }
    expect(result.pal.ok).toBe(true)
    expect(result.ntsc.ok).toBe(true)
    for (const session of sessions) {
      const start = session.startOptions[0]
      expect(start?.runAddress).toBeUndefined()
      expect(start?.breakpointAddr).toBe(0x0000)
    }
  })

  test('errors before creating sessions when neither inline tick nor config testing.gameTick exists', async () => {
    const h = await makeHarness({
      sessions: [new SimpleTickSession(1), new SimpleTickSession(1)]
    })
    const parsed = h.tool.parse({
      mode: 'equal_game_ticks',
      gameTicks: 1,
      includeImages: 'none'
    })

    await expect(h.tool.execute(parsed, h.context)).rejects.toThrow(
      /tick contract|testing\.gameTick/i
    )
    expect(h.createSession).not.toHaveBeenCalled()
  })

  test('resolves pc symbols from the selected build labels and reports missing labels per standard', async () => {
    const h = await makeHarness({
      sessions: [new SimpleTickSession(1), new SimpleTickSession(1)],
      labels: { loop: RUN_ADDRESS }
    })
    const parsed = h.tool.parse({
      mode: 'equal_game_ticks',
      gameTicks: 1,
      includeImages: 'none',
      tick: { kind: 'pc', symbol: 'loop' }
    })
    const result = (await h.tool.execute(parsed, h.context)) as {
      pal: { ok: boolean; error?: string }
      ntsc: { ok: boolean; error?: string }
    }
    expect(result.pal.ok).toBe(true)
    expect(result.ntsc.ok).toBe(true)

    const missing = await makeHarness({
      sessions: [new SimpleTickSession(1), new SimpleTickSession(1)],
      labels: {}
    })
    const missingParsed = missing.tool.parse({
      mode: 'equal_game_ticks',
      gameTicks: 1,
      includeImages: 'none',
      tick: { kind: 'pc', symbol: 'loop' }
    })
    const missingResult = (await missing.tool.execute(missingParsed, missing.context)) as {
      pal: { ok: boolean; error?: string }
      ntsc: { ok: boolean; error?: string }
      __mcpImages: unknown[]
    }
    expect(missingResult.pal.ok).toBe(false)
    expect(missingResult.pal.error).toMatch(/PAL.*no labels/i)
    expect(missingResult.ntsc.ok).toBe(false)
    expect(missingResult.ntsc.error).toMatch(/NTSC.*no labels/i)
    expect(missingResult.__mcpImages).toEqual([])
    expect(missing.createSession).not.toHaveBeenCalled()
  })

  test('carries build identity, source and warnings without touching the primary session', async () => {
    const h = await makeHarness({
      sessions: [new SimpleTickSession(1), new SimpleTickSession(1)]
    })
    const parsed = h.tool.parse({
      mode: 'equal_game_ticks',
      gameTicks: 1,
      includeImages: 'none',
      tick: { kind: 'pc', address: RUN_ADDRESS }
    })
    const result = (await h.tool.execute(parsed, h.context)) as {
      build?: { buildId: string }
      sourceResolved?: string
      warnings: string[]
    }

    expect(result.build?.buildId).toBeDefined()
    expect(result.sourceResolved).toBe('last_build')
    expect(result.warnings.join(' ')).toMatch(/derived/i)
    expect(h.vice.start).not.toHaveBeenCalled()
    expect(h.vice.stop).not.toHaveBeenCalled()
    expect(h.vice.run).not.toHaveBeenCalled()
    expect(h.vice.registers).not.toHaveBeenCalled()
    expect(h.vice.setCheckpoint).not.toHaveBeenCalled()
    expect(h.vice.waitForStop).not.toHaveBeenCalled()
  })
})
