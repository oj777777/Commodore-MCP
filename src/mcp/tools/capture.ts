// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { z } from 'zod'
import {
  commitCaptureExport,
  prepareCaptureExport,
  validateRegion,
  type CaptureExportCommitResult,
  type PreparedCaptureExport,
  type Region
} from '../../core/main/vice/capture'
import { diffPng } from '../../core/main/vice/diff'
import {
  buildCropSidecar,
  defaultDisplayGeometry,
  parseCropSidecar,
  resolveCrop,
  validateCropForMachine,
  type CropMetadata,
  type CropMode,
  type CropSidecar,
  type DisplayGeometry
} from '../../core/main/vice/display'
import { requireLiveness } from '../../core/main/vice/sessionErrors'
import type { MachineId } from '../../core/shared/types'
import type { McpToolContext, McpToolDef } from './types'

/** Export options shared by screenshot and capture_region strict schemas. */
export const captureExportFields = {
  export: z.boolean().default(false),
  exportPath: z.string().min(1).optional(),
  includeImage: z.boolean().default(true),
  overwrite: z.boolean().default(false)
}

export interface CaptureExportArguments {
  export: boolean
  exportPath?: string
  includeImage: boolean
  overwrite: boolean
}

export function validateCaptureExportOptions(
  value: CaptureExportArguments,
  ctx: z.RefinementCtx
): void {
  if (value.includeImage === false && value.export !== true && value.exportPath === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['includeImage'],
      message:
        'includeImage:false requires export:true or an exportPath, otherwise the capture returns no image and saves nothing.'
    })
  }
  if (value.overwrite === true && value.exportPath === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['overwrite'],
      message: 'overwrite:true requires exportPath; cache exports always use a unique frames name.'
    })
  }
}

/** Resolve machine/standard helpers shared by the capture tools. */
export function captureSessionMachine(ctx: McpToolContext): MachineId {
  const session = ctx.session as unknown as {
    context?: () => { config?: { machine?: MachineId } }
    config?: { machine?: MachineId }
    vice?: { lastOptions?: { machine?: MachineId } }
  }
  return (
    session.context?.().config?.machine ??
    session.config?.machine ??
    session.vice?.lastOptions?.machine ??
    'c64'
  )
}

export function captureSessionVideoStandard(ctx: McpToolContext): 'PAL' | 'NTSC' {
  const session = ctx.session as unknown as {
    videoStandard?: 'PAL' | 'NTSC'
    control?: { videoStandard?: 'PAL' | 'NTSC' }
  }
  return (session.videoStandard ?? session.control?.videoStandard) === 'NTSC' ? 'NTSC' : 'PAL'
}

function captureProjectDir(ctx: McpToolContext): string | undefined {
  const session = ctx.session as unknown as {
    context?: () => { projectDir?: string }
    projectDir?: string | null
  }
  if (typeof session.context === 'function') return session.context().projectDir
  return session.projectDir ?? undefined
}

/**
 * Dynamic permission check and Task 11/12 export preflight. Runs before any
 * capture so a denial, invalid path, existing target or sidecar conflict
 * leaves no artifact, directory or VICE side effect.
 */
export async function preflightCaptureExports(
  args: CaptureExportArguments,
  ctx: McpToolContext,
  label: 'Screenshot' | 'Capture region'
): Promise<PreparedCaptureExport | undefined> {
  const cacheExport = args.export === true
  const hasProjectExport = args.exportPath !== undefined
  if (!cacheExport && !hasProjectExport) return undefined
  if (hasProjectExport && !ctx.session.allows('write')) {
    throw new Error(
      `${label} project export requires the write permission; start the server with --project-write.`
    )
  }
  return prepareCaptureExport({
    artifacts: ctx.session.artifacts,
    ...(hasProjectExport ? { projectDir: captureProjectDir(ctx) } : {}),
    cacheExport,
    ...(args.exportPath !== undefined ? { exportPath: args.exportPath } : {}),
    overwrite: args.overwrite === true
  })
}

