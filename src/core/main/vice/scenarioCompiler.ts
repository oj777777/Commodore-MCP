// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { validateRegion, type Region } from './capture'
import type { WaitCondition, WaitRetryPolicy } from './conditions'
import { CHECKSUM_WIDTHS, normalizeDigest, type ChecksumAlgorithm } from './checksum'
import { memoryAssertionLength, normalizeMemoryAssertion, type MemoryAssertion } from './assertions'
import {
  MAX_EXPANDED_REPLAY_EVENTS,
  expandReplayEvents,
  validateReplayEvents,
  type ExpandedReplayEvent,
  type ReplayExpansionLimits
} from './replayEvents'
import type { ReplayEvent } from './replay'
import { resolveActiveFrameBudgetConfig, type ResolvedActiveConfig } from './activeFrameBudget'
import {
  MAX_FRAME_BUDGET_CYCLES,
  MAX_FRAME_BUDGET_FRAMES,
  MAX_FRAME_BUDGET_RESERVED,
  MAX_FRAME_BUDGET_WARMUP,
  MIN_FRAME_BUDGET_CYCLES,
  MIN_FRAME_BUDGET_FRAMES,
  MIN_FRAME_BUDGET_WARMUP
} from './frameBudget'
import {
  parseActiveBudgetList,
  parseActiveFrameBudgetConfigBlock,
  parseActiveSubsystemList,
  parseFrameBudgetMarker,
  type ActiveBudgetSpec,
  type ActiveSubsystemSpec,
  type FrameBudgetMarker
} from '../../shared/types'
import { validateWaitRequest } from './waits'

export const GAMEPLAY_SCHEMA_VERSION = 1
export const MAX_SCENARIO_JSON_BYTES = 1024 * 1024
export const MAX_SCENARIO_DECLARED_STEPS = 1000
export const MAX_SCENARIO_COMPILED_STEPS = 5000
export const MAX_SCENARIO_RUNTIME_STEPS = 10000
export const MAX_SCENARIO_NESTING_DEPTH = 8
export const MAX_SCENARIO_REPEAT_ITERATIONS = 1000
export const MAX_SCENARIO_MACROS = 64
export const MAX_SCENARIO_MACRO_STEPS = 1000
export const MAX_SCENARIO_MACRO_PARAMS = 16
export const MAX_SCENARIO_CONDITIONS = 8
export const MAX_SCENARIO_CONDITION_EXPRESSION_BYTES = 255
export const MAX_SCENARIO_VARS = 64
export const MAX_SCENARIO_VAR_STRING_LENGTH = 1024
export const MAX_SCENARIO_HASH_ASSERTION_LENGTH = 65536
export const MAX_FRAMES = 3600
export const DEFAULT_MAX_FRAMES = 1200
export const MIN_MAX_FRAMES = 1
export const MIN_SCENARIO_TIMEOUT_MS = 1000
export const MAX_SCENARIO_TIMEOUT_MS = 900000
export const DEFAULT_SCENARIO_TIMEOUT_MS = 300000
export const SCENARIO_CLEANUP_GRACE_MS = 10000
export const DEFAULT_WAIT_FRAMES = 120
export const MIN_JOYSTICK_FRAMES = 1
export const MAX_JOYSTICK_FRAMES = 600
export const MAX_SCREEN_TEXT_REGEX_LENGTH = 128
export const MAX_SCREEN_TEXT_CONTAINS_LENGTH = 200
export const MAX_CAPTURE_NAME_LENGTH = 80
export const MAX_MEASURE_NAME_LENGTH = 80
export const MAX_CHECKPOINT_NAME_LENGTH = 64
export const MAX_LABEL_LENGTH = 200
export const MAX_MEMORY_DUMP_BYTES = 128 * 1024
export const MAX_MEMORY_DUMP_RANGES = 16

const SCENARIO_SCALAR_ERROR =
  'Scenario values must be a boolean, a finite number or a string of at most 1024 characters.'
const SCENARIO_IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
const FORBIDDEN_VARIABLE_NAMES: ReadonlySet<string> = new Set([
  '__proto__',
  'prototype',
  'constructor'
])
const SAFE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const SAFE_KEY_PATTERN = /^[A-Za-z0-9_=:+\-.*]+$/
const CHECKPOINT_NAME_SUFFIXES = ['.vsf', '.json'] as const
const RECURSIVE_OPS: ReadonlySet<string> = new Set([
  'gameplay_test',
  'batch_execute',
  'test_report'
])
const LEAF_STEP_OPS = [
  'waitFrames',
  'waitUntil',
  'joystick',
  'keyboard',
  'capture',
  'assert',
  'assertUntil',
  'checkpoint',
  'restore',
  'measure',
  'endMeasure',
  'label'
] as const
const V2_CONTAINER_OPS = ['repeat', 'for', 'until'] as const
const V2_SPECIAL_OPS = [...V2_CONTAINER_OPS, 'macro'] as const

export type ScenarioSchemaVersion = 1 | 2
export type ScenarioScalar = boolean | number | string
export type ScenarioVars = Record<string, ScenarioScalar>
export type ScenarioConditionEdge = 'rising' | 'level' | 'transition'
export type ScenarioFailureKind =
  | 'compile'
  | 'validation'
  | 'maxFrames'
  | 'timeout'
  | 'cancelled'
  | 'backend'
  | 'session'
  | 'cleanup'
  | 'permissions'
  | 'untilTimeout'
  | 'untilMaxIterations'
  | 'assertion'
  | 'waitUntil'
  | 'assertUntil'
  | 'step'

export const SCENARIO_FATAL_FAILURE_KINDS: readonly ScenarioFailureKind[] = [
  'compile',
  'validation',
  'maxFrames',
  'timeout',
  'cancelled',
  'backend',
  'session',
  'cleanup',
  'permissions',
  'untilTimeout',
  'untilMaxIterations'
]

const FATAL_FAILURE_SET: ReadonlySet<string> = new Set(SCENARIO_FATAL_FAILURE_KINDS)

export interface NormalizedScenarioFlags {
  stopOnFailure: boolean
  retry: { maxAttempts: number; falseStopRetries: number }
  timeoutMs: number
  maxFrames: number
}

export interface ScenarioCompileOptions {
  requestVars?: ScenarioVars
  activeBudgetConfig?: unknown
  existingDeclarationCounts?: { steps: number; macros: number }
}

export interface ScenarioConditionMeta {
  index: number
  edge: ScenarioConditionEdge
}

export interface ScenarioReadySpec {
  frames?: number
  condition?: WaitCondition
  conditions?: WaitCondition[]
  mode?: 'all' | 'any'
  timeoutFrames?: number
  minFrames?: number
  conditionMeta?: ScenarioConditionMeta[]
}

export interface ScenarioResolvedBudget {
  mode: 'period' | 'active'
  active: ResolvedActiveConfig | null
  markerPolicy: 'strict' | 'tolerant'
  perFrame: boolean
  warnings: string[]
}

export type ScenarioStepOp =
  (typeof LEAF_STEP_OPS)[number] | (typeof V2_CONTAINER_OPS)[number] | 'macro'

export interface CompiledScenarioStep {
  op: ScenarioStepOp
  sourcePointer: string
  callPointers?: string[]
  planIndex: number
  step: unknown
  /** Normalized default/source edge metadata for each condition, including implicit level edges. */
  conditionMeta?: ScenarioConditionMeta[]
  /**
   * Already expanded by shared replayEvents validation/order/press-release
   * expansion. Runtime consumers apply these events in expandedIndex order and
   * never run a second expander over them.
   */
  inputPlan?: ExpandedReplayEvent[]
  resolvedBudget?: ScenarioResolvedBudget
  fatalOn?: ScenarioFailureKind[]
}

export interface CompiledScenario {
  schemaVersion: ScenarioSchemaVersion
  name: string
  vars: ScenarioVars
  ready: ScenarioReadySpec | null
  steps: CompiledScenarioStep[]
  compiledSteps: number
  authoredStepNodes: number
  macros: Record<string, unknown>
  warnings: string[]
  raw: unknown
  flags?: NormalizedScenarioFlags
  inputPlan?: ExpandedReplayEvent[]
}

export interface ScenarioMemoryHashAssertion {
  kind: 'memoryHash'
  address: number
  length: number
  algorithm: ChecksumAlgorithm
  expected: string
  compare: 'eq' | 'ne'
  bank?: string
  io?: true
  colorRam?: true
}

export interface ScenarioMemoryHashFailureDetails {
  kind: 'memoryHash'
  address: number
  end: number
  length: number
  algorithm: ChecksumAlgorithm
  expected: string
  actual: string
  compare: 'eq' | 'ne'
  pass: boolean
  space: string
  bank: string
  io: boolean
  colorRam: boolean
  message: string
}

export interface CompiledMemoryDumpRange {
  address: number
  end: number
  label?: string
}

export interface ScenarioCompileInput {
  scenario: unknown
  schemaVersion?: 1 | 2
  requestVars?: ScenarioVars
  flags: {
    stopOnFailure?: boolean
    retry?: WaitRetryPolicy
    timeoutMs?: number
    maxFrames?: number
  }
  options?: ScenarioCompileOptions
  activeBudgetConfig?: unknown
  existingDeclarationCounts?: { steps: number; macros: number }
}

interface NormalizedConditionSet {
  condition?: WaitCondition
  conditions?: WaitCondition[]
  mode?: 'all' | 'any'
  timeoutFrames: number
  minFrames: number
  conditionMeta: ScenarioConditionMeta[]
}

interface NormalizedAssertionResult {
  assertion:
    | (MemoryAssertion & { kind: 'memory' })
    | ScenarioMemoryHashAssertion
    | {
        kind: 'register'
        register: 'A' | 'X' | 'Y' | 'SP' | 'PC' | 'FL'
        compare: 'eq' | 'ne'
        value: number
      }
    | { kind: 'screenText'; contains?: string; regex?: string }
    | { kind: 'pixel'; x: number; y: number; color: number }
    | { kind: 'symbol'; symbol: string; compare: 'eq' | 'ne'; value: number }
}

interface NormalizedMacro {
  name: string
  params: string[]
  steps: unknown[]
  bodyNodeCount: number
}

interface NormalizedBudgetView {
  mode?: 'period' | 'active'
  marker?: FrameBudgetMarker
  subsystems?: ActiveSubsystemSpec[]
  budgets?: ActiveBudgetSpec[]
  includeVicDmaEstimate?: boolean
}

interface MeasureScope {
  activeMeasure?: { name: string; kind: string; sourcePointer: string }
}

interface CompileContext {
  version: ScenarioSchemaVersion
  topVars: ScenarioVars
  macros: Map<string, NormalizedMacro>
  flags: NormalizedScenarioFlags
  warnings: string[]
  activeBudgetConfig: NormalizedBudgetView
  nextPlanIndex: number
  inputFrame: number
  nextInputSequence: number
  inputEvents: ReplayEvent[]
  inputEventSteps: Map<number, CompiledScenarioStep>
  expandedInputEvents: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function sentence(message: string): string {
  const trimmed = message.trim().replace(/\s+/g, ' ')
  if (trimmed === '') return 'The gameplay scenario operation failed.'
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`
}

function wrappedError(error: unknown): Error {
  return error instanceof Error && /[.!?]$/.test(error.message.trim())
    ? error
    : new Error(sentence(errorMessage(error)), { cause: error })
}

function rejectUnknown(
  record: Record<string, unknown>,
  allowed: readonly string[],
  label: string
): void {
  const set = new Set(allowed)
  for (const key of Object.keys(record)) {
    if (!set.has(key)) throw new Error(`${label} has unknown field "${key}".`)
  }
}

function requireString(value: unknown, label: string, max = 4096): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) {
    throw new Error(`${label} must be a non-empty string of at most ${max} characters.`)
  }
  if (value.includes('\0')) throw new Error(`${label} must not contain NUL bytes.`)
  return value
}

function requireSingleLine(
  value: unknown,
  label: string,
  minLength: number,
  maxLength: number
): string {
  if (
    typeof value !== 'string' ||
    value.trim().length < minLength ||
    value.length > maxLength ||
    /[\0\r\n]/.test(value)
  ) {
    throw new Error(
      `${label} must be a non-empty single-line string of at most ${maxLength} characters.`
    )
  }
  return value
}

function requireInteger(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${label} must be an integer between ${min} and ${max}.`)
  }
  return value
}

function requireBoolean(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') throw new Error(`${label} must be a boolean.`)
  return value
}

function validateSafeFlatName(
  raw: unknown,
  label: string,
  maxLength: number,
  forbiddenSuffixes: readonly string[] = []
): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > maxLength) {
    throw new Error(
      `${label} must be 1-${maxLength} characters from letters, digits, dot, underscore and dash.`
    )
  }
  if (!SAFE_NAME_PATTERN.test(raw) || raw.endsWith('.')) {
    throw new Error(
      `${label} "${String(raw)}" is invalid; use letters, digits, dot, underscore and dash, starting with a letter or digit.`
    )
  }
  for (const suffix of forbiddenSuffixes) {
    if (raw.toLowerCase().endsWith(suffix.toLowerCase())) {
      throw new Error(`${label} must not end in ${suffix}.`)
    }
  }
  return raw
}

function hasOwn(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key)
}

function setSafeKey(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true
    })
    return
  }
  target[key] = value
}

function sortedKeys(record: Record<string, unknown>): string[] {
  return Object.keys(record).sort()
}

type RegexCharRange = readonly [number, number]

const REGEX_MAX_BOUNDED_REPEAT = 1000
const REGEX_MAX_VARIABLE_QUANTIFIERS = 8
const REGEX_DIGIT_RANGES: readonly RegexCharRange[] = [[0x30, 0x39]]
const REGEX_WORD_RANGES: readonly RegexCharRange[] = [
  [0x30, 0x39],
  [0x41, 0x5a],
  [0x5f, 0x5f],
  [0x61, 0x7a]
]
const REGEX_SPACE_RANGES: readonly RegexCharRange[] = [
  [0x09, 0x0d],
  [0x20, 0x20],
  [0xa0, 0xa0],
  [0x1680, 0x1680],
  [0x2000, 0x200a],
  [0x2028, 0x2029],
  [0x202f, 0x202f],
  [0x205f, 0x205f],
  [0x3000, 0x3000],
  [0xfeff, 0xfeff]
]
const REGEX_DOT_RANGES: readonly RegexCharRange[] = [
  [0x00, 0x09],
  [0x0b, 0x0c],
  [0x0e, 0x2027],
  [0x202a, 0xffff]
]

