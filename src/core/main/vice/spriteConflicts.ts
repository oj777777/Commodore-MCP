// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { PNG } from 'pngjs'
import type { BuildIdentity, BuildResult, MachineId } from '../../shared/types'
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
import { machineProfile, type VideoStandard } from './machineProfiles'
import {
  decodeVicState,
  isVicCharacterRomWindow,
  vicCharacterRomAddress,
  type VicState
} from './state/vic'
import type { StopInfo, ViceSessionStartOptions } from './session'

export const MIN_SPRITE_CONFLICT_FRAMES = 1
export const MAX_SPRITE_CONFLICT_FRAMES = 600
export const DEFAULT_SPRITE_CONFLICT_FRAMES = 60
export const MIN_SPRITE_CONFLICT_SAMPLE_EVERY_LINES = 1
export const MAX_SPRITE_CONFLICT_SAMPLE_EVERY_LINES = 312
export const DEFAULT_SPRITE_CONFLICT_SAMPLE_EVERY_LINES = 16
export const SPRITE_CONFLICT_CAP = 1000
export const SPRITE_CONFLICT_CLEANUP_GRACE_MS = 10_000
export const MAX_SPRITE_CONFLICT_TIMEOUT_MS = 120_000
export const MAX_INLINE_SPRITE_CONFLICT_IMAGE_BYTES = 1024 * 1024
export const MAX_SPRITE_CONFLICT_INLINE_IMAGES = 2

export const UNSUPPORTED_SPRITE_CONFLICTS_MACHINE_MESSAGE =
  'Sprite conflict analysis is only supported on C64 and C128 because other machines do not have VIC-II sprite hardware.'

const SPRITE_WIDTH = 24
const SPRITE_HEIGHT = 21
const SPRITE_BYTES = 63
const SPRITE_COUNT = 8
const MAX_POSITIONS_PER_SPRITE = 64
const MAX_CONFIGURATIONS_PER_MULTIPLEXER = 64

const VISIBLE_X = 24
const VISIBLE_WIDTH = 320
// Sprite register Y is one raster line before the first displayed sprite row:
// the 25-row display window (raster 51-250) spans sprite Y 50-249 and the
// 24-row window (RSEL=0, raster 55-246) spans sprite Y 54-245.
const VISIBLE_TOP_25_ROW = 50
const VISIBLE_TOP_24_ROW = 54
const VISIBLE_HEIGHT_25_ROW = 200
const VISIBLE_HEIGHT_24_ROW = 192
const PAL_X_COORDINATE_LIMIT = 504
const NTSC_X_COORDINATE_LIMIT = 512
const Y_COORDINATE_LIMIT = 256

const SPRITE_CONFLICTS_TIMEOUT_FLOOR_MS = 10_000
const SPRITE_CONFLICTS_TIMEOUT_MARGIN_MS = 10_000
const SPRITE_CONFLICTS_PER_STOP_MS = 4
const CLEANUP_STOP_RESERVE_MS = 1_000
const STOP_TIMEOUT_PATTERN = /VICE did not stop within \d+ ms\./

const PNG_MARGIN = 16
const PNG_HEADER_HEIGHT = 44
const PNG_BOARD_WIDTH = VISIBLE_WIDTH
const PNG_BOARD_HEIGHT = VISIBLE_HEIGHT_25_ROW
const PNG_FOOTER_HEIGHT = 40
const PNG_BACKGROUND: readonly [number, number, number] = [18, 20, 28]
const PNG_BORDER: readonly [number, number, number] = [52, 56, 68]
const PNG_TEXT: readonly [number, number, number] = [230, 232, 240]
const PNG_CONFLICT: readonly [number, number, number] = [255, 222, 74]
const SPRITE_COLORS: ReadonlyArray<readonly [number, number, number]> = [
  [230, 64, 64],
  [64, 200, 96],
  [64, 140, 230],
  [230, 200, 64],
  [200, 96, 230],
  [64, 210, 210],
  [230, 140, 64],
  [180, 180, 190]
]

export type SpriteConflictTarget = 'primary' | 'isolated'
export type SpriteConflictKind =
  | 'overlap'
  | 'duplicate-pointer'
  | 'duplicate-data'
  | 'pointer-non-visible'
  | 'offscreen'
  | 'edge'
  | 'wrap'

const KIND_RANK: Record<SpriteConflictKind, number> = {
  overlap: 10,
  'duplicate-pointer': 20,
  'duplicate-data': 30,
  'pointer-non-visible': 40,
  offscreen: 50,
  edge: 60,
  wrap: 70
}

export interface SpriteMask {
  width: number
  height: number
  opaque: Uint8Array
  opaquePixels: number
}

export interface SpriteBox {
  x: number
  y: number
  width: number
  height: number
}

export interface SpriteConflictBase {
  kind: SpriteConflictKind
  frame: number
  line: number
  sprites: number[]
}

export interface SpriteOverlapConflict extends SpriteConflictBase {
  kind: 'overlap'
  mode: 'pixels' | 'bbox'
  pixelCount?: number
  overlap: SpriteBox
}

export interface SpriteDuplicatePointerConflict extends SpriteConflictBase {
  kind: 'duplicate-pointer'
  pointer: number
  address: number
}

export interface SpriteDuplicateDataConflict extends SpriteConflictBase {
  kind: 'duplicate-data'
  pointers: [number, number]
  addresses: [number, number]
  dataSha256: string
}

export interface SpritePointerNonVisibleConflict extends SpriteConflictBase {
  kind: 'pointer-non-visible'
  pointer: number
  address: number
  reason: string
}

export interface SpriteOffscreenConflict extends SpriteConflictBase {
  kind: 'offscreen'
  x: number
  y: number
  width: number
  height: number
  visible: SpriteBox
}

export interface SpriteEdgeConflict extends SpriteConflictBase {
  kind: 'edge'
  x: number
  y: number
  width: number
  height: number
  edges: Array<'left' | 'right' | 'top' | 'bottom'>
}

export interface SpriteWrapConflict extends SpriteConflictBase {
  kind: 'wrap'
  x: number
  y: number
  width: number
  height: number
  axes: Array<'x' | 'y'>
  boundaries: { maxX: number; maxY: number }
}

export type SpriteConflict =
  | SpriteOverlapConflict
  | SpriteDuplicatePointerConflict
  | SpriteDuplicateDataConflict
  | SpritePointerNonVisibleConflict
  | SpriteOffscreenConflict
  | SpriteEdgeConflict
  | SpriteWrapConflict

export interface SpriteConflictPosition {
  x: number
  y: number
  width: number
  height: number
  samples: number
}

export interface SpriteConflictSpriteSummary {
  index: number
  activeSamples: number
  framesActive: number
  xRange?: { min: number; max: number }
  yRange?: { min: number; max: number }
  pointers: number[]
  addresses: number[]
  expandX: boolean
  expandY: boolean
  priority: boolean
  multicolor: boolean
  overlaps: number
  duplicatePointers: number
  duplicateData: number
  pointerNonVisible: number
  offscreenSamples: number
  edgeSamples: number
  wrapSamples: number
  multiplexerFrames: number
  positions: SpriteConflictPosition[]
  positionsOmitted: number
}

export interface SpriteMultiplexerConfiguration {
  x: number
  y: number
  pointer: number
  address: number
  width: number
  height: number
  expandX: boolean
  expandY: boolean
  firstLine: number
  lastLine: number
  samples: number
}

export interface SpriteMultiplexer {
  sprite: number
  frame: number
  samples: number
  changes: number
  configurations: SpriteMultiplexerConfiguration[]
  configurationsOmitted: number
  minVerticalGapLines: number
  overlappingRanges: boolean
  hazard: boolean
}

export interface SpriteConflictTotals {
  conflicts: number
  storedConflicts: number
  omittedConflicts: number
  multiplexers: number
  storedMultiplexers: number
  omittedMultiplexers: number
  samples: number
  byKind: Record<SpriteConflictKind, number>
}

export interface SpriteCollisionsResult {
  latchReads: number
  spriteSpriteRaw: number
  spriteBackgroundRaw: number
  observedSpriteSpriteSamples: number
  observedSpriteBackgroundSamples: number
  geometricSpriteSpriteSamples: number
  matchedSamples: number
  latchOnlySamples: number
  geometricOnlySamples: number
  predictedSprites: number[]
  observedSprites: number[]
  note: string
}

export interface SpriteConflictSampleSprite {
  index: number
  enabled: boolean
  x: number
  y: number
  pointer: number
  dataAddress: number
  expandX: boolean
  expandY: boolean
  priority: boolean
  multicolor: boolean
  data?: Uint8Array | readonly number[] | null
  dataError?: string
}

export type SpriteConflictSampledSprite = SpriteConflictSampleSprite

export interface SpriteConflictSample {
  frame: number
  line: number
  cycle?: number
  vicBank: number
  screenAddress: number
  /** `$d011` bit 3: true selects the 25-row display window, false 24 rows. */
  rsel?: boolean
  sprites: SpriteConflictSampledSprite[]
  collision?: { spriteSprite: number; spriteBackground: number }
}

