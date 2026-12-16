// SPDX-License-Identifier: GPL-3.0-or-later
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { computeBuildIdentity } from '../../core/main/build/identity'
import { ArtifactStore } from '../../core/main/vice/artifacts'
import { storeBuild } from '../../core/main/vice/buildStore'
import type { CheckpointOptions, ViceRegisterMap } from '../../core/main/vice/client'
import type { StopInfo, ViceSessionStartOptions } from '../../core/main/vice/session'
import type { BuildIdentity, BuildResult, MachineId } from '../../core/shared/types'
import type { McpSession } from '../session'
import { frameBudgetTool } from './frameBudget'
import type { McpToolContext } from './types'

const tempRoots: string[] = []
afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function makePrg(fill = 0xea): Buffer {
  return Buffer.from([0x01, 0x08, fill, fill, fill, fill])
}

interface MarkerWindow {
  line: number
  cycle: number
}

type ToolStep =
  | { kind: 'marker'; line: number; cycle: number; pc?: number }
  | { kind: 'frameBefore' }
  | { kind: 'frameAt' }
  | { kind: 'foreign'; checkpoint: number; pc?: number }
  | { kind: 'timeout' }
  | { kind: 'runError'; error: Error }
  | { kind: 'hangRun' }

interface ToolSessionOptions {
  windows?: number
  markerForWindow?: (window: number) => MarkerWindow[]
  script?: ToolStep[]
  failStart?: Error
  failRemove?: (id: number) => boolean
  textAvailable?: boolean
  textCommand?: (command: string) => Promise<string>
  state?: string
  runningBuild?: BuildIdentity
  model?: string
}

class ToolSession {
  readonly startOptions: ViceSessionStartOptions[] = []
  readonly created: Array<{ id: number; options: CheckpointOptions; condition?: string }> = []
  readonly removedCheckpoints: number[] = []
  readonly conditions: Array<{ checkpoint: number; expression: string }> = []
  readonly stopCalls: number[] = []
  readonly pauseCalls: number[] = []
  readonly waitTimeouts: Array<number | undefined> = []
  runCalls = 0
  plainRunCalls = 0
  state: string
  runningBuild?: BuildIdentity
  live: boolean
  lastOptions?: ViceSessionStartOptions
  textAvailable: boolean
  textCommand?: (command: string, timeoutMs?: number) => Promise<string>
  private nextId = 100
  private entryCheckpoint?: number
  private entryAddress = 0x0810
  private entryReturned = false
  private fullRangeCount = 0
  private alignmentCheckpoint?: number
  private alignmentHit = false
  private frameCheckpoint?: number
  private checkpoints = new Map<number, { options: CheckpointOptions; condition?: string }>()
  private script: ToolStep[]
  private scriptIndex = 0
  private pending?: { resolve: (stop: StopInfo) => void; reject: (error: Error) => void }
  private holdWait = false
  private registersState: ViceRegisterMap = {
    PC: 0x081f,
    LIN: 100,
    CYC: 0,
    A: 0,
    X: 0,
    Y: 0,
    SP: 0xff
  }

  constructor(private readonly options: ToolSessionOptions = {}) {
    this.state = options.state ?? 'idle'
    this.live = this.state === 'running' || this.state === 'stopped'
    this.runningBuild = options.runningBuild
    this.textAvailable = options.textAvailable ?? false
    if (options.textCommand) {
      this.textCommand = (command) => options.textCommand!(command)
    }
    if (options.script) {
      this.script = options.script
    } else {
      const steps: ToolStep[] = []
      const windows = options.windows ?? 0
      for (let window = 0; window < windows; window += 1) {
        const markers = options.markerForWindow?.(window) ?? [{ line: 260, cycle: 0 }]
        for (const marker of markers) {
          steps.push({ kind: 'marker', line: marker.line, cycle: marker.cycle })
        }
        steps.push({ kind: 'frameBefore' })
        steps.push({ kind: 'frameAt' })
      }
      this.script = steps
    }
  }

  get checkpoint(): number | undefined {
    return this.entryCheckpoint
  }

  checkpointsSize(): number {
    return this.checkpoints.size
  }

