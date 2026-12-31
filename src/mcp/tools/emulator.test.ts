// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { PNG } from 'pngjs'
import { computeBuildIdentity } from '../../core/main/build/identity'
import { describe, expect, test, vi } from 'vitest'
import type { BasicTokenizer } from '../../core/main/build/adapters/petcat'
import type { BuildAndRunDeps, BuildAndRunStartOptions } from '../../core/main/build/orchestrator'
import type { ToolchainAdapter } from '../../core/main/build/toolchain'
import { ArtifactStore } from '../../core/main/vice/artifacts'
import {
  parseCropSidecar,
  type CropMetadata,
  type CropSidecar,
  type DisplayGeometry
} from '../../core/main/vice/display'
import { ViceControl } from '../../core/main/vice/control'
import type { VideoStandard } from '../../core/main/vice/machineProfiles'
import type { ViceSession } from '../../core/main/vice/session'
import { NO_VICE_SESSION_MESSAGE } from '../../core/main/vice/sessionErrors'
import type { ToolPermission } from '../../core/shared/ai'
import type {
  BuildIdentity,
  BuildRequest,
  BuildResult,
  MachineId,
  Problem,
  ProjectConfig,
  RunEntry,
  ViceBreakpoint,
  ViceSessionState,
  ViceStartOptions
} from '../../core/shared/types'
import type { McpSession } from '../session'
import {
  HEX_WRITE_MESSAGE,
  MEMORY_READ_MESSAGE,
  MEMORY_WRITE_MESSAGE,
  emulatorTools
} from './emulator'
import type { McpToolContext, McpToolDef } from './types'

const PROJECT_DIR = '/tmp/commodore-mcp-emulator'
const ALL_PERMISSIONS: ReadonlySet<ToolPermission> = new Set([
  'read',
  'write',
  'emulator-control',
  'emulator-write'
])

interface ViceCall {
  name: string
  args?: unknown
}

/** Recording ViceSession fake: no socket, no child process, no spawning. */
class FakeVice extends EventEmitter {
  state: ViceSessionState = 'idle'
  registersValue: Record<string, number> = {
    PC: 0x0810,
    A: 0x01,
    X: 0x02,
    Y: 0x03,
    SP: 0xfd,
    FL: 0x30,
    LIN: 0x20,
    CYC: 0x0100
  }
  breakpoints: ViceBreakpoint[] = []
  lastRegisters?: Record<string, number>
  readonly internalCheckpoints = new Map<
    number,
    { owner: string; options: { start: number; end: number } }
  >()
  readonly calls: ViceCall[] = []
  readonly memory = new Map<number, number>()
  /** Make monitor commands behave like VICE: the CPU halts on each command. */
  haltOnMonitor = true
  /** run_until needs the resume to actually stop; other tools leave it running. */
  emitStopOnRun = false
  /** Entry breakpoint armed by `start`, which stops the CPU on the next resume. */
  private entryStop: number | null = null
  private pendingLine: number | undefined
  screenshot = 'data:image/png;base64,AAAA'
  private nextBreakpointId = 1
  private nextInternalId = 100
  private stopSeq = 0

  /** Whether the optional text-monitor sidecar is attached. */
  textAvailableValue = true

  get live(): boolean {
    return this.state === 'running' || this.state === 'stopped'
  }

  /** Text-monitor commands used by the control facade; not part of `calls`. */
  get textClient(): { command: (command: string) => Promise<string> } | null {
    if (!this.textAvailableValue) return null
    return {
      command: async (command: string) => (command === 'stopwatch' ? 'Stopwatch: 0' : '')
    }
  }

  async start(options: ViceStartOptions): Promise<void> {
    this.calls.push({ name: 'start', args: { ...options } })
    this.entryStop = options.breakpointAddr ?? null
    this.state =
      options.breakpointAddr === undefined && options.runAddress !== undefined
        ? 'running'
        : 'stopped'
  }

  async run(): Promise<void> {
    this.calls.push({ name: 'run' })
    if (this.entryStop !== null) {
      this.registersValue = { ...this.registersValue, PC: this.entryStop }
      this.entryStop = null
      this.state = 'stopped'
      this.emit('state', {
        state: 'stopped',
        registers: { ...this.registersValue }
      })
      return
    }
    if (this.emitStopOnRun) {
      const internal = [...this.internalCheckpoints.entries()]
        .reverse()
        .find(([, record]) => record.owner === 'run_until')
      const user = this.breakpoints[0]
      if (internal) {
        const [id, record] = internal
        const pc = record.options.start
        this.registersValue = { ...this.registersValue, PC: pc }
        this.lastRegisters = { ...this.registersValue }
        this.state = 'stopped'
        this.emit('state', {
          state: 'stopped',
          registers: { ...this.registersValue },
          stopInfo: {
            seq: ++this.stopSeq,
            pc,
            registers: { ...this.registersValue },
            checkpoint: id,
            checkpointKind: 'internal',
            cause: 'checkpoint',
            source: 'target-checkpoint'
          }
        })
        return
      }
      if (user) {
        const pc = user.addr
        this.registersValue = { ...this.registersValue, PC: pc }
        this.lastRegisters = { ...this.registersValue }
        this.state = 'stopped'
        this.emit('state', {
          state: 'stopped',
          registers: { ...this.registersValue },
          stopInfo: {
            seq: ++this.stopSeq,
            pc,
            registers: { ...this.registersValue },
            checkpoint: user.id,
            checkpointKind: 'user-exec',
            cause: 'checkpoint',
            source: 'user-checkpoint'
          }
        })
        return
      }
      this.state = 'stopped'
      this.emit('state', {
        state: 'stopped',
        registers: { ...this.registersValue }
      })
      return
    }
    this.state = 'running'
  }

  async runToEntry(): Promise<{ pc: number; registers: Record<string, number> }> {
    this.calls.push({ name: 'runToEntry' })
    if (this.entryStop !== null) {
      this.registersValue = { ...this.registersValue, PC: this.entryStop }
      this.entryStop = null
    }
    this.state = 'stopped'
    return {
      pc: this.registersValue.PC ?? 0,
      registers: { ...this.registersValue }
    }
  }

  get programStarted(): boolean {
    return this.state !== 'idle' && this.entryStop === null
  }

  async stop(): Promise<void> {
    this.calls.push({ name: 'stop' })
    this.state = 'idle'
  }

  async step(): Promise<void> {
    this.calls.push({ name: 'step' })
    this.registersValue = { ...this.registersValue, PC: this.registersValue.PC + 1 }
  }

  async stepOver(): Promise<void> {
    this.calls.push({ name: 'stepOver' })
    this.registersValue = { ...this.registersValue, PC: this.registersValue.PC + 1 }
  }

  async registers(): Promise<Record<string, number>> {
    this.calls.push({ name: 'registers' })
    this.monitorHalt()
    this.lastRegisters = { ...this.registersValue }
    return { ...this.registersValue }
  }

  async pause(): Promise<void> {
    this.calls.push({ name: 'pause' })
    if (this.state !== 'running') return
    const registers = await this.registers()
    this.lastRegisters = registers
    this.state = 'stopped'
  }

  async setBreakpoint(address: number): Promise<void> {
    this.calls.push({ name: 'setBreakpoint', args: address })
    this.breakpoints = [...this.breakpoints, { id: this.nextBreakpointId, addr: address }]
    this.nextBreakpointId += 1
  }

  async removeBreakpoint(id: number): Promise<void> {
    this.calls.push({ name: 'removeBreakpoint', args: id })
    this.breakpoints = this.breakpoints.filter((breakpoint) => breakpoint.id !== id)
  }

  async createInternalCheckpoint(
    owner: string,
    options: { start: number; end: number }
  ): Promise<number> {
    const id = this.nextInternalId
    this.nextInternalId += 1
    this.internalCheckpoints.set(id, { owner, options })
    this.calls.push({ name: 'createInternalCheckpoint', args: { owner, options } })
    return id
  }

  async deleteInternalCheckpoint(id: number, owner: string): Promise<void> {
    const record = this.internalCheckpoints.get(id)
    if (!record) {
      throw new Error(
        `Internal checkpoint ${id} is not registered for owner "${owner}"; no VICE checkpoint was deleted.`
      )
    }
    if (record.owner !== owner) {
      throw new Error(
        `Internal checkpoint ${id} belongs to owner "${record.owner}" and cannot be deleted by "${owner}".`
      )
    }
    this.internalCheckpoints.delete(id)
    this.calls.push({ name: 'deleteInternalCheckpoint', args: { id, owner } })
  }

  async setCheckpoint(): Promise<number> {
    return 1
  }

  async setCondition(_checkpoint: number, expression: string): Promise<void> {
    const match = /RL == \$([0-9a-f]+)/.exec(expression)
    this.pendingLine = match ? Number.parseInt(match[1], 16) : undefined
  }

  async waitForStop(): Promise<{
    pc: number
    checkpoint: number
    registers: Record<string, number>
  }> {
    if (this.pendingLine !== undefined) this.registersValue.LIN = this.pendingLine
    const checkpoint = [...this.internalCheckpoints.keys()].at(-1) ?? 1
    return {
      pc: this.registersValue.PC ?? 0,
      checkpoint,
      registers: { ...this.registersValue }
    }
  }

