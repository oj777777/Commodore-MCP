// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod'
import type { ArtifactStore } from '../../core/main/vice/artifacts'
import { ViceControl } from '../../core/main/vice/control'
import {
  assertSpriteMuxPermissions,
  DEFAULT_MAX_WRITE_EVENTS,
  DEFAULT_SAMPLE_EVERY_LINES,
  DEFAULT_SPRITE_MUX_FRAMES,
  DEFAULT_SPRITE_MUX_TIMEOUT_MS,
  isSpriteMuxMachine,
  MAX_MAX_WRITE_EVENTS,
  MAX_SAMPLE_EVERY_LINES,
  MAX_SPRITE_MUX_FRAMES,
  MAX_SPRITE_MUX_TIMEOUT_MS,
  MIN_MAX_WRITE_EVENTS,
  MIN_SAMPLE_EVERY_LINES,
  MIN_SPRITE_MUX_FRAMES,
  MIN_SPRITE_MUX_TIMEOUT_MS,
  parseSpriteMuxRequest,
  runSpriteMuxCheck,
  UNSUPPORTED_SPRITE_MUX_MACHINE_MESSAGE,
  type SpriteMuxCheckResult,
  type SpriteMuxControlLike,
  type SpriteMuxDeps,
  type SpriteMuxPrimaryContext,
  type SpriteMuxRequest,
  type SpriteMuxSession
} from '../../core/main/vice/spriteMux'
import { ViceSession } from '../../core/main/vice/session'
import type { ToolPermission } from '../../core/shared/ai'
import type { BuildIdentity, MachineId } from '../../core/shared/types'
import type { McpSession } from '../session'
import { SERVER_VERSION } from '../version'
import type { McpToolDef } from './types'

const NO_STORE_MESSAGE =
  'sprite_mux_check needs the session artifact store; open a project before retrying.'

const limitsSchema = z
  .object({
    maxHardwareSlotsPerLine: z.number().int().min(1).max(8).optional(),
    maxVirtualSpritesPerLine: z.number().int().min(1).max(64).optional(),
    maxSwapsPerFrame: z.number().int().min(1).max(64).optional(),
    maxSwapWriteSpanCycles: z.number().int().min(1).max(100000).nullable().optional(),
    requireRolesForFullProof: z.boolean().optional()
  })
  .strict()

const roleRuleSelectorSchema = z.array(z.unknown()).max(16)

const roleRuleSchema = z
  .object({
    name: z.string().optional(),
    role: z.enum(['actor', 'aura', 'cosmetic']),
    priority: z.number().int().min(0).max(255).optional(),
    addresses: roleRuleSelectorSchema.optional(),
    pointers: roleRuleSelectorSchema.optional(),
    dataSha256: roleRuleSelectorSchema.optional()
  })
  .strict()

const spriteMuxArgsSchema = z
  .object({
    target: z.enum(['isolated', 'primary']).default('isolated'),
    source: z.enum(['last_build', 'running', 'build_id']).optional(),
    buildId: z.string().min(1).max(128).optional(),
    snapshot: z.string().min(1).max(4096).optional(),
    allowViceVersionMismatch: z.boolean().optional(),
    frames: z
      .number()
      .int()
      .min(MIN_SPRITE_MUX_FRAMES)
      .max(MAX_SPRITE_MUX_FRAMES)
      .default(DEFAULT_SPRITE_MUX_FRAMES),
    sampleEveryLines: z
      .number()
      .int()
      .min(MIN_SAMPLE_EVERY_LINES)
      .max(MAX_SAMPLE_EVERY_LINES)
      .default(DEFAULT_SAMPLE_EVERY_LINES),
    captureSpriteWrites: z.boolean().default(true),
    maxWriteEvents: z
      .number()
      .int()
      .min(MIN_MAX_WRITE_EVENTS)
      .max(MAX_MAX_WRITE_EVENTS)
      .default(DEFAULT_MAX_WRITE_EVENTS),
    sprites: z
      .array(z.number().int().min(0).max(7))
      .max(8)
      .refine((value) => new Set(value).size === value.length, 'sprites must be unique')
      .optional(),
    roleRules: z.array(roleRuleSchema).max(64).optional(),
    policy: z
      .enum([
        'observational',
        'mux_limits',
        'actors_auras_never_drop',
        'cosmetics_demote_lowest_first'
      ])
      .default('observational'),
    limits: limitsSchema.optional(),
    includeCollisions: z.boolean().default(false),
    includeReport: z.boolean().default(false),
    includeImage: z.boolean().default(false),
    includeSpriteSheet: z.boolean().default(false),
    includePerLine: z.boolean().default(false),
    reportName: z
      .string()
      .min(1)
      .max(80)
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/)
      .optional(),
    exportPath: z.string().min(1).max(4096).optional(),
    overwrite: z.boolean().default(false),
    resume: z.boolean().default(false),
    timeoutMs: z
      .number()
      .int()
      .min(MIN_SPRITE_MUX_TIMEOUT_MS)
      .max(MAX_SPRITE_MUX_TIMEOUT_MS)
      .default(DEFAULT_SPRITE_MUX_TIMEOUT_MS)
  })
  .strict()

