// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { ToolPermission } from '../../shared/ai'
import type { BuildIdentity, BuildResult, MachineId } from '../../shared/types'
import type { ArtifactStore } from './artifacts'
import {
  recordSidAudioFromPrg,
  validateWav,
  type AudioDeps,
  type AudioRecordResult,
  type SidPrgAudioOptions
} from './audio'
import { readBuildManifest, validateBuildIdentityObject, verifyBuildArtifact } from './buildStore'
import {
  abortCause,
  createWallDeadline,
  isRunAbortedError,
  raceAbort,
  runBoundedCleanup,
  throwIfAborted,
  type WallDeadline
} from './cancellation'
import { deleteOwnedCheckpoint, type InternalCheckpointOwner } from './checkpoints'
import { ViceClient, type CheckpointOptions, type ViceRegisterMap } from './client'
import { rasterCondition } from './conditions'
import { decodeSidModelResource } from './cpuFlags'
import { findViceBinary } from './discovery'
import { frameBoundaryFor, machineProfile, type VideoStandard } from './machineProfiles'
import { artifactTempName } from './projectExport'
import {
  aggregateSidSamples,
  selectedSidVoices,
  sidAnalyzerSampleLines,
  sidSampledEvents,
  type SidAnalyzerAggregateResult,
  type SidRegisterSample
} from './sidAnalyzer'
import { ViceSession, type StopInfo, type ViceSessionStartOptions } from './session'
import { spawnVice as spawnViceProcess, type SpawnViceOptions, type SpawnViceResult } from './spawn'
import { decodeSidState } from './state/sid'

export const SID_COMPARE_MODELS = ['6581', '8580', '8580-digiboost'] as const
export type SidCompareModel = (typeof SID_COMPARE_MODELS)[number]
export type SidCompareAction = 'compare' | 'save_baseline' | 'list' | 'delete'
export type SidTraceMode = 'writes' | 'samples'
export type SidSampleMode = 'frame' | 'line'
export type SidVoiceSelection = 1 | 2 | 3 | 'all'
export type SidCompareSource = 'last_build' | 'running' | 'build_id'
export type SidCompareDecision = 'PASS' | 'FAIL' | 'INCONCLUSIVE'
export type SidCompareModelStatus = 'completed' | 'failed' | 'timeout' | 'cancelled'

const MACHINES: ReadonlySet<string> = new Set(['c64', 'c128', 'vic20', 'pet', 'plus4'])
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/
const SHA256_PATTERN = /^[0-9a-f]{64}$/
const BUILD_ID_PATTERN = /^[0-9a-f]{64}$/
const MAX_MISMATCHES = 100
const MAX_FRAMES = 1800
const MAX_WRITE_EVENTS = 50000
const MIN_TIMEOUT_MS = 1000
const MAX_TIMEOUT_MS = 300000
const CLEANUP_GRACE_MS = 10000
const SID_REGISTER_START = 0xd400
const SID_REGISTER_END = 0xd418
const SID_REGISTER_COUNT = 0x19
const SID_TRACE_REGISTER_PATTERN = /^\$d4(?:0[0-9a-f]|1[0-8])$/

export const DEFAULT_SID_COMPARE_TOLERANCES: SidCompareTolerances = Object.freeze({
  timingFrames: 0,
  timingLines: 0,
  timingCycles: 0,
  frequencyRegister: 0,
  pulseRegister: 0,
  volumeSteps: 0,
  adsrIndexes: 0,
  cutoffRegister: 0,
  audioDurationSeconds: 0.05,
  audioRmsDb: 1,
  audioPeakDb: 1
})

export const DEFAULT_SID_COMPARE_RULES: SidCompareRules = Object.freeze({
  noCombinedWaveforms: true,
  forbidFilter: false,
  requireRegisterTimingExact: true
})

const TOLERANCE_BOUNDS: Record<keyof SidCompareTolerances, [number, number]> = {
  timingFrames: [0, 1800],
  timingLines: [0, 312],
  timingCycles: [0, 65535],
  frequencyRegister: [0, 4095],
  pulseRegister: [0, 4095],
  volumeSteps: [0, 15],
  adsrIndexes: [0, 15],
  cutoffRegister: [0, 2047],
  audioDurationSeconds: [0, 5],
  audioRmsDb: [0, 60],
  audioPeakDb: [0, 60]
}
const TOLERANCE_KEYS = Object.keys(TOLERANCE_BOUNDS) as Array<keyof SidCompareTolerances>
const RULE_KEYS = ['noCombinedWaveforms', 'forbidFilter', 'requireRegisterTimingExact'] as const
const REQUEST_FIELDS = [
  'action',
  'name',
  'baseline',
  'source',
  'buildId',
  'models',
  'frames',
  'traceMode',
  'sampleMode',
  'sampleEvery',
  'voices',
  'detectInterruptions',
  'maxEvents',
  'maxWriteEvents',
  'includeAudio',
  'timeoutMs',
  'includeReport',
  'exportPath',
  'audioExportDir',
  'overwrite',
  'force',
  'tolerances',
  'rules',
  'allowViceVersionMismatch'
] as const
const LIST_DELETE_REJECT_FIELDS = [
  'source',
  'buildId',
  'models',
  'frames',
  'traceMode',
  'sampleMode',
  'sampleEvery',
  'voices',
  'detectInterruptions',
  'maxEvents',
  'maxWriteEvents',
  'timeoutMs',
  'tolerances',
  'rules',
  'force',
  'exportPath',
  'audioExportDir',
  'overwrite',
  'allowViceVersionMismatch'
] as const

export interface SidCompareTolerances {
  timingFrames: number
  timingLines: number
  timingCycles: number
  frequencyRegister: number
  pulseRegister: number
  volumeSteps: number
  adsrIndexes: number
  cutoffRegister: number
  audioDurationSeconds: number
  audioRmsDb: number
  audioPeakDb: number
}

export interface SidCompareRules {
  noCombinedWaveforms: boolean
  forbidFilter: boolean
  requireRegisterTimingExact: boolean
}

export interface SidCompareManifest {
  schemaVersion: 1
  kind: 'sid_compare_baseline'
  name: string
  createdAt: string
  serverVersion: string
  build: BuildIdentity
  pinnedPrg: {
    path: string
    sha256: string
    bytes: number
    loadAddress: number
    runAddress: number
  }
  viceVersion: string
  machine: MachineId
  videoStandard: 'PAL' | 'NTSC'
  models: Record<
    string,
    {
      sidModelRaw: number
      sidEngine: number
      resid: Record<string, unknown> | null
      traceMode: SidTraceMode
      sampleMode: SidSampleMode | null
      sampleEvery: number | null
      voices: SidVoiceSelection | null
      detectInterruptions: boolean
      maxEvents: number | null
      frames: number
      trace: {
        path: string
        sha256: string
        bytes: number
        eventCount: number
        complete: boolean
      }
      audio: {
        path: string
        sha256: string
        bytes: number
        seconds: number
        nominalSeconds: number
        sampleRate: number
        channels: number
        bits: number
        sampleFrames: number
        peak: number
        rms: number
      } | null
    }
  >
  tolerances: SidCompareTolerances
  rules: SidCompareRules
  frames: number
  traceMode: SidTraceMode
}

export interface NormalizedSidCompareRequest {
  action: SidCompareAction
  name?: string
  baseline?: string
  source?: 'last_build' | 'running' | 'build_id'
  buildId?: string
  models: SidCompareModel[]
  frames: number
  traceMode: SidTraceMode
  sampleMode: SidSampleMode | null
  sampleEvery: number | null
  voices: SidVoiceSelection | null
  detectInterruptions: boolean
  maxEvents: number | null
  maxWriteEvents: number
  includeAudio: boolean
  timeoutMs: number
  includeReport: boolean
  exportPath?: string
  audioExportDir?: string
  overwrite: boolean
  force: boolean
  tolerances: SidCompareTolerances
  rules: SidCompareRules
  allowViceVersionMismatch: boolean
}

export interface SidWriteEvent {
  seq: number
  frame: number
  line: number
  cycle: number
  pc: number
  register: string
  value: number
}

export interface SidSampleTraceEvent {
  seq: number
  observedAtSample: true
  missedWritesPossible: true
  frame: number
  line: number
  cycle: number
  register: string
  value: number
  voice: number | null
  eventKind: string
}

export interface SidRisks {
  combinedWaveforms: Array<{
    frame: number | null
    line: number | null
    cycle: number | null
    voice: number
    control: number
  }>
  filter: {
    active: boolean
    mode: string | null
    routing: number | null
    cutoffCodes: number[]
  }
  ringSync: Array<{
    frame: number | null
    line: number | null
    cycle: number | null
    voice: number
    control: number
  }>
  testBit: Array<{
    frame: number | null
    line: number | null
    cycle: number | null
    voice: number
    control: number
  }>
  pulseExtremes: Array<{
    frame: number | null
    line: number | null
    cycle: number | null
    voice: number
    pulseWidth: number
  }>
  voiceOwnership: {
    inferred: true
    transitions: Array<{
      voice: number
      frame: number | null
      line: number | null
      cycle: number | null
      from: string | null
      to: string | null
    }>
    possibleFifoRisks: Array<{
      voice: number
      frame: number | null
      line: number | null
      cycle: number | null
      detail: string
    }>
  }
}

export interface SidAudioWindowMetrics {
  frame: number
  rms: number
  peak: number
  rmsDbfs: number
  peakDbfs: number
}

export interface SidAudioMetrics {
  included: true
  format: { sampleRate: number; channels: number; bits: number } | null
  actualSeconds: number | null
  nominalSeconds: number | null
  nominalSampleFrames: number | null
  sampleFrames: number | null
  preambleSamples: number | null
  peak: number | null
  rms: number | null
  peakDbfs: number | null
  rmsDbfs: number | null
  windows: SidAudioWindowMetrics[]
  medianWindowRmsDb: number | null
  worstWindowRmsDb: number | null
  medianWindowPeakDb: number | null
  worstWindowPeakDb: number | null
  pcmSha256: string | null
  wavSha256: string | null
  path: string | null
  incomplete: boolean
  incompleteReason: string | null
}

export interface SidCaptureResult {
  model: SidCompareModel
  sidModelRaw: number
  sidEngine: number
  resid: Record<string, unknown> | null
  traceMode: SidTraceMode
  complete: boolean
  eventCount: number
  events: Array<SidWriteEvent | SidSampleTraceEvent>
  interruptions: unknown[]
  risks: SidRisks
  trace: {
    mode: string
    path: string | null
    sha256: string | null
    bytes: number
    eventCount: number
    complete: boolean
  }
  audio: SidAudioMetrics | null
  artifacts: {
    trace: { path: string; sha256: string; bytes: number } | null
    wav: { path: string; sha256: string; bytes: number } | null
  }
  error: { code: string; message: string } | null
}

export interface SidCaptureSession {
  start(options: ViceSessionStartOptions): Promise<void>
  stop(): Promise<void>
  pause?(): Promise<void>
  runToEntry?(timeoutMs?: number): Promise<{ pc: number; registers: ViceRegisterMap }>
  registers(): Promise<ViceRegisterMap>
  readMemory(start: number, end: number, io?: boolean): Promise<number[]>
  getResource(name: string): Promise<{ value?: number | string }>
  createInternalCheckpoint(
    owner: InternalCheckpointOwner,
    options: CheckpointOptions,
    options2?: { rearmable?: boolean; meta?: Record<string, unknown> }
  ): Promise<number>
  deleteInternalCheckpoint(checkpoint: number, owner: InternalCheckpointOwner): Promise<void>
  setCondition(checkpoint: number, expression: string): Promise<void>
  waitForStop(timeoutMs?: number, signal?: AbortSignal): Promise<StopInfo>
  run(): Promise<void>
}

export interface SidCaptureInput {
  model: SidCompareModel
  source: 'baseline' | 'candidate'
  baselinePrg?: string
  candidatePrg?: string
  runAddress: number
  machine: MachineId
  videoStandard: 'PAL' | 'NTSC'
  frames: number
  traceMode: SidTraceMode
  sampleMode?: SidSampleMode
  sampleEvery?: number
  voices?: SidVoiceSelection
  detectInterruptions: boolean
  maxEvents?: number
  maxWriteEvents: number
  timeoutMs: number
  signal: AbortSignal
  deadline: WallDeadline
  /** Optional test seam replacing the default isolated ViceSession. */
  createSession?: () => SidCaptureSession
}

export interface SidCompareComparison {
  kind: 'same-model' | 'cross-model'
  model: string | null
  from: string
  to: string
  informational: boolean
  ok: boolean | null
  trace: {
    mode: 'writes' | 'samples'
    eventsA: number
    eventsB: number
    exactTiming: boolean
    orderMatch: boolean
    firstMismatch: {
      kind: string
      frame: number | null
      line: number | null
      cycle: number | null
      register: string | null
      expected: unknown
      actual: unknown
    } | null
    timingDelta: { maxFrames: number; maxLines: number; maxCycles: number }
    valueMismatches: Array<{
      frame: number | null
      line: number | null
      cycle: number | null
      register: string
      voice: number | null
      expected: unknown
      actual: unknown
      delta: number | null
    }>
    cues: Array<{
      voice: number
      kind: 'gate-rise' | 'gate-fall'
      frame: number | null
      line: number | null
      cycle: number | null
      deltaFrames: number | null
      deltaLines: number | null
      deltaCycles: number | null
      withinTolerance: boolean
    }>
    duckSteps: {
      count: number
      withinTolerance: boolean
      maxVolumeDelta: number
    }
    filter: {
      active: boolean
      cutoffCodes: number[]
      mode: string | null
      resonance: number | null
      routing: number | null
    }
    risks: SidRisks
  }
  audio:
    | { included: false; reason: 'compare-audio-disabled' }
    | {
        included: true
        reason: null
        formatMatch: boolean
        actualDurationSeconds: number[]
        nominalSeconds: number[]
        sampleFrames: number[]
        preambleSamples: number[]
        peak: number[]
        rms: number[]
        peakDbfs: number[]
        rmsDbfs: number[]
        rmsDbDelta: number | null
        peakDbDelta: number | null
        maxSampleDelta: number | null
        pcmComparisons: Array<{
          model: string
          withinTolerance: boolean
          durationDeltaSeconds: number | null
          rmsDbDelta: number | null
          peakDbDelta: number | null
          maxSampleDelta: number | null
        }>
        withinTolerance: boolean
      }
}

export interface SidCompareViolation {
  kind: string
  model: string | null
  message: string
  frame: number | null
  line: number | null
  voice: number | null
  register: string | null
}

export interface SidCompareModelResult {
  status: SidCompareModelStatus
  ok: boolean
  sidModelRaw: number
  sidEngine: number
  resid: Record<string, unknown> | null
  traceMode: SidTraceMode
  complete: boolean
  eventCount: number
  traceSha256: string | null
  trace: {
    mode: string
    path: string | null
    sha256: string | null
    bytes: number
    eventCount: number
    complete: boolean
  }
  audio: SidAudioMetrics | { included: false } | null
  artifacts: {
    trace: { path: string; sha256: string; bytes: number } | null
    wav: { path: string; sha256: string; bytes: number } | null
  }
  error: { code: string; message: string } | null
}

export interface SidCompareCoreResult {
  comparisons: SidCompareComparison[]
  violations: SidCompareViolation[]
  totals: {
    models: number
    events: number
    mismatches: number
    omittedMismatches: number
    violations: number
  }
  decision: SidCompareDecision
  ok: boolean
  partial: boolean
  models: Record<string, SidCompareModelResult>
}

export interface SidCompareActionDeps {
  store: ArtifactStore
  projectDir: string
  serverVersion: string
  videoStandard: 'PAL' | 'NTSC'
  permissions: ReadonlySet<ToolPermission>
  primary?: { live: boolean; runningBuild?: BuildIdentity }
  lastBuild?: BuildResult
  captureTrace?: (input: SidCaptureInput) => Promise<SidCaptureResult>
  recordAudio?: (deps: AudioDeps, options: SidPrgAudioOptions) => Promise<AudioRecordResult>
  spawnVice?: (options: SpawnViceOptions) => Promise<SpawnViceResult>
  connect?: (port: number) => Promise<ViceClient>
  viceVersion?: string | ((machine: MachineId) => Promise<string> | string)
  now?: () => Date
  wallClock?: () => number
  signal?: AbortSignal
  cleanupGraceMs?: number
}

export interface SaveSidBaselineResult {
  action: 'save_baseline'
  ok: true
  name: string
  models: SidCompareModel[]
  frames: number
  sampling: {
    sampleMode: SidSampleMode | null
    sampleEvery: number | null
    voices: SidVoiceSelection | null
    detectInterruptions: boolean
    maxEvents: number | null
  }
  build: BuildIdentity
  baseline: {
    manifest: { path: string; sha256: string; bytes: number }
    prg: { path: string; sha256: string; bytes: number }
    models: Record<
      string,
      {
        trace: {
          path: string
          sha256: string
          bytes: number
          eventCount: number
          complete: boolean
        }
        audio: {
          path: string
          sha256: string
          bytes: number
          seconds: number
          nominalSeconds: number
          sampleFrames: number
          peak: number
          rms: number
        } | null
      }
    >
  }
  warnings: string[]
}

export interface ListSidBaselinesResult {
  action: 'list'
  ok: true
  baselines: Array<{
    name: string
    buildId: string
    build: BuildIdentity
    frames: number
    traceMode: SidTraceMode
    sampling: {
      sampleMode: SidSampleMode | null
      sampleEvery: number | null
      voices: SidVoiceSelection | null
      detectInterruptions: boolean
      maxEvents: number | null
    }
    models: string[]
    viceVersion: string
    machine: MachineId
    videoStandard: 'PAL' | 'NTSC'
    createdAt: string
    artifactPaths: {
      manifest: string
      prg: string
      traces: Record<string, string>
      audio: Record<string, string | null>
    }
  }>
  warnings: string[]
}

export interface DeleteSidBaselineResult {
  action: 'delete'
  ok: true
  name: string
  removed: Array<{ path: string; bytes: number }>
  warnings: string[]
}

export interface LoadedSidBaselineModel {
  trace: {
    path: string
    sha256: string
    bytes: number
    eventCount: number
    complete: boolean
    events: Array<SidWriteEvent | SidSampleTraceEvent>
    interruptions: unknown[]
    risks: SidRisks
  }
  audio: { path: string; sha256: string; bytes: number; metrics: SidAudioMetrics } | null
}

export interface LoadedSidBaseline {
  manifest: SidCompareManifest
  manifestRef: { path: string; sha256: string; bytes: number }
  prgPath: string
  prgBytes: Buffer
  models: Record<string, LoadedSidBaselineModel>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${label} must be a JSON object.`)
  return value
}

function rejectUnknown(
  record: Record<string, unknown>,
  allowed: readonly string[],
  label: string
): void {
  const set = new Set(allowed)
  for (const key of Object.keys(record)) {
    if (!set.has(key)) throw new Error(`${label} has an unknown field "${key}".`)
  }
}

function requireInteger(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${label} must be an integer between ${min} and ${max}.`)
  }
  return value
}

function requireBoolean(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') throw new Error(`${label} must be a boolean.`)
  return value
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(`${label} must be a string.`)
  return value
}

function requireNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${label} must be a non-empty string.`)
  }
  return value
}

function requireName(value: unknown, label: string): string {
  if (typeof value !== 'string' || !NAME_PATTERN.test(value)) {
    throw new Error(`${label} must be 1-80 characters matching ^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$.`)
  }
  return value
}

function requireSha256(value: unknown, label: string): string {
  if (typeof value !== 'string' || !SHA256_PATTERN.test(value)) {
    throw new Error(`${label} must be 64 lowercase hexadecimal characters.`)
  }
  return value
}

function isStrictIsoTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/.exec(value)
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = Number(match[6])
  const ms = Number((match[7] ?? '').padEnd(3, '0'))
  const date = new Date(Date.UTC(2000, month - 1, day, hour, minute, second, ms))
  date.setUTCFullYear(year)
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day &&
    date.getUTCHours() === hour &&
    date.getUTCMinutes() === minute &&
    date.getUTCSeconds() === second &&
    date.getUTCMilliseconds() === ms
  )
}

function validateProjectRelativePath(
  value: unknown,
  label: string,
  options: { json?: boolean } = {}
): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${label} must be a non-empty project-relative path.`)
  }
  if (value.length > 4096) throw new Error(`${label} must be 4096 characters or fewer.`)
  if (value.includes('\0')) throw new Error(`${label} must not contain NUL bytes.`)
  if (value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value)) {
    throw new Error(`${label} must be project-relative, not absolute.`)
  }
  const slash = value.replace(/\\/g, '/')
  if (slash.split('/').some((segment) => segment.toLowerCase() === '.git')) {
    throw new Error(`${label} must not contain a .git segment.`)
  }
  const parts = slash.split('/')
  if (parts.some((part) => part === '..')) {
    throw new Error(`${label} is outside the project directory (traversal).`)
  }
  if (parts.some((part) => part.length === 0)) {
    throw new Error(`${label} contains an empty path segment.`)
  }
  if (options.json === true && !/\.json$/i.test(slash)) {
    throw new Error(`${label} must be a project-relative .json path.`)
  }
  return slash
}

function validateTolerances(
  raw: unknown,
  options: { strictFull?: boolean } = {}
): SidCompareTolerances {
  const record = requireRecord(raw, 'SID compare tolerances')
  rejectUnknown(record, TOLERANCE_KEYS, 'SID compare tolerances')
  if (options.strictFull === true) {
    for (const key of TOLERANCE_KEYS) {
      if (!(key in record)) {
        throw new Error(`SID compare tolerances is missing required field "${key}".`)
      }
    }
  }
  const result = { ...DEFAULT_SID_COMPARE_TOLERANCES }
  for (const key of TOLERANCE_KEYS) {
    const value = record[key]
    if (value === undefined) continue
    const [min, max] = TOLERANCE_BOUNDS[key]
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
      throw new Error(`SID compare tolerances.${key} must be between ${min} and ${max}.`)
    }
    result[key] = value
  }
  return result
}

function validateRules(raw: unknown, options: { strictFull?: boolean } = {}): SidCompareRules {
  const record = requireRecord(raw, 'SID compare rules')
  rejectUnknown(record, RULE_KEYS, 'SID compare rules')
  if (options.strictFull === true) {
    for (const key of RULE_KEYS) {
      if (!(key in record)) {
        throw new Error(`SID compare rules is missing required field "${key}".`)
      }
    }
  }
  return {
    noCombinedWaveforms:
      record.noCombinedWaveforms === undefined
        ? DEFAULT_SID_COMPARE_RULES.noCombinedWaveforms
        : requireBoolean(record.noCombinedWaveforms, 'SID compare rules.noCombinedWaveforms'),
    forbidFilter:
      record.forbidFilter === undefined
        ? DEFAULT_SID_COMPARE_RULES.forbidFilter
        : requireBoolean(record.forbidFilter, 'SID compare rules.forbidFilter'),
    requireRegisterTimingExact:
      record.requireRegisterTimingExact === undefined
        ? DEFAULT_SID_COMPARE_RULES.requireRegisterTimingExact
        : requireBoolean(
            record.requireRegisterTimingExact,
            'SID compare rules.requireRegisterTimingExact'
          )
  }
}

function assertExactTimingRule(tolerances: SidCompareTolerances, rules: SidCompareRules): void {
  if (
    rules.requireRegisterTimingExact &&
    (tolerances.timingFrames !== 0 || tolerances.timingLines !== 0 || tolerances.timingCycles !== 0)
  ) {
    throw new Error(
      'SID compare tolerances timingFrames/timingLines/timingCycles must be 0 when rules.requireRegisterTimingExact is true; set requireRegisterTimingExact:false to allow nonzero timing tolerances.'
    )
  }
}

function validateModelsArray(value: unknown): SidCompareModel[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 3) {
    throw new Error('SID compare models must be an array of 1-3 unique SID models.')
  }
  const models: SidCompareModel[] = []
  for (const entry of value) {
    if (typeof entry !== 'string' || !(SID_COMPARE_MODELS as readonly string[]).includes(entry)) {
      throw new Error(`SID compare models entries must be one of ${SID_COMPARE_MODELS.join(', ')}.`)
    }
    if (models.includes(entry as SidCompareModel)) {
      throw new Error(`SID compare models must not contain duplicates ("${entry}").`)
    }
    models.push(entry as SidCompareModel)
  }
  return models
}

function validateVoiceSelection(value: unknown): SidVoiceSelection {
  if (value === 1 || value === 2 || value === 3 || value === 'all') return value
  throw new Error('SID compare voices must be 1, 2, 3 or "all".')
}

function validateLineSampleEvery(
  sampleEvery: number,
  videoStandard: 'PAL' | 'NTSC',
  linesPerFrame: number
): void {
  if (!Number.isInteger(linesPerFrame) || linesPerFrame < 2) {
    throw new Error(
      `SID compare context.linesPerFrame must be an integer of at least 2; received ${String(linesPerFrame)}.`
    )
  }
  const standardMax = videoStandard === 'PAL' ? 311 : 262
  const maxLine = Math.min(standardMax, linesPerFrame - 1)
  if (sampleEvery < 1 || sampleEvery > maxLine) {
    throw new Error(
      `SID compare sampleEvery must be an integer between 1 and ${maxLine} for ${videoStandard} line sampling (linesPerFrame ${linesPerFrame}).`
    )
  }
}

