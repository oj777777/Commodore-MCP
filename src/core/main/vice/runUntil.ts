// SPDX-License-Identifier: GPL-3.0-or-later
import { normaliseRegisters, type NormalisedRegisters } from '../../shared/registers'
import type { ViceStateEvent, ViceStopInfo } from '../../shared/types'
import { abortCause, createWallDeadline, type WallDeadline } from './cancellation'
import type { CheckpointOptions } from './client'
import { requireLiveness } from './sessionErrors'
import { VICE_SESSION_EVENT, type ViceSession } from './session'

/** Default wall-clock budget for `runUntil`. */
export const RUN_UNTIL_DEFAULT_MS = 10_000
/** Longest wall-clock budget `runUntil` accepts. */
export const RUN_UNTIL_MAX_MS = 300_000

export type RunUntilReason = 'breakpoint' | 'timeout' | 'stopped'

export interface RunUntilRequest {
  address?: number
  timeoutMs?: number
  signal?: AbortSignal
}

export interface RunUntilResult {
  reason: RunUntilReason
  pc: number
  registers: NormalisedRegisters
  elapsedMs: number
  address?: number
  matchedAddress?: boolean
  cause: 'requested-address' | 'other-checkpoint' | 'halt' | 'monitor-halt' | 'timeout' | 'abort'
  autoArmed: boolean
  targetCheckpoint?: number
  autoCheckpointRemoved?: boolean
  stoppedByCheckpoint?: number
}

type RunUntilCause = RunUntilResult['cause']

type StopOutcome =
  | {
      kind: 'stop'
      info?: ViceStopInfo
      registers?: Record<string, number>
      elapsedMs: number
    }
  | { kind: 'timeout'; elapsedMs: number }
  | { kind: 'abort'; elapsedMs: number }
  | { kind: 'error'; error: unknown; elapsedMs: number }

interface StopClassification {
  reason: RunUntilReason
  cause: RunUntilCause
  matchedAddress?: boolean
  stoppedByCheckpoint?: number
}

function clampTimeout(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return RUN_UNTIL_DEFAULT_MS
  return Math.min(RUN_UNTIL_MAX_MS, Math.max(1, Math.trunc(value)))
}

function validateAddress(address: number | undefined): void {
  if (address === undefined) return
  if (!Number.isInteger(address) || address < 0 || address > 0xffff) {
    throw new Error(
      `Invalid run_until address ${String(address)}; use an integer between 0 and 65535.`
    )
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

function cleanupFailure(error: unknown, checkpoint: number | undefined): Error {
  const detail = errorMessage(error)
  const suffix = checkpoint === undefined ? '' : ` ${checkpoint}`
  return new Error(
    `run_until cleanup failed: could not remove internal checkpoint${suffix}: ${detail}. Stop the emulator before retrying.`,
    { cause: error }
  )
}

function combineCleanupFailure(
  primary: unknown,
  cleanupError: unknown,
  checkpoint: number | undefined
): Error {
  const primaryText = errorMessage(primary).replace(/[.!?]$/, '')
  const cleanupText = errorMessage(cleanupError).replace(/[.!?]$/, '')
  const suffix = checkpoint === undefined ? '' : ` ${checkpoint}`
  return new Error(
    `${primaryText}. Cleanup failed: could not remove internal checkpoint${suffix}: ${cleanupText}.`,
    { cause: primary }
  )
}

function currentAbortCause(
  signal: AbortSignal | undefined,
  deadline: WallDeadline
): 'cancelled' | 'timeout' | null {
  if (!signal) return deadline.expired() ? 'timeout' : null
  return abortCause(signal, deadline)
}

async function haltAndReadRegisters(session: ViceSession): Promise<Record<string, number>> {
  let pauseFailure: unknown
  if (session.state === 'running') {
    try {
      await session.pause()
    } catch (error) {
      pauseFailure = error
    }
  }

  // Always verify with a fresh monitor register read. `pause()` may swallow a
  // failed read and retain stale `lastRegisters`, so cached state is never
  // trusted for timeout/abort results.
  let registers: Record<string, number> | undefined
  let readFailure: unknown
  try {
    registers = await session.registers()
  } catch (error) {
    readFailure = error
  }
  if (readFailure !== undefined || registers === undefined || Object.keys(registers).length === 0) {
    const detail =
      readFailure !== undefined
        ? errorMessage(readFailure)
        : pauseFailure !== undefined
          ? errorMessage(pauseFailure)
          : 'the register read returned no registers'
    throw new Error(
      `run_until could not halt the emulator: ${detail}. Stop the emulator before retrying.`
    )
  }

  if (session.state === 'running') {
    try {
      await session.pause()
    } catch (error) {
      const detail = errorMessage(pauseFailure ?? error)
      throw new Error(
        `run_until could not halt the emulator: ${detail}. Stop the emulator before retrying.`,
        { cause: error }
      )
    }
    if (session.state === 'running') {
      throw new Error(
        'run_until could not halt the emulator: the CPU did not report stopped after a register read. Stop the emulator before retrying.'
      )
    }
  }
  return registers
}

async function observeNextStop(
  session: ViceSession,
  signal: AbortSignal | undefined,
  deadline: WallDeadline
): Promise<StopOutcome> {
  return new Promise<StopOutcome>((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let stopHandler: ((event: ViceStateEvent) => void) | undefined

    const abortHandler = (): void => {
      const cause = currentAbortCause(signal, deadline)
      if (cause === 'timeout') {
        settle({ kind: 'timeout', elapsedMs: deadline.elapsedMs() })
      } else {
        settle({ kind: 'abort', elapsedMs: deadline.elapsedMs() })
      }
    }

    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      if (stopHandler) {
        session.removeListener(VICE_SESSION_EVENT, stopHandler)
        stopHandler = undefined
      }
      if (signal) signal.removeEventListener('abort', abortHandler)
    }

    const settle = (outcome: StopOutcome): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve(outcome)
    }

    stopHandler = (event: ViceStateEvent): void => {
      if (event.state !== 'stopped') return
      if (event.error !== undefined && event.error.length > 0) {
        settle({ kind: 'error', error: new Error(event.error), elapsedMs: deadline.elapsedMs() })
        return
      }
      settle({
        kind: 'stop',
        info: event.stopInfo,
        registers: event.registers,
        elapsedMs: deadline.elapsedMs()
      })
    }
    session.on(VICE_SESSION_EVENT, stopHandler)

    if (signal) {
      signal.addEventListener('abort', abortHandler, { once: true })
      if (signal.aborted) {
        abortHandler()
        return
      }
    }

    const remaining = deadline.remainingMs()
    timer = setTimeout(
      () => {
        const cause = currentAbortCause(signal, deadline)
        if (cause === 'cancelled') {
          abortHandler()
          return
        }
        settle({ kind: 'timeout', elapsedMs: deadline.elapsedMs() })
      },
      remaining > 0 ? remaining : 0
    )

    let runResult: Promise<void>
    try {
      runResult = session.run()
    } catch (error) {
      settle({ kind: 'error', error, elapsedMs: deadline.elapsedMs() })
      return
    }
    Promise.resolve(runResult).then(
      () => undefined,
      (error: unknown) => settle({ kind: 'error', error, elapsedMs: deadline.elapsedMs() })
    )
  })
}

