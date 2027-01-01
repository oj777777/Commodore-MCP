// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { computeBuildIdentity } from '../../core/main/build/identity'
import { ArtifactStore } from '../../core/main/vice/artifacts'
import type { AudioDeps, AudioRecordOptions, AudioRecordResult } from '../../core/main/vice/audio'
import { storeBuild } from '../../core/main/vice/buildStore'
import type { CheckpointOptions, ViceRegisterMap } from '../../core/main/vice/client'
import type { SidAnalyzerSession } from '../../core/main/vice/sidAnalyzer'
import type { StopInfo, ViceSessionStartOptions } from '../../core/main/vice/session'
import type { BuildIdentity, BuildResult, MachineId } from '../../core/shared/types'
import type { ToolPermission } from '../../core/shared/ai'
import type { McpSession } from '../session'
import { sidAnalyzerTool } from './sidAnalyzer'
import type { McpToolContext } from './types'

const tempRoots: string[] = []
afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function makePrg(): Buffer {
  return Buffer.from([0x01, 0x08, 0xee, 0x00, 0xc0, 0x4c, 0x10, 0x08])
}

function defaultRegisters(): number[] {
  const bytes = new Array<number>(0x19).fill(0)
  // Voice 1: $1000 frequency, $0800 pulse, triangle+gate, ADSR 0/0/15/0.
  bytes[0] = 0x00
  bytes[1] = 0x10
  bytes[2] = 0x00
  bytes[3] = 0x08
  bytes[4] = 0x11
  bytes[5] = 0x00
  bytes[6] = 0xf0
  bytes[0x18] = 0x0f
  return bytes
}

function makeFixtureWav(): Buffer {
  const data = Buffer.alloc(6)
  data.writeInt16LE(0, 0)
  data.writeInt16LE(16384, 2)
  data.writeInt16LE(-32768, 4)
  const fmt = Buffer.alloc(16)
  fmt.writeUInt16LE(1, 0)
  fmt.writeUInt16LE(1, 2)
  fmt.writeUInt32LE(8000, 4)
  fmt.writeUInt32LE(16000, 8)
  fmt.writeUInt16LE(2, 12)
  fmt.writeUInt16LE(16, 14)
  const chunk = (id: string, payload: Buffer): Buffer => {
    const header = Buffer.alloc(8)
    header.write(id, 0, 'ascii')
    header.writeUInt32LE(payload.length, 4)
    return Buffer.concat([
      header,
      payload,
      payload.length % 2 === 0 ? Buffer.alloc(0) : Buffer.alloc(1)
    ])
  }
  const body = Buffer.concat([
    Buffer.from('WAVE', 'ascii'),
    chunk('fmt ', fmt),
    chunk('data', data)
  ])
  const header = Buffer.alloc(8)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(body.length, 4)
  return Buffer.concat([header, body])
}

class ToolSession implements SidAnalyzerSession {
  readonly startOptions: ViceSessionStartOptions[] = []
  readonly created: Array<{ id: number; options: CheckpointOptions }> = []
  readonly removed: number[] = []
  readonly conditions: Array<{ checkpoint: number; expression: string }> = []
  readonly readMemoryCalls: Array<{ start: number; end: number; io: boolean }> = []
  readonly dumpCalls: string[] = []
  state = 'idle'
  runningBuild?: BuildIdentity
  lastOptions?: ViceSessionStartOptions
  checkpoint?: number
  pauseCalls = 0
  stopCalls = 0
  registersReads = 0
  dumpFail: Error | undefined
  readFail: Error | undefined
  resourceError: Error | undefined
  foreignOnSamplingRun: number | undefined
  modelValue: number | string | undefined = 1
  private nextId = 100
  private entryCheckpoint: number | undefined
  private entryHit = false
  private samplingCheckpoint: number | undefined
  private samplingRuns = 0
  private pending?: { resolve: (stop: StopInfo) => void; reject: (error: Error) => void }
  private readonly conditionsByCheckpoint = new Map<number, string>()
  private readonly registerSamples: number[][]
  private registerSampleIndex = 0

  constructor(
    options: {
      registerSamples?: number[][]
      state?: string
      runningBuild?: BuildIdentity
    } = {}
  ) {
    this.registerSamples = options.registerSamples ?? [defaultRegisters()]
    this.state = options.state ?? 'idle'
    this.runningBuild = options.runningBuild
  }

  get live(): boolean {
    return this.state === 'running' || this.state === 'stopped'
  }