/** Validate and normalize one sid_compare request before any I/O or spawn. */
export function validateSidCompareRequest(
  input: unknown,
  context?: { videoStandard?: 'PAL' | 'NTSC'; linesPerFrame?: number }
): NormalizedSidCompareRequest {
  const record = requireRecord(input, 'SID compare request')
  rejectUnknown(record, REQUEST_FIELDS, 'SID compare request')

  if (record.action !== undefined) {
    if (
      record.action !== 'compare' &&
      record.action !== 'save_baseline' &&
      record.action !== 'list' &&
      record.action !== 'delete'
    ) {
      throw new Error('SID compare action must be "compare", "save_baseline", "list" or "delete".')
    }
  }
  const action: SidCompareAction = (record.action ?? 'compare') as SidCompareAction

  let name: string | undefined
  let baseline: string | undefined
  if (record.name !== undefined) name = requireName(record.name, 'SID compare name')
  if (record.baseline !== undefined) baseline = requireName(record.baseline, 'SID compare baseline')
  if (name !== undefined && baseline !== undefined && name !== baseline) {
    throw new Error(
      `SID compare name "${name}" and baseline "${baseline}" are aliases and must match when both are supplied.`
    )
  }
  const effectiveName = name ?? baseline
  if (action !== 'list' && effectiveName === undefined) {
    throw new Error(`SID compare ${action} requires name or baseline.`)
  }

  if (action === 'list' || action === 'delete') {
    for (const field of LIST_DELETE_REJECT_FIELDS) {
      if (record[field] !== undefined) {
        throw new Error(`SID compare ${action} does not accept "${field}".`)
      }
    }
    if (
      record.includeAudio !== undefined &&
      requireBoolean(record.includeAudio, 'SID compare includeAudio') === true
    ) {
      throw new Error(
        `SID compare ${action} does not accept includeAudio:true; use false or omit it.`
      )
    }
    if (
      record.includeReport !== undefined &&
      requireBoolean(record.includeReport, 'SID compare includeReport') === true
    ) {
      throw new Error(
        `SID compare ${action} does not accept includeReport:true; use false or omit it.`
      )
    }
    return {
      action,
      ...(name !== undefined ? { name } : {}),
      ...(baseline !== undefined ? { baseline } : {}),
      models: [],
      frames: 300,
      traceMode: 'writes',
      sampleMode: null,
      sampleEvery: null,
      voices: null,
      detectInterruptions: true,
      maxEvents: null,
      maxWriteEvents: 0,
      includeAudio: false,
      timeoutMs: 120000,
      includeReport: false,
      overwrite: false,
      force: false,
      tolerances: { ...DEFAULT_SID_COMPARE_TOLERANCES },
      rules: { ...DEFAULT_SID_COMPARE_RULES },
      allowViceVersionMismatch: false
    }
  }

  if (record.exportPath !== undefined && action !== 'compare') {
    throw new Error('SID compare exportPath is only valid with action "compare".')
  }
  if (record.audioExportDir !== undefined && action !== 'compare') {
    throw new Error('SID compare audioExportDir is only valid with action "compare".')
  }
  if (record.overwrite !== undefined && action !== 'compare') {
    throw new Error('SID compare overwrite is only valid with action "compare".')
  }
  if (record.force !== undefined && action !== 'save_baseline') {
    throw new Error('SID compare force is only valid with action "save_baseline".')
  }
  if (record.allowViceVersionMismatch !== undefined && action !== 'compare') {
    throw new Error('SID compare allowViceVersionMismatch is only valid with action "compare".')
  }

  let source: SidCompareSource | undefined
  let buildId: string | undefined
  if (record.source !== undefined) {
    if (
      record.source !== 'last_build' &&
      record.source !== 'running' &&
      record.source !== 'build_id'
    ) {
      throw new Error('SID compare source must be "last_build", "running" or "build_id".')
    }
    source = record.source
  } else {
    source = 'last_build'
  }
  if (record.buildId !== undefined) {
    if (typeof record.buildId !== 'string' || !BUILD_ID_PATTERN.test(record.buildId)) {
      throw new Error('SID compare buildId must be a 64-character lowercase build ID.')
    }
    if (source !== 'build_id') {
      throw new Error('SID compare buildId is only valid when source is "build_id".')
    }
    buildId = record.buildId
  }
  if (source === 'build_id' && buildId === undefined) {
    throw new Error('SID compare buildId is required when source is "build_id".')
  }

  let models: SidCompareModel[]
  if (record.models !== undefined) {
    models = validateModelsArray(record.models)
  } else {
    models = action === 'save_baseline' ? ['8580'] : []
  }

  const frames =
    record.frames === undefined
      ? 300
      : requireInteger(record.frames, 'SID compare frames', 1, MAX_FRAMES)

  if (
    record.traceMode !== undefined &&
    record.traceMode !== 'writes' &&
    record.traceMode !== 'samples'
  ) {
    throw new Error('SID compare traceMode must be "writes" or "samples".')
  }
  const traceMode: SidTraceMode = (record.traceMode ?? 'writes') as SidTraceMode

  if (traceMode === 'samples' && record.maxWriteEvents !== undefined) {
    throw new Error('SID compare maxWriteEvents is only valid with traceMode "writes".')
  }
  let maxWriteEvents: number
  if (traceMode === 'writes') {
    maxWriteEvents =
      record.maxWriteEvents === undefined
        ? 20000
        : requireInteger(record.maxWriteEvents, 'SID compare maxWriteEvents', 1, MAX_WRITE_EVENTS)
  } else {
    maxWriteEvents = 0
  }

  let sampleMode: SidSampleMode | null = null
  let sampleEvery: number | null = null
  let voices: SidVoiceSelection | null = null
  let maxEvents: number | null = null
  if (traceMode === 'writes') {
    for (const field of ['sampleMode', 'sampleEvery', 'voices', 'maxEvents'] as const) {
      if (record[field] !== undefined) {
        throw new Error(`SID compare ${field} is only valid with traceMode "samples".`)
      }
    }
  } else {
    if (record.sampleMode !== undefined) {
      if (record.sampleMode !== 'frame' && record.sampleMode !== 'line') {
        throw new Error('SID compare sampleMode must be "frame" or "line".')
      }
      sampleMode = record.sampleMode
    } else {
      sampleMode = action === 'save_baseline' ? 'frame' : null
    }
    if (record.sampleEvery !== undefined) {
      if (
        typeof record.sampleEvery !== 'number' ||
        !Number.isInteger(record.sampleEvery) ||
        record.sampleEvery < 1
      ) {
        throw new Error('SID compare sampleEvery must be a positive integer.')
      }
      sampleEvery = record.sampleEvery
    } else if (action === 'save_baseline') {
      sampleEvery = sampleMode === 'line' ? 16 : 1
    }
    if (sampleMode !== 'line' && sampleEvery !== null && sampleEvery > 600) {
      throw new Error(
        'SID compare sampleEvery must be an integer between 1 and 600 for frame mode.'
      )
    }
    if (
      sampleMode === 'line' &&
      sampleEvery !== null &&
      context?.videoStandard !== undefined &&
      context.linesPerFrame !== undefined
    ) {
      validateLineSampleEvery(sampleEvery, context.videoStandard, context.linesPerFrame)
    } else if (sampleMode === 'line' && sampleEvery !== null && sampleEvery > 600) {
      throw new Error('SID compare sampleEvery is too large for line sampling.')
    }
    if (record.voices !== undefined) {
      voices = validateVoiceSelection(record.voices)
    } else {
      voices = action === 'save_baseline' ? 'all' : null
    }
    if (record.maxEvents !== undefined) {
      maxEvents = requireInteger(record.maxEvents, 'SID compare maxEvents', 1, 50000)
    } else {
      maxEvents = action === 'save_baseline' ? 5000 : null
    }
  }

  const detectInterruptions =
    record.detectInterruptions === undefined
      ? true
      : requireBoolean(record.detectInterruptions, 'SID compare detectInterruptions')

  let includeAudio: boolean
  if (record.includeAudio === undefined) {
    includeAudio = true
  } else {
    includeAudio = requireBoolean(record.includeAudio, 'SID compare includeAudio')
  }

  const timeoutMs =
    record.timeoutMs === undefined
      ? 120000
      : requireInteger(record.timeoutMs, 'SID compare timeoutMs', MIN_TIMEOUT_MS, MAX_TIMEOUT_MS)

  let includeReport = false
  if (record.includeReport !== undefined) {
    includeReport = requireBoolean(record.includeReport, 'SID compare includeReport')
    if (includeReport && action !== 'compare') {
      throw new Error('SID compare includeReport:true is only valid with action "compare".')
    }
  }

  let exportPath: string | undefined
  if (record.exportPath !== undefined) {
    exportPath = validateProjectRelativePath(record.exportPath, 'SID compare exportPath', {
      json: true
    })
  }
  let audioExportDir: string | undefined
  if (record.audioExportDir !== undefined) {
    if (!includeAudio) {
      throw new Error('SID compare audioExportDir requires includeAudio:true.')
    }
    audioExportDir = validateProjectRelativePath(
      record.audioExportDir,
      'SID compare audioExportDir'
    )
  }
  let overwrite = false
  if (record.overwrite !== undefined) {
    overwrite = requireBoolean(record.overwrite, 'SID compare overwrite')
    if (exportPath === undefined && audioExportDir === undefined) {
      throw new Error(
        'SID compare overwrite is only valid when exportPath or audioExportDir is supplied.'
      )
    }
  }
  let force = false
  if (record.force !== undefined) {
    force = requireBoolean(record.force, 'SID compare force')
  }
  const tolerances =
    record.tolerances === undefined
      ? { ...DEFAULT_SID_COMPARE_TOLERANCES }
      : validateTolerances(record.tolerances)
  const rules =
    record.rules === undefined ? { ...DEFAULT_SID_COMPARE_RULES } : validateRules(record.rules)
  assertExactTimingRule(tolerances, rules)
  const allowViceVersionMismatch =
    record.allowViceVersionMismatch === undefined
      ? false
      : requireBoolean(record.allowViceVersionMismatch, 'SID compare allowViceVersionMismatch')

  const normalized: NormalizedSidCompareRequest = {
    action,
    ...(name !== undefined ? { name } : {}),
    ...(baseline !== undefined ? { baseline } : {}),
    ...(source !== undefined ? { source } : {}),
    ...(buildId !== undefined ? { buildId } : {}),
    models,
    frames,
    traceMode,
    sampleMode,
    sampleEvery,
    voices,
    detectInterruptions,
    maxEvents,
    maxWriteEvents,
    includeAudio,
    timeoutMs,
    includeReport,
    ...(exportPath !== undefined ? { exportPath } : {}),
    ...(audioExportDir !== undefined ? { audioExportDir } : {}),
    overwrite,
    force,
    tolerances,
    rules,
    allowViceVersionMismatch
  }
  if (
    context?.videoStandard !== undefined &&
    context.linesPerFrame !== undefined &&
    normalized.traceMode === 'samples' &&
    normalized.sampleEvery !== null &&
    normalized.sampleMode === 'line'
  ) {
    validateLineSampleEvery(normalized.sampleEvery, context.videoStandard, context.linesPerFrame)
  }
  return normalized
}

/** Validate the resolved sampling values against the machine's standard geometry. */
export function validateSidSamplingForStandard(
  request: NormalizedSidCompareRequest,
  context: { videoStandard: 'PAL' | 'NTSC'; linesPerFrame: number }
): void {
  if (request.traceMode !== 'samples') return
  if (context.videoStandard !== 'PAL' && context.videoStandard !== 'NTSC') {
    throw new Error('SID compare videoStandard context must be "PAL" or "NTSC".')
  }
  if (request.sampleMode !== 'frame' && request.sampleMode !== 'line') {
    throw new Error('SID compare sampleMode must be "frame" or "line" for samples mode.')
  }
  if (
    request.sampleEvery === null ||
    !Number.isInteger(request.sampleEvery) ||
    request.sampleEvery < 1
  ) {
    throw new Error('SID compare sampleEvery must be a positive integer for samples mode.')
  }
  if (request.sampleMode === 'frame') {
    if (request.sampleEvery > 600) {
      throw new Error(
        'SID compare sampleEvery must be an integer between 1 and 600 for frame sampling.'
      )
    }
  } else {
    validateLineSampleEvery(request.sampleEvery, context.videoStandard, context.linesPerFrame)
  }
  if (
    request.voices === null ||
    (request.voices !== 1 &&
      request.voices !== 2 &&
      request.voices !== 3 &&
      request.voices !== 'all')
  ) {
    throw new Error('SID compare voices must be 1, 2, 3 or "all" for samples mode.')
  }
  if (
    request.maxEvents === null ||
    !Number.isInteger(request.maxEvents) ||
    request.maxEvents < 1 ||
    request.maxEvents > 50000
  ) {
    throw new Error(
      'SID compare maxEvents must be an integer between 1 and 50000 for samples mode.'
    )
  }
}

export interface SidCompareRequestOmissions {
  models: boolean
  source: boolean
  frames: boolean
  traceMode: boolean
  sampleMode: boolean
  sampleEvery: boolean
  voices: boolean
  detectInterruptions: boolean
  maxEvents: boolean
  tolerances: boolean
  rules: boolean
}

export interface SidCompareRequestWithBaseline {
  request: NormalizedSidCompareRequest
  omissions: SidCompareRequestOmissions
}

/**
 * Task 35-facing compare preflight helper: merge an omitted compare request
 * with the validated baseline manifest (models, sampling metadata,
 * detectInterruptions, tolerances, rules), enforce compare equality fields,
 * then run the strict request/exact-timing validation on the effective request.
 */
export function resolveSidCompareRequestWithBaseline(
  input: unknown,
  baselineRaw: unknown,
  context?: { videoStandard?: 'PAL' | 'NTSC'; linesPerFrame?: number }
): SidCompareRequestWithBaseline {
  const record = requireRecord(input, 'SID compare request')
  rejectUnknown(record, REQUEST_FIELDS, 'SID compare request')
  const baseline = validateSidBaselineManifest(baselineRaw)
  const action = record.action ?? 'compare'
  if (action !== 'compare') {
    throw new Error(
      `resolveSidCompareRequestWithBaseline requires action "compare"; received "${String(action)}".`
    )
  }
  const baselineModels = SID_COMPARE_MODELS.filter(
    (model) => baseline.models[model] !== undefined
  ) as SidCompareModel[]
  const firstModelName = baselineModels[0]!
  const firstModel = baseline.models[firstModelName]!
  const merged: Record<string, unknown> = { ...record, action: 'compare' }

  if (record.models !== undefined) {
    const suppliedModels = validateModelsArray(record.models)
    const missingModels = suppliedModels.filter((model) => baseline.models[model] === undefined)
    if (missingModels.length > 0) {
      throw new Error(
        `SID compare models ${missingModels.map((model) => `"${model}"`).join(', ')} are not present in baseline "${baseline.name}" (available: ${baselineModels.join(', ')}).`
      )
    }
  } else {
    merged.models = baselineModels
  }

  const effectiveFrames =
    record.frames === undefined
      ? 300
      : requireInteger(record.frames, 'SID compare frames', 1, MAX_FRAMES)
  if (effectiveFrames !== baseline.frames) {
    throw new Error(
      `SID compare frames ${effectiveFrames} must equal baseline frames ${baseline.frames} for baseline "${baseline.name}".`
    )
  }
  merged.frames = effectiveFrames

  const effectiveTraceMode = record.traceMode === undefined ? 'writes' : record.traceMode
  if (effectiveTraceMode !== 'writes' && effectiveTraceMode !== 'samples') {
    throw new Error('SID compare traceMode must be "writes" or "samples".')
  }
  if (effectiveTraceMode !== baseline.traceMode) {
    throw new Error(
      `SID compare traceMode "${effectiveTraceMode}" must equal baseline traceMode "${baseline.traceMode}" for baseline "${baseline.name}".`
    )
  }
  merged.traceMode = effectiveTraceMode

  if (baseline.traceMode === 'samples') {
    const stored: Record<string, unknown> = {
      sampleMode: firstModel.sampleMode,
      sampleEvery: firstModel.sampleEvery,
      voices: firstModel.voices,
      maxEvents: firstModel.maxEvents
    }
    const fields = ['sampleMode', 'sampleEvery', 'voices', 'maxEvents'] as const
    for (const field of fields) {
      const rawValue = record[field]
      if (rawValue === undefined) {
        merged[field] = stored[field]
      } else if (rawValue !== stored[field]) {
        throw new Error(
          `SID compare ${field} ${JSON.stringify(rawValue)} must equal baseline ${field} ${JSON.stringify(stored[field])} for baseline "${baseline.name}".`
        )
      }
    }
  }

  const baselineDetectInterruptions = firstModel.detectInterruptions
  if (record.detectInterruptions === undefined) {
    merged.detectInterruptions = baselineDetectInterruptions
  } else {
    const supplied = requireBoolean(record.detectInterruptions, 'SID compare detectInterruptions')
    if (supplied !== baselineDetectInterruptions) {
      throw new Error(
        `SID compare detectInterruptions ${String(supplied)} must equal baseline detectInterruptions ${String(baselineDetectInterruptions)} for baseline "${baseline.name}".`
      )
    }
  }
  if (record.tolerances === undefined) merged.tolerances = baseline.tolerances
  if (record.rules === undefined) merged.rules = baseline.rules

  const request = validateSidCompareRequest(merged, context)
  return {
    request,
    omissions: {
      models: record.models === undefined,
      source: record.source === undefined,
      frames: record.frames === undefined,
      traceMode: record.traceMode === undefined,
      sampleMode: record.sampleMode === undefined,
      sampleEvery: record.sampleEvery === undefined,
      voices: record.voices === undefined,
      detectInterruptions: record.detectInterruptions === undefined,
      maxEvents: record.maxEvents === undefined,
      tolerances: record.tolerances === undefined,
      rules: record.rules === undefined
    }
  }
}

function confinedArtifactPath(path: string, label: string, expected?: string): string {
  if (typeof path !== 'string' || path.length === 0) {
    throw new Error(`${label} must be a non-empty artifact-root-relative POSIX path.`)
  }
  if (path.includes('\0') || path.includes('\\') || path.startsWith('/')) {
    throw new Error(`${label} must be a confined artifact-root-relative POSIX path.`)
  }
  const parts = path.split('/')
  if (
    parts.some(
      (part) => part.length === 0 || part === '.' || part === '..' || part.toLowerCase() === '.git'
    )
  ) {
    throw new Error(`${label} must be a confined artifact-root-relative POSIX path.`)
  }
  if (parts[0] !== 'benchmarks') {
    throw new Error(`${label} must be under benchmarks/ in the artifact root.`)
  }
  if (expected !== undefined && path !== expected) {
    throw new Error(`${label} must be "${expected}"; received "${path}".`)
  }
  return path
}

function manifestPathFor(name: string): string {
  return `benchmarks/sid-${name}.json`
}

function baselineDirPathFor(name: string): string {
  return `benchmarks/sid-${name}`
}

function prgPathFor(name: string): string {
  return `benchmarks/sid-${name}/prg.bin`
}

function tracePathFor(name: string, model: string): string {
  return `benchmarks/sid-${name}/${model}/trace.json`
}

function audioPathFor(name: string, model: string): string {
  return `benchmarks/sid-${name}/${model}/audio.wav`
}