  async readMemory(start: number, end: number, io = false): Promise<number[]> {
    this.calls.push({ name: 'readMemory', args: { start, end, io } })
    this.monitorHalt()
    const bytes: number[] = []
    for (let address = start; address <= end; address += 1) {
      bytes.push(this.memory.get(address) ?? 0)
    }
    return bytes
  }

  async writeMemory(start: number, bytes: Buffer): Promise<void> {
    this.calls.push({ name: 'writeMemory', args: { start, bytes: [...bytes] } })
    this.monitorHalt()
    bytes.forEach((byte, index) => this.memory.set(start + index, byte))
  }

  async refreshScreenshot(): Promise<string> {
    this.calls.push({ name: 'refreshScreenshot' })
    this.monitorHalt()
    return this.screenshot
  }

  async keyboardFeed(text: string): Promise<void> {
    this.calls.push({ name: 'keyboardFeed', args: text })
    this.monitorHalt()
    // ViceSession.keyboardFeed always resumes the CPU after a feed.
    this.state = 'running'
  }

  count(name: string): number {
    return this.calls.filter((call) => call.name === name).length
  }

  argsFor(name: string): unknown[] {
    return this.calls.filter((call) => call.name === name).map((call) => call.args)
  }

  private monitorHalt(): void {
    if (this.haltOnMonitor) this.state = 'stopped'
  }
}

interface FakeProject {
  config: ProjectConfig
  entryFile: string
  buildResult: BuildResult
}

interface FakeEnvironment {
  session: McpSession
  vice: FakeVice
  control: ViceControl
  requests: BuildRequest[]
  startOptions: BuildAndRunStartOptions[]
  recordedBuilds: BuildResult[]
}

interface FakeOptions {
  entryFile?: string
  machine?: MachineId
  buildResult?: BuildResult
  headless?: boolean
  videoStandard?: VideoStandard
  runEntry?: RunEntry
}

function buildIdentity(): BuildIdentity {
  return computeBuildIdentity({
    projectDir: PROJECT_DIR,
    entryFile: 'main.asm',
    machine: 'c64',
    toolchain: '64tass',
    prg: Buffer.from([0x01, 0x08, 0xa9, 0x00, 0x60]),
    labels: { main: 0x0810 }
  })
}

function minimalPrgFixture(): Buffer {
  const header = Buffer.from([0x01, 0x08])
  const payload = Buffer.alloc(0x200, 0x60)
  return Buffer.concat([header, payload])
}

function defaultBuildResult(prg = join(PROJECT_DIR, 'build/main.prg')): BuildResult {
  return {
    ok: true,
    problems: [],
    artifacts: { prg, labels: { main: 0x0810 } }
  }
}

function fakeEnvironment(options: FakeOptions = {}): FakeEnvironment {
  mkdirSync(join(PROJECT_DIR, 'build'), { recursive: true })
  writeFileSync(join(PROJECT_DIR, 'build', 'main.prg'), minimalPrgFixture())
  const vice = new FakeVice()
  const project: FakeProject = {
    config: {
      schemaVersion: 1,
      name: 'demo',
      machine: options.machine ?? 'c64',
      toolchain: '64tass',
      ...(options.runEntry !== undefined ? { runEntry: options.runEntry } : {})
    },
    entryFile: options.entryFile ?? 'main.asm',
    buildResult: options.buildResult ?? defaultBuildResult()
  }
  const requests: BuildRequest[] = []
  const startOptions: BuildAndRunStartOptions[] = []
  const recordedBuilds: BuildResult[] = []

  const adapter: ToolchainAdapter = {
    id: '64tass',
    displayName: 'fake 64tass',
    async assemble(request: BuildRequest): Promise<BuildResult> {
      requests.push(request)
      return structuredClone(project.buildResult)
    }
  }
  const basic: BasicTokenizer = {
    displayName: 'fake petcat',
    async tokenize(request: BuildRequest): Promise<BuildResult> {
      requests.push(request)
      return structuredClone(project.buildResult)
    }
  }

  const deps: BuildAndRunDeps = {
    adapters: new Map([['64tass', adapter]]),
    basic,
    startVice: async (start) => {
      startOptions.push(start)
      await vice.start({ ...start, headless: options.headless ?? true })
    },
    runVice: () => vice.run(),
    stopVice: () => vice.stop()
  }

  const entryPath = isAbsolute(project.entryFile)
    ? project.entryFile
    : join(PROJECT_DIR, project.entryFile)

  const videoStandard = options.videoStandard ?? 'PAL'
  const control = new ViceControl({
    session: vice as unknown as ViceSession,
    artifacts: {} as ArtifactStore,
    machine: project.config.machine,
    videoStandard
  })

  const session = {
    vice: vice as unknown as ViceSession,
    headless: options.headless ?? true,
    projectDir: PROJECT_DIR,
    config: project.config,
    videoStandard,
    control,
    context: () => ({
      projectDir: PROJECT_DIR,
      config: project.config,
      session: vice as unknown as ViceSession
    }),
    resolveEntry: async () => entryPath,
    buildDeps: () => deps,
    recordBuild: (result: BuildResult) => {
      recordedBuilds.push(result)
    },
    withResume: async <T>(fn: () => Promise<T>): Promise<T> => {
      const wasRunning = vice.state === 'running'
      const result = await fn()
      if (wasRunning) await vice.run()
      return result
    },
    allows: (permission: ToolPermission) => ALL_PERMISSIONS.has(permission),
    dispose: () => vice.stop()
  } as unknown as McpSession

  return { session, vice, control, requests, startOptions, recordedBuilds }
}

function findTool(name: string): McpToolDef {
  const found = emulatorTools().find((tool) => tool.name === name)
  if (!found) throw new Error(`Missing tool: ${name}`)
  return found
}

function context(session: McpSession): McpToolContext {
  return {
    session,
    signal: new AbortController().signal,
    tools: new Map(emulatorTools().map((tool) => [tool.name, tool]))
  }
}

async function callTool(name: string, args: unknown, session: McpSession): Promise<unknown> {
  const tool = findTool(name)
  return tool.execute(tool.parse(args), context(session))
}

function screenshotPng(width = 320, height = 200): Buffer {
  const png = new PNG({ width, height })
  for (let index = 0; index < width * height; index += 1) {
    const offset = index * 4
    png.data[offset] = index & 0xff
    png.data[offset + 1] = (index >> 8) & 0xff
    png.data[offset + 2] = (index >> 16) & 0xff
    png.data[offset + 3] = 0xff
  }
  return PNG.sync.write(png)
}

function pngDataUrl(bytes: Buffer): string {
  return `data:image/png;base64,${bytes.toString('base64')}`
}

interface ScreenshotEnvironment extends FakeEnvironment {
  root: string
  projectDir: string
  artifacts: ArtifactStore
  png: Buffer
  refreshCount: () => number
  captureCount: () => number
  cleanup: () => void
}

function screenshotEnvironment(
  options: {
    machine?: MachineId
    videoStandard?: VideoStandard
    png?: Buffer
    permissions?: ToolPermission[]
    capture?: {
      dataUrl: string
      crop: CropMetadata
      display: DisplayGeometry
      sidecar: CropSidecar
    }
  } = {}
): ScreenshotEnvironment {
  const root = mkdtempSync(join(tmpdir(), 'cs-mcp-screenshot-'))
  const projectDir = join(root, 'project')
  mkdirSync(projectDir, { recursive: true })
  const permissions = options.permissions ?? ['read', 'write', 'emulator-control', 'emulator-write']
  const artifacts = new ArtifactStore({
    projectDir,
    root: join(root, 'artifacts'),
    projectWrite: permissions.includes('write')
  })
  const environment = fakeEnvironment({
    ...(options.machine !== undefined ? { machine: options.machine } : {}),
    ...(options.videoStandard !== undefined ? { videoStandard: options.videoStandard } : {})
  })
  const png = options.png ?? screenshotPng()
  environment.vice.state = 'stopped'
  environment.vice.screenshot = pngDataUrl(png)
  const session = environment.session as unknown as {
    artifacts: ArtifactStore
    allows: (permission: ToolPermission) => boolean
    context: () => {
      projectDir: string
      config: { machine: MachineId }
      session: ViceSession
    }
    projectDir: string
    config: { machine: MachineId }
  }
  session.artifacts = artifacts
  session.allows = (permission: ToolPermission) => permissions.includes(permission)
  session.projectDir = projectDir
  session.config = { machine: options.machine ?? 'c64' }
  session.context = () => ({
    projectDir,
    config: session.config,
    session: environment.vice as unknown as ViceSession
  })
  if (options.capture !== undefined) {
    const capture = options.capture
    ;(
      environment.vice as unknown as { captureScreenshot: ReturnType<typeof vi.fn> }
    ).captureScreenshot = vi.fn(async () => capture)
  }
  return {
    ...environment,
    root,
    projectDir,
    artifacts,
    png,
    refreshCount: () => environment.vice.count('refreshScreenshot'),
    captureCount: () =>
      options.capture !== undefined
        ? (
            environment.vice as unknown as {
              captureScreenshot: ReturnType<typeof vi.fn>
            }
          ).captureScreenshot.mock.calls.length
        : 0,
    cleanup: () => rmSync(root, { recursive: true, force: true })
  }
}

