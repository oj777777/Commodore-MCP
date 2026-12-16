// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import { chmod, copyFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import type { BuildIdentity, BuildResult, MachineId } from '../../shared/types'
import { normaliseRegisters } from '../../shared/registers'
import type { ArtifactStore } from './artifacts'
import { validateBuildIdentityObject } from './buildStore'
import { cropRegion, validateRegion, type Region } from './capture'
import type { ViceRegisterMap, ViceResource } from './client'
import {
  conditionExpression,
  rasterCondition,
  validateWaitCondition,
  type MemoryWatchpointGroup,
  type MemoryWatchpointInfo,
  type MemoryWatchpointOptions,
  type MemoryWatchpointResult,
  type MemoryWatchpointWaitResult,
  type RasterBreakpointOptions,
  type RasterBreakpointResult,
  type WaitCompare,
  type WaitCondition,
  type WaitForConditionOptions,
  type WaitForConditionResult,
  type WaitRegister
} from './conditions'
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
  parseProfileFlat,
  type ProfileFrame,
  type ProfileResult,
  type ProfileRow
} from './profiler'
import {
  TEXT_MONITOR_UNAVAILABLE_MESSAGE,
  VICE_EMULATOR_CHANGE_EVENT,
  type StopInfo,
  type ViceSession
} from './session'
import { renderCharset, type CharsetRenderResult } from './state/charset'
import { decodeC64MemoryMap, type MemoryMapResult } from './state/memoryMap'
import { decodeSidState, type SidState } from './state/sid'
import { renderSprites, type SpriteRenderResult, type SpriteRenderSource } from './state/sprites'
import {
  decodeCollisionState,
  decodeVicState,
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
  WaitForConditionOptions,
  WaitForConditionResult,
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
}

/** One stored frame from a screenshot sequence. */
export interface ScreenshotCapture {
  id: string
  frame: number
  path: string
  cycles: number
  rasterLine: number
}

/** The stored captures, their manifest and the optional inline PNG sample. */
export interface ScreenshotSequenceResult {
  captures: ScreenshotCapture[]
  manifestPath: string
  images: Array<{ data: string; mimeType: string }>
  imagesOmitted: boolean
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

export interface ControlFrameAdvanceObservation {
  framesAdvanced: number
  frameBefore: number
  frameAfter: number
}

/** Optional passive observer used by input replay recording. */
export interface ControlInputObserver {
  onJoystick?: (event: ControlJoystickObservation) => void | Promise<void>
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
const DEFAULT_BOUNDARY_LINE = 250
const RASTER_STOP_TIMEOUT_MS = 10_000
const DEFAULT_RASTER_MAX_STEPS = 256
const MAX_RASTER_MAX_STEPS = 1024
const STOP_TIMEOUT_PATTERN = /VICE did not stop within \d+ ms\./
const DEFAULT_WATCHPOINT_TIMEOUT_MS = 10_000
const MAX_WATCHPOINT_TIMEOUT_MS = 300_000
const DEFAULT_WAIT_TIMEOUT_MS = 10_000
const MAX_WAIT_TIMEOUT_MS = 300_000
const WAIT_TIMEOUT_PATTERN = /timed out|VICE did not stop within/i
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
const SNAPSHOT_TEMP_BASE_LENGTH = 60
const CHARSET_BYTES = 2048
const CHARACTER_ROM_BASE = 0xd000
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

/** True for the two timeout wordings the existing wait primitives produce. */
function isWaitTimeout(error: unknown): error is Error {
  return error instanceof Error && WAIT_TIMEOUT_PATTERN.test(error.message)
}

/**
 * True when an absolute address lies in a C64 character-ROM window: VIC bank
 * base 0 (`$0000-$3fff`) or 2 (`$8000-$bfff`) with `(address & $3000) = $1000`,
 * i.e. `$1000-$1fff` or `$9000-$9fff`.
 */
function inCharacterRomWindow(address: number): boolean {
  const bankBase = address & 0xc000
  return (bankBase === 0x0000 || bankBase === 0x8000) && (address & 0x3000) === 0x1000
}

/** Map a character-ROM window address onto the KERNAL character ROM. */
function characterRomAddress(address: number): number {
  return CHARACTER_ROM_BASE + (address & 0x0fff)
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

const SNAPSHOT_MACHINES: readonly MachineId[] = ['c64', 'c128', 'vic20', 'pet', 'plus4']
const SNAPSHOT_VIDEO_STANDARDS: readonly VideoStandard[] = ['PAL', 'NTSC']
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/

/** The manifest fields the loader needs after validating a schema-1 sidecar. */
interface SnapshotManifest {
  name: string
  file: string
  bytes: number
  sha256: string
  createdAt: string
  machine: MachineId
  videoStandard: VideoStandard
  model?: string
  projectDir?: string
  viceVersion?: string
  labels?: number
  build?: BuildIdentity
  loadingMethod?: 'prg' | 'hot_reload'
  previousBuildId?: string
}

/**
 * Validate a snapshot manifest before any restore work. Hash, size and JSON
 * errors are handled by the caller and are never waived by `force`; this
 * function only rejects an unusable schema.
 */
function parseSnapshotManifest(value: unknown, manifestPath: string): SnapshotManifest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`Snapshot manifest "${manifestPath}" must be a JSON object.`)
  }

