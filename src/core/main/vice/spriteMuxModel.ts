// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash } from 'node:crypto'

export type RoleName = 'actor' | 'aura' | 'cosmetic'
export type RoleCoverage = 'none' | 'partial' | 'complete'
export type SpriteMuxPolicy =
  'observational' | 'mux_limits' | 'actors_auras_never_drop' | 'cosmetics_demote_lowest_first'
export type SpriteMuxDecision = 'GO' | 'NO-GO' | 'INCONCLUSIVE'
export type SpriteMuxScope = 'observational-only' | 'role-classified'

export interface RoleRule {
  name?: string
  role: RoleName
  priority?: number
  addresses?: Array<number | string>
  pointers?: Array<number>
  dataSha256?: Array<string>
}

export interface SpriteMuxLimits {
  maxHardwareSlotsPerLine: number
  maxVirtualSpritesPerLine: number
  maxSwapsPerFrame: number
  maxSwapWriteSpanCycles: number | null
  requireRolesForFullProof: boolean
}

export interface SpriteConfiguration {
  x: number
  y: number
  pointer: number
  dataAddress: number
  expandX: boolean
  expandY: boolean
  multicolor: boolean
  priority: boolean
  enabled: boolean
  widthPx: number
  heightPx: number
  visibleLineStart: number
  visibleLineEnd: number
  dataSha256: string
}

export interface SpriteConfigKeyInput {
  slot: number
  config: SpriteConfiguration
}

export interface SpriteLineSample {
  frame: number
  line: number
  sampleIndex: number
  slots: Array<SpriteConfiguration & { slot: number }>
  pointerBaseChanged?: boolean
}

export interface SpriteRegisterWrite {
  seq: number
  frame: number
  line: number
  cycle: number
  pc: number
  register: string
  value: number
}

export interface SpriteSwap {
  seq: number
  frame: number
  line: number
  cycle: number
  slot: number
  from: SpriteConfiguration | null
  to: SpriteConfiguration
  role: RoleName | 'unclassified'
  pc: number | null
  coarse: boolean
}

export interface SpriteDrop {
  seq: number
  kind: 'early-overwrite' | 'overlapping-range' | 'line-demand-overflow' | 'unclassified-drop'
  frame: number
  line: number
  cycle: number | null
  slot: number | null
  role: RoleName | 'unclassified'
  remainingLines: number | null
  from: SpriteConfiguration | null
  to: SpriteConfiguration | null
  detail: string
}

export interface SpriteMuxViolation {
  policy: 'mux_limits' | 'actors_auras_never_drop' | 'cosmetics_demote_lowest_first'
  kind:
    | 'hardware-slot-limit'
    | 'virtual-demand-limit'
    | 'swap-count-limit'
    | 'swap-write-span-limit'
    | 'early-overwrite'
    | 'overlapping-range'
    | 'line-demand-overflow'
    | 'cosmetic-priority-violation'
    | 'actor-aura-drop'
    | 'unclassified-hazard'
  severity: 'fail'
  detail: string
  frame?: number
  line?: number
  slot?: number
}

export interface SpriteMuxFallback {
  recommended: boolean
  reasons: string[]
  recommendation:
    | 'none'
    | 'disable-mux-for-protected-roles'
    | 'fix-cosmetic-priority'
    | 'inspect-incomplete-measurement'
}

export interface SpriteMuxTimelineResult {
  measurement: {
    method: 'line-sampling+sprite-write-trace'
    samplesRequested: number
    samplesCollected: number
    missedStops: number
    duplicateStops: number
    complete: boolean
    writeTrace: {
      armed: number
      events: number
      complete: boolean
      truncated: boolean
      pointerTracking: 'current-screen-address' | 'screen-base-changed'
    }
    limitations: string[]
  }
  policy: SpriteMuxPolicy
  decision: SpriteMuxDecision
  scope: SpriteMuxScope
  roleCoverage: RoleCoverage
  limits: SpriteMuxLimits
  summary: {
    maxEnabledPerSample: number
    maxHardwareSlotsUsedPerLine: number
    maxProjectedVirtualDemandPerLine: number
    totalSwaps: number
    maxSwapsPerFrame: number
    maxSwapWriteSpanCycles: number | null
    swapTimingDrift: {
      eventsCompared: number
      maxLineDelta: number
      maxCycleDelta: number
    }
    badlineEligibleLines: number
    swapsOnBadlineEligibleLines: number
    earlyOverwriteHazards: number
    overlappingRangeHazards: number
    unclassifiedDrops: number
  }
  perFrame: Array<{
    frame: number
    samples: number
    maxEnabled: number
    swaps: number
    firstSwap: { line: number; cycle: number } | null
    lastSwap: { line: number; cycle: number } | null
    swapWriteSpanCycles: number | null
    earlyOverwrites: number
    overlappingRanges: number
    badlineEligible: boolean
    spriteDmaEstimate: number
  }>
  perLine?: Array<{
    frame: number
    line: number
    enabled: number
    slots: number[]
    swaps: number
    sampled: boolean
    derived: boolean
  }>
  swaps: SpriteSwap[]
  drops: SpriteDrop[]
  violations: SpriteMuxViolation[]
  totals: {
    violations: number
    storedViolations: number
    omittedViolations: number
    totalSwaps: number
    storedSwaps: number
    omittedSwaps: number
    totalDrops: number
    storedDrops: number
    omittedDrops: number
    omittedLines: number
  }
  fallback: SpriteMuxFallback
}

export interface SpriteMuxDecisionInput {
  policy: SpriteMuxPolicy
  limits: SpriteMuxLimits
  lineComplete: boolean
  exactTrace: boolean
  measurementComplete: boolean
  roleCoverage: RoleCoverage
  summary: {
    maxHardwareSlotsUsedPerLine: number
    maxProjectedVirtualDemandPerLine: number
    maxSwapsPerFrame: number
    maxSwapWriteSpanCycles: number | null
    earlyOverwriteHazards: number
    overlappingRangeHazards: number
    unclassifiedDrops: number
  }
  hazards: {
    earlyOverwrite: SpriteDrop[]
    overlappingRange: SpriteDrop[]
    lineDemandOverflow: SpriteDrop[]
    unclassifiedDrops: SpriteDrop[]
  }
  swaps: SpriteSwap[]
  drops: SpriteDrop[]
  violations: SpriteMuxViolation[]
  /** Additive analysis context; keeps the pure decision matrix usable directly. */
  rules?: readonly RoleRule[]
  traceTruncated?: boolean
  pointerTrackingStale?: boolean
  hardwareSlotSample?: { frame: number; line: number; enabledSlots: number }
  observedConfigs?: readonly SpriteConfiguration[]
}

export interface SpriteGeometryInput {
  x: number
  y: number
  pointer: number
  dataAddress: number
  expandX: boolean
  expandY: boolean
  multicolor: boolean
  priority: boolean
  enabled: boolean
  data: Uint8Array | readonly number[]
  linesPerFrame: number
}

export const DEFAULT_SPRITE_MUX_LIMITS: Readonly<SpriteMuxLimits> = Object.freeze({
  maxHardwareSlotsPerLine: 8,
  maxVirtualSpritesPerLine: 8,
  maxSwapsPerFrame: 8,
  maxSwapWriteSpanCycles: null,
  requireRolesForFullProof: false
})

export const MAX_ROLE_RULES = 64
export const MAX_ROLE_RULE_MATCHERS = 64
export const MAX_ROLE_SELECTOR_ENTRIES = 16
export const MAX_SAMPLES_REQUESTED = 60_000
export const MAX_SPRITE_MUX_FRAMES = 600
export const MAX_PER_FRAME_ROWS = 600
export const MAX_PER_LINE_ROWS = 10_000
export const MAX_STORED_SWAPS = 5_000
export const MAX_STORED_DROPS = 1_000
export const MAX_STORED_VIOLATIONS = 1_000

const SPRITE_WIDTH = 24
const SPRITE_HEIGHT = 21
const SPRITE_BYTES = 63
const HARDWARE_SLOTS = 8
const BADLINE_START = 0x30
const BADLINE_END = 0xf7
const CYCLES_PER_LINE_ESTIMATE = 63
const ROLES: ReadonlySet<string> = new Set(['actor', 'aura', 'cosmetic'])
const POLICIES: ReadonlySet<string> = new Set([
  'observational',
  'mux_limits',
  'actors_auras_never_drop',
  'cosmetics_demote_lowest_first'
])
const ROLE_KEYS: ReadonlySet<string> = new Set([
  'name',
  'role',
  'priority',
  'addresses',
  'pointers',
  'dataSha256'
])
const LIMIT_KEYS: ReadonlySet<string> = new Set([
  'maxHardwareSlotsPerLine',
  'maxVirtualSpritesPerLine',
  'maxSwapsPerFrame',
  'maxSwapWriteSpanCycles',
  'requireRolesForFullProof'
])
const HEX_ADDRESS_PATTERN = /^(?:\$|0x)([0-9a-f]{1,4})$/i
const SHA256_PATTERN = /^[0-9a-f]{64}$/i
const POINTER_REGISTER_PATTERN = /^pointer:([0-7])$/i

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value)
}

function isIntInRange(value: unknown, min: number, max: number): value is number {
  return isInteger(value) && value >= min && value <= max
}

function rejectUnknownFields(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      throw new Error(
        `${label} has unknown field "${key}"; allowed fields are ${[...allowed].join(', ')}.`
      )
    }
  }
}

/** Canonical 63-byte sprite data SHA-256 (lowercase hex). */
export function spriteDataSha256(data: Uint8Array | readonly number[]): string {
  const canonical = new Uint8Array(SPRITE_BYTES)
  const length = Math.min(SPRITE_BYTES, data.length)
  for (let index = 0; index < length; index += 1) {
    canonical[index] = (data[index] ?? 0) & 0xff
  }
  return createHash('sha256').update(canonical).digest('hex')
}

/**
 * Derive the exact pure SpriteConfiguration geometry. Sprite Y is one raster
 * line before the first visible line (`y + 1`); lines wrap modulo the frame.
 */
