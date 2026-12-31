// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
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
import { join } from 'node:path'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { ToolPermission } from '../../core/shared/ai'
import type { BuildIdentity, BuildResult } from '../../core/shared/types'
import { computeBuildIdentity } from '../../core/main/build/identity'
import { ArtifactStore } from '../../core/main/vice/artifacts'
import type { AudioDeps, AudioRecordResult, SidPrgAudioOptions } from '../../core/main/vice/audio'
import { storeBuild } from '../../core/main/vice/buildStore'
import { RunAbortedError } from '../../core/main/vice/cancellation'
import { machineProfile } from '../../core/main/vice/machineProfiles'
import { classifyReportManifest, deterministicReportHash } from '../../core/main/vice/reportManifest'
import {
  DEFAULT_SID_COMPARE_RULES,
  DEFAULT_SID_COMPARE_TOLERANCES,
  SID_COMPARE_MODELS,
  saveSidBaseline,
  type SidCaptureInput,
  type SidCaptureResult,
  type SidCompareActionDeps,
  type SidRisks,
  type SidSampleTraceEvent,
  type SidWriteEvent
} from '../../core/main/vice/sidCompare'
import type { McpSession } from '../session'
import { sidCompareTool } from './sidCompare'
import type { McpToolContext } from './types'

const tempRoots: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const MAIN = 0x0810
const LABELS = { main: MAIN }
const BASIC_STUB = Buffer.from([
  0x0c, 0x08, 0x0a, 0x00, 0x9e, 0x20, 0x32, 0x30, 0x36, 0x34, 0x00, 0x00, 0x00, 0x00, 0x00
])
const PRG = Buffer.concat([Buffer.from([0x01, 0x08]), BASIC_STUB, Buffer.from([0x78, 0x60])])
const PRG_B = Buffer.concat([
  Buffer.from([0x01, 0x08]),
  BASIC_STUB,
  Buffer.from([0x78, 0xea, 0x60])
])
const ALL_PERMISSIONS: ToolPermission[] = ['read', 'write', 'emulator-control', 'emulator-write']

