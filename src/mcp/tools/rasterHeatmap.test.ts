// SPDX-License-Identifier: GPL-3.0-or-later
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { PNG } from 'pngjs'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { computeBuildIdentity } from '../../core/main/build/identity'
import { ArtifactStore } from '../../core/main/vice/artifacts'
import { storeBuild } from '../../core/main/vice/buildStore'
import type { CheckpointOptions, ViceRegisterMap } from '../../core/main/vice/client'
import type {
  RasterHeatmapControl,
  RasterHeatmapResult,
  RasterHeatmapSession
} from '../../core/main/vice/rasterHeatmap'
import type { StopInfo, ViceSessionStartOptions } from '../../core/main/vice/session'
import type { BuildIdentity, BuildResult, MachineId } from '../../core/shared/types'
import type { McpSession } from '../session'
import { rasterHeatmapTool } from './rasterHeatmap'
import type { McpToolContext } from './types'

const tempRoots: string[] = []
afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function makePrg(): Buffer {
  const prg = Buffer.alloc(0x102, 0xea)
  prg[0] = 0x01
  prg[1] = 0x08
  prg[2] = 0xee
  prg[3] = 0x00
  prg[4] = 0xc0
  return prg
}

class ToolSession implements RasterHeatmapSession {
  readonly startOptions: ViceSessionStartOptions[] = []
  readonly created: Array<{ id: number; options: CheckpointOptions }> = []
  readonly removed: number[] = []
  readonly conditions: Array<{ checkpoint: number; expression: string }> = []
  readonly textCommands: string[] = []
  state = 'idle'
  live = false
  runningBuild?: BuildIdentity
  lastOptions?: ViceSessionStartOptions
  checkpoint?: number
  textAvailable = false
  pauseCalls = 0
  stopCalls = 0
  hangRun = false
  onRun?: () => void
  private stops: Array<{ line: number; cycle: number; pc: number }>
  private stopIndex = 0
  private nextId = 100
  private pending?: { resolve: (stop: StopInfo) => void; reject: (error: Error) => void }
  private registersState: ViceRegisterMap = {
    PC: 0x0810,
    A: 0,
    X: 0,
    Y: 0,
    SP: 0xff,
    LIN: 0,
    CYC: 0
  }

  constructor(
    options: {
      stops?: Array<{ line: number; cycle: number; pc: number }>
      state?: string
      runningBuild?: BuildIdentity
      live?: boolean
      hangRun?: boolean
      onRun?: () => void
    } = {}
  ) {
    this.stops = options.stops ?? []
    this.hangRun = options.hangRun ?? false
    this.onRun = options.onRun
    this.state = options.state ?? 'idle'
    this.live = options.live ?? (this.state === 'running' || this.state === 'stopped')
    this.runningBuild = options.runningBuild
  }

  async start(options: ViceSessionStartOptions): Promise<void> {
    this.startOptions.push({ ...options })
    this.state = 'running'
    this.live = true
    this.lastOptions = { ...options }
  }

  async stop(): Promise<void> {
    this.stopCalls += 1
    this.state = 'idle'
    this.live = false
    this.pending = undefined
  }

  async pause(): Promise<void> {
    this.pauseCalls += 1
    this.state = 'stopped'
  }

  async registers(): Promise<ViceRegisterMap> {
    return { ...this.registersState }
  }

  async readMemory(start: number, end: number): Promise<number[]> {
    const bytes = new Array<number>(0x1e).fill(0)
    bytes[0x11] = 0x1b
    return Array.from({ length: end - start + 1 }, (_, index) => bytes[start - 0xd000 + index] ?? 0)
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
  }

  waitForStop(): Promise<StopInfo> {
    if (this.pending) return Promise.reject(new Error('A stop wait is already pending.'))
    return new Promise<StopInfo>((resolve, reject) => {
      this.pending = { resolve, reject }
    })
  }

  run(): Promise<void> {
    this.onRun?.()
    if (this.hangRun) return new Promise<void>(() => undefined)
    if (!this.pending) {
      this.state = 'running'
      return Promise.resolve()
    }
    const pending = this.pending
    this.pending = undefined
    const next = this.stops[this.stopIndex]
    if (!next) {
      pending.reject(new Error('no scripted stop'))
      return Promise.resolve()
    }
    this.stopIndex += 1
    this.registersState = {
      PC: next.pc,
      A: 0,
      X: 0,
      Y: 0,
      SP: 0xff,
      LIN: next.line,
      CYC: next.cycle
    }
    pending.resolve({
      pc: next.pc,
      checkpoint: 100,
      registers: { ...this.registersState },
      seq: 0,
      cause: 'checkpoint',
      source: 'target-checkpoint'
    })
    return Promise.resolve()
  }

  async textCommand(): Promise<string> {
    this.textCommands.push('called')
    throw new Error('ERROR -- unknown command chis')
  }
}

