// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PNG } from 'pngjs'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { ToolPermission } from '../../core/shared/ai'
import type { BuildIdentity, BuildResult, MachineId } from '../../core/shared/types'
import { computeBuildIdentity } from '../../core/main/build/identity'
import { BATCH_ALLOWLIST } from '../../core/main/vice/batch'
import { ArtifactStore } from '../../core/main/vice/artifacts'
import { storeBuild } from '../../core/main/vice/buildStore'
import type { Region } from '../../core/main/vice/capture'
import type { McpSession } from '../session'
import { buildToolRegistry } from './registry'
import type { McpToolContext } from './types'
import { visualRegressionTool } from './visualRegression'

const tempRoots: string[] = []
afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function makeImage(
  width = 320,
  height = 200,
  pixels: Array<{ x: number; y: number; rgba: [number, number, number, number?] }> = []
): Buffer {
  const png = new PNG({ width, height })
  for (let index = 0; index < width * height; index += 1) {
    const offset = index * 4
    png.data[offset] = 0
    png.data[offset + 1] = 0
    png.data[offset + 2] = 0
    png.data[offset + 3] = 0xff
  }
  for (const pixel of pixels) {
    const offset = (pixel.y * width + pixel.x) * 4
    png.data[offset] = pixel.rgba[0]
    png.data[offset + 1] = pixel.rgba[1]
    png.data[offset + 2] = pixel.rgba[2]
    png.data[offset + 3] = pixel.rgba[3] ?? 0xff
  }
  return PNG.sync.write(png)
}

const FULL = makeImage()
const CHANGED = makeImage(320, 200, [
  { x: 2, y: 3, rgba: [200, 0, 0] },
  { x: 10, y: 20, rgba: [0, 200, 0] }
])
const SMALL_REGION = { x: 1, y: 2, width: 8, height: 6 }

function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

const BASE_PRG = Buffer.from([0x01, 0x08, 0xea, 0x01])
const LABELS = { main: 0x0810 }

class FakeVice {
  state: 'idle' | 'stopped' | 'running'
  runningBuild?: BuildIdentity
  pauseCalls = 0
  runCalls = 0
  lastOptions:
    | {
        machine: MachineId
        model?: string
      }
    | undefined

  constructor(state: 'idle' | 'stopped' | 'running', runningBuild?: BuildIdentity) {
    this.state = state
    this.runningBuild = runningBuild
  }

  get live(): boolean {
    return this.state === 'running' || this.state === 'stopped'
  }

  async pause(): Promise<void> {
    this.pauseCalls += 1
    if (this.state === 'running') this.state = 'stopped'
  }

  async run(): Promise<void> {
    this.runCalls += 1
    if (this.state === 'stopped') this.state = 'running'
  }
}

interface HarnessOptions {
  machine?: MachineId
  videoStandard?: 'PAL' | 'NTSC'
  allowed?: ToolPermission[]
  viceState?: 'idle' | 'stopped' | 'running'
  runningBuildPresent?: boolean
  buildPresent?: boolean
  storeBuild?: boolean
  png?: Buffer | ((region: Region) => Buffer)
  now?: () => Date
}

interface Harness {
  root: string
  projectDir: string
  store: ArtifactStore
  identity: BuildIdentity
  vice: FakeVice
  control: {
    machine: MachineId
    videoStandard: 'PAL' | 'NTSC'
    frameAdvance: ReturnType<typeof vi.fn>
    captureRegion: ReturnType<typeof vi.fn>
  }
  session: Record<string, unknown>
  tool: ReturnType<typeof visualRegressionTool>
  invoke: (args: unknown) => Promise<Record<string, unknown>>
  setPng: (png: Buffer | ((region: Region) => Buffer)) => void
  addBuild: (machine?: MachineId, seed?: number) => Promise<BuildIdentity>
}

