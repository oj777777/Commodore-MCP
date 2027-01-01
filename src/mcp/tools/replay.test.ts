// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { EventEmitter } from 'node:events'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { computeBuildIdentity } from '../../core/main/build/identity'
import { ArtifactStore } from '../../core/main/vice/artifacts'
import { storeBuild } from '../../core/main/vice/buildStore'
import type { BuildIdentity, BuildResult, MachineId } from '../../core/shared/types'
import type { ViceRegisterMap, ViceResource } from '../../core/main/vice/client'
import {
  VICE_BUILD_CHANGE_EVENT,
  VICE_EMULATOR_CHANGE_EVENT,
  VICE_SESSION_EVENT
} from '../../core/main/vice/session'
import type { StopInfo, ViceSession, ViceSessionStartOptions } from '../../core/main/vice/session'
import {
  NO_VICE_SESSION_MESSAGE,
  TEXT_MONITOR_UNAVAILABLE_MESSAGE
} from '../../core/main/vice/sessionErrors'
import {
  KEYBOARD_MATRIX_UNAVAILABLE_MESSAGE,
  MAX_REPLAY_JSON_BYTES,
  sha256Hex,
  writeReplayArtifact,
  type InputReplay,
  type ReplayCheckpoint,
  type ReplayKeyboardBackend,
  type ReplayTempSession
} from '../../core/main/vice/replay'
import {
  TINY_PNG_ALT_SHA256,
  TINY_PNG_SHA256,
  tinyPng,
  tinyPngDataUrl
} from '../../core/tests/helpers/tinyPng'
import type { McpSession } from '../session'
import type { McpToolContext } from './types'
import { inputReplayTool, type ReplayToolDeps } from './replay'

const tempRoots: string[] = []
const cleanupCallbacks: Array<() => void> = []

afterEach(() => {
  for (const cleanup of cleanupCallbacks.splice(0).reverse()) cleanup()
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const ACTUAL_SCREEN = tinyPng()
const ACTUAL_MEMORY = (address: number): number => (address * 7 + 3) & 0xff

function tempDir(prefix = 'cs-replay-tool-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempRoots.push(dir)
  return dir
}

function makePrg(fill = 0xea): Buffer {
  return Buffer.from([0x01, 0x08, fill, fill])
}

function makeBuild(
  projectDir: string,
  options: {
    prg?: Buffer
    labels?: Record<string, number>
    entryAddress?: number
    machine?: MachineId
  } = {}
): BuildIdentity {
  const prg = options.prg ?? makePrg()
  return computeBuildIdentity({
    projectDir,
    entryFile: 'main.asm',
    machine: options.machine ?? 'c64',
    toolchain: '64tass',
    prg,
    labels: options.labels ?? { main: 0x0801 },
    ...(options.entryAddress !== undefined
      ? { entryAddress: options.entryAddress }
      : { entryAddress: 0x0801 }),
    createdAt: '2026-01-01T00:00:00.000Z',
    serverVersion: '4.0.2'
  })
}

function actualMemoryBytes(start: number, end: number): number[] {
  return Array.from({ length: end - start + 1 }, (_value, index) => ACTUAL_MEMORY(start + index))
}

function actualMemoryHash(start: number, end: number): string {
  return sha256Hex(Buffer.from(actualMemoryBytes(start, end)))
}

function actualScreenHash(): string {
  return sha256Hex(ACTUAL_SCREEN)
}

function makeReplay(build: BuildIdentity, overrides: Partial<InputReplay> = {}): InputReplay {
  return {
    schemaVersion: 1,
    id: 'demo',
    name: 'Demo',
    createdAt: '2026-01-01T00:00:00.000Z',
    serverVersion: '4.0.2',
    build,
    machine: 'c64',
    videoStandard: 'PAL',
    boundaryLine: 250,
    start: { kind: 'fresh' },
    frames: 2,
    events: [],
    checkpoints: [],
    ...overrides
  }
}

class FakeTempSession implements ReplayTempSession {
  startOptions: ViceSessionStartOptions[] = []
  stopCalls = 0
  removedCheckpoints: number[] = []
  setJoyportCalls: Array<{ port: number; value: number }> = []
  resources = new Map<string, ViceResource>()
  undumpedPaths: string[] = []
  screenshotCalls = 0
  readFailure: Error | undefined
  checkpoint?: number
  line = 100
  private nextCheckpoint = 100
  private conditionLine = 250
  private pending?: (stop: StopInfo) => void
  private entryCheckpoint?: number
  private timeoutMs?: ReturnType<typeof setTimeout>

  constructor(private readonly readyLine = 250) {}

  async start(options: ViceSessionStartOptions): Promise<void> {
    this.startOptions.push({ ...options })
    this.line = 100
    if (options.breakpointAddr !== undefined) {
      this.entryCheckpoint = 900
      this.checkpoint = 900
    }
  }

  async stop(): Promise<void> {
    this.stopCalls += 1
    this.pending = undefined
    if (this.timeoutMs) clearTimeout(this.timeoutMs)
  }

  async run(): Promise<void> {
    await Promise.resolve()
    if (this.pending) {
      const resolve = this.pending
      this.pending = undefined
      if (this.timeoutMs) clearTimeout(this.timeoutMs)
      const entry = this.entryCheckpoint
      if (entry !== undefined) {
        this.entryCheckpoint = undefined
        this.line = this.readyLine
        resolve({
          registers: await this.registers(),
          pc: 0x0801,
          checkpoint: entry,
          seq: 0,
          cause: 'checkpoint',
          source: 'entry'
        })
        return
      }
      this.line = this.conditionLine
      resolve({
        registers: await this.registers(),
        pc: 0x0801,
        checkpoint: this.nextCheckpoint,
        seq: 0,
        cause: 'checkpoint',
        source: 'target-checkpoint'
      })
    }
  }

  waitForStop(timeoutMs = 10_000): Promise<StopInfo> {
    return new Promise<StopInfo>((resolve, reject) => {
      this.pending = resolve
      this.timeoutMs = setTimeout(() => {
        this.pending = undefined
        reject(new Error(`VICE did not stop within ${timeoutMs} ms.`))
      }, 1000)
    })
  }

  async registers(): Promise<ViceRegisterMap> {
    return { PC: 0x0801, A: 7, X: 0, Y: 0, SP: 0xff, FL: 0, LIN: this.line, CYC: 0 }
  }

  async readMemory(start: number, end: number): Promise<number[]> {
    if (this.readFailure) throw this.readFailure
    return actualMemoryBytes(start, end)
  }

  readonly screenshotCrops: Array<string | undefined> = []

  async refreshScreenshot(options?: { crop?: 'legacy' | 'standard' }): Promise<string> {
    this.screenshotCalls += 1
    this.screenshotCrops.push(options?.crop)
    return `data:image/png;base64,${ACTUAL_SCREEN.toString('base64')}`
  }

  async setCheckpoint(): Promise<number> {
    this.nextCheckpoint += 1
    return this.nextCheckpoint
  }

  async setCondition(checkpoint: number, expression: string): Promise<void> {
    const match = /\$([0-9a-f]+)/i.exec(expression)
    if (match) this.conditionLine = Number.parseInt(match[1], 16)
    if (checkpoint !== this.nextCheckpoint) throw new Error('wrong checkpoint')
  }

  async removeBreakpoint(checkpoint: number): Promise<void> {
    this.removedCheckpoints.push(checkpoint)
    if (checkpoint === this.checkpoint) this.checkpoint = undefined
    if (checkpoint === this.entryCheckpoint) this.entryCheckpoint = undefined
  }

  async step(): Promise<void> {
    await Promise.resolve()
  }

  async undumpSnapshot(path: string): Promise<number> {
    this.undumpedPaths.push(path)
    this.line = 100
    return 0x0801
  }

  async getResource(name: string): Promise<ViceResource> {
    return this.resources.get(name) ?? { value: 0, type: 1 }
  }

  async setResource(name: string, value: string | number, type?: 0 | 1): Promise<void> {
    this.resources.set(name, { value, type: type ?? 1 })
  }

  async setJoyport(port: 1 | 2, value: number): Promise<void> {
    this.setJoyportCalls.push({ port, value })
  }

  async dumpSnapshot(): Promise<void> {
    await Promise.resolve()
  }

  get live(): boolean {
    return true
  }
}

function writeSnapshot(
  store: ArtifactStore,
  build: BuildIdentity,
  name = 'start',
  overrides: {
    machine?: string
    videoStandard?: 'PAL' | 'NTSC'
    bytes?: Buffer
    manifestOverrides?: Record<string, unknown>
  } = {}
): { vsfPath: string; manifestPath: string; bytes: Buffer; sha256: string } {
  const dir = join(store.root, 'snapshots')
  mkdirSync(dir, { recursive: true })
  const bytes = overrides.bytes ?? Buffer.from('VSF-SNAPSHOT')
  const sha256 = sha256Hex(bytes)
  const vsfPath = join(dir, `${name}.vsf`)
  const manifestPath = join(dir, `${name}.json`)
  writeFileSync(vsfPath, bytes)
  const manifest = {
    schema: 1,
    name,
    file: `${name}.vsf`,
    bytes: bytes.length,
    sha256,
    createdAt: '2026-01-01T00:00:00.000Z',
    machine: overrides.machine ?? build.machine,
    videoStandard: overrides.videoStandard ?? 'PAL',
    build,
    loadingMethod: 'prg',
    ...overrides.manifestOverrides
  }
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  return { vsfPath, manifestPath, bytes, sha256 }
}

interface TimingShape {
  cycles: number
  frame: number
  rasterLine: number
  rasterCycle: number
  videoStandard: 'PAL' | 'NTSC'
  cyclesPerLine: number
  linesPerFrame: number
  frameBoundaryLine: number
  atFrameBoundary: boolean
}

interface FrameAdvanceShape {
  completed: boolean
  from: TimingShape
  to: TimingShape
  framesAdvanced: number
  cyclesDelta: number
  cyclesPerFrame: number | null
  boundaryLine: number
}

type AsyncMockFn<Args extends unknown[], Result> = ((...args: Args) => Promise<Result>) & {
  mockImplementationOnce: (fn: (...args: Args) => Promise<Result>) => unknown
  mockImplementation: (fn: (...args: Args) => Promise<Result>) => unknown
}

interface Observer {
  onBeforeJoystick?: (event: unknown) => Promise<void> | void
  onJoystick?: (event: unknown) => Promise<void> | void
  onJoystickFailure?: (event: unknown) => Promise<void> | void
  onFrameAdvance?: (event: unknown) => Promise<void> | void
}

interface Harness {
  base: string
  projectDir: string
  store: ArtifactStore
  vice: EventEmitter & {
    state: 'idle' | 'starting' | 'running' | 'stopped' | 'error'
    runningBuild?: BuildIdentity
    lastOptions?: { machine?: MachineId; model?: string }
    live: boolean
    textAvailable: boolean
    stateGeneration: number
    stop: (...args: unknown[]) => Promise<unknown>
    pause: (...args: unknown[]) => Promise<unknown>
    run: (...args: unknown[]) => Promise<unknown>
    readMemory: (...args: unknown[]) => Promise<number[]>
    registers: (...args: unknown[]) => Promise<Record<string, number>>
    refreshScreenshot: (...args: unknown[]) => Promise<string>
  }
  control: {
    frame: number
    boundaryLine: number
    machine: MachineId
    videoStandard: 'PAL' | 'NTSC'
    timing: AsyncMockFn<[], TimingShape>
    frameAdvance: AsyncMockFn<
      [{ count: number; align?: boolean; resume?: boolean; boundaryLine?: number }],
      FrameAdvanceShape
    >
    joystick: AsyncMockFn<
      [{ port: 1 | 2; action: string; mask?: number }],
      { mask: number; position: TimingShape }
    >
    loadSnapshot: AsyncMockFn<
      [{ path?: string; force?: boolean; allowBuildMismatch?: boolean }],
      {
        pc: number
        position: TimingShape
        rearmed: number
        warnings: string[]
        manifest: Record<string, unknown>
      }
    >
    setInputObserver: ((observer: Observer | undefined) => void) & {
      mock: { calls: unknown[][] }
    }
    observer?: Observer
  }
  session: McpSession
  context: McpToolContext
  permissions: Set<string>
  lastBuild: BuildResult | undefined
  sessions: FakeTempSession[]
  tool: ReturnType<typeof inputReplayTool>
}

function makeHarness(
  options: {
    state?: 'idle' | 'starting' | 'running' | 'stopped' | 'error'
    atFrameBoundary?: boolean
    build?: BuildIdentity
    machine?: MachineId
    videoStandard?: 'PAL' | 'NTSC'
    model?: string
    keyboard?: ReplayKeyboardBackend
    sessionFactory?: () => FakeTempSession
    projectDir?: string
  } = {}
): Harness {
  const machine = options.machine ?? 'c64'
  const videoStandard = options.videoStandard ?? 'PAL'
  const base = tempDir()
  const projectDir = options.projectDir ?? join(base, 'project')
  mkdirSync(projectDir, { recursive: true })
  const store = new ArtifactStore({
    projectDir,
    root: join(base, 'artifacts'),
    projectWrite: true
  })
  const permissions = new Set<string>(['read', 'write', 'emulator-control', 'emulator-write'])
  const vice = Object.assign(new EventEmitter(), {
    state: options.state ?? ('running' as const),
    runningBuild: options.build,
    lastOptions: {
      machine,
      ...(options.model !== undefined ? { model: options.model } : {})
    },
    live: true,
    textAvailable: true,
    stateGeneration: 0,
    stop: vi.fn(async () => undefined),
    pause: vi.fn(async () => undefined),
    run: vi.fn(async () => undefined),
    readMemory: vi.fn(async (start: number, end: number) => actualMemoryBytes(start, end)),
    registers: vi.fn(async () => ({ PC: 0x0801, A: 7 })),
    refreshScreenshot: vi.fn(
      async () => `data:image/png;base64,${ACTUAL_SCREEN.toString('base64')}`
    )
  }) as unknown as Harness['vice']
  const control: Harness['control'] = {
    frame: 0,
    boundaryLine: 250,
    machine,
    videoStandard,
    timing: vi.fn(async () => ({
      cycles: 0,
      frame: control.frame,
      rasterLine: options.atFrameBoundary === false ? 120 : 250,
      rasterCycle: 0,
      videoStandard,
      cyclesPerLine: 63,
      linesPerFrame: 312,
      frameBoundaryLine: 250,
      atFrameBoundary: options.atFrameBoundary !== false
    })) as unknown as Harness['control']['timing'],
    frameAdvance: vi.fn(async (opts: { count: number }) => {
      control.frame += opts.count
      return {
        completed: true,
        from: await control.timing(),
        to: await control.timing(),
        framesAdvanced: opts.count,
        cyclesDelta: 0,
        cyclesPerFrame: 19656,
        boundaryLine: 250
      }
    }) as unknown as Harness['control']['frameAdvance'],
    joystick: vi.fn(async (opts: { port: number; action: string; mask?: number }) => ({
      mask: opts.mask ?? 0,
      position: await control.timing()
    })) as unknown as Harness['control']['joystick'],
    loadSnapshot: vi.fn(async () => ({
      pc: 0x0801,
      position: await control.timing(),
      rearmed: 0,
      warnings: [],
      manifest: {
        name: 'start',
        path: '',
        bytes: 0,
        sha256: '',
        manifestPath: '',
        createdAt: '2026-01-01T00:00:00.000Z',
        machine,
        videoStandard,
        projectDir
      }
    })) as unknown as Harness['control']['loadSnapshot'],
    setInputObserver: vi.fn((observer) => {
      control.observer = observer
    })
  }
  const session = {
    vice,
    control,
    artifacts: store,
    config: { schemaVersion: 1, name: 'demo', machine, toolchain: '64tass' },
    videoStandard,
    headless: true,
    permissions,
    allows: (permission: string) => permissions.has(permission),
    withResume: vi.fn(async (fn: () => Promise<unknown>) => fn()),
    lastBuild: undefined as BuildResult | undefined
  } as unknown as McpSession
  const context: McpToolContext = {
    session,
    signal: new AbortController().signal,
    tools: new Map()
  }
  const sessions: FakeTempSession[] = []
  const deps: Partial<ReplayToolDeps> = {
    createSession: () => {
      const fake = options.sessionFactory ? options.sessionFactory() : new FakeTempSession()
      sessions.push(fake)
      return fake as unknown as ViceSession
    },
    now: () => new Date('2026-01-02T03:04:05.000Z'),
    ...(options.keyboard ? { keyboard: options.keyboard } : {})
  }
  const tool = inputReplayTool(deps)
  return {
    base,
    projectDir,
    store,
    vice,
    control,
    session,
    context,
    permissions,
    lastBuild: undefined,
    sessions,
    tool
  }
}

async function seedBuild(
  h: Harness,
  build: BuildIdentity,
  prg = makePrg()
): Promise<{ prgPath: string }> {
  const stored = await storeBuild(h.store, build, prg, { main: 0x0801 })
  return { prgPath: stored.prgPath }
}

async function runTool(h: Harness, args: unknown): Promise<unknown> {
  const parsed = h.tool.parse(args)
  return h.tool.execute(parsed, h.context)
}

async function startStoppedRecording(
  h: Harness,
  options: { id?: string; advance?: number; maxFrames?: number } = {}
): Promise<BuildIdentity> {
  const build = makeBuild(h.projectDir)
  await seedBuild(h, build)
  h.vice.runningBuild = build
  h.vice.state = 'running'
  await runTool(h, {
    action: 'record_start',
    id: options.id ?? 'rec',
    ...(options.maxFrames !== undefined ? { maxFrames: options.maxFrames } : {})
  })
  h.vice.state = 'stopped'
  const advance = options.advance ?? 2
  h.control.frame = advance
  if (advance > 0) {
    await h.control.observer?.onFrameAdvance?.({
      framesAdvanced: advance,
      frameBefore: 0,
      frameAfter: advance
    })
  }
  return build
}

function deferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
} {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function waitForFile(path: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (existsSync(path)) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`Timed out waiting for ${path}.`)
}

describe('input_replay tool metadata', () => {
  test('is a read tool with bounded action schemas and a short description', () => {
    const tool = inputReplayTool()
    expect(tool.name).toBe('input_replay')
    expect(tool.permission).toBe('read')
    expect(tool.description.trim().length).toBeGreaterThan(0)
    expect(tool.description.length).toBeLessThanOrEqual(200)
    expect(tool.parameters).toMatchObject({
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'record_start',
            'record_stop',
            'record_checkpoint',
            'list',
            'play',
            'verify',
            'delete'
          ]
        }
      }
    })
  })

  test('parses each action and rejects invalid options', () => {
    const tool = inputReplayTool()
    expect(tool.parse({ action: 'list' })).toEqual({ action: 'list' })
    expect(tool.parse({ action: 'play', id: 'demo' })).toMatchObject({
      action: 'play',
      id: 'demo',
      target: 'isolated'
    })
    expect(tool.parse({ action: 'verify', id: 'demo', force: true })).toMatchObject({
      action: 'verify',
      force: true
    })
    expect(() => tool.parse({ action: 'play', id: '../x' })).toThrow(/id/i)
    expect(() => tool.parse({ action: 'record_start', name: 'bad/name' })).toThrow(/name/i)
    expect(tool.parse({ action: 'play', id: 'demo' })).toMatchObject({ source: 'auto' })
    expect(tool.parse({ action: 'play', id: 'demo', source: 'auto' })).toMatchObject({
      source: 'auto'
    })
    expect(() => tool.parse({ action: 'play', id: 'demo', extra: true })).toThrow()
    expect(() => tool.parse({ action: 'record_start', maxFrames: 0 })).toThrow()
    expect(() => tool.parse({ action: 'verify', id: 'demo', source: 'build_id' })).toThrow(
      /buildId/i
    )
    for (const source of ['replay', 'last_build', 'running'] as const) {
      expect(
        () => tool.parse({ action: 'play', id: 'demo', source, buildId: 'abc' }),
        source
      ).toThrow(/buildId|source/i)
      expect(
        () => tool.parse({ action: 'verify', id: 'demo', source, buildId: 'abc' }),
        source
      ).toThrow(/buildId|source/i)
    }
    expect(
      tool.parse({ action: 'verify', id: 'demo', source: 'build_id', buildId: 'abc' })
    ).toMatchObject({ source: 'build_id', buildId: 'abc' })
  })

  test('parses record_start target and record_stop id with updated schema descriptions', () => {
    const tool = inputReplayTool()
    expect(tool.parse({ action: 'record_start' })).toEqual({ action: 'record_start' })
    expect(tool.parse({ action: 'record_start', target: 'primary' })).toEqual({
      action: 'record_start',
      target: 'primary'
    })
    expect(tool.parse({ action: 'record_start', target: 'isolated' })).toEqual({
      action: 'record_start',
      target: 'isolated'
    })
    expect(tool.parse({ action: 'record_stop' })).toEqual({ action: 'record_stop' })
    expect(tool.parse({ action: 'record_stop', id: 'rec' })).toEqual({
      action: 'record_stop',
      id: 'rec'
    })
    const properties = tool.parameters.properties as Record<string, Record<string, unknown>>
    expect(properties.action?.description).toMatch(/record_start/)
    expect(properties.action?.description).toMatch(/record_stop/)
    expect(properties.id?.description).toMatch(/record_stop/)
    expect(properties.id?.description).toMatch(/base id/i)
    expect(properties.id?.description).toMatch(/collision suffix/i)
    expect(properties.target?.description).toMatch(/record_start/)
    expect(properties.target?.description).toMatch(/play\/verify/)
    expect(properties.target?.description).toMatch(/isolated/)
    expect(properties.target).not.toHaveProperty('default')
  })

  test('rejects wrong-action and unknown fields with actionable action-specific errors', () => {
    const tool = inputReplayTool()
    expect(() => tool.parse({ action: 'record_start', exportPath: 'out.json' })).toThrow(
      /record_start.*exportPath.*allowed fields/i
    )
    expect(() => tool.parse({ action: 'record_stop', target: 'primary' })).toThrow(
      /record_stop.*target.*allowed fields/i
    )
    expect(() => tool.parse({ action: 'play', id: 'demo', name: 'Nope' })).toThrow(
      /play.*name.*allowed fields/i
    )
    expect(() => tool.parse({ action: 'verify', id: 'demo', snapshot: 'x' })).toThrow(
      /verify.*snapshot.*allowed fields/i
    )
    expect(() => tool.parse({ action: 'list', id: 'demo' })).toThrow(/list.*id.*allowed fields/i)
    expect(() => tool.parse({ action: 'delete', id: 'demo', force: true })).toThrow(
      /delete.*force.*allowed fields/i
    )
    expect(() => tool.parse({ action: 'record_start', target: 'other' })).toThrow(/target/i)
    expect(() => tool.parse({ action: 'record_stop', id: '../bad' })).toThrow(/id/i)
  })
})

