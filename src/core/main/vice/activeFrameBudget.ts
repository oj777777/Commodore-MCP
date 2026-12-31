// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import {
  ACTIVE_BUDGET_NAME_PATTERN,
  ACTIVE_SUBSYSTEM_NAME_PATTERN,
  MAX_ACTIVE_BUDGETS,
  MAX_ACTIVE_NAME_LENGTH,
  parseActiveBudgetList,
  parseActiveSubsystemList,
  type ActiveBudgetSpec,
  type ActiveSubsystemSpec,
  type FrameBudgetMarker
} from '../../shared/types'
import {
  MAX_FRAME_BUDGET_FRAMES,
  MAX_FRAME_BUDGET_RESERVED,
  MAX_FRAME_BUDGET_WARMUP,
  MIN_FRAME_BUDGET_FRAMES,
  MIN_FRAME_BUDGET_WARMUP
} from './frameBudget'

export {
  ACTIVE_BUDGET_NAME_PATTERN,
  ACTIVE_SUBSYSTEM_NAME_PATTERN,
  MAX_ACTIVE_BUDGET_CYCLES,
  MAX_ACTIVE_BUDGETS,
  MAX_ACTIVE_CHECKPOINT_SPECS,
  MAX_ACTIVE_NAME_LENGTH,
  MAX_ACTIVE_SUBSYSTEMS,
  MIN_ACTIVE_BUDGET_CYCLES,
  MIN_ACTIVE_BUDGETS,
  MIN_ACTIVE_SUBSYSTEMS
} from '../../shared/types'
export type {
  ActiveBudgetSpec,
  ActiveFrameBudgetConfig,
  ActiveSubsystemSpec
} from '../../shared/types'

export const MAX_ACTIVE_MARKER_EVENTS = 250_000
export const MAX_ACTIVE_CONDITION_EXPRESSION_BYTES = 255
export const MIN_ACTIVE_TIMEOUT_MS = 1_000
export const MAX_ACTIVE_TIMEOUT_MS = 300_000
export const MAX_ACTIVE_WORST_FRAMES = 10
export const MAX_ACTIVE_RESERVED_CYCLES = MAX_FRAME_BUDGET_RESERVED

export type ActiveBudgetPolicy = 'strict' | 'tolerant'

export interface ResolvedActiveConfig {
  mode: 'active'
  subsystems: ActiveSubsystemSpec[]
  budgets: ActiveBudgetSpec[]
  includeVicDmaEstimate: boolean
}

export interface FrameBudgetMarkerResolution {
  source: 'request' | 'project-config'
  marker: FrameBudgetMarker
  address: number
  endAddress: number
  kind: 'pc' | 'memoryWrite'
}

export interface ActiveBudgetAnomaly {
  kind:
    | 'unmatched-end'
    | 'unclosed-interval'
    | 'crossed-interval'
    | 'self-nested-interval'
    | 'zero-length-interval'
    | 'non-monotonic-cycles'
    | 'out-of-window-interval'
  frame: number
  subsystem: string
  marker: 'start' | 'end'
  message: string
}

export interface ActiveBudgetStats {
  avg: number
  min: number
  max: number
  peak: number
}

export type Stats = ActiveBudgetStats

export interface FrameBudgetFrameRow {
  frame: number
  workCycles: number
  budgetCycles: number
  overrunCycles: number
  overrunPercent: number
}

export interface ActiveBudgetBudgetResult {
  metric: 'inclusive' | 'exclusive'
  budgetCycles: number
  pass: boolean
  overrunFrames: number
  overrunPercent: number
  overrunCyclePercent: number
  peakOverrunCycles: number
  worstFrames: FrameBudgetFrameRow[]
}

export interface ActiveBudgetInterval {
  subsystem: string
  start: { frame: number; line: number; cycle: number; cycles: number }
  end: { frame: number; line: number; cycle: number; cycles: number }
  duration: number
}

export interface ActiveVicDmaEstimate {
  available: boolean
  reason?: string
  kind: 'estimate'
  model: 'vic-ii-register-static-frame'
  basis: 'per-frame VIC register sample + standard VIC-II DMA timing model'
  sampledFrames: number
  badlineCycles: ActiveBudgetStats
  spriteDmaCycles: ActiveBudgetStats
  totalCycles: ActiveBudgetStats
  activeOverlapCycles: ActiveBudgetStats
  idleOverlapCycles: ActiveBudgetStats
  activeExcludingStallsEstimate: ActiveBudgetStats
  assumptions: string[]
}

export const ACTIVE_BUDGET_MEASUREMENT = {
  kind: 'active-work',
  timebase: 'vic-raster-geometry',
  granularity: 'instruction-boundary',
  includesVicDmaStalls: true,
  activeDefinition: 'union-of-matched-interval-durations',
  idleDefinition: 'outside-active-intervals'
} as const

export function round6(value: number): number {
  return Math.round((value + Number.EPSILON) * 1_000_000) / 1_000_000
}