export function captureExportResultFields(result: CaptureExportCommitResult): {
  artifactPath?: string
  artifact?: CaptureExportCommitResult['artifact']
  exportPath?: string
  export?: CaptureExportCommitResult['export']
} {
  return {
    ...(result.artifactPath !== undefined ? { artifactPath: result.artifactPath } : {}),
    ...(result.artifact !== undefined ? { artifact: result.artifact } : {}),
    ...(result.exportPath !== undefined ? { exportPath: result.exportPath } : {}),
    ...(result.export !== undefined ? { export: result.export } : {})
  }
}

export async function commitCaptureExports(
  prepared: PreparedCaptureExport | undefined,
  png: Buffer,
  sidecar: CropSidecar
): Promise<CaptureExportCommitResult> {
  if (!prepared) return {}
  return commitCaptureExport(prepared, png, sidecar)
}

export function publicCropMetadata(crop: CropMetadata): CropMetadata {
  return {
    mode: crop.mode,
    topRasterLine: crop.topRasterLine,
    bottomRasterLine: crop.bottomRasterLine,
    rows: crop.rows,
    cols: crop.cols
  }
}

const screenshotSequenceArgs = z
  .object({
    count: z.number().int().min(1).max(300),
    everyFrames: z.number().int().min(1).max(300).default(1),
    includeImages: z.enum(['none', 'first-last', 'all']).default('first-last'),
    resume: z.boolean().default(false)
  })
  .strict()

type ScreenshotSequenceArgs = z.infer<typeof screenshotSequenceArgs>

/**
 * Capture consecutive VIC-II frame boundaries as PNGs. The sequence always
 * stores every frame and one manifest; only the sampled images are inlined.
 */
export function screenshotSequenceTool(): McpToolDef<ScreenshotSequenceArgs> {
  return {
    name: 'screenshot_sequence',
    description:
      'Capture a deterministic sequence of frame-boundary PNGs, storing every frame and a manifest while inlining at most eight sampled images.',
    parameters: {
      type: 'object',
      properties: {
        count: {
          type: 'integer',
          minimum: 1,
          maximum: 300,
          description: 'Number of frames to capture, 1-300.'
        },
        everyFrames: {
          type: 'integer',
          minimum: 1,
          maximum: 300,
          default: 1,
          description: 'Frame boundaries to advance before each next capture, 1-300 (default 1).'
        },
        includeImages: {
          type: 'string',
          enum: ['none', 'first-last', 'all'],
          default: 'first-last',
          description:
            'Inline none, the first and last, or up to eight evenly spaced images (default first-last).'
        },
        resume: {
          type: 'boolean',
          default: false,
          description:
            'Resume afterwards only when the machine was running on entry (default false).'
        }
      },
      required: ['count']
    },
    permission: 'emulator-control',
    parse: (args) => screenshotSequenceArgs.parse(args),
    execute: async (args, ctx) => {
      requireLiveness(ctx.session.vice, { textMonitor: true })
      const { images, ...metadata } = await ctx.session.control.screenshotSequence(args)
      return { ...metadata, __mcpImages: images }
    }
  }
}

const captureRegionArgs = z
  .object({
    x: z.number().int().min(0).max(4095),
    y: z.number().int().min(0).max(4095),
    width: z.number().int().min(1).max(4096),
    height: z.number().int().min(1).max(4096),
    scale: z.number().int().min(1).max(8).default(1),
    crop: z.enum(['standard', 'legacy', 'full', 'active', 'native']).optional(),
    ...captureExportFields
  })
  .strict()
  .superRefine(validateCaptureExportOptions)

type CaptureRegionArgs = z.infer<typeof captureRegionArgs>

/**
 * Crop a live screenshot to a selected crop-view region and scale it with
 * nearest-neighbour sampling. A running machine resumes afterwards; optional
 * cache/project exports write the PNG and its sibling crop sidecar.
 */