export function deriveSpriteConfiguration(input: SpriteGeometryInput): SpriteConfiguration {
  if (!isIntInRange(input.linesPerFrame, 1, 0xffff)) {
    throw new Error('linesPerFrame must be an integer between 1 and 65535.')
  }
  const widthPx = SPRITE_WIDTH * (input.expandX ? 2 : 1)
  const heightPx = SPRITE_HEIGHT * (input.expandY ? 2 : 1)
  const visibleLineStart = (input.y + 1) % input.linesPerFrame
  const visibleLineEnd = (visibleLineStart + heightPx - 1) % input.linesPerFrame
  return {
    x: input.x,
    y: input.y,
    pointer: input.pointer,
    dataAddress: input.dataAddress,
    expandX: input.expandX,
    expandY: input.expandY,
    multicolor: input.multicolor,
    priority: input.priority,
    enabled: input.enabled,
    widthPx,
    heightPx,
    visibleLineStart,
    visibleLineEnd,
    dataSha256: spriteDataSha256(input.data)
  }
}

/** Canonical configuration key covering every SpriteConfiguration field. */
export function spriteConfigurationKey(config: SpriteConfiguration): string {
  return JSON.stringify([
    config.x,
    config.y,
    config.pointer,
    config.dataAddress,
    config.expandX,
    config.expandY,
    config.multicolor,
    config.priority,
    config.enabled,
    config.widthPx,
    config.heightPx,
    config.visibleLineStart,
    config.visibleLineEnd,
    config.dataSha256
  ])
}

function normalizeAddressSelector(value: unknown, label: string): number {
  if (isInteger(value)) {
    if (value < 0 || value > 0xffff) {
      throw new Error(`${label} address integer must be between 0 and 65535.`)
    }
    return value
  }
  if (typeof value !== 'string') {
    throw new Error(`${label} address must be an integer or $hex/0xhex string.`)
  }
  const match = HEX_ADDRESS_PATTERN.exec(value)
  if (!match) {
    throw new Error(
      `${label} address "${value}" must be an integer 0..65535 or $xxxx/0x hex string.`
    )
  }
  return Number.parseInt(match[1] ?? '', 16)
}

function normalizePointerSelector(value: unknown, label: string): number {
  if (!isIntInRange(value, 0, 0xff)) {
    throw new Error(`${label} pointer must be an integer between 0 and 255.`)
  }
  return value
}

function normalizeDigestSelector(value: unknown, label: string): string {
  if (typeof value !== 'string' || !SHA256_PATTERN.test(value)) {
    throw new Error(`${label} dataSha256 entry must be a 64-character hex SHA-256 digest.`)
  }
  return value.toLowerCase()
}

function normalizeSelectorArray(
  value: unknown,
  label: string,
  normalize: (entry: unknown, label: string) => number | string
): Array<number | string> | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) {
    throw new Error(`${label} must be an array of at most 16 entries.`)
  }
  if (value.length > MAX_ROLE_SELECTOR_ENTRIES) {
    throw new Error(
      `${label} allows at most ${MAX_ROLE_SELECTOR_ENTRIES} entries; got ${value.length}.`
    )
  }
  if (value.length === 0) return undefined
  return value.map((entry, index) => normalize(entry, `${label}[${index}]`))
}

/** Strictly parse and normalize optional role rules for a mux policy. */
export function parseRoleRules(input: unknown, policy: SpriteMuxPolicy): RoleRule[] {
  if (!POLICIES.has(policy)) {
    throw new Error(`Unknown sprite mux policy "${String(policy)}".`)
  }
  if (input === undefined) return []
  if (!Array.isArray(input)) {
    throw new Error('roleRules must be an array when supplied; null and non-arrays are rejected.')
  }
  if (input.length > MAX_ROLE_RULES) {
    throw new Error(`roleRules supports at most ${MAX_ROLE_RULES} rules; got ${input.length}.`)
  }
  const parsed: RoleRule[] = []
  const names = new Set<string>()
  let matcherEntries = 0
  for (let index = 0; index < input.length; index += 1) {
    const raw = input[index]
    const label = `roleRules[${index}]`
    if (!isRecord(raw)) {
      throw new Error(`${label} must be an object.`)
    }
    rejectUnknownFields(raw, ROLE_KEYS, label)
    if (typeof raw.role !== 'string' || !ROLES.has(raw.role)) {
      throw new Error(`${label}.role must be "actor", "aura" or "cosmetic".`)
    }
    const role = raw.role as RoleName
    let name: string
    if (raw.name === undefined) {
      name = `rule-${index + 1}`
    } else {
      if (typeof raw.name !== 'string' || raw.name.length < 1 || raw.name.length > 48) {
        throw new Error(`${label} name must be a string of 1..48 characters.`)
      }
      name = raw.name
    }
    if (names.has(name)) {
      throw new Error(
        `${label} duplicate name "${name}"; supplied and default rule names must be unique.`
      )
    }
    names.add(name)

    let priority = 0
    if (raw.priority === undefined) {
      if (policy === 'cosmetics_demote_lowest_first') {
        throw new Error(
          `${label}.priority is required for every rule when policy is "cosmetics_demote_lowest_first".`
        )
      }
    } else {
      if (!isIntInRange(raw.priority, 0, 255)) {
        throw new Error(`${label}.priority must be an integer between 0 and 255.`)
      }
      priority = raw.priority
    }

    const addresses = normalizeSelectorArray(
      raw.addresses,
      `${label}.addresses`,
      normalizeAddressSelector
    )
    const pointers = normalizeSelectorArray(
      raw.pointers,
      `${label}.pointers`,
      normalizePointerSelector
    )
    const digestsRaw = normalizeSelectorArray(
      raw.dataSha256,
      `${label}.dataSha256`,
      normalizeDigestSelector
    )
    const dataSha256 = digestsRaw as string[] | undefined
    if (!addresses && !pointers && !dataSha256) {
      throw new Error(
        `${label} requires at least one non-empty selector array among addresses, pointers or dataSha256; empty arrays count as absent.`
      )
    }
    const entries = (addresses?.length ?? 0) + (pointers?.length ?? 0) + (dataSha256?.length ?? 0)
    matcherEntries += entries
    if (matcherEntries > MAX_ROLE_RULE_MATCHERS) {
      throw new Error(
        `roleRules allows at most ${MAX_ROLE_RULE_MATCHERS} total matcher entries across all rules and selector arrays; got ${matcherEntries}.`
      )
    }
    const normalized: RoleRule = { name, role, priority }
    if (addresses) normalized.addresses = addresses as Array<number | string>
    if (pointers) normalized.pointers = pointers as number[]
    if (dataSha256) normalized.dataSha256 = dataSha256
    parsed.push(normalized)
  }
  return parsed
}

/** Strictly validate and default sprite mux limits. */
export function validateSpriteMuxLimits(input: unknown): SpriteMuxLimits {
  if (input === undefined) return { ...DEFAULT_SPRITE_MUX_LIMITS }
  if (!isRecord(input)) {
    throw new Error(
      'limits must be a strict object when supplied; null and non-objects are rejected.'
    )
  }
  rejectUnknownFields(input, LIMIT_KEYS, 'limits')
  const maxHardwareSlotsPerLine =
    input.maxHardwareSlotsPerLine === undefined ? 8 : input.maxHardwareSlotsPerLine
  if (!isIntInRange(maxHardwareSlotsPerLine, 1, 8)) {
    throw new Error('limits.maxHardwareSlotsPerLine must be an integer between 1 and 8.')
  }
  const maxVirtualSpritesPerLine =
    input.maxVirtualSpritesPerLine === undefined ? 8 : input.maxVirtualSpritesPerLine
  if (!isIntInRange(maxVirtualSpritesPerLine, 1, 64)) {
    throw new Error('limits.maxVirtualSpritesPerLine must be an integer between 1 and 64.')
  }
  const maxSwapsPerFrame = input.maxSwapsPerFrame === undefined ? 8 : input.maxSwapsPerFrame
  if (!isIntInRange(maxSwapsPerFrame, 1, 64)) {
    throw new Error('limits.maxSwapsPerFrame must be an integer between 1 and 64.')
  }
  let maxSwapWriteSpanCycles: number | null
  if (input.maxSwapWriteSpanCycles === undefined || input.maxSwapWriteSpanCycles === null) {
    maxSwapWriteSpanCycles = null
  } else if (isIntInRange(input.maxSwapWriteSpanCycles, 1, 100_000)) {
    maxSwapWriteSpanCycles = input.maxSwapWriteSpanCycles
  } else {
    throw new Error(
      'limits.maxSwapWriteSpanCycles must be null or an integer between 1 and 100000.'
    )
  }
  const requireRolesForFullProof =
    input.requireRolesForFullProof === undefined ? false : input.requireRolesForFullProof
  if (typeof requireRolesForFullProof !== 'boolean') {
    throw new Error('limits.requireRolesForFullProof must be a boolean.')
  }
  return {
    maxHardwareSlotsPerLine,
    maxVirtualSpritesPerLine,
    maxSwapsPerFrame,
    maxSwapWriteSpanCycles,
    requireRolesForFullProof
  }
}

/** Validate the sampling plan and return the exact requested sample count. */
export function validateSamplePlan(
  frames: number,
  linesPerFrame: number,
  sampleEveryLines: number
): { samplesRequested: number } {
  if (!isIntInRange(frames, 1, MAX_SPRITE_MUX_FRAMES)) {
    throw new Error(`frames must be an integer between 1 and ${MAX_SPRITE_MUX_FRAMES}.`)
  }
  if (!isIntInRange(linesPerFrame, 2, 0xffff)) {
    throw new Error('linesPerFrame must be an integer between 2 and 65535.')
  }
  if (!isInteger(sampleEveryLines) || sampleEveryLines < 1) {
    throw new Error('sampleEveryLines must be a positive integer.')
  }
  if (sampleEveryLines > linesPerFrame - 1) {
    throw new Error(
      `sampleEveryLines must be <= linesPerFrame - 1 (${linesPerFrame - 1}); got ${sampleEveryLines}.`
    )
  }
  const samplesRequested = frames * Math.ceil(linesPerFrame / sampleEveryLines)
  if (!Number.isSafeInteger(samplesRequested)) {
    throw new Error('Sample plan count is not a safe integer.')
  }
  if (samplesRequested > MAX_SAMPLES_REQUESTED) {
    throw new Error(
      `Sample plan requests ${samplesRequested} samples, exceeding the ${MAX_SAMPLES_REQUESTED} sample cap; increase sampleEveryLines or reduce frames.`
    )
  }
  return { samplesRequested }
}

