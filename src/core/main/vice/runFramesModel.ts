// SPDX-License-Identifier: GPL-3.0-or-later
import type { VerifiedBuild } from './buildStore'
import {
  CHECKSUM_WIDTHS,
  normalizeDigest,
  validateAddressRange,
  type ChecksumAlgorithm
} from './checksum'
import { normalizeWaitCondition, type WaitCondition } from './conditions'
import {
  resolveMemorySpaceSelector,
  type MemorySpaceSelector,
  type ResolvedMemorySpace
} from './memorySpaces'

export interface RunFramesCheckMemoryItem {
  name?: string
  address: number
  length: number
  algorithm?: ChecksumAlgorithm
  expected?: string
  compare?: 'eq' | 'ne'
  bank?: string
  io?: true
  colorRam?: true
}

export interface RunFramesCheckMemoryResult {
  name: string | null
  address: number
  length: number
  algorithm: string
  digest: string
}

export interface RunFramesCheckFailure {
  frame: number
  kind: 'check'
  message: string
}

export interface RunFramesChecksSummary {
  samples: number
  passed: boolean
  failures: RunFramesCheckFailure[]
  memory: RunFramesCheckMemoryResult[]
}

export interface RunFramesChecksInput {
  everyFrames?: number
  memory?: RunFramesCheckMemoryItem[]
  assertions?: Array<Extract<WaitCondition, { type: 'memory' | 'register' }>>
}

export interface RunFramesCheckHost {
  readMemory(address: number, size: 1 | 2, space?: MemorySpaceSelector): Promise<number>
  readRegister(register: 'A' | 'X' | 'Y' | 'SP' | 'PC' | 'FL'): Promise<number>
  hashMemory(item: RunFramesCheckMemoryItem): Promise<{
    digest: string
    bytesRead: number
    end: number
    space: ResolvedMemorySpace
  }>
}

export interface RunFramesChecksEvaluator {
  validate(): void
  shouldCheck(frame: number, finalFrame: number): boolean
  evaluate(
    frame: number,
    host: RunFramesCheckHost
  ): Promise<{ evaluations: number; failures: RunFramesCheckFailure[] }>
  summary(): RunFramesChecksSummary
}

export interface RunFramesTickInvariant {
  address?: number
  symbol?: string
  width: 1 | 2
  ticksPerFrame: number
  maxMissed: number
  modulo: number
}

export interface RunFramesInvariantInput {
  tickCounter?: RunFramesTickInvariant
  memory?: RunFramesCheckMemoryItem[]
  maxCycleDrift?: number
  checkEveryFrames?: number
  progressEveryFrames?: number
}

export interface RunFramesInvariantHost extends RunFramesCheckHost {
  readTickCounter(address: number, width: 1 | 2): Promise<number>
}

export interface RunFramesInvariantsSummary {
  samples: number
  tick: {
    start: number
    end: number
    totalDelta: number
    wraps: number
    missedTicks: number
    missedVBlanks: number
    maxDeltaError: number
  } | null
  memory: Array<{
    address: number
    length: number
    algorithm: string
    digest: string
    sampleCount: number
  }>
  maxCycleDrift: number
  boundaryStops: number
  foreignStops: number
}

export interface RunFramesInvariantEvaluator {
  validate(): void
  shouldCheck(frame: number, finalFrame: number): boolean
  evaluate(
    frame: number,
    host: RunFramesInvariantHost
  ): Promise<{
    failures: RunFramesCheckFailure[]
    invariantFailures: Array<{ kind: 'invariant'; message: string; frame?: number }>
  }>
  summary(): RunFramesInvariantsSummary
}

export type RunFramesFailure =
  | {
      kind: 'check' | 'invariant' | 'timeout' | 'cancelled' | 'runtime'
      message: string
      frame?: number
    }
  | { kind: 'foreign-stop'; checkpoint: number | null; pc: number; frame: number; message: string }

const MAX_CHECK_ITEMS = 64
const MAX_HASH_BYTES = 0x10000
const MAX_EVERY_FRAMES = 1_000_000
const MAX_TICKS_PER_FRAME = 100
const MAX_MISSED_TICKS = 1_000_000
const MIN_MODULO = 2
const MAX_MODULO = 0x10000
const MAX_CYCLE_DRIFT_LIMIT = 1_000_000_000
const DEFAULT_CHECK_CADENCE = 1000
const DEFAULT_PROGRESS_CADENCE = 1000
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

