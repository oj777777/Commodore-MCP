// SPDX-License-Identifier: GPL-3.0-or-later
import { RunAbortedError, isRunAbortedError } from './cancellation'
import type { ViceRegisterMap } from './client'
import type { TimingSnapshot } from './control'

/** The position and registers reported by a checkpoint stop. */
export interface FrameStop {
  pc: number
  checkpoint?: number
  registers: ViceRegisterMap
}

/**
 * Everything frame stepping needs from the control layer. The host owns the
 * internal checkpoint lifecycle and its owner tag (`frame`, `profile`, `pal`,
 * `performance`, or `replay`); frame stepping only arms/deletes through it.
 */
export interface FrameHost {
  timing(): Promise<TimingSnapshot>
  createBoundaryCheckpoint(): Promise<number>
  setBoundary(checkpoint: number, line: number): Promise<void>
  resumeAndWait(timeoutMs: number, signal?: AbortSignal): Promise<FrameStop>
  deleteCheckpoint(checkpoint: number): Promise<void>
  stepInstruction(): Promise<void>
  /** Best-effort CPU halt used when a timeout's position read also fails. */
  halt(): Promise<void>
}

export interface FrameAdvanceOptions {
  count: number
  boundaryLine?: number
  align: boolean
  resume: boolean
  /** One overall deadline for every stop, including alignment. */
  timeoutMs?: number
  /** Optional cooperative cancellation signal for every stop. */
  signal?: AbortSignal
}

export interface FrameAdvanceResult {
  completed: boolean
  alignedFrom?: TimingSnapshot
  from: TimingSnapshot
  to: TimingSnapshot
  framesAdvanced: number
  cyclesDelta: number
  cyclesPerFrame: number | null
  boundaryLine: number
  /** The first foreign checkpoint that stopped the advance, if any. */
  breakpoint?: { checkpoint: number; pc: number }
}

/** The default per-stop wait; the control layer caps requested timeouts at 60 s. */
const FRAME_STOP_TIMEOUT_MS = 10_000
const DEFAULT_BOUNDARY_LINE = 250
const STOP_TIMEOUT_PATTERN = /VICE did not stop within \d+ ms\./

/** Typed cleanup failure raised when cancellation leaves a checkpoint behind. */
export class FrameAdvanceCleanupError extends Error {
  readonly code = 'frame-advance-cleanup'
  readonly cleanupError: unknown

  constructor(cleanupError: unknown, cause?: unknown) {
    const detail = cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
    super(`Frame advance cleanup failed after cancellation: ${detail}`, { cause })
    this.name = 'FrameAdvanceCleanupError'
    this.cleanupError = cleanupError
  }
}

function isStopTimeout(error: unknown): error is Error {
  return error instanceof Error && STOP_TIMEOUT_PATTERN.test(error.message)
}

/** Name the boundary and the recovered position in a stop timeout. */
function frameTimeoutMessage(
  boundary: number,
  position: TimingSnapshot | undefined,
  cause: Error
): string {
  const at = position
    ? ` The CPU was halted at raster line ${position.rasterLine}, ` +
      `raster cycle ${position.rasterCycle} (${position.cycles} cycles).`
    : ''
  return `Frame stepping timed out waiting for raster line ${boundary}.${at} ${cause.message}`
}

/**
 * Counts deterministic frame crossings.
 *
 * A single full-range execution checkpoint is re-armed twice per frame: once
 * for `RL == boundary-1`, then for `RL == boundary`. The pair crosses exactly
 * one frame boundary. A line-only condition would retrigger on the same line
 * immediately after resume, and VICE 3.9's `CY` variable is unreliable, so
 * neither is used. The checkpoint is always deleted in `finally`.
 */
export class FrameStepper {
  private readonly host: FrameHost
  private frameValue = 0
  private boundaryLineValue = DEFAULT_BOUNDARY_LINE

  constructor(host: FrameHost) {
    this.host = host
  }

  /** Frames counted since the last reset. */
  get frame(): number {
    return this.frameValue
  }

  /** The active raster line used to count frame crossings. */
  get boundaryLine(): number {
    return this.boundaryLineValue
  }

  /** Reset the frame counter and optionally the active boundary line. */
  reset(boundaryLine = DEFAULT_BOUNDARY_LINE): void {
    this.frameValue = 0
    this.boundaryLineValue = boundaryLine
  }

  /**
   * Advance `count` frame boundaries. When `align` is set, first move to the
   * next boundary without counting it. A mid-frame start without alignment
   * makes the first crossing partial, so the measured cycles-per-frame average
   * is only reported for full frames. The owning control layer checks live and
   * stopped liveness before calling the stepper.
   */
  async advance(options: FrameAdvanceOptions): Promise<FrameAdvanceResult> {
    const { count, boundaryLine, align, signal } = options
    if (signal?.aborted) throw new RunAbortedError('cancelled', 'frame advance')
    if (boundaryLine !== undefined) this.boundaryLineValue = boundaryLine
    const boundary = this.boundaryLineValue
    const deadline = options.timeoutMs !== undefined ? Date.now() + options.timeoutMs : undefined
    const waitTimeout = (): number => {
      if (signal?.aborted) throw new RunAbortedError('cancelled', 'frame advance')
      if (deadline === undefined) return FRAME_STOP_TIMEOUT_MS
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        throw new Error(`VICE did not stop within ${options.timeoutMs} ms.`)
      }
      return Math.max(1, remaining)
    }
    const checkAbort = (): void => {
      if (signal?.aborted) throw new RunAbortedError('cancelled', 'frame advance')
    }

