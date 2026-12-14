// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { z } from 'zod'
import { diffPng } from '../../core/main/vice/diff'
import type { McpToolContext, McpToolDef } from './types'

const screenshotSequenceArgs = z.object({
  count: z.number().int().min(1).max(300),
  everyFrames: z.number().int().min(1).max(300).default(1),
  includeImages: z.enum(['none', 'first-last', 'all']).default('first-last'),
  resume: z.boolean().default(false)
})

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
      const { images, ...metadata } = await ctx.session.control.screenshotSequence(args)
      return { ...metadata, __mcpImages: images }
    }
  }
}

const captureRegionArgs = z.object({
  x: z.number().int().min(0).max(319),
  y: z.number().int().min(0).max(199),
  width: z.number().int().min(1).max(320),
  height: z.number().int().min(1).max(200),
  scale: z.number().int().min(1).max(8).default(1)
})

type CaptureRegionArgs = z.infer<typeof captureRegionArgs>

/**
 * Crop a live screenshot to a 320x200 display region and scale it with
 * nearest-neighbour sampling. A running machine resumes afterwards; the frame
 * capture sequence is not touched because this tool stores no artifact.
 */
export function captureRegionTool(): McpToolDef<CaptureRegionArgs> {
  return {
    name: 'capture_region',
    description:
      'Capture a scaled region of the 320x200 VIC-II display as an inline PNG with its output dimensions.',
    parameters: {
      type: 'object',
      properties: {
        x: {
          type: 'integer',
          minimum: 0,
          maximum: 319,
          description: 'Left edge in display pixels, 0-319.'
        },
        y: {
          type: 'integer',
          minimum: 0,
          maximum: 199,
          description: 'Top edge in display pixels, 0-199.'
        },
        width: {
          type: 'integer',
          minimum: 1,
          maximum: 320,
          description: 'Region width in display pixels, 1-320; x + width must be at most 320.'
        },
        height: {
          type: 'integer',
          minimum: 1,
          maximum: 200,
          description: 'Region height in display pixels, 1-200; y + height must be at most 200.'
        },
        scale: {
          type: 'integer',
          minimum: 1,
          maximum: 8,
          default: 1,
          description: 'Nearest-neighbour scale from 1 to 8 (default 1).'
        }
      },
      required: ['x', 'y', 'width', 'height']
    },
    permission: 'read',
    parse: (args) => captureRegionArgs.parse(args),
    execute: async (args, ctx) => {
      const { png, ...metadata } = await ctx.session.withResume(() =>
        ctx.session.control.captureRegion(args)
      )
      return {
        __mcpImages: [{ data: png.toString('base64'), mimeType: 'image/png' }],
        ...metadata
      }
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

/** Read one side of a diff from an artifact/project path or the live screen. */
async function loadDiffSide(ref: string, ctx: McpToolContext): Promise<Buffer> {
  if (ref !== 'current') {
    const path = ctx.session.artifacts.resolveRead(ref)
    try {
      return await readFile(path)
    } catch {
      throw new Error(
        `Screen diff could not read "${ref}"; use a capture ID or an existing artifact or project path.`
      )
    }
  }

  if (!ctx.session.allows('emulator-control')) {
    throw new Error(
      'Screen diff needs emulator-control permission to capture the current screen; ' +
        'start the server with --emulator-control or --agent.'
    )
  }

  return decodeScreenshotPng(
    await ctx.session.withResume(() => ctx.session.vice.refreshScreenshot())
  )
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
      const { diffPng: png, ...metadata } = await diffPng(
        before,
        after,
        args.threshold,
        args.includeDiff
      )

      if (!png) return { ...metadata, __mcpImages: [] }

      const stored = await ctx.session.artifacts.write('diffs', diffFileName(), png)

      // Pruning is housekeeping: a failure must not discard the stored diff.
      try {
        await ctx.session.artifacts.pruneCaptures()
      } catch {
        // Best effort.
      }

      return {
        ...metadata,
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
