// SPDX-License-Identifier: GPL-3.0-or-later
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PNG } from 'pngjs'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { ArtifactStore } from '../../core/main/vice/artifacts'
import type {
  ScreenshotCapture,
  ScreenshotSequenceResult,
  TimingSnapshot,
  ViceControl
} from '../../core/main/vice/control'
import type { ViceSession } from '../../core/main/vice/session'
import type { McpSession } from '../session'
import {
  captureRegionTool,
  joystickInputTool,
  screenDiffTool,
  screenshotSequenceTool
} from './capture'
import type { McpImage, McpToolContext } from './types'

const CAPTURES: ScreenshotCapture[] = [
  {
    id: 'frames/frame-20261213-120000-aaaaaaaaaaaa.png',
    frame: 0,
    path: '/artifacts/frames/frame-20261213-120000-aaaaaaaaaaaa.png',
    cycles: 0,
    rasterLine: 250
  },
  {
    id: 'frames/frame-20261213-120000-bbbbbbbbbbbb.png',
    frame: 1,
    path: '/artifacts/frames/frame-20261213-120000-bbbbbbbbbbbb.png',
    cycles: 19_656,
    rasterLine: 250
  }
]

const IMAGES: McpImage[] = [
  { data: 'iVBORw0KGgo=', mimeType: 'image/png' },
  { data: 'iVBORw0KGgoAAA==', mimeType: 'image/png' }
]

const RESULT: ScreenshotSequenceResult = {
  captures: CAPTURES,
  manifestPath: '/artifacts/frames/sequence-20261213-120000-cccccccccccc.json',
  images: IMAGES,
  imagesOmitted: false
}

interface FakeContext {
  context: McpToolContext
  withResume: ReturnType<typeof vi.fn>
  screenshotSequence: ReturnType<typeof vi.fn>
}

function fakeContext(
  options: { result?: ScreenshotSequenceResult; error?: Error } = {}
): FakeContext {
  const screenshotSequence = vi.fn(async () => {
    if (options.error) throw options.error
    return options.result ?? RESULT
  })
  const withResume = vi.fn(async (fn: () => Promise<unknown>) => fn())
  const control = { screenshotSequence } as unknown as ViceControl
  const session = { control, withResume } as unknown as McpSession
  const context: McpToolContext = {
    session,
    signal: new AbortController().signal,
    tools: new Map()
  }
  return { context, withResume, screenshotSequence }
}

describe('screenshot_sequence tool metadata', () => {
  test('is an emulator-control tool with bounded arguments', () => {
    const tool = screenshotSequenceTool()

    expect(tool.name).toBe('screenshot_sequence')
    expect(tool.permission).toBe('emulator-control')
    expect(tool.description.trim().length).toBeGreaterThan(0)
    expect(tool.description.length).toBeLessThan(200)
    expect(tool.parameters).toMatchObject({
      type: 'object',
      properties: {
        count: { type: 'integer', minimum: 1, maximum: 300 },
        everyFrames: { type: 'integer', minimum: 1, maximum: 300, default: 1 },
        includeImages: {
          type: 'string',
          enum: ['none', 'first-last', 'all'],
          default: 'first-last'
        },
        resume: { type: 'boolean', default: false }
      },
      required: ['count']
    })
  })
})

