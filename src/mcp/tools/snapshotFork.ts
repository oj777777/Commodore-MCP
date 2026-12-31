// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { z } from 'zod'
import type { ArtifactStore } from '../../core/main/vice/artifacts'
import { ViceControl } from '../../core/main/vice/control'
import {
  parseSnapshotForkRequest,
  runSnapshotFork,
  type SnapshotForkControlLike,
  type SnapshotForkRequest,
  type SnapshotForkSessionLike
} from '../../core/main/vice/snapshotFork'
import { ViceSession } from '../../core/main/vice/session'
import type { ToolPermission } from '../../core/shared/ai'
import type { BuildIdentity, MachineId } from '../../core/shared/types'
import type { McpSession } from '../session'
import { SERVER_VERSION } from '../version'
import type { McpToolDef } from './types'

const MAX_TRIALS = 1000
const MAX_FRAME_COUNT = 1_000_000
const MAX_CONCURRENCY = 32
const MIN_TIMEOUT_MS = 1_000
const MAX_TIMEOUT_MS = 3_600_000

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

const runFields = {
  frames: z.number().int().min(1).max(MAX_FRAME_COUNT).optional(),
  boundaryLine: z.number().int().min(1).max(0xffff).optional(),
  warp: z.boolean().optional(),
  input: inputSchema.optional(),
  memoryWrites: z.array(memoryWriteSchema).min(1).max(16).optional(),
  checks: checksSchema.optional(),
  invariants: invariantsSchema.optional()
}

const runSchema = z.object(runFields).strict()

const trialSchema = z
  .object({
    id: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/),
    label: z.string().min(1).max(80).optional(),
    ...runFields
  })
  .strict()

const snapshotForkArgsSchema = z
  .object({
    snapshot: z.string().min(1).max(4096).optional(),
    from: z.literal('primary').optional(),
    allowViceVersionMismatch: z.boolean().optional(),
    branches: z.number().int().min(1).max(MAX_TRIALS).optional(),
    trials: z.array(trialSchema).min(1).max(MAX_TRIALS).optional(),
    run: runSchema.optional(),
    concurrency: z.number().int().min(1).max(MAX_CONCURRENCY).optional(),
    workerMode: z.enum(['reuse', 'fresh']).default('reuse'),
    failFast: z.boolean().default(false),
    progressEveryTrials: z.number().int().min(1).max(1000).default(1),
    timeoutMs: z.number().int().min(MIN_TIMEOUT_MS).max(MAX_TIMEOUT_MS).optional(),
    overallTimeoutMs: z.number().int().min(MIN_TIMEOUT_MS).max(MAX_TIMEOUT_MS).optional(),
    includeReport: z.boolean().default(false),
    reportName: z.string().min(1).max(80).optional(),
    exportPath: z.string().min(1).max(4096).optional(),
    overwrite: z.boolean().default(false)
  })
  .strict()