interface HarnessOptions {
  machine?: MachineId
  videoStandard?: 'PAL' | 'NTSC'
  labels?: Record<string, number>
  primary?: boolean
  buildPresent?: boolean
  runningBuild?: BuildIdentity
  stops?: Array<{ line: number; cycle: number; pc: number }>
  secondBuild?: boolean
  primaryStops?: Array<{ line: number; cycle: number; pc: number }>
  allowEmulatorWrite?: boolean
  hangRun?: boolean
  onRun?: () => void
  runImpl?: typeof import('../../core/main/vice/rasterHeatmap').runRasterHeatmap
}

interface Harness {
  tool: ReturnType<typeof rasterHeatmapTool>
  context: McpToolContext
  session: McpSession
  vice: ToolSession
  store: ArtifactStore
  identity: BuildIdentity
  secondIdentity?: BuildIdentity
  control: { frameCalls: Array<{ count: number; align: boolean; resume: boolean }> }
  createSession: ReturnType<typeof vi.fn>
  wrappers: ToolSession[]
  projectDir: string
  invoke: (args: unknown) => Promise<Record<string, unknown>>
}

async function makeHarness(options: HarnessOptions = {}): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), 'cs-raster-heatmap-tool-'))
  tempRoots.push(root)
  const projectDir = join(root, 'project')
  mkdirSync(join(projectDir, 'build'), { recursive: true })
  const machine = options.machine ?? 'c64'
  const prg = makePrg()
  const labels = options.labels ?? { main: 0x0810, busy: 0x0820 }
  const identity = computeBuildIdentity({
    projectDir,
    entryFile: 'main.asm',
    machine,
    toolchain: '64tass',
    prg,
    labels,
    entryAddress: 0x0810,
    createdAt: '2026-01-01T00:00:00.000Z',
    serverVersion: '4.0.1'
  })
  const store = new ArtifactStore({
    projectDir,
    root: join(root, 'artifacts'),
    projectWrite: false
  })
  const stored = await storeBuild(store, identity, prg, labels)
  let secondIdentity: BuildIdentity | undefined
  if (options.secondBuild) {
    const secondPrg = makePrg()
    secondPrg[2] = 0xea
    secondIdentity = computeBuildIdentity({
      projectDir,
      entryFile: 'other.asm',
      machine,
      toolchain: '64tass',
      prg: secondPrg,
      labels,
      entryAddress: 0x0810,
      createdAt: '2026-01-02T00:00:00.000Z',
      serverVersion: '4.0.1'
    })
    await storeBuild(store, secondIdentity, secondPrg, labels)
  }
  let runningBuild = options.runningBuild
  if (options.primary && runningBuild === undefined) runningBuild = identity
  const vice = new ToolSession({
    stops: options.primaryStops ?? options.stops,
    ...(options.primary ? { state: 'running', live: true } : {}),
    ...(runningBuild !== undefined ? { runningBuild } : {}),
    ...(options.hangRun !== undefined ? { hangRun: options.hangRun } : {}),
    ...(options.onRun !== undefined ? { onRun: options.onRun } : {})
  })
  const buildResult: BuildResult | undefined =
    options.buildPresent === false
      ? options.secondBuild && secondIdentity
        ? { ok: true, problems: [], artifacts: { build: secondIdentity, labels } }
        : undefined
      : {
          ok: true,
          problems: [],
          artifacts: { prg: stored.prgPath, labels, build: identity }
        }
  const buildForLast =
    options.secondBuild && secondIdentity
      ? { ok: true as const, problems: [], artifacts: { build: secondIdentity, labels } }
      : buildResult
  const config = {
    schemaVersion: 1 as const,
    name: 'demo',
    machine,
    toolchain: '64tass' as const
  }
  const frameCalls: Array<{ count: number; align: boolean; resume: boolean }> = []
  const control = {
    videoStandard: options.videoStandard ?? 'PAL',
    machine,
    frameCalls,
    async frameAdvance(frameOptions: {
      count: number
      align: boolean
      resume: boolean
    }): Promise<{ completed: boolean; framesAdvanced: number }> {
      frameCalls.push({
        count: frameOptions.count,
        align: frameOptions.align,
        resume: frameOptions.resume
      })
      return { completed: true, framesAdvanced: frameOptions.count }
    }
  }
  const session = {
    vice,
    config,
    artifacts: store,
    lastBuild: buildForLast,
    videoStandard: options.videoStandard ?? 'PAL',
    control,
    allows: (permission?: string) =>
      permission === 'emulator-write' ? (options.allowEmulatorWrite ?? true) : true
  } as unknown as McpSession
  const wrappers: ToolSession[] = []
  const createSession = vi.fn(() => {
    const wrapper = new ToolSession({
      stops: options.stops ?? [
        { line: 0, cycle: 0, pc: 0x0810 },
        { line: 8, cycle: 0, pc: 0x0820 },
        { line: 16, cycle: 0, pc: 0x0820 }
      ],
      ...(options.hangRun !== undefined ? { hangRun: options.hangRun } : {}),
      ...(options.onRun !== undefined ? { onRun: options.onRun } : {})
    })
    wrappers.push(wrapper)
    return wrapper
  })
  const tool = rasterHeatmapTool({
    createSession,
    createControl: () => control as unknown as RasterHeatmapControl,
    ...(options.runImpl !== undefined ? { run: options.runImpl } : {})
  })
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
    ...(secondIdentity !== undefined ? { secondIdentity } : {}),
    control,
    createSession,
    wrappers,
    projectDir,
    invoke
  }
}