interface ToolExpectation {
  name: string
  permission: ToolPermission
  properties: string[]
  required: string[]
}

const TOOL_EXPECTATIONS: ToolExpectation[] = [
  { name: 'run', permission: 'emulator-control', properties: [], required: [] },
  { name: 'start', permission: 'emulator-control', properties: [], required: [] },
  { name: 'stop', permission: 'emulator-control', properties: [], required: [] },
  {
    name: 'breakpoint',
    permission: 'emulator-control',
    properties: ['action', 'address', 'id'],
    required: ['action']
  },
  {
    name: 'run_until',
    permission: 'emulator-control',
    properties: ['address', 'timeoutMs'],
    required: []
  },
  { name: 'step', permission: 'emulator-control', properties: ['count', 'over'], required: [] },
  { name: 'registers', permission: 'read', properties: [], required: [] },
  {
    name: 'memory_read',
    permission: 'read',
    properties: ['start', 'end', 'io'],
    required: ['start', 'end']
  },
  {
    name: 'memory_write',
    permission: 'emulator-write',
    properties: ['start', 'bytes'],
    required: ['start', 'bytes']
  },
  {
    name: 'disassemble',
    permission: 'read',
    properties: ['address', 'count'],
    required: []
  },
  {
    name: 'screenshot',
    permission: 'read',
    properties: ['crop', 'export', 'exportPath', 'includeImage', 'overwrite'],
    required: []
  },
  {
    name: 'screen_text',
    permission: 'read',
    properties: ['base', 'cols', 'rows', 'source'],
    required: []
  },
  { name: 'type_text', permission: 'emulator-control', properties: ['text'], required: ['text'] }
]

describe('emulator tool metadata', () => {
  test('exposes the 13 emulator tools exactly once', () => {
    const names = emulatorTools().map((tool) => tool.name)
    expect(names.slice().sort()).toEqual(TOOL_EXPECTATIONS.map((tool) => tool.name).sort())
    expect(new Set(names).size).toBe(names.length)
  })

  test.each(TOOL_EXPECTATIONS)(
    '$name has the $permission permission and a JSON-schema object',
    ({ name, permission, properties, required }) => {
      const tool = findTool(name)

      expect(tool.permission).toBe(permission)
      expect(tool.description.trim().length).toBeGreaterThan(0)
      expect(tool.parameters.type).toBe('object')
      const schemaProperties = tool.parameters.properties as Record<string, unknown>
      expect(Object.keys(schemaProperties).sort()).toEqual([...properties].sort())
      expect(tool.parameters.required).toEqual(required)
    }
  )
})

describe('run', () => {
  test('builds with the resolved entry, starts VICE and reports its state', async () => {
    const { session, vice, requests, startOptions, recordedBuilds } = fakeEnvironment()

    const result = await callTool('run', {}, session)

    expect(requests).toEqual([
      {
        projectDir: PROJECT_DIR,
        entryFile: join(PROJECT_DIR, 'main.asm'),
        machine: 'c64',
        toolchain: '64tass'
      }
    ])
    expect(vice.calls.map((call) => call.name)).toEqual(['stop', 'start'])
    expect(startOptions).toEqual([
      {
        machine: 'c64',
        prgPath: join(PROJECT_DIR, 'build/main.prg'),
        runAddress: 0x0810
      }
    ])
    expect(result).toEqual({
      ok: true,
      state: 'running',
      problems: [],
      prg: 'build/main.prg',
      resolvedEntry: { address: 0x0810, source: 'main', warnings: [] }
    })
    // The build tool result feeds later symbol lookups.
    expect(recordedBuilds).toEqual([
      {
        ...defaultBuildResult(),
        resolvedEntry: { address: 0x0810, source: 'main', warnings: [] }
      }
    ])
  })

  test('threads configured runEntry into the build request and reports resolvedEntry', async () => {
    const { session, vice, requests, startOptions } = fakeEnvironment({
      runEntry: { kind: 'address', address: 0x0830 }
    })

    const result = (await callTool('run', {}, session)) as Record<string, unknown>

    expect(requests[0]?.runEntry).toEqual({ kind: 'address', address: 0x0830 })
    expect(startOptions[0]).toMatchObject({ runAddress: 0x0830 })
    expect(result.resolvedEntry).toEqual({
      address: 0x0830,
      source: 'explicit-address',
      warnings: []
    })
    expect(vice.calls.map((call) => call.name)).toEqual(['stop', 'start'])
  })

  test('propagates explicit entry errors as ok:false problems without starting VICE', async () => {
    const { session, vice } = fakeEnvironment({
      runEntry: { kind: 'label', label: 'missingEntry' }
    })
    const result = (await callTool('run', {}, session)) as {
      ok: boolean
      problems: Problem[]
    }

    expect(result.ok).toBe(false)
    expect(result.problems[0]).toMatchObject({
      severity: 'error',
      message: expect.stringContaining('entry: runEntry.label "missingEntry"')
    })
    expect(vice.calls).toEqual([])
  })

  test('a failed build never starts VICE and is still recorded', async () => {
    const problems: Problem[] = [
      { severity: 'error', file: 'main.asm', line: 2, message: 'bad opcode' }
    ]
    const failed: BuildResult = { ok: false, problems, artifacts: {} }
    const { session, vice, startOptions, recordedBuilds } = fakeEnvironment({
      buildResult: failed
    })

    const result = await callTool('run', {}, session)

    expect(result).toEqual({ ok: false, state: 'idle', problems })
    expect(vice.count('start')).toBe(0)
    expect(vice.count('stop')).toBe(0)
    expect(startOptions).toEqual([])
    expect(recordedBuilds).toEqual([failed])
  })
})

describe('start', () => {
  test('stops first, then starts halted at the main label', async () => {
    const buildResult: BuildResult = {
      ok: true,
      problems: [],
      artifacts: { prg: join(PROJECT_DIR, 'build/main.prg'), labels: { main: 0x0810 } }
    }
    const { session, vice, recordedBuilds } = fakeEnvironment({ buildResult })
    vice.state = 'running'

    const result = await callTool('start', {}, session)

    expect(vice.calls.map((call) => call.name)).toEqual(['stop', 'start', 'runToEntry'])
    expect(vice.argsFor('start')).toEqual([
      {
        machine: 'c64',
        prgPath: join(PROJECT_DIR, 'build/main.prg'),
        headless: true,
        runAddress: 0x0810,
        breakpointAddr: 0x0810,
        textMonitor: true,
        videoStandard: 'pal'
      }
    ])
    expect(vice.count('runToEntry')).toBe(1)
    expect(vice.count('run')).toBe(0)
    expect(result).toEqual({
      ok: true,
      state: 'stopped',
      problems: [],
      prg: 'build/main.prg',
      entry: 0x0810,
      pc: 0x0810,
      resolvedEntry: { address: 0x0810, source: 'main', warnings: [] }
    })
    expect(recordedBuilds).toEqual([
      {
        ...buildResult,
        resolvedEntry: { address: 0x0810, source: 'main', warnings: [] }
      }
    ])
  })

  test('forwards the NTSC video standard to the spawned emulator', async () => {
    const { session, vice } = fakeEnvironment({ videoStandard: 'NTSC' })

    await callTool('start', {}, session)

    const start = vice.argsFor('start')[0] as Record<string, unknown>
    expect(start.machine).toBe('c64')
    expect(start.videoStandard).toBe('ntsc')
  })

  test('resets control timing after a direct start from a running session', async () => {
    const { session, vice, control } = fakeEnvironment()
    vice.state = 'running'
    await control.frameAdvance({ count: 1, align: false, resume: false })
    expect(control.frame).toBe(1)
    const reconfigure = vi.spyOn(control, 'reconfigure')
    const reset = vi.spyOn(control, 'resetEpoch')

    await callTool('start', {}, session)

    expect(reconfigure).toHaveBeenCalledWith('c64', 'PAL')
    expect(reset).toHaveBeenCalledTimes(1)
    expect(control.frame).toBe(0)
  })

  test('resets control timing after a direct start from a stopped session', async () => {
    const { session, vice, control } = fakeEnvironment()
    vice.state = 'stopped'
    await control.frameAdvance({ count: 1, align: false, resume: false })
    expect(control.frame).toBe(1)
    const reconfigure = vi.spyOn(control, 'reconfigure')
    const reset = vi.spyOn(control, 'resetEpoch')

    await callTool('start', {}, session)

    expect(reconfigure).toHaveBeenCalledWith('c64', 'PAL')
    expect(reset).toHaveBeenCalledTimes(1)
    expect(control.frame).toBe(0)
  })

  test('a missing text monitor does not fail a direct start', async () => {
    const { session, control } = fakeEnvironment()
    vi.spyOn(control, 'resetEpoch').mockRejectedValue(
      new Error('This VICE build does not expose the text monitor')
    )
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    try {
      const result = (await callTool('start', {}, session)) as { ok: boolean }
      expect(result.ok).toBe(true)
      expect(warn).toHaveBeenCalledTimes(1)
    } finally {
      warn.mockRestore()
    }
  })

  test('falls back to the first label when main is absent', async () => {
    const { session, vice } = fakeEnvironment({
      headless: false,
      buildResult: {
        ok: true,
        problems: [],
        artifacts: {
          prg: join(PROJECT_DIR, 'build/main.prg'),
          labels: { init: 0x0900, loop: 0x0910 }
        }
      }
    })

    const result = (await callTool('start', {}, session)) as { entry?: number }

    expect(result).toEqual(expect.objectContaining({ entry: 0x0900, pc: 0x0900 }))
    expect(vice.argsFor('start')).toEqual([
      {
        machine: 'c64',
        prgPath: join(PROJECT_DIR, 'build/main.prg'),
        headless: false,
        runAddress: 0x0900,
        breakpointAddr: 0x0900,
        textMonitor: true,
        videoStandard: 'pal'
      }
    ])
  })

  test('a BASIC entry starts with no entry address and resumes once', async () => {
    const { session, vice } = fakeEnvironment({
      entryFile: 'main.bas',
      headless: false,
      buildResult: {
        ok: true,
        problems: [],
        artifacts: { prg: join(PROJECT_DIR, 'build/main.prg') }
      }
    })

    const result = (await callTool('start', {}, session)) as Record<string, unknown>

    expect(vice.calls.map((call) => call.name)).toEqual(['stop', 'start', 'run'])
    const start = vice.argsFor('start')[0] as Record<string, unknown>
    expect(start.machine).toBe('c64')
    expect(start.prgPath).toBe(join(PROJECT_DIR, 'build/main.prg'))
    expect(start.headless).toBe(false)
    expect(start.runAddress).toBeUndefined()
    expect(start.breakpointAddr).toBeUndefined()
    expect(start.textMonitor).toBe(true)
    expect(start.videoStandard).toBe('pal')
    expect(result).toEqual({
      ok: true,
      state: 'running',
      problems: [],
      prg: 'build/main.prg',
      resolvedEntry: { address: null, source: 'autostart', warnings: [] }
    })
  })

  test('a failed build neither stops nor starts VICE and is still recorded', async () => {
    const problems: Problem[] = [
      { severity: 'error', file: 'main.bas', line: 1, message: 'syntax error' }
    ]
    const failed: BuildResult = { ok: false, problems, artifacts: {} }
    const { session, vice, recordedBuilds } = fakeEnvironment({
      entryFile: 'main.bas',
      buildResult: failed
    })

    const result = await callTool('start', {}, session)

    expect(result).toEqual({ ok: false, state: 'idle', problems })
    expect(vice.calls).toEqual([])
    expect(recordedBuilds).toEqual([failed])
  })
})

