// SPDX-License-Identifier: GPL-3.0-or-later
export const CLEANUP_GRACE_MS = 10_000

export interface WallDeadline {
  readonly timeoutMs: number
  elapsedMs(): number
  remainingMs(): number
  expired(): boolean
}

function readClock(now: () => number): number {
  const value = now()
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RangeError('Wall deadline clock must return a finite number of milliseconds.')
  }
  return value
}

/**
 * Create a monotonic wall-time deadline. `elapsedMs()` never moves backward even
 * if the injected clock does, and `remainingMs()` is always clamped to zero.
 */
export function createWallDeadline(timeoutMs: number, now: () => number = Date.now): WallDeadline {
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new RangeError('Wall deadline timeoutMs must be a finite non-negative number.')
  }
  const start = readClock(now)
  let highWaterElapsed = 0

  const elapsedMs = (): number => {
    const elapsed = readClock(now) - start
    if (elapsed > highWaterElapsed) highWaterElapsed = elapsed
    return highWaterElapsed
  }

  return {
    timeoutMs,
    elapsedMs,
    remainingMs: () => Math.max(0, timeoutMs - elapsedMs()),
    expired: () => elapsedMs() >= timeoutMs
  }
}

export type AbortCause = 'cancelled' | 'timeout'

const MAX_LABEL_LENGTH = 120
const MAX_ERROR_LENGTH = 500

function sanitiseLabel(label: string): string {
  let cleaned = ''
  for (const character of label) {
    const code = character.charCodeAt(0)
    cleaned += code < 0x20 || code === 0x7f ? ' ' : character
  }
  const normalised = cleaned.replace(/\s+/g, ' ').trim()
  if (normalised.length === 0) return ''
  return normalised.length > MAX_LABEL_LENGTH
    ? `${normalised.slice(0, MAX_LABEL_LENGTH - 3)}...`
    : normalised
}

function boundErrorText(text: string): string {
  const normalised = text.trim()
  if (normalised.length === 0) return 'unknown error'
  return normalised.length > MAX_ERROR_LENGTH
    ? `${normalised.slice(0, MAX_ERROR_LENGTH - 3)}...`
    : normalised
}

function errorText(error: unknown): string {
  if (error instanceof Error) return boundErrorText(error.message)
  if (typeof error === 'string') return boundErrorText(error)
  try {
    const text = String(error)
    return text === '[object Object]' ? 'unknown error' : boundErrorText(text)
  } catch {
    return 'unknown error'
  }
}

export class RunAbortedError extends Error {
  readonly cause: AbortCause
  readonly code: AbortCause

  constructor(cause: AbortCause, label?: string) {
    const scope = label === undefined ? '' : sanitiseLabel(label)
    const suffix = scope.length > 0 ? ` (${scope})` : ''
    const message =
      cause === 'timeout'
        ? `The run timed out after its wall deadline${suffix}; increase timeoutMs or reduce the work.`
        : `The run was cancelled${suffix}.`
    super(message)
    this.name = 'RunAbortedError'
    this.cause = cause
    this.code = cause
  }
}

export function abortCause(signal: AbortSignal, deadline?: WallDeadline): AbortCause | null {
  if (deadline?.expired()) return 'timeout'
  if (signal.aborted) return 'cancelled'
  return null
}

export function throwIfAborted(signal: AbortSignal, deadline?: WallDeadline): void {
  const cause = abortCause(signal, deadline)
  if (cause) throw new RunAbortedError(cause)
}

/**
 * Race an operation against cancellation and an optional wall deadline. The
 * returned promise rejects without waiting for a hanging operation, while late
 * settlements of the original promise are still consumed to avoid unhandled
 * rejections. Listeners and timers are always released on settlement.
 */
export function raceAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  deadline?: WallDeadline,
  label?: string
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined

    function onAbort(): void {
      const cause = abortCause(signal, deadline)
      if (cause) rejectAbort(cause)
    }

    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      signal.removeEventListener('abort', onAbort)
    }

    const rejectAbort = (cause: AbortCause): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(new RunAbortedError(cause, label))
    }

    Promise.resolve(promise).then(
      (value) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(value)
      },
      (error: unknown) => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      }
    )

    signal.addEventListener('abort', onAbort, { once: true })
    const initialCause = abortCause(signal, deadline)
    if (initialCause) {
      rejectAbort(initialCause)
      return
    }

    if (deadline) {
      const remaining = deadline.remainingMs()
      timer = setTimeout(
        () => {
          timer = undefined
          if (settled) return
          const cause = abortCause(signal, deadline)
          rejectAbort(cause ?? 'timeout')
        },
        remaining > 0 ? remaining : 0
      )
    }
  })
}

/**
 * Run cleanup with a bounded grace period. Cleanup errors and grace overruns
 * are returned as results rather than thrown; late rejections are consumed.
 */
export async function runBoundedCleanup(
  label: string,
  cleanup: () => Promise<void> | void,
  graceMs: number = CLEANUP_GRACE_MS
): Promise<{ ok: boolean; error: string | null }> {
  if (typeof graceMs !== 'number' || !Number.isFinite(graceMs) || graceMs < 0) {
    throw new RangeError('Cleanup graceMs must be a finite non-negative number.')
  }
  const scope = sanitiseLabel(label) || 'cleanup'
  const run = Promise.resolve().then(() => cleanup())

  return new Promise((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const finish = (result: { ok: boolean; error: string | null }): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      resolve(result)
    }

    timer = setTimeout(() => {
      timer = undefined
      finish({ ok: false, error: `Cleanup "${scope}" timed out after ${graceMs} ms.` })
    }, graceMs)

    run.then(
      () => finish({ ok: true, error: null }),
      (error: unknown) =>
        finish({ ok: false, error: `Cleanup "${scope}" failed: ${errorText(error)}` })
    )
  })
}

export function isRunAbortedError(error: unknown): error is RunAbortedError {
  if (error instanceof RunAbortedError) return true
  if (typeof error !== 'object' || error === null) return false
  const candidate = error as { name?: unknown; cause?: unknown; code?: unknown }
  return (
    candidate.name === 'RunAbortedError' &&
    (candidate.cause === 'cancelled' || candidate.cause === 'timeout') &&
    candidate.code === candidate.cause
  )
}
