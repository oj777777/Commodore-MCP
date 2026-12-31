// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { ToolPermission } from '../../core/shared/ai'
import type { BuildIdentity, BuildResult, MachineId } from '../../core/shared/types'
import { computeBuildIdentity } from '../../core/main/build/identity'
import { ArtifactStore } from '../../core/main/vice/artifacts'
import { storeBuild } from '../../core/main/vice/buildStore'
import type { CheckpointOptions, ViceRegisterMap } from '../../core/main/vice/client'
import {
  parseSpriteMuxRequest,
  type SpriteMuxControlLike,
  type SpriteMuxSession
} from '../../core/main/vice/spriteMux'
import type { StopInfo, ViceSessionStartOptions } from '../../core/main/vice/session'
import type { McpSession } from '../session'
import { spriteMuxTool } from './spriteMux'
import type { McpToolContext } from './types'

const tempRoots: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const MAIN = 0x0810
const LABELS = { main: MAIN }
const PRG = Buffer.from([0x01, 0x08, 0xea, 0x60])
const SOLID = Buffer.alloc(63, 0xff)

type ScriptEvent =
  | { kind: 'delimiter'; line: number; setup?: (session: FakeSession) => void }
  | {
      kind: 'write'
      address: number
      value: number
      line: number
      cycle?: number
      pc?: number
      setup?: (session: FakeSession) => void
    }
  | { kind: 'hang'; hook?: () => void }

class FakeSession implements SpriteMuxSession {
  readonly startOptions: ViceSessionStartOptions[] = []
  readonly checkpoints: Array<{ id: number; owner: string; options: CheckpointOptions }> = []
  readonly removed: number[] = []
  readonly conditions: Array<{ checkpoint: number; expression: string }> = []
  readonly readMemoryCalls: Array<{ start: number; end: number; io: boolean }> = []
  state = 'idle'
  live = false
  checkpoint?: number
  runningBuild?: BuildIdentity
  lastOptions?: ViceSessionStartOptions
  pauseCalls = 0
  stopCalls = 0
  script: ScriptEvent[] = []
  scriptIndex = 0
  nextId = 200
  delimiterId?: number
  watchByAddress = new Map<number, number>()
  vic = Buffer.alloc(0x30, 0)
  cia = Buffer.from([0x03, 0, 0x3f])
  ram = Buffer.alloc(0x10000, 0)
  registersState: ViceRegisterMap = {
    PC: MAIN,
    A: 0,
    X: 0,
    Y: 0,
    SP: 0xff,
    FL: 0x24,
    LIN: 0,
    CYC: 0
  }
  private pending?: {
    resolve: (stop: StopInfo) => void
    reject: (error: Error) => void
  }

  constructor() {
    this.vic[0x11] = 0x1b
    this.vic[0x18] = 0x15
    for (let slot = 0; slot < 8; slot += 1) {
      this.ram[0x07f8 + slot] = 0x80 + slot
      const address = (0x80 + slot) * 64
      SOLID.copy(this.ram, address)
    }
  }

  setupSprite(slot: number, spec: { x?: number; y?: number; pointer?: number }): void {
    this.vic[slot * 2] = (spec.x ?? 100) & 0xff
    this.vic[slot * 2 + 1] = (spec.y ?? 100) & 0xff
    this.vic[0x15] = (this.vic[0x15]! | (1 << slot)) & 0xff
    this.ram[0x07f8 + slot] = spec.pointer ?? 0x80 + slot
  }

  async start(options: ViceSessionStartOptions): Promise<void> {
    this.startOptions.push({ ...options })
    this.lastOptions = { ...options }
    this.live = true
    this.state = 'stopped'
    if (options.breakpointAddr !== undefined) this.checkpoint = 900
  }

  async stop(): Promise<void> {
    this.stopCalls += 1
    this.state = 'idle'
    this.live = false
    if (this.pending) {
      const pending = this.pending
      this.pending = undefined
      pending.reject(new Error('session stopped'))
    }
  }

  async pause(): Promise<void> {
    this.pauseCalls += 1
    this.state = 'stopped'
  }

  async run(): Promise<void> {
    this.state = 'running'
    if (this.pending) Promise.resolve().then(() => this.advance())
  }

  async registers(): Promise<ViceRegisterMap> {
    return { ...this.registersState }
  }

