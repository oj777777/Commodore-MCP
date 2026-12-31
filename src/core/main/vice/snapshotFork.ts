// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises'
import {
  availableParallelism as osAvailableParallelism,
  freemem as osFreemem,
  tmpdir
} from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import type { ToolPermission } from '../../shared/ai'
import { normaliseRegisters } from '../../shared/registers'
import type { BuildIdentity, MachineId } from '../../shared/types'
import type { ArtifactStore } from './artifacts'
import { verifyBuildArtifact } from './buildStore'
import {
  CLEANUP_GRACE_MS,
  createWallDeadline,
  isRunAbortedError,
  raceAbort,
  runBoundedCleanup,
  type WallDeadline
} from './cancellation'
import type { ViceRegisterMap } from './client'
import type { JoystickOptions, TimingSnapshot } from './control'
import { normalizeCpuFlags } from './cpuFlags'
import { findViceBinary } from './discovery'
import type { FrameAdvanceOptions, FrameAdvanceResult } from './frames'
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
  resolveTickCounterAddress,
  type RunFramesCheckHost,
  type RunFramesChecksEvaluator,
  type RunFramesChecksInput,
  type RunFramesChecksSummary,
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
  releaseAllInputs,
  validateSnapshotViceCompatibility,
  type ProgressWriter
} from './scalePrimitives'
import type { ViceSessionStartOptions } from './session'
import {
  detectLiveSidModel,
  prepareSnapshot,
  restorePreparedSnapshot,
  type PreparedSnapshot,
  type SnapshotManifest
} from './snapshot'
import type { ViceSession } from './session'

export const MAX_SNAPSHOT_FORK_TRIALS = 1000
export const MAX_SNAPSHOT_FORK_FRAMES = 1_000_000
export const MAX_SNAPSHOT_FORK_MEMORY_WRITES = 16
export const MAX_SNAPSHOT_FORK_MEMORY_WRITE_BYTES = 4096
export const MAX_SNAPSHOT_FORK_MEMORY_TOTAL_BYTES = 65536
export const MAX_SNAPSHOT_FORK_CONCURRENCY = 32
export const MIN_SNAPSHOT_FORK_TIMEOUT_MS = 1000
export const MAX_SNAPSHOT_FORK_TIMEOUT_MS = 3_600_000
export const DEFAULT_SNAPSHOT_FORK_BOUNDARY_LINE = 250
export const DEFAULT_SNAPSHOT_FORK_PROGRESS_EVERY_TRIALS = 1
export const MAX_SNAPSHOT_FORK_REQUEST_JSON_BYTES = 16 * 1024 * 1024
export const DEFAULT_HIDDEN_STATE_REUSE_DETERMINISTIC = true
export const HIDDEN_STATE_REUSE_FALLBACK_LABEL = 'uses fresh workers for gone/hidden cases'

const MAX_REPORT_NAME_LENGTH = 80
const REPORT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/
const TRIAL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const MAX_LABEL_LENGTH = 80
const MAX_SNAPSHOT_FORK_CHUNK = 1000
const MAX_WORKER_START_ATTEMPTS = 3
const SAFE_REQUEST_FIELDS = [
  'snapshot',
  'from',
  'allowViceVersionMismatch',
  'branches',
  'trials',
  'run',
  'concurrency',
  'workerMode',
  'failFast',
  'progressEveryTrials',
  'timeoutMs',
  'overallTimeoutMs',
  'includeReport',
  'reportName',
  'exportPath',
  'overwrite'
] as const
const RUN_FIELDS = [
  'frames',
  'boundaryLine',
  'warp',
  'input',
  'memoryWrites',
  'checks',
  'invariants'
] as const
const TRIAL_FIELDS = ['id', 'label', ...RUN_FIELDS] as const
const INPUT_FIELDS = ['events', 'replayId'] as const
const KEYBOARD_INPUT_ERROR =
  'Keyboard input events are not supported for snapshot_fork because VICE KEYBOARD_FEED only fills the KERNAL buffer; use joystick events only.'

export type SnapshotForkSource = 'snapshot' | 'primary'
export type SnapshotForkWorkerMode = 'reuse' | 'fresh'
export type SnapshotForkStatus = 'completed' | 'failed' | 'timeout' | 'cancelled'
export type SnapshotForkTrialStatus = 'completed' | 'failed' | 'timeout' | 'cancelled' | 'skipped'

export interface SnapshotForkMemoryWrite {
  address: number
  bytes: number[]
}

export interface SnapshotForkInput {
  events?: ReplayEvent[]
  replayId?: string
}

export interface ResolvedSnapshotForkTrial {
  index: number
  id: string
  label?: string
  frames: number
  boundaryLine: number
  warp: boolean
  input?: SnapshotForkInput
  memoryWrites?: SnapshotForkMemoryWrite[]
  checks?: RunFramesChecksInput
  invariants?: RunFramesInvariantInput
}

export interface SnapshotForkRequest {
  source: SnapshotForkSource
  snapshot?: string
  from?: 'primary'
  allowViceVersionMismatch?: boolean
  trials: ResolvedSnapshotForkTrial[]
  framesRequested: number | null
  concurrency: number
  effectiveConcurrency: number
  workerMode: SnapshotForkWorkerMode
  failFast: boolean
  progressEveryTrials: number
  timeoutMs: number
  overallTimeoutMs: number
  includeReport: boolean
  reportName?: string
  exportPath?: string
  overwrite: boolean
}

export interface SnapshotForkParseOptions {
  availableParallelism?: () => number
  freeMemBytes?: () => number
}

export interface SnapshotForkSessionLike {
  readonly state?: string
  readonly live?: boolean
  readonly textAvailable?: boolean
  readonly checkpoint?: number
  readonly runningBuild?: BuildIdentity
  readonly lastOptions?: { model?: string; sidModel?: string }
  start(options: ViceSessionStartOptions): Promise<void>
  stop(): Promise<void>
  pause?(): Promise<void>
  run?(): Promise<void>
  registers(): Promise<ViceRegisterMap>
  readMemory(start: number, end: number, io?: boolean): Promise<number[]>
  readMemoryBank?(bank: string, start: number, end: number): Promise<Buffer>
  banksAvailable?(): Promise<Array<{ id: number; name: string }>>
  writeMemory?(start: number, bytes: Buffer): Promise<void>
  dumpSnapshot?(
    filename: string,
    options?: { saveRoms?: boolean; saveDisks?: boolean }
  ): Promise<void>
  undumpSnapshot?(filename: string): Promise<number>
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
  setRunningBuildState?(
    build: BuildIdentity | undefined,
    loading?: unknown,
    previous?: unknown,
    options?: unknown
  ): void
  getResource?(name: string): Promise<{ value?: unknown }>
}

export interface SnapshotForkControlLike {
  frameAdvance(options: FrameAdvanceOptions): Promise<FrameAdvanceResult>
  timing(): Promise<TimingSnapshot>
  resetEpoch(boundaryLine?: number): Promise<void>
  joystick(options: JoystickOptions): Promise<unknown>
  releaseHeldJoystickInputs?(): Promise<void>
  heldJoystickPortsInUse?(): Array<1 | 2>
  restorePreparedSnapshot?(prepared: PreparedSnapshot): Promise<unknown>
  pausePrimary?(): Promise<{ wasRunning: boolean }>
  resumePrimary?(
    state: { wasRunning: boolean },
    options: { resume: boolean; succeeded: boolean }
  ): Promise<boolean>
}

export interface SnapshotForkPrimaryContext {
  live: boolean
  runningBuild?: BuildIdentity
  videoStandard: VideoStandard
  model?: string
  session?: SnapshotForkSessionLike
  control?: SnapshotForkControlLike
}

export interface SnapshotForkDeps {
  store: ArtifactStore
  projectDir: string
  defaultVideoStandard: VideoStandard
  defaultModel?: string
  primary: SnapshotForkPrimaryContext
  serverVersion: string
  permissions: ReadonlySet<ToolPermission>
  createSession: () => SnapshotForkSessionLike
  createControl: (input: {
    session: SnapshotForkSessionLike
    machine: MachineId
    videoStandard: VideoStandard
    artifacts: ArtifactStore
  }) => SnapshotForkControlLike
  viceVersion?: (machine: MachineId) => Promise<string> | string
  now?: () => Date
  wallClock?: () => number
  newId?: () => string
  cleanupGraceMs?: number
  compactCapBytes?: number
  availableParallelism?: () => number
  freeMemBytes?: () => number
  hiddenStateReuseDeterministic?: boolean
  signal?: AbortSignal
}

export interface SnapshotForkTrialResult {
  index: number
  id: string
  label?: string
  warpUsed: boolean
  ok: boolean
  status: SnapshotForkTrialStatus
  framesRequested: number
  framesAdvanced: number
  cyclesDelta: number
  cyclesPerFrame: number | null
  cycleDrift: number
  wallMs: number
  checksSummary?: RunFramesChecksSummary
  invariantsSummary?: RunFramesInvariantsSummary
  inputEventsApplied: number
  error?: { kind: string; message: string }
}

export interface SnapshotForkSummary {
  total: number
  completed: number
  passed: number
  failed: number
  skipped: number
  timeout: number
  cancelled: number
}

export interface SnapshotForkResult {
  schemaVersion: 1
  tool: 'snapshot_fork'
  ok: boolean
  status: SnapshotForkStatus
  source: SnapshotForkSource
  snapshot: {
    name?: string
    path: string
    sha256: string
    bytes: number
    base?: string
  }
  build: BuildIdentity
  machine: MachineId
  videoStandard: VideoStandard
  model?: string
  warpUsed: boolean
  concurrencyRequested: number
  effectiveConcurrency: number
  workerMode: SnapshotForkWorkerMode
  framesSummary: { min: number; max: number; total: number; requested: number | null }
  wallMs: number
  summary: SnapshotForkSummary
  trials: SnapshotForkTrialResult[]
  warnings: string[]
  reportPath: string | null
  progressPath: string | null
  exportPath?: string
}