describe('input_replay permissions and flag wording', () => {
  const controlCases = [
    { action: 'record_start' },
    { action: 'record_stop' },
    { action: 'play', id: 'demo' },
    { action: 'verify', id: 'demo' }
  ] as const

  test.each(controlCases)(
    '$action requires emulator-control with the exact flag guidance',
    async (args) => {
      const h = makeHarness()
      h.permissions.clear()
      h.permissions.add('read')
      await expect(runTool(h, args)).rejects.toThrow(
        /; start the server with --emulator-control or --agent\.$/
      )
    }
  )

  test('delete requires write with the exact flag guidance', async () => {
    const h = makeHarness()
    h.permissions.clear()
    h.permissions.add('read')
    await expect(runTool(h, { action: 'delete', id: 'demo' })).rejects.toThrow(
      /; start the server with --project-write\.$/
    )
  })

  test('project export requires write with the exact flag guidance', async () => {
    const h = makeHarness({
      build: makeBuild(join(tempDir(), 'project'))
    })
    await seedBuild(h, h.vice.runningBuild as BuildIdentity)
    await runTool(h, { action: 'record_start', id: 'rec' })
    const control = h.control.observer
    await control?.onJoystick?.({
      port: 2,
      action: 'set',
      mask: 1,
      frameBefore: 0,
      frameAfter: 0
    })
    h.permissions.delete('write')
    await expect(runTool(h, { action: 'record_stop', exportPath: 'replay.json' })).rejects.toThrow(
      /; start the server with --project-write\.$/
    )
  })

  test('snapshot replay requires emulator-write before touching the emulator', async () => {
    const h = makeHarness()
    const build = makeBuild(h.projectDir)
    await seedBuild(h, build)
    const snap = writeSnapshot(h.store, build)
    await writeReplayArtifact(
      h.store,
      makeReplay(build, {
        id: 'snap',
        start: {
          kind: 'snapshot',
          snapshot: 'start',
          snapshotSha256: snap.sha256,
          snapshotBuildId: build.buildId
        }
      })
    )
    h.permissions.delete('emulator-write')
    for (const action of ['play', 'verify'] as const) {
      await expect(runTool(h, { action, id: 'snap' })).rejects.toThrow(
        /; start the server with --full or --agent\.$/
      )
    }
    expect(h.sessions).toHaveLength(0)
  })

  test('list works with read permission only', async () => {
    const h = makeHarness()
    h.permissions.clear()
    h.permissions.add('read')
    await expect(runTool(h, { action: 'list' })).resolves.toMatchObject({ action: 'list' })
  })
})