  async readMemory(start: number, end: number, io = false): Promise<number[]> {
    this.readMemoryCalls.push({ start, end, io })
    if (io) {
      if (start >= 0xd000 && end <= 0xd02f) {
        const result: number[] = []
        for (let address = start; address <= end; address += 1) {
          if (address === 0xdd00) result.push(this.cia[0]!)
          else if (address === 0xdd01) result.push(this.cia[1]!)
          else if (address === 0xdd02) result.push(this.cia[2]!)
          else if (address >= 0xd000 && address <= 0xd02f) {
            result.push(this.vic[address - 0xd000] ?? 0)
          } else result.push(0)
        }
        return result
      }
      if (start === 0xdd00 && end === 0xdd02) return Array.from(this.cia)
      if (start === 0xdd00) return [this.cia[0]!]
    }
    const result: number[] = []
    for (let address = start; address <= end; address += 1) {
      result.push(this.ram[address] ?? 0)
    }
    return result
  }

  async readMemoryBank(bank: string, start: number, end: number): Promise<Buffer | number[]> {
    if (bank !== 'ram' && bank !== 'default') throw new Error(`unknown bank ${bank}`)
    return Buffer.from(this.ram.subarray(start, end + 1))
  }

  async runToEntry(): Promise<{ pc: number; registers: ViceRegisterMap }> {
    this.checkpoint = undefined
    this.state = 'stopped'
    return { pc: MAIN, registers: { ...this.registersState } }
  }

  async createInternalCheckpoint(
    owner: import('../../core/main/vice/checkpoints').InternalCheckpointOwner,
    options: CheckpointOptions,
    options2?: { rearmable?: boolean; meta?: Record<string, unknown> }
  ): Promise<number> {
    void options2
    const id = this.nextId
    this.nextId += 1
    this.checkpoints.push({ id, owner: String(owner), options: { ...options } })
    if (options.operation === 0x04) this.delimiterId = id
    if (options.operation === 0x02) this.watchByAddress.set(options.start, id)
    return id
  }

  async deleteInternalCheckpoint(
    checkpoint: number,
    owner: import('../../core/main/vice/checkpoints').InternalCheckpointOwner
  ): Promise<void> {
    const record = this.checkpoints.find((entry) => entry.id === checkpoint)
    if (!record) throw new Error(`Unknown internal checkpoint ${checkpoint}.`)
    if (record.owner !== owner) throw new Error('Unexpected owner.')
    this.removed.push(checkpoint)
    this.checkpoints.splice(this.checkpoints.indexOf(record), 1)
    if (checkpoint === this.delimiterId) this.delimiterId = undefined
    for (const [address, id] of this.watchByAddress) {
      if (id === checkpoint) this.watchByAddress.delete(address)
    }
  }

  async setCheckpoint(options: CheckpointOptions): Promise<number> {
    const id = this.nextId
    this.nextId += 1
    this.checkpoints.push({ id, owner: 'checkpoint', options: { ...options } })
    return id
  }

  async removeBreakpoint(checkpoint: number): Promise<void> {
    const record = this.checkpoints.find((entry) => entry.id === checkpoint)
    if (!record) throw new Error(`Unknown checkpoint ${checkpoint}.`)
    this.removed.push(checkpoint)
    this.checkpoints.splice(this.checkpoints.indexOf(record), 1)
  }

  async setCondition(checkpoint: number, expression: string): Promise<void> {
    this.conditions.push({ checkpoint, expression })
  }

  waitForStop(): Promise<StopInfo> {
    if (this.pending) return Promise.reject(new Error('A stop wait is already pending.'))
    return new Promise<StopInfo>((resolve, reject) => {
      this.pending = { resolve, reject }
    })
  }

  private pushStop(stop: StopInfo): void {
    const pending = this.pending
    this.pending = undefined
    this.state = 'stopped'
    pending?.resolve(stop)
  }

