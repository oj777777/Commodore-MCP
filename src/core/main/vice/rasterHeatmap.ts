// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { PNG } from 'pngjs'
import type { BuildIdentity, BuildResult, MachineId } from '../../shared/types'
import type { ArtifactStore } from './artifacts'
import { verifyBuildArtifact } from './buildStore'
import type { CheckpointOptions, ViceRegisterMap } from './client'
import { rasterCondition } from './conditions'
import { machineProfile, type VideoStandard } from './machineProfiles'
import type { StopInfo, ViceSessionStartOptions } from './session'
import { SymbolIndex } from './symbols'
import { parseCpuHistoryRows, type TraceInstruction } from './trace'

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
export const MAX_RASTER_HEATMAP_TIMEOUT_MS = 120_000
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
const CHIS_MIN_ROWS = 16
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
  warnings: string[]
  vicDma: RasterHeatmapVicDmaModel
  /** Internal rendered PNG; stripped from the JSON tool result. */
  png?: Buffer
  renderInfo?: { width: number; height: number; sha256: string }
}

export interface RasterHeatmapRequest {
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
  /** Test seam; production uses the derived wall budget. */
  timeoutMs?: number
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

export interface RasterHeatmapDeps {
  createSession: () => RasterHeatmapSession
  primary?: RasterHeatmapSession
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

interface BucketAccumulator {
  bucket: RasterHeatmapLineBucket
  samples: number
  cyclesMeasured: number
  badline: boolean
  spriteDmaSum: number
  dmaSamples: number
  symbols: Map<
    string,
    {
      symbol: string
      address: number
      offset?: number
      samples: number
      cyclesMeasured: number
    }
  >
}

function resolveSymbolEntry(
  symbols: SymbolIndex,
  pc: number
): { key: string; symbol: string; address: number; offset?: number } {
  const match = symbols.nearest(pc)
  if (match) {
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

/**
 * Pure aggregation of sampled raster intervals into per-bucket utilization,
 * symbol attribution, coverage honesty and PNG frame cells.
 */
export function aggregateRasterHeatmapSamples(
  input: RasterHeatmapAggregateInput
): RasterHeatmapAggregateResult {
  const {
    frames,
    lineRange,
    stepLines,
    cyclesPerLine,
    linesPerFrame,
    labels,
    top,
    method,
    intervals,
    buckets
  } = input
  const symbols = new SymbolIndex(labels)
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
  let historyIntervals = 0
  let historyCoveredIntervals = 0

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

    if (method === 'pc') {
      accumulator.cyclesMeasured += interval.deltaClock
      frameRow[interval.bucketIndex] = (frameRow[interval.bucketIndex] ?? 0) + interval.deltaClock
      const resolved = resolveSymbolEntry(symbols, interval.start.pc)
      addSymbolCycles(accumulator, resolved, interval.deltaClock, 1)
      continue
    }

    historyIntervals += 1
    const covered = interval.historyCovered === true
    if (covered) historyCoveredIntervals += 1
    const rows = (interval.instructions ?? [])
      .filter(
        (row) =>
          Number.isFinite(row.cycles) &&
          row.cycles >= interval.start.clock &&
          row.cycles < interval.end.clock
      )
      .sort((left, right) => left.cycles - right.cycles)
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index]
      if (!row) continue
      const next = rows[index + 1]
      const start = row.cycles
      const end =
        next !== undefined ? Math.min(next.cycles, interval.end.clock) : interval.end.clock
      if (end <= start) continue
      const resolved = resolveSymbolEntry(symbols, row.address)
      const perBucket = new Map<number, number>()
      for (let clock = start; clock < end; clock += 1) {
        const line = lineOfClock(clock, interval.end, cyclesPerLine, linesPerFrame)
        if (line < lineRange.start || line > lineRange.end) continue
        const bucketIndex = Math.floor((line - lineRange.start) / stepLines)
        const bucket = accumulators[bucketIndex]
        if (!bucket) continue
        bucket.cyclesMeasured += 1
        const targetFrame = frameCycles[interval.frame]
        if (targetFrame) {
          targetFrame[bucketIndex] = (targetFrame[bucketIndex] ?? 0) + 1
        }
        perBucket.set(bucketIndex, (perBucket.get(bucketIndex) ?? 0) + 1)
      }
      for (const [bucketIndex, cycles] of perBucket) {
        const bucket = accumulators[bucketIndex]
        if (bucket) addSymbolCycles(bucket, resolved, cycles, 1)
      }
    }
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
          const cycleAccurate = complete
          return {
            expectedIntervals,
            measuredIntervals,
            historyIntervals,
            historyCoveredIntervals,
            historyRatio,
            stopRatio,
            ratio: round6(historyRatio * stopRatio),
            complete,
            cycleAccurate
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

  const warnings = [...(input.warnings ?? [])]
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

  return {
    lines,
    peak,
    averageUtilizationPercent,
    samplesPerLine,
    coverage,
    cycleAccurate: coverage.cycleAccurate,
    frameUtilizations,
    warnings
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

/** Resolve one verified immutable build target for raster heatmap analysis. */
export async function resolveRasterHeatmapTarget(
  target: RasterHeatmapTarget,
  context: RasterHeatmapResolveContext
): Promise<ResolvedRasterHeatmapTarget> {
  if (target !== 'primary' && target !== 'isolated') {
    throw new Error('Raster heatmap target must be "primary" or "isolated".')
  }
  if (target === 'primary') {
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

  let identity: BuildIdentity | undefined
  if (context.primary.live && context.primary.runningBuild !== undefined) {
    identity = context.primary.runningBuild
  } else if (context.lastBuild?.ok === true) {
    identity = context.lastBuild.artifacts.build
  }
  if (identity === undefined) {
    throw new Error(
      'Raster heatmap target "isolated" requires a verified build in the builds/ store; build the project before retrying.'
    )
  }
  const verified = await verifyStoredTarget(context.store, identity)
  const entry = entryAddressFor(identity, verified.labels)
  const lastIdentity =
    context.lastBuild?.ok === true ? context.lastBuild.artifacts.build : undefined
  const warnings =
    context.primary.live &&
    context.primary.runningBuild !== undefined &&
    lastIdentity !== undefined &&
    lastIdentity.buildId !== identity.buildId
      ? [
          `The running primary build "${identity.buildId}" differs from the last build "${lastIdentity.buildId}"; the isolated raster heatmap run uses the running primary build.`
        ]
      : []
  return {
    target,
    identity,
    prgPath: verified.prgPath,
    labels: verified.labels,
    machine: identity.machine,
    videoStandard: context.videoStandard,
    ...(context.model !== undefined ? { model: context.model } : {}),
    ...(entry !== undefined ? { runAddress: entry } : {}),
    warnings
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

function timeoutMessage(budgetMs: number, detail: string): string {
  return `Raster heatmap analysis timed out after ${budgetMs} ms while ${detail}; reduce frames or increase stepLines and retry.`
}

function cleanupTimeoutMessage(budgetMs: number): string {
  return `Raster heatmap analysis timed out during cleanup after ${budgetMs} ms; stop the emulator and retry.`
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

function validateRequestOptions(request: RasterHeatmapRequest): void {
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
  if (
    request.timeoutMs !== undefined &&
    (typeof request.timeoutMs !== 'number' ||
      !Number.isFinite(request.timeoutMs) ||
      request.timeoutMs <= 0)
  ) {
    throw new Error('Raster heatmap timeoutMs must be a positive finite number.')
  }
}

function stopTimeoutDetail(line: number): string {
  return `waiting for raster line ${line}`
}

/**
 * Run raster-line sampling against the live primary session or a fresh
 * isolated VICE session. Checkpoints are removed in finally; the isolated
 * child is always stopped; the primary CPU is left stopped unless resume:true
 * and the run succeeded.
 */
export async function runRasterHeatmap(
  request: RasterHeatmapRequest,
  deps: RasterHeatmapDeps
): Promise<RasterHeatmapResult> {
  validateRequestOptions(request)
  if (!isRasterHeatmapMachine(request.machine)) {
    throw new Error(UNSUPPORTED_RASTER_HEATMAP_MACHINE_MESSAGE)
  }
  const profile = machineProfile(request.machine, request.videoStandard)
  if (profile.cyclesPerLine === null || profile.linesPerFrame === null || !profile.supportsVicII) {
    throw new Error(UNSUPPORTED_RASTER_HEATMAP_MACHINE_MESSAGE)
  }
  const cyclesPerLine = profile.cyclesPerLine
  const linesPerFrame = profile.linesPerFrame
  const lineRange = request.lineRange ?? { start: 0, end: linesPerFrame - 1 }
  const { resolutionLines, buckets } = planRasterHeatmapBuckets(
    lineRange,
    request.stepLines,
    linesPerFrame
  )
  if (request.target === 'isolated' && request.prgPath === undefined) {
    throw new Error(
      'Raster heatmap target "isolated" requires a verified build PRG; build the project before retrying.'
    )
  }
  if (request.target === 'primary' && deps.primary === undefined) {
    throw new Error(
      'Raster heatmap target "primary" requires the live primary session; call run or start first.'
    )
  }

  const closingLine = (lineRange.end + 1) % linesPerFrame
  const gapStop = closingLine !== lineRange.start
  const stopCount =
    1 + request.frames * buckets.length + Math.max(0, request.frames - 1) * (gapStop ? 1 : 0)
  const budgetMs =
    request.timeoutMs ?? rasterHeatmapTimeoutMs(stopCount, request.frames, profile.refreshHz)
  const deadline = Date.now() + budgetMs
  let session: RasterHeatmapSession | undefined
  const ownsSession = request.target === 'isolated'
  const toDelete = new Set<number>()
  const warnings: string[] = []
  const intervals: RasterHeatmapIntervalSample[] = []
  let matchedStops = 0
  let missedStops = 0
  let duplicateStops = 0
  let failure: unknown
  let cleanupFailure: Error | undefined
  let result: RasterHeatmapResult | undefined

  const createCheckpoint = async (options: CheckpointOptions, detail: string): Promise<number> => {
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

  try {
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
      await awaitWithinDeadline(
        () =>
          session!.start({
            machine: request.machine,
            prgPath: request.prgPath,
            headless: true,
            textMonitor: request.sample !== 'pc',
            videoStandard: request.videoStandard === 'PAL' ? 'pal' : 'ntsc',
            build: request.build,
            ...(request.buildStore !== undefined ? { buildStore: request.buildStore } : {}),
            ...(request.runAddress !== undefined ? { runAddress: request.runAddress } : {}),
            ...(request.model !== undefined ? { model: request.model } : {})
          }),
        deadline,
        budgetMs,
        'starting the temporary emulator'
      )
      await awaitWithinDeadline(
        () => (session?.pause !== undefined ? session.pause() : Promise.resolve()),
        deadline,
        budgetMs,
        'halting the temporary emulator'
      )
    }

    if (session === undefined) {
      throw new Error('Raster heatmap analysis did not open an emulator session; retry the run.')
    }
    const textAvailable =
      session.textAvailable === true && typeof session.textCommand === 'function'
    let method: RasterHeatmapMethod =
      request.sample === 'pc' ? 'pc' : request.sample === 'chis' ? 'chis' : 'pc'
    let chisAbandoned = false
    let fallbackWarningAdded = false
    const textCommand = async (command: string, detail: string): Promise<string> => {
      if (!session || typeof session.textCommand !== 'function') {
        throw new Error('VICE text monitor is not available.')
      }
      const left = remainingBudget(deadline, budgetMs, detail)
      const timeoutArg = Math.max(1, Math.min(CHIS_MAX_COMMAND_TIMEOUT_MS, Math.floor(left)))
      return awaitWithinDeadline(
        () => session!.textCommand!(command, timeoutArg, { discardUnsolicited: true }),
        deadline,
        budgetMs,
        detail
      )
    }
    const fallbackToPc = (message: string): void => {
      method = 'pc'
      if (!fallbackWarningAdded) {
        warnings.push(message)
        fallbackWarningAdded = true
      }
    }

    if (request.sample === 'pc') {
      method = 'pc'
    } else if (request.sample === 'chis') {
      if (!textAvailable) {
        throw new Error(
          'This VICE session does not expose the text monitor (chis) needed for raster_heatmap chis sampling; use sample "pc" or "auto".'
        )
      }
      try {
        await textCommand('chis 1', 'validating the chis CPU history')
      } catch (error) {
        if (error instanceof Error && TEXT_MONITOR_ERROR_PATTERN.test(error.message)) {
          throw new Error(
            'The VICE text-monitor CPU history (chis) is unavailable or failed validation; use sample "pc" or "auto".',
            { cause: error }
          )
        }
        throw error
      }
      method = 'chis'
    } else {
      if (!textAvailable) {
        fallbackToPc(
          'The VICE text monitor is unavailable, so chis CPU history cannot be used; falling back to line-stop PC sampling (method pc, not cycle-accurate).'
        )
      } else {
        try {
          await textCommand('chis 1', 'validating the chis CPU history')
          method = 'chis'
        } catch (error) {
          if (error instanceof Error && TEXT_MONITOR_ERROR_PATTERN.test(error.message)) {
            fallbackToPc(
              `The VICE text-monitor CPU history (chis) is unavailable (${error.message}); falling back to line-stop PC sampling (method pc, not cycle-accurate).`
            )
          } else {
            throw error
          }
        }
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
        await awaitWithinDeadline(
          () => session!.setCondition(checkpoint, rasterCondition(targetLine)),
          deadline,
          budgetMs,
          `arming the raster condition for line ${targetLine}`
        )
        let stop: StopInfo
        try {
          const left = remainingBudget(deadline, budgetMs, stopTimeoutDetail(targetLine))
          stop = await resumeAndWait(session!, left)
        } catch (error) {
          if (isStopTimeout(error)) {
            throw new Error(timeoutMessage(budgetMs, stopTimeoutDetail(targetLine)), {
              cause: error
            })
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
          registers = await awaitWithinDeadline(
            () => session!.registers(),
            deadline,
            budgetMs,
            'reading stop registers'
          )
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

    let vicReadAttempts = 0
    let vicReadFailures = 0
    let lastVicReadError: string | undefined
    const readVic = async (): Promise<VicDmaRegisters | undefined> => {
      vicReadAttempts += 1
      try {
        const bytes = await awaitWithinDeadline(
          () => session!.readMemory(0xd000, 0xd01d, true),
          deadline,
          budgetMs,
          'sampling VIC-II registers'
        )
        return decodeVicDmaRegisters(bytes)
      } catch (error) {
        if (error instanceof Error && /timed out after \d+ ms/.test(error.message)) throw error
        vicReadFailures += 1
        lastVicReadError = errorMessage(error)
        return undefined
      }
    }

    // Alignment stop at the first bucket boundary.
    let current = await advanceTo(lineRange.start, true)
    if (method === 'chis') {
      let anchor: number | undefined
      try {
        const stopwatchText = await textCommand('stopwatch', 'reading the stopwatch')
        anchor = parseStopwatch(stopwatchText)
        if (anchor === undefined) {
          throw new Error('The VICE stopwatch did not report a cycle count.')
        }
      } catch (error) {
        if (request.sample === 'auto') {
          fallbackToPc(
            `The VICE stopwatch was unavailable for chis anchoring (${errorMessage(error)}); falling back to line-stop PC sampling (method pc, not cycle-accurate).`
          )
          method = 'pc'
        } else {
          throw new Error(
            sentence(
              `Raster heatmap chis sampling could not read the VICE stopwatch (${errorMessage(error)})`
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

    const fetchChis = async (
      prevClock: number,
      currClock: number
    ): Promise<{
      instructions: TraceInstruction[]
      requested: number
      covered: boolean
    }> => {
      const delta = Math.max(0, currClock - prevClock)
      const requested = Math.min(
        MAX_RASTER_HEATMAP_CHIS_ROWS,
        Math.max(CHIS_MIN_ROWS, Math.ceil(delta / 2) + 8)
      )
      const raw = await textCommand(
        `chis ${requested}`,
        `fetching CPU history for raster line ${current.line}`
      )
      const parsed = parseCpuHistoryRows(raw)
      let earliest: number | undefined
      for (const row of parsed.instructions) {
        if (!Number.isFinite(row.cycles) || row.cycles < 0) continue
        if (earliest === undefined || row.cycles < earliest) earliest = row.cycles
      }
      const covered =
        parsed.instructions.length > 0 &&
        earliest !== undefined &&
        earliest <= prevClock &&
        parsed.instructions.some((row) => row.cycles >= prevClock && row.cycles < currClock)
      return { instructions: parsed.instructions, requested, covered }
    }

    for (let frame = 0; frame < request.frames; frame += 1) {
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
        if (method === 'chis' && !chisAbandoned) {
          try {
            const fetched = await fetchChis(start.clock, next.clock)
            sample.instructions = fetched.instructions
            sample.historyRequested = fetched.requested
            sample.historyCovered = fetched.covered
            if (!fetched.covered && request.sample === 'auto') {
              chisAbandoned = true
              fallbackToPc(
                'CPU history (chis) did not cover the sampled interval; falling back to line-stop PC sampling (method pc, not cycle-accurate).'
              )
            }
          } catch (error) {
            if (request.sample === 'auto') {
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
        intervals.push(sample)
        current = next
      }
      if (frame + 1 < request.frames) {
        if (!gapStop) {
          // Closing line equals the first bucket boundary; reuse the stop.
          continue
        }
        current = await advanceTo(lineRange.start, false)
      }
    }

    let finalMethod: RasterHeatmapMethod = method === 'chis' ? 'chis' : 'pc'
    if (
      request.sample === 'auto' &&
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
    const aggregated = aggregateRasterHeatmapSamples({
      frames: request.frames,
      lineRange,
      stepLines: request.stepLines,
      resolutionLines,
      buckets,
      cyclesPerLine,
      linesPerFrame,
      labels: request.labels,
      top: request.top,
      method: finalMethod,
      intervals,
      matchedStops,
      missedStops,
      duplicateStops,
      warnings
    })
    result = {
      build: request.build,
      serverVersion: request.serverVersion,
      target: request.target,
      method: finalMethod,
      requestedSample: request.sample,
      resolutionLines,
      frames: request.frames,
      lineRange,
      lines: aggregated.lines,
      peak: aggregated.peak,
      averageUtilizationPercent: aggregated.averageUtilizationPercent,
      samplesPerLine: aggregated.samplesPerLine,
      coverage: aggregated.coverage,
      cycleAccurate: aggregated.cycleAccurate,
      warnings: aggregated.warnings,
      vicDma: {
        estimate: true,
        badlineRange: { start: BADLINE_LINE_START, end: BADLINE_LINE_END },
        spriteDmaFormula: 'activeSprites > 0 ? 2 * activeSprites + 2 : 0'
      }
    }
    if (request.includeImage || request.includeReport) {
      const rendered = renderRasterHeatmapPng({
        method: finalMethod,
        frames: request.frames,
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
  } catch (error) {
    failure = error
  }

  if (session !== undefined) {
    const cleanupDeadline = Date.now() + RASTER_HEATMAP_CLEANUP_GRACE_MS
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

  if (failure !== undefined) {
    if (failure instanceof Error) throw failure
    throw new Error(sentence(errorMessage(failure)))
  }
  if (cleanupFailure !== undefined) throw cleanupFailure
  if (result === undefined) {
    throw new Error('Raster heatmap analysis did not produce a result; retry the run.')
  }
  if (deps.finalizeResult !== undefined) {
    await deps.finalizeResult(result)
  }
  if (request.target === 'primary' && request.resume === true && session !== undefined) {
    try {
      await awaitWithinTimeout(RASTER_HEATMAP_CLEANUP_GRACE_MS, () => session!.run())
    } catch (error) {
      throw new Error(
        sentence(`Raster heatmap could not resume the primary session: ${errorMessage(error)}`),
        { cause: error }
      )
    }
  } else if (
    request.target === 'primary' &&
    session !== undefined &&
    (session.state === 'running' || request.resume === false) &&
    typeof session.pause === 'function'
  ) {
    if (session.state === 'running') {
      await awaitWithinTimeout(1_000, () => session!.pause!()).catch(() => undefined)
    }
  }
  return result
}