describe('screenshot_sequence parsing', () => {
  const tool = screenshotSequenceTool()

  test('applies the documented defaults', () => {
    expect(tool.parse({ count: 2 })).toEqual({
      count: 2,
      everyFrames: 1,
      includeImages: 'first-last',
      resume: false
    })
  })

  test('accepts explicit values at both limits', () => {
    expect(
      tool.parse({ count: 300, everyFrames: 300, includeImages: 'all', resume: true })
    ).toEqual({
      count: 300,
      everyFrames: 300,
      includeImages: 'all',
      resume: true
    })
    expect(tool.parse({ count: 1, everyFrames: 1, includeImages: 'none' })).toEqual({
      count: 1,
      everyFrames: 1,
      includeImages: 'none',
      resume: false
    })
  })

  test('rejects out-of-range, fractional and missing count values', () => {
    expect(() => tool.parse({})).toThrow()
    expect(() => tool.parse({ count: 0 })).toThrow()
    expect(() => tool.parse({ count: 301 })).toThrow()
    expect(() => tool.parse({ count: 1.5 })).toThrow()
    expect(() => tool.parse({ count: '2' })).toThrow()
  })

  test('rejects out-of-range and fractional everyFrames values', () => {
    expect(() => tool.parse({ count: 1, everyFrames: 0 })).toThrow()
    expect(() => tool.parse({ count: 1, everyFrames: 301 })).toThrow()
    expect(() => tool.parse({ count: 1, everyFrames: 1.5 })).toThrow()
  })

  test('rejects an unknown includeImages mode and a non-boolean resume', () => {
    expect(() => tool.parse({ count: 1, includeImages: 'some' })).toThrow()
    expect(() => tool.parse({ count: 1, resume: 'yes' })).toThrow()
  })
})

describe('screenshot_sequence execution', () => {
  test('forwards the parsed arguments without withResume', async () => {
    const { context, withResume, screenshotSequence } = fakeContext()
    const tool = screenshotSequenceTool()

    await tool.execute(
      tool.parse({ count: 2, everyFrames: 3, includeImages: 'all', resume: true }),
      context
    )

    expect(screenshotSequence).toHaveBeenCalledTimes(1)
    expect(screenshotSequence).toHaveBeenCalledWith({
      count: 2,
      everyFrames: 3,
      includeImages: 'all',
      resume: true
    })
    expect(withResume).not.toHaveBeenCalled()
  })

  test('returns captures, the manifest path and images through the __mcpImages seam', async () => {
    const { context } = fakeContext()
    const tool = screenshotSequenceTool()

    const result = (await tool.execute(tool.parse({ count: 2 }), context)) as Record<
      string,
      unknown
    >

    expect(result.__mcpImages).toEqual(IMAGES)
    expect(result).not.toHaveProperty('__mcpImage')
    expect(result).not.toHaveProperty('images')
    expect(result.captures).toEqual(CAPTURES)
    expect(result.manifestPath).toBe(RESULT.manifestPath)
    expect(result.imagesOmitted).toBe(false)
    expect(JSON.parse(JSON.stringify(result))).toEqual({
      captures: CAPTURES,
      manifestPath: RESULT.manifestPath,
      imagesOmitted: false,
      __mcpImages: IMAGES
    })
  })

  test('keeps omitted-image metadata when no image is inlined', async () => {
    const { context } = fakeContext({
      result: { ...RESULT, images: [], imagesOmitted: true }
    })
    const tool = screenshotSequenceTool()

    const result = (await tool.execute(
      tool.parse({ count: 2, includeImages: 'none' }),
      context
    )) as Record<string, unknown>

    expect(result.__mcpImages).toEqual([])
    expect(result.imagesOmitted).toBe(true)
    expect(result.captures).toEqual(CAPTURES)
    expect(result.manifestPath).toBe(RESULT.manifestPath)
  })

  test('propagates a control error', async () => {
    const { context } = fakeContext({ error: new Error('Screenshot sequence count is invalid.') })
    const tool = screenshotSequenceTool()

    await expect(tool.execute(tool.parse({ count: 1 }), context)).rejects.toThrow(
      'Screenshot sequence count is invalid.'
    )
  })
})

const REGION_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47])

interface FakeRegionContext {
  context: McpToolContext
  withResume: ReturnType<typeof vi.fn>
  captureRegion: ReturnType<typeof vi.fn>
}

function fakeRegionContext(
  options: {
    result?: { png: Buffer; width: number; height: number }
    error?: Error
  } = {}
): FakeRegionContext {
  const captureRegion = vi.fn(async () => {
    if (options.error) throw options.error
    return options.result ?? { png: REGION_PNG, width: 40, height: 30 }
  })
  const withResume = vi.fn(async (fn: () => Promise<unknown>) => fn())
  const control = { captureRegion } as unknown as ViceControl
  const session = { control, withResume } as unknown as McpSession
  const context: McpToolContext = {
    session,
    signal: new AbortController().signal,
    tools: new Map()
  }
  return { context, withResume, captureRegion }
}

