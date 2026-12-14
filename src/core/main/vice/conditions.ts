// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import type { ViceRegisterMap } from './client'
import type { TimingSnapshot } from './control'
import type { ViceSessionState, ViceWatchpointAction, ViceWatchpointKind } from '../../shared/types'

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

/** A structured emulator wait condition. */
export type WaitCondition =
  | { type: 'memory'; address: number; size: 1 | 2; compare: WaitCompare; value?: number }
  | {
      type: 'register'
      register: WaitRegister
      compare: WaitCompare
      value?: number
    }
  | { type: 'raster'; line: number; cycle?: number }
  | { type: 'frame'; frame: number }
  | { type: 'expression'; expression: string }

export interface WaitForConditionOptions {
  condition: WaitCondition
  timeoutMs?: number
  resume?: boolean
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

function hex(value: number): string {
  return value.toString(16)
}

function assertInteger(label: string, value: number, min: number, max: number): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${label} must be an integer between ${min} and ${max}.`)
  }
}

function assertCompare(compare: WaitCompare): void {
  if (!WAIT_COMPARES.has(compare)) throw new Error(COMPARE_ERROR)
}

/**
 * Validate a structured condition without building its VICE expression. Frame
 * conditions are valid even though they never use a checkpoint expression.
 */
export function validateWaitCondition(condition: WaitCondition): void {
  if (condition.type === 'memory') {
    assertInteger('Memory address', condition.address, 0, 0xffff)
    if (condition.size !== 1 && condition.size !== 2) {
      throw new Error('Memory size must be 1 or 2.')
    }
    if (condition.address + condition.size - 1 > 0xffff) {
      throw new Error('Memory address plus size must not exceed 65535.')
    }
    assertCompare(condition.compare)
    const max = condition.size === 1 ? 0xff : 0xffff
    if (condition.compare === 'changed') {
      if (condition.value !== undefined) {
        assertInteger('Memory value', condition.value, 0, max)
      }
      return
    }
    if (condition.value === undefined) {
      throw new Error('A memory condition needs a value unless compare is changed.')
    }
    assertInteger('Memory value', condition.value, 0, max)
    return
  }

  if (condition.type === 'register') {
    if (!WAIT_REGISTERS.has(condition.register)) throw new Error(REGISTER_ERROR)
    assertCompare(condition.compare)
    const max = condition.register === 'PC' ? 0xffff : 0xff
    if (condition.compare === 'changed') {
      if (condition.value !== undefined) {
        assertInteger('Register value', condition.value, 0, max)
      }
      return
    }
    if (condition.value === undefined) {
      throw new Error('A register condition needs a value unless compare is changed.')
    }
    assertInteger('Register value', condition.value, 0, max)
    return
  }

  if (condition.type === 'raster') {
    assertInteger('Raster line', condition.line, 0, 0xffff)
    if (condition.cycle !== undefined) {
      assertInteger('Raster cycle', condition.cycle, 0, 0xffff)
    }
    return
  }

  if (condition.type === 'frame') {
    if (!Number.isInteger(condition.frame) || condition.frame < 0) {
      throw new Error('Frame must be a non-negative integer.')
    }
    return
  }

  const bytes = Buffer.byteLength(condition.expression, 'utf8')
  if (bytes > 255) {
    throw new Error(`Condition expression is ${bytes} bytes; VICE accepts at most 255.`)
  }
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

/**
 * Build the explicit VICE monitor expression for a structured condition.
 * Callers pass the recorded initial value only for `changed` comparisons.
 */
export function conditionExpression(condition: WaitCondition, value?: number): string {
  validateWaitCondition(condition)

  if (condition.type === 'memory') {
    const target = comparisonTarget(
      condition.compare,
      condition.value,
      value,
      condition.size === 1 ? 0xff : 0xffff,
      'Memory'
    )
    const operator = COMPARE_SYMBOLS[condition.compare]
    // `@default:` is the monitor's memory-bank prefix; VICE radix is hex, so the
    // little-endian high byte is multiplied by $100, not the decimal 256.
    const first = `@default:$${hex(condition.address)}`
    if (condition.size === 1) {
      return `${first} ${operator} $${hex(target)}`
    }
    const second = `@default:$${hex(condition.address + 1)}`
    return `(${first} + (${second} * $100)) ${operator} $${hex(target)}`
  }

  if (condition.type === 'register') {
    const target = comparisonTarget(
      condition.compare,
      condition.value,
      value,
      condition.register === 'PC' ? 0xffff : 0xff,
      'Register'
    )
    return `${condition.register} ${COMPARE_SYMBOLS[condition.compare]} $${hex(target)}`
  }

  if (condition.type === 'raster') {
    return `RL == $${hex(condition.line)}`
  }

  if (condition.type === 'frame') {
    throw new Error('Frame conditions do not use a VICE expression.')
  }

  return condition.expression.replace(/\r\n?/g, '\n')
}
