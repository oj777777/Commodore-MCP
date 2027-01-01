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
import { RunAbortedError } from '../../core/main/vice/cancellation'
import type { ViceRegisterMap } from '../../core/main/vice/client'
import type { TimingSnapshot } from '../../core/main/vice/control'
import type { FrameAdvanceOptions, FrameAdvanceResult } from '../../core/main/vice/frames'
import type { RunFramesControlLike, RunFramesSessionLike } from '../../core/main/vice/runFrames'
import type { ViceSessionStartOptions } from '../../core/main/vice/session'
import type { McpSession } from '../session'
import { runFramesTool } from './runFrames'
import type { McpToolContext } from './types'

const tempRoots: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const MAIN = 0x0810
const LABELS = { main: MAIN }
const PRG = Buffer.from([0x01, 0x08, 0xea, 0x60])

class ToolSession implements RunFramesSessionLike {
  readonly startCalls: ViceSessionStartOptions[] = []
  readonly stopCalls: number[] = []
  readonly writeCalls: Array<{ start: number; bytes: number[] }> = []
  readonly log: string[] = []
  state: string
  live: boolean
  textAvailable = true
  checkpoint?: number
  runningBuild?: BuildIdentity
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
  }

  setRunningBuildState(build: BuildIdentity | undefined): void {
    this.runningBuild = build
  }

  async start(options: ViceSessionStartOptions): Promise<void> {
    this.log.push('start')
    this.startCalls.push({ ...options })
    this.state = 'stopped'
    this.live = true
    if (options.breakpointAddr !== undefined) this.checkpoint = 900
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

  async runToEntry(): Promise<{ pc: number; registers: ViceRegisterMap }> {
    this.log.push('runToEntry')
    this.checkpoint = undefined
    this.state = 'stopped'
    return { pc: MAIN, registers: { ...this.registersState } }
  }

  async textCommand(command: string): Promise<string> {
    if (command === 'warp') return `Warp mode is ${this.warpEnabled ? 'on' : 'off'}.`
    if (command === 'warp on' || command === 'warp off') {
      this.warpEnabled = command === 'warp on'
      return ''
    }
    return ''
  }
}

class ToolControl implements RunFramesControlLike {
  readonly advanceCalls: FrameAdvanceOptions[] = []
  readonly joystickCalls: Array<{ port: 1 | 2; action: string; mask: number; frame: number }> = []
  readonly resumeCalls: Array<{ resume: boolean; succeeded: boolean; wasRunning: boolean }> = []
  readonly pauseCalls: number[] = []
  readonly restored: unknown[] = []
  readonly session: ToolSession
  frame = 0
  cycles = 0
  boundaryLine = 250
  rasterLine = 100
  private held = new Set<1 | 2>()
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
    if (options.signal?.aborted) throw new RunAbortedError('cancelled', 'run_frames')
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

