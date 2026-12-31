// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import type { Stats } from 'node:fs'
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  unlink
} from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { BuildIdentity, BuildResult, FrameBudgetMarker, MachineId, ResolvedEntry } from '../../shared/types'
import { parseFrameBudgetMarker } from '../../shared/types'
import { canonicalJson, computeLabelsSha256, validateLabels } from '../build/identity'
import { entryAddressForBuild, entryAddressForBuildTarget } from '../build/entryPoint'

import type { ArtifactStore } from './artifacts'
import { validateBuildIdentityObject, verifyBuildArtifact, readBuildManifest } from './buildStore'
import { artifactTempName, preflightProjectPath, writeProjectExport } from './projectExport'
import type { CheckpointOptions, ViceInfo, ViceRegisterMap, ViceResource } from './client'
import { rasterCondition } from './conditions'
import {
  createOwnedCheckpoint,
  deleteOwnedCheckpoint,
  supportsRunToEntry,
  type InternalCheckpointOwner
} from './checkpoints'
import {
  analyzeFrameBudget,
  resolveFrameBudgetMarker,
  type FrameBudgetMarkerEvent
} from './frameBudget'
import { FrameStepper, type FrameAdvanceResult, type FrameHost, type FrameStop } from './frames'
import { frameBoundaryFor, machineProfile, type VideoStandard } from './machineProfiles'
import {
  mergeProfileAttributions,
  parseProfileWithAttribution,
  type ProfileAttribution,
  type ProfileContextRow,
  type ProfileParseOptions,
  type ProfileRow
} from './profiler'
import {
  DEFAULT_UNSUPPORTED_KEYBOARD,
  KEYBOARD_MATRIX_UNAVAILABLE_MESSAGE,
  executeReplay,
  readReplayArtifact,
  type InputReplay,
  type ReplayKeyboardBackend,
  type ReplayRuntime
} from './replay'
import type { StopInfo, ViceSessionStartOptions } from './session'
import { SymbolIndex } from './symbols'
import type { TimingSnapshot } from './control'

export const MIN_PERFORMANCE_FRAMES = 1
export const MAX_PERFORMANCE_FRAMES = 3600
export const DEFAULT_PERFORMANCE_FRAMES = 120
export const MIN_PERFORMANCE_WARMUP = 0
export const MAX_PERFORMANCE_WARMUP = 120
export const DEFAULT_PERFORMANCE_WARMUP = 2
export const DEFAULT_FRAME_BUDGET_REGRESSION_PERCENT = 5
export const DEFAULT_TOTAL_CYCLES_REGRESSION_PERCENT = 5
export const DEFAULT_MAX_OVERRUN_FRAMES_DELTA = 0
export const MAX_PERFORMANCE_NAME_LENGTH = 48
export const MAX_PERFORMANCE_SCENARIO_BYTES = 1024 * 1024
export const MAX_PERFORMANCE_SCENARIO_STEPS = 1000
export const MAX_PROFILE_ROUTINES = 100
export const MAX_PROFILE_PER_FRAME_ROWS = 32
export const MAX_PROFILE_PER_FRAME_ROUTINES = 50
export const PERFORMANCE_CLEANUP_GRACE_MS = 10_000
export const MAX_PERFORMANCE_TIMEOUT_MS = 120_000
const PERFORMANCE_TIMEOUT_FLOOR_MS = 10_000
const PERFORMANCE_TIMEOUT_FACTOR = 2
const PERFORMANCE_TIMEOUT_MARGIN_MS = 10_000
const DIRECTORY_MODE = 0o700
const SHA256_PATTERN = /^[0-9a-f]{64}$/
const SAFE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const MAX_MANIFEST_BYTES = 16 * 1024 * 1024
const MACHINES: ReadonlySet<MachineId> = new Set(['c64', 'c128', 'vic20', 'pet', 'plus4'])
const VIDEO_STANDARDS: ReadonlySet<VideoStandard> = new Set(['PAL', 'NTSC'])
const METRIC_NAMES = ['frameBudget', 'profile', 'overruns', 'heatmapPeak', 'sid'] as const
export const DEFAULT_PERFORMANCE_METRICS: readonly PerformanceMetricName[] = [
  'frameBudget',
  'overruns',
  'profile'
]
const STOP_TIMEOUT_PATTERN = /VICE did not stop within \d+ ms\./
const JOYSTICK_NEUTRAL_LINES = 0x1f
const JOYPORT_DEVICE_RESOURCES: Record<1 | 2, string> = {
  1: 'JoyPort1Device',
  2: 'JoyPort2Device'
}
const JOYPORT_IO_SIMULATION_DEVICE = 37

export type PerformanceAction = 'compare' | 'save_baseline' | 'list' | 'delete'
export type PerformanceCandidateSource = 'last_build' | 'running' | 'build_id'
export type PerformanceReportFormat = 'json' | 'html' | 'csv'
export type PerformanceMetricName = (typeof METRIC_NAMES)[number]
export type PerformanceWorkloadKind = 'frames' | 'replay' | 'scenario'

export interface PerformanceThresholdsInput {
  frameBudgetRegressionPercent?: number
  totalCyclesRegressionPercent?: number
  routineRegressionPercent?: Record<string, number>
  maxOverrunFramesDelta?: number
}

export interface PerformanceThresholds {
  frameBudgetRegressionPercent: number
  totalCyclesRegressionPercent: number
  routineRegressionPercent?: Record<string, number>
  maxOverrunFramesDelta: number
}

export interface PerformanceUnavailableMetric {
  available: false
  reason: string
}

export interface PerformanceFrameBudgetMetric {
  available: true
  framesMeasured: number
  avgWorkCycles: number
  minWorkCycles: number
  peakWorkCycles: number
  overrunFrames: number
  overrunCycles: number
  peakOverrunCycles: number
  budgetCycles: number
  budgetModel: 'geometry'
}

export interface PerformanceProfileRoutine {
  address: number
  symbol?: string
  offset?: number
  totalCycles: number
  selfCycles: number
  totalPercent: number
  selfPercent: number
}

export interface PerformanceProfilePerFrame {
  frame: number
  totalCycles: number
  profiledCycles: number
  routines: PerformanceProfileRoutine[]
}

export interface PerformanceProfileMetric {
  available: true
  frames: number
  totalCycles: number
  profiledCycles: number
  routineCount: number
  routines: PerformanceProfileRoutine[]
  attribution: 'vice-function-context'
  contextRows: ProfileContextRow[]
  warnings: string[]
  perFrame?: PerformanceProfilePerFrame[]
  perFrameTruncated?: boolean
  coverageNote?: string
}

export interface PerformanceHeatmapPeakMetric {
  available: true
  peakUtilizationPercent: number
  line: number
  frames: number
}

export interface PerformanceSidMetric {
  available: true
  method: 'frame-boundary-register-sampling'
  resolution: 'frame-boundary'
  samples: number
  changedSamples: number
  maxActiveVoices: number
}

export interface PerformanceMetricsSnapshot {
  schemaVersion: 1
  totalCycles: number
  frameBudget?: PerformanceFrameBudgetMetric | PerformanceUnavailableMetric
  profile?: PerformanceProfileMetric | PerformanceUnavailableMetric
  heatmapPeak?: PerformanceHeatmapPeakMetric | PerformanceUnavailableMetric
  sid?: PerformanceSidMetric | PerformanceUnavailableMetric
}

export interface PerformanceWorkloadRecord {
  kind: PerformanceWorkloadKind
  frames: number
  warmupFrames: number
  boundaryLine: number
  videoStandard: VideoStandard
  model?: string
  marker?: FrameBudgetMarker
  replay?: { id: string; sha256: string; frames: number }
  scenario?: { name?: string; sha256: string; frames: number }
  hash: string
}

export interface PerformancePinnedPrg {
  file: string
  sha256: string
  bytes: number
}

export interface PerformanceBaselineManifest {
  schemaVersion: 1
  name: string
  build: BuildIdentity
  labels: Record<string, number>
  pinnedPrg: PerformancePinnedPrg
  machine: MachineId
  model?: string
  videoStandard: VideoStandard
  viceVersion: string
  workload: PerformanceWorkloadRecord
  thresholds: PerformanceThresholds
  metrics: PerformanceMetricsSnapshot
  createdAt: string
  serverVersion: string
}

export interface PerformanceArtifactReference {
  name: string
  manifestPath: string
  manifestRef: string
  prgPath: string
  prgRef: string
  prgSha256: string
  prgBytes: number
}

export interface LoadedPerformanceBaseline {
  manifest: PerformanceBaselineManifest
  manifestPath: string
  manifestRef: string
  prgPath: string
  prgRef: string
  prgBytes: Buffer
  artifactRef: PerformanceArtifactReference
}

export interface PerformanceBaselineSummary {
  name: string
  buildId: string
  prgSha256: string
  machine: MachineId
  model?: string
  videoStandard: VideoStandard
  viceVersion: string
  serverVersion: string
  workload: PerformanceWorkloadRecord
  thresholds: PerformanceThresholds
  createdAt: string
  metrics: PerformanceMetricsSnapshot
  artifactRef: PerformanceArtifactReference
}

export interface PerformanceListOutcome {
  baselines: PerformanceBaselineSummary[]
  warnings: string[]
}

export interface PerformanceDeleteOutcome {
  name: string
  deleted: { manifestPath?: string; prgPath?: string }
  warnings: string[]
}

export type PerformanceScenarioStep =
  | { op: 'waitFrames'; count: number }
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
  | { op: 'label'; text: string }

export interface PerformanceScenario {
  schemaVersion: 1
  name?: string
  steps: PerformanceScenarioStep[]
}

export interface PreparedPerformanceWorkload {
  workload: PerformanceWorkloadRecord
  frames: number
  warmupFrames: number
  videoStandard: VideoStandard
  model?: string
  boundaryLine: number
  marker?: FrameBudgetMarker
  metrics: PerformanceMetricName[]
  metricsExplicit: boolean
  replay?: InputReplay
  scenario?: PerformanceScenario
  warnings: string[]
}

export interface PerformanceSession {
  readonly checkpoint?: number
  readonly state?: string
  readonly textAvailable?: boolean
  start(options: ViceSessionStartOptions): Promise<void>
  stop(): Promise<void>
  run(): Promise<void>
  registers(): Promise<ViceRegisterMap>
  readMemory(start: number, end: number, io?: boolean): Promise<number[]>
  setCheckpoint(options: CheckpointOptions): Promise<number>
  createInternalCheckpoint?(
    owner: InternalCheckpointOwner,
    options: CheckpointOptions,
    options2?: { rearmable?: boolean; meta?: Record<string, unknown> }
  ): Promise<number>
  deleteInternalCheckpoint?(checkpoint: number, owner: InternalCheckpointOwner): Promise<void>
  removeBreakpoint(checkpoint: number): Promise<void>
  setCondition(checkpoint: number, expression: string): Promise<void>
  waitForStop(timeoutMs?: number): Promise<StopInfo>
  runToEntry?(timeoutMs?: number): Promise<{ pc: number; registers: ViceRegisterMap }>
  step?(): Promise<void>
  getViceInfo(): Promise<ViceInfo>
  textCommand?(
    command: string,
    timeoutMs?: number,
    options?: { discardUnsolicited?: boolean }
  ): Promise<string>
  getResource?(name: string): Promise<ViceResource>
  setResource?(name: string, value: string | number, type?: 0 | 1): Promise<void>
  setJoyport?(port: 1 | 2, value: number): Promise<void>
}

export interface PerformanceMeasureRequest {
  build: BuildIdentity
  labels: Record<string, number>
  resolvedEntry?: ResolvedEntry
  prgPath: string
  buildStore?: ArtifactStore
  machine: MachineId
  videoStandard: VideoStandard
  model?: string
  boundaryLine: number
  frames: number
  warmupFrames: number
  marker?: FrameBudgetMarker
  workloadKind: PerformanceWorkloadKind
  metrics: readonly PerformanceMetricName[]
  replay?: InputReplay
  scenario?: PerformanceScenario
  serverVersion: string
  timeoutMs?: number
}

export interface PerformanceMeasurement {
  viceVersion: string
  metrics: PerformanceMetricsSnapshot
  warnings: string[]
  framesExecuted: number
}

export interface PerformanceMeasurementDeps {
  createSession: () => PerformanceSession
  keyboard?: ReplayKeyboardBackend
}

export interface PerformanceRegressionEntry {
  metric: string
  baseline: number | 'unavailable' | null
  candidate: number | 'unavailable' | null
  delta: number | null
  percent: number | null
  threshold: number
  severity: 'warn' | 'fail'
  note?: string
}

export interface PerformanceMetricDelta {
  baseline: number | 'unavailable'
  candidate: number | 'unavailable'
  delta: number | null
  percent: number | null
  status: 'ok' | 'warn' | 'fail' | 'unavailable'
  threshold?: number
  note?: string
}

export interface PerformanceComparisonMetrics {
  totalCycles: PerformanceMetricDelta
  frameBudgetAvgWorkCycles?: PerformanceMetricDelta
  frameBudgetPeakWorkCycles?: PerformanceMetricDelta
  overrunFrames?: PerformanceMetricDelta
  overrunCycles?: PerformanceMetricDelta
  routines: Record<string, PerformanceMetricDelta>
}

export interface PerformanceMetricComparison {
  ok: boolean
  regressions: PerformanceRegressionEntry[]
  metrics: PerformanceComparisonMetrics
  warnings: string[]
}

export interface PerformanceBaselineResultInfo {
  identity: BuildIdentity
  artifactRef: PerformanceArtifactReference
  metrics: PerformanceMetricsSnapshot
  viceVersion: string
  measuredViceVersion?: string
  machine: MachineId
  model?: string
  videoStandard: VideoStandard
  workloadHash: string
  thresholds: PerformanceThresholds
  createdAt: string
}

export interface PerformanceCandidateResultInfo {
  identity: BuildIdentity
  metrics: PerformanceMetricsSnapshot
  viceVersion: string
  machine: MachineId
  model?: string
  videoStandard: VideoStandard
  workloadHash: string
}

export interface PerformanceSaveBaselineResult {
  action: 'save_baseline'
  ok: true
  build: BuildIdentity
  serverVersion: string
  baseline: PerformanceBaselineResultInfo
  thresholds: PerformanceThresholds
  workload: PerformanceWorkloadRecord
  metrics: PerformanceMetricsSnapshot
  warnings: string[]
}

export interface PerformanceCompareResult {
  action: 'compare'
  ok: boolean
  build: BuildIdentity
  serverVersion: string
  baseline: PerformanceBaselineResultInfo
  candidate: PerformanceCandidateResultInfo
  thresholds: PerformanceThresholds
  workload: PerformanceWorkloadRecord
  metrics: PerformanceComparisonMetrics
  regressions: PerformanceRegressionEntry[]
  warnings: string[]
}

export interface PerformanceListResult {
  action: 'list'
  ok: true
  build: BuildIdentity | null
  serverVersion: string
  baselines: PerformanceBaselineSummary[]
  warnings: string[]
}

export interface PerformanceDeleteResult {
  action: 'delete'
  ok: true
  build: BuildIdentity | null
  serverVersion: string
  name: string
  deleted: { manifestPath?: string; prgPath?: string }
  warnings: string[]
}

export interface PerformanceResolveContext {
  store: ArtifactStore
  primary: { live: boolean; runningBuild?: BuildIdentity }
  lastBuild?: BuildResult
}

export interface ResolvedPerformanceBuild {
  identity: BuildIdentity
  prgPath: string
  labels: Record<string, number>
  resolvedEntry?: ResolvedEntry
}

export interface PerformanceWorkloadInput {
  scenario?: string
  replay?: string
  frames?: number
  warmupFrames?: number
  videoStandard?: VideoStandard
  model?: string
  boundaryLine?: number
  metrics?: readonly PerformanceMetricName[]
}

export interface PreparePerformanceWorkloadDeps {
  store: ArtifactStore
  projectDir: string
  machine: MachineId
  defaultVideoStandard: VideoStandard
  marker?: FrameBudgetMarker
  keyboardSupported?: boolean
}

export interface PerformanceCoreDeps {
  createSession?: () => PerformanceSession
  measure?: (request: PerformanceMeasureRequest) => Promise<PerformanceMeasurement>
  keyboard?: ReplayKeyboardBackend
  now?: () => Date
  timeoutMs?: number
}

export interface SavePerformanceBaselineOptions extends PerformanceWorkloadInput {
  store: ArtifactStore
  projectDir: string
  name: string
  candidate: PerformanceCandidateSource
  buildId?: string
  thresholds?: PerformanceThresholdsInput
  markerFromConfig?: FrameBudgetMarker
  defaultVideoStandard: VideoStandard
  primary: { live: boolean; runningBuild?: BuildIdentity }
  lastBuild?: BuildResult
  serverVersion: string
}

export interface ComparePerformanceRegressionOptions extends PerformanceWorkloadInput {
  store: ArtifactStore
  projectDir: string
  baselineName: string
  candidate: PerformanceCandidateSource
  buildId?: string
  thresholds?: PerformanceThresholdsInput
  allowViceVersionMismatch?: boolean
  markerFromConfig?: FrameBudgetMarker
  defaultVideoStandard: VideoStandard
  primary: { live: boolean; runningBuild?: BuildIdentity }
  lastBuild?: BuildResult
  serverVersion: string
}

export interface PerformanceOutcome<T> {
  result: T
  reportJson: string
}

class CleanupTimeoutError extends Error {
  constructor() {
    super('Cleanup timed out.')
    this.name = 'CleanupTimeoutError'
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function sentence(message: string): string {
  const trimmed = message.trim().replace(/\s+/g, ' ')
  if (trimmed === '') return 'The performance regression operation failed.'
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
    if (!set.has(key)) throw new Error(`${label} has an unknown field "${key}".`)
  }
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${label} must be a non-empty string.`)
  }
  return value
}

function requireSha(value: unknown, label: string): string {
  if (typeof value !== 'string' || !SHA256_PATTERN.test(value)) {
    throw new Error(`${label} must be a 64-character lowercase SHA-256 hex string.`)
  }
  return value
}

function requireInteger(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${label} must be an integer between ${min} and ${max}.`)
  }
  return value
}

function requireFinite(value: unknown, label: string, min = 0): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min) {
    throw new Error(`${label} must be a finite number of at least ${min}.`)
  }
  return value
}

function validateOptionalModel(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 64 ||
    /[\0\r\n]/.test(value)
  ) {
    throw new Error(
      'Performance regression model must be a short single-line string of at most 64 characters.'
    )
  }
  return value
}

function isWithin(base: string, candidate: string): boolean {
  const rel = relative(base, candidate)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

async function lstatIfExists(path: string): Promise<Stats | null> {
  try {
    return await lstat(path)
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null
    throw error
  }
}

async function assertNoSymlinkPath(base: string, target: string, label: string): Promise<void> {
  const root = resolve(base)
  const absolute = resolve(target)
  if (!isWithin(root, absolute)) {
    throw new Error(`${label} is outside the artifact store root.`)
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
    const targetReal = await realpath(absolute)
    if (!isWithin(rootReal, targetReal)) {
      throw new Error(`${label} resolves outside the artifact store root.`)
    }
  }
}

export function validatePerformanceName(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new Error('Performance baseline name must be a string.')
  }
  if (
    raw.length === 0 ||
    raw.length > MAX_PERFORMANCE_NAME_LENGTH ||
    !SAFE_NAME_PATTERN.test(raw) ||
    raw.endsWith('.') ||
    /\.(?:json|prg)$/i.test(raw)
  ) {
    throw new Error(
      `Performance baseline name "${raw}" is invalid; use 1-${MAX_PERFORMANCE_NAME_LENGTH} characters ` +
        'from letters, digits, dot, underscore and dash, starting with a letter or digit and ' +
        'not ending in .json or .prg.'
    )
  }
  return raw
}