function normaliseRegexRanges(ranges: readonly RegexCharRange[]): RegexCharRange[] {
  const sorted = ranges
    .filter(([low, high]) => high >= low)
    .map(([low, high]): [number, number] => [low, high])
    .sort((left, right) => left[0] - right[0] || left[1] - right[1])
  const merged: Array<[number, number]> = []
  for (const [low, high] of sorted) {
    const last = merged[merged.length - 1]
    if (last !== undefined && low <= last[1] + 1) {
      if (high > last[1]) last[1] = high
    } else {
      merged.push([low, high])
    }
  }
  return merged
}

function complementRegexRanges(ranges: readonly RegexCharRange[]): RegexCharRange[] {
  const normalised = normaliseRegexRanges(ranges)
  const result: RegexCharRange[] = []
  let next = 0
  for (const [low, high] of normalised) {
    if (low > next) result.push([next, low - 1])
    next = Math.max(next, high + 1)
  }
  if (next <= 0xffff) result.push([next, 0xffff])
  return result
}

function regexRangesIntersect(
  left: readonly RegexCharRange[],
  right: readonly RegexCharRange[]
): boolean {
  let i = 0
  let j = 0
  while (i < left.length && j < right.length) {
    const [leftLow, leftHigh] = left[i] as RegexCharRange
    const [rightLow, rightHigh] = right[j] as RegexCharRange
    if (leftHigh < rightLow) i += 1
    else if (rightHigh < leftLow) j += 1
    else return true
  }
  return false
}

/**
 * Validate a user-supplied regular expression against a deliberately small,
 * provably backtracking-safe subset for bounded screen text. Supported syntax:
 * literals, `.`, anchors `^ $ \b \B`, character classes/ranges, escapes
 * `\d \D \w \W \s \S \n \r \t \f \v` and escaped punctuation, plain and
 * non-capturing groups, and quantifiers `* + ? {m} {m,n} {m,}` (optional lazy
 * `?`). Alternation, lookaround/named groups, backreferences, inline flags and
 * nested quantifiers are rejected. Bounded repeats are capped at 1000. At most
 * 8 variable-width quantifiers are allowed, and every pair of variable-width
 * quantifiers must have disjoint character sets (so `.*.*`, `a*a*` and
 * `.*a.*` are rejected while ordered non-overlapping patterns such as
 * `\d+\s+[A-Z]+` are allowed). Exact `{m}` repeats are deterministic. These
 * restrictions leave no ambiguous branching path for exponential backtracking
 * on the fixed 1000-character screen sample.
 */
export function validateSafeRegex(pattern: string): RegExp {
  if (
    typeof pattern !== 'string' ||
    pattern.length === 0 ||
    pattern.length > MAX_SCREEN_TEXT_REGEX_LENGTH
  ) {
    throw new Error(
      `Gameplay screenText regex must be a non-empty string of at most ${MAX_SCREEN_TEXT_REGEX_LENGTH} characters.`
    )
  }
  if (/[\0\r\n]/.test(pattern)) {
    throw new Error('Gameplay screenText regex must not contain NUL or newline characters.')
  }

  const unsafe = (detail: string): never => {
    throw new Error(
      `Gameplay screenText regex uses an unsafe ${detail} that could cause catastrophic backtracking (ReDoS); simplify it to the documented safe subset.`
    )
  }

  interface ParsedAtom {
    ranges: readonly RegexCharRange[]
    consuming: boolean
    anchor: boolean
    quantifiable: boolean
    groupHasQuantifier: boolean
  }

  interface ParsedSequence {
    ranges: readonly RegexCharRange[]
    consuming: boolean
    hasQuantifier: boolean
  }

  const variableQuantifiers: Array<{ ranges: readonly RegexCharRange[] }> = []
  let index = 0

  const parseEscape = (
    inClass: boolean
  ): { ranges?: readonly RegexCharRange[]; anchor?: boolean } => {
    if (index >= pattern.length) {
      throw new Error('Gameplay screenText regex ends with a dangling escape.')
    }
    const escaped = pattern[index] as string
    index += 1
    if (/[1-9]/.test(escaped)) {
      throw new Error('Gameplay screenText regex must not use backreferences.')
    }
    if (escaped === '0') {
      throw new Error('Gameplay screenText regex must not use octal or backreference escapes.')
    }
    if (escaped === 'd') return { ranges: REGEX_DIGIT_RANGES }
    if (escaped === 'D') return { ranges: complementRegexRanges(REGEX_DIGIT_RANGES) }
    if (escaped === 'w') return { ranges: REGEX_WORD_RANGES }
    if (escaped === 'W') return { ranges: complementRegexRanges(REGEX_WORD_RANGES) }
    if (escaped === 's') return { ranges: REGEX_SPACE_RANGES }
    if (escaped === 'S') return { ranges: complementRegexRanges(REGEX_SPACE_RANGES) }
    if (escaped === 'b' || escaped === 'B') {
      if (!inClass) return { anchor: true }
      if (escaped === 'b') return { ranges: [[0x08, 0x08]] }
      throw new Error('Gameplay screenText regex has an unsupported escape "\\B" in a class.')
    }
    const control: Record<string, number> = {
      n: 0x0a,
      r: 0x0d,
      t: 0x09,
      f: 0x0c,
      v: 0x0b
    }
    if (control[escaped] !== undefined) {
      const code = control[escaped] as number
      return { ranges: [[code, code]] }
    }
    if (/[A-Za-z]/.test(escaped)) {
      throw new Error(
        `Gameplay screenText regex escape "\\${escaped}" is not supported by the safe subset.`
      )
    }
    const code = escaped.charCodeAt(0)
    return { ranges: [[code, code]] }
  }

  const parseQuantifier = (): { exact: boolean } => {
    const char = pattern[index] as string
    let min: number
    let max: number | null
    if (char === '*') {
      index += 1
      min = 0
      max = null
    } else if (char === '+') {
      index += 1
      min = 1
      max = null
    } else if (char === '?') {
      index += 1
      min = 0
      max = 1
    } else {
      const match = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(index))
      if (!match) {
        throw new Error(
          'Gameplay screenText regex brace is not a valid bounded quantifier; escape a literal brace.'
        )
      }
      min = Number.parseInt(match[1] ?? '', 10)
      if (match[2] === undefined) {
        max = min
      } else if (match[2] === '') {
        max = null
      } else {
        max = Number.parseInt(match[2], 10)
      }
      if (
        !Number.isFinite(min) ||
        min > REGEX_MAX_BOUNDED_REPEAT ||
        (max !== null && (!Number.isFinite(max) || max > REGEX_MAX_BOUNDED_REPEAT))
      ) {
        throw new Error(
          `Gameplay screenText regex bounded repeats must be ${REGEX_MAX_BOUNDED_REPEAT} or less to stay bounded.`
        )
      }
      if (max !== null && max < min) {
        throw new Error(
          'Gameplay screenText regex has a repetition range whose maximum is below its minimum.'
        )
      }
      index += match[0].length
    }
    // Optional lazy modifier; it does not add another quantifier.
    if (pattern[index] === '?') index += 1
    return { exact: max !== null && max === min }
  }

  const parseCharacterClass = (): ParsedAtom => {
    index += 1
    let negate = false
    if (pattern[index] === '^') {
      negate = true
      index += 1
    }
    const ranges: RegexCharRange[] = []
    let first = true
    let closed = false
    while (index < pattern.length) {
      if (pattern[index] === ']') {
        if (first) {
          throw new Error(
            'Gameplay screenText regex character class must contain a character before "]"; escape a literal "]".'
          )
        }
        index += 1
        closed = true
        break
      }
      first = false
      let single: number | undefined
      let tokenRanges: readonly RegexCharRange[]
      if (pattern[index] === '\\') {
        index += 1
        const escaped = parseEscape(true)
        if (escaped.anchor || escaped.ranges === undefined) {
          throw new Error('Gameplay screenText regex has an unsupported character class escape.')
        }
        tokenRanges = escaped.ranges
        if (tokenRanges.length === 1 && tokenRanges[0]![0] === tokenRanges[0]![1]) {
          single = tokenRanges[0]![0]
        }
      } else {
        const code = pattern.charCodeAt(index)
        index += 1
        single = code
        tokenRanges = [[code, code]]
      }
      if (index < pattern.length && pattern[index] === '-' && pattern[index + 1] !== ']') {
        if (single === undefined) {
          throw new Error(
            'Gameplay screenText regex character class range must start with a single character.'
          )
        }
        index += 1
        let end: number
        if (pattern[index] === '\\') {
          index += 1
          const escaped = parseEscape(true)
          if (
            escaped.anchor ||
            escaped.ranges === undefined ||
            escaped.ranges.length !== 1 ||
            escaped.ranges[0]![0] !== escaped.ranges[0]![1]
          ) {
            throw new Error(
              'Gameplay screenText regex character class range must end with a single character.'
            )
          }
          end = escaped.ranges[0]![0]
        } else {
          if (index >= pattern.length) {
            throw new Error('Gameplay screenText regex has an unterminated character class.')
          }
          end = pattern.charCodeAt(index)
          index += 1
        }
        if (end < single) {
          throw new Error('Gameplay screenText regex character class range is out of order.')
        }
        ranges.push([single, end])
      } else {
        ranges.push(...tokenRanges)
      }
    }
    if (!closed) {
      throw new Error('Gameplay screenText regex has an unterminated character class.')
    }
    const resolved = negate ? complementRegexRanges(ranges) : normaliseRegexRanges(ranges)
    return {
      ranges: resolved,
      consuming: resolved.length > 0,
      anchor: false,
      quantifiable: true,
      groupHasQuantifier: false
    }
  }

  const parseAtom = (inGroup: boolean): ParsedAtom => {
    const char = pattern[index] as string
    if (char === '*' || char === '+' || char === '?' || char === '{') {
      throw new Error('Gameplay screenText regex has a quantifier with no single preceding atom.')
    }
    if (char === '^' || char === '$') {
      index += 1
      return {
        ranges: [],
        consuming: false,
        anchor: true,
        quantifiable: false,
        groupHasQuantifier: false
      }
    }
    if (char === '\\') {
      index += 1
      const escaped = parseEscape(false)
      if (escaped.anchor) {
        return {
          ranges: [],
          consuming: false,
          anchor: true,
          quantifiable: false,
          groupHasQuantifier: false
        }
      }
      const ranges = escaped.ranges ?? []
      return {
        ranges,
        consuming: ranges.length > 0,
        anchor: false,
        quantifiable: true,
        groupHasQuantifier: false
      }
    }
    if (char === '[') return parseCharacterClass()
    if (char === '.') {
      index += 1
      return {
        ranges: REGEX_DOT_RANGES,
        consuming: true,
        anchor: false,
        quantifiable: true,
        groupHasQuantifier: false
      }
    }
    if (char === '(') {
      index += 1
      if (pattern[index] === '?') {
        if (pattern[index + 1] !== ':') {
          throw new Error(
            'Gameplay screenText regex only supports plain and non-capturing groups; lookaround and named groups are not allowed.'
          )
        }
        index += 2
      }
      const body = parseSequence(true)
      if (pattern[index] !== ')') {
        throw new Error('Gameplay screenText regex has an unclosed group.')
      }
      index += 1
      return {
        ranges: body.ranges,
        consuming: body.consuming,
        anchor: false,
        quantifiable: true,
        groupHasQuantifier: body.hasQuantifier
      }
    }
    if (char === '|') {
      unsafe('alternation')
    }
    if (char === ')' && !inGroup) {
      throw new Error('Gameplay screenText regex has an unmatched closing parenthesis.')
    }
    index += 1
    const code = char.charCodeAt(0)
    return {
      ranges: [[code, code]],
      consuming: true,
      anchor: false,
      quantifiable: true,
      groupHasQuantifier: false
    }
  }

  function parseSequence(inGroup: boolean): ParsedSequence {
    let hasQuantifier = false
    let consuming = false
    const ranges: RegexCharRange[] = []
    for (;;) {
      if (index >= pattern.length) {
        if (inGroup) throw new Error('Gameplay screenText regex has an unclosed group.')
        break
      }
      const char = pattern[index] as string
      if (char === ')') {
        if (!inGroup) {
          throw new Error('Gameplay screenText regex has an unmatched closing parenthesis.')
        }
        break
      }
      if (char === '|') unsafe('alternation')
      const atom = parseAtom(inGroup)
      const next = pattern[index]
      if (next === '*' || next === '+' || next === '?' || next === '{') {
        if (!atom.quantifiable) {
          throw new Error('Gameplay screenText regex cannot quantify an anchor.')
        }
        if (atom.anchor || !atom.consuming) {
          throw new Error('Gameplay screenText regex cannot quantify an empty atom.')
        }
        if (atom.groupHasQuantifier) unsafe('nested quantifier')
        const quantifier = parseQuantifier()
        hasQuantifier = true
        if (!quantifier.exact) {
          if (variableQuantifiers.length >= REGEX_MAX_VARIABLE_QUANTIFIERS) {
            throw new Error(
              `Gameplay screenText regex uses more than ${REGEX_MAX_VARIABLE_QUANTIFIERS} variable quantifiers; simplify it to the safe subset.`
            )
          }
          variableQuantifiers.push({ ranges: atom.ranges })
        }
      }
      if (!atom.anchor) {
        consuming = true
        ranges.push(...atom.ranges)
      }
    }
    return {
      ranges: normaliseRegexRanges(ranges),
      consuming,
      hasQuantifier
    }
  }

  parseSequence(false)
  if (index !== pattern.length) {
    throw new Error('Gameplay screenText regex is invalid.')
  }
  for (let left = 0; left < variableQuantifiers.length; left += 1) {
    for (let right = left + 1; right < variableQuantifiers.length; right += 1) {
      if (
        regexRangesIntersect(variableQuantifiers[left]!.ranges, variableQuantifiers[right]!.ranges)
      ) {
        unsafe('set of overlapping quantifiers')
      }
    }
  }
  try {
    return new RegExp(pattern)
  } catch (error) {
    throw new Error(`Gameplay screenText regex is invalid: ${sentence(errorMessage(error))}`, {
      cause: error
    })
  }
}

