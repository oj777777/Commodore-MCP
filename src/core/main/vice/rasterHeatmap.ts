// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { PNG } from 'pngjs'
import type { BuildIdentity, BuildResult, MachineId } from '../../shared/types'
import type { ArtifactStore } from './artifacts'
import { readBuildManifest, verifyBuildArtifact } from './buildStore'
import {
  RunAbortedError,
  abortCause,
  createWallDeadline,
  isRunAbortedError,
  raceAbort,
  throwIfAborted,
  type WallDeadline
} from './cancellation'
import type { CheckpointOptions, ViceRegisterMap } from './client'
import { rasterCondition } from './conditions'
import {
  createOwnedCheckpoint,
  deleteOwnedCheckpoint,
  supportsRunToEntry,
  type InternalCheckpointOwner
} from './checkpoints'
import {
  MAX_INSTRUCTION_SPAN_CYCLES,
  attributeChisSamples,
  drainChisRows,
  type ChisSample
} from './chisSampler'
import { defaultDisplayGeometry, resolveCrop } from './display'
import { machineProfile, type VideoStandard } from './machineProfiles'
import type { StopInfo, ViceSessionStartOptions } from './session'
import { prepareSnapshot, restorePreparedSnapshotDetailed, type PreparedSnapshot } from './snapshot'
import { SymbolIndex } from './symbols'
import type { TextMonitorClient } from './textMonitor'
import type { TraceInstruction } from './trace'

export const MIN_RASTER_HEATMAP_FRAMES = 1
export const MAX_RASTER_HEATMAP_FRAMES = 60
export const DEFAULT_RASTER_HEATMAP_FRAMES = 4
export const MIN_RASTER_HEATMAP_STEP_LINES = 1
export const MAX_RASTER_HEATMAP_STEP_LINES = 32
export const DEFAULT_RASTER_HEATMAP_STEP_LINES = 8
export const MIN_RASTER_HEATMAP_TOP = 1
export const MAX_RASTER_HEATMAP_TOP = 50
export const DEFAULT_RASTER_HEATMAP_TOP = 5
export const RASTER_HEATMAP_CLEANUP_GRACE_MS = 10_000
export const MIN_RASTER_HEATMAP_WARMUP_FRAMES = 0
export const MAX_RASTER_HEATMAP_WARMUP_FRAMES = 120
export const DEFAULT_RASTER_HEATMAP_WARMUP_FRAMES = 0
export const MIN_RASTER_HEATMAP_TIMEOUT_MS = 1_000
export const MAX_RASTER_HEATMAP_TIMEOUT_MS = 300_000
export const DEFAULT_RASTER_HEATMAP_TIMEOUT_MS = 120_000
export const RASTER_HEATMAP_CYCLE_ACCURATE_REASON = 'sampled-instruction-start-not-cycle-exact'
export const MAX_RASTER_HEATMAP_CHIS_ROWS = 4096
export const MAX_INLINE_HEATMAP_IMAGE_BYTES = 1024 * 1024
export const RASTER_HEATMAP_OVERHEAD_STOP_THRESHOLD = 5000

const RASTER_HEATMAP_TIMEOUT_FLOOR_MS = 10_000
const RASTER_HEATMAP_TIMEOUT_MARGIN_MS = 10_000
const RASTER_HEATMAP_PER_STOP_MS = 4
const CLEANUP_STOP_RESERVE_MS = 1_000
const STOP_TIMEOUT_PATTERN = /VICE did not stop within \d+ ms\./
const TEXT_MONITOR_ERROR_PATTERN = /^\s*ERROR --/i
const BADLINE_LINE_START = 0x30
const BADLINE_LINE_END = 0xf7
const CHIS_MAX_COMMAND_TIMEOUT_MS = 5_000

const PNG_MARGIN = 16
const PNG_HEADER_HEIGHT = 44
const PNG_CELL_HEIGHT = 8
const PNG_CELL_MIN_WIDTH = 2
const PNG_CELL_MAX_WIDTH = 16
const PNG_PLOT_TARGET_WIDTH = 624
const PNG_FOOTER_HEIGHT = 48
const PNG_BACKGROUND: readonly [number, number, number] = [18, 20, 28]
const PNG_BORDER: readonly [number, number, number] = [52, 56, 68]
const PNG_TEXT: readonly [number, number, number] = [230, 232, 240]

export type RasterHeatmapMethod = 'chis' | 'pc'
export type RasterHeatmapSample = 'chis' | 'pc' | 'auto'
export type RasterHeatmapTarget = 'primary' | 'isolated'
export type RasterHeatmapStatus = 'completed' | 'timeout' | 'cancelled'
export type RasterHeatmapSource = 'last_build' | 'build_id'

export const UNSUPPORTED_RASTER_HEATMAP_MACHINE_MESSAGE =
  'Raster heatmap is only supported on C64 and C128 because other machines do not have VIC-II PAL/NTSC raster geometry.'

export interface RasterHeatmapLineRange {
  start: number
  end: number
}

export interface RasterHeatmapLineBucket {
  line: number
  width: number
  endLine: number
}

export interface RasterHeatmapSymbol {
  symbol: string
  address: number
  offset?: number
  cyclesMeasured: number
  samples: number
  percent: number
}

export interface RasterHeatmapLineRow {
  line: number
  cyclesMeasured: number
  samples: number
  utilizationPercent: number
  topSymbols: RasterHeatmapSymbol[]
  badline: boolean
  spriteDmaEstimate: number
}

export interface RasterHeatmapPeak {
  line: number
  cyclesMeasured: number
  samples: number
  utilizationPercent: number
}

export interface RasterHeatmapRoutine {
  symbol: string | null
  address: number
  addressHex: string
  endAddress: number
  endAddressHex: string
  samples: number
  selfCycles: number | null
  selfPercent: number | null
  inclusiveCycles: null
  inclusivePercent: null
}

export interface RasterHeatmapMeasurement {
  method: RasterHeatmapMethod
  timebase: 'vic-raster-geometry'
  granularity: 'instruction-boundary' | 'stop-pc'
  instructionStartTimestamps: boolean
  maxInstructionSpanCycles: number
  attribution: 'instruction-sampling' | 'stop-pc'
  rangeLimitedSymbols: true
  spanningCyclesCarried: number
}

export interface RasterHeatmapCoverage {
  expectedIntervals: number
  measuredIntervals: number
  historyIntervals?: number
  historyCoveredIntervals?: number
  historyRatio?: number
  stopRatio: number
  ratio: number
  complete: boolean
  cycleAccurate: boolean
}

export interface RasterHeatmapVicDmaModel {
  estimate: true
  badlineRange: { start: number; end: number }
  spriteDmaFormula: string
}

export interface RasterHeatmapResult {
  build: BuildIdentity
  serverVersion: string
  target: RasterHeatmapTarget
  method: RasterHeatmapMethod
  requestedSample: RasterHeatmapSample
  resolutionLines: number
  frames: number
  lineRange: RasterHeatmapLineRange
  lines: RasterHeatmapLineRow[]
  peak: RasterHeatmapPeak
  averageUtilizationPercent: number
  samplesPerLine: number
  coverage: RasterHeatmapCoverage
  cycleAccurate: boolean
  cycleAccurateReason: string
  warnings: string[]
  vicDma: RasterHeatmapVicDmaModel
  status: RasterHeatmapStatus
  ok: boolean
  warmupFrames: number
  samplesRequested: number
  samplesCollected: number
  attributedCycles: number
  unattributedGapCycles: number
  spanningCyclesCarried: number
  coveragePercent: number | null
  measurement: RasterHeatmapMeasurement
  routines: RasterHeatmapRoutine[]
  /** Internal rendered PNG; stripped from the JSON tool result. */
  png?: Buffer
  renderInfo?: { width: number; height: number; sha256: string }
}

export interface RasterHeatmapRequestOptionsInput {
  frames: number
  stepLines: number
  lineRange?: RasterHeatmapLineRange
  sample: RasterHeatmapSample
  includeImage: boolean
  includeReport: boolean
  top: number
  target: RasterHeatmapTarget
  resume: boolean
  warmupFrames?: number
  source?: RasterHeatmapSource
  buildId?: string
  snapshot?: string
  timeoutMs?: number
}

export interface NormalizedRasterHeatmapOptions {
  frames: number
  stepLines: number
  lineRange?: RasterHeatmapLineRange
  sample: RasterHeatmapSample
  includeImage: boolean
  includeReport: boolean
  top: number
  target: RasterHeatmapTarget
  resume: boolean
  warmupFrames: number
  source?: RasterHeatmapSource
  buildId?: string
  snapshot?: string
  timeoutMs: number
}

export interface RasterHeatmapRequest extends RasterHeatmapRequestOptionsInput {
  target: RasterHeatmapTarget
  build: BuildIdentity
  machine: MachineId
  videoStandard: VideoStandard
  labels: Record<string, number>
  prgPath?: string
  buildStore?: ArtifactStore
  model?: string
  runAddress?: number
  frames: number
  stepLines: number
  lineRange?: RasterHeatmapLineRange
  sample: RasterHeatmapSample
  includeImage: boolean
  includeReport: boolean
  top: number
  resume: boolean
  serverVersion: string
  warmupFrames?: number
  source?: RasterHeatmapSource
  buildId?: string
  snapshot?: string
  /** Test seam; production defaults to the contract wall budget. */
  timeoutMs?: number
  preparedSnapshot?: PreparedSnapshot
  snapshotRef?: string
  snapshotModel?: string
  snapshotSidModel?: '6581' | '8580' | '8580-digiboost'
}

export interface RasterHeatmapFrameAdvance {
  completed: boolean
  framesAdvanced: number
  breakpoint?: { checkpoint: number; pc: number }
}

export interface RasterHeatmapControl {
  frameAdvance(options: {
    count: number
    align: boolean
    resume: boolean
    timeoutMs?: number
    signal?: AbortSignal
  }): Promise<RasterHeatmapFrameAdvance>
  runToEntry?(timeoutMs?: number): Promise<{ pc: number; registers: ViceRegisterMap }>
  resetAfterSnapshotRestore?(): Promise<{ resetEpochFailed: boolean }>
}

export interface RasterHeatmapSession {
  readonly checkpoint?: number
  readonly state?: string
  readonly textAvailable?: boolean
  start(options: ViceSessionStartOptions): Promise<void>
  stop(): Promise<void>
  pause?(): Promise<void>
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
  run(): Promise<void>
  textCommand?(
    command: string,
    timeoutMs?: number,
    options?: { discardUnsolicited?: boolean }
  ): Promise<string>
}

export interface RasterHeatmapDeps {
  createSession: () => RasterHeatmapSession
  primary?: RasterHeatmapSession
  primaryControl?: RasterHeatmapControl
  createControl?: (
    session: RasterHeatmapSession,
    artifacts: ArtifactStore,
    machine: MachineId,
    videoStandard: VideoStandard
  ) => RasterHeatmapControl
  signal?: AbortSignal
  now?: () => number
  cleanupGraceMs?: number
  restoreSnapshot?: (
    session: RasterHeatmapSession,
    control: RasterHeatmapControl | undefined,
    prepared: PreparedSnapshot
  ) => Promise<{ warnings: string[]; resetEpochFailed: boolean }>
  /**
   * Runs after sampling and session cleanup but before an optional primary
   * resume, so report/write failures leave the primary CPU stopped.
   */
  finalizeResult?: (result: RasterHeatmapResult) => Promise<void>
}

export interface RasterHeatmapResolveContext {
  store: ArtifactStore
  primary: { live: boolean; runningBuild?: BuildIdentity }
  lastBuild?: BuildResult
  videoStandard: VideoStandard
  model?: string
  source?: RasterHeatmapSource
  buildId?: string
  snapshot?: string
}