function writeSnapshotFixture(h: Harness, name: string, videoStandard: 'PAL' | 'NTSC'): string {
  const snapshots = join(h.store.root, 'snapshots')
  mkdirSync(snapshots, { recursive: true })
  const bytes = Buffer.from(`VSF-${name}-${videoStandard}`)
  const vsfPath = join(snapshots, `${name}.vsf`)
  const manifest = {
    schema: 1,
    name,
    file: `${name}.vsf`,
    bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    createdAt: '2026-01-01T00:00:00.000Z',
    viceVersion: '3.9',
    machine: h.identity.machine,
    videoStandard,
    model: 'c64c',
    projectDir: h.projectDir,
    labels: 2,
    build: h.identity,
    loadingMethod: 'hot_reload',
    sidModel: '8580'
  }
  writeFileSync(vsfPath, bytes)
  writeFileSync(join(snapshots, `${name}.json`), `${JSON.stringify(manifest, null, 2)}\n`)
  return vsfPath
}

function snapshotTempDirs(): string[] {
  return readdirSync(tmpdir())
    .filter((entry) => entry.startsWith(`commodore-snapshot-${process.pid}-`))
    .sort()
}

describe('raster_heatmap tool metadata and schema', () => {
  test('is an emulator-control tool with a terse description and strict JSON schema', () => {
    const tool = rasterHeatmapTool()
    expect(tool.name).toBe('raster_heatmap')
    expect(tool.permission).toBe('emulator-control')
    expect(tool.description.length).toBeGreaterThan(0)
    expect(tool.description.length).toBeLessThanOrEqual(200)
    expect(tool.parameters).toMatchObject({
      type: 'object',
      properties: {
        frames: { type: 'integer', minimum: 1, maximum: 60, default: 4 },
        stepLines: { type: 'integer', minimum: 1, maximum: 32, default: 8 },
        lineRange: {
          type: 'object',
          properties: {
            start: { type: 'integer', minimum: 0 },
            end: { type: 'integer', minimum: 0 }
          },
          required: ['start', 'end'],
          additionalProperties: false
        },
        sample: { type: 'string', enum: ['chis', 'pc', 'auto'], default: 'auto' },
        includeImage: { type: 'boolean', default: false },
        includeReport: { type: 'boolean', default: false },
        top: { type: 'integer', minimum: 1, maximum: 50, default: 5 },
        target: { type: 'string', enum: ['primary', 'isolated'], default: 'primary' },
        resume: { type: 'boolean', default: false },
        warmupFrames: { type: 'integer', minimum: 0, maximum: 120, default: 0 },
        snapshot: { type: 'string' },
        source: { type: 'string', enum: ['last_build', 'build_id'] },
        buildId: { type: 'string' },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 300000, default: 120000 }
      },
      required: [],
      additionalProperties: false
    })
  })

  test('parses defaults and all options and rejects invalid or contradictory values', () => {
    const tool = rasterHeatmapTool()
    expect(tool.parse({})).toEqual({
      frames: 4,
      stepLines: 8,
      sample: 'auto',
      includeImage: false,
      includeReport: false,
      top: 5,
      target: 'primary',
      resume: false,
      warmupFrames: 0,
      timeoutMs: 120_000
    })
    expect(
      tool.parse({
        frames: 60,
        stepLines: 1,
        lineRange: { start: 0, end: 311 },
        sample: 'chis',
        includeImage: true,
        includeReport: true,
        top: 50,
        target: 'isolated',
        warmupFrames: 120,
        source: 'last_build',
        timeoutMs: 300_000
      })
    ).toMatchObject({
      frames: 60,
      stepLines: 1,
      lineRange: { start: 0, end: 311 },
      sample: 'chis',
      includeImage: true,
      includeReport: true,
      top: 50,
      target: 'isolated',
      resume: false,
      warmupFrames: 120,
      source: 'last_build',
      timeoutMs: 300_000
    })
    expect(
      tool.parse({
        target: 'isolated',
        snapshot: 'steady',
        buildId: undefined,
        source: undefined
      })
    ).toMatchObject({ target: 'isolated', snapshot: 'steady' })
    expect(tool.parse({ target: 'isolated', source: 'build_id', buildId: 'abc' })).toMatchObject({
      target: 'isolated',
      source: 'build_id',
      buildId: 'abc'
    })
    expect(tool.parse({ target: 'primary', resume: true })).toMatchObject({
      target: 'primary',
      resume: true
    })
    for (const frames of [0, 61, 1.5]) expect(() => tool.parse({ frames })).toThrow()
    for (const stepLines of [0, 33, 1.5]) expect(() => tool.parse({ stepLines })).toThrow()
    for (const top of [0, 51, 1.5]) expect(() => tool.parse({ top })).toThrow()
    for (const warmupFrames of [-1, 121, 1.5]) expect(() => tool.parse({ warmupFrames })).toThrow()
    for (const timeoutMs of [999, 300001, 1.5]) expect(() => tool.parse({ timeoutMs })).toThrow()
    expect(() => tool.parse({ sample: 'other' })).toThrow()
    expect(() => tool.parse({ target: 'other' })).toThrow()
    expect(() => tool.parse({ target: 'isolated', resume: true })).toThrow(/resume.*primary/i)
    expect(() => tool.parse({ unknown: true })).toThrow()
    expect(() => tool.parse({ lineRange: { start: 5, end: 4 } })).toThrow(/start <= end/i)
    expect(() => tool.parse({ lineRange: { start: -1, end: 4 } })).toThrow()
    expect(() => tool.parse({ lineRange: { start: 0, end: 4, extra: 1 } })).toThrow()
    expect(() => tool.parse({ target: 'primary', snapshot: 'snap' })).toThrow(/primary.*snapshot/i)
    expect(() => tool.parse({ target: 'primary', source: 'last_build' })).toThrow(
      /primary.*source/i
    )
    expect(() => tool.parse({ target: 'primary', buildId: 'abc' })).toThrow(/primary.*buildId/i)
    expect(() => tool.parse({ target: 'isolated', source: 'build_id' })).toThrow(/buildId/i)
    expect(() => tool.parse({ target: 'isolated', buildId: 'abc' })).toThrow(/buildId/i)
    expect(() =>
      tool.parse({ target: 'isolated', snapshot: 'snap', source: 'last_build' })
    ).toThrow(/snapshot.*source|cannot be combined/i)
    expect(() => tool.parse({ target: 'isolated', snapshot: 'snap', buildId: 'abc' })).toThrow(
      /snapshot.*buildId|cannot be combined/i
    )
    expect(() => tool.parse({ target: 'isolated', snapshot: 'a\0b' })).toThrow()
    expect(() => tool.parse({ target: 'isolated', snapshot: 'x'.repeat(4097) })).toThrow()
    expect(() => tool.parse({ target: 'isolated', snapshot: '   ' })).toThrow()
  })
})

