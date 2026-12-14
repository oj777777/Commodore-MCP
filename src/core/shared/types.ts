// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod'

export type MachineId = 'c64' | 'c128' | 'vic20' | 'pet' | 'plus4'
export type ToolchainId = '64tass' | 'kickass' | 'acme'
export type ProblemSeverity = 'error' | 'warning' | 'note'

export interface ProjectConfig {
  schemaVersion: 1
  name: string
  machine: MachineId
  toolchain: ToolchainId
  aiModel?: 'flash' | 'pro' | 'auto'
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

export interface BuildResult {
  ok: boolean
  problems: Problem[]
  artifacts: { prg?: string; labels?: Record<string, number> }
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

export const projectConfigSchema = z.object({
  schemaVersion: z.literal(1),
  name: z.string(),
  machine: machineIdSchema,
  toolchain: toolchainIdSchema,
  aiModel: z.enum(['flash', 'pro', 'auto']).optional()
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

export const buildResultSchema = z.object({
  ok: z.boolean(),
  problems: z.array(problemSchema),
  artifacts: z.object({
    prg: z.string().optional(),
    labels: z.record(z.string(), z.number()).optional()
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