async function makeHarness(options: HarnessOptions = {}): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), 'cs-visual-tool-'))
  tempRoots.push(root)
  const projectDir = join(root, 'project')
  mkdirSync(projectDir, { recursive: true })
  writeFileSync(join(projectDir, 'main.asm'), '* = $0801\n rts\n')
  const machine = options.machine ?? 'c64'
  const videoStandard = options.videoStandard ?? 'PAL'
  const allowed = new Set<ToolPermission>(options.allowed ?? ['read', 'write', 'emulator-control'])
  const store = new ArtifactStore({
    projectDir,
    root: join(root, 'artifacts'),
    projectWrite: true
  })
  const identity = computeBuildIdentity({
    projectDir,
    entryFile: 'main.asm',
    machine,
    toolchain: '64tass',
    prg: BASE_PRG,
    labels: LABELS,
    entryAddress: 0x0810,
    createdAt: '2026-01-01T00:00:00.000Z',
    serverVersion: '4.0.2'
  })
  let storedPrg: string | undefined
  if (options.storeBuild !== false) {
    const stored = await storeBuild(store, identity, BASE_PRG, LABELS)
    storedPrg = stored.prgPath
  }
  const viceState = options.viceState ?? 'running'
  const runningBuild =
    options.runningBuildPresent === false || viceState === 'idle' ? undefined : identity
  const vice = new FakeVice(viceState, runningBuild)
  let pngSource: Buffer | ((region: Region) => Buffer) = options.png ?? FULL
  const control = {
    machine,
    videoStandard,
    frameAdvance: vi.fn(async (call: { count: number; align: boolean; resume: boolean }) => ({
      completed: true,
      framesAdvanced: call.count,
      from: {} as never,
      to: {} as never,
      cyclesDelta: 0,
      cyclesPerFrame: null,
      boundaryLine: 250
    })),
    captureRegion: vi.fn(async (region: Region) => {
      const png = typeof pngSource === 'function' ? pngSource(region) : pngSource
      return {
        png,
        width: region.width * region.scale,
        height: region.height * region.scale
      }
    })
  }
  const buildResult: BuildResult | undefined =
    options.buildPresent === false
      ? undefined
      : {
          ok: true,
          problems: [],
          artifacts: {
            ...(storedPrg !== undefined ? { prg: storedPrg } : {}),
            labels: LABELS,
            build: identity
          }
        }
  const session: Record<string, unknown> = {
    projectDir,
    artifacts: store,
    vice,
    control,
    config: {
      schemaVersion: 1,
      name: 'demo',
      machine,
      toolchain: '64tass'
    },
    videoStandard,
    lastBuild: buildResult,
    allows: (permission: ToolPermission) => allowed.has(permission)
  }
  const context: McpToolContext = {
    session: session as unknown as McpSession,
    signal: new AbortController().signal,
    tools: new Map()
  }
  const tool = visualRegressionTool({
    now: options.now ?? (() => new Date('2026-03-04T05:06:07.000Z'))
  })
  const invoke = async (args: unknown): Promise<Record<string, unknown>> => {
    const parsed = tool.parse(args)
    return (await tool.execute(parsed, context)) as Record<string, unknown>
  }
  const addBuild = async (buildMachine: MachineId = 'c64', seed = 2): Promise<BuildIdentity> => {
    const prg = Buffer.from([0x01, 0x08, 0xea, seed & 0xff, 0xea])
    const next = computeBuildIdentity({
      projectDir,
      entryFile: 'main.asm',
      machine: buildMachine,
      toolchain: '64tass',
      prg,
      labels: LABELS,
      entryAddress: 0x0810,
      createdAt: '2026-01-02T00:00:00.000Z',
      serverVersion: '4.0.2'
    })
    await storeBuild(store, next, prg, LABELS)
    return next
  }
  return {
    root,
    projectDir,
    store,
    identity,
    vice,
    control,
    session,
    tool,
    invoke,
    setPng: (next) => {
      pngSource = next
    },
    addBuild
  }
}

function diffFiles(store: ArtifactStore): string[] {
  const dir = join(store.root, 'diffs')
  return existsSync(dir) ? readdirSync(dir).sort() : []
}

describe('visual_regression tool metadata and schema', () => {
  test('is an exported read tool with a terse description and strict schema', () => {
    const tool = visualRegressionTool()
    expect(tool.name).toBe('visual_regression')
    expect(tool.permission).toBe('read')
    expect(tool.description.trim().length).toBeGreaterThan(0)
    expect(tool.description.length).toBeLessThanOrEqual(200)
    expect(tool.parameters).toMatchObject({
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['compare', 'approve', 'list', 'delete'],
          default: 'compare'
        },
        name: { type: 'string' },
        tolerance: {
          type: 'object',
          properties: {
            channelDelta: { type: 'integer', minimum: 0, maximum: 255 },
            maxChangedPixels: { type: 'integer', minimum: 0, maximum: 64000 },
            maxPercent: { type: 'number', minimum: 0, maximum: 100 }
          },
          additionalProperties: false
        },
        masks: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              x: { type: 'integer', minimum: 0 },
              y: { type: 'integer', minimum: 0 },
              width: { type: 'integer', minimum: 1 },
              height: { type: 'integer', minimum: 1 }
            },
            required: ['x', 'y', 'width', 'height'],
            additionalProperties: false
          },
          maxItems: 256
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
          additionalProperties: false
        },
        after: {
          type: 'object',
          properties: {
            frames: { type: 'integer', minimum: 0, maximum: 3600 },
            align: { type: 'boolean' }
          },
          additionalProperties: false
        },
        frames: { type: 'integer', minimum: 0, maximum: 3600 },
        align: { type: 'boolean' },
        force: { type: 'boolean', default: false },
        requireSameBuild: { type: 'boolean', default: false },
        includeDiff: { type: 'boolean', default: true },
        includeImage: { type: 'boolean', default: false },
        exportPath: { type: 'string', minLength: 1, maxLength: 4096 },
        exportCurrent: { type: 'boolean', default: false },
        overwrite: { type: 'boolean', default: false }
      },
      additionalProperties: false
    })
    expect(tool.parameters).toMatchObject({
      properties: {
        exportPath: { type: 'string', minLength: 1, maxLength: 4096 },
        exportCurrent: { type: 'boolean', default: false },
        overwrite: { type: 'boolean', default: false }
      }
    })
    expect(tool.parameters).not.toHaveProperty('required')
  })

  test('is registered but not batch-allowlisted', () => {
    const registry = buildToolRegistry()
    expect(registry).toHaveLength(62)
    expect(registry.map((entry) => entry.name)).toContain('visual_regression')
    expect(BATCH_ALLOWLIST.has('visual_regression')).toBe(false)
    expect(BATCH_ALLOWLIST.size).toBe(28)
  })
})

