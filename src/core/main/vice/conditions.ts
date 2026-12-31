// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import type { ViceRegisterMap } from './client'
import type { TimingSnapshot } from './control'
import { CHECKSUM_WIDTHS, normalizeDigest, type ChecksumAlgorithm } from './checksum'
import type { WallDeadline } from './cancellation'
import type { ViceSessionState, ViceWatchpointAction, ViceWatchpointKind } from '../../shared/types'

/**
 * Pure wait-condition and validation helpers. Watchpoint group creation and
 * metadata-listener rollback are owned by `ViceSession` and `ViceControl`.
 */

/** Arguments for `memoryWatchpoint`. */
export interface MemoryWatchpointOptions {
  action: 'add' | 'remove' | 'list' | 'wait'
  id?: number | string
  start?: number
  end?: number
  kind?: ViceWatchpointAction
  condition?: string
  temporary?: boolean
  timeoutMs?: number
}

/** One grouped watchpoint as created by a single add request. */
export interface MemoryWatchpointGroup {
  groupId: string
  ids: number[]
  start: number
  end: number
  kind: ViceWatchpointAction
  condition?: string
  temporary: boolean
  hits: number
}

/** One checkpoint in a memory watchpoint group. */
export interface MemoryWatchpointInfo {
  id: number
  groupId: string
  start: number
  end: number
  kind: ViceWatchpointKind
  condition?: string
  temporary: boolean
  hits: number
}

export interface MemoryWatchpointAddResult {
  action: 'add'
  state: ViceSessionState
  group: MemoryWatchpointGroup
  watchpoints: MemoryWatchpointInfo[]
}

export interface MemoryWatchpointRemoveResult {
  action: 'remove'
  state: ViceSessionState
  removed: number[]
  failed: number[]
  groups: MemoryWatchpointGroup[]
  watchpoints: MemoryWatchpointInfo[]
}

export interface MemoryWatchpointListResult {
  action: 'list'
  state: ViceSessionState
  groups: MemoryWatchpointGroup[]
  watchpoints: MemoryWatchpointInfo[]
}

export interface MemoryWatchpointWaitResult {
  action: 'wait'
  hit: boolean
  timedOut: boolean
  checkpoint?: number
  groupId?: string
  watchpoint?: MemoryWatchpointInfo
  breakpoint?: { checkpoint: number; pc: number }
  pc: number
  registers: ViceRegisterMap
  rasterLine: number | null
  rasterCycle: number | null
  cycles: number | null
}

export type MemoryWatchpointResult =
  | MemoryWatchpointAddResult
  | MemoryWatchpointRemoveResult
  | MemoryWatchpointListResult
  | MemoryWatchpointWaitResult

/** Arguments for `rasterBreakpoint`. */
export interface RasterBreakpointOptions {
  line: number
  cycle?: number
  maxSteps?: number
  /** Wait budget in milliseconds; defaults to the existing per-stop timeout. */
  timeoutMs?: number
}

/** The actual position reached by `rasterBreakpoint`. */
export interface RasterBreakpointResult {
  reached: boolean
  line: number
  cycle: number
  pc: number
  registers: ViceRegisterMap
  cycles: number
  steps: number
  /** A foreign checkpoint that stopped the wait before the raster condition. */
  breakpoint?: { checkpoint: number; pc: number }
}

/**
 * The VICE checkpoint condition that matches one VIC-II raster line. Hex is
 * lower-case and unpadded, matching the monitor's own `RL` variable syntax.
 */
export function rasterCondition(line: number): string {
  return `RL == $${line.toString(16)}`
}

/** Comparison operators supported by structured wait conditions. */
export type WaitCompare = 'eq' | 'ne' | 'lt' | 'lte' | 'gt' | 'gte' | 'changed'

/** The CPU registers accepted by a register condition. */
export type WaitRegister = 'A' | 'X' | 'Y' | 'SP' | 'PC' | 'FL'

/** Edge behavior accepted by boolean memory/register/memoryHash predicates. */
export type WaitEdge = 'rising' | 'level'

/** Memory space selector fields shared by memory and memoryHash conditions. */
interface WaitSpaceFields {
  bank?: string
  io?: true
  colorRam?: true
}