function sha256(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function emptyRisks(): SidRisks {
  return {
    combinedWaveforms: [],
    filter: { active: false, mode: null, routing: null, cutoffCodes: [] },
    ringSync: [],
    testBit: [],
    pulseExtremes: [],
    voiceOwnership: { inferred: true, transitions: [], possibleFifoRisks: [] }
  }
}

function traceDigest(
  model: string,
  traceMode: string,
  frames: number,
  complete: boolean,
  events: Array<SidWriteEvent | SidSampleTraceEvent>,
  interruptions: unknown[],
  risks: SidRisks
): string {
  const document = {
    schemaVersion: 1,
    kind: 'sid_compare_trace',
    model,
    traceMode,
    frames,
    complete,
    eventCount: events.length,
    events,
    interruptions,
    risks
  }
  return sha256(Buffer.from(`${JSON.stringify(document, null, 2)}\n`, 'utf8'))
}

function writeEvent(seq: number, register: string, value: number, frame = 0): SidWriteEvent {
  return { seq, frame, line: 250, cycle: seq, pc: MAIN, register, value }
}

function sampleEvent(
  seq: number,
  register: string,
  value: number,
  frame: number,
  eventKind: string,
  voice = 1
): SidSampleTraceEvent {
  return {
    seq,
    observedAtSample: true,
    missedWritesPossible: true,
    frame,
    line: 250,
    cycle: seq,
    register,
    value,
    voice,
    eventKind
  }
}

function eventsFor(traceMode: string, frames: number): Array<SidWriteEvent | SidSampleTraceEvent> {
  const lastFrame = Math.min(1, Math.max(0, frames - 1))
  if (traceMode === 'samples') {
    return [
      sampleEvent(1, '$d404', 0x11, 0, 'gate-rise'),
      sampleEvent(2, '$d404', 0x10, lastFrame, 'gate-fall')
    ]
  }
  return [writeEvent(1, '$d404', 0x11, 0), writeEvent(2, '$d404', 0x10, lastFrame)]
}

function makeCapture(
  model: string,
  events: Array<SidWriteEvent | SidSampleTraceEvent>,
  options: {
    traceMode?: 'writes' | 'samples'
    frames?: number
    complete?: boolean
    error?: { code: string; message: string } | null
    audio?: SidCaptureResult['audio']
    artifacts?: SidCaptureResult['artifacts']
    sidModelRaw?: number
  } = {}
): SidCaptureResult {
  const traceMode = options.traceMode ?? 'writes'
  const frames = options.frames ?? 2
  const complete = options.complete ?? true
  const interruptions: unknown[] = []
  const risks = emptyRisks()
  const digest = traceDigest(model, traceMode, frames, complete, events, interruptions, risks)
  const bytes = Buffer.byteLength(
    `${JSON.stringify(
      {
        schemaVersion: 1,
        kind: 'sid_compare_trace',
        model,
        traceMode,
        frames,
        complete,
        eventCount: events.length,
        events,
        interruptions,
        risks
      },
      null,
      2
    )}\n`,
    'utf8'
  )
  return {
    model: model as SidCaptureResult['model'],
    sidModelRaw: options.sidModelRaw ?? (SID_COMPARE_MODELS as readonly string[]).indexOf(model),
    sidEngine: 1,
    resid: null,
    traceMode,
    complete,
    eventCount: events.length,
    events,
    interruptions,
    risks,
    trace: {
      mode: traceMode,
      path: null,
      sha256: digest,
      bytes,
      eventCount: events.length,
      complete
    },
    audio: options.audio ?? null,
    artifacts: options.artifacts ?? { trace: null, wav: null },
    error: options.error ?? null
  }
}

function makeWav(options: {
  frames: number
  refreshHz: number
  preamble?: number
  amplitude?: number
  sampleRate?: number
  channels?: number
  bits?: number
}): Buffer {
  const sampleRate = options.sampleRate ?? 48000
  const channels = options.channels ?? 1
  const bits = options.bits ?? 16
  const preamble = options.preamble ?? 0
  const nominal = Math.round((options.frames * sampleRate) / options.refreshHz)
  const sampleFrames = Math.max(0, nominal + preamble)
  const bytesPerSample = bits / 8
  const blockAlign = channels * bytesPerSample
  const data = Buffer.alloc(sampleFrames * blockAlign)
  const value = Math.round((options.amplitude ?? 0.25) * 32767)
  let offset = 0
  for (let index = 0; index < sampleFrames; index += 1) {
    for (let channel = 0; channel < channels; channel += 1) {
      if (bits === 16) data.writeInt16LE(value, offset)
      else if (bits === 8) data.writeUInt8(Math.max(0, Math.min(255, value / 256 + 128)), offset)
      else data.writeInt16LE(value, offset)
      offset += bytesPerSample
    }
  }
  const byteRate = sampleRate * blockAlign
  const fmt = Buffer.alloc(16)
  fmt.writeUInt16LE(1, 0)
  fmt.writeUInt16LE(channels, 2)
  fmt.writeUInt32LE(sampleRate, 4)
  fmt.writeUInt32LE(byteRate, 8)
  fmt.writeUInt16LE(blockAlign, 12)
  fmt.writeUInt16LE(bits, 14)
  const chunk = (id: string, body: Buffer): Buffer => {
    const header = Buffer.alloc(8)
    header.write(id, 0, 'ascii')
    header.writeUInt32LE(body.length, 4)
    const padding = body.length % 2 === 0 ? Buffer.alloc(0) : Buffer.alloc(1)
    return Buffer.concat([header, body, padding])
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

function refreshHzFor(videoStandard: 'PAL' | 'NTSC'): number {
  const profile = machineProfile('c64', videoStandard)
  if (profile.refreshHz === null) throw new Error('missing refreshHz')
  return profile.refreshHz
}

function audioBytesFor(
  model: '6581' | '8580' | '8580-digiboost',
  frames: number,
  videoStandard: 'PAL' | 'NTSC'
): Buffer {
  const amplitude = model === '6581' ? 0.25 : model === '8580' ? 0.4 : 0.32
  return makeWav({
    frames,
    refreshHz: refreshHzFor(videoStandard),
    preamble: 0,
    amplitude
  })
}

function audioRecordResult(
  path: string,
  bytes: Buffer,
  frames: number,
  videoStandard: 'PAL' | 'NTSC'
): AudioRecordResult {
  const refreshHz = refreshHzFor(videoStandard)
  const dataBytes = bytes.length - 44
  const sampleRate = 48000
  const channels = 1
  const blockAlign = 2
  const sampleFrames = dataBytes / blockAlign
  const nominalSampleFrames = Math.round((frames * sampleRate) / refreshHz)
  return {
    path,
    seconds: dataBytes / (sampleRate * blockAlign),
    frames,
    nominalSeconds: frames / refreshHz,
    sampleRate,
    channels,
    bytes: dataBytes,
    sampleFrames,
    nominalSampleFrames,
    preambleSamples: sampleFrames - nominalSampleFrames,
    snapshotUsed: '',
    warnings: []
  }
}

interface HarnessOptions {
  permissions?: ToolPermission[]
  videoStandard?: 'PAL' | 'NTSC'
  newId?: string | (() => string)
  viceVersion?: string
  live?: boolean
  runningBuild?: BuildIdentity
  lastBuild?: BuildResult
  signal?: AbortSignal
  captureTrace?: (input: SidCaptureInput) => Promise<SidCaptureResult>
  recordAudio?: (deps: AudioDeps, options: SidPrgAudioOptions) => Promise<AudioRecordResult>
  now?: Date
  toolDeps?: Partial<Parameters<typeof sidCompareTool>[0]>
}

interface Harness {
  root: string
  projectDir: string
  store: ArtifactStore
  identity: BuildIdentity
  lastBuild: BuildResult
  videoStandard: 'PAL' | 'NTSC'
  permissions: Set<ToolPermission>
  tool: ReturnType<typeof sidCompareTool>
  context: McpToolContext
  captureTrace: ReturnType<typeof vi.fn>
  recordAudio: ReturnType<typeof vi.fn>
  call: (raw: unknown, context?: McpToolContext) => Promise<Record<string, unknown>>
  saveBaseline: (options?: {
    name?: string
    models?: Array<'6581' | '8580' | '8580-digiboost'>
    frames?: number
    traceMode?: 'writes' | 'samples'
    sampleMode?: 'frame' | 'line'
    sampleEvery?: number
    voices?: 1 | 2 | 3 | 'all'
    detectInterruptions?: boolean
    maxEvents?: number
    includeAudio?: boolean
    force?: boolean
    viceVersion?: string
    tolerances?: Partial<typeof DEFAULT_SID_COMPARE_TOLERANCES>
    rules?: Partial<typeof DEFAULT_SID_COMPARE_RULES>
    modelAmplitude?: Partial<Record<'6581' | '8580' | '8580-digiboost', number>>
  }) => Promise<Record<string, unknown>>
}

async function makeHarness(options: HarnessOptions = {}): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), 'cs-sid-compare-tool-'))
  tempRoots.push(root)
  const projectDir = join(root, 'project')
  mkdirSync(projectDir, { recursive: true })
  const videoStandard = options.videoStandard ?? 'PAL'
  const permissions = new Set<ToolPermission>(options.permissions ?? ALL_PERMISSIONS)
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
  const lastBuild: BuildResult = options.lastBuild ?? {
    ok: true,
    problems: [],
    artifacts: { prg: stored.prgPath, labels: LABELS, build: identity }
  }
  const fixedNow = options.now ?? new Date('2026-01-02T03:04:05.000Z')
  const defaultCapture = async (input: SidCaptureInput): Promise<SidCaptureResult> =>
    makeCapture(input.model, eventsFor(input.traceMode, input.frames), {
      traceMode: input.traceMode,
      frames: input.frames
    })
  const defaultRecordAudio = async (
    _deps: AudioDeps,
    audioOptions: SidPrgAudioOptions
  ): Promise<AudioRecordResult> => {
    const bytes = audioBytesFor(audioOptions.sidModel, audioOptions.frames, videoStandard)
    const path = store.resolveWrite('audio', `candidate-${audioOptions.sidModel}.wav`, false)
    writeFileSync(path, bytes)
    return audioRecordResult(path, bytes, audioOptions.frames, videoStandard)
  }
  const captureTrace = vi.fn(options.captureTrace ?? defaultCapture)
  const recordAudio = vi.fn(options.recordAudio ?? defaultRecordAudio)
  const tool = sidCompareTool({
    captureTrace: captureTrace as unknown as SidCompareActionDeps['captureTrace'],
    recordAudio: recordAudio as unknown as SidCompareActionDeps['recordAudio'],
    now: () => fixedNow,
    wallClock: () => fixedNow.getTime(),
    newId: () =>
      typeof options.newId === 'function' ? options.newId() : (options.newId ?? 'toolid'),
    viceVersion: () => options.viceVersion ?? '3.9',
    cleanupGraceMs: 1000,
    ...options.toolDeps
  })
  const context = {
    session: {
      projectDir,
      config: { schemaVersion: 1, name: 'sid-tool', machine: 'c64', toolchain: '64tass' },
      artifacts: store,
      lastBuild,
      videoStandard,
      vice: {
        state: options.live ? 'running' : 'idle',
        live: options.live ?? false,
        ...(options.runningBuild !== undefined ? { runningBuild: options.runningBuild } : {})
      },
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

  let baselineAudioCounter = 0
  const saveBaseline: Harness['saveBaseline'] = async (saveOptions = {}) => {
    const name = saveOptions.name ?? 'base'
    const frames = saveOptions.frames ?? 300
    const models = saveOptions.models ?? (['8580'] as Array<'6581' | '8580' | '8580-digiboost'>)
    const modelAmplitude = saveOptions.modelAmplitude ?? {}
    const baselineDeps: SidCompareActionDeps = {
      store,
      projectDir,
      serverVersion: '4.0.0',
      videoStandard,
      permissions: new Set(ALL_PERMISSIONS),
      lastBuild,
      primary: { live: false },
      viceVersion: saveOptions.viceVersion ?? '3.9',
      now: () => fixedNow,
      captureTrace: async (input) =>
        makeCapture(input.model, eventsFor(input.traceMode, input.frames), {
          traceMode: input.traceMode,
          frames: input.frames
        }),
      recordAudio: async (_deps, audioOptions) => {
        const amplitude = modelAmplitude[audioOptions.sidModel]
        const bytes =
          amplitude === undefined
            ? audioBytesFor(audioOptions.sidModel, audioOptions.frames, videoStandard)
            : makeWav({
                frames: audioOptions.frames,
                refreshHz: refreshHzFor(videoStandard),
                preamble: 0,
                amplitude
              })
        const dir = join(root, 'baseline-audio')
        mkdirSync(dir, { recursive: true })
        const path = join(
          dir,
          `${audioOptions.sidModel}-${baselineAudioCounter}-${Math.random().toString(16).slice(2)}.wav`
        )
        baselineAudioCounter += 1
        writeFileSync(path, bytes)
        return audioRecordResult(path, bytes, audioOptions.frames, videoStandard)
      }
    }
    return (await saveSidBaseline(
      {
        action: 'save_baseline',
        name,
        models,
        frames,
        traceMode: saveOptions.traceMode ?? 'writes',
        ...(saveOptions.sampleMode !== undefined ? { sampleMode: saveOptions.sampleMode } : {}),
        ...(saveOptions.sampleEvery !== undefined ? { sampleEvery: saveOptions.sampleEvery } : {}),
        ...(saveOptions.voices !== undefined ? { voices: saveOptions.voices } : {}),
        ...(saveOptions.detectInterruptions !== undefined
          ? { detectInterruptions: saveOptions.detectInterruptions }
          : {}),
        ...(saveOptions.maxEvents !== undefined ? { maxEvents: saveOptions.maxEvents } : {}),
        includeAudio: saveOptions.includeAudio ?? true,
        ...(saveOptions.force !== undefined ? { force: saveOptions.force } : {}),
        ...(saveOptions.tolerances !== undefined ? { tolerances: saveOptions.tolerances } : {}),
        ...(saveOptions.rules !== undefined ? { rules: saveOptions.rules } : {})
      },
      baselineDeps
    )) as unknown as Record<string, unknown>
  }
  return {
    root,
    projectDir,
    store,
    identity,
    lastBuild,
    videoStandard,
    permissions,
    tool,
    context,
    captureTrace,
    recordAudio,
    call,
    saveBaseline
  }
}

const COMPARE_KEYS = [
  'action',
  'artifacts',
  'baseline',
  'build',
  'candidate',
  'comparisons',
  'decision',
  'exportPaths',
  'frames',
  'machine',
  'models',
  'ok',
  'partial',
  'reportPath',
  'serverVersion',
  'source',
  'status',
  'totals',
  'violations',
  'videoStandard',
  'warnings'
].sort()

describe('sid_compare tool metadata, schema and parse', () => {
  test('is an emulator-control factory with terse strict schema and no registry dependency', () => {
    const tool = sidCompareTool()
    expect(tool.name).toBe('sid_compare')
    expect(tool.permission).toBe('emulator-control')
    expect(tool.description.length).toBeGreaterThan(0)
    expect(tool.description.length).toBeLessThanOrEqual(200)
    expect(tool.description).toMatch(/SID|compare/i)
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
    expect(parameters.properties.action).toMatchObject({
      type: 'string',
      enum: ['compare', 'save_baseline', 'list', 'delete'],
      default: 'compare'
    })
    expect(parameters.properties.models).toMatchObject({
      type: 'array',
      minItems: 1,
      maxItems: 3,
      uniqueItems: true
    })
    expect(parameters.properties.frames).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: 1800,
      default: 300
    })
    expect(parameters.properties.sampleEvery).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: 600
    })
    expect(parameters.properties.timeoutMs).toMatchObject({
      type: 'integer',
      minimum: 1000,
      maximum: 300000,
      default: 120000
    })
    expect(parameters.properties.tolerances).toMatchObject({ additionalProperties: false })
    expect(parameters.properties.rules).toMatchObject({ additionalProperties: false })
    expect(parameters.$comment).toMatch(/permissions/i)
  })

  test('parse enforces strict schema, aliases, action-specific fields and bounds', () => {
    const tool = sidCompareTool()
    expect(() => tool.parse({})).toThrow(/name|baseline/i)
    expect(tool.parse({ action: 'list' })).toMatchObject({ action: 'list' })
    expect(tool.parse({ name: 'demo' })).toMatchObject({ action: 'compare', name: 'demo' })
    expect(tool.parse({ name: 'demo', baseline: 'demo' }).name).toBe('demo')
    expect(() => tool.parse({ name: 'demo', baseline: 'other' })).toThrow(/alias|match/i)
    expect(() => tool.parse({ name: '-bad' })).toThrow(/name|baseline/i)
    expect(() => tool.parse({ name: 'demo', unknownField: true })).toThrow(/unknown field/i)
    expect(() => tool.parse({ name: 'demo', models: [] })).toThrow(/models/i)
    expect(() => tool.parse({ name: 'demo', models: ['6581', '6581'] })).toThrow(/duplicate/i)
    expect(() =>
      tool.parse({ name: 'demo', models: ['6581', '8580', '8580-digiboost', '6581'] })
    ).toThrow(/models/i)
    expect(() => tool.parse({ name: 'demo', frames: 1801 })).toThrow(/frames/i)
    expect(() => tool.parse({ name: 'demo', timeoutMs: 999 })).toThrow(/timeoutMs/i)
    expect(() => tool.parse({ name: 'demo', traceMode: 'samples', maxWriteEvents: 10 })).toThrow(
      /maxWriteEvents/i
    )
    expect(() => tool.parse({ name: 'demo', traceMode: 'writes', sampleMode: 'frame' })).toThrow(
      /sampleMode/i
    )
    expect(() => tool.parse({ name: 'demo', traceMode: 'samples', sampleEvery: 601 })).toThrow(
      /sampleEvery/i
    )
    expect(() => tool.parse({ name: 'demo', traceMode: 'samples', voices: 4 })).toThrow(/voices/i)
    expect(() => tool.parse({ name: 'demo', traceMode: 'samples', maxEvents: 50001 })).toThrow(
      /maxEvents/i
    )
    expect(() => tool.parse({ name: 'demo', source: 'build_id' })).toThrow(/buildId/i)
    expect(() =>
      tool.parse({ name: 'demo', source: 'last_build', buildId: 'a'.repeat(64) })
    ).toThrow(/buildId/i)
    expect(() => tool.parse({ name: 'demo', force: true })).toThrow(/force/i)
    expect(() => tool.parse({ action: 'list', includeAudio: true })).toThrow(/includeAudio/i)
    expect(() => tool.parse({ action: 'list', includeReport: true })).toThrow(/includeReport/i)
    expect(() => tool.parse({ action: 'delete', name: 'demo', includeAudio: true })).toThrow(
      /includeAudio/i
    )
    expect(() => tool.parse({ action: 'delete', name: 'demo', models: ['8580'] })).toThrow(
      /models/i
    )
    expect(() => tool.parse({ action: 'list', source: 'running' })).toThrow(/source/i)
    expect(() => tool.parse({ action: 'delete', name: 'demo', frames: 10 })).toThrow(/frames/i)
    expect(() => tool.parse({ action: 'list', force: false })).toThrow(/force/i)
    expect(() =>
      tool.parse({ action: 'save_baseline', name: 'demo', exportPath: 'out.json' })
    ).toThrow(/exportPath/i)
    expect(() =>
      tool.parse({ action: 'save_baseline', name: 'demo', allowViceVersionMismatch: true })
    ).toThrow(/allowViceVersionMismatch/i)
    expect(() =>
      tool.parse({ action: 'save_baseline', name: 'demo', includeReport: false })
    ).not.toThrow()
    expect(() => tool.parse({ name: 'demo', exportPath: '/abs/out.json' })).toThrow(/exportPath/i)
    expect(() => tool.parse({ name: 'demo', exportPath: 'out.txt' })).toThrow(/\.json|exportPath/i)
    expect(() =>
      tool.parse({ name: 'demo', audioExportDir: 'exports', includeAudio: false })
    ).toThrow(/audioExportDir|includeAudio/i)
    expect(() => tool.parse({ name: 'demo', overwrite: true })).toThrow(/overwrite/i)
    expect(() => tool.parse({ name: 'demo', tolerances: { timingFrames: 1 } })).not.toThrow()
    expect(() =>
      tool.parse({
        name: 'demo',
        tolerances: { timingFrames: 1 },
        rules: { requireRegisterTimingExact: true }
      })
    ).toThrow(/requireRegisterTimingExact|timing/i)
    expect(() =>
      tool.parse({
        name: 'demo',
        tolerances: { timingFrames: 1 },
        rules: { forbidFilter: true }
      })
    ).toThrow(/requireRegisterTimingExact|timing/i)
    expect(() =>
      tool.parse({
        name: 'demo',
        tolerances: { timingFrames: 1 },
        rules: { requireRegisterTimingExact: false }
      })
    ).not.toThrow()
    expect(() => tool.parse({ name: 'demo', tolerances: { audioRmsDb: 61 } })).toThrow(
      /audioRmsDb/i
    )
    expect(() => tool.parse({ name: 'demo', rules: { forbidFilter: 'yes' } })).toThrow(
      /forbidFilter|boolean/i
    )
  })
})

