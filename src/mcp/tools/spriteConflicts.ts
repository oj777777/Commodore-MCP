// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod'
import {
  DEFAULT_SPRITE_CONFLICT_FRAMES,
  DEFAULT_SPRITE_CONFLICT_SAMPLE_EVERY_LINES,
  MAX_INLINE_SPRITE_CONFLICT_IMAGE_BYTES,
  MAX_SPRITE_CONFLICT_FRAMES,
  MAX_SPRITE_CONFLICT_INLINE_IMAGES,
  MAX_SPRITE_CONFLICT_SAMPLE_EVERY_LINES,
  MIN_SPRITE_CONFLICT_FRAMES,
  MIN_SPRITE_CONFLICT_SAMPLE_EVERY_LINES,
  UNSUPPORTED_SPRITE_CONFLICTS_MACHINE_MESSAGE,
  isSpriteConflictsMachine,
  resolveSpriteConflictsTarget,
  runSpriteConflicts,
  type SpriteConflictSession,
  type SpriteConflictTarget,
  type SpriteConflictsRequest,
  type SpriteConflictsResult
} from '../../core/main/vice/spriteConflicts'
import { ViceSession } from '../../core/main/vice/session'
import type { MachineId } from '../../core/shared/types'
import { SERVER_VERSION } from '../version'
import type { McpImage, McpToolDef } from './types'

const NO_STORE_MESSAGE =
  'Sprite conflict analysis needs the session artifact store; reopen the project before retrying.'

const spriteListSchema = z
  .array(z.number().int().min(0).max(7))
  .min(1)
  .max(8)
  .superRefine((value, ctx) => {
    if (new Set(value).size !== value.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [],
        message: 'sprites must not contain duplicates.'
      })
    }
  })

const spriteConflictsArgs = z
  .object({
    frames: z
      .number()
      .int()
      .min(MIN_SPRITE_CONFLICT_FRAMES)
      .max(MAX_SPRITE_CONFLICT_FRAMES)
      .default(DEFAULT_SPRITE_CONFLICT_FRAMES),
    sampleEveryLines: z
      .number()
      .int()
      .min(MIN_SPRITE_CONFLICT_SAMPLE_EVERY_LINES)
      .max(MAX_SPRITE_CONFLICT_SAMPLE_EVERY_LINES)
      .default(DEFAULT_SPRITE_CONFLICT_SAMPLE_EVERY_LINES),
    sprites: spriteListSchema.optional(),
    includeCollisions: z.boolean().default(false),
    resolvePixels: z.boolean().default(true),
    includeImage: z.boolean().default(false),
    includeReport: z.boolean().default(false),
    target: z.enum(['primary', 'isolated']).default('primary'),
    resume: z.boolean().default(false)
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.target === 'isolated' && value.resume === true) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['resume'],
        message: 'resume is only supported when target is "primary".'
      })
    }
  })

export type SpriteConflictsArgs = z.infer<typeof spriteConflictsArgs>

/** Injection seam so tool tests never spawn a real VICE child. */
export interface SpriteConflictsToolDeps {
  createSession?: () => SpriteConflictSession
}

function reportFileName(
  buildId: string,
  result: Pick<SpriteConflictsResult, 'frames' | 'resolution' | 'totals'>,
  includeCollisions: boolean
): string {
  const mode = result.resolution.overlapMode === 'pixels' ? 'pixels' : 'boxes'
  const collision = includeCollisions ? '-coll' : ''
  const safeBuildId = buildId.replace(/[^A-Za-z0-9]/g, '').slice(0, 12) || 'build'
  return (
    `sprite-conflicts-${safeBuildId}-${result.frames}f-` +
    `${result.resolution.sampleEveryLines}l-${mode}${collision}.png`
  )
}

/**
 * Sample VIC-II sprite state across raster lines and frames to report overlaps,
 * duplicate pointers/data, visibility/edge/wrap issues, multiplexer hazards
 * and optional opt-in collision latches, with a deterministic PNG report.
 */
