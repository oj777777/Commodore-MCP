// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod'
import { validateLexicalEntryPath } from './entryPath'

export type MachineId = 'c64' | 'c128' | 'vic20' | 'pet' | 'plus4'
export type ToolchainId = '64tass' | 'kickass' | 'acme'
export type ProblemSeverity = 'error' | 'warning' | 'note'

export type GameTickContract =
  | { kind: 'pc'; symbol?: string; address?: number }
  | {
      kind: 'memoryWrite'
      address: number
      endAddress?: number
      value?: number
      mask?: number
    }

export type FrameBudgetMarker = GameTickContract

export interface ActiveSubsystemSpec {
  name: string
  start: FrameBudgetMarker
  end: FrameBudgetMarker
  budgetCycles?: number
  budgetMetric?: 'inclusive' | 'exclusive'
}

export interface ActiveBudgetSpec {
  name: string
  cycles: number
}

export interface ActiveFrameBudgetConfig {
  mode?: 'period' | 'active'
  subsystems: ActiveSubsystemSpec[]
  budgets: ActiveBudgetSpec[]
  includeVicDmaEstimate?: boolean
}

export interface FrameBudgetConfig {
  marker?: FrameBudgetMarker
  mode?: 'period' | 'active'
  active?: {
    subsystems: ActiveSubsystemSpec[]
    budgets: ActiveBudgetSpec[]
    includeVicDmaEstimate?: boolean
  }
}

export interface TestingConfig {
  gameTick?: GameTickContract
  frameBudget?: FrameBudgetConfig
}

export type RunEntry =
  | { kind: 'label'; label: string }
  | { kind: 'address'; address: number }

export type EntrySource =
  | 'explicit-address'
  | 'explicit-label'
  | 'main'
  | 'basic-sys'
  | 'first-label'
  | 'autostart'

export type BasicSysReason = 'not-applicable' | 'malformed' | 'unsupported' | 'out-of-payload'

export interface ResolvedEntry {
  address: number | null
  source: EntrySource
  basicSysReason?: BasicSysReason
  warnings: string[]
}

export type EntryResolutionErrorCode =
  | 'explicit-label-missing'
  | 'explicit-address-invalid'
  | 'explicit-address-outside-payload'
  | 'bas-run-entry-incompatible'
  | 'prg-unreadable'

export interface EntryResolutionError {
  code: EntryResolutionErrorCode
  message: string
  file: string
}

export interface ProjectConfig {
  schemaVersion: 1
  name: string
  machine: MachineId
  toolchain: ToolchainId
  entryFile?: string
  runEntry?: RunEntry
  aiModel?: 'flash' | 'pro' | 'auto'
  testing?: TestingConfig
}

export interface Problem {
  severity: ProblemSeverity
  file: string // absolute path
  line: number // 1-based
  column?: number // 1-based
  message: string
}

export interface BuildRequest {
  projectDir: string
  entryFile: string // absolute path; .asm/.s => asm, .bas => basic
  machine: MachineId
  toolchain: ToolchainId
  runEntry?: RunEntry
}

export interface BuildIdentity {
  schemaVersion: 1
  buildId: string
  prgSha256: string
  prgBytes: number
  loadAddress: number
  payloadLength: number
  entryFile: string
  machine: MachineId
  toolchain: ToolchainId
  toolchainVersion?: string
  entryAddress?: number
  labelsSha256?: string
  createdAt: string
  serverVersion: string
}

export interface BuildResult {
  ok: boolean
  problems: Problem[]
  artifacts: { prg?: string; labels?: Record<string, number>; build?: BuildIdentity }
  /** Additive, non-hashed entry metadata; never persisted into BuildIdentity. */
  resolvedEntry?: ResolvedEntry
}

/** Payload of the build:status event emitted by the main process. */
export interface BuildStatusEvent {
  status: 'building' | 'success' | 'failure'
  result?: BuildResult
}

export interface FsEntry {
  name: string
  path: string
  isDir: boolean
}

export interface ViceStartOptions {
  machine: MachineId
  prgPath?: string
  headless: boolean
  breakpointAddr?: number
  /** Entry address to invoke with `SYS` after the BASIC READY prompt appears. */
  runAddress?: number
  /** VICE video standard; omitted leaves the binary's default. */
  videoStandard?: 'pal' | 'ntsc'
  /** Enable VICE's remote text monitor on an independent loopback port. */
  textMonitor?: boolean
  /** VICE sound device backend passed as `-sounddev`. */
  soundDevice?: string
  /** Backend-specific argument passed as `-soundarg` (for example a WAV path). */
  soundArg?: string
  /** Explicit VICE machine model passed as `-model` (for example `c64c`). */
  model?: string
  /** Verified build identity to check against the immutable store before spawning. */
  build?: BuildIdentity
}