describe('visual_regression argument validation', () => {
  test('rejects crop on compare but accepts crop standard/legacy on approve', () => {
    const tool = visualRegressionTool()
    expect(() => tool.parse({ action: 'compare', name: 'title', crop: 'legacy' })).toThrow(
      /crop override|baseline cropMode/i
    )
    expect(() => tool.parse({ name: 'title', crop: 'standard' })).toThrow(
      /crop override|baseline cropMode/i
    )
    expect(tool.parse({ action: 'approve', name: 'title', crop: 'legacy' })).toMatchObject({
      action: 'approve',
      crop: 'legacy'
    })
    expect(tool.parse({ action: 'approve', name: 'title' })).not.toHaveProperty('crop')
  })

  const tool = visualRegressionTool()

  test('parses defaults, actions and after aliases', () => {
    expect(tool.parse({ action: 'list' })).toMatchObject({ action: 'list' })
    expect(tool.parse({ name: 'title' })).toMatchObject({
      action: 'compare',
      name: 'title',
      force: false,
      requireSameBuild: false,
      includeDiff: true,
      includeImage: false,
      exportCurrent: false,
      overwrite: false
    })
    expect(
      tool.parse({
        name: 'title',
        exportPath: 'exports/title',
        exportCurrent: true,
        overwrite: true
      })
    ).toMatchObject({
      action: 'compare',
      exportPath: 'exports/title',
      exportCurrent: true,
      overwrite: true
    })
    expect(() => tool.parse({ name: 'title', exportCurrent: true })).toThrow(
      /exportCurrent.*exportPath/i
    )
    expect(() => tool.parse({ name: 'title', overwrite: true })).toThrow(/overwrite.*exportPath/i)
    expect(() =>
      tool.parse({ action: 'approve', name: 'title', exportPath: 'exports/title' })
    ).toThrow(/exportPath.*compare/i)
    expect(() => tool.parse({ action: 'list', exportPath: 'exports/title' })).toThrow(
      /exportPath.*compare/i
    )
    expect(() => tool.parse({ action: 'delete', name: 'title', overwrite: true })).toThrow(
      /overwrite.*compare/i
    )
    expect(tool.parse({ name: 'title' }).after).toBeUndefined()
    expect(tool.parse({ name: 'title', after: {} }).after).toEqual({ frames: 0, align: true })
    expect(tool.parse({ name: 'title', after: { frames: 2 } }).after).toEqual({
      frames: 2,
      align: true
    })
    expect(tool.parse({ name: 'title', frames: 2, align: false }).after).toEqual({
      frames: 2,
      align: false
    })
    expect(tool.parse({ action: 'approve', name: 'title' }).action).toBe('approve')
    expect(tool.parse({ action: 'delete', name: 'title' }).action).toBe('delete')
    expect(
      tool.parse({
        action: 'approve',
        name: 'title',
        tolerance: { channelDelta: 5 },
        masks: [{ x: 0, y: 0, width: 2, height: 2 }],
        region: SMALL_REGION,
        force: true
      })
    ).toMatchObject({
      tolerance: { channelDelta: 5 },
      masks: [{ x: 0, y: 0, width: 2, height: 2 }],
      region: SMALL_REGION,
      force: true
    })
  })

  test.each([
    ['unknown action', { action: 'export', name: 'title' }],
    ['missing name for compare', {}],
    ['missing name for approve', { action: 'approve' }],
    ['missing name for delete', { action: 'delete' }],
    ['unsafe name traversal', { name: '../escape' }],
    ['unsafe name extension', { name: 'title.png' }],
    ['overlong name', { name: 'a'.repeat(81) }],
    ['empty name', { action: 'approve', name: '' }],
    ['after plus frames', { name: 'title', after: {}, frames: 1 }],
    ['after plus align', { name: 'title', after: {}, align: true }],
    ['frames below 0', { name: 'title', frames: -1 }],
    ['frames above 3600', { name: 'title', frames: 3601 }],
    ['non-integer frames', { name: 'title', frames: 1.5 }],
    ['frame as string', { name: 'title', frames: '1' }],
    ['invalid align', { name: 'title', align: 'yes' }],
    ['after unknown key', { name: 'title', after: { count: 1 } }],
    ['region outside display', { name: 'title', region: { x: 319, y: 0, width: 2, height: 1 } }],
    ['region missing field', { name: 'title', region: { x: 0, y: 0, width: 2 } }],
    ['region zero width', { name: 'title', region: { x: 0, y: 0, width: 0, height: 1 } }],
    ['region non-integer', { name: 'title', region: { x: 0.5, y: 0, width: 1, height: 1 } }],
    ['mask outside image', { name: 'title', masks: [{ x: 319, y: 0, width: 2, height: 1 }] }],
    ['mask zero height', { name: 'title', masks: [{ x: 0, y: 0, width: 1, height: 0 }] }],
    [
      'too many masks',
      {
        name: 'title',
        masks: Array.from({ length: 257 }, () => ({ x: 0, y: 0, width: 1, height: 1 }))
      }
    ],
    ['channelDelta above 255', { name: 'title', tolerance: { channelDelta: 256 } }],
    ['channelDelta non-integer', { name: 'title', tolerance: { channelDelta: 1.5 } }],
    ['maxChangedPixels negative', { name: 'title', tolerance: { maxChangedPixels: -1 } }],
    ['maxChangedPixels huge', { name: 'title', tolerance: { maxChangedPixels: 64001 } }],
    ['maxPercent above 100', { name: 'title', tolerance: { maxPercent: 101 } }],
    ['maxPercent negative', { name: 'title', tolerance: { maxPercent: -1 } }],
    ['tolerance unknown key', { name: 'title', tolerance: { threshold: 1 } }],
    ['unknown top-level field', { name: 'title', path: '/tmp/x' }],
    ['non-boolean force', { name: 'title', force: 'yes' }],
    ['non-boolean includeDiff', { name: 'title', includeDiff: 'no' }],
    ['empty exportPath', { name: 'title', exportPath: '' }],
    ['overlong exportPath', { name: 'title', exportPath: 'a'.repeat(4097) }],
    ['non-boolean exportCurrent', { name: 'title', exportPath: 'out', exportCurrent: 'yes' }],
    ['non-boolean overwrite', { name: 'title', exportPath: 'out', overwrite: 1 }]
  ])('rejects %s', (_label, request) => {
    expect(() => tool.parse(request)).toThrow()
  })
})

