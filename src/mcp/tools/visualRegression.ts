// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod'
import {
  DEFAULT_VISUAL_REGION,
  MAX_VISUAL_CHANGED_PIXELS,
  MAX_VISUAL_FRAMES,
  MAX_VISUAL_MASKS,
  MAX_VISUAL_NAME_LENGTH,
  approveVisualRegression,
  compareVisualRegression,
  deleteVisualBaseline,
  listVisualBaselines,
  normalizeVisualAfter,
  preflightVisualExport,
  selectVisualInlineImages,
  validateVisualName,
  type VisualAfter,
  type VisualCaptureSession,
  type VisualMask,
  type VisualRegion,
  type VisualToleranceInput
} from '../../core/main/vice/visualRegression'
import { verifyBuildArtifact } from '../../core/main/vice/buildStore'
import type { Region } from '../../core/main/vice/capture'
import type { BuildIdentity } from '../../core/shared/types'
import { SERVER_VERSION } from '../version'
import type { McpSession } from '../session'
import type { McpImage, McpToolDef } from './types'

const NO_PROJECT_MESSAGE = 'No project is open. Call project_open first.'
const COMPARE_PERMISSION_MESSAGE =
  'Visual regression compare requires the emulator-control permission; start the server with --emulator-control or --agent.'
const APPROVE_WRITE_MESSAGE =
  'Visual regression approve requires the write permission; start the server with --project-write.'
const APPROVE_CONTROL_MESSAGE =
  'Visual regression approve requires the emulator-control permission; start the server with --emulator-control or --agent.'
const DELETE_WRITE_MESSAGE =
  'Visual regression delete requires the write permission; start the server with --project-write.'
const EXPORT_WRITE_MESSAGE =
  'Visual regression export requires the write permission; start the server with --project-write.'

const regionSchema = z
  .object({
    x: z.number().int().min(0).max(319),
    y: z.number().int().min(0).max(199),
    width: z.number().int().min(1).max(320),
    height: z.number().int().min(1).max(200)
  })
  .strict()
  .superRefine((region, ctx) => {
    if (region.x + region.width > 320) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['width'],
        message: 'Region x + width must be at most 320.'
      })
    }
    if (region.y + region.height > 200) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['height'],
        message: 'Region y + height must be at most 200.'
      })
    }
  })

const maskSchema = z
  .object({
    x: z.number().int().min(0).max(319),
    y: z.number().int().min(0).max(199),
    width: z.number().int().min(1).max(320),
    height: z.number().int().min(1).max(200)
  })
  .strict()
  .superRefine((mask, ctx) => {
    if (mask.x + mask.width > 320) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['width'],
        message: 'Mask x + width must be at most 320.'
      })
    }
    if (mask.y + mask.height > 200) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['height'],
        message: 'Mask y + height must be at most 200.'
      })
    }
  })

const toleranceSchema = z
  .object({
    channelDelta: z.number().int().min(0).max(255).optional(),
    maxChangedPixels: z.number().int().min(0).max(MAX_VISUAL_CHANGED_PIXELS).optional(),
    maxPercent: z.number().min(0).max(100).optional()
  })
  .strict()

const afterSchema = z
  .object({
    frames: z.number().int().min(0).max(MAX_VISUAL_FRAMES).optional(),
    align: z.boolean().optional()
  })
  .strict()

