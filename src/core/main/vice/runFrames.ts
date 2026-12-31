// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import type { ToolPermission } from '../../shared/ai'
import { normaliseRegisters } from '../../shared/registers'
import type { BuildIdentity, BuildResult, MachineId } from '../../shared/types'
import type { ArtifactStore } from './artifacts'
import { readBuildManifest, verifyBuildArtifact } from './buildStore'
import {
  abortCause,
  CLEANUP_GRACE_MS,
  createWallDeadline,
  isRunAbortedError,
  raceAbort,
  runBoundedCleanup,
  throwIfAborted
} from './cancellation'
import { deleteOwnedCheckpoint, supportsRunToEntry } from './checkpoints'
import type { ViceRegisterMap } from './client'
import type { JoystickOptions, JoystickResult, PrimaryPauseState, TimingSnapshot } from './control'
import { normalizeCpuFlags } from './cpuFlags'
import type { FrameAdvanceOptions, FrameAdvanceResult } from './frames'
import { findViceBinary } from './discovery'
import { machineProfile, type MachineProfile, type VideoStandard } from './machineProfiles'
import { hashMemoryRange, type MemorySpaceReader, type MemorySpaceSelector } from './memorySpaces'
import { preflightProjectPath, writeProjectExport } from './projectExport'
import { readReplayArtifact, validateReplayId, type ReplayEvent } from './replay'
import {
  expandReplayEvents,
  MAX_EXPANDED_REPLAY_EVENTS,
  MAX_REPLAY_JSON_BYTES,
  type ExpandedReplayEvent
} from './replayEvents'
import { generateRunId, type ReportManifestCore } from './reportManifest'
import {
  createRunFramesChecks,
  createRunFramesInvariants,
  resolveProgressCadence,
  resolveTickCounterAddress,
  type RunFramesCheckHost,
  type RunFramesChecksEvaluator,
  type RunFramesChecksInput,
  type RunFramesChecksSummary,
  type RunFramesFailure,
  type RunFramesInvariantEvaluator,
  type RunFramesInvariantHost,
  type RunFramesInvariantInput,
  type RunFramesInvariantsSummary,
  type RunFramesTickInvariant
} from './runFramesModel'
import {
  applyTrialInput,
  copyVerifiedSnapshotForWorkers,
  createReportProgressWriter,
  queryPrimaryWarp,
  releaseAllInputs,
  setPrimaryWarp,
  validateSnapshotViceCompatibility,
  type ProgressWriter
} from './scalePrimitives'
import type { CheckpointOptions } from './client'
import type { ViceSessionStartOptions } from './session'
import { prepareSnapshot, restorePreparedSnapshot, type PreparedSnapshot } from './snapshot'

export const MAX_RUN_FRAMES = 1_000_000
export const MAX_RUN_FRAMES_MEMORY_WRITES = 16
export const MAX_RUN_FRAMES_MEMORY_WRITE_BYTES = 4096
export const MAX_RUN_FRAMES_MEMORY_TOTAL_BYTES = 65536
export const DEFAULT_RUN_FRAMES_BOUNDARY_LINE = 250
export const DEFAULT_RUN_FRAMES_PROGRESS_EVERY = 1000
export const MIN_RUN_FRAMES_TIMEOUT_MS = 1000
export const MAX_RUN_FRAMES_TIMEOUT_MS = 3_600_000
const MAX_REPORT_NAME_LENGTH = 80
const REPORT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/
const MAX_RUN_FRAMES_CHUNK = 1000
const SAFE_REQUEST_FIELDS = [
  'target',
  'source',
  'buildId',
  'snapshot',
  'allowViceVersionMismatch',
  'frames',
  'boundaryLine',
  'align',
  'warp',
  'resume',
  'timeoutMs',
  'progressEveryFrames',
  'input',
  'memoryWrites',
  'checks',
  'invariants',
  'includeReport',
  'reportName',
  'exportPath',
  'overwrite'
] as const

export type RunFramesTarget = 'isolated' | 'primary'
export type RunFramesSource = 'last_build' | 'running' | 'build_id'
export type RunFramesStatus = 'completed' | 'failed' | 'timeout' | 'cancelled'

export interface RunFramesMemoryWrite {
  address: number
  bytes: number[]
}

export interface RunFramesRequest {
  target: RunFramesTarget
  source?: RunFramesSource
  buildId?: string
  snapshot?: string
  allowViceVersionMismatch?: boolean
  frames: number
  boundaryLine: number
  align: boolean
  warp: boolean
  resume: boolean
  timeoutMs: number
  progressEveryFrames: number
  input?: { events?: ReplayEvent[]; replayId?: string }
  memoryWrites?: RunFramesMemoryWrite[]
  checks?: RunFramesChecksInput
  invariants?: RunFramesInvariantInput
  includeReport: boolean
  reportName?: string
  exportPath?: string
  overwrite: boolean
}

export interface RunFramesSessionLike {
  readonly state?: string
  readonly live?: boolean
  readonly textAvailable?: boolean
  readonly checkpoint?: number
  readonly runningBuild?: BuildIdentity
  readonly internalCheckpoints?: { has(id: number): boolean }
  readonly textClient?: {
    command(
      command: string,
      timeoutMs?: number,
      options?: { discardUnsolicited?: boolean }
    ): Promise<string>
  } | null
  textCommand?(
    command: string,
    timeoutMs?: number,
    options?: { discardUnsolicited?: boolean }
  ): Promise<string>
  start(options: ViceSessionStartOptions): Promise<void>
  stop(): Promise<void>
  pause?(): Promise<void>
  run(): Promise<void>
  registers(): Promise<ViceRegisterMap>
  readMemory(start: number, end: number, io?: boolean): Promise<number[]>
  readMemoryBank?(bank: string, start: number, end: number): Promise<Buffer>
  banksAvailable?(): Promise<Array<{ id: number; name: string }>>
  writeMemory?(start: number, bytes: Buffer): Promise<void>
  runToEntry?(timeoutMs?: number): Promise<{ pc: number; registers: ViceRegisterMap }>
  createInternalCheckpoint?(
    owner: Parameters<typeof deleteOwnedCheckpoint>[1],
    options: CheckpointOptions,
    options2?: { rearmable?: boolean; meta?: Record<string, unknown> }
  ): Promise<number>
  deleteInternalCheckpoint?(
    checkpoint: number,
    owner: Parameters<typeof deleteOwnedCheckpoint>[1]
  ): Promise<void>
  setCheckpoint?(options: CheckpointOptions): Promise<number>
  removeBreakpoint?(checkpoint: number): Promise<void>
  setCondition?(checkpoint: number, expression: string): Promise<void>
  waitForStop?(timeoutMs?: number): Promise<{ pc: number; checkpoint?: number }>
  getViceInfo?(): Promise<{ version: [number, number, number, number] }>
  setRunningBuildState?(build: BuildIdentity | undefined): void
  clearKnownCheckpoints?(): Promise<number>
  rearmKnownCheckpoints?(
    known: unknown,
    options?: { rollback?: boolean }
  ): Promise<{ rearmed: number; failed: number }>
  snapshotKnownCheckpoints?(): {
    breakpoints: unknown[]
    watchpoints: unknown[]
    internal?: unknown[]
  }
  undumpSnapshot?(filename: string): Promise<number>
}

export interface RunFramesControlLike {
  frameAdvance(options: FrameAdvanceOptions): Promise<FrameAdvanceResult>
  timing(): Promise<TimingSnapshot>
  resetEpoch(boundaryLine?: number): Promise<void>
  joystick(options: JoystickOptions): Promise<JoystickResult>
  releaseHeldJoystickInputs?(): Promise<void>
  heldJoystickPortsInUse?(): Array<1 | 2>
  restorePreparedSnapshot?(prepared: PreparedSnapshot): Promise<unknown>
  resetAfterSnapshotRestore?(): Promise<{ resetEpochFailed: boolean }>
  pausePrimary?(): Promise<PrimaryPauseState>
  resumePrimary?(
    state: PrimaryPauseState,
    options: { resume: boolean; succeeded: boolean }
  ): Promise<boolean>
}

export interface RunFramesPrimaryContext {
  live: boolean
  runningBuild?: BuildIdentity
  videoStandard: VideoStandard
  model?: string
  session?: RunFramesSessionLike
  control?: RunFramesControlLike
}