describe('input_replay recording', () => {
  test('record_start requires a running emulator, verified build identity and boundary position', async () => {
    const h = makeHarness({ state: 'stopped' })
    await expect(runTool(h, { action: 'record_start' })).rejects.toThrow(/running|stopped/i)

    const h2 = makeHarness({ state: 'running', atFrameBoundary: false })
    // A verified build is still required first.
    await expect(runTool(h2, { action: 'record_start' })).rejects.toThrow(/build/i)

    const build = makeBuild(h2.projectDir)
    await seedBuild(h2, build)
    h2.vice.runningBuild = build
    h2.control.frameAdvance.mockImplementationOnce(async () => {
      h2.control.frame = 0
      return {
        completed: true,
        from: await h2.control.timing(),
        to: await h2.control.timing(),
        framesAdvanced: 0,
        cyclesDelta: 0,
        cyclesPerFrame: 0,
        boundaryLine: 250
      }
    })
    h2.control.timing.mockImplementation(async () => ({
      cycles: 0,
      frame: h2.control.frame,
      rasterLine: 250,
      rasterCycle: 0,
      videoStandard: 'PAL' as const,
      cyclesPerLine: 63,
      linesPerFrame: 312,
      frameBoundaryLine: 250,
      atFrameBoundary: true
    }))
    const started = await runTool(h2, { action: 'record_start', id: 'rec', name: 'Rec' })
    expect(started).toMatchObject({
      action: 'record_start',
      recording: true,
      id: 'rec',
      name: 'Rec',
      build: { buildId: build.buildId },
      serverVersion: '4.0.2',
      machine: 'c64',
      videoStandard: 'PAL',
      boundaryLine: 250
    })

    const h3 = makeHarness({ state: 'running' })
    await expect(runTool(h3, { action: 'record_start' })).rejects.toThrow(/build/i)
  })

  test('rejects an already active recording and a corrupt build artifact', async () => {
    const h = makeHarness()
    const build = makeBuild(h.projectDir)
    const { prgPath } = await seedBuild(h, build)
    h.vice.runningBuild = build
    await runTool(h, { action: 'record_start', id: 'one' })
    await expect(runTool(h, { action: 'record_start', id: 'two' })).rejects.toThrow(/already/i)
    await runTool(h, { action: 'record_stop' })

    const storePrg = join(h.store.root, 'builds', build.buildId, 'main.prg')
    writeFileSync(storePrg, Buffer.from('corrupt'))
    await expect(runTool(h, { action: 'record_start' })).rejects.toThrow(/corrupt|hash/i)
    expect(prgPath).toContain(build.buildId)
  })

  test('record_start rejects target isolated before side effects and accepts primary like default', async () => {
    const h = makeHarness()
    const build = makeBuild(h.projectDir)
    await seedBuild(h, build)
    h.vice.runningBuild = build
    const observerCalls = h.control.setInputObserver.mock.calls.length
    await expect(
      runTool(h, { action: 'record_start', id: 'iso', target: 'isolated' })
    ).rejects.toThrow(
      'Input replay record_start records the live primary session; omit target or use target "primary".'
    )
    expect(h.control.setInputObserver.mock.calls.length).toBe(observerCalls)
    expect(h.vice.listenerCount(VICE_BUILD_CHANGE_EVENT)).toBe(0)
    expect(h.vice.listenerCount(VICE_EMULATOR_CHANGE_EVENT)).toBe(0)
    expect(existsSync(join(h.store.root, 'replays'))).toBe(false)

    const started = await runTool(h, {
      action: 'record_start',
      id: 'prim',
      target: 'primary'
    })
    expect(started).toMatchObject({ action: 'record_start', recording: true, id: 'prim' })
    await expect(
      runTool(h, { action: 'record_start', id: 'iso', target: 'isolated' })
    ).rejects.toThrow(
      'Input replay record_start records the live primary session; omit target or use target "primary".'
    )
    const stopped = (await runTool(h, { action: 'record_stop', id: 'prim' })) as Record<
      string,
      unknown
    >
    expect(stopped).toMatchObject({ action: 'record_stop', id: 'prim' })
  })

  test('record_stop id mismatch names the active base id and leaves recording active without side effects', async () => {
    const h = makeHarness()
    const build = makeBuild(h.projectDir)
    await seedBuild(h, build)
    h.vice.runningBuild = build
    await runTool(h, { action: 'record_start', id: 'rec' })
    h.permissions.delete('write')
    await expect(
      runTool(h, {
        action: 'record_stop',
        id: 'other',
        exportPath: 'replays/out.json'
      })
    ).rejects.toThrow(/Input replay record_stop id "other".*active.*base id "rec"/i)
    expect(existsSync(join(h.projectDir, 'replays', 'out.json'))).toBe(false)
    await h.control.observer?.onJoystick?.({
      port: 2,
      action: 'set',
      mask: 1,
      frameBefore: 0,
      frameAfter: 0
    })
    h.control.frame = 1
    await h.control.observer?.onFrameAdvance?.({
      framesAdvanced: 1,
      frameBefore: 0,
      frameAfter: 1
    })
    expect(h.control.setInputObserver).toHaveBeenLastCalledWith(expect.anything())
    await expect(runTool(h, { action: 'record_stop', id: 'rec-2' })).rejects.toThrow(
      /active.*base id "rec"/i
    )
    const stopped = (await runTool(h, { action: 'record_stop', id: 'rec' })) as Record<
      string,
      unknown
    >
    expect(stopped).toMatchObject({
      action: 'record_stop',
      id: 'rec',
      frames: 1,
      eventCount: 1
    })
    expect(existsSync(join(h.projectDir, 'replays', 'out.json'))).toBe(false)
  })

  test('record_stop validates active/id before export permission and uses base id with collision suffix', async () => {
    const noActive = makeHarness()
    noActive.permissions.delete('write')
    await expect(
      runTool(noActive, { action: 'record_stop', exportPath: 'replays/out.json' })
    ).rejects.toThrow(/No input replay recording is active/i)

    const h = makeHarness()
    const build = makeBuild(h.projectDir)
    await seedBuild(h, build)
    h.vice.runningBuild = build
    await writeReplayArtifact(h.store, makeReplay(build, { id: 'rec', name: 'Existing' }))
    await runTool(h, { action: 'record_start', id: 'rec' })
    await expect(runTool(h, { action: 'record_stop', id: 'rec-2' })).rejects.toThrow(
      /active.*base id "rec"/i
    )
    const stopped = (await runTool(h, { action: 'record_stop', id: 'rec' })) as Record<
      string,
      unknown
    >
    expect(stopped).toMatchObject({ action: 'record_stop', id: 'rec-2' })
    expect(existsSync(join(h.store.root, 'replays', 'rec-2.json'))).toBe(true)
    expect(existsSync(join(h.store.root, 'replays', 'rec.json'))).toBe(true)
  })

  test('records control observer events and writes atomically with metadata', async () => {
    const h = makeHarness()
    const build = makeBuild(h.projectDir)
    await seedBuild(h, build)
    h.vice.runningBuild = build
    await runTool(h, { action: 'record_start', id: 'rec', name: 'Rec' })
    const observer = h.control.observer
    expect(h.control.setInputObserver).toHaveBeenCalled()
    await observer?.onJoystick?.({
      port: 2,
      action: 'press',
      mask: 16,
      frames: 2,
      frameBefore: 0,
      frameAfter: 2
    })
    h.control.frame = 2
    await observer?.onFrameAdvance?.({ framesAdvanced: 2, frameBefore: 2, frameAfter: 4 })
    h.control.frame = 4
    const stopped = (await runTool(h, { action: 'record_stop' })) as Record<string, unknown>
    expect(stopped).toMatchObject({
      action: 'record_stop',
      id: 'rec',
      name: 'Rec',
      frames: 4,
      eventCount: 2,
      build: { buildId: build.buildId },
      serverVersion: '4.0.2',
      autoStopped: false,
      reason: 'user'
    })
    expect(stopped.path).toBe(join(h.store.root, 'replays', 'rec.json'))
    expect(existsSync(stopped.path as string)).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(stopped.path as string).mode & 0o777).toBe(0o600)
    }
    expect(h.control.setInputObserver).toHaveBeenLastCalledWith(undefined)
    const stored = JSON.parse(readFileSync(stopped.path as string, 'utf8')) as InputReplay
    expect(stored.events.map((event) => `${event.action}:${event.frame}`)).toEqual([
      'press:0',
      'release:2'
    ])
    expect(stored.frames).toBe(4)
  })

  test('auto-stops on session stop, build change, max frames and max events', async () => {
    for (const scenario of ['session-stop', 'build-change', 'max-frames', 'max-events'] as const) {
      const h = makeHarness()
      const build = makeBuild(h.projectDir)
      await seedBuild(h, build)
      h.vice.runningBuild = build
      const startArgs: Record<string, unknown> = { action: 'record_start', id: `rec-${scenario}` }
      if (scenario === 'max-frames') startArgs.maxFrames = 2
      if (scenario === 'max-events') startArgs.maxEvents = 1
      await runTool(h, startArgs)

      if (scenario === 'session-stop') {
        h.vice.emit(VICE_EMULATOR_CHANGE_EVENT)
      } else if (scenario === 'build-change') {
        h.vice.emit(VICE_BUILD_CHANGE_EVENT)
      } else if (scenario === 'max-frames') {
        await h.control.observer?.onFrameAdvance?.({
          framesAdvanced: 3,
          frameBefore: 0,
          frameAfter: 3
        })
        h.control.frame = 3
      } else {
        await h.control.observer?.onJoystick?.({
          port: 2,
          action: 'set',
          mask: 1,
          frameBefore: 0,
          frameAfter: 0
        })
      }

      const stopped = (await runTool(h, { action: 'record_stop' })) as Record<string, unknown>
      expect(stopped.autoStopped, scenario).toBe(true)
      expect(String(stopped.reason)).toContain(scenario.replace('session-stop', 'session'))
      if (scenario === 'max-frames') expect(stopped.frames).toBe(2)
      if (scenario === 'max-events') expect(stopped.eventCount).toBe(1)
      expect(
        existsSync(join(h.store.root, 'replays', String(stopped.id) + '.json')),
        scenario
      ).toBe(true)
    }
  })

  test('record_start with snapshot records verified origin metadata and rejects context mismatches', async () => {
    const h = makeHarness()
    const build = makeBuild(h.projectDir)
    await seedBuild(h, build)
    h.vice.runningBuild = build
    const snap = writeSnapshot(h.store, build)

    const started = (await runTool(h, {
      action: 'record_start',
      id: 'snap-rec',
      snapshot: 'start'
    })) as { warnings?: string[] }
    expect(started).toMatchObject({ action: 'record_start', recording: true, id: 'snap-rec' })
    expect(Array.isArray(started.warnings)).toBe(true)
    expect((started.warnings ?? []).join(' ')).toMatch(/sidModel/i)
    expect((started.warnings ?? []).join(' ')).toMatch(/viceVersion/i)
    const stopped = (await runTool(h, { action: 'record_stop' })) as { path: string }
    const stored = JSON.parse(readFileSync(stopped.path, 'utf8')) as InputReplay
    expect(stored.start).toEqual({
      kind: 'snapshot',
      snapshot: 'start',
      snapshotSha256: snap.sha256,
      snapshotBuildId: build.buildId
    })

    writeSnapshot(h.store, build, 'model-mismatch', {
      manifestOverrides: { model: 'c64c' }
    })
    h.vice.lastOptions = { machine: 'c64', model: 'c64' }
    await expect(
      runTool(h, { action: 'record_start', id: 'bad-model', snapshot: 'model-mismatch' })
    ).rejects.toThrow(/model/i)

    const other = makeBuild(h.projectDir, { prg: makePrg(0x11) })
    writeSnapshot(h.store, other, 'build-mismatch')
    await expect(
      runTool(h, { action: 'record_start', id: 'bad-build', snapshot: 'build-mismatch' })
    ).rejects.toThrow(/build/i)
  })

  test('detaches recorder hooks when an auto-stop write is rejected', async () => {
    const h = makeHarness()
    const build = makeBuild(h.projectDir)
    await seedBuild(h, build)
    h.vice.runningBuild = build
    const outside = tempDir('cs-replay-hook-outside-')
    mkdirSync(h.store.root, { recursive: true })
    symlinkSync(outside, join(h.store.root, 'replays'))

    await runTool(h, { action: 'record_start', id: 'rejected-write', maxEvents: 1 })
    expect(h.vice.listenerCount(VICE_BUILD_CHANGE_EVENT)).toBe(1)
    await expect(
      Promise.resolve(
        h.control.observer?.onJoystick?.({
          port: 2,
          action: 'set',
          mask: 1,
          frameBefore: 0,
          frameAfter: 0
        })
      )
    ).rejects.toThrow(/symlink|replays/i)
    expect(h.control.setInputObserver).toHaveBeenLastCalledWith(undefined)
    expect(h.vice.listenerCount(VICE_BUILD_CHANGE_EVENT)).toBe(0)
    expect(h.vice.listenerCount(VICE_EMULATOR_CHANGE_EVENT)).toBe(0)
    expect(h.vice.listenerCount(VICE_SESSION_EVENT)).toBe(0)
  })

  test('project export refuses existing, symlinked or raced targets without clobbering', async () => {
    const h = makeHarness()
    const build = makeBuild(h.projectDir)
    await seedBuild(h, build)
    h.vice.runningBuild = build
    const exportDir = join(h.projectDir, 'replays')
    mkdirSync(exportDir, { recursive: true })
    const taken = join(exportDir, 'taken.json')
    writeFileSync(taken, 'keep-me')

    await runTool(h, { action: 'record_start', id: 'export-once' })
    await expect(
      runTool(h, { action: 'record_stop', exportPath: 'replays/taken.json' })
    ).rejects.toThrow(/exists/i)
    expect(readFileSync(taken, 'utf8')).toBe('keep-me')
    await runTool(h, { action: 'record_stop' })

    const outside = tempDir('cs-replay-export-outside-')
    const outsideFile = join(outside, 'outside.json')
    writeFileSync(outsideFile, 'outside-safe')
    symlinkSync(outsideFile, join(exportDir, 'link.json'))
    await runTool(h, { action: 'record_start', id: 'export-link' })
    await expect(
      runTool(h, { action: 'record_stop', exportPath: 'replays/link.json' })
    ).rejects.toThrow(/exists|outside|symlink/i)
    expect(readFileSync(outsideFile, 'utf8')).toBe('outside-safe')
    await runTool(h, { action: 'record_stop' })
  })

  test('concurrent project exports to one path let exactly one win without clobbering', async () => {
    const sharedProject = join(tempDir('cs-replay-export-race-'), 'project')
    const h1 = makeHarness({ projectDir: sharedProject })
    const h2 = makeHarness({ projectDir: sharedProject })
    const build = makeBuild(sharedProject)
    await seedBuild(h1, build)
    await seedBuild(h2, build)
    h1.vice.runningBuild = build
    h2.vice.runningBuild = build
    mkdirSync(join(sharedProject, 'replays'), { recursive: true })
    await runTool(h1, { action: 'record_start', id: 'export-race-1' })
    await runTool(h2, { action: 'record_start', id: 'export-race-2' })
    const results = await Promise.allSettled([
      runTool(h1, { action: 'record_stop', exportPath: 'replays/race.json' }),
      runTool(h2, { action: 'record_stop', exportPath: 'replays/race.json' })
    ])
    const won = results.filter(
      (result): result is PromiseFulfilledResult<unknown> => result.status === 'fulfilled'
    )
    const lost = results.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected'
    )
    expect(won).toHaveLength(1)
    expect(lost).toHaveLength(1)
    expect(String(lost[0]?.reason)).toMatch(/already exists/i)
    const exported = join(sharedProject, 'replays', 'race.json')
    expect(JSON.parse(readFileSync(exported, 'utf8'))).toMatchObject({
      id: results[0]?.status === 'fulfilled' ? 'export-race-1' : 'export-race-2'
    })
    expect(readdirSync(join(sharedProject, 'replays'))).toEqual(['race.json'])
  })

  test('keeps colliding names and ids safe and supports confined project export', async () => {
    const h = makeHarness()
    const build = makeBuild(h.projectDir)
    await seedBuild(h, build)
    h.vice.runningBuild = build
    await writeReplayArtifact(h.store, makeReplay(build, { id: 'rec', name: 'Existing' }))
    const existingPath = join(h.store.root, 'replays', 'rec.json')
    const existingBytes = readFileSync(existingPath)

    await runTool(h, { action: 'record_start', id: 'rec', name: 'New' })
    const stopped = (await runTool(h, {
      action: 'record_stop',
      exportPath: 'replays/new.json'
    })) as {
      id: string
      path: string
      exportPath?: string
    }
    expect(stopped.id).toBe('rec-2')
    expect(readFileSync(existingPath).equals(existingBytes)).toBe(true)
    expect(stopped.exportPath).toBe(join(h.projectDir, 'replays', 'new.json'))
    expect(existsSync(stopped.exportPath as string)).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(stopped.exportPath as string).mode & 0o777).toBe(0o600)
    }
    expect(JSON.parse(readFileSync(stopped.exportPath as string, 'utf8'))).toMatchObject({
      id: 'rec-2',
      name: 'New'
    })

    await runTool(h, { action: 'record_start', id: 'third' })
    await expect(
      runTool(h, { action: 'record_stop', exportPath: '../escape.json' })
    ).rejects.toThrow(/outside|project/i)
    await runTool(h, { action: 'record_stop' })
  })
})

describe('input_replay list and delete', () => {
  test('lists metadata only and deletes with confinement checks', async () => {
    const h = makeHarness()
    const build = makeBuild(h.projectDir)
    await seedBuild(h, build)
    await writeReplayArtifact(h.store, makeReplay(build, { id: 'a', name: 'A' }))
    await writeReplayArtifact(h.store, makeReplay(build, { id: 'b', name: 'B' }))
    writeFileSync(join(h.store.root, 'replays', 'broken.json'), '{bad')

    const listed = (await runTool(h, { action: 'list' })) as {
      action: string
      count: number
      replays: Array<Record<string, unknown>>
      warnings: string[]
      serverVersion: string
    }
    expect(listed.action).toBe('list')
    expect(listed.serverVersion).toBe('4.0.2')
    expect(listed.count).toBe(2)
    expect(listed.replays.map((entry) => entry.id)).toEqual(['a', 'b'])
    expect(listed.warnings.join(' ')).toMatch(/broken|invalid/i)
    expect(listed.replays[0]).not.toHaveProperty('events')

    await expect(runTool(h, { action: 'delete', id: 'a' })).resolves.toMatchObject({
      action: 'delete',
      ok: true,
      id: 'a',
      deleted: true
    })
    expect(existsSync(join(h.store.root, 'replays', 'a.json'))).toBe(false)
    await expect(runTool(h, { action: 'delete', id: 'missing' })).rejects.toThrow(/not found/i)
    await expect(runTool(h, { action: 'delete', id: '../a' })).rejects.toThrow(/id/i)
  })

  test.skipIf(process.platform === 'win32')(
    'rejects symlinked replay files on delete',
    async () => {
      const h = makeHarness()
      const outside = tempDir('cs-replay-delete-outside-')
      const target = join(outside, 'target.json')
      writeFileSync(target, '{}')
      mkdirSync(join(h.store.root, 'replays'), { recursive: true })
      symlinkSync(target, join(h.store.root, 'replays', 'evil.json'))
      await expect(runTool(h, { action: 'delete', id: 'evil' })).rejects.toThrow(/symlink|outside/i)
      expect(existsSync(target)).toBe(true)
    }
  )
})