describe('raster_heatmap tool execution', () => {
  test('returns supported:false for unsupported machines without touching the emulator or build', async () => {
    const h = await makeHarness({ machine: 'vic20', buildPresent: false })
    const result = await h.invoke({ target: 'isolated', sample: 'pc' })
    expect(result).toEqual({
      supported: false,
      machine: 'vic20',
      reason: expect.stringMatching(/C64 and C128/i)
    })
    expect(h.createSession).not.toHaveBeenCalled()
    expect(h.vice.startOptions).toEqual([])
    for (const machine of ['pet', 'plus4'] as const) {
      const other = await makeHarness({ machine, buildPresent: false })
      expect(await other.invoke({ target: 'isolated', sample: 'pc' })).toMatchObject({
        supported: false,
        machine
      })
    }
  })

  test('returns full PC result with exact existing/new fields, measurement, routines and cleanup', async () => {
    const h = await makeHarness()
    const result = await h.invoke({
      target: 'isolated',
      sample: 'pc',
      frames: 1,
      stepLines: 8,
      lineRange: { start: 0, end: 15 },
      top: 5,
      warmupFrames: 0
    })
    expect(result).toMatchObject({
      build: h.identity,
      serverVersion: '4.0.1',
      target: 'isolated',
      method: 'pc',
      requestedSample: 'pc',
      resolutionLines: 8,
      frames: 1,
      lineRange: { start: 0, end: 15 },
      samplesPerLine: 1,
      cycleAccurate: false,
      cycleAccurateReason: 'sampled-instruction-start-not-cycle-exact',
      status: 'completed',
      ok: true,
      warmupFrames: 0,
      samplesRequested: 2,
      samplesCollected: 2,
      attributedCycles: 1008,
      unattributedGapCycles: 0,
      spanningCyclesCarried: 0,
      coveragePercent: 100
    })
    expect(result.measurement).toEqual({
      method: 'pc',
      timebase: 'vic-raster-geometry',
      granularity: 'stop-pc',
      instructionStartTimestamps: false,
      maxInstructionSpanCycles: 7,
      attribution: 'stop-pc',
      rangeLimitedSymbols: true,
      spanningCyclesCarried: 0
    })
    expect(result.lines).toHaveLength(2)
    expect(result.peak).toEqual({
      line: 0,
      cyclesMeasured: 504,
      samples: 1,
      utilizationPercent: 100
    })
    expect(result.averageUtilizationPercent).toBe(100)
    expect(result.coverage).toMatchObject({
      expectedIntervals: 2,
      measuredIntervals: 2,
      ratio: 1,
      complete: true,
      cycleAccurate: false
    })
    expect(result.routines).toEqual([
      {
        symbol: 'main',
        address: 0x0810,
        addressHex: '$0810',
        endAddress: 0x081f,
        endAddressHex: '$081f',
        samples: 1,
        selfCycles: 504,
        selfPercent: 50,
        inclusiveCycles: null,
        inclusivePercent: null
      },
      {
        symbol: 'busy',
        address: 0x0820,
        addressHex: '$0820',
        endAddress: 0x0900,
        endAddressHex: '$0900',
        samples: 1,
        selfCycles: 504,
        selfPercent: 50,
        inclusiveCycles: null,
        inclusivePercent: null
      }
    ])
    for (const row of result.lines as Array<Record<string, unknown>>) {
      expect(row).toHaveProperty('cyclesMeasured')
      expect(row).toHaveProperty('samples')
      expect(row).toHaveProperty('topSymbols')
      expect(row).toHaveProperty('badline')
      expect(row).toHaveProperty('spriteDmaEstimate')
    }
    expect(result.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/PC sampling/i)]))
    expect(() => JSON.stringify(result)).not.toThrow()
    expect(result).not.toHaveProperty('png')
    expect(result).not.toHaveProperty('renderInfo')
    expect(result).not.toHaveProperty('__mcpImages')
    expect(h.wrappers).toHaveLength(1)
    expect(h.wrappers[0].state).toBe('idle')
    expect(h.wrappers[0].stopCalls).toBe(1)
    expect(h.wrappers[0].removed).toEqual([100])
  })

  test('writes a deterministic standalone PNG report with exact renderInfo hash and no manifest', async () => {
    const h = await makeHarness()
    const args = {
      target: 'isolated',
      sample: 'pc',
      frames: 1,
      stepLines: 8,
      lineRange: { start: 0, end: 15 },
      includeReport: true
    }
    const first = await h.invoke(args)
    const image = first.image as { path: string; width: number; height: number; sha256: string }
    expect(image.width).toBe(240)
    expect(image.height).toBe(100)
    expect(image.path.startsWith(join(h.store.root, 'reports'))).toBe(true)
    expect(image.path.endsWith('.png')).toBe(true)
    expect(
      image.path.endsWith(`raster-heatmap-${h.identity.buildId.slice(0, 12)}-pc-1f-8s-0-15.png`)
    ).toBe(true)
    expect(existsSync(image.path)).toBe(true)
    const bytes = readFileSync(image.path)
    const digest = createHash('sha256').update(bytes).digest('hex')
    expect(digest).toBe(image.sha256)
    expect(first.renderInfo).toEqual({ width: 240, height: 100, sha256: digest })
    const decoded = PNG.sync.read(bytes)
    expect([decoded.width, decoded.height]).toEqual([240, 100])
    expect(first.__mcpImages).toBeUndefined()
    expect(first.status).toBe('completed')
    expect(first.routines).toEqual(expect.any(Array))

    const second = await h.invoke(args)
    expect(second.image).toEqual(image)
    expect(second.renderInfo).toEqual(first.renderInfo)
    const files = await h.store.list('reports')
    expect(files).toHaveLength(1)
    expect(files.every((file) => file.path.endsWith('.png'))).toBe(true)
    expect(
      readdirSync(join(h.store.root, 'reports')).filter((name) => name.endsWith('.json'))
    ).toEqual([])
    expect(h.wrappers.every((wrapper) => wrapper.stopCalls === 1)).toBe(true)
  })

  test('inlines only one PNG when includeImage is true, respects the 1 MiB cap and preserves renderInfo', async () => {
    const h = await makeHarness()
    const inlineOnly = await h.invoke({
      target: 'isolated',
      sample: 'pc',
      frames: 1,
      stepLines: 8,
      lineRange: { start: 0, end: 15 },
      includeImage: true
    })
    expect(Array.isArray(inlineOnly.__mcpImages)).toBe(true)
    const images = inlineOnly.__mcpImages as Array<{ data: string; mimeType: string }>
    expect(images).toHaveLength(1)
    expect(images[0].mimeType).toBe('image/png')
    expect(inlineOnly.imagesOmitted).toBe(false)
    expect(inlineOnly.image).toBeUndefined()
    expect(await h.store.list('reports')).toHaveLength(0)
    const inlineBytes = Buffer.from(images[0].data, 'base64')
    expect(inform(inlineBytes)).toBeLessThanOrEqual(1024 * 1024)
    expect(inlineOnly.renderInfo).toEqual({
      width: 240,
      height: 100,
      sha256: createHash('sha256').update(inlineBytes).digest('hex')
    })
    const decoded = PNG.sync.read(inlineBytes)
    expect([decoded.width, decoded.height]).toEqual([240, 100])

    const both = await h.invoke({
      target: 'isolated',
      sample: 'pc',
      frames: 1,
      stepLines: 8,
      lineRange: { start: 0, end: 15 },
      includeImage: true,
      includeReport: true
    })
    const reportImage = both.image as { sha256: string; path: string }
    expect(createHash('sha256').update(inlineBytes).digest('hex')).toBe(reportImage.sha256)
    expect((both.__mcpImages as unknown[]).length).toBe(1)
    expect(both.imagesOmitted).toBe(false)

    const oversized = await makeHarness({
      runImpl: (async (
        req: {
          build: BuildIdentity
          serverVersion: string
          target: 'isolated'
          sample: 'pc'
          frames: number
          lineRange: { start: number; end: number }
        },
        deps?: unknown
      ) => {
        void deps
        const base = minimalResult(req, {
          png: Buffer.alloc(1024 * 1024 + 1),
          renderInfo: { width: 240, height: 100, sha256: 'a'.repeat(64) }
        })
        return base
      }) as unknown as typeof import('../../core/main/vice/rasterHeatmap').runRasterHeatmap
    })
    const capped = await oversized.invoke({
      target: 'isolated',
      sample: 'pc',
      frames: 1,
      stepLines: 8,
      lineRange: { start: 0, end: 15 },
      includeImage: true
    })
    expect(capped.__mcpImages).toEqual([])
    expect(capped.imagesOmitted).toBe(true)
    expect(capped.renderInfo).toEqual({ width: 240, height: 100, sha256: 'a'.repeat(64) })
    expect((capped.warnings as string[]).join(' ')).toMatch(/exceeded the inline image size limit/i)
  })

  test('leaves primary stopped when report writing fails even with resume:true', async () => {
    const h = await makeHarness({
      primary: true,
      stops: [
        { line: 0, cycle: 0, pc: 0x0810 },
        { line: 8, cycle: 0, pc: 0x0820 },
        { line: 16, cycle: 0, pc: 0x0820 }
      ]
    })
    vi.spyOn(h.store, 'write').mockRejectedValueOnce(new Error('disk full writing report'))
    await expect(
      h.invoke({
        target: 'primary',
        sample: 'pc',
        frames: 1,
        stepLines: 8,
        lineRange: { start: 0, end: 15 },
        includeReport: true,
        resume: true
      })
    ).rejects.toThrow(/disk full writing report/)
    expect(h.vice.state).toBe('stopped')
    expect(h.vice.removed).toEqual([100])
  })

  test('preflights snapshot permission and snapshot/build paths before spawning', async () => {
    const denied = await makeHarness({ allowEmulatorWrite: false })
    await expect(
      denied.invoke({
        target: 'isolated',
        snapshot: 'steady',
        sample: 'pc',
        frames: 1,
        lineRange: { start: 0, end: 15 }
      })
    ).rejects.toThrow(
      'Raster heatmap snapshot requires the emulator-write permission; start the server with --full or --agent.'
    )
    expect(denied.createSession).not.toHaveBeenCalled()
    expect(denied.vice.startOptions).toEqual([])

    const missing = await makeHarness({ allowEmulatorWrite: true })
    await expect(
      missing.invoke({
        target: 'isolated',
        snapshot: 'does-not-exist',
        sample: 'pc',
        frames: 1,
        lineRange: { start: 0, end: 15 }
      })
    ).rejects.toThrow(/snapshot/i)
    expect(missing.createSession).not.toHaveBeenCalled()

    const badBuild = await makeHarness()
    await expect(
      badBuild.invoke({
        target: 'isolated',
        source: 'build_id',
        buildId: 'f'.repeat(64),
        sample: 'pc',
        frames: 1,
        lineRange: { start: 0, end: 15 }
      })
    ).rejects.toThrow(/build/i)
    expect(badBuild.createSession).not.toHaveBeenCalled()
  })

  test('resolves isolated last_build and build_id sources and reports actionable errors for missing live/build state', async () => {
    const h = await makeHarness({ primary: false })
    await expect(
      h.invoke({
        target: 'primary',
        sample: 'pc',
        frames: 1,
        stepLines: 8,
        lineRange: { start: 0, end: 15 }
      })
    ).rejects.toThrow(/live primary|verified running build/i)
    expect(h.createSession).not.toHaveBeenCalled()

    const noBuild = await makeHarness({ buildPresent: false })
    await expect(
      noBuild.invoke({
        target: 'isolated',
        sample: 'pc',
        frames: 1,
        stepLines: 8,
        lineRange: { start: 0, end: 15 }
      })
    ).rejects.toThrow(/verified build/i)

    const sources = await makeHarness({ primary: true, secondBuild: true })
    expect(sources.secondIdentity).toBeDefined()
    const lastBuildResult = await sources.invoke({
      target: 'isolated',
      sample: 'pc',
      frames: 1,
      stepLines: 8,
      lineRange: { start: 0, end: 15 }
    })
    expect((lastBuildResult.build as BuildIdentity).buildId).toBe(sources.secondIdentity?.buildId)
    const explicitBuild = await sources.invoke({
      target: 'isolated',
      source: 'build_id',
      buildId: sources.identity.buildId,
      sample: 'pc',
      frames: 1,
      stepLines: 8,
      lineRange: { start: 0, end: 15 }
    })
    expect((explicitBuild.build as BuildIdentity).buildId).toBe(sources.identity.buildId)
  })

  test('validates lineRange against PAL/NTSC geometry before creating any temporary session', async () => {
    const pal = await makeHarness()
    await expect(
      pal.invoke({
        target: 'isolated',
        sample: 'pc',
        frames: 1,
        stepLines: 8,
        lineRange: { start: 0, end: 312 }
      })
    ).rejects.toThrow(/lineRange.*311/i)
    expect(pal.createSession).not.toHaveBeenCalled()

    const ntsc = await makeHarness({ videoStandard: 'NTSC' })
    await expect(
      ntsc.invoke({
        target: 'isolated',
        sample: 'pc',
        frames: 1,
        stepLines: 8,
        lineRange: { start: 0, end: 263 }
      })
    ).rejects.toThrow(/lineRange.*262/i)
    expect(ntsc.createSession).not.toHaveBeenCalled()
  })

  test('preflights snapshot lineRange against the snapshot manifest video standard in both directions and cleans preparation on failure', async () => {
    const seen: Array<{
      target: string
      videoStandard: string
      lineRange?: { start: number; end: number }
    }> = []
    const ntscContext = await makeHarness({
      videoStandard: 'NTSC',
      runImpl: (async (request) => {
        seen.push({
          target: request.target,
          videoStandard: request.videoStandard,
          ...(request.lineRange !== undefined ? { lineRange: request.lineRange } : {})
        })
        return { warnings: [] } as unknown as RasterHeatmapResult
      }) as typeof import('../../core/main/vice/rasterHeatmap').runRasterHeatmap
    })
    writeSnapshotFixture(ntscContext, 'pal-snapshot', 'PAL')
    const beforePal = snapshotTempDirs()
    const palResult = await ntscContext.invoke({
      target: 'isolated',
      snapshot: 'pal-snapshot',
      sample: 'pc',
      frames: 1,
      stepLines: 32,
      lineRange: { start: 0, end: 300 }
    })
    expect(palResult).toMatchObject({ warnings: expect.any(Array) })
    expect(seen).toEqual([
      {
        target: 'isolated',
        videoStandard: 'PAL',
        lineRange: { start: 0, end: 300 }
      }
    ])
    expect(ntscContext.createSession).not.toHaveBeenCalled()
    expect(snapshotTempDirs()).toEqual(beforePal)

    const palContext = await makeHarness({ videoStandard: 'PAL' })
    writeSnapshotFixture(palContext, 'ntsc-snapshot', 'NTSC')
    const beforeNtsc = snapshotTempDirs()
    await expect(
      palContext.invoke({
        target: 'isolated',
        snapshot: 'ntsc-snapshot',
        sample: 'pc',
        frames: 1,
        stepLines: 32,
        lineRange: { start: 0, end: 300 }
      })
    ).rejects.toThrow(/lineRange.*262/i)
    expect(palContext.createSession).not.toHaveBeenCalled()
    expect(palContext.wrappers).toEqual([])
    expect(snapshotTempDirs()).toEqual(beforeNtsc)
  })

  test('starts an isolated PC session with the verified immutable build and no text monitor when no warmup is requested', async () => {
    const h = await makeHarness()
    await h.invoke({
      target: 'isolated',
      sample: 'pc',
      frames: 1,
      stepLines: 8,
      lineRange: { start: 0, end: 15 }
    })
    expect(h.wrappers).toHaveLength(1)
    expect(h.wrappers[0].startOptions[0]).toMatchObject({
      machine: 'c64',
      headless: true,
      textMonitor: false,
      videoStandard: 'pal',
      build: h.identity,
      runAddress: 0x0810
    })
    expect(h.wrappers[0].textCommands).toEqual([])
    expect(h.vice.state).toBe('idle')
  })

  test('warmupFrames advances complete frames through control before sampling', async () => {
    const h = await makeHarness()
    const result = await h.invoke({
      target: 'isolated',
      sample: 'pc',
      frames: 1,
      stepLines: 8,
      lineRange: { start: 0, end: 15 },
      warmupFrames: 2
    })
    expect(result.warmupFrames).toBe(2)
    expect(result.status).toBe('completed')
    expect(h.control.frameCalls).toEqual([
      { count: 0, align: true, resume: false },
      { count: 2, align: false, resume: false }
    ])
    expect(h.wrappers).toHaveLength(1)
    expect(h.wrappers[0].stopCalls).toBe(1)
  })

  test('already-aborted signal returns structured cancelled partial without spawning', async () => {
    const h = await makeHarness()
    const controller = new AbortController()
    controller.abort()
    const parsed = h.tool.parse({
      target: 'isolated',
      sample: 'pc',
      frames: 1,
      stepLines: 8,
      lineRange: { start: 0, end: 15 }
    })
    const result = (await h.tool.execute(parsed, {
      ...h.context,
      signal: controller.signal
    })) as Record<string, unknown>
    expect(result).toMatchObject({
      status: 'cancelled',
      ok: false,
      samplesRequested: 2,
      samplesCollected: 0,
      coveragePercent: null,
      cycleAccurate: false
    })
    expect(result.routines).toEqual([])
    expect(result.measurement).toMatchObject({ method: 'pc', spanningCyclesCarried: 0 })
    expect(h.createSession).not.toHaveBeenCalled()
    expect(h.vice.startOptions).toEqual([])
  })

  test('tool timeout returns structured partial, writes partial report before returning and cleans up', async () => {
    const h = await makeHarness({ hangRun: true })
    const result = await h.invoke({
      target: 'isolated',
      sample: 'pc',
      frames: 1,
      stepLines: 8,
      lineRange: { start: 0, end: 15 },
      timeoutMs: 1000,
      includeReport: true
    })
    expect(result).toMatchObject({
      status: 'timeout',
      ok: false,
      samplesRequested: 2,
      samplesCollected: 0,
      attributedCycles: 0,
      unattributedGapCycles: 0,
      spanningCyclesCarried: 0,
      coveragePercent: null,
      cycleAccurate: false,
      cycleAccurateReason: 'sampled-instruction-start-not-cycle-exact'
    })
    expect(result.routines).toEqual([])
    expect(result.image).toMatchObject({ width: 240, height: 100 })
    expect(result.renderInfo).toEqual({
      width: 240,
      height: 100,
      sha256: (result.image as { sha256: string }).sha256
    })
    expect(await h.store.list('reports')).toHaveLength(1)
    expect(h.wrappers).toHaveLength(1)
    expect(h.wrappers[0].state).toBe('idle')
    expect(h.wrappers[0].stopCalls).toBe(1)
    expect(h.wrappers[0].removed).toEqual([100])
  })
})

