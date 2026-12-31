// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PNG } from 'pngjs'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { computeBuildIdentity } from '../../core/main/build/identity'
import { ArtifactStore } from '../../core/main/vice/artifacts'
import { storeBuild } from '../../core/main/vice/buildStore'
import type { CheckpointOptions, ViceRegisterMap } from '../../core/main/vice/client'
import { spriteSampleLines, type SpriteConflictSession } from '../../core/main/vice/spriteConflicts'
import type { StopInfo, ViceSessionStartOptions } from '../../core/main/vice/session'
import type { BuildIdentity, BuildResult, MachineId } from '../../core/shared/types'
import type { McpSession } from '../session'
import { spriteConflictTool } from './spriteConflicts'
import type { McpToolContext } from './types'

const tempRoots: string[] = []
afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const SOLID = Buffer.alloc(63, 0xff)

function makePrg(): Buffer {
  return Buffer.from([0x01, 0x08, 0xee, 0x00, 0xc0, 0x4c, 0x10, 0x08])
}

function stopsFor(
  frames: number,
  step: number,
  align = false
): Array<{ line: number; cycle: number; pc: number }> {
  const lines = spriteSampleLines(312, step)
  const stops: Array<{ line: number; cycle: number; pc: number }> = []
  if (align) stops.push({ line: 1, cycle: 0, pc: 0x0810 })
  for (let frame = 0; frame < frames; frame += 1) {
    if (lines.length === 1 && frame > 0) stops.push({ line: 1, cycle: 0, pc: 0x0810 })
    for (const line of lines) stops.push({ line, cycle: 0, pc: 0x0810 })
  }
  return stops
}

class ToolSession implements SpriteConflictSession {
  readonly startOptions: ViceSessionStartOptions[] = []
  readonly created: Array<{ id: number; options: CheckpointOptions }> = []
  readonly removed: number[] = []
  readonly conditions: Array<{ checkpoint: number; expression: string }> = []
  readonly readMemoryCalls: Array<{ start: number; end: number; io: boolean }> = []
  readonly readMemoryBankCalls: Array<{ bank: string; start: number; end: number }> = []
  state = 'idle'
  runningBuild?: BuildIdentity
  lastOptions?: ViceSessionStartOptions
  checkpoint?: number
  pauseCalls = 0
  stopCalls = 0
  private stops: Array<{ line: number; cycle: number; pc: number }>
  private stopIndex = 0
  private nextId = 100
  private pending?: { resolve: (stop: StopInfo) => void; reject: (error: Error) => void }
  private entryCheckpoint?: number
  private entryAddress = 0x0810
  private entryHit = false

  constructor(
    options: {
      stops?: Array<{ line: number; cycle: number; pc: number }>
      state?: string
      runningBuild?: BuildIdentity
    } = {}
  ) {
    this.stops = options.stops ?? [{ line: 0, cycle: 0, pc: 0x0810 }]
    this.state = options.state ?? 'idle'
    this.runningBuild = options.runningBuild
  }

  get live(): boolean {
    return this.state === 'running' || this.state === 'stopped'
  }

  async start(options: ViceSessionStartOptions): Promise<void> {
    this.startOptions.push({ ...options })
    this.lastOptions = { ...options }
    if (options.breakpointAddr !== undefined) {
      this.entryCheckpoint = 99
      this.checkpoint = 99
      this.entryAddress = options.breakpointAddr
      this.entryHit = false
      this.state = 'stopped'
    } else {
      this.state = 'running'
    }
  }

  async stop(): Promise<void> {
    this.stopCalls += 1
    this.state = 'idle'
    this.pending = undefined
  }

  async pause(): Promise<void> {
    this.pauseCalls += 1
    this.state = 'stopped'
  }

  async registers(): Promise<ViceRegisterMap> {
    return { PC: 0x0810, LIN: 0, CYC: 0 }
  }

  async readMemory(start: number, end: number, io = false): Promise<number[]> {
    this.readMemoryCalls.push({ start, end, io })
    if (start === 0xd000 && end === 0xd01d) {
      const bytes = new Array<number>(0x1e).fill(0)
      bytes[0x11] = 0x1b
      bytes[0x15] = 0x03
      bytes[0x18] = 0x15
      bytes[0] = 100
      bytes[1] = 100
      bytes[2] = 110
      bytes[3] = 100
      return bytes
    }
    if (start === 0xdd00 && end === 0xdd02) return [0x03, 0, 0x3f]
    if (start === 0xd01e && end === 0xd01f) return [0x03, 0x05]
    return new Array<number>(end - start + 1).fill(0)
  }