    const from = await this.host.timing()
    checkAbort()
    let alignedFrom: TimingSnapshot | undefined
    let framesAdvanced = 0
    let completed = true
    let breakpoint: FrameAdvanceResult['breakpoint']
    // A full frame starts only at the boundary or after a successful alignment.
    let baselineCycles: number | null = from.rasterLine === boundary ? from.cycles : null
    let checkpoint: number | undefined
    let failure: unknown

    try {
      checkpoint = await this.host.createBoundaryCheckpoint()
      checkAbort()

      if (align && from.rasterLine !== boundary) {
        await this.host.setBoundary(checkpoint, boundary)
        checkAbort()
        const stop = await this.host.resumeAndWait(waitTimeout(), signal)
        if (stop.checkpoint !== checkpoint) {
          // A user breakpoint or watchpoint won the race; report where it stopped.
          completed = false
          if (stop.checkpoint !== undefined) {
            breakpoint = { checkpoint: stop.checkpoint, pc: stop.pc }
          }
        } else {
          alignedFrom = from
          checkAbort()
          baselineCycles = (await this.host.timing()).cycles
        }
      }

      for (let index = 0; completed && index < count; index += 1) {
        checkAbort()
        await this.host.setBoundary(checkpoint, boundary - 1)
        checkAbort()
        const beforeBoundary = await this.host.resumeAndWait(waitTimeout(), signal)
        if (beforeBoundary.checkpoint !== checkpoint) {
          completed = false
          if (beforeBoundary.checkpoint !== undefined) {
            breakpoint = { checkpoint: beforeBoundary.checkpoint, pc: beforeBoundary.pc }
          }
          break
        }

        checkAbort()
        await this.host.setBoundary(checkpoint, boundary)
        checkAbort()
        const atBoundary = await this.host.resumeAndWait(waitTimeout(), signal)
        if (atBoundary.checkpoint !== checkpoint) {
          completed = false
          if (atBoundary.checkpoint !== undefined) {
            breakpoint = { checkpoint: atBoundary.checkpoint, pc: atBoundary.pc }
          }
          break
        }

        framesAdvanced += 1
        this.frameValue += 1
      }
    } catch (error) {
      failure = error
    }

    if (failure !== undefined && (isRunAbortedError(failure) || signal?.aborted)) {
      if (!isRunAbortedError(failure)) {
        failure = new RunAbortedError('cancelled', 'frame advance')
      }
      // Cancellation during a running frame leaves the CPU live if the stop
      // listener rejected first; halt it before deleting the checkpoint so the
      // next tool cannot race a free-running CPU or leaked boundary hook.
      try {
        await this.host.halt()
      } catch {
        // Best effort: the cancellation error is preserved.
      }
    }

    // Cleanup must never hide the operation that failed. A deletion error only
    // surfaces when nothing else went wrong.
    let cleanupFailure: unknown
    if (checkpoint !== undefined) {
      try {
        await this.host.deleteCheckpoint(checkpoint)
      } catch (error) {
        cleanupFailure = error
      }
    }

    if (failure !== undefined) {
      if (isRunAbortedError(failure)) {
        if (cleanupFailure !== undefined) {
          throw new FrameAdvanceCleanupError(cleanupFailure, failure)
        }
        throw failure
      }
      if (!isStopTimeout(failure)) throw failure
      // Reading timing goes through the monitor, which halts the CPU
      // deterministically even when the expected stop event never arrived.
      // A position is useful but not essential; if even that read fails, ask
      // for a direct halt and keep the timeout wording either way.
      let position: TimingSnapshot | undefined
      try {
        position = await this.host.timing()
      } catch {
        position = undefined
      }
      if (position === undefined) {
        try {
          await this.host.halt()
        } catch {
          // Best effort: the timeout is the actionable error.
        }
      }
      throw new Error(frameTimeoutMessage(boundary, position, failure), { cause: failure })
    }
    if (cleanupFailure !== undefined) throw cleanupFailure

    const to = await this.host.timing()
    const cyclesDelta = to.cycles - from.cycles
    const cyclesPerFrame =
      completed && framesAdvanced > 0 && baselineCycles !== null
        ? Math.round((to.cycles - baselineCycles) / framesAdvanced)
        : null

    return {
      completed,
      ...(alignedFrom ? { alignedFrom } : {}),
      from,
      to,
      framesAdvanced,
      cyclesDelta,
      cyclesPerFrame,
      boundaryLine: boundary,
      ...(breakpoint ? { breakpoint } : {})
    }
  }
}
