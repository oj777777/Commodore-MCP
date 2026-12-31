// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { ToolPermission } from '../../core/shared/ai'
import type { BuildIdentity, BuildResult } from '../../core/shared/types'
import { computeBuildIdentity } from '../../core/main/build/identity'
import { ArtifactStore } from '../../core/main/vice/artifacts'
import { storeBuild } from '../../core/main/vice/buildStore'
import type { ViceRegisterMap } from '../../core/main/vice/client'
import type { TimingSnapshot } from '../../core/main/vice/control'
import type { FrameAdvanceOptions, FrameAdvanceResult } from '../../core/main/vice/frames'
import type { PreparedSnapshot } from '../../core/main/vice/snapshot'
import type { ViceSessionStartOptions } from '../../core/main/vice/session'
import type { SnapshotForkControlLike, SnapshotForkSessionLike } from '../../core/main/vice/snapshotFork'
import type { McpSession } from '../session'
import { snapshotForkTool } from './snapshotFork'
import type { McpToolContext } from './types'

const tempRoots: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const MAIN = 0x0810
const LABELS = { main: MAIN }
const PRG = Buffer.from([0x01, 0x08, 0xea, 0x60])

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

class ToolSession implements SnapshotForkSessionLike {
  readonly startCalls: ViceSessionStartOptions[] = []
  readonly stopCalls: number[] = []
  readonly dumpCalls: string[] = []
  readonly writeCalls: Array<{ start: number; bytes: number[] }> = []
  readonly log: string[] = []
  readonly baselineMemory: Buffer
  readonly initialRegisters: ViceRegisterMap
  state: string
  live: boolean
  textAvailable = true
  checkpoint?: number
  runningBuild?: BuildIdentity
  stateGeneration = 0
  restoreCount = 0
  lastOptions?: { model?: string; sidModel?: string }
  registersState: ViceRegisterMap = {
    PC: MAIN,
    A: 0,
    X: 0,
    Y: 0,
    SP: 0xff,
    FL: 0x24,
    LIN: 100,
    CYC: 0
  }
  memory = Buffer.alloc(0x10000)
  warpEnabled = false

  constructor(options: { state?: string; live?: boolean } = {}) {
    this.state = options.state ?? 'idle'
    this.live = options.live ?? (this.state === 'running' || this.state === 'stopped')
    this.baselineMemory = Buffer.from(this.memory)
    this.initialRegisters = { ...this.registersState }
  }

  setRunningBuildState(build: BuildIdentity | undefined): void {
    this.runningBuild = build
  }

  async start(options: ViceSessionStartOptions): Promise<void> {
    this.log.push('start')
    this.startCalls.push({ ...options })
    this.state = 'stopped'
    this.live = true
    this.lastOptions = {
      ...(options.model !== undefined ? { model: options.model } : {}),
      ...(options.sidModel !== undefined ? { sidModel: options.sidModel } : {})
    }
  }

  async stop(): Promise<void> {
    this.log.push('stop')
    this.stopCalls.push(Date.now())
    this.state = 'idle'
    this.live = false
  }

  async pause(): Promise<void> {
    this.log.push('pause')
    this.state = 'stopped'
  }

  async run(): Promise<void> {
    this.log.push('run')
    this.state = 'running'
  }

  async dumpSnapshot(filename: string): Promise<void> {
    this.log.push('dump')
    this.dumpCalls.push(filename)
    writeFileSync(filename, Buffer.from('PRIMARY-TOOL-VSF'))
  }

  async undumpSnapshot(): Promise<number> {
    this.stateGeneration += 1
    return MAIN
  }

  async clearKnownCheckpoints(): Promise<number> {
    return 0
  }

  async registers(): Promise<ViceRegisterMap> {
    return { ...this.registersState }
  }

  async readMemory(start: number, end: number): Promise<number[]> {
    return Array.from(this.memory.subarray(start, end + 1))
  }

  async banksAvailable(): Promise<Array<{ id: number; name: string }>> {
    return [
      { id: 0, name: 'default' },
      { id: 1, name: 'ram' }
    ]
  }

  async readMemoryBank(bank: string, start: number, end: number): Promise<Buffer> {
    if (bank !== 'default' && bank !== 'ram') throw new Error(`unknown bank ${bank}`)
    return Buffer.from(this.memory.subarray(start, end + 1))
  }

  async writeMemory(start: number, bytes: Buffer): Promise<void> {
    this.log.push(`write:${start}:${bytes.length}`)
    this.writeCalls.push({ start, bytes: Array.from(bytes) })
    bytes.copy(this.memory, start)
  }