  private advance(): void {
    const event = this.script[this.scriptIndex]
    this.scriptIndex += 1
    if (!event) {
      this.pending?.reject(new Error('no scripted stop'))
      this.pending = undefined
      return
    }
    if (event.kind === 'hang') {
      event.hook?.()
      return
    }
    event.setup?.(this)
    this.registersState = { ...this.registersState, LIN: event.line, CYC: 0 }
    if (event.kind === 'write') {
      const id = this.watchByAddress.get(event.address)
      if (id === undefined) {
        this.pending?.reject(new Error('no watchpoint'))
        this.pending = undefined
        return
      }
      if (event.address === 0xdd00) this.cia[0] = event.value & 0xff
      else if (event.address >= 0xd000 && event.address <= 0xd02f) {
        this.vic[event.address - 0xd000] = event.value & 0xff
      } else this.ram[event.address] = event.value & 0xff
      this.pushStop({
        pc: event.pc ?? MAIN,
        checkpoint: id,
        registers: { ...this.registersState },
        seq: this.scriptIndex,
        cause: 'checkpoint',
        source: 'watchpoint'
      })
      return
    }
    if (this.delimiterId === undefined) {
      this.pending?.reject(new Error('no delimiter'))
      this.pending = undefined
      return
    }
    this.pushStop({
      pc: MAIN,
      checkpoint: this.delimiterId,
      registers: { ...this.registersState },
      seq: this.scriptIndex,
      cause: 'checkpoint',
      source: 'target-checkpoint'
    })
  }
}

class FakeControl implements SpriteMuxControlLike {
  readonly restored: unknown[] = []
  readonly resumeCalls: Array<{ resume: boolean; succeeded: boolean }> = []
  readonly session: FakeSession

  constructor(session: FakeSession) {
    this.session = session
  }

  async restorePreparedSnapshot(prepared: unknown): Promise<void> {
    this.restored.push(prepared)
    this.session.state = 'stopped'
  }

  async pausePrimary(): Promise<{ wasRunning: boolean }> {
    const wasRunning = this.session.state === 'running'
    if (wasRunning) await this.session.pause()
    return { wasRunning }
  }

  async resumePrimary(
    state: { wasRunning: boolean },
    options: { resume: boolean; succeeded: boolean }
  ): Promise<boolean> {
    this.resumeCalls.push({ resume: options.resume, succeeded: options.succeeded })
    if (!options.succeeded || !options.resume || !state.wasRunning) return false
    await this.session.run()
    return true
  }
}

function twoSampleScript(session: FakeSession): void {
  session.script = [
    { kind: 'delimiter', line: 1 },
    {
      kind: 'delimiter',
      line: 0,
      setup: () => {
        session.setupSprite(0, { x: 100, y: 100, pointer: 0x80 })
        session.setupSprite(1, { x: 150, y: 120, pointer: 0x81 })
      }
    },
    { kind: 'delimiter', line: 311 }
  ]
}

interface HarnessOptions {
  machine?: MachineId
  permissions?: ToolPermission[]
  signal?: AbortSignal
  primary?: boolean
  primaryState?: string
  noStore?: boolean
  script?: (session: FakeSession) => void
  nowMs?: number
  snapshot?: boolean
  wallClock?: () => number
}

interface Harness {
  root: string
  projectDir: string
  store: ArtifactStore
  identity: BuildIdentity
  permissions: Set<ToolPermission>
  vice: FakeSession
  control: FakeControl
  sessions: FakeSession[]
  controls: FakeControl[]
  createSession: ReturnType<typeof vi.fn>
  createControl: ReturnType<typeof vi.fn>
  tool: ReturnType<typeof spriteMuxTool>
  context: McpToolContext
  call: (raw: unknown, context?: McpToolContext) => Promise<Record<string, unknown>>
}

