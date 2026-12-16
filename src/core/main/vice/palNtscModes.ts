// SPDX-License-Identifier: GPL-3.0-or-later
import { parseGameTickContract, type GameTickContract, type MachineId } from '../../shared/types'
import { machineProfile, type VideoStandard } from './machineProfiles'

/** Bounds and default for one short-lived standard run. */
export const MIN_PAL_NTSC_FRAMES = 1
export const MAX_PAL_NTSC_FRAMES = 3600
export const DEFAULT_PAL_NTSC_FRAMES = 50
export const MIN_GAME_TICKS = 1
export const MAX_GAME_TICKS = 3600
export const DEFAULT_MAX_GAME_FRAMES = 1200

export type PalNtscMode = 'equal_frames' | 'equal_time' | 'equal_game_ticks'
export type PalNtscSource = 'auto' | 'running' | 'last_build' | 'build_id'
export type PalNtscResolvedSource = Exclude<PalNtscSource, 'auto'>

export interface PalNtscCommon {
  source?: PalNtscSource
  buildId?: string
  requireRunningMatch?: boolean
  includeImages?: 'none' | 'first-last' | 'all'
  compareMemory?: Array<{ start: number; end: number }>
}

export type PalNtscOptions =
  | (PalNtscCommon & { mode?: 'equal_frames'; frames?: number })
  | (PalNtscCommon & { mode: 'equal_time'; seconds?: number; durationMs?: number })
  | (PalNtscCommon & {
      mode: 'equal_game_ticks'
      gameTicks: number
      tick?: GameTickContract
      maxFrames?: number
    })

export interface PalNtscRequested {
  mode: PalNtscMode
  frames?: number
  seconds?: number
  durationMs?: number
  gameTicks?: number
  maxFrames?: number
  tick?: GameTickContract
}

export type GameTickMeasurementMethod = 'checkpoint-pc' | 'checkpoint-memory-write'

export interface GameTickCheckpointSpec {
  start: number
  end: number
  operation: 0x02 | 0x04
  condition?: string
}

export interface ResolvedGameTick {
  kind: 'pc' | 'memoryWrite'
  address: number
  endAddress?: number
  value?: number
  mask?: number
  measurementMethod: GameTickMeasurementMethod
  checkpoints: GameTickCheckpointSpec[]
}

export interface ResolvedPalNtscGameTicks {
  mode: 'equal_game_ticks'
  gameTicks: number
  maxFrames: number
  requested: PalNtscRequested & { tick: GameTickContract }
}

export interface ResolvedPalNtscFrames {
  mode: PalNtscMode
  requested: PalNtscRequested
  palFrames: number
  ntscFrames: number
}

export interface StandardTiming {
  frames: number
  elapsedSeconds: number
  cycles: number
}

export interface PalNtscTiming {
  palFrames: number
  ntscFrames: number
  palSeconds: number
  ntscSeconds: number
  deltaSeconds: number
  palCycles: number
  ntscCycles: number
  /** PAL frames divided by NTSC frames. */
  frameRatio: number
}

const FRAMES_MESSAGE = `PAL/NTSC frames must be an integer between ${MIN_PAL_NTSC_FRAMES} and ${MAX_PAL_NTSC_FRAMES}.`
const SECONDS_MESSAGE = 'PAL/NTSC equal_time seconds must be a finite number between 0.001 and 60.'
const DURATION_MESSAGE = 'PAL/NTSC equal_time durationMs must be an integer between 1 and 60000.'
const EQUAL_TIME_COMBINATION_MESSAGE =
  'PAL/NTSC equal_time accepts exactly one of seconds or durationMs, not both.'
const EQUAL_TIME_REQUIRED_MESSAGE =
  'PAL/NTSC equal_time requires exactly one of seconds or durationMs.'
const EQUAL_FRAMES_COMBINATION_MESSAGE =
  'PAL/NTSC equal_frames does not accept seconds or durationMs; use mode "equal_time" instead.'
const EQUAL_TIME_FRAMES_MESSAGE =
  'PAL/NTSC equal_time does not accept frames; pass seconds or durationMs instead.'