function validateThresholdFields(input: unknown): Partial<PerformanceThresholds> {
  if (!isRecord(input)) {
    throw new Error('Performance regression thresholds must be an object.')
  }
  rejectUnknown(
    input,
    [
      'frameBudgetRegressionPercent',
      'totalCyclesRegressionPercent',
      'routineRegressionPercent',
      'maxOverrunFramesDelta'
    ],
    'Performance regression thresholds'
  )
  const result: Partial<PerformanceThresholds> = {}
  if (input.frameBudgetRegressionPercent !== undefined) {
    result.frameBudgetRegressionPercent = requireFinite(
      input.frameBudgetRegressionPercent,
      'Performance regression thresholds.frameBudgetRegressionPercent'
    )
  }
  if (input.totalCyclesRegressionPercent !== undefined) {
    result.totalCyclesRegressionPercent = requireFinite(
      input.totalCyclesRegressionPercent,
      'Performance regression thresholds.totalCyclesRegressionPercent'
    )
  }
  if (input.maxOverrunFramesDelta !== undefined) {
    result.maxOverrunFramesDelta = requireInteger(
      input.maxOverrunFramesDelta,
      'Performance regression thresholds.maxOverrunFramesDelta',
      0,
      Number.MAX_SAFE_INTEGER
    )
  }
  if (input.routineRegressionPercent !== undefined) {
    if (!isRecord(input.routineRegressionPercent)) {
      throw new Error(
        'Performance regression thresholds.routineRegressionPercent must be an object.'
      )
    }
    const entries = Object.entries(input.routineRegressionPercent)
    if (entries.length > 100) {
      throw new Error(
        'Performance regression thresholds.routineRegressionPercent may contain at most 100 routines.'
      )
    }
    const map: Record<string, number> = {}
    for (const [name, value] of entries) {
      if (name.length === 0 || name.length > 128 || /[\0\r\n]/.test(name)) {
        throw new Error('Performance regression routine names must be short single-line strings.')
      }
      map[name] = requireFinite(
        value,
        `Performance regression thresholds.routineRegressionPercent.${name}`
      )
    }
    result.routineRegressionPercent = map
  }
  return result
}

export function normalizePerformanceThresholds(
  input?: PerformanceThresholdsInput | null
): PerformanceThresholds {
  const overrides = input === undefined || input === null ? {} : validateThresholdFields(input)
  return {
    frameBudgetRegressionPercent:
      overrides.frameBudgetRegressionPercent ?? DEFAULT_FRAME_BUDGET_REGRESSION_PERCENT,
    totalCyclesRegressionPercent:
      overrides.totalCyclesRegressionPercent ?? DEFAULT_TOTAL_CYCLES_REGRESSION_PERCENT,
    ...(overrides.routineRegressionPercent !== undefined
      ? { routineRegressionPercent: { ...overrides.routineRegressionPercent } }
      : {}),
    maxOverrunFramesDelta: overrides.maxOverrunFramesDelta ?? DEFAULT_MAX_OVERRUN_FRAMES_DELTA
  }
}

function mergeThresholds(
  base: PerformanceThresholds | undefined,
  input: PerformanceThresholdsInput | undefined
): PerformanceThresholds {
  const normalizedBase = normalizePerformanceThresholds(base)
  if (input === undefined) return normalizedBase
  const overrides = validateThresholdFields(input)
  return normalizePerformanceThresholds({
    frameBudgetRegressionPercent:
      overrides.frameBudgetRegressionPercent ?? normalizedBase.frameBudgetRegressionPercent,
    totalCyclesRegressionPercent:
      overrides.totalCyclesRegressionPercent ?? normalizedBase.totalCyclesRegressionPercent,
    ...(overrides.routineRegressionPercent !== undefined
      ? { routineRegressionPercent: overrides.routineRegressionPercent }
      : normalizedBase.routineRegressionPercent !== undefined
        ? { routineRegressionPercent: normalizedBase.routineRegressionPercent }
        : {}),
    maxOverrunFramesDelta: overrides.maxOverrunFramesDelta ?? normalizedBase.maxOverrunFramesDelta
  })
}

export function validatePerformanceMetrics(raw: unknown): PerformanceMetricName[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(
      'Performance regression metrics must be a non-empty array of frameBudget, profile, overruns, heatmapPeak or sid.'
    )
  }
  const seen = new Set<string>()
  const result: PerformanceMetricName[] = []
  for (const entry of raw) {
    if (typeof entry !== 'string' || !(METRIC_NAMES as readonly string[]).includes(entry)) {
      throw new Error(
        'Performance regression metrics must be a non-empty array of frameBudget, profile, overruns, heatmapPeak or sid.'
      )
    }
    if (seen.has(entry)) {
      throw new Error(`Performance regression metrics must not repeat "${entry}".`)
    }
    seen.add(entry)
    result.push(entry as PerformanceMetricName)
  }
  return result
}