const MEMORY_ITEM_FIELDS = [
  'name',
  'address',
  'length',
  'algorithm',
  'expected',
  'compare',
  'bank',
  'io',
  'colorRam'
] as const
const CHECKS_FIELDS = ['everyFrames', 'memory', 'assertions'] as const
const TICK_FIELDS = ['address', 'symbol', 'width', 'ticksPerFrame', 'maxMissed', 'modulo'] as const
const INVARIANT_FIELDS = [
  'tickCounter',
  'memory',
  'maxCycleDrift',
  'checkEveryFrames',
  'progressEveryFrames'
] as const

type NormalizedMemoryItem = {
  name?: string
  address: number
  length: number
  algorithm: ChecksumAlgorithm
  expected?: string
  compare: 'eq' | 'ne'
  hostItem: RunFramesCheckMemoryItem
}

type NormalizedChecksConfig = {
  everyFrames?: number
  memory: NormalizedMemoryItem[]
  assertions: Array<Extract<WaitCondition, { type: 'memory' | 'register' }>>
}

type NormalizedTickCounter = {
  address?: number
  symbol?: string
  width: 1 | 2
  ticksPerFrame: number
  maxMissed: number
  modulo: number
}

type NormalizedInvariantsConfig = {
  tickCounter: NormalizedTickCounter | null
  memory: NormalizedMemoryItem[]
  maxCycleDrift: number
  checkEveryFrames: number
  progressEveryFrames: number
}

