// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { RunAbortedError } from './cancellation'
import { createHash, randomUUID } from 'node:crypto'
import { chmod, copyFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import type { BuildIdentity, BuildResult, MachineId } from '../../shared/types'
import { normaliseRegisters } from '../../shared/registers'
import type { ArtifactStore } from './artifacts'
import { cropRegion, validateRegion, type Region } from './capture'
import {
  buildCropSidecar,
  defaultDisplayGeometry,
  isValidCropMetadataForGeometry,
  resolveCrop,
  resolveDisplayGeometry,
  validateCropForMachine,
  type CropMetadata,
  type CropMode,
  type CropSidecar,
  type DisplayGeometry
} from './display'
import { artifactTempName } from './projectExport'
import { decodeSidModelResource, type SidModel } from './cpuFlags'
import {
  createOwnedCheckpoint,
  deleteOwnedCheckpoint,
  type InternalCheckpointOwner
} from './checkpoints'
import type { CheckpointOptions, ViceRegisterMap, ViceResource } from './client'
import {
  rasterCondition,
  type MemoryWatchpointGroup,
  type MemoryWatchpointInfo,
  type MemoryWatchpointOptions,
  type MemoryWatchpointResult,
  type MemoryWatchpointWaitResult,
  type RasterBreakpointOptions,
  type RasterBreakpointResult,
  type WaitExecutionResult,
  type WaitForConditionOptions
} from './conditions'
import { createViceWaitHost, executeWait, validateWaitRequest } from './waits'
import {
  FrameStepper,
  type FrameAdvanceOptions,
  type FrameAdvanceResult,
  type FrameHost,
  type FrameStop
} from './frames'
import {
  frameBoundaryFor,
  machineProfile,
  type MachineProfile,
  type VideoStandard
} from './machineProfiles'
import {
  mergeProfileAttributions,
  parseProfileWithAttribution,
  type ProfileAttribution,
  type ProfileFrame,
  type ProfileParseOptions,
  type ProfilePayloadRange,
  type ProfileResult,
  type ProfileRow
} from './profiler'
import { VICE_EMULATOR_CHANGE_EVENT, type StopInfo, type ViceSession } from './session'
import {
  assertNoActiveInternalCheckpoints,
  detectLiveSidModel,
  prepareSnapshot,
  restorePreparedSnapshotDetailed,
  type PreparedSnapshot,
  type RestoredSnapshotDetails,
  type SnapshotManifest
} from './snapshot'
import {
  NO_VICE_SESSION_MESSAGE,
  SESSION_NOT_STOPPED_MESSAGE,
  TEXT_MONITOR_UNAVAILABLE_MESSAGE,
  livenessError,
  livenessStateFor
} from './sessionErrors'
import { renderCharset, type CharsetRenderResult } from './state/charset'
import { decodeC64MemoryMap, type MemoryMapResult } from './state/memoryMap'
import { decodeSidState, type SidState } from './state/sid'
import { renderSprites, type SpriteRenderResult, type SpriteRenderSource } from './state/sprites'
import {
  decodeCollisionState,
  decodeVicState,
  isVicCharacterRomWindow,
  vicCharacterRomAddress,
  type CollisionState,
  type VicState
} from './state/vic'
import type { SymbolEntry, SymbolIndex } from './symbols'
import type { TextCommandOptions } from './textMonitor'
import { parseCpuHistoryRows, type ExecutionTraceResult } from './trace'

export type {
  MemoryWatchpointAddResult,
  MemoryWatchpointGroup,
  MemoryWatchpointInfo,
  MemoryWatchpointListResult,
  MemoryWatchpointOptions,
  MemoryWatchpointRemoveResult,
  MemoryWatchpointResult,
  MemoryWatchpointWaitResult,
  RasterBreakpointOptions,
  RasterBreakpointResult,
  WaitCompare,
  WaitCondition,
  WaitExecutionResult,
  WaitForConditionOptions,
  WaitForConditionResult,
  WaitGranularity,
  WaitRetryEntry,
  WaitRetryPolicy,
  WaitRegister
} from './conditions'
export type { ProfileFrame, ProfileResult, ProfileRow } from './profiler'
export type { CharsetRenderResult } from './state/charset'
export type { MemoryMapResult, MemoryRegion } from './state/memoryMap'
export type { SidState } from './state/sid'
export type { SpriteRenderResult, SpriteRenderSource } from './state/sprites'
export type { CollisionState, VicState } from './state/vic'

/** Options for `spriteViewer`; `bank` selects where the 63 data bytes are read. */
export interface SpriteViewerOptions {
  sprite: number | 'all'
  address?: number
  bank?: string
  scale: number
}

/** Options for `charsetViewer`; `bank` selects where the 2048 bytes are read. */
export interface CharsetViewOptions {
  address?: number
  source: 'vic' | 'ram' | 'rom'
  bank?: string
  compareTo?: number
  scale: number
}

/** A rendered charset plus its resolved address and any non-fatal warnings. */
export interface CharsetViewResult extends CharsetRenderResult {
  address: number
  warnings: string[]
}

/** Options for `cpuProfile`; `resume` is explicit and defaults to false. */
export interface ProfileOptions {
  frames: number
  perFrame: boolean
  top: number
  resume?: boolean
}

/** Options for `saveSnapshot`; `labels` supplies the manifest label count. */
export interface SnapshotSaveOptions {
  name?: string
  path?: string
  /** Optional label count for the manifest, supplied by the MCP tool. */
  labels?: number
  /** Optional base name recorded additively in the manifest. */
  base?: string
}

/** The saved snapshot, its sidecar manifest and the VICE context it captured. */
export interface SnapshotInfo {
  name: string
  path: string
  bytes: number
  sha256: string
  manifestPath: string
  createdAt: string
  machine: MachineId
  videoStandard: VideoStandard
  projectDir: string
  build?: BuildIdentity
  loadingMethod?: 'prg' | 'hot_reload'
  previousBuildId?: string
  sidModel?: SidModel
  base?: string
}

/** Options for `loadSnapshot`; exactly one of `name` or `path` is required. */
export interface SnapshotLoadOptions {
  name?: string
  path?: string
  force?: boolean
  /** Allow only the build-identity mismatch check to be bypassed (never machine/model/video). */
  allowBuildMismatch?: boolean
}

/** A restored snapshot with its post-load timing and checkpoint outcome. */
export interface SnapshotLoadResult {
  pc: number
  position: TimingSnapshot
  rearmed: number
  warnings: string[]
  manifest: SnapshotInfo
}

/** Options for `screenshotSequence`; every field is required and validated. */
export interface ScreenshotSequenceOptions {
  count: number
  everyFrames: number
  includeImages: 'none' | 'first-last' | 'all'
  resume: boolean
  crop?: CropMode
}

/** One stored frame from a screenshot sequence. */
export interface ScreenshotCapture {
  id: string
  frame: number
  path: string
  cycles: number
  rasterLine: number
  crop?: CropMetadata
  display?: DisplayGeometry
}

/** Strictly parsed screenshot sequence manifest. */
export interface ScreenshotSequenceManifest {
  version: 1
  createdAt: string
  count: number
  everyFrames: number
  boundaryLine: number
  cropMode: CropMode
  captures: ScreenshotCapture[]
}

/** The stored captures, their manifest and the optional inline PNG sample. */
export interface ScreenshotSequenceResult {
  captures: ScreenshotCapture[]
  manifestPath: string
  images: Array<{ data: string; mimeType: string }>
  imagesOmitted: boolean
  cropMode?: CropMode
}

const SEQUENCE_MANIFEST_FIELDS = [
  'version',
  'createdAt',
  'count',
  'everyFrames',
  'boundaryLine',
  'cropMode',
  'captures'
] as const
const SEQUENCE_CAPTURE_FIELDS = [
  'id',
  'frame',
  'path',
  'cycles',
  'rasterLine',
  'crop',
  'display'
] as const
const CROP_MODES: ReadonlySet<CropMode> = new Set([
  'standard',
  'legacy',
  'full',
  'active',
  'native'
])

function isSequenceRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Strict reader for screenshot_sequence manifests. Old manifests without a
 * cropMode migrate to effective legacy metadata; unknown fields are rejected.
 */
export function parseScreenshotSequenceManifest(raw: unknown): ScreenshotSequenceManifest {
  if (!isSequenceRecord(raw)) {
    throw new Error('Screenshot sequence manifest must be a JSON object.')
  }
  for (const key of Object.keys(raw)) {
    if (!(SEQUENCE_MANIFEST_FIELDS as readonly string[]).includes(key)) {
      throw new Error(`Screenshot sequence manifest has an unknown field "${key}".`)
    }
  }
  if (raw.version !== 1) {
    throw new Error('Screenshot sequence manifest version must be 1.')
  }
  if (typeof raw.createdAt !== 'string' || Number.isNaN(Date.parse(raw.createdAt))) {
    throw new Error('Screenshot sequence manifest createdAt must be a valid ISO date.')
  }
  if (!Number.isInteger(raw.count) || (raw.count as number) < 1) {
    throw new Error('Screenshot sequence manifest count must be a positive integer.')
  }
  if (!Number.isInteger(raw.everyFrames) || (raw.everyFrames as number) < 1) {
    throw new Error('Screenshot sequence manifest everyFrames must be a positive integer.')
  }
  if (!Number.isInteger(raw.boundaryLine) || (raw.boundaryLine as number) < 0) {
    throw new Error('Screenshot sequence manifest boundaryLine must be a non-negative integer.')
  }
  let cropMode: CropMode
  if (raw.cropMode === undefined) {
    cropMode = 'legacy'
  } else if (
    typeof raw.cropMode === 'string' &&
    (raw.cropMode === 'standard' || raw.cropMode === 'legacy')
  ) {
    cropMode = raw.cropMode
  } else {
    throw new Error('Screenshot sequence manifest cropMode must be standard or legacy.')
  }
  if (!Array.isArray(raw.captures)) {
    throw new Error('Screenshot sequence manifest captures must be an array.')
  }
  if (raw.captures.length !== raw.count) {
    throw new Error(
      `Screenshot sequence manifest captures length ${raw.captures.length} must equal count ${raw.count as number}.`
    )
  }
  const captures: ScreenshotCapture[] = []
  for (let index = 0; index < raw.captures.length; index += 1) {
    const label = `Screenshot sequence manifest capture ${index}`
    const entry = raw.captures[index]
    if (!isSequenceRecord(entry)) throw new Error(`${label} must be an object.`)
    for (const key of Object.keys(entry)) {
      if (!(SEQUENCE_CAPTURE_FIELDS as readonly string[]).includes(key)) {
        throw new Error(`${label} has an unknown field "${key}".`)
      }
    }
    if (
      typeof entry.id !== 'string' ||
      entry.id.length === 0 ||
      typeof entry.path !== 'string' ||
      entry.path.length === 0
    ) {
      throw new Error(`${label} id and path must be non-empty strings.`)
    }
    for (const field of ['frame', 'cycles', 'rasterLine'] as const) {
      if (!Number.isInteger(entry[field]) || (entry[field] as number) < 0) {
        throw new Error(`${label} ${field} must be a non-negative integer.`)
      }
    }
    let crop: CropMetadata | undefined
    if (entry.crop !== undefined) {
      const rawCrop = entry.crop
      if (
        !isSequenceRecord(rawCrop) ||
        !['mode', 'topRasterLine', 'bottomRasterLine', 'rows', 'cols'].every((key) =>
          Object.prototype.hasOwnProperty.call(rawCrop, key)
        ) ||
        Object.keys(rawCrop).length !== 5 ||
        typeof rawCrop.mode !== 'string' ||
        !CROP_MODES.has(rawCrop.mode as CropMode) ||
        !(
          rawCrop.topRasterLine === null ||
          (Number.isInteger(rawCrop.topRasterLine) &&
            (rawCrop.topRasterLine as number) >= 0 &&
            (rawCrop.topRasterLine as number) <= 0xffff)
        ) ||
        !(
          rawCrop.bottomRasterLine === null ||
          (Number.isInteger(rawCrop.bottomRasterLine) &&
            (rawCrop.bottomRasterLine as number) >= 0 &&
            (rawCrop.bottomRasterLine as number) <= 0xffff)
        ) ||
        !Number.isInteger(rawCrop.rows) ||
        (rawCrop.rows as number) < 1 ||
        (rawCrop.rows as number) > 0xffff ||
        !Number.isInteger(rawCrop.cols) ||
        (rawCrop.cols as number) < 1 ||
        (rawCrop.cols as number) > 0xffff
      ) {
        throw new Error(`${label} crop metadata is invalid.`)
      }
      if ((rawCrop.topRasterLine === null) !== (rawCrop.bottomRasterLine === null)) {
        throw new Error(`${label} crop raster lines must both be null or both numbers.`)
      }
      if (
        rawCrop.topRasterLine !== null &&
        rawCrop.bottomRasterLine !==
          (rawCrop.topRasterLine as number) + (rawCrop.rows as number) - 1
      ) {
        throw new Error(`${label} crop bottomRasterLine must equal topRasterLine + rows - 1.`)
      }
      crop = {
        mode: rawCrop.mode as CropMode,
        topRasterLine: rawCrop.topRasterLine as number | null,
        bottomRasterLine: rawCrop.bottomRasterLine as number | null,
        rows: rawCrop.rows as number,
        cols: rawCrop.cols as number
      }
    }
    let display: DisplayGeometry | undefined
    if (entry.display !== undefined) {
      const rawDisplay = entry.display
      if (
        !isSequenceRecord(rawDisplay) ||
        ![
          'debugWidth',
          'debugHeight',
          'offsetX',
          'offsetY',
          'innerWidth',
          'innerHeight',
          'machine',
          'videoStandard'
        ].every((key) => Object.prototype.hasOwnProperty.call(rawDisplay, key)) ||
        Object.keys(rawDisplay).length !== 8 ||
        typeof rawDisplay.machine !== 'string' ||
        (rawDisplay.videoStandard !== 'PAL' && rawDisplay.videoStandard !== 'NTSC')
      ) {
        throw new Error(`${label} display metadata is invalid.`)
      }
      try {
        display = resolveDisplayGeometry(
          rawDisplay.machine as MachineId,
          rawDisplay.videoStandard,
          rawDisplay as unknown as {
            debugWidth: number
            debugHeight: number
            offsetX: number
            offsetY: number
            innerWidth: number
            innerHeight: number
          }
        )
      } catch {
        throw new Error(`${label} display metadata is invalid for the machine and standard.`)
      }
    }
    if (
      crop !== undefined &&
      display !== undefined &&
      !isValidCropMetadataForGeometry(display.machine, display.videoStandard, display, crop)
    ) {
      throw new Error(`${label} crop metadata is incompatible with its display geometry.`)
    }
    captures.push({
      id: entry.id,
      frame: entry.frame as number,
      path: entry.path,
      cycles: entry.cycles as number,
      rasterLine: entry.rasterLine as number,
      ...(crop !== undefined ? { crop } : {}),
      ...(display !== undefined ? { display } : {})
    })
  }
  return {
    version: 1,
    createdAt: raw.createdAt,
    count: raw.count as number,
    everyFrames: raw.everyFrames as number,
    boundaryLine: raw.boundaryLine as number,
    cropMode,
    captures
  }
}

/** Saved primary-session running state for pause/resume around a tool run. */
export interface PrimaryPauseState {
  wasRunning: boolean
}

/** A joystick button mask, press duration and target port. */
export interface JoystickOptions {
  port: 1 | 2
  action: 'set' | 'press' | 'release'
  up?: boolean
  down?: boolean
  left?: boolean
  right?: boolean
  fire?: boolean
  frames?: number
}

/** The logical pressed-button mask and the resulting raster position. */
export interface JoystickResult {
  /** Bit 0 up, bit 1 down, bit 2 left, bit 3 right, bit 4 fire. */
  mask: number
  position: TimingSnapshot
}

/** One successful control primitive call observed by a recorder hook. */
export interface ControlJoystickObservation {
  port: 1 | 2
  action: 'set' | 'press' | 'release'
  mask: number
  frames?: number
  frameBefore: number
  frameAfter: number
}

export interface ControlJoystickBeforeObservation {
  port: 1 | 2
  action: 'set' | 'press' | 'release'
  mask: number
  frames?: number
  frameBefore: number
}

export interface ControlJoystickFailureObservation {
  port: 1 | 2
  action: 'press'
  frames: number
  frameBefore: number
  frameAfter: number
  framesAdvanced?: number
  breakpoint?: { checkpoint: number; pc: number }
  error: unknown
}

export interface ControlFrameAdvanceObservation {
  framesAdvanced: number
  frameBefore: number
  frameAfter: number
}

/** Optional passive observer used by input replay recording. */
export interface ControlInputObserver {
  /** Called after argument validation and before any joystick write/frame advance. */
  onBeforeJoystick?: (event: ControlJoystickBeforeObservation) => void | Promise<void>
  onJoystick?: (event: ControlJoystickObservation) => void | Promise<void>
  /** Best-effort invalidation hook after a failed/partial press is neutralized. */
  onJoystickFailure?: (event: ControlJoystickFailureObservation) => void | Promise<void>
  onFrameAdvance?: (event: ControlFrameAdvanceObservation) => void | Promise<void>
}

/** The cycle and raster position reported by `cycle_count`. */
export interface TimingSnapshot {
  cycles: number
  frame: number
  rasterLine: number
  rasterCycle: number
  videoStandard: VideoStandard
  cyclesPerLine: number | null
  linesPerFrame: number | null
  frameBoundaryLine: number
  atFrameBoundary: boolean
}

export interface ViceControlOptions {
  session: ViceSession
  artifacts: ArtifactStore
  machine: MachineId
  videoStandard: VideoStandard
}

const STOPWATCH_PATTERN = /(?:^|\n)\s*Stopwatch:\s*(\d{1,3}(?:,\d{3})*|\d+)\s*(?=\n|$)/i
const STOPWATCH_MISSING_MESSAGE = 'The VICE stopwatch did not report a cycle count.'
const NON_RETRYABLE_STOPWATCH_ERRORS = new Set([
  NO_VICE_SESSION_MESSAGE,
  TEXT_MONITOR_UNAVAILABLE_MESSAGE,
  SESSION_NOT_STOPPED_MESSAGE
])

function isCanonicalLivenessError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return NON_RETRYABLE_STOPWATCH_ERRORS.has(message)
}
const DEFAULT_BOUNDARY_LINE = 250
const RASTER_STOP_TIMEOUT_MS = 10_000
const DEFAULT_RASTER_MAX_STEPS = 256
const MAX_RASTER_MAX_STEPS = 1024
const STOP_TIMEOUT_PATTERN = /VICE did not stop within \d+ ms\./
const DEFAULT_WATCHPOINT_TIMEOUT_MS = 10_000
const MAX_WATCHPOINT_TIMEOUT_MS = 300_000
const MAX_WAIT_TIMEOUT_MS = 300_000
const EXECUTION_TRACE_COUNT_ERROR = 'Execution trace count must be an integer between 1 and 100.'
const CHIS_UNSUPPORTED_MESSAGE =
  'This VICE build does not expose the text-monitor CPU history (chis) needed for ' +
  'execution_trace.'