function validateScenarioStep(raw: unknown, index: number): PerformanceScenarioStep {
  if (!isRecord(raw)) {
    throw new Error(`Performance scenario step ${index + 1} must be an object.`)
  }
  const op = raw.op
  if (op === 'keyboard') {
    throw new Error(KEYBOARD_MATRIX_UNAVAILABLE_MESSAGE)
  }
  if (op === 'restore' || op === 'checkpoint') {
    throw new Error(
      'Performance regression scenario workload must start from a fresh boot and does not support checkpoint or restore snapshot steps; use fresh-boot waitFrames, joystick and label steps.'
    )
  }
  if (op === 'waitFrames') {
    rejectUnknown(raw, ['op', 'count'], `Performance scenario step ${index + 1}`)
    const count = requireInteger(
      raw.count,
      `Performance scenario step ${index + 1} waitFrames count`,
      1,
      MAX_PERFORMANCE_FRAMES
    )
    return { op: 'waitFrames', count }
  }
  if (op === 'joystick') {
    rejectUnknown(
      raw,
      ['op', 'port', 'action', 'up', 'down', 'left', 'right', 'fire', 'frames'],
      `Performance scenario step ${index + 1}`
    )
    const port = raw.port === undefined ? 2 : requireInteger(raw.port, 'Joystick port', 1, 2)
    if (raw.action !== 'set' && raw.action !== 'press' && raw.action !== 'release') {
      throw new Error('Performance scenario joystick action must be "set", "press" or "release".')
    }
    const flags: Array<'up' | 'down' | 'left' | 'right' | 'fire'> = [
      'up',
      'down',
      'left',
      'right',
      'fire'
    ]
    for (const flag of flags) {
      if (raw[flag] !== undefined && typeof raw[flag] !== 'boolean') {
        throw new Error(`Performance scenario joystick ${flag} must be a boolean.`)
      }
    }
    let frames: number | undefined
    if (raw.frames !== undefined) {
      frames = requireInteger(raw.frames, 'Performance scenario joystick frames', 1, 600)
    }
    if (raw.action === 'press' && frames === undefined) {
      throw new Error('Performance scenario joystick press requires frames between 1 and 600.')
    }
    return {
      op: 'joystick',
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
  if (op === 'label') {
    rejectUnknown(raw, ['op', 'text'], `Performance scenario step ${index + 1}`)
    if (typeof raw.text !== 'string' || raw.text.trim().length === 0 || raw.text.length > 200) {
      throw new Error(
        'Performance scenario label text must be a non-empty string of at most 200 characters.'
      )
    }
    return { op: 'label', text: raw.text }
  }
  if (typeof op !== 'string') {
    throw new Error(`Performance scenario step ${index + 1} is missing a supported op.`)
  }
  throw new Error(
    `Performance regression scenario op "${op}" is not supported as a workload step; use waitFrames, joystick and label steps.`
  )
}

export function parsePerformanceScenario(raw: unknown): PerformanceScenario {
  if (!isRecord(raw)) {
    throw new Error('Performance scenario must be a JSON object.')
  }
  rejectUnknown(raw, ['schemaVersion', 'name', 'steps'], 'Performance scenario')
  if (raw.schemaVersion !== 1) {
    throw new Error('Performance scenario schemaVersion must be 1.')
  }
  let name: string | undefined
  if (raw.name !== undefined) {
    if (typeof raw.name !== 'string' || raw.name.trim().length === 0 || raw.name.length > 120) {
      throw new Error(
        'Performance scenario name must be a non-empty string of at most 120 characters.'
      )
    }
    name = raw.name
  }
  if (!Array.isArray(raw.steps)) {
    throw new Error('Performance scenario steps must be an array.')
  }
  if (raw.steps.length > MAX_PERFORMANCE_SCENARIO_STEPS) {
    throw new Error(
      `Performance scenario may contain at most ${MAX_PERFORMANCE_SCENARIO_STEPS} steps.`
    )
  }
  return {
    schemaVersion: 1,
    ...(name !== undefined ? { name } : {}),
    steps: raw.steps.map((step, index) => validateScenarioStep(step, index))
  }
}

export function scenarioFrameCount(scenario: PerformanceScenario): number {
  let frames = 0
  for (const step of scenario.steps) {
    if (step.op === 'waitFrames') frames += step.count
    else if (step.op === 'joystick' && step.action === 'press') frames += step.frames ?? 0
  }
  return frames
}

export function computePerformanceWorkloadHash(
  definition: Omit<PerformanceWorkloadRecord, 'hash'> | PerformanceWorkloadRecord
): string {
  const withoutHash = {
    ...(definition as PerformanceWorkloadRecord)
  } as Partial<PerformanceWorkloadRecord>
  delete withoutHash.hash
  return sha256Hex(canonicalJson(withoutHash))
}

function describeWorkload(workload: PerformanceWorkloadRecord): string {
  const pieces = [
    `${workload.kind} ${workload.frames} frames`,
    `warmup ${workload.warmupFrames}`,
    `boundaryLine ${workload.boundaryLine}`,
    `${workload.videoStandard}`
  ]
  if (workload.model !== undefined) pieces.push(`model ${workload.model}`)
  if (workload.marker !== undefined) pieces.push(`marker ${workload.marker.kind}`)
  if (workload.replay !== undefined) pieces.push(`replay ${workload.replay.id}`)
  if (workload.scenario !== undefined) {
    pieces.push(`scenario ${workload.scenario.name ?? workload.scenario.sha256.slice(0, 12)}`)
  }
  return pieces.join(', ')
}

export function performanceTimeoutMs(totalFrames: number, refreshHz: number | null): number {
  const expectedMs =
    refreshHz !== null && refreshHz > 0
      ? Math.ceil((Math.max(1, totalFrames) / refreshHz) * 1000)
      : 0
  return Math.min(
    MAX_PERFORMANCE_TIMEOUT_MS,
    Math.max(
      PERFORMANCE_TIMEOUT_FLOOR_MS,
      expectedMs * PERFORMANCE_TIMEOUT_FACTOR + PERFORMANCE_TIMEOUT_MARGIN_MS
    )
  )
}

async function readScenarioFile(
  store: ArtifactStore,
  projectDir: string,
  ref: string
): Promise<{ scenario: PerformanceScenario; sha256: string }> {
  if (typeof ref !== 'string' || ref.length === 0 || ref.length > 4096 || ref.includes('\0')) {
    throw new Error(
      'Performance scenario path must be a non-empty confined path without NUL bytes.'
    )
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
        `Performance scenario path "${ref}" is outside the project and artifact directories.`
      )
  } else {
    const segments = ref.replace(/\\/g, '/').split('/')
    if (segments.includes('..')) {
      throw new Error(
        `Performance scenario path "${ref}" is outside the project and artifact directories.`
      )
    }
    const inProject = resolve(projectRoot, ref)
    const inArtifacts = resolve(artifactRoot, ref)
    const projectExists = (await lstatIfExists(inProject)) !== null
    const artifactExists = (await lstatIfExists(inArtifacts)) !== null
    if (projectExists) {
      candidate = inProject
      base = projectRoot
    } else if (artifactExists) {
      candidate = inArtifacts
      base = artifactRoot
    } else {
      candidate = inProject
      base = projectRoot
    }
  }
  if (!isWithin(base, candidate)) {
    throw new Error(
      `Performance scenario path "${ref}" is outside the project and artifact directories.`
    )
  }
  await assertNoSymlinkPath(base, candidate, `Performance scenario "${ref}"`)
  const info = await lstatIfExists(candidate)
  if (!info) {
    throw new Error(`Performance scenario "${ref}" was not found; check the path and retry.`)
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error(
      `Performance scenario "${ref}" is a symlink or non-regular file; use a regular JSON file.`
    )
  }
  if (info.size > MAX_PERFORMANCE_SCENARIO_BYTES) {
    throw new Error('Performance scenario file exceeds the 1 MB limit.')
  }
  let bytes: Buffer
  try {
    bytes = await readFile(candidate)
  } catch (error) {
    throw new Error(
      `Could not read performance scenario "${ref}": ${sentence(errorMessage(error))}`,
      {
        cause: error
      }
    )
  }
  if (bytes.length > MAX_PERFORMANCE_SCENARIO_BYTES) {
    throw new Error('Performance scenario file exceeds the 1 MB limit.')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(bytes.toString('utf8')) as unknown
  } catch (error) {
    throw new Error(`Performance scenario "${ref}" contains invalid JSON.`, { cause: error })
  }
  return { scenario: parsePerformanceScenario(parsed), sha256: sha256Hex(bytes) }
}

function parseBoundaryLine(
  machine: MachineId,
  videoStandard: VideoStandard,
  boundaryLine: number | undefined
): number {
  const profile = machineProfile(machine, videoStandard)
  if (profile.linesPerFrame === null || profile.cyclesPerLine === null) {
    throw new Error(
      'Performance regression is only supported on C64 and C128 because frame stepping requires VIC-II raster geometry.'
    )
  }
  const value = boundaryLine ?? frameBoundaryFor(profile)
  if (!Number.isInteger(value) || value < 1 || value > profile.linesPerFrame - 1) {
    throw new Error(
      `Performance regression boundaryLine must be an integer between 1 and ${profile.linesPerFrame - 1} for ${videoStandard} frames.`
    )
  }
  return value
}

export async function preparePerformanceWorkload(
  input: PerformanceWorkloadInput,
  deps: PreparePerformanceWorkloadDeps
): Promise<PreparedPerformanceWorkload> {
  if (input.scenario !== undefined && input.replay !== undefined) {
    throw new Error('Performance regression accepts either scenario or replay, not both.')
  }
  const framesInput = input.frames ?? DEFAULT_PERFORMANCE_FRAMES
  const warmupFramesInput = input.warmupFrames ?? DEFAULT_PERFORMANCE_WARMUP
  if (
    !Number.isInteger(framesInput) ||
    framesInput < MIN_PERFORMANCE_FRAMES ||
    framesInput > MAX_PERFORMANCE_FRAMES
  ) {
    throw new Error(
      `Performance regression frames must be an integer between ${MIN_PERFORMANCE_FRAMES} and ${MAX_PERFORMANCE_FRAMES}.`
    )
  }
  if (
    !Number.isInteger(warmupFramesInput) ||
    warmupFramesInput < MIN_PERFORMANCE_WARMUP ||
    warmupFramesInput > MAX_PERFORMANCE_WARMUP
  ) {
    throw new Error(
      `Performance regression warmupFrames must be an integer between ${MIN_PERFORMANCE_WARMUP} and ${MAX_PERFORMANCE_WARMUP}.`
    )
  }
  const explicitMetrics = validatePerformanceMetrics(input.metrics)
  const metrics = explicitMetrics ?? [...DEFAULT_PERFORMANCE_METRICS]
  let marker: FrameBudgetMarker | undefined
  if (deps.marker !== undefined) {
    try {
      marker = parseFrameBudgetMarker(deps.marker)
    } catch (error) {
      throw wrappedError(error)
    }
  }
  if (
    explicitMetrics !== undefined &&
    (explicitMetrics.includes('frameBudget') || explicitMetrics.includes('overruns')) &&
    marker === undefined
  ) {
    throw new Error(
      'Performance regression frameBudget or overruns metrics require a marker; configure testing.frameBudget.marker in commodore-studio.json or request totalCycles/profile metrics only.'
    )
  }
  if (input.videoStandard !== undefined && !VIDEO_STANDARDS.has(input.videoStandard)) {
    throw new Error('Performance regression videoStandard must be PAL or NTSC.')
  }
  const model = validateOptionalModel(input.model)
  const warnings: string[] = []

  if (input.replay !== undefined) {
    let loaded
    try {
      loaded = await readReplayArtifact(deps.store, input.replay)
    } catch (error) {
      throw wrappedError(error)
    }
    const replay = loaded.replay
    if (replay.start.kind === 'snapshot') {
      throw new Error(
        `Replay "${replay.id}" starts from a snapshot; performance_regression workloads must fresh boot each build's PRG, so use a fresh-start replay.`
      )
    }
    if (
      replay.events.some((event) => event.type === 'keyboard') &&
      deps.keyboardSupported !== true
    ) {
      throw new Error(KEYBOARD_MATRIX_UNAVAILABLE_MESSAGE)
    }
    if (replay.machine !== deps.machine) {
      throw new Error(
        `Replay "${replay.id}" machine "${replay.machine}" does not match selected build machine "${deps.machine}"; build for the replay machine or choose another replay.`
      )
    }
    if (input.videoStandard !== undefined && input.videoStandard !== replay.videoStandard) {
      throw new Error(
        `Replay "${replay.id}" videoStandard "${replay.videoStandard}" does not match requested videoStandard "${input.videoStandard}"; use the replay videoStandard or omit it.`
      )
    }
    if (input.boundaryLine !== undefined && input.boundaryLine !== replay.boundaryLine) {
      throw new Error(
        `Replay "${replay.id}" boundaryLine ${replay.boundaryLine} does not match requested boundaryLine ${input.boundaryLine}; use the replay boundaryLine or omit it.`
      )
    }
    if (input.model !== undefined) {
      if (replay.model === undefined) {
        throw new Error(
          `Replay "${replay.id}" did not record a model, so requested model "${input.model}" cannot be applied; omit model or record the replay with that model.`
        )
      }
      if (replay.model !== model) {
        throw new Error(
          `Replay "${replay.id}" model "${replay.model}" does not match requested model "${input.model}"; use the replay model or omit it.`
        )
      }
    }
    const videoStandard = replay.videoStandard
    const effectiveModel = replay.model ?? model
    const boundaryLine = parseBoundaryLine(deps.machine, videoStandard, replay.boundaryLine)
    if (replay.frames < MIN_PERFORMANCE_FRAMES || replay.frames > MAX_PERFORMANCE_FRAMES) {
      throw new Error(
        `Replay "${replay.id}" has ${replay.frames} frames; performance regression requires between ${MIN_PERFORMANCE_FRAMES} and ${MAX_PERFORMANCE_FRAMES} frames.`
      )
    }
    const withoutHash: Omit<PerformanceWorkloadRecord, 'hash'> = {
      kind: 'replay',
      frames: replay.frames,
      warmupFrames: warmupFramesInput,
      boundaryLine,
      videoStandard,
      ...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
      ...(marker !== undefined ? { marker } : {}),
      replay: { id: replay.id, sha256: loaded.sha256, frames: replay.frames }
    }
    const workload: PerformanceWorkloadRecord = {
      ...withoutHash,
      hash: computePerformanceWorkloadHash(withoutHash)
    }
    return {
      workload,
      frames: replay.frames,
      warmupFrames: warmupFramesInput,
      videoStandard,
      ...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
      boundaryLine,
      ...(marker !== undefined ? { marker } : {}),
      metrics,
      metricsExplicit: explicitMetrics !== undefined,
      replay,
      warnings
    }
  }

  if (input.scenario !== undefined) {
    const loaded = await readScenarioFile(deps.store, deps.projectDir, input.scenario)
    const scenario = loaded.scenario
    const totalFrames = scenarioFrameCount(scenario)
    if (totalFrames < MIN_PERFORMANCE_FRAMES || totalFrames > MAX_PERFORMANCE_FRAMES) {
      throw new Error(
        `Performance scenario "${input.scenario}" runs ${totalFrames} frames; performance regression requires between ${MIN_PERFORMANCE_FRAMES} and ${MAX_PERFORMANCE_FRAMES} frames.`
      )
    }
    const videoStandard = input.videoStandard ?? deps.defaultVideoStandard
    const boundaryLine = parseBoundaryLine(deps.machine, videoStandard, input.boundaryLine)
    const withoutHash: Omit<PerformanceWorkloadRecord, 'hash'> = {
      kind: 'scenario',
      frames: totalFrames,
      warmupFrames: warmupFramesInput,
      boundaryLine,
      videoStandard,
      ...(model !== undefined ? { model } : {}),
      ...(marker !== undefined ? { marker } : {}),
      scenario: {
        ...(scenario.name !== undefined ? { name: scenario.name } : {}),
        sha256: loaded.sha256,
        frames: totalFrames
      }
    }
    const workload: PerformanceWorkloadRecord = {
      ...withoutHash,
      hash: computePerformanceWorkloadHash(withoutHash)
    }
    return {
      workload,
      frames: totalFrames,
      warmupFrames: warmupFramesInput,
      videoStandard,
      ...(model !== undefined ? { model } : {}),
      boundaryLine,
      ...(marker !== undefined ? { marker } : {}),
      metrics,
      metricsExplicit: explicitMetrics !== undefined,
      scenario,
      warnings
    }
  }

  const videoStandard = input.videoStandard ?? deps.defaultVideoStandard
  const boundaryLine = parseBoundaryLine(deps.machine, videoStandard, input.boundaryLine)
  const withoutHash: Omit<PerformanceWorkloadRecord, 'hash'> = {
    kind: 'frames',
    frames: framesInput,
    warmupFrames: warmupFramesInput,
    boundaryLine,
    videoStandard,
    ...(model !== undefined ? { model } : {}),
    ...(marker !== undefined ? { marker } : {})
  }
  const workload: PerformanceWorkloadRecord = {
    ...withoutHash,
    hash: computePerformanceWorkloadHash(withoutHash)
  }
  return {
    workload,
    frames: framesInput,
    warmupFrames: warmupFramesInput,
    videoStandard,
    ...(model !== undefined ? { model } : {}),
    boundaryLine,
    ...(marker !== undefined ? { marker } : {}),
    metrics,
    metricsExplicit: explicitMetrics !== undefined,
    warnings
  }
}

function validateAvailableMetric(
  value: unknown,
  label: string
): PerformanceUnavailableMetric | undefined {
  if (!isRecord(value)) throw new Error(`${label} must be an object.`)
  if (value.available === false) {
    rejectUnknown(value, ['available', 'reason'], label)
    return { available: false, reason: requireString(value.reason, `${label} reason`) }
  }
  return undefined
}

function validateProfileRoutines(
  raw: unknown,
  label: string,
  max: number
): PerformanceProfileRoutine[] {
  if (!Array.isArray(raw)) throw new Error(`${label} must be an array.`)
  if (raw.length > max) throw new Error(`${label} may contain at most ${max} routines.`)
  return raw.map((entry, index) => {
    if (!isRecord(entry)) throw new Error(`${label}[${index}] must be an object.`)
    rejectUnknown(
      entry,
      ['address', 'symbol', 'offset', 'totalCycles', 'selfCycles', 'totalPercent', 'selfPercent'],
      `${label}[${index}]`
    )
    const routine: PerformanceProfileRoutine = {
      address: requireInteger(entry.address, `${label}[${index}] address`, 0, 0xffff),
      totalCycles: requireInteger(
        entry.totalCycles,
        `${label}[${index}] totalCycles`,
        0,
        Number.MAX_SAFE_INTEGER
      ),
      selfCycles: requireInteger(
        entry.selfCycles,
        `${label}[${index}] selfCycles`,
        0,
        Number.MAX_SAFE_INTEGER
      ),
      totalPercent: requireFinite(entry.totalPercent, `${label}[${index}] totalPercent`),
      selfPercent: requireFinite(entry.selfPercent, `${label}[${index}] selfPercent`)
    }
    if (entry.symbol !== undefined) {
      routine.symbol = requireString(entry.symbol, `${label}[${index}] symbol`)
    }
    if (entry.offset !== undefined) {
      routine.offset = requireInteger(
        entry.offset,
        `${label}[${index}] offset`,
        0,
        Number.MAX_SAFE_INTEGER
      )
    }
    return routine
  })
}

function validateProfileContextRows(raw: unknown, label: string): ProfileContextRow[] {
  if (!Array.isArray(raw)) throw new Error(`${label} must be an array.`)
  return raw.map((entry, index) => {
    if (!isRecord(entry)) throw new Error(`${label}[${index}] must be an object.`)
    rejectUnknown(
      entry,
      ['rawAddress', 'rawSymbol', 'mappedBy', 'withinPayload'],
      `${label}[${index}]`
    )
    const mappedBy = entry.mappedBy
    if (mappedBy !== 'address-range' && mappedBy !== 'unresolved') {
      throw new Error(`${label}[${index}] mappedBy must be "address-range" or "unresolved".`)
    }
    let rawSymbol: string | null
    if (entry.rawSymbol === null) rawSymbol = null
    else rawSymbol = requireString(entry.rawSymbol, `${label}[${index}] rawSymbol`)
    if (typeof entry.withinPayload !== 'boolean') {
      throw new Error(`${label}[${index}] withinPayload must be a boolean.`)
    }
    return {
      rawAddress: requireInteger(entry.rawAddress, `${label}[${index}] rawAddress`, 0, 0xffff),
      rawSymbol,
      mappedBy,
      withinPayload: entry.withinPayload
    }
  })
}

function validateProfileWarnings(raw: unknown, label: string): string[] {
  if (!Array.isArray(raw)) throw new Error(`${label} must be an array.`)
  return raw.map((entry, index) => requireString(entry, `${label}[${index}]`))
}

function validateMetricsSnapshot(raw: unknown, label: string): PerformanceMetricsSnapshot {
  if (!isRecord(raw)) throw new Error(`${label} must be an object.`)
  rejectUnknown(
    raw,
    ['schemaVersion', 'totalCycles', 'frameBudget', 'profile', 'heatmapPeak', 'sid'],
    label
  )
  if (raw.schemaVersion !== 1) throw new Error(`${label} schemaVersion must be 1.`)
  const totalCycles = requireInteger(
    raw.totalCycles,
    `${label} totalCycles`,
    0,
    Number.MAX_SAFE_INTEGER
  )
  const result: PerformanceMetricsSnapshot = { schemaVersion: 1, totalCycles }
  if (raw.frameBudget !== undefined) {
    const unavailable = validateAvailableMetric(raw.frameBudget, `${label} frameBudget`)
    if (unavailable) result.frameBudget = unavailable
    else {
      if (!isRecord(raw.frameBudget) || raw.frameBudget.available !== true) {
        throw new Error(`${label} frameBudget available must be true or false.`)
      }
      const record = raw.frameBudget
      rejectUnknown(
        record,
        [
          'available',
          'framesMeasured',
          'avgWorkCycles',
          'minWorkCycles',
          'peakWorkCycles',
          'overrunFrames',
          'overrunCycles',
          'peakOverrunCycles',
          'budgetCycles',
          'budgetModel'
        ],
        `${label} frameBudget`
      )
      if (record.budgetModel !== 'geometry') {
        throw new Error(`${label} frameBudget budgetModel must be "geometry".`)
      }
      result.frameBudget = {
        available: true,
        framesMeasured: requireInteger(
          record.framesMeasured,
          `${label} frameBudget framesMeasured`,
          0,
          MAX_PERFORMANCE_FRAMES
        ),
        avgWorkCycles: requireFinite(record.avgWorkCycles, `${label} frameBudget avgWorkCycles`),
        minWorkCycles: requireFinite(record.minWorkCycles, `${label} frameBudget minWorkCycles`),
        peakWorkCycles: requireFinite(record.peakWorkCycles, `${label} frameBudget peakWorkCycles`),
        overrunFrames: requireInteger(
          record.overrunFrames,
          `${label} frameBudget overrunFrames`,
          0,
          MAX_PERFORMANCE_FRAMES
        ),
        overrunCycles: requireInteger(
          record.overrunCycles,
          `${label} frameBudget overrunCycles`,
          0,
          Number.MAX_SAFE_INTEGER
        ),
        peakOverrunCycles: requireInteger(
          record.peakOverrunCycles,
          `${label} frameBudget peakOverrunCycles`,
          0,
          Number.MAX_SAFE_INTEGER
        ),
        budgetCycles: requireInteger(
          record.budgetCycles,
          `${label} frameBudget budgetCycles`,
          1,
          Number.MAX_SAFE_INTEGER
        ),
        budgetModel: 'geometry'
      }
    }
  }
  if (raw.profile !== undefined) {
    const unavailable = validateAvailableMetric(raw.profile, `${label} profile`)
    if (unavailable) result.profile = unavailable
    else {
      if (!isRecord(raw.profile) || raw.profile.available !== true) {
        throw new Error(`${label} profile available must be true or false.`)
      }
      const record = raw.profile
      rejectUnknown(
        record,
        [
          'available',
          'frames',
          'totalCycles',
          'profiledCycles',
          'routineCount',
          'routines',
          'attribution',
          'contextRows',
          'warnings',
          'perFrame',
          'perFrameTruncated',
          'coverageNote'
        ],
        `${label} profile`
      )
      const routinesRaw = record.routines
      const routines = validateProfileRoutines(
        routinesRaw,
        `${label} profile routines`,
        MAX_PROFILE_ROUTINES
      )
      const attribution = record.attribution ?? 'vice-function-context'
      if (attribution !== 'vice-function-context') {
        throw new Error(`${label} profile attribution must be "vice-function-context".`)
      }
      const contextRows =
        record.contextRows === undefined
          ? []
          : validateProfileContextRows(record.contextRows, `${label} profile contextRows`)
      const profileWarnings =
        record.warnings === undefined
          ? []
          : validateProfileWarnings(record.warnings, `${label} profile warnings`)
      const profile: PerformanceProfileMetric = {
        available: true,
        frames: requireInteger(record.frames, `${label} profile frames`, 1, MAX_PERFORMANCE_FRAMES),
        totalCycles: requireInteger(
          record.totalCycles,
          `${label} profile totalCycles`,
          0,
          Number.MAX_SAFE_INTEGER
        ),
        profiledCycles: requireInteger(
          record.profiledCycles,
          `${label} profile profiledCycles`,
          0,
          Number.MAX_SAFE_INTEGER
        ),
        routineCount: requireInteger(
          record.routineCount,
          `${label} profile routineCount`,
          0,
          Number.MAX_SAFE_INTEGER
        ),
        routines,
        attribution,
        contextRows,
        warnings: profileWarnings
      }
      if (record.perFrame !== undefined) {
        if (!Array.isArray(record.perFrame))
          throw new Error(`${label} profile perFrame must be an array.`)
        if (record.perFrame.length > MAX_PROFILE_PER_FRAME_ROWS) {
          throw new Error(
            `${label} profile perFrame may contain at most ${MAX_PROFILE_PER_FRAME_ROWS} rows.`
          )
        }
        profile.perFrame = record.perFrame.map((entry, index) => {
          if (!isRecord(entry))
            throw new Error(`${label} profile perFrame[${index}] must be an object.`)
          rejectUnknown(
            entry,
            ['frame', 'totalCycles', 'profiledCycles', 'routines'],
            `${label} profile perFrame[${index}]`
          )
          return {
            frame: requireInteger(
              entry.frame,
              `${label} profile perFrame[${index}] frame`,
              1,
              MAX_PERFORMANCE_FRAMES
            ),
            totalCycles: requireInteger(
              entry.totalCycles,
              `${label} profile perFrame[${index}] totalCycles`,
              0,
              Number.MAX_SAFE_INTEGER
            ),
            profiledCycles: requireInteger(
              entry.profiledCycles,
              `${label} profile perFrame[${index}] profiledCycles`,
              0,
              Number.MAX_SAFE_INTEGER
            ),
            routines: validateProfileRoutines(
              entry.routines,
              `${label} profile perFrame[${index}] routines`,
              MAX_PROFILE_PER_FRAME_ROUTINES
            )
          }
        })
      }
      if (record.perFrameTruncated !== undefined) {
        if (typeof record.perFrameTruncated !== 'boolean') {
          throw new Error(`${label} profile perFrameTruncated must be a boolean.`)
        }
        profile.perFrameTruncated = record.perFrameTruncated
      }
      if (record.coverageNote !== undefined) {
        profile.coverageNote = requireString(record.coverageNote, `${label} profile coverageNote`)
      }
      result.profile = profile
    }
  }
  if (raw.heatmapPeak !== undefined) {
    const unavailable = validateAvailableMetric(raw.heatmapPeak, `${label} heatmapPeak`)
    if (unavailable) result.heatmapPeak = unavailable
    else {
      if (!isRecord(raw.heatmapPeak) || raw.heatmapPeak.available !== true) {
        throw new Error(`${label} heatmapPeak available must be true or false.`)
      }
      const record = raw.heatmapPeak
      rejectUnknown(
        record,
        ['available', 'peakUtilizationPercent', 'line', 'frames'],
        `${label} heatmapPeak`
      )
      result.heatmapPeak = {
        available: true,
        peakUtilizationPercent: requireFinite(
          record.peakUtilizationPercent,
          `${label} heatmapPeak peakUtilizationPercent`
        ),
        line: requireInteger(record.line, `${label} heatmapPeak line`, 0, 0xffff),
        frames: requireInteger(
          record.frames,
          `${label} heatmapPeak frames`,
          1,
          MAX_PERFORMANCE_FRAMES
        )
      }
    }
  }
  if (raw.sid !== undefined) {
    const unavailable = validateAvailableMetric(raw.sid, `${label} sid`)
    if (unavailable) result.sid = unavailable
    else {
      if (!isRecord(raw.sid) || raw.sid.available !== true) {
        throw new Error(`${label} sid available must be true or false.`)
      }
      const record = raw.sid
      rejectUnknown(
        record,
        ['available', 'method', 'resolution', 'samples', 'changedSamples', 'maxActiveVoices'],
        `${label} sid`
      )
      if (record.method !== 'frame-boundary-register-sampling') {
        throw new Error(`${label} sid method must be "frame-boundary-register-sampling".`)
      }
      if (record.resolution !== 'frame-boundary') {
        throw new Error(`${label} sid resolution must be "frame-boundary".`)
      }
      result.sid = {
        available: true,
        method: 'frame-boundary-register-sampling',
        resolution: 'frame-boundary',
        samples: requireInteger(
          record.samples,
          `${label} sid samples`,
          0,
          MAX_PERFORMANCE_FRAMES + 2
        ),
        changedSamples: requireInteger(
          record.changedSamples,
          `${label} sid changedSamples`,
          0,
          MAX_PERFORMANCE_FRAMES + 1
        ),
        maxActiveVoices: requireInteger(
          record.maxActiveVoices,
          `${label} sid maxActiveVoices`,
          0,
          3
        )
      }
    }
  }
  return result
}

function validateWorkloadRecord(raw: unknown): PerformanceWorkloadRecord {
  if (!isRecord(raw)) throw new Error('Baseline workload must be an object.')
  rejectUnknown(
    raw,
    [
      'kind',
      'frames',
      'warmupFrames',
      'boundaryLine',
      'videoStandard',
      'model',
      'marker',
      'replay',
      'scenario',
      'hash'
    ],
    'Baseline workload'
  )
  if (raw.kind !== 'frames' && raw.kind !== 'replay' && raw.kind !== 'scenario') {
    throw new Error('Baseline workload kind must be frames, replay or scenario.')
  }
  const kind = raw.kind
  const frames = requireInteger(
    raw.frames,
    'Baseline workload frames',
    MIN_PERFORMANCE_FRAMES,
    MAX_PERFORMANCE_FRAMES
  )
  const warmupFrames = requireInteger(
    raw.warmupFrames,
    'Baseline workload warmupFrames',
    MIN_PERFORMANCE_WARMUP,
    MAX_PERFORMANCE_WARMUP
  )
  const boundaryLine = requireInteger(raw.boundaryLine, 'Baseline workload boundaryLine', 1, 0xffff)
  if (
    typeof raw.videoStandard !== 'string' ||
    !VIDEO_STANDARDS.has(raw.videoStandard as VideoStandard)
  ) {
    throw new Error('Baseline workload videoStandard must be PAL or NTSC.')
  }
  const videoStandard = raw.videoStandard as VideoStandard
  const model = validateOptionalModel(raw.model)
  let marker: FrameBudgetMarker | undefined
  if (raw.marker !== undefined) {
    try {
      marker = parseFrameBudgetMarker(raw.marker)
    } catch (error) {
      throw new Error(`Baseline workload marker is invalid: ${sentence(errorMessage(error))}`, {
        cause: error
      })
    }
  }
  let replay: PerformanceWorkloadRecord['replay']
  if (raw.replay !== undefined) {
    if (!isRecord(raw.replay)) throw new Error('Baseline workload replay must be an object.')
    rejectUnknown(raw.replay, ['id', 'sha256', 'frames'], 'Baseline workload replay')
    replay = {
      id: requireString(raw.replay.id, 'Baseline workload replay id'),
      sha256: requireSha(raw.replay.sha256, 'Baseline workload replay sha256'),
      frames: requireInteger(
        raw.replay.frames,
        'Baseline workload replay frames',
        MIN_PERFORMANCE_FRAMES,
        MAX_PERFORMANCE_FRAMES
      )
    }
    if (kind !== 'replay' || replay.frames !== frames) {
      throw new Error('Baseline workload replay must match a replay workload and its frame count.')
    }
  }
  let scenario: PerformanceWorkloadRecord['scenario']
  if (raw.scenario !== undefined) {
    if (!isRecord(raw.scenario)) throw new Error('Baseline workload scenario must be an object.')
    rejectUnknown(raw.scenario, ['name', 'sha256', 'frames'], 'Baseline workload scenario')
    scenario = {
      ...(raw.scenario.name !== undefined
        ? { name: requireString(raw.scenario.name, 'Baseline workload scenario name') }
        : {}),
      sha256: requireSha(raw.scenario.sha256, 'Baseline workload scenario sha256'),
      frames: requireInteger(
        raw.scenario.frames,
        'Baseline workload scenario frames',
        MIN_PERFORMANCE_FRAMES,
        MAX_PERFORMANCE_FRAMES
      )
    }
    if (kind !== 'scenario' || scenario.frames !== frames) {
      throw new Error(
        'Baseline workload scenario must match a scenario workload and its frame count.'
      )
    }
  }
  if (kind === 'replay' && replay === undefined) {
    throw new Error('Baseline replay workload is missing its replay metadata.')
  }
  if (kind === 'scenario' && scenario === undefined) {
    throw new Error('Baseline scenario workload is missing its scenario metadata.')
  }
  if (kind === 'frames' && (replay !== undefined || scenario !== undefined)) {
    throw new Error('Baseline frames workload must not include replay or scenario metadata.')
  }
  const hash = requireSha(raw.hash, 'Baseline workload hash')
  const withoutHash: Omit<PerformanceWorkloadRecord, 'hash'> = {
    kind,
    frames,
    warmupFrames,
    boundaryLine,
    videoStandard,
    ...(model !== undefined ? { model } : {}),
    ...(marker !== undefined ? { marker } : {}),
    ...(replay !== undefined ? { replay } : {}),
    ...(scenario !== undefined ? { scenario } : {})
  }
  if (computePerformanceWorkloadHash(withoutHash) !== hash) {
    throw new Error(
      'Baseline workload hash does not match its workload definition; the baseline is corrupt.'
    )
  }
  return { ...withoutHash, hash }
}

export function parsePerformanceBaselineManifest(
  raw: unknown,
  expectedName?: string
): PerformanceBaselineManifest {
  if (!isRecord(raw)) throw new Error('Performance baseline manifest must be an object.')
  rejectUnknown(
    raw,
    [
      'schemaVersion',
      'name',
      'build',
      'labels',
      'pinnedPrg',
      'machine',
      'model',
      'videoStandard',
      'viceVersion',
      'workload',
      'thresholds',
      'metrics',
      'createdAt',
      'serverVersion'
    ],
    'Performance baseline manifest'
  )
  if (raw.schemaVersion !== 1)
    throw new Error('Performance baseline manifest schemaVersion must be 1.')
  const name = validatePerformanceName(raw.name)
  if (expectedName !== undefined && name !== expectedName) {
    throw new Error(
      `Performance baseline manifest name "${name}" does not match "${expectedName}".`
    )
  }
  const build = validateBuildIdentityObject(raw.build, `Baseline "${name}" build`)
  if (!isRecord(raw.labels)) throw new Error(`Baseline "${name}" labels must be an object.`)
  const labels = validateLabels(raw.labels as Record<string, number>)
  if (build.labelsSha256 !== undefined) {
    if (computeLabelsSha256(labels) !== build.labelsSha256) {
      throw new Error(
        `Baseline "${name}" labels do not match the build labelsSha256; the baseline is corrupt.`
      )
    }
  } else if (Object.keys(labels).length > 0) {
    throw new Error(`Baseline "${name}" has labels but its build identity has no labelsSha256.`)
  }
  if (!isRecord(raw.pinnedPrg)) throw new Error(`Baseline "${name}" pinnedPrg must be an object.`)
  rejectUnknown(raw.pinnedPrg, ['file', 'sha256', 'bytes'], `Baseline "${name}" pinnedPrg`)
  const expectedFile = `${name}-${build.buildId}.prg`
  if (raw.pinnedPrg.file !== expectedFile) {
    throw new Error(
      `Baseline "${name}" pinned PRG file must be "${expectedFile}", not "${String(raw.pinnedPrg.file)}".`
    )
  }
  const pinnedPrg: PerformancePinnedPrg = {
    file: expectedFile,
    sha256: requireSha(raw.pinnedPrg.sha256, `Baseline "${name}" pinnedPrg sha256`),
    bytes: requireInteger(
      raw.pinnedPrg.bytes,
      `Baseline "${name}" pinnedPrg bytes`,
      2,
      Number.MAX_SAFE_INTEGER
    )
  }
  if (pinnedPrg.sha256 !== build.prgSha256 || pinnedPrg.bytes !== build.prgBytes) {
    throw new Error(`Baseline "${name}" pinned PRG hash or size does not match its build identity.`)
  }
  if (typeof raw.machine !== 'string' || !MACHINES.has(raw.machine as MachineId)) {
    throw new Error(`Baseline "${name}" machine must be a supported machine ID.`)
  }
  const machine = raw.machine as MachineId
  if (machine !== build.machine) {
    throw new Error(
      `Baseline "${name}" machine "${machine}" does not match its build machine "${build.machine}".`
    )
  }
  const model = validateOptionalModel(raw.model)
  if (
    typeof raw.videoStandard !== 'string' ||
    !VIDEO_STANDARDS.has(raw.videoStandard as VideoStandard)
  ) {
    throw new Error(`Baseline "${name}" videoStandard must be PAL or NTSC.`)
  }
  const videoStandard = raw.videoStandard as VideoStandard
  const viceVersion = requireString(raw.viceVersion, `Baseline "${name}" viceVersion`)
  const workload = validateWorkloadRecord(raw.workload)
  if (workload.videoStandard !== videoStandard) {
    throw new Error(`Baseline "${name}" videoStandard does not match its workload videoStandard.`)
  }
  if ((workload.model ?? undefined) !== (model ?? undefined)) {
    throw new Error(`Baseline "${name}" model does not match its workload model.`)
  }
  if (!isRecord(raw.thresholds)) {
    throw new Error(`Baseline "${name}" thresholds must be an object.`)
  }
  for (const field of [
    'frameBudgetRegressionPercent',
    'totalCyclesRegressionPercent',
    'maxOverrunFramesDelta'
  ] as const) {
    if (raw.thresholds[field] === undefined) {
      throw new Error(
        `Baseline "${name}" thresholds is missing "${field}"; the baseline is corrupt.`
      )
    }
  }
  const thresholds = normalizePerformanceThresholds(
    raw.thresholds as unknown as PerformanceThresholdsInput
  )
  const metrics = validateMetricsSnapshot(raw.metrics, `Baseline "${name}" metrics`)
  const createdAt = requireString(raw.createdAt, `Baseline "${name}" createdAt`)
  if (Number.isNaN(Date.parse(createdAt))) {
    throw new Error(`Baseline "${name}" createdAt must be a valid ISO date.`)
  }
  const serverVersion = requireString(raw.serverVersion, `Baseline "${name}" serverVersion`)
  return {
    schemaVersion: 1,
    name,
    build,
    labels,
    pinnedPrg,
    machine,
    ...(model !== undefined ? { model } : {}),
    videoStandard,
    viceVersion,
    workload,
    thresholds,
    metrics,
    createdAt,
    serverVersion
  }
}

export function buildPerformanceBaselineManifest(input: {
  name: string
  build: BuildIdentity
  labels: Record<string, number>
  machine: MachineId
  model?: string
  videoStandard: VideoStandard
  viceVersion: string
  workload: PerformanceWorkloadRecord
  thresholds: PerformanceThresholds
  metrics: PerformanceMetricsSnapshot
  createdAt: string
  serverVersion: string
}): PerformanceBaselineManifest {
  const name = validatePerformanceName(input.name)
  const build = validateBuildIdentityObject(input.build, `Baseline "${name}" build`)
  if (input.machine !== build.machine) {
    throw new Error(
      `Baseline "${name}" machine "${input.machine}" does not match build machine "${build.machine}".`
    )
  }
  const model = validateOptionalModel(input.model)
  const manifest: PerformanceBaselineManifest = {
    schemaVersion: 1,
    name,
    build,
    labels: validateLabels(input.labels),
    pinnedPrg: {
      file: `${name}-${build.buildId}.prg`,
      sha256: build.prgSha256,
      bytes: build.prgBytes
    },
    machine: input.machine,
    ...(model !== undefined ? { model } : {}),
    videoStandard: input.videoStandard,
    viceVersion: requireString(input.viceVersion, 'Performance baseline viceVersion'),
    workload: validateWorkloadRecord(input.workload),
    thresholds: normalizePerformanceThresholds(input.thresholds),
    metrics: validateMetricsSnapshot(input.metrics, 'Performance baseline metrics'),
    createdAt: input.createdAt,
    serverVersion: requireString(input.serverVersion, 'Performance baseline serverVersion')
  }
  return parsePerformanceBaselineManifest(manifest, name)
}

async function benchmarksDirectory(store: ArtifactStore, create: boolean): Promise<string | null> {
  const root = resolve(store.root)
  const directory = join(root, 'benchmarks')
  const existing = await lstatIfExists(directory)
  if (!existing) {
    if (!create) return null
    await mkdir(root, { recursive: true, mode: DIRECTORY_MODE })
    try {
      await mkdir(directory, { mode: DIRECTORY_MODE })
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') throw error
    }
    await chmod(directory, DIRECTORY_MODE).catch(() => undefined)
  }
  const info = await lstatIfExists(directory)
  if (!info) {
    if (!create) return null
    throw new Error('Could not create the benchmarks artifact directory.')
  }
  if (info.isSymbolicLink()) {
    throw new Error('The benchmarks artifact directory uses a symlink, which is not allowed.')
  }
  if (!info.isDirectory()) {
    throw new Error('The benchmarks artifact path exists but is not a directory.')
  }
  await assertNoSymlinkPath(root, directory, 'The benchmarks artifact directory')
  return directory
}

function artifactRefFor(
  manifest: PerformanceBaselineManifest,
  manifestPath: string,
  prgPath: string
): PerformanceArtifactReference {
  return {
    name: manifest.name,
    manifestPath,
    manifestRef: `benchmarks/${manifest.name}.json`,
    prgPath,
    prgRef: `benchmarks/${manifest.pinnedPrg.file}`,
    prgSha256: manifest.pinnedPrg.sha256,
    prgBytes: manifest.pinnedPrg.bytes
  }
}

export async function loadPerformanceBaseline(
  store: ArtifactStore,
  name: string
): Promise<LoadedPerformanceBaseline> {
  const validated = validatePerformanceName(name)
  const directory = await benchmarksDirectory(store, false)
  if (directory === null) {
    throw new Error(
      `Performance baseline "${validated}" was not found in the benchmarks artifact store; save it with performance_regression save_baseline.`
    )
  }
  const manifestPath = join(directory, `${validated}.json`)
  const manifestRef = `benchmarks/${validated}.json`
  const info = await lstatIfExists(manifestPath)
  if (!info) {
    throw new Error(
      `Performance baseline "${validated}" was not found in the benchmarks artifact store; save it with performance_regression save_baseline.`
    )
  }
  await assertNoSymlinkPath(
    store.root,
    manifestPath,
    `Performance baseline "${validated}" manifest`
  )
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error(
      `Performance baseline "${validated}" manifest is a symlink or non-regular file.`
    )
  }
  if (info.size > MAX_MANIFEST_BYTES) {
    throw new Error(`Performance baseline "${validated}" manifest exceeds the 16 MB limit.`)
  }
  let text: string
  try {
    text = await readFile(manifestPath, 'utf8')
  } catch (error) {
    throw new Error(
      `Could not read performance baseline "${validated}" manifest: ${sentence(errorMessage(error))}`,
      { cause: error }
    )
  }
  let parsedRaw: unknown
  try {
    parsedRaw = JSON.parse(text) as unknown
  } catch (error) {
    throw new Error(
      `Performance baseline "${validated}" manifest "${manifestRef}" contains invalid JSON; delete it or save a new baseline.`,
      { cause: error }
    )
  }
  let manifest: PerformanceBaselineManifest
  try {
    manifest = parsePerformanceBaselineManifest(parsedRaw, validated)
  } catch (error) {
    throw new Error(
      `Performance baseline "${validated}" manifest is invalid: ${sentence(errorMessage(error))}`,
      { cause: error }
    )
  }
  const prgPath = join(directory, manifest.pinnedPrg.file)
  const prgRef = `benchmarks/${manifest.pinnedPrg.file}`
  const prgInfo = await lstatIfExists(prgPath)
  if (!prgInfo) {
    throw new Error(
      `Performance baseline "${validated}" is missing its pinned PRG "${prgRef}"; delete or recreate the baseline.`
    )
  }
  await assertNoSymlinkPath(store.root, prgPath, `Performance baseline "${validated}" pinned PRG`)
  if (prgInfo.isSymbolicLink() || !prgInfo.isFile()) {
    throw new Error(
      `Performance baseline "${validated}" pinned PRG "${prgRef}" is a symlink or non-regular file.`
    )
  }
  const prgBytes = await readFile(prgPath)
  if (prgBytes.length !== manifest.pinnedPrg.bytes) {
    throw new Error(
      `Performance baseline "${validated}" pinned PRG size ${prgBytes.length} does not match the recorded ${manifest.pinnedPrg.bytes} bytes.`
    )
  }
  const digest = sha256Hex(prgBytes)
  if (digest !== manifest.pinnedPrg.sha256 || digest !== manifest.build.prgSha256) {
    throw new Error(
      `Performance baseline "${validated}" pinned PRG SHA-256 ${digest} does not match the recorded hash ${manifest.pinnedPrg.sha256}; delete or recreate the baseline.`
    )
  }
  if (
    prgBytes.length < 2 ||
    prgBytes.readUInt16LE(0) !== manifest.build.loadAddress ||
    prgBytes.length - 2 !== manifest.build.payloadLength
  ) {
    throw new Error(
      `Performance baseline "${validated}" pinned PRG header does not match its build identity; delete or recreate the baseline.`
    )
  }
  return {
    manifest,
    manifestPath,
    manifestRef,
    prgPath,
    prgRef,
    prgBytes,
    artifactRef: artifactRefFor(manifest, manifestPath, prgPath)
  }
}

