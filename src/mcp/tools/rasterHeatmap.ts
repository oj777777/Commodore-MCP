// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod'
import type { ArtifactStore } from '../../core/main/vice/artifacts'
import { ViceControl } from '../../core/main/vice/control'
import { machineProfile } from '../../core/main/vice/machineProfiles'
import {
  DEFAULT_RASTER_HEATMAP_FRAMES,
  DEFAULT_RASTER_HEATMAP_STEP_LINES,
  DEFAULT_RASTER_HEATMAP_TIMEOUT_MS,
  DEFAULT_RASTER_HEATMAP_TOP,
  DEFAULT_RASTER_HEATMAP_WARMUP_FRAMES,
  MAX_INLINE_HEATMAP_IMAGE_BYTES,
  MAX_RASTER_HEATMAP_FRAMES,
  MAX_RASTER_HEATMAP_STEP_LINES,
  MAX_RASTER_HEATMAP_TIMEOUT_MS,
  MAX_RASTER_HEATMAP_TOP,
  MAX_RASTER_HEATMAP_WARMUP_FRAMES,
  MIN_RASTER_HEATMAP_FRAMES,
  MIN_RASTER_HEATMAP_STEP_LINES,
  MIN_RASTER_HEATMAP_TIMEOUT_MS,
  MIN_RASTER_HEATMAP_TOP,
  MIN_RASTER_HEATMAP_WARMUP_FRAMES,
  UNSUPPORTED_RASTER_HEATMAP_MACHINE_MESSAGE,
  isRasterHeatmapMachine,
  planRasterHeatmapBuckets,
  resolveRasterHeatmapTarget,
  runRasterHeatmap,
  validateRasterHeatmapRequestOptions,
  type RasterHeatmapControl,
  type RasterHeatmapRequest,
  type RasterHeatmapResult,
  type RasterHeatmapSession,
  type RasterHeatmapTarget
} from '../../core/main/vice/rasterHeatmap'
import { ViceSession } from '../../core/main/vice/session'
import type { MachineId } from '../../core/shared/types'
import { SERVER_VERSION } from '../version'
import type { McpImage, McpToolDef } from './types'

const NO_STORE_MESSAGE =
  'Raster heatmap analysis needs the session artifact store; reopen the project before retrying.'
const MAX_RASTER_HEATMAP_INLINE_IMAGES = 1

const lineRangeSchema = z
  .object({
    start: z.number().int().min(0).max(0xffff),
    end: z.number().int().min(0).max(0xffff)
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.start > value.end) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['end'],
        message: 'lineRange requires start <= end.'
      })
    }
  })

const rasterHeatmapArgs = z
  .object({
    frames: z
      .number()
      .int()
      .min(MIN_RASTER_HEATMAP_FRAMES)
      .max(MAX_RASTER_HEATMAP_FRAMES)
      .default(DEFAULT_RASTER_HEATMAP_FRAMES),
    stepLines: z
      .number()
      .int()
      .min(MIN_RASTER_HEATMAP_STEP_LINES)
      .max(MAX_RASTER_HEATMAP_STEP_LINES)
      .default(DEFAULT_RASTER_HEATMAP_STEP_LINES),
    lineRange: lineRangeSchema.optional(),
    sample: z.enum(['chis', 'pc', 'auto']).default('auto'),
    includeImage: z.boolean().default(false),
    includeReport: z.boolean().default(false),
    top: z
      .number()
      .int()
      .min(MIN_RASTER_HEATMAP_TOP)
      .max(MAX_RASTER_HEATMAP_TOP)
      .default(DEFAULT_RASTER_HEATMAP_TOP),
    target: z.enum(['primary', 'isolated']).default('primary'),
    resume: z.boolean().default(false),
    warmupFrames: z
      .number()
      .int()
      .min(MIN_RASTER_HEATMAP_WARMUP_FRAMES)
      .max(MAX_RASTER_HEATMAP_WARMUP_FRAMES)
      .default(DEFAULT_RASTER_HEATMAP_WARMUP_FRAMES),
    snapshot: z
      .string()
      .min(1)
      .max(4096)
      .refine((value) => !value.includes('\0'), {
        message: 'Raster heatmap snapshot must not contain NUL bytes.'
      })
      .refine((value) => value.trim().length > 0, {
        message: 'Raster heatmap snapshot must not be blank.'
      })
      .optional(),
    source: z.enum(['last_build', 'build_id']).optional(),
    buildId: z
      .string()
      .min(1)
      .refine((value) => value.trim().length > 0, {
        message: 'Raster heatmap buildId must not be blank.'
      })
      .optional(),
    timeoutMs: z
      .number()
      .int()
      .min(MIN_RASTER_HEATMAP_TIMEOUT_MS)
      .max(MAX_RASTER_HEATMAP_TIMEOUT_MS)
      .default(DEFAULT_RASTER_HEATMAP_TIMEOUT_MS)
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
    if (
      value.target === 'primary' &&
      (value.source !== undefined || value.buildId !== undefined || value.snapshot !== undefined)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['target'],
        message: 'Raster heatmap target "primary" cannot use source, buildId or snapshot.'
      })
    }
    if (
      value.snapshot !== undefined &&
      (value.source !== undefined || value.buildId !== undefined)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['snapshot'],
        message: 'Raster heatmap snapshot cannot be combined with source or buildId.'
      })
    }
    if (value.source === 'build_id' && value.buildId === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['buildId'],
        message: 'Raster heatmap source "build_id" requires buildId.'
      })
    }
    if (value.buildId !== undefined && value.source !== 'build_id') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['buildId'],
        message: 'Raster heatmap buildId requires source "build_id".'
      })
    }
  })