export function captureRegionTool(): McpToolDef<CaptureRegionArgs> {
  return {
    name: 'capture_region',
    description:
      'Capture a scaled region of the VIC-II crop view as a PNG with output dimensions and optional PNG plus crop-sidecar export.',
    parameters: {
      type: 'object',
      properties: {
        x: {
          type: 'integer',
          minimum: 0,
          maximum: 4095,
          description: 'Left edge in the selected crop view pixels.'
        },
        y: {
          type: 'integer',
          minimum: 0,
          maximum: 4095,
          description: 'Top edge in the selected crop view pixels.'
        },
        width: {
          type: 'integer',
          minimum: 1,
          maximum: 4096,
          description: 'Region width in the selected crop view pixels.'
        },
        height: {
          type: 'integer',
          minimum: 1,
          maximum: 4096,
          description: 'Region height in the selected crop view pixels.'
        },
        scale: {
          type: 'integer',
          minimum: 1,
          maximum: 8,
          default: 1,
          description: 'Nearest-neighbour scale from 1 to 8 (default 1).'
        },
        crop: {
          type: 'string',
          enum: ['standard', 'legacy', 'full', 'active', 'native'],
          description:
            'Display crop mode the region coordinates are relative to; defaults to standard for C64/C128.'
        },
        export: {
          type: 'boolean',
          default: false,
          description: 'Store the PNG and sidecar under cache frames/ (default false).'
        },
        exportPath: {
          type: 'string',
          description: 'Optional project-relative .png path; needs write permission.'
        },
        includeImage: {
          type: 'boolean',
          default: true,
          description: 'Inline the PNG; may be false only with export or exportPath (default true).'
        },
        overwrite: {
          type: 'boolean',
          default: false,
          description: 'Replace an existing exportPath PNG and sidecar (default false).'
        }
      },
      required: ['x', 'y', 'width', 'height']
    },
    permission: 'read',
    parse: (args) => captureRegionArgs.parse(args),
    execute: async (args, ctx) => {
      requireLiveness(ctx.session.vice, {})
      const machine = captureSessionMachine(ctx)
      if (machine !== 'c64' && machine !== 'c128') {
        throw new Error(`Region capture is not available on ${machine}.`)
      }
      const videoStandard = captureSessionVideoStandard(ctx)
      const mode = validateCropForMachine(machine, args.crop)
      const region: Region = {
        x: args.x,
        y: args.y,
        width: args.width,
        height: args.height,
        scale: args.scale
      }
      const prepared = await preflightCaptureExports(args, ctx, 'Capture region')
      const fallbackGeometry = defaultDisplayGeometry(machine, videoStandard)
      const fallbackResolved = resolveCrop({
        machine,
        videoStandard,
        geometry: fallbackGeometry,
        crop: mode,
        rsel: true
      })
      const captured = await ctx.session.withResume(async () => {
        const control = ctx.session.control as unknown as {
          resolveCaptureView?: (options: { crop?: CropMode }) => Promise<{
            crop: CropMetadata
            display: DisplayGeometry
            view: { x: number; y: number; width: number; height: number }
          }>
          captureRegion: (
            region: Region,
            options: { crop?: CropMode }
          ) => Promise<{
            png: Buffer
            width?: number
            height?: number
            crop?: CropMetadata
            display?: DisplayGeometry
            sidecar?: CropSidecar
          }>
        }
        let expectedCrop = fallbackResolved.crop
        let expectedDisplay = fallbackGeometry
        let expectedView = fallbackResolved.view
        if (typeof control.resolveCaptureView === 'function') {
          const resolved = await control.resolveCaptureView({ crop: mode })
          expectedCrop = resolved.crop
          expectedDisplay = resolved.display
          expectedView = resolved.view
        }
        validateRegion(region, expectedCrop.cols, expectedCrop.rows)
        const result = await control.captureRegion(
          region,
          args.crop !== undefined ? { crop: mode } : {}
        )
        return { result, expectedCrop, expectedDisplay, expectedView }
      })
      const { result, expectedCrop, expectedDisplay, expectedView } = captured
      const crop = publicCropMetadata(result.crop ?? expectedCrop)
      const display = result.display ?? expectedDisplay
      const sidecar =
        result.sidecar ??
        buildCropSidecar(machine, videoStandard, display, {
          crop,
          view: expectedView
        })
      const png = result.png
      const width = result.width ?? args.width * args.scale
      const height = result.height ?? args.height * args.scale
      const exportResult = await commitCaptureExports(prepared, png, sidecar)
      const response: Record<string, unknown> = {
        width,
        height,
        machine,
        videoStandard,
        crop,
        region: { x: args.x, y: args.y, width: args.width, height: args.height },
        scale: args.scale
      }
      if (args.includeImage) {
        response.__mcpImages = [{ data: png.toString('base64'), mimeType: 'image/png' }]
      }
      Object.assign(response, captureExportResultFields(exportResult))
      return response
    }
  }
}