/** A structured emulator wait condition. */
export type WaitCondition =
  | ({
      type: 'memory'
      address: number
      size: 1 | 2
      compare: WaitCompare
      value?: number
      edge?: WaitEdge
    } & WaitSpaceFields)
  | {
      type: 'register'
      register: WaitRegister
      compare: WaitCompare
      value?: number
      edge?: WaitEdge
    }
  | { type: 'raster'; line: number; cycle?: number }
  | { type: 'frame'; frame: number }
  | { type: 'expression'; expression: string }
  | ({
      type: 'memoryHash'
      address: number
      length: number
      algorithm?: ChecksumAlgorithm
      compare: 'eq' | 'ne' | 'changed'
      expected?: string
      edge?: WaitEdge
    } & WaitSpaceFields)

export type WaitGranularity = 'stop' | 'frame-poll'

export interface WaitRetryPolicy {
  maxAttempts?: number
  falseStopRetries?: number
}

export interface WaitRequestCommon {
  minFrames?: number
  afterFrame?: number
  maxFrames?: number
  timeoutMs?: number
  retry?: WaitRetryPolicy
  mode?: 'all' | 'any'
}

export interface WaitRetryEntry {
  attempt: number
  reason:
    | 'stopwatch-read'
    | 'position-read'
    | 'transport-transient'
    | 'session-generation-changed'
    | 'condition-not-met-at-stop'
  detail?: string
}

export interface NormalizedWaitRequest {
  conditions: WaitCondition[]
  mode: 'all' | 'any'
  timeoutMs: number
  minFrames: number
  afterFrame?: number
  maxFrames?: number
  retry: { maxAttempts: number; falseStopRetries: number }
  resume: boolean
  granularity: WaitGranularity
  combinedExpression?: string
}

export interface WaitStopObservation {
  kind: 'checkpoint' | 'halt' | 'foreign' | 'timeout' | 'abort'
  checkpoint?: number
  pc: number
  registers: ViceRegisterMap
}

export interface WaitHost {
  sessionGeneration(): number
  state(): 'running' | 'stopped'
  readRegisters(): Promise<ViceRegisterMap>
  readMemory(
    address: number,
    size: 1 | 2,
    condition: Extract<WaitCondition, { type: 'memory' }>
  ): Promise<number>
  readMemoryHash(condition: Extract<WaitCondition, { type: 'memoryHash' }>): Promise<string>
  readFrame(): Promise<number>
  readPosition(): Promise<TimingSnapshot>
  readRaster(): Promise<{ line: number; cycle: number }>
  armStop(condition: WaitCondition, owner: 'wait', expression?: string): Promise<number>
  deleteStop(checkpoint: number, owner: 'wait'): Promise<void>
  resume(): Promise<void>
  halt(): Promise<void>
  advanceFrame(signal: AbortSignal, deadline: WallDeadline): Promise<void>
  waitForStop(signal: AbortSignal, deadline: WallDeadline): Promise<WaitStopObservation>
  now(): number
  /** Optional raster/geometry validation hook called before a host read. */
  validateCondition?(condition: WaitCondition): void | Promise<void>
  /** Optional cooperative cancellation carried by host-based callers. */
  signal?: AbortSignal
}

export interface WaitExecutionResult {
  conditionMet: boolean
  timedOut: boolean
  elapsedMs: number
  position: TimingSnapshot
  cycles: number
  pc: number
  checkpoint?: number
  alreadyTrue?: boolean
  breakpoint?: { checkpoint: number; pc: number }
  conditions: Array<{ index: number; type: string; met: boolean }>
  matchedIndex: number | null
  granularity: WaitGranularity
  framesAdvanced: number
  attempts: number
  retries: WaitRetryEntry[]
  minFrameSatisfied: boolean
  sessionGeneration: number
}

export interface WaitForConditionOptions extends WaitRequestCommon {
  condition?: WaitCondition
  conditions?: WaitCondition[]
  resume?: boolean
  signal?: AbortSignal
}

export interface WaitForConditionResult {
  conditionMet: boolean
  timedOut: boolean
  elapsedMs: number
  position: TimingSnapshot
  cycles: number
  pc: number
  checkpoint?: number
  alreadyTrue?: boolean
  breakpoint?: { checkpoint: number; pc: number }
}

const WAIT_COMPARES: ReadonlySet<string> = new Set([
  'eq',
  'ne',
  'lt',
  'lte',
  'gt',
  'gte',
  'changed'
])

const WAIT_REGISTERS: ReadonlySet<string> = new Set(['A', 'X', 'Y', 'SP', 'PC', 'FL'])
const WAIT_ALGORITHMS: ReadonlySet<string> = new Set(Object.keys(CHECKSUM_WIDTHS))