export interface ResolvedRasterHeatmapTarget {
  target: RasterHeatmapTarget
  identity: BuildIdentity
  prgPath: string
  labels: Record<string, number>
  machine: MachineId
  videoStandard: VideoStandard
  model?: string
  runAddress?: number
  warnings: string[]
  preparedSnapshot?: PreparedSnapshot
  snapshotRef?: string
  snapshotSidModel?: '6581' | '8580' | '8580-digiboost'
}

export interface VicDmaRegisters {
  den: boolean
  rsel: boolean
  yscroll: number
  rasterLine: number
  spriteEnable: number
  spriteExpandY: number
  spriteExpandX: number
  spriteY: number[]
}

export interface RasterHeatmapStopSnapshot {
  line: number
  cycle: number
  pc: number
  clock: number
}

export interface RasterHeatmapIntervalSample {
  frame: number
  bucketIndex: number
  start: RasterHeatmapStopSnapshot
  end: RasterHeatmapStopSnapshot
  deltaClock: number
  targetLine: number
  matchedStop: boolean
  vicRegisters?: VicDmaRegisters
  instructions?: TraceInstruction[]
  historyRequested?: number
  historyCovered?: boolean
  historyError?: string
}

export interface RasterHeatmapAggregateInput {
  frames: number
  lineRange: RasterHeatmapLineRange
  stepLines: number
  resolutionLines: number
  buckets: RasterHeatmapLineBucket[]
  cyclesPerLine: number
  linesPerFrame: number
  labels: Record<string, number>
  top: number
  method: RasterHeatmapMethod
  intervals: RasterHeatmapIntervalSample[]
  matchedStops: number
  missedStops: number
  duplicateStops: number
  warnings?: string[]
  payloadStart?: number
  payloadEnd?: number
  chisSamples?: readonly ChisSample[]
}

export interface RasterHeatmapAggregateResult {
  lines: RasterHeatmapLineRow[]
  peak: RasterHeatmapPeak
  averageUtilizationPercent: number
  samplesPerLine: number
  coverage: RasterHeatmapCoverage
  cycleAccurate: boolean
  frameUtilizations: number[][]
  warnings: string[]
  routines: RasterHeatmapRoutine[]
  attributedCycles: number
  unattributedGapCycles: number
  spanningCyclesCarried: number
  coveragePercent: number | null
  excludedSamples: number
}

export interface RasterHeatmapRenderInput {
  method: RasterHeatmapMethod
  frames: number
  lineRange: RasterHeatmapLineRange
  resolutionLines: number
  lines: RasterHeatmapLineRow[]
  frameUtilizations: number[][]
}

