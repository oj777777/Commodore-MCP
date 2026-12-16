// SPDX-License-Identifier: GPL-3.0-or-later
import type { BuildIdentity, BuildResult, FrameBudgetMarker, MachineId } from '../../shared/types'
import { parseFrameBudgetMarker } from '../../shared/types'
import type { ArtifactStore } from './artifacts'
import { verifyBuildArtifact } from './buildStore'
import type { CheckpointOptions, ViceRegisterMap } from './client'
import { rasterCondition } from './conditions'
import type { TimingSnapshot } from './control'
import {
  frameBoundaryFor,
  machineProfile,
  type MachineProfile,
  type VideoStandard
} from './machineProfiles'
import { memoryWriteTickCondition } from './palNtscModes'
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

const FRAME_BUDGET_TIMEOUT_FLOOR_MS = 10_000
const FRAME_BUDGET_TIMEOUT_FACTOR = 2
const FRAME_BUDGET_TIMEOUT_MARGIN_MS = 10_000
const CLEANUP_STOP_RESERVE_MS = 1_000
const STOP_TIMEOUT_PATTERN = /VICE did not stop within \d+ ms\./

export type FrameBudgetPolicy = 'strict' | 'tolerant'
export type FrameBudgetBudgetModel = 'geometry' | 'explicit'
export type FrameBudgetTarget = 'primary' | 'isolated'
export type FrameBudgetMarkerSource = 'request' | 'project-config'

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
  setCheckpoint(options: CheckpointOptions): Promise<number>
  setCondition(checkpoint: number, expression: string): Promise<void>
  removeBreakpoint(checkpoint: number): Promise<void>
  waitForStop(timeoutMs?: number): Promise<StopInfo>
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
  marker: FrameBudgetMarker
  markerSource?: FrameBudgetMarkerSource
  markerPolicy: FrameBudgetPolicy
  budgetCycles?: number
  reservedCycles: number
  boundaryLine?: number
  perFrame: boolean
  includeWorstTrace: boolean
  resume: boolean
  serverVersion: string
  /** Test seam; production uses the derived wall budget. */
  timeoutMs?: number
}

export interface FrameBudgetDeps {
  createSession: () => FrameBudgetSession
  primary?: FrameBudgetSession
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
}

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

function timeoutMessage(budgetMs: number, detail: string): string {
  return `Frame budget analysis timed out after ${budgetMs} ms while ${detail}; reduce frames or simplify the program and retry.`
}

function cleanupTimeoutMessage(budgetMs: number): string {
  return `Frame budget analysis timed out during cleanup after ${budgetMs} ms; stop the emulator and retry.`
}

function remainingBudget(deadline: number, budgetMs: number, detail: string): number {
  const left = deadline - Date.now()
  if (left <= 0) throw new Error(timeoutMessage(budgetMs, detail))
  return left
}