/** Injection seams so tool tests never spawn a real VICE child. */
export interface SnapshotForkToolDeps {
  createSession?: () => SnapshotForkSessionLike
  createControl?: (input: {
    session: SnapshotForkSessionLike
    machine: MachineId
    videoStandard: 'PAL' | 'NTSC'
    artifacts: ArtifactStore
  }) => SnapshotForkControlLike
  now?: () => Date
  wallClock?: () => number
  newId?: () => string
  viceVersion?: (machine: MachineId) => Promise<string> | string
  cleanupGraceMs?: number
  compactCapBytes?: number
  availableParallelism?: () => number
  freeMemBytes?: () => number
  hiddenStateReuseDeterministic?: boolean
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
 * Run the same restored snapshot as independent trials across a bounded VICE
 * worker pool with shared defaults, checks, invariants, progress and reports.
 * The factory is tested directly; registration happens in Task 36.
 */
export function snapshotForkTool(
  overrides: Partial<SnapshotForkToolDeps> = {}
): McpToolDef<SnapshotForkRequest> {
  return {
    name: 'snapshot_fork',
    description:
      'Run a restored snapshot across bounded VICE worker trials with shared defaults, checks, invariants, progress and reports.',
    parameters: {
      type: 'object',
      properties: {
        snapshot: {
          type: 'string',
          minLength: 1,
          maxLength: 4096,
          description:
            'Snapshot cache name or permitted .vsf path; exclusive with from:"primary"; requires emulator-write (--full or --agent).'
        },
        from: {
          type: 'string',
          enum: ['primary'],
          description:
            'Capture a temporary snapshot from the live verified primary session; exclusive with snapshot; requires emulator-write (--full or --agent).'
        },
        allowViceVersionMismatch: {
          type: 'boolean',
          description:
            'Allow a snapshot manifest VICE version mismatch with a warning; valid only with snapshot.'
        },
        branches: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_TRIALS,
          description:
            'Generate branch-0001..branch-NNNN trials; requires run.frames; exclusive with trials.'
        },
        trials: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_TRIALS,
          description:
            'Explicit trials with unique safe ids and optional labels; each trial overrides run by shallow replacement; exclusive with branches.',
          items: {
            type: 'object',
            properties: {
              id: {
                type: 'string',
                minLength: 1,
                maxLength: 64,
                pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'
              },
              label: { type: 'string', minLength: 1, maxLength: 80 },
              frames: { type: 'integer', minimum: 1, maximum: MAX_FRAME_COUNT },
              boundaryLine: { type: 'integer', minimum: 1, maximum: 65535 },
              warp: { type: 'boolean' },
              input: {
                type: 'object',
                properties: {
                  events: {
                    type: 'array',
                    maxItems: MAX_FRAME_COUNT,
                    items: { type: 'object', additionalProperties: true }
                  },
                  replayId: { type: 'string', minLength: 1, maxLength: 80 }
                },
                additionalProperties: false
              },
              memoryWrites: {
                type: 'array',
                minItems: 1,
                maxItems: 16,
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
                  memory: {
                    type: 'array',
                    minItems: 1,
                    maxItems: 64,
                    items: memoryHashItemSchema
                  },
                  assertions: {
                    type: 'array',
                    minItems: 1,
                    maxItems: 64,
                    items: waitConditionSchema
                  }
                },
                additionalProperties: false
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
                      ticksPerFrame: {
                        type: 'integer',
                        minimum: 1,
                        maximum: 100,
                        default: 1
                      },
                      maxMissed: {
                        type: 'integer',
                        minimum: 0,
                        maximum: 1000000,
                        default: 0
                      },
                      modulo: { type: 'integer', minimum: 2, maximum: 65536 }
                    },
                    additionalProperties: false
                  },
                  memory: {
                    type: 'array',
                    minItems: 1,
                    maxItems: 64,
                    items: memoryHashItemSchema
                  },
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
              }
            },
            required: ['id'],
            additionalProperties: false
          }
        },
        run: {
          type: 'object',
          properties: {
            frames: { type: 'integer', minimum: 1, maximum: MAX_FRAME_COUNT },
            boundaryLine: { type: 'integer', minimum: 1, maximum: 65535 },
            warp: { type: 'boolean' },
            input: {
              type: 'object',
              properties: {
                events: {
                  type: 'array',
                  maxItems: MAX_FRAME_COUNT,
                  items: { type: 'object', additionalProperties: true }
                },
                replayId: { type: 'string', minLength: 1, maxLength: 80 }
              },
              additionalProperties: false
            },
            memoryWrites: {
              type: 'array',
              minItems: 1,
              maxItems: 16,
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
                memory: {
                  type: 'array',
                  minItems: 1,
                  maxItems: 64,
                  items: memoryHashItemSchema
                },
                assertions: {
                  type: 'array',
                  minItems: 1,
                  maxItems: 64,
                  items: waitConditionSchema
                }
              },
              additionalProperties: false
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
                    ticksPerFrame: {
                      type: 'integer',
                      minimum: 1,
                      maximum: 100,
                      default: 1
                    },
                    maxMissed: {
                      type: 'integer',
                      minimum: 0,
                      maximum: 1000000,
                      default: 0
                    },
                    modulo: { type: 'integer', minimum: 2, maximum: 65536 }
                  },
                  additionalProperties: false
                },
                memory: {
                  type: 'array',
                  minItems: 1,
                  maxItems: 64,
                  items: memoryHashItemSchema
                },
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
            }
          },
          additionalProperties: false,
          $comment:
            'Shared defaults with no id/label; trial fields override by shallow replacement. frames 1..1,000,000; boundaryLine 1..linesPerFrame-1; memoryWrites 1..16 writes each 1..4096 bytes total <=65536; checks/invariants use the run_frames shapes and limits.'
        },
        concurrency: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_CONCURRENCY,
          description:
            'Requested workers 1-32; default min(8, max(1, availableParallelism()-1)); effective concurrency is clamped by total trials and half of free memory / 128 MiB.'
        },
        workerMode: {
          type: 'string',
          enum: ['reuse', 'fresh'],
          default: 'reuse',
          description:
            'reuse keeps workers and UNDUMPs the snapshot per trial; fresh spawns and stops one worker per trial. Hidden SID/audio state may be routed to fresh workers when reuse determinism is unproven (uses fresh workers for gone/hidden cases).'
        },
        failFast: {
          type: 'boolean',
          default: false,
          description:
            'Stop scheduling on the first ok:false trial, cancel running workers at the next chunk boundary and skip unscheduled trials.'
        },
        progressEveryTrials: {
          type: 'integer',
          minimum: 1,
          maximum: 1000,
          default: 1,
          description:
            'Write a progress.jsonl cadence line every N completed trials and always write the final update.'
        },
        timeoutMs: {
          type: 'integer',
          minimum: MIN_TIMEOUT_MS,
          maximum: MAX_TIMEOUT_MS,
          description:
            'Per-trial wall timeout 1000-3600000 ms; default min(3600000, max(60000, ceil(maxTrialFrames*8)+30000)).'
        },
        overallTimeoutMs: {
          type: 'integer',
          minimum: MIN_TIMEOUT_MS,
          maximum: MAX_TIMEOUT_MS,
          description:
            'Overall run wall timeout 1000-3600000 ms; default min(3600000, max(120000, ceil(totalTrials/effectiveConcurrency)*(timeoutMs+5000))).'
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
      additionalProperties: false,
      $comment:
        'Runtime validation enforces exactly one of snapshot XOR from:"primary" and branches XOR trials; strict unknown fields; expanded input events <=1,000,000 across trials; request JSON <=16 MiB; per-trial memoryWrites/checks/invariants limits; VICE version and build identity checks; reporting/overwrite conflicts; permissions (emulator-control static, emulator-write always, write for exportPath) and export confinement preflight before spawn/temp/report directories. Keyboard input events are a capability error (VICE KEYBOARD_FEED only fills the KERNAL buffer).'
    },
    permission: 'emulator-control',
    parse: (args) => {
      if (typeof args === 'object' && args !== null) {
        let bytes: number
        try {
          bytes = Buffer.byteLength(JSON.stringify(args), 'utf8')
        } catch (error) {
          throw new Error(
            `Snapshot fork request must be JSON-serializable: ${
              error instanceof Error ? error.message : String(error)
            }`,
            { cause: error }
          )
        }
        if (bytes > 16 * 1024 * 1024) {
          throw new Error('Snapshot fork request JSON exceeds the 16 MiB limit.')
        }
      }
      return parseSnapshotForkRequest(snapshotForkArgsSchema.parse(args), {
        ...(overrides.availableParallelism !== undefined
          ? { availableParallelism: overrides.availableParallelism }
          : {}),
        ...(overrides.freeMemBytes !== undefined ? { freeMemBytes: overrides.freeMemBytes } : {})
      })
    },
    execute: async (args, ctx) => {
      const session = ctx.session
      const store = session.artifacts
      if (!store) {
        throw new Error(
          'snapshot_fork needs the session artifact store; open a project before retrying.'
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
      const createSession =
        overrides.createSession ?? (() => new ViceSession() as unknown as SnapshotForkSessionLike)
      const createControl =
        overrides.createControl ??
        ((input: {
          session: SnapshotForkSessionLike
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
          session: session.vice as unknown as SnapshotForkSessionLike,
          control: session.control as unknown as SnapshotForkControlLike
        },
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
        ...(overrides.availableParallelism !== undefined
          ? { availableParallelism: overrides.availableParallelism }
          : {}),
        ...(overrides.freeMemBytes !== undefined ? { freeMemBytes: overrides.freeMemBytes } : {}),
        ...(overrides.hiddenStateReuseDeterministic !== undefined
          ? { hiddenStateReuseDeterministic: overrides.hiddenStateReuseDeterministic }
          : {}),
        signal: ctx.signal
      }
      return runSnapshotFork(args, deps)
    }
  }
}