describe('visual_regression permissions and build resolution', () => {
  test('compare requires dynamic emulator-control before touching the session', async () => {
    const h = await makeHarness({ allowed: ['read'] })
    await expect(h.invoke({ name: 'title' })).rejects.toThrow(
      /Visual regression compare requires the emulator-control permission; start the server with --emulator-control or --agent\./
    )
    expect(h.control.captureRegion).not.toHaveBeenCalled()
    expect(h.control.frameAdvance).not.toHaveBeenCalled()
    expect(h.vice.pauseCalls).toBe(0)
  })

  test('approve requires write and emulator-control before capturing', async () => {
    const noWrite = await makeHarness({ allowed: ['read', 'emulator-control'] })
    await expect(noWrite.invoke({ action: 'approve', name: 'title' })).rejects.toThrow(
      /Visual regression approve requires the write permission; start the server with --project-write\./
    )
    expect(noWrite.control.captureRegion).not.toHaveBeenCalled()

    const noControl = await makeHarness({ allowed: ['read', 'write'] })
    await expect(noControl.invoke({ action: 'approve', name: 'title' })).rejects.toThrow(
      /Visual regression approve requires the emulator-control permission; start the server with --emulator-control or --agent\./
    )
    expect(noControl.control.captureRegion).not.toHaveBeenCalled()
  })

  test('compare exportPath requires dynamic write before build resolution or capture', async () => {
    const h = await makeHarness({ allowed: ['read', 'emulator-control'] })
    await expect(
      h.invoke({ name: 'title', exportPath: 'exports/title', exportCurrent: true })
    ).rejects.toThrow(
      'Visual regression export requires the write permission; start the server with --project-write.'
    )
    expect(h.control.captureRegion).not.toHaveBeenCalled()
    expect(existsSync(join(h.projectDir, 'exports'))).toBe(false)
  })

  test('delete requires write and list needs read only', async () => {
    const h = await makeHarness({ allowed: ['read'] })
    await expect(h.invoke({ action: 'delete', name: 'title' })).rejects.toThrow(
      /Visual regression delete requires the write permission; start the server with --project-write\./
    )
    const listed = await h.invoke({ action: 'list' })
    expect(listed).toMatchObject({ action: 'list', ok: true, baselines: [], warnings: [] })
    expect(h.control.captureRegion).not.toHaveBeenCalled()
  })

  test('requires a live primary session with a verified running build', async () => {
    const idle = await makeHarness({ viceState: 'idle' })
    await expect(idle.invoke({ name: 'title' })).rejects.toThrow(
      /live primary session with a verified running build identity.*run or start/i
    )
    expect(idle.control.captureRegion).not.toHaveBeenCalled()

    const noIdentity = await makeHarness({ runningBuildPresent: false })
    await expect(noIdentity.invoke({ action: 'approve', name: 'title' })).rejects.toThrow(
      /live primary session with a verified running build identity/i
    )
    expect(noIdentity.control.captureRegion).not.toHaveBeenCalled()
  })

  test('refuses to capture when the running build artifact is missing from the store', async () => {
    const h = await makeHarness({ storeBuild: false })
    await expect(h.invoke({ name: 'title' })).rejects.toThrow(/build|artifact|missing/i)
    expect(h.control.captureRegion).not.toHaveBeenCalled()
    await expect(h.invoke({ action: 'approve', name: 'title' })).rejects.toThrow(
      /build|artifact|missing/i
    )
    expect(h.control.captureRegion).not.toHaveBeenCalled()
  })

  test('rejects unsupported machines with a capability error before capture', async () => {
    const h = await makeHarness()
    const vic20 = await h.addBuild('vic20', 5)
    h.vice.runningBuild = vic20
    await expect(h.invoke({ name: 'title' })).rejects.toThrow(/vic20/i)
    expect(h.control.captureRegion).not.toHaveBeenCalled()
    await expect(h.invoke({ action: 'approve', name: 'title' })).rejects.toThrow(/VIC-II/i)
    expect(h.control.captureRegion).not.toHaveBeenCalled()
  })
})