  const record = value as Record<string, unknown>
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
  if (typeof record.sha256 !== 'string' || !SHA256_HEX_PATTERN.test(record.sha256)) {
    problems.push('sha256 must be 64 lowercase hexadecimal characters')
  }
  if (typeof record.createdAt !== 'string' || Number.isNaN(Date.parse(record.createdAt))) {
    problems.push('createdAt must be a valid date')
  }
  if (
    typeof record.machine !== 'string' ||
    !SNAPSHOT_MACHINES.includes(record.machine as MachineId)
  ) {
    problems.push(`machine must be one of ${SNAPSHOT_MACHINES.join(', ')}`)
  }
  if (
    typeof record.videoStandard !== 'string' ||
    !SNAPSHOT_VIDEO_STANDARDS.includes(record.videoStandard as VideoStandard)
  ) {
    problems.push('videoStandard must be PAL or NTSC')
  }
  for (const key of ['model', 'projectDir', 'viceVersion'] as const) {
    if (record[key] !== undefined && typeof record[key] !== 'string') {
      problems.push(`${key} must be a string when present`)
    }
  }
  if (
    record.labels !== undefined &&
    (!Number.isInteger(record.labels) || (record.labels as number) < 0)
  ) {
    problems.push('labels must be a non-negative integer when present')
  }
  let build: BuildIdentity | undefined
  if (record.build !== undefined) {
    try {
      build = validateBuildIdentityObject(record.build, 'Snapshot manifest build')
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      problems.push(`build is invalid: ${message.replace(/[.!?]$/, '')}`)
    }
  }
  if (
    record.loadingMethod !== undefined &&
    record.loadingMethod !== 'prg' &&
    record.loadingMethod !== 'hot_reload'
  ) {
    problems.push('loadingMethod must be "prg" or "hot_reload" when present')
  }
  if (
    record.previousBuildId !== undefined &&
    (typeof record.previousBuildId !== 'string' || !SHA256_HEX_PATTERN.test(record.previousBuildId))
  ) {
    problems.push('previousBuildId must be a 64-character lowercase hexadecimal string')
  }

  if (problems.length > 0) {
    throw new Error(
      `Snapshot manifest "${manifestPath}" is not a valid schema 1 manifest: ${problems.join('; ')}.`
    )
  }

