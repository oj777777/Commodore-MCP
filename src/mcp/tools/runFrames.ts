// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod'
import type { ArtifactStore } from '../../core/main/vice/artifacts'
import { ViceControl } from '../../core/main/vice/control'
import type { BuildIdentity, MachineId } from '../../core/shared/types'
import {
  parseRunFramesRequest,
  runRunFrames,
  type RunFramesControlLike,
  type RunFramesRequest,
  type RunFramesSessionLike
} from '../../core/main/vice/runFrames'
import { ViceSession } from '../../core/main/vice/session'
import type { ToolPermission } from '../../core/shared/ai'
import type { McpSession } from '../session'
import { SERVER_VERSION } from '../version'
import type { McpToolDef } from './types'

const MAX_FRAME_COUNT = 1_000_000
const MAX_TIMEOUT_MS = 3_600_000
const MIN_TIMEOUT_MS = 1_000

const memoryWriteSchema = z
  .object({
    address: z.number().int().min(0).max(0xffff),
    bytes: z.union([z.array(z.number().int().min(0).max(0xff)).min(1).max(4096), z.string()])
  })
  .strict()

const inputSchema = z
  .object({
    events: z.array(z.unknown()).max(MAX_FRAME_COUNT).optional(),
    replayId: z.string().min(1).max(80).optional()
  })
  .strict()

const checksSchema = z
  .object({
    everyFrames: z.number().int().min(1).max(MAX_FRAME_COUNT).optional(),
    memory: z.array(z.record(z.unknown())).min(1).max(64).optional(),
    assertions: z.array(z.record(z.unknown())).min(1).max(64).optional()
  })
  .strict()

const invariantsSchema = z
  .object({
    tickCounter: z.record(z.unknown()).optional(),
    memory: z.array(z.record(z.unknown())).min(1).max(64).optional(),
    maxCycleDrift: z.number().int().min(0).max(1_000_000_000).optional(),
    checkEveryFrames: z.number().int().min(1).max(MAX_FRAME_COUNT).optional(),
    progressEveryFrames: z.number().int().min(1).max(MAX_FRAME_COUNT).optional()
  })
  .strict()

const runFramesArgsSchema = z
  .object({
    target: z.enum(['isolated', 'primary']).default('isolated'),
    source: z.enum(['last_build', 'running', 'build_id']).optional(),
    buildId: z.string().min(1).max(128).optional(),
    snapshot: z.string().min(1).max(4096).optional(),
    allowViceVersionMismatch: z.boolean().optional(),
    frames: z.number().int().min(1).max(MAX_FRAME_COUNT),
    boundaryLine: z.number().int().min(1).max(0xffff).default(250),
    align: z.boolean().default(true),
    warp: z.boolean().optional(),
    resume: z.boolean().default(false),
    timeoutMs: z.number().int().min(MIN_TIMEOUT_MS).max(MAX_TIMEOUT_MS).optional(),
    progressEveryFrames: z.number().int().min(1).max(MAX_FRAME_COUNT).optional(),
    input: inputSchema.optional(),
    memoryWrites: z.array(memoryWriteSchema).min(1).max(16).optional(),
    checks: checksSchema.optional(),
    invariants: invariantsSchema.optional(),
    includeReport: z.boolean().default(false),
    reportName: z.string().min(1).max(80).optional(),
    exportPath: z.string().min(1).max(4096).optional(),
    overwrite: z.boolean().default(false)
  })
  .strict()

/** Injection seams so tool tests never spawn a real VICE child. */
export interface RunFramesToolDeps {
  createSession?: () => RunFramesSessionLike
  createControl?: (input: {
    session: RunFramesSessionLike
    machine: MachineId
    videoStandard: 'PAL' | 'NTSC'
    artifacts: ArtifactStore
  }) => RunFramesControlLike
  now?: () => Date
  wallClock?: () => number
  newId?: () => string
  viceVersion?: (machine: MachineId) => Promise<string> | string
  cleanupGraceMs?: number
  compactCapBytes?: number
}