export function assertActiveConditionExpression(expression: string): void {
  if (typeof expression !== 'string' || expression.length === 0) {
    throw new Error('Active frame budget condition expression must be a non-empty string.')
  }
  const bytes = Buffer.byteLength(expression, 'utf8')
  if (bytes > MAX_ACTIVE_CONDITION_EXPRESSION_BYTES) {
    throw new Error(
      `Active frame budget combined condition expression is ${bytes} UTF-8 bytes, exceeding the ${MAX_ACTIVE_CONDITION_EXPRESSION_BYTES}-byte limit; split markers or conditions into sequential waits.`
    )
  }
}

function activePeriodRejection(field: string): never {
  throw new Error(
    `Frame budget active-only field "${field}" is not supported in period mode; remove ${field} or use mode "active".`
  )
}

function validateMode(
  value: 'period' | 'active' | undefined,
  field: 'requestMode' | 'configMode'
): 'period' | 'active' | undefined {
  if (value === undefined) return undefined
  if (value !== 'period' && value !== 'active') {
    throw new Error(`Frame budget ${field} must be "period" or "active".`)
  }
  return value
}

function validateBooleanOption(value: boolean | undefined, fieldPath: string): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') {
    throw new Error(`Frame budget ${fieldPath} must be a boolean.`)
  }
  return value
}

export function resolveActiveFrameBudgetConfig(input: {
  requestMode?: 'period' | 'active'
  configMode?: 'period' | 'active'
  requestSubsystems?: ActiveSubsystemSpec[]
  configSubsystems?: ActiveSubsystemSpec[]
  requestBudgets?: ActiveBudgetSpec[]
  configBudgets?: ActiveBudgetSpec[]
  requestBudgetCycles?: number
  configIncludeVicDmaEstimate?: boolean
  requestIncludeVicDmaEstimate?: boolean
  requestMarker?: FrameBudgetMarker
  configMarker?: FrameBudgetMarker
  requestReservedCycles?: number
  requestBudgetModel?: string
  requestTimeoutMs?: number
}): { mode: 'period' | 'active'; active: ResolvedActiveConfig | null; warnings: string[] } {
  const requestMode = validateMode(input.requestMode, 'requestMode')
  const configMode = validateMode(input.configMode, 'configMode')
  const mode = requestMode ?? configMode ?? 'period'

  if (mode === 'period') {
    if (input.requestSubsystems !== undefined) activePeriodRejection('subsystems')
    if (input.requestBudgets !== undefined) activePeriodRejection('budgets')
    if (input.requestIncludeVicDmaEstimate !== undefined) {
      activePeriodRejection('includeVicDmaEstimate')
    }
    if (input.requestTimeoutMs !== undefined) activePeriodRejection('timeoutMs')
    return { mode: 'period', active: null, warnings: [] }
  }

  if (input.requestMarker !== undefined) {
    throw new Error(
      'Frame budget active mode does not accept an inline marker; remove marker and declare start and end markers in subsystems instead.'
    )
  }
  if (input.requestReservedCycles !== undefined) {
    if (
      typeof input.requestReservedCycles !== 'number' ||
      !Number.isInteger(input.requestReservedCycles) ||
      input.requestReservedCycles < 0 ||
      input.requestReservedCycles > MAX_ACTIVE_RESERVED_CYCLES
    ) {
      throw new Error(
        `Frame budget reservedCycles must be an integer between 0 and ${MAX_ACTIVE_RESERVED_CYCLES}.`
      )
    }
    if (input.requestReservedCycles !== 0) {
      throw new Error(
        'Frame budget active mode does not support nonzero reservedCycles; set reservedCycles to 0 or remove it.'
      )
    }
  }
  if (input.requestBudgetModel !== undefined) {
    if (input.requestBudgetModel !== 'geometry' && input.requestBudgetModel !== 'explicit') {
      throw new Error('Frame budget budgetModel must be "geometry" or "explicit".')
    }
    if (input.requestBudgetModel === 'geometry') {
      throw new Error(
        'Frame budget active mode does not support budgetModel "geometry"; remove budgetModel or use explicit active budgets.'
      )
    }
  }
  if (input.requestTimeoutMs !== undefined) {
    if (
      typeof input.requestTimeoutMs !== 'number' ||
      !Number.isInteger(input.requestTimeoutMs) ||
      input.requestTimeoutMs < MIN_ACTIVE_TIMEOUT_MS ||
      input.requestTimeoutMs > MAX_ACTIVE_TIMEOUT_MS
    ) {
      throw new Error(
        `Active frame budget timeoutMs must be an integer between ${MIN_ACTIVE_TIMEOUT_MS} and ${MAX_ACTIVE_TIMEOUT_MS}.`
      )
    }
  }

  const warnings: string[] = []
  if (input.configMarker !== undefined) {
    warnings.push(
      'Frame budget active mode ignores testing.frameBudget.marker; configure start and end markers in testing.frameBudget.active.subsystems instead.'
    )
  }

  let subsystems: ActiveSubsystemSpec[]
  if (input.requestSubsystems !== undefined) {
    subsystems = parseActiveSubsystemList(input.requestSubsystems, 'subsystems')
  } else if (input.configSubsystems !== undefined) {
    subsystems = parseActiveSubsystemList(
      input.configSubsystems,
      'testing.frameBudget.active.subsystems'
    )
  } else {
    throw new Error(
      'Frame budget active mode requires 1 to 16 subsystems; provide inline subsystems or configure testing.frameBudget.active.subsystems in commodore-studio.json.'
    )
  }

  let budgets: ActiveBudgetSpec[]
  if (input.requestBudgets !== undefined) {
    budgets = parseActiveBudgetList(input.requestBudgets, 'budgets')
  } else if (input.configBudgets !== undefined) {
    budgets = parseActiveBudgetList(input.configBudgets, 'testing.frameBudget.active.budgets')
  } else {
    budgets = []
  }

  if (input.requestBudgetCycles !== undefined) {
    if (
      typeof input.requestBudgetCycles !== 'number' ||
      !Number.isInteger(input.requestBudgetCycles) ||
      input.requestBudgetCycles < 1 ||
      input.requestBudgetCycles > 1_000_000
    ) {
      throw new Error(
        'Frame budget budgetCycles shorthand must be an integer between 1 and 1000000.'
      )
    }
    if (budgets.some((entry) => entry.name === 'budget')) {
      throw new Error(
        'Frame budget budgetCycles shorthand adds a budget named "budget" that collides with the existing "budget" budget; rename that budget or omit budgetCycles.'
      )
    }
    if (budgets.length >= MAX_ACTIVE_BUDGETS) {
      throw new Error(
        `Frame budget budgetCycles shorthand adds a ninth budget and exceeds the ${MAX_ACTIVE_BUDGETS}-budget limit; reduce budgets or omit budgetCycles so the total stays within ${MAX_ACTIVE_BUDGETS} budgets.`
      )
    }
    budgets = [...budgets, { name: 'budget', cycles: input.requestBudgetCycles }]
  }

  const requestInclude = validateBooleanOption(
    input.requestIncludeVicDmaEstimate,
    'includeVicDmaEstimate'
  )
  const configInclude = validateBooleanOption(
    input.configIncludeVicDmaEstimate,
    'testing.frameBudget.active.includeVicDmaEstimate'
  )
  const includeVicDmaEstimate = requestInclude ?? configInclude ?? false

  return {
    mode: 'active',
    active: {
      mode: 'active',
      subsystems,
      budgets,
      includeVicDmaEstimate
    },
    warnings
  }
}