const CONDITION_FIELDS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  [
    'memory',
    new Set(['type', 'address', 'size', 'compare', 'value', 'bank', 'io', 'colorRam', 'edge'])
  ],
  ['register', new Set(['type', 'register', 'compare', 'value', 'edge'])],
  ['raster', new Set(['type', 'line', 'cycle'])],
  ['frame', new Set(['type', 'frame'])],
  ['expression', new Set(['type', 'expression'])],
  [
    'memoryHash',
    new Set([
      'type',
      'address',
      'length',
      'algorithm',
      'compare',
      'expected',
      'bank',
      'io',
      'colorRam',
      'edge'
    ])
  ]
])

const COMPARE_SYMBOLS: Record<WaitCompare, string> = {
  eq: '==',
  ne: '!=',
  lt: '<',
  lte: '<=',
  gt: '>',
  gte: '>=',
  changed: '!='
}

const COMPARE_ERROR = 'Compare must be eq, ne, lt, lte, gt, gte or changed.'
const REGISTER_ERROR = 'Register must be one of A, X, Y, SP, PC or FL.'
const CHANGED_VALUE_ERROR = 'A changed condition needs the recorded initial value.'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hex(value: number): string {
  return value.toString(16)
}

function assertInteger(label: string, value: number, min: number, max: number): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${label} must be an integer between ${min} and ${max}.`)
  }
}

function validateEdge(
  edge: unknown,
  compare: WaitCompare,
  kind: 'boolean' | 'none'
): WaitEdge | undefined {
  if (edge === undefined) return undefined
  if (kind === 'none') {
    throw new Error(
      'Edge is only supported on memory, register and memoryHash conditions; raster, frame and expression conditions are level-only.'
    )
  }
  if (edge !== 'rising' && edge !== 'level') {
    throw new Error('Edge must be "rising" or "level".')
  }
  if (compare === 'changed') {
    throw new Error(
      'Edge is not allowed with compare "changed"; changed is already transition-based.'
    )
  }
  return edge
}

function validateSpaceSelector(
  condition: { bank?: unknown; io?: unknown; colorRam?: unknown },
  label: 'Memory' | 'MemoryHash'
): void {
  if (condition.bank !== undefined) {
    if (typeof condition.bank !== 'string' || condition.bank.trim().length === 0) {
      throw new Error(`${label} bank must be a non-empty VICE bank name.`)
    }
  }
  if (condition.io !== undefined && condition.io !== true) {
    throw new Error(
      'Memory space selector io must be true when set; omit it to keep the default space.'
    )
  }
  if (condition.colorRam !== undefined && condition.colorRam !== true) {
    throw new Error(
      'Memory space selector colorRam must be true when set; omit it to keep the default space.'
    )
  }
  const count =
    Number(condition.bank !== undefined) +
    Number(condition.io === true) +
    Number(condition.colorRam === true)
  if (count > 1) {
    throw new Error('Choose at most one memory space selector: bank, io or colorRam.')
  }
}

/**
 * Validate and normalize one structured condition. Boolean memory/register/
 * memoryHash predicates default to rising edge; `changed` ignores edge and
 * raster/frame/expression reject edge. MemoryHash digests are normalized to
 * lowercase exact-width hex and its algorithm defaults to fnv1a32.
 */
export function normalizeWaitCondition(input: unknown): WaitCondition {
  if (!isRecord(input)) throw new Error('Condition must be an object.')
  const type = input.type
  if (typeof type === 'string') {
    const allowed = CONDITION_FIELDS.get(type)
    if (allowed !== undefined) {
      for (const key of Object.keys(input)) {
        if (!allowed.has(key)) throw new Error(`Unknown ${type} condition field "${key}".`)
      }
    }
  }

  if (type === 'memory') {
    const address = input.address
    if (typeof address !== 'number') {
      throw new Error('Memory address must be an integer between 0 and 65535.')
    }
    assertInteger('Memory address', address, 0, 0xffff)
    const size = input.size
    if (size !== 1 && size !== 2) throw new Error('Memory size must be 1 or 2.')
    if (address + size - 1 > 0xffff) {
      throw new Error('Memory address plus size must not exceed 65535.')
    }
    const compare = input.compare
    if (typeof compare !== 'string' || !WAIT_COMPARES.has(compare)) {
      throw new Error(COMPARE_ERROR)
    }
    const waitCompare = compare as WaitCompare
    const max = size === 1 ? 0xff : 0xffff
    const value = input.value
    if (value !== undefined) {
      if (typeof value !== 'number') {
        throw new Error(`Memory value must be an integer between 0 and ${max}.`)
      }
      assertInteger('Memory value', value, 0, max)
    }
    if (waitCompare !== 'changed' && value === undefined) {
      throw new Error('A memory condition needs a value unless compare is changed.')
    }
    validateSpaceSelector(input, 'Memory')
    const explicitEdge = validateEdge(input.edge, waitCompare, 'boolean')
    const edge = waitCompare === 'changed' ? undefined : (explicitEdge ?? 'rising')
    return {
      type: 'memory',
      address,
      size,
      compare: waitCompare,
      ...(value !== undefined ? { value } : {}),
      ...(input.bank !== undefined ? { bank: input.bank as string } : {}),
      ...(input.io === true ? { io: true } : {}),
      ...(input.colorRam === true ? { colorRam: true } : {}),
      ...(edge !== undefined ? { edge } : {})
    }
  }

  if (type === 'register') {
    const register = input.register
    if (typeof register !== 'string' || !WAIT_REGISTERS.has(register)) {
      throw new Error(REGISTER_ERROR)
    }
    const compare = input.compare
    if (typeof compare !== 'string' || !WAIT_COMPARES.has(compare)) {
      throw new Error(COMPARE_ERROR)
    }
    const waitCompare = compare as WaitCompare
    const max = register === 'PC' ? 0xffff : 0xff
    const value = input.value
    if (value !== undefined) {
      if (typeof value !== 'number') {
        throw new Error(`Register value must be an integer between 0 and ${max}.`)
      }
      assertInteger('Register value', value, 0, max)
    }
    if (waitCompare !== 'changed' && value === undefined) {
      throw new Error('A register condition needs a value unless compare is changed.')
    }
    const explicitEdge = validateEdge(input.edge, waitCompare, 'boolean')
    const edge = waitCompare === 'changed' ? undefined : (explicitEdge ?? 'rising')
    return {
      type: 'register',
      register: register as WaitRegister,
      compare: waitCompare,
      ...(value !== undefined ? { value } : {}),
      ...(edge !== undefined ? { edge } : {})
    }
  }

  if (type === 'raster') {
    const line = input.line
    if (typeof line !== 'number') {
      throw new Error('Raster line must be an integer between 0 and 65535.')
    }
    assertInteger('Raster line', line, 0, 0xffff)
    const cycle = input.cycle
    if (cycle !== undefined) {
      if (typeof cycle !== 'number') {
        throw new Error('Raster cycle must be an integer between 0 and 65535.')
      }
      assertInteger('Raster cycle', cycle, 0, 0xffff)
    }
    validateEdge(input.edge, 'eq', 'none')
    return {
      type: 'raster',
      line,
      ...(cycle !== undefined ? { cycle } : {})
    }
  }

  if (type === 'frame') {
    const frame = input.frame
    if (typeof frame !== 'number' || !Number.isInteger(frame) || frame < 0) {
      throw new Error('Frame must be a non-negative integer.')
    }
    validateEdge(input.edge, 'eq', 'none')
    return { type: 'frame', frame }
  }

  if (type === 'expression') {
    validateEdge(input.edge, 'eq', 'none')
    if (typeof input.expression !== 'string' || input.expression.trim().length === 0) {
      throw new Error('Condition expression must be a non-empty string.')
    }
    const bytes = Buffer.byteLength(input.expression, 'utf8')
    if (bytes > 255) {
      throw new Error(`Condition expression is ${bytes} bytes; VICE accepts at most 255.`)
    }
    return { type: 'expression', expression: input.expression }
  }

  if (type === 'memoryHash') {
    const address = input.address
    if (typeof address !== 'number') {
      throw new Error('MemoryHash address must be an integer between 0 and 65535.')
    }
    assertInteger('MemoryHash address', address, 0, 0xffff)
    const length = input.length
    if (typeof length !== 'number') {
      throw new Error('MemoryHash length must be an integer between 1 and 4096.')
    }
    assertInteger('MemoryHash length', length, 1, 4096)
    if (address + length - 1 > 0xffff) {
      throw new Error('MemoryHash address plus length must not exceed 65535.')
    }
    const algorithmRaw = input.algorithm ?? 'fnv1a32'
    if (typeof algorithmRaw !== 'string' || !WAIT_ALGORITHMS.has(algorithmRaw)) {
      throw new Error(
        `Unsupported checksum algorithm "${String(algorithmRaw)}"; use fnv1a32, crc32, crc16ccitt or sha256.`
      )
    }
    const algorithm = algorithmRaw as ChecksumAlgorithm
    const compare = input.compare
    if (compare !== 'eq' && compare !== 'ne' && compare !== 'changed') {
      throw new Error(
        'MemoryHash compare must be eq, ne or changed; ordering comparisons are not supported.'
      )
    }
    const expected = input.expected
    let normalizedExpected: string | undefined
    if (compare === 'changed') {
      if (expected !== undefined) {
        throw new Error('MemoryHash expected is only allowed with eq or ne; omit it for changed.')
      }
    } else {
      if (typeof expected !== 'string') {
        throw new Error('MemoryHash expected digest is required for eq and ne comparisons.')
      }
      normalizedExpected = normalizeDigest(expected, algorithm)
    }
    validateSpaceSelector(input, 'MemoryHash')
    const explicitEdge = validateEdge(input.edge, compare, 'boolean')
    const edge = compare === 'changed' ? undefined : (explicitEdge ?? 'rising')
    return {
      type: 'memoryHash',
      address,
      length,
      algorithm,
      compare,
      ...(normalizedExpected !== undefined ? { expected: normalizedExpected } : {}),
      ...(input.bank !== undefined ? { bank: input.bank as string } : {}),
      ...(input.io === true ? { io: true } : {}),
      ...(input.colorRam === true ? { colorRam: true } : {}),
      ...(edge !== undefined ? { edge } : {})
    }
  }

  throw new Error(
    'Condition type must be memory, register, raster, frame, expression or memoryHash.'
  )
}

/**
 * Validate a structured condition without building its VICE expression. Frame
 * conditions are valid even though they never use a checkpoint expression.
 * Session liveness and stopped-state checks remain the control layer's job
 * before these pure helpers run.
 */
export function validateWaitCondition(condition: WaitCondition): void {
  normalizeWaitCondition(condition)
}

function comparisonTarget(
  compare: WaitCompare,
  declared: number | undefined,
  recorded: number | undefined,
  max: number,
  label: 'Memory' | 'Register'
): number {
  if (compare === 'changed') {
    if (recorded === undefined) throw new Error(CHANGED_VALUE_ERROR)
    assertInteger(`${label} value`, recorded, 0, max)
    return recorded
  }
  if (declared === undefined) {
    throw new Error(`A ${label.toLowerCase()} condition needs a value unless compare is changed.`)
  }
  return declared
}

function isDefaultSpaceCondition(condition: WaitCondition): boolean {
  if (condition.type !== 'memory' && condition.type !== 'memoryHash') return true
  return (
    (condition.bank === undefined || condition.bank === 'default') &&
    condition.io !== true &&
    condition.colorRam !== true
  )
}

/**
 * Build the explicit VICE monitor expression for a structured condition.
 * Callers pass the recorded initial value only for `changed` comparisons.
 */
export function conditionExpression(condition: WaitCondition, value?: number): string {
  const normalized = normalizeWaitCondition(condition)

  if (normalized.type === 'memory') {
    if (!isDefaultSpaceCondition(normalized)) {
      throw new Error(
        'Memory conditions in non-default spaces are evaluated by frame-poll and do not use a VICE expression.'
      )
    }
    const target = comparisonTarget(
      normalized.compare,
      normalized.value,
      value,
      normalized.size === 1 ? 0xff : 0xffff,
      'Memory'
    )
    const operator = COMPARE_SYMBOLS[normalized.compare]
    // `@default:` is the monitor's memory-bank prefix; VICE radix is hex, so the
    // little-endian high byte is multiplied by $100, not the decimal 256.
    const first = `@default:$${hex(normalized.address)}`
    if (normalized.size === 1) {
      return `${first} ${operator} $${hex(target)}`
    }
    const second = `@default:$${hex(normalized.address + 1)}`
    return `(${first} + (${second} * $100)) ${operator} $${hex(target)}`
  }

  if (normalized.type === 'register') {
    const target = comparisonTarget(
      normalized.compare,
      normalized.value,
      value,
      normalized.register === 'PC' ? 0xffff : 0xff,
      'Register'
    )
    return `${normalized.register} ${COMPARE_SYMBOLS[normalized.compare]} $${hex(target)}`
  }

  if (normalized.type === 'raster') {
    return `RL == $${hex(normalized.line)}`
  }

  if (normalized.type === 'frame') {
    throw new Error('Frame conditions do not use a VICE expression.')
  }

  if (normalized.type === 'memoryHash') {
    throw new Error('MemoryHash conditions do not use a VICE expression; evaluate them host-side.')
  }

  return normalized.expression.replace(/\r\n?/g, '\n')
}