function conditionEdge(condition: WaitCondition): ScenarioConditionEdge {
  if (condition.type === 'memory' || condition.type === 'register') {
    return condition.compare === 'changed' ? 'transition' : (condition.edge ?? 'rising')
  }
  if (condition.type === 'memoryHash') {
    return condition.compare === 'changed' ? 'transition' : (condition.edge ?? 'rising')
  }
  return 'level'
}

function conditionMetaFor(conditions: readonly WaitCondition[]): ScenarioConditionMeta[] {
  return conditions.map((condition, index) => ({ index, edge: conditionEdge(condition) }))
}

function normalizeWaitFields(
  raw: Record<string, unknown>,
  label: string,
  version: ScenarioSchemaVersion
): NormalizedConditionSet {
  const timeoutFrames =
    raw.timeoutFrames === undefined
      ? DEFAULT_WAIT_FRAMES
      : requireInteger(raw.timeoutFrames, `${label} timeoutFrames`, 1, MAX_FRAMES)
  const minFrames =
    raw.minFrames === undefined
      ? 0
      : requireInteger(raw.minFrames, `${label} minFrames`, 0, MAX_FRAMES)
  const hasCondition = raw.condition !== undefined
  const hasConditions = raw.conditions !== undefined
  if (version === 1) {
    if (!hasCondition) {
      throw new Error(`${label} condition must be an object.`)
    }
  } else if (hasCondition === hasConditions) {
    throw new Error(`${label} must provide exactly one of condition or conditions.`)
  }
  if (version === 1 && raw.mode !== undefined) {
    throw new Error(`${label} mode is only supported in schemaVersion 2.`)
  }
  if (version === 2 && hasCondition && raw.mode !== undefined) {
    throw new Error(`${label} mode is only allowed with conditions, not with a single condition.`)
  }
  if (version === 2 && hasConditions) {
    if (
      !Array.isArray(raw.conditions) ||
      raw.conditions.length < 1 ||
      raw.conditions.length > MAX_SCENARIO_CONDITIONS
    ) {
      throw new Error(
        `${label} conditions must be an array of 1 to ${MAX_SCENARIO_CONDITIONS} wait conditions.`
      )
    }
  }
  let request: Record<string, unknown>
  if (hasCondition) {
    request = { condition: raw.condition, minFrames }
  } else {
    request = {
      conditions: raw.conditions,
      minFrames,
      ...(raw.mode !== undefined ? { mode: raw.mode } : {})
    }
  }
  let normalized
  try {
    normalized = validateWaitRequest(request)
  } catch (error) {
    throw new Error(`${label}: ${sentence(errorMessage(error))}`, { cause: error })
  }
  const conditions = normalized.conditions
  return {
    ...(hasCondition
      ? { condition: conditions[0] }
      : {
          conditions,
          mode: normalized.mode
        }),
    timeoutFrames,
    minFrames,
    conditionMeta: conditionMetaFor(conditions)
  }
}

function normalizeConditionSetFromRaw(
  conditionField: unknown,
  conditionsField: unknown,
  modeField: unknown,
  minFramesField: unknown,
  label: string
): {
  condition?: WaitCondition
  conditions?: WaitCondition[]
  mode?: 'all' | 'any'
  minFrames: number
  conditionMeta: ScenarioConditionMeta[]
} {
  const raw: Record<string, unknown> = {
    ...(conditionField !== undefined ? { condition: conditionField } : {}),
    ...(conditionsField !== undefined ? { conditions: conditionsField } : {}),
    ...(modeField !== undefined ? { mode: modeField } : {}),
    ...(minFramesField !== undefined ? { minFrames: minFramesField } : {})
  }
  const normalized = normalizeWaitFields(raw, label, 2)
  return {
    ...(normalized.condition !== undefined ? { condition: normalized.condition } : {}),
    ...(normalized.conditions !== undefined
      ? { conditions: normalized.conditions, mode: normalized.mode }
      : {}),
    minFrames: normalized.minFrames,
    conditionMeta: normalized.conditionMeta
  }
}

function normalizeAssertion(raw: unknown, label: string): NormalizedAssertionResult['assertion'] {
  if (!isRecord(raw)) throw new Error(`${label} must be an object.`)
  const kind = raw.kind
  if (kind === 'memory') {
    rejectUnknown(raw, ['kind', 'address', 'expected', 'mask', 'compare'], label)
    const expectedRaw = raw.expected
    let normalized
    try {
      normalized = normalizeMemoryAssertion(
        {
          address: raw.address as number,
          expected: expectedRaw as MemoryAssertion['expected'],
          ...(raw.mask !== undefined ? { mask: raw.mask as number } : {}),
          ...(raw.compare !== undefined ? { compare: raw.compare as 'eq' | 'ne' } : {})
        },
        label
      )
    } catch (error) {
      throw wrappedError(error)
    }
    return {
      kind: 'memory',
      address: normalized.address,
      expected: Array.isArray(expectedRaw) ? normalized.expected : (expectedRaw as number),
      ...(raw.mask !== undefined ? { mask: normalized.mask } : {}),
      ...(normalized.compare !== 'eq' ? { compare: normalized.compare } : {})
    }
  }
  if (kind === 'register') {
    rejectUnknown(raw, ['kind', 'register', 'compare', 'value'], label)
    const register = raw.register
    if (typeof register !== 'string' || !['A', 'X', 'Y', 'SP', 'PC', 'FL'].includes(register)) {
      throw new Error(`${label} register must be one of A, X, Y, SP, PC or FL.`)
    }
    if (raw.compare !== 'eq' && raw.compare !== 'ne') {
      throw new Error(`${label} compare must be eq or ne.`)
    }
    const value = requireInteger(raw.value, `${label} value`, 0, register === 'PC' ? 0xffff : 0xff)
    return {
      kind: 'register',
      register: register as 'A' | 'X' | 'Y' | 'SP' | 'PC' | 'FL',
      compare: raw.compare,
      value
    }
  }
  if (kind === 'screenText') {
    rejectUnknown(raw, ['kind', 'contains', 'regex'], label)
    const contains =
      raw.contains !== undefined
        ? requireString(raw.contains, `${label} contains`, MAX_SCREEN_TEXT_CONTAINS_LENGTH)
        : undefined
    const regex =
      raw.regex !== undefined
        ? requireString(raw.regex, `${label} regex`, MAX_SCREEN_TEXT_REGEX_LENGTH)
        : undefined
    if (contains === undefined && regex === undefined) {
      throw new Error(`${label} screenText requires contains or regex.`)
    }
    if (regex !== undefined) validateSafeRegex(regex)
    return {
      kind: 'screenText',
      ...(contains !== undefined ? { contains } : {}),
      ...(regex !== undefined ? { regex } : {})
    }
  }
  if (kind === 'pixel') {
    rejectUnknown(raw, ['kind', 'x', 'y', 'color'], label)
    return {
      kind: 'pixel',
      x: requireInteger(raw.x, `${label} x`, 0, 319),
      y: requireInteger(raw.y, `${label} y`, 0, 199),
      color: requireInteger(raw.color, `${label} color`, 0, 15)
    }
  }
  if (kind === 'symbol') {
    rejectUnknown(raw, ['kind', 'symbol', 'compare', 'value'], label)
    if (
      typeof raw.symbol !== 'string' ||
      raw.symbol.trim().length === 0 ||
      raw.symbol.length > 128 ||
      /[\0\r\n]/.test(raw.symbol)
    ) {
      throw new Error(
        `${label} symbol must be a non-empty single-line name of at most 128 characters.`
      )
    }
    if (raw.compare !== 'eq' && raw.compare !== 'ne') {
      throw new Error(`${label} compare must be eq or ne.`)
    }
    return {
      kind: 'symbol',
      symbol: raw.symbol,
      compare: raw.compare,
      value: requireInteger(raw.value, `${label} value`, 0, 0xffff)
    }
  }
  if (kind === 'memoryHash') {
    rejectUnknown(
      raw,
      ['kind', 'address', 'length', 'algorithm', 'expected', 'compare', 'bank', 'io', 'colorRam'],
      label
    )
    const address = requireInteger(raw.address, `${label} address`, 0, 0xffff)
    const length = requireInteger(
      raw.length,
      `${label} length`,
      1,
      MAX_SCENARIO_HASH_ASSERTION_LENGTH
    )
    if (address + length - 1 > 0xffff) {
      throw new Error(`${label} address plus length must not exceed 65535.`)
    }
    const algorithmRaw = raw.algorithm ?? 'fnv1a32'
    if (
      typeof algorithmRaw !== 'string' ||
      !Object.prototype.hasOwnProperty.call(CHECKSUM_WIDTHS, algorithmRaw)
    ) {
      throw new Error(`${label} algorithm must be fnv1a32, crc32, crc16ccitt or sha256.`)
    }
    const algorithm = algorithmRaw as ChecksumAlgorithm
    if (typeof raw.expected !== 'string') {
      throw new Error(`${label} expected digest is required.`)
    }
    let expected: string
    try {
      expected = normalizeDigest(raw.expected, algorithm)
    } catch (error) {
      throw wrappedError(error)
    }
    const compare = raw.compare ?? 'eq'
    if (compare !== 'eq' && compare !== 'ne') {
      throw new Error(`${label} compare must be eq or ne.`)
    }
    validateSpaceSelector(raw, label)
    return {
      kind: 'memoryHash',
      address,
      length,
      algorithm,
      expected,
      compare,
      ...(raw.bank !== undefined ? { bank: raw.bank as string } : {}),
      ...(raw.io === true ? { io: true } : {}),
      ...(raw.colorRam === true ? { colorRam: true } : {})
    }
  }
  throw new Error(
    `${label} kind must be memory, register, screenText, pixel, symbol or memoryHash.`
  )
}

function validateSpaceSelector(
  record: { bank?: unknown; io?: unknown; colorRam?: unknown },
  label: string
): void {
  if (record.bank !== undefined) {
    if (typeof record.bank !== 'string' || record.bank.trim().length === 0) {
      throw new Error(`${label} bank must be a non-empty VICE bank name.`)
    }
  }
  if (record.io !== undefined && record.io !== true) {
    throw new Error(`${label} io must be true when set; omit it to keep the default space.`)
  }
  if (record.colorRam !== undefined && record.colorRam !== true) {
    throw new Error(`${label} colorRam must be true when set; omit it to keep the default space.`)
  }
  const count =
    Number(record.bank !== undefined) +
    Number(record.io === true) +
    Number(record.colorRam === true)
  if (count > 1) {
    throw new Error(`${label} must choose at most one memory space selector: bank, io or colorRam.`)
  }
}

function describeScenarioSpace(assertion: { bank?: string; io?: true; colorRam?: true }): string {
  if (assertion.colorRam === true) return 'color'
  if (assertion.io === true) return 'io'
  if (assertion.bank !== undefined) return assertion.bank
  return 'default'
}

export function memoryHashFailureDetails(
  assertion: ScenarioMemoryHashAssertion,
  actualDigest: string
): ScenarioMemoryHashFailureDetails {
  const normalizedActual = actualDigest.toLowerCase()
  const end = assertion.address + assertion.length - 1
  const pass =
    assertion.compare === 'eq'
      ? normalizedActual === assertion.expected
      : normalizedActual !== assertion.expected
  const space = describeScenarioSpace(assertion)
  const startHex = `$${assertion.address.toString(16).padStart(4, '0')}`
  const endHex = `$${end.toString(16).padStart(4, '0')}`
  return {
    kind: 'memoryHash',
    address: assertion.address,
    end,
    length: assertion.length,
    algorithm: assertion.algorithm,
    expected: assertion.expected,
    actual: normalizedActual,
    compare: assertion.compare,
    pass,
    space,
    bank: assertion.bank ?? 'default',
    io: assertion.io === true,
    colorRam: assertion.colorRam === true,
    message: `MemoryHash assertion at ${startHex}-${endHex} (${assertion.length} bytes, ${space}, ${assertion.algorithm}) expected ${assertion.compare === 'eq' ? '' : 'not '}${assertion.expected} but got ${normalizedActual}.`
  }
}

export function collectScenarioMemoryRanges(
  steps: readonly unknown[],
  build?: { loadAddress: number; payloadLength: number }
): { ranges: CompiledMemoryDumpRange[]; warnings: string[] } {
  const warnings: string[] = []
  const ranges: CompiledMemoryDumpRange[] = []
  const seen = new Set<string>()
  const add = (range: CompiledMemoryDumpRange): boolean => {
    const key = `${range.address}-${range.end}`
    if (seen.has(key)) return false
    const total = ranges.reduce((sum, entry) => sum + (entry.end - entry.address + 1), 0)
    if (ranges.length >= MAX_MEMORY_DUMP_RANGES) {
      warnings.push(`Failure memory dumps are capped at ${MAX_MEMORY_DUMP_RANGES} ranges.`)
      return false
    }
    if (total + (range.end - range.address + 1) > MAX_MEMORY_DUMP_BYTES) {
      warnings.push('Failure memory dumps are capped at 128 KiB; later ranges were omitted.')
      return false
    }
    seen.add(key)
    ranges.push(range)
    return true
  }
  const visit = (entry: unknown, index: number): void => {
    if (!isRecord(entry)) return
    const step =
      isRecord(entry.step) &&
      typeof entry.sourcePointer === 'string' &&
      typeof entry.planIndex === 'number'
        ? entry.step
        : entry
    if (step.op === 'assert' && isRecord(step.assertion)) {
      const assertion = step.assertion
      if (assertion.kind === 'memory') {
        let length: number
        try {
          length = memoryAssertionLength(assertion.expected as MemoryAssertion['expected'])
        } catch {
          return
        }
        if (
          typeof assertion.address === 'number' &&
          Number.isInteger(assertion.address) &&
          Number.isInteger(length)
        ) {
          add({
            address: assertion.address,
            end: assertion.address + length - 1,
            label: `assertion step ${index + 1}`
          })
        }
      } else if (
        assertion.kind === 'memoryHash' &&
        typeof assertion.address === 'number' &&
        typeof assertion.length === 'number'
      ) {
        add({
          address: assertion.address,
          end: assertion.address + assertion.length - 1,
          label: `assertion step ${index + 1}`
        })
      }
    }
    if (Array.isArray(step.body)) {
      for (const [bodyIndex, child] of step.body.entries()) visit(child, bodyIndex)
    }
  }
  for (const [index, step] of steps.entries()) visit(step, index)
  if (build !== undefined && build.payloadLength > 0) {
    add({
      address: build.loadAddress,
      end: build.loadAddress + build.payloadLength - 1,
      label: 'program'
    })
  }
  return { ranges, warnings }
}

