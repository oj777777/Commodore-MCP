// SPDX-License-Identifier: GPL-3.0-or-later

/** Canonical message when an emulator tool is called without a live session. */
export const NO_VICE_SESSION_MESSAGE = 'No VICE session is running. Call run first.'
/** Canonical message for operations that require a stopped CPU. */
export const SESSION_NOT_STOPPED_MESSAGE = 'The emulator is not stopped.'
/** Canonical capability message for text-monitor-backed operations. */
export const TEXT_MONITOR_UNAVAILABLE_MESSAGE =
  'This VICE build does not expose the text monitor needed for cycles and profiling.'
/** Canonical protocol error when a reply ends without its monitor prompt. */
export const TEXT_MONITOR_PROTOCOL_ERROR =
  'The VICE text monitor reply ended without its prompt; no empty-reply fallback is used.'

export type LivenessErrorCode = 'no-session' | 'text-monitor-unavailable' | 'not-stopped'

export interface LivenessState {
  live: boolean
  hasTextMonitor: boolean
  stopped: boolean
}

/**
 * Resolve the first liveness problem in contract order: no live session,
 * missing text-monitor capability, then wrong CPU state. Capability wins over
 * state so an unsupported build is actionable even while running.
 */
export function livenessError(
  state: LivenessState,
  needs: { textMonitor?: boolean; stopped?: boolean }
): { code: LivenessErrorCode; message: string } | null {
  if (!state.live) return { code: 'no-session', message: NO_VICE_SESSION_MESSAGE }
  if (needs.textMonitor === true && !state.hasTextMonitor) {
    return { code: 'text-monitor-unavailable', message: TEXT_MONITOR_UNAVAILABLE_MESSAGE }
  }
  if (needs.stopped === true && !state.stopped) {
    return { code: 'not-stopped', message: SESSION_NOT_STOPPED_MESSAGE }
  }
  return null
}

/** Minimal structural view of a session used by liveness checks. */
export interface LivenessSessionLike {
  state?: string
  live?: boolean
  textAvailable?: boolean
  textClient?: unknown
}

/** Derive liveness facts from a real session or a lightweight test fake. */
export function livenessStateFor(session: LivenessSessionLike): LivenessState {
  const state = session.state
  const notLiveState = state === 'idle' || state === 'error' || state === 'starting'
  const live = notLiveState
    ? false
    : typeof session.live === 'boolean'
      ? session.live
      : state === 'running' || state === 'stopped'
  const hasTextMonitor =
    typeof session.textAvailable === 'boolean'
      ? session.textAvailable
      : session.textClient !== undefined && session.textClient !== null
  return {
    live,
    hasTextMonitor,
    stopped: state === 'stopped'
  }
}

/** Throw the canonical error for the first unmet liveness requirement. */
export function requireLiveness(
  session: LivenessSessionLike,
  needs: { textMonitor?: boolean; stopped?: boolean }
): void {
  const error = livenessError(livenessStateFor(session), needs)
  if (error) throw new Error(error.message)
}