describe('start failed entry cleanup', () => {
  test('returns ok false with a stopped state when runToEntry times out', async () => {
    const { session, vice } = fakeEnvironment()
    vice.runToEntry = vi.fn(async () => {
      vice.state = 'stopped'
      throw new Error('VICE did not stop within 10000 ms.')
    })

    const result = await callTool('start', {}, session)

    expect(result).toEqual({
      ok: false,
      state: 'stopped',
      problems: [],
      prg: 'build/main.prg',
      entry: 0x0810,
      error: 'The program did not reach its entry point within 10 seconds.',
      resolvedEntry: { address: 0x0810, source: 'main', warnings: [] }
    })
  })

  test('rethrows a non-timeout entry failure after runToEntry cleanup', async () => {
    const { session, vice } = fakeEnvironment()
    vice.runToEntry = vi.fn(async () => {
      vice.state = 'stopped'
      throw new Error('The emulator stopped at checkpoint 9 before reaching the program entry.')
    })

    await expect(callTool('start', {}, session)).rejects.toThrow(
      'The emulator stopped at checkpoint 9 before reaching the program entry.'
    )
  })

  test('does not hide a cleanup failure behind the timeout result', async () => {
    const { session, vice } = fakeEnvironment()
    vice.runToEntry = vi.fn(async () => {
      vice.state = 'stopped'
      throw new Error(
        'Entry cleanup failed after: VICE did not stop within 10000 ms. Cleanup failed: delete failed. Stop the emulator before retrying.'
      )
    })

    await expect(callTool('start', {}, session)).rejects.toThrow(/Entry cleanup failed/)
  })
})

describe('stop', () => {
  test('stops the live session and reports idle', async () => {
    const { session, vice } = fakeEnvironment()
    vice.state = 'running'

    await expect(callTool('stop', {}, session)).resolves.toEqual({
      ok: true,
      state: 'idle'
    })
    expect(vice.count('stop')).toBe(1)
  })
})

describe('breakpoint', () => {
  test('lists an empty array when no session is running', async () => {
    const { session, vice } = fakeEnvironment()

    await expect(callTool('breakpoint', { action: 'list' }, session)).resolves.toEqual({
      ok: true,
      breakpoints: []
    })
    expect(vice.calls).toEqual([])
  })

  test('adds, lists and removes checkpoints', async () => {
    const { session, vice } = fakeEnvironment()
    vice.state = 'stopped'

    await expect(
      callTool('breakpoint', { action: 'add', address: 0x0810 }, session)
    ).resolves.toEqual({ ok: true, breakpoints: [{ id: 1, addr: 0x0810 }] })

    await expect(callTool('breakpoint', { action: 'list' }, session)).resolves.toEqual({
      ok: true,
      breakpoints: [{ id: 1, addr: 0x0810 }]
    })

    await expect(callTool('breakpoint', { action: 'remove', id: 1 }, session)).resolves.toEqual({
      ok: true,
      breakpoints: []
    })

    expect(vice.argsFor('setBreakpoint')).toEqual([0x0810])
    expect(vice.argsFor('removeBreakpoint')).toEqual([1])
  })

  test('add and remove need a live session', async () => {
    const { session } = fakeEnvironment()

    await expect(
      callTool('breakpoint', { action: 'add', address: 0x0810 }, session)
    ).rejects.toThrow(NO_VICE_SESSION_MESSAGE)
    await expect(callTool('breakpoint', { action: 'remove', id: 1 }, session)).rejects.toThrow(
      NO_VICE_SESSION_MESSAGE
    )
  })

  test('add without address and remove without id are parse errors', () => {
    const tool = findTool('breakpoint')

    expect(() => tool.parse({ action: 'add' })).toThrow()
    expect(() => tool.parse({ action: 'remove' })).toThrow()
    expect(() => tool.parse({ action: 'add', address: 0x10000 })).toThrow()
  })
})

describe('run_until', () => {
  test('delegates to the runUntil helper and returns additive result fields', async () => {
    const { session, vice } = fakeEnvironment()
    vice.state = 'stopped'
    vice.emitStopOnRun = true

    const result = (await callTool(
      'run_until',
      { address: 0x0810, timeoutMs: 50 },
      session
    )) as Record<string, unknown>

    expect(result).toMatchObject({
      reason: 'breakpoint',
      pc: 0x0810,
      address: 0x0810,
      matchedAddress: true,
      cause: 'requested-address',
      autoArmed: true,
      autoCheckpointRemoved: true
    })
    expect(result.registers).toMatchObject({ pc: 0x0810, a: 0x01 })
    expect(typeof result.elapsedMs).toBe('number')
    expect(result.targetCheckpoint).toBeTypeOf('number')
    expect(result.stoppedByCheckpoint).toBe(result.targetCheckpoint)
    expect(vice.count('run')).toBe(1)
    expect(vice.count('createInternalCheckpoint')).toBe(1)
    expect(vice.count('deleteInternalCheckpoint')).toBe(1)
    expect(vice.internalCheckpoints.size).toBe(0)
  })

  test('reuses an existing user breakpoint and keeps it intact', async () => {
    const { session, vice } = fakeEnvironment()
    vice.state = 'stopped'
    vice.emitStopOnRun = true
    vice.breakpoints = [{ id: 1, addr: 0x0810 }]

    const result = (await callTool(
      'run_until',
      { address: 0x0810, timeoutMs: 50 },
      session
    )) as Record<string, unknown>

    expect(result).toMatchObject({
      reason: 'breakpoint',
      pc: 0x0810,
      address: 0x0810,
      matchedAddress: true,
      cause: 'requested-address',
      autoArmed: false,
      targetCheckpoint: 1,
      stoppedByCheckpoint: 1
    })
    expect(result.autoCheckpointRemoved).toBeUndefined()
    expect(vice.breakpoints).toEqual([{ id: 1, addr: 0x0810 }])
    expect(vice.count('createInternalCheckpoint')).toBe(0)
    expect(vice.count('deleteInternalCheckpoint')).toBe(0)
  })

  test('address absent reports a halt without checkpoint fields', async () => {
    const { session, vice } = fakeEnvironment()
    vice.state = 'stopped'
    vice.emitStopOnRun = true

    const result = (await callTool('run_until', { timeoutMs: 50 }, session)) as Record<
      string,
      unknown
    >

    expect(result).toMatchObject({
      reason: 'stopped',
      cause: 'halt',
      autoArmed: false
    })
    expect('address' in result).toBe(false)
    expect('matchedAddress' in result).toBe(false)
    expect(vice.internalCheckpoints.size).toBe(0)
  })

  test('rejects when the emulator is not stopped', async () => {
    const { session, vice } = fakeEnvironment()
    vice.state = 'running'

    await expect(callTool('run_until', {}, session)).rejects.toThrow('The emulator is not stopped.')
  })
})