export type SpriteMuxArgs = z.infer<typeof spriteMuxArgsSchema>

/** Injection seams so tool tests never spawn a real VICE child. */
export interface SpriteMuxToolDeps {
  createSession?: () => SpriteMuxSession
  createControl?: (input: {
    session: SpriteMuxSession
    machine: MachineId
    videoStandard: 'PAL' | 'NTSC'
    artifacts: ArtifactStore
  }) => SpriteMuxControlLike
  now?: () => Date
  wallClock?: () => number
  newId?: () => string
  viceVersion?: (machine: MachineId) => Promise<string> | string
  cleanupGraceMs?: number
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

function sessionMachine(session: McpSession): MachineId {
  const vice = session.vice as unknown as { runningBuild?: BuildIdentity }
  const control = session.control as unknown as { machine?: MachineId } | undefined
  return (
    vice.runningBuild?.machine ??
    session.config?.machine ??
    control?.machine ??
    ('c64' as MachineId)
  )
}

function wrapControl(control: ViceControl): SpriteMuxControlLike {
  return {
    restorePreparedSnapshot: (prepared) => control.restorePreparedSnapshot(prepared),
    pausePrimary: () => control.pausePrimary(),
    resumePrimary: (state, options) => control.resumePrimary(state, options)
  }
}

/**
 * Sample VIC-II line state and sprite register writes, evaluate mux policies
 * with roles/hazards/fallback, and emit optional deterministic reports/assets.
 * The factory is tested directly in Task 33; registration happens in Task 36.
 */
export function spriteMuxTool(
  overrides: Partial<SpriteMuxToolDeps> = {}
): McpToolDef<SpriteMuxRequest> {
  return {
    name: 'sprite_mux_check',
    description:
      'Trace VIC-II sprite line state and register writes, evaluate mux roles/limits/policies, and emit reports, PNGs and collision caveats.',
    parameters: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          enum: ['isolated', 'primary'],
          default: 'isolated',
          description:
            'isolated (default) spawns a temporary verified VICE; primary uses the live verified running session and stays stopped unless resume:true.'
        },
        source: {
          type: 'string',
          enum: ['last_build', 'running', 'build_id'],
          description:
            'Isolated build source: last_build (default), running (live verified primary build), or build_id (requires buildId); primary accepts omitted or running.'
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
            'Isolated-only verified snapshot cache name or permitted .vsf path; exclusive with source/buildId and requires emulator-write.'
        },
        allowViceVersionMismatch: {
          type: 'boolean',
          description:
            'Allow a snapshot manifest VICE version mismatch with a warning; valid only with snapshot.'
        },
        frames: {
          type: 'integer',
          minimum: MIN_SPRITE_MUX_FRAMES,
          maximum: MAX_SPRITE_MUX_FRAMES,
          default: DEFAULT_SPRITE_MUX_FRAMES,
          description: `Frames to sample, ${MIN_SPRITE_MUX_FRAMES}-${MAX_SPRITE_MUX_FRAMES} (default ${DEFAULT_SPRITE_MUX_FRAMES}).`
        },
        sampleEveryLines: {
          type: 'integer',
          minimum: MIN_SAMPLE_EVERY_LINES,
          maximum: MAX_SAMPLE_EVERY_LINES,
          default: DEFAULT_SAMPLE_EVERY_LINES,
          description:
            'Raster lines between line samples, 1..linesPerFrame-1 (PAL max 311, NTSC max 262; default 16); total samples <=60000.'
        },
        captureSpriteWrites: {
          type: 'boolean',
          default: true,
          description:
            'Arm 32 sprite-register/pointer store watchpoints for exact swaps and pointer-stale detection (default true).'
        },
        maxWriteEvents: {
          type: 'integer',
          minimum: MIN_MAX_WRITE_EVENTS,
          maximum: MAX_MAX_WRITE_EVENTS,
          default: DEFAULT_MAX_WRITE_EVENTS,
          description: `Maximum stored write trace events, 1-${MAX_MAX_WRITE_EVENTS} (default ${DEFAULT_MAX_WRITE_EVENTS}); overflow truncates the trace.`
        },
        sprites: {
          type: 'array',
          items: { type: 'integer', minimum: 0, maximum: 7 },
          maxItems: 8,
          uniqueItems: true,
          description:
            'Optional subset of unique sprite slots 0-7 to analyze; defaults to all eight.'
        },
        roleRules: {
          type: 'array',
          maxItems: 64,
          description:
            'Optional role rules (max 64 rules, 64 total selector entries): name?, role, priority?, addresses?, pointers?, dataSha256?; selectors OR, first match wins.',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', minLength: 1, maxLength: 48 },
              role: { type: 'string', enum: ['actor', 'aura', 'cosmetic'] },
              priority: { type: 'integer', minimum: 0, maximum: 255, default: 0 },
              addresses: {
                type: 'array',
                maxItems: 16,
                items: {
                  oneOf: [
                    { type: 'integer', minimum: 0, maximum: 65535 },
                    { type: 'string', pattern: '^(?:\\$|0x)[0-9a-fA-F]{1,4}$' }
                  ]
                }
              },
              pointers: {
                type: 'array',
                maxItems: 16,
                items: { type: 'integer', minimum: 0, maximum: 255 }
              },
              dataSha256: {
                type: 'array',
                maxItems: 16,
                items: { type: 'string', pattern: '^[0-9a-fA-F]{64}$' }
              }
            },
            required: ['role'],
            additionalProperties: false
          }
        },
        policy: {
          type: 'string',
          enum: [
            'observational',
            'mux_limits',
            'actors_auras_never_drop',
            'cosmetics_demote_lowest_first'
          ],
          default: 'observational',
          description:
            'Policy matrix: observational (GO only if measurement complete), mux_limits, actors_auras_never_drop or cosmetics_demote_lowest_first.'
        },
        limits: {
          type: 'object',
          properties: {
            maxHardwareSlotsPerLine: { type: 'integer', minimum: 1, maximum: 8, default: 8 },
            maxVirtualSpritesPerLine: { type: 'integer', minimum: 1, maximum: 64, default: 8 },
            maxSwapsPerFrame: { type: 'integer', minimum: 1, maximum: 64, default: 8 },
            maxSwapWriteSpanCycles: {
              type: ['integer', 'null'],
              minimum: 1,
              maximum: 100000,
              default: null
            },
            requireRolesForFullProof: { type: 'boolean', default: false }
          },
          additionalProperties: false,
          description: 'Strict mux policy limits; omitted fields use defaults 8/8/8/null/false.'
        },
        includeCollisions: {
          type: 'boolean',
          default: false,
          description:
            'Read cumulative collision latches $d01e/$d01f at samples only when true; raw observations with read-to-clear caveat, never policy input.'
        },
        includeReport: {
          type: 'boolean',
          default: false,
          description:
            'Write a flat reports/<runId>/report.json (kind sprite_mux_check) plus PNG assets under reports/<runId>/assets/.'
        },
        includeImage: {
          type: 'boolean',
          default: false,
          description:
            'Inline up to two deterministic PNGs through __mcpImages (timeline first, then sheet; <=1 MiB each); cache under frames/ when reporting is disabled.'
        },
        includeSpriteSheet: {
          type: 'boolean',
          default: false,
          description:
            'Generate the deterministic sprite sheet PNG (reports assets when reporting, otherwise frames/sprite-mux-sheet-*.png).'
        },
        includePerLine: {
          type: 'boolean',
          default: false,
          description: 'Include perLine rows capped at 10000 entries with omittedLines totals.'
        },
        reportName: {
          type: 'string',
          minLength: 1,
          maxLength: 80,
          pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$',
          description:
            'Complete flat runId for reports; requires includeReport:true or exportPath; existing reports/<runId>/ conflicts reject preflight.'
        },
        exportPath: {
          type: 'string',
          minLength: 1,
          maxLength: 4096,
          description:
            'Project-relative .json export target; copies compact report atomically via F5 project write; PNGs are not copied; requires write.'
        },
        overwrite: {
          type: 'boolean',
          default: false,
          description: 'Allow replacing an existing exportPath target (only valid with exportPath).'
        },
        resume: {
          type: 'boolean',
          default: false,
          description:
            'Resume the primary CPU after a completed run and report finalization when it was running (primary only; default false).'
        },
        timeoutMs: {
          type: 'integer',
          minimum: MIN_SPRITE_MUX_TIMEOUT_MS,
          maximum: MAX_SPRITE_MUX_TIMEOUT_MS,
          default: DEFAULT_SPRITE_MUX_TIMEOUT_MS,
          description: `Wall timeout ${MIN_SPRITE_MUX_TIMEOUT_MS}-${MAX_SPRITE_MUX_TIMEOUT_MS} ms (default ${DEFAULT_SPRITE_MUX_TIMEOUT_MS}); timeout/cancel returns structured partial results.`
        }
      },
      required: [],
      additionalProperties: false,
      $comment:
        'Preflights permissions (emulator-control; emulator-write for snapshot; write for exportPath), export confinement, reportName conflicts, snapshot/build/identity and sample plan caps before any spawn or artifact write. Only C64/C128 are supported; other machines return {supported:false,machine,reason} after schema validation. Inline images are capped at 2 files and 1 MiB each; role policies and collision caveats are documented in the manual.'
    },
    permission: 'emulator-control',
    parse: (args) => parseSpriteMuxRequest(spriteMuxArgsSchema.parse(args)),
    execute: async (args, ctx): Promise<SpriteMuxCheckResult> => {
      const session = ctx.session
      const permissions = permissionSet(session)
      assertSpriteMuxPermissions(args, permissions)
      const machine = sessionMachine(session)
      if (!isSpriteMuxMachine(machine)) {
        return {
          supported: false,
          machine,
          reason: UNSUPPORTED_SPRITE_MUX_MACHINE_MESSAGE
        }
      }
      const store = session.artifacts
      if (!store) throw new Error(NO_STORE_MESSAGE)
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
          session: SpriteMuxSession
          machine: MachineId
          videoStandard: 'PAL' | 'NTSC'
          artifacts: ArtifactStore
        }) =>
          wrapControl(
            new ViceControl({
              session: input.session as unknown as ViceSession,
              artifacts: input.artifacts,
              machine: input.machine,
              videoStandard: input.videoStandard
            })
          ))
      const primary: SpriteMuxPrimaryContext = {
        live,
        ...(vice.runningBuild !== undefined ? { runningBuild: vice.runningBuild } : {}),
        videoStandard,
        ...(vice.lastOptions?.model !== undefined ? { model: vice.lastOptions.model } : {}),
        session: session.vice as unknown as SpriteMuxSession,
        control: session.control as unknown as SpriteMuxControlLike
      }
      const deps: SpriteMuxDeps = {
        store,
        projectDir: session.projectDir ?? store.projectDir,
        defaultVideoStandard: videoStandard,
        ...(vice.lastOptions?.model !== undefined ? { defaultModel: vice.lastOptions.model } : {}),
        primary,
        ...(session.lastBuild !== undefined ? { lastBuild: session.lastBuild } : {}),
        serverVersion: SERVER_VERSION,
        permissions,
        createSession,
        createControl,
        ...(overrides.viceVersion !== undefined ? { viceVersion: overrides.viceVersion } : {}),
        ...(overrides.now !== undefined ? { now: overrides.now } : {}),
        ...(overrides.wallClock !== undefined ? { wallClock: overrides.wallClock } : {}),
        ...(overrides.newId !== undefined ? { newId: overrides.newId } : {}),
        ...(overrides.cleanupGraceMs !== undefined
          ? { cleanupGraceMs: overrides.cleanupGraceMs }
          : {}),
        signal: ctx.signal
      }
      return await runSpriteMuxCheck(args, deps)
    }
  }
}