function normalizeRegion(raw: unknown, label: string): Region {
  if (!isRecord(raw)) throw new Error(`${label} must be an object.`)
  rejectUnknown(raw, ['x', 'y', 'width', 'height', 'scale'], label)
  const region: Region = {
    x: requireInteger(raw.x, `${label} x`, 0, 319),
    y: requireInteger(raw.y, `${label} y`, 0, 199),
    width: requireInteger(raw.width, `${label} width`, 1, 320),
    height: requireInteger(raw.height, `${label} height`, 1, 200),
    scale: requireInteger(raw.scale, `${label} scale`, 1, 8)
  }
  try {
    validateRegion(region)
  } catch (error) {
    throw wrappedError(error)
  }
  return region
}

function normalizeBudgetOptionsV1(raw: unknown, label: string): Record<string, unknown> {
  if (raw === undefined) return {}
  if (!isRecord(raw)) throw new Error(`${label} must be an object.`)
  rejectUnknown(
    raw,
    [
      'frames',
      'warmupFrames',
      'marker',
      'markerPolicy',
      'budgetCycles',
      'reservedCycles',
      'boundaryLine',
      'perFrame',
      'includeWorstTrace'
    ],
    label
  )
  const result: Record<string, unknown> = {}
  if (raw.frames !== undefined) {
    result.frames = requireInteger(
      raw.frames,
      `${label}.frames`,
      MIN_FRAME_BUDGET_FRAMES,
      MAX_FRAME_BUDGET_FRAMES
    )
  }
  if (raw.warmupFrames !== undefined) {
    result.warmupFrames = requireInteger(
      raw.warmupFrames,
      `${label}.warmupFrames`,
      MIN_FRAME_BUDGET_WARMUP,
      MAX_FRAME_BUDGET_WARMUP
    )
  }
  if (raw.marker !== undefined) {
    try {
      result.marker = parseFrameBudgetMarker(raw.marker)
    } catch (error) {
      throw new Error(`${label}.marker is invalid: ${sentence(errorMessage(error))}`, {
        cause: error
      })
    }
  }
  if (raw.markerPolicy !== undefined) {
    if (raw.markerPolicy !== 'strict' && raw.markerPolicy !== 'tolerant') {
      throw new Error(`${label}.markerPolicy must be "strict" or "tolerant".`)
    }
    result.markerPolicy = raw.markerPolicy
  }
  if (raw.budgetCycles !== undefined) {
    result.budgetCycles = requireInteger(
      raw.budgetCycles,
      `${label}.budgetCycles`,
      MIN_FRAME_BUDGET_CYCLES,
      MAX_FRAME_BUDGET_CYCLES
    )
  }
  if (raw.reservedCycles !== undefined) {
    result.reservedCycles = requireInteger(
      raw.reservedCycles,
      `${label}.reservedCycles`,
      0,
      MAX_FRAME_BUDGET_RESERVED
    )
  }
  if (raw.boundaryLine !== undefined) {
    result.boundaryLine = requireInteger(raw.boundaryLine, `${label}.boundaryLine`, 1, 0xffff)
  }
  if (raw.perFrame !== undefined) {
    result.perFrame = requireBoolean(raw.perFrame, `${label}.perFrame`)
  }
  if (raw.includeWorstTrace !== undefined) {
    result.includeWorstTrace = requireBoolean(raw.includeWorstTrace, `${label}.includeWorstTrace`)
  }
  return result
}

function normalizeBudgetOptionsV2(
  raw: unknown,
  label: string,
  context: CompileContext
): { options: Record<string, unknown>; resolvedBudget: ScenarioResolvedBudget } {
  if (raw === undefined) raw = {}
  if (!isRecord(raw)) throw new Error(`${label} must be an object.`)
  if (raw.frames !== undefined) {
    throw new Error(
      `${label}.frames is not supported inline in schemaVersion 2; advance frames between measure and endMeasure instead.`
    )
  }
  if (raw.marker !== undefined) {
    throw new Error(
      `${label}.marker is not accepted inline in schemaVersion 2; configure start/end markers in active subsystems instead.`
    )
  }
  rejectUnknown(
    raw,
    [
      'mode',
      'subsystems',
      'budgets',
      'budgetCycles',
      'includeVicDmaEstimate',
      'markerPolicy',
      'perFrame'
    ],
    label
  )
  let mode: 'period' | 'active' | undefined
  if (raw.mode !== undefined) {
    if (raw.mode !== 'period' && raw.mode !== 'active') {
      throw new Error(`${label}.mode must be "period" or "active".`)
    }
    mode = raw.mode
  }
  let subsystems: ActiveSubsystemSpec[] | undefined
  if (raw.subsystems !== undefined) {
    try {
      subsystems = parseActiveSubsystemList(raw.subsystems, `${label}.subsystems`)
    } catch (error) {
      throw wrappedError(error)
    }
  }
  let budgets: ActiveBudgetSpec[] | undefined
  if (raw.budgets !== undefined) {
    try {
      budgets = parseActiveBudgetList(raw.budgets, `${label}.budgets`)
    } catch (error) {
      throw wrappedError(error)
    }
  }
  let budgetCycles: number | undefined
  if (raw.budgetCycles !== undefined) {
    budgetCycles = requireInteger(raw.budgetCycles, `${label}.budgetCycles`, 1, 1_000_000)
  }
  let includeVicDmaEstimate: boolean | undefined
  if (raw.includeVicDmaEstimate !== undefined) {
    includeVicDmaEstimate = requireBoolean(
      raw.includeVicDmaEstimate,
      `${label}.includeVicDmaEstimate`
    )
  }
  let markerPolicy: 'strict' | 'tolerant' | undefined
  if (raw.markerPolicy !== undefined) {
    if (raw.markerPolicy !== 'strict' && raw.markerPolicy !== 'tolerant') {
      throw new Error(`${label}.markerPolicy must be "strict" or "tolerant".`)
    }
    markerPolicy = raw.markerPolicy
  }
  let perFrame: boolean | undefined
  if (raw.perFrame !== undefined) {
    perFrame = requireBoolean(raw.perFrame, `${label}.perFrame`)
  }
  let resolved
  try {
    resolved = resolveActiveFrameBudgetConfig({
      requestMode: mode,
      configMode: context.activeBudgetConfig.mode,
      requestSubsystems: subsystems,
      configSubsystems: context.activeBudgetConfig.subsystems,
      requestBudgets: budgets,
      configBudgets: context.activeBudgetConfig.budgets,
      requestBudgetCycles: budgetCycles,
      configIncludeVicDmaEstimate: context.activeBudgetConfig.includeVicDmaEstimate,
      requestIncludeVicDmaEstimate: includeVicDmaEstimate,
      configMarker: context.activeBudgetConfig.marker
    })
  } catch (error) {
    throw wrappedError(error)
  }
  context.warnings.push(...resolved.warnings)
  const options: Record<string, unknown> = {
    ...(mode !== undefined ? { mode } : {}),
    ...(subsystems !== undefined ? { subsystems } : {}),
    ...(budgets !== undefined ? { budgets } : {}),
    ...(budgetCycles !== undefined ? { budgetCycles } : {}),
    ...(includeVicDmaEstimate !== undefined ? { includeVicDmaEstimate } : {}),
    ...(markerPolicy !== undefined ? { markerPolicy } : {}),
    ...(perFrame !== undefined ? { perFrame } : {})
  }
  return {
    options,
    resolvedBudget: {
      mode: resolved.mode,
      active: resolved.active,
      markerPolicy: markerPolicy ?? 'strict',
      perFrame: perFrame ?? true,
      warnings: [...resolved.warnings]
    }
  }
}

function normalizeProfileOptions(raw: unknown, label: string): Record<string, unknown> {
  if (raw === undefined) return {}
  if (!isRecord(raw)) throw new Error(`${label} must be an object.`)
  rejectUnknown(raw, ['top'], label)
  if (raw.top === undefined) return {}
  return { top: requireInteger(raw.top, `${label}.top`, 1, 500) }
}

function normalizeSidOptions(raw: unknown, label: string): Record<string, never> {
  if (raw === undefined) return {}
  if (!isRecord(raw)) throw new Error(`${label} must be an object.`)
  rejectUnknown(raw, [], label)
  return {}
}

function normalizeBudgetConfig(raw: unknown): NormalizedBudgetView {
  if (raw === undefined) return {}
  if (!isRecord(raw)) throw new Error('Gameplay scenario activeBudgetConfig must be an object.')
  let source = raw
  let bareFrameBudget: Record<string, unknown> | undefined
  if (isRecord(raw.testing)) {
    const testing = raw.testing
    if (isRecord(testing.frameBudget)) bareFrameBudget = testing.frameBudget
  } else if ('active' in raw) {
    bareFrameBudget = raw
  }
  if (bareFrameBudget !== undefined) {
    const frameBudget = bareFrameBudget
    const active = frameBudget.active
    const parsedActive =
      active !== undefined ? parseActiveFrameBudgetConfigBlock(active) : undefined
    const view: Record<string, unknown> = {}
    if (frameBudget.mode !== undefined) view.mode = frameBudget.mode
    if (frameBudget.marker !== undefined) view.marker = frameBudget.marker
    if (parsedActive !== undefined) {
      view.subsystems = parsedActive.subsystems
      view.budgets = parsedActive.budgets
      if (parsedActive.includeVicDmaEstimate !== undefined) {
        view.includeVicDmaEstimate = parsedActive.includeVicDmaEstimate
      }
    }
    source = view
  }
  rejectUnknown(
    source,
    ['mode', 'marker', 'subsystems', 'budgets', 'includeVicDmaEstimate'],
    'Gameplay scenario activeBudgetConfig'
  )
  const view: NormalizedBudgetView = {}
  if (source.mode !== undefined) {
    if (source.mode !== 'period' && source.mode !== 'active') {
      throw new Error('Gameplay scenario activeBudgetConfig.mode must be "period" or "active".')
    }
    view.mode = source.mode
  }
  if (source.marker !== undefined) {
    try {
      view.marker = parseFrameBudgetMarker(source.marker)
    } catch (error) {
      throw wrappedError(error)
    }
  }
  if (source.subsystems !== undefined) {
    try {
      view.subsystems = parseActiveSubsystemList(source.subsystems, 'activeBudgetConfig.subsystems')
    } catch (error) {
      throw wrappedError(error)
    }
  }
  if (source.budgets !== undefined) {
    try {
      view.budgets = parseActiveBudgetList(source.budgets, 'activeBudgetConfig.budgets')
    } catch (error) {
      throw wrappedError(error)
    }
  }
  if (source.includeVicDmaEstimate !== undefined) {
    view.includeVicDmaEstimate = requireBoolean(
      source.includeVicDmaEstimate,
      'Gameplay scenario activeBudgetConfig.includeVicDmaEstimate'
    )
  }
  return view
}

function normalizeScenarioScalar(value: unknown, label: string): ScenarioScalar {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error(`${label} must be a finite number, boolean or string.`)
    }
    return value
  }
  if (typeof value === 'string') {
    if (value.length > MAX_SCENARIO_VAR_STRING_LENGTH) {
      throw new Error(
        `${label} string must be at most ${MAX_SCENARIO_VAR_STRING_LENGTH} characters.`
      )
    }
    return value
  }
  throw new Error(`${label} must be ${SCENARIO_SCALAR_ERROR}`)
}

function validateIdentifier(raw: unknown, label: string): string {
  if (typeof raw !== 'string' || !SCENARIO_IDENTIFIER_PATTERN.test(raw)) {
    throw new Error(`${label} must match identifier pattern ^[A-Za-z_][A-Za-z0-9_]{0,63}$.`)
  }
  return raw
}

function validateVariableName(raw: string, label: string): void {
  validateIdentifier(raw, label)
  if (FORBIDDEN_VARIABLE_NAMES.has(raw)) {
    throw new Error(`${label} "${raw}" is reserved and cannot be used.`)
  }
}

export function normalizeScenarioVars(raw: unknown, label = 'Scenario vars'): ScenarioVars {
  if (!isRecord(raw)) throw new Error(`${label} must be an object of scalar values.`)
  const keys = Object.keys(raw)
  if (keys.length > MAX_SCENARIO_VARS) {
    throw new Error(`${label} may contain at most ${MAX_SCENARIO_VARS} entries.`)
  }
  const result: ScenarioVars = {}
  for (const key of keys) {
    validateVariableName(key, `${label} name`)
    const value = normalizeScenarioScalar(raw[key], `${label}.${key}`)
    setSafeKey(result as Record<string, unknown>, key, value)
  }
  return result
}

export function normalizeScenarioRetryPolicy(raw: unknown): {
  maxAttempts: number
  falseStopRetries: number
} {
  if (raw === undefined) return { maxAttempts: 3, falseStopRetries: 2 }
  if (!isRecord(raw)) {
    throw new Error(
      'Scenario retry must be an object with optional maxAttempts and falseStopRetries.'
    )
  }
  for (const key of Object.keys(raw)) {
    if (key !== 'maxAttempts' && key !== 'falseStopRetries') {
      throw new Error(`Unknown retry field "${key}".`)
    }
  }
  const maxAttempts =
    raw.maxAttempts === undefined ? 3 : requireInteger(raw.maxAttempts, 'retry.maxAttempts', 1, 5)
  const falseStopRetries =
    raw.falseStopRetries === undefined
      ? 2
      : requireInteger(raw.falseStopRetries, 'retry.falseStopRetries', 0, 5)
  return { maxAttempts, falseStopRetries }
}

