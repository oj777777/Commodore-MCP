// SPDX-License-Identifier: GPL-3.0-or-later
import type { BuildIdentity, BuildResult, FrameBudgetMarker, MachineId } from '../../shared/types'
import { parseFrameBudgetMarker } from '../../shared/types'
import type { ArtifactStore } from './artifacts'
import { verifyBuildArtifact } from './buildStore'
import type { CheckpointOptions, ViceRegisterMap } from './client'
import { rasterCondition } from './conditions'
import {
  createOwnedCheckpoint,
  deleteOwnedCheckpoint,
  supportsRunToEntry,
  type InternalCheckpointOwner
} from './checkpoints'
import type { TimingSnapshot } from './control'
import {
  frameBoundaryFor,
  machineProfile,
  type MachineProfile,
  type VideoStandard
} from './machineProfiles'
import {
  ACTIVE_BUDGET_MEASUREMENT,
  MAX_ACTIVE_CHECKPOINT_SPECS,
  MAX_ACTIVE_MARKER_EVENTS,
  MAX_ACTIVE_TIMEOUT_MS,
  MIN_ACTIVE_TIMEOUT_MS,
  analyzeActiveFrameBudget,
  assertActiveConditionExpression,
  resolveActiveFrameBudgetConfig,
  summarizeActiveVicDma,
  type ActiveBudgetInterval,
  type ActiveBudgetSpec,
  type ActiveBudgetStats,
  type ActiveSubsystemSpec,
  type ActiveVicDmaEstimate
} from './activeFrameBudget'
import {
  RunAbortedError,
  abortCause,
  isRunAbortedError,
  raceAbort,
  throwIfAborted,
  type AbortCause
} from './cancellation'
import { memoryWriteTickCondition } from './palNtscModes'
import {
  computeVicDmaForBucket,
  decodeVicDmaRegisters,
  isBadlineEligible,
  spriteDmaCyclesPerLine,
  type VicDmaRegisters
} from './rasterHeatmap'
import type { StopInfo, ViceSessionStartOptions } from './session'
import { SymbolIndex } from './symbols'
import { parseCpuHistoryRows, type TraceInstruction } from './trace'

export const MIN_FRAME_BUDGET_FRAMES = 1
export const MAX_FRAME_BUDGET_FRAMES = 3600
export const DEFAULT_FRAME_BUDGET_FRAMES = 120
export const MIN_FRAME_BUDGET_WARMUP = 0
export const MAX_FRAME_BUDGET_WARMUP = 120
export const DEFAULT_FRAME_BUDGET_WARMUP = 2
export const MIN_FRAME_BUDGET_CYCLES = 1
export const MAX_FRAME_BUDGET_CYCLES = 1_000_000
export const MAX_FRAME_BUDGET_RESERVED = 1_000_000
export const DEFAULT_FRAME_BUDGET_BOUNDARY_LINE = 250
export const MAX_PER_FRAME_ROWS = 3600
export const MAX_WORST_FRAMES = 10
export const MAX_WORST_TRACE_INSTRUCTIONS = 50
export const MAX_FRAME_BUDGET_MARKER_EVENTS = 100_000
export const FRAME_BUDGET_CLEANUP_GRACE_MS = 10_000
export const MAX_FRAME_BUDGET_TIMEOUT_MS = 120_000
export const MAX_ACTIVE_FRAME_BUDGET_TIMEOUT_MS = MAX_ACTIVE_TIMEOUT_MS
export const MIN_ACTIVE_FRAME_BUDGET_TIMEOUT_MS = MIN_ACTIVE_TIMEOUT_MS

const FRAME_BUDGET_TIMEOUT_FLOOR_MS = 10_000
const FRAME_BUDGET_TIMEOUT_FACTOR = 2
const FRAME_BUDGET_TIMEOUT_MARGIN_MS = 10_000
const CLEANUP_STOP_RESERVE_MS = 1_000
const STOP_TIMEOUT_PATTERN = /VICE did not stop within \d+ ms\./

export type FrameBudgetPolicy = 'strict' | 'tolerant'
export type FrameBudgetBudgetModel = 'geometry' | 'explicit'
export type FrameBudgetTarget = 'primary' | 'isolated'
export type FrameBudgetMarkerSource = 'request' | 'project-config'
export type FrameBudgetMode = 'period' | 'active'
export type FrameBudgetStatus = 'completed' | 'timeout' | 'cancelled'

export interface FrameBudgetMarkerEvent {
  frame: number
  line: number
  cycle: number
  cycles: number
}

export interface FrameBudgetAnomaly {
  kind: 'missing-marker' | 'duplicate-markers' | 'non-monotonic-cycles'
  frame: number
  markerCount?: number
  message: string
}

export interface FrameBudgetFrameRow {
  frame: number
  workCycles: number
  budgetCycles: number
  overrunCycles: number
  overrunPercent: number
}

export interface FrameBudgetWorkCycles {
  avg: number
  min: number
  max: number
  peak: number
}

export interface FrameBudgetMarkerResolution {
  source: FrameBudgetMarkerSource
  kind: 'pc' | 'memoryWrite'
  symbol?: string
  address: number
  endAddress?: number
  value?: number
  mask?: number
  method: 'checkpoint-pc' | 'checkpoint-memory-write'
  checkpointCount: number
}

export interface FrameBudgetCheckpointSpec {
  start: number
  end: number
  operation: 0x02 | 0x04
  condition?: string
}

export interface ResolvedFrameBudgetMarker {
  kind: 'pc' | 'memoryWrite'
  address: number
  endAddress?: number
  value?: number
  mask?: number
  method: 'checkpoint-pc' | 'checkpoint-memory-write'
  checkpoints: FrameBudgetCheckpointSpec[]
}

export interface FrameBudgetAnalysisInput {
  framesRequested: number
  warmupFrames: number
  markerPolicy: FrameBudgetPolicy
  budgetCycles: number
  perFrame: boolean
  events: FrameBudgetMarkerEvent[]
}

export interface FrameBudgetAnalysisResult {
  framesMeasured: number
  markersFound: number
  workCycles: FrameBudgetWorkCycles
  overrunFrames: number
  overrunPercent: number
  overrunCyclePercent: number
  peakOverrunCycles: number
  worstFrames: FrameBudgetFrameRow[]
  perFrame?: FrameBudgetFrameRow[]
  anomalies: FrameBudgetAnomaly[]
  excludedFrames: number[]
  warnings: string[]
}

export interface FrameBudgetWorstTrace {
  available: boolean
  reason?: string
  source?: 'chis'
  worstFrame?: number
  capturedAtFrame?: number
  instructions?: TraceInstruction[]
  raw?: string[]
  note?: string
}

export interface FrameBudgetSession {
  readonly checkpoint?: number
  readonly state?: string
  readonly textAvailable?: boolean
  start(options: ViceSessionStartOptions): Promise<void>
  stop(): Promise<void>
  pause?(): Promise<void>
  registers(): Promise<ViceRegisterMap>
  readMemory?(start: number, end: number, io?: boolean): Promise<number[]>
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
  run(): Promise<void>
  textCommand?(
    command: string,
    timeoutMs?: number,
    options?: { discardUnsolicited?: boolean }
  ): Promise<string>
}

export interface FrameBudgetRequest {
  target: FrameBudgetTarget
  build: BuildIdentity
  machine: MachineId
  videoStandard: VideoStandard
  labels: Record<string, number>
  prgPath?: string
  buildStore?: ArtifactStore
  model?: string
  runAddress?: number
  breakpointAddr?: number
  frames: number
  warmupFrames: number
  mode?: FrameBudgetMode
  marker?: FrameBudgetMarker
  markerSource?: FrameBudgetMarkerSource
  markerPolicy: FrameBudgetPolicy
  budgetCycles?: number
  budgetModel?: FrameBudgetBudgetModel
  reservedCycles: number
  subsystems?: ActiveSubsystemSpec[]
  budgets?: ActiveBudgetSpec[]
  includeVicDmaEstimate?: boolean
  boundaryLine?: number
  perFrame: boolean
  includeWorstTrace: boolean
  resume: boolean
  serverVersion: string
  /** Test seam; production uses the derived wall budget. */
  timeoutMs?: number
  /** Owner tag for internal checkpoints (default frame). */
  checkpointOwner?: InternalCheckpointOwner
}

export interface FrameBudgetDeps {
  createSession: () => FrameBudgetSession
  primary?: FrameBudgetSession
  signal?: AbortSignal
  cleanupGraceMs?: number
}

export interface FrameBudgetResult {
  build: BuildIdentity
  serverVersion: string
  target: FrameBudgetTarget
  framesRequested: number
  framesMeasured: number
  warmupFrames: number
  markersFound: number
  workCycles: FrameBudgetWorkCycles
  budgetCycles: number
  budgetModel: FrameBudgetBudgetModel
  frameCycles: number
  reservedCycles: number
  overrunFrames: number
  overrunPercent: number
  overrunCyclePercent: number
  peakOverrunCycles: number
  worstFrames: FrameBudgetFrameRow[]
  perFrame?: FrameBudgetFrameRow[]
  markerPolicy: FrameBudgetPolicy
  markerResolution: FrameBudgetMarkerResolution
  anomalies: FrameBudgetAnomaly[]
  excludedFrames: number[]
  warnings: string[]
  position: TimingSnapshot
  worstTrace?: FrameBudgetWorstTrace
  /** Present only on timeout/cancel structured partial period results. */
  status?: FrameBudgetStatus
  ok?: boolean
  partial?: true
}

export interface ActiveSubsystemResult {
  name: string
  start: FrameBudgetMarkerResolution
  end: FrameBudgetMarkerResolution
  intervalsMeasured: number
  inclusiveCycles: ActiveBudgetStats
  exclusiveCycles: ActiveBudgetStats
  budget?: {
    metric: 'inclusive' | 'exclusive'
    budgetCycles: number
    pass: boolean
    overrunFrames: number
    overrunPercent: number
    overrunCyclePercent: number
    peakOverrunCycles: number
    worstFrames: FrameBudgetFrameRow[]
  }
}

export interface ActiveVicDmaFrameEstimate {
  badlineCycles: number
  spriteDmaCycles: number
  totalCycles: number
  activeOverlapCycles: number
  idleOverlapCycles: number
}

export interface ActiveFrameBudgetResult {
  mode: 'active'
  status: FrameBudgetStatus
  ok: boolean
  build: BuildIdentity
  serverVersion: string
  target: FrameBudgetTarget
  framesRequested: number
  framesMeasured: number
  warmupFrames: number
  markersFound: number
  frameCycles: number
  cyclesPerLine: number
  linesPerFrame: number
  videoStandard: VideoStandard
  boundaryLine: number
  measurement: typeof ACTIVE_BUDGET_MEASUREMENT
  activeCycles: ActiveBudgetStats
  idleCycles: ActiveBudgetStats
  subsystems: ActiveSubsystemResult[]
  budgets: Array<{
    name: string
    budgetCycles: number
    pass: boolean
    overrunFrames: number
    overrunPercent: number
    overrunCyclePercent: number
    peakOverrunCycles: number
    worstFrames: FrameBudgetFrameRow[]
  }>
  pass: boolean | null
  perFrame?: Array<{
    frame: number
    activeCycles: number
    idleCycles: number
    subsystems: Record<string, { inclusiveCycles: number; exclusiveCycles: number }>
    vicDmaEstimate?: ActiveVicDmaFrameEstimate
  }>
  vicDmaEstimate?: ActiveVicDmaEstimate
  markerPolicy: FrameBudgetPolicy
  anomalies: Array<{
    kind: string
    frame: number
    subsystem: string
    marker: 'start' | 'end'
    message: string
  }>
  excludedFrames: number[]
  warnings: string[]
  worstTrace?: FrameBudgetWorstTrace
  position: TimingSnapshot
  partial?: true
}

export type FrameBudgetActiveResult = ActiveFrameBudgetResult
export type FrameBudgetPeriodResult = FrameBudgetResult

export interface FrameBudgetResolveContext {
  store: ArtifactStore
  primary: { live: boolean; runningBuild?: BuildIdentity }
  lastBuild?: BuildResult
  videoStandard: VideoStandard
  model?: string
}

export interface ResolvedFrameBudgetTarget {
  target: FrameBudgetTarget
  identity: BuildIdentity
  prgPath: string
  labels: Record<string, number>
  machine: MachineId
  videoStandard: VideoStandard
  model?: string
  runAddress?: number
  breakpointAddr?: number
  warnings: string[]
}