async function registersForStop(
  session: ViceSession,
  outcome: Extract<StopOutcome, { kind: 'stop' }>
): Promise<Record<string, number>> {
  let raw = outcome.registers
  if ((!raw || Object.keys(raw).length === 0) && outcome.info?.registers) {
    raw = outcome.info.registers
  }
  if (!raw || Object.keys(raw).length === 0) {
    try {
      raw = await session.registers()
    } catch {
      raw = session.lastRegisters
    }
  }
  return raw ?? {}
}

function classifyStop(
  info: ViceStopInfo | undefined,
  address: number | undefined,
  targetCheckpoint: number | undefined,
  pc: number
): StopClassification {
  if (info?.checkpoint !== undefined) {
    const checkpoint = info.checkpoint
    if (
      targetCheckpoint !== undefined &&
      checkpoint === targetCheckpoint &&
      address !== undefined &&
      pc === address
    ) {
      return {
        reason: 'breakpoint',
        cause: 'requested-address',
        matchedAddress: true,
        stoppedByCheckpoint: checkpoint
      }
    }
    return {
      reason: 'breakpoint',
      cause: 'other-checkpoint',
      ...(address !== undefined ? { matchedAddress: false } : {}),
      stoppedByCheckpoint: checkpoint
    }
  }
  if (info?.cause === 'abort') {
    return {
      reason: 'stopped',
      cause: 'abort',
      ...(address !== undefined ? { matchedAddress: pc === address } : {})
    }
  }
  if (info?.cause === 'timeout') {
    return {
      reason: 'timeout',
      cause: 'timeout',
      ...(address !== undefined ? { matchedAddress: pc === address } : {})
    }
  }
  if (info?.cause === 'checkpoint') {
    return {
      reason: 'breakpoint',
      cause: 'other-checkpoint',
      ...(address !== undefined ? { matchedAddress: false } : {})
    }
  }
  const monitorHalt =
    info !== undefined && (info.source === 'monitor-halt' || info.checkpointKind === 'monitor-halt')
  return {
    reason: 'stopped',
    cause: monitorHalt ? 'monitor-halt' : 'halt',
    ...(address !== undefined ? { matchedAddress: pc === address } : {})
  }
}

/**
 * Resume a stopped emulator and resolve on any stop, timeout/abort halt, or
 * error. When an address is requested, reuse an existing user execution
 * breakpoint or arm and always remove a hidden `run_until` internal checkpoint.
 */