export type RasterHeatmapArgs = z.infer<typeof rasterHeatmapArgs>

/** Injection seam so tool tests never spawn a real VICE child. */
export interface RasterHeatmapToolDeps {
  createSession?: () => RasterHeatmapSession
  createControl?: (
    session: RasterHeatmapSession,
    artifacts: ArtifactStore,
    machine: MachineId,
    videoStandard: 'PAL' | 'NTSC'
  ) => RasterHeatmapControl
  run?: typeof runRasterHeatmap
}

function reportFileName(
  buildId: string,
  result: Pick<RasterHeatmapResult, 'method' | 'frames' | 'resolutionLines' | 'lineRange'>
): string {
  return (
    `raster-heatmap-${buildId.slice(0, 12)}-${result.method}-` +
    `${result.frames}f-${result.resolutionLines}s-` +
    `${result.lineRange.start}-${result.lineRange.end}.png`
  )
}

/**
 * Sample CPU activity across VIC-II raster lines with capability-honest chis
 * or line-stop PC sampling. Writes layout-deterministic PNG reports under
 * reports/ when includeReport is set and inlines at most one image through
 * __mcpImages.
 */
export function rasterHeatmapTool(
  overrides: Partial<RasterHeatmapToolDeps> = {}
): McpToolDef<RasterHeatmapArgs> {
  const createSession: () => RasterHeatmapSession =
    overrides.createSession ?? (() => new ViceSession())
  const createControl: NonNullable<RasterHeatmapToolDeps['createControl']> =
    overrides.createControl ??
    ((session, artifacts, machine, videoStandard) =>
      new ViceControl({
        session: session as unknown as ViceSession,
        artifacts,
        machine,
        videoStandard
      }) as unknown as RasterHeatmapControl)
  const run = overrides.run ?? runRasterHeatmap

  return {
    name: 'raster_heatmap',
    description:
      'Sample CPU activity across VIC-II raster lines with honest chis or PC-stop resolution, coverage warnings, symbol attribution, DMA estimates and optional PNG.',
    parameters: {
      type: 'object',
      properties: {
        frames: {
          type: 'integer',
          minimum: MIN_RASTER_HEATMAP_FRAMES,
          maximum: MAX_RASTER_HEATMAP_FRAMES,
          default: DEFAULT_RASTER_HEATMAP_FRAMES,
          description: `Frames to sample, ${MIN_RASTER_HEATMAP_FRAMES}-${MAX_RASTER_HEATMAP_FRAMES} (default ${DEFAULT_RASTER_HEATMAP_FRAMES}).`
        },
        stepLines: {
          type: 'integer',
          minimum: MIN_RASTER_HEATMAP_STEP_LINES,
          maximum: MAX_RASTER_HEATMAP_STEP_LINES,
          default: DEFAULT_RASTER_HEATMAP_STEP_LINES,
          description: `Raster lines per sampling bucket, ${MIN_RASTER_HEATMAP_STEP_LINES}-${MAX_RASTER_HEATMAP_STEP_LINES} (default ${DEFAULT_RASTER_HEATMAP_STEP_LINES}).`
        },
        lineRange: {
          type: 'object',
          properties: {
            start: {
              type: 'integer',
              minimum: 0,
              maximum: 0xffff,
              description: 'First inclusive raster line, within the profile linesPerFrame.'
            },
            end: {
              type: 'integer',
              minimum: 0,
              maximum: 0xffff,
              description: 'Last inclusive raster line, within the profile linesPerFrame.'
            }
          },
          required: ['start', 'end'],
          additionalProperties: false,
          description:
            'Optional inclusive raster line range; defaults to the full frame for the selected PAL/NTSC standard.'
        },
        sample: {
          type: 'string',
          enum: ['chis', 'pc', 'auto'],
          default: 'auto',
          description:
            'Sampling method: auto uses validated chis CPU history with honest PC fallback; chis requires text-monitor CPU history; pc samples stops only.'
        },
        includeImage: {
          type: 'boolean',
          default: false,
          description:
            'Inline the layout-deterministic heatmap PNG through __mcpImages when true (at most one image).'
        },
        includeReport: {
          type: 'boolean',
          default: false,
          description:
            'Write the layout-deterministic PNG under reports/ and return its path, dimensions and sha256.'
        },
        top: {
          type: 'integer',
          minimum: MIN_RASTER_HEATMAP_TOP,
          maximum: MAX_RASTER_HEATMAP_TOP,
          default: DEFAULT_RASTER_HEATMAP_TOP,
          description: `Top symbols per line bucket, ${MIN_RASTER_HEATMAP_TOP}-${MAX_RASTER_HEATMAP_TOP} (default ${DEFAULT_RASTER_HEATMAP_TOP}).`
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
        },
        warmupFrames: {
          type: 'integer',
          minimum: MIN_RASTER_HEATMAP_WARMUP_FRAMES,
          maximum: MAX_RASTER_HEATMAP_WARMUP_FRAMES,
          default: DEFAULT_RASTER_HEATMAP_WARMUP_FRAMES,
          description: `Complete frames advanced after entry alignment before sampling, 0-120 (default 0).`
        },
        snapshot: {
          type: 'string',
          description:
            'Isolated-only verified snapshot cache name or .vsf path; restores initialized state and skips entry wait (requires emulator-write).'
        },
        source: {
          type: 'string',
          enum: ['last_build', 'build_id'],
          description:
            'Isolated build source (default last_build); primary rejects source, buildId and snapshot.'
        },
        buildId: {
          type: 'string',
          description:
            'Verified build ID for source "build_id" (required iff build_id, rejected otherwise).'
        },
        timeoutMs: {
          type: 'integer',
          minimum: MIN_RASTER_HEATMAP_TIMEOUT_MS,
          maximum: MAX_RASTER_HEATMAP_TIMEOUT_MS,
          default: DEFAULT_RASTER_HEATMAP_TIMEOUT_MS,
          description: `Wall deadline in milliseconds, ${MIN_RASTER_HEATMAP_TIMEOUT_MS}-${MAX_RASTER_HEATMAP_TIMEOUT_MS} (default ${DEFAULT_RASTER_HEATMAP_TIMEOUT_MS}).`
        }
      },
      required: [],
      additionalProperties: false
    },
    permission: 'emulator-control',
    parse: (args) => rasterHeatmapArgs.parse(args),
    execute: async (args, ctx) => {
      validateRasterHeatmapRequestOptions(args)
      const allowsEmulatorWrite =
        typeof ctx.session.allows === 'function' ? ctx.session.allows('emulator-write') : false
      if (args.snapshot !== undefined && !allowsEmulatorWrite) {
        throw new Error(
          'Raster heatmap snapshot requires the emulator-write permission; start the server with --full or --agent.'
        )
      }

      const vice = ctx.session.vice
      const control = ctx.session.control as unknown as
        | ({ videoStandard?: 'PAL' | 'NTSC'; machine?: MachineId } & Partial<RasterHeatmapControl>)
        | undefined
      const machine =
        vice.runningBuild?.machine ??
        ctx.session.config?.machine ??
        control?.machine ??
        ('c64' as MachineId)
      if (!isRasterHeatmapMachine(machine)) {
        return {
          supported: false,
          machine,
          reason: UNSUPPORTED_RASTER_HEATMAP_MACHINE_MESSAGE
        }
      }

      const store = ctx.session.artifacts
      if (!store) throw new Error(NO_STORE_MESSAGE)
      const videoStandard = control?.videoStandard ?? ctx.session.videoStandard ?? 'PAL'
      const target: RasterHeatmapTarget = args.target
      const snapshotTarget = target === 'isolated' && args.snapshot !== undefined
      if (!snapshotTarget) {
        const profile = machineProfile(machine, videoStandard)
        if (profile.linesPerFrame !== null) {
          planRasterHeatmapBuckets(
            args.lineRange ?? { start: 0, end: profile.linesPerFrame - 1 },
            args.stepLines,
            profile.linesPerFrame
          )
        }
      }
      const live =
        typeof vice.live === 'boolean'
          ? vice.live
          : vice.state === 'running' || vice.state === 'stopped'
      const resolved = await resolveRasterHeatmapTarget(target, {
        store,
        primary: {
          live,
          ...(vice.runningBuild !== undefined ? { runningBuild: vice.runningBuild } : {})
        },
        ...(ctx.session.lastBuild !== undefined ? { lastBuild: ctx.session.lastBuild } : {}),
        videoStandard,
        ...(vice.lastOptions?.model !== undefined ? { model: vice.lastOptions.model } : {}),
        ...(args.source !== undefined ? { source: args.source } : {}),
        ...(args.buildId !== undefined ? { buildId: args.buildId } : {}),
        ...(args.snapshot !== undefined ? { snapshot: args.snapshot } : {})
      })
      try {
        if (!isRasterHeatmapMachine(resolved.machine)) {
          return {
            supported: false,
            machine: resolved.machine,
            reason: UNSUPPORTED_RASTER_HEATMAP_MACHINE_MESSAGE
          }
        }
        if (snapshotTarget) {
          const resolvedProfile = machineProfile(resolved.machine, resolved.videoStandard)
          if (resolvedProfile.linesPerFrame !== null) {
            planRasterHeatmapBuckets(
              args.lineRange ?? { start: 0, end: resolvedProfile.linesPerFrame - 1 },
              args.stepLines,
              resolvedProfile.linesPerFrame
            )
          }
        }

        const request: RasterHeatmapRequest = {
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
          stepLines: args.stepLines,
          ...(args.lineRange !== undefined ? { lineRange: args.lineRange } : {}),
          sample: args.sample,
          includeImage: args.includeImage,
          includeReport: args.includeReport,
          top: args.top,
          resume: args.resume,
          warmupFrames: args.warmupFrames,
          timeoutMs: args.timeoutMs,
          ...(args.source !== undefined ? { source: args.source } : {}),
          ...(args.buildId !== undefined ? { buildId: args.buildId } : {}),
          ...(args.snapshot !== undefined ? { snapshot: args.snapshot } : {}),
          ...(resolved.preparedSnapshot !== undefined
            ? { preparedSnapshot: resolved.preparedSnapshot }
            : {}),
          ...(resolved.snapshotRef !== undefined ? { snapshotRef: resolved.snapshotRef } : {}),
          ...(resolved.snapshotSidModel !== undefined
            ? { snapshotSidModel: resolved.snapshotSidModel }
            : {}),
          serverVersion: SERVER_VERSION
        }

        let image: { path: string; width: number; height: number; sha256: string } | undefined
        const { png, ...base } = await run(request, {
          createSession,
          createControl,
          signal: ctx.signal,
          ...(target === 'primary'
            ? {
                primary: vice as unknown as RasterHeatmapSession,
                ...(control !== undefined
                  ? { primaryControl: control as unknown as RasterHeatmapControl }
                  : {})
              }
            : {}),
          finalizeResult: async (result) => {
            if (!args.includeReport) return
            if (result.png === undefined || result.renderInfo === undefined) {
              throw new Error(
                'Raster heatmap report rendering did not produce a PNG; retry the run.'
              )
            }
            const stored = await store.write(
              'reports',
              reportFileName(resolved.identity.buildId, result),
              result.png
            )
            image = {
              path: stored.path,
              width: result.renderInfo.width,
              height: result.renderInfo.height,
              sha256: result.renderInfo.sha256
            }
          }
        })
        const warnings: string[] = []
        for (const warning of [...resolved.warnings, ...base.warnings]) {
          if (!warnings.includes(warning)) warnings.push(warning)
        }

        let images: McpImage[] = []
        if (args.includeImage) {
          if (png !== undefined && png.length <= MAX_INLINE_HEATMAP_IMAGE_BYTES) {
            images = [{ data: png.toString('base64'), mimeType: 'image/png' }]
          } else {
            warnings.push(
              'The raster heatmap PNG exceeded the inline image size limit and was omitted from __mcpImages; use includeReport to store it.'
            )
          }
          images = images.slice(0, MAX_RASTER_HEATMAP_INLINE_IMAGES)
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
      } finally {
        resolved.preparedSnapshot?.cleanup()
      }
    }
  }
}
