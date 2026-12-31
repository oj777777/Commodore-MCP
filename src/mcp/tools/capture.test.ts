// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PNG } from 'pngjs'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { ArtifactStore } from '../../core/main/vice/artifacts'
import { parseCropSidecar, type CropMetadata, type CropSidecar } from '../../core/main/vice/display'
import type {
  ScreenshotCapture,
  ScreenshotSequenceResult,
  TimingSnapshot,
  ViceControl
} from '../../core/main/vice/control'
import {
  NO_VICE_SESSION_MESSAGE,
  TEXT_MONITOR_UNAVAILABLE_MESSAGE
} from '../../core/main/vice/sessionErrors'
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
  const session = {
    vice: { state: 'stopped', live: true, textAvailable: true },
    control,
    withResume
  } as unknown as McpSession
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

  test('has no bulk exportPath option in v4', () => {
    expect(() => tool.parse({ count: 1, exportPath: 'sequence.png' })).toThrow()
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
  resolveCaptureView: ReturnType<typeof vi.fn>
}

function fakeRegionContext(
  options: {
    result?: {
      png: Buffer
      width: number
      height: number
      crop?: CropMetadata
      display?: {
        debugWidth: number
        debugHeight: number
        offsetX: number
        offsetY: number
        innerWidth: number
        innerHeight: number
        machine: 'c64' | 'c128' | 'vic20' | 'pet' | 'plus4'
        videoStandard: 'PAL' | 'NTSC'
      }
      sidecar?: CropSidecar
    }
    error?: Error
    machine?: 'c64' | 'c128' | 'vic20' | 'pet' | 'plus4'
    videoStandard?: 'PAL' | 'NTSC'
    artifacts?: ArtifactStore
    projectDir?: string
    permissions?: Array<'read' | 'write' | 'emulator-control' | 'emulator-write'>
    resolveView?: {
      crop: CropMetadata
      view: { x: number; y: number; width: number; height: number }
    }
  } = {}
): FakeRegionContext {
  const captureRegion = vi.fn(async () => {
    if (options.error) throw options.error
    return options.result ?? { png: REGION_PNG, width: 40, height: 30 }
  })
  const resolveCaptureView = vi.fn(async () => options.resolveView)
  const withResume = vi.fn(async (fn: () => Promise<unknown>) => fn())
  const control = {
    captureRegion,
    ...(options.resolveView !== undefined ? { resolveCaptureView } : {}),
    ...(options.videoStandard !== undefined ? { videoStandard: options.videoStandard } : {})
  } as unknown as ViceControl
  const permissions = options.permissions ?? ['read', 'write', 'emulator-control', 'emulator-write']
  const machine = options.machine ?? 'c64'
  const projectDir = options.projectDir ?? ''
  const session = {
    vice: { state: 'stopped', live: true, textAvailable: true },
    control,
    withResume,
    artifacts: options.artifacts,
    projectDir,
    config: { machine },
    videoStandard: options.videoStandard ?? 'PAL',
    context: () => ({ projectDir, config: { machine } }),
    allows: (permission: string) => permissions.includes(permission as never)
  } as unknown as McpSession
  const context: McpToolContext = {
    session,
    signal: new AbortController().signal,
    tools: new Map()
  }
  return { context, withResume, captureRegion, resolveCaptureView }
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
        x: { type: 'integer', minimum: 0, maximum: 4095 },
        y: { type: 'integer', minimum: 0, maximum: 4095 },
        width: { type: 'integer', minimum: 1, maximum: 4096 },
        height: { type: 'integer', minimum: 1, maximum: 4096 },
        scale: { type: 'integer', minimum: 1, maximum: 8, default: 1 },
        export: { type: 'boolean', default: false },
        exportPath: { type: 'string' },
        includeImage: { type: 'boolean', default: true },
        overwrite: { type: 'boolean', default: false }
      },
      required: ['x', 'y', 'width', 'height']
    })
  })
})