type InvariantMemorySummary = {
  address: number
  length: number
  algorithm: string
  digest: string
  sampleCount: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function rejectUnknown(
  record: Record<string, unknown>,
  allowed: readonly string[],
  label: string
): void {
  const allowedSet = new Set(allowed)
  for (const key of Object.keys(record)) {
    if (!allowedSet.has(key)) {
      throw new Error(`${label} has an unknown field "${key}".`)
    }
  }
}

function requireInteger(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${label} must be an integer between ${min} and ${max}.`)
  }
  return value
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function normalizeMemoryItems(value: unknown, owner: string): NormalizedMemoryItem[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_CHECK_ITEMS) {
    throw new Error(`${owner} memory must be an array of 1 to ${MAX_CHECK_ITEMS} hash items.`)
  }
  const names = new Set<string>()
  const items: NormalizedMemoryItem[] = []
  let totalBytes = 0
  for (const [index, raw] of value.entries()) {
    const label = `${owner} memory item ${index + 1}`
    if (!isRecord(raw)) throw new Error(`${label} must be a JSON object.`)
    rejectUnknown(raw, MEMORY_ITEM_FIELDS, label)

    let name: string | undefined
    if (raw.name !== undefined) {
      if (
        typeof raw.name !== 'string' ||
        raw.name.length < 1 ||
        raw.name.length > 64 ||
        !NAME_PATTERN.test(raw.name)
      ) {
        throw new Error(
          `${label} name must be 1 to 64 characters matching ^[A-Za-z0-9][A-Za-z0-9._-]*$.`
        )
      }
      if (names.has(raw.name)) {
        throw new Error(
          `${label} name "${raw.name}" is duplicated; memory item names must be unique.`
        )
      }
      names.add(raw.name)
      name = raw.name
    }

    const address = requireInteger(raw.address, `${label} address`, 0, 0xffff)
    const length = requireInteger(raw.length, `${label} length`, 1, MAX_HASH_BYTES)
    validateAddressRange(address, length)
    totalBytes += length
    if (totalBytes > MAX_HASH_BYTES) {
      throw new Error(
        `${owner} memory hash lengths total ${totalBytes} bytes; the combined limit is ${MAX_HASH_BYTES} bytes.`
      )
    }

    let algorithm: ChecksumAlgorithm = 'fnv1a32'
    if (raw.algorithm !== undefined) {
      if (
        typeof raw.algorithm !== 'string' ||
        !Object.prototype.hasOwnProperty.call(CHECKSUM_WIDTHS, raw.algorithm)
      ) {
        throw new Error(
          `${label} algorithm "${String(raw.algorithm)}" is not supported; use fnv1a32, crc32, crc16ccitt or sha256.`
        )
      }
      algorithm = raw.algorithm as ChecksumAlgorithm
    }

    let compare: 'eq' | 'ne' = 'eq'
    if (raw.compare !== undefined) {
      if (raw.compare === 'changed') {
        throw new Error(
          `${label} compare must be eq or ne; changed is only supported for WaitCondition memoryHash comparisons.`
        )
      }
      if (raw.compare !== 'eq' && raw.compare !== 'ne') {
        throw new Error(`${label} compare must be eq or ne.`)
      }
      compare = raw.compare
    }

    let expected: string | undefined
    if (raw.expected !== undefined) {
      if (typeof raw.expected !== 'string') {
        throw new Error(`${label} expected must be a digest string.`)
      }
      expected = normalizeDigest(raw.expected, algorithm)
    }

    const selector: MemorySpaceSelector = {}
    if (raw.bank !== undefined) selector.bank = raw.bank as string
    if (raw.io !== undefined) selector.io = raw.io as true
    if (raw.colorRam !== undefined) selector.colorRam = raw.colorRam as true
    resolveMemorySpaceSelector(selector, 'c64', address, length)

    const hostItem: RunFramesCheckMemoryItem = {
      ...(name !== undefined ? { name } : {}),
      address,
      length,
      algorithm,
      ...(expected !== undefined ? { expected } : {}),
      compare,
      ...(selector.bank !== undefined ? { bank: selector.bank } : {}),
      ...(selector.io === true ? { io: true } : {}),
      ...(selector.colorRam === true ? { colorRam: true } : {})
    }
    items.push({
      ...(name !== undefined ? { name } : {}),
      address,
      length,
      algorithm,
      ...(expected !== undefined ? { expected } : {}),
      compare,
      hostItem
    })
  }
  return items
}

function normalizeAssertion(
  raw: unknown,
  index: number
): Extract<WaitCondition, { type: 'memory' | 'register' }> {
  const label = `Run-frames assertion ${index + 1}`
  if (!isRecord(raw)) throw new Error(`${label} must be a JSON object.`)
  const type = raw.type
  if (type === 'raster' || type === 'frame' || type === 'memoryHash' || type === 'expression') {
    throw new Error(`${label} type "${type}" is not supported; use a memory or register condition.`)
  }
  if (type !== 'memory' && type !== 'register') {
    throw new Error(`${label} type must be memory or register.`)
  }
  if (Object.prototype.hasOwnProperty.call(raw, 'edge')) {
    throw new Error(`${label} must not include an edge field.`)
  }
  for (const key of ['bank', 'io', 'colorRam']) {
    if (Object.prototype.hasOwnProperty.call(raw, key)) {
      throw new Error(`${label} must use the default memory space; omit ${key}.`)
    }
  }
  let normalized: WaitCondition
  try {
    normalized = normalizeWaitCondition(raw)
  } catch (error) {
    throw new Error(`${label}: ${errorMessage(error)}`, { cause: error })
  }
  if (normalized.type !== 'memory' && normalized.type !== 'register') {
    throw new Error(`${label} must be a memory or register condition.`)
  }
  return normalized
}

function normalizeChecksConfig(input: unknown): NormalizedChecksConfig {
  if (!isRecord(input)) throw new Error('Run-frames checks must be a JSON object.')
  rejectUnknown(input, CHECKS_FIELDS, 'Run-frames checks')
  let everyFrames: number | undefined
  if (input.everyFrames !== undefined) {
    everyFrames = requireInteger(
      input.everyFrames,
      'Run-frames checks everyFrames',
      1,
      MAX_EVERY_FRAMES
    )
  }
  const memory =
    input.memory === undefined ? [] : normalizeMemoryItems(input.memory, 'Run-frames checks')
  let assertions: Array<Extract<WaitCondition, { type: 'memory' | 'register' }>> = []
  if (input.assertions !== undefined) {
    if (!Array.isArray(input.assertions)) {
      throw new Error(
        `Run-frames checks assertions must be an array of 1 to ${MAX_CHECK_ITEMS} conditions.`
      )
    }
    if (input.assertions.length < 1 || input.assertions.length > MAX_CHECK_ITEMS) {
      throw new Error(
        `Run-frames checks assertions must contain 1 to ${MAX_CHECK_ITEMS} conditions.`
      )
    }
    assertions = input.assertions.map((assertion, index) => normalizeAssertion(assertion, index))
  }
  const total = memory.length + assertions.length
  if (total > MAX_CHECK_ITEMS) {
    throw new Error(
      `Run-frames checks may contain at most ${MAX_CHECK_ITEMS} total memory and assertion items.`
    )
  }
  if (total < 1) {
    throw new Error('Run-frames checks must include at least one memory item or assertion.')
  }
  return { ...(everyFrames !== undefined ? { everyFrames } : {}), memory, assertions }
}

function validateChecksOptions(options: unknown): {
  finalFrame: number
  frameAdvancePath: boolean
} {
  if (!isRecord(options)) throw new Error('Run-frames checks options must be a JSON object.')
  const finalFrame = requireInteger(
    options.finalFrame,
    'Run-frames checks finalFrame',
    0,
    Number.MAX_SAFE_INTEGER
  )
  if (typeof options.frameAdvancePath !== 'boolean') {
    throw new Error('Run-frames checks frameAdvancePath must be a boolean.')
  }
  return { finalFrame, frameAdvancePath: options.frameAdvancePath }
}

function memoryDescription(item: { name?: string; address: number; length: number }): string {
  const address = `$${item.address.toString(16).padStart(4, '0')}`
  if (item.name !== undefined) return `memory check "${item.name}" at ${address}`
  return `memory check at ${address} length ${item.length}`
}

function memoryFailureMessage(frame: number, item: NormalizedMemoryItem, digest: string): string {
  return `Frame ${frame} ${memoryDescription(item)} failed: ${item.algorithm} digest ${digest} did not match expected ${item.expected ?? ''} with compare ${item.compare}.`
}

function assertionDescription(
  assertion: Extract<WaitCondition, { type: 'memory' | 'register' }>
): string {
  if (assertion.type === 'memory') {
    const address = `$${assertion.address.toString(16).padStart(4, '0')}`
    return `memory at ${address} size ${assertion.size}`
  }
  return `register ${assertion.register}`
}

function assertionFailureMessage(
  frame: number,
  index: number,
  assertion: Extract<WaitCondition, { type: 'memory' | 'register' }>,
  actual: number
): string {
  const expected = assertion.compare === 'changed' ? 'a changed value' : String(assertion.value)
  return `Frame ${frame} ${assertionDescription(assertion)} assertion ${index + 1} failed: compare ${assertion.compare} expected ${expected} but got ${actual}.`
}

function compareAssertionValue(
  actual: number,
  compare: NonNullable<Extract<WaitCondition, { type: 'memory' }>['compare']>,
  expected: number
): boolean {
  switch (compare) {
    case 'eq':
      return actual === expected
    case 'ne':
      return actual !== expected
    case 'lt':
      return actual < expected
    case 'lte':
      return actual <= expected
    case 'gt':
      return actual > expected
    case 'gte':
      return actual >= expected
    case 'changed':
      return actual !== expected
  }
}

function checkAssertion(
  assertion: Extract<WaitCondition, { type: 'memory' | 'register' }>,
  index: number,
  actual: number,
  baselines: Map<number, number>,
  pendingBaselines: Array<{ index: number; value: number }>
): boolean {
  if (assertion.compare === 'changed') {
    const recorded = baselines.get(index)
    if (recorded === undefined) {
      pendingBaselines.push({ index, value: actual })
      return true
    }
    return actual !== recorded
  }
  if (assertion.value === undefined) {
    throw new Error(`Assertion ${index + 1} is missing its expected value.`)
  }
  return compareAssertionValue(actual, assertion.compare, assertion.value)
}

/** Build the pure run_frames check evaluator, or null when checks are omitted. */
export function createRunFramesChecks(
  input: RunFramesChecksInput | undefined,
  options: { finalFrame: number; frameAdvancePath: boolean }
): RunFramesChecksEvaluator | null {
  if (input === undefined) return null
  const rawInput = input
  const normalizedOptions = validateChecksOptions(options)
  const config = normalizeChecksConfig(rawInput)

  let samples = 0
  let memoryResults: RunFramesCheckMemoryResult[] = []
  const failures: RunFramesCheckFailure[] = []
  const changedBaselines = new Map<number, number>()

  return {
    validate(): void {
      validateChecksOptions(options)
      normalizeChecksConfig(rawInput)
    },

    shouldCheck(frame: number, finalFrame: number): boolean {
      const normalizedFrame = requireInteger(
        frame,
        'Run-frames check frame',
        0,
        Number.MAX_SAFE_INTEGER
      )
      const normalizedFinalFrame = requireInteger(
        finalFrame,
        'Run-frames finalFrame',
        0,
        Number.MAX_SAFE_INTEGER
      )
      if (normalizedFrame > normalizedFinalFrame) return false
      if (normalizedFrame === normalizedFinalFrame) return true
      return config.everyFrames !== undefined && normalizedFrame % config.everyFrames === 0
    },

    async evaluate(
      frame: number,
      host: RunFramesCheckHost
    ): Promise<{ evaluations: number; failures: RunFramesCheckFailure[] }> {
      const normalizedFrame = requireInteger(
        frame,
        'Run-frames check frame',
        0,
        Number.MAX_SAFE_INTEGER
      )
      if (normalizedFrame > normalizedOptions.finalFrame) {
        throw new Error(
          `Run-frames check frame ${normalizedFrame} exceeds finalFrame ${normalizedOptions.finalFrame}.`
        )
      }

      const newMemoryResults: RunFramesCheckMemoryResult[] = []
      const newFailures: RunFramesCheckFailure[] = []
      for (const item of config.memory) {
        const hostResult = await host.hashMemory({ ...item.hostItem })
        const digest = normalizeDigest(hostResult.digest, item.algorithm)
        newMemoryResults.push({
          name: item.name ?? null,
          address: item.address,
          length: item.length,
          algorithm: item.algorithm,
          digest
        })
        if (item.expected !== undefined) {
          const matches =
            item.compare === 'eq' ? digest === item.expected : digest !== item.expected
          if (!matches) {
            newFailures.push({
              frame: normalizedFrame,
              kind: 'check',
              message: memoryFailureMessage(normalizedFrame, item, digest)
            })
          }
        }
      }

      const pendingBaselines: Array<{ index: number; value: number }> = []
      for (const [index, assertion] of config.assertions.entries()) {
        let actual: number
        let max: number
        if (assertion.type === 'memory') {
          actual = await host.readMemory(assertion.address, assertion.size)
          max = assertion.size === 1 ? 0xff : 0xffff
        } else {
          actual = await host.readRegister(assertion.register)
          max = assertion.register === 'PC' ? 0xffff : 0xff
        }
        if (typeof actual !== 'number' || !Number.isInteger(actual) || actual < 0 || actual > max) {
          throw new Error(
            `Frame ${normalizedFrame} host read for assertion ${index + 1} returned invalid value ${String(actual)}; expected an integer between 0 and ${max}.`
          )
        }
        const passed = checkAssertion(assertion, index, actual, changedBaselines, pendingBaselines)
        if (!passed) {
          newFailures.push({
            frame: normalizedFrame,
            kind: 'check',
            message: assertionFailureMessage(normalizedFrame, index, assertion, actual)
          })
        }
      }

      for (const update of pendingBaselines) {
        changedBaselines.set(update.index, update.value)
      }
      const evaluations = config.memory.length + config.assertions.length
      samples += evaluations
      memoryResults = newMemoryResults
      failures.push(...newFailures)
      return { evaluations, failures: newFailures }
    },

    summary(): RunFramesChecksSummary {
      return {
        samples,
        passed: failures.length === 0,
        failures: failures.map((failure) => ({ ...failure })),
        memory: memoryResults.map((result) => ({ ...result }))
      }
    }
  }
}

function normalizeTickCounter(raw: unknown): NormalizedTickCounter {
  const label = 'Run-frames tickCounter'
  if (!isRecord(raw)) throw new Error(`${label} must be a JSON object.`)
  rejectUnknown(raw, TICK_FIELDS, label)
  const hasAddress = raw.address !== undefined
  const hasSymbol = raw.symbol !== undefined
  if (hasAddress === hasSymbol) {
    throw new Error(`${label} needs exactly one of address or symbol.`)
  }
  let address: number | undefined
  let symbol: string | undefined
  if (hasAddress) {
    address = requireInteger(raw.address, `${label} address`, 0, 0xffff)
  }
  if (hasSymbol) {
    if (typeof raw.symbol !== 'string' || raw.symbol.trim().length === 0) {
      throw new Error(`${label} symbol must be a non-empty string.`)
    }
    symbol = raw.symbol
  }
  const widthRaw = raw.width === undefined ? 2 : raw.width
  if (widthRaw !== 1 && widthRaw !== 2) {
    throw new Error(`${label} width must be 1 or 2.`)
  }
  const width = widthRaw as 1 | 2
  const ticksPerFrame =
    raw.ticksPerFrame === undefined
      ? 1
      : requireInteger(raw.ticksPerFrame, `${label} ticksPerFrame`, 1, MAX_TICKS_PER_FRAME)
  const maxMissed =
    raw.maxMissed === undefined
      ? 0
      : requireInteger(raw.maxMissed, `${label} maxMissed`, 0, MAX_MISSED_TICKS)
  const modulo =
    raw.modulo === undefined
      ? 256 ** width
      : requireInteger(raw.modulo, `${label} modulo`, MIN_MODULO, MAX_MODULO)
  return {
    ...(address !== undefined ? { address } : {}),
    ...(symbol !== undefined ? { symbol } : {}),
    width,
    ticksPerFrame,
    maxMissed,
    modulo
  }
}

function normalizeInvariantsConfig(input: unknown): NormalizedInvariantsConfig {
  if (!isRecord(input)) throw new Error('Run-frames invariants must be a JSON object.')
  rejectUnknown(input, INVARIANT_FIELDS, 'Run-frames invariants')
  const tickCounter =
    input.tickCounter === undefined ? null : normalizeTickCounter(input.tickCounter)
  const memory =
    input.memory === undefined ? [] : normalizeMemoryItems(input.memory, 'Run-frames invariants')
  const maxCycleDrift =
    input.maxCycleDrift === undefined
      ? 0
      : requireInteger(
          input.maxCycleDrift,
          'Run-frames invariants maxCycleDrift',
          0,
          MAX_CYCLE_DRIFT_LIMIT
        )
  const checkEveryFrames =
    input.checkEveryFrames === undefined
      ? DEFAULT_CHECK_CADENCE
      : requireInteger(
          input.checkEveryFrames,
          'Run-frames invariants checkEveryFrames',
          1,
          MAX_EVERY_FRAMES
        )
  const progressEveryFrames =
    input.progressEveryFrames === undefined
      ? DEFAULT_PROGRESS_CADENCE
      : requireInteger(
          input.progressEveryFrames,
          'Run-frames invariants progressEveryFrames',
          1,
          MAX_EVERY_FRAMES
        )
  return { tickCounter, memory, maxCycleDrift, checkEveryFrames, progressEveryFrames }
}

function validateInvariantOptions(options: unknown): {
  framesRequested: number
  framesAdvanced: () => number
  cyclesDelta: () => number
  cyclesPerFrame: number | null
} {
  if (!isRecord(options)) throw new Error('Run-frames invariants options must be a JSON object.')
  const framesRequested = requireInteger(
    options.framesRequested,
    'Run-frames invariants framesRequested',
    0,
    Number.MAX_SAFE_INTEGER
  )
  if (typeof options.framesAdvanced !== 'function') {
    throw new Error('Run-frames invariants framesAdvanced must be a function.')
  }
  if (typeof options.cyclesDelta !== 'function') {
    throw new Error('Run-frames invariants cyclesDelta must be a function.')
  }
  const cyclesPerFrame = options.cyclesPerFrame
  if (cyclesPerFrame !== null) {
    if (
      typeof cyclesPerFrame !== 'number' ||
      !Number.isFinite(cyclesPerFrame) ||
      cyclesPerFrame < 0
    ) {
      throw new Error(
        'Run-frames invariants cyclesPerFrame must be null or a finite non-negative number.'
      )
    }
  }
  return {
    framesRequested,
    framesAdvanced: options.framesAdvanced as () => number,
    cyclesDelta: options.cyclesDelta as () => number,
    cyclesPerFrame: cyclesPerFrame as number | null
  }
}

function validateResolvedTickAddress(
  resolvedTickAddress: unknown,
  hasTickCounter: boolean
): number | null {
  if (resolvedTickAddress === null) {
    if (hasTickCounter) {
      throw new Error('Run-frames resolvedTickAddress is required when tickCounter is supplied.')
    }
    return null
  }
  const address = requireInteger(resolvedTickAddress, 'Run-frames resolvedTickAddress', 0, 0xffff)
  if (!hasTickCounter) {
    throw new Error('Run-frames resolvedTickAddress must be null when tickCounter is omitted.')
  }
  return address
}

/** Resolve explicit addresses or verified build symbols for the tick counter. */
export function resolveTickCounterAddress(
  tick: RunFramesTickInvariant,
  build: VerifiedBuild
): number {
  const normalized = normalizeTickCounter(tick)
  if (normalized.address !== undefined) return normalized.address
  const symbol = normalized.symbol as string
  if (typeof build !== 'object' || build === null || Array.isArray(build)) {
    throw new Error('Verified build labels are required to resolve a tick counter symbol.')
  }
  const labels = build.labels
  if (typeof labels !== 'object' || labels === null || Array.isArray(labels)) {
    throw new Error('Verified build labels are unavailable for tick counter symbol resolution.')
  }
  if (!Object.prototype.hasOwnProperty.call(labels, symbol)) {
    throw new Error(`Tick counter symbol "${symbol}" was not found in the verified build labels.`)
  }
  const value = labels[symbol]
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 0xffff) {
    throw new Error(
      `Tick counter symbol "${symbol}" resolves to invalid address ${String(value)}; use an integer between 0 and 65535.`
    )
  }
  return value
}

/** Resolve the effective progress cadence from the two optional request fields. */
export function resolveProgressCadence(
  topLevel: number | undefined,
  invariantsValue: number | undefined
): number {
  const top =
    topLevel === undefined
      ? undefined
      : requireInteger(topLevel, 'Run-frames progressEveryFrames', 1, MAX_EVERY_FRAMES)
  const invariant =
    invariantsValue === undefined
      ? undefined
      : requireInteger(invariantsValue, 'Run-frames progressEveryFrames', 1, MAX_EVERY_FRAMES)
  if (top !== undefined && invariant !== undefined && top !== invariant) {
    throw new Error(
      `Run-frames progressEveryFrames must match invariants.progressEveryFrames when both are supplied (received ${top} and ${invariant}).`
    )
  }
  return top ?? invariant ?? DEFAULT_PROGRESS_CADENCE
}

/** Build the pure run_frames invariant evaluator, or null when invariants are omitted. */
export function createRunFramesInvariants(
  input: RunFramesInvariantInput | undefined,
  resolvedTickAddress: number | null,
  options: {
    framesRequested: number
    framesAdvanced(): number
    cyclesDelta(): number
    cyclesPerFrame: number | null
  }
): RunFramesInvariantEvaluator | null {
  if (input === undefined) return null
  const rawInput = input
  const normalizedOptions = validateInvariantOptions(options)
  const config = normalizeInvariantsConfig(rawInput)
  const normalizedTickAddress = validateResolvedTickAddress(
    resolvedTickAddress,
    config.tickCounter !== null
  )

  let samples = 0
  let tickState: RunFramesInvariantsSummary['tick'] = null
  let previousTick: number | null = null
  let previousFrame: number | null = null
  let memoryEntries: InvariantMemorySummary[] = []
  let observedMaxCycleDrift = 0

  return {
    validate(): void {
      validateInvariantOptions(options)
      const validated = normalizeInvariantsConfig(rawInput)
      validateResolvedTickAddress(resolvedTickAddress, validated.tickCounter !== null)
    },

    shouldCheck(frame: number, finalFrame: number): boolean {
      const normalizedFrame = requireInteger(
        frame,
        'Run-frames invariant frame',
        0,
        Number.MAX_SAFE_INTEGER
      )
      const normalizedFinalFrame = requireInteger(
        finalFrame,
        'Run-frames invariant finalFrame',
        0,
        Number.MAX_SAFE_INTEGER
      )
      if (normalizedFrame > normalizedFinalFrame) return false
      if (normalizedFrame === normalizedFinalFrame) return true
      return normalizedFrame % config.checkEveryFrames === 0
    },

    async evaluate(
      frame: number,
      host: RunFramesInvariantHost
    ): Promise<{
      failures: RunFramesCheckFailure[]
      invariantFailures: Array<{ kind: 'invariant'; message: string; frame?: number }>
    }> {
      const normalizedFrame = requireInteger(
        frame,
        'Run-frames invariant frame',
        0,
        Number.MAX_SAFE_INTEGER
      )
      if (normalizedFrame > normalizedOptions.framesRequested) {
        throw new Error(
          `Run-frames invariant frame ${normalizedFrame} exceeds framesRequested ${normalizedOptions.framesRequested}.`
        )
      }
      if (previousFrame !== null && normalizedFrame <= previousFrame) {
        throw new Error(
          `Run-frames invariant checkpoint frame ${normalizedFrame} must increase past ${previousFrame}.`
        )
      }

      const newFailures: RunFramesCheckFailure[] = []
      const newInvariantFailures: Array<{
        kind: 'invariant'
        message: string
        frame?: number
      }> = []
      let newObservedMaxCycleDrift = observedMaxCycleDrift

      if (normalizedOptions.cyclesPerFrame !== null) {
        const framesAdvanced = normalizedOptions.framesAdvanced()
        if (
          typeof framesAdvanced !== 'number' ||
          !Number.isFinite(framesAdvanced) ||
          !Number.isInteger(framesAdvanced) ||
          framesAdvanced < 0
        ) {
          throw new Error(
            'Run-frames invariants framesAdvanced returned an invalid value; expected a non-negative finite integer.'
          )
        }
        const cyclesDelta = normalizedOptions.cyclesDelta()
        if (typeof cyclesDelta !== 'number' || !Number.isFinite(cyclesDelta)) {
          throw new Error(
            'Run-frames invariants cyclesDelta returned an invalid value; expected a finite number.'
          )
        }
        const drift = Math.abs(cyclesDelta - framesAdvanced * normalizedOptions.cyclesPerFrame)
        newObservedMaxCycleDrift = Math.max(newObservedMaxCycleDrift, drift)
        if (drift > config.maxCycleDrift) {
          newInvariantFailures.push({
            kind: 'invariant',
            frame: normalizedFrame,
            message: `Frame ${normalizedFrame} cycle drift ${drift} exceeds maxCycleDrift ${config.maxCycleDrift}.`
          })
        }
      }

      let newTickState = tickState === null ? null : { ...tickState }
      let newPreviousTick = previousTick
      let newPreviousFrame = previousFrame
      if (config.tickCounter !== null && normalizedTickAddress !== null) {
        const rawValue = await host.readTickCounter(normalizedTickAddress, config.tickCounter.width)
        const maxRaw = 256 ** config.tickCounter.width - 1
        if (
          typeof rawValue !== 'number' ||
          !Number.isInteger(rawValue) ||
          rawValue < 0 ||
          rawValue > maxRaw
        ) {
          throw new Error(
            `Frame ${normalizedFrame} tick counter read returned invalid value ${String(rawValue)}; expected an integer between 0 and ${maxRaw} for width ${config.tickCounter.width}.`
          )
        }
        if (newTickState === null || newPreviousTick === null || newPreviousFrame === null) {
          newTickState = {
            start: rawValue,
            end: rawValue,
            totalDelta: 0,
            wraps: 0,
            missedTicks: 0,
            missedVBlanks: 0,
            maxDeltaError: 0
          }
          newPreviousTick = rawValue
          newPreviousFrame = normalizedFrame
        } else {
          const intervalFrames = normalizedFrame - newPreviousFrame
          const modulo = config.tickCounter.modulo
          const actualTicks = (((rawValue - newPreviousTick) % modulo) + modulo) % modulo
          const expectedTicks = intervalFrames * config.tickCounter.ticksPerFrame
          newTickState.missedTicks += Math.max(0, expectedTicks - actualTicks)
          if (actualTicks < intervalFrames) newTickState.missedVBlanks += 1
          newTickState.maxDeltaError = Math.max(
            newTickState.maxDeltaError,
            Math.abs(actualTicks - expectedTicks)
          )
          if (rawValue < newPreviousTick) newTickState.wraps += 1
          newTickState.totalDelta += actualTicks
          newTickState.end = rawValue
          if (newTickState.missedTicks > config.tickCounter.maxMissed) {
            newInvariantFailures.push({
              kind: 'invariant',
              frame: normalizedFrame,
              message: `Frame ${normalizedFrame} tick counter missed ${newTickState.missedTicks} tick${newTickState.missedTicks === 1 ? '' : 's'} (maxMissed ${config.tickCounter.maxMissed}).`
            })
          }
          newPreviousTick = rawValue
          newPreviousFrame = normalizedFrame
        }
      }

      const newMemoryEntries: InvariantMemorySummary[] = []
      if (config.memory.length > 0) {
        for (const [index, item] of config.memory.entries()) {
          const hostResult = await host.hashMemory({ ...item.hostItem })
          const digest = normalizeDigest(hostResult.digest, item.algorithm)
          const previousCount = memoryEntries[index]?.sampleCount ?? 0
          newMemoryEntries.push({
            address: item.address,
            length: item.length,
            algorithm: item.algorithm,
            digest,
            sampleCount: previousCount + 1
          })
          if (item.expected !== undefined) {
            const matches =
              item.compare === 'eq' ? digest === item.expected : digest !== item.expected
            if (!matches) {
              newFailures.push({
                frame: normalizedFrame,
                kind: 'check',
                message: memoryFailureMessage(normalizedFrame, item, digest)
              })
            }
          }
        }
      }

      samples += 1
      tickState = newTickState
      previousTick = newPreviousTick
      previousFrame = newPreviousFrame
      memoryEntries = newMemoryEntries
      observedMaxCycleDrift = newObservedMaxCycleDrift
      return { failures: newFailures, invariantFailures: newInvariantFailures }
    },

    summary(): RunFramesInvariantsSummary {
      return {
        samples,
        tick: tickState === null ? null : { ...tickState },
        memory: memoryEntries.map((entry) => ({ ...entry })),
        maxCycleDrift: observedMaxCycleDrift,
        boundaryStops: 0,
        foreignStops: 0
      }
    }
  }
}