const screenDiffArgs = z.object({
  before: z.string().min(1),
  after: z.string().min(1),
  threshold: z.number().int().min(0).max(255).default(0),
  includeDiff: z.boolean().default(true)
})

type ScreenDiffArgs = z.infer<typeof screenDiffArgs>

const PNG_DATA_URL_PREFIX = 'data:image/png;base64,'
const MAX_INLINE_DIFF_BYTES = 1024 * 1024

/** Decode the PNG data URL `ViceSession.refreshScreenshot` returns. */
function decodeScreenshotPng(dataUrl: string): Buffer {
  if (!dataUrl.startsWith(PNG_DATA_URL_PREFIX)) {
    throw new Error('VICE did not return a PNG screenshot data URL.')
  }
  return Buffer.from(dataUrl.slice(PNG_DATA_URL_PREFIX.length), 'base64')
}

/** A unique, sanitised diff file name inside the artifact `diffs/` directory. */
function diffFileName(): string {
  const now = new Date()
  const date = `${now.getUTCFullYear()}${pad2(now.getUTCMonth() + 1)}${pad2(now.getUTCDate())}`
  const time = `${pad2(now.getUTCHours())}${pad2(now.getUTCMinutes())}${pad2(now.getUTCSeconds())}`
  const random = randomUUID().replaceAll('-', '').slice(0, 12)
  return `diff-${date}-${time}-${random}.png`
}

function pad2(value: number): string {
  return value.toString().padStart(2, '0')
}

interface DiffSide {
  png: Buffer
  sidecar?: CropSidecar
}

async function readSidecarForPng(path: string): Promise<CropSidecar | undefined> {
  try {
    const text = await readFile(`${path}.crop.json`, 'utf8')
    return parseCropSidecar(JSON.parse(text) as unknown) ?? undefined
  } catch {
    return undefined
  }
}

/** Read one side of a diff from an artifact/project path or the live screen. */
async function loadDiffSide(ref: string, ctx: McpToolContext): Promise<DiffSide> {
  if (ref !== 'current') {
    const path = ctx.session.artifacts.resolveRead(ref)
    let png: Buffer
    try {
      png = await readFile(path)
    } catch {
      throw new Error(
        `Screen diff could not read "${ref}"; use a capture ID or an existing artifact or project path.`
      )
    }
    const sidecar = await readSidecarForPng(path)
    return sidecar !== undefined ? { png, sidecar } : { png }
  }

  if (!ctx.session.allows('emulator-control')) {
    throw new Error(
      'Screen diff needs emulator-control permission to capture the current screen; ' +
        'start the server with --emulator-control or --agent.'
    )
  }

  requireLiveness(ctx.session.vice, {})
  const png = decodeScreenshotPng(
    await ctx.session.withResume(() => ctx.session.vice.refreshScreenshot())
  )
  return { png }
}

/**
 * Compare two screenshots, storing a highlighted diff PNG under `diffs/` and
 * inlining it when it fits. `current` is captured through the resume policy;
 * the static read permission stays read and the live check is dynamic.
 */