export type UpdateState =
  'idle' | 'checking' | 'available' | 'none' | 'downloading' | 'ready' | 'error'

/** One snapshot of the updater state, broadcast as `update:status`. */
export interface UpdateStatus {
  state: UpdateState
  /** Version offered by the feed (available/downloading/ready). */
  version?: string
  /** Download progress, 0-100. */
  percent?: number
  /** Actionable guidance, notably for unsigned macOS builds. */
  message?: string
  canAutoUpdate: boolean
}

export type ViceSessionState = 'idle' | 'starting' | 'running' | 'stopped' | 'error'

export type ViceWatchpointKind = 'read' | 'write'
export type ViceWatchpointAction = 'read' | 'write' | 'access'

/** A live execution breakpoint, identified by its VICE checkpoint number. */
export interface ViceBreakpoint {
  id: number
  addr: number
}

/** A live load/store watchpoint, identified by its VICE checkpoint number. */
export interface ViceWatchpoint {
  id: number
  start: number
  end: number
  kind: ViceWatchpointKind
  /** Groups the checkpoints created by a single `access` watchpoint. */
  groupId?: string
  condition?: string
  temporary?: boolean
  hits?: number
}

/** Where a resolved toolchain binary came from. */
export type ToolSource = 'bundled' | 'env' | 'path' | 'none'

/** One resolved toolchain entry reported to the client. */
export interface ToolchainEntry {
  found: boolean
  path: string | null
  source: ToolSource
  version?: string
  /** True when VICE ROM data is available (bundled tree or the user data dir). */
  roms: boolean
}

/** Toolchain readiness for the first-run check; `version` is best effort. */
export interface ToolchainStatus {
  vice: ToolchainEntry
  tass: ToolchainEntry
  c1541: ToolchainEntry
  petcat: ToolchainEntry
}

export type ViceStopCheckpointKind =
  'internal' | 'user-exec' | 'watchpoint' | 'monitor-halt' | 'entry' | 'foreign'

export type ViceStopCause = 'checkpoint' | 'halt' | 'timeout' | 'abort'

export type ViceStopSource =
  | 'target-checkpoint'
  | 'user-checkpoint'
  | 'watchpoint'
  | 'monitor-halt'
  | 'entry'
  | 'foreign'
  | 'timeout'
  | 'abort'

/** Typed attribution for one logical emulator stop. */
export interface ViceStopInfo {
  seq: number
  pc: number
  registers: Record<string, number>
  checkpoint?: number
  checkpointKind?: ViceStopCheckpointKind
  cause: ViceStopCause
  source: ViceStopSource
}

/** Payload of the vice:state event emitted by the main process. */
export interface ViceStateEvent {
  state: ViceSessionState
  registers?: Record<string, number>
  screenshot?: string
  error?: string
  breakpoints?: ViceBreakpoint[]
  watchpoints?: ViceWatchpoint[]
  stopInfo?: ViceStopInfo
}

// --- zod schemas (validate every inbound IPC payload in the main process) ---

const machineIdSchema = z.enum(['c64', 'c128', 'vic20', 'pet', 'plus4'])
const toolchainIdSchema = z.enum(['64tass', 'kickass', 'acme'])
const problemSeveritySchema = z.enum(['error', 'warning', 'note'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function rejectUnknownKeys(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      throw new Error(`The ${label} contains unknown field "${key}"; remove it.`)
    }
  }
}

/**
 * Validate a GameTickContract and return a normalized copy with only defined
 * fields. Errors are one actionable sentence suitable for tool responses.
 */