  resetFromSnapshot(): void {
    this.baselineMemory.copy(this.memory)
    this.registersState = { ...this.initialRegisters }
    this.state = 'stopped'
    this.stateGeneration += 1
  }
}

class ToolControl implements SnapshotForkControlLike {
  readonly advanceCalls: FrameAdvanceOptions[] = []
  readonly joystickCalls: Array<{ port: 1 | 2; action: string; mask: number; frame: number }> = []
  readonly restored: PreparedSnapshot[] = []
  readonly pauseCalls: number[] = []
  readonly resumeCalls: Array<{ resume: boolean; succeeded: boolean; wasRunning: boolean }> = []
  readonly session: ToolSession
  frame = 0
  cycles = 0
  boundaryLine = 250
  rasterLine = 100
  private readonly held = new Set<1 | 2>()
  private advanceImpl?: (
    control: ToolControl,
    options: FrameAdvanceOptions
  ) => Promise<FrameAdvanceResult | undefined> | FrameAdvanceResult | undefined
  readonly frameCycles = 19656

  constructor(session: ToolSession, advanceImpl?: ToolControl['advanceImpl']) {
    this.session = session
    this.advanceImpl = advanceImpl
  }

  timingSnapshot(): TimingSnapshot {
    return {
      cycles: this.cycles,
      frame: this.frame,
      rasterLine: this.rasterLine,
      rasterCycle: 0,
      videoStandard: 'PAL',
      cyclesPerLine: 63,
      linesPerFrame: 312,
      frameBoundaryLine: this.boundaryLine,
      atFrameBoundary: this.rasterLine === this.boundaryLine
    }
  }

  async timing(): Promise<TimingSnapshot> {
    return this.timingSnapshot()
  }

  async resetEpoch(boundaryLine?: number): Promise<void> {
    this.boundaryLine = boundaryLine ?? 250
    this.frame = 0
    this.cycles = 0
  }

  async frameAdvance(options: FrameAdvanceOptions): Promise<FrameAdvanceResult> {
    this.advanceCalls.push({ ...options })
    if (this.advanceImpl) {
      const override = await this.advanceImpl(this, options)
      if (override !== undefined) return override
    }
    const boundary = options.boundaryLine ?? this.boundaryLine
    this.boundaryLine = boundary
    const from = this.timingSnapshot()
    if (options.align && this.rasterLine !== boundary) this.rasterLine = boundary
    let framesAdvanced = 0
    for (let index = 0; index < options.count; index += 1) {
      this.frame += 1
      this.cycles += this.frameCycles
      framesAdvanced += 1
    }
    this.rasterLine = boundary
    const to = this.timingSnapshot()
    return {
      completed: true,
      from,
      to,
      framesAdvanced,
      cyclesDelta: to.cycles - from.cycles,
      cyclesPerFrame: framesAdvanced > 0 ? this.frameCycles : null,
      boundaryLine: boundary
    }
  }

  async joystick(options: {
    port: 1 | 2
    action: 'set' | 'press' | 'release'
    up?: boolean
    down?: boolean
    left?: boolean
    right?: boolean
    fire?: boolean
    frames?: number
  }): Promise<{ mask: number; position: TimingSnapshot }> {
    let mask = 0
    if (options.action !== 'release') {
      if (options.up) mask |= 0x01
      if (options.down) mask |= 0x02
      if (options.left) mask |= 0x04
      if (options.right) mask |= 0x08
      if (options.fire) mask |= 0x10
    }
    if (options.action === 'release' || mask === 0) this.held.delete(options.port)
    else this.held.add(options.port)
    this.joystickCalls.push({
      port: options.port,
      action: options.action,
      mask,
      frame: this.frame
    })
    return { mask, position: this.timingSnapshot() }
  }

  heldJoystickPortsInUse(): Array<1 | 2> {
    return [...this.held].sort((left, right) => left - right)
  }

  async releaseHeldJoystickInputs(): Promise<void> {
    for (const port of this.heldJoystickPortsInUse()) {
      await this.joystick({ port, action: 'release' })
    }
    this.held.clear()
  }

  async restorePreparedSnapshot(prepared: PreparedSnapshot): Promise<void> {
    this.restored.push(prepared)
    this.session.resetFromSnapshot()
    this.session.setRunningBuildState(prepared.manifest.build)
    this.frame = 0
    this.cycles = 0
    this.boundaryLine = 250
  }