const SUPPORTED_MODES_MESSAGE = 'PAL/NTSC mode must be "equal_frames" or "equal_time".'

/** Round reported seconds and ratios to six decimal places for stable output. */
function roundTiming(value: number): number {
  return Math.round((value + Number.EPSILON) * 1_000_000) / 1_000_000
}

function validateFrames(frames: number): void {
  if (!Number.isInteger(frames) || frames < MIN_PAL_NTSC_FRAMES || frames > MAX_PAL_NTSC_FRAMES) {
    throw new Error(FRAMES_MESSAGE)
  }
}

function refreshRateFor(standard: VideoStandard, machine: MachineId): number {
  const profile = machineProfile(machine, standard)
  if (profile.refreshHz === null) {
    throw new Error(
      'PAL/NTSC timing is only supported on C64 and C128 because other machines do not share the VIC-II PAL/NTSC model.'
    )
  }
  return profile.refreshHz
}

/**
 * Round a target duration to whole frames for one standard using nearest,
 * half-up rounding and a one-frame floor. Reject computed counts above the
 * documented 3600-frame cap.
 */
export function palNtscFramesForSeconds(
  targetSeconds: number,
  standard: VideoStandard,
  machine: MachineId = 'c64'
): number {
  const refreshHz = refreshRateFor(standard, machine)
  const frames = Math.max(MIN_PAL_NTSC_FRAMES, Math.floor(targetSeconds * refreshHz + 0.5))
  if (frames > MAX_PAL_NTSC_FRAMES) {
    throw new Error(
      `PAL/NTSC equal_time needs ${frames} ${standard} frames, above the maximum of ${MAX_PAL_NTSC_FRAMES}; choose a shorter duration.`
    )
  }
  return frames
}

/** Resolve a comparison mode into the exact frame count for each standard. */
export function resolvePalNtscFrames(options: PalNtscOptions): ResolvedPalNtscFrames {
  const record = options as unknown as {
    mode?: string
    frames?: unknown
    seconds?: unknown
    durationMs?: unknown
  }
  const mode = record.mode ?? 'equal_frames'

  if (mode === 'equal_game_ticks') {
    throw new Error(
      'PAL/NTSC equal_game_ticks uses gameTicks and resolvePalNtscGameTicks, not a fixed frame count.'
    )
  }
  if (mode !== 'equal_frames' && mode !== 'equal_time') {
    throw new Error(SUPPORTED_MODES_MESSAGE)
  }

  if (mode === 'equal_frames') {
    if (record.seconds !== undefined || record.durationMs !== undefined) {
      throw new Error(EQUAL_FRAMES_COMBINATION_MESSAGE)
    }
    const frames = record.frames === undefined ? DEFAULT_PAL_NTSC_FRAMES : record.frames
    if (typeof frames !== 'number') throw new Error(FRAMES_MESSAGE)
    validateFrames(frames)
    return {
      mode,
      requested: { mode, frames },
      palFrames: frames,
      ntscFrames: frames
    }
  }

  if (record.frames !== undefined) {
    throw new Error(EQUAL_TIME_FRAMES_MESSAGE)
  }
  const hasSeconds = record.seconds !== undefined
  const hasDurationMs = record.durationMs !== undefined
  if (hasSeconds && hasDurationMs) throw new Error(EQUAL_TIME_COMBINATION_MESSAGE)
  if (!hasSeconds && !hasDurationMs) throw new Error(EQUAL_TIME_REQUIRED_MESSAGE)

  if (hasSeconds) {
    const seconds = record.seconds
    if (
      typeof seconds !== 'number' ||
      !Number.isFinite(seconds) ||
      seconds < 0.001 ||
      seconds > 60
    ) {
      throw new Error(SECONDS_MESSAGE)
    }
    const palFrames = palNtscFramesForSeconds(seconds, 'PAL')
    const ntscFrames = palNtscFramesForSeconds(seconds, 'NTSC')
    return {
      mode,
      requested: { mode, seconds },
      palFrames,
      ntscFrames
    }
  }

  const durationMs = record.durationMs
  if (
    typeof durationMs !== 'number' ||
    !Number.isInteger(durationMs) ||
    durationMs < 1 ||
    durationMs > 60_000
  ) {
    throw new Error(DURATION_MESSAGE)
  }
  const targetSeconds = durationMs / 1000
  return {
    mode,
    requested: { mode, durationMs },
    palFrames: palNtscFramesForSeconds(targetSeconds, 'PAL'),
    ntscFrames: palNtscFramesForSeconds(targetSeconds, 'NTSC')
  }
}

