// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod'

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

export interface FrameBudgetConfig {
  marker?: FrameBudgetMarker
}

export interface TestingConfig {
  gameTick?: GameTickContract
  frameBudget?: FrameBudgetConfig
}

export interface ProjectConfig {
  schemaVersion: 1
  name: string
  machine: MachineId
  toolchain: ToolchainId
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

/** Payload of the vice:state event emitted by the main process. */
export interface ViceStateEvent {
  state: ViceSessionState
  registers?: Record<string, number>
  screenshot?: string
  error?: string
  breakpoints?: ViceBreakpoint[]
  watchpoints?: ViceWatchpoint[]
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

const testingConfigSchema = z
  .object({
    gameTick: gameTickContractSchema.optional(),
    frameBudget: z
      .object({
        marker: frameBudgetMarkerSchema.optional()
      })
      .strict()
      .optional()
  })
  .strict()

export const projectConfigSchema = z.object({
  schemaVersion: z.literal(1),
  name: z.string(),
  machine: machineIdSchema,
  toolchain: toolchainIdSchema,
  aiModel: z.enum(['flash', 'pro', 'auto']).optional(),
  testing: testingConfigSchema.optional()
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
  toolchain: toolchainIdSchema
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
  })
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