export interface SpriteConflictAggregateOptions {
  frames: number
  sampleEveryLines: number
  linesPerFrame: number
  videoStandard: VideoStandard
  sprites: number[]
  includeCollisions: boolean
  resolvePixels: boolean
  conflictCap?: number
  multiplexerCap?: number
  warnings?: string[]
}

export interface SpriteConflictAggregateResult {
  sprites: SpriteConflictSpriteSummary[]
  conflicts: SpriteConflict[]
  totals: SpriteConflictTotals
  multiplexers: SpriteMultiplexer[]
  collisions?: SpriteCollisionsResult
  warnings: string[]
}

export interface SpriteConflictAggregator {
  addSample(sample: SpriteConflictSample): void
  finish(): SpriteConflictAggregateResult
}

export interface SpriteConflictsResolution {
  sampleEveryLines: number
  linesPerFrame: number
  samplesPerFrame: number
  sampledLines: number[]
  samplesRequested: number
  samplesCollected: number
  missedStops: number
  duplicateStops: number
  complete: boolean
  overlapMode: 'pixels' | 'bbox'
}

export interface SpriteConflictsRequest {
  target: SpriteConflictTarget
  build: BuildIdentity
  machine: MachineId
  videoStandard: VideoStandard
  labels: Record<string, number>
  prgPath?: string
  buildStore?: ArtifactStore
  model?: string
  runAddress?: number
  frames: number
  sampleEveryLines: number
  sprites: number[]
  includeCollisions: boolean
  resolvePixels: boolean
  includeImage: boolean
  includeReport: boolean
  resume: boolean
  serverVersion: string
  /** Test seam; production uses the derived wall budget. */
  timeoutMs?: number
}

export interface SpriteConflictSession {
  readonly checkpoint?: number
  readonly state?: string
  start(options: ViceSessionStartOptions): Promise<void>
  stop(): Promise<void>
  pause?(): Promise<void>
  registers(): Promise<ViceRegisterMap>
  readMemory(start: number, end: number, io?: boolean): Promise<number[]>
  readMemoryBank(bank: string, start: number, end: number): Promise<Buffer | number[]>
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
}

export interface SpriteConflictDeps {
  createSession: () => SpriteConflictSession
  primary?: SpriteConflictSession
  /**
   * Runs after sampling and session cleanup but before an optional primary
   * resume, so report/write failures leave the primary CPU stopped.
   */
  finalizeResult?: (result: SpriteConflictsResult) => Promise<void>
}

export interface SpriteConflictsResult {
  build: BuildIdentity
  serverVersion: string
  machine: MachineId
  frames: number
  resolution: SpriteConflictsResolution
  sprites: SpriteConflictSpriteSummary[]
  conflicts: SpriteConflict[]
  totals: SpriteConflictTotals
  multiplexers: SpriteMultiplexer[]
  collisions?: SpriteCollisionsResult
  warnings: string[]
  /** Internal rendered PNG; stripped from the JSON tool result. */
  png?: Buffer
  renderInfo?: { width: number; height: number; sha256: string }
}

export interface SpriteConflictResolveContext {
  store: ArtifactStore
  primary: { live: boolean; runningBuild?: BuildIdentity }
  lastBuild?: BuildResult
  videoStandard: VideoStandard
  model?: string
}

export interface ResolvedSpriteConflictsTarget {
  target: SpriteConflictTarget
  identity: BuildIdentity
  prgPath: string
  labels: Record<string, number>
  machine: MachineId
  videoStandard: VideoStandard
  model?: string
  runAddress?: number
  warnings: string[]
}

export interface SpriteConflictRenderInput {
  frames: number
  sampleEveryLines: number
  videoStandard: VideoStandard
  rsel?: boolean
  resolvePixels: boolean
  sprites: SpriteConflictSpriteSummary[]
  conflicts: SpriteConflict[]
  totals: SpriteConflictTotals
  multiplexers: SpriteMultiplexer[]
}