const GAME_TICKS_MESSAGE = `PAL/NTSC equal_game_ticks gameTicks must be an integer between ${MIN_GAME_TICKS} and ${MAX_GAME_TICKS}.`
const MAX_GAME_FRAMES_MESSAGE = `PAL/NTSC equal_game_ticks maxFrames must be an integer between ${MIN_PAL_NTSC_FRAMES} and ${MAX_PAL_NTSC_FRAMES}.`
const GAME_TICK_REQUIRED_MESSAGE =
  'PAL/NTSC equal_game_ticks requires a tick contract; pass tick inline or configure testing.gameTick in commodore-studio.json.'
const GAME_TICK_FRAME_FIELDS_MESSAGE =
  'PAL/NTSC equal_game_ticks does not accept frames, seconds or durationMs; use gameTicks instead.'

/** Validate and resolve the game-tick mode contract before sessions start. */
export function resolvePalNtscGameTicks(options: PalNtscOptions): ResolvedPalNtscGameTicks {
  const record = options as unknown as {
    mode?: string
    gameTicks?: unknown
    maxFrames?: unknown
    tick?: unknown
    frames?: unknown
    seconds?: unknown
    durationMs?: unknown
  }
  if (record.mode !== 'equal_game_ticks') {
    throw new Error('PAL/NTSC equal_game_ticks requires mode "equal_game_ticks".')
  }
  if (
    record.frames !== undefined ||
    record.seconds !== undefined ||
    record.durationMs !== undefined
  ) {
    throw new Error(GAME_TICK_FRAME_FIELDS_MESSAGE)
  }
  const gameTicks = record.gameTicks
  if (
    typeof gameTicks !== 'number' ||
    !Number.isInteger(gameTicks) ||
    gameTicks < MIN_GAME_TICKS ||
    gameTicks > MAX_GAME_TICKS
  ) {
    throw new Error(GAME_TICKS_MESSAGE)
  }
  const maxFrames = record.maxFrames === undefined ? DEFAULT_MAX_GAME_FRAMES : record.maxFrames
  if (
    typeof maxFrames !== 'number' ||
    !Number.isInteger(maxFrames) ||
    maxFrames < MIN_PAL_NTSC_FRAMES ||
    maxFrames > MAX_PAL_NTSC_FRAMES
  ) {
    throw new Error(MAX_GAME_FRAMES_MESSAGE)
  }
  if (record.tick === undefined) throw new Error(GAME_TICK_REQUIRED_MESSAGE)
  const tick = parseGameTickContract(record.tick)
  return {
    mode: 'equal_game_ticks',
    gameTicks,
    maxFrames,
    requested: {
      mode: 'equal_game_ticks',
      gameTicks,
      maxFrames,
      tick
    }
  }
}