describe('sid_compare permissions and preflight before side effects', () => {
  test('enforces canonical permission errors and creates no files or spawns on denial', async () => {
    const h = await makeHarness({ permissions: ['read'] })
    await expect(h.call({ name: 'demo' })).rejects.toThrow(
      'SID compare compare requires the emulator-control permission; start the server with --emulator-control or --agent.'
    )
    await expect(h.call({ action: 'save_baseline', name: 'demo' })).rejects.toThrow(
      'SID compare save_baseline requires the emulator-control permission; start the server with --emulator-control or --agent.'
    )
    await expect(h.call({ action: 'list' })).rejects.toThrow(
      'SID compare list requires the emulator-control permission; start the server with --emulator-control or --agent.'
    )
    await expect(h.call({ action: 'delete', name: 'demo' })).rejects.toThrow(
      'SID compare delete requires the emulator-control permission; start the server with --emulator-control or --agent.'
    )
    expect(h.captureTrace).not.toHaveBeenCalled()
    expect(h.recordAudio).not.toHaveBeenCalled()
    expect(existsSync(join(h.store.root, 'reports'))).toBe(false)
    expect(existsSync(join(h.store.root, 'benchmarks'))).toBe(false)
  })

  test('requires emulator-write for includeAudio true and write for exports/delete', async () => {
    const controlOnly = await makeHarness({ permissions: ['read', 'emulator-control'] })
    await controlOnly.saveBaseline({ name: 'base', includeAudio: false })
    await expect(controlOnly.call({ name: 'base' })).rejects.toThrow(
      'SID compare compare requires the emulator-write permission; start the server with --full or --agent.'
    )
    expect(controlOnly.captureTrace).not.toHaveBeenCalled()
    await expect(controlOnly.call({ action: 'save_baseline', name: 'other' })).rejects.toThrow(
      'SID compare save_baseline requires the emulator-write permission; start the server with --full or --agent.'
    )
    expect(controlOnly.captureTrace).not.toHaveBeenCalled()
    // includeAudio:false compare works with static emulator-control only.
    const noAudio = await controlOnly.call({
      name: 'base',
      includeAudio: false
    })
    expect(noAudio.decision).toBe('PASS')
    expect(controlOnly.recordAudio).not.toHaveBeenCalled()
    // list requires only static.
    expect((await controlOnly.call({ action: 'list' })).baselines).toHaveLength(1)

    const noWrite = await makeHarness({
      permissions: ['read', 'emulator-control', 'emulator-write']
    })
    await noWrite.saveBaseline({ name: 'base', includeAudio: false })
    await expect(
      noWrite.call({ name: 'base', includeAudio: false, exportPath: 'out/report.json' })
    ).rejects.toThrow(
      'SID compare compare requires the write permission; start the server with --project-write.'
    )
    await expect(
      noWrite.call({
        name: 'base',
        audioExportDir: 'out/audio'
      })
    ).rejects.toThrow(
      'SID compare compare requires the write permission; start the server with --project-write.'
    )
    await expect(noWrite.call({ action: 'delete', name: 'base' })).rejects.toThrow(
      'SID compare delete requires the write permission; start the server with --project-write.'
    )
    expect(noWrite.captureTrace).not.toHaveBeenCalled()
    expect(existsSync(join(noWrite.projectDir, 'out'))).toBe(false)
    expect(existsSync(join(noWrite.store.root, 'benchmarks', 'sid-base.json'))).toBe(true)
  })

  test('includeAudio false static-only save_baseline works without project write', async () => {
    const h = await makeHarness({ permissions: ['read', 'emulator-control'] })
    const saved = await h.call({
      action: 'save_baseline',
      name: 'static-only',
      includeAudio: false
    })
    expect(saved).toMatchObject({ action: 'save_baseline', ok: true, name: 'static-only' })
    expect(h.recordAudio).not.toHaveBeenCalled()
    expect(existsSync(join(h.store.root, 'benchmarks', 'sid-static-only.json'))).toBe(true)
  })
})