export interface RunFramesDeps {
  store: ArtifactStore
  projectDir: string
  defaultVideoStandard: VideoStandard
  defaultModel?: string
  primary: RunFramesPrimaryContext
  lastBuild?: BuildResult
  serverVersion: string
  permissions: ReadonlySet<ToolPermission>
  createSession: () => RunFramesSessionLike
  createControl: (input: {
    session: RunFramesSessionLike
    machine: MachineId
    videoStandard: VideoStandard
    artifacts: ArtifactStore
  }) => RunFramesControlLike
  viceVersion?: (machine: MachineId) => Promise<string> | string
  now?: () => Date
  wallClock?: () => number
  newId?: () => string
  cleanupGraceMs?: number
  compactCapBytes?: number
  withResume?: <T>(fn: () => Promise<T>) => Promise<T>
  signal?: AbortSignal
}

export interface RunFramesResult {
  schemaVersion: 1
  tool: 'run_frames'
  ok: boolean
  status: RunFramesStatus
  target: RunFramesTarget
  build: BuildIdentity
  snapshot: { name?: string; path: string; sha256: string; bytes: number } | null
  machine: MachineId
  videoStandard: VideoStandard
  model?: string
  warpUsed: boolean
  framesRequested: number
  framesAdvanced: number
  aligned: boolean
  timing: {
    from: TimingSnapshot
    to: TimingSnapshot
    cyclesDelta: number
    cyclesPerFrame: number | null
    expectedCycles: number
    cycleDrift: number
  }
  wallMs: number
  emulatedSeconds: number
  speedFactor: number
  inputEventsApplied: number
  checksSummary: RunFramesChecksSummary
  invariantsSummary?: RunFramesInvariantsSummary
  failures: RunFramesFailure[]
  warnings: string[]
  reportPath: string | null
  progressPath: string | null
  exportPath?: string
}

const normalizedRequests = new WeakSet<object>()
const directEventCache = new WeakMap<object, ExpandedReplayEvent[]>()

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function sentence(message: string): string {
  const trimmed = message.trim()
  if (trimmed === '') return 'The run_frames operation failed.'
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`
}

function round6(value: number): number {
  return Math.round((value + Number.EPSILON) * 1_000_000) / 1_000_000
}

function round3(value: number): number {
  return Math.round((value + Number.EPSILON) * 1_000) / 1_000
}

function rejectUnknown(
  record: Record<string, unknown>,
  allowed: readonly string[],
  label: string
): void {
  const allowedSet = new Set(allowed)
  for (const key of Object.keys(record)) {
    if (!allowedSet.has(key)) {
      throw new Error(`${label} has an unknown field "${key}".`)
    }
  }
}

function requireObject(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${label} must be a JSON object.`)
  return value
}

function requireBoolean(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') throw new Error(`${label} must be a boolean.`)
  return value
}

function requireInteger(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${label} must be an integer between ${min} and ${max}.`)
  }
  return value
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${label} must be a non-empty string.`)
  }
  return value
}

/** Default wall budget for a requested frame count. */
export function runFramesTimeoutMs(frames: number): number {
  if (!Number.isInteger(frames) || frames < 1 || frames > MAX_RUN_FRAMES) {
    throw new Error(`Run frames frames must be an integer between 1 and ${MAX_RUN_FRAMES}.`)
  }
  return Math.min(MAX_RUN_FRAMES_TIMEOUT_MS, Math.max(60_000, Math.ceil(frames * 8) + 30_000))
}

function parseHexBytes(value: string, label: string): number[] {
  if (value.length === 0 || value.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(value)) {
    throw new Error(`${label} must be an even-length hexadecimal string.`)
  }
  const bytes: number[] = []
  for (let index = 0; index < value.length; index += 2) {
    bytes.push(Number.parseInt(value.slice(index, index + 2), 16))
  }
  return bytes
}

function normalizeMemoryWrites(raw: unknown): RunFramesMemoryWrite[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_RUN_FRAMES_MEMORY_WRITES) {
    throw new Error(
      `Run frames memoryWrites must be an array of 1 to ${MAX_RUN_FRAMES_MEMORY_WRITES} writes.`
    )
  }
  const writes: RunFramesMemoryWrite[] = []
  let total = 0
  for (const [index, value] of raw.entries()) {
    const label = `Run frames memoryWrites item ${index + 1}`
    const record = requireObject(value, label)
    rejectUnknown(record, ['address', 'bytes'], label)
    const address = requireInteger(record.address, `${label} address`, 0, 0xffff)
    let bytes: number[]
    if (Array.isArray(record.bytes)) {
      bytes = record.bytes.map((entry, byteIndex) =>
        requireInteger(entry, `${label} bytes[${byteIndex}]`, 0, 0xff)
      )
    } else if (typeof record.bytes === 'string') {
      bytes = parseHexBytes(record.bytes, `${label} bytes`)
    } else {
      throw new Error(`${label} bytes must be an array of byte values or a hexadecimal string.`)
    }
    if (bytes.length < 1 || bytes.length > MAX_RUN_FRAMES_MEMORY_WRITE_BYTES) {
      throw new Error(
        `${label} bytes must contain 1 to ${MAX_RUN_FRAMES_MEMORY_WRITE_BYTES} bytes.`
      )
    }
    total += bytes.length
    if (total > MAX_RUN_FRAMES_MEMORY_TOTAL_BYTES) {
      throw new Error(
        `Run frames memoryWrites total ${total} bytes; the combined limit is ${MAX_RUN_FRAMES_MEMORY_TOTAL_BYTES} bytes.`
      )
    }
    if (address + bytes.length - 1 > 0xffff) {
      throw new Error(
        `${label} range at $${address.toString(16).padStart(4, '0')} with ${bytes.length} bytes runs past $ffff; shorten the range or lower the address.`
      )
    }
    writes.push({ address, bytes })
  }
  return writes
}

const KEYBOARD_INPUT_ERROR =
  'Keyboard input events are not supported for run_frames because VICE KEYBOARD_FEED only fills the KERNAL buffer; use joystick events only.'

function validateExpandedTimeline(
  expanded: readonly ExpandedReplayEvent[],
  frames: number,
  label: string
): void {
  if (expanded.some((event) => event.type === 'keyboard')) {
    throw new Error(KEYBOARD_INPUT_ERROR)
  }
  for (const event of expanded) {
    if (event.synthetic === true) {
      if (event.frame < 0 || event.frame > frames) {
        throw new Error(
          `${label} synthetic release frame ${event.frame} must be between 0 and ${frames}.`
        )
      }
      continue
    }
    if (event.frame < 0 || event.frame > frames - 1) {
      throw new Error(
        `${label} event frame ${event.frame} must be between 0 and ${frames - 1} for a ${frames}-frame run.`
      )
    }
  }
}

function expandDirectEvents(events: unknown, frames: number): ExpandedReplayEvent[] {
  if (!Array.isArray(events)) {
    throw new Error('Run frames input events must be an array of replay events.')
  }
  const inputBytes = Buffer.byteLength(JSON.stringify(events), 'utf8')
  if (inputBytes > MAX_REPLAY_JSON_BYTES) {
    throw new Error('Run frames input JSON exceeds the 16 MB limit.')
  }
  const expanded = expandReplayEvents(events as ReplayEvent[], {
    maxFrames: frames,
    schemaVersion: 2,
    maxExpandedEvents: MAX_EXPANDED_REPLAY_EVENTS,
    maxJsonBytes: MAX_REPLAY_JSON_BYTES
  })
  validateExpandedTimeline(expanded, frames, 'Run frames input')
  return expanded
}

function normalizeInput(
  raw: unknown,
  frames: number
): { input: { events?: ReplayEvent[]; replayId?: string }; expanded?: ExpandedReplayEvent[] } {
  const record = requireObject(raw, 'Run frames input')
  rejectUnknown(record, ['events', 'replayId'], 'Run frames input')
  const hasEvents = record.events !== undefined
  const hasReplay = record.replayId !== undefined
  if (hasEvents === hasReplay) {
    throw new Error(
      'Run frames input must contain exactly one of events or replayId; omit input to run without events.'
    )
  }
  if (hasReplay) {
    if (typeof record.replayId !== 'string' || record.replayId.length === 0) {
      throw new Error('Run frames input replayId must be a non-empty safe replay id.')
    }
    let replayId: string
    try {
      replayId = validateReplayId(record.replayId)
    } catch (error) {
      throw new Error(`Run frames input replayId is invalid: ${sentence(errorMessage(error))}`, {
        cause: error
      })
    }
    return { input: { replayId } }
  }
  const expanded = expandDirectEvents(record.events, frames)
  return { input: { events: record.events as ReplayEvent[] }, expanded }
}