const visualRegressionArgs = z
  .object({
    action: z.enum(['compare', 'approve', 'list', 'delete']).default('compare'),
    name: z.string().optional(),
    tolerance: toleranceSchema.optional(),
    masks: z.array(maskSchema).max(MAX_VISUAL_MASKS).optional(),
    region: regionSchema.optional(),
    after: afterSchema.optional(),
    crop: z.enum(['standard', 'legacy']).optional(),
    frames: z.number().int().min(0).max(MAX_VISUAL_FRAMES).optional(),
    align: z.boolean().optional(),
    force: z.boolean().default(false),
    requireSameBuild: z.boolean().default(false),
    includeDiff: z.boolean().default(true),
    includeImage: z.boolean().default(false),
    exportPath: z.string().min(1).max(4096).optional(),
    exportCurrent: z.boolean().default(false),
    overwrite: z.boolean().default(false)
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.after !== undefined && (value.frames !== undefined || value.align !== undefined)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['after'],
        message: 'after cannot be combined with top-level frames or align.'
      })
    }
    if (value.action === 'compare' && value.crop !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['crop'],
        message:
          'Visual regression compare has no crop override; the baseline cropMode is always used.'
      })
    }
    if (value.action !== 'compare') {
      if (value.exportPath !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['exportPath'],
          message: `Visual regression exportPath is only supported for compare, not action "${value.action}".`
        })
      }
      if (value.exportCurrent) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['exportCurrent'],
          message: `Visual regression exportCurrent is only supported for compare, not action "${value.action}".`
        })
      }
      if (value.overwrite) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['overwrite'],
          message: `Visual regression overwrite is only supported for compare, not action "${value.action}".`
        })
      }
    }
    if (value.exportCurrent && value.exportPath === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['exportCurrent'],
        message: 'Visual regression exportCurrent requires exportPath.'
      })
    }
    if (value.overwrite && value.exportPath === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['overwrite'],
        message: 'Visual regression overwrite requires exportPath.'
      })
    }
    if (value.action !== 'list' && value.name === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['name'],
        message: `Visual regression ${value.action} requires name.`
      })
    }
    if (value.name !== undefined) {
      try {
        validateVisualName(value.name)
      } catch (error) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['name'],
          message: error instanceof Error ? error.message : String(error)
        })
      }
    }
  })

export interface VisualRegressionArgs {
  action: 'compare' | 'approve' | 'list' | 'delete'
  name?: string
  tolerance?: VisualToleranceInput
  masks?: VisualMask[]
  region?: VisualRegion
  after?: VisualAfter
  crop?: 'standard' | 'legacy'
  force: boolean
  requireSameBuild: boolean
  includeDiff: boolean
  includeImage: boolean
  exportPath?: string
  exportCurrent: boolean
  overwrite: boolean
}

export interface VisualRegressionToolDeps {
  now?: () => Date
  newId?: () => string
}