function inform(buffer: Buffer): number {
  return buffer.byteLength
}

function minimalResult(
  request: {
    build: BuildIdentity
    serverVersion: string
    target: 'isolated'
    sample: 'pc'
    frames: number
    lineRange: { start: number; end: number }
  },
  overrides: Partial<RasterHeatmapResult> = {}
): RasterHeatmapResult {
  return {
    build: request.build,
    serverVersion: request.serverVersion,
    target: request.target,
    method: 'pc',
    requestedSample: request.sample,
    resolutionLines: 8,
    frames: request.frames,
    lineRange: request.lineRange ?? { start: 0, end: 15 },
    lines: [],
    peak: { line: 0, cyclesMeasured: 0, samples: 0, utilizationPercent: 0 },
    averageUtilizationPercent: 0,
    samplesPerLine: 0,
    coverage: {
      expectedIntervals: 2,
      measuredIntervals: 2,
      stopRatio: 1,
      ratio: 1,
      complete: true,
      cycleAccurate: false
    },
    cycleAccurate: false,
    cycleAccurateReason: 'sampled-instruction-start-not-cycle-exact',
    warnings: [],
    vicDma: {
      estimate: true,
      badlineRange: { start: 0x30, end: 0xf7 },
      spriteDmaFormula: 'activeSprites > 0 ? 2 * activeSprites + 2 : 0'
    },
    status: 'completed',
    ok: true,
    warmupFrames: 0,
    samplesRequested: 2,
    samplesCollected: 2,
    attributedCycles: 0,
    unattributedGapCycles: 0,
    spanningCyclesCarried: 0,
    coveragePercent: null,
    measurement: {
      method: 'pc',
      timebase: 'vic-raster-geometry',
      granularity: 'stop-pc',
      instructionStartTimestamps: false,
      maxInstructionSpanCycles: 7,
      attribution: 'stop-pc',
      rangeLimitedSymbols: true,
      spanningCyclesCarried: 0
    },
    routines: [],
    ...overrides
  }
}