export function parseGameTickContract(raw: unknown): GameTickContract {
  if (!isRecord(raw)) {
    throw new Error('A tick contract must be an object with kind "pc" or "memoryWrite".')
  }
  if (raw.kind === 'pc') {
    rejectUnknownKeys(raw, new Set(['kind', 'symbol', 'address']), 'tick contract')
    const hasSymbol = raw.symbol !== undefined
    const hasAddress = raw.address !== undefined
    if (hasSymbol && hasAddress) {
      throw new Error('A pc tick contract accepts exactly one of symbol or address, not both.')
    }
    if (!hasSymbol && !hasAddress) {
      throw new Error('A pc tick contract requires exactly one of symbol or address.')
    }
    if (hasSymbol) {
      if (typeof raw.symbol !== 'string' || raw.symbol.trim() === '') {
        throw new Error('A pc tick contract symbol must be a non-empty label name.')
      }
      return { kind: 'pc', symbol: raw.symbol }
    }
    if (
      typeof raw.address !== 'number' ||
      !Number.isInteger(raw.address) ||
      raw.address < 0 ||
      raw.address > 0xffff
    ) {
      throw new Error('A pc tick contract address must be an integer between 0 and 65535.')
    }
    return { kind: 'pc', address: raw.address }
  }

  if (raw.kind === 'memoryWrite') {
    rejectUnknownKeys(
      raw,
      new Set(['kind', 'address', 'endAddress', 'value', 'mask']),
      'tick contract'
    )
    if (
      typeof raw.address !== 'number' ||
      !Number.isInteger(raw.address) ||
      raw.address < 0 ||
      raw.address > 0xffff
    ) {
      throw new Error('A memoryWrite tick address must be an integer between 0 and 65535.')
    }
    const address = raw.address
    let endAddress: number | undefined
    if (raw.endAddress !== undefined) {
      if (
        typeof raw.endAddress !== 'number' ||
        !Number.isInteger(raw.endAddress) ||
        raw.endAddress < address ||
        raw.endAddress > 0xffff
      ) {
        throw new Error(
          'A memoryWrite tick endAddress must be an integer between address and 65535.'
        )
      }
      endAddress = raw.endAddress
      if (endAddress - address + 1 > 4096) {
        throw new Error('A memoryWrite tick range may cover at most 4096 bytes.')
      }
    }
    let value: number | undefined
    if (raw.value !== undefined) {
      if (
        typeof raw.value !== 'number' ||
        !Number.isInteger(raw.value) ||
        raw.value < 0 ||
        raw.value > 0xff
      ) {
        throw new Error('A memoryWrite tick value must be an integer between 0 and 255.')
      }
      value = raw.value
    }
    let mask: number | undefined
    if (raw.mask !== undefined) {
      if (
        typeof raw.mask !== 'number' ||
        !Number.isInteger(raw.mask) ||
        raw.mask < 0 ||
        raw.mask > 0xff
      ) {
        throw new Error('A memoryWrite tick mask must be an integer between 0 and 255.')
      }
      mask = raw.mask
      if (value === undefined) {
        throw new Error(
          'A memoryWrite tick mask requires value; omit mask to match any write in range.'
        )
      }
    }
    return {
      kind: 'memoryWrite',
      address,
      ...(endAddress !== undefined ? { endAddress } : {}),
      ...(value !== undefined ? { value } : {}),
      ...(mask !== undefined ? { mask } : {})
    }
  }

  throw new Error('The tick contract kind must be "pc" or "memoryWrite".')
}

/**
 * Validate a FrameBudgetMarker and return a normalized copy with only defined
 * fields. It shares the GameTickContract field/range/value/mask rules while
 * keeping marker-specific wording for actionable tool/config errors.
 */
export function parseFrameBudgetMarker(raw: unknown): FrameBudgetMarker {
  if (!isRecord(raw)) {
    throw new Error('A frame-budget marker must be an object with kind "pc" or "memoryWrite".')
  }
  if (raw.kind === 'pc') {
    rejectUnknownKeys(raw, new Set(['kind', 'symbol', 'address']), 'frame-budget marker')
    const hasSymbol = raw.symbol !== undefined
    const hasAddress = raw.address !== undefined
    if (hasSymbol && hasAddress) {
      throw new Error(
        'A pc frame-budget marker accepts exactly one of symbol or address, not both.'
      )
    }
    if (!hasSymbol && !hasAddress) {
      throw new Error('A pc frame-budget marker requires exactly one of symbol or address.')
    }
    if (hasSymbol) {
      if (typeof raw.symbol !== 'string' || raw.symbol.trim() === '') {
        throw new Error('A pc frame-budget marker symbol must be a non-empty label name.')
      }
      return { kind: 'pc', symbol: raw.symbol }
    }
    if (
      typeof raw.address !== 'number' ||
      !Number.isInteger(raw.address) ||
      raw.address < 0 ||
      raw.address > 0xffff
    ) {
      throw new Error('A pc frame-budget marker address must be an integer between 0 and 65535.')
    }
    return { kind: 'pc', address: raw.address }
  }

  if (raw.kind === 'memoryWrite') {
    rejectUnknownKeys(
      raw,
      new Set(['kind', 'address', 'endAddress', 'value', 'mask']),
      'frame-budget marker'
    )
    if (
      typeof raw.address !== 'number' ||
      !Number.isInteger(raw.address) ||
      raw.address < 0 ||
      raw.address > 0xffff
    ) {
      throw new Error(
        'A memoryWrite frame-budget marker address must be an integer between 0 and 65535.'
      )
    }
    const address = raw.address
    let endAddress: number | undefined
    if (raw.endAddress !== undefined) {
      if (
        typeof raw.endAddress !== 'number' ||
        !Number.isInteger(raw.endAddress) ||
        raw.endAddress < address ||
        raw.endAddress > 0xffff
      ) {
        throw new Error(
          'A memoryWrite frame-budget marker endAddress must be an integer between address and 65535.'
        )
      }
      endAddress = raw.endAddress
      if (endAddress - address + 1 > 4096) {
        throw new Error('A memoryWrite frame-budget marker range may cover at most 4096 bytes.')
      }
    }
    let value: number | undefined
    if (raw.value !== undefined) {
      if (
        typeof raw.value !== 'number' ||
        !Number.isInteger(raw.value) ||
        raw.value < 0 ||
        raw.value > 0xff
      ) {
        throw new Error(
          'A memoryWrite frame-budget marker value must be an integer between 0 and 255.'
        )
      }
      value = raw.value
    }
    let mask: number | undefined
    if (raw.mask !== undefined) {
      if (
        typeof raw.mask !== 'number' ||
        !Number.isInteger(raw.mask) ||
        raw.mask < 0 ||
        raw.mask > 0xff
      ) {
        throw new Error(
          'A memoryWrite frame-budget marker mask must be an integer between 0 and 255.'
        )
      }
      mask = raw.mask
      if (value === undefined) {
        throw new Error(
          'A memoryWrite frame-budget marker mask requires value; omit mask to match any write in range.'
        )
      }
    }
    return {
      kind: 'memoryWrite',
      address,
      ...(endAddress !== undefined ? { endAddress } : {}),
      ...(value !== undefined ? { value } : {}),
      ...(mask !== undefined ? { mask } : {})
    }
  }

  throw new Error('The frame-budget marker kind must be "pc" or "memoryWrite".')
}