/** Strictly validate one stored SID compare baseline manifest. */
export function validateSidBaselineManifest(raw: unknown): SidCompareManifest {
  const record = requireRecord(raw, 'SID baseline manifest')
  rejectUnknown(
    record,
    [
      'schemaVersion',
      'kind',
      'name',
      'createdAt',
      'serverVersion',
      'build',
      'pinnedPrg',
      'viceVersion',
      'machine',
      'videoStandard',
      'models',
      'tolerances',
      'rules',
      'frames',
      'traceMode'
    ],
    'SID baseline manifest'
  )
  if (record.schemaVersion !== 1) {
    throw new Error('SID baseline manifest schemaVersion must be 1.')
  }
  if (record.kind !== 'sid_compare_baseline') {
    throw new Error('SID baseline manifest kind must be "sid_compare_baseline".')
  }
  const name = requireName(record.name, 'SID baseline manifest name')
  if (!isStrictIsoTimestamp(record.createdAt)) {
    throw new Error('SID baseline manifest createdAt must be a strict ISO-8601 UTC timestamp.')
  }
  const serverVersion = requireNonEmptyString(
    record.serverVersion,
    'SID baseline manifest serverVersion'
  )
  let build: BuildIdentity
  try {
    build = validateBuildIdentityObject(record.build, 'SID baseline manifest build')
  } catch (error) {
    throw new Error(
      `SID baseline manifest build is invalid: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    )
  }
  if (typeof record.machine !== 'string' || !MACHINES.has(record.machine)) {
    throw new Error('SID baseline manifest machine must be a supported machine id.')
  }
  const machine = record.machine as MachineId
  if (build.machine !== machine) {
    throw new Error(
      `SID baseline manifest build machine "${build.machine}" does not match manifest machine "${machine}".`
    )
  }
  if (record.videoStandard !== 'PAL' && record.videoStandard !== 'NTSC') {
    throw new Error('SID baseline manifest videoStandard must be "PAL" or "NTSC".')
  }
  const videoStandard = record.videoStandard
  if (typeof record.viceVersion !== 'string') {
    throw new Error('SID baseline manifest viceVersion must be a string.')
  }
  const viceVersion = record.viceVersion

  const pinnedRecord = requireRecord(record.pinnedPrg, 'SID baseline manifest pinnedPrg')
  rejectUnknown(
    pinnedRecord,
    ['path', 'sha256', 'bytes', 'loadAddress', 'runAddress'],
    'SID baseline manifest pinnedPrg'
  )
  const pinnedPath = confinedArtifactPath(
    requireString(pinnedRecord.path, 'SID baseline manifest pinnedPrg.path'),
    'SID baseline manifest pinnedPrg.path',
    prgPathFor(name)
  )
  const pinnedSha = requireSha256(pinnedRecord.sha256, 'SID baseline manifest pinnedPrg.sha256')
  const pinnedBytes = requireInteger(
    pinnedRecord.bytes,
    'SID baseline manifest pinnedPrg.bytes',
    3,
    Number.MAX_SAFE_INTEGER
  )
  const loadAddress = requireInteger(
    pinnedRecord.loadAddress,
    'SID baseline manifest pinnedPrg.loadAddress',
    0,
    0xffff
  )
  const runAddress = requireInteger(
    pinnedRecord.runAddress,
    'SID baseline manifest pinnedPrg.runAddress',
    0,
    0xffff
  )
  const payloadLength = pinnedBytes - 2
  if (loadAddress + payloadLength > 0x10000) {
    throw new Error('SID baseline manifest pinnedPrg loadAddress plus payload overflows memory.')
  }
  if (runAddress < loadAddress || runAddress >= loadAddress + payloadLength) {
    throw new Error(
      'SID baseline manifest pinnedPrg.runAddress must be inside the pinned PRG loaded range.'
    )
  }
  if (pinnedSha !== build.prgSha256 || pinnedBytes !== build.prgBytes) {
    throw new Error(
      'SID baseline manifest pinnedPrg sha256/bytes must match the verified build identity.'
    )
  }
  if (loadAddress !== build.loadAddress) {
    throw new Error(
      'SID baseline manifest pinnedPrg loadAddress must match the verified build identity.'
    )
  }

  const modelsRecord = requireRecord(record.models, 'SID baseline manifest models')
  const modelNames = Object.keys(modelsRecord)
  if (modelNames.length === 0) {
    throw new Error('SID baseline manifest models must contain at least one model.')
  }
  for (const model of modelNames) {
    if (!(SID_COMPARE_MODELS as readonly string[]).includes(model)) {
      throw new Error(
        `SID baseline manifest models has unknown model "${model}"; expected one of ${SID_COMPARE_MODELS.join(', ')}.`
      )
    }
  }
  const frames = requireInteger(record.frames, 'SID baseline manifest frames', 1, MAX_FRAMES)
  if (record.traceMode !== 'writes' && record.traceMode !== 'samples') {
    throw new Error('SID baseline manifest traceMode must be "writes" or "samples".')
  }
  const traceMode = record.traceMode

  let agreed: {
    sampleMode: SidSampleMode | null
    sampleEvery: number | null
    voices: SidVoiceSelection | null
    detectInterruptions: boolean
    maxEvents: number | null
  } | null = null
  const models: SidCompareManifest['models'] = {}
  for (const model of modelNames) {
    const modelRecord = requireRecord(modelsRecord[model], `SID baseline manifest models.${model}`)
    rejectUnknown(
      modelRecord,
      [
        'sidModelRaw',
        'sidEngine',
        'resid',
        'traceMode',
        'sampleMode',
        'sampleEvery',
        'voices',
        'detectInterruptions',
        'maxEvents',
        'frames',
        'trace',
        'audio'
      ],
      `SID baseline manifest models.${model}`
    )
    const sidModelRaw = requireInteger(
      modelRecord.sidModelRaw,
      `SID baseline manifest models.${model}.sidModelRaw`,
      0,
      2
    )
    if (sidModelRaw !== SID_COMPARE_MODELS.indexOf(model as SidCompareModel)) {
      throw new Error(
        `SID baseline manifest models.${model}.sidModelRaw must match the stored model "${model}" (expected ${SID_COMPARE_MODELS.indexOf(model as SidCompareModel)}).`
      )
    }
    if (modelRecord.sidEngine !== 1) {
      throw new Error(
        `SID baseline manifest models.${model}.sidEngine must be 1 (ReSID); received ${String(modelRecord.sidEngine)}.`
      )
    }
    const sidEngine = 1
    let resid: Record<string, unknown> | null = null
    if (modelRecord.resid !== null) {
      resid = requireRecord(modelRecord.resid, `SID baseline manifest models.${model}.resid`)
    }
    if (modelRecord.traceMode !== traceMode) {
      throw new Error(
        `SID baseline manifest models.${model}.traceMode must match top-level traceMode "${traceMode}".`
      )
    }
    const modelFrames = requireInteger(
      modelRecord.frames,
      `SID baseline manifest models.${model}.frames`,
      1,
      MAX_FRAMES
    )
    if (modelFrames !== frames) {
      throw new Error(
        `SID baseline manifest models.${model}.frames must match top-level frames ${frames}.`
      )
    }
    const detectInterruptions = requireBoolean(
      modelRecord.detectInterruptions,
      `SID baseline manifest models.${model}.detectInterruptions`
    )
    let sampleMode: SidSampleMode | null = null
    let sampleEvery: number | null = null
    let voices: SidVoiceSelection | null = null
    let maxEvents: number | null = null
    if (traceMode === 'writes') {
      for (const key of ['sampleMode', 'sampleEvery', 'voices', 'maxEvents'] as const) {
        if (modelRecord[key] !== null) {
          throw new Error(
            `SID baseline manifest models.${model}.${key} must be null for traceMode "writes".`
          )
        }
      }
    } else {
      if (modelRecord.sampleMode !== 'frame' && modelRecord.sampleMode !== 'line') {
        throw new Error(
          `SID baseline manifest models.${model}.sampleMode must be "frame" or "line" for traceMode "samples".`
        )
      }
      sampleMode = modelRecord.sampleMode
      sampleEvery = requireInteger(
        modelRecord.sampleEvery,
        `SID baseline manifest models.${model}.sampleEvery`,
        1,
        600
      )
      if (sampleMode === 'frame' && sampleEvery > 600) {
        throw new Error(
          `SID baseline manifest models.${model}.sampleEvery must be at most 600 for frame sampling.`
        )
      }
      if (sampleMode === 'line') {
        const linesPerFrame = videoStandard === 'PAL' ? 312 : 263
        validateLineSampleEvery(sampleEvery, videoStandard, linesPerFrame)
      }
      voices = validateVoiceSelection(modelRecord.voices)
      maxEvents = requireInteger(
        modelRecord.maxEvents,
        `SID baseline manifest models.${model}.maxEvents`,
        1,
        50000
      )
    }
    if (agreed === null) {
      agreed = { sampleMode, sampleEvery, voices, detectInterruptions, maxEvents }
    } else {
      if (
        agreed.sampleMode !== sampleMode ||
        agreed.sampleEvery !== sampleEvery ||
        agreed.voices !== voices ||
        agreed.detectInterruptions !== detectInterruptions ||
        agreed.maxEvents !== maxEvents
      ) {
        throw new Error(
          `SID baseline manifest models.${model} sampling metadata must agree with the other stored models.`
        )
      }
    }

    const traceRecord = requireRecord(
      modelRecord.trace,
      `SID baseline manifest models.${model}.trace`
    )
    rejectUnknown(
      traceRecord,
      ['path', 'sha256', 'bytes', 'eventCount', 'complete'],
      `SID baseline manifest models.${model}.trace`
    )
    const tracePath = confinedArtifactPath(
      requireString(traceRecord.path, `SID baseline manifest models.${model}.trace.path`),
      `SID baseline manifest models.${model}.trace.path`,
      tracePathFor(name, model)
    )
    const traceSha = requireSha256(
      traceRecord.sha256,
      `SID baseline manifest models.${model}.trace.sha256`
    )
    const traceBytes = requireInteger(
      traceRecord.bytes,
      `SID baseline manifest models.${model}.trace.bytes`,
      0,
      Number.MAX_SAFE_INTEGER
    )
    const eventCount = requireInteger(
      traceRecord.eventCount,
      `SID baseline manifest models.${model}.trace.eventCount`,
      0,
      Number.MAX_SAFE_INTEGER
    )
    const complete = requireBoolean(
      traceRecord.complete,
      `SID baseline manifest models.${model}.trace.complete`
    )

    let audio: SidCompareManifest['models'][string]['audio'] = null
    if (modelRecord.audio !== null) {
      const audioRecord = requireRecord(
        modelRecord.audio,
        `SID baseline manifest models.${model}.audio`
      )
      rejectUnknown(
        audioRecord,
        [
          'path',
          'sha256',
          'bytes',
          'seconds',
          'nominalSeconds',
          'sampleRate',
          'channels',
          'bits',
          'sampleFrames',
          'peak',
          'rms'
        ],
        `SID baseline manifest models.${model}.audio`
      )
      const audioPath = confinedArtifactPath(
        requireString(audioRecord.path, `SID baseline manifest models.${model}.audio.path`),
        `SID baseline manifest models.${model}.audio.path`,
        audioPathFor(name, model)
      )
      const audioSha = requireSha256(
        audioRecord.sha256,
        `SID baseline manifest models.${model}.audio.sha256`
      )
      const audioBytes = requireInteger(
        audioRecord.bytes,
        `SID baseline manifest models.${model}.audio.bytes`,
        1,
        Number.MAX_SAFE_INTEGER
      )
      const finite = (key: string, min: number, max: number): number => {
        const value = audioRecord[key]
        if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
          throw new Error(
            `SID baseline manifest models.${model}.audio.${key} must be between ${min} and ${max}.`
          )
        }
        return value
      }
      const seconds = finite('seconds', 0, Number.MAX_SAFE_INTEGER)
      const nominalSeconds = finite('nominalSeconds', 0, Number.MAX_SAFE_INTEGER)
      const sampleRate = requireInteger(
        audioRecord.sampleRate,
        `SID baseline manifest models.${model}.audio.sampleRate`,
        8000,
        192000
      )
      const channels = requireInteger(
        audioRecord.channels,
        `SID baseline manifest models.${model}.audio.channels`,
        1,
        8
      )
      const bits = requireInteger(
        audioRecord.bits,
        `SID baseline manifest models.${model}.audio.bits`,
        8,
        32
      )
      if (bits !== 8 && bits !== 16 && bits !== 24 && bits !== 32) {
        throw new Error(`SID baseline manifest models.${model}.audio.bits must be 8, 16, 24 or 32.`)
      }
      const sampleFrames = requireInteger(
        audioRecord.sampleFrames,
        `SID baseline manifest models.${model}.audio.sampleFrames`,
        0,
        Number.MAX_SAFE_INTEGER
      )
      const peak = finite('peak', 0, 1)
      const rms = finite('rms', 0, 1)
      audio = {
        path: audioPath,
        sha256: audioSha,
        bytes: audioBytes,
        seconds,
        nominalSeconds,
        sampleRate,
        channels,
        bits,
        sampleFrames,
        peak,
        rms
      }
    }

    models[model] = {
      sidModelRaw,
      sidEngine,
      resid,
      traceMode,
      sampleMode,
      sampleEvery,
      voices,
      detectInterruptions,
      maxEvents,
      frames: modelFrames,
      trace: {
        path: tracePath,
        sha256: traceSha,
        bytes: traceBytes,
        eventCount,
        complete
      },
      audio
    }
  }

  const tolerances = validateTolerances(record.tolerances, { strictFull: true })
  const rules = validateRules(record.rules, { strictFull: true })
  assertExactTimingRule(tolerances, rules)

  return {
    schemaVersion: 1,
    kind: 'sid_compare_baseline',
    name,
    createdAt: record.createdAt,
    serverVersion,
    build,
    pinnedPrg: {
      path: pinnedPath,
      sha256: pinnedSha,
      bytes: pinnedBytes,
      loadAddress,
      runAddress
    },
    viceVersion,
    machine,
    videoStandard,
    models,
    tolerances,
    rules,
    frames,
    traceMode
  }
}

// ---------------------------------------------------------------------------
// Audio metrics and PCM comparison
// ---------------------------------------------------------------------------

interface PcmCacheEntry {
  sampleRate: number
  channels: number
  bits: number
  blockAlign: number
  dataOffset: number
  sampleFrames: number
  preambleSamples: number
  nominalSampleFrames: number
  data: Buffer
}

const pcmCache = new WeakMap<SidAudioMetrics, PcmCacheEntry>()

function sha256Hex(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function dbfs(value: number): number {
  return 20 * Math.log10(Math.max(value, 1e-9))
}

function median(values: number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  if (sorted.length % 2 === 1) return sorted[middle]!
  return (sorted[middle - 1]! + sorted[middle]!) / 2
}

function wavSampleValue(buffer: Buffer, offset: number, bits: number): number {
  if (bits === 8) return (buffer[offset]! - 128) / 128
  if (bits === 16) return buffer.readInt16LE(offset) / 32768
  if (bits === 24) return buffer.readIntLE(offset, 3) / 8388608
  return buffer.readInt32LE(offset) / 2147483648
}

function parseWavDetails(buffer: Buffer): {
  sampleRate: number
  channels: number
  bits: number
  bytes: number
  byteRate: number
  blockAlign: number
  dataOffset: number
} {
  const validated = validateWav(buffer)
  let offset = 12
  let bits: number | undefined
  let blockAlign: number | undefined
  let dataOffset: number | undefined
  let byteRate: number | undefined
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4)
    const size = buffer.readUInt32LE(offset + 4)
    const start = offset + 8
    if (id === 'fmt ') {
      byteRate = buffer.readUInt32LE(start + 8)
      blockAlign = buffer.readUInt16LE(start + 12)
      bits = buffer.readUInt16LE(start + 14)
    } else if (id === 'data') {
      dataOffset = start
    }
    offset = start + size + (size % 2)
  }
  if (
    bits === undefined ||
    blockAlign === undefined ||
    dataOffset === undefined ||
    byteRate === undefined
  ) {
    throw new Error('The WAV file is missing required fmt or data fields.')
  }
  return {
    sampleRate: validated.sampleRate,
    channels: validated.channels,
    bits,
    bytes: validated.bytes,
    byteRate,
    blockAlign,
    dataOffset
  }
}

/** Compute audio-derived SID compare metrics from one finalised PCM WAV. */
export function analyzeSidCompareAudio(
  buffer: Buffer,
  options: { frames: number; refreshHz: number }
): SidAudioMetrics {
  if (!Number.isInteger(options.frames) || options.frames < 1) {
    throw new Error('SID compare audio frames must be a positive integer.')
  }
  if (
    typeof options.refreshHz !== 'number' ||
    !Number.isFinite(options.refreshHz) ||
    options.refreshHz <= 0
  ) {
    throw new Error('SID compare audio refreshHz must be a positive finite number.')
  }
  const wav = parseWavDetails(buffer)
  const bytesPerSample = wav.bits / 8
  const sampleFrames = wav.bytes / wav.blockAlign
  const nominalSeconds = options.frames / options.refreshHz
  const nominalSampleFrames = Math.round((options.frames * wav.sampleRate) / options.refreshHz)
  const preambleSamples = sampleFrames - nominalSampleFrames
  const incomplete = preambleSamples < 0
  const incompleteReason = incomplete
    ? `Audio preamble is ${preambleSamples} samples; expected at least 0.`
    : null

  const sampleAt = (frame: number, channel: number): number => {
    const offset = wav.dataOffset + frame * wav.blockAlign + channel * bytesPerSample
    return wavSampleValue(buffer, offset, wav.bits)
  }
  let peak = 0
  let sumSquares = 0
  let count = 0
  for (let frame = 0; frame < sampleFrames; frame += 1) {
    for (let channel = 0; channel < wav.channels; channel += 1) {
      const value = sampleAt(frame, channel)
      const absolute = Math.abs(value)
      if (absolute > peak) peak = absolute
      sumSquares += value * value
      count += 1
    }
  }
  const rms = count > 0 ? Math.sqrt(sumSquares / count) : 0
  const peakClamped = Math.min(1, peak)

  const windows: SidAudioWindowMetrics[] = []
  for (let frame = 0; frame < options.frames; frame += 1) {
    const rawStart = preambleSamples + Math.round((frame * wav.sampleRate) / options.refreshHz)
    const rawEnd = preambleSamples + Math.round(((frame + 1) * wav.sampleRate) / options.refreshHz)
    const start = Math.max(0, Math.min(sampleFrames, rawStart))
    const end = Math.max(start, Math.min(sampleFrames, rawEnd))
    let windowPeak = 0
    let windowSquares = 0
    let windowCount = 0
    for (let sampleFrame = start; sampleFrame < end; sampleFrame += 1) {
      for (let channel = 0; channel < wav.channels; channel += 1) {
        const value = sampleAt(sampleFrame, channel)
        const absolute = Math.abs(value)
        if (absolute > windowPeak) windowPeak = absolute
        windowSquares += value * value
        windowCount += 1
      }
    }
    const windowRms = windowCount > 0 ? Math.sqrt(windowSquares / windowCount) : 0
    const windowPeakClamped = Math.min(1, windowPeak)
    windows.push({
      frame,
      rms: windowRms,
      peak: windowPeakClamped,
      rmsDbfs: dbfs(windowRms),
      peakDbfs: dbfs(windowPeakClamped)
    })
  }
  const rmsDbValues = windows.map((entry) => entry.rmsDbfs)
  const peakDbValues = windows.map((entry) => entry.peakDbfs)
  const pcmBytes = buffer.subarray(wav.dataOffset, wav.dataOffset + wav.bytes)
  const metrics: SidAudioMetrics = {
    included: true,
    format: { sampleRate: wav.sampleRate, channels: wav.channels, bits: wav.bits },
    actualSeconds: wav.bytes / wav.byteRate,
    nominalSeconds,
    nominalSampleFrames,
    sampleFrames,
    preambleSamples,
    peak: peakClamped,
    rms,
    peakDbfs: dbfs(peakClamped),
    rmsDbfs: dbfs(rms),
    windows,
    medianWindowRmsDb: median(rmsDbValues),
    worstWindowRmsDb: rmsDbValues.length > 0 ? Math.max(...rmsDbValues) : null,
    medianWindowPeakDb: median(peakDbValues),
    worstWindowPeakDb: peakDbValues.length > 0 ? Math.max(...peakDbValues) : null,
    pcmSha256: sha256Hex(pcmBytes),
    wavSha256: sha256Hex(buffer),
    path: null,
    incomplete,
    incompleteReason
  }
  pcmCache.set(metrics, {
    sampleRate: wav.sampleRate,
    channels: wav.channels,
    bits: wav.bits,
    blockAlign: wav.blockAlign,
    dataOffset: wav.dataOffset,
    sampleFrames,
    preambleSamples,
    nominalSampleFrames,
    data: buffer
  })
  return metrics
}

function computeMaxSampleDelta(left: SidAudioMetrics, right: SidAudioMetrics): number | null {
  if (left.format === null || right.format === null) return null
  if (
    left.format.sampleRate !== right.format.sampleRate ||
    left.format.channels !== right.format.channels ||
    left.format.bits !== right.format.bits
  ) {
    return null
  }
  const a = pcmCache.get(left)
  const b = pcmCache.get(right)
  if (a === undefined || b === undefined) {
    if (left.pcmSha256 !== null && right.pcmSha256 !== null) {
      return left.pcmSha256 === right.pcmSha256 ? 0 : 1
    }
    return null
  }
  const startA = Math.max(0, a.preambleSamples)
  const startB = Math.max(0, b.preambleSamples)
  const length = Math.min(
    a.sampleFrames - startA,
    b.sampleFrames - startB,
    a.nominalSampleFrames,
    b.nominalSampleFrames
  )
  if (length <= 0) return null
  let maxDelta = 0
  const bytesPerSample = a.bits / 8
  for (let frame = 0; frame < length; frame += 1) {
    for (let channel = 0; channel < a.channels; channel += 1) {
      const offsetA = a.dataOffset + (startA + frame) * a.blockAlign + channel * bytesPerSample
      const offsetB = b.dataOffset + (startB + frame) * b.blockAlign + channel * bytesPerSample
      const valueA = wavSampleValue(a.data, offsetA, a.bits)
      const valueB = wavSampleValue(b.data, offsetB, b.bits)
      const delta = Math.abs(valueA - valueB)
      if (delta > maxDelta) maxDelta = delta
    }
  }
  return maxDelta
}

// ---------------------------------------------------------------------------
// Risks, interruptions, filter summaries
// ---------------------------------------------------------------------------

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

function cloneRisks(risks: SidRisks): SidRisks {
  return JSON.parse(JSON.stringify(risks)) as SidRisks
}

function registerOffset(register: string): number | null {
  const match = /^\$d4([0-9a-f]{2})$/i.exec(register)
  if (!match) return null
  const offset = Number.parseInt(match[1]!, 16)
  return offset >= 0 && offset <= 0x18 ? offset : null
}

function registerForOffset(offset: number): string {
  return `$d4${offset.toString(16).padStart(2, '0')}`
}

function waveformDescriptor(control: number): string {
  const parts: string[] = []
  if (control & 0x10) parts.push('triangle')
  if (control & 0x20) parts.push('sawtooth')
  if (control & 0x40) parts.push('pulse')
  if (control & 0x80) parts.push('noise')
  return parts.length > 0 ? parts.join('+') : 'off'
}

function popcount(value: number): number {
  let count = 0
  let current = value
  while (current !== 0) {
    count += current & 1
    current >>>= 1
  }
  return count
}

function filterModeFromBits(value: number): string {
  const bits = value & 0x70
  if (bits & 0x40) return 'high'
  if (bits & 0x20) return 'band'
  if (bits & 0x10) return 'low'
  return 'off'
}

interface RiskState {
  combinedWaveforms: SidRisks['combinedWaveforms']
  ringSync: SidRisks['ringSync']
  testBit: SidRisks['testBit']
  pulseExtremes: SidRisks['pulseExtremes']
  transitions: SidRisks['voiceOwnership']['transitions']
  possibleFifoRisks: SidRisks['voiceOwnership']['possibleFifoRisks']
  filterActive: boolean
  filterMode: string | null
  filterRouting: number | null
  filterResonance: number | null
  cutoffCodes: Set<number>
  cutoffHigh: number
  cutoffLow: number
  pulseHigh: number[]
  pulseLow: number[]
  descriptors: Array<string | null>
  previousControls: Array<number | null>
  gateHigh: boolean[]
  lastGateRise: Array<{ frame: number; line: number; cycle: number } | null>
}

function newRiskState(): RiskState {
  return {
    combinedWaveforms: [],
    ringSync: [],
    testBit: [],
    pulseExtremes: [],
    transitions: [],
    possibleFifoRisks: [],
    filterActive: false,
    filterMode: null,
    filterRouting: null,
    filterResonance: null,
    cutoffCodes: new Set<number>(),
    cutoffHigh: 0,
    cutoffLow: 0,
    pulseHigh: [0, 0, 0],
    pulseLow: [0, 0, 0],
    descriptors: [null, null, null],
    previousControls: [null, null, null],
    gateHigh: [false, false, false],
    lastGateRise: [null, null, null]
  }
}

function observeVoiceControl(
  state: RiskState,
  voice: number,
  control: number,
  frame: number,
  line: number,
  cycle: number
): void {
  const index = voice - 1
  if (index < 0 || index > 2) return
  const waveformBits = control & 0xf0
  if (popcount(waveformBits) >= 2) {
    state.combinedWaveforms.push({ frame, line, cycle, voice, control })
  }
  if ((control & 0x06) !== 0) state.ringSync.push({ frame, line, cycle, voice, control })
  if ((control & 0x08) !== 0) state.testBit.push({ frame, line, cycle, voice, control })
  const descriptor = waveformDescriptor(control)
  const previousDescriptor = state.descriptors[index] ?? null
  if (
    previousDescriptor !== descriptor &&
    (previousDescriptor !== null || (control & 0x01) !== 0)
  ) {
    state.transitions.push({
      voice,
      frame,
      line,
      cycle,
      from: previousDescriptor,
      to: descriptor
    })
  }
  state.descriptors[index] = descriptor
  const gate = (control & 0x01) !== 0
  const previousGate = state.gateHigh[index] ?? false
  if (!previousGate && gate) {
    for (let other = 0; other < 3; other += 1) {
      if (other === index) continue
      const rise = state.lastGateRise[other]
      if (rise !== undefined && rise !== null && rise.frame === frame) {
        const deltaCycles = Math.abs(cycle - rise.cycle)
        if (deltaCycles <= 64) {
          state.possibleFifoRisks.push({
            voice,
            frame,
            line,
            cycle,
            detail: `Voice ${voice} gate rise occurred within ${deltaCycles} cycle(s) of voice ${other + 1}; voice ownership/FIFO timing is a heuristic warning, not a proof.`
          })
        }
      }
    }
    state.lastGateRise[index] = { frame, line, cycle }
  }
  state.gateHigh[index] = gate
  state.previousControls[index] = control
}

function observePulse(
  state: RiskState,
  voice: number,
  pulseWidth: number,
  frame: number,
  line: number,
  cycle: number
): void {
  if (pulseWidth <= 0x0f || pulseWidth >= 0x0ff0) {
    state.pulseExtremes.push({ frame, line, cycle, voice, pulseWidth })
  }
}

function finishRiskState(state: RiskState): SidRisks {
  return {
    combinedWaveforms: state.combinedWaveforms,
    filter: {
      active: state.filterActive,
      mode: state.filterMode,
      routing: state.filterRouting,
      cutoffCodes: [...state.cutoffCodes].sort((left, right) => left - right)
    },
    ringSync: state.ringSync,
    testBit: state.testBit,
    pulseExtremes: state.pulseExtremes,
    voiceOwnership: {
      inferred: true,
      transitions: state.transitions,
      possibleFifoRisks: state.possibleFifoRisks
    }
  }
}

function observeFilterRegister(
  state: RiskState,
  offset: number,
  value: number,
  frame: number,
  line: number,
  cycle: number
): void {
  if (offset === 0x15) {
    state.cutoffHigh = value & 0x07
    const code = (state.cutoffHigh << 8) | state.cutoffLow
    state.cutoffCodes.add(code)
  } else if (offset === 0x16) {
    state.cutoffLow = value & 0xff
    const code = (state.cutoffHigh << 8) | state.cutoffLow
    state.cutoffCodes.add(code)
  } else if (offset === 0x17) {
    state.filterRouting = value & 0x0f
    state.filterResonance = (value >> 4) & 0x0f
    if ((value & 0x0f) !== 0) state.filterActive = true
  } else if (offset === 0x18) {
    const mode = filterModeFromBits(value)
    state.filterMode = mode
    if ((value & 0x70) !== 0) state.filterActive = true
  }
  void frame
  void line
  void cycle
}

function deriveRisksFromWriteEvents(
  events: ReadonlyArray<SidWriteEvent | SidSampleTraceEvent>
): SidRisks {
  const state = newRiskState()
  for (const event of events) {
    const offset = registerOffset(event.register)
    if (offset === null) continue
    const frame = event.frame
    const line = event.line
    const cycle = event.cycle
    if (offset < 21 && offset % 7 === 4) {
      const voice = Math.floor(offset / 7) + 1
      observeVoiceControl(state, voice, event.value & 0xff, frame, line, cycle)
    } else if (offset < 21 && (offset % 7 === 2 || offset % 7 === 3)) {
      const voice = Math.floor(offset / 7) + 1
      const index = voice - 1
      if (offset % 7 === 2) state.pulseLow[index] = event.value & 0xff
      else state.pulseHigh[index] = event.value & 0x0f
      const pulseWidth = ((state.pulseHigh[index] ?? 0) << 8) | (state.pulseLow[index] ?? 0)
      observePulse(state, voice, pulseWidth, frame, line, cycle)
    } else if (offset < 21 && (offset % 7 === 0 || offset % 7 === 1)) {
      // frequency register writes do not directly change the risk summaries
    } else if (offset >= 0x15 && offset <= 0x18) {
      observeFilterRegister(state, offset, event.value & 0xff, frame, line, cycle)
    }
  }
  return finishRiskState(state)
}

function deriveRisksFromSamples(
  samples: readonly SidRegisterSample[],
  machine: MachineId,
  videoStandard: VideoStandard,
  model: SidCompareModel
): SidRisks {
  const state = newRiskState()
  for (const sample of samples) {
    const registers = Buffer.alloc(SID_REGISTER_COUNT, 0)
    const source = Buffer.isBuffer(sample.registers)
      ? sample.registers
      : Buffer.from(sample.registers)
    for (let index = 0; index < SID_REGISTER_COUNT; index += 1) {
      registers[index] = source[index] ?? 0
    }
    const decoded = decodeSidState(machine, registers, model, videoStandard)
    if (!decoded.supported) continue
    if (decoded.filter.mode !== 'off' || (decoded.filter.routing & 0x0f) !== 0) {
      state.filterActive = true
    }
    if (decoded.filter.mode !== 'off') state.filterMode = decoded.filter.mode
    state.filterRouting = decoded.filter.routing & 0x0f
    state.filterResonance = decoded.filter.resonance
    state.cutoffCodes.add(decoded.filter.cutoff)
    const frame = sample.frame
    const line = sample.line
    const cycle = sample.cycle ?? 0
    for (let voice = 1; voice <= 3; voice += 1) {
      const base = (voice - 1) * 7
      const control = registers[base + 4] ?? 0
      if (state.previousControls[voice - 1] !== control) {
        observeVoiceControl(state, voice, control, frame, line, cycle)
      }
      const pulseWidth = (((registers[base + 3] ?? 0) & 0x0f) << 8) | (registers[base + 2] ?? 0)
      const previousPulse =
        ((state.pulseHigh[voice - 1] ?? 0) << 8) | (state.pulseLow[voice - 1] ?? 0)
      if (pulseWidth !== previousPulse) {
        state.pulseHigh[voice - 1] = (pulseWidth >> 8) & 0x0f
        state.pulseLow[voice - 1] = pulseWidth & 0xff
        observePulse(state, voice, pulseWidth, frame, line, cycle)
      }
    }
  }
  return finishRiskState(state)
}

function deriveWriteInterruptions(
  events: ReadonlyArray<SidWriteEvent | SidSampleTraceEvent>
): unknown[] {
  const interruptions: unknown[] = []
  const gateHigh = [false, false, false]
  const controls = [0, 0, 0]
  for (const event of events) {
    const offset = registerOffset(event.register)
    if (offset === null || offset >= 21 || offset % 7 !== 4) continue
    const voice = Math.floor(offset / 7) + 1
    const index = voice - 1
    const control = event.value & 0xff
    const gate = (control & 0x01) !== 0
    const previousGate = gateHigh[index] ?? false
    const previousControl = controls[index] ?? 0
    if (previousGate && gate && (previousControl & 0xfe) !== (control & 0xfe)) {
      interruptions.push({
        kind: 'retrigger-while-gate-held',
        voice,
        frame: event.frame,
        line: event.line,
        cycle: event.cycle,
        inferred: true,
        detail: `Voice ${voice} control register was rewritten while the observed gate bit stayed set; a brief gate-low pulse between writes would be invisible.`
      })
    } else if (previousGate && !gate && (previousControl & 0xfe) !== (control & 0xfe)) {
      interruptions.push({
        kind: 'unexpected-gate-off',
        voice,
        frame: event.frame,
        line: event.line,
        cycle: event.cycle,
        inferred: true,
        detail: `Voice ${voice} gate fell with a control/waveform change in the same write.`
      })
    }
    gateHigh[index] = gate
    controls[index] = control
  }
  return interruptions
}

function deriveFilterSummary(events: ReadonlyArray<SidWriteEvent | SidSampleTraceEvent>): {
  active: boolean
  cutoffCodes: number[]
  mode: string | null
  resonance: number | null
  routing: number | null
} {
  const risks = deriveRisksFromWriteEvents(events)
  let resonance: number | null = null
  for (const event of events) {
    const offset = registerOffset(event.register)
    if (offset === 0x17) resonance = (event.value >> 4) & 0x0f
  }
  return {
    active: risks.filter.active,
    cutoffCodes: risks.filter.cutoffCodes,
    mode: risks.filter.mode,
    resonance,
    routing: risks.filter.routing
  }
}

// ---------------------------------------------------------------------------
// Trace document serialization
// ---------------------------------------------------------------------------

function serializeTraceDocument(input: {
  model: string
  traceMode: SidTraceMode
  frames: number
  complete: boolean
  events: Array<SidWriteEvent | SidSampleTraceEvent>
  interruptions: unknown[]
  risks: SidRisks
}): Buffer {
  const document = {
    schemaVersion: 1,
    kind: 'sid_compare_trace',
    model: input.model,
    traceMode: input.traceMode,
    frames: input.frames,
    complete: input.complete,
    eventCount: input.events.length,
    events: input.events,
    interruptions: input.interruptions,
    risks: input.risks
  }
  return Buffer.from(`${JSON.stringify(document, null, 2)}\n`, 'utf8')
}

// ---------------------------------------------------------------------------
// Capture implementation (fresh isolated VICE per model)
// ---------------------------------------------------------------------------

function parseResourceNumber(resource: { value?: unknown }, label: string): number {
  const raw = typeof resource.value === 'string' ? resource.value.trim() : resource.value
  const value = typeof raw === 'string' && raw !== '' ? Number(raw) : raw
  if (raw === '' || typeof value !== 'number' || !Number.isInteger(value)) {
    throw new Error(`VICE ${label} resource was not a numeric value.`)
  }
  return value
}

async function readLiveSidResources(session: SidCaptureSession): Promise<{
  sidModelRaw: number
  sidEngine: number
  decoded: SidCompareModel
  resid: Record<string, unknown> | null
}> {
  const modelResource = await session.getResource('SidModel')
  const engineResource = await session.getResource('SidEngine')
  const sidModelRaw = parseResourceNumber(modelResource, 'SidModel')
  const sidEngine = parseResourceNumber(engineResource, 'SidEngine')
  const decoded = decodeSidModelResource(sidModelRaw, sidEngine)
  const resid: Record<string, unknown> = {}
  for (const name of [
    'SidResidSampling',
    'SidResidPassband',
    'SidResidFilterBias',
    'SidResidFilter6581Curve',
    'SidResidFilter8580Curve',
    'SidResidGain',
    'SidResidFastSampling'
  ]) {
    try {
      const resource = await session.getResource(name)
      if (typeof resource.value === 'number' || typeof resource.value === 'string') {
        resid[name] = resource.value
      }
    } catch {
      // Optional ReSID resource; absence is reported as a null resid object.
    }
  }
  return {
    sidModelRaw,
    sidEngine,
    decoded,
    resid: Object.keys(resid).length > 0 ? resid : null
  }
}

function readStopRegister(registers: ViceRegisterMap, name: string): number | undefined {
  const direct = registers[name]
  if (direct !== undefined) return direct
  const upper = name.toUpperCase()
  for (const [key, value] of Object.entries(registers)) {
    if (key.toUpperCase() === upper) return value
  }
  return undefined
}

function formatAddress(address: number): string {
  return `$${address.toString(16).padStart(4, '0')}`
}

async function validateCapturePrg(
  prgPath: string,
  runAddress: number
): Promise<{ bytes: Buffer; loadAddress: number; payload: Buffer; end: number }> {
  if (typeof prgPath !== 'string' || prgPath.length === 0) {
    throw new Error('SID compare capture requires a verified PRG path.')
  }
  if (prgPath.includes('\0')) {
    throw new Error('SID compare capture PRG path must not contain NUL bytes.')
  }
  if (!Number.isInteger(runAddress) || runAddress < 0 || runAddress > 0xffff) {
    throw new Error('SID compare capture runAddress must be an integer between 0 and 65535.')
  }
  let info: Awaited<ReturnType<typeof lstat>>
  try {
    info = await lstat(prgPath)
  } catch (error) {
    throw new Error(`Could not read the verified PRG at "${prgPath}" for SID compare.`, {
      cause: error
    })
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error(
      `The PRG at "${prgPath}" is a symlink or not a regular file; use a verified PRG copy.`
    )
  }
  const bytes = await readFile(prgPath)
  if (bytes.length < 3) {
    throw new Error('The PRG is too short to contain a load address and program payload.')
  }
  const loadAddress = bytes.readUInt16LE(0)
  const payload = bytes.subarray(2)
  const end = loadAddress + payload.length
  if (end > 0x10000) throw new Error('The PRG payload overflows the 16-bit address space.')
  if (runAddress < loadAddress || runAddress >= end) {
    throw new Error(
      `The PRG entry runAddress ${formatAddress(runAddress)} is outside the loaded PRG range ${formatAddress(loadAddress)}-${formatAddress(end - 1)}.`
    )
  }
  return { bytes, loadAddress, payload, end }
}

async function captureResumeAndWait(
  session: SidCaptureSession,
  signal: AbortSignal,
  deadline: WallDeadline,
  label: string
): Promise<StopInfo> {
  throwIfAborted(signal, deadline)
  const left = Math.max(1, Math.ceil(deadline.remainingMs()))
  const stopped = session.waitForStop(left, signal)
  stopped.catch(() => undefined)
  const running = session.run()
  running.catch(() => undefined)
  try {
    const [, stop] = await raceAbort(Promise.all([running, stopped]), signal, deadline, label)
    return stop
  } finally {
    running.catch(() => undefined)
    stopped.catch(() => undefined)
  }
}

interface OwnedCaptureCheckpoint {
  owner: 'sid'
}

async function createCaptureCheckpoint(
  session: SidCaptureSession,
  options: {
    start: number
    end: number
    operation: 0x02 | 0x04
    stop: boolean
    enabled: boolean
    temporary: boolean
  },
  owned: Map<number, OwnedCaptureCheckpoint>
): Promise<number> {
  const id = await session.createInternalCheckpoint('sid', options, { rearmable: true })
  owned.set(id, { owner: 'sid' })
  return id
}

async function captureWritesTrace(input: {
  session: SidCaptureSession
  model: SidCompareModel
  machine: MachineId
  videoStandard: VideoStandard
  frames: number
  maxWriteEvents: number
  detectInterruptions: boolean
  signal: AbortSignal
  deadline: WallDeadline
  owned: Map<number, OwnedCaptureCheckpoint>
  events: SidWriteEvent[]
}): Promise<{
  events: SidWriteEvent[]
  complete: boolean
  interruptions: unknown[]
  risks: SidRisks
}> {
  const profile = machineProfile(input.machine, input.videoStandard)
  const boundaryLine = frameBoundaryFor(profile)
  const delimiterId = await createCaptureCheckpoint(
    input.session,
    {
      start: 0x0000,
      end: 0xffff,
      operation: 0x04,
      stop: true,
      enabled: true,
      temporary: false
    },
    input.owned
  )
  const stopRegisters = async (
    stop: StopInfo
  ): Promise<{
    line: number
    cycle: number
    pc: number
  }> => {
    let registers = stop.registers ?? {}
    let line = readStopRegister(registers, 'LIN')
    let cycle = readStopRegister(registers, 'CYC')
    let pc = stop.pc ?? readStopRegister(registers, 'PC')
    if (line === undefined || cycle === undefined || pc === undefined) {
      registers = await raceAbort(
        input.session.registers(),
        input.signal,
        input.deadline,
        'sid_compare reading stop registers'
      )
      line = line ?? readStopRegister(registers, 'LIN') ?? 0
      cycle = cycle ?? readStopRegister(registers, 'CYC') ?? 0
      pc = pc ?? readStopRegister(registers, 'PC') ?? 0
    }
    return { line, cycle, pc }
  }

  const watchByCheckpoint = new Map<number, { address: number; register: string }>()
  for (let offset = 0; offset < SID_REGISTER_COUNT; offset += 1) {
    const address = SID_REGISTER_START + offset
    const id = await createCaptureCheckpoint(
      input.session,
      {
        start: address,
        end: address,
        operation: 0x02,
        stop: true,
        enabled: true,
        temporary: false
      },
      input.owned
    )
    watchByCheckpoint.set(id, { address, register: registerForOffset(offset) })
  }

  const events = input.events
  let overflow = false
  let currentFrame = 0
  const handleWatchpoint = async (stop: StopInfo): Promise<void> => {
    const watch = watchByCheckpoint.get(stop.checkpoint as number)
    if (watch === undefined) return
    const position = await stopRegisters(stop)
    const valueBytes = await raceAbort(
      input.session.readMemory(watch.address, watch.address, true),
      input.signal,
      input.deadline,
      `sid_compare reading ${watch.register}`
    )
    const value = valueBytes[0] ?? 0
    if (events.length >= input.maxWriteEvents) {
      overflow = true
      return
    }
    events.push({
      seq: events.length + 1,
      frame: currentFrame,
      line: position.line,
      cycle: position.cycle,
      pc: position.pc,
      register: watch.register,
      value
    })
  }
  const runFramePhase = async (targetLine: number): Promise<void> => {
    await raceAbort(
      input.session.setCondition(delimiterId, rasterCondition(targetLine)),
      input.signal,
      input.deadline,
      'sid_compare arming frame delimiter'
    )
    while (!overflow) {
      const stop = await captureResumeAndWait(
        input.session,
        input.signal,
        input.deadline,
        `sid_compare waiting for raster line ${targetLine}`
      )
      if (stop.checkpoint === delimiterId) return
      if (stop.checkpoint !== undefined && watchByCheckpoint.has(stop.checkpoint)) {
        await handleWatchpoint(stop)
        continue
      }
      throw new Error(
        stop.checkpoint === undefined
          ? `SID compare saw an unexpected stop at PC ${formatAddress(stop.pc)} without a checkpoint; remove other breakpoints and watchpoints and retry.`
          : `SID compare saw an unexpected stop at checkpoint ${stop.checkpoint} (PC ${formatAddress(stop.pc)}); remove other breakpoints and watchpoints and retry.`
      )
    }
  }

  // Align once to the deterministic boundary line with watchpoints already
  // armed so initialization writes are captured (attributed to frame 0).
  const current = await raceAbort(
    input.session.registers(),
    input.signal,
    input.deadline,
    'sid_compare reading initial raster line'
  )
  const initialLine = readStopRegister(current, 'LIN') ?? 0
  if (initialLine !== boundaryLine) {
    await runFramePhase(boundaryLine)
  }
  while (currentFrame < input.frames && !overflow) {
    await runFramePhase(boundaryLine - 1)
    if (!overflow) await runFramePhase(boundaryLine)
    currentFrame += 1
  }

  const complete = !overflow
  const interruptions = input.detectInterruptions ? deriveWriteInterruptions(events) : []
  const risks = deriveRisksFromWriteEvents(events)
  return { events, complete, interruptions, risks }
}

async function captureSamplesTrace(input: {
  session: SidCaptureSession
  model: SidCompareModel
  machine: MachineId
  videoStandard: VideoStandard
  frames: number
  sampleMode: SidSampleMode
  sampleEvery: number
  voices: SidVoiceSelection
  detectInterruptions: boolean
  maxEvents: number
  signal: AbortSignal
  deadline: WallDeadline
  owned: Map<number, OwnedCaptureCheckpoint>
  runAddress?: number
  samples: SidRegisterSample[]
}): Promise<{
  events: SidSampleTraceEvent[]
  complete: boolean
  interruptions: unknown[]
  risks: SidRisks
}> {
  const profile = machineProfile(input.machine, input.videoStandard)
  const linesPerFrame = profile.linesPerFrame
  if (linesPerFrame === null) {
    throw new Error('SID compare samples capture requires a known linesPerFrame geometry.')
  }
  const boundaryLine = frameBoundaryFor(profile)
  const selected = selectedSidVoices(input.voices)
  const sampleLines =
    input.sampleMode === 'line'
      ? sidAnalyzerSampleLines(linesPerFrame, input.sampleEvery)
      : [boundaryLine]
  const samplesRequested =
    input.sampleMode === 'frame'
      ? Math.ceil(input.frames / input.sampleEvery)
      : input.frames * sampleLines.length
  const checkpoint = await createCaptureCheckpoint(
    input.session,
    {
      start: 0x0000,
      end: 0xffff,
      operation: 0x04,
      stop: true,
      enabled: true,
      temporary: false
    },
    input.owned
  )
  let previousObservation: { line: number; cycle: number } | undefined
  let missedStops = 0
  const samples = input.samples
  const advanceTo = async (
    targetLine: number,
    sampleStop: boolean
  ): Promise<{ line: number; cycle: number; pc: number }> => {
    await raceAbort(
      input.session.setCondition(checkpoint, rasterCondition(targetLine)),
      input.signal,
      input.deadline,
      `sid_compare arming sampling condition for line ${targetLine}`
    )
    const stop = await captureResumeAndWait(
      input.session,
      input.signal,
      input.deadline,
      `sid_compare waiting for sampling line ${targetLine}`
    )
    if (stop.checkpoint !== checkpoint) {
      throw new Error(
        stop.checkpoint === undefined
          ? `SID compare saw an unexpected stop at PC ${formatAddress(stop.pc)} without a checkpoint; remove other breakpoints and watchpoints and retry.`
          : `SID compare saw an unexpected stop at checkpoint ${stop.checkpoint} (PC ${formatAddress(stop.pc)}); remove other breakpoints and watchpoints and retry.`
      )
    }
    let registers = stop.registers ?? {}
    let line = readStopRegister(registers, 'LIN')
    let cycle = readStopRegister(registers, 'CYC')
    let pc = stop.pc ?? readStopRegister(registers, 'PC')
    if (line === undefined || cycle === undefined || pc === undefined) {
      registers = await raceAbort(
        input.session.registers(),
        input.signal,
        input.deadline,
        'sid_compare reading sampling stop registers'
      )
      line = line ?? readStopRegister(registers, 'LIN') ?? 0
      cycle = cycle ?? readStopRegister(registers, 'CYC') ?? 0
      pc = pc ?? readStopRegister(registers, 'PC') ?? 0
    }
    const observed = { line, cycle, pc }
    if (previousObservation !== undefined) {
      const samePosition =
        observed.line === previousObservation.line && observed.cycle <= previousObservation.cycle
      if (samePosition) {
        // Retry duplicate stops at the same raster position once; the analyzer
        // uses the same progress check to avoid counting a stalled stop.
        await raceAbort(
          input.session.setCondition(checkpoint, rasterCondition(targetLine)),
          input.signal,
          input.deadline,
          'sid_compare re-arming sampling condition'
        )
        const retry = await captureResumeAndWait(
          input.session,
          input.signal,
          input.deadline,
          `sid_compare retrying sampling line ${targetLine}`
        )
        if (retry.checkpoint !== checkpoint) {
          throw new Error(
            `SID compare saw an unexpected stop at checkpoint ${String(retry.checkpoint)} while sampling line ${targetLine}.`
          )
        }
        const retryRegisters = retry.registers ?? {}
        const retryLine = readStopRegister(retryRegisters, 'LIN') ?? targetLine
        const retryCycle = readStopRegister(retryRegisters, 'CYC') ?? 0
        const retryPc = retry.pc ?? readStopRegister(retryRegisters, 'PC') ?? 0
        previousObservation = { line: retryLine, cycle: retryCycle }
        if (sampleStop && retryLine !== targetLine) missedStops += 1
        return { line: retryLine, cycle: retryCycle, pc: retryPc }
      }
    }
    previousObservation = { line: observed.line, cycle: observed.cycle }
    if (sampleStop && observed.line !== targetLine) missedStops += 1
    return observed
  }
  const captureSample = async (
    frame: number,
    stop: { line: number; cycle: number; pc: number }
  ): Promise<void> => {
    const bytes = await raceAbort(
      input.session.readMemory(SID_REGISTER_START, SID_REGISTER_END, true),
      input.signal,
      input.deadline,
      'sid_compare reading SID register latches'
    )
    const registers = Buffer.alloc(SID_REGISTER_COUNT, 0)
    for (let index = 0; index < SID_REGISTER_COUNT; index += 1) {
      registers[index] = bytes[index] ?? 0
    }
    samples.push({ frame, line: stop.line, cycle: stop.cycle, registers })
  }

  if (input.machine === 'c64' && input.runAddress !== undefined) {
    await advanceTo(1, false)
  }
  if (input.sampleMode === 'frame') {
    for (let frame = 0; frame < input.frames; frame += 1) {
      await advanceTo(boundaryLine - 1, false)
      const selectedFrame = frame % input.sampleEvery === 0
      const stop = await advanceTo(boundaryLine, selectedFrame)
      if (selectedFrame) await captureSample(frame, stop)
    }
  } else {
    for (let frame = 0; frame < input.frames; frame += 1) {
      if (sampleLines.length === 1 && frame > 0) {
        const gapLine = sampleLines[0] === 0 ? 1 : 0
        await advanceTo(gapLine, false)
      }
      for (const line of sampleLines) {
        const stop = await advanceTo(line, true)
        await captureSample(frame, stop)
      }
    }
  }

  const aggregate: SidAnalyzerAggregateResult = aggregateSidSamples(samples, {
    machine: input.machine,
    videoStandard: input.videoStandard,
    model: input.model,
    voices: selected,
    detectInterruptions: input.detectInterruptions,
    maxEvents: input.maxEvents,
    frames: input.frames,
    sampleMode: input.sampleMode,
    sampleEvery: input.sampleEvery,
    warnings: []
  })
  const mappedEvents = sidSampledEvents(aggregate).map((event): SidSampleTraceEvent => ({
    seq: event.seq,
    observedAtSample: true,
    missedWritesPossible: true,
    frame: event.frame,
    line: event.line,
    cycle: event.cycle,
    register: event.register,
    value: event.value,
    voice: event.voice,
    eventKind: event.eventKind
  }))
  const events =
    mappedEvents.length > input.maxEvents
      ? mappedEvents.slice(0, input.maxEvents).map((event, index) => ({ ...event, seq: index }))
      : mappedEvents
  const complete =
    samples.length === samplesRequested &&
    missedStops === 0 &&
    aggregate.totals.omittedEvents === 0 &&
    mappedEvents.length <= input.maxEvents
  const interruptions = input.detectInterruptions ? aggregate.interruptions : []
  const risks = deriveRisksFromSamples(samples, input.machine, input.videoStandard, input.model)
  return { events, complete, interruptions, risks }
}

/** Capture one model's SID register write or sample trace in a fresh isolated VICE. */
export async function captureSidModelTrace(input: SidCaptureInput): Promise<SidCaptureResult> {
  if (!(SID_COMPARE_MODELS as readonly string[]).includes(input.model)) {
    throw new Error(`SID compare capture model must be one of ${SID_COMPARE_MODELS.join(', ')}.`)
  }
  if (input.source !== 'baseline' && input.source !== 'candidate') {
    throw new Error('SID compare capture source must be "baseline" or "candidate".')
  }
  const prgPath = input.source === 'baseline' ? input.baselinePrg : input.candidatePrg
  if (typeof prgPath !== 'string' || prgPath.length === 0) {
    throw new Error(
      `SID compare capture source "${input.source}" requires ${input.source === 'baseline' ? 'baselinePrg' : 'candidatePrg'}.`
    )
  }
  if (input.machine !== 'c64') {
    throw new Error(
      `SID compare verified PRG capture is only supported on c64; ${input.machine} is not supported.`
    )
  }
  if (input.videoStandard !== 'PAL' && input.videoStandard !== 'NTSC') {
    throw new Error('SID compare capture videoStandard must be "PAL" or "NTSC".')
  }
  if (!Number.isInteger(input.frames) || input.frames < 1 || input.frames > MAX_FRAMES) {
    throw new Error(`SID compare capture frames must be an integer between 1 and ${MAX_FRAMES}.`)
  }
  if (input.traceMode !== 'writes' && input.traceMode !== 'samples') {
    throw new Error('SID compare capture traceMode must be "writes" or "samples".')
  }
  if (typeof input.detectInterruptions !== 'boolean') {
    throw new Error('SID compare capture detectInterruptions must be a boolean.')
  }
  if (
    input.traceMode === 'writes' &&
    (!Number.isInteger(input.maxWriteEvents) ||
      input.maxWriteEvents < 1 ||
      input.maxWriteEvents > MAX_WRITE_EVENTS)
  ) {
    throw new Error(
      `SID compare capture maxWriteEvents must be an integer between 1 and ${MAX_WRITE_EVENTS}.`
    )
  }
  if (
    !Number.isInteger(input.timeoutMs) ||
    input.timeoutMs < MIN_TIMEOUT_MS ||
    input.timeoutMs > MAX_TIMEOUT_MS
  ) {
    throw new Error(
      `SID compare capture timeoutMs must be an integer between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}.`
    )
  }
  const profile = machineProfile(input.machine, input.videoStandard)
  let sampleMode: SidSampleMode = 'frame'
  let sampleEvery = 1
  let voices: SidVoiceSelection = 'all'
  let maxEvents = 5000
  if (input.traceMode === 'samples') {
    sampleMode = input.sampleMode ?? 'frame'
    sampleEvery = input.sampleEvery ?? 1
    voices = input.voices ?? 'all'
    maxEvents = input.maxEvents ?? 5000
    if (sampleMode !== 'frame' && sampleMode !== 'line') {
      throw new Error('SID compare capture sampleMode must be "frame" or "line".')
    }
    if (sampleMode === 'frame') {
      if (!Number.isInteger(sampleEvery) || sampleEvery < 1 || sampleEvery > 600) {
        throw new Error(
          'SID compare capture sampleEvery must be an integer between 1 and 600 for frame mode.'
        )
      }
    } else {
      if (!Number.isInteger(sampleEvery) || sampleEvery < 1) {
        throw new Error('SID compare capture sampleEvery must be a positive integer for line mode.')
      }
      validateLineSampleEvery(sampleEvery, input.videoStandard, profile.linesPerFrame ?? 0)
    }
    validateVoiceSelection(voices)
    if (!Number.isInteger(maxEvents) || maxEvents < 1 || maxEvents > 50000) {
      throw new Error('SID compare capture maxEvents must be an integer between 1 and 50000.')
    }
  }
  await validateCapturePrg(prgPath, input.runAddress)

  const baseResult: SidCaptureResult = {
    model: input.model,
    sidModelRaw: SID_COMPARE_MODELS.indexOf(input.model),
    sidEngine: 0,
    resid: null,
    traceMode: input.traceMode,
    complete: false,
    eventCount: 0,
    events: [],
    interruptions: [],
    risks: emptyRisks(),
    trace: {
      mode: input.traceMode,
      path: null,
      sha256: null,
      bytes: 0,
      eventCount: 0,
      complete: false
    },
    audio: null,
    artifacts: { trace: null, wav: null },
    error: null
  }
  let session: SidCaptureSession | undefined
  const owned = new Map<number, OwnedCaptureCheckpoint>()
  const partialWrites: SidWriteEvent[] = []
  const partialSamples: SidRegisterSample[] = []
  let captureErrorCode: string | undefined
  let result: SidCaptureResult | undefined
  try {
    throwIfAborted(input.signal, input.deadline)
    session = (input.createSession ?? (() => new ViceSession()))()
    const useEntryBreakpoint = input.machine === 'c64'
    await raceAbort(
      session.start({
        machine: input.machine,
        prgPath,
        headless: true,
        textMonitor: false,
        videoStandard: input.videoStandard === 'PAL' ? 'pal' : 'ntsc',
        model: input.machine,
        sidModel: input.model,
        runAddress: input.runAddress,
        ...(useEntryBreakpoint ? { breakpointAddr: input.runAddress } : {})
      }),
      input.signal,
      input.deadline,
      'sid_compare starting isolated VICE'
    )
    if (useEntryBreakpoint) {
      if (typeof session.runToEntry !== 'function') {
        throw new Error('SID compare capture session does not support runToEntry.')
      }
      await raceAbort(
        session.runToEntry(Math.max(1, Math.ceil(input.deadline.remainingMs()))),
        input.signal,
        input.deadline,
        'sid_compare waiting for program entry'
      )
    } else if (typeof session.pause === 'function') {
      await raceAbort(
        session.pause(),
        input.signal,
        input.deadline,
        'sid_compare halting isolated VICE'
      )
    }
    const resources = await raceAbort(
      readLiveSidResources(session),
      input.signal,
      input.deadline,
      'sid_compare reading live SID resources'
    )
    baseResult.sidModelRaw = resources.sidModelRaw
    baseResult.sidEngine = resources.sidEngine
    baseResult.resid = resources.resid
    if (resources.decoded !== input.model) {
      captureErrorCode = 'sid-model-mismatch'
      throw new Error(
        `SID compare requested model "${input.model}" but live VICE resources decoded "${resources.decoded}" (SidModel ${resources.sidModelRaw}, SidEngine ${resources.sidEngine}).`
      )
    }

    if (input.traceMode === 'writes') {
      const captured = await captureWritesTrace({
        session,
        model: input.model,
        machine: input.machine,
        videoStandard: input.videoStandard,
        frames: input.frames,
        maxWriteEvents: input.maxWriteEvents,
        detectInterruptions: input.detectInterruptions,
        signal: input.signal,
        deadline: input.deadline,
        owned,
        events: partialWrites
      })
      result = {
        ...baseResult,
        complete: captured.complete,
        eventCount: captured.events.length,
        events: captured.events,
        interruptions: captured.interruptions,
        risks: captured.risks
      }
    } else {
      const captured = await captureSamplesTrace({
        session,
        model: input.model,
        machine: input.machine,
        videoStandard: input.videoStandard,
        frames: input.frames,
        sampleMode,
        sampleEvery,
        voices,
        detectInterruptions: input.detectInterruptions,
        maxEvents,
        signal: input.signal,
        deadline: input.deadline,
        owned,
        runAddress: input.runAddress,
        samples: partialSamples
      })
      result = {
        ...baseResult,
        complete: captured.complete,
        eventCount: captured.events.length,
        events: captured.events,
        interruptions: captured.interruptions,
        risks: captured.risks
      }
    }
  } catch (error) {
    const cause = abortCause(input.signal, input.deadline)
    const code = cause ?? (isRunAbortedError(error) ? error.cause : (captureErrorCode ?? 'failed'))
    const message =
      cause !== null
        ? cause === 'timeout'
          ? `SID compare capture for model "${input.model}" timed out after ${input.timeoutMs} ms.`
          : `SID compare capture for model "${input.model}" was cancelled.`
        : error instanceof Error
          ? error.message
          : String(error)
    let partialEvents: Array<SidWriteEvent | SidSampleTraceEvent> = []
    let partialInterruptions: unknown[] = []
    let partialRisks: SidRisks = emptyRisks()
    if (input.traceMode === 'writes') {
      partialEvents = [...partialWrites]
      partialRisks = deriveRisksFromWriteEvents(partialEvents)
      partialInterruptions = input.detectInterruptions
        ? deriveWriteInterruptions(partialEvents)
        : []
    } else if (partialSamples.length > 0) {
      try {
        const aggregate = aggregateSidSamples(partialSamples, {
          machine: input.machine,
          videoStandard: input.videoStandard,
          model: input.model,
          voices: selectedSidVoices(voices),
          detectInterruptions: input.detectInterruptions,
          maxEvents,
          frames: input.frames,
          sampleMode,
          sampleEvery,
          warnings: []
        })
        partialEvents = sidSampledEvents(aggregate)
          .map((event): SidSampleTraceEvent => ({
            seq: event.seq,
            observedAtSample: true,
            missedWritesPossible: true,
            frame: event.frame,
            line: event.line,
            cycle: event.cycle,
            register: event.register,
            value: event.value,
            voice: event.voice,
            eventKind: event.eventKind
          }))
          .slice(0, maxEvents)
        partialInterruptions = input.detectInterruptions ? aggregate.interruptions : []
        partialRisks = deriveRisksFromSamples(
          partialSamples,
          input.machine,
          input.videoStandard,
          input.model
        )
      } catch {
        // Preserve whatever raw samples were collected even if partial aggregation fails.
        partialEvents = []
      }
    }
    result = {
      ...baseResult,
      complete: false,
      eventCount: partialEvents.length,
      events: partialEvents,
      interruptions: partialInterruptions,
      risks: partialRisks,
      error: { code, message }
    }
  } finally {
    const cleanupIssues: string[] = []
    const cleanup = await runBoundedCleanup(
      'sid_compare capture cleanup',
      async () => {
        if (session !== undefined) {
          for (const id of [...owned.keys()].reverse()) {
            try {
              await deleteOwnedCheckpoint(session, 'sid', id)
            } catch (error) {
              cleanupIssues.push(error instanceof Error ? error.message : String(error))
            }
            owned.delete(id)
          }
          try {
            await session.stop()
          } catch (error) {
            cleanupIssues.push(error instanceof Error ? error.message : String(error))
          }
        }
      },
      CLEANUP_GRACE_MS
    )
    if (!cleanup.ok && cleanup.error !== null) cleanupIssues.push(cleanup.error)
    if (cleanupIssues.length > 0) {
      const cleanupMessage = `SID compare capture cleanup failed: ${cleanupIssues.join('; ')}`
      const current = result ?? baseResult
      result = {
        ...current,
        complete: false,
        error: current.error
          ? {
              code: current.error.code,
              message: `${current.error.message} ${cleanupMessage}`
            }
          : { code: 'cleanup-failed', message: cleanupMessage }
      }
    }
  }
  const capturedResult = result ?? baseResult
  const traceBytes = serializeTraceDocument({
    model: capturedResult.model,
    traceMode: capturedResult.traceMode,
    frames: input.frames,
    complete: capturedResult.complete,
    events: capturedResult.events,
    interruptions: capturedResult.interruptions,
    risks: capturedResult.risks
  })
  return {
    ...capturedResult,
    eventCount: capturedResult.events.length,
    trace: {
      mode: capturedResult.traceMode,
      path: null,
      sha256: sha256Hex(traceBytes),
      bytes: traceBytes.length,
      eventCount: capturedResult.events.length,
      complete: capturedResult.complete
    }
  }
}

// ---------------------------------------------------------------------------
// Comparison and decision
// ---------------------------------------------------------------------------

interface NormalizedEvent {
  raw: SidWriteEvent | SidSampleTraceEvent
  register: string
  value: number
  voice: number | null
  eventKind: string
  frame: number | null
  line: number | null
  cycle: number | null
}

function normalizeEvent(event: SidWriteEvent | SidSampleTraceEvent): NormalizedEvent {
  if ('observedAtSample' in event) {
    return {
      raw: event,
      register: event.register,
      value: event.value,
      voice: event.voice,
      eventKind: event.eventKind,
      frame: event.frame,
      line: event.line,
      cycle: event.cycle
    }
  }
  const offset = registerOffset(event.register)
  let voice: number | null = null
  if (offset !== null && offset < 21) voice = Math.floor(offset / 7) + 1
  return {
    raw: event,
    register: event.register,
    value: event.value,
    voice,
    eventKind: 'write',
    frame: event.frame,
    line: event.line,
    cycle: event.cycle
  }
}

interface TraceRegisterState {
  frequencyLow: number[]
  frequencyHigh: number[]
  pulseLow: number[]
  pulseHigh: number[]
  cutoffLow: number
  cutoffHigh: number
}

type EffectiveGroup = 'frequency' | 'pulse' | 'cutoff' | 'other'

interface EffectiveEventValue {
  group: EffectiveGroup
  value: number
}

function newTraceRegisterState(): TraceRegisterState {
  return {
    frequencyLow: [0, 0, 0],
    frequencyHigh: [0, 0, 0],
    pulseLow: [0, 0, 0],
    pulseHigh: [0, 0, 0],
    cutoffLow: 0,
    cutoffHigh: 0
  }
}

function voiceIndexForEvent(event: NormalizedEvent): number {
  if (event.voice !== null && event.voice >= 1 && event.voice <= 3) return event.voice - 1
  const offset = registerOffset(event.register)
  if (offset !== null && offset < 21) return Math.floor(offset / 7)
  return 0
}

/**
 * Track paired low/high register bytes per trace and return the effective
 * combined value for frequency (16-bit), pulse (12-bit) and cutoff (11-bit)
 * ranges so tolerance checks weight high bytes deterministically.
 */
function applyTraceRegisterEvent(
  state: TraceRegisterState,
  event: NormalizedEvent
): EffectiveEventValue {
  if (event.eventKind === 'freq-change') {
    const index = voiceIndexForEvent(event)
    const value = event.value & 0xffff
    state.frequencyLow[index] = value & 0xff
    state.frequencyHigh[index] = (value >> 8) & 0xff
    return { group: 'frequency', value }
  }
  if (event.eventKind === 'pulse-change') {
    const index = voiceIndexForEvent(event)
    const value = event.value & 0x0fff
    state.pulseLow[index] = value & 0xff
    state.pulseHigh[index] = (value >> 8) & 0x0f
    return { group: 'pulse', value }
  }
  const offset = registerOffset(event.register)
  if (offset === null) return { group: 'other', value: event.value }
  if (offset < 21) {
    const local = offset % 7
    const index = Math.floor(offset / 7)
    if (local === 0) {
      if (event.value > 0xff) {
        const value = event.value & 0xffff
        state.frequencyLow[index] = value & 0xff
        state.frequencyHigh[index] = (value >> 8) & 0xff
        return { group: 'frequency', value }
      }
      state.frequencyLow[index] = event.value & 0xff
      return {
        group: 'frequency',
        value: ((state.frequencyHigh[index] ?? 0) << 8) | (state.frequencyLow[index] ?? 0)
      }
    }
    if (local === 1) {
      state.frequencyHigh[index] = event.value & 0xff
      return {
        group: 'frequency',
        value: ((state.frequencyHigh[index] ?? 0) << 8) | (state.frequencyLow[index] ?? 0)
      }
    }
    if (local === 2) {
      if (event.value > 0xff) {
        const value = event.value & 0x0fff
        state.pulseLow[index] = value & 0xff
        state.pulseHigh[index] = (value >> 8) & 0x0f
        return { group: 'pulse', value }
      }
      state.pulseLow[index] = event.value & 0xff
      return {
        group: 'pulse',
        value: (((state.pulseHigh[index] ?? 0) & 0x0f) << 8) | ((state.pulseLow[index] ?? 0) & 0xff)
      }
    }
    if (local === 3) {
      state.pulseHigh[index] = event.value & 0x0f
      return {
        group: 'pulse',
        value: (((state.pulseHigh[index] ?? 0) & 0x0f) << 8) | ((state.pulseLow[index] ?? 0) & 0xff)
      }
    }
    return { group: 'other', value: event.value }
  }
  if (offset === 0x15) {
    state.cutoffHigh = event.value & 0x07
    return {
      group: 'cutoff',
      value: ((state.cutoffHigh & 0x07) << 8) | (state.cutoffLow & 0xff)
    }
  }
  if (offset === 0x16) {
    state.cutoffLow = event.value & 0xff
    return {
      group: 'cutoff',
      value: ((state.cutoffHigh & 0x07) << 8) | (state.cutoffLow & 0xff)
    }
  }
  return { group: 'other', value: event.value }
}

function registerTolerance(
  register: string,
  expected: number,
  actual: number,
  tolerances: SidCompareTolerances
): boolean {
  const offset = registerOffset(register)
  if (offset === null) return expected === actual
  if (offset < 21) {
    const local = offset % 7
    if (local === 5 || local === 6) {
      const attackDecayExpected = (expected >> 4) & 0x0f
      const attackDecayActual = (actual >> 4) & 0x0f
      const sustainReleaseExpected = expected & 0x0f
      const sustainReleaseActual = actual & 0x0f
      return (
        Math.abs(attackDecayExpected - attackDecayActual) <= tolerances.adsrIndexes &&
        Math.abs(sustainReleaseExpected - sustainReleaseActual) <= tolerances.adsrIndexes
      )
    }
    return expected === actual
  }
  if (offset === 0x17) return expected === actual
  if (offset === 0x18) {
    return (
      ((expected >> 4) & 0x0f) === ((actual >> 4) & 0x0f) &&
      Math.abs((expected & 0x0f) - (actual & 0x0f)) <= tolerances.volumeSteps
    )
  }
  return expected === actual
}

function effectiveValueTolerance(
  eventA: NormalizedEvent,
  effectiveA: EffectiveEventValue,
  eventB: NormalizedEvent,
  effectiveB: EffectiveEventValue,
  tolerances: SidCompareTolerances
): boolean {
  if (effectiveA.group !== 'other' || effectiveB.group !== 'other') {
    if (effectiveA.group !== effectiveB.group) return false
    const delta = Math.abs(effectiveB.value - effectiveA.value)
    if (effectiveA.group === 'frequency') return delta <= tolerances.frequencyRegister
    if (effectiveA.group === 'pulse') return delta <= tolerances.pulseRegister
    return delta <= tolerances.cutoffRegister
  }
  return registerTolerance(eventA.register, eventA.value, eventB.value, tolerances)
}

interface GateCue {
  voice: number
  kind: 'gate-rise' | 'gate-fall'
  frame: number | null
  line: number | null
  cycle: number | null
}

function extractGateCues(events: ReadonlyArray<SidWriteEvent | SidSampleTraceEvent>): GateCue[] {
  const cues: GateCue[] = []
  const gates = [false, false, false]
  for (const rawEvent of events) {
    const event = normalizeEvent(rawEvent)
    if (event.eventKind === 'gate-rise' || event.eventKind === 'gate-fall') {
      if (event.voice !== null && event.voice >= 1 && event.voice <= 3) {
        cues.push({
          voice: event.voice,
          kind: event.eventKind,
          frame: event.frame,
          line: event.line,
          cycle: event.cycle
        })
        gates[event.voice - 1] = event.eventKind === 'gate-rise'
      }
      continue
    }
    if (event.eventKind !== 'write') continue
    const offset = registerOffset(event.register)
    if (offset === null || offset >= 21 || offset % 7 !== 4) continue
    const voice = Math.floor(offset / 7) + 1
    const gate = (event.value & 0x01) !== 0
    const previous = gates[voice - 1] ?? false
    if (!previous && gate) {
      cues.push({
        voice,
        kind: 'gate-rise',
        frame: event.frame,
        line: event.line,
        cycle: event.cycle
      })
    } else if (previous && !gate) {
      cues.push({
        voice,
        kind: 'gate-fall',
        frame: event.frame,
        line: event.line,
        cycle: event.cycle
      })
    }
    gates[voice - 1] = gate
  }
  return cues
}

interface VolumeStep {
  frame: number | null
  line: number | null
  cycle: number | null
  volume: number
}

function extractVolumeSteps(
  events: ReadonlyArray<SidWriteEvent | SidSampleTraceEvent>
): VolumeStep[] {
  const steps: VolumeStep[] = []
  let previous: number | null = null
  for (const rawEvent of events) {
    const event = normalizeEvent(rawEvent)
    let volume: number | null = null
    if (event.eventKind === 'volume-change') {
      volume = event.value & 0x0f
    } else if (event.eventKind === 'write' && registerOffset(event.register) === 0x18) {
      volume = event.value & 0x0f
    }
    if (volume === null) continue
    if (previous !== null && previous !== volume) {
      steps.push({ frame: event.frame, line: event.line, cycle: event.cycle, volume })
    }
    previous = volume
  }
  return steps
}

function compareTraceEvents(
  eventsA: ReadonlyArray<SidWriteEvent | SidSampleTraceEvent>,
  eventsB: ReadonlyArray<SidWriteEvent | SidSampleTraceEvent>,
  options: {
    mode: SidTraceMode
    tolerances: SidCompareTolerances
    risksA: SidRisks
    risksB: SidRisks
  }
): {
  trace: SidCompareComparison['trace']
  mismatchCount: number
  omittedMismatches: number
  exactTiming: boolean
  timingWithin: boolean
  orderMatch: boolean
  cuesWithin: boolean
  duckWithin: boolean
} {
  const normalizedA = eventsA.map(normalizeEvent)
  const normalizedB = eventsB.map(normalizeEvent)
  const common = Math.min(normalizedA.length, normalizedB.length)
  let orderMatch = normalizedA.length === normalizedB.length
  let firstMismatch: SidCompareComparison['trace']['firstMismatch'] = null
  let maxFrames = 0
  let maxLines = 0
  let maxCycles = 0
  const valueMismatches: SidCompareComparison['trace']['valueMismatches'] = []
  let mismatchCount = 0
  let omittedMismatches = 0
  const stateA = newTraceRegisterState()
  const stateB = newTraceRegisterState()
  const groupedDivergence = new Map<string, boolean>()
  const keyForEffective = (event: NormalizedEvent, effective: EffectiveEventValue): string => {
    if (effective.group === 'cutoff') return 'cutoff'
    if (effective.group === 'frequency' || effective.group === 'pulse') {
      return `${effective.group}:${voiceIndexForEvent(event)}`
    }
    return effective.group
  }
  const isDirectCombinedEvent = (event: NormalizedEvent): boolean => {
    if (event.eventKind === 'freq-change' || event.eventKind === 'pulse-change') return true
    const offset = registerOffset(event.register)
    if (offset === null || offset >= 21) return false
    const local = offset % 7
    return (local === 0 || local === 2) && event.value > 0xff
  }
  const recordMismatch = (
    event: NormalizedEvent,
    expectedValue: unknown,
    actualValue: unknown,
    delta: number | null
  ): void => {
    mismatchCount += 1
    if (valueMismatches.length < MAX_MISMATCHES) {
      valueMismatches.push({
        frame: event.frame,
        line: event.line,
        cycle: event.cycle,
        register: event.register,
        voice: event.voice,
        expected: expectedValue,
        actual: actualValue,
        delta
      })
    } else {
      omittedMismatches += 1
    }
  }

  if (normalizedA.length !== normalizedB.length && firstMismatch === null) {
    orderMatch = false
    firstMismatch = {
      kind: 'event-count',
      frame: null,
      line: null,
      cycle: null,
      register: null,
      expected: normalizedA.length,
      actual: normalizedB.length
    }
  }
  for (let index = 0; index < common; index += 1) {
    const a = normalizedA[index]!
    const b = normalizedB[index]!
    const frameDelta = Math.abs((b.frame ?? 0) - (a.frame ?? 0))
    const lineDelta = Math.abs((b.line ?? 0) - (a.line ?? 0))
    const cycleDelta = Math.abs((b.cycle ?? 0) - (a.cycle ?? 0))
    if (frameDelta > maxFrames) maxFrames = frameDelta
    if (lineDelta > maxLines) maxLines = lineDelta
    if (cycleDelta > maxCycles) maxCycles = cycleDelta
    const effectiveA = applyTraceRegisterEvent(stateA, a)
    const effectiveB = applyTraceRegisterEvent(stateB, b)
    if (a.register !== b.register || a.eventKind !== b.eventKind || a.voice !== b.voice) {
      orderMatch = false
      if (firstMismatch === null) {
        firstMismatch = {
          kind:
            a.register !== b.register
              ? 'register'
              : a.eventKind !== b.eventKind
                ? 'event-kind'
                : 'voice',
          frame: a.frame,
          line: a.line,
          cycle: a.cycle,
          register: a.register,
          expected: a.register,
          actual: b.register
        }
      }
      continue
    }
    const grouped = effectiveA.group !== 'other' || effectiveB.group !== 'other'
    const expectedValue = grouped ? effectiveA.value : a.value
    const actualValue = grouped ? effectiveB.value : b.value
    if (!grouped) {
      if (expectedValue !== actualValue) {
        const within = effectiveValueTolerance(a, effectiveA, b, effectiveB, options.tolerances)
        if (!within) recordMismatch(a, expectedValue, actualValue, actualValue - expectedValue)
      }
      continue
    }
    const key = keyForEffective(a, effectiveA)
    const previousDiverged = groupedDivergence.get(key) ?? false
    if (expectedValue === actualValue) {
      groupedDivergence.set(key, false)
      continue
    }
    const within = effectiveValueTolerance(a, effectiveA, b, effectiveB, options.tolerances)
    if (within) {
      groupedDivergence.set(key, false)
      continue
    }
    if (isDirectCombinedEvent(a)) {
      if (a.value !== b.value) {
        recordMismatch(a, expectedValue, actualValue, actualValue - expectedValue)
      }
      groupedDivergence.set(key, true)
      continue
    }
    if (!previousDiverged && a.value !== b.value) {
      recordMismatch(a, expectedValue, actualValue, actualValue - expectedValue)
      groupedDivergence.set(key, true)
    } else if (previousDiverged) {
      groupedDivergence.set(key, true)
    }
  }
  const exactTiming =
    normalizedA.length === normalizedB.length &&
    maxFrames === 0 &&
    maxLines === 0 &&
    maxCycles === 0
  const timingWithin =
    maxFrames <= options.tolerances.timingFrames &&
    maxLines <= options.tolerances.timingLines &&
    maxCycles <= options.tolerances.timingCycles

  const cuesA = extractGateCues(eventsA)
  const cuesB = extractGateCues(eventsB)
  const usedB = new Set<number>()
  const cues: SidCompareComparison['trace']['cues'] = []
  let cuesWithin = true
  for (const cueA of cuesA) {
    const matchIndex = cuesB.findIndex(
      (cueB, index) => !usedB.has(index) && cueB.voice === cueA.voice && cueB.kind === cueA.kind
    )
    if (matchIndex === -1) {
      cuesWithin = false
      cues.push({
        voice: cueA.voice,
        kind: cueA.kind,
        frame: cueA.frame,
        line: cueA.line,
        cycle: cueA.cycle,
        deltaFrames: null,
        deltaLines: null,
        deltaCycles: null,
        withinTolerance: false
      })
      continue
    }
    usedB.add(matchIndex)
    const cueB = cuesB[matchIndex]!
    const deltaFrames = cueA.frame !== null && cueB.frame !== null ? cueB.frame - cueA.frame : null
    const deltaLines = cueA.line !== null && cueB.line !== null ? cueB.line - cueA.line : null
    const deltaCycles = cueA.cycle !== null && cueB.cycle !== null ? cueB.cycle - cueA.cycle : null
    const within =
      deltaFrames !== null &&
      deltaLines !== null &&
      deltaCycles !== null &&
      Math.abs(deltaFrames) <= options.tolerances.timingFrames &&
      Math.abs(deltaLines) <= options.tolerances.timingLines &&
      Math.abs(deltaCycles) <= options.tolerances.timingCycles
    if (!within) cuesWithin = false
    cues.push({
      voice: cueA.voice,
      kind: cueA.kind,
      frame: cueA.frame,
      line: cueA.line,
      cycle: cueA.cycle,
      deltaFrames,
      deltaLines,
      deltaCycles,
      withinTolerance: within
    })
  }
  for (let index = 0; index < cuesB.length; index += 1) {
    if (usedB.has(index)) continue
    const cueB = cuesB[index]!
    cuesWithin = false
    cues.push({
      voice: cueB.voice,
      kind: cueB.kind,
      frame: cueB.frame,
      line: cueB.line,
      cycle: cueB.cycle,
      deltaFrames: null,
      deltaLines: null,
      deltaCycles: null,
      withinTolerance: false
    })
  }

  const stepsA = extractVolumeSteps(eventsA)
  const stepsB = extractVolumeSteps(eventsB)
  let maxVolumeDelta = 0
  for (let index = 0; index < Math.min(stepsA.length, stepsB.length); index += 1) {
    const delta = Math.abs(stepsA[index]!.volume - stepsB[index]!.volume)
    if (delta > maxVolumeDelta) maxVolumeDelta = delta
  }
  const duckWithin =
    stepsA.length === stepsB.length && maxVolumeDelta <= options.tolerances.volumeSteps

  const derivedFilter = deriveFilterSummary(eventsB.length > 0 ? eventsB : eventsA)
  const sourceRisks = cloneRisks(
    eventsB.length > 0 || eventsA.length === 0 ? options.risksB : options.risksA
  )
  const filter = {
    active: derivedFilter.active || sourceRisks.filter.active,
    cutoffCodes: [
      ...new Set([...derivedFilter.cutoffCodes, ...sourceRisks.filter.cutoffCodes])
    ].sort((left, right) => left - right),
    mode:
      derivedFilter.mode !== null && derivedFilter.mode !== 'off'
        ? derivedFilter.mode
        : sourceRisks.filter.mode,
    resonance: derivedFilter.resonance,
    routing: derivedFilter.routing ?? sourceRisks.filter.routing
  }
  const risks = sourceRisks

  return {
    trace: {
      mode: options.mode,
      eventsA: normalizedA.length,
      eventsB: normalizedB.length,
      exactTiming,
      orderMatch,
      firstMismatch,
      timingDelta: { maxFrames, maxLines, maxCycles },
      valueMismatches,
      cues,
      duckSteps: {
        count: Math.max(stepsA.length, stepsB.length),
        withinTolerance: duckWithin,
        maxVolumeDelta
      },
      filter,
      risks
    },
    mismatchCount,
    omittedMismatches,
    exactTiming,
    timingWithin,
    orderMatch,
    cuesWithin,
    duckWithin
  }
}

interface AudioPairEvaluation {
  formatMatch: boolean
  durationDeltaSeconds: number | null
  rmsDbDelta: number | null
  peakDbDelta: number | null
  maxSampleDelta: number | null
  withinTolerance: boolean
  incomplete: boolean
  arrays: {
    actualDurationSeconds: number[]
    nominalSeconds: number[]
    sampleFrames: number[]
    preambleSamples: number[]
    peak: number[]
    rms: number[]
    peakDbfs: number[]
    rmsDbfs: number[]
  }
}

function evaluateAudioPair(
  baseline: SidAudioMetrics | null | undefined,
  candidate: SidAudioMetrics | null | undefined,
  tolerances: SidCompareTolerances
): AudioPairEvaluation {
  const arrays = {
    actualDurationSeconds: [baseline?.actualSeconds ?? 0, candidate?.actualSeconds ?? 0],
    nominalSeconds: [baseline?.nominalSeconds ?? 0, candidate?.nominalSeconds ?? 0],
    sampleFrames: [baseline?.sampleFrames ?? 0, candidate?.sampleFrames ?? 0],
    preambleSamples: [baseline?.preambleSamples ?? 0, candidate?.preambleSamples ?? 0],
    peak: [baseline?.peak ?? 0, candidate?.peak ?? 0],
    rms: [baseline?.rms ?? 0, candidate?.rms ?? 0],
    peakDbfs: [baseline?.peakDbfs ?? 0, candidate?.peakDbfs ?? 0],
    rmsDbfs: [baseline?.rmsDbfs ?? 0, candidate?.rmsDbfs ?? 0]
  }
  if (
    baseline === null ||
    baseline === undefined ||
    candidate === null ||
    candidate === undefined
  ) {
    return {
      formatMatch: false,
      durationDeltaSeconds: null,
      rmsDbDelta: null,
      peakDbDelta: null,
      maxSampleDelta: null,
      withinTolerance: false,
      incomplete: true,
      arrays
    }
  }
  const incomplete =
    baseline.incomplete ||
    candidate.incomplete ||
    (baseline.preambleSamples !== null && baseline.preambleSamples < 0) ||
    (candidate.preambleSamples !== null && candidate.preambleSamples < 0) ||
    baseline.format === null ||
    candidate.format === null
  const formatMatch =
    baseline.format !== null &&
    candidate.format !== null &&
    baseline.format.sampleRate === candidate.format.sampleRate &&
    baseline.format.channels === candidate.format.channels &&
    baseline.format.bits === candidate.format.bits
  const durationDeltaSeconds =
    baseline.actualSeconds !== null && candidate.actualSeconds !== null
      ? candidate.actualSeconds - baseline.actualSeconds
      : null
  const rmsDbDelta =
    baseline.rmsDbfs !== null && candidate.rmsDbfs !== null
      ? candidate.rmsDbfs - baseline.rmsDbfs
      : null
  const peakDbDelta =
    baseline.peakDbfs !== null && candidate.peakDbfs !== null
      ? candidate.peakDbfs - baseline.peakDbfs
      : null
  const maxSampleDelta = computeMaxSampleDelta(baseline, candidate)
  let windowsMatch = baseline.windows.length === candidate.windows.length
  if (windowsMatch) {
    for (let index = 0; index < baseline.windows.length; index += 1) {
      const a = baseline.windows[index]!
      const b = candidate.windows[index]!
      if (
        Math.abs(b.rmsDbfs - a.rmsDbfs) > tolerances.audioRmsDb ||
        Math.abs(b.peakDbfs - a.peakDbfs) > tolerances.audioPeakDb
      ) {
        windowsMatch = false
        break
      }
    }
  }
  const withinTolerance =
    !incomplete &&
    formatMatch &&
    durationDeltaSeconds !== null &&
    Math.abs(durationDeltaSeconds) <= tolerances.audioDurationSeconds &&
    rmsDbDelta !== null &&
    Math.abs(rmsDbDelta) <= tolerances.audioRmsDb &&
    peakDbDelta !== null &&
    Math.abs(peakDbDelta) <= tolerances.audioPeakDb &&
    windowsMatch
  return {
    formatMatch,
    durationDeltaSeconds,
    rmsDbDelta,
    peakDbDelta,
    maxSampleDelta,
    withinTolerance,
    incomplete,
    arrays
  }
}

function disabledAudio(): SidCompareComparison['audio'] {
  return { included: false, reason: 'compare-audio-disabled' }
}

function includedAudio(
  evaluation: AudioPairEvaluation,
  pcmComparisons: Array<{
    model: string
    withinTolerance: boolean
    durationDeltaSeconds: number | null
    rmsDbDelta: number | null
    peakDbDelta: number | null
    maxSampleDelta: number | null
  }>,
  withinTolerance: boolean
): SidCompareComparison['audio'] {
  return {
    included: true,
    reason: null,
    formatMatch: evaluation.formatMatch,
    actualDurationSeconds: evaluation.arrays.actualDurationSeconds,
    nominalSeconds: evaluation.arrays.nominalSeconds,
    sampleFrames: evaluation.arrays.sampleFrames,
    preambleSamples: evaluation.arrays.preambleSamples,
    peak: evaluation.arrays.peak,
    rms: evaluation.arrays.rms,
    peakDbfs: evaluation.arrays.peakDbfs,
    rmsDbfs: evaluation.arrays.rmsDbfs,
    rmsDbDelta: evaluation.rmsDbDelta,
    peakDbDelta: evaluation.peakDbDelta,
    maxSampleDelta: evaluation.maxSampleDelta,
    pcmComparisons,
    withinTolerance
  }
}

function canonicalModels(models: readonly SidCompareModel[]): SidCompareModel[] {
  const unique = new Set<SidCompareModel>()
  for (const model of models) {
    if (!(SID_COMPARE_MODELS as readonly string[]).includes(model)) {
      throw new Error(`SID compare model must be one of ${SID_COMPARE_MODELS.join(', ')}.`)
    }
    unique.add(model)
  }
  return SID_COMPARE_MODELS.filter((model) => unique.has(model))
}

function captureTraceDigest(
  capture: Pick<
    SidCaptureResult,
    'model' | 'traceMode' | 'complete' | 'events' | 'interruptions' | 'risks'
  >,
  frames: number
): string {
  return sha256Hex(
    serializeTraceDocument({
      model: capture.model,
      traceMode: capture.traceMode,
      frames,
      complete: capture.complete,
      events: capture.events,
      interruptions: capture.interruptions,
      risks: capture.risks
    })
  )
}

function validateCaptureForCompare(
  capture: SidCaptureResult,
  expected: { model: SidCompareModel; traceMode: SidTraceMode; frames: number }
): void {
  if (capture.model !== expected.model) {
    throw new Error(
      `SID compare capture model "${capture.model}" does not match selected model "${expected.model}".`
    )
  }
  if (capture.traceMode !== expected.traceMode) {
    throw new Error(
      `SID compare capture model "${expected.model}" traceMode "${capture.traceMode}" must match baseline traceMode "${expected.traceMode}".`
    )
  }
  if (
    capture.eventCount !== capture.events.length ||
    capture.trace.eventCount !== capture.events.length
  ) {
    throw new Error(
      `SID compare capture model "${expected.model}" eventCount does not match its events array.`
    )
  }
  if (capture.trace.mode !== capture.traceMode) {
    throw new Error(
      `SID compare capture model "${expected.model}" trace.mode does not match traceMode.`
    )
  }
  if (capture.trace.complete !== capture.complete) {
    throw new Error(
      `SID compare capture model "${expected.model}" trace.complete does not match complete.`
    )
  }
  const captureLabel = `SID compare capture model "${expected.model}"`
  validateTraceEvents(capture.events, expected.traceMode, `${captureLabel} events`)
  validateTraceRisks(capture.risks, `${captureLabel} risks`)
  validateTraceInterruptions(capture.interruptions, `${captureLabel} interruptions`)
  const digest = captureTraceDigest(capture, expected.frames)
  if (capture.trace.sha256 !== digest) {
    throw new Error(
      `SID compare capture model "${expected.model}" trace digest does not match its events/interruptions/risks.`
    )
  }
}

function modelResultFor(
  model: SidCompareModel,
  baseline: SidCompareManifest,
  capture: SidCaptureResult | undefined,
  includeAudio: boolean
): SidCompareModelResult {
  const stored = baseline.models[model]
  const traceMode = stored?.traceMode ?? baseline.traceMode
  if (capture === undefined) {
    return {
      status: 'failed',
      ok: false,
      sidModelRaw: stored?.sidModelRaw ?? 0,
      sidEngine: stored?.sidEngine ?? 0,
      resid: null,
      traceMode,
      complete: false,
      eventCount: 0,
      traceSha256: null,
      trace: {
        mode: traceMode,
        path: null,
        sha256: null,
        bytes: 0,
        eventCount: 0,
        complete: false
      },
      audio: null,
      artifacts: { trace: null, wav: null },
      error: {
        code: 'model-missing',
        message: `SID compare candidate capture is missing for model "${model}".`
      }
    }
  }
  const error = capture.error
  const status: SidCompareModelStatus =
    error === null
      ? 'completed'
      : error.code === 'timeout'
        ? 'timeout'
        : error.code === 'cancelled'
          ? 'cancelled'
          : 'failed'
  return {
    status,
    ok: status === 'completed' && capture.complete && error === null,
    sidModelRaw: capture.sidModelRaw,
    sidEngine: capture.sidEngine,
    resid: capture.resid,
    traceMode: capture.traceMode,
    complete: capture.complete,
    eventCount: capture.eventCount,
    traceSha256: capture.trace.sha256,
    trace: { ...capture.trace },
    audio: includeAudio ? (capture.audio ?? null) : null,
    artifacts: {
      trace: capture.artifacts.trace ? { ...capture.artifacts.trace } : null,
      wav: capture.artifacts.wav ? { ...capture.artifacts.wav } : null
    },
    error: error ? { ...error } : null
  }
}

/** Compare baseline and candidate captures, apply rules and compute the exact decision. */
export function compareSidModels(input: {
  baseline: SidCompareManifest
  candidateBuild: BuildIdentity
  selectedModels: SidCompareModel[]
  baselineCaptures: Record<string, SidCaptureResult>
  candidateCaptures: Record<string, SidCaptureResult>
  tolerances: SidCompareTolerances
  rules: SidCompareRules
  includeAudio: boolean
  baselineAudio?: Record<string, SidAudioMetrics | null>
}): SidCompareCoreResult {
  const baseline = validateSidBaselineManifest(input.baseline)
  if (baseline.machine !== 'c64' || input.candidateBuild.machine !== 'c64') {
    throw new Error(
      `SID compare verified PRG comparison is only supported on c64; baseline "${baseline.name}" machine "${baseline.machine}" and candidate machine "${input.candidateBuild.machine}" must both be c64.`
    )
  }
  const selected = canonicalModels(input.selectedModels)
  if (selected.length === 0) {
    throw new Error('SID compare selectedModels must contain at least one model.')
  }
  assertExactTimingRule(input.tolerances, input.rules)
  for (const model of selected) {
    const manifestModel = baseline.models[model]
    if (manifestModel === undefined) {
      throw new Error(`SID compare baseline "${baseline.name}" has no stored model "${model}".`)
    }
    if (input.includeAudio && manifestModel.audio === null) {
      throw new Error(
        `SID compare includeAudio:true requires baseline audio for model "${model}", but baseline "${baseline.name}" has no audio for that model.`
      )
    }
    const baselineCapture = input.baselineCaptures[model]
    if (baselineCapture === undefined) {
      throw new Error(
        `SID compare baseline capture is missing for model "${model}"; load and verify the baseline trace artifacts before comparing.`
      )
    }
    validateCaptureForCompare(baselineCapture, {
      model,
      traceMode: baseline.traceMode,
      frames: baseline.frames
    })
    if (
      baselineCapture.trace.sha256 !== manifestModel.trace.sha256 ||
      baselineCapture.eventCount !== manifestModel.trace.eventCount ||
      baselineCapture.complete !== manifestModel.trace.complete
    ) {
      throw new Error(
        `SID compare baseline capture for model "${model}" does not match the manifest trace metadata.`
      )
    }
    const candidateCapture = input.candidateCaptures[model]
    if (candidateCapture !== undefined) {
      validateCaptureForCompare(candidateCapture, {
        model,
        traceMode: baseline.traceMode,
        frames: baseline.frames
      })
    }
  }

  const models: Record<string, SidCompareModelResult> = {}
  for (const model of selected) {
    models[model] = modelResultFor(
      model,
      baseline,
      input.candidateCaptures[model],
      input.includeAudio
    )
  }

  const violations: SidCompareViolation[] = []
  const comparisons: SidCompareComparison[] = []
  const samePairEvaluations = new Map<string, AudioPairEvaluation>()
  const samePairPcm = new Map<
    string,
    {
      model: string
      withinTolerance: boolean
      durationDeltaSeconds: number | null
      rmsDbDelta: number | null
      peakDbDelta: number | null
      maxSampleDelta: number | null
    }
  >()
  const sameModelIncomplete = new Map<string, boolean>()
  let totalMismatches = 0
  let totalOmitted = 0
  let totalEvents = 0
  let usableCount = 0
  let failedOrPartialCount = 0
  let anyIncomplete = false

  for (const model of selected) {
    const baselineCapture = input.baselineCaptures[model]
    const candidateCapture = input.candidateCaptures[model]
    const candidateEvents = candidateCapture?.events ?? []
    const baselineEvents = baselineCapture?.events ?? []
    totalEvents += candidateCapture?.eventCount ?? candidateEvents.length
    const candidateComplete =
      candidateCapture !== undefined &&
      candidateCapture.error === null &&
      candidateCapture.complete &&
      models[model]!.status === 'completed'
    const candidateUsable =
      candidateCapture !== undefined &&
      candidateCapture.error === null &&
      models[model]!.status === 'completed' &&
      (candidateCapture.complete || candidateCapture.events.length > 0)
    if (candidateUsable) usableCount += 1
    const baselineUsable =
      baselineCapture !== undefined &&
      baselineCapture.error === null &&
      baselineCapture.complete &&
      baselineCapture.traceMode === baseline.traceMode
    let modelIncomplete = !candidateComplete || !baselineUsable
    if (modelIncomplete) failedOrPartialCount += 1

    const traceResult = compareTraceEvents(baselineEvents, candidateEvents, {
      mode: baseline.traceMode,
      tolerances: input.tolerances,
      risksA: baselineCapture?.risks ?? emptyRisks(),
      risksB: candidateCapture?.risks ?? emptyRisks()
    })
    totalMismatches += traceResult.mismatchCount
    totalOmitted += traceResult.omittedMismatches

    const candidateRisks = candidateCapture?.risks ?? emptyRisks()
    const derivedRisks = deriveRisksFromWriteEvents(candidateEvents)
    const combined = [...candidateRisks.combinedWaveforms, ...derivedRisks.combinedWaveforms]
    const seenCombined = new Set<string>()
    const uniqueCombined = combined.filter((entry) => {
      const key = `${entry.frame}:${entry.line}:${entry.cycle}:${entry.voice}:${entry.control}`
      if (seenCombined.has(key)) return false
      seenCombined.add(key)
      return true
    })
    const modelViolations: SidCompareViolation[] = []
    if (input.rules.noCombinedWaveforms) {
      for (const entry of uniqueCombined) {
        const voice = entry.voice
        const register = voice >= 1 && voice <= 3 ? registerForOffset((voice - 1) * 7 + 4) : null
        modelViolations.push({
          kind: 'combined-waveforms',
          model,
          message: `Model "${model}" wrote combined waveform bits (control 0x${entry.control.toString(16).padStart(2, '0')}) on voice ${voice}.`,
          frame: entry.frame,
          line: entry.line,
          voice,
          register
        })
      }
    }
    const filterActive =
      candidateRisks.filter.active || derivedRisks.filter.active || traceResult.trace.filter.active
    if (input.rules.forbidFilter && filterActive) {
      const filterEvent = candidateEvents.find((event) => {
        const offset = registerOffset(event.register)
        return (
          offset === 0x17 ||
          (offset === 0x18 && ((event.value & 0x70) !== 0 || (event.value & 0x0f) !== 0)) ||
          ('eventKind' in event &&
            (event.eventKind === 'filter-change' || event.eventKind === 'volume-change'))
        )
      })
      modelViolations.push({
        kind: 'filter-forbidden',
        model,
        message: `Model "${model}" activated the SID filter while rules.forbidFilter is true.`,
        frame: filterEvent?.frame ?? null,
        line: filterEvent?.line ?? null,
        voice: null,
        register: filterEvent?.register ?? '$d418'
      })
    }
    if (
      input.rules.requireRegisterTimingExact &&
      baselineUsable &&
      candidateComplete &&
      !traceResult.exactTiming
    ) {
      modelViolations.push({
        kind: 'register-timing-not-exact',
        model,
        message: `Model "${model}" trace timing is not exact (max delta frames=${traceResult.trace.timingDelta.maxFrames}, lines=${traceResult.trace.timingDelta.maxLines}, cycles=${traceResult.trace.timingDelta.maxCycles}).`,
        frame: traceResult.trace.firstMismatch?.frame ?? null,
        line: traceResult.trace.firstMismatch?.line ?? null,
        voice: null,
        register: traceResult.trace.firstMismatch?.register ?? null
      })
    }
    violations.push(...modelViolations)

    const audioEvaluation = input.includeAudio
      ? evaluateAudioPair(
          input.baselineAudio?.[model] ?? baselineCapture?.audio ?? null,
          candidateCapture?.audio ?? null,
          input.tolerances
        )
      : undefined
    let audioWithin = true
    if (audioEvaluation !== undefined) {
      audioWithin = audioEvaluation.withinTolerance
      if (audioEvaluation.incomplete) {
        modelIncomplete = true
        failedOrPartialCount += 1
      }
    }
    const pcmEntry = {
      model,
      withinTolerance: audioEvaluation?.withinTolerance ?? false,
      durationDeltaSeconds: audioEvaluation?.durationDeltaSeconds ?? null,
      rmsDbDelta: audioEvaluation?.rmsDbDelta ?? null,
      peakDbDelta: audioEvaluation?.peakDbDelta ?? null,
      maxSampleDelta: audioEvaluation?.maxSampleDelta ?? null
    }
    if (audioEvaluation !== undefined) {
      samePairEvaluations.set(model, audioEvaluation)
      samePairPcm.set(model, pcmEntry)
    }
    const traceOk =
      traceResult.orderMatch &&
      traceResult.timingWithin &&
      traceResult.trace.valueMismatches.length === 0 &&
      traceResult.mismatchCount === 0 &&
      traceResult.cuesWithin &&
      traceResult.duckWithin
    const sameModelOk =
      baselineUsable &&
      candidateComplete &&
      traceOk &&
      audioWithin &&
      modelViolations.length === 0 &&
      !modelIncomplete
    const audio: SidCompareComparison['audio'] = !input.includeAudio
      ? disabledAudio()
      : includedAudio(
          audioEvaluation as AudioPairEvaluation,
          [pcmEntry],
          audioEvaluation?.withinTolerance ?? false
        )
    comparisons.push({
      kind: 'same-model',
      model,
      from: 'baseline',
      to: 'candidate',
      informational: false,
      ok: sameModelOk,
      trace: traceResult.trace,
      audio
    })
    sameModelIncomplete.set(model, modelIncomplete)
    if (modelIncomplete) anyIncomplete = true
  }

  for (let leftIndex = 0; leftIndex < selected.length; leftIndex += 1) {
    for (let rightIndex = leftIndex + 1; rightIndex < selected.length; rightIndex += 1) {
      const from = selected[leftIndex]!
      const to = selected[rightIndex]!
      const captureA = input.candidateCaptures[from]
      const captureB = input.candidateCaptures[to]
      const traceResult = compareTraceEvents(captureA?.events ?? [], captureB?.events ?? [], {
        mode: baseline.traceMode,
        tolerances: input.tolerances,
        risksA: captureA?.risks ?? emptyRisks(),
        risksB: captureB?.risks ?? emptyRisks()
      })
      let audio: SidCompareComparison['audio']
      if (!input.includeAudio) {
        audio = disabledAudio()
      } else {
        const metricsA = captureA?.audio ?? null
        const metricsB = captureB?.audio ?? null
        const evaluation = evaluateAudioPair(metricsA, metricsB, input.tolerances)
        audio = includedAudio(
          evaluation,
          [samePairPcm.get(from), samePairPcm.get(to)].filter(
            (entry): entry is NonNullable<typeof entry> => entry !== undefined
          ),
          evaluation.withinTolerance
        )
      }
      comparisons.push({
        kind: 'cross-model',
        model: null,
        from,
        to,
        informational: true,
        ok: null,
        trace: traceResult.trace,
        audio
      })
    }
  }

  if (anyIncomplete) {
    // A cross-model pair is never required; only same-model model data matters.
    const partial = usableCount > 0 && failedOrPartialCount > 0
    return {
      comparisons,
      violations,
      totals: {
        models: selected.length,
        events: totalEvents,
        mismatches: totalMismatches,
        omittedMismatches: totalOmitted,
        violations: violations.length
      },
      decision: 'INCONCLUSIVE',
      ok: false,
      partial,
      models
    }
  }
  const anySameFailure = comparisons.some(
    (comparison) => comparison.kind === 'same-model' && comparison.ok !== true
  )
  const decision: SidCompareDecision = anySameFailure || violations.length > 0 ? 'FAIL' : 'PASS'
  return {
    comparisons,
    violations,
    totals: {
      models: selected.length,
      events: totalEvents,
      mismatches: totalMismatches,
      omittedMismatches: totalOmitted,
      violations: violations.length
    },
    decision,
    ok: decision === 'PASS',
    partial: false,
    models
  }
}

// ---------------------------------------------------------------------------
// Baseline storage and actions
// ---------------------------------------------------------------------------

function defaultAudioConnect(port: number): Promise<ViceClient> {
  return ViceClient.connect({
    host: '127.0.0.1',
    port,
    timeoutMs: 15000,
    retry: { attempts: 150, delayMs: 100 }
  })
}

function probeViceVersion(machine: MachineId): string {
  const binary = findViceBinary(machine)
  if (!binary) return ''
  try {
    const result = spawnSync(binary, ['--version'], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true
    })
    const text = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
    const match = /VICE\s+(\d+\.\d+)/i.exec(text)
    return match?.[1] ?? ''
  } catch {
    return ''
  }
}

async function resolveViceVersion(deps: SidCompareActionDeps, machine: MachineId): Promise<string> {
  if (typeof deps.viceVersion === 'string') return deps.viceVersion
  if (typeof deps.viceVersion === 'function') return await deps.viceVersion(machine)
  return probeViceVersion(machine)
}

async function lstatIfExists(path: string): Promise<Awaited<ReturnType<typeof lstat>> | null> {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

function sentence(message: string): string {
  const trimmed = message.trim()
  if (trimmed === '') return 'The operation failed.'
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function assertNoSymlinkComponents(
  root: string,
  target: string,
  label: string
): Promise<void> {
  const rootResolved = resolve(root)
  const absolute = resolve(target)
  const rel = relative(rootResolved, absolute)
  if (rel === '' || rel === '.' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`${label} is outside the artifact root.`)
  }
  const parts = rel.split(/[\\/]+/).filter((part) => part.length > 0)
  let current = rootResolved
  for (const part of parts) {
    current = join(current, part)
    const info = await lstatIfExists(current)
    if (!info) break
    if (info.isSymbolicLink()) {
      throw new Error(`${label} uses a symlink, which is not allowed.`)
    }
  }
}

function artifactAbs(store: ArtifactStore, relative: string): string {
  confinedArtifactPath(relative, 'SID compare artifact path')
  return join(resolve(store.root), ...relative.split('/'))
}

async function readConfinedRegularFile(
  store: ArtifactStore,
  relative: string,
  label: string
): Promise<{ path: string; bytes: Buffer }> {
  confinedArtifactPath(relative, label)
  const absolute = artifactAbs(store, relative)
  await assertNoSymlinkComponents(store.root, absolute, label)
  const info = await lstatIfExists(absolute)
  if (!info) throw new Error(`${label} "${relative}" is missing from the artifact store.`)
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error(`${label} "${relative}" is a symlink or not a regular file.`)
  }
  const bytes = await readFile(absolute)
  return { path: absolute, bytes }
}

function requireNullableCoordinate(value: unknown, label: string): number | null {
  if (value === null) return null
  return requireInteger(value, label, 0, Number.MAX_SAFE_INTEGER)
}

function requireNullableString(value: unknown, label: string): string | null {
  if (value === null) return null
  return requireString(value, label)
}

function validateTraceRiskEntry(raw: unknown, label: string, kind: 'waveform' | 'pulse'): void {
  const record = requireRecord(raw, label)
  const keys =
    kind === 'waveform'
      ? ['frame', 'line', 'cycle', 'voice', 'control']
      : ['frame', 'line', 'cycle', 'voice', 'pulseWidth']
  rejectUnknown(record, keys, label)
  requireNullableCoordinate(record.frame, `${label}.frame`)
  requireNullableCoordinate(record.line, `${label}.line`)
  requireNullableCoordinate(record.cycle, `${label}.cycle`)
  requireInteger(record.voice, `${label}.voice`, 1, 3)
  if (kind === 'waveform') requireInteger(record.control, `${label}.control`, 0, 255)
  else requireInteger(record.pulseWidth, `${label}.pulseWidth`, 0, 4095)
}

function validateTraceRisks(raw: unknown, label: string): SidRisks {
  const record = requireRecord(raw, label)
  rejectUnknown(
    record,
    ['combinedWaveforms', 'filter', 'ringSync', 'testBit', 'pulseExtremes', 'voiceOwnership'],
    label
  )
  for (const key of ['combinedWaveforms', 'ringSync', 'testBit', 'pulseExtremes'] as const) {
    if (!Array.isArray(record[key])) throw new Error(`${label}.${key} must be an array.`)
  }
  for (const [index, entry] of (record.combinedWaveforms as unknown[]).entries()) {
    validateTraceRiskEntry(entry, `${label}.combinedWaveforms[${index}]`, 'waveform')
  }
  for (const key of ['ringSync', 'testBit'] as const) {
    for (const [index, entry] of (record[key] as unknown[]).entries()) {
      validateTraceRiskEntry(entry, `${label}.${key}[${index}]`, 'waveform')
    }
  }
  for (const [index, entry] of (record.pulseExtremes as unknown[]).entries()) {
    validateTraceRiskEntry(entry, `${label}.pulseExtremes[${index}]`, 'pulse')
  }
  const filter = requireRecord(record.filter, `${label}.filter`)
  rejectUnknown(filter, ['active', 'mode', 'routing', 'cutoffCodes'], `${label}.filter`)
  requireBoolean(filter.active, `${label}.filter.active`)
  if (filter.mode !== null) {
    const mode = requireString(filter.mode, `${label}.filter.mode`)
    if (mode !== 'off' && mode !== 'low' && mode !== 'band' && mode !== 'high') {
      throw new Error(`${label}.filter.mode must be "off", "low", "band", "high" or null.`)
    }
  }
  if (filter.routing !== null) requireInteger(filter.routing, `${label}.filter.routing`, 0, 15)
  if (
    !Array.isArray(filter.cutoffCodes) ||
    !filter.cutoffCodes.every((code) => Number.isInteger(code) && code >= 0 && code <= 2047)
  ) {
    throw new Error(`${label}.filter.cutoffCodes must be an array of 11-bit cutoff codes.`)
  }
  const ownership = requireRecord(record.voiceOwnership, `${label}.voiceOwnership`)
  rejectUnknown(
    ownership,
    ['inferred', 'transitions', 'possibleFifoRisks'],
    `${label}.voiceOwnership`
  )
  if (ownership.inferred !== true) {
    throw new Error(`${label}.voiceOwnership.inferred must be true.`)
  }
  if (!Array.isArray(ownership.transitions)) {
    throw new Error(`${label}.voiceOwnership.transitions must be an array.`)
  }
  if (!Array.isArray(ownership.possibleFifoRisks)) {
    throw new Error(`${label}.voiceOwnership.possibleFifoRisks must be an array.`)
  }
  for (const [index, entry] of ownership.transitions.entries()) {
    const item = requireRecord(entry, `${label}.voiceOwnership.transitions[${index}]`)
    rejectUnknown(
      item,
      ['voice', 'frame', 'line', 'cycle', 'from', 'to'],
      `${label}.voiceOwnership.transitions[${index}]`
    )
    requireInteger(item.voice, `${label}.voiceOwnership.transitions[${index}].voice`, 1, 3)
    requireNullableCoordinate(item.frame, `${label}.voiceOwnership.transitions[${index}].frame`)
    requireNullableCoordinate(item.line, `${label}.voiceOwnership.transitions[${index}].line`)
    requireNullableCoordinate(item.cycle, `${label}.voiceOwnership.transitions[${index}].cycle`)
    requireNullableString(item.from, `${label}.voiceOwnership.transitions[${index}].from`)
    requireNullableString(item.to, `${label}.voiceOwnership.transitions[${index}].to`)
  }
  for (const [index, entry] of ownership.possibleFifoRisks.entries()) {
    const item = requireRecord(entry, `${label}.voiceOwnership.possibleFifoRisks[${index}]`)
    rejectUnknown(
      item,
      ['voice', 'frame', 'line', 'cycle', 'detail'],
      `${label}.voiceOwnership.possibleFifoRisks[${index}]`
    )
    requireInteger(item.voice, `${label}.voiceOwnership.possibleFifoRisks[${index}].voice`, 1, 3)
    requireNullableCoordinate(
      item.frame,
      `${label}.voiceOwnership.possibleFifoRisks[${index}].frame`
    )
    requireNullableCoordinate(item.line, `${label}.voiceOwnership.possibleFifoRisks[${index}].line`)
    requireNullableCoordinate(
      item.cycle,
      `${label}.voiceOwnership.possibleFifoRisks[${index}].cycle`
    )
    requireNonEmptyString(item.detail, `${label}.voiceOwnership.possibleFifoRisks[${index}].detail`)
  }
  return record as unknown as SidRisks
}

function validateTraceInterruptions(raw: unknown, label: string): unknown[] {
  if (!Array.isArray(raw)) throw new Error(`${label} must be an array.`)
  for (const [index, entry] of raw.entries()) {
    const entryLabel = `${label}[${index}]`
    const item = requireRecord(entry, entryLabel)
    rejectUnknown(
      item,
      [
        'kind',
        'voice',
        'frame',
        'line',
        'cycle',
        'sample',
        'observedAtSample',
        'inferred',
        'detail'
      ],
      entryLabel
    )
    requireNonEmptyString(item.kind, `${entryLabel}.kind`)
    requireInteger(item.voice, `${entryLabel}.voice`, 1, 3)
    requireInteger(item.frame, `${entryLabel}.frame`, 0, Number.MAX_SAFE_INTEGER)
    requireInteger(item.line, `${entryLabel}.line`, 0, Number.MAX_SAFE_INTEGER)
    if (item.cycle !== undefined) {
      requireNullableCoordinate(item.cycle, `${entryLabel}.cycle`)
    }
    if (item.sample !== undefined) {
      requireInteger(item.sample, `${entryLabel}.sample`, 0, Number.MAX_SAFE_INTEGER)
    }
    if (item.observedAtSample !== undefined) {
      requireBoolean(item.observedAtSample, `${entryLabel}.observedAtSample`)
    }
    if (item.inferred !== undefined) requireBoolean(item.inferred, `${entryLabel}.inferred`)
    if (item.detail !== undefined) requireString(item.detail, `${entryLabel}.detail`)
  }
  return raw
}

function validateTraceEvents(
  raw: unknown,
  traceMode: SidTraceMode,
  label: string
): Array<SidWriteEvent | SidSampleTraceEvent> {
  if (!Array.isArray(raw)) throw new Error(`${label} must be an array.`)
  const events = raw as Array<SidWriteEvent | SidSampleTraceEvent>
  for (const [index, event] of events.entries()) {
    const eventLabel = `${label}[${index}]`
    const item = requireRecord(event, eventLabel)
    if (traceMode === 'writes') {
      rejectUnknown(item, ['seq', 'frame', 'line', 'cycle', 'pc', 'register', 'value'], eventLabel)
      requireInteger(item.seq, `${eventLabel}.seq`, 0, Number.MAX_SAFE_INTEGER)
      requireInteger(item.frame, `${eventLabel}.frame`, 0, Number.MAX_SAFE_INTEGER)
      requireInteger(item.line, `${eventLabel}.line`, 0, Number.MAX_SAFE_INTEGER)
      requireInteger(item.cycle, `${eventLabel}.cycle`, 0, Number.MAX_SAFE_INTEGER)
      requireInteger(item.pc, `${eventLabel}.pc`, 0, 0xffff)
      if (typeof item.register !== 'string' || !SID_TRACE_REGISTER_PATTERN.test(item.register)) {
        throw new Error(`${eventLabel}.register must be a SID register $d400-$d418.`)
      }
      requireInteger(item.value, `${eventLabel}.value`, 0, 0xffff)
    } else {
      rejectUnknown(
        item,
        [
          'seq',
          'observedAtSample',
          'missedWritesPossible',
          'frame',
          'line',
          'cycle',
          'register',
          'value',
          'voice',
          'eventKind'
        ],
        eventLabel
      )
      requireInteger(item.seq, `${eventLabel}.seq`, 0, Number.MAX_SAFE_INTEGER)
      if (item.observedAtSample !== true) {
        throw new Error(`${eventLabel}.observedAtSample must be true.`)
      }
      if (item.missedWritesPossible !== true) {
        throw new Error(`${eventLabel}.missedWritesPossible must be true.`)
      }
      requireInteger(item.frame, `${eventLabel}.frame`, 0, Number.MAX_SAFE_INTEGER)
      requireInteger(item.line, `${eventLabel}.line`, 0, Number.MAX_SAFE_INTEGER)
      requireInteger(item.cycle, `${eventLabel}.cycle`, 0, Number.MAX_SAFE_INTEGER)
      if (typeof item.register !== 'string' || !SID_TRACE_REGISTER_PATTERN.test(item.register)) {
        throw new Error(`${eventLabel}.register must be a SID register $d400-$d418.`)
      }
      requireInteger(item.value, `${eventLabel}.value`, 0, 0xffff)
      if (item.voice !== null) requireInteger(item.voice, `${eventLabel}.voice`, 1, 3)
      requireNonEmptyString(item.eventKind, `${eventLabel}.eventKind`)
    }
  }
  return events
}

function validateTraceDocument(
  raw: unknown,
  expected: {
    model: string
    traceMode: SidTraceMode
    frames: number
    path: string
    manifest: SidCompareManifest['models'][string]
  }
): {
  events: Array<SidWriteEvent | SidSampleTraceEvent>
  interruptions: unknown[]
  risks: SidRisks
} {
  const label = `SID baseline trace "${expected.path}"`
  const record = requireRecord(raw, label)
  rejectUnknown(
    record,
    [
      'schemaVersion',
      'kind',
      'model',
      'traceMode',
      'frames',
      'complete',
      'eventCount',
      'events',
      'interruptions',
      'risks'
    ],
    label
  )
  if (record.schemaVersion !== 1) {
    throw new Error(`${label} schemaVersion must be 1.`)
  }
  if (record.kind !== 'sid_compare_trace') {
    throw new Error(`${label} kind must be "sid_compare_trace".`)
  }
  if (record.model !== expected.model) {
    throw new Error(`${label} model does not match "${expected.model}".`)
  }
  if (record.traceMode !== expected.traceMode) {
    throw new Error(`${label} traceMode does not match "${expected.traceMode}".`)
  }
  if (record.frames !== expected.frames) {
    throw new Error(`${label} frames does not match ${expected.frames}.`)
  }
  const events = validateTraceEvents(record.events, expected.traceMode, `${label} events`)
  const interruptions = validateTraceInterruptions(record.interruptions, `${label} interruptions`)
  const risks = validateTraceRisks(record.risks, `${label} risks`)
  const complete = requireBoolean(record.complete, `${label} complete`)
  const eventCount = requireInteger(
    record.eventCount,
    `${label} eventCount`,
    0,
    Number.MAX_SAFE_INTEGER
  )
  if (complete !== expected.manifest.trace.complete) {
    throw new Error(`${label} complete flag does not match the manifest.`)
  }
  if (eventCount !== events.length || eventCount !== expected.manifest.trace.eventCount) {
    throw new Error(`${label} eventCount does not match the manifest or events.`)
  }
  return { events, interruptions, risks }
}

async function loadManifestInternal(
  store: ArtifactStore,
  name: string
): Promise<{
  manifest: SidCompareManifest
  manifestRef: { path: string; sha256: string; bytes: number }
}> {
  requireName(name, 'SID compare baseline name')
  const relative = manifestPathFor(name)
  const { bytes } = await readConfinedRegularFile(store, relative, 'SID baseline manifest')
  let parsed: unknown
  try {
    parsed = JSON.parse(bytes.toString('utf8')) as unknown
  } catch (error) {
    throw new Error(`SID baseline manifest "${relative}" contains invalid JSON.`, { cause: error })
  }
  const manifest = validateSidBaselineManifest(parsed)
  if (manifest.name !== name) {
    throw new Error(
      `SID baseline manifest "${relative}" name "${manifest.name}" does not match requested baseline "${name}".`
    )
  }
  return {
    manifest,
    manifestRef: { path: relative, sha256: sha256Hex(bytes), bytes: bytes.length }
  }
}

/** Load and strictly validate one baseline manifest from the artifact store. */
export async function loadSidBaselineManifest(
  store: ArtifactStore,
  name: string
): Promise<{
  manifest: SidCompareManifest
  manifestRef: { path: string; sha256: string; bytes: number }
}> {
  try {
    return await loadManifestInternal(store, name)
  } catch (error) {
    if (error instanceof Error && /missing from the artifact store/.test(error.message)) {
      throw new Error(`SID compare baseline "${name}" was not found at ${manifestPathFor(name)}.`, {
        cause: error
      })
    }
    throw error
  }
}

/** Validate the pinned PRG, trace files and (when required) audio WAVs of a manifest. */
export async function validateSidBaselineArtifacts(
  store: ArtifactStore,
  manifest: SidCompareManifest,
  options: {
    selectedModels?: SidCompareModel[]
    includeAudio?: boolean
  } = {}
): Promise<{
  prgPath: string
  prgBytes: Buffer
  models: Record<
    string,
    {
      trace: {
        path: string
        sha256: string
        bytes: number
        eventCount: number
        complete: boolean
        events: Array<SidWriteEvent | SidSampleTraceEvent>
        interruptions: unknown[]
        risks: SidRisks
      }
      audio: { path: string; sha256: string; bytes: number; metrics: SidAudioMetrics } | null
    }
  >
}> {
  const validated = validateSidBaselineManifest(manifest)
  if (validated.machine !== 'c64') {
    throw new Error(
      `SID compare verified PRG baseline validation is only supported on c64; ${validated.machine} is not supported.`
    )
  }
  const selected =
    options.selectedModels !== undefined
      ? canonicalModels(options.selectedModels)
      : (SID_COMPARE_MODELS.filter(
          (model) => validated.models[model] !== undefined
        ) as SidCompareModel[])
  const includeAudio = options.includeAudio ?? true
  const pinned = await readConfinedRegularFile(
    store,
    validated.pinnedPrg.path,
    'SID baseline pinned PRG'
  )
  if (
    pinned.bytes.length !== validated.pinnedPrg.bytes ||
    sha256Hex(pinned.bytes) !== validated.pinnedPrg.sha256
  ) {
    throw new Error(
      `SID baseline pinned PRG "${validated.pinnedPrg.path}" failed hash/size validation.`
    )
  }
  if (pinned.bytes.length < 3 || pinned.bytes.readUInt16LE(0) !== validated.pinnedPrg.loadAddress) {
    throw new Error(
      `SID baseline pinned PRG "${validated.pinnedPrg.path}" is too short or its load address does not match the manifest.`
    )
  }
  const profile = machineProfile(validated.machine, validated.videoStandard)
  if (profile.refreshHz === null) {
    throw new Error(
      `SID baseline "${validated.name}" machine "${validated.machine}" has no SID refresh geometry.`
    )
  }
  const models: Record<
    string,
    {
      trace: {
        path: string
        sha256: string
        bytes: number
        eventCount: number
        complete: boolean
        events: Array<SidWriteEvent | SidSampleTraceEvent>
        interruptions: unknown[]
        risks: SidRisks
      }
      audio: { path: string; sha256: string; bytes: number; metrics: SidAudioMetrics } | null
    }
  > = {}
  for (const model of selected) {
    const entry = validated.models[model]
    if (entry === undefined) {
      throw new Error(`SID baseline "${validated.name}" has no stored model "${model}".`)
    }
    const traceFile = await readConfinedRegularFile(
      store,
      entry.trace.path,
      `SID baseline ${model} trace`
    )
    if (
      traceFile.bytes.length !== entry.trace.bytes ||
      sha256Hex(traceFile.bytes) !== entry.trace.sha256
    ) {
      throw new Error(`SID baseline trace "${entry.trace.path}" failed hash/size validation.`)
    }
    let traceRaw: unknown
    try {
      traceRaw = JSON.parse(traceFile.bytes.toString('utf8')) as unknown
    } catch (error) {
      throw new Error(`SID baseline trace "${entry.trace.path}" contains invalid JSON.`, {
        cause: error
      })
    }
    const trace = validateTraceDocument(traceRaw, {
      model,
      traceMode: validated.traceMode,
      frames: validated.frames,
      path: entry.trace.path,
      manifest: entry
    })
    let audio: { path: string; sha256: string; bytes: number; metrics: SidAudioMetrics } | null =
      null
    if (includeAudio && entry.audio !== null) {
      const audioFile = await readConfinedRegularFile(
        store,
        entry.audio.path,
        `SID baseline ${model} audio`
      )
      if (
        audioFile.bytes.length !== entry.audio.bytes ||
        sha256Hex(audioFile.bytes) !== entry.audio.sha256
      ) {
        throw new Error(`SID baseline audio "${entry.audio.path}" failed hash/size validation.`)
      }
      let metrics: SidAudioMetrics
      try {
        metrics = analyzeSidCompareAudio(audioFile.bytes, {
          frames: validated.frames,
          refreshHz: profile.refreshHz
        })
      } catch (error) {
        throw new Error(
          `SID baseline audio "${entry.audio.path}" is not a valid PCM WAV: ${sentence(errorMessage(error))}`,
          { cause: error }
        )
      }
      metrics.path = entry.audio.path
      if (
        metrics.format === null ||
        metrics.format.sampleRate !== entry.audio.sampleRate ||
        metrics.format.channels !== entry.audio.channels ||
        metrics.format.bits !== entry.audio.bits ||
        metrics.sampleFrames !== entry.audio.sampleFrames ||
        Math.abs((metrics.actualSeconds ?? 0) - entry.audio.seconds) > 1e-6 ||
        Math.abs((metrics.nominalSeconds ?? 0) - entry.audio.nominalSeconds) > 1e-6 ||
        Math.abs((metrics.peak ?? 0) - entry.audio.peak) > 1e-6 ||
        Math.abs((metrics.rms ?? 0) - entry.audio.rms) > 1e-6
      ) {
        throw new Error(
          `SID baseline audio "${entry.audio.path}" metrics do not match the manifest.`
        )
      }
      audio = {
        path: entry.audio.path,
        sha256: entry.audio.sha256,
        bytes: entry.audio.bytes,
        metrics
      }
    }
    models[model] = {
      trace: {
        path: entry.trace.path,
        sha256: entry.trace.sha256,
        bytes: entry.trace.bytes,
        eventCount: entry.trace.eventCount,
        complete: entry.trace.complete,
        events: trace.events,
        interruptions: trace.interruptions,
        risks: trace.risks
      },
      audio
    }
  }
  return { prgPath: pinned.path, prgBytes: pinned.bytes, models }
}

/** Load one baseline and all required artifacts for compare preflight. */
export async function loadSidBaselineForCompare(
  store: ArtifactStore,
  name: string,
  options: {
    selectedModels?: SidCompareModel[]
    includeAudio?: boolean
  } = {}
): Promise<LoadedSidBaseline> {
  const { manifest, manifestRef } = await loadSidBaselineManifest(store, name)
  const selected =
    options.selectedModels !== undefined
      ? canonicalModels(options.selectedModels)
      : (SID_COMPARE_MODELS.filter(
          (model) => manifest.models[model] !== undefined
        ) as SidCompareModel[])
  const includeAudio = options.includeAudio ?? true
  if (includeAudio) {
    for (const model of selected) {
      const entry = manifest.models[model]
      if (entry === undefined) {
        throw new Error(`SID baseline "${name}" has no stored model "${model}".`)
      }
      if (entry.audio === null) {
        throw new Error(
          `SID compare includeAudio:true requires baseline audio for model "${model}", but baseline "${name}" has no audio for that model.`
        )
      }
    }
  }
  const artifacts = await validateSidBaselineArtifacts(store, manifest, {
    selectedModels: selected,
    includeAudio
  })
  const models: Record<string, LoadedSidBaselineModel> = {}
  for (const model of selected) {
    const entry = artifacts.models[model]!
    models[model] = {
      trace: {
        path: entry.trace.path,
        sha256: entry.trace.sha256,
        bytes: entry.trace.bytes,
        eventCount: entry.trace.eventCount,
        complete: entry.trace.complete,
        events: entry.trace.events,
        interruptions: entry.trace.interruptions,
        risks: entry.trace.risks
      },
      audio: entry.audio
    }
  }
  return {
    manifest,
    manifestRef,
    prgPath: artifacts.prgPath,
    prgBytes: artifacts.prgBytes,
    models
  }
}

function withDefaultAction(raw: unknown, action: SidCompareAction): unknown {
  if (isRecord(raw) && raw.action === undefined) return { ...raw, action }
  return raw
}

function assertPermission(
  deps: SidCompareActionDeps,
  permission: ToolPermission,
  action: string,
  flag: string
): void {
  if (deps.permissions.has(permission)) return
  const message =
    permission === 'emulator-control'
      ? ' requires the emulator-control permission; start the server with --emulator-control or --agent.'
      : permission === 'emulator-write'
        ? ' requires the emulator-write permission; start the server with --full or --agent.'
        : ' requires the write permission; start the server with --project-write.'
  void flag
  throw new Error(`SID compare ${action}${message}`)
}

function entryAddressFor(
  identity: BuildIdentity,
  labels: Record<string, number>
): number | undefined {
  if (identity.entryFile.toLowerCase().endsWith('.bas')) return identity.entryAddress
  if (identity.entryAddress !== undefined) return identity.entryAddress
  if (labels.main !== undefined) return labels.main
  const first = Object.keys(labels)[0]
  return first === undefined ? undefined : labels[first]
}

async function resolveSourceBuild(
  request: NormalizedSidCompareRequest,
  deps: SidCompareActionDeps,
  action: string
): Promise<{
  identity: BuildIdentity
  prgPath: string
  labels: Record<string, number>
  runAddress: number
}> {
  let identity: BuildIdentity
  if (request.source === 'running') {
    if (!deps.primary?.live || deps.primary.runningBuild === undefined) {
      throw new Error(
        `SID compare ${action} source "running" requires a live primary session with a verified running build identity; call run or start first.`
      )
    }
    identity = deps.primary.runningBuild
  } else if (request.source === 'build_id') {
    if (request.buildId === undefined) {
      throw new Error(`SID compare ${action} source "build_id" requires buildId.`)
    }
    try {
      identity = await readBuildManifest(deps.store, request.buildId)
    } catch (error) {
      throw new Error(sentence(errorMessage(error)), { cause: error })
    }
  } else {
    const build = deps.lastBuild
    const candidate = build?.ok === true ? build.artifacts.build : undefined
    if (candidate === undefined) {
      throw new Error(
        `SID compare ${action} source "last_build" requires a successful last build with a verified build identity; build the project first.`
      )
    }
    identity = candidate
  }
  let verified: { prgPath: string; labels: Record<string, number> }
  try {
    verified = await verifyBuildArtifact(deps.store, identity)
  } catch (error) {
    throw new Error(sentence(errorMessage(error)), { cause: error })
  }
  const runAddress = entryAddressFor(identity, verified.labels)
  if (runAddress === undefined) {
    throw new Error(
      `Could not determine a run address for build "${identity.buildId}"; set an entryAddress or main label.`
    )
  }
  return { identity, prgPath: verified.prgPath, labels: verified.labels, runAddress }
}

/** Save one baseline atomically with verified pinned PRG, trace and optional audio. */
export async function saveSidBaseline(
  rawRequest: unknown,
  deps: SidCompareActionDeps
): Promise<SaveSidBaselineResult> {
  const request = validateSidCompareRequest(withDefaultAction(rawRequest, 'save_baseline'))
  if (request.action !== 'save_baseline') {
    throw new Error('saveSidBaseline requires action "save_baseline".')
  }
  assertPermission(deps, 'emulator-control', 'save_baseline', '--emulator-control')
  if (request.includeAudio) {
    assertPermission(deps, 'emulator-write', 'save_baseline', '--full')
  }
  const name = request.name ?? request.baseline
  if (name === undefined) throw new Error('SID compare save_baseline requires name or baseline.')
  const resolved = await resolveSourceBuild(request, deps, 'save_baseline')
  const { identity, prgPath, runAddress } = resolved
  if (identity.machine !== 'c64') {
    throw new Error(
      `SID compare verified PRG baseline storage is only supported on c64; ${identity.machine} is not supported.`
    )
  }
  if (deps.videoStandard !== 'PAL' && deps.videoStandard !== 'NTSC') {
    throw new Error('SID compare videoStandard must be "PAL" or "NTSC".')
  }
  const videoStandard = deps.videoStandard
  const profile = machineProfile(identity.machine, videoStandard)
  if (profile.linesPerFrame === null || profile.refreshHz === null) {
    throw new Error(`SID compare requires known SID raster geometry for ${identity.machine}.`)
  }
  validateSidSamplingForStandard(request, {
    videoStandard,
    linesPerFrame: profile.linesPerFrame
  })
  if (request.traceMode === 'writes' && request.sampleMode !== null) {
    throw new Error('SID compare sampleMode is only valid for traceMode "samples".')
  }
  if (request.traceMode === 'samples') {
    if (
      request.sampleMode === null ||
      request.sampleEvery === null ||
      request.voices === null ||
      request.maxEvents === null
    ) {
      throw new Error('SID compare samples mode requires resolved sampling metadata.')
    }
  }

  const storeRoot = resolve(deps.store.root)
  const benchmarksDir = join(storeRoot, 'benchmarks')
  const finalManifestAbs = join(storeRoot, ...manifestPathFor(name).split('/'))
  const finalDirAbs = join(storeRoot, ...baselineDirPathFor(name).split('/'))
  const benchmarksInfo = await lstatIfExists(benchmarksDir)
  if (benchmarksInfo) {
    if (benchmarksInfo.isSymbolicLink() || !benchmarksInfo.isDirectory()) {
      throw new Error('The benchmarks artifact path uses a symlink or is not a directory.')
    }
  }
  const existingManifest = await lstatIfExists(finalManifestAbs)
  const existingDir = await lstatIfExists(finalDirAbs)
  if (existingManifest || existingDir) {
    if (!request.force) {
      throw new Error(
        `SID compare baseline "${name}" already exists; set force:true to replace it atomically.`
      )
    }
    if (existingManifest && (existingManifest.isSymbolicLink() || !existingManifest.isFile())) {
      throw new Error(
        `SID compare baseline manifest "${manifestPathFor(name)}" is a symlink or not a regular file.`
      )
    }
    if (existingDir && (existingDir.isSymbolicLink() || !existingDir.isDirectory())) {
      throw new Error(
        `SID compare baseline directory "${baselineDirPathFor(name)}" is a symlink or not a directory.`
      )
    }
  }

  const verifiedPrg = await readFile(prgPath)
  if (verifiedPrg.length !== identity.prgBytes || sha256Hex(verifiedPrg) !== identity.prgSha256) {
    throw new Error(`The verified PRG at "${prgPath}" does not match build "${identity.buildId}".`)
  }
  const prgHeader = verifiedPrg.length >= 2 ? verifiedPrg.readUInt16LE(0) : -1
  if (prgHeader !== identity.loadAddress) {
    throw new Error(`The verified PRG at "${prgPath}" has an unexpected load address.`)
  }

  const warnings: string[] = []
  let stageDir: string | undefined
  let tempManifest: string | undefined
  let backupDir: string | undefined
  let backupManifest: string | undefined
  const originalAudioOutputs = new Set<string>()
  let operationFailure: unknown
  let committedDir = false
  let committedManifest = false
  let finalManifestResult: { path: string; sha256: string; bytes: number } | undefined
  let modelResults: SaveSidBaselineResult['baseline']['models'] = {}

  try {
    deps.store.ensureKind('benchmarks')
    await chmod(benchmarksDir, 0o700).catch(() => undefined)
    stageDir = join(benchmarksDir, artifactTempName('tmp'))
    tempManifest = join(benchmarksDir, artifactTempName('tmp', '.json'))
    await mkdir(stageDir, { mode: 0o700 })
    await chmod(stageDir, 0o700).catch(() => undefined)
    const stagedPrgPath = join(stageDir, 'prg.bin')
    await writeFile(stagedPrgPath, verifiedPrg, { mode: 0o600 })
    await chmod(stagedPrgPath, 0o600).catch(() => undefined)

    const signal = deps.signal ?? new AbortController().signal
    const wallClock = deps.wallClock ?? Date.now
    const captureTrace = deps.captureTrace ?? captureSidModelTrace
    const recordAudio = deps.recordAudio ?? recordSidAudioFromPrg
    const audioDeps: AudioDeps = {
      machine: identity.machine,
      videoStandard,
      snapshotPath: '',
      spawnVice: deps.spawnVice ?? spawnViceProcess,
      connect: deps.connect ?? defaultAudioConnect,
      store: deps.store
    }
    const manifestModels: SidCompareManifest['models'] = {}
    const modelResultsForResponse: SaveSidBaselineResult['baseline']['models'] = {}
    for (const model of request.models) {
      const modelDir = join(stageDir, model)
      await mkdir(modelDir, { mode: 0o700 })
      await chmod(modelDir, 0o700).catch(() => undefined)
      const capture = await captureTrace({
        model,
        source: 'baseline',
        baselinePrg: stagedPrgPath,
        runAddress,
        machine: identity.machine,
        videoStandard,
        frames: request.frames,
        traceMode: request.traceMode,
        ...(request.traceMode === 'samples'
          ? {
              sampleMode: request.sampleMode as SidSampleMode,
              sampleEvery: request.sampleEvery as number,
              voices: request.voices as SidVoiceSelection,
              maxEvents: request.maxEvents as number
            }
          : {}),
        detectInterruptions: request.detectInterruptions,
        maxWriteEvents: request.maxWriteEvents,
        timeoutMs: request.timeoutMs,
        signal,
        deadline: createWallDeadline(request.timeoutMs, wallClock)
      })
      if (capture.error !== null || !capture.complete) {
        throw new Error(
          `SID baseline capture for model "${model}" failed: ${capture.error?.message ?? 'trace capture was incomplete.'}`
        )
      }
      if (capture.model !== model) {
        throw new Error(
          `SID baseline capture returned model "${capture.model}" instead of "${model}".`
        )
      }
      if (capture.eventCount !== capture.events.length) {
        throw new Error(
          `SID baseline capture for model "${model}" eventCount does not match its events array.`
        )
      }
      const captureLabel = `SID baseline capture for model "${model}"`
      validateTraceEvents(capture.events, request.traceMode, `${captureLabel} events`)
      validateTraceRisks(capture.risks, `${captureLabel} risks`)
      validateTraceInterruptions(capture.interruptions, `${captureLabel} interruptions`)
      const traceBytes = serializeTraceDocument({
        model,
        traceMode: request.traceMode,
        frames: request.frames,
        complete: capture.complete,
        events: capture.events,
        interruptions: capture.interruptions,
        risks: capture.risks
      })
      const traceRel = tracePathFor(name, model)
      const traceAbs = join(stageDir, model, 'trace.json')
      await writeFile(traceAbs, traceBytes, { mode: 0o600 })
      await chmod(traceAbs, 0o600).catch(() => undefined)
      const traceSha = sha256Hex(traceBytes)
      let audioManifest: SidCompareManifest['models'][string]['audio'] = null
      let audioResponse: SaveSidBaselineResult['baseline']['models'][string]['audio'] = null
      if (request.includeAudio) {
        const audioResult = await recordAudio(audioDeps, {
          prgPath: stagedPrgPath,
          runAddress,
          machine: identity.machine,
          videoStandard,
          sidModel: model,
          frames: request.frames
        })
        originalAudioOutputs.add(audioResult.path)
        const wavBytes = await readFile(audioResult.path)
        const metrics = analyzeSidCompareAudio(wavBytes, {
          frames: request.frames,
          refreshHz: profile.refreshHz
        })
        if (metrics.incomplete) {
          throw new Error(
            `SID baseline audio for model "${model}" is incomplete: ${metrics.incompleteReason ?? 'preamble was negative.'}`
          )
        }
        if (
          metrics.format === null ||
          metrics.actualSeconds === null ||
          metrics.nominalSeconds === null ||
          metrics.sampleFrames === null ||
          metrics.peak === null ||
          metrics.rms === null
        ) {
          throw new Error(`SID baseline audio for model "${model}" has incomplete metrics.`)
        }
        const audioAbs = join(stageDir, model, 'audio.wav')
        await writeFile(audioAbs, wavBytes, { mode: 0o600 })
        await chmod(audioAbs, 0o600).catch(() => undefined)
        const audioRel = audioPathFor(name, model)
        const wavSha = sha256Hex(wavBytes)
        audioManifest = {
          path: audioRel,
          sha256: wavSha,
          bytes: wavBytes.length,
          seconds: metrics.actualSeconds,
          nominalSeconds: metrics.nominalSeconds,
          sampleRate: metrics.format.sampleRate,
          channels: metrics.format.channels,
          bits: metrics.format.bits,
          sampleFrames: metrics.sampleFrames,
          peak: metrics.peak,
          rms: metrics.rms
        }
        audioResponse = {
          path: audioRel,
          sha256: wavSha,
          bytes: wavBytes.length,
          seconds: metrics.actualSeconds,
          nominalSeconds: metrics.nominalSeconds,
          sampleFrames: metrics.sampleFrames,
          peak: metrics.peak,
          rms: metrics.rms
        }
        await rm(audioResult.path, { force: true }).catch(() => undefined)
        originalAudioOutputs.delete(audioResult.path)
      }
      manifestModels[model] = {
        sidModelRaw: capture.sidModelRaw,
        sidEngine: capture.sidEngine,
        resid: capture.resid,
        traceMode: request.traceMode,
        sampleMode: request.traceMode === 'samples' ? request.sampleMode : null,
        sampleEvery: request.traceMode === 'samples' ? request.sampleEvery : null,
        voices: request.traceMode === 'samples' ? request.voices : null,
        detectInterruptions: request.detectInterruptions,
        maxEvents: request.traceMode === 'samples' ? request.maxEvents : null,
        frames: request.frames,
        trace: {
          path: traceRel,
          sha256: traceSha,
          bytes: traceBytes.length,
          eventCount: capture.eventCount,
          complete: capture.complete
        },
        audio: audioManifest
      }
      modelResultsForResponse[model] = {
        trace: {
          path: traceRel,
          sha256: traceSha,
          bytes: traceBytes.length,
          eventCount: capture.eventCount,
          complete: capture.complete
        },
        audio: audioResponse
      }
    }
    modelResults = modelResultsForResponse
    const viceVersion = await resolveViceVersion(deps, identity.machine)
    const createdAt = (deps.now?.() ?? new Date()).toISOString()
    const manifest: SidCompareManifest = {
      schemaVersion: 1,
      kind: 'sid_compare_baseline',
      name,
      createdAt,
      serverVersion: deps.serverVersion,
      build: identity,
      pinnedPrg: {
        path: prgPathFor(name),
        sha256: identity.prgSha256,
        bytes: identity.prgBytes,
        loadAddress: identity.loadAddress,
        runAddress
      },
      viceVersion,
      machine: identity.machine,
      videoStandard,
      models: manifestModels,
      tolerances: request.tolerances,
      rules: request.rules,
      frames: request.frames,
      traceMode: request.traceMode
    }
    validateSidBaselineManifest(manifest)
    const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    await writeFile(tempManifest, manifestBytes, { mode: 0o600 })
    await chmod(tempManifest, 0o600).catch(() => undefined)

    try {
      if (request.force) {
        if (existingDir) {
          backupDir = join(benchmarksDir, artifactTempName('bak'))
          await rename(finalDirAbs, backupDir)
        }
        if (existingManifest) {
          backupManifest = join(benchmarksDir, artifactTempName('bak', '.json'))
          await rename(finalManifestAbs, backupManifest)
        }
      }
      await rename(stageDir, finalDirAbs)
      stageDir = undefined
      committedDir = true
      await rename(tempManifest, finalManifestAbs)
      tempManifest = undefined
      committedManifest = true
      finalManifestResult = {
        path: manifestPathFor(name),
        sha256: sha256Hex(manifestBytes),
        bytes: manifestBytes.length
      }
    } catch (commitError) {
      const rollbackIssues: string[] = []
      if (committedManifest) {
        await rm(finalManifestAbs, { force: true }).catch((error) => {
          rollbackIssues.push(`could not remove new manifest: ${errorMessage(error)}`)
        })
        committedManifest = false
      }
      if (committedDir) {
        await rm(finalDirAbs, { recursive: true, force: true }).catch((error) => {
          rollbackIssues.push(`could not remove new directory: ${errorMessage(error)}`)
        })
        committedDir = false
      }
      if (backupManifest !== undefined) {
        try {
          await rename(backupManifest, finalManifestAbs)
          backupManifest = undefined
        } catch (error) {
          rollbackIssues.push(
            `could not restore manifest backup "${backupManifest}": ${errorMessage(error)}`
          )
        }
      }
      if (backupDir !== undefined) {
        try {
          await rename(backupDir, finalDirAbs)
          backupDir = undefined
        } catch (error) {
          rollbackIssues.push(
            `could not restore directory backup "${backupDir}": ${errorMessage(error)}`
          )
        }
      }
      if (rollbackIssues.length > 0) {
        throw new Error(
          `SID compare baseline commit failed: ${sentence(errorMessage(commitError))} Rollback failed: ${rollbackIssues.join('; ')}`,
          { cause: commitError }
        )
      }
      throw commitError
    }
    if (backupDir !== undefined) {
      await rm(backupDir, { recursive: true, force: true }).catch((error) => {
        warnings.push(
          `SID compare baseline backup "${backupDir}" could not be removed: ${errorMessage(error)}`
        )
      })
      backupDir = undefined
    }
    if (backupManifest !== undefined) {
      await rm(backupManifest, { force: true }).catch((error) => {
        warnings.push(
          `SID compare baseline backup "${backupManifest}" could not be removed: ${errorMessage(error)}`
        )
      })
      backupManifest = undefined
    }
  } catch (error) {
    operationFailure = error
  } finally {
    const cleanupIssues: string[] = []
    const safeRm = async (
      label: string,
      path: string | undefined,
      recursive: boolean
    ): Promise<void> => {
      if (path === undefined) return
      try {
        await rm(path, { recursive, force: true })
      } catch (error) {
        cleanupIssues.push(`${label}: ${sentence(errorMessage(error))}`)
      }
    }
    await safeRm('staging directory', stageDir, true)
    await safeRm('temporary manifest', tempManifest, false)
    for (const audioPath of originalAudioOutputs) {
      await safeRm('temporary audio', audioPath, false)
    }
    if (operationFailure !== undefined) {
      // If commit failed before restoring backups, they remain for manual recovery.
      if (cleanupIssues.length > 0) {
        operationFailure = new Error(
          `${sentence(errorMessage(operationFailure))} Cleanup failed: ${cleanupIssues.join('; ')}`,
          { cause: operationFailure }
        )
      }
    } else if (cleanupIssues.length > 0) {
      warnings.push(`SID compare baseline cleanup failed: ${cleanupIssues.join('; ')}`)
    }
  }
  if (operationFailure !== undefined) throw operationFailure
  if (finalManifestResult === undefined) {
    throw new Error('SID compare baseline save did not produce a manifest.')
  }
  return {
    action: 'save_baseline',
    ok: true,
    name,
    models: request.models,
    frames: request.frames,
    sampling: {
      sampleMode: request.traceMode === 'samples' ? request.sampleMode : null,
      sampleEvery: request.traceMode === 'samples' ? request.sampleEvery : null,
      voices: request.traceMode === 'samples' ? request.voices : null,
      detectInterruptions: request.detectInterruptions,
      maxEvents: request.traceMode === 'samples' ? request.maxEvents : null
    },
    build: identity,
    baseline: {
      manifest: finalManifestResult,
      prg: {
        path: prgPathFor(name),
        sha256: identity.prgSha256,
        bytes: identity.prgBytes
      },
      models: modelResults
    },
    warnings
  }
}

/** List valid SID baselines in the artifact store without spawning VICE. */
export async function listSidBaselines(
  rawRequest: unknown,
  deps: SidCompareActionDeps
): Promise<ListSidBaselinesResult> {
  const request = validateSidCompareRequest(withDefaultAction(rawRequest, 'list'))
  if (request.action !== 'list') {
    throw new Error('listSidBaselines requires action "list".')
  }
  assertPermission(deps, 'emulator-control', 'list', '--emulator-control')
  const filter = request.name ?? request.baseline
  const benchmarksDir = join(resolve(deps.store.root), 'benchmarks')
  const info = await lstatIfExists(benchmarksDir)
  if (!info) return { action: 'list', ok: true, baselines: [], warnings: [] }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error('The benchmarks artifact path uses a symlink or is not a directory.')
  }
  const entries = await readdir(benchmarksDir, { withFileTypes: true })
  const warnings: string[] = []
  const baselines: ListSidBaselinesResult['baselines'] = []
  for (const entry of entries) {
    const match = /^sid-(.+)\.json$/.exec(entry.name)
    if (!match) continue
    const name = match[1]!
    if (filter !== undefined && name !== filter) continue
    const relative = manifestPathFor(name)
    try {
      if (!NAME_PATTERN.test(name)) {
        throw new Error('baseline file name is not a valid baseline name')
      }
      const loaded = await loadSidBaselineManifest(deps.store, name)
      const manifest = loaded.manifest
      await validateSidBaselineArtifacts(deps.store, manifest, {
        selectedModels: SID_COMPARE_MODELS.filter(
          (model) => manifest.models[model] !== undefined
        ) as SidCompareModel[],
        includeAudio: true
      })
      const modelNames = SID_COMPARE_MODELS.filter(
        (model) => manifest.models[model] !== undefined
      ) as SidCompareModel[]
      const firstModel = manifest.models[modelNames[0]!]!
      const traces: Record<string, string> = {}
      const audio: Record<string, string | null> = {}
      for (const model of modelNames) {
        const entryModel = manifest.models[model]!
        traces[model] = entryModel.trace.path
        audio[model] = entryModel.audio?.path ?? null
      }
      baselines.push({
        name: manifest.name,
        buildId: manifest.build.buildId,
        build: manifest.build,
        frames: manifest.frames,
        traceMode: manifest.traceMode,
        sampling: {
          sampleMode: firstModel.sampleMode,
          sampleEvery: firstModel.sampleEvery,
          voices: firstModel.voices,
          detectInterruptions: firstModel.detectInterruptions,
          maxEvents: firstModel.maxEvents
        },
        models: modelNames,
        viceVersion: manifest.viceVersion,
        machine: manifest.machine,
        videoStandard: manifest.videoStandard,
        createdAt: manifest.createdAt,
        artifactPaths: {
          manifest: relative,
          prg: manifest.pinnedPrg.path,
          traces,
          audio
        }
      })
    } catch (error) {
      warnings.push(`Skipping SID baseline "${relative}": ${sentence(errorMessage(error))}`)
    }
  }
  baselines.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
  return { action: 'list', ok: true, baselines, warnings }
}

/** Delete one baseline manifest and its owned directory atomically after preflight. */
export async function deleteSidBaseline(
  rawRequest: unknown,
  deps: SidCompareActionDeps
): Promise<DeleteSidBaselineResult> {
  const request = validateSidCompareRequest(withDefaultAction(rawRequest, 'delete'))
  if (request.action !== 'delete') {
    throw new Error('deleteSidBaseline requires action "delete".')
  }
  assertPermission(deps, 'emulator-control', 'delete', '--emulator-control')
  assertPermission(deps, 'write', 'delete', '--project-write')
  const name = request.name ?? request.baseline
  if (name === undefined) throw new Error('SID compare delete requires name or baseline.')
  const { manifest, manifestRef } = await loadSidBaselineManifest(deps.store, name)
  const storeRoot = resolve(deps.store.root)
  const benchmarksDir = join(storeRoot, 'benchmarks')
  const manifestAbs = artifactAbs(deps.store, manifestPathFor(name))
  const dirAbs = artifactAbs(deps.store, baselineDirPathFor(name))
  await assertNoSymlinkComponents(storeRoot, manifestAbs, 'SID baseline manifest')
  await assertNoSymlinkComponents(storeRoot, dirAbs, 'SID baseline directory')
  const manifestInfo = await lstatIfExists(manifestAbs)
  const dirInfo = await lstatIfExists(dirAbs)
  if (!manifestInfo || manifestInfo.isSymbolicLink() || !manifestInfo.isFile()) {
    throw new Error(
      `SID baseline manifest "${manifestPathFor(name)}" is missing or not a regular file.`
    )
  }
  if (!dirInfo || dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
    throw new Error(
      `SID baseline directory "${baselineDirPathFor(name)}" is missing or not a directory.`
    )
  }
  const ownedFiles: Array<{ relative: string; absolute: string; bytes: number }> = []
  const addOwned = async (relative: string, label: string): Promise<void> => {
    confinedArtifactPath(relative, label)
    const absolute = artifactAbs(deps.store, relative)
    await assertNoSymlinkComponents(storeRoot, absolute, label)
    const info = await lstatIfExists(absolute)
    if (!info) throw new Error(`${label} "${relative}" is missing.`)
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new Error(`${label} "${relative}" is a symlink or not a regular file.`)
    }
    ownedFiles.push({ relative, absolute, bytes: Number(info.size) })
  }
  ownedFiles.push({
    relative: manifestRef.path,
    absolute: manifestAbs,
    bytes: Number(manifestInfo.size)
  })
  await addOwned(manifest.pinnedPrg.path, 'SID baseline pinned PRG')
  for (const model of SID_COMPARE_MODELS) {
    const entry = manifest.models[model]
    if (entry === undefined) continue
    await addOwned(entry.trace.path, `SID baseline ${model} trace`)
    if (entry.audio !== null) {
      await addOwned(entry.audio.path, `SID baseline ${model} audio`)
    }
  }
  const removed = ownedFiles.map((entry) => ({ path: entry.relative, bytes: entry.bytes }))
  const trashManifest = join(benchmarksDir, artifactTempName('del', '.json'))
  const trashDir = join(benchmarksDir, artifactTempName('del'))
  await rename(manifestAbs, trashManifest)
  try {
    await rename(dirAbs, trashDir)
  } catch (error) {
    try {
      await rename(trashManifest, manifestAbs)
    } catch (restoreError) {
      throw new Error(
        `SID compare delete could not move baseline directory "${baselineDirPathFor(name)}" and could not restore the manifest: ${sentence(errorMessage(restoreError))}`,
        { cause: restoreError }
      )
    }
    throw new Error(
      `SID compare delete could not move baseline directory "${baselineDirPathFor(name)}": ${sentence(errorMessage(error))}`,
      { cause: error }
    )
  }
  const cleanupIssues: string[] = []
  try {
    await rm(trashDir, { recursive: true, force: true })
  } catch (error) {
    cleanupIssues.push(
      `could not remove trash directory "${trashDir}": ${sentence(errorMessage(error))}`
    )
  }
  try {
    await rm(trashManifest, { force: true })
  } catch (error) {
    cleanupIssues.push(
      `could not remove trash manifest "${trashManifest}": ${sentence(errorMessage(error))}`
    )
  }
  if (cleanupIssues.length > 0) {
    throw new Error(`SID compare delete failed cleanup: ${cleanupIssues.join('; ')}`)
  }
  return { action: 'delete', ok: true, name, removed, warnings: [] }
}