const PROFILE_FRAME_COUNT_ERROR = 'CPU profile frame count must be an integer between 1 and 1000.'
const PROFILE_TOP_COUNT_ERROR = 'CPU profile top count must be an integer between 1 and 500.'
const PROFILE_PER_FRAME_LIMIT_ERROR =
  'Per-frame profiling supports at most 32 frames; use aggregate mode or fewer frames.'
/**
 * Always ask VICE for its full flat-profile table so `profiledCycles` covers
 * every routine, then slice the requested `top` rows for display. Asking for
 * only `top` rows would make the cycle total depend on the reporting limit.
 */
const PROFILE_QUERY_LIMIT = 500
const PROFILE_FLAT_TIMEOUT_MS = 30_000
const PROFILER_UNSUPPORTED_MESSAGE =
  'This VICE build does not expose the text-monitor profiler needed for cpu_profile.'
const SCREENSHOT_SEQUENCE_MIN = 1
const SCREENSHOT_SEQUENCE_MAX = 300
const SCREENSHOT_SEQUENCE_MAX_IMAGES = 8
const JOYSTICK_MIN_FRAMES = 1
const JOYSTICK_MAX_FRAMES = 600
/**
 * Logical joystick button bits: bit 0 up, bit 1 down, bit 2 left, bit 3 right,
 * bit 4 fire. VICE JOYPORT_SET takes raw Joyport I/O simulation lines, which
 * are active-low: released/neutral is 0x1f and a pressed button clears its
 * line (`(~mask) & 0x1f`).
 */
const JOYSTICK_BITS = [
  ['up', 0x01],
  ['down', 0x02],
  ['left', 0x04],
  ['right', 0x08],
  ['fire', 0x10]
] as const
const JOYSTICK_NEUTRAL_LINES = 0x1f
/** VICE 3.9 joyport device ID for "Joyport I/O simulation". */
const JOYPORT_IO_SIMULATION_DEVICE = 37
const JOYPORT_DEVICE_RESOURCES: Record<1 | 2, string> = {
  1: 'JoyPort1Device',
  2: 'JoyPort2Device'
}
const PNG_DATA_URL_PREFIX = 'data:image/png;base64,'
const TEXT_MONITOR_ERROR_PATTERN = /^\s*ERROR --/i
const C128_VIC_EXTRA_WARNING = 'VIC-IIe extra registers are unavailable.'
/** Leave room for `.vsf`, `.json` and temporary suffixes in a 120-char name. */
const MAX_SNAPSHOT_NAME_LENGTH = 115
const SNAPSHOT_EXTENSION_PATTERN = /\.(?:vsf|json)$/i
const UNSAFE_SNAPSHOT_NAME_PATTERN = /[^A-Za-z0-9._-]/g
const CHARSET_BYTES = 2048
const CHARACTER_ROM_WINDOW_WARNING =
  'Character ROM window detected; the live charset is read through the rom bank.'

/** The stopwatch, register and raster position read before and after a stop. */
interface RasterPosition {
  line: number
  cycle: number
  pc: number
  registers: ViceRegisterMap
  cycles: number
}

function isStopTimeout(error: unknown): error is Error {
  return error instanceof Error && STOP_TIMEOUT_PATTERN.test(error.message)
}

/** Read a whole 2048-byte charset; a short bank read is an actionable error. */
async function readCharsetBytes(
  session: ViceSession,
  bank: string,
  address: number
): Promise<Buffer> {
  const data = Buffer.from(await session.readMemoryBank(bank, address, address + CHARSET_BYTES - 1))
  if (data.length !== CHARSET_BYTES) {
    throw new Error(
      `Could not read ${CHARSET_BYTES} bytes of charset data from bank "${bank}" ` +
        `at $${address.toString(16)}; got ${data.length}.`
    )
  }
  return data
}

/**
 * Additive self cycles across profile rows. Self cycles are exclusive, so
 * nested calls and IRQ routines are not double-counted the way inclusive
 * `Total` values are.
 */
function sumProfileCycles(rows: ProfileRow[]): number {
  return rows.reduce((total, row) => total + row.selfCycles, 0)
}

/** Name the checkpoint and PC that stopped frame alignment. */
function profileAlignmentMessage(breakpoint?: { checkpoint: number; pc: number }): string {
  const at = breakpoint
    ? ` at checkpoint ${breakpoint.checkpoint} (PC $${breakpoint.pc.toString(16).padStart(4, '0')})`
    : ''
  return (
    `CPU profiling could not start because a breakpoint or watchpoint stopped ` +
    `frame alignment${at}. Remove the stop or resume past it and retry.`
  )
}

/** Describe a frame advance that stopped before its full count. */
function profilePartialNote(advance: FrameAdvanceResult, requestedFrames: number): string {
  const at = advance.breakpoint
    ? ` at checkpoint ${advance.breakpoint.checkpoint} (PC $${advance.breakpoint.pc
        .toString(16)
        .padStart(4, '0')})`
    : ''
  return (
    `Frame advance stopped early after ${advance.framesAdvanced} of ${requestedFrames} ` +
    `frames${at}; profiling covers partial frames.`
  )
}

/** Report how much of the emulated time the profiler actually sampled. */
function profileCoverageNote(profiledCycles: number, totalCycles: number): string {
  const percent = totalCycles > 0 ? ((profiledCycles / totalCycles) * 100).toFixed(1) : '0.0'
  return `Profiled ${profiledCycles} of ${totalCycles} emulated cycles (${percent}%).`
}

/** Two-digit zero padding for the generated UTC snapshot timestamp. */
function pad2(value: number): string {
  return value.toString().padStart(2, '0')
}

/** `snap-YYYYMMDD-HHMMSS-<hex>` using UTC and a random suffix. */
function generatedSnapshotName(): string {
  const now = new Date()
  const date = `${now.getUTCFullYear()}${pad2(now.getUTCMonth() + 1)}${pad2(now.getUTCDate())}`
  const time = `${pad2(now.getUTCHours())}${pad2(now.getUTCMinutes())}${pad2(now.getUTCSeconds())}`
  const random = randomUUID().replaceAll('-', '').slice(0, 6)
  return `snap-${date}-${time}-${random}`
}

/** A unique, sanitised frame or manifest name for one screenshot sequence. */
function sequenceFileName(prefix: string, extension: string): string {
  const now = new Date()
  const date = `${now.getUTCFullYear()}${pad2(now.getUTCMonth() + 1)}${pad2(now.getUTCDate())}`
  const time = `${pad2(now.getUTCHours())}${pad2(now.getUTCMinutes())}${pad2(now.getUTCSeconds())}`
  const random = randomUUID().replaceAll('-', '').slice(0, 12)
  return `${prefix}-${date}-${time}-${random}.${extension}`
}

/** Decode the PNG data URL `ViceSession.refreshScreenshot` returns. */
function decodeScreenshotPng(dataUrl: string): Buffer {
  if (!dataUrl.startsWith(PNG_DATA_URL_PREFIX)) {
    throw new Error('VICE did not return a PNG screenshot data URL.')
  }
  return Buffer.from(dataUrl.slice(PNG_DATA_URL_PREFIX.length), 'base64')
}

/**
 * Pick the capture indices whose PNGs are inlined. `all` is capped at eight and
 * samples evenly across the whole sequence, always including first and last.
 */
function screenshotSampleIndices(
  count: number,
  mode: ScreenshotSequenceOptions['includeImages']
): number[] {
  if (mode === 'none') return []
  if (mode === 'first-last') return count === 1 ? [0] : [0, count - 1]
  if (count <= SCREENSHOT_SEQUENCE_MAX_IMAGES) {
    return Array.from({ length: count }, (_value, index) => index)
  }
  return Array.from({ length: SCREENSHOT_SEQUENCE_MAX_IMAGES }, (_value, index) =>
    Math.round((index * (count - 1)) / (SCREENSHOT_SEQUENCE_MAX_IMAGES - 1))
  )
}

/**
 * Normalise a user-supplied flat snapshot base name: strip a trailing `.vsf` or
 * `.json`, reject separators and unusable names, and replace bytes the artifact
 * store would otherwise rewrite so the manifest always names the real file.
 */
function normaliseSnapshotName(raw: string): string {
  const base = raw.replace(SNAPSHOT_EXTENSION_PATTERN, '')
  if (base.length === 0) throw new Error('Snapshot name must not be empty.')
  if (base.includes('/') || base.includes('\\')) {
    throw new Error('Snapshot name must not contain path separators.')
  }
  const name = base.replace(UNSAFE_SNAPSHOT_NAME_PATTERN, '_')
  if (name === '.' || name === '..' || name.replaceAll('.', '').length === 0) {
    throw new Error(`Snapshot name "${raw}" is not a usable file name.`)
  }
  if (name.length > MAX_SNAPSHOT_NAME_LENGTH) {
    throw new Error(`Snapshot name must be ${MAX_SNAPSHOT_NAME_LENGTH} characters or fewer.`)
  }
  return name
}

/**
 * Validate a project export target. Exports always name a `.vsf`, so a JSON
 * manifest target is rejected explicitly and an extensionless target gets the
 * `.vsf` suffix rather than silently exporting some other file type.
 */
function normaliseSnapshotExportPath(raw: string): string {
  if (/\.json$/i.test(raw)) {
    throw new Error('Snapshot export path must target a .vsf file, not a JSON manifest.')
  }
  const extension = extname(raw)
  if (extension !== '' && !/\.vsf$/i.test(extension)) {
    throw new Error('Snapshot export path must end in .vsf.')
  }
  if (extension === '') return `${raw}.vsf`
  return raw.replace(/\.vsf$/i, '.vsf')
}

/** Rename over an existing snapshot, retrying after a Windows EEXIST/EPERM. */
async function replaceSnapshotFile(source: string, target: string): Promise<void> {
  try {
    await rename(source, target)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'EEXIST' && code !== 'EPERM') throw error
    await rm(target, { force: true })
    await rename(source, target)
  }
}

/** The actual stop position plus the PC read from the same register snapshot. */
interface WaitPosition {
  position: TimingSnapshot
  cycles: number
  pc: number
}

/** Name the requested line and any recovered position in a stop timeout. */
function rasterTimeoutMessage(
  line: number,
  position: RasterPosition | undefined,
  cause: Error
): string {
  const at = position
    ? ` The CPU was halted at raster line ${position.line}, ` +
      `raster cycle ${position.cycle} (${position.cycles} cycles).`
    : ''
  return `Raster breakpoint timed out waiting for raster line ${line}.${at} ${cause.message}`
}

