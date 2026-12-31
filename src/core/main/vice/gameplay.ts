// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import type { Stats } from 'node:fs'
import { chmod, lstat, readFile, realpath, rm } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { PNG } from 'pngjs'
import type { ToolPermission } from '../../shared/ai'
import type { BuildIdentity, BuildResult, FrameBudgetMarker, MachineId } from '../../shared/types'
import {
  parseFrameBudgetMarker,
  type ActiveBudgetSpec,
  type ActiveSubsystemSpec
} from '../../shared/types'
import { C64_PALETTE } from '../../shared/c64/palette'
import { normaliseRegisters } from '../../shared/registers'
import type { ArtifactStore } from './artifacts'
import { evaluateAssertions, memoryAssertionLength, type MemoryAssertion } from './assertions'
import { verifyBuildArtifact, readBuildManifest } from './buildStore'
import type { Region } from './capture'
import type { ViceRegisterMap } from './client'
import type { WaitCondition, WaitForConditionResult, WaitRegister, WaitCompare } from './conditions'
import {
  assertScenarioRuntimeStepLimit,
  compileGameplayScenario,
  isFatalScenarioFailure,
  memoryHashFailureDetails,
  normalizeScenarioRetryPolicy,
  normalizeScenarioTimeoutMs,
  normalizeScenarioVars,
  validateSafeRegex,
  type CompiledScenario,
  type CompiledScenarioStep,
  type ScenarioMemoryHashAssertion,
  type ScenarioReadySpec,
  type ScenarioResolvedBudget,
  type ScenarioVars
} from './scenarioCompiler'
import {
  analyzeActiveFrameBudget,
  resolveActiveFrameBudgetConfig,
  summarizeActiveVicDma,
  type ActiveVicDmaEstimate
} from './activeFrameBudget'
import { computeChecksum } from './checksum'
import {
  computeVicDmaForBucket,
  decodeVicDmaRegisters,
  isBadlineEligible,
  spriteDmaCyclesPerLine,
  type VicDmaRegisters
} from './rasterHeatmap'
import {
  readMemoryRangeWithSpace,
  type MemorySpaceReader,
  type MemorySpaceSelector
} from './memorySpaces'
import { executeWait, validateWaitRequest, type WaitExecutionResult } from './waits'
import type { NormalizedWaitRequest, WaitHost } from './conditions'
import {
  ViceControl,
  type JoystickOptions,
  type JoystickResult,
  type SnapshotInfo,
  type SnapshotLoadResult,
  type TimingSnapshot
} from './control'
import { diffPng } from './diff'
import { DEFAULT_CROP_MODE, type CropMetadata, type DisplayGeometry } from './display'
import {
  DEFAULT_FRAME_BUDGET_FRAMES,
  DEFAULT_FRAME_BUDGET_WARMUP,
  MAX_FRAME_BUDGET_TIMEOUT_MS,
  resolveFrameBudgetMarker,
  runFrameBudget,
  type FrameBudgetMarkerResolution,
  type FrameBudgetRequest,
  type FrameBudgetResult,
  type FrameBudgetSession
} from './frameBudget'
import {
  deterministicReportHash,
  generateRunId,
  writeFlatReportBundle,
  type ReportManifestCore,
  type ReportStatus
} from './reportManifest'
import { createOwnedCheckpoint, deleteOwnedCheckpoint, supportsRunToEntry } from './checkpoints'
import { artifactTempName, preflightProjectPath, writeProjectExport } from './projectExport'
import { parseSnapshotManifest, type SnapshotManifest } from './snapshot'
import { keyboardMatrixCapability, keyboardMatrixUnsupportedReason } from './keyboardMatrix'
import { machineProfile, type VideoStandard } from './machineProfiles'
import { parseProfileWithAttribution, type ProfileRow } from './profiler'
import { decodeLiveScreenText } from './screenDecoder'
import { TEXT_MONITOR_UNAVAILABLE_MESSAGE, ViceSession, type StopInfo } from './session'
import { SymbolIndex } from './symbols'
import type { ExecutionTraceResult } from './trace'

export const GAMEPLAY_SCHEMA_VERSION = 1
export const MIN_MAX_FRAMES = 1
export const DEFAULT_MAX_FRAMES = 1200
export const MAX_FRAMES = 3600
export const MAX_SCENARIO_STEPS = 1000
export const MAX_SCENARIO_BYTES = 1024 * 1024
export const GAMEPLAY_WALL_BUDGET_MS = 300_000
export const GAMEPLAY_CLEANUP_GRACE_MS = 10_000
export const MAX_INLINE_IMAGES = 4
export const MAX_INLINE_IMAGE_BYTES = 1024 * 1024
export const MAX_CAPTURE_NAME_LENGTH = 80
export const MAX_LABEL_LENGTH = 200
export const MAX_MEASURE_NAME_LENGTH = 80
export const MAX_REPORT_NAME_LENGTH = 48
export const MAX_CHECKPOINT_NAME_LENGTH = 64
export const MAX_SCREEN_TEXT_REGEX_LENGTH = 128
export const MAX_SCREEN_TEXT_CONTAINS_LENGTH = 200
export const MAX_MEMORY_DUMP_BYTES = 128 * 1024
export const MAX_MEMORY_DUMP_RANGES = 16
export const MAX_FAILURE_EVIDENCE = 10
export const DEFAULT_WAIT_FRAMES = 120
export const MIN_JOYSTICK_FRAMES = 1
export const MAX_JOYSTICK_FRAMES = 600

export { validateSafeRegex } from './scenarioCompiler'
export type { CompiledScenario, ScenarioSchemaVersion, ScenarioVars } from './scenarioCompiler'

const FILE_MODE = 0o600
const MAX_FRAME_ADVANCE_CHUNK = 1000
const SAFE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

const EMULATOR_CONTROL_MESSAGE =
  'Gameplay test requires the emulator-control permission; start the server with --emulator-control or --agent.'
const SNAPSHOT_WRITE_MESSAGE =
  'Gameplay test snapshot restore requires the emulator-write permission; start the server with --full or --agent.'
const CHECKPOINT_WRITE_MESSAGE =
  'Gameplay test checkpoint step requires the emulator-write permission; start the server with --full or --agent.'
const RESTORE_WRITE_MESSAGE =
  'Gameplay test restore step requires the emulator-write permission; start the server with --full or --agent.'
const EXPORT_WRITE_MESSAGE =
  'Gameplay test project report export requires the write permission; start the server with --project-write.'

export type GameplayTarget = 'isolated' | 'primary'
export type GameplaySource = 'last_build' | 'running' | 'build_id'
export type GameplayIncludeImages = 'none' | 'failures' | 'all'

export interface GameplayWaitConditionMemory {
  type: 'memory'
  address: number
  size: 1 | 2
  compare: WaitCompare
  value?: number
}

export interface GameplayWaitConditionRegister {
  type: 'register'
  register: WaitRegister
  compare: WaitCompare
  value?: number
}

export interface GameplayWaitConditionRaster {
  type: 'raster'
  line: number
  cycle?: number
}

export interface GameplayWaitConditionFrame {
  type: 'frame'
  frame: number
}

export interface GameplayWaitConditionExpression {
  type: 'expression'
  expression: string
}

export type GameplayWaitCondition = WaitCondition

export interface GameplayMemoryAssertion extends MemoryAssertion {
  kind: 'memory'
}

export type GameplayMemoryHashAssertion = ScenarioMemoryHashAssertion

export interface GameplayRegisterAssertion {
  kind: 'register'
  register: 'A' | 'X' | 'Y' | 'SP' | 'PC' | 'FL'
  compare: 'eq' | 'ne'
  value: number
}

export interface GameplayScreenTextAssertion {
  kind: 'screenText'
  contains?: string
  regex?: string
}

export interface GameplayPixelAssertion {
  kind: 'pixel'
  x: number
  y: number
  color: number
}

export interface GameplaySymbolAssertion {
  kind: 'symbol'
  symbol: string
  compare: 'eq' | 'ne'
  value: number
}

export type GameplayAssertion =
  | GameplayMemoryAssertion
  | GameplayMemoryHashAssertion
  | GameplayRegisterAssertion
  | GameplayScreenTextAssertion
  | GameplayPixelAssertion
  | GameplaySymbolAssertion

export interface GameplayBudgetMeasureOptions {
  frames?: number
  warmupFrames?: number
  marker?: FrameBudgetMarker
  markerPolicy?: 'strict' | 'tolerant'
  budgetCycles?: number
  reservedCycles?: number
  boundaryLine?: number
  perFrame?: boolean
  includeWorstTrace?: boolean
}

export interface GameplayProfileMeasureOptions {
  top?: number
}

export type GameplayScenarioStep =
  | { op: 'waitFrames'; count: number }
  | {
      op: 'waitUntil'
      condition: GameplayWaitCondition
      conditions?: GameplayWaitCondition[]
      mode?: 'all' | 'any'
      minFrames?: number
      timeoutFrames: number
    }
  | {
      op: 'joystick'
      port: 1 | 2
      action: 'set' | 'press' | 'release'
      up?: boolean
      down?: boolean
      left?: boolean
      right?: boolean
      fire?: boolean
      frames?: number
    }
  | {
      op: 'keyboard'
      action: 'down' | 'up' | 'tap' | 'release'
      keys: string[]
      frames?: number
    }
  | {
      op: 'capture'
      name: string
      region?: Region
      includeImage?: boolean
    }
  | { op: 'assert'; assertion: GameplayAssertion; message?: string }
  | {
      op: 'assertUntil'
      condition: GameplayWaitCondition
      conditions?: GameplayWaitCondition[]
      mode?: 'all' | 'any'
      minFrames?: number
      timeoutFrames: number
      message?: string
    }
  | { op: 'checkpoint'; name: string }
  | { op: 'restore'; name: string }
  | {
      op: 'measure'
      kind: 'budget'
      name: string
      options?: GameplayBudgetMeasureOptions
    }
  | {
      op: 'measure'
      kind: 'profile'
      name: string
      options?: GameplayProfileMeasureOptions
    }
  | { op: 'measure'; kind: 'sid'; name: string; options?: Record<string, never> }
  | { op: 'endMeasure'; name: string }
  | { op: 'label'; text: string }

export interface GameplayScenario {
  schemaVersion: 1
  name?: string
  steps: GameplayScenarioStep[]
}

export interface GameplayScenarioV2 {
  schemaVersion: 2
  name?: string
  vars?: Record<string, boolean | number | string>
  macros?: Record<string, unknown>
  ready?: unknown
  steps: unknown[]
  [key: string]: unknown
}

export type GameplayScenarioInput = GameplayScenario | GameplayScenarioV2

export interface GameplayTestRequest {
  name?: string
  target: GameplayTarget
  source?: GameplaySource
  buildId?: string
  snapshot?: string
  scenario: GameplayScenarioInput | string
  maxFrames: number
  stopOnFailure: boolean
  resume: boolean
  includeImages: GameplayIncludeImages
  includeImage?: boolean
  reportName?: string
  exportPath?: string
  retry?: { maxAttempts: number; falseStopRetries: number }
  timeoutMs?: number
  vars?: ScenarioVars
  compiledScenario?: CompiledScenario
}

export interface GameplaySkip {
  step: number
  stepIndex: number
  op: string
  reason: string
  sourcePointer?: string
  callPointers?: string[]
}

export interface GameplayFailure {
  step: number
  stepIndex: number
  op: string
  kind?: string
  phase?: 'ready'
  sourcePointer?: string
  callPointers?: string[]
  message: string
  expected?: unknown
  actual?: unknown
  registers?: ViceRegisterMap
  details?: Record<string, unknown>
}

export interface GameplayScreenshotEvidence {
  step?: number
  kind?: 'capture' | 'failure'
  name?: string
  path: string
  ref: string
  bytes: number
  sha256: string
  width: number
  height: number
  frame?: number
  crop?: CropMetadata
  display?: DisplayGeometry
}

export interface GameplayDiffEvidence {
  step: number
  kind: 'failure-diff'
  path: string
  ref: string
  bytes: number
  sha256: string
  width: number
  height: number
  changedPixels: number
  totalPixels: number
  percent: number
  maxChannelDelta: number
  boundingBox: { x: number; y: number; width: number; height: number } | null
}

export interface GameplayTraceEvidence {
  step: number
  kind: 'cpu-history'
  path: string
  ref: string
  bytes: number
  sha256: string
  count: number
}

export interface GameplayMemoryDumpEvidence {
  step: number
  label?: string
  address: number
  end: number
  length: number
  bytes: number
  path: string
  ref: string
  sha256: string
}

export interface GameplayFailureSnapshotEvidence {
  step: number
  path: string
  ref: string
  bytes: number
  sha256: string
}

export interface GameplayEvidence {
  screenshots: GameplayScreenshotEvidence[]
  diffs: GameplayDiffEvidence[]
  traces: GameplayTraceEvidence[]
  memoryDumps: GameplayMemoryDumpEvidence[]
  replay?: unknown
  snapshot?: GameplayFailureSnapshotEvidence
}

export interface GameplayMetricRecord {
  name: string
  kind: 'budget' | 'profile' | 'sid'
  available: boolean
  [key: string]: unknown
}

export interface GameplayTestResult {
  build: BuildIdentity
  serverVersion: string
  target: GameplayTarget
  machine: MachineId
  videoStandard: VideoStandard
  ok: boolean
  status: 'completed' | 'failed' | 'timeout' | 'cancelled'
  partial: boolean
  scenario: {
    name: string
    schemaVersion?: 1 | 2
    compiledSteps?: number
    stepsTotal: number
    stepsPassed: number
    stepsFailed: number
    stepsSkipped: number
    skipped?: GameplaySkip[]
    retries?: number
  }
  framesAdvanced: number
  hostDurationMs: number
  evidence: GameplayEvidence
  metrics?: GameplayMetricRecord[]
  failure?: GameplayFailure
  failures?: GameplayFailure[]
  warnings: string[]
  retries?: number
  metadata?: {
    warmupFrames: number
    barrierFrameAdvanced: boolean
  }
  reportPath?: string
  reportCachePath?: string
  exportPath?: string
  imagesOmitted: boolean
}

export interface GameplayInlineImage {
  data: string
  mimeType: 'image/png'
}

export interface GameplayRunOutcome {
  result: GameplayTestResult
  inlineImages: GameplayInlineImage[]
}

export type GameplaySnapshotManifest = SnapshotManifest

export interface GameplaySnapshotDescriptor {
  ref: string
  path: string
  manifest: GameplaySnapshotManifest
  warnings?: string[]
}

export interface GameplayBackendContext {
  target: GameplayTarget
  build: BuildIdentity
  labels: Record<string, number>
  machine: MachineId
  videoStandard: VideoStandard
  model?: string
  prgPath?: string
  snapshot?: GameplaySnapshotDescriptor
  initialWarnings?: string[]
  serverVersion: string
  wallDeadline: number
}

export interface GameplayBackend {
  readonly machine: MachineId
  readonly videoStandard: VideoStandard
  readonly labels: Record<string, number>
  timing(): Promise<TimingSnapshot>
  align(timeoutMs?: number): Promise<void>
  advanceFrames(
    count: number,
    timeoutMs?: number
  ): Promise<{ framesAdvanced: number; to: TimingSnapshot }>
  joystick(options: JoystickOptions): Promise<JoystickResult>
  captureScreenshot(region?: Region): Promise<{
    png: Buffer
    width: number
    height: number
    crop?: CropMetadata
    display?: DisplayGeometry
  }>
  readMemory(start: number, end: number): Promise<Buffer>
  readIoMemory(start: number, end: number): Promise<Buffer>
  registers(): Promise<ViceRegisterMap>
  screenText(): Promise<string>
  waitCondition(condition: WaitCondition, timeoutMs: number): Promise<WaitForConditionResult>
  saveCheckpoint(name: string): Promise<SnapshotInfo>
  deleteCheckpoint(name: string): Promise<void>
  loadSnapshot(input: { name?: string; path?: string }): Promise<SnapshotLoadResult>
  dumpSnapshot(path: string): Promise<void>
  executionTrace(count: number): Promise<ExecutionTraceResult>
  textAvailable(): boolean
  profileStart(): Promise<void>
  profileFlat(top: number): Promise<string>
  profileOff(): Promise<void>
  measureBudget(request: FrameBudgetRequest): Promise<FrameBudgetResult>
  keyboardAction?(action: 'down' | 'up' | 'release', keys: string[]): Promise<void>
  /** Reset control epoch/frame/stopwatch after consuming an isolated entry stop. */
  resetTimeline?(): Promise<void>
  /** Monotonic lifecycle generation used by condition wait freshness fences. */
  sessionGeneration?(): number
  /** Read a memory range using the shared memory-space selector rules. */
  readMemorySpace?(address: number, length: number, selector: MemorySpaceSelector): Promise<Buffer>
  /** Optional full wait request path backed by shared wait semantics. */
  waitScenarioConditions?(request: NormalizedWaitRequest): Promise<WaitExecutionResult>
  /** True while an active budget measure window is collecting markers. */
  isActiveBudgetWindowActive?(): boolean
  /** Optional active-budget window hooks delegated to the shared engine/backend. */
  startActiveBudgetWindow?(input: {
    subsystems: ActiveSubsystemSpec[]
    budgets: ActiveBudgetSpec[]
    markerPolicy: 'strict' | 'tolerant'
    perFrame: boolean
    includeVicDmaEstimate: boolean
  }): Promise<void>
  finishActiveBudgetWindow?(input: { framesAdvanced: number }): Promise<{
    events?: Array<{
      subsystem: string
      role: 'start' | 'end'
      timestamp: { frame: number; line: number; cycle: number; cycles: number }
    }>
    dmaSamples?: Array<{
      frame: number
      registers?: VicDmaRegisters
      failure?: string
    }>
    warnings?: string[]
  }>
  cancelActiveBudgetWindow?(): Promise<void>
}

export interface GameplayBackendHandle {
  backend: GameplayBackend
  initialWarnings?: string[]
  cleanup(options: { resume: boolean }): Promise<void>
}

export type GameplayKeyboardCapability = { supported: boolean; reason?: string }

export interface GameplayPrimaryContext {
  live: boolean
  runningBuild?: BuildIdentity
  videoStandard: VideoStandard
  model?: string
  session?: ViceSession
  control?: ViceControl
}

export interface GameplayTestDeps {
  store: ArtifactStore
  projectDir: string
  defaultVideoStandard: VideoStandard
  machine: MachineId
  primary: GameplayPrimaryContext
  lastBuild?: BuildResult
  serverVersion: string
  permissions: ReadonlySet<ToolPermission>
  configMarker?: FrameBudgetMarker
  frameBudgetConfig?: unknown
  createSession?: () => ViceSession
  createBackend?: (
    context: GameplayBackendContext
  ) => Promise<GameplayBackendHandle> | GameplayBackendHandle
  keyboardCapability?: (machine: MachineId) => GameplayKeyboardCapability
  now?: () => Date
  newId?: () => string
  wallTimeoutMs?: number
  cleanupGraceMs?: number
  signal?: AbortSignal
}

class GameplayAbortError extends Error {
  readonly fatal = true
  readonly kind: 'timeout' | 'cancelled' | 'maxFrames' | 'backend' | 'permissions'
  constructor(
    message: string,
    kind: 'timeout' | 'cancelled' | 'maxFrames' | 'backend' | 'permissions' = 'backend'
  ) {
    super(message)
    this.name = 'GameplayAbortError'
    this.kind = kind
  }
}

class GameplayWaitTimeoutSignal extends Error {
  constructor() {
    super('Scenario wait reached its frame timeout.')
    this.name = 'GameplayWaitTimeoutSignal'
  }
}

class GameplayScenarioFailureError extends Error {
  readonly scenarioKind: string
  constructor(scenarioKind: string, message: string) {
    super(message)
    this.name = 'GameplayScenarioFailureError'
    this.scenarioKind = scenarioKind
  }
}

class GameplayEvidenceBudgetError extends Error {
  constructor() {
    super('Failure evidence cleanup grace budget exhausted.')
    this.name = 'GameplayEvidenceBudgetError'
  }
}

class GameplayCleanupTimeoutError extends Error {
  constructor() {
    super('Cleanup timed out.')
    this.name = 'GameplayCleanupTimeoutError'
  }
}

interface ActiveMeasure {
  name: string
  kind: 'budget' | 'profile' | 'sid'
  pendingMetric?: GameplayMetricRecord
  available: boolean
  reason?: string
  startFrames: number
  startCycles: number
  startTiming?: TimingSnapshot
  top?: number
  samples?: number
  changedSamples?: number
  maxActiveVoices?: number
  previousSid?: Buffer
  activeBudget?: {
    resolved: ScenarioResolvedBudget
    windowStarted: boolean
    markerSource: 'request' | 'project-config'
  }
}

interface PendingProfileStart {
  promise: Promise<void>
  settled: boolean
  succeeded: boolean
  abandoned: boolean
  error?: unknown
}

interface ProfileOffBudget {
  timeoutMs: number
  wallDeadlineBound: boolean
}

interface PendingCheckpointSave {
  displayName: string
  prefixed: string
  promise: Promise<SnapshotInfo>
  settled: boolean
  succeeded: boolean
  info?: SnapshotInfo
  error?: unknown
  lateCleanupScheduled: boolean
}

interface MemoryRange {
  address: number
  end: number
  label?: string
  selector?: MemorySpaceSelector
}

interface EvidenceImageEntry {
  path: string
  ref: string
  png: Buffer
  kind: 'capture' | 'failure' | 'diff'
  step: number
  name?: string
  allowInline?: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const GAMEPLAY_REPORT_HASH_EXCLUDED_KEYS = new Set([
  'hostDurationMs',
  'reportCachePath',
  'reportPath',
  'exportPath',
  'deterministicHash'
])

function stableGameplayReportProjection(value: unknown, key?: string): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => stableGameplayReportProjection(entry))
  }
  if (isRecord(value)) {
    const projected: Record<string, unknown> = {}
    for (const [entryKey, entryValue] of Object.entries(value)) {
      if (GAMEPLAY_REPORT_HASH_EXCLUDED_KEYS.has(entryKey)) continue
      projected[entryKey] = stableGameplayReportProjection(entryValue, entryKey)
    }
    return projected
  }
  if (typeof value === 'string' && (key === 'path' || key === 'ref')) {
    const normalized = value.replace(/\\/g, '/')
    const assetsMarker = '/assets/'
    const assetsIndex = normalized.lastIndexOf(assetsMarker)
    if (assetsIndex >= 0) {
      return `assets/${normalized.slice(assetsIndex + assetsMarker.length)}`
    }
    if (key === 'path' && (normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized))) {
      const parts = normalized.split('/')
      return `assets/${parts[parts.length - 1] ?? ''}`
    }
  }
  return value
}

/**
 * Deterministic gameplay report hash over a stable projection of the report:
 * host timing, local report paths, hash itself and run-specific asset roots are
 * excluded/normalized so identical runs in different temp roots hash the same.
 */