async function preflightBaselineName(store: ArtifactStore, name: string): Promise<void> {
  const validated = validatePerformanceName(name)
  const directory = await benchmarksDirectory(store, false).catch((error: unknown) => {
    throw wrappedError(error)
  })
  if (directory === null) return
  const manifestPath = join(directory, `${validated}.json`)
  if ((await lstatIfExists(manifestPath)) !== null) {
    throw new Error(
      `Performance baseline "${validated}" already exists; delete it first or choose another name.`
    )
  }
  const entries = await readdir(directory)
  const pinPattern = new RegExp(
    `^${validated.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-[0-9a-f]{64}\\.prg$`
  )
  if (entries.some((entry) => pinPattern.test(entry))) {
    throw new Error(
      `Performance baseline "${validated}" already has a pinned PRG in the benchmarks store; delete it first or choose another name.`
    )
  }
}

export async function savePerformanceBaselineArtifact(
  store: ArtifactStore,
  manifestInput: PerformanceBaselineManifest,
  prgBytes: Buffer
): Promise<{
  manifestPath: string
  prgPath: string
  manifestRef: string
  prgRef: string
  artifactRef: PerformanceArtifactReference
}> {
  if (!Buffer.isBuffer(prgBytes)) throw new Error('Pinned PRG bytes must be a Buffer.')
  const manifest = parsePerformanceBaselineManifest(manifestInput, manifestInput.name)
  if (
    prgBytes.length !== manifest.build.prgBytes ||
    sha256Hex(prgBytes) !== manifest.build.prgSha256 ||
    prgBytes.length < 2 ||
    prgBytes.readUInt16LE(0) !== manifest.build.loadAddress ||
    prgBytes.length - 2 !== manifest.build.payloadLength
  ) {
    throw new Error(
      `Pinned PRG bytes do not match build "${manifest.build.buildId}" (hash, length or header mismatch); rebuild the project before saving the baseline.`
    )
  }
  await preflightBaselineName(store, manifest.name)
  const directory = await benchmarksDirectory(store, true)
  if (directory === null) throw new Error('Could not create the benchmarks artifact directory.')
  const manifestRef = `benchmarks/${manifest.name}.json`
  const prgRef = `benchmarks/${manifest.pinnedPrg.file}`
  const manifestPath = join(directory, `${manifest.name}.json`)
  const prgPath = join(directory, manifest.pinnedPrg.file)
  await assertNoSymlinkPath(
    store.root,
    manifestPath,
    `Performance baseline "${manifest.name}" manifest`
  )
  await assertNoSymlinkPath(
    store.root,
    prgPath,
    `Performance baseline "${manifest.name}" pinned PRG`
  )
  const existsError = `Performance baseline "${manifest.name}" already exists; delete it first or choose another name.`
  if ((await lstatIfExists(manifestPath)) !== null || (await lstatIfExists(prgPath)) !== null) {
    throw new Error(existsError)
  }
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  let prgInstalled = false
  try {
    await preflightProjectPath(store.root, manifestRef, { expected: 'file' })
    await preflightProjectPath(store.root, prgRef, { expected: 'file' })
    await writeProjectExport(store.root, prgRef, prgBytes, { overwrite: false })
    prgInstalled = true
    await writeProjectExport(store.root, manifestRef, manifestBytes, { overwrite: false })
  } catch (error) {
    if (prgInstalled) await unlink(prgPath).catch(() => undefined)
    const message = errorMessage(error)
    if (/already exists/i.test(message)) throw error
    throw new Error(
      `Could not save performance baseline "${manifest.name}": ${sentence(message)}`,
      { cause: error }
    )
  }
  return {
    manifestPath,
    prgPath,
    manifestRef,
    prgRef,
    artifactRef: artifactRefFor(manifest, manifestPath, prgPath)
  }
}

export async function listPerformanceBaselines(
  store: ArtifactStore
): Promise<PerformanceListOutcome> {
  const directory = await benchmarksDirectory(store, false)
  if (directory === null) return { baselines: [], warnings: [] }
  let entries
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch (error) {
    throw new Error(
      `Could not read the benchmarks artifact directory: ${sentence(errorMessage(error))}`,
      { cause: error }
    )
  }
  const sorted = [...entries].sort((left, right) => left.name.localeCompare(right.name))
  const baselines: PerformanceBaselineSummary[] = []
  const warnings: string[] = []
  const referencedPins = new Set<string>()
  const names = new Set(sorted.map((entry) => entry.name))
  for (const entry of sorted) {
    if (!entry.name.endsWith('.json')) continue
    const label = `benchmarks/${entry.name}`
    if (entry.isSymbolicLink()) {
      warnings.push(`Performance baseline entry "${label}" is a symlink and was skipped.`)
      continue
    }
    if (!entry.isFile()) continue
    const base = entry.name.slice(0, -'.json'.length)
    try {
      validatePerformanceName(base)
      const loaded = await loadPerformanceBaseline(store, base)
      referencedPins.add(loaded.manifest.pinnedPrg.file)
      baselines.push({
        name: loaded.manifest.name,
        buildId: loaded.manifest.build.buildId,
        prgSha256: loaded.manifest.build.prgSha256,
        machine: loaded.manifest.machine,
        ...(loaded.manifest.model !== undefined ? { model: loaded.manifest.model } : {}),
        videoStandard: loaded.manifest.videoStandard,
        viceVersion: loaded.manifest.viceVersion,
        serverVersion: loaded.manifest.serverVersion,
        workload: loaded.manifest.workload,
        thresholds: loaded.manifest.thresholds,
        createdAt: loaded.manifest.createdAt,
        metrics: loaded.manifest.metrics,
        artifactRef: loaded.artifactRef
      })
    } catch (error) {
      warnings.push(sentence(errorMessage(error)))
    }
  }
  for (const entry of sorted) {
    if (!entry.name.endsWith('.prg')) continue
    if (entry.isSymbolicLink()) {
      warnings.push(`Pinned PRG "benchmarks/${entry.name}" is a symlink and was skipped.`)
      continue
    }
    if (!entry.isFile()) continue
    if (referencedPins.has(entry.name)) continue
    const base = entry.name.replace(/-[0-9a-f]{64}\.prg$/, '')
    if (names.has(`${base}.json`)) continue
    warnings.push(
      `Pinned PRG "benchmarks/${entry.name}" has no valid baseline manifest and was ignored; delete it or recreate the baseline.`
    )
  }
  baselines.sort((left, right) => left.name.localeCompare(right.name))
  return { baselines, warnings }
}