async function makeHarness(options: HarnessOptions = {}): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), 'cs-sprite-mux-tool-'))
  tempRoots.push(root)
  const projectDir = join(root, 'project')
  mkdirSync(join(projectDir, 'build'), { recursive: true })
  writeFileSync(
    join(projectDir, 'commodore-studio.json'),
    JSON.stringify({
      schemaVersion: 1,
      name: 'sprite-mux-tool',
      machine: options.machine ?? 'c64',
      toolchain: '64tass'
    })
  )
  writeFileSync(join(projectDir, 'build', 'main.prg'), PRG)
  const permissions = new Set<ToolPermission>(
    options.permissions ?? ['read', 'write', 'emulator-control', 'emulator-write']
  )
  const store = new ArtifactStore({
    projectDir,
    root: join(root, 'artifacts'),
    projectWrite: permissions.has('write')
  })
  const machine = options.machine ?? 'c64'
  const identity = computeBuildIdentity({
    projectDir,
    entryFile: 'main.asm',
    machine,
    toolchain: '64tass',
    prg: PRG,
    labels: LABELS,
    entryAddress: MAIN,
    createdAt: '2026-01-01T00:00:00.000Z',
    serverVersion: '4.0.1'
  })
  const stored = await storeBuild(store, identity, PRG, LABELS)
  if (options.snapshot) {
    const snapshots = join(store.root, 'snapshots')
    mkdirSync(snapshots, { recursive: true })
    const bytes = Buffer.from('VSF-TOOL', 'utf8')
    const sha = createHash('sha256').update(bytes).digest('hex')
    writeFileSync(join(snapshots, 'snap.vsf'), bytes)
    writeFileSync(
      join(snapshots, 'snap.json'),
      JSON.stringify({
        schema: 1,
        name: 'snap',
        file: 'snap.vsf',
        bytes: bytes.length,
        sha256: sha,
        createdAt: '2026-01-01T00:00:00.000Z',
        machine: 'c64',
        videoStandard: 'PAL',
        projectDir,
        viceVersion: '3.9',
        sidModel: '6581',
        build: identity
      })
    )
  }
  const lastBuild: BuildResult = {
    ok: true,
    problems: [],
    artifacts: { prg: stored.prgPath, labels: LABELS, build: identity }
  }
  const primaryState = options.primaryState ?? (options.primary ? 'running' : 'idle')
  const vice = new FakeSession()
  vice.state = primaryState
  vice.live = primaryState === 'running' || primaryState === 'stopped'
  if (options.primary) vice.runningBuild = identity
  const sessions: FakeSession[] = []
  const controls: FakeControl[] = []
  const createSession = vi.fn(() => {
    const session = new FakeSession()
    if (options.script) options.script(session)
    else twoSampleScript(session)
    sessions.push(session)
    return session
  })
  const control = new FakeControl(vice)
  const createControl = vi.fn(
    (input: {
      session: SpriteMuxSession
      machine: MachineId
      videoStandard: string
      artifacts: ArtifactStore
    }) => {
      if (input.session === vice) return control
      const created = new FakeControl(input.session as FakeSession)
      controls.push(created)
      return created
    }
  )
  const tool = spriteMuxTool({
    createSession,
    createControl,
    now: () => new Date(options.nowMs ?? Date.UTC(2026, 0, 2, 3, 4, 5)),
    wallClock: options.wallClock ?? (() => options.nowMs ?? Date.UTC(2026, 0, 2, 3, 4, 5)),
    newId: () => 'toolid',
    viceVersion: () => '3.9',
    cleanupGraceMs: 1000
  })
  const context = {
    session: {
      projectDir,
      config: {
        schemaVersion: 1,
        name: 'sprite-mux-tool',
        machine,
        toolchain: '64tass'
      },
      artifacts: options.noStore ? undefined : store,
      lastBuild,
      videoStandard: 'PAL',
      vice,
      control,
      permissions,
      allows: (permission: ToolPermission) => permissions.has(permission)
    } as unknown as McpSession,
    signal: options.signal ?? new AbortController().signal,
    tools: new Map()
  } satisfies McpToolContext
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
    sessions,
    controls,
    createSession,
    createControl,
    tool,
    context,
    call
  }
}