describe('input_replay isolated play and verify', () => {
  function memoryCheckpoint(overrides: Partial<ReplayCheckpoint> = {}): ReplayCheckpoint {
    return {
      frame: 2,
      memory: [{ start: 0, end: 3, sha256: actualMemoryHash(0, 3) }],
      screenSha256: actualScreenHash(),
      registers: { PC: 0x0801, A: 7 },
      ...overrides
    }
  }

  test('plays from the immutable build copy without touching the primary session', async () => {
    const h = makeHarness()
    const build = makeBuild(h.projectDir)
    const { prgPath } = await seedBuild(h, build)
    mkdirSync(join(h.projectDir, 'build'), { recursive: true })
    writeFileSync(join(h.projectDir, 'build', 'main.prg'), Buffer.from('mutated convenience'))
    const replay = makeReplay(build, {
      frames: 2,
      events: [
        { frame: 0, sequence: 0, type: 'joystick', port: 2, action: 'set', mask: 16 },
        { frame: 1, sequence: 1, type: 'joystick', port: 2, action: 'release' }
      ],
      checkpoints: [memoryCheckpoint()]
    })
    await writeReplayArtifact(h.store, replay)

    const played = (await runTool(h, { action: 'play', id: 'demo' })) as Record<string, unknown>
    expect(played).toMatchObject({
      action: 'play',
      ok: true,
      target: 'isolated',
      replayId: 'demo',
      framesRequested: 2,
      framesAdvanced: 2,
      eventsApplied: 2,
      build: { buildId: build.buildId },
      replayBuild: { buildId: build.buildId },
      candidateBuild: { buildId: build.buildId },
      buildMismatch: false,
      serverVersion: '4.0.2'
    })
    expect(h.sessions).toHaveLength(1)
    const temp = h.sessions[0] as FakeTempSession
    expect(temp.startOptions[0]).toMatchObject({
      machine: 'c64',
      prgPath,
      headless: true,
      textMonitor: false,
      videoStandard: 'pal',
      build: { buildId: build.buildId }
    })
    expect(temp.startOptions[0]?.buildStore).toBe(h.store)
    expect(temp.stopCalls).toBe(1)
    expect(temp.removedCheckpoints).toContain(900)
    expect(h.vice.stop).not.toHaveBeenCalled()
    expect(h.control.frameAdvance).not.toHaveBeenCalled()
    expect(h.control.joystick).not.toHaveBeenCalled()
    expect(h.control.loadSnapshot).not.toHaveBeenCalled()
  })

  test('propagates fresh resolvedEntry metadata into isolated runtime startup and warnings', async () => {
    const h = makeHarness()
    const build = makeBuild(h.projectDir)
    const { prgPath } = await seedBuild(h, build)
    const replay = makeReplay(build, {
      frames: 2,
      events: [],
      checkpoints: [memoryCheckpoint()]
    })
    await writeReplayArtifact(h.store, replay)
    ;(h.session as unknown as { lastBuild?: BuildResult }).lastBuild = {
      ok: true,
      problems: [],
      artifacts: { build, prg: prgPath },
      resolvedEntry: {
        address: 0x0801,
        source: 'main',
        warnings: ['fresh replay entry warning']
      }
    }

    const played = (await runTool(h, {
      action: 'play',
      id: 'demo',
      source: 'last_build',
      target: 'isolated'
    })) as { warnings: string[] }
    expect(h.sessions).toHaveLength(1)
    const temp = h.sessions[0] as FakeTempSession
    expect(temp.startOptions[0]).toMatchObject({
      runAddress: 0x0801,
      breakpointAddr: 0x0801
    })
    expect(played.warnings).toContain('fresh replay entry warning')
  })

  test('plays and verifies compact v2 loop replays with expanded event accounting', async () => {
    const h = makeHarness()
    const build = makeBuild(h.projectDir)
    await seedBuild(h, build)
    await writeReplayArtifact(
      h.store,
      makeReplay(build, {
        schemaVersion: 2,
        id: 'loop',
        cropMode: 'standard',
        frames: 8,
        events: [
          {
            frame: 0,
            sequence: 0,
            type: 'joystick',
            port: 2,
            action: 'press',
            mask: 24,
            frames: 2,
            repeat: 2,
            everyFrames: 4
          }
        ],
        checkpoints: [memoryCheckpoint({ frame: 8 })]
      })
    )
    const played = (await runTool(h, { action: 'play', id: 'loop' })) as Record<string, unknown>
    expect(played).toMatchObject({
      action: 'play',
      ok: true,
      framesRequested: 8,
      framesAdvanced: 8,
      eventsApplied: 4
    })
    const verified = (await runTool(h, { action: 'verify', id: 'loop' })) as Record<string, unknown>
    expect(verified).toMatchObject({
      action: 'verify',
      ok: true,
      passed: true,
      checkpointsChecked: 1,
      framesAdvanced: 8,
      eventsApplied: 4
    })
    expect(verified.firstMismatch).toBeUndefined()
    expect(h.sessions).toHaveLength(2)
    for (const temp of h.sessions) {
      expect(temp.stopCalls).toBe(1)
    }
  })

  test('refuses corrupt build artifacts before spawning VICE', async () => {
    const h = makeHarness()
    const build = makeBuild(h.projectDir)
    await seedBuild(h, build)
    await writeReplayArtifact(h.store, makeReplay(build))
    writeFileSync(join(h.store.root, 'builds', build.buildId, 'main.prg'), Buffer.from('corrupt'))
    await expect(runTool(h, { action: 'play', id: 'demo' })).rejects.toThrow(/corrupt|hash/i)
    expect(h.sessions).toHaveLength(0)
  })

  test('verify passes and returns deterministic mismatch fields for memory, screen and registers', async () => {
    const h = makeHarness()
    const build = makeBuild(h.projectDir)
    await seedBuild(h, build)

    await writeReplayArtifact(
      h.store,
      makeReplay(build, { id: 'pass', checkpoints: [memoryCheckpoint()] })
    )
    const passed = (await runTool(h, { action: 'verify', id: 'pass' })) as Record<string, unknown>
    expect(passed).toMatchObject({
      action: 'verify',
      ok: true,
      passed: true,
      checkpointsChecked: 1,
      mismatches: []
    })
    expect(passed.firstMismatch).toBeUndefined()

    await writeReplayArtifact(
      h.store,
      makeReplay(build, {
        id: 'mem-bad',
        checkpoints: [memoryCheckpoint({ memory: [{ start: 0, end: 3, sha256: '0'.repeat(64) }] })]
      })
    )
    const memBad = (await runTool(h, { action: 'verify', id: 'mem-bad' })) as Record<
      string,
      unknown
    >
    expect(memBad.ok).toBe(false)
    expect(memBad.firstMismatch).toMatchObject({
      frame: 2,
      checkpointIndex: 0,
      kind: 'memory',
      start: 0,
      end: 3,
      expected: '0'.repeat(64),
      actual: actualMemoryHash(0, 3)
    })

    await writeReplayArtifact(
      h.store,
      makeReplay(build, {
        id: 'screen-bad',
        checkpoints: [memoryCheckpoint({ screenSha256: '1'.repeat(64) })]
      })
    )
    const screenBad = (await runTool(h, { action: 'verify', id: 'screen-bad' })) as Record<
      string,
      unknown
    >
    expect(screenBad.ok).toBe(false)
    expect(screenBad.firstMismatch).toMatchObject({
      frame: 2,
      kind: 'screen',
      expected: '1'.repeat(64),
      actual: actualScreenHash()
    })

    await writeReplayArtifact(
      h.store,
      makeReplay(build, {
        id: 'reg-bad',
        checkpoints: [memoryCheckpoint({ registers: { A: 99, PC: 0x0801 } })]
      })
    )
    const regBad = (await runTool(h, { action: 'verify', id: 'reg-bad' })) as Record<
      string,
      unknown
    >
    expect(regBad.ok).toBe(false)
    expect(regBad.firstMismatch).toEqual({
      frame: 2,
      checkpointIndex: 0,
      kind: 'register',
      register: 'A',
      expected: 99,
      actual: 7
    })
  })

  test('rejects corrupted or invalid replays even with force', async () => {
    const h = makeHarness()
    const build = makeBuild(h.projectDir)
    await seedBuild(h, build)
    mkdirSync(join(h.store.root, 'replays'), { recursive: true })
    writeFileSync(join(h.store.root, 'replays', 'broken.json'), '{bad')
    await expect(runTool(h, { action: 'verify', id: 'broken', force: true })).rejects.toThrow(
      /JSON/i
    )
    expect(h.sessions).toHaveLength(0)

    await writeFileSync(
      join(h.store.root, 'replays', 'invalid.json'),
      JSON.stringify({ ...makeReplay(build), schemaVersion: 2 })
    )
    await expect(runTool(h, { action: 'verify', id: 'invalid', force: true })).rejects.toThrow(
      /schemaVersion|valid/i
    )
    expect(h.sessions).toHaveLength(0)

    writeFileSync(
      join(h.store.root, 'replays', 'oversized.json'),
      Buffer.alloc(MAX_REPLAY_JSON_BYTES + 1, 0x20)
    )
    await expect(runTool(h, { action: 'verify', id: 'oversized', force: true })).rejects.toThrow(
      /16 MB|limit/i
    )
    expect(h.sessions).toHaveLength(0)
  })

  test('warns and reports both identities on build mismatch; verify refuses unless allowed', async () => {
    const h = makeHarness()
    const buildA = makeBuild(h.projectDir, { prg: makePrg(0xea) })
    const buildB = makeBuild(h.projectDir, { prg: makePrg(0x11) })
    await seedBuild(h, buildA, makePrg(0xea))
    const storedB = await seedBuild(h, buildB, makePrg(0x11))
    await writeReplayArtifact(h.store, makeReplay(buildA, { id: 'mismatch' }))

    const played = (await runTool(h, {
      action: 'play',
      id: 'mismatch',
      buildId: buildB.buildId
    })) as {
      buildMismatch: boolean
      build: BuildIdentity
      replayBuild: BuildIdentity
      candidateBuild: BuildIdentity
      warnings: string[]
    }
    expect(played.buildMismatch).toBe(true)
    expect(played.build.buildId).toBe(buildB.buildId)
    expect(played.replayBuild.buildId).toBe(buildA.buildId)
    expect(played.candidateBuild.buildId).toBe(buildB.buildId)
    expect(played).not.toHaveProperty('buildUnknown')
    expect(played.warnings.join(' ')).toContain(buildA.buildId)
    expect(played.warnings.join(' ')).toContain(buildB.buildId)
    expect(h.sessions[0]?.startOptions[0]?.prgPath).toBe(storedB.prgPath)

    await expect(
      runTool(h, { action: 'verify', id: 'mismatch', buildId: buildB.buildId })
    ).rejects.toThrow(/build/i)
    await expect(
      runTool(h, { action: 'verify', id: 'mismatch', buildId: buildB.buildId })
    ).rejects.toThrow(buildA.buildId)
    expect(h.sessions).toHaveLength(1)

    const verified = (await runTool(h, {
      action: 'verify',
      id: 'mismatch',
      buildId: buildB.buildId,
      allowDifferentBuild: true,
      allowTimelineOnly: true
    })) as {
      buildMismatch: boolean
      ok: boolean
      replayBuild: BuildIdentity
      candidateBuild: BuildIdentity
    }
    expect(verified.buildMismatch).toBe(true)
    expect(verified.ok).toBe(true)
    expect(verified.replayBuild.buildId).toBe(buildA.buildId)
    expect(verified.candidateBuild.buildId).toBe(buildB.buildId)
  })

  test('accepts last_build as an explicit candidate source', async () => {
    const h = makeHarness()
    const buildA = makeBuild(h.projectDir, { prg: makePrg(0xea) })
    const buildB = makeBuild(h.projectDir, { prg: makePrg(0x11) })
    await seedBuild(h, buildA, makePrg(0xea))
    const storedB = await seedBuild(h, buildB, makePrg(0x11))
    await writeReplayArtifact(h.store, makeReplay(buildA, { id: 'last' }))
    const lastBuild: BuildResult = {
      ok: true,
      problems: [],
      artifacts: { build: buildB, prg: storedB.prgPath }
    }
    ;(h.session as unknown as { lastBuild?: BuildResult }).lastBuild = lastBuild
    const verified = (await runTool(h, {
      action: 'verify',
      id: 'last',
      source: 'last_build',
      force: true,
      allowTimelineOnly: true
    })) as { ok: boolean; build: BuildIdentity; buildMismatch: boolean }
    expect(verified.ok).toBe(true)
    expect(verified.build.buildId).toBe(buildB.buildId)
    expect(verified.buildMismatch).toBe(true)
  })

  test('rejects keyboard events with the capability error before spawning VICE', async () => {
    const h = makeHarness()
    const build = makeBuild(h.projectDir)
    await seedBuild(h, build)
    await writeReplayArtifact(
      h.store,
      makeReplay(build, {
        id: 'keys',
        frames: 1,
        events: [{ frame: 0, sequence: 0, type: 'keyboard', action: 'set', keys: ['A'] }]
      })
    )
    for (const action of ['play', 'verify'] as const) {
      await expect(runTool(h, { action, id: 'keys' })).rejects.toThrow(
        KEYBOARD_MATRIX_UNAVAILABLE_MESSAGE
      )
    }
    expect(h.sessions).toHaveLength(0)
  })

  test('uses an injected keyboard backend when available', async () => {
    const calls: string[] = []
    const keyboard: ReplayKeyboardBackend = {
      supported: true,
      async down(keys) {
        calls.push(`down:${keys.join(',')}`)
      },
      async up(keys) {
        calls.push(`up:${keys.join(',')}`)
      }
    }
    const h = makeHarness({ keyboard })
    const build = makeBuild(h.projectDir)
    await seedBuild(h, build)
    await writeReplayArtifact(
      h.store,
      makeReplay(build, {
        id: 'keys',
        frames: 1,
        events: [{ frame: 0, sequence: 0, type: 'keyboard', action: 'set', keys: ['A'] }]
      })
    )
    const played = (await runTool(h, { action: 'play', id: 'keys' })) as { ok: boolean }
    expect(played.ok).toBe(true)
    expect(calls).toEqual(['down:A', 'up:A'])
  })

  test('cleans held joystick inputs and stops the temporary emulator on errors', async () => {
    const h = makeHarness({
      sessionFactory: () => {
        const temp = new FakeTempSession()
        temp.readFailure = new Error('memory read exploded')
        return temp
      }
    })
    const build = makeBuild(h.projectDir)
    await seedBuild(h, build)
    await writeReplayArtifact(
      h.store,
      makeReplay(build, {
        id: 'boom',
        frames: 1,
        events: [{ frame: 0, sequence: 0, type: 'joystick', port: 2, action: 'set', mask: 16 }],
        checkpoints: [{ frame: 0, memory: [{ start: 0, end: 0, sha256: actualMemoryHash(0, 0) }] }]
      })
    )
    await expect(runTool(h, { action: 'verify', id: 'boom' })).rejects.toThrow(
      'memory read exploded'
    )
    const temp = h.sessions[0] as FakeTempSession
    expect(temp.setJoyportCalls).toEqual([
      { port: 2, value: ~16 & 0x1f },
      { port: 2, value: 0x1f }
    ])
    expect(temp.stopCalls).toBe(1)
    expect([...temp.resources.values()].some((resource) => resource.value === 37)).toBe(false)
  })
})