export interface RasterHeatmapPng {
  png: Buffer
  width: number
  height: number
  sha256: string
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
  if (trimmed === '') return 'The raster heatmap analysis failed.'
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`
}

function round6(value: number): number {
  return Math.round((value + Number.EPSILON) * 1_000_000) / 1_000_000
}

function formatAddress(address: number): string {
  return `$${address.toString(16).padStart(4, '0')}`
}

function isStopTimeout(error: unknown): error is Error {
  return error instanceof Error && STOP_TIMEOUT_PATTERN.test(error.message)
}

function compareSymbols(left: string, right: string): number {
  if (left === right) return 0
  return left < right ? -1 : 1
}

export function isRasterHeatmapMachine(machine: MachineId): boolean {
  return machine === 'c64' || machine === 'c128'
}

/** Validate an inclusive raster range and partition it into sampling buckets. */
export function planRasterHeatmapBuckets(
  lineRange: RasterHeatmapLineRange,
  stepLines: number,
  linesPerFrame: number
): { resolutionLines: number; buckets: RasterHeatmapLineBucket[] } {
  if (
    !Number.isInteger(stepLines) ||
    stepLines < MIN_RASTER_HEATMAP_STEP_LINES ||
    stepLines > MAX_RASTER_HEATMAP_STEP_LINES
  ) {
    throw new Error(
      `Raster heatmap stepLines must be an integer between ${MIN_RASTER_HEATMAP_STEP_LINES} and ${MAX_RASTER_HEATMAP_STEP_LINES}.`
    )
  }
  const { start, end } = lineRange
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    end < start ||
    end >= linesPerFrame
  ) {
    throw new Error(
      `Raster heatmap lineRange must be integers with 0 <= start <= end <= ${linesPerFrame - 1} for this video standard.`
    )
  }
  const buckets: RasterHeatmapLineBucket[] = []
  for (let line = start; line <= end; line += stepLines) {
    const endLine = Math.min(end, line + stepLines - 1)
    buckets.push({ line, width: endLine - line + 1, endLine })
  }
  return { resolutionLines: Math.min(stepLines, end - start + 1), buckets }
}

/** Decode the VIC-II register slice $d000-$d01d without reading collisions. */
export function decodeVicDmaRegisters(registers: readonly number[]): VicDmaRegisters {
  const byte = (offset: number): number => registers[offset] ?? 0
  const d011 = byte(0x11)
  const spriteY: number[] = []
  for (let sprite = 0; sprite < 8; sprite += 1) {
    spriteY.push(byte(0x01 + sprite * 2))
  }
  return {
    den: (d011 & 0x10) !== 0,
    rsel: (d011 & 0x08) !== 0,
    yscroll: d011 & 0x07,
    rasterLine: byte(0x12),
    spriteEnable: byte(0x15),
    spriteExpandY: byte(0x17),
    spriteExpandX: byte(0x1d),
    spriteY
  }
}

/** VIC-II badline eligibility within the standard $30-$f7 display window. */
export function isBadlineEligible(
  registers: VicDmaRegisters,
  line: number,
  linesPerFrame: number
): boolean {
  return (
    Number.isInteger(line) &&
    line >= 0 &&
    line < linesPerFrame &&
    registers.den &&
    line >= BADLINE_LINE_START &&
    line <= BADLINE_LINE_END &&
    (line & 7) === registers.yscroll
  )
}

/**
 * Estimate VIC-II sprite DMA cycles stolen on one raster line. The sampled
 * Y-expand bit doubles a sprite's 21-line display window to 42 lines; X-expand
 * is sampled for context but does not change VICE 3.9's fetch cycle count.
 * The formula (2 cycles per active sprite plus 2 cycles when any sprite is
 * active) is an estimate from standard VIC-II behavior and the task spike.
 */
export function spriteDmaCyclesPerLine(
  registers: VicDmaRegisters,
  line: number,
  linesPerFrame: number
): number {
  if (!Number.isInteger(line) || line < 0 || line >= linesPerFrame) return 0
  let active = 0
  for (let sprite = 0; sprite < 8; sprite += 1) {
    if ((registers.spriteEnable & (1 << sprite)) === 0) continue
    const y = registers.spriteY[sprite] ?? 0
    const height = (registers.spriteExpandY & (1 << sprite)) !== 0 ? 42 : 21
    if (line >= y && line < y + height) active += 1
  }
  return active > 0 ? 2 * active + 2 : 0
}

export function computeVicDmaForBucket(
  registers: VicDmaRegisters,
  line: number,
  width: number,
  linesPerFrame: number
): { badline: boolean; spriteDmaEstimate: number } {
  let badline = false
  let spriteDmaEstimate = 0
  for (let offset = 0; offset < width; offset += 1) {
    const current = line + offset
    if (current < 0 || current >= linesPerFrame) continue
    if (isBadlineEligible(registers, current, linesPerFrame)) badline = true
    spriteDmaEstimate += spriteDmaCyclesPerLine(registers, current, linesPerFrame)
  }
  return { badline, spriteDmaEstimate }
}

const HEATMAP_COLOR_STOPS: ReadonlyArray<{
  percent: number
  rgb: readonly [number, number, number]
}> = [
  { percent: 0, rgb: [8, 12, 24] },
  { percent: 25, rgb: [24, 60, 140] },
  { percent: 50, rgb: [16, 150, 140] },
  { percent: 75, rgb: [230, 196, 36] },
  { percent: 100, rgb: [232, 52, 40] }
]

/** Deterministic dark-blue -> teal -> yellow -> red utilization color scale. */
export function heatmapColorForUtilization(percent: number): [number, number, number] {
  const clamped = Math.max(0, Math.min(100, Number.isFinite(percent) ? percent : 0))
  if (clamped <= 0)
    return [...(HEATMAP_COLOR_STOPS[0]?.rgb ?? [8, 12, 24])] as [number, number, number]
  for (let index = 1; index < HEATMAP_COLOR_STOPS.length; index += 1) {
    const previous = HEATMAP_COLOR_STOPS[index - 1]
    const next = HEATMAP_COLOR_STOPS[index]
    if (!previous || !next) continue
    if (clamped <= next.percent) {
      const span = next.percent - previous.percent
      const factor = span === 0 ? 0 : (clamped - previous.percent) / span
      return [
        Math.round(previous.rgb[0] + (next.rgb[0] - previous.rgb[0]) * factor),
        Math.round(previous.rgb[1] + (next.rgb[1] - previous.rgb[1]) * factor),
        Math.round(previous.rgb[2] + (next.rgb[2] - previous.rgb[2]) * factor)
      ]
    }
  }
  return [...(HEATMAP_COLOR_STOPS[HEATMAP_COLOR_STOPS.length - 1]?.rgb ?? [232, 52, 40])] as [
    number,
    number,
    number
  ]
}

function pngCellWidth(bucketCount: number): number {
  if (!Number.isInteger(bucketCount) || bucketCount < 1) {
    throw new Error('Raster heatmap PNG bucket count must be a positive integer.')
  }
  return Math.max(
    PNG_CELL_MIN_WIDTH,
    Math.min(PNG_CELL_MAX_WIDTH, Math.floor(PNG_PLOT_TARGET_WIDTH / bucketCount))
  )
}

export function rasterHeatmapPngDimensions(
  bucketCount: number,
  frames: number
): { width: number; height: number } {
  if (!Number.isInteger(frames) || frames < 1) {
    throw new Error('Raster heatmap PNG frame count must be a positive integer.')
  }
  const cellWidth = pngCellWidth(bucketCount)
  const plotWidth = bucketCount * cellWidth
  return {
    width: Math.max(240, PNG_MARGIN * 2 + plotWidth),
    height: PNG_HEADER_HEIGHT + frames * PNG_CELL_HEIGHT + PNG_FOOTER_HEIGHT
  }
}

const FONT_GLYPHS: Record<string, readonly string[]> = {
  ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000'],
  '0': ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
  '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  '2': ['01110', '10001', '00001', '00010', '00100', '01000', '11111'],
  '3': ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  '4': ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  '5': ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  '6': ['00110', '01000', '10000', '11110', '10001', '10001', '01110'],
  '7': ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  '8': ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  '9': ['01110', '10001', '10001', '01111', '00001', '00010', '01100'],
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  B: ['11110', '10001', '10001', '11110', '10001', '10001', '11110'],
  C: ['01110', '10001', '10000', '10000', '10000', '10001', '01110'],
  D: ['11110', '10001', '10001', '10001', '10001', '10001', '11110'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  F: ['11111', '10000', '10000', '11110', '10000', '10000', '10000'],
  G: ['01110', '10001', '10000', '10111', '10001', '10001', '01110'],
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  I: ['01110', '00100', '00100', '00100', '00100', '00100', '01110'],
  J: ['00111', '00010', '00010', '00010', '00010', '10010', '01100'],
  K: ['10001', '10010', '10100', '11000', '10100', '10010', '10001'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  M: ['10001', '11011', '10101', '10101', '10001', '10001', '10001'],
  N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  P: ['11110', '10001', '10001', '11110', '10000', '10000', '10000'],
  Q: ['01110', '10001', '10001', '10001', '10101', '10010', '01101'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  U: ['10001', '10001', '10001', '10001', '10001', '10001', '01110'],
  V: ['10001', '10001', '10001', '10001', '10001', '01010', '00100'],
  W: ['10001', '10001', '10001', '10101', '10101', '10101', '01010'],
  X: ['10001', '10001', '01010', '00100', '01010', '10001', '10001'],
  Y: ['10001', '10001', '01010', '00100', '00100', '00100', '00100'],
  Z: ['11111', '00001', '00010', '00100', '01000', '10000', '11111'],
  '-': ['00000', '00000', '00000', '11111', '00000', '00000', '00000'],
  '.': ['00000', '00000', '00000', '00000', '00000', '00110', '00110'],
  '%': ['11001', '11010', '00100', '00100', '01000', '01011', '10011'],
  ':': ['00000', '00110', '00110', '00000', '00110', '00110', '00000'],
  '/': ['00001', '00010', '00010', '00100', '01000', '01000', '10000'],
  _: ['00000', '00000', '00000', '00000', '00000', '00000', '11111'],
  '?': ['01110', '10001', '00001', '00010', '00100', '00000', '00100']
}

function drawText(
  png: PNG,
  text: string,
  x: number,
  y: number,
  color: readonly [number, number, number] = PNG_TEXT
): void {
  let cursor = x
  for (const character of text.toUpperCase()) {
    const glyph = FONT_GLYPHS[character] ?? FONT_GLYPHS['?'] ?? []
    for (let row = 0; row < 7; row += 1) {
      const bits = glyph[row] ?? ''
      for (let column = 0; column < 5; column += 1) {
        if (bits[column] !== '1') continue
        const px = cursor + column
        const py = y + row
        if (px < 0 || px >= png.width || py < 0 || py >= png.height) continue
        const offset = (py * png.width + px) * 4
        png.data[offset] = color[0]
        png.data[offset + 1] = color[1]
        png.data[offset + 2] = color[2]
        png.data[offset + 3] = 0xff
      }
    }
    cursor += 6
  }
}

function drawRect(
  png: PNG,
  x: number,
  y: number,
  width: number,
  height: number,
  color: readonly [number, number, number]
): void {
  for (let py = y; py < y + height; py += 1) {
    if (py < 0 || py >= png.height) continue
    for (let px = x; px < x + width; px += 1) {
      if (px < 0 || px >= png.width) continue
      const offset = (py * png.width + px) * 4
      png.data[offset] = color[0]
      png.data[offset + 1] = color[1]
      png.data[offset + 2] = color[2]
      png.data[offset + 3] = 0xff
    }
  }
}

/**
 * Render a heat map PNG with a deterministic layout and encoding: x is raster
 * line buckets, y is sampled frames, and colors use the fixed utilization
 * scale. A fixed 5x7 bitmap font draws labels and a legend without OS fonts or
 * timestamps.
 */
export function renderRasterHeatmapPng(input: RasterHeatmapRenderInput): RasterHeatmapPng {
  const bucketCount = input.lines.length
  const dimensions = rasterHeatmapPngDimensions(bucketCount, input.frames)
  const cellWidth = pngCellWidth(bucketCount)
  const png = new PNG({ width: dimensions.width, height: dimensions.height })
  drawRect(png, 0, 0, dimensions.width, dimensions.height, PNG_BACKGROUND)

  const plotLeft = PNG_MARGIN
  const plotTop = PNG_HEADER_HEIGHT
  const plotWidth = bucketCount * cellWidth
  const plotHeight = input.frames * PNG_CELL_HEIGHT
  drawRect(png, plotLeft - 1, plotTop - 1, plotWidth + 2, plotHeight + 2, PNG_BORDER)

  for (let frame = 0; frame < input.frames; frame += 1) {
    for (let bucket = 0; bucket < bucketCount; bucket += 1) {
      const utilization = input.frameUtilizations[frame]?.[bucket] ?? 0
      const color = heatmapColorForUtilization(utilization)
      drawRect(
        png,
        plotLeft + bucket * cellWidth,
        plotTop + frame * PNG_CELL_HEIGHT,
        cellWidth,
        PNG_CELL_HEIGHT,
        color
      )
    }
  }

  drawText(png, 'RASTER HEATMAP', PNG_MARGIN, 6)
  drawText(
    png,
    `METHOD ${input.method.toUpperCase()} RES ${input.resolutionLines}L FRAMES ${input.frames}`,
    PNG_MARGIN,
    18
  )
  drawText(
    png,
    `LINES ${input.lineRange.start}-${input.lineRange.end} BUCKETS ${bucketCount}`,
    PNG_MARGIN,
    30
  )

  const legendLeft = PNG_MARGIN
  const legendTop = plotTop + plotHeight + 8
  const legendWidth = 200
  drawRect(png, legendLeft - 1, legendTop - 1, legendWidth + 2, 10, PNG_BORDER)
  for (let offset = 0; offset < legendWidth; offset += 1) {
    const percent = (offset / (legendWidth - 1)) * 100
    const color = heatmapColorForUtilization(percent)
    drawRect(png, legendLeft + offset, legendTop, 1, 8, color)
  }
  drawText(png, '0%', legendLeft, legendTop + 12)
  drawText(png, '50%', legendLeft + 100 - 8, legendTop + 12)
  drawText(png, '100%', legendLeft + legendWidth - 23, legendTop + 12)

  const bytes = PNG.sync.write(png)
  return {
    png: bytes,
    width: dimensions.width,
    height: dimensions.height,
    sha256: createHash('sha256').update(bytes).digest('hex')
  }
}

interface BucketSymbolAccumulator {
  symbol: string
  address: number
  offset?: number
  samples: number
  cyclesMeasured: number
}

interface BucketAccumulator {
  bucket: RasterHeatmapLineBucket
  samples: number
  cyclesMeasured: number
  badline: boolean
  spriteDmaSum: number
  dmaSamples: number
  symbols: Map<string, BucketSymbolAccumulator>
}

interface RoutineAccumulator {
  key: string
  symbol: string | null
  address: number
  endAddress: number
  samples: number
  selfCycles: number
}

interface IntervalRef {
  interval: RasterHeatmapIntervalSample
  index: number
}

function hexAddress(address: number): string {
  return `$${address.toString(16).padStart(4, '0')}`
}

function filteredLabels(
  labels: Record<string, number>,
  payloadStart: number,
  payloadEnd: number
): Record<string, number> {
  const result: Record<string, number> = {}
  for (const [name, address] of Object.entries(labels)) {
    if (Number.isInteger(address) && address >= payloadStart && address <= payloadEnd) {
      result[name] = address
    }
  }
  return result
}

function resolveSymbolEntry(
  symbols: SymbolIndex,
  pc: number,
  payloadStart: number,
  payloadEnd: number
): { key: string; symbol: string; address: number; offset?: number } | undefined {
  if (!Number.isInteger(pc) || pc < payloadStart || pc > payloadEnd) return undefined
  const match = symbols.nearest(pc)
  if (match && match.address >= payloadStart && match.address <= payloadEnd) {
    return {
      key: `label:${match.address}:${match.name}:${pc}`,
      symbol: match.name,
      address: match.address,
      offset: pc - match.address
    }
  }
  return {
    key: `address:${pc}`,
    symbol: formatAddress(pc),
    address: pc
  }
}

function addSymbolCycles(
  bucket: BucketAccumulator,
  entry: ReturnType<typeof resolveSymbolEntry>,
  cycles: number,
  samples: number
): void {
  if (!entry) return
  const existing = bucket.symbols.get(entry.key)
  if (existing) {
    existing.cyclesMeasured += cycles
    existing.samples += samples
    return
  }
  bucket.symbols.set(entry.key, {
    symbol: entry.symbol,
    address: entry.address,
    ...(entry.offset !== undefined ? { offset: entry.offset } : {}),
    samples,
    cyclesMeasured: cycles
  })
}

function addRoutineCycles(
  routines: Map<string, RoutineAccumulator>,
  symbols: SymbolIndex,
  pc: number,
  payloadStart: number,
  payloadEnd: number,
  cycles: number,
  samples: number
): void {
  const match = symbols.nearest(pc)
  let routine: RoutineAccumulator
  if (match && match.address >= payloadStart && match.address <= payloadEnd) {
    const key = `r:${match.address}`
    const existing = routines.get(key)
    if (existing) {
      existing.samples += samples
      existing.selfCycles += cycles
      return
    }
    const next = symbols
      .all()
      .find((entry) => entry.address > match.address && entry.address <= payloadEnd)
    const endAddress = next !== undefined ? Math.min(payloadEnd, next.address - 1) : payloadEnd
    routine = {
      key,
      symbol: match.name,
      address: match.address,
      endAddress: Math.max(match.address, endAddress),
      samples: 0,
      selfCycles: 0
    }
  } else {
    const key = `u:${pc}`
    const existing = routines.get(key)
    if (existing) {
      existing.samples += samples
      existing.selfCycles += cycles
      return
    }
    routine = {
      key,
      symbol: null,
      address: pc,
      endAddress: pc,
      samples: 0,
      selfCycles: 0
    }
  }
  routine.samples += samples
  routine.selfCycles += cycles
  routines.set(routine.key, routine)
}

function sortRoutines(
  routines: Iterable<RoutineAccumulator>,
  attributedCycles: number
): RasterHeatmapRoutine[] {
  return [...routines]
    .sort(
      (left, right) =>
        right.selfCycles - left.selfCycles ||
        left.address - right.address ||
        (left.symbol ?? '').localeCompare(right.symbol ?? '')
    )
    .map((routine) => ({
      symbol: routine.symbol,
      address: routine.address,
      addressHex: hexAddress(routine.address),
      endAddress: routine.endAddress,
      endAddressHex: hexAddress(routine.endAddress),
      samples: routine.samples,
      selfCycles: routine.selfCycles,
      selfPercent: attributedCycles > 0 ? round6((routine.selfCycles / attributedCycles) * 100) : 0,
      inclusiveCycles: null,
      inclusivePercent: null
    }))
}

function lineOfClock(
  clock: number,
  end: RasterHeatmapStopSnapshot,
  cyclesPerLine: number,
  linesPerFrame: number
): number {
  const frameCycles = cyclesPerLine * linesPerFrame
  const endRaster = end.line * cyclesPerLine + end.cycle
  const relative = endRaster + (clock - end.clock)
  const wrapped = ((relative % frameCycles) + frameCycles) % frameCycles
  return Math.floor(wrapped / cyclesPerLine)
}

function findIntervalForCycle(
  refs: readonly IntervalRef[],
  cycle: number
): IntervalRef | undefined {
  let low = 0
  let high = refs.length - 1
  let found = -1
  while (low <= high) {
    const middle = low + Math.floor((high - low) / 2)
    const ref = refs[middle]
    if (!ref) break
    if (ref.interval.start.clock <= cycle) {
      found = middle
      low = middle + 1
    } else {
      high = middle - 1
    }
  }
  for (let index = found; index >= 0; index -= 1) {
    const ref = refs[index]
    if (!ref) continue
    if (cycle >= ref.interval.start.clock && cycle < ref.interval.end.clock) return ref
    if (cycle >= ref.interval.end.clock && ref.interval.end.clock < ref.interval.start.clock) {
      break
    }
  }
  return undefined
}

/**
 * Pure aggregation of sampled raster intervals into per-bucket utilization,
 * honest instruction-start or stop-PC attribution, coverage denominators,
 * range-limited routines and PNG frame cells.
 */
export function aggregateRasterHeatmapSamples(
  input: RasterHeatmapAggregateInput
): RasterHeatmapAggregateResult {
  const {
    frames,
    lineRange,
    cyclesPerLine,
    linesPerFrame,
    labels,
    top,
    method,
    intervals,
    buckets
  } = input
  const payloadStart = input.payloadStart ?? 0
  const payloadEnd = input.payloadEnd ?? 0xffff
  const rangeSymbols = new SymbolIndex(filteredLabels(labels, payloadStart, payloadEnd))
  const accumulators: BucketAccumulator[] = buckets.map((bucket) => ({
    bucket,
    samples: 0,
    cyclesMeasured: 0,
    badline: false,
    spriteDmaSum: 0,
    dmaSamples: 0,
    symbols: new Map()
  }))
  const frameCycles = Array.from({ length: frames }, () =>
    new Array<number>(buckets.length).fill(0)
  )
  const warnings = [...(input.warnings ?? [])]
  let historyIntervals = 0
  let historyCoveredIntervals = 0
  let attributedCycles = 0
  let unattributedGapCycles = 0
  let spanningCyclesCarried = 0
  let excludedSamples = 0
  const outOfRange = new Set<number>()
  let routines: RasterHeatmapRoutine[]

  for (const interval of intervals) {
    const accumulator = accumulators[interval.bucketIndex]
    const frameRow = frameCycles[interval.frame]
    if (!accumulator || !frameRow) continue
    accumulator.samples += 1
    if (interval.vicRegisters) {
      const context = computeVicDmaForBucket(
        interval.vicRegisters,
        accumulator.bucket.line,
        accumulator.bucket.width,
        linesPerFrame
      )
      if (context.badline) accumulator.badline = true
      accumulator.spriteDmaSum += context.spriteDmaEstimate
      accumulator.dmaSamples += 1
    }
  }

  if (method === 'pc') {
    const routinesMap = new Map<string, RoutineAccumulator>()
    for (const interval of intervals) {
      const accumulator = accumulators[interval.bucketIndex]
      const frameRow = frameCycles[interval.frame]
      if (!accumulator || !frameRow) continue
      const delta = interval.deltaClock
      accumulator.cyclesMeasured += delta
      frameRow[interval.bucketIndex] = (frameRow[interval.bucketIndex] ?? 0) + delta
      attributedCycles += delta
      const pc = interval.start.pc
      if (!Number.isInteger(pc) || pc < payloadStart || pc > payloadEnd) {
        excludedSamples += 1
        outOfRange.add(pc)
        continue
      }
      const resolved = resolveSymbolEntry(rangeSymbols, pc, payloadStart, payloadEnd)
      addSymbolCycles(accumulator, resolved, delta, 1)
      addRoutineCycles(routinesMap, rangeSymbols, pc, payloadStart, payloadEnd, delta, 1)
    }
    routines = sortRoutines(routinesMap.values(), attributedCycles)
  } else {
    const refs: IntervalRef[] = intervals
      .map((interval, index) => ({ interval, index }))
      .sort((left, right) => left.interval.start.clock - right.interval.start.clock)
    const samples = [...(input.chisSamples ?? [])]
      .filter((sample) => Number.isFinite(sample.cycle))
      .map((sample, order) => ({ sample, order }))
      .sort((left, right) => left.sample.cycle - right.sample.cycle || left.order - right.order)
      .map((entry) => entry.sample)
    const includedSamples: ChisSample[] = []
    for (const sample of samples) {
      const ref = findIntervalForCycle(refs, sample.cycle)
      if (!ref) continue
      const interval = ref.interval
      if (
        !Number.isInteger(sample.address) ||
        sample.address < payloadStart ||
        sample.address > payloadEnd
      ) {
        excludedSamples += 1
        outOfRange.add(sample.address)
        continue
      }
      includedSamples.push(sample)
      const accumulator = accumulators[interval.bucketIndex]
      const frameRow = frameCycles[interval.frame]
      if (!accumulator || !frameRow) continue
      const resolved = resolveSymbolEntry(rangeSymbols, sample.address, payloadStart, payloadEnd)
      const delta = sample.delta
      if (delta === null) {
        addSymbolCycles(accumulator, resolved, 0, 1)
        continue
      }
      if (!Number.isInteger(delta) || delta < 0) {
        addSymbolCycles(accumulator, resolved, 0, 1)
        continue
      }
      if (delta > MAX_INSTRUCTION_SPAN_CYCLES) {
        addSymbolCycles(accumulator, resolved, 0, 1)
        continue
      }
      accumulator.cyclesMeasured += delta
      frameRow[interval.bucketIndex] = (frameRow[interval.bucketIndex] ?? 0) + delta
      attributedCycles += delta
      addSymbolCycles(accumulator, resolved, delta, 1)
      const startLine = lineOfClock(sample.cycle, interval.end, cyclesPerLine, linesPerFrame)
      const endLine = lineOfClock(sample.cycle + delta, interval.end, cyclesPerLine, linesPerFrame)
      if (startLine !== endLine) spanningCyclesCarried += delta
    }
    for (const interval of intervals) {
      if (method !== 'chis') continue
      historyIntervals += 1
      if (interval.historyCovered === true) historyCoveredIntervals += 1
    }
    const chisAttribution = attributeChisSamples({
      samples: includedSamples,
      payloadStart,
      payloadEnd,
      symbols: rangeSymbols
    })
    attributedCycles = chisAttribution.attributedCycles
    unattributedGapCycles = chisAttribution.unattributedGapCycles
    excludedSamples = Math.max(excludedSamples, chisAttribution.excludedSamples)
    for (const warning of chisAttribution.warnings) {
      if (!warnings.includes(warning)) warnings.push(warning)
    }
    routines = chisAttribution.routines.map((routine) => ({
      symbol: routine.symbol,
      address: routine.address,
      addressHex: routine.addressHex,
      endAddress: routine.endAddress,
      endAddressHex: routine.endAddressHex,
      samples: routine.samples,
      selfCycles: routine.selfCycles,
      selfPercent: routine.selfPercent,
      inclusiveCycles: null,
      inclusivePercent: null
    }))
  }

  if (excludedSamples > 0) {
    const addresses = [...outOfRange]
      .sort((left, right) => left - right)
      .map((address) => formatAddress(address))
      .join(', ')
    warnings.push(
      `Raster heatmap excluded ${excludedSamples} ${method === 'chis' ? 'chis' : 'PC'} sample(s) ` +
        `outside the verified PRG payload ${formatAddress(payloadStart)}-${formatAddress(payloadEnd)}` +
        `${addresses.length > 0 ? `: ${addresses}` : ''}.`
    )
  }

  const lines: RasterHeatmapLineRow[] = accumulators.map((accumulator) => {
    const { bucket } = accumulator
    const budget = bucket.width * cyclesPerLine * accumulator.samples
    const utilizationPercent = budget > 0 ? round6((accumulator.cyclesMeasured / budget) * 100) : 0
    const entries = [...accumulator.symbols.values()]
    entries.sort((left, right) => {
      const leftPrimary = method === 'chis' ? left.cyclesMeasured : left.samples
      const rightPrimary = method === 'chis' ? right.cyclesMeasured : right.samples
      const primary = rightPrimary - leftPrimary
      if (primary !== 0) return primary
      const leftSecondary = method === 'chis' ? left.samples : left.cyclesMeasured
      const rightSecondary = method === 'chis' ? right.samples : right.cyclesMeasured
      const secondary = rightSecondary - leftSecondary
      if (secondary !== 0) return secondary
      const bySymbol = compareSymbols(left.symbol, right.symbol)
      if (bySymbol !== 0) return bySymbol
      const byAddress = left.address - right.address
      if (byAddress !== 0) return byAddress
      return (left.offset ?? -1) - (right.offset ?? -1)
    })
    const topSymbols: RasterHeatmapSymbol[] = entries.slice(0, top).map((entry) => {
      const denominator = method === 'chis' ? accumulator.cyclesMeasured : accumulator.samples
      const numerator = method === 'chis' ? entry.cyclesMeasured : entry.samples
      return {
        symbol: entry.symbol,
        address: entry.address,
        ...(entry.offset !== undefined ? { offset: entry.offset } : {}),
        cyclesMeasured: entry.cyclesMeasured,
        samples: entry.samples,
        percent: denominator > 0 ? round6((numerator / denominator) * 100) : 0
      }
    })
    const spriteDmaEstimate =
      accumulator.dmaSamples > 0 ? round6(accumulator.spriteDmaSum / accumulator.dmaSamples) : 0
    return {
      line: bucket.line,
      cyclesMeasured: accumulator.cyclesMeasured,
      samples: accumulator.samples,
      utilizationPercent,
      topSymbols,
      badline: accumulator.badline,
      spriteDmaEstimate
    }
  })

  let peakRow = lines[0]
  for (const row of lines) {
    if (!peakRow || row.utilizationPercent > peakRow.utilizationPercent) peakRow = row
  }
  const peak: RasterHeatmapPeak = {
    line: peakRow?.line ?? lineRange.start,
    cyclesMeasured: peakRow?.cyclesMeasured ?? 0,
    samples: peakRow?.samples ?? 0,
    utilizationPercent: peakRow?.utilizationPercent ?? 0
  }

  const totalSamples = lines.reduce((sum, row) => sum + row.samples, 0)
  const totalCycles = lines.reduce((sum, row) => sum + row.cyclesMeasured, 0)
  const totalBudget = accumulators.reduce(
    (sum, accumulator) => sum + accumulator.bucket.width * cyclesPerLine * accumulator.samples,
    0
  )
  const averageUtilizationPercent = totalBudget > 0 ? round6((totalCycles / totalBudget) * 100) : 0
  const samplesPerLine = lines.length > 0 ? round6(totalSamples / lines.length) : 0

  const expectedIntervals = frames * buckets.length
  const measuredIntervals = intervals.length
  const stopTotal = input.matchedStops + input.missedStops
  const stopRatio = stopTotal > 0 ? round6(input.matchedStops / stopTotal) : 1
  const intervalRatio =
    expectedIntervals > 0 ? Math.min(1, measuredIntervals / expectedIntervals) : 0

  const coverage: RasterHeatmapCoverage =
    method === 'chis'
      ? (() => {
          const historyRatio =
            expectedIntervals > 0
              ? round6(Math.min(1, historyCoveredIntervals / expectedIntervals))
              : 0
          const complete =
            measuredIntervals === expectedIntervals &&
            input.missedStops === 0 &&
            input.duplicateStops === 0 &&
            historyIntervals === expectedIntervals &&
            historyCoveredIntervals === expectedIntervals
          return {
            expectedIntervals,
            measuredIntervals,
            historyIntervals,
            historyCoveredIntervals,
            historyRatio,
            stopRatio,
            ratio: round6(historyRatio * stopRatio),
            complete,
            cycleAccurate: false
          }
        })()
      : {
          expectedIntervals,
          measuredIntervals,
          stopRatio,
          ratio: round6(intervalRatio * stopRatio),
          complete:
            measuredIntervals === expectedIntervals &&
            input.missedStops === 0 &&
            input.duplicateStops === 0,
          cycleAccurate: false
        }

  if (method === 'pc') {
    warnings.push(
      'PC sampling stops at raster line boundaries and attributes elapsed interval cycles to each sampled line/PC; it is not cycle-accurate.'
    )
  }
  if (
    method === 'chis' &&
    (historyCoveredIntervals !== expectedIntervals || historyIntervals !== expectedIntervals)
  ) {
    warnings.push(
      `CPU history (chis) covered ${historyCoveredIntervals} of ${expectedIntervals} sampled intervals; ` +
        'utilization percentages are incomplete and not cycle-accurate.'
    )
  }
  if (method === 'chis' && unattributedGapCycles > 0) {
    warnings.push(
      `CPU history (chis) contained ${unattributedGapCycles} cycle(s) in gaps larger than ` +
        `${MAX_INSTRUCTION_SPAN_CYCLES} cycles that were not attributed to routines.`
    )
  }
  if (input.missedStops > 0) {
    warnings.push(
      `Raster heatmap had ${input.missedStops} stop(s) whose observed raster line differed from the requested line; line attribution may be shifted.`
    )
  }
  if (input.duplicateStops > 0) {
    warnings.push(
      `Raster heatmap recovered from ${input.duplicateStops} duplicate/non-advancing stop(s); affected intervals are counted in coverage details.`
    )
  }
  if (expectedIntervals > RASTER_HEATMAP_OVERHEAD_STOP_THRESHOLD) {
    warnings.push(
      `Raster heatmap performs ${expectedIntervals} line-stop intervals; monitor overhead can be significant, so reduce frames or increase stepLines if runs approach the wall budget.`
    )
  }
  warnings.push(
    'badline and spriteDmaEstimate are estimates derived from sampled VIC-II registers and standard VIC-II timing; they are not measured CPU cycle steals.'
  )

  const frameUtilizations = frameCycles.map((row) =>
    row.map((cycles, bucketIndex) => {
      const bucket = buckets[bucketIndex]
      if (!bucket) return 0
      const budget = bucket.width * cyclesPerLine
      return budget > 0 ? round6((cycles / budget) * 100) : 0
    })
  )

  const denominator = attributedCycles + unattributedGapCycles
  const coveragePercent = denominator > 0 ? round6((attributedCycles / denominator) * 100) : null

  return {
    lines,
    peak,
    averageUtilizationPercent,
    samplesPerLine,
    coverage,
    cycleAccurate: false,
    frameUtilizations,
    warnings,
    routines,
    attributedCycles,
    unattributedGapCycles,
    spanningCyclesCarried,
    coveragePercent,
    excludedSamples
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

function snapshotInput(snapshot: string): { name?: string; path?: string } {
  if (/\.json$/i.test(snapshot)) {
    throw new Error(
      'Raster heatmap snapshot must name a cache snapshot or a .vsf file, not a manifest.'
    )
  }
  if (snapshot.includes('/') || snapshot.includes('\\')) {
    return { path: snapshot }
  }
  return { name: snapshot }
}

/** Resolve one verified immutable build target for raster heatmap analysis. */
export async function resolveRasterHeatmapTarget(
  target: RasterHeatmapTarget,
  context: RasterHeatmapResolveContext
): Promise<ResolvedRasterHeatmapTarget> {
  if (target !== 'primary' && target !== 'isolated') {
    throw new Error('Raster heatmap target must be "primary" or "isolated".')
  }
  if (target === 'primary') {
    if (
      context.source !== undefined ||
      context.buildId !== undefined ||
      context.snapshot !== undefined
    ) {
      throw new Error('Raster heatmap target "primary" cannot use source, buildId or snapshot.')
    }
    if (!context.primary.live || !context.primary.runningBuild) {
      throw new Error(
        'Raster heatmap target "primary" requires a live primary session with a verified running build identity; call run or start first.'
      )
    }
    const identity = context.primary.runningBuild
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
      ...(entry !== undefined ? { runAddress: entry } : {}),
      warnings: []
    }
  }

  if (context.snapshot !== undefined) {
    if (context.source !== undefined || context.buildId !== undefined) {
      throw new Error('Raster heatmap snapshot cannot be combined with source or buildId.')
    }
    const inputRef = snapshotInput(context.snapshot)
    const prepared = await prepareSnapshot({
      ...(inputRef.name !== undefined ? { name: inputRef.name } : {}),
      ...(inputRef.path !== undefined ? { path: inputRef.path } : {}),
      store: context.store
    })
    try {
      const manifest = prepared.manifest
      if (manifest.build === undefined) {
        throw new Error(
          `Snapshot "${context.snapshot}" has no verified build identity; raster_heatmap snapshot target requires build metadata.`
        )
      }
      const verified = await verifyStoredTarget(context.store, manifest.build)
      return {
        target,
        identity: manifest.build,
        prgPath: verified.prgPath,
        labels: verified.labels,
        machine: manifest.machine,
        videoStandard: manifest.videoStandard,
        ...(manifest.model !== undefined
          ? { model: manifest.model }
          : context.model !== undefined
            ? { model: context.model }
            : {}),
        ...(manifest.sidModel !== undefined ? { snapshotSidModel: manifest.sidModel } : {}),
        warnings: [...prepared.warnings],
        preparedSnapshot: prepared,
        snapshotRef: context.snapshot
      }
    } catch (error) {
      prepared.cleanup()
      throw error
    }
  }

  const source = context.source ?? 'last_build'
  let identity: BuildIdentity
  if (source === 'last_build') {
    if (!context.lastBuild || !context.lastBuild.ok || !context.lastBuild.artifacts.build) {
      throw new Error(
        'Raster heatmap source "last_build" requires a successful last build with a verified build identity; build the project first.'
      )
    }
    identity = context.lastBuild.artifacts.build
  } else if (source === 'build_id') {
    if (context.buildId === undefined || context.buildId.trim() === '') {
      throw new Error('Raster heatmap source "build_id" requires buildId.')
    }
    try {
      identity = await readBuildManifest(context.store, context.buildId)
    } catch (error) {
      throw new Error(sentence(errorMessage(error)), { cause: error })
    }
  } else {
    throw new Error('Raster heatmap source must be "last_build" or "build_id".')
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
    ...(entry !== undefined ? { runAddress: entry } : {}),
    warnings: []
  }
}

function parseStopwatch(output: string): number | undefined {
  const match = /Stopwatch:\s*([0-9]+(?:,[0-9]{3})*)/.exec(output)
  if (!match) return undefined
  const value = Number.parseInt((match[1] ?? '').replaceAll(',', ''), 10)
  if (!Number.isSafeInteger(value) || value < 0) return undefined
  return value
}

function rasterDelta(
  previous: RasterHeatmapStopSnapshot,
  current: RasterHeatmapStopSnapshot,
  cyclesPerLine: number,
  linesPerFrame: number
): number {
  const lineDelta = (current.line - previous.line + linesPerFrame) % linesPerFrame
  const cycleDelta = current.cycle - previous.cycle
  if (lineDelta === 0 && cycleDelta <= 0) return 0
  const delta = lineDelta * cyclesPerLine + cycleDelta
  if (delta <= 0) return lineDelta === 0 ? cyclesPerLine * linesPerFrame : -1
  return delta
}

export function rasterHeatmapTimeoutMs(
  stopCount: number,
  frames: number,
  refreshHz: number | null
): number {
  const frameMs =
    refreshHz !== null && refreshHz > 0 ? Math.ceil((Math.max(1, frames) / refreshHz) * 1000) : 0
  const budget =
    frameMs * 2 +
    Math.max(1, stopCount) * RASTER_HEATMAP_PER_STOP_MS +
    RASTER_HEATMAP_TIMEOUT_MARGIN_MS
  return Math.min(
    MAX_RASTER_HEATMAP_TIMEOUT_MS,
    Math.max(RASTER_HEATMAP_TIMEOUT_FLOOR_MS, Math.ceil(budget))
  )
}

function cleanupTimeoutMessage(budgetMs: number): string {
  return `Raster heatmap analysis timed out during cleanup after ${budgetMs} ms; stop the emulator and retry.`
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

async function resumeAndWait(session: RasterHeatmapSession, timeoutMs: number): Promise<StopInfo> {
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

function readStopRegister(registers: ViceRegisterMap, name: string): number | undefined {
  const direct = registers[name]
  if (direct !== undefined) return direct
  const upper = name.toUpperCase()
  for (const [key, value] of Object.entries(registers)) {
    if (key.toUpperCase() === upper) return value
  }
  return undefined
}

export function validateRasterHeatmapRequestOptions(
  request: RasterHeatmapRequestOptionsInput
): NormalizedRasterHeatmapOptions {
  if (
    !Number.isInteger(request.frames) ||
    request.frames < MIN_RASTER_HEATMAP_FRAMES ||
    request.frames > MAX_RASTER_HEATMAP_FRAMES
  ) {
    throw new Error(
      `Raster heatmap frames must be an integer between ${MIN_RASTER_HEATMAP_FRAMES} and ${MAX_RASTER_HEATMAP_FRAMES}.`
    )
  }
  if (
    !Number.isInteger(request.stepLines) ||
    request.stepLines < MIN_RASTER_HEATMAP_STEP_LINES ||
    request.stepLines > MAX_RASTER_HEATMAP_STEP_LINES
  ) {
    throw new Error(
      `Raster heatmap stepLines must be an integer between ${MIN_RASTER_HEATMAP_STEP_LINES} and ${MAX_RASTER_HEATMAP_STEP_LINES}.`
    )
  }
  if (
    !Number.isInteger(request.top) ||
    request.top < MIN_RASTER_HEATMAP_TOP ||
    request.top > MAX_RASTER_HEATMAP_TOP
  ) {
    throw new Error(
      `Raster heatmap top must be an integer between ${MIN_RASTER_HEATMAP_TOP} and ${MAX_RASTER_HEATMAP_TOP}.`
    )
  }
  if (request.sample !== 'chis' && request.sample !== 'pc' && request.sample !== 'auto') {
    throw new Error('Raster heatmap sample must be "chis", "pc" or "auto".')
  }
  if (request.target !== 'primary' && request.target !== 'isolated') {
    throw new Error('Raster heatmap target must be "primary" or "isolated".')
  }
  if (request.target === 'isolated' && request.resume === true) {
    throw new Error(
      'Raster heatmap resume is only supported for target "primary"; omit resume or use target "primary".'
    )
  }
  if (typeof request.includeImage !== 'boolean') {
    throw new Error('Raster heatmap includeImage must be a boolean.')
  }
  if (typeof request.includeReport !== 'boolean') {
    throw new Error('Raster heatmap includeReport must be a boolean.')
  }
  if (typeof request.resume !== 'boolean') {
    throw new Error('Raster heatmap resume must be a boolean.')
  }
  const warmupFrames = request.warmupFrames ?? DEFAULT_RASTER_HEATMAP_WARMUP_FRAMES
  if (
    !Number.isInteger(warmupFrames) ||
    warmupFrames < MIN_RASTER_HEATMAP_WARMUP_FRAMES ||
    warmupFrames > MAX_RASTER_HEATMAP_WARMUP_FRAMES
  ) {
    throw new Error(
      `Raster heatmap warmupFrames must be an integer between ${MIN_RASTER_HEATMAP_WARMUP_FRAMES} and ${MAX_RASTER_HEATMAP_WARMUP_FRAMES}.`
    )
  }
  const timeoutMs = request.timeoutMs ?? DEFAULT_RASTER_HEATMAP_TIMEOUT_MS
  if (
    !Number.isInteger(timeoutMs) ||
    timeoutMs < MIN_RASTER_HEATMAP_TIMEOUT_MS ||
    timeoutMs > MAX_RASTER_HEATMAP_TIMEOUT_MS
  ) {
    throw new Error(
      `Raster heatmap timeoutMs must be an integer between ${MIN_RASTER_HEATMAP_TIMEOUT_MS} and ${MAX_RASTER_HEATMAP_TIMEOUT_MS}.`
    )
  }
  if (
    request.target === 'primary' &&
    (request.source !== undefined ||
      request.buildId !== undefined ||
      request.snapshot !== undefined)
  ) {
    throw new Error('Raster heatmap target "primary" cannot use source, buildId or snapshot.')
  }
  if (
    request.source !== undefined &&
    request.source !== 'last_build' &&
    request.source !== 'build_id'
  ) {
    throw new Error('Raster heatmap source must be "last_build" or "build_id".')
  }
  if (
    request.snapshot !== undefined &&
    (request.source !== undefined || request.buildId !== undefined)
  ) {
    throw new Error('Raster heatmap snapshot cannot be combined with source or buildId.')
  }
  if (request.source === 'build_id') {
    if (typeof request.buildId !== 'string' || request.buildId.trim() === '') {
      throw new Error('Raster heatmap source "build_id" requires buildId.')
    }
  } else if (request.buildId !== undefined) {
    throw new Error('Raster heatmap buildId requires source "build_id".')
  }
  if (
    request.buildId !== undefined &&
    (typeof request.buildId !== 'string' || request.buildId.trim() === '')
  ) {
    throw new Error('Raster heatmap buildId must be a non-empty string.')
  }
  if (request.snapshot !== undefined) {
    if (
      typeof request.snapshot !== 'string' ||
      request.snapshot.length === 0 ||
      request.snapshot.trim() === ''
    ) {
      throw new Error('Raster heatmap snapshot must be a non-empty string.')
    }
    if (request.snapshot.includes('\0')) {
      throw new Error('Raster heatmap snapshot must not contain NUL bytes.')
    }
    if (request.snapshot.length > 4096) {
      throw new Error('Raster heatmap snapshot must be 4096 characters or fewer.')
    }
    if (request.source !== undefined || request.buildId !== undefined) {
      throw new Error('Raster heatmap snapshot cannot be combined with source or buildId.')
    }
  }
  if (request.lineRange !== undefined) {
    const { start, end } = request.lineRange
    if (
      typeof start !== 'number' ||
      typeof end !== 'number' ||
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 0 ||
      end < start
    ) {
      throw new Error(
        'Raster heatmap lineRange must be integers with 0 <= start <= end for the selected video standard.'
      )
    }
  }
  return {
    frames: request.frames,
    stepLines: request.stepLines,
    ...(request.lineRange !== undefined ? { lineRange: request.lineRange } : {}),
    sample: request.sample,
    includeImage: request.includeImage,
    includeReport: request.includeReport,
    top: request.top,
    target: request.target,
    resume: request.resume,
    warmupFrames,
    timeoutMs,
    ...(request.source !== undefined ? { source: request.source } : {}),
    ...(request.buildId !== undefined ? { buildId: request.buildId } : {}),
    ...(request.snapshot !== undefined ? { snapshot: request.snapshot } : {})
  }
}

function payloadRangeFor(build: BuildIdentity): { start: number; end: number } {
  if (
    !Number.isInteger(build.loadAddress) ||
    build.loadAddress < 0 ||
    build.loadAddress > 0xffff ||
    !Number.isInteger(build.payloadLength) ||
    build.payloadLength <= 0
  ) {
    throw new Error('Raster heatmap requires a verified build with a valid PRG payload range.')
  }
  const end = Math.min(0xffff, build.loadAddress + build.payloadLength - 1)
  if (end < build.loadAddress) {
    throw new Error('Raster heatmap requires a verified build with a valid PRG payload range.')
  }
  return { start: build.loadAddress, end }
}

/**
 * Run raster-line sampling against the live primary session or a fresh
 * isolated VICE session. Entry is consumed once before alignment/warmup,
 * snapshots restore initialized state without entry wait, checkpoints are
 * removed in finally and timeout/cancel return structured partial results.
 */
export async function runRasterHeatmap(
  request: RasterHeatmapRequest,
  deps: RasterHeatmapDeps
): Promise<RasterHeatmapResult> {
  let preparedSnapshotCleanupCalled = false
  const cleanupPreparedSnapshot = (): Error | undefined => {
    if (preparedSnapshotCleanupCalled) return undefined
    preparedSnapshotCleanupCalled = true
    try {
      request.preparedSnapshot?.cleanup()
      return undefined
    } catch (error) {
      return new Error(
        sentence(
          `Raster heatmap could not clean up its temporary snapshot copy during cleanup; remove the leftover snapshot copy and retry: ${errorMessage(error)}`
        ),
        { cause: error }
      )
    }
  }
  const preflight = (): {
    normalized: NormalizedRasterHeatmapOptions
    cyclesPerLine: number
    linesPerFrame: number
    lineRange: RasterHeatmapLineRange
    resolutionLines: number
    buckets: RasterHeatmapLineBucket[]
    payloadRange: { start: number; end: number }
  } => {
    try {
      const normalized = validateRasterHeatmapRequestOptions(request)
      if (!isRasterHeatmapMachine(request.machine)) {
        throw new Error(UNSUPPORTED_RASTER_HEATMAP_MACHINE_MESSAGE)
      }
      const displayGeometry = defaultDisplayGeometry(request.machine, request.videoStandard)
      resolveCrop({
        machine: request.machine,
        videoStandard: request.videoStandard,
        geometry: displayGeometry,
        crop: 'standard',
        rsel: true
      })
      const profile = machineProfile(request.machine, request.videoStandard)
      if (
        profile.cyclesPerLine === null ||
        profile.linesPerFrame === null ||
        !profile.supportsVicII
      ) {
        throw new Error(UNSUPPORTED_RASTER_HEATMAP_MACHINE_MESSAGE)
      }
      const cyclesPerLine = profile.cyclesPerLine
      const linesPerFrame = profile.linesPerFrame
      const lineRange = normalized.lineRange ?? { start: 0, end: linesPerFrame - 1 }
      const { resolutionLines, buckets } = planRasterHeatmapBuckets(
        lineRange,
        normalized.stepLines,
        linesPerFrame
      )
      const payloadRange = payloadRangeFor(request.build)
      if (normalized.target === 'isolated' && request.prgPath === undefined) {
        throw new Error(
          'Raster heatmap target "isolated" requires a verified build PRG; build the project before retrying.'
        )
      }
      if (normalized.target === 'isolated' && normalized.snapshot !== undefined) {
        if (request.preparedSnapshot === undefined) {
          throw new Error(
            'Raster heatmap snapshot target requires a verified prepared snapshot; resolve the snapshot target before running.'
          )
        }
      }
      if (normalized.target === 'primary' && deps.primary === undefined) {
        throw new Error(
          'Raster heatmap target "primary" requires the live primary session; call run or start first.'
        )
      }
      return {
        normalized,
        cyclesPerLine,
        linesPerFrame,
        lineRange,
        resolutionLines,
        buckets,
        payloadRange
      }
    } catch (error) {
      const cleanupError = cleanupPreparedSnapshot()
      if (cleanupError !== undefined) {
        throw new Error(
          sentence(
            `Raster heatmap request validation failed (${errorMessage(error)}); ${cleanupError.message}`
          ),
          { cause: error }
        )
      }
      throw error
    }
  }
  const {
    normalized,
    cyclesPerLine,
    linesPerFrame,
    lineRange,
    resolutionLines,
    buckets,
    payloadRange
  } = preflight()

  const budgetMs = normalized.timeoutMs
  const deadline: WallDeadline = createWallDeadline(budgetMs, deps.now)
  const signal = deps.signal ?? new AbortController().signal
  const cleanupGraceMs = deps.cleanupGraceMs ?? RASTER_HEATMAP_CLEANUP_GRACE_MS
  let session: RasterHeatmapSession | undefined
  let control: RasterHeatmapControl | undefined
  const ownsSession = normalized.target === 'isolated'
  const toDelete = new Map<number, InternalCheckpointOwner>()
  const warnings: string[] = []
  const intervals: RasterHeatmapIntervalSample[] = []
  const collectedChisRows = new Map<string, { address: number; cycle: number; order: number }>()
  let chisRowOrder = 0
  let matchedStops = 0
  let missedStops = 0
  let duplicateStops = 0
  let failure: unknown
  let abortFailure: RunAbortedError | undefined
  let cleanupFailure: Error | undefined
  let method: RasterHeatmapMethod = 'pc'
  let chisAbandoned = false
  let fallbackWarningAdded = false
  let vicReadAttempts = 0
  let vicReadFailures = 0
  let lastVicReadError: string | undefined

  const abortCauseNow = (): ReturnType<typeof abortCause> => abortCause(signal, deadline)
  const throwIfRunAborted = (): void => {
    throwIfAborted(signal, deadline)
  }
  const withAbort = async <T>(operation: () => Promise<T>, detail: string): Promise<T> => {
    throwIfRunAborted()
    const promise = Promise.resolve().then(operation)
    return raceAbort(promise, signal, deadline, `raster_heatmap ${detail}`)
  }
  const settleWithin = (
    promise: Promise<unknown>,
    graceMs: number
  ): Promise<{ settled: boolean; error: unknown }> =>
    new Promise<{ settled: boolean; error: unknown }>((resolve) => {
      let finished = false
      let settled = false
      const finish = (error: unknown): void => {
        if (finished) return
        finished = true
        clearTimeout(timer)
        resolve({ settled, error })
      }
      const timer = setTimeout(
        () => {
          if (finished) return
          finished = true
          resolve({ settled, error: undefined })
        },
        Math.max(0, graceMs)
      )
      promise.then(
        () => {
          settled = true
          finish(undefined)
        },
        (error: unknown) => {
          settled = true
          finish(error)
        }
      )
    })

  const createCheckpoint = async (options: CheckpointOptions, detail: string): Promise<number> => {
    let pending: Promise<number> | undefined
    try {
      const id = await withAbort(() => {
        pending = createOwnedCheckpoint(session!, 'raster', options, { rearmable: true })
        return pending
      }, detail)
      toDelete.set(id, 'raster')
      return id
    } catch (error) {
      if (pending !== undefined) {
        void pending.then(
          async (lateId) => {
            try {
              await deleteOwnedCheckpoint(session!, 'raster', lateId)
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

  try {
    const preAbort = abortCauseNow()
    if (preAbort) throw new RunAbortedError(preAbort, 'raster_heatmap')

    if (normalized.target === 'primary') {
      session = deps.primary
      control = deps.primaryControl
      await withAbort(
        () => (session?.pause !== undefined ? session.pause() : Promise.resolve()),
        'halting the primary session'
      )
    } else {
      session = deps.createSession()
      const useTextMonitor = normalized.sample !== 'pc' || normalized.warmupFrames > 0
      const startOptions: ViceSessionStartOptions = {
        machine: request.machine,
        headless: true,
        textMonitor: useTextMonitor,
        videoStandard: request.videoStandard === 'PAL' ? 'pal' : 'ntsc',
        ...(request.model !== undefined ? { model: request.model } : {}),
        ...(request.snapshotSidModel !== undefined ? { sidModel: request.snapshotSidModel } : {})
      }
      if (request.preparedSnapshot === undefined) {
        Object.assign(startOptions, {
          prgPath: request.prgPath,
          build: request.build,
          ...(request.buildStore !== undefined ? { buildStore: request.buildStore } : {}),
          ...(request.runAddress !== undefined ? { runAddress: request.runAddress } : {}),
          ...(request.machine === 'c64' && request.runAddress !== undefined
            ? { breakpointAddr: request.runAddress }
            : {})
        })
      }
      await withAbort(() => session!.start(startOptions), 'starting the temporary emulator')
      if (deps.createControl !== undefined) {
        control = deps.createControl(
          session,
          request.buildStore as ArtifactStore,
          request.machine,
          request.videoStandard
        )
      }
      if (request.preparedSnapshot !== undefined) {
        if (control === undefined) {
          throw new Error(
            'Raster heatmap snapshot restore requires session control; retry the isolated run.'
          )
        }
        const restore =
          deps.restoreSnapshot ??
          ((
            restoreSession: RasterHeatmapSession,
            restoreControl: RasterHeatmapControl | undefined,
            prepared: PreparedSnapshot
          ) =>
            restorePreparedSnapshotDetailed(
              restoreSession as never,
              restoreControl as never,
              prepared
            ))
        const restored = await withAbort(
          () => restore(session!, control, request.preparedSnapshot!),
          'restoring the verified snapshot'
        )
        for (const warning of restored.warnings) {
          if (!warnings.includes(warning)) warnings.push(warning)
        }
        if (restored.resetEpochFailed) {
          warnings.push(
            'The stopwatch could not be reset after snapshot restore; cycle values may be relative to the previous epoch.'
          )
        }
      } else {
        if (
          request.machine === 'c64' &&
          request.runAddress !== undefined &&
          supportsRunToEntry(session)
        ) {
          const entryCheckpoint = session.checkpoint
          if (entryCheckpoint !== undefined) toDelete.set(entryCheckpoint, 'entry')
          try {
            await withAbort(
              () => session!.runToEntry!(Math.max(1, Math.floor(deadline.remainingMs()))),
              'waiting for the program entry'
            )
          } finally {
            // runToEntry owns entry cleanup on both success and failure.
            if (entryCheckpoint !== undefined) toDelete.delete(entryCheckpoint)
          }
        }
        await withAbort(
          () => (session?.pause !== undefined ? session.pause() : Promise.resolve()),
          'halting the temporary emulator'
        )
      }
    }

    if (session === undefined) {
      throw new Error('Raster heatmap analysis did not open an emulator session; retry the run.')
    }
    const textAvailable =
      session.textAvailable === true && typeof session.textCommand === 'function'
    const fallbackToPc = (message: string): void => {
      method = 'pc'
      if (!fallbackWarningAdded) {
        warnings.push(message)
        fallbackWarningAdded = true
      }
    }
    const textCommand = async (command: string, detail: string): Promise<string> => {
      if (!session || typeof session.textCommand !== 'function') {
        throw new Error('VICE text monitor is not available.')
      }
      const left = deadline.remainingMs()
      if (left <= 0) throw new RunAbortedError('timeout', 'raster_heatmap')
      const timeoutArg = Math.max(1, Math.min(CHIS_MAX_COMMAND_TIMEOUT_MS, Math.floor(left)))
      return withAbort(
        () => session!.textCommand!(command, timeoutArg, { discardUnsolicited: true }),
        detail
      )
    }

    if (normalized.sample === 'pc') {
      method = 'pc'
    } else if (normalized.sample === 'chis') {
      if (!textAvailable) {
        throw new Error(
          'This VICE session does not expose the text monitor (chis) needed for raster_heatmap chis sampling; use sample "pc" or "auto".'
        )
      }
      try {
        await textCommand('chis 1', 'validating the chis CPU history')
      } catch (error) {
        if (isRunAbortedError(error)) throw error
        const cause = abortCauseNow()
        if (cause !== null) throw new RunAbortedError(cause, 'raster_heatmap')
        throw new Error(
          'The VICE text-monitor CPU history (chis) is unavailable or failed validation; use sample "pc" or "auto".',
          { cause: error }
        )
      }
      method = 'chis'
    } else if (!textAvailable) {
      fallbackToPc(
        'The VICE text monitor is unavailable, so chis CPU history cannot be used; falling back to line-stop PC sampling (method pc, not cycle-accurate).'
      )
    } else {
      try {
        await textCommand('chis 1', 'validating the chis CPU history')
        method = 'chis'
      } catch (error) {
        if (isRunAbortedError(error)) throw error
        const cause = abortCauseNow()
        if (cause !== null) throw new RunAbortedError(cause, 'raster_heatmap')
        fallbackToPc(
          `The VICE text-monitor CPU history (chis) failed validation (${errorMessage(error)}); falling back to line-stop PC sampling (method pc, not cycle-accurate).`
        )
      }
    }

    if (normalized.warmupFrames > 0) {
      if (control === undefined || typeof control.frameAdvance !== 'function') {
        throw new Error(
          'Raster heatmap warmupFrames requires frame stepping control for this session.'
        )
      }
      const activeControl = control
      const advance = async (
        count: number,
        align: boolean,
        detail: string
      ): Promise<RasterHeatmapFrameAdvance> => {
        throwIfRunAborted()
        const remaining = deadline.remainingMs()
        if (remaining <= 0) throw new RunAbortedError('timeout', 'raster_heatmap')
        const opController = new AbortController()
        const onAbort = (): void => opController.abort()
        signal.addEventListener('abort', onAbort, { once: true })
        const timer = setTimeout(() => opController.abort(), Math.max(1, Math.ceil(remaining)))
        let promise: Promise<RasterHeatmapFrameAdvance> | undefined
        try {
          promise = Promise.resolve(
            activeControl.frameAdvance({
              count,
              align,
              resume: false,
              timeoutMs: Math.max(1, Math.ceil(remaining)),
              signal: opController.signal
            })
          )
          return await raceAbort(promise, signal, deadline, `raster_heatmap ${detail}`)
        } catch (error) {
          opController.abort()
          if (promise !== undefined) {
            const settled = await settleWithin(promise, cleanupGraceMs)
            if (!settled.settled) {
              warnings.push(
                `Raster heatmap warmup cleanup warning: frame advance did not settle within ${cleanupGraceMs} ms after cancellation.`
              )
            } else if (settled.error !== undefined && !isRunAbortedError(settled.error)) {
              warnings.push(
                `Raster heatmap warmup cleanup warning: ${sentence(errorMessage(settled.error))}`
              )
            }
          }
          throw error
        } finally {
          clearTimeout(timer)
          signal.removeEventListener('abort', onAbort)
        }
      }
      const aligned = await advance(0, true, 'warmup frame alignment')
      if (!aligned.completed) {
        const at =
          aligned.breakpoint !== undefined
            ? ` at checkpoint ${aligned.breakpoint.checkpoint} (PC ${formatAddress(aligned.breakpoint.pc)})`
            : ''
        throw new Error(
          `Raster heatmap warmup could not align frame boundaries because a breakpoint or watchpoint stopped first${at}; remove the stop and retry.`
        )
      }
      const warmed = await advance(normalized.warmupFrames, false, 'warmup')
      if (!warmed.completed || warmed.framesAdvanced < normalized.warmupFrames) {
        throw new Error(
          `Raster heatmap warmup stopped early after ${warmed.framesAdvanced} of ${normalized.warmupFrames} frames.`
        )
      }
    }

    const checkpoint = await createCheckpoint(
      {
        start: 0x0000,
        end: 0xffff,
        operation: 0x04,
        stop: true,
        enabled: true,
        temporary: false
      },
      'arming the raster stop checkpoint'
    )

    let lastObservation: RasterHeatmapStopSnapshot | undefined
    let previousSignature: string | undefined

    const advanceTo = async (
      targetLine: number,
      first: boolean
    ): Promise<RasterHeatmapStopSnapshot> => {
      let attempts = 0
      for (;;) {
        await withAbort(
          () => session!.setCondition(checkpoint, rasterCondition(targetLine)),
          `arming the raster condition for line ${targetLine}`
        )
        let stop: StopInfo
        try {
          const left = deadline.remainingMs()
          if (left <= 0) throw new RunAbortedError('timeout', 'raster_heatmap')
          stop = await raceAbort(
            resumeAndWait(session!, left),
            signal,
            deadline,
            `raster_heatmap waiting for raster line ${targetLine}`
          )
        } catch (error) {
          if (isRunAbortedError(error)) throw error
          if (isStopTimeout(error)) {
            throw new RunAbortedError('timeout', 'raster_heatmap')
          }
          throw error
        }
        if (stop.checkpoint !== checkpoint) {
          throw new Error(
            stop.checkpoint === undefined
              ? `Raster heatmap saw an unexpected stop at PC ${formatAddress(stop.pc)} without a checkpoint; remove other breakpoints and watchpoints and retry.`
              : `Raster heatmap saw an unexpected stop at checkpoint ${stop.checkpoint} (PC ${formatAddress(stop.pc)}); remove other breakpoints and watchpoints and retry.`
          )
        }
        let registers = stop.registers ?? {}
        let line = readStopRegister(registers, 'LIN')
        let cycle = readStopRegister(registers, 'CYC')
        let pc = stop.pc ?? readStopRegister(registers, 'PC')
        if (line === undefined || cycle === undefined || pc === undefined) {
          registers = await withAbort(() => session!.registers(), 'reading stop registers')
          line = readStopRegister(registers, 'LIN') ?? 0
          cycle = readStopRegister(registers, 'CYC') ?? 0
          pc = readStopRegister(registers, 'PC') ?? stop.pc ?? 0
        }
        const observed: RasterHeatmapStopSnapshot = { line, cycle, pc, clock: 0 }
        const signature = `${observed.line}|${observed.cycle}|${observed.pc}|${targetLine}`
        if (previousSignature !== undefined && signature === previousSignature) {
          duplicateStops += 1
          attempts += 1
          if (attempts >= 3) {
            throw new Error(
              `Raster heatmap saw repeated stops without progress at PC ${formatAddress(observed.pc)}; remove other breakpoints and retry the run.`
            )
          }
          continue
        }
        if (!first && lastObservation !== undefined) {
          const delta = rasterDelta(lastObservation, observed, cyclesPerLine, linesPerFrame)
          if (delta <= 0) {
            duplicateStops += 1
            attempts += 1
            if (attempts >= 3) {
              throw new Error(
                'Raster heatmap saw a non-advancing raster stop; remove other breakpoints and retry the run.'
              )
            }
            continue
          }
          observed.clock = lastObservation.clock + delta
        }
        previousSignature = signature
        if (observed.line === targetLine) matchedStops += 1
        else missedStops += 1
        lastObservation = observed
        return observed
      }
    }

    const readVic = async (): Promise<VicDmaRegisters | undefined> => {
      vicReadAttempts += 1
      try {
        const bytes = await withAbort(
          () => session!.readMemory(0xd000, 0xd01d, true),
          'sampling VIC-II registers'
        )
        return decodeVicDmaRegisters(bytes)
      } catch (error) {
        if (isRunAbortedError(error) || abortCauseNow() !== null) throw error
        vicReadFailures += 1
        lastVicReadError = errorMessage(error)
        return undefined
      }
    }

    const closingLine = (lineRange.end + 1) % linesPerFrame
    const gapStop = closingLine !== lineRange.start

    const chisTextAdapter = {
      command: (
        text: string,
        timeoutMs?: number,
        options?: { discardUnsolicited?: boolean }
      ): Promise<string> => {
        if (!session || typeof session.textCommand !== 'function') {
          return Promise.reject(new Error('VICE text monitor is not available.'))
        }
        const remaining = Math.max(1, Math.floor(deadline.remainingMs()))
        const timeoutArg = Math.max(
          1,
          Math.min(timeoutMs ?? CHIS_MAX_COMMAND_TIMEOUT_MS, remaining)
        )
        return session.textCommand(text, timeoutArg, options)
      }
    } as unknown as TextMonitorClient
    const drainChisReply = async (): Promise<Awaited<ReturnType<typeof drainChisRows>>> => {
      let drained: Awaited<ReturnType<typeof drainChisRows>> | undefined
      for (let attempt = 0; attempt < 3; attempt += 1) {
        drained = await drainChisRows(chisTextAdapter, {
          signal,
          deadline,
          singleChunk: true
        })
        if (
          drained.samples.length > 0 ||
          !drained.warnings.some((warning) => /unparsable chis row/i.test(warning))
        ) {
          break
        }
        // A late stop banner can frame as the reply to the first chis command;
        // the real history reply is then discarded as idle. Let the idle parser
        // drain it and synchronise once before retrying.
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
      }
      if (drained === undefined) throw new Error('CPU history (chis) did not return a reply.')
      return drained
    }

    // Alignment stop at the first bucket boundary.
    let current = await advanceTo(lineRange.start, true)
    if (method === 'chis') {
      let anchor: number | undefined
      try {
        const pre = await drainChisReply()
        if (pre.samples.length > 0) {
          for (const row of pre.samples) {
            if (anchor === undefined || row.cycle > anchor) anchor = row.cycle
          }
        }
        if (anchor === undefined) {
          const stopwatchText = await textCommand('stopwatch', 'reading the stopwatch')
          anchor = parseStopwatch(stopwatchText)
          if (anchor === undefined) {
            throw new Error('The VICE stopwatch did not report a cycle count.')
          }
        }
      } catch (error) {
        if (isRunAbortedError(error)) throw error
        if (normalized.sample === 'auto') {
          fallbackToPc(
            `The VICE stopwatch was unavailable for chis anchoring (${errorMessage(error)}); falling back to line-stop PC sampling (method pc, not cycle-accurate).`
          )
          method = 'pc'
        } else {
          throw new Error(
            sentence(
              `Raster heatmap chis sampling could not anchor the CPU history (${errorMessage(error)})`
            ),
            { cause: error }
          )
        }
      }
      if (method === 'chis') {
        current = { ...current, clock: anchor ?? 0 }
        lastObservation = current
      }
    }

    for (let frame = 0; frame < normalized.frames; frame += 1) {
      for (let bucketIndex = 0; bucketIndex < buckets.length; bucketIndex += 1) {
        const bucket = buckets[bucketIndex]
        if (!bucket) continue
        const start = current
        const vicRegisters = await readVic()
        const targetLine =
          bucketIndex < buckets.length - 1 ? (buckets[bucketIndex + 1]?.line ?? 0) : closingLine
        const next = await advanceTo(targetLine, false)
        const deltaClock = next.clock - start.clock
        if (deltaClock <= 0) {
          duplicateStops += 1
          throw new Error(
            'Raster heatmap saw a non-advancing interval between sampled raster lines; retry the run.'
          )
        }
        const sample: RasterHeatmapIntervalSample = {
          frame,
          bucketIndex,
          start,
          end: next,
          deltaClock,
          targetLine,
          matchedStop: next.line === targetLine,
          ...(vicRegisters !== undefined ? { vicRegisters } : {})
        }
        intervals.push(sample)
        if (method === 'chis' && !chisAbandoned) {
          try {
            const drained = await drainChisReply()
            for (const warning of drained.warnings) {
              if (!warnings.includes(warning)) warnings.push(warning)
            }
            for (const row of drained.samples) {
              const key = `${row.cycle}:${row.address}`
              if (!collectedChisRows.has(key)) {
                collectedChisRows.set(key, {
                  address: row.address,
                  cycle: row.cycle,
                  order: chisRowOrder++
                })
              }
            }
            let earliest: number | undefined
            for (const row of drained.samples) {
              if (Number.isFinite(row.cycle) && row.cycle >= 0) {
                if (earliest === undefined || row.cycle < earliest) earliest = row.cycle
              }
            }
            const anyInInterval = drained.samples.some(
              (row) => row.cycle >= start.clock && row.cycle < next.clock
            )
            const covered =
              drained.complete &&
              drained.samples.length > 0 &&
              earliest !== undefined &&
              earliest <= start.clock &&
              anyInInterval
            sample.historyRequested = MAX_RASTER_HEATMAP_CHIS_ROWS
            sample.historyCovered = covered
            if (!covered && normalized.sample === 'auto') {
              chisAbandoned = true
              fallbackToPc(
                'CPU history (chis) did not cover the sampled interval; falling back to line-stop PC sampling (method pc, not cycle-accurate).'
              )
            }
          } catch (error) {
            if (isRunAbortedError(error)) throw error
            const cause = abortCauseNow()
            if (cause !== null) throw new RunAbortedError(cause, 'raster_heatmap')
            if (normalized.sample === 'auto') {
              chisAbandoned = true
              fallbackToPc(
                `CPU history (chis) failed during sampling (${errorMessage(error)}); falling back to line-stop PC sampling (method pc, not cycle-accurate).`
              )
              sample.historyError = errorMessage(error)
            } else if (error instanceof Error && TEXT_MONITOR_ERROR_PATTERN.test(error.message)) {
              throw new Error(
                'The VICE text-monitor CPU history (chis) became unavailable during sampling; use sample "pc" or "auto".',
                { cause: error }
              )
            } else {
              throw error
            }
          }
        }
        current = next
      }
      if (frame + 1 < normalized.frames) {
        if (!gapStop) {
          continue
        }
        current = await advanceTo(lineRange.start, false)
      }
    }
  } catch (error) {
    if (isRunAbortedError(error)) {
      abortFailure = error
    } else {
      failure = error
    }
  }

  if (session !== undefined) {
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
                `Raster heatmap could not halt the primary session during cleanup: ${errorMessage(error)}`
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
              `Raster heatmap could not remove checkpoint ${id} during cleanup; stop the emulator and retry.`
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
                    `Raster heatmap could not stop the temporary emulator during cleanup: ${errorMessage(error)}`
                  ),
                  { cause: error }
                )
        }
      }
    }
  }
  const snapshotCleanupFailure = cleanupPreparedSnapshot()

  if (failure !== undefined) {
    if (failure instanceof Error) throw failure
    throw new Error(sentence(errorMessage(failure)))
  }
  if (snapshotCleanupFailure !== undefined && cleanupFailure === undefined) {
    cleanupFailure = snapshotCleanupFailure
  }
  if (cleanupFailure !== undefined) throw cleanupFailure

  if (abortFailure !== undefined) {
    const name = abortFailure.cause === 'timeout' ? 'timed out' : 'was cancelled'
    warnings.push(
      `Raster heatmap ${name}; partial results cover ${intervals.length} of ${normalized.frames * buckets.length} sampled interval(s).`
    )
  }

  let finalMethod: RasterHeatmapMethod = method === 'chis' ? 'chis' : 'pc'
  if (
    normalized.sample === 'auto' &&
    finalMethod === 'chis' &&
    (chisAbandoned || intervals.some((sample) => sample.historyCovered !== true))
  ) {
    finalMethod = 'pc'
    if (!fallbackWarningAdded) {
      warnings.push(
        'CPU history (chis) did not cover every sampled interval; falling back to line-stop PC sampling (method pc, not cycle-accurate).'
      )
    }
  }
  if (vicReadFailures > 0) {
    warnings.push(
      `VIC-II DMA context could not be read for ${vicReadFailures} of ${vicReadAttempts} sampled interval(s) (${lastVicReadError ?? 'unknown error'}); badline and spriteDmaEstimate may be incomplete.`
    )
  }

  let chisSamples: ChisSample[] = []
  if (finalMethod === 'chis' && collectedChisRows.size > 0) {
    const refs = intervals
      .map((interval, index) => ({ interval, index }))
      .sort((left, right) => left.interval.start.clock - right.interval.start.clock)
    const rows = [...collectedChisRows.values()].sort(
      (left, right) => left.cycle - right.cycle || left.order - right.order
    )
    const findRef = (
      cycle: number
    ): { interval: RasterHeatmapIntervalSample; index: number } | undefined => {
      for (const ref of refs) {
        if (cycle >= ref.interval.start.clock && cycle < ref.interval.end.clock) return ref
      }
      return undefined
    }
    const refsForRows = rows.map((row) => findRef(row.cycle))
    chisSamples = rows.map((row, index) => {
      const currentRef = refsForRows[index]
      if (currentRef === undefined) {
        return { address: row.address, cycle: row.cycle, delta: null }
      }
      const next = rows[index + 1]
      let delta: number | null = null
      if (next !== undefined) {
        const gap = next.cycle - row.cycle
        if (gap >= 0 && gap <= MAX_INSTRUCTION_SPAN_CYCLES) {
          delta = gap
        } else {
          const nextRef = refsForRows[index + 1]
          if (
            nextRef !== undefined &&
            (nextRef.index === currentRef.index ||
              nextRef.interval.start.clock === currentRef.interval.end.clock)
          ) {
            delta = gap
          }
        }
      }
      return { address: row.address, cycle: row.cycle, delta }
    })
  }

  const aggregated = aggregateRasterHeatmapSamples({
    frames: normalized.frames,
    lineRange,
    stepLines: normalized.stepLines,
    resolutionLines,
    buckets,
    cyclesPerLine,
    linesPerFrame,
    labels: request.labels,
    top: normalized.top,
    method: finalMethod,
    intervals,
    matchedStops,
    missedStops,
    duplicateStops,
    warnings,
    payloadStart: payloadRange.start,
    payloadEnd: payloadRange.end,
    chisSamples
  })

  const status: RasterHeatmapStatus =
    abortFailure === undefined
      ? 'completed'
      : abortFailure.cause === 'timeout'
        ? 'timeout'
        : 'cancelled'
  const measurement: RasterHeatmapMeasurement = {
    method: finalMethod,
    timebase: 'vic-raster-geometry',
    granularity: finalMethod === 'chis' ? 'instruction-boundary' : 'stop-pc',
    instructionStartTimestamps: finalMethod === 'chis',
    maxInstructionSpanCycles: MAX_INSTRUCTION_SPAN_CYCLES,
    attribution: finalMethod === 'chis' ? 'instruction-sampling' : 'stop-pc',
    rangeLimitedSymbols: true,
    spanningCyclesCarried: aggregated.spanningCyclesCarried
  }
  const result: RasterHeatmapResult = {
    build: request.build,
    serverVersion: request.serverVersion,
    target: normalized.target,
    method: finalMethod,
    requestedSample: normalized.sample,
    resolutionLines,
    frames: normalized.frames,
    lineRange,
    lines: aggregated.lines,
    peak: aggregated.peak,
    averageUtilizationPercent: aggregated.averageUtilizationPercent,
    samplesPerLine: aggregated.samplesPerLine,
    coverage: aggregated.coverage,
    cycleAccurate: false,
    cycleAccurateReason: RASTER_HEATMAP_CYCLE_ACCURATE_REASON,
    warnings: aggregated.warnings,
    vicDma: {
      estimate: true,
      badlineRange: { start: BADLINE_LINE_START, end: BADLINE_LINE_END },
      spriteDmaFormula: 'activeSprites > 0 ? 2 * activeSprites + 2 : 0'
    },
    status,
    ok: status === 'completed',
    warmupFrames: normalized.warmupFrames,
    samplesRequested: normalized.frames * buckets.length,
    samplesCollected: intervals.length,
    attributedCycles: aggregated.attributedCycles,
    unattributedGapCycles: aggregated.unattributedGapCycles,
    spanningCyclesCarried: aggregated.spanningCyclesCarried,
    coveragePercent: aggregated.coveragePercent,
    measurement,
    routines: aggregated.routines
  }
  if (normalized.includeImage || normalized.includeReport) {
    const rendered = renderRasterHeatmapPng({
      method: finalMethod,
      frames: normalized.frames,
      lineRange,
      resolutionLines,
      lines: aggregated.lines,
      frameUtilizations: aggregated.frameUtilizations
    })
    result.png = rendered.png
    result.renderInfo = {
      width: rendered.width,
      height: rendered.height,
      sha256: rendered.sha256
    }
  }

  if (deps.finalizeResult !== undefined) {
    await deps.finalizeResult(result)
  }
  if (normalized.target === 'primary' && session !== undefined) {
    if (status === 'completed' && normalized.resume === true) {
      try {
        await awaitWithinTimeout(cleanupGraceMs, () => session!.run())
      } catch (error) {
        throw new Error(
          sentence(`Raster heatmap could not resume the primary session: ${errorMessage(error)}`),
          { cause: error }
        )
      }
    } else if (session.state === 'running' && typeof session.pause === 'function') {
      await awaitWithinTimeout(1_000, () => session!.pause!()).catch(() => undefined)
    }
  }
  return result
}