/** Validate the optional sprite slot selection: unique integers 0..7. */
export function validateSpriteSelection(input: unknown): number[] {
  if (input === undefined) return Array.from({ length: HARDWARE_SLOTS }, (_, index) => index)
  if (!Array.isArray(input)) {
    throw new Error('sprites must be an array of unique integers between 0 and 7.')
  }
  const seen = new Set<number>()
  const result: number[] = []
  for (const value of input) {
    if (!isIntInRange(value, 0, 7)) {
      throw new Error('sprites must contain only integers in 0..7.')
    }
    if (seen.has(value)) {
      throw new Error(`sprites must be unique; duplicate sprite ${value}.`)
    }
    seen.add(value)
    result.push(value)
  }
  return result
}

function effectiveRuleName(rule: RoleRule, index: number): string {
  return typeof rule.name === 'string' ? rule.name : `rule-${index + 1}`
}

function ruleMatchesConfig(rule: RoleRule, config: SpriteConfiguration): boolean {
  if (rule.addresses?.length) {
    const addresses = rule.addresses.map((entry, index) =>
      normalizeAddressSelector(entry, `rule address[${index}]`)
    )
    if (addresses.includes(config.dataAddress)) return true
  }
  if (rule.pointers?.length) {
    const pointers = rule.pointers.map((entry, index) =>
      normalizePointerSelector(entry, `rule pointer[${index}]`)
    )
    if (pointers.includes(config.pointer)) return true
  }
  if (rule.dataSha256?.length) {
    const digests = rule.dataSha256.map((entry, index) =>
      normalizeDigestSelector(entry, `rule digest[${index}]`)
    )
    if (digests.includes(config.dataSha256.toLowerCase())) return true
  }
  return false
}

export function matchRole(
  config: SpriteConfiguration,
  rules: readonly RoleRule[]
): { role: RoleName | 'unclassified'; ruleName: string | null; priority: number | null } {
  for (let index = 0; index < rules.length; index += 1) {
    const rule = rules[index] as RoleRule
    if (!ruleMatchesConfig(rule, config)) continue
    return {
      role: rule.role,
      ruleName: effectiveRuleName(rule, index),
      priority: rule.priority ?? 0
    }
  }
  return { role: 'unclassified', ruleName: null, priority: null }
}

export function computeRoleCoverage(
  configs: readonly SpriteConfiguration[],
  rules: readonly RoleRule[]
): {
  roleCoverage: RoleCoverage
  matchedConfigurations: number
  observedConfigurations: number
} {
  const observedConfigurations = configs.length
  if (observedConfigurations === 0 || rules.length === 0) {
    return { roleCoverage: 'none', matchedConfigurations: 0, observedConfigurations }
  }
  let matchedConfigurations = 0
  for (const config of configs) {
    if (matchRole(config, rules).role !== 'unclassified') matchedConfigurations += 1
  }
  if (matchedConfigurations === 0) {
    return { roleCoverage: 'none', matchedConfigurations, observedConfigurations }
  }
  return {
    roleCoverage: matchedConfigurations === observedConfigurations ? 'complete' : 'partial',
    matchedConfigurations,
    observedConfigurations
  }
}

const VIOLATION_KIND_ORDER: Record<SpriteMuxViolation['kind'], number> = {
  'hardware-slot-limit': 1,
  'virtual-demand-limit': 2,
  'swap-count-limit': 3,
  'swap-write-span-limit': 4,
  'early-overwrite': 5,
  'overlapping-range': 6,
  'line-demand-overflow': 7,
  'cosmetic-priority-violation': 8,
  'actor-aura-drop': 9,
  'unclassified-hazard': 10
}

const MUX_LIMIT_KINDS: ReadonlySet<SpriteMuxViolation['kind']> = new Set([
  'hardware-slot-limit',
  'virtual-demand-limit',
  'swap-count-limit',
  'swap-write-span-limit'
])

function compareOptionalNumber(left: number | undefined, right: number | undefined): number {
  if (left === right) return 0
  if (left === undefined) return 1
  if (right === undefined) return -1
  return left - right
}

function compareViolations(left: SpriteMuxViolation, right: SpriteMuxViolation): number {
  return (
    compareOptionalNumber(left.frame, right.frame) ||
    compareOptionalNumber(left.line, right.line) ||
    compareOptionalNumber(left.slot, right.slot) ||
    VIOLATION_KIND_ORDER[left.kind] - VIOLATION_KIND_ORDER[right.kind] ||
    left.detail.localeCompare(right.detail)
  )
}

function violationKey(violation: SpriteMuxViolation): string {
  return [
    violation.policy,
    violation.kind,
    violation.frame ?? '',
    violation.line ?? '',
    violation.slot ?? '',
    violation.detail
  ].join('|')
}

function dedupeViolations(violations: readonly SpriteMuxViolation[]): SpriteMuxViolation[] {
  const seen = new Set<string>()
  const result: SpriteMuxViolation[] = []
  for (const violation of violations) {
    const key = violationKey(violation)
    if (seen.has(key)) continue
    seen.add(key)
    result.push({ ...violation })
  }
  return result.sort(compareViolations)
}

function uniqueDrops(...lists: Array<readonly SpriteDrop[] | undefined>): SpriteDrop[] {
  const seen = new Set<string>()
  const result: SpriteDrop[] = []
  for (const list of lists) {
    for (const dropEntry of list ?? []) {
      const key = [
        dropEntry.kind,
        dropEntry.frame,
        dropEntry.line,
        dropEntry.cycle ?? '',
        dropEntry.slot ?? '',
        dropEntry.detail
      ].join('|')
      if (seen.has(key)) continue
      seen.add(key)
      result.push(dropEntry)
    }
  }
  return result
}

function dropRoleForPriority(dropEntry: SpriteDrop): SpriteConfiguration | null {
  if (dropEntry.kind === 'early-overwrite') return dropEntry.from ?? dropEntry.to
  return dropEntry.from ?? dropEntry.to
}

function policyViolation(
  policy: SpriteMuxViolation['policy'],
  kind: SpriteMuxViolation['kind'],
  detail: string,
  location: { frame?: number; line?: number; slot?: number } = {}
): SpriteMuxViolation {
  const violation: SpriteMuxViolation = { policy, kind, severity: 'fail', detail }
  if (location.frame !== undefined) violation.frame = location.frame
  if (location.line !== undefined) violation.line = location.line
  if (location.slot !== undefined) violation.slot = location.slot
  return violation
}

function dropLocation(dropEntry: SpriteDrop): {
  frame: number
  line: number
  slot?: number
} {
  const location: { frame: number; line: number; slot?: number } = {
    frame: dropEntry.frame,
    line: dropEntry.line
  }
  if (dropEntry.slot !== null) location.slot = dropEntry.slot
  return location
}

function hazardViolationsFromDrops(
  policy: SpriteMuxViolation['policy'],
  hazards: SpriteMuxDecisionInput['hazards']
): SpriteMuxViolation[] {
  const violations: SpriteMuxViolation[] = []
  for (const dropEntry of hazards.earlyOverwrite) {
    violations.push(
      policyViolation(
        policy,
        'early-overwrite',
        `${dropEntry.detail} (role ${dropEntry.role})`,
        dropLocation(dropEntry)
      )
    )
  }
  for (const dropEntry of hazards.overlappingRange) {
    violations.push(
      policyViolation(
        policy,
        'overlapping-range',
        `${dropEntry.detail} (role ${dropEntry.role})`,
        dropLocation(dropEntry)
      )
    )
  }
  const overflowIds = new Set<SpriteDrop>()
  for (const dropEntry of hazards.lineDemandOverflow) {
    overflowIds.add(dropEntry)
    violations.push(
      policyViolation(
        policy,
        'line-demand-overflow',
        `${dropEntry.detail} (role ${dropEntry.role})`,
        dropLocation(dropEntry)
      )
    )
  }
  for (const dropEntry of hazards.unclassifiedDrops) {
    if (overflowIds.has(dropEntry)) continue
    violations.push(
      policyViolation(
        policy,
        'unclassified-hazard',
        `${dropEntry.detail} (role ${dropEntry.role})`,
        dropLocation(dropEntry)
      )
    )
  }
  return violations
}

/**
 * Exact §9.2 policy decision matrix with deterministic violations and fallback.
 * `rules`/`observedConfigs` are additive analysis context used for cosmetics
 * priority retention comparisons; direct callers may alternatively supply
 * precomputed policy violations in `violations`.
 */