describe('capture_region tool metadata', () => {
  test('is a read tool bounded to the 320x200 display', () => {
    const tool = captureRegionTool()

    expect(tool.name).toBe('capture_region')
    expect(tool.permission).toBe('read')
    expect(tool.description.trim().length).toBeGreaterThan(0)
    expect(tool.description.length).toBeLessThan(200)
    expect(tool.parameters).toMatchObject({
      type: 'object',
      properties: {
        x: { type: 'integer', minimum: 0, maximum: 319 },
        y: { type: 'integer', minimum: 0, maximum: 199 },
        width: { type: 'integer', minimum: 1, maximum: 320 },
        height: { type: 'integer', minimum: 1, maximum: 200 },
        scale: { type: 'integer', minimum: 1, maximum: 8, default: 1 }
      },
      required: ['x', 'y', 'width', 'height']
    })
  })
})

describe('capture_region parsing', () => {
  const tool = captureRegionTool()

  test('defaults scale to 1', () => {
    expect(tool.parse({ x: 4, y: 5, width: 6, height: 7 })).toEqual({
      x: 4,
      y: 5,
      width: 6,
      height: 7,
      scale: 1
    })
  })

  test('accepts explicit values at both limits', () => {
    expect(tool.parse({ x: 0, y: 0, width: 320, height: 200, scale: 8 })).toEqual({
      x: 0,
      y: 0,
      width: 320,
      height: 200,
      scale: 8
    })
    expect(tool.parse({ x: 319, y: 199, width: 1, height: 1, scale: 1 })).toEqual({
      x: 319,
      y: 199,
      width: 1,
      height: 1,
      scale: 1
    })
  })

  test('rejects missing, fractional and out-of-range values', () => {
    expect(() => tool.parse({})).toThrow()
    expect(() => tool.parse({ x: -1, y: 0, width: 1, height: 1 })).toThrow()
    expect(() => tool.parse({ x: 320, y: 0, width: 1, height: 1 })).toThrow()
    expect(() => tool.parse({ x: 0, y: 200, width: 1, height: 1 })).toThrow()
    expect(() => tool.parse({ x: 0, y: 0, width: 0, height: 1 })).toThrow()
    expect(() => tool.parse({ x: 0, y: 0, width: 1, height: 0 })).toThrow()
    expect(() => tool.parse({ x: 1.5, y: 0, width: 1, height: 1 })).toThrow()
    expect(() => tool.parse({ x: '1', y: 0, width: 1, height: 1 })).toThrow()
  })

  test('rejects an out-of-range or fractional scale', () => {
    expect(() => tool.parse({ x: 0, y: 0, width: 1, height: 1, scale: 0 })).toThrow()
    expect(() => tool.parse({ x: 0, y: 0, width: 1, height: 1, scale: 9 })).toThrow()
    expect(() => tool.parse({ x: 0, y: 0, width: 1, height: 1, scale: 2.5 })).toThrow()
  })
})

describe('capture_region execution', () => {
  test('captures through withResume and returns one image plus dimensions', async () => {
    const { context, withResume, captureRegion } = fakeRegionContext()
    const tool = captureRegionTool()
    const args = tool.parse({ x: 10, y: 20, width: 40, height: 30, scale: 2 })

    const result = (await tool.execute(args, context)) as Record<string, unknown>

    expect(withResume).toHaveBeenCalledTimes(1)
    expect(captureRegion).toHaveBeenCalledWith({
      x: 10,
      y: 20,
      width: 40,
      height: 30,
      scale: 2
    })
    expect(result).toEqual({
      __mcpImages: [{ data: REGION_PNG.toString('base64'), mimeType: 'image/png' }],
      width: 40,
      height: 30
    })
    expect(result).not.toHaveProperty('__mcpImage')
    expect(result).not.toHaveProperty('png')
    expect(JSON.parse(JSON.stringify(result))).toEqual({
      __mcpImages: [{ data: REGION_PNG.toString('base64'), mimeType: 'image/png' }],
      width: 40,
      height: 30
    })
  })

  test('propagates a capability error', async () => {
    const { context } = fakeRegionContext({
      error: new Error('Region capture is not available on vic20.')
    })
    const tool = captureRegionTool()

    await expect(
      tool.execute(tool.parse({ x: 0, y: 0, width: 1, height: 1 }), context)
    ).rejects.toThrow('Region capture is not available on vic20.')
  })
})