  async pausePrimary(): Promise<{ wasRunning: boolean }> {
    const wasRunning = this.session.state === 'running'
    this.pauseCalls.push(Date.now())
    if (wasRunning) await this.session.pause()
    return { wasRunning }
  }

  async resumePrimary(
    state: { wasRunning: boolean },
    options: { resume: boolean; succeeded: boolean }
  ): Promise<boolean> {
    this.resumeCalls.push({
      resume: options.resume,
      succeeded: options.succeeded,
      wasRunning: state.wasRunning
    })
    if (!options.resume || !options.succeeded || !state.wasRunning) return false
    await this.session.run()
    return true
  }
}

interface HarnessOptions {
  permissions?: ToolPermission[]
  primary?: boolean
  primaryState?: string
  signal?: AbortSignal
  nowMs?: number
  lastBuild?: boolean
  availableParallelism?: () => number
  freeMemBytes?: () => number
  hiddenStateReuseDeterministic?: boolean
  viceVersion?: string
}

async function makeHarness(options: HarnessOptions = {}): Promise<{
  root: string
  projectDir: string
  store: ArtifactStore
  identity: BuildIdentity
  permissions: Set<ToolPermission>
  vice: ToolSession
  control: ToolControl
  context: McpToolContext
  sessions: ToolSession[]
  controls: ToolControl[]
  createSession: ReturnType<typeof vi.fn>
  createControl: ReturnType<typeof vi.fn>
  tool: ReturnType<typeof snapshotForkTool>
  call: (raw: unknown, context?: McpToolContext) => Promise<Record<string, unknown>>
  makeSnapshot: (name?: string) => {
    name: string
    path: string
    bytes: Buffer
    sha256: string
  }
}> {
  const root = mkdtempSync(join(tmpdir(), 'cs-snapshot-fork-tool-'))
  tempRoots.push(root)
  const projectDir = join(root, 'project')
  mkdirSync(projectDir, { recursive: true })
  writeFileSync(join(projectDir, 'main.asm'), '* = $0801\n rts\n')
  const permissions = new Set<ToolPermission>(
    options.permissions ?? ['read', 'write', 'emulator-control', 'emulator-write']
  )
  const store = new ArtifactStore({
    projectDir,
    root: join(root, 'artifacts'),
    projectWrite: permissions.has('write')
  })
  const identity = computeBuildIdentity({
    projectDir,
    entryFile: 'main.asm',
    machine: 'c64',
    toolchain: '64tass',
    prg: PRG,
    labels: LABELS,
    entryAddress: MAIN,
    createdAt: '2026-01-01T00:00:00.000Z',
    serverVersion: '4.0.0'
  })
  const stored = await storeBuild(store, identity, PRG, LABELS)
  const lastBuild: BuildResult = {
    ok: true,
    problems: [],
    artifacts: { prg: stored.prgPath, labels: LABELS, build: identity }
  }
  const primaryState = options.primaryState ?? (options.primary ? 'running' : 'idle')
  const vice = new ToolSession({
    state: primaryState,
    live: primaryState === 'running' || primaryState === 'stopped'
  })
  if (options.primary) {
    vice.setRunningBuildState(identity)
    vice.lastOptions = { model: 'c64', sidModel: '6581' }
  }
  const control = new ToolControl(vice)
  const sessions: ToolSession[] = []
  const controls: ToolControl[] = []
  const createSession = vi.fn(() => {
    const session = new ToolSession()
    sessions.push(session)
    return session
  })
  const createControl = vi.fn((input: { session: SnapshotForkSessionLike }) => {
    if (input.session === vice) return control
    const created = new ToolControl(input.session as ToolSession)
    controls.push(created)
    return created
  })
  const session = {
    projectDir,
    config: { schemaVersion: 1, name: 'snapshot-fork', machine: 'c64', toolchain: '64tass' },
    artifacts: store,
    videoStandard: 'PAL',
    lastBuild: options.lastBuild === false ? undefined : lastBuild,
    vice,
    control,
    permissions,
    allows: (permission: ToolPermission) => permissions.has(permission),
    withResume: vi.fn(async <T>(fn: () => Promise<T>): Promise<T> => fn())
  } as unknown as McpSession
  const context: McpToolContext = {
    session,
    signal: options.signal ?? new AbortController().signal,
    tools: new Map()
  }
  const tool = snapshotForkTool({
    createSession,
    createControl,
    now: () => new Date(options.nowMs ?? Date.UTC(2026, 0, 2, 3, 4, 5)),
    wallClock: () => options.nowMs ?? Date.UTC(2026, 0, 2, 3, 4, 5),
    newId: () => 'toolid',
    viceVersion: () => options.viceVersion ?? '3.9',
    cleanupGraceMs: 1000,
    ...(options.availableParallelism !== undefined
      ? { availableParallelism: options.availableParallelism }
      : {}),
    ...(options.freeMemBytes !== undefined ? { freeMemBytes: options.freeMemBytes } : {}),
    ...(options.hiddenStateReuseDeterministic !== undefined
      ? { hiddenStateReuseDeterministic: options.hiddenStateReuseDeterministic }
      : {})
  })
  const call = async (
    raw: unknown,
    callContext?: McpToolContext
  ): Promise<Record<string, unknown>> =>
    (await tool.execute(tool.parse(raw), callContext ?? context)) as Record<string, unknown>
  const makeSnapshot = (
    name = 'base'
  ): {
    name: string
    path: string
    bytes: Buffer
    sha256: string
  } => {
    const directory = join(store.root, 'snapshots')
    mkdirSync(directory, { recursive: true })
    const bytes = Buffer.from(`TOOL-VSF-${name}`)
    const path = join(directory, `${name}.vsf`)
    writeFileSync(path, bytes)
    writeFileSync(
      join(directory, `${name}.json`),
      `${JSON.stringify(
        {
          schema: 1,
          name,
          file: `${name}.vsf`,
          bytes: bytes.length,
          sha256: sha256(bytes),
          createdAt: '2026-01-01T00:00:00.000Z',
          machine: 'c64',
          videoStandard: 'PAL',
          projectDir,
          viceVersion: '3.9',
          sidModel: '6581',
          labels: 1,
          loadingMethod: 'prg',
          build: identity
        },
        null,
        2
      )}\n`
    )
    return { name, path, bytes, sha256: sha256(bytes) }
  }
  return {
    root,
    projectDir,
    store,
    identity,
    permissions,
    vice,
    control,
    context,
    sessions,
    controls,
    createSession,
    createControl,
    tool,
    call,
    makeSnapshot
  }
}