function parseArgs(raw: unknown): VisualRegressionArgs {
  const parsed = visualRegressionArgs.parse(raw)
  const rawAfter =
    parsed.after ??
    (parsed.frames !== undefined || parsed.align !== undefined
      ? {
          ...(parsed.frames !== undefined ? { frames: parsed.frames } : {}),
          ...(parsed.align !== undefined ? { align: parsed.align } : {})
        }
      : undefined)
  const after = normalizeVisualAfter(rawAfter)
  return {
    action: parsed.action,
    ...(parsed.name !== undefined ? { name: parsed.name } : {}),
    ...(parsed.tolerance !== undefined ? { tolerance: parsed.tolerance } : {}),
    ...(parsed.masks !== undefined ? { masks: parsed.masks } : {}),
    ...(parsed.region !== undefined ? { region: parsed.region } : {}),
    ...(after !== undefined ? { after } : {}),
    ...(parsed.crop !== undefined ? { crop: parsed.crop } : {}),
    force: parsed.force,
    requireSameBuild: parsed.requireSameBuild,
    includeDiff: parsed.includeDiff,
    includeImage: parsed.includeImage,
    ...(parsed.exportPath !== undefined ? { exportPath: parsed.exportPath } : {}),
    exportCurrent: parsed.exportCurrent,
    overwrite: parsed.overwrite
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function sentence(message: string): string {
  const trimmed = message.trim()
  if (trimmed === '') return 'The visual regression operation failed.'
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`
}

function requirePermission(
  ctx: { session: McpSession },
  permission: 'emulator-control' | 'write',
  message: string
): void {
  if (!ctx.session.allows(permission)) throw new Error(message)
}

function currentVideoStandard(ctx: { session: McpSession }): 'PAL' | 'NTSC' {
  const session = ctx.session as unknown as {
    videoStandard?: 'PAL' | 'NTSC'
    control?: { videoStandard?: 'PAL' | 'NTSC' }
  }
  const value = session.videoStandard ?? session.control?.videoStandard ?? 'PAL'
  if (value !== 'PAL' && value !== 'NTSC') {
    throw new Error('Visual regression video standard must be PAL or NTSC.')
  }
  return value
}

function knownBuildIdentity(session: McpSession): BuildIdentity | null {
  const vice = session.vice as unknown as { runningBuild?: BuildIdentity } | undefined
  if (vice?.runningBuild) return vice.runningBuild
  const last = session.lastBuild
  return last?.ok === true ? (last.artifacts.build ?? null) : null
}

async function resolveLiveBuild(
  ctx: { session: McpSession },
  action: 'compare' | 'approve'
): Promise<BuildIdentity> {
  const vice = ctx.session.vice as unknown as
    | {
        live?: boolean
        runningBuild?: BuildIdentity
      }
    | undefined
  if (!vice?.live || !vice.runningBuild) {
    throw new Error(
      `Visual regression ${action} requires a live primary session with a verified running build identity; call run or start first.`
    )
  }
  const identity = vice.runningBuild
  try {
    await verifyBuildArtifact(ctx.session.artifacts, identity)
  } catch (error) {
    throw new Error(sentence(errorMessage(error)), { cause: error })
  }
  return identity
}

function captureAdapter(ctx: { session: McpSession }): VisualCaptureSession {
  const vice = ctx.session.vice
  const control = ctx.session.control
  return {
    isRunning: () => vice.state === 'running',
    pause: async () => {
      await vice.pause()
    },
    resume: async () => {
      await vice.run()
    },
    frameAdvance: async (options) => {
      const result = await control.frameAdvance(options)
      return {
        completed: result.completed,
        framesAdvanced: result.framesAdvanced,
        ...(result.breakpoint ? { breakpoint: result.breakpoint } : {})
      }
    },
    captureRegion: async (region: Region, options?: { crop?: 'standard' | 'legacy' }) =>
      control.captureRegion(region, options)
  }
}

function attachImages(
  result: Record<string, unknown>,
  selection: { images: McpImage[]; omitted: boolean; warnings: string[] },
  requested: boolean
): Record<string, unknown> {
  const warnings = [...((result.warnings as string[] | undefined) ?? []), ...selection.warnings]
  return {
    ...result,
    warnings,
    ...(requested ? { __mcpImages: selection.images, imagesOmitted: selection.omitted } : {})
  }
}

/**
 * Compare live VIC-II captures with approved project visual baselines, or
 * approve, list and delete confined baseline PNG and manifest pairs.
 */
export function visualRegressionTool(
  overrides: Partial<VisualRegressionToolDeps> = {}
): McpToolDef<VisualRegressionArgs> {
  return {
    name: 'visual_regression',
    description:
      'Compare live VIC-II captures with approved project visual baselines, or approve, list and delete confined baseline PNG and manifest pairs.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['compare', 'approve', 'list', 'delete'],
          default: 'compare',
          description:
            'Action: compare against a baseline (default), approve a baseline, list baselines or delete one.'
        },
        name: {
          type: 'string',
          description: `Safe baseline name (1-${MAX_VISUAL_NAME_LENGTH} chars; required for compare, approve and delete).`
        },
        tolerance: {
          type: 'object',
          properties: {
            channelDelta: {
              type: 'integer',
              minimum: 0,
              maximum: 255,
              description:
                'Per-channel RGB delta above which a pixel counts as changed (default 0).'
            },
            maxChangedPixels: {
              type: 'integer',
              minimum: 0,
              maximum: MAX_VISUAL_CHANGED_PIXELS,
              description: 'Maximum changed pixels allowed outside masks (default 0).'
            },
            maxPercent: {
              type: 'number',
              minimum: 0,
              maximum: 100,
              description: 'Maximum changed percent allowed outside masks (default 0).'
            }
          },
          additionalProperties: false,
          description:
            'Tolerance for approve storage or per-compare override; omitted fields default to 0 on approve and keep manifest values on compare.'
        },
        masks: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              x: { type: 'integer', minimum: 0, maximum: 319 },
              y: { type: 'integer', minimum: 0, maximum: 199 },
              width: { type: 'integer', minimum: 1, maximum: 320 },
              height: { type: 'integer', minimum: 1, maximum: 200 }
            },
            required: ['x', 'y', 'width', 'height'],
            additionalProperties: false
          },
          minItems: 0,
          maxItems: MAX_VISUAL_MASKS,
          description:
            'Image-local rectangles excluded from diff counts; approved with the baseline or overridden for one compare.'
        },
        region: {
          type: 'object',
          properties: {
            x: { type: 'integer', minimum: 0, maximum: 319 },
            y: { type: 'integer', minimum: 0, maximum: 199 },
            width: { type: 'integer', minimum: 1, maximum: 320 },
            height: { type: 'integer', minimum: 1, maximum: 200 }
          },
          required: ['x', 'y', 'width', 'height'],
          additionalProperties: false,
          description: `Display region captured at scale 1 (default full ${DEFAULT_VISUAL_REGION.width}x${DEFAULT_VISUAL_REGION.height} display).`
        },
        after: {
          type: 'object',
          properties: {
            frames: {
              type: 'integer',
              minimum: 0,
              maximum: MAX_VISUAL_FRAMES,
              description: 'Deterministic frame boundaries to advance before capture (default 0).'
            },
            align: {
              type: 'boolean',
              description:
                'Align to a frame boundary before advancing/capturing when after is present (default true).'
            }
          },
          additionalProperties: false,
          description:
            'Optional deterministic timing: when present, aligns to a frame boundary and advances frames before capture.'
        },
        frames: {
          type: 'integer',
          minimum: 0,
          maximum: MAX_VISUAL_FRAMES,
          description: 'Alias for after.frames when after is omitted.'
        },
        align: {
          type: 'boolean',
          description: 'Alias for after.align when after is omitted.'
        },
        crop: {
          type: 'string',
          enum: ['standard', 'legacy'],
          description:
            'Approve-only baseline crop mode (default standard); compare always uses the baseline cropMode.'
        },
        force: {
          type: 'boolean',
          default: false,
          description:
            'Overwrite an existing baseline on approve, or warn and compare across machine/video-standard mismatches.'
        },
        requireSameBuild: {
          type: 'boolean',
          default: false,
          description:
            'Refuse compare when createdWithBuild differs from the current verified build (not bypassed by force).'
        },
        includeDiff: {
          type: 'boolean',
          default: true,
          description:
            'Render and store a deterministic highlighted diff PNG under diffs/ and inline it when within limits.'
        },
        includeImage: {
          type: 'boolean',
          default: false,
          description: 'Inline the current captured PNG (or approved baseline on approve).'
        },
        exportPath: {
          type: 'string',
          minLength: 1,
          maxLength: 4096,
          description:
            'Project-relative compare export directory; writes difference.png and optionally current.png.'
        },
        exportCurrent: {
          type: 'boolean',
          default: false,
          description:
            'On compare with exportPath, also write current.png; requires exportPath (default false).'
        },
        overwrite: {
          type: 'boolean',
          default: false,
          description:
            'Allow compare export to replace existing target files atomically; requires exportPath.'
        }
      },
      additionalProperties: false
    },
    permission: 'read',
    parse: (args) => parseArgs(args),
    execute: async (args, ctx) => {
      const projectDir = ctx.session.projectDir
      if (!projectDir) throw new Error(NO_PROJECT_MESSAGE)

      if (args.action === 'list') {
        const listed = await listVisualBaselines(projectDir)
        return {
          action: 'list',
          ok: true,
          build: knownBuildIdentity(ctx.session),
          serverVersion: SERVER_VERSION,
          baselines: listed.baselines,
          warnings: listed.warnings
        }
      }

      if (args.action === 'delete') {
        requirePermission(ctx, 'write', DELETE_WRITE_MESSAGE)
        const name = args.name as string
        const deleted = await deleteVisualBaseline(projectDir, name)
        return {
          action: 'delete',
          ok: true,
          build: knownBuildIdentity(ctx.session),
          serverVersion: SERVER_VERSION,
          ...deleted
        }
      }

      if (args.action === 'compare') {
        requirePermission(ctx, 'emulator-control', COMPARE_PERMISSION_MESSAGE)
        if (args.exportPath !== undefined) {
          requirePermission(ctx, 'write', EXPORT_WRITE_MESSAGE)
          await preflightVisualExport(projectDir, {
            exportPath: args.exportPath,
            exportCurrent: args.exportCurrent,
            overwrite: args.overwrite
          })
        }
        const build = await resolveLiveBuild(ctx, 'compare')
        const videoStandard = currentVideoStandard(ctx)
        const outcome = await compareVisualRegression(
          {
            name: args.name as string,
            ...(args.region !== undefined ? { region: args.region } : {}),
            ...(args.tolerance !== undefined ? { tolerance: args.tolerance } : {}),
            ...(args.masks !== undefined ? { masks: args.masks } : {}),
            ...(args.after !== undefined ? { after: args.after } : {}),
            force: args.force,
            requireSameBuild: args.requireSameBuild,
            includeDiff: args.includeDiff,
            ...(args.exportPath !== undefined ? { exportPath: args.exportPath } : {}),
            exportCurrent: args.exportCurrent,
            overwrite: args.overwrite
          },
          {
            projectDir,
            store: ctx.session.artifacts,
            capture: captureAdapter(ctx),
            build,
            videoStandard,
            serverVersion: SERVER_VERSION,
            ...(overrides.newId !== undefined ? { newId: overrides.newId } : {})
          }
        )
        const selection = selectVisualInlineImages({
          ...(args.includeImage ? { currentPng: outcome.currentPng } : {}),
          ...(args.includeDiff && outcome.diffPng !== undefined
            ? { diffPng: outcome.diffPng }
            : {}),
          includeImage: args.includeImage,
          includeDiff: args.includeDiff
        })
        const requested = args.includeImage || args.includeDiff
        return attachImages(
          outcome.result as unknown as Record<string, unknown>,
          selection,
          requested
        )
      }

      requirePermission(ctx, 'write', APPROVE_WRITE_MESSAGE)
      requirePermission(ctx, 'emulator-control', APPROVE_CONTROL_MESSAGE)
      const build = await resolveLiveBuild(ctx, 'approve')
      const videoStandard = currentVideoStandard(ctx)
      const outcome = await approveVisualRegression(
        {
          name: args.name as string,
          ...(args.region !== undefined ? { region: args.region } : {}),
          ...(args.tolerance !== undefined ? { tolerance: args.tolerance } : {}),
          ...(args.masks !== undefined ? { masks: args.masks } : {}),
          ...(args.after !== undefined ? { after: args.after } : {}),
          ...(args.crop !== undefined ? { crop: args.crop } : {}),
          force: args.force
        },
        {
          projectDir,
          capture: captureAdapter(ctx),
          build,
          videoStandard,
          serverVersion: SERVER_VERSION,
          ...(overrides.now !== undefined ? { now: overrides.now } : {}),
          ...(overrides.newId !== undefined ? { newId: overrides.newId } : {})
        }
      )
      const selection = selectVisualInlineImages({
        ...(args.includeImage ? { currentPng: outcome.png } : {}),
        includeImage: args.includeImage,
        includeDiff: false
      })
      return attachImages(
        outcome.result as unknown as Record<string, unknown>,
        selection,
        args.includeImage
      )
    }
  }
}