describe('capture_region parsing', () => {
  const tool = captureRegionTool()

  test('defaults scale, export and includeImage options', () => {
    expect(tool.parse({ x: 4, y: 5, width: 6, height: 7 })).toEqual({
      x: 4,
      y: 5,
      width: 6,
      height: 7,
      scale: 1,
      export: false,
      includeImage: true,
      overwrite: false
    })
  })

  test('accepts explicit values at both limits', () => {
    expect(
      tool.parse({
        x: 0,
        y: 0,
        width: 320,
        height: 200,
        scale: 8,
        export: true,
        includeImage: false
      })
    ).toEqual({
      x: 0,
      y: 0,
      width: 320,
      height: 200,
      scale: 8,
      export: true,
      includeImage: false,
      overwrite: false
    })
    expect(tool.parse({ x: 319, y: 199, width: 1, height: 1, scale: 1 })).toEqual({
      x: 319,
      y: 199,
      width: 1,
      height: 1,
      scale: 1,
      export: false,
      includeImage: true,
      overwrite: false
    })
    expect(
      tool.parse({ x: 0, y: 0, width: 1, height: 1, exportPath: 'r.png', overwrite: true })
    ).toMatchObject({ exportPath: 'r.png', overwrite: true })
  })

  test('rejects unknown fields including path, includeImage false without export and overwrite without exportPath', () => {
    expect(() => tool.parse({ x: 0, y: 0, width: 1, height: 1, path: 'r.png' })).toThrow()
    expect(() => tool.parse({ x: 0, y: 0, width: 1, height: 1, includeImage: false })).toThrow(
      /export/i
    )
    expect(() => tool.parse({ x: 0, y: 0, width: 1, height: 1, overwrite: true })).toThrow(
      /exportPath/i
    )
    expect(() =>
      tool.parse({ x: 0, y: 0, width: 1, height: 1, includeImage: false, export: true })
    ).not.toThrow()
  })

  test('rejects missing, fractional and out-of-range values', () => {
    expect(() => tool.parse({})).toThrow()
    expect(() => tool.parse({ x: -1, y: 0, width: 1, height: 1 })).toThrow()
    expect(() => tool.parse({ x: 4096, y: 0, width: 1, height: 1 })).toThrow()
    expect(() => tool.parse({ x: 0, y: 4096, width: 1, height: 1 })).toThrow()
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
    expect(captureRegion).toHaveBeenCalledWith(
      {
        x: 10,
        y: 20,
        width: 40,
        height: 30,
        scale: 2
      },
      {}
    )
    expect(result).toEqual({
      __mcpImages: [{ data: REGION_PNG.toString('base64'), mimeType: 'image/png' }],
      width: 40,
      height: 30,
      machine: 'c64',
      videoStandard: 'PAL',
      crop: {
        mode: 'standard',
        topRasterLine: 51,
        bottomRasterLine: 250,
        rows: 200,
        cols: 320
      },
      region: { x: 10, y: 20, width: 40, height: 30 },
      scale: 2
    })
    expect(result).not.toHaveProperty('__mcpImage')
    expect(result).not.toHaveProperty('png')
    expect(result).not.toHaveProperty('display')
    expect(result).not.toHaveProperty('rasterWindow')
    expect(result).not.toHaveProperty('artifactPath')
    expect(result).not.toHaveProperty('exportPath')
    expect(JSON.parse(JSON.stringify(result))).toEqual(result)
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

  test('omits __mcpImages when includeImage is false and cache-exports with read permission', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cs-capture-region-cache-'))
    const projectDir = join(root, 'project')
    mkdirSync(projectDir, { recursive: true })
    const artifacts = new ArtifactStore({
      projectDir,
      root: join(root, 'artifacts'),
      projectWrite: false
    })
    try {
      const png = diffFrame(undefined, 40, 30)
      const { context, captureRegion } = fakeRegionContext({
        artifacts,
        projectDir,
        permissions: ['read'],
        result: { png, width: 40, height: 30 }
      })
      const tool = captureRegionTool()
      const result = (await tool.execute(
        tool.parse({
          x: 10,
          y: 20,
          width: 20,
          height: 15,
          scale: 2,
          includeImage: false,
          export: true
        }),
        context
      )) as Record<string, unknown>

      expect(captureRegion).toHaveBeenCalledTimes(1)
      expect(result).not.toHaveProperty('__mcpImages')
      expect(result).toMatchObject({
        width: 40,
        height: 30,
        region: { x: 10, y: 20, width: 20, height: 15 },
        scale: 2,
        machine: 'c64',
        videoStandard: 'PAL'
      })
      const artifact = result.artifact as {
        id: string
        kind: string
        path: string
        bytes: number
        sha256: string
        createdAt: string
      }
      expect(artifact.kind).toBe('frames')
      expect(artifact.bytes).toBe(png.length)
      expect(artifact.sha256).toBe(createHash('sha256').update(png).digest('hex'))
      expect(readFileSync(artifact.path)).toEqual(png)
      expect(result.artifactPath).toBe(artifact.path)
      const sidecar = parseCropSidecar(
        JSON.parse(readFileSync(`${artifact.path}.crop.json`, 'utf8')) as unknown
      )
      expect(sidecar).toMatchObject({
        machine: 'c64',
        crop: { mode: 'standard' },
        rasterWindow: { topRasterLine: 51, bottomRasterLine: 250, rows: 200, cols: 320 }
      })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('project export requires write with the canonical error before capture', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cs-capture-region-perm-'))
    const projectDir = join(root, 'project')
    mkdirSync(projectDir, { recursive: true })
    const artifacts = new ArtifactStore({
      projectDir,
      root: join(root, 'artifacts'),
      projectWrite: false
    })
    try {
      const { context, captureRegion, withResume } = fakeRegionContext({
        artifacts,
        projectDir,
        permissions: ['read']
      })
      const tool = captureRegionTool()
      const error = (await tool
        .execute(
          tool.parse({
            x: 0,
            y: 0,
            width: 4,
            height: 3,
            exportPath: 'shots/region.png',
            includeImage: false
          }),
          context
        )
        .catch((failure: unknown) => failure)) as Error
      expect(error).toBeInstanceOf(Error)
      expect(error.message).toContain(
        ' requires the write permission; start the server with --project-write.'
      )
      expect(error.message).not.toContain('--full')
      expect(captureRegion).not.toHaveBeenCalled()
      expect(withResume).not.toHaveBeenCalled()
      expect(existsSync(join(projectDir, 'shots'))).toBe(false)
      expect(existsSync(join(root, 'artifacts', 'frames'))).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('validates region bounds against standard, legacy, full and active crop views before capture', async () => {
    const tool = captureRegionTool()
    const standard = fakeRegionContext()
    await expect(
      tool.execute(tool.parse({ x: 319, y: 0, width: 2, height: 1 }), standard.context)
    ).rejects.toThrow('must fit within the 320x200 display')
    await expect(
      tool.execute(tool.parse({ x: 0, y: 199, width: 1, height: 2 }), standard.context)
    ).rejects.toThrow('must fit within the 320x200 display')
    expect(standard.captureRegion).not.toHaveBeenCalled()

    const legacy = fakeRegionContext()
    await expect(
      tool.execute(
        tool.parse({ x: 300, y: 0, width: 21, height: 1, crop: 'legacy' }),
        legacy.context
      )
    ).rejects.toThrow('must fit within the 320x200 display')
    expect(legacy.captureRegion).not.toHaveBeenCalled()

    const full = fakeRegionContext()
    await expect(
      tool.execute(tool.parse({ x: 502, y: 0, width: 3, height: 1, crop: 'full' }), full.context)
    ).rejects.toThrow('must fit within the 504x312 display')
    await expect(
      tool.execute(tool.parse({ x: 0, y: 311, width: 1, height: 2, crop: 'full' }), full.context)
    ).rejects.toThrow('must fit within the 504x312 display')
    expect(full.captureRegion).not.toHaveBeenCalled()
    const fullOk = fakeRegionContext()
    await tool.execute(
      tool.parse({ x: 0, y: 0, width: 504, height: 312, crop: 'full' }),
      fullOk.context
    )
    expect(fullOk.captureRegion).toHaveBeenCalledTimes(1)

    const active = fakeRegionContext({
      resolveView: {
        crop: {
          mode: 'active',
          topRasterLine: 55,
          bottomRasterLine: 246,
          rows: 192,
          cols: 320
        },
        view: { x: 136, y: 55, width: 320, height: 192 }
      }
    })
    await expect(
      tool.execute(
        tool.parse({ x: 0, y: 191, width: 1, height: 2, crop: 'active' }),
        active.context
      )
    ).rejects.toThrow('must fit within the 320x192 display')
    expect(active.captureRegion).not.toHaveBeenCalled()

    const c128Active = fakeRegionContext({ machine: 'c128' })
    await expect(
      tool.execute(
        tool.parse({ x: 303, y: 0, width: 2, height: 1, crop: 'active' }),
        c128Active.context
      )
    ).rejects.toThrow('must fit within the 304x192 display')
    expect(c128Active.captureRegion).not.toHaveBeenCalled()
  })

  test('rejects native crop on C64 and non-VIC region capture before capture', async () => {
    const tool = captureRegionTool()
    const c64 = fakeRegionContext()
    await expect(
      tool.execute(tool.parse({ x: 0, y: 0, width: 1, height: 1, crop: 'native' }), c64.context)
    ).rejects.toThrow(/native.*not supported/i)
    expect(c64.captureRegion).not.toHaveBeenCalled()

    const vic20 = fakeRegionContext({ machine: 'vic20' })
    await expect(
      tool.execute(tool.parse({ x: 0, y: 0, width: 1, height: 1 }), vic20.context)
    ).rejects.toThrow('Region capture is not available on vic20.')
    expect(vic20.captureRegion).not.toHaveBeenCalled()
    expect(vic20.withResume).not.toHaveBeenCalled()
  })

  test('writes project export and sibling sidecar, refusing sidecar conflicts pre-capture', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cs-capture-region-project-'))
    const projectDir = join(root, 'project')
    mkdirSync(projectDir, { recursive: true })
    const artifacts = new ArtifactStore({
      projectDir,
      root: join(root, 'artifacts'),
      projectWrite: true
    })
    try {
      const png = diffFrame(undefined, 40, 30)
      const { context, captureRegion } = fakeRegionContext({
        artifacts,
        projectDir,
        result: { png, width: 40, height: 30 }
      })
      const tool = captureRegionTool()
      const target = join(projectDir, 'shots', 'region.png')
      mkdirSync(join(projectDir, 'shots'), { recursive: true })
      writeFileSync(`${target}.crop.json`, 'conflict')
      await expect(
        tool.execute(
          tool.parse({
            x: 0,
            y: 0,
            width: 20,
            height: 15,
            export: true,
            exportPath: 'shots/region.png',
            includeImage: false
          }),
          context
        )
      ).rejects.toThrow(/crop\.json.*already exists/i)
      expect(captureRegion).not.toHaveBeenCalled()
      expect(existsSync(target)).toBe(false)
      expect(existsSync(join(root, 'artifacts', 'frames'))).toBe(false)
      expect(readFileSync(`${target}.crop.json`, 'utf8')).toBe('conflict')

      const result = (await tool.execute(
        tool.parse({
          x: 0,
          y: 0,
          width: 20,
          height: 15,
          export: true,
          exportPath: 'shots/region.png',
          includeImage: true,
          overwrite: true
        }),
        context
      )) as Record<string, unknown>

      expect(result.__mcpImages).toEqual([{ data: png.toString('base64'), mimeType: 'image/png' }])
      expect(result).toHaveProperty('artifactPath')
      expect(result).toHaveProperty('artifact')
      expect(result.exportPath).toBe('shots/region.png')
      expect(result.export).toEqual({
        path: target,
        bytes: png.length,
        sha256: createHash('sha256').update(png).digest('hex')
      })
      expect(readFileSync(target)).toEqual(png)
      expect(
        parseCropSidecar(JSON.parse(readFileSync(`${target}.crop.json`, 'utf8')))
      ).not.toBeNull()
      const artifact = result.artifact as { path: string }
      expect(readFileSync(artifact.path)).toEqual(png)
      expect(
        parseCropSidecar(JSON.parse(readFileSync(`${artifact.path}.crop.json`, 'utf8')))
      ).not.toBeNull()
      if (process.platform !== 'win32') {
        expect(statSync(target).mode & 0o777).toBe(0o600)
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('discovers exported sibling crop sidecars in screen_diff without the unavailable warning', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cs-capture-region-discovery-'))
    const projectDir = join(root, 'project')
    mkdirSync(projectDir, { recursive: true })
    const artifacts = new ArtifactStore({
      projectDir,
      root: join(root, 'artifacts'),
      projectWrite: false
    })
    try {
      const png = diffFrame(undefined, 40, 30)
      const region = fakeRegionContext({
        artifacts,
        projectDir,
        permissions: ['read'],
        result: { png, width: 40, height: 30 }
      })
      const regionTool = captureRegionTool()
      const exported = (await regionTool.execute(
        regionTool.parse({
          x: 0,
          y: 0,
          width: 20,
          height: 15,
          includeImage: false,
          export: true
        }),
        region.context
      )) as Record<string, unknown>
      const artifactPath = exported.artifactPath as string

      const diff = fakeDiffContext({ artifacts })
      const diffTool = screenDiffTool()
      const compared = (await diffTool.execute(
        diffTool.parse({ before: artifactPath, after: artifactPath, includeDiff: false }),
        diff.context
      )) as Record<string, unknown>

      expect(compared.changedPixels).toBe(0)
      expect(compared.crop).toEqual({
        before: {
          mode: 'standard',
          topRasterLine: 51,
          bottomRasterLine: 250,
          rows: 200,
          cols: 320
        },
        after: {
          mode: 'standard',
          topRasterLine: 51,
          bottomRasterLine: 250,
          rows: 200,
          cols: 320
        }
      })
      expect(compared.display).toEqual({
        before: {
          debugWidth: 504,
          debugHeight: 312,
          offsetX: 136,
          offsetY: 51,
          innerWidth: 320,
          innerHeight: 200
        },
        after: {
          debugWidth: 504,
          debugHeight: 312,
          offsetX: 136,
          offsetY: 51,
          innerWidth: 320,
          innerHeight: 200
        }
      })
      expect(compared.warnings).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('writes nothing when region capture fails after export preflight', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cs-capture-region-fail-'))
    const projectDir = join(root, 'project')
    mkdirSync(projectDir, { recursive: true })
    const artifacts = new ArtifactStore({
      projectDir,
      root: join(root, 'artifacts'),
      projectWrite: true
    })
    try {
      const { context, captureRegion } = fakeRegionContext({
        artifacts,
        projectDir,
        error: new Error('capture failed')
      })
      const tool = captureRegionTool()
      await expect(
        tool.execute(
          tool.parse({
            x: 0,
            y: 0,
            width: 4,
            height: 3,
            export: true,
            exportPath: 'shot.png'
          }),
          context
        )
      ).rejects.toThrow('capture failed')
      expect(captureRegion).toHaveBeenCalledTimes(1)
      expect(existsSync(join(projectDir, 'shot.png'))).toBe(false)
      expect(existsSync(join(root, 'artifacts', 'frames'))).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('rejects unsafe region export paths before capture', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cs-capture-region-paths-'))
    const projectDir = join(root, 'project')
    mkdirSync(projectDir, { recursive: true })
    const artifacts = new ArtifactStore({
      projectDir,
      root: join(root, 'artifacts'),
      projectWrite: true
    })
    const outside = mkdtempSync(join(tmpdir(), 'cs-capture-region-outside-'))
    try {
      symlinkSync(outside, join(projectDir, 'link'))
      mkdirSync(join(projectDir, 'dir.png'))
      const { context, captureRegion, withResume } = fakeRegionContext({
        artifacts,
        projectDir
      })
      const tool = captureRegionTool()
      for (const exportPath of [
        '../escape.png',
        join(outside, 'abs.png'),
        '.git/x.png',
        'link/x.png',
        'dir.png',
        'bad.jpg',
        'nul\u0000.png'
      ]) {
        await expect(
          tool.execute(
            tool.parse({ x: 0, y: 0, width: 1, height: 1, exportPath, includeImage: false }),
            context
          ),
          exportPath
        ).rejects.toThrow()
      }
      expect(captureRegion).not.toHaveBeenCalled()
      expect(withResume).not.toHaveBeenCalled()
      expect(readdirSync(outside)).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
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
  const vice = {
    state: 'stopped',
    live: true,
    textAvailable: true,
    refreshScreenshot
  } as unknown as ViceSession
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

  test('includes crop/display metadata only when both sibling sidecars are valid', async () => {
    const before = diffFrame()
    const after = diffFrame((data, width) => paintPixel(data, width, 5, 6, 255, 255, 255))
    const beforeRef = await artifacts.write('frames', 'before.png', before)
    const afterRef = await artifacts.write('frames', 'after.png', after)
    const sidecar = (mode: 'standard' | 'legacy'): Record<string, unknown> => ({
      schemaVersion: 1,
      machine: 'c64',
      videoStandard: 'PAL',
      crop: {
        mode,
        topRasterLine: mode === 'standard' ? 51 : 52,
        bottomRasterLine: mode === 'standard' ? 250 : 251,
        rows: 200,
        cols: 320
      },
      display: {
        debugWidth: 504,
        debugHeight: 312,
        offsetX: 136,
        offsetY: 51,
        innerWidth: 320,
        innerHeight: 200
      },
      rasterWindow: {
        topRasterLine: mode === 'standard' ? 51 : 52,
        bottomRasterLine: mode === 'standard' ? 250 : 251,
        rows: 200,
        cols: 320
      }
    })
    await artifacts.write(
      'frames',
      'before.png.crop.json',
      Buffer.from(JSON.stringify(sidecar('standard')))
    )
    await artifacts.write(
      'frames',
      'after.png.crop.json',
      Buffer.from(JSON.stringify(sidecar('legacy')))
    )
    const { context } = fakeDiffContext({ artifacts })
    const tool = screenDiffTool()
    const withBoth = (await tool.execute(
      tool.parse({ before: beforeRef.id, after: afterRef.id }),
      context
    )) as Record<string, unknown>
    expect(withBoth.crop).toEqual({
      before: sidecar('standard').crop,
      after: sidecar('legacy').crop
    })
    expect(withBoth.display).toEqual({
      before: sidecar('standard').display,
      after: sidecar('legacy').display
    })
    expect(withBoth.warnings).toEqual([])

    const plainBefore = await artifacts.write('frames', 'plain.png', before)
    const plainAfter = await artifacts.write('frames', 'plain2.png', after)
    const missing = (await tool.execute(
      tool.parse({ before: plainBefore.id, after: plainAfter.id }),
      context
    )) as Record<string, unknown>
    expect(missing).not.toHaveProperty('crop')
    expect(missing).not.toHaveProperty('display')
    expect(missing.warnings).toEqual(['crop-metadata-unavailable'])

    await artifacts.write(
      'frames',
      'plain.png.crop.json',
      Buffer.from(JSON.stringify({ ...sidecar('standard'), schemaVersion: 2 }))
    )
    await artifacts.write(
      'frames',
      'plain2.png.crop.json',
      Buffer.from(JSON.stringify(sidecar('standard')))
    )
    const invalid = (await tool.execute(
      tool.parse({ before: plainBefore.id, after: plainAfter.id }),
      context
    )) as Record<string, unknown>
    expect(invalid).not.toHaveProperty('crop')
    expect(invalid.warnings).toEqual(['crop-metadata-unavailable'])

    await artifacts.write(
      'frames',
      'plain.png.crop.json',
      Buffer.from(
        JSON.stringify({
          ...sidecar('standard'),
          rasterWindow: { topRasterLine: 999, bottomRasterLine: 1, rows: 5, cols: 7 }
        })
      )
    )
    const badRasterWindow = (await tool.execute(
      tool.parse({ before: plainBefore.id, after: plainAfter.id }),
      context
    )) as Record<string, unknown>
    expect(badRasterWindow).not.toHaveProperty('crop')
    expect(badRasterWindow).not.toHaveProperty('display')
    expect(badRasterWindow.warnings).toEqual(['crop-metadata-unavailable'])

    await artifacts.write(
      'frames',
      'plain.png.crop.json',
      Buffer.from(JSON.stringify({ ...sidecar('standard'), machine: 'vic20' }))
    )
    const badMachine = (await tool.execute(
      tool.parse({ before: plainBefore.id, after: plainAfter.id }),
      context
    )) as Record<string, unknown>
    expect(badMachine).not.toHaveProperty('crop')
    expect(badMachine.warnings).toEqual(['crop-metadata-unavailable'])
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
  const session = {
    vice: { state: 'stopped', live: true, textAvailable: true },
    control,
    withResume
  } as unknown as McpSession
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

describe('capture tool liveness precedence', () => {
  function withVice(
    context: McpToolContext,
    vice: { state: string; live: boolean; textAvailable: boolean; refreshScreenshot?: unknown }
  ): void {
    ;(context.session as unknown as { vice: typeof vice }).vice = vice
  }

  test('idle session reports call run first before capability checks', async () => {
    const region = fakeRegionContext()
    withVice(region.context, { state: 'idle', live: false, textAvailable: false })
    await expect(
      captureRegionTool().execute(
        captureRegionTool().parse({ x: 0, y: 0, width: 1, height: 1 }),
        region.context
      )
    ).rejects.toThrow(NO_VICE_SESSION_MESSAGE)
    expect(region.captureRegion).not.toHaveBeenCalled()

    const sequence = fakeContext()
    withVice(sequence.context, { state: 'error', live: false, textAvailable: false })
    await expect(
      screenshotSequenceTool().execute(
        screenshotSequenceTool().parse({ count: 1 }),
        sequence.context
      )
    ).rejects.toThrow(NO_VICE_SESSION_MESSAGE)
    expect(sequence.screenshotSequence).not.toHaveBeenCalled()
  })

  test('live stopped textless reports text monitor capability message', async () => {
    const sequence = fakeContext()
    withVice(sequence.context, { state: 'stopped', live: true, textAvailable: false })
    await expect(
      screenshotSequenceTool().execute(
        screenshotSequenceTool().parse({ count: 1 }),
        sequence.context
      )
    ).rejects.toThrow(TEXT_MONITOR_UNAVAILABLE_MESSAGE)
    expect(sequence.screenshotSequence).not.toHaveBeenCalled()
  })

  test('raw VICE errors never surface', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cs-capture-liveness-'))
    const projectDir = join(root, 'project')
    mkdirSync(projectDir, { recursive: true })
    const artifacts = new ArtifactStore({
      projectDir,
      root: join(root, 'artifacts'),
      projectWrite: false
    })
    const diff = fakeDiffContext({ artifacts, emulatorControl: true })
    withVice(diff.context, {
      state: 'idle',
      live: false,
      textAvailable: false,
      refreshScreenshot: vi.fn(async () => {
        throw new Error('ERROR -- Wrong syntax')
      })
    })
    try {
      const rejection = screenDiffTool().execute(
        screenDiffTool().parse({ before: 'current', after: 'current' }),
        diff.context
      )
      await expect(rejection).rejects.toThrow(NO_VICE_SESSION_MESSAGE)
      await expect(rejection).rejects.not.toThrow(/ERROR --/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