/** Human-readable message for an unknown thrown value. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Map VICE's `SidModel` resource to a chip name. Model 2 is the 8580 with the
 * digiboost fix; a string resource is accepted because older VICE builds expose
 * the same numeric value as text. Anything unrecognised stays `unknown`.
 */
function sidModelFromResource(resource: ViceResource): SidState['model'] {
  const raw = typeof resource.value === 'string' ? resource.value.trim() : resource.value
  const value = typeof raw === 'string' && raw !== '' ? Number(raw) : raw
  if (raw === '' || typeof value !== 'number') return 'unknown'
  try {
    return decodeSidModelResource(value)
  } catch {
    return 'unknown'
  }
}

/** Parse `Stopwatch: 3,577,393` (or the plain form) into an absolute cycle count. */
function parseStopwatch(output: string): number {
  const match = STOPWATCH_PATTERN.exec(output)
  if (!match) throw new Error(STOPWATCH_MISSING_MESSAGE)
  const cycles = Number.parseInt(match[1].replaceAll(',', ''), 10)
  if (!Number.isSafeInteger(cycles)) throw new Error(STOPWATCH_MISSING_MESSAGE)
  return cycles
}

/**
 * Timing and execution facade over one MCP session. It owns the deterministic
 * frame stepper; the remaining v2 control operations build on it in later
 * milestones.
 */
export class ViceControl implements FrameHost {
  private artifactsValue: ArtifactStore
  private readonly session: ViceSession
  private profile: MachineProfile
  private readonly frames: FrameStepper
  private lastBuildValue: BuildResult | undefined
  /** Original device resources while this session drives a port via JOYPORT_SET. */
  private readonly joyportDeviceOriginals = new Map<1 | 2, ViceResource>()
  /** Ports currently held by a persistent joystick `set` call. */
  private readonly heldJoystickPorts = new Set<1 | 2>()
  private readonly onEmulatorChange: () => void
  private inputObserver: ControlInputObserver | undefined
  private suppressFrameObserver = 0
  private frameCheckpointOwner: InternalCheckpointOwner = 'frame'
  private readonly frameCheckpointOwners = new Map<number, InternalCheckpointOwner>()

  constructor(options: ViceControlOptions) {
    this.session = options.session
    this.artifactsValue = options.artifacts
    this.profile = machineProfile(options.machine, options.videoStandard)
    this.frames = new FrameStepper(this)
    this.frames.reset(frameBoundaryFor(this.profile))
    this.onEmulatorChange = () => {
      this.joyportDeviceOriginals.clear()
    }
    // Fake sessions in unit tests are plain objects without EventEmitter.
    if (typeof this.session.on === 'function') {
      this.session.on(VICE_EMULATOR_CHANGE_EVENT, this.onEmulatorChange)
    }
  }

  /** Artifact store owned by the active project. */
  get artifacts(): ArtifactStore {
    return this.artifactsValue
  }

  /** Keep control artifacts in sync when the session opens another project. */
  setArtifacts(artifacts: ArtifactStore): void {
    this.artifactsValue = artifacts
  }

  /** Record the last successful build used to mark the program in memory. */
  setBuild(result: BuildResult | undefined): void {
    this.lastBuildValue = result
  }

  /** Install or clear the optional passive input observer used by replay recording. */
  setInputObserver(observer: ControlInputObserver | undefined): void {
    this.inputObserver = observer
  }

  private async notifyJoystick(
    port: 1 | 2,
    action: 'set' | 'press' | 'release',
    mask: number,
    frames: number | undefined,
    frameBefore: number
  ): Promise<void> {
    await this.inputObserver?.onJoystick?.({
      port,
      action,
      mask,
      ...(frames !== undefined ? { frames } : {}),
      frameBefore,
      frameAfter: this.frame
    })
  }

  /** Machine currently used for snapshot/context checks and control operations. */
  get machine(): MachineId {
    return this.profile.machine
  }

  /** Video standard currently used for snapshot/context checks and control operations. */
  get videoStandard(): VideoStandard {
    return this.profile.videoStandard
  }

  /** True once the underlying session passed its program entry/start handshake. */
  get programStarted(): boolean {
    return this.session.programStarted === true
  }

  /** Create a hidden checkpoint owned by one core subsystem. */
  async createInternalCheckpoint(
    owner: InternalCheckpointOwner,
    options: CheckpointOptions,
    options2?: { rearmable?: boolean; meta?: Record<string, unknown> }
  ): Promise<number> {
    return createOwnedCheckpoint(this.session, owner, options, options2)
  }

  /** Delete a hidden checkpoint only when the caller owns it. */
  async deleteInternalCheckpoint(
    checkpoint: number,
    owner: InternalCheckpointOwner
  ): Promise<void> {
    await deleteOwnedCheckpoint(this.session, owner, checkpoint)
  }

  /** Consume the session's hidden entry barrier and leave the CPU at entry. */
  async runToEntry(timeoutMs?: number): Promise<{ pc: number; registers: ViceRegisterMap }> {
    if (typeof this.session.runToEntry === 'function') {
      return this.session.runToEntry(timeoutMs)
    }
    throw new Error('The session does not support runToEntry.')
  }

  /** Joystick ports currently held by persistent `set` calls, sorted by port. */
  heldJoystickPortsInUse(): Array<1 | 2> {
    return [...this.heldJoystickPorts].sort((left, right) => left - right)
  }