function normalizeChecksInput(input: RunFramesChecksInput): RunFramesChecksInput {
  const memory = input.memory?.map((item) => ({ ...item }))
  const assertions = input.assertions?.map((assertion) => {
    if (
      assertion.type === 'register' &&
      assertion.register === 'FL' &&
      assertion.value !== undefined
    ) {
      return { ...assertion, value: normalizeCpuFlags(assertion.value) }
    }
    return { ...assertion }
  })
  return {
    ...(input.everyFrames !== undefined ? { everyFrames: input.everyFrames } : {}),
    ...(memory !== undefined ? { memory } : {}),
    ...(assertions !== undefined ? { assertions } : {})
  }
}

/** Strictly validate and normalize one run_frames request before any I/O or spawn. */
export function parseRunFramesRequest(raw: unknown): RunFramesRequest {
  const record = requireObject(raw, 'Run frames request')
  rejectUnknown(record, SAFE_REQUEST_FIELDS, 'Run frames request')

  if (record.target !== undefined && record.target !== 'isolated' && record.target !== 'primary') {
    throw new Error('Run frames target must be "isolated" or "primary".')
  }
  const target = (record.target ?? 'isolated') as RunFramesTarget

  if (record.frames === undefined) throw new Error('Run frames frames is required.')
  const frames = requireInteger(record.frames, 'Run frames frames', 1, MAX_RUN_FRAMES)

  const boundaryLine =
    record.boundaryLine === undefined
      ? DEFAULT_RUN_FRAMES_BOUNDARY_LINE
      : requireInteger(record.boundaryLine, 'Run frames boundaryLine', 1, 0xffff)
  const align = record.align === undefined ? true : requireBoolean(record.align, 'Run frames align')
  const resume =
    record.resume === undefined ? false : requireBoolean(record.resume, 'Run frames resume')
  if (target === 'isolated' && resume) {
    throw new Error(
      'Run frames resume is only supported for target "primary"; omit resume or use target "primary".'
    )
  }
  const warp =
    record.warp === undefined
      ? target === 'isolated'
      : requireBoolean(record.warp, 'Run frames warp')
  const timeoutMs =
    record.timeoutMs === undefined
      ? runFramesTimeoutMs(frames)
      : requireInteger(
          record.timeoutMs,
          'Run frames timeoutMs',
          MIN_RUN_FRAMES_TIMEOUT_MS,
          MAX_RUN_FRAMES_TIMEOUT_MS
        )

  const includeReport =
    record.includeReport === undefined
      ? false
      : requireBoolean(record.includeReport, 'Run frames includeReport')
  const overwrite =
    record.overwrite === undefined
      ? false
      : requireBoolean(record.overwrite, 'Run frames overwrite')
  if (overwrite && record.exportPath === undefined) {
    throw new Error(
      'Run frames overwrite:true is only supported with exportPath; set exportPath or omit overwrite.'
    )
  }

  let exportPath: string | undefined
  if (record.exportPath !== undefined) {
    const value = requireString(record.exportPath, 'Run frames exportPath')
    if (value.length > 4096)
      throw new Error('Run frames exportPath must be 4096 characters or fewer.')
    if (value.includes('\0')) throw new Error('Run frames exportPath must not contain NUL bytes.')
    if (!/\.json$/i.test(value)) {
      throw new Error('Run frames exportPath must be a project-relative .json path.')
    }
    exportPath = value
  }

  const reportingEnabled = includeReport || exportPath !== undefined
  let reportName: string | undefined
  if (record.reportName !== undefined) {
    if (typeof record.reportName !== 'string') {
      throw new Error('Run frames reportName must be a safe flat name.')
    }
    if (
      record.reportName.length < 1 ||
      record.reportName.length > MAX_REPORT_NAME_LENGTH ||
      !REPORT_NAME_PATTERN.test(record.reportName)
    ) {
      throw new Error(
        `Run frames reportName must be 1-${MAX_REPORT_NAME_LENGTH} characters matching ^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$.`
      )
    }
    if (!reportingEnabled) {
      throw new Error(
        'Run frames reportName requires reporting; set includeReport:true or supply exportPath.'
      )
    }
    reportName = record.reportName
  }

  let snapshot: string | undefined
  if (record.snapshot !== undefined) {
    if (typeof record.snapshot !== 'string' || record.snapshot.length === 0) {
      throw new Error('Run frames snapshot must be a non-empty cache name or .vsf path.')
    }
    if (record.snapshot.length > 4096) {
      throw new Error('Run frames snapshot must be 4096 characters or fewer.')
    }
    if (record.snapshot.includes('\0')) {
      throw new Error('Run frames snapshot must not contain NUL bytes.')
    }
    snapshot = record.snapshot
  }
  if (snapshot !== undefined && target !== 'isolated') {
    throw new Error('Run frames snapshot is only supported for target "isolated".')
  }

  let allowViceVersionMismatch: boolean | undefined
  if (record.allowViceVersionMismatch !== undefined) {
    const value = requireBoolean(
      record.allowViceVersionMismatch,
      'Run frames allowViceVersionMismatch'
    )
    if (snapshot === undefined) {
      throw new Error('Run frames allowViceVersionMismatch is only valid with snapshot.')
    }
    allowViceVersionMismatch = value
  } else if (snapshot !== undefined) {
    allowViceVersionMismatch = false
  }

  let source: RunFramesSource | undefined
  if (record.source !== undefined) {
    if (
      record.source !== 'last_build' &&
      record.source !== 'running' &&
      record.source !== 'build_id'
    ) {
      throw new Error('Run frames source must be "last_build", "running" or "build_id".')
    }
    source = record.source
  }
  let buildId: string | undefined
  if (record.buildId !== undefined) {
    buildId = requireString(record.buildId, 'Run frames buildId')
    if (buildId.length > 128) throw new Error('Run frames buildId must be 128 characters or fewer.')
  }

  if (snapshot !== undefined) {
    if (source !== undefined) {
      throw new Error(
        'Run frames snapshot cannot be combined with source; omit source when snapshot is supplied.'
      )
    }
    if (buildId !== undefined) {
      throw new Error(
        'Run frames snapshot cannot be combined with buildId; omit buildId when snapshot is supplied.'
      )
    }
  } else if (target === 'primary') {
    if (buildId !== undefined) {
      throw new Error(
        'Run frames target "primary" cannot select buildId; it uses the live verified running build.'
      )
    }
    if (source !== undefined && source !== 'running') {
      throw new Error(
        'Run frames target "primary" always uses the live running build; use source "running" or omit source.'
      )
    }
  } else {
    const resolvedSource = source ?? 'last_build'
    if (resolvedSource === 'build_id') {
      if (buildId === undefined) {
        throw new Error('Run frames source "build_id" requires buildId.')
      }
    } else if (buildId !== undefined) {
      throw new Error('Run frames buildId requires source "build_id".')
    }
    source = resolvedSource
  }

  let input: { events?: ReplayEvent[]; replayId?: string } | undefined
  let expanded: ExpandedReplayEvent[] | undefined
  if (record.input !== undefined) {
    const normalized = normalizeInput(record.input, frames)
    input = normalized.input
    expanded = normalized.expanded
  }

  let memoryWrites: RunFramesMemoryWrite[] | undefined
  if (record.memoryWrites !== undefined) {
    memoryWrites = normalizeMemoryWrites(record.memoryWrites)
  }

  let checks: RunFramesChecksInput | undefined
  if (record.checks !== undefined) {
    const checksObject = requireObject(record.checks, 'Run frames checks')
    // Validate with the Task 21 model before returning any request object.
    createRunFramesChecks(checksObject as RunFramesChecksInput, {
      finalFrame: frames,
      frameAdvancePath: true
    })
    checks = checksObject as RunFramesChecksInput
  }

  let invariants: RunFramesInvariantInput | undefined
  let rawInvariantProgress: number | undefined
  if (record.invariants !== undefined) {
    const invariantsObject = requireObject(record.invariants, 'Run frames invariants')
    const hasTick = invariantsObject.tickCounter !== undefined
    createRunFramesInvariants(invariantsObject as RunFramesInvariantInput, hasTick ? 0 : null, {
      framesRequested: frames,
      framesAdvanced: () => 0,
      cyclesDelta: () => 0,
      cyclesPerFrame: 1
    })
    if (Object.prototype.hasOwnProperty.call(invariantsObject, 'progressEveryFrames')) {
      rawInvariantProgress = invariantsObject.progressEveryFrames as number
    }
    invariants = invariantsObject as RunFramesInvariantInput
  }
  const progressEveryFrames = resolveProgressCadence(
    record.progressEveryFrames as number | undefined,
    rawInvariantProgress
  )

  const request: RunFramesRequest = {
    target,
    ...(source !== undefined ? { source } : {}),
    ...(buildId !== undefined ? { buildId } : {}),
    ...(snapshot !== undefined ? { snapshot } : {}),
    ...(allowViceVersionMismatch !== undefined ? { allowViceVersionMismatch } : {}),
    frames,
    boundaryLine,
    align,
    warp,
    resume,
    timeoutMs,
    progressEveryFrames,
    ...(input !== undefined ? { input } : {}),
    ...(memoryWrites !== undefined ? { memoryWrites } : {}),
    ...(checks !== undefined ? { checks } : {}),
    ...(invariants !== undefined ? { invariants } : {}),
    includeReport,
    ...(reportName !== undefined ? { reportName } : {}),
    ...(exportPath !== undefined ? { exportPath } : {}),
    overwrite
  }
  normalizedRequests.add(request)
  if (expanded !== undefined) directEventCache.set(request, expanded)
  return request
}