  async start(options: ViceSessionStartOptions): Promise<void> {
    this.startOptions.push({ ...options })
    if (this.options.failStart) throw this.options.failStart
    this.state = 'stopped'
    this.live = true
    this.lastOptions = { ...options }
    if (options.breakpointAddr !== undefined) {
      this.entryCheckpoint = 900
      this.entryAddress = options.breakpointAddr
      this.checkpoints.set(900, {
        options: { start: options.breakpointAddr, end: options.breakpointAddr, operation: 0x04 }
      })
    }
  }

  async stop(): Promise<void> {
    this.stopCalls.push(Date.now())
    this.state = 'idle'
    this.live = false
    this.pending = undefined
  }

  async pause(): Promise<void> {
    this.pauseCalls.push(Date.now())
    this.state = 'stopped'
  }

  async registers(): Promise<ViceRegisterMap> {
    return { ...this.registersState }
  }

  async setCheckpoint(options: CheckpointOptions): Promise<number> {
    const id = this.nextId
    this.nextId += 1
    this.checkpoints.set(id, { options })
    this.created.push({ id, options })
    if (options.operation === 0x04 && options.start === 0 && options.end === 0xffff) {
      if (this.fullRangeCount === 0) this.alignmentCheckpoint = id
      else if (this.fullRangeCount === 1) this.frameCheckpoint = id
      this.fullRangeCount += 1
    }
    return id
  }

  async setCondition(checkpoint: number, expression: string): Promise<void> {
    const entry = this.checkpoints.get(checkpoint)
    if (!entry) throw new Error('unknown checkpoint')
    entry.condition = expression
    this.conditions.push({ checkpoint, expression })
  }

  async removeBreakpoint(checkpoint: number): Promise<void> {
    if (this.options.failRemove?.(checkpoint)) {
      throw new Error(`cannot remove checkpoint ${checkpoint}`)
    }
    this.removedCheckpoints.push(checkpoint)
    this.checkpoints.delete(checkpoint)
    if (this.entryCheckpoint === checkpoint) this.entryCheckpoint = undefined
    if (this.alignmentCheckpoint === checkpoint) this.alignmentCheckpoint = undefined
    if (this.frameCheckpoint === checkpoint) this.frameCheckpoint = undefined
  }

  waitForStop(timeoutMs?: number): Promise<StopInfo> {
    this.waitTimeouts.push(timeoutMs)
    if (this.pending) return Promise.reject(new Error('A stop wait is already pending.'))
    if (this.holdWait) return new Promise<StopInfo>(() => undefined)
    return new Promise<StopInfo>((resolve, reject) => {
      this.pending = { resolve, reject }
    })
  }

  async run(): Promise<void> {
    this.runCalls += 1
    if (!this.pending) {
      this.plainRunCalls += 1
      this.state = 'running'
      return
    }
    const pending = this.pending
    this.pending = undefined
    if (this.entryCheckpoint !== undefined && !this.entryReturned) {
      this.entryReturned = true
      this.registersState = { ...this.registersState, PC: this.entryAddress, LIN: 100, CYC: 0 }
      pending.resolve({
        registers: { ...this.registersState },
        pc: this.entryAddress,
        checkpoint: this.entryCheckpoint
      })
      return
    }
    if (this.alignmentCheckpoint !== undefined && !this.alignmentHit) {
      this.alignmentHit = true
      const condition = this.checkpoints.get(this.alignmentCheckpoint)?.condition
      const match = /\$([0-9a-f]+)/i.exec(condition ?? '')
      const line = match ? Number.parseInt(match[1] ?? '250', 16) : 250
      this.registersState = { ...this.registersState, PC: 0x081f, LIN: line, CYC: 0 }
      pending.resolve({
        registers: { ...this.registersState },
        pc: 0x081f,
        checkpoint: this.alignmentCheckpoint
      })
      return
    }
    const step = this.script[this.scriptIndex] ?? { kind: 'hangRun' as const }
    this.scriptIndex += 1
    if (step.kind === 'timeout') {
      pending.reject(new Error('VICE did not stop within the test timeout.'))
      return
    }
    if (step.kind === 'runError') {
      pending.reject(step.error)
      throw step.error
    }
    if (step.kind === 'hangRun') {
      this.holdWait = true
      return new Promise<void>(() => undefined)
    }
    if (step.kind === 'foreign') {
      this.registersState = { ...this.registersState, PC: step.pc ?? 0x2000, LIN: 100, CYC: 0 }
      pending.resolve({
        registers: { ...this.registersState },
        pc: step.pc ?? 0x2000,
        checkpoint: step.checkpoint
      })
      return
    }
    if (step.kind === 'marker') {
      const markerId = this.findMarkerCheckpoint()
      if (markerId === undefined) throw new Error('no marker checkpoint armed')
      const entry = this.checkpoints.get(markerId)
      this.registersState = {
        ...this.registersState,
        PC: step.pc ?? entry?.options.start ?? 0x081f,
        LIN: step.line,
        CYC: step.cycle
      }
      pending.resolve({
        registers: { ...this.registersState },
        pc: this.registersState.PC ?? 0,
        checkpoint: markerId
      })
      return
    }
    if (step.kind === 'frameBefore' || step.kind === 'frameAt') {
      if (this.frameCheckpoint === undefined) throw new Error('no frame checkpoint armed')
      const condition = this.checkpoints.get(this.frameCheckpoint)?.condition
      const match = /\$([0-9a-f]+)/i.exec(condition ?? '')
      const line = match ? Number.parseInt(match[1] ?? '0', 16) : 0
      this.registersState = { ...this.registersState, PC: 0x0818, LIN: line, CYC: 0 }
      pending.resolve({
        registers: { ...this.registersState },
        pc: 0x0818,
        checkpoint: this.frameCheckpoint
      })
    }
  }