describe('sid_compare compare actions, audio, reports and exports', () => {
  test('includeAudio false skips baseline audio validation and returns exact disabled shape', async () => {
    const h = await makeHarness()
    await h.saveBaseline({ name: 'base', includeAudio: true })
    // Corrupt/remove the baseline audio to prove includeAudio:false never reads it.
    rmSync(join(h.store.root, 'benchmarks', 'sid-base', '8580', 'audio.wav'))
    const result = await h.call({ name: 'base', includeAudio: false })
    expect(Object.keys(result).sort()).toEqual(COMPARE_KEYS)
    expect(result).toMatchObject({
      action: 'compare',
      ok: true,
      decision: 'PASS',
      status: 'completed',
      partial: false,
      machine: 'c64',
      videoStandard: 'PAL',
      frames: 300,
      source: 'last_build',
      reportPath: null,
      exportPaths: []
    })
    const models = result.models as Record<string, Record<string, unknown>>
    expect(models['8580']?.audio).toBeNull()
    expect(Object.keys(models['8580']!).sort()).toEqual(
      [
        'artifacts',
        'audio',
        'complete',
        'error',
        'eventCount',
        'ok',
        'resid',
        'sidEngine',
        'sidModelRaw',
        'status',
        'trace',
        'traceMode',
        'traceSha256'
      ].sort()
    )
    const comparisons = result.comparisons as Array<Record<string, unknown>>
    expect(comparisons).toHaveLength(1)
    expect(comparisons[0]?.audio).toEqual({
      included: false,
      reason: 'compare-audio-disabled'
    })
    expect(Object.keys(comparisons[0]?.audio as object).sort()).toEqual(['included', 'reason'])
    expect(h.recordAudio).not.toHaveBeenCalled()
    expect(result.artifacts).toMatchObject({ report: null, wavs: [], audioExports: [] })
  })

  test('includeAudio true preflights missing baseline audio naming the model before spawn', async () => {
    const h = await makeHarness()
    await h.saveBaseline({ name: 'no-audio', includeAudio: false })
    await expect(h.call({ name: 'no-audio' })).rejects.toThrow(/8580/)
    expect(h.captureTrace).not.toHaveBeenCalled()
    expect(h.recordAudio).not.toHaveBeenCalled()
    expect(existsSync(join(h.store.root, 'reports'))).toBe(false)
  })

  test('includeAudio true produces exact included audio shape, metrics and candidate WAV artifacts', async () => {
    const h = await makeHarness()
    await h.saveBaseline({ name: 'base', includeAudio: true })
    const result = await h.call({ name: 'base' })
    expect(result).toMatchObject({
      ok: true,
      decision: 'PASS',
      status: 'completed',
      partial: false
    })
    const comparisons = result.comparisons as Array<Record<string, unknown>>
    expect(comparisons).toHaveLength(1)
    const audio = comparisons[0]?.audio as Record<string, unknown>
    expect(Object.keys(audio).sort()).toEqual(
      [
        'actualDurationSeconds',
        'formatMatch',
        'included',
        'maxSampleDelta',
        'nominalSeconds',
        'pcmComparisons',
        'peak',
        'peakDbDelta',
        'peakDbfs',
        'preambleSamples',
        'reason',
        'rms',
        'rmsDbDelta',
        'rmsDbfs',
        'sampleFrames',
        'withinTolerance'
      ].sort()
    )
    expect(audio).toMatchObject({
      included: true,
      reason: null,
      formatMatch: true,
      withinTolerance: true
    })
    expect(audio.actualDurationSeconds).toHaveLength(2)
    expect(audio.rmsDbDelta).toEqual(expect.any(Number))
    expect(audio.peakDbDelta).toEqual(expect.any(Number))
    expect(audio.maxSampleDelta).toBe(0)
    const models = result.models as Record<string, Record<string, unknown>>
    const modelAudio = models['8580']?.audio as Record<string, unknown>
    expect(Object.keys(modelAudio).sort()).toEqual(
      [
        'actualSeconds',
        'format',
        'included',
        'incomplete',
        'incompleteReason',
        'medianWindowPeakDb',
        'medianWindowRmsDb',
        'nominalSampleFrames',
        'nominalSeconds',
        'path',
        'pcmSha256',
        'peak',
        'peakDbfs',
        'preambleSamples',
        'rms',
        'rmsDbfs',
        'sampleFrames',
        'wavSha256',
        'windows',
        'worstWindowPeakDb',
        'worstWindowRmsDb'
      ].sort()
    )
    expect(modelAudio).toMatchObject({ included: true, incomplete: false, incompleteReason: null })
    expect(typeof modelAudio.path).toBe('string')
    expect(existsSync(modelAudio.path as string)).toBe(true)
    const artifacts = result.artifacts as {
      report: unknown
      wavs: Array<{ model: string; path: string; sha256: string; bytes: number }>
      audioExports: unknown[]
    }
    expect(artifacts.wavs).toHaveLength(1)
    expect(artifacts.wavs[0]).toMatchObject({
      model: '8580',
      path: modelAudio.path,
      sha256: sha256(readFileSync(modelAudio.path as string)),
      bytes: statSync(modelAudio.path as string).size
    })
    expect(h.captureTrace).toHaveBeenCalledWith(
      expect.objectContaining({
        model: '8580',
        source: 'candidate',
        machine: 'c64',
        videoStandard: 'PAL',
        frames: 300,
        traceMode: 'writes',
        maxWriteEvents: 20000
      })
    )
    expect(h.recordAudio).toHaveBeenCalledWith(
      expect.objectContaining({
        machine: 'c64',
        videoStandard: 'PAL',
        snapshotPath: ''
      }),
      expect.objectContaining({
        machine: 'c64',
        videoStandard: 'PAL',
        sidModel: '8580',
        frames: 300
      })
    )
  })

  test('report bundle, deterministic hash, exportPath and audioExportDir preflight/overwrite', async () => {
    let reportId = 0
    const h = await makeHarness({ newId: () => `report-run-${++reportId}` })
    await h.saveBaseline({ name: 'base', includeAudio: true })
    const result = await h.call({
      name: 'base',
      includeReport: true,
      exportPath: 'out/report.json',
      audioExportDir: 'out/audio'
    })
    const runId = 'sid_compare-20260102T030405Z-report-run-1'
    const reportPath = join(h.store.root, 'reports', runId, 'report.json')
    expect(result.reportPath).toBe(reportPath)
    expect(existsSync(reportPath)).toBe(true)
    const reportBytes = readFileSync(reportPath)
    const report = JSON.parse(reportBytes.toString('utf8')) as Record<string, unknown>
    expect(report).toMatchObject({
      schemaVersion: 1,
      kind: 'sid_compare',
      tool: 'sid_compare',
      runId,
      status: 'completed',
      ok: true,
      machine: 'c64',
      videoStandard: 'PAL'
    })
    expect(report.createdAt).toBe('2026-01-02T03:04:05.000Z')
    expect(report.summary).toMatchObject({ decision: 'PASS', models: ['8580'] })
    expect(typeof report.deterministicHash).toBe('string')
    expect(Array.isArray(report.evidence)).toBe(true)
    expect((report.payload as Record<string, unknown>).action).toBe('compare')
    const reportPayload = report.payload as {
      models: Record<string, Record<string, unknown>>
      comparisons: Array<{ trace: Record<string, unknown> }>
    }
    expect(reportPayload.models['8580']).not.toHaveProperty('events')
    expect(reportPayload.models['8580']?.trace).not.toHaveProperty('events')
    expect(reportPayload.comparisons[0]?.trace).not.toHaveProperty('events')
    expect(JSON.stringify(report.payload)).not.toMatch(/"pcm"\s*:/i)
    const classified = classifyReportManifest(report, `reports/${runId}/report.json`)
    expect(classified.warnings).toEqual([])
    expect(classified.kind).toBe('sid_compare')
    expect(
      deterministicReportHash({ ...report, runId: 'other', createdAt: '2027-01-01T00:00:00.000Z' })
    ).toBe(deterministicReportHash(report))
    expect(
      deterministicReportHash({
        ...report,
        payload: { ...(report.payload as Record<string, unknown>), frames: 99 }
      })
    ).not.toBe(deterministicReportHash(report))
    const artifacts = result.artifacts as {
      report: { path: string; sha256: string; bytes: number }
      wavs: Array<{ model: string; path: string; sha256: string; bytes: number }>
      audioExports: Array<{ model: string; path: string; sha256: string; bytes: number }>
    }
    expect(artifacts.report).toEqual({
      path: reportPath,
      sha256: sha256(reportBytes),
      bytes: reportBytes.length
    })
    const exportedReport = join(h.projectDir, 'out', 'report.json')
    expect(readFileSync(exportedReport)).toEqual(reportBytes)
    const exportedWav = join(h.projectDir, 'out', 'audio', 'candidate-8580.wav')
    expect(readFileSync(exportedWav)).toEqual(readFileSync(artifacts.wavs[0]!.path))
    expect(artifacts.audioExports).toEqual([
      {
        model: '8580',
        path: exportedWav,
        sha256: sha256(readFileSync(exportedWav)),
        bytes: statSync(exportedWav).size
      }
    ])
    expect(result.exportPaths).toEqual([exportedReport, exportedWav])
    if (process.platform !== 'win32') {
      expect(statSync(exportedWav).mode & 0o777).toBe(0o600)
      expect(statSync(join(h.projectDir, 'out', 'audio')).mode & 0o777).toBe(0o700)
    }
    // Existing export target refuses preflight before any capture.
    const before = h.captureTrace.mock.calls.length
    await expect(h.call({ name: 'base', exportPath: 'out/report.json' })).rejects.toThrow(
      /already exists|overwrite/i
    )
    expect(h.captureTrace.mock.calls.length).toBe(before)
    // overwrite:true replaces atomically.
    const overwritten = await h.call({
      name: 'base',
      exportPath: 'out/report.json',
      audioExportDir: 'out/audio',
      overwrite: true
    })
    expect(overwritten.exportPaths).toContain(exportedReport)
    // audioExportDir conflict and path-type/symlink confinement reject pre-spawn.
    const beforeConflict = h.captureTrace.mock.calls.length
    writeFileSync(join(h.projectDir, 'out', 'audio', 'candidate-8580.wav'), 'existing')
    await expect(h.call({ name: 'base', audioExportDir: 'out/audio' })).rejects.toThrow(
      /already exists|overwrite/i
    )
    writeFileSync(join(h.projectDir, 'not-a-dir'), 'file')
    await expect(h.call({ name: 'base', audioExportDir: 'not-a-dir' })).rejects.toThrow(
      /not a directory/i
    )
    const link = join(h.projectDir, 'linked-dir')
    symlinkSync(join(h.projectDir, 'out'), link)
    await expect(h.call({ name: 'base', audioExportDir: 'linked-dir' })).rejects.toThrow(/symlink/i)
    await expect(h.call({ name: 'base', exportPath: '../escape.json' })).rejects.toThrow(
      /traversal|outside|exportPath/i
    )
    expect(h.captureTrace.mock.calls.length).toBe(beforeConflict)
    expect(existsSync(join(h.root, '..', 'escape.json'))).toBe(false)
  })

  test('exportPath without includeReport still writes the cache report bundle and copies it', async () => {
    const h = await makeHarness({ newId: 'export-only' })
    await h.saveBaseline({ name: 'base', includeAudio: false })
    const result = await h.call({
      name: 'base',
      includeAudio: false,
      exportPath: 'out/only.json'
    })
    expect(result.reportPath).toBe(
      join(h.store.root, 'reports', 'sid_compare-20260102T030405Z-export-only', 'report.json')
    )
    expect(existsSync(result.reportPath as string)).toBe(true)
    expect(readFileSync(join(h.projectDir, 'out', 'only.json'))).toEqual(
      readFileSync(result.reportPath as string)
    )
    expect(result.exportPaths).toEqual([join(h.projectDir, 'out', 'only.json')])
    await expect((await makeHarness()).call({ name: 'base', includeAudio: false })).rejects.toThrow(
      /not found/i
    )
  })

  test('deterministic report hash is stable across runIds and changes with payload', async () => {
    const make = async (
      newId: string,
      now: Date
    ): Promise<{ harness: Harness; report: Record<string, unknown> }> => {
      const harness = await makeHarness({ newId, now })
      await harness.saveBaseline({ name: 'base', includeAudio: true })
      const result = await harness.call({ name: 'base', includeReport: true })
      const report = JSON.parse(readFileSync(result.reportPath as string, 'utf8')) as Record<
        string,
        unknown
      >
      return { harness, report }
    }
    const first = await make('run-a', new Date('2026-01-02T03:04:05.000Z'))
    const second = await make('run-b', new Date('2026-02-03T04:05:06.000Z'))
    expect(first.report.runId).not.toBe(second.report.runId)
    expect(first.report.deterministicHash).toBe(second.report.deterministicHash)
    expect(
      deterministicReportHash({
        ...first.report,
        payload: { ...(first.report.payload as Record<string, unknown>), frames: 3 }
      })
    ).not.toBe(deterministicReportHash(first.report))
  })
})