export const ACTIVE_SUBSYSTEM_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
export const ACTIVE_BUDGET_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
export const MIN_ACTIVE_SUBSYSTEMS = 1
export const MAX_ACTIVE_SUBSYSTEMS = 16
export const MIN_ACTIVE_BUDGETS = 1
export const MAX_ACTIVE_BUDGETS = 8
export const MIN_ACTIVE_BUDGET_CYCLES = 1
export const MAX_ACTIVE_BUDGET_CYCLES = 1_000_000
export const MAX_ACTIVE_NAME_LENGTH = 48
export const MAX_ACTIVE_CHECKPOINT_SPECS = 64

class ActiveBudgetConfigError extends Error {
  constructor(
    readonly path: Array<string | number>,
    message: string
  ) {
    super(message)
    this.name = 'ActiveBudgetConfigError'
  }
}

function formatActivePath(base: string, segments: ReadonlyArray<string | number>): string {
  let out = base
  for (const segment of segments) {
    if (typeof segment === 'number') {
      out += `[${segment}]`
    } else {
      out = out === '' ? segment : `${out}.${segment}`
    }
  }
  return out
}

function activeConfigError(
  base: string,
  segments: ReadonlyArray<string | number>,
  detail: string
): never {
  throw new ActiveBudgetConfigError([...segments], `${formatActivePath(base, segments)} ${detail}`)
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function isActiveName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= MAX_ACTIVE_NAME_LENGTH &&
    !hasControlCharacter(value) &&
    ACTIVE_SUBSYSTEM_NAME_PATTERN.test(value)
  )
}

function markerKey(marker: FrameBudgetMarker): string {
  if (marker.kind === 'pc') {
    return marker.symbol !== undefined
      ? JSON.stringify({ kind: 'pc', symbol: marker.symbol })
      : JSON.stringify({ kind: 'pc', address: marker.address })
  }
  const endAddress = marker.endAddress ?? marker.address
  return JSON.stringify({
    kind: 'memoryWrite',
    address: marker.address,
    ...(endAddress !== marker.address ? { endAddress } : {}),
    ...(marker.value !== undefined ? { value: marker.value } : {}),
    ...(marker.mask !== undefined ? { mask: marker.mask } : {})
  })
}

function countResolvedCheckpointSpecs(markers: ReadonlyMap<string, FrameBudgetMarker>): number {
  let count = 0
  for (const marker of markers.values()) {
    if (marker.kind === 'pc') {
      count += 1
    } else {
      const endAddress = marker.endAddress ?? marker.address
      count += endAddress - marker.address + 1
    }
  }
  return count
}