describe('step', () => {
  test('steps the requested number of instructions and returns registers', async () => {
    const { session, vice } = fakeEnvironment()
    vice.state = 'stopped'

    const result = (await callTool('step', { count: 3 }, session)) as {
      state: string
      registers: { pc: number }
    }

    expect(vice.count('step')).toBe(3)
    expect(vice.count('stepOver')).toBe(0)
    expect(result.state).toBe('stopped')
    expect(result.registers.pc).toBe(0x0813)
  })

  test('defaults to one instruction and can step over calls', async () => {
    const { session, vice } = fakeEnvironment()
    vice.state = 'stopped'

    await callTool('step', {}, session)
    expect(vice.count('step')).toBe(1)

    await callTool('step', { count: 2, over: true }, session)
    expect(vice.count('stepOver')).toBe(2)
    expect(vice.count('step')).toBe(1)
  })

  test('rejects a count outside 1-1000', () => {
    const tool = findTool('step')

    expect(() => tool.parse({ count: 0 })).toThrow()
    expect(() => tool.parse({ count: 1001 })).toThrow()
    expect(() => tool.parse({ count: 1000 })).not.toThrow()
  })
})

describe('registers', () => {
  test('returns normalised registers with the raw snapshot', async () => {
    const { session, vice } = fakeEnvironment()
    vice.state = 'stopped'

    const result = (await callTool('registers', {}, session)) as Record<string, unknown>

    expect(result).toMatchObject({
      pc: 0x0810,
      a: 0x01,
      x: 0x02,
      y: 0x03,
      sp: 0xfd,
      flags: 0x30,
      lin: 0x20,
      cyc: 0x0100
    })
    expect(result.raw).toEqual({
      PC: 0x0810,
      A: 0x01,
      X: 0x02,
      Y: 0x03,
      SP: 0xfd,
      FL: 0x30,
      LIN: 0x20,
      CYC: 0x0100
    })
  })

  test('resumes a running session exactly once', async () => {
    const { session, vice } = fakeEnvironment()
    vice.state = 'running'

    const result = (await callTool('registers', {}, session)) as { pc: number }

    expect(result.pc).toBe(0x0810)
    expect(vice.count('run')).toBe(1)
    expect(vice.state).toBe('running')
  })

  test('does not resume a stopped session', async () => {
    const { session, vice } = fakeEnvironment()
    vice.state = 'stopped'

    await callTool('registers', {}, session)

    expect(vice.count('run')).toBe(0)
    expect(vice.state).toBe('stopped')
  })

  test('throws the pinned sentence without a session', async () => {
    const { session } = fakeEnvironment()

    await expect(callTool('registers', {}, session)).rejects.toThrow(NO_VICE_SESSION_MESSAGE)
  })
})

describe('memory_read', () => {
  test('reads one byte and resumes a running session exactly once', async () => {
    const { session, vice } = fakeEnvironment()
    vice.state = 'running'
    vice.memory.set(0x0400, 0xab)

    const result = await callTool('memory_read', { start: 0x0400, end: 0x0400 }, session)

    expect(result).toEqual({
      start: 0x0400,
      end: 0x0400,
      bytes: [0xab],
      hex: 'ab'
    })
    expect(vice.argsFor('readMemory')).toEqual([{ start: 0x0400, end: 0x0400, io: false }])
    expect(vice.count('run')).toBe(1)
    expect(vice.state).toBe('running')
  })

  test('accepts exactly 4096 bytes and emits lowercase hex', async () => {
    const { session, vice } = fakeEnvironment()
    vice.state = 'stopped'
    vice.memory.set(0, 0xab)
    vice.memory.set(1, 0x0f)

    const result = (await callTool('memory_read', { start: 0, end: 4095 }, session)) as {
      bytes: number[]
      hex: string
    }

    expect(result.bytes).toHaveLength(4096)
    expect(result.hex).toHaveLength(8192)
    expect(result.hex.startsWith('ab0f')).toBe(true)
    expect(result.hex).toMatch(/^[0-9a-f]*$/)
    expect(vice.count('run')).toBe(0)
  })

  test('rejects an inverted range and more than 4096 bytes', async () => {
    const { session } = fakeEnvironment()

    await expect(callTool('memory_read', { start: 0x1000, end: 0x0fff }, session)).rejects.toThrow(
      MEMORY_READ_MESSAGE
    )
    await expect(callTool('memory_read', { start: 0, end: 4096 }, session)).rejects.toThrow(
      MEMORY_READ_MESSAGE
    )
  })

  test('forwards the io flag to the session', async () => {
    const { session, vice } = fakeEnvironment()
    vice.state = 'stopped'

    await callTool('memory_read', { start: 0xdc00, end: 0xdc01, io: true }, session)

    expect(vice.argsFor('readMemory')).toEqual([{ start: 0xdc00, end: 0xdc01, io: true }])
  })
})

describe('memory_write', () => {
  test('writes a byte array and resumes a running session', async () => {
    const { session, vice } = fakeEnvironment()
    vice.state = 'running'

    const result = await callTool('memory_write', { start: 0x1000, bytes: [0x01, 0xab] }, session)

    expect(result).toEqual({ ok: true, written: 2 })
    expect(vice.argsFor('writeMemory')).toEqual([{ start: 0x1000, bytes: [0x01, 0xab] }])
    expect(vice.count('run')).toBe(1)
    expect(vice.state).toBe('running')
  })

  test('accepts an even-length hex string', async () => {
    const { session, vice } = fakeEnvironment()
    vice.state = 'stopped'

    await expect(
      callTool('memory_write', { start: 0x1000, bytes: '01AB' }, session)
    ).resolves.toEqual({ ok: true, written: 2 })
    expect(vice.argsFor('writeMemory')).toEqual([{ start: 0x1000, bytes: [0x01, 0xab] }])
  })

  test('rejects non-hex, empty and oversized writes', async () => {
    const { session } = fakeEnvironment()
    viceState(session, 'stopped')

    await expect(callTool('memory_write', { start: 0x1000, bytes: 'zz' }, session)).rejects.toThrow(
      HEX_WRITE_MESSAGE
    )
    await expect(callTool('memory_write', { start: 0x1000, bytes: '' }, session)).rejects.toThrow(
      HEX_WRITE_MESSAGE
    )
    await expect(
      callTool('memory_write', { start: 0x1000, bytes: 'aa'.repeat(4097) }, session)
    ).rejects.toThrow(MEMORY_WRITE_MESSAGE)
    await expect(
      callTool('memory_write', { start: 0x1000, bytes: Array(4097).fill(0) }, session)
    ).rejects.toThrow()
  })

  test('rejects a range that crosses $ffff', async () => {
    const { session } = fakeEnvironment()
    viceState(session, 'stopped')

    await expect(
      callTool('memory_write', { start: 0xffff, bytes: [1, 2] }, session)
    ).rejects.toThrow(MEMORY_WRITE_MESSAGE)
  })
})

describe('disassemble', () => {
  test('defaults to the PC and 32 lines', async () => {
    const { session, vice } = fakeEnvironment()
    vice.state = 'stopped'

    const result = (await callTool('disassemble', {}, session)) as {
      lines: Array<{ addr: number; bytes: number[]; text: string }>
    }

    expect(result.lines).toHaveLength(32)
    expect(vice.argsFor('readMemory')).toEqual([
      { start: 0x0810, end: 0x0810 + 32 * 3 - 1, io: false }
    ])
  })

  test('uses an explicit address and count', async () => {
    const { session, vice } = fakeEnvironment()
    vice.state = 'stopped'

    const result = (await callTool('disassemble', { address: 0x1000, count: 4 }, session)) as {
      lines: unknown[]
    }

    expect(result.lines).toHaveLength(4)
    expect(vice.argsFor('readMemory')[0]).toMatchObject({ start: 0x1000 })
  })

  test('resumes a running session exactly once', async () => {
    const { session, vice } = fakeEnvironment()
    vice.state = 'running'

    const result = (await callTool('disassemble', { address: 0x1000, count: 2 }, session)) as {
      lines: unknown[]
    }

    expect(result.lines).toHaveLength(2)
    expect(vice.count('run')).toBe(1)
    expect(vice.state).toBe('running')
  })

  test('rejects a count outside 1-64', () => {
    const tool = findTool('disassemble')

    expect(() => tool.parse({ count: 0 })).toThrow()
    expect(() => tool.parse({ count: 65 })).toThrow()
    expect(() => tool.parse({ count: 64 })).not.toThrow()
  })
})