export function decideSpriteMux(input: SpriteMuxDecisionInput): {
  decision: SpriteMuxDecision
  scope: SpriteMuxScope
  violations: SpriteMuxViolation[]
  fallback: SpriteMuxFallback
} {
  const { policy, limits, lineComplete, exactTrace, measurementComplete, roleCoverage } = input
  const prior = input.violations.filter((violation) => violation.policy === policy)
  let decision: SpriteMuxDecision = 'INCONCLUSIVE'
  let scope: SpriteMuxScope = 'observational-only'
  const generated: SpriteMuxViolation[] = []
  let actorAuraHazard = false
  let actorAuraDrop = false
  let cosmeticPriorityViolation = false
  let unclassifiedHazard = false
  let muxLimitsViolation = false

  const hazardDrops = uniqueDrops(
    input.hazards.earlyOverwrite,
    input.hazards.overlappingRange,
    input.hazards.lineDemandOverflow,
    input.hazards.unclassifiedDrops
  )
  const allDrops = uniqueDrops(input.drops, hazardDrops)

  if (policy === 'observational') {
    decision = measurementComplete ? 'GO' : 'INCONCLUSIVE'
    scope = 'observational-only'
  } else if (policy === 'mux_limits') {
    if (!exactTrace || !measurementComplete) {
      decision = 'INCONCLUSIVE'
      scope = 'observational-only'
    } else if (limits.requireRolesForFullProof && roleCoverage !== 'complete') {
      decision = 'INCONCLUSIVE'
      scope = 'observational-only'
    } else {
      scope = roleCoverage === 'complete' ? 'role-classified' : 'observational-only'
      if (input.summary.maxHardwareSlotsUsedPerLine > limits.maxHardwareSlotsPerLine) {
        const sample = input.hardwareSlotSample
        const location: { frame?: number; line?: number } = {}
        if (sample) {
          location.frame = sample.frame
          location.line = sample.line
        }
        const where = sample ? ` at frame ${sample.frame} line ${sample.line}` : ''
        generated.push(
          policyViolation(
            'mux_limits',
            'hardware-slot-limit',
            `maxHardwareSlotsUsedPerLine ${input.summary.maxHardwareSlotsUsedPerLine} exceeds maxHardwareSlotsPerLine ${limits.maxHardwareSlotsPerLine} (${sample?.enabledSlots ?? input.summary.maxHardwareSlotsUsedPerLine} enabled slot(s)${where}).`,
            location
          )
        )
      }
      if (input.summary.maxProjectedVirtualDemandPerLine > limits.maxVirtualSpritesPerLine) {
        generated.push(
          policyViolation(
            'mux_limits',
            'virtual-demand-limit',
            `maxProjectedVirtualDemandPerLine ${input.summary.maxProjectedVirtualDemandPerLine} exceeds maxVirtualSpritesPerLine ${limits.maxVirtualSpritesPerLine}.`
          )
        )
      }
      if (input.summary.maxSwapsPerFrame > limits.maxSwapsPerFrame) {
        generated.push(
          policyViolation(
            'mux_limits',
            'swap-count-limit',
            `maxSwapsPerFrame ${input.summary.maxSwapsPerFrame} exceeds maxSwapsPerFrame ${limits.maxSwapsPerFrame}.`
          )
        )
      }
      if (
        limits.maxSwapWriteSpanCycles !== null &&
        input.summary.maxSwapWriteSpanCycles !== null &&
        input.summary.maxSwapWriteSpanCycles > limits.maxSwapWriteSpanCycles
      ) {
        generated.push(
          policyViolation(
            'mux_limits',
            'swap-write-span-limit',
            `maxSwapWriteSpanCycles ${input.summary.maxSwapWriteSpanCycles} exceeds maxSwapWriteSpanCycles ${limits.maxSwapWriteSpanCycles}.`
          )
        )
      }
      const limitPrior = prior.filter((violation) => MUX_LIMIT_KINDS.has(violation.kind))
      const combined = [...limitPrior, ...generated]
      muxLimitsViolation = combined.length > 0
      decision = combined.length > 0 ? 'NO-GO' : 'GO'
    }
  } else if (policy === 'actors_auras_never_drop') {
    if (!exactTrace || !measurementComplete) {
      decision = 'INCONCLUSIVE'
      scope = 'observational-only'
    } else if (roleCoverage !== 'complete') {
      if (limits.requireRolesForFullProof) {
        decision = 'INCONCLUSIVE'
        scope = 'observational-only'
      } else {
        scope = 'observational-only'
        const summaryEarly = input.summary.earlyOverwriteHazards > 0
        const summaryOverlap = input.summary.overlappingRangeHazards > 0
        const observable =
          hazardDrops.length > 0 ||
          summaryEarly ||
          summaryOverlap ||
          input.summary.unclassifiedDrops > 0
        decision = observable ? 'NO-GO' : 'GO'
        if (observable) actorAuraHazard = true
        generated.push(...hazardViolationsFromDrops('actors_auras_never_drop', input.hazards))
        if (summaryEarly && !generated.some((violation) => violation.kind === 'early-overwrite')) {
          generated.push(
            policyViolation(
              'actors_auras_never_drop',
              'early-overwrite',
              `Observed ${input.summary.earlyOverwriteHazards} early-overwrite hazard(s) without complete role coverage.`
            )
          )
        }
        if (
          summaryOverlap &&
          !generated.some((violation) => violation.kind === 'overlapping-range')
        ) {
          generated.push(
            policyViolation(
              'actors_auras_never_drop',
              'overlapping-range',
              `Observed ${input.summary.overlappingRangeHazards} overlapping-range hazard(s) without complete role coverage.`
            )
          )
        }
        if (
          input.summary.unclassifiedDrops > 0 &&
          !generated.some((violation) => violation.kind === 'unclassified-hazard')
        ) {
          generated.push(
            policyViolation(
              'actors_auras_never_drop',
              'unclassified-hazard',
              `Observed ${input.summary.unclassifiedDrops} unclassified drop hazard(s) without complete role coverage.`
            )
          )
        }
      }
    } else {
      scope = 'role-classified'
      const relevantHazardDrops: SpriteDrop[] = []
      for (const dropEntry of uniqueDrops(
        input.hazards.earlyOverwrite,
        input.hazards.overlappingRange,
        input.hazards.lineDemandOverflow
      )) {
        if (dropEntry.role === 'actor' || dropEntry.role === 'aura') {
          actorAuraHazard = true
          relevantHazardDrops.push(dropEntry)
        } else if (dropEntry.role === 'unclassified') {
          unclassifiedHazard = true
          relevantHazardDrops.push(dropEntry)
        }
      }
      for (const dropEntry of input.hazards.unclassifiedDrops) {
        unclassifiedHazard = true
        relevantHazardDrops.push(dropEntry)
      }
      if (input.summary.unclassifiedDrops > 0) unclassifiedHazard = true
      if (relevantHazardDrops.length > 0) {
        const relevantHazards: SpriteMuxDecisionInput['hazards'] = {
          earlyOverwrite: input.hazards.earlyOverwrite.filter((entry) =>
            relevantHazardDrops.includes(entry)
          ),
          overlappingRange: input.hazards.overlappingRange.filter((entry) =>
            relevantHazardDrops.includes(entry)
          ),
          lineDemandOverflow: input.hazards.lineDemandOverflow.filter((entry) =>
            relevantHazardDrops.includes(entry)
          ),
          unclassifiedDrops: input.hazards.unclassifiedDrops.filter((entry) =>
            relevantHazardDrops.includes(entry)
          )
        }
        generated.push(...hazardViolationsFromDrops('actors_auras_never_drop', relevantHazards))
        if (
          unclassifiedHazard &&
          !generated.some((violation) => violation.kind === 'unclassified-hazard')
        ) {
          generated.push(
            policyViolation(
              'actors_auras_never_drop',
              'unclassified-hazard',
              `Observed ${input.summary.unclassifiedDrops} unclassified drop hazard(s).`
            )
          )
        }
      } else if (input.summary.unclassifiedDrops > 0) {
        generated.push(
          policyViolation(
            'actors_auras_never_drop',
            'unclassified-hazard',
            `Observed ${input.summary.unclassifiedDrops} unclassified drop hazard(s).`
          )
        )
      }
      const combined = [...prior, ...generated]
      decision = combined.length > 0 ? 'NO-GO' : 'GO'
    }
  } else if (policy === 'cosmetics_demote_lowest_first') {
    if (!exactTrace || !measurementComplete || roleCoverage !== 'complete') {
      decision = 'INCONCLUSIVE'
      scope = 'observational-only'
    } else {
      scope = 'role-classified'
      const rules = input.rules
      if (rules && rules.length > 0) {
        const droppedConfigs: SpriteConfiguration[] = []
        for (const dropEntry of allDrops) {
          const dropTarget = dropRoleForPriority(dropEntry)
          const matched = dropTarget ? matchRole(dropTarget, rules) : null
          if (dropTarget) droppedConfigs.push(dropTarget)
          // Overlap hazards involve both configurations; both can be dropped or protected.
          if (
            dropEntry.kind === 'overlapping-range' &&
            dropEntry.to &&
            dropEntry.to !== dropTarget
          ) {
            const toMatched = matchRole(dropEntry.to, rules)
            if (toMatched.role === 'actor' || toMatched.role === 'aura') {
              actorAuraDrop = true
              generated.push(
                policyViolation(
                  'cosmetics_demote_lowest_first',
                  'actor-aura-drop',
                  `Dropped configuration in slot ${dropEntry.slot ?? 'n/a'} at frame ${dropEntry.frame} line ${dropEntry.line} is protected role ${toMatched.role}.`,
                  dropLocation(dropEntry)
                )
              )
            } else if (toMatched.role === 'unclassified') {
              unclassifiedHazard = true
              generated.push(
                policyViolation(
                  'cosmetics_demote_lowest_first',
                  'unclassified-hazard',
                  `Dropped configuration in slot ${dropEntry.slot ?? 'n/a'} at frame ${dropEntry.frame} line ${dropEntry.line} is unclassified.`,
                  dropLocation(dropEntry)
                )
              )
            }
          }
          const configRole = matched?.role ?? dropEntry.role
          if (configRole === 'actor' || configRole === 'aura') {
            actorAuraDrop = true
            generated.push(
              policyViolation(
                'cosmetics_demote_lowest_first',
                'actor-aura-drop',
                `Dropped configuration in slot ${dropEntry.slot ?? 'n/a'} at frame ${dropEntry.frame} line ${dropEntry.line} is protected role ${configRole}.`,
                dropLocation(dropEntry)
              )
            )
          } else if (configRole === 'unclassified') {
            unclassifiedHazard = true
            generated.push(
              policyViolation(
                'cosmetics_demote_lowest_first',
                'unclassified-hazard',
                `Dropped configuration in slot ${dropEntry.slot ?? 'n/a'} at frame ${dropEntry.frame} line ${dropEntry.line} is unclassified.`,
                dropLocation(dropEntry)
              )
            )
          }
        }
        const droppedKeys = new Set(droppedConfigs.map((config) => spriteConfigurationKey(config)))
        const observed = new Map<string, SpriteConfiguration>()
        for (const config of input.observedConfigs ?? []) {
          observed.set(spriteConfigurationKey(config), config)
        }
        for (const swap of input.swaps) {
          if (swap.from) observed.set(spriteConfigurationKey(swap.from), swap.from)
          observed.set(spriteConfigurationKey(swap.to), swap.to)
        }
        for (const config of droppedConfigs) {
          observed.delete(spriteConfigurationKey(config))
        }
        let minimumRetainedPriority: number | null = null
        for (const [key, config] of observed) {
          if (droppedKeys.has(key)) continue
          const matched = matchRole(config, rules)
          if (matched.priority === null) continue
          minimumRetainedPriority =
            minimumRetainedPriority === null
              ? matched.priority
              : Math.min(minimumRetainedPriority, matched.priority)
        }
        if (minimumRetainedPriority !== null) {
          for (const dropEntry of allDrops) {
            const target = dropRoleForPriority(dropEntry)
            if (!target) continue
            const matched = matchRole(target, rules)
            if (matched.priority === null) continue
            if (matched.priority > minimumRetainedPriority) {
              cosmeticPriorityViolation = true
              generated.push(
                policyViolation(
                  'cosmetics_demote_lowest_first',
                  'cosmetic-priority-violation',
                  `Dropped config priority ${matched.priority} exceeds retained priority ${minimumRetainedPriority} at frame ${dropEntry.frame} line ${dropEntry.line}.`,
                  dropLocation(dropEntry)
                )
              )
            }
          }
        }
        if (input.summary.unclassifiedDrops > 0) {
          unclassifiedHazard = true
          if (!generated.some((violation) => violation.kind === 'unclassified-hazard')) {
            generated.push(
              policyViolation(
                'cosmetics_demote_lowest_first',
                'unclassified-hazard',
                `Observed ${input.summary.unclassifiedDrops} unclassified drop hazard(s).`
              )
            )
          }
        }
      } else {
        // Without rules, rely on precomputed policy violations and explicit roles.
        for (const dropEntry of allDrops) {
          if (dropEntry.role === 'actor' || dropEntry.role === 'aura') {
            actorAuraDrop = true
            generated.push(
              policyViolation(
                'cosmetics_demote_lowest_first',
                'actor-aura-drop',
                `Dropped configuration in slot ${dropEntry.slot ?? 'n/a'} at frame ${dropEntry.frame} line ${dropEntry.line} is protected role ${dropEntry.role}.`,
                dropLocation(dropEntry)
              )
            )
          } else if (dropEntry.role === 'unclassified') {
            unclassifiedHazard = true
            generated.push(
              policyViolation(
                'cosmetics_demote_lowest_first',
                'unclassified-hazard',
                `Dropped configuration in slot ${dropEntry.slot ?? 'n/a'} at frame ${dropEntry.frame} line ${dropEntry.line} is unclassified.`,
                dropLocation(dropEntry)
              )
            )
          }
        }
        for (const violation of prior) {
          if (violation.kind === 'actor-aura-drop') actorAuraDrop = true
          if (violation.kind === 'unclassified-hazard') unclassifiedHazard = true
          if (violation.kind === 'cosmetic-priority-violation') {
            cosmeticPriorityViolation = true
          }
        }
      }
      const allViolations = dedupeViolations([...prior, ...generated])
      for (const violation of allViolations) {
        if (violation.kind === 'actor-aura-drop') actorAuraDrop = true
        if (violation.kind === 'unclassified-hazard') unclassifiedHazard = true
        if (violation.kind === 'cosmetic-priority-violation') {
          cosmeticPriorityViolation = true
        }
      }
      decision = actorAuraDrop || unclassifiedHazard || cosmeticPriorityViolation ? 'NO-GO' : 'GO'
    }
  }

  // Apply prior policy violations and generated violations for non-cosmetics paths.
  const applicablePrior =
    policy === 'mux_limits'
      ? prior.filter((violation) => MUX_LIMIT_KINDS.has(violation.kind))
      : prior
  let violations: SpriteMuxViolation[] = dedupeViolations([...applicablePrior, ...generated])
  if (policy === 'observational') violations = []

  for (const violation of violations) {
    if (
      [
        'hardware-slot-limit',
        'virtual-demand-limit',
        'swap-count-limit',
        'swap-write-span-limit'
      ].includes(violation.kind)
    ) {
      muxLimitsViolation = true
    }
    if (violation.kind === 'cosmetic-priority-violation') cosmeticPriorityViolation = true
    if (violation.kind === 'actor-aura-drop') actorAuraDrop = true
    if (violation.kind === 'unclassified-hazard') unclassifiedHazard = true
  }

  const effectiveDropRole = (dropEntry: SpriteDrop): RoleName | 'unclassified' => {
    if (policy === 'cosmetics_demote_lowest_first' && input.rules?.length) {
      const target = dropRoleForPriority(dropEntry)
      return target ? matchRole(target, input.rules).role : dropEntry.role
    }
    return dropEntry.role
  }
  for (const dropEntry of allDrops) {
    const role = effectiveDropRole(dropEntry)
    if (role === 'actor' || role === 'aura') actorAuraDrop = true
    if (role === 'unclassified' || dropEntry.kind === 'unclassified-drop') {
      unclassifiedHazard = true
    }
  }
  for (const dropEntry of uniqueDrops(
    input.hazards.earlyOverwrite,
    input.hazards.overlappingRange,
    input.hazards.lineDemandOverflow
  )) {
    const role = effectiveDropRole(dropEntry)
    if (role === 'actor' || role === 'aura') actorAuraHazard = true
    if (role === 'unclassified') unclassifiedHazard = true
  }
  if (input.summary.unclassifiedDrops > 0) unclassifiedHazard = true

  // Fallback reasons in the fixed contract order.
  const reasons: string[] = []
  if (!measurementComplete) reasons.push('measurement-incomplete')
  if (!lineComplete) reasons.push('line-sampling-incomplete')
  if (!exactTrace) reasons.push('write-trace-incomplete')
  if (input.traceTruncated === true) reasons.push('write-trace-truncated')
  if (input.pointerTrackingStale === true) reasons.push('pointer-tracking-stale')
  if (policy !== 'observational' && roleCoverage === 'none') reasons.push('role-coverage-none')
  if (policy !== 'observational' && roleCoverage === 'partial') {
    reasons.push('role-coverage-partial')
  }
  if (
    limits.requireRolesForFullProof &&
    roleCoverage !== 'complete' &&
    (policy === 'mux_limits' || policy === 'actors_auras_never_drop')
  ) {
    reasons.push('require-roles-for-full-proof')
  }
  if (actorAuraHazard) reasons.push('actor-aura-hazard')
  if (actorAuraDrop) reasons.push('actor-aura-drop')
  if (muxLimitsViolation) reasons.push('mux-limits-violation')
  if (cosmeticPriorityViolation) reasons.push('cosmetic-priority-violation')
  if (unclassifiedHazard) reasons.push('unclassified-hazard')
  if (scope === 'observational-only') reasons.push('observational-only')

  let recommendation: SpriteMuxFallback['recommendation']
  if (!measurementComplete || !exactTrace) {
    recommendation = 'inspect-incomplete-measurement'
  } else if (
    decision === 'NO-GO' &&
    policy === 'cosmetics_demote_lowest_first' &&
    cosmeticPriorityViolation
  ) {
    recommendation = 'fix-cosmetic-priority'
  } else if (
    (decision === 'NO-GO' &&
      (actorAuraHazard ||
        actorAuraDrop ||
        muxLimitsViolation ||
        unclassifiedHazard ||
        policy === 'actors_auras_never_drop')) ||
    (decision === 'INCONCLUSIVE' && policy !== 'observational' && roleCoverage !== 'complete')
  ) {
    recommendation = 'disable-mux-for-protected-roles'
  } else {
    recommendation = 'none'
  }

  return {
    decision,
    scope,
    violations: violations.sort(compareViolations),
    fallback: {
      recommended: recommendation !== 'none',
      reasons,
      recommendation
    }
  }
}