  private findMarkerCheckpoint(): number | undefined {
    for (const [id, entry] of this.checkpoints.entries()) {
      if (
        id === this.entryCheckpoint ||
        id === this.alignmentCheckpoint ||
        id === this.frameCheckpoint
      )
        continue
      if (entry.options.operation === 0x02) return id
      if (
        entry.options.operation === 0x04 &&
        !(entry.options.start === 0 && entry.options.end === 0xffff)
      ) {
        return id
      }
    }
    return undefined
  }
}

interface HarnessOptions extends ToolSessionOptions {
  machine?: MachineId
  videoStandard?: 'PAL' | 'NTSC'
  labels?: Record<string, number>
  testing?: Record<string, unknown>
  primary?: boolean
  buildPresent?: boolean
  corruptBuild?: boolean
  runningBuild?: BuildIdentity
  secondBuild?: { identity: BuildIdentity; labels?: Record<string, number>; prg?: Buffer }
}

interface Harness {
  tool: ReturnType<typeof frameBudgetTool>
  context: McpToolContext
  session: McpSession
  vice: ToolSession
  store: ArtifactStore
  identity: BuildIdentity
  invoke: (args: unknown) => Promise<Record<string, unknown>>
}

async function makeHarness(options: HarnessOptions = {}): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), 'cs-frame-budget-tool-'))
  tempRoots.push(root)
  const projectDir = join(root, 'project')
  mkdirSync(projectDir, { recursive: true })
  const machine = options.machine ?? 'c64'
  const prg = makePrg()
  const labels = options.labels ?? { main: 0x0810, marker: 0x081f }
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
  let runningBuild = options.runningBuild
  if (options.secondBuild) {
    const second = options.secondBuild
    await storeBuild(store, second.identity, second.prg ?? prg, second.labels ?? labels)
  }
  if (options.primary && runningBuild === undefined) runningBuild = identity
  const vice = new ToolSession({
    ...options,
    ...(runningBuild !== undefined ? { runningBuild } : {}),
    ...(options.model !== undefined ? { model: options.model } : {})
  })
  if (options.model !== undefined)
    vice.lastOptions = { machine, headless: true, model: options.model }
  if (options.corruptBuild) {
    writeFileSync(stored.prgPath, Buffer.from('corrupted'))
  }
  const buildResult: BuildResult | undefined =
    options.buildPresent === false
      ? undefined
      : {
          ok: true,
          problems: [],
          artifacts: { prg: stored.prgPath, labels, build: identity }
        }
  const videoStandard = options.videoStandard ?? 'PAL'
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
    lastBuild: buildResult,
    videoStandard,
    control: { videoStandard },
    allows: () => true
  } as unknown as McpSession
  const tempOptions: ToolSessionOptions = {
    ...(options.windows !== undefined ? { windows: options.windows } : {}),
    ...(options.markerForWindow !== undefined ? { markerForWindow: options.markerForWindow } : {}),
    ...(options.script !== undefined ? { script: options.script } : {}),
    ...(options.failStart !== undefined ? { failStart: options.failStart } : {}),
    ...(options.failRemove !== undefined ? { failRemove: options.failRemove } : {}),
    ...(options.textAvailable !== undefined ? { textAvailable: options.textAvailable } : {}),
    ...(options.textCommand !== undefined ? { textCommand: options.textCommand } : {})
  }
  const createSession = vi.fn(() => new ToolSession(tempOptions))
  const tool = frameBudgetTool({ createSession })
  const context: McpToolContext = {
    session,
    signal: new AbortController().signal,
    tools: new Map()
  }
  const invoke = async (args: unknown): Promise<Record<string, unknown>> =>
    (await tool.execute(tool.parse(args), context)) as Record<string, unknown>
  return { tool, context, session, vice, store, identity, invoke }
}