describe('snapshot_fork tool metadata and schema', () => {
  test('is an emulator-control factory with a terse strict JSON schema and no registry dependency', () => {
    const tool = snapshotForkTool()
    expect(tool.name).toBe('snapshot_fork')
    expect(tool.permission).toBe('emulator-control')
    expect(tool.description.length).toBeLessThanOrEqual(200)
    expect(tool.description).toMatch(/snapshot|fork|trial/i)
    const parameters = tool.parameters as {
      type: string
      additionalProperties: boolean
      properties: Record<string, unknown>
      $comment?: string
    }
    expect(parameters).toMatchObject({
      type: 'object',
      additionalProperties: false
    })
    expect(parameters.properties).toMatchObject({
      snapshot: { type: 'string', minLength: 1, maxLength: 4096 },
      from: { type: 'string', enum: ['primary'] },
      allowViceVersionMismatch: { type: 'boolean' },
      branches: { type: 'integer', minimum: 1, maximum: 1000 },
      trials: { type: 'array', minItems: 1, maxItems: 1000 },
      run: { type: 'object', additionalProperties: false },
      concurrency: { type: 'integer', minimum: 1, maximum: 32 },
      workerMode: { type: 'string', enum: ['reuse', 'fresh'], default: 'reuse' },
      failFast: { type: 'boolean', default: false },
      progressEveryTrials: { type: 'integer', minimum: 1, maximum: 1000, default: 1 },
      timeoutMs: { type: 'integer', minimum: 1000, maximum: 3_600_000 },
      overallTimeoutMs: { type: 'integer', minimum: 1000, maximum: 3_600_000 },
      includeReport: { type: 'boolean', default: false },
      reportName: { type: 'string' },
      exportPath: { type: 'string' },
      overwrite: { type: 'boolean', default: false }
    })
    const text = JSON.stringify(parameters)
    expect(text).toMatch(/--project-write/)
    expect(text).toMatch(/--full or --agent/)
    expect(text).not.toMatch(/registry/)
  })

  test('parse enforces strict request fields, defaults, caps and conflicts without side effects', async () => {
    const h = await makeHarness()
    const parsed = h.tool.parse({
      snapshot: 'base',
      branches: 2,
      run: { frames: 4 }
    }) as unknown as Record<string, unknown>
    expect(parsed).toMatchObject({
      source: 'snapshot',
      snapshot: 'base',
      workerMode: 'reuse',
      failFast: false,
      progressEveryTrials: 1,
      includeReport: false,
      overwrite: false
    })
    expect(() => h.tool.parse({})).toThrow(/snapshot|from/i)
    expect(() =>
      h.tool.parse({ snapshot: 'base', from: 'primary', branches: 1, run: { frames: 1 } })
    ).toThrow(/exactly one/i)
    expect(() => h.tool.parse({ snapshot: 'base', run: { frames: 1 } })).toThrow(
      /branches or trials/i
    )
    expect(() =>
      h.tool.parse({ snapshot: 'base', branches: 1, trials: [{ id: 'a', frames: 1 }] })
    ).toThrow(/branches or trials/i)
    expect(() =>
      h.tool.parse({ snapshot: 'base', branches: 1, run: { frames: 1 }, extra: true })
    ).toThrow(/unknown|unrecognized/i)
    expect(() => h.tool.parse({ snapshot: 'base', branches: 1, run: { frames: 0 } })).toThrow(
      /frames/i
    )
    expect(() =>
      h.tool.parse({ snapshot: 'base', branches: 1, run: { frames: 1_000_001 } })
    ).toThrow(/frames/i)
    expect(() =>
      h.tool.parse({ snapshot: 'base', branches: 1, run: { frames: 1, memoryWrites: [] } })
    ).toThrow(/memoryWrites/i)
    expect(() =>
      h.tool.parse({
        snapshot: 'base',
        branches: 1,
        run: { frames: 1, input: { events: [], replayId: 'x' } }
      })
    ).toThrow(/exactly one/i)
    expect(() =>
      h.tool.parse({
        snapshot: 'base',
        branches: 1,
        run: { frames: 1, checks: { memory: [] } }
      })
    ).toThrow(/memory/i)
    expect(() =>
      h.tool.parse({
        snapshot: 'base',
        branches: 1,
        run: { frames: 1 },
        includeReport: true,
        overwrite: true
      })
    ).toThrow(/overwrite.*exportPath/i)
    expect(() =>
      h.tool.parse({
        snapshot: 'base',
        branches: 1,
        run: { frames: 1 },
        includeReport: true,
        reportName: '../x'
      })
    ).toThrow(/reportName/i)
    expect(() =>
      h.tool.parse({ snapshot: 'base', branches: 1, run: { frames: 1 }, timeoutMs: 999 })
    ).toThrow(/timeoutMs|1000/i)
    expect(() =>
      h.tool.parse({
        from: 'primary',
        branches: 1,
        run: { frames: 1 },
        allowViceVersionMismatch: true
      })
    ).toThrow(/allowViceVersionMismatch.*snapshot/i)
    expect(() =>
      h.tool.parse({
        snapshot: 'base',
        branches: 1,
        run: { frames: 1, checks: { memory: [] } }
      })
    ).toThrow(/memory/i)
    expect(h.createSession).not.toHaveBeenCalled()
    expect(h.createControl).not.toHaveBeenCalled()
  })

  test('parse forwards concurrency seams and hidden-state verdict to the core parser', async () => {
    const h = await makeHarness({
      availableParallelism: () => 9,
      freeMemBytes: () => 768 * 1024 * 1024
    })
    const parsed = h.tool.parse({
      snapshot: 'base',
      branches: 5,
      run: { frames: 10 }
    }) as unknown as {
      concurrency: number
      effectiveConcurrency: number
      timeoutMs: number
    }
    expect(parsed).toMatchObject({
      concurrency: 8,
      effectiveConcurrency: 3,
      timeoutMs: 60_000
    })
  })
})