export async function runUntil(
  session: ViceSession,
  request: RunUntilRequest = {}
): Promise<RunUntilResult> {
  requireLiveness(session, { stopped: true })
  const address = request.address
  validateAddress(address)
  const timeoutMs = clampTimeout(request.timeoutMs)
  const signal = request.signal
  const deadline = createWallDeadline(timeoutMs)

  let targetCheckpoint: number | undefined
  let autoArmed = false
  let autoCheckpoint: number | undefined
  let autoCheckpointRemoved: boolean | undefined
  let autoCleanupAttempted = false

  const cleanupAutoCheckpoint = async (): Promise<void> => {
    if (autoCleanupAttempted) return
    autoCleanupAttempted = true
    if (!autoArmed || autoCheckpoint === undefined) return
    try {
      await session.deleteInternalCheckpoint(autoCheckpoint, 'run_until')
      autoCheckpointRemoved = true
    } catch (error) {
      autoCheckpointRemoved = false
      throw error
    }
  }

  const cleanupForResult = async (): Promise<void> => {
    try {
      await cleanupAutoCheckpoint()
    } catch (error) {
      throw cleanupFailure(error, autoCheckpoint)
    }
  }

  const rethrowAfterCleanup = async (primary: unknown): Promise<never> => {
    try {
      await cleanupAutoCheckpoint()
    } catch (cleanupError) {
      throw combineCleanupFailure(primary, cleanupError, autoCheckpoint)
    }
    throw primary
  }

  const makeResult = (params: {
    reason: RunUntilReason
    cause: RunUntilCause
    registers: NormalisedRegisters
    elapsedMs: number
    matchedAddress?: boolean
    stoppedByCheckpoint?: number
  }): RunUntilResult => {
    const result: RunUntilResult = {
      reason: params.reason,
      pc: params.registers.pc,
      registers: params.registers,
      elapsedMs: Math.max(0, Math.trunc(params.elapsedMs)),
      cause: params.cause,
      autoArmed
    }
    if (address !== undefined) {
      result.address = address
      result.matchedAddress =
        params.matchedAddress === false ? false : params.registers.pc === address
    }
    if (targetCheckpoint !== undefined) result.targetCheckpoint = targetCheckpoint
    if (autoArmed) result.autoCheckpointRemoved = autoCheckpointRemoved === true
    if (params.stoppedByCheckpoint !== undefined) {
      result.stoppedByCheckpoint = params.stoppedByCheckpoint
    }
    return result
  }

  try {
    if (signal?.aborted) {
      const registers = normaliseRegisters(await haltAndReadRegisters(session))
      await cleanupForResult()
      return makeResult({
        reason: 'stopped',
        cause: 'abort',
        registers,
        elapsedMs: deadline.elapsedMs()
      })
    }

    if (address !== undefined) {
      const existing = Array.isArray(session.breakpoints)
        ? session.breakpoints.find((breakpoint) => breakpoint.addr === address)
        : undefined
      if (existing) {
        targetCheckpoint = existing.id
      } else {
        const options: CheckpointOptions = {
          start: address,
          end: address,
          operation: 0x04,
          stop: true,
          enabled: true,
          temporary: false
        }
        autoCheckpoint = await session.createInternalCheckpoint('run_until', options, {
          rearmable: false,
          meta: { address }
        })
        autoArmed = true
        targetCheckpoint = autoCheckpoint
      }
    }

    let outcome: StopOutcome
    const beforeResume = currentAbortCause(signal, deadline)
    if (beforeResume === 'cancelled') {
      outcome = { kind: 'abort', elapsedMs: deadline.elapsedMs() }
    } else if (beforeResume === 'timeout') {
      outcome = { kind: 'timeout', elapsedMs: deadline.elapsedMs() }
    } else {
      outcome = await observeNextStop(session, signal, deadline)
    }

    if (outcome.kind === 'error') {
      try {
        await haltAndReadRegisters(session)
      } catch {
        // Preserve the original operation failure; cleanup still runs below.
      }
      return rethrowAfterCleanup(outcome.error)
    }

    if (outcome.kind === 'timeout' || outcome.kind === 'abort') {
      const registers = normaliseRegisters(await haltAndReadRegisters(session))
      await cleanupForResult()
      if (outcome.kind === 'timeout') {
        return makeResult({
          reason: 'timeout',
          cause: 'timeout',
          registers,
          elapsedMs: outcome.elapsedMs
        })
      }
      return makeResult({
        reason: 'stopped',
        cause: 'abort',
        registers,
        elapsedMs: outcome.elapsedMs
      })
    }

    const registers = normaliseRegisters(await registersForStop(session, outcome))
    const classified = classifyStop(outcome.info, address, targetCheckpoint, registers.pc)
    await cleanupForResult()
    return makeResult({
      reason: classified.reason,
      cause: classified.cause,
      registers,
      elapsedMs: outcome.elapsedMs,
      matchedAddress: classified.matchedAddress,
      stoppedByCheckpoint: classified.stoppedByCheckpoint
    })
  } catch (error) {
    if (!autoCleanupAttempted) {
      try {
        await cleanupAutoCheckpoint()
      } catch (cleanupError) {
        throw combineCleanupFailure(error, cleanupError, autoCheckpoint)
      }
    }
    throw error
  }
}