describe('screenshot', () => {
  test('strips the data-url prefix and resumes a running session once', async () => {
    const { session, vice } = fakeEnvironment()
    vice.state = 'running'
    vice.screenshot = 'data:image/png;base64,QkJDRA=='

    const result = await callTool('screenshot', {}, session)

    expect(result).toEqual({
      __mcpImage: { data: 'QkJDRA==', mimeType: 'image/png' },
      width: 320,
      height: 200,
      machine: 'c64',
      videoStandard: 'PAL',
      crop: {
        mode: 'standard',
        topRasterLine: 51,
        bottomRasterLine: 250,
        rows: 200,
        cols: 320
      }
    })
    expect(vice.count('refreshScreenshot')).toBe(1)
    expect(vice.count('run')).toBe(1)
    expect(vice.state).toBe('running')
  })

  test('leaves a raw base64 payload untouched', async () => {
    const { session, vice } = fakeEnvironment()
    vice.state = 'stopped'
    vice.screenshot = 'QUJD'

    const result = (await callTool('screenshot', {}, session)) as {
      __mcpImage: { data: string }
    }

    expect(result.__mcpImage.data).toBe('QUJD')
    expect(vice.count('run')).toBe(0)
  })
})

describe('screenshot request validation and exports', () => {
  const tool = findTool('screenshot')

  test('parses exact defaults and rejects unknown fields including the old path alias', () => {
    expect(tool.parse({})).toEqual({
      export: false,
      includeImage: true,
      overwrite: false
    })
    expect(() => tool.parse({ path: 'shot.png' })).toThrow()
    expect(() => tool.parse({ extra: true })).toThrow()
    expect(() => tool.parse({ export: 'yes' })).toThrow()
    expect(() => tool.parse({ overwrite: 'yes' })).toThrow()
  })

  test('rejects includeImage false with neither export nor exportPath', () => {
    expect(() => tool.parse({ includeImage: false })).toThrow(/export/i)
    expect(() => tool.parse({ includeImage: false, export: false })).toThrow(/export/i)
    expect(() => tool.parse({ includeImage: false, export: true })).not.toThrow()
    expect(() => tool.parse({ includeImage: false, exportPath: 'shots/a.png' })).not.toThrow()
  })

  test('accepts overwrite only together with exportPath', () => {
    expect(() => tool.parse({ overwrite: true })).toThrow(/exportPath/i)
    expect(() => tool.parse({ overwrite: true, export: true })).toThrow(/exportPath/i)
    expect(() => tool.parse({ overwrite: true, exportPath: 'shots/a.png' })).not.toThrow()
    expect(() => tool.parse({ overwrite: false })).not.toThrow()
  })

  test('omits __mcpImage when includeImage is false and still exports the cache artifact', async () => {
    const env = screenshotEnvironment({ permissions: ['read'] })
    try {
      const result = (await callTool(
        'screenshot',
        { includeImage: false, export: true },
        env.session
      )) as Record<string, unknown>

      expect(result).not.toHaveProperty('__mcpImage')
      expect(result).not.toHaveProperty('rasterWindow')
      expect(result).not.toHaveProperty('display')
      expect(result).toHaveProperty('artifactPath')
      expect(result.artifactPath).toBe((result.artifact as { path: string }).path)
      const artifact = result.artifact as {
        id: string
        kind: string
        path: string
        bytes: number
        sha256: string
        createdAt: string
      }
      expect(artifact).toMatchObject({
        kind: 'frames',
        bytes: env.png.length,
        sha256: createHash('sha256').update(env.png).digest('hex')
      })
      expect(artifact.id).toMatch(/^frames\/frame-.*\.png$/)
      expect(Number.isNaN(Date.parse(artifact.createdAt))).toBe(false)
      expect(readFileSync(artifact.path)).toEqual(env.png)
      expect(parseCropSidecarFromDisk(`${artifact.path}.crop.json`)).toMatchObject({
        schemaVersion: 1,
        machine: 'c64',
        videoStandard: 'PAL',
        crop: {
          mode: 'standard',
          topRasterLine: 51,
          bottomRasterLine: 250,
          rows: 200,
          cols: 320
        },
        rasterWindow: {
          topRasterLine: 51,
          bottomRasterLine: 250,
          rows: 200,
          cols: 320
        }
      })
      expect(env.refreshCount()).toBe(1)
      expect(env.vice.count('run')).toBe(0)
    } finally {
      env.cleanup()
    }
  })

  test('cache exports use unique frames names and require only read permission', async () => {
    const env = screenshotEnvironment({ permissions: ['read'] })
    try {
      const first = (await callTool('screenshot', { export: true }, env.session)) as Record<
        string,
        unknown
      >
      const second = (await callTool('screenshot', { export: true }, env.session)) as Record<
        string,
        unknown
      >

      expect(first.__mcpImage).toEqual({
        data: env.png.toString('base64'),
        mimeType: 'image/png'
      })
      expect(second.__mcpImage).toBeDefined()
      const firstArtifact = first.artifact as { path: string; id: string }
      const secondArtifact = second.artifact as { path: string; id: string }
      expect(firstArtifact.id).not.toBe(secondArtifact.id)
      expect(firstArtifact.path).not.toBe(secondArtifact.path)
      expect(existsSync(`${firstArtifact.path}.crop.json`)).toBe(true)
      expect(existsSync(`${secondArtifact.path}.crop.json`)).toBe(true)
      expect(readdirSync(join(env.root, 'artifacts', 'frames')).length).toBe(4)
    } finally {
      env.cleanup()
    }
  })

  test('project export requires write with the canonical error and no capture side effects', async () => {
    const env = screenshotEnvironment({ permissions: ['read'] })
    try {
      const error = (await callTool(
        'screenshot',
        { exportPath: 'shots/shot.png', includeImage: false },
        env.session
      ).catch((failure: unknown) => failure)) as Error

      expect(error).toBeInstanceOf(Error)
      expect(error.message).toContain(
        ' requires the write permission; start the server with --project-write.'
      )
      expect(error.message).not.toContain('--full')
      expect(env.refreshCount()).toBe(0)
      expect(existsSync(join(env.projectDir, 'shots'))).toBe(false)
      expect(existsSync(join(env.root, 'artifacts', 'frames'))).toBe(false)
    } finally {
      env.cleanup()
    }
  })

  test('project export writes PNG, exact export payload and valid sibling sidecar', async () => {
    const env = screenshotEnvironment()
    try {
      const result = (await callTool(
        'screenshot',
        { exportPath: 'shots/shot.png', includeImage: false },
        env.session
      )) as Record<string, unknown>

      expect(result).not.toHaveProperty('__mcpImage')
      expect(result).not.toHaveProperty('artifactPath')
      expect(result).not.toHaveProperty('artifact')
      expect(result).not.toHaveProperty('display')
      expect(result).not.toHaveProperty('rasterWindow')
      expect(result).toMatchObject({
        width: 320,
        height: 200,
        machine: 'c64',
        videoStandard: 'PAL',
        crop: {
          mode: 'standard',
          topRasterLine: 51,
          bottomRasterLine: 250,
          rows: 200,
          cols: 320
        }
      })
      const absolute = join(env.projectDir, 'shots', 'shot.png')
      expect(result.exportPath).toBe('shots/shot.png')
      expect(result.export).toEqual({
        path: absolute,
        bytes: env.png.length,
        sha256: createHash('sha256').update(env.png).digest('hex')
      })
      expect(readFileSync(absolute)).toEqual(env.png)
      expect(parseCropSidecarFromDisk(`${absolute}.crop.json`)).toMatchObject({
        schemaVersion: 1,
        crop: { mode: 'standard' },
        rasterWindow: {
          topRasterLine: 51,
          bottomRasterLine: 250,
          rows: 200,
          cols: 320
        }
      })
      if (process.platform !== 'win32') {
        expect(statSync(absolute).mode & 0o777).toBe(0o600)
      }
      expect(env.refreshCount()).toBe(1)
    } finally {
      env.cleanup()
    }
  })

  test('supports cache and project export together and preflights both before capture', async () => {
    const env = screenshotEnvironment()
    try {
      const result = (await callTool(
        'screenshot',
        { export: true, exportPath: 'shots/both.png' },
        env.session
      )) as Record<string, unknown>

      expect(result).toHaveProperty('__mcpImage')
      expect(result).toHaveProperty('artifactPath')
      expect(result).toHaveProperty('artifact')
      expect(result).toHaveProperty('exportPath', 'shots/both.png')
      expect(result).toHaveProperty('export')
      expect(existsSync((result.artifact as { path: string }).path)).toBe(true)
      expect(existsSync(`${join(env.projectDir, 'shots', 'both.png')}.crop.json`)).toBe(true)

      // A conflicting project sidecar must fail before either export or capture happens.
      const second = screenshotEnvironment()
      try {
        writeFileSync(join(second.projectDir, 'existing.png.crop.json'), 'keep')
        await expect(
          callTool('screenshot', { export: true, exportPath: 'existing.png' }, second.session)
        ).rejects.toThrow(/already exists/i)
        expect(second.refreshCount()).toBe(0)
        expect(existsSync(join(second.root, 'artifacts', 'frames'))).toBe(false)
        expect(existsSync(join(second.projectDir, 'existing.png'))).toBe(false)
        expect(readFileSync(join(second.projectDir, 'existing.png.crop.json'), 'utf8')).toBe('keep')
      } finally {
        second.cleanup()
      }
    } finally {
      env.cleanup()
    }
  })

  test('rejects unsafe project export paths before capture', async () => {
    const env = screenshotEnvironment()
    try {
      const outside = mkdtempSync(join(tmpdir(), 'cs-screenshot-outside-'))
      try {
        mkdirSync(join(env.projectDir, 'real'))
        symlinkSync(outside, join(env.projectDir, 'linked'))
        writeFileSync(join(outside, 'target.png'), 'outside')
        symlinkSync(join(outside, 'target.png'), join(env.projectDir, 'final-link.png'))
        mkdirSync(join(env.projectDir, 'directory.png'))
        const paths = [
          '../escape.png',
          '/tmp/absolute.png',
          'shots/../../escape.png',
          '.git/hook.png',
          'shots/bad\u0000name.png',
          'shots/not-png.jpg',
          'linked/escape.png',
          'final-link.png',
          'directory.png'
        ]
        for (const exportPath of paths) {
          await expect(
            callTool('screenshot', { exportPath }, env.session),
            exportPath
          ).rejects.toThrow()
        }
        expect(env.refreshCount()).toBe(0)
        expect(existsSync(join(env.projectDir, 'shots'))).toBe(false)
        expect(existsSync(join(outside, 'escape.png'))).toBe(false)
        expect(readFileSync(join(outside, 'target.png'), 'utf8')).toBe('outside')
      } finally {
        rmSync(outside, { recursive: true, force: true })
      }
    } finally {
      env.cleanup()
    }
  })

  test('refuses an existing target without overwrite and replaces it atomically with overwrite', async () => {
    const env = screenshotEnvironment()
    try {
      const target = join(env.projectDir, 'target.png')
      writeFileSync(target, 'old')
      await expect(
        callTool('screenshot', { exportPath: 'target.png' }, env.session)
      ).rejects.toThrow(/already exists/i)
      expect(env.refreshCount()).toBe(0)
      expect(readFileSync(target, 'utf8')).toBe('old')

      const replacedPng = screenshotPng(4, 3)
      env.vice.screenshot = pngDataUrl(replacedPng)
      const result = (await callTool(
        'screenshot',
        { exportPath: 'target.png', overwrite: true },
        env.session
      )) as Record<string, unknown>

      expect(readFileSync(target)).toEqual(replacedPng)
      expect(parseCropSidecarFromDisk(`${target}.crop.json`)).not.toBeNull()
      expect((result.export as { bytes: number }).bytes).toBe(replacedPng.length)
      if (process.platform !== 'win32') {
        expect(statSync(target).mode & 0o777).toBe(0o600)
      }
      expect(readdirSync(env.projectDir).filter((name) => name.startsWith('.tmp-'))).toEqual([])
      expect(env.refreshCount()).toBe(1)
    } finally {
      env.cleanup()
    }
  })

  test('sidecar conflict is refused pre-capture unless overwrite is true', async () => {
    const env = screenshotEnvironment()
    try {
      const target = join(env.projectDir, 'shot.png')
      const sidecar = `${target}.crop.json`
      writeFileSync(sidecar, '{"stale":true}')
      await expect(callTool('screenshot', { exportPath: 'shot.png' }, env.session)).rejects.toThrow(
        /crop\.json.*already exists/i
      )
      expect(env.refreshCount()).toBe(0)
      expect(existsSync(target)).toBe(false)
      expect(readFileSync(sidecar, 'utf8')).toBe('{"stale":true}')

      await callTool('screenshot', { exportPath: 'shot.png', overwrite: true }, env.session)
      expect(existsSync(target)).toBe(true)
      expect(parseCropSidecarFromDisk(sidecar)).not.toBeNull()
    } finally {
      env.cleanup()
    }
  })

  test('writes nothing when capture fails after preflight', async () => {
    const env = screenshotEnvironment()
    try {
      env.vice.refreshScreenshot = async () => {
        throw new Error('capture failed')
      }
      await expect(
        callTool('screenshot', { export: true, exportPath: 'shots/shot.png' }, env.session)
      ).rejects.toThrow('capture failed')
      expect(existsSync(join(env.projectDir, 'shots'))).toBe(false)
      expect(existsSync(join(env.root, 'artifacts', 'frames'))).toBe(false)
    } finally {
      env.cleanup()
    }
  })

  test('non-VIC screenshots default to native geometry and reject VIC crop modes pre-capture', async () => {
    const nativePng = screenshotPng(568, 284)
    const env = screenshotEnvironment({ machine: 'vic20', png: nativePng })
    try {
      const result = (await callTool(
        'screenshot',
        { export: true, includeImage: false },
        env.session
      )) as Record<string, unknown>
      expect(result).toMatchObject({
        width: 568,
        height: 284,
        machine: 'vic20',
        videoStandard: 'PAL',
        crop: {
          mode: 'native',
          topRasterLine: null,
          bottomRasterLine: null,
          rows: 284,
          cols: 568
        }
      })
      expect(result).not.toHaveProperty('rasterWindow')
      const artifact = result.artifact as { path: string }
      expect(parseCropSidecarFromDisk(`${artifact.path}.crop.json`)).toMatchObject({
        crop: { mode: 'native', topRasterLine: null, bottomRasterLine: null },
        rasterWindow: null
      })

      await expect(callTool('screenshot', { crop: 'standard' }, env.session)).rejects.toThrow(
        /native|crop mode/i
      )
      expect(env.refreshCount()).toBe(1)
    } finally {
      env.cleanup()
    }
  })

  test('C64 rejects native crop and full crop stores null rasterWindow', async () => {
    const env = screenshotEnvironment()
    try {
      await expect(callTool('screenshot', { crop: 'native' }, env.session)).rejects.toThrow(
        /native.*not supported/i
      )
      expect(env.refreshCount()).toBe(0)

      const fullPng = screenshotPng(504, 312)
      env.vice.screenshot = pngDataUrl(fullPng)
      const result = (await callTool(
        'screenshot',
        { crop: 'full', export: true, includeImage: false },
        env.session
      )) as Record<string, unknown>
      expect(result).toMatchObject({
        width: 504,
        height: 312,
        crop: {
          mode: 'full',
          topRasterLine: null,
          bottomRasterLine: null,
          rows: 312,
          cols: 504
        }
      })
      const artifact = result.artifact as { path: string }
      expect(parseCropSidecarFromDisk(`${artifact.path}.crop.json`)).toMatchObject({
        crop: { mode: 'full', topRasterLine: null, bottomRasterLine: null },
        rasterWindow: null
      })
    } finally {
      env.cleanup()
    }
  })

  test('C128 exports use standard crop metadata and a null rasterWindow sidecar', async () => {
    const env = screenshotEnvironment({ machine: 'c128' })
    try {
      const result = (await callTool(
        'screenshot',
        { exportPath: 'c128.png', includeImage: false },
        env.session
      )) as Record<string, unknown>

      expect(result).toMatchObject({
        width: 320,
        height: 200,
        machine: 'c128',
        crop: {
          mode: 'standard',
          topRasterLine: null,
          bottomRasterLine: null,
          rows: 200,
          cols: 320
        }
      })
      const sidecar = parseCropSidecarFromDisk(join(env.projectDir, 'c128.png.crop.json'))
      expect(sidecar).toMatchObject({
        machine: 'c128',
        crop: { mode: 'standard', topRasterLine: null, bottomRasterLine: null },
        rasterWindow: null
      })
    } finally {
      env.cleanup()
    }
  })
})