class CleanupTimeoutError extends Error {
  constructor() {
    super('Cleanup timed out.')
    this.name = 'CleanupTimeoutError'
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function sentence(message: string): string {
  const trimmed = message.trim()
  if (trimmed === '') return 'The frame budget analysis failed.'
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`
}

function round6(value: number): number {
  return Math.round((value + Number.EPSILON) * 1_000_000) / 1_000_000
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

function formatAddress(address: number): string {
  return `$${address.toString(16).padStart(4, '0')}`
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

/**
 * Resolve a validated marker contract to VICE checkpoint specs. pc symbols
 * come only from the supplied build labels; memoryWrite reuses the exact
 * game-tick byte/range/value/mask semantics.
 */
export function resolveFrameBudgetMarker(
  contract: unknown,
  labels: Record<string, number> | undefined
): ResolvedFrameBudgetMarker {
  const marker = parseFrameBudgetMarker(contract)
  if (marker.kind === 'pc') {
    let address: number
    if (marker.address !== undefined) {
      address = marker.address
    } else {
      const symbol = marker.symbol
      if (symbol === undefined || symbol.trim() === '') {
        throw new Error(
          'A pc frame-budget marker requires exactly one non-empty symbol or an address.'
        )
      }
      if (labels === undefined || Object.keys(labels).length === 0) {
        throw new Error(
          `Frame-budget marker symbol "${symbol}" cannot be resolved because the selected build has no labels; rebuild with labels or pass a pc address.`
        )
      }
      if (!Object.prototype.hasOwnProperty.call(labels, symbol)) {
        throw new Error(
          `Frame-budget marker symbol "${symbol}" is not defined in the selected build labels; check the symbol name or pass a pc address.`
        )
      }
      address = labels[symbol] ?? Number.NaN
    }
    if (!Number.isInteger(address) || address < 0 || address > 0xffff) {
      throw new Error('Frame-budget marker address must resolve to an integer between 0 and 65535.')
    }
    return {
      kind: 'pc',
      address,
      method: 'checkpoint-pc',
      checkpoints: [{ start: address, end: address, operation: 0x04 }]
    }
  }

  const { address } = marker
  const endAddress = marker.endAddress ?? marker.address
  if (
    !Number.isInteger(address) ||
    !Number.isInteger(endAddress) ||
    address < 0 ||
    endAddress > 0xffff ||
    endAddress < address ||
    endAddress - address + 1 > 4096
  ) {
    throw new Error(
      'A memoryWrite frame-budget marker range must use integers with 0 <= address <= endAddress <= $ffff and at most 4096 bytes.'
    )
  }
  const value = marker.value
  const mask = value === undefined ? undefined : (marker.mask ?? 0xff)
  const checkpoints: FrameBudgetCheckpointSpec[] = []
  if (value === undefined || mask === 0) {
    checkpoints.push({ start: address, end: endAddress, operation: 0x02 })
  } else if (address === endAddress) {
    checkpoints.push({
      start: address,
      end: address,
      operation: 0x02,
      condition: memoryWriteTickCondition(address, value, mask)
    })
  } else {
    for (let current = address; current <= endAddress; current += 1) {
      checkpoints.push({
        start: current,
        end: current,
        operation: 0x02,
        condition: memoryWriteTickCondition(current, value, mask)
      })
    }
  }
  return {
    kind: 'memoryWrite',
    address,
    endAddress,
    ...(value !== undefined ? { value } : {}),
    ...(mask !== undefined ? { mask } : {}),
    method: 'checkpoint-memory-write',
    checkpoints
  }
}

function makeFrameRow(
  frame: number,
  workCycles: number,
  budgetCycles: number
): FrameBudgetFrameRow {
  const overrunCycles = Math.max(0, workCycles - budgetCycles)
  return {
    frame,
    workCycles,
    budgetCycles,
    overrunCycles,
    overrunPercent: overrunCycles > 0 ? round6((overrunCycles / budgetCycles) * 100) : 0
  }
}

function buildAnalysisSummary(
  rows: FrameBudgetFrameRow[],
  markersFound: number,
  perFrame: boolean,
  anomalies: FrameBudgetAnomaly[],
  excludedFrames: number[],
  markerPolicy: FrameBudgetPolicy
): FrameBudgetAnalysisResult {
  const framesMeasured = rows.length
  const work = rows.map((row) => row.workCycles)
  const totalWork = work.reduce((sum, value) => sum + value, 0)
  const totalOverrun = rows.reduce((sum, row) => sum + row.overrunCycles, 0)
  const minWork = framesMeasured > 0 ? Math.min(...work) : 0
  const maxWork = framesMeasured > 0 ? Math.max(...work) : 0
  const overrunFrames = rows.filter((row) => row.overrunCycles > 0).length
  const peakOverrunCycles = rows.reduce((peak, row) => Math.max(peak, row.overrunCycles), 0)
  const worstFrames = [...rows]
    .filter((row) => row.overrunCycles > 0)
    .sort(
      (left, right) =>
        right.overrunCycles - left.overrunCycles ||
        right.workCycles - left.workCycles ||
        left.frame - right.frame
    )
    .slice(0, MAX_WORST_FRAMES)

  const warnings: string[] = []
  if (markerPolicy === 'tolerant' && (anomalies.length > 0 || excludedFrames.length > 0)) {
    warnings.push(
      `Marker policy is tolerant: ${anomalies.length} anomaly(ies) were reported and ` +
        `${excludedFrames.length} ambiguous frame interval(s) were excluded from statistics.`
    )
  }
  if (framesMeasured === 0) {
    warnings.push(
      'No unambiguous marker intervals were measured; work cycle statistics and overrun percentages are reported as 0.'
    )
  }

  return {
    framesMeasured,
    markersFound,
    workCycles: {
      avg: framesMeasured > 0 ? round6(totalWork / framesMeasured) : 0,
      min: minWork,
      max: maxWork,
      peak: maxWork
    },
    overrunFrames,
    overrunPercent: framesMeasured > 0 ? round6((overrunFrames / framesMeasured) * 100) : 0,
    overrunCyclePercent: totalWork > 0 ? round6((totalOverrun / totalWork) * 100) : 0,
    peakOverrunCycles,
    worstFrames,
    ...(perFrame ? { perFrame: rows.slice(0, MAX_PER_FRAME_ROWS) } : {}),
    anomalies,
    excludedFrames,
    warnings
  }
}

/**
 * Pure marker timeline analysis. Frame numbers are absolute 0-based windows
 * from the aligned start; windows 0..warmupFrames-1 are warmup, window
 * warmupFrames is the baseline marker, and each of framesRequested following
 * windows yields one workCycles interval when it has exactly one marker.
 */
export function analyzeFrameBudget(input: FrameBudgetAnalysisInput): FrameBudgetAnalysisResult {
  const { framesRequested, warmupFrames, markerPolicy, budgetCycles, perFrame, events } = input
  if (
    !Number.isInteger(framesRequested) ||
    framesRequested < MIN_FRAME_BUDGET_FRAMES ||
    framesRequested > MAX_FRAME_BUDGET_FRAMES
  ) {
    throw new Error(
      `Frame budget frames must be an integer between ${MIN_FRAME_BUDGET_FRAMES} and ${MAX_FRAME_BUDGET_FRAMES}.`
    )
  }
  if (
    !Number.isInteger(warmupFrames) ||
    warmupFrames < MIN_FRAME_BUDGET_WARMUP ||
    warmupFrames > MAX_FRAME_BUDGET_WARMUP
  ) {
    throw new Error(
      `Frame budget warmupFrames must be an integer between ${MIN_FRAME_BUDGET_WARMUP} and ${MAX_FRAME_BUDGET_WARMUP}.`
    )
  }
  if (markerPolicy !== 'strict' && markerPolicy !== 'tolerant') {
    throw new Error('Frame budget markerPolicy must be "strict" or "tolerant".')
  }
  if (!Number.isInteger(budgetCycles) || budgetCycles < 1) {
    throw new Error('Frame budget budgetCycles must be a positive integer.')
  }
  if (typeof perFrame !== 'boolean') {
    throw new Error('Frame budget perFrame must be a boolean.')
  }
  if (!Array.isArray(events)) {
    throw new Error('Frame budget marker events must be an array of timestamps.')
  }

  const totalWindows = warmupFrames + 1 + framesRequested
  const buckets = new Map<number, FrameBudgetMarkerEvent[]>()
  for (const entry of events) {
    if (
      typeof entry !== 'object' ||
      entry === null ||
      !Number.isInteger(entry.frame) ||
      entry.frame < 0 ||
      entry.frame >= totalWindows ||
      !Number.isInteger(entry.line) ||
      entry.line < 0 ||
      entry.line > 0xffff ||
      !Number.isInteger(entry.cycle) ||
      entry.cycle < 0 ||
      entry.cycle > 0xffff ||
      !Number.isSafeInteger(entry.cycles) ||
      entry.cycles < 0
    ) {
      throw new Error(
        'Frame budget marker events must use integer frames inside the run window and non-negative integer line, cycle and cycles values.'
      )
    }
    const bucket = buckets.get(entry.frame)
    if (bucket === undefined) buckets.set(entry.frame, [entry])
    else bucket.push(entry)
  }

  const rows: FrameBudgetFrameRow[] = []
  const anomalies: FrameBudgetAnomaly[] = []
  const excludedFrames: number[] = []

  if (markerPolicy === 'strict') {
    const measured: Array<{ frame: number; marker: FrameBudgetMarkerEvent }> = []
    for (let frame = warmupFrames; frame <= warmupFrames + framesRequested; frame += 1) {
      const bucket = buckets.get(frame) ?? []
      if (bucket.length === 0) {
        throw new Error(
          `The strict frame budget run is missing a marker in measured frame ${frame}; ensure the marker fires once per frame or use markerPolicy "tolerant".`
        )
      }
      if (bucket.length > 1) {
        throw new Error(
          `The strict frame budget run found ${bucket.length} markers in measured frame ${frame}; ensure the marker fires exactly once per frame or use markerPolicy "tolerant".`
        )
      }
      measured.push({ frame, marker: bucket[0] as FrameBudgetMarkerEvent })
    }

    let previousCycles = (measured[0] as { marker: FrameBudgetMarkerEvent }).marker.cycles
    for (const entry of measured.slice(1)) {
      if (entry.marker.cycles <= previousCycles) {
        throw new Error(
          `The strict frame budget run saw non-monotonic marker cycles at frame ${entry.frame} (${entry.marker.cycles} <= ${previousCycles}); ensure timestamps advance or use markerPolicy "tolerant".`
        )
      }
      rows.push(makeFrameRow(entry.frame, entry.marker.cycles - previousCycles, budgetCycles))
      previousCycles = entry.marker.cycles
    }
  } else {
    const seenAnomalies = new Set<string>()
    const addAnomaly = (anomaly: FrameBudgetAnomaly): void => {
      const key = `${anomaly.kind}:${anomaly.frame}`
      if (seenAnomalies.has(key)) return
      seenAnomalies.add(key)
      anomalies.push(anomaly)
    }

    for (let frame = warmupFrames; frame <= warmupFrames + framesRequested; frame += 1) {
      const bucket = buckets.get(frame) ?? []
      if (bucket.length === 0) {
        addAnomaly({
          kind: 'missing-marker',
          frame,
          markerCount: 0,
          message: `Measured frame ${frame} has no marker event.`
        })
      } else if (bucket.length > 1) {
        addAnomaly({
          kind: 'duplicate-markers',
          frame,
          markerCount: bucket.length,
          message: `Measured frame ${frame} has ${bucket.length} marker events; the frame is ambiguous.`
        })
      }
    }

    let previousCycles: number | undefined
    for (let frame = warmupFrames; frame <= warmupFrames + framesRequested; frame += 1) {
      for (const marker of buckets.get(frame) ?? []) {
        if (previousCycles !== undefined && marker.cycles <= previousCycles) {
          addAnomaly({
            kind: 'non-monotonic-cycles',
            frame,
            message: `Marker cycles are not strictly increasing at frame ${frame} (${marker.cycles} <= ${previousCycles}).`
          })
        }
        previousCycles = marker.cycles
      }
    }

    for (let frame = warmupFrames + 1; frame <= warmupFrames + framesRequested; frame += 1) {
      const previousBucket = buckets.get(frame - 1) ?? []
      const currentBucket = buckets.get(frame) ?? []
      if (previousBucket.length === 1 && currentBucket.length === 1) {
        const previous = previousBucket[0] as FrameBudgetMarkerEvent
        const current = currentBucket[0] as FrameBudgetMarkerEvent
        if (current.cycles > previous.cycles) {
          rows.push(makeFrameRow(frame, current.cycles - previous.cycles, budgetCycles))
          continue
        }
      }
      excludedFrames.push(frame)
    }

    const kindOrder: Record<FrameBudgetAnomaly['kind'], number> = {
      'missing-marker': 0,
      'duplicate-markers': 1,
      'non-monotonic-cycles': 2
    }
    anomalies.sort(
      (left, right) => left.frame - right.frame || kindOrder[left.kind] - kindOrder[right.kind]
    )
  }

  return buildAnalysisSummary(
    rows,
    events.length,
    perFrame,
    anomalies,
    excludedFrames,
    markerPolicy
  )
}

/** One wall deadline for the whole run, with a 10 s floor and 120 s cap. */
export function frameBudgetTimeoutMs(totalFrames: number, refreshHz: number | null): number {
  const expectedMs =
    refreshHz !== null && refreshHz > 0
      ? Math.ceil((Math.max(1, totalFrames) / refreshHz) * 1000)
      : 0
  const budget = expectedMs * FRAME_BUDGET_TIMEOUT_FACTOR + FRAME_BUDGET_TIMEOUT_MARGIN_MS
  return Math.min(MAX_FRAME_BUDGET_TIMEOUT_MS, Math.max(FRAME_BUDGET_TIMEOUT_FLOOR_MS, budget))
}

/**
 * Active frame-budget wall budget: expectedEmulatedMs = frames * 1000 / refreshHz,
 * then min(120000, max(10000, 2 * expectedEmulatedMs + 10000)).
 */
export function activeFrameBudgetTimeoutMs(frames: number, refreshHz: number | null): number {
  const expectedEmulatedMs =
    refreshHz !== null && refreshHz > 0 ? (Math.max(1, frames) * 1000) / refreshHz : 0
  return Math.min(
    MAX_FRAME_BUDGET_TIMEOUT_MS,
    Math.max(MIN_ACTIVE_TIMEOUT_MS, 2 * expectedEmulatedMs + 10_000)
  )
}

async function verifyStoredTarget(
  store: ArtifactStore,
  identity: BuildIdentity
): Promise<{ prgPath: string; labels: Record<string, number> }> {
  try {
    return await verifyBuildArtifact(store, identity)
  } catch (error) {
    throw new Error(sentence(errorMessage(error)), { cause: error })
  }
}

function targetWarningsFor(
  target: FrameBudgetTarget,
  context: FrameBudgetResolveContext,
  identity: BuildIdentity
): string[] {
  if (target !== 'isolated') return []
  const lastIdentity =
    context.lastBuild?.ok === true ? context.lastBuild.artifacts.build : undefined
  if (
    context.primary.live &&
    context.primary.runningBuild !== undefined &&
    lastIdentity !== undefined &&
    lastIdentity.buildId !== identity.buildId
  ) {
    return [
      `The running primary build "${identity.buildId}" differs from the last build "${lastIdentity.buildId}"; the isolated frame budget run uses the running primary build.`
    ]
  }
  return []
}

/** Resolve one verified immutable build target for frame budget analysis. */
export async function resolveFrameBudgetTarget(
  target: FrameBudgetTarget,
  context: FrameBudgetResolveContext
): Promise<ResolvedFrameBudgetTarget> {
  if (target !== 'primary' && target !== 'isolated') {
    throw new Error('Frame budget target must be "primary" or "isolated".')
  }
  if (target === 'primary') {
    if (!context.primary.live) {
      throw new Error(
        'Frame budget target "primary" requires a live primary session with a verified running build identity; call run or start first.'
      )
    }
    const identity = context.primary.runningBuild
    if (!identity) {
      throw new Error(
        'Frame budget target "primary" requires a live primary session with a verified running build identity; call run or start first.'
      )
    }
    const verified = await verifyStoredTarget(context.store, identity)
    const entry = entryAddressFor(identity, verified.labels)
    return {
      target,
      identity,
      prgPath: verified.prgPath,
      labels: verified.labels,
      machine: identity.machine,
      videoStandard: context.videoStandard,
      ...(context.model !== undefined ? { model: context.model } : {}),
      ...(entry !== undefined ? { runAddress: entry, breakpointAddr: entry } : {}),
      warnings: []
    }
  }

  let identity: BuildIdentity | undefined
  if (context.primary.live && context.primary.runningBuild !== undefined) {
    identity = context.primary.runningBuild
  } else {
    const last = context.lastBuild
    if (last?.ok === true && last.artifacts.build !== undefined) {
      identity = last.artifacts.build
    }
  }
  if (identity === undefined) {
    throw new Error(
      'Frame budget target "isolated" requires a verified build in the builds/ store; build the project before retrying.'
    )
  }
  const verified = await verifyStoredTarget(context.store, identity)
  const entry = entryAddressFor(identity, verified.labels)
  return {
    target,
    identity,
    prgPath: verified.prgPath,
    labels: verified.labels,
    machine: identity.machine,
    videoStandard: context.videoStandard,
    ...(context.model !== undefined ? { model: context.model } : {}),
    ...(entry !== undefined ? { runAddress: entry, breakpointAddr: entry } : {}),
    warnings: targetWarningsFor(target, context, identity)
  }
}

function derivedCycles(
  profile: MachineProfile,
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

function timingSnapshot(
  profile: MachineProfile,
  frame: number,
  boundaryLine: number,
  registers: ViceRegisterMap
): TimingSnapshot {
  const rasterLine = readRegister(registers, 'LIN')
  const rasterCycle = readRegister(registers, 'CYC')
  return {
    cycles: derivedCycles(profile, frame, boundaryLine, rasterLine, rasterCycle),
    frame,
    rasterLine,
    rasterCycle,
    videoStandard: profile.videoStandard,
    cyclesPerLine: profile.cyclesPerLine,
    linesPerFrame: profile.linesPerFrame,
    frameBoundaryLine: boundaryLine,
    atFrameBoundary: rasterLine === boundaryLine
  }
}

function isStopTimeout(error: unknown): error is Error {
  return error instanceof Error && STOP_TIMEOUT_PATTERN.test(error.message)
}

function cleanupTimeoutMessage(budgetMs: number): string {
  return `Frame budget analysis timed out during cleanup after ${budgetMs} ms; stop the emulator and retry.`
}

function timeoutAbort(budgetMs: number, detail: string): RunAbortedError {
  return new RunAbortedError('timeout', `frame_budget ${detail} (${budgetMs} ms budget)`)
}

function remainingBudget(deadline: number, budgetMs: number, detail: string): number {
  const left = deadline - Date.now()
  if (left <= 0) throw timeoutAbort(budgetMs, detail)
  return left
}

async function awaitWithinDeadline<T>(
  operation: () => Promise<T>,
  deadline: number,
  budgetMs: number,
  detail: string,
  signal?: AbortSignal
): Promise<T> {
  if (signal !== undefined) throwIfAborted(signal)
  const left = remainingBudget(deadline, budgetMs, detail)
  const promise = operation()
  promise.catch(() => undefined)
  const raced =
    signal !== undefined ? raceAbort(promise, signal, undefined, `frame_budget ${detail}`) : promise
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      raced,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(timeoutAbort(budgetMs, detail)),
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

async function resumeAndWait(session: FrameBudgetSession, timeoutMs: number): Promise<StopInfo> {
  const bounded = Math.max(1, Math.ceil(timeoutMs))
  const stopped = session.waitForStop(timeoutMs)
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

async function waitForEntryStop(
  session: FrameBudgetSession,
  entryCheckpoint: number,
  deadline: number,
  budgetMs: number,
  signal?: AbortSignal
): Promise<void> {
  const timeoutError = (): Error => timeoutAbort(budgetMs, 'waiting for the program entry')
  const bounded = async <T>(promise: Promise<T>): Promise<T> => {
    if (signal !== undefined) throwIfAborted(signal)
    const left = deadline - Date.now()
    if (left <= 0) throw timeoutError()
    promise.catch(() => undefined)
    const raced =
      signal !== undefined ? raceAbort(promise, signal, undefined, 'frame_budget entry') : promise
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        raced,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(timeoutError()), Math.max(1, Math.ceil(left)))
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
    if (deadline - Date.now() <= 0) throw timeoutError()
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
        if (deadline - Date.now() <= 0) throw timeoutError()
        currentWait = session.waitForStop(Math.max(1, deadline - Date.now()))
        currentWait.catch(() => undefined)
        continue
      }
      throw new Error(
        `Frame budget analysis saw an unexpected stop before the program entry (PC ${formatAddress(stop.pc)}); remove other breakpoints before retrying.`
      )
    }
  } catch (error) {
    currentWait?.catch(() => undefined)
    runTracked?.catch(() => undefined)
    runFailure?.catch(() => undefined)
    if (isStopTimeout(error)) {
      throw timeoutError()
    }
    throw error
  }
}

async function captureWorstTrace(
  session: FrameBudgetSession,
  request: FrameBudgetRequest,
  deadline: number,
  analysis: { worstFrames: FrameBudgetFrameRow[] },
  warnings: string[],
  options: { worstFrame?: number; signal?: AbortSignal } = {}
): Promise<FrameBudgetWorstTrace> {
  if (options.signal !== undefined) throwIfAborted(options.signal)
  const worstFrame = options.worstFrame ?? analysis.worstFrames[0]?.frame
  const unavailable = (reason: string): FrameBudgetWorstTrace => {
    warnings.push(
      `includeWorstTrace requested but the CPU history trace is unavailable (${reason}); the frame budget result is reported without a trace.`
    )
    return {
      available: false,
      reason,
      ...(worstFrame !== undefined ? { worstFrame } : {})
    }
  }
  if (session.textAvailable !== true || typeof session.textCommand !== 'function') {
    return unavailable('the VICE text monitor (chis) is unavailable')
  }
  const remaining = deadline - Date.now()
  if (remaining <= 0) {
    return unavailable('the frame budget wall deadline expired before the trace could be captured')
  }
  const timeoutMs = Math.min(5_000, Math.max(1, Math.floor(remaining)))
  let output: string
  try {
    const operation = awaitWithinTimeout(timeoutMs, () =>
      session.textCommand!('chis 50', timeoutMs, { discardUnsolicited: true })
    )
    output =
      options.signal !== undefined
        ? await raceAbort(operation, options.signal, undefined, 'frame_budget worst trace')
        : await operation
  } catch (error) {
    if (isRunAbortedError(error)) throw error
    if (options.signal !== undefined) throwIfAborted(options.signal)
    const unsupported = error instanceof Error && /^\s*ERROR --/i.test(error.message)
    return unavailable(
      unsupported
        ? 'this VICE build does not expose the text-monitor chis CPU history'
        : `the chis query failed (${errorMessage(error)})`
    )
  }
  const parsed = parseCpuHistoryRows(output, new SymbolIndex(request.labels))
  warnings.push(
    'The worstTrace was captured with chis after the final measured frame rather than at the worst frame, because VICE only exposes recent CPU history at the final stop.'
  )
  return {
    available: true,
    source: 'chis',
    ...(worstFrame !== undefined ? { worstFrame } : {}),
    capturedAtFrame: request.warmupFrames + 1 + request.frames,
    instructions: parsed.instructions,
    raw: parsed.raw,
    note: 'Captured with chis after the final measured frame; it may not be the worst frame.'
  }
}

function validateRequestOptions(request: FrameBudgetRequest): void {
  if (
    !Number.isInteger(request.frames) ||
    request.frames < MIN_FRAME_BUDGET_FRAMES ||
    request.frames > MAX_FRAME_BUDGET_FRAMES
  ) {
    throw new Error(
      `Frame budget frames must be an integer between ${MIN_FRAME_BUDGET_FRAMES} and ${MAX_FRAME_BUDGET_FRAMES}.`
    )
  }
  if (
    !Number.isInteger(request.warmupFrames) ||
    request.warmupFrames < MIN_FRAME_BUDGET_WARMUP ||
    request.warmupFrames > MAX_FRAME_BUDGET_WARMUP
  ) {
    throw new Error(
      `Frame budget warmupFrames must be an integer between ${MIN_FRAME_BUDGET_WARMUP} and ${MAX_FRAME_BUDGET_WARMUP}.`
    )
  }
  if (request.markerPolicy !== 'strict' && request.markerPolicy !== 'tolerant') {
    throw new Error('Frame budget markerPolicy must be "strict" or "tolerant".')
  }
  if (request.target !== 'primary' && request.target !== 'isolated') {
    throw new Error('Frame budget target must be "primary" or "isolated".')
  }
  if (request.target === 'isolated' && request.resume === true) {
    throw new Error(
      'Frame budget resume is only supported for target "primary"; omit resume or use target "primary".'
    )
  }
  if (typeof request.perFrame !== 'boolean') {
    throw new Error('Frame budget perFrame must be a boolean.')
  }
  if (typeof request.includeWorstTrace !== 'boolean') {
    throw new Error('Frame budget includeWorstTrace must be a boolean.')
  }
  if (typeof request.resume !== 'boolean') {
    throw new Error('Frame budget resume must be a boolean.')
  }
  if (
    request.budgetCycles !== undefined &&
    (!Number.isInteger(request.budgetCycles) ||
      request.budgetCycles < MIN_FRAME_BUDGET_CYCLES ||
      request.budgetCycles > MAX_FRAME_BUDGET_CYCLES)
  ) {
    throw new Error(
      `Frame budget budgetCycles must be an integer between ${MIN_FRAME_BUDGET_CYCLES} and ${MAX_FRAME_BUDGET_CYCLES}.`
    )
  }
  if (
    !Number.isInteger(request.reservedCycles) ||
    request.reservedCycles < 0 ||
    request.reservedCycles > MAX_FRAME_BUDGET_RESERVED
  ) {
    throw new Error(
      `Frame budget reservedCycles must be an integer between 0 and ${MAX_FRAME_BUDGET_RESERVED}.`
    )
  }
  if (
    request.timeoutMs !== undefined &&
    (typeof request.timeoutMs !== 'number' ||
      !Number.isFinite(request.timeoutMs) ||
      request.timeoutMs <= 0)
  ) {
    throw new Error('Frame budget timeoutMs must be a positive finite number.')
  }
}

async function runFrameBudgetPeriod(
  request: FrameBudgetRequest,
  deps: FrameBudgetDeps
): Promise<FrameBudgetResult> {
  validateRequestOptions(request)
  resolveActiveFrameBudgetConfig({
    requestMode: request.mode ?? 'period',
    requestSubsystems: request.subsystems,
    requestBudgets: request.budgets,
    requestIncludeVicDmaEstimate: request.includeVicDmaEstimate
  })
  const profile = machineProfile(request.machine, request.videoStandard)
  if (profile.cyclesPerLine === null || profile.linesPerFrame === null) {
    throw new Error(
      'Frame budget analysis is only supported on C64 and C128 because other machines do not have VIC-II PAL/NTSC geometry.'
    )
  }
  const boundaryLine = request.boundaryLine ?? frameBoundaryFor(profile)
  if (
    !Number.isInteger(boundaryLine) ||
    boundaryLine < 1 ||
    boundaryLine > profile.linesPerFrame - 1
  ) {
    throw new Error(
      `Frame budget boundaryLine must be an integer between 1 and ${profile.linesPerFrame - 1} for ${request.videoStandard} frames.`
    )
  }
  const frameCycles = profile.cyclesPerLine * profile.linesPerFrame
  const baseWarnings: string[] = []
  let budgetModel: FrameBudgetBudgetModel
  let budgetCycles: number
  if (request.budgetCycles !== undefined) {
    budgetModel = 'explicit'
    budgetCycles = request.budgetCycles
    if (request.reservedCycles !== 0) {
      baseWarnings.push(
        'reservedCycles is ignored when budgetCycles is explicit; budgetCycles is used as-is.'
      )
    }
  } else {
    budgetModel = 'geometry'
    if (request.reservedCycles >= frameCycles) {
      throw new Error(
        `Frame budget reservedCycles must be less than the ${frameCycles}-cycle ${request.videoStandard} frame geometry; use a smaller reservedCycles or an explicit budgetCycles.`
      )
    }
    budgetCycles = frameCycles - request.reservedCycles
    baseWarnings.push(
      `Geometry budget uses total VIC-II bus cycles per frame (${profile.cyclesPerLine} * ` +
        `${profile.linesPerFrame} = ${frameCycles} cycles) minus reservedCycles; VIC-II badline ` +
        'and sprite DMA cycle steals are not modeled, so CPU-available cycles are lower.'
    )
  }

  const normalizedMarker = parseFrameBudgetMarker(request.marker)
  const resolvedMarker = resolveFrameBudgetMarker(normalizedMarker, request.labels)
  const markerResolution: FrameBudgetMarkerResolution = {
    source: request.markerSource ?? 'request',
    kind: resolvedMarker.kind,
    ...(normalizedMarker.kind === 'pc' && normalizedMarker.symbol !== undefined
      ? { symbol: normalizedMarker.symbol }
      : {}),
    address: resolvedMarker.address,
    ...(resolvedMarker.endAddress !== undefined ? { endAddress: resolvedMarker.endAddress } : {}),
    ...(resolvedMarker.value !== undefined ? { value: resolvedMarker.value } : {}),
    ...(resolvedMarker.mask !== undefined ? { mask: resolvedMarker.mask } : {}),
    method: resolvedMarker.method,
    checkpointCount: resolvedMarker.checkpoints.length
  }

  if (request.target === 'isolated' && request.prgPath === undefined) {
    throw new Error(
      'Frame budget target "isolated" requires a verified build PRG; build the project before retrying.'
    )
  }
  if (request.target === 'primary' && deps.primary === undefined) {
    throw new Error(
      'Frame budget target "primary" requires the live primary session; call run or start first.'
    )
  }

  const totalWindows = request.warmupFrames + 1 + request.frames
  const budgetMs = request.timeoutMs ?? frameBudgetTimeoutMs(totalWindows, profile.refreshHz)
  const deadline = Date.now() + budgetMs
  const signal = deps.signal ?? new AbortController().signal
  const cleanupGraceMs = deps.cleanupGraceMs ?? FRAME_BUDGET_CLEANUP_GRACE_MS
  let session: FrameBudgetSession | undefined
  const ownsSession = request.target === 'isolated'
  const toDelete = new Map<number, InternalCheckpointOwner>()
  const checkpointOwner: InternalCheckpointOwner = request.checkpointOwner ?? 'frame'
  let failure: unknown
  let abortFailure: RunAbortedError | undefined
  let cleanupFailure: Error | undefined
  let result: FrameBudgetResult | undefined
  let operationResult:
    (Omit<FrameBudgetResult, 'position'> & { position?: TimingSnapshot }) | undefined
  let framesCrossed = 0
  let lastRegisters: ViceRegisterMap | undefined
  const events: FrameBudgetMarkerEvent[] = []

  const buildPartial = (cause: AbortCause): FrameBudgetResult => {
    const status: FrameBudgetStatus = cause === 'timeout' ? 'timeout' : 'cancelled'
    const partialWarning = `Frame budget analysis ${cause === 'timeout' ? 'timed out' : 'was cancelled'}; partial results cover ${framesCrossed} of ${totalWindows} frame window(s) and may be incomplete.${abortFailure !== undefined ? ` ${abortFailure.message}` : ''}`
    let analysis: FrameBudgetAnalysisResult
    if (events.length === 0) {
      analysis = buildAnalysisSummary([], 0, request.perFrame, [], [], 'tolerant')
    } else {
      try {
        analysis = analyzeFrameBudget({
          framesRequested: request.frames,
          warmupFrames: request.warmupFrames,
          markerPolicy: 'tolerant',
          budgetCycles,
          perFrame: request.perFrame,
          events
        })
      } catch {
        analysis = buildAnalysisSummary([], 0, request.perFrame, [], [], 'tolerant')
      }
    }
    const warnings = [...baseWarnings, ...analysis.warnings, partialWarning]
    const position = timingSnapshot(
      profile,
      framesCrossed,
      boundaryLine,
      lastRegisters ?? {
        LIN: boundaryLine,
        CYC: 0
      }
    )
    return {
      build: request.build,
      serverVersion: request.serverVersion,
      target: request.target,
      framesRequested: request.frames,
      framesMeasured: analysis.framesMeasured,
      warmupFrames: request.warmupFrames,
      markersFound: events.length,
      workCycles: analysis.workCycles,
      budgetCycles,
      budgetModel,
      frameCycles,
      reservedCycles: request.reservedCycles,
      overrunFrames: analysis.overrunFrames,
      overrunPercent: analysis.overrunPercent,
      overrunCyclePercent: analysis.overrunCyclePercent,
      peakOverrunCycles: analysis.peakOverrunCycles,
      worstFrames: analysis.worstFrames,
      ...(analysis.perFrame !== undefined ? { perFrame: analysis.perFrame } : {}),
      markerPolicy: request.markerPolicy,
      markerResolution,
      anomalies: analysis.anomalies,
      excludedFrames: analysis.excludedFrames,
      warnings,
      position,
      status,
      ok: false,
      partial: true
    }
  }

  try {
    if (abortCause(signal) !== null) {
      throw new RunAbortedError(abortCause(signal) as AbortCause, 'frame_budget')
    }
    const runAddress = request.runAddress
    let breakpointAddr = request.breakpointAddr
    let syntheticEntry = false
    if (request.target === 'primary') {
      session = deps.primary
      await awaitWithinDeadline(
        () => (session?.pause !== undefined ? session.pause() : Promise.resolve()),
        deadline,
        budgetMs,
        'halting the primary session',
        signal
      )
    } else {
      session = deps.createSession()
      if (
        request.target === 'isolated' &&
        runAddress === undefined &&
        breakpointAddr === undefined &&
        request.machine === 'c64'
      ) {
        breakpointAddr = 0x0000
        syntheticEntry = true
      }
      if (runAddress !== undefined && breakpointAddr === undefined) {
        breakpointAddr = runAddress
      }
      await awaitWithinDeadline(
        () =>
          session!.start({
            machine: request.machine,
            prgPath: request.prgPath,
            headless: true,
            textMonitor: request.includeWorstTrace === true,
            videoStandard: request.videoStandard === 'PAL' ? 'pal' : 'ntsc',
            ...(request.build !== undefined ? { build: request.build } : {}),
            ...(request.buildStore !== undefined ? { buildStore: request.buildStore } : {}),
            ...(runAddress !== undefined ? { runAddress } : {}),
            ...(breakpointAddr !== undefined ? { breakpointAddr } : {}),
            ...(request.model !== undefined ? { model: request.model } : {})
          }),
        deadline,
        budgetMs,
        'starting the temporary emulator',
        signal
      )
      const entryCheckpoint = session.checkpoint
      if (entryCheckpoint !== undefined) toDelete.set(entryCheckpoint, 'entry')
      if (entryCheckpoint !== undefined) {
        if (!syntheticEntry && breakpointAddr !== undefined && supportsRunToEntry(session!)) {
          try {
            await awaitWithinDeadline(
              () => session!.runToEntry!(Math.max(1, deadline - Date.now())),
              deadline,
              budgetMs,
              'waiting for the program entry',
              signal
            )
          } finally {
            // runToEntry owns entry cleanup on both success and failure.
            toDelete.delete(entryCheckpoint)
          }
        } else {
          if (!syntheticEntry && breakpointAddr !== undefined) {
            await waitForEntryStop(session, entryCheckpoint, deadline, budgetMs, signal)
          }
          await awaitWithinDeadline(
            () => deleteOwnedCheckpoint(session!, 'entry', entryCheckpoint),
            deadline,
            budgetMs,
            'removing the entry checkpoint',
            signal
          )
          toDelete.delete(entryCheckpoint)
        }
      }
    }

    const createCheckpoint = async (
      options: CheckpointOptions,
      detail: string
    ): Promise<number> => {
      let pending: Promise<number> | undefined
      try {
        const id = await awaitWithinDeadline(
          () => {
            pending = createOwnedCheckpoint(session!, checkpointOwner, options, { rearmable: true })
            return pending
          },
          deadline,
          budgetMs,
          detail,
          signal
        )
        toDelete.set(id, checkpointOwner)
        return id
      } catch (error) {
        if (pending !== undefined) {
          void pending.then(
            async (lateId) => {
              try {
                await deleteOwnedCheckpoint(session!, checkpointOwner, lateId)
              } catch {
                // The stopped temporary session drops its checkpoints.
              }
            },
            () => undefined
          )
        }
        throw error
      }
    }

    const alignmentCheckpoint = await createCheckpoint(
      {
        start: 0x0000,
        end: 0xffff,
        operation: 0x04,
        stop: true,
        enabled: true,
        temporary: false
      },
      'arming the boundary alignment checkpoint'
    )
    await awaitWithinDeadline(
      () => session!.setCondition(alignmentCheckpoint, rasterCondition(boundaryLine)),
      deadline,
      budgetMs,
      'arming the boundary alignment condition',
      signal
    )
    let alignmentStop: StopInfo
    try {
      throwIfAborted(signal)
      const left = remainingBudget(deadline, budgetMs, 'aligning to the frame boundary')
      alignmentStop = await raceAbort(
        resumeAndWait(session!, left),
        signal,
        undefined,
        'frame_budget aligning to the frame boundary'
      )
    } catch (error) {
      if (isRunAbortedError(error)) throw error
      if (isStopTimeout(error)) {
        throw timeoutAbort(budgetMs, 'aligning to the frame boundary')
      }
      throw error
    }
    if (alignmentStop.registers !== undefined) lastRegisters = alignmentStop.registers
    if (alignmentStop.checkpoint !== alignmentCheckpoint) {
      throw new Error(
        `Frame budget analysis saw an unexpected stop at checkpoint ${alignmentStop.checkpoint ?? 'none'} (PC ${formatAddress(alignmentStop.pc)}) before reaching raster line ${boundaryLine}; remove other breakpoints and watchpoints and retry.`
      )
    }
    await awaitWithinDeadline(
      () => deleteOwnedCheckpoint(session!, checkpointOwner, alignmentCheckpoint),
      deadline,
      budgetMs,
      'removing the boundary alignment checkpoint',
      signal
    )
    toDelete.delete(alignmentCheckpoint)

    const markerCheckpoints = new Set<number>()
    for (const spec of resolvedMarker.checkpoints) {
      const id = await createCheckpoint(
        {
          start: spec.start,
          end: spec.end,
          operation: spec.operation,
          stop: true,
          enabled: true,
          temporary: false
        },
        'arming marker checkpoints'
      )
      markerCheckpoints.add(id)
      if (spec.condition !== undefined) {
        await awaitWithinDeadline(
          () => session!.setCondition(id, spec.condition!),
          deadline,
          budgetMs,
          'arming marker checkpoint conditions',
          signal
        )
      }
    }

    const frameCheckpoint = await createCheckpoint(
      {
        start: 0x0000,
        end: 0xffff,
        operation: 0x04,
        stop: true,
        enabled: true,
        temporary: false
      },
      'arming the frame checkpoint'
    )
    await awaitWithinDeadline(
      () => session!.setCondition(frameCheckpoint, rasterCondition(boundaryLine - 1)),
      deadline,
      budgetMs,
      'arming the frame condition',
      signal
    )

    let framePhase: 'before' | 'at' = 'before'
    let lastStopSignature: string | undefined

    while (framesCrossed < totalWindows) {
      throwIfAborted(signal)
      const left = remainingBudget(deadline, budgetMs, `waiting for frame ${framesCrossed}`)
      let stop: StopInfo
      try {
        stop = await raceAbort(
          resumeAndWait(session!, left),
          signal,
          undefined,
          `frame_budget waiting for frame ${framesCrossed}`
        )
      } catch (error) {
        if (isRunAbortedError(error)) throw error
        if (isStopTimeout(error)) {
          throw timeoutAbort(budgetMs, `waiting for frame ${framesCrossed}`)
        }
        throw error
      }
      if (stop.registers !== undefined) lastRegisters = stop.registers
      const registersAtStop = stop.registers ?? {}
      const signature = [
        stop.checkpoint ?? 'none',
        stop.pc,
        registersAtStop.LIN ?? '',
        registersAtStop.CYC ?? '',
        framesCrossed
      ].join('|')
      if (signature === lastStopSignature) {
        throw new Error(
          `Frame budget analysis saw a duplicate stop at PC ${formatAddress(stop.pc)} without any progress; retry the run.`
        )
      }
      lastStopSignature = signature

      if (stop.checkpoint === undefined) {
        throw new Error(
          `Frame budget analysis saw an unexpected stop at PC ${formatAddress(stop.pc)} without a checkpoint; remove other breakpoints and watchpoints and retry.`
        )
      }
      if (markerCheckpoints.has(stop.checkpoint)) {
        if (events.length >= MAX_FRAME_BUDGET_MARKER_EVENTS) {
          throw new Error(
            `Frame budget analysis observed more than ${MAX_FRAME_BUDGET_MARKER_EVENTS} marker events; ensure the marker fires at most once per frame or reduce frames.`
          )
        }
        const line = readRegister(registersAtStop, 'LIN')
        const cycle = readRegister(registersAtStop, 'CYC')
        events.push({
          frame: framesCrossed,
          line,
          cycle,
          cycles: derivedCycles(profile, framesCrossed, boundaryLine, line, cycle)
        })
        continue
      }
      if (stop.checkpoint === frameCheckpoint) {
        if (framePhase === 'before') {
          framePhase = 'at'
          await awaitWithinDeadline(
            () => session!.setCondition(frameCheckpoint, rasterCondition(boundaryLine)),
            deadline,
            budgetMs,
            `waiting for frame ${framesCrossed}`,
            signal
          )
          continue
        }
        framePhase = 'before'
        framesCrossed += 1
        if (framesCrossed >= totalWindows) break
        await awaitWithinDeadline(
          () => session!.setCondition(frameCheckpoint, rasterCondition(boundaryLine - 1)),
          deadline,
          budgetMs,
          `waiting for frame ${framesCrossed}`,
          signal
        )
        continue
      }
      throw new Error(
        `Frame budget analysis saw an unexpected stop at checkpoint ${stop.checkpoint} (PC ${formatAddress(stop.pc)}); remove other breakpoints and watchpoints and retry.`
      )
    }

    const finalRegisters = await awaitWithinDeadline(
      () => session!.registers(),
      deadline,
      budgetMs,
      'reading final registers',
      signal
    )
    const position = timingSnapshot(profile, framesCrossed, boundaryLine, finalRegisters)
    const analysis = analyzeFrameBudget({
      framesRequested: request.frames,
      warmupFrames: request.warmupFrames,
      markerPolicy: request.markerPolicy,
      budgetCycles,
      perFrame: request.perFrame,
      events
    })
    const warnings = [...baseWarnings, ...analysis.warnings]
    let worstTrace: FrameBudgetWorstTrace | undefined
    if (request.includeWorstTrace) {
      worstTrace = await captureWorstTrace(session!, request, deadline, analysis, warnings, {
        signal
      })
    }

    operationResult = {
      build: request.build,
      serverVersion: request.serverVersion,
      target: request.target,
      framesRequested: request.frames,
      framesMeasured: analysis.framesMeasured,
      warmupFrames: request.warmupFrames,
      markersFound: analysis.markersFound,
      workCycles: analysis.workCycles,
      budgetCycles,
      budgetModel,
      frameCycles,
      reservedCycles: request.reservedCycles,
      overrunFrames: analysis.overrunFrames,
      overrunPercent: analysis.overrunPercent,
      overrunCyclePercent: analysis.overrunCyclePercent,
      peakOverrunCycles: analysis.peakOverrunCycles,
      worstFrames: analysis.worstFrames,
      ...(analysis.perFrame !== undefined ? { perFrame: analysis.perFrame } : {}),
      markerPolicy: request.markerPolicy,
      markerResolution,
      anomalies: analysis.anomalies,
      excludedFrames: analysis.excludedFrames,
      warnings,
      position,
      ...(worstTrace !== undefined ? { worstTrace } : {})
    }
    result = operationResult as FrameBudgetResult
  } catch (error) {
    if (isRunAbortedError(error)) {
      abortFailure = error
    } else if (isStopTimeout(error)) {
      abortFailure = new RunAbortedError('timeout', 'frame_budget')
    } else if (abortCause(signal) !== null) {
      abortFailure = new RunAbortedError(abortCause(signal) as AbortCause, 'frame_budget')
    } else {
      failure = error
    }
  }

  if (session !== undefined) {
    if (ownsSession) {
      const lateEntryCheckpoint = session.checkpoint
      if (lateEntryCheckpoint !== undefined) toDelete.set(lateEntryCheckpoint, 'entry')
    }
    const cleanupDeadline = Date.now() + cleanupGraceMs
    if (!ownsSession && typeof session.pause === 'function') {
      const pauseLeft = Math.min(1_000, cleanupDeadline - Date.now())
      if (pauseLeft > 0) {
        try {
          await awaitWithinTimeout(pauseLeft, () => session!.pause!())
        } catch (error) {
          if (error instanceof CleanupTimeoutError) {
            if (cleanupFailure === undefined) {
              cleanupFailure = new Error(cleanupTimeoutMessage(budgetMs))
            }
          } else if (cleanupFailure === undefined) {
            cleanupFailure = new Error(
              sentence(
                `Frame budget analysis could not halt the primary session during cleanup: ${errorMessage(error)}`
              ),
              { cause: error }
            )
          }
        }
      }
    }
    const checkpointDeadline = ownsSession
      ? cleanupDeadline - CLEANUP_STOP_RESERVE_MS
      : cleanupDeadline
    for (const [id, owner] of [...toDelete].reverse()) {
      const left = checkpointDeadline - Date.now()
      if (left <= 0) {
        if (cleanupFailure === undefined) {
          cleanupFailure = new Error(cleanupTimeoutMessage(budgetMs))
        }
        break
      }
      try {
        await awaitWithinTimeout(left, () => deleteOwnedCheckpoint(session!, owner, id))
      } catch (error) {
        if (error instanceof CleanupTimeoutError) {
          if (cleanupFailure === undefined) {
            cleanupFailure = new Error(cleanupTimeoutMessage(budgetMs))
          }
          break
        }
        if (cleanupFailure === undefined) {
          cleanupFailure = new Error(
            sentence(
              `Frame budget analysis could not remove checkpoint ${id} during cleanup; stop the emulator and retry.`
            ),
            { cause: error }
          )
        }
      }
    }
    if (ownsSession) {
      const stopLeft = cleanupDeadline - Date.now()
      try {
        await awaitWithinTimeout(stopLeft > 0 ? stopLeft : 1, () => session!.stop())
      } catch (error) {
        if (cleanupFailure === undefined) {
          cleanupFailure =
            error instanceof CleanupTimeoutError
              ? new Error(cleanupTimeoutMessage(budgetMs))
              : new Error(
                  sentence(
                    `Frame budget analysis could not stop the temporary emulator during cleanup: ${errorMessage(error)}`
                  ),
                  { cause: error }
                )
        }
      }
    }
  }

  if (failure !== undefined) {
    if (failure instanceof Error) throw failure
    throw new Error(sentence(errorMessage(failure)))
  }
  if (cleanupFailure !== undefined) throw cleanupFailure
  if (abortFailure !== undefined) {
    result = buildPartial(abortFailure.cause)
  }
  if (result === undefined) {
    throw new Error('Frame budget analysis did not produce a result; retry the run.')
  }
  if (
    request.target === 'primary' &&
    request.resume === true &&
    session !== undefined &&
    abortFailure === undefined
  ) {
    try {
      await awaitWithinTimeout(cleanupGraceMs, () => session!.run())
    } catch (error) {
      throw new Error(
        sentence(
          `Frame budget analysis could not resume the primary session: ${errorMessage(error)}`
        ),
        { cause: error }
      )
    }
  } else if (
    request.target === 'primary' &&
    session !== undefined &&
    session.state === 'running' &&
    typeof session.pause === 'function'
  ) {
    await awaitWithinTimeout(1_000, () => session!.pause!()).catch(() => undefined)
  }
  return result
}

interface ActiveMarkerRole {
  subsystem: string
  role: 'start' | 'end'
}

interface ActiveMarkerPlanEntry {
  key: string
  spec: FrameBudgetCheckpointSpec
  roles: ActiveMarkerRole[]
}

interface ActiveMarkerPlan {
  subsystems: Array<{
    name: string
    start: FrameBudgetMarkerResolution
    end: FrameBudgetMarkerResolution
    budgetCycles?: number
    budgetMetric?: 'inclusive' | 'exclusive'
  }>
  checkpointSpecs: ActiveMarkerPlanEntry[]
}

interface ActiveRuntimeEvent {
  subsystem: string
  role: 'start' | 'end'
  timestamp: { frame: number; line: number; cycle: number; cycles: number }
}

interface ActiveRawDmaSample {
  frame: number
  registers?: VicDmaRegisters
  failure?: string
}

type ActiveAnalysis = ReturnType<typeof analyzeActiveFrameBudget>

const ACTIVE_BADLINE_DMA_CYCLES = 40
const ACTIVE_BADLINE_START_CYCLE = 18
const ACTIVE_SPRITE_START_CYCLE = 0

function zeroActiveStats(): ActiveBudgetStats {
  return { avg: 0, min: 0, max: 0, peak: 0 }
}

function resolveActiveMarkerPlan(
  subsystems: readonly ActiveSubsystemSpec[],
  labels: Record<string, number>,
  source: FrameBudgetMarkerSource
): ActiveMarkerPlan {
  const entries: ActiveMarkerPlanEntry[] = []
  const byKey = new Map<string, ActiveMarkerPlanEntry>()
  const resolveRole = (
    marker: FrameBudgetMarker,
    role: 'start' | 'end',
    subsystem: string
  ): FrameBudgetMarkerResolution => {
    const normalized = parseFrameBudgetMarker(marker)
    const resolved = resolveFrameBudgetMarker(normalized, labels)
    for (const spec of resolved.checkpoints) {
      if (spec.condition !== undefined) assertActiveConditionExpression(spec.condition)
      const key = `${spec.operation}|${spec.start}|${spec.end}|${spec.condition ?? ''}`
      let entry = byKey.get(key)
      if (entry === undefined) {
        if (entries.length >= MAX_ACTIVE_CHECKPOINT_SPECS) {
          throw new Error(
            `Active frame budget resolves to more than ${MAX_ACTIVE_CHECKPOINT_SPECS} unique checkpoint specs; reduce marker ranges or subsystems.`
          )
        }
        entry = { key, spec, roles: [] }
        byKey.set(key, entry)
        entries.push(entry)
      }
      entry.roles.push({ subsystem, role })
    }
    return {
      source,
      kind: resolved.kind,
      ...(normalized.kind === 'pc' && normalized.symbol !== undefined
        ? { symbol: normalized.symbol }
        : {}),
      address: resolved.address,
      ...(resolved.endAddress !== undefined ? { endAddress: resolved.endAddress } : {}),
      ...(resolved.value !== undefined ? { value: resolved.value } : {}),
      ...(resolved.mask !== undefined ? { mask: resolved.mask } : {}),
      method: resolved.method,
      checkpointCount: resolved.checkpoints.length
    }
  }
  const resolvedSubsystems = subsystems.map((subsystem) => {
    const start = resolveRole(subsystem.start, 'start', subsystem.name)
    const end = resolveRole(subsystem.end, 'end', subsystem.name)
    return {
      name: subsystem.name,
      start,
      end,
      ...(subsystem.budgetCycles !== undefined ? { budgetCycles: subsystem.budgetCycles } : {}),
      ...(subsystem.budgetMetric !== undefined ? { budgetMetric: subsystem.budgetMetric } : {})
    }
  })
  return { subsystems: resolvedSubsystems, checkpointSpecs: entries }
}

function zeroActiveAnalysis(input: {
  subsystems: readonly ActiveSubsystemSpec[]
  budgets: readonly ActiveBudgetSpec[]
  markersFound: number
}): ActiveAnalysis {
  const subsystems: ActiveAnalysis['subsystems'] = input.subsystems.map((subsystem) => ({
    name: subsystem.name,
    intervalsMeasured: 0,
    inclusiveCycles: zeroActiveStats(),
    exclusiveCycles: zeroActiveStats(),
    budget:
      subsystem.budgetCycles !== undefined
        ? {
            metric: subsystem.budgetMetric ?? 'inclusive',
            budgetCycles: subsystem.budgetCycles,
            pass: false,
            overrunFrames: 0,
            overrunPercent: 0,
            overrunCyclePercent: 0,
            peakOverrunCycles: 0,
            worstFrames: []
          }
        : null
  }))
  const budgets: ActiveAnalysis['budgets'] = input.budgets.map((budget) => ({
    name: budget.name,
    budgetCycles: budget.cycles,
    pass: false,
    overrunFrames: 0,
    overrunPercent: 0,
    overrunCyclePercent: 0,
    peakOverrunCycles: 0,
    worstFrames: []
  }))
  const hasBudgets = budgets.length > 0 || subsystems.some((subsystem) => subsystem.budget !== null)
  return {
    intervals: [],
    anomalies: [],
    excludedFrames: [],
    perFrame: [],
    activeCycles: zeroActiveStats(),
    idleCycles: zeroActiveStats(),
    subsystems,
    budgets,
    pass: hasBudgets ? false : null,
    framesMeasured: 0,
    markersFound: input.markersFound,
    measurement: { ...ACTIVE_BUDGET_MEASUREMENT },
    warnings: []
  }
}

function subsystemBudgetRecord(
  subsystems: readonly ActiveSubsystemSpec[]
): Record<string, { metric: 'inclusive' | 'exclusive'; budgetCycles: number }> {
  const record: Record<string, { metric: 'inclusive' | 'exclusive'; budgetCycles: number }> = {}
  for (const subsystem of subsystems) {
    if (subsystem.budgetCycles !== undefined) {
      record[subsystem.name] = {
        metric: subsystem.budgetMetric ?? 'inclusive',
        budgetCycles: subsystem.budgetCycles
      }
    }
  }
  return record
}

function budgetRecord(budgets: readonly ActiveBudgetSpec[]): Record<string, number> {
  const record: Record<string, number> = {}
  for (const budget of budgets) record[budget.name] = budget.cycles
  return record
}

function hasActiveBudgets(
  subsystems: readonly ActiveSubsystemSpec[],
  budgets: readonly ActiveBudgetSpec[]
): boolean {
  return budgets.length > 0 || subsystems.some((subsystem) => subsystem.budgetCycles !== undefined)
}

function analyzePartialActive(input: {
  framesRequested: number
  warmupFrames: number
  completedMeasuredFrames: number
  frameCycles: number
  boundaryLine: number
  events: readonly ActiveRuntimeEvent[]
  subsystems: readonly ActiveSubsystemSpec[]
  budgets: readonly ActiveBudgetSpec[]
}): ActiveAnalysis {
  const completed = Math.max(0, Math.min(input.framesRequested, input.completedMeasuredFrames))
  const declaredBudgets = hasActiveBudgets(input.subsystems, input.budgets)
  if (completed === 0) {
    const zero = zeroActiveAnalysis({
      subsystems: input.subsystems,
      budgets: input.budgets,
      markersFound: input.events.length
    })
    return { ...zero, pass: declaredBudgets ? false : null }
  }
  const windowCount = input.warmupFrames + 1 + completed
  const filtered = input.events.filter((event) => event.timestamp.frame < windowCount)
  try {
    const analysis = analyzeActiveFrameBudget({
      windowCount,
      framesRequested: completed,
      warmupFrames: input.warmupFrames,
      frameCycles: input.frameCycles,
      boundaryLine: input.boundaryLine,
      events: filtered.map((event) => ({
        subsystem: event.subsystem,
        role: event.role,
        timestamp: { ...event.timestamp }
      })),
      subsystems: input.subsystems.map((subsystem) => subsystem.name),
      subsystemBudgets: subsystemBudgetRecord(input.subsystems),
      budgets: budgetRecord(input.budgets),
      markerPolicy: 'tolerant'
    })
    return {
      ...analysis,
      pass: declaredBudgets ? false : null,
      budgets: analysis.budgets.map((budget) => ({ ...budget, pass: false })),
      subsystems: analysis.subsystems.map((subsystem) =>
        subsystem.budget === null
          ? subsystem
          : { ...subsystem, budget: { ...subsystem.budget, pass: false } }
      )
    }
  } catch {
    const zero = zeroActiveAnalysis({
      subsystems: input.subsystems,
      budgets: input.budgets,
      markersFound: input.events.length
    })
    return { ...zero, pass: declaredBudgets ? false : null }
  }
}

function mergeActiveRanges(ranges: ReadonlyArray<[number, number]>): Array<[number, number]> {
  const sorted = ranges
    .filter(([start, end]) => end > start)
    .sort((left, right) => left[0] - right[0] || left[1] - right[1])
  const merged: Array<[number, number]> = []
  for (const range of sorted) {
    const previous = merged[merged.length - 1]
    if (previous !== undefined && range[0] <= previous[1]) {
      previous[1] = Math.max(previous[1], range[1])
    } else {
      merged.push([range[0], range[1]])
    }
  }
  return merged
}

function computeActiveDmaSample(
  registers: VicDmaRegisters,
  frameActiveCycles: number,
  frameIntervals: ReadonlyArray<ActiveBudgetInterval>,
  frame: number,
  cyclesPerLine: number,
  linesPerFrame: number,
  boundaryLine: number,
  frameCycles: number
): {
  sample: {
    frame: number
    badlineCycles: number
    spriteDmaCycles: number
    totalCycles: number
    activeOverlapCycles: number
    idleOverlapCycles: number
    activeExcludingStalls: number
  }
  perFrame: ActiveVicDmaFrameEstimate
} {
  let badlineLines = 0
  const stalls: Array<[number, number]> = []
  for (let line = 0; line < linesPerFrame; line += 1) {
    const relativeLine =
      line >= boundaryLine ? line - boundaryLine : line + linesPerFrame - boundaryLine
    const lineOffset = relativeLine * cyclesPerLine
    const spriteCycles = spriteDmaCyclesPerLine(registers, line, linesPerFrame)
    if (spriteCycles > 0) {
      stalls.push([
        lineOffset + ACTIVE_SPRITE_START_CYCLE,
        lineOffset + ACTIVE_SPRITE_START_CYCLE + spriteCycles
      ])
    }
    if (isBadlineEligible(registers, line, linesPerFrame)) {
      badlineLines += 1
      stalls.push([
        lineOffset + ACTIVE_BADLINE_START_CYCLE,
        lineOffset + ACTIVE_BADLINE_START_CYCLE + ACTIVE_BADLINE_DMA_CYCLES
      ])
    }
  }
  const badlineCycles = badlineLines * ACTIVE_BADLINE_DMA_CYCLES
  const frameDma = computeVicDmaForBucket(registers, 0, linesPerFrame, linesPerFrame)
  const spriteDmaCycles = frameDma.spriteDmaEstimate
  const totalCycles = badlineCycles + spriteDmaCycles
  const localActive = mergeActiveRanges(
    frameIntervals
      .filter((interval) => interval.start.frame === frame || interval.end.frame === frame)
      .map((interval) => {
        const start = Math.max(
          0,
          Math.min(frameCycles, interval.start.cycles - frame * frameCycles)
        )
        const end = Math.max(0, Math.min(frameCycles, interval.end.cycles - frame * frameCycles))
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
  const activeExcludingStalls = Math.max(0, Math.round(frameActiveCycles - activeOverlapCycles))
  const perFrame: ActiveVicDmaFrameEstimate = {
    badlineCycles,
    spriteDmaCycles,
    totalCycles,
    activeOverlapCycles,
    idleOverlapCycles
  }
  return {
    sample: { frame, ...perFrame, activeExcludingStalls },
    perFrame
  }
}

function buildActiveDma(
  include: boolean,
  perFrameRows: ActiveAnalysis['perFrame'],
  intervals: ActiveAnalysis['intervals'],
  rawSamples: ReadonlyMap<number, ActiveRawDmaSample>,
  cyclesPerLine: number,
  linesPerFrame: number,
  boundaryLine: number,
  frameCycles: number
): {
  estimate?: ActiveVicDmaEstimate
  perFrameMap: Map<number, ActiveVicDmaFrameEstimate>
  warnings: string[]
} {
  const perFrameMap = new Map<number, ActiveVicDmaFrameEstimate>()
  if (!include) return { perFrameMap, warnings: [] }
  type DmaSummarySample = {
    frame: number
    badlineCycles: number
    spriteDmaCycles: number
    totalCycles: number
    activeOverlapCycles: number
    idleOverlapCycles: number
    activeExcludingStalls: number
    failure?: string
  }
  const samples: DmaSummarySample[] = []
  for (const row of perFrameRows) {
    const raw = rawSamples.get(row.frame)
    if (raw === undefined || raw.failure !== undefined || raw.registers === undefined) {
      const failure =
        raw?.failure ?? 'the VIC register sample was not collected for this measured frame'
      samples.push({
        frame: row.frame,
        badlineCycles: 0,
        spriteDmaCycles: 0,
        totalCycles: 0,
        activeOverlapCycles: 0,
        idleOverlapCycles: 0,
        activeExcludingStalls: 0,
        failure
      })
      continue
    }
    const computed = computeActiveDmaSample(
      raw.registers,
      row.activeCycles,
      intervals,
      row.frame,
      cyclesPerLine,
      linesPerFrame,
      boundaryLine,
      frameCycles
    )
    perFrameMap.set(row.frame, computed.perFrame)
    samples.push(computed.sample)
  }
  const estimate = summarizeActiveVicDma(samples, perFrameRows.length)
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

function worstActiveFrame(rows: ActiveAnalysis['perFrame']): number | undefined {
  let bestFrame: number | undefined
  let bestCycles = Number.NEGATIVE_INFINITY
  for (const row of rows) {
    if (row.activeCycles > bestCycles) {
      bestCycles = row.activeCycles
      bestFrame = row.frame
    }
  }
  return bestFrame
}

function assembleActiveResult(input: {
  status: FrameBudgetStatus
  request: FrameBudgetRequest
  profile: MachineProfile
  boundaryLine: number
  frameCycles: number
  analysis: ActiveAnalysis
  markerPlan: ActiveMarkerPlan
  markersFound: number
  perFrame: ActiveAnalysis['perFrame'] | undefined
  dmaPerFrame: ReadonlyMap<number, ActiveVicDmaFrameEstimate> | undefined
  vicDmaEstimate: ActiveVicDmaEstimate | undefined
  warnings: string[]
  worstTrace?: FrameBudgetWorstTrace
  position: TimingSnapshot
}): ActiveFrameBudgetResult {
  const { analysis, markerPlan, profile } = input
  const subsystems: ActiveSubsystemResult[] = analysis.subsystems.map((subsystem, index) => {
    const resolved = markerPlan.subsystems[index]
    if (resolved === undefined) {
      throw new Error('Active frame budget marker plan is out of sync with analysis subsystems.')
    }
    return {
      name: subsystem.name,
      start: resolved.start,
      end: resolved.end,
      intervalsMeasured: subsystem.intervalsMeasured,
      inclusiveCycles: subsystem.inclusiveCycles,
      exclusiveCycles: subsystem.exclusiveCycles,
      ...(subsystem.budget !== null ? { budget: subsystem.budget } : {})
    }
  })
  const perFrame = input.perFrame?.map((row) => {
    const vicDmaEstimate = input.dmaPerFrame?.get(row.frame)
    return {
      frame: row.frame,
      activeCycles: row.activeCycles,
      idleCycles: row.idleCycles,
      subsystems: row.subsystems,
      ...(vicDmaEstimate !== undefined ? { vicDmaEstimate } : {})
    }
  })
  return {
    mode: 'active',
    status: input.status,
    ok: input.status === 'completed',
    build: input.request.build,
    serverVersion: input.request.serverVersion,
    target: input.request.target,
    framesRequested: input.request.frames,
    framesMeasured: analysis.framesMeasured,
    warmupFrames: input.request.warmupFrames,
    markersFound: input.markersFound,
    frameCycles: input.frameCycles,
    cyclesPerLine: profile.cyclesPerLine ?? 0,
    linesPerFrame: profile.linesPerFrame ?? 0,
    videoStandard: profile.videoStandard,
    boundaryLine: input.boundaryLine,
    measurement: analysis.measurement,
    activeCycles: analysis.activeCycles,
    idleCycles: analysis.idleCycles,
    subsystems,
    budgets: analysis.budgets,
    pass: analysis.pass,
    ...(perFrame !== undefined ? { perFrame } : {}),
    ...(input.vicDmaEstimate !== undefined ? { vicDmaEstimate: input.vicDmaEstimate } : {}),
    markerPolicy: input.request.markerPolicy,
    anomalies: analysis.anomalies,
    excludedFrames: analysis.excludedFrames,
    warnings: [...input.warnings],
    ...(input.worstTrace !== undefined ? { worstTrace: input.worstTrace } : {}),
    position: input.position,
    ...(input.status !== 'completed' ? { partial: true as const } : {})
  }
}

async function runFrameBudgetActive(
  request: FrameBudgetRequest,
  deps: FrameBudgetDeps
): Promise<ActiveFrameBudgetResult> {
  validateRequestOptions(request)
  const resolution = resolveActiveFrameBudgetConfig({
    requestMode: 'active',
    requestSubsystems: request.subsystems,
    requestBudgets: request.budgets,
    requestBudgetCycles: request.budgetCycles,
    requestIncludeVicDmaEstimate: request.includeVicDmaEstimate,
    requestMarker: request.marker,
    requestReservedCycles: request.reservedCycles,
    ...(request.budgetModel !== undefined ? { requestBudgetModel: request.budgetModel } : {}),
    ...(request.timeoutMs !== undefined ? { requestTimeoutMs: request.timeoutMs } : {})
  })
  const active = resolution.active
  if (active === null) {
    throw new Error(
      'Frame budget active mode requires 1 to 16 subsystems; provide inline subsystems or configure testing.frameBudget.active.subsystems in commodore-studio.json.'
    )
  }
  const profile = machineProfile(request.machine, request.videoStandard)
  if (
    profile.cyclesPerLine === null ||
    profile.linesPerFrame === null ||
    profile.refreshHz === null
  ) {
    throw new Error(
      'Frame budget analysis is only supported on C64 and C128 because other machines do not have VIC-II PAL/NTSC geometry.'
    )
  }
  const cyclesPerLine = profile.cyclesPerLine
  const linesPerFrame = profile.linesPerFrame
  const boundaryLine = request.boundaryLine ?? frameBoundaryFor(profile)
  if (!Number.isInteger(boundaryLine) || boundaryLine < 1 || boundaryLine > linesPerFrame - 1) {
    throw new Error(
      `Frame budget boundaryLine must be an integer between 1 and ${linesPerFrame - 1} for ${request.videoStandard} frames.`
    )
  }
  const frameCycles = cyclesPerLine * linesPerFrame
  const markerPlan = resolveActiveMarkerPlan(
    active.subsystems,
    request.labels,
    request.markerSource ?? 'request'
  )
  if (request.target === 'isolated' && request.prgPath === undefined) {
    throw new Error(
      'Frame budget target "isolated" requires a verified build PRG; build the project before retrying.'
    )
  }
  if (request.target === 'primary' && deps.primary === undefined) {
    throw new Error(
      'Frame budget target "primary" requires the live primary session; call run or start first.'
    )
  }
  const totalWindows = request.warmupFrames + 1 + request.frames
  const budgetMs =
    request.timeoutMs ?? activeFrameBudgetTimeoutMs(request.frames, profile.refreshHz)
  const deadline = Date.now() + budgetMs
  const signal = deps.signal ?? new AbortController().signal
  const cleanupGraceMs = deps.cleanupGraceMs ?? FRAME_BUDGET_CLEANUP_GRACE_MS
  let session: FrameBudgetSession | undefined
  const ownsSession = request.target === 'isolated'
  const toDelete = new Map<number, InternalCheckpointOwner>()
  const checkpointOwner: InternalCheckpointOwner = request.checkpointOwner ?? 'frame'
  let failure: unknown
  let abortFailure: RunAbortedError | undefined
  let cleanupFailure: Error | undefined
  let result: ActiveFrameBudgetResult | undefined
  let framesCrossed = 0
  let lastRegisters: ViceRegisterMap | undefined
  const events: ActiveRuntimeEvent[] = []
  const rawDmaSamples = new Map<number, ActiveRawDmaSample>()

  try {
    const preAbort = abortCause(signal)
    if (preAbort !== null) throw new RunAbortedError(preAbort, 'frame_budget')
    const runAddress = request.runAddress
    let breakpointAddr = request.breakpointAddr
    let syntheticEntry = false
    if (request.target === 'primary') {
      session = deps.primary
      await awaitWithinDeadline(
        () => (session?.pause !== undefined ? session.pause() : Promise.resolve()),
        deadline,
        budgetMs,
        'halting the primary session',
        signal
      )
    } else {
      session = deps.createSession()
      if (
        request.target === 'isolated' &&
        runAddress === undefined &&
        breakpointAddr === undefined &&
        request.machine === 'c64'
      ) {
        breakpointAddr = 0x0000
        syntheticEntry = true
      }
      if (runAddress !== undefined && breakpointAddr === undefined) {
        breakpointAddr = runAddress
      }
      await awaitWithinDeadline(
        () =>
          session!.start({
            machine: request.machine,
            prgPath: request.prgPath,
            headless: true,
            textMonitor: request.includeWorstTrace === true,
            videoStandard: request.videoStandard === 'PAL' ? 'pal' : 'ntsc',
            ...(request.build !== undefined ? { build: request.build } : {}),
            ...(request.buildStore !== undefined ? { buildStore: request.buildStore } : {}),
            ...(runAddress !== undefined ? { runAddress } : {}),
            ...(breakpointAddr !== undefined ? { breakpointAddr } : {}),
            ...(request.model !== undefined ? { model: request.model } : {})
          }),
        deadline,
        budgetMs,
        'starting the temporary emulator',
        signal
      )
      const entryCheckpoint = session.checkpoint
      if (entryCheckpoint !== undefined) toDelete.set(entryCheckpoint, 'entry')
      if (entryCheckpoint !== undefined) {
        if (!syntheticEntry && breakpointAddr !== undefined && supportsRunToEntry(session!)) {
          try {
            await awaitWithinDeadline(
              () => session!.runToEntry!(Math.max(1, deadline - Date.now())),
              deadline,
              budgetMs,
              'waiting for the program entry',
              signal
            )
          } finally {
            // runToEntry owns entry cleanup on both success and failure.
            toDelete.delete(entryCheckpoint)
          }
        } else {
          if (!syntheticEntry && breakpointAddr !== undefined) {
            await waitForEntryStop(session, entryCheckpoint, deadline, budgetMs, signal)
          }
          await awaitWithinDeadline(
            () => deleteOwnedCheckpoint(session!, 'entry', entryCheckpoint),
            deadline,
            budgetMs,
            'removing the entry checkpoint',
            signal
          )
          toDelete.delete(entryCheckpoint)
        }
      }
    }

    const createCheckpoint = async (
      options: CheckpointOptions,
      detail: string
    ): Promise<number> => {
      let pending: Promise<number> | undefined
      try {
        const id = await awaitWithinDeadline(
          () => {
            pending = createOwnedCheckpoint(session!, checkpointOwner, options, { rearmable: true })
            return pending
          },
          deadline,
          budgetMs,
          detail,
          signal
        )
        toDelete.set(id, checkpointOwner)
        return id
      } catch (error) {
        if (pending !== undefined) {
          void pending.then(
            async (lateId) => {
              try {
                await deleteOwnedCheckpoint(session!, checkpointOwner, lateId)
              } catch {
                // The stopped temporary session drops its checkpoints.
              }
            },
            () => undefined
          )
        }
        throw error
      }
    }

    const alignmentCheckpoint = await createCheckpoint(
      {
        start: 0x0000,
        end: 0xffff,
        operation: 0x04,
        stop: true,
        enabled: true,
        temporary: false
      },
      'arming the boundary alignment checkpoint'
    )
    await awaitWithinDeadline(
      () => session!.setCondition(alignmentCheckpoint, rasterCondition(boundaryLine)),
      deadline,
      budgetMs,
      'arming the boundary alignment condition',
      signal
    )
    let alignmentStop: StopInfo
    try {
      throwIfAborted(signal)
      const left = remainingBudget(deadline, budgetMs, 'aligning to the frame boundary')
      alignmentStop = await raceAbort(
        resumeAndWait(session!, left),
        signal,
        undefined,
        'frame_budget aligning to the frame boundary'
      )
    } catch (error) {
      if (isRunAbortedError(error)) throw error
      if (isStopTimeout(error)) {
        throw timeoutAbort(budgetMs, 'aligning to the frame boundary')
      }
      throw error
    }
    if (alignmentStop.registers !== undefined) lastRegisters = alignmentStop.registers
    if (alignmentStop.checkpoint !== alignmentCheckpoint) {
      throw new Error(
        `Active frame budget analysis saw an unexpected stop at checkpoint ${alignmentStop.checkpoint ?? 'none'} (PC ${formatAddress(alignmentStop.pc)}) before reaching raster line ${boundaryLine}; remove other breakpoints and watchpoints and retry.`
      )
    }
    await awaitWithinDeadline(
      () => deleteOwnedCheckpoint(session!, checkpointOwner, alignmentCheckpoint),
      deadline,
      budgetMs,
      'removing the boundary alignment checkpoint',
      signal
    )
    toDelete.delete(alignmentCheckpoint)

    const markerCheckpoints = new Map<number, ActiveMarkerRole[]>()
    for (const entry of markerPlan.checkpointSpecs) {
      const checkpoint = await createCheckpoint(
        {
          start: entry.spec.start,
          end: entry.spec.end,
          operation: entry.spec.operation,
          stop: true,
          enabled: true,
          temporary: false
        },
        'arming active marker checkpoints'
      )
      markerCheckpoints.set(checkpoint, entry.roles)
      if (entry.spec.condition !== undefined) {
        await awaitWithinDeadline(
          () => session!.setCondition(checkpoint, entry.spec.condition!),
          deadline,
          budgetMs,
          'arming active marker checkpoint conditions',
          signal
        )
      }
    }

    const frameCheckpoint = await createCheckpoint(
      {
        start: 0x0000,
        end: 0xffff,
        operation: 0x04,
        stop: true,
        enabled: true,
        temporary: false
      },
      'arming the frame checkpoint'
    )
    await awaitWithinDeadline(
      () => session!.setCondition(frameCheckpoint, rasterCondition(boundaryLine - 1)),
      deadline,
      budgetMs,
      'arming the frame condition',
      signal
    )

    let framePhase: 'before' | 'at' = 'before'
    let lastStopSignature: string | undefined
    const measuredStart = request.warmupFrames + 1
    const measuredEnd = request.warmupFrames + request.frames

    while (framesCrossed < totalWindows) {
      throwIfAborted(signal)
      const left = remainingBudget(deadline, budgetMs, `waiting for frame ${framesCrossed}`)
      let stop: StopInfo
      try {
        stop = await raceAbort(
          resumeAndWait(session!, left),
          signal,
          undefined,
          `frame_budget waiting for frame ${framesCrossed}`
        )
      } catch (error) {
        if (isRunAbortedError(error)) throw error
        if (isStopTimeout(error)) {
          throw timeoutAbort(budgetMs, `waiting for frame ${framesCrossed}`)
        }
        throw error
      }
      if (stop.registers !== undefined) lastRegisters = stop.registers
      const registersAtStop = stop.registers ?? {}
      const signature = [
        stop.checkpoint ?? 'none',
        stop.pc,
        registersAtStop.LIN ?? '',
        registersAtStop.CYC ?? '',
        framesCrossed
      ].join('|')
      if (signature === lastStopSignature) {
        throw new Error(
          `Active frame budget analysis saw a duplicate stop at PC ${formatAddress(stop.pc)} without any progress; retry the run.`
        )
      }
      lastStopSignature = signature

      if (stop.checkpoint === undefined) {
        throw new Error(
          `Active frame budget analysis saw an unexpected stop at PC ${formatAddress(stop.pc)} without a checkpoint; remove other breakpoints and watchpoints and retry.`
        )
      }
      const markerRoles = markerCheckpoints.get(stop.checkpoint)
      if (markerRoles !== undefined) {
        if (events.length + markerRoles.length > MAX_ACTIVE_MARKER_EVENTS) {
          throw new Error(
            `Active frame budget observed more than ${MAX_ACTIVE_MARKER_EVENTS} marker events, exceeding the ${MAX_ACTIVE_MARKER_EVENTS}-event limit; reduce frames or marker count.`
          )
        }
        const line = readRegister(registersAtStop, 'LIN')
        const cycle = readRegister(registersAtStop, 'CYC')
        const cycles = derivedCycles(profile, framesCrossed, boundaryLine, line, cycle)
        for (const role of markerRoles) {
          events.push({
            subsystem: role.subsystem,
            role: role.role,
            timestamp: { frame: framesCrossed, line, cycle, cycles }
          })
        }
        continue
      }
      if (stop.checkpoint === frameCheckpoint) {
        if (framePhase === 'before') {
          framePhase = 'at'
          await awaitWithinDeadline(
            () => session!.setCondition(frameCheckpoint, rasterCondition(boundaryLine)),
            deadline,
            budgetMs,
            `waiting for frame ${framesCrossed}`,
            signal
          )
          continue
        }
        const completedWindow = framesCrossed
        if (
          active.includeVicDmaEstimate &&
          completedWindow >= measuredStart &&
          completedWindow <= measuredEnd
        ) {
          if (typeof session!.readMemory !== 'function') {
            rawDmaSamples.set(completedWindow, {
              frame: completedWindow,
              failure:
                'This VICE session does not expose VIC register reads for the active DMA estimate.'
            })
          } else {
            try {
              const bytes = await awaitWithinDeadline(
                () => session!.readMemory!(0xd000, 0xd01d, true),
                deadline,
                budgetMs,
                'sampling VIC registers',
                signal
              )
              rawDmaSamples.set(completedWindow, {
                frame: completedWindow,
                registers: decodeVicDmaRegisters(bytes)
              })
            } catch (error) {
              if (isRunAbortedError(error)) throw error
              if (abortCause(signal) !== null) {
                throw new RunAbortedError(abortCause(signal) as AbortCause, 'frame_budget')
              }
              rawDmaSamples.set(completedWindow, {
                frame: completedWindow,
                failure: errorMessage(error)
              })
            }
          }
        }
        framePhase = 'before'
        framesCrossed += 1
        if (framesCrossed >= totalWindows) break
        await awaitWithinDeadline(
          () => session!.setCondition(frameCheckpoint, rasterCondition(boundaryLine - 1)),
          deadline,
          budgetMs,
          `waiting for frame ${framesCrossed}`,
          signal
        )
        continue
      }
      throw new Error(
        `Active frame budget analysis saw an unexpected stop at checkpoint ${stop.checkpoint} (PC ${formatAddress(stop.pc)}); remove other breakpoints and watchpoints and retry.`
      )
    }

    const finalRegisters = await awaitWithinDeadline(
      () => session!.registers(),
      deadline,
      budgetMs,
      'reading final registers',
      signal
    )
    const position = timingSnapshot(profile, framesCrossed, boundaryLine, finalRegisters)
    const analysis = analyzeActiveFrameBudget({
      windowCount: totalWindows,
      framesRequested: request.frames,
      warmupFrames: request.warmupFrames,
      frameCycles,
      boundaryLine,
      events: events.map((event) => ({
        subsystem: event.subsystem,
        role: event.role,
        timestamp: { ...event.timestamp }
      })),
      subsystems: active.subsystems.map((subsystem) => subsystem.name),
      subsystemBudgets: subsystemBudgetRecord(active.subsystems),
      budgets: budgetRecord(active.budgets),
      markerPolicy: request.markerPolicy
    })
    const dma = buildActiveDma(
      active.includeVicDmaEstimate,
      analysis.perFrame,
      analysis.intervals,
      rawDmaSamples,
      cyclesPerLine,
      linesPerFrame,
      boundaryLine,
      frameCycles
    )
    const warnings = [...analysis.warnings, ...dma.warnings]
    let worstTrace: FrameBudgetWorstTrace | undefined
    if (request.includeWorstTrace) {
      const worst = worstActiveFrame(analysis.perFrame)
      worstTrace = await captureWorstTrace(
        session!,
        request,
        deadline,
        { worstFrames: [] },
        warnings,
        { ...(worst !== undefined ? { worstFrame: worst } : {}), signal }
      )
    }
    result = assembleActiveResult({
      status: 'completed',
      request,
      profile,
      boundaryLine,
      frameCycles,
      analysis,
      markerPlan,
      markersFound: analysis.markersFound,
      perFrame: request.perFrame ? analysis.perFrame : undefined,
      dmaPerFrame: active.includeVicDmaEstimate ? dma.perFrameMap : undefined,
      vicDmaEstimate: active.includeVicDmaEstimate ? dma.estimate : undefined,
      warnings,
      ...(worstTrace !== undefined ? { worstTrace } : {}),
      position
    })
  } catch (error) {
    if (isRunAbortedError(error)) {
      abortFailure = error
    } else if (isStopTimeout(error)) {
      abortFailure = new RunAbortedError('timeout', 'frame_budget')
    } else if (abortCause(signal) !== null) {
      abortFailure = new RunAbortedError(abortCause(signal) as AbortCause, 'frame_budget')
    } else {
      failure = error
    }
  }

  if (session !== undefined) {
    if (ownsSession) {
      const lateEntryCheckpoint = session.checkpoint
      if (lateEntryCheckpoint !== undefined) toDelete.set(lateEntryCheckpoint, 'entry')
    }
    const cleanupDeadline = Date.now() + cleanupGraceMs
    if (!ownsSession && typeof session.pause === 'function') {
      const pauseLeft = Math.min(1_000, cleanupDeadline - Date.now())
      if (pauseLeft > 0) {
        try {
          await awaitWithinTimeout(pauseLeft, () => session!.pause!())
        } catch (error) {
          if (error instanceof CleanupTimeoutError) {
            if (cleanupFailure === undefined) {
              cleanupFailure = new Error(cleanupTimeoutMessage(budgetMs))
            }
          } else if (cleanupFailure === undefined) {
            cleanupFailure = new Error(
              sentence(
                `Active frame budget analysis could not halt the primary session during cleanup: ${errorMessage(error)}`
              ),
              { cause: error }
            )
          }
        }
      }
    }
    const checkpointDeadline = ownsSession
      ? cleanupDeadline - CLEANUP_STOP_RESERVE_MS
      : cleanupDeadline
    for (const [id, owner] of [...toDelete].reverse()) {
      const left = checkpointDeadline - Date.now()
      if (left <= 0) {
        if (cleanupFailure === undefined) {
          cleanupFailure = new Error(cleanupTimeoutMessage(budgetMs))
        }
        break
      }
      try {
        await awaitWithinTimeout(left, () => deleteOwnedCheckpoint(session!, owner, id))
      } catch (error) {
        if (error instanceof CleanupTimeoutError) {
          if (cleanupFailure === undefined) {
            cleanupFailure = new Error(cleanupTimeoutMessage(budgetMs))
          }
          break
        }
        if (cleanupFailure === undefined) {
          cleanupFailure = new Error(
            sentence(
              `Active frame budget analysis could not remove checkpoint ${id} during cleanup; stop the emulator and retry.`
            ),
            { cause: error }
          )
        }
      }
    }
    if (ownsSession) {
      const stopLeft = cleanupDeadline - Date.now()
      try {
        await awaitWithinTimeout(stopLeft > 0 ? stopLeft : 1, () => session!.stop())
      } catch (error) {
        if (cleanupFailure === undefined) {
          cleanupFailure =
            error instanceof CleanupTimeoutError
              ? new Error(cleanupTimeoutMessage(budgetMs))
              : new Error(
                  sentence(
                    `Active frame budget analysis could not stop the temporary emulator during cleanup: ${errorMessage(error)}`
                  ),
                  { cause: error }
                )
        }
      }
    }
  }

  if (failure !== undefined) {
    if (failure instanceof Error) throw failure
    throw new Error(sentence(errorMessage(failure)))
  }
  if (cleanupFailure !== undefined) throw cleanupFailure
  if (abortFailure !== undefined) {
    const status: FrameBudgetStatus = abortFailure.cause === 'timeout' ? 'timeout' : 'cancelled'
    const measuredStart = request.warmupFrames + 1
    const completedMeasuredFrames = Math.max(
      0,
      Math.min(request.frames, framesCrossed - measuredStart)
    )
    const analysis = analyzePartialActive({
      framesRequested: request.frames,
      warmupFrames: request.warmupFrames,
      completedMeasuredFrames,
      frameCycles,
      boundaryLine,
      events,
      subsystems: active.subsystems,
      budgets: active.budgets
    })
    const dma = buildActiveDma(
      active.includeVicDmaEstimate,
      analysis.perFrame,
      analysis.intervals,
      rawDmaSamples,
      cyclesPerLine,
      linesPerFrame,
      boundaryLine,
      frameCycles
    )
    const partialWarning = `Active frame budget ${status === 'timeout' ? 'timed out' : 'was cancelled'}; partial results cover ${analysis.framesMeasured} of ${request.frames} measured frame(s).${abortFailure !== undefined ? ` ${abortFailure.message}` : ''}`
    const warnings = [...analysis.warnings, ...dma.warnings, partialWarning]
    const position = timingSnapshot(
      profile,
      framesCrossed,
      boundaryLine,
      lastRegisters ?? { LIN: boundaryLine, CYC: 0 }
    )
    result = assembleActiveResult({
      status,
      request,
      profile,
      boundaryLine,
      frameCycles,
      analysis,
      markerPlan,
      markersFound: events.length,
      perFrame: request.perFrame ? analysis.perFrame : undefined,
      dmaPerFrame: active.includeVicDmaEstimate ? dma.perFrameMap : undefined,
      vicDmaEstimate: active.includeVicDmaEstimate ? dma.estimate : undefined,
      warnings,
      position
    })
  }
  if (result === undefined) {
    throw new Error('Active frame budget analysis did not produce a result; retry the run.')
  }
  if (
    request.target === 'primary' &&
    request.resume === true &&
    session !== undefined &&
    result.status === 'completed'
  ) {
    try {
      await awaitWithinTimeout(cleanupGraceMs, () => session!.run())
    } catch (error) {
      throw new Error(
        sentence(
          `Active frame budget analysis could not resume the primary session: ${errorMessage(error)}`
        ),
        { cause: error }
      )
    }
  } else if (
    request.target === 'primary' &&
    session !== undefined &&
    session.state === 'running' &&
    typeof session.pause === 'function'
  ) {
    await awaitWithinTimeout(1_000, () => session!.pause!()).catch(() => undefined)
  }
  return result
}

export async function runFrameBudget(
  request: FrameBudgetRequest & { mode: 'active' },
  deps: FrameBudgetDeps
): Promise<ActiveFrameBudgetResult>
export async function runFrameBudget(
  request: FrameBudgetRequest,
  deps: FrameBudgetDeps
): Promise<FrameBudgetResult>
export async function runFrameBudget(
  request: FrameBudgetRequest,
  deps: FrameBudgetDeps
): Promise<FrameBudgetResult | ActiveFrameBudgetResult> {
  if (request.mode === 'active') return runFrameBudgetActive(request, deps)
  return runFrameBudgetPeriod(request, deps)
}