export function screenDiffTool(): McpToolDef<ScreenDiffArgs> {
  return {
    name: 'screen_diff',
    description:
      'Compare two screenshots pixel by pixel, returning changed-pixel metrics, a bounding box and an optional highlighted diff PNG.',
    parameters: {
      type: 'object',
      properties: {
        before: {
          type: 'string',
          description: 'Capture ID, artifact path, project path or "current" for the first frame.'
        },
        after: {
          type: 'string',
          description: 'Capture ID, artifact path, project path or "current" for the second frame.'
        },
        threshold: {
          type: 'integer',
          minimum: 0,
          maximum: 255,
          default: 0,
          description: 'Per-channel delta above which a pixel counts as changed (default 0).'
        },
        includeDiff: {
          type: 'boolean',
          default: true,
          description: 'Store and inline a highlighted diff PNG when it fits (default true).'
        }
      },
      required: ['before', 'after']
    },
    permission: 'read',
    parse: (args) => screenDiffArgs.parse(args),
    execute: async (args, ctx) => {
      const before = await loadDiffSide(args.before, ctx)
      const after =
        args.before === 'current' && args.after === 'current'
          ? before
          : await loadDiffSide(args.after, ctx)
      const warnings: string[] = []
      const bothSidecars =
        before.sidecar !== undefined && after.sidecar !== undefined
          ? {
              crop: {
                before: before.sidecar.crop,
                after: after.sidecar.crop
              },
              display: {
                before: before.sidecar.display,
                after: after.sidecar.display
              }
            }
          : undefined
      if (bothSidecars === undefined) warnings.push('crop-metadata-unavailable')
      const { diffPng: png, ...metadata } = await diffPng(
        before.png,
        after.png,
        args.threshold,
        args.includeDiff
      )
      const extra = { ...(bothSidecars ?? {}), warnings }

      if (!png) return { ...metadata, ...extra, __mcpImages: [] }

      const stored = await ctx.session.artifacts.write('diffs', diffFileName(), png)

      // Pruning is housekeeping: a failure must not discard the stored diff.
      try {
        await ctx.session.artifacts.pruneCaptures()
      } catch {
        // Best effort.
      }

      return {
        ...metadata,
        ...extra,
        diffPath: stored.path,
        __mcpImages:
          png.length <= MAX_INLINE_DIFF_BYTES
            ? [{ data: png.toString('base64'), mimeType: 'image/png' }]
            : []
      }
    }
  }
}

const joystickInputArgs = z
  .object({
    port: z.union([z.literal(1), z.literal(2)]).default(2),
    action: z.enum(['set', 'press', 'release']).default('set'),
    up: z.boolean().optional(),
    down: z.boolean().optional(),
    left: z.boolean().optional(),
    right: z.boolean().optional(),
    fire: z.boolean().optional(),
    frames: z.number().int().min(1).max(600).optional()
  })
  .superRefine((value, ctx) => {
    if (value.action === 'press' && value.frames === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['frames'],
        message: 'Joystick press requires frames between 1 and 600.'
      })
    }
  })

type JoystickInputArgs = z.infer<typeof joystickInputArgs>

/**
 * Drive one VICE joystick port. `set` leaves the mask applied, `release`
 * neutralises the port, and `press` holds the mask for exactly `frames`
 * boundaries and then neutralises it through the control layer's cleanup.
 */
export function joystickInputTool(): McpToolDef<JoystickInputArgs> {
  return {
    name: 'joystick_input',
    description:
      'Set, hold for a number of frames, or release a simulated joystick direction and fire button on port 1 or 2.',
    parameters: {
      type: 'object',
      properties: {
        port: {
          type: 'integer',
          enum: [1, 2],
          default: 2,
          description: 'Joystick port 1 or 2 (default 2).'
        },
        action: {
          type: 'string',
          enum: ['set', 'press', 'release'],
          default: 'set',
          description: 'Persist the mask, hold it for frames, or neutralise the port (default set).'
        },
        up: { type: 'boolean', description: 'Press up.' },
        down: { type: 'boolean', description: 'Press down.' },
        left: { type: 'boolean', description: 'Press left.' },
        right: { type: 'boolean', description: 'Press right.' },
        fire: { type: 'boolean', description: 'Press fire.' },
        frames: {
          type: 'integer',
          minimum: 1,
          maximum: 600,
          description: 'Frames to hold a press, 1-600; required when action is press.'
        }
      }
    },
    permission: 'emulator-control',
    parse: (args) => joystickInputArgs.parse(args),
    execute: async (args, ctx) => {
      requireLiveness(ctx.session.vice, { textMonitor: true })
      const { mask, position } = await ctx.session.control.joystick(args)
      return {
        port: args.port,
        action: args.action,
        ...(args.frames === undefined ? {} : { frames: args.frames }),
        mask,
        position
      }
    }
  }
}