type ActiveTimestamp = { frame: number; line: number; cycle: number; cycles: number }
type ActiveEvent = {
  subsystem: string
  role: 'start' | 'end'
  timestamp: ActiveTimestamp
}
type IndexedEvent = ActiveEvent & { subsystemIndex: number; index: number }

type StackEntry = {
  subsystem: string
  start: ActiveTimestamp
  directChildDuration: number
}

type FrameAccounting = {
  frame: number
  activeCycles: number
  idleCycles: number
  subsystems: Record<string, { inclusiveCycles: number; exclusiveCycles: number }>
}

type BudgetSummary = {
  budgetCycles: number
  pass: boolean
  overrunFrames: number
  overrunPercent: number
  overrunCyclePercent: number
  peakOverrunCycles: number
  worstFrames: FrameBudgetFrameRow[]
}

function zeroStats(): ActiveBudgetStats {
  return { avg: 0, min: 0, max: 0, peak: 0 }
}

function statsFor(values: readonly number[]): ActiveBudgetStats {
  if (values.length === 0) return zeroStats()
  let total = 0
  let min = values[0] as number
  let max = values[0] as number
  for (const value of values) {
    total += value
    if (value < min) min = value
    if (value > max) max = value
  }
  return {
    avg: round6(total / values.length),
    min,
    max,
    peak: max
  }
}

function makeFrameRow(
  frame: number,
  workCycles: number,
  budgetCycles: number
): FrameBudgetFrameRow {
  const overrunCycles = Math.max(0, workCycles - budgetCycles)
  return {
    frame,
    workCycles,
    budgetCycles,
    overrunCycles,
    overrunPercent: overrunCycles > 0 ? round6((overrunCycles / budgetCycles) * 100) : 0
  }
}

