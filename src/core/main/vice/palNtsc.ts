// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { BuildIdentity, BuildResult, MachineId } from '../../shared/types'
import type { ArtifactStore } from './artifacts'
import { readBuildManifest, verifyBuildArtifact } from './buildStore'
import type { CheckpointOptions, ViceRegisterMap } from './client'
import { rasterCondition } from './conditions'
import {
  createOwnedCheckpoint,
  deleteOwnedCheckpoint,
  supportsRunToEntry,
  type InternalCheckpointOwner
} from './checkpoints'
import type { TimingSnapshot } from './control'
import { diffPng, type DiffResult } from './diff'
import { FrameStepper, type FrameHost, type FrameStop } from './frames'
import {
  frameBoundaryFor,
  machineProfile,
  type MachineProfile,
  type VideoStandard
} from './machineProfiles'
import {
  palNtscTiming,
  resolveGameTickForStandard,
  resolvePalNtscFrames,
  resolvePalNtscGameTicks,
  standardTiming,
  type GameTickMeasurementMethod,
  type PalNtscCommon,
  type PalNtscMode,
  type PalNtscOptions,
  type PalNtscRequested,
  type PalNtscResolvedSource,
  type PalNtscTiming,
  type ResolvedGameTick,
  type ResolvedPalNtscGameTicks
} from './palNtscModes'
import type { StopInfo, ViceSessionStartOptions } from './session'

export {
  DEFAULT_MAX_GAME_FRAMES,
  DEFAULT_PAL_NTSC_FRAMES,
  MAX_GAME_TICKS,
  MAX_PAL_NTSC_FRAMES,
  MIN_GAME_TICKS,
  MIN_PAL_NTSC_FRAMES,
  memoryWriteMatches,
  memoryWriteTickCondition,
  palNtscFramesForSeconds,
  palNtscTiming,
  resolveGameTickForStandard,
  resolvePalNtscFrames,
  resolvePalNtscGameTicks,
  standardTiming
} from './palNtscModes'
export type {
  GameTickCheckpointSpec,
  GameTickMeasurementMethod,
  PalNtscCommon,
  PalNtscMode,
  PalNtscOptions,
  PalNtscRequested,
  PalNtscResolvedSource,
  PalNtscSource,
  PalNtscTiming,
  ResolvedGameTick,
  ResolvedPalNtscGameTicks
} from './palNtscModes'

/** The largest number of memory ranges the comparison reads from one standard. */
export const MAX_COMPARE_RANGES = 16
/** The largest inclusive byte span of one compare range. */
export const MAX_COMPARE_RANGE_BYTES = 4096

export interface StandardRunResult {
  standard: VideoStandard
  ok: boolean
  error?: string
  frames?: number
  elapsedSeconds?: number
  cycles?: number
  position?: TimingSnapshot
  registers?: ViceRegisterMap
  screenshot?: Buffer
  memory?: Record<string, string>
  gameTicks?: number
  gameTicksPerSecond?: number
  measurementMethod?: GameTickMeasurementMethod
}

export type PalNtscResultTiming = Partial<PalNtscTiming>

export interface PalNtscResult {
  experimental: true
  mode: PalNtscMode
  requested: PalNtscRequested
  pal: StandardRunResult
  ntsc: StandardRunResult
  diff?: DiffResult
  timing: PalNtscResultTiming
  memoryRanges: Array<{ start: number; end: number }>
  warnings: string[]
  build?: BuildIdentity
  sourceResolved?: PalNtscResolvedSource
  primaryBuild?: BuildIdentity
}

/** One inclusive memory range selected for comparison. */
export type PalNtscCompareRange = { start: number; end: number }

/** The slice of `ViceSession` a short-lived comparison instance needs. */
export interface PalNtscSession {
  /**
   * The entry execution checkpoint `start()` armed from `breakpointAddr`, if
   * any. It is required for the monitor-load/READY/SYS handshake but must be
   * dropped before frame stepping.
   */
  readonly checkpoint?: number
  start(options: ViceSessionStartOptions): Promise<void>
  stop(): Promise<void>
  registers(): Promise<ViceRegisterMap>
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
  step(): Promise<void>
  refreshScreenshot(options?: { crop?: 'legacy' | 'standard' }): Promise<string>
  readMemory(start: number, end: number, io?: boolean): Promise<number[]>
}

/** Everything the coordinator needs from the primary session's last start. */
export interface PalNtscRequest {
  machine: MachineId
  /** Immutable, hash-verified PRG copy used by both temporary sessions. */
  prgPath: string
  runAddress?: number
  breakpointAddr?: number
  model?: string
  /** Legacy field kept for compatibility; ranges always derive from prgPath. */
  lastBuildPrg?: string
  /** Verified identity of the target build. */
  build?: BuildIdentity
  /** Artifact store used to re-verify the target identity in each temp session. */
  buildStore?: ArtifactStore
  /** Verified labels of the target build, used to resolve pc tick symbols. */
  labels?: Record<string, number>
  sourceResolved?: PalNtscResolvedSource
  primaryBuild?: BuildIdentity
}

/** Injection seams for the coordinator; tests supply fakes here. */
export interface PalNtscDeps {
  createSession: () => PalNtscSession
  readPrg: (path: string) => Buffer
}

/** Inputs for resolving one verified comparison target from session state. */
export type PalNtscTargetOptions = Pick<PalNtscCommon, 'source' | 'buildId' | 'requireRunningMatch'>

export interface PalNtscResolverContext {
  store: ArtifactStore
  primary: {
    live: boolean
    runningBuild?: BuildIdentity
  }
  lastBuild?: BuildResult
}

export interface ResolvedPalNtscTarget {
  identity: BuildIdentity
  prgPath: string
  labels: Record<string, number>
  machine: MachineId
  runAddress?: number
  breakpointAddr?: number
  sourceResolved: PalNtscResolvedSource
  primaryBuild?: BuildIdentity
  warnings: string[]
}