  /**
   * Release every held joystick port through the normal joystick primitives.
   * Each port gets one neutralization retry; all ports are attempted and any
   * remaining failures are reported together so a stuck input is never hidden.
   */
  async releaseHeldJoystickInputs(): Promise<void> {
    const ports = this.heldJoystickPortsInUse()
    if (ports.length === 0) return
    const failures: string[] = []
    for (const port of ports) {
      let lastError: unknown
      let released = false
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          await this.joystick({ port, action: 'release' })
          released = true
          break
        } catch (error) {
          lastError = error
        }
      }
      if (!released) failures.push(`port ${port}: ${errorMessage(lastError)}`)
    }
    if (failures.length > 0) {
      throw new Error(
        `Could not release held joystick input (${failures.join('; ')}); ` +
          'call joystick_input with action "release" before continuing.'
      )
    }
  }

  /**
   * Restore a prepared snapshot through the shared F3/F7 helper after
   * releasing held inputs. Clears/rearms known hooks, resets epoch/frame/
   * stopwatch and increments stateGeneration inside the restore path.
   */
  async restorePreparedSnapshot(prepared: PreparedSnapshot): Promise<RestoredSnapshotDetails> {
    await this.releaseHeldJoystickInputs()
    return restorePreparedSnapshotDetailed(this.session, this, prepared)
  }

  /**
   * Pause a primary session for a tool run, remembering whether it was
   * running so a clean caller can apply the saved resume rule.
   */
  async pausePrimary(): Promise<PrimaryPauseState> {
    this.requireLiveness({})
    const wasRunning = this.session.state === 'running'
    if (wasRunning) await this.session.pause()
    return { wasRunning }
  }

  /**
   * Resume a paused primary session only after a clean completion when both
   * the saved state and explicit resume policy allow it. Failures/timeouts
   * leave the CPU stopped.
   */
  async resumePrimary(
    state: PrimaryPauseState,
    options: { resume: boolean; succeeded: boolean }
  ): Promise<boolean> {
    if (!options.succeeded || !options.resume || !state.wasRunning) return false
    await this.session.run()
    return true
  }

  /** Rebind timing geometry after a project or video-standard change. */
  reconfigure(machine: MachineId, videoStandard: VideoStandard): void {
    this.profile = machineProfile(machine, videoStandard)
    this.frames.reset(frameBoundaryFor(this.profile))
    // A reconfigure follows a fresh spawn, stop or project switch, so any
    // remembered joyport device resources belong to a previous emulator.
    this.clearJoyportDevices()
  }

  /** Drop cached joyport device resources after an emulator state change. */
  private clearJoyportDevices(): void {
    this.joyportDeviceOriginals.clear()
  }

  /**
   * Reset control timing and input caches after a snapshot restore. The VICE
   * snapshot restores the emulated joystick state itself, so only local caches
   * and the stopwatch/frame epoch need clearing.
   */
  async resetAfterSnapshotRestore(): Promise<{ resetEpochFailed: boolean }> {
    this.clearJoyportDevices()
    this.heldJoystickPorts.clear()
    let resetEpochFailed = false
    try {
      await this.resetEpoch(250)
    } catch {
      resetEpochFailed = true
    }
    return { resetEpochFailed }
  }

  /** Frames counted by the server since the last start, reset or snapshot load. */
  get frame(): number {
    return this.frames.frame
  }

  /** The raster line where the server counts frame crossings. */
  get boundaryLine(): number {
    return this.frames.boundaryLine
  }

  /** The configured frame height, or null when the machine has no VIC-II raster. */
  get linesPerFrame(): number | null {
    return this.profile.linesPerFrame
  }

  /** Absolute cycles, raster position, frame counter and configured geometry. */
  async timing(): Promise<TimingSnapshot> {
    this.requireLiveness({ textMonitor: true })
    return (await this.readWaitPosition()).position
  }

  /**
   * Read the VIC-II register block and sprite data. Registers and CIA2 bank
   * bits come from the live I/O bank; the screen region is then read from RAM at
   * the decoded absolute address so sprite pointers are correct for every bank.
   * Machines without a VIC-II report unsupported before any memory read.
   */
  async vicState(): Promise<VicState> {
    if (!this.profile.supportsVicII) {
      return decodeVicState(
        this.profile.machine,
        Buffer.alloc(0),
        Buffer.alloc(0),
        Buffer.alloc(0),
        Buffer.alloc(0),
        this.profile.videoStandard
      )
    }

    const registers = Buffer.from(await this.session.readMemory(0xd000, 0xd02e, true))
    const cia = await this.session.readMemory(0xdd00, 0xdd02, true)
    const cia2 = Buffer.from([cia[0] ?? 0])
    const cia2Ddr = Buffer.from([cia[2] ?? 0])

    // The screen address depends only on the registers, so decode once against
    // a full zero screen buffer and use it to read the real 1 KB region.
    const preview = decodeVicState(
      this.profile.machine,
      registers,
      cia2,
      cia2Ddr,
      Buffer.alloc(0x400),
      this.profile.videoStandard
    )
    const screenRam = await this.session.readMemoryBank(
      'ram',
      preview.screenAddress,
      preview.screenAddress + 0x3ff
    )
    const state = decodeVicState(
      this.profile.machine,
      registers,
      cia2,
      cia2Ddr,
      screenRam,
      this.profile.videoStandard
    )
    if (this.profile.machine === 'c128') await this.addVicIIeExtraRegisters(state)
    return state
  }

  /**
   * VIC-IIe adds registers at `$d02f-$d03f`. They share their addresses with
   * the C128's MMU registers, so read them through the I/O bank and treat a
   * failed read as a warning rather than losing the base VIC state.
   */
  private async addVicIIeExtraRegisters(state: VicState): Promise<void> {
    try {
      const extra = await this.session.readMemory(0xd02f, 0xd03f, true)
      for (let offset = 0x2f; offset <= 0x3f; offset += 1) {
        state.raw[`d0${offset.toString(16)}`] = extra[offset - 0x2f] ?? 0
      }
    } catch {
      state.warnings.push(C128_VIC_EXTRA_WARNING)
    }
  }

  /**
   * Render one live sprite or every enabled sprite as an inline PNG. Live VIC
   * state supplies the colours, flags, VIC bank and sprite pointers. Pointer
   * bytes are always read through main RAM, while the 63 data bytes may be read
   * through another VICE bank. Machines without a VIC-II fail before any read.
   */
  async spriteViewer(options: SpriteViewerOptions): Promise<SpriteRenderResult> {
    if (!Number.isInteger(options.scale) || options.scale < 1 || options.scale > 8) {
      throw new Error('scale must be an integer between 1 and 8.')
    }
    if (
      options.sprite !== 'all' &&
      (!Number.isInteger(options.sprite) || options.sprite < 0 || options.sprite > 7)
    ) {
      throw new Error('sprite must be an integer from 0 to 7 or "all".')
    }
    if (
      options.address !== undefined &&
      (!Number.isInteger(options.address) || options.address < 0 || options.address > 0xffff)
    ) {
      throw new Error('address must be an integer from 0 to $ffff.')
    }
    if (options.bank !== undefined && options.bank.trim() === '') {
      throw new Error('bank must be a non-empty string.')
    }
    if (options.sprite === 'all' && options.address !== undefined) {
      throw new Error('address can only be used with a single sprite.')
    }

    const vic = await this.vicState()
    if (!vic.supported) {
      throw new Error(`Sprite viewer is not available on ${vic.machine}.`)
    }

    const mc0 = (vic.raw.d025 ?? 1) & 15
    const mc1 = (vic.raw.d026 ?? 2) & 15
    const backgroundColor = (vic.raw.d021 ?? 0) & 15
    const bank = options.bank ?? 'ram'
    const sources: SpriteRenderSource[] = []

    if (options.sprite === 'all') {
      for (const sprite of vic.sprites) {
        if (!sprite.enabled) continue
        sources.push(await this.readSpriteSource(vic.vicBank, sprite, bank, undefined))
      }
    } else {
      const sprite = vic.sprites[options.sprite]
      if (sprite === undefined) {
        throw new Error(`Sprite ${options.sprite} is not available.`)
      }
      sources.push(await this.readSpriteSource(vic.vicBank, sprite, bank, options.address))
    }

    return renderSprites(sources, {
      scale: options.scale,
      multicolorColors: [mc0, mc1],
      backgroundColor,
      bank,
      // `all` is always a contact sheet, even with a single enabled sprite. A
      // single sprite keeps its natural expanded size.
      ...(options.sprite === 'all' ? { columns: 2 } : {})
    })
  }

  /** Read a live sprite's pointer through RAM and its 63 data bytes through `bank`. */
  private async readSpriteSource(
    vicBank: number,
    sprite: VicState['sprites'][number],
    bank: string,
    address: number | undefined
  ): Promise<SpriteRenderSource> {
    let pointer: number | undefined
    let dataAddress: number
    if (address !== undefined) {
      dataAddress = address
    } else {
      const pointerBytes = await this.session.readMemoryBank('ram', sprite.pointer, sprite.pointer)
      pointer = pointerBytes[0] ?? 0
      dataAddress = vicBank * 0x4000 + pointer * 64
    }

    if (dataAddress + 62 > 0xffff) {
      throw new Error(`Sprite data at $${dataAddress.toString(16)} does not fit in 16-bit memory.`)
    }

    const data = Buffer.from(await this.session.readMemoryBank(bank, dataAddress, dataAddress + 62))

    return {
      data,
      address: dataAddress,
      ...(pointer !== undefined ? { pointer } : {}),
      color: sprite.color,
      multicolor: sprite.multicolor,
      expandX: sprite.expandX,
      expandY: sprite.expandY
    }
  }

  /**
   * Render the 256-character charset as a 16x16 grid. The `vic` source uses
   * the live charset address and a supplied address is ignored with a warning;
   * without an explicit bank, its `$1000-$1fff`/`$9000-$9fff` character-ROM
   * windows are read through the `rom` bank at `$d000 + (address & $0fff)`.
   * `ram` requires an explicit address and `rom` defaults to `$d000`. An
   * explicit bank is always honored exactly.
   */
  async charsetViewer(options: CharsetViewOptions): Promise<CharsetViewResult> {
    if (!Number.isInteger(options.scale) || options.scale < 1 || options.scale > 8) {
      throw new Error('scale must be an integer between 1 and 8.')
    }
    if (options.source !== 'vic' && options.source !== 'ram' && options.source !== 'rom') {
      throw new Error('source must be "vic", "ram" or "rom".')
    }
    if (
      options.address !== undefined &&
      (!Number.isInteger(options.address) || options.address < 0 || options.address > 0xffff)
    ) {
      throw new Error('address must be an integer from 0 to $ffff.')
    }
    if (
      options.compareTo !== undefined &&
      (!Number.isInteger(options.compareTo) || options.compareTo < 0 || options.compareTo > 0xffff)
    ) {
      throw new Error('compareTo must be an integer from 0 to $ffff.')
    }
    if (options.bank !== undefined && options.bank.trim() === '') {
      throw new Error('bank must be a non-empty string.')
    }

    const warnings: string[] = []
    let address: number
    let readBank: string
    let readAddress: number
    let compareBank: string | undefined
    let compareAddress: number | undefined

    if (options.source === 'vic') {
      const vic = await this.vicState()
      if (!vic.supported) {
        throw new Error(`Charset viewer is not available on ${vic.machine}.`)
      }
      address = vic.charsetAddress
      if (options.address !== undefined) {
        warnings.push('Address is ignored for source "vic"; using the live charset address.')
      }
      compareAddress = options.compareTo
      if (options.bank !== undefined) {
        readBank = options.bank
        readAddress = address
        compareBank = options.bank
      } else {
        readBank = 'ram'
        readAddress = address
        compareBank = 'ram'
        let translated = false
        if (isVicCharacterRomWindow(address)) {
          readBank = 'rom'
          readAddress = vicCharacterRomAddress(address)
          translated = true
        }
        if (options.compareTo !== undefined && isVicCharacterRomWindow(options.compareTo)) {
          compareBank = 'rom'
          compareAddress = vicCharacterRomAddress(options.compareTo)
          translated = true
        }
        if (translated) warnings.push(CHARACTER_ROM_WINDOW_WARNING)
      }
    } else if (options.source === 'ram') {
      if (options.address === undefined) {
        throw new Error('address is required for source "ram".')
      }
      address = options.address
      readBank = options.bank ?? 'ram'
      readAddress = address
      compareBank = readBank
      compareAddress = options.compareTo
    } else {
      address = options.address ?? 0xd000
      readBank = options.bank ?? 'rom'
      readAddress = address
      compareBank = readBank
      compareAddress = options.compareTo
    }

    if (address + 2047 > 0xffff) {
      throw new Error('Charset address must leave room for 2048 bytes below $10000.')
    }
    if (options.compareTo !== undefined && options.compareTo + 2047 > 0xffff) {
      throw new Error('Charset address must leave room for 2048 bytes below $10000.')
    }

    const data = await readCharsetBytes(this.session, readBank, readAddress)
    let compare: Buffer | undefined
    if (compareAddress !== undefined) {
      compare = await readCharsetBytes(this.session, compareBank ?? readBank, compareAddress)
    }

    return { ...renderCharset(data, options.scale, compare), address, warnings }
  }

  /**
   * Read the sprite collision and enable registers from the live I/O bank.
   * Machines without a VIC-II report unsupported before any memory read.
   */
  async collisionState(): Promise<CollisionState> {
    if (!this.profile.supportsVicII) {
      return decodeCollisionState(this.profile.machine, 0, 0, 0)
    }

    const collision = await this.session.readMemory(0xd01e, 0xd01f, true)
    const enabled = await this.session.readMemory(0xd015, 0xd015, true)
    return decodeCollisionState(
      this.profile.machine,
      collision[0] ?? 0,
      collision[1] ?? 0,
      enabled[0] ?? 0
    )
  }

  /**
   * Read the SID register block from the live I/O bank and the chip model from
   * VICE. SID registers are write-only, so the result describes the last values
   * written rather than live oscillator or envelope state. Machines without a
   * SID report unsupported before any memory or resource read, and a failed
   * resource lookup degrades to `unknown` instead of failing the tool.
   */
  async sidState(): Promise<SidState> {
    if (!this.profile.supportsSid) {
      return decodeSidState(
        this.profile.machine,
        Buffer.alloc(0),
        'unknown',
        this.profile.videoStandard
      )
    }

    const registers = Buffer.from(await this.session.readMemory(0xd400, 0xd418, true))
    let model: SidState['model'] = 'unknown'
    try {
      model = sidModelFromResource(await this.session.getResource('SidModel'))
    } catch {
      // The register snapshot is still useful; the model only affects cutoff Hz.
    }
    return decodeSidState(this.profile.machine, registers, model, this.profile.videoStandard)
  }

  /**
   * Decode the visible memory map from the CPU port at `$01`, marking the last
   * successful build's PRG load range and labels. The PRG header supplies the
   * exact load address; a missing or malformed artifact degrades to a warning so
   * the rest of the map is still useful. Machines without a VIC-II return the
   * unsupported shape before any memory read.
   */
  async memoryMap(): Promise<MemoryMapResult> {
    if (!this.profile.supportsVicII) {
      return decodeC64MemoryMap({
        cpuPort: 0,
        machine: this.profile.machine
      })
    }

    const cpuPort = (await this.session.readMemory(0x0001, 0x0001))[0] ?? 0
    const warnings: string[] = []
    let programRange: { start: number; end: number } | undefined
    let labels: SymbolEntry[] | undefined

    const build = this.lastBuildValue
    if (build !== undefined) {
      const prg = build.artifacts.prg
      if (prg !== undefined && prg !== '') {
        try {
          const data = await readFile(prg)
          if (data.length >= 2) {
            const start = data.readUInt16LE(0)
            const length = data.length - 2
            if (length > 0) {
              const end = start + length - 1
              if (end <= 0xffff) {
                programRange = { start, end }
              } else {
                warnings.push(`PRG "${prg}" extends beyond $ffff; the PRG load range is omitted.`)
              }
            }
          } else if (data.length === 1) {
            warnings.push(`PRG "${prg}" is shorter than two bytes; the PRG load range is omitted.`)
          }
        } catch {
          warnings.push(`Could not read PRG "${prg}"; the PRG load range is omitted.`)
        }
      }

      const buildLabels = build.artifacts.labels
      if (buildLabels !== undefined) {
        labels = Object.entries(buildLabels).map(([name, address]) => ({ name, address }))
      }
    }

    const result = decodeC64MemoryMap({
      cpuPort,
      machine: this.profile.machine,
      ...(programRange !== undefined ? { programRange } : {}),
      ...(labels !== undefined ? { labels } : {})
    })
    if (warnings.length > 0) result.warnings.unshift(...warnings)
    return result
  }

  /**
   * Save the current machine state through VICE's DUMP command. VICE writes a
   * same-directory temporary `.vsf`, which is verified and renamed atomically so
   * the final name cannot be broken by VICE's filename handling and a failed
   * DUMP never leaves a partial snapshot. The CPU is left as `dumpSnapshot`
   * found it; the MCP tool owns the resume policy.
   */
  async saveSnapshot(options: SnapshotSaveOptions): Promise<SnapshotInfo> {
    assertNoActiveInternalCheckpoints(this.session, 'save')
    if (options.base !== undefined && options.base.length === 0) {
      throw new Error('Snapshot base name must not be empty.')
    }
    // `path` is a project export target, not a cache location. Normalise it
    // before resolving so extensionless targets gain `.vsf`, mixed-case
    // extensions become lowercase and manifest targets are rejected instead of
    // being exported under a misleading name.
    const exportTarget =
      options.path !== undefined ? normaliseSnapshotExportPath(options.path) : undefined
    const exportBase =
      exportTarget !== undefined ? basename(exportTarget).replace(/\.vsf$/i, '') : undefined

    let name: string
    if (options.name !== undefined && exportBase !== undefined) {
      // Check the requested name first so a mismatch is reported even when the
      // export basename is itself not a safe file name.
      const requested = normaliseSnapshotName(options.name)
      if (requested !== exportBase) {
        throw new Error('Snapshot name must match the export file name.')
      }
      name = exportBase
    } else if (options.name !== undefined) {
      name = normaliseSnapshotName(options.name)
    } else if (exportBase !== undefined) {
      // Without an explicit name the export basename becomes the snapshot name,
      // so it must already survive normalisation byte-for-byte. Otherwise the
      // exported `.vsf`, the cache files and the manifest would disagree.
      if (normaliseSnapshotName(exportBase) !== exportBase) {
        throw new Error(
          'Snapshot export file name may only contain letters, digits, ".", "_" and "-".'
        )
      }
      name = exportBase
    } else {
      name = generatedSnapshotName()
    }

    const exportPath =
      exportTarget !== undefined
        ? this.artifacts.resolveWrite('snapshots', exportTarget, true)
        : undefined

    const finalPath = this.artifacts.path('snapshots', `${name}.vsf`)
    const temporaryPath = this.artifacts.path('snapshots', artifactTempName('tmp', '.vsf'))
    const manifestPath = this.artifacts.path('snapshots', `${name}.json`)
    const manifestTemporaryPath = this.artifacts.path('snapshots', artifactTempName('tmp', '.json'))

    const machine = this.profile.machine
    const videoStandard = this.profile.videoStandard
    const projectDir = this.artifacts.projectDir
    let bytes: number
    let sha256: string
    let createdAt: string
    let resolvedSidModel: SidModel | undefined

    try {
      await this.session.dumpSnapshot(temporaryPath)
      let size: number
      try {
        size = (await stat(temporaryPath)).size
      } catch (error) {
        throw new Error(
          `VICE did not write the snapshot to ${temporaryPath}. ` +
            'Check that the emulator is running and try again.',
          { cause: error }
        )
      }
      if (size === 0) {
        throw new Error(
          `VICE wrote an empty snapshot to ${temporaryPath}. ` +
            'Check free disk space and try again.'
        )
      }

      // Read and hash the temporary dump before installing it so the manifest
      // is staged alongside the snapshot and the pair can be renamed together.
      const data = await readFile(temporaryPath)
      sha256 = createHash('sha256').update(data).digest('hex')
      bytes = data.length
      createdAt = new Date().toISOString()
      const model = this.session.lastOptions?.model
      const liveSidModel = await detectLiveSidModel(this.session)
      const sidModel = liveSidModel ?? this.session.lastOptions?.sidModel
      resolvedSidModel = sidModel
      const viceVersion = await this.readViceVersion()

      const runningBuild = this.session.runningBuild
      const loadingMethod = this.session.loadingMethod
      const previousBuildId = this.session.previousBuildId
      const manifest: SnapshotManifest = {
        schema: 1,
        name,
        file: `${name}.vsf`,
        bytes,
        sha256,
        createdAt,
        viceVersion,
        machine,
        ...(model !== undefined ? { model } : {}),
        videoStandard,
        projectDir,
        ...(options.labels !== undefined ? { labels: options.labels } : {}),
        ...(runningBuild !== undefined ? { build: runningBuild } : {}),
        ...(loadingMethod !== undefined ? { loadingMethod } : {}),
        ...(previousBuildId !== undefined ? { previousBuildId } : {}),
        ...(sidModel !== undefined ? { sidModel } : {}),
        ...(options.base !== undefined ? { base: options.base } : {})
      }
      await writeFile(manifestTemporaryPath, `${JSON.stringify(manifest, null, 2)}\n`, {
        mode: 0o600
      })

      await replaceSnapshotFile(temporaryPath, finalPath)
      try {
        await chmod(finalPath, 0o600)
      } catch {
        // Windows does not implement POSIX modes; the snapshot still exists.
      }

      try {
        await replaceSnapshotFile(manifestTemporaryPath, manifestPath)
      } catch (error) {
        // Never leave a new snapshot without its matching manifest (or with a
        // stale one) when the manifest cannot be installed.
        await rm(finalPath, { force: true }).catch(() => undefined)
        await rm(manifestPath, { force: true }).catch(() => undefined)
        throw error
      }
    } finally {
      // A successful rename already moved the file; a failed DUMP must not
      // leave a partial temporary behind, and cleanup must not mask the error.
      await rm(temporaryPath, { force: true }).catch(() => undefined)
      await rm(manifestTemporaryPath, { force: true }).catch(() => undefined)
    }

    let resultPath = finalPath
    let resultManifestPath = manifestPath
    if (exportPath !== undefined) {
      const exportManifestPath = exportPath.replace(/\.vsf$/i, '.json')
      await mkdir(dirname(exportPath), { recursive: true })
      const exportTemporaryPath = join(
        dirname(exportPath),
        artifactTempName('tmp', extname(exportPath))
      )
      const exportManifestTemporaryPath = join(
        dirname(exportManifestPath),
        artifactTempName('tmp', extname(exportManifestPath))
      )

      let vsfRenamed = false
      try {
        await copyFile(finalPath, exportTemporaryPath)
        await copyFile(manifestPath, exportManifestTemporaryPath)
        await replaceSnapshotFile(exportTemporaryPath, exportPath)
        vsfRenamed = true
        await replaceSnapshotFile(exportManifestTemporaryPath, exportManifestPath)
      } catch (error) {
        await rm(exportTemporaryPath, { force: true }).catch(() => undefined)
        await rm(exportManifestTemporaryPath, { force: true }).catch(() => undefined)
        if (vsfRenamed) await rm(exportPath, { force: true }).catch(() => undefined)
        throw error
      }

      resultPath = exportPath
      resultManifestPath = exportManifestPath
    }

    return {
      name,
      path: resultPath,
      bytes,
      sha256,
      manifestPath: resultManifestPath,
      createdAt,
      machine,
      videoStandard,
      projectDir,
      ...(this.session.runningBuild !== undefined ? { build: this.session.runningBuild } : {}),
      ...(this.session.loadingMethod !== undefined
        ? { loadingMethod: this.session.loadingMethod }
        : {}),
      ...(this.session.previousBuildId !== undefined
        ? { previousBuildId: this.session.previousBuildId }
        : {}),
      ...(resolvedSidModel !== undefined ? { sidModel: resolvedSidModel } : {}),
      ...(options.base !== undefined ? { base: options.base } : {})
    }
  }

  /**
   * Restore a verified snapshot. The known checkpoints are deleted before the
   * UNDUMP because VICE can invalidate their IDs, then re-armed afterwards.
   * The frame counter and boundary are reset, the stopwatch epoch is reset
   * when the text monitor is available and the CPU is left stopped.
   */
  async loadSnapshot(options: SnapshotLoadOptions): Promise<SnapshotLoadResult> {
    const hasName = options.name !== undefined
    const hasPath = options.path !== undefined
    if (!hasName && !hasPath) throw new Error('Snapshot name or path is required.')
    if (hasName && hasPath) throw new Error('Use either name or path, not both.')
    if (options.path !== undefined && /\.json$/i.test(options.path)) {
      throw new Error('Snapshot path must target a .vsf file, not a JSON manifest.')
    }
    assertNoActiveInternalCheckpoints(this.session, 'load')

    let snapshotPath: string
    let manifestPath: string
    if (options.name !== undefined) {
      const name = normaliseSnapshotName(options.name)
      snapshotPath = this.artifacts.path('snapshots', `${name}.vsf`)
      manifestPath = this.artifacts.path('snapshots', `${name}.json`)
    } else {
      snapshotPath = this.artifacts.resolveRead(options.path as string)
      manifestPath = /\.vsf$/i.test(snapshotPath)
        ? snapshotPath.replace(/\.vsf$/i, '.json')
        : `${snapshotPath}.json`
    }

    const prepared = await prepareSnapshot({
      ...(options.name !== undefined ? { name: options.name } : {}),
      ...(options.path !== undefined ? { path: options.path } : {}),
      store: this.artifacts
    })
    try {
      const manifest = prepared.manifest
      const warnings: string[] = [...prepared.warnings]
      const force = options.force === true
      const allowBuildMismatch = force || options.allowBuildMismatch === true
      const currentBuild = this.session.runningBuild
      if (manifest.build === undefined) {
        warnings.push(
          'Snapshot manifest has no build identity; loaded as a legacy snapshot without build verification.'
        )
      } else if (currentBuild === undefined) {
        if (!allowBuildMismatch) {
          throw new Error(
            `Snapshot declares build "${manifest.build.buildId}" but the running session has no verified build identity; pass force: true to restore it anyway.`
          )
        }
        warnings.push(
          force
            ? `Snapshot build "${manifest.build.buildId}" was restored over a session without a build identity using force.`
            : `Snapshot build "${manifest.build.buildId}" was restored over a session without a build identity with the build mismatch allowed.`
        )
      } else if (manifest.build.buildId !== currentBuild.buildId) {
        if (!allowBuildMismatch) {
          throw new Error(
            `Snapshot build "${manifest.build.buildId}" does not match the running build "${currentBuild.buildId}". Pass force: true to restore it anyway.`
          )
        }
        warnings.push(
          force
            ? `Snapshot build "${manifest.build.buildId}" does not match the running build "${currentBuild.buildId}"; restored with force.`
            : `Snapshot build "${manifest.build.buildId}" does not match the running build "${currentBuild.buildId}"; restored with the build mismatch allowed.`
        )
      }
      const machineMismatch = manifest.machine !== this.profile.machine
      const videoMismatch = manifest.videoStandard !== this.profile.videoStandard
      const runningModel = this.session.lastOptions?.model
      const modelMismatch =
        manifest.model !== undefined &&
        runningModel !== undefined &&
        manifest.model !== runningModel

      if (!force) {
        if (machineMismatch) {
          throw new Error(
            `Snapshot machine "${manifest.machine}" does not match the running ` +
              `"${this.profile.machine}" machine. Pass force: true to restore it anyway.`
          )
        }
        if (videoMismatch) {
          throw new Error(
            `Snapshot video standard "${manifest.videoStandard}" does not match the running ` +
              `"${this.profile.videoStandard}" video standard. Pass force: true to restore it anyway.`
          )
        }
        if (modelMismatch) {
          throw new Error(
            `Snapshot model "${manifest.model}" does not match the running model ` +
              `"${runningModel}". Pass force: true to restore it anyway.`
          )
        }
      } else {
        if (machineMismatch) {
          warnings.push(
            `Snapshot machine "${manifest.machine}" does not match the running ` +
              `"${this.profile.machine}" machine; restored with force.`
          )
        }
        if (videoMismatch) {
          warnings.push(
            `Snapshot video standard "${manifest.videoStandard}" does not match the running ` +
              `"${this.profile.videoStandard}" video standard; restored with force.`
          )
        }
        if (modelMismatch) {
          warnings.push(
            `Snapshot model "${manifest.model}" does not match the running model ` +
              `"${runningModel}"; restored with force.`
          )
        }
      }

      const details = await restorePreparedSnapshotDetailed(this.session, this, prepared)
      warnings.push(...details.warnings)

      let position: TimingSnapshot
      let timingFailed = false
      try {
        position = await this.timing()
      } catch {
        timingFailed = true
        const registers = normaliseRegisters(await this.session.registers())
        position = {
          cycles: 0,
          frame: this.frame,
          rasterLine: registers.lin,
          rasterCycle: registers.cyc,
          videoStandard: this.profile.videoStandard,
          cyclesPerLine: this.profile.cyclesPerLine,
          linesPerFrame: this.profile.linesPerFrame,
          frameBoundaryLine: this.frames.boundaryLine,
          atFrameBoundary: registers.lin === this.frames.boundaryLine
        }
        warnings.push(
          'The stopwatch is unavailable; cycles are reported as 0 and the raster position came ' +
            'from registers.'
        )
      }

      if (details.resetEpochFailed && !timingFailed) {
        warnings.push(
          'The stopwatch could not be reset; cycle values are relative to the previous epoch.'
        )
      }

      return {
        pc: details.pc,
        position,
        rearmed: details.rearmed,
        warnings,
        manifest: {
          name: manifest.name,
          path: snapshotPath,
          bytes: manifest.bytes,
          sha256: manifest.sha256,
          manifestPath,
          createdAt: manifest.createdAt,
          machine: manifest.machine,
          videoStandard: manifest.videoStandard,
          projectDir: manifest.projectDir ?? this.artifacts.projectDir,
          ...(manifest.build !== undefined ? { build: manifest.build } : {}),
          ...(manifest.loadingMethod !== undefined
            ? { loadingMethod: manifest.loadingMethod }
            : {}),
          ...(manifest.previousBuildId !== undefined
            ? { previousBuildId: manifest.previousBuildId }
            : {}),
          ...(manifest.sidModel !== undefined ? { sidModel: manifest.sidModel } : {}),
          ...(manifest.base !== undefined ? { base: manifest.base } : {})
        }
      }
    } finally {
      prepared.cleanup()
    }
  }

  /** Format the running VICE major.minor, or `unknown` when unavailable. */
  private async readViceVersion(): Promise<string> {
    try {
      const info = await this.session.getViceInfo()
      return info.version.slice(0, 2).join('.')
    } catch {
      // The snapshot itself is valid; a missing version must not fail the save.
      return 'unknown'
    }
  }

  /** Reset the stopwatch epoch, frame counter and active boundary together. */
  async resetEpoch(boundaryLine = DEFAULT_BOUNDARY_LINE): Promise<void> {
    let stopwatchFailure: unknown
    try {
      await this.textCommand('stopwatch reset', undefined, { discardUnsolicited: true })
    } catch (error) {
      stopwatchFailure = error
    }
    this.frames.reset(boundaryLine)
    if (stopwatchFailure) throw stopwatchFailure
  }

  /**
   * Advance deterministic frame boundaries. The CPU is left stopped at the
   * final boundary unless `resume` is requested. When another checkpoint (a
   * user breakpoint or watchpoint) stops execution first, `completed` is false
   * and the CPU stays stopped at that checkpoint even if `resume` was
   * requested, so the user's stop is never silently skipped. Machines without
   * VIC-II raster geometry are rejected before any checkpoint is armed.
   */
  async frameAdvance(options: FrameAdvanceOptions): Promise<FrameAdvanceResult> {
    this.requireLiveness({ textMonitor: true })
    const linesPerFrame = this.profile.linesPerFrame
    if (linesPerFrame === null) {
      throw new Error(
        `Frame stepping is not supported on ${this.profile.machine}; ` +
          'VIC-II raster geometry is unavailable.'
      )
    }
    if (!Number.isInteger(options.count) || options.count < 0 || options.count > 1000) {
      throw new Error('Frame count must be an integer between 0 and 1000.')
    }
    if (
      options.boundaryLine !== undefined &&
      (!Number.isInteger(options.boundaryLine) ||
        options.boundaryLine < 1 ||
        options.boundaryLine > linesPerFrame - 1)
    ) {
      throw new Error(`boundaryLine must be between 1 and ${linesPerFrame - 1}.`)
    }

    const frameBefore = this.frame
    const result = await this.frames.advance(options)
    if (options.resume && result.completed) await this.session.run()
    if (this.suppressFrameObserver === 0) {
      await this.inputObserver?.onFrameAdvance?.({
        framesAdvanced: result.framesAdvanced,
        frameBefore,
        frameAfter: this.frame
      })
    }
    return result
  }

  /**
   * Switch a joyport device resource to VICE's Joyport I/O simulation so
   * JOYPORT_SET actually drives the CIA joystick lines, remembering the original
   * value for later restoration.
   *
   * The live resource is always re-read before trusting the cached original:
   * snapshot restores and emulator replacements can reset it behind the cache.
   * Returns true when this call freshly selected device 37.
   */
  private async ensureJoyportDevice(port: 1 | 2): Promise<boolean> {
    const name = JOYPORT_DEVICE_RESOURCES[port]
    const current = await this.session.getResource(name)
    const value =
      typeof current.value === 'number' ? current.value : Number.parseInt(current.value, 10)
    if (!Number.isInteger(value)) {
      throw new Error(
        `VICE resource ${name} returned a non-integer joystick device "${String(current.value)}".`
      )
    }
    if (value === JOYPORT_IO_SIMULATION_DEVICE) {
      if (!this.joyportDeviceOriginals.has(port)) {
        this.joyportDeviceOriginals.set(port, current)
      }
      return false
    }
    await this.session.setResource(name, JOYPORT_IO_SIMULATION_DEVICE, current.type)
    // Replace any stale cached original with the live value (for example the
    // device restored by a snapshot load or a fresh emulator's default).
    this.joyportDeviceOriginals.set(port, current)
    return true
  }

  /** Restore the original joyport device resource once it is no longer held. */
  private async restoreJoyportDevice(port: 1 | 2): Promise<void> {
    const original = this.joyportDeviceOriginals.get(port)
    if (original === undefined) return
    const name = JOYPORT_DEVICE_RESOURCES[port]
    await this.session.setResource(name, original.value, original.type)
    this.joyportDeviceOriginals.delete(port)
  }

  private async restoreJoyportDeviceWithRetry(port: 1 | 2): Promise<void> {
    let failure: unknown
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await this.restoreJoyportDevice(port)
        return
      } catch (error) {
        failure = error
      }
    }
    throw new Error(
      `could not restore VICE joystick device resource ${JOYPORT_DEVICE_RESOURCES[port]} ` +
        `after 2 attempts (${errorMessage(failure)}).`,
      { cause: failure }
    )
  }

  /**
   * Drive one simulated joystick port through VICE `JOYPORT_SET`.
   *
   * JOYPORT_SET only drives the Joyport I/O simulation device (VICE device 37),
   * so the selected port resource (`JoyPort1Device`/`JoyPort2Device`) is
   * switched on first. Its raw output lines are active-low: neutral is 0x1f and
   * a pressed button clears its bit (`(~mask) & 0x1f`). The original device is
   * restored whenever the port is released or a press finishes; a persistent
   * `set` keeps the port on device 37 until `release`.
   *
   * `set` leaves a non-zero mask applied, `release` clears the port, and
   * `press` holds the mask for exactly `frames` boundaries before neutralising
   * it. A press always neutralises in `finally`, even when frame stepping throws
   * or stops at a foreign checkpoint; in both cases the original error wins and
   * the checkpoint is left untouched. Port, action and frame count are validated
   * before the joystick or its device resource is touched.
   */
  async joystick(options: JoystickOptions): Promise<JoystickResult> {
    this.requireLiveness({ textMonitor: true })
    const frameBefore = this.frame
    const port = options.port ?? 2
    const action = options.action ?? 'set'
    const frames = options.frames

    if (port !== 1 && port !== 2) {
      throw new Error('Joystick port must be 1 or 2.')
    }
    if (action !== 'set' && action !== 'press' && action !== 'release') {
      throw new Error('Joystick action must be "set", "press" or "release".')
    }
    if (
      frames !== undefined &&
      (!Number.isInteger(frames) || frames < JOYSTICK_MIN_FRAMES || frames > JOYSTICK_MAX_FRAMES)
    ) {
      throw new Error(
        `Joystick frames must be an integer between ${JOYSTICK_MIN_FRAMES} and ${JOYSTICK_MAX_FRAMES}.`
      )
    }
    if (action === 'press' && frames === undefined) {
      throw new Error('Joystick press requires frames between 1 and 600.')
    }

    let mask = 0
    for (const [flag, bit] of JOYSTICK_BITS) {
      const pressed = options[flag]
      if (pressed === undefined) continue
      if (typeof pressed !== 'boolean') {
        throw new Error(`Joystick ${flag} must be a boolean.`)
      }
      if (pressed) mask |= bit
    }

    const lines = ~mask & JOYSTICK_NEUTRAL_LINES

    await this.inputObserver?.onBeforeJoystick?.({
      port,
      action,
      mask: action === 'release' ? 0 : mask,
      ...(frames !== undefined ? { frames } : {}),
      frameBefore
    })

    if (action === 'release') {
      const configuredNow = await this.ensureJoyportDevice(port)
      try {
        await this.session.setJoyport(port, JOYSTICK_NEUTRAL_LINES)
      } catch (error) {
        if (configuredNow) await this.restoreJoyportDevice(port).catch(() => undefined)
        throw error
      }
      this.heldJoystickPorts.delete(port)
      try {
        await this.restoreJoyportDeviceWithRetry(port)
      } catch (error) {
        throw new Error(`Joystick release failed: ${errorMessage(error)}`, { cause: error })
      }
      const result = { mask: 0, position: await this.timing() }
      await this.notifyJoystick(port, action, 0, undefined, frameBefore)
      return result
    }

    if (action === 'set') {
      const configuredNow = await this.ensureJoyportDevice(port)
      try {
        await this.session.setJoyport(port, lines)
      } catch (error) {
        if (configuredNow) await this.restoreJoyportDevice(port).catch(() => undefined)
        throw error
      }
      if (mask === 0) {
        this.heldJoystickPorts.delete(port)
        try {
          await this.restoreJoyportDeviceWithRetry(port)
        } catch (error) {
          throw new Error(`Joystick set failed: ${errorMessage(error)}`, { cause: error })
        }
      } else {
        this.heldJoystickPorts.add(port)
      }
      const result = { mask, position: await this.timing() }
      await this.notifyJoystick(port, action, mask, undefined, frameBefore)
      return result
    }

    if (frames === undefined) {
      throw new Error('Joystick press requires frames between 1 and 600.')
    }

    const configuredNow = await this.ensureJoyportDevice(port)
    try {
      await this.session.setJoyport(port, lines)
    } catch (error) {
      if (configuredNow) await this.restoreJoyportDevice(port).catch(() => undefined)
      throw error
    }

    let position: TimingSnapshot | undefined
    let failure:
      | {
          error: unknown
          framesAdvanced?: number
          breakpoint?: { checkpoint: number; pc: number }
        }
      | undefined
    let neutralFailure: unknown
    let restoreFailure: unknown
    try {
      this.suppressFrameObserver += 1
      try {
        const advance = await this.frameAdvance({ count: frames, align: false, resume: false })
        position = advance.to
        if (
          advance.completed !== true ||
          advance.framesAdvanced !== frames ||
          advance.breakpoint !== undefined
        ) {
          const breakpoint = advance.breakpoint
          const stopDetail = breakpoint
            ? ` at checkpoint ${breakpoint.checkpoint} (PC $${breakpoint.pc.toString(16).padStart(4, '0')})`
            : ''
          failure = {
            error: new Error(
              `Joystick press failed after a partial advance: advanced ${advance.framesAdvanced} of ${frames} frame(s)${stopDetail}; input was neutralised.`
            ),
            framesAdvanced: advance.framesAdvanced,
            ...(breakpoint !== undefined ? { breakpoint } : {})
          }
        }
      } finally {
        this.suppressFrameObserver -= 1
      }
    } catch (error) {
      failure = { error }
    } finally {
      // VICE has no transactional joystick write: retry the neutral lines once
      // so a transient command failure does not leave the port held.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          await this.session.setJoyport(port, JOYSTICK_NEUTRAL_LINES)
          neutralFailure = undefined
          break
        } catch (error) {
          neutralFailure = error
        }
      }
      // Only restore the original device after the port is actually neutral;
      // if neutralise failed, leave device 37 active so the residual state is
      // real and a later release can clear it.
      if (neutralFailure === undefined) {
        this.heldJoystickPorts.delete(port)
        try {
          await this.restoreJoyportDeviceWithRetry(port)
        } catch (error) {
          restoreFailure = error
        }
      }
    }

    if (failure !== undefined || neutralFailure !== undefined || restoreFailure !== undefined) {
      const failureError =
        failure?.error ?? neutralFailure ?? restoreFailure ?? new Error('Joystick press failed.')
      const framesAdvanced =
        failure?.framesAdvanced ?? (position !== undefined ? frames : undefined)
      try {
        await this.inputObserver?.onJoystickFailure?.({
          port,
          action: 'press',
          frames,
          frameBefore,
          frameAfter: this.frame,
          ...(framesAdvanced !== undefined ? { framesAdvanced } : {}),
          ...(failure?.breakpoint !== undefined ? { breakpoint: failure.breakpoint } : {}),
          error: failureError
        })
      } catch {
        // Best-effort invalidation never hides the primary joystick failure.
      }
    }

    if (neutralFailure !== undefined) {
      const outcome = position === undefined ? 'failed' : `completed at frame ${position.frame}`
      const original = failure === undefined ? '' : ` with "${errorMessage(failure.error)}"`
      throw new Error(
        `Joystick press ${outcome}${original} but port ${port} could not be neutralised ` +
          `after 2 attempts; it may still be pressed — call joystick_input with action ` +
          `"release" (${errorMessage(neutralFailure)}).`,
        failure === undefined ? undefined : { cause: failure.error }
      )
    }
    if (restoreFailure !== undefined) {
      const outcome = position === undefined ? 'failed' : `completed at frame ${position.frame}`
      const original = failure === undefined ? '' : ` with "${errorMessage(failure.error)}"`
      throw new Error(
        `Joystick press ${outcome}${original} but ${errorMessage(restoreFailure)}`,
        failure === undefined ? { cause: restoreFailure } : { cause: failure.error }
      )
    }
    if (failure) throw failure.error
    const result = { mask, position: position as TimingSnapshot }
    await this.notifyJoystick(port, action, mask, frames, frameBefore)
    return result
  }

  /**
   * Capture a deterministic sequence of frame-boundary screenshots.
   *
   * A running machine is paused first; a machine that was already stopped stays
   * stopped. The first capture is taken on the active boundary, then the CPU
   * advances exactly `everyFrames` before each following capture. Every PNG and
   * one JSON manifest are stored under `frames/`. `resume` is honored only when
   * the sequence completes and the machine was running on entry; any failure
   * leaves the CPU stopped at the last completed capture.
   */
  private async captureScreenshotWithCrop(crop?: CropMode): Promise<{
    png: Buffer
    crop: CropMetadata
    display: DisplayGeometry
    sidecar: CropSidecar
  }> {
    const machine = this.profile.machine
    const videoStandard = this.profile.videoStandard
    const mode = validateCropForMachine(machine, crop)
    const session = this.session as ViceSession & {
      captureScreenshot?: (options?: { crop?: CropMode }) => Promise<{
        dataUrl: string
        crop: CropMetadata
        display: DisplayGeometry
        sidecar: CropSidecar
      }>
    }
    if (typeof session.captureScreenshot === 'function') {
      const captured = await session.captureScreenshot({ crop: mode })
      return {
        png: decodeScreenshotPng(captured.dataUrl),
        crop: captured.crop,
        display: captured.display,
        sidecar: captured.sidecar
      }
    }
    const dataUrl = await session.refreshScreenshot({ crop: mode })
    const png = decodeScreenshotPng(dataUrl)
    const geometry = defaultDisplayGeometry(machine, videoStandard)
    const resolved = resolveCrop({
      machine,
      videoStandard,
      geometry,
      crop: mode,
      rsel: true
    })
    return {
      png,
      crop: resolved.crop,
      display: geometry,
      sidecar: buildCropSidecar(machine, videoStandard, geometry, resolved)
    }
  }

  async screenshotSequence(options: ScreenshotSequenceOptions): Promise<ScreenshotSequenceResult> {
    this.requireLiveness({ textMonitor: true })
    const { count, everyFrames, includeImages, resume } = options
    if (
      !Number.isInteger(count) ||
      count < SCREENSHOT_SEQUENCE_MIN ||
      count > SCREENSHOT_SEQUENCE_MAX
    ) {
      throw new Error(
        `Screenshot sequence count must be an integer between ${SCREENSHOT_SEQUENCE_MIN} and ${SCREENSHOT_SEQUENCE_MAX}.`
      )
    }
    if (
      !Number.isInteger(everyFrames) ||
      everyFrames < SCREENSHOT_SEQUENCE_MIN ||
      everyFrames > SCREENSHOT_SEQUENCE_MAX
    ) {
      throw new Error(
        `Screenshot sequence everyFrames must be an integer between ${SCREENSHOT_SEQUENCE_MIN} and ${SCREENSHOT_SEQUENCE_MAX}.`
      )
    }
    if (includeImages !== 'none' && includeImages !== 'first-last' && includeImages !== 'all') {
      throw new Error('includeImages must be "none", "first-last" or "all".')
    }
    if (typeof resume !== 'boolean') {
      throw new Error('Screenshot sequence resume must be a boolean.')
    }

    const cropMode = validateCropForMachine(this.profile.machine, options.crop)
    const wasRunning = this.session.state === 'running'
    if (wasRunning) await this.session.pause()

    const aligned = await this.frameAdvance({ count: 0, align: true, resume: false })
    if (!aligned.completed) {
      throw new Error('Screenshot sequence could not reach the active frame boundary.')
    }

    const captures: ScreenshotCapture[] = []
    const pngs: Buffer[] = []
    let position = aligned.to

    for (let index = 0; index < count; index += 1) {
      if (index > 0) {
        const advance = await this.frameAdvance({
          count: everyFrames,
          align: false,
          resume: false
        })
        if (!advance.completed || advance.framesAdvanced !== everyFrames) {
          throw new Error(
            `Screenshot sequence frame advance stopped after ${advance.framesAdvanced} ` +
              `of ${everyFrames} frames.`
          )
        }
        position = advance.to
      }

      const shot = await this.captureScreenshotWithCrop(cropMode)
      const frameName = sequenceFileName('frame', 'png')
      const stored = await this.artifactsValue.write('frames', frameName, shot.png)
      await this.artifactsValue.write(
        'frames',
        `${frameName}.crop.json`,
        Buffer.from(`${JSON.stringify(shot.sidecar, null, 2)}\n`, 'utf8')
      )
      captures.push({
        id: stored.id,
        frame: position.frame,
        path: stored.path,
        cycles: position.cycles,
        rasterLine: position.rasterLine,
        crop: shot.crop,
        display: shot.display
      })
      pngs.push(shot.png)
    }

    const manifest = {
      version: 1,
      createdAt: new Date().toISOString(),
      count,
      everyFrames,
      boundaryLine: this.boundaryLine,
      cropMode,
      captures
    }
    const storedManifest = await this.artifactsValue.write(
      'frames',
      sequenceFileName('sequence', 'json'),
      Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    )

    // Pruning is housekeeping: a failure must not discard the completed
    // captures or their manifest.
    try {
      await this.artifactsValue.pruneCaptures()
    } catch {
      // Best effort.
    }

    const images = screenshotSampleIndices(count, includeImages).map((index) => ({
      data: (pngs[index] ?? Buffer.alloc(0)).toString('base64'),
      mimeType: 'image/png'
    }))
    const result: ScreenshotSequenceResult = {
      captures,
      manifestPath: storedManifest.path,
      images,
      imagesOmitted: images.length < captures.length,
      cropMode
    }

    if (resume === true && wasRunning) await this.session.run()
    return result
  }

  /**
   * Resolve the crop metadata and view for the current machine without
   * capturing pixels. Active C64 mode reads the live RSEL bit so callers can
   * validate region bounds against the actual 200- or 192-row view before a
   * screenshot is taken.
   */
  async resolveCaptureView(options: { crop?: CropMode; rsel?: boolean } = {}): Promise<{
    crop: CropMetadata
    display: DisplayGeometry
    view: { x: number; y: number; width: number; height: number }
  }> {
    const machine = this.profile.machine
    const videoStandard = this.profile.videoStandard
    const mode = validateCropForMachine(machine, options.crop)
    const geometry = defaultDisplayGeometry(machine, videoStandard)
    let rsel = options.rsel ?? true
    if (
      options.rsel === undefined &&
      mode === 'active' &&
      machine === 'c64' &&
      typeof this.session.readMemory === 'function'
    ) {
      const raw = await this.session.readMemory(0xd011, 0xd011, true)
      rsel = ((raw[0] ?? 0) & 0x08) !== 0
    }
    const resolved = resolveCrop({
      machine,
      videoStandard,
      geometry,
      crop: mode,
      rsel
    })
    return { crop: resolved.crop, display: geometry, view: resolved.view }
  }

  /**
   * Crop a live screenshot to a 320x200 display region and scale it with
   * nearest-neighbour sampling. The request is validated before the screen is
   * read, and machines without a VIC-II display are rejected before any read.
   * The CPU is left as `refreshScreenshot` found it; the MCP tool owns resume.
   */
  async captureRegion(
    region: Region,
    options: { crop?: CropMode } = {}
  ): Promise<{
    png: Buffer
    width: number
    height: number
    crop: CropMetadata
    display: DisplayGeometry
    sidecar: CropSidecar
  }> {
    this.requireLiveness({})
    if (!this.profile.supportsVicII) {
      throw new Error(`Region capture is not available on ${this.profile.machine}.`)
    }
    const mode = validateCropForMachine(this.profile.machine, options.crop)
    const expected = await this.resolveCaptureView({ crop: mode })
    validateRegion(region, expected.crop.cols, expected.crop.rows)

    const shot = await this.captureScreenshotWithCrop(mode)
    validateRegion(region, shot.crop.cols, shot.crop.rows)
    const png = await cropRegion(shot.png, region, {
      width: shot.crop.cols,
      height: shot.crop.rows
    })
    return {
      png,
      width: region.width * region.scale,
      height: region.height * region.scale,
      crop: shot.crop,
      display: shot.display,
      sidecar: shot.sidecar
    }
  }

  /**
   * Run to a VIC-II raster line and optional instruction-granular raster cycle,
   * leaving the CPU stopped at the actual position. A line-only request returns
   * immediately when already on that line. Otherwise one full-range execution
   * checkpoint is armed, conditioned, resumed and always deleted. The checkpoint
   * is deliberately not temporary: VICE 3.9 deletes a temporary checkpoint on
   * its first hit, and a full-range checkpoint includes the current PC, so it
   * would be gone before the raster condition arrives. A foreign checkpoint (a
   * user breakpoint or watchpoint) stops the wait without further stepping so
   * the user's stop is never swallowed. Machines without VIC-II raster geometry
   * are rejected before any monitor read or checkpoint.
   */
  async rasterBreakpoint(options: RasterBreakpointOptions): Promise<RasterBreakpointResult> {
    this.requireLiveness({ textMonitor: true, stopped: true })
    const { linesPerFrame, cyclesPerLine } = this.profile
    if (linesPerFrame === null || cyclesPerLine === null) {
      throw new Error(
        `Raster breakpoints are not supported on ${this.profile.machine}; ` +
          'VIC-II raster geometry is unavailable.'
      )
    }
    if (!Number.isInteger(options.line) || options.line < 0 || options.line >= linesPerFrame) {
      throw new Error(`Raster line must be an integer between 0 and ${linesPerFrame - 1}.`)
    }
    if (
      options.cycle !== undefined &&
      (!Number.isInteger(options.cycle) || options.cycle < 0 || options.cycle >= cyclesPerLine)
    ) {
      throw new Error(`Raster cycle must be an integer between 0 and ${cyclesPerLine - 1}.`)
    }
    const requestedSteps = options.maxSteps ?? DEFAULT_RASTER_MAX_STEPS
    if (!Number.isInteger(requestedSteps) || requestedSteps < 0) {
      throw new Error('maxSteps must be a non-negative integer, up to 1024.')
    }
    const maxSteps = Math.min(requestedSteps, MAX_RASTER_MAX_STEPS)
    const stopTimeoutMs = options.timeoutMs ?? RASTER_STOP_TIMEOUT_MS
    if (
      !Number.isInteger(stopTimeoutMs) ||
      stopTimeoutMs < 1 ||
      stopTimeoutMs > MAX_WAIT_TIMEOUT_MS
    ) {
      throw new Error(`timeoutMs must be an integer between 1 and ${MAX_WAIT_TIMEOUT_MS}.`)
    }
    const targetLine = options.line
    const targetCycle = options.cycle

    let position: RasterPosition | undefined
    let reached = false
    let checkpoint: number | undefined
    let breakpoint: RasterBreakpointResult['breakpoint']
    let failure: unknown
    const counted = { steps: 0 }

    try {
      position = await this.readRasterPosition()
      if (position.line === targetLine) {
        const stepped = await this.stepToRasterCycle(
          position,
          targetLine,
          targetCycle,
          maxSteps,
          counted
        )
        position = stepped.position
        reached = stepped.reached
      } else {
        checkpoint = await this.createInternalCheckpoint(
          'raster',
          {
            start: 0x0000,
            end: 0xffff,
            // OP 4 is an execution checkpoint; the raster condition selects the
            // line. Load/store checkpoints never fire on instruction fetches.
            // Not temporary: VICE 3.9 auto-deletes temporary checkpoints on the
            // first hit, and this full range includes the current PC, so the
            // checkpoint would vanish before the condition is set. Cleanup below
            // deletes it explicitly instead.
            operation: 0x04,
            stop: true,
            enabled: true,
            temporary: false
          },
          { rearmable: true }
        )
        await this.session.setCondition(checkpoint, rasterCondition(targetLine))
        const stop = await this.resumeAndWait(stopTimeoutMs)
        position = await this.readRasterPosition()
        if (stop.checkpoint !== checkpoint) {
          // A user breakpoint or watchpoint won the race. Report where it
          // stopped without stepping away from the user's stop.
          if (stop.checkpoint !== undefined) {
            breakpoint = { checkpoint: stop.checkpoint, pc: stop.pc }
          }
          reached =
            position.line === targetLine &&
            (targetCycle === undefined || position.cycle >= targetCycle)
        } else {
          const stepped = await this.stepToRasterCycle(
            position,
            targetLine,
            targetCycle,
            maxSteps,
            counted
          )
          position = stepped.position
          reached = stepped.reached
        }
      }
    } catch (error) {
      failure = error
    }

    // Cleanup must never hide the operation that failed. A deletion error only
    // surfaces when nothing else went wrong.
    let cleanupFailure: unknown
    if (checkpoint !== undefined) {
      try {
        await this.deleteInternalCheckpoint(checkpoint, 'raster')
      } catch (error) {
        cleanupFailure = error
      }
    }

    if (failure !== undefined) {
      if (!isStopTimeout(failure)) throw failure
      // Every monitor read halts the CPU, so a successful position read is
      // itself the recovery. When even that fails, ask for a direct halt best-
      // effort and keep the actionable timeout wording either way.
      let recovered: RasterPosition | undefined
      try {
        recovered = await this.readRasterPosition()
      } catch {
        recovered = undefined
      }
      if (recovered === undefined) {
        try {
          await this.halt()
        } catch {
          // Best effort: the timeout is the actionable error.
        }
      }
      throw new Error(rasterTimeoutMessage(targetLine, recovered, failure), { cause: failure })
    }
    if (cleanupFailure !== undefined) throw cleanupFailure
    if (position === undefined) {
      throw new Error('Could not read the raster position for the breakpoint.')
    }

    return {
      reached,
      line: position.line,
      cycle: position.cycle,
      pc: position.pc,
      registers: position.registers,
      cycles: position.cycles,
      steps: counted.steps,
      ...(breakpoint ? { breakpoint } : {})
    }
  }

  /**
   * Validate and execute one wait request through the shared generation-fenced
   * wait engine. Supports single or multi conditions, rising/level edges,
   * deterministic frame gates, retried transient reads/false stops and bounded
   * frame polling under one overall wall deadline.
   */
  async waitForCondition(options: WaitForConditionOptions): Promise<WaitExecutionResult> {
    this.requireLiveness({ textMonitor: true, stopped: true })
    const { signal, ...requestInput } = options
    const request = validateWaitRequest(requestInput)
    const host = createViceWaitHost(this.session, this, { signal })
    return executeWait(request, host, signal)
  }

  /**
   * Read the text monitor's CPU history. `count` is bounded so one query cannot
   * flood the socket; rows VICE formats differently are preserved in `raw`
   * rather than failing the whole trace. Build labels are optional and remain
   * owned by the MCP session, which passes its index in.
   */
  async executionTrace(count: number, symbols?: SymbolIndex): Promise<ExecutionTraceResult> {
    this.requireLiveness({ textMonitor: true })
    if (!Number.isInteger(count) || count < 1 || count > 100) {
      throw new Error(EXECUTION_TRACE_COUNT_ERROR)
    }

    let output: string
    try {
      output = await this.textCommand(`chis ${count}`, undefined, { discardUnsolicited: true })
    } catch (error) {
      // Only a monitor error reply means this build lacks `chis`; transport and
      // timeout failures must keep their own wording.
      if (error instanceof Error && TEXT_MONITOR_ERROR_PATTERN.test(error.message)) {
        throw new Error(CHIS_UNSUPPORTED_MESSAGE, { cause: error })
      }
      throw error
    }

    const parsed = parseCpuHistoryRows(output, symbols)
    return {
      count: parsed.instructions.length,
      instructions: parsed.instructions,
      raw: parsed.raw
    }
  }

  /**
   * Profile executed routines with the text monitor. Aggregate mode aligns to
   * the frame boundary once, samples `frames` whole frames and reads one flat
   * profile. Per-frame mode repeats an on/one-frame/flat/off cycle for each
   * requested frame so callers can see how a routine's cost changes over time.
   * The profiler is always turned off in `finally`; a foreign breakpoint is
   * never profiled from or resumed past, and a partial advance is reported in
   * `coverageNote` rather than discarding the samples.
   */
  async cpuProfile(options: ProfileOptions, symbols?: SymbolIndex): Promise<ProfileResult> {
    this.requireLiveness({ textMonitor: true, stopped: true })
    const { frames, top } = options
    if (!Number.isInteger(frames) || frames < 1 || frames > 1000) {
      throw new Error(PROFILE_FRAME_COUNT_ERROR)
    }
    if (!Number.isInteger(top) || top < 1 || top > 500) {
      throw new Error(PROFILE_TOP_COUNT_ERROR)
    }
    const perFrame = options.perFrame === true
    if (perFrame && frames > 32) throw new Error(PROFILE_PER_FRAME_LIMIT_ERROR)
    const resume = options.resume === true
    const previousOwner = this.frameCheckpointOwner
    this.frameCheckpointOwner = 'profile'
    try {
      // Align before enabling the profiler so aggregate samples cover whole
      // frames and a user breakpoint cannot be silently profiled from.
      const aligned = await this.frameAdvance({ count: 0, align: true, resume: false })
      if (!aligned.completed) throw new Error(profileAlignmentMessage(aligned.breakpoint))

      if (perFrame) return await this.profilePerFrame(frames, top, resume, symbols)
      return await this.profileAggregate(frames, top, resume, symbols)
    } finally {
      this.frameCheckpointOwner = previousOwner
    }
  }

  /** Verified PRG payload bounds for range-limited profile symbol attribution. */
  private profilePayloadRange(): ProfilePayloadRange | undefined {
    const build = this.session.runningBuild ?? this.lastBuildValue?.artifacts.build
    if (
      build === undefined ||
      !Number.isInteger(build.loadAddress) ||
      !Number.isInteger(build.payloadLength) ||
      build.payloadLength <= 0
    ) {
      return undefined
    }
    return { loadAddress: build.loadAddress, payloadLength: build.payloadLength }
  }

  private profileParseOptions(symbols?: SymbolIndex): ProfileParseOptions {
    const payload = this.profilePayloadRange()
    return {
      ...(symbols !== undefined ? { symbols } : {}),
      ...(payload !== undefined ? { payload } : {})
    }
  }

  /** One profiler window covering `frames` aligned frame steps. */
  private async profileAggregate(
    frames: number,
    top: number,
    resume: boolean,
    symbols?: SymbolIndex
  ): Promise<ProfileResult> {
    const parseOptions = this.profileParseOptions(symbols)
    let parsedProfile = parseProfileWithAttribution('', parseOptions)
    let advance: FrameAdvanceResult | undefined
    let rows: ProfileRow[] = []
    let failure: unknown
    let cleanupFailure: unknown
    let enabled = false

    try {
      await this.profileCommand('profile on')
      enabled = true
      advance = await this.frameAdvance({ count: frames, align: false, resume: false })
      const raw = await this.profileCommand(`profile flat ${PROFILE_QUERY_LIMIT}`)
      parsedProfile = parseProfileWithAttribution(raw, parseOptions)
      rows = parsedProfile.rows
    } catch (error) {
      failure = error
    } finally {
      if (enabled) {
        try {
          // A cleanup failure is not a capability failure: `profile on` already
          // succeeded, so keep the monitor's own wording.
          await this.profileCommand('profile off', false)
        } catch (error) {
          cleanupFailure = error
        }
      }
    }

    // A failing cleanup must never hide the primary profiling operation.
    if (failure !== undefined) throw failure
    if (cleanupFailure !== undefined) throw cleanupFailure
    if (advance === undefined) throw new Error('CPU profiling did not advance any frames.')

    const totalCycles = advance.cyclesDelta
    const routines = rows.slice(0, top)
    const profiledCycles = sumProfileCycles(rows)
    const notes: string[] = []
    if (!advance.completed) notes.push(profilePartialNote(advance, frames))
    if (profiledCycles !== totalCycles) {
      notes.push(profileCoverageNote(profiledCycles, totalCycles))
    }

    const result: ProfileResult = {
      frames: advance.framesAdvanced,
      totalCycles,
      profiledCycles,
      routines,
      attribution: parsedProfile.attribution,
      contextRows: parsedProfile.contextRows,
      warnings: parsedProfile.warnings,
      ...(notes.length > 0 ? { coverageNote: notes.join(' ') } : {})
    }

    // Never resume past a foreign checkpoint that interrupted the sample.
    if (resume && advance.completed) await this.session.run()
    return result
  }

  /** One profiler window per frame, each turned off in its own `finally`. */
  private async profilePerFrame(
    frames: number,
    top: number,
    resume: boolean,
    symbols?: SymbolIndex
  ): Promise<ProfileResult> {
    const parseOptions = this.profileParseOptions(symbols)
    const attributionParts: ProfileAttribution[] = []
    const series: ProfileFrame[] = []
    const notes: string[] = []
    let failure: unknown
    let completed = true

    for (let index = 0; index < frames; index += 1) {
      let advance: FrameAdvanceResult | undefined
      let rows: ProfileRow[] = []
      let localFailure: unknown
      let offFailure: unknown
      let enabled = false

      try {
        await this.profileCommand('profile on')
        enabled = true
        advance = await this.frameAdvance({ count: 1, align: false, resume: false })
        const raw = await this.profileCommand(`profile flat ${PROFILE_QUERY_LIMIT}`)
        const parsedProfile = parseProfileWithAttribution(raw, parseOptions)
        rows = parsedProfile.rows
        attributionParts.push(parsedProfile)
      } catch (error) {
        localFailure = error
      } finally {
        if (enabled) {
          try {
            // Cleanup errors keep their own wording; the profiler was available.
            await this.profileCommand('profile off', false)
          } catch (error) {
            offFailure = error
          }
        }
      }

      // A failing cleanup must never hide the primary per-frame operation.
      if (localFailure !== undefined) {
        failure = localFailure
        break
      }
      if (offFailure !== undefined) {
        failure = offFailure
        break
      }
      if (advance === undefined) {
        failure = new Error('CPU profiling did not advance the frame.')
        break
      }

      // A partial or zero-cycle advance is not a profiled frame. Report the
      // series break, but never count the incomplete window as a sample.
      if (!advance.completed || advance.framesAdvanced <= 0) {
        completed = false
        notes.push(profilePartialNote(advance, 1))
        break
      }

      series.push({
        frame: advance.to.frame,
        totalCycles: advance.cyclesDelta,
        profiledCycles: sumProfileCycles(rows),
        routines: rows.slice(0, top)
      })
    }

    if (failure !== undefined) throw failure

    const totalCycles = series.reduce((total, entry) => total + entry.totalCycles, 0)
    const profiledCycles = series.reduce((total, entry) => total + entry.profiledCycles, 0)
    if (profiledCycles !== totalCycles) {
      notes.push(profileCoverageNote(profiledCycles, totalCycles))
    }

    const attribution = mergeProfileAttributions(attributionParts, parseOptions)
    const result: ProfileResult = {
      frames: series.length,
      totalCycles,
      profiledCycles,
      routines: [],
      perFrame: series,
      attribution: attribution.attribution,
      contextRows: attribution.contextRows,
      warnings: attribution.warnings,
      ...(notes.length > 0 ? { coverageNote: notes.join(' ') } : {})
    }

    if (resume && completed) await this.session.run()
    return result
  }

  /** Send a profiler command, translating a monitor error into a capability error. */
  private async profileCommand(command: string, translateError = true): Promise<string> {
    const timeoutMs = command.startsWith('profile flat') ? PROFILE_FLAT_TIMEOUT_MS : undefined
    try {
      return await this.textCommand(command, timeoutMs, { discardUnsolicited: true })
    } catch (error) {
      // Only a monitor error reply can mean this build lacks the profiler;
      // transport and timeout failures must keep their own wording. Cleanup
      // calls pass `translateError: false` because `profile on` already proved
      // the profiler exists.
      if (
        translateError &&
        error instanceof Error &&
        TEXT_MONITOR_ERROR_PATTERN.test(error.message)
      ) {
        throw new Error(PROFILER_UNSUPPORTED_MESSAGE, { cause: error })
      }
      throw error
    }
  }

  /**
   * Add, remove, list or wait for grouped read/write/access watchpoints.
   * Add/remove/list never auto-resume; wait resumes once and always leaves the
   * CPU stopped, including on timeout.
   */
  async memoryWatchpoint(options: MemoryWatchpointOptions): Promise<MemoryWatchpointResult> {
    this.requireLiveness({ stopped: true })
    if (options.action === 'add') {
      const { start, end, kind } = options
      if (start === undefined || end === undefined || kind === undefined) {
        throw new Error('Adding a memory watchpoint requires start, end and kind.')
      }
      if (
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        start < 0 ||
        start > 0xffff ||
        end < 0 ||
        end > 0xffff
      ) {
        throw new Error('Watchpoint addresses must be integers between 0 and 65535.')
      }
      if (start > end) throw new Error('Watchpoint start must be less than or equal to end.')
      if (kind !== 'read' && kind !== 'write' && kind !== 'access') {
        throw new Error('Watchpoint kind must be read, write or access.')
      }
      const condition = options.condition
      if (condition !== undefined) {
        const bytes = Buffer.byteLength(condition, 'utf8')
        if (bytes > 255) {
          throw new Error(`Condition expression is ${bytes} bytes; VICE accepts at most 255.`)
        }
      }

      let group: MemoryWatchpointGroup | undefined
      try {
        group = await this.session.addWatchpointGroup({
          start,
          end,
          kind,
          ...(condition !== undefined ? { condition } : {}),
          temporary: options.temporary === true
        })
        const current = await this.session.listWatchpoints()
        return {
          action: 'add',
          state: this.session.state,
          group,
          watchpoints: current.watchpoints
        }
      } catch (error) {
        let rollbackFailure: unknown
        if (group !== undefined) {
          try {
            const rollback = await this.session.removeWatchpointGroup(group.groupId)
            if (rollback.failed.length > 0) {
              rollbackFailure = new Error(
                `VICE failed to delete checkpoint ${rollback.failed.join(', ')}.`
              )
            }
          } catch (cleanupError) {
            rollbackFailure = cleanupError
          }
        }
        if (rollbackFailure !== undefined) {
          throw new Error(
            `Memory watchpoint add failed (${errorMessage(error)}) and rollback failed: ${errorMessage(rollbackFailure)} Stop the emulator before retrying.`,
            { cause: error }
          )
        }
        throw error
      }
    }

    if (options.action === 'remove') {
      if (options.id === undefined) {
        throw new Error('Removing a memory watchpoint requires an id.')
      }
      this.validateWatchpointId(options.id)
      const removal = await this.session.removeWatchpointGroup(options.id)
      const current = await this.session.listWatchpoints()
      return {
        action: 'remove',
        state: this.session.state,
        removed: removal.removed,
        failed: removal.failed,
        groups: current.groups,
        watchpoints: current.watchpoints
      }
    }

    if (options.action === 'list') {
      const current = await this.session.listWatchpoints()
      return {
        action: 'list',
        state: this.session.state,
        groups: current.groups,
        watchpoints: current.watchpoints
      }
    }

    const timeoutMs = options.timeoutMs ?? DEFAULT_WATCHPOINT_TIMEOUT_MS
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_WATCHPOINT_TIMEOUT_MS) {
      throw new Error(`timeoutMs must be an integer between 1 and ${MAX_WATCHPOINT_TIMEOUT_MS}.`)
    }
    if (options.id !== undefined) this.validateWatchpointId(options.id)

    const listed = await this.session.listWatchpoints()
    let targets: Set<number>
    if (options.id === undefined) {
      targets = new Set(listed.watchpoints.map((watchpoint) => watchpoint.id))
      if (targets.size === 0) throw new Error('No memory watchpoints are armed.')
    } else {
      const targetIds = this.resolveWatchpointTarget(listed, options.id)
      if (!targetIds) {
        throw new Error(`No memory watchpoint matches "${String(options.id)}".`)
      }
      targets = new Set(targetIds)
    }

    // Arm the listener before resuming: VICE can emit the stop in the same
    // socket tick as the resume reply. Abort the wait if resume fails or the
    // wait will not be consumed, so its listeners and timer cannot leak.
    const controller = new AbortController()
    const stopped = this.session.waitForStop(timeoutMs, controller.signal, {
      requireCheckpoint: true
    })
    try {
      await this.session.run()
    } catch (error) {
      controller.abort()
      stopped.catch(() => undefined)
      throw error
    }

    let stop: StopInfo
    try {
      stop = await stopped
    } catch (error) {
      controller.abort()
      if (!isStopTimeout(error)) throw error
      return this.watchpointTimeoutResult()
    }

    const hitWatchpoint =
      stop.checkpoint !== undefined
        ? listed.watchpoints.find((watchpoint) => watchpoint.id === stop.checkpoint)
        : undefined
    const hit = hitWatchpoint !== undefined && targets.has(hitWatchpoint.id)
    const position = await this.readWatchpointPosition(stop)

    const result: MemoryWatchpointWaitResult = {
      action: 'wait',
      hit,
      timedOut: false,
      ...(hitWatchpoint !== undefined
        ? {
            checkpoint: hitWatchpoint.id,
            groupId: hitWatchpoint.groupId,
            // The list was captured before the hit, so include this one
            // without mutating the snapshot used to match it.
            watchpoint: { ...hitWatchpoint, hits: (hitWatchpoint.hits ?? 0) + 1 }
          }
        : {}),
      ...(!hit && hitWatchpoint === undefined && stop.checkpoint !== undefined
        ? { breakpoint: { checkpoint: stop.checkpoint, pc: stop.pc } }
        : {}),
      pc: position.pc,
      registers: position.registers,
      rasterLine: position.rasterLine,
      rasterCycle: position.rasterCycle,
      cycles: position.cycles
    }

    // Temporary groups are server-managed: delete every checkpoint in the
    // group (including both access siblings) after the first hit. The hit event
    // normally starts this cleanup already; this call waits for that in-flight
    // work and is a no-op if metadata is already gone.
    if (hitWatchpoint?.temporary === true) {
      await this.session.cleanupTemporaryGroup(hitWatchpoint.groupId)
    }
    return result
  }

  /** Arm the frame stepper's one full-range execution checkpoint. */
  async createBoundaryCheckpoint(): Promise<number> {
    const owner = this.frameCheckpointOwner
    const id = await this.createInternalCheckpoint(
      owner,
      {
        start: 0x0000,
        end: 0xffff,
        // OP 4 is an execution checkpoint; the boundary condition selects the
        // raster line. Load/store checkpoints (1/2) never fire on instruction
        // fetches and would let frame stepping hang.
        operation: 0x04,
        stop: true,
        enabled: true,
        temporary: false
      },
      { rearmable: true }
    )
    this.frameCheckpointOwners.set(id, owner)
    return id
  }

  /** Point the checkpoint at the raster line the stepper is waiting for. */
  async setBoundary(checkpoint: number, line: number): Promise<void> {
    await this.session.setCondition(checkpoint, rasterCondition(line))
  }

  /** Resume and wait for the next stop, reporting the checkpoint that hit. */
  async resumeAndWait(timeoutMs: number, signal?: AbortSignal): Promise<FrameStop> {
    if (signal?.aborted) {
      throw new RunAbortedError('cancelled', 'frame advance')
    }
    // VICE can emit the stop in the same socket tick as the resume reply, so the
    // listener must be armed before the CPU is resumed.
    const stopped = this.session.waitForStop(timeoutMs, signal, { requireCheckpoint: true })
    stopped.catch(() => undefined)
    try {
      const running = this.session.run()
      if (signal !== undefined) {
        running.catch(() => undefined)
        await Promise.race([
          running,
          stopped.then(
            () => undefined,
            (error: unknown) => Promise.reject(error)
          )
        ])
      } else {
        await running
      }
    } catch (error) {
      // The bounded wait is no longer meaningful; handle its late rejection.
      stopped.catch(() => undefined)
      throw error
    }
    const stop = await stopped
    return {
      pc: stop.pc,
      ...(stop.checkpoint !== undefined ? { checkpoint: stop.checkpoint } : {}),
      registers: stop.registers
    }
  }

  /** Delete a control-owned internal checkpoint without touching user metadata. */
  async deleteCheckpoint(checkpoint: number): Promise<void> {
    const owner = this.frameCheckpointOwners.get(checkpoint) ?? 'frame'
    await this.deleteInternalCheckpoint(checkpoint, owner)
    this.frameCheckpointOwners.delete(checkpoint)
  }

  /** Step one instruction for control operations that need it. */
  async stepInstruction(): Promise<void> {
    await this.session.step()
  }

  /** Halt a runaway CPU with a register read when a monitor stop timed out. */
  async halt(): Promise<void> {
    await this.session.registers()
  }

  /** Reject malformed remove/wait IDs before talking to the session. */
  private validateWatchpointId(id: number | string): void {
    if (typeof id === 'string') {
      if (id.length === 0) throw new Error('Memory watchpoint id must not be empty.')
      return
    }
    if (!Number.isInteger(id) || id < 0) {
      throw new Error(`Invalid checkpoint number ${id}.`)
    }
  }

  /**
   * Resolve a wait target to every checkpoint in its group. A number may name
   * any member checkpoint or the group primary; a string names the group.
   */
  private resolveWatchpointTarget(
    listed: { groups: MemoryWatchpointGroup[]; watchpoints: MemoryWatchpointInfo[] },
    id: number | string
  ): number[] | undefined {
    if (typeof id === 'string') {
      const group = listed.groups.find((entry) => entry.groupId === id)
      return group ? [...group.ids] : undefined
    }

    const watchpoint = listed.watchpoints.find((entry) => entry.id === id)
    if (watchpoint) {
      const group = listed.groups.find((entry) => entry.groupId === watchpoint.groupId)
      return group ? [...group.ids] : [watchpoint.id]
    }
    const group = listed.groups.find((entry) => entry.ids[0] === id)
    return group ? [...group.ids] : undefined
  }

  /**
   * Report the stopped position and cycle count. The text sidecar is optional:
   * its failure must never hide a real watchpoint hit, so fall back to the
   * registers captured with the stop.
   */
  private async readWatchpointPosition(stop: StopInfo): Promise<{
    pc: number
    registers: ViceRegisterMap
    rasterLine: number | null
    rasterCycle: number | null
    cycles: number | null
  }> {
    const registers = stop.registers
    const normalised = normaliseRegisters(registers)
    try {
      const snapshot = await this.timing()
      return {
        pc: stop.pc ?? normalised.pc,
        registers,
        rasterLine: snapshot.rasterLine,
        rasterCycle: snapshot.rasterCycle,
        cycles: snapshot.cycles
      }
    } catch {
      return {
        pc: stop.pc ?? normalised.pc,
        registers,
        rasterLine: Object.keys(registers).length > 0 ? normalised.lin : null,
        rasterCycle: Object.keys(registers).length > 0 ? normalised.cyc : null,
        cycles: null
      }
    }
  }

  /** Halt deterministically and report the position for a timed-out wait. */
  private async watchpointTimeoutResult(): Promise<MemoryWatchpointWaitResult> {
    let snapshot: TimingSnapshot | undefined
    try {
      snapshot = await this.timing()
    } catch {
      snapshot = undefined
    }
    if (snapshot === undefined) {
      try {
        await this.halt()
      } catch {
        // Best effort: a timeout result is still preferable to a throw.
      }
    }

    let registers: ViceRegisterMap | undefined
    try {
      registers = await this.session.registers()
    } catch {
      registers = undefined
    }
    const normalised = registers ? normaliseRegisters(registers) : undefined

    return {
      action: 'wait',
      hit: false,
      timedOut: true,
      pc: normalised?.pc ?? 0,
      registers: registers ?? {},
      rasterLine: snapshot?.rasterLine ?? (normalised ? normalised.lin : null),
      rasterCycle: snapshot?.rasterCycle ?? (normalised ? normalised.cyc : null),
      cycles: snapshot?.cycles ?? null
    }
  }

  /**
   * Read the stopwatch once, retrying a transient read exactly once. Reads are
   * idempotent while stopped; `stopwatch reset` is mutating and never retried.
   */
  private async readStopwatch(): Promise<number> {
    let firstError: unknown
    for (let attempt = 1; ; attempt += 1) {
      try {
        const reply = await this.textCommand('stopwatch', undefined, {
          discardUnsolicited: true
        })
        return parseStopwatch(reply)
      } catch (error) {
        if (attempt === 1 && this.canRetryStopwatchRead(error)) {
          firstError = error
          continue
        }
        if (attempt > 1 && firstError !== undefined && isCanonicalLivenessError(error)) {
          throw firstError
        }
        throw error
      }
    }
  }

  private canRetryStopwatchRead(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error)
    if (NON_RETRYABLE_STOPWATCH_ERRORS.has(message) || isCanonicalLivenessError(error)) {
      return false
    }
    return livenessError(livenessStateFor(this.session), { textMonitor: true }) === null
  }

  /** Read the stopwatch and registers as one reusable wait position. */
  private async readWaitPosition(): Promise<WaitPosition> {
    const cycles = await this.readStopwatch()
    const registers = normaliseRegisters(await this.session.registers())
    return {
      cycles,
      pc: registers.pc,
      position: {
        cycles,
        frame: this.frames.frame,
        rasterLine: registers.lin,
        rasterCycle: registers.cyc,
        videoStandard: this.profile.videoStandard,
        cyclesPerLine: this.profile.cyclesPerLine,
        linesPerFrame: this.profile.linesPerFrame,
        frameBoundaryLine: this.frames.boundaryLine,
        atFrameBoundary: registers.lin === this.frames.boundaryLine
      }
    }
  }

  /** Read the stopwatch and raw registers as one raster position. */
  private async readRasterPosition(): Promise<RasterPosition> {
    const cycles = await this.readStopwatch()
    const registers = await this.session.registers()
    const normalised = normaliseRegisters(registers)
    return {
      line: normalised.lin,
      cycle: normalised.cyc,
      pc: normalised.pc,
      registers,
      cycles
    }
  }

  /**
   * Step whole instructions until the requested cycle is reached. Exact cycle
   * stops are instruction-granular: the first instruction at or after the
   * cycle wins. Leaving the target line or exhausting `maxSteps` ends the walk
   * with `reached: false`.
   */
  private async stepToRasterCycle(
    start: RasterPosition,
    targetLine: number,
    targetCycle: number | undefined,
    maxSteps: number,
    counted: { steps: number }
  ): Promise<{ position: RasterPosition; reached: boolean }> {
    let position = start
    if (targetCycle === undefined) {
      return { position, reached: position.line === targetLine }
    }

    let reached = position.line === targetLine && position.cycle >= targetCycle
    while (!reached && position.line === targetLine && counted.steps < maxSteps) {
      await this.session.step()
      counted.steps += 1
      position = await this.readRasterPosition()
      reached = position.line === targetLine && position.cycle >= targetCycle
    }
    return { position, reached }
  }

  /** Throw the canonical liveness error for an unmet session requirement. */
  private requireLiveness(needs: { textMonitor?: boolean; stopped?: boolean }): void {
    const error = livenessError(livenessStateFor(this.session), needs)
    if (error) throw new Error(error.message)
  }

  /** Read through the live sidecar; a session started later becomes usable. */
  private async textCommand(
    command: string,
    timeoutMs?: number,
    options?: TextCommandOptions
  ): Promise<string> {
    const error = livenessError(livenessStateFor(this.session), { textMonitor: true })
    if (error) throw new Error(error.message)
    const client = this.session.textClient
    if (!client) throw new Error(TEXT_MONITOR_UNAVAILABLE_MESSAGE)
    return client.command(command, timeoutMs, options)
  }
}