describe('input_replay snapshot origin', () => {
  test('restores a verified snapshot in an isolated temporary session', async () => {
    const h = makeHarness()
    const build = makeBuild(h.projectDir)
    await seedBuild(h, build)
    const snap = writeSnapshot(h.store, build)
    await writeReplayArtifact(
      h.store,
      makeReplay(build, {
        id: 'snap',
        start: {
          kind: 'snapshot',
          snapshot: 'start',
          snapshotSha256: snap.sha256,
          snapshotBuildId: build.buildId
        }
      })
    )
    const played = (await runTool(h, { action: 'play', id: 'snap' })) as Record<string, unknown>
    expect(played.ok).toBe(true)
    const temp = h.sessions[0] as FakeTempSession
    expect(temp.startOptions[0]?.prgPath).toBeUndefined()
    expect(temp.undumpedPaths).toEqual([snap.vsfPath])
    expect(temp.stopCalls).toBe(1)
  })

  test('refuses tampered, mismatched or missing snapshots and reports build mismatch policy', async () => {
    const h = makeHarness()
    const build = makeBuild(h.projectDir)
    const other = makeBuild(h.projectDir, { prg: makePrg(0x11) })
    await seedBuild(h, build)
    await seedBuild(h, other, makePrg(0x11))
    const snap = writeSnapshot(h.store, build)
    const base = makeReplay(build, {
      id: 'snap',
      start: {
        kind: 'snapshot',
        snapshot: 'start',
        snapshotSha256: snap.sha256,
        snapshotBuildId: build.buildId
      }
    })
    await writeReplayArtifact(h.store, base)

    // Tampered snapshot bytes are rejected even with force.
    writeFileSync(snap.vsfPath, Buffer.from('TAMPERED'))
    await expect(runTool(h, { action: 'verify', id: 'snap', force: true })).rejects.toThrow(
      /hash|sha|size/i
    )
    expect(h.sessions).toHaveLength(0)

    // Restore a valid file with a mismatching machine context.
    writeFileSync(snap.vsfPath, snap.bytes)
    writeSnapshot(h.store, build, 'start', { machine: 'c128' })
    await expect(runTool(h, { action: 'play', id: 'snap' })).rejects.toThrow(/machine/i)
    expect(h.sessions).toHaveLength(0)

    // A snapshot built from another build refuses strict verify and warns when allowed.
    writeSnapshot(h.store, other, 'start')
    await expect(runTool(h, { action: 'verify', id: 'snap' })).rejects.toThrow(/build/i)
    const allowed = (await runTool(h, {
      action: 'verify',
      id: 'snap',
      allowDifferentBuild: true,
      allowTimelineOnly: true
    })) as { ok: boolean; warnings: string[]; buildMismatch: boolean }
    expect(allowed.ok).toBe(true)
    expect(allowed.buildMismatch).toBe(true)
    expect(allowed.warnings.join(' ')).toContain(other.buildId)

    // Missing snapshot reference fails with a clear error.
    await writeReplayArtifact(
      h.store,
      makeReplay(build, {
        id: 'missing-snap',
        start: { kind: 'snapshot', snapshot: 'absent' }
      })
    )
    await expect(runTool(h, { action: 'play', id: 'missing-snap' })).rejects.toThrow(
      /not found|missing/i
    )
  })

  test('isolated snapshot replay refuses candidate machine and model mismatches unless forced and uses snapshot model fallback', async () => {
    const h = makeHarness()
    const build64 = makeBuild(h.projectDir)
    const build128 = makeBuild(h.projectDir, { prg: makePrg(0x11), machine: 'c128' })
    await seedBuild(h, build64)
    await seedBuild(h, build128, makePrg(0x11))
    const snap = writeSnapshot(h.store, build64)
    await writeReplayArtifact(
      h.store,
      makeReplay(build64, {
        id: 'snap-machine',
        start: {
          kind: 'snapshot',
          snapshot: 'start',
          snapshotSha256: snap.sha256,
          snapshotBuildId: build64.buildId
        }
      })
    )

    await expect(
      runTool(h, { action: 'play', id: 'snap-machine', buildId: build128.buildId })
    ).rejects.toThrow(/machine/i)
    expect(h.sessions).toHaveLength(0)

    const forced = (await runTool(h, {
      action: 'verify',
      id: 'snap-machine',
      buildId: build128.buildId,
      force: true,
      allowTimelineOnly: true
    })) as { ok: boolean; warnings: string[] }
    expect(forced.ok).toBe(true)
    expect(forced.warnings.join(' ')).toMatch(/machine/i)
    expect(forced.warnings.join(' ')).toMatch(/force/i)
    expect(h.sessions).toHaveLength(1)
    expect(h.sessions[0]?.startOptions[0]).toMatchObject({ machine: 'c128' })

    const h2 = makeHarness()
    const build = makeBuild(h2.projectDir)
    await seedBuild(h2, build)
    const modelSnap = writeSnapshot(h2.store, build, 'start', {
      manifestOverrides: { model: 'c64c' }
    })
    await writeReplayArtifact(
      h2.store,
      makeReplay(build, {
        id: 'snap-model-fallback',
        start: {
          kind: 'snapshot',
          snapshot: 'start',
          snapshotSha256: modelSnap.sha256,
          snapshotBuildId: build.buildId
        }
      })
    )
    const played = (await runTool(h2, { action: 'play', id: 'snap-model-fallback' })) as {
      ok: boolean
    }
    expect(played.ok).toBe(true)
    expect(h2.sessions[0]?.startOptions[0]).toMatchObject({ model: 'c64c' })

    const h3 = makeHarness()
    const build3 = makeBuild(h3.projectDir)
    await seedBuild(h3, build3)
    const mismatchSnap = writeSnapshot(h3.store, build3, 'start', {
      manifestOverrides: { model: 'c64c' }
    })
    await writeReplayArtifact(
      h3.store,
      makeReplay(build3, {
        id: 'snap-model-mismatch',
        model: 'c64',
        start: {
          kind: 'snapshot',
          snapshot: 'start',
          snapshotSha256: mismatchSnap.sha256,
          snapshotBuildId: build3.buildId
        }
      })
    )
    await expect(runTool(h3, { action: 'play', id: 'snap-model-mismatch' })).rejects.toThrow(
      /model/i
    )
    expect(h3.sessions).toHaveLength(0)
    const forcedModel = (await runTool(h3, {
      action: 'verify',
      id: 'snap-model-mismatch',
      force: true,
      allowTimelineOnly: true
    })) as { ok: boolean; warnings: string[] }
    expect(forcedModel.ok).toBe(true)
    expect(forcedModel.warnings.join(' ')).toMatch(/model/i)
    expect(h3.sessions[0]?.startOptions[0]).toMatchObject({ model: 'c64' })
  })

  test('primary snapshot replay validates actual machine, video standard and model context', async () => {
    const h = makeHarness({ machine: 'c128' })
    const primaryBuild = makeBuild(h.projectDir, { machine: 'c128' })
    const replayBuild = makeBuild(h.projectDir)
    await seedBuild(h, primaryBuild)
    await seedBuild(h, replayBuild)
    h.vice.runningBuild = primaryBuild
    const snap = writeSnapshot(h.store, replayBuild, 'start', { machine: 'c64' })
    await writeReplayArtifact(
      h.store,
      makeReplay(replayBuild, {
        id: 'pri-machine',
        machine: 'c64',
        start: {
          kind: 'snapshot',
          snapshot: 'start',
          snapshotSha256: snap.sha256,
          snapshotBuildId: replayBuild.buildId
        }
      })
    )

    await expect(
      runTool(h, { action: 'play', id: 'pri-machine', target: 'primary' })
    ).rejects.toThrow(/machine/i)
    expect(h.control.loadSnapshot).not.toHaveBeenCalled()
    await expect(
      runTool(h, { action: 'verify', id: 'pri-machine', target: 'primary' })
    ).rejects.toThrow(/machine/i)
    expect(h.control.loadSnapshot).not.toHaveBeenCalled()

    const forced = (await runTool(h, {
      action: 'verify',
      id: 'pri-machine',
      target: 'primary',
      force: true,
      allowTimelineOnly: true
    })) as { ok: boolean; warnings: string[] }
    expect(forced.ok).toBe(true)
    expect(forced.warnings.join(' ')).toMatch(/machine/i)
    expect(forced.warnings.join(' ')).toMatch(/force/i)
    expect(h.control.loadSnapshot).toHaveBeenCalledWith(expect.objectContaining({ force: true }))

    const h2 = makeHarness({ model: 'c64' })
    const build = makeBuild(h2.projectDir)
    await seedBuild(h2, build)
    h2.vice.runningBuild = build
    const modelSnap = writeSnapshot(h2.store, build, 'start', {
      manifestOverrides: { model: 'c64c' }
    })
    await writeReplayArtifact(
      h2.store,
      makeReplay(build, {
        id: 'pri-model',
        start: {
          kind: 'snapshot',
          snapshot: 'start',
          snapshotSha256: modelSnap.sha256,
          snapshotBuildId: build.buildId
        }
      })
    )
    await expect(
      runTool(h2, { action: 'play', id: 'pri-model', target: 'primary' })
    ).rejects.toThrow(/model/i)
    expect(h2.control.loadSnapshot).not.toHaveBeenCalled()
    const forcedModel = (await runTool(h2, {
      action: 'verify',
      id: 'pri-model',
      target: 'primary',
      force: true,
      allowTimelineOnly: true
    })) as { ok: boolean; warnings: string[] }
    expect(forcedModel.ok).toBe(true)
    expect(forcedModel.warnings.join(' ')).toMatch(/model/i)

    const h3 = makeHarness({ videoStandard: 'PAL' })
    const build3 = makeBuild(h3.projectDir)
    await seedBuild(h3, build3)
    h3.vice.runningBuild = build3
    const videoSnap = writeSnapshot(h3.store, build3, 'start', {
      videoStandard: 'NTSC'
    })
    await writeReplayArtifact(
      h3.store,
      makeReplay(build3, {
        id: 'pri-video',
        videoStandard: 'NTSC',
        start: {
          kind: 'snapshot',
          snapshot: 'start',
          snapshotSha256: videoSnap.sha256,
          snapshotBuildId: build3.buildId
        }
      })
    )
    await expect(
      runTool(h3, { action: 'play', id: 'pri-video', target: 'primary' })
    ).rejects.toThrow(/video standard/i)
    const forcedVideo = (await runTool(h3, {
      action: 'verify',
      id: 'pri-video',
      target: 'primary',
      force: true,
      allowTimelineOnly: true
    })) as { ok: boolean; warnings: string[] }
    expect(forcedVideo.ok).toBe(true)
    expect(forcedVideo.warnings.join(' ')).toMatch(/video standard/i)
  })

  test('primary snapshot restore reports the actual executed build and separates build mismatch from context force', async () => {
    const h = makeHarness()
    const replayBuild = makeBuild(h.projectDir, { prg: makePrg(0xea) })
    const snapshotBuild = makeBuild(h.projectDir, { prg: makePrg(0x11) })
    await seedBuild(h, replayBuild, makePrg(0xea))
    await seedBuild(h, snapshotBuild, makePrg(0x11))
    h.vice.runningBuild = replayBuild
    const snap = writeSnapshot(h.store, snapshotBuild, 'start')
    await writeReplayArtifact(
      h.store,
      makeReplay(replayBuild, {
        id: 'pri-actual',
        start: {
          kind: 'snapshot',
          snapshot: 'start',
          snapshotSha256: snap.sha256,
          snapshotBuildId: replayBuild.buildId
        }
      })
    )
    h.control.loadSnapshot.mockImplementation(async () => {
      h.vice.runningBuild = snapshotBuild
      return {
        pc: 0x0801,
        position: await h.control.timing(),
        rearmed: 0,
        warnings: [],
        manifest: {
          name: 'start',
          path: snap.vsfPath,
          bytes: snap.bytes.length,
          sha256: snap.sha256,
          manifestPath: snap.manifestPath,
          createdAt: '2026-01-01T00:00:00.000Z',
          machine: 'c64',
          videoStandard: 'PAL',
          projectDir: h.projectDir,
          build: snapshotBuild
        }
      }
    })

    const played = (await runTool(h, {
      action: 'play',
      id: 'pri-actual',
      target: 'primary'
    })) as {
      ok: boolean
      build: BuildIdentity
      candidateBuild: BuildIdentity
      replayBuild: BuildIdentity
      buildMismatch: boolean
    }
    expect(played.ok).toBe(true)
    expect(played.build.buildId).toBe(snapshotBuild.buildId)
    expect(played.candidateBuild.buildId).toBe(replayBuild.buildId)
    expect(played.replayBuild.buildId).toBe(replayBuild.buildId)
    expect(played.buildMismatch).toBe(true)
    expect(h.control.loadSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({ force: false, allowBuildMismatch: true })
    )

    h.vice.runningBuild = replayBuild
    await expect(
      runTool(h, { action: 'verify', id: 'pri-actual', target: 'primary' })
    ).rejects.toThrow(/build/i)
    h.vice.runningBuild = replayBuild
    ;(h.control.loadSnapshot as unknown as ReturnType<typeof vi.fn>).mockClear()
    const verified = (await runTool(h, {
      action: 'verify',
      id: 'pri-actual',
      target: 'primary',
      allowDifferentBuild: true,
      allowTimelineOnly: true
    })) as { ok: boolean; build: BuildIdentity; candidateBuild: BuildIdentity }
    expect(verified.ok).toBe(true)
    expect(verified.build.buildId).toBe(snapshotBuild.buildId)
    expect(verified.candidateBuild.buildId).toBe(replayBuild.buildId)
    expect(h.control.loadSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({ force: false, allowBuildMismatch: true })
    )
  })

  test('legacy snapshots without a manifest build omit executed build and report it unknown', async () => {
    const h = makeHarness()
    const build = makeBuild(h.projectDir)
    await seedBuild(h, build)
    const snap = writeSnapshot(h.store, build, 'start', {
      manifestOverrides: { build: undefined }
    })
    await writeReplayArtifact(
      h.store,
      makeReplay(build, {
        id: 'legacy-snap',
        start: {
          kind: 'snapshot',
          snapshot: 'start',
          snapshotSha256: snap.sha256,
          snapshotBuildId: build.buildId
        }
      })
    )
    const played = (await runTool(h, {
      action: 'play',
      id: 'legacy-snap'
    })) as Record<string, unknown>
    expect(played.ok).toBe(true)
    expect(played).not.toHaveProperty('build')
    expect(played.buildUnknown).toBe(true)
    expect(played.candidateBuild).toMatchObject({ buildId: build.buildId })
    expect(played.replayBuild).toMatchObject({ buildId: build.buildId })
    expect((played.warnings as string[]).join(' ')).toMatch(/no build identity|unknown/i)

    const hp = makeHarness()
    const primaryBuild = makeBuild(hp.projectDir)
    await seedBuild(hp, primaryBuild)
    hp.vice.runningBuild = primaryBuild
    const legacySnap = writeSnapshot(hp.store, primaryBuild, 'start', {
      manifestOverrides: { build: undefined }
    })
    await writeReplayArtifact(
      hp.store,
      makeReplay(primaryBuild, {
        id: 'legacy-pri',
        start: {
          kind: 'snapshot',
          snapshot: 'start',
          snapshotSha256: legacySnap.sha256,
          snapshotBuildId: primaryBuild.buildId
        }
      })
    )
    hp.control.loadSnapshot.mockImplementation(async () => {
      hp.vice.runningBuild = undefined
      return {
        pc: 0x0801,
        position: await hp.control.timing(),
        rearmed: 0,
        warnings: [
          'Snapshot manifest has no build identity; loaded as a legacy snapshot without build verification.'
        ],
        manifest: {
          name: 'start',
          path: legacySnap.vsfPath,
          bytes: legacySnap.bytes.length,
          sha256: legacySnap.sha256,
          manifestPath: legacySnap.manifestPath,
          createdAt: '2026-01-01T00:00:00.000Z',
          machine: 'c64',
          videoStandard: 'PAL',
          projectDir: hp.projectDir
        }
      }
    })
    const primaryPlayed = (await runTool(hp, {
      action: 'play',
      id: 'legacy-pri',
      target: 'primary'
    })) as Record<string, unknown>
    expect(primaryPlayed.ok).toBe(true)
    expect(primaryPlayed).not.toHaveProperty('build')
    expect(primaryPlayed.buildUnknown).toBe(true)
    expect(primaryPlayed.candidateBuild).toMatchObject({ buildId: primaryBuild.buildId })
    expect(primaryPlayed.replayBuild).toMatchObject({ buildId: primaryBuild.buildId })
    expect((primaryPlayed.warnings as string[]).join(' ')).toMatch(/no build identity|unknown/i)
  })
})