describe('sid_compare model failures, decision matrix, timeout and cancel', () => {
  test('PASS, FAIL and cross-model informational differences follow exact decision matrix', async () => {
    const pass = await makeHarness()
    await pass.saveBaseline({ name: 'base', models: ['6581', '8580'], includeAudio: true })
    const passResult = await pass.call({ name: 'base' })
    expect(passResult).toMatchObject({
      decision: 'PASS',
      ok: true,
      partial: false,
      status: 'completed'
    })
    const comparisons = passResult.comparisons as Array<Record<string, unknown>>
    expect(comparisons.filter((entry) => entry.kind === 'cross-model')).toHaveLength(1)
    const cross = comparisons.find((entry) => entry.kind === 'cross-model')!
    expect(cross).toMatchObject({
      informational: true,
      ok: null,
      model: null,
      from: '6581',
      to: '8580'
    })
    expect((cross.audio as Record<string, unknown>).included).toBe(true)

    const fail = await makeHarness()
    await fail.saveBaseline({ name: 'base', includeAudio: false })
    const failed = await fail.call({ name: 'base', includeAudio: false })
    expect(failed.decision).toBe('PASS')
    // Change candidate value on a same-model comparison.
    fail.captureTrace.mockImplementation(async (input: SidCaptureInput) =>
      makeCapture(input.model, [writeEvent(1, '$d404', 0x12, 0), writeEvent(2, '$d404', 0x10, 1)], {
        traceMode: input.traceMode,
        frames: input.frames
      })
    )
    const mismatch = await fail.call({ name: 'base', includeAudio: false })
    expect(mismatch).toMatchObject({
      decision: 'FAIL',
      ok: false,
      status: 'completed',
      partial: false
    })
    expect((mismatch.totals as Record<string, number>).mismatches).toBeGreaterThan(0)
  })

  test('per-model runtime failure and timeout continue remaining models and produce INCONCLUSIVE partial', async () => {
    const h = await makeHarness()
    await h.saveBaseline({ name: 'base', models: ['6581', '8580'], includeAudio: false })
    h.captureTrace.mockImplementation(async (input: SidCaptureInput) => {
      if (input.model === '6581') {
        return makeCapture('6581', [], {
          traceMode: input.traceMode,
          frames: input.frames,
          complete: false,
          error: { code: 'failed', message: 'runtime boom' }
        })
      }
      return makeCapture('8580', eventsFor(input.traceMode, input.frames), {
        traceMode: input.traceMode,
        frames: input.frames
      })
    })
    const result = await h.call({ name: 'base', includeAudio: false })
    expect(result).toMatchObject({
      decision: 'INCONCLUSIVE',
      ok: false,
      partial: true,
      status: 'completed'
    })
    expect(h.captureTrace.mock.calls.map((call) => (call[0] as SidCaptureInput).model)).toEqual([
      '6581',
      '8580'
    ])
    const models = result.models as Record<string, Record<string, unknown>>
    expect(models['6581']).toMatchObject({
      status: 'failed',
      ok: false,
      error: { code: 'failed', message: 'runtime boom' }
    })
    expect(models['8580']).toMatchObject({ status: 'completed', ok: true, error: null })

    const timeoutHarness = await makeHarness()
    await timeoutHarness.saveBaseline({
      name: 'base',
      models: ['6581', '8580'],
      includeAudio: false
    })
    timeoutHarness.captureTrace.mockImplementation(async (input: SidCaptureInput) => {
      if (input.model === '6581') {
        return makeCapture('6581', [], {
          traceMode: input.traceMode,
          frames: input.frames,
          complete: false,
          error: { code: 'timeout', message: 'timed out' }
        })
      }
      return makeCapture('8580', eventsFor(input.traceMode, input.frames), {
        traceMode: input.traceMode,
        frames: input.frames
      })
    })
    const timedOut = await timeoutHarness.call({ name: 'base', includeAudio: false })
    expect(timedOut).toMatchObject({
      decision: 'INCONCLUSIVE',
      ok: false,
      partial: true,
      status: 'completed'
    })
    expect((timedOut.models as Record<string, Record<string, unknown>>)['6581']?.status).toBe(
      'timeout'
    )
    expect(timeoutHarness.captureTrace).toHaveBeenCalledTimes(2)
  })

  test('overall cancellation and timeout stop remaining models, write partial report and clean WAVs', async () => {
    const h = await makeHarness({ newId: 'cancel-run' })
    await h.saveBaseline({ name: 'base', models: ['6581', '8580'], includeAudio: false })
    h.captureTrace.mockImplementation(async (input: SidCaptureInput) => {
      if (input.model === '6581') {
        return makeCapture('6581', eventsFor(input.traceMode, input.frames), {
          traceMode: input.traceMode,
          frames: input.frames
        })
      }
      return makeCapture('8580', [], {
        traceMode: input.traceMode,
        frames: input.frames,
        complete: false,
        error: { code: 'cancelled', message: 'cancelled by user' }
      })
    })
    const cancelled = await h.call({ name: 'base', includeAudio: false, includeReport: true })
    expect(cancelled).toMatchObject({
      decision: 'INCONCLUSIVE',
      ok: false,
      partial: true,
      status: 'cancelled',
      reportPath: join(
        h.store.root,
        'reports',
        'sid_compare-20260102T030405Z-cancel-run',
        'report.json'
      )
    })
    expect(h.captureTrace).toHaveBeenCalledTimes(2)
    expect((cancelled.models as Record<string, Record<string, unknown>>)['8580']?.status).toBe(
      'cancelled'
    )
    const report = JSON.parse(readFileSync(cancelled.reportPath as string, 'utf8')) as Record<
      string,
      unknown
    >
    expect(report.status).toBe('cancelled')
    expect(report.ok).toBe(false)
    expect(report.payload).toMatchObject({ status: 'cancelled', partial: true })

    const timeoutHarness = await makeHarness({ newId: 'timeout-run' })
    await timeoutHarness.saveBaseline({
      name: 'base',
      models: ['6581', '8580'],
      includeAudio: false
    })
    timeoutHarness.captureTrace.mockImplementation(async (input: SidCaptureInput) => {
      if (input.model === '6581') {
        return makeCapture('6581', eventsFor(input.traceMode, input.frames), {
          traceMode: input.traceMode,
          frames: input.frames
        })
      }
      throw new RunAbortedError('timeout', 'sid_compare')
    })
    const timedOut = await timeoutHarness.call({
      name: 'base',
      includeAudio: false,
      includeReport: true
    })
    expect(timedOut).toMatchObject({
      status: 'timeout',
      partial: true,
      ok: false,
      decision: 'INCONCLUSIVE'
    })
    expect(timeoutHarness.captureTrace).toHaveBeenCalledTimes(2)
    const timeoutModels = timedOut.models as Record<string, Record<string, unknown>>
    expect(timeoutModels['6581']?.status).toBe('completed')
    expect(timeoutModels['8580']?.status).toBe('timeout')
    expect(
      (JSON.parse(readFileSync(timedOut.reportPath as string, 'utf8')) as Record<string, unknown>)
        .status
    ).toBe('timeout')
    const timeoutController = new AbortController()
    timeoutController.abort(new RunAbortedError('timeout'))
    const timeout2 = await makeHarness({
      newId: 'overall-timeout',
      signal: timeoutController.signal
    })
    await timeout2.saveBaseline({ name: 'base', includeAudio: false })
    const overallTimeout = await timeout2.call({
      name: 'base',
      includeAudio: false,
      includeReport: true
    })
    expect(overallTimeout).toMatchObject({
      status: 'timeout',
      partial: true,
      ok: false,
      decision: 'INCONCLUSIVE'
    })
    expect(timeout2.captureTrace).not.toHaveBeenCalled()
    const timeoutReport = JSON.parse(
      readFileSync(overallTimeout.reportPath as string, 'utf8')
    ) as Record<string, unknown>
    expect(timeoutReport.status).toBe('timeout')
  })

  test('audio capture failure makes that model failed/incomplete without aborting other models', async () => {
    const h = await makeHarness()
    await h.saveBaseline({ name: 'base', models: ['6581', '8580'], includeAudio: true })
    let calls = 0
    h.recordAudio.mockImplementation(async (_deps: AudioDeps, options: SidPrgAudioOptions) => {
      calls += 1
      if (options.sidModel === '6581') throw new Error('audio device failed')
      const bytes = audioBytesFor(options.sidModel, options.frames, h.videoStandard)
      const path = h.store.resolveWrite('audio', `candidate-${options.sidModel}.wav`, false)
      writeFileSync(path, bytes)
      return audioRecordResult(path, bytes, options.frames, h.videoStandard)
    })
    const result = await h.call({ name: 'base' })
    expect(calls).toBe(2)
    expect(result).toMatchObject({
      decision: 'INCONCLUSIVE',
      ok: false,
      partial: true,
      status: 'completed'
    })
    const models = result.models as Record<string, Record<string, unknown>>
    expect(models['6581']?.audio).toBeNull()
    expect(models['6581']).toMatchObject({
      status: 'failed',
      ok: false,
      error: { code: 'failed' }
    })
    expect(models['8580']?.audio).not.toBeNull()
  })
})