const normalizedRequests = new WeakSet<object>()
const directEventCache = new WeakMap<object, Map<number, ExpandedReplayEvent[]>>()

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function sentence(message: string): string {
  const trimmed = message.trim()
  if (trimmed === '') return 'The snapshot_fork operation failed.'
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`
}

function snapshotError(error: unknown, prefix = 'Snapshot fork'): Error {
  const message = sentence(errorMessage(error))
  if (message.startsWith(prefix)) return error instanceof Error ? error : new Error(message)
  return new Error(`${prefix} ${message}`, { cause: error })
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

/** Default per-trial wall budget for the largest resolved trial frame count. */
export function snapshotForkTimeoutMs(maxFrames: number): number {
  if (!Number.isInteger(maxFrames) || maxFrames < 1 || maxFrames > MAX_SNAPSHOT_FORK_FRAMES) {
    throw new Error(
      `Snapshot fork frames must be an integer between 1 and ${MAX_SNAPSHOT_FORK_FRAMES}.`
    )
  }
  return Math.min(MAX_SNAPSHOT_FORK_TIMEOUT_MS, Math.max(60_000, Math.ceil(maxFrames * 8) + 30_000))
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

function normalizeMemoryWrites(raw: unknown, owner: string): SnapshotForkMemoryWrite[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_SNAPSHOT_FORK_MEMORY_WRITES) {
    throw new Error(
      `${owner} memoryWrites must be an array of 1 to ${MAX_SNAPSHOT_FORK_MEMORY_WRITES} writes.`
    )
  }
  const writes: SnapshotForkMemoryWrite[] = []
  let total = 0
  for (const [index, value] of raw.entries()) {
    const label = `${owner} memoryWrites item ${index + 1}`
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
    if (bytes.length < 1 || bytes.length > MAX_SNAPSHOT_FORK_MEMORY_WRITE_BYTES) {
      throw new Error(
        `${label} bytes must contain 1 to ${MAX_SNAPSHOT_FORK_MEMORY_WRITE_BYTES} bytes.`
      )
    }
    total += bytes.length
    if (total > MAX_SNAPSHOT_FORK_MEMORY_TOTAL_BYTES) {
      throw new Error(
        `${owner} memoryWrites total ${total} bytes; the combined limit is ${MAX_SNAPSHOT_FORK_MEMORY_TOTAL_BYTES} bytes.`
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

function parseInput(raw: unknown, label: string): SnapshotForkInput {
  const record = requireObject(raw, label)
  rejectUnknown(record, INPUT_FIELDS, label)
  const hasEvents = record.events !== undefined
  const hasReplay = record.replayId !== undefined
  if (hasEvents === hasReplay) {
    throw new Error(
      `${label} must contain exactly one of events or replayId; omit input to run without events.`
    )
  }
  if (hasReplay) {
    if (typeof record.replayId !== 'string' || record.replayId.length === 0) {
      throw new Error(`${label} replayId must be a non-empty safe replay id.`)
    }
    try {
      return { replayId: validateReplayId(record.replayId) }
    } catch (error) {
      throw new Error(`${label} replayId is invalid: ${sentence(errorMessage(error))}`, {
        cause: error
      })
    }
  }
  if (!Array.isArray(record.events)) {
    throw new Error(`${label} events must be an array of replay events.`)
  }
  const bytes = Buffer.byteLength(JSON.stringify(record.events), 'utf8')
  if (bytes > MAX_REPLAY_JSON_BYTES) {
    throw new Error(`${label} JSON exceeds the 16 MB limit.`)
  }
  return { events: record.events as ReplayEvent[] }
}

function validateChecksShape(raw: unknown, label: string, frames: number): RunFramesChecksInput {
  const object = requireObject(raw, label)
  try {
    createRunFramesChecks(object as RunFramesChecksInput, {
      finalFrame: frames,
      frameAdvancePath: true
    })
  } catch (error) {
    throw snapshotError(error)
  }
  return object as RunFramesChecksInput
}

function validateInvariantsShape(
  raw: unknown,
  label: string,
  frames: number
): RunFramesInvariantInput {
  const object = requireObject(raw, label)
  const hasTick = object.tickCounter !== undefined
  try {
    createRunFramesInvariants(object as RunFramesInvariantInput, hasTick ? 0 : null, {
      framesRequested: frames,
      framesAdvanced: () => 0,
      cyclesDelta: () => 0,
      cyclesPerFrame: 1
    })
  } catch (error) {
    throw snapshotError(error)
  }
  return object as RunFramesInvariantInput
}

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
        `${label} event frame ${event.frame} must be between 0 and ${frames - 1} for a ${frames}-frame trial.`
      )
    }
  }
}

function expandDirectEvents(
  events: readonly ReplayEvent[],
  frames: number,
  label: string,
  maxExpandedEvents: number
): ExpandedReplayEvent[] {
  if (maxExpandedEvents <= 0) {
    throw new Error(
      `Snapshot fork expanded input events across all trials exceed the ${MAX_EXPANDED_REPLAY_EVENTS} event limit.`
    )
  }
  const inputBytes = Buffer.byteLength(JSON.stringify(events), 'utf8')
  if (inputBytes > MAX_REPLAY_JSON_BYTES) {
    throw new Error(`${label} JSON exceeds the 16 MB limit.`)
  }
  let expanded: ExpandedReplayEvent[]
  try {
    expanded = expandReplayEvents(events, {
      maxFrames: frames,
      schemaVersion: 2,
      maxExpandedEvents,
      maxJsonBytes: MAX_REPLAY_JSON_BYTES
    })
  } catch (error) {
    if (/expanded event limit/i.test(errorMessage(error))) {
      throw new Error(
        `Snapshot fork expanded input events across all trials exceed the ${MAX_EXPANDED_REPLAY_EVENTS} event limit.`,
        { cause: error }
      )
    }
    throw snapshotError(error)
  }
  validateExpandedTimeline(expanded, frames, label)
  return expanded
}

interface ParsedOverrides {
  frames?: number
  boundaryLine?: number
  warp?: boolean
  input?: SnapshotForkInput
  memoryWrites?: SnapshotForkMemoryWrite[]
  checks?: RunFramesChecksInput
  invariants?: RunFramesInvariantInput
}

function parseFieldOverrides(
  record: Record<string, unknown>,
  label: string,
  options: { requireId?: boolean } = {}
): { id?: string; label?: string; fields: ParsedOverrides } {
  let id: string | undefined
  let trialLabel: string | undefined
  if (options.requireId === true) {
    if (typeof record.id !== 'string' || !TRIAL_ID_PATTERN.test(record.id)) {
      throw new Error(
        `${label} id must be 1-64 characters matching ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$.`
      )
    }
    id = record.id
    if (record.label !== undefined) {
      if (
        typeof record.label !== 'string' ||
        record.label.length < 1 ||
        record.label.length > MAX_LABEL_LENGTH
      ) {
        throw new Error(`${label} label must be a string of 1 to ${MAX_LABEL_LENGTH} characters.`)
      }
      trialLabel = record.label
    }
  }
  const fields: ParsedOverrides = {}
  if (record.frames !== undefined) {
    fields.frames = requireInteger(record.frames, `${label} frames`, 1, MAX_SNAPSHOT_FORK_FRAMES)
  }
  if (record.boundaryLine !== undefined) {
    fields.boundaryLine = requireInteger(record.boundaryLine, `${label} boundaryLine`, 1, 0xffff)
  }
  if (record.warp !== undefined) {
    fields.warp = requireBoolean(record.warp, `${label} warp`)
  }
  if (record.input !== undefined) {
    fields.input = parseInput(record.input, `${label} input`)
  }
  if (record.memoryWrites !== undefined) {
    fields.memoryWrites = normalizeMemoryWrites(record.memoryWrites, label)
  }
  if (record.checks !== undefined) {
    requireObject(record.checks, `${label} checks`)
    fields.checks = record.checks as RunFramesChecksInput
  }
  if (record.invariants !== undefined) {
    requireObject(record.invariants, `${label} invariants`)
    fields.invariants = record.invariants as RunFramesInvariantInput
  }
  return {
    ...(id !== undefined ? { id } : {}),
    ...(trialLabel !== undefined ? { label: trialLabel } : {}),
    fields
  }
}

/** Strictly validate and normalize one snapshot_fork request before any I/O or spawn. */
export function parseSnapshotForkRequest(
  raw: unknown,
  options: SnapshotForkParseOptions = {}
): SnapshotForkRequest {
  if (!isRecord(raw)) {
    throw new Error('Snapshot fork request must be a JSON object.')
  }
  let requestBytes: number
  try {
    requestBytes = Buffer.byteLength(JSON.stringify(raw), 'utf8')
  } catch (error) {
    throw new Error(
      `Snapshot fork request must be JSON-serializable: ${sentence(errorMessage(error))}`,
      {
        cause: error
      }
    )
  }
  if (requestBytes > MAX_SNAPSHOT_FORK_REQUEST_JSON_BYTES) {
    throw new Error('Snapshot fork request JSON exceeds the 16 MiB limit.')
  }
  rejectUnknown(raw, SAFE_REQUEST_FIELDS, 'Snapshot fork request')

  const hasSnapshot = raw.snapshot !== undefined
  const hasFrom = raw.from !== undefined
  if (hasSnapshot === hasFrom) {
    throw new Error('Snapshot fork requires exactly one of snapshot or from:"primary".')
  }
  let source: SnapshotForkSource
  let snapshotRef: string | undefined
  let from: 'primary' | undefined
  if (hasFrom) {
    if (raw.from !== 'primary') {
      throw new Error('Snapshot fork from must be "primary".')
    }
    source = 'primary'
    from = 'primary'
  } else {
    if (typeof raw.snapshot !== 'string' || raw.snapshot.length === 0) {
      throw new Error('Snapshot fork snapshot must be a non-empty cache name or .vsf path.')
    }
    if (raw.snapshot.length > 4096) {
      throw new Error('Snapshot fork snapshot must be 4096 characters or fewer.')
    }
    if (raw.snapshot.includes('\0')) {
      throw new Error('Snapshot fork snapshot must not contain NUL bytes.')
    }
    source = 'snapshot'
    snapshotRef = raw.snapshot
  }

  let allowViceVersionMismatch: boolean | undefined
  if (raw.allowViceVersionMismatch !== undefined) {
    const value = requireBoolean(
      raw.allowViceVersionMismatch,
      'Snapshot fork allowViceVersionMismatch'
    )
    if (source !== 'snapshot') {
      throw new Error('Snapshot fork allowViceVersionMismatch is only valid with snapshot.')
    }
    allowViceVersionMismatch = value
  } else if (source === 'snapshot') {
    allowViceVersionMismatch = false
  }

  const runRaw = raw.run === undefined ? {} : requireObject(raw.run, 'Snapshot fork run')
  rejectUnknown(runRaw, RUN_FIELDS, 'Snapshot fork run')
  const run = parseFieldOverrides(runRaw, 'Snapshot fork run', { requireId: false }).fields
  if (run.checks !== undefined) {
    validateChecksShape(run.checks, 'Snapshot fork run checks', run.frames ?? 1)
  }
  if (run.invariants !== undefined) {
    validateInvariantsShape(run.invariants, 'Snapshot fork run invariants', run.frames ?? 1)
  }

  const hasBranches = raw.branches !== undefined
  const hasTrials = raw.trials !== undefined
  if (hasBranches === hasTrials) {
    throw new Error('Snapshot fork requires exactly one of branches or trials.')
  }

  const trials: ResolvedSnapshotForkTrial[] = []
  const resolveTrial = (
    index: number,
    id: string,
    label: string | undefined,
    fields: ParsedOverrides
  ): ResolvedSnapshotForkTrial => {
    const frames = fields.frames ?? run.frames
    if (frames === undefined) {
      throw new Error(`Snapshot fork trial "${id}" requires frames via trial.frames or run.frames.`)
    }
    const boundaryLine =
      fields.boundaryLine ?? run.boundaryLine ?? DEFAULT_SNAPSHOT_FORK_BOUNDARY_LINE
    const warp = fields.warp ?? run.warp ?? true
    const input = fields.input !== undefined ? fields.input : run.input
    const memoryWrites = fields.memoryWrites !== undefined ? fields.memoryWrites : run.memoryWrites
    const checks = fields.checks !== undefined ? fields.checks : run.checks
    const invariants = fields.invariants !== undefined ? fields.invariants : run.invariants
    if (checks !== undefined) {
      validateChecksShape(checks, `Snapshot fork trial "${id}" checks`, frames)
    }
    if (invariants !== undefined) {
      validateInvariantsShape(invariants, `Snapshot fork trial "${id}" invariants`, frames)
    }
    return {
      index,
      id,
      ...(label !== undefined ? { label } : {}),
      frames,
      boundaryLine,
      warp,
      ...(input !== undefined ? { input } : {}),
      ...(memoryWrites !== undefined ? { memoryWrites } : {}),
      ...(checks !== undefined ? { checks } : {}),
      ...(invariants !== undefined ? { invariants } : {})
    }
  }

  if (hasBranches) {
    const branches = requireInteger(
      raw.branches,
      'Snapshot fork branches',
      1,
      MAX_SNAPSHOT_FORK_TRIALS
    )
    if (run.frames === undefined) {
      throw new Error('Snapshot fork branches requires run.frames.')
    }
    for (let index = 0; index < branches; index += 1) {
      const id = `branch-${String(index + 1).padStart(4, '0')}`
      trials.push(resolveTrial(index, id, undefined, {}))
    }
  } else {
    if (!Array.isArray(raw.trials)) {
      throw new Error(
        `Snapshot fork trials must be an array of 1 to ${MAX_SNAPSHOT_FORK_TRIALS} trials.`
      )
    }
    if (raw.trials.length < 1 || raw.trials.length > MAX_SNAPSHOT_FORK_TRIALS) {
      throw new Error(`Snapshot fork trials must contain 1 to ${MAX_SNAPSHOT_FORK_TRIALS} trials.`)
    }
    const seen = new Set<string>()
    for (const [index, value] of raw.trials.entries()) {
      const label = `Snapshot fork trials item ${index + 1}`
      const record = requireObject(value, label)
      rejectUnknown(record, TRIAL_FIELDS, label)
      const parsed = parseFieldOverrides(record, label, { requireId: true })
      const id = parsed.id as string
      if (seen.has(id)) {
        throw new Error(`Snapshot fork trial id "${id}" is duplicated; ids must be unique.`)
      }
      seen.add(id)
      trials.push(resolveTrial(index, id, parsed.label, parsed.fields))
    }
  }

  const totalTrials = trials.length
  const maxFrames = Math.max(...trials.map((trial) => trial.frames))

  const availableRaw = options.availableParallelism
    ? options.availableParallelism()
    : osAvailableParallelism()
  const available =
    typeof availableRaw === 'number' && Number.isFinite(availableRaw) ? availableRaw : 1
  const requestedConcurrency =
    raw.concurrency === undefined
      ? Math.min(8, Math.max(1, Math.floor(available) - 1))
      : requireInteger(
          raw.concurrency,
          'Snapshot fork concurrency',
          1,
          MAX_SNAPSHOT_FORK_CONCURRENCY
        )
  const freeRaw = options.freeMemBytes ? options.freeMemBytes() : osFreemem()
  const freeMem =
    typeof freeRaw === 'number' && Number.isFinite(freeRaw) && freeRaw > 0 ? freeRaw : 0
  const memoryWorkers = Math.max(1, Math.floor((freeMem * 0.5) / (128 * 1024 * 1024)))
  const effectiveConcurrency = Math.min(requestedConcurrency, Math.min(totalTrials, memoryWorkers))

  const workerModeRaw = raw.workerMode === undefined ? 'reuse' : raw.workerMode
  if (workerModeRaw !== 'reuse' && workerModeRaw !== 'fresh') {
    throw new Error('Snapshot fork workerMode must be "reuse" or "fresh".')
  }
  const workerMode = workerModeRaw as SnapshotForkWorkerMode
  const failFast =
    raw.failFast === undefined ? false : requireBoolean(raw.failFast, 'Snapshot fork failFast')
  const progressEveryTrials =
    raw.progressEveryTrials === undefined
      ? DEFAULT_SNAPSHOT_FORK_PROGRESS_EVERY_TRIALS
      : requireInteger(raw.progressEveryTrials, 'Snapshot fork progressEveryTrials', 1, 1000)
  const timeoutMs =
    raw.timeoutMs === undefined
      ? snapshotForkTimeoutMs(maxFrames)
      : requireInteger(
          raw.timeoutMs,
          'Snapshot fork timeoutMs',
          MIN_SNAPSHOT_FORK_TIMEOUT_MS,
          MAX_SNAPSHOT_FORK_TIMEOUT_MS
        )
  const overallTimeoutMs =
    raw.overallTimeoutMs === undefined
      ? Math.min(
          MAX_SNAPSHOT_FORK_TIMEOUT_MS,
          Math.max(120_000, Math.ceil(totalTrials / effectiveConcurrency) * (timeoutMs + 5000))
        )
      : requireInteger(
          raw.overallTimeoutMs,
          'Snapshot fork overallTimeoutMs',
          MIN_SNAPSHOT_FORK_TIMEOUT_MS,
          MAX_SNAPSHOT_FORK_TIMEOUT_MS
        )

  const includeReport =
    raw.includeReport === undefined
      ? false
      : requireBoolean(raw.includeReport, 'Snapshot fork includeReport')
  const overwrite =
    raw.overwrite === undefined ? false : requireBoolean(raw.overwrite, 'Snapshot fork overwrite')
  if (overwrite && raw.exportPath === undefined) {
    throw new Error(
      'Snapshot fork overwrite:true is only supported with exportPath; set exportPath or omit overwrite.'
    )
  }
  let exportPath: string | undefined
  if (raw.exportPath !== undefined) {
    const value = requireString(raw.exportPath, 'Snapshot fork exportPath')
    if (value.length > 4096) {
      throw new Error('Snapshot fork exportPath must be 4096 characters or fewer.')
    }
    if (value.includes('\0')) {
      throw new Error('Snapshot fork exportPath must not contain NUL bytes.')
    }
    if (!/\.json$/i.test(value)) {
      throw new Error('Snapshot fork exportPath must be a project-relative .json path.')
    }
    exportPath = value
  }
  const reportingEnabled = includeReport || exportPath !== undefined
  let reportName: string | undefined
  if (raw.reportName !== undefined) {
    if (typeof raw.reportName !== 'string') {
      throw new Error('Snapshot fork reportName must be a safe flat name.')
    }
    if (
      raw.reportName.length < 1 ||
      raw.reportName.length > MAX_REPORT_NAME_LENGTH ||
      !REPORT_NAME_PATTERN.test(raw.reportName)
    ) {
      throw new Error(
        `Snapshot fork reportName must be 1-${MAX_REPORT_NAME_LENGTH} characters matching ^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$.`
      )
    }
    if (!reportingEnabled) {
      throw new Error(
        'Snapshot fork reportName requires reporting; set includeReport:true or supply exportPath.'
      )
    }
    reportName = raw.reportName
  }

  const request: SnapshotForkRequest = {
    source,
    ...(snapshotRef !== undefined ? { snapshot: snapshotRef } : {}),
    ...(from !== undefined ? { from } : {}),
    ...(allowViceVersionMismatch !== undefined ? { allowViceVersionMismatch } : {}),
    trials,
    framesRequested: run.frames ?? null,
    concurrency: requestedConcurrency,
    effectiveConcurrency,
    workerMode,
    failFast,
    progressEveryTrials,
    timeoutMs,
    overallTimeoutMs,
    includeReport,
    ...(reportName !== undefined ? { reportName } : {}),
    ...(exportPath !== undefined ? { exportPath } : {}),
    overwrite
  }
  normalizedRequests.add(request)

  const expansions = new Map<number, ExpandedReplayEvent[]>()
  const eventsCache = new WeakMap<object, Map<number, ExpandedReplayEvent[]>>()
  let expandedTotal = 0
  for (const trial of trials) {
    if (trial.input?.events === undefined) continue
    const eventsObject = trial.input.events
    let perFrames = eventsCache.get(eventsObject)
    if (perFrames === undefined) {
      perFrames = new Map<number, ExpandedReplayEvent[]>()
      eventsCache.set(eventsObject, perFrames)
    }
    let expanded = perFrames.get(trial.frames)
    if (expanded === undefined) {
      const remaining = MAX_EXPANDED_REPLAY_EVENTS - expandedTotal
      expanded = expandDirectEvents(
        eventsObject,
        trial.frames,
        `Snapshot fork trial "${trial.id}" input`,
        remaining
      )
      perFrames.set(trial.frames, expanded)
    }
    expandedTotal += expanded.length
    if (expandedTotal > MAX_EXPANDED_REPLAY_EVENTS) {
      throw new Error(
        `Snapshot fork expanded input events across all trials exceed the ${MAX_EXPANDED_REPLAY_EVENTS} event limit.`
      )
    }
    expansions.set(trial.index, expanded)
  }
  if (expansions.size > 0) directEventCache.set(request, expansions)
  return request
}

function checkPermissions(
  request: SnapshotForkRequest,
  permissions: ReadonlySet<ToolPermission>
): void {
  if (!permissions.has('emulator-control')) {
    throw new Error(
      'Snapshot fork requires the emulator-control permission; start the server with --emulator-control or --agent.'
    )
  }
  if (!permissions.has('emulator-write')) {
    throw new Error(
      'Snapshot fork requires the emulator-write permission; start the server with --full or --agent.'
    )
  }
  if (request.exportPath !== undefined && !permissions.has('write')) {
    throw new Error(
      'Snapshot fork project export requires the write permission; start the server with --project-write.'
    )
  }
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
      `Snapshot fork requires C64 or C128 VIC-II raster geometry; machine "${machine}" is not supported.`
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
      `Snapshot fork boundaryLine must be an integer between 1 and ${(profile.linesPerFrame as number) - 1} for ${profile.videoStandard} frames.`
    )
  }
}

function validateTrialPreflight(
  request: SnapshotForkRequest,
  profile: MachineProfile,
  labels: Record<string, number>
): void {
  for (const trial of request.trials) {
    validateBoundaryLine(trial.boundaryLine, profile)
    if (
      trial.invariants !== undefined &&
      isRecord(trial.invariants) &&
      trial.invariants.tickCounter !== undefined
    ) {
      try {
        resolveTickCounterAddress(trial.invariants.tickCounter as RunFramesTickInvariant, {
          prgPath: '',
          labels
        })
      } catch (error) {
        throw snapshotError(error)
      }
    }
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

interface ResolvedSource {
  source: SnapshotForkSource
  build: BuildIdentity
  labels: Record<string, number>
  machine: MachineId
  videoStandard: VideoStandard
  model?: string
  sidModel?: string
  profile: MachineProfile
  frameCycles: number
  prepared: PreparedSnapshot
  snapshot: {
    name?: string
    path: string
    sha256: string
    bytes: number
    base?: string
  }
  cleanup: () => Promise<void> | void
}

interface SnapshotRef {
  name?: string
  path?: string
  originalPath: string
}

async function resolveSnapshotRef(store: ArtifactStore, ref: string): Promise<SnapshotRef> {
  if (/\.json$/i.test(ref)) {
    throw new Error('Snapshot fork snapshot must target a .vsf snapshot, not a JSON manifest.')
  }
  const pathLike = isAbsolute(ref) || ref.includes('/') || ref.includes('\\')
  if (pathLike) {
    if (!/\.vsf$/i.test(ref)) {
      throw new Error('Snapshot fork snapshot path must end in .vsf.')
    }
    const originalPath = store.resolveRead(ref)
    return { path: ref, originalPath }
  }
  return {
    name: ref,
    originalPath: join(resolve(store.root), 'snapshots', `${ref.replace(/\.vsf$/i, '')}.vsf`)
  }
}

async function capturePrimarySnapshot(
  deps: SnapshotForkDeps,
  identity: BuildIdentity,
  model: string | undefined,
  warnings: string[]
): Promise<{
  prepared: PreparedSnapshot
  snapshot: ResolvedSource['snapshot']
  sidModel?: string
  cleanup: () => Promise<void>
}> {
  const session = deps.primary.session as SnapshotForkSessionLike
  const control = deps.primary.control as SnapshotForkControlLike
  if (typeof session.dumpSnapshot !== 'function') {
    throw new Error(
      'The primary session does not support snapshot capture; snapshot_fork from "primary" requires a live emulator session.'
    )
  }
  const tempDir = await mkdtemp(join(tmpdir(), 'commodore-snapshot-fork-primary-'))
  const tempPath = join(tempDir, 'primary.vsf')
  let pauseState = { wasRunning: false }
  let paused = false
  let captureError: unknown
  let bytes = 0
  let sha256 = ''
  let sidModel: string | undefined

  try {
    if (typeof control.pausePrimary === 'function') {
      pauseState = await control.pausePrimary()
      paused = true
    } else {
      const wasRunning = session.state === 'running'
      if (wasRunning && typeof session.pause === 'function') {
        await session.pause()
        pauseState = { wasRunning: true }
        paused = true
      }
    }
    await session.dumpSnapshot(tempPath)
    const data = await readFile(tempPath)
    if (data.length === 0) {
      throw new Error(
        'VICE wrote an empty primary snapshot; snapshot_fork cannot capture primary state.'
      )
    }
    bytes = data.length
    sha256 = createHash('sha256').update(data).digest('hex')
    sidModel =
      (await detectLiveSidModel(session as unknown as ViceSession)) ?? session.lastOptions?.sidModel
  } catch (error) {
    captureError = error
  }

  if (paused && pauseState.wasRunning) {
    try {
      if (typeof control.resumePrimary === 'function') {
        await control.resumePrimary(pauseState, { resume: true, succeeded: true })
      } else if (typeof session.run === 'function') {
        await session.run()
      }
    } catch (error) {
      if (captureError === undefined) {
        captureError = error
      } else {
        captureError = new Error(
          `Snapshot fork primary capture failed: ${sentence(errorMessage(captureError))} Restoring primary state also failed: ${sentence(errorMessage(error))}`,
          { cause: captureError }
        )
      }
    }
  }

  if (captureError !== undefined) {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
    if (captureError instanceof Error && captureError.message.startsWith('Snapshot fork')) {
      throw captureError
    }
    throw new Error(sentence(errorMessage(captureError)), { cause: captureError })
  }

  const createdAt = (deps.now ? deps.now() : new Date()).toISOString()
  const manifest: SnapshotManifest = {
    schema: 1,
    name: 'primary-capture',
    file: 'primary.vsf',
    bytes,
    sha256,
    createdAt,
    machine: identity.machine,
    videoStandard: deps.primary.videoStandard,
    ...(model !== undefined ? { model } : {}),
    ...(sidModel !== undefined ? { sidModel: sidModel as SnapshotManifest['sidModel'] } : {}),
    build: identity
  }
  void warnings
  const prepared: PreparedSnapshot = {
    ref: 'primary',
    path: tempPath,
    sha256,
    bytes,
    manifest,
    warnings: [],
    cleanup(): void {
      // Primary capture cleanup is awaited through the returned cleanup callback.
    }
  }
  return {
    prepared,
    snapshot: { path: tempPath, sha256, bytes },
    ...(sidModel !== undefined ? { sidModel } : {}),
    cleanup: async () => {
      await rm(tempDir, { recursive: true, force: true })
    }
  }
}

async function resolveSource(
  request: SnapshotForkRequest,
  deps: SnapshotForkDeps,
  warnings: string[]
): Promise<ResolvedSource> {
  if (request.source === 'primary') {
    if (!deps.primary.live) {
      throw new Error(
        'Snapshot fork from "primary" requires a live primary session with a verified running build identity; call run or start first.'
      )
    }
    const identity = deps.primary.runningBuild
    if (identity === undefined) {
      throw new Error(
        'Snapshot fork from "primary" requires a live primary session with a verified running build identity; call run or start first.'
      )
    }
    if (deps.primary.session === undefined || deps.primary.control === undefined) {
      throw new Error('Snapshot fork from "primary" requires the live MCP primary session.')
    }
    let verified: { prgPath: string; labels: Record<string, number> }
    try {
      verified = await verifyBuildArtifact(deps.store, identity)
    } catch (error) {
      throw new Error(sentence(errorMessage(error)), { cause: error })
    }
    const { profile, frameCycles } = profileFor(identity.machine, deps.primary.videoStandard)
    validateTrialPreflight(request, profile, verified.labels)
    const model = deps.primary.model ?? deps.primary.session.lastOptions?.model ?? deps.defaultModel
    const captured = await capturePrimarySnapshot(deps, identity, model, warnings)
    return {
      source: 'primary',
      build: identity,
      labels: verified.labels,
      machine: identity.machine,
      videoStandard: deps.primary.videoStandard,
      ...(model !== undefined ? { model } : {}),
      ...(captured.sidModel !== undefined ? { sidModel: captured.sidModel } : {}),
      profile,
      frameCycles,
      prepared: captured.prepared,
      snapshot: captured.snapshot,
      cleanup: captured.cleanup
    }
  }

  const ref = request.snapshot as string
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
        `Snapshot fork snapshot "${ref}" manifest has no build identity; save a build-identified snapshot with snapshot_save.`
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
        `Snapshot fork snapshot "${ref}" build machine "${manifest.build.machine}" does not match snapshot machine "${manifest.machine}".`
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
    validateTrialPreflight(request, profile, verified.labels)
    const capturedPrepared = prepared
    return {
      source: 'snapshot',
      build: manifest.build,
      labels: verified.labels,
      machine: manifest.machine,
      videoStandard: manifest.videoStandard,
      ...(manifest.model !== undefined ? { model: manifest.model } : {}),
      ...(manifest.sidModel !== undefined ? { sidModel: manifest.sidModel } : {}),
      profile,
      frameCycles,
      prepared: capturedPrepared,
      snapshot: {
        name: manifest.name,
        path: originalPath,
        sha256: capturedPrepared.sha256,
        bytes: capturedPrepared.bytes,
        ...(manifest.base !== undefined ? { base: manifest.base } : {})
      },
      cleanup: () => {
        capturedPrepared.cleanup()
      }
    }
  } catch (error) {
    prepared?.cleanup()
    if (
      error instanceof Error &&
      (error.message.startsWith('Snapshot fork') || error.message.startsWith('Snapshot'))
    ) {
      throw error
    }
    throw new Error(sentence(errorMessage(error)), { cause: error })
  }
}

function combinedDeadline(overall: WallDeadline, trial?: WallDeadline): WallDeadline {
  const deadline = trial ?? overall
  return {
    timeoutMs: Math.min(overall.timeoutMs, deadline.timeoutMs),
    elapsedMs: () => Math.max(overall.elapsedMs(), trial?.elapsedMs() ?? 0),
    remainingMs: () => Math.max(0, Math.min(overall.remainingMs(), deadline.remainingMs())),
    expired: () => overall.expired() || deadline.expired()
  }
}

function summarizeRows(
  rows: ReadonlyArray<SnapshotForkTrialResult | undefined>
): SnapshotForkSummary {
  const defined = rows.filter((row): row is SnapshotForkTrialResult => row !== undefined)
  let completed = 0
  let passed = 0
  let failed = 0
  let skipped = 0
  let timeout = 0
  let cancelled = 0
  for (const row of defined) {
    if (row.status === 'completed') completed += 1
    if (row.status === 'completed' && row.ok) passed += 1
    if (row.status === 'failed' || (row.status === 'completed' && !row.ok)) failed += 1
    if (row.status === 'skipped') skipped += 1
    if (row.status === 'timeout') timeout += 1
    if (row.status === 'cancelled') cancelled += 1
  }
  return {
    total: defined.length,
    completed,
    passed,
    failed,
    skipped,
    timeout,
    cancelled
  }
}

function emptyChecksSummary(): RunFramesChecksSummary {
  return { samples: 0, passed: true, failures: [], memory: [] }
}

function emptyInvariantsSummary(): RunFramesInvariantsSummary {
  return {
    samples: 0,
    tick: null,
    memory: [],
    maxCycleDrift: 0,
    boundaryStops: 0,
    foreignStops: 0
  }
}

function makeSkippedRow(
  trial: ResolvedSnapshotForkTrial,
  kind: 'skipped' | 'worker-preflight-error',
  message: string
): SnapshotForkTrialResult {
  return {
    index: trial.index,
    id: trial.id,
    ...(trial.label !== undefined ? { label: trial.label } : {}),
    warpUsed: trial.warp,
    ok: false,
    status: 'skipped',
    framesRequested: trial.frames,
    framesAdvanced: 0,
    cyclesDelta: 0,
    cyclesPerFrame: null,
    cycleDrift: 0,
    wallMs: 0,
    ...(trial.checks !== undefined ? { checksSummary: emptyChecksSummary() } : {}),
    ...(trial.invariants !== undefined ? { invariantsSummary: emptyInvariantsSummary() } : {}),
    inputEventsApplied: 0,
    error: { kind, message: sentence(message) }
  }
}

function foreignStopMessage(checkpoint: number | null, pc: number, frame: number): string {
  const checkpointText = checkpoint === null ? '' : ` at checkpoint ${checkpoint}`
  const pcText = `$${pc.toString(16).padStart(4, '0')}`
  return `Snapshot fork stopped at a foreign stop${checkpointText} (PC ${pcText}) at frame ${frame}; remove the user breakpoint or watchpoint and retry.`
}

function isPortCollisionError(error: unknown): boolean {
  const record =
    typeof error === 'object' && error !== null
      ? (error as { code?: unknown; cause?: unknown; message?: unknown })
      : {}
  const code =
    typeof record.code === 'string'
      ? record.code
      : typeof (record.cause as { code?: unknown } | undefined)?.code === 'string'
        ? ((record.cause as { code: string }).code as string)
        : ''
  const text = `${code} ${errorMessage(error)}`
  return /EADDRINUSE|address already in use|port .*(?:in use|collision|already)|failed to bind/i.test(
    text
  )
}

interface WorkerHandle {
  session: SnapshotForkSessionLike
  control: SnapshotForkControlLike
  warp: boolean
  stopped: boolean
}

interface TrialSeed {
  events: ExpandedReplayEvent[]
  eventsByFrame: Map<number, ExpandedReplayEvent[]>
  eventFrames: number[]
  checks?: RunFramesChecksInput
  invariants?: RunFramesInvariantInput
  tickAddress: number | null
}

interface TrialOutcome {
  result: SnapshotForkTrialResult
  recycle: boolean
  globalStop: 'cancelled' | 'timeout' | null
}

class TrialStop extends Error {
  constructor(
    readonly kind: 'foreign-stop' | 'timeout' | 'cancelled' | 'failfast',
    message: string
  ) {
    super(message)
    this.name = 'TrialStop'
  }
}

/** Run one snapshot_fork request across a bounded worker pool. */
export async function runSnapshotFork(
  rawRequest: unknown,
  deps: SnapshotForkDeps
): Promise<SnapshotForkResult> {
  const request =
    typeof rawRequest === 'object' && rawRequest !== null && normalizedRequests.has(rawRequest)
      ? (rawRequest as SnapshotForkRequest)
      : parseSnapshotForkRequest(rawRequest, {
          ...(deps.availableParallelism !== undefined
            ? { availableParallelism: deps.availableParallelism }
            : {}),
          ...(deps.freeMemBytes !== undefined ? { freeMemBytes: deps.freeMemBytes } : {})
        })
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

  const preflightWarnings: string[] = []
  const reportDate = deps.now ? deps.now() : new Date()
  let resolved: ResolvedSource | undefined
  let workspace: string | undefined
  let workerCopy: { path: string; sha256: string; bytes: number; cleanup(): void } | undefined
  let writer: ProgressWriter | undefined
  let finalReportFn:
    | ((
        result: Record<string, unknown>,
        extra?: { assets?: Array<{ name: string; bytes: Buffer }> }
      ) => Promise<{ reportPath: string; progressPath: string }>)
    | undefined
  let runId: string | undefined
  let workerPrepared: PreparedSnapshot | undefined
  const trialSeeds: TrialSeed[] = []

  try {
    if (request.includeReport || request.exportPath !== undefined) {
      runId = request.reportName ?? generateRunId('snapshot_fork', reportDate, deps.newId)
      try {
        const existing = await lstat(join(resolve(deps.store.root), 'reports', runId))
        if (existing !== null) {
          throw new Error(
            `Report bundle "${runId}" already exists; choose another runId or set overwrite:true.`
          )
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }

    const directMap = directEventCache.get(request) ?? new Map<number, ExpandedReplayEvent[]>()
    const replayCache = new Map<
      string,
      { schemaVersion: 1 | 2; id: string; events: ReplayEvent[] }
    >()
    const expandedCache = new Map<string, ExpandedReplayEvent[]>()
    const expandedEventsByTrial: ExpandedReplayEvent[][] = []
    let expandedTotal = 0
    for (const trial of request.trials) {
      let events: ExpandedReplayEvent[] = []
      if (trial.input?.replayId !== undefined) {
        const replayId = trial.input.replayId
        let loaded = replayCache.get(replayId)
        if (loaded === undefined) {
          let artifact: Awaited<ReturnType<typeof readReplayArtifact>>
          try {
            artifact = await readReplayArtifact(deps.store, replayId)
          } catch (error) {
            throw snapshotError(error)
          }
          loaded = {
            schemaVersion: artifact.replay.schemaVersion === 2 ? 2 : 1,
            id: artifact.replay.id,
            events: artifact.replay.events
          }
          replayCache.set(replayId, loaded)
        }
        const cacheKey = `${replayId}:${trial.frames}`
        let cached = expandedCache.get(cacheKey)
        if (cached === undefined) {
          const remaining = MAX_EXPANDED_REPLAY_EVENTS - expandedTotal
          if (remaining <= 0) {
            throw new Error(
              `Snapshot fork expanded input events across all trials exceed the ${MAX_EXPANDED_REPLAY_EVENTS} event limit.`
            )
          }
          try {
            cached = expandReplayEvents(loaded.events, {
              maxFrames: trial.frames,
              schemaVersion: loaded.schemaVersion,
              maxExpandedEvents: remaining,
              maxJsonBytes: MAX_REPLAY_JSON_BYTES
            })
          } catch (error) {
            if (/expanded event limit/i.test(errorMessage(error))) {
              throw new Error(
                `Snapshot fork expanded input events across all trials exceed the ${MAX_EXPANDED_REPLAY_EVENTS} event limit.`,
                { cause: error }
              )
            }
            throw snapshotError(error)
          }
          validateExpandedTimeline(
            cached,
            trial.frames,
            `Snapshot fork trial "${trial.id}" input replay "${loaded.id}"`
          )
          expandedCache.set(cacheKey, cached)
        }
        events = cached
      } else if (trial.input?.events !== undefined) {
        const cached = directMap.get(trial.index)
        if (cached === undefined) {
          const remaining = MAX_EXPANDED_REPLAY_EVENTS - expandedTotal
          events = expandDirectEvents(
            trial.input.events,
            trial.frames,
            `Snapshot fork trial "${trial.id}" input`,
            remaining
          )
        } else {
          events = cached
        }
      }
      expandedTotal += events.length
      if (expandedTotal > MAX_EXPANDED_REPLAY_EVENTS) {
        throw new Error(
          `Snapshot fork expanded input events across all trials exceed the ${MAX_EXPANDED_REPLAY_EVENTS} event limit.`
        )
      }
      expandedEventsByTrial.push(events)
    }

    resolved = await resolveSource(request, deps, preflightWarnings)

    for (const [index, trial] of request.trials.entries()) {
      const events = expandedEventsByTrial[index] ?? []
      const eventsByFrame = new Map<number, ExpandedReplayEvent[]>()
      for (const event of events) {
        const list = eventsByFrame.get(event.frame) ?? []
        list.push(event)
        eventsByFrame.set(event.frame, list)
      }
      const eventFrames = [...eventsByFrame.keys()].sort((left, right) => left - right)
      const checks = trial.checks !== undefined ? normalizeChecksInput(trial.checks) : undefined
      let tickAddress: number | null = null
      if (
        trial.invariants !== undefined &&
        isRecord(trial.invariants) &&
        trial.invariants.tickCounter !== undefined
      ) {
        try {
          tickAddress = resolveTickCounterAddress(
            trial.invariants.tickCounter as RunFramesTickInvariant,
            { prgPath: '', labels: resolved.labels }
          )
        } catch (error) {
          throw snapshotError(error)
        }
      }
      trialSeeds.push({
        events,
        eventsByFrame,
        eventFrames,
        ...(checks !== undefined ? { checks } : {}),
        ...(trial.invariants !== undefined ? { invariants: trial.invariants } : {}),
        tickAddress
      })
    }

    const hiddenReuse =
      deps.hiddenStateReuseDeterministic ?? DEFAULT_HIDDEN_STATE_REUSE_DETERMINISTIC
    const hasHiddenState =
      resolved.sidModel !== undefined || resolved.machine === 'c64' || resolved.machine === 'c128'
    const routeHiddenToFresh = request.workerMode === 'reuse' && hasHiddenState && !hiddenReuse
    if (routeHiddenToFresh) {
      preflightWarnings.push(
        `Snapshot SID/audio hidden state reuse is not proven deterministic (${HIDDEN_STATE_REUSE_FALLBACK_LABEL}); routing trials to fresh workers.`
      )
    }

    if (request.includeReport || request.exportPath !== undefined) {
      const reportRunId =
        runId ?? request.reportName ?? generateRunId('snapshot_fork', reportDate, deps.newId)
      runId = reportRunId
      const manifest: ReportManifestCore = {
        schemaVersion: 1,
        kind: 'snapshot_fork',
        tool: 'snapshot_fork',
        runId: reportRunId,
        title:
          `Snapshot fork: ${request.trials.length} trial(s) on ${resolved.machine} ${resolved.videoStandard}`.slice(
            0,
            200
          ),
        createdAt: reportDate.toISOString(),
        serverVersion: deps.serverVersion,
        build: resolved.build,
        machine: resolved.machine,
        videoStandard: resolved.videoStandard,
        status: 'completed',
        ok: false,
        summary: {
          source: resolved.source,
          trials: request.trials.length,
          framesTotal: request.trials.reduce((sum, trial) => sum + trial.frames, 0),
          workerMode: request.workerMode,
          effectiveConcurrency: request.effectiveConcurrency
        },
        warnings: [...preflightWarnings]
      }
      const created = await createReportProgressWriter(deps.store, {
        runId: reportRunId,
        tool: 'snapshot_fork',
        manifest,
        ...(deps.compactCapBytes !== undefined ? { compactCapBytes: deps.compactCapBytes } : {})
      })
      writer = created.writer
      finalReportFn = created.finalReport
    }

    workspace = await mkdtemp(join(tmpdir(), 'commodore-snapshot-fork-'))
    workerCopy = await copyVerifiedSnapshotForWorkers(resolved.prepared, workspace)
    workerPrepared = {
      ...resolved.prepared,
      path: workerCopy.path,
      sha256: workerCopy.sha256,
      bytes: workerCopy.bytes,
      cleanup(): void {
        // The worker copy cleanup is owned by workerCopy.
      }
    }
  } catch (error) {
    const cleanupErrors: string[] = []
    if (workerCopy !== undefined) {
      try {
        workerCopy.cleanup()
      } catch (cleanupError) {
        cleanupErrors.push(`cleaning snapshot copy: ${sentence(errorMessage(cleanupError))}`)
      }
    }
    if (workspace !== undefined) {
      try {
        await rm(workspace, { recursive: true, force: true })
      } catch (cleanupError) {
        cleanupErrors.push(`removing temporary workspace: ${sentence(errorMessage(cleanupError))}`)
      }
    }
    if (resolved !== undefined) {
      try {
        await resolved.cleanup()
      } catch (cleanupError) {
        cleanupErrors.push(`cleaning snapshot source: ${sentence(errorMessage(cleanupError))}`)
      }
    }
    if (cleanupErrors.length > 0) {
      throw new Error(
        `${sentence(errorMessage(error))} Snapshot fork preflight cleanup also failed: ${cleanupErrors.join('; ')}`,
        error instanceof Error ? { cause: error } : undefined
      )
    }
    throw error
  }

  const resolvedSource = resolved as ResolvedSource
  const preparedForWorkers = workerPrepared as PreparedSnapshot
  const signal = deps.signal ?? new AbortController().signal
  const wallClock = deps.wallClock ?? Date.now
  const dateNow = deps.now ?? (() => new Date())
  const cleanupGraceMs = deps.cleanupGraceMs ?? CLEANUP_GRACE_MS
  const executionStartMs = wallClock()
  const overallDeadline = createWallDeadline(request.overallTimeoutMs, wallClock)
  const warnings: string[] = [...preflightWarnings]
  const rows: Array<SnapshotForkTrialResult | undefined> = new Array(request.trials.length)
  const states: Array<'pending' | 'running' | 'done'> = request.trials.map(() => 'pending')
  const allWorkers = new Set<WorkerHandle>()
  const cleanupFailures: string[] = []
  let nextIndex = 0
  let finishedCount = 0
  let failFastTriggered = false
  let preflightStopped = false
  let outerCancelled = false
  let outerTimedOut = false
  let progressChain: Promise<void> = Promise.resolve()
  const useFreshWorkers =
    request.workerMode === 'fresh' ||
    (request.workerMode === 'reuse' &&
      (resolvedSource.sidModel !== undefined ||
        resolvedSource.machine === 'c64' ||
        resolvedSource.machine === 'c128') &&
      (deps.hiddenStateReuseDeterministic ?? DEFAULT_HIDDEN_STATE_REUSE_DETERMINISTIC) === false)

  const addCleanupFailure = (message: string): void => {
    const text = sentence(message)
    if (!cleanupFailures.includes(text)) cleanupFailures.push(text)
  }

  const recordWarning = (message: string): void => {
    const text = sentence(message)
    if (!warnings.includes(text)) warnings.push(text)
  }

  const globalAbortCause = (): 'cancelled' | 'timeout' | null => {
    if (signal.aborted) return 'cancelled'
    if (overallDeadline.expired()) return 'timeout'
    return null
  }

  const onAbort = (): void => {
    outerCancelled = true
  }
  if (signal.aborted) outerCancelled = true
  else signal.addEventListener('abort', onAbort, { once: true })

  const progressShape = (
    status: 'running' | SnapshotForkStatus,
    summary: SnapshotForkSummary,
    updatedAt: string
  ): Record<string, unknown> => ({
    schemaVersion: 1,
    runId: runId as string,
    tool: 'snapshot_fork',
    status,
    totalTrials: request.trials.length,
    completedTrials: summary.completed,
    passedTrials: summary.passed,
    failedTrials: summary.failed,
    skippedTrials: summary.skipped,
    timeoutTrials: summary.timeout,
    cancelledTrials: summary.cancelled,
    updatedAt
  })

  const enqueueProgress = (fn: () => Promise<void>): Promise<void> => {
    const next = progressChain.then(fn, fn)
    progressChain = next.catch(() => undefined)
    return next
  }

  const liveSummary = (): SnapshotForkSummary => summarizeRows(rows)

  const writeRunningProgressIfDue = async (): Promise<void> => {
    if (writer === undefined || runId === undefined) return
    if (
      finishedCount <= 0 ||
      finishedCount >= request.trials.length ||
      finishedCount % request.progressEveryTrials !== 0
    ) {
      return
    }
    const updatedAt = dateNow().toISOString()
    const update = progressShape('running', liveSummary(), updatedAt)
    const line = { ...update }
    try {
      await enqueueProgress(() => writer!.writeProgress(update, line))
    } catch (error) {
      recordWarning(`Snapshot fork progress update failed: ${sentence(errorMessage(error))}`)
    }
  }

  const triggerFailFast = (): void => {
    if (request.failFast && !failFastTriggered) failFastTriggered = true
  }

  const finishTrial = async (index: number, outcome: TrialOutcome): Promise<void> => {
    rows[index] = outcome.result
    states[index] = 'done'
    finishedCount += 1
    if (request.failFast && !outcome.result.ok && outcome.result.status !== 'cancelled') {
      triggerFailFast()
    }
    await writeRunningProgressIfDue()
  }

  const stopWorker = async (worker: WorkerHandle): Promise<void> => {
    if (worker.stopped) return
    try {
      await releaseAllInputs(worker.control as unknown as Parameters<typeof releaseAllInputs>[0])
    } catch (error) {
      addCleanupFailure(`releasing held inputs: ${errorMessage(error)}`)
    }
    if (typeof worker.session.clearKnownCheckpoints === 'function') {
      try {
        await worker.session.clearKnownCheckpoints()
      } catch (error) {
        addCleanupFailure(`clearing checkpoints: ${errorMessage(error)}`)
      }
    }
    try {
      await worker.session.stop()
      worker.stopped = true
    } catch (error) {
      addCleanupFailure(`stopping worker emulator: ${errorMessage(error)}`)
    }
  }

  const startWorker = async (warp: boolean, startDeadline: WallDeadline): Promise<WorkerHandle> => {
    let lastError: unknown
    for (let attempt = 1; attempt <= MAX_WORKER_START_ATTEMPTS; attempt += 1) {
      const session = deps.createSession()
      try {
        const options: ViceSessionStartOptions = {
          machine: resolvedSource.machine,
          headless: true,
          textMonitor: true,
          videoStandard: resolvedSource.videoStandard === 'PAL' ? 'pal' : 'ntsc',
          warp,
          ...(resolvedSource.model !== undefined ? { model: resolvedSource.model } : {}),
          ...(resolvedSource.sidModel !== undefined
            ? { sidModel: resolvedSource.sidModel as ViceSessionStartOptions['sidModel'] }
            : {})
        }
        await raceAbort(session.start(options), signal, startDeadline, 'snapshot_fork worker start')
        const control = deps.createControl({
          session,
          machine: resolvedSource.machine,
          videoStandard: resolvedSource.videoStandard,
          artifacts: deps.store
        })
        const worker: WorkerHandle = { session, control, warp, stopped: false }
        allWorkers.add(worker)
        return worker
      } catch (error) {
        try {
          await session.stop()
        } catch (stopError) {
          addCleanupFailure(`stopping failed worker start: ${errorMessage(stopError)}`)
        }
        lastError = error
        if (
          isRunAbortedError(error) ||
          signal.aborted ||
          startDeadline.expired() ||
          !isPortCollisionError(error) ||
          attempt === MAX_WORKER_START_ATTEMPTS
        ) {
          throw error
        }
      }
    }
    throw lastError
  }

  const settleOperations = async (active: Set<Promise<void>>): Promise<void> => {
    if (active.size === 0) return
    const pending = [...active]
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        Promise.all(pending).then(() => undefined),
        new Promise<void>((resolvePromise) => {
          timer = setTimeout(resolvePromise, 500)
          if (typeof timer.unref === 'function') timer.unref()
        })
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  const runTrialOnWorker = async (
    worker: WorkerHandle,
    trial: ResolvedSnapshotForkTrial,
    seed: TrialSeed,
    trialDeadline: WallDeadline
  ): Promise<TrialOutcome> => {
    const startedAt = wallClock()
    const activeOperations = new Set<Promise<void>>()
    const deadline = combinedDeadline(overallDeadline, trialDeadline)
    const bounded = async <T>(label: string, operation: () => Promise<T>): Promise<T> => {
      const cause = globalAbortCause()
      if (cause !== null) {
        if (cause === 'cancelled') outerCancelled = true
        else outerTimedOut = true
        throw new TrialStop('cancelled', `${label} aborted`)
      }
      if (failFastTriggered) throw new TrialStop('failfast', 'failFast stopped scheduling')
      if (trialDeadline.expired()) throw new TrialStop('timeout', `${label} timed out`)
      const promise = operation()
      let tracked = Promise.resolve()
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
      return await raceAbort(promise, signal, deadline, `snapshot_fork ${label}`)
    }

    let framesAdvanced = 0
    let cyclesDeltaValue = 0
    let inputEventsApplied = 0
    let initialFrom: TimingSnapshot | undefined
    let latestTo: TimingSnapshot | undefined
    let checksEvaluator: RunFramesChecksEvaluator | null = null
    let invariantsEvaluator: RunFramesInvariantEvaluator | null = null
    const invariantEvaluationFailures: Array<{
      kind: 'check' | 'invariant'
      message: string
      frame?: number
    }> = []
    let foreignStops = 0
    let status: SnapshotForkTrialStatus = 'completed'
    let ok = true
    let trialError: { kind: string; message: string } | undefined
    let recycle = false
    let globalStop: 'cancelled' | 'timeout' | null = null

    const checkHost: RunFramesCheckHost = {
      readMemory: async (address, size) => {
        const values = await worker.session.readMemory(address, address + size - 1)
        if (!Array.isArray(values) || values.length < size) {
          throw new Error('VICE returned a short memory read for a snapshot_fork assertion.')
        }
        const low = values[0] ?? 0
        if (size === 1) return low
        return low + (values[1] ?? 0) * 256
      },
      readRegister: async (register) => {
        const registers = normaliseRegisters(await worker.session.registers())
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
          worker.session as unknown as MemorySpaceReader,
          item.address,
          item.length,
          item.algorithm ?? 'fnv1a32',
          selector,
          resolvedSource.machine
        )
      }
    }
    const invariantHost: RunFramesInvariantHost = {
      ...checkHost,
      readTickCounter: async (address, width) => {
        const values = await worker.session.readMemory(address, address + width - 1)
        if (!Array.isArray(values) || values.length < width) {
          throw new Error('VICE returned a short tick counter read for snapshot_fork invariants.')
        }
        if (width === 1) return values[0] ?? 0
        return (values[0] ?? 0) + (values[1] ?? 0) * 256
      }
    }

    try {
      if (seed.checks !== undefined) {
        checksEvaluator = createRunFramesChecks(seed.checks, {
          finalFrame: trial.frames,
          frameAdvancePath: true
        })
      }
      if (seed.invariants !== undefined) {
        invariantsEvaluator = createRunFramesInvariants(seed.invariants, seed.tickAddress, {
          framesRequested: trial.frames,
          framesAdvanced: () => framesAdvanced,
          cyclesDelta: () => cyclesDeltaValue,
          cyclesPerFrame: resolvedSource.frameCycles
        })
      }

      await bounded('releasing held inputs', () =>
        releaseAllInputs(worker.control as unknown as Parameters<typeof releaseAllInputs>[0])
      )
      await bounded('restoring snapshot', async () => {
        if (typeof worker.control.restorePreparedSnapshot === 'function') {
          await worker.control.restorePreparedSnapshot(preparedForWorkers)
          return
        }
        await restorePreparedSnapshot(
          worker.session as unknown as Parameters<typeof restorePreparedSnapshot>[0],
          worker.control as unknown as Parameters<typeof restorePreparedSnapshot>[1],
          preparedForWorkers
        )
      })
      await bounded('resetting epoch', () => worker.control.resetEpoch(trial.boundaryLine))
      if (trial.memoryWrites !== undefined) {
        for (const write of trial.memoryWrites) {
          await bounded(
            `writing memory at $${write.address.toString(16).padStart(4, '0')}`,
            async () => {
              if (typeof worker.session.writeMemory !== 'function') {
                throw new Error('The emulator session does not support memoryWrites.')
              }
              await worker.session.writeMemory(write.address, Buffer.from(write.bytes))
            }
          )
        }
      }
      const align = await bounded('aligning to boundary line', () =>
        worker.control.frameAdvance({
          count: 0,
          align: true,
          boundaryLine: trial.boundaryLine,
          resume: false,
          timeoutMs: Math.max(1, Math.ceil(deadline.remainingMs())),
          signal
        })
      )
      if (!align.completed) {
        let pc = align.breakpoint?.pc
        if (pc === undefined) {
          try {
            pc = normaliseRegisters(await worker.session.registers()).pc
          } catch {
            pc = 0
          }
        }
        foreignStops += 1
        status = 'failed'
        ok = false
        trialError = {
          kind: 'foreign-stop',
          message: foreignStopMessage(align.breakpoint?.checkpoint ?? null, pc, framesAdvanced)
        }
      } else {
        initialFrom = align.to
        latestTo = align.to
        cyclesDeltaValue = 0

        const checksEveryFrames =
          isRecord(seed.checks) && typeof seed.checks.everyFrames === 'number'
            ? seed.checks.everyFrames
            : undefined
        const invariantCheckEvery =
          isRecord(seed.invariants) && typeof seed.invariants.checkEveryFrames === 'number'
            ? seed.invariants.checkEveryFrames
            : 1000
        let currentFrame = 0
        let eventPointer = 0

        while (status === 'completed') {
          const cause = globalAbortCause()
          if (cause !== null) {
            if (cause === 'cancelled') outerCancelled = true
            else outerTimedOut = true
            throw new TrialStop('cancelled', 'snapshot_fork aborted')
          }
          if (failFastTriggered) throw new TrialStop('failfast', 'failFast stopped scheduling')
          if (trialDeadline.expired()) {
            throw new TrialStop('timeout', `Trial "${trial.id}" timed out.`)
          }

          const eventsHere = seed.eventsByFrame.get(currentFrame)
          if (eventsHere !== undefined && eventsHere.length > 0) {
            const applied = await bounded('applying input events', () =>
              applyTrialInput(
                worker.control as unknown as Parameters<typeof applyTrialInput>[0],
                eventsHere,
                currentFrame,
                signal,
                deadline
              )
            )
            inputEventsApplied += applied
          }
          if (checksEvaluator !== null && checksEvaluator.shouldCheck(currentFrame, trial.frames)) {
            await bounded('evaluating checks', async () => {
              const evaluation = await checksEvaluator!.evaluate(currentFrame, checkHost)
              for (const failure of evaluation.failures) {
                invariantEvaluationFailures.push({
                  kind: 'check',
                  message: failure.message,
                  frame: failure.frame
                })
              }
            })
          }
          if (
            invariantsEvaluator !== null &&
            invariantsEvaluator.shouldCheck(currentFrame, trial.frames)
          ) {
            await bounded('evaluating invariants', async () => {
              const evaluation = await invariantsEvaluator!.evaluate(currentFrame, invariantHost)
              for (const failure of evaluation.failures) {
                invariantEvaluationFailures.push({
                  kind: 'check',
                  message: failure.message,
                  frame: failure.frame
                })
              }
              for (const failure of evaluation.invariantFailures) {
                invariantEvaluationFailures.push({
                  kind: 'invariant',
                  message: failure.message,
                  ...(failure.frame !== undefined ? { frame: failure.frame } : {})
                })
              }
            })
          }
          if (currentFrame >= trial.frames) break

          while (
            eventPointer < seed.eventFrames.length &&
            (seed.eventFrames[eventPointer] as number) <= currentFrame
          ) {
            eventPointer += 1
          }
          const nextEventFrame =
            eventPointer < seed.eventFrames.length
              ? Math.min(trial.frames, seed.eventFrames[eventPointer] as number)
              : trial.frames
          const nextCheck =
            checksEvaluator !== null
              ? (() => {
                  if (currentFrame >= trial.frames) return trial.frames
                  if (checksEveryFrames === undefined) return trial.frames
                  const next =
                    (Math.floor(currentFrame / checksEveryFrames) + 1) * checksEveryFrames
                  return next < trial.frames ? next : trial.frames
                })()
              : trial.frames
          const nextInvariant =
            invariantsEvaluator !== null
              ? (() => {
                  if (currentFrame >= trial.frames) return trial.frames
                  const next =
                    (Math.floor(currentFrame / invariantCheckEvery) + 1) * invariantCheckEvery
                  return next < trial.frames ? next : trial.frames
                })()
              : trial.frames
          const nextStop = Math.min(trial.frames, nextEventFrame, nextCheck, nextInvariant)
          if (nextStop <= currentFrame) {
            throw new Error('Snapshot fork could not determine the next frame boundary.')
          }
          const chunk = Math.min(MAX_SNAPSHOT_FORK_CHUNK, nextStop - currentFrame)
          const advance = await bounded(`advancing ${chunk} frames`, () =>
            worker.control.frameAdvance({
              count: chunk,
              align: false,
              boundaryLine: trial.boundaryLine,
              resume: false,
              timeoutMs: Math.max(1, Math.ceil(deadline.remainingMs())),
              signal
            })
          )
          if (advance.framesAdvanced > 0) {
            currentFrame += advance.framesAdvanced
            framesAdvanced = currentFrame
            latestTo = advance.to
            cyclesDeltaValue = latestTo.cycles - (initialFrom as TimingSnapshot).cycles
          }
          if (!advance.completed) {
            let pc = advance.breakpoint?.pc
            if (pc === undefined) {
              try {
                pc = normaliseRegisters(await worker.session.registers()).pc
              } catch {
                pc = 0
              }
            }
            foreignStops += 1
            status = 'failed'
            ok = false
            trialError = {
              kind: 'foreign-stop',
              message: foreignStopMessage(
                advance.breakpoint?.checkpoint ?? null,
                pc,
                framesAdvanced
              )
            }
            break
          }
          if (advance.framesAdvanced !== chunk) {
            throw new Error(
              `Snapshot fork frame advance advanced ${advance.framesAdvanced} of ${chunk} frames without reporting a foreign stop.`
            )
          }
        }
      }
    } catch (error) {
      if (error instanceof TrialStop) {
        if (error.kind === 'foreign-stop') {
          status = 'failed'
          ok = false
          trialError = { kind: 'foreign-stop', message: error.message }
        } else if (error.kind === 'timeout') {
          status = 'timeout'
          ok = false
          trialError = {
            kind: 'timeout',
            message: `Trial "${trial.id}" timed out after ${request.timeoutMs} ms.`
          }
          recycle = true
        } else {
          const global = globalAbortCause()
          if (global !== null) {
            if (global === 'cancelled') outerCancelled = true
            else outerTimedOut = true
            status = 'cancelled'
            ok = false
            globalStop = global
            trialError = {
              kind: 'cancelled',
              message: `Trial "${trial.id}" was cancelled because snapshot_fork was ${global === 'timeout' ? 'timed out' : 'cancelled'}.`
            }
          } else if (error.kind === 'failfast' || failFastTriggered) {
            status = 'cancelled'
            ok = false
            trialError = {
              kind: 'cancelled',
              message: `Trial "${trial.id}" was cancelled because failFast stopped scheduling.`
            }
          } else {
            status = 'cancelled'
            ok = false
            trialError = {
              kind: 'cancelled',
              message: `Trial "${trial.id}" was cancelled.`
            }
          }
        }
      } else {
        const global = globalAbortCause()
        if (global !== null) {
          if (global === 'cancelled') outerCancelled = true
          else outerTimedOut = true
          status = 'cancelled'
          ok = false
          globalStop = global
          trialError = {
            kind: 'cancelled',
            message: `Trial "${trial.id}" was cancelled because snapshot_fork was ${global === 'timeout' ? 'timed out' : 'cancelled'}.`
          }
        } else if (failFastTriggered) {
          status = 'cancelled'
          ok = false
          trialError = {
            kind: 'cancelled',
            message: `Trial "${trial.id}" was cancelled because failFast stopped scheduling.`
          }
        } else if (
          trialDeadline.expired() ||
          (isRunAbortedError(error) && error.cause === 'timeout')
        ) {
          status = 'timeout'
          ok = false
          trialError = {
            kind: 'timeout',
            message: `Trial "${trial.id}" timed out after ${request.timeoutMs} ms.`
          }
          recycle = true
        } else if (isRunAbortedError(error) && error.cause === 'cancelled') {
          status = 'cancelled'
          ok = false
          trialError = {
            kind: 'cancelled',
            message: `Trial "${trial.id}" was cancelled.`
          }
        } else {
          status = 'failed'
          ok = false
          recycle = true
          trialError = {
            kind: 'worker-error',
            message: sentence(errorMessage(error))
          }
        }
      }
    } finally {
      try {
        await releaseAllInputs(worker.control as unknown as Parameters<typeof releaseAllInputs>[0])
      } catch (error) {
        recordWarning(
          `Snapshot fork could not release trial "${trial.id}" inputs: ${sentence(errorMessage(error))}`
        )
        if (status === 'completed' && ok) {
          status = 'failed'
          ok = false
          recycle = true
          trialError = {
            kind: 'worker-error',
            message: sentence(`Could not release trial inputs: ${errorMessage(error)}`)
          }
        }
      }
      await settleOperations(activeOperations)
    }

    const checksSummary =
      trial.checks !== undefined
        ? checksEvaluator !== null
          ? checksEvaluator.summary()
          : emptyChecksSummary()
        : undefined
    const invariantBase =
      trial.invariants !== undefined
        ? invariantsEvaluator !== null
          ? invariantsEvaluator.summary()
          : emptyInvariantsSummary()
        : undefined
    const invariantsSummary =
      invariantBase !== undefined
        ? {
            ...invariantBase,
            boundaryStops: framesAdvanced,
            foreignStops
          }
        : undefined
    if (status === 'completed') {
      const checkFailure = checksSummary?.failures[0]
      const invariantFailure = invariantEvaluationFailures[0]
      if (checkFailure !== undefined) {
        ok = false
        trialError = { kind: 'check', message: checkFailure.message }
      } else if (invariantFailure !== undefined) {
        ok = false
        trialError = { kind: invariantFailure.kind, message: invariantFailure.message }
      }
      if (ok && framesAdvanced !== trial.frames) {
        ok = false
        trialError = {
          kind: 'worker-error',
          message: `Trial "${trial.id}" advanced ${framesAdvanced} of ${trial.frames} frames without a foreign stop.`
        }
        status = 'failed'
        recycle = true
      }
    } else {
      ok = false
    }

    let cyclesPerFrame: number | null = null
    let cycleDrift = 0
    let cyclesDelta = cyclesDeltaValue
    if (framesAdvanced > 0) {
      cyclesPerFrame = resolvedSource.frameCycles
      cycleDrift = cyclesDelta - framesAdvanced * resolvedSource.frameCycles
    } else if (initialFrom !== undefined && latestTo !== undefined) {
      cyclesDelta = latestTo.cycles - initialFrom.cycles
      cycleDrift = 0
    }
    const wallMs = Math.max(0, wallClock() - startedAt)
    const result: SnapshotForkTrialResult = {
      index: trial.index,
      id: trial.id,
      ...(trial.label !== undefined ? { label: trial.label } : {}),
      warpUsed: trial.warp,
      ok,
      status,
      framesRequested: trial.frames,
      framesAdvanced,
      cyclesDelta,
      cyclesPerFrame,
      cycleDrift,
      wallMs,
      ...(checksSummary !== undefined ? { checksSummary } : {}),
      ...(invariantsSummary !== undefined ? { invariantsSummary } : {}),
      inputEventsApplied,
      ...(trialError !== undefined ? { error: trialError } : {})
    }
    return { result, recycle, globalStop }
  }

  const cleanupExecutionResources = async (): Promise<void> => {
    const cleanupOutcome = await runBoundedCleanup(
      'snapshot_fork cleanup',
      async () => {
        for (const worker of allWorkers) {
          await stopWorker(worker)
        }
        try {
          workerCopy?.cleanup()
        } catch (error) {
          addCleanupFailure(`cleaning snapshot copy: ${errorMessage(error)}`)
        }
        try {
          await resolvedSource.cleanup()
        } catch (error) {
          addCleanupFailure(`cleaning snapshot source: ${errorMessage(error)}`)
        }
        if (workspace !== undefined) {
          try {
            await rm(workspace, { recursive: true, force: true })
          } catch (error) {
            addCleanupFailure(`removing temporary workspace: ${errorMessage(error)}`)
          }
        }
      },
      cleanupGraceMs
    )
    if (!cleanupOutcome.ok) {
      addCleanupFailure(cleanupOutcome.error ?? 'Cleanup failed.')
    }
  }

  try {
    const preAbort = globalAbortCause()
    if (preAbort !== null) {
      if (preAbort === 'cancelled') outerCancelled = true
      else outerTimedOut = true
      for (const trial of request.trials) {
        const result = makeSkippedRow(
          trial,
          'skipped',
          preAbort === 'cancelled'
            ? `Trial "${trial.id}" was skipped because snapshot_fork was cancelled.`
            : `Trial "${trial.id}" was skipped because snapshot_fork timed out.`
        )
        rows[trial.index] = result
        states[trial.index] = 'done'
      }
    } else if (useFreshWorkers) {
      const workerSlotCount = request.effectiveConcurrency
      const runFreshSlot = async (): Promise<void> => {
        while (true) {
          const cause = globalAbortCause()
          if (cause !== null) {
            if (cause === 'cancelled') outerCancelled = true
            else outerTimedOut = true
            break
          }
          if (failFastTriggered || preflightStopped) break
          if (nextIndex >= request.trials.length) break
          const index = nextIndex
          nextIndex += 1
          const trial = request.trials[index] as ResolvedSnapshotForkTrial
          const seed = trialSeeds[index] as TrialSeed
          states[index] = 'running'
          const trialDeadline = createWallDeadline(request.timeoutMs, wallClock)
          const deadline = combinedDeadline(overallDeadline, trialDeadline)
          let worker: WorkerHandle | undefined
          try {
            worker = await startWorker(trial.warp, deadline)
          } catch (error) {
            const global = globalAbortCause()
            if (
              global !== null ||
              (isRunAbortedError(error) && (signal.aborted || overallDeadline.expired()))
            ) {
              const resolvedGlobal = global ?? (signal.aborted ? 'cancelled' : 'timeout')
              if (resolvedGlobal === 'cancelled') outerCancelled = true
              else outerTimedOut = true
              await finishTrial(index, {
                result: {
                  ...makeSkippedRow(trial, 'skipped', ''),
                  status: 'cancelled',
                  ok: false,
                  error: {
                    kind: 'cancelled',
                    message: `Trial "${trial.id}" was cancelled because snapshot_fork was ${resolvedGlobal === 'timeout' ? 'timed out' : 'cancelled'}.`
                  }
                },
                recycle: false,
                globalStop: resolvedGlobal
              })
            } else if (trialDeadline.expired()) {
              await finishTrial(index, {
                result: {
                  ...makeSkippedRow(trial, 'skipped', ''),
                  status: 'timeout',
                  ok: false,
                  error: {
                    kind: 'timeout',
                    message: `Trial "${trial.id}" timed out after ${request.timeoutMs} ms.`
                  }
                },
                recycle: false,
                globalStop: null
              })
            } else {
              preflightStopped = true
              await finishTrial(index, {
                result: {
                  ...makeSkippedRow(trial, 'skipped', ''),
                  status: 'failed',
                  ok: false,
                  error: { kind: 'worker-error', message: sentence(errorMessage(error)) }
                },
                recycle: false,
                globalStop: null
              })
              break
            }
            continue
          }
          try {
            const outcome = await runTrialOnWorker(worker, trial, seed, trialDeadline)
            if (outcome.globalStop !== null) {
              if (outcome.globalStop === 'cancelled') outerCancelled = true
              else outerTimedOut = true
            }
            await finishTrial(index, outcome)
          } finally {
            await stopWorker(worker)
          }
        }
      }
      await Promise.all(Array.from({ length: workerSlotCount }, () => runFreshSlot()))
    } else {
      const initialWarp = request.trials[0]?.warp ?? true
      const workerCount = request.effectiveConcurrency
      const initialResults = await Promise.allSettled(
        Array.from({ length: workerCount }, (_, index) => {
          const warp = request.trials[index]?.warp ?? initialWarp
          return startWorker(warp, overallDeadline)
        })
      )
      const workers: WorkerHandle[] = []
      let initialFailure: unknown
      let initialAbort = false
      for (const result of initialResults) {
        if (result.status === 'fulfilled') {
          workers.push(result.value)
        } else {
          if (initialFailure === undefined) initialFailure = result.reason
        }
      }
      if (initialFailure !== undefined) {
        const global = globalAbortCause()
        if (
          global !== null ||
          (isRunAbortedError(initialFailure) && (signal.aborted || overallDeadline.expired()))
        ) {
          const resolvedGlobal = global ?? (signal.aborted ? 'cancelled' : 'timeout')
          if (resolvedGlobal === 'cancelled') outerCancelled = true
          else outerTimedOut = true
          initialAbort = true
        } else {
          preflightStopped = true
        }
        for (const trial of request.trials) {
          if (rows[trial.index] !== undefined) continue
          rows[trial.index] = makeSkippedRow(
            trial,
            initialAbort ? 'skipped' : 'worker-preflight-error',
            initialAbort
              ? `Trial "${trial.id}" was skipped because snapshot_fork was ${outerTimedOut ? 'timed out' : 'cancelled'}.`
              : `Trial "${trial.id}" was skipped because the initial VICE worker pool failed to start: ${sentence(errorMessage(initialFailure))}`
          )
          states[trial.index] = 'done'
        }
        for (const worker of workers) await stopWorker(worker)
      } else {
        const runReuseWorker = async (worker: WorkerHandle): Promise<void> => {
          let currentWorker: WorkerHandle | undefined = worker
          let needsRecycle = false
          while (true) {
            const cause = globalAbortCause()
            if (cause !== null) {
              if (cause === 'cancelled') outerCancelled = true
              else outerTimedOut = true
              break
            }
            if (failFastTriggered || preflightStopped) break
            if (nextIndex >= request.trials.length) break
            const index = nextIndex
            nextIndex += 1
            const trial = request.trials[index] as ResolvedSnapshotForkTrial
            const seed = trialSeeds[index] as TrialSeed
            states[index] = 'running'
            const trialDeadline = createWallDeadline(request.timeoutMs, wallClock)
            const deadline = combinedDeadline(overallDeadline, trialDeadline)

            if (needsRecycle || currentWorker === undefined || currentWorker.warp !== trial.warp) {
              if (currentWorker !== undefined) {
                await stopWorker(currentWorker)
                currentWorker = undefined
              }
              needsRecycle = false
              try {
                currentWorker = await startWorker(trial.warp, deadline)
              } catch (error) {
                const global = globalAbortCause()
                if (
                  global !== null ||
                  (isRunAbortedError(error) && (signal.aborted || overallDeadline.expired()))
                ) {
                  const resolvedGlobal = global ?? (signal.aborted ? 'cancelled' : 'timeout')
                  if (resolvedGlobal === 'cancelled') outerCancelled = true
                  else outerTimedOut = true
                  await finishTrial(index, {
                    result: {
                      ...makeSkippedRow(trial, 'skipped', ''),
                      status: 'cancelled',
                      ok: false,
                      error: {
                        kind: 'cancelled',
                        message: `Trial "${trial.id}" was cancelled because snapshot_fork was ${resolvedGlobal === 'timeout' ? 'timed out' : 'cancelled'}.`
                      }
                    },
                    recycle: false,
                    globalStop: resolvedGlobal
                  })
                } else if (trialDeadline.expired()) {
                  await finishTrial(index, {
                    result: {
                      ...makeSkippedRow(trial, 'skipped', ''),
                      status: 'timeout',
                      ok: false,
                      error: {
                        kind: 'timeout',
                        message: `Trial "${trial.id}" timed out after ${request.timeoutMs} ms.`
                      }
                    },
                    recycle: false,
                    globalStop: null
                  })
                } else {
                  preflightStopped = true
                  await finishTrial(index, {
                    result: {
                      ...makeSkippedRow(trial, 'skipped', ''),
                      status: 'failed',
                      ok: false,
                      error: { kind: 'worker-error', message: sentence(errorMessage(error)) }
                    },
                    recycle: false,
                    globalStop: null
                  })
                  break
                }
                continue
              }
            }
            const activeWorker = currentWorker as WorkerHandle
            const outcome = await runTrialOnWorker(activeWorker, trial, seed, trialDeadline)
            if (outcome.globalStop !== null) {
              if (outcome.globalStop === 'cancelled') outerCancelled = true
              else outerTimedOut = true
            }
            await finishTrial(index, outcome)
            if (outcome.recycle) {
              needsRecycle = true
            }
          }
        }
        await Promise.all(workers.map((worker) => runReuseWorker(worker)))
      }
    }
  } finally {
    try {
      await cleanupExecutionResources()
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }

  // Fill any remaining unscheduled rows deterministically.
  for (let index = 0; index < request.trials.length; index += 1) {
    if (rows[index] !== undefined && states[index] === 'done') continue
    const trial = request.trials[index] as ResolvedSnapshotForkTrial
    const outer = outerCancelled || signal.aborted ? 'cancelled' : outerTimedOut ? 'timeout' : null
    const kind =
      outer !== null ? 'skipped' : preflightStopped ? 'worker-preflight-error' : 'skipped'
    const message =
      kind === 'worker-preflight-error'
        ? `Trial "${trial.id}" was skipped because a worker failed preflight.`
        : outer === 'cancelled'
          ? `Trial "${trial.id}" was skipped because snapshot_fork was cancelled.`
          : outer === 'timeout'
            ? `Trial "${trial.id}" was skipped because snapshot_fork timed out.`
            : failFastTriggered
              ? `Trial "${trial.id}" was skipped because failFast stopped scheduling after another trial failed.`
              : `Trial "${trial.id}" was skipped.`
    rows[index] = makeSkippedRow(trial, kind, message)
    states[index] = 'done'
  }

  if (outerCancelled || signal.aborted) outerCancelled = true

  const finalRows = rows.map((row) => row as SnapshotForkTrialResult)
  let topStatus: SnapshotForkStatus
  if (outerCancelled || signal.aborted) topStatus = 'cancelled'
  else if (outerTimedOut) topStatus = 'timeout'
  else if (
    failFastTriggered ||
    preflightStopped ||
    finalRows.some((row) => row.status === 'failed' || row.status === 'skipped')
  ) {
    topStatus = 'failed'
  } else {
    topStatus = 'completed'
  }

  if (cleanupFailures.length > 0) {
    const cleanupMessage = `Snapshot fork cleanup failed: ${cleanupFailures.join('; ')}`
    warnings.push(cleanupMessage)
    if (topStatus === 'completed') topStatus = 'failed'
  }

  const summary = summarizeRows(finalRows)
  const warpUsed = request.trials.some((trial) => trial.warp)
  const frames = request.trials.map((trial) => trial.frames)
  const framesSummary = {
    min: Math.min(...frames),
    max: Math.max(...frames),
    total: frames.reduce((sum, count) => sum + count, 0),
    requested: request.framesRequested
  }
  const ok =
    topStatus === 'completed' && finalRows.every((row) => row.status === 'completed' && row.ok)
  const wallMs = Math.max(0, wallClock() - executionStartMs)

  const result: SnapshotForkResult = {
    schemaVersion: 1,
    tool: 'snapshot_fork',
    ok,
    status: topStatus,
    source: resolvedSource.source,
    snapshot: resolvedSource.snapshot,
    build: resolvedSource.build,
    machine: resolvedSource.machine,
    videoStandard: resolvedSource.videoStandard,
    ...(resolvedSource.model !== undefined ? { model: resolvedSource.model } : {}),
    warpUsed,
    concurrencyRequested: request.concurrency,
    effectiveConcurrency: request.effectiveConcurrency,
    workerMode: request.workerMode,
    framesSummary,
    wallMs,
    summary,
    trials: finalRows,
    warnings: [...new Set(warnings)],
    reportPath: writer !== undefined ? writer.paths.reportPath : null,
    progressPath: writer !== undefined ? writer.paths.progressPath : null,
    ...(request.exportPath !== undefined ? { exportPath: request.exportPath } : {})
  }

  if (writer !== undefined && finalReportFn !== undefined && runId !== undefined) {
    try {
      const updatedAt = dateNow().toISOString()
      const update = progressShape(topStatus, summary, updatedAt)
      const line = { ...update }
      await writer.writeProgress(update, line)
      const written = await finalReportFn(result as unknown as Record<string, unknown>)
      result.reportPath = written.reportPath
      result.progressPath = written.progressPath
    } catch (error) {
      throw new Error(
        `Snapshot fork could not write its report: ${sentence(errorMessage(error))}`,
        { cause: error }
      )
    }
    if (request.exportPath !== undefined && exportRelative !== undefined) {
      try {
        const reportBytes = await readFile(result.reportPath as string)
        await writeProjectExport(deps.projectDir, exportRelative, reportBytes, {
          overwrite: request.overwrite
        })
      } catch (error) {
        throw new Error(
          `Snapshot fork could not export its report: ${sentence(errorMessage(error))}`,
          { cause: error }
        )
      }
    }
  }

  return result
}