function checkPermissions(
  request: RunFramesRequest,
  permissions: ReadonlySet<ToolPermission>
): void {
  if (!permissions.has('emulator-control')) {
    throw new Error(
      'Run frames requires the emulator-control permission; start the server with --emulator-control or --agent.'
    )
  }
  if (request.snapshot !== undefined && !permissions.has('emulator-write')) {
    throw new Error(
      'Run frames snapshot requires the emulator-write permission; start the server with --full or --agent.'
    )
  }
  if (request.memoryWrites !== undefined && !permissions.has('emulator-write')) {
    throw new Error(
      'Run frames memoryWrites requires the emulator-write permission; start the server with --full or --agent.'
    )
  }
  if (request.exportPath !== undefined && !permissions.has('write')) {
    throw new Error(
      'Run frames project export requires the write permission; start the server with --project-write.'
    )
  }
}

function entryAddressFor(
  identity: BuildIdentity,
  labels: Record<string, number>
): number | undefined {
  if (identity.entryFile.toLowerCase().endsWith('.bas')) return undefined
  if (identity.entryAddress !== undefined) return identity.entryAddress
  if (labels.main !== undefined) return labels.main
  const first = Object.keys(labels)[0]
  return first === undefined ? undefined : labels[first]
}

function profileFor(
  machine: MachineId,
  videoStandard: VideoStandard
): { profile: MachineProfile; frameCycles: number } {
  const profile = machineProfile(machine, videoStandard)
  if (
    profile.cyclesPerLine === null ||
    profile.linesPerFrame === null ||
    profile.refreshHz === null
  ) {
    throw new Error(
      `Run frames requires C64 or C128 VIC-II raster geometry; machine "${machine}" is not supported.`
    )
  }
  return { profile, frameCycles: profile.cyclesPerLine * profile.linesPerFrame }
}

function validateBoundaryLine(boundaryLine: number, profile: MachineProfile): void {
  if (
    !Number.isInteger(boundaryLine) ||
    boundaryLine < 1 ||
    boundaryLine > (profile.linesPerFrame as number) - 1
  ) {
    throw new Error(
      `Run frames boundaryLine must be an integer between 1 and ${(profile.linesPerFrame as number) - 1} for ${profile.videoStandard} frames.`
    )
  }
}

