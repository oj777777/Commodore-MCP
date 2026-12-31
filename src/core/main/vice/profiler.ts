// SPDX-License-Identifier: GPL-3.0-or-later
import type { ArtifactStore } from './artifacts'
import type { BuildIdentity, BuildResult, MachineId } from '../../shared/types'
import { readBuildManifest, verifyBuildArtifact } from './buildStore'
import {
  CLEANUP_GRACE_MS,
  RunAbortedError,
  abortCause,
  createWallDeadline,
  isRunAbortedError,
  raceAbort,
  runBoundedCleanup,
  throwIfAborted,
  type WallDeadline
} from './cancellation'
import {
  attributeChisSamples,
  drainChisRows,
  type ChisAttributionResult,
  type ChisRange,
  type ChisSample
} from './chisSampler'
import { FrameAdvanceCleanupError } from './frames'
import { prepareSnapshot, restorePreparedSnapshotDetailed, type PreparedSnapshot } from './snapshot'
import { TEXT_MONITOR_UNAVAILABLE_MESSAGE } from './sessionErrors'
import { SymbolIndex } from './symbols'
import type { TextMonitorClient } from './textMonitor'
import { entryAddressForBuild } from '../build/entryPoint'

/** The verified build PRG payload range used for symbol attribution. */
export interface ProfilePayloadRange {
  loadAddress: number
  payloadLength: number
}

/** One raw VICE function-context row retained for honest attribution. */
export interface ProfileContextRow {
  rawAddress: number
  rawSymbol: string | null
  mappedBy: 'address-range' | 'unresolved'
  withinPayload: boolean
}

/** Attribution metadata shared by profile results and metrics consumers. */
export interface ProfileAttribution {
  attribution: 'vice-function-context'
  contextRows: ProfileContextRow[]
  warnings: string[]
}

/** Options for range-limited profile parsing and attribution. */
export interface ProfileParseOptions {
  symbols?: SymbolIndex
  payload?: ProfilePayloadRange | null
}

/** Rows plus attribution metadata parsed from one `profile flat` table. */
export interface ParsedProfileAttribution extends ProfileAttribution {
  rows: ProfileRow[]
}

export const PROFILE_ATTRIBUTION_EXPLANATION =
  "Profile attribution is 'vice-function-context': VICE 3.9 profile flat rows are function call contexts (JS/IRQ/RESET destination), not instruction PCs."

/** One routine row from `profile flat`. */
export interface ProfileRow {
  address: number
  totalCycles: number
  totalPercent: number
  selfCycles: number
  selfPercent: number
  symbol?: string
  offset?: number
}

/** The profiler sample for one frame in per-frame mode. */
export interface ProfileFrame {
  frame: number
  /** Emulated stopwatch cycles for the frame. */
  totalCycles: number
  /** Additive self-cycle time across the parsed rows for the frame. */
  profiledCycles: number
  routines: ProfileRow[]
}

/**
 * The result returned by `cpuProfile`.
 *
 * Profiler overhead affects host speed but never the emulated cycle accounting:
 * `totalCycles` and `profiledCycles` both describe emulated time.
 */
export interface ProfileResult extends ProfileAttribution {
  frames: number
  /**
   * Emulated stopwatch delta across the profiled window, measured by the frame
   * advance. It is independent of host-side profiler overhead.
   */
  totalCycles: number
  /**
   * Additive self-cycle time: the sum of each row's exclusive (`Self`) cycles
   * across every parsed row. Nested calls and interrupt handlers are counted
   * once, in the routine that actually executed the cycles.
   */
  profiledCycles: number
  routines: ProfileRow[]
  perFrame?: ProfileFrame[]
  /** Explains a partial sample or a mismatch between profiled and emulated time. */
  coverageNote?: string
}

/*
 * A cycle count is either plain digits or correctly grouped thousands:
 * `1`, `1234567`, `1,234,567`. Malformed groups such as `1,,2` or `12,34`
 * are rejected instead of being silently repaired.
 */
const CYCLE_COUNT = '(?:[0-9]+|[0-9]{1,3}(?:,[0-9]{3})+)'
const VALID_CYCLE_COUNT = /^(?:[0-9]+|[0-9]{1,3}(?:,[0-9]{3})+)$/

/*
 * Real `profile flat` rows are padded columns with optional thousands
 * separators:
 *
 *         Total      %          Self      %
 *   ------------- ------ ------------- ------
 *       1,245,975  48.0%     1,245,975  48.0% ffcf
 *       1,197,398  46.2%     1,197,384  46.2% fd50
 *
 * Header, separator and `ROOT`/`-nan%` rows do not match this shape and are
 * skipped instead of failing the whole profile.
 */
const PROFILE_ROW = new RegExp(
  `^\\s*(${CYCLE_COUNT})\\s+([0-9]+(?:\\.[0-9]+)?)%\\s+(${CYCLE_COUNT})` +
    `\\s+([0-9]+(?:\\.[0-9]+)?)%\\s+\\$?([0-9a-f]{4})\\s*$`,
  'i'
)

function toCycleCount(value: string | undefined): number | undefined {
  if (value === undefined || !VALID_CYCLE_COUNT.test(value)) return undefined
  const cycles = Number.parseInt(value.replaceAll(',', ''), 10)
  if (!Number.isSafeInteger(cycles) || cycles < 0) return undefined
  return cycles
}

function toPercent(value: string | undefined): number | undefined {
  if (value === undefined) return undefined
  const percent = Number.parseFloat(value)
  if (!Number.isFinite(percent) || percent < 0) return undefined
  return percent
}

function toBaseRow(match: RegExpExecArray): ProfileRow | undefined {
  const totalCycles = toCycleCount(match[1])
  const totalPercent = toPercent(match[2])
  const selfCycles = toCycleCount(match[3])
  const selfPercent = toPercent(match[4])
  const address = Number.parseInt(match[5] ?? '', 16)

  if (
    totalCycles === undefined ||
    totalPercent === undefined ||
    selfCycles === undefined ||
    selfPercent === undefined ||
    !Number.isInteger(address) ||
    address < 0 ||
    address > 0xffff
  ) {
    return undefined
  }

  return {
    address,
    totalCycles,
    totalPercent,
    selfCycles,
    selfPercent
  }
}

function parseRawRows(raw: string): ProfileRow[] {
  const rows: ProfileRow[] = []

  for (const line of raw.split(/\r?\n/)) {
    if (line.trim().length === 0) continue
    const match = PROFILE_ROW.exec(line)
    const row = match ? toBaseRow(match) : undefined
    if (row) rows.push(row)
  }

  return rows
}

function formatProfileAddress(address: number): string {
  return `$${address.toString(16).padStart(4, '0')}`
}

function normalizePayload(
  payload: ProfilePayloadRange | null | undefined
): { start: number; end: number } | null {
  if (payload === undefined || payload === null) return null
  if (
    !Number.isInteger(payload.loadAddress) ||
    payload.loadAddress < 0 ||
    payload.loadAddress > 0xffff ||
    !Number.isInteger(payload.payloadLength) ||
    payload.payloadLength <= 0
  ) {
    return null
  }
  const end = Math.min(0xffff, payload.loadAddress + payload.payloadLength - 1)
  if (end < payload.loadAddress) return null
  return { start: payload.loadAddress, end }
}

/**
 * Parse `profile flat` output into routine rows. Unsupported rows (headers,
 * separators, `ROOT` summaries and malformed numbers) are skipped so one odd
 * line cannot discard an otherwise usable profile.
 */
export function parseProfileFlat(raw: string, symbols?: SymbolIndex): ProfileRow[] {
  const rows = parseRawRows(raw)
  if (symbols === undefined) return rows

  for (const row of rows) {
    const symbol = symbols.nearest(row.address)
    if (symbol) {
      // A label at the exact address still has an offset of zero; both fields
      // stay together whenever a label qualifies.
      row.symbol = symbol.name
      row.offset = symbol.offset ?? 0
    }
  }

  return rows
}

/**
 * Parse `profile flat` output and range-limit symbol attribution to the
 * verified build PRG payload. VICE 3.9 reports function call contexts rather
 * than instruction PCs, so out-of-range contexts are retained as unresolved
 * metadata with explicit warnings and never mapped to program symbols.
 */
export function parseProfileWithAttribution(
  raw: string,
  options: ProfileParseOptions = {}
): ParsedProfileAttribution {
  const bounds = normalizePayload(options.payload)
  const rows = parseRawRows(raw)
  const contextRows: ProfileContextRow[] = []
  const outOfRange: number[] = []

  for (const row of rows) {
    const withinPayload =
      bounds !== null && row.address >= bounds.start && row.address <= bounds.end
    let mappedSymbol: string | undefined
    let mappedOffset: number | undefined

    if (withinPayload && options.symbols !== undefined && bounds !== null) {
      const candidate = options.symbols.nearest(row.address)
      if (candidate && candidate.address >= bounds.start && candidate.address <= bounds.end) {
        mappedSymbol = candidate.name
        mappedOffset = candidate.offset ?? 0
      }
    }

    if (mappedSymbol !== undefined) {
      row.symbol = mappedSymbol
      row.offset = mappedOffset ?? 0
      contextRows.push({
        rawAddress: row.address,
        rawSymbol: mappedSymbol,
        mappedBy: 'address-range',
        withinPayload: true
      })
    } else {
      if (!withinPayload) outOfRange.push(row.address)
      contextRows.push({
        rawAddress: row.address,
        rawSymbol: null,
        mappedBy: 'unresolved',
        withinPayload
      })
    }
  }

  const warnings: string[] = [PROFILE_ATTRIBUTION_EXPLANATION]
  if (bounds === null) {
    warnings.push(
      'No verified build PRG payload was available; profile contexts were not mapped to program symbols.'
    )
  }
  const uniqueOutOfRange = [...new Set(outOfRange)]
  if (uniqueOutOfRange.length > 0 && bounds !== null) {
    warnings.push(
      `Out-of-range profile contexts outside the verified PRG payload ` +
        `${formatProfileAddress(bounds.start)}-${formatProfileAddress(bounds.end)} ` +
        `were not mapped to program symbols: ` +
        `${uniqueOutOfRange.map(formatProfileAddress).join(', ')}.`
    )
  }

  return {
    attribution: 'vice-function-context',
    contextRows,
    warnings,
    rows
  }
}