function parseCropSidecarFromDisk(path: string): ReturnType<typeof parseCropSidecar> {
  return parseCropSidecar(JSON.parse(readFileSync(path, 'utf8')) as unknown)
}

describe('screen_text', () => {
  test('uses the configured machine geometry and screen base', async () => {
    const { session, vice } = fakeEnvironment({ machine: 'vic20' })
    vice.state = 'running'

    const result = (await callTool('screen_text', {}, session)) as {
      text: string
      rows: number
      cols: number
      base: number
    }

    expect(result.rows).toBe(23)
    expect(result.cols).toBe(22)
    expect(result.base).toBe(0x1e00)
    const lines = result.text.split('\n')
    expect(lines).toHaveLength(23)
    expect(lines.every((line) => line.length === 22)).toBe(true)
    expect(vice.argsFor('readMemory')).toEqual([
      { start: 0x1e00, end: 0x1e00 + 22 * 23 - 1, io: false }
    ])
    expect(vice.count('run')).toBe(1)
  })
})

describe('type_text', () => {
  test('feeds the keyboard and leaves a running session running', async () => {
    const { session, vice } = fakeEnvironment()
    vice.state = 'running'

    const result = await callTool('type_text', { text: 'hello' }, session)

    expect(result).toEqual({ ok: true, bytes: 5 })
    expect(vice.argsFor('keyboardFeed')).toEqual(['hello'])
    // ViceSession.keyboardFeed resumes on its own; the tool must not add an EXIT.
    expect(vice.count('run')).toBe(0)
    expect(vice.state).toBe('running')
  })

  test('chunks more than 255 PETSCII bytes into several feeds', async () => {
    const { session, vice } = fakeEnvironment()
    vice.state = 'running'

    const result = await callTool('type_text', { text: 'a'.repeat(300) }, session)

    expect(result).toEqual({ ok: true, bytes: 300 })
    expect(vice.argsFor('keyboardFeed')).toEqual(['a'.repeat(255), 'a'.repeat(45)])
  })

  test('counts PETSCII bytes after normalising CRLF', async () => {
    const { session, vice } = fakeEnvironment()
    vice.state = 'running'

    const result = await callTool('type_text', { text: 'a\r\nb' }, session)

    expect(result).toEqual({ ok: true, bytes: 3 })
    expect(vice.argsFor('keyboardFeed')).toEqual(['a\nb'])
  })

  test('keeps a paused emulator paused after typing', async () => {
    const { session, vice } = fakeEnvironment()
    vice.state = 'stopped'

    await callTool('type_text', { text: 'hello' }, session)

    expect(vice.count('keyboardFeed')).toBe(1)
    expect(vice.state).toBe('stopped')
  })

  test('rejects empty and oversized text in parse', () => {
    const tool = findTool('type_text')

    expect(() => tool.parse({ text: '' })).toThrow()
    expect(() => tool.parse({ text: 'a'.repeat(1001) })).toThrow()
    expect(() => tool.parse({ text: 'a'.repeat(1000) })).not.toThrow()
  })

  test('description documents the VICE KEYBOARD_FEED KERNAL-buffer limitation within 200 chars', () => {
    const tool = findTool('type_text')
    expect(tool.description.length).toBeLessThanOrEqual(200)
    expect(tool.description).toContain('KEYBOARD_FEED')
    expect(tool.description).toMatch(/KERNAL/i)
    expect(tool.description).toMatch(/IRQ scanner/i)
    expect(tool.description).toMatch(/BASIC\/editor/i)
    expect(tool.description).toMatch(/cannot inject raw CIA/i)
    expect(tool.description).toMatch(/matrix scan codes/i)
    expect(tool.description).toMatch(/matrix-scanning programs/i)
    expect(tool.description).not.toMatch(/drives? the keyboard matrix/i)
  })
})