  async readMemoryBank(bank: string, start: number, end: number): Promise<Buffer | number[]> {
    this.readMemoryBankCalls.push({ bank, start, end })
    if (start === 0x07f8 && end === 0x07ff) return [0x80, 0x81, 0, 0, 0, 0, 0, 0]
    if (start === 0x2000 && end === 0x203e) return Buffer.from(SOLID)
    if (start === 0x2040 && end === 0x207e) return Buffer.from(SOLID)
    return new Array<number>(end - start + 1).fill(0)
  }

  async setCheckpoint(options: CheckpointOptions): Promise<number> {
    const id = this.nextId
    this.nextId += 1
    this.created.push({ id, options })
    return id
  }

  async setCondition(checkpoint: number, expression: string): Promise<void> {
    this.conditions.push({ checkpoint, expression })
  }

  async removeBreakpoint(checkpoint: number): Promise<void> {
    this.removed.push(checkpoint)
    if (checkpoint === this.entryCheckpoint) {
      this.entryCheckpoint = undefined
      this.checkpoint = undefined
    }
  }

  waitForStop(): Promise<StopInfo> {
    if (this.pending) return Promise.reject(new Error('A stop wait is already pending.'))
    return new Promise<StopInfo>((resolve, reject) => {
      this.pending = { resolve, reject }
    })
  }

  run(): Promise<void> {
    if (!this.pending) {
      this.state = 'running'
      return Promise.resolve()
    }
    const pending = this.pending
    this.pending = undefined
    if (this.entryCheckpoint !== undefined && !this.entryHit) {
      this.entryHit = true
      this.state = 'stopped'
      pending.resolve({
        pc: this.entryAddress,
        checkpoint: this.entryCheckpoint,
        registers: { PC: this.entryAddress, LIN: 0, CYC: 0 },
        seq: 0,
        cause: 'checkpoint',
        source: 'entry'
      })
      return Promise.resolve()
    }
    const next = this.stops[this.stopIndex]
    if (!next) {
      pending.reject(new Error('no scripted stop'))
      return Promise.resolve()
    }
    this.stopIndex += 1
    pending.resolve({
      pc: next.pc,
      checkpoint: 100,
      registers: { PC: next.pc, LIN: next.line, CYC: next.cycle },
      seq: 0,
      cause: 'checkpoint',
      source: 'target-checkpoint'
    })
    return Promise.resolve()
  }

  latchReads(): number {
    return this.readMemoryCalls.filter((call) => call.start <= 0xd01f && call.end >= 0xd01e).length
  }
}

interface HarnessOptions {
  machine?: MachineId
  videoStandard?: 'PAL' | 'NTSC'
  primary?: boolean
  buildPresent?: boolean
  stops?: Array<{ line: number; cycle: number; pc: number }>
  secondBuild?: boolean
  noStore?: boolean
}

interface Harness {
  tool: ReturnType<typeof spriteConflictTool>
  context: McpToolContext
  session: McpSession
  vice: ToolSession
  store: ArtifactStore
  identity: BuildIdentity
  createSession: ReturnType<typeof vi.fn>
  wrappers: ToolSession[]
  invoke: (args: unknown) => Promise<Record<string, unknown>>
}

