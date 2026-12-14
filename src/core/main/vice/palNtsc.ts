// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import type { MachineId } from '../../shared/types'
import type { CheckpointOptions, ViceRegisterMap } from './client'
import { rasterCondition } from './conditions'
import type { TimingSnapshot } from './control'
import { diffPng, type DiffResult } from './diff'
import { FrameStepper, type FrameHost, type FrameStop } from './frames'
import {
  frameBoundaryFor,
  machineProfile,
  type MachineProfile,
  type VideoStandard
} from './machineProfiles'
import type { StopInfo, ViceSessionStartOptions } from './session'

/** The largest number of memory ranges the comparison reads from one standard. */
export const MAX_COMPARE_RANGES = 16
/** The largest inclusive byte span of one compare range. */
export const MAX_COMPARE_RANGE_BYTES = 4096
/** `frames` bounds for one short-lived standard run. */
export const MIN_PAL_NTSC_FRAMES = 1
export const MAX_PAL_NTSC_FRAMES = 600
export const DEFAULT_PAL_NTSC_FRAMES = 50

export interface StandardRunResult {
  standard: VideoStandard
  ok: boolean
  error?: string
  position?: TimingSnapshot
  registers?: ViceRegisterMap
  screenshot?: Buffer
  memory?: Record<string, string>
}

export interface PalNtscOptions {
  frames?: number
  includeImages?: 'none' | 'first-last' | 'all'
  compareMemory?: Array<{ start: number; end: number }>
}

export interface PalNtscResult {
  experimental: true
  pal: StandardRunResult
  ntsc: StandardRunResult
  diff?: DiffResult
  timing: { palCycles?: number; ntscCycles?: number }
  memoryRanges: Array<{ start: number; end: number }>
  warnings: string[]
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
  setCondition(checkpoint: number, expression: string): Promise<void>
  removeBreakpoint(checkpoint: number): Promise<void>
  waitForStop(timeoutMs?: number): Promise<StopInfo>
  run(): Promise<void>
  step(): Promise<void>
  refreshScreenshot(): Promise<string>
  readMemory(start: number, end: number, io?: boolean): Promise<number[]>
}

/** Everything the coordinator needs from the primary session's last start. */
export interface PalNtscRequest {
  machine: MachineId
  prgPath: string
  runAddress?: number
  breakpointAddr?: number
  model?: string
  /** Last successful build's PRG, used for the default compare ranges. */
  lastBuildPrg?: string
}

/** Injection seams for the coordinator; tests supply fakes here. */
export interface PalNtscDeps {
  createSession: () => PalNtscSession
  readPrg: (path: string) => Buffer
}

const SUPPORTED_MACHINES: ReadonlySet<MachineId> = new Set(['c64', 'c128'])
const PNG_DATA_URL_PREFIX = 'data:image/png;base64,'
/** The floor for one standard's overall frame budget. */
const FRAME_STOP_TIMEOUT_MS = 10_000
/** Headroom over the expected wall time so a slow host still finishes. */
const FRAME_BUDGET_FACTOR = 2
/** Alignment, screenshots and memory reads share this margin with the frames. */
const FRAME_BUDGET_MARGIN_MS = 10_000
/** A 600-frame run needs about 34 s on PAL; cap the deadline well above it. */
const MAX_FRAME_BUDGET_MS = 120_000

const UNSUPPORTED_MACHINE_MESSAGE =
  'PAL/NTSC comparison is only supported on C64 and C128 because other machines do not share the VIC-II PAL/NTSC model.'
const NO_BUILD_MESSAGE =
  'PAL/NTSC comparison needs a successful build; build the project and start it once before retrying.'
const NO_LAST_BUILD_PRG_MESSAGE =
  'The last build produced no PRG, so rebuild the project before calling pal_ntsc_test.'
const FRAMES_MESSAGE = `PAL/NTSC frames must be an integer between ${MIN_PAL_NTSC_FRAMES} and ${MAX_PAL_NTSC_FRAMES}.`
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

type StandardFailure = 'run' | 'memory-range'

interface StandardOutcome {
  result: StandardRunResult
  failure?: StandardFailure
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
 * cannot cover the documented 600-frame maximum (about 12 s on PAL), so scale
 * the deadline with the refresh rate, keep the 10 s floor for short runs and
 * cap it so a wedged emulator still fails in bounded time.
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
      session.setCheckpoint({
        start: 0x0000,
        end: 0xffff,
        operation: 0x04,
        stop: true,
        enabled: true,
        temporary: false
      }),
    setBoundary: async (checkpoint, line) => {
      await session.setCondition(checkpoint, rasterCondition(line))
    },
    resumeAndWait: async (timeoutMs): Promise<FrameStop> => {
      // Arm the wait before resuming: VICE can emit the stop in the same tick.
      const stopped = session.waitForStop(timeoutMs)
      try {
        await session.run()
      } catch (error) {
        stopped.catch(() => undefined)
        throw error
      }
      const stop = await stopped
      return {
        pc: stop.pc,
        ...(stop.checkpoint !== undefined ? { checkpoint: stop.checkpoint } : {}),
        registers: stop.registers
      }
    },
    deleteCheckpoint: (checkpoint) => session.removeBreakpoint(checkpoint),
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
      await session.removeBreakpoint(entryCheckpoint)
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
    const screenshot = decodeScreenshotPng(await session.refreshScreenshot())

    const memory: Record<string, string> = {}
    for (const range of ranges) {
      const bytes = await session.readMemory(range.start, range.end)
      memory[rangeKey(range)] = toHex(bytes)
    }

    return {
      result: {
        standard,
        ok: true,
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

  if (request.lastBuildPrg === undefined) throw new Error(NO_BUILD_MESSAGE)
  let prg: Buffer
  try {
    prg = deps.readPrg(request.lastBuildPrg)
  } catch (error) {
    throw new Error(
      `Could not read the last built PRG ${request.lastBuildPrg} (${errorMessage(error)}); rebuild it and try again.`,
      { cause: error }
    )
  }
  if (prg.length < 3) throw new Error(NO_LAST_BUILD_PRG_MESSAGE)

  const plan = defaultCompareRanges(prg)
  warnings.push(...plan.warnings)
  return plan.ranges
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

  const frames = options.frames ?? DEFAULT_PAL_NTSC_FRAMES
  if (!Number.isInteger(frames) || frames < MIN_PAL_NTSC_FRAMES || frames > MAX_PAL_NTSC_FRAMES) {
    throw new Error(FRAMES_MESSAGE)
  }

  const warnings = [VIC_MODEL_WARNING, COLD_START_WARNING]
  const ranges = resolveRanges(request, options, deps, warnings)
  warnings.push(DERIVED_CYCLES_WARNING)

  const palOutcome = await runStandard(deps, request, 'PAL', frames, ranges)
  const ntscOutcome = await runStandard(deps, request, 'NTSC', frames, ranges)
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

  const timing: PalNtscResult['timing'] = {}
  if (pal.ok && pal.position !== undefined) timing.palCycles = pal.position.cycles
  if (ntsc.ok && ntsc.position !== undefined) timing.ntscCycles = ntsc.position.cycles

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
    pal,
    ntsc,
    ...(diff !== undefined ? { diff } : {}),
    timing,
    memoryRanges: ranges.map((range) => ({ ...range })),
    warnings
  }
}