export async function deletePerformanceBaseline(
  store: ArtifactStore,
  name: string
): Promise<PerformanceDeleteOutcome> {
  const validated = validatePerformanceName(name)
  const directory = await benchmarksDirectory(store, false)
  if (directory === null) {
    throw new Error(
      `Performance baseline "${validated}" was not found in the benchmarks artifact store; nothing was deleted.`
    )
  }
  const manifestPath = join(directory, `${validated}.json`)
  const warnings: string[] = []
  const pinPattern = new RegExp(
    `^${validated.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-[0-9a-f]{64}\\.prg$`
  )
  let manifestExists = false
  let referencedPin: string | undefined
  const manifestInfo = await lstatIfExists(manifestPath)
  if (manifestInfo) {
    await assertNoSymlinkPath(
      store.root,
      manifestPath,
      `Performance baseline "${validated}" manifest`
    )
    if (manifestInfo.isSymbolicLink() || !manifestInfo.isFile()) {
      throw new Error(
        `Performance baseline "${validated}" manifest is a symlink or non-regular file.`
      )
    }
    manifestExists = true
    try {
      const text = await readFile(manifestPath, 'utf8')
      const manifest = parsePerformanceBaselineManifest(JSON.parse(text) as unknown, validated)
      referencedPin = manifest.pinnedPrg.file
    } catch (error) {
      warnings.push(
        `Performance baseline "${validated}" manifest is corrupt (${sentence(errorMessage(error))}); deleting matching pinned PRG files by name.`
      )
    }
  }
  let pinFiles: string[]
  if (referencedPin !== undefined) {
    pinFiles = [referencedPin]
  } else {
    const entries = await readdir(directory).catch(() => [] as string[])
    pinFiles = entries.filter((entry) => pinPattern.test(entry)).sort()
  }
  const existingPins: string[] = []
  for (const pinFile of pinFiles) {
    const prgPath = join(directory, pinFile)
    const info = await lstatIfExists(prgPath)
    if (!info) continue
    await assertNoSymlinkPath(store.root, prgPath, `Performance baseline "${validated}" pinned PRG`)
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new Error(
        `Performance baseline "${validated}" pinned PRG is a symlink or non-regular file.`
      )
    }
    existingPins.push(prgPath)
  }
  if (!manifestExists && existingPins.length === 0) {
    throw new Error(
      `Performance baseline "${validated}" was not found in the benchmarks artifact store; nothing was deleted.`
    )
  }
  if (!manifestExists) warnings.push(`Performance baseline "${validated}" had no manifest file.`)
  if (existingPins.length === 0) {
    warnings.push(`Performance baseline "${validated}" had no pinned PRG file.`)
  }
  const targets = [...(manifestExists ? [manifestPath] : []), ...existingPins]
  const moved: Array<{ target: string; temporary: string }> = []
  try {
    for (const target of targets) {
      const temporary = join(directory, artifactTempName('del'))
      await rename(target, temporary)
      moved.push({ target, temporary })
    }
  } catch (error) {
    for (const entry of [...moved].reverse()) {
      await rename(entry.temporary, entry.target).catch(() => undefined)
    }
    throw new Error(
      `Could not delete performance baseline "${validated}": ${sentence(errorMessage(error))}`,
      { cause: error }
    )
  }
  for (const entry of moved) {
    await rm(entry.temporary, { force: true }).catch(() => undefined)
  }
  return {
    name: validated,
    deleted: {
      ...(manifestExists ? { manifestPath } : {}),
      ...(existingPins.length > 0 ? { prgPath: existingPins[0] } : {})
    },
    warnings
  }
}

export async function resolvePerformanceBuildCandidate(
  source: PerformanceCandidateSource,
  buildId: string | undefined,
  context: PerformanceResolveContext
): Promise<ResolvedPerformanceBuild> {
  if (source !== 'last_build' && source !== 'running' && source !== 'build_id') {
    throw new Error(
      'Performance regression candidate must be "last_build", "running" or "build_id".'
    )
  }
  if (source === 'build_id' && (typeof buildId !== 'string' || buildId.length === 0)) {
    throw new Error("Performance regression candidate 'build_id' requires buildId.")
  }
  let identity: BuildIdentity
  if (source === 'last_build') {
    const last = context.lastBuild
    const lastIdentity = last?.ok === true ? last.artifacts.build : undefined
    if (lastIdentity === undefined) {
      throw new Error(
        'Performance regression candidate "last_build" requires a successful last build with a verified build identity; build the project first.'
      )
    }
    identity = lastIdentity
  } else if (source === 'running') {
    if (!context.primary.live || context.primary.runningBuild === undefined) {
      throw new Error(
        'Performance regression candidate "running" requires a live primary session with a verified running build identity; call run or start first.'
      )
    }
    identity = context.primary.runningBuild
  } else {
    try {
      identity = await readBuildManifest(context.store, buildId as string)
    } catch (error) {
      throw wrappedError(error)
    }
  }
  try {
    const verified = await verifyBuildArtifact(context.store, identity)
    const entryResolution = entryAddressForBuildTarget(identity, verified.labels, context.lastBuild)
    const resolvedEntry =
      context.lastBuild?.ok === true &&
      context.lastBuild.artifacts.build?.buildId === identity.buildId
        ? context.lastBuild.resolvedEntry
        : undefined
    void entryResolution
    return {
      identity,
      prgPath: verified.prgPath,
      labels: verified.labels,
      ...(resolvedEntry !== undefined ? { resolvedEntry } : {})
    }
  } catch (error) {
    throw wrappedError(error)
  }
}

function valueForUnavailable(
  baselineValue: number | undefined,
  candidateValue: number | undefined,
  baselineReason: string | undefined,
  candidateReason: string | undefined,
  metric: string,
  threshold: number,
  warnings: string[]
): {
  delta: PerformanceMetricDelta
  regression?: PerformanceRegressionEntry
} {
  const base = baselineValue === undefined ? 'unavailable' : baselineValue
  const cand = candidateValue === undefined ? 'unavailable' : candidateValue
  const reasons: string[] = []
  if (baselineValue === undefined) {
    reasons.push(`baseline ${baselineReason ?? 'metric is unavailable'}`)
  }
  if (candidateValue === undefined) {
    reasons.push(`candidate ${candidateReason ?? 'metric is unavailable'}`)
  }
  const note = `Unavailable metric: ${reasons.join('; ')}.`
  warnings.push(`Performance metric ${metric} is unavailable (${reasons.join('; ')}).`)
  const delta: PerformanceMetricDelta = {
    baseline: base,
    candidate: cand,
    delta: null,
    percent: null,
    status: 'unavailable',
    threshold,
    note
  }
  return {
    delta,
    regression: {
      metric,
      baseline: base,
      candidate: cand,
      delta: null,
      percent: null,
      threshold,
      severity: 'warn',
      note
    }
  }
}

function compareNumericMetric(input: {
  metric: string
  baseline: number | undefined
  candidate: number | undefined
  baselineUnavailableReason?: string
  candidateUnavailableReason?: string
  threshold: number
  mode: 'percent' | 'absolute-delta'
  regressions: PerformanceRegressionEntry[]
  warnings: string[]
  baselineSnapshot?: PerformanceMetricsSnapshot
  candidateSnapshot?: PerformanceMetricsSnapshot
}): PerformanceMetricDelta {
  const { metric, baseline, candidate, threshold, mode } = input
  if (baseline === undefined || candidate === undefined) {
    const outcome = valueForUnavailable(
      baseline,
      candidate,
      input.baselineUnavailableReason,
      input.candidateUnavailableReason,
      metric,
      threshold,
      input.warnings
    )
    if (outcome.regression !== undefined) input.regressions.push(outcome.regression)
    return outcome.delta
  }
  const delta = candidate - baseline
  if (baseline === 0) {
    if (mode === 'absolute-delta') {
      const exceed = delta > threshold
      const note = `Threshold is an absolute delta of ${threshold}; baseline ${metric} is 0 so percent change is undefined.`
      if (exceed) {
        input.regressions.push({
          metric,
          baseline,
          candidate,
          delta,
          percent: null,
          threshold,
          severity: 'fail',
          note: `Exceeds max absolute delta ${threshold}.`
        })
      }
      return {
        baseline,
        candidate,
        delta,
        percent: null,
        status: exceed ? 'fail' : 'ok',
        threshold,
        note
      }
    }
    const note = `Baseline ${metric} is 0; percent change is undefined, so the absolute delta ${delta} is reported.`
    if (candidate > 0) {
      input.warnings.push(
        `Baseline ${metric} is 0; percent change is undefined and the absolute delta ${delta} is reported without failing the threshold.`
      )
      input.regressions.push({
        metric,
        baseline,
        candidate,
        delta,
        percent: null,
        threshold,
        severity: 'warn',
        note
      })
      return {
        baseline,
        candidate,
        delta,
        percent: null,
        status: 'warn',
        threshold,
        note
      }
    }
    return {
      baseline,
      candidate,
      delta: 0,
      percent: null,
      status: 'ok',
      threshold,
      note
    }
  }
  const percent = round6((delta / baseline) * 100)
  const exceed = mode === 'percent' ? percent > threshold : delta > threshold
  const status = exceed ? 'fail' : 'ok'
  if (exceed) {
    input.regressions.push({
      metric,
      baseline,
      candidate,
      delta,
      percent,
      threshold,
      severity: 'fail',
      ...(mode === 'absolute-delta' ? { note: `Exceeds max absolute delta ${threshold}.` } : {})
    })
  }
  return {
    baseline,
    candidate,
    delta,
    percent,
    status,
    threshold,
    ...(mode === 'absolute-delta'
      ? { note: `Threshold is an absolute delta of ${threshold}.` }
      : {})
  }
}

const completeProfileRoutines = new WeakMap<PerformanceProfileMetric, PerformanceProfileRoutine[]>()

function findRoutine(
  profile: PerformanceMetricsSnapshot['profile'],
  key: string
): PerformanceProfileRoutine | undefined {
  if (profile === undefined || !profile.available) return undefined
  const routines = completeProfileRoutines.get(profile) ?? profile.routines
  const lower = key.toLowerCase()
  let prefixedDigits: string | undefined
  if (lower.startsWith('$')) prefixedDigits = lower.slice(1)
  else if (lower.startsWith('0x')) prefixedDigits = lower.slice(2)
  if (prefixedDigits !== undefined) {
    if (/^[0-9a-f]+$/.test(prefixedDigits)) {
      const targetAddress = Number.parseInt(prefixedDigits, 16)
      return routines.find((routine) => routine.address === targetAddress)
    }
  }
  return routines.find((routine) => {
    if (routine.symbol === key) return true
    const address = routine.address
    if (lower === address.toString(16).padStart(4, '0')) return true
    return lower === String(address)
  })
}

export function comparePerformanceMetrics(
  baseline: PerformanceMetricsSnapshot,
  candidate: PerformanceMetricsSnapshot,
  thresholdsInput: PerformanceThresholds | PerformanceThresholdsInput,
  options: { metrics?: PerformanceMetricName[] } = {}
): PerformanceMetricComparison {
  const thresholds = normalizePerformanceThresholds(thresholdsInput)
  const warnings: string[] = []
  const regressions: PerformanceRegressionEntry[] = []
  const selected = options.metrics ?? [...DEFAULT_PERFORMANCE_METRICS, 'heatmapPeak', 'sid']
  const includeFrameBudget = selected.includes('frameBudget') || selected.includes('overruns')
  const totalCycles = compareNumericMetric({
    metric: 'totalCycles',
    baseline: baseline.totalCycles,
    candidate: candidate.totalCycles,
    threshold: thresholds.totalCyclesRegressionPercent,
    mode: 'percent',
    regressions,
    warnings,
    baselineSnapshot: baseline,
    candidateSnapshot: candidate
  })
  const metrics: PerformanceComparisonMetrics = { totalCycles, routines: {} }
  if (includeFrameBudget) {
    const baseFb = baseline.frameBudget
    const candFb = candidate.frameBudget
    const baseAvailable = baseFb !== undefined && baseFb.available
    const candAvailable = candFb !== undefined && candFb.available
    const baseReason =
      baseFb === undefined
        ? 'frameBudget metric was not measured'
        : baseFb.available
          ? undefined
          : baseFb.reason
    const candReason =
      candFb === undefined
        ? 'frameBudget metric was not measured'
        : candFb.available
          ? undefined
          : candFb.reason
    if (selected.includes('frameBudget')) {
      metrics.frameBudgetAvgWorkCycles = compareNumericMetric({
        metric: 'frameBudget.avgWorkCycles',
        baseline: baseAvailable ? baseFb.avgWorkCycles : undefined,
        candidate: candAvailable ? candFb.avgWorkCycles : undefined,
        ...(baseAvailable ? {} : { baselineUnavailableReason: baseReason }),
        ...(candAvailable ? {} : { candidateUnavailableReason: candReason }),
        threshold: thresholds.frameBudgetRegressionPercent,
        mode: 'percent',
        regressions,
        warnings,
        baselineSnapshot: baseline,
        candidateSnapshot: candidate
      })
      metrics.frameBudgetPeakWorkCycles = compareNumericMetric({
        metric: 'frameBudget.peakWorkCycles',
        baseline: baseAvailable ? baseFb.peakWorkCycles : undefined,
        candidate: candAvailable ? candFb.peakWorkCycles : undefined,
        ...(baseAvailable ? {} : { baselineUnavailableReason: baseReason }),
        ...(candAvailable ? {} : { candidateUnavailableReason: candReason }),
        threshold: thresholds.frameBudgetRegressionPercent,
        mode: 'percent',
        regressions,
        warnings,
        baselineSnapshot: baseline,
        candidateSnapshot: candidate
      })
    }
    if (selected.includes('overruns')) {
      metrics.overrunFrames = compareNumericMetric({
        metric: 'frameBudget.overrunFrames',
        baseline: baseAvailable ? baseFb.overrunFrames : undefined,
        candidate: candAvailable ? candFb.overrunFrames : undefined,
        ...(baseAvailable ? {} : { baselineUnavailableReason: baseReason }),
        ...(candAvailable ? {} : { candidateUnavailableReason: candReason }),
        threshold: thresholds.maxOverrunFramesDelta,
        mode: 'absolute-delta',
        regressions,
        warnings,
        baselineSnapshot: baseline,
        candidateSnapshot: candidate
      })
      if (baseAvailable && candAvailable) {
        const baseValue = baseFb.overrunCycles
        const candValue = candFb.overrunCycles
        const delta = candValue - baseValue
        const baselineZero = baseValue === 0
        metrics.overrunCycles = {
          baseline: baseValue,
          candidate: candValue,
          delta,
          percent: baselineZero ? null : round6((delta / baseValue) * 100),
          status: baselineZero && candValue > 0 ? 'warn' : 'ok',
          ...(baselineZero
            ? {
                note: `Baseline frameBudget.overrunCycles is 0; percent change is undefined and the absolute delta ${delta} is reported.`
              }
            : {})
        }
      } else {
        const outcome = valueForUnavailable(
          baseAvailable ? baseFb.overrunCycles : undefined,
          candAvailable ? candFb.overrunCycles : undefined,
          baseAvailable ? undefined : baseReason,
          candAvailable ? undefined : candReason,
          'frameBudget.overrunCycles',
          0,
          warnings
        )
        metrics.overrunCycles = outcome.delta
        delete metrics.overrunCycles.threshold
      }
    }
  }
  if (thresholds.routineRegressionPercent !== undefined) {
    for (const [routineKey, threshold] of Object.entries(thresholds.routineRegressionPercent)) {
      const metric = `profile.routine.${routineKey}.totalCycles`
      const baseProfile = baseline.profile
      const candProfile = candidate.profile
      const baseRoutine = findRoutine(baseProfile, routineKey)
      const candRoutine = findRoutine(candProfile, routineKey)
      const baseReason =
        baseProfile === undefined
          ? 'profile metric was not measured'
          : baseProfile.available
            ? `routine "${routineKey}" was not found in the baseline profile`
            : baseProfile.reason
      const candReason =
        candProfile === undefined
          ? 'profile metric was not measured'
          : candProfile.available
            ? `routine "${routineKey}" was not found in the candidate profile`
            : candProfile.reason
      const delta = compareNumericMetric({
        metric,
        baseline: baseRoutine?.totalCycles,
        candidate: candRoutine?.totalCycles,
        ...(baseRoutine !== undefined ? {} : { baselineUnavailableReason: baseReason }),
        ...(candRoutine !== undefined ? {} : { candidateUnavailableReason: candReason }),
        threshold,
        mode: 'percent',
        regressions,
        warnings,
        baselineSnapshot: baseline,
        candidateSnapshot: candidate
      })
      if (baseRoutine !== undefined && candRoutine !== undefined) {
        // The generic label says "profile.routine..." which is enough for reports.
      }
      metrics.routines[routineKey] = delta
    }
  }
  const ok = !regressions.some((entry) => entry.severity === 'fail')
  return {
    ok,
    regressions,
    metrics,
    warnings: dedupe(warnings)
  }
}

function readRegister(registers: ViceRegisterMap, name: string): number {
  const direct = registers[name]
  if (direct !== undefined) return direct
  const upper = name.toUpperCase()
  for (const [key, value] of Object.entries(registers)) {
    if (key.toUpperCase() === upper) return value
  }
  return 0
}

function derivedCycles(
  profile: { cyclesPerLine: number | null; linesPerFrame: number | null },
  frame: number,
  boundaryLine: number,
  rasterLine: number,
  rasterCycle: number
): number {
  if (profile.cyclesPerLine === null || profile.linesPerFrame === null) return 0
  const linesPerFrame = profile.linesPerFrame
  const relativeLine =
    rasterLine >= boundaryLine
      ? rasterLine - boundaryLine
      : rasterLine + linesPerFrame - boundaryLine
  return (
    frame * profile.cyclesPerLine * linesPerFrame +
    relativeLine * profile.cyclesPerLine +
    rasterCycle
  )
}

function timeoutError(budgetMs: number, detail: string): Error {
  return new Error(
    `Performance regression measurement timed out after ${Math.round(budgetMs)} ms while ${detail}; reduce frames or simplify the workload and retry.`
  )
}

function isStopTimeout(error: unknown): error is Error {
  return error instanceof Error && STOP_TIMEOUT_PATTERN.test(error.message)
}

async function awaitWithinDeadline<T>(
  operation: () => Promise<T>,
  deadline: number,
  budgetMs: number,
  detail: string
): Promise<T> {
  const left = deadline - Date.now()
  if (left <= 0) throw timeoutError(budgetMs, detail)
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
          () => reject(timeoutError(budgetMs, detail)),
          Math.max(1, Math.ceil(left))
        )
      })
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function awaitWithinTimeout<T>(timeoutMs: number, operation: () => Promise<T>): Promise<T> {
  if (timeoutMs <= 0) return Promise.reject(new CleanupTimeoutError())
  let promise: Promise<T>
  try {
    promise = operation()
  } catch (error) {
    return Promise.reject(error)
  }
  promise.catch(() => undefined)
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new CleanupTimeoutError()), Math.max(1, Math.ceil(timeoutMs)))
    })
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

async function resumeAndWaitOnce(
  session: PerformanceSession,
  timeoutMs: number,
  overallDeadline: number
): Promise<StopInfo> {
  const left = Math.min(Math.ceil(timeoutMs), Math.max(1, overallDeadline - Date.now()))
  const bounded = Math.max(1, left)
  const stopped = session.waitForStop(bounded)
  stopped.catch(() => undefined)
  const running = session.run()
  running.catch(() => undefined)
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`VICE did not stop within ${bounded} ms.`)), bounded)
  })
  deadline.catch(() => undefined)
  const stopRejection = stopped.then(
    () => new Promise<never>(() => undefined),
    (error) => Promise.reject(error)
  )
  stopRejection.catch(() => undefined)
  try {
    await Promise.race([running, stopRejection, deadline])
    return await Promise.race([stopped, deadline])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    running.catch(() => undefined)
    stopped.catch(() => undefined)
    stopRejection.catch(() => undefined)
  }
}