describe('sprite_mux_check tool metadata and schema', () => {
  test('is an emulator-control factory with a terse strict JSON schema and no registry dependency', () => {
    const tool = spriteMuxTool()
    expect(tool.name).toBe('sprite_mux_check')
    expect(tool.permission).toBe('emulator-control')
    expect(tool.description.length).toBeGreaterThan(0)
    expect(tool.description.length).toBeLessThanOrEqual(200)
    expect(tool.description).toMatch(/sprite|mux/i)
    const parameters = tool.parameters as {
      type: string
      additionalProperties: boolean
      required: string[]
      properties: Record<string, Record<string, unknown>>
      $comment?: string
    }
    expect(parameters.type).toBe('object')
    expect(parameters.additionalProperties).toBe(false)
    expect(parameters.required).toEqual([])
    expect(parameters.properties.frames).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: 600,
      default: 60
    })
    expect(parameters.properties.sampleEveryLines).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: 311,
      default: 16
    })
    expect(parameters.properties.captureSpriteWrites).toMatchObject({
      type: 'boolean',
      default: true
    })
    expect(parameters.properties.maxWriteEvents).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: 50000,
      default: 20000
    })
    expect(parameters.properties.sprites).toMatchObject({
      type: 'array',
      items: { type: 'integer', minimum: 0, maximum: 7 },
      maxItems: 8,
      uniqueItems: true
    })
    expect(parameters.properties.policy).toMatchObject({
      type: 'string',
      enum: [
        'observational',
        'mux_limits',
        'actors_auras_never_drop',
        'cosmetics_demote_lowest_first'
      ],
      default: 'observational'
    })
    expect(parameters.properties.limits).toMatchObject({
      type: 'object',
      additionalProperties: false
    })
    expect(parameters.properties.roleRules).toMatchObject({
      type: 'array',
      maxItems: 64
    })
    for (const key of [
      'includeCollisions',
      'includeReport',
      'includeImage',
      'includeSpriteSheet',
      'includePerLine'
    ]) {
      expect(parameters.properties[key], key).toMatchObject({ type: 'boolean', default: false })
    }
    expect(parameters.properties.reportName).toMatchObject({
      type: 'string',
      minLength: 1,
      maxLength: 80,
      pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$'
    })
    expect(parameters.properties.exportPath).toMatchObject({ type: 'string' })
    expect(parameters.properties.overwrite).toMatchObject({ type: 'boolean', default: false })
    expect(parameters.properties.snapshot).toMatchObject({ type: 'string' })
    expect(parameters.properties.allowViceVersionMismatch).toMatchObject({ type: 'boolean' })
    expect(parameters.properties.target).toMatchObject({
      type: 'string',
      enum: ['isolated', 'primary'],
      default: 'isolated'
    })
    expect(parameters.properties.source).toMatchObject({
      type: 'string',
      enum: ['last_build', 'running', 'build_id']
    })
    expect(parameters.properties.buildId).toMatchObject({ type: 'string' })
    expect(parameters.properties.resume).toMatchObject({ type: 'boolean', default: false })
    expect(parameters.properties.timeoutMs).toMatchObject({
      type: 'integer',
      minimum: 1000,
      maximum: 300000,
      default: 120000
    })
    expect(parameters.$comment).toMatch(/preflight/i)
    for (const [key, property] of Object.entries(parameters.properties)) {
      if (typeof property.description === 'string') {
        expect(property.description.length, key).toBeLessThanOrEqual(200)
      }
    }
  })

  test('parses defaults and options and rejects invalid combinations through the seam', () => {
    const tool = spriteMuxTool()
    expect(tool.parse({})).toMatchObject({
      target: 'isolated',
      source: 'last_build',
      frames: 60,
      sampleEveryLines: 16,
      captureSpriteWrites: true,
      maxWriteEvents: 20000,
      sprites: [0, 1, 2, 3, 4, 5, 6, 7],
      roleRules: [],
      policy: 'observational',
      includeCollisions: false,
      includeReport: false,
      includeImage: false,
      includeSpriteSheet: false,
      includePerLine: false,
      overwrite: false,
      resume: false,
      timeoutMs: 120000
    })
    expect(
      tool.parse({
        frames: 2,
        sampleEveryLines: 1,
        sprites: [7, 0],
        target: 'primary',
        source: 'running',
        resume: true,
        includePerLine: true
      })
    ).toMatchObject({
      frames: 2,
      sampleEveryLines: 1,
      sprites: [0, 7],
      target: 'primary',
      source: 'running',
      resume: true,
      includePerLine: true
    })
    for (const bad of [
      { frames: 0 },
      { frames: 601 },
      { sampleEveryLines: 0 },
      { sampleEveryLines: 312 },
      { maxWriteEvents: 0 },
      { maxWriteEvents: 50001 },
      { timeoutMs: 999 },
      { timeoutMs: 300001 },
      { sprites: [0, 0] },
      { sprites: [8] },
      { limits: null },
      { limits: { nope: 1 } },
      { roleRules: null },
      { roleRules: [{ role: 'actor' }] },
      { roleRules: null, unknown: true },
      { includeImage: 'yes' },
      { reportName: 'x' },
      { overwrite: true },
      { snapshot: 's', target: 'primary' },
      { snapshot: 's', source: 'last_build' },
      { target: 'isolated', resume: true },
      { target: 'primary', buildId: 'b' },
      { source: 'build_id' },
      { buildId: 'b' },
      { policy: 'cosmetics_demote_lowest_first', roleRules: [{ role: 'cosmetic', pointers: [1] }] },
      { extra: true }
    ]) {
      expect(() => tool.parse(bad), JSON.stringify(bad)).toThrow()
    }
    expect(parseSpriteMuxRequest({ frames: 1 }).frames).toBe(1)
  })
})