  async start(options: ViceSessionStartOptions): Promise<void> {
    this.startOptions.push({ ...options })
    this.lastOptions = { ...options }
    this.registerSampleIndex = 0
    if (options.breakpointAddr !== undefined) {
      this.entryCheckpoint = 99
      this.checkpoint = 99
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
    this.entryCheckpoint = undefined
    this.samplingCheckpoint = undefined
    this.checkpoint = undefined
  }

  async pause(): Promise<void> {
    this.pauseCalls += 1
    if (this.state !== 'idle') this.state = 'stopped'
  }

  async registers(): Promise<ViceRegisterMap> {
    this.registersReads += 1
    return { PC: 0x0810, LIN: 0, CYC: 0 }
  }

  async readMemory(start: number, end: number, io = false): Promise<number[]> {
    this.readMemoryCalls.push({ start, end, io })
    if (this.readFail !== undefined) throw this.readFail
    if (start === 0xd400 && end === 0xd418) {
      const sample =
        this.registerSamples[Math.min(this.registerSampleIndex, this.registerSamples.length - 1)] ??
        defaultRegisters()
      this.registerSampleIndex += 1
      return [...sample]
    }
    return new Array<number>(end - start + 1).fill(0)
  }

  async getResource(name: string): Promise<{ value?: number | string }> {
    if (this.resourceError !== undefined) throw this.resourceError
    if (name === 'SidModel') return { value: this.modelValue }
    return { value: 0 }
  }

  async dumpSnapshot(filename: string): Promise<void> {
    this.dumpCalls.push(filename)
    if (this.dumpFail !== undefined) throw this.dumpFail
    mkdirSync(dirname(filename), { recursive: true })
    writeFileSync(filename, 'VSF-DATA')
  }

  async setCheckpoint(options: CheckpointOptions): Promise<number> {
    const id = this.nextId
    this.nextId += 1
    this.created.push({ id, options })
    this.samplingCheckpoint = id
    this.checkpoint = id
    return id
  }

  async setCondition(checkpoint: number, expression: string): Promise<void> {
    this.conditions.push({ checkpoint, expression })
    this.conditionsByCheckpoint.set(checkpoint, expression)
  }

  async removeBreakpoint(checkpoint: number): Promise<void> {
    this.removed.push(checkpoint)
    if (checkpoint === this.entryCheckpoint) {
      this.entryCheckpoint = undefined
      this.entryHit = false
    }
    if (checkpoint === this.samplingCheckpoint) this.samplingCheckpoint = undefined
    if (this.checkpoint === checkpoint) this.checkpoint = undefined
  }

  waitForStop(): Promise<StopInfo> {
    if (this.pending) return Promise.reject(new Error('A stop wait is already pending.'))
    return new Promise<StopInfo>((resolve, reject) => {
      this.pending = { resolve, reject }
    })
  }

  run(): Promise<void> {
    if (!this.pending) {
      if (this.state !== 'idle') this.state = 'running'
      return Promise.resolve()
    }
    const pending = this.pending
    this.pending = undefined
    if (this.entryCheckpoint !== undefined && !this.entryHit) {
      this.entryHit = true
      this.state = 'stopped'
      pending.resolve({
        pc: 0x0810,
        checkpoint: this.entryCheckpoint,
        registers: { PC: 0x0810, LIN: 0, CYC: 0 },
        seq: 0,
        cause: 'checkpoint',
        source: 'entry'
      })
      return Promise.resolve()
    }
    this.samplingRuns += 1
    if (this.foreignOnSamplingRun === this.samplingRuns) {
      this.state = 'stopped'
      pending.resolve({
        pc: 0x0810,
        checkpoint: 999,
        registers: { PC: 0x0810, LIN: 0, CYC: 0 },
        seq: 0,
        cause: 'checkpoint',
        source: 'foreign'
      })
      return Promise.resolve()
    }
    const expression = this.conditionsByCheckpoint.get(this.samplingCheckpoint ?? 0) ?? ''
    const match = /^RL == \$([0-9a-f]+)$/.exec(expression)
    const line = match ? Number.parseInt(match[1] as string, 16) : 0
    this.state = 'stopped'
    pending.resolve({
      pc: 0x0810,
      checkpoint: this.samplingCheckpoint,
      registers: { PC: 0x0810, LIN: line, CYC: 0 },
      seq: 0,
      cause: 'checkpoint',
      source: 'target-checkpoint'
    })
    return Promise.resolve()
  }
}

interface HarnessOptions {
  machine?: MachineId
  videoStandard?: 'PAL' | 'NTSC'
  primary?: boolean
  buildPresent?: boolean
  secondBuild?: boolean
  noStore?: boolean
  permissions?: ToolPermission[]
  registerSamples?: number[][]
  foreignOnSamplingRun?: number
  readFail?: Error
  resourceError?: Error
  modelValue?: number | string | undefined
  audioError?: Error
  dumpFail?: Error
}

interface Harness {
  root: string
  projectDir: string
  tool: ReturnType<typeof sidAnalyzerTool>
  context: McpToolContext
  session: McpSession
  vice: ToolSession
  store: ArtifactStore
  identity: BuildIdentity
  createSession: ReturnType<typeof vi.fn>
  wrappers: ToolSession[]
  recordSidAudio: ReturnType<typeof vi.fn>
  fixtureWav: string
  invoke: (args: unknown) => Promise<Record<string, unknown>>
}

async function makeHarness(options: HarnessOptions = {}): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), 'cs-sid-analyzer-tool-'))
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
    serverVersion: '4.0.2'
  })
  const permissions = new Set<ToolPermission>(
    options.permissions ?? ['read', 'write', 'emulator-control', 'emulator-write']
  )
  const store = new ArtifactStore({
    projectDir,
    root: join(root, 'artifacts'),
    projectWrite: permissions.has('write')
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
      serverVersion: '4.0.2'
    })
    await storeBuild(store, secondIdentity, secondPrg, labels)
  }
  const vice = new ToolSession({
    ...(options.registerSamples !== undefined ? { registerSamples: options.registerSamples } : {}),
    ...(options.primary ? { state: 'running', runningBuild: identity } : {})
  })
  if (options.foreignOnSamplingRun !== undefined) {
    vice.foreignOnSamplingRun = options.foreignOnSamplingRun
  }
  if (options.readFail !== undefined) vice.readFail = options.readFail
  if (options.resourceError !== undefined) vice.resourceError = options.resourceError
  if ('modelValue' in options) vice.modelValue = options.modelValue
  if (options.dumpFail !== undefined) vice.dumpFail = options.dumpFail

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
    allows: (permission: ToolPermission) => permissions.has(permission)
  } as unknown as McpSession

  const wrapperOptions = {
    ...(options.registerSamples !== undefined ? { registerSamples: options.registerSamples } : {})
  }
  const wrappers: ToolSession[] = []
  const createSession = vi.fn(() => {
    const wrapper = new ToolSession(wrapperOptions)
    if (options.foreignOnSamplingRun !== undefined) {
      wrapper.foreignOnSamplingRun = options.foreignOnSamplingRun
    }
    if (options.readFail !== undefined) wrapper.readFail = options.readFail
    if (options.resourceError !== undefined) wrapper.resourceError = options.resourceError
    if ('modelValue' in options) wrapper.modelValue = options.modelValue
    if (options.dumpFail !== undefined) wrapper.dumpFail = options.dumpFail
    wrappers.push(wrapper)
    return wrapper
  })

  const fixtureWav = join(root, 'fixture.wav')
  writeFileSync(fixtureWav, makeFixtureWav())
  const recordSidAudio = vi.fn(
    async (_deps: AudioDeps, audioOptions: AudioRecordOptions): Promise<AudioRecordResult> => {
      if (options.audioError !== undefined) throw options.audioError
      const frames = audioOptions.frames ?? 1
      const nominalSampleFrames = Math.round((frames * 8000) / 50.125)
      const recorded = {
        sampleRate: 8000,
        channels: 1,
        seconds: 6 / 16000,
        frames,
        nominalSeconds: frames / 50.125,
        sampleFrames: 3,
        nominalSampleFrames,
        preambleSamples: 3 - nominalSampleFrames,
        snapshotUsed: _deps.snapshotPath,
        warnings: ['actual-duration-differs-from-nominal']
      }
      if (audioOptions.path !== undefined) {
        const target = join(
          projectDir,
          audioOptions.path.endsWith('.wav') ? audioOptions.path : `${audioOptions.path}.wav`
        )
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, readFileSync(fixtureWav))
        return {
          ...recorded,
          path: target,
          bytes: 6
        }
      }
      return {
        ...recorded,
        path: fixtureWav,
        bytes: 6
      }
    }
  )

  const tool = sidAnalyzerTool({
    createSession: createSession as unknown as () => SidAnalyzerSession,
    recordSidAudio: recordSidAudio as unknown as (
      deps: AudioDeps,
      options: AudioRecordOptions
    ) => Promise<AudioRecordResult>
  })
  const context: McpToolContext = {
    session,
    signal: new AbortController().signal,
    tools: new Map()
  }
  const invoke = async (args: unknown): Promise<Record<string, unknown>> =>
    (await tool.execute(tool.parse(args), context)) as Record<string, unknown>
  return {
    root,
    projectDir,
    tool,
    context,
    session,
    vice,
    store,
    identity,
    createSession,
    wrappers,
    recordSidAudio,
    fixtureWav,
    invoke
  }
}