  async restorePreparedSnapshot(prepared: unknown): Promise<void> {
    void prepared
    this.restored.push(prepared)
    this.session.memory.fill(0)
    this.session.state = 'stopped'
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
    if (!options.succeeded || !options.resume || !state.wasRunning) return false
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
  advanceImpl?: ToolControl['advanceImpl']
  lastBuild?: boolean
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
  withResume: ReturnType<typeof vi.fn>
  tool: ReturnType<typeof runFramesTool>
  call: (raw: unknown, context?: McpToolContext) => Promise<Record<string, unknown>>
}> {
  const root = mkdtempSync(join(tmpdir(), 'cs-run-frames-tool-'))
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
    serverVersion: '4.0.2'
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
  if (options.primary) vice.setRunningBuildState(identity)
  const control = new ToolControl(vice, options.advanceImpl)
  const sessions: ToolSession[] = []
  const controls: ToolControl[] = []
  const createSession = vi.fn(() => {
    const session = new ToolSession()
    sessions.push(session)
    return session
  })
  const createControl = vi.fn((input: { session: RunFramesSessionLike }) => {
    if (input.session === vice) return control
    const created = new ToolControl(input.session as ToolSession, options.advanceImpl)
    controls.push(created)
    return created
  })
  const withResume = vi.fn(async <T>(fn: () => Promise<T>): Promise<T> => fn())
  const session = {
    projectDir,
    config: { schemaVersion: 1, name: 'run-frames', machine: 'c64', toolchain: '64tass' },
    artifacts: store,
    videoStandard: 'PAL',
    lastBuild: options.lastBuild === false ? undefined : lastBuild,
    vice,
    control,
    permissions,
    allows: (permission: ToolPermission) => permissions.has(permission),
    withResume
  } as unknown as McpSession
  const context: McpToolContext = {
    session,
    signal: options.signal ?? new AbortController().signal,
    tools: new Map()
  }
  const tool = runFramesTool({
    createSession,
    createControl,
    now: () => new Date(options.nowMs ?? Date.UTC(2026, 0, 2, 3, 4, 5)),
    wallClock: () => options.nowMs ?? Date.UTC(2026, 0, 2, 3, 4, 5),
    newId: () => 'toolid',
    viceVersion: () => '3.9',
    cleanupGraceMs: 1000
  })
  const call = async (
    raw: unknown,
    callContext?: McpToolContext
  ): Promise<Record<string, unknown>> =>
    (await tool.execute(tool.parse(raw), callContext ?? context)) as Record<string, unknown>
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
    withResume,
    tool,
    call
  }
}

describe('run_frames tool metadata and schema', () => {
  test('is an emulator-control factory with a terse strict JSON schema and no registry dependency', () => {
    const tool = runFramesTool()
    expect(tool.name).toBe('run_frames')
    expect(tool.permission).toBe('emulator-control')
    expect(tool.description.length).toBeLessThanOrEqual(200)
    expect(tool.description).toMatch(/frame/i)
    const parameters = tool.parameters as {
      type: string
      additionalProperties: boolean
      required: string[]
      properties: Record<string, unknown>
      $comment?: string
    }
    expect(parameters).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: ['frames']
    })
    expect(parameters.properties).toMatchObject({
      target: { type: 'string', enum: ['isolated', 'primary'], default: 'isolated' },
      source: { type: 'string', enum: ['last_build', 'running', 'build_id'] },
      frames: { type: 'integer', minimum: 1, maximum: 1_000_000 },
      boundaryLine: { type: 'integer', minimum: 1, maximum: 65535, default: 250 },
      align: { type: 'boolean', default: true },
      warp: { type: 'boolean' },
      resume: { type: 'boolean', default: false },
      timeoutMs: { type: 'integer', minimum: 1_000, maximum: 3_600_000 },
      progressEveryFrames: { type: 'integer', minimum: 1, maximum: 1_000_000, default: 1000 },
      includeReport: { type: 'boolean', default: false },
      reportName: { type: 'string' },
      exportPath: { type: 'string' },
      overwrite: { type: 'boolean', default: false },
      memoryWrites: { type: 'array', minItems: 1, maxItems: 16 },
      input: { type: 'object', additionalProperties: false },
      checks: { type: 'object' },
      invariants: { type: 'object' }
    })
    const text = JSON.stringify(parameters)
    expect(text).toMatch(/--project-write/)
    expect(text).toMatch(/--full or --agent/)
    expect(text).not.toMatch(/registry/)
  })

  test('parse enforces strict request fields, defaults, caps and conflicts', async () => {
    const h = await makeHarness()
    const parsed = h.tool.parse({ frames: 10 }) as unknown as Record<string, unknown>
    expect(parsed).toMatchObject({
      target: 'isolated',
      source: 'last_build',
      frames: 10,
      boundaryLine: 250,
      align: true,
      warp: true,
      resume: false,
      timeoutMs: 60_000,
      progressEveryFrames: 1000,
      includeReport: false,
      overwrite: false
    })
    expect(() => h.tool.parse({})).toThrow(/frames/i)
    expect(() => h.tool.parse({ frames: 0 })).toThrow(/frames/i)
    expect(() => h.tool.parse({ frames: 1_000_001 })).toThrow(/frames/i)
    expect(() => h.tool.parse({ frames: 1, unknown: true })).toThrow(/unknown|unrecognized/i)
    expect(() => h.tool.parse({ frames: 1, target: 'primary', source: 'last_build' })).toThrow(
      /source|running/i
    )
    expect(() => h.tool.parse({ frames: 1, source: 'build_id' })).toThrow(/buildId/i)
    expect(() => h.tool.parse({ frames: 1, source: 'last_build', buildId: 'x' })).toThrow(
      /buildId/i
    )
    expect(() => h.tool.parse({ frames: 1, snapshot: 'x', source: 'last_build' })).toThrow(
      /snapshot/i
    )
    expect(() => h.tool.parse({ frames: 1, target: 'isolated', resume: true })).toThrow(/resume/i)
    expect(() => h.tool.parse({ frames: 1, includeReport: true, overwrite: true })).toThrow(
      /overwrite.*exportPath/i
    )
    expect(() => h.tool.parse({ frames: 1, includeReport: true, reportName: '../x' })).toThrow(
      /reportName/i
    )
    expect(() => h.tool.parse({ frames: 1, timeoutMs: 999 })).toThrow(/timeoutMs|>=|1000/i)
    expect(() => h.tool.parse({ frames: 1, checks: { memory: [] } })).toThrow(/memory/i)
    expect(() => h.tool.parse({ frames: 1, invariants: { memory: [] } })).toThrow(/memory/i)
    expect(() =>
      h.tool.parse({ frames: 1, progressEveryFrames: 10, invariants: { progressEveryFrames: 20 } })
    ).toThrow(/progressEveryFrames/i)
    expect(h.createSession).not.toHaveBeenCalled()
    expect(h.createControl).not.toHaveBeenCalled()
  })
})