function profileToRoutine(row: ProfileRow): PerformanceProfileRoutine {
  return {
    address: row.address,
    ...(row.symbol !== undefined ? { symbol: row.symbol } : {}),
    ...(row.offset !== undefined ? { offset: row.offset } : {}),
    totalCycles: row.totalCycles,
    selfCycles: row.selfCycles,
    totalPercent: row.totalPercent,
    selfPercent: row.selfPercent
  }
}

function sumSelfCycles(rows: readonly PerformanceProfileRoutine[]): number {
  return rows.reduce((sum, row) => sum + row.selfCycles, 0)
}

interface TempJoystickController {
  apply(port: 1 | 2, action: 'set' | 'press' | 'release', mask: number): Promise<void>
  releaseAll(): Promise<void>
}

function createTempJoystickController(session: PerformanceSession): TempJoystickController {
  const originals = new Map<1 | 2, ViceResource>()
  const touched = new Set<1 | 2>()

  const requireMethods = (): void => {
    if (
      typeof session.getResource !== 'function' ||
      typeof session.setResource !== 'function' ||
      typeof session.setJoyport !== 'function'
    ) {
      throw new Error(
        'Performance scenario joystick steps require a temporary VICE session with joystick resource support.'
      )
    }
  }

  const ensure = async (port: 1 | 2): Promise<boolean> => {
    requireMethods()
    const name = JOYPORT_DEVICE_RESOURCES[port]
    const current = await session.getResource!(name)
    const value =
      typeof current.value === 'number' ? current.value : Number.parseInt(String(current.value), 10)
    if (!Number.isInteger(value)) {
      throw new Error(
        `VICE resource ${name} returned a non-integer joystick device "${String(current.value)}".`
      )
    }
    if (value === JOYPORT_IO_SIMULATION_DEVICE) {
      if (!originals.has(port)) originals.set(port, current)
      return false
    }
    await session.setResource!(name, JOYPORT_IO_SIMULATION_DEVICE, current.type)
    originals.set(port, current)
    return true
  }

  const restore = async (port: 1 | 2): Promise<void> => {
    const original = originals.get(port)
    if (!original) return
    await session.setResource!(JOYPORT_DEVICE_RESOURCES[port], original.value, original.type)
    originals.delete(port)
  }

  const releasePort = async (port: 1 | 2): Promise<void> => {
    requireMethods()
    touched.delete(port)
    await ensure(port)
    try {
      await session.setJoyport!(port, JOYSTICK_NEUTRAL_LINES)
    } catch (error) {
      await restore(port).catch(() => undefined)
      throw error
    }
    await restore(port)
  }

  return {
    async apply(port, action, mask) {
      touched.add(port)
      if (action === 'release') {
        await releasePort(port)
        return
      }
      requireMethods()
      const configured = await ensure(port)
      try {
        await session.setJoyport!(port, ~mask & JOYSTICK_NEUTRAL_LINES)
      } catch (error) {
        if (configured) await restore(port).catch(() => undefined)
        touched.delete(port)
        throw error
      }
      if (mask === 0) {
        await restore(port)
        touched.delete(port)
      }
    },
    async releaseAll() {
      for (const port of [...touched].sort((left, right) => left - right)) {
        await releasePort(port).catch(() => undefined)
      }
    }
  }
}

function joystickMask(step: Extract<PerformanceScenarioStep, { op: 'joystick' }>): number {
  let mask = 0
  if (step.up === true) mask |= 1
  if (step.down === true) mask |= 2
  if (step.left === true) mask |= 4
  if (step.right === true) mask |= 8
  if (step.fire === true) mask |= 16
  return mask
}

async function waitForPerformanceEntryStop(
  session: PerformanceSession,
  entryCheckpoint: number,
  deadline: number,
  budgetMs: number
): Promise<void> {
  const timeoutErrorForEntry = (): Error => timeoutError(budgetMs, 'waiting for the program entry')
  const bounded = async <T>(promise: Promise<T>): Promise<T> => {
    const left = deadline - Date.now()
    if (left <= 0) throw timeoutErrorForEntry()
    promise.catch(() => undefined)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(timeoutErrorForEntry()), Math.max(1, Math.ceil(left)))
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
    if (Date.now() >= deadline) throw timeoutErrorForEntry()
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
        if (Date.now() >= deadline) throw timeoutErrorForEntry()
        currentWait = session.waitForStop(Math.max(1, deadline - Date.now()))
        currentWait.catch(() => undefined)
        continue
      }
      throw new Error(
        `Performance regression measurement saw an unexpected stop before the program entry (PC $${stop.pc.toString(16).padStart(4, '0')}); remove other breakpoints and retry.`
      )
    }
  } catch (error) {
    currentWait?.catch(() => undefined)
    runTracked?.catch(() => undefined)
    runFailure?.catch(() => undefined)
    if (isStopTimeout(error)) throw timeoutErrorForEntry()
    throw error
  }
}