function normalizeConfigDataSha(
  config: SpriteConfiguration,
  spriteData: Readonly<Record<number, Uint8Array>>
): SpriteConfiguration {
  const data = spriteData[config.dataAddress]
  const dataSha256 = data ? spriteDataSha256(data) : config.dataSha256.toLowerCase()
  return {
    x: config.x,
    y: config.y,
    pointer: config.pointer,
    dataAddress: config.dataAddress,
    expandX: config.expandX,
    expandY: config.expandY,
    multicolor: config.multicolor,
    priority: config.priority,
    enabled: config.enabled,
    widthPx: config.widthPx,
    heightPx: config.heightPx,
    visibleLineStart: config.visibleLineStart,
    visibleLineEnd: config.visibleLineEnd,
    dataSha256
  }
}

function isBadlineEligibleLine(line: number, linesPerFrame: number): boolean {
  return (
    Number.isInteger(line) &&
    line >= 0 &&
    line < linesPerFrame &&
    line >= BADLINE_START &&
    line <= BADLINE_END &&
    (line & 7) === 0
  )
}

function cycleCoordinate(event: SpriteRegisterWrite, linesPerFrame: number): number {
  return (
    event.frame * linesPerFrame * CYCLES_PER_LINE_ESTIMATE +
    event.line * CYCLES_PER_LINE_ESTIMATE +
    event.cycle
  )
}

function compareWriteOrder(left: SpriteRegisterWrite, right: SpriteRegisterWrite): number {
  return (
    left.frame - right.frame ||
    left.line - right.line ||
    left.cycle - right.cycle ||
    left.seq - right.seq
  )
}

function comparePosition(
  left: { frame: number; line: number; cycle: number },
  right: { frame: number; line: number; cycle: number }
): number {
  return left.frame - right.frame || left.line - right.line || left.cycle - right.cycle
}