describe('sid_analyzer tool metadata and schema', () => {
  test('is an emulator-control tool with a terse description and strict JSON schema', () => {
    const tool = sidAnalyzerTool()
    expect(tool.name).toBe('sid_analyzer')
    expect(tool.permission).toBe('emulator-control')
    expect(tool.description.trim().length).toBeGreaterThan(0)
    expect(tool.description.length).toBeLessThanOrEqual(200)
    expect(tool.parameters).toMatchObject({
      type: 'object',
      properties: {
        frames: { type: 'integer', minimum: 1, maximum: 1800, default: 300 },
        sampleMode: { type: 'string', enum: ['frame', 'line'], default: 'frame' },
        sampleEvery: { type: 'integer', minimum: 1 },
        voices: expect.anything(),
        detectInterruptions: { type: 'boolean', default: true },
        includeAudio: { type: 'boolean', default: false },
        seconds: { type: 'number', exclusiveMinimum: 0, maximum: 60 },
        path: { type: 'string', minLength: 1, maxLength: 4096 },
        maxEvents: { type: 'integer', minimum: 1, maximum: 50000, default: 5000 },
        target: { type: 'string', enum: ['primary', 'isolated'], default: 'primary' },
        resume: { type: 'boolean', default: false }
      },
      required: [],
      additionalProperties: false
    })
    expect(tool.parameters).toMatchObject({
      allOf: [
        {
          if: {
            properties: { sampleMode: { const: 'line' } },
            required: ['sampleMode']
          },
          then: {
            properties: { sampleEvery: { maximum: 312 } }
          }
        }
      ]
    })
  })

  test('parses defaults, mode-dependent sampleEvery and all options, and rejects invalid values', () => {
    const tool = sidAnalyzerTool()
    expect(tool.parse({})).toEqual({
      frames: 300,
      sampleMode: 'frame',
      sampleEvery: 1,
      voices: 'all',
      detectInterruptions: true,
      includeAudio: false,
      maxEvents: 5000,
      target: 'primary',
      resume: false
    })
    expect(tool.parse({ sampleMode: 'line' })).toMatchObject({
      sampleMode: 'line',
      sampleEvery: 16
    })
    expect(
      tool.parse({
        frames: 1800,
        sampleMode: 'line',
        sampleEvery: 32,
        voices: 2,
        detectInterruptions: false,
        includeAudio: true,
        seconds: 5,
        path: 'exports/sid.wav',
        maxEvents: 10,
        target: 'isolated'
      })
    ).toMatchObject({
      frames: 1800,
      sampleMode: 'line',
      sampleEvery: 32,
      voices: 2,
      detectInterruptions: false,
      includeAudio: true,
      seconds: 5,
      path: 'exports/sid.wav',
      maxEvents: 10,
      target: 'isolated',
      resume: false
    })
    expect(tool.parse({ target: 'primary', resume: true })).toMatchObject({
      target: 'primary',
      resume: true
    })
    for (const frames of [0, 1801, 1.5]) expect(() => tool.parse({ frames })).toThrow()
    for (const sampleMode of ['line', 'frame']) {
      const mode = sampleMode as 'frame' | 'line'
      for (const sampleEvery of [0, -1, 1.5, 1801]) {
        expect(() => tool.parse({ sampleMode: mode, sampleEvery })).toThrow()
      }
    }
    expect(() => tool.parse({ sampleMode: 'line', sampleEvery: 313 })).toThrow(/312|line/i)
    expect(() => tool.parse({ sampleMode: 'frame', sampleEvery: 1800 })).not.toThrow()
    for (const voices of [0, 4, '1', 'all2', 1.5]) {
      expect(() => tool.parse({ voices })).toThrow()
    }
    expect(() => tool.parse({ sampleMode: 'other' })).toThrow()
    for (const maxEvents of [0, -1, 1.5, 50001]) {
      expect(() => tool.parse({ maxEvents })).toThrow()
    }
    for (const seconds of [0, -1, 60.1, Number.POSITIVE_INFINITY]) {
      expect(() => tool.parse({ includeAudio: true, seconds })).toThrow()
    }
    expect(() => tool.parse({ seconds: 1 })).toThrow(/includeAudio|audio/i)
    expect(() => tool.parse({ path: 'out.wav' })).toThrow(/includeAudio|audio/i)
    expect(() => tool.parse({ includeAudio: true, path: '' })).toThrow()
    expect(() => tool.parse({ includeAudio: true, path: 'a'.repeat(4097) })).toThrow()
    expect(() => tool.parse({ includeAudio: true, path: 'a'.repeat(4096) })).not.toThrow()
    expect(() => tool.parse({ includeAudio: 'yes' })).toThrow()
    expect(() => tool.parse({ detectInterruptions: 'no' })).toThrow()
    expect(() => tool.parse({ target: 'other' })).toThrow()
    expect(() => tool.parse({ target: 'isolated', resume: true })).toThrow(/resume.*primary/i)
    expect(() => tool.parse({ unknown: true })).toThrow()
  })
})