/** A black 320x200 frame with optional painted pixels for diff tests. */
function diffFrame(
  paint?: (data: Buffer, width: number) => void,
  width = 320,
  height = 200
): Buffer {
  const png = new PNG({ width, height })
  for (let index = 0; index < width * height; index += 1) {
    png.data[index * 4] = 0
    png.data[index * 4 + 1] = 0
    png.data[index * 4 + 2] = 0
    png.data[index * 4 + 3] = 0xff
  }
  paint?.(png.data, width)
  return PNG.sync.write(png)
}

function paintPixel(
  data: Buffer,
  width: number,
  x: number,
  y: number,
  red: number,
  green: number,
  blue: number
): void {
  const offset = (y * width + x) * 4
  data[offset] = red
  data[offset + 1] = green
  data[offset + 2] = blue
  data[offset + 3] = 0xff
}

interface FakeDiffContext {
  context: McpToolContext
  allows: ReturnType<typeof vi.fn>
  withResume: ReturnType<typeof vi.fn>
  refreshScreenshot: ReturnType<typeof vi.fn>
}

function fakeDiffContext(options: {
  artifacts: ArtifactStore
  screenshot?: Buffer
  emulatorControl?: boolean
}): FakeDiffContext {
  const screenshot = options.screenshot ?? diffFrame()
  const refreshScreenshot = vi.fn(
    async () => `data:image/png;base64,${screenshot.toString('base64')}`
  )
  const withResume = vi.fn(async (fn: () => Promise<unknown>) => fn())
  const allows = vi.fn(() => options.emulatorControl ?? false)
  const vice = { refreshScreenshot } as unknown as ViceSession
  const session = {
    artifacts: options.artifacts,
    vice,
    withResume,
    allows
  } as unknown as McpSession
  const context: McpToolContext = {
    session,
    signal: new AbortController().signal,
    tools: new Map()
  }
  return { context, allows, withResume, refreshScreenshot }
}

describe('screen_diff tool metadata', () => {
  test('is a read tool that takes two references and bounded options', () => {
    const tool = screenDiffTool()

    expect(tool.name).toBe('screen_diff')
    expect(tool.permission).toBe('read')
    expect(tool.description.trim().length).toBeGreaterThan(0)
    expect(tool.description.length).toBeLessThan(200)
    expect(tool.parameters).toMatchObject({
      type: 'object',
      properties: {
        before: { type: 'string' },
        after: { type: 'string' },
        threshold: { type: 'integer', minimum: 0, maximum: 255, default: 0 },
        includeDiff: { type: 'boolean', default: true }
      },
      required: ['before', 'after']
    })
  })
})

describe('screen_diff parsing', () => {
  const tool = screenDiffTool()

  test('applies the documented defaults', () => {
    expect(tool.parse({ before: 'current', after: 'frames/a.png' })).toEqual({
      before: 'current',
      after: 'frames/a.png',
      threshold: 0,
      includeDiff: true
    })
  })

  test('accepts explicit values at both limits', () => {
    expect(tool.parse({ before: 'a', after: 'b', threshold: 255, includeDiff: false })).toEqual({
      before: 'a',
      after: 'b',
      threshold: 255,
      includeDiff: false
    })
    expect(tool.parse({ before: 'a', after: 'b', threshold: 0 })).toEqual({
      before: 'a',
      after: 'b',
      threshold: 0,
      includeDiff: true
    })
  })

  test('rejects missing, empty and out-of-range values', () => {
    expect(() => tool.parse({ after: 'b' })).toThrow()
    expect(() => tool.parse({ before: 'a' })).toThrow()
    expect(() => tool.parse({ before: '', after: 'b' })).toThrow()
    expect(() => tool.parse({ before: 'a', after: '' })).toThrow()
    expect(() => tool.parse({ before: 'a', after: 'b', threshold: -1 })).toThrow()
    expect(() => tool.parse({ before: 'a', after: 'b', threshold: 256 })).toThrow()
    expect(() => tool.parse({ before: 'a', after: 'b', threshold: 0.5 })).toThrow()
    expect(() => tool.parse({ before: 'a', after: 'b', includeDiff: 'yes' })).toThrow()
  })
})