describe('frame_budget tool metadata and schema', () => {
  test('is an emulator-control tool with a terse description and strict JSON schema', () => {
    const tool = frameBudgetTool()
    expect(tool.name).toBe('frame_budget')
    expect(tool.permission).toBe('emulator-control')
    expect(tool.description.length).toBeGreaterThan(0)
    expect(tool.description.length).toBeLessThanOrEqual(200)
    expect(tool.parameters).toMatchObject({
      type: 'object',
      properties: {
        frames: { type: 'integer', minimum: 1, maximum: 3600, default: 120 },
        warmupFrames: { type: 'integer', minimum: 0, maximum: 120, default: 2 },
        markerPolicy: { type: 'string', enum: ['strict', 'tolerant'], default: 'strict' },
        budgetCycles: { type: 'integer', minimum: 1, maximum: 1_000_000 },
        reservedCycles: { type: 'integer', minimum: 0, maximum: 1_000_000, default: 0 },
        boundaryLine: { type: 'integer', minimum: 1, maximum: 0xffff },
        perFrame: { type: 'boolean', default: true },
        includeWorstTrace: { type: 'boolean', default: false },
        target: { type: 'string', enum: ['primary', 'isolated'], default: 'primary' },
        resume: { type: 'boolean', default: false }
      },
      additionalProperties: false
    })
    expect(JSON.stringify(tool.parameters)).toContain('oneOf')
    expect(JSON.stringify(tool.parameters)).toContain('Runtime validation enforces')
  })

  test('parses defaults, all options and rejects invalid limits/combinations', () => {
    const tool = frameBudgetTool()
    expect(tool.parse({})).toEqual({
      frames: 120,
      warmupFrames: 2,
      markerPolicy: 'strict',
      reservedCycles: 0,
      perFrame: true,
      includeWorstTrace: false,
      target: 'primary',
      resume: false
    })
    expect(
      tool.parse({
        frames: 3600,
        warmupFrames: 0,
        marker: {
          kind: 'memoryWrite',
          address: 0xc000,
          endAddress: 0xc00f,
          value: 0x25,
          mask: 0x0f
        },
        markerPolicy: 'tolerant',
        budgetCycles: 20_000,
        reservedCycles: 100,
        boundaryLine: 200,
        perFrame: false,
        includeWorstTrace: true,
        target: 'isolated'
      })
    ).toMatchObject({
      frames: 3600,
      warmupFrames: 0,
      marker: { kind: 'memoryWrite', address: 0xc000, endAddress: 0xc00f, value: 0x25, mask: 0x0f },
      markerPolicy: 'tolerant',
      budgetCycles: 20_000,
      reservedCycles: 100,
      boundaryLine: 200,
      perFrame: false,
      includeWorstTrace: true,
      target: 'isolated',
      resume: false
    })
    expect(tool.parse({ target: 'primary', resume: true })).toMatchObject({
      target: 'primary',
      resume: true
    })
    for (const frames of [0, 3601, 1.5]) expect(() => tool.parse({ frames })).toThrow()
    for (const warmupFrames of [-1, 121, 1.5]) expect(() => tool.parse({ warmupFrames })).toThrow()
    expect(() => tool.parse({ boundaryLine: 0 })).toThrow()
    expect(() => tool.parse({ boundaryLine: 0x10000 })).toThrow()
    expect(() => tool.parse({ budgetCycles: 0 })).toThrow()
    expect(() => tool.parse({ budgetCycles: 1_000_001 })).toThrow()
    expect(() => tool.parse({ reservedCycles: -1 })).toThrow()
    expect(() => tool.parse({ reservedCycles: 1_000_001 })).toThrow()
    expect(() => tool.parse({ markerPolicy: 'other' })).toThrow()
    expect(() => tool.parse({ target: 'other' })).toThrow()
    expect(() => tool.parse({ target: 'isolated', resume: true })).toThrow(/resume.*primary/i)
    expect(() => tool.parse({ unknown: true })).toThrow()
    expect(() => tool.parse({ marker: { kind: 'pc' } })).toThrow(/exactly one/i)
    expect(() => tool.parse({ marker: { kind: 'pc', symbol: 'a', address: 1 } })).toThrow(
      /exactly one/i
    )
    expect(() => tool.parse({ marker: { kind: 'pc', symbol: '   ' } })).toThrow(/symbol/i)
    expect(() => tool.parse({ marker: { kind: 'memoryWrite', address: 0xc000, mask: 1 } })).toThrow(
      /mask requires value/i
    )
    expect(() =>
      tool.parse({ marker: { kind: 'memoryWrite', address: 0xc100, endAddress: 0xc000 } })
    ).toThrow(/endAddress/i)
    expect(() =>
      tool.parse({ marker: { kind: 'memoryWrite', address: 0xc000, endAddress: 0xd000 } })
    ).toThrow(/4096/)
  })
})