export function spriteConflictTool(
  overrides: Partial<SpriteConflictsToolDeps> = {}
): McpToolDef<SpriteConflictsArgs> {
  const createSession: () => SpriteConflictSession =
    overrides.createSession ?? (() => new ViceSession())

  return {
    name: 'sprite_conflicts',
    description:
      'Analyze VIC-II sprite geometry, overlaps, duplicate pointers/data, visibility, multiplexer hazards and optional opt-in collision latches across sampled frames.',
    parameters: {
      type: 'object',
      properties: {
        frames: {
          type: 'integer',
          minimum: MIN_SPRITE_CONFLICT_FRAMES,
          maximum: MAX_SPRITE_CONFLICT_FRAMES,
          default: DEFAULT_SPRITE_CONFLICT_FRAMES,
          description: `Frames to sample, ${MIN_SPRITE_CONFLICT_FRAMES}-${MAX_SPRITE_CONFLICT_FRAMES} (default ${DEFAULT_SPRITE_CONFLICT_FRAMES}).`
        },
        sampleEveryLines: {
          type: 'integer',
          minimum: MIN_SPRITE_CONFLICT_SAMPLE_EVERY_LINES,
          maximum: MAX_SPRITE_CONFLICT_SAMPLE_EVERY_LINES,
          default: DEFAULT_SPRITE_CONFLICT_SAMPLE_EVERY_LINES,
          description: `Raster lines between samples, ${MIN_SPRITE_CONFLICT_SAMPLE_EVERY_LINES}-${MAX_SPRITE_CONFLICT_SAMPLE_EVERY_LINES} (default ${DEFAULT_SPRITE_CONFLICT_SAMPLE_EVERY_LINES}).`
        },
        sprites: {
          type: 'array',
          items: { type: 'integer', minimum: 0, maximum: 7 },
          minItems: 1,
          maxItems: 8,
          uniqueItems: true,
          description: 'Optional subset of sprite indices 0-7 to analyze; defaults to all eight.'
        },
        includeCollisions: {
          type: 'boolean',
          default: false,
          description:
            'Read sprite collision latches $d01e/$d01f at each sample (read-to-clear side effect; opt-in only).'
        },
        resolvePixels: {
          type: 'boolean',
          default: true,
          description:
            'Resolve overlap conflicts with sprite pixel masks from VIC-visible data (default true); false uses bounding boxes only.'
        },
        includeImage: {
          type: 'boolean',
          default: false,
          description:
            'Inline the deterministic sprite overlap map PNG through __mcpImages (at most one image).'
        },
        includeReport: {
          type: 'boolean',
          default: false,
          description:
            'Write the deterministic sprite overlap map PNG under reports/ and return its path, dimensions and sha256.'
        },
        target: {
          type: 'string',
          enum: ['primary', 'isolated'],
          default: 'primary',
          description:
            'primary samples the live verified session; isolated runs a fresh temporary VICE from the verified build without touching primary.'
        },
        resume: {
          type: 'boolean',
          default: false,
          description:
            'Resume the primary CPU after a successful primary run (primary only; default false).'
        }
      },
      required: [],
      additionalProperties: false
    },
    permission: 'emulator-control',
    parse: (args) => {
      const parsed = spriteConflictsArgs.parse(args)
      if (parsed.sprites === undefined) return parsed
      return { ...parsed, sprites: [...parsed.sprites].sort((left, right) => left - right) }
    },
    execute: async (args, ctx) => {
      const vice = ctx.session.vice
      const control = ctx.session.control as unknown as
        { videoStandard?: 'PAL' | 'NTSC'; machine?: MachineId } | undefined
      const machine =
        vice.runningBuild?.machine ??
        ctx.session.config?.machine ??
        control?.machine ??
        ('c64' as MachineId)
      if (!isSpriteConflictsMachine(machine)) {
        return {
          supported: false,
          machine,
          reason: UNSUPPORTED_SPRITE_CONFLICTS_MACHINE_MESSAGE
        }
      }

      const store = ctx.session.artifacts
      if (!store) throw new Error(NO_STORE_MESSAGE)
      const videoStandard = control?.videoStandard ?? ctx.session.videoStandard ?? 'PAL'
      const live =
        typeof vice.live === 'boolean'
          ? vice.live
          : vice.state === 'running' || vice.state === 'stopped'
      const target: SpriteConflictTarget = args.target
      const resolved = await resolveSpriteConflictsTarget(target, {
        store,
        primary: {
          live,
          ...(vice.runningBuild !== undefined ? { runningBuild: vice.runningBuild } : {})
        },
        ...(ctx.session.lastBuild !== undefined ? { lastBuild: ctx.session.lastBuild } : {}),
        videoStandard,
        ...(vice.lastOptions?.model !== undefined ? { model: vice.lastOptions.model } : {})
      })
      if (!isSpriteConflictsMachine(resolved.machine)) {
        return {
          supported: false,
          machine: resolved.machine,
          reason: UNSUPPORTED_SPRITE_CONFLICTS_MACHINE_MESSAGE
        }
      }

      const request: SpriteConflictsRequest = {
        target,
        build: resolved.identity,
        machine: resolved.machine,
        videoStandard: resolved.videoStandard,
        labels: resolved.labels,
        prgPath: resolved.prgPath,
        buildStore: store,
        ...(resolved.model !== undefined ? { model: resolved.model } : {}),
        ...(resolved.runAddress !== undefined ? { runAddress: resolved.runAddress } : {}),
        frames: args.frames,
        sampleEveryLines: args.sampleEveryLines,
        sprites: args.sprites ?? [0, 1, 2, 3, 4, 5, 6, 7],
        includeCollisions: args.includeCollisions,
        resolvePixels: args.resolvePixels,
        includeImage: args.includeImage,
        includeReport: args.includeReport,
        resume: args.resume,
        serverVersion: SERVER_VERSION
      }

      let image: { path: string; width: number; height: number; sha256: string } | undefined
      const raw = await runSpriteConflicts(request, {
        createSession,
        ...(target === 'primary' ? { primary: vice as unknown as SpriteConflictSession } : {}),
        finalizeResult: async (report) => {
          if (!args.includeReport) return
          if (report.png === undefined || report.renderInfo === undefined) {
            throw new Error(
              'Sprite conflict analysis report rendering did not produce a PNG; retry the run.'
            )
          }
          const stored = await store.write(
            'reports',
            reportFileName(resolved.identity.buildId, report, args.includeCollisions),
            report.png
          )
          image = {
            path: stored.path,
            width: report.renderInfo.width,
            height: report.renderInfo.height,
            sha256: report.renderInfo.sha256
          }
        }
      })
      const png = raw.png
      const base = { ...raw }
      delete base.png
      delete base.renderInfo
      const warnings = [...resolved.warnings, ...base.warnings]

      let images: McpImage[] = []
      if (args.includeImage) {
        if (png !== undefined && png.length <= MAX_INLINE_SPRITE_CONFLICT_IMAGE_BYTES) {
          images = [{ data: png.toString('base64'), mimeType: 'image/png' }]
        } else {
          warnings.push(
            'The sprite conflicts PNG exceeded the inline image size limit and was omitted from __mcpImages; use includeReport to store it.'
          )
        }
        images = images.slice(0, MAX_SPRITE_CONFLICT_INLINE_IMAGES)
      }

      return {
        ...base,
        warnings,
        ...(image !== undefined ? { image } : {}),
        ...(args.includeImage
          ? {
              __mcpImages: images,
              imagesOmitted: images.length === 0
            }
          : {})
      }
    }
  }
}

/** Compatibility alias for the pluralized module name. */
export const spriteConflictsTool = spriteConflictTool