describe('screen_diff execution', () => {
  let root = ''
  let projectDir = ''
  let artifacts: ArtifactStore

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cs-screen-diff-'))
    projectDir = join(root, 'project')
    mkdirSync(projectDir, { recursive: true })
    artifacts = new ArtifactStore({
      projectDir,
      root: join(root, 'artifacts'),
      projectWrite: false
    })
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  test('resolves capture IDs and artifact paths, storing and inlining the diff', async () => {
    const before = diffFrame()
    const after = diffFrame((data, width) => paintPixel(data, width, 10, 20, 255, 255, 255))
    const beforeRef = await artifacts.write('frames', 'before.png', before)
    const afterRef = await artifacts.write('frames', 'after.png', after)
    const { context, allows, withResume, refreshScreenshot } = fakeDiffContext({ artifacts })
    const tool = screenDiffTool()

    const result = (await tool.execute(
      tool.parse({ before: beforeRef.id, after: afterRef.path }),
      context
    )) as Record<string, unknown>

    expect(result.changedPixels).toBe(1)
    expect(result.totalPixels).toBe(64000)
    expect(result.percent).toBe(0.0016)
    expect(result.boundingBox).toEqual({ x: 10, y: 20, width: 1, height: 1 })
    expect(result.maxChannelDelta).toBe(255)
    expect((result.rows as number[])[20]).toBe(1)
    expect(result.diffPath).toMatch(/diffs/)
    expect(existsSync(result.diffPath as string)).toBe(true)
    expect((result.__mcpImages as McpImage[]).length).toBe(1)
    expect(result).not.toHaveProperty('diffPng')
    expect(allows).not.toHaveBeenCalled()
    expect(withResume).not.toHaveBeenCalled()
    expect(refreshScreenshot).not.toHaveBeenCalled()
    expect(JSON.parse(JSON.stringify(result))).toEqual(result)
  })

  test('resolves project-relative paths', async () => {
    const before = diffFrame()
    const after = diffFrame((data, width) => paintPixel(data, width, 0, 0, 1, 2, 3))
    writeFileSync(join(projectDir, 'before.png'), before)
    writeFileSync(join(projectDir, 'after.png'), after)
    const { context } = fakeDiffContext({ artifacts })
    const tool = screenDiffTool()

    const result = (await tool.execute(
      tool.parse({ before: 'before.png', after: 'after.png' }),
      context
    )) as Record<string, unknown>

    expect(result.changedPixels).toBe(1)
    expect(result.maxChannelDelta).toBe(3)
  })

  test('rejects a live capture without emulator-control before capturing', async () => {
    const beforeRef = await artifacts.write('frames', 'before.png', diffFrame())
    const { context, withResume, refreshScreenshot } = fakeDiffContext({
      artifacts,
      emulatorControl: false
    })
    const tool = screenDiffTool()

    await expect(
      tool.execute(tool.parse({ before: 'current', after: beforeRef.id }), context)
    ).rejects.toThrow(
      'Screen diff needs emulator-control permission to capture the current screen; ' +
        'start the server with --emulator-control or --agent.'
    )
    expect(refreshScreenshot).not.toHaveBeenCalled()
    expect(withResume).not.toHaveBeenCalled()
  })

  test('captures current through withResume and compares against it', async () => {
    const current = diffFrame()
    const beforeRef = await artifacts.write('frames', 'before.png', current)
    const { context, withResume, refreshScreenshot } = fakeDiffContext({
      artifacts,
      screenshot: current,
      emulatorControl: true
    })
    const tool = screenDiffTool()

    const result = (await tool.execute(
      tool.parse({ before: 'current', after: beforeRef.id }),
      context
    )) as Record<string, unknown>

    expect(withResume).toHaveBeenCalledTimes(1)
    expect(refreshScreenshot).toHaveBeenCalledTimes(1)
    expect(result.changedPixels).toBe(0)
    expect(result.boundingBox).toBeNull()
  })

  test('skips the diff artifact and inline image when includeDiff is false', async () => {
    const ref = await artifacts.write('frames', 'frame.png', diffFrame())
    const { context } = fakeDiffContext({ artifacts })
    const tool = screenDiffTool()

    const result = (await tool.execute(
      tool.parse({ before: ref.id, after: ref.id, includeDiff: false }),
      context
    )) as Record<string, unknown>

    expect(result.changedPixels).toBe(0)
    expect(result).not.toHaveProperty('diffPath')
    expect(result.__mcpImages).toEqual([])
    expect(await artifacts.list('diffs')).toEqual([])
  })

  test('returns the stored path but no inline image when the diff exceeds 1 MiB', async () => {
    const width = 640
    const height = 640
    let seed = 0x12345678
    const next = (): number => {
      seed = (seed * 1664525 + 1013904223) >>> 0
      return seed
    }
    const before = diffFrame(undefined, width, height)
    const after = diffFrame(
      (data) => {
        for (let index = 0; index < width * height; index += 1) {
          data[index * 4] = next() & 0xff
          data[index * 4 + 1] = next() & 0xff
          data[index * 4 + 2] = next() & 0xff
        }
      },
      width,
      height
    )
    const beforeRef = await artifacts.write('frames', 'before.png', before)
    const afterRef = await artifacts.write('frames', 'after.png', after)
    const { context } = fakeDiffContext({ artifacts })
    const tool = screenDiffTool()

    const result = (await tool.execute(
      tool.parse({ before: beforeRef.id, after: afterRef.id }),
      context
    )) as Record<string, unknown>

    expect(result.changedPixels).toBe(width * height)
    expect(result.diffPath).toMatch(/diffs/)
    expect(existsSync(result.diffPath as string)).toBe(true)
    expect(result.__mcpImages).toEqual([])
  })

  test('propagates a dimension mismatch as one actionable error', async () => {
    const beforeRef = await artifacts.write('frames', 'before.png', diffFrame(undefined, 4, 3))
    const afterRef = await artifacts.write('frames', 'after.png', diffFrame(undefined, 4, 4))
    const { context } = fakeDiffContext({ artifacts })
    const tool = screenDiffTool()

    await expect(
      tool.execute(tool.parse({ before: beforeRef.id, after: afterRef.id }), context)
    ).rejects.toThrow('equal dimensions')
  })

  test('prunes capture artifacts after storing a diff', async () => {
    const beforeRef = await artifacts.write('frames', 'before.png', diffFrame())
    const afterRef = await artifacts.write(
      'frames',
      'after.png',
      diffFrame((data, width) => paintPixel(data, width, 1, 1, 255, 255, 255))
    )
    const prune = vi.spyOn(artifacts, 'pruneCaptures')
    const { context } = fakeDiffContext({ artifacts })
    const tool = screenDiffTool()

    const result = (await tool.execute(
      tool.parse({ before: beforeRef.id, after: afterRef.id }),
      context
    )) as Record<string, unknown>

    expect(result.changedPixels).toBe(1)
    expect(prune).toHaveBeenCalledTimes(1)
  })

  test('keeps the diff result when pruning fails', async () => {
    const beforeRef = await artifacts.write('frames', 'before.png', diffFrame())
    const afterRef = await artifacts.write(
      'frames',
      'after.png',
      diffFrame((data, width) => paintPixel(data, width, 2, 2, 255, 255, 255))
    )
    vi.spyOn(artifacts, 'pruneCaptures').mockRejectedValue(new Error('prune failed'))
    const { context } = fakeDiffContext({ artifacts })
    const tool = screenDiffTool()

    const result = (await tool.execute(
      tool.parse({ before: beforeRef.id, after: afterRef.id }),
      context
    )) as Record<string, unknown>

    expect(result.changedPixels).toBe(1)
    expect(result.diffPath).toMatch(/diffs/)
    expect(existsSync(result.diffPath as string)).toBe(true)
  })

  test('does not prune when no diff artifact is stored', async () => {
    const ref = await artifacts.write('frames', 'frame.png', diffFrame())
    const prune = vi.spyOn(artifacts, 'pruneCaptures')
    const { context } = fakeDiffContext({ artifacts })
    const tool = screenDiffTool()

    await tool.execute(tool.parse({ before: ref.id, after: ref.id, includeDiff: false }), context)

    expect(prune).not.toHaveBeenCalled()
  })
})