function permissionSet(session: McpSession): ReadonlySet<ToolPermission> {
  const direct = (session as unknown as { permissions?: ReadonlySet<ToolPermission> }).permissions
  if (direct !== undefined) return direct
  const permissions = new Set<ToolPermission>()
  for (const permission of ['read', 'write', 'emulator-control', 'emulator-write'] as const) {
    if (session.allows(permission)) permissions.add(permission)
  }
  return permissions
}

function currentVideoStandard(session: McpSession): 'PAL' | 'NTSC' {
  const candidate = session as unknown as {
    videoStandard?: 'PAL' | 'NTSC'
    control?: { videoStandard?: 'PAL' | 'NTSC' }
  }
  const value = candidate.control?.videoStandard ?? candidate.videoStandard ?? 'PAL'
  return value === 'NTSC' ? 'NTSC' : 'PAL'
}

const memoryHashItemSchema = {
  type: 'object',
  properties: {
    name: {
      type: 'string',
      minLength: 1,
      maxLength: 64,
      pattern: '^[A-Za-z0-9][A-Za-z0-9._-]*$'
    },
    address: { type: 'integer', minimum: 0, maximum: 65535 },
    length: { type: 'integer', minimum: 1, maximum: 65536 },
    algorithm: {
      type: 'string',
      enum: ['fnv1a32', 'crc32', 'crc16ccitt', 'sha256'],
      default: 'fnv1a32'
    },
    expected: { type: 'string' },
    compare: { type: 'string', enum: ['eq', 'ne'], default: 'eq' },
    bank: { type: 'string' },
    io: { type: 'boolean', const: true },
    colorRam: { type: 'boolean', const: true }
  },
  required: ['address', 'length'],
  additionalProperties: false
}