describe('sprite_mux_check tool permissions, preflight and unsupported machines', () => {
  test('denies missing static/dynamic permissions with canonical messages and no side effects', async () => {
    const noControl = await makeHarness({ permissions: ['read'] })
    await expect(noControl.call({ frames: 1, includeReport: true })).rejects.toThrow(
      'Sprite mux check requires the emulator-control permission; start the server with --emulator-control or --agent.'
    )
    expect(noControl.createSession).not.toHaveBeenCalled()
    expect(existsSync(join(noControl.store.root, 'reports'))).toBe(false)

    const noSnapshot = await makeHarness({ permissions: ['emulator-control'] })
    await expect(
      noSnapshot.call({
        frames: 1,
        snapshot: 'snap',
        includeReport: true,
        exportPath: 'reports/out.json'
      })
    ).rejects.toThrow(
      'Sprite mux check snapshot requires the emulator-write permission; start the server with --full or --agent.'
    )
    expect(noSnapshot.createSession).not.toHaveBeenCalled()
    expect(existsSync(join(noSnapshot.projectDir, 'reports'))).toBe(false)

    const noExport = await makeHarness({ permissions: ['emulator-control'] })
    await expect(
      noExport.call({
        frames: 1,
        includeReport: true,
        reportName: 'preflight',
        exportPath: 'reports/out.json'
      })
    ).rejects.toThrow(
      'Sprite mux check project export requires the write permission; start the server with --project-write.'
    )
    expect(noExport.createSession).not.toHaveBeenCalled()
    expect(existsSync(join(noExport.store.root, 'reports'))).toBe(false)
    expect(existsSync(join(noExport.projectDir, 'reports'))).toBe(false)
  })

  test('returns unsupported early for other machines before store or emulator access', async () => {
    for (const machine of ['vic20', 'pet', 'plus4'] as const) {
      const h = await makeHarness({ machine, noStore: true })
      const result = await h.call({ frames: 1 })
      expect(result, machine).toEqual({
        supported: false,
        machine,
        reason: expect.stringMatching(/C64 and C128|VIC-II/i)
      })
      expect(h.createSession, machine).not.toHaveBeenCalled()
      expect(existsSync(join(h.store.root, 'reports')), machine).toBe(false)
    }
    const invalid = await makeHarness({ machine: 'vic20', noStore: true })
    expect(() => invalid.tool.parse({ frames: 0 })).toThrow()
  })

  test('preflights reportName conflicts, export path confinement and sample caps before spawn', async () => {
    const h = await makeHarness()
    mkdirSync(join(h.store.root, 'reports', 'existing'), { recursive: true })
    await expect(
      h.call({ frames: 1, includeReport: true, reportName: 'existing' })
    ).rejects.toThrow(/already exists|conflict/i)
    expect(h.createSession).not.toHaveBeenCalled()

    await expect(h.call({ frames: 1, exportPath: '../escape.json' })).rejects.toThrow()
    await expect(h.call({ frames: 1, exportPath: 'out.txt' })).rejects.toThrow()
    expect(h.createSession).not.toHaveBeenCalled()

    await expect(h.call({ frames: 600, sampleEveryLines: 1 })).rejects.toThrow(
      /60000|60,000|increase sampleEveryLines|reduce frames/i
    )
    expect(h.createSession).not.toHaveBeenCalled()

    const missingStore = await makeHarness({ noStore: true })
    await expect(missingStore.call({ frames: 1 })).rejects.toThrow(/artifact store|open a project/i)
    expect(missingStore.createSession).not.toHaveBeenCalled()
  })
})