const SUPPORTED_MACHINES: ReadonlySet<MachineId> = new Set(['c64', 'c128'])
const PNG_DATA_URL_PREFIX = 'data:image/png;base64,'
/** The floor for one standard's overall frame budget. */
const FRAME_STOP_TIMEOUT_MS = 10_000
/** Headroom over the expected wall time so a slow host still finishes. */
const FRAME_BUDGET_FACTOR = 2
/** Alignment, screenshots and memory reads share this margin with the frames. */
const FRAME_BUDGET_MARGIN_MS = 10_000
/**
 * Cap the deadline per standard; both standards may take up to ~240 s total of
 * run budget, plus a bounded 10 s cleanup grace each on timeout/failure.
 */
const MAX_FRAME_BUDGET_MS = 120_000
/** Shared bounded grace for checkpoint cleanup and stopping a temp session. */
const CLEANUP_GRACE_MS = 10_000
/** Reserve part of that grace so `stop()` is always initiated within the bound. */
const CLEANUP_STOP_RESERVE_MS = 1_000

export const UNSUPPORTED_MACHINE_MESSAGE =
  'PAL/NTSC comparison is only supported on C64 and C128 because other machines do not share the VIC-II PAL/NTSC model.'
const NO_BUILD_MESSAGE =
  'PAL/NTSC comparison needs a successful build; build the project and start it once before retrying.'
const NO_LAST_BUILD_PRG_MESSAGE =
  'The last build produced no PRG, so rebuild the project before calling pal_ntsc_test.'
const RANGE_COUNT_MESSAGE = `PAL/NTSC comparison accepts at most ${MAX_COMPARE_RANGES} compare ranges.`
const RANGE_BYTES_MESSAGE = `One PAL/NTSC compare range may cover at most ${MAX_COMPARE_RANGE_BYTES} bytes.`
const RANGE_ORDER_MESSAGE =
  'PAL/NTSC compare ranges must use integers with 0 <= start <= end <= $ffff.'
const VIC_MODEL_WARNING =
  'PAL and NTSC use different VIC-II models and timing, so raster, cycle and sprite behaviour can differ.'
const COLD_START_WARNING =
  'Each standard starts a fresh emulator, so only programs that behave deterministically from a cold start produce a meaningful comparison.'
const DERIVED_CYCLES_WARNING =
  'Cycle counts are derived from the deterministic frame counter and VIC-II raster geometry because the temporary sessions run without the text monitor; they count elapsed cycles from the first aligned frame boundary.'

type Range = PalNtscCompareRange

interface RangePlan {
  ranges: Range[]
  warnings: string[]
}

export type StandardFailure =
  | 'run'
  | 'memory-range'
  | 'tick-contract'
  | 'game-tick-max-frames'
  | 'game-tick-timeout'
  | 'game-tick-stop'

export interface StandardOutcome {
  result: StandardRunResult
  failure?: StandardFailure
}

class GameTickFailureError extends Error {
  constructor(
    message: string,
    readonly failure: StandardFailure
  ) {
    super(message)
    this.name = 'GameTickFailureError'
  }
}

class CleanupTimeoutError extends Error {
  constructor() {
    super('Cleanup timed out.')
    this.name = 'CleanupTimeoutError'
  }
}

function formatAddress(address: number): string {
  return `$${address.toString(16).padStart(4, '0')}`
}

