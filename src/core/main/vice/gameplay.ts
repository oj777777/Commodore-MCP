// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import type { Stats } from 'node:fs'
import { chmod, lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { PNG } from 'pngjs'
import type { ToolPermission } from '../../shared/ai'
import type { BuildIdentity, BuildResult, FrameBudgetMarker, MachineId } from '../../shared/types'
import { parseFrameBudgetMarker } from '../../shared/types'
import { C64_PALETTE } from '../../shared/c64/palette'
import { normaliseRegisters } from '../../shared/registers'
import type { ArtifactStore } from './artifacts'
import { evaluateAssertions, type MemoryAssertion } from './assertions'
import { validateBuildIdentityObject, verifyBuildArtifact, readBuildManifest } from './buildStore'
import { validateRegion, type Region } from './capture'
import type { ViceRegisterMap } from './client'
import {
  validateWaitCondition,
  type WaitCompare,
  type WaitCondition,
  type WaitForConditionResult,
  type WaitRegister
} from './conditions'
import {
  ViceControl,
  type JoystickOptions,
  type JoystickResult,
  type SnapshotInfo,
  type SnapshotLoadResult,
  type TimingSnapshot
} from './control'
import { diffPng } from './diff'
import {
  DEFAULT_FRAME_BUDGET_FRAMES,
  DEFAULT_FRAME_BUDGET_WARMUP,
  MAX_FRAME_BUDGET_CYCLES,
  MAX_FRAME_BUDGET_FRAMES,
  MAX_FRAME_BUDGET_RESERVED,
  MAX_FRAME_BUDGET_TIMEOUT_MS,
  MAX_FRAME_BUDGET_WARMUP,
  MIN_FRAME_BUDGET_CYCLES,
  MIN_FRAME_BUDGET_FRAMES,
  MIN_FRAME_BUDGET_WARMUP,
  resolveFrameBudgetMarker,
  runFrameBudget,
  type FrameBudgetRequest,
  type FrameBudgetResult,
  type FrameBudgetSession
} from './frameBudget'
import {
  MAX_KEYBOARD_MATRIX_FRAMES,
  MAX_KEYBOARD_MATRIX_KEYS,
  MAX_KEYBOARD_MATRIX_KEY_LENGTH,
  keyboardMatrixCapability
} from './keyboardMatrix'
import { machineProfile, type VideoStandard } from './machineProfiles'
import { parseProfileFlat, type ProfileRow } from './profiler'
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

const FILE_MODE = 0o600
const DIRECTORY_MODE = 0o700
const MAX_FRAME_ADVANCE_CHUNK = 1000
const CHECKPOINT_NAME_SUFFIXES = ['.vsf', '.json'] as const
const SHA256_PATTERN = /^[0-9a-f]{64}$/
const SAFE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const SAFE_KEY_PATTERN = /^[A-Za-z0-9_=:+\-.*]+$/
const MACHINES: ReadonlySet<string> = new Set(['c64', 'c128', 'vic20', 'pet', 'plus4'])
const VIDEO_STANDARDS: ReadonlySet<string> = new Set(['PAL', 'NTSC'])
const WAIT_COMPARES: ReadonlySet<string> = new Set([
  'eq',
  'ne',
  'lt',
  'lte',
  'gt',
  'gte',
  'changed'
])
const WAIT_REGISTERS: ReadonlySet<string> = new Set(['A', 'X', 'Y', 'SP', 'PC', 'FL'])
const RECURSIVE_OPS: ReadonlySet<string> = new Set([
  'gameplay_test',
  'batch_execute',
  'test_report'
])
const STEP_OPS = [
  'waitFrames',
  'waitUntil',
  'joystick',
  'keyboard',
  'capture',
  'assert',
  'assertUntil',
  'checkpoint',
  'restore',
  'measure',
  'endMeasure',
  'label'
] as const
const SNAPSHOT_MANIFEST_KEYS = new Set([
  'schema',
  'name',
  'file',
  'bytes',
  'sha256',
  'createdAt',
  'viceVersion',
  'machine',
  'model',
  'videoStandard',
  'projectDir',
  'labels',
  'build',
  'loadingMethod',
  'previousBuildId'
])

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

export interface GameplayTestRequest {
  name?: string
  target: GameplayTarget
  source?: GameplaySource
  buildId?: string
  snapshot?: string
  scenario: GameplayScenario | string
  maxFrames: number
  stopOnFailure: boolean
  resume: boolean
  includeImages: GameplayIncludeImages
  includeImage?: boolean
  reportName?: string
  exportPath?: string
}

export interface GameplaySkip {
  step: number
  stepIndex: number
  op: string
  reason: string
}

export interface GameplayFailure {
  step: number
  stepIndex: number
  op: string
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
  scenario: {
    name: string
    stepsTotal: number
    stepsPassed: number
    stepsFailed: number
    stepsSkipped: number
    skipped?: GameplaySkip[]
  }
  framesAdvanced: number
  hostDurationMs: number
  evidence: GameplayEvidence
  metrics?: GameplayMetricRecord[]
  failure?: GameplayFailure
  failures?: GameplayFailure[]
  warnings: string[]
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

export interface GameplaySnapshotManifest {
  schema: 1
  name: string
  file: string
  bytes: number
  sha256: string
  createdAt: string
  viceVersion: string
  machine: MachineId
  videoStandard: VideoStandard
  model?: string
  projectDir?: string
  build?: BuildIdentity
  loadingMethod?: 'prg' | 'hot_reload'
  previousBuildId?: string
}

export interface GameplaySnapshotDescriptor {
  ref: string
  path: string
  manifest: GameplaySnapshotManifest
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
  captureScreenshot(region?: Region): Promise<{ png: Buffer; width: number; height: number }>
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
  createSession?: () => ViceSession
  createBackend?: (
    context: GameplayBackendContext
  ) => Promise<GameplayBackendHandle> | GameplayBackendHandle
  keyboardCapability?: (machine: MachineId) => GameplayKeyboardCapability
  now?: () => Date
  newId?: () => string
  wallTimeoutMs?: number
  cleanupGraceMs?: number
}

class GameplayAbortError extends Error {
  readonly fatal = true
  constructor(message: string) {
    super(message)
    this.name = 'GameplayAbortError'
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
  top?: number
  samples?: number
  changedSamples?: number
  maxActiveVoices?: number
  previousSid?: Buffer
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

interface EvidenceImageEntry {
  path: string
  ref: string
  png: Buffer
  kind: 'capture' | 'failure' | 'diff'
  step: number
  name?: string
  allowInline?: boolean
}

interface MemoryRange {
  address: number
  end: number
  label?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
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

type RegexCharRange = readonly [number, number]

const REGEX_MAX_BOUNDED_REPEAT = 1000
const REGEX_MAX_VARIABLE_QUANTIFIERS = 8
const REGEX_DIGIT_RANGES: readonly RegexCharRange[] = [[0x30, 0x39]]
const REGEX_WORD_RANGES: readonly RegexCharRange[] = [
  [0x30, 0x39],
  [0x41, 0x5a],
  [0x5f, 0x5f],
  [0x61, 0x7a]
]
const REGEX_SPACE_RANGES: readonly RegexCharRange[] = [
  [0x09, 0x0d],
  [0x20, 0x20],
  [0xa0, 0xa0],
  [0x1680, 0x1680],
  [0x2000, 0x200a],
  [0x2028, 0x2029],
  [0x202f, 0x202f],
  [0x205f, 0x205f],
  [0x3000, 0x3000],
  [0xfeff, 0xfeff]
]
const REGEX_DOT_RANGES: readonly RegexCharRange[] = [
  [0x00, 0x09],
  [0x0b, 0x0c],
  [0x0e, 0x2027],
  [0x202a, 0xffff]
]

function normaliseRegexRanges(ranges: readonly RegexCharRange[]): RegexCharRange[] {
  const sorted = ranges
    .filter(([low, high]) => high >= low)
    .map(([low, high]): [number, number] => [low, high])
    .sort((left, right) => left[0] - right[0] || left[1] - right[1])
  const merged: Array<[number, number]> = []
  for (const [low, high] of sorted) {
    const last = merged[merged.length - 1]
    if (last !== undefined && low <= last[1] + 1) {
      if (high > last[1]) last[1] = high
    } else {
      merged.push([low, high])
    }
  }
  return merged
}

function complementRegexRanges(ranges: readonly RegexCharRange[]): RegexCharRange[] {
  const normalised = normaliseRegexRanges(ranges)
  const result: RegexCharRange[] = []
  let next = 0
  for (const [low, high] of normalised) {
    if (low > next) result.push([next, low - 1])
    next = Math.max(next, high + 1)
  }
  if (next <= 0xffff) result.push([next, 0xffff])
  return result
}

function regexRangesIntersect(
  left: readonly RegexCharRange[],
  right: readonly RegexCharRange[]
): boolean {
  let i = 0
  let j = 0
  while (i < left.length && j < right.length) {
    const [leftLow, leftHigh] = left[i] as RegexCharRange
    const [rightLow, rightHigh] = right[j] as RegexCharRange
    if (leftHigh < rightLow) i += 1
    else if (rightHigh < leftLow) j += 1
    else return true
  }
  return false
}

/**
 * Validate a user-supplied regular expression against a deliberately small,
 * provably backtracking-safe subset for bounded screen text. Supported syntax:
 * literals, `.`, anchors `^ $ \b \B`, character classes/ranges, escapes
 * `\d \D \w \W \s \S \n \r \t \f \v` and escaped punctuation, plain and
 * non-capturing groups, and quantifiers `* + ? {m} {m,n} {m,}` (optional lazy
 * `?`). Alternation, lookaround/named groups, backreferences, inline flags and
 * nested quantifiers are rejected. Bounded repeats are capped at 1000. At most
 * 8 variable-width quantifiers are allowed, and every pair of variable-width
 * quantifiers must have disjoint character sets (so `.*.*`, `a*a*` and
 * `.*a.*` are rejected while ordered non-overlapping patterns such as
 * `\d+\s+[A-Z]+` are allowed). Exact `{m}` repeats are deterministic. These
 * restrictions leave no ambiguous branching path for exponential backtracking
 * on the fixed 1000-character screen sample.
 */
export function validateSafeRegex(pattern: string): RegExp {
  if (
    typeof pattern !== 'string' ||
    pattern.length === 0 ||
    pattern.length > MAX_SCREEN_TEXT_REGEX_LENGTH
  ) {
    throw new Error(
      `Gameplay screenText regex must be a non-empty string of at most ${MAX_SCREEN_TEXT_REGEX_LENGTH} characters.`
    )
  }
  if (/[\0\r\n]/.test(pattern)) {
    throw new Error('Gameplay screenText regex must not contain NUL or newline characters.')
  }

  const unsafe = (detail: string): never => {
    throw new Error(
      `Gameplay screenText regex uses an unsafe ${detail} that could cause catastrophic backtracking (ReDoS); simplify it to the documented safe subset.`
    )
  }

  interface ParsedAtom {
    ranges: readonly RegexCharRange[]
    consuming: boolean
    anchor: boolean
    quantifiable: boolean
    groupHasQuantifier: boolean
  }

  interface ParsedSequence {
    ranges: readonly RegexCharRange[]
    consuming: boolean
    hasQuantifier: boolean
  }

  const variableQuantifiers: Array<{ ranges: readonly RegexCharRange[] }> = []
  let index = 0

  const parseEscape = (
    inClass: boolean
  ): { ranges?: readonly RegexCharRange[]; anchor?: boolean } => {
    if (index >= pattern.length) {
      throw new Error('Gameplay screenText regex ends with a dangling escape.')
    }
    const escaped = pattern[index] as string
    index += 1
    if (/[1-9]/.test(escaped)) {
      throw new Error('Gameplay screenText regex must not use backreferences.')
    }
    if (escaped === '0') {
      throw new Error('Gameplay screenText regex must not use octal or backreference escapes.')
    }
    if (escaped === 'd') return { ranges: REGEX_DIGIT_RANGES }
    if (escaped === 'D') return { ranges: complementRegexRanges(REGEX_DIGIT_RANGES) }
    if (escaped === 'w') return { ranges: REGEX_WORD_RANGES }
    if (escaped === 'W') return { ranges: complementRegexRanges(REGEX_WORD_RANGES) }
    if (escaped === 's') return { ranges: REGEX_SPACE_RANGES }
    if (escaped === 'S') return { ranges: complementRegexRanges(REGEX_SPACE_RANGES) }
    if (escaped === 'b' || escaped === 'B') {
      if (!inClass) return { anchor: true }
      if (escaped === 'b') return { ranges: [[0x08, 0x08]] }
      throw new Error('Gameplay screenText regex has an unsupported escape "\\B" in a class.')
    }
    const control: Record<string, number> = {
      n: 0x0a,
      r: 0x0d,
      t: 0x09,
      f: 0x0c,
      v: 0x0b
    }
    if (control[escaped] !== undefined) {
      const code = control[escaped] as number
      return { ranges: [[code, code]] }
    }
    if (/[A-Za-z]/.test(escaped)) {
      throw new Error(
        `Gameplay screenText regex escape "\\${escaped}" is not supported by the safe subset.`
      )
    }
    const code = escaped.charCodeAt(0)
    return { ranges: [[code, code]] }
  }

  const parseQuantifier = (): { exact: boolean } => {
    const char = pattern[index] as string
    let min: number
    let max: number | null
    if (char === '*') {
      index += 1
      min = 0
      max = null
    } else if (char === '+') {
      index += 1
      min = 1
      max = null
    } else if (char === '?') {
      index += 1
      min = 0
      max = 1
    } else {
      const match = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(index))
      if (!match) {
        throw new Error(
          'Gameplay screenText regex brace is not a valid bounded quantifier; escape a literal brace.'
        )
      }
      min = Number.parseInt(match[1] ?? '', 10)
      if (match[2] === undefined) {
        max = min
      } else if (match[2] === '') {
        max = null
      } else {
        max = Number.parseInt(match[2], 10)
      }
      if (
        !Number.isFinite(min) ||
        min > REGEX_MAX_BOUNDED_REPEAT ||
        (max !== null && (!Number.isFinite(max) || max > REGEX_MAX_BOUNDED_REPEAT))
      ) {
        throw new Error(
          `Gameplay screenText regex bounded repeats must be ${REGEX_MAX_BOUNDED_REPEAT} or less to stay bounded.`
        )
      }
      if (max !== null && max < min) {
        throw new Error(
          'Gameplay screenText regex has a repetition range whose maximum is below its minimum.'
        )
      }
      index += match[0].length
    }
    // Optional lazy modifier; it does not add another quantifier.
    if (pattern[index] === '?') index += 1
    return { exact: max !== null && max === min }
  }

  const parseCharacterClass = (): ParsedAtom => {
    index += 1
    let negate = false
    if (pattern[index] === '^') {
      negate = true
      index += 1
    }
    const ranges: RegexCharRange[] = []
    let first = true
    let closed = false
    while (index < pattern.length) {
      if (pattern[index] === ']') {
        if (first) {
          throw new Error(
            'Gameplay screenText regex character class must contain a character before "]"; escape a literal "]".'
          )
        }
        index += 1
        closed = true
        break
      }
      first = false
      let single: number | undefined
      let tokenRanges: readonly RegexCharRange[]
      if (pattern[index] === '\\') {
        index += 1
        const escaped = parseEscape(true)
        if (escaped.anchor || escaped.ranges === undefined) {
          throw new Error('Gameplay screenText regex has an unsupported character class escape.')
        }
        tokenRanges = escaped.ranges
        if (tokenRanges.length === 1 && tokenRanges[0]![0] === tokenRanges[0]![1]) {
          single = tokenRanges[0]![0]
        }
      } else {
        const code = pattern.charCodeAt(index)
        index += 1
        single = code
        tokenRanges = [[code, code]]
      }
      if (index < pattern.length && pattern[index] === '-' && pattern[index + 1] !== ']') {
        if (single === undefined) {
          throw new Error(
            'Gameplay screenText regex character class range must start with a single character.'
          )
        }
        index += 1
        let end: number
        if (pattern[index] === '\\') {
          index += 1
          const escaped = parseEscape(true)
          if (
            escaped.anchor ||
            escaped.ranges === undefined ||
            escaped.ranges.length !== 1 ||
            escaped.ranges[0]![0] !== escaped.ranges[0]![1]
          ) {
            throw new Error(
              'Gameplay screenText regex character class range must end with a single character.'
            )
          }
          end = escaped.ranges[0]![0]
        } else {
          if (index >= pattern.length) {
            throw new Error('Gameplay screenText regex has an unterminated character class.')
          }
          end = pattern.charCodeAt(index)
          index += 1
        }
        if (end < single) {
          throw new Error('Gameplay screenText regex character class range is out of order.')
        }
        ranges.push([single, end])
      } else {
        ranges.push(...tokenRanges)
      }
    }
    if (!closed) {
      throw new Error('Gameplay screenText regex has an unterminated character class.')
    }
    const resolved = negate ? complementRegexRanges(ranges) : normaliseRegexRanges(ranges)
    return {
      ranges: resolved,
      consuming: resolved.length > 0,
      anchor: false,
      quantifiable: true,
      groupHasQuantifier: false
    }
  }

  const parseAtom = (inGroup: boolean): ParsedAtom => {
    const char = pattern[index] as string
    if (char === '*' || char === '+' || char === '?' || char === '{') {
      throw new Error('Gameplay screenText regex has a quantifier with no single preceding atom.')
    }
    if (char === '^' || char === '$') {
      index += 1
      return {
        ranges: [],
        consuming: false,
        anchor: true,
        quantifiable: false,
        groupHasQuantifier: false
      }
    }
    if (char === '\\') {
      index += 1
      const escaped = parseEscape(false)
      if (escaped.anchor) {
        return {
          ranges: [],
          consuming: false,
          anchor: true,
          quantifiable: false,
          groupHasQuantifier: false
        }
      }
      const ranges = escaped.ranges ?? []
      return {
        ranges,
        consuming: ranges.length > 0,
        anchor: false,
        quantifiable: true,
        groupHasQuantifier: false
      }
    }
    if (char === '[') return parseCharacterClass()
    if (char === '.') {
      index += 1
      return {
        ranges: REGEX_DOT_RANGES,
        consuming: true,
        anchor: false,
        quantifiable: true,
        groupHasQuantifier: false
      }
    }
    if (char === '(') {
      index += 1
      if (pattern[index] === '?') {
        if (pattern[index + 1] !== ':') {
          throw new Error(
            'Gameplay screenText regex only supports plain and non-capturing groups; lookaround and named groups are not allowed.'
          )
        }
        index += 2
      }
      const body = parseSequence(true)
      if (pattern[index] !== ')') {
        throw new Error('Gameplay screenText regex has an unclosed group.')
      }
      index += 1
      return {
        ranges: body.ranges,
        consuming: body.consuming,
        anchor: false,
        quantifiable: true,
        groupHasQuantifier: body.hasQuantifier
      }
    }
    if (char === '|') {
      unsafe('alternation')
    }
    if (char === ')' && !inGroup) {
      throw new Error('Gameplay screenText regex has an unmatched closing parenthesis.')
    }
    index += 1
    const code = char.charCodeAt(0)
    return {
      ranges: [[code, code]],
      consuming: true,
      anchor: false,
      quantifiable: true,
      groupHasQuantifier: false
    }
  }

  function parseSequence(inGroup: boolean): ParsedSequence {
    let hasQuantifier = false
    let consuming = false
    const ranges: RegexCharRange[] = []
    for (;;) {
      if (index >= pattern.length) {
        if (inGroup) throw new Error('Gameplay screenText regex has an unclosed group.')
        break
      }
      const char = pattern[index] as string
      if (char === ')') {
        if (!inGroup) {
          throw new Error('Gameplay screenText regex has an unmatched closing parenthesis.')
        }
        break
      }
      if (char === '|') unsafe('alternation')
      const atom = parseAtom(inGroup)
      const next = pattern[index]
      if (next === '*' || next === '+' || next === '?' || next === '{') {
        if (!atom.quantifiable) {
          throw new Error('Gameplay screenText regex cannot quantify an anchor.')
        }
        if (atom.anchor || !atom.consuming) {
          throw new Error('Gameplay screenText regex cannot quantify an empty atom.')
        }
        if (atom.groupHasQuantifier) unsafe('nested quantifier')
        const quantifier = parseQuantifier()
        hasQuantifier = true
        if (!quantifier.exact) {
          if (variableQuantifiers.length >= REGEX_MAX_VARIABLE_QUANTIFIERS) {
            throw new Error(
              `Gameplay screenText regex uses more than ${REGEX_MAX_VARIABLE_QUANTIFIERS} variable quantifiers; simplify it to the safe subset.`
            )
          }
          variableQuantifiers.push({ ranges: atom.ranges })
        }
      }
      if (!atom.anchor) {
        consuming = true
        ranges.push(...atom.ranges)
      }
    }
    return {
      ranges: normaliseRegexRanges(ranges),
      consuming,
      hasQuantifier
    }
  }

  parseSequence(false)
  if (index !== pattern.length) {
    throw new Error('Gameplay screenText regex is invalid.')
  }
  for (let left = 0; left < variableQuantifiers.length; left += 1) {
    for (let right = left + 1; right < variableQuantifiers.length; right += 1) {
      if (
        regexRangesIntersect(variableQuantifiers[left]!.ranges, variableQuantifiers[right]!.ranges)
      ) {
        unsafe('set of overlapping quantifiers')
      }
    }
  }
  try {
    return new RegExp(pattern)
  } catch (error) {
    throw new Error(`Gameplay screenText regex is invalid: ${sentence(errorMessage(error))}`, {
      cause: error
    })
  }
}

export function decodeScreenCodes(bytes: Uint8Array): string {
  const lines: string[] = []
  for (let row = 0; row < 25; row += 1) {
    let line = ''
    for (let column = 0; column < 40; column += 1) {
      const index = row * 40 + column
      const code = index < bytes.length ? (bytes[index] ?? 0) : 32
      let char = ' '
      if (code === 0) char = '@'
      else if (code <= 26) char = String.fromCharCode(0x40 + code)
      else if (code === 27) char = '['
      else if (code === 28) char = '£'
      else if (code === 29) char = ']'
      else if (code === 30) char = '^'
      else if (code === 31) char = '_'
      else if (code >= 32 && code <= 63) char = String.fromCharCode(code)
      else if (code === 64) char = '@'
      else if (code >= 65 && code <= 90) char = String.fromCharCode(code + 32)
      else if (code === 91) char = '['
      else if (code === 92) char = '£'
      else if (code === 93) char = ']'
      else if (code === 94) char = '^'
      else if (code === 95) char = '_'
      line += char
    }
    lines.push(line.replace(/\s+$/, ''))
  }
  return lines.join('\n')
}

function normalizeWaitCondition(raw: unknown, label: string): GameplayWaitCondition {
  if (!isRecord(raw)) throw new Error(`${label} must be an object.`)
  const type = raw.type
  if (type === 'memory') {
    rejectUnknown(raw, ['type', 'address', 'size', 'compare', 'value'], label)
    const address = requireInteger(raw.address, `${label} address`, 0, 0xffff)
    if (raw.size !== 1 && raw.size !== 2) {
      throw new Error(`${label} size must be 1 or 2.`)
    }
    const compare = raw.compare
    if (typeof compare !== 'string' || !WAIT_COMPARES.has(compare)) {
      throw new Error(`${label} compare must be eq, ne, lt, lte, gt, gte or changed.`)
    }
    const condition: GameplayWaitCondition = {
      type: 'memory',
      address,
      size: raw.size,
      compare: compare as WaitCompare,
      ...(raw.value !== undefined
        ? {
            value: requireInteger(raw.value, `${label} value`, 0, raw.size === 1 ? 0xff : 0xffff)
          }
        : {})
    }
    try {
      validateWaitCondition(condition)
    } catch (error) {
      throw wrappedError(error)
    }
    return condition
  }
  if (type === 'register') {
    rejectUnknown(raw, ['type', 'register', 'compare', 'value'], label)
    const register = raw.register
    if (typeof register !== 'string' || !WAIT_REGISTERS.has(register)) {
      throw new Error(`${label} register must be one of A, X, Y, SP, PC or FL.`)
    }
    const compare = raw.compare
    if (typeof compare !== 'string' || !WAIT_COMPARES.has(compare)) {
      throw new Error(`${label} compare must be eq, ne, lt, lte, gt, gte or changed.`)
    }
    const condition: GameplayWaitCondition = {
      type: 'register',
      register: register as WaitRegister,
      compare: compare as WaitCompare,
      ...(raw.value !== undefined
        ? {
            value: requireInteger(raw.value, `${label} value`, 0, register === 'PC' ? 0xffff : 0xff)
          }
        : {})
    }
    try {
      validateWaitCondition(condition)
    } catch (error) {
      throw wrappedError(error)
    }
    return condition
  }
  if (type === 'raster') {
    rejectUnknown(raw, ['type', 'line', 'cycle'], label)
    const condition: GameplayWaitCondition = {
      type: 'raster',
      line: requireInteger(raw.line, `${label} line`, 0, 0xffff),
      ...(raw.cycle !== undefined
        ? { cycle: requireInteger(raw.cycle, `${label} cycle`, 0, 0xffff) }
        : {})
    }
    try {
      validateWaitCondition(condition)
    } catch (error) {
      throw wrappedError(error)
    }
    return condition
  }
  if (type === 'frame') {
    rejectUnknown(raw, ['type', 'frame'], label)
    const condition: GameplayWaitCondition = {
      type: 'frame',
      frame: requireInteger(raw.frame, `${label} frame`, 0, Number.MAX_SAFE_INTEGER)
    }
    return condition
  }
  if (type === 'expression') {
    rejectUnknown(raw, ['type', 'expression'], label)
    if (
      typeof raw.expression !== 'string' ||
      raw.expression.trim().length === 0 ||
      raw.expression.length > 255
    ) {
      throw new Error(`${label} expression must be a non-empty string of at most 255 characters.`)
    }
    const condition: GameplayWaitCondition = { type: 'expression', expression: raw.expression }
    try {
      validateWaitCondition(condition)
    } catch (error) {
      throw wrappedError(error)
    }
    return condition
  }
  throw new Error(`${label} type must be memory, register, raster, frame or expression.`)
}

function normalizeAssertion(raw: unknown, label: string): GameplayAssertion {
  if (!isRecord(raw)) throw new Error(`${label} must be an object.`)
  const kind = raw.kind
  if (kind === 'memory') {
    rejectUnknown(raw, ['kind', 'address', 'expected', 'mask', 'compare'], label)
    const address = requireInteger(raw.address, `${label} address`, 0, 0xffff)
    const expectedRaw = raw.expected
    let expected: number | number[]
    if (Array.isArray(expectedRaw)) {
      if (expectedRaw.length < 1 || expectedRaw.length > 4096) {
        throw new Error(`${label} expected sequence must contain 1 to 4096 bytes.`)
      }
      expected = expectedRaw.map((entry, index) =>
        requireInteger(entry, `${label} expected[${index}]`, 0, 0xff)
      )
    } else {
      expected = requireInteger(expectedRaw, `${label} expected`, 0, 0xff)
    }
    const mask =
      raw.mask !== undefined ? requireInteger(raw.mask, `${label} mask`, 0, 0xff) : undefined
    const compare = raw.compare === undefined ? 'eq' : raw.compare
    if (compare !== 'eq' && compare !== 'ne') {
      throw new Error(`${label} compare must be eq or ne.`)
    }
    if (Array.isArray(expected) && mask !== undefined) {
      throw new Error(
        `${label} cannot use mask with an expected sequence; mask one byte at a time.`
      )
    }
    const length = Array.isArray(expected) ? expected.length : 1
    if (address + length - 1 > 0xffff) {
      throw new Error(`${label} memory assertion exceeds $ffff; move the address or shorten it.`)
    }
    return {
      kind: 'memory',
      address,
      expected,
      ...(mask !== undefined ? { mask } : {}),
      ...(compare !== 'eq' ? { compare } : {})
    }
  }
  if (kind === 'register') {
    rejectUnknown(raw, ['kind', 'register', 'compare', 'value'], label)
    const register = raw.register
    if (typeof register !== 'string' || !['A', 'X', 'Y', 'SP', 'PC', 'FL'].includes(register)) {
      throw new Error(`${label} register must be one of A, X, Y, SP, PC or FL.`)
    }
    if (raw.compare !== 'eq' && raw.compare !== 'ne') {
      throw new Error(`${label} compare must be eq or ne.`)
    }
    const value = requireInteger(raw.value, `${label} value`, 0, register === 'PC' ? 0xffff : 0xff)
    return {
      kind: 'register',
      register: register as GameplayRegisterAssertion['register'],
      compare: raw.compare,
      value
    }
  }
  if (kind === 'screenText') {
    rejectUnknown(raw, ['kind', 'contains', 'regex'], label)
    const contains =
      raw.contains !== undefined
        ? requireString(raw.contains, `${label} contains`, MAX_SCREEN_TEXT_CONTAINS_LENGTH)
        : undefined
    const regex =
      raw.regex !== undefined
        ? requireString(raw.regex, `${label} regex`, MAX_SCREEN_TEXT_REGEX_LENGTH)
        : undefined
    if (contains === undefined && regex === undefined) {
      throw new Error(`${label} screenText requires contains or regex.`)
    }
    if (regex !== undefined) validateSafeRegex(regex)
    return {
      kind: 'screenText',
      ...(contains !== undefined ? { contains } : {}),
      ...(regex !== undefined ? { regex } : {})
    }
  }
  if (kind === 'pixel') {
    rejectUnknown(raw, ['kind', 'x', 'y', 'color'], label)
    return {
      kind: 'pixel',
      x: requireInteger(raw.x, `${label} x`, 0, 319),
      y: requireInteger(raw.y, `${label} y`, 0, 199),
      color: requireInteger(raw.color, `${label} color`, 0, 15)
    }
  }
  if (kind === 'symbol') {
    rejectUnknown(raw, ['kind', 'symbol', 'compare', 'value'], label)
    if (
      typeof raw.symbol !== 'string' ||
      raw.symbol.trim().length === 0 ||
      raw.symbol.length > 128 ||
      /[\0\r\n]/.test(raw.symbol)
    ) {
      throw new Error(
        `${label} symbol must be a non-empty single-line name of at most 128 characters.`
      )
    }
    if (raw.compare !== 'eq' && raw.compare !== 'ne') {
      throw new Error(`${label} compare must be eq or ne.`)
    }
    return {
      kind: 'symbol',
      symbol: raw.symbol,
      compare: raw.compare,
      value: requireInteger(raw.value, `${label} value`, 0, 0xffff)
    }
  }
  throw new Error(`${label} kind must be memory, register, screenText, pixel or symbol.`)
}

function normalizeRegion(raw: unknown, label: string): Region {
  if (!isRecord(raw)) throw new Error(`${label} must be an object.`)
  rejectUnknown(raw, ['x', 'y', 'width', 'height', 'scale'], label)
  const region: Region = {
    x: requireInteger(raw.x, `${label} x`, 0, 319),
    y: requireInteger(raw.y, `${label} y`, 0, 199),
    width: requireInteger(raw.width, `${label} width`, 1, 320),
    height: requireInteger(raw.height, `${label} height`, 1, 200),
    scale: requireInteger(raw.scale, `${label} scale`, 1, 8)
  }
  try {
    validateRegion(region)
  } catch (error) {
    throw wrappedError(error)
  }
  return region
}

function normalizeBudgetOptions(raw: unknown, label: string): GameplayBudgetMeasureOptions {
  if (raw === undefined) return {}
  if (!isRecord(raw)) throw new Error(`${label} must be an object.`)
  rejectUnknown(
    raw,
    [
      'frames',
      'warmupFrames',
      'marker',
      'markerPolicy',
      'budgetCycles',
      'reservedCycles',
      'boundaryLine',
      'perFrame',
      'includeWorstTrace'
    ],
    label
  )
  const result: GameplayBudgetMeasureOptions = {}
  if (raw.frames !== undefined) {
    result.frames = requireInteger(
      raw.frames,
      `${label}.frames`,
      MIN_FRAME_BUDGET_FRAMES,
      MAX_FRAME_BUDGET_FRAMES
    )
  }
  if (raw.warmupFrames !== undefined) {
    result.warmupFrames = requireInteger(
      raw.warmupFrames,
      `${label}.warmupFrames`,
      MIN_FRAME_BUDGET_WARMUP,
      MAX_FRAME_BUDGET_WARMUP
    )
  }
  if (raw.marker !== undefined) {
    try {
      result.marker = parseFrameBudgetMarker(raw.marker)
    } catch (error) {
      throw new Error(`${label}.marker is invalid: ${sentence(errorMessage(error))}`, {
        cause: error
      })
    }
  }
  if (raw.markerPolicy !== undefined) {
    if (raw.markerPolicy !== 'strict' && raw.markerPolicy !== 'tolerant') {
      throw new Error(`${label}.markerPolicy must be "strict" or "tolerant".`)
    }
    result.markerPolicy = raw.markerPolicy
  }
  if (raw.budgetCycles !== undefined) {
    result.budgetCycles = requireInteger(
      raw.budgetCycles,
      `${label}.budgetCycles`,
      MIN_FRAME_BUDGET_CYCLES,
      MAX_FRAME_BUDGET_CYCLES
    )
  }
  if (raw.reservedCycles !== undefined) {
    result.reservedCycles = requireInteger(
      raw.reservedCycles,
      `${label}.reservedCycles`,
      0,
      MAX_FRAME_BUDGET_RESERVED
    )
  }
  if (raw.boundaryLine !== undefined) {
    result.boundaryLine = requireInteger(raw.boundaryLine, `${label}.boundaryLine`, 1, 0xffff)
  }
  if (raw.perFrame !== undefined)
    result.perFrame = requireBoolean(raw.perFrame, `${label}.perFrame`)
  if (raw.includeWorstTrace !== undefined) {
    result.includeWorstTrace = requireBoolean(raw.includeWorstTrace, `${label}.includeWorstTrace`)
  }
  return result
}

function normalizeProfileOptions(raw: unknown, label: string): GameplayProfileMeasureOptions {
  if (raw === undefined) return {}
  if (!isRecord(raw)) throw new Error(`${label} must be an object.`)
  rejectUnknown(raw, ['top'], label)
  if (raw.top === undefined) return {}
  return { top: requireInteger(raw.top, `${label}.top`, 1, 500) }
}

function normalizeSidOptions(raw: unknown, label: string): Record<string, never> {
  if (raw === undefined) return {}
  if (!isRecord(raw)) throw new Error(`${label} must be an object.`)
  rejectUnknown(raw, [], label)
  return {}
}

function validateMeasurementStep(
  raw: Record<string, unknown>,
  label: string,
  stepNumber: number
): GameplayScenarioStep {
  rejectUnknown(raw, ['op', 'kind', 'name', 'options'], label)
  const kind = raw.kind
  if (kind !== 'budget' && kind !== 'profile' && kind !== 'sid') {
    throw new Error(`${label} kind must be budget, profile or sid.`)
  }
  const name = validateSafeFlatName(raw.name, `${label} name`, MAX_MEASURE_NAME_LENGTH)
  const optionsLabel = `${label} options`
  if (kind === 'budget') {
    return {
      op: 'measure',
      kind,
      name,
      ...(raw.options !== undefined
        ? { options: normalizeBudgetOptions(raw.options, optionsLabel) }
        : {})
    }
  }
  if (kind === 'profile') {
    return {
      op: 'measure',
      kind,
      name,
      ...(raw.options !== undefined
        ? { options: normalizeProfileOptions(raw.options, optionsLabel) }
        : {})
    }
  }
  void stepNumber
  return {
    op: 'measure',
    kind,
    name,
    ...(raw.options !== undefined
      ? { options: normalizeSidOptions(raw.options, optionsLabel) }
      : {})
  }
}

function validateStep(
  raw: unknown,
  index: number,
  state: { activeMeasure?: { name: string; kind: string } }
): GameplayScenarioStep {
  const stepNumber = index + 1
  const label = `Gameplay scenario step ${stepNumber}`
  if (!isRecord(raw)) throw new Error(`${label} must be an object.`)
  const op = raw.op
  if (typeof op !== 'string') throw new Error(`${label} is missing a supported op.`)
  if (RECURSIVE_OPS.has(op)) {
    throw new Error(
      `${label} uses recursive composite op "${op}", which is not allowed; gameplay_test, batch_execute and test_report cannot be scenario steps.`
    )
  }
  if (!(STEP_OPS as readonly string[]).includes(op)) {
    throw new Error(`${label} has unsupported op "${op}"; use ${STEP_OPS.join(', ')}.`)
  }
  if (op === 'waitFrames') {
    rejectUnknown(raw, ['op', 'count'], label)
    return {
      op,
      count: requireInteger(raw.count, `${label} count`, 1, MAX_FRAMES)
    }
  }
  if (op === 'waitUntil') {
    rejectUnknown(raw, ['op', 'condition', 'timeoutFrames'], label)
    return {
      op,
      condition: normalizeWaitCondition(raw.condition, `${label} condition`),
      timeoutFrames:
        raw.timeoutFrames === undefined
          ? DEFAULT_WAIT_FRAMES
          : requireInteger(raw.timeoutFrames, `${label} timeoutFrames`, 1, MAX_FRAMES)
    }
  }
  if (op === 'assertUntil') {
    rejectUnknown(raw, ['op', 'condition', 'timeoutFrames', 'message'], label)
    return {
      op,
      condition: normalizeWaitCondition(raw.condition, `${label} condition`),
      timeoutFrames:
        raw.timeoutFrames === undefined
          ? DEFAULT_WAIT_FRAMES
          : requireInteger(raw.timeoutFrames, `${label} timeoutFrames`, 1, MAX_FRAMES),
      ...(raw.message !== undefined
        ? { message: requireSingleLine(raw.message, `${label} message`, 1, MAX_LABEL_LENGTH) }
        : {})
    }
  }
  if (op === 'joystick') {
    rejectUnknown(
      raw,
      ['op', 'port', 'action', 'up', 'down', 'left', 'right', 'fire', 'frames'],
      label
    )
    const port = raw.port === undefined ? 2 : requireInteger(raw.port, `${label} port`, 1, 2)
    if (raw.action !== 'set' && raw.action !== 'press' && raw.action !== 'release') {
      throw new Error(`${label} joystick action must be "set", "press" or "release".`)
    }
    for (const flag of ['up', 'down', 'left', 'right', 'fire'] as const) {
      if (raw[flag] !== undefined && typeof raw[flag] !== 'boolean') {
        throw new Error(`${label} joystick ${flag} must be a boolean.`)
      }
    }
    const frames =
      raw.frames !== undefined
        ? requireInteger(raw.frames, `${label} joystick frames`, 1, MAX_JOYSTICK_FRAMES)
        : undefined
    if (raw.action === 'press' && frames === undefined) {
      throw new Error(
        `${label} joystick press requires frames between 1 and ${MAX_JOYSTICK_FRAMES}.`
      )
    }
    return {
      op,
      port: port as 1 | 2,
      action: raw.action,
      ...(raw.up !== undefined ? { up: raw.up as boolean } : {}),
      ...(raw.down !== undefined ? { down: raw.down as boolean } : {}),
      ...(raw.left !== undefined ? { left: raw.left as boolean } : {}),
      ...(raw.right !== undefined ? { right: raw.right as boolean } : {}),
      ...(raw.fire !== undefined ? { fire: raw.fire as boolean } : {}),
      ...(frames !== undefined ? { frames } : {})
    }
  }
  if (op === 'keyboard') {
    rejectUnknown(raw, ['op', 'action', 'keys', 'frames'], label)
    if (
      raw.action !== 'down' &&
      raw.action !== 'up' &&
      raw.action !== 'tap' &&
      raw.action !== 'release'
    ) {
      throw new Error(`${label} keyboard action must be "down", "up", "tap" or "release".`)
    }
    if (
      !Array.isArray(raw.keys) ||
      raw.keys.length < 1 ||
      raw.keys.length > MAX_KEYBOARD_MATRIX_KEYS
    ) {
      throw new Error(
        `${label} keyboard keys must contain 1-${MAX_KEYBOARD_MATRIX_KEYS} key names.`
      )
    }
    const keys: string[] = []
    const seen = new Set<string>()
    for (const entry of raw.keys) {
      if (
        typeof entry !== 'string' ||
        entry.length === 0 ||
        entry.length > MAX_KEYBOARD_MATRIX_KEY_LENGTH ||
        !SAFE_KEY_PATTERN.test(entry)
      ) {
        throw new Error(
          `${label} keyboard keys must be safe key names of at most ${MAX_KEYBOARD_MATRIX_KEY_LENGTH} characters.`
        )
      }
      if (seen.has(entry)) throw new Error(`${label} keyboard keys must not contain duplicates.`)
      seen.add(entry)
      keys.push(entry)
    }
    const frames =
      raw.frames !== undefined
        ? requireInteger(raw.frames, `${label} keyboard frames`, 1, MAX_KEYBOARD_MATRIX_FRAMES)
        : undefined
    return {
      op,
      action: raw.action,
      keys,
      ...(frames !== undefined ? { frames } : {})
    }
  }
  if (op === 'capture') {
    rejectUnknown(raw, ['op', 'name', 'region', 'includeImage'], label)
    return {
      op,
      name: validateSafeFlatName(raw.name, `${label} capture name`, MAX_CAPTURE_NAME_LENGTH),
      ...(raw.region !== undefined
        ? { region: normalizeRegion(raw.region, `${label} region`) }
        : {}),
      ...(raw.includeImage !== undefined
        ? { includeImage: requireBoolean(raw.includeImage, `${label} includeImage`) }
        : {})
    }
  }
  if (op === 'assert') {
    rejectUnknown(raw, ['op', 'assertion', 'message'], label)
    return {
      op,
      assertion: normalizeAssertion(raw.assertion, `${label} assertion`),
      ...(raw.message !== undefined
        ? { message: requireSingleLine(raw.message, `${label} message`, 1, MAX_LABEL_LENGTH) }
        : {})
    }
  }
  if (op === 'checkpoint') {
    rejectUnknown(raw, ['op', 'name'], label)
    return {
      op,
      name: validateSafeFlatName(
        raw.name,
        `${label} checkpoint name`,
        MAX_CHECKPOINT_NAME_LENGTH,
        CHECKPOINT_NAME_SUFFIXES
      )
    }
  }
  if (op === 'restore') {
    rejectUnknown(raw, ['op', 'name'], label)
    return {
      op,
      name: validateSafeFlatName(
        raw.name,
        `${label} restore name`,
        MAX_CAPTURE_NAME_LENGTH,
        CHECKPOINT_NAME_SUFFIXES
      )
    }
  }
  if (op === 'measure') {
    if (state.activeMeasure !== undefined) {
      throw new Error(
        `${label} cannot start measure "${String(raw.name)}" while measure "${state.activeMeasure.name}" is still open; call endMeasure first.`
      )
    }
    const step = validateMeasurementStep(raw, label, stepNumber)
    if (step.op !== 'measure') throw new Error(`${label} is not a measure step.`)
    state.activeMeasure = { name: step.name, kind: step.kind }
    return step
  }
  if (op === 'endMeasure') {
    rejectUnknown(raw, ['op', 'name'], label)
    const name = validateSafeFlatName(raw.name, `${label} endMeasure name`, MAX_MEASURE_NAME_LENGTH)
    if (state.activeMeasure === undefined) {
      throw new Error(`${label} endMeasure "${name}" has no matching open measure.`)
    }
    if (state.activeMeasure.name !== name) {
      throw new Error(
        `${label} endMeasure "${name}" does not match the open measure "${state.activeMeasure.name}".`
      )
    }
    state.activeMeasure = undefined
    return { op, name }
  }
  rejectUnknown(raw, ['op', 'text'], label)
  if (
    typeof raw.text !== 'string' ||
    raw.text.trim().length === 0 ||
    raw.text.length > MAX_LABEL_LENGTH ||
    /[\0\r\n]/.test(raw.text)
  ) {
    throw new Error(
      `Gameplay scenario step ${stepNumber} label text must be a non-empty single-line string of at most ${MAX_LABEL_LENGTH} characters.`
    )
  }
  return { op: 'label', text: raw.text }
}

export function parseGameplayScenario(raw: unknown): GameplayScenario {
  if (!isRecord(raw)) throw new Error('Gameplay scenario must be a JSON object.')
  rejectUnknown(raw, ['schemaVersion', 'name', 'steps'], 'Gameplay scenario')
  if (raw.schemaVersion !== GAMEPLAY_SCHEMA_VERSION) {
    throw new Error('Gameplay scenario schemaVersion must be 1.')
  }
  let name: string | undefined
  if (raw.name !== undefined) {
    name = requireSingleLine(raw.name, 'Gameplay scenario name', 1, 120)
  }
  if (!Array.isArray(raw.steps)) throw new Error('Gameplay scenario steps must be an array.')
  if (raw.steps.length > MAX_SCENARIO_STEPS) {
    throw new Error(`Gameplay scenario may contain at most ${MAX_SCENARIO_STEPS} steps.`)
  }
  const state: { activeMeasure?: { name: string; kind: string } } = {}
  const steps = raw.steps.map((entry, index) => validateStep(entry, index, state))
  if (state.activeMeasure !== undefined) {
    throw new Error(
      `Gameplay scenario measure "${state.activeMeasure.name}" has no matching endMeasure.`
    )
  }
  return {
    schemaVersion: 1,
    ...(name !== undefined ? { name } : {}),
    steps
  }
}

function validateSnapshotValue(raw: unknown, ref: string): GameplaySnapshotManifest {
  if (!isRecord(raw)) throw new Error(`Gameplay snapshot manifest for "${ref}" must be an object.`)
  const record = raw
  for (const key of Object.keys(record)) {
    if (!SNAPSHOT_MANIFEST_KEYS.has(key)) {
      throw new Error(`Gameplay snapshot manifest for "${ref}" has unknown field "${key}".`)
    }
  }
  const problems: string[] = []
  if (record.schema !== 1) problems.push('schema must be 1')
  if (typeof record.name !== 'string' || record.name.length === 0) {
    problems.push('name must be a non-empty string')
  }
  if (typeof record.file !== 'string' || record.file.length === 0) {
    problems.push('file must be a non-empty string')
  }
  if (!Number.isInteger(record.bytes) || (record.bytes as number) < 0) {
    problems.push('bytes must be a non-negative integer')
  }
  if (typeof record.sha256 !== 'string' || !SHA256_PATTERN.test(record.sha256)) {
    problems.push('sha256 must be 64 lowercase hex characters')
  }
  if (typeof record.createdAt !== 'string' || Number.isNaN(Date.parse(record.createdAt))) {
    problems.push('createdAt must be a valid ISO date')
  }
  if (typeof record.viceVersion !== 'string' || record.viceVersion.length === 0) {
    problems.push('viceVersion must be a non-empty string')
  }
  if (typeof record.machine !== 'string' || !MACHINES.has(record.machine)) {
    problems.push('machine must be a supported machine ID')
  }
  if (typeof record.videoStandard !== 'string' || !VIDEO_STANDARDS.has(record.videoStandard)) {
    problems.push('videoStandard must be PAL or NTSC')
  }
  if (
    record.model !== undefined &&
    (typeof record.model !== 'string' ||
      record.model.length === 0 ||
      record.model.length > 64 ||
      /[\0\r\n]/.test(record.model))
  ) {
    problems.push('model must be a short single-line string')
  }
  if (
    record.projectDir !== undefined &&
    (typeof record.projectDir !== 'string' || record.projectDir.length === 0)
  ) {
    problems.push('projectDir must be a non-empty string')
  }
  if (
    record.loadingMethod !== undefined &&
    record.loadingMethod !== 'prg' &&
    record.loadingMethod !== 'hot_reload'
  ) {
    problems.push('loadingMethod must be "prg" or "hot_reload"')
  }
  if (
    record.previousBuildId !== undefined &&
    (typeof record.previousBuildId !== 'string' || !SHA256_PATTERN.test(record.previousBuildId))
  ) {
    problems.push('previousBuildId must be 64 lowercase hex characters')
  }
  let build: BuildIdentity | undefined
  if (record.build !== undefined) {
    try {
      build = validateBuildIdentityObject(record.build, `Gameplay snapshot "${ref}" build`)
    } catch (error) {
      problems.push(`build is invalid: ${sentence(errorMessage(error)).replace(/\.$/, '')}`)
    }
  }
  if (problems.length > 0) {
    throw new Error(`Gameplay snapshot manifest for "${ref}" is invalid: ${problems.join('; ')}.`)
  }
  return {
    schema: 1,
    name: record.name as string,
    file: record.file as string,
    bytes: record.bytes as number,
    sha256: record.sha256 as string,
    createdAt: record.createdAt as string,
    viceVersion: record.viceVersion as string,
    machine: record.machine as MachineId,
    videoStandard: record.videoStandard as VideoStandard,
    ...(record.model !== undefined ? { model: record.model as string } : {}),
    ...(record.projectDir !== undefined ? { projectDir: record.projectDir as string } : {}),
    ...(build !== undefined ? { build } : {}),
    ...(record.loadingMethod !== undefined
      ? { loadingMethod: record.loadingMethod as 'prg' | 'hot_reload' }
      : {}),
    ...(record.previousBuildId !== undefined
      ? { previousBuildId: record.previousBuildId as string }
      : {})
  }
}

async function loadGameplayScenario(
  store: ArtifactStore,
  projectDir: string,
  scenarioInput: GameplayScenario | string
): Promise<{ scenario: GameplayScenario; sha256: string; source: 'inline' | 'path' }> {
  if (typeof scenarioInput !== 'string') {
    const scenario = parseGameplayScenario(scenarioInput)
    const text = JSON.stringify(scenario)
    if (Buffer.byteLength(text, 'utf8') > MAX_SCENARIO_BYTES) {
      throw new Error('Gameplay scenario exceeds the 1 MB limit.')
    }
    return { scenario, sha256: sha256Hex(text), source: 'inline' }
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
  return {
    scenario: parseGameplayScenario(parsed),
    sha256: sha256Hex(bytes),
    source: 'path'
  }
}

function parseGameplayTestRequest(raw: unknown): GameplayTestRequest {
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
      'exportPath'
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
  if (raw.scenario === undefined)
    throw new Error('Gameplay test requires a scenario object or path.')
  let scenario: GameplayScenario | string
  if (typeof raw.scenario === 'string') {
    scenario = requireString(raw.scenario, 'Gameplay test scenario path', 4096)
  } else {
    scenario = parseGameplayScenario(raw.scenario)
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
  const maxFrames =
    raw.maxFrames === undefined
      ? DEFAULT_MAX_FRAMES
      : requireInteger(raw.maxFrames, 'Gameplay test maxFrames', MIN_MAX_FRAMES, MAX_FRAMES)
  const stopOnFailure =
    raw.stopOnFailure === undefined
      ? true
      : requireBoolean(raw.stopOnFailure, 'Gameplay test stopOnFailure')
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
  const manifest = validateSnapshotValue(manifestValue, ref)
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
  return { ref, path: snapshotPath, manifest }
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
  const existing = await lstatIfExists(target)
  if (existing) {
    if (existing.isSymbolicLink()) {
      throw new Error(`Gameplay report export path "${label}" is a symlink, which is not allowed.`)
    }
    if (!existing.isFile()) {
      throw new Error(`Gameplay report export path "${label}" exists but is not a regular file.`)
    }
  }
  const root = resolve(projectDir)
  const parent = dirname(resolve(target))
  const rel = relative(root, parent)
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Gameplay report export path "${label}" is outside the project directory.`)
  }
  let current = root
  let nearestExisting = root
  if (rel !== '') {
    for (const part of rel.split(sep)) {
      current = join(current, part)
      const info = await lstatIfExists(current)
      if (!info) break
      if (info.isSymbolicLink()) {
        throw new Error(
          `Gameplay report export path "${label}" uses a symlink in its parent directory, which is not allowed.`
        )
      }
      if (!info.isDirectory()) {
        throw new Error(
          `Gameplay report export path "${label}" has a parent that is not a directory.`
        )
      }
      nearestExisting = current
    }
  }
  const rootReal = await realpath(root)
  const ancestorReal = await realpath(nearestExisting)
  const realRel = relative(rootReal, ancestorReal)
  if (realRel === '..' || realRel.startsWith(`..${sep}`) || isAbsolute(realRel)) {
    throw new Error(
      `Gameplay report export path "${label}" resolves outside the project directory.`
    )
  }
}

async function writeProjectReport(
  projectDir: string,
  target: string,
  data: Buffer,
  label: string
): Promise<void> {
  await preflightProjectReport(target, projectDir, label)
  const parent = dirname(target)
  await mkdir(parent, { recursive: true, mode: DIRECTORY_MODE })
  const temporary = `${target}.tmp-${randomUUID()}`
  try {
    await writeFile(temporary, data, { mode: FILE_MODE, flag: 'wx' })
    await chmod(temporary, FILE_MODE).catch(() => undefined)
    await rename(temporary, target)
    await chmod(target, FILE_MODE).catch(() => undefined)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined)
    throw new Error(
      `Could not write gameplay report export "${label}": ${sentence(errorMessage(error))}`,
      {
        cause: error
      }
    )
  }
}

function slugify(value: string | undefined): string {
  if (value === undefined) return 'scenario'
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 32)
  return slug.length > 0 ? slug : 'scenario'
}

async function createRunDirectory(
  store: ArtifactStore,
  label: string | undefined,
  now: Date,
  newId: (() => string) | undefined
): Promise<{ runId: string; runDir: string; refPrefix: string }> {
  const reportsDir = join(store.root, 'reports')
  const existing = await lstatIfExists(reportsDir)
  if (existing) {
    if (existing.isSymbolicLink()) {
      throw new Error('The reports artifact directory uses a symlink, which is not allowed.')
    }
    if (!existing.isDirectory()) {
      throw new Error('The reports artifact path exists but is not a directory.')
    }
  } else {
    await mkdir(reportsDir, { recursive: true, mode: DIRECTORY_MODE })
    await chmod(reportsDir, DIRECTORY_MODE).catch(() => undefined)
  }
  await assertNoSymlinkPath(store.root, reportsDir, 'The reports artifact directory')
  const pad2 = (value: number): string => value.toString().padStart(2, '0')
  const date = `${now.getUTCFullYear()}${pad2(now.getUTCMonth() + 1)}${pad2(now.getUTCDate())}`
  const time = `${pad2(now.getUTCHours())}${pad2(now.getUTCMinutes())}${pad2(now.getUTCSeconds())}`
  const slug = slugify(label)
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const rawSuffix = newId ? newId() : randomUUID().replaceAll('-', '').slice(0, 8)
    const suffix =
      String(rawSuffix)
        .replace(/[^A-Za-z0-9]/g, '')
        .slice(0, 12) || randomUUID().slice(0, 8)
    const runId = `gameplay-${slug}-${date}-${time}-${suffix}`.slice(0, 120)
    const runDir = join(reportsDir, runId)
    try {
      await mkdir(runDir, { mode: DIRECTORY_MODE })
      await chmod(runDir, DIRECTORY_MODE).catch(() => undefined)
      return { runId, runDir, refPrefix: `reports/${runId}` }
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== 'EEXIST') throw error
    }
  }
  throw new Error('Could not create a unique gameplay report folder under reports/.')
}

async function writeRunFile(
  runDir: string,
  relativePath: string,
  data: Buffer
): Promise<{ path: string; bytes: number; sha256: string }> {
  if (
    relativePath.length === 0 ||
    relativePath.includes('\0') ||
    isAbsolute(relativePath) ||
    relativePath.split(/[\\/]+/).includes('..')
  ) {
    throw new Error(`Gameplay evidence path "${relativePath}" is outside the run folder.`)
  }
  const target = resolve(runDir, relativePath)
  if (!isWithin(runDir, target)) {
    throw new Error(`Gameplay evidence path "${relativePath}" is outside the run folder.`)
  }
  const parent = dirname(target)
  const parentInfo = await lstatIfExists(parent)
  if (parentInfo) {
    if (parentInfo.isSymbolicLink() || !parentInfo.isDirectory()) {
      throw new Error(`Gameplay evidence directory for "${relativePath}" is not a safe directory.`)
    }
  } else {
    await mkdir(parent, { recursive: true, mode: DIRECTORY_MODE })
  }
  const temporary = join(parent, `.${basename(target)}.tmp-${randomUUID()}`)
  try {
    await writeFile(temporary, data, { mode: FILE_MODE, flag: 'wx' })
    await chmod(temporary, FILE_MODE).catch(() => undefined)
    await rename(temporary, target)
    await chmod(target, FILE_MODE).catch(() => undefined)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined)
    throw error
  }
  return { path: target, bytes: data.length, sha256: sha256Hex(data) }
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
  return {
    machine: context.machine,
    videoStandard: context.videoStandard,
    labels: context.labels,
    timing: () => control.timing(),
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
    advanceFrames: async (count, timeoutMs) => {
      const left = timeoutMs ?? Math.max(1, context.wallDeadline - Date.now())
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
      return { framesAdvanced: advance.framesAdvanced, to: advance.to }
    },
    joystick: (options) => control.joystick(options),
    captureScreenshot: async (region) => {
      if (region !== undefined) {
        const captured = await control.captureRegion(region)
        return { png: captured.png, width: captured.width, height: captured.height }
      }
      const png = decodeScreenshotDataUrl(await session.refreshScreenshot())
      try {
        const decoded = PNG.sync.read(png)
        return { png, width: decoded.width, height: decoded.height }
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
      const vic = await control.vicState()
      if (!vic.supported) {
        throw new Error(`Screen text is not available on ${context.machine}.`)
      }
      const bytes = await session.readMemoryBank('ram', vic.screenAddress, vic.screenAddress + 999)
      return decodeScreenCodes(bytes)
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
        setCheckpoint: (options) => session.setCheckpoint(options),
        setCondition: (checkpoint, expression) => session.setCondition(checkpoint, expression),
        removeBreakpoint: (checkpoint) => session.removeBreakpoint(checkpoint),
        waitForStop: (timeoutMs) => session.waitForStop(timeoutMs),
        run: () => session.run(),
        textCommand: (command, timeoutMs, options) =>
          session.textCommand(command, timeoutMs, options)
      }
      return runFrameBudget(
        { ...request, target: 'primary' },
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
    if (session.state === 'running') {
      await session.pause()
    }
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
        if (resume) {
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
        if (runAddress !== undefined) {
          await waitForGameplayEntryStop(session, entryCheckpoint, context.wallDeadline)
        }
        await session.removeBreakpoint(entryCheckpoint)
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

function collectMemoryRanges(
  scenario: GameplayScenario,
  build: BuildIdentity
): { ranges: MemoryRange[]; warnings: string[] } {
  const warnings: string[] = []
  const ranges: MemoryRange[] = []
  const seen = new Set<string>()
  const add = (range: MemoryRange): boolean => {
    const key = `${range.address}-${range.end}`
    if (seen.has(key)) return false
    const total = ranges.reduce((sum, entry) => sum + (entry.end - entry.address + 1), 0)
    if (ranges.length >= MAX_MEMORY_DUMP_RANGES) {
      warnings.push(`Failure memory dumps are capped at ${MAX_MEMORY_DUMP_RANGES} ranges.`)
      return false
    }
    if (total + (range.end - range.address + 1) > MAX_MEMORY_DUMP_BYTES) {
      warnings.push('Failure memory dumps are capped at 128 KiB; later ranges were omitted.')
      return false
    }
    seen.add(key)
    ranges.push(range)
    return true
  }
  for (const [index, step] of scenario.steps.entries()) {
    if (step.op !== 'assert' || step.assertion.kind !== 'memory') continue
    const length = Array.isArray(step.assertion.expected) ? step.assertion.expected.length : 1
    add({
      address: step.assertion.address,
      end: step.assertion.address + length - 1,
      label: `assertion step ${index + 1}`
    })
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
  return `expression ${condition.expression}`
}

function excerpt(text: string, max = 200): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  return collapsed.length > max ? `${collapsed.slice(0, max - 3)}...` : collapsed
}

export async function runGameplayTest(
  rawRequest: unknown,
  deps: GameplayTestDeps
): Promise<GameplayRunOutcome> {
  const request = parseGameplayTestRequest(rawRequest)
  if (!deps.permissions.has('emulator-control')) throw new Error(EMULATOR_CONTROL_MESSAGE)
  const loaded = await loadGameplayScenario(deps.store, deps.projectDir, request.scenario)
  const scenario = loaded.scenario

  // Dynamic permission + export-target preflight before any session or emulator side effect.
  if (request.snapshot !== undefined && !deps.permissions.has('emulator-write')) {
    throw new Error(SNAPSHOT_WRITE_MESSAGE)
  }
  for (const step of scenario.steps) {
    if (step.op === 'checkpoint' && !deps.permissions.has('emulator-write')) {
      throw new Error(CHECKPOINT_WRITE_MESSAGE)
    }
    if (step.op === 'restore' && !deps.permissions.has('emulator-write')) {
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
  const warnings: string[] = []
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
  for (const step of scenario.steps) {
    if (step.op === 'checkpoint') {
      declaredCheckpoints.add(step.name)
    } else if (step.op === 'restore' && !declaredCheckpoints.has(step.name)) {
      const snapshot = await resolveGameplaySnapshot(
        deps.store,
        deps.projectDir,
        step.name,
        `Gameplay test restore snapshot "${step.name}"`
      )
      const snapshotWarnings = checkSnapshotContext(
        snapshot,
        {
          build: resolved.build,
          videoStandard,
          ...(model !== undefined ? { model } : {})
        },
        `Gameplay test restore snapshot "${step.name}"`
      )
      warnings.push(...snapshotWarnings)
    }
  }

  // Budget measures require a marker before any emulator work begins.
  for (const [index, step] of scenario.steps.entries()) {
    if (step.op !== 'measure' || step.kind !== 'budget') continue
    const marker = step.options?.marker ?? deps.configMarker
    if (marker === undefined) {
      throw new Error(
        `Gameplay test budget measure at step ${index + 1} requires a marker; pass options.marker or configure testing.frameBudget.marker in commodore-studio.json.`
      )
    }
    try {
      const parsedMarker = parseFrameBudgetMarker(marker)
      resolveFrameBudgetMarker(parsedMarker, resolved.labels)
    } catch (error) {
      throw new Error(
        `Gameplay test budget marker at step ${index + 1} is invalid: ${sentence(errorMessage(error))}`,
        { cause: error }
      )
    }
  }

  const nowFn = deps.now ?? (() => new Date())
  const startedAt = nowFn()
  const startMs = Date.now()
  const wallTimeoutMs = deps.wallTimeoutMs ?? GAMEPLAY_WALL_BUDGET_MS
  const cleanupGraceMs = deps.cleanupGraceMs ?? GAMEPLAY_CLEANUP_GRACE_MS
  const deadline = startMs + wallTimeoutMs
  const wallMessage = (detail: string): string =>
    `Gameplay test wall-clock safety budget of ${wallTimeoutMs} ms exceeded while ${detail}; reduce frames or simplify the scenario and retry.`
  const runBounded = async <T>(operation: () => Promise<T>, detail: string): Promise<T> => {
    const left = deadline - Date.now()
    if (left <= 0) throw new GameplayAbortError(wallMessage(detail))
    const promise = operation()
    promise.catch(() => undefined)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new GameplayAbortError(wallMessage(detail))),
            Math.max(1, Math.ceil(left))
          )
        })
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  const runPrefixSeed = (deps.newId ? String(deps.newId()) : randomUUID()).replace(
    /[^A-Za-z0-9]/g,
    ''
  )
  const checkpointPrefix = `gameplay-${runPrefixSeed.slice(-8) || randomUUID().slice(0, 8)}-`

  let handle: GameplayBackendHandle | undefined
  let backend: GameplayBackend | undefined
  let runDirectory: { runId: string; runDir: string; refPrefix: string } | undefined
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
    scenario.steps.map((_step, index) => `failure-step-${index + 1}.png`)
  )
  const memoryRanges = collectMemoryRanges(scenario, resolved.build)
  warnings.push(...memoryRanges.warnings)
  let activeMeasure: ActiveMeasure | undefined
  let profilerActive = false
  let initialScreenshot: Buffer | undefined
  let framesAdvanced = 0
  let stepsPassed = 0
  let stepsFailed = 0
  let failureEvidenceCaptured = 0
  let fatalAbort = false
  let stoppedLoop = false
  let needsAlign = false
  let setupCompleted = false
  let cleanupFailure: Error | undefined
  let cleanupStarted = false
  let cleanupDeadline = Number.POSITIVE_INFINITY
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
    preserveMessage = false
  ): GameplayFailure => ({
    step: stepNumber,
    stepIndex,
    op,
    message: preserveMessage ? message.trim() : sentence(message),
    ...(expected !== undefined ? { expected } : {}),
    ...(actual !== undefined ? { actual } : {}),
    ...(details !== undefined ? { details } : {})
  })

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
    const runDir = runDirectory.runDir
    const refPrefix = runDirectory.refPrefix
    const graceMs = Math.max(200, Math.min(cleanupGraceMs, 2_000))
    let failurePng: Buffer | undefined
    try {
      const shot = await withTimeout(graceMs, () => backend!.captureScreenshot())
      failurePng = shot.png
      const fileName = `failure-step-${stepNumber}.png`
      const stored = await withTimeout(graceMs, () =>
        writeRunFile(runDir, `screenshots/${fileName}`, shot.png)
      )
      const entry: GameplayScreenshotEvidence = {
        step: stepNumber,
        kind: 'failure',
        name: `failure-step-${stepNumber}`,
        path: stored.path,
        ref: `${refPrefix}/screenshots/${fileName}`,
        bytes: stored.bytes,
        sha256: stored.sha256,
        width: shot.width,
        height: shot.height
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
      warnings.push(
        `Failure screenshot unavailable at step ${stepNumber}: ${sentence(errorMessage(error))}`
      )
    }
    if (failurePng !== undefined && initialScreenshot === undefined) {
      warnings.push(
        `Failure diff unavailable at step ${stepNumber}: the initial reference screenshot was not captured.`
      )
    }
    if (failurePng !== undefined && initialScreenshot !== undefined) {
      try {
        const diff = await diffPng(initialScreenshot, failurePng, 0, true)
        if (diff.diffPng !== undefined) {
          const fileName = `failure-step-${stepNumber}-diff.png`
          const stored = await withTimeout(graceMs, () =>
            writeRunFile(runDir, `diffs/${fileName}`, diff.diffPng as Buffer)
          )
          const png = diff.diffPng
          const entry: GameplayDiffEvidence = {
            step: stepNumber,
            kind: 'failure-diff',
            path: stored.path,
            ref: `${refPrefix}/diffs/${fileName}`,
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
        warnings.push(
          `Failure diff unavailable at step ${stepNumber}: ${sentence(errorMessage(error))}`
        )
      }
    }
    try {
      failure.registers = await withTimeout(graceMs, () => backend!.registers())
    } catch (error) {
      warnings.push(
        `Failure registers unavailable at step ${stepNumber}: ${sentence(errorMessage(error))}`
      )
    }
    if (backend.textAvailable()) {
      try {
        const trace = await withTimeout(graceMs * 2, () => backend!.executionTrace(50))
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
        const stored = await withTimeout(graceMs, () =>
          writeRunFile(runDir, `traces/${fileName}`, bytes)
        )
        evidence.traces.push({
          step: stepNumber,
          kind: 'cpu-history',
          path: stored.path,
          ref: `${refPrefix}/traces/${fileName}`,
          bytes: stored.bytes,
          sha256: stored.sha256,
          count: trace.count
        })
      } catch (error) {
        warnings.push(
          `CPU history trace (chis) unavailable at step ${stepNumber}: ${sentence(errorMessage(error))}`
        )
      }
    } else {
      warnings.push(
        `CPU history trace (chis) unavailable at step ${stepNumber}: the VICE text monitor is unavailable.`
      )
    }
    for (const range of memoryRanges.ranges) {
      if (evidence.memoryDumps.length >= 64) {
        warnings.push('Failure memory dump count is capped at 64 files.')
        break
      }
      try {
        const bytes = await withTimeout(graceMs * 2, () =>
          backend!.readMemory(range.address, range.end)
        )
        if (bytes.length !== range.end - range.address + 1) {
          throw new Error(
            `memory read returned ${bytes.length} bytes for ${range.end - range.address + 1} requested`
          )
        }
        const fileName = `step-${stepNumber}-${range.address.toString(16).padStart(4, '0')}-${range.end.toString(16).padStart(4, '0')}.bin`
        const stored = await withTimeout(graceMs, () =>
          writeRunFile(runDir, `memory/${fileName}`, bytes)
        )
        evidence.memoryDumps.push({
          step: stepNumber,
          ...(range.label !== undefined ? { label: range.label } : {}),
          address: range.address,
          end: range.end,
          length: bytes.length,
          bytes: stored.bytes,
          path: stored.path,
          ref: `${refPrefix}/memory/${fileName}`,
          sha256: stored.sha256
        })
      } catch (error) {
        warnings.push(
          `Failure memory dump unavailable for $${range.address.toString(16).padStart(4, '0')}-$${range.end.toString(16).padStart(4, '0')}: ${sentence(errorMessage(error))}`
        )
      }
    }
    if (evidence.snapshot === undefined) {
      const fileName = `failure-step-${stepNumber}.vsf`
      const target = resolve(runDir, `snapshots/${fileName}`)
      const temporary = resolve(
        runDir,
        `snapshots/.failure-step-${stepNumber}-${randomUUID().slice(0, 12)}.tmp.vsf`
      )
      try {
        if (!isWithin(runDir, target) || !isWithin(runDir, temporary)) {
          throw new Error('failure snapshot path escapes the run folder')
        }
        await mkdir(dirname(target), { recursive: true, mode: DIRECTORY_MODE })
        await withTimeout(graceMs * 2, () => backend!.dumpSnapshot(temporary))
        const info = await lstatIfExists(temporary)
        if (!info || info.isSymbolicLink() || !info.isFile() || info.size === 0) {
          throw new Error('VICE did not write a non-empty failure snapshot')
        }
        try {
          await chmod(temporary, FILE_MODE)
        } catch (error) {
          if (process.platform !== 'win32') throw error
        }
        await rename(temporary, target)
        try {
          await chmod(target, FILE_MODE)
        } catch (error) {
          if (process.platform !== 'win32') throw error
        }
        const bytes = await readFile(target)
        if (bytes.length === 0 || bytes.length !== info.size) {
          throw new Error('VICE wrote an incomplete failure snapshot')
        }
        evidence.snapshot = {
          step: stepNumber,
          path: target,
          ref: `${refPrefix}/snapshots/${fileName}`,
          bytes: bytes.length,
          sha256: sha256Hex(bytes)
        }
      } catch (error) {
        await rm(temporary, { force: true }).catch(() => undefined)
        await rm(target, { force: true }).catch(() => undefined)
        warnings.push(
          `Failure snapshot unavailable at step ${stepNumber}: ${sentence(errorMessage(error))}`
        )
      }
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
          `${framesAdvanced} frames already advanced and ${count} more were requested; increase maxFrames (up to ${MAX_FRAMES}) or shorten the scenario.`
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
          wallMessage(`advancing ${count} frames at step ${stepIndex + 1} (${op})`)
        )
      }
      const beforeChunk = await runBounded(
        () => backend!.timing(),
        `reading timing before advancing ${chunk} frames at step ${stepIndex + 1} (${op})`
      )
      const left = deadline - Date.now()
      if (left <= 0) {
        throw new GameplayAbortError(
          wallMessage(`advancing ${count} frames at step ${stepIndex + 1} (${op})`)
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

  const conditionValue = async (condition: GameplayWaitCondition): Promise<number | string> => {
    if (backend === undefined) throw new Error('Gameplay backend is not ready.')
    if (condition.type === 'memory') {
      const bytes = await runBounded(
        () => backend!.readMemory(condition.address, condition.address + condition.size - 1),
        `reading memory for condition at $${condition.address.toString(16)}`
      )
      const low = bytes[0] ?? 0
      const high = bytes[1] ?? 0
      return condition.size === 1 ? low : low + high * 256
    }
    if (condition.type === 'register') {
      const registers = normaliseRegisters(
        await runBounded(() => backend!.registers(), `reading registers for condition`)
      )
      const values: Record<WaitRegister, number> = {
        A: registers.a,
        X: registers.x,
        Y: registers.y,
        SP: registers.sp,
        PC: registers.pc,
        FL: registers.flags
      }
      return values[condition.register]
    }
    const timing = await runBounded(() => backend!.timing(), 'reading timing for condition')
    if (condition.type === 'raster') return timing.rasterLine * 1000 + timing.rasterCycle
    if (condition.type === 'frame') return timing.frame
    return 0
  }

  const waitForPrimitiveCondition = async (
    condition: Extract<GameplayWaitCondition, { type: 'raster' | 'expression' }>,
    timeoutFrames: number,
    stepIndex: number,
    op: string
  ): Promise<boolean> => {
    if (backend === undefined) throw new Error('Gameplay backend is not ready.')
    const remainingMax = request.maxFrames - framesAdvanced
    if (remainingMax <= 0) {
      throw new GameplayAbortError(
        `Gameplay test maxFrames ${request.maxFrames} exceeded at step ${stepIndex + 1} (${op}) while waiting for ${describeCondition(condition)}; increase maxFrames (up to ${MAX_FRAMES}) or shorten the scenario.`
      )
    }
    const frameBudget = Math.min(timeoutFrames, remainingMax)
    const wallLeft = deadline - Date.now()
    if (wallLeft <= 0) {
      throw new GameplayAbortError(
        wallMessage(`waiting for ${describeCondition(condition)} at step ${stepIndex + 1} (${op})`)
      )
    }
    const hz = profile.refreshHz ?? 50
    const timeoutMs = Math.max(
      1,
      Math.min(wallLeft, Math.max(1, Math.ceil((frameBudget * 1000) / hz)))
    )
    const before = await runBounded(
      () => backend!.timing(),
      `reading timing before waiting for ${describeCondition(condition)}`
    )
    let result: WaitForConditionResult
    try {
      result = await runBounded(
        () => backend!.waitCondition(condition, timeoutMs),
        `waiting for ${describeCondition(condition)} at step ${stepIndex + 1} (${op})`
      )
    } catch (error) {
      if (error instanceof GameplayAbortError) throw error
      if (/foreign checkpoint/i.test(errorMessage(error))) {
        throw new GameplayAbortError(sentence(errorMessage(error)))
      }
      throw error
    }
    const advanced = waitFrameProgress(before, result.position)
    framesAdvanced += advanced
    if (result.breakpoint !== undefined) {
      throw new GameplayAbortError(
        `Gameplay test stopped on a foreign checkpoint at PC $${result.breakpoint.pc.toString(16).padStart(4, '0')}; remove other breakpoints and watchpoints before retrying.`
      )
    }
    if (framesAdvanced > request.maxFrames) {
      throw new GameplayAbortError(
        `Gameplay test maxFrames ${request.maxFrames} exceeded at step ${stepIndex + 1} (${op}) while waiting for ${describeCondition(condition)}; ${framesAdvanced} frames have been advanced; increase maxFrames (up to ${MAX_FRAMES}) or shorten the scenario.`
      )
    }
    if (result.conditionMet) return true
    if (result.timedOut) {
      if (remainingMax < timeoutFrames) {
        throw new GameplayAbortError(
          `Gameplay test maxFrames ${request.maxFrames} exceeded at step ${stepIndex + 1} (${op}) while waiting for ${describeCondition(condition)}; increase maxFrames (up to ${MAX_FRAMES}) or shorten the scenario.`
        )
      }
      return false
    }
    return false
  }

  const conditionMet = async (
    condition: GameplayWaitCondition,
    initial: number | undefined
  ): Promise<boolean> => {
    const value = await conditionValue(condition)
    if (condition.type === 'memory' || condition.type === 'register') {
      if (condition.compare === 'changed') {
        return typeof value === 'number' && initial !== undefined && value !== initial
      }
      return (
        typeof value === 'number' &&
        compareWaitValues(value, condition.compare, condition.value as number)
      )
    }
    if (condition.type === 'frame') {
      return typeof value === 'number' && value >= condition.frame
    }
    return false
  }

  const waitForConditionFrames = async (
    condition: GameplayWaitCondition,
    timeoutFrames: number,
    stepIndex: number,
    op: string
  ): Promise<boolean> => {
    if (condition.type === 'raster' || condition.type === 'expression') {
      return waitForPrimitiveCondition(condition, timeoutFrames, stepIndex, op)
    }
    let initial: number | undefined
    if (
      (condition.type === 'memory' || condition.type === 'register') &&
      condition.compare === 'changed'
    ) {
      const value = await conditionValue(condition)
      if (typeof value === 'number') initial = value
    }
    for (let consumed = 0; ; consumed += 1) {
      if (await conditionMet(condition, initial)) return true
      if (consumed >= timeoutFrames) return false
      await advanceBy(1, stepIndex, op)
    }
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

  const executeStep = async (
    step: GameplayScenarioStep,
    stepIndex: number
  ): Promise<
    | { status: 'passed' }
    | { status: 'skipped'; reason: string }
    | {
        status: 'failed'
        message?: string
        expected?: unknown
        actual?: unknown
        details?: Record<string, unknown>
      }
  > => {
    if (backend === undefined) throw new Error('Gameplay backend is not ready.')
    if (step.op === 'waitFrames') {
      await advanceBy(step.count, stepIndex, step.op)
      return { status: 'passed' }
    }
    if (step.op === 'waitUntil' || step.op === 'assertUntil') {
      let met: boolean
      try {
        met = await waitForConditionFrames(step.condition, step.timeoutFrames, stepIndex, step.op)
      } catch (error) {
        if (error instanceof GameplayAbortError) throw error
        if (/foreign checkpoint/i.test(errorMessage(error))) {
          throw new GameplayAbortError(sentence(errorMessage(error)))
        }
        throw error
      }
      if (met) return { status: 'passed' }
      const defaultMessage =
        step.op === 'assertUntil'
          ? `Assertion condition timed out after ${step.timeoutFrames} frames at step ${stepIndex + 1} (${describeCondition(step.condition)}).`
          : `WaitUntil condition timed out after ${step.timeoutFrames} frames at step ${stepIndex + 1} (${describeCondition(step.condition)}).`
      return {
        status: 'failed',
        message:
          step.op === 'assertUntil' && step.message !== undefined ? step.message : defaultMessage,
        details: { condition: step.condition, timeoutFrames: step.timeoutFrames }
      }
    }
    if (step.op === 'joystick') {
      const port = step.port
      if (step.action === 'press') {
        const count = step.frames as number
        if (framesAdvanced + count > request.maxFrames) {
          throw new GameplayAbortError(
            `Gameplay test maxFrames ${request.maxFrames} exceeded at step ${stepIndex + 1} (joystick); ${framesAdvanced} frames already advanced and ${count} more were requested; increase maxFrames (up to ${MAX_FRAMES}) or shorten the scenario.`
          )
        }
        const flags = {
          ...(step.up !== undefined ? { up: step.up } : {}),
          ...(step.down !== undefined ? { down: step.down } : {}),
          ...(step.left !== undefined ? { left: step.left } : {}),
          ...(step.right !== undefined ? { right: step.right } : {}),
          ...(step.fire !== undefined ? { fire: step.fire } : {})
        }
        await runBounded(
          () => backend!.joystick({ port, action: 'set', ...flags }),
          `pressing joystick port ${port} at step ${stepIndex + 1}`
        )
        heldJoystick.add(port)
        let advanceError: unknown
        try {
          await advanceBy(count, stepIndex, step.op)
        } catch (error) {
          advanceError = error
        }
        let releaseError: unknown
        try {
          await runBounded(
            () => backend!.joystick({ port, action: 'release' }),
            `releasing joystick port ${port} at step ${stepIndex + 1}`
          )
          heldJoystick.delete(port)
        } catch (error) {
          releaseError = error
        }
        if (advanceError !== undefined) throw advanceError
        if (releaseError !== undefined) throw releaseError
        return { status: 'passed' }
      }
      await runBounded(
        () => backend!.joystick(step),
        `${step.action} joystick port ${port} at step ${stepIndex + 1}`
      )
      if (step.action === 'release') {
        heldJoystick.delete(port)
      } else {
        const mask =
          (step.up === true ? 1 : 0) +
          (step.down === true ? 2 : 0) +
          (step.left === true ? 4 : 0) +
          (step.right === true ? 8 : 0) +
          (step.fire === true ? 16 : 0)
        if (mask !== 0) heldJoystick.add(port)
        else heldJoystick.delete(port)
      }
      return { status: 'passed' }
    }
    if (step.op === 'keyboard') {
      const capability =
        deps.keyboardCapability?.(backend.machine) ?? keyboardMatrixCapability(backend.machine)
      if (!capability.supported) {
        const reason =
          capability.reason ??
          `Keyboard matrix input is unavailable on ${backend.machine} for this VICE backend.`
        warnings.push(`Keyboard step ${stepIndex + 1} skipped: ${sentence(reason)}`)
        return { status: 'skipped', reason }
      }
      if (typeof backend.keyboardAction !== 'function') {
        return {
          status: 'failed',
          message: `Keyboard step ${stepIndex + 1} failed: the selected backend reports keyboard support but exposes no keyboard action method.`
        }
      }
      const keys = step.keys
      if (step.action === 'down') {
        await runBounded(
          () => backend!.keyboardAction!('down', keys),
          `pressing keyboard keys at step ${stepIndex + 1}`
        )
        for (const key of keys) heldKeys.add(key)
        return { status: 'passed' }
      }
      if (step.action === 'up' || step.action === 'release') {
        await runBounded(
          () => backend!.keyboardAction!(step.action === 'up' ? 'up' : 'release', keys),
          `releasing keyboard keys at step ${stepIndex + 1}`
        )
        for (const key of keys) heldKeys.delete(key)
        return { status: 'passed' }
      }
      const frames = step.frames ?? 1
      if (framesAdvanced + frames > request.maxFrames) {
        throw new GameplayAbortError(
          `Gameplay test maxFrames ${request.maxFrames} exceeded at step ${stepIndex + 1} (keyboard); ${framesAdvanced} frames already advanced and ${frames} more were requested; increase maxFrames (up to ${MAX_FRAMES}) or shorten the scenario.`
        )
      }
      await runBounded(
        () => backend!.keyboardAction!('down', keys),
        `pressing keyboard keys at step ${stepIndex + 1}`
      )
      for (const key of keys) heldKeys.add(key)
      let advanceError: unknown
      try {
        await advanceBy(frames, stepIndex, step.op)
      } catch (error) {
        advanceError = error
      }
      let releaseError: unknown
      try {
        await runBounded(
          () => backend!.keyboardAction!('release', keys),
          `releasing keyboard keys at step ${stepIndex + 1}`
        )
        for (const key of keys) heldKeys.delete(key)
      } catch (error) {
        releaseError = error
      }
      if (advanceError !== undefined) throw advanceError
      if (releaseError !== undefined) throw releaseError
      return { status: 'passed' }
    }
    if (step.op === 'capture') {
      const shot = await runBounded(
        () => backend!.captureScreenshot(step.region),
        `capturing "${step.name}" at step ${stepIndex + 1}`
      )
      let fileName = `${step.name}.png`
      if (usedCaptureNames.has(fileName) || reservedScreenshotNames.has(fileName)) {
        let suffix = stepIndex + 1
        do {
          fileName = `${step.name}-${suffix}.png`
          suffix += 1
        } while (usedCaptureNames.has(fileName) || reservedScreenshotNames.has(fileName))
      }
      usedCaptureNames.add(fileName)
      const stored = await writeRunFile(runDirectory!.runDir, `screenshots/${fileName}`, shot.png)
      const timing = await runBounded(() => backend!.timing(), 'reading frame for capture metadata')
      const entry: GameplayScreenshotEvidence = {
        step: stepIndex + 1,
        kind: 'capture',
        name: step.name,
        path: stored.path,
        ref: `${runDirectory!.refPrefix}/screenshots/${fileName}`,
        bytes: stored.bytes,
        sha256: stored.sha256,
        width: shot.width,
        height: shot.height,
        frame: timing.frame
      }
      evidence.screenshots.push(entry)
      evidenceImages.push({
        path: stored.path,
        ref: entry.ref,
        png: shot.png,
        kind: 'capture',
        step: stepIndex + 1,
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
      let entry: PendingCheckpointSave | undefined
      try {
        await runBounded(
          () => {
            const promise = backend!.saveCheckpoint(prefixed)
            const pending: PendingCheckpointSave = {
              displayName: step.name,
              prefixed,
              promise,
              settled: false,
              succeeded: false,
              lateCleanupScheduled: false
            }
            entry = pending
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
          },
          `saving checkpoint "${step.name}" at step ${stepIndex + 1}`
        )
      } catch (error) {
        if (entry !== undefined) scheduleLateCheckpointCleanup(entry)
        throw error
      }
      const completed = entry
      if (completed !== undefined) trackedCheckpointSaves.delete(completed)
      checkpointMap.set(step.name, prefixed)
      return { status: 'passed' }
    }
    if (step.op === 'restore') {
      const internal = checkpointMap.get(step.name)
      if (internal === undefined && declaredCheckpointNames.has(step.name)) {
        return {
          status: 'failed',
          message: `Restore "${step.name}" at step ${stepIndex + 1} cannot fall back to an external snapshot because the earlier checkpoint step with that name did not complete successfully; fix the checkpoint step or use a distinct external snapshot name.`
        }
      }
      const loaded = await runBounded(
        () =>
          internal !== undefined
            ? backend!.loadSnapshot({ name: internal })
            : backend!.loadSnapshot({ name: step.name }),
        `restoring snapshot "${step.name}" at step ${stepIndex + 1}`
      )
      if (loaded.warnings.length > 0) warnings.push(...loaded.warnings)
      needsAlign = true
      return { status: 'passed' }
    }
    if (step.op === 'measure') {
      if (step.kind === 'budget') {
        const options = step.options ?? {}
        const frames = options.frames ?? DEFAULT_FRAME_BUDGET_FRAMES
        const warmupFrames = options.warmupFrames ?? DEFAULT_FRAME_BUDGET_WARMUP
        const totalWindows = warmupFrames + 1 + frames
        if (framesAdvanced + totalWindows > request.maxFrames) {
          throw new GameplayAbortError(
            `Gameplay test maxFrames ${request.maxFrames} exceeded at step ${stepIndex + 1} (measure budget); ${framesAdvanced} frames already advanced and the measurement needs ${totalWindows} more; increase maxFrames (up to ${MAX_FRAMES}) or shorten the scenario.`
          )
        }
        const marker = options.marker ?? deps.configMarker
        if (marker === undefined) {
          throw new Error(
            `Gameplay test budget measure at step ${stepIndex + 1} requires a marker; pass options.marker or configure testing.frameBudget.marker in commodore-studio.json.`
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
          markerSource: options.marker !== undefined ? 'request' : 'project-config',
          markerPolicy: options.markerPolicy ?? 'strict',
          ...(options.budgetCycles !== undefined ? { budgetCycles: options.budgetCycles } : {}),
          reservedCycles: options.reservedCycles ?? 0,
          ...(options.boundaryLine !== undefined ? { boundaryLine: options.boundaryLine } : {}),
          perFrame: options.perFrame ?? true,
          includeWorstTrace: options.includeWorstTrace ?? false,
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
            `measuring frame budget "${step.name}" at step ${stepIndex + 1}`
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
          await runBounded(
            () => {
              profilerActive = true
              start = beginProfileStart()
              return start.promise
            },
            `starting profile measure "${step.name}" at step ${stepIndex + 1}`
          )
          activeMeasure = {
            name: step.name,
            kind: 'profile',
            available: true,
            startFrames: framesAdvanced,
            startCycles: startTiming.cycles,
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
          message: `EndMeasure "${step.name}" at step ${stepIndex + 1} does not match an open measure.`
        }
      }
      const measure = activeMeasure
      activeMeasure = undefined
      if (measure.kind === 'budget') {
        if (measure.pendingMetric !== undefined) metrics.push(measure.pendingMetric)
        return { status: 'passed' }
      }
      if (measure.kind === 'profile') {
        if (!measure.available) {
          metrics.push({
            name: measure.name,
            kind: 'profile',
            available: false,
            reason: measure.reason ?? 'profile measurement is unavailable'
          })
          return { status: 'passed' }
        }
        let flatOutput: string | undefined
        let failureReason: string | undefined
        try {
          flatOutput = await runBounded(
            () => backend!.profileFlat(measure.top ?? 50),
            `reading profile measure "${measure.name}" at step ${stepIndex + 1}`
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
          metrics.push({ name: measure.name, kind: 'profile', available: false, reason })
          return { status: 'passed' }
        }
        try {
          const rows = parseProfileFlat(flatOutput)
          const symbolIndex = new SymbolIndex(backend.labels)
          const programStart = resolved.build.loadAddress
          const programEnd = programStart + Math.max(0, resolved.build.payloadLength - 1)
          for (const row of rows) {
            if (row.address < programStart || row.address > programEnd) continue
            const symbol = symbolIndex.nearest(row.address)
            if (symbol !== undefined) {
              row.symbol = symbol.name
              row.offset = symbol.offset ?? 0
            }
          }
          const parsed = parseProfileRoutines(rows, measure.top ?? 50)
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
          metrics.push({
            name: measure.name,
            kind: 'profile',
            available: true,
            frames,
            totalCycles,
            profiledCycles: parsed.profiledCycles,
            routineCount: parsed.routineCount,
            routines: parsed.routines
          })
        } catch (error) {
          if (error instanceof GameplayAbortError) throw error
          const reason = sentence(errorMessage(error))
          warnings.push(`Profile measure "${measure.name}" is unavailable: ${reason}`)
          metrics.push({ name: measure.name, kind: 'profile', available: false, reason })
        }
        return { status: 'passed' }
      }
      if (!measure.available) {
        metrics.push({
          name: measure.name,
          kind: 'sid',
          available: false,
          reason: measure.reason ?? 'SID measurement is unavailable'
        })
        return { status: 'passed' }
      }
      metrics.push({
        name: measure.name,
        kind: 'sid',
        available: true,
        method: 'frame-boundary-register-sampling',
        resolution: 'frame-boundary',
        samples: measure.samples ?? 0,
        changedSamples: measure.changedSamples ?? 0,
        maxActiveVoices: measure.maxActiveVoices ?? 0,
        frames: framesAdvanced - measure.startFrames
      })
      return { status: 'passed' }
    }
    if (step.op === 'label') return { status: 'passed' }
    return {
      status: 'failed',
      message: `Unsupported gameplay scenario op at step ${stepIndex + 1}.`
    }
  }

  let operationFailure: unknown
  try {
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
    await runBounded(
      () => backend!.align(Math.max(1, deadline - Date.now())),
      'aligning the emulator to a frame boundary'
    )
    runDirectory = await createRunDirectory(
      deps.store,
      request.reportName ?? request.name ?? scenario.name,
      startedAt,
      deps.newId
    )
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
    setupCompleted = true

    for (let index = 0; index < scenario.steps.length; index += 1) {
      const step = scenario.steps[index] as GameplayScenarioStep
      const stepNumber = index + 1
      if (stoppedLoop) {
        skipped.push({
          step: stepNumber,
          stepIndex: index,
          op: step.op,
          reason: fatalAbort
            ? `scenario aborted after a fatal error: ${failures[failures.length - 1]?.message ?? 'aborted'}`
            : 'not run after earlier failure because stopOnFailure is true'
        })
        continue
      }
      if (Date.now() >= deadline) {
        const failure = buildFailure(
          stepNumber,
          index,
          step.op,
          wallMessage(`executing step ${stepNumber} (${step.op})`)
        )
        failures.push(failure)
        stepsFailed += 1
        fatalAbort = true
        stoppedLoop = true
        await captureFailureEvidence(failure, index)
        continue
      }
      let outcome:
        | { status: 'passed' }
        | { status: 'skipped'; reason: string }
        | {
            status: 'failed'
            message?: string
            expected?: unknown
            actual?: unknown
            details?: Record<string, unknown>
          }
      try {
        outcome = await executeStep(step, index)
      } catch (error) {
        const message = sentence(errorMessage(error))
        const fatal =
          error instanceof GameplayAbortError ||
          /foreign checkpoint|wall-clock safety budget|frame stepping timed out|did not stop within|unexpected stop/i.test(
            errorMessage(error)
          ) ||
          (error instanceof Error &&
            /maxFrames/i.test(errorMessage(error)) &&
            /exceeded/i.test(errorMessage(error)))
        const failure = buildFailure(stepNumber, index, step.op, message)
        failures.push(failure)
        stepsFailed += 1
        if (fatal) fatalAbort = true
        if (fatal || request.stopOnFailure) stoppedLoop = true
        await captureFailureEvidence(failure, index)
        continue
      }
      if (outcome.status === 'passed') {
        stepsPassed += 1
        continue
      }
      if (outcome.status === 'skipped') {
        skipped.push({
          step: stepNumber,
          stepIndex: index,
          op: step.op,
          reason: outcome.reason
        })
        continue
      }
      const customMessage =
        (step.op === 'assert' || step.op === 'assertUntil') &&
        step.message !== undefined &&
        outcome.message === step.message
      const failure = buildFailure(
        stepNumber,
        index,
        step.op,
        outcome.message ?? `Gameplay scenario step ${stepNumber} (${step.op}) failed.`,
        outcome.expected,
        outcome.actual,
        outcome.details,
        customMessage
      )
      failures.push(failure)
      stepsFailed += 1
      if (request.stopOnFailure) stoppedLoop = true
      await captureFailureEvidence(failure, index)
    }
  } catch (error) {
    operationFailure = error
  } finally {
    cleanupStarted = true
    cleanupDeadline = Date.now() + cleanupGraceMs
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
  if (!setupCompleted || backend === undefined || runDirectory === undefined) {
    throw new Error('Gameplay test did not complete setup; retry the run.')
  }
  if (cleanupFailure !== undefined) {
    warnings.push(sentence(`Gameplay test cleanup failed: ${errorMessage(cleanupFailure)}`))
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

  const scenarioName = scenario.name ?? request.name ?? 'scenario'
  const failure = failures[0]
  let ok = failures.length === 0 && skipped.length === 0 && !fatalAbort
  if (cleanupFailure !== undefined) {
    ok = false
    if (failures.length === 0) {
      failures.push({
        step: 0,
        stepIndex: -1,
        op: 'cleanup',
        message: sentence(`Gameplay test cleanup failed: ${errorMessage(cleanupFailure)}`)
      })
    }
  }
  const hostDurationMs = Math.max(0, Date.now() - startMs)
  const resultBase: GameplayTestResult = {
    build: resolved.build,
    serverVersion: deps.serverVersion,
    target: request.target,
    machine: backend.machine,
    videoStandard: backend.videoStandard,
    ok,
    scenario: {
      name: scenarioName,
      stepsTotal: scenario.steps.length,
      stepsPassed,
      stepsFailed,
      stepsSkipped: skipped.length,
      ...(skipped.length > 0 ? { skipped } : {})
    },
    framesAdvanced,
    hostDurationMs,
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
  const reportFor = (result: GameplayTestResult): string =>
    `${JSON.stringify({ schemaVersion: 1, tool: 'gameplay_test', runId: reportDir.runId, createdAt, ...result }, null, 2)}\n`
  const cacheReport = reportFor({ ...resultBase, reportCachePath, reportPath: reportCachePath })
  try {
    await writeRunFile(reportDir.runDir, 'report.json', Buffer.from(cacheReport, 'utf8'))
  } catch (error) {
    throw new Error(
      `Could not write gameplay report under reports/: ${sentence(errorMessage(error))}`,
      {
        cause: error
      }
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
    try {
      await writeProjectReport(
        deps.projectDir,
        exportTarget,
        Buffer.from(reportFor(exportResult), 'utf8'),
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
