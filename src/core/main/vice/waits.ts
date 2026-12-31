// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { normaliseRegisters } from '../../shared/registers'
import {
  abortCause,
  createWallDeadline,
  isRunAbortedError,
  raceAbort,
  RunAbortedError
} from './cancellation'
import { createOwnedCheckpoint, deleteOwnedCheckpoint } from './checkpoints'
import type { ViceControl } from './control'
import {
  conditionExpression,
  normalizeWaitCondition,
  rasterCondition,
  type NormalizedWaitRequest,
  type WaitCondition,
  type WaitEdge,
  type WaitExecutionResult,
  type WaitGranularity,
  type WaitHost,
  type WaitRetryEntry,
  type WaitStopObservation
} from './conditions'
import type { TimingSnapshot } from './control'
import type { CheckpointOptions, ViceRegisterMap } from './client'
import {
  hashMemoryRange,
  readMemoryRangeWithSpace,
  type MemorySpaceReader,
  type MemorySpaceSelector
} from './memorySpaces'
import { machineProfile } from './machineProfiles'
import type { ViceSession } from './session'

export type {
  NormalizedWaitRequest,
  WaitExecutionResult,
  WaitGranularity,
  WaitHost,
  WaitRequestCommon,
  WaitRetryEntry,
  WaitRetryPolicy,
  WaitStopObservation
} from './conditions'

const DEFAULT_WAIT_TIMEOUT_MS = 10_000
const MAX_WAIT_TIMEOUT_MS = 300_000
const MAX_CONDITIONS = 8
const MAX_WAIT_FRAMES = 3600
const MAX_COMBINED_EXPRESSION_BYTES = 255
const WAIT_CHECKPOINT: CheckpointOptions = {
  start: 0x0000,
  end: 0xffff,
  // OP 4 is an execution checkpoint. Not temporary: VICE 3.9 deletes a
  // temporary checkpoint on its first hit, and this range includes the current
  // PC, so it would vanish before the condition is attached.
  operation: 0x04,
  stop: true,
  enabled: true,
  temporary: false
}

const REQUEST_FIELDS = new Set([
  'condition',
  'conditions',
  'mode',
  'timeoutMs',
  'minFrames',
  'afterFrame',
  'maxFrames',
  'retry',
  'resume'
])