describe('sid_compare baseline inheritance, source, version and sampling context', () => {
  test('compare inherits omitted baseline sampling fields and rejects mismatches pre-spawn', async () => {
    const h = await makeHarness()
    await h.saveBaseline({
      name: 'samples',
      traceMode: 'samples',
      sampleMode: 'line',
      sampleEvery: 16,
      voices: 1,
      detectInterruptions: false,
      maxEvents: 100,
      includeAudio: false
    })
    const inherited = await h.call({
      name: 'samples',
      traceMode: 'samples',
      includeAudio: false
    })
    expect(inherited.decision).toBe('PASS')
    expect(h.captureTrace).toHaveBeenCalledWith(
      expect.objectContaining({
        traceMode: 'samples',
        sampleMode: 'line',
        sampleEvery: 16,
        voices: 1,
        detectInterruptions: false,
        maxEvents: 100
      })
    )
    const before = h.captureTrace.mock.calls.length
    for (const [field, value] of [
      ['sampleMode', 'frame'],
      ['sampleEvery', 8],
      ['voices', 2],
      ['maxEvents', 200],
      ['detectInterruptions', true]
    ] as const) {
      await expect(
        h.call({ name: 'samples', traceMode: 'samples', includeAudio: false, [field]: value })
      ).rejects.toThrow(new RegExp(field))
    }
    await expect(
      h.call({ name: 'samples', traceMode: 'writes', includeAudio: false })
    ).rejects.toThrow(/traceMode/)
    await expect(
      h.call({ name: 'samples', traceMode: 'samples', includeAudio: false, frames: 10 })
    ).rejects.toThrow(/frames/)
    expect(h.captureTrace.mock.calls.length).toBe(before)
  })

  test('line-mode sampling validates against the resolved PAL/NTSC context', async () => {
    const pal = await makeHarness({ videoStandard: 'PAL' })
    await expect(
      pal.call({
        action: 'save_baseline',
        name: 'line-pal',
        frames: 2,
        traceMode: 'samples',
        sampleMode: 'line',
        sampleEvery: 312,
        includeAudio: false
      })
    ).rejects.toThrow(/sampleEvery/i)
    expect(pal.captureTrace).not.toHaveBeenCalled()
    const palOk = await pal.call({
      action: 'save_baseline',
      name: 'line-pal',
      frames: 2,
      traceMode: 'samples',
      sampleMode: 'line',
      sampleEvery: 311,
      includeAudio: false
    })
    expect(palOk).toMatchObject({ ok: true, action: 'save_baseline' })

    const ntsc = await makeHarness({ videoStandard: 'NTSC' })
    const ntscOk = await ntsc.call({
      action: 'save_baseline',
      name: 'line-ntsc',
      frames: 2,
      traceMode: 'samples',
      sampleMode: 'line',
      sampleEvery: 262,
      includeAudio: false
    })
    expect(ntscOk).toMatchObject({ ok: true, action: 'save_baseline' })
    await expect(
      ntsc.call({
        action: 'save_baseline',
        name: 'line-ntsc-bad',
        frames: 2,
        traceMode: 'samples',
        sampleMode: 'line',
        sampleEvery: 263,
        includeAudio: false
      })
    ).rejects.toThrow(/sampleEvery/i)
    expect(ntsc.captureTrace).toHaveBeenCalledTimes(1)

    const mismatch = await makeHarness({ videoStandard: 'PAL' })
    await mismatch.saveBaseline({ name: 'ntsc-base', includeAudio: false })
    // Baseline saved PAL; session PAL matches; mutate to prove mismatch preflight below.
    const manifestPath = join(mismatch.store.root, 'benchmarks', 'sid-ntsc-base.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
    manifest.videoStandard = 'NTSC'
    manifest.models = {
      '8580': {
        ...(manifest.models as Record<string, Record<string, unknown>>)['8580'],
        sampleMode: null
      }
    }
    // Invalid manifest mismatch should throw pre-spawn rather than spawn.
    writeFileSync(manifestPath, JSON.stringify(manifest))
    await expect(mismatch.call({ name: 'ntsc-base', includeAudio: false })).rejects.toThrow()
    expect(mismatch.captureTrace).not.toHaveBeenCalled()
  })

  test('version policy warns on missing/mismatched with allow and rejects mismatch pre-spawn', async () => {
    const missing = await makeHarness()
    await missing.saveBaseline({ name: 'noversion', includeAudio: false, viceVersion: '' })
    const warned = await missing.call({ name: 'noversion', includeAudio: false })
    expect(warned.warnings).toEqual(
      expect.arrayContaining([expect.stringMatching(/viceVersion|version/i)])
    )
    expect((warned.baseline as Record<string, unknown>).viceVersion).toBeNull()

    const mismatch = await makeHarness({ viceVersion: '3.10' })
    await mismatch.saveBaseline({ name: 'old', includeAudio: false, viceVersion: '3.9' })
    await expect(mismatch.call({ name: 'old', includeAudio: false })).rejects.toThrow(
      /viceVersion|version/i
    )
    expect(mismatch.captureTrace).not.toHaveBeenCalled()
    const allowed = await mismatch.call({
      name: 'old',
      includeAudio: false,
      allowViceVersionMismatch: true
    })
    expect(allowed.decision).toBe('PASS')
    expect(allowed.warnings).toEqual(
      expect.arrayContaining([expect.stringMatching(/viceVersion|version/i)])
    )
  })

  test('source resolution, build differences, tolerances/rules inheritance and model subset', async () => {
    const h = await makeHarness()
    await h.saveBaseline({
      name: 'base',
      models: ['6581', '8580'],
      includeAudio: false,
      tolerances: { ...DEFAULT_SID_COMPARE_TOLERANCES, timingFrames: 5 },
      rules: { ...DEFAULT_SID_COMPARE_RULES, requireRegisterTimingExact: false }
    })
    const omitted = await h.call({
      name: 'base',
      includeAudio: false,
      models: ['6581']
    })
    expect(omitted.decision).toBe('PASS')
    expect((omitted.models as Record<string, unknown>)['6581']).toBeDefined()
    expect((omitted.models as Record<string, unknown>)['8580']).toBeUndefined()
    await expect(
      h.call({ name: 'base', includeAudio: false, models: ['8580-digiboost'] })
    ).rejects.toThrow(/8580-digiboost/)
    expect(h.captureTrace).toHaveBeenCalledTimes(1)

    // build_id source resolves a verified stored build; running requires live identity.
    await expect(h.call({ name: 'base', includeAudio: false, source: 'running' })).rejects.toThrow(
      /running|live/i
    )
    const buildIdResult = await h.call({
      name: 'base',
      includeAudio: false,
      source: 'build_id',
      buildId: h.identity.buildId
    })
    expect(buildIdResult).toMatchObject({
      source: 'build_id',
      candidate: { buildId: h.identity.buildId, source: 'build_id' }
    })

    // Candidate build differences are normal regressions reported, not preflight rejects.
    const h2 = await makeHarness()
    await h2.saveBaseline({ name: 'base', includeAudio: false })
    const identityB = computeBuildIdentity({
      projectDir: h2.projectDir,
      entryFile: 'main.asm',
      machine: 'c64',
      toolchain: '64tass',
      prg: PRG_B,
      labels: LABELS,
      entryAddress: MAIN,
      createdAt: '2026-01-03T00:00:00.000Z',
      serverVersion: '4.0.0'
    })
    const storedB = await storeBuild(h2.store, identityB, PRG_B, LABELS)
    const lastBuildB: BuildResult = {
      ok: true,
      problems: [],
      artifacts: { prg: storedB.prgPath, labels: LABELS, build: identityB }
    }
    const ctxB: McpToolContext = {
      ...h2.context,
      session: {
        ...(h2.context.session as unknown as Record<string, unknown>),
        lastBuild: lastBuildB
      } as unknown as McpSession
    }
    const diffBuild = await h2.call({ name: 'base', includeAudio: false }, ctxB)
    expect(diffBuild).toMatchObject({
      decision: 'PASS',
      build: identityB,
      candidate: { buildId: identityB.buildId, build: identityB, source: 'last_build' }
    })
    expect((diffBuild.baseline as Record<string, unknown>).build).toEqual(h2.identity)
  })

  test('missing/corrupt baseline and conflicting tolerance rules throw pre-spawn', async () => {
    const h = await makeHarness()
    await expect(h.call({ name: 'missing', includeAudio: false })).rejects.toThrow(/not found/i)
    await h.saveBaseline({ name: 'base', includeAudio: false })
    const tracePath = join(h.store.root, 'benchmarks', 'sid-base', '8580', 'trace.json')
    writeFileSync(tracePath, '{"tampered":true}')
    await expect(h.call({ name: 'base', includeAudio: false })).rejects.toThrow(/hash|size|trace/i)
    expect(h.captureTrace).not.toHaveBeenCalled()
    await h.saveBaseline({ name: 'exact', includeAudio: false })
    await expect(
      h.call({
        name: 'exact',
        includeAudio: false,
        tolerances: { timingFrames: 1 }
      })
    ).rejects.toThrow(/requireRegisterTimingExact|timing/i)
    expect(h.captureTrace).not.toHaveBeenCalled()
  })
})

describe('sid_compare save/list/delete action responses', () => {
  test('save_baseline response/layout/force and list/delete exact shapes', async () => {
    const h = await makeHarness()
    const saved = await h.call({
      action: 'save_baseline',
      name: 'life',
      models: ['8580'],
      frames: 2,
      includeAudio: true
    })
    expect(Object.keys(saved).sort()).toEqual(
      [
        'action',
        'baseline',
        'build',
        'frames',
        'models',
        'name',
        'ok',
        'sampling',
        'warnings'
      ].sort()
    )
    expect(saved).toMatchObject({
      action: 'save_baseline',
      ok: true,
      name: 'life',
      models: ['8580'],
      frames: 2,
      sampling: {
        sampleMode: null,
        sampleEvery: null,
        voices: null,
        detectInterruptions: true,
        maxEvents: null
      }
    })
    expect(existsSync(join(h.store.root, 'benchmarks', 'sid-life.json'))).toBe(true)
    expect(existsSync(join(h.store.root, 'benchmarks', 'sid-life', 'prg.bin'))).toBe(true)
    expect(existsSync(join(h.store.root, 'benchmarks', 'sid-life', '8580', 'trace.json'))).toBe(
      true
    )
    expect(existsSync(join(h.store.root, 'benchmarks', 'sid-life', '8580', 'audio.wav'))).toBe(true)
    const callsBefore = h.captureTrace.mock.calls.length
    await expect(
      h.call({ action: 'save_baseline', name: 'life', models: ['8580'], frames: 2 })
    ).rejects.toThrow(/already exists|force/i)
    expect(h.captureTrace.mock.calls.length).toBe(callsBefore)
    const replaced = await h.call({
      action: 'save_baseline',
      name: 'life',
      models: ['8580'],
      frames: 2,
      includeAudio: false,
      force: true
    })
    expect(replaced).toMatchObject({ ok: true, name: 'life' })

    const listed = await h.call({ action: 'list' })
    expect(Object.keys(listed).sort()).toEqual(['action', 'baselines', 'ok', 'warnings'])
    const baselines = listed.baselines as Array<Record<string, unknown>>
    expect(baselines.map((entry) => entry.name)).toEqual(['life'])
    expect(baselines[0]).toMatchObject({
      name: 'life',
      models: ['8580'],
      frames: 2,
      traceMode: 'writes',
      sampling: {
        sampleMode: null,
        sampleEvery: null,
        voices: null,
        detectInterruptions: true,
        maxEvents: null
      },
      artifactPaths: {
        manifest: 'benchmarks/sid-life.json',
        prg: 'benchmarks/sid-life/prg.bin',
        traces: { '8580': 'benchmarks/sid-life/8580/trace.json' },
        audio: { '8580': null }
      }
    })
    expect(await h.call({ action: 'list', name: 'none' })).toMatchObject({
      baselines: [],
      warnings: []
    })

    const removed = await h.call({ action: 'delete', name: 'life' })
    expect(Object.keys(removed).sort()).toEqual(['action', 'name', 'ok', 'removed', 'warnings'])
    expect(removed).toMatchObject({ action: 'delete', ok: true, name: 'life', warnings: [] })
    expect((removed.removed as Array<{ path: string }>).map((entry) => entry.path)).toEqual(
      expect.arrayContaining([
        'benchmarks/sid-life.json',
        'benchmarks/sid-life/prg.bin',
        'benchmarks/sid-life/8580/trace.json'
      ])
    )
    expect(existsSync(join(h.store.root, 'benchmarks', 'sid-life.json'))).toBe(false)
    expect(existsSync(join(h.store.root, 'benchmarks', 'sid-life'))).toBe(false)
    await expect(h.call({ action: 'delete', name: 'life' })).rejects.toThrow(/not found/i)
  })
})

describe('sid_compare fix-round regressions', () => {
  test('compare omitted rules defers exact-timing tolerance check to inherited baseline rules', async () => {
    const h = await makeHarness()
    await h.saveBaseline({
      name: 'loose',
      includeAudio: false,
      tolerances: { timingFrames: 5 },
      rules: { requireRegisterTimingExact: false }
    })
    expect(() =>
      h.tool.parse({ name: 'loose', includeAudio: false, tolerances: { timingFrames: 1 } })
    ).not.toThrow()
    const inherited = await h.call({
      name: 'loose',
      includeAudio: false,
      tolerances: { timingFrames: 1 }
    })
    expect(inherited).toMatchObject({ decision: 'PASS', ok: true, status: 'completed' })

    await h.saveBaseline({ name: 'strict', includeAudio: false })
    const before = h.captureTrace.mock.calls.length
    await expect(
      h.call({ name: 'strict', includeAudio: false, tolerances: { timingFrames: 1 } })
    ).rejects.toThrow(/requireRegisterTimingExact|timing/i)
    expect(h.captureTrace.mock.calls.length).toBe(before)
    expect(() =>
      h.tool.parse({
        action: 'save_baseline',
        name: 'strict-save',
        includeAudio: false,
        tolerances: { timingFrames: 1 }
      })
    ).toThrow(/requireRegisterTimingExact|timing/i)
  })

  test('JSON schema voices uses oneOf and rules/tolerances are typed objects', () => {
    const tool = sidCompareTool()
    const parameters = tool.parameters as {
      properties: Record<string, Record<string, unknown>>
    }
    const voices = parameters.properties.voices!
    expect(voices).toMatchObject({
      oneOf: [{ type: 'integer', enum: [1, 2, 3] }, { const: 'all' }]
    })
    expect(voices).not.toHaveProperty('type')
    expect(parameters.properties.rules).toMatchObject({ type: 'object' })
    expect(parameters.properties.tolerances).toMatchObject({ type: 'object' })
    for (const value of [1, 2, 3, 'all'] as const) {
      expect(() =>
        tool.parse({
          action: 'save_baseline',
          name: 'voices',
          traceMode: 'samples',
          voices: value
        })
      ).not.toThrow()
    }
    expect(() => tool.parse({ name: 'demo', rules: 5 })).toThrow(/rules|object|expected/i)
  })

  test('combined exportPath/audioExportDir conflicts reject before spawn or report changes', async () => {
    const h = await makeHarness()
    await h.saveBaseline({ name: 'base', includeAudio: true })
    const before = h.captureTrace.mock.calls.length
    for (const [exportPath, audioExportDir] of [
      ['out/x.json', 'out/x.json'],
      ['out/x.json', 'out/x.json/audio']
    ] as const) {
      await expect(h.call({ name: 'base', exportPath, audioExportDir })).rejects.toThrow(
        /conflict|directory|duplicate/i
      )
    }
    expect(h.captureTrace.mock.calls.length).toBe(before)
    expect(h.recordAudio).not.toHaveBeenCalled()
    expect(existsSync(join(h.store.root, 'reports'))).toBe(false)
    expect(existsSync(join(h.projectDir, 'out'))).toBe(false)
  })

  test('overall cancellation with includeAudio true skips remaining models and cleans temp artifacts', async () => {
    const h = await makeHarness({ newId: 'cancel-audio-3' })
    await h.saveBaseline({
      name: 'base',
      models: ['6581', '8580', '8580-digiboost'],
      includeAudio: true
    })
    h.captureTrace.mockImplementation(async (input: SidCaptureInput) => {
      if (input.model === '6581') {
        return makeCapture('6581', eventsFor(input.traceMode, input.frames), {
          traceMode: input.traceMode,
          frames: input.frames
        })
      }
      if (input.model === '8580') {
        return makeCapture('8580', [], {
          traceMode: input.traceMode,
          frames: input.frames,
          complete: false,
          error: { code: 'cancelled', message: 'cancelled by user' }
        })
      }
      throw new Error('8580-digiboost should not be captured after cancellation')
    })
    const result = await h.call({ name: 'base', includeAudio: true, includeReport: true })
    expect(result).toMatchObject({
      status: 'cancelled',
      partial: true,
      ok: false,
      decision: 'INCONCLUSIVE'
    })
    expect(h.captureTrace).toHaveBeenCalledTimes(2)
    expect(h.captureTrace.mock.calls.map((call) => (call[0] as SidCaptureInput).model)).toEqual([
      '6581',
      '8580'
    ])
    expect(h.recordAudio).toHaveBeenCalledTimes(1)
    const models = result.models as Record<string, Record<string, unknown>>
    expect(models['6581']?.status).toBe('completed')
    expect(models['8580']?.status).toBe('cancelled')
    expect(models['8580-digiboost']?.status).toBe('cancelled')
    const artifacts = result.artifacts as {
      report: { path: string; sha256: string; bytes: number }
      wavs: Array<{ model: string; path: string; sha256: string; bytes: number }>
      audioExports: unknown[]
    }
    expect(artifacts.wavs).toHaveLength(1)
    expect(existsSync(artifacts.wavs[0]!.path)).toBe(true)
    expect(existsSync(artifacts.report.path)).toBe(true)
    const report = JSON.parse(readFileSync(artifacts.report.path, 'utf8')) as Record<
      string,
      unknown
    >
    expect(report).toMatchObject({ status: 'cancelled', ok: false })
    for (const directory of ['audio', 'reports', 'benchmarks']) {
      const path = join(h.store.root, directory)
      if (!existsSync(path)) continue
      expect(
        readdirSync(path).filter(
          (name) => name.includes('.tmp-') || name.includes('.bak-') || name.includes('.del-')
        )
      ).toEqual([])
    }
  })

  test('post-capture export failure cleans cache report and candidate WAVs', async () => {
    const h = await makeHarness({ newId: 'export-fail' })
    await h.saveBaseline({ name: 'base', includeAudio: true })
    h.captureTrace.mockImplementation(async (input: SidCaptureInput) => {
      const blocked = join(h.projectDir, 'out')
      if (!existsSync(blocked)) writeFileSync(blocked, 'blocked')
      return makeCapture(input.model, eventsFor(input.traceMode, input.frames), {
        traceMode: input.traceMode,
        frames: input.frames
      })
    })
    await expect(
      h.call({
        name: 'base',
        includeAudio: true,
        includeReport: true,
        exportPath: 'out/report.json'
      })
    ).rejects.toThrow(/export|directory/i)
    expect(h.captureTrace).toHaveBeenCalled()
    expect(h.recordAudio).toHaveBeenCalled()
    const runDir = join(h.store.root, 'reports', 'sid_compare-20260102T030405Z-export-fail')
    expect(existsSync(runDir)).toBe(false)
    const audioDir = join(h.store.root, 'audio')
    if (existsSync(audioDir)) {
      expect(
        readdirSync(audioDir).filter(
          (name) => name.startsWith('candidate-') || name.includes('.tmp-')
        )
      ).toEqual([])
    }
    expect(readFileSync(join(h.projectDir, 'out'), 'utf8')).toBe('blocked')
  })

  test('compact report cap truncates payload with shared truncation metadata', async () => {
    const h = await makeHarness({
      newId: 'compact-run',
      toolDeps: { compactCapBytes: 16000 }
    })
    await h.saveBaseline({ name: 'base', includeAudio: true })
    const result = await h.call({ name: 'base', includeAudio: true, includeReport: true })
    const reportPath = result.reportPath as string
    const bytes = readFileSync(reportPath)
    expect(bytes.length).toBeLessThanOrEqual(16000)
    const report = JSON.parse(bytes.toString('utf8')) as Record<string, unknown>
    expect(report.truncated).toBe(true)
    expect(report.truncation).toMatchObject({ capBytes: 16000 })
    expect((report.truncation as { arrays: unknown[] }).arrays.length).toBeGreaterThan(0)
    expect(report.warnings).toEqual(
      expect.arrayContaining([expect.stringMatching(/compact cap|truncated/i)])
    )
    expect(report.payload).toMatchObject({ action: 'compare', decision: 'PASS' })
    expect(typeof report.deterministicHash).toBe('string')
    expect(classifyReportManifest(report, `reports/compact-run/report.json`).kind).toBe(
      'sid_compare'
    )
  })
})