export async function runPerformanceMeasurement(
  request: PerformanceMeasureRequest,
  deps: PerformanceMeasurementDeps
): Promise<PerformanceMeasurement> {
  if (
    request.workloadKind !== 'frames' &&
    request.workloadKind !== 'replay' &&
    request.workloadKind !== 'scenario'
  ) {
    throw new Error('Performance workload kind must be frames, replay or scenario.')
  }
  if (request.workloadKind === 'replay' && request.replay === undefined) {
    throw new Error('Performance replay workload is missing its validated replay.')
  }
  if (request.workloadKind === 'scenario' && request.scenario === undefined) {
    throw new Error('Performance scenario workload is missing its validated scenario.')
  }
  if (
    !Number.isInteger(request.frames) ||
    request.frames < MIN_PERFORMANCE_FRAMES ||
    request.frames > MAX_PERFORMANCE_FRAMES
  ) {
    throw new Error(
      `Performance regression frames must be an integer between ${MIN_PERFORMANCE_FRAMES} and ${MAX_PERFORMANCE_FRAMES}.`
    )
  }
  if (
    !Number.isInteger(request.warmupFrames) ||
    request.warmupFrames < MIN_PERFORMANCE_WARMUP ||
    request.warmupFrames > MAX_PERFORMANCE_WARMUP
  ) {
    throw new Error(
      `Performance regression warmupFrames must be an integer between ${MIN_PERFORMANCE_WARMUP} and ${MAX_PERFORMANCE_WARMUP}.`
    )
  }
  const requestedMetrics = validatePerformanceMetrics(request.metrics) ?? [
    ...DEFAULT_PERFORMANCE_METRICS
  ]
  const profile = machineProfile(request.machine, request.videoStandard)
  if (
    profile.cyclesPerLine === null ||
    profile.linesPerFrame === null ||
    profile.refreshHz === null
  ) {
    throw new Error(
      'Performance regression is only supported on C64 and C128 because frame stepping requires VIC-II raster geometry.'
    )
  }
  if (
    !Number.isInteger(request.boundaryLine) ||
    request.boundaryLine < 1 ||
    request.boundaryLine > profile.linesPerFrame - 1
  ) {
    throw new Error(
      `Performance regression boundaryLine must be an integer between 1 and ${profile.linesPerFrame - 1} for ${request.videoStandard} frames.`
    )
  }
  if (
    request.timeoutMs !== undefined &&
    (typeof request.timeoutMs !== 'number' ||
      !Number.isFinite(request.timeoutMs) ||
      request.timeoutMs <= 0)
  ) {
    throw new Error('Performance regression timeoutMs must be a positive finite number.')
  }
  const frameCycles = profile.cyclesPerLine * profile.linesPerFrame
  const metricsSelection = requestedMetrics
  const wantsFrameBudget =
    metricsSelection.includes('frameBudget') || metricsSelection.includes('overruns')
  const wantsProfile = metricsSelection.includes('profile')
  const wantsHeatmap = metricsSelection.includes('heatmapPeak')
  const wantsSid = metricsSelection.includes('sid')
  const collectFrameBudget = wantsFrameBudget && request.marker !== undefined
  let resolvedMarker: ReturnType<typeof resolveFrameBudgetMarker> | undefined
  if (collectFrameBudget) {
    try {
      resolvedMarker = resolveFrameBudgetMarker(request.marker, request.labels)
    } catch (error) {
      throw wrappedError(error)
    }
  }
  const totalFrames = request.warmupFrames + request.frames + (collectFrameBudget ? 1 : 0)
  const budgetMs = request.timeoutMs ?? performanceTimeoutMs(totalFrames, profile.refreshHz)
  const deadline = Date.now() + budgetMs
  const warnings: string[] = []
  const session = deps.createSession()
  const toDelete = new Map<number, InternalCheckpointOwner>()
  const markerCheckpoints = new Set<number>()
  let entryCheckpointRemoved = false
  let joystick: TempJoystickController | undefined
  let profileOn = false
  let operationResult: PerformanceMeasurement | undefined
  let failure: unknown
  let cleanupFailure: Error | undefined

  try {
    const entryResolution = entryAddressForBuild({
      identity: request.build,
      labels: request.labels,
      ...(request.resolvedEntry !== undefined ? { resolvedEntry: request.resolvedEntry } : {})
    })
    warnings.push(...entryResolution.warnings)
    const runAddress = entryResolution.address

    await awaitWithinDeadline(
      () =>
        session.start({
          machine: request.machine,
          prgPath: request.prgPath,
          headless: true,
          textMonitor: wantsProfile,
          videoStandard: request.videoStandard === 'PAL' ? 'pal' : 'ntsc',
          ...(request.model !== undefined ? { model: request.model } : {}),
          ...(request.buildStore !== undefined
            ? { build: request.build, buildStore: request.buildStore }
            : {}),
          ...(runAddress !== undefined ? { runAddress, breakpointAddr: runAddress } : {})
        }),
      deadline,
      budgetMs,
      'starting the temporary emulator'
    )
    const entryCheckpoint = session.checkpoint
    if (entryCheckpoint !== undefined) {
      toDelete.set(entryCheckpoint, 'entry')
      if (runAddress !== undefined && supportsRunToEntry(session)) {
        try {
          await awaitWithinDeadline(
            () => session.runToEntry!(Math.max(1, deadline - Date.now())),
            deadline,
            budgetMs,
            'waiting for the program entry'
          )
        } finally {
          // runToEntry owns entry cleanup on both success and failure.
          toDelete.delete(entryCheckpoint)
        }
        entryCheckpointRemoved = true
      } else {
        if (runAddress !== undefined) {
          try {
            await waitForPerformanceEntryStop(session, entryCheckpoint, deadline, budgetMs)
          } catch (error) {
            if (isStopTimeout(error) || Date.now() >= deadline) {
              throw timeoutError(budgetMs, 'waiting for the program entry')
            }
            throw error
          }
        }
        if (!entryCheckpointRemoved) {
          await awaitWithinDeadline(
            () => deleteOwnedCheckpoint(session, 'entry', entryCheckpoint),
            deadline,
            budgetMs,
            'removing the entry checkpoint'
          )
          toDelete.delete(entryCheckpoint)
          entryCheckpointRemoved = true
        }
      }
    } else if (runAddress === undefined) {
      await awaitWithinDeadline(
        () => session.run(),
        deadline,
        budgetMs,
        'resuming the temporary emulator'
      )
    }

    const info = await awaitWithinDeadline(
      () => session.getViceInfo(),
      deadline,
      budgetMs,
      'reading the VICE version'
    )
    const viceVersion = `${info.version[0]}.${info.version[1]}.${info.version[2]}`

    const stepperRef: { current?: FrameStepper } = {}
    const events: FrameBudgetMarkerEvent[] = []
    let measurementStartStepperFrame = request.warmupFrames
    const symbols = new SymbolIndex(request.labels)
    const profileParseOptions: ProfileParseOptions = {
      symbols,
      payload: {
        loadAddress: request.build.loadAddress,
        payloadLength: request.build.payloadLength
      }
    }

    const host: FrameHost = {
      timing: async (): Promise<TimingSnapshot> => {
        const registers = await awaitWithinDeadline(
          () => session.registers(),
          deadline,
          budgetMs,
          'reading registers'
        )
        const rasterLine = readRegister(registers, 'LIN')
        const rasterCycle = readRegister(registers, 'CYC')
        const frame = stepperRef.current?.frame ?? 0
        return {
          cycles: derivedCycles(profile, frame, request.boundaryLine, rasterLine, rasterCycle),
          frame,
          rasterLine,
          rasterCycle,
          videoStandard: request.videoStandard,
          cyclesPerLine: profile.cyclesPerLine,
          linesPerFrame: profile.linesPerFrame,
          frameBoundaryLine: request.boundaryLine,
          atFrameBoundary: rasterLine === request.boundaryLine
        }
      },
      createBoundaryCheckpoint: async () => {
        const id = await awaitWithinDeadline(
          () =>
            createOwnedCheckpoint(
              session,
              'performance',
              {
                start: 0x0000,
                end: 0xffff,
                operation: 0x04,
                stop: true,
                enabled: true,
                temporary: false
              },
              { rearmable: true }
            ),
          deadline,
          budgetMs,
          'arming the boundary checkpoint'
        )
        toDelete.set(id, 'performance')
        return id
      },
      setBoundary: (checkpoint, line) =>
        awaitWithinDeadline(
          () => session.setCondition(checkpoint, rasterCondition(line)),
          deadline,
          budgetMs,
          'setting the boundary condition'
        ),
      resumeAndWait: async (timeoutMs): Promise<FrameStop> => {
        for (;;) {
          if (Date.now() >= deadline) throw timeoutError(budgetMs, 'waiting for a frame boundary')
          let stop: StopInfo
          try {
            stop = await resumeAndWaitOnce(
              session,
              Math.min(timeoutMs, deadline - Date.now()),
              deadline
            )
          } catch (error) {
            if (isStopTimeout(error)) {
              throw new Error(timeoutMessage(budgetMs, 'waiting for a frame boundary'), {
                cause: error
              })
            }
            throw error
          }
          if (stop.checkpoint !== undefined && markerCheckpoints.has(stop.checkpoint)) {
            if (events.length >= 100_000) {
              throw new Error(
                'Performance regression observed more than 100000 marker events; ensure the marker fires at most once per frame.'
              )
            }
            const registers = stop.registers ?? (await session.registers())
            const line = readRegister(registers, 'LIN')
            const cycle = readRegister(registers, 'CYC')
            const frame = stepperRef.current?.frame ?? 0
            events.push({
              frame: frame - measurementStartStepperFrame,
              line,
              cycle,
              cycles: derivedCycles(profile, frame, request.boundaryLine, line, cycle)
            })
            continue
          }
          return {
            pc: stop.pc,
            ...(stop.checkpoint !== undefined ? { checkpoint: stop.checkpoint } : {}),
            registers: stop.registers
          }
        }
      },
      deleteCheckpoint: async (checkpoint) => {
        await awaitWithinDeadline(
          () => deleteOwnedCheckpoint(session, 'performance', checkpoint),
          deadline,
          budgetMs,
          'removing the boundary checkpoint'
        )
        toDelete.delete(checkpoint)
      },
      stepInstruction: async () => {
        if (typeof session.step === 'function') await session.step()
        else await session.registers()
      },
      halt: async () => {
        await session.registers()
      }
    }
    const stepper = new FrameStepper(host)
    stepperRef.current = stepper
    stepper.reset(request.boundaryLine)

    const remaining = (): number => {
      const left = deadline - Date.now()
      if (left <= 0) throw timeoutError(budgetMs, 'running the workload')
      return left
    }

    const aligned = await stepper.advance({
      count: 0,
      align: true,
      resume: false,
      timeoutMs: remaining()
    })
    if (!aligned.completed) {
      throw new Error(
        `Performance regression measurement stopped on a foreign checkpoint at PC $${(aligned.breakpoint?.pc ?? 0).toString(16).padStart(4, '0')}; remove other breakpoints and retry.`
      )
    }
    if (request.warmupFrames > 0) {
      const warmupAdvance = await stepper.advance({
        count: request.warmupFrames,
        align: false,
        resume: false,
        timeoutMs: remaining()
      })
      if (!warmupAdvance.completed) {
        throw new Error(
          `Performance regression measurement stopped on a foreign checkpoint at PC $${(warmupAdvance.breakpoint?.pc ?? 0).toString(16).padStart(4, '0')}; remove other breakpoints and retry.`
        )
      }
    }
    measurementStartStepperFrame = stepper.frame

    if (collectFrameBudget && resolvedMarker !== undefined) {
      for (const spec of resolvedMarker.checkpoints) {
        const id = await awaitWithinDeadline(
          () =>
            createOwnedCheckpoint(
              session,
              'performance',
              {
                start: spec.start,
                end: spec.end,
                operation: spec.operation,
                stop: true,
                enabled: true,
                temporary: false
              },
              { rearmable: true }
            ),
          deadline,
          budgetMs,
          'arming marker checkpoints'
        )
        toDelete.set(id, 'performance')
        markerCheckpoints.add(id)
        if (spec.condition !== undefined) {
          await awaitWithinDeadline(
            () => session.setCondition(id, spec.condition!),
            deadline,
            budgetMs,
            'arming marker checkpoint conditions'
          )
        }
      }
    }

    // Profile collection: per-frame rows are bounded to the first 32 frames;
    // remaining frames use one continuous profiler window.
    let profileAvailable =
      wantsProfile && session.textAvailable === true && typeof session.textCommand === 'function'
    let profileReason = wantsProfile
      ? profileAvailable
        ? undefined
        : 'the VICE text monitor is unavailable'
      : undefined
    let continuousProfileOn = false
    let perFrameRoutinesTruncated = false
    const profileAccumulator = new Map<number, PerformanceProfileRoutine>()
    const profilePerFrame: PerformanceProfilePerFrame[] = []
    const profileAttributionParts: ProfileAttribution[] = []
    const accumulateRows = (rows: readonly ProfileRow[]): PerformanceProfileRoutine[] => {
      const converted = rows.map((row) => profileToRoutine(row))
      for (const row of converted) {
        const existing = profileAccumulator.get(row.address)
        if (existing === undefined) {
          profileAccumulator.set(row.address, { ...row })
        } else {
          existing.totalCycles += row.totalCycles
          existing.selfCycles += row.selfCycles
          if (existing.symbol === undefined && row.symbol !== undefined) {
            existing.symbol = row.symbol
            if (row.offset !== undefined) existing.offset = row.offset
          }
        }
      }
      return converted
    }
    const profileCommand = async (command: string): Promise<string> =>
      awaitWithinDeadline(
        () => session.textCommand!(command),
        deadline,
        budgetMs,
        `running the profile command "${command}"`
      )
    const disableProfile = (error: unknown): void => {
      if (
        error instanceof Error &&
        error.message.startsWith('Performance regression measurement timed out')
      ) {
        throw error
      }
      if (profileAvailable) {
        profileAvailable = false
        profileReason = sentence(errorMessage(error))
      }
    }
    const stopProfileBestEffort = async (): Promise<void> => {
      if (!profileOn || typeof session.textCommand !== 'function') return
      try {
        await awaitWithinDeadline(
          () => session.textCommand!('profile off'),
          deadline,
          budgetMs,
          'turning the profiler off'
        )
      } catch {
        // Best effort on the error path.
      }
      profileOn = false
    }

    let sidAvailable = wantsSid
    let sidReason: string | undefined
    let sidSamples = 0
    let sidChangedSamples = 0
    let sidMaxActiveVoices = 0
    let sidPrevious: Buffer | undefined
    const sampleSid = async (): Promise<void> => {
      if (!wantsSid || !sidAvailable) return
      try {
        const raw = await awaitWithinDeadline(
          () => session.readMemory(0xd400, 0xd418, true),
          deadline,
          budgetMs,
          'sampling SID registers'
        )
        const bytes = Buffer.from(raw.slice(0, 25))
        const active = (bytes[0x04]! & 1) + (bytes[0x0b]! & 1) + (bytes[0x12]! & 1)
        if (active > sidMaxActiveVoices) sidMaxActiveVoices = active
        if (sidPrevious !== undefined && !bytes.equals(sidPrevious)) sidChangedSamples += 1
        sidPrevious = bytes
        sidSamples += 1
      } catch (error) {
        if (
          error instanceof Error &&
          error.message.startsWith('Performance regression measurement timed out')
        ) {
          throw error
        }
        sidAvailable = false
        sidReason = sentence(errorMessage(error))
      }
    }

    let measuredFramesDone = 0
    const advanceStepperOneFrame = async (): Promise<FrameAdvanceResult> => {
      const advance = await stepper.advance({
        count: 1,
        align: false,
        resume: false,
        timeoutMs: remaining()
      })
      if (!advance.completed) {
        throw new Error(
          `Performance regression measurement stopped on a foreign checkpoint at PC $${(advance.breakpoint?.pc ?? 0).toString(16).padStart(4, '0')}; remove other breakpoints and retry.`
        )
      }
      return advance
    }
    const advanceOneMeasuredFrame = async (): Promise<void> => {
      const frameIndex = measuredFramesDone
      if (profileAvailable && frameIndex < MAX_PROFILE_PER_FRAME_ROWS) {
        let onThisFrame = false
        try {
          await profileCommand('profile on')
          profileOn = true
          onThisFrame = true
        } catch (error) {
          disableProfile(error)
        }
        let advance
        try {
          advance = await advanceStepperOneFrame()
          if (onThisFrame && profileAvailable) {
            try {
              const raw = await profileCommand('profile flat 500')
              const parsedProfile = parseProfileWithAttribution(raw, profileParseOptions)
              profileAttributionParts.push(parsedProfile)
              const routines = accumulateRows(parsedProfile.rows)
              await profileCommand('profile off')
              profileOn = false
              onThisFrame = false
              if (routines.length > MAX_PROFILE_PER_FRAME_ROUTINES) {
                perFrameRoutinesTruncated = true
              }
              profilePerFrame.push({
                frame: frameIndex + 1,
                totalCycles: advance.cyclesDelta,
                profiledCycles: sumSelfCycles(routines),
                routines: routines.slice(0, MAX_PROFILE_PER_FRAME_ROUTINES)
              })
            } catch (error) {
              disableProfile(error)
            }
          }
        } finally {
          if (onThisFrame) {
            try {
              await profileCommand('profile off')
            } catch {
              // Best effort cleanup; the failure was already recorded.
            }
            profileOn = false
          }
        }
      } else if (
        profileAvailable &&
        frameIndex === MAX_PROFILE_PER_FRAME_ROWS &&
        !continuousProfileOn
      ) {
        try {
          await profileCommand('profile on')
          profileOn = true
          continuousProfileOn = true
        } catch (error) {
          disableProfile(error)
        }
        await advanceStepperOneFrame()
      } else {
        await advanceStepperOneFrame()
      }
      measuredFramesDone += 1
      await sampleSid()
    }
    const advanceMeasuredFrames = async (count: number): Promise<void> => {
      for (let index = 0; index < count; index += 1) {
        if (Date.now() >= deadline) throw timeoutError(budgetMs, 'advancing the workload')
        await advanceOneMeasuredFrame()
      }
    }
    const finishContinuousProfile = async (): Promise<void> => {
      if (!continuousProfileOn) return
      try {
        const raw = await profileCommand('profile flat 500')
        if (profileAvailable) {
          const parsedProfile = parseProfileWithAttribution(raw, profileParseOptions)
          profileAttributionParts.push(parsedProfile)
          accumulateRows(parsedProfile.rows)
        }
        await profileCommand('profile off')
        profileOn = false
        continuousProfileOn = false
      } catch (error) {
        disableProfile(error)
        await stopProfileBestEffort()
      }
    }

    await sampleSid()

    if (request.workloadKind === 'frames') {
      await advanceMeasuredFrames(request.frames)
    } else if (request.workloadKind === 'replay') {
      joystick = createTempJoystickController(session)
      const runtime: ReplayRuntime = {
        applyJoystick: (port, action, mask) => joystick!.apply(port, action, mask),
        advanceFrames: (count) => advanceMeasuredFrames(count),
        readMemory: async (start, end) => Buffer.from(await session.readMemory(start, end)),
        registers: () => session.registers(),
        screenshot: async () => Buffer.alloc(0),
        releaseInputs: () => joystick!.releaseAll()
      }
      const summary = await executeReplay({
        replay: request.replay as InputReplay,
        runtime,
        keyboard: deps.keyboard ?? DEFAULT_UNSUPPORTED_KEYBOARD,
        verify: false
      })
      if (summary.framesAdvanced !== request.frames) {
        throw new Error(
          `Performance replay workload advanced ${summary.framesAdvanced} of ${request.frames} frames; check the replay timeline and retry.`
        )
      }
    } else {
      joystick = createTempJoystickController(session)
      for (const step of (request.scenario as PerformanceScenario).steps) {
        if (Date.now() >= deadline) throw timeoutError(budgetMs, 'running the scenario workload')
        if (step.op === 'label') continue
        if (step.op === 'waitFrames') {
          await advanceMeasuredFrames(step.count)
          continue
        }
        const mask = joystickMask(step)
        if (step.action === 'release') {
          await joystick.apply(step.port, 'release', 0)
        } else if (step.action === 'set') {
          await joystick.apply(step.port, 'set', mask)
        } else {
          await joystick.apply(step.port, 'set', mask)
          try {
            await advanceMeasuredFrames(step.frames!)
          } finally {
            await joystick.apply(step.port, 'release', 0)
          }
        }
      }
      if (measuredFramesDone !== request.frames) {
        throw new Error(
          `Performance scenario workload advanced ${measuredFramesDone} of ${request.frames} frames; check the scenario steps and retry.`
        )
      }
    }

    await finishContinuousProfile()
    const totalCycles = request.frames * frameCycles

    if (collectFrameBudget) {
      // Advance one closing frame window so the marker in the next frame closes
      // the last measured work interval; only marker stops matter here.
      const closeAdvance = await stepper.advance({
        count: 1,
        align: false,
        resume: false,
        timeoutMs: remaining()
      })
      if (!closeAdvance.completed) {
        throw new Error(
          `Performance regression measurement stopped on a foreign checkpoint at PC $${(closeAdvance.breakpoint?.pc ?? 0).toString(16).padStart(4, '0')}; remove other breakpoints and retry.`
        )
      }
    }

    const metrics: PerformanceMetricsSnapshot = { schemaVersion: 1, totalCycles }

    if (wantsFrameBudget) {
      if (request.marker === undefined) {
        const reason = 'no testing.frameBudget.marker is configured'
        const unavailable: PerformanceUnavailableMetric = { available: false, reason }
        metrics.frameBudget = unavailable
        warnings.push(
          'Frame budget metrics are unavailable because no testing.frameBudget.marker is configured; add testing.frameBudget.marker to commodore-studio.json or request profile metrics only.'
        )
      } else {
        let analysis
        try {
          analysis = analyzeFrameBudget({
            framesRequested: request.frames,
            warmupFrames: 0,
            markerPolicy: 'strict',
            budgetCycles: frameCycles,
            perFrame: true,
            events
          })
        } catch (error) {
          throw wrappedError(error)
        }
        const overrunCycles = (analysis.perFrame ?? []).reduce(
          (sum, row) => sum + row.overrunCycles,
          0
        )
        metrics.frameBudget = {
          available: true,
          framesMeasured: analysis.framesMeasured,
          avgWorkCycles: analysis.workCycles.avg,
          minWorkCycles: analysis.workCycles.min,
          peakWorkCycles: analysis.workCycles.max,
          overrunFrames: analysis.overrunFrames,
          overrunCycles,
          peakOverrunCycles: analysis.peakOverrunCycles,
          budgetCycles: frameCycles,
          budgetModel: 'geometry'
        }
        warnings.push(
          `Frame budget metrics use total VIC-II bus cycles per frame (${profile.cyclesPerLine} * ${profile.linesPerFrame} = ${frameCycles} cycles) as the budget; VIC-II badline and sprite DMA cycle steals are not modeled.`
        )
        for (const warning of analysis.warnings) if (warning.trim() !== '') warnings.push(warning)
      }
    }

    if (wantsProfile) {
      if (!profileAvailable) {
        const reason = profileReason ?? 'the VICE text monitor is unavailable'
        metrics.profile = { available: false, reason }
        warnings.push(
          `Profile metrics are unavailable because ${reason.replace(/\.$/, '')}; the workload comparison continues without profile data.`
        )
      } else {
        const routinesMap = [...profileAccumulator.values()]
        const routineCount = routinesMap.length
        const profiledCycles = sumSelfCycles(routinesMap)
        const sortedRoutines = [...routinesMap]
          .sort(
            (left, right) =>
              right.selfCycles - left.selfCycles ||
              right.totalCycles - left.totalCycles ||
              left.address - right.address
          )
          .map((row) => ({
            ...row,
            totalPercent: profiledCycles > 0 ? round6((row.totalCycles / profiledCycles) * 100) : 0,
            selfPercent: profiledCycles > 0 ? round6((row.selfCycles / profiledCycles) * 100) : 0
          }))
        const routines = sortedRoutines.slice(0, MAX_PROFILE_ROUTINES)
        if (routineCount > routines.length) {
          warnings.push(
            `Profile routines are truncated to the top ${MAX_PROFILE_ROUTINES} of ${routineCount} routines; per-routine thresholds still use the full parsed profile.`
          )
        }
        const perFrameFramesTruncated = request.frames > MAX_PROFILE_PER_FRAME_ROWS
        const perFrameTruncated = perFrameFramesTruncated || perFrameRoutinesTruncated
        if (perFrameFramesTruncated) {
          warnings.push(
            `Per-frame profile rows are bounded to the first ${MAX_PROFILE_PER_FRAME_ROWS} of ${request.frames} measured frames.`
          )
        }
        if (perFrameRoutinesTruncated) {
          warnings.push(
            `Per-frame profile routines are capped at ${MAX_PROFILE_PER_FRAME_ROUTINES} routines per frame; later routines in that frame are omitted.`
          )
        }
        const coverageNote =
          profiledCycles !== totalCycles
            ? `Profile self cycles (${profiledCycles}) differ from total emulated cycles (${totalCycles}); coverage may be partial.`
            : undefined
        const attribution = mergeProfileAttributions(profileAttributionParts, profileParseOptions)
        for (const warning of attribution.warnings) warnings.push(warning)
        const profileMetric: PerformanceProfileMetric = {
          available: true,
          frames: request.frames,
          totalCycles,
          profiledCycles,
          routineCount,
          routines,
          attribution: attribution.attribution,
          contextRows: attribution.contextRows,
          warnings: attribution.warnings,
          ...(profilePerFrame.length > 0 ? { perFrame: profilePerFrame } : {}),
          ...(perFrameTruncated ? { perFrameTruncated: true } : {}),
          ...(coverageNote !== undefined ? { coverageNote } : {})
        }
        completeProfileRoutines.set(profileMetric, sortedRoutines)
        metrics.profile = profileMetric
      }
    }

    if (wantsHeatmap) {
      const reason =
        'heatmapPeak is not collected by performance_regression; run raster_heatmap for raster-line peak utilization.'
      metrics.heatmapPeak = { available: false, reason }
      warnings.push(
        'heatmapPeak metrics are unavailable because performance_regression does not sample raster lines; run raster_heatmap instead.'
      )
    }

    if (wantsSid) {
      if (!sidAvailable) {
        const reason = sidReason ?? 'SID register sampling failed'
        metrics.sid = { available: false, reason }
        warnings.push(
          `SID metrics are unavailable because ${reason.replace(/\.$/, '')}; the workload comparison continues without SID data.`
        )
      } else {
        metrics.sid = {
          available: true,
          method: 'frame-boundary-register-sampling',
          resolution: 'frame-boundary',
          samples: sidSamples,
          changedSamples: sidChangedSamples,
          maxActiveVoices: sidMaxActiveVoices
        }
        warnings.push(
          'SID metrics use frame-boundary register sampling, which can miss SID writes between frame boundaries.'
        )
      }
    }

    operationResult = {
      viceVersion,
      metrics,
      warnings: dedupe(warnings),
      framesExecuted: request.frames
    }
  } catch (error) {
    failure = error
  }

  // Cleanup always runs: profiler off, joystick release, checkpoints removed,
  // temporary VICE stopped, within a shared cleanup grace.
  const cleanupDeadline = Date.now() + PERFORMANCE_CLEANUP_GRACE_MS
  if (profileOn && typeof session.textCommand === 'function') {
    const left = Math.min(1_000, cleanupDeadline - Date.now())
    if (left > 0) {
      try {
        await awaitWithinTimeout(left, () => session.textCommand!('profile off'))
      } catch (error) {
        if (cleanupFailure === undefined) {
          cleanupFailure = new Error(
            sentence(
              error instanceof CleanupTimeoutError
                ? 'Performance regression timed out while turning the profiler off during cleanup; stop the emulator and retry.'
                : `Performance regression could not turn the profiler off during cleanup: ${errorMessage(error)}`
            ),
            { cause: error }
          )
        }
      }
    }
  }
  if (joystick !== undefined) {
    try {
      await awaitWithinTimeout(Math.max(1, Math.min(2_000, cleanupDeadline - Date.now())), () =>
        joystick!.releaseAll()
      )
    } catch (error) {
      if (cleanupFailure === undefined) {
        cleanupFailure = new Error(
          sentence(
            error instanceof CleanupTimeoutError
              ? 'Performance regression timed out while releasing joystick input during cleanup; stop the emulator and retry.'
              : `Performance regression could not release joystick input during cleanup: ${errorMessage(error)}`
          ),
          { cause: error }
        )
      }
    }
  }
  for (const [id, owner] of [...toDelete].reverse()) {
    const left = cleanupDeadline - Date.now()
    if (left <= 0) {
      if (cleanupFailure === undefined) {
        cleanupFailure = new Error(
          'Performance regression timed out while removing checkpoints during cleanup; stop the emulator and retry.'
        )
      }
      break
    }
    try {
      await awaitWithinTimeout(left, () => deleteOwnedCheckpoint(session, owner, id))
    } catch (error) {
      if (cleanupFailure === undefined) {
        cleanupFailure = new Error(
          sentence(
            error instanceof CleanupTimeoutError
              ? 'Performance regression timed out while removing checkpoints during cleanup; stop the emulator and retry.'
              : `Performance regression could not remove checkpoint ${id} during cleanup: ${errorMessage(error)}`
          ),
          { cause: error }
        )
      }
    }
  }
  try {
    await awaitWithinTimeout(Math.max(1, cleanupDeadline - Date.now()), () => session.stop())
  } catch (error) {
    if (cleanupFailure === undefined) {
      cleanupFailure = new Error(
        sentence(
          error instanceof CleanupTimeoutError
            ? 'Performance regression timed out while stopping the temporary emulator during cleanup; stop the emulator and retry.'
            : `Performance regression could not stop the temporary emulator during cleanup: ${errorMessage(error)}`
        ),
        { cause: error }
      )
    }
  }

  if (failure !== undefined) {
    if (failure instanceof Error) throw failure
    throw new Error(sentence(errorMessage(failure)))
  }
  if (cleanupFailure !== undefined) throw cleanupFailure
  if (operationResult === undefined) {
    throw new Error('Performance regression measurement did not produce a result; retry the run.')
  }
  return operationResult
}

function timeoutMessage(budgetMs: number, detail: string): string {
  return `Performance regression measurement timed out after ${Math.round(budgetMs)} ms while ${detail}; reduce frames or simplify the workload and retry.`
}

function measurementRunner(options: {
  createSession?: () => PerformanceSession
  measure?: (request: PerformanceMeasureRequest) => Promise<PerformanceMeasurement>
  keyboard?: ReplayKeyboardBackend
  timeoutMs?: number
}): (request: PerformanceMeasureRequest) => Promise<PerformanceMeasurement> {
  if (options.measure !== undefined) return options.measure
  return (request) =>
    runPerformanceMeasurement(
      { ...request, ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}) },
      {
        createSession:
          options.createSession ??
          (() => {
            throw new Error(
              'Performance regression measurement requires a session factory; open the project through the MCP session.'
            )
          }),
        ...(options.keyboard !== undefined ? { keyboard: options.keyboard } : {})
      }
    )
}

function reportFor<T extends Record<string, unknown>>(result: T): string {
  return `${JSON.stringify({ schemaVersion: 1, tool: 'performance_regression', ...result }, null, 2)}\n`
}

export function resolvePerformanceExportFormat(
  format: unknown,
  exportPath: string | undefined
): PerformanceReportFormat {
  let explicit: PerformanceReportFormat | undefined
  if (format !== undefined) {
    if (format !== 'json' && format !== 'html' && format !== 'csv') {
      throw new Error('Performance regression export format must be json, html or csv.')
    }
    explicit = format
  }
  if (exportPath === undefined) {
    if (explicit !== undefined) {
      throw new Error('Performance regression format requires exportPath.')
    }
    return 'json'
  }
  const normalized = exportPath.replace(/\\/g, '/')
  const base = normalized.slice(normalized.lastIndexOf('/') + 1).toLowerCase()
  const inferred: PerformanceReportFormat = base.endsWith('.csv')
    ? 'csv'
    : base.endsWith('.html')
      ? 'html'
      : 'json'
  if (explicit !== undefined && explicit !== inferred) {
    throw new Error(
      `Performance regression export format "${explicit}" does not match exportPath "${exportPath}" (resolved format "${inferred}"); use a matching .json, .html or .csv path or omit format.`
    )
  }
  return inferred
}