const waitConditionSchema = {
  oneOf: [
    {
      type: 'object',
      properties: {
        type: { type: 'string', const: 'memory' },
        address: { type: 'integer', minimum: 0, maximum: 65535 },
        size: { type: 'integer', enum: [1, 2] },
        compare: {
          type: 'string',
          enum: ['eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'changed']
        },
        value: { type: 'integer', minimum: 0, maximum: 65535 }
      },
      required: ['type', 'address', 'size', 'compare'],
      additionalProperties: false
    },
    {
      type: 'object',
      properties: {
        type: { type: 'string', const: 'register' },
        register: { type: 'string', enum: ['A', 'X', 'Y', 'SP', 'PC', 'FL'] },
        compare: {
          type: 'string',
          enum: ['eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'changed']
        },
        value: { type: 'integer', minimum: 0, maximum: 65535 }
      },
      required: ['type', 'register', 'compare'],
      additionalProperties: false
    }
  ]
}

/**
 * Advance deterministic emulator frames in isolated temporary VICE or the live
 * primary session with warp/input/memory writes/checks/invariants/reporting.
 * The factory is tested directly in Task 22; registration happens in Task 36.
 */
export function runFramesTool(
  overrides: Partial<RunFramesToolDeps> = {}
): McpToolDef<RunFramesRequest> {
  return {
    name: 'run_frames',
    description:
      'Advance deterministic frames in isolated or primary VICE with warp, input, memory writes, checks, invariants, progress and reports.',
    parameters: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          enum: ['isolated', 'primary'],
          default: 'isolated',
          description:
            'isolated (default) spawns a fresh temporary VICE without touching primary; primary runs on the live verified session.'
        },
        source: {
          type: 'string',
          enum: ['last_build', 'running', 'build_id'],
          description:
            'Isolated build source: last_build (default), running (live verified primary build) or build_id (requires buildId); primary accepts omitted or running.'
        },
        buildId: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          description:
            'Verified build ID required iff source is build_id; rejected with other sources and primary.'
        },
        snapshot: {
          type: 'string',
          minLength: 1,
          maxLength: 4096,
          description:
            'Isolated-only snapshot cache name or permitted .vsf path; exclusive with source/buildId; requires emulator-write (--full or --agent).'
        },
        allowViceVersionMismatch: {
          type: 'boolean',
          description:
            'Allow a snapshot manifest VICE version mismatch with a warning; valid only with snapshot.'
        },
        frames: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_FRAME_COUNT,
          description: `Frames to advance, 1-${MAX_FRAME_COUNT}.`
        },
        boundaryLine: {
          type: 'integer',
          minimum: 1,
          maximum: 0xffff,
          default: 250,
          description:
            'Frame boundary raster line, 1 to linesPerFrame-1 (default 250; validated against the resolved machine/video standard).'
        },
        align: {
          type: 'boolean',
          default: true,
          description: 'Align to the boundary line before frame 0 (default true).'
        },
        warp: {
          type: 'boolean',
          description:
            'Use VICE warp mode; defaults true for isolated, false for primary. Explicit primary warp:true requires a live text monitor with warp query support and restores prior state in finally.'
        },
        resume: {
          type: 'boolean',
          default: false,
          description:
            'Resume the primary CPU after a clean successful run when it was running at entry (primary only; default false).'
        },
        timeoutMs: {
          type: 'integer',
          minimum: MIN_TIMEOUT_MS,
          maximum: MAX_TIMEOUT_MS,
          description:
            'Wall timeout 1000-3600000 ms; default min(3600000, max(60000, ceil(frames*8)+30000)).'
        },
        progressEveryFrames: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_FRAME_COUNT,
          default: 1000,
          description:
            'Progress cadence in frames (default 1000); must equal invariants.progressEveryFrames when both are supplied.'
        },
        input: {
          type: 'object',
          properties: {
            events: {
              type: 'array',
              maxItems: MAX_FRAME_COUNT,
              items: { type: 'object', additionalProperties: true },
              description:
                'Replay events (expanded cap 1,000,000, JSON cap 16 MiB, joystick-only, frames 0..frames-1, press end <= frames).'
            },
            replayId: {
              type: 'string',
              minLength: 1,
              maxLength: 80,
              description: 'Stored replay id expanded with the same bounds against request frames.'
            }
          },
          additionalProperties: false
        },
        memoryWrites: {
          type: 'array',
          minItems: 1,
          maxItems: 16,
          description:
            'Sequential memory writes applied after restore/entry and before frame 0; requires emulator-write (--full or --agent).',
          items: {
            type: 'object',
            properties: {
              address: { type: 'integer', minimum: 0, maximum: 65535 },
              bytes: {
                oneOf: [
                  {
                    type: 'array',
                    minItems: 1,
                    maxItems: 4096,
                    items: { type: 'integer', minimum: 0, maximum: 255 }
                  },
                  { type: 'string', description: 'Even-length hexadecimal string.' }
                ]
              }
            },
            required: ['address', 'bytes'],
            additionalProperties: false
          }
        },
        checks: {
          type: 'object',
          properties: {
            everyFrames: { type: 'integer', minimum: 1, maximum: MAX_FRAME_COUNT },
            memory: { type: 'array', minItems: 1, maxItems: 64, items: memoryHashItemSchema },
            assertions: {
              type: 'array',
              minItems: 1,
              maxItems: 64,
              items: waitConditionSchema
            }
          },
          additionalProperties: false,
          $comment:
            'Omitted everyFrames evaluates only the final frame; zero is rejected; memory+assertion total items <=64; memory hash lengths sum <=65536; duplicate names rejected.'
        },
        invariants: {
          type: 'object',
          properties: {
            tickCounter: {
              type: 'object',
              properties: {
                address: { type: 'integer', minimum: 0, maximum: 65535 },
                symbol: { type: 'string' },
                width: { type: 'integer', enum: [1, 2], default: 2 },
                ticksPerFrame: { type: 'integer', minimum: 1, maximum: 100, default: 1 },
                maxMissed: { type: 'integer', minimum: 0, maximum: 1000000, default: 0 },
                modulo: { type: 'integer', minimum: 2, maximum: 65536 }
              },
              additionalProperties: false,
              $comment:
                'Exactly one of address or symbol is required; modulo defaults to 256^width.'
            },
            memory: { type: 'array', minItems: 1, maxItems: 64, items: memoryHashItemSchema },
            maxCycleDrift: {
              type: 'integer',
              minimum: 0,
              maximum: 1_000_000_000,
              default: 0
            },
            checkEveryFrames: {
              type: 'integer',
              minimum: 1,
              maximum: MAX_FRAME_COUNT,
              default: 1000
            },
            progressEveryFrames: {
              type: 'integer',
              minimum: 1,
              maximum: MAX_FRAME_COUNT,
              default: 1000
            }
          },
          additionalProperties: false
        },
        includeReport: {
          type: 'boolean',
          default: false,
          description:
            'Write the flat reports/<runId>/ bundle (report.json, progress.json, progress.jsonl, assets/).'
        },
        reportName: {
          type: 'string',
          minLength: 1,
          maxLength: 80,
          pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$',
          description: 'Optional flat runId; requires includeReport:true or exportPath.'
        },
        exportPath: {
          type: 'string',
          minLength: 1,
          maxLength: 4096,
          description:
            'Project-relative .json export target; copies compact report.json atomically via project write; requires write permission (--project-write).'
        },
        overwrite: {
          type: 'boolean',
          default: false,
          description: 'Allow replacing an existing exportPath target (only valid with exportPath).'
        }
      },
      required: ['frames'],
      additionalProperties: false,
      $comment:
        'Runtime validation rejects unknown fields, invalid source/snapshot/buildId/version-mismatch/resume/warp combinations, invalid input/replay frames, duplicate or overlapping events, out-of-range checks/invariants/memoryWrites, reporting conflicts, and preflights permissions, export confinement and snapshot/build verification before any spawn or report directory creation. Keyboard input events are a capability error (VICE KEYBOARD_FEED only fills the KERNAL buffer).'
    },
    permission: 'emulator-control',
    parse: (args) => parseRunFramesRequest(runFramesArgsSchema.parse(args)),
    execute: async (args, ctx) => {
      const session = ctx.session
      const store = session.artifacts
      if (!store) {
        throw new Error(
          'run_frames needs the session artifact store; open a project before retrying.'
        )
      }
      const vice = session.vice as unknown as {
        live?: boolean
        state?: string
        runningBuild?: BuildIdentity
        lastOptions?: { model?: string }
      }
      const live =
        typeof vice.live === 'boolean'
          ? vice.live
          : vice.state === 'running' || vice.state === 'stopped'
      const videoStandard = currentVideoStandard(session)
      const createSession = overrides.createSession ?? (() => new ViceSession())
      const createControl =
        overrides.createControl ??
        ((input: {
          session: RunFramesSessionLike
          machine: MachineId
          videoStandard: 'PAL' | 'NTSC'
          artifacts: ArtifactStore
        }) =>
          new ViceControl({
            session: input.session as unknown as ViceSession,
            artifacts: input.artifacts,
            machine: input.machine,
            videoStandard: input.videoStandard
          }))
      const deps = {
        store,
        projectDir: session.projectDir ?? store.projectDir,
        defaultVideoStandard: videoStandard,
        ...(vice.lastOptions?.model !== undefined ? { defaultModel: vice.lastOptions.model } : {}),
        primary: {
          live,
          ...(vice.runningBuild !== undefined ? { runningBuild: vice.runningBuild } : {}),
          videoStandard,
          ...(vice.lastOptions?.model !== undefined ? { model: vice.lastOptions.model } : {}),
          session: session.vice as unknown as RunFramesSessionLike,
          control: session.control as unknown as RunFramesControlLike
        },
        ...(session.lastBuild !== undefined ? { lastBuild: session.lastBuild } : {}),
        serverVersion: SERVER_VERSION,
        permissions: permissionSet(session),
        createSession,
        createControl,
        ...(overrides.viceVersion !== undefined ? { viceVersion: overrides.viceVersion } : {}),
        ...(overrides.now !== undefined ? { now: overrides.now } : {}),
        ...(overrides.wallClock !== undefined ? { wallClock: overrides.wallClock } : {}),
        ...(overrides.newId !== undefined ? { newId: overrides.newId } : {}),
        ...(overrides.cleanupGraceMs !== undefined
          ? { cleanupGraceMs: overrides.cleanupGraceMs }
          : {}),
        ...(overrides.compactCapBytes !== undefined
          ? { compactCapBytes: overrides.compactCapBytes }
          : {}),
        withResume: <T>(fn: () => Promise<T>): Promise<T> => session.withResume(fn),
        signal: ctx.signal
      }
      return runRunFrames(args, deps)
    }
  }
}