describe('sprite_mux_check tool execution results, reports and cleanup', () => {
  test('executes against the fake host with exact result keys, no report dir and full cleanup', async () => {
    const h = await makeHarness()
    const result = await h.call({ frames: 1, sampleEveryLines: 311 })
    const requiredKeys = [
      'schemaVersion',
      'tool',
      'status',
      'ok',
      'supported',
      'build',
      'serverVersion',
      'machine',
      'videoStandard',
      'target',
      'frames',
      'sampleEveryLines',
      'measurement',
      'policy',
      'decision',
      'scope',
      'roleCoverage',
      'limits',
      'summary',
      'perFrame',
      'swaps',
      'drops',
      'violations',
      'totals',
      'fallback',
      'artifacts',
      'imagesOmitted',
      'reportPath',
      'warnings'
    ]
    for (const key of requiredKeys) expect(result, key).toHaveProperty(key)
    for (const absent of [
      'perLine',
      'collisions',
      '__mcpImages',
      'exportPath',
      'error',
      'partial'
    ]) {
      expect(result, absent).not.toHaveProperty(absent)
    }
    expect(result).toMatchObject({
      schemaVersion: 1,
      tool: 'sprite_mux_check',
      status: 'completed',
      ok: true,
      supported: true,
      build: h.identity,
      serverVersion: '4.0.1',
      machine: 'c64',
      videoStandard: 'PAL',
      target: 'isolated',
      frames: 1,
      sampleEveryLines: 311,
      policy: 'observational',
      decision: 'GO',
      scope: 'observational-only',
      roleCoverage: 'none',
      reportPath: null,
      artifacts: { timelinePng: null, spriteSheet: null },
      imagesOmitted: 0,
      measurement: {
        method: 'line-sampling+sprite-write-trace',
        samplesRequested: 2,
        samplesCollected: 2,
        missedStops: 0,
        duplicateStops: 0,
        complete: true,
        writeTrace: {
          armed: 32,
          events: 0,
          complete: true,
          truncated: false,
          pointerTracking: 'current-screen-address'
        }
      }
    })
    expect(existsSync(join(h.store.root, 'reports'))).toBe(false)
    expect(h.sessions).toHaveLength(1)
    const session = h.sessions[0]!
    expect(session.checkpoints).toEqual([])
    expect(session.removed).toHaveLength(33)
    expect(session.stopCalls).toBe(1)
    expect(session.state).toBe('idle')
    expect(h.vice.state).toBe('idle')
    expect(h.createControl).toHaveBeenCalledTimes(1)
  })

  test('reportName, includeImage/sprite sheet/perLine and exportPath produce assets, inline images and project export', async () => {
    const h = await makeHarness()
    const result = await h.call({
      frames: 1,
      sampleEveryLines: 311,
      includeReport: true,
      reportName: 'tool-run',
      includeImage: true,
      includeSpriteSheet: true,
      includePerLine: true,
      exportPath: 'reports/tool.json'
    })
    const reportPath = join(h.store.root, 'reports', 'tool-run', 'report.json')
    expect(result.reportPath).toBe(reportPath)
    expect(result.exportPath).toBe('reports/tool.json')
    expect(existsSync(reportPath)).toBe(true)
    expect(existsSync(join(h.store.root, 'reports', 'tool-run', 'assets', 'timeline.png'))).toBe(
      true
    )
    expect(
      existsSync(join(h.store.root, 'reports', 'tool-run', 'assets', 'sprite-sheet.png'))
    ).toBe(true)
    expect(result.artifacts).toMatchObject({
      timelinePng: {
        path: join(h.store.root, 'reports', 'tool-run', 'assets', 'timeline.png'),
        bytes: expect.any(Number),
        sha256: expect.stringMatching(/^[0-9a-f]{64}$/)
      },
      spriteSheet: {
        path: join(h.store.root, 'reports', 'tool-run', 'assets', 'sprite-sheet.png'),
        bytes: expect.any(Number),
        sha256: expect.stringMatching(/^[0-9a-f]{64}$/)
      }
    })
    expect(result.__mcpImages).toHaveLength(2)
    expect(result.imagesOmitted).toBe(0)
    expect(result.perLine).toBeDefined()
    expect(readFileSync(join(h.projectDir, 'reports', 'tool.json'))).toEqual(
      readFileSync(reportPath)
    )
    const report = JSON.parse(readFileSync(reportPath, 'utf8')) as Record<string, unknown>
    expect(report).toMatchObject({
      schemaVersion: 1,
      kind: 'sprite_mux_check',
      tool: 'sprite_mux_check',
      runId: 'tool-run',
      status: 'completed',
      ok: true
    })
    expect(report.payload).toMatchObject({
      decision: 'GO',
      reportPath,
      exportPath: 'reports/tool.json'
    })
    expect(report.evidence).toEqual([
      'reports/tool-run/assets/timeline.png',
      'reports/tool-run/assets/sprite-sheet.png'
    ])
    expect(typeof report.deterministicHash).toBe('string')
    expect(result.__mcpImages![0]).toMatchObject({
      mimeType: 'image/png',
      data: expect.any(String)
    })
  })

  test('includeImage alone stores cache artifacts under frames and omits report bundle', async () => {
    const h = await makeHarness()
    const result = await h.call({ frames: 1, sampleEveryLines: 311, includeImage: true })
    expect(result.reportPath).toBeNull()
    expect(result.artifacts).toMatchObject({
      timelinePng: {
        path: join(h.store.root, 'frames', 'sprite-mux-timeline-20260102T030405Z-toolid.png')
      },
      spriteSheet: null
    })
    expect(result.__mcpImages).toHaveLength(1)
    expect(existsSync(join(h.store.root, 'reports'))).toBe(false)
  })

  test('snapshot target restores via isolated control and cleans up', async () => {
    const h = await makeHarness({ snapshot: true })
    const result = await h.call({
      frames: 1,
      sampleEveryLines: 311,
      snapshot: 'snap'
    })
    expect(result.status).toBe('completed')
    expect(h.createControl).toHaveBeenCalledTimes(1)
    expect(h.controls[0]?.restored).toHaveLength(1)
    expect(h.sessions[0]?.startOptions[0]?.prgPath).toBeUndefined()
    expect(h.sessions[0]?.stopCalls).toBe(1)
    expect(existsSync(join(h.store.root, 'snapshots', 'snap.json'))).toBe(true)
  })

  test('returns structured cancelled partial result with partial report and cleans up', async () => {
    const controller = new AbortController()
    const h = await makeHarness({
      signal: controller.signal,
      script: (session) => {
        session.script = [
          { kind: 'delimiter', line: 1 },
          {
            kind: 'delimiter',
            line: 0,
            setup: () => {
              session.setupSprite(0, { x: 100, y: 100, pointer: 0x80 })
            }
          },
          {
            kind: 'hang',
            hook: () => {
              controller.abort()
            }
          }
        ]
      }
    })
    const result = await h.call({
      frames: 1,
      sampleEveryLines: 311,
      includeReport: true,
      reportName: 'cancel-tool'
    })
    expect(result).toMatchObject({
      status: 'cancelled',
      ok: false,
      partial: true,
      error: { code: 'cancelled', message: expect.stringMatching(/cancel/i) },
      reportPath: join(h.store.root, 'reports', 'cancel-tool', 'report.json')
    })
    expect(h.sessions[0]?.checkpoints).toEqual([])
    expect(h.sessions[0]?.removed).toHaveLength(33)
    expect(h.sessions[0]?.stopCalls).toBe(1)
    const report = JSON.parse(readFileSync(result.reportPath as string, 'utf8')) as Record<
      string,
      unknown
    >
    expect(report).toMatchObject({ status: 'cancelled', ok: false })
  })

  test('manual documents request fields, policies, roles, fallback, collision caveat and artifacts', () => {
    const manualPath = existsSync(join(process.cwd(), 'docs', 'mcp-manual.md'))
      ? join(process.cwd(), 'docs', 'mcp-manual.md')
      : join(process.cwd(), 'MANUAL.md')
    const manual = readFileSync(manualPath, 'utf8')
    expect(manual).toContain('sprite_mux_check')
    expect(manual).toMatch(/sprite_mux_check[\s\S]*observational/i)
    expect(manual).toMatch(/roleRules/)
    expect(manual).toMatch(/cosmetics_demote_lowest_first/)
    expect(manual).toMatch(/actors_auras_never_drop/)
    expect(manual).toMatch(/mux_limits/)
    expect(manual).toMatch(/cumulative|read-to-clear/i)
    expect(manual).toMatch(/timeline\.png|sprite-sheet\.png/)
    expect(manual).toMatch(/--emulator-write|--full or --agent/)
    expect(manual).toMatch(/--project-write/)
    expect(manual).toMatch(/deterministic hash/i)
    expect(manual).toMatch(/structurally capped|structural caps/i)
    expect(manual).toMatch(/60,000|60000/)
  })
})