  return {
    name: record.name as string,
    file: record.file as string,
    bytes: record.bytes as number,
    sha256: record.sha256 as string,
    createdAt: record.createdAt as string,
    machine: record.machine as MachineId,
    videoStandard: record.videoStandard as VideoStandard,
    ...(record.model !== undefined ? { model: record.model as string } : {}),
    ...(record.projectDir !== undefined ? { projectDir: record.projectDir as string } : {}),
    ...(record.viceVersion !== undefined ? { viceVersion: record.viceVersion as string } : {}),
    ...(record.labels !== undefined ? { labels: record.labels as number } : {}),
    ...(build !== undefined ? { build } : {}),
    ...(record.loadingMethod !== undefined
      ? { loadingMethod: record.loadingMethod as 'prg' | 'hot_reload' }
      : {}),
    ...(record.previousBuildId !== undefined
      ? { previousBuildId: record.previousBuildId as string }
      : {})
  }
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

/** Local comparison for an already-true memory or register condition. */
function compareWaitValue(actual: number, compare: WaitCompare, expected: number): boolean {
  if (compare === 'eq') return actual === expected
  if (compare === 'ne' || compare === 'changed') return actual !== expected
  if (compare === 'lt') return actual < expected
  if (compare === 'lte') return actual <= expected
  if (compare === 'gt') return actual > expected
  return actual >= expected
}

/** The actual stop position plus the PC read from the same register snapshot. */
interface WaitPosition {
  position: TimingSnapshot
  cycles: number
  pc: number
}

/** One condition prepared for either an immediate result or a checkpoint wait. */
interface PreparedWait {
  expression?: string
  alreadyTrue: boolean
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
  if (raw === '' || typeof value !== 'number' || !Number.isInteger(value)) return 'unknown'
  if (value === 0) return '6581'
  if (value === 1 || value === 2) return '8580'
  return 'unknown'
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
  private readonly onEmulatorChange: () => void
  private inputObserver: ControlInputObserver | undefined
  private suppressFrameObserver = 0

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
        if (inCharacterRomWindow(address)) {
          readBank = 'rom'
          readAddress = characterRomAddress(address)
          translated = true
        }
        if (options.compareTo !== undefined && inCharacterRomWindow(options.compareTo)) {
          compareBank = 'rom'
          compareAddress = characterRomAddress(options.compareTo)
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
    const temporaryPath = this.artifacts.path(
      'snapshots',
      `${name.slice(0, SNAPSHOT_TEMP_BASE_LENGTH)}.tmp-${randomUUID()}.vsf`
    )
    const manifestPath = this.artifacts.path('snapshots', `${name}.json`)
    const manifestTemporaryPath = this.artifacts.path(
      'snapshots',
      `.${name.slice(0, SNAPSHOT_TEMP_BASE_LENGTH)}.tmp-${randomUUID()}.json`
    )

    const machine = this.profile.machine
    const videoStandard = this.profile.videoStandard
    const projectDir = this.artifacts.projectDir
    let bytes: number
    let sha256: string
    let createdAt: string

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
      const viceVersion = await this.readViceVersion()

      const runningBuild = this.session.runningBuild
      const loadingMethod = this.session.loadingMethod
      const previousBuildId = this.session.previousBuildId
      const manifest = {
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
        ...(previousBuildId !== undefined ? { previousBuildId } : {})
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
        `.${basename(exportPath)}.tmp-${randomUUID()}`
      )
      const exportManifestTemporaryPath = join(
        dirname(exportManifestPath),
        `.${basename(exportManifestPath)}.tmp-${randomUUID()}`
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
        : {})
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

    let data: Buffer
    try {
      data = await readFile(snapshotPath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error(
          `Snapshot "${snapshotPath}" was not found. Save it with snapshot_save first.`,
          { cause: error }
        )
      }
      throw new Error(`Could not read snapshot "${snapshotPath}": ${errorMessage(error)}`, {
        cause: error
      })
    }

    let manifestText: string
    try {
      manifestText = await readFile(manifestPath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error(`Snapshot manifest "${manifestPath}" was not found.`, { cause: error })
      }
      throw new Error(
        `Could not read snapshot manifest "${manifestPath}": ${errorMessage(error)}`,
        { cause: error }
      )
    }

    let manifestValue: unknown
    try {
      manifestValue = JSON.parse(manifestText)
    } catch (error) {
      throw new Error(`Snapshot manifest "${manifestPath}" contains invalid JSON.`, {
        cause: error
      })
    }
    const manifest = parseSnapshotManifest(manifestValue, manifestPath)

    let size: number
    try {
      size = (await stat(snapshotPath)).size
    } catch (error) {
      throw new Error(`Snapshot "${snapshotPath}" could not be inspected: ${errorMessage(error)}`, {
        cause: error
      })
    }
    if (size !== manifest.bytes) {
      throw new Error(
        `Snapshot size ${size} bytes does not match the manifest byte count ${manifest.bytes}.`
      )
    }

    const digest = createHash('sha256').update(data).digest('hex')
    if (digest !== manifest.sha256) {
      throw new Error(
        `Snapshot SHA-256 ${digest} does not match the manifest hash ${manifest.sha256}.`
      )
    }

    const warnings: string[] = []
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
      manifest.model !== undefined && runningModel !== undefined && manifest.model !== runningModel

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

    const known = this.session.snapshotKnownCheckpoints()
    const knownIds = new Set<number>()
    for (const breakpoint of known.breakpoints) knownIds.add(breakpoint.id)
    for (const watchpoint of known.watchpoints) knownIds.add(watchpoint.id)
    const removed = await this.session.clearKnownCheckpoints()
    if (removed < knownIds.size) {
      warnings.push(
        `Cleared ${removed} of ${knownIds.size} known checkpoints before restoring the snapshot.`
      )
    }

    let pc: number
    try {
      pc = await this.session.undumpSnapshot(snapshotPath)
    } catch (error) {
      // UNDUMP can fail after invalidating checkpoint IDs, so put the known
      // checkpoints back before surfacing the original error.
      await this.session.rearmKnownCheckpoints(known).catch(() => undefined)
      throw error
    }
    // UNDUMP restores VICE's joyport device resources from the snapshot, so
    // cached pre-restore originals no longer describe the live emulator.
    this.clearJoyportDevices()
    if (typeof this.session.setRunningBuildState === 'function') {
      if (manifest.build !== undefined) {
        this.session.setRunningBuildState(
          manifest.build,
          manifest.loadingMethod ?? 'prg',
          manifest.previousBuildId
        )
      } else {
        this.session.setRunningBuildState(undefined)
      }
    }

    let resetEpochFailed = false
    try {
      await this.resetEpoch(250)
    } catch {
      resetEpochFailed = true
    }

    const rearm = await this.session.rearmKnownCheckpoints(known)
    if (rearm.failed > 0) {
      warnings.push(`Re-armed ${rearm.rearmed} checkpoints; ${rearm.failed} failed.`)
    }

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

    // A failed reset only matters when the stopwatch still works; without the
    // text monitor the fallback warning above already explains the zero cycles.
    if (resetEpochFailed && !timingFailed) {
      warnings.push(
        'The stopwatch could not be reset; cycle values are relative to the previous epoch.'
      )
    }

    return {
      pc,
      position,
      rearmed: rearm.rearmed,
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
        ...(manifest.loadingMethod !== undefined ? { loadingMethod: manifest.loadingMethod } : {}),
        ...(manifest.previousBuildId !== undefined
          ? { previousBuildId: manifest.previousBuildId }
          : {})
      }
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
      await this.textCommand('stopwatch reset', { discardUnsolicited: true })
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

    if (action === 'release') {
      const configuredNow = await this.ensureJoyportDevice(port)
      try {
        await this.session.setJoyport(port, JOYSTICK_NEUTRAL_LINES)
      } catch (error) {
        if (configuredNow) await this.restoreJoyportDevice(port).catch(() => undefined)
        throw error
      }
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
        try {
          await this.restoreJoyportDeviceWithRetry(port)
        } catch (error) {
          throw new Error(`Joystick set failed: ${errorMessage(error)}`, { cause: error })
        }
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
    let failure: { error: unknown } | undefined
    let neutralFailure: unknown
    let restoreFailure: unknown
    try {
      this.suppressFrameObserver += 1
      try {
        const advance = await this.frameAdvance({ count: frames, align: false, resume: false })
        position = advance.to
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
        try {
          await this.restoreJoyportDeviceWithRetry(port)
        } catch (error) {
          restoreFailure = error
        }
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
  async screenshotSequence(options: ScreenshotSequenceOptions): Promise<ScreenshotSequenceResult> {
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

      const png = decodeScreenshotPng(await this.session.refreshScreenshot())
      const stored = await this.artifactsValue.write(
        'frames',
        sequenceFileName('frame', 'png'),
        png
      )
      captures.push({
        id: stored.id,
        frame: position.frame,
        path: stored.path,
        cycles: position.cycles,
        rasterLine: position.rasterLine
      })
      pngs.push(png)
    }

    const manifest = {
      version: 1,
      createdAt: new Date().toISOString(),
      count,
      everyFrames,
      boundaryLine: this.boundaryLine,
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
      imagesOmitted: images.length < captures.length
    }

    if (resume === true && wasRunning) await this.session.run()
    return result
  }

  /**
   * Crop a live screenshot to a 320x200 display region and scale it with
   * nearest-neighbour sampling. The request is validated before the screen is
   * read, and machines without a VIC-II display are rejected before any read.
   * The CPU is left as `refreshScreenshot` found it; the MCP tool owns resume.
   */
  async captureRegion(region: Region): Promise<{ png: Buffer; width: number; height: number }> {
    if (!this.profile.supportsVicII) {
      throw new Error(`Region capture is not available on ${this.profile.machine}.`)
    }
    validateRegion(region)

    const screenshot = decodeScreenshotPng(await this.session.refreshScreenshot())
    const png = await cropRegion(screenshot, region)
    return { png, width: region.width * region.scale, height: region.height * region.scale }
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
        checkpoint = await this.session.setCheckpoint({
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
        })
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
        await this.deleteCheckpoint(checkpoint)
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
   * Wait for one structured condition under a single overall deadline. Memory,
   * register and raw expression conditions use one non-temporary full-range
   * execution checkpoint so VICE cannot consume it before its condition is
   * attached; raster and frame conditions reuse the existing primitives. A
   * foreign checkpoint stop is reported without resuming, and every internal
   * checkpoint is deleted in `finally`.
   */
  async waitForCondition(options: WaitForConditionOptions): Promise<WaitForConditionResult> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_WAIT_TIMEOUT_MS) {
      throw new Error(`timeoutMs must be an integer between 1 and ${MAX_WAIT_TIMEOUT_MS}.`)
    }
    const resume = options.resume === true
    const started = Date.now()
    const deadline = started + timeoutMs
    const condition = options.condition
    const prepared = await this.prepareWait(condition)

    if (prepared.alreadyTrue) {
      const actual = await this.readWaitPosition()
      if (resume) await this.session.run()
      return {
        conditionMet: true,
        timedOut: false,
        elapsedMs: Date.now() - started,
        position: actual.position,
        cycles: actual.cycles,
        pc: actual.pc,
        alreadyTrue: true
      }
    }

    if (condition.type === 'raster') {
      let raster: RasterBreakpointResult
      try {
        raster = await this.rasterBreakpoint({
          line: condition.line,
          ...(condition.cycle !== undefined ? { cycle: condition.cycle } : {}),
          timeoutMs: this.remainingWait(deadline, timeoutMs)
        })
      } catch (error) {
        if (!isWaitTimeout(error)) throw error
        return this.waitTimeoutResult(started, resume)
      }
      const actual = await this.readWaitPosition()
      const met = raster.reached && raster.breakpoint === undefined
      if (met && resume) await this.session.run()
      return {
        conditionMet: met,
        timedOut: false,
        elapsedMs: Date.now() - started,
        position: actual.position,
        cycles: actual.cycles,
        pc: actual.pc,
        ...(raster.breakpoint ? { breakpoint: raster.breakpoint } : {})
      }
    }

    if (condition.type === 'frame') {
      const delta = condition.frame - this.frame
      let remaining = delta
      let advanced = 0
      let completed = true
      let last: FrameAdvanceResult | undefined
      try {
        // `frameAdvance` caps one call at 1000 frames, so advance long waits in
        // chunks under the same overall deadline.
        while (remaining > 0) {
          last = await this.frameAdvance({
            count: Math.min(remaining, 1000),
            align: false,
            resume: false,
            timeoutMs: this.remainingWait(deadline, timeoutMs)
          })
          advanced += last.framesAdvanced
          remaining = delta - advanced
          if (!last.completed || last.framesAdvanced === 0) {
            completed = false
            break
          }
        }
      } catch (error) {
        if (!isWaitTimeout(error)) throw error
        return this.waitTimeoutResult(started, resume)
      }

      if (last === undefined) {
        const actual = await this.readWaitPosition()
        if (resume) await this.session.run()
        return {
          conditionMet: true,
          timedOut: false,
          elapsedMs: Date.now() - started,
          position: actual.position,
          cycles: actual.cycles,
          pc: actual.pc,
          alreadyTrue: true
        }
      }

      const actual = await this.readWaitPosition()
      const met = completed && advanced === delta
      if (met && resume) await this.session.run()
      return {
        conditionMet: met,
        timedOut: false,
        elapsedMs: Date.now() - started,
        position: last.to,
        cycles: actual.cycles,
        pc: actual.pc,
        ...(last.breakpoint ? { breakpoint: last.breakpoint } : {})
      }
    }

    let checkpoint: number | undefined
    let stop: FrameStop | undefined
    let failure: unknown
    try {
      checkpoint = await this.session.setCheckpoint({
        start: 0x0000,
        end: 0xffff,
        // OP 4 is an execution checkpoint. Not temporary: VICE 3.9 deletes a
        // temporary checkpoint on its first hit, and this full range includes
        // the current PC, so it would vanish before the condition is attached.
        operation: 0x04,
        stop: true,
        enabled: true,
        temporary: false
      })
      await this.session.setCondition(
        checkpoint,
        prepared.expression ?? conditionExpression(condition)
      )
      stop = await this.resumeAndWait(this.remainingWait(deadline, timeoutMs))
    } catch (error) {
      failure = error
    }

    // Cleanup must never hide the operation that failed. A deletion error only
    // surfaces when nothing else went wrong.
    let cleanupFailure: unknown
    if (checkpoint !== undefined) {
      try {
        await this.deleteCheckpoint(checkpoint)
      } catch (error) {
        cleanupFailure = error
      }
    }

    if (failure !== undefined) {
      if (!isWaitTimeout(failure)) throw failure
      return this.waitTimeoutResult(started, resume)
    }
    if (cleanupFailure !== undefined) throw cleanupFailure

    const actual = await this.readWaitPosition()
    const met = stop?.checkpoint === checkpoint
    if (met && resume) await this.session.run()

    return {
      conditionMet: met,
      timedOut: false,
      elapsedMs: Date.now() - started,
      position: actual.position,
      cycles: actual.cycles,
      pc: actual.pc,
      ...(met && checkpoint !== undefined ? { checkpoint } : {}),
      ...(!met && stop?.checkpoint !== undefined
        ? { breakpoint: { checkpoint: stop.checkpoint, pc: stop.pc } }
        : {})
    }
  }

  /**
   * Read the text monitor's CPU history. `count` is bounded so one query cannot
   * flood the socket; rows VICE formats differently are preserved in `raw`
   * rather than failing the whole trace. Build labels are optional and remain
   * owned by the MCP session, which passes its index in.
   */
  async executionTrace(count: number, symbols?: SymbolIndex): Promise<ExecutionTraceResult> {
    if (!Number.isInteger(count) || count < 1 || count > 100) {
      throw new Error(EXECUTION_TRACE_COUNT_ERROR)
    }

    let output: string
    try {
      output = await this.textCommand(`chis ${count}`, { discardUnsolicited: true })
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

    // Align before enabling the profiler so aggregate samples cover whole
    // frames and a user breakpoint cannot be silently profiled from.
    const aligned = await this.frameAdvance({ count: 0, align: true, resume: false })
    if (!aligned.completed) throw new Error(profileAlignmentMessage(aligned.breakpoint))

    if (perFrame) return this.profilePerFrame(frames, top, resume, symbols)
    return this.profileAggregate(frames, top, resume, symbols)
  }

  /** One profiler window covering `frames` aligned frame steps. */
  private async profileAggregate(
    frames: number,
    top: number,
    resume: boolean,
    symbols?: SymbolIndex
  ): Promise<ProfileResult> {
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
      rows = parseProfileFlat(raw, symbols)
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
        rows = parseProfileFlat(raw, symbols)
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

    const result: ProfileResult = {
      frames: series.length,
      totalCycles,
      profiledCycles,
      routines: [],
      perFrame: series,
      ...(notes.length > 0 ? { coverageNote: notes.join(' ') } : {})
    }

    if (resume && completed) await this.session.run()
    return result
  }

  /** Send a profiler command, translating a monitor error into a capability error. */
  private async profileCommand(command: string, translateError = true): Promise<string> {
    const timeoutMs = command.startsWith('profile flat') ? PROFILE_FLAT_TIMEOUT_MS : undefined
    try {
      return await this.textCommand(command, { discardUnsolicited: true }, timeoutMs)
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

      const group = await this.session.addWatchpointGroup({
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
    return this.session.setCheckpoint({
      start: 0x0000,
      end: 0xffff,
      // OP 4 is an execution checkpoint; the boundary condition selects the
      // raster line. Load/store checkpoints (1/2) never fire on instruction
      // fetches and would let frame stepping hang.
      operation: 0x04,
      stop: true,
      enabled: true,
      temporary: false
    })
  }

  /** Point the checkpoint at the raster line the stepper is waiting for. */
  async setBoundary(checkpoint: number, line: number): Promise<void> {
    await this.session.setCondition(checkpoint, rasterCondition(line))
  }

  /** Resume and wait for the next stop, reporting the checkpoint that hit. */
  async resumeAndWait(timeoutMs: number): Promise<FrameStop> {
    // VICE can emit the stop in the same socket tick as the resume reply, so the
    // listener must be armed before the CPU is resumed.
    const stopped = this.session.waitForStop(timeoutMs, undefined, { requireCheckpoint: true })
    try {
      await this.session.run()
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

  /** Delete an internal checkpoint without touching user breakpoint metadata. */
  async deleteCheckpoint(checkpoint: number): Promise<void> {
    await this.session.removeBreakpoint(checkpoint)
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

  /** Milliseconds left in the one overall wait budget. */
  private remainingWait(deadline: number, timeoutMs: number): number {
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw new Error(`VICE did not stop within ${timeoutMs} ms.`)
    return Math.max(1, remaining)
  }

  /**
   * Validate the condition and decide whether it is already true. A ready
   * condition returns without arming a checkpoint; a changed condition records
   * its initial memory or register value instead.
   */
  private async prepareWait(condition: WaitCondition): Promise<PreparedWait> {
    validateWaitCondition(condition)

    if (condition.type === 'memory' || condition.type === 'register') {
      if (condition.compare === 'changed') {
        const initial = await this.readConditionValue(condition)
        return { expression: conditionExpression(condition, initial), alreadyTrue: false }
      }
      const expected = condition.value as number
      const actual = await this.readConditionValue(condition)
      return {
        expression: conditionExpression(condition),
        alreadyTrue: compareWaitValue(actual, condition.compare, expected)
      }
    }

    if (condition.type === 'raster') {
      const { linesPerFrame, cyclesPerLine } = this.profile
      if (linesPerFrame === null || cyclesPerLine === null) {
        throw new Error(
          `Raster breakpoints are not supported on ${this.profile.machine}; ` +
            'VIC-II raster geometry is unavailable.'
        )
      }
      if (condition.line >= linesPerFrame) {
        throw new Error(`Raster line must be an integer between 0 and ${linesPerFrame - 1}.`)
      }
      if (condition.cycle !== undefined && condition.cycle >= cyclesPerLine) {
        throw new Error(`Raster cycle must be an integer between 0 and ${cyclesPerLine - 1}.`)
      }
      const snapshot = await this.timing()
      return {
        alreadyTrue:
          snapshot.rasterLine === condition.line &&
          (condition.cycle === undefined || snapshot.rasterCycle >= condition.cycle)
      }
    }

    if (condition.type === 'frame') {
      return { alreadyTrue: this.frame >= condition.frame }
    }

    return { expression: conditionExpression(condition), alreadyTrue: false }
  }

  /** Read the current memory word or register value for a local comparison. */
  private async readConditionValue(condition: WaitCondition): Promise<number> {
    if (condition.type === 'memory') {
      const bytes = await this.session.readMemory(
        condition.address,
        condition.address + condition.size - 1
      )
      const low = bytes[0] ?? 0
      const high = bytes[1] ?? 0
      return condition.size === 1 ? low : low + high * 256
    }
    if (condition.type !== 'register') {
      throw new Error('Only memory and register conditions have a local value.')
    }
    const registers = normaliseRegisters(await this.session.registers())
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

  /** Read the stopwatch and registers as one reusable wait position. */
  private async readWaitPosition(): Promise<WaitPosition> {
    const cycles = parseStopwatch(await this.textCommand('stopwatch', { discardUnsolicited: true }))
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

  /**
   * Halt deterministically, capture the actual position and optionally resume.
   * A failed position read is best-effort and still yields a timeout result.
   */
  private async waitTimeoutResult(
    started: number,
    resume: boolean
  ): Promise<WaitForConditionResult> {
    let actual: WaitPosition | undefined
    try {
      actual = await this.readWaitPosition()
    } catch {
      actual = undefined
    }
    if (actual === undefined) {
      try {
        await this.halt()
      } catch {
        // Best effort: a timeout result is still preferable to a throw.
      }
    }
    if (resume) await this.session.run()

    return {
      conditionMet: false,
      timedOut: true,
      elapsedMs: Date.now() - started,
      position: actual?.position ?? {
        cycles: 0,
        frame: this.frames.frame,
        rasterLine: 0,
        rasterCycle: 0,
        videoStandard: this.profile.videoStandard,
        cyclesPerLine: this.profile.cyclesPerLine,
        linesPerFrame: this.profile.linesPerFrame,
        frameBoundaryLine: this.frames.boundaryLine,
        atFrameBoundary: false
      },
      cycles: actual?.cycles ?? 0,
      pc: actual?.pc ?? 0
    }
  }

  /** Read the stopwatch and raw registers as one raster position. */
  private async readRasterPosition(): Promise<RasterPosition> {
    const cycles = parseStopwatch(await this.textCommand('stopwatch', { discardUnsolicited: true }))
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

  /** Read through the live sidecar; a session started later becomes usable. */
  private async textCommand(
    command: string,
    options?: TextCommandOptions,
    timeoutMs?: number
  ): Promise<string> {
    const client = this.session.textClient
    if (!client) throw new Error(TEXT_MONITOR_UNAVAILABLE_MESSAGE)
    return client.command(command, timeoutMs, options)
  }
}