describe('run_frames tool permissions and preflight', () => {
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
      if (!profile.permissions.includes('emulator-control')) {
        await expect(h.call({ frames: 1 }), profile.name).rejects.toThrow(
          /emulator-control permission; start the server with --emulator-control or --agent\./
        )
        expect(h.createSession, profile.name).not.toHaveBeenCalled()
        expect(h.createControl, profile.name).not.toHaveBeenCalled()
        expect(existsSync(join(h.store.root, 'reports')), profile.name).toBe(false)
        continue
      }
      if (!profile.permissions.includes('emulator-write')) {
        await expect(
          h.call({ frames: 1, memoryWrites: [{ address: 0x1000, bytes: [1] }] }),
          `${profile.name} memoryWrites`
        ).rejects.toThrow(/emulator-write permission; start the server with --full or --agent\./)
        expect(h.createSession, profile.name).not.toHaveBeenCalled()
        expect(h.createControl, profile.name).not.toHaveBeenCalled()
        expect(existsSync(join(h.store.root, 'reports')), profile.name).toBe(false)
        const snap = await makeHarness({ permissions: profile.permissions })
        await expect(
          snap.call({ frames: 1, snapshot: 'missing' }),
          `${profile.name} snapshot`
        ).rejects.toThrow(/emulator-write permission; start the server with --full or --agent\./)
        expect(snap.createSession, profile.name).not.toHaveBeenCalled()
        expect(snap.createControl, profile.name).not.toHaveBeenCalled()
        expect(existsSync(join(snap.store.root, 'reports')), profile.name).toBe(false)
      }
      if (!profile.permissions.includes('write')) {
        await expect(
          h.call({ frames: 1, exportPath: 'out/run.json' }),
          `${profile.name} export`
        ).rejects.toThrow(/write permission; start the server with --project-write\./)
        expect(h.createSession, profile.name).not.toHaveBeenCalled()
        expect(h.createControl, profile.name).not.toHaveBeenCalled()
        expect(existsSync(join(h.projectDir, 'out', 'run.json')), profile.name).toBe(false)
        expect(existsSync(join(h.store.root, 'reports')), profile.name).toBe(false)
      }
      if (
        profile.name === 'full' ||
        profile.name === 'agent' ||
        profile.name === 'emulator-control'
      ) {
        const result = await h.call({ frames: 1 })
        expect(result, profile.name).toMatchObject({
          ok: true,
          status: 'completed',
          framesRequested: 1,
          framesAdvanced: 1
        })
      }
    }
  })

  test('read-only after another flag denies static permission with no side effects', async () => {
    const h = await makeHarness({ permissions: ['read'] })
    await expect(h.call({ frames: 1, includeReport: true })).rejects.toThrow(
      /--emulator-control or --agent\./
    )
    expect(h.createSession).not.toHaveBeenCalled()
    expect(existsSync(join(h.store.root, 'reports'))).toBe(false)
  })

  test('denies snapshot/memoryWrites/export before build, snapshot or report side effects', async () => {
    const memory = await makeHarness({ permissions: ['read', 'emulator-control'] })
    await expect(
      memory.call({ frames: 1, memoryWrites: [{ address: 0x1000, bytes: [1] }] })
    ).rejects.toThrow(/--full or --agent\./)
    expect(memory.createSession).not.toHaveBeenCalled()
    expect(memory.controls).toHaveLength(0)

    const exportDenied = await makeHarness({
      permissions: ['read', 'emulator-control', 'emulator-write']
    })
    await expect(
      exportDenied.call({ frames: 1, exportPath: 'out/run.json', includeReport: true })
    ).rejects.toThrow(/--project-write\./)
    expect(exportDenied.createSession).not.toHaveBeenCalled()
    expect(existsSync(join(exportDenied.store.root, 'reports'))).toBe(false)
    expect(existsSync(join(exportDenied.projectDir, 'out', 'run.json'))).toBe(false)
  })
})