/** Resolve a validated tick contract into one standard's checkpoint plan. */
export function resolveGameTickForStandard(
  contract: GameTickContract,
  labels: Record<string, number> | undefined,
  standard: VideoStandard
): ResolvedGameTick {
  if (contract.kind === 'pc') {
    let address: number
    if (contract.address !== undefined) {
      address = contract.address
    } else {
      const symbol = contract.symbol
      if (symbol === undefined || symbol.trim() === '') {
        throw new Error(
          `The ${standard} pc tick contract requires exactly one non-empty symbol or an address.`
        )
      }
      if (labels === undefined || Object.keys(labels).length === 0) {
        throw new Error(
          `The ${standard} tick symbol "${symbol}" cannot be resolved because the selected build has no labels; rebuild with labels or pass a pc address.`
        )
      }
      if (!Object.prototype.hasOwnProperty.call(labels, symbol)) {
        throw new Error(
          `The ${standard} tick symbol "${symbol}" is not defined in the selected build labels; check the symbol name or pass a pc address.`
        )
      }
      address = labels[symbol] ?? Number.NaN
    }
    if (!Number.isInteger(address) || address < 0 || address > 0xffff) {
      throw new Error(
        `The ${standard} pc tick address must resolve to an integer between 0 and 65535.`
      )
    }
    return {
      kind: 'pc',
      address,
      measurementMethod: 'checkpoint-pc',
      checkpoints: [{ start: address, end: address, operation: 0x04 }]
    }
  }

  const { address } = contract
  const endAddress = contract.endAddress ?? contract.address
  if (
    !Number.isInteger(address) ||
    !Number.isInteger(endAddress) ||
    address < 0 ||
    endAddress > 0xffff ||
    endAddress < address ||
    endAddress - address + 1 > 4096
  ) {
    throw new Error(
      `The ${standard} memoryWrite tick range must use integers with 0 <= address <= endAddress <= $ffff and at most 4096 bytes.`
    )
  }
  const value = contract.value
  const mask = value === undefined ? undefined : (contract.mask ?? 0xff)
  const checkpoints: GameTickCheckpointSpec[] = []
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
    measurementMethod: 'checkpoint-memory-write',
    checkpoints
  }
}

/** Which memoryWrite written byte matches value/mask? Value omitted matches any write. */
export function memoryWriteMatches(
  written: number,
  value: number | undefined,
  mask: number | undefined
): boolean {
  if (value === undefined) return true
  const effectiveMask = mask ?? 0xff
  return (written & effectiveMask) === (value & effectiveMask)
}

/**
 * VICE store-watchpoint condition evaluated after the write: the watched byte
 * already holds the written value, so compare it with value & mask.
 */
export function memoryWriteTickCondition(
  address: number,
  value: number,
  mask: number | undefined
): string {
  const effectiveMask = mask ?? 0xff
  const hexAddress = address.toString(16).padStart(4, '0')
  const hexMask = effectiveMask.toString(16).padStart(2, '0')
  const hexValue = (value & effectiveMask).toString(16).padStart(2, '0')
  return `(@default:$${hexAddress} & $${hexMask}) == $${hexValue}`
}

/** Actual timing and raster geometry for one standard over an exact frame count. */
export function standardTiming(
  standard: VideoStandard,
  frames: number,
  machine: MachineId = 'c64'
): StandardTiming {
  validateFrames(frames)
  const profile = machineProfile(machine, standard)
  const refreshHz = refreshRateFor(standard, machine)
  const cyclesPerLine = profile.cyclesPerLine
  const linesPerFrame = profile.linesPerFrame
  if (cyclesPerLine === null || linesPerFrame === null) {
    throw new Error(
      'PAL/NTSC timing is only supported on C64 and C128 because other machines do not share the VIC-II PAL/NTSC model.'
    )
  }
  return {
    frames,
    elapsedSeconds: roundTiming(frames / refreshHz),
    cycles: frames * cyclesPerLine * linesPerFrame
  }
}

/**
 * Derive stable timing for exact PAL and NTSC frame counts. `deltaSeconds` is
 * the absolute difference between the two actual elapsed durations, and
 * `frameRatio` is PAL frames divided by NTSC frames.
 */
export function palNtscTiming(
  palFrames: number,
  ntscFrames: number,
  machine: MachineId = 'c64'
): PalNtscTiming {
  validateFrames(palFrames)
  validateFrames(ntscFrames)
  const palRefresh = refreshRateFor('PAL', machine)
  const ntscRefresh = refreshRateFor('NTSC', machine)
  const pal = standardTiming('PAL', palFrames, machine)
  const ntsc = standardTiming('NTSC', ntscFrames, machine)
  const palRawSeconds = palFrames / palRefresh
  const ntscRawSeconds = ntscFrames / ntscRefresh
  return {
    palFrames,
    ntscFrames,
    palSeconds: pal.elapsedSeconds,
    ntscSeconds: ntsc.elapsedSeconds,
    deltaSeconds: roundTiming(Math.abs(palRawSeconds - ntscRawSeconds)),
    palCycles: pal.cycles,
    ntscCycles: ntsc.cycles,
    frameRatio: roundTiming(palFrames / ntscFrames)
  }
}