describe('input_replay primary target and cleanup', () => {
  test('target primary requires a live verified primary build and leaves inputs cleaned', async () => {
    const h = makeHarness({ state: 'idle' })
    h.vice.live = false
    const build = makeBuild(h.projectDir)
    await seedBuild(h, build)
    await writeReplayArtifact(h.store, makeReplay(build, { id: 'primary-demo' }))
    await expect(
      runTool(h, { action: 'play', id: 'primary-demo', target: 'primary' })
    ).rejects.toThrow(/primary|live|run|start/i)
  })

  test('primary target validates buildId and explicit build sources against the live running build', async () => {
    const h = makeHarness()
    const buildA = makeBuild(h.projectDir, { prg: makePrg(0xea) })
    const buildB = makeBuild(h.projectDir, { prg: makePrg(0x11) })
    await seedBuild(h, buildA, makePrg(0xea))
    await seedBuild(h, buildB, makePrg(0x11))
    await writeReplayArtifact(h.store, makeReplay(buildA, { id: 'pri' }))
    h.vice.runningBuild = buildA
    h.vice.live = true
    h.vice.state = 'running'

    await expect(
      runTool(h, { action: 'verify', id: 'pri', target: 'primary', buildId: buildB.buildId })
    ).rejects.toThrow(/primary|running|isolated/i)
    await expect(
      runTool(h, {
        action: 'verify',
        id: 'pri',
        target: 'primary',
        buildId: 'f'.repeat(64)
      })
    ).rejects.toThrow(/primary|running|isolated|not found/i)
    await expect(
      runTool(h, {
        action: 'verify',
        id: 'pri',
        target: 'primary',
        source: 'build_id',
        buildId: buildB.buildId
      })
    ).rejects.toThrow(/primary|running|isolated/i)
    const matchedBuildId = (await runTool(h, {
      action: 'verify',
      id: 'pri',
      target: 'primary',
      source: 'build_id',
      buildId: buildA.buildId,
      allowTimelineOnly: true
    })) as { ok: boolean; build: BuildIdentity }
    expect(matchedBuildId.ok).toBe(true)
    expect(matchedBuildId.build.buildId).toBe(buildA.buildId)

    const auto = (await runTool(h, {
      action: 'verify',
      id: 'pri',
      target: 'primary',
      source: 'auto',
      allowTimelineOnly: true
    })) as { ok: boolean; build: BuildIdentity }
    expect(auto.ok).toBe(true)
    expect(auto.build.buildId).toBe(buildA.buildId)

    ;(h.session as unknown as { lastBuild?: BuildResult }).lastBuild = {
      ok: true,
      problems: [],
      artifacts: { build: buildB }
    }
    await expect(
      runTool(h, { action: 'verify', id: 'pri', target: 'primary', source: 'last_build' })
    ).rejects.toThrow(/primary|running|last|isolated/i)
    ;(h.session as unknown as { lastBuild?: BuildResult }).lastBuild = {
      ok: true,
      problems: [],
      artifacts: { build: buildA }
    }
    const matchedLast = (await runTool(h, {
      action: 'verify',
      id: 'pri',
      target: 'primary',
      source: 'last_build',
      allowTimelineOnly: true
    })) as { ok: boolean; build: BuildIdentity }
    expect(matchedLast.ok).toBe(true)
    expect(matchedLast.build.buildId).toBe(buildA.buildId)

    const matchedReplay = (await runTool(h, {
      action: 'verify',
      id: 'pri',
      target: 'primary',
      source: 'replay',
      allowTimelineOnly: true
    })) as { ok: boolean; build: BuildIdentity }
    expect(matchedReplay.ok).toBe(true)
    expect(matchedReplay.build.buildId).toBe(buildA.buildId)

    await writeReplayArtifact(h.store, makeReplay(buildB, { id: 'pri-b' }))
    for (const action of ['play', 'verify'] as const) {
      await expect(
        runTool(h, {
          action,
          id: 'pri-b',
          target: 'primary',
          source: 'replay',
          ...(action === 'verify' ? { force: true, allowDifferentBuild: true } : {})
        })
      ).rejects.toThrow(/primary|running|replay|isolated/i)
    }
  })

  test('primary replay releases held inputs on errors and honors resume', async () => {
    const h = makeHarness()
    const build = makeBuild(h.projectDir)
    await seedBuild(h, build)
    h.vice.runningBuild = build
    await writeReplayArtifact(
      h.store,
      makeReplay(build, {
        id: 'pri-held',
        frames: 1,
        events: [{ frame: 0, sequence: 0, type: 'joystick', port: 2, action: 'set', mask: 16 }]
      })
    )
    const joystickMock = h.control.joystick as unknown as ReturnType<typeof vi.fn>
    const pauseMock = h.vice.pause as unknown as ReturnType<typeof vi.fn>
    const runMock = h.vice.run as unknown as ReturnType<typeof vi.fn>

    const played = (await runTool(h, {
      action: 'play',
      id: 'pri-held',
      target: 'primary'
    })) as { ok: boolean; target: string }
    expect(played).toMatchObject({ ok: true, target: 'primary' })
    expect(joystickMock.mock.calls.map((call) => call[0])).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ port: 2, action: 'set', fire: true }),
        expect.objectContaining({ port: 2, action: 'release' })
      ])
    )
    expect(pauseMock).toHaveBeenCalledTimes(1)
    expect(runMock).not.toHaveBeenCalled()

    joystickMock.mockClear()
    pauseMock.mockClear()
    runMock.mockClear()
    const resumed = (await runTool(h, {
      action: 'play',
      id: 'pri-held',
      target: 'primary',
      resume: true
    })) as { ok: boolean }
    expect(resumed.ok).toBe(true)
    expect(runMock).toHaveBeenCalledTimes(1)
    expect(pauseMock).not.toHaveBeenCalled()

    await writeReplayArtifact(
      h.store,
      makeReplay(build, {
        id: 'pri-err',
        frames: 1,
        events: [{ frame: 0, sequence: 0, type: 'joystick', port: 2, action: 'set', mask: 16 }],
        checkpoints: [
          {
            frame: 0,
            memory: [{ start: 0, end: 0, sha256: actualMemoryHash(0, 0) }]
          }
        ]
      })
    )
    joystickMock.mockClear()
    pauseMock.mockClear()
    runMock.mockClear()
    ;(h.vice.readMemory as unknown as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('primary memory exploded')
    )
    await expect(
      runTool(h, {
        action: 'verify',
        id: 'pri-err',
        target: 'primary',
        resume: true
      })
    ).rejects.toThrow('primary memory exploded')
    expect(joystickMock.mock.calls.map((call) => call[0])).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ port: 2, action: 'set', fire: true }),
        expect.objectContaining({ port: 2, action: 'release' })
      ])
    )
    expect(pauseMock).toHaveBeenCalledTimes(1)
    expect(runMock).not.toHaveBeenCalled()
  })
})