describe('snapshot_fork tool permissions and preflight', () => {
  const profiles: Array<{ name: string; permissions: ToolPermission[] }> = [
    { name: 'read-only', permissions: ['read'] },
    { name: 'project-write', permissions: ['read', 'write'] },
    { name: 'emulator-control', permissions: ['read', 'emulator-control'] },
    { name: 'agent', permissions: ['read', 'emulator-control', 'emulator-write'] },
    {
      name: 'full',
      permissions: ['read', 'write', 'emulator-control', 'emulator-write']
    }
  ]

  test('every profile denies missing dynamic permissions before any side effect', async () => {
    for (const profile of profiles) {
      const h = await makeHarness({ permissions: profile.permissions })
      h.makeSnapshot('perm')
      if (!profile.permissions.includes('emulator-control')) {
        await expect(
          h.call({ snapshot: 'perm', branches: 1, run: { frames: 1 } }),
          profile.name
        ).rejects.toThrow(
          /emulator-control permission; start the server with --emulator-control or --agent\.$/
        )
        expect(h.createSession, profile.name).not.toHaveBeenCalled()
        expect(h.createControl, profile.name).not.toHaveBeenCalled()
        expect(existsSync(join(h.store.root, 'reports')), profile.name).toBe(false)
        continue
      }
      if (!profile.permissions.includes('emulator-write')) {
        await expect(
          h.call({ snapshot: 'perm', branches: 1, run: { frames: 1 } }),
          profile.name
        ).rejects.toThrow(/emulator-write permission; start the server with --full or --agent\.$/)
        expect(h.createSession, profile.name).not.toHaveBeenCalled()
        expect(h.createControl, profile.name).not.toHaveBeenCalled()
        expect(existsSync(join(h.store.root, 'reports')), profile.name).toBe(false)
        continue
      }
      if (!profile.permissions.includes('write')) {
        await expect(
          h.call({
            snapshot: 'perm',
            branches: 1,
            run: { frames: 1 },
            exportPath: 'out/perm.json'
          }),
          profile.name
        ).rejects.toThrow(/write permission; start the server with --project-write\.$/)
        expect(h.createSession, profile.name).not.toHaveBeenCalled()
        expect(h.createControl, profile.name).not.toHaveBeenCalled()
        expect(existsSync(join(h.store.root, 'reports')), profile.name).toBe(false)
        expect(existsSync(join(h.projectDir, 'out', 'perm.json')), profile.name).toBe(false)
        continue
      }
      const result = await h.call({ snapshot: 'perm', branches: 1, run: { frames: 2 } })
      expect(result, profile.name).toMatchObject({
        ok: true,
        status: 'completed',
        source: 'snapshot',
        tool: 'snapshot_fork'
      })
      expect(result).not.toHaveProperty('exportPath')
    }
  })

  test('read-only denies static permission with no side effects and export preflight rejects before spawn', async () => {
    const h = await makeHarness({ permissions: ['read'] })
    h.makeSnapshot('perm')
    await expect(
      h.call({ snapshot: 'perm', branches: 1, run: { frames: 1 }, includeReport: true })
    ).rejects.toThrow(/--emulator-control or --agent\.$/)
    expect(h.createSession).not.toHaveBeenCalled()
    expect(existsSync(join(h.store.root, 'reports'))).toBe(false)

    for (const bad of ['../escape.json', '/tmp/escape.json', 'out/report.txt', 'out/link.json']) {
      const badHarness = await makeHarness()
      badHarness.makeSnapshot('perm')
      if (bad === 'out/link.json') {
        mkdirSync(join(badHarness.projectDir, 'out'), { recursive: true })
        writeFileSync(join(badHarness.projectDir, 'out', 'target.json'), '{}')
        const { symlinkSync } = await import('node:fs')
        symlinkSync(
          join(badHarness.projectDir, 'out', 'target.json'),
          join(badHarness.projectDir, 'out', 'link.json')
        )
      }
      await expect(
        badHarness.call({
          snapshot: 'perm',
          branches: 1,
          run: { frames: 1 },
          exportPath: bad
        }),
        bad
      ).rejects.toThrow()
      expect(badHarness.createSession, bad).not.toHaveBeenCalled()
      expect(existsSync(join(badHarness.store.root, 'reports')), bad).toBe(false)
      expect(existsSync(join(badHarness.projectDir, 'out', 'escape.json')), bad).toBe(false)
    }
  })
})