async function makeHarness(options: HarnessOptions = {}): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), 'cs-sprite-conflicts-tool-'))
  tempRoots.push(root)
  const projectDir = join(root, 'project')
  mkdirSync(join(projectDir, 'build'), { recursive: true })
  const machine = options.machine ?? 'c64'
  const prg = makePrg()
  const labels = { main: 0x0810 }
  const identity = computeBuildIdentity({
    projectDir,
    entryFile: 'main.asm',
    machine,
    toolchain: '64tass',
    prg,
    labels,
    entryAddress: 0x0810,
    createdAt: '2026-01-01T00:00:00.000Z',
    serverVersion: '4.0.0'
  })
  const store = new ArtifactStore({
    projectDir,
    root: join(root, 'artifacts'),
    projectWrite: false
  })
  const stored = await storeBuild(store, identity, prg, labels)
  let secondIdentity: BuildIdentity | undefined
  if (options.secondBuild) {
    const secondPrg = Buffer.from([0x01, 0x08, 0xea, 0xea, 0xea, 0xea])
    secondIdentity = computeBuildIdentity({
      projectDir,
      entryFile: 'other.asm',
      machine,
      toolchain: '64tass',
      prg: secondPrg,
      labels,
      entryAddress: 0x0810,
      createdAt: '2026-01-02T00:00:00.000Z',
      serverVersion: '4.0.0'
    })
    await storeBuild(store, secondIdentity, secondPrg, labels)
  }
  const vice = new ToolSession({
    stops: options.stops,
    ...(options.primary ? { state: 'running', runningBuild: identity } : {})
  })
  const buildResult: BuildResult | undefined =
    options.buildPresent === false && secondIdentity === undefined
      ? undefined
      : {
          ok: true,
          problems: [],
          artifacts: {
            prg: stored.prgPath,
            labels,
            build: options.secondBuild ? secondIdentity! : identity
          }
        }
  const config = {
    schemaVersion: 1 as const,
    name: 'demo',
    machine,
    toolchain: '64tass' as const
  }
  const session = {
    vice,
    config,
    artifacts: options.noStore ? undefined : store,
    lastBuild: buildResult,
    videoStandard: options.videoStandard ?? 'PAL',
    control: { videoStandard: options.videoStandard ?? 'PAL', machine },
    allows: () => true
  } as unknown as McpSession
  const wrappers: ToolSession[] = []
  const createSession = vi.fn(() => {
    const wrapper = new ToolSession({
      stops: options.stops ?? [{ line: 0, cycle: 0, pc: 0x0810 }]
    })
    wrappers.push(wrapper)
    return wrapper
  })
  const tool = spriteConflictTool({ createSession })
  const context: McpToolContext = {
    session,
    signal: new AbortController().signal,
    tools: new Map()
  }
  const invoke = async (args: unknown): Promise<Record<string, unknown>> =>
    (await tool.execute(tool.parse(args), context)) as Record<string, unknown>
  return {
    tool,
    context,
    session,
    vice,
    store,
    identity,
    createSession,
    wrappers,
    invoke
  }
}

describe('sprite_conflicts tool metadata and schema', () => {
  test('is an emulator-control tool with a terse description and strict JSON schema', () => {
    const tool = spriteConflictTool()
    expect(tool.name).toBe('sprite_conflicts')
    expect(tool.permission).toBe('emulator-control')
    expect(tool.description.length).toBeGreaterThan(0)
    expect(tool.description.length).toBeLessThanOrEqual(200)
    expect(tool.parameters).toMatchObject({
      type: 'object',
      properties: {
        frames: { type: 'integer', minimum: 1, maximum: 600, default: 60 },
        sampleEveryLines: { type: 'integer', minimum: 1, maximum: 312, default: 16 },
        sprites: {
          type: 'array',
          items: { type: 'integer', minimum: 0, maximum: 7 },
          minItems: 1,
          maxItems: 8,
          uniqueItems: true
        },
        includeCollisions: { type: 'boolean', default: false },
        resolvePixels: { type: 'boolean', default: true },
        includeImage: { type: 'boolean', default: false },
        includeReport: { type: 'boolean', default: false },
        target: { type: 'string', enum: ['primary', 'isolated'], default: 'primary' },
        resume: { type: 'boolean', default: false }
      },
      required: [],
      additionalProperties: false
    })
  })

  test('parses defaults and all options and rejects invalid values', () => {
    const tool = spriteConflictTool()
    expect(tool.parse({})).toEqual({
      frames: 60,
      sampleEveryLines: 16,
      includeCollisions: false,
      resolvePixels: true,
      includeImage: false,
      includeReport: false,
      target: 'primary',
      resume: false
    })
    expect(
      tool.parse({
        frames: 600,
        sampleEveryLines: 1,
        sprites: [7, 0, 2],
        includeCollisions: true,
        resolvePixels: false,
        includeImage: true,
        includeReport: true,
        target: 'isolated'
      })
    ).toMatchObject({
      frames: 600,
      sampleEveryLines: 1,
      sprites: [0, 2, 7],
      includeCollisions: true,
      resolvePixels: false,
      includeImage: true,
      includeReport: true,
      target: 'isolated',
      resume: false
    })
    expect(tool.parse({ target: 'primary', resume: true })).toMatchObject({
      target: 'primary',
      resume: true
    })
    for (const frames of [0, 601, 1.5]) expect(() => tool.parse({ frames })).toThrow()
    for (const sampleEveryLines of [0, 313, 1.5])
      expect(() => tool.parse({ sampleEveryLines })).toThrow()
    for (const sprites of [[], [0, 0], [-1], [8], [1.5], 'all'])
      expect(() => tool.parse({ sprites })).toThrow()
    expect(() => tool.parse({ includeCollisions: 'yes' })).toThrow()
    expect(() => tool.parse({ resolvePixels: 1 })).toThrow()
    expect(() => tool.parse({ target: 'other' })).toThrow()
    expect(() => tool.parse({ target: 'isolated', resume: true })).toThrow(/resume.*primary/i)
    expect(() => tool.parse({ unknown: true })).toThrow()
  })
})