export function gameplayReportDeterministicHash(report: unknown): string {
  return deterministicReportHash(stableGameplayReportProjection(report))
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function sentence(message: string): string {
  const trimmed = message.trim().replace(/\s+/g, ' ')
  if (trimmed === '') return 'The gameplay test operation failed.'
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`
}

function wrappedError(error: unknown): Error {
  return error instanceof Error && /[.!?]$/.test(error.message.trim())
    ? error
    : new Error(sentence(errorMessage(error)), { cause: error })
}

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

function round6(value: number): number {
  return Math.round((value + Number.EPSILON) * 1_000_000) / 1_000_000
}

function dedupe(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const value of values) {
    if (seen.has(value)) continue
    seen.add(value)
    result.push(value)
  }
  return result
}

function rejectUnknown(
  record: Record<string, unknown>,
  allowed: readonly string[],
  label: string
): void {
  const set = new Set(allowed)
  for (const key of Object.keys(record)) {
    if (!set.has(key)) throw new Error(`${label} has unknown field "${key}".`)
  }
}

function requireString(value: unknown, label: string, max = 4096): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) {
    throw new Error(`${label} must be a non-empty string of at most ${max} characters.`)
  }
  if (value.includes('\0')) throw new Error(`${label} must not contain NUL bytes.`)
  return value
}

function requireSingleLine(
  value: unknown,
  label: string,
  minLength: number,
  maxLength: number
): string {
  if (
    typeof value !== 'string' ||
    value.trim().length < minLength ||
    value.length > maxLength ||
    /[\0\r\n]/.test(value)
  ) {
    throw new Error(
      `${label} must be a non-empty single-line string of at most ${maxLength} characters.`
    )
  }
  return value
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

function validateSafeFlatName(
  raw: unknown,
  label: string,
  maxLength: number,
  forbiddenSuffixes: readonly string[] = []
): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > maxLength) {
    throw new Error(
      `${label} must be 1-${maxLength} characters from letters, digits, dot, underscore and dash.`
    )
  }
  if (!SAFE_NAME_PATTERN.test(raw) || raw.endsWith('.')) {
    throw new Error(
      `${label} "${String(raw)}" is invalid; use letters, digits, dot, underscore and dash, starting with a letter or digit.`
    )
  }
  for (const suffix of forbiddenSuffixes) {
    if (raw.toLowerCase().endsWith(suffix.toLowerCase())) {
      throw new Error(`${label} must not end in ${suffix}.`)
    }
  }
  return raw
}

function normaliseCheckpointBaseName(name: string): string {
  return name.replace(/\.(?:vsf|json)$/i, '')
}

function isWithin(base: string, candidate: string): boolean {
  const rel = relative(resolve(base), resolve(candidate))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

async function lstatIfExists(path: string): Promise<Stats | null> {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return null
    throw error
  }
}

async function assertNoSymlinkPath(base: string, target: string, label: string): Promise<void> {
  const root = resolve(base)
  const absolute = resolve(target)
  if (!isWithin(root, absolute)) {
    throw new Error(`${label} is outside the allowed directory.`)
  }
  const rel = relative(root, absolute)
  const parts = rel === '' ? [] : rel.split(sep)
  let current = root
  for (const part of parts) {
    current = join(current, part)
    const info = await lstatIfExists(current)
    if (!info) break
    if (info.isSymbolicLink()) {
      throw new Error(`${label} uses a symlink, which is not allowed.`)
    }
  }
  const rootReal = await realpath(root)
  const existing = await lstatIfExists(absolute)
  if (existing) {
    const real = await realpath(absolute)
    if (!isWithin(rootReal, real)) {
      throw new Error(`${label} resolves outside the allowed directory.`)
    }
  }
}

export { decodeScreenCodes } from './screenDecoder'

export function parseGameplayScenario(
  raw: unknown,
  options: { maxFrames?: number } = {}
): GameplayScenario {
  if (!isRecord(raw)) throw new Error('Gameplay scenario must be a JSON object.')
  if (raw.schemaVersion !== GAMEPLAY_SCHEMA_VERSION) {
    throw new Error('Gameplay scenario schemaVersion must be 1.')
  }
  const maxFrames =
    options.maxFrames === undefined
      ? MAX_FRAMES
      : requireInteger(options.maxFrames, 'Gameplay scenario maxFrames', MIN_MAX_FRAMES, MAX_FRAMES)
  const compiled = compileGameplayScenario({
    scenario: raw,
    schemaVersion: 1,
    flags: { maxFrames }
  })
  return scenarioFromCompiledV1(compiled)
}

export function scenarioFromCompiledV1(compiled: CompiledScenario): GameplayScenario {
  const rawRecord = isRecord(compiled.raw) ? compiled.raw : {}
  const name = typeof rawRecord.name === 'string' ? rawRecord.name : undefined
  return {
    schemaVersion: 1,
    ...(name !== undefined ? { name } : {}),
    steps: compiled.steps.map((entry) => entry.step as GameplayScenarioStep)
  }
}

interface GameplayScenarioCompileRequest {
  requestVars?: ScenarioVars
  maxFrames: number
  stopOnFailure: boolean
  retry?: { maxAttempts: number; falseStopRetries: number }
  timeoutMs?: number
  activeBudgetConfig?: unknown
}

function compileScenarioForRequest(
  scenario: unknown,
  request: GameplayScenarioCompileRequest
): CompiledScenario {
  return compileGameplayScenario({
    scenario,
    ...(request.requestVars !== undefined ? { requestVars: request.requestVars } : {}),
    ...(request.activeBudgetConfig !== undefined
      ? { activeBudgetConfig: request.activeBudgetConfig }
      : {}),
    flags: {
      stopOnFailure: request.stopOnFailure,
      maxFrames: request.maxFrames,
      ...(request.retry !== undefined ? { retry: request.retry } : {}),
      ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {})
    }
  })
}

async function loadGameplayScenario(
  store: ArtifactStore,
  projectDir: string,
  scenarioInput: GameplayScenarioInput | string,
  compileRequest: GameplayScenarioCompileRequest
): Promise<{
  scenario: GameplayScenarioInput
  compiled: CompiledScenario
  sha256: string
  source: 'inline' | 'path'
}> {
  if (typeof scenarioInput !== 'string') {
    const compiled = compileScenarioForRequest(scenarioInput, compileRequest)
    const scenario: GameplayScenarioInput =
      compiled.schemaVersion === 1
        ? scenarioFromCompiledV1(compiled)
        : (scenarioInput as GameplayScenarioV2)
    const text = JSON.stringify(scenario)
    if (Buffer.byteLength(text, 'utf8') > MAX_SCENARIO_BYTES) {
      throw new Error('Gameplay scenario exceeds the 1 MB limit.')
    }
    return { scenario, compiled, sha256: sha256Hex(text), source: 'inline' }
  }
  const ref = scenarioInput
  if (ref.length === 0 || ref.length > 4096 || ref.includes('\0')) {
    throw new Error('Gameplay scenario path must be a non-empty confined path without NUL bytes.')
  }
  const projectRoot = resolve(projectDir)
  const artifactRoot = resolve(store.root)
  let candidate: string
  let base: string
  if (isAbsolute(ref)) {
    candidate = resolve(ref)
    if (isWithin(projectRoot, candidate)) base = projectRoot
    else if (isWithin(artifactRoot, candidate)) base = artifactRoot
    else
      throw new Error(
        `Gameplay scenario path "${ref}" is outside the project and artifact directories.`
      )
  } else {
    const segments = ref.replace(/\\/g, '/').split('/')
    if (segments.includes('..')) {
      throw new Error(
        `Gameplay scenario path "${ref}" is outside the project and artifact directories.`
      )
    }
    const inProject = resolve(projectRoot, ref)
    const inArtifacts = resolve(artifactRoot, ref)
    const projectExists = (await lstatIfExists(inProject)) !== null
    const artifactExists = (await lstatIfExists(inArtifacts)) !== null
    if (!projectExists && !artifactExists) {
      candidate = inProject
      base = projectRoot
    } else if (projectExists) {
      candidate = inProject
      base = projectRoot
    } else {
      candidate = inArtifacts
      base = artifactRoot
    }
  }
  if (!isWithin(base, candidate)) {
    throw new Error(
      `Gameplay scenario path "${ref}" is outside the project and artifact directories.`
    )
  }
  await assertNoSymlinkPath(base, candidate, `Gameplay scenario "${ref}"`)
  const info = await lstatIfExists(candidate)
  if (!info) throw new Error(`Gameplay scenario "${ref}" was not found; check the path and retry.`)
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error(`Gameplay scenario "${ref}" is a symlink or non-regular file; use a JSON file.`)
  }
  if (info.size > MAX_SCENARIO_BYTES)
    throw new Error('Gameplay scenario file exceeds the 1 MB limit.')
  let bytes: Buffer
  try {
    bytes = await readFile(candidate)
  } catch (error) {
    throw new Error(`Could not read gameplay scenario "${ref}": ${sentence(errorMessage(error))}`, {
      cause: error
    })
  }
  if (bytes.length > MAX_SCENARIO_BYTES)
    throw new Error('Gameplay scenario file exceeds the 1 MB limit.')
  let parsed: unknown
  try {
    parsed = JSON.parse(bytes.toString('utf8')) as unknown
  } catch (error) {
    throw new Error(`Gameplay scenario "${ref}" contains invalid JSON.`, { cause: error })
  }
  const compiled = compileScenarioForRequest(parsed, compileRequest)
  const scenario: GameplayScenarioInput =
    compiled.schemaVersion === 1 ? scenarioFromCompiledV1(compiled) : (parsed as GameplayScenarioV2)
  return {
    scenario,
    compiled,
    sha256: sha256Hex(bytes),
    source: 'path'
  }
}

function parseGameplayTestRequest(
  raw: unknown,
  options: { activeBudgetConfig?: unknown } = {}
): GameplayTestRequest {
  if (!isRecord(raw)) throw new Error('Gameplay test request must be an object.')
  rejectUnknown(
    raw,
    [
      'name',
      'target',
      'source',
      'buildId',
      'snapshot',
      'scenario',
      'maxFrames',
      'stopOnFailure',
      'resume',
      'includeImages',
      'includeImage',
      'reportName',
      'exportPath',
      'retry',
      'timeoutMs',
      'vars',
      'compiledScenario'
    ],
    'Gameplay test request'
  )
  const name =
    raw.name !== undefined ? requireSingleLine(raw.name, 'Gameplay test name', 1, 120) : undefined
  const target = raw.target === undefined ? 'isolated' : raw.target
  if (target !== 'isolated' && target !== 'primary') {
    throw new Error('Gameplay test target must be "isolated" or "primary".')
  }
  let source = raw.source
  if (
    source !== undefined &&
    source !== 'last_build' &&
    source !== 'running' &&
    source !== 'build_id'
  ) {
    throw new Error('Gameplay test source must be "last_build", "running" or "build_id".')
  }
  let buildId: string | undefined
  if (raw.buildId !== undefined) {
    buildId = requireString(raw.buildId, 'Gameplay test buildId', 128)
  }
  if (source === 'build_id' && buildId === undefined) {
    throw new Error('Gameplay test source "build_id" requires buildId.')
  }
  if (buildId !== undefined) {
    if (source === undefined) {
      source = 'build_id'
    } else if (source !== 'build_id') {
      throw new Error('Gameplay test buildId requires source "build_id" or an omitted source.')
    }
  }
  if (target === 'primary' && source !== undefined && source !== 'running') {
    throw new Error(
      'Gameplay test target "primary" always uses the live running build; use source "running" or omit source.'
    )
  }
  if (target === 'primary' && buildId !== undefined) {
    throw new Error(
      'Gameplay test target "primary" cannot select buildId; it uses the live running build.'
    )
  }
  const snapshot =
    raw.snapshot !== undefined
      ? requireString(raw.snapshot, 'Gameplay test snapshot', 4096)
      : undefined
  const maxFrames =
    raw.maxFrames === undefined
      ? DEFAULT_MAX_FRAMES
      : requireInteger(raw.maxFrames, 'Gameplay test maxFrames', MIN_MAX_FRAMES, MAX_FRAMES)
  const stopOnFailure =
    raw.stopOnFailure === undefined
      ? true
      : requireBoolean(raw.stopOnFailure, 'Gameplay test stopOnFailure')
  const retry = normalizeScenarioRetryPolicy(raw.retry)
  const timeoutMs = normalizeScenarioTimeoutMs(raw.timeoutMs)
  const vars =
    raw.vars === undefined ? undefined : normalizeScenarioVars(raw.vars, 'Gameplay test vars')
  if (raw.scenario === undefined)
    throw new Error('Gameplay test requires a scenario object or path.')
  let scenario: GameplayScenarioInput | string
  let compiledScenario: CompiledScenario | undefined
  if (typeof raw.scenario === 'string') {
    scenario = requireString(raw.scenario, 'Gameplay test scenario path', 4096)
  } else if (isRecord(raw.compiledScenario)) {
    const provided = raw.compiledScenario as unknown as CompiledScenario
    if (
      (provided.schemaVersion !== 1 && provided.schemaVersion !== 2) ||
      !Array.isArray(provided.steps) ||
      typeof provided.compiledSteps !== 'number'
    ) {
      throw new Error('Gameplay test request compiledScenario is not a compiled scenario plan.')
    }
    compiledScenario = provided
    scenario =
      compiledScenario.schemaVersion === 1
        ? scenarioFromCompiledV1(compiledScenario)
        : (raw.scenario as GameplayScenarioV2)
  } else {
    compiledScenario = compileScenarioForRequest(raw.scenario, {
      ...(vars !== undefined ? { requestVars: vars } : {}),
      maxFrames,
      stopOnFailure,
      retry,
      timeoutMs,
      ...(options.activeBudgetConfig !== undefined
        ? { activeBudgetConfig: options.activeBudgetConfig }
        : {})
    })
    scenario =
      compiledScenario.schemaVersion === 1
        ? scenarioFromCompiledV1(compiledScenario)
        : (raw.scenario as GameplayScenarioV2)
    let text: string
    try {
      text = JSON.stringify(scenario)
    } catch (error) {
      throw new Error(
        `Gameplay scenario is not JSON-serialisable: ${sentence(errorMessage(error))}`,
        {
          cause: error
        }
      )
    }
    if (Buffer.byteLength(text, 'utf8') > MAX_SCENARIO_BYTES) {
      throw new Error('Gameplay scenario exceeds the 1 MB limit.')
    }
  }
  const resume =
    raw.resume === undefined ? false : requireBoolean(raw.resume, 'Gameplay test resume')
  if (target === 'isolated' && resume) {
    throw new Error(
      'Gameplay test resume is only supported for target "primary"; omit resume or use target "primary".'
    )
  }
  if (
    raw.includeImages !== undefined &&
    raw.includeImages !== 'none' &&
    raw.includeImages !== 'failures' &&
    raw.includeImages !== 'all'
  ) {
    throw new Error('Gameplay test includeImages must be "none", "failures" or "all".')
  }
  let includeImage: boolean | undefined
  if (raw.includeImage !== undefined) {
    includeImage = requireBoolean(raw.includeImage, 'Gameplay test includeImage')
  }
  if (includeImage !== undefined && raw.includeImages !== undefined) {
    const conflict =
      (includeImage && raw.includeImages !== 'all') ||
      (!includeImage && raw.includeImages !== 'none')
    if (conflict) {
      throw new Error(
        'Gameplay test includeImage conflicts with includeImages; use includeImage:true with "all" or includeImage:false with "none".'
      )
    }
  }
  const includeImages: GameplayIncludeImages =
    raw.includeImages !== undefined
      ? (raw.includeImages as GameplayIncludeImages)
      : includeImage === true
        ? 'all'
        : includeImage === false
          ? 'none'
          : 'failures'
  const reportName =
    raw.reportName !== undefined
      ? validateSafeFlatName(raw.reportName, 'Gameplay test reportName', MAX_REPORT_NAME_LENGTH, [
          '.json',
          '.html'
        ])
      : undefined
  const exportPath =
    raw.exportPath !== undefined
      ? requireString(raw.exportPath, 'Gameplay test exportPath', 4096)
      : undefined
  return {
    ...(name !== undefined ? { name } : {}),
    target,
    ...(source !== undefined ? { source: source as GameplaySource } : {}),
    ...(buildId !== undefined ? { buildId } : {}),
    ...(snapshot !== undefined ? { snapshot } : {}),
    scenario,
    maxFrames,
    stopOnFailure,
    resume,
    includeImages,
    retry,
    timeoutMs,
    ...(vars !== undefined ? { vars } : {}),
    ...(compiledScenario !== undefined ? { compiledScenario } : {}),
    ...(reportName !== undefined ? { reportName } : {}),
    ...(exportPath !== undefined ? { exportPath } : {})
  }
}

async function resolveGameplaySnapshot(
  store: ArtifactStore,
  projectDir: string,
  ref: string,
  label: string
): Promise<GameplaySnapshotDescriptor> {
  if (typeof ref !== 'string' || ref.length === 0 || ref.length > 4096 || ref.includes('\0')) {
    throw new Error(`${label} must be a non-empty confined snapshot reference without NUL bytes.`)
  }
  if (/\.json$/i.test(ref)) {
    throw new Error(`${label} must target a .vsf snapshot file, not a JSON manifest.`)
  }
  const projectRoot = resolve(projectDir)
  const artifactRoot = resolve(store.root)
  let snapshotPath: string
  let base: string
  if (isAbsolute(ref)) {
    snapshotPath = resolve(ref)
    if (isWithin(artifactRoot, snapshotPath)) base = artifactRoot
    else if (isWithin(projectRoot, snapshotPath)) base = projectRoot
    else throw new Error(`${label} path "${ref}" is outside the project and artifact directories.`)
  } else if (ref.includes('/') || ref.includes('\\')) {
    const segments = ref.replace(/\\/g, '/').split('/')
    if (segments.includes('..') || segments.includes('') || segments.includes('.')) {
      throw new Error(`${label} reference "${ref}" is outside the allowed snapshot directories.`)
    }
    snapshotPath = store.resolveRead(ref)
    base = isWithin(artifactRoot, snapshotPath) ? artifactRoot : projectRoot
    if (!/\.vsf$/i.test(ref)) {
      throw new Error(`${label} path "${ref}" must end in .vsf.`)
    }
  } else {
    const name = ref.replace(/\.vsf$/i, '')
    validateSafeFlatName(name, `${label} name`, 114)
    snapshotPath = join(artifactRoot, 'snapshots', `${name}.vsf`)
    base = artifactRoot
  }
  if (!isWithin(base, snapshotPath)) {
    throw new Error(`${label} reference "${ref}" is outside the allowed snapshot directories.`)
  }
  const manifestPath = /\.vsf$/i.test(snapshotPath)
    ? snapshotPath.replace(/\.vsf$/i, '.json')
    : `${snapshotPath}.json`
  await assertNoSymlinkPath(base, snapshotPath, label)
  const info = await lstatIfExists(snapshotPath)
  if (!info) {
    throw new Error(
      `${label} "${ref}" was not found; save it with snapshot_save or check the reference.`
    )
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error(`${label} "${ref}" is a symlink or non-regular file.`)
  }
  await assertNoSymlinkPath(base, manifestPath, `${label} manifest`)
  const manifestInfo = await lstatIfExists(manifestPath)
  if (!manifestInfo) throw new Error(`${label} manifest for "${ref}" was not found.`)
  if (manifestInfo.isSymbolicLink() || !manifestInfo.isFile()) {
    throw new Error(`${label} manifest for "${ref}" is a symlink or non-regular file.`)
  }
  let manifestValue: unknown
  try {
    manifestValue = JSON.parse(await readFile(manifestPath, 'utf8')) as unknown
  } catch (error) {
    throw new Error(`${label} manifest for "${ref}" contains invalid JSON.`, { cause: error })
  }
  const parsedManifest = parseSnapshotManifest(manifestValue, manifestPath)
  const manifest = parsedManifest.manifest
  if (manifest.file !== basename(snapshotPath)) {
    throw new Error(
      `${label} manifest file "${manifest.file}" does not match snapshot "${basename(snapshotPath)}".`
    )
  }
  let bytes: Buffer
  try {
    bytes = await readFile(snapshotPath)
  } catch (error) {
    throw new Error(
      `Could not read ${label.toLowerCase()} "${ref}": ${sentence(errorMessage(error))}`,
      {
        cause: error
      }
    )
  }
  if (bytes.length !== manifest.bytes) {
    throw new Error(
      `${label} "${ref}" size ${bytes.length} bytes does not match the manifest byte count ${manifest.bytes}.`
    )
  }
  const sha = sha256Hex(bytes)
  if (sha !== manifest.sha256) {
    throw new Error(
      `${label} "${ref}" SHA-256 ${sha} does not match the manifest hash ${manifest.sha256}.`
    )
  }
  return {
    ref,
    path: snapshotPath,
    manifest,
    ...(parsedManifest.warnings.length > 0 ? { warnings: parsedManifest.warnings } : {})
  }
}

function checkSnapshotContext(
  snapshot: GameplaySnapshotDescriptor,
  expected: {
    build: BuildIdentity
    videoStandard?: VideoStandard
    model?: string
  },
  label: string
): string[] {
  const { manifest } = snapshot
  const warnings: string[] = []
  if (manifest.machine !== expected.build.machine) {
    throw new Error(
      `${label} "${snapshot.ref}" was saved on machine "${manifest.machine}" but the selected build is for "${expected.build.machine}"; choose a matching snapshot or build.`
    )
  }
  if (expected.videoStandard !== undefined && manifest.videoStandard !== expected.videoStandard) {
    throw new Error(
      `${label} "${snapshot.ref}" uses video standard "${manifest.videoStandard}" but the target uses "${expected.videoStandard}"; use a matching snapshot or target.`
    )
  }
  if (manifest.build === undefined) {
    warnings.push(
      `${label} "${snapshot.ref}" has no build identity in its manifest; loaded as a legacy snapshot without build verification.`
    )
  } else if (manifest.build.buildId !== expected.build.buildId) {
    throw new Error(
      `${label} "${snapshot.ref}" was saved from build "${manifest.build.buildId}" but the selected build is "${expected.build.buildId}"; restore it with the matching build source/buildId or omit the snapshot.`
    )
  }
  if (
    expected.model !== undefined &&
    manifest.model !== undefined &&
    manifest.model !== expected.model
  ) {
    throw new Error(
      `${label} "${snapshot.ref}" uses model "${manifest.model}" but the target uses "${expected.model}"; use a matching snapshot or model.`
    )
  }
  return warnings
}

function entryAddressFor(build: BuildIdentity, labels: Record<string, number>): number | undefined {
  if (build.entryFile.toLowerCase().endsWith('.bas')) return undefined
  if (build.entryAddress !== undefined) return build.entryAddress
  if (labels.main !== undefined) return labels.main
  const first = Object.keys(labels)[0]
  return first === undefined ? undefined : labels[first]
}

async function verifyGameplayBuild(
  store: ArtifactStore,
  identity: BuildIdentity
): Promise<{ prgPath: string; labels: Record<string, number> }> {
  try {
    return await verifyBuildArtifact(store, identity)
  } catch (error) {
    throw wrappedError(error)
  }
}

async function resolveGameplayTarget(
  request: GameplayTestRequest,
  deps: GameplayTestDeps
): Promise<{
  build: BuildIdentity
  labels: Record<string, number>
  prgPath?: string
  machine: MachineId
  videoStandard: VideoStandard
  model?: string
}> {
  if (request.target === 'primary') {
    if (!deps.primary.live) {
      throw new Error(
        'Gameplay test target "primary" requires a live primary session; call run or start first.'
      )
    }
    if (deps.primary.runningBuild === undefined) {
      throw new Error(
        'Gameplay test target "primary" requires a live primary session with a verified running build identity; call run or start first.'
      )
    }
    const identity = deps.primary.runningBuild
    const verified = await verifyGameplayBuild(deps.store, identity)
    return {
      build: identity,
      labels: verified.labels,
      prgPath: verified.prgPath,
      machine: identity.machine,
      videoStandard: deps.primary.videoStandard,
      ...(deps.primary.model !== undefined ? { model: deps.primary.model } : {})
    }
  }
  let identity: BuildIdentity
  const source = request.source ?? 'last_build'
  if (source === 'last_build') {
    const last = deps.lastBuild
    const lastIdentity = last?.ok === true ? last.artifacts.build : undefined
    if (lastIdentity === undefined) {
      throw new Error(
        'Gameplay test source "last_build" requires a successful last build with a verified build identity; build the project first.'
      )
    }
    identity = lastIdentity
  } else if (source === 'running') {
    if (!deps.primary.live || deps.primary.runningBuild === undefined) {
      throw new Error(
        'Gameplay test source "running" requires a live primary session with a verified running build identity; call run or start first.'
      )
    }
    identity = deps.primary.runningBuild
  } else {
    try {
      identity = await readBuildManifest(deps.store, request.buildId as string)
    } catch (error) {
      throw wrappedError(error)
    }
  }
  const verified = await verifyGameplayBuild(deps.store, identity)
  return {
    build: identity,
    labels: verified.labels,
    prgPath: verified.prgPath,
    machine: identity.machine,
    videoStandard: deps.defaultVideoStandard
  }
}

async function preflightProjectReport(
  target: string,
  projectDir: string,
  label: string
): Promise<void> {
  const root = resolve(projectDir)
  const absolute = resolve(target)
  const rel = relative(root, absolute)
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel) || rel === '') {
    throw new Error(`Gameplay report export path "${label}" is outside the project directory.`)
  }
  await preflightProjectPath(projectDir, rel.split(sep).join('/'), {
    expected: 'file',
    allowExisting: true,
    overwrite: true
  })
}

async function writeProjectReport(
  projectDir: string,
  target: string,
  data: Buffer,
  label: string
): Promise<void> {
  const root = resolve(projectDir)
  const absolute = resolve(target)
  const rel = relative(root, absolute)
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel) || rel === '') {
    throw new Error(`Gameplay report export path "${label}" is outside the project directory.`)
  }
  try {
    await writeProjectExport(projectDir, rel.split(sep).join('/'), data, { overwrite: true })
  } catch (error) {
    throw new Error(
      `Could not write gameplay report export "${label}": ${sentence(errorMessage(error))}`,
      {
        cause: error
      }
    )
  }
}

async function withTimeout<T>(timeoutMs: number, operation: () => Promise<T>): Promise<T> {
  if (timeoutMs <= 0) throw new GameplayCleanupTimeoutError()
  let promise: Promise<T>
  try {
    promise = operation()
  } catch (error) {
    return Promise.reject(error)
  }
  promise.catch(() => undefined)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new GameplayCleanupTimeoutError()),
          Math.max(1, Math.ceil(timeoutMs))
        )
      })
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function decodeScreenshotDataUrl(dataUrl: string): Buffer {
  const prefix = 'data:image/png;base64,'
  if (!dataUrl.startsWith(prefix)) {
    throw new Error('VICE did not return a PNG screenshot data URL.')
  }
  return Buffer.from(dataUrl.slice(prefix.length), 'base64')
}

function makeRealBackend(
  context: GameplayBackendContext,
  store: ArtifactStore,
  session: ViceSession,
  control: ViceControl
): GameplayBackend {
  const text = async (command: string, timeoutMs?: number): Promise<string> => {
    if (!session.textAvailable) throw new Error(TEXT_MONITOR_UNAVAILABLE_MESSAGE)
    return session.textCommand(command, timeoutMs, { discardUnsolicited: true })
  }
  let frameOffset = 0
  const baseTiming = async (): Promise<TimingSnapshot> => {
    const timing = await control.timing()
    return { ...timing, frame: timing.frame + frameOffset }
  }
  const readStopRegister = (registers: ViceRegisterMap, name: string): number => {
    const direct = registers[name]
    if (typeof direct === 'number') return direct
    const upper = name.toUpperCase()
    for (const [key, value] of Object.entries(registers)) {
      if (key.toUpperCase() === upper && typeof value === 'number') return value
    }
    return 0
  }
  interface ActiveWindowState {
    framesCrossed: number
    events: Array<{
      subsystem: string
      role: 'start' | 'end'
      timestamp: { frame: number; line: number; cycle: number; cycles: number }
    }>
    dmaSamples: Array<{ frame: number; registers?: VicDmaRegisters; failure?: string }>
    includeVicDmaEstimate: boolean
    checkpoints: number[]
    markerRoles: Map<number, Array<{ subsystem: string; role: 'start' | 'end' }>>
    boundaryCheckpoint: number
    phase: 'before' | 'at'
    cyclesPerLine: number
    linesPerFrame: number
    frameCycles: number
    boundaryLine: number
  }
  let activeWindow: ActiveWindowState | undefined
  const stopTimeoutMs = (timeoutMs?: number): number =>
    Math.max(1, Math.min(timeoutMs ?? 10_000, Math.max(1, context.wallDeadline - Date.now())))
  const resumeAndWaitStop = async (
    timeoutMs?: number
  ): Promise<{ checkpoint?: number; pc: number; registers?: ViceRegisterMap }> => {
    const limit = stopTimeoutMs(timeoutMs)
    if (context.wallDeadline - Date.now() <= 0) {
      throw new Error(`VICE did not stop within ${limit} ms.`)
    }
    const stopped = session.waitForStop(limit, undefined, { requireCheckpoint: true })
    stopped.catch(() => undefined)
    let running: Promise<void> | undefined
    try {
      running = session.run()
      running.catch(() => undefined)
      await Promise.race([running, stopped.then(() => undefined)])
    } catch (error) {
      stopped.catch(() => undefined)
      throw error
    }
    return await stopped
  }
  const cleanupActiveWindow = async (state: ActiveWindowState): Promise<void> => {
    let firstFailure: unknown
    for (const checkpoint of [...state.checkpoints].reverse()) {
      try {
        await deleteOwnedCheckpoint(session, 'gameplay', checkpoint)
      } catch (error) {
        if (firstFailure === undefined) firstFailure = error
      }
    }
    if (firstFailure !== undefined) throw firstFailure
  }
  const advanceActiveFrame = async (
    state: ActiveWindowState,
    timeoutMs?: number
  ): Promise<void> => {
    const boundary = state.boundaryLine
    const targetLine = state.phase === 'before' ? boundary - 1 : boundary
    await session.setCondition(state.boundaryCheckpoint, `RL == $${targetLine.toString(16)}`)
    const started = Date.now()
    for (;;) {
      const left = timeoutMs !== undefined ? timeoutMs - (Date.now() - started) : undefined
      const stop = await resumeAndWaitStop(left)
      if (stop.checkpoint === state.boundaryCheckpoint) {
        if (state.phase === 'before') {
          state.phase = 'at'
          await session.setCondition(state.boundaryCheckpoint, `RL == $${boundary.toString(16)}`)
          continue
        }
        state.phase = 'before'
        state.framesCrossed += 1
        frameOffset += 1
        if (state.includeVicDmaEstimate) {
          try {
            const bytes = Buffer.from(await session.readMemory(0xd000, 0xd01d, true))
            state.dmaSamples.push({
              frame: state.framesCrossed,
              registers: decodeVicDmaRegisters(Array.from(bytes))
            })
          } catch (error) {
            state.dmaSamples.push({
              frame: state.framesCrossed,
              failure: sentence(errorMessage(error))
            })
          }
        }
        return
      }
      const roles =
        stop.checkpoint === undefined ? undefined : state.markerRoles.get(stop.checkpoint)
      if (roles === undefined || stop.checkpoint === undefined) {
        throw new Error(
          `Gameplay test stopped on a foreign checkpoint at PC $${stop.pc.toString(16).padStart(4, '0')}; remove other breakpoints and watchpoints before retrying.`
        )
      }
      const registers = stop.registers ?? (await session.registers())
      const line = readStopRegister(registers, 'LIN')
      const cycle = readStopRegister(registers, 'CYC')
      const windowFrame = state.framesCrossed + 1
      const relativeLine =
        line >= boundary ? line - boundary : line + state.linesPerFrame - boundary
      const cycles = windowFrame * state.frameCycles + relativeLine * state.cyclesPerLine + cycle
      for (const role of roles) {
        state.events.push({
          subsystem: role.subsystem,
          role: role.role,
          timestamp: { frame: windowFrame, line, cycle, cycles }
        })
      }
    }
  }
  const advanceFramesImpl = async (
    count: number,
    timeoutMs?: number
  ): Promise<{ framesAdvanced: number; to: TimingSnapshot }> => {
    const left = timeoutMs ?? Math.max(1, context.wallDeadline - Date.now())
    if (activeWindow !== undefined) {
      for (let index = 0; index < count; index += 1) {
        await advanceActiveFrame(activeWindow, Math.max(1, left))
      }
      return { framesAdvanced: count, to: await baseTiming() }
    }
    const advance = await control.frameAdvance({
      count,
      align: false,
      resume: false,
      timeoutMs: Math.max(1, left)
    })
    if (!advance.completed) {
      if (advance.breakpoint !== undefined) {
        const pc = advance.breakpoint.pc
        throw new Error(
          `Gameplay test stopped on a foreign checkpoint at PC $${pc.toString(16).padStart(4, '0')}; remove other breakpoints and watchpoints before retrying.`
        )
      }
      throw new Error(
        `Gameplay test advanced ${advance.framesAdvanced} of ${count} frames before an unexpected stop.`
      )
    }
    return { framesAdvanced: advance.framesAdvanced, to: await baseTiming() }
  }
  return {
    machine: context.machine,
    videoStandard: context.videoStandard,
    labels: context.labels,
    timing: () => baseTiming(),
    resetTimeline: async () => {
      await control.resetEpoch(control.boundaryLine)
    },
    startActiveBudgetWindow: async (input) => {
      if (activeWindow !== undefined) {
        throw new Error('An active budget window is already running.')
      }
      const activeProfile = machineProfile(context.machine, context.videoStandard)
      if (activeProfile.cyclesPerLine === null || activeProfile.linesPerFrame === null) {
        throw new Error(
          'Gameplay test active budget measure requires C64 or C128 VIC-II raster geometry.'
        )
      }
      const aligned = await control.frameAdvance({
        count: 0,
        align: true,
        resume: false,
        timeoutMs: stopTimeoutMs()
      })
      if (!aligned.completed) {
        throw new Error(
          'Gameplay test could not align to a frame boundary before starting the active budget window.'
        )
      }
      const markerPlan = new Map<
        string,
        {
          spec: { start: number; end: number; operation: 0x02 | 0x04; condition?: string }
          roles: Array<{ subsystem: string; role: 'start' | 'end' }>
        }
      >()
      for (const subsystem of input.subsystems) {
        for (const [marker, role] of [
          [subsystem.start, 'start'],
          [subsystem.end, 'end']
        ] as const) {
          const resolvedMarker = resolveFrameBudgetMarker(marker, context.labels)
          for (const spec of resolvedMarker.checkpoints) {
            const key = `${spec.start}:${spec.end}:${spec.operation}:${spec.condition ?? ''}`
            const existing = markerPlan.get(key)
            if (existing === undefined) {
              markerPlan.set(key, {
                spec,
                roles: [{ subsystem: subsystem.name, role }]
              })
            } else {
              existing.roles.push({ subsystem: subsystem.name, role })
            }
          }
        }
      }
      if (markerPlan.size > 64) {
        throw new Error(
          'Active budget marker plan resolves to more than 64 unique checkpoint specs; reduce marker ranges or subsystems.'
        )
      }
      const checkpoints: number[] = []
      const markerRoles = new Map<number, Array<{ subsystem: string; role: 'start' | 'end' }>>()
      try {
        for (const entry of markerPlan.values()) {
          const checkpoint = await createOwnedCheckpoint(session, 'gameplay', {
            start: entry.spec.start,
            end: entry.spec.end,
            operation: entry.spec.operation,
            stop: true,
            enabled: true,
            temporary: false
          })
          checkpoints.push(checkpoint)
          markerRoles.set(checkpoint, entry.roles)
          if (entry.spec.condition !== undefined) {
            await session.setCondition(checkpoint, entry.spec.condition)
          }
        }
        const boundaryCheckpoint = await createOwnedCheckpoint(session, 'gameplay', {
          start: 0x0000,
          end: 0xffff,
          operation: 0x04,
          stop: true,
          enabled: true,
          temporary: false
        })
        checkpoints.push(boundaryCheckpoint)
        activeWindow = {
          framesCrossed: 0,
          events: [],
          dmaSamples: [],
          includeVicDmaEstimate: input.includeVicDmaEstimate,
          checkpoints,
          markerRoles,
          boundaryCheckpoint,
          phase: 'before',
          cyclesPerLine: activeProfile.cyclesPerLine,
          linesPerFrame: activeProfile.linesPerFrame,
          frameCycles: activeProfile.cyclesPerLine * activeProfile.linesPerFrame,
          boundaryLine: control.boundaryLine
        }
      } catch (error) {
        for (const checkpoint of [...checkpoints].reverse()) {
          await deleteOwnedCheckpoint(session, 'gameplay', checkpoint).catch(() => undefined)
        }
        throw error
      }
    },
    finishActiveBudgetWindow: async () => {
      const state = activeWindow
      if (state === undefined) {
        return { events: [], warnings: [] }
      }
      activeWindow = undefined
      await cleanupActiveWindow(state)
      return { events: state.events, dmaSamples: state.dmaSamples, warnings: [] }
    },
    cancelActiveBudgetWindow: async () => {
      const state = activeWindow
      activeWindow = undefined
      if (state !== undefined) await cleanupActiveWindow(state)
    },
    sessionGeneration: () => session.stateGeneration,
    readMemorySpace: async (address, length, selector) => {
      const { bytes } = await readMemoryRangeWithSpace(
        session as unknown as MemorySpaceReader,
        address,
        length,
        selector,
        context.machine
      )
      return bytes
    },
    isActiveBudgetWindowActive: () => activeWindow !== undefined,
    waitScenarioConditions: async (request) => {
      if (activeWindow !== undefined) {
        throw new Error(
          'Active budget window waits must run through scenario frame-poll advancement so marker checkpoints stay owned by the active window.'
        )
      }
      const {
        resume: _resume,
        granularity: _granularity,
        combinedExpression: _combinedExpression,
        ...input
      } = request
      void _resume
      void _granularity
      void _combinedExpression
      const only = request.conditions.length === 1 ? request.conditions[0] : undefined
      if (only !== undefined && (only.type === 'raster' || only.type === 'expression')) {
        const { conditions: _conditions, mode: _mode, ...common } = input
        void _conditions
        void _mode
        return control.waitForCondition({ ...common, condition: only, resume: false })
      }
      return control.waitForCondition({ ...input, resume: false })
    },
    align: async (timeoutMs) => {
      const left = timeoutMs ?? Math.max(1, context.wallDeadline - Date.now())
      const aligned = await control.frameAdvance({
        count: 0,
        align: true,
        resume: false,
        timeoutMs: Math.max(1, left)
      })
      if (!aligned.completed) {
        const pc = aligned.breakpoint?.pc ?? 0
        throw new Error(
          `Gameplay test stopped on a foreign checkpoint at PC $${pc.toString(16).padStart(4, '0')}; remove other breakpoints and watchpoints before retrying.`
        )
      }
    },
    advanceFrames: advanceFramesImpl,
    joystick: (options) => control.joystick(options),
    captureScreenshot: async (region) => {
      const crop = DEFAULT_CROP_MODE[context.machine]
      if (region !== undefined) {
        const captured = await control.captureRegion(region, { crop })
        return {
          png: captured.png,
          width: captured.width,
          height: captured.height,
          crop: captured.crop,
          display: captured.display
        }
      }
      const captured = await session.captureScreenshot({ crop })
      const png = decodeScreenshotDataUrl(captured.dataUrl)
      try {
        const decoded = PNG.sync.read(png)
        return {
          png,
          width: decoded.width,
          height: decoded.height,
          crop: captured.crop,
          display: captured.display
        }
      } catch (error) {
        throw new Error(`The screenshot is not a valid PNG: ${sentence(errorMessage(error))}`, {
          cause: error
        })
      }
    },
    readMemory: async (start, end) => {
      if (
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        start < 0 ||
        end > 0xffff ||
        start > end
      ) {
        throw new Error('Gameplay memory range must use integers with 0 <= start <= end <= $ffff.')
      }
      const chunks: Buffer[] = []
      for (let address = start; address <= end; address += 4096) {
        const chunkEnd = Math.min(end, address + 4095)
        chunks.push(Buffer.from(await session.readMemory(address, chunkEnd)))
      }
      return Buffer.concat(chunks)
    },
    readIoMemory: async (start, end) => {
      if (
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        start < 0 ||
        end > 0xffff ||
        start > end
      ) {
        throw new Error('Gameplay I/O range must use integers with 0 <= start <= end <= $ffff.')
      }
      const chunks: Buffer[] = []
      for (let address = start; address <= end; address += 4096) {
        const chunkEnd = Math.min(end, address + 4095)
        chunks.push(Buffer.from(await session.readMemory(address, chunkEnd, true)))
      }
      return Buffer.concat(chunks)
    },
    registers: () => session.registers(),
    screenText: async () => {
      return (await decodeLiveScreenText(session, { machine: context.machine })).text
    },
    waitCondition: (condition, timeoutMs) =>
      control.waitForCondition({ condition, timeoutMs, resume: false }),
    saveCheckpoint: async (name) => {
      const info = await control.saveSnapshot({ name, labels: Object.keys(context.labels).length })
      return info
    },
    deleteCheckpoint: async (name) => {
      const base = normaliseCheckpointBaseName(name)
      const vsf = store.path('snapshots', `${base}.vsf`)
      const json = store.path('snapshots', `${base}.json`)
      await rm(vsf, { force: true }).catch(() => undefined)
      await rm(json, { force: true }).catch(() => undefined)
    },
    loadSnapshot: async (input) => {
      const loaded = await control.loadSnapshot(input)
      if (loaded.manifest.build === undefined && session.runningBuild === undefined) {
        session.setRunningBuildState(context.build, 'prg')
      }
      return loaded
    },
    dumpSnapshot: async (path) => {
      await session.dumpSnapshot(path)
    },
    executionTrace: (count) => control.executionTrace(count, new SymbolIndex(context.labels)),
    textAvailable: () => session.textAvailable,
    profileStart: async () => {
      await text('profile on')
    },
    profileFlat: async () => text('profile flat 500', 30_000),
    profileOff: async () => {
      await text('profile off')
    },
    measureBudget: async (request) => {
      const adapter: FrameBudgetSession = {
        get checkpoint() {
          return session.checkpoint
        },
        get state() {
          return session.state
        },
        get textAvailable() {
          return session.textAvailable
        },
        start: async () => {
          throw new Error('Gameplay scenario budget measurement reuses the current session.')
        },
        stop: async () => {
          await session.stop()
        },
        pause: async () => {
          await session.pause()
        },
        registers: () => session.registers(),
        createInternalCheckpoint: (owner, options, options2) =>
          createOwnedCheckpoint(session, owner, options, options2),
        deleteInternalCheckpoint: (checkpoint, owner) =>
          deleteOwnedCheckpoint(session, owner, checkpoint),
        setCheckpoint: (options) =>
          createOwnedCheckpoint(session, 'gameplay', options, { rearmable: true }),
        removeBreakpoint: (checkpoint) => deleteOwnedCheckpoint(session, 'gameplay', checkpoint),
        setCondition: (checkpoint, expression) => session.setCondition(checkpoint, expression),
        waitForStop: (timeoutMs) => session.waitForStop(timeoutMs),
        run: () => session.run(),
        textCommand: (command, timeoutMs, options) =>
          session.textCommand(command, timeoutMs, options)
      }
      return runFrameBudget(
        { ...request, target: 'primary', checkpointOwner: 'gameplay' },
        {
          createSession: () => {
            throw new Error('Gameplay scenario budget measurement reuses the current session.')
          },
          primary: adapter
        }
      )
    }
  }
}

async function waitForGameplayEntryStop(
  session: ViceSession,
  entryCheckpoint: number,
  deadline: number
): Promise<void> {
  const timeoutMessage = (): Error =>
    new GameplayAbortError(
      `Gameplay test wall-clock safety budget exceeded while waiting for program entry before PC hit checkpoint ${entryCheckpoint}.`
    )
  const bounded = async <T>(promise: Promise<T>): Promise<T> => {
    const left = deadline - Date.now()
    if (left <= 0) throw timeoutMessage()
    promise.catch(() => undefined)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(timeoutMessage()), Math.max(1, Math.ceil(left)))
        })
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }
  let currentWait: Promise<StopInfo> | undefined
  let runTracked: Promise<void> | undefined
  let runFailure: Promise<never> | undefined
  try {
    if (deadline - Date.now() <= 0) throw timeoutMessage()
    currentWait = session.waitForStop(Math.max(1, deadline - Date.now()))
    currentWait.catch(() => undefined)
    let runDone = false
    runTracked = session.run().then(
      () => {
        runDone = true
      },
      (error) => {
        runDone = true
        throw error
      }
    )
    runTracked.catch(() => undefined)
    runFailure = runTracked.then(
      () => new Promise<never>(() => undefined),
      (error) => Promise.reject(error)
    )
    runFailure.catch(() => undefined)
    for (;;) {
      const stop = await bounded(Promise.race([currentWait, runFailure]))
      if (stop.checkpoint === entryCheckpoint) {
        await bounded(runTracked)
        return
      }
      if (stop.checkpoint === undefined && !runDone) {
        if (deadline - Date.now() <= 0) throw timeoutMessage()
        currentWait = session.waitForStop(Math.max(1, deadline - Date.now()))
        currentWait.catch(() => undefined)
        continue
      }
      throw new Error(
        `Gameplay test saw an unexpected stop before the program entry (PC $${stop.pc.toString(16).padStart(4, '0')}); remove other breakpoints before retrying.`
      )
    }
  } catch (error) {
    currentWait?.catch(() => undefined)
    runTracked?.catch(() => undefined)
    runFailure?.catch(() => undefined)
    if (error instanceof Error && /VICE did not stop within/i.test(error.message)) {
      throw timeoutMessage()
    }
    throw error
  }
}

async function createRealGameplayBackend(
  context: GameplayBackendContext,
  deps: GameplayTestDeps
): Promise<GameplayBackendHandle> {
  const store = deps.store
  if (context.target === 'primary') {
    const session = deps.primary.session
    const control = deps.primary.control
    if (session === undefined || control === undefined) {
      throw new Error('Gameplay test target "primary" requires the live MCP primary session.')
    }
    const warnings: string[] = []
    const pauseState = await control.pausePrimary()
    if (context.snapshot !== undefined) {
      const loaded = await control.loadSnapshot({ path: context.snapshot.path })
      warnings.push(...loaded.warnings)
      if (context.snapshot.manifest.build === undefined) {
        session.setRunningBuildState(context.build, 'prg')
      }
    }
    const backend = makeRealBackend(context, store, session, control)
    return {
      backend,
      initialWarnings: warnings,
      cleanup: async ({ resume }) => {
        if (resume && pauseState.wasRunning) {
          if (session.state !== 'running') await session.run()
        } else if (session.live && session.state === 'running') {
          await session.pause()
        }
      }
    }
  }

  const session = (deps.createSession ?? (() => new ViceSession()))()
  const control = new ViceControl({
    session,
    artifacts: store,
    machine: context.machine,
    videoStandard: context.videoStandard
  })
  const warnings: string[] = []
  let started = false
  try {
    if (context.snapshot !== undefined) {
      await session.start({
        machine: context.machine,
        headless: true,
        textMonitor: true,
        videoStandard: context.videoStandard === 'PAL' ? 'pal' : 'ntsc',
        ...(context.model !== undefined ? { model: context.model } : {})
      })
      started = true
      session.setRunningBuildState(context.build, 'prg')
      const loaded = await control.loadSnapshot({ path: context.snapshot.path })
      warnings.push(...loaded.warnings)
      if (context.snapshot.manifest.build === undefined) {
        session.setRunningBuildState(context.build, 'prg')
      }
    } else {
      const runAddress = entryAddressFor(context.build, context.labels)
      await session.start({
        machine: context.machine,
        prgPath: context.prgPath,
        headless: true,
        textMonitor: true,
        videoStandard: context.videoStandard === 'PAL' ? 'pal' : 'ntsc',
        build: context.build,
        buildStore: store,
        ...(runAddress !== undefined ? { runAddress, breakpointAddr: runAddress } : {}),
        ...(context.model !== undefined ? { model: context.model } : {})
      })
      started = true
      const entryCheckpoint = session.checkpoint
      if (entryCheckpoint !== undefined) {
        if (runAddress !== undefined && supportsRunToEntry(session)) {
          await session.runToEntry(Math.max(1, context.wallDeadline - Date.now()))
        } else {
          if (runAddress !== undefined) {
            await waitForGameplayEntryStop(session, entryCheckpoint, context.wallDeadline)
          }
          await deleteOwnedCheckpoint(session, 'entry', entryCheckpoint)
        }
      }
    }
  } catch (error) {
    if (started) await session.stop().catch(() => undefined)
    else await session.stop().catch(() => undefined)
    throw error
  }
  const backend = makeRealBackend(context, store, session, control)
  return {
    backend,
    initialWarnings: warnings,
    cleanup: async () => {
      await session.stop()
    }
  }
}

function parseProfileRoutines(
  rows: readonly ProfileRow[],
  top: number
): {
  routines: Array<{
    address: number
    symbol?: string
    offset?: number
    totalCycles: number
    selfCycles: number
    totalPercent: number
    selfPercent: number
  }>
  routineCount: number
  profiledCycles: number
} {
  const profiledCycles = rows.reduce((total, row) => total + row.selfCycles, 0)
  const routines = rows.slice(0, top).map((row) => ({
    address: row.address,
    ...(row.symbol !== undefined ? { symbol: row.symbol } : {}),
    ...(row.offset !== undefined ? { offset: row.offset } : {}),
    totalCycles: row.totalCycles,
    selfCycles: row.selfCycles,
    totalPercent: profiledCycles > 0 ? round6((row.totalCycles / profiledCycles) * 100) : 0,
    selfPercent: profiledCycles > 0 ? round6((row.selfCycles / profiledCycles) * 100) : 0
  }))
  return { routines, routineCount: rows.length, profiledCycles }
}

function collectCompiledSteps(
  steps: readonly CompiledScenarioStep[],
  out: CompiledScenarioStep[] = []
): CompiledScenarioStep[] {
  for (const entry of steps) {
    out.push(entry)
    if (entry.op === 'until') {
      const body = (entry.step as { body?: CompiledScenarioStep[] }).body
      if (Array.isArray(body)) collectCompiledSteps(body, out)
    }
  }
  return out
}

function mergeActiveRangesLocal(ranges: ReadonlyArray<[number, number]>): Array<[number, number]> {
  const sorted = [...ranges].sort((left, right) => left[0] - right[0] || left[1] - right[1])
  const merged: Array<[number, number]> = []
  for (const range of sorted) {
    const previous = merged[merged.length - 1]
    if (previous === undefined || range[0] > previous[1]) merged.push([range[0], range[1]])
    else previous[1] = Math.max(previous[1], range[1])
  }
  return merged
}

function buildGameplayActiveDma(input: {
  include: boolean
  perFrameRows: ReadonlyArray<{ frame: number; activeCycles: number }>
  intervals: ReadonlyArray<{
    start: { frame: number; cycles: number }
    end: { frame: number; cycles: number }
  }>
  samples: ReadonlyMap<number, { frame: number; registers?: VicDmaRegisters; failure?: string }>
  cyclesPerLine: number
  linesPerFrame: number
  boundaryLine: number
  frameCycles: number
}): {
  estimate?: ActiveVicDmaEstimate
  perFrameMap: Map<
    number,
    {
      badlineCycles: number
      spriteDmaCycles: number
      totalCycles: number
      activeOverlapCycles: number
      idleOverlapCycles: number
    }
  >
  warnings: string[]
} {
  const perFrameMap = new Map<
    number,
    {
      badlineCycles: number
      spriteDmaCycles: number
      totalCycles: number
      activeOverlapCycles: number
      idleOverlapCycles: number
    }
  >()
  if (!input.include) return { perFrameMap, warnings: [] }
  const badlineDmaCycles = 40
  const badlineStartCycle = 18
  const spriteStartCycle = 0
  const dmaSamples: Array<{
    frame: number
    badlineCycles: number
    spriteDmaCycles: number
    totalCycles: number
    activeOverlapCycles: number
    idleOverlapCycles: number
    activeExcludingStalls: number
    failure?: string
  }> = []
  for (const row of input.perFrameRows) {
    const raw = input.samples.get(row.frame)
    if (raw === undefined || raw.failure !== undefined || raw.registers === undefined) {
      dmaSamples.push({
        frame: row.frame,
        badlineCycles: 0,
        spriteDmaCycles: 0,
        totalCycles: 0,
        activeOverlapCycles: 0,
        idleOverlapCycles: 0,
        activeExcludingStalls: 0,
        failure: raw?.failure ?? 'the VIC register sample was not collected for this measured frame'
      })
      continue
    }
    const registers = raw.registers
    let badlineLines = 0
    const stalls: Array<[number, number]> = []
    for (let line = 0; line < input.linesPerFrame; line += 1) {
      const relativeLine =
        line >= input.boundaryLine
          ? line - input.boundaryLine
          : line + input.linesPerFrame - input.boundaryLine
      const lineOffset = relativeLine * input.cyclesPerLine
      const spriteCycles = spriteDmaCyclesPerLine(registers, line, input.linesPerFrame)
      if (spriteCycles > 0) {
        stalls.push([lineOffset + spriteStartCycle, lineOffset + spriteStartCycle + spriteCycles])
      }
      if (isBadlineEligible(registers, line, input.linesPerFrame)) {
        badlineLines += 1
        stalls.push([
          lineOffset + badlineStartCycle,
          lineOffset + badlineStartCycle + badlineDmaCycles
        ])
      }
    }
    const badlineCycles = badlineLines * badlineDmaCycles
    const frameDma = computeVicDmaForBucket(registers, 0, input.linesPerFrame, input.linesPerFrame)
    const spriteDmaCycles = frameDma.spriteDmaEstimate
    const totalCycles = badlineCycles + spriteDmaCycles
    const localActive = mergeActiveRangesLocal(
      input.intervals
        .filter(
          (interval) => interval.start.frame === row.frame || interval.end.frame === row.frame
        )
        .map((interval) => {
          const start = Math.max(
            0,
            Math.min(input.frameCycles, interval.start.cycles - row.frame * input.frameCycles)
          )
          const end = Math.max(
            0,
            Math.min(input.frameCycles, interval.end.cycles - row.frame * input.frameCycles)
          )
          return [start, end] as [number, number]
        })
    )
    let overlap = 0
    for (const [stallStart, stallEnd] of stalls) {
      for (const [activeStart, activeEnd] of localActive) {
        const start = Math.max(stallStart, activeStart)
        const end = Math.min(stallEnd, activeEnd)
        if (end > start) overlap += end - start
      }
    }
    const activeOverlapCycles = Math.max(0, Math.min(totalCycles, Math.round(overlap)))
    const idleOverlapCycles = totalCycles - activeOverlapCycles
    const activeExcludingStalls = Math.max(0, Math.round(row.activeCycles - activeOverlapCycles))
    const perFrame = {
      badlineCycles,
      spriteDmaCycles,
      totalCycles,
      activeOverlapCycles,
      idleOverlapCycles
    }
    perFrameMap.set(row.frame, perFrame)
    dmaSamples.push({ frame: row.frame, ...perFrame, activeExcludingStalls })
  }
  const estimate = summarizeActiveVicDma(dmaSamples, input.perFrameRows.length)
  const warnings: string[] = []
  if (estimate.available) {
    warnings.push(
      'The VIC DMA estimate is an approximate static-register model and never affects the active pass decision.'
    )
  } else {
    perFrameMap.clear()
    warnings.push(
      `The optional VIC DMA estimate is unavailable: ${(estimate.reason ?? 'no reason was reported.').replace(/\.$/, '')}.`
    )
  }
  return { estimate, perFrameMap, warnings }
}

function collectCompiledMemoryRanges(
  leaves: readonly CompiledScenarioStep[],
  build: BuildIdentity
): { ranges: MemoryRange[]; warnings: string[] } {
  const warnings: string[] = []
  const ranges: MemoryRange[] = []
  const seen = new Set<string>()
  const add = (range: MemoryRange): void => {
    const selectorKey = `${range.selector?.bank ?? ''}:${range.selector?.io === true}:${range.selector?.colorRam === true}`
    const key = `${range.address}-${range.end}:${selectorKey}`
    if (seen.has(key)) return
    const total = ranges.reduce((sum, entry) => sum + (entry.end - entry.address + 1), 0)
    if (ranges.length >= MAX_MEMORY_DUMP_RANGES) {
      warnings.push(`Failure memory dumps are capped at ${MAX_MEMORY_DUMP_RANGES} ranges.`)
      return
    }
    if (total + (range.end - range.address + 1) > MAX_MEMORY_DUMP_BYTES) {
      warnings.push('Failure memory dumps are capped at 128 KiB; later ranges were omitted.')
      return
    }
    seen.add(key)
    ranges.push(range)
  }
  for (const [index, entry] of leaves.entries()) {
    if (entry.op !== 'assert') continue
    const step = entry.step as Record<string, unknown>
    const assertion = isRecord(step.assertion) ? step.assertion : undefined
    if (assertion === undefined) continue
    if (assertion.kind === 'memory') {
      let length: number
      try {
        length = memoryAssertionLength(assertion.expected as MemoryAssertion['expected'])
      } catch {
        continue
      }
      if (
        typeof assertion.address === 'number' &&
        Number.isInteger(assertion.address) &&
        Number.isInteger(length)
      ) {
        add({
          address: assertion.address,
          end: assertion.address + length - 1,
          label: `assertion step ${index + 1}`
        })
      }
    } else if (
      assertion.kind === 'memoryHash' &&
      typeof assertion.address === 'number' &&
      typeof assertion.length === 'number'
    ) {
      const selector: MemorySpaceSelector = {
        ...(typeof assertion.bank === 'string' ? { bank: assertion.bank } : {}),
        ...(assertion.io === true ? { io: true } : {}),
        ...(assertion.colorRam === true ? { colorRam: true } : {})
      }
      add({
        address: assertion.address,
        end: assertion.address + assertion.length - 1,
        label: `assertion step ${index + 1}`,
        ...(Object.keys(selector).length > 0 ? { selector } : {})
      })
    }
  }
  if (build.payloadLength > 0) {
    add({
      address: build.loadAddress,
      end: build.loadAddress + build.payloadLength - 1,
      label: 'program'
    })
  }
  return { ranges, warnings }
}

function compareWaitValues(actual: number, compare: WaitCompare, expected: number): boolean {
  switch (compare) {
    case 'eq':
      return actual === expected
    case 'ne':
      return actual !== expected
    case 'lt':
      return actual < expected
    case 'lte':
      return actual <= expected
    case 'gt':
      return actual > expected
    case 'gte':
      return actual >= expected
    case 'changed':
      return actual !== expected
  }
}

function describeCondition(condition: WaitCondition): string {
  if (condition.type === 'memory') {
    return `memory $${condition.address.toString(16).padStart(4, '0')} ${condition.compare} ${condition.value ?? ''}`.trim()
  }
  if (condition.type === 'register') {
    return `register ${condition.register} ${condition.compare} ${condition.value ?? ''}`.trim()
  }
  if (condition.type === 'raster') return `raster line ${condition.line}`
  if (condition.type === 'frame') return `frame ${condition.frame}`
  if (condition.type === 'expression') return `expression ${condition.expression}`
  return `memoryHash $${condition.address.toString(16).padStart(4, '0')} ${condition.compare}`
}

function excerpt(text: string, max = 200): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  return collapsed.length > max ? `${collapsed.slice(0, max - 3)}...` : collapsed
}

export async function runGameplayTest(
  rawRequest: unknown,
  deps: GameplayTestDeps
): Promise<GameplayRunOutcome> {
  const request = parseGameplayTestRequest(rawRequest, {
    ...(deps.frameBudgetConfig !== undefined ? { activeBudgetConfig: deps.frameBudgetConfig } : {})
  })
  if (!deps.permissions.has('emulator-control')) throw new Error(EMULATOR_CONTROL_MESSAGE)
  let loaded: {
    scenario: GameplayScenarioInput
    compiled: CompiledScenario
    sha256: string
    source: 'inline' | 'path'
  }
  if (typeof request.scenario !== 'string' && request.compiledScenario !== undefined) {
    const compiled = request.compiledScenario
    const scenario: GameplayScenarioInput =
      compiled.schemaVersion === 1
        ? scenarioFromCompiledV1(compiled)
        : (request.scenario as GameplayScenarioV2)
    const text = JSON.stringify(scenario)
    loaded = {
      scenario,
      compiled,
      sha256: sha256Hex(text),
      source: 'inline'
    }
  } else {
    loaded = await loadGameplayScenario(deps.store, deps.projectDir, request.scenario, {
      ...(request.vars !== undefined ? { requestVars: request.vars } : {}),
      maxFrames: request.maxFrames,
      stopOnFailure: request.stopOnFailure,
      ...(request.retry !== undefined ? { retry: request.retry } : {}),
      ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
      ...(deps.frameBudgetConfig !== undefined
        ? { activeBudgetConfig: deps.frameBudgetConfig }
        : {})
    })
  }
  const compiled = loaded.compiled
  const allCompiledSteps = collectCompiledSteps(compiled.steps)
  const allCompiledLeaves = allCompiledSteps.filter((entry) => entry.op !== 'until')

  // Dynamic permission + export-target preflight before any session or emulator side effect.
  if (request.snapshot !== undefined && !deps.permissions.has('emulator-write')) {
    throw new Error(SNAPSHOT_WRITE_MESSAGE)
  }
  for (const entry of allCompiledSteps) {
    if (entry.op === 'checkpoint' && !deps.permissions.has('emulator-write')) {
      throw new Error(CHECKPOINT_WRITE_MESSAGE)
    }
    if (entry.op === 'restore' && !deps.permissions.has('emulator-write')) {
      throw new Error(RESTORE_WRITE_MESSAGE)
    }
  }
  let exportTarget: string | undefined
  if (request.exportPath !== undefined) {
    if (!deps.permissions.has('write')) throw new Error(EXPORT_WRITE_MESSAGE)
    try {
      if (request.exportPath.includes('\0')) {
        throw new Error('Gameplay test exportPath must not contain NUL bytes.')
      }
      const lexical = isAbsolute(request.exportPath)
        ? resolve(request.exportPath)
        : resolve(deps.projectDir, request.exportPath)
      await preflightProjectReport(lexical, deps.projectDir, request.exportPath)
      exportTarget = deps.store.resolveWrite('reports', request.exportPath, true)
    } catch (error) {
      throw new Error(sentence(errorMessage(error)), { cause: error })
    }
  }

  const resolved = await resolveGameplayTarget(request, deps)
  let videoStandard = resolved.videoStandard
  let model = resolved.model
  const warnings: string[] = [...compiled.warnings]
  let requestSnapshot: GameplaySnapshotDescriptor | undefined
  if (request.snapshot !== undefined) {
    const snapshot = await resolveGameplaySnapshot(
      deps.store,
      deps.projectDir,
      request.snapshot,
      'Gameplay test snapshot'
    )
    const snapshotWarnings = checkSnapshotContext(
      snapshot,
      {
        build: resolved.build,
        ...(request.target === 'primary' ? { videoStandard } : {}),
        ...(request.target === 'primary' && model !== undefined ? { model } : {})
      },
      'Gameplay test snapshot'
    )
    warnings.push(...snapshotWarnings)
    if (snapshot.warnings !== undefined) warnings.push(...snapshot.warnings)
    if (request.target === 'isolated') {
      videoStandard = snapshot.manifest.videoStandard
      if (snapshot.manifest.model !== undefined) model = snapshot.manifest.model
    }
    requestSnapshot = snapshot
  }
  const profile = machineProfile(resolved.machine, videoStandard)
  if (profile.cyclesPerLine === null || profile.linesPerFrame === null) {
    throw new Error(
      `Gameplay test requires C64 or C128 VIC-II raster geometry for frame stepping; machine "${resolved.machine}" is not supported.`
    )
  }

  // Preflight external restore snapshots that are not declared earlier as checkpoints.
  const declaredCheckpoints = new Set<string>()
  for (const entry of allCompiledSteps) {
    const step = entry.step as Record<string, unknown>
    if (entry.op === 'checkpoint') {
      declaredCheckpoints.add(step.name as string)
    } else if (entry.op === 'restore' && !declaredCheckpoints.has(step.name as string)) {
      const snapshot = await resolveGameplaySnapshot(
        deps.store,
        deps.projectDir,
        step.name as string,
        `Gameplay test restore snapshot "${step.name as string}"`
      )
      const snapshotWarnings = checkSnapshotContext(
        snapshot,
        {
          build: resolved.build,
          videoStandard,
          ...(model !== undefined ? { model } : {})
        },
        `Gameplay test restore snapshot "${step.name as string}"`
      )
      warnings.push(...snapshotWarnings)
      if (snapshot.warnings !== undefined) warnings.push(...snapshot.warnings)
    }
  }

  // Budget measures require a marker before any emulator work begins.
  const runtimeResolvedBudgets = new Map<CompiledScenarioStep, ScenarioResolvedBudget>()
  for (const entry of allCompiledLeaves) {
    if (entry.op !== 'measure') continue
    const measureStep = entry.step as Record<string, unknown>
    if (measureStep.kind !== 'budget') continue
    const options = isRecord(measureStep.options) ? measureStep.options : {}
    if (isRecord(deps.frameBudgetConfig) || entry.resolvedBudget?.mode === 'active') {
      const config = isRecord(deps.frameBudgetConfig) ? deps.frameBudgetConfig : {}
      const resolvedBudget = resolveActiveFrameBudgetConfig({
        requestMode: options.mode as 'period' | 'active' | undefined,
        configMode: config.mode as 'period' | 'active' | undefined,
        requestSubsystems: options.subsystems as ActiveSubsystemSpec[] | undefined,
        configSubsystems: config.subsystems as ActiveSubsystemSpec[] | undefined,
        requestBudgets: options.budgets as ActiveBudgetSpec[] | undefined,
        configBudgets: config.budgets as ActiveBudgetSpec[] | undefined,
        requestBudgetCycles: options.budgetCycles as number | undefined,
        configIncludeVicDmaEstimate: config.includeVicDmaEstimate as boolean | undefined,
        requestIncludeVicDmaEstimate: options.includeVicDmaEstimate as boolean | undefined,
        configMarker: config.marker as FrameBudgetMarker | undefined
      })
      warnings.push(...resolvedBudget.warnings)
      runtimeResolvedBudgets.set(entry, {
        mode: resolvedBudget.mode,
        active: resolvedBudget.active,
        markerPolicy: (options.markerPolicy as 'strict' | 'tolerant' | undefined) ?? 'strict',
        perFrame: (options.perFrame as boolean | undefined) ?? true,
        warnings: [...resolvedBudget.warnings]
      })
    }
    const effectiveBudget = runtimeResolvedBudgets.get(entry) ?? entry.resolvedBudget
    if (effectiveBudget?.mode === 'active') {
      const active = effectiveBudget.active
      if (active !== null) {
        const specs = new Set<string>()
        for (const subsystem of active.subsystems) {
          for (const marker of [subsystem.start, subsystem.end]) {
            const resolvedMarker = resolveFrameBudgetMarker(marker, resolved.labels)
            for (const spec of resolvedMarker.checkpoints) {
              specs.add(`${spec.start}:${spec.end}:${spec.operation}:${spec.condition ?? ''}`)
            }
          }
        }
        if (specs.size > 64) {
          throw new Error(
            'Active budget marker plan resolves to more than 64 unique checkpoint specs; reduce marker ranges or subsystems.'
          )
        }
      }
      continue
    }
    const marker = options.marker ?? deps.configMarker
    if (marker === undefined) {
      throw new Error(
        `Gameplay test budget measure at step ${entry.planIndex + 1} requires a marker; pass options.marker or configure testing.frameBudget.marker in commodore-studio.json.`
      )
    }
    try {
      const parsedMarker = parseFrameBudgetMarker(marker)
      resolveFrameBudgetMarker(parsedMarker, resolved.labels)
    } catch (error) {
      throw new Error(
        `Gameplay test budget marker at step ${entry.planIndex + 1} is invalid: ${sentence(errorMessage(error))}`,
        { cause: error }
      )
    }
  }

  const nowFn = deps.now ?? (() => new Date())
  const startedAt = nowFn()
  const startMs = Date.now()
  const wallTimeoutMs = deps.wallTimeoutMs ?? request.timeoutMs ?? GAMEPLAY_WALL_BUDGET_MS
  const cleanupGraceMs = deps.cleanupGraceMs ?? GAMEPLAY_CLEANUP_GRACE_MS
  const deadline = startMs + wallTimeoutMs
  const signal = deps.signal ?? new AbortController().signal
  const wallMessage = (detail: string): string =>
    `Gameplay test wall-clock safety budget of ${wallTimeoutMs} ms exceeded while ${detail}; reduce frames or simplify the scenario and retry.`
  const abortMessage = (detail: string): string => `Gameplay test was cancelled while ${detail}.`
  const checkAbort = (detail: string): void => {
    if (signal.aborted) throw new GameplayAbortError(abortMessage(detail), 'cancelled')
  }
  const runBounded = async <T>(operation: () => Promise<T>, detail: string): Promise<T> => {
    checkAbort(detail)
    const left = deadline - Date.now()
    if (left <= 0) throw new GameplayAbortError(wallMessage(detail), 'timeout')
    const promise = operation()
    promise.catch(() => undefined)
    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new GameplayAbortError(wallMessage(detail), 'timeout')),
            Math.max(1, Math.ceil(left))
          )
          if (signal.aborted) {
            reject(new GameplayAbortError(abortMessage(detail), 'cancelled'))
            return
          }
          onAbort = () => reject(new GameplayAbortError(abortMessage(detail), 'cancelled'))
          signal.addEventListener('abort', onAbort, { once: true })
        })
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
    }
  }

  const runPrefixSeed = (deps.newId ? String(deps.newId()) : randomUUID()).replace(
    /[^A-Za-z0-9]/g,
    ''
  )
  const checkpointPrefix = `gameplay-${runPrefixSeed.slice(-8) || randomUUID().slice(0, 8)}-`

  let handle: GameplayBackendHandle | undefined
  let backend: GameplayBackend | undefined
  const requestedRunId = request.reportName
  let runId = requestedRunId ?? generateRunId('gameplay', startedAt, deps.newId)
  if (requestedRunId !== undefined) {
    const existing = await lstatIfExists(join(deps.store.root, 'reports', runId))
    if (existing !== null) {
      throw new Error(
        `Gameplay report bundle "${runId}" already exists; choose another reportName or remove the existing run.`
      )
    }
  } else {
    let existing = await lstatIfExists(join(deps.store.root, 'reports', runId))
    for (let attempt = 0; existing !== null && attempt < 5; attempt += 1) {
      runId = generateRunId('gameplay', startedAt, () => randomUUID())
      existing = await lstatIfExists(join(deps.store.root, 'reports', runId))
    }
    if (existing !== null) {
      throw new Error(
        `Could not allocate a unique gameplay report bundle under reports/ for run "${runId}".`
      )
    }
  }
  const runDirectory = {
    runId,
    runDir: join(deps.store.root, 'reports', runId),
    refPrefix: `reports/${runId}`
  }
  const evidence: GameplayEvidence = {
    screenshots: [],
    diffs: [],
    traces: [],
    memoryDumps: []
  }
  const evidenceImages: EvidenceImageEntry[] = []
  const failures: GameplayFailure[] = []
  const skipped: GameplaySkip[] = []
  const metrics: GameplayMetricRecord[] = []
  const createdCheckpoints = new Set<string>()
  const checkpointMap = new Map<string, string>()
  const declaredCheckpointNames = new Set<string>()
  const heldJoystick = new Set<1 | 2>()
  const heldKeys = new Set<string>()
  const usedCaptureNames = new Set<string>()
  const reservedScreenshotNames = new Set<string>(
    Array.from(
      { length: Math.max(1, compiled.compiledSteps + 1) },
      (_entry, index) => `failure-step-${index + 1}.png`
    )
  )
  reservedScreenshotNames.add('failure-step-0.png')
  const memoryRanges = collectCompiledMemoryRanges(allCompiledLeaves, resolved.build)
  warnings.push(...memoryRanges.warnings)
  let activeMeasure: ActiveMeasure | undefined
  let profilerActive = false
  let initialScreenshot: Buffer | undefined
  let framesAdvanced = 0
  let stepsPassed = 0
  let stepsFailed = 0
  let executionOrdinal = 0
  let executedLeafSteps = 0
  let retryCount = 0
  let lifecycleStatus: 'completed' | 'failed' | 'timeout' | 'cancelled' = 'completed'
  let fatalAbort = false
  let failureEvidenceCaptured = 0
  let stoppedLoop = false
  const pendingAssets = new Map<string, Buffer>()
  let outputFailureForLifecycle: GameplayFailure | undefined
  let needsAlign = false
  let setupCompleted = false
  let cleanupFailure: Error | undefined
  let cleanupStarted = false
  let cleanupDeadline = Number.POSITIVE_INFINITY
  let lifecycleGraceDeadline: number | undefined
  let sharedEvidenceGraceDeadline: number | undefined
  const pendingProfileStarts = new Set<PendingProfileStart>()
  const trackedCheckpointSaves = new Set<PendingCheckpointSave>()
  const lateCheckpointCleanups = new Set<Promise<void>>()
  let profilerOffChain: Promise<void> = Promise.resolve()
  let pendingProfileOff: Promise<void> | undefined

  const recordCleanupFailure = (error: Error): void => {
    if (cleanupFailure === undefined) cleanupFailure = error
  }

  const waitForPromises = async (promises: Promise<unknown>[], until: number): Promise<boolean> => {
    if (promises.length === 0) return true
    const left = until - Date.now()
    if (left <= 0) return false
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        Promise.allSettled(promises).then(() => true),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), Math.max(1, Math.ceil(left)))
        })
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  const profilerOffBudget = (): ProfileOffBudget => {
    const cap = Math.max(1, Math.min(2000, cleanupGraceMs))
    const now = Date.now()
    if (cleanupStarted) {
      const left = cleanupDeadline - now
      return {
        timeoutMs: left > 0 ? Math.min(left, cap) : 0,
        wallDeadlineBound: false
      }
    }
    const wallLeft = deadline - now
    if (wallLeft <= 0) return { timeoutMs: 0, wallDeadlineBound: true }
    return {
      timeoutMs: Math.min(wallLeft, cap),
      wallDeadlineBound: wallLeft <= cap
    }
  }

  const queueProfileOff = (timeoutMs: () => ProfileOffBudget, detail: string): Promise<void> => {
    const attempt = async (): Promise<void> => {
      if (!profilerActive || backend === undefined) return
      const budget = timeoutMs()
      const limit = budget.timeoutMs
      if (!Number.isFinite(limit) || limit <= 0) {
        if (budget.wallDeadlineBound) {
          throw new GameplayAbortError(wallMessage(`turning the profiler off ${detail}`))
        }
        throw new Error(
          sentence(
            `Gameplay test timed out before turning the profiler off ${detail}; stop the emulator and retry.`
          )
        )
      }
      try {
        if (pendingProfileOff === undefined) {
          let call: Promise<void>
          try {
            call = backend.profileOff()
          } catch (error) {
            call = Promise.reject(error)
          }
          pendingProfileOff = call
          void call.then(
            () => {
              if (pendingProfileOff === call) pendingProfileOff = undefined
              profilerActive = false
            },
            () => {
              if (pendingProfileOff === call) pendingProfileOff = undefined
            }
          )
          call.catch(() => undefined)
        }
        await withTimeout(Math.max(1, Math.ceil(limit)), () => pendingProfileOff as Promise<void>)
        profilerActive = false
      } catch (error) {
        if (error instanceof GameplayCleanupTimeoutError) {
          if (budget.wallDeadlineBound) {
            throw new GameplayAbortError(wallMessage(`turning the profiler off ${detail}`))
          }
          throw new Error(
            sentence(
              `Gameplay test could not turn the profiler off ${detail}: ${errorMessage(error)}`
            ),
            { cause: error }
          )
        }
        if (error instanceof GameplayAbortError) throw error
        throw new Error(
          sentence(
            `Gameplay test could not turn the profiler off ${detail}: ${errorMessage(error)}`
          ),
          { cause: error }
        )
      }
    }
    const next = profilerOffChain.then(attempt, attempt)
    profilerOffChain = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  const scheduleLateProfileOff = (start: PendingProfileStart): void => {
    if (!start.abandoned) return
    profilerActive = true
    void queueProfileOff(profilerOffBudget, 'after a late profile start').catch((error) => {
      warnings.push(`Profile cleanup warning: ${sentence(errorMessage(error))} Cleanup will retry.`)
    })
  }

  const beginProfileStart = (): PendingProfileStart => {
    let promise: Promise<void>
    try {
      promise = backend!.profileStart()
    } catch (error) {
      promise = Promise.reject(error)
    }
    const start: PendingProfileStart = {
      promise,
      settled: false,
      succeeded: false,
      abandoned: false
    }
    pendingProfileStarts.add(start)
    promise.then(
      () => {
        start.settled = true
        start.succeeded = true
        pendingProfileStarts.delete(start)
        if (start.abandoned) scheduleLateProfileOff(start)
      },
      (error) => {
        start.settled = true
        start.succeeded = false
        start.error = error
        pendingProfileStarts.delete(start)
        if (start.abandoned) scheduleLateProfileOff(start)
      }
    )
    return start
  }

  const scheduleLateCheckpointCleanup = (entry: PendingCheckpointSave): void => {
    if (entry.lateCleanupScheduled) return
    entry.lateCleanupScheduled = true
    const cleanup = entry.promise.then(
      async (info) => {
        const cleanupName = normaliseCheckpointBaseName(info?.name ?? entry.prefixed)
        try {
          await backend!.deleteCheckpoint(cleanupName)
          createdCheckpoints.delete(entry.prefixed)
          createdCheckpoints.delete(cleanupName)
        } catch (error) {
          recordCleanupFailure(
            new Error(
              sentence(
                `Gameplay test could not delete late-completing checkpoint "${entry.displayName}" during cleanup: ${errorMessage(error)}`
              ),
              { cause: error }
            )
          )
        }
      },
      () => undefined
    )
    lateCheckpointCleanups.add(cleanup)
    void cleanup.then(
      () => {
        lateCheckpointCleanups.delete(cleanup)
        trackedCheckpointSaves.delete(entry)
      },
      () => {
        lateCheckpointCleanups.delete(cleanup)
        trackedCheckpointSaves.delete(entry)
      }
    )
  }

  const buildFailure = (
    stepNumber: number,
    stepIndex: number,
    op: string,
    message: string,
    expected?: unknown,
    actual?: unknown,
    details?: Record<string, unknown>,
    preserveMessage = false,
    extra: {
      kind?: string
      phase?: 'ready'
      sourcePointer?: string
      callPointers?: string[]
    } = {}
  ): GameplayFailure => ({
    step: stepNumber,
    stepIndex,
    op,
    ...(extra.kind !== undefined ? { kind: extra.kind } : {}),
    ...(extra.phase !== undefined ? { phase: extra.phase } : {}),
    ...(extra.sourcePointer !== undefined ? { sourcePointer: extra.sourcePointer } : {}),
    ...(extra.callPointers !== undefined && extra.callPointers.length > 0
      ? { callPointers: [...extra.callPointers] }
      : {}),
    message: preserveMessage ? message.trim() : sentence(message),
    ...(expected !== undefined ? { expected } : {}),
    ...(actual !== undefined ? { actual } : {}),
    ...(details !== undefined ? { details } : {})
  })

  const stageAsset = (
    assetName: string,
    bytes: Buffer
  ): { path: string; ref: string; bytes: number; sha256: string } => {
    const run = runDirectory as { runId: string; runDir: string; refPrefix: string }
    pendingAssets.set(assetName, bytes)
    return {
      path: join(run.runDir, 'assets', assetName),
      ref: `${run.refPrefix}/assets/${assetName}`,
      bytes: bytes.length,
      sha256: sha256Hex(bytes)
    }
  }

  const captureFailureEvidence = async (
    failure: GameplayFailure,
    stepIndex: number
  ): Promise<void> => {
    if (backend === undefined || runDirectory === undefined) return
    if (failureEvidenceCaptured >= MAX_FAILURE_EVIDENCE) {
      warnings.push(
        `Failure evidence capture is capped at ${MAX_FAILURE_EVIDENCE} failures; evidence for step ${failure.step} was omitted.`
      )
      return
    }
    failureEvidenceCaptured += 1
    const stepNumber = failure.step
    const graceMs = Math.max(200, Math.min(cleanupGraceMs, 2_000))
    const lifecycleFailure =
      failure.kind === 'timeout' ||
      failure.kind === 'cancelled' ||
      lifecycleStatus === 'timeout' ||
      lifecycleStatus === 'cancelled'
    if (lifecycleFailure && lifecycleGraceDeadline === undefined) {
      lifecycleGraceDeadline = Date.now() + cleanupGraceMs
    }
    if (!lifecycleFailure && sharedEvidenceGraceDeadline === undefined) {
      sharedEvidenceGraceDeadline = Date.now() + cleanupGraceMs
    }
    const evidenceGraceDeadline = lifecycleFailure
      ? (lifecycleGraceDeadline as number)
      : Math.min(deadline, sharedEvidenceGraceDeadline as number)
    const evidenceReserveMs = lifecycleFailure ? Math.min(1_000, Math.floor(cleanupGraceMs / 2)) : 0
    const evidenceStartedBeforeWallDeadline = !lifecycleFailure && Date.now() < deadline
    let evidenceBudgetExhausted = false
    let evidenceWallExpired = false
    const boundedEvidence = async <T>(limitMs: number, operation: () => Promise<T>): Promise<T> => {
      let effective = limitMs
      const now = Date.now()
      if (!lifecycleFailure && (!evidenceStartedBeforeWallDeadline || now >= deadline)) {
        evidenceWallExpired = true
        evidenceBudgetExhausted = true
        throw new GameplayEvidenceBudgetError()
      }
      const left = evidenceGraceDeadline - evidenceReserveMs - now
      if (left <= 0) {
        evidenceBudgetExhausted = true
        throw new GameplayEvidenceBudgetError()
      }
      effective = Math.min(effective, left)
      if (!lifecycleFailure) effective = Math.min(effective, Math.max(1, deadline - now))
      try {
        return await withTimeout(Math.max(1, Math.ceil(effective)), operation)
      } catch (error) {
        if (!lifecycleFailure && evidenceStartedBeforeWallDeadline && Date.now() >= deadline) {
          evidenceWallExpired = true
          evidenceBudgetExhausted = true
          throw new GameplayEvidenceBudgetError()
        }
        throw error
      }
    }
    const handleEvidenceError = (label: string, error: unknown): void => {
      if (error instanceof GameplayEvidenceBudgetError) {
        evidenceBudgetExhausted = true
        return
      }
      warnings.push(`Failure ${label} at step ${stepNumber}: ${sentence(errorMessage(error))}`)
    }
    let failurePng: Buffer | undefined
    try {
      const shot = await boundedEvidence(graceMs, () => backend!.captureScreenshot())
      failurePng = shot.png
      const fileName = `failure-step-${stepNumber}.png`
      const stored = stageAsset(fileName, shot.png)
      const entry: GameplayScreenshotEvidence = {
        step: stepNumber,
        kind: 'failure',
        name: `failure-step-${stepNumber}`,
        path: stored.path,
        ref: stored.ref,
        bytes: stored.bytes,
        sha256: stored.sha256,
        width: shot.width,
        height: shot.height,
        ...(shot.crop !== undefined ? { crop: shot.crop } : {}),
        ...(shot.display !== undefined ? { display: shot.display } : {})
      }
      evidence.screenshots.push(entry)
      evidenceImages.push({
        path: stored.path,
        ref: entry.ref,
        png: shot.png,
        kind: 'failure',
        step: stepNumber,
        name: entry.name
      })
    } catch (error) {
      if (error instanceof GameplayEvidenceBudgetError) {
        evidenceBudgetExhausted = true
      } else {
        warnings.push(
          `Failure screenshot unavailable at step ${stepNumber}: ${sentence(errorMessage(error))}`
        )
      }
    }
    if (!evidenceBudgetExhausted && failurePng !== undefined && initialScreenshot === undefined) {
      warnings.push(
        `Failure diff unavailable at step ${stepNumber}: the initial reference screenshot was not captured.`
      )
    }
    if (!evidenceBudgetExhausted && failurePng !== undefined && initialScreenshot !== undefined) {
      try {
        const diff = await diffPng(initialScreenshot, failurePng, 0, true)
        if (diff.diffPng !== undefined) {
          const fileName = `failure-step-${stepNumber}-diff.png`
          const png = diff.diffPng
          const stored = stageAsset(fileName, png)
          const entry: GameplayDiffEvidence = {
            step: stepNumber,
            kind: 'failure-diff',
            path: stored.path,
            ref: stored.ref,
            bytes: stored.bytes,
            sha256: stored.sha256,
            width: shotWidth(failurePng),
            height: shotHeight(failurePng),
            changedPixels: diff.changedPixels,
            totalPixels: diff.totalPixels,
            percent: diff.percent,
            maxChannelDelta: diff.maxChannelDelta,
            boundingBox: diff.boundingBox
          }
          evidence.diffs.push(entry)
          evidenceImages.push({
            path: stored.path,
            ref: entry.ref,
            png,
            kind: 'diff',
            step: stepNumber,
            name: `failure-step-${stepNumber}-diff`
          })
        }
      } catch (error) {
        handleEvidenceError('diff unavailable', error)
      }
    }
    if (!evidenceBudgetExhausted) {
      try {
        failure.registers = await boundedEvidence(graceMs, () => backend!.registers())
      } catch (error) {
        handleEvidenceError('registers unavailable', error)
      }
    }
    if (!evidenceBudgetExhausted) {
      if (backend.textAvailable()) {
        try {
          const trace = await boundedEvidence(graceMs * 2, () => backend!.executionTrace(50))
          const payload = {
            schemaVersion: 1,
            tool: 'gameplay_test',
            step: stepNumber,
            op: failure.op,
            count: trace.count,
            instructions: trace.instructions,
            raw: trace.raw
          }
          const bytes = Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, 'utf8')
          const fileName = `failure-step-${stepNumber}-trace.json`
          const stored = stageAsset(fileName, bytes)
          evidence.traces.push({
            step: stepNumber,
            kind: 'cpu-history',
            path: stored.path,
            ref: stored.ref,
            bytes: stored.bytes,
            sha256: stored.sha256,
            count: trace.count
          })
        } catch (error) {
          handleEvidenceError('CPU history trace (chis) unavailable', error)
        }
      } else {
        warnings.push(
          `CPU history trace (chis) unavailable at step ${stepNumber}: the VICE text monitor is unavailable.`
        )
      }
    }
    for (const range of memoryRanges.ranges) {
      if (evidenceBudgetExhausted) break
      if (evidence.memoryDumps.length >= 64) {
        warnings.push('Failure memory dump count is capped at 64 files.')
        break
      }
      try {
        const length = range.end - range.address + 1
        const readRange = async (): Promise<Buffer> => {
          if (range.selector === undefined || Object.keys(range.selector).length === 0) {
            return backend!.readMemory(range.address, range.end)
          }
          return await readSpaceBytes(
            range.address,
            length,
            range.selector,
            `reading failure memory dump ${range.address.toString(16)}-${range.end.toString(16)}`
          )
        }
        const bytes = await boundedEvidence(graceMs * 2, readRange)
        if (bytes.length !== length) {
          throw new Error(`memory read returned ${bytes.length} bytes for ${length} requested`)
        }
        const fileName = `step-${stepNumber}-${range.address.toString(16).padStart(4, '0')}-${range.end.toString(16).padStart(4, '0')}.bin`
        const stored = stageAsset(fileName, bytes)
        evidence.memoryDumps.push({
          step: stepNumber,
          ...(range.label !== undefined ? { label: range.label } : {}),
          address: range.address,
          end: range.end,
          length: bytes.length,
          bytes: stored.bytes,
          path: stored.path,
          ref: stored.ref,
          sha256: stored.sha256
        })
      } catch (error) {
        if (error instanceof GameplayEvidenceBudgetError) {
          evidenceBudgetExhausted = true
        } else {
          warnings.push(
            `Failure memory dump unavailable for $${range.address.toString(16).padStart(4, '0')}-$${range.end.toString(16).padStart(4, '0')}: ${sentence(errorMessage(error))}`
          )
        }
      }
    }
    if (!evidenceBudgetExhausted && evidence.snapshot === undefined) {
      const fileName = `failure-step-${stepNumber}.vsf`
      const temporary = join(deps.store.root, artifactTempName('tmp', '.vsf'))
      try {
        if (!isWithin(deps.store.root, temporary)) {
          throw new Error('failure snapshot temporary path escapes the artifact store')
        }
        await boundedEvidence(graceMs * 2, () => backend!.dumpSnapshot(temporary))
        const info = await lstatIfExists(temporary)
        if (!info || info.isSymbolicLink() || !info.isFile() || info.size === 0) {
          throw new Error('VICE did not write a non-empty failure snapshot')
        }
        try {
          await chmod(temporary, FILE_MODE)
        } catch (error) {
          if (process.platform !== 'win32') throw error
        }
        const bytes = await readFile(temporary)
        if (bytes.length === 0 || bytes.length !== info.size) {
          throw new Error('VICE wrote an incomplete failure snapshot')
        }
        await rm(temporary, { force: true }).catch(() => undefined)
        const stored = stageAsset(fileName, bytes)
        evidence.snapshot = {
          step: stepNumber,
          path: stored.path,
          ref: stored.ref,
          bytes: stored.bytes,
          sha256: stored.sha256
        }
      } catch (error) {
        await rm(temporary, { force: true }).catch(() => undefined)
        if (error instanceof GameplayEvidenceBudgetError) {
          evidenceBudgetExhausted = true
        } else {
          warnings.push(
            `Failure snapshot unavailable at step ${stepNumber}: ${sentence(errorMessage(error))}`
          )
        }
      }
    }
    if (evidenceWallExpired) {
      warnings.push(
        `Failure evidence capture for step ${stepNumber} stopped at the wall-clock deadline; remaining evidence was skipped.`
      )
      if (!lifecycleFailure && evidenceStartedBeforeWallDeadline) {
        lifecycleStatus = 'timeout'
        fatalAbort = true
        stoppedLoop = true
        if (lifecycleGraceDeadline === undefined) {
          lifecycleGraceDeadline = Date.now() + cleanupGraceMs
        }
        const timeoutFailure = buildFailure(
          stepNumber,
          stepIndex,
          failure.op,
          wallMessage(`capturing failure evidence for step ${stepNumber}`),
          undefined,
          undefined,
          undefined,
          false,
          {
            kind: 'timeout',
            ...(failure.phase !== undefined ? { phase: failure.phase } : {}),
            ...(failure.sourcePointer !== undefined
              ? { sourcePointer: failure.sourcePointer }
              : {}),
            ...(failure.callPointers !== undefined ? { callPointers: failure.callPointers } : {})
          }
        )
        failures.push(timeoutFailure)
        stepsFailed += 1
        outputFailureForLifecycle = timeoutFailure
      }
    } else if (evidenceBudgetExhausted) {
      warnings.push(
        `Failure evidence capture for step ${stepNumber} was bounded by the cleanup grace; remaining evidence was skipped.`
      )
    }
    void stepIndex
  }

  const sampleSid = async (measure: ActiveMeasure): Promise<void> => {
    if (measure.kind !== 'sid' || !measure.available || backend === undefined) return
    try {
      const bytes = await runBounded(
        () => backend!.readIoMemory(0xd400, 0xd418),
        `sampling SID registers for measure "${measure.name}"`
      )
      const slice = Buffer.from(bytes.subarray(0, 25))
      const active = (slice[0x04]! & 1) + (slice[0x0b]! & 1) + (slice[0x12]! & 1)
      measure.samples = (measure.samples ?? 0) + 1
      if (measure.previousSid !== undefined && !slice.equals(measure.previousSid)) {
        measure.changedSamples = (measure.changedSamples ?? 0) + 1
      }
      measure.previousSid = slice
      if (active > (measure.maxActiveVoices ?? 0)) measure.maxActiveVoices = active
    } catch (error) {
      if (error instanceof GameplayAbortError) throw error
      measure.available = false
      measure.reason = sentence(errorMessage(error))
      warnings.push(
        `SID measure "${measure.name}" is unavailable: ${sentence(errorMessage(error))}`
      )
    }
  }

  const waitFrameProgress = (before: TimingSnapshot, after: TimingSnapshot): number => {
    const frameDelta = Math.max(0, after.frame - before.frame)
    const cyclesPerLine = after.cyclesPerLine ?? before.cyclesPerLine ?? profile.cyclesPerLine ?? 0
    const linesPerFrame = after.linesPerFrame ?? before.linesPerFrame ?? profile.linesPerFrame ?? 0
    if (cyclesPerLine <= 0 || linesPerFrame <= 0) return frameDelta
    const cyclesDelta = Math.max(0, after.cycles - before.cycles)
    if (cyclesDelta <= 0) return frameDelta
    const boundaryLine = before.frameBoundaryLine ?? after.frameBoundaryLine ?? 250
    const offsetLines =
      (((before.rasterLine - boundaryLine) % linesPerFrame) + linesPerFrame) % linesPerFrame
    const offsetCycles = offsetLines * cyclesPerLine + Math.max(0, before.rasterCycle ?? 0)
    const crossings = Math.floor((offsetCycles + cyclesDelta) / (cyclesPerLine * linesPerFrame))
    return Math.max(frameDelta, crossings)
  }

  const advanceBy = async (count: number, stepIndex: number, op: string): Promise<void> => {
    if (framesAdvanced + count > request.maxFrames) {
      throw new GameplayAbortError(
        `Gameplay test maxFrames ${request.maxFrames} exceeded at step ${stepIndex + 1} (${op}); ` +
          `${framesAdvanced} frames already advanced and ${count} more were requested; increase maxFrames (up to ${MAX_FRAMES}) or shorten the scenario.`,
        'maxFrames'
      )
    }
    if (backend === undefined) throw new Error('Gameplay backend is not ready.')
    if (needsAlign) {
      await runBounded(
        () => backend!.align(Math.max(1, deadline - Date.now())),
        `aligning after a snapshot restore at step ${stepIndex + 1}`
      )
      needsAlign = false
    }
    const sidActive = activeMeasure?.kind === 'sid' && activeMeasure.available === true
    let remaining = count
    while (remaining > 0) {
      const chunk = sidActive ? 1 : Math.min(remaining, MAX_FRAME_ADVANCE_CHUNK)
      if (deadline - Date.now() <= 0) {
        throw new GameplayAbortError(
          wallMessage(`advancing ${count} frames at step ${stepIndex + 1} (${op})`),
          'timeout'
        )
      }
      const beforeChunk = await runBounded(
        () => backend!.timing(),
        `reading timing before advancing ${chunk} frames at step ${stepIndex + 1} (${op})`
      )
      const left = deadline - Date.now()
      if (left <= 0) {
        throw new GameplayAbortError(
          wallMessage(`advancing ${count} frames at step ${stepIndex + 1} (${op})`),
          'timeout'
        )
      }
      let result: { framesAdvanced: number; to: TimingSnapshot }
      try {
        result = await runBounded(
          () => backend!.advanceFrames(chunk, Math.max(1, left)),
          `advancing ${chunk} frames at step ${stepIndex + 1} (${op})`
        )
      } catch (error) {
        let progressed: number
        try {
          const graceMs = Math.max(1, Math.min(2000, cleanupGraceMs))
          const afterChunk = await withTimeout(graceMs, () => backend!.timing())
          progressed = Math.min(chunk, waitFrameProgress(beforeChunk, afterChunk))
        } catch {
          progressed = 0
        }
        framesAdvanced += progressed
        throw error
      }
      if (result.framesAdvanced !== chunk) {
        framesAdvanced += Math.max(0, Math.min(chunk, result.framesAdvanced))
        throw new Error(
          `Gameplay test advanced ${result.framesAdvanced} of ${chunk} frames at step ${stepIndex + 1} (${op}); remove other breakpoints or watchpoints and retry.`
        )
      }
      framesAdvanced += chunk
      remaining -= chunk
      if (activeMeasure?.kind === 'sid') await sampleSid(activeMeasure)
    }
  }

  let localStateGeneration = 0
  const currentGeneration = (): number =>
    backend?.sessionGeneration !== undefined ? backend.sessionGeneration() : localStateGeneration

  const recordRetries = (
    stepIndex: number,
    op: string,
    retries: ReadonlyArray<{ attempt: number; reason: string }>
  ): void => {
    if (retries.length === 0) return
    retryCount += retries.length
    for (const retry of retries) {
      warnings.push(
        `Scenario step ${stepIndex + 1} (${op}) retried condition attempt ${retry.attempt}: ${retry.reason}.`
      )
    }
  }

  const waitTimeoutMs = (timeoutFrames: number): number => {
    const hz = profile.refreshHz ?? 50
    const wallLeft = Math.max(1, deadline - Date.now())
    return Math.max(1, Math.min(wallLeft, Math.max(1, Math.ceil((timeoutFrames * 1000) / hz))))
  }

  const readSpaceBytes = async (
    address: number,
    length: number,
    selector: MemorySpaceSelector,
    detail: string
  ): Promise<Buffer> => {
    if (backend === undefined) throw new Error('Gameplay backend is not ready.')
    return await runBounded(async () => {
      if (backend!.readMemorySpace !== undefined) {
        return backend!.readMemorySpace(address, length, selector)
      }
      if (selector.bank !== undefined) {
        throw new Error('This gameplay backend does not expose named VICE memory banks.')
      }
      if (selector.io === true) {
        return backend!.readIoMemory(address, address + length - 1)
      }
      if (selector.colorRam === true) {
        throw new Error(
          'This gameplay backend does not expose color RAM memory space reads; read the low nibble from a backend with readMemorySpace support instead.'
        )
      }
      return backend!.readMemory(address, address + length - 1)
    }, detail)
  }

  const readWaitMemory = async (
    address: number,
    size: 1 | 2,
    condition: Extract<WaitCondition, { type: 'memory' }>
  ): Promise<number> => {
    const selector: MemorySpaceSelector = {
      ...(condition.bank !== undefined ? { bank: condition.bank } : {}),
      ...(condition.io === true ? { io: true } : {}),
      ...(condition.colorRam === true ? { colorRam: true } : {})
    }
    const bytes = await readSpaceBytes(
      address,
      size,
      selector,
      `reading memory for condition at $${address.toString(16)}`
    )
    if (bytes.length < size) {
      throw new Error(`Memory read returned ${bytes.length} byte(s) for a ${size}-byte condition.`)
    }
    return size === 1 ? (bytes[0] as number) : (bytes[0] as number) + (bytes[1] as number) * 256
  }

  const readWaitMemoryHash = async (
    condition: Extract<WaitCondition, { type: 'memoryHash' }>
  ): Promise<string> => {
    const selector: MemorySpaceSelector = {
      ...(condition.bank !== undefined ? { bank: condition.bank } : {}),
      ...(condition.io === true ? { io: true } : {}),
      ...(condition.colorRam === true ? { colorRam: true } : {})
    }
    const bytes = await readSpaceBytes(
      condition.address,
      condition.length,
      selector,
      `hashing memory for condition at $${condition.address.toString(16)}`
    )
    return computeChecksum(bytes, condition.algorithm ?? 'fnv1a32')
  }

  const buildWaitRequest = (
    conditions: readonly WaitCondition[],
    mode: 'all' | 'any',
    timeoutFrames: number,
    minFrames: number,
    multi: boolean
  ): NormalizedWaitRequest => {
    const retry = request.retry ?? { maxAttempts: 3, falseStopRetries: 2 }
    const input = {
      ...(multi ? { conditions: [...conditions], mode } : { condition: conditions[0] }),
      timeoutMs: waitTimeoutMs(timeoutFrames),
      minFrames,
      retry,
      ...(timeoutFrames > 0 ? { maxFrames: timeoutFrames } : {})
    }
    return validateWaitRequest(input)
  }

  const createScenarioWaitHost = (
    stepIndex: number,
    conditions: readonly WaitCondition[],
    mode: 'all' | 'any',
    timeoutFrames: number,
    op: string,
    multi: boolean
  ): { host: WaitHost; framesCounter: { frames: number } } => {
    const framesCounter = { frames: 0 }
    void conditions
    void mode
    void multi
    void timeoutFrames
    const registerCache = new Map<string, Promise<ViceRegisterMap>>()
    const memoryCache = new Map<string, Promise<number>>()
    const hashCache = new Map<string, Promise<string>>()
    const positionCache = { value: undefined as Promise<TimingSnapshot> | undefined }
    const clearCache = (): void => {
      registerCache.clear()
      memoryCache.clear()
      hashCache.clear()
      positionCache.value = undefined
    }
    const cached = <T>(
      map: Map<string, Promise<T>>,
      key: string,
      load: () => Promise<T>
    ): Promise<T> => {
      const existing = map.get(key)
      if (existing !== undefined) return existing
      const promise = load()
      map.set(key, promise)
      promise.catch(() => {
        if (map.get(key) === promise) map.delete(key)
      })
      return promise
    }
    const readPosition = (): Promise<TimingSnapshot> => {
      if (positionCache.value === undefined) {
        positionCache.value = runBounded(
          () => backend!.timing(),
          `reading timing for condition at step ${stepIndex + 1}`
        )
        positionCache.value.catch(() => {
          positionCache.value = undefined
        })
      }
      return positionCache.value
    }
    const host: WaitHost = {
      sessionGeneration: currentGeneration,
      state: () => 'stopped',
      readRegisters: async () =>
        cached(registerCache, 'registers', () =>
          runBounded(
            () => backend!.registers(),
            `reading registers for condition at step ${stepIndex + 1}`
          )
        ),
      readMemory: async (address, size, condition) => {
        const selector: MemorySpaceSelector = {
          ...(condition.bank !== undefined ? { bank: condition.bank } : {}),
          ...(condition.io === true ? { io: true } : {}),
          ...(condition.colorRam === true ? { colorRam: true } : {})
        }
        const key = `${address}:${size}:${condition.bank ?? ''}:${condition.io === true}:${condition.colorRam === true}`
        return await cached(memoryCache, key, async () => {
          const bytes = await readSpaceBytes(
            address,
            size,
            selector,
            `reading memory for condition at $${address.toString(16)}`
          )
          if (bytes.length < size) {
            throw new Error(
              `Memory read returned ${bytes.length} byte(s) for a ${size}-byte condition.`
            )
          }
          return size === 1
            ? (bytes[0] as number)
            : (bytes[0] as number) + (bytes[1] as number) * 256
        })
      },
      readMemoryHash: async (condition) => {
        const selector: MemorySpaceSelector = {
          ...(condition.bank !== undefined ? { bank: condition.bank } : {}),
          ...(condition.io === true ? { io: true } : {}),
          ...(condition.colorRam === true ? { colorRam: true } : {})
        }
        const key = `${condition.address}:${condition.length}:${condition.algorithm ?? 'fnv1a32'}:${condition.bank ?? ''}:${condition.io === true}:${condition.colorRam === true}`
        return await cached(hashCache, key, async () => {
          const bytes = await readSpaceBytes(
            condition.address,
            condition.length,
            selector,
            `hashing memory for condition at $${condition.address.toString(16)}`
          )
          return computeChecksum(bytes, condition.algorithm ?? 'fnv1a32')
        })
      },
      readFrame: async () => (await readPosition()).frame,
      readPosition,
      readRaster: async () => {
        const timing = await readPosition()
        return { line: timing.rasterLine, cycle: timing.rasterCycle }
      },
      armStop: async () => {
        throw new Error('Frame-poll gameplay waits do not arm VICE checkpoints.')
      },
      deleteStop: async () => undefined,
      resume: async () => undefined,
      halt: async () => undefined,
      advanceFrame: async (waitSignal, waitDeadline) => {
        if (waitSignal.aborted)
          throw new GameplayAbortError(
            abortMessage(`waiting at step ${stepIndex + 1}`),
            'cancelled'
          )
        if (waitDeadline.expired()) throw new GameplayWaitTimeoutSignal()
        await advanceBy(1, stepIndex, op)
        framesCounter.frames += 1
        clearCache()
      },
      waitForStop: async () => ({ kind: 'timeout', pc: 0, registers: {} }),
      now: () => Date.now()
    }
    return { host, framesCounter }
  }

  const executeScenarioWait = async (
    conditions: readonly WaitCondition[],
    mode: 'all' | 'any',
    timeoutFrames: number,
    minFrames: number,
    stepIndex: number,
    op: string,
    label: string,
    multi: boolean,
    conditionMeta?: Array<{ index: number; edge: string }>
  ): Promise<{ met: boolean; timedOut: boolean; result?: WaitExecutionResult }> => {
    if (backend === undefined) throw new Error('Gameplay backend is not ready.')
    void conditionMeta
    const remainingMax = request.maxFrames - framesAdvanced
    if (remainingMax <= 0) {
      throw new GameplayAbortError(
        `Gameplay test maxFrames ${request.maxFrames} exceeded at step ${stepIndex + 1} (${op}) while waiting for ${label}; increase maxFrames (up to ${MAX_FRAMES}) or shorten the scenario.`,
        'maxFrames'
      )
    }
    const wallLeft = deadline - Date.now()
    if (wallLeft <= 0) {
      throw new GameplayAbortError(
        wallMessage(`waiting for ${label} at step ${stepIndex + 1} (${op})`),
        'timeout'
      )
    }
    const retryPolicy = request.retry ?? { maxAttempts: 3, falseStopRetries: 2 }
    const frameTimeoutMs = Math.max(
      1,
      Math.ceil((timeoutFrames * 1000) / (profile.refreshHz ?? 50))
    )
    const boundedByWall = deadline - Date.now() <= frameTimeoutMs
    const assertWaitLifecycle = (): void => {
      if (signal.aborted) {
        throw new GameplayAbortError(
          abortMessage(`waiting at step ${stepIndex + 1} (${op})`),
          'cancelled'
        )
      }
    }
    const assertWaitTimeout = (timedOut: boolean): void => {
      if (timedOut && boundedByWall) {
        throw new GameplayAbortError(
          wallMessage(`waiting for ${label} at step ${stepIndex + 1} (${op})`),
          'timeout'
        )
      }
    }
    const activeWindowFramePoll = backend.isActiveBudgetWindowActive?.() === true
    if (
      activeWindowFramePoll &&
      conditions.some((condition) => condition.type === 'raster' || condition.type === 'expression')
    ) {
      throw new GameplayScenarioFailureError(
        'validation',
        `Wait conditions inside an active budget measure only support memory, register, frame and memoryHash conditions; ${label} at step ${stepIndex + 1} (${op}) cannot arm checkpoints while the active window owns them.`
      )
    }
    const onlyPrimitive =
      conditions.length === 1 &&
      (conditions[0]!.type === 'raster' || conditions[0]!.type === 'expression')
    if (!activeWindowFramePoll && onlyPrimitive && backend.waitScenarioConditions === undefined) {
      const condition = conditions[0] as Extract<
        GameplayWaitCondition,
        { type: 'raster' | 'expression' }
      >
      const waitStartFrames = framesAdvanced
      let attempt = 0
      const retries: Array<{
        attempt: number
        reason: 'transport-transient' | 'session-generation-changed'
      }> = []
      for (;;) {
        attempt += 1
        const attemptGeneration = currentGeneration()
        const frameGate = Math.max(0, minFrames - (framesAdvanced - waitStartFrames))
        if (frameGate > 0) {
          await advanceBy(frameGate, stepIndex, op)
        }
        const before = await runBounded(
          () => backend!.timing(),
          `reading timing before waiting for ${describeCondition(condition)}`
        )
        let result: WaitForConditionResult
        try {
          result = await runBounded(
            () => backend!.waitCondition(condition, waitTimeoutMs(timeoutFrames)),
            `waiting for ${describeCondition(condition)} at step ${stepIndex + 1} (${op})`
          )
        } catch (error) {
          if (error instanceof GameplayAbortError) throw error
          if (signal.aborted) {
            throw new GameplayAbortError(
              abortMessage(`waiting at step ${stepIndex + 1} (${op})`),
              'cancelled'
            )
          }
          if (deadline - Date.now() <= 0) {
            throw new GameplayAbortError(
              wallMessage(
                `waiting for ${describeCondition(condition)} at step ${stepIndex + 1} (${op})`
              ),
              'timeout'
            )
          }
          if (/foreign checkpoint/i.test(errorMessage(error))) {
            throw new GameplayAbortError(sentence(errorMessage(error)), 'backend')
          }
          const transient =
            /disconnect|busy|text monitor.*timed out|text monitor.*reset|text monitor.*closed|text command|protocol error|socket|connection|EPIPE|ECONNRESET|ECONNREFUSED|not connected|stopwatch|position/i.test(
              errorMessage(error)
            )
          if (!transient) throw error
          if (attempt >= retryPolicy.maxAttempts) {
            recordRetries(stepIndex, op, retries)
            throw error
          }
          retries.push({ attempt, reason: 'transport-transient' })
          continue
        }
        const advanced = waitFrameProgress(before, result.position)
        framesAdvanced += advanced
        if (currentGeneration() !== attemptGeneration) {
          retries.push({ attempt, reason: 'session-generation-changed' })
          if (attempt < retryPolicy.maxAttempts) continue
          recordRetries(stepIndex, op, retries)
          throw new Error(
            `Gameplay scenario wait at step ${stepIndex + 1} (${op}) stayed stale after ${attempt} attempts because the session generation changed.`
          )
        }
        if (result.breakpoint !== undefined) {
          throw new GameplayAbortError(
            `Gameplay test stopped on a foreign checkpoint at PC $${result.breakpoint.pc.toString(16).padStart(4, '0')}; remove other breakpoints and watchpoints before retrying.`,
            'backend'
          )
        }
        if (framesAdvanced > request.maxFrames) {
          throw new GameplayAbortError(
            `Gameplay test maxFrames ${request.maxFrames} exceeded at step ${stepIndex + 1} (${op}) while waiting for ${describeCondition(condition)}; ${framesAdvanced} frames have been advanced; increase maxFrames (up to ${MAX_FRAMES}) or shorten the scenario.`,
            'maxFrames'
          )
        }
        recordRetries(stepIndex, op, retries)
        assertWaitLifecycle()
        assertWaitTimeout(result.timedOut)
        if (result.conditionMet) return { met: true, timedOut: false }
        if (result.timedOut && remainingMax < timeoutFrames) {
          throw new GameplayAbortError(
            `Gameplay test maxFrames ${request.maxFrames} exceeded at step ${stepIndex + 1} (${op}) while waiting for ${describeCondition(condition)}; increase maxFrames (up to ${MAX_FRAMES}) or shorten the scenario.`,
            'maxFrames'
          )
        }
        return { met: false, timedOut: result.timedOut }
      }
    }
    if (!activeWindowFramePoll && backend.waitScenarioConditions !== undefined) {
      let attempt = 0
      const retries: Array<{
        attempt: number
        reason: 'transport-transient' | 'session-generation-changed'
      }> = []
      for (;;) {
        attempt += 1
        const waitRequest = buildWaitRequest(conditions, mode, timeoutFrames, minFrames, multi)
        const before = await runBounded(
          () => backend!.timing(),
          `reading timing before waiting for ${label}`
        )
        let result: WaitExecutionResult
        try {
          result = await runBounded(
            () => backend!.waitScenarioConditions!(waitRequest),
            `waiting for ${label} at step ${stepIndex + 1} (${op})`
          )
        } catch (error) {
          if (error instanceof GameplayAbortError) throw error
          if (signal.aborted) {
            throw new GameplayAbortError(
              abortMessage(`waiting for ${label} at step ${stepIndex + 1} (${op})`),
              'cancelled'
            )
          }
          if (deadline - Date.now() <= 0) {
            throw new GameplayAbortError(
              wallMessage(`waiting for ${label} at step ${stepIndex + 1} (${op})`),
              'timeout'
            )
          }
          if (/foreign checkpoint/i.test(errorMessage(error))) {
            throw new GameplayAbortError(sentence(errorMessage(error)), 'backend')
          }
          if (/Wait exceeded maxFrames/i.test(errorMessage(error))) {
            result = {
              conditionMet: false,
              timedOut: true,
              elapsedMs: 0,
              position: await runBounded(
                () => backend!.timing(),
                'reading timing after wait timeout'
              ),
              cycles: 0,
              pc: 0,
              conditions: [],
              matchedIndex: null,
              granularity: 'frame-poll',
              framesAdvanced: timeoutFrames,
              attempts: attempt,
              retries: [...retries],
              minFrameSatisfied: false,
              sessionGeneration: currentGeneration()
            }
          } else {
            throw error
          }
        }
        const staleGeneration = result.sessionGeneration !== currentGeneration()
        if (staleGeneration && attempt < retryPolicy.maxAttempts) {
          retries.push({ attempt, reason: 'session-generation-changed' })
          continue
        }
        if (staleGeneration) {
          result = { ...result, conditionMet: false, timedOut: false }
        }
        const advanced = waitFrameProgress(before, result.position)
        framesAdvanced += advanced
        if (result.breakpoint !== undefined) {
          throw new GameplayAbortError(
            `Gameplay test stopped on a foreign checkpoint at PC $${result.breakpoint.pc.toString(16).padStart(4, '0')}; remove other breakpoints and watchpoints before retrying.`,
            'backend'
          )
        }
        if (framesAdvanced > request.maxFrames) {
          throw new GameplayAbortError(
            `Gameplay test maxFrames ${request.maxFrames} exceeded at step ${stepIndex + 1} (${op}) while waiting for ${label}; ${framesAdvanced} frames have been advanced; increase maxFrames (up to ${MAX_FRAMES}) or shorten the scenario.`,
            'maxFrames'
          )
        }
        recordRetries(stepIndex, op, retries)
        recordRetries(stepIndex, op, result.retries)
        assertWaitLifecycle()
        assertWaitTimeout(result.timedOut)
        if (result.conditionMet) return { met: true, timedOut: false, result }
        if (result.timedOut) {
          if (remainingMax < timeoutFrames) {
            throw new GameplayAbortError(
              `Gameplay test maxFrames ${request.maxFrames} exceeded at step ${stepIndex + 1} (${op}) while waiting for ${label}; increase maxFrames (up to ${MAX_FRAMES}) or shorten the scenario.`,
              'maxFrames'
            )
          }
          return { met: false, timedOut: true, result }
        }
        return { met: false, timedOut: false, result }
      }
    }
    const { host } = createScenarioWaitHost(stepIndex, conditions, mode, timeoutFrames, op, multi)
    const waitRequest = buildWaitRequest(conditions, mode, timeoutFrames, minFrames, multi)
    const framePollRequest: NormalizedWaitRequest = {
      ...waitRequest,
      granularity: 'frame-poll'
    }
    let result: WaitExecutionResult
    try {
      result = await executeWait(framePollRequest, { ...host, signal }, signal)
    } catch (error) {
      if (signal.aborted) {
        throw new GameplayAbortError(
          abortMessage(`waiting at step ${stepIndex + 1} (${op})`),
          'cancelled'
        )
      }
      if (error instanceof GameplayWaitTimeoutSignal) {
        result = {
          conditionMet: false,
          timedOut: true,
          elapsedMs: 0,
          position: await runBounded(() => backend!.timing(), 'reading timing after wait timeout'),
          cycles: 0,
          pc: 0,
          conditions: [],
          matchedIndex: null,
          granularity: 'frame-poll',
          framesAdvanced: 0,
          attempts: 1,
          retries: [],
          minFrameSatisfied: false,
          sessionGeneration: currentGeneration()
        }
      } else if (error instanceof Error && /Wait exceeded maxFrames/i.test(errorMessage(error))) {
        result = {
          conditionMet: false,
          timedOut: true,
          elapsedMs: 0,
          position: await runBounded(() => backend!.timing(), 'reading timing after wait timeout'),
          cycles: 0,
          pc: 0,
          conditions: [],
          matchedIndex: null,
          granularity: 'frame-poll',
          framesAdvanced: timeoutFrames,
          attempts: 1,
          retries: [],
          minFrameSatisfied: false,
          sessionGeneration: currentGeneration()
        }
      } else if (error instanceof GameplayAbortError) {
        throw error
      } else if (error instanceof Error && /run was cancelled/i.test(errorMessage(error))) {
        throw new GameplayAbortError(abortMessage(`waiting at step ${stepIndex + 1}`), 'cancelled')
      } else if (error instanceof Error && /wall deadline/i.test(errorMessage(error))) {
        throw new GameplayAbortError(wallMessage(`waiting at step ${stepIndex + 1}`), 'timeout')
      } else if (/foreign checkpoint/i.test(errorMessage(error))) {
        throw new GameplayAbortError(sentence(errorMessage(error)), 'backend')
      } else {
        throw error
      }
    }
    if (deadline - Date.now() <= 0) {
      throw new GameplayAbortError(wallMessage(`waiting at step ${stepIndex + 1}`), 'timeout')
    }
    assertWaitLifecycle()
    assertWaitTimeout(result.timedOut)
    recordRetries(stepIndex, op, result.retries)
    if (result.conditionMet && framesAdvanced > request.maxFrames) {
      throw new GameplayAbortError(
        `Gameplay test maxFrames ${request.maxFrames} exceeded at step ${stepIndex + 1} (${op}) while waiting for ${label}; increase maxFrames (up to ${MAX_FRAMES}) or shorten the scenario.`,
        'maxFrames'
      )
    }
    if (result.breakpoint !== undefined) {
      throw new GameplayAbortError(
        `Gameplay test stopped on a foreign checkpoint at PC $${result.breakpoint.pc.toString(16).padStart(4, '0')}; remove other breakpoints and watchpoints before retrying.`,
        'backend'
      )
    }
    if (result.timedOut && framesAdvanced >= request.maxFrames && remainingMax <= timeoutFrames) {
      throw new GameplayAbortError(
        `Gameplay test maxFrames ${request.maxFrames} exceeded at step ${stepIndex + 1} (${op}) while waiting for ${label}; increase maxFrames (up to ${MAX_FRAMES}) or shorten the scenario.`,
        'maxFrames'
      )
    }
    return { met: result.conditionMet, timedOut: result.timedOut, result }
  }

  const evaluateAssertion = async (
    assertion: GameplayAssertion,
    stepIndex: number
  ): Promise<
    | { status: 'passed' }
    | {
        status: 'failed'
        message?: string
        expected?: unknown
        actual?: unknown
        details?: Record<string, unknown>
      }
  > => {
    if (backend === undefined) throw new Error('Gameplay backend is not ready.')
    if (assertion.kind === 'memory') {
      const memory: MemoryAssertion = {
        address: assertion.address,
        expected: assertion.expected,
        ...(assertion.mask !== undefined ? { mask: assertion.mask } : {}),
        ...(assertion.compare !== undefined ? { compare: assertion.compare } : {})
      }
      const results = await evaluateAssertions([memory], async (start, end) =>
        runBounded(
          () => backend!.readMemory(start, end),
          `reading memory for assertion at $${start.toString(16)}`
        )
      )
      const result = results[0]
      if (result === undefined) throw new Error('Memory assertion produced no result.')
      if (result.pass) return { status: 'passed' }
      const address = `$${assertion.address.toString(16).padStart(4, '0')}`
      return {
        status: 'failed',
        message: `Assertion failed at step ${stepIndex + 1}: memory at ${address} expected ${result.expected} got ${result.actual}${result.offset !== undefined ? ` at byte offset ${result.offset}` : ''}.`,
        expected: result.expected,
        actual: result.actual,
        details: {
          kind: 'memory',
          address: assertion.address,
          expected: assertion.expected,
          ...(assertion.mask !== undefined ? { mask: assertion.mask } : {}),
          ...(result.offset !== undefined ? { offset: result.offset } : {})
        }
      }
    }
    if (assertion.kind === 'register') {
      const registers = normaliseRegisters(
        await runBounded(() => backend!.registers(), 'reading registers for assertion')
      )
      const map: Record<GameplayRegisterAssertion['register'], number> = {
        A: registers.a,
        X: registers.x,
        Y: registers.y,
        SP: registers.sp,
        PC: registers.pc,
        FL: registers.flags
      }
      const actual = map[assertion.register]
      const pass =
        assertion.compare === 'eq' ? actual === assertion.value : actual !== assertion.value
      if (pass) return { status: 'passed' }
      return {
        status: 'failed',
        message: `Assertion failed at step ${stepIndex + 1}: register ${assertion.register} expected ${assertion.compare === 'eq' ? '' : 'not '}$${assertion.value.toString(16).padStart(2, '0')} got $${actual.toString(16).padStart(2, '0')}.`,
        expected: `${assertion.compare === 'eq' ? '' : 'not '}$${assertion.value.toString(16).padStart(2, '0')}`,
        actual: `$${actual.toString(16).padStart(2, '0')}`,
        details: {
          kind: 'register',
          register: assertion.register,
          compare: assertion.compare,
          value: assertion.value
        }
      }
    }
    if (assertion.kind === 'screenText') {
      const text = await runBounded(() => backend!.screenText(), 'reading screen text')
      const containsPass =
        assertion.contains === undefined ? true : text.includes(assertion.contains)
      let regexPass = true
      if (assertion.regex !== undefined) {
        regexPass = validateSafeRegex(assertion.regex).test(text)
      }
      if (containsPass && regexPass) return { status: 'passed' }
      const expected = [
        ...(assertion.contains !== undefined
          ? [`contains ${JSON.stringify(assertion.contains)}`]
          : []),
        ...(assertion.regex !== undefined ? [`regex /${assertion.regex}/`] : [])
      ].join(' and ')
      return {
        status: 'failed',
        message: `Assertion failed at step ${stepIndex + 1}: screen text did not match ${expected} (screen: ${JSON.stringify(excerpt(text))}).`,
        expected,
        actual: excerpt(text),
        details: {
          kind: 'screenText',
          ...(assertion.contains !== undefined ? { contains: assertion.contains } : {}),
          ...(assertion.regex !== undefined ? { regex: assertion.regex } : {})
        }
      }
    }
    if (assertion.kind === 'memoryHash') {
      const selector: MemorySpaceSelector = {
        ...(assertion.bank !== undefined ? { bank: assertion.bank } : {}),
        ...(assertion.io === true ? { io: true } : {}),
        ...(assertion.colorRam === true ? { colorRam: true } : {})
      }
      const bytes = await readSpaceBytes(
        assertion.address,
        assertion.length,
        selector,
        `reading memory hash range $${assertion.address.toString(16)} at step ${stepIndex + 1}`
      )
      if (bytes.length < assertion.length) {
        throw new Error(
          `Memory hash read returned ${bytes.length} bytes for ${assertion.length} requested at $${assertion.address.toString(16)}.`
        )
      }
      const actualDigest = computeChecksum(bytes, assertion.algorithm)
      const details = memoryHashFailureDetails(assertion, actualDigest)
      if (details.pass) return { status: 'passed' }
      const failureDetails: Record<string, unknown> = {
        ...details,
        pass: false
      }
      return {
        status: 'failed',
        message: `Assertion failed at step ${stepIndex + 1}: ${details.message}`,
        expected: details.expected,
        actual: details.actual,
        details: failureDetails
      }
    }
    if (assertion.kind === 'pixel') {
      const shot = await runBounded(
        () => backend!.captureScreenshot(),
        'capturing screenshot for pixel assertion'
      )
      let png: PNG
      try {
        png = PNG.sync.read(shot.png)
      } catch (error) {
        throw new Error(
          `Pixel assertion screenshot is not a valid PNG: ${sentence(errorMessage(error))}`,
          {
            cause: error
          }
        )
      }
      if (assertion.x >= png.width || assertion.y >= png.height) {
        throw new Error(
          `Pixel assertion (${assertion.x}, ${assertion.y}) is outside the ${png.width}x${png.height} screenshot.`
        )
      }
      const offset = (assertion.y * png.width + assertion.x) * 4
      const actualRgb = [
        png.data[offset] ?? 0,
        png.data[offset + 1] ?? 0,
        png.data[offset + 2] ?? 0
      ] as const
      const expectedRgb = C64_PALETTE[assertion.color] as { r: number; g: number; b: number }
      let nearest = 0
      let nearestDistance = Number.POSITIVE_INFINITY
      for (const [index, entry] of C64_PALETTE.entries()) {
        const distance =
          (actualRgb[0] - entry.r) ** 2 +
          (actualRgb[1] - entry.g) ** 2 +
          (actualRgb[2] - entry.b) ** 2
        if (distance < nearestDistance) {
          nearestDistance = distance
          nearest = index
        }
      }
      const pass =
        (actualRgb[0] === expectedRgb.r &&
          actualRgb[1] === expectedRgb.g &&
          actualRgb[2] === expectedRgb.b) ||
        nearest === assertion.color
      if (pass) return { status: 'passed' }
      const actual = `RGB(${actualRgb[0]}, ${actualRgb[1]}, ${actualRgb[2]})`
      const expected = `RGB(${expectedRgb.r}, ${expectedRgb.g}, ${expectedRgb.b})`
      return {
        status: 'failed',
        message: `Assertion failed at step ${stepIndex + 1}: pixel (${assertion.x}, ${assertion.y}) expected palette color ${assertion.color} ${expected} got ${actual} (nearest palette color ${nearest}).`,
        expected,
        actual,
        details: {
          kind: 'pixel',
          x: assertion.x,
          y: assertion.y,
          color: assertion.color,
          nearestColor: nearest
        }
      }
    }
    const symbolIndex = new SymbolIndex(backend.labels)
    const lookup = symbolIndex.lookup(assertion.symbol, 'exact')
    const match = lookup.matches[0]
    if (match === undefined) {
      return {
        status: 'failed',
        message: `Assertion failed at step ${stepIndex + 1}: symbol "${assertion.symbol}" was not found in the build labels; fix the scenario symbol or rebuild with labels.`,
        expected: 'symbol exists',
        actual: 'missing',
        details: { kind: 'symbol', symbol: assertion.symbol }
      }
    }
    const actual = match.address
    const pass =
      assertion.compare === 'eq' ? actual === assertion.value : actual !== assertion.value
    if (pass) return { status: 'passed' }
    const expectedText = `${assertion.compare === 'eq' ? '' : 'not '}$${assertion.value.toString(16).padStart(4, '0')}`
    const actualText = `$${actual.toString(16).padStart(4, '0')}`
    return {
      status: 'failed',
      message: `Assertion failed at step ${stepIndex + 1}: symbol "${assertion.symbol}" expected ${expectedText} got ${actualText}.`,
      expected: expectedText.replace(/^not /, ''),
      actual: actualText,
      details: { kind: 'symbol', symbol: assertion.symbol, address: actual }
    }
  }

  const joystickFlags = (mask: number): Record<string, boolean> => ({
    up: (mask & 1) !== 0,
    down: (mask & 2) !== 0,
    left: (mask & 4) !== 0,
    right: (mask & 8) !== 0,
    fire: (mask & 16) !== 0
  })

  const applyInputEvent = async (
    event: import('./replayEvents').ExpandedReplayEvent,
    owner: CompiledScenarioStep,
    stepNumber: number
  ): Promise<void> => {
    if (backend === undefined) throw new Error('Gameplay backend is not ready.')
    if (event.type === 'joystick') {
      const port = event.port ?? 2
      if (event.action === 'release') {
        await runBounded(
          () => backend!.joystick({ port, action: 'release' }),
          `releasing joystick port ${port} at step ${stepNumber}`
        )
        heldJoystick.delete(port)
        return
      }
      const mask = event.mask ?? 0
      await runBounded(
        () => backend!.joystick({ port, action: 'set', ...joystickFlags(mask) }),
        `applying joystick port ${port} at step ${stepNumber}`
      )
      if (mask !== 0) heldJoystick.add(port)
      else heldJoystick.delete(port)
      return
    }
    const capability =
      deps.keyboardCapability?.(backend.machine) ?? keyboardMatrixCapability(backend.machine)
    if (!capability.supported) return
    if (typeof backend.keyboardAction !== 'function') {
      throw new Error(
        `Keyboard step ${stepNumber} failed: the selected backend reports keyboard support but exposes no keyboard action method.`
      )
    }
    const ownerAction = isRecord(owner.step) ? owner.step.action : undefined
    let action: 'down' | 'up' | 'release'
    if (event.synthetic === true || event.action === 'release') {
      action = event.synthetic !== true && ownerAction === 'up' ? 'up' : 'release'
    } else {
      action = 'down'
    }
    const keys = event.keys ?? []
    await runBounded(
      () => backend!.keyboardAction!(action, keys),
      `${action} keyboard keys at step ${stepNumber}`
    )
    if (action === 'down') {
      for (const key of keys) heldKeys.add(key)
    } else {
      for (const key of keys) heldKeys.delete(key)
    }
  }

  const compiledInputPlan = new Map<number, import('./replayEvents').ExpandedReplayEvent>()
  for (const entry of allCompiledSteps) {
    for (const event of entry.inputPlan ?? []) compiledInputPlan.set(event.expandedIndex, event)
  }
  for (const event of compiled.inputPlan ?? []) {
    compiledInputPlan.set(event.expandedIndex, event)
  }
  const globalInputEvents = [...compiledInputPlan.values()].sort(
    (left, right) => left.expandedIndex - right.expandedIndex
  )
  const inputEventOwners = new Map<number, CompiledScenarioStep>()
  for (const entry of allCompiledSteps) {
    for (const event of entry.inputPlan ?? []) {
      inputEventOwners.set(event.expandedIndex, entry)
    }
  }
  const inputScopeMembers = new Map<CompiledScenarioStep, CompiledScenarioStep[]>()
  const assignInputScope = (entries: readonly CompiledScenarioStep[]): void => {
    const list = [...entries].sort((left, right) => left.planIndex - right.planIndex)
    for (const entry of entries) inputScopeMembers.set(entry, list)
    for (const entry of entries) {
      if (entry.op !== 'until') continue
      const body = (entry.step as { body?: CompiledScenarioStep[] }).body ?? []
      assignInputScope(body)
    }
  }
  assignInputScope(compiled.steps)
  const appliedInputEventsByContext = new Map<number, Set<number>>()
  let currentInputContext = 0
  let nextInputContext = 1
  const activeAppliedInputEvents = (): Set<number> => {
    let applied = appliedInputEventsByContext.get(currentInputContext)
    if (applied === undefined) {
      applied = new Set<number>()
      appliedInputEventsByContext.set(currentInputContext, applied)
    }
    return applied
  }
  const consumeInputPlan = (entry: CompiledScenarioStep): void => {
    const applied = activeAppliedInputEvents()
    for (const event of entry.inputPlan ?? []) applied.add(event.expandedIndex)
  }
  const canApplyInputOwner = (owner: CompiledScenarioStep): boolean => {
    if (owner.op !== 'keyboard') return true
    if (backend === undefined) return false
    const capability =
      deps.keyboardCapability?.(backend.machine) ?? keyboardMatrixCapability(backend.machine)
    return capability.supported && typeof backend.keyboardAction === 'function'
  }

  const applyInputPlan = async (
    entry: CompiledScenarioStep,
    stepNumber: number,
    phase: 'start' | 'end' | 'all'
  ): Promise<void> => {
    const own = [...(entry.inputPlan ?? [])].sort(
      (left, right) => left.expandedIndex - right.expandedIndex
    )
    if (own.length === 0) return
    const hasSynthetic = own.some((event) => event.synthetic === true)
    let targetFrame: number
    let eligibleOwn: typeof own
    if (phase === 'end') {
      targetFrame = Math.max(...own.map((event) => event.frame))
      eligibleOwn = own.filter((event) => event.frame <= targetFrame)
    } else if (phase === 'start' && hasSynthetic) {
      eligibleOwn = own.filter((event) => event.synthetic !== true)
      targetFrame = Math.min(...eligibleOwn.map((event) => event.frame))
    } else {
      targetFrame = Math.min(...own.map((event) => event.frame))
      eligibleOwn = own.filter(
        (event) => event.frame <= targetFrame && (phase === 'all' || event.synthetic !== true)
      )
    }
    if (eligibleOwn.length === 0) return
    const eligibleOwnIndexes = new Set(eligibleOwn.map((event) => event.expandedIndex))
    const maxExpandedIndex = Math.max(...eligibleOwn.map((event) => event.expandedIndex))
    // The expanded plan orders same-frame events globally (frame, type, sequence).
    // Events owned by immediately following input steps may be applied early only
    // when doing so cannot fire across an intervening non-input step, and never
    // across a keyboard step that would be skipped or fail capability checks.
    const allowedFutureOwners = new Set<CompiledScenarioStep>()
    const scope = inputScopeMembers.get(entry) ?? []
    const ownPosition = scope.findIndex((member) => member === entry)
    if (ownPosition >= 0) {
      for (let position = ownPosition + 1; position < scope.length; position += 1) {
        const next = scope[position] as CompiledScenarioStep
        if (next.op !== 'joystick' && next.op !== 'keyboard') break
        if (canApplyInputOwner(next)) allowedFutureOwners.add(next)
      }
    }
    const appliedInputEvents = activeAppliedInputEvents()
    for (const event of globalInputEvents) {
      if (appliedInputEvents.has(event.expandedIndex)) continue
      if (event.frame > targetFrame || event.expandedIndex > maxExpandedIndex) continue
      const owner = inputEventOwners.get(event.expandedIndex) ?? entry
      if (owner === entry) {
        if (!eligibleOwnIndexes.has(event.expandedIndex)) continue
      } else if (owner.planIndex < entry.planIndex) {
        continue
      } else if (owner.planIndex > entry.planIndex) {
        if (!allowedFutureOwners.has(owner)) continue
      } else if (!eligibleOwnIndexes.has(event.expandedIndex)) {
        continue
      }
      appliedInputEvents.add(event.expandedIndex)
      await applyInputEvent(event, owner, stepNumber)
    }
  }

  const refreshHzFor = (): number => profile.refreshHz ?? 50
  const cyclesPerSecondFor = (): number =>
    (profile.cyclesPerLine ?? 0) * (profile.linesPerFrame ?? 0) * refreshHzFor()

  const durationMetadata = (
    frames: number,
    cycles: number
  ): { actualDurationSeconds: number; seconds: number; nominalSeconds: number } => {
    const cyclesPerSecond = cyclesPerSecondFor()
    const actual =
      cyclesPerSecond > 0 ? Math.max(0, cycles) / cyclesPerSecond : frames / refreshHzFor()
    const nominal = frames / refreshHzFor()
    return {
      actualDurationSeconds: round6(actual),
      seconds: round6(actual),
      nominalSeconds: round6(nominal)
    }
  }

  const resolveActiveMarkerResolution = (
    markerSpec: unknown,
    source: 'request' | 'project-config'
  ): FrameBudgetMarkerResolution => {
    const resolvedMarker = resolveFrameBudgetMarker(markerSpec, resolved.labels)
    const markerRecord = isRecord(markerSpec) ? markerSpec : {}
    return {
      source,
      kind: resolvedMarker.kind,
      ...(resolvedMarker.kind === 'pc' && typeof markerRecord.symbol === 'string'
        ? { symbol: markerRecord.symbol }
        : {}),
      address: resolvedMarker.address,
      ...(resolvedMarker.endAddress !== undefined ? { endAddress: resolvedMarker.endAddress } : {}),
      ...(resolvedMarker.value !== undefined ? { value: resolvedMarker.value } : {}),
      ...(resolvedMarker.mask !== undefined ? { mask: resolvedMarker.mask } : {}),
      method: resolvedMarker.method,
      checkpointCount: resolvedMarker.checkpoints.length
    }
  }

  const finishActiveBudgetMeasure = async (
    measure: ActiveMeasure,
    stepNumber: number
  ): Promise<GameplayMetricRecord> => {
    const context = measure.activeBudget as NonNullable<ActiveMeasure['activeBudget']>
    const active = context.resolved.active
    if (active === null) {
      throw new GameplayScenarioFailureError(
        'step',
        `Active budget measure "${measure.name}" has no resolved active configuration.`
      )
    }
    const frames = framesAdvanced - measure.startFrames
    if (frames < 1) {
      throw new GameplayScenarioFailureError(
        'step',
        `Active budget measure "${measure.name}" at step ${stepNumber} requires at least one frame advanced between measure and endMeasure.`
      )
    }
    const activeProfile = machineProfile(resolved.machine, backend!.videoStandard)
    if (activeProfile.cyclesPerLine === null || activeProfile.linesPerFrame === null) {
      throw new Error(
        `Gameplay test active budget measure requires C64 or C128 VIC-II raster geometry for frame stepping; machine "${resolved.machine}" is not supported.`
      )
    }
    const boundaryLine = 250
    const cyclesPerLine = activeProfile.cyclesPerLine
    const linesPerFrame = activeProfile.linesPerFrame
    const frameCycles = cyclesPerLine * linesPerFrame
    const endTiming = await runBounded(
      () => backend!.timing(),
      `reading end timing for active budget measure "${measure.name}"`
    )
    let hookEvents: Array<{
      subsystem: string
      role: 'start' | 'end'
      timestamp: { frame: number; line: number; cycle: number; cycles: number }
    }> = []
    let hookWarnings: string[] = []
    const hookDmaSamples = new Map<
      number,
      { frame: number; registers?: VicDmaRegisters; failure?: string }
    >()
    if (backend?.finishActiveBudgetWindow !== undefined) {
      const finished = await runBounded(
        () => backend!.finishActiveBudgetWindow!({ framesAdvanced: frames }),
        `finishing active budget measure "${measure.name}" at step ${stepNumber}`
      )
      hookEvents = finished.events ?? []
      hookWarnings = finished.warnings ?? []
      for (const sample of finished.dmaSamples ?? []) hookDmaSamples.set(sample.frame, sample)
    }
    const subsystemBudgets: Record<
      string,
      { metric: 'inclusive' | 'exclusive'; budgetCycles: number }
    > = {}
    for (const subsystem of active.subsystems) {
      if (subsystem.budgetCycles !== undefined) {
        subsystemBudgets[subsystem.name] = {
          metric: subsystem.budgetMetric ?? 'inclusive',
          budgetCycles: subsystem.budgetCycles
        }
      }
    }
    const budgetRecord: Record<string, number> = {}
    for (const budget of active.budgets) budgetRecord[budget.name] = budget.cycles
    const analysis = analyzeActiveFrameBudget({
      windowCount: frames + 1,
      framesRequested: frames,
      warmupFrames: 0,
      frameCycles,
      boundaryLine,
      events: hookEvents,
      subsystems: active.subsystems.map((subsystem) => subsystem.name),
      subsystemBudgets,
      budgets: budgetRecord,
      markerPolicy: context.resolved.markerPolicy
    })
    const dma = buildGameplayActiveDma({
      include: active.includeVicDmaEstimate,
      perFrameRows: analysis.perFrame,
      intervals: analysis.intervals,
      samples: hookDmaSamples,
      cyclesPerLine,
      linesPerFrame,
      boundaryLine,
      frameCycles
    })
    const startResolutions = active.subsystems.map((subsystem) =>
      resolveActiveMarkerResolution(subsystem.start, context.markerSource)
    )
    const endResolutions = active.subsystems.map((subsystem) =>
      resolveActiveMarkerResolution(subsystem.end, context.markerSource)
    )
    const warningsForMetric = [...analysis.warnings, ...hookWarnings, ...dma.warnings]
    warnings.push(...warningsForMetric)
    const activeResult = {
      mode: 'active' as const,
      status: 'completed' as const,
      ok: true,
      build: resolved.build,
      serverVersion: deps.serverVersion,
      target: request.target,
      framesRequested: frames,
      framesMeasured: analysis.framesMeasured,
      warmupFrames: 0,
      markersFound: analysis.markersFound,
      frameCycles,
      cyclesPerLine,
      linesPerFrame,
      videoStandard: activeProfile.videoStandard,
      boundaryLine,
      measurement: analysis.measurement,
      activeCycles: analysis.activeCycles,
      idleCycles: analysis.idleCycles,
      subsystems: analysis.subsystems.map((subsystem, index) => ({
        name: subsystem.name,
        start: startResolutions[index] as FrameBudgetMarkerResolution,
        end: endResolutions[index] as FrameBudgetMarkerResolution,
        intervalsMeasured: subsystem.intervalsMeasured,
        inclusiveCycles: subsystem.inclusiveCycles,
        exclusiveCycles: subsystem.exclusiveCycles,
        ...(subsystem.budget !== null && subsystem.budget !== undefined
          ? { budget: subsystem.budget }
          : {})
      })),
      budgets: analysis.budgets,
      pass: analysis.pass,
      ...(context.resolved.perFrame
        ? {
            perFrame: analysis.perFrame.map((row) => {
              const vicDmaEstimate = dma.perFrameMap.get(row.frame)
              return {
                ...row,
                ...(vicDmaEstimate !== undefined ? { vicDmaEstimate } : {})
              }
            })
          }
        : {}),
      ...(dma.estimate !== undefined ? { vicDmaEstimate: dma.estimate } : {}),
      markerPolicy: context.resolved.markerPolicy,
      anomalies: analysis.anomalies,
      excludedFrames: analysis.excludedFrames,
      warnings: warningsForMetric,
      position: endTiming
    }
    const metricRest = { ...(activeResult as unknown as Record<string, unknown>) }
    delete metricRest.build
    delete metricRest.serverVersion
    delete metricRest.target
    delete metricRest.warnings
    return {
      name: measure.name,
      kind: 'budget',
      available: true,
      ...metricRest
    }
  }

  const executeStep = async (
    entry: CompiledScenarioStep,
    stepIndex: number,
    stepNumber: number
  ): Promise<
    | { status: 'passed' }
    | { status: 'skipped'; reason: string }
    | {
        status: 'failed'
        kind?: string
        message?: string
        expected?: unknown
        actual?: unknown
        details?: Record<string, unknown>
      }
  > => {
    if (backend === undefined) throw new Error('Gameplay backend is not ready.')
    const step = entry.step as GameplayScenarioStep & Record<string, unknown>
    if (step.op === 'waitFrames') {
      await advanceBy(step.count, stepIndex, step.op)
      return { status: 'passed' }
    }
    if (step.op === 'waitUntil' || step.op === 'assertUntil') {
      const waitStep = step as unknown as {
        op: 'waitUntil' | 'assertUntil'
        condition?: GameplayWaitCondition
        conditions?: GameplayWaitCondition[]
        mode?: 'all' | 'any'
        timeoutFrames: number
        minFrames?: number
        message?: string
      }
      const multi = Array.isArray(waitStep.conditions)
      const conditions = multi
        ? (waitStep.conditions as GameplayWaitCondition[])
        : [waitStep.condition as GameplayWaitCondition]
      const mode = waitStep.mode ?? 'all'
      let met: boolean
      try {
        const outcome = await executeScenarioWait(
          conditions,
          mode,
          waitStep.timeoutFrames,
          waitStep.minFrames ?? 0,
          stepIndex,
          step.op,
          multi
            ? `${conditions.length} conditions`
            : describeCondition(conditions[0] as GameplayWaitCondition),
          multi,
          entry.conditionMeta
        )
        met = outcome.met
      } catch (error) {
        if (error instanceof GameplayAbortError) throw error
        if (/foreign checkpoint/i.test(errorMessage(error))) {
          throw new GameplayAbortError(sentence(errorMessage(error)), 'backend')
        }
        throw error
      }
      if (met) return { status: 'passed' }
      const label = multi
        ? `${conditions.length} conditions`
        : describeCondition(conditions[0] as GameplayWaitCondition)
      const defaultMessage =
        step.op === 'assertUntil'
          ? `Assertion condition timed out after ${waitStep.timeoutFrames} frames at step ${stepNumber} (${label}).`
          : `WaitUntil condition timed out after ${waitStep.timeoutFrames} frames at step ${stepNumber} (${label}).`
      return {
        status: 'failed',
        kind: step.op,
        message:
          step.op === 'assertUntil' && waitStep.message !== undefined
            ? waitStep.message
            : defaultMessage,
        details: {
          ...(multi ? { conditions, mode } : { condition: conditions[0] as GameplayWaitCondition }),
          timeoutFrames: waitStep.timeoutFrames,
          ...(waitStep.minFrames !== undefined ? { minFrames: waitStep.minFrames } : {})
        }
      }
    }
    if (step.op === 'joystick') {
      const frames = step.action === 'press' ? (step.frames as number) : 0
      if (step.action === 'press' && framesAdvanced + frames > request.maxFrames) {
        throw new GameplayAbortError(
          `Gameplay test maxFrames ${request.maxFrames} exceeded at step ${stepNumber} (joystick); ${framesAdvanced} frames already advanced and ${frames} more were requested; increase maxFrames (up to ${MAX_FRAMES}) or shorten the scenario.`,
          'maxFrames'
        )
      }
      if (step.action === 'press') {
        await applyInputPlan(entry, stepNumber, 'start')
        let advanceError: unknown
        try {
          await advanceBy(frames, stepIndex, step.op)
        } catch (error) {
          advanceError = error
        }
        let releaseError: unknown
        try {
          await applyInputPlan(entry, stepNumber, 'end')
        } catch (error) {
          releaseError = error
        }
        if (advanceError !== undefined) throw advanceError
        if (releaseError !== undefined) throw releaseError
      } else {
        await applyInputPlan(entry, stepNumber, 'all')
      }
      return { status: 'passed' }
    }
    if (step.op === 'keyboard') {
      const capability =
        deps.keyboardCapability?.(backend.machine) ?? keyboardMatrixCapability(backend.machine)
      if (!capability.supported) {
        consumeInputPlan(entry)
        const reason = capability.reason ?? keyboardMatrixUnsupportedReason(backend.machine)
        warnings.push(`Keyboard step ${stepNumber} skipped: ${sentence(reason)}`)
        return { status: 'skipped', reason }
      }
      if (typeof backend.keyboardAction !== 'function') {
        consumeInputPlan(entry)
        return {
          status: 'failed',
          kind: 'step',
          message: `Keyboard step ${stepNumber} failed: the selected backend reports keyboard support but exposes no keyboard action method.`
        }
      }
      const action = step.action
      const frames = action === 'tap' ? ((step as { frames?: number }).frames ?? 1) : 0
      if (action === 'tap' && framesAdvanced + frames > request.maxFrames) {
        throw new GameplayAbortError(
          `Gameplay test maxFrames ${request.maxFrames} exceeded at step ${stepNumber} (keyboard); ${framesAdvanced} frames already advanced and ${frames} more were requested; increase maxFrames (up to ${MAX_FRAMES}) or shorten the scenario.`,
          'maxFrames'
        )
      }
      if (action === 'tap') {
        await applyInputPlan(entry, stepNumber, 'start')
        let advanceError: unknown
        try {
          await advanceBy(frames, stepIndex, step.op)
        } catch (error) {
          advanceError = error
        }
        let releaseError: unknown
        try {
          await applyInputPlan(entry, stepNumber, 'end')
        } catch (error) {
          releaseError = error
        }
        if (advanceError !== undefined) throw advanceError
        if (releaseError !== undefined) throw releaseError
      } else {
        await applyInputPlan(entry, stepNumber, 'all')
      }
      return { status: 'passed' }
    }
    if (step.op === 'capture') {
      const shot = await runBounded(
        () => backend!.captureScreenshot(step.region),
        `capturing "${step.name}" at step ${stepNumber}`
      )
      let fileName = `${step.name}.png`
      if (usedCaptureNames.has(fileName) || reservedScreenshotNames.has(fileName)) {
        let suffix = stepNumber
        do {
          fileName = `${step.name}-${suffix}.png`
          suffix += 1
        } while (usedCaptureNames.has(fileName) || reservedScreenshotNames.has(fileName))
      }
      usedCaptureNames.add(fileName)
      const stored = stageAsset(fileName, shot.png)
      const timing = await runBounded(() => backend!.timing(), 'reading frame for capture metadata')
      const entryEvidence: GameplayScreenshotEvidence = {
        step: stepNumber,
        kind: 'capture',
        name: step.name,
        path: stored.path,
        ref: stored.ref,
        bytes: stored.bytes,
        sha256: stored.sha256,
        width: shot.width,
        height: shot.height,
        frame: timing.frame,
        ...(shot.crop !== undefined ? { crop: shot.crop } : {}),
        ...(shot.display !== undefined ? { display: shot.display } : {})
      }
      evidence.screenshots.push(entryEvidence)
      evidenceImages.push({
        path: stored.path,
        ref: entryEvidence.ref,
        png: shot.png,
        kind: 'capture',
        step: stepNumber,
        name: step.name,
        allowInline: step.includeImage !== false
      })
      return { status: 'passed' }
    }
    if (step.op === 'assert') {
      const outcome = await evaluateAssertion(step.assertion, stepIndex)
      if (outcome.status === 'passed') return outcome
      return {
        status: 'failed',
        kind: 'assertion',
        ...(step.message !== undefined
          ? { message: step.message }
          : outcome.message !== undefined
            ? { message: outcome.message }
            : {}),
        ...(outcome.expected !== undefined ? { expected: outcome.expected } : {}),
        ...(outcome.actual !== undefined ? { actual: outcome.actual } : {}),
        ...(outcome.details !== undefined ? { details: outcome.details } : {})
      }
    }
    if (step.op === 'checkpoint') {
      declaredCheckpointNames.add(step.name)
      const prefixed = normaliseCheckpointBaseName(`${checkpointPrefix}${step.name}`)
      createdCheckpoints.add(prefixed)
      let pendingEntry: PendingCheckpointSave | undefined
      try {
        await runBounded(() => {
          const promise = backend!.saveCheckpoint(prefixed)
          const pending: PendingCheckpointSave = {
            displayName: step.name,
            prefixed,
            promise,
            settled: false,
            succeeded: false,
            lateCleanupScheduled: false
          }
          pendingEntry = pending
          trackedCheckpointSaves.add(pending)
          promise.then(
            (info) => {
              pending.settled = true
              pending.succeeded = true
              pending.info = info
            },
            (error) => {
              pending.settled = true
              pending.succeeded = false
              pending.error = error
            }
          )
          return promise
        }, `saving checkpoint "${step.name}" at step ${stepNumber}`)
      } catch (error) {
        if (pendingEntry !== undefined) scheduleLateCheckpointCleanup(pendingEntry)
        throw error
      }
      const completed = pendingEntry
      if (completed !== undefined) trackedCheckpointSaves.delete(completed)
      checkpointMap.set(step.name, prefixed)
      return { status: 'passed' }
    }
    if (step.op === 'restore') {
      const internal = checkpointMap.get(step.name)
      if (internal === undefined && declaredCheckpointNames.has(step.name)) {
        return {
          status: 'failed',
          kind: 'step',
          message: `Restore "${step.name}" at step ${stepNumber} cannot fall back to an external snapshot because the earlier checkpoint step with that name did not complete successfully; fix the checkpoint step or use a distinct external snapshot name.`
        }
      }
      const loaded = await runBounded(
        () =>
          internal !== undefined
            ? backend!.loadSnapshot({ name: internal })
            : backend!.loadSnapshot({ name: step.name }),
        `restoring snapshot "${step.name}" at step ${stepNumber}`
      )
      if (loaded.warnings.length > 0) warnings.push(...loaded.warnings)
      localStateGeneration += 1
      needsAlign = true
      return { status: 'passed' }
    }
    if (step.op === 'measure') {
      if (step.kind === 'budget') {
        const options = (step.options ?? {}) as Record<string, unknown>
        const resolvedBudget = runtimeResolvedBudgets.get(entry) ?? entry.resolvedBudget
        if (resolvedBudget?.mode === 'active') {
          const active = resolvedBudget.active
          if (active === null) {
            throw new GameplayScenarioFailureError(
              'step',
              `Active budget measure "${step.name}" at step ${stepNumber} has no resolved active configuration.`
            )
          }
          const startTiming = await runBounded(
            () => backend!.timing(),
            `reading timing before active budget measure "${step.name}"`
          )
          if (backend.startActiveBudgetWindow !== undefined) {
            await runBounded(
              () =>
                backend!.startActiveBudgetWindow!({
                  subsystems: active.subsystems,
                  budgets: active.budgets,
                  markerPolicy: resolvedBudget.markerPolicy,
                  perFrame: resolvedBudget.perFrame,
                  includeVicDmaEstimate: active.includeVicDmaEstimate
                }),
              `starting active budget measure "${step.name}" at step ${stepNumber}`
            )
          }
          activeMeasure = {
            name: step.name,
            kind: 'budget',
            available: true,
            startFrames: framesAdvanced,
            startCycles: startTiming.cycles,
            startTiming,
            activeBudget: {
              resolved: resolvedBudget,
              windowStarted: true,
              markerSource: options.subsystems !== undefined ? 'request' : 'project-config'
            }
          }
          return { status: 'passed' }
        }
        const periodOptions = options as GameplayBudgetMeasureOptions
        const frames = periodOptions.frames ?? DEFAULT_FRAME_BUDGET_FRAMES
        const warmupFrames = periodOptions.warmupFrames ?? DEFAULT_FRAME_BUDGET_WARMUP
        const totalWindows = warmupFrames + 1 + frames
        if (framesAdvanced + totalWindows > request.maxFrames) {
          throw new GameplayAbortError(
            `Gameplay test maxFrames ${request.maxFrames} exceeded at step ${stepNumber} (measure budget); ${framesAdvanced} frames already advanced and the measurement needs ${totalWindows} more; increase maxFrames (up to ${MAX_FRAMES}) or shorten the scenario.`,
            'maxFrames'
          )
        }
        const marker = periodOptions.marker ?? deps.configMarker
        if (marker === undefined) {
          throw new Error(
            `Gameplay test budget measure at step ${stepNumber} requires a marker; pass periodOptions.marker or configure testing.frameBudget.marker in commodore-studio.json.`
          )
        }
        const requestBudget: FrameBudgetRequest = {
          target: 'primary',
          build: resolved.build,
          machine: resolved.machine,
          videoStandard: backend.videoStandard,
          labels: backend.labels,
          ...(resolved.prgPath !== undefined ? { prgPath: resolved.prgPath } : {}),
          frames,
          warmupFrames,
          marker,
          markerSource: periodOptions.marker !== undefined ? 'request' : 'project-config',
          markerPolicy: periodOptions.markerPolicy ?? 'strict',
          ...(periodOptions.budgetCycles !== undefined
            ? { budgetCycles: periodOptions.budgetCycles }
            : {}),
          reservedCycles: periodOptions.reservedCycles ?? 0,
          ...(periodOptions.boundaryLine !== undefined
            ? { boundaryLine: periodOptions.boundaryLine }
            : {}),
          perFrame: periodOptions.perFrame ?? true,
          includeWorstTrace: periodOptions.includeWorstTrace ?? false,
          resume: false,
          serverVersion: deps.serverVersion,
          timeoutMs: Math.max(
            1,
            Math.min(Math.max(1, deadline - Date.now()), MAX_FRAME_BUDGET_TIMEOUT_MS)
          )
        }
        const budgetStartTiming = await runBounded(
          () => backend!.timing(),
          `reading timing before frame budget measure "${step.name}"`
        )
        let budgetResult: FrameBudgetResult | undefined
        try {
          budgetResult = await runBounded(
            () => backend!.measureBudget(requestBudget),
            `measuring frame budget "${step.name}" at step ${stepNumber}`
          )
          framesAdvanced += totalWindows
        } catch (error) {
          let actualAdvanced: number
          try {
            const graceMs = Math.max(1, Math.min(2000, cleanupGraceMs))
            const endTiming = await withTimeout(graceMs, () => backend!.timing())
            actualAdvanced = Math.min(totalWindows, waitFrameProgress(budgetStartTiming, endTiming))
          } catch {
            actualAdvanced = 0
          }
          framesAdvanced += actualAdvanced
          throw error
        }
        const budgetRest = { ...(budgetResult as unknown as Record<string, unknown>) }
        const budgetWarnings = Array.isArray(budgetRest.warnings)
          ? (budgetRest.warnings as string[])
          : []
        delete budgetRest.warnings
        delete budgetRest.build
        delete budgetRest.serverVersion
        delete budgetRest.target
        warnings.push(...budgetWarnings)
        activeMeasure = {
          name: step.name,
          kind: 'budget',
          available: true,
          startFrames: framesAdvanced,
          startCycles: 0,
          pendingMetric: {
            name: step.name,
            kind: 'budget',
            available: true,
            ...budgetRest
          }
        }
        return { status: 'passed' }
      }
      if (step.kind === 'profile') {
        const top = step.options?.top ?? 50
        const startTiming = await runBounded(
          () => backend!.timing(),
          'reading timing for profile measure'
        )
        let start: PendingProfileStart | undefined
        try {
          await runBounded(() => {
            profilerActive = true
            start = beginProfileStart()
            return start.promise
          }, `starting profile measure "${step.name}" at step ${stepNumber}`)
          activeMeasure = {
            name: step.name,
            kind: 'profile',
            available: true,
            startFrames: framesAdvanced,
            startCycles: startTiming.cycles,
            startTiming,
            top
          }
        } catch (error) {
          if (error instanceof GameplayAbortError) {
            if (start !== undefined && !start.settled) start.abandoned = true
            throw error
          }
          const reason = sentence(errorMessage(error))
          warnings.push(`Profile measure "${step.name}" is unavailable: ${reason}`)
          if (start !== undefined) {
            if (!start.settled) {
              start.abandoned = true
            } else {
              try {
                await queueProfileOff(
                  profilerOffBudget,
                  `after profile measure "${step.name}" failed to start`
                )
              } catch (offError) {
                if (offError instanceof GameplayAbortError) throw offError
                warnings.push(
                  `Profile measure "${step.name}" could not confirm the profiler is off: ${sentence(errorMessage(offError))} Cleanup will retry.`
                )
              }
            }
          }
          activeMeasure = {
            name: step.name,
            kind: 'profile',
            available: false,
            reason,
            startFrames: framesAdvanced,
            startCycles: startTiming.cycles,
            startTiming,
            top
          }
        }
        return { status: 'passed' }
      }
      const startTiming = await runBounded(
        () => backend!.timing(),
        'reading timing for SID measure'
      )
      activeMeasure = {
        name: step.name,
        kind: 'sid',
        available: true,
        startFrames: framesAdvanced,
        startCycles: startTiming.cycles,
        startTiming,
        samples: 0,
        changedSamples: 0,
        maxActiveVoices: 0
      }
      await sampleSid(activeMeasure)
      return { status: 'passed' }
    }
    if (step.op === 'endMeasure') {
      if (activeMeasure === undefined || activeMeasure.name !== step.name) {
        return {
          status: 'failed',
          kind: 'measure',
          message: `EndMeasure "${step.name}" at step ${stepNumber} does not match an open measure.`
        }
      }
      const measure = activeMeasure
      activeMeasure = undefined
      if (measure.kind === 'budget') {
        if (measure.activeBudget !== undefined) {
          try {
            const metric = await finishActiveBudgetMeasure(measure, stepNumber)
            metrics.push(metric)
            return { status: 'passed' }
          } catch (error) {
            if (backend.cancelActiveBudgetWindow !== undefined) {
              await backend.cancelActiveBudgetWindow().catch(() => undefined)
            }
            measure.activeBudget.windowStarted = false
            throw error
          }
        }
        if (measure.pendingMetric !== undefined) metrics.push(measure.pendingMetric)
        return { status: 'passed' }
      }
      if (measure.kind === 'profile') {
        if (!measure.available) {
          metrics.push({
            name: measure.name,
            kind: 'profile',
            available: false,
            reason: measure.reason ?? 'profile measurement is unavailable',
            method: 'vice-profile-flat',
            attribution: 'vice-function-context'
          })
          return { status: 'passed' }
        }
        let flatOutput: string | undefined
        let failureReason: string | undefined
        try {
          flatOutput = await runBounded(
            () => backend!.profileFlat(measure.top ?? 50),
            `reading profile measure "${measure.name}" at step ${stepNumber}`
          )
        } catch (error) {
          if (error instanceof GameplayAbortError) throw error
          failureReason = sentence(errorMessage(error))
        }
        if (profilerActive) {
          try {
            await queueProfileOff(profilerOffBudget, `at endMeasure for measure "${measure.name}"`)
          } catch (error) {
            if (error instanceof GameplayAbortError) throw error
            warnings.push(`${sentence(errorMessage(error))} Cleanup will retry.`)
          }
        }
        if (flatOutput === undefined) {
          const reason = failureReason ?? 'profile measurement failed'
          warnings.push(`Profile measure "${measure.name}" is unavailable: ${reason}`)
          metrics.push({
            name: measure.name,
            kind: 'profile',
            available: false,
            reason,
            method: 'vice-profile-flat',
            attribution: 'vice-function-context'
          })
          return { status: 'passed' }
        }
        try {
          const parsedProfile = parseProfileWithAttribution(flatOutput, {
            symbols: new SymbolIndex(backend.labels),
            payload: {
              loadAddress: resolved.build.loadAddress,
              payloadLength: resolved.build.payloadLength
            }
          })
          const parsed = parseProfileRoutines(parsedProfile.rows, measure.top ?? 50)
          const endTiming = await runBounded(
            () => backend!.timing(),
            'reading end timing for profile measure'
          )
          const totalCycles = Math.max(0, endTiming.cycles - measure.startCycles)
          const frames = framesAdvanced - measure.startFrames
          if (frames === 0) {
            warnings.push(
              `Profile measure "${measure.name}" covers 0 advanced frames; advance frames between measure and endMeasure for meaningful samples.`
            )
          }
          for (const warning of parsedProfile.warnings) {
            if (!warnings.includes(warning)) warnings.push(warning)
          }
          metrics.push({
            name: measure.name,
            kind: 'profile',
            available: true,
            method: 'vice-profile-flat',
            frames,
            totalCycles,
            profiledCycles: parsed.profiledCycles,
            routineCount: parsed.routineCount,
            routines: parsed.routines,
            attribution: parsedProfile.attribution,
            contextRows: parsedProfile.contextRows,
            warnings: parsedProfile.warnings,
            ...durationMetadata(frames, totalCycles)
          })
        } catch (error) {
          if (error instanceof GameplayAbortError) throw error
          const reason = sentence(errorMessage(error))
          warnings.push(`Profile measure "${measure.name}" is unavailable: ${reason}`)
          metrics.push({
            name: measure.name,
            kind: 'profile',
            available: false,
            reason,
            method: 'vice-profile-flat',
            attribution: 'vice-function-context'
          })
        }
        return { status: 'passed' }
      }
      if (!measure.available) {
        metrics.push({
          name: measure.name,
          kind: 'sid',
          available: false,
          reason: measure.reason ?? 'SID measurement is unavailable',
          method: 'frame-boundary-register-sampling',
          attribution: 'sid-register-sampling'
        })
        return { status: 'passed' }
      }
      const frames = framesAdvanced - measure.startFrames
      const endTiming = await runBounded(
        () => backend!.timing(),
        'reading end timing for SID measure'
      )
      const totalCycles = Math.max(0, endTiming.cycles - measure.startCycles)
      metrics.push({
        name: measure.name,
        kind: 'sid',
        available: true,
        method: 'frame-boundary-register-sampling',
        attribution: 'sid-register-sampling',
        resolution: 'frame-boundary',
        samples: measure.samples ?? 0,
        changedSamples: measure.changedSamples ?? 0,
        maxActiveVoices: measure.maxActiveVoices ?? 0,
        frames,
        ...durationMetadata(frames, totalCycles)
      })
      return { status: 'passed' }
    }
    if (step.op === 'label') return { status: 'passed' }
    return {
      status: 'failed',
      kind: 'step',
      message: `Unsupported gameplay scenario op at step ${stepNumber}.`
    }
  }

  const executeUntil = async (
    entry: CompiledScenarioStep
  ): Promise<{ status: 'passed' } | GameplayFailure> => {
    const container = entry.step as {
      condition?: GameplayWaitCondition
      conditions?: GameplayWaitCondition[]
      mode?: 'all' | 'any'
      atLeastOnce: boolean
      timeoutFrames: number
      maxIterations: number
      minFrames: number
      body: CompiledScenarioStep[]
    }
    const multi = Array.isArray(container.conditions)
    const conditions = multi
      ? container.conditions!
      : [container.condition as GameplayWaitCondition]
    const mode = container.mode ?? 'all'
    const startFrames = framesAdvanced
    const baselines = new Map<number, string | number>()
    const seenFalse = new Map<number, boolean>()
    let untilGeneration = currentGeneration()
    const resetUntilState = (reason: string): void => {
      baselines.clear()
      seenFalse.clear()
      untilGeneration = currentGeneration()
      retryCount += 1
      warnings.push(`Until condition at step ${entry.planIndex + 1} retried: ${reason}.`)
    }
    const isTransientUntilError = (error: unknown): boolean => {
      const message = errorMessage(error)
      if (
        /does not expose|not supported|unsupported|unavailable|capability|outside|invalid|out of range|must be/i.test(
          message
        )
      ) {
        return false
      }
      return /busy|disconnect|text monitor.*timed out|text monitor.*reset|text monitor.*closed|text command|protocol error|socket|connection|EPIPE|ECONNRESET|ECONNREFUSED|not connected|stopwatch|position/i.test(
        message
      )
    }
    const readUntilValue = async (condition: GameplayWaitCondition): Promise<number | string> => {
      if (condition.type === 'memory') {
        return readWaitMemory(condition.address, condition.size, condition)
      }
      if (condition.type === 'register') {
        const registers = normaliseRegisters(
          await runBounded(
            () => backend!.registers(),
            `reading registers for until condition at step ${entry.planIndex + 1}`
          )
        )
        return condition.register === 'A'
          ? registers.a
          : condition.register === 'X'
            ? registers.x
            : condition.register === 'Y'
              ? registers.y
              : condition.register === 'SP'
                ? registers.sp
                : condition.register === 'PC'
                  ? registers.pc
                  : registers.flags
      }
      if (condition.type === 'frame') {
        const timing = await runBounded(
          () => backend!.timing(),
          `reading timing for until condition at step ${entry.planIndex + 1}`
        )
        return timing.frame
      }
      if (condition.type === 'memoryHash') {
        return readWaitMemoryHash(condition)
      }
      throw new Error(
        `Until condition ${describeCondition(condition)} is not host-evaluable; use waitUntil inside the body.`
      )
    }
    const evaluateConditionSet = async (): Promise<boolean> => {
      if (currentGeneration() !== untilGeneration) {
        resetUntilState('session-generation-changed')
      }
      const predicates = conditions.map(() => false)
      const retry = request.retry ?? { maxAttempts: 3, falseStopRetries: 2 }
      for (let index = 0; index < conditions.length; index += 1) {
        const condition = conditions[index] as GameplayWaitCondition
        if (condition.type === 'raster' || condition.type === 'expression') {
          throw new Error(
            `Until condition ${describeCondition(condition)} is not host-evaluable; use waitUntil inside the body.`
          )
        }
        let attempts = 0
        let value: number | string
        for (;;) {
          attempts += 1
          const attemptGeneration = currentGeneration()
          if (attemptGeneration !== untilGeneration) {
            resetUntilState('session-generation-changed')
          }
          try {
            value = await readUntilValue(condition)
          } catch (error) {
            if (error instanceof GameplayAbortError) throw error
            if (!isTransientUntilError(error) || attempts >= retry.maxAttempts) throw error
            retryCount += 1
            warnings.push(
              `Until condition at step ${entry.planIndex + 1} retried attempt ${attempts}: transport-transient.`
            )
            continue
          }
          if (currentGeneration() !== attemptGeneration) {
            resetUntilState('session-generation-changed')
            if (attempts < retry.maxAttempts) {
              continue
            }
            throw new GameplayScenarioFailureError(
              'step',
              `Until condition at step ${entry.planIndex + 1} stayed stale after ${attempts} attempts because the session generation changed.`
            )
          }
          break
        }
        if (condition.type === 'frame') {
          predicates[index] = (value as number) >= condition.frame
          continue
        }
        if (
          condition.type !== 'memory' &&
          condition.type !== 'register' &&
          condition.type !== 'memoryHash'
        ) {
          predicates[index] = false
          continue
        }
        if (condition.compare === 'changed') {
          if (!baselines.has(index)) baselines.set(index, value)
          predicates[index] = value !== baselines.get(index)
          continue
        }
        let rawPredicate: boolean
        if (condition.type === 'memoryHash') {
          rawPredicate =
            condition.compare === 'eq' ? value === condition.expected : value !== condition.expected
        } else {
          rawPredicate = compareWaitValues(
            value as number,
            condition.compare,
            condition.value as number
          )
        }
        const edge = condition.edge ?? 'rising'
        if (edge === 'level') {
          predicates[index] = rawPredicate
        } else if (!rawPredicate) {
          seenFalse.set(index, true)
          predicates[index] = false
        } else {
          predicates[index] = seenFalse.get(index) === true
        }
      }
      const gatesSatisfied = framesAdvanced - startFrames >= container.minFrames
      const combined = mode === 'all' ? predicates.every(Boolean) : predicates.some(Boolean)
      return combined && gatesSatisfied
    }
    const failUntil = (kind: string, message: string): GameplayFailure => {
      const failure = buildFailure(
        executionOrdinal + 1,
        entry.planIndex,
        'until',
        message,
        undefined,
        undefined,
        { timeoutFrames: container.timeoutFrames, maxIterations: container.maxIterations },
        false,
        {
          kind,
          sourcePointer: entry.sourcePointer,
          ...(entry.callPointers !== undefined ? { callPointers: entry.callPointers } : {})
        }
      )
      return failure
    }
    let iterations = 0
    if (!container.atLeastOnce) {
      if (await evaluateConditionSet()) return { status: 'passed' }
    }
    for (;;) {
      if (iterations >= container.maxIterations) {
        return failUntil(
          'untilMaxIterations',
          `Until loop at step ${entry.planIndex + 1} exceeded maxIterations ${container.maxIterations} before its condition was met.`
        )
      }
      if (framesAdvanced - startFrames >= container.timeoutFrames) {
        return failUntil(
          'untilTimeout',
          `Until loop at step ${entry.planIndex + 1} exceeded timeoutFrames ${container.timeoutFrames} before its condition was met.`
        )
      }
      iterations += 1
      const previousInputContext = currentInputContext
      const iterationInputContext = nextInputContext
      nextInputContext += 1
      currentInputContext = iterationInputContext
      try {
        await executePlanEntries(container.body)
      } finally {
        currentInputContext = previousInputContext
        appliedInputEventsByContext.delete(iterationInputContext)
      }
      if (stoppedLoop) {
        return { status: 'passed' }
      }
      const elapsed = framesAdvanced - startFrames
      if (elapsed > container.timeoutFrames) {
        return failUntil(
          'untilTimeout',
          `Until loop at step ${entry.planIndex + 1} overshot timeoutFrames ${container.timeoutFrames} after advancing ${elapsed} frames before its condition was met.`
        )
      }
      if (await evaluateConditionSet()) return { status: 'passed' }
      if (framesAdvanced - startFrames >= container.timeoutFrames) {
        return failUntil(
          'untilTimeout',
          `Until loop at step ${entry.planIndex + 1} exceeded timeoutFrames ${container.timeoutFrames} before its condition was met.`
        )
      }
    }
  }

  async function executePlanEntries(entries: readonly CompiledScenarioStep[]): Promise<void> {
    for (const entry of entries) {
      if (stoppedLoop) {
        const step = entry.step as Record<string, unknown>
        const op = String(step.op ?? entry.op)
        if (entry.op === 'until') {
          const body = (entry.step as { body?: CompiledScenarioStep[] }).body ?? []
          await executePlanEntries(body)
          continue
        }
        skipped.push({
          step: executionOrdinal + 1,
          stepIndex: entry.planIndex,
          op,
          reason: fatalAbort
            ? `scenario aborted after a fatal error: ${failures[failures.length - 1]?.message ?? 'aborted'}`
            : 'not run after earlier failure because stopOnFailure is true',
          sourcePointer: entry.sourcePointer,
          ...(entry.callPointers !== undefined ? { callPointers: entry.callPointers } : {})
        })
        executionOrdinal += 1
        continue
      }
      if (entry.op === 'until') {
        let untilResult: { status: 'passed' } | GameplayFailure
        try {
          untilResult = await executeUntil(entry)
        } catch (error) {
          const kind =
            error instanceof GameplayScenarioFailureError
              ? error.scenarioKind
              : error instanceof GameplayAbortError
                ? error.kind === 'timeout' || error.kind === 'cancelled'
                  ? error.kind
                  : error.kind === 'maxFrames'
                    ? 'maxFrames'
                    : 'backend'
                : /foreign checkpoint|wall-clock safety budget|frame stepping timed out|did not stop within|unexpected stop/i.test(
                      errorMessage(error)
                    )
                  ? 'backend'
                  : 'step'
          const failure = buildFailure(
            executionOrdinal + 1,
            entry.planIndex,
            'until',
            sentence(errorMessage(error)),
            undefined,
            undefined,
            undefined,
            false,
            {
              kind,
              sourcePointer: entry.sourcePointer,
              ...(entry.callPointers !== undefined ? { callPointers: entry.callPointers } : {})
            }
          )
          failures.push(failure)
          stepsFailed += 1
          fatalAbort = true
          stoppedLoop = true
          if (kind === 'timeout') lifecycleStatus = 'timeout'
          else if (kind === 'cancelled') lifecycleStatus = 'cancelled'
          else lifecycleStatus = 'failed'
          if (kind === 'timeout' || kind === 'cancelled') outputFailureForLifecycle = failure
          await captureFailureEvidence(failure, entry.planIndex)
          continue
        }
        if ('status' in untilResult && untilResult.status === 'passed') continue
        const failure = untilResult as GameplayFailure
        failures.push(failure)
        stepsFailed += 1
        fatalAbort = true
        stoppedLoop = true
        lifecycleStatus = 'failed'
        await captureFailureEvidence(failure, entry.planIndex)
        continue
      }
      const step = entry.step as Record<string, unknown>
      const op = String(step.op ?? entry.op)
      executionOrdinal += 1
      const stepNumber = executionOrdinal
      const stepIndex = entry.planIndex
      executedLeafSteps += 1
      try {
        assertScenarioRuntimeStepLimit(stepNumber)
      } catch (error) {
        const failure = buildFailure(
          stepNumber,
          stepIndex,
          op,
          sentence(errorMessage(error)),
          undefined,
          undefined,
          undefined,
          false,
          {
            kind: 'validation',
            sourcePointer: entry.sourcePointer,
            ...(entry.callPointers !== undefined ? { callPointers: entry.callPointers } : {})
          }
        )
        failures.push(failure)
        stepsFailed += 1
        fatalAbort = true
        stoppedLoop = true
        lifecycleStatus = 'failed'
        await captureFailureEvidence(failure, stepIndex)
        continue
      }
      const preAbort = signal.aborted ? 'cancelled' : Date.now() >= deadline ? 'timeout' : null
      if (preAbort !== null) {
        const failure = buildFailure(
          stepNumber,
          stepIndex,
          op,
          preAbort === 'cancelled'
            ? abortMessage(`executing step ${stepNumber} (${op})`)
            : wallMessage(`executing step ${stepNumber} (${op})`),
          undefined,
          undefined,
          undefined,
          false,
          {
            kind: preAbort,
            sourcePointer: entry.sourcePointer,
            ...(entry.callPointers !== undefined ? { callPointers: entry.callPointers } : {})
          }
        )
        failures.push(failure)
        stepsFailed += 1
        fatalAbort = true
        stoppedLoop = true
        lifecycleStatus = preAbort
        outputFailureForLifecycle = failure
        await captureFailureEvidence(failure, stepIndex)
        continue
      }
      let outcome:
        | { status: 'passed' }
        | { status: 'skipped'; reason: string }
        | {
            status: 'failed'
            kind?: string
            message?: string
            expected?: unknown
            actual?: unknown
            details?: Record<string, unknown>
          }
      try {
        outcome = await executeStep(entry, stepIndex, stepNumber)
      } catch (error) {
        const kind =
          error instanceof GameplayScenarioFailureError
            ? error.scenarioKind
            : error instanceof GameplayAbortError
              ? error.kind === 'timeout' || error.kind === 'cancelled'
                ? error.kind
                : error.kind === 'maxFrames'
                  ? 'maxFrames'
                  : 'backend'
              : /foreign checkpoint|wall-clock safety budget|frame stepping timed out|did not stop within|unexpected stop/i.test(
                    errorMessage(error)
                  )
                ? 'backend'
                : 'step'
        const failure = buildFailure(
          stepNumber,
          stepIndex,
          op,
          sentence(errorMessage(error)),
          undefined,
          undefined,
          undefined,
          false,
          {
            kind,
            sourcePointer: entry.sourcePointer,
            ...(entry.callPointers !== undefined ? { callPointers: entry.callPointers } : {})
          }
        )
        failures.push(failure)
        stepsFailed += 1
        const fatal = isFatalScenarioFailure(kind)
        if (fatal) {
          fatalAbort = true
          if (kind === 'timeout') lifecycleStatus = 'timeout'
          else if (kind === 'cancelled') lifecycleStatus = 'cancelled'
          else lifecycleStatus = 'failed'
        }
        if (fatal || request.stopOnFailure) stoppedLoop = true
        if (kind === 'timeout' || kind === 'cancelled') {
          outputFailureForLifecycle = failure
        }
        await captureFailureEvidence(failure, stepIndex)
        continue
      }
      if (outcome.status === 'passed') {
        stepsPassed += 1
        continue
      }
      if (outcome.status === 'skipped') {
        skipped.push({
          step: stepNumber,
          stepIndex,
          op,
          reason: outcome.reason,
          sourcePointer: entry.sourcePointer,
          ...(entry.callPointers !== undefined ? { callPointers: entry.callPointers } : {})
        })
        continue
      }
      const customMessage =
        (op === 'assert' || op === 'assertUntil') &&
        typeof step.message === 'string' &&
        outcome.message === step.message
      const kind =
        outcome.kind ??
        (op === 'assert' ? 'assertion' : op === 'waitUntil' || op === 'assertUntil' ? op : 'step')
      const failure = buildFailure(
        stepNumber,
        stepIndex,
        op,
        outcome.message ?? `Gameplay scenario step ${stepNumber} (${op}) failed.`,
        outcome.expected,
        outcome.actual,
        outcome.details,
        customMessage,
        {
          kind,
          sourcePointer: entry.sourcePointer,
          ...(entry.callPointers !== undefined ? { callPointers: entry.callPointers } : {})
        }
      )
      failures.push(failure)
      stepsFailed += 1
      const fatal = isFatalScenarioFailure(kind)
      if (fatal) {
        fatalAbort = true
        lifecycleStatus = 'failed'
      }
      if (fatal || request.stopOnFailure) stoppedLoop = true
      await captureFailureEvidence(failure, stepIndex)
    }
  }

  let operationFailure: unknown
  let metadata: { warmupFrames: number; barrierFrameAdvanced: boolean } = {
    warmupFrames: 0,
    barrierFrameAdvanced: false
  }

  try {
    if (signal.aborted) {
      throw new GameplayAbortError(abortMessage('starting the emulator'), 'cancelled')
    }
    if (Date.now() >= deadline) {
      throw new GameplayAbortError(wallMessage('starting the emulator'), 'timeout')
    }
    const backendContext: GameplayBackendContext = {
      target: request.target,
      build: resolved.build,
      labels: resolved.labels,
      machine: resolved.machine,
      videoStandard,
      ...(resolved.prgPath !== undefined && request.target === 'isolated'
        ? { prgPath: resolved.prgPath }
        : {}),
      ...(model !== undefined ? { model } : {}),
      ...(requestSnapshot !== undefined ? { snapshot: requestSnapshot } : {}),
      serverVersion: deps.serverVersion,
      wallDeadline: deadline
    }
    handle = deps.createBackend
      ? await deps.createBackend(backendContext)
      : await createRealGameplayBackend(backendContext, deps)
    if (handle.initialWarnings !== undefined) warnings.push(...handle.initialWarnings)
    backend = handle.backend
    if (request.target === 'isolated' && backend.resetTimeline !== undefined) {
      await runBounded(
        () => backend!.resetTimeline!(),
        'resetting the isolated scenario timeline epoch'
      )
    }
    await runBounded(
      () => backend!.align(Math.max(1, deadline - Date.now())),
      'aligning the emulator to a frame boundary'
    )
    if (request.target === 'isolated') {
      const barrier = await runBounded(
        () => backend!.advanceFrames(1, Math.max(1, deadline - Date.now())),
        'advancing the isolated startup barrier warmup frame'
      )
      if (barrier.framesAdvanced !== 1) {
        throw new Error(
          `Isolated gameplay startup barrier advanced ${barrier.framesAdvanced} of 1 warmup frame.`
        )
      }
      metadata = { warmupFrames: 1, barrierFrameAdvanced: true }
      warnings.push(
        'Isolated gameplay startup barrier advanced 1 warmup frame to initialize RAM and registers before the scenario timeline; the barrier frame is not counted in framesAdvanced or maxFrames.'
      )
    }
    setupCompleted = true

    let readyFailed = false
    if (compiled.ready !== null && compiled.ready !== undefined) {
      const ready: ScenarioReadySpec = compiled.ready
      try {
        if ((ready.frames ?? 0) > 0) {
          await advanceBy(ready.frames as number, 0, 'ready')
        }
        const conditions =
          ready.conditions ?? (ready.condition !== undefined ? [ready.condition] : [])
        if (conditions.length > 0) {
          const multi = Array.isArray(ready.conditions)
          const mode = ready.mode ?? 'all'
          const timeoutFrames = ready.timeoutFrames ?? DEFAULT_WAIT_FRAMES
          const outcome = await executeScenarioWait(
            conditions,
            mode,
            timeoutFrames,
            ready.minFrames ?? 0,
            0,
            'ready',
            multi ? `${conditions.length} conditions` : describeCondition(conditions[0]!),
            multi,
            ready.conditionMeta
          )
          if (!outcome.met) {
            const failure = buildFailure(
              0,
              0,
              'ready',
              `Gameplay ready barrier condition timed out after ${timeoutFrames} frames.`,
              undefined,
              undefined,
              {
                phase: 'ready',
                timeoutFrames,
                minFrames: ready.minFrames ?? 0,
                ...(multi ? { conditions, mode } : { condition: conditions[0] })
              },
              false,
              { kind: 'ready', phase: 'ready' }
            )
            failures.push(failure)
            readyFailed = true
            fatalAbort = true
            stoppedLoop = true
            lifecycleStatus = 'failed'
            await captureFailureEvidence(failure, 0)
          }
        }
      } catch (error) {
        const abortKind =
          error instanceof GameplayAbortError &&
          (error.kind === 'timeout' || error.kind === 'cancelled')
            ? error.kind
            : undefined
        const kind =
          abortKind ??
          (error instanceof GameplayAbortError
            ? error.kind === 'maxFrames'
              ? 'maxFrames'
              : 'backend'
            : error instanceof GameplayScenarioFailureError
              ? error.scenarioKind
              : 'ready')
        const failure = buildFailure(
          0,
          0,
          'ready',
          sentence(errorMessage(error)),
          undefined,
          undefined,
          { phase: 'ready' },
          false,
          { kind, phase: 'ready' }
        )
        failures.push(failure)
        readyFailed = true
        fatalAbort = true
        stoppedLoop = true
        lifecycleStatus = abortKind ?? 'failed'
        if (abortKind !== undefined) outputFailureForLifecycle = failure
        await captureFailureEvidence(failure, 0)
      }
    }

    if (!readyFailed) {
      try {
        const initialShot = await runBounded(
          () => backend!.captureScreenshot(),
          'capturing the initial reference screenshot'
        )
        initialScreenshot = initialShot.png
      } catch (error) {
        if (error instanceof GameplayAbortError) throw error
        initialScreenshot = undefined
      }
    }

    await executePlanEntries(compiled.steps)
  } catch (error) {
    if (
      error instanceof GameplayAbortError &&
      (error.kind === 'timeout' || error.kind === 'cancelled')
    ) {
      lifecycleStatus = error.kind
      fatalAbort = true
      stoppedLoop = true
      const failure = buildFailure(
        executionOrdinal + 1,
        0,
        'scenario',
        errorMessage(error),
        undefined,
        undefined,
        undefined,
        false,
        { kind: error.kind }
      )
      failures.push(failure)
      stepsFailed += 1
      outputFailureForLifecycle = failure
      if (backend !== undefined && runDirectory !== undefined) {
        await captureFailureEvidence(failure, 0)
      }
    } else if (error instanceof GameplayScenarioFailureError) {
      lifecycleStatus = 'failed'
      fatalAbort = true
      stoppedLoop = true
      const failure = buildFailure(
        executionOrdinal + 1,
        0,
        'scenario',
        errorMessage(error),
        undefined,
        undefined,
        undefined,
        false,
        { kind: error.scenarioKind }
      )
      failures.push(failure)
      stepsFailed += 1
      await captureFailureEvidence(failure, 0)
    } else {
      operationFailure = error
    }
  } finally {
    cleanupStarted = true
    cleanupDeadline =
      lifecycleGraceDeadline !== undefined
        ? Math.min(Date.now() + cleanupGraceMs, lifecycleGraceDeadline)
        : Date.now() + cleanupGraceMs
    if (
      backend !== undefined &&
      activeMeasure?.activeBudget?.windowStarted === true &&
      backend.cancelActiveBudgetWindow !== undefined
    ) {
      const left = Math.min(1000, cleanupDeadline - Date.now())
      if (left > 0) {
        try {
          await withTimeout(left, () => backend!.cancelActiveBudgetWindow!())
        } catch (error) {
          recordCleanupFailure(
            new Error(
              sentence(
                `Gameplay test could not cancel the active budget window during cleanup: ${errorMessage(error)}`
              ),
              { cause: error }
            )
          )
        }
      } else {
        recordCleanupFailure(
          new Error(
            'Gameplay test timed out while cancelling the active budget window during cleanup.'
          )
        )
      }
      activeMeasure.activeBudget.windowStarted = false
    }
    // Wait for any in-flight profileStart (including a late completion after
    // a wall timeout) so its profiler state is observed and cleaned up.
    if (pendingProfileStarts.size > 0) {
      const pending = [...pendingProfileStarts].map((start) =>
        start.promise.then(
          () => undefined,
          () => undefined
        )
      )
      const settled = await waitForPromises(pending, cleanupDeadline)
      if (!settled || pendingProfileStarts.size > 0) {
        if (!settled) cleanupDeadline = Math.min(cleanupDeadline, Date.now())
        recordCleanupFailure(
          new Error(
            sentence(
              'Gameplay test timed out while waiting for a profile start to finish during cleanup; stop the emulator and retry.'
            )
          )
        )
      }
    }
    // Stop any active profiling state before cleanup, independently of the
    // metric/activeMeasure lifecycle so a failed endMeasure is retried.
    if (profilerActive && backend !== undefined) {
      try {
        await queueProfileOff(profilerOffBudget, 'during cleanup')
      } catch (error) {
        recordCleanupFailure(new Error(sentence(errorMessage(error)), { cause: error }))
      }
    }
    if (
      backend !== undefined &&
      heldKeys.size > 0 &&
      typeof backend.keyboardAction === 'function'
    ) {
      const left = Math.min(1000, cleanupDeadline - Date.now())
      if (left > 0) {
        try {
          const keys = [...heldKeys].sort()
          await withTimeout(left, () => backend!.keyboardAction!('release', keys))
          for (const key of keys) heldKeys.delete(key)
        } catch (error) {
          if (cleanupFailure === undefined) {
            cleanupFailure = new Error(
              sentence(
                `Gameplay test could not release held keyboard keys during cleanup: ${errorMessage(error)}`
              ),
              { cause: error }
            )
          }
        }
      }
    }
    if (backend !== undefined && heldJoystick.size > 0) {
      for (const port of [...heldJoystick].sort((left, right) => left - right)) {
        const left = Math.min(1000, cleanupDeadline - Date.now())
        if (left <= 0) {
          if (cleanupFailure === undefined) {
            cleanupFailure = new Error(
              'Gameplay test timed out while releasing joystick input during cleanup; stop the emulator and retry.'
            )
          }
          break
        }
        try {
          await withTimeout(left, () => backend!.joystick({ port, action: 'release' }))
          heldJoystick.delete(port)
        } catch (error) {
          if (cleanupFailure === undefined) {
            cleanupFailure = new Error(
              sentence(
                `Gameplay test could not release joystick port ${port} during cleanup: ${errorMessage(error)}`
              ),
              { cause: error }
            )
          }
        }
      }
    }
    if (backend !== undefined && trackedCheckpointSaves.size > 0) {
      const entries = [...trackedCheckpointSaves]
      const settled = await waitForPromises(
        entries.map((entry) =>
          entry.promise.then(
            () => undefined,
            () => undefined
          )
        ),
        cleanupDeadline
      )
      if (!settled) {
        cleanupDeadline = Math.min(cleanupDeadline, Date.now())
        recordCleanupFailure(
          new Error(
            'Gameplay test timed out while waiting for late-completing checkpoint saves during cleanup; check the snapshots directory and retry.'
          )
        )
      }
    }
    if (
      backend !== undefined &&
      (trackedCheckpointSaves.size > 0 || lateCheckpointCleanups.size > 0)
    ) {
      for (const entry of [...trackedCheckpointSaves]) scheduleLateCheckpointCleanup(entry)
      if (lateCheckpointCleanups.size > 0) {
        const cleaned = await waitForPromises([...lateCheckpointCleanups], cleanupDeadline)
        if (!cleaned) {
          cleanupDeadline = Math.min(cleanupDeadline, Date.now())
          recordCleanupFailure(
            new Error(
              'Gameplay test timed out while deleting late-completing checkpoint snapshots during cleanup; check the snapshots directory and retry.'
            )
          )
        }
      }
    }
    if (backend !== undefined && createdCheckpoints.size > 0) {
      for (const name of [...createdCheckpoints].reverse()) {
        const left = cleanupDeadline - Date.now()
        if (left <= 0) {
          if (cleanupFailure === undefined) {
            cleanupFailure = new Error(
              'Gameplay test timed out while deleting checkpoint snapshots during cleanup; check the snapshots directory and retry.'
            )
          }
          break
        }
        try {
          await withTimeout(left, () => backend!.deleteCheckpoint(name))
          createdCheckpoints.delete(name)
        } catch (error) {
          if (cleanupFailure === undefined) {
            cleanupFailure = new Error(
              sentence(
                `Gameplay test could not delete checkpoint "${name}" during cleanup: ${errorMessage(error)}`
              ),
              { cause: error }
            )
          }
        }
      }
    }
    if (handle !== undefined) {
      const resume =
        request.target === 'primary' &&
        request.resume &&
        setupCompleted &&
        !fatalAbort &&
        lifecycleStatus !== 'timeout' &&
        lifecycleStatus !== 'cancelled' &&
        operationFailure === undefined &&
        cleanupFailure === undefined &&
        pendingProfileStarts.size === 0 &&
        !profilerActive
      const left = cleanupDeadline - Date.now()
      try {
        await withTimeout(left > 0 ? left : 1, () => handle!.cleanup({ resume }))
      } catch (error) {
        if (cleanupFailure === undefined) {
          cleanupFailure = new Error(
            sentence(
              error instanceof GameplayCleanupTimeoutError
                ? 'Gameplay test timed out while cleaning up the emulator session; stop the emulator and retry.'
                : request.target === 'isolated'
                  ? `Gameplay test could not stop the temporary emulator during cleanup: ${errorMessage(error)}`
                  : `Gameplay test could not leave the primary session in a clean stopped state: ${errorMessage(error)}`
            ),
            { cause: error }
          )
        }
      }
    }
  }

  if (operationFailure !== undefined) {
    throw wrappedError(operationFailure)
  }
  if (runDirectory === undefined) {
    throw new Error('Gameplay test did not create a report run directory; retry the run.')
  }
  if (!setupCompleted && outputFailureForLifecycle === undefined) {
    throw new Error('Gameplay test did not complete setup; retry the run.')
  }
  if (cleanupFailure !== undefined) {
    warnings.push(sentence(`Gameplay test cleanup failed: ${errorMessage(cleanupFailure)}`))
    if (lifecycleStatus !== 'timeout' && lifecycleStatus !== 'cancelled') {
      lifecycleStatus = 'failed'
    }
    failures.push({
      step: 0,
      stepIndex: -1,
      op: 'cleanup',
      kind: 'cleanup',
      message: sentence(`Gameplay test cleanup failed: ${errorMessage(cleanupFailure)}`)
    })
  }

  // Inline image selection, capped at four PNGs.
  const failureEntries = evidenceImages.filter((entry) => entry.kind !== 'capture')
  const captureEntries = evidenceImages.filter((entry) => entry.kind === 'capture')
  const totalStoredImages = evidenceImages.length
  let eligible: EvidenceImageEntry[]
  if (request.includeImages === 'none') {
    eligible = []
  } else if (request.includeImages === 'failures') {
    eligible = failures.length > 0 ? failureEntries : []
  } else {
    const inlineCaptures = captureEntries.filter((entry) => entry.allowInline !== false)
    eligible = failures.length > 0 ? [...failureEntries, ...inlineCaptures] : [...inlineCaptures]
  }
  const inlineImages: GameplayInlineImage[] = []
  let capWarningAdded = false
  for (const entry of eligible) {
    if (inlineImages.length >= MAX_INLINE_IMAGES) {
      if (!capWarningAdded) {
        warnings.push(
          `Gameplay inline images are capped at ${MAX_INLINE_IMAGES}; additional evidence images remain under reports/ and were omitted from __mcpImages.`
        )
        capWarningAdded = true
      }
      continue
    }
    if (entry.png.length > MAX_INLINE_IMAGE_BYTES) {
      warnings.push(
        `Gameplay evidence image "${entry.ref}" exceeds the 1 MiB inline limit and was omitted from __mcpImages; the file remains under reports/.`
      )
      continue
    }
    inlineImages.push({ data: entry.png.toString('base64'), mimeType: 'image/png' })
  }
  const imagesOmitted = inlineImages.length < totalStoredImages

  const scenarioName =
    compiled.name.length > 0 ? compiled.name : (request.name ?? request.reportName ?? 'scenario')
  const failure = outputFailureForLifecycle ?? failures[0]
  const partial = lifecycleStatus === 'timeout' || lifecycleStatus === 'cancelled'
  const ok =
    failures.length === 0 &&
    skipped.length === 0 &&
    !fatalAbort &&
    cleanupFailure === undefined &&
    lifecycleStatus === 'completed'
  const hostDurationMs = Math.max(0, Date.now() - startMs)
  const stepsTotal = compiled.schemaVersion === 1 ? compiled.steps.length : executedLeafSteps
  const resultBase: GameplayTestResult = {
    build: resolved.build,
    serverVersion: deps.serverVersion,
    target: request.target,
    machine: backend?.machine ?? resolved.machine,
    videoStandard: backend?.videoStandard ?? videoStandard,
    ok,
    status: lifecycleStatus,
    partial,
    scenario: {
      name: scenarioName,
      schemaVersion: compiled.schemaVersion,
      compiledSteps: compiled.compiledSteps,
      stepsTotal,
      stepsPassed,
      stepsFailed,
      stepsSkipped: skipped.length,
      retries: retryCount,
      ...(skipped.length > 0 ? { skipped } : {})
    },
    framesAdvanced,
    hostDurationMs,
    retries: retryCount,
    metadata,
    evidence,
    ...(metrics.length > 0 ? { metrics } : {}),
    ...(failure !== undefined ? { failure } : {}),
    ...(failures.length > 0 ? { failures } : {}),
    warnings: dedupe(warnings),
    imagesOmitted
  }
  const reportDir = runDirectory
  const reportCachePath = join(reportDir.runDir, 'report.json')
  const createdAt = nowFn().toISOString()
  const rawTitle =
    request.name ??
    (compiled.name.length > 0 ? compiled.name : undefined) ??
    request.reportName ??
    'gameplay scenario'
  const reportTitle = rawTitle.slice(0, 200)
  const reportManifestBase: ReportManifestCore = {
    schemaVersion: 1,
    kind: 'gameplay_test',
    tool: 'gameplay_test',
    runId: reportDir.runId,
    title: reportTitle,
    createdAt,
    serverVersion: deps.serverVersion,
    build: resultBase.build,
    machine: resultBase.machine,
    videoStandard: resultBase.videoStandard,
    status: resultBase.status as ReportStatus,
    ok: resultBase.ok,
    summary: {
      decision: resultBase.ok ? 'PASS' : 'FAIL',
      stepsPassed: resultBase.scenario.stepsPassed,
      stepsTotal: resultBase.scenario.stepsTotal,
      stepsFailed: resultBase.scenario.stepsFailed,
      stepsSkipped: resultBase.scenario.stepsSkipped,
      status: resultBase.status,
      partial: resultBase.partial
    },
    warnings: [...resultBase.warnings]
  }
  const reportPayloadBase: Record<string, unknown> = {
    target: resultBase.target,
    scenario: resultBase.scenario,
    framesAdvanced: resultBase.framesAdvanced,
    hostDurationMs: resultBase.hostDurationMs,
    evidence: resultBase.evidence,
    ...(resultBase.metrics !== undefined ? { metrics: resultBase.metrics } : {}),
    ...(resultBase.failure !== undefined ? { failure: resultBase.failure } : {}),
    ...(resultBase.failures !== undefined ? { failures: resultBase.failures } : {}),
    imagesOmitted: resultBase.imagesOmitted,
    partial: resultBase.partial,
    retries: resultBase.retries,
    metadata: resultBase.metadata
  }
  const deterministicHash = gameplayReportDeterministicHash({
    ...reportManifestBase,
    ...reportPayloadBase
  })
  const cachePayload: Record<string, unknown> = {
    ...reportPayloadBase,
    reportCachePath,
    reportPath: reportCachePath,
    deterministicHash
  }
  const assetsList = [...pendingAssets.entries()].map(([name, bytes]) => ({ name, bytes }))
  try {
    await writeFlatReportBundle(deps.store, {
      runId: reportDir.runId,
      manifest: reportManifestBase,
      payload: cachePayload,
      ...(assetsList.length > 0 ? { assets: assetsList } : {})
    })
  } catch (error) {
    throw new Error(
      `Could not write gameplay report under reports/: ${sentence(errorMessage(error))}`,
      { cause: error }
    )
  }
  let finalResult: GameplayTestResult = {
    ...resultBase,
    reportCachePath,
    reportPath: reportCachePath
  }
  if (exportTarget !== undefined) {
    const exportResult: GameplayTestResult = {
      ...resultBase,
      reportCachePath,
      reportPath: exportTarget,
      exportPath: exportTarget
    }
    const exportPayload: Record<string, unknown> = {
      ...reportPayloadBase,
      reportCachePath,
      reportPath: exportTarget,
      exportPath: exportTarget,
      deterministicHash
    }
    const exportReport = { ...reportManifestBase, ...exportPayload }
    try {
      await writeProjectReport(
        deps.projectDir,
        exportTarget,
        Buffer.from(`${JSON.stringify(exportReport, null, 2)}\n`, 'utf8'),
        request.exportPath as string
      )
    } catch (error) {
      await rm(reportDir.runDir, { recursive: true, force: true }).catch(() => undefined)
      throw error
    }
    finalResult = exportResult
  }
  return { result: finalResult, inlineImages }
}

function shotWidth(png: Buffer): number {
  try {
    return PNG.sync.read(png).width
  } catch {
    return 0
  }
}

function shotHeight(png: Buffer): number {
  try {
    return PNG.sync.read(png).height
  } catch {
    return 0
  }
}
