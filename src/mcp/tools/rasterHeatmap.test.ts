// SPDX-License-Identifier: GPL-3.0-or-later
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { PNG } from 'pngjs'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { computeBuildIdentity } from '../../core/main/build/identity'
import { ArtifactStore } from '../../core/main/vice/artifacts'
import { storeBuild } from '../../core/main/vice/buildStore'
import type { CheckpointOptions, ViceRegisterMap } from '../../core/main/vice/client'
import type { RasterHeatmapSession } from '../../core/main/vice/rasterHeatmap'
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
  return Buffer.from([0x01, 0x08, 0xee, 0x00, 0xc0, 0x4c, 0x10, 0x08])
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
    } = {}
  ) {
    this.stops = options.stops ?? []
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
      registers: { ...this.registersState }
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
}

interface Harness {
  tool: ReturnType<typeof rasterHeatmapTool>
  context: McpToolContext
  session: McpSession
  vice: ToolSession
  store: ArtifactStore
  identity: BuildIdentity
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
    serverVersion: '3.0.0'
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
      serverVersion: '3.0.0'
    })
    await storeBuild(store, secondIdentity, secondPrg, labels)
  }
  let runningBuild = options.runningBuild
  if (options.primary && runningBuild === undefined) runningBuild = identity
  const vice = new ToolSession({
    stops: options.primaryStops ?? options.stops,
    ...(options.primary ? { state: 'running', live: true } : {}),
    ...(runningBuild !== undefined ? { runningBuild } : {})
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
  const session = {
    vice,
    config,
    artifacts: store,
    lastBuild: buildForLast,
    videoStandard: options.videoStandard ?? 'PAL',
    control: { videoStandard: options.videoStandard ?? 'PAL', machine },
    allows: () => true
  } as unknown as McpSession
  const wrappers: ToolSession[] = []
  const createSession = vi.fn(() => {
    const wrapper = new ToolSession({
      stops: options.stops ?? [
        { line: 0, cycle: 0, pc: 0x0810 },
        { line: 8, cycle: 0, pc: 0x0820 },
        { line: 16, cycle: 0, pc: 0x0820 }
      ]
    })
    wrappers.push(wrapper)
    return wrapper
  })
  const tool = rasterHeatmapTool({ createSession })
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
    projectDir,
    invoke
  }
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
        resume: { type: 'boolean', default: false }
      },
      required: [],
      additionalProperties: false
    })
  })

  test('parses defaults and all options and rejects invalid values', () => {
    const tool = rasterHeatmapTool()
    expect(tool.parse({})).toEqual({
      frames: 4,
      stepLines: 8,
      sample: 'auto',
      includeImage: false,
      includeReport: false,
      top: 5,
      target: 'primary',
      resume: false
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
        target: 'isolated'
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
      resume: false
    })
    expect(tool.parse({ target: 'primary', resume: true })).toMatchObject({
      target: 'primary',
      resume: true
    })
    for (const frames of [0, 61, 1.5]) expect(() => tool.parse({ frames })).toThrow()
    for (const stepLines of [0, 33, 1.5]) expect(() => tool.parse({ stepLines })).toThrow()
    for (const top of [0, 51, 1.5]) expect(() => tool.parse({ top })).toThrow()
    expect(() => tool.parse({ sample: 'other' })).toThrow()
    expect(() => tool.parse({ target: 'other' })).toThrow()
    expect(() => tool.parse({ target: 'isolated', resume: true })).toThrow(/resume.*primary/i)
    expect(() => tool.parse({ unknown: true })).toThrow()
    expect(() => tool.parse({ lineRange: { start: 5, end: 4 } })).toThrow(/start <= end/i)
    expect(() => tool.parse({ lineRange: { start: -1, end: 4 } })).toThrow()
    expect(() => tool.parse({ lineRange: { start: 0, end: 4, extra: 1 } })).toThrow()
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

  test('returns full PC result with build/serverVersion/resolution/coverage and cleans up', async () => {
    const h = await makeHarness()
    const result = await h.invoke({
      target: 'isolated',
      sample: 'pc',
      frames: 1,
      stepLines: 8,
      lineRange: { start: 0, end: 15 },
      top: 5
    })
    expect(result).toMatchObject({
      build: h.identity,
      serverVersion: '3.0.0',
      target: 'isolated',
      method: 'pc',
      requestedSample: 'pc',
      resolutionLines: 8,
      frames: 1,
      lineRange: { start: 0, end: 15 },
      samplesPerLine: 1,
      cycleAccurate: false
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
    expect(() => JSON.stringify(result)).not.toThrow()
    expect(result).not.toHaveProperty('png')
    expect(result).not.toHaveProperty('renderInfo')
    expect(result).not.toHaveProperty('__mcpImages')
    expect(h.wrappers).toHaveLength(1)
    expect(h.wrappers[0].state).toBe('idle')
    expect(h.wrappers[0].stopCalls).toBe(1)
    expect(h.wrappers[0].removed).toEqual([100])
  })

  test('writes a layout-deterministic PNG report with stable bytes for scripted fake sessions', async () => {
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
    expect(existsSync(image.path)).toBe(true)
    const bytes = readFileSync(image.path)
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(image.sha256)
    const decoded = PNG.sync.read(bytes)
    expect([decoded.width, decoded.height]).toEqual([240, 100])
    expect(first.__mcpImages).toBeUndefined()

    const second = await h.invoke(args)
    expect(second.image).toEqual(image)
    const files = await h.store.list('reports')
    expect(files).toHaveLength(1)
    expect(h.wrappers.every((wrapper) => wrapper.stopCalls === 1)).toBe(true)
  })

  test('inlines the PNG only when includeImage is true and keeps the inline cap', async () => {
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
    expect(images.length).toBeLessThanOrEqual(2)
    expect(images[0].mimeType).toBe('image/png')
    expect(inlineOnly.imagesOmitted).toBe(false)
    expect(inlineOnly.image).toBeUndefined()
    expect(await h.store.list('reports')).toHaveLength(0)
    const inlineBytes = Buffer.from(images[0].data, 'base64')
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

  test('resolves targets and reports actionable errors for missing live/build state', async () => {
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

    const mismatch = await makeHarness({ primary: true, secondBuild: true })
    // Running primary build identity differs from the last build; isolated warns.
    const result = await mismatch.invoke({
      target: 'isolated',
      sample: 'pc',
      frames: 1,
      stepLines: 8,
      lineRange: { start: 0, end: 15 }
    })
    expect(result.warnings).toEqual(
      expect.arrayContaining([expect.stringMatching(/differs from the last build/i)])
    )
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

  test('starts an isolated PC session with the verified immutable build and no text monitor', async () => {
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
})