describe('frame_budget marker resolution and config fallback', () => {
  test('requires inline or testing.frameBudget.marker with actionable guidance', async () => {
    const h = await makeHarness({ windows: 4 })
    await expect(h.invoke({ target: 'isolated' })).rejects.toThrow(
      /marker.*testing\.frameBudget\.marker|testing\.frameBudget\.marker.*marker/i
    )
  })

  test('uses config marker when inline is omitted and lets inline marker override it', async () => {
    const h1 = await makeHarness({
      windows: 4,
      testing: { frameBudget: { marker: { kind: 'pc', address: 0x081f } } }
    })
    const fromConfig = await h1.invoke({ target: 'isolated', frames: 2, warmupFrames: 1 })
    expect(fromConfig.markerResolution).toMatchObject({
      source: 'project-config',
      kind: 'pc',
      address: 0x081f
    })

    const h2 = await makeHarness({
      windows: 4,
      testing: { frameBudget: { marker: { kind: 'pc', symbol: 'missing' } } }
    })
    const overridden = await h2.invoke({
      target: 'isolated',
      frames: 2,
      warmupFrames: 1,
      marker: { kind: 'pc', symbol: 'marker' }
    })
    expect(overridden.markerResolution).toMatchObject({
      source: 'request',
      kind: 'pc',
      symbol: 'marker',
      address: 0x081f
    })
  })

  test('resolves symbol markers from verified build labels and rejects unresolved symbols', async () => {
    const ok = await makeHarness({ windows: 4 })
    const result = await ok.invoke({
      target: 'isolated',
      frames: 2,
      warmupFrames: 1,
      marker: { kind: 'pc', symbol: 'marker' }
    })
    expect(result.markerResolution).toMatchObject({ symbol: 'marker', address: 0x081f })

    const missing = await makeHarness({
      windows: 4,
      labels: { main: 0x0810 }
    })
    await expect(
      missing.invoke({
        target: 'isolated',
        frames: 2,
        warmupFrames: 1,
        marker: { kind: 'pc', symbol: 'marker' }
      })
    ).rejects.toThrow(/"marker".*not defined/i)
  })
})