describe('snapshot_fork tool execution through the direct factory', () => {
  test('executes with a fake context, returns exact result keys and creates no report dir when disabled', async () => {
    const h = await makeHarness()
    const snap = h.makeSnapshot('base')
    const result = await h.call({
      snapshot: 'base',
      branches: 2,
      run: { frames: 2 }
    })
    expect(Object.keys(result).sort()).toEqual(
      [
        'build',
        'concurrencyRequested',
        'effectiveConcurrency',
        'framesSummary',
        'machine',
        'ok',
        'progressPath',
        'reportPath',
        'schemaVersion',
        'snapshot',
        'source',
        'status',
        'summary',
        'tool',
        'trials',
        'videoStandard',
        'wallMs',
        'warnings',
        'warpUsed',
        'workerMode'
      ].sort()
    )
    expect(result).toMatchObject({
      schemaVersion: 1,
      tool: 'snapshot_fork',
      ok: true,
      status: 'completed',
      source: 'snapshot',
      snapshot: {
        name: 'base',
        path: snap.path,
        sha256: snap.sha256,
        bytes: snap.bytes.length
      },
      build: h.identity,
      machine: 'c64',
      videoStandard: 'PAL',
      warpUsed: true,
      concurrencyRequested: 8,
      effectiveConcurrency: 2,
      workerMode: 'reuse',
      framesSummary: { min: 2, max: 2, total: 4, requested: 2 },
      summary: {
        total: 2,
        completed: 2,
        passed: 2,
        failed: 0,
        skipped: 0,
        timeout: 0,
        cancelled: 0
      },
      reportPath: null,
      progressPath: null
    })
    expect(result.trials as unknown[]).toHaveLength(2)
    expect(existsSync(join(h.store.root, 'reports'))).toBe(false)
    expect(h.sessions).toHaveLength(2)
    expect(h.sessions.every((session) => session.stopCalls.length === 1)).toBe(true)
    expect(h.controls.every((control) => control.restored.length === 1)).toBe(true)
    expect(h.vice.state).toBe('idle')
    expect(h.tool).not.toBeUndefined()
    expect(h.createSession).toHaveBeenCalledTimes(2)
  })

  test('includeReport and exportPath enable the flat bundle; reportName conflicts and overwrite are confined', async () => {
    const includeOnly = await makeHarness()
    includeOnly.makeSnapshot('rep')
    const included = await includeOnly.call({
      snapshot: 'rep',
      branches: 1,
      run: { frames: 1 },
      includeReport: true
    })
    expect(included.reportPath).toBe(
      join(
        includeOnly.store.root,
        'reports',
        'snapshot_fork-20260102T030405Z-toolid',
        'report.json'
      )
    )
    expect(included.progressPath).toBe(
      join(
        includeOnly.store.root,
        'reports',
        'snapshot_fork-20260102T030405Z-toolid',
        'progress.json'
      )
    )
    expect(included).not.toHaveProperty('exportPath')

    const exported = await makeHarness()
    exported.makeSnapshot('rep')
    const result = await exported.call({
      snapshot: 'rep',
      branches: 1,
      run: { frames: 1 },
      exportPath: 'reports/out.json'
    })
    expect(result.reportPath).not.toBeNull()
    expect(result.progressPath).not.toBeNull()
    expect(result.exportPath).toBe('reports/out.json')
    expect(existsSync(join(exported.projectDir, 'reports', 'out.json'))).toBe(true)
    expect(readFileSync(join(exported.projectDir, 'reports', 'out.json'))).toEqual(
      readFileSync(result.reportPath as string)
    )
    await expect(
      exported.call({
        snapshot: 'rep',
        branches: 1,
        run: { frames: 1 },
        exportPath: 'reports/out.json'
      })
    ).rejects.toThrow(/already exists/i)
    expect(exported.createSession).toHaveBeenCalledTimes(1)
    const overwritten = await exported.call({
      snapshot: 'rep',
      branches: 1,
      run: { frames: 1 },
      exportPath: 'reports/out.json',
      overwrite: true,
      reportName: 'overwritten-tool'
    })
    expect(overwritten.exportPath).toBe('reports/out.json')

    const named = await makeHarness()
    named.makeSnapshot('rep')
    const first = await named.call({
      snapshot: 'rep',
      branches: 1,
      run: { frames: 1 },
      includeReport: true,
      reportName: 'named-run'
    })
    expect(first.reportPath).toBe(join(named.store.root, 'reports', 'named-run', 'report.json'))
    await expect(
      named.call({
        snapshot: 'rep',
        branches: 1,
        run: { frames: 1 },
        includeReport: true,
        reportName: 'named-run'
      })
    ).rejects.toThrow(/already exists|another runId|overwrite/i)
    expect(named.createSession).toHaveBeenCalledTimes(1)
    expect(existsSync(join(named.store.root, 'reports', 'named-run', 'assets'))).toBe(true)
    const progress = JSON.parse(readFileSync(first.progressPath as string, 'utf8')) as Record<
      string,
      unknown
    >
    expect(progress).toEqual({
      schemaVersion: 1,
      runId: 'named-run',
      tool: 'snapshot_fork',
      status: 'completed',
      totalTrials: 1,
      completedTrials: 1,
      passedTrials: 1,
      failedTrials: 0,
      skippedTrials: 0,
      timeoutTrials: 0,
      cancelledTrials: 0,
      updatedAt: '2026-01-02T03:04:05.000Z'
    })
  })

  test('runs from primary preserving running state and temp cleanup through the tool', async () => {
    const h = await makeHarness({ primary: true })
    const result = await h.call({
      from: 'primary',
      branches: 2,
      run: { frames: 2 },
      concurrency: 1
    })
    expect(result).toMatchObject({
      ok: true,
      status: 'completed',
      source: 'primary',
      build: h.identity,
      machine: 'c64',
      model: 'c64'
    })
    expect(result.snapshot).toMatchObject({
      sha256: sha256(Buffer.from('PRIMARY-TOOL-VSF')),
      bytes: Buffer.byteLength('PRIMARY-TOOL-VSF')
    })
    expect(result.snapshot).not.toHaveProperty('name')
    const snapshot = result.snapshot as { path: string }
    expect(h.vice.dumpCalls).toEqual([snapshot.path])
    expect(existsSync(snapshot.path)).toBe(false)
    expect(h.vice.state).toBe('running')
    expect(h.control.pauseCalls).toHaveLength(1)
    expect(h.control.resumeCalls).toEqual([{ resume: true, succeeded: true, wasRunning: true }])
    expect(existsSync(join(h.store.root, 'snapshots'))).toBe(false)
    expect(h.sessions).toHaveLength(1)
    expect(h.sessions[0]!.stopCalls).toHaveLength(1)
    expect(h.controls[0]!.restored[0]!.manifest.build).toEqual(h.identity)
  })

  test('forwards hidden-state reuse verdict seam and routes to fresh workers with warning', async () => {
    const h = await makeHarness({ hiddenStateReuseDeterministic: false })
    h.makeSnapshot('sid')
    const result = await h.call({
      snapshot: 'sid',
      branches: 2,
      run: { frames: 2 },
      concurrency: 1
    })
    expect(result).toMatchObject({ ok: true, workerMode: 'reuse' })
    expect((result.warnings as string[]).join(' ')).toMatch(/fresh workers for gone\/hidden cases/i)
    expect(h.sessions).toHaveLength(2)
    expect(h.sessions.every((session) => session.stopCalls.length === 1)).toBe(true)
  })

  test('returns structured cancelled partial report/progress for a pre-aborted context without spawning', async () => {
    const controller = new AbortController()
    controller.abort()
    const h = await makeHarness({ signal: controller.signal })
    h.makeSnapshot('base')
    const result = await h.call({
      snapshot: 'base',
      branches: 2,
      run: { frames: 4 },
      includeReport: true,
      reportName: 'cancelled-tool',
      exportPath: 'out/cancelled.json'
    })
    expect(result).toMatchObject({
      ok: false,
      status: 'cancelled',
      reportPath: join(h.store.root, 'reports', 'cancelled-tool', 'report.json'),
      progressPath: join(h.store.root, 'reports', 'cancelled-tool', 'progress.json'),
      exportPath: 'out/cancelled.json'
    })
    expect(
      (result.trials as Array<Record<string, unknown>>).every((trial) => trial.status === 'skipped')
    ).toBe(true)
    expect(h.createSession).not.toHaveBeenCalled()
    expect(h.createControl).not.toHaveBeenCalled()
    const report = JSON.parse(readFileSync(result.reportPath as string, 'utf8')) as Record<
      string,
      unknown
    >
    expect(report).toMatchObject({ status: 'cancelled', ok: false, kind: 'snapshot_fork' })
    expect(existsSync(join(h.projectDir, 'out', 'cancelled.json'))).toBe(true)
  })

  test('documentation matches the snapshot_fork contract', async () => {
    const manualPath = existsSync(join(process.cwd(), 'docs', 'mcp-manual.md'))
      ? join(process.cwd(), 'docs', 'mcp-manual.md')
      : join(process.cwd(), 'MANUAL.md')
    const manual = readFileSync(manualPath, 'utf8')
    expect(manual).toContain('snapshot_fork')
    expect(manual).toMatch(/snapshot_fork[\s\S]*progress\.jsonl/i)
    expect(manual).toContain('--project-write')
    expect(manual).toMatch(/emulator-write[\s\S]*--full or --agent/i)
    expect(manual).toMatch(/workerMode|worker mode/i)
    expect(manual).toMatch(/1,000,000|1000000/)
    expect(manual).toMatch(/uses fresh workers for gone\/hidden cases/i)
  })
})