/** Reach the recorded fake through the opaque session type. */
function viceState(session: McpSession, state: ViceSessionState): void {
  ;(session.vice as unknown as FakeVice).state = state
}

describe('run/start build identity reporting', () => {
  test('run reports the built identity and passes it to startVice', async () => {
    const identity = buildIdentity()
    const buildResult: BuildResult = {
      ok: true,
      problems: [],
      artifacts: {
        prg: join(PROJECT_DIR, 'build/main.prg'),
        labels: { main: 0x0810 },
        build: identity
      }
    }
    const { session, startOptions } = fakeEnvironment({ buildResult })

    const result = (await callTool('run', {}, session)) as Record<string, unknown>

    expect(result.build).toEqual(identity)
    expect(startOptions[0]?.build).toEqual(identity)
  })

  test('start reports the built identity and passes it to startVice', async () => {
    const identity = buildIdentity()
    const buildResult: BuildResult = {
      ok: true,
      problems: [],
      artifacts: {
        prg: join(PROJECT_DIR, 'build/main.prg'),
        labels: { main: 0x0810 },
        build: identity
      }
    }
    const { session, vice } = fakeEnvironment({ buildResult })

    const result = (await callTool('start', {}, session)) as Record<string, unknown>

    expect(result.build).toEqual(identity)
    expect((vice.argsFor('start')[0] as Record<string, unknown>).build).toEqual(identity)
  })

  test('unreadable PRG on a successful adapter result is an actionable entry error', async () => {
    const missing = join(PROJECT_DIR, 'build', 'never-written.prg')
    const { session, vice } = fakeEnvironment({
      buildResult: {
        ok: true,
        problems: [],
        artifacts: { prg: missing, labels: { main: 0x0810 } }
      }
    })
    const result = (await callTool('run', {}, session)) as {
      ok: boolean
      problems: Problem[]
    }
    expect(result.ok).toBe(false)
    expect(result.problems[0]?.message).toMatch(/^entry: could not read the built PRG/)
    expect(vice.calls).toEqual([])
  })

  test('a failed build does not report a build identity', async () => {
    const failed: BuildResult = { ok: false, problems: [], artifacts: {} }
    const { session } = fakeEnvironment({ buildResult: failed })

    const result = (await callTool('run', {}, session)) as Record<string, unknown>

    expect(result.build).toBeUndefined()
  })
})

describe('screen_text shared decoder and resume contract', () => {
  test('calls session.withResume exactly once while the reader has no withResume', async () => {
    const { session, vice } = fakeEnvironment()
    vice.state = 'running'
    expect('withResume' in vice).toBe(false)
    const original = session.withResume
    const resumeSpy = vi.fn((fn: () => Promise<unknown>) => original(fn))
    ;(session as unknown as { withResume: typeof resumeSpy }).withResume = resumeSpy
    const tool = findTool('screen_text')

    const result = (await tool.execute(tool.parse({}), context(session))) as Record<string, unknown>

    expect(resumeSpy).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({
      machine: 'c64',
      source: 'vic',
      capability: 'vic-live',
      base: vice.memory.get(0xd018) === undefined ? expect.any(Number) : expect.any(Number),
      stride: 40,
      rowStart: 0
    })
    expect(result).not.toHaveProperty('vdcUnsupported')
  })

  test('screenshot forwards the selected crop mode to captureScreenshot', async () => {
    const { session, vice } = fakeEnvironment()
    vice.state = 'stopped'
    vice.screenshot = 'data:image/png;base64,QkJDRA=='
    const crop = {
      mode: 'legacy' as const,
      topRasterLine: 52,
      bottomRasterLine: 251,
      rows: 200,
      cols: 320
    }
    const captureScreenshot = vi.fn(async () => ({
      dataUrl: vice.screenshot,
      crop,
      display: {
        debugWidth: 504,
        debugHeight: 312,
        offsetX: 136,
        offsetY: 51,
        innerWidth: 320,
        innerHeight: 200,
        machine: 'c64' as const,
        videoStandard: 'PAL' as const
      },
      sidecar: {}
    }))
    ;(vice as unknown as { captureScreenshot: typeof captureScreenshot }).captureScreenshot =
      captureScreenshot
    const tool = findTool('screenshot')

    const result = (await tool.execute(tool.parse({ crop: 'legacy' }), context(session))) as Record<
      string,
      unknown
    >

    expect(captureScreenshot).toHaveBeenCalledWith({ crop: 'legacy' })
    expect(result).toMatchObject({
      __mcpImage: { data: 'QkJDRA==', mimeType: 'image/png' },
      width: 320,
      height: 200,
      machine: 'c64',
      videoStandard: 'PAL',
      crop
    })
    expect(result).not.toHaveProperty('rasterWindow')
  })
})

describe('emulator tool liveness precedence', () => {
  test('idle session reports call run first before capability checks', async () => {
    const { session, vice } = fakeEnvironment()
    vice.state = 'idle'
    vice.screenshot = 'data:image/png;base64,AAAA'

    await expect(callTool('run_until', {}, session)).rejects.toThrow(NO_VICE_SESSION_MESSAGE)
    await expect(callTool('screen_text', {}, session)).rejects.toThrow(NO_VICE_SESSION_MESSAGE)
    await expect(callTool('screenshot', {}, session)).rejects.toThrow(NO_VICE_SESSION_MESSAGE)
    expect(vice.count('refreshScreenshot')).toBe(0)
    expect(vice.count('readMemory')).toBe(0)
  })

  test('live stopped textless keeps non-text emulator tools available', async () => {
    const { session, vice } = fakeEnvironment()
    vice.state = 'stopped'
    vice.textAvailableValue = false

    await expect(callTool('screen_text', {}, session)).resolves.toMatchObject({ rows: 25 })
    expect(vice.count('readMemory')).toBe(3)
  })

  test('stopped-only operation while running reports The emulator is not stopped.', async () => {
    const { session, vice } = fakeEnvironment()
    vice.state = 'running'

    await expect(callTool('run_until', {}, session)).rejects.toThrow('The emulator is not stopped.')
  })

  test('raw VICE errors never surface', async () => {
    const { session, vice } = fakeEnvironment()
    vice.state = 'idle'
    const raw = new Error('ERROR -- Wrong syntax:\n  bogus')
    vice.refreshScreenshot = async () => {
      throw raw
    }
    vice.readMemory = async () => {
      throw raw
    }

    const rejection = callTool('screenshot', {}, session)
    await expect(rejection).rejects.toThrow(NO_VICE_SESSION_MESSAGE)
    await expect(rejection).rejects.not.toThrow(/ERROR --/)
    expect(vice.count('refreshScreenshot')).toBe(0)
  })
})