describe('frame_budget isolated target', () => {
  test('runs the verified immutable PRG in a temporary session and leaves the primary untouched', async () => {
    const h = await makeHarness({ windows: 4, videoStandard: 'NTSC' })
    const result = await h.invoke({
      target: 'isolated',
      frames: 2,
      warmupFrames: 1,
      marker: { kind: 'pc', symbol: 'marker' }
    })
    expect(result.build).toMatchObject({ buildId: h.identity.buildId })
    expect(result.serverVersion).toBe('3.0.0')
    expect(result.target).toBe('isolated')
    expect(result.framesRequested).toBe(2)
    expect(result.framesMeasured).toBe(2)
    expect(result.warmupFrames).toBe(1)
    expect(result.markersFound).toBe(4)
    expect(result.budgetModel).toBe('geometry')
    expect(result.frameCycles).toBe(17_095)
    expect(result.budgetCycles).toBe(17_095)
    expect(result.markerResolution).toMatchObject({
      source: 'request',
      kind: 'pc',
      symbol: 'marker',
      address: 0x081f
    })
    expect(result.workCycles).toMatchObject({ min: 17_095, max: 17_095, peak: 17_095 })

    expect(h.tool.name).toBe('frame_budget')
    const created = (h.context.session as unknown as { vice: ToolSession }).vice
    expect(created.startOptions).toEqual([])
    expect(created.stopCalls).toEqual([])
    expect(created.removedCheckpoints).toEqual([])
    expect(created.state).toBe('idle')
  })

  test('starts the temp session from the immutable store copy with build/text options', async () => {
    const h = await makeHarness({
      windows: 4,
      model: 'c64c'
    })
    // Re-read the temp sessions through a factory that records them.
    const sessions: ToolSession[] = []
    const customTool = frameBudgetTool({
      createSession: () => {
        const created = new ToolSession({ windows: 4 })
        sessions.push(created)
        return created as unknown as never
      }
    })
    const result = (await customTool.execute(
      customTool.parse({
        target: 'isolated',
        frames: 2,
        warmupFrames: 1,
        marker: { kind: 'pc', symbol: 'marker' },
        includeWorstTrace: true
      }),
      h.context
    )) as Record<string, unknown>
    expect(result.framesMeasured).toBe(2)
    expect(sessions).toHaveLength(1)
    const session = sessions[0]!
    expect(session.startOptions[0]).toMatchObject({
      machine: 'c64',
      headless: true,
      textMonitor: true,
      videoStandard: 'pal',
      build: expect.objectContaining({ buildId: h.identity.buildId }),
      runAddress: 0x0810,
      breakpointAddr: 0x0810
    })
    expect(session.startOptions[0]?.prgPath).toContain(h.identity.buildId)
    expect(session.stopCalls).toHaveLength(1)
    expect(session.state).toBe('idle')
    expect(session.removedCheckpoints).toEqual(
      expect.arrayContaining(session.created.map((entry) => entry.id))
    )
    expect(session.removedCheckpoints).toContain(900)
    expect(session.checkpointsSize()).toBe(0)
  })

  test('prefers the live verified running build for isolated runs and warns about lastBuild drift', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cs-frame-budget-builds-'))
    tempRoots.push(root)
    const projectDir = join(root, 'project')
    mkdirSync(projectDir, { recursive: true })
    const prg = makePrg()
    const labels = { main: 0x0810, marker: 0x081f }
    const identityA = computeBuildIdentity({
      projectDir,
      entryFile: 'main.asm',
      machine: 'c64',
      toolchain: '64tass',
      prg,
      labels,
      entryAddress: 0x0810
    })
    const prgB = Buffer.from([0x01, 0x08, 0xea, 0xea, 0xea, 0xea, 0x60])
    const identityB = computeBuildIdentity({
      projectDir,
      entryFile: 'main.asm',
      machine: 'c64',
      toolchain: '64tass',
      prg: prgB,
      labels,
      entryAddress: 0x0810
    })
    const h = await makeHarness({
      windows: 4,
      labels,
      runningBuild: identityA,
      secondBuild: { identity: identityB, labels, prg: prgB }
    })
    const lastResult: BuildResult = {
      ok: true,
      problems: [],
      artifacts: { build: identityB }
    }
    ;(h.session as unknown as { lastBuild?: BuildResult }).lastBuild = lastResult
    ;(h.vice as unknown as { state: string; live: boolean }).state = 'stopped'
    ;(h.vice as unknown as { live: boolean }).live = true
    h.vice.runningBuild = identityA
    const result = await h.invoke({
      target: 'isolated',
      frames: 2,
      warmupFrames: 1,
      marker: { kind: 'pc', symbol: 'marker' }
    })
    expect(result.build).toMatchObject({ buildId: identityA.buildId })
    expect((result.warnings as string[]).join(' ')).toMatch(
      /running primary build.*differs.*last build/i
    )
  })

  test('stops the temp session and removes checkpoints on failure', async () => {
    const sessions: ToolSession[] = []
    const h = await makeHarness({ windows: 4 })
    const tool = frameBudgetTool({
      createSession: () => {
        const created = new ToolSession({ script: [{ kind: 'foreign', checkpoint: 777 }] })
        sessions.push(created)
        return created as unknown as never
      }
    })
    await expect(
      tool.execute(
        tool.parse({ target: 'isolated', marker: { kind: 'pc', address: 0x081f } }),
        h.context
      )
    ).rejects.toThrow(/unexpected stop/i)
    expect(sessions).toHaveLength(1)
    expect(sessions[0]?.stopCalls).toHaveLength(1)
    expect(sessions[0]?.state).toBe('idle')
    expect(sessions[0]?.removedCheckpoints).toEqual(
      expect.arrayContaining(sessions[0]!.created.map((entry) => entry.id))
    )
  })

  test('requires a verified build for isolated runs', async () => {
    const h = await makeHarness({ windows: 4, buildPresent: false })
    await expect(
      h.invoke({ target: 'isolated', marker: { kind: 'pc', address: 0x081f } })
    ).rejects.toThrow(/isolated.*build|verified build/i)
  })
})