/** Canonical decimal string for report values without float artefacts. */
export function formatPerformanceNumber(value: number): string {
  if (!Number.isFinite(value)) {
    throw new Error('Performance regression report numbers must be finite.')
  }
  if (value === 0) return '0'
  if (Number.isSafeInteger(value)) return String(value)
  const rounded = Number(value.toPrecision(15))
  const text = String(rounded)
  if (!/[eE]/.test(text)) return text
  const match = /^(-?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(text)
  if (!match) return text
  const sign = match[1] ?? ''
  const integer = match[2] ?? '0'
  const fraction = match[3] ?? ''
  const exponent = Number(match[4])
  const digits = `${integer}${fraction}`
  const point = integer.length + exponent
  if (point <= 0) return `${sign}0.${'0'.repeat(-point)}${digits}`
  if (point >= digits.length) return `${sign}${digits}${'0'.repeat(point - digits.length)}`
  return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`
}

function performanceCsvField(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value
}

function performanceCsvNumber(value: number | 'unavailable' | null | undefined): string {
  if (value === null || value === undefined || value === 'unavailable') return 'unavailable'
  return formatPerformanceNumber(value)
}

function performanceCsvNullableNumber(value: number | null): string {
  return value === null ? '' : formatPerformanceNumber(value)
}

export function renderPerformanceCsv(entries: readonly PerformanceRegressionEntry[]): string {
  const header = 'metric,baseline,candidate,delta,percent,threshold,severity,note'
  const rows = entries.map((entry) =>
    [
      entry.metric,
      performanceCsvNumber(entry.baseline),
      performanceCsvNumber(entry.candidate),
      performanceCsvNullableNumber(entry.delta),
      performanceCsvNullableNumber(entry.percent),
      formatPerformanceNumber(entry.threshold),
      entry.severity,
      entry.note ?? ''
    ]
      .map(performanceCsvField)
      .join(',')
  )
  return `${[header, ...rows].join('\n')}\n`
}

function escapePerformanceHtml(value: unknown): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function performanceHtmlValue(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return JSON.stringify(value)
}

function identityMetadataRows(prefix: string, identity: BuildIdentity): Array<[string, unknown]> {
  const rows: Array<[string, unknown]> = [
    [`${prefix}.buildId`, identity.buildId],
    [`${prefix}.prgSha256`, identity.prgSha256],
    [`${prefix}.prgBytes`, identity.prgBytes],
    [`${prefix}.loadAddress`, identity.loadAddress],
    [`${prefix}.payloadLength`, identity.payloadLength],
    [`${prefix}.entryFile`, identity.entryFile],
    [`${prefix}.machine`, identity.machine],
    [`${prefix}.toolchain`, identity.toolchain],
    ...(identity.toolchainVersion !== undefined
      ? [[`${prefix}.toolchainVersion`, identity.toolchainVersion] as [string, unknown]]
      : []),
    ...(identity.entryAddress !== undefined
      ? [[`${prefix}.entryAddress`, identity.entryAddress] as [string, unknown]]
      : []),
    ...(identity.labelsSha256 !== undefined
      ? [[`${prefix}.labelsSha256`, identity.labelsSha256] as [string, unknown]]
      : []),
    [`${prefix}.createdAt`, identity.createdAt],
    [`${prefix}.serverVersion`, identity.serverVersion]
  ]
  return rows
}

function metadataTable(rows: ReadonlyArray<[string, unknown]>): string {
  const e = escapePerformanceHtml
  const body = rows
    .map(
      ([label, value]) => `<tr><th>${e(label)}</th><td>${e(performanceHtmlValue(value))}</td></tr>`
    )
    .join('')
  return `<table><tbody>${body}</tbody></table>`
}

export function renderPerformanceHtml(
  result: PerformanceCompareResult | PerformanceSaveBaselineResult
): string {
  const e = escapePerformanceHtml
  const baseline = result.baseline
  const candidate = 'candidate' in result ? result.candidate : undefined
  const entries: readonly PerformanceRegressionEntry[] =
    'regressions' in result ? result.regressions : []
  const baselineRows: Array<[string, unknown]> = [
    ...identityMetadataRows('baseline', baseline.identity),
    ['baseline.viceVersion', baseline.viceVersion],
    ...(baseline.measuredViceVersion !== undefined
      ? [['baseline.measuredViceVersion', baseline.measuredViceVersion] as [string, unknown]]
      : []),
    ['baseline.machine', baseline.machine],
    ...(baseline.model !== undefined
      ? [['baseline.model', baseline.model] as [string, unknown]]
      : []),
    ['baseline.videoStandard', baseline.videoStandard],
    ['baseline.workloadHash', baseline.workloadHash],
    ['baseline.createdAt', baseline.createdAt],
    ['baseline.manifestRef', baseline.artifactRef.manifestRef],
    ['baseline.prgRef', baseline.artifactRef.prgRef]
  ]
  const candidateRows: Array<[string, unknown]> | undefined =
    candidate === undefined
      ? undefined
      : [
          ...identityMetadataRows('candidate', candidate.identity),
          ['candidate.viceVersion', candidate.viceVersion],
          ['candidate.machine', candidate.machine],
          ...(candidate.model !== undefined
            ? [['candidate.model', candidate.model] as [string, unknown]]
            : []),
          ['candidate.videoStandard', candidate.videoStandard],
          ['candidate.workloadHash', candidate.workloadHash]
        ]
  const summaryRows: Array<[string, unknown]> = [
    ['schemaVersion', 1],
    ['tool', 'performance_regression'],
    ['action', result.action],
    ['ok', result.ok],
    ['serverVersion', result.serverVersion]
  ]
  const workloadRows = Object.entries(
    result.workload as unknown as Record<string, unknown>
  ) as Array<[string, unknown]>
  const thresholdRows = Object.entries(
    result.thresholds as unknown as Record<string, unknown>
  ) as Array<[string, unknown]>
  const tableRows = entries
    .map((entry) => {
      const cells = [
        entry.metric,
        performanceCsvNumber(entry.baseline),
        performanceCsvNumber(entry.candidate),
        performanceCsvNullableNumber(entry.delta),
        performanceCsvNullableNumber(entry.percent),
        formatPerformanceNumber(entry.threshold),
        entry.severity,
        entry.note ?? ''
      ]
      return `<tr>${cells.map((cell) => `<td>${e(cell)}</td>`).join('')}</tr>`
    })
    .join('')
  const warnings =
    result.warnings.length > 0
      ? `<h2>Warnings</h2><ul>${result.warnings.map((warning) => `<li>${e(warning)}</li>`).join('')}</ul>`
      : ''
  const parts = [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'">',
    '<title>Performance regression report</title>',
    '<style>body{font-family:system-ui,sans-serif;margin:2rem;color:#111;background:#fff}table{border-collapse:collapse;margin:1rem 0}th,td{border:1px solid #999;padding:.35rem .6rem;text-align:left;vertical-align:top}code,pre{white-space:pre-wrap;word-break:break-word}</style>',
    '</head>',
    '<body>',
    '<h1>Performance regression report</h1>',
    '<h2 id="summary">Summary</h2>',
    metadataTable(summaryRows),
    '<h2 id="baseline">Baseline build</h2>',
    metadataTable(baselineRows),
    ...(candidateRows !== undefined
      ? ['<h2 id="candidate">Candidate build</h2>', metadataTable(candidateRows)]
      : []),
    '<h2 id="workload">Workload</h2>',
    metadataTable(workloadRows),
    '<h2 id="thresholds">Thresholds</h2>',
    metadataTable(thresholdRows),
    '<h2 id="diff">Diff table</h2>',
    '<table><thead><tr><th>Metric</th><th>Baseline</th><th>Candidate</th><th>Delta</th><th>Percent</th><th>Threshold</th><th>Severity</th><th>Note</th></tr></thead>',
    `<tbody>${tableRows}</tbody></table>`,
    warnings,
    '</body>',
    '</html>'
  ]
  return `${parts.filter((part) => part.length > 0).join('\n')}\n`
}

export function renderPerformanceExport(
  result: PerformanceCompareResult | PerformanceSaveBaselineResult,
  format: PerformanceReportFormat,
  reportJson?: string
): string {
  if (format === 'json') {
    return reportJson ?? reportFor(result as unknown as Record<string, unknown>)
  }
  if (format === 'csv') {
    return renderPerformanceCsv('regressions' in result ? result.regressions : [])
  }
  return renderPerformanceHtml(result)
}

function candidateContextFor(options: {
  store: ArtifactStore
  primary: { live: boolean; runningBuild?: BuildIdentity }
  lastBuild?: BuildResult
}): PerformanceResolveContext {
  return {
    store: options.store,
    primary: options.primary,
    ...(options.lastBuild !== undefined ? { lastBuild: options.lastBuild } : {})
  }
}

export async function savePerformanceRegressionBaseline(
  options: SavePerformanceBaselineOptions,
  deps: PerformanceCoreDeps = {}
): Promise<PerformanceOutcome<PerformanceSaveBaselineResult>> {
  const name = validatePerformanceName(options.name)
  await preflightBaselineName(options.store, name)
  const resolved = await resolvePerformanceBuildCandidate(
    options.candidate,
    options.buildId,
    candidateContextFor(options)
  )
  let prgBytes: Buffer
  try {
    prgBytes = await readFile(resolved.prgPath)
  } catch (error) {
    throw new Error(
      `Could not read the verified candidate PRG for build "${resolved.identity.buildId}"; rebuild the project before saving the baseline.`,
      { cause: error }
    )
  }
  if (
    prgBytes.length !== resolved.identity.prgBytes ||
    sha256Hex(prgBytes) !== resolved.identity.prgSha256 ||
    prgBytes.length < 2 ||
    prgBytes.readUInt16LE(0) !== resolved.identity.loadAddress ||
    prgBytes.length - 2 !== resolved.identity.payloadLength
  ) {
    throw new Error(
      `Candidate PRG for build "${resolved.identity.buildId}" changed after verification; rebuild the project before saving the baseline.`
    )
  }
  const prepared = await preparePerformanceWorkload(
    {
      ...(options.scenario !== undefined ? { scenario: options.scenario } : {}),
      ...(options.replay !== undefined ? { replay: options.replay } : {}),
      ...(options.frames !== undefined ? { frames: options.frames } : {}),
      ...(options.warmupFrames !== undefined ? { warmupFrames: options.warmupFrames } : {}),
      ...(options.videoStandard !== undefined ? { videoStandard: options.videoStandard } : {}),
      ...(options.model !== undefined ? { model: options.model } : {}),
      ...(options.boundaryLine !== undefined ? { boundaryLine: options.boundaryLine } : {}),
      ...(options.metrics !== undefined ? { metrics: options.metrics } : {})
    },
    {
      store: options.store,
      projectDir: options.projectDir,
      machine: resolved.identity.machine,
      defaultVideoStandard: options.defaultVideoStandard,
      ...(options.markerFromConfig !== undefined ? { marker: options.markerFromConfig } : {}),
      keyboardSupported: deps.keyboard?.supported === true
    }
  )
  const measure = measurementRunner(deps)
  const measurement = await measure({
    build: resolved.identity,
    labels: resolved.labels,
    ...(resolved.resolvedEntry !== undefined ? { resolvedEntry: resolved.resolvedEntry } : {}),
    prgPath: resolved.prgPath,
    buildStore: options.store,
    machine: resolved.identity.machine,
    videoStandard: prepared.videoStandard,
    ...(prepared.model !== undefined ? { model: prepared.model } : {}),
    boundaryLine: prepared.boundaryLine,
    frames: prepared.frames,
    warmupFrames: prepared.warmupFrames,
    ...(prepared.marker !== undefined ? { marker: prepared.marker } : {}),
    workloadKind: prepared.workload.kind,
    metrics: prepared.metrics,
    ...(prepared.replay !== undefined ? { replay: prepared.replay } : {}),
    ...(prepared.scenario !== undefined ? { scenario: prepared.scenario } : {}),
    serverVersion: options.serverVersion
  })
  const thresholds = normalizePerformanceThresholds(options.thresholds)
  const now = deps.now ?? (() => new Date())
  const manifest = buildPerformanceBaselineManifest({
    name,
    build: resolved.identity,
    labels: resolved.labels,
    machine: resolved.identity.machine,
    ...(prepared.model !== undefined ? { model: prepared.model } : {}),
    videoStandard: prepared.videoStandard,
    viceVersion: measurement.viceVersion,
    workload: prepared.workload,
    thresholds,
    metrics: measurement.metrics,
    createdAt: now().toISOString(),
    serverVersion: options.serverVersion
  })
  const saved = await savePerformanceBaselineArtifact(options.store, manifest, prgBytes)
  const result: PerformanceSaveBaselineResult = {
    action: 'save_baseline',
    ok: true,
    build: manifest.build,
    serverVersion: options.serverVersion,
    baseline: {
      identity: manifest.build,
      artifactRef: saved.artifactRef,
      metrics: manifest.metrics,
      viceVersion: manifest.viceVersion,
      machine: manifest.machine,
      ...(manifest.model !== undefined ? { model: manifest.model } : {}),
      videoStandard: manifest.videoStandard,
      workloadHash: manifest.workload.hash,
      thresholds: manifest.thresholds,
      createdAt: manifest.createdAt
    },
    thresholds: manifest.thresholds,
    workload: manifest.workload,
    metrics: manifest.metrics,
    warnings: dedupe(measurement.warnings)
  }
  return { result, reportJson: reportFor(result as unknown as Record<string, unknown>) }
}

export async function comparePerformanceRegression(
  options: ComparePerformanceRegressionOptions,
  deps: PerformanceCoreDeps = {}
): Promise<PerformanceOutcome<PerformanceCompareResult>> {
  const name = validatePerformanceName(options.baselineName)
  const loaded = await loadPerformanceBaseline(options.store, name)
  const manifest = loaded.manifest
  const resolved = await resolvePerformanceBuildCandidate(
    options.candidate,
    options.buildId,
    candidateContextFor(options)
  )
  if (manifest.machine !== resolved.identity.machine) {
    throw new Error(
      `Baseline "${name}" was recorded on machine "${manifest.machine}", but candidate build "${resolved.identity.buildId}" uses "${resolved.identity.machine}"; use a matching build machine.`
    )
  }
  const prepared = await preparePerformanceWorkload(
    {
      ...(options.scenario !== undefined ? { scenario: options.scenario } : {}),
      ...(options.replay !== undefined ? { replay: options.replay } : {}),
      ...(options.frames !== undefined ? { frames: options.frames } : {}),
      ...(options.warmupFrames !== undefined ? { warmupFrames: options.warmupFrames } : {}),
      ...(options.videoStandard !== undefined ? { videoStandard: options.videoStandard } : {}),
      ...(options.model !== undefined ? { model: options.model } : {}),
      ...(options.boundaryLine !== undefined ? { boundaryLine: options.boundaryLine } : {}),
      ...(options.metrics !== undefined ? { metrics: options.metrics } : {})
    },
    {
      store: options.store,
      projectDir: options.projectDir,
      machine: resolved.identity.machine,
      defaultVideoStandard: options.defaultVideoStandard,
      ...(options.markerFromConfig !== undefined ? { marker: options.markerFromConfig } : {}),
      keyboardSupported: deps.keyboard?.supported === true
    }
  )
  if (prepared.workload.hash !== manifest.workload.hash) {
    throw new Error(
      `Baseline "${name}" was recorded with workload ${manifest.workload.hash.slice(0, 12)} (${describeWorkload(manifest.workload)}), but the requested workload is ${prepared.workload.hash.slice(0, 12)} (${describeWorkload(prepared.workload)}); use the same workload settings or save a new baseline.`
    )
  }
  const thresholds = mergeThresholds(manifest.thresholds, options.thresholds)
  const measure = measurementRunner(deps)
  const baselineMeasurement = await measure({
    build: manifest.build,
    labels: manifest.labels,
    prgPath: loaded.prgPath,
    machine: manifest.machine,
    videoStandard: manifest.workload.videoStandard,
    ...(manifest.workload.model !== undefined ? { model: manifest.workload.model } : {}),
    boundaryLine: manifest.workload.boundaryLine,
    frames: manifest.workload.frames,
    warmupFrames: manifest.workload.warmupFrames,
    ...(manifest.workload.marker !== undefined ? { marker: manifest.workload.marker } : {}),
    workloadKind: manifest.workload.kind,
    metrics: prepared.metrics,
    ...(prepared.replay !== undefined ? { replay: prepared.replay } : {}),
    ...(prepared.scenario !== undefined ? { scenario: prepared.scenario } : {}),
    serverVersion: options.serverVersion
  })
  const candidateMeasurement = await measure({
    build: resolved.identity,
    labels: resolved.labels,
    ...(resolved.resolvedEntry !== undefined ? { resolvedEntry: resolved.resolvedEntry } : {}),
    prgPath: resolved.prgPath,
    buildStore: options.store,
    machine: resolved.identity.machine,
    videoStandard: manifest.workload.videoStandard,
    ...(manifest.workload.model !== undefined ? { model: manifest.workload.model } : {}),
    boundaryLine: manifest.workload.boundaryLine,
    frames: manifest.workload.frames,
    warmupFrames: manifest.workload.warmupFrames,
    ...(manifest.workload.marker !== undefined ? { marker: manifest.workload.marker } : {}),
    workloadKind: manifest.workload.kind,
    metrics: prepared.metrics,
    ...(prepared.replay !== undefined ? { replay: prepared.replay } : {}),
    ...(prepared.scenario !== undefined ? { scenario: prepared.scenario } : {}),
    serverVersion: options.serverVersion
  })
  const versionWarnings: string[] = []
  const mismatch =
    manifest.viceVersion !== baselineMeasurement.viceVersion ||
    manifest.viceVersion !== candidateMeasurement.viceVersion ||
    baselineMeasurement.viceVersion !== candidateMeasurement.viceVersion
  if (mismatch) {
    const message =
      `Baseline "${name}" was recorded with VICE ${manifest.viceVersion}, but comparison measured VICE ` +
      `${baselineMeasurement.viceVersion} (baseline) and ${candidateMeasurement.viceVersion} (candidate); ` +
      'rerun with allowViceVersionMismatch: true to compare across VICE versions.'
    if (options.allowViceVersionMismatch !== true) throw new Error(message)
    versionWarnings.push(
      `VICE version mismatch (recorded ${manifest.viceVersion}, baseline run ${baselineMeasurement.viceVersion}, candidate run ${candidateMeasurement.viceVersion}) was allowed by allowViceVersionMismatch.`
    )
  }
  const toolchainWarnings: string[] = []
  if (
    manifest.build.toolchain !== resolved.identity.toolchain ||
    (manifest.build.toolchainVersion ?? undefined) !==
      (resolved.identity.toolchainVersion ?? undefined)
  ) {
    toolchainWarnings.push(
      `Candidate build toolchain (${resolved.identity.toolchain}${resolved.identity.toolchainVersion !== undefined ? ` ${resolved.identity.toolchainVersion}` : ''}) differs from baseline toolchain (${manifest.build.toolchain}${manifest.build.toolchainVersion !== undefined ? ` ${manifest.build.toolchainVersion}` : ''}); emulated cycles may differ.`
    )
  }
  const comparison = comparePerformanceMetrics(
    baselineMeasurement.metrics,
    candidateMeasurement.metrics,
    thresholds,
    { metrics: prepared.metrics }
  )
  const result: PerformanceCompareResult = {
    action: 'compare',
    ok: comparison.ok,
    build: resolved.identity,
    serverVersion: options.serverVersion,
    baseline: {
      identity: manifest.build,
      artifactRef: loaded.artifactRef,
      metrics: baselineMeasurement.metrics,
      viceVersion: manifest.viceVersion,
      measuredViceVersion: baselineMeasurement.viceVersion,
      machine: manifest.machine,
      ...(manifest.model !== undefined ? { model: manifest.model } : {}),
      videoStandard: manifest.videoStandard,
      workloadHash: manifest.workload.hash,
      thresholds: manifest.thresholds,
      createdAt: manifest.createdAt
    },
    candidate: {
      identity: resolved.identity,
      metrics: candidateMeasurement.metrics,
      viceVersion: candidateMeasurement.viceVersion,
      machine: resolved.identity.machine,
      ...(manifest.workload.model !== undefined ? { model: manifest.workload.model } : {}),
      videoStandard: manifest.workload.videoStandard,
      workloadHash: manifest.workload.hash
    },
    thresholds,
    workload: manifest.workload,
    metrics: comparison.metrics,
    regressions: comparison.regressions,
    warnings: dedupe([
      ...prepared.warnings,
      ...baselineMeasurement.warnings,
      ...candidateMeasurement.warnings,
      ...comparison.warnings,
      ...versionWarnings,
      ...toolchainWarnings
    ])
  }
  return { result, reportJson: reportFor(result as unknown as Record<string, unknown>) }
}