describe('visual_regression approve and compare behaviour', () => {
  test('approves a baseline, then compares identical and changed screens with deterministic diffs', async () => {
    const h = await makeHarness()
    const sourceBefore = readFileSync(join(h.projectDir, 'main.asm'), 'utf8')

    const approved = await h.invoke({ action: 'approve', name: 'title' })
    expect(approved).toMatchObject({
      action: 'approve',
      ok: true,
      name: 'title',
      build: h.identity,
      serverVersion: '4.0.2',
      machine: 'c64',
      videoStandard: 'PAL',
      overwritten: false,
      warnings: []
    })
    const manifestPath = join(h.projectDir, 'tests', 'visual', 'title.json')
    const pngPath = join(h.projectDir, 'tests', 'visual', 'title.png')
    expect(existsSync(manifestPath)).toBe(true)
    expect(existsSync(pngPath)).toBe(true)
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
    expect(manifest).toMatchObject({
      schemaVersion: 1,
      name: 'title',
      png: 'title.png',
      sha256: sha256(FULL),
      width: 320,
      height: 200,
      region: { x: 0, y: 0, width: 320, height: 200 },
      machine: 'c64',
      videoStandard: 'PAL',
      createdWithBuild: { buildId: h.identity.buildId, prgSha256: h.identity.prgSha256 },
      approvedAt: '2026-03-04T05:06:07.000Z',
      approvedBy: 'local'
    })
    expect(h.control.frameAdvance).not.toHaveBeenCalled()
    expect(h.control.captureRegion).toHaveBeenCalledWith(
      {
        x: 0,
        y: 0,
        width: 320,
        height: 200,
        scale: 1
      },
      { crop: 'standard' }
    )
    expect(h.vice.state).toBe('running')
    expect(h.vice.pauseCalls).toBe(1)
    expect(h.vice.runCalls).toBe(1)
    expect(readFileSync(join(h.projectDir, 'main.asm'), 'utf8')).toBe(sourceBefore)

    const baselineBytes = readFileSync(pngPath)
    const manifestBytes = readFileSync(manifestPath)
    const same = await h.invoke({ name: 'title' })
    expect(same).toMatchObject({
      action: 'compare',
      ok: true,
      pass: true,
      name: 'title',
      build: h.identity,
      serverVersion: '4.0.2',
      baselineBuild: { buildId: h.identity.buildId, prgSha256: h.identity.prgSha256 },
      metrics: {
        changedPixels: 0,
        changedPercent: 0,
        totalPixels: 64000,
        maxChannelDelta: 0,
        bbox: null
      },
      imagesOmitted: false
    })
    const sameDiff = same.diff as { path: string; sha256: string; id: string }
    expect(sameDiff.path).toBe(join(h.store.root, sameDiff.id))
    expect(sameDiff.id.startsWith('diffs/')).toBe(true)
    expect(existsSync(sameDiff.path)).toBe(true)
    expect(same.__mcpImages).toHaveLength(1)
    expect((same.__mcpImages as Array<{ mimeType: string }>)[0]?.mimeType).toBe('image/png')

    const repeat = await h.invoke({ name: 'title' })
    expect(repeat.diff).toEqual(same.diff)
    expect(repeat.metrics).toEqual(same.metrics)
    expect(readFileSync(pngPath)).toEqual(baselineBytes)
    expect(readFileSync(manifestPath)).toEqual(manifestBytes)
    expect(readFileSync(join(h.projectDir, 'main.asm'), 'utf8')).toBe(sourceBefore)

    h.setPng(CHANGED)
    const changed = await h.invoke({ name: 'title', includeImage: true })
    expect(changed).toMatchObject({
      action: 'compare',
      ok: false,
      pass: false,
      imagesOmitted: false
    })
    const changedMetrics = changed.metrics as {
      changedPixels: number
      changedPercent: number
      bbox: { x: number; y: number; width: number; height: number }
      rows: number[]
    }
    expect(changedMetrics.changedPixels).toBe(2)
    expect(changedMetrics.changedPercent).toBeCloseTo(0.0031, 4)
    expect(changedMetrics.bbox).toEqual({ x: 2, y: 3, width: 9, height: 18 })
    expect(changedMetrics.rows[3]).toBe(1)
    expect(changedMetrics.rows[20]).toBe(1)
    const changedDiff = changed.diff as { path: string }
    expect(existsSync(changedDiff.path)).toBe(true)
    const images = changed.__mcpImages as Array<{ data: string; mimeType: string }>
    expect(images).toHaveLength(2)
    expect(images[0]).toEqual({ data: CHANGED.toString('base64'), mimeType: 'image/png' })
    expect(images[1]?.mimeType).toBe('image/png')

    const repeatChanged = await h.invoke({ name: 'title' })
    expect(repeatChanged.diff).toEqual(changed.diff)

    const diffCount = diffFiles(h.store).length
    const noDiff = await h.invoke({ name: 'title', includeDiff: false })
    expect(noDiff.diff).toBeUndefined()
    expect(noDiff).not.toHaveProperty('__mcpImages')
    expect(noDiff).not.toHaveProperty('imagesOmitted')
    expect(diffFiles(h.store).length).toBe(diffCount)

    const imageOnly = await h.invoke({ name: 'title', includeDiff: false, includeImage: true })
    expect(imageOnly.diff).toBeUndefined()
    expect(imageOnly.__mcpImages).toHaveLength(1)
    expect(imageOnly.imagesOmitted).toBe(false)

    expect(h.vice.state).toBe('running')
    expect(readFileSync(pngPath)).toEqual(baselineBytes)
    expect(readFileSync(manifestPath)).toEqual(manifestBytes)
  })

  test('uses manifest tolerance and masks by default and supports per-compare overrides', async () => {
    const h = await makeHarness()
    await h.invoke({
      action: 'approve',
      name: 'title',
      tolerance: { channelDelta: 0, maxChangedPixels: 1, maxPercent: 5 },
      masks: [{ x: 2, y: 3, width: 1, height: 1 }]
    })
    h.setPng(CHANGED)
    const compared = await h.invoke({ name: 'title' })
    expect(compared.pass).toBe(true)
    expect(compared.metrics).toMatchObject({ changedPixels: 1 })
    expect(compared.thresholds).toEqual({
      channelDelta: 0,
      maxChangedPixels: 1,
      maxPercent: 5
    })
    expect(compared.masks).toEqual([{ x: 2, y: 3, width: 1, height: 1 }])

    const strict = await h.invoke({
      name: 'title',
      tolerance: { channelDelta: 0, maxChangedPixels: 0, maxPercent: 0 }
    })
    expect(strict.pass).toBe(false)
    expect(strict.metrics).toMatchObject({ changedPixels: 1 })

    const masked = await h.invoke({
      name: 'title',
      masks: [
        { x: 2, y: 3, width: 1, height: 1 },
        { x: 10, y: 20, width: 1, height: 1 }
      ]
    })
    expect(masked.pass).toBe(true)
    expect(masked.metrics).toMatchObject({ changedPixels: 0 })
  })

  test('supports region approve/compare and deterministic after timing', async () => {
    const h = await makeHarness({
      png: (region) => makeImage(region.width, region.height)
    })
    await h.invoke({
      action: 'approve',
      name: 'region',
      region: SMALL_REGION,
      after: { frames: 2 }
    })
    expect(h.control.frameAdvance).toHaveBeenCalledWith({
      count: 2,
      align: true,
      resume: false
    })
    expect(h.control.captureRegion).toHaveBeenCalledWith(
      { ...SMALL_REGION, scale: 1 },
      { crop: 'standard' }
    )
    expect(h.vice.state).toBe('running')

    h.control.frameAdvance.mockClear()
    const compared = await h.invoke({
      name: 'region',
      region: SMALL_REGION,
      frames: 3,
      align: false
    })
    expect(compared).toMatchObject({ pass: true, ok: true })
    expect(h.control.frameAdvance).toHaveBeenCalledWith({
      count: 3,
      align: false,
      resume: false
    })

    h.control.frameAdvance.mockClear()
    await h.invoke({ name: 'region' })
    expect(h.control.frameAdvance).not.toHaveBeenCalled()
  })

  test('leaves a stopped machine stopped and restores running state after failures', async () => {
    const stopped = await makeHarness({ viceState: 'stopped' })
    await stopped.invoke({ action: 'approve', name: 'title' })
    expect(stopped.vice.pauseCalls).toBe(0)
    expect(stopped.vice.runCalls).toBe(0)
    expect(stopped.vice.state).toBe('stopped')

    const h = await makeHarness()
    await h.invoke({ action: 'approve', name: 'title' })
    h.control.frameAdvance.mockResolvedValueOnce({
      completed: false,
      framesAdvanced: 1,
      breakpoint: { checkpoint: 7, pc: 0x0810 },
      from: {} as never,
      to: {} as never,
      cyclesDelta: 0,
      cyclesPerFrame: null,
      boundaryLine: 250
    })
    h.control.captureRegion.mockClear()
    const diffsBefore = diffFiles(h.store)
    await expect(h.invoke({ name: 'title', after: { frames: 2 } })).rejects.toThrow(
      /checkpoint 7|frame boundary|stopped/i
    )
    expect(h.control.captureRegion).not.toHaveBeenCalled()
    expect(h.vice.state).toBe('running')
    expect(h.vice.runCalls).toBeGreaterThanOrEqual(2)
    expect(diffFiles(h.store)).toEqual(diffsBefore)

    h.control.captureRegion.mockRejectedValueOnce(new Error('screen capture failed.'))
    await expect(h.invoke({ name: 'title' })).rejects.toThrow('screen capture failed.')
    expect(h.vice.state).toBe('running')
    expect(diffFiles(h.store)).toEqual(diffsBefore)
  })

  test('refuses overwrite without force and overwrites with force through the tool', async () => {
    const h = await makeHarness()
    await h.invoke({ action: 'approve', name: 'title' })
    const manifestPath = join(h.projectDir, 'tests', 'visual', 'title.json')
    const before = readFileSync(manifestPath)
    h.setPng(CHANGED)
    const callsBefore = h.control.captureRegion.mock.calls.length
    await expect(h.invoke({ action: 'approve', name: 'title' })).rejects.toThrow(/force/i)
    expect(h.control.captureRegion.mock.calls.length).toBe(callsBefore)
    expect(readFileSync(manifestPath)).toEqual(before)

    const forced = await h.invoke({ action: 'approve', name: 'title', force: true })
    expect(forced).toMatchObject({ ok: true, overwritten: true })
    const after = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
    expect(after.sha256).toBe(sha256(CHANGED))
    expect(readFileSync(join(h.projectDir, 'main.asm'), 'utf8')).toBe('* = $0801\n rts\n')
  })

  test('includes the approved baseline image only when includeImage is requested', async () => {
    const h = await makeHarness()
    const without = await h.invoke({ action: 'approve', name: 'plain' })
    expect(without).not.toHaveProperty('__mcpImages')
    expect(without).not.toHaveProperty('imagesOmitted')

    const withImage = await h.invoke({ action: 'approve', name: 'pictured', includeImage: true })
    expect(withImage.__mcpImages).toHaveLength(1)
    expect((withImage.__mcpImages as Array<{ data: string }>)[0]?.data).toBe(
      FULL.toString('base64')
    )
    expect(withImage.imagesOmitted).toBe(false)
  })

  test('exports deterministic difference/current files and enforces overwrite before capture', async () => {
    const h = await makeHarness()
    await h.invoke({ action: 'approve', name: 'title' })
    const baselineDir = join(h.projectDir, 'tests', 'visual')
    const manifestBefore = readFileSync(join(baselineDir, 'title.json'))
    const pngBefore = readFileSync(join(baselineDir, 'title.png'))
    h.setPng(CHANGED)
    const capturedBefore = h.control.captureRegion.mock.calls.length
    const first = await h.invoke({
      name: 'title',
      includeDiff: false,
      exportPath: 'exports/title',
      exportCurrent: true
    })
    expect(h.control.captureRegion.mock.calls.length).toBe(capturedBefore + 1)
    expect(first.diff).toBeUndefined()
    expect(first).not.toHaveProperty('__mcpImages')
    const exportDir = join(h.projectDir, 'exports', 'title')
    const diffBytes = readFileSync(join(exportDir, 'difference.png'))
    expect(readFileSync(join(exportDir, 'current.png'))).toEqual(CHANGED)
    expect(first.exportedFiles).toEqual([
      {
        path: 'exports/title/difference.png',
        bytes: diffBytes.length,
        sha256: sha256(diffBytes)
      },
      {
        path: 'exports/title/current.png',
        bytes: CHANGED.length,
        sha256: sha256(CHANGED)
      }
    ])
    expect(readFileSync(join(baselineDir, 'title.json'))).toEqual(manifestBefore)
    expect(readFileSync(join(baselineDir, 'title.png'))).toEqual(pngBefore)

    const callsBeforeConflict = h.control.captureRegion.mock.calls.length
    await expect(
      h.invoke({ name: 'title', includeDiff: false, exportPath: 'exports/title' })
    ).rejects.toThrow(/already exists|overwrite/i)
    expect(h.control.captureRegion.mock.calls.length).toBe(callsBeforeConflict)

    writeFileSync(join(exportDir, 'notes.txt'), 'keep')
    const repeat = await h.invoke({
      name: 'title',
      includeDiff: false,
      exportPath: 'exports/title',
      overwrite: true
    })
    expect(repeat.exportedFiles).toEqual([
      {
        path: 'exports/title/difference.png',
        bytes: diffBytes.length,
        sha256: sha256(diffBytes)
      }
    ])
    expect(readFileSync(join(exportDir, 'difference.png'))).toEqual(diffBytes)
    expect(readFileSync(join(exportDir, 'notes.txt'), 'utf8')).toBe('keep')
    expect(readFileSync(join(baselineDir, 'title.json'))).toEqual(manifestBefore)

    const linkedOutside = join(h.root, 'outside-export')
    mkdirSync(linkedOutside)
    symlinkSync(linkedOutside, join(h.projectDir, 'linked-export'), 'dir')
    const callsBeforeLinked = h.control.captureRegion.mock.calls.length
    await expect(h.invoke({ name: 'title', exportPath: 'linked-export' })).rejects.toThrow(
      /symlink/i
    )
    await expect(h.invoke({ name: 'title', exportPath: '.git/visual' })).rejects.toThrow(/\.git/i)
    expect(h.control.captureRegion.mock.calls.length).toBe(callsBeforeLinked)
  })

  test('enforces requireSameBuild and reports machine/video-standard mismatches', async () => {
    const h = await makeHarness()
    await h.invoke({ action: 'approve', name: 'title' })
    h.control.captureRegion.mockClear()
    const other = await h.addBuild('c64', 2)
    h.vice.runningBuild = other
    await expect(h.invoke({ name: 'title', requireSameBuild: true })).rejects.toThrow(
      /requireSameBuild|build/i
    )
    await expect(h.invoke({ name: 'title', requireSameBuild: true, force: true })).rejects.toThrow(
      /requireSameBuild|build/i
    )
    expect(h.control.captureRegion).not.toHaveBeenCalled()
    const crossBuild = await h.invoke({ name: 'title' })
    expect(crossBuild.pass).toBe(true)

    h.vice.runningBuild = h.identity
    const c128 = await h.addBuild('c128', 3)
    h.vice.runningBuild = c128
    h.control.captureRegion.mockClear()
    await expect(h.invoke({ name: 'title' })).rejects.toThrow(/machine.*force/i)
    expect(h.control.captureRegion).not.toHaveBeenCalled()
    const forcedMachine = await h.invoke({ name: 'title', force: true })
    expect(forcedMachine.pass).toBe(true)
    expect((forcedMachine.warnings as string[]).join(' ')).toMatch(/c64.*c128/i)

    h.vice.runningBuild = h.identity
    h.session.videoStandard = 'NTSC'
    h.control.videoStandard = 'NTSC'
    h.control.captureRegion.mockClear()
    await expect(h.invoke({ name: 'title' })).rejects.toThrow(/video standard.*force/i)
    expect(h.control.captureRegion).not.toHaveBeenCalled()
    const forcedStandard = await h.invoke({ name: 'title', force: true })
    expect((forcedStandard.warnings as string[]).join(' ')).toMatch(/PAL.*NTSC/i)
  })

  test('lists and deletes baselines through the tool without touching the game source', async () => {
    const h = await makeHarness()
    await h.invoke({ action: 'approve', name: 'zeta' })
    await h.invoke({ action: 'approve', name: 'alpha' })
    const dir = join(h.projectDir, 'tests', 'visual')
    writeFileSync(join(dir, 'bad.json'), '{not json')
    const callsBefore = h.control.captureRegion.mock.calls.length
    const listed = await h.invoke({ action: 'list' })
    expect(listed).toMatchObject({
      action: 'list',
      ok: true,
      build: h.identity,
      serverVersion: '4.0.2'
    })
    const baselines = listed.baselines as Array<{ name: string; pngPath: string }>
    expect(baselines.map((entry) => entry.name)).toEqual(['alpha', 'zeta'])
    expect(baselines[0]?.pngPath).toBe(join(dir, 'alpha.png'))
    expect((listed.warnings as string[]).join(' ')).toMatch(/invalid JSON/i)
    expect(h.control.captureRegion.mock.calls.length).toBe(callsBefore)

    const deleted = await h.invoke({ action: 'delete', name: 'alpha' })
    expect(deleted).toMatchObject({
      action: 'delete',
      ok: true,
      build: h.identity,
      serverVersion: '4.0.2',
      name: 'alpha'
    })
    expect(existsSync(join(dir, 'alpha.png'))).toBe(false)
    expect(existsSync(join(dir, 'alpha.json'))).toBe(false)
    expect(existsSync(join(dir, 'zeta.png'))).toBe(true)
    await expect(h.invoke({ action: 'delete', name: 'alpha' })).rejects.toThrow(/not found/i)
    expect(readFileSync(join(h.projectDir, 'main.asm'), 'utf8')).toBe('* = $0801\n rts\n')
  })

  test('list reports build as null when no build identity is known', async () => {
    const h = await makeHarness({ viceState: 'idle', buildPresent: false })
    const listed = await h.invoke({ action: 'list' })
    expect(listed).toMatchObject({
      action: 'list',
      ok: true,
      build: null,
      serverVersion: '4.0.2',
      baselines: [],
      warnings: []
    })
  })

  test('returns JSON-serialisable results with no dangling image seams on errors', async () => {
    const h = await makeHarness()
    await h.invoke({ action: 'approve', name: 'title' })
    const compared = await h.invoke({ name: 'title', includeImage: true })
    const text = JSON.stringify(compared)
    expect(JSON.parse(text)).toMatchObject({
      action: 'compare',
      pass: true,
      build: { buildId: h.identity.buildId }
    })
    expect(Array.isArray(compared.__mcpImages)).toBe(true)
    expect(
      (compared.__mcpImages as Array<{ mimeType: string }>).every(
        (image) => image.mimeType === 'image/png'
      )
    ).toBe(true)
    expect(existsSync(join(h.store.root, 'diffs'))).toBe(true)
  })
})