/** Merge attribution metadata from multiple profile windows, deduplicating rows and warnings. */
export function mergeProfileAttributions(
  parts: readonly ProfileAttribution[],
  fallbackOptions: ProfileParseOptions = {}
): ProfileAttribution {
  if (parts.length === 0) {
    const empty = parseProfileWithAttribution('', fallbackOptions)
    return {
      attribution: empty.attribution,
      contextRows: [],
      warnings: empty.warnings
    }
  }

  const contexts = new Map<number, ProfileContextRow>()
  const warnings: string[] = []
  const seenWarnings = new Set<string>()
  for (const part of parts) {
    for (const row of part.contextRows) {
      if (!contexts.has(row.rawAddress)) contexts.set(row.rawAddress, row)
    }
    for (const warning of part.warnings) {
      if (seenWarnings.has(warning)) continue
      seenWarnings.add(warning)
      warnings.push(warning)
    }
  }
  if (warnings.length === 0) warnings.push(PROFILE_ATTRIBUTION_EXPLANATION)

  return {
    attribution: 'vice-function-context',
    contextRows: [...contexts.values()],
    warnings
  }
}

export type CpuProfileMethod = 'auto' | 'chis' | 'vice'
export type CpuProfileMethodUsed = 'chis' | 'vice'
export type CpuProfileAttributionMethod = 'instruction-sampling' | 'vice-function-context'
export type CpuProfileStatus = 'completed' | 'failed' | 'timeout' | 'cancelled'
export type CpuProfileTarget = 'primary' | 'isolated'

export interface CpuProfileIrqRangeInput {
  label: string
  start: number
  end: number
}

export interface CpuProfileRequest {
  frames?: number
  perFrame?: boolean
  top?: number
  resume?: boolean
  warmupFrames?: number
  target?: CpuProfileTarget
  source?: 'last_build' | 'build_id'
  buildId?: string
  snapshot?: string
  method?: CpuProfileMethod
  irqRanges?: readonly CpuProfileIrqRangeInput[]
  irqSymbols?: readonly string[]
  timeoutMs?: number
}

export interface NormalizedCpuProfileRequest {
  frames: number
  perFrame: boolean
  top: number
  resume: boolean
  warmupFrames: number
  target: CpuProfileTarget
  source?: 'last_build' | 'build_id'
  buildId?: string
  snapshot?: string
  method: CpuProfileMethod
  irqRanges?: readonly CpuProfileIrqRangeInput[]
  irqSymbols?: readonly string[]
  timeoutMs: number
}

export interface CpuProfileCoverage {
  samples: number
  attributedCycles: number
  unattributedGapCycles: number
  coveragePercent: number | null
  instructionStartCoverage: 'instruction-starts'
}

export interface CpuProfileRoutine {
  symbol: string | null
  address: number
  addressHex: string
  endAddress: number
  endAddressHex: string
  samples: number
  selfCycles: number | null
  selfPercent: number | null
  inclusiveCycles: number | null
  inclusivePercent: number | null
  irq: 'main' | 'irq' | 'unattributed'
}

export interface CpuProfileIrqRangeStat {
  label: string
  start: number
  end: number
  samples: number
  selfCycles: number | null
  selfPercent: number | null
}

export interface CpuProfileIrqAttribution {
  method: 'pc-range'
  ranges: CpuProfileIrqRangeStat[]
  irqSelfCycles: number | null
  irqSelfPercent: number | null
  irqSamples: number
}

export interface CpuProfileViceContextRow {
  contextAddress: number
  contextSymbol: string | null
  selfPercent: number
  totalPercent: number
  mappedBy: 'address-range' | 'unresolved'
}

export interface CpuProfilePerFrame {
  frame: number
  totalCycles: number
  profiledCycles: number
  routines: CpuProfileRoutine[]
  coverage: CpuProfileCoverage
  methodUsed: CpuProfileMethodUsed
  warnings: string[]
}

export interface CpuProfileError {
  code: 'timeout' | 'cancelled' | 'runtime'
  message: string
}

export interface CpuProfileResult {
  status: CpuProfileStatus
  ok: boolean
  build: BuildIdentity
  serverVersion: string
  machine: MachineId
  videoStandard: 'PAL' | 'NTSC'
  target: CpuProfileTarget
  frames: number
  totalCycles: number
  profiledCycles: number
  framesRequested: number
  warmupFrames: number
  methodRequested: CpuProfileMethod
  methodUsed: CpuProfileMethodUsed
  attributionMethod: CpuProfileAttributionMethod
  sampleCount: number
  coverage: CpuProfileCoverage
  routines: CpuProfileRoutine[]
  irqAttribution?: CpuProfileIrqAttribution
  viceContext?: CpuProfileViceContextRow[]
  perFrame?: CpuProfilePerFrame[]
  coverageNote?: string
  warnings: string[]
  timedOut: boolean
  error: CpuProfileError | null
}

export interface CpuProfileSession {
  state?: string
  live?: boolean
  textAvailable?: boolean
  runningBuild?: BuildIdentity
  lastOptions?: { model?: string; sidModel?: '6581' | '8580' | '8580-digiboost' }
  checkpoint?: number
  start?(options: Record<string, unknown>): Promise<void>
  stop?(): Promise<void>
  run(): Promise<void>
  textCommand?(
    command: string,
    timeoutMs?: number,
    options?: { discardUnsolicited?: boolean }
  ): Promise<string>
}

export interface CpuProfileTimingPosition {
  cycles: number
  frame: number
  rasterLine: number
  rasterCycle: number
  videoStandard: 'PAL' | 'NTSC'
  cyclesPerLine: number | null
  linesPerFrame: number | null
  frameBoundaryLine: number
  atFrameBoundary: boolean
}

export interface CpuProfileFrameAdvance {
  completed: boolean
  from: CpuProfileTimingPosition
  to: CpuProfileTimingPosition
  framesAdvanced: number
  cyclesDelta: number
  breakpoint?: { checkpoint: number; pc: number }
}

export interface CpuProfileControl {
  videoStandard?: 'PAL' | 'NTSC'
  machine?: MachineId
  frameAdvance(options: {
    count: number
    align: boolean
    resume: boolean
    timeoutMs?: number
    signal?: AbortSignal
  }): Promise<CpuProfileFrameAdvance>
  timing?(): Promise<CpuProfileTimingPosition>
  runToEntry?(timeoutMs?: number): Promise<{ pc: number; registers: unknown }>
  resetEpoch?(boundaryLine?: number): Promise<void>
  resetAfterSnapshotRestore?(): Promise<{ resetEpochFailed: boolean }>
}

export interface CpuProfileDeps {
  signal: AbortSignal
  serverVersion: string
  primarySession: CpuProfileSession
  primaryControl: CpuProfileControl
  primarySymbols?: SymbolIndex
  primaryBuild?: BuildIdentity
  primaryLabels?: Readonly<Record<string, number>>
  primaryLastBuild?: BuildResult
  artifacts?: ArtifactStore
  machine: MachineId
  videoStandard: 'PAL' | 'NTSC'
  headless?: boolean
  model?: string
  allowSnapshot: boolean
  cleanupGraceMs?: number
  createSession: () => CpuProfileSession
  createControl: (
    session: CpuProfileSession,
    artifacts: ArtifactStore,
    machine: MachineId,
    videoStandard: 'PAL' | 'NTSC'
  ) => CpuProfileControl
  now?: () => number
}

export interface ViceProfileAttribution {
  routines: CpuProfileRoutine[]
  viceContext: CpuProfileViceContextRow[]
  profiledCycles: number
  sampleCount: number
  warnings: string[]
  irqRanges: CpuProfileIrqRangeStat[]
  irqSamples: number
}

const CPU_PROFILE_MAX_FRAMES = 1000
const CPU_PROFILE_MAX_PER_FRAME = 32
const CPU_PROFILE_MAX_TOP = 500
const CPU_PROFILE_MAX_WARMUP = 120
const CPU_PROFILE_MIN_TIMEOUT = 1000
const CPU_PROFILE_MAX_TIMEOUT = 300_000
const CPU_PROFILE_MAX_IRQ = 8
const CPU_PROFILE_MAX_LABEL = 48
const CPU_PROFILE_PROFILE_LIMIT = 500
const MAX_CHIS_COLLECT_ROWS = 4096
const CPU_PROFILE_FLAT_TIMEOUT_MS = 30_000
const CPU_PROFILE_TEXT_ERROR = /^\s*ERROR --/i
const CPU_PROFILE_UNSUPPORTED_MESSAGE =
  'This VICE build does not expose the text-monitor profiler needed for cpu_profile.'
const CPU_PROFILE_CHIS_CAPABILITY_MESSAGE =
  'The VICE text-monitor CPU history (chis) is unavailable or failed validation; use method "vice" or "auto".'

class CpuProfileCapabilityError extends Error {
  constructor(error: Error) {
    super(error.message, { cause: error })
    this.name = 'CpuProfileCapabilityError'
  }
}

class CpuProfileChisFailureError extends Error {
  readonly causeError: unknown