describe('frame_budget primary target', () => {
  test('requires a live primary session with a verified running build', async () => {
    const idle = await makeHarness({ windows: 4 })
    await expect(
      idle.invoke({ target: 'primary', marker: { kind: 'pc', address: 0x081f } })
    ).rejects.toThrow(/primary.*live primary session.*verified.*build/i)

    const stopped = await makeHarness({ windows: 4, primary: true })
    ;(stopped.vice as unknown as { state: string }).state = 'stopped'
    ;(stopped.vice as unknown as { live: boolean }).live = false
    stopped.vice.runningBuild = undefined
    await expect(
      stopped.invoke({ target: 'primary', marker: { kind: 'pc', address: 0x081f } })
    ).rejects.toThrow(/primary.*live primary session.*verified.*build/i)
  })

  test('refuses a corrupted or missing stored build before touching the primary session', async () => {
    const h = await makeHarness({
      windows: 4,
      primary: true,
      state: 'stopped',
      corruptBuild: true
    })
    await expect(
      h.invoke({ target: 'primary', marker: { kind: 'pc', address: 0x081f } })
    ).rejects.toThrow(/corrupt|hash mismatch/i)
    expect(h.vice.pauseCalls).toEqual([])
    expect(h.vice.created).toEqual([])
  })

  test('measures the live primary build, leaves it stopped by default and cleans checkpoints', async () => {
    const h = await makeHarness({
      windows: 4,
      primary: true,
      state: 'running',
      labels: { main: 0x0810, marker: 0x081f }
    })
    const result = await h.invoke({
      target: 'primary',
      frames: 2,
      warmupFrames: 1,
      marker: { kind: 'pc', symbol: 'marker' }
    })
    expect(result.target).toBe('primary')
    expect(result.build).toMatchObject({ buildId: h.identity.buildId })
    expect(result.serverVersion).toBe('3.0.0')
    expect(result.framesMeasured).toBe(2)
    expect(h.vice.startOptions).toEqual([])
    expect(h.vice.stopCalls).toEqual([])
    expect(h.vice.pauseCalls.length).toBeGreaterThanOrEqual(1)
    expect(h.vice.plainRunCalls).toBe(0)
    expect(h.vice.state).toBe('stopped')
    expect(h.vice.removedCheckpoints).toEqual(
      expect.arrayContaining(h.vice.created.map((entry) => entry.id))
    )
    expect(h.vice.checkpointsSize()).toBe(0)
  })

  test('resume true resumes the primary after success but never on failure', async () => {
    const success = await makeHarness({
      windows: 4,
      primary: true,
      state: 'stopped'
    })
    const result = await success.invoke({
      target: 'primary',
      frames: 2,
      warmupFrames: 1,
      resume: true,
      marker: { kind: 'pc', symbol: 'marker' }
    })
    expect(result.target).toBe('primary')
    expect(success.vice.plainRunCalls).toBe(1)
    expect(success.vice.state).toBe('running')

    const failure = await makeHarness({
      primary: true,
      state: 'running',
      script: [{ kind: 'foreign', checkpoint: 777 }]
    })
    await expect(
      failure.invoke({
        target: 'primary',
        frames: 1,
        warmupFrames: 0,
        resume: true,
        marker: { kind: 'pc', symbol: 'marker' }
      })
    ).rejects.toThrow(/unexpected stop/i)
    expect(failure.vice.plainRunCalls).toBe(0)
    expect(failure.vice.state).toBe('stopped')
    expect(failure.vice.startOptions).toEqual([])
    expect(failure.vice.stopCalls).toEqual([])
    expect(failure.vice.removedCheckpoints).toEqual(
      expect.arrayContaining(failure.vice.created.map((entry) => entry.id))
    )
    expect(failure.vice.checkpointsSize()).toBe(0)
  })

  test('honors custom boundary lines and rejects them outside the PAL/NTSC frame height', async () => {
    const h = await makeHarness({ windows: 2, primary: true, state: 'stopped' })
    const result = await h.invoke({
      target: 'primary',
      frames: 1,
      warmupFrames: 0,
      boundaryLine: 200,
      marker: { kind: 'pc', symbol: 'marker' }
    })
    expect(result.framesMeasured).toBe(1)
    expect(result.position).toMatchObject({ frameBoundaryLine: 200 })

    const invalid = await makeHarness({ windows: 2, primary: true, state: 'stopped' })
    await expect(
      invalid.invoke({
        target: 'primary',
        boundaryLine: 312,
        marker: { kind: 'pc', address: 0x081f }
      })
    ).rejects.toThrow(/boundaryLine.*1.*311/i)
    expect(invalid.vice.created).toEqual([])
  })
})