describe('input_replay record_checkpoint schema and handler', () => {
  test('exposes record_checkpoint and verify-only allowTimelineOnly schema and pre-parse mapping', () => {
    const tool = inputReplayTool()
    const properties = tool.parameters.properties as Record<string, Record<string, unknown>>
    expect(properties.action?.enum).toContain('record_checkpoint')
    expect(properties.checkpoint).toMatchObject({
      type: 'object',
      additionalProperties: false
    })
    expect(properties.allowTimelineOnly).toMatchObject({ type: 'boolean' })
    expect(tool.preParsePermission?.({ action: 'record_checkpoint' })).toBe('emulator-control')
    expect(tool.preParsePermission?.({ action: 'verify', id: 'demo' })).toBe('emulator-control')
    expect(tool.preParsePermission?.({ action: 'play', id: 'demo' })).toBe('emulator-control')
    expect(tool.preParsePermission?.({ action: 'delete', id: 'demo' })).toBeUndefined()
    expect(tool.preParsePermission?.({ action: 'unknown' })).toBeUndefined()
    expect(tool.preParsePermission?.(null)).toBeUndefined()

    expect(
      tool.parse({
        action: 'record_checkpoint',
        id: 'rec',
        checkpoint: {
          memory: [{ start: 0, end: 3 }],
          screen: true,
          registers: ['A', 'x']
        }
      })
    ).toMatchObject({ action: 'record_checkpoint', id: 'rec' })
    expect(tool.parse({ action: 'verify', id: 'demo', allowTimelineOnly: true })).toMatchObject({
      allowTimelineOnly: true
    })
    expect(() => tool.parse({ action: 'play', id: 'demo', allowTimelineOnly: true })).toThrow(
      /play.*allowTimelineOnly.*allowed fields/i
    )
  })

  test('strictly rejects unknown levels, caller evidence fields, empty/meaningless and invalid selectors', () => {
    const tool = inputReplayTool()
    expect(() =>
      tool.parse({
        action: 'record_checkpoint',
        checkpoint: { screen: true },
        frame: 2
      })
    ).toThrow(/record_checkpoint.*frame.*allowed fields/i)
    expect(() =>
      tool.parse({
        action: 'record_checkpoint',
        checkpoint: { screen: true, sha256: 'a'.repeat(64) }
      })
    ).toThrow(/unrecognized|unknown|sha256/i)
    expect(() =>
      tool.parse({
        action: 'record_checkpoint',
        checkpoint: { memory: [{ start: 0, end: 1, sha256: 'a'.repeat(64) }] }
      })
    ).toThrow(/unrecognized|unknown|sha256/i)
    expect(() => tool.parse({ action: 'record_checkpoint', checkpoint: {} })).toThrow(
      /selector|memory|screen|register/i
    )
    expect(() =>
      tool.parse({ action: 'record_checkpoint', checkpoint: { screen: false } })
    ).toThrow(/selector/i)
    expect(() =>
      tool.parse({ action: 'record_checkpoint', checkpoint: { memory: [] } })
    ).toThrow()
    expect(() =>
      tool.parse({ action: 'record_checkpoint', checkpoint: { memory: [{ start: 2, end: 1 }] } })
    ).toThrow(/start.*end/i)
    expect(() =>
      tool.parse({
        action: 'record_checkpoint',
        checkpoint: { memory: [{ start: 0, end: 0xffff }, { start: 0, end: 0 }] }
      })
    ).toThrow(/65,536|bytes/i)
    expect(() =>
      tool.parse({
        action: 'record_checkpoint',
        checkpoint: { memory: Array.from({ length: 65 }, () => ({ start: 0, end: 0 })) }
      })
    ).toThrow()
    expect(() =>
      tool.parse({ action: 'record_checkpoint', checkpoint: { registers: ['A', 'a'] } })
    ).toThrow(/duplicate/i)
    expect(() =>
      tool.parse({
        action: 'record_checkpoint',
        checkpoint: { registers: Array.from({ length: 65 }, (_v, i) => `R${i}`) }
      })
    ).toThrow()
  })

  test('enforces permission and selector errors before active-recording errors', async () => {
    const h = makeHarness()
    h.permissions.clear()
    h.permissions.add('read')
    await expect(
      runTool(h, { action: 'record_checkpoint', checkpoint: { screen: true } })
    ).rejects.toThrow(/; start the server with --emulator-control or --agent\.$/)

    const h2 = makeHarness()
    await expect(
      h2.tool.execute(
        { action: 'record_checkpoint', checkpoint: {} } as never,
        h2.context
      )
    ).rejects.toThrow(/selector/i)
    await expect(
      runTool(h2, { action: 'record_checkpoint', checkpoint: { screen: true } })
    ).rejects.toThrow(/No input replay recording is active/i)
  })

  test('records actual memory, screen and uppercase registers read-only with exact response keys', async () => {
    const h = makeHarness()
    await startStoppedRecording(h, { id: 'rec', advance: 2, maxFrames: 8 })
    const withResume = h.session.withResume as unknown as ReturnType<typeof vi.fn>
    withResume.mockClear()
    h.control.frameAdvance.mockClear()
    h.control.joystick.mockClear()
    ;(h.vice.run as unknown as ReturnType<typeof vi.fn>).mockClear()
    ;(h.vice.pause as unknown as ReturnType<typeof vi.fn>).mockClear()
    ;(h.vice.refreshScreenshot as unknown as ReturnType<typeof vi.fn>).mockClear()

    const result = (await runTool(h, {
      action: 'record_checkpoint',
      id: 'rec',
      checkpoint: {
        memory: [{ start: 0, end: 3 }],
        screen: true,
        registers: ['a', 'pc']
      }
    })) as Record<string, unknown>
    expect(Object.keys(result).sort()).toEqual([
      'action',
      'checkpoint',
      'checkpointCount',
      'frame',
      'id',
      'ok'
    ])
    expect(result).toEqual({
      action: 'record_checkpoint',
      ok: true,
      id: 'rec',
      frame: 2,
      checkpointCount: 1,
      checkpoint: {
        frame: 2,
        memory: [{ start: 0, end: 3, sha256: actualMemoryHash(0, 3) }],
        screenSha256: TINY_PNG_SHA256,
        registers: { A: 7, PC: 0x0801 }
      }
    })
    expect(withResume).not.toHaveBeenCalled()
    expect(h.control.frameAdvance).not.toHaveBeenCalled()
    expect(h.control.joystick).not.toHaveBeenCalled()
    expect(h.vice.run).not.toHaveBeenCalled()
    expect(h.vice.pause).not.toHaveBeenCalled()
    expect(h.vice.refreshScreenshot).toHaveBeenCalledWith({ crop: 'standard' })
    expect(h.control.frame).toBe(2)
    expect(h.vice.state).toBe('stopped')
  })

  test('selects only requested evidence fields and supports optional id omission', async () => {
    const h = makeHarness()
    await startStoppedRecording(h, { id: 'rec', advance: 2, maxFrames: 8 })
    const result = (await runTool(h, {
      action: 'record_checkpoint',
      checkpoint: { memory: [{ start: 0, end: 1 }], screen: false }
    })) as Record<string, unknown>
    expect(result.checkpoint).toEqual({
      frame: 2,
      memory: [{ start: 0, end: 1, sha256: actualMemoryHash(0, 1) }]
    })
    expect(h.vice.refreshScreenshot).not.toHaveBeenCalled()
  })

  test('rejects wrong base id, stopped/desynced recordings and active capture races with no append', async () => {
    const h = makeHarness()
    await startStoppedRecording(h, { id: 'rec', advance: 2, maxFrames: 8 })
    await expect(
      runTool(h, {
        action: 'record_checkpoint',
        id: 'other',
        checkpoint: { screen: true }
      })
    ).rejects.toThrow(/record_checkpoint id "other".*active.*base id "rec"/i)

    await h.control.observer?.onJoystickFailure?.({
      port: 2,
      action: 'press',
      frames: 1,
      frameBefore: 0,
      frameAfter: 0,
      error: new Error('partial')
    })
    await expect(
      runTool(h, { action: 'record_checkpoint', checkpoint: { screen: true } })
    ).rejects.toThrow(/desynchronized/i)
    const stopped = (await runTool(h, { action: 'record_stop' })) as Record<string, unknown>
    expect(stopped).toMatchObject({ checkpointCount: 0 })
    expect(stopped.warnings).toEqual([
      'input_replay recording has no meaningful checkpoints; add memory, screen, or register assertions before record_stop'
    ])
    await expect(
      runTool(h, { action: 'record_checkpoint', checkpoint: { screen: true } })
    ).rejects.toThrow(/No input replay recording is active/i)
  })

  test('pre-input guard rejects same-frame joystick input after a checkpoint and allows the next frame', async () => {
    const h = makeHarness()
    await startStoppedRecording(h, { id: 'rec', advance: 2, maxFrames: 8 })
    await runTool(h, { action: 'record_checkpoint', checkpoint: { screen: true } })
    await expect(
      Promise.resolve(
        h.control.observer?.onBeforeJoystick?.({
          port: 2,
          action: 'set',
          mask: 1,
          frameBefore: 2
        })
      )
    ).rejects.toThrow(/checkpoint|advance/i)
    h.control.frame = 3
    await h.control.observer?.onFrameAdvance?.({
      framesAdvanced: 1,
      frameBefore: 2,
      frameAfter: 3
    })
    await expect(
      Promise.resolve(
        h.control.observer?.onBeforeJoystick?.({
          port: 2,
          action: 'set',
          mask: 1,
          frameBefore: 3
        })
      )
    ).resolves.toBeUndefined()
  })

  test('enforces capture-state checks in order before any emulator read', async () => {
    const cases: Array<{
      name: string
      mutate: (h: Harness) => void
      pattern: RegExp
    }> = [
      {
        name: 'running state',
        mutate: (h) => {
          h.vice.state = 'running'
        },
        pattern: /stopped/i
      },
      {
        name: 'build mismatch',
        mutate: (h) => {
          h.vice.runningBuild = makeBuild(h.projectDir, { prg: makePrg(0x11) })
        },
        pattern: /build/i
      },
      {
        name: 'machine mismatch',
        mutate: (h) => {
          h.control.machine = 'c128'
        },
        pattern: /machine/i
      },
      {
        name: 'video standard mismatch',
        mutate: (h) => {
          h.control.videoStandard = 'NTSC'
        },
        pattern: /video standard/i
      },
      {
        name: 'boundary line mismatch',
        mutate: (h) => {
          h.control.boundaryLine = 249
        },
        pattern: /boundary line/i
      },
      {
        name: 'state generation mismatch',
        mutate: (h) => {
          h.vice.stateGeneration += 1
        },
        pattern: /lifecycle|match/i
      },
      {
        name: 'text monitor unavailable',
        mutate: (h) => {
          h.vice.textAvailable = false
        },
        pattern: /text monitor/i
      },
      {
        name: 'off boundary timing',
        mutate: (h) => {
          h.control.timing.mockImplementation(async () => ({
            cycles: 0,
            frame: h.control.frame,
            rasterLine: 120,
            rasterCycle: 0,
            videoStandard: 'PAL' as const,
            cyclesPerLine: 63,
            linesPerFrame: 312,
            frameBoundaryLine: 250,
            atFrameBoundary: false
          }))
        },
        pattern: /frame boundary/i
      },
      {
        name: 'frame drift',
        mutate: (h) => {
          h.control.frame = 3
        },
        pattern: /relative frame|recorder/i
      }
    ]
    for (const definition of cases) {
      const h = makeHarness()
      await startStoppedRecording(h, { id: 'rec', advance: 2, maxFrames: 8 })
      definition.mutate(h)
      const readMemory = h.vice.readMemory as unknown as ReturnType<typeof vi.fn>
      readMemory.mockClear()
      await expect(
        runTool(h, { action: 'record_checkpoint', checkpoint: { screen: true } }),
        definition.name
      ).rejects.toThrow(definition.pattern)
      expect(readMemory, definition.name).not.toHaveBeenCalled()
    }
  })

  test('pre/post fingerprint detects state changes during capture and appends nothing', async () => {
    const h = makeHarness()
    await startStoppedRecording(h, { id: 'rec', advance: 2, maxFrames: 8 })
    const readMemory = h.vice.readMemory as unknown as ReturnType<typeof vi.fn>
    readMemory.mockImplementationOnce(async (start: number, end: number) => {
      h.vice.stateGeneration += 1
      return actualMemoryBytes(start, end)
    })
    await expect(
      runTool(h, {
        action: 'record_checkpoint',
        checkpoint: { memory: [{ start: 0, end: 1 }] }
      })
    ).rejects.toThrow(/changed during checkpoint capture/i)
    const stopped = (await runTool(h, { action: 'record_stop' })) as {
      path: string
      checkpointCount: number
    }
    expect(stopped.checkpointCount).toBe(0)
    expect((JSON.parse(readFileSync(stopped.path, 'utf8')) as InputReplay).checkpoints).toEqual([])

    const h2 = makeHarness()
    await startStoppedRecording(h2, { id: 'rec', advance: 2, maxFrames: 8 })
    const refresh = h2.vice.refreshScreenshot as unknown as ReturnType<typeof vi.fn>
    refresh.mockImplementationOnce(async () => {
      h2.control.frame += 1
      return tinyPngDataUrl()
    })
    await expect(
      runTool(h2, { action: 'record_checkpoint', checkpoint: { screen: true } })
    ).rejects.toThrow(/changed during checkpoint capture/i)
    const stopped2 = (await runTool(h2, { action: 'record_stop' })) as {
      checkpointCount: number
    }
    expect(stopped2.checkpointCount).toBe(0)
    expect(TINY_PNG_ALT_SHA256).not.toBe(TINY_PNG_SHA256)
  })

  test('capture failures append nothing and always clear the capturing guard', async () => {
    const h = makeHarness()
    await startStoppedRecording(h, { id: 'rec', advance: 2, maxFrames: 8 })
    const readMemory = h.vice.readMemory as unknown as ReturnType<typeof vi.fn>
    readMemory.mockRejectedValueOnce(new Error('memory read exploded'))
    await expect(
      runTool(h, {
        action: 'record_checkpoint',
        checkpoint: { memory: [{ start: 0, end: 1 }] }
      })
    ).rejects.toThrow('memory read exploded')
    const retried = (await runTool(h, {
      action: 'record_checkpoint',
      checkpoint: { screen: true }
    })) as Record<string, unknown>
    expect(retried.ok).toBe(true)
    const stopped = (await runTool(h, { action: 'record_stop' })) as {
      path: string
      checkpointCount: number
    }
    expect(stopped.checkpointCount).toBe(1)
    const stored = JSON.parse(readFileSync(stopped.path, 'utf8')) as InputReplay
    expect(stored.checkpoints).toHaveLength(1)
    expect(stored.checkpoints[0]?.screenSha256).toBe(TINY_PNG_SHA256)

    for (const failure of ['invalid-png', 'missing-register'] as const) {
      const h2 = makeHarness()
      await startStoppedRecording(h2, { id: 'rec', advance: 2, maxFrames: 8 })
      if (failure === 'invalid-png') {
        ;(h2.vice.refreshScreenshot as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
          `data:image/png;base64,${Buffer.from('PNG').toString('base64')}`
        )
        await expect(
          runTool(h2, { action: 'record_checkpoint', checkpoint: { screen: true } })
        ).rejects.toThrow(/png/i)
      } else {
        ;(h2.vice.registers as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
          PC: 0x0801
        })
        await expect(
          runTool(h2, {
            action: 'record_checkpoint',
            checkpoint: { registers: ['A'] }
          })
        ).rejects.toThrow(/register/i)
      }
      const stopped2 = (await runTool(h2, { action: 'record_stop' })) as {
        path: string
        checkpointCount: number
        warnings: string[]
      }
      expect(stopped2.checkpointCount, failure).toBe(0)
      expect(stopped2.warnings, failure).toEqual([
        'input_replay recording has no meaningful checkpoints; add memory, screen, or register assertions before record_stop'
      ])
      expect(
        (JSON.parse(readFileSync(stopped2.path, 'utf8')) as InputReplay).checkpoints,
        failure
      ).toEqual([])
    }
  })

  test('record_stop warns for zero checkpoints and missing final checkpoint, but not complete coverage', async () => {
    const zero = makeHarness()
    await startStoppedRecording(zero, { id: 'rec', advance: 0, maxFrames: 8 })
    const zeroStop = (await runTool(zero, { action: 'record_stop' })) as Record<string, unknown>
    expect(zeroStop).toMatchObject({
      checkpointCount: 0,
      warnings: [
        'input_replay recording has no meaningful checkpoints; add memory, screen, or register assertions before record_stop'
      ]
    })

    const missing = makeHarness()
    await startStoppedRecording(missing, { id: 'rec', advance: 2, maxFrames: 8 })
    await runTool(missing, {
      action: 'record_checkpoint',
      checkpoint: { screen: true }
    })
    missing.control.frame = 4
    await missing.control.observer?.onFrameAdvance?.({
      framesAdvanced: 2,
      frameBefore: 2,
      frameAfter: 4
    })
    const missingStop = (await runTool(missing, { action: 'record_stop' })) as Record<
      string,
      unknown
    >
    expect(missingStop).toMatchObject({
      frames: 4,
      checkpointCount: 1,
      warnings: ['input_replay recording has no meaningful checkpoint at final frame 4']
    })

    const complete = makeHarness()
    await startStoppedRecording(complete, { id: 'rec', advance: 4, maxFrames: 8 })
    await runTool(complete, {
      action: 'record_checkpoint',
      checkpoint: { memory: [{ start: 0, end: 1 }] }
    })
    const completeStop = (await runTool(complete, { action: 'record_stop' })) as Record<
      string,
      unknown
    >
    expect(completeStop).toMatchObject({
      frames: 4,
      checkpointCount: 1,
      warnings: []
    })
  })

  test('concurrent record_checkpoint rejects while first awaits pre-capture timing', async () => {
    const h = makeHarness()
    await startStoppedRecording(h, { id: 'rec', advance: 2, maxFrames: 8 })
    const timingGate = deferred<Record<string, unknown>>()
    const timingMock = h.control.timing as unknown as ReturnType<typeof vi.fn>
    const currentFrame = h.control.frame
    timingMock.mockImplementationOnce(async () => timingGate.promise)
    const first = runTool(h, {
      action: 'record_checkpoint',
      checkpoint: { memory: [{ start: 0, end: 1 }] }
    })
    await expect(
      runTool(h, { action: 'record_checkpoint', checkpoint: { screen: true } })
    ).rejects.toThrow(/already capturing/i)
    timingGate.resolve({
      cycles: 0,
      frame: currentFrame,
      rasterLine: 250,
      rasterCycle: 0,
      videoStandard: 'PAL',
      cyclesPerLine: 63,
      linesPerFrame: 312,
      frameBoundaryLine: 250,
      atFrameBoundary: true
    })
    const recorded = (await first) as Record<string, unknown>
    expect(recorded).toMatchObject({ ok: true, frame: 2, checkpointCount: 1 })
    const stopped = (await runTool(h, { action: 'record_stop', id: 'rec' })) as {
      path: string
      checkpointCount: number
      warnings: string[]
    }
    expect(stopped).toMatchObject({ checkpointCount: 1, warnings: [] })
    const stored = JSON.parse(readFileSync(stopped.path, 'utf8')) as InputReplay
    expect(stored.checkpoints).toHaveLength(1)
    expect(stored.checkpoints[0]?.memory).toHaveLength(1)
    expect(stored.checkpoints[0]?.screenSha256).toBeUndefined()
  })

  test('manual record_stop rejects during the pre-capture timing window and later stops cleanly', async () => {
    const h = makeHarness()
    await startStoppedRecording(h, { id: 'rec', advance: 2, maxFrames: 8 })
    const timingGate = deferred<Record<string, unknown>>()
    const timingMock = h.control.timing as unknown as ReturnType<typeof vi.fn>
    const currentFrame = h.control.frame
    timingMock.mockImplementationOnce(async () => timingGate.promise)
    const capture = runTool(h, {
      action: 'record_checkpoint',
      checkpoint: { screen: true }
    })
    await expect(runTool(h, { action: 'record_stop' })).rejects.toThrow(
      'Input replay record_stop cannot stop while a checkpoint capture is in progress; wait for record_checkpoint to finish and retry.'
    )
    timingGate.resolve({
      cycles: 0,
      frame: currentFrame,
      rasterLine: 250,
      rasterCycle: 0,
      videoStandard: 'PAL',
      cyclesPerLine: 63,
      linesPerFrame: 312,
      frameBoundaryLine: 250,
      atFrameBoundary: true
    })
    const recorded = (await capture) as Record<string, unknown>
    expect(recorded).toMatchObject({ ok: true, frame: 2, checkpointCount: 1 })
    const stopped = (await runTool(h, { action: 'record_stop' })) as Record<string, unknown>
    expect(stopped).toMatchObject({ checkpointCount: 1, frames: 2, warnings: [] })
  })

  test('rejects a concurrent record_checkpoint while another capture is in flight', async () => {
    const h = makeHarness()
    await startStoppedRecording(h, { id: 'rec', advance: 2, maxFrames: 8 })
    const gate = deferred<number[]>()
    let readStarted!: () => void
    const started = new Promise<void>((resolve) => {
      readStarted = resolve
    })
    ;(h.vice.readMemory as unknown as ReturnType<typeof vi.fn>).mockImplementationOnce(() => {
      readStarted()
      return gate.promise
    })
    const first = runTool(h, {
      action: 'record_checkpoint',
      checkpoint: { memory: [{ start: 0, end: 1 }] }
    })
    await started
    await expect(
      runTool(h, { action: 'record_checkpoint', checkpoint: { screen: true } })
    ).rejects.toThrow(/already capturing/i)
    gate.resolve(actualMemoryBytes(0, 1))
    const firstResult = (await first) as Record<string, unknown>
    expect(firstResult).toMatchObject({ ok: true, checkpointCount: 1 })
    const stopped = (await runTool(h, { action: 'record_stop' })) as {
      path: string
      checkpointCount: number
    }
    expect(stopped.checkpointCount).toBe(1)
    const stored = JSON.parse(readFileSync(stopped.path, 'utf8')) as InputReplay
    expect(stored.checkpoints).toHaveLength(1)
    expect(stored.checkpoints[0]?.memory).toHaveLength(1)
    expect(stored.checkpoints[0]?.screenSha256).toBeUndefined()
  })

  test('manual record_stop rejects while capture is in flight without stopping or mutating', async () => {
    const h = makeHarness()
    await startStoppedRecording(h, { id: 'rec', advance: 2, maxFrames: 8 })
    const gate = deferred<number[]>()
    let readStarted!: () => void
    const started = new Promise<void>((resolve) => {
      readStarted = resolve
    })
    ;(h.vice.readMemory as unknown as ReturnType<typeof vi.fn>).mockImplementationOnce(() => {
      readStarted()
      return gate.promise
    })
    const capture = runTool(h, {
      action: 'record_checkpoint',
      checkpoint: { memory: [{ start: 0, end: 1 }] }
    })
    await started
    await expect(runTool(h, { action: 'record_stop' })).rejects.toThrow(
      'Input replay record_stop cannot stop while a checkpoint capture is in progress; wait for record_checkpoint to finish and retry.'
    )
    gate.resolve(actualMemoryBytes(0, 1))
    const recorded = (await capture) as Record<string, unknown>
    expect(recorded).toMatchObject({ ok: true, checkpointCount: 1, frame: 2 })
    const stopped = (await runTool(h, { action: 'record_stop' })) as Record<string, unknown>
    expect(stopped).toMatchObject({ checkpointCount: 1, frames: 2, warnings: [] })
  })

  test('auto-stop during capture commits only appended checkpoints and invalidates the in-flight capture', async () => {
    const h = makeHarness()
    await startStoppedRecording(h, { id: 'rec', advance: 0, maxFrames: 8 })
    await runTool(h, {
      action: 'record_checkpoint',
      checkpoint: { memory: [{ start: 0, end: 1 }] }
    })
    h.control.frame = 2
    await h.control.observer?.onFrameAdvance?.({
      framesAdvanced: 2,
      frameBefore: 0,
      frameAfter: 2
    })
    const gate = deferred<number[]>()
    let readStarted!: () => void
    const started = new Promise<void>((resolve) => {
      readStarted = resolve
    })
    ;(h.vice.readMemory as unknown as ReturnType<typeof vi.fn>).mockImplementationOnce(() => {
      readStarted()
      return gate.promise
    })
    const capture = runTool(h, {
      action: 'record_checkpoint',
      checkpoint: { memory: [{ start: 0, end: 1 }] }
    })
    await started
    h.vice.emit(VICE_EMULATOR_CHANGE_EVENT)
    gate.resolve(actualMemoryBytes(0, 1))
    await expect(capture).rejects.toThrow(/changed|stopped|recording|capture/i)
    const path = join(h.store.root, 'replays', 'rec.json')
    await waitForFile(path)
    const stored = JSON.parse(readFileSync(path, 'utf8')) as InputReplay
    expect(stored.frames).toBe(2)
    expect(stored.checkpoints.map((checkpoint) => checkpoint.frame)).toEqual([0])
  })
})