  constructor(message: string, cause?: unknown) {
    super(message, { cause })
    this.name = 'CpuProfileChisFailureError'
    this.causeError = cause
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function sentence(message: string): string {
  const trimmed = message.trim().replace(/\s+/g, ' ')
  if (trimmed === '') return 'The CPU profile operation failed.'
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`
}

function isFrameAdvanceCleanupFailure(error: unknown): boolean {
  if (error instanceof FrameAdvanceCleanupError) return true
  if (typeof error === 'object' && error !== null) {
    const candidate = error as { code?: unknown; name?: unknown }
    if (
      candidate.code === 'frame-advance-cleanup' ||
      candidate.name === 'FrameAdvanceCleanupError'
    ) {
      return true
    }
  }
  return /cleanup failed/i.test(errorMessage(error))
}

function roundCoverage(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000
}

function payloadBounds(build: BuildIdentity): { start: number; end: number } {
  if (
    !Number.isInteger(build.loadAddress) ||
    build.loadAddress < 0 ||
    build.loadAddress > 0xffff ||
    !Number.isInteger(build.payloadLength) ||
    build.payloadLength <= 0
  ) {
    throw new Error('CPU profiling requires a verified build with a valid PRG payload range.')
  }
  const end = Math.min(0xffff, build.loadAddress + build.payloadLength - 1)
  if (end < build.loadAddress) {
    throw new Error('CPU profiling requires a verified build with a valid PRG payload range.')
  }
  return { start: build.loadAddress, end }
}

function validateRangeInput(range: unknown, label: string): CpuProfileIrqRangeInput {
  if (typeof range !== 'object' || range === null) {
    throw new Error(`${label} must be an object with start, end and label.`)
  }
  const value = range as Record<string, unknown>
  const { start, end, label: name } = value
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    (start as number) < 0 ||
    (start as number) > 0xffff ||
    (end as number) < 0 ||
    (end as number) > 0xffff ||
    (start as number) > (end as number)
  ) {
    throw new Error(`${label} requires integer start/end addresses 0..65535 with start <= end.`)
  }
  if (typeof name !== 'string' || name.length < 1 || name.length > CPU_PROFILE_MAX_LABEL) {
    throw new Error(`${label} requires a label of 1..${CPU_PROFILE_MAX_LABEL} characters.`)
  }
  return { label: name, start: start as number, end: end as number }
}

/**
 * Validate and fill defaults for a cpu_profile request before any VICE spawn.
 * Cross-field errors are actionable and deterministic.
 */
export function validateCpuProfileRequest(input: CpuProfileRequest): NormalizedCpuProfileRequest {
  const frames = input.frames ?? 1
  if (!Number.isInteger(frames) || frames < 1 || frames > CPU_PROFILE_MAX_FRAMES) {
    throw new Error('CPU profile frame count must be an integer between 1 and 1000.')
  }
  const perFrame = input.perFrame ?? false
  if (typeof perFrame !== 'boolean') throw new Error('CPU profile perFrame must be a boolean.')
  if (perFrame && frames > CPU_PROFILE_MAX_PER_FRAME) {
    throw new Error(
      'Per-frame profiling supports at most 32 frames; use aggregate mode or fewer frames.'
    )
  }
  const top = input.top ?? 50
  if (!Number.isInteger(top) || top < 1 || top > CPU_PROFILE_MAX_TOP) {
    throw new Error('CPU profile top count must be an integer between 1 and 500.')
  }
  const resume = input.resume ?? false
  if (typeof resume !== 'boolean') throw new Error('CPU profile resume must be a boolean.')
  const warmupFrames = input.warmupFrames ?? 0
  if (
    !Number.isInteger(warmupFrames) ||
    warmupFrames < 0 ||
    warmupFrames > CPU_PROFILE_MAX_WARMUP
  ) {
    throw new Error('CPU profile warmupFrames must be an integer between 0 and 120.')
  }
  const target = input.target ?? 'primary'
  if (target !== 'primary' && target !== 'isolated') {
    throw new Error('CPU profile target must be "primary" or "isolated".')
  }
  if (target === 'isolated' && resume) {
    throw new Error(
      'CPU profile resume is only supported for target "primary"; omit resume or use target "primary".'
    )
  }
  if (
    target === 'primary' &&
    (input.source !== undefined || input.buildId !== undefined || input.snapshot !== undefined)
  ) {
    throw new Error('CPU profile target "primary" cannot use source, buildId or snapshot.')
  }
  if (input.source !== undefined && input.source !== 'last_build' && input.source !== 'build_id') {
    throw new Error('CPU profile source must be "last_build" or "build_id".')
  }
  if (input.source === 'build_id') {
    if (typeof input.buildId !== 'string' || input.buildId.trim() === '') {
      throw new Error('CPU profile source "build_id" requires buildId.')
    }
  } else if (input.buildId !== undefined) {
    throw new Error('CPU profile buildId requires source "build_id".')
  }
  if (input.buildId !== undefined && (typeof input.buildId !== 'string' || !input.buildId.trim())) {
    throw new Error('CPU profile buildId must be a non-empty string.')
  }
  if (
    input.buildId !== undefined &&
    (typeof input.buildId !== 'string' || input.buildId.length === 0)
  ) {
    throw new Error('CPU profile buildId must be a non-empty string.')
  }
  if (input.snapshot !== undefined) {
    if (typeof input.snapshot !== 'string' || input.snapshot.length === 0) {
      throw new Error('CPU profile snapshot must be a non-empty string.')
    }
    if (input.snapshot.includes('\0')) {
      throw new Error('CPU profile snapshot must not contain NUL bytes.')
    }
    if (input.snapshot.length > 4096) {
      throw new Error('CPU profile snapshot must be 4096 characters or fewer.')
    }
    if (input.source !== undefined || input.buildId !== undefined) {
      throw new Error('CPU profile snapshot cannot be combined with source or buildId.')
    }
  }
  const method = input.method ?? 'auto'
  if (method !== 'auto' && method !== 'chis' && method !== 'vice') {
    throw new Error('CPU profile method must be "auto", "chis" or "vice".')
  }
  if (input.irqRanges !== undefined && input.irqSymbols !== undefined) {
    throw new Error('CPU profile request must use either irqRanges or irqSymbols, not both.')
  }
  let irqRanges: CpuProfileIrqRangeInput[] | undefined
  if (input.irqRanges !== undefined) {
    if (
      !Array.isArray(input.irqRanges) ||
      input.irqRanges.length < 1 ||
      input.irqRanges.length > CPU_PROFILE_MAX_IRQ
    ) {
      throw new Error('CPU profile irqRanges must contain 1 to 8 ranges.')
    }
    irqRanges = input.irqRanges.map((range, index) =>
      validateRangeInput(range, `CPU profile irqRanges[${index}]`)
    )
  }
  let irqSymbols: string[] | undefined
  if (input.irqSymbols !== undefined) {
    if (
      !Array.isArray(input.irqSymbols) ||
      input.irqSymbols.length < 1 ||
      input.irqSymbols.length > CPU_PROFILE_MAX_IRQ
    ) {
      throw new Error('CPU profile irqSymbols must contain 1 to 8 symbol names.')
    }
    irqSymbols = input.irqSymbols.map((symbol, index) => {
      if (typeof symbol !== 'string' || symbol.trim() === '') {
        throw new Error(`CPU profile irqSymbols[${index}] must be a non-empty symbol name.`)
      }
      return symbol
    })
  }
  const timeoutMs = input.timeoutMs ?? 120_000
  if (
    !Number.isInteger(timeoutMs) ||
    timeoutMs < CPU_PROFILE_MIN_TIMEOUT ||
    timeoutMs > CPU_PROFILE_MAX_TIMEOUT
  ) {
    throw new Error('CPU profile timeoutMs must be an integer between 1000 and 300000.')
  }
  return {
    frames,
    perFrame,
    top,
    resume,
    warmupFrames,
    target,
    ...(input.source !== undefined ? { source: input.source } : {}),
    ...(input.buildId !== undefined ? { buildId: input.buildId } : {}),
    ...(input.snapshot !== undefined ? { snapshot: input.snapshot } : {}),
    method,
    ...(irqRanges !== undefined ? { irqRanges } : {}),
    ...(irqSymbols !== undefined ? { irqSymbols } : {}),
    timeoutMs
  }
}

export interface ProfileIrqResolutionOptions {
  irqRanges?: readonly ChisRange[]
  irqSymbols?: readonly string[]
  labels?: Readonly<Record<string, number>>
  symbols?: SymbolIndex
  payloadStart?: number
  payloadEnd: number
}

function symbolEntriesForResolution(
  options: ProfileIrqResolutionOptions
): Array<{ name: string; address: number }> {
  if (options.labels !== undefined && Object.keys(options.labels).length > 0) {
    return Object.entries(options.labels).map(([name, address]) => ({ name, address }))
  }
  if (options.symbols !== undefined && options.symbols.size > 0) {
    return options.symbols.all().map((entry) => ({ name: entry.name, address: entry.address }))
  }
  return []
}

/** Resolve explicit IRQ ranges or verified build labels into sorted inclusive ranges. */
export function resolveProfileIrqRanges(options: ProfileIrqResolutionOptions): ChisRange[] {
  if (options.irqRanges !== undefined && options.irqSymbols !== undefined) {
    throw new Error('CPU profile request must use either irqRanges or irqSymbols, not both.')
  }
  if (options.irqRanges !== undefined) {
    if (
      !Array.isArray(options.irqRanges) ||
      options.irqRanges.length < 1 ||
      options.irqRanges.length > CPU_PROFILE_MAX_IRQ
    ) {
      throw new Error('CPU profile irqRanges must contain 1 to 8 ranges.')
    }
    return options.irqRanges
      .map((range, index) => validateRangeInput(range, `CPU profile irqRanges[${index}]`))
      .sort((left, right) => left.start - right.start || left.label.localeCompare(right.label))
  }
  if (options.irqSymbols === undefined) return []
  if (
    !Array.isArray(options.irqSymbols) ||
    options.irqSymbols.length < 1 ||
    options.irqSymbols.length > CPU_PROFILE_MAX_IRQ
  ) {
    throw new Error('CPU profile irqSymbols must contain 1 to 8 symbol names.')
  }
  const entries = symbolEntriesForResolution(options)
  if (entries.length === 0) {
    throw new Error(
      'CPU profile irqSymbols requires verified build labels; build the project first.'
    )
  }
  const resolved = options.irqSymbols.map((symbol, index) => {
    if (typeof symbol !== 'string' || symbol.trim() === '') {
      throw new Error(`CPU profile irqSymbols[${index}] must be a non-empty symbol name.`)
    }
    const exact = entries.filter((entry) => entry.name === symbol)
    const folded = entries.filter((entry) => entry.name.toLowerCase() === symbol.toLowerCase())
    const matches = exact.length > 0 ? exact : folded
    if (matches.length === 0) {
      throw new Error(`IRQ symbol "${symbol}" was not found in the verified build labels.`)
    }
    if (matches.length > 1) {
      throw new Error(
        `IRQ symbol "${symbol}" is ambiguous in the verified build labels (${matches
          .map((entry) => entry.name)
          .sort()
          .join(', ')}).`
      )
    }
    const match = matches[0]!
    if (
      match.address > options.payloadEnd ||
      (options.payloadStart !== undefined && match.address < options.payloadStart)
    ) {
      const range =
        options.payloadStart !== undefined
          ? `$${options.payloadStart.toString(16).padStart(4, '0')}-$${options.payloadEnd
              .toString(16)
              .padStart(4, '0')}`
          : `ending at $${options.payloadEnd.toString(16).padStart(4, '0')}`
      throw new Error(
        `IRQ symbol "${symbol}" at $${match.address.toString(16).padStart(4, '0')} is outside the verified PRG payload ${range}.`
      )
    }
    const higher = entries
      .map((entry) => entry.address)
      .filter((address) => address > match.address)
      .sort((left, right) => left - right)[0]
    const end = higher !== undefined ? Math.min(higher - 1, options.payloadEnd) : options.payloadEnd
    return {
      label: symbol,
      start: match.address,
      end: Math.max(match.address, end)
    }
  })
  return resolved.sort(
    (left, right) => left.start - right.start || left.label.localeCompare(right.label)
  )
}

export interface ViceProfileAttributionOptions extends ProfileParseOptions {
  ranges?: readonly ChisRange[]
  top?: number
}

/**
 * Convert `profile flat` function-context rows into the cpu_profile routine
 * and viceContext shapes. Contexts outside the verified PRG payload are kept
 * in viceContext but never mapped to program symbols or emitted as routines.
 */
export function buildViceProfileAttribution(
  raw: string,
  options: ViceProfileAttributionOptions = {}
): ViceProfileAttribution {
  const ranges = (options.ranges ?? [])
    .slice()
    .sort((left, right) => left.start - right.start || left.label.localeCompare(right.label))
  const parsed = parseProfileWithAttribution(raw, options)
  const bounds =
    options.payload === undefined || options.payload === null
      ? null
      : (() => {
          const start = options.payload!.loadAddress
          const end = Math.min(0xffff, start + options.payload!.payloadLength - 1)
          return end >= start ? { start, end } : null
        })()
  const symbols = options.symbols
  const allSymbols = symbols
    ? symbols
        .all()
        .filter(
          (entry) => bounds !== null && entry.address >= bounds.start && entry.address <= bounds.end
        )
        .slice()
        .sort((left, right) => left.address - right.address || left.name.localeCompare(right.name))
    : []

  const viceContext: CpuProfileViceContextRow[] = parsed.rows.map((row, index) => {
    const context = parsed.contextRows[index]
    return {
      contextAddress: row.address,
      contextSymbol: context?.rawSymbol ?? null,
      selfPercent: row.selfPercent,
      totalPercent: row.totalPercent,
      mappedBy: context?.mappedBy ?? 'unresolved'
    }
  })

  const irqStats: CpuProfileIrqRangeStat[] = ranges.map((range) => ({
    ...range,
    samples: 0,
    selfCycles: null,
    selfPercent: null
  }))
  const routines: CpuProfileRoutine[] = []
  let profiledCycles = 0

  for (let index = 0; index < parsed.rows.length; index += 1) {
    const row = parsed.rows[index]!
    const context = parsed.contextRows[index]
    if (bounds === null || row.address < bounds.start || row.address > bounds.end) continue
    profiledCycles += row.selfCycles
    const symbol = context?.rawSymbol ?? null
    let endAddress = row.address
    if (symbol !== null && symbols) {
      const match = symbols.nearest(row.address)
      if (match && match.address >= bounds.start && match.address <= bounds.end) {
        const higher = allSymbols.find((entry) => entry.address > match.address)?.address
        endAddress = higher !== undefined ? Math.min(bounds.end, higher - 1) : bounds.end
        endAddress = Math.max(row.address, endAddress)
      }
    }
    const range = irqStats.find(
      (candidate) => row.address >= candidate.start && row.address <= candidate.end
    )
    const irq: CpuProfileRoutine['irq'] =
      range !== undefined ? 'irq' : symbol !== null ? 'main' : 'unattributed'
    if (range !== undefined) range.samples += 1
    routines.push({
      symbol,
      address: row.address,
      addressHex: formatProfileAddress(row.address),
      endAddress,
      endAddressHex: formatProfileAddress(endAddress),
      samples: 1,
      selfCycles: null,
      selfPercent: row.selfPercent,
      inclusiveCycles: null,
      inclusivePercent: row.totalPercent,
      irq
    })
  }
  routines.sort(
    (left, right) =>
      (right.selfPercent ?? 0) - (left.selfPercent ?? 0) || left.address - right.address
  )
  const warnings = [...parsed.warnings]
  if (warnings.length === 0) warnings.push(PROFILE_ATTRIBUTION_EXPLANATION)
  const top = options.top
  const emitted = top !== undefined ? routines.slice(0, Math.max(0, Math.floor(top))) : routines
  return {
    routines: emitted,
    viceContext,
    profiledCycles,
    sampleCount: parsed.rows.length,
    warnings,
    irqRanges: irqStats,
    irqSamples: irqStats.reduce((sum, range) => sum + range.samples, 0)
  }
}

function coverageFor(
  samples: number,
  attributedCycles: number,
  unattributedGapCycles: number
): CpuProfileCoverage {
  const denominator = attributedCycles + unattributedGapCycles
  return {
    samples,
    attributedCycles,
    unattributedGapCycles,
    coveragePercent: denominator > 0 ? roundCoverage((attributedCycles / denominator) * 100) : null,
    instructionStartCoverage: 'instruction-starts'
  }
}

function irqAttributionFromChis(
  attributed: ChisAttributionResult,
  requested: boolean
): CpuProfileIrqAttribution | undefined {
  if (!requested) return undefined
  const ranges = attributed.irqRanges.map((range) => ({
    label: range.label,
    start: range.start,
    end: range.end,
    samples: range.samples,
    selfCycles: range.selfCycles,
    selfPercent: range.selfPercent
  }))
  const irqSelfCycles = ranges.reduce((sum, range) => sum + (range.selfCycles ?? 0), 0)
  return {
    method: 'pc-range',
    ranges,
    irqSelfCycles,
    irqSelfPercent:
      attributed.attributedCycles > 0
        ? roundCoverage((irqSelfCycles / attributed.attributedCycles) * 100)
        : 0,
    irqSamples: ranges.reduce((sum, range) => sum + range.samples, 0)
  }
}

function irqAttributionFromVice(
  ranges: readonly CpuProfileIrqRangeStat[],
  requested: boolean
): CpuProfileIrqAttribution | undefined {
  if (!requested) return undefined
  const copy = ranges.map((range) => ({ ...range }))
  return {
    method: 'pc-range',
    ranges: copy,
    irqSelfCycles: null,
    irqSelfPercent: null,
    irqSamples: copy.reduce((sum, range) => sum + range.samples, 0)
  }
}

function snapshotInput(snapshot: string): { name?: string; path?: string } {
  if (/\.json$/i.test(snapshot)) {
    throw new Error(
      'CPU profile snapshot must name a cache snapshot or a .vsf file, not a manifest.'
    )
  }
  if (snapshot.includes('/') || snapshot.includes('\\')) {
    return { path: snapshot }
  }
  return { name: snapshot }
}

interface FrameWindow {
  from: number
  to: number
  frame: number
  totalCycles: number
}

interface CollectedChisRow {
  address: number
  cycle: number
  order: number
  frameIndex: number
}

/**
 * Run the steady-state `cpu_profile` contract against the primary session or an
 * isolated temporary session. Validation, capability and permission failures
 * throw before spawning; after start, runtime/timeout/cancel outcomes return a
 * structured partial result with exact keys and cleanup in finally.
 */
export async function runCpuProfile(
  input: CpuProfileRequest,
  deps: CpuProfileDeps
): Promise<CpuProfileResult> {
  const request = validateCpuProfileRequest(input)
  const signal = deps.signal

  if (request.target === 'primary') {
    const session = deps.primarySession
    const live =
      session.live === true || (session.state === 'running' || session.state === 'stopped') === true
    if (session.live === false || !live) {
      throw new Error('No VICE session is running. Call run first.')
    }
    if (session.textAvailable !== true || typeof session.textCommand !== 'function') {
      throw new Error(TEXT_MONITOR_UNAVAILABLE_MESSAGE)
    }
    if (session.state !== 'stopped') {
      throw new Error('The emulator is not stopped.')
    }
  }

  let build: BuildIdentity | undefined
  let labels: Record<string, number>
  let symbols: SymbolIndex | undefined
  let machine: MachineId
  let videoStandard: 'PAL' | 'NTSC'
  let prgPath: string | undefined
  let snapshotPrepared: PreparedSnapshot | undefined
  let snapshotManifestModel: string | undefined
  let snapshotSidModel: '6581' | '8580' | '8580-digiboost' | undefined
  let armEntry = false
  let entryAddress: number | undefined
  let isolated = false
  let session: CpuProfileSession = deps.primarySession
  let control: CpuProfileControl = deps.primaryControl
  const snapshotWarnings: string[] = []
  let preparedSnapshot: PreparedSnapshot | undefined

  try {
    if (request.target === 'primary') {
      build =
        deps.primaryBuild ??
        deps.primarySession.runningBuild ??
        deps.primaryLastBuild?.artifacts.build
      if (build === undefined) {
        throw new Error(
          'CPU profiling requires a verified build identity; build or run the program first.'
        )
      }
      labels = {
        ...(deps.primaryLastBuild?.artifacts.labels ?? {}),
        ...(deps.primaryLabels ?? {})
      }
      symbols = deps.primarySymbols ?? new SymbolIndex(labels)
      machine = build.machine
      videoStandard = deps.primaryControl.videoStandard ?? deps.videoStandard
    } else {
      isolated = true
      const store = deps.artifacts
      if (store === undefined) {
        throw new Error(
          'CPU profile target "isolated" requires the session artifact store; reopen the project first.'
        )
      }
      if (request.snapshot !== undefined) {
        if (!deps.allowSnapshot) {
          throw new Error(
            'CPU profile snapshot requires the emulator-write permission; start the server with --full or --agent.'
          )
        }
        const inputRef = snapshotInput(request.snapshot)
        const prepared = await prepareSnapshot({
          ...(inputRef.name !== undefined ? { name: inputRef.name } : {}),
          ...(inputRef.path !== undefined ? { path: inputRef.path } : {}),
          store
        })
        preparedSnapshot = prepared
        snapshotPrepared = prepared
        snapshotWarnings.push(...prepared.warnings)
        const manifest = prepared.manifest
        if (manifest.build === undefined) {
          throw new Error(
            `Snapshot "${request.snapshot}" has no verified build identity; cpu_profile snapshot target requires build metadata.`
          )
        }
        let verified
        try {
          verified = await verifyBuildArtifact(store, manifest.build)
        } catch (error) {
          throw new Error(sentence(errorMessage(error)), { cause: error })
        }
        build = manifest.build
        labels = verified.labels
        symbols = new SymbolIndex(labels)
        machine = manifest.machine
        videoStandard = manifest.videoStandard
        snapshotManifestModel = manifest.model
        snapshotSidModel = manifest.sidModel
      } else {
        const source = request.source ?? 'last_build'
        if (source === 'last_build') {
          const lastBuild = deps.primaryLastBuild
          if (!lastBuild || !lastBuild.ok || !lastBuild.artifacts.build) {
            throw new Error(
              'CPU profile source "last_build" requires a successful last build with a build identity; build the project first.'
            )
          }
          const identity = lastBuild.artifacts.build
          let verified
          try {
            verified = await verifyBuildArtifact(store, identity)
          } catch (error) {
            throw new Error(sentence(errorMessage(error)), { cause: error })
          }
          build = identity
          labels = verified.labels
          prgPath = verified.prgPath
        } else {
          if (request.buildId === undefined) {
            throw new Error('CPU profile source "build_id" requires buildId.')
          }
          let identity
          try {
            identity = await readBuildManifest(store, request.buildId)
          } catch (error) {
            throw new Error(sentence(errorMessage(error)), { cause: error })
          }
          let verified
          try {
            verified = await verifyBuildArtifact(store, identity)
          } catch (error) {
            throw new Error(sentence(errorMessage(error)), { cause: error })
          }
          build = identity
          labels = verified.labels
          prgPath = verified.prgPath
        }
        const resolvedSourceBuild = build as BuildIdentity
        symbols = new SymbolIndex(labels)
        machine = resolvedSourceBuild.machine
        videoStandard = deps.videoStandard
        if (!resolvedSourceBuild.entryFile.toLowerCase().endsWith('.bas')) {
          const lastBuild = deps.primaryLastBuild
          const freshResolvedEntry =
            request.target === 'isolated' &&
            (request.source ?? 'last_build') === 'last_build' &&
            lastBuild?.ok === true &&
            lastBuild.artifacts.build?.buildId === resolvedSourceBuild.buildId
              ? lastBuild.resolvedEntry
              : undefined
          const entryResolution = entryAddressForBuild({
            identity: resolvedSourceBuild,
            labels,
            ...(freshResolvedEntry !== undefined ? { resolvedEntry: freshResolvedEntry } : {})
          })
          snapshotWarnings.push(...entryResolution.warnings)
          entryAddress = entryResolution.address
          armEntry = entryAddress !== undefined
        }
      }
    }

    if (build === undefined) {
      throw new Error(
        'CPU profiling requires a verified build identity; build or run the program first.'
      )
    }
    const resolvedBuild: BuildIdentity = build
    const bounds = payloadBounds(resolvedBuild)
    const ranges = resolveProfileIrqRanges({
      ...(request.irqRanges !== undefined ? { irqRanges: request.irqRanges } : {}),
      ...(request.irqSymbols !== undefined ? { irqSymbols: request.irqSymbols } : {}),
      labels,
      ...(symbols !== undefined ? { symbols } : {}),
      payloadStart: bounds.start,
      payloadEnd: bounds.end
    })
    const irqRequested = request.irqRanges !== undefined || request.irqSymbols !== undefined
    const deadline: WallDeadline = createWallDeadline(request.timeoutMs, deps.now)
    const cleanupGraceMs = deps.cleanupGraceMs ?? CLEANUP_GRACE_MS
    const prepared: PreparedSnapshot | undefined = snapshotPrepared
    let profileAttempted = false
    let profileCleanupError: string | undefined
    let frameCleanupError: string | undefined
    let chisSawParsedRows = false
    let methodUsed: CpuProfileMethodUsed = request.method === 'chis' ? 'chis' : 'vice'
    let attributionMethod: CpuProfileAttributionMethod =
      methodUsed === 'chis' ? 'instruction-sampling' : 'vice-function-context'
    let methodWarnings: string[] = []
    const chisDrainWarnings: string[] = []
    const extraWarnings: string[] = []
    let chisIncomplete = false
    let framesAdvanced = 0
    let totalCycles = 0
    const frameWindows: FrameWindow[] = []
    const collectedRows = new Map<string, CollectedChisRow>()
    let rowOrder = 0
    const viceParts: Array<{ raw?: string; attribution?: ViceProfileAttribution }> = []
    let runtimeFailure: Error | undefined
    let abortFailure: RunAbortedError | undefined
    let capabilityFailure: Error | undefined
    let started = false

    const requireText = (): CpuProfileSession => {
      if (session.textAvailable !== true || typeof session.textCommand !== 'function') {
        throw new CpuProfileCapabilityError(new Error(TEXT_MONITOR_UNAVAILABLE_MESSAGE))
      }
      return session
    }

    const command = async (text: string, timeoutOverride?: number): Promise<string> => {
      throwIfAborted(signal, deadline)
      const remaining = deadline.remainingMs()
      if (remaining <= 0) throw new RunAbortedError('timeout', 'cpu_profile')
      const timeout = Math.max(
        1,
        Math.min(timeoutOverride ?? remaining, Math.max(1, Math.ceil(remaining)))
      )
      const host = requireText()
      return await raceAbort(
        host.textCommand!(text, timeout, { discardUnsolicited: true }),
        signal,
        deadline,
        `cpu_profile ${text.split(' ')[0]}`
      )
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

    const advance = async (count: number, align: boolean): Promise<CpuProfileFrameAdvance> => {
      throwIfAborted(signal, deadline)
      const remaining = deadline.remainingMs()
      if (remaining <= 0) throw new RunAbortedError('timeout', 'cpu_profile frame advance')
      const opController = new AbortController()
      const onAbort = (): void => opController.abort()
      signal.addEventListener('abort', onAbort, { once: true })
      const timer = setTimeout(() => opController.abort(), Math.max(1, Math.ceil(remaining)))
      let promise: Promise<CpuProfileFrameAdvance> | undefined
      try {
        promise = Promise.resolve(
          control.frameAdvance({
            count,
            align,
            resume: false,
            timeoutMs: Math.max(1, Math.ceil(remaining)),
            signal: opController.signal
          })
        )
        return await raceAbort(promise, signal, deadline, 'cpu_profile frame advance')
      } catch (error) {
        opController.abort()
        const outcome =
          promise !== undefined
            ? await settleWithin(promise, cleanupGraceMs)
            : ({ settled: true, error: undefined } as const)
        const recordFrameCleanupFailure = (message: string): void => {
          const text = sentence(message)
          frameCleanupError = text
          addExtraWarning(`CPU profile frame advance cleanup warning: ${text}`)
        }
        const cause = abortCause(signal, deadline)
        if (!outcome.settled) {
          recordFrameCleanupFailure(
            `Frame advance did not settle within ${cleanupGraceMs} ms after cancellation; host checkpoint cleanup could not be confirmed.`
          )
        } else if (outcome.error !== undefined) {
          if (isFrameAdvanceCleanupFailure(outcome.error)) {
            recordFrameCleanupFailure(errorMessage(outcome.error))
          } else if (cause !== null && !isRunAbortedError(outcome.error)) {
            // Any non-RunAbortedError rejection after abort is cleanup
            // uncertainty, even when the host uses generic wording.
            recordFrameCleanupFailure(errorMessage(outcome.error))
          }
        }
        if (cause === 'timeout') throw new RunAbortedError('timeout', 'cpu_profile frame advance')
        if (cause === 'cancelled') {
          throw new RunAbortedError('cancelled', 'cpu_profile frame advance')
        }
        throw error
      } finally {
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
      }
    }

    const addExtraWarning = (warning: string): void => {
      if (warning.trim() === '' || extraWarnings.includes(warning)) return
      extraWarnings.push(warning)
    }

    const disableProfile = async (): Promise<boolean> => {
      if (!profileAttempted) return true
      const cleanup = await runBoundedCleanup(
        'cpu_profile profiler off',
        async () => {
          if (typeof session.textCommand !== 'function' || session.textAvailable !== true) {
            throw new Error('VICE text monitor is unavailable for profile cleanup.')
          }
          await session.textCommand('profile off', 1_000, { discardUnsolicited: true })
        },
        cleanupGraceMs
      )
      if (cleanup.ok) {
        profileAttempted = false
        profileCleanupError = undefined
        return true
      }
      const message = sentence(cleanup.error ?? 'CPU profile profiler off cleanup failed.')
      profileCleanupError = message
      addExtraWarning(`CPU profile cleanup warning: ${message}`)
      return false
    }

    const enableProfile = async (): Promise<void> => {
      throwIfAborted(signal, deadline)
      profileAttempted = true
      await command('profile on')
    }

    const orderedChisRows = (): CollectedChisRow[] =>
      [...collectedRows.values()].sort(
        (left, right) => left.cycle - right.cycle || left.order - right.order
      )

    const prepareChisSamples = (): {
      samples: ChisSample[]
      byFrame: Map<number, ChisSample[]>
      boundaries: number[]
    } => {
      const ordered = orderedChisRows()
      const byFrame = new Map<number, ChisSample[]>()
      const firstCycleByFrame = new Map<number, number>()
      const samples = ordered.map((row, index) => {
        const next = ordered[index + 1]
        const sample: ChisSample = {
          address: row.address,
          cycle: row.cycle,
          delta: next === undefined ? null : next.cycle - row.cycle
        }
        const bucket = byFrame.get(row.frameIndex)
        if (bucket) bucket.push(sample)
        else byFrame.set(row.frameIndex, [sample])
        const first = firstCycleByFrame.get(row.frameIndex)
        if (first === undefined || row.cycle < first) {
          firstCycleByFrame.set(row.frameIndex, row.cycle)
        }
        return sample
      })
      const boundaries = [...firstCycleByFrame.entries()]
        .filter(([frameIndex]) => frameIndex > 0)
        .map(([, cycle]) => cycle)
        .sort((left, right) => left - right)
      return { samples, byFrame, boundaries }
    }

    const chisAttribution = (
      samples: readonly ChisSample[],
      frameEndCycles?: readonly number[]
    ): ChisAttributionResult =>
      attributeChisSamples({
        samples,
        payloadStart: bounds.start,
        payloadEnd: bounds.end,
        ...(ranges.length > 0 ? { ranges } : {}),
        ...(symbols !== undefined ? { symbols } : {}),
        top: request.top,
        ...(frameEndCycles !== undefined && frameEndCycles.length > 0 ? { frameEndCycles } : {})
      })

    const resetChisMeasurement = (): void => {
      framesAdvanced = 0
      totalCycles = 0
      frameWindows.length = 0
      collectedRows.clear()
      rowOrder = 0
      chisIncomplete = false
      chisDrainWarnings.length = 0
      chisSawParsedRows = false
      viceParts.length = 0
    }

    const fallbackFromChis = (error: unknown, rewind: boolean): void => {
      methodUsed = 'vice'
      attributionMethod = 'vice-function-context'
      methodWarnings = [
        `The VICE text-monitor CPU history (chis) was unavailable (${sentence(
          errorMessage(error)
        )}); fell back to range-filtered vice function-context profiling (chis-unavailable).`
      ]
      resetChisMeasurement()
      if (rewind) lastFallbackRewind = true
    }
    let lastFallbackRewind = false

    const prepareMeasurement = async (): Promise<void> => {
      const aligned = await advance(0, true)
      if (!aligned.completed) {
        const at = aligned.breakpoint
          ? ` at checkpoint ${aligned.breakpoint.checkpoint} (PC $${aligned.breakpoint.pc
              .toString(16)
              .padStart(4, '0')})`
          : ''
        throw new Error(
          `CPU profiling could not start because a breakpoint or watchpoint stopped frame alignment${at}. Remove the stop or resume past it and retry.`
        )
      }
      for (let index = 0; index < request.warmupFrames; index += 1) {
        const warm = await advance(1, false)
        if (!warm.completed || warm.framesAdvanced < 1) {
          throw new Error(
            `CPU profiling warmup stopped early after ${index} of ${request.warmupFrames} frames.`
          )
        }
      }
    }

    const measureVice = async (): Promise<void> => {
      if (request.perFrame) {
        for (let index = 0; index < request.frames; index += 1) {
          let flat: string | undefined
          try {
            await enableProfile()
            const result = await advance(1, false)
            if (!result.completed || result.framesAdvanced < 1) {
              throw new Error(
                `CPU profiling stopped early after ${framesAdvanced} of ${request.frames} frames.`
              )
            }
            framesAdvanced += result.framesAdvanced
            totalCycles += result.cyclesDelta
            frameWindows.push({
              from: result.from.cycles,
              to: result.to.cycles,
              frame: result.to.frame,
              totalCycles: result.cyclesDelta
            })
            flat = await command(
              `profile flat ${CPU_PROFILE_PROFILE_LIMIT}`,
              CPU_PROFILE_FLAT_TIMEOUT_MS
            )
          } catch (error) {
            if (isRunAbortedError(error)) throw error
            if (error instanceof CpuProfileCapabilityError) throw error
            if (error instanceof Error && CPU_PROFILE_TEXT_ERROR.test(error.message)) {
              throw new CpuProfileCapabilityError(
                new Error(CPU_PROFILE_UNSUPPORTED_MESSAGE, { cause: error })
              )
            }
            throw error
          } finally {
            await disableProfile()
          }
          if (flat !== undefined) {
            viceParts.push({
              raw: flat,
              attribution: buildViceProfileAttribution(flat, {
                symbols,
                payload: {
                  loadAddress: resolvedBuild.loadAddress,
                  payloadLength: resolvedBuild.payloadLength
                },
                ranges,
                top: request.top
              })
            })
          }
        }
        return
      }
      try {
        await enableProfile()
      } catch (error) {
        if (isRunAbortedError(error)) throw error
        if (error instanceof Error && CPU_PROFILE_TEXT_ERROR.test(error.message)) {
          throw new CpuProfileCapabilityError(
            new Error(CPU_PROFILE_UNSUPPORTED_MESSAGE, { cause: error })
          )
        }
        throw error
      }
      for (let index = 0; index < request.frames; index += 1) {
        const result = await advance(1, false)
        if (!result.completed || result.framesAdvanced < 1) {
          throw new Error(
            `CPU profiling stopped early after ${framesAdvanced} of ${request.frames} frames.`
          )
        }
        framesAdvanced += result.framesAdvanced
        totalCycles += result.cyclesDelta
        frameWindows.push({
          from: result.from.cycles,
          to: result.to.cycles,
          frame: result.to.frame,
          totalCycles: result.cyclesDelta
        })
      }
      let flat: string | undefined
      try {
        flat = await command(
          `profile flat ${CPU_PROFILE_PROFILE_LIMIT}`,
          CPU_PROFILE_FLAT_TIMEOUT_MS
        )
      } catch (error) {
        if (isRunAbortedError(error)) throw error
        if (error instanceof Error && CPU_PROFILE_TEXT_ERROR.test(error.message)) {
          throw new CpuProfileCapabilityError(
            new Error(CPU_PROFILE_UNSUPPORTED_MESSAGE, { cause: error })
          )
        }
        throw error
      } finally {
        await disableProfile()
      }
      if (flat !== undefined) {
        viceParts.push({
          raw: flat,
          attribution: buildViceProfileAttribution(flat, {
            symbols,
            payload: {
              loadAddress: resolvedBuild.loadAddress,
              payloadLength: resolvedBuild.payloadLength
            },
            ranges,
            top: request.top
          })
        })
      }
    }

    const measureChis = async (): Promise<void> => {
      const chisAdapter = {
        command: (text: string, timeoutMs?: number) => command(text, timeoutMs)
      } as unknown as TextMonitorClient
      let initial
      try {
        initial = await drainChisRows(chisAdapter, {
          signal,
          deadline,
          singleChunk: true
        })
      } catch (error) {
        if (isRunAbortedError(error)) throw error
        throw new CpuProfileChisFailureError(errorMessage(error), error)
      }
      if (initial.samples.length > 0) chisSawParsedRows = true
      for (const warning of initial.warnings) {
        if (!chisDrainWarnings.includes(warning)) chisDrainWarnings.push(warning)
      }
      if (!initial.complete) chisIncomplete = true
      let markerCycle: number | undefined
      for (const sample of initial.samples) {
        if (markerCycle === undefined || sample.cycle > markerCycle) markerCycle = sample.cycle
      }
      for (let index = 0; index < request.frames; index += 1) {
        const result = await advance(1, false)
        if (!result.completed || result.framesAdvanced < 1) {
          throw new Error(
            `CPU profiling stopped early after ${framesAdvanced} of ${request.frames} frames.`
          )
        }
        framesAdvanced += result.framesAdvanced
        totalCycles += result.cyclesDelta
        const frameIndex = frameWindows.length
        frameWindows.push({
          from: result.from.cycles,
          to: result.to.cycles,
          frame: result.to.frame,
          totalCycles: result.cyclesDelta
        })
        let drained
        try {
          drained = await drainChisRows(chisAdapter, { signal, deadline })
        } catch (error) {
          if (isRunAbortedError(error)) throw error
          throw new CpuProfileChisFailureError(errorMessage(error), error)
        }
        if (drained.samples.length > 0) chisSawParsedRows = true
        const markerBefore = markerCycle
        const repeatedWindowWarning = drained.warnings.find((warning) =>
          /same \d+-row window/i.test(warning)
        )
        for (const warning of drained.warnings) {
          if (warning === repeatedWindowWarning) continue
          if (!chisDrainWarnings.includes(warning)) chisDrainWarnings.push(warning)
        }
        let addedFromDrain = 0
        let oldestCycle: number | undefined
        for (const sample of drained.samples) {
          if (oldestCycle === undefined || sample.cycle < oldestCycle) oldestCycle = sample.cycle
          if (markerBefore === undefined || sample.cycle > markerBefore) {
            const key = `${sample.cycle}:${sample.address}`
            if (!collectedRows.has(key)) {
              collectedRows.set(key, {
                address: sample.address,
                cycle: sample.cycle,
                order: rowOrder++,
                frameIndex
              })
              addedFromDrain += 1
            }
          }
          if (markerCycle === undefined || sample.cycle > markerCycle) {
            markerCycle = sample.cycle
          }
        }
        let added = addedFromDrain
        if (added === 0 && drained.samples.length > 0) {
          // Fakes and short histories may return the same page twice; fall
          // back to the stopwatch window so a single static snapshot is
          // still attributable when its timestamps align with the frame.
          for (const sample of drained.samples) {
            if (sample.cycle < result.from.cycles || sample.cycle >= result.to.cycles) {
              continue
            }
            const key = `${sample.cycle}:${sample.address}`
            if (collectedRows.has(key)) continue
            collectedRows.set(key, {
              address: sample.address,
              cycle: sample.cycle,
              order: rowOrder++,
              frameIndex
            })
            added += 1
          }
        }
        const hardIncomplete = drained.warnings.some(
          (warning) =>
            warning !== repeatedWindowWarning && /exceeded|exceeding|stopped after/i.test(warning)
        )
        let measurementComplete = drained.complete
        if (
          !drained.complete &&
          repeatedWindowWarning !== undefined &&
          !hardIncomplete &&
          oldestCycle !== undefined &&
          markerBefore !== undefined &&
          oldestCycle <= markerBefore &&
          addedFromDrain > 0
        ) {
          // VICE `chis N` is not paginated: a second identical window means
          // the page already contains every post-marker row for this frame.
          measurementComplete = true
        }
        if (!measurementComplete) {
          if (
            repeatedWindowWarning !== undefined &&
            !chisDrainWarnings.includes(repeatedWindowWarning)
          ) {
            chisDrainWarnings.push(repeatedWindowWarning)
            if (
              oldestCycle === undefined ||
              markerBefore === undefined ||
              oldestCycle > markerBefore
            ) {
              chisDrainWarnings.push(
                'CPU history (chis) did not retain every post-warmup row; measurement may be truncated.'
              )
            }
          }
          chisIncomplete = true
        }
        if (added >= MAX_CHIS_COLLECT_ROWS) chisIncomplete = true
        if (added === 0 && drained.samples.length > 0 && chisIncomplete) {
          chisDrainWarnings.push(
            'CPU history (chis) did not advance between measured frames; samples may be stale.'
          )
        }
      }
      if (collectedRows.size === 0) {
        if (chisSawParsedRows) {
          throw new CpuProfileChisFailureError(
            'CPU profile collected no new measured chis instruction samples after warmup; check the text-monitor history output.'
          )
        }
        throw new CpuProfileChisFailureError(
          'CPU profile collected no parsable chis instruction samples; check the text-monitor history output.'
        )
      }
      if (
        request.method === 'auto' &&
        ![...collectedRows.values()].some(
          (row) => row.address >= bounds.start && row.address <= bounds.end
        )
      ) {
        throw new CpuProfileChisFailureError(
          'CPU profile chis sampling returned no in-range instruction samples.'
        )
      }
    }

    try {
      const preflightAbort = abortCause(signal, deadline)
      if (preflightAbort) throw new RunAbortedError(preflightAbort, 'cpu_profile')
      if (isolated) {
        session = deps.createSession()
        const store = deps.artifacts!
        const startOptions: Record<string, unknown> = {
          machine,
          headless: deps.headless ?? true,
          textMonitor: true,
          videoStandard: videoStandard === 'PAL' ? 'pal' : 'ntsc',
          ...((snapshotManifestModel ?? deps.model)
            ? { model: snapshotManifestModel ?? deps.model }
            : {}),
          ...(snapshotSidModel !== undefined ? { sidModel: snapshotSidModel } : {})
        }
        if (prepared !== undefined) {
          // The snapshot carries the verified program state; start a clean
          // machine and UNDUMP it below, skipping entry wait.
        } else {
          Object.assign(startOptions, {
            prgPath,
            build,
            buildStore: store,
            ...(armEntry && entryAddress !== undefined
              ? { runAddress: entryAddress, breakpointAddr: entryAddress }
              : {})
          })
        }
        if (typeof session.start !== 'function') {
          throw new Error('The isolated CPU profile session does not support start.')
        }
        started = true
        await raceAbort(
          session.start(startOptions),
          signal,
          deadline,
          'starting isolated cpu_profile session'
        )
        control = deps.createControl(session, store, machine, videoStandard)
        if (prepared !== undefined) {
          const restored = await raceAbort(
            restorePreparedSnapshotDetailed(session as never, control as never, prepared),
            signal,
            deadline,
            'restoring snapshot for cpu_profile'
          )
          snapshotWarnings.push(...restored.warnings)
          if (restored.resetEpochFailed) {
            snapshotWarnings.push(
              'The stopwatch could not be reset after snapshot restore; cycle values may be relative to the previous epoch.'
            )
          }
        } else if (armEntry) {
          try {
            if (typeof control.runToEntry === 'function') {
              await raceAbort(
                control.runToEntry(Math.max(1, deadline.remainingMs())),
                signal,
                deadline,
                'waiting for the isolated program entry'
              )
            } else if (typeof (session as { runToEntry?: unknown }).runToEntry === 'function') {
              await raceAbort(
                (
                  session as unknown as { runToEntry: (timeoutMs?: number) => Promise<unknown> }
                ).runToEntry(Math.max(1, deadline.remainingMs())),
                signal,
                deadline,
                'waiting for the isolated program entry'
              )
            }
          } catch (error) {
            if (isRunAbortedError(error)) throw error
            throw new CpuProfileCapabilityError(
              new Error(
                `CPU profile could not consume the program entry checkpoint: ${sentence(errorMessage(error))}`
              )
            )
          }
        }
        requireText()
      }

      const initialCause = abortCause(signal, deadline)
      if (initialCause) throw new RunAbortedError(initialCause, 'cpu_profile')

      if (request.method !== 'vice') {
        try {
          await command('chis 1')
          methodUsed = 'chis'
          attributionMethod = 'instruction-sampling'
        } catch (error) {
          if (isRunAbortedError(error)) throw error
          if (request.method === 'chis') {
            throw new CpuProfileCapabilityError(
              new Error(CPU_PROFILE_CHIS_CAPABILITY_MESSAGE, { cause: error })
            )
          }
          fallbackFromChis(error, false)
        }
      }

      await prepareMeasurement()

      if (methodUsed === 'chis') {
        try {
          await measureChis()
        } catch (error) {
          if (isRunAbortedError(error)) throw error
          if (request.method === 'chis') {
            if (error instanceof CpuProfileCapabilityError) throw error
            if (error instanceof CpuProfileChisFailureError) {
              const cause = error.causeError
              if (cause instanceof Error && CPU_PROFILE_TEXT_ERROR.test(cause.message)) {
                throw new CpuProfileCapabilityError(
                  new Error(CPU_PROFILE_CHIS_CAPABILITY_MESSAGE, { cause })
                )
              }
              if (cause instanceof Error) throw cause
              throw new Error(error.message, { cause: error })
            }
            if (error instanceof Error && CPU_PROFILE_TEXT_ERROR.test(error.message)) {
              throw new CpuProfileCapabilityError(
                new Error(CPU_PROFILE_CHIS_CAPABILITY_MESSAGE, { cause: error })
              )
            }
            throw error
          }
          if (!(error instanceof CpuProfileChisFailureError)) throw error
          const hadMeasuredFrames = framesAdvanced > 0 || frameWindows.length > 0
          fallbackFromChis(error, hadMeasuredFrames)
          lastFallbackRewind = hadMeasuredFrames
        }
        if (lastFallbackRewind) {
          lastFallbackRewind = false
          await prepareMeasurement()
        }
      }
      if (methodUsed === 'vice') {
        await measureVice()
      }

      if (
        request.resume &&
        request.target === 'primary' &&
        runtimeFailure === undefined &&
        abortFailure === undefined
      ) {
        throwIfAborted(signal, deadline)
        await raceAbort(session.run(), signal, deadline, 'resuming primary CPU after profile')
      }
    } catch (error) {
      if (error instanceof CpuProfileCapabilityError) {
        capabilityFailure = error
      } else if (isRunAbortedError(error)) {
        abortFailure = error
      } else {
        runtimeFailure = error instanceof Error ? error : new Error(String(error))
      }
    } finally {
      try {
        for (let attempt = 0; attempt < 2 && profileAttempted; attempt += 1) {
          await disableProfile()
        }
      } catch (error) {
        profileCleanupError ??= sentence(errorMessage(error))
        addExtraWarning(`CPU profile cleanup warning: ${profileCleanupError}`)
      }
      if (isolated && started && typeof session.stop === 'function') {
        const stopped = await runBoundedCleanup(
          'cpu_profile isolated session stop',
          () => session.stop!(),
          cleanupGraceMs
        )
        if (!stopped.ok && stopped.error) {
          extraWarnings.push(`CPU profile cleanup warning: ${sentence(stopped.error)}`)
        }
      }
      if (prepared !== undefined) {
        preparedSnapshot = undefined
        prepared.cleanup()
      }
    }

    if (capabilityFailure !== undefined) throw capabilityFailure

    const preparedChis =
      methodUsed === 'chis'
        ? prepareChisSamples()
        : { samples: [], byFrame: new Map<number, ChisSample[]>(), boundaries: [] }
    const mergedSamples = preparedChis.samples
    const aggregateChis =
      methodUsed === 'chis' ? chisAttribution(mergedSamples, preparedChis.boundaries) : undefined
    const partAttributions = viceParts
      .map((part) => part.attribution)
      .filter((part): part is ViceProfileAttribution => part !== undefined)
    const noChisSamples =
      methodUsed === 'chis' &&
      collectedRows.size === 0 &&
      abortFailure === undefined &&
      runtimeFailure === undefined

    const cleanupFailureMessages = [profileCleanupError, frameCleanupError].filter(
      (message): message is string => message !== undefined
    )
    const cleanupFailed = cleanupFailureMessages.length > 0
    const baseStatus: CpuProfileStatus =
      abortFailure !== undefined
        ? abortFailure.cause === 'timeout'
          ? 'timeout'
          : 'cancelled'
        : runtimeFailure !== undefined
          ? 'failed'
          : 'completed'
    const status: CpuProfileStatus = cleanupFailed
      ? 'failed'
      : baseStatus === 'completed' && noChisSamples
        ? 'failed'
        : baseStatus
    const error: CpuProfileError | null =
      status === 'completed'
        ? null
        : cleanupFailed
          ? {
              code: 'runtime',
              message: sentence(
                `CPU profile cleanup failed${
                  abortFailure !== undefined
                    ? ` after ${abortFailure.cause === 'timeout' ? 'timeout' : 'cancellation'}`
                    : ''
                }: ${cleanupFailureMessages.join(' ')}`
              )
            }
          : noChisSamples && baseStatus === 'completed'
            ? {
                code: 'runtime',
                message:
                  'CPU profile collected no parsable chis instruction samples; check the text-monitor history output.'
              }
            : status === 'timeout'
              ? { code: 'timeout', message: abortFailure?.message ?? 'CPU profile timed out.' }
              : status === 'cancelled'
                ? {
                    code: 'cancelled',
                    message: abortFailure?.message ?? 'CPU profile was cancelled.'
                  }
                : {
                    code: 'runtime',
                    message: sentence(
                      errorMessage(
                        runtimeFailure ?? new Error(profileCleanupError ?? 'runtime failure')
                      )
                    )
                  }

    const finalWarnings: string[] = []
    for (const warning of snapshotWarnings) {
      if (!finalWarnings.includes(warning)) finalWarnings.push(warning)
    }
    for (const warning of methodWarnings) {
      if (!finalWarnings.includes(warning)) finalWarnings.push(warning)
    }
    for (const warning of chisDrainWarnings) {
      if (!finalWarnings.includes(warning)) finalWarnings.push(warning)
    }
    for (const warning of extraWarnings) {
      if (!finalWarnings.includes(warning)) finalWarnings.push(warning)
    }
    if (methodUsed === 'vice' && !finalWarnings.includes(PROFILE_ATTRIBUTION_EXPLANATION)) {
      finalWarnings.push(PROFILE_ATTRIBUTION_EXPLANATION)
    }
    if (aggregateChis) {
      for (const warning of aggregateChis.warnings) {
        if (!finalWarnings.includes(warning)) finalWarnings.push(warning)
      }
    }
    for (const part of partAttributions) {
      for (const warning of part.warnings) {
        if (!finalWarnings.includes(warning)) finalWarnings.push(warning)
      }
    }
    if (chisIncomplete) {
      pushFinal(
        finalWarnings,
        'CPU history (chis) was truncated at the bounded drain size; coverage may be partial.'
      )
    }
    if (noChisSamples) {
      pushFinal(
        finalWarnings,
        'CPU profile collected no parsable chis instruction samples; check the text-monitor history output.'
      )
    }
    if (status !== 'completed') {
      pushFinal(finalWarnings, `CPU profile status is ${status}: ${error?.message ?? ''}`.trim())
    }

    let profiledCycles = 0
    let sampleCount = 0
    let coverage: CpuProfileCoverage
    let routines: CpuProfileRoutine[] = []
    let irqAttribution: CpuProfileIrqAttribution | undefined
    let viceContext: CpuProfileViceContextRow[] | undefined
    const perFrame: CpuProfilePerFrame[] | undefined = request.perFrame ? [] : undefined

    if (methodUsed === 'chis' && aggregateChis !== undefined) {
      profiledCycles = aggregateChis.attributedCycles
      sampleCount = aggregateChis.sampleCount
      coverage = coverageFor(
        aggregateChis.sampleCount,
        aggregateChis.attributedCycles,
        aggregateChis.unattributedGapCycles
      )
      routines = request.perFrame ? [] : aggregateChis.routines
      irqAttribution = irqAttributionFromChis(aggregateChis, irqRequested)
      if (perFrame !== undefined) {
        for (let frameIndex = 0; frameIndex < frameWindows.length; frameIndex += 1) {
          const window = frameWindows[frameIndex]!
          const frameSamples = preparedChis.byFrame.get(frameIndex) ?? []
          const nextFrameFirst = [...preparedChis.byFrame.keys()]
            .filter((candidate) => candidate > frameIndex)
            .map((candidate) => preparedChis.byFrame.get(candidate)?.[0]?.cycle)
            .filter((cycle): cycle is number => cycle !== undefined)
            .sort((left, right) => left - right)[0]
          const attributedFrame = chisAttribution(
            frameSamples,
            nextFrameFirst !== undefined ? [nextFrameFirst] : undefined
          )
          perFrame.push({
            frame: window.frame,
            totalCycles: window.totalCycles,
            profiledCycles: attributedFrame.attributedCycles,
            routines: attributedFrame.routines,
            coverage: coverageFor(
              attributedFrame.sampleCount,
              attributedFrame.attributedCycles,
              attributedFrame.unattributedGapCycles
            ),
            methodUsed: 'chis',
            warnings: attributedFrame.warnings
          })
        }
      }
    } else if (methodUsed === 'vice') {
      if (request.perFrame) {
        for (const part of partAttributions) {
          const index = perFrame!.length
          const window = frameWindows[index]
          if (window === undefined) break
          perFrame!.push({
            frame: window.frame,
            totalCycles: window.totalCycles,
            profiledCycles: part.profiledCycles,
            routines: part.routines,
            coverage: coverageFor(part.sampleCount, part.profiledCycles, 0),
            methodUsed: 'vice',
            warnings: part.warnings
          })
        }
        profiledCycles = partAttributions.reduce((sum, part) => sum + part.profiledCycles, 0)
        sampleCount = partAttributions.reduce((sum, part) => sum + part.sampleCount, 0)
        coverage = coverageFor(sampleCount, profiledCycles, 0)
        routines = []
        const mergedContext = new Map<number, CpuProfileViceContextRow>()
        for (const part of partAttributions) {
          for (const row of part.viceContext) {
            if (!mergedContext.has(row.contextAddress)) mergedContext.set(row.contextAddress, row)
          }
        }
        viceContext = [...mergedContext.values()]
        const rangeMap = new Map<string, CpuProfileIrqRangeStat>()
        for (const part of partAttributions) {
          for (const range of part.irqRanges) {
            const key = `${range.start}:${range.end}:${range.label}`
            const existing = rangeMap.get(key)
            if (existing) existing.samples += range.samples
            else rangeMap.set(key, { ...range })
          }
        }
        const aggregatedRanges = ranges.map((range) => {
          const key = `${range.start}:${range.end}:${range.label}`
          return (
            rangeMap.get(key) ?? {
              ...range,
              samples: 0,
              selfCycles: null,
              selfPercent: null
            }
          )
        })
        irqAttribution = irqAttributionFromVice(aggregatedRanges, irqRequested)
      } else {
        const part = partAttributions[0]
        profiledCycles = part?.profiledCycles ?? 0
        sampleCount = part?.sampleCount ?? 0
        coverage = coverageFor(sampleCount, profiledCycles, 0)
        routines = part?.routines ?? []
        viceContext = part?.viceContext ?? []
        irqAttribution = irqAttributionFromVice(
          part?.irqRanges ??
            ranges.map((range) => ({
              ...range,
              samples: 0,
              selfCycles: null,
              selfPercent: null
            })),
          irqRequested
        )
      }
      for (const part of partAttributions) {
        for (const warning of part.warnings) {
          if (!finalWarnings.includes(warning)) finalWarnings.push(warning)
        }
      }
    } else {
      coverage = coverageFor(0, 0, 0)
    }

    let coverageNote: string | undefined
    const partial =
      status !== 'completed' ||
      framesAdvanced < request.frames ||
      chisIncomplete ||
      noChisSamples ||
      (aggregateChis !== undefined && aggregateChis.excludedSamples > 0)
    if (partial || profiledCycles !== totalCycles) {
      const percent = totalCycles > 0 ? ((profiledCycles / totalCycles) * 100).toFixed(1) : '0.0'
      const pieces: string[] = []
      if (framesAdvanced < request.frames) {
        pieces.push(
          `CPU probed ${framesAdvanced} of ${request.frames} requested frames` +
            (status === 'completed' ? '.' : ` (${status}).`)
        )
      } else if (status !== 'completed') {
        pieces.push(`CPU profile ended with status ${status}.`)
      }
      if (chisIncomplete) pieces.push('Chis history was truncated at the bounded drain size.')
      if (profiledCycles !== totalCycles) {
        pieces.push(`Profiled ${profiledCycles} of ${totalCycles} emulated cycles (${percent}%).`)
      }
      if (pieces.length > 0) coverageNote = pieces.join(' ')
    }

    return {
      status,
      ok: status === 'completed' && error === null,
      build: resolvedBuild,
      serverVersion: deps.serverVersion,
      machine,
      videoStandard,
      target: request.target,
      frames: framesAdvanced,
      totalCycles,
      profiledCycles,
      framesRequested: request.frames,
      warmupFrames: request.warmupFrames,
      methodRequested: request.method,
      methodUsed,
      attributionMethod,
      sampleCount,
      coverage,
      routines,
      ...(irqAttribution !== undefined ? { irqAttribution } : {}),
      ...(methodUsed === 'vice' ? { viceContext: viceContext ?? [] } : {}),
      ...(perFrame !== undefined ? { perFrame } : {}),
      ...(coverageNote !== undefined ? { coverageNote } : {}),
      warnings: finalWarnings,
      timedOut: status === 'timeout',
      error
    }
  } finally {
    if (preparedSnapshot !== undefined) {
      preparedSnapshot.cleanup()
    }
  }
}

function pushFinal(list: string[], warning: string): void {
  if (warning.trim() === '' || list.includes(warning)) return
  list.push(warning)
}