describe('screen_diff missing input', () => {
  test('reports an unreadable reference in one actionable sentence', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cs-screen-diff-missing-'))
    const projectDir = join(root, 'project')
    mkdirSync(projectDir, { recursive: true })
    const artifacts = new ArtifactStore({
      projectDir,
      root: join(root, 'artifacts'),
      projectWrite: false
    })
    const { context } = fakeDiffContext({ artifacts })
    const tool = screenDiffTool()
    const ref = await artifacts.write('frames', 'present.png', diffFrame())

    try {
      await expect(
        tool.execute(tool.parse({ before: 'frames/missing.png', after: ref.id }), context)
      ).rejects.toThrow('could not read "frames/missing.png"')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('screen_diff with two live sides', () => {
  test('captures once so a running machine is compared against itself', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cs-screen-diff-live-'))
    const projectDir = join(root, 'project')
    mkdirSync(projectDir, { recursive: true })
    const artifacts = new ArtifactStore({
      projectDir,
      root: join(root, 'artifacts'),
      projectWrite: false
    })
    const { context, withResume, refreshScreenshot } = fakeDiffContext({
      artifacts,
      emulatorControl: true
    })
    const tool = screenDiffTool()

    try {
      const result = (await tool.execute(
        tool.parse({ before: 'current', after: 'current' }),
        context
      )) as Record<string, unknown>

      expect(refreshScreenshot).toHaveBeenCalledTimes(1)
      expect(withResume).toHaveBeenCalledTimes(1)
      expect(result.changedPixels).toBe(0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

const JOYSTICK_POSITION: TimingSnapshot = {
  cycles: 58_968,
  frame: 3,
  rasterLine: 250,
  rasterCycle: 0,
  videoStandard: 'PAL',
  cyclesPerLine: 63,
  linesPerFrame: 312,
  frameBoundaryLine: 250,
  atFrameBoundary: true
}

interface FakeJoystickContext {
  context: McpToolContext
  joystick: ReturnType<typeof vi.fn>
  withResume: ReturnType<typeof vi.fn>
}

function fakeJoystickContext(
  options: {
    result?: { mask: number; position: TimingSnapshot }
    error?: Error
  } = {}
): FakeJoystickContext {
  const joystick = vi.fn(async () => {
    if (options.error) throw options.error
    return options.result ?? { mask: 0, position: JOYSTICK_POSITION }
  })
  const withResume = vi.fn(async (fn: () => Promise<unknown>) => fn())
  const control = { joystick } as unknown as ViceControl
  const session = { control, withResume } as unknown as McpSession
  const context: McpToolContext = {
    session,
    signal: new AbortController().signal,
    tools: new Map()
  }
  return { context, joystick, withResume }
}

describe('joystick_input tool metadata', () => {
  test('is an emulator-control tool with optional bounded arguments', () => {
    const tool = joystickInputTool()

    expect(tool.name).toBe('joystick_input')
    expect(tool.permission).toBe('emulator-control')
    expect(tool.description.trim().length).toBeGreaterThan(0)
    expect(tool.description.length).toBeLessThan(200)
    expect(tool.parameters).toMatchObject({
      type: 'object',
      properties: {
        port: { type: 'integer', enum: [1, 2], default: 2 },
        action: {
          type: 'string',
          enum: ['set', 'press', 'release'],
          default: 'set'
        },
        up: { type: 'boolean' },
        down: { type: 'boolean' },
        left: { type: 'boolean' },
        right: { type: 'boolean' },
        fire: { type: 'boolean' },
        frames: { type: 'integer', minimum: 1, maximum: 600 }
      }
    })
    expect(tool.parameters).not.toHaveProperty('required')
  })
})

describe('joystick_input parsing', () => {
  const tool = joystickInputTool()

  test('defaults port to 2 and action to set', () => {
    expect(tool.parse({})).toEqual({ port: 2, action: 'set' })
  })

  test('accepts every documented option', () => {
    expect(
      tool.parse({
        port: 1,
        action: 'press',
        up: true,
        down: false,
        left: true,
        right: false,
        fire: true,
        frames: 600
      })
    ).toEqual({
      port: 1,
      action: 'press',
      up: true,
      down: false,
      left: true,
      right: false,
      fire: true,
      frames: 600
    })
  })

  test('accepts the frame limits for a press', () => {
    expect(tool.parse({ action: 'press', frames: 1 })).toMatchObject({ frames: 1 })
    expect(tool.parse({ action: 'press', frames: 600 })).toMatchObject({ frames: 600 })
  })

  test('rejects an invalid port or action', () => {
    expect(() => tool.parse({ port: 0 })).toThrow()
    expect(() => tool.parse({ port: 3 })).toThrow()
    expect(() => tool.parse({ port: 1.5 })).toThrow()
    expect(() => tool.parse({ port: '1' })).toThrow()
    expect(() => tool.parse({ action: 'tap' })).toThrow()
  })

  test('rejects non-boolean direction flags', () => {
    expect(() => tool.parse({ up: 'yes' })).toThrow()
    expect(() => tool.parse({ fire: 1 })).toThrow()
  })

  test('requires frames for a press and rejects out-of-range values', () => {
    expect(() => tool.parse({ action: 'press' })).toThrow(/frames/i)
    expect(() => tool.parse({ action: 'press', frames: 0 })).toThrow()
    expect(() => tool.parse({ action: 'press', frames: 601 })).toThrow()
    expect(() => tool.parse({ action: 'press', frames: 1.5 })).toThrow()
    expect(() => tool.parse({ action: 'set', frames: 0 })).toThrow()
  })
})

describe('joystick_input execution', () => {
  test('forwards the validated options without withResume', async () => {
    const { context, joystick, withResume } = fakeJoystickContext({
      result: { mask: 4, position: JOYSTICK_POSITION }
    })
    const tool = joystickInputTool()

    const result = (await tool.execute(
      tool.parse({ port: 1, action: 'press', left: true, frames: 5 }),
      context
    )) as Record<string, unknown>

    expect(joystick).toHaveBeenCalledTimes(1)
    expect(joystick).toHaveBeenCalledWith({
      port: 1,
      action: 'press',
      left: true,
      frames: 5
    })
    expect(withResume).not.toHaveBeenCalled()
    expect(result).toEqual({
      port: 1,
      action: 'press',
      frames: 5,
      mask: 4,
      position: JOYSTICK_POSITION
    })
    expect(result).not.toHaveProperty('__mcpImages')
    expect(JSON.parse(JSON.stringify(result))).toEqual(result)
  })

  test('does not echo undefined frames for a set', async () => {
    const { context } = fakeJoystickContext()
    const tool = joystickInputTool()

    const result = (await tool.execute(tool.parse({ fire: true }), context)) as Record<
      string,
      unknown
    >

    expect(result).toEqual({
      port: 2,
      action: 'set',
      mask: 0,
      position: JOYSTICK_POSITION
    })
    expect(result).not.toHaveProperty('frames')
  })

  test('propagates a control error', async () => {
    const { context } = fakeJoystickContext({
      error: new Error('Joystick press requires frames between 1 and 600.')
    })
    const tool = joystickInputTool()

    await expect(tool.execute(tool.parse({ action: 'press', frames: 2 }), context)).rejects.toThrow(
      'Joystick press requires frames between 1 and 600.'
    )
  })
})