describe('frame_budget optional worst trace', () => {
  test('reports unavailable chis as a warning without failing the measurement', async () => {
    const sessions: ToolSession[] = []
    const h = await makeHarness({ windows: 4 })
    const tool = frameBudgetTool({
      createSession: () => {
        const created = new ToolSession({ windows: 4, textAvailable: false })
        sessions.push(created)
        return created as unknown as never
      }
    })
    const result = (await tool.execute(
      tool.parse({
        target: 'isolated',
        frames: 2,
        warmupFrames: 1,
        marker: { kind: 'pc', symbol: 'marker' },
        includeWorstTrace: true
      }),
      h.context
    )) as Record<string, unknown>
    expect(result.framesMeasured).toBe(2)
    expect(result.worstTrace).toMatchObject({ available: false })
    expect((result.warnings as string[]).join(' ')).toMatch(/text monitor|chis/i)
  })

  test('parses returned chis instructions and warns that the trace is sampled at the final frame', async () => {
    const row = '.C:081f  EE 00 C0     INC $C000      A:00 X:00 Y:0a SP:f3 ..-...Z.      123456'
    const sessions: ToolSession[] = []
    const h = await makeHarness({ windows: 4 })
    const tool = frameBudgetTool({
      createSession: () => {
        const created = new ToolSession({
          windows: 4,
          textAvailable: true,
          textCommand: async () => row
        })
        sessions.push(created)
        return created as unknown as never
      }
    })
    const result = (await tool.execute(
      tool.parse({
        target: 'isolated',
        frames: 2,
        warmupFrames: 1,
        marker: { kind: 'pc', symbol: 'marker' },
        includeWorstTrace: true
      }),
      h.context
    )) as Record<string, unknown>
    expect(result.worstTrace).toMatchObject({
      available: true,
      source: 'chis',
      capturedAtFrame: 4
    })
    expect(
      (result.worstTrace as { instructions: Array<{ address: number; symbol?: string }> })
        .instructions[0]
    ).toMatchObject({ address: 0x081f, symbol: 'marker' })
    expect((result.warnings as string[]).join(' ')).toMatch(/final measured frame|worst frame/i)
  })
})

describe('frame_budget documentation', () => {
  test('manual documents marker config, timeline semantics, budget models and caveats', () => {
    const path = existsSync(join(process.cwd(), 'docs', 'mcp-manual.md'))
      ? join(process.cwd(), 'docs', 'mcp-manual.md')
      : join(process.cwd(), 'MANUAL.md')
    const manual = readFileSync(path, 'utf8')
    for (const snippet of [
      'frame_budget',
      'testing.frameBudget.marker',
      'markerPolicy',
      'tolerant',
      'overrunCyclePercent',
      'DMA',
      'includeWorstTrace',
      'frameBudgetTool'
    ]) {
      expect(manual, snippet).toContain(snippet)
    }
  })
})
