// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import {
  DEFAULT_PAL_NTSC_FRAMES,
  MAX_COMPARE_RANGES,
  MAX_COMPARE_RANGE_BYTES,
  MAX_PAL_NTSC_FRAMES,
  MIN_PAL_NTSC_FRAMES,
  palNtscTest,
  type PalNtscCompareRange,
  type PalNtscDeps,
  type PalNtscRequest,
  type PalNtscSession,
  type StandardRunResult
} from '../../core/main/vice/palNtsc'
import { ViceSession } from '../../core/main/vice/session'
import type { McpImage, McpToolDef } from './types'

const palNtscArgs = z
  .object({
    frames: z
      .number()
      .int()
      .min(MIN_PAL_NTSC_FRAMES)
      .max(MAX_PAL_NTSC_FRAMES)
      .default(DEFAULT_PAL_NTSC_FRAMES),
    includeImages: z.enum(['none', 'first-last', 'all']).default('first-last'),
    compareMemory: z
      .array(
        z.object({
          start: z.number().int().min(0).max(0xffff),
          end: z.number().int().min(0).max(0xffff)
        })
      )
      .max(MAX_COMPARE_RANGES)
      .optional()
  })
  .superRefine((value, ctx) => {
    if (value.compareMemory === undefined) return
    for (const [index, range] of value.compareMemory.entries()) {
      if (range.start > range.end) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['compareMemory', index],
          message: 'Compare ranges need start <= end.'
        })
      }
      if (range.end - range.start + 1 > MAX_COMPARE_RANGE_BYTES) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['compareMemory', index],
          message: `Compare ranges may cover at most ${MAX_COMPARE_RANGE_BYTES} bytes.`
        })
      }
    }
  })

type PalNtscArgs = z.infer<typeof palNtscArgs>

/** Injection seams so tool tests never spawn a real VICE child. */
export interface PalNtscToolDeps extends PalNtscDeps {
  createSession: () => PalNtscSession
  readPrg: (path: string) => Buffer
}

const NO_BUILD_MESSAGE =
  'PAL/NTSC comparison needs a successful build; build the project and start it once before retrying.'
const NO_MACHINE_MESSAGE =
  'PAL/NTSC comparison needs an open project so it can identify the target machine.'

/** Strip the binary screenshot so only the selected image seam carries pixels. */
function publicStandard(result: StandardRunResult): Omit<StandardRunResult, 'screenshot'> {
  return {
    standard: result.standard,
    ok: result.ok,
    ...(result.error !== undefined ? { error: result.error } : {}),
    ...(result.position !== undefined ? { position: result.position } : {}),
    ...(result.registers !== undefined ? { registers: result.registers } : {}),
    ...(result.memory !== undefined ? { memory: result.memory } : {})
  }
}

function finalImages(
  mode: PalNtscArgs['includeImages'],
  pal: StandardRunResult,
  ntsc: StandardRunResult
): McpImage[] {
  if (mode === 'none') return []
  const images: McpImage[] = []
  for (const result of [pal, ntsc]) {
    if (!result.ok || result.screenshot === undefined) continue
    images.push({ data: result.screenshot.toString('base64'), mimeType: 'image/png' })
  }
  return images
}

/**
 * Run `pal_ntsc_test` in two temporary headless sessions without touching the
 * primary session. The tool only reads the primary's last build and start
 * options; it never starts, stops, pauses or reads the primary emulator.
 */
export function palNtscTestTool(overrides: Partial<PalNtscToolDeps> = {}): McpToolDef<PalNtscArgs> {
  const deps: PalNtscToolDeps = {
    createSession: overrides.createSession ?? (() => new ViceSession()),
    readPrg: overrides.readPrg ?? ((path: string) => readFileSync(path))
  }

  return {
    name: 'pal_ntsc_test',
    description:
      'Experimental: run the last build in fresh PAL and NTSC sessions, then compare final frames, derived timing and selected memory.',
    parameters: {
      type: 'object',
      properties: {
        frames: {
          type: 'integer',
          minimum: MIN_PAL_NTSC_FRAMES,
          maximum: MAX_PAL_NTSC_FRAMES,
          default: DEFAULT_PAL_NTSC_FRAMES,
          description: `Frame boundaries to advance per standard, ${MIN_PAL_NTSC_FRAMES}-${MAX_PAL_NTSC_FRAMES} (default ${DEFAULT_PAL_NTSC_FRAMES}).`
        },
        includeImages: {
          type: 'string',
          enum: ['none', 'first-last', 'all'],
          default: 'first-last',
          description:
            'Inline none, or the final frame from each standard; at most two images (default first-last).'
        },
        compareMemory: {
          type: 'array',
          maxItems: MAX_COMPARE_RANGES,
          description:
            'Up to 16 inclusive memory ranges to compare, each at most 4096 bytes; defaults to the last build PRG range.',
          items: {
            type: 'object',
            properties: {
              start: {
                type: 'integer',
                minimum: 0,
                maximum: 0xffff,
                description: 'First address, 0-$ffff.'
              },
              end: {
                type: 'integer',
                minimum: 0,
                maximum: 0xffff,
                description: 'Last inclusive address, 0-$ffff.'
              }
            },
            required: ['start', 'end']
          }
        }
      },
      required: []
    },
    permission: 'emulator-control',
    parse: (args) => palNtscArgs.parse(args),
    execute: async (args, ctx) => {
      const vice = ctx.session.vice
      const machine = vice.lastOptions?.machine ?? ctx.session.config?.machine
      if (machine === undefined) throw new Error(NO_MACHINE_MESSAGE)

      const lastBuild = ctx.session.lastBuild
      const lastBuildPrg = lastBuild?.ok === true ? lastBuild.artifacts.prg : undefined
      if (lastBuildPrg === undefined || lastBuildPrg === '') throw new Error(NO_BUILD_MESSAGE)
      // Start the temporary sessions from the same PRG as the primary session,
      // falling back to the last build when the primary has no recorded start.
      const prgPath = vice.lastOptions?.prgPath ?? lastBuildPrg

      const request: PalNtscRequest = {
        machine,
        prgPath,
        lastBuildPrg,
        ...(vice.lastOptions?.runAddress !== undefined
          ? { runAddress: vice.lastOptions.runAddress }
          : {}),
        ...(vice.lastOptions?.breakpointAddr !== undefined
          ? { breakpointAddr: vice.lastOptions.breakpointAddr }
          : {}),
        ...(vice.lastOptions?.model !== undefined ? { model: vice.lastOptions.model } : {})
      }

      const result = await palNtscTest(request, args, deps)
      return {
        ...result,
        pal: publicStandard(result.pal),
        ntsc: publicStandard(result.ntsc),
        __mcpImages: finalImages(args.includeImages, result.pal, result.ntsc)
      }
    }
  }
}

export type { PalNtscArgs, PalNtscCompareRange }