function parseRegister(register: string): { slot: number | 'all' | null; staleBase: boolean } {
  const trimmed = register.trim()
  const pointerMatch = POINTER_REGISTER_PATTERN.exec(trimmed)
  if (pointerMatch) {
    return { slot: Number.parseInt(pointerMatch[1] ?? '0', 10), staleBase: false }
  }
  let hex: string | undefined
  if (trimmed.startsWith('$')) hex = trimmed.slice(1)
  else if (/^0x/i.test(trimmed)) hex = trimmed.slice(2)
  else if (/^[0-9a-f]{4}$/i.test(trimmed)) hex = trimmed
  if (!hex || !/^[0-9a-f]{1,4}$/i.test(hex)) return { slot: null, staleBase: false }
  const address = Number.parseInt(hex, 16)
  if (address >= 0xd000 && address <= 0xd00f) {
    return { slot: Math.floor((address - 0xd000) / 2), staleBase: false }
  }
  if (address === 0xd010) return { slot: 'all', staleBase: false }
  if (address === 0xd015 || address === 0xd017) return { slot: 'all', staleBase: false }
  if (address === 0xd01b || address === 0xd01c || address === 0xd01d) {
    return { slot: 'all', staleBase: false }
  }
  if (address === 0xd018 || address === 0xdd00) return { slot: 'all', staleBase: true }
  return { slot: null, staleBase: false }
}

function registerAffectsSlot(register: string, slot: number): boolean {
  const parsed = parseRegister(register)
  return parsed.slot === 'all' || parsed.slot === slot
}

function compareDropOrder(left: SpriteDrop, right: SpriteDrop): number {
  const cycleLeft = left.cycle ?? -1
  const cycleRight = right.cycle ?? -1
  const slotLeft = left.slot ?? -1
  const slotRight = right.slot ?? -1
  return (
    left.frame - right.frame ||
    left.line - right.line ||
    cycleLeft - cycleRight ||
    slotLeft - slotRight ||
    left.kind.localeCompare(right.kind) ||
    left.detail.localeCompare(right.detail)
  )
}

function compareSwapOrder(left: SpriteSwap, right: SpriteSwap): number {
  return (
    left.frame - right.frame ||
    left.line - right.line ||
    left.cycle - right.cycle ||
    left.slot - right.slot ||
    spriteConfigurationKey(left.to).localeCompare(spriteConfigurationKey(right.to))
  )
}

interface InternalSwap extends SpriteSwap {
  sampleFrame: number
  sampleLine: number
  spanCycles: number | null
  eventLine: number | null
  eventCycle: number | null
}

type InternalDrop = SpriteDrop

function configRoleInvolving(
  primary: SpriteConfiguration | null,
  secondary: SpriteConfiguration | null,
  rules: readonly RoleRule[]
): RoleName | 'unclassified' {
  if (primary && secondary) {
    const first = matchRole(primary, rules).role
    if (first === 'actor' || first === 'aura') return first
    const second = matchRole(secondary, rules).role
    if (second === 'actor' || second === 'aura') return second
    if (first !== 'unclassified') return first
    if (second !== 'unclassified') return second
    return 'unclassified'
  }
  const only = primary ?? secondary
  return only ? matchRole(only, rules).role : 'unclassified'
}

function lineInVisibleRange(
  config: SpriteConfiguration,
  line: number,
  linesPerFrame: number
): boolean {
  const start = ((config.visibleLineStart % linesPerFrame) + linesPerFrame) % linesPerFrame
  const end = ((config.visibleLineEnd % linesPerFrame) + linesPerFrame) % linesPerFrame
  if (start <= end) return line >= start && line <= end
  return line >= start || line <= end
}

function rangeOverlaps(
  left: SpriteConfiguration,
  right: SpriteConfiguration,
  linesPerFrame: number
): boolean {
  for (let line = 0; line < linesPerFrame; line += 1) {
    if (
      lineInVisibleRange(left, line, linesPerFrame) &&
      lineInVisibleRange(right, line, linesPerFrame)
    ) {
      return true
    }
  }
  return false
}

function firstOverlappingLine(
  left: SpriteConfiguration,
  right: SpriteConfiguration,
  linesPerFrame: number
): number {
  for (let line = 0; line < linesPerFrame; line += 1) {
    if (
      lineInVisibleRange(left, line, linesPerFrame) &&
      lineInVisibleRange(right, line, linesPerFrame)
    ) {
      return line
    }
  }
  return 0
}