function validateActiveSubsystemList(
  raw: unknown,
  base: string,
  segments: Array<string | number>
): ActiveSubsystemSpec[] {
  if (!Array.isArray(raw)) {
    activeConfigError(
      base,
      segments,
      `must be an array of ${MIN_ACTIVE_SUBSYSTEMS} to ${MAX_ACTIVE_SUBSYSTEMS} subsystems.`
    )
  }
  if (raw.length < MIN_ACTIVE_SUBSYSTEMS || raw.length > MAX_ACTIVE_SUBSYSTEMS) {
    activeConfigError(
      base,
      segments,
      `must contain ${MIN_ACTIVE_SUBSYSTEMS} to ${MAX_ACTIVE_SUBSYSTEMS} subsystems, found ${raw.length}.`
    )
  }
  const normalized: ActiveSubsystemSpec[] = []
  const names = new Map<string, number>()
  const startOwners = new Map<string, string>()
  const endOwners = new Map<string, string>()
  const uniqueMarkers = new Map<string, FrameBudgetMarker>()
  const allowedKeys = new Set(['name', 'start', 'end', 'budgetCycles', 'budgetMetric'])
  for (const [index, entry] of raw.entries()) {
    const itemSegments = [...segments, index]
    if (!isRecord(entry)) {
      activeConfigError(
        base,
        itemSegments,
        'must be an object with name, start, end and optional budgetCycles and budgetMetric.'
      )
    }
    for (const key of Object.keys(entry)) {
      if (!allowedKeys.has(key)) {
        activeConfigError(base, [...itemSegments, key], 'is not a known field; remove it.')
      }
    }
    if (!isActiveName(entry.name)) {
      activeConfigError(
        base,
        [...itemSegments, 'name'],
        `is required and must be a string of 1 to ${MAX_ACTIVE_NAME_LENGTH} characters without control characters matching ^[A-Za-z0-9][A-Za-z0-9._-]*$.`
      )
    }
    const name = entry.name
    const previousName = names.get(name)
    if (previousName !== undefined) {
      activeConfigError(
        base,
        [...itemSegments, 'name'],
        `duplicates subsystem name "${name}" used at index ${previousName}; subsystem names must be unique.`
      )
    }
    names.set(name, index)

    const parseMarkerField = (field: 'start' | 'end'): FrameBudgetMarker => {
      try {
        return parseFrameBudgetMarker(entry[field])
      } catch (error) {
        const message = error instanceof Error ? error.message.replace(/\.$/, '') : String(error)
        activeConfigError(base, [...itemSegments, field], `is invalid: ${message}.`)
      }
    }
    const start = parseMarkerField('start')
    const end = parseMarkerField('end')
    if (markerKey(start) === markerKey(end)) {
      activeConfigError(
        base,
        [...itemSegments, 'end'],
        `must differ from ${formatActivePath(base, [...itemSegments, 'start'])} after normalization; use distinct start and end markers.`
      )
    }

    const startKey = markerKey(start)
    const endKey = markerKey(end)
    const priorStartOwner = startOwners.get(startKey)
    if (priorStartOwner !== undefined) {
      activeConfigError(
        base,
        [...itemSegments, 'start'],
        `reuses the start marker already used by subsystem "${priorStartOwner}"; the same marker may start at most one subsystem (an end and a start may chain).`
      )
    }
    const priorEndOwner = endOwners.get(endKey)
    if (priorEndOwner !== undefined) {
      activeConfigError(
        base,
        [...itemSegments, 'end'],
        `reuses the end marker already used by subsystem "${priorEndOwner}"; the same marker may end at most one subsystem (a start and an end may chain).`
      )
    }
    startOwners.set(startKey, name)
    endOwners.set(endKey, name)
    uniqueMarkers.set(startKey, start)
    uniqueMarkers.set(endKey, end)

    let budgetCycles: number | undefined
    if (entry.budgetCycles !== undefined) {
      if (
        typeof entry.budgetCycles !== 'number' ||
        !Number.isInteger(entry.budgetCycles) ||
        entry.budgetCycles < MIN_ACTIVE_BUDGET_CYCLES ||
        entry.budgetCycles > MAX_ACTIVE_BUDGET_CYCLES
      ) {
        activeConfigError(
          base,
          [...itemSegments, 'budgetCycles'],
          `must be an integer between ${MIN_ACTIVE_BUDGET_CYCLES} and ${MAX_ACTIVE_BUDGET_CYCLES}.`
        )
      }
      budgetCycles = entry.budgetCycles
    }
    let budgetMetric: 'inclusive' | 'exclusive' | undefined
    if (entry.budgetMetric !== undefined) {
      if (entry.budgetMetric !== 'inclusive' && entry.budgetMetric !== 'exclusive') {
        activeConfigError(
          base,
          [...itemSegments, 'budgetMetric'],
          'must be "inclusive" or "exclusive".'
        )
      }
      if (budgetCycles === undefined) {
        activeConfigError(
          base,
          [...itemSegments, 'budgetMetric'],
          'requires budgetCycles in the same subsystem; add budgetCycles or remove budgetMetric.'
        )
      }
      budgetMetric = entry.budgetMetric
    }
    normalized.push({
      name,
      start,
      end,
      ...(budgetCycles !== undefined ? { budgetCycles } : {}),
      ...(budgetMetric !== undefined ? { budgetMetric } : {})
    })
  }
  const checkpointSpecs = countResolvedCheckpointSpecs(uniqueMarkers)
  if (checkpointSpecs > MAX_ACTIVE_CHECKPOINT_SPECS) {
    activeConfigError(
      base,
      segments,
      `expands to ${checkpointSpecs} unique resolved checkpoint specs, exceeding the ${MAX_ACTIVE_CHECKPOINT_SPECS}-spec limit; reduce memoryWrite marker ranges (each byte expands to one checkpoint) or use fewer subsystems.`
    )
  }
  return normalized
}