describe('input_replay verify fields, warnings and strict defaults', () => {
  const ZERO_WARNING =
    'input_replay verification found no meaningful checkpoints; add memory, screen, or register assertions or pass allowTimelineOnly: true for an explicit timeline-only pass'
  const TIMELINE_WARNING =
    'input_replay timeline-only verification passed without state assertions (allowTimelineOnly: true)'

  test('isolated zero-checkpoint verify fails by default, succeeds with warning when opted in, and play stays unchanged', async () => {
    const h = makeHarness()
    const build = makeBuild(h.projectDir)
    await seedBuild(h, build)
    await writeReplayArtifact(
      h.store,
      makeReplay(build, { id: 'zero', frames: 2, checkpoints: [] })
    )

    const failed = (await runTool(h, { action: 'verify', id: 'zero' })) as Record<
      string,
      unknown
    >
    expect(failed).toMatchObject({
      action: 'verify',
      ok: false,
      passed: false,
      verificationMode: 'timeline_only',
      stateVerified: false,
      checkpointsSkipped: 0,
      finalCheckpointChecked: false,
      checkpointsChecked: 0,
      mismatches: [],
      warnings: [ZERO_WARNING]
    })
    expect(failed.firstMismatch).toBeUndefined()

    const allowed = (await runTool(h, {
      action: 'verify',
      id: 'zero',
      allowTimelineOnly: true
    })) as Record<string, unknown>
    expect(allowed).toMatchObject({
      action: 'verify',
      ok: true,
      passed: true,
      verificationMode: 'timeline_only',
      stateVerified: false,
      checkpointsSkipped: 0,
      finalCheckpointChecked: false,
      checkpointsChecked: 0,
      mismatches: [],
      warnings: [TIMELINE_WARNING]
    })

    const played = (await runTool(h, { action: 'play', id: 'zero' })) as Record<string, unknown>
    expect(played).toMatchObject({ action: 'play', ok: true })
    expect(played).not.toHaveProperty('verificationMode')
    expect(played).not.toHaveProperty('stateVerified')
    expect(played).not.toHaveProperty('checkpointsSkipped')
    expect(played).not.toHaveProperty('finalCheckpointChecked')
    expect(played.warnings).toEqual([])
  })

  test('primary verify forwards fields and deduplicated warnings on both default and timeline-only paths', async () => {
    const h = makeHarness()
    const build = makeBuild(h.projectDir)
    await seedBuild(h, build)
    h.vice.runningBuild = build
    h.vice.state = 'running'
    await writeReplayArtifact(
      h.store,
      makeReplay(build, { id: 'zero', frames: 2, checkpoints: [] })
    )
    const failed = (await runTool(h, {
      action: 'verify',
      id: 'zero',
      target: 'primary'
    })) as Record<string, unknown>
    expect(failed).toMatchObject({
      ok: false,
      passed: false,
      verificationMode: 'timeline_only',
      stateVerified: false,
      checkpointsSkipped: 0,
      finalCheckpointChecked: false,
      warnings: [ZERO_WARNING]
    })
    const allowed = (await runTool(h, {
      action: 'verify',
      id: 'zero',
      target: 'primary',
      allowTimelineOnly: true
    })) as Record<string, unknown>
    expect(allowed).toMatchObject({
      ok: true,
      passed: true,
      verificationMode: 'timeline_only',
      stateVerified: false,
      checkpointsSkipped: 0,
      finalCheckpointChecked: false,
      warnings: [TIMELINE_WARNING]
    })
    const warnings = allowed.warnings as string[]
    expect(new Set(warnings).size).toBe(warnings.length)
  })

  test('skipped empty checkpoints and missing final checkpoint produce exact warnings and WARN-able state fields', async () => {
    const h = makeHarness()
    const build = makeBuild(h.projectDir)
    await seedBuild(h, build)
    await writeReplayArtifact(
      h.store,
      makeReplay(build, {
        id: 'mixed',
        frames: 4,
        checkpoints: [
          { frame: 0 },
          {
            frame: 2,
            memory: [{ start: 0, end: 3, sha256: actualMemoryHash(0, 3) }]
          }
        ]
      })
    )
    const verified = (await runTool(h, { action: 'verify', id: 'mixed' })) as Record<
      string,
      unknown
    >
    expect(verified).toMatchObject({
      ok: true,
      passed: true,
      checkpointsChecked: 1,
      checkpointsSkipped: 1,
      verificationMode: 'state',
      stateVerified: true,
      finalCheckpointChecked: false,
      mismatches: [],
      warnings: [
        'input_replay skipped 1 empty legacy checkpoint(s)',
        'input_replay verification checked no meaningful checkpoint at final frame 4'
      ]
    })
  })

  test('force and allowDifferentBuild do not bypass mismatches or timeline-only default failure', async () => {
    const h = makeHarness()
    const buildA = makeBuild(h.projectDir, { prg: makePrg(0xea) })
    const buildB = makeBuild(h.projectDir, { prg: makePrg(0x11) })
    await seedBuild(h, buildA, makePrg(0xea))
    await seedBuild(h, buildB, makePrg(0x11))
    await writeReplayArtifact(
      h.store,
      makeReplay(buildA, { id: 'zero', frames: 2, checkpoints: [] })
    )
    await writeReplayArtifact(
      h.store,
      makeReplay(buildA, {
        id: 'mismatch',
        frames: 2,
        checkpoints: [
          {
            frame: 2,
            memory: [{ start: 0, end: 3, sha256: '0'.repeat(64) }]
          }
        ]
      })
    )
    const forcedTimeline = (await runTool(h, {
      action: 'verify',
      id: 'zero',
      force: true
    })) as Record<string, unknown>
    expect(forcedTimeline).toMatchObject({
      ok: false,
      passed: false,
      verificationMode: 'timeline_only',
      stateVerified: false,
      warnings: expect.arrayContaining([ZERO_WARNING])
    })
    const allowedBuildTimeline = (await runTool(h, {
      action: 'verify',
      id: 'zero',
      buildId: buildB.buildId,
      allowDifferentBuild: true
    })) as Record<string, unknown>
    expect(allowedBuildTimeline).toMatchObject({
      ok: false,
      passed: false,
      verificationMode: 'timeline_only',
      stateVerified: false
    })
    expect(allowedBuildTimeline.warnings).toContain(ZERO_WARNING)

    const forcedMismatch = (await runTool(h, {
      action: 'verify',
      id: 'mismatch',
      force: true
    })) as Record<string, unknown>
    expect(forcedMismatch).toMatchObject({
      ok: false,
      passed: false,
      verificationMode: 'state',
      stateVerified: false,
      finalCheckpointChecked: true
    })
    expect(forcedMismatch.mismatches).toHaveLength(1)
    const allowedBuildMismatch = (await runTool(h, {
      action: 'verify',
      id: 'mismatch',
      buildId: buildB.buildId,
      allowDifferentBuild: true
    })) as Record<string, unknown>
    expect(allowedBuildMismatch).toMatchObject({
      ok: false,
      passed: false,
      verificationMode: 'state',
      stateVerified: false,
      finalCheckpointChecked: true
    })
    expect(allowedBuildMismatch.mismatches).toHaveLength(1)
  })
})

describe('input_replay tool liveness precedence', () => {
  test('idle session reports call run first before capability checks', async () => {
    const h = makeHarness({ state: 'idle' })
    h.vice.live = false
    const build = makeBuild(h.projectDir)
    await seedBuild(h, build)
    await writeReplayArtifact(h.store, makeReplay(build, { id: 'idle-primary' }))

    await expect(
      runTool(h, { action: 'play', id: 'idle-primary', target: 'primary' })
    ).rejects.toThrow(NO_VICE_SESSION_MESSAGE)
    await expect(runTool(h, { action: 'record_start' })).rejects.toThrow(NO_VICE_SESSION_MESSAGE)
  })

  test('live stopped textless reports text monitor capability message', async () => {
    const h = makeHarness({ state: 'stopped' })
    h.vice.textAvailable = false
    const build = makeBuild(h.projectDir)
    await seedBuild(h, build)
    await writeReplayArtifact(h.store, makeReplay(build, { id: 'textless-primary' }))
    h.vice.runningBuild = build

    await expect(
      runTool(h, { action: 'play', id: 'textless-primary', target: 'primary' })
    ).rejects.toThrow(TEXT_MONITOR_UNAVAILABLE_MESSAGE)
  })

  test('raw VICE errors never surface', async () => {
    const h = makeHarness({ state: 'idle' })
    h.vice.live = false
    const raw = new Error('ERROR -- Wrong syntax:\n  bogus')
    h.control.frameAdvance.mockImplementation(async () => {
      throw raw
    })
    const build = makeBuild(h.projectDir)
    await seedBuild(h, build)
    await writeReplayArtifact(h.store, makeReplay(build, { id: 'raw-primary' }))

    const rejection = runTool(h, { action: 'play', id: 'raw-primary', target: 'primary' })
    await expect(rejection).rejects.toThrow(NO_VICE_SESSION_MESSAGE)
    await expect(rejection).rejects.not.toThrow(/ERROR --/)
    expect(h.control.frameAdvance).not.toHaveBeenCalled()
  })
})