export function analyzeSpriteTimeline(input: {
  samples: readonly SpriteLineSample[]
  writeEvents: readonly SpriteRegisterWrite[]
  frames: number
  linesPerFrame: number
  sampleEveryLines: number
  spriteData: Readonly<Record<number, Uint8Array>>
  rules: readonly RoleRule[]
  policy: SpriteMuxPolicy
  limits: SpriteMuxLimits
  includePerLine: boolean
  maxWriteEvents: number
  /** Additive analysis seam: infer capture from write events when omitted. */
  captureSpriteWrites?: boolean
}): SpriteMuxTimelineResult {
  if (!POLICIES.has(input.policy)) {
    throw new Error(`Unknown sprite mux policy "${String(input.policy)}".`)
  }
  const { samplesRequested } = validateSamplePlan(
    input.frames,
    input.linesPerFrame,
    input.sampleEveryLines
  )
  if (!isIntInRange(input.maxWriteEvents, 1, 50_000)) {
    throw new Error('maxWriteEvents must be an integer between 1 and 50000.')
  }
  const limits = validateSpriteMuxLimits(input.limits)
  const linesPerFrame = input.linesPerFrame
  const sampledLinesPerFrame = Math.ceil(linesPerFrame / input.sampleEveryLines)
  const requestedLineSet = new Set<number>()
  for (let index = 0; index < sampledLinesPerFrame; index += 1) {
    requestedLineSet.add(index * input.sampleEveryLines)
  }

  interface CollectedSample {
    frame: number
    line: number
    pointerBaseChanged: boolean
    slots: Map<number, SpriteConfiguration>
  }
  const collectedMap = new Map<string, CollectedSample>()
  let duplicateStops = 0
  for (const rawSample of input.samples) {
    const frame = rawSample.frame
    const line = rawSample.line
    if (
      !isIntInRange(frame, 0, input.frames - 1) ||
      !isInteger(line) ||
      !requestedLineSet.has(line)
    ) {
      continue
    }
    const key = `${frame}:${line}`
    if (collectedMap.has(key)) {
      duplicateStops += 1
      continue
    }
    const slots = new Map<number, SpriteConfiguration>()
    for (const slotEntry of rawSample.slots) {
      if (!isIntInRange(slotEntry.slot, 0, HARDWARE_SLOTS - 1)) continue
      if (slots.has(slotEntry.slot)) continue
      slots.set(slotEntry.slot, normalizeConfigDataSha(slotEntry, input.spriteData))
    }
    collectedMap.set(key, {
      frame,
      line,
      pointerBaseChanged: rawSample.pointerBaseChanged === true,
      slots
    })
  }
  const collectedSamples = [...collectedMap.values()].sort(
    (left, right) => left.frame - right.frame || left.line - right.line
  )
  const samplesCollected = collectedSamples.length
  const missedStops = samplesRequested - samplesCollected
  const lineComplete = samplesCollected === samplesRequested
  const sampledPointKeys = new Set(collectedSamples.map((entry) => `${entry.frame}:${entry.line}`))

  const rawWrites = [...input.writeEvents].sort(compareWriteOrder)
  const truncated = rawWrites.length > input.maxWriteEvents
  const storedWrites = rawWrites.slice(0, input.maxWriteEvents)
  const captureSpriteWrites = input.captureSpriteWrites ?? rawWrites.length > 0
  const pointerTrackingStale =
    collectedSamples.some((entry) => entry.pointerBaseChanged) ||
    rawWrites.some((entry) => parseRegister(entry.register).staleBase)
  const writeTrace = {
    armed: captureSpriteWrites ? 32 : 0,
    events: storedWrites.length,
    complete: captureSpriteWrites && !truncated && !pointerTrackingStale,
    truncated,
    pointerTracking: (pointerTrackingStale ? 'screen-base-changed' : 'current-screen-address') as
      'current-screen-address' | 'screen-base-changed'
  }
  const exactTrace = captureSpriteWrites && writeTrace.complete
  const measurementComplete =
    lineComplete && (captureSpriteWrites === false || writeTrace.complete === true)

  let maxEnabledPerSample = 0
  let maxHardwareSlotsUsedPerLine = 0
  let hardwareSlotLocation: { frame: number; line: number; enabledSlots: number } | undefined
  const sampleEnabledSlots = new Map<string, number[]>()
  for (const collected of collectedSamples) {
    const enabledSlots = [...collected.slots.entries()]
      .filter(([, config]) => config.enabled)
      .map(([slot]) => slot)
      .sort((left, right) => left - right)
    sampleEnabledSlots.set(`${collected.frame}:${collected.line}`, enabledSlots)
    const count = enabledSlots.length
    if (count > maxEnabledPerSample) maxEnabledPerSample = count
    if (count > maxHardwareSlotsUsedPerLine) {
      maxHardwareSlotsUsedPerLine = count
      hardwareSlotLocation = {
        frame: collected.frame,
        line: collected.line,
        enabledSlots: count
      }
    }
  }

  const observedConfigMap = new Map<string, SpriteConfiguration>()
  for (const collected of collectedSamples) {
    for (const config of collected.slots.values()) {
      observedConfigMap.set(spriteConfigurationKey(config), config)
    }
  }
  const observedConfigs = [...observedConfigMap.values()]
  const coverageResult = computeRoleCoverage(observedConfigs, input.rules)
  const roleCoverage = coverageResult.roleCoverage

  // Detect configuration swaps per slot from consecutive collected samples.
  const internalSwaps: InternalSwap[] = []
  const previousSlots = new Map<number, SpriteConfiguration>()
  let previousSample: CollectedSample | null = null
  const allWrites = storedWrites
  for (const current of collectedSamples) {
    if (previousSample !== null) {
      for (let slot = 0; slot < HARDWARE_SLOTS; slot += 1) {
        const previous = previousSlots.get(slot)
        const next = current.slots.get(slot)
        if (!next) continue
        const changed =
          !previous || spriteConfigurationKey(previous) !== spriteConfigurationKey(next)
        if (!changed) continue
        let swapLine = current.line
        let swapCycle = 0
        let swapFrame = current.frame
        let pc: number | null = null
        let spanCycles: number | null = null
        let eventLine: number | null = null
        let eventCycle: number | null = null
        let matchedExact = false
        if (exactTrace) {
          const previousPos = {
            frame: previousSample.frame,
            line: previousSample.line,
            cycle: 0
          }
          const currentPos = { frame: current.frame, line: current.line, cycle: 0 }
          const interval = allWrites.filter(
            (event) =>
              comparePosition(event, previousPos) > 0 && comparePosition(event, currentPos) <= 0
          )
          const relevant = interval.filter((event) => registerAffectsSlot(event.register, slot))
          if (relevant.length > 0) {
            const first = relevant[0] as SpriteRegisterWrite
            const last = relevant[relevant.length - 1] as SpriteRegisterWrite
            swapFrame = last.frame
            swapLine = last.line
            swapCycle = last.cycle
            pc = last.pc
            spanCycles =
              cycleCoordinate(last, linesPerFrame) - cycleCoordinate(first, linesPerFrame)
            eventLine = last.line
            eventCycle = last.cycle
            matchedExact = true
          }
        }
        const role = matchRole(next, input.rules).role
        internalSwaps.push({
          seq: 0,
          frame: swapFrame,
          line: swapLine,
          cycle: swapCycle,
          slot,
          from: previous ?? null,
          to: next,
          role,
          pc,
          coarse: !matchedExact,
          sampleFrame: current.frame,
          sampleLine: current.line,
          spanCycles,
          eventLine,
          eventCycle
        })
      }
    }
    previousSlots.clear()
    for (const [slot, config] of current.slots) previousSlots.set(slot, config)
    previousSample = current
  }
  internalSwaps.sort(compareSwapOrder)
  internalSwaps.forEach((swap, index) => {
    swap.seq = index + 1
  })
  const swaps: SpriteSwap[] = internalSwaps.map((swap) => ({
    seq: swap.seq,
    frame: swap.frame,
    line: swap.line,
    cycle: swap.cycle,
    slot: swap.slot,
    from: swap.from,
    to: swap.to,
    role: swap.role,
    pc: swap.pc,
    coarse: swap.coarse
  }))

  // Derive early-overwrite and overlapping-range hazards.
  const rawDrops: InternalDrop[] = []
  for (const swap of internalSwaps) {
    const from = swap.from
    const to = swap.to
    if (!from || !from.enabled) continue
    if (
      lineInVisibleRange(from, swap.line, linesPerFrame) &&
      from.visibleLineEnd !== swap.line &&
      visibleEndAfterLine(from, swap.line, linesPerFrame)
    ) {
      const remaining = remainingLinesAfter(from, swap.line, linesPerFrame)
      if (remaining > 0) {
        rawDrops.push({
          seq: 0,
          kind: 'early-overwrite',
          frame: swap.frame,
          line: swap.line,
          cycle: swap.cycle,
          slot: swap.slot,
          role: matchRole(from, input.rules).role,
          remainingLines: remaining,
          from,
          to,
          detail: `Slot ${swap.slot} replaced a visible configuration at frame ${swap.frame} line ${swap.line} with ${remaining} visible line(s) remaining.`
        })
      }
    }
  }

  const observedByFrameSlot = new Map<string, Map<string, SpriteConfiguration>>()
  const registerObserved = (frame: number, slot: number, config: SpriteConfiguration): void => {
    if (!config.enabled) return
    const key = `${frame}:${slot}`
    let map = observedByFrameSlot.get(key)
    if (!map) {
      map = new Map()
      observedByFrameSlot.set(key, map)
    }
    map.set(spriteConfigurationKey(config), config)
  }
  for (const collected of collectedSamples) {
    for (const [slot, config] of collected.slots) {
      registerObserved(collected.frame, slot, config)
    }
  }
  for (const swap of internalSwaps) {
    if (swap.from) registerObserved(swap.frame, swap.slot, swap.from)
    registerObserved(swap.frame, swap.slot, swap.to)
  }
  for (const frame of Array.from({ length: input.frames }, (_, index) => index)) {
    for (let slot = 0; slot < HARDWARE_SLOTS; slot += 1) {
      const configs = observedByFrameSlot.get(`${frame}:${slot}`)
      if (!configs || configs.size < 2) continue
      const sorted = [...configs.values()].sort((left, right) => {
        const startDelta =
          left.visibleLineStart - right.visibleLineStart ||
          left.visibleLineEnd - right.visibleLineEnd
        if (startDelta !== 0) return startDelta
        return spriteConfigurationKey(left).localeCompare(spriteConfigurationKey(right))
      })
      for (let leftIndex = 0; leftIndex < sorted.length; leftIndex += 1) {
        for (let rightIndex = leftIndex + 1; rightIndex < sorted.length; rightIndex += 1) {
          const left = sorted[leftIndex] as SpriteConfiguration
          const right = sorted[rightIndex] as SpriteConfiguration
          if (!rangeOverlaps(left, right, linesPerFrame)) continue
          const line = firstOverlappingLine(left, right, linesPerFrame)
          const role = configRoleInvolving(left, right, input.rules)
          rawDrops.push({
            seq: 0,
            kind: 'overlapping-range',
            frame,
            line,
            cycle: null,
            slot,
            role,
            remainingLines: null,
            from: left,
            to: right,
            detail: `Slot ${slot} has distinct configurations with overlapping visible line ranges in frame ${frame} (first overlap at line ${line}).`
          })
        }
      }
    }
  }

  // Per-frame projected virtual demand, overflow drops, perLine rows and DMA estimates.
  let maxProjectedVirtualDemandPerLine = 0
  const perLineRows: NonNullable<SpriteMuxTimelineResult['perLine']> = []
  const swapsByFrameLine = new Map<string, number>()
  for (const swap of internalSwaps) {
    const key = `${swap.frame}:${swap.line}`
    swapsByFrameLine.set(key, (swapsByFrameLine.get(key) ?? 0) + 1)
  }
  const spriteDmaEstimateByFrame = new Map<number, number>()
  for (let frame = 0; frame < input.frames; frame += 1) {
    const frameConfigs: Array<{ slot: number; config: SpriteConfiguration; identity: string }> = []
    for (let slot = 0; slot < HARDWARE_SLOTS; slot += 1) {
      const configs = observedByFrameSlot.get(`${frame}:${slot}`)
      if (!configs) continue
      for (const config of configs.values()) {
        const matched = matchRole(config, input.rules)
        const identity =
          roleCoverage === 'complete' && matched.role !== 'unclassified'
            ? `${matched.role}:${matched.ruleName ?? ''}`
            : `slot:${slot}:${spriteConfigurationKey(config)}`
        frameConfigs.push({ slot, config, identity })
      }
    }
    frameConfigs.sort(
      (left, right) =>
        left.slot - right.slot ||
        spriteConfigurationKey(left.config).localeCompare(spriteConfigurationKey(right.config))
    )
    const frameSamples = collectedSamples.filter((entry) => entry.frame === frame)
    let frameDma = 0
    let currentSampleIndex = -1
    for (let line = 0; line < linesPerFrame; line += 1) {
      while (
        currentSampleIndex + 1 < frameSamples.length &&
        (frameSamples[currentSampleIndex + 1] as CollectedSample).line <= line
      ) {
        currentSampleIndex += 1
      }
      const intersecting = frameConfigs.filter((entry) =>
        lineInVisibleRange(entry.config, line, linesPerFrame)
      )
      const identityMap = new Map<string, { slot: number; config: SpriteConfiguration }>()
      for (const entry of intersecting) {
        if (!identityMap.has(entry.identity)) {
          identityMap.set(entry.identity, { slot: entry.slot, config: entry.config })
        }
      }
      const demand = identityMap.size
      if (demand > maxProjectedVirtualDemandPerLine) {
        maxProjectedVirtualDemandPerLine = demand
      }
      if (demand > limits.maxVirtualSpritesPerLine) {
        const entries = [...identityMap.values()]
        let participantRole: RoleName | 'unclassified' = 'unclassified'
        if (roleCoverage === 'complete') {
          const roles = intersecting.map((entry) => matchRole(entry.config, input.rules).role)
          if (roles.includes('actor')) participantRole = 'actor'
          else if (roles.includes('aura')) participantRole = 'aura'
          else if (roles.includes('cosmetic')) participantRole = 'cosmetic'
        }
        for (let index = limits.maxVirtualSpritesPerLine; index < entries.length; index += 1) {
          const excess = entries[index] as { slot: number; config: SpriteConfiguration }
          const role = roleCoverage === 'complete' ? participantRole : 'unclassified'
          const kind = roleCoverage === 'complete' ? 'line-demand-overflow' : 'unclassified-drop'
          rawDrops.push({
            seq: 0,
            kind,
            frame,
            line,
            cycle: null,
            slot: excess.slot,
            role,
            remainingLines: null,
            from: excess.config,
            to: null,
            detail: `Projected virtual demand ${demand} exceeds maxVirtualSpritesPerLine ${limits.maxVirtualSpritesPerLine} at frame ${frame} line ${line}; dropped configuration in slot ${excess.slot}.`
          })
        }
      }
      const activeHardware = new Set(intersecting.map((entry) => entry.slot)).size
      frameDma += activeHardware > 0 ? 2 * activeHardware + 2 : 0
      if (input.includePerLine && perLineRows.length < MAX_PER_LINE_ROWS) {
        const key = `${frame}:${line}`
        const sampled = sampledPointKeys.has(key)
        const activeSample =
          currentSampleIndex >= 0 ? (frameSamples[currentSampleIndex] as CollectedSample) : null
        let slots: number[] = []
        if (sampled) {
          slots = sampleEnabledSlots.get(key) ?? []
        } else if (activeSample) {
          slots = sampleEnabledSlots.get(`${activeSample.frame}:${activeSample.line}`) ?? []
        }
        perLineRows.push({
          frame,
          line,
          enabled: slots.length,
          slots: [...slots],
          swaps: swapsByFrameLine.get(key) ?? 0,
          sampled,
          derived: !sampled
        })
      }
    }
    spriteDmaEstimateByFrame.set(frame, frameDma)
  }

  rawDrops.sort(compareDropOrder)
  rawDrops.forEach((dropEntry, index) => {
    dropEntry.seq = index + 1
  })
  const drops: SpriteDrop[] = rawDrops.map((entry) => ({ ...entry }))

  const hazards = {
    earlyOverwrite: drops.filter((entry) => entry.kind === 'early-overwrite'),
    overlappingRange: drops.filter((entry) => entry.kind === 'overlapping-range'),
    lineDemandOverflow: drops.filter(
      (entry) => entry.kind === 'line-demand-overflow' || entry.kind === 'unclassified-drop'
    ),
    unclassifiedDrops: drops.filter((entry) => entry.kind === 'unclassified-drop')
  }

  // Swap timing drift estimates compare exact write timing with the sampled line.
  let eventsCompared = 0
  let maxLineDelta = 0
  let maxCycleDelta = 0
  for (const swap of internalSwaps) {
    if (swap.eventLine === null || swap.eventCycle === null) continue
    eventsCompared += 1
    const lineDelta = Math.abs(
      swap.frame * linesPerFrame +
        swap.eventLine -
        (swap.sampleFrame * linesPerFrame + swap.sampleLine)
    )
    const cycleDelta = Math.abs(swap.eventCycle)
    if (lineDelta > maxLineDelta) maxLineDelta = lineDelta
    if (cycleDelta > maxCycleDelta) maxCycleDelta = cycleDelta
  }

  const earlyOverwriteHazards = hazards.earlyOverwrite.length
  const overlappingRangeHazards = hazards.overlappingRange.length
  const unclassifiedDrops = drops.filter(
    (entry) => entry.role === 'unclassified' || entry.kind === 'unclassified-drop'
  ).length
  const totalSwaps = internalSwaps.length
  const swapsPerFrameCount = new Map<number, number>()
  for (const swap of internalSwaps) {
    swapsPerFrameCount.set(swap.frame, (swapsPerFrameCount.get(swap.frame) ?? 0) + 1)
  }
  let maxSwapsPerFrame = 0
  for (const count of swapsPerFrameCount.values()) {
    if (count > maxSwapsPerFrame) maxSwapsPerFrame = count
  }
  let maxSwapWriteSpanCycles: number | null = null
  for (const swap of internalSwaps) {
    if (swap.spanCycles === null) continue
    maxSwapWriteSpanCycles =
      maxSwapWriteSpanCycles === null
        ? swap.spanCycles
        : Math.max(maxSwapWriteSpanCycles, swap.spanCycles)
  }

  let badlineEligibleLines = 0
  for (let frame = 0; frame < input.frames; frame += 1) {
    for (let line = 0; line < linesPerFrame; line += 1) {
      if (isBadlineEligibleLine(line, linesPerFrame)) badlineEligibleLines += 1
    }
  }
  const swapsOnBadlineEligibleLines = internalSwaps.filter((swap) =>
    isBadlineEligibleLine(swap.line, linesPerFrame)
  ).length

  const summary: SpriteMuxTimelineResult['summary'] = {
    maxEnabledPerSample,
    maxHardwareSlotsUsedPerLine,
    maxProjectedVirtualDemandPerLine,
    totalSwaps,
    maxSwapsPerFrame,
    maxSwapWriteSpanCycles,
    swapTimingDrift: {
      eventsCompared,
      maxLineDelta,
      maxCycleDelta
    },
    badlineEligibleLines,
    swapsOnBadlineEligibleLines,
    earlyOverwriteHazards,
    overlappingRangeHazards,
    unclassifiedDrops
  }

  const perFrame: SpriteMuxTimelineResult['perFrame'] = []
  for (let frame = 0; frame < input.frames; frame += 1) {
    const frameSamples = collectedSamples.filter((entry) => entry.frame === frame)
    const frameSwaps = internalSwaps.filter((swap) => swap.frame === frame)
    frameSwaps.sort((left, right) => left.line - right.line || left.cycle - right.cycle)
    const firstSwap = frameSwaps[0]
      ? { line: frameSwaps[0].line, cycle: frameSwaps[0].cycle }
      : null
    const lastSwap = frameSwaps.length
      ? {
          line: frameSwaps[frameSwaps.length - 1]!.line,
          cycle: frameSwaps[frameSwaps.length - 1]!.cycle
        }
      : null
    let frameMaxEnabled = 0
    for (const entry of frameSamples) {
      const count = sampleEnabledSlots.get(`${entry.frame}:${entry.line}`)?.length ?? 0
      if (count > frameMaxEnabled) frameMaxEnabled = count
    }
    let frameSpan: number | null = null
    for (const swap of frameSwaps) {
      if (swap.spanCycles === null) continue
      frameSpan = frameSpan === null ? swap.spanCycles : Math.max(frameSpan, swap.spanCycles)
    }
    perFrame.push({
      frame,
      samples: frameSamples.length,
      maxEnabled: frameMaxEnabled,
      swaps: frameSwaps.length,
      firstSwap,
      lastSwap,
      swapWriteSpanCycles: frameSpan,
      earlyOverwrites: drops.filter(
        (entry) => entry.frame === frame && entry.kind === 'early-overwrite'
      ).length,
      overlappingRanges: drops.filter(
        (entry) => entry.frame === frame && entry.kind === 'overlapping-range'
      ).length,
      badlineEligible: Array.from({ length: linesPerFrame }, (_, line) => line).some((line) =>
        isBadlineEligibleLine(line, linesPerFrame)
      ),
      spriteDmaEstimate: spriteDmaEstimateByFrame.get(frame) ?? 0
    })
  }

  const limitations: string[] = []
  limitations.push(
    'badlineEligibleLines, swapsOnBadlineEligibleLines, swapTimingDrift and spriteDmaEstimate are estimates derived from sampled sprite configurations and standard VIC-II timing (yscroll=0 badline assumption); they are not measured CPU cycle steals.'
  )
  if (input.sampleEveryLines > 1) {
    limitations.push(
      `Line sampling observes lines every ${input.sampleEveryLines} raster line(s); mid-line changes are only refined by the write trace.`
    )
  }
  if (!captureSpriteWrites) {
    limitations.push(
      'No sprite write trace events were supplied; swaps are line-sampled with coarse timing.'
    )
  }
  if (truncated) {
    limitations.push(
      `Write trace reached maxWriteEvents ${input.maxWriteEvents}; additional sprite register writes were truncated.`
    )
  }
  if (pointerTrackingStale) {
    limitations.push(
      'A write to $d018/$dd00 or pointerBaseChanged marked the screen base stale; pointer watchpoints were not re-armed and pointerTracking is screen-base-changed.'
    )
  }

  const decision = decideSpriteMux({
    policy: input.policy,
    limits,
    lineComplete,
    exactTrace,
    measurementComplete,
    roleCoverage,
    summary,
    hazards,
    swaps,
    drops,
    violations: [],
    rules: input.rules,
    traceTruncated: truncated,
    pointerTrackingStale,
    hardwareSlotSample: hardwareSlotLocation,
    observedConfigs
  })

  const allViolations = decision.violations
  const storedSwaps = swaps.slice(0, MAX_STORED_SWAPS)
  const storedDrops = drops.slice(0, MAX_STORED_DROPS)
  const storedViolations = allViolations.slice(0, MAX_STORED_VIOLATIONS)
  const totalLines = input.frames * linesPerFrame
  const storedPerLine = input.includePerLine ? perLineRows.slice(0, MAX_PER_LINE_ROWS) : undefined
  const omittedLines = input.includePerLine
    ? Math.max(0, totalLines - (storedPerLine?.length ?? 0))
    : 0

  const result: SpriteMuxTimelineResult = {
    measurement: {
      method: 'line-sampling+sprite-write-trace',
      samplesRequested,
      samplesCollected,
      missedStops,
      duplicateStops,
      complete: measurementComplete,
      writeTrace,
      limitations
    },
    policy: input.policy,
    decision: decision.decision,
    scope: decision.scope,
    roleCoverage,
    limits,
    summary,
    perFrame,
    ...(storedPerLine !== undefined ? { perLine: storedPerLine } : {}),
    swaps: storedSwaps,
    drops: storedDrops,
    violations: storedViolations,
    totals: {
      violations: allViolations.length,
      storedViolations: storedViolations.length,
      omittedViolations: allViolations.length - storedViolations.length,
      totalSwaps,
      storedSwaps: storedSwaps.length,
      omittedSwaps: totalSwaps - storedSwaps.length,
      totalDrops: drops.length,
      storedDrops: storedDrops.length,
      omittedDrops: drops.length - storedDrops.length,
      omittedLines
    },
    fallback: decision.fallback
  }
  return result
}

function visibleEndAfterLine(
  config: SpriteConfiguration,
  line: number,
  linesPerFrame: number
): boolean {
  let current = line
  for (let step = 0; step < linesPerFrame; step += 1) {
    if (current === config.visibleLineEnd) return false
    current = (current + 1) % linesPerFrame
    if (current === line) break
    if (current === config.visibleLineEnd) return true
  }
  return false
}

function remainingLinesAfter(
  config: SpriteConfiguration,
  line: number,
  linesPerFrame: number
): number {
  let remaining = 0
  let current = line
  for (let step = 0; step < linesPerFrame; step += 1) {
    if (current === config.visibleLineEnd) break
    remaining += 1
    current = (current + 1) % linesPerFrame
    if (current === line) break
  }
  return remaining
}

export function defaultSpriteMuxLimits(): SpriteMuxLimits {
  return { ...DEFAULT_SPRITE_MUX_LIMITS }
}