export function normalizeScenarioTimeoutMs(raw: unknown): number {
  if (raw === undefined) return DEFAULT_SCENARIO_TIMEOUT_MS
  return requireInteger(
    raw,
    'Gameplay test timeoutMs',
    MIN_SCENARIO_TIMEOUT_MS,
    MAX_SCENARIO_TIMEOUT_MS
  )
}

function normalizeFlags(raw: unknown): NormalizedScenarioFlags {
  if (raw === undefined) {
    raw = {}
  }
  if (!isRecord(raw)) throw new Error('Gameplay scenario flags must be an object.')
  rejectUnknown(
    raw,
    ['stopOnFailure', 'retry', 'timeoutMs', 'maxFrames'],
    'Gameplay scenario flags'
  )
  const stopOnFailure =
    raw.stopOnFailure === undefined
      ? true
      : requireBoolean(raw.stopOnFailure, 'Gameplay test stopOnFailure')
  const retry = normalizeScenarioRetryPolicy(raw.retry)
  const timeoutMs = normalizeScenarioTimeoutMs(raw.timeoutMs)
  const maxFrames =
    raw.maxFrames === undefined
      ? DEFAULT_MAX_FRAMES
      : requireInteger(raw.maxFrames, 'Gameplay test maxFrames', MIN_MAX_FRAMES, MAX_FRAMES)
  return { stopOnFailure, retry, timeoutMs, maxFrames }
}