const RETRY_FIELDS = new Set(['maxAttempts', 'falseStopRetries'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isDefaultSpace(condition: WaitCondition): boolean {
  if (condition.type !== 'memory' && condition.type !== 'memoryHash') return true
  return (
    (condition.bank === undefined || condition.bank === 'default') &&
    condition.io !== true &&
    condition.colorRam !== true
  )
}

function selectorFor(condition: WaitCondition): MemorySpaceSelector {
  if (condition.type !== 'memory' && condition.type !== 'memoryHash') return {}
  return {
    ...(condition.bank !== undefined ? { bank: condition.bank } : {}),
    ...(condition.io === true ? { io: true } : {}),
    ...(condition.colorRam === true ? { colorRam: true } : {})
  }
}

function placeholderValue(condition: WaitCondition): number | undefined {
  if (condition.type === 'memory') return condition.size === 1 ? 0xff : 0xffff
  if (condition.type === 'register') return condition.register === 'PC' ? 0xffff : 0xff
  return undefined
}

function buildCombinedExpression(
  conditions: readonly WaitCondition[],
  mode: 'all' | 'any',
  baselines: ReadonlyMap<number, number | string> | undefined,
  placeholders: boolean
): string {
  if (conditions.length === 0) throw new Error('A wait needs at least one condition.')
  const expressions = conditions.map((condition, index) => {
    if (condition.type !== 'memory' && condition.type !== 'register') {
      throw new Error('Only memory and register conditions use a combined VICE expression.')
    }
    if (condition.compare === 'changed') {
      const baseline = baselines?.get(index)
      if (typeof baseline === 'number') {
        return conditionExpression(condition, baseline)
      }
      if (!placeholders) {
        throw new Error('A changed condition needs its recorded initial value.')
      }
      const placeholder = placeholderValue(condition) ?? 0
      return conditionExpression(condition, placeholder)
    }
    return conditionExpression(condition)
  })
  if (expressions.length === 1) return expressions[0]!
  const joiner = mode === 'all' ? ' && ' : ' || '
  return expressions.map((expression) => `(${expression})`).join(joiner)
}

function assertCombinedExpressionLength(expression: string): void {
  const bytes = Buffer.byteLength(expression, 'utf8')
  if (bytes > MAX_COMBINED_EXPRESSION_BYTES) {
    throw new Error(
      `Combined wait expression is ${bytes} UTF-8 bytes; VICE accepts at most ${MAX_COMBINED_EXPRESSION_BYTES}. Split the conditions into sequential waits.`
    )
  }
}

function invertConditionExpression(condition: WaitCondition): string {
  if (condition.type !== 'memory' && condition.type !== 'register') {
    throw new Error('Only boolean memory and register conditions can be inverted.')
  }
  if (condition.compare === 'changed') {
    throw new Error('A changed condition is not inverted.')
  }
  const inverse: Record<string, string> = {
    eq: 'ne',
    ne: 'eq',
    lt: 'gte',
    lte: 'gt',
    gt: 'lte',
    gte: 'lt'
  }
  const compare = inverse[condition.compare] as typeof condition.compare
  return conditionExpression({ ...condition, compare })
}

function validateIntegerField(label: string, value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${label} must be an integer between ${min} and ${max}.`)
  }
  return value
}

/**
 * Validate and normalize a wait request. Exactly one of `condition` or
 * `conditions` (1..8) is accepted; mode is only valid with `conditions`.
 */
export function validateWaitRequest(input: unknown): NormalizedWaitRequest {
  if (!isRecord(input)) {
    throw new Error('Wait request must be an object with a condition or conditions.')
  }
  for (const key of Object.keys(input)) {
    if (!REQUEST_FIELDS.has(key)) {
      throw new Error(`Unknown wait request field "${key}".`)
    }
  }
  const hasCondition = input.condition !== undefined
  const hasConditions = input.conditions !== undefined
  if (hasCondition === hasConditions) {
    throw new Error('Provide exactly one of condition or conditions, not both or neither.')
  }

  let conditions: WaitCondition[]
  let mode: 'all' | 'any' = 'all'
  if (hasCondition) {
    if (input.mode !== undefined) {
      throw new Error('mode is only allowed with conditions, not with a single condition.')
    }
    conditions = [normalizeWaitCondition(input.condition)]
  } else {
    if (
      !Array.isArray(input.conditions) ||
      input.conditions.length < 1 ||
      input.conditions.length > MAX_CONDITIONS
    ) {
      throw new Error(`conditions must be an array of 1 to ${MAX_CONDITIONS} wait conditions.`)
    }
    conditions = input.conditions.map((condition) => normalizeWaitCondition(condition))
    for (const condition of conditions) {
      if (
        condition.type !== 'memory' &&
        condition.type !== 'register' &&
        condition.type !== 'memoryHash' &&
        condition.type !== 'frame'
      ) {
        throw new Error(
          'Multi-condition waits only support memory, register, memoryHash or frame conditions; run raster or expression conditions as sequential waits.'
        )
      }
    }
    if (input.mode !== undefined) {
      if (input.mode !== 'all' && input.mode !== 'any') {
        throw new Error('mode must be "all" or "any".')
      }
      mode = input.mode
    }
  }

  const timeoutMs =
    input.timeoutMs === undefined
      ? DEFAULT_WAIT_TIMEOUT_MS
      : validateIntegerField('timeoutMs', input.timeoutMs, 1, MAX_WAIT_TIMEOUT_MS)
  const minFrames =
    input.minFrames === undefined
      ? 0
      : validateIntegerField('minFrames', input.minFrames, 0, MAX_WAIT_FRAMES)
  let afterFrame: number | undefined
  if (input.afterFrame !== undefined) {
    if (
      typeof input.afterFrame !== 'number' ||
      !Number.isInteger(input.afterFrame) ||
      input.afterFrame < 0
    ) {
      throw new Error('afterFrame must be a non-negative integer.')
    }
    afterFrame = input.afterFrame
  }
  let maxFrames: number | undefined
  if (input.maxFrames !== undefined) {
    maxFrames = validateIntegerField('maxFrames', input.maxFrames, 1, MAX_WAIT_FRAMES)
  }

  let maxAttempts = 3
  let falseStopRetries = 2
  if (input.retry !== undefined) {
    if (!isRecord(input.retry)) {
      throw new Error('retry must be an object with optional maxAttempts and falseStopRetries.')
    }
    for (const key of Object.keys(input.retry)) {
      if (!RETRY_FIELDS.has(key)) {
        throw new Error(`Unknown retry field "${key}".`)
      }
    }
    if (input.retry.maxAttempts !== undefined) {
      maxAttempts = validateIntegerField('retry.maxAttempts', input.retry.maxAttempts, 1, 5)
    }
    if (input.retry.falseStopRetries !== undefined) {
      falseStopRetries = validateIntegerField(
        'retry.falseStopRetries',
        input.retry.falseStopRetries,
        0,
        5
      )
    }
  }

  let resume = false
  if (input.resume !== undefined) {
    if (typeof input.resume !== 'boolean') throw new Error('resume must be a boolean.')
    resume = input.resume
  }

  const granularity = resolveWaitGranularity(conditions)
  let combinedExpression: string | undefined
  if (
    granularity === 'stop' &&
    conditions.every((condition) => condition.type === 'memory' || condition.type === 'register')
  ) {
    const hasChanged = conditions.some(
      (condition) =>
        (condition.type === 'memory' || condition.type === 'register') &&
        condition.compare === 'changed'
    )
    if (hasChanged) {
      assertCombinedExpressionLength(buildCombinedExpression(conditions, mode, undefined, true))
    } else {
      combinedExpression = buildCombinedExpression(conditions, mode, undefined, false)
      assertCombinedExpressionLength(combinedExpression)
    }
  }

  return {
    conditions,
    mode,
    timeoutMs,
    minFrames,
    ...(afterFrame !== undefined ? { afterFrame } : {}),
    ...(maxFrames !== undefined ? { maxFrames } : {}),
    retry: { maxAttempts, falseStopRetries },
    resume,
    granularity,
    ...(combinedExpression !== undefined ? { combinedExpression } : {})
  }
}

/** Choose stop-checkpoint or deterministic frame-poll granularity. */
export function resolveWaitGranularity(conditions: readonly WaitCondition[]): WaitGranularity {
  if (conditions.length === 0) throw new Error('A wait needs at least one condition.')
  const normalized = conditions.map((condition) => normalizeWaitCondition(condition))
  if (normalized.length === 1) {
    const condition = normalized[0]!
    if (condition.type === 'memory' || condition.type === 'register') {
      return isDefaultSpace(condition) ? 'stop' : 'frame-poll'
    }
    if (condition.type === 'raster' || condition.type === 'expression') return 'stop'
    return 'frame-poll'
  }
  for (const condition of normalized) {
    if (
      condition.type !== 'memory' &&
      condition.type !== 'register' &&
      condition.type !== 'memoryHash' &&
      condition.type !== 'frame'
    ) {
      throw new Error(
        'Multi-condition waits only support memory, register, memoryHash or frame conditions; run raster or expression conditions as sequential waits.'
      )
    }
  }
  if (
    normalized.every(
      (condition) =>
        (condition.type === 'memory' || condition.type === 'register') && isDefaultSpace(condition)
    )
  ) {
    assertCombinedExpressionLength(buildCombinedExpression(normalized, 'all', undefined, true))
    return 'stop'
  }
  return 'frame-poll'
}

class MaxFramesError extends Error {
  constructor(maxFrames: number) {
    super(
      `Wait exceeded maxFrames ${maxFrames} before the condition was met; increase maxFrames or shorten the wait.`
    )
    this.name = 'MaxFramesError'
  }
}

class ForeignWaitStopError extends Error {
  readonly breakpoint: { checkpoint: number; pc: number } | undefined

  constructor(breakpoint?: { checkpoint: number; pc: number }) {
    super('Wait stopped at a foreign checkpoint.')
    this.name = 'ForeignWaitStopError'
    this.breakpoint = breakpoint
  }
}

type AttemptOutcome =
  | { kind: 'success'; alreadyTrue?: boolean; checkpoint?: number }
  | { kind: 'timeout' }
  | { kind: 'cancelled' }
  | { kind: 'foreign'; breakpoint?: { checkpoint: number; pc: number } }
  | { kind: 'not-met' }
  | { kind: 'retry'; reason: WaitRetryEntry['reason']; resetEdges?: boolean }

function compareValue(actual: number, compare: string, expected: number): boolean {
  switch (compare) {
    case 'eq':
      return actual === expected
    case 'ne':
    case 'changed':
      return actual !== expected
    case 'lt':
      return actual < expected
    case 'lte':
      return actual <= expected
    case 'gt':
      return actual > expected
    case 'gte':
      return actual >= expected
    default:
      return false
  }
}

function registerValue(
  registers: ViceRegisterMap,
  register: Extract<WaitCondition, { type: 'register' }>['register']
): number {
  const normalised = normaliseRegisters(registers)
  switch (register) {
    case 'A':
      return normalised.a
    case 'X':
      return normalised.x
    case 'Y':
      return normalised.y
    case 'SP':
      return normalised.sp
    case 'PC':
      return normalised.pc
    case 'FL':
      return normalised.flags
  }
}

function combineMet(met: readonly boolean[], mode: 'all' | 'any'): boolean {
  return mode === 'all' ? met.every(Boolean) : met.some(Boolean)
}

function classifyTransient(error: unknown): WaitRetryEntry['reason'] | null {
  const message = errorMessage(error)
  if (/reply ended without its prompt/i.test(message)) return null
  if (
    /does not expose|not supported|unsupported|unavailable|capability|outside|invalid|out of range|must be/i.test(
      message
    )
  ) {
    return null
  }
  if (
    /disconnect|busy|text monitor.*timed out|text monitor.*reset|text monitor.*closed|text command|protocol error|socket|connection|EPIPE|ECONNRESET|ECONNREFUSED|not connected/i.test(
      message
    )
  ) {
    return 'transport-transient'
  }
  if (/stopwatch/i.test(message)) return 'stopwatch-read'
  if (/position/i.test(message)) return 'position-read'
  return null
}

function isDeliberateTimeout(error: unknown): boolean {
  const message = errorMessage(error)
  return /VICE did not stop within|Frame stepping timed out|Raster breakpoint timed out/i.test(
    message
  )
}

function fallbackPosition(lastPosition?: TimingSnapshot): TimingSnapshot {
  return (
    lastPosition ?? {
      cycles: 0,
      frame: 0,
      rasterLine: 0,
      rasterCycle: 0,
      videoStandard: 'PAL',
      cyclesPerLine: 63,
      linesPerFrame: 312,
      frameBoundaryLine: 250,
      atFrameBoundary: false
    }
  )
}

interface ViceWaitHostOptions {
  signal?: AbortSignal
  now?: () => number
}

/**
 * Real VICE host adapter used by tools, batch steps and the control layer. It
 * owns only wait checkpoints (owner `wait`) and readers from the shared memory
 * space/checksum foundations.
 */
export function createViceWaitHost(
  session: ViceSession,
  control: ViceControl,
  options: ViceWaitHostOptions = {}
): WaitHost {
  const armed = new Map<number, WaitCondition>()
  const now = options.now ?? Date.now

  const readRegisters = async (): Promise<ViceRegisterMap> => session.registers()

  const rasterProfile = (): ReturnType<typeof machineProfile> => {
    const videoStandard = (control as { videoStandard?: 'PAL' | 'NTSC' }).videoStandard ?? 'PAL'
    return machineProfile(control.machine, videoStandard)
  }

  const assertRasterGeometryAvailable = (): ReturnType<typeof machineProfile> => {
    const profile = rasterProfile()
    if (profile.linesPerFrame === null || profile.cyclesPerLine === null) {
      throw new Error(
        `Raster breakpoints are not supported on ${profile.machine}; VIC-II raster geometry is unavailable.`
      )
    }
    return profile
  }

  const validateRasterCondition = (condition: WaitCondition): void => {
    if (condition.type !== 'raster') return
    const profile = assertRasterGeometryAvailable()
    if (
      !Number.isInteger(condition.line) ||
      condition.line < 0 ||
      condition.line >= (profile.linesPerFrame as number)
    ) {
      throw new Error(
        `Raster line must be an integer between 0 and ${(profile.linesPerFrame as number) - 1}.`
      )
    }
    if (
      condition.cycle !== undefined &&
      (!Number.isInteger(condition.cycle) ||
        condition.cycle < 0 ||
        condition.cycle >= (profile.cyclesPerLine as number))
    ) {
      throw new Error(
        `Raster cycle must be an integer between 0 and ${(profile.cyclesPerLine as number) - 1}.`
      )
    }
  }

  return {
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    sessionGeneration: () =>
      typeof session.stateGeneration === 'number' ? session.stateGeneration : 0,
    state: () => (session.state === 'running' ? 'running' : 'stopped'),
    readRegisters,
    readMemory: async (address, size, condition) => {
      if (isDefaultSpace(condition)) {
        const bytes = await session.readMemory(address, address + size - 1)
        const low = bytes[0] ?? 0
        if (size === 1) return low
        const high = bytes[1] ?? 0
        return low + high * 256
      }
      const { bytes } = await readMemoryRangeWithSpace(
        session as unknown as MemorySpaceReader,
        address,
        size,
        selectorFor(condition),
        control.machine
      )
      const low = bytes[0] ?? 0
      if (size === 1) return low
      const high = bytes[1] ?? 0
      return low + high * 256
    },
    readMemoryHash: async (condition) => {
      const result = await hashMemoryRange(
        session as unknown as MemorySpaceReader,
        condition.address,
        condition.length,
        condition.algorithm ?? 'fnv1a32',
        selectorFor(condition),
        control.machine
      )
      return result.digest
    },
    readFrame: async () => control.frame,
    readPosition: async () => control.timing(),
    validateCondition: (condition) => {
      validateRasterCondition(condition)
    },
    readRaster: async () => {
      assertRasterGeometryAvailable()
      const position = await control.timing()
      return { line: position.rasterLine, cycle: position.rasterCycle }
    },
    armStop: async (condition, owner, expression) => {
      if (owner !== 'wait') throw new Error('Wait checkpoints must use owner "wait".')
      validateRasterCondition(condition)
      let effective = expression
      if (effective === undefined) {
        if (condition.type === 'raster') effective = rasterCondition(condition.line)
        else if (condition.type === 'memory' || condition.type === 'register') {
          effective = conditionExpression(condition)
        } else if (condition.type === 'expression') {
          effective = conditionExpression(condition)
        } else {
          throw new Error(`${condition.type} conditions do not arm a VICE checkpoint.`)
        }
      }
      const checkpoint = await createOwnedCheckpoint(session, 'wait', WAIT_CHECKPOINT, {
        rearmable: true
      })
      try {
        await session.setCondition(checkpoint, effective)
      } catch (error) {
        await deleteOwnedCheckpoint(session, 'wait', checkpoint).catch(() => undefined)
        throw error
      }
      armed.set(checkpoint, condition)
      return checkpoint
    },
    deleteStop: async (checkpoint, owner) => {
      if (owner !== 'wait') throw new Error('Wait checkpoints must use owner "wait".')
      await deleteOwnedCheckpoint(session, 'wait', checkpoint)
      armed.delete(checkpoint)
    },
    resume: async () => {
      await session.run()
    },
    halt: async () => {
      await control.halt()
    },
    advanceFrame: async (signal, deadline) => {
      const cause = abortCause(signal, deadline)
      if (cause) throw new RunAbortedError(cause, 'wait')
      const remaining = deadline.remainingMs()
      if (remaining <= 0) throw new RunAbortedError('timeout', 'wait')
      const result = await control.frameAdvance({
        count: 1,
        align: false,
        resume: false,
        timeoutMs: Math.max(1, Math.ceil(remaining))
      })
      if (abortCause(signal, deadline)) {
        throw new RunAbortedError(abortCause(signal, deadline)!, 'wait')
      }
      if (result.breakpoint !== undefined) {
        throw new ForeignWaitStopError(result.breakpoint)
      }
      if (!result.completed || result.framesAdvanced < 1) {
        throw new Error('Wait frame stepping did not cross the next frame boundary.')
      }
    },
    waitForStop: async (signal, deadline) => {
      if (signal.aborted) {
        return { kind: 'abort', pc: 0, registers: {} }
      }
      const remaining = deadline.remainingMs()
      if (remaining <= 0) {
        return { kind: 'timeout', pc: 0, registers: {} }
      }
      let stop: {
        pc?: number
        checkpoint?: number
        registers?: ViceRegisterMap
      }
      try {
        const waitPromise = session.waitForStop(Math.max(1, Math.ceil(remaining)), signal, {
          // Ignore unattributed monitor-trap stops from text-monitor reads;
          // wait stops are our checkpoint, a foreign checkpoint, timeout/abort.
          requireCheckpoint: true
        })
        stop = await waitPromise
      } catch (error) {
        if (signal.aborted || /cancelled/i.test(errorMessage(error))) {
          return { kind: 'abort', pc: 0, registers: {} }
        }
        if (/VICE did not stop within/i.test(errorMessage(error)) || deadline.expired()) {
          return { kind: 'timeout', pc: 0, registers: {} }
        }
        throw error
      }
      const registers = stop.registers ?? {}
      const pc = stop.pc ?? normaliseRegisters(registers).pc
      if (stop.checkpoint === undefined) {
        return { kind: 'halt', pc, registers }
      }
      const condition = armed.get(stop.checkpoint)
      if (condition === undefined) {
        return { kind: 'foreign', checkpoint: stop.checkpoint, pc, registers }
      }
      if (condition.type === 'raster' && condition.cycle !== undefined) {
        let steps = 0
        let position = await control.timing()
        while (
          position.rasterLine === condition.line &&
          position.rasterCycle < condition.cycle &&
          steps < 1024
        ) {
          await session.step()
          steps += 1
          position = await control.timing()
        }
        const finalRegisters = await session.registers()
        return {
          kind: 'checkpoint',
          checkpoint: stop.checkpoint,
          pc: normaliseRegisters(finalRegisters).pc,
          registers: finalRegisters
        }
      }
      return { kind: 'checkpoint', checkpoint: stop.checkpoint, pc, registers }
    },
    now
  }
}

/**
 * Execute one normalized wait request against a host. The wall deadline bounds
 * the whole call including gates, frame polls and retries; retries never reset
 * it. Listener arming precedes every resume, generation changes discard stale
 * results, and every owned checkpoint is deleted in `finally`.
 */
export async function executeWait(
  request: NormalizedWaitRequest,
  host: WaitHost,
  externalSignal?: AbortSignal
): Promise<WaitExecutionResult> {
  const signal = externalSignal ?? host.signal ?? new AbortController().signal
  const startedAt = host.now()
  const deadline = createWallDeadline(request.timeoutMs, () => host.now())
  const conditions = request.conditions
  const mode = request.mode
  const granularity = request.granularity
  const retries: WaitRetryEntry[] = []
  let attempts = 0
  let falseStopUsed = 0
  let framesAdvanced = 0
  let activeCheckpoint: number | undefined
  let lastPosition: TimingSnapshot | undefined
  let lastPc: number | undefined
  const baselines = new Map<number, number | string>()
  const seenFalse = new Map<number, boolean>()
  const metConditions = conditions.map(() => false)

  const elapsed = (): number => {
    const byDeadline = deadline.elapsedMs()
    const byHost = Math.max(0, host.now() - startedAt)
    return Math.max(byDeadline, byHost)
  }

  const throwIfAborted = (): void => {
    const cause = abortCause(signal, deadline)
    if (cause) throw new RunAbortedError(cause, 'wait')
  }

  const releaseActive = async (): Promise<void> => {
    if (activeCheckpoint === undefined) return
    const checkpoint = activeCheckpoint
    activeCheckpoint = undefined
    await host.deleteStop(checkpoint, 'wait')
  }

  const capturePosition = async (
    bestEffort: boolean
  ): Promise<{ position: TimingSnapshot; cycles: number; pc: number }> => {
    if (bestEffort) {
      for (let tries = 0; tries < 2; tries += 1) {
        try {
          const position = await host.readPosition()
          const registers = await host.readRegisters()
          const pc = normaliseRegisters(registers).pc
          lastPosition = position
          lastPc = pc
          return { position, cycles: position.cycles, pc }
        } catch {
          if (tries === 0) {
            try {
              await host.halt()
            } catch {
              // Best effort only: a timeout/cancel result is still preferable.
            }
          }
        }
      }
      const position = fallbackPosition(lastPosition)
      return { position, cycles: position.cycles, pc: lastPc ?? 0 }
    }

    let lastError: unknown
    for (let tries = 0; tries < 3; tries += 1) {
      const cause = abortCause(signal, deadline)
      if (cause) throw new RunAbortedError(cause, 'wait')
      try {
        const position = await host.readPosition()
        const registers = await host.readRegisters()
        const pc = normaliseRegisters(registers).pc
        lastPosition = position
        lastPc = pc
        return { position, cycles: position.cycles, pc }
      } catch (error) {
        lastError = error
        if (isRunAbortedError(error)) throw error
        const retryCause = abortCause(signal, deadline)
        if (retryCause) throw new RunAbortedError(retryCause, 'wait')
        const reason = classifyTransient(error)
        if (reason === null || tries === 2) throw error
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError))
  }

  const buildConditions = (): Array<{ index: number; type: string; met: boolean }> =>
    conditions.map((condition, index) => ({
      index,
      type: condition.type,
      met: metConditions[index] === true
    }))

  const buildMatchedIndex = (conditionMet: boolean): number | null => {
    if (!conditionMet) return null
    const index = metConditions.findIndex(Boolean)
    return index === -1 ? null : index
  }

  const buildResult = (
    kind: 'success' | 'timeout' | 'cancelled' | 'foreign' | 'failure',
    fields: {
      snapshot: { position: TimingSnapshot; cycles: number; pc: number }
      sessionGeneration: number
      checkpoint?: number
      alreadyTrue?: boolean
      breakpoint?: { checkpoint: number; pc: number }
    }
  ): WaitExecutionResult => {
    const conditionMet = kind === 'success'
    const timedOut = kind === 'timeout'
    if (conditionMet && conditions.length === 1) metConditions[0] = true
    return {
      conditionMet,
      timedOut,
      elapsedMs: elapsed(),
      position: fields.snapshot.position,
      cycles: fields.snapshot.cycles,
      pc: fields.snapshot.pc,
      ...(fields.checkpoint !== undefined ? { checkpoint: fields.checkpoint } : {}),
      ...(kind === 'success' && fields.alreadyTrue === true ? { alreadyTrue: true } : {}),
      ...(kind === 'foreign' && fields.breakpoint !== undefined
        ? { breakpoint: fields.breakpoint }
        : {}),
      conditions: buildConditions(),
      matchedIndex: buildMatchedIndex(conditionMet),
      granularity,
      framesAdvanced,
      attempts,
      retries: [...retries],
      minFrameSatisfied: framesAdvanced >= request.minFrames,
      sessionGeneration: fields.sessionGeneration
    }
  }

  const haltBestEffort = async (): Promise<void> => {
    try {
      await host.halt()
    } catch {
      // Best effort: cleanup/result errors still take precedence.
    }
  }

  const finalizeSuccess = async (
    outcome: { kind: 'success'; alreadyTrue?: boolean; checkpoint?: number },
    attemptGeneration: number
  ): Promise<
    | { kind: 'result'; result: WaitExecutionResult }
    | { kind: 'retry'; reason: 'session-generation-changed'; resetEdges: true }
    | { kind: 'aborted'; cause: 'timeout' | 'cancelled' }
  > => {
    const checkpoint = outcome.checkpoint
    let cleanupError: unknown
    try {
      await releaseActive()
    } catch (error) {
      cleanupError = error
    }
    if (cleanupError !== undefined) {
      if (host.state() === 'running') await haltBestEffort()
      throw cleanupError
    }
    if (host.sessionGeneration() !== attemptGeneration) {
      return { kind: 'retry', reason: 'session-generation-changed', resetEdges: true }
    }
    let snapshot: { position: TimingSnapshot; cycles: number; pc: number }
    try {
      snapshot = await capturePosition(false)
    } catch (error) {
      if (isRunAbortedError(error)) {
        metConditions.fill(false)
        return { kind: 'aborted', cause: error.cause }
      }
      throw error
    }
    if (host.sessionGeneration() !== attemptGeneration) {
      return { kind: 'retry', reason: 'session-generation-changed', resetEdges: true }
    }
    if (request.resume) {
      // The final user-visible resume is a terminal policy: fence generation
      // before it, execute it exactly once, and never retry after it.
      await host.resume()
    } else if (host.state() === 'running') {
      await haltBestEffort()
    }
    return {
      kind: 'result',
      result: buildResult('success', {
        snapshot,
        sessionGeneration: attemptGeneration,
        ...(checkpoint !== undefined ? { checkpoint } : {}),
        ...(outcome.alreadyTrue === true ? { alreadyTrue: true } : {})
      })
    }
  }

  const finalizeOutcome = async (
    outcome:
      | { kind: 'timeout' }
      | { kind: 'cancelled' }
      | { kind: 'foreign'; breakpoint?: { checkpoint: number; pc: number } }
      | { kind: 'failure' }
  ): Promise<WaitExecutionResult> => {
    let cleanupError: unknown
    try {
      await releaseActive()
    } catch (error) {
      cleanupError = error
    }
    if (outcome.kind === 'timeout' || outcome.kind === 'cancelled' || host.state() === 'running') {
      await haltBestEffort()
    }
    const snapshot = await capturePosition(true)
    if (!request.resume && host.state() === 'running') {
      await haltBestEffort()
    }
    if (cleanupError !== undefined) throw cleanupError
    if (request.resume && outcome.kind === 'timeout') {
      await host.resume()
    }
    return buildResult(outcome.kind, {
      snapshot,
      sessionGeneration: host.sessionGeneration(),
      ...(outcome.kind === 'foreign' && outcome.breakpoint !== undefined
        ? { breakpoint: outcome.breakpoint }
        : {})
    })
  }

  const preAborted = async (): Promise<WaitExecutionResult> => ({
    conditionMet: false,
    timedOut: false,
    elapsedMs: 0,
    position: fallbackPosition(lastPosition),
    cycles: 0,
    pc: 0,
    conditions: buildConditions(),
    matchedIndex: null,
    granularity,
    framesAdvanced: 0,
    attempts: 0,
    retries: [],
    minFrameSatisfied: request.minFrames === 0,
    sessionGeneration: host.sessionGeneration()
  })

  if (signal.aborted) return preAborted()

  const resumeAndObserve = async (): Promise<WaitStopObservation> => {
    const controller = new AbortController()
    const onAbort = (): void => controller.abort()
    if (signal.aborted) controller.abort()
    else signal.addEventListener('abort', onAbort, { once: true })
    const stopPromise = host.waitForStop(controller.signal, deadline)
    stopPromise.catch(() => undefined)
    try {
      const cause = abortCause(signal, deadline)
      if (cause) throw new RunAbortedError(cause, 'wait')
      await host.resume()
      return await raceAbort(stopPromise, controller.signal, deadline, 'wait')
    } catch (error) {
      controller.abort()
      throw error
    } finally {
      signal.removeEventListener('abort', onAbort)
      controller.abort()
    }
  }

  const advanceOneFrame = async (): Promise<void> => {
    throwIfAborted()
    await host.advanceFrame(signal, deadline)
    framesAdvanced += 1
  }

  const readRaw = async (index: number): Promise<number | string> => {
    const condition = conditions[index]!
    if (condition.type === 'memory') {
      return host.readMemory(condition.address, condition.size, condition)
    }
    if (condition.type === 'register') {
      return registerValue(await host.readRegisters(), condition.register)
    }
    if (condition.type === 'memoryHash') {
      return host.readMemoryHash(condition)
    }
    if (condition.type === 'frame') {
      return host.readFrame()
    }
    throw new Error('Raster and expression conditions do not have a host-evaluated value.')
  }

  const captureBaselines = async (): Promise<void> => {
    for (let index = 0; index < conditions.length; index += 1) {
      const condition = conditions[index]!
      if (
        (condition.type === 'memory' ||
          condition.type === 'register' ||
          condition.type === 'memoryHash') &&
        condition.compare === 'changed' &&
        !baselines.has(index)
      ) {
        baselines.set(index, await readRaw(index))
      }
    }
  }

  const predicateAt = (index: number, raw: number | string): boolean => {
    const condition = conditions[index]!
    if (condition.type === 'memory' || condition.type === 'register') {
      if (condition.compare === 'changed') return raw !== baselines.get(index)
      return compareValue(raw as number, condition.compare, condition.value as number)
    }
    if (condition.type === 'memoryHash') {
      if (condition.compare === 'changed') return raw !== baselines.get(index)
      if (condition.compare === 'eq') return raw === condition.expected
      return raw !== condition.expected
    }
    if (condition.type === 'frame') return (raw as number) >= condition.frame
    return false
  }

  const evaluateHostConditions = async (
    attemptGeneration: number,
    conditionIndexes: readonly number[]
  ): Promise<{ predicates: boolean[]; stale: boolean }> => {
    const predicates = conditions.map(() => false)
    for (const index of conditionIndexes) {
      predicates[index] = predicateAt(index, await readRaw(index))
    }
    if (host.sessionGeneration() !== attemptGeneration) {
      return { predicates, stale: true }
    }
    return { predicates, stale: false }
  }

  const applyEdges = (predicates: readonly boolean[], indexes: readonly number[]): boolean[] => {
    const effective = conditions.map(() => false)
    for (const index of indexes) {
      const condition = conditions[index]!
      if (
        (condition.type === 'memory' ||
          condition.type === 'register' ||
          condition.type === 'memoryHash') &&
        condition.compare !== 'changed'
      ) {
        const edge: WaitEdge = condition.edge ?? 'rising'
        if (edge === 'level') {
          effective[index] = predicates[index] === true
        } else if (!predicates[index]) {
          seenFalse.set(index, true)
          effective[index] = false
        } else {
          effective[index] = seenFalse.get(index) === true
        }
      } else {
        effective[index] = predicates[index] === true
      }
      metConditions[index] = effective[index]
    }
    return effective
  }

  const satisfyingGates = async (): Promise<boolean> => {
    for (;;) {
      throwIfAborted()
      const frame = request.afterFrame !== undefined ? await host.readFrame() : undefined
      const minSatisfied = framesAdvanced >= request.minFrames
      const afterSatisfied =
        request.afterFrame === undefined || (frame as number) >= request.afterFrame
      if (minSatisfied && afterSatisfied) return true
      if (request.maxFrames !== undefined && framesAdvanced >= request.maxFrames) {
        throw new MaxFramesError(request.maxFrames)
      }
      await advanceOneFrame()
    }
  }

  const runStopMemoryRegister = async (
    attemptGeneration: number,
    isInitialAttempt: boolean
  ): Promise<AttemptOutcome> => {
    for (;;) {
      throwIfAborted()
      if (host.sessionGeneration() !== attemptGeneration) {
        return { kind: 'retry', reason: 'session-generation-changed', resetEdges: true }
      }
      const indexes = conditions.map((_, index) => index)
      const { predicates, stale } = await evaluateHostConditions(attemptGeneration, indexes)
      if (stale) {
        return { kind: 'retry', reason: 'session-generation-changed', resetEdges: true }
      }
      const effective = applyEdges(predicates, indexes)
      if (combineMet(effective, mode)) {
        return {
          kind: 'success',
          ...(isInitialAttempt && attempts === 1 && framesAdvanced === 0
            ? { alreadyTrue: true }
            : {})
        }
      }

      const waitingFalse = indexes.filter((index) => {
        const condition = conditions[index]!
        return (
          (condition.type === 'memory' || condition.type === 'register') &&
          condition.compare !== 'changed' &&
          (condition.edge ?? 'rising') === 'rising' &&
          predicates[index] === true &&
          seenFalse.get(index) !== true
        )
      })
      const expressions = conditions.map((condition, index) => {
        if (condition.type !== 'memory' && condition.type !== 'register') {
          throw new Error('Only memory and register conditions use stop checkpoints.')
        }
        return condition.compare === 'changed'
          ? conditionExpression(condition, baselines.get(index) as number)
          : conditionExpression(condition)
      })
      let trigger: string
      if (waitingFalse.length > 0) {
        const inverses = waitingFalse.map((index) => invertConditionExpression(conditions[index]!))
        if (mode === 'all') {
          trigger =
            inverses.length === 1 ? inverses[0]! : inverses.map((item) => `(${item})`).join(' || ')
        } else {
          const others = indexes
            .filter((index) => !waitingFalse.includes(index))
            .map((index) => expressions[index]!)
          const pieces = [...inverses, ...others]
          trigger =
            pieces.length === 1 ? pieces[0]! : pieces.map((item) => `(${item})`).join(' || ')
        }
      } else {
        trigger = buildCombinedExpression(conditions, mode, baselines, false)
      }
      assertCombinedExpressionLength(trigger)
      const checkpoint = await host.armStop(conditions[0]!, 'wait', trigger)
      activeCheckpoint = checkpoint

      let observation: WaitStopObservation
      try {
        observation = await resumeAndObserve()
      } catch (error) {
        if (isRunAbortedError(error)) {
          if (error.cause === 'timeout') return { kind: 'timeout' }
          return { kind: 'cancelled' }
        }
        if (isDeliberateTimeout(error)) return { kind: 'timeout' }
        throw error
      }
      if (observation.kind === 'timeout') return { kind: 'timeout' }
      if (observation.kind === 'abort') return { kind: 'cancelled' }
      if (host.sessionGeneration() !== attemptGeneration) {
        return { kind: 'retry', reason: 'session-generation-changed', resetEdges: true }
      }
      if (
        observation.kind === 'foreign' ||
        observation.kind === 'halt' ||
        observation.checkpoint !== checkpoint
      ) {
        return {
          kind: 'foreign',
          ...(observation.kind === 'foreign' && observation.checkpoint !== undefined
            ? { breakpoint: { checkpoint: observation.checkpoint, pc: observation.pc } }
            : {})
        }
      }

      const verify = await evaluateHostConditions(attemptGeneration, indexes)
      if (verify.stale) {
        return { kind: 'retry', reason: 'session-generation-changed', resetEdges: true }
      }
      const effectiveAfter = applyEdges(verify.predicates, indexes)
      if (combineMet(effectiveAfter, mode)) {
        return { kind: 'success', checkpoint }
      }
      const progressed = waitingFalse.some((index) => verify.predicates[index] === false)
      if (progressed) {
        await releaseActive()
        continue
      }
      return { kind: 'retry', reason: 'condition-not-met-at-stop' }
    }
  }

  const runStopPrimitive = async (
    condition: Extract<WaitCondition, { type: 'raster' | 'expression' }>,
    attemptGeneration: number
  ): Promise<AttemptOutcome> => {
    throwIfAborted()
    if (condition.type === 'raster') {
      if (host.validateCondition !== undefined) {
        await host.validateCondition(condition)
      }
      const raster = await host.readRaster()
      const met =
        raster.line === condition.line &&
        (condition.cycle === undefined || raster.cycle >= condition.cycle)
      metConditions[0] = met
      if (met) {
        return {
          kind: 'success',
          ...(attempts === 1 && framesAdvanced === 0 ? { alreadyTrue: true } : {})
        }
      }
    }
    if (host.sessionGeneration() !== attemptGeneration) {
      return { kind: 'retry', reason: 'session-generation-changed', resetEdges: true }
    }
    const expression =
      condition.type === 'raster' ? rasterCondition(condition.line) : conditionExpression(condition)
    const checkpoint = await host.armStop(condition, 'wait', expression)
    activeCheckpoint = checkpoint
    let observation: WaitStopObservation
    try {
      observation = await resumeAndObserve()
    } catch (error) {
      if (isRunAbortedError(error)) {
        if (error.cause === 'timeout') return { kind: 'timeout' }
        return { kind: 'cancelled' }
      }
      if (isDeliberateTimeout(error)) return { kind: 'timeout' }
      throw error
    }
    if (observation.kind === 'timeout') return { kind: 'timeout' }
    if (observation.kind === 'abort') return { kind: 'cancelled' }
    if (host.sessionGeneration() !== attemptGeneration) {
      return { kind: 'retry', reason: 'session-generation-changed', resetEdges: true }
    }
    if (
      observation.kind === 'foreign' ||
      observation.kind === 'halt' ||
      observation.checkpoint !== checkpoint
    ) {
      return {
        kind: 'foreign',
        ...(observation.kind === 'foreign' && observation.checkpoint !== undefined
          ? { breakpoint: { checkpoint: observation.checkpoint, pc: observation.pc } }
          : {})
      }
    }
    if (condition.type === 'raster') {
      const finalRaster = await host.readRaster()
      const met =
        finalRaster.line === condition.line &&
        (condition.cycle === undefined || finalRaster.cycle >= condition.cycle)
      metConditions[0] = met
      if (!met) return { kind: 'not-met' }
    } else {
      metConditions[0] = true
    }
    return { kind: 'success', checkpoint }
  }

  const runFramePoll = async (attemptGeneration: number): Promise<AttemptOutcome> => {
    const indexes = conditions.map((_, index) => index)
    for (;;) {
      throwIfAborted()
      if (host.sessionGeneration() !== attemptGeneration) {
        return { kind: 'retry', reason: 'session-generation-changed', resetEdges: true }
      }
      let frameValue = 0
      if (
        request.afterFrame !== undefined ||
        conditions.some((condition) => condition.type === 'frame')
      ) {
        frameValue = await host.readFrame()
      }
      const { predicates, stale } = await evaluateHostConditions(
        attemptGeneration,
        indexes.filter((index) => conditions[index]!.type !== 'frame')
      )
      for (const index of indexes) {
        if (conditions[index]!.type === 'frame') {
          predicates[index] =
            frameValue >= (conditions[index] as Extract<WaitCondition, { type: 'frame' }>).frame
        }
      }
      if (stale || host.sessionGeneration() !== attemptGeneration) {
        return { kind: 'retry', reason: 'session-generation-changed', resetEdges: true }
      }
      const effective = applyEdges(predicates, indexes)
      const gatesSatisfied =
        framesAdvanced >= request.minFrames &&
        (request.afterFrame === undefined || frameValue >= request.afterFrame)
      if (combineMet(effective, mode) && gatesSatisfied) {
        return {
          kind: 'success',
          ...(attempts === 1 && framesAdvanced === 0 ? { alreadyTrue: true } : {})
        }
      }
      if (request.maxFrames !== undefined && framesAdvanced >= request.maxFrames) {
        throw new MaxFramesError(request.maxFrames)
      }
      await advanceOneFrame()
    }
  }

  const runAttempt = async (attemptGeneration: number): Promise<AttemptOutcome> => {
    // Fresh position/stopwatch read at attempt start classifies transient
    // stopwatch/position failures before any checkpoint is armed.
    try {
      const position = await host.readPosition()
      lastPosition = position
    } catch (error) {
      if (isRunAbortedError(error)) throw error
      throw error
    }
    await captureBaselines()
    if (host.sessionGeneration() !== attemptGeneration) {
      return { kind: 'retry', reason: 'session-generation-changed', resetEdges: true }
    }
    const edgedIndexes = conditions
      .map((condition, index) =>
        condition.type === 'memory' ||
        condition.type === 'register' ||
        condition.type === 'memoryHash'
          ? index
          : -1
      )
      .filter((index) => index >= 0)
    if (edgedIndexes.length > 0) {
      const initial = await evaluateHostConditions(attemptGeneration, edgedIndexes)
      if (initial.stale) {
        return { kind: 'retry', reason: 'session-generation-changed', resetEdges: true }
      }
      applyEdges(initial.predicates, edgedIndexes)
    }
    await satisfyingGates()
    if (host.sessionGeneration() !== attemptGeneration) {
      return { kind: 'retry', reason: 'session-generation-changed', resetEdges: true }
    }
    if (granularity === 'frame-poll') return runFramePoll(attemptGeneration)
    if (conditions.length === 1) {
      const only = conditions[0]!
      if (only.type === 'raster' || only.type === 'expression') {
        return runStopPrimitive(only, attemptGeneration)
      }
    }
    return runStopMemoryRegister(attemptGeneration, true)
  }

  let result: WaitExecutionResult | undefined
  let fatalError: unknown
  try {
    for (;;) {
      if (signal.aborted) {
        result = await finalizeOutcome({ kind: 'cancelled' })
        break
      }
      if (deadline.expired()) {
        result = await finalizeOutcome({ kind: 'timeout' })
        break
      }
      attempts += 1
      const attemptGeneration = host.sessionGeneration()
      let outcome: AttemptOutcome
      try {
        outcome = await runAttempt(attemptGeneration)
      } catch (error) {
        if (error instanceof MaxFramesError) throw error
        if (error instanceof ForeignWaitStopError) {
          outcome = {
            kind: 'foreign',
            ...(error.breakpoint ? { breakpoint: error.breakpoint } : {})
          }
        } else if (isRunAbortedError(error)) {
          outcome = { kind: error.cause === 'timeout' ? 'timeout' : 'cancelled' }
        } else {
          const cause = abortCause(signal, deadline)
          if (cause === 'timeout') {
            outcome = { kind: 'timeout' }
          } else if (cause === 'cancelled') {
            outcome = { kind: 'cancelled' }
          } else if (isDeliberateTimeout(error)) {
            outcome = { kind: 'timeout' }
          } else {
            const reason = classifyTransient(error)
            if (reason === null) throw error
            outcome = { kind: 'retry', reason }
          }
        }
      }

      if (outcome.kind === 'success') {
        if (host.sessionGeneration() !== attemptGeneration) {
          outcome = {
            kind: 'retry',
            reason: 'session-generation-changed',
            resetEdges: true
          }
        } else {
          const finalized = await finalizeSuccess(outcome, attemptGeneration)
          if (finalized.kind === 'result') {
            result = finalized.result
            break
          }
          if (finalized.kind === 'aborted') {
            result = await finalizeOutcome(
              finalized.cause === 'timeout' ? { kind: 'timeout' } : { kind: 'cancelled' }
            )
            break
          }
          outcome = finalized
        }
      }
      if (outcome.kind === 'timeout') {
        result = await finalizeOutcome({ kind: 'timeout' })
        break
      }
      if (outcome.kind === 'cancelled') {
        result = await finalizeOutcome({ kind: 'cancelled' })
        break
      }
      if (outcome.kind === 'foreign') {
        result = await finalizeOutcome(outcome)
        break
      }
      if (outcome.kind === 'not-met') {
        result = await finalizeOutcome({ kind: 'failure' })
        break
      }

      // Retry path: never leave our checkpoint armed between attempts.
      await releaseActive()
      if (outcome.reason === 'session-generation-changed' || outcome.resetEdges) {
        baselines.clear()
        seenFalse.clear()
        metConditions.fill(false)
      }
      const allowedByAttempts = attempts < request.retry.maxAttempts
      const allowedByFalseStops =
        outcome.reason !== 'condition-not-met-at-stop' ||
        falseStopUsed < request.retry.falseStopRetries
      if (signal.aborted) {
        result = await finalizeOutcome({ kind: 'cancelled' })
        break
      }
      if (deadline.expired()) {
        result = await finalizeOutcome({ kind: 'timeout' })
        break
      }
      if (!allowedByAttempts || !allowedByFalseStops) {
        result = await finalizeOutcome({ kind: 'failure' })
        break
      }
      retries.push({ attempt: attempts, reason: outcome.reason })
      if (outcome.reason === 'condition-not-met-at-stop') falseStopUsed += 1
      if (host.state() === 'running') {
        try {
          await host.halt()
        } catch {
          // The next attempt still surfaces any real liveness/capability error.
        }
      }
    }
  } catch (error) {
    fatalError = error
  }
  let cleanupError: unknown
  if (activeCheckpoint !== undefined) {
    const checkpoint = activeCheckpoint
    activeCheckpoint = undefined
    try {
      await host.deleteStop(checkpoint, 'wait')
    } catch (error) {
      cleanupError = error
    }
  }
  if (fatalError !== undefined) throw fatalError
  if (cleanupError !== undefined) throw cleanupError
  if (result === undefined) throw new Error('Wait did not produce a result.')
  return result
}