/**
 * Validate and normalize an active-budget subsystem list. Error messages name
 * the supplied field path for both inline request and project-config sources.
 */
export function parseActiveSubsystemList(
  raw: unknown,
  fieldPath = 'subsystems'
): ActiveSubsystemSpec[] {
  return validateActiveSubsystemList(raw, fieldPath, [])
}

function validateActiveBudgetList(
  raw: unknown,
  base: string,
  segments: Array<string | number>
): ActiveBudgetSpec[] {
  if (!Array.isArray(raw)) {
    activeConfigError(
      base,
      segments,
      `must be an array of ${MIN_ACTIVE_BUDGETS} to ${MAX_ACTIVE_BUDGETS} budgets.`
    )
  }
  if (raw.length < MIN_ACTIVE_BUDGETS || raw.length > MAX_ACTIVE_BUDGETS) {
    activeConfigError(
      base,
      segments,
      `must contain ${MIN_ACTIVE_BUDGETS} to ${MAX_ACTIVE_BUDGETS} budgets, found ${raw.length}.`
    )
  }
  const normalized: ActiveBudgetSpec[] = []
  const names = new Map<string, number>()
  const allowedKeys = new Set(['name', 'cycles'])
  for (const [index, entry] of raw.entries()) {
    const itemSegments = [...segments, index]
    if (!isRecord(entry)) {
      activeConfigError(base, itemSegments, 'must be an object with name and cycles.')
    }
    for (const key of Object.keys(entry)) {
      if (!allowedKeys.has(key)) {
        activeConfigError(base, [...itemSegments, key], 'is not a known field; remove it.')
      }
    }
    if (!isActiveName(entry.name)) {
      activeConfigError(
        base,
        [...itemSegments, 'name'],
        `is required and must be a string of 1 to ${MAX_ACTIVE_NAME_LENGTH} characters without control characters matching ^[A-Za-z0-9][A-Za-z0-9._-]*$.`
      )
    }
    const name = entry.name
    const previousName = names.get(name)
    if (previousName !== undefined) {
      activeConfigError(
        base,
        [...itemSegments, 'name'],
        `duplicates budget name "${name}" used at index ${previousName}; budget names must be unique.`
      )
    }
    names.set(name, index)
    if (
      typeof entry.cycles !== 'number' ||
      !Number.isInteger(entry.cycles) ||
      entry.cycles < MIN_ACTIVE_BUDGET_CYCLES ||
      entry.cycles > MAX_ACTIVE_BUDGET_CYCLES
    ) {
      activeConfigError(
        base,
        [...itemSegments, 'cycles'],
        `is required and must be an integer between ${MIN_ACTIVE_BUDGET_CYCLES} and ${MAX_ACTIVE_BUDGET_CYCLES}.`
      )
    }
    normalized.push({ name, cycles: entry.cycles })
  }
  return normalized
}

/** Validate and normalize an active-budget total budget list. */
export function parseActiveBudgetList(raw: unknown, fieldPath = 'budgets'): ActiveBudgetSpec[] {
  return validateActiveBudgetList(raw, fieldPath, [])
}

/**
 * Validate a strict `testing.frameBudget.active` block. Error messages use
 * exact `testing.frameBudget.active.<field>` paths for config diagnostics.
 */