function summarizeBudget(
  frames: readonly FrameAccounting[],
  workValues: readonly number[],
  budgetCycles: number
): BudgetSummary {
  const framesMeasured = frames.length
  const rows = workValues.map((work, index) =>
    makeFrameRow((frames[index] as FrameAccounting).frame, work, budgetCycles)
  )
  const overrunFrames = rows.filter((row) => row.overrunCycles > 0).length
  const totalWork = workValues.reduce((sum, value) => sum + value, 0)
  const totalOverrun = rows.reduce((sum, row) => sum + row.overrunCycles, 0)
  const peakOverrunCycles = rows.reduce((peak, row) => Math.max(peak, row.overrunCycles), 0)
  const worstFrames = rows
    .filter((row) => row.overrunCycles > 0)
    .sort(
      (left, right) =>
        right.overrunCycles - left.overrunCycles ||
        right.workCycles - left.workCycles ||
        left.frame - right.frame
    )
    .slice(0, MAX_ACTIVE_WORST_FRAMES)
  return {
    budgetCycles,
    pass: framesMeasured > 0 && overrunFrames === 0,
    overrunFrames,
    overrunPercent: framesMeasured > 0 ? round6((overrunFrames / framesMeasured) * 100) : 0,
    overrunCyclePercent: totalWork > 0 ? round6((totalOverrun / totalWork) * 100) : 0,
    peakOverrunCycles,
    worstFrames
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function strictAnomalyError(anomaly: ActiveBudgetAnomaly): Error {
  const detail = anomaly.message.replace(/\.$/, '')
  return new Error(
    `Active frame budget marker policy "strict" failed on a ${anomaly.kind} anomaly at frame ${anomaly.frame} for subsystem "${anomaly.subsystem}" on the ${anomaly.marker} marker: ${detail}.`
  )
}

export function analyzeActiveFrameBudget(input: {
  windowCount: number
  framesRequested: number
  warmupFrames: number
  frameCycles: number
  boundaryLine: number
  events: Array<{
    subsystem: string
    role: 'start' | 'end'
    timestamp: { frame: number; line: number; cycle: number; cycles: number }
  }>
  subsystems: readonly string[]
  subsystemBudgets: Readonly<
    Record<string, { metric: 'inclusive' | 'exclusive'; budgetCycles: number }>
  >
  budgets: Readonly<Record<string, number>>
  markerPolicy: ActiveBudgetPolicy
  frameMarkers?: Readonly<
    Record<number, { start?: FrameBudgetMarkerResolution; end?: FrameBudgetMarkerResolution }>
  >
}): {
  intervals: ActiveBudgetInterval[]
  anomalies: ActiveBudgetAnomaly[]
  excludedFrames: number[]
  perFrame: Array<{
    frame: number
    activeCycles: number
    idleCycles: number
    subsystems: Record<string, { inclusiveCycles: number; exclusiveCycles: number }>
  }>
  activeCycles: ActiveBudgetStats
  idleCycles: ActiveBudgetStats
  subsystems: Array<{
    name: string
    intervalsMeasured: number
    inclusiveCycles: ActiveBudgetStats
    exclusiveCycles: ActiveBudgetStats
    budget: ActiveBudgetBudgetResult | null
  }>
  budgets: Array<{
    name: string
    budgetCycles: number
    pass: boolean
    overrunFrames: number
    overrunPercent: number
    overrunCyclePercent: number
    peakOverrunCycles: number
    worstFrames: FrameBudgetFrameRow[]
  }>
  pass: boolean | null
  framesMeasured: number
  markersFound: number
  measurement: typeof ACTIVE_BUDGET_MEASUREMENT
  warnings: string[]
} {
  const {
    windowCount,
    framesRequested,
    warmupFrames,
    frameCycles,
    boundaryLine,
    events,
    subsystems,
    subsystemBudgets,
    budgets,
    markerPolicy
  } = input

  if (
    !Number.isInteger(framesRequested) ||
    framesRequested < MIN_FRAME_BUDGET_FRAMES ||
    framesRequested > MAX_FRAME_BUDGET_FRAMES
  ) {
    throw new Error(
      `Active frame budget framesRequested must be an integer between ${MIN_FRAME_BUDGET_FRAMES} and ${MAX_FRAME_BUDGET_FRAMES}.`
    )
  }
  if (
    !Number.isInteger(warmupFrames) ||
    warmupFrames < MIN_FRAME_BUDGET_WARMUP ||
    warmupFrames > MAX_FRAME_BUDGET_WARMUP
  ) {
    throw new Error(
      `Active frame budget warmupFrames must be an integer between ${MIN_FRAME_BUDGET_WARMUP} and ${MAX_FRAME_BUDGET_WARMUP}.`
    )
  }
  const totalWindows = warmupFrames + 1 + framesRequested
  if (!Number.isInteger(windowCount) || windowCount !== totalWindows) {
    throw new Error(
      `Active frame budget windowCount must equal warmupFrames + 1 + framesRequested (${totalWindows}).`
    )
  }
  if (!Number.isInteger(frameCycles) || frameCycles <= 0) {
    throw new Error('Active frame budget frameCycles must be a positive integer.')
  }
  if (!Number.isInteger(boundaryLine) || boundaryLine < 0) {
    throw new Error('Active frame budget boundaryLine must be a non-negative integer.')
  }
  if (markerPolicy !== 'strict' && markerPolicy !== 'tolerant') {
    throw new Error('Active frame budget markerPolicy must be "strict" or "tolerant".')
  }
  if (!Array.isArray(subsystems) || subsystems.length < 1 || subsystems.length > 16) {
    throw new Error('Active frame budget subsystems must contain 1 to 16 subsystem names.')
  }
  const subsystemIndex = new Map<string, number>()
  for (const [index, name] of subsystems.entries()) {
    if (
      typeof name !== 'string' ||
      name.length < 1 ||
      name.length > MAX_ACTIVE_NAME_LENGTH ||
      !ACTIVE_SUBSYSTEM_NAME_PATTERN.test(name)
    ) {
      throw new Error(
        `Active frame budget subsystem names must be 1 to ${MAX_ACTIVE_NAME_LENGTH} characters matching ^[A-Za-z0-9][A-Za-z0-9._-]*$ without control characters.`
      )
    }
    if (subsystemIndex.has(name)) {
      throw new Error(
        `Active frame budget subsystem name "${name}" is duplicated; names must be unique.`
      )
    }
    subsystemIndex.set(name, index)
  }
  if (!isRecord(subsystemBudgets)) {
    throw new Error(
      'Active frame budget subsystemBudgets must be an object keyed by subsystem name.'
    )
  }
  for (const [name, budget] of Object.entries(subsystemBudgets)) {
    if (!subsystemIndex.has(name)) {
      throw new Error(
        `Active frame budget subsystemBudgets names unknown subsystem "${name}"; use a declared subsystem name.`
      )
    }
    if (
      !isRecord(budget) ||
      (budget.metric !== 'inclusive' && budget.metric !== 'exclusive') ||
      typeof budget.budgetCycles !== 'number' ||
      !Number.isInteger(budget.budgetCycles) ||
      budget.budgetCycles < 1 ||
      budget.budgetCycles > 1_000_000
    ) {
      throw new Error(
        `Active frame budget subsystem budget for "${name}" must use metric "inclusive" or "exclusive" and a budgetCycles integer between 1 and 1000000.`
      )
    }
  }
  if (!isRecord(budgets)) {
    throw new Error('Active frame budget budgets must be an object keyed by budget name.')
  }
  const budgetEntries = Object.entries(budgets)
  if (budgetEntries.length > MAX_ACTIVE_BUDGETS) {
    throw new Error(
      `Active frame budget budgets may declare at most ${MAX_ACTIVE_BUDGETS} budgets, found ${budgetEntries.length}.`
    )
  }
  for (const [name, cycles] of budgetEntries) {
    if (
      typeof name !== 'string' ||
      name.length < 1 ||
      name.length > MAX_ACTIVE_NAME_LENGTH ||
      !ACTIVE_BUDGET_NAME_PATTERN.test(name)
    ) {
      throw new Error(
        `Active frame budget budget name "${name}" must be 1 to ${MAX_ACTIVE_NAME_LENGTH} characters matching ^[A-Za-z0-9][A-Za-z0-9._-]*$ without control characters.`
      )
    }
    if (
      typeof cycles !== 'number' ||
      !Number.isInteger(cycles) ||
      cycles < 1 ||
      cycles > 1_000_000
    ) {
      throw new Error(
        `Active frame budget "${name}" must use a budgetCycles integer between 1 and 1000000.`
      )
    }
  }
  if (!Array.isArray(events)) {
    throw new Error('Active frame budget marker events must be an array.')
  }
  if (events.length > MAX_ACTIVE_MARKER_EVENTS) {
    throw new Error(
      `Active frame budget observed ${events.length} marker events, exceeding the ${MAX_ACTIVE_MARKER_EVENTS}-event limit; reduce frames or marker count.`
    )
  }

  const measuredStart = warmupFrames + 1
  const measuredEnd = warmupFrames + framesRequested
  const perFrameEvents = new Map<number, IndexedEvent[]>()
  const outOfWindowEvents: IndexedEvent[] = []
  for (const [index, raw] of events.entries()) {
    if (!isRecord(raw)) {
      throw new Error('Active frame budget marker events must be objects.')
    }
    const name = raw.subsystem
    if (typeof name !== 'string' || !subsystemIndex.has(name)) {
      throw new Error(
        `Active frame budget marker event names unknown subsystem "${String(name)}"; use a declared subsystem name.`
      )
    }
    const role = raw.role
    if (role !== 'start' && role !== 'end') {
      throw new Error('Active frame budget marker event role must be "start" or "end".')
    }
    const timestamp = raw.timestamp
    if (
      !isRecord(timestamp) ||
      typeof timestamp.frame !== 'number' ||
      !Number.isInteger(timestamp.frame) ||
      timestamp.frame < 0 ||
      typeof timestamp.line !== 'number' ||
      !Number.isInteger(timestamp.line) ||
      timestamp.line < 0 ||
      timestamp.line > 0xffff ||
      typeof timestamp.cycle !== 'number' ||
      !Number.isInteger(timestamp.cycle) ||
      timestamp.cycle < 0 ||
      timestamp.cycle > 0xffff ||
      typeof timestamp.cycles !== 'number' ||
      !Number.isSafeInteger(timestamp.cycles) ||
      timestamp.cycles < 0
    ) {
      throw new Error(
        'Active frame budget marker timestamps must use non-negative integer frame, line, cycle and cycles values.'
      )
    }
    const indexed: IndexedEvent = {
      subsystem: name,
      role,
      timestamp: {
        frame: timestamp.frame,
        line: timestamp.line,
        cycle: timestamp.cycle,
        cycles: timestamp.cycles
      },
      subsystemIndex: subsystemIndex.get(name) as number,
      index
    }
    if (timestamp.frame <= warmupFrames) continue
    if (timestamp.frame >= windowCount) {
      outOfWindowEvents.push(indexed)
      continue
    }
    if (timestamp.frame < 0) continue
    const bucket = perFrameEvents.get(timestamp.frame)
    if (bucket === undefined) perFrameEvents.set(timestamp.frame, [indexed])
    else bucket.push(indexed)
  }

  const compareEvents = (left: IndexedEvent, right: IndexedEvent): number =>
    left.timestamp.cycles - right.timestamp.cycles ||
    left.timestamp.line - right.timestamp.line ||
    left.timestamp.cycle - right.timestamp.cycle ||
    (left.role === right.role ? 0 : left.role === 'end' ? -1 : 1) ||
    left.subsystemIndex - right.subsystemIndex ||
    left.index - right.index

  const anomalies: ActiveBudgetAnomaly[] = []
  const affectedFrames = new Set<number>()
  const addAnomaly = (
    kind: ActiveBudgetAnomaly['kind'],
    frame: number,
    subsystem: string,
    marker: 'start' | 'end',
    message: string
  ): void => {
    const anomaly: ActiveBudgetAnomaly = { kind, frame, subsystem, marker, message }
    if (markerPolicy === 'strict') throw strictAnomalyError(anomaly)
    anomalies.push(anomaly)
    affectedFrames.add(frame)
  }

  const allIntervals: ActiveBudgetInterval[] = []
  const validFrames: FrameAccounting[] = []
  for (let frame = measuredStart; frame <= measuredEnd; frame += 1) {
    const list = perFrameEvents.get(frame) ?? []
    list.sort(compareEvents)
    const stack: StackEntry[] = []
    const skipped = new Set<number>()
    const inclusiveBySubsystem = new Map<string, number>()
    const exclusiveBySubsystem = new Map<string, number>()
    const frameIntervals: ActiveBudgetInterval[] = []
    let valid = true

    for (let index = 0; index < list.length; index += 1) {
      if (skipped.has(index)) continue
      const current = list[index] as IndexedEvent
      if (current.role === 'start') {
        if (stack.some((entry) => entry.subsystem === current.subsystem)) {
          addAnomaly(
            'self-nested-interval',
            frame,
            current.subsystem,
            'start',
            `Subsystem "${current.subsystem}" start marker at frame ${frame} is already open; nested intervals for the same subsystem are not allowed.`
          )
          valid = false
          continue
        }
        stack.push({
          subsystem: current.subsystem,
          start: current.timestamp,
          directChildDuration: 0
        })
        continue
      }

      const top = stack[stack.length - 1]
      if (top !== undefined && top.subsystem === current.subsystem) {
        const duration = current.timestamp.cycles - top.start.cycles
        if (duration === 0) {
          addAnomaly(
            'zero-length-interval',
            frame,
            current.subsystem,
            'end',
            `Subsystem "${current.subsystem}" end marker at frame ${frame} has the same cycle timestamp as its start marker, producing a zero-length interval.`
          )
          valid = false
          stack.pop()
          continue
        }
        if (duration < 0) {
          addAnomaly(
            'non-monotonic-cycles',
            frame,
            current.subsystem,
            'end',
            `Subsystem "${current.subsystem}" end marker at frame ${frame} has cycles ${current.timestamp.cycles} earlier than its start marker at ${top.start.cycles}, producing a non-monotonic interval.`
          )
          valid = false
          stack.pop()
          continue
        }
        stack.pop()
        if (stack.length > 0) {
          ;(stack[stack.length - 1] as StackEntry).directChildDuration += duration
        }
        const exclusive = duration - top.directChildDuration
        frameIntervals.push({
          subsystem: current.subsystem,
          start: top.start,
          end: current.timestamp,
          duration
        })
        inclusiveBySubsystem.set(
          current.subsystem,
          (inclusiveBySubsystem.get(current.subsystem) ?? 0) + duration
        )
        exclusiveBySubsystem.set(
          current.subsystem,
          (exclusiveBySubsystem.get(current.subsystem) ?? 0) + exclusive
        )
        continue
      }

      const openMatchIndex = stack.findIndex((entry) => entry.subsystem === current.subsystem)
      if (openMatchIndex !== -1) {
        const openTop = stack[stack.length - 1] as StackEntry
        addAnomaly(
          'crossed-interval',
          frame,
          current.subsystem,
          'end',
          `Subsystem "${current.subsystem}" end marker at frame ${frame} crossed the open interval for subsystem "${openTop.subsystem}".`
        )
        valid = false
        continue
      }

      let upcomingStart: number | undefined
      for (let next = index + 1; next < list.length; next += 1) {
        if (skipped.has(next)) continue
        const candidate = list[next] as IndexedEvent
        if (candidate.role === 'start' && candidate.subsystem === current.subsystem) {
          upcomingStart = next
          break
        }
      }
      if (upcomingStart !== undefined) {
        const startEvent = list[upcomingStart] as IndexedEvent
        if (startEvent.timestamp.cycles === current.timestamp.cycles) {
          addAnomaly(
            'zero-length-interval',
            frame,
            current.subsystem,
            'end',
            `Subsystem "${current.subsystem}" end marker at frame ${frame} has the same cycle timestamp as its start marker, producing a zero-length interval.`
          )
          valid = false
          skipped.add(upcomingStart)
          continue
        }
        if (startEvent.timestamp.cycles > current.timestamp.cycles) {
          addAnomaly(
            'non-monotonic-cycles',
            frame,
            current.subsystem,
            'end',
            `Subsystem "${current.subsystem}" end marker at frame ${frame} has cycles ${current.timestamp.cycles} earlier than its start marker at ${startEvent.timestamp.cycles}, producing a non-monotonic interval.`
          )
          valid = false
          skipped.add(upcomingStart)
          continue
        }
      }
      addAnomaly(
        'unmatched-end',
        frame,
        current.subsystem,
        'end',
        `Subsystem "${current.subsystem}" end marker fired at frame ${frame} with no matching open start marker.`
      )
      valid = false
    }

    for (const entry of stack) {
      addAnomaly(
        'unclosed-interval',
        frame,
        entry.subsystem,
        'start',
        `Subsystem "${entry.subsystem}" start marker opened at frame ${frame} was not closed before the frame ended.`
      )
      valid = false
    }

    if (!valid) continue
    frameIntervals.sort(
      (left, right) =>
        left.start.cycles - right.start.cycles ||
        left.end.cycles - right.end.cycles ||
        (subsystemIndex.get(left.subsystem) as number) -
          (subsystemIndex.get(right.subsystem) as number)
    )
    allIntervals.push(...frameIntervals)
    const activeCycles = [...exclusiveBySubsystem.values()].reduce((sum, value) => sum + value, 0)
    const idleCycles = frameCycles - activeCycles
    if (
      activeCycles < 0 ||
      activeCycles > frameCycles ||
      idleCycles < 0 ||
      activeCycles + idleCycles !== frameCycles
    ) {
      throw new Error(
        `Active frame budget frame ${frame} has activeCycles ${activeCycles} and idleCycles ${idleCycles}, violating the 0..${frameCycles} frameCycles accounting invariant.`
      )
    }
    const subsystemRecord: Record<string, { inclusiveCycles: number; exclusiveCycles: number }> = {}
    for (const name of subsystems) {
      subsystemRecord[name] = {
        inclusiveCycles: inclusiveBySubsystem.get(name) ?? 0,
        exclusiveCycles: exclusiveBySubsystem.get(name) ?? 0
      }
    }
    validFrames.push({
      frame,
      activeCycles,
      idleCycles,
      subsystems: subsystemRecord
    })
  }

  outOfWindowEvents.sort(compareEvents)
  for (const entry of outOfWindowEvents) {
    addAnomaly(
      'out-of-window-interval',
      entry.timestamp.frame,
      entry.subsystem,
      entry.role,
      `Subsystem "${entry.subsystem}" ${entry.role} marker at frame ${entry.timestamp.frame} is outside the measured window range ${measuredStart}..${measuredEnd}.`
    )
  }

  const framesMeasured = validFrames.length
  const activeCycles = statsFor(validFrames.map((frame) => frame.activeCycles))
  const idleCycles = statsFor(validFrames.map((frame) => frame.idleCycles))
  const subsystemResults = subsystems.map((name) => {
    const inclusiveCycles = statsFor(
      validFrames.map((frame) => frame.subsystems[name]?.inclusiveCycles ?? 0)
    )
    const exclusiveCycles = statsFor(
      validFrames.map((frame) => frame.subsystems[name]?.exclusiveCycles ?? 0)
    )
    const budgetSpec = subsystemBudgets[name]
    let budget: ActiveBudgetBudgetResult | null = null
    if (budgetSpec !== undefined) {
      const workValues = validFrames.map((frame) => {
        const record = frame.subsystems[name] as {
          inclusiveCycles: number
          exclusiveCycles: number
        }
        return budgetSpec.metric === 'inclusive' ? record.inclusiveCycles : record.exclusiveCycles
      })
      const summary = summarizeBudget(validFrames, workValues, budgetSpec.budgetCycles)
      budget = {
        metric: budgetSpec.metric,
        ...summary
      }
    }
    return {
      name,
      intervalsMeasured: allIntervals.filter((interval) => interval.subsystem === name).length,
      inclusiveCycles,
      exclusiveCycles,
      budget
    }
  })
  const totalBudgetResults = Object.entries(budgets).map(([name, budgetCycles]) => {
    const summary = summarizeBudget(
      validFrames,
      validFrames.map((frame) => frame.activeCycles),
      budgetCycles
    )
    return { name, ...summary }
  })
  const budgetPasses = [
    ...totalBudgetResults.map((entry) => entry.pass),
    ...subsystemResults.flatMap((entry) => (entry.budget === null ? [] : [entry.budget.pass]))
  ]
  const pass = budgetPasses.length === 0 ? null : budgetPasses.every((value) => value)

  const excludedFrames = [...affectedFrames].sort((left, right) => left - right)
  const warnings: string[] = []
  if (markerPolicy === 'tolerant' && (anomalies.length > 0 || excludedFrames.length > 0)) {
    warnings.push(
      `Active frame budget marker policy "tolerant" recorded ${anomalies.length} anomaly(ies) and excluded ${excludedFrames.length} affected frame(s) from statistics.`
    )
  }
  if (framesMeasured === 0) {
    warnings.push(
      'No valid measured frames remain after exclusions; active frame budget statistics and percentages are reported as 0.'
    )
  }

  return {
    intervals: allIntervals,
    anomalies,
    excludedFrames,
    perFrame: validFrames.map((frame) => ({
      frame: frame.frame,
      activeCycles: frame.activeCycles,
      idleCycles: frame.idleCycles,
      subsystems: frame.subsystems
    })),
    activeCycles,
    idleCycles,
    subsystems: subsystemResults,
    budgets: totalBudgetResults,
    pass,
    framesMeasured,
    markersFound: events.length,
    measurement: { ...ACTIVE_BUDGET_MEASUREMENT },
    warnings
  }
}

const VIC_DMA_ASSUMPTIONS = [
  'The estimate uses a static VIC-II register sample per measured frame.',
  'Standard VIC-II badline and sprite DMA timing is modeled, not measured cycle-by-cycle.',
  'The estimate never affects the active frame-budget pass decision.'
]

function unavailableVicDmaEstimate(reason: string): ActiveVicDmaEstimate {
  return {
    available: false,
    reason,
    kind: 'estimate',
    model: 'vic-ii-register-static-frame',
    basis: 'per-frame VIC register sample + standard VIC-II DMA timing model',
    sampledFrames: 0,
    badlineCycles: zeroStats(),
    spriteDmaCycles: zeroStats(),
    totalCycles: zeroStats(),
    activeOverlapCycles: zeroStats(),
    idleOverlapCycles: zeroStats(),
    activeExcludingStallsEstimate: zeroStats(),
    assumptions: [...VIC_DMA_ASSUMPTIONS]
  }
}

export function summarizeActiveVicDma(
  samples: readonly {
    frame: number
    badlineCycles: number
    spriteDmaCycles: number
    totalCycles: number
    activeOverlapCycles: number
    idleOverlapCycles: number
    activeExcludingStalls: number
    failure?: string
  }[],
  framesMeasured: number
): ActiveVicDmaEstimate {
  if (!Number.isInteger(framesMeasured) || framesMeasured < 0) {
    throw new Error('Active VIC DMA framesMeasured must be a non-negative integer.')
  }
  if (framesMeasured === 0) {
    return unavailableVicDmaEstimate('No frames measured, so the VIC DMA estimate is unavailable.')
  }
  if (!Array.isArray(samples) || samples.length === 0) {
    return unavailableVicDmaEstimate(
      'No VIC DMA samples were collected, so the VIC DMA estimate is unavailable.'
    )
  }
  if (samples.length > framesMeasured) {
    return unavailableVicDmaEstimate(
      `The VIC DMA estimate is unavailable because ${samples.length} samples were collected but framesMeasured is ${framesMeasured}; sample count cannot exceed measured frames.`
    )
  }
  for (const sample of samples) {
    if (!isRecord(sample)) {
      return unavailableVicDmaEstimate(
        'The VIC DMA estimate is unavailable because a VIC DMA sample is not an object.'
      )
    }
    if (sample.failure !== undefined) {
      if (typeof sample.failure !== 'string') {
        return unavailableVicDmaEstimate(
          'The VIC DMA estimate is unavailable because a VIC DMA sample contains an invalid failure value.'
        )
      }
      const detail =
        sample.failure.trim() === ''
          ? 'the VIC register sample failed'
          : sample.failure.trim().replace(/\.$/, '')
      return unavailableVicDmaEstimate(
        `The VIC DMA estimate is unavailable because frame ${String(sample.frame)} sampling failed: ${detail}.`
      )
    }
    if (typeof sample.frame !== 'number' || !Number.isInteger(sample.frame) || sample.frame < 0) {
      return unavailableVicDmaEstimate(
        'The VIC DMA estimate is unavailable because a VIC DMA sample frame must be a non-negative integer.'
      )
    }
    const values = [
      sample.badlineCycles,
      sample.spriteDmaCycles,
      sample.totalCycles,
      sample.activeOverlapCycles,
      sample.idleOverlapCycles,
      sample.activeExcludingStalls
    ]
    if (values.some((value) => typeof value !== 'number' || !Number.isFinite(value))) {
      return unavailableVicDmaEstimate(
        'The VIC DMA estimate is unavailable because a VIC DMA sample contains a non-finite value.'
      )
    }
    if (values.some((value) => (value as number) < 0)) {
      return unavailableVicDmaEstimate(
        'The VIC DMA estimate is unavailable because a VIC DMA sample contains a negative cycle value.'
      )
    }
  }
  return {
    available: true,
    kind: 'estimate',
    model: 'vic-ii-register-static-frame',
    basis: 'per-frame VIC register sample + standard VIC-II DMA timing model',
    sampledFrames: samples.length,
    badlineCycles: statsFor(samples.map((sample) => sample.badlineCycles)),
    spriteDmaCycles: statsFor(samples.map((sample) => sample.spriteDmaCycles)),
    totalCycles: statsFor(samples.map((sample) => sample.totalCycles)),
    activeOverlapCycles: statsFor(samples.map((sample) => sample.activeOverlapCycles)),
    idleOverlapCycles: statsFor(samples.map((sample) => sample.idleOverlapCycles)),
    activeExcludingStallsEstimate: statsFor(samples.map((sample) => sample.activeExcludingStalls)),
    assumptions: [...VIC_DMA_ASSUMPTIONS]
  }
}