describe('sid_analyzer tool execution', () => {
  test('returns supported:false for unsupported machines without touching store, build or emulator', async () => {
    const h = await makeHarness({ machine: 'vic20', buildPresent: false })
    expect(await h.invoke({ target: 'isolated' })).toEqual({
      supported: false,
      machine: 'vic20',
      reason: expect.stringMatching(/C64 and C128/i)
    })
    expect(h.createSession).not.toHaveBeenCalled()
    expect(h.vice.startOptions).toEqual([])
    expect(h.vice.dumpCalls).toEqual([])
    for (const machine of ['pet', 'plus4'] as const) {
      const other = await makeHarness({ machine, buildPresent: false })
      expect(await other.invoke({ target: 'isolated' })).toMatchObject({
        supported: false,
        machine
      })
    }
  })

  test('returns the full isolated register analysis result and cleans up checkpoints and child', async () => {
    const h = await makeHarness()
    const result = await h.invoke({ target: 'isolated', frames: 1 })
    expect(result).toMatchObject({
      build: h.identity,
      serverVersion: '4.0.2',
      machine: 'c64',
      videoStandard: 'PAL',
      model: '8580',
      clockHz: 985248,
      frames: 1,
      sampleMode: 'frame',
      sampleEvery: 1,
      measurementMethod: expect.any(String),
      sampling: {
        sampleMode: 'frame',
        sampleEvery: 1,
        linesPerFrame: 312,
        samplesPerFrame: 1,
        samplesRequested: 1,
        samplesCollected: 1,
        missedStops: 0,
        duplicateStops: 0,
        complete: true,
        writeOnlyRegisterReads: true,
        missedWritesPossible: true
      },
      totals: { samples: 1, events: 0 },
      interruptions: []
    })
    expect((result.voices as Record<string, unknown>)['1']).toBeDefined()
    expect(result.filter).toMatchObject({ changes: 0 })
    expect(result.volume).toMatchObject({ initial: 15, final: 15, changes: 0 })
    expect(result.sampleIntervalSeconds).toBeCloseTo(1 / 50.125, 5)
    expect(result.audio).toBeUndefined()
    const warnings = result.warnings as string[]
    expect(warnings.join(' ')).toMatch(/write-only/i)
    expect(warnings.join(' ')).toMatch(/sampled.*frame|frame.*sampled/i)
    expect(h.wrappers).toHaveLength(1)
    const wrapper = h.wrappers[0]!
    expect(wrapper.state).toBe('idle')
    expect(wrapper.stopCalls).toBe(1)
    expect(wrapper.removed).toEqual([99, 100])
    expect(wrapper.created.map((entry) => entry.id)).toEqual([100])
    expect(wrapper.conditions.map((entry) => entry.expression)).toEqual([
      'RL == $1',
      'RL == $f9',
      'RL == $fa'
    ])
    expect(wrapper.readMemoryCalls).toEqual([{ start: 0xd400, end: 0xd418, io: true }])
    expect(wrapper.startOptions[0]).toMatchObject({
      machine: 'c64',
      headless: true,
      textMonitor: false,
      videoStandard: 'pal',
      build: h.identity,
      runAddress: 0x0810,
      breakpointAddr: 0x0810
    })
    expect(h.vice.startOptions).toEqual([])
  })

  test('supports line and sparse frame sampling with honest resolution fields', async () => {
    const line = await makeHarness()
    const lineResult = await line.invoke({
      target: 'isolated',
      frames: 1,
      sampleMode: 'line',
      sampleEvery: 64
    })
    expect(lineResult.sampling).toMatchObject({
      sampleMode: 'line',
      sampleEvery: 64,
      linesPerFrame: 312,
      samplesPerFrame: 5,
      sampledLines: [0, 64, 128, 192, 256],
      samplesRequested: 5,
      samplesCollected: 5,
      complete: true
    })
    expect((lineResult.sampling as { intervalSeconds: number }).intervalSeconds).toBeCloseTo(
      64 / (50.125 * 312),
      8
    )
    expect((lineResult.warnings as string[]).join(' ')).toMatch(/every 64 raster line/i)

    const sparse = await makeHarness()
    const sparseResult = await sparse.invoke({
      target: 'isolated',
      frames: 4,
      sampleMode: 'frame',
      sampleEvery: 2
    })
    expect(sparseResult.sampling).toMatchObject({
      samplesRequested: 2,
      samplesCollected: 2,
      complete: true
    })
    expect((sparseResult.sampling as { intervalSeconds: number }).intervalSeconds).toBeCloseTo(
      2 / 50.125,
      8
    )
    expect(sparseResult.voices).toBeDefined()
  })

  test('filters voices and warns when only one raster line is sampled', async () => {
    const h = await makeHarness()
    const filtered = await h.invoke({
      target: 'isolated',
      frames: 1,
      voices: 2
    })
    expect(Object.keys(filtered.voices as Record<string, unknown>)).toEqual(['2'])
    const single = await makeHarness()
    const result = await single.invoke({
      target: 'isolated',
      frames: 2,
      sampleMode: 'line',
      sampleEvery: 312
    })
    expect(result.sampling).toMatchObject({
      samplesPerFrame: 1,
      sampledLines: [0],
      samplesRequested: 2,
      samplesCollected: 2,
      complete: true
    })
    expect((result.warnings as string[]).join(' ')).toMatch(/only raster line 0|one sample/i)
  })

  test('reports effective line spacing and warnings for NTSC single-line schedules and PAL parity', async () => {
    for (const sampleEvery of [300, 312]) {
      const h = await makeHarness({ videoStandard: 'NTSC' })
      const result = await h.invoke({
        target: 'isolated',
        frames: 2,
        sampleMode: 'line',
        sampleEvery
      })
      expect(result.videoStandard).toBe('NTSC')
      expect(result.sampleIntervalSeconds).toBeCloseTo(1 / 59.826, 8)
      expect(result.sampling).toMatchObject({
        sampleMode: 'line',
        sampleEvery,
        linesPerFrame: 263,
        samplesPerFrame: 1,
        sampledLines: [0],
        samplesRequested: 2,
        samplesCollected: 2,
        complete: true
      })
      expect((result.sampling as { intervalSeconds: number }).intervalSeconds).toBeCloseTo(
        1 / 59.826,
        8
      )
      const warnings = (result.warnings as string[]).join(' ')
      expect(warnings).toMatch(/only raster line 0/i)
      expect(warnings).toMatch(/effective[^.]*spacing/i)
      expect(warnings).toMatch(/\b263\b/)
      expect(warnings).not.toMatch(new RegExp(`every ${sampleEvery} raster line`, 'i'))
    }

    const palFullFrame = await makeHarness({ videoStandard: 'PAL' })
    const pal312 = await palFullFrame.invoke({
      target: 'isolated',
      frames: 2,
      sampleMode: 'line',
      sampleEvery: 312
    })
    expect(pal312.sampleIntervalSeconds).toBeCloseTo(1 / 50.125, 8)
    expect((pal312.sampling as { intervalSeconds: number }).intervalSeconds).toBeCloseTo(
      1 / 50.125,
      8
    )
    const palWarnings = (pal312.warnings as string[]).join(' ')
    expect(palWarnings).toMatch(/only raster line 0/i)
    expect(palWarnings).toMatch(/effective[^.]*spacing/i)
    expect(palWarnings).not.toMatch(/every 312 raster line/i)

    const palSparse = await makeHarness({ videoStandard: 'PAL' })
    const pal300 = await palSparse.invoke({
      target: 'isolated',
      frames: 2,
      sampleMode: 'line',
      sampleEvery: 300
    })
    expect((pal300.sampling as { sampledLines: number[] }).sampledLines).toEqual([0, 300])
    expect(pal300.sampleIntervalSeconds).toBeCloseTo(300 / (50.125 * 312), 8)
    expect((pal300.warnings as string[]).join(' ')).toMatch(/every 300 raster line/i)
  })

  test('primary target uses the live session, leaves it stopped by default and honors resume', async () => {
    const h = await makeHarness({ primary: true })
    const result = await h.invoke({ target: 'primary', frames: 1, resume: false })
    expect(result.build).toEqual(h.identity)
    expect(h.vice.state).toBe('stopped')
    expect(h.vice.removed).toEqual([100])
    expect(h.createSession).not.toHaveBeenCalled()
    expect(h.vice.pauseCalls).toBeGreaterThanOrEqual(1)

    const resumed = await makeHarness({ primary: true })
    await resumed.invoke({ target: 'primary', frames: 1, resume: true })
    expect(resumed.vice.state).toBe('running')

    const mismatch = await makeHarness({
      primary: true,
      secondBuild: true
    })
    const mismatchResult = await mismatch.invoke({ target: 'isolated', frames: 1 })
    expect(mismatchResult.warnings).toEqual(
      expect.arrayContaining([expect.stringMatching(/differs from the last build/i)])
    )
  })

  test('reports actionable target, store and model-resource degradation behavior', async () => {
    const noPrimary = await makeHarness()
    await expect(noPrimary.invoke({ target: 'primary', frames: 1 })).rejects.toThrow(
      /live primary|verified running build/i
    )
    expect(noPrimary.createSession).not.toHaveBeenCalled()

    const noBuild = await makeHarness({ buildPresent: false })
    await expect(noBuild.invoke({ target: 'isolated', frames: 1 })).rejects.toThrow(
      /verified build/i
    )

    const noStore = await makeHarness({ noStore: true })
    await expect(noStore.invoke({ target: 'isolated', frames: 1 })).rejects.toThrow(
      /artifact store/i
    )

    const unknownModelCases: HarnessOptions[] = [
      { resourceError: new Error('resource missing') },
      { modelValue: 3 },
      { modelValue: 'bogus' },
      { modelValue: undefined }
    ]
    for (const modelCase of unknownModelCases) {
      const unknownModel = await makeHarness(modelCase)
      const result = await unknownModel.invoke({ target: 'isolated', frames: 1 })
      expect(result.model).toBe('unknown')
      const modelWarnings = (result.warnings as string[]).filter((warning) =>
        /SidModel|model resource/i.test(warning)
      )
      expect(modelWarnings).toHaveLength(1)
      expect(modelWarnings[0]).toMatch(/unknown/i)
      expect(modelWarnings[0]).toMatch(/6581/i)
    }
  })

  test('enforces dynamic includeAudio emulator-write and project export write permissions before work', async () => {
    const noWrite = await makeHarness({
      permissions: ['read', 'emulator-control']
    })
    await expect(
      noWrite.invoke({ target: 'isolated', frames: 1, includeAudio: true })
    ).rejects.toThrow(/--full or --agent/)
    expect(noWrite.createSession).not.toHaveBeenCalled()
    expect(noWrite.vice.dumpCalls).toEqual([])
    expect(noWrite.recordSidAudio).not.toHaveBeenCalled()

    const noProject = await makeHarness({
      permissions: ['read', 'emulator-control', 'emulator-write']
    })
    await expect(
      noProject.invoke({
        target: 'isolated',
        frames: 1,
        includeAudio: true,
        path: 'exports/sid.wav'
      })
    ).rejects.toThrow(/--project-write/)
    expect(noProject.createSession).not.toHaveBeenCalled()
    expect(noProject.recordSidAudio).not.toHaveBeenCalled()

    const primaryDenied = await makeHarness({
      primary: true,
      permissions: ['read', 'emulator-control']
    })
    await expect(
      primaryDenied.invoke({ target: 'primary', frames: 1, includeAudio: true })
    ).rejects.toThrow(/--full or --agent/)
    expect(primaryDenied.vice.dumpCalls).toEqual([])
    expect(primaryDenied.vice.pauseCalls).toBe(0)
  })

  test('analyzes optional temporary WAV audio and labels peak/RMS as audio-derived', async () => {
    const h = await makeHarness()
    const result = await h.invoke({
      target: 'isolated',
      frames: 2,
      includeAudio: true,
      seconds: 1
    })
    expect(h.recordSidAudio).toHaveBeenCalledTimes(1)
    const [audioDeps, audioOptions] = h.recordSidAudio.mock.calls[0] as [
      AudioDeps,
      AudioRecordOptions
    ]
    expect(audioDeps).toMatchObject({
      machine: 'c64',
      videoStandard: 'PAL',
      store: h.store
    })
    expect(audioDeps.snapshotPath).toBe(h.wrappers[0]!.dumpCalls[0])
    expect(audioOptions).toMatchObject({ frames: 51 })
    expect(audioOptions.path).toBeUndefined()
    expect(existsSync(audioDeps.snapshotPath)).toBe(false)
    const audio = result.audio as {
      path: string
      sampleRate: number
      channels: number
      peak: number
      rms: number
      seconds: number
      frames: number
      nominalSeconds: number
      sampleFrames: number
      nominalSampleFrames: number
      preambleSamples: number
      warnings: string[]
      analysis: { audioDerived: boolean; peak: number; rms: number; silent: boolean }
    }
    expect(audio.path).toBe(h.fixtureWav)
    expect(audio.sampleRate).toBe(8000)
    expect(audio.channels).toBe(1)
    expect(audio.peak).toBeCloseTo(1, 6)
    expect(audio.rms).toBeCloseTo(Math.sqrt((0 + 0.25 + 1) / 3), 6)
    expect(audio.seconds).toBeCloseTo(6 / 16000, 12)
    expect(audio.frames).toBe(51)
    expect(audio.nominalSeconds).toBeCloseTo(51 / 50.125, 12)
    expect(audio.sampleFrames).toBe(3)
    expect(audio.nominalSampleFrames).toBe(Math.round((51 * 8000) / 50.125))
    expect(audio.preambleSamples).toBe(3 - Math.round((51 * 8000) / 50.125))
    expect(audio.warnings).toEqual(['actual-duration-differs-from-nominal'])
    expect(audio.analysis).toMatchObject({ audioDerived: true, silent: false })
    expect(audio.analysis.peak).toBeCloseTo(1, 6)
    expect(audio.analysis.rms).toBeCloseTo(Math.sqrt((0 + 0.25 + 1) / 3), 6)
    expect(JSON.stringify(result.audio)).toMatch(/audio-derived/i)
    expect((result.warnings as string[]).join(' ')).toMatch(/audio-derived/i)
    expect((result.warnings as string[]).join(' ')).toMatch(/actual-duration-differs-from-nominal/)
    expect(h.wrappers[0]!.state).toBe('idle')
    expect(h.wrappers[0]!.stopCalls).toBe(1)
    expect(h.wrappers[0]!.removed).toEqual([99, 100])
  })

  test('exports project WAV when write is granted and cleans temporary snapshot on audio failure', async () => {
    const h = await makeHarness()
    const exported = await h.invoke({
      target: 'isolated',
      frames: 2,
      includeAudio: true,
      path: 'exports/sid.wav'
    })
    expect(h.recordSidAudio.mock.calls[0]?.[1]).toMatchObject({
      frames: 2,
      path: 'exports/sid.wav'
    })
    expect((exported.audio as { path: string }).path).toBe(join(h.projectDir, 'exports/sid.wav'))

    const failing = await makeHarness({ audioError: new Error('audio temp failed') })
    await expect(
      failing.invoke({
        target: 'isolated',
        frames: 1,
        includeAudio: true
      })
    ).rejects.toThrow(/audio temp failed/)
    const snapshots = failing.wrappers[0]?.dumpCalls ?? []
    expect(snapshots).toHaveLength(1)
    expect(existsSync(snapshots[0]!)).toBe(false)
    expect(failing.wrappers[0]?.state).toBe('idle')
    expect(failing.wrappers[0]?.stopCalls).toBe(1)
    expect(failing.wrappers[0]?.removed).toEqual([99, 100])
  })

  test('cleans up snapshot, checkpoints and temporary child after sampling errors and foreign stops', async () => {
    const readFailure = await makeHarness({ readFail: new Error('monitor read failed') })
    await expect(
      readFailure.invoke({ target: 'isolated', frames: 1, includeAudio: true })
    ).rejects.toThrow(/monitor read failed/)
    const readSnapshot = readFailure.wrappers[0]?.dumpCalls[0]
    expect(readSnapshot).toBeDefined()
    expect(existsSync(readSnapshot!)).toBe(false)
    expect(readFailure.wrappers[0]?.state).toBe('idle')
    expect(readFailure.wrappers[0]?.stopCalls).toBe(1)
    expect(readFailure.wrappers[0]?.removed).toEqual([99, 100])
    expect(readFailure.recordSidAudio).not.toHaveBeenCalled()

    const foreign = await makeHarness({ foreignOnSamplingRun: 1 })
    await expect(foreign.invoke({ target: 'isolated', frames: 1 })).rejects.toThrow(
      /unexpected stop|checkpoint/i
    )
    expect(foreign.wrappers[0]?.state).toBe('idle')
    expect(foreign.wrappers[0]?.stopCalls).toBe(1)
    expect(foreign.wrappers[0]?.removed).toEqual([99, 100])

    const primary = await makeHarness({ primary: true, readFail: new Error('primary read failed') })
    await expect(primary.invoke({ target: 'primary', frames: 1, resume: true })).rejects.toThrow(
      /primary read failed/
    )
    expect(primary.vice.state).toBe('stopped')
    expect(primary.vice.removed).toEqual([100])
  })

  test('rejects line workloads above the feasibility bound before spawning a child', async () => {
    const h = await makeHarness()
    await expect(
      h.invoke({ target: 'isolated', frames: 100, sampleMode: 'line', sampleEvery: 1 })
    ).rejects.toThrow(/20,?000|bound/i)
    expect(h.createSession).not.toHaveBeenCalled()
    expect(h.vice.dumpCalls).toEqual([])
  })
})