export function substituteScenarioVariables(
  value: unknown,
  vars: ScenarioVars,
  context: { path: string; declaredNames: string[] }
): unknown {
  const declared = context.declaredNames.length > 0 ? context.declaredNames.join(', ') : '(none)'
  const lookup = (name: string, path: string): ScenarioScalar => {
    if (!hasOwn(vars, name)) {
      throw new Error(
        `Scenario variable "${name}" is undefined at ${path || '/'}; declared variables: ${declared}.`
      )
    }
    return vars[name] as ScenarioScalar
  }
  const escapePointer = (segment: string): string =>
    segment.replace(/~/g, '~0').replace(/\//g, '~1')
  const joinPath = (base: string, segment: string | number): string => {
    const suffix = typeof segment === 'number' ? `/${segment}` : `/${escapePointer(segment)}`
    return base === '' ? suffix : `${base}${suffix}`
  }
  const substituteString = (input: string, path: string): ScenarioScalar | string => {
    const whole = /^\$\{([^{}]+)\}$/.exec(input)
    if (whole !== null && !input.startsWith('$${')) {
      return lookup(whole[1] as string, path)
    }
    let output = ''
    let index = 0
    while (index < input.length) {
      if (input.startsWith('$${', index)) {
        output += '${'
        index += 3
        continue
      }
      if (input.startsWith('${', index)) {
        const end = input.indexOf('}', index + 2)
        if (end === -1) {
          throw new Error(`Scenario variable reference is unterminated at ${path || '/'}.`)
        }
        const name = input.slice(index + 2, end)
        if (name.length === 0 || name.includes('${')) {
          throw new Error(`Scenario variable reference "${name}" is invalid at ${path || '/'}.`)
        }
        const found = lookup(name, path)
        output += String(found)
        index = end + 1
        continue
      }
      output += input[index] as string
      index += 1
    }
    return output
  }
  const visit = (entry: unknown, path: string): unknown => {
    if (typeof entry === 'string') return substituteString(entry, path)
    if (Array.isArray(entry)) {
      return entry.map((item, index) => visit(item, joinPath(path, index)))
    }
    if (isRecord(entry)) {
      const out: Record<string, unknown> = {}
      for (const key of Object.keys(entry)) {
        setSafeKey(out, key, visit(entry[key], joinPath(path, key)))
      }
      return out
    }
    return entry
  }
  return visit(value, context.path)
}

function validateMacroStepStructure(steps: readonly unknown[], label: string): void {
  for (const entry of steps) {
    if (!isRecord(entry)) throw new Error(`${label} step must be an object.`)
    const op = entry.op
    if (typeof op !== 'string') throw new Error(`${label} step is missing a supported op.`)
    if (RECURSIVE_OPS.has(op)) {
      throw new Error(`${label} step uses recursive composite op "${op}", which is not allowed.`)
    }
    if (op === 'repeat') {
      rejectUnknown(entry, ['op', 'count', 'body'], `${label} repeat`)
      if (typeof entry.count === 'number') {
        requireInteger(entry.count, `${label} repeat count`, 1, MAX_SCENARIO_REPEAT_ITERATIONS)
      } else if (typeof entry.count !== 'string') {
        throw new Error(`${label} repeat count must be an integer or string template.`)
      }
      if (!Array.isArray(entry.body) || entry.body.length < 1 || entry.body.length > 500) {
        throw new Error(`${label} repeat body must contain 1 to 500 steps.`)
      }
      validateMacroStepStructure(entry.body, `${label} repeat`)
      continue
    }
    if (op === 'for') {
      rejectUnknown(entry, ['op', 'var', 'from', 'to', 'step', 'body'], `${label} for`)
      validateIdentifier(entry.var, `${label} for var`)
      for (const field of ['from', 'to'] as const) {
        const value = entry[field]
        if (typeof value === 'number') {
          if (!Number.isInteger(value) || value < -1_000_000 || value > 1_000_000) {
            throw new Error(
              `${label} for ${field} must be an integer between -1000000 and 1000000 or a string template.`
            )
          }
        } else if (typeof value !== 'string') {
          throw new Error(`${label} for ${field} must be an integer or string template.`)
        }
      }
      if (entry.step !== undefined) {
        if (typeof entry.step === 'number') {
          if (!Number.isSafeInteger(entry.step) || entry.step === 0) {
            throw new Error(`${label} for step must be a nonzero safe integer.`)
          }
        } else if (typeof entry.step !== 'string') {
          throw new Error(`${label} for step must be a nonzero safe integer or string template.`)
        }
      }
      if (!Array.isArray(entry.body) || entry.body.length < 1) {
        throw new Error(`${label} for body must contain at least 1 step.`)
      }
      validateMacroStepStructure(entry.body, `${label} for`)
      continue
    }
    if (op === 'until') {
      rejectUnknown(
        entry,
        [
          'op',
          'condition',
          'conditions',
          'mode',
          'atLeastOnce',
          'timeoutFrames',
          'maxIterations',
          'minFrames',
          'body'
        ],
        `${label} until`
      )
      if (entry.atLeastOnce !== undefined && typeof entry.atLeastOnce !== 'string') {
        requireBoolean(entry.atLeastOnce, `${label} until atLeastOnce`)
      }
      if (entry.timeoutFrames !== undefined && typeof entry.timeoutFrames !== 'string') {
        requireInteger(entry.timeoutFrames, `${label} until timeoutFrames`, 1, MAX_FRAMES)
      }
      if (entry.maxIterations !== undefined && typeof entry.maxIterations !== 'string') {
        requireInteger(
          entry.maxIterations,
          `${label} until maxIterations`,
          1,
          MAX_SCENARIO_REPEAT_ITERATIONS
        )
      }
      if (entry.minFrames !== undefined && typeof entry.minFrames !== 'string') {
        requireInteger(entry.minFrames, `${label} until minFrames`, 0, MAX_FRAMES)
      }
      if (!Array.isArray(entry.body) || entry.body.length < 1) {
        throw new Error(`${label} until body must contain at least 1 step.`)
      }
      validateMacroStepStructure(entry.body, `${label} until`)
      continue
    }
    if (op === 'macro') {
      rejectUnknown(entry, ['op', 'name', 'args'], `${label} macro call`)
      if (typeof entry.name !== 'string')
        throw new Error(`${label} macro call name must be a string.`)
      continue
    }
    if (!(LEAF_STEP_OPS as readonly string[]).includes(op)) {
      throw new Error(`${label} step has unsupported op "${op}".`)
    }
    rejectUnknown(entry, allowedFieldsForLeaf(op, 2), `${label} ${op}`)
  }
}

function normalizeMacros(raw: unknown): Map<string, NormalizedMacro> {
  const macros = new Map<string, NormalizedMacro>()
  if (raw === undefined) return macros
  if (!isRecord(raw)) throw new Error('Gameplay scenario macros must be an object.')
  const entries = Object.entries(raw)
  for (const [name, definition] of entries) {
    validateVariableName(name, 'Gameplay scenario macro name')
    if (!isRecord(definition)) {
      throw new Error(`Gameplay scenario macro "${name}" must be an object.`)
    }
    rejectUnknown(definition, ['params', 'steps'], `Gameplay scenario macro "${name}"`)
    const params: string[] = []
    if (definition.params !== undefined) {
      if (!Array.isArray(definition.params)) {
        throw new Error(`Gameplay scenario macro "${name}" params must be an array.`)
      }
      if (definition.params.length < 1) {
        throw new Error(
          `Gameplay scenario macro "${name}" params must contain at least 1 identifier.`
        )
      }
      const seen = new Set<string>()
      for (const param of definition.params) {
        const valid = validateIdentifier(param, `Gameplay scenario macro "${name}" param`)
        validateVariableName(valid, `Gameplay scenario macro "${name}" param`)
        if (seen.has(valid)) {
          throw new Error(
            `Gameplay scenario macro "${name}" params must be unique; duplicate "${valid}".`
          )
        }
        seen.add(valid)
        params.push(valid)
      }
    }
    if (!Array.isArray(definition.steps)) {
      throw new Error(`Gameplay scenario macro "${name}" steps must be an array.`)
    }
    if (definition.steps.length < 1) {
      throw new Error(`Gameplay scenario macro "${name}" steps must contain at least 1 step.`)
    }
    const bodyNodeCount = countAuthoredSteps(definition.steps, `macro "${name}"`)
    validateMacroStepStructure(definition.steps, `Gameplay scenario macro "${name}"`)
    macros.set(name, {
      name,
      params,
      steps: definition.steps,
      bodyNodeCount
    })
  }
  return macros
}

function scanMacroCalls(steps: readonly unknown[], out: Set<string>): void {
  for (const step of steps) {
    if (!isRecord(step)) continue
    if (step.op === 'macro' && typeof step.name === 'string') out.add(step.name)
    if (Array.isArray(step.body)) scanMacroCalls(step.body, out)
  }
}

function validateMacroGraph(macros: Map<string, NormalizedMacro>): void {
  const dependencies = new Map<string, string[]>()
  for (const [name, macro] of macros) {
    const calls = new Set<string>()
    scanMacroCalls(macro.steps, calls)
    for (const called of calls) {
      if (!macros.has(called)) {
        throw new Error(
          `Gameplay scenario macro "${name}" calls unknown macro "${called}"; declared macros: ${[...macros.keys()].sort().join(', ') || '(none)'}.`
        )
      }
    }
    dependencies.set(name, [...calls])
  }
  const visiting = new Set<string>()
  const visited = new Set<string>()
  const stack: string[] = []
  const visit = (name: string): void => {
    if (visited.has(name)) return
    if (visiting.has(name)) {
      const start = stack.indexOf(name)
      const cycle = [...stack.slice(start), name].join(' -> ')
      throw new Error(`Gameplay scenario macro recursion cycle detected: ${cycle}.`)
    }
    visiting.add(name)
    stack.push(name)
    for (const next of dependencies.get(name) ?? []) visit(next)
    stack.pop()
    visiting.delete(name)
    visited.add(name)
  }
  for (const name of macros.keys()) visit(name)
}

function countAuthoredSteps(steps: readonly unknown[], label: string): number {
  let count = 0
  for (const step of steps) {
    if (!isRecord(step)) {
      throw new Error(`${label} step node must be an object.`)
    }
    count += 1
    if (Array.isArray(step.body)) {
      count += countAuthoredSteps(step.body, label)
    }
  }
  return count
}

function allowedFieldsForLeaf(op: string, version: ScenarioSchemaVersion): readonly string[] {
  if (op === 'waitFrames') return ['op', 'count']
  if (op === 'waitUntil') {
    return version === 1
      ? ['op', 'condition', 'timeoutFrames', 'minFrames']
      : ['op', 'condition', 'conditions', 'mode', 'timeoutFrames', 'minFrames']
  }
  if (op === 'assertUntil') {
    return version === 1
      ? ['op', 'condition', 'timeoutFrames', 'minFrames', 'message']
      : ['op', 'condition', 'conditions', 'mode', 'timeoutFrames', 'minFrames', 'message']
  }
  if (op === 'joystick') {
    return ['op', 'port', 'action', 'up', 'down', 'left', 'right', 'fire', 'frames']
  }
  if (op === 'keyboard') return ['op', 'action', 'keys', 'frames']
  if (op === 'capture') return ['op', 'name', 'region', 'includeImage']
  if (op === 'assert') return ['op', 'assertion', 'message']
  if (op === 'checkpoint') return ['op', 'name']
  if (op === 'restore') return ['op', 'name']
  if (op === 'measure') return ['op', 'kind', 'name', 'options']
  if (op === 'endMeasure') return ['op', 'name']
  return ['op', 'text']
}

function validateLeafStep(
  raw: Record<string, unknown>,
  version: ScenarioSchemaVersion,
  label: string,
  context: CompileContext,
  scope: MeasureScope
): {
  step: Record<string, unknown>
  conditionMeta?: ScenarioConditionMeta[]
  resolvedBudget?: ScenarioResolvedBudget
} {
  const op = raw.op
  if (typeof op !== 'string') throw new Error(`${label} is missing a supported op.`)
  if (RECURSIVE_OPS.has(op)) {
    throw new Error(
      `${label} uses recursive composite op "${op}", which is not allowed; gameplay_test, batch_execute and test_report cannot be scenario steps.`
    )
  }
  if ((V2_CONTAINER_OPS as readonly string[]).includes(op) || op === 'macro') {
    if (version === 1) {
      throw new Error(`${label} uses v2 op "${op}" which requires schemaVersion 2.`)
    }
    return { step: raw }
  }
  if (!(LEAF_STEP_OPS as readonly string[]).includes(op)) {
    throw new Error(
      `${label} has unsupported op "${String(op)}"; use ${LEAF_STEP_OPS.join(', ')}${version === 2 ? ', repeat, for, until, macro' : ''}.`
    )
  }
  if (op === 'waitFrames') {
    rejectUnknown(raw, ['op', 'count'], label)
    return {
      step: {
        op,
        count: requireInteger(raw.count, `${label} count`, 1, MAX_FRAMES)
      }
    }
  }
  if (op === 'waitUntil' || op === 'assertUntil') {
    const allowed =
      op === 'waitUntil' ? allowedFieldsForLeaf(op, version) : allowedFieldsForLeaf(op, version)
    rejectUnknown(raw, allowed, label)
    const fields = normalizeWaitFields(raw, label, version)
    const normalized: Record<string, unknown> = {
      op,
      ...(fields.condition !== undefined ? { condition: fields.condition } : {}),
      ...(fields.conditions !== undefined
        ? { conditions: fields.conditions, mode: fields.mode }
        : {}),
      timeoutFrames: fields.timeoutFrames,
      minFrames: fields.minFrames
    }
    if (op === 'assertUntil' && raw.message !== undefined) {
      normalized.message = requireSingleLine(raw.message, `${label} message`, 1, MAX_LABEL_LENGTH)
    }
    return { step: normalized, conditionMeta: fields.conditionMeta }
  }
  if (op === 'joystick') {
    rejectUnknown(raw, allowedFieldsForLeaf(op, version), label)
    const port = raw.port === undefined ? 2 : requireInteger(raw.port, `${label} port`, 1, 2)
    if (raw.action !== 'set' && raw.action !== 'press' && raw.action !== 'release') {
      throw new Error(`${label} joystick action must be "set", "press" or "release".`)
    }
    for (const flag of ['up', 'down', 'left', 'right', 'fire'] as const) {
      if (raw[flag] !== undefined && typeof raw[flag] !== 'boolean') {
        throw new Error(`${label} joystick ${flag} must be a boolean.`)
      }
    }
    const frames =
      raw.frames !== undefined
        ? requireInteger(raw.frames, `${label} joystick frames`, 1, MAX_JOYSTICK_FRAMES)
        : undefined
    if (raw.action === 'press' && frames === undefined) {
      throw new Error(
        `${label} joystick press requires frames between 1 and ${MAX_JOYSTICK_FRAMES}.`
      )
    }
    return {
      step: {
        op,
        port: port as 1 | 2,
        action: raw.action,
        ...(raw.up !== undefined ? { up: raw.up as boolean } : {}),
        ...(raw.down !== undefined ? { down: raw.down as boolean } : {}),
        ...(raw.left !== undefined ? { left: raw.left as boolean } : {}),
        ...(raw.right !== undefined ? { right: raw.right as boolean } : {}),
        ...(raw.fire !== undefined ? { fire: raw.fire as boolean } : {}),
        ...(frames !== undefined ? { frames } : {})
      }
    }
  }
  if (op === 'keyboard') {
    rejectUnknown(raw, allowedFieldsForLeaf(op, version), label)
    if (
      raw.action !== 'down' &&
      raw.action !== 'up' &&
      raw.action !== 'tap' &&
      raw.action !== 'release'
    ) {
      throw new Error(`${label} keyboard action must be "down", "up", "tap" or "release".`)
    }
    if (!Array.isArray(raw.keys) || raw.keys.length < 1 || raw.keys.length > 64) {
      throw new Error(`${label} keyboard keys must contain 1-64 key names.`)
    }
    const keys: string[] = []
    const seen = new Set<string>()
    for (const entry of raw.keys) {
      if (
        typeof entry !== 'string' ||
        entry.length === 0 ||
        entry.length > 32 ||
        !SAFE_KEY_PATTERN.test(entry)
      ) {
        throw new Error(`${label} keyboard keys must be safe key names of at most 32 characters.`)
      }
      if (seen.has(entry)) throw new Error(`${label} keyboard keys must not contain duplicates.`)
      seen.add(entry)
      keys.push(entry)
    }
    const frames =
      raw.frames !== undefined
        ? requireInteger(raw.frames, `${label} keyboard frames`, 1, MAX_JOYSTICK_FRAMES)
        : undefined
    return {
      step: {
        op,
        action: raw.action,
        keys,
        ...(frames !== undefined ? { frames } : {})
      }
    }
  }
  if (op === 'capture') {
    rejectUnknown(raw, allowedFieldsForLeaf(op, version), label)
    return {
      step: {
        op,
        name: validateSafeFlatName(raw.name, `${label} capture name`, MAX_CAPTURE_NAME_LENGTH),
        ...(raw.region !== undefined
          ? { region: normalizeRegion(raw.region, `${label} region`) }
          : {}),
        ...(raw.includeImage !== undefined
          ? { includeImage: requireBoolean(raw.includeImage, `${label} includeImage`) }
          : {})
      }
    }
  }
  if (op === 'assert') {
    rejectUnknown(raw, allowedFieldsForLeaf(op, version), label)
    return {
      step: {
        op,
        assertion: normalizeAssertion(raw.assertion, `${label} assertion`),
        ...(raw.message !== undefined
          ? { message: requireSingleLine(raw.message, `${label} message`, 1, MAX_LABEL_LENGTH) }
          : {})
      }
    }
  }
  if (op === 'checkpoint') {
    rejectUnknown(raw, allowedFieldsForLeaf(op, version), label)
    return {
      step: {
        op,
        name: validateSafeFlatName(
          raw.name,
          `${label} checkpoint name`,
          MAX_CHECKPOINT_NAME_LENGTH,
          CHECKPOINT_NAME_SUFFIXES
        )
      }
    }
  }
  if (op === 'restore') {
    rejectUnknown(raw, allowedFieldsForLeaf(op, version), label)
    return {
      step: {
        op,
        name: validateSafeFlatName(
          raw.name,
          `${label} restore name`,
          MAX_CAPTURE_NAME_LENGTH,
          CHECKPOINT_NAME_SUFFIXES
        )
      }
    }
  }
  if (op === 'measure') {
    rejectUnknown(raw, allowedFieldsForLeaf(op, version), label)
    if (scope.activeMeasure !== undefined) {
      throw new Error(
        `${label} cannot start measure "${String(raw.name)}" while measure "${scope.activeMeasure.name}" is still open; call endMeasure first.`
      )
    }
    const kind = raw.kind
    if (kind !== 'budget' && kind !== 'profile' && kind !== 'sid') {
      throw new Error(`${label} kind must be budget, profile or sid.`)
    }
    const name = validateSafeFlatName(raw.name, `${label} name`, MAX_MEASURE_NAME_LENGTH)
    const optionsLabel = `${label} options`
    let options: Record<string, unknown>
    let resolvedBudget: ScenarioResolvedBudget | undefined
    if (kind === 'budget') {
      if (version === 2) {
        const normalized = normalizeBudgetOptionsV2(raw.options, optionsLabel, context)
        options = normalized.options
        resolvedBudget = normalized.resolvedBudget
      } else {
        options = normalizeBudgetOptionsV1(raw.options, optionsLabel)
      }
    } else if (kind === 'profile') {
      options = normalizeProfileOptions(raw.options, optionsLabel)
    } else {
      options = normalizeSidOptions(raw.options, optionsLabel)
    }
    scope.activeMeasure = { name, kind, sourcePointer: '' }
    return {
      step: {
        op,
        kind,
        name,
        ...(raw.options !== undefined ? { options } : {})
      },
      ...(resolvedBudget !== undefined ? { resolvedBudget } : {})
    }
  }
  if (op === 'endMeasure') {
    rejectUnknown(raw, allowedFieldsForLeaf(op, version), label)
    const name = validateSafeFlatName(raw.name, `${label} endMeasure name`, MAX_MEASURE_NAME_LENGTH)
    if (scope.activeMeasure === undefined) {
      throw new Error(`${label} endMeasure "${name}" has no matching open measure.`)
    }
    if (scope.activeMeasure.name !== name) {
      throw new Error(
        `${label} endMeasure "${name}" does not match the open measure "${scope.activeMeasure.name}".`
      )
    }
    scope.activeMeasure = undefined
    return { step: { op, name } }
  }
  rejectUnknown(raw, allowedFieldsForLeaf(op, version), label)
  if (
    typeof raw.text !== 'string' ||
    raw.text.trim().length === 0 ||
    raw.text.length > MAX_LABEL_LENGTH ||
    /[\0\r\n]/.test(raw.text)
  ) {
    throw new Error(
      `${label} label text must be a non-empty single-line string of at most ${MAX_LABEL_LENGTH} characters.`
    )
  }
  return { step: { op: 'label', text: raw.text } }
}

function joystickMask(step: Record<string, unknown>): number {
  return (
    (step.up === true ? 1 : 0) +
    (step.down === true ? 2 : 0) +
    (step.left === true ? 4 : 0) +
    (step.right === true ? 8 : 0) +
    (step.fire === true ? 16 : 0)
  )
}

function replayEventForInputStep(
  step: Record<string, unknown>,
  frame: number,
  sequence: number
): ReplayEvent {
  if (step.op === 'joystick') {
    const action = step.action as 'set' | 'press' | 'release'
    const port = step.port as 1 | 2
    const mask = joystickMask(step)
    return {
      frame,
      sequence,
      type: 'joystick',
      port,
      action,
      ...(action === 'release' ? { mask: 0 } : { mask }),
      ...(step.frames !== undefined ? { frames: step.frames as number } : {})
    }
  }
  const action = step.action as 'down' | 'up' | 'tap' | 'release'
  const keys = step.keys as string[]
  if (action === 'tap') {
    return {
      frame,
      sequence,
      type: 'keyboard',
      action: 'press',
      keys,
      frames: (step.frames as number | undefined) ?? 1
    }
  }
  if (action === 'down') {
    return {
      frame,
      sequence,
      type: 'keyboard',
      action: 'set',
      keys,
      ...(step.frames !== undefined ? { frames: step.frames as number } : {})
    }
  }
  return {
    frame,
    sequence,
    type: 'keyboard',
    action: 'release',
    keys,
    ...(step.frames !== undefined ? { frames: step.frames as number } : {})
  }
}

export function expandGameplayInputEvents(
  events: readonly ReplayEvent[],
  limits: ReplayExpansionLimits & { maxFrames: number }
): ExpandedReplayEvent[] {
  validateReplayEvents(events, {
    maxFrames: limits.maxFrames,
    maxExpandedEvents: limits.maxExpandedEvents,
    maxJsonBytes: limits.maxJsonBytes,
    schemaVersion: limits.schemaVersion ?? 2
  })
  return expandReplayEvents(events, {
    maxFrames: limits.maxFrames,
    maxExpandedEvents: limits.maxExpandedEvents,
    maxJsonBytes: limits.maxJsonBytes,
    schemaVersion: limits.schemaVersion ?? 2
  })
}

interface EmitContext {
  context: CompileContext
  out: CompiledScenarioStep[]
}

function emitCompiledStep(
  emit: EmitContext,
  op: ScenarioStepOp,
  sourcePointer: string,
  callPointers: string[] | undefined,
  step: unknown,
  extras: {
    conditionMeta?: ScenarioConditionMeta[]
    resolvedBudget?: ScenarioResolvedBudget
  } = {}
): CompiledScenarioStep {
  if (emit.context.nextPlanIndex >= MAX_SCENARIO_COMPILED_STEPS) {
    throw new Error(
      `Gameplay scenario steps compile to more than ${MAX_SCENARIO_COMPILED_STEPS} leaf plan steps; reduce repeat, for, loop or macro expansion.`
    )
  }
  const compiled: CompiledScenarioStep = {
    op,
    sourcePointer,
    ...(callPointers !== undefined && callPointers.length > 0
      ? { callPointers: [...callPointers] }
      : {}),
    planIndex: emit.context.nextPlanIndex,
    step,
    ...(extras.conditionMeta !== undefined ? { conditionMeta: extras.conditionMeta } : {}),
    ...(extras.resolvedBudget !== undefined ? { resolvedBudget: extras.resolvedBudget } : {})
  }
  emit.context.nextPlanIndex += 1
  emit.out.push(compiled)
  return compiled
}

function displayStepLabel(pointer: string): string {
  if (/^\/steps\/\d+$/.test(pointer)) {
    return `Gameplay scenario step ${Number(pointer.slice('/steps/'.length)) + 1}`
  }
  return `Gameplay scenario step at ${pointer}`
}

function substituteWithScope(value: unknown, path: string, scopeVars: ScenarioVars): unknown {
  return substituteScenarioVariables(value, scopeVars, {
    path,
    declaredNames: sortedKeys(scopeVars)
  })
}

function compileStepList(
  emit: EmitContext,
  rawSteps: readonly unknown[],
  pointerBase: string,
  scopeVars: ScenarioVars,
  callPointers: string[] | undefined,
  nestingDepth: number,
  measureScope: MeasureScope,
  boundaryLabel: string
): void {
  const context = emit.context
  for (const [index, rawStep] of rawSteps.entries()) {
    const pointer = `${pointerBase}/${index}`
    const label = displayStepLabel(pointer)
    if (!isRecord(rawStep)) throw new Error(`${label} must be an object.`)
    const op = rawStep.op
    if (typeof op !== 'string') throw new Error(`${label} is missing a supported op.`)
    if (RECURSIVE_OPS.has(op)) {
      throw new Error(
        `${label} uses recursive composite op "${op}", which is not allowed; gameplay_test, batch_execute and test_report cannot be scenario steps.`
      )
    }
    if (context.version === 1) {
      if ((V2_SPECIAL_OPS as readonly string[]).includes(op)) {
        throw new Error(`${label} uses v2 op "${op}" which requires schemaVersion 2.`)
      }
      if (!(LEAF_STEP_OPS as readonly string[]).includes(op)) {
        throw new Error(`${label} has unsupported op "${op}"; use ${LEAF_STEP_OPS.join(', ')}.`)
      }
      rejectUnknown(rawStep, allowedFieldsForLeaf(op, 1), label)
      const validated = validateLeafStep(rawStep, 1, label, context, measureScope)
      const compiledStep = emitCompiledStep(
        emit,
        op as ScenarioStepOp,
        pointer,
        callPointers,
        validated.step,
        {
          ...(validated.conditionMeta !== undefined
            ? { conditionMeta: validated.conditionMeta }
            : {}),
          ...(validated.resolvedBudget !== undefined
            ? { resolvedBudget: validated.resolvedBudget }
            : {})
        }
      )
      if (op === 'measure' && measureScope.activeMeasure !== undefined) {
        measureScope.activeMeasure.sourcePointer = pointer
      }
      handleInputTimeline(emit, compiledStep, validated.step)
      continue
    }
    if (op === 'macro') {
      rejectUnknown(rawStep, ['op', 'name', 'args'], label)
      if (typeof rawStep.name !== 'string') {
        throw new Error(`${label} macro name must be a string.`)
      }
      const macro = context.macros.get(rawStep.name)
      if (macro === undefined) {
        throw new Error(
          `${label} calls unknown macro "${rawStep.name}"; declared macros: ${[...context.macros.keys()].sort().join(', ') || '(none)'}.`
        )
      }
      if (measureScope.activeMeasure !== undefined) {
        throw new Error(
          `${label} macro expansion cannot cross an open measure "${measureScope.activeMeasure.name}"; close it with endMeasure before calling the macro.`
        )
      }
      if (nestingDepth + 1 > MAX_SCENARIO_NESTING_DEPTH) {
        throw new Error(
          `${label} loop/macro nesting depth exceeds the maximum of ${MAX_SCENARIO_NESTING_DEPTH}.`
        )
      }
      const nextCallPointers = [...(callPointers ?? []), pointer]
      if (nextCallPointers.length > MAX_SCENARIO_NESTING_DEPTH) {
        throw new Error(
          `${label} macro expansion depth exceeds the maximum of ${MAX_SCENARIO_NESTING_DEPTH}.`
        )
      }
      const rawArgs = rawStep.args === undefined ? {} : rawStep.args
      if (!isRecord(rawArgs)) throw new Error(`${label} macro args must be an object.`)
      for (const key of Object.keys(rawArgs)) {
        if (!macro.params.includes(key)) {
          throw new Error(
            `${label} macro "${macro.name}" received unknown/extra argument "${key}"; declared params: ${macro.params.join(', ') || '(none)'}.`
          )
        }
      }
      const boundArgs: ScenarioVars = {}
      for (const param of macro.params) {
        if (!hasOwn(rawArgs, param)) {
          throw new Error(
            `${label} macro "${macro.name}" is missing required argument "${param}"; pass all declared params: ${macro.params.join(', ')}.`
          )
        }
        const substituted = substituteWithScope(
          rawArgs[param],
          `${pointer}/args/${param}`,
          scopeVars
        )
        const scalar = normalizeScenarioScalar(
          substituted,
          `${label} macro "${macro.name}" argument "${param}"`
        )
        setSafeKey(boundArgs as Record<string, unknown>, param, scalar)
      }
      const macroScopeVars: ScenarioVars = { ...context.topVars, ...boundArgs }
      const macroScope: MeasureScope = {}
      compileStepList(
        emit,
        macro.steps,
        `/macros/${macro.name}/steps`,
        macroScopeVars,
        nextCallPointers,
        nestingDepth + 1,
        macroScope,
        `macro "${macro.name}"`
      )
      if (macroScope.activeMeasure !== undefined) {
        throw new Error(
          `Gameplay scenario measure "${macroScope.activeMeasure.name}" opened inside macro "${macro.name}" must be closed within the same macro expansion.`
        )
      }
      continue
    }
    if (op === 'repeat') {
      rejectUnknown(rawStep, ['op', 'count', 'body'], label)
      if (!Array.isArray(rawStep.body) || rawStep.body.length < 1 || rawStep.body.length > 500) {
        throw new Error(`${label} repeat body must contain 1 to 500 steps.`)
      }
      const count = requireInteger(
        substituteWithScope(rawStep.count, `${pointer}/count`, scopeVars),
        `${pointer}/count`,
        1,
        MAX_SCENARIO_REPEAT_ITERATIONS
      )
      if (measureScope.activeMeasure !== undefined) {
        throw new Error(
          `${label} repeat cannot cross an open measure "${measureScope.activeMeasure.name}"; close it with endMeasure before the loop.`
        )
      }
      if (nestingDepth + 1 > MAX_SCENARIO_NESTING_DEPTH) {
        throw new Error(
          `${label} loop/macro nesting depth exceeds the maximum of ${MAX_SCENARIO_NESTING_DEPTH}.`
        )
      }
      for (let iteration = 0; iteration < count; iteration += 1) {
        const iterationScope: MeasureScope = {}
        compileStepList(
          emit,
          rawStep.body,
          `${pointer}/body`,
          scopeVars,
          callPointers,
          nestingDepth + 1,
          iterationScope,
          'repeat'
        )
        if (iterationScope.activeMeasure !== undefined) {
          throw new Error(
            `Gameplay scenario measure "${iterationScope.activeMeasure.name}" opened inside a repeat body must close within the same iteration; measure cannot cross a loop boundary.`
          )
        }
      }
      continue
    }
    if (op === 'for') {
      rejectUnknown(rawStep, ['op', 'var', 'from', 'to', 'step', 'body'], label)
      if (!Array.isArray(rawStep.body) || rawStep.body.length < 1) {
        throw new Error(`${label} for body must contain at least 1 step.`)
      }
      const varName = validateIdentifier(rawStep.var, `${label} var`)
      if (FORBIDDEN_VARIABLE_NAMES.has(varName)) {
        throw new Error(`${label} var "${varName}" is reserved and cannot be used.`)
      }
      if (measureScope.activeMeasure !== undefined) {
        throw new Error(
          `${label} for cannot cross an open measure "${measureScope.activeMeasure.name}"; close it with endMeasure before the loop.`
        )
      }
      if (nestingDepth + 1 > MAX_SCENARIO_NESTING_DEPTH) {
        throw new Error(
          `${label} loop/macro nesting depth exceeds the maximum of ${MAX_SCENARIO_NESTING_DEPTH}.`
        )
      }
      const resolveBound = (field: 'from' | 'to'): number => {
        const substituted = substituteWithScope(rawStep[field], `${pointer}/${field}`, scopeVars)
        if (
          typeof substituted !== 'number' ||
          !Number.isInteger(substituted) ||
          substituted < -1_000_000 ||
          substituted > 1_000_000
        ) {
          throw new Error(
            `${pointer}/${field} must resolve to an integer between -1000000 and 1000000.`
          )
        }
        return substituted
      }
      const from = resolveBound('from')
      const to = resolveBound('to')
      const step =
        rawStep.step === undefined
          ? 1
          : substituteWithScope(rawStep.step, `${pointer}/step`, scopeVars)
      if (typeof step !== 'number' || !Number.isSafeInteger(step) || step === 0) {
        throw new Error(`${pointer}/step must be a nonzero safe integer.`)
      }
      if (step > 0 && from > to) {
        throw new Error(
          `${label} for loop is empty/infinite because step ${step} is positive but from ${from} is greater than to ${to}.`
        )
      }
      if (step < 0 && from < to) {
        throw new Error(
          `${label} for loop is empty/infinite because step ${step} is negative but from ${from} is less than to ${to}.`
        )
      }
      const iterations = Math.floor(Math.abs(to - from) / Math.abs(step)) + 1
      if (iterations < 1 || iterations > MAX_SCENARIO_REPEAT_ITERATIONS) {
        throw new Error(
          `${label} for loop has ${iterations} iterations; it must be between 1 and ${MAX_SCENARIO_REPEAT_ITERATIONS}.`
        )
      }
      for (let index = 0; index < iterations; index += 1) {
        const value = from + index * step
        const iterationVars: ScenarioVars = { ...scopeVars }
        setSafeKey(iterationVars as Record<string, unknown>, varName, value)
        const iterationScope: MeasureScope = {}
        compileStepList(
          emit,
          rawStep.body,
          `${pointer}/body`,
          iterationVars,
          callPointers,
          nestingDepth + 1,
          iterationScope,
          'for'
        )
        if (iterationScope.activeMeasure !== undefined) {
          throw new Error(
            `Gameplay scenario measure "${iterationScope.activeMeasure.name}" opened inside a for body must close within the same iteration; measure cannot cross a loop boundary.`
          )
        }
      }
      continue
    }
    if (op === 'until') {
      rejectUnknown(
        rawStep,
        [
          'op',
          'condition',
          'conditions',
          'mode',
          'atLeastOnce',
          'timeoutFrames',
          'maxIterations',
          'minFrames',
          'body'
        ],
        label
      )
      if (!Array.isArray(rawStep.body) || rawStep.body.length < 1) {
        throw new Error(`${label} until body must contain at least 1 step.`)
      }
      if (measureScope.activeMeasure !== undefined) {
        throw new Error(
          `${label} until cannot cross an open measure "${measureScope.activeMeasure.name}"; close it with endMeasure before the loop.`
        )
      }
      if (nestingDepth + 1 > MAX_SCENARIO_NESTING_DEPTH) {
        throw new Error(
          `${label} loop/macro nesting depth exceeds the maximum of ${MAX_SCENARIO_NESTING_DEPTH}.`
        )
      }
      const condition = substituteWithScope(rawStep.condition, `${pointer}/condition`, scopeVars)
      const conditions = substituteWithScope(rawStep.conditions, `${pointer}/conditions`, scopeVars)
      const mode = substituteWithScope(rawStep.mode, `${pointer}/mode`, scopeVars)
      const minFrames =
        rawStep.minFrames === undefined
          ? undefined
          : requireInteger(
              substituteWithScope(rawStep.minFrames, `${pointer}/minFrames`, scopeVars),
              `${pointer}/minFrames`,
              0,
              MAX_FRAMES
            )
      const rawUntilConditions = Array.isArray(conditions)
        ? conditions
        : condition !== undefined
          ? [condition]
          : []
      for (const entry of rawUntilConditions) {
        if (isRecord(entry) && (entry.type === 'raster' || entry.type === 'expression')) {
          throw new Error(
            `${label} until conditions only support host-evaluable memory, register, frame or memoryHash conditions; use waitUntil inside the body for ${entry.type}.`
          )
        }
      }
      const normalized = normalizeConditionSetFromRaw(condition, conditions, mode, minFrames, label)
      const conditionList =
        normalized.conditions ?? (normalized.condition ? [normalized.condition] : [])
      for (const entry of conditionList) {
        if (
          entry.type !== 'memory' &&
          entry.type !== 'register' &&
          entry.type !== 'frame' &&
          entry.type !== 'memoryHash'
        ) {
          throw new Error(
            `${label} until conditions only support host-evaluable memory, register, frame or memoryHash conditions; use waitUntil inside the body for ${entry.type}.`
          )
        }
      }
      const atLeastOnce = requireBoolean(
        rawStep.atLeastOnce === undefined
          ? false
          : substituteWithScope(rawStep.atLeastOnce, `${pointer}/atLeastOnce`, scopeVars),
        `${pointer}/atLeastOnce`
      )
      const timeoutFrames = requireInteger(
        rawStep.timeoutFrames === undefined
          ? DEFAULT_WAIT_FRAMES
          : substituteWithScope(rawStep.timeoutFrames, `${pointer}/timeoutFrames`, scopeVars),
        `${pointer}/timeoutFrames`,
        1,
        MAX_FRAMES
      )
      const maxIterations = requireInteger(
        rawStep.maxIterations === undefined
          ? 100
          : substituteWithScope(rawStep.maxIterations, `${pointer}/maxIterations`, scopeVars),
        `${pointer}/maxIterations`,
        1,
        MAX_SCENARIO_REPEAT_ITERATIONS
      )
      const containerIndex = context.nextPlanIndex
      if (containerIndex >= MAX_SCENARIO_COMPILED_STEPS) {
        throw new Error(
          `Gameplay scenario steps compile to more than ${MAX_SCENARIO_COMPILED_STEPS} leaf plan steps; reduce repeat, for, loop or macro expansion.`
        )
      }
      context.nextPlanIndex += 1
      const bodyOut: CompiledScenarioStep[] = []
      const bodyScope: MeasureScope = {}
      const bodyEmit: EmitContext = { context, out: bodyOut }
      compileStepList(
        bodyEmit,
        rawStep.body,
        `${pointer}/body`,
        scopeVars,
        callPointers,
        nestingDepth + 1,
        bodyScope,
        'until'
      )
      if (bodyScope.activeMeasure !== undefined) {
        throw new Error(
          `Gameplay scenario measure "${bodyScope.activeMeasure.name}" opened inside an until body must close within the same body; measure cannot cross an until boundary.`
        )
      }
      const untilStep: Record<string, unknown> = {
        op: 'until',
        ...(normalized.condition !== undefined ? { condition: normalized.condition } : {}),
        ...(normalized.conditions !== undefined
          ? { conditions: normalized.conditions, mode: normalized.mode }
          : {}),
        atLeastOnce,
        timeoutFrames,
        maxIterations,
        minFrames: normalized.minFrames,
        body: bodyOut
      }
      emit.out.push({
        op: 'until',
        sourcePointer: pointer,
        ...(callPointers !== undefined && callPointers.length > 0
          ? { callPointers: [...callPointers] }
          : {}),
        planIndex: containerIndex,
        step: untilStep,
        conditionMeta: normalized.conditionMeta,
        fatalOn: ['untilTimeout', 'untilMaxIterations', 'maxFrames']
      })
      continue
    }
    if (!(LEAF_STEP_OPS as readonly string[]).includes(op)) {
      throw new Error(
        `${label} has unsupported op "${op}"; use ${LEAF_STEP_OPS.join(', ')}, repeat, for, until, macro.`
      )
    }
    rejectUnknown(rawStep, allowedFieldsForLeaf(op, 2), label)
    const substituted = substituteWithScope(rawStep, pointer, scopeVars)
    if (!isRecord(substituted))
      throw new Error(`${label} must remain an object after substitution.`)
    const validated = validateLeafStep(substituted, 2, label, context, measureScope)
    if (op === 'measure' && measureScope.activeMeasure !== undefined) {
      measureScope.activeMeasure.sourcePointer = pointer
    }
    const compiledStep = emitCompiledStep(
      emit,
      op as ScenarioStepOp,
      pointer,
      callPointers,
      validated.step,
      {
        ...(validated.conditionMeta !== undefined
          ? { conditionMeta: validated.conditionMeta }
          : {}),
        ...(validated.resolvedBudget !== undefined
          ? { resolvedBudget: validated.resolvedBudget }
          : {})
      }
    )
    handleInputTimeline(emit, compiledStep, validated.step)
  }
  if (measureScope.activeMeasure !== undefined) {
    throw new Error(
      `Gameplay scenario measure "${measureScope.activeMeasure.name}" has no matching endMeasure within the same ${boundaryLabel} scope.`
    )
  }
}

function handleInputTimeline(
  emit: EmitContext,
  compiledStep: CompiledScenarioStep,
  step: Record<string, unknown>
): void {
  const context = emit.context
  if (step.op === 'waitFrames') {
    context.inputFrame += step.count as number
    return
  }
  if (step.op !== 'joystick' && step.op !== 'keyboard') return
  const sequence = context.nextInputSequence
  context.nextInputSequence += 1
  const event = replayEventForInputStep(step, context.inputFrame, sequence)
  context.inputEvents.push(event)
  context.inputEventSteps.set(sequence, compiledStep)
  if (step.op === 'joystick' && step.action === 'press') {
    context.inputFrame += step.frames as number
  } else if (step.op === 'keyboard' && step.action === 'tap') {
    context.inputFrame += (step.frames as number | undefined) ?? 1
  }
}

function normalizeReady(raw: unknown, context: CompileContext): ScenarioReadySpec {
  if (!isRecord(raw)) throw new Error('Gameplay scenario ready must be an object.')
  rejectUnknown(
    raw,
    ['frames', 'condition', 'conditions', 'mode', 'timeoutFrames', 'minFrames'],
    'Gameplay scenario ready'
  )
  const substituted = substituteWithScope(raw, '/ready', context.topVars)
  if (!isRecord(substituted)) throw new Error('Gameplay scenario ready must remain an object.')
  const frames =
    substituted.frames === undefined
      ? 0
      : requireInteger(substituted.frames, 'Gameplay scenario ready.frames', 0, 600)
  const timeoutFrames =
    substituted.timeoutFrames === undefined
      ? DEFAULT_WAIT_FRAMES
      : requireInteger(
          substituted.timeoutFrames,
          'Gameplay scenario ready.timeoutFrames',
          1,
          MAX_FRAMES
        )
  const hasCondition = substituted.condition !== undefined
  const hasConditions = substituted.conditions !== undefined
  if (hasCondition && hasConditions) {
    throw new Error('Gameplay scenario ready must provide exactly one of condition or conditions.')
  }
  if (!hasCondition && !hasConditions && frames === 0) {
    throw new Error(
      'Gameplay scenario ready requires at least one of frames > 0, condition or conditions.'
    )
  }
  if (substituted.mode !== undefined && !hasConditions) {
    throw new Error(
      'Gameplay scenario ready mode is only allowed with conditions, not with a single condition or frames.'
    )
  }
  if (!hasCondition && !hasConditions) {
    return {
      frames,
      timeoutFrames,
      minFrames:
        substituted.minFrames === undefined
          ? 0
          : requireInteger(
              substituted.minFrames,
              'Gameplay scenario ready.minFrames',
              0,
              MAX_FRAMES
            ),
      conditionMeta: []
    }
  }
  const normalized = normalizeWaitFields(substituted, 'Gameplay scenario ready', 2)
  return {
    frames,
    ...(normalized.condition !== undefined ? { condition: normalized.condition } : {}),
    ...(normalized.conditions !== undefined
      ? { conditions: normalized.conditions, mode: normalized.mode }
      : {}),
    timeoutFrames,
    minFrames: normalized.minFrames,
    conditionMeta: normalized.conditionMeta
  }
}

function parseJsonBytes(value: unknown): number {
  let text: string
  try {
    text = JSON.stringify(value)
  } catch (error) {
    throw new Error(
      `Gameplay scenario is not JSON-serialisable: ${sentence(errorMessage(error))}`,
      {
        cause: error
      }
    )
  }
  if (text === undefined) throw new Error('Gameplay scenario must be a JSON object.')
  return Buffer.byteLength(text, 'utf8')
}

export function compileGameplayScenario(input: ScenarioCompileInput): CompiledScenario {
  if (!isRecord(input)) throw new Error('Gameplay scenario compile input must be an object.')
  const scenario = input.scenario
  if (!isRecord(scenario)) throw new Error('Gameplay scenario must be a JSON object.')
  const rawVersion = scenario.schemaVersion
  if (rawVersion !== undefined && rawVersion !== 1 && rawVersion !== 2) {
    throw new Error('Gameplay scenario schemaVersion must be 1 or 2.')
  }
  if (input.schemaVersion !== undefined && input.schemaVersion !== 1 && input.schemaVersion !== 2) {
    throw new Error('Gameplay scenario compile schemaVersion must be 1 or 2.')
  }
  if (
    rawVersion !== undefined &&
    input.schemaVersion !== undefined &&
    rawVersion !== input.schemaVersion
  ) {
    throw new Error(
      `Gameplay scenario schemaVersion ${String(rawVersion)} does not match requested schemaVersion ${input.schemaVersion}.`
    )
  }
  if (rawVersion === undefined) {
    throw new Error('Gameplay scenario schemaVersion must be explicitly 1 or 2.')
  }
  const version = rawVersion as ScenarioSchemaVersion
  const flags = normalizeFlags(input.flags)
  rejectUnknown(
    scenario,
    version === 1
      ? ['schemaVersion', 'name', 'steps']
      : ['schemaVersion', 'name', 'steps', 'vars', 'macros', 'ready'],
    'Gameplay scenario'
  )
  if (!Array.isArray(scenario.steps)) {
    throw new Error('Gameplay scenario steps must be an array.')
  }
  const options: ScenarioCompileOptions = {
    ...(input.options ?? {}),
    ...(input.requestVars !== undefined ? { requestVars: input.requestVars } : {}),
    ...(input.activeBudgetConfig !== undefined
      ? { activeBudgetConfig: input.activeBudgetConfig }
      : {}),
    ...(input.existingDeclarationCounts !== undefined
      ? { existingDeclarationCounts: input.existingDeclarationCounts }
      : {})
  }

  let topVars: ScenarioVars = {}
  if (version === 2) {
    const declared =
      scenario.vars === undefined
        ? {}
        : normalizeScenarioVars(scenario.vars, 'Gameplay scenario vars')
    const overrides =
      options.requestVars === undefined
        ? {}
        : normalizeScenarioVars(options.requestVars, 'Gameplay test vars')
    for (const key of Object.keys(overrides)) {
      if (!hasOwn(declared, key)) {
        const names = Object.keys(declared).sort()
        throw new Error(
          `Gameplay test vars has unknown variable "${key}"; declared scenario vars: ${names.length > 0 ? names.join(', ') : '(none)'}.`
        )
      }
    }
    topVars = { ...declared, ...overrides }
  } else if (options.requestVars !== undefined) {
    const overrides = normalizeScenarioVars(options.requestVars, 'Gameplay test vars')
    for (const key of Object.keys(overrides)) {
      throw new Error(
        `Gameplay test vars has unknown variable "${key}"; declared scenario vars: (none).`
      )
    }
  }

  const macros =
    version === 2 && scenario.macros !== undefined
      ? normalizeMacros(scenario.macros)
      : new Map<string, NormalizedMacro>()
  validateMacroGraph(macros)

  let name = ''
  if (scenario.name !== undefined) {
    const nameValue =
      version === 2 ? substituteWithScope(scenario.name, '/name', topVars) : scenario.name
    name = requireSingleLine(nameValue, 'Gameplay scenario name', 1, 120)
  }

  const context: CompileContext = {
    version,
    topVars,
    macros,
    flags,
    warnings: [],
    activeBudgetConfig: normalizeBudgetConfig(options.activeBudgetConfig),
    nextPlanIndex: 0,
    inputFrame: 0,
    nextInputSequence: 0,
    inputEvents: [],
    inputEventSteps: new Map(),
    expandedInputEvents: 0
  }

  const stepsOut: CompiledScenarioStep[] = []
  const emit: EmitContext = { context, out: stepsOut }
  const rootScope: MeasureScope = {}
  compileStepList(emit, scenario.steps, '/steps', topVars, undefined, 0, rootScope, 'scenario')
  if (rootScope.activeMeasure !== undefined) {
    throw new Error(
      `Gameplay scenario measure "${rootScope.activeMeasure.name}" has no matching endMeasure.`
    )
  }

  let ready: ScenarioReadySpec | null = null
  if (version === 2 && scenario.ready !== undefined) {
    ready = normalizeReady(scenario.ready, context)
  }

  let expandedInput: ExpandedReplayEvent[] = []
  if (context.inputEvents.length > 0) {
    try {
      expandedInput = expandGameplayInputEvents(context.inputEvents, {
        maxFrames: flags.maxFrames,
        maxExpandedEvents: MAX_EXPANDED_REPLAY_EVENTS,
        schemaVersion: 2
      })
    } catch (error) {
      throw new Error(`Gameplay scenario input plan is invalid: ${sentence(errorMessage(error))}`, {
        cause: error
      })
    }
    context.expandedInputEvents = expandedInput.length
    const bySequence = new Map<number, ExpandedReplayEvent[]>()
    for (const event of expandedInput) {
      const list = bySequence.get(event.sequence)
      if (list === undefined) bySequence.set(event.sequence, [event])
      else list.push(event)
    }
    for (const [sequence, step] of context.inputEventSteps) {
      step.inputPlan = bySequence.get(sequence) ?? []
    }
  }

  if (parseJsonBytes(scenario) > MAX_SCENARIO_JSON_BYTES) {
    throw new Error('Gameplay scenario exceeds the 1 MiB limit.')
  }
  if (expandedInput.length > MAX_SCENARIO_COMPILED_STEPS) {
    throw new Error(
      `Gameplay scenario input expands to ${expandedInput.length} events, exceeding the ${MAX_SCENARIO_COMPILED_STEPS} scenario compiled leaf plan step limit.`
    )
  }
  const authoredStepNodes = countAuthoredSteps(scenario.steps, 'Gameplay scenario')
  const existingSteps = options.existingDeclarationCounts?.steps ?? 0
  const existingMacros = options.existingDeclarationCounts?.macros ?? 0
  if (authoredStepNodes + existingSteps > MAX_SCENARIO_DECLARED_STEPS) {
    throw new Error(
      `Gameplay scenario steps declare ${authoredStepNodes + existingSteps} nodes; at most ${MAX_SCENARIO_DECLARED_STEPS} steps are allowed.`
    )
  }
  if (macros.size + existingMacros > MAX_SCENARIO_MACROS) {
    throw new Error(
      `Gameplay scenario macros declare ${macros.size + existingMacros}; at most ${MAX_SCENARIO_MACROS} macros are allowed.`
    )
  }
  for (const [macroName, macro] of macros) {
    if (macro.params.length > MAX_SCENARIO_MACRO_PARAMS) {
      throw new Error(
        `Gameplay scenario macro "${macroName}" params contain ${macro.params.length}; at most ${MAX_SCENARIO_MACRO_PARAMS} identifiers are allowed.`
      )
    }
    if (
      macro.steps.length > MAX_SCENARIO_MACRO_STEPS ||
      macro.bodyNodeCount > MAX_SCENARIO_MACRO_STEPS
    ) {
      const count = Math.max(macro.steps.length, macro.bodyNodeCount)
      throw new Error(
        `Gameplay scenario macro "${macroName}" body has ${count} step nodes; at most ${MAX_SCENARIO_MACRO_STEPS} are allowed.`
      )
    }
  }

  const allCompiledSteps: CompiledScenarioStep[] = []
  const collectCompiledSteps = (steps: readonly CompiledScenarioStep[]): void => {
    for (const step of steps) {
      allCompiledSteps.push(step)
      if (step.op === 'until') {
        const body = (step.step as { body?: CompiledScenarioStep[] }).body
        if (body !== undefined) collectCompiledSteps(body)
      }
    }
  }
  collectCompiledSteps(stepsOut)
  const dumpPolicy = collectScenarioMemoryRanges(allCompiledSteps.map((step) => step.step))
  context.warnings.push(...dumpPolicy.warnings)
  const seenWarnings = new Set<string>()
  const warnings: string[] = []
  for (const warning of context.warnings) {
    if (seenWarnings.has(warning)) continue
    seenWarnings.add(warning)
    warnings.push(warning)
  }

  const macrosOut: Record<string, unknown> = {}
  for (const [macroName, macro] of macros) {
    setSafeKey(macrosOut, macroName, {
      ...(macro.params.length > 0 ? { params: [...macro.params] } : {}),
      steps: macro.steps
    })
  }

  return {
    schemaVersion: version,
    name,
    vars: topVars,
    ready,
    steps: stepsOut,
    compiledSteps: context.nextPlanIndex,
    authoredStepNodes,
    macros: macrosOut,
    warnings,
    raw: scenario,
    flags,
    ...(expandedInput.length > 0 ? { inputPlan: expandedInput } : {})
  }
}

export function assertScenarioRuntimeStepLimit(executedSteps: number): void {
  if (typeof executedSteps !== 'number' || !Number.isInteger(executedSteps) || executedSteps < 0) {
    throw new Error('Scenario executed step count must be a non-negative integer.')
  }
  if (executedSteps > MAX_SCENARIO_RUNTIME_STEPS) {
    throw new Error(
      `Gameplay scenario executed ${executedSteps} leaf steps, exceeding the ${MAX_SCENARIO_RUNTIME_STEPS}-step runtime limit.`
    )
  }
}

export function isFatalScenarioFailure(kind: string): boolean {
  return FATAL_FAILURE_SET.has(kind)
}

export function shouldContinueAfterScenarioFailure(kind: string, stopOnFailure: boolean): boolean {
  if (stopOnFailure) return false
  return !isFatalScenarioFailure(kind)
}

// Keep auxiliary constants referenced so compiler checks can use them consistently.
void MAX_EXPANDED_REPLAY_EVENTS