export function parseActiveFrameBudgetConfigBlock(
  raw: unknown,
  fieldPath = 'testing.frameBudget.active'
): {
  subsystems: ActiveSubsystemSpec[]
  budgets: ActiveBudgetSpec[]
  includeVicDmaEstimate?: boolean
} {
  const base = 'testing.frameBudget'
  const segments: Array<string | number> = ['active']
  const messageBase = fieldPath === 'testing.frameBudget.active' ? base : fieldPath
  const messageSegments: Array<string | number> =
    fieldPath === 'testing.frameBudget.active' ? segments : []
  if (!isRecord(raw)) {
    activeConfigError(
      messageBase,
      messageSegments,
      'must be an object with subsystems, budgets and optional includeVicDmaEstimate.'
    )
  }
  const allowedKeys = new Set(['subsystems', 'budgets', 'includeVicDmaEstimate'])
  for (const key of Object.keys(raw)) {
    if (!allowedKeys.has(key)) {
      activeConfigError(messageBase, [...messageSegments, key], 'is not a known field; remove it.')
    }
  }
  if (raw.subsystems === undefined) {
    activeConfigError(
      messageBase,
      [...messageSegments, 'subsystems'],
      `is required and must be an array of ${MIN_ACTIVE_SUBSYSTEMS} to ${MAX_ACTIVE_SUBSYSTEMS} subsystems.`
    )
  }
  if (raw.budgets === undefined) {
    activeConfigError(
      messageBase,
      [...messageSegments, 'budgets'],
      `is required and must be an array of ${MIN_ACTIVE_BUDGETS} to ${MAX_ACTIVE_BUDGETS} budgets.`
    )
  }
  const subsystems =
    fieldPath === 'testing.frameBudget.active'
      ? validateActiveSubsystemList(raw.subsystems, base, [...segments, 'subsystems'])
      : parseActiveSubsystemList(raw.subsystems, `${fieldPath}.subsystems`)
  const budgets =
    fieldPath === 'testing.frameBudget.active'
      ? validateActiveBudgetList(raw.budgets, base, [...segments, 'budgets'])
      : validateActiveBudgetList(raw.budgets, fieldPath, ['budgets'])
  let includeVicDmaEstimate: boolean | undefined
  if (raw.includeVicDmaEstimate !== undefined) {
    if (typeof raw.includeVicDmaEstimate !== 'boolean') {
      activeConfigError(
        messageBase,
        [...messageSegments, 'includeVicDmaEstimate'],
        'must be a boolean.'
      )
    }
    includeVicDmaEstimate = raw.includeVicDmaEstimate
  }
  return {
    subsystems,
    budgets,
    ...(includeVicDmaEstimate !== undefined ? { includeVicDmaEstimate } : {})
  }
}

export const gameTickContractSchema = z
  .custom<GameTickContract>(
    (value) => typeof value === 'object' && value !== null && !Array.isArray(value),
    { message: 'A tick contract must be an object with kind "pc" or "memoryWrite".' }
  )
  .superRefine((value, ctx) => {
    try {
      parseGameTickContract(value)
    } catch (error) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: error instanceof Error ? error.message : String(error)
      })
    }
  })

export const frameBudgetMarkerSchema = z
  .custom<FrameBudgetMarker>(
    (value) => typeof value === 'object' && value !== null && !Array.isArray(value),
    { message: 'A frame-budget marker must be an object with kind "pc" or "memoryWrite".' }
  )
  .superRefine((value, ctx) => {
    try {
      parseFrameBudgetMarker(value)
    } catch (error) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: error instanceof Error ? error.message : String(error)
      })
    }
  })

const frameBudgetConfigSchema = z
  .custom<FrameBudgetConfig>(
    (value) => typeof value === 'object' && value !== null && !Array.isArray(value),
    { message: 'testing.frameBudget must be an object.' }
  )
  .superRefine((value, ctx) => {
    if (!isRecord(value)) return
    for (const key of Object.keys(value)) {
      if (key !== 'marker' && key !== 'mode' && key !== 'active') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: `The testing.frameBudget object contains unknown field "${key}"; remove it.`
        })
      }
    }
    if (value.marker !== undefined) {
      try {
        parseFrameBudgetMarker(value.marker)
      } catch (error) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['marker'],
          message: error instanceof Error ? error.message : String(error)
        })
      }
    }
    if (value.mode !== undefined && value.mode !== 'period' && value.mode !== 'active') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['mode'],
        message: 'testing.frameBudget.mode must be "period" or "active".'
      })
    }
    if (value.active !== undefined) {
      try {
        parseActiveFrameBudgetConfigBlock(value.active)
      } catch (error) {
        if (error instanceof ActiveBudgetConfigError) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: error.path,
            message: error.message
          })
        } else {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['active'],
            message: error instanceof Error ? error.message : String(error)
          })
        }
      }
    }
  })

const testingConfigSchema = z
  .object({
    gameTick: gameTickContractSchema.optional(),
    frameBudget: frameBudgetConfigSchema.optional()
  })
  .strict()

export function isValidRunEntryLabel(value: string): boolean {
  if (value.length === 0) return false
  if (value.trim().length === 0) return false
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code <= 0x1f || code === 0x7f) return false
  }
  return true
}