function emptyTiming(profile: MachineProfile, boundaryLine: number): TimingSnapshot {
  return {
    cycles: 0,
    frame: 0,
    rasterLine: 0,
    rasterCycle: 0,
    videoStandard: profile.videoStandard,
    cyclesPerLine: profile.cyclesPerLine,
    linesPerFrame: profile.linesPerFrame,
    frameBoundaryLine: boundaryLine,
    atFrameBoundary: false
  }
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

interface ResolvedTarget {
  build: BuildIdentity
  labels: Record<string, number>
  prgPath: string
  machine: MachineId
  videoStandard: VideoStandard
  model?: string
  snapshot: { name?: string; path: string; sha256: string; bytes: number } | null
  prepared?: PreparedSnapshot
  runAddress?: number
  profile: MachineProfile
  frameCycles: number
}

interface SnapshotRef {
  name?: string
  path?: string
  originalPath: string
}

async function resolveSnapshotRef(store: ArtifactStore, ref: string): Promise<SnapshotRef> {
  if (/\.json$/i.test(ref)) {
    throw new Error('Run frames snapshot must target a .vsf snapshot, not a JSON manifest.')
  }
  const pathLike = isAbsolute(ref) || ref.includes('/') || ref.includes('\\')
  if (pathLike) {
    if (!/\.vsf$/i.test(ref)) {
      throw new Error('Run frames snapshot path must end in .vsf.')
    }
    const originalPath = store.resolveRead(ref)
    return { path: ref, originalPath }
  }
  return {
    name: ref,
    originalPath: join(resolve(store.root), 'snapshots', `${ref.replace(/\.vsf$/i, '')}.vsf`)
  }
}

async function resolveTarget(
  request: RunFramesRequest,
  deps: RunFramesDeps,
  warnings: string[]
): Promise<ResolvedTarget> {
  if (request.target === 'primary') {
    if (!deps.primary.live) {
      throw new Error(
        'Run frames target "primary" requires a live primary session with a verified running build identity; call run or start first.'
      )
    }
    const identity = deps.primary.runningBuild
    if (identity === undefined) {
      throw new Error(
        'Run frames target "primary" requires a live primary session with a verified running build identity; call run or start first.'
      )
    }
    if (deps.primary.session === undefined || deps.primary.control === undefined) {
      throw new Error('Run frames target "primary" requires the live MCP primary session.')
    }
    let verified: { prgPath: string; labels: Record<string, number> }
    try {
      verified = await verifyBuildArtifact(deps.store, identity)
    } catch (error) {
      throw new Error(sentence(errorMessage(error)), { cause: error })
    }
    const { profile, frameCycles } = profileFor(identity.machine, deps.primary.videoStandard)
    validateBoundaryLine(request.boundaryLine, profile)
    return {
      build: identity,
      labels: verified.labels,
      prgPath: verified.prgPath,
      machine: identity.machine,
      videoStandard: deps.primary.videoStandard,
      ...(deps.primary.model !== undefined ? { model: deps.primary.model } : {}),
      snapshot: null,
      profile,
      frameCycles
    }
  }

  if (request.snapshot !== undefined) {
    const ref = request.snapshot
    let prepared: PreparedSnapshot | undefined
    try {
      const resolvedRef = await resolveSnapshotRef(deps.store, ref)
      prepared =
        resolvedRef.name !== undefined
          ? await prepareSnapshot({ name: resolvedRef.name, store: deps.store })
          : await prepareSnapshot({ path: resolvedRef.path as string, store: deps.store })
      const manifest = prepared.manifest
      const originalPath =
        resolvedRef.name !== undefined
          ? join(resolve(deps.store.root), 'snapshots', manifest.file)
          : resolvedRef.originalPath
      if (manifest.build === undefined) {
        throw new Error(
          `Run frames snapshot "${ref}" manifest has no build identity; save a build-identified snapshot with snapshot_save or use a build source.`
        )
      }
      let verified: { prgPath: string; labels: Record<string, number> }
      try {
        verified = await verifyBuildArtifact(deps.store, manifest.build)
      } catch (error) {
        throw new Error(sentence(errorMessage(error)), { cause: error })
      }
      if (manifest.build.machine !== manifest.machine) {
        throw new Error(
          `Run frames snapshot "${ref}" build machine "${manifest.build.machine}" does not match snapshot machine "${manifest.machine}".`
        )
      }
      warnings.push(...prepared.warnings)
      const actualVersion =
        deps.viceVersion !== undefined
          ? await deps.viceVersion(manifest.machine)
          : probeViceVersion(manifest.machine)
      const compatibility = validateSnapshotViceCompatibility(
        manifest,
        actualVersion,
        request.allowViceVersionMismatch === true
      )
      if (compatibility.warning !== null) warnings.push(compatibility.warning)
      const { profile, frameCycles } = profileFor(manifest.machine, manifest.videoStandard)
      validateBoundaryLine(request.boundaryLine, profile)
      return {
        build: manifest.build,
        labels: verified.labels,
        prgPath: verified.prgPath,
        machine: manifest.machine,
        videoStandard: manifest.videoStandard,
        ...(manifest.model !== undefined ? { model: manifest.model } : {}),
        snapshot: {
          name: manifest.name,
          path: originalPath,
          sha256: prepared.sha256,
          bytes: prepared.bytes
        },
        prepared,
        profile,
        frameCycles
      }
    } catch (error) {
      prepared?.cleanup()
      if (error instanceof Error && error.message.startsWith('Run frames')) throw error
      if (error instanceof Error && error.message.startsWith('Snapshot')) throw error
      throw new Error(sentence(errorMessage(error)), { cause: error })
    }
  }

  let identity: BuildIdentity
  const source = request.source ?? 'last_build'
  if (source === 'last_build') {
    const last = deps.lastBuild
    const candidate = last?.ok === true ? last.artifacts.build : undefined
    if (candidate === undefined) {
      throw new Error(
        'Run frames source "last_build" requires a successful last build with a verified build identity; build the project first.'
      )
    }
    identity = candidate
  } else if (source === 'running') {
    if (!deps.primary.live || deps.primary.runningBuild === undefined) {
      throw new Error(
        'Run frames source "running" requires a live primary session with a verified running build identity; call run or start first.'
      )
    }
    identity = deps.primary.runningBuild
  } else {
    try {
      identity = await readBuildManifest(deps.store, request.buildId as string)
    } catch (error) {
      throw new Error(sentence(errorMessage(error)), { cause: error })
    }
  }
  let verified: { prgPath: string; labels: Record<string, number> }
  try {
    verified = await verifyBuildArtifact(deps.store, identity)
  } catch (error) {
    throw new Error(sentence(errorMessage(error)), { cause: error })
  }
  const { profile, frameCycles } = profileFor(identity.machine, deps.defaultVideoStandard)
  validateBoundaryLine(request.boundaryLine, profile)
  const runAddress = entryAddressFor(identity, verified.labels)
  return {
    build: identity,
    labels: verified.labels,
    prgPath: verified.prgPath,
    machine: identity.machine,
    videoStandard: deps.defaultVideoStandard,
    ...(deps.defaultModel !== undefined ? { model: deps.defaultModel } : {}),
    snapshot: null,
    ...(runAddress !== undefined ? { runAddress } : {}),
    profile,
    frameCycles
  }
}

function foreignStopFailure(
  checkpoint: number | null,
  pc: number,
  frame: number
): RunFramesFailure {
  const checkpointText = checkpoint === null ? '' : ` at checkpoint ${checkpoint}`
  const pcText = `$${pc.toString(16).padStart(4, '0')}`
  return {
    kind: 'foreign-stop',
    checkpoint,
    pc,
    frame,
    message: `Run frames stopped at a foreign stop${checkpointText} (PC ${pcText}) at frame ${frame}; remove the user breakpoint or watchpoint and retry.`
  }
}

function nextCadenceFrame(current: number, final: number, cadence: number | undefined): number {
  if (current >= final) return final
  if (cadence === undefined) return final
  const next = (Math.floor(current / cadence) + 1) * cadence
  return next < final ? next : final
}

function nextProgressFrame(current: number, final: number, cadence: number): number {
  if (current >= final) return final
  const next = (Math.floor(current / cadence) + 1) * cadence
  return next < final ? next : final
}

function progressShape(input: {
  runId: string
  status: 'running' | RunFramesStatus
  framesRequested: number
  framesAdvanced: number
  checksPassed: boolean | null
  updatedAt: string
}): Record<string, unknown> {
  const percent = round6((input.framesAdvanced / input.framesRequested) * 100)
  return {
    schemaVersion: 1,
    runId: input.runId,
    tool: 'run_frames',
    status: input.status,
    framesRequested: input.framesRequested,
    framesAdvanced: input.framesAdvanced,
    percent,
    checksPassed: input.checksPassed,
    updatedAt: input.updatedAt
  }
}

function isRecordWithNumber(
  value: unknown,
  key: string
): value is Record<string, unknown> & Record<typeof key, number> {
  return isRecord(value) && typeof value[key] === 'number' && Number.isInteger(value[key])
}

/** Run frames on isolated temporary VICE or the live primary session. */
export async function runRunFrames(
  rawRequest: unknown,
  deps: RunFramesDeps
): Promise<RunFramesResult> {
  const request =
    typeof rawRequest === 'object' && rawRequest !== null && normalizedRequests.has(rawRequest)
      ? (rawRequest as RunFramesRequest)
      : parseRunFramesRequest(rawRequest)
  checkPermissions(request, deps.permissions)

  let exportRelative: string | undefined
  if (request.exportPath !== undefined) {
    try {
      const preflight = await preflightProjectPath(deps.projectDir, request.exportPath, {
        expected: 'file',
        overwrite: request.overwrite
      })
      exportRelative = preflight.relative
    } catch (error) {
      throw new Error(sentence(errorMessage(error)), { cause: error })
    }
  }

  let expandedEvents: ExpandedReplayEvent[] | undefined
  if (request.input?.replayId !== undefined) {
    let loaded: Awaited<ReturnType<typeof readReplayArtifact>>
    try {
      loaded = await readReplayArtifact(deps.store, request.input.replayId)
    } catch (error) {
      throw new Error(sentence(errorMessage(error)), { cause: error })
    }
    const expanded = expandReplayEvents(loaded.replay.events, {
      maxFrames: request.frames,
      schemaVersion: loaded.replay.schemaVersion === 2 ? 2 : 1,
      maxExpandedEvents: MAX_EXPANDED_REPLAY_EVENTS,
      maxJsonBytes: MAX_REPLAY_JSON_BYTES
    })
    validateExpandedTimeline(
      expanded,
      request.frames,
      `Run frames input replay "${loaded.replay.id}"`
    )
    expandedEvents = expanded
  } else if (request.input?.events !== undefined) {
    expandedEvents =
      directEventCache.get(request) ?? expandDirectEvents(request.input.events, request.frames)
  }
  const allEvents = expandedEvents ?? []

  const preflightWarnings: string[] = []
  let prepared: PreparedSnapshot | undefined
  let resolved: ResolvedTarget | undefined
  let writer: ProgressWriter | undefined
  let finalReportFn:
    | ((
        result: Record<string, unknown>,
        extra?: { assets?: Array<{ name: string; bytes: Buffer }> }
      ) => Promise<{ reportPath: string; progressPath: string }>)
    | undefined
  let runId: string | undefined
  let checksEvaluator: ReturnType<typeof createRunFramesChecks> = null
  let invariantsEvaluator: ReturnType<typeof createRunFramesInvariants> = null
  let primaryWarpPrior: boolean | undefined
  let framesAdvanced = 0
  let cyclesDeltaValue = 0

  const reportDate = deps.now ? deps.now() : new Date()
  try {
    resolved = await resolveTarget(request, deps, preflightWarnings)
    prepared = resolved.prepared
    validateBoundaryLine(request.boundaryLine, resolved.profile)

    if (request.target === 'primary' && request.warp) {
      const warpState = await queryPrimaryWarp(
        deps.primary.session as unknown as Parameters<typeof queryPrimaryWarp>[0]
      )
      if (!warpState.supported) {
        throw new Error(
          'Primary warp control requires a live VICE text monitor with warp query support; start the session with the text monitor enabled or use the isolated target with warp:true.'
        )
      }
      primaryWarpPrior = warpState.enabled
    }

    const checksInput =
      request.checks !== undefined ? normalizeChecksInput(request.checks) : undefined
    checksEvaluator =
      checksInput !== undefined
        ? createRunFramesChecks(checksInput, {
            finalFrame: request.frames,
            frameAdvancePath: true
          })
        : null

    let resolvedTickAddress: number | null = null
    if (
      request.invariants !== undefined &&
      isRecord(request.invariants) &&
      request.invariants.tickCounter !== undefined
    ) {
      resolvedTickAddress = resolveTickCounterAddress(
        request.invariants.tickCounter as RunFramesTickInvariant,
        { prgPath: resolved.prgPath, labels: resolved.labels }
      )
    }
    invariantsEvaluator =
      request.invariants !== undefined
        ? createRunFramesInvariants(request.invariants, resolvedTickAddress, {
            framesRequested: request.frames,
            framesAdvanced: () => framesAdvanced,
            cyclesDelta: () => cyclesDeltaValue,
            cyclesPerFrame: resolved.frameCycles
          })
        : null

    if (request.includeReport || request.exportPath !== undefined) {
      runId = request.reportName ?? generateRunId('run_frames', reportDate, deps.newId)
      const title =
        `Run frames: ${request.frames} frames on ${resolved.machine} ${resolved.videoStandard}`.slice(
          0,
          200
        )
      const manifest: ReportManifestCore = {
        schemaVersion: 1,
        kind: 'run_frames',
        tool: 'run_frames',
        runId,
        title,
        createdAt: reportDate.toISOString(),
        serverVersion: deps.serverVersion,
        build: resolved.build,
        machine: resolved.machine,
        videoStandard: resolved.videoStandard,
        status: 'completed',
        ok: false,
        summary: {
          target: request.target,
          framesRequested: request.frames,
          snapshot: resolved.snapshot !== null,
          warpUsed: request.warp
        },
        warnings: [...preflightWarnings]
      }
      const created = await createReportProgressWriter(deps.store, {
        runId,
        tool: 'run_frames',
        manifest,
        ...(deps.compactCapBytes !== undefined ? { compactCapBytes: deps.compactCapBytes } : {})
      })
      writer = created.writer
      finalReportFn = created.finalReport
    }
  } catch (error) {
    prepared?.cleanup()
    throw error
  }

  const resolvedTarget = resolved as ResolvedTarget
  const profile = resolvedTarget.profile
  const boundaryLine = request.boundaryLine
  const frameCycles = resolvedTarget.frameCycles
  const signal = deps.signal ?? new AbortController().signal
  const wallClock = deps.wallClock ?? Date.now
  const dateNow = deps.now ?? (() => new Date())
  const cleanupGraceMs = deps.cleanupGraceMs ?? CLEANUP_GRACE_MS
  const executionStartMs = wallClock()
  const deadline = createWallDeadline(request.timeoutMs, wallClock)

  let session: RunFramesSessionLike | undefined
  let control: RunFramesControlLike | undefined
  let workspace: string | undefined
  let workerCopy: { path: string; sha256: string; bytes: number; cleanup(): void } | undefined
  let status: RunFramesStatus = 'completed'
  const failures: RunFramesFailure[] = []
  const warnings: string[] = [...preflightWarnings]
  let aligned = false
  let warpUsed = false
  let inputEventsApplied = 0
  let initialFrom = emptyTiming(profile, boundaryLine)
  let latestTo = initialFrom
  let primaryPauseState: PrimaryPauseState | undefined
  let primaryWasRunning = false
  const cleanupIssues: string[] = []
  const cleanupFailureStrings: string[] = []

  const abortBeforeStart = abortCause(signal, deadline)
  if (abortBeforeStart !== null) {
    status = abortBeforeStart === 'timeout' ? 'timeout' : 'cancelled'
    failures.push({
      kind: abortBeforeStart,
      message:
        abortBeforeStart === 'timeout'
          ? `Run frames timed out after ${request.timeoutMs} ms.`
          : 'Run frames was cancelled.'
    })
  } else {
    const activeOperations = new Set<Promise<void>>()
    const yes = async (): Promise<void> => undefined
    const bounded = async <T>(label: string, operation: () => Promise<T>): Promise<T> => {
      throwIfAborted(signal, deadline)
      const promise = operation()
      let tracked: Promise<void> = yes()
      tracked = promise.then(
        () => {
          activeOperations.delete(tracked)
        },
        () => {
          activeOperations.delete(tracked)
        }
      )
      activeOperations.add(tracked)
      promise.catch(() => undefined)
      return await raceAbort(promise, signal, deadline, `run_frames ${label}`)
    }
    const settlePendingOperations = async (): Promise<void> => {
      if (activeOperations.size === 0) return
      const pending = [...activeOperations]
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          Promise.all(pending).then(() => undefined),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 500)
            if (typeof timer.unref === 'function') timer.unref()
          })
        ])
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    }

    const checkHost: RunFramesCheckHost = {
      readMemory: async (address, size) => {
        const values = await session!.readMemory(address, address + size - 1)
        if (!Array.isArray(values) || values.length < size) {
          throw new Error('VICE returned a short memory read for a run_frames assertion.')
        }
        const low = values[0] ?? 0
        if (size === 1) return low
        const high = values[1] ?? 0
        return low + high * 256
      },
      readRegister: async (register) => {
        const registers = normaliseRegisters(await session!.registers())
        switch (register) {
          case 'A':
            return registers.a
          case 'X':
            return registers.x
          case 'Y':
            return registers.y
          case 'SP':
            return registers.sp
          case 'PC':
            return registers.pc
          case 'FL':
            return normalizeCpuFlags(registers.flags)
        }
      },
      hashMemory: async (item) => {
        const selector: MemorySpaceSelector = {}
        if (item.bank !== undefined) selector.bank = item.bank
        if (item.io === true) selector.io = true
        if (item.colorRam === true) selector.colorRam = true
        return await hashMemoryRange(
          session as unknown as MemorySpaceReader,
          item.address,
          item.length,
          item.algorithm ?? 'fnv1a32',
          selector,
          resolvedTarget.machine
        )
      }
    }
    const invariantHost: RunFramesInvariantHost = {
      ...checkHost,
      readTickCounter: async (address, width) => {
        const values = await session!.readMemory(address, address + width - 1)
        if (!Array.isArray(values) || values.length < width) {
          throw new Error('VICE returned a short tick counter read for run_frames invariants.')
        }
        if (width === 1) return values[0] ?? 0
        return (values[0] ?? 0) + (values[1] ?? 0) * 256
      }
    }
    const applyMemoryWrites = async (): Promise<void> => {
      if (request.memoryWrites === undefined) return
      for (const write of request.memoryWrites) {
        await bounded(
          `writing memory at $${write.address.toString(16).padStart(4, '0')}`,
          async () => {
            if (typeof session!.writeMemory !== 'function') {
              throw new Error('The emulator session does not support memoryWrites.')
            }
            await session!.writeMemory(write.address, Buffer.from(write.bytes))
          }
        )
      }
    }
    const restoreSnapshot = async (workerPrepared: PreparedSnapshot): Promise<void> => {
      if (typeof control!.restorePreparedSnapshot === 'function') {
        await bounded('restoring snapshot', () => control!.restorePreparedSnapshot!(workerPrepared))
        return
      }
      await bounded('restoring snapshot', async () => {
        await restorePreparedSnapshot(
          session as unknown as Parameters<typeof restorePreparedSnapshot>[0],
          control as unknown as Parameters<typeof restorePreparedSnapshot>[1],
          workerPrepared
        )
      })
    }
    const waitForEntryStopFallback = async (entryCheckpoint: number): Promise<void> => {
      if (typeof session!.waitForStop !== 'function' || typeof session!.run !== 'function') {
        throw new Error(
          'The emulator session does not support runToEntry or waitForStop for program entry.'
        )
      }
      const remaining = Math.max(1, Math.ceil(deadline.remainingMs()))
      const stopped = session!.waitForStop(remaining)
      stopped.catch(() => undefined)
      const running = session!.run()
      running.catch(() => undefined)
      try {
        const stop = await bounded('waiting for program entry', async () => await stopped)
        if (stop.checkpoint !== entryCheckpoint) {
          throw new Error(
            `Run frames saw an unexpected stop before the program entry (PC $${stop.pc.toString(16).padStart(4, '0')}).`
          )
        }
      } finally {
        running.catch(() => undefined)
        stopped.catch(() => undefined)
      }
    }

    try {
      if (request.target === 'isolated') {
        session = deps.createSession()
        if (resolvedTarget.prepared !== undefined) {
          workspace = await mkdtemp(join(tmpdir(), 'commodore-run-frames-'))
          workerCopy = await copyVerifiedSnapshotForWorkers(resolvedTarget.prepared, workspace)
          const workerPrepared: PreparedSnapshot = {
            ...resolvedTarget.prepared,
            path: workerCopy.path,
            sha256: workerCopy.sha256,
            bytes: workerCopy.bytes
          }
          await bounded('starting temporary emulator', () =>
            session!.start({
              machine: resolvedTarget.machine,
              headless: true,
              textMonitor: true,
              videoStandard: resolvedTarget.videoStandard === 'PAL' ? 'pal' : 'ntsc',
              warp: request.warp,
              ...(resolvedTarget.model !== undefined ? { model: resolvedTarget.model } : {})
            })
          )
          warpUsed = request.warp
          control = deps.createControl({
            session,
            machine: resolvedTarget.machine,
            videoStandard: resolvedTarget.videoStandard,
            artifacts: deps.store
          })
          await restoreSnapshot(workerPrepared)
        } else {
          const runAddress = resolvedTarget.runAddress
          await bounded('starting temporary emulator', () =>
            session!.start({
              machine: resolvedTarget.machine,
              prgPath: resolvedTarget.prgPath,
              headless: true,
              textMonitor: true,
              videoStandard: resolvedTarget.videoStandard === 'PAL' ? 'pal' : 'ntsc',
              build: resolvedTarget.build,
              buildStore: deps.store,
              ...(runAddress !== undefined ? { runAddress, breakpointAddr: runAddress } : {}),
              ...(resolvedTarget.model !== undefined ? { model: resolvedTarget.model } : {}),
              warp: request.warp
            })
          )
          warpUsed = request.warp
          control = deps.createControl({
            session,
            machine: resolvedTarget.machine,
            videoStandard: resolvedTarget.videoStandard,
            artifacts: deps.store
          })
          const entryCheckpoint = session.checkpoint
          if (entryCheckpoint !== undefined) {
            if (runAddress !== undefined && supportsRunToEntry(session)) {
              await bounded('waiting for program entry', () =>
                session!.runToEntry!(Math.max(1, Math.ceil(deadline.remainingMs())))
              )
            } else {
              if (runAddress !== undefined) await waitForEntryStopFallback(entryCheckpoint)
              await bounded('removing entry checkpoint', () =>
                deleteOwnedCheckpoint(
                  session as unknown as Parameters<typeof deleteOwnedCheckpoint>[0],
                  'entry',
                  entryCheckpoint
                )
              )
            }
          } else {
            await bounded('resuming temporary emulator', () => session!.run())
          }
        }
        await bounded('resetting epoch', () => control!.resetEpoch(boundaryLine))
        await applyMemoryWrites()
      } else {
        session = deps.primary.session
        control = deps.primary.control
        if (session === undefined || control === undefined) {
          throw new Error('Run frames target "primary" requires the live MCP primary session.')
        }
        if (typeof control.pausePrimary === 'function') {
          primaryPauseState = await bounded('pausing primary session', () =>
            control!.pausePrimary!()
          )
          primaryWasRunning = primaryPauseState.wasRunning
        } else {
          primaryWasRunning = session.state === 'running'
          if (primaryWasRunning && typeof session.pause === 'function') {
            await bounded('pausing primary session', () => session!.pause!())
          }
          primaryPauseState = { wasRunning: primaryWasRunning }
        }
        if (request.warp && primaryWarpPrior !== undefined) {
          if (primaryWarpPrior === false) {
            await bounded('enabling primary warp', () =>
              setPrimaryWarp(
                session as unknown as Parameters<typeof setPrimaryWarp>[0],
                true,
                signal,
                deadline
              )
            )
          }
          warpUsed = true
        }
        await bounded('resetting epoch', () => control!.resetEpoch(boundaryLine))
        await applyMemoryWrites()
      }

      if (request.align) {
        const alignedResult = await bounded('aligning to boundary line', () =>
          control!.frameAdvance({
            count: 0,
            align: true,
            boundaryLine,
            resume: false,
            timeoutMs: Math.max(1, Math.ceil(deadline.remainingMs())),
            signal
          })
        )
        if (!alignedResult.completed) {
          let pc = alignedResult.breakpoint?.pc
          if (pc === undefined) {
            try {
              pc = normaliseRegisters(await session!.registers()).pc
            } catch {
              pc = 0
            }
          }
          failures.push(
            foreignStopFailure(alignedResult.breakpoint?.checkpoint ?? null, pc, framesAdvanced)
          )
          status = 'failed'
        } else {
          aligned = true
          initialFrom = alignedResult.to
          latestTo = alignedResult.to
          cyclesDeltaValue = 0
        }
      } else {
        initialFrom = await bounded('reading initial timing', () => control!.timing())
        latestTo = initialFrom
        cyclesDeltaValue = 0
      }

      const eventsByFrame = new Map<number, ExpandedReplayEvent[]>()
      for (const event of allEvents) {
        const list = eventsByFrame.get(event.frame) ?? []
        list.push(event)
        eventsByFrame.set(event.frame, list)
      }
      const eventFrames = [...eventsByFrame.keys()].sort((left, right) => left - right)
      let eventPointer = 0
      let currentFrame = 0
      const checksEveryFrames = isRecordWithNumber(request.checks, 'everyFrames')
        ? request.checks.everyFrames
        : undefined
      const invariantCheckEvery = isRecordWithNumber(request.invariants, 'checkEveryFrames')
        ? request.invariants.checkEveryFrames
        : 1000

      while (status === 'completed') {
        throwIfAborted(signal, deadline)
        const eventsHere = eventsByFrame.get(currentFrame)
        if (eventsHere !== undefined && eventsHere.length > 0) {
          const applied = await bounded('applying input events', () =>
            applyTrialInput(
              control as unknown as Parameters<typeof applyTrialInput>[0],
              eventsHere,
              currentFrame,
              signal,
              deadline
            )
          )
          inputEventsApplied += applied
        }
        if (checksEvaluator !== null && checksEvaluator.shouldCheck(currentFrame, request.frames)) {
          const evaluation = await bounded('evaluating checks', () => {
            const run = (): ReturnType<RunFramesChecksEvaluator['evaluate']> =>
              checksEvaluator!.evaluate(currentFrame, checkHost)
            return request.target === 'primary' && deps.withResume !== undefined
              ? deps.withResume(run)
              : run()
          })
          failures.push(...evaluation.failures.map((failure) => ({ ...failure })))
        }
        if (
          invariantsEvaluator !== null &&
          invariantsEvaluator.shouldCheck(currentFrame, request.frames)
        ) {
          const evaluation = await bounded('evaluating invariants', () => {
            const run = (): ReturnType<RunFramesInvariantEvaluator['evaluate']> =>
              invariantsEvaluator!.evaluate(currentFrame, invariantHost)
            return request.target === 'primary' && deps.withResume !== undefined
              ? deps.withResume(run)
              : run()
          })
          failures.push(
            ...evaluation.failures.map((failure) => ({ ...failure })),
            ...evaluation.invariantFailures.map((failure) => ({ ...failure }))
          )
        }
        const checksForProgress = (): boolean | null => {
          if (checksEvaluator === null) return null
          const summary = checksEvaluator.summary()
          return summary.samples === 0 ? null : summary.passed
        }
        if (
          writer !== undefined &&
          runId !== undefined &&
          currentFrame > 0 &&
          currentFrame < request.frames &&
          currentFrame % request.progressEveryFrames === 0
        ) {
          const updatedAt = dateNow().toISOString()
          const checksPassed = checksForProgress()
          const update = progressShape({
            runId,
            status: 'running',
            framesRequested: request.frames,
            framesAdvanced: currentFrame,
            checksPassed,
            updatedAt
          })
          const line = { framesAdvanced: currentFrame, status: 'running', updatedAt }
          await writer.writeProgress(update, line)
        }
        if (currentFrame >= request.frames) break

        while (
          eventPointer < eventFrames.length &&
          (eventFrames[eventPointer] as number) <= currentFrame
        ) {
          eventPointer += 1
        }
        const nextEventFrame =
          eventPointer < eventFrames.length
            ? Math.min(request.frames, eventFrames[eventPointer] as number)
            : request.frames
        const nextCheck = checksEvaluator
          ? nextCadenceFrame(currentFrame, request.frames, checksEveryFrames)
          : request.frames
        const nextInvariant = invariantsEvaluator
          ? nextCadenceFrame(currentFrame, request.frames, invariantCheckEvery)
          : request.frames
        const nextProgress = writer
          ? nextProgressFrame(currentFrame, request.frames, request.progressEveryFrames)
          : request.frames
        const nextStop = Math.min(
          request.frames,
          nextEventFrame,
          nextCheck,
          nextInvariant,
          nextProgress
        )
        if (nextStop <= currentFrame) {
          throw new Error('Run frames could not determine the next frame boundary.')
        }
        const chunk = Math.min(MAX_RUN_FRAMES_CHUNK, nextStop - currentFrame)
        const advance = await bounded(`advancing ${chunk} frames`, () =>
          control!.frameAdvance({
            count: chunk,
            align: false,
            boundaryLine,
            resume: false,
            timeoutMs: Math.max(1, Math.ceil(deadline.remainingMs())),
            signal
          })
        )
        if (advance.framesAdvanced > 0) {
          currentFrame += advance.framesAdvanced
          framesAdvanced = currentFrame
          latestTo = advance.to
          cyclesDeltaValue = latestTo.cycles - initialFrom.cycles
        }
        if (!advance.completed) {
          let pc = advance.breakpoint?.pc
          if (pc === undefined) {
            try {
              pc = normaliseRegisters(await session!.registers()).pc
            } catch {
              pc = 0
            }
          }
          failures.push(
            foreignStopFailure(advance.breakpoint?.checkpoint ?? null, pc, framesAdvanced)
          )
          status = 'failed'
          break
        }
        if (advance.framesAdvanced !== chunk) {
          throw new Error(
            `Run frames frame advance advanced ${advance.framesAdvanced} of ${chunk} frames without reporting a foreign stop.`
          )
        }
      }
    } catch (error) {
      const cause = abortCause(signal, deadline)
      if (cause !== null) {
        status = cause === 'timeout' ? 'timeout' : 'cancelled'
        if (!failures.some((failure) => failure.kind === cause)) {
          failures.push({
            kind: cause,
            message:
              cause === 'timeout'
                ? `Run frames timed out after ${request.timeoutMs} ms.`
                : 'Run frames was cancelled.'
          })
        }
      } else if (isRunAbortedError(error)) {
        const kind = error.cause === 'timeout' ? 'timeout' : 'cancelled'
        status = kind
        if (!failures.some((failure) => failure.kind === kind)) {
          failures.push({ kind, message: error.message })
        }
      } else {
        status = 'failed'
        failures.push({ kind: 'runtime', message: sentence(errorMessage(error)) })
      }
    } finally {
      const cleanupOutcome = await runBoundedCleanup(
        'run_frames cleanup',
        async () => {
          const safe = async (label: string, action: () => Promise<void> | void): Promise<void> => {
            try {
              await action()
            } catch (error) {
              cleanupFailureStrings.push(`${label}: ${sentence(errorMessage(error))}`)
            }
          }
          await safe('waiting for in-flight operations', settlePendingOperations)
          if (control !== undefined) {
            await safe('releasing held inputs', () =>
              releaseAllInputs(control as unknown as Parameters<typeof releaseAllInputs>[0])
            )
          }
          if (
            request.target === 'primary' &&
            session !== undefined &&
            control !== undefined &&
            request.warp &&
            primaryWarpPrior !== undefined &&
            session.live !== false
          ) {
            await safe('restoring primary warp', async () => {
              const restoreSignal = new AbortController().signal
              const restoreDeadline = createWallDeadline(cleanupGraceMs, wallClock)
              await setPrimaryWarp(
                session as unknown as Parameters<typeof setPrimaryWarp>[0],
                primaryWarpPrior as boolean,
                restoreSignal,
                restoreDeadline
              )
            })
          }
          const successForResume =
            status === 'completed' &&
            framesAdvanced === request.frames &&
            (checksEvaluator === null || checksEvaluator.summary().passed) &&
            failures.length === 0 &&
            cleanupFailureStrings.length === 0
          if (request.target === 'primary' && session !== undefined && control !== undefined) {
            if (
              !successForResume &&
              session.state === 'running' &&
              typeof session.pause === 'function'
            ) {
              await safe('leaving primary stopped', () => session!.pause!())
            }
            if (typeof control.resumePrimary === 'function') {
              const state = primaryPauseState ?? { wasRunning: primaryWasRunning }
              await safe('resuming primary session', async () => {
                await control!.resumePrimary!(state, {
                  resume: request.resume,
                  succeeded: successForResume
                })
              })
            } else if (successForResume && request.resume && primaryWasRunning) {
              await safe('resuming primary session', () => session!.run())
            }
          }
          if (request.target === 'isolated' && session !== undefined) {
            await safe('stopping temporary emulator', () => session!.stop())
          }
          await safe('cleaning snapshot copy', () => {
            workerCopy?.cleanup()
          })
          await safe('cleaning prepared snapshot', () => {
            resolvedTarget.prepared?.cleanup()
          })
          if (workspace !== undefined) {
            await safe('removing temporary workspace', () =>
              rm(workspace as string, { recursive: true, force: true })
            )
          }
        },
        cleanupGraceMs
      )
      if (!cleanupOutcome.ok) {
        const detail = cleanupOutcome.error ?? 'Cleanup failed.'
        cleanupFailureStrings.push(detail)
      }
      for (const issue of cleanupFailureStrings) {
        if (!cleanupIssues.includes(issue)) cleanupIssues.push(issue)
      }
    }
  }

  // Cleanup preflight resources on the pre-aborted path as well.
  if (abortBeforeStart !== null) {
    try {
      workerCopy?.cleanup()
      resolvedTarget.prepared?.cleanup()
      if (workspace !== undefined) {
        await rm(workspace, { recursive: true, force: true })
      }
    } catch (error) {
      cleanupIssues.push(`cleaning preflight resources: ${sentence(errorMessage(error))}`)
    }
  }

  if (cleanupIssues.length > 0) {
    const cleanupMessage = `Run frames cleanup failed: ${cleanupIssues.join('; ')}`
    warnings.push(cleanupMessage)
    failures.push({ kind: 'runtime', message: sentence(cleanupMessage) })
    if (status === 'completed') status = 'failed'
  }

  const checksSummary: RunFramesChecksSummary =
    checksEvaluator !== null
      ? checksEvaluator.summary()
      : { samples: 0, passed: true, failures: [], memory: [] }
  let invariantsSummary: RunFramesInvariantsSummary | undefined
  if (invariantsEvaluator !== null) {
    const base = invariantsEvaluator.summary()
    invariantsSummary = {
      ...base,
      boundaryStops: framesAdvanced,
      foreignStops: failures.filter((failure) => failure.kind === 'foreign-stop').length
    }
  }
  const ok =
    status === 'completed' &&
    framesAdvanced === request.frames &&
    checksSummary.passed &&
    failures.length === 0 &&
    !failures.some((failure) => failure.kind === 'invariant' || failure.kind === 'foreign-stop')
  const endedAtMs = wallClock()
  const wallMs = Math.max(0, endedAtMs - executionStartMs)
  const wallSeconds = wallMs / 1000
  const refreshHz = profile.refreshHz as number
  const emulatedSeconds = round6(framesAdvanced / refreshHz)
  const speedFactor = wallSeconds > 0 ? round3(emulatedSeconds / wallSeconds) : 0
  const cyclesDelta = latestTo.cycles - initialFrom.cycles
  const cyclesPerFrame = frameCycles
  const expectedCycles = cyclesPerFrame * request.frames
  const cycleDrift = cyclesDelta - expectedCycles

  const result: RunFramesResult = {
    schemaVersion: 1,
    tool: 'run_frames',
    ok,
    status,
    target: request.target,
    build: resolvedTarget.build,
    snapshot: resolvedTarget.snapshot,
    machine: resolvedTarget.machine,
    videoStandard: resolvedTarget.videoStandard,
    ...(resolvedTarget.model !== undefined ? { model: resolvedTarget.model } : {}),
    warpUsed,
    framesRequested: request.frames,
    framesAdvanced,
    aligned,
    timing: {
      from: initialFrom,
      to: latestTo,
      cyclesDelta,
      cyclesPerFrame,
      expectedCycles,
      cycleDrift
    },
    wallMs,
    emulatedSeconds,
    speedFactor,
    inputEventsApplied,
    checksSummary,
    ...(invariantsSummary !== undefined ? { invariantsSummary } : {}),
    failures: failures.map((failure) => ({ ...failure })),
    warnings: [...new Set(warnings)],
    reportPath: writer !== undefined ? writer.paths.reportPath : null,
    progressPath: writer !== undefined ? writer.paths.progressPath : null,
    ...(request.exportPath !== undefined ? { exportPath: request.exportPath } : {})
  }

  if (writer !== undefined && finalReportFn !== undefined && runId !== undefined) {
    const checksPassed =
      request.checks === undefined
        ? null
        : checksSummary.samples === 0
          ? null
          : checksSummary.passed
    try {
      const updatedAt = dateNow().toISOString()
      const update = progressShape({
        runId,
        status,
        framesRequested: request.frames,
        framesAdvanced,
        checksPassed,
        updatedAt
      })
      const line = { framesAdvanced, status, updatedAt }
      await writer.writeProgress(update, line)
      const written = await finalReportFn(result as unknown as Record<string, unknown>)
      result.reportPath = written.reportPath
      result.progressPath = written.progressPath
    } catch (error) {
      throw new Error(`Run frames could not write its report: ${sentence(errorMessage(error))}`, {
        cause: error
      })
    }
    if (request.exportPath !== undefined && exportRelative !== undefined) {
      try {
        const reportBytes = await readFile(result.reportPath as string)
        await writeProjectExport(deps.projectDir, exportRelative, reportBytes, {
          overwrite: request.overwrite
        })
      } catch (error) {
        throw new Error(
          `Run frames could not export its report: ${sentence(errorMessage(error))}`,
          {
            cause: error
          }
        )
      }
    }
  }

  return result
}