describe('sprite_conflicts tool execution', () => {
  test('returns supported:false for unsupported machines without touching the emulator or build', async () => {
    const h = await makeHarness({ machine: 'vic20', buildPresent: false })
    const result = await h.invoke({ target: 'isolated' })
    expect(result).toEqual({
      supported: false,
      machine: 'vic20',
      reason: expect.stringMatching(/C64 and C128/i)
    })
    expect(h.createSession).not.toHaveBeenCalled()
    expect(h.vice.startOptions).toEqual([])
    for (const machine of ['pet', 'plus4'] as const) {
      const other = await makeHarness({ machine, buildPresent: false })
      expect(await other.invoke({ target: 'isolated' })).toMatchObject({
        supported: false,
        machine
      })
    }
  })

  test('returns the full isolated result, honors sprite selection, and cleans up side-effect-free', async () => {
    const h = await makeHarness({
      stops: stopsFor(1, 16, true)
    })
    const result = await h.invoke({
      target: 'isolated',
      frames: 1,
      sampleEveryLines: 16,
      sprites: [0, 1]
    })
    expect(result).toMatchObject({
      build: h.identity,
      serverVersion: '4.0.0',
      machine: 'c64',
      frames: 1,
      resolution: {
        sampleEveryLines: 16,
        linesPerFrame: 312,
        samplesPerFrame: 20,
        samplesRequested: 20,
        samplesCollected: 20,
        missedStops: 0,
        duplicateStops: 0,
        complete: true,
        overlapMode: 'pixels'
      }
    })
    expect((result.sprites as unknown[]).length).toBe(2)
    expect((result.sprites as Array<{ index: number }>).map((sprite) => sprite.index)).toEqual([
      0, 1
    ])
    expect(Array.isArray(result.conflicts)).toBe(true)
    expect(result.totals).toMatchObject({ samples: 20 })
    expect(Array.isArray(result.multiplexers)).toBe(true)
    expect(result.collisions).toBeUndefined()
    expect(result.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/sampled/i)]))
    expect(result).not.toHaveProperty('png')
    expect(result).not.toHaveProperty('renderInfo')
    expect(result).not.toHaveProperty('__mcpImages')
    expect(h.wrappers).toHaveLength(1)
    expect(h.wrappers[0].state).toBe('idle')
    expect(h.wrappers[0].stopCalls).toBe(1)
    expect(h.wrappers[0].removed).toEqual([99, 100])
    expect(h.wrappers[0].latchReads()).toBe(0)
    expect(h.wrappers[0].startOptions[0]).toMatchObject({
      machine: 'c64',
      headless: true,
      textMonitor: false,
      videoStandard: 'pal',
      build: h.identity,
      runAddress: 0x0810
    })
  })

  test('reads collision latches only with includeCollisions and emits the warning', async () => {
    const h = await makeHarness({ stops: stopsFor(1, 16, true) })
    const result = await h.invoke({
      target: 'isolated',
      frames: 1,
      sampleEveryLines: 16,
      includeCollisions: true
    })
    expect(result.collisions).toMatchObject({
      latchReads: 20,
      spriteSpriteRaw: 0x03,
      spriteBackgroundRaw: 0x05
    })
    expect((result.warnings as string[]).join(' ')).toMatch(/read-to-clear|consume latches/i)
    expect(h.wrappers[0].latchReads()).toBe(20)
  })

  test('writes a deterministic confined PNG report with stable sha256', async () => {
    const args = {
      target: 'isolated',
      frames: 1,
      sampleEveryLines: 16,
      includeReport: true
    }
    const h = await makeHarness({ stops: stopsFor(1, 16, true) })
    const first = await h.invoke(args)
    const image = first.image as { path: string; width: number; height: number; sha256: string }
    expect(image.width).toBeGreaterThan(320)
    expect(image.height).toBeGreaterThan(200)
    expect(image.path.startsWith(join(h.store.root, 'reports'))).toBe(true)
    expect(image.path).not.toContain('..')
    expect(existsSync(image.path)).toBe(true)
    const bytes = readFileSync(image.path)
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(image.sha256)
    const decoded = PNG.sync.read(bytes)
    expect([decoded.width, decoded.height]).toEqual([image.width, image.height])
    expect(first).not.toHaveProperty('png')
    expect(first).not.toHaveProperty('renderInfo')
    expect(first.__mcpImages).toBeUndefined()

    const second = await h.invoke(args)
    expect(second.image).toEqual(image)
    expect(await h.store.list('reports')).toHaveLength(1)
    expect(h.wrappers.every((wrapper) => wrapper.stopCalls === 1)).toBe(true)
  })

  test('inlines at most one PNG without writing a report and reuses the same rendering', async () => {
    const h = await makeHarness({ stops: stopsFor(1, 16, true) })
    const inlineOnly = await h.invoke({
      target: 'isolated',
      frames: 1,
      sampleEveryLines: 16,
      includeImage: true
    })
    const images = inlineOnly.__mcpImages as Array<{ data: string; mimeType: string }>
    expect(images).toHaveLength(1)
    expect(images.length).toBeLessThanOrEqual(2)
    expect(images[0]?.mimeType).toBe('image/png')
    expect(inlineOnly.imagesOmitted).toBe(false)
    expect(inlineOnly.image).toBeUndefined()
    expect(await h.store.list('reports')).toHaveLength(0)
    const inlineBytes = Buffer.from(images[0]!.data, 'base64')
    expect(PNG.sync.read(inlineBytes).width).toBeGreaterThan(320)

    const both = await h.invoke({
      target: 'isolated',
      frames: 1,
      sampleEveryLines: 16,
      includeImage: true,
      includeReport: true
    })
    const reportImage = both.image as { sha256: string; path: string }
    expect(createHash('sha256').update(inlineBytes).digest('hex')).toBe(reportImage.sha256)
    expect((both.__mcpImages as unknown[]).length).toBe(1)
    expect(both.imagesOmitted).toBe(false)
  })

  test('leaves primary stopped by default, honors resume, and never resumes when report writing fails', async () => {
    const defaultHarness = await makeHarness({ primary: true, stops: stopsFor(1, 16) })
    await defaultHarness.invoke({
      target: 'primary',
      frames: 1,
      sampleEveryLines: 16
    })
    expect(defaultHarness.vice.state).toBe('stopped')
    expect(defaultHarness.vice.removed).toEqual([100])
    expect(defaultHarness.createSession).not.toHaveBeenCalled()

    const resumed = await makeHarness({ primary: true, stops: stopsFor(1, 16) })
    await resumed.invoke({
      target: 'primary',
      frames: 1,
      sampleEveryLines: 16,
      resume: true
    })
    expect(resumed.vice.state).toBe('running')

    const failing = await makeHarness({ primary: true, stops: stopsFor(1, 16) })
    vi.spyOn(failing.store, 'write').mockRejectedValueOnce(new Error('disk full writing report'))
    await expect(
      failing.invoke({
        target: 'primary',
        frames: 1,
        sampleEveryLines: 16,
        includeReport: true,
        resume: true
      })
    ).rejects.toThrow(/disk full writing report/)
    expect(failing.vice.state).toBe('stopped')
    expect(failing.vice.removed).toEqual([100])
  })

  test('reports actionable target/store errors and mismatch warnings', async () => {
    const noPrimary = await makeHarness({ primary: false })
    await expect(
      noPrimary.invoke({ target: 'primary', frames: 1, sampleEveryLines: 312 })
    ).rejects.toThrow(/live primary|verified running build/i)
    expect(noPrimary.createSession).not.toHaveBeenCalled()

    const noBuild = await makeHarness({ buildPresent: false })
    await expect(
      noBuild.invoke({ target: 'isolated', frames: 1, sampleEveryLines: 312 })
    ).rejects.toThrow(/verified build/i)

    const noStore = await makeHarness({ noStore: true })
    await expect(
      noStore.invoke({ target: 'isolated', frames: 1, sampleEveryLines: 312 })
    ).rejects.toThrow(/artifact store/i)

    const mismatch = await makeHarness({
      primary: true,
      secondBuild: true,
      stops: stopsFor(1, 16, true)
    })
    const result = await mismatch.invoke({
      target: 'isolated',
      frames: 1,
      sampleEveryLines: 16
    })
    expect(result.warnings).toEqual(
      expect.arrayContaining([expect.stringMatching(/differs from the last build/i)])
    )
  })
})