function formatRange(range: Range): string {
  return `${formatAddress(range.start)}-${formatAddress(range.end)}`
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Keep every user-facing failure to one actionable English sentence. */
function sentence(message: string): string {
  const trimmed = message.trim()
  if (trimmed === '') return 'The PAL/NTSC comparison failed; retry it after checking the emulator.'
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`
}

function standardError(standard: VideoStandard, error: unknown): string {
  const raw = errorMessage(error)
  if (raw.startsWith(`The ${standard} `)) return sentence(raw)
  return sentence(`The ${standard} run failed: ${raw}`)
}

function rangeError(standard: VideoStandard, range: Range, reason: 'outside' | 'size'): string {
  if (reason === 'size') {
    return (
      `The ${standard} compare range ${formatRange(range)} is larger than ` +
      `${MAX_COMPARE_RANGE_BYTES} bytes; shorten it.`
    )
  }
  return (
    `The ${standard} compare range ${formatRange(range)} is outside the RAM address ` +
    'space; use addresses from $0000 to $ffff with start <= end.'
  )
}

/**
 * Split an inclusive PRG load range into the first 16 contiguous chunks of at
 * most 4096 bytes. Chunks are clipped to `$ffff` so every default range is
 * readable; a larger program still produces the "only first 16" warning.
 */
export function defaultCompareRanges(prg: Buffer): RangePlan {
  if (prg.length < 3) {
    throw new Error('The built PRG has no payload; rebuild the program and try again.')
  }

  const loadAddress = prg[0] | (prg[1] << 8)
  const payloadLength = prg.length - 2
  const endAddress = loadAddress + payloadLength - 1
  const totalRanges = Math.ceil(payloadLength / MAX_COMPARE_RANGE_BYTES)
  const ranges: Range[] = []

  for (let index = 0; index < Math.min(totalRanges, MAX_COMPARE_RANGES); index += 1) {
    const start = loadAddress + index * MAX_COMPARE_RANGE_BYTES
    if (start > 0xffff) break
    const end = Math.min(start + MAX_COMPARE_RANGE_BYTES - 1, endAddress, 0xffff)
    ranges.push({ start, end })
  }

  const warnings =
    totalRanges > MAX_COMPARE_RANGES
      ? [
          `The program needs ${totalRanges} compare ranges; only the first ` +
            `${MAX_COMPARE_RANGES} were compared.`
        ]
      : []
  return { ranges, warnings }
}

function validateRangeShape(range: Range): string | undefined {
  if (
    !Number.isInteger(range.start) ||
    !Number.isInteger(range.end) ||
    range.start < 0 ||
    range.end > 0xffff ||
    range.start > range.end
  ) {
    return RANGE_ORDER_MESSAGE
  }
  if (range.end - range.start + 1 > MAX_COMPARE_RANGE_BYTES) {
    return RANGE_BYTES_MESSAGE
  }
  return undefined
}

function rangeInRam(standard: VideoStandard, range: Range): string | undefined {
  const shape = validateRangeShape(range)
  if (shape === RANGE_ORDER_MESSAGE) return rangeError(standard, range, 'outside')
  if (shape === RANGE_BYTES_MESSAGE) return rangeError(standard, range, 'size')
  return undefined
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

function verifyConveniencePrg(path: string, identity: BuildIdentity): void {
  let bytes: Buffer
  try {
    bytes = readFileSync(path)
  } catch (error) {
    throw new Error(
      `Could not read the built PRG at "${path}" to verify build "${identity.buildId}"; rebuild the project before calling pal_ntsc_test.`,
      { cause: error }
    )
  }
  const digest = createHash('sha256').update(bytes).digest('hex')
  if (bytes.length !== identity.prgBytes || digest !== identity.prgSha256) {
    throw new Error(
      `The built PRG at "${path}" does not match build "${identity.buildId}" (hash mismatch); rebuild the project before calling pal_ntsc_test.`
    )
  }
}

async function resolveRunningTarget(
  context: PalNtscResolverContext
): Promise<ResolvedPalNtscTarget> {
  if (!context.primary.live) {
    throw new Error(
      "source 'running' requires a live primary session with a verified build identity; call run or start first."
    )
  }
  const identity = context.primary.runningBuild
  if (!identity) {
    throw new Error(
      'The live primary session has no verified build identity; restart it with run or start using the current server.'
    )
  }
  const verified = await verifyStoredTarget(context.store, identity)
  const entry = entryAddressFor(identity, verified.labels)
  return {
    identity,
    prgPath: verified.prgPath,
    labels: verified.labels,
    machine: identity.machine,
    ...(entry !== undefined ? { runAddress: entry, breakpointAddr: entry } : {}),
    sourceResolved: 'running',
    warnings: []
  }
}

async function resolveLastBuildTarget(
  context: PalNtscResolverContext
): Promise<ResolvedPalNtscTarget> {
  const lastBuild = context.lastBuild
  if (!lastBuild || !lastBuild.ok) {
    throw new Error(
      "source 'last_build' requires a successful last build with a build identity; build the project first."
    )
  }
  const identity = lastBuild.artifacts.build
  if (!identity) {
    throw new Error(
      'The last build has no verified build identity; rebuild the project with the current server before calling pal_ntsc_test.'
    )
  }
  const verified = await verifyStoredTarget(context.store, identity)
  const conveniencePath = lastBuild.artifacts.prg
  if (conveniencePath !== undefined) verifyConveniencePrg(conveniencePath, identity)
  const entry = entryAddressFor(identity, verified.labels)
  return {
    identity,
    prgPath: verified.prgPath,
    labels: verified.labels,
    machine: identity.machine,
    ...(entry !== undefined ? { runAddress: entry, breakpointAddr: entry } : {}),
    sourceResolved: 'last_build',
    warnings: []
  }
}

async function resolveBuildIdTarget(
  context: PalNtscResolverContext,
  buildId: string | undefined
): Promise<ResolvedPalNtscTarget> {
  if (buildId === undefined || buildId.trim() === '') {
    throw new Error(
      "source 'build_id' requires buildId; pass the build ID from a previous build or the builds/ store."
    )
  }
  let identity: BuildIdentity
  try {
    identity = await readBuildManifest(context.store, buildId)
  } catch (error) {
    throw new Error(sentence(errorMessage(error)), { cause: error })
  }
  const verified = await verifyStoredTarget(context.store, identity)
  const entry = entryAddressFor(identity, verified.labels)
  return {
    identity,
    prgPath: verified.prgPath,
    labels: verified.labels,
    machine: identity.machine,
    ...(entry !== undefined ? { runAddress: entry, breakpointAddr: entry } : {}),
    sourceResolved: 'build_id',
    warnings: []
  }
}

function applyPrimaryMatch(
  target: ResolvedPalNtscTarget,
  context: PalNtscResolverContext,
  requireRunningMatch: boolean
): ResolvedPalNtscTarget {
  const primaryBuild = context.primary.live ? context.primary.runningBuild : undefined
  if (!primaryBuild || primaryBuild.buildId === target.identity.buildId) return target
  if (requireRunningMatch) {
    throw new Error(
      `The selected build "${target.identity.buildId}" does not match the running primary build "${primaryBuild.buildId}"; stop the primary session or pass requireRunningMatch: false to compare it anyway.`
    )
  }
  return {
    ...target,
    primaryBuild,
    warnings: [
      ...target.warnings,
      `The selected build "${target.identity.buildId}" differs from the running primary build "${primaryBuild.buildId}"; the temporary sessions use the selected build.`
    ]
  }
}

/** Resolve exactly one verified build target for PAL/NTSC comparison. */
export async function resolvePalNtscTarget(
  options: PalNtscTargetOptions,
  context: PalNtscResolverContext
): Promise<ResolvedPalNtscTarget> {
  const source = options.source ?? 'auto'
  const requireRunningMatch = options.requireRunningMatch === true

  if (source === 'running') return resolveRunningTarget(context)
  if (source === 'last_build') {
    return applyPrimaryMatch(await resolveLastBuildTarget(context), context, requireRunningMatch)
  }
  if (source === 'build_id') {
    return applyPrimaryMatch(
      await resolveBuildIdTarget(context, options.buildId),
      context,
      requireRunningMatch
    )
  }
  if (source !== 'auto') {
    throw new Error("PAL/NTSC source must be 'auto', 'running', 'last_build' or 'build_id'.")
  }

  if (context.primary.live && context.primary.runningBuild) {
    const target = await resolveRunningTarget(context)
    const lastIdentity =
      context.lastBuild?.ok === true ? context.lastBuild.artifacts.build : undefined
    if (lastIdentity && lastIdentity.buildId !== target.identity.buildId) {
      return {
        ...target,
        primaryBuild: target.identity,
        warnings: [
          ...target.warnings,
          `The running primary build "${target.identity.buildId}" differs from the last build "${lastIdentity.buildId}"; the temporary sessions use the running primary build.`
        ]
      }
    }
    return target
  }
  return resolveLastBuildTarget(context)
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

/**
 * One standard's overall frame budget. The stepper's 10 s per-stop default
 * cannot cover long runs (3600 PAL frames take about 72 s), so scale the
 * deadline with the actual frame count and refresh rate, keep the 10 s floor
 * for short runs and cap each standard at 120 s so a wedged emulator still
 * fails in bounded time (both standards together are capped at ~240 s of run
 * budget, plus a bounded 10 s cleanup grace each).
 */
export function frameStopBudgetMs(frames: number, refreshHz: number | null): number {
  const expectedMs =
    refreshHz !== null && refreshHz > 0 ? Math.ceil((frames / refreshHz) * 1000) : 0
  const budget = expectedMs * FRAME_BUDGET_FACTOR + FRAME_BUDGET_MARGIN_MS
  return Math.min(MAX_FRAME_BUDGET_MS, Math.max(FRAME_STOP_TIMEOUT_MS, budget))
}

/**
 * Derive a deterministic cycle count when the stopwatch is unavailable. The
 * frame counter supplies whole frames from the first aligned boundary, and the
 * final raster registers supply the offset inside the current frame. Cycles are
 * elapsed from that boundary: the boundary line itself contributes zero, and a
 * register read from before the boundary wraps into the previous frame.
 */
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

/**
 * Build the stop position with the same formula as `derivedCycles`:
 * `cycles = frame * cyclesPerFrame + offset from boundaryLine`, where the
 * boundary line contributes zero and a raster line before the boundary wraps
 * into the previous frame. `equal_game_ticks` reports `frames` with a minimum
 * of 1 (including ticks that complete before the first frame boundary), so
 * `position.cycles` differs from the whole-frame `cycles` field by the stop
 * raster offset from boundary line 250 and can approach one full frame.
 */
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

function decodeScreenshotPng(dataUrl: string): Buffer {
  if (!dataUrl.startsWith(PNG_DATA_URL_PREFIX)) {
    throw new Error('VICE did not return a PNG screenshot data URL.')
  }
  return Buffer.from(dataUrl.slice(PNG_DATA_URL_PREFIX.length), 'base64')
}

function toHex(bytes: readonly number[]): string {
  return bytes.map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

function rangeKey(range: Range): string {
  return formatRange(range)
}

/**
 * Build the local frame host used by `FrameStepper`. Timing is register-based:
 * the text monitor is deliberately disabled, so no stopwatch or text command is
 * ever issued by a comparison session.
 */
function createFrameHost(
  session: PalNtscSession,
  profile: MachineProfile,
  boundaryLine: number,
  frameCounter: () => number
): FrameHost {
  return {
    timing: async () => {
      const registers = await session.registers()
      return timingSnapshot(profile, frameCounter(), boundaryLine, registers)
    },
    createBoundaryCheckpoint: () =>
      createOwnedCheckpoint(
        session,
        'pal',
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
    setBoundary: async (checkpoint, line) => {
      await session.setCondition(checkpoint, rasterCondition(line))
    },
    resumeAndWait: async (timeoutMs): Promise<FrameStop> => {
      const stop = await resumeAndWait(session, timeoutMs)
      return {
        pc: stop.pc,
        ...(stop.checkpoint !== undefined ? { checkpoint: stop.checkpoint } : {}),
        registers: stop.registers
      }
    },
    deleteCheckpoint: (checkpoint) => deleteOwnedCheckpoint(session, 'pal', checkpoint),
    stepInstruction: () => session.step(),
    halt: async () => {
      await session.registers()
    }
  }
}

async function runStandard(
  deps: PalNtscDeps,
  request: PalNtscRequest,
  standard: VideoStandard,
  frames: number,
  ranges: Range[]
): Promise<StandardOutcome> {
  const invalid = ranges
    .map((range) => rangeInRam(standard, range))
    .find((message) => message !== undefined)
  if (invalid !== undefined) {
    return {
      result: { standard, ok: false, error: invalid },
      failure: 'memory-range'
    }
  }

  let session: PalNtscSession | undefined
  try {
    session = deps.createSession()
    const profile = machineProfile(request.machine, standard)
    const boundaryLine = frameBoundaryFor(profile)

    await session.start({
      machine: request.machine,
      prgPath: request.prgPath,
      headless: true,
      textMonitor: false,
      videoStandard: standard === 'PAL' ? 'pal' : 'ntsc',
      crop: 'standard',
      ...(request.build !== undefined ? { build: request.build } : {}),
      ...(request.buildStore !== undefined ? { buildStore: request.buildStore } : {}),
      ...(request.runAddress !== undefined ? { runAddress: request.runAddress } : {}),
      ...(request.breakpointAddr !== undefined ? { breakpointAddr: request.breakpointAddr } : {}),
      ...(request.model !== undefined ? { model: request.model } : {})
    })

    // start() arms the primary session's entry breakpoint from breakpointAddr.
    // The temporary session inherits it for the same monitor-load/READY/SYS
    // handshake, but it must not survive into frame stepping: the first resume
    // would stop at the entry and look like a foreign checkpoint won the race.
    const entryCheckpoint = session.checkpoint
    if (entryCheckpoint !== undefined) {
      if (supportsRunToEntry(session)) {
        await session.runToEntry(10_000)
      } else {
        await deleteOwnedCheckpoint(session, 'entry', entryCheckpoint)
      }
    }

    const stepperRef: { current?: FrameStepper } = {}
    const host = createFrameHost(
      session,
      profile,
      boundaryLine,
      () => stepperRef.current?.frame ?? 0
    )
    const stepper = new FrameStepper(host)
    stepperRef.current = stepper
    stepper.reset(boundaryLine)

    const advance = await stepper.advance({
      count: frames,
      align: true,
      resume: false,
      timeoutMs: frameStopBudgetMs(frames, profile.refreshHz)
    })
    if (!advance.completed || advance.framesAdvanced !== frames) {
      throw new Error(
        `The ${standard} run advanced ${advance.framesAdvanced} of ${frames} frames ` +
          'before stopping unexpectedly; retry the comparison.'
      )
    }

    const registers = await session.registers()
    const position = timingSnapshot(profile, stepper.frame, boundaryLine, registers)
    const timing = standardTiming(standard, frames, request.machine)
    const screenshot = decodeScreenshotPng(await session.refreshScreenshot({ crop: 'standard' }))

    const memory: Record<string, string> = {}
    for (const range of ranges) {
      const bytes = await session.readMemory(range.start, range.end)
      memory[rangeKey(range)] = toHex(bytes)
    }

    return {
      result: {
        standard,
        ok: true,
        frames: timing.frames,
        elapsedSeconds: timing.elapsedSeconds,
        cycles: timing.cycles,
        position,
        registers,
        screenshot,
        ...(ranges.length > 0 ? { memory } : {})
      }
    }
  } catch (error) {
    return {
      result: { standard, ok: false, error: standardError(standard, error) },
      failure: 'run'
    }
  } finally {
    if (session !== undefined) {
      try {
        await session.stop()
      } catch {
        // Teardown is best effort: the original result or failure wins.
      }
    }
  }
}

function resolveRanges(
  request: PalNtscRequest,
  options: PalNtscOptions,
  deps: PalNtscDeps,
  warnings: string[]
): Range[] {
  if (options.compareMemory !== undefined) {
    if (options.compareMemory.length > MAX_COMPARE_RANGES) throw new Error(RANGE_COUNT_MESSAGE)
    for (const range of options.compareMemory) {
      if (
        !Number.isInteger(range.start) ||
        !Number.isInteger(range.end) ||
        range.start < 0 ||
        range.start > range.end
      ) {
        throw new Error(RANGE_ORDER_MESSAGE)
      }
      if (range.end - range.start + 1 > MAX_COMPARE_RANGE_BYTES) {
        throw new Error(RANGE_BYTES_MESSAGE)
      }
    }
    // An end past $ffff is deliberately not rejected here: it is reported as
    // a per-standard RAM error by runStandard, not a whole-tool failure.
    return options.compareMemory.map((range) => ({ ...range }))
  }

  const rangesPrgPath = request.prgPath || request.lastBuildPrg
  if (rangesPrgPath === undefined || rangesPrgPath === '') throw new Error(NO_BUILD_MESSAGE)
  let prg: Buffer
  try {
    prg = deps.readPrg(rangesPrgPath)
  } catch (error) {
    throw new Error(
      `Could not read the built PRG ${rangesPrgPath} (${errorMessage(error)}); rebuild it and try again.`,
      { cause: error }
    )
  }
  if (prg.length < 3) throw new Error(NO_LAST_BUILD_PRG_MESSAGE)

  const plan = defaultCompareRanges(prg)
  warnings.push(...plan.warnings)
  return plan.ranges
}

const GAME_TICK_TIMING_WARNING =
  'Game ticks are counted with VICE checkpoint stops; frames count completed frame-boundary crossings after program entry with a minimum of 1, and elapsed seconds/cycles derive from that frame count.'
const STOP_TIMEOUT_PATTERN = /VICE did not stop within \d+ ms\./

function isStopTimeout(error: unknown): error is Error {
  return error instanceof Error && STOP_TIMEOUT_PATTERN.test(error.message)
}

function gameTickTimeoutError(
  standard: VideoStandard,
  budgetMs: number,
  detail: string
): GameTickFailureError {
  return new GameTickFailureError(
    `The ${standard} equal_game_ticks run timed out after ${budgetMs} ms while ${detail}; increase maxFrames or simplify the game loop.`,
    'game-tick-timeout'
  )
}

function remainingBudget(
  deadline: number,
  standard: VideoStandard,
  budgetMs: number,
  detail: string
): number {
  const left = deadline - Date.now()
  if (left <= 0) throw gameTickTimeoutError(standard, budgetMs, detail)
  return left
}

/**
 * Check the remaining wall budget before invoking a session operation, then
 * bound its await. The thunk keeps monitor commands from being issued after the
 * deadline; the early catch keeps late rejections from becoming unhandled.
 */
async function awaitWithinDeadline<T>(
  operation: () => Promise<T>,
  deadline: number,
  standard: VideoStandard,
  budgetMs: number,
  detail: string
): Promise<T> {
  const left = remainingBudget(deadline, standard, budgetMs, detail)
  const promise = operation()
  promise.catch(() => undefined)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(gameTickTimeoutError(standard, budgetMs, detail)),
          Math.max(1, Math.ceil(left))
        )
      })
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function awaitWithinTimeout<T>(timeoutMs: number, operation: () => Promise<T>): Promise<T> {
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

function roundRate(value: number): number {
  return Math.round((value + Number.EPSILON) * 1_000_000) / 1_000_000
}

/**
 * Resume and wait for the next stop within one deadline. `run()` is raced as
 * well as the stop wait so a hung resume can neither wedge the run nor leak an
 * unhandled rejection when it settles later.
 */
async function resumeAndWait(session: PalNtscSession, timeoutMs: number): Promise<StopInfo> {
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
    // Keep the existing ordering (run reply, then stop result) while also
    // failing promptly if the stop wait rejects or either side hangs.
    await Promise.race([running, stopRejection, deadline])
    return await Promise.race([stopped, deadline])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    running.catch(() => undefined)
    stopped.catch(() => undefined)
    stopRejection.catch(() => undefined)
  }
}

/**
 * Resume a fresh session from the BASIC READY state through the monitor-load
 * readyAndSys handshake and stop at the inherited entry checkpoint. VICE emits
 * a monitor-induced stop while readyAndSys polls; that startup stop is consumed
 * only here, before tick counting, while a next wait is already armed so the
 * entry checkpoint cannot be missed.
 */
async function waitForEntryStop(
  session: PalNtscSession,
  entryCheckpoint: number,
  deadline: number,
  standard: VideoStandard,
  budgetMs: number
): Promise<void> {
  const remaining = (): number => {
    const left = deadline - Date.now()
    if (left <= 0) throw gameTickTimeoutError(standard, budgetMs, 'waiting for the program entry')
    return left
  }
  const timeoutError = (): Error =>
    gameTickTimeoutError(standard, budgetMs, 'waiting for the program entry')
  const bounded = async <T>(promise: Promise<T>): Promise<T> => {
    promise.catch(() => undefined)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(timeoutError()), Math.max(1, Math.ceil(remaining())))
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
    currentWait = session.waitForStop(remaining())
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
        currentWait = session.waitForStop(remaining())
        currentWait.catch(() => undefined)
        continue
      }
      throw new GameTickFailureError(
        `The ${standard} equal_game_ticks run saw an unexpected stop before the program entry (PC $${stop.pc.toString(16).padStart(4, '0')}); remove other breakpoints and retry.`,
        'game-tick-stop'
      )
    }
  } catch (error) {
    currentWait?.catch(() => undefined)
    runTracked?.catch(() => undefined)
    runFailure?.catch(() => undefined)
    if (error instanceof GameTickFailureError) throw error
    if (isStopTimeout(error)) {
      throw gameTickTimeoutError(standard, budgetMs, 'waiting for the program entry')
    }
    throw error
  }
}

/**
 * Count one standard's exact game tick events with VICE checkpoints and stop
 * at the event completing gameTicks. Every created checkpoint is explicitly
 * deleted before the temporary session is stopped.
 */
export async function countGameTicks(
  deps: PalNtscDeps,
  request: PalNtscRequest,
  standard: VideoStandard,
  game: ResolvedPalNtscGameTicks,
  ranges: Range[]
): Promise<StandardOutcome> {
  const invalid = ranges
    .map((range) => rangeInRam(standard, range))
    .find((message) => message !== undefined)
  if (invalid !== undefined) {
    return {
      result: { standard, ok: false, error: invalid },
      failure: 'memory-range'
    }
  }

  let resolved: ResolvedGameTick
  try {
    resolved = resolveGameTickForStandard(game.requested.tick, request.labels, standard)
  } catch (error) {
    return {
      result: { standard, ok: false, error: standardError(standard, error) },
      failure: 'tick-contract'
    }
  }

  let session: PalNtscSession | undefined
  const toDelete = new Map<number, InternalCheckpointOwner>()
  let success: StandardRunResult | undefined
  let failure: { error: GameTickFailureError; failure: StandardFailure } | undefined
  let cleanupFailure: GameTickFailureError | undefined
  let budgetMs = 0
  let deadline = Number.POSITIVE_INFINITY

  try {
    session = deps.createSession()
    const profile = machineProfile(request.machine, standard)
    const boundaryLine = frameBoundaryFor(profile)
    budgetMs = frameStopBudgetMs(game.maxFrames, profile.refreshHz)
    deadline = Date.now() + budgetMs

    const runAddress = request.runAddress
    let breakpointAddr = request.breakpointAddr
    let syntheticEntry = false
    if (runAddress !== undefined && breakpointAddr === undefined) breakpointAddr = runAddress
    if (breakpointAddr === undefined && runAddress === undefined && request.machine === 'c64') {
      // A BASIC PRG has no machine-code entry; force monitor-load so the CPU
      // stays halted at READY until tick checkpoints are armed before RUN.
      breakpointAddr = 0x0000
      syntheticEntry = true
    }

    await awaitWithinDeadline(
      () =>
        session!.start({
          machine: request.machine,
          prgPath: request.prgPath,
          headless: true,
          textMonitor: false,
          videoStandard: standard === 'PAL' ? 'pal' : 'ntsc',
          crop: 'standard',
          ...(request.build !== undefined ? { build: request.build } : {}),
          ...(request.buildStore !== undefined ? { buildStore: request.buildStore } : {}),
          ...(runAddress !== undefined ? { runAddress } : {}),
          ...(breakpointAddr !== undefined ? { breakpointAddr } : {}),
          ...(request.model !== undefined ? { model: request.model } : {})
        }),
      deadline,
      standard,
      budgetMs,
      'starting the temporary emulator'
    )

    const entryCheckpoint = session.checkpoint
    if (entryCheckpoint !== undefined) toDelete.set(entryCheckpoint, 'entry')
    if (entryCheckpoint !== undefined) {
      if (!syntheticEntry && breakpointAddr !== undefined && supportsRunToEntry(session!)) {
        try {
          await awaitWithinDeadline(
            () => session!.runToEntry!(Math.max(1, deadline - Date.now())),
            deadline,
            standard,
            budgetMs,
            'waiting for the program entry'
          )
        } finally {
          // runToEntry owns entry cleanup on both success and failure.
          toDelete.delete(entryCheckpoint)
        }
      } else {
        if (!syntheticEntry && breakpointAddr !== undefined) {
          await waitForEntryStop(session, entryCheckpoint, deadline, standard, budgetMs)
        }
        await awaitWithinDeadline(
          () => deleteOwnedCheckpoint(session!, 'entry', entryCheckpoint),
          deadline,
          standard,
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
            pending = createOwnedCheckpoint(session!, 'pal', options, { rearmable: true })
            return pending
          },
          deadline,
          standard,
          budgetMs,
          detail
        )
        toDelete.set(id, 'pal')
        return id
      } catch (error) {
        if (
          pending !== undefined &&
          error instanceof GameTickFailureError &&
          error.failure === 'game-tick-timeout'
        ) {
          // VICE may still answer after the deadline; delete the late checkpoint
          // as soon as its id arrives instead of leaking it.
          void pending.then(
            async (lateId) => {
              try {
                await deleteOwnedCheckpoint(session!, 'pal', lateId)
              } catch {
                // The stopped temporary session already drops the checkpoint.
              }
            },
            () => undefined
          )
        }
        throw error
      }
    }

    const tickCheckpoints = new Set<number>()
    for (const spec of resolved.checkpoints) {
      const id = await createCheckpoint(
        {
          start: spec.start,
          end: spec.end,
          operation: spec.operation,
          stop: true,
          enabled: true,
          temporary: false
        },
        'arming tick checkpoints'
      )
      tickCheckpoints.add(id)
      if (spec.condition !== undefined) {
        await awaitWithinDeadline(
          () => session!.setCondition(id, spec.condition!),
          deadline,
          standard,
          budgetMs,
          'arming tick checkpoint conditions'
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
      standard,
      budgetMs,
      'arming the frame condition'
    )

    let framePhase: 'before' | 'at' = 'before'
    let framesCrossed = 0
    let ticks = 0
    let lastStopSignature: string | undefined

    while (ticks < game.gameTicks) {
      const left = remainingBudget(
        deadline,
        standard,
        budgetMs,
        `waiting for game tick ${ticks + 1}`
      )
      let stop: StopInfo
      try {
        stop = await resumeAndWait(session, left)
      } catch (error) {
        if (isStopTimeout(error)) {
          throw gameTickTimeoutError(standard, budgetMs, `waiting for game tick ${ticks + 1}`)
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
        throw new GameTickFailureError(
          `The ${standard} equal_game_ticks run saw a duplicate stop at PC $${stop.pc.toString(16).padStart(4, '0')} without any progress; retry the comparison.`,
          'game-tick-stop'
        )
      }
      lastStopSignature = signature

      if (stop.checkpoint === undefined) {
        throw new GameTickFailureError(
          `The ${standard} equal_game_ticks run saw an unexpected stop at PC $${stop.pc.toString(16).padStart(4, '0')} without a checkpoint; remove other breakpoints and retry.`,
          'game-tick-stop'
        )
      }
      if (tickCheckpoints.has(stop.checkpoint)) {
        ticks += 1
        if (ticks >= game.gameTicks) break
        continue
      }
      if (stop.checkpoint === frameCheckpoint) {
        if (framePhase === 'before') {
          framePhase = 'at'
          await awaitWithinDeadline(
            () => session!.setCondition(frameCheckpoint, rasterCondition(boundaryLine)),
            deadline,
            standard,
            budgetMs,
            `waiting for game tick ${ticks + 1}`
          )
          continue
        }
        framePhase = 'before'
        framesCrossed += 1
        if (framesCrossed >= game.maxFrames) {
          throw new GameTickFailureError(
            `The ${standard} equal_game_ticks run did not reach ${game.gameTicks} game ticks within maxFrames=${game.maxFrames}; increase maxFrames or shorten the game loop.`,
            'game-tick-max-frames'
          )
        }
        await awaitWithinDeadline(
          () => session!.setCondition(frameCheckpoint, rasterCondition(boundaryLine - 1)),
          deadline,
          standard,
          budgetMs,
          `waiting for game tick ${ticks + 1}`
        )
        continue
      }
      throw new GameTickFailureError(
        `The ${standard} equal_game_ticks run saw an unexpected stop at checkpoint ${stop.checkpoint} (PC $${stop.pc.toString(16).padStart(4, '0')}); remove other breakpoints and retry.`,
        'game-tick-stop'
      )
    }

    const registers = await awaitWithinDeadline(
      () => session!.registers(),
      deadline,
      standard,
      budgetMs,
      'reading final registers'
    )
    const frames = framesCrossed > 0 ? framesCrossed : 1
    const timing = standardTiming(standard, frames, request.machine)
    const position = timingSnapshot(profile, frames, boundaryLine, registers)
    const screenshot = decodeScreenshotPng(
      await awaitWithinDeadline(
        () => session!.refreshScreenshot({ crop: 'standard' }),
        deadline,
        standard,
        budgetMs,
        'capturing the final screenshot'
      )
    )
    const memory: Record<string, string> = {}
    for (const range of ranges) {
      const bytes = await awaitWithinDeadline(
        () => session!.readMemory(range.start, range.end),
        deadline,
        standard,
        budgetMs,
        'reading compared memory'
      )
      memory[rangeKey(range)] = toHex(bytes)
    }
    success = {
      standard,
      ok: true,
      gameTicks: game.gameTicks,
      frames,
      elapsedSeconds: timing.elapsedSeconds,
      cycles: timing.cycles,
      gameTicksPerSecond: roundRate(game.gameTicks / timing.elapsedSeconds),
      measurementMethod: resolved.measurementMethod,
      position,
      registers,
      screenshot,
      ...(ranges.length > 0 ? { memory } : {})
    }
  } catch (error) {
    if (error instanceof GameTickFailureError) {
      failure = { error, failure: error.failure }
    } else {
      failure = {
        error: new GameTickFailureError(standardError(standard, error), 'run'),
        failure: 'run'
      }
    }
  }

  if (session !== undefined) {
    // A timed-out start/operation can still leave the session's entry
    // checkpoint armed after the deadline; capture it before cleanup.
    const lateEntryCheckpoint = session.checkpoint
    if (lateEntryCheckpoint !== undefined) toDelete.set(lateEntryCheckpoint, 'entry')
    // Deleting newest checkpoints first avoids VICE's quadratic renumbering
    // walk when thousands of range watchpoints were armed. Checkpoint deletion
    // and stop share one 10 s cleanup grace; part of it is reserved so stop is
    // always initiated even if deletion used its share.
    const cleanupDeadline = Date.now() + CLEANUP_GRACE_MS
    const checkpointDeadline = cleanupDeadline - CLEANUP_STOP_RESERVE_MS
    const cleanupTimeoutError = (): GameTickFailureError =>
      new GameTickFailureError(
        `The ${standard} equal_game_ticks run timed out during cleanup after ${budgetMs} ms; stop the emulator and retry.`,
        'game-tick-timeout'
      )
    for (const [id, owner] of [...toDelete].reverse()) {
      const left = checkpointDeadline - Date.now()
      if (left <= 0) {
        if (cleanupFailure === undefined) cleanupFailure = cleanupTimeoutError()
        break
      }
      try {
        await awaitWithinTimeout(left, () => deleteOwnedCheckpoint(session!, owner, id))
      } catch (error) {
        if (error instanceof CleanupTimeoutError) {
          if (cleanupFailure === undefined) cleanupFailure = cleanupTimeoutError()
          break
        }
        if (cleanupFailure === undefined) {
          cleanupFailure = new GameTickFailureError(
            `The ${standard} equal_game_ticks run could not remove checkpoint ${id} during cleanup; stop the emulator and retry.`,
            'game-tick-stop'
          )
        }
      }
    }
    const stopLeft = cleanupDeadline - Date.now()
    try {
      await awaitWithinTimeout(stopLeft > 0 ? stopLeft : 1, () => session!.stop())
    } catch {
      // Teardown is best effort: the original result or failure wins.
    }
  }

  if (failure !== undefined) {
    return {
      result: { standard, ok: false, error: failure.error.message },
      failure: failure.failure
    }
  }
  if (cleanupFailure !== undefined) {
    return {
      result: { standard, ok: false, error: cleanupFailure.message },
      failure: cleanupFailure.failure
    }
  }
  return { result: success as StandardRunResult }
}

function gameTickTiming(
  pal: StandardRunResult,
  ntsc: StandardRunResult,
  machine: MachineId
): PalNtscResultTiming {
  if (pal.ok && ntsc.ok && pal.frames !== undefined && ntsc.frames !== undefined) {
    return palNtscTiming(pal.frames, ntsc.frames, machine)
  }
  const timing: PalNtscResultTiming = {}
  if (
    pal.ok &&
    pal.frames !== undefined &&
    pal.elapsedSeconds !== undefined &&
    pal.cycles !== undefined
  ) {
    timing.palFrames = pal.frames
    timing.palSeconds = pal.elapsedSeconds
    timing.palCycles = pal.cycles
  }
  if (
    ntsc.ok &&
    ntsc.frames !== undefined &&
    ntsc.elapsedSeconds !== undefined &&
    ntsc.cycles !== undefined
  ) {
    timing.ntscFrames = ntsc.frames
    timing.ntscSeconds = ntsc.elapsedSeconds
    timing.ntscCycles = ntsc.cycles
  }
  return timing
}

async function palNtscGameTicksTest(
  request: PalNtscRequest,
  options: PalNtscOptions,
  game: ResolvedPalNtscGameTicks,
  deps: PalNtscDeps
): Promise<PalNtscResult> {
  const warnings = [VIC_MODEL_WARNING, COLD_START_WARNING]
  const ranges = resolveRanges(request, options, deps, warnings)
  warnings.push(DERIVED_CYCLES_WARNING, GAME_TICK_TIMING_WARNING)

  const palOutcome = await countGameTicks(deps, request, 'PAL', game, ranges)
  const ntscOutcome = await countGameTicks(deps, request, 'NTSC', game, ranges)
  const pal = palOutcome.result
  const ntsc = ntscOutcome.result

  const bothFailed = !pal.ok && !ntsc.ok
  const bothOrdinaryRunFailures = palOutcome.failure === 'run' && ntscOutcome.failure === 'run'
  if (bothFailed && bothOrdinaryRunFailures) {
    throw new Error(
      `The PAL and NTSC comparison runs both failed (PAL: ${pal.error ?? 'unknown'}; ` +
        `NTSC: ${ntsc.error ?? 'unknown'}); fix the emulator or program and retry.`
    )
  }

  const timing = gameTickTiming(pal, ntsc, request.machine)
  let diff: DiffResult | undefined
  if (pal.screenshot !== undefined && ntsc.screenshot !== undefined) {
    try {
      diff = await diffPng(pal.screenshot, ntsc.screenshot, 0, false)
    } catch (error) {
      warnings.push(
        `The PAL and NTSC screenshots could not be compared (${errorMessage(error)}); ` +
          'the per-standard results are still reported.'
      )
    }
  }

  return {
    experimental: true,
    mode: 'equal_game_ticks',
    requested: game.requested,
    pal,
    ntsc,
    ...(diff !== undefined ? { diff } : {}),
    timing,
    memoryRanges: ranges.map((range) => ({ ...range })),
    warnings,
    ...(request.build !== undefined ? { build: request.build } : {}),
    ...(request.sourceResolved !== undefined ? { sourceResolved: request.sourceResolved } : {}),
    ...(request.primaryBuild !== undefined ? { primaryBuild: request.primaryBuild } : {})
  }
}

/**
 * Run the same PRG once under PAL and once under NTSC in two sequential,
 * short-lived headless VICE sessions with the text monitor disabled. The
 * primary `ViceSession` is never touched. Both children are stopped in
 * `finally`; a single standard failure is returned per standard while only a
 * double run failure throws.
 */
export async function palNtscTest(
  request: PalNtscRequest,
  options: PalNtscOptions,
  deps: PalNtscDeps
): Promise<PalNtscResult> {
  if (!SUPPORTED_MACHINES.has(request.machine)) throw new Error(UNSUPPORTED_MACHINE_MESSAGE)

  if (options.mode === 'equal_game_ticks') {
    const game = resolvePalNtscGameTicks(options)
    return palNtscGameTicksTest(request, options, game, deps)
  }

  const resolution = resolvePalNtscFrames(options)
  const baseTiming = palNtscTiming(resolution.palFrames, resolution.ntscFrames, request.machine)

  const warnings = [VIC_MODEL_WARNING, COLD_START_WARNING]
  const ranges = resolveRanges(request, options, deps, warnings)
  warnings.push(DERIVED_CYCLES_WARNING)

  const palOutcome = await runStandard(deps, request, 'PAL', resolution.palFrames, ranges)
  const ntscOutcome = await runStandard(deps, request, 'NTSC', resolution.ntscFrames, ranges)
  const pal = palOutcome.result
  const ntsc = ntscOutcome.result

  const bothFailed = !pal.ok && !ntsc.ok
  const bothRangeErrors =
    palOutcome.failure === 'memory-range' && ntscOutcome.failure === 'memory-range'
  if (bothFailed && !bothRangeErrors) {
    throw new Error(
      `The PAL and NTSC comparison runs both failed (PAL: ${pal.error ?? 'unknown'}; ` +
        `NTSC: ${ntsc.error ?? 'unknown'}); fix the emulator or program and retry.`
    )
  }

  const timing: PalNtscResultTiming = {
    palFrames: baseTiming.palFrames,
    ntscFrames: baseTiming.ntscFrames,
    palSeconds: baseTiming.palSeconds,
    ntscSeconds: baseTiming.ntscSeconds,
    deltaSeconds: baseTiming.deltaSeconds,
    frameRatio: baseTiming.frameRatio,
    ...(pal.ok && pal.position !== undefined ? { palCycles: baseTiming.palCycles } : {}),
    ...(ntsc.ok && ntsc.position !== undefined ? { ntscCycles: baseTiming.ntscCycles } : {})
  }

  let diff: DiffResult | undefined
  if (pal.screenshot !== undefined && ntsc.screenshot !== undefined) {
    try {
      diff = await diffPng(pal.screenshot, ntsc.screenshot, 0, false)
    } catch (error) {
      warnings.push(
        `The PAL and NTSC screenshots could not be compared (${errorMessage(error)}); ` +
          'the per-standard results are still reported.'
      )
    }
  }

  return {
    experimental: true,
    mode: resolution.mode,
    requested: resolution.requested,
    pal,
    ntsc,
    ...(diff !== undefined ? { diff } : {}),
    timing,
    memoryRanges: ranges.map((range) => ({ ...range })),
    warnings,
    ...(request.build !== undefined ? { build: request.build } : {}),
    ...(request.sourceResolved !== undefined ? { sourceResolved: request.sourceResolved } : {}),
    ...(request.primaryBuild !== undefined ? { primaryBuild: request.primaryBuild } : {})
  }
}