export interface SpriteConflictPng {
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
  if (trimmed === '') return 'The sprite conflict analysis failed.'
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`
}

function formatAddress(address: number): string {
  return `$${address.toString(16).padStart(4, '0')}`
}

function compareStrings(left: string, right: string): number {
  if (left === right) return 0
  return left < right ? -1 : 1
}

export function isSpriteConflictsMachine(machine: MachineId): boolean {
  return machine === 'c64' || machine === 'c128'
}

/** Standard VIC-II sprite dimensions after optional X/Y expansion. */
export function spriteDimensions(
  expandX: boolean,
  expandY: boolean
): { width: number; height: number } {
  return {
    width: SPRITE_WIDTH * (expandX ? 2 : 1),
    height: SPRITE_HEIGHT * (expandY ? 2 : 1)
  }
}

function spriteDataByte(
  data: Uint8Array | readonly number[] | undefined | null,
  index: number
): number {
  if (data === undefined || data === null) return 0
  return data[index] ?? 0
}

function spriteDataBit(
  data: Uint8Array | readonly number[] | undefined | null,
  bit: number
): number {
  return (spriteDataByte(data, bit >> 3) >> (7 - (bit & 7))) & 1
}

function normalizeSpriteData(data: Uint8Array | readonly number[]): Buffer {
  const bytes = Buffer.alloc(SPRITE_BYTES, 0)
  const limit = Math.min(SPRITE_BYTES, data.length)
  for (let index = 0; index < limit; index += 1) bytes[index] = data[index] ?? 0
  return bytes
}

function spriteDataSha256(data: Uint8Array | readonly number[]): string {
  return createHash('sha256').update(normalizeSpriteData(data)).digest('hex')
}

/**
 * Decode the 63-byte VIC-II sprite block into an opaque-pixel mask. Bit 1 is
 * opaque; multicolor pairs with value 00 are transparent. Expansion doubles
 * each source pixel horizontally/vertically.
 */
export function buildSpriteMask(
  data: Uint8Array | readonly number[],
  options: { expandX?: boolean; expandY?: boolean; multicolor?: boolean } = {}
): SpriteMask {
  const expandX = options.expandX ?? false
  const expandY = options.expandY ?? false
  const multicolor = options.multicolor ?? false
  const width = SPRITE_WIDTH * (expandX ? 2 : 1)
  const height = SPRITE_HEIGHT * (expandY ? 2 : 1)
  const opaque = new Uint8Array(width * height)
  let opaquePixels = 0

  for (let row = 0; row < SPRITE_HEIGHT; row += 1) {
    for (let column = 0; column < SPRITE_WIDTH; column += 1) {
      let pixelOpaque: boolean
      if (multicolor) {
        const pair = column >> 1
        const high = spriteDataBit(data, row * SPRITE_WIDTH + pair * 2)
        const low = spriteDataBit(data, row * SPRITE_WIDTH + pair * 2 + 1)
        pixelOpaque = ((high << 1) | low) !== 0
      } else {
        pixelOpaque = spriteDataBit(data, row * SPRITE_WIDTH + column) === 1
      }
      if (!pixelOpaque) continue
      const xStart = column * (expandX ? 2 : 1)
      const yStart = row * (expandY ? 2 : 1)
      const xCount = expandX ? 2 : 1
      const yCount = expandY ? 2 : 1
      for (let dy = 0; dy < yCount; dy += 1) {
        for (let dx = 0; dx < xCount; dx += 1) {
          const offset = (yStart + dy) * width + xStart + dx
          if (opaque[offset] !== 0) continue
          opaque[offset] = 1
          opaquePixels += 1
        }
      }
    }
  }

  return { width, height, opaque, opaquePixels }
}

export function spriteBox(x: number, y: number, width: number, height: number): SpriteBox {
  return { x, y, width, height }
}

export function boxIntersection(first: SpriteBox, second: SpriteBox): SpriteBox | undefined {
  const left = Math.max(first.x, second.x)
  const top = Math.max(first.y, second.y)
  const right = Math.min(first.x + first.width, second.x + second.width)
  const bottom = Math.min(first.y + first.height, second.y + second.height)
  if (right <= left || bottom <= top) return undefined
  return { x: left, y: top, width: right - left, height: bottom - top }
}

export function pixelOverlap(
  first: { x: number; y: number; mask: SpriteMask },
  second: { x: number; y: number; mask: SpriteMask }
): { overlap: boolean; pixelCount: number } {
  const left = Math.max(first.x, second.x)
  const top = Math.max(first.y, second.y)
  const right = Math.min(first.x + first.mask.width, second.x + second.mask.width)
  const bottom = Math.min(first.y + first.mask.height, second.y + second.mask.height)
  if (right <= left || bottom <= top) return { overlap: false, pixelCount: 0 }
  let pixelCount = 0
  for (let y = top; y < bottom; y += 1) {
    const firstRow = y - first.y
    const secondRow = y - second.y
    for (let x = left; x < right; x += 1) {
      const firstColumn = x - first.x
      const secondColumn = x - second.x
      if (
        first.mask.opaque[firstRow * first.mask.width + firstColumn] === 1 &&
        second.mask.opaque[secondRow * second.mask.width + secondColumn] === 1
      ) {
        pixelCount += 1
      }
    }
  }
  return { overlap: pixelCount > 0, pixelCount }
}

/**
 * Visible sprite-coordinate window for the standard display. Sprite Y is one
 * raster line before the first displayed sprite row, so the 25-row display
 * (raster 51-250) is [50, 250) on PAL and NTSC, and the 24-row display
 * (`$d011` RSEL=0, raster 55-246) is [54, 246). The 40-column horizontal
 * window is x=24..343 on both standards.
 */
export function spriteVisibleRect(videoStandard: VideoStandard, rsel = true): SpriteBox {
  void videoStandard
  return {
    x: VISIBLE_X,
    y: rsel ? VISIBLE_TOP_25_ROW : VISIBLE_TOP_24_ROW,
    width: VISIBLE_WIDTH,
    height: rsel ? VISIBLE_HEIGHT_25_ROW : VISIBLE_HEIGHT_24_ROW
  }
}

function xCoordinateLimit(videoStandard: VideoStandard): number {
  return videoStandard === 'NTSC' ? NTSC_X_COORDINATE_LIMIT : PAL_X_COORDINATE_LIMIT
}

/** Deterministic raster line sample points for one frame. */
export function spriteSampleLines(linesPerFrame: number, sampleEveryLines: number): number[] {
  if (!Number.isInteger(linesPerFrame) || linesPerFrame < 1) {
    throw new Error('Sprite conflicts linesPerFrame must be a positive integer.')
  }
  if (
    !Number.isInteger(sampleEveryLines) ||
    sampleEveryLines < MIN_SPRITE_CONFLICT_SAMPLE_EVERY_LINES ||
    sampleEveryLines > MAX_SPRITE_CONFLICT_SAMPLE_EVERY_LINES
  ) {
    throw new Error(
      `Sprite conflicts sampleEveryLines must be an integer between ${MIN_SPRITE_CONFLICT_SAMPLE_EVERY_LINES} and ${MAX_SPRITE_CONFLICT_SAMPLE_EVERY_LINES}.`
    )
  }
  const lines: number[] = []
  for (let line = 0; line < linesPerFrame; line += sampleEveryLines) lines.push(line)
  return lines
}

function bitsToSprites(mask: number): number[] {
  const result: number[] = []
  for (let index = 0; index < SPRITE_COUNT; index += 1) {
    if ((mask & (1 << index)) !== 0) result.push(index)
  }
  return result
}

function compareSpriteConflicts(left: SpriteConflict, right: SpriteConflict): number {
  if (left.frame !== right.frame) return left.frame - right.frame
  if (left.line !== right.line) return left.line - right.line
  const rank = KIND_RANK[left.kind] - KIND_RANK[right.kind]
  if (rank !== 0) return rank
  const leftA = left.sprites[0] ?? -1
  const rightA = right.sprites[0] ?? -1
  if (leftA !== rightA) return leftA - rightA
  const leftB = left.sprites[1] ?? -1
  const rightB = right.sprites[1] ?? -1
  if (leftB !== rightB) return leftB - rightB
  return compareStrings(JSON.stringify(left), JSON.stringify(right))
}

interface InternalSpriteSummary {
  index: number
  activeSamples: number
  frames: Set<number>
  xMin?: number
  xMax?: number
  yMin?: number
  yMax?: number
  pointers: Set<number>
  addresses: Set<number>
  expandX: boolean
  expandY: boolean
  priority: boolean
  multicolor: boolean
  overlaps: number
  duplicatePointers: number
  duplicateData: number
  pointerNonVisible: number
  offscreenSamples: number
  edgeSamples: number
  wrapSamples: number
  multiplexerFrames: number
  positions: Map<string, SpriteConflictPosition>
  positionsOmitted: number
}

interface FrameMultiplexerEntry {
  line: number
  key: string
  config: Omit<SpriteMultiplexerConfiguration, 'firstLine' | 'lastLine' | 'samples'>
}

function createInternalSummary(index: number): InternalSpriteSummary {
  return {
    index,
    activeSamples: 0,
    frames: new Set(),
    pointers: new Set(),
    addresses: new Set(),
    expandX: false,
    expandY: false,
    priority: false,
    multicolor: false,
    overlaps: 0,
    duplicatePointers: 0,
    duplicateData: 0,
    pointerNonVisible: 0,
    offscreenSamples: 0,
    edgeSamples: 0,
    wrapSamples: 0,
    multiplexerFrames: 0,
    positions: new Map(),
    positionsOmitted: 0
  }
}

function finalizeSummary(summary: InternalSpriteSummary): SpriteConflictSpriteSummary {
  const positions = [...summary.positions.values()].sort((left, right) => {
    if (left.y !== right.y) return left.y - right.y
    if (left.x !== right.x) return left.x - right.x
    if (left.width !== right.width) return left.width - right.width
    return left.height - right.height
  })
  return {
    index: summary.index,
    activeSamples: summary.activeSamples,
    framesActive: summary.frames.size,
    ...(summary.xMin !== undefined && summary.xMax !== undefined
      ? { xRange: { min: summary.xMin, max: summary.xMax } }
      : {}),
    ...(summary.yMin !== undefined && summary.yMax !== undefined
      ? { yRange: { min: summary.yMin, max: summary.yMax } }
      : {}),
    pointers: [...summary.pointers].sort((left, right) => left - right),
    addresses: [...summary.addresses].sort((left, right) => left - right),
    expandX: summary.expandX,
    expandY: summary.expandY,
    priority: summary.priority,
    multicolor: summary.multicolor,
    overlaps: summary.overlaps,
    duplicatePointers: summary.duplicatePointers,
    duplicateData: summary.duplicateData,
    pointerNonVisible: summary.pointerNonVisible,
    offscreenSamples: summary.offscreenSamples,
    edgeSamples: summary.edgeSamples,
    wrapSamples: summary.wrapSamples,
    multiplexerFrames: summary.multiplexerFrames,
    positions,
    positionsOmitted: summary.positionsOmitted
  }
}

function emptyByKind(): Record<SpriteConflictKind, number> {
  return {
    overlap: 0,
    'duplicate-pointer': 0,
    'duplicate-data': 0,
    'pointer-non-visible': 0,
    offscreen: 0,
    edge: 0,
    wrap: 0
  }
}

interface CollisionAccumulator {
  latchReads: number
  spriteSpriteRaw: number
  spriteBackgroundRaw: number
  observedSpriteSpriteSamples: number
  observedSpriteBackgroundSamples: number
  geometricSpriteSpriteSamples: number
  matchedSamples: number
  latchOnlySamples: number
  geometricOnlySamples: number
  predictedMask: number
  observedMask: number
}

/**
 * Create a streaming conflict aggregator. Samples are expected in ascending
 * frame/line order (the coordinator feeds them in that order); the pure
 * `aggregateSpriteConflicts` helper sorts input samples before feeding.
 */
export function createSpriteConflictAggregator(
  options: SpriteConflictAggregateOptions
): SpriteConflictAggregator {
  const selected = [...new Set(options.sprites)].sort((left, right) => left - right)
  const selectedSet = new Set(selected)
  const conflictCap = options.conflictCap ?? SPRITE_CONFLICT_CAP
  const multiplexerCap = options.multiplexerCap ?? SPRITE_CONFLICT_CAP
  if (!Number.isInteger(conflictCap) || conflictCap < 1) {
    throw new Error('Sprite conflicts conflictCap must be a positive integer.')
  }
  if (!Number.isInteger(multiplexerCap) || multiplexerCap < 1) {
    throw new Error('Sprite conflicts multiplexerCap must be a positive integer.')
  }
  const summaries = new Map<number, InternalSpriteSummary>()
  for (const index of selected) summaries.set(index, createInternalSummary(index))
  const conflicts: SpriteConflict[] = []
  let conflictTotal = 0
  let conflictOmitted = 0
  const byKind = emptyByKind()
  const multiplexers: SpriteMultiplexer[] = []
  let multiplexerTotal = 0
  let multiplexerOmitted = 0
  let multiplexerHazards = 0
  let sampleCount = 0
  const collision: CollisionAccumulator | undefined = options.includeCollisions
    ? {
        latchReads: 0,
        spriteSpriteRaw: 0,
        spriteBackgroundRaw: 0,
        observedSpriteSpriteSamples: 0,
        observedSpriteBackgroundSamples: 0,
        geometricSpriteSpriteSamples: 0,
        matchedSamples: 0,
        latchOnlySamples: 0,
        geometricOnlySamples: 0,
        predictedMask: 0,
        observedMask: 0
      }
    : undefined

  let currentFrame: number | undefined
  let frameActive = new Map<number, FrameMultiplexerEntry[]>()
  const extraWarnings: string[] = []
  let finished = false

  const finalizeFrame = (): void => {
    if (currentFrame === undefined) return
    const frame = currentFrame
    for (const sprite of [...frameActive.keys()].sort((left, right) => left - right)) {
      const entries = frameActive.get(sprite) ?? []
      if (entries.length === 0) continue
      const configurations = new Map<string, SpriteMultiplexerConfiguration>()
      let changes = 0
      let previousKey: string | undefined
      for (const entry of entries) {
        if (previousKey !== undefined && entry.key !== previousKey) changes += 1
        previousKey = entry.key
        const existing = configurations.get(entry.key)
        if (existing) {
          existing.lastLine = entry.line
          existing.samples += 1
        } else {
          configurations.set(entry.key, {
            ...entry.config,
            firstLine: entry.line,
            lastLine: entry.line,
            samples: 1
          })
        }
      }
      if (configurations.size < 2) continue
      const allConfigurations = [...configurations.values()]
      const sortedByY = [...allConfigurations].sort(
        (left, right) => left.y - right.y || left.firstLine - right.firstLine
      )
      let overlappingRanges = false
      let minVerticalGapLines = Number.POSITIVE_INFINITY
      let previousMaxEnd = Number.NEGATIVE_INFINITY
      for (const config of sortedByY) {
        const start = config.y
        const end = config.y + config.height
        if (start < previousMaxEnd) {
          overlappingRanges = true
          minVerticalGapLines = 0
        } else if (Number.isFinite(previousMaxEnd)) {
          const gap = Math.max(0, start - previousMaxEnd)
          if (gap < minVerticalGapLines) minVerticalGapLines = gap
        }
        if (end > previousMaxEnd) previousMaxEnd = end
      }
      if (!Number.isFinite(minVerticalGapLines)) minVerticalGapLines = 0
      const storedConfigurations = allConfigurations.slice(0, MAX_CONFIGURATIONS_PER_MULTIPLEXER)
      const hazard = overlappingRanges
      const entry: SpriteMultiplexer = {
        sprite,
        frame,
        samples: entries.length,
        changes,
        configurations: storedConfigurations,
        configurationsOmitted: Math.max(
          0,
          allConfigurations.length - MAX_CONFIGURATIONS_PER_MULTIPLEXER
        ),
        minVerticalGapLines: overlappingRanges ? 0 : minVerticalGapLines,
        overlappingRanges,
        hazard
      }
      multiplexerTotal += 1
      if (multiplexers.length < multiplexerCap) multiplexers.push(entry)
      else multiplexerOmitted += 1
      const summary = summaries.get(sprite)
      if (summary) summary.multiplexerFrames += 1
      if (hazard) multiplexerHazards += 1
    }
    frameActive = new Map()
  }

  const add = (sample: SpriteConflictSample): void => {
    if (finished) throw new Error('Sprite conflict aggregator was already finished.')
    if (currentFrame !== undefined && sample.frame !== currentFrame) finalizeFrame()
    currentFrame = sample.frame
    sampleCount += 1

    const active = sample.sprites
      .filter((sprite) => sprite.enabled && selectedSet.has(sprite.index))
      .sort((left, right) => left.index - right.index)
    const geometry = new Map<
      number,
      {
        sprite: SpriteConflictSampledSprite
        box: SpriteBox
        readable: boolean
        data?: Buffer
        dataSha256?: string
        mask?: SpriteMask
      }
    >()
    const bankStart = sample.vicBank * 0x4000
    const bankEnd = bankStart + 0x3fff

    for (const sprite of active) {
      const summary = summaries.get(sprite.index)
      if (summary) {
        summary.activeSamples += 1
        summary.frames.add(sample.frame)
        summary.xMin = summary.xMin === undefined ? sprite.x : Math.min(summary.xMin, sprite.x)
        summary.xMax = summary.xMax === undefined ? sprite.x : Math.max(summary.xMax, sprite.x)
        summary.yMin = summary.yMin === undefined ? sprite.y : Math.min(summary.yMin, sprite.y)
        summary.yMax = summary.yMax === undefined ? sprite.y : Math.max(summary.yMax, sprite.y)
        summary.pointers.add(sprite.pointer)
        summary.addresses.add(sprite.dataAddress)
        if (sprite.expandX) summary.expandX = true
        if (sprite.expandY) summary.expandY = true
        if (sprite.priority) summary.priority = true
        if (sprite.multicolor) summary.multicolor = true
        const dimensions = spriteDimensions(sprite.expandX, sprite.expandY)
        const key = `${sprite.x},${sprite.y},${dimensions.width},${dimensions.height}`
        const existingPosition = summary.positions.get(key)
        if (existingPosition) {
          existingPosition.samples += 1
        } else if (summary.positions.size < MAX_POSITIONS_PER_SPRITE) {
          summary.positions.set(key, {
            x: sprite.x,
            y: sprite.y,
            width: dimensions.width,
            height: dimensions.height,
            samples: 1
          })
        } else {
          summary.positionsOmitted += 1
        }
      }

      const dimensions = spriteDimensions(sprite.expandX, sprite.expandY)
      const box = spriteBox(sprite.x, sprite.y, dimensions.width, dimensions.height)
      const readable =
        sprite.data !== null &&
        sprite.data !== undefined &&
        sprite.dataError === undefined &&
        Number.isInteger(sprite.dataAddress) &&
        sprite.dataAddress >= bankStart &&
        sprite.dataAddress + SPRITE_BYTES - 1 <= bankEnd
      let data: Buffer | undefined
      let mask: SpriteMask | undefined
      let dataSha256: string | undefined
      if (readable && sprite.data !== null && sprite.data !== undefined) {
        data = normalizeSpriteData(sprite.data)
        dataSha256 = spriteDataSha256(sprite.data)
        if (options.resolvePixels) {
          mask = buildSpriteMask(data, {
            expandX: sprite.expandX,
            expandY: sprite.expandY,
            multicolor: sprite.multicolor
          })
        }
      }
      geometry.set(sprite.index, {
        sprite,
        box,
        readable,
        ...(data !== undefined ? { data } : {}),
        ...(dataSha256 !== undefined ? { dataSha256 } : {}),
        ...(mask !== undefined ? { mask } : {})
      })

      const configDimensions = dimensions
      const configKey = [
        sprite.x,
        sprite.y,
        sprite.pointer,
        sprite.dataAddress,
        sprite.expandX ? 1 : 0,
        sprite.expandY ? 1 : 0
      ].join('|')
      let entriesForSprite = frameActive.get(sprite.index)
      if (!entriesForSprite) {
        entriesForSprite = []
        frameActive.set(sprite.index, entriesForSprite)
      }
      entriesForSprite.push({
        line: sample.line,
        key: configKey,
        config: {
          x: sprite.x,
          y: sprite.y,
          pointer: sprite.pointer,
          address: sprite.dataAddress,
          width: configDimensions.width,
          height: configDimensions.height,
          expandX: sprite.expandX,
          expandY: sprite.expandY
        }
      })
    }

    const sampleConflicts: SpriteConflict[] = []
    let predictedMask = 0

    for (let firstIndex = 0; firstIndex < active.length; firstIndex += 1) {
      const first = active[firstIndex]
      if (!first) continue
      const firstGeometry = geometry.get(first.index)
      if (!firstGeometry) continue
      for (let secondIndex = firstIndex + 1; secondIndex < active.length; secondIndex += 1) {
        const second = active[secondIndex]
        if (!second) continue
        const secondGeometry = geometry.get(second.index)
        if (!secondGeometry) continue
        const intersection = boxIntersection(firstGeometry.box, secondGeometry.box)
        if (!intersection) continue
        if (options.resolvePixels) {
          if (
            !firstGeometry.readable ||
            !secondGeometry.readable ||
            !firstGeometry.mask ||
            !secondGeometry.mask
          ) {
            continue
          }
          const pixels = pixelOverlap(
            { x: first.x, y: first.y, mask: firstGeometry.mask },
            { x: second.x, y: second.y, mask: secondGeometry.mask }
          )
          if (pixels.overlap) {
            predictedMask |= (1 << first.index) | (1 << second.index)
            sampleConflicts.push({
              kind: 'overlap',
              frame: sample.frame,
              line: sample.line,
              sprites: [first.index, second.index],
              mode: 'pixels',
              pixelCount: pixels.pixelCount,
              overlap: intersection
            })
          }
        } else {
          predictedMask |= (1 << first.index) | (1 << second.index)
          sampleConflicts.push({
            kind: 'overlap',
            frame: sample.frame,
            line: sample.line,
            sprites: [first.index, second.index],
            mode: 'bbox',
            overlap: intersection
          })
        }
      }
    }

    for (let firstIndex = 0; firstIndex < active.length; firstIndex += 1) {
      const first = active[firstIndex]
      if (!first) continue
      for (let secondIndex = firstIndex + 1; secondIndex < active.length; secondIndex += 1) {
        const second = active[secondIndex]
        if (!second) continue
        if (first.pointer === second.pointer) {
          sampleConflicts.push({
            kind: 'duplicate-pointer',
            frame: sample.frame,
            line: sample.line,
            sprites: [first.index, second.index],
            pointer: first.pointer,
            address: first.dataAddress
          })
        }
      }
    }

    for (let firstIndex = 0; firstIndex < active.length; firstIndex += 1) {
      const first = active[firstIndex]
      if (!first) continue
      const firstGeometry = geometry.get(first.index)
      if (!firstGeometry) continue
      for (let secondIndex = firstIndex + 1; secondIndex < active.length; secondIndex += 1) {
        const second = active[secondIndex]
        if (!second) continue
        if (first.pointer === second.pointer) continue
        const secondGeometry = geometry.get(second.index)
        if (!secondGeometry) continue
        if (
          !firstGeometry.readable ||
          !secondGeometry.readable ||
          firstGeometry.dataSha256 === undefined ||
          secondGeometry.dataSha256 === undefined
        ) {
          continue
        }
        if (firstGeometry.dataSha256 === secondGeometry.dataSha256) {
          sampleConflicts.push({
            kind: 'duplicate-data',
            frame: sample.frame,
            line: sample.line,
            sprites: [first.index, second.index],
            pointers: [first.pointer, second.pointer],
            addresses: [first.dataAddress, second.dataAddress],
            dataSha256: firstGeometry.dataSha256
          })
        }
      }
    }

    const visible = spriteVisibleRect(options.videoStandard, sample.rsel ?? true)
    const maxX = xCoordinateLimit(options.videoStandard)
    for (const sprite of active) {
      const entry = geometry.get(sprite.index)
      if (!entry) continue
      if (!entry.readable) {
        const reason =
          sprite.dataError ??
          (sprite.data === null || sprite.data === undefined
            ? 'sprite data is unavailable'
            : `sprite data block ${formatAddress(sprite.dataAddress)} is outside the VIC-visible memory bank ${formatAddress(bankStart)}-${formatAddress(bankEnd)}`)
        sampleConflicts.push({
          kind: 'pointer-non-visible',
          frame: sample.frame,
          line: sample.line,
          sprites: [sprite.index],
          pointer: sprite.pointer,
          address: sprite.dataAddress,
          reason
        })
      }
      const { box } = entry
      const intersection = boxIntersection(box, visible)
      if (!intersection) {
        sampleConflicts.push({
          kind: 'offscreen',
          frame: sample.frame,
          line: sample.line,
          sprites: [sprite.index],
          x: box.x,
          y: box.y,
          width: box.width,
          height: box.height,
          visible: { ...visible }
        })
      } else if (intersection.width < box.width || intersection.height < box.height) {
        const edges: Array<'left' | 'right' | 'top' | 'bottom'> = []
        if (box.x < visible.x) edges.push('left')
        if (box.x + box.width > visible.x + visible.width) edges.push('right')
        if (box.y < visible.y) edges.push('top')
        if (box.y + box.height > visible.y + visible.height) edges.push('bottom')
        sampleConflicts.push({
          kind: 'edge',
          frame: sample.frame,
          line: sample.line,
          sprites: [sprite.index],
          x: box.x,
          y: box.y,
          width: box.width,
          height: box.height,
          edges
        })
      }
      const axes: Array<'x' | 'y'> = []
      if (box.x + box.width > maxX) axes.push('x')
      if (box.y + box.height > Y_COORDINATE_LIMIT) axes.push('y')
      if (axes.length > 0) {
        sampleConflicts.push({
          kind: 'wrap',
          frame: sample.frame,
          line: sample.line,
          sprites: [sprite.index],
          x: box.x,
          y: box.y,
          width: box.width,
          height: box.height,
          axes,
          boundaries: { maxX, maxY: Y_COORDINATE_LIMIT }
        })
      }
    }

    sampleConflicts.sort(compareSpriteConflicts)
    for (const conflict of sampleConflicts) {
      conflictTotal += 1
      byKind[conflict.kind] += 1
      for (const index of conflict.sprites) {
        const summary = summaries.get(index)
        if (!summary) continue
        switch (conflict.kind) {
          case 'overlap':
            summary.overlaps += 1
            break
          case 'duplicate-pointer':
            summary.duplicatePointers += 1
            break
          case 'duplicate-data':
            summary.duplicateData += 1
            break
          case 'pointer-non-visible':
            summary.pointerNonVisible += 1
            break
          case 'offscreen':
            summary.offscreenSamples += 1
            break
          case 'edge':
            summary.edgeSamples += 1
            break
          case 'wrap':
            summary.wrapSamples += 1
            break
        }
      }
      if (conflicts.length < conflictCap) conflicts.push(conflict)
      else conflictOmitted += 1
    }

    if (collision) {
      const latch = sample.collision
      if (latch) {
        collision.latchReads += 1
        const raw = latch.spriteSprite & 0xff
        const background = latch.spriteBackground & 0xff
        collision.spriteSpriteRaw |= raw
        collision.spriteBackgroundRaw |= background
        collision.observedMask |= raw
        if (raw !== 0) collision.observedSpriteSpriteSamples += 1
        if (background !== 0) collision.observedSpriteBackgroundSamples += 1
      }
      if (predictedMask !== 0) collision.geometricSpriteSpriteSamples += 1
      collision.predictedMask |= predictedMask
      const raw = (latch?.spriteSprite ?? 0) & 0xff
      const predicted = predictedMask & 0xff
      if (raw === predicted) {
        collision.matchedSamples += 1
      } else {
        if ((raw & ~predicted) !== 0) collision.latchOnlySamples += 1
        if ((predicted & ~raw) !== 0) collision.geometricOnlySamples += 1
      }
    }
  }

  const finish = (): SpriteConflictAggregateResult => {
    if (finished) throw new Error('Sprite conflict aggregator was already finished.')
    finished = true
    finalizeFrame()
    multiplexers.sort((left, right) => {
      if (left.frame !== right.frame) return left.frame - right.frame
      return left.sprite - right.sprite
    })

    const sampleLines = spriteSampleLines(options.linesPerFrame, options.sampleEveryLines)
    const warnings: string[] = []
    const seenWarnings = new Set<string>()
    const pushWarning = (message: string): void => {
      if (seenWarnings.has(message)) return
      seenWarnings.add(message)
      warnings.push(message)
    }
    for (const message of [...(options.warnings ?? []), ...extraWarnings]) pushWarning(message)
    pushWarning(
      `sprite_conflicts samples VIC-II state every ${options.sampleEveryLines} raster line(s) (${sampleLines.length} sample(s) per frame); mid-line changes, multiplexing, sprite data changes and collisions between samples can be missed.`
    )
    if (sampleLines.length === 1) {
      pushWarning(
        `sampleEveryLines ${options.sampleEveryLines} leaves only raster line 0 sampled per frame (linesPerFrame ${options.linesPerFrame}); reduce sampleEveryLines to detect mid-frame changes.`
      )
    }
    if (!options.resolvePixels) {
      pushWarning(
        'resolvePixels is false: overlap detection uses sprite bounding boxes only and can report false positives when transparent pixels do not actually overlap.'
      )
    }
    if (options.includeCollisions) {
      pushWarning(
        'includeCollisions reads sprite collision latches $d01e/$d01f, which are read-to-clear on hardware and sampling reads can consume latches expected by the running program; geometric predictions are sampled and can miss collisions between samples.'
      )
      if (selected.length < SPRITE_COUNT) {
        pushWarning(
          `Sprite selection is restricted to sprite(s) ${selected.join(', ')}; collision latch bits for unselected sprites are still read and may appear as latch-only observations.`
        )
      }
    } else {
      pushWarning(
        'Sprite collision registers $d01e/$d01f were not read (side-effect-free default); geometric predictions are sampled and do not prove no collisions occurred.'
      )
    }
    if (multiplexerHazards > 0) {
      pushWarning(
        `Detected ${multiplexerHazards} multiplexer hazard(s) where the same sprite index changed position/pointer within a frame with overlapping vertical ranges; sampling every ${options.sampleEveryLines} line(s) may miss additional changes.`
      )
    }
    if (conflictOmitted > 0) {
      pushWarning(
        `Stored conflicts were capped at ${conflictCap}; totals.conflicts retains all ${conflictTotal} conflicts.`
      )
    }
    if (multiplexerOmitted > 0) {
      pushWarning(
        `Stored multiplexers were capped at ${multiplexerCap}; totals.multiplexers retains all ${multiplexerTotal}.`
      )
    }

    const sprites = [...summaries.values()]
      .sort((left, right) => left.index - right.index)
      .map(finalizeSummary)
    const totals: SpriteConflictTotals = {
      conflicts: conflictTotal,
      storedConflicts: conflicts.length,
      omittedConflicts: conflictOmitted,
      multiplexers: multiplexerTotal,
      storedMultiplexers: multiplexers.length,
      omittedMultiplexers: multiplexerOmitted,
      samples: sampleCount,
      byKind
    }
    const result: SpriteConflictAggregateResult = {
      sprites,
      conflicts,
      totals,
      multiplexers,
      warnings
    }
    if (collision) {
      result.collisions = {
        latchReads: collision.latchReads,
        spriteSpriteRaw: collision.spriteSpriteRaw,
        spriteBackgroundRaw: collision.spriteBackgroundRaw,
        observedSpriteSpriteSamples: collision.observedSpriteSpriteSamples,
        observedSpriteBackgroundSamples: collision.observedSpriteBackgroundSamples,
        geometricSpriteSpriteSamples: collision.geometricSpriteSpriteSamples,
        matchedSamples: collision.matchedSamples,
        latchOnlySamples: collision.latchOnlySamples,
        geometricOnlySamples: collision.geometricOnlySamples,
        predictedSprites: bitsToSprites(collision.predictedMask),
        observedSprites: bitsToSprites(collision.observedMask),
        note: 'Latch reads are sampled and may consume latches; geometric predictions use sampled sprite masks and can miss collisions between samples.'
      }
    }
    return result
  }

  return { addSample: add, finish }
}

/** Pure aggregation over an arbitrary sample list (sorted deterministically). */
export function aggregateSpriteConflicts(
  samples: SpriteConflictSample[],
  options: SpriteConflictAggregateOptions
): SpriteConflictAggregateResult {
  const aggregator = createSpriteConflictAggregator(options)
  const sorted = [...samples].sort(
    (left, right) =>
      left.frame - right.frame ||
      left.line - right.line ||
      compareStrings(JSON.stringify(left), JSON.stringify(right))
  )
  for (const sample of sorted) aggregator.addSample(sample)
  return aggregator.finish()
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

function drawRectOutline(
  png: PNG,
  x: number,
  y: number,
  width: number,
  height: number,
  color: readonly [number, number, number]
): void {
  drawRect(png, x, y, width, 1, color)
  drawRect(png, x, y + height - 1, width, 1, color)
  drawRect(png, x, y, 1, height, color)
  drawRect(png, x + width - 1, y, 1, height, color)
}

/**
 * Render a deterministic PNG overlap/position map: the 40x25 visible screen
 * grid at 1:1 pixel scale with each observed sprite bounding box in its fixed
 * sprite-index color, plus stored overlap conflict rectangles highlighted.
 */
export function renderSpriteConflictsPng(input: SpriteConflictRenderInput): SpriteConflictPng {
  const width = PNG_MARGIN * 2 + PNG_BOARD_WIDTH
  const height = PNG_HEADER_HEIGHT + PNG_BOARD_HEIGHT + PNG_FOOTER_HEIGHT
  const png = new PNG({ width, height })
  drawRect(png, 0, 0, width, height, PNG_BACKGROUND)
  const boardLeft = PNG_MARGIN
  const boardTop = PNG_HEADER_HEIGHT
  drawRect(png, boardLeft - 1, boardTop - 1, PNG_BOARD_WIDTH + 2, PNG_BOARD_HEIGHT + 2, PNG_BORDER)

  const visible = spriteVisibleRect(input.videoStandard, input.rsel ?? true)
  const clampX = (x: number): number => Math.max(0, Math.min(PNG_BOARD_WIDTH, x))
  const clampY = (y: number): number => Math.max(0, Math.min(PNG_BOARD_HEIGHT, y))

  for (const sprite of input.sprites) {
    const color = SPRITE_COLORS[sprite.index % SPRITE_COLORS.length] ?? PNG_TEXT
    for (const position of sprite.positions) {
      const x = position.x - visible.x
      const y = position.y - visible.y
      const left = clampX(x)
      const top = clampY(y)
      const right = clampX(x + position.width)
      const bottom = clampY(y + position.height)
      if (right <= left || bottom <= top) continue
      drawRect(png, boardLeft + left, boardTop + top, right - left, bottom - top, color)
    }
  }
  for (const conflict of input.conflicts) {
    if (conflict.kind !== 'overlap') continue
    const rect = conflict.overlap
    const x = rect.x - visible.x
    const y = rect.y - visible.y
    const left = clampX(x)
    const top = clampY(y)
    const right = clampX(x + rect.width)
    const bottom = clampY(y + rect.height)
    if (right <= left || bottom <= top) continue
    drawRectOutline(png, boardLeft + left, boardTop + top, right - left, bottom - top, PNG_CONFLICT)
  }

  drawText(png, 'SPRITE CONFLICTS', PNG_MARGIN, 6)
  drawText(
    png,
    `FRAMES ${input.frames} STEP ${input.sampleEveryLines}L ${input.resolvePixels ? 'PIXELS' : 'BBOX'}`,
    PNG_MARGIN,
    18
  )
  drawText(
    png,
    `CONFLICTS ${input.totals.conflicts} STORED ${input.totals.storedConflicts} MUX ${input.totals.multiplexers}`,
    PNG_MARGIN,
    30
  )
  const footerTop = boardTop + PNG_BOARD_HEIGHT + 8
  drawText(png, 'SAMPLED OVERLAP MAP', PNG_MARGIN, footerTop)
  for (let index = 0; index < SPRITE_COUNT; index += 1) {
    const swatchX = PNG_MARGIN + index * 40
    drawRect(png, swatchX, footerTop + 12, 8, 8, SPRITE_COLORS[index] ?? PNG_TEXT)
    drawText(png, `${index}`, swatchX + 12, footerTop + 13)
  }

  const bytes = PNG.sync.write(png)
  return {
    png: bytes,
    width,
    height,
    sha256: createHash('sha256').update(bytes).digest('hex')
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

/** Resolve one verified immutable build target for sprite conflict analysis. */
export async function resolveSpriteConflictsTarget(
  target: SpriteConflictTarget,
  context: SpriteConflictResolveContext
): Promise<ResolvedSpriteConflictsTarget> {
  if (target !== 'primary' && target !== 'isolated') {
    throw new Error('Sprite conflict analysis target must be "primary" or "isolated".')
  }
  if (target === 'primary') {
    if (!context.primary.live || !context.primary.runningBuild) {
      throw new Error(
        'Sprite conflict analysis target "primary" requires a live primary session with a verified running build identity; call run or start first.'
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
      'Sprite conflict analysis target "isolated" requires a verified build in the builds/ store; build the project before retrying.'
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
          `The running primary build "${identity.buildId}" differs from the last build "${lastIdentity.buildId}"; the isolated sprite conflict analysis run uses the running primary build.`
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

export function spriteConflictsTimeoutMs(
  sampleCount: number,
  frames: number,
  refreshHz: number | null
): number {
  const frameMs =
    refreshHz !== null && refreshHz > 0 ? Math.ceil((Math.max(1, frames) / refreshHz) * 1000) : 0
  const budget =
    frameMs * 2 +
    Math.max(1, sampleCount) * SPRITE_CONFLICTS_PER_STOP_MS +
    SPRITE_CONFLICTS_TIMEOUT_MARGIN_MS
  return Math.min(
    MAX_SPRITE_CONFLICT_TIMEOUT_MS,
    Math.max(SPRITE_CONFLICTS_TIMEOUT_FLOOR_MS, Math.ceil(budget))
  )
}

function timeoutMessage(budgetMs: number, detail: string): string {
  return `Sprite conflict analysis timed out after ${budgetMs} ms while ${detail}; reduce frames or increase sampleEveryLines and retry.`
}

function cleanupTimeoutMessage(budgetMs: number): string {
  return `Sprite conflict analysis timed out during cleanup after ${budgetMs} ms; stop the emulator and retry.`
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

async function resumeAndWait(session: SpriteConflictSession, timeoutMs: number): Promise<StopInfo> {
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
  session: SpriteConflictSession,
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
        `Sprite conflict analysis saw an unexpected stop before the program entry (PC ${formatAddress(stop.pc)}); remove other breakpoints and watchpoints and retry.`
      )
    }
  } catch (error) {
    currentWait?.catch(() => undefined)
    runTracked?.catch(() => undefined)
    runFailure?.catch(() => undefined)
    if (error instanceof Error && STOP_TIMEOUT_PATTERN.test(error.message)) {
      throw timeoutError()
    }
    throw error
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

function validateRequestOptions(request: SpriteConflictsRequest): void {
  if (
    !Number.isInteger(request.frames) ||
    request.frames < MIN_SPRITE_CONFLICT_FRAMES ||
    request.frames > MAX_SPRITE_CONFLICT_FRAMES
  ) {
    throw new Error(
      `Sprite conflicts frames must be an integer between ${MIN_SPRITE_CONFLICT_FRAMES} and ${MAX_SPRITE_CONFLICT_FRAMES}.`
    )
  }
  if (
    !Number.isInteger(request.sampleEveryLines) ||
    request.sampleEveryLines < MIN_SPRITE_CONFLICT_SAMPLE_EVERY_LINES ||
    request.sampleEveryLines > MAX_SPRITE_CONFLICT_SAMPLE_EVERY_LINES
  ) {
    throw new Error(
      `Sprite conflicts sampleEveryLines must be an integer between ${MIN_SPRITE_CONFLICT_SAMPLE_EVERY_LINES} and ${MAX_SPRITE_CONFLICT_SAMPLE_EVERY_LINES}.`
    )
  }
  if (!Array.isArray(request.sprites) || request.sprites.length === 0) {
    throw new Error(
      'Sprite conflicts sprites must be a non-empty array of unique integers from 0 to 7.'
    )
  }
  const seen = new Set<number>()
  for (const sprite of request.sprites) {
    if (!Number.isInteger(sprite) || sprite < 0 || sprite > 7) {
      throw new Error('Sprite conflicts sprites must be integers from 0 to 7 with no duplicates.')
    }
    if (seen.has(sprite)) {
      throw new Error(
        'Sprite conflicts sprites must be a non-empty array of unique integers from 0 to 7.'
      )
    }
    seen.add(sprite)
  }
  if (request.target !== 'primary' && request.target !== 'isolated') {
    throw new Error('Sprite conflicts target must be "primary" or "isolated".')
  }
  if (request.target === 'isolated' && request.resume === true) {
    throw new Error(
      'Sprite conflicts resume is only supported for target "primary"; omit resume or use target "primary".'
    )
  }
  for (const key of [
    'includeCollisions',
    'resolvePixels',
    'includeImage',
    'includeReport',
    'resume'
  ] as const) {
    if (typeof request[key] !== 'boolean') {
      throw new Error(`Sprite conflicts ${key} must be a boolean.`)
    }
  }
  if (
    request.timeoutMs !== undefined &&
    (typeof request.timeoutMs !== 'number' ||
      !Number.isFinite(request.timeoutMs) ||
      request.timeoutMs <= 0)
  ) {
    throw new Error('Sprite conflicts timeoutMs must be a positive finite number.')
  }
}

function stopTimeoutDetail(line: number): string {
  return `waiting for raster line ${line}`
}

/**
 * Run raster-line sprite sampling against the live primary session or a fresh
 * isolated VICE session. Checkpoints are removed in finally; the isolated
 * child is always stopped; the primary CPU is left stopped unless resume:true
 * and the run plus optional report write succeeded.
 */
export async function runSpriteConflicts(
  request: SpriteConflictsRequest,
  deps: SpriteConflictDeps
): Promise<SpriteConflictsResult> {
  validateRequestOptions(request)
  if (!isSpriteConflictsMachine(request.machine)) {
    throw new Error(UNSUPPORTED_SPRITE_CONFLICTS_MACHINE_MESSAGE)
  }
  const profile = machineProfile(request.machine, request.videoStandard)
  if (profile.cyclesPerLine === null || profile.linesPerFrame === null || !profile.supportsVicII) {
    throw new Error(UNSUPPORTED_SPRITE_CONFLICTS_MACHINE_MESSAGE)
  }
  const linesPerFrame = profile.linesPerFrame
  const cyclesPerLine = profile.cyclesPerLine
  const sampleLines = spriteSampleLines(linesPerFrame, request.sampleEveryLines)
  if (request.target === 'isolated' && request.prgPath === undefined) {
    throw new Error(
      'Sprite conflict analysis target "isolated" requires a verified build PRG; build the project before retrying.'
    )
  }
  if (request.target === 'primary' && deps.primary === undefined) {
    throw new Error(
      'Sprite conflict analysis target "primary" requires the live primary session; call run or start first.'
    )
  }
  const selectedSprites = [...new Set(request.sprites)].sort((left, right) => left - right)
  const gapStop = sampleLines.length === 1
  const stopCount =
    request.frames * sampleLines.length + Math.max(0, request.frames - 1) * (gapStop ? 1 : 0)
  const budgetMs =
    request.timeoutMs ?? spriteConflictsTimeoutMs(stopCount, request.frames, profile.refreshHz)
  const deadline = Date.now() + budgetMs
  let session: SpriteConflictSession | undefined
  const ownsSession = request.target === 'isolated'
  const alignAfterEntry =
    ownsSession && request.machine === 'c64' && request.runAddress !== undefined
  const toDelete = new Map<number, InternalCheckpointOwner>()
  const stopWarnings: string[] = []
  const ddrWarnings = new Set<string>()
  const sampledRsel = { value: true }
  let characterRomWarningAdded = false
  let matchedStops = 0
  let missedStops = 0
  let duplicateStops = 0
  let samplesCollected = 0
  let failure: unknown
  let cleanupFailure: Error | undefined
  let result: SpriteConflictsResult | undefined

  const aggregator = createSpriteConflictAggregator({
    frames: request.frames,
    sampleEveryLines: request.sampleEveryLines,
    linesPerFrame,
    videoStandard: request.videoStandard,
    sprites: selectedSprites,
    includeCollisions: request.includeCollisions,
    resolvePixels: request.resolvePixels,
    warnings: stopWarnings
  })

  const createCheckpoint = async (options: CheckpointOptions, detail: string): Promise<number> => {
    let pending: Promise<number> | undefined
    try {
      const id = await awaitWithinDeadline(
        () => {
          pending = createOwnedCheckpoint(session!, 'sprite', options, { rearmable: true })
          return pending
        },
        deadline,
        budgetMs,
        detail
      )
      toDelete.set(id, 'sprite')
      return id
    } catch (error) {
      if (pending !== undefined) {
        void pending.then(
          async (lateId) => {
            try {
              await deleteOwnedCheckpoint(session!, 'sprite', lateId)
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
      const useEntryBreakpoint = request.machine === 'c64' && request.runAddress !== undefined
      await awaitWithinDeadline(
        () =>
          session!.start({
            machine: request.machine,
            prgPath: request.prgPath,
            headless: true,
            textMonitor: false,
            videoStandard: request.videoStandard === 'PAL' ? 'pal' : 'ntsc',
            crop: 'standard',
            build: request.build,
            ...(request.buildStore !== undefined ? { buildStore: request.buildStore } : {}),
            ...(request.runAddress !== undefined ? { runAddress: request.runAddress } : {}),
            ...(useEntryBreakpoint && request.runAddress !== undefined
              ? { breakpointAddr: request.runAddress }
              : {}),
            ...(request.model !== undefined ? { model: request.model } : {})
          }),
        deadline,
        budgetMs,
        'starting the temporary emulator'
      )
      if (session === undefined) {
        throw new Error('Sprite conflict analysis did not open an emulator session; retry the run.')
      }
      if (useEntryBreakpoint) {
        const entryCheckpoint = session.checkpoint
        if (entryCheckpoint !== undefined) {
          toDelete.set(entryCheckpoint, 'entry')
          if (supportsRunToEntry(session)) {
            try {
              await awaitWithinDeadline(
                () => session!.runToEntry!(Math.max(1, deadline - Date.now())),
                deadline,
                budgetMs,
                'waiting for the program entry'
              )
            } finally {
              // runToEntry owns entry cleanup on both success and failure.
              toDelete.delete(entryCheckpoint)
            }
          } else {
            await waitForEntryStop(session, entryCheckpoint, deadline, budgetMs)
            await awaitWithinDeadline(
              () => deleteOwnedCheckpoint(session!, 'entry', entryCheckpoint),
              deadline,
              budgetMs,
              'removing the program entry checkpoint'
            )
            toDelete.delete(entryCheckpoint)
          }
        }
      }
      await awaitWithinDeadline(
        () => (session?.pause !== undefined ? session.pause() : Promise.resolve()),
        deadline,
        budgetMs,
        'halting the temporary emulator'
      )
    }
    if (session === undefined) {
      throw new Error('Sprite conflict analysis did not open an emulator session; retry the run.')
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
      'arming the sprite sampling stop checkpoint'
    )

    let previousObservation: { line: number; cycle: number } | undefined
    const rasterDelta = (
      previous: { line: number; cycle: number },
      current: { line: number; cycle: number }
    ): number => {
      const lineDelta = (current.line - previous.line + linesPerFrame) % linesPerFrame
      const cycleDelta = current.cycle - previous.cycle
      if (lineDelta === 0 && cycleDelta <= 0) return 0
      const delta = lineDelta * cyclesPerLine + cycleDelta
      if (delta <= 0) return lineDelta === 0 ? cyclesPerLine * linesPerFrame : -1
      return delta
    }

    const advanceTo = async (
      targetLine: number,
      sampleStop: boolean
    ): Promise<{ line: number; cycle: number; pc: number }> => {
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
          if (error instanceof Error && STOP_TIMEOUT_PATTERN.test(error.message)) {
            throw new Error(timeoutMessage(budgetMs, stopTimeoutDetail(targetLine)), {
              cause: error
            })
          }
          throw error
        }
        if (stop.checkpoint !== checkpoint) {
          throw new Error(
            stop.checkpoint === undefined
              ? `Sprite conflict analysis saw an unexpected stop at PC ${formatAddress(stop.pc)} without a checkpoint; remove other breakpoints and watchpoints and retry.`
              : `Sprite conflict analysis saw an unexpected stop at checkpoint ${stop.checkpoint} (PC ${formatAddress(stop.pc)}); remove other breakpoints and watchpoints and retry.`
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
        const observed = { line, cycle, pc }
        if (previousObservation !== undefined) {
          const delta = rasterDelta(previousObservation, observed)
          if (delta <= 0) {
            duplicateStops += 1
            attempts += 1
            if (attempts >= 3) {
              throw new Error(
                `Sprite conflict analysis saw repeated stops without progress at PC ${formatAddress(observed.pc)}; remove other breakpoints and retry the run.`
              )
            }
            continue
          }
        }
        previousObservation = observed
        if (sampleStop) {
          if (observed.line === targetLine) matchedStops += 1
          else missedStops += 1
        }
        return observed
      }
    }

    const spriteDataCache = new Map<number, { data?: Buffer; error?: string }>()
    let cachedFrame: number | undefined

    const captureSample = async (
      frame: number,
      stop: { line: number; cycle: number; pc: number }
    ): Promise<void> => {
      if (cachedFrame !== frame) {
        spriteDataCache.clear()
        cachedFrame = frame
      }
      const registerBytes = await awaitWithinDeadline(
        () => session!.readMemory(0xd000, 0xd01d, true),
        deadline,
        budgetMs,
        'sampling VIC-II registers'
      )
      const registers = Buffer.alloc(0x2f, 0)
      for (let index = 0; index <= 0x1d; index += 1) registers[index] = registerBytes[index] ?? 0
      const ciaBytes = await awaitWithinDeadline(
        () => session!.readMemory(0xdd00, 0xdd02, true),
        deadline,
        budgetMs,
        'sampling CIA2 VIC bank registers'
      )
      const cia2 = Buffer.from([ciaBytes[0] ?? 0])
      const cia2Ddr = Buffer.from([ciaBytes[2] ?? 0])
      const preview = decodeVicState(
        request.machine,
        registers,
        cia2,
        cia2Ddr,
        Buffer.alloc(0x400),
        request.videoStandard
      )
      if (!preview.supported) throw new Error(UNSUPPORTED_SPRITE_CONFLICTS_MACHINE_MESSAGE)
      sampledRsel.value = preview.mode.rsel
      for (const warning of preview.warnings) ddrWarnings.add(warning)

      const pointerStart = preview.screenAddress + 0x3f8
      let pointerBytes: Buffer
      try {
        pointerBytes = Buffer.from(
          await awaitWithinDeadline(
            () => session!.readMemoryBank('ram', pointerStart, pointerStart + 7),
            deadline,
            budgetMs,
            'sampling sprite pointers'
          )
        )
      } catch (error) {
        if (error instanceof Error && /timed out/.test(error.message)) throw error
        throw new Error(
          sentence(
            `Sprite conflict analysis could not read the sprite pointer table at ${formatAddress(pointerStart)}: ${errorMessage(error)}`
          ),
          { cause: error }
        )
      }
      const screen = Buffer.alloc(0x400, 0)
      for (let index = 0; index < SPRITE_COUNT; index += 1) {
        screen[0x3f8 + index] = pointerBytes[index] ?? 0
      }
      const state: VicState = decodeVicState(
        request.machine,
        registers,
        cia2,
        cia2Ddr,
        screen,
        request.videoStandard
      )
      const bankStart = state.vicBank * 0x4000
      const bankEnd = bankStart + 0x3fff
      const sampleSprites: SpriteConflictSampledSprite[] = []
      for (const index of selectedSprites) {
        const decoded = state.sprites[index]
        if (!decoded) continue
        const pointer = state.raw[`spritePointer${index}`] ?? screen[0x3f8 + index] ?? 0
        const dataAddress = state.vicBank * 0x4000 + pointer * 64
        const base = {
          index,
          enabled: decoded.enabled,
          x: decoded.x,
          y: decoded.y,
          pointer,
          dataAddress,
          expandX: decoded.expandX,
          expandY: decoded.expandY,
          priority: decoded.priority,
          multicolor: decoded.multicolor
        }
        if (!decoded.enabled) {
          sampleSprites.push(base)
          continue
        }
        if (dataAddress < bankStart || dataAddress + SPRITE_BYTES - 1 > bankEnd) {
          sampleSprites.push({
            ...base,
            data: null,
            dataError: `sprite data block ${formatAddress(dataAddress)} is outside the VIC-visible memory bank ${formatAddress(bankStart)}-${formatAddress(bankEnd)}`
          })
          continue
        }
        let cached = spriteDataCache.get(dataAddress)
        if (!cached) {
          const characterRom = isVicCharacterRomWindow(dataAddress)
          const readAddress = characterRom ? vicCharacterRomAddress(dataAddress) : dataAddress
          const readBank = characterRom ? 'rom' : 'ram'
          try {
            const bytes = await awaitWithinDeadline(
              () => session!.readMemoryBank(readBank, readAddress, readAddress + SPRITE_BYTES - 1),
              deadline,
              budgetMs,
              `sampling sprite ${index} data at ${formatAddress(dataAddress)}`
            )
            cached = { data: Buffer.from(bytes) }
            if (characterRom && !characterRomWarningAdded) {
              characterRomWarningAdded = true
              stopWarnings.push(
                'Sprite data block(s) in the VIC character-ROM window (VIC banks 0/2 offsets $1000-$1fff, absolute $1000-$1fff or $9000-$9fff) were read through the ROM bank because the VIC sees character ROM there rather than underlying RAM.'
              )
            }
          } catch (error) {
            if (error instanceof Error && /timed out/.test(error.message)) throw error
            cached = { error: errorMessage(error) }
          }
          spriteDataCache.set(dataAddress, cached)
        }
        if (cached.data !== undefined) {
          sampleSprites.push({ ...base, data: cached.data })
        } else {
          sampleSprites.push({
            ...base,
            data: null,
            dataError: cached.error ?? 'sprite data is unavailable'
          })
        }
      }

      let collision: { spriteSprite: number; spriteBackground: number } | undefined
      if (request.includeCollisions) {
        const latchBytes = await awaitWithinDeadline(
          () => session!.readMemory(0xd01e, 0xd01f, true),
          deadline,
          budgetMs,
          'reading sprite collision latches'
        )
        collision = {
          spriteSprite: (latchBytes[0] ?? 0) & 0xff,
          spriteBackground: (latchBytes[1] ?? 0) & 0xff
        }
      }
      aggregator.addSample({
        frame,
        line: stop.line,
        cycle: stop.cycle,
        vicBank: state.vicBank,
        screenAddress: state.screenAddress,
        rsel: preview.mode.rsel,
        sprites: sampleSprites,
        ...(collision !== undefined ? { collision } : {})
      })
      samplesCollected += 1
    }

    if (alignAfterEntry) {
      // Align one non-sample stop after the entry stop before frame 0 so the
      // program has a full frame to initialize VIC registers.
      await advanceTo(1, false)
    }
    for (let frame = 0; frame < request.frames; frame += 1) {
      if (gapStop && frame > 0) {
        const gapLine = sampleLines[0] === 0 ? 1 : 0
        await advanceTo(gapLine, false)
      }
      for (const line of sampleLines) {
        const stop = await advanceTo(line, true)
        await captureSample(frame, stop)
      }
    }

    for (const warning of ddrWarnings) stopWarnings.push(warning)
    const aggregated = aggregator.finish()
    const samplesRequested = request.frames * sampleLines.length
    const resolution: SpriteConflictsResolution = {
      sampleEveryLines: request.sampleEveryLines,
      linesPerFrame,
      samplesPerFrame: sampleLines.length,
      sampledLines: sampleLines,
      samplesRequested,
      samplesCollected,
      missedStops,
      duplicateStops,
      complete: samplesCollected === samplesRequested && missedStops === 0,
      overlapMode: request.resolvePixels ? 'pixels' : 'bbox'
    }
    if (missedStops > 0) {
      const message = `Sprite conflict sampling had ${missedStops} of ${matchedStops + missedStops} sample stop(s) whose observed raster line differed from the requested line; line attribution may be shifted.`
      if (!aggregated.warnings.includes(message)) aggregated.warnings.push(message)
    }
    if (duplicateStops > 0) {
      const message = `Sprite conflict sampling retried ${duplicateStops} duplicate stop(s); every retry recovered without reducing the collected sample count.`
      if (!aggregated.warnings.includes(message)) aggregated.warnings.push(message)
    }
    result = {
      build: request.build,
      serverVersion: request.serverVersion,
      machine: request.machine,
      frames: request.frames,
      resolution,
      sprites: aggregated.sprites,
      conflicts: aggregated.conflicts,
      totals: aggregated.totals,
      multiplexers: aggregated.multiplexers,
      ...(aggregated.collisions !== undefined ? { collisions: aggregated.collisions } : {}),
      warnings: aggregated.warnings
    }
    if (request.includeImage || request.includeReport) {
      const rendered = renderSpriteConflictsPng({
        frames: request.frames,
        sampleEveryLines: request.sampleEveryLines,
        videoStandard: request.videoStandard,
        rsel: sampledRsel.value,
        resolvePixels: request.resolvePixels,
        sprites: aggregated.sprites,
        conflicts: aggregated.conflicts,
        totals: aggregated.totals,
        multiplexers: aggregated.multiplexers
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
    const cleanupDeadline = Date.now() + SPRITE_CONFLICT_CLEANUP_GRACE_MS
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
                `Sprite conflict analysis could not halt the primary session during cleanup: ${errorMessage(error)}`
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
              `Sprite conflict analysis could not remove checkpoint ${id} during cleanup; stop the emulator and retry.`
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
                    `Sprite conflict analysis could not stop the temporary emulator during cleanup: ${errorMessage(error)}`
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
    throw new Error('Sprite conflict analysis did not produce a result; retry the run.')
  }
  if (deps.finalizeResult !== undefined) {
    await deps.finalizeResult(result)
  }
  if (request.target === 'primary' && request.resume === true && session !== undefined) {
    try {
      await awaitWithinTimeout(SPRITE_CONFLICT_CLEANUP_GRACE_MS, () => session!.run())
    } catch (error) {
      throw new Error(
        sentence(
          `Sprite conflict analysis could not resume the primary session: ${errorMessage(error)}`
        ),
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