async function awaitWithinDeadline<T>(
  operation: () => Promise<T>,
  deadline: number,
  budgetMs: number,
  detail: string
): Promise<T> {
  const left = remainingBudget(deadline, budgetMs, detail)
  const promise = operation()
  promise.catch(() => undefined)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(timeoutMessage(budgetMs, detail))),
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
  budgetMs: number
): Promise<void> {
  const timeoutError = (): Error =>
    new Error(timeoutMessage(budgetMs, 'waiting for the program entry'))
  const bounded = async <T>(promise: Promise<T>): Promise<T> => {
    const left = deadline - Date.now()
    if (left <= 0) throw timeoutError()
    promise.catch(() => undefined)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        promise,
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
  analysis: FrameBudgetAnalysisResult,
  warnings: string[]
): Promise<FrameBudgetWorstTrace> {
  const worstFrame = analysis.worstFrames[0]?.frame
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
    output = await awaitWithinTimeout(timeoutMs, () =>
      session.textCommand!('chis 50', timeoutMs, { discardUnsolicited: true })
    )
  } catch (error) {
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

/**
 * Run a frame-budget measurement against either the live primary session or a
 * short-lived isolated session. Every checkpoint is removed in finally; the
 * isolated child is always stopped; the primary child is left stopped unless
 * resume is true and the run succeeded.
 */
export async function runFrameBudget(
  request: FrameBudgetRequest,
  deps: FrameBudgetDeps
): Promise<FrameBudgetResult> {
  validateRequestOptions(request)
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
  let session: FrameBudgetSession | undefined
  const ownsSession = request.target === 'isolated'
  const toDelete = new Set<number>()
  let failure: unknown
  let cleanupFailure: Error | undefined
  let result: FrameBudgetResult | undefined
  let operationResult:
    (Omit<FrameBudgetResult, 'position'> & { position?: TimingSnapshot }) | undefined

  try {
    const runAddress = request.runAddress
    let breakpointAddr = request.breakpointAddr
    let syntheticEntry = false
    if (request.target === 'primary') {
      session = deps.primary
      await awaitWithinDeadline(
        () => (session?.pause !== undefined ? session.pause() : Promise.resolve()),
        deadline,
        budgetMs,
        'halting the primary session'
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
        'starting the temporary emulator'
      )
      const entryCheckpoint = session.checkpoint
      if (entryCheckpoint !== undefined) toDelete.add(entryCheckpoint)
      if (entryCheckpoint !== undefined && !syntheticEntry && breakpointAddr !== undefined) {
        await waitForEntryStop(session, entryCheckpoint, deadline, budgetMs)
      }
      if (entryCheckpoint !== undefined) {
        await awaitWithinDeadline(
          () => session!.removeBreakpoint(entryCheckpoint),
          deadline,
          budgetMs,
          'removing the entry checkpoint'
        )
        toDelete.delete(entryCheckpoint)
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
            pending = session!.setCheckpoint(options)
            return pending
          },
          deadline,
          budgetMs,
          detail
        )
        toDelete.add(id)
        return id
      } catch (error) {
        if (pending !== undefined) {
          void pending.then(
            async (lateId) => {
              try {
                await session?.removeBreakpoint(lateId)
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
      'arming the boundary alignment condition'
    )
    let alignmentStop: StopInfo
    try {
      const left = remainingBudget(deadline, budgetMs, 'aligning to the frame boundary')
      alignmentStop = await resumeAndWait(session!, left)
    } catch (error) {
      if (isStopTimeout(error)) {
        throw new Error(timeoutMessage(budgetMs, 'aligning to the frame boundary'), {
          cause: error
        })
      }
      throw error
    }
    if (alignmentStop.checkpoint !== alignmentCheckpoint) {
      throw new Error(
        `Frame budget analysis saw an unexpected stop at checkpoint ${alignmentStop.checkpoint ?? 'none'} (PC ${formatAddress(alignmentStop.pc)}) before reaching raster line ${boundaryLine}; remove other breakpoints and watchpoints and retry.`
      )
    }
    await awaitWithinDeadline(
      () => session!.removeBreakpoint(alignmentCheckpoint),
      deadline,
      budgetMs,
      'removing the boundary alignment checkpoint'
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
          'arming marker checkpoint conditions'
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
      'arming the frame condition'
    )

    let framePhase: 'before' | 'at' = 'before'
    let framesCrossed = 0
    const events: FrameBudgetMarkerEvent[] = []
    let lastStopSignature: string | undefined

    while (framesCrossed < totalWindows) {
      const left = remainingBudget(deadline, budgetMs, `waiting for frame ${framesCrossed}`)
      let stop: StopInfo
      try {
        stop = await resumeAndWait(session!, left)
      } catch (error) {
        if (isStopTimeout(error)) {
          throw new Error(timeoutMessage(budgetMs, `waiting for frame ${framesCrossed}`), {
            cause: error
          })
        }
        throw error
      }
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
            `waiting for frame ${framesCrossed}`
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
          `waiting for frame ${framesCrossed}`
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
      'reading final registers'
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
      worstTrace = await captureWorstTrace(session!, request, deadline, analysis, warnings)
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
    failure = error
  }

  if (session !== undefined) {
    if (ownsSession) {
      const lateEntryCheckpoint = session.checkpoint
      if (lateEntryCheckpoint !== undefined) toDelete.add(lateEntryCheckpoint)
    }
    const cleanupDeadline = Date.now() + FRAME_BUDGET_CLEANUP_GRACE_MS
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
    for (const id of [...toDelete].reverse()) {
      const left = checkpointDeadline - Date.now()
      if (left <= 0) {
        if (cleanupFailure === undefined) {
          cleanupFailure = new Error(cleanupTimeoutMessage(budgetMs))
        }
        break
      }
      try {
        await awaitWithinTimeout(left, () => session!.removeBreakpoint(id))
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
  if (result === undefined) {
    throw new Error('Frame budget analysis did not produce a result; retry the run.')
  }
  if (request.target === 'primary' && request.resume === true && session !== undefined) {
    try {
      await awaitWithinTimeout(FRAME_BUDGET_CLEANUP_GRACE_MS, () => session!.run())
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