describe('run_frames tool execution through the direct factory', () => {
  test('executes with a fake context, returns exact result keys and creates no report dir when disabled', async () => {
    const h = await makeHarness()
    const result = await h.call({ frames: 2 })
    expect(Object.keys(result).sort()).toEqual(
      [
        'aligned',
        'build',
        'checksSummary',
        'emulatedSeconds',
        'failures',
        'framesAdvanced',
        'framesRequested',
        'inputEventsApplied',
        'machine',
        'ok',
        'progressPath',
        'reportPath',
        'schemaVersion',
        'snapshot',
        'speedFactor',
        'status',
        'target',
        'timing',
        'tool',
        'videoStandard',
        'wallMs',
        'warnings',
        'warpUsed'
      ].sort()
    )
    expect(result).toMatchObject({
      schemaVersion: 1,
      tool: 'run_frames',
      ok: true,
      status: 'completed',
      target: 'isolated',
      framesRequested: 2,
      framesAdvanced: 2,
      aligned: true,
      warpUsed: true,
      reportPath: null,
      progressPath: null,
      inputEventsApplied: 0,
      failures: []
    })
    expect(result.build).toEqual(h.identity)
    expect(result.snapshot).toBeNull()
    expect(result.timing).toMatchObject({
      cyclesPerFrame: 19656,
      cyclesDelta: 2 * 19656,
      expectedCycles: 2 * 19656,
      cycleDrift: 0
    })
    expect(existsSync(join(h.store.root, 'reports'))).toBe(false)
    expect(h.sessions).toHaveLength(1)
    expect(h.sessions[0]!.stopCalls).toHaveLength(1)
    expect(h.controls).toHaveLength(1)
    expect(h.vice.state).toBe('idle')
  })

  test('includeReport and exportPath enable the flat bundle; exportPath implies report and overwrite is confined', async () => {
    const includeOnly = await makeHarness()
    const included = await includeOnly.call({ frames: 1, includeReport: true })
    expect(included.reportPath).toBe(
      join(includeOnly.store.root, 'reports', 'run_frames-20260102T030405Z-toolid', 'report.json')
    )
    expect(included.progressPath).toBe(
      join(includeOnly.store.root, 'reports', 'run_frames-20260102T030405Z-toolid', 'progress.json')
    )
    expect(included).not.toHaveProperty('exportPath')

    const exported = await makeHarness()
    const result = await exported.call({ frames: 1, exportPath: 'reports/out.json' })
    expect(result.reportPath).not.toBeNull()
    expect(result.progressPath).not.toBeNull()
    expect(result.exportPath).toBe('reports/out.json')
    expect(existsSync(join(exported.projectDir, 'reports', 'out.json'))).toBe(true)
    expect(readFileSync(join(exported.projectDir, 'reports', 'out.json'))).toEqual(
      readFileSync(result.reportPath as string)
    )
    expect(existsSync(join(exported.store.root, 'reports'))).toBe(true)

    await expect(exported.call({ frames: 1, exportPath: 'reports/out.json' })).rejects.toThrow(
      /already exists/i
    )
    expect(exported.createSession).toHaveBeenCalledTimes(1)
    const overwritten = await exported.call({
      frames: 1,
      exportPath: 'reports/out.json',
      overwrite: true,
      reportName: 'overwritten-tool'
    })
    expect(overwritten.exportPath).toBe('reports/out.json')

    const named = await makeHarness()
    const first = await named.call({ frames: 1, includeReport: true, reportName: 'named-run' })
    expect(first.reportPath).toBe(join(named.store.root, 'reports', 'named-run', 'report.json'))
    await expect(
      named.call({ frames: 1, includeReport: true, reportName: 'named-run' })
    ).rejects.toThrow(/already exists|another runId|overwrite/i)
    expect(named.createSession).toHaveBeenCalledTimes(1)
    expect(existsSync(join(named.store.root, 'reports', 'named-run', 'assets'))).toBe(true)
  })

  test('exportPath preflight rejects traversal, absolute, non-json, symlink and non-regular targets before spawn', async () => {
    for (const bad of [
      '../escape.json',
      '/tmp/escape.json',
      'out/report.txt',
      'out/link.json',
      'out/dir.json'
    ]) {
      const h = await makeHarness()
      if (bad === 'out/link.json') {
        mkdirSync(join(h.projectDir, 'out'), { recursive: true })
        writeFileSync(join(h.projectDir, 'out', 'target.json'), '{}')
        const { symlinkSync } = await import('node:fs')
        symlinkSync(
          join(h.projectDir, 'out', 'target.json'),
          join(h.projectDir, 'out', 'link.json')
        )
      }
      if (bad === 'out/dir.json') {
        mkdirSync(join(h.projectDir, 'out', 'dir.json'), { recursive: true })
      }
      await expect(h.call({ frames: 1, exportPath: bad }), bad).rejects.toThrow()
      expect(h.createSession, bad).not.toHaveBeenCalled()
      expect(h.createControl, bad).not.toHaveBeenCalled()
      expect(existsSync(join(h.store.root, 'reports')), bad).toBe(false)
      expect(existsSync(join(h.projectDir, 'out', 'escape.json')), bad).toBe(false)
    }
  })

  test('returns structured cancelled partial report/progress for a pre-aborted context without spawning', async () => {
    const controller = new AbortController()
    controller.abort()
    const h = await makeHarness({ signal: controller.signal })
    const result = await h.call({
      frames: 4,
      includeReport: true,
      reportName: 'cancelled-tool',
      exportPath: 'out/cancelled.json'
    })
    expect(result).toMatchObject({
      ok: false,
      status: 'cancelled',
      framesRequested: 4,
      framesAdvanced: 0,
      reportPath: join(h.store.root, 'reports', 'cancelled-tool', 'report.json'),
      progressPath: join(h.store.root, 'reports', 'cancelled-tool', 'progress.json'),
      exportPath: 'out/cancelled.json'
    })
    expect((result.failures as Array<Record<string, unknown>>)[0]).toMatchObject({
      kind: 'cancelled'
    })
    expect(h.createSession).not.toHaveBeenCalled()
    expect(h.createControl).not.toHaveBeenCalled()
    const report = JSON.parse(readFileSync(result.reportPath as string, 'utf8')) as Record<
      string,
      unknown
    >
    expect(report).toMatchObject({ status: 'cancelled', ok: false })
    expect(existsSync(join(h.projectDir, 'out', 'cancelled.json'))).toBe(true)
  })

  test('runs primary checks through ctx.session.withResume and supports primary resume/warp rules', async () => {
    const h = await makeHarness({ primary: true })
    const result = await h.call({
      frames: 1,
      target: 'primary',
      resume: true,
      checks: { memory: [{ address: 0, length: 1 }] }
    })
    expect(result).toMatchObject({
      ok: true,
      status: 'completed',
      target: 'primary',
      framesAdvanced: 1,
      warpUsed: false
    })
    expect(h.withResume).toHaveBeenCalledTimes(1)
    expect(h.control.pauseCalls).toHaveLength(1)
    expect(h.control.resumeCalls).toEqual([{ resume: true, succeeded: true, wasRunning: true }])
    expect(h.vice.state).toBe('running')
    expect(h.createSession).not.toHaveBeenCalled()

    const warp = await makeHarness({ primary: true })
    const warped = await warp.call({ frames: 1, target: 'primary', warp: true })
    expect(warped).toMatchObject({ ok: true, warpUsed: true })
    expect(warp.vice.warpEnabled).toBe(false)

    const unsupported = await makeHarness({ primary: true })
    unsupported.vice.textAvailable = false
    await expect(unsupported.call({ frames: 1, target: 'primary', warp: true })).rejects.toThrow(
      /warp.*text monitor|warp query/i
    )
    expect(unsupported.control.pauseCalls).toEqual([])
    expect(unsupported.vice.state).toBe('running')
  })

  test('runs isolated with snapshot and memoryWrites permissions and cleans snapshot copies', async () => {
    const h = await makeHarness()
    const snapshots = join(h.store.root, 'snapshots')
    mkdirSync(snapshots, { recursive: true })
    const bytes = Buffer.from('VSF-TEST')
    const sha = createHash('sha256').update(bytes).digest('hex')
    writeFileSync(join(snapshots, 's.vsf'), bytes)
    writeFileSync(
      join(snapshots, 's.json'),
      JSON.stringify({
        schema: 1,
        name: 's',
        file: 's.vsf',
        bytes: bytes.length,
        sha256: sha,
        createdAt: '2026-01-01T00:00:00.000Z',
        machine: 'c64',
        videoStandard: 'PAL',
        projectDir: h.projectDir,
        viceVersion: '3.9',
        sidModel: '6581',
        build: h.identity
      })
    )
    const result = await h.call({
      frames: 2,
      snapshot: 's',
      memoryWrites: [{ address: 0x1000, bytes: '0102' }]
    })
    expect(result).toMatchObject({
      ok: true,
      framesRequested: 2,
      framesAdvanced: 2,
      snapshot: { name: 's', path: join(snapshots, 's.vsf'), sha256: sha, bytes: bytes.length }
    })
    expect(h.sessions).toHaveLength(1)
    expect(h.sessions[0]!.writeCalls).toEqual([{ start: 0x1000, bytes: [1, 2] }])
    expect(h.controls[0]!.restored).toHaveLength(1)
    expect(h.sessions[0]!.stopCalls).toHaveLength(1)
    expect(readFileSync(join(snapshots, 's.vsf'))).toEqual(bytes)
  })

  test('documentation matches the run_frames contract', async () => {
    const manualPath = existsSync(join(process.cwd(), 'docs', 'mcp-manual.md'))
      ? join(process.cwd(), 'docs', 'mcp-manual.md')
      : join(process.cwd(), 'MANUAL.md')
    const manual = readFileSync(manualPath, 'utf8')
    expect(manual).toContain('run_frames')
    expect(manual).toMatch(/run_frames[\s\S]*progress\.jsonl/i)
    expect(manual).toContain('--project-write')
    expect(manual).toMatch(/emulator-write[\s\S]*--full or --agent/i)
    expect(manual).toMatch(/memoryWrites|memory writes/i)
    expect(manual).toMatch(/1,000,000|1000000/)
  })
})