export const runEntrySchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('label'),
      label: z
        .string()
        .refine(
          (value) => isValidRunEntryLabel(value),
          'runEntry.label must be a non-empty label without control characters or whitespace-only text.'
        )
    })
    .strict(),
  z
    .object({
      kind: z.literal('address'),
      address: z.number().int().min(0).max(0xffff)
    })
    .strict()
])

export const entrySourceSchema = z.enum([
  'explicit-address',
  'explicit-label',
  'main',
  'basic-sys',
  'first-label',
  'autostart'
])

export const basicSysReasonSchema = z.enum([
  'not-applicable',
  'malformed',
  'unsupported',
  'out-of-payload'
])

export const resolvedEntrySchema = z.object({
  address: z.number().int().min(0).max(0xffff).nullable(),
  source: entrySourceSchema,
  basicSysReason: basicSysReasonSchema.optional(),
  warnings: z.array(z.string())
})

export const entryResolutionErrorSchema = z.object({
  code: z.enum([
    'explicit-label-missing',
    'explicit-address-invalid',
    'explicit-address-outside-payload',
    'bas-run-entry-incompatible',
    'prg-unreadable'
  ]),
  message: z.string(),
  file: z.string()
})

const entryFileConfigSchema = z
  .string()
  .superRefine((value, ctx) => {
    const result = validateLexicalEntryPath(value)
    if (!result.ok) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: result.message })
    }
  })

export const projectConfigSchema = z
  .object({
    schemaVersion: z.literal(1),
    name: z.string(),
    machine: machineIdSchema,
    toolchain: toolchainIdSchema,
    entryFile: entryFileConfigSchema.optional(),
    runEntry: runEntrySchema.optional(),
    aiModel: z.enum(['flash', 'pro', 'auto']).optional(),
    testing: testingConfigSchema.optional()
  })
  .superRefine((value, ctx) => {
    if (
      value.entryFile !== undefined &&
      value.entryFile.toLowerCase().endsWith('.bas') &&
      value.runEntry !== undefined
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['runEntry'],
        message:
          'runEntry cannot be used with a BASIC (.bas) entryFile; remove runEntry and let BASIC RUN/autostart start the program.'
      })
    }
  })

export const problemSchema = z.object({
  severity: problemSeveritySchema,
  file: z.string(),
  line: z.number(),
  column: z.number().optional(),
  message: z.string()
})

export const fsEntrySchema = z.object({
  name: z.string(),
  path: z.string(),
  isDir: z.boolean()
})

export const buildRequestSchema = z.object({
  projectDir: z.string(),
  entryFile: z.string(),
  machine: machineIdSchema,
  toolchain: toolchainIdSchema,
  runEntry: runEntrySchema.optional()
})

const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/)

export const buildIdentitySchema = z.object({
  schemaVersion: z.literal(1),
  buildId: sha256Schema,
  prgSha256: sha256Schema,
  prgBytes: z.number().int().min(2),
  loadAddress: z.number().int().min(0).max(0xffff),
  payloadLength: z.number().int().min(0),
  entryFile: z.string().min(1),
  machine: machineIdSchema,
  toolchain: toolchainIdSchema,
  toolchainVersion: z.string().optional(),
  entryAddress: z.number().int().min(0).max(0xffff).optional(),
  labelsSha256: sha256Schema.optional(),
  createdAt: z.string(),
  serverVersion: z.string()
})

export const buildResultSchema = z.object({
  ok: z.boolean(),
  problems: z.array(problemSchema),
  artifacts: z.object({
    prg: z.string().optional(),
    labels: z.record(z.string(), z.number()).optional(),
    build: buildIdentitySchema.optional()
  }),
  resolvedEntry: resolvedEntrySchema.optional()
})

export const viceStartOptionsSchema = z.object({
  machine: machineIdSchema,
  prgPath: z.string().optional(),
  headless: z.boolean(),
  breakpointAddr: z.number().int().min(0).max(0xffff).optional(),
  runAddress: z.number().int().min(0).max(0xffff).optional(),
  videoStandard: z.enum(['pal', 'ntsc']).optional(),
  textMonitor: z.boolean().optional(),
  soundDevice: z.string().optional(),
  soundArg: z.string().optional(),
  model: z.string().optional()
})

export const viceBreakpointSchema = z.number().int().min(0).max(0xffff)

/**
 * client → main file payloads. Kept here so the preload bridge and the IPC
 * handlers validate the exact same shape: a mismatch makes every open/save fail
 * silently at runtime while mocked client tests still pass.
 */
export const fsReadSchema = z.object({ path: z.string() })

export const fsWriteSchema = z.object({ path: z.string(), content: z.string() })

export const fsWriteBytesSchema = z.object({
  path: z.string(),
  bytes: z.array(z.number().int().min(0).max(255))
})
