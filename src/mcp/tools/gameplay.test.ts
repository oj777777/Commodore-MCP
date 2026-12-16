// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PNG } from 'pngjs'
import { afterEach, describe, expect, test } from 'vitest'
import type { ToolPermission } from '../../core/shared/ai'
import { C64_PALETTE } from '../../core/shared/c64/palette'
import type { BuildIdentity, BuildResult } from '../../core/shared/types'
import { computeBuildIdentity } from '../../core/main/build/identity'
import { ArtifactStore } from '../../core/main/vice/artifacts'
import { storeBuild } from '../../core/main/vice/buildStore'
import type { TimingSnapshot } from '../../core/main/vice/control'
import type {
  GameplayBackend,
  GameplayBackendContext,
  GameplayBackendHandle
} from '../../core/main/vice/gameplay'
import type { McpSession } from '../session'
import { gameplayTestTool } from './gameplay'
import type { McpToolContext } from './types'

const tempRoots: string[] = []
afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const MAIN = 0x0810
const LABELS = { main: MAIN }
const PRG = Buffer.from([0x01, 0x08, 0xea, 0x60])

function makePng(): Buffer {
  const png = new PNG({ width: 320, height: 200 })
  for (let i = 0; i < 320 * 200; i += 1) {
    const offset = i * 4
    const rgb = C64_PALETTE[0]!
    png.data[offset] = rgb.r
    png.data[offset + 1] = rgb.g
    png.data[offset + 2] = rgb.b
    png.data[offset + 3] = 0xff
  }
  return PNG.sync.write(png)
}

const BLACK_PNG = makePng()

function makeFakeBackend(): GameplayBackend {
  const timing = (): TimingSnapshot => ({
    cycles: 0,
    frame: 0,
    rasterLine: 250,
    rasterCycle: 0,
    videoStandard: 'PAL',
    cyclesPerLine: 63,
    linesPerFrame: 312,
    frameBoundaryLine: 250,
    atFrameBoundary: true
  })
  return {
    machine: 'c64',
    videoStandard: 'PAL',
    labels: LABELS,
    timing: async () => timing(),
    align: async () => undefined,
    advanceFrames: async (count) => ({ framesAdvanced: count, to: timing() }),
    joystick: async () => ({ mask: 0, position: timing() }),
    captureScreenshot: async () => ({ png: BLACK_PNG, width: 320, height: 200 }),
    readMemory: async () => Buffer.from([0]),
    readIoMemory: async () => Buffer.alloc(25),
    registers: async () => ({ A: 1, X: 2, Y: 3, SP: 255, PC: MAIN, FL: 0, LIN: 250, CYC: 0 }),
    screenText: async () => 'HELLO',
    waitCondition: async () => ({
      conditionMet: true,
      timedOut: false,
      elapsedMs: 0,
      position: timing(),
      cycles: 0,
      pc: MAIN
    }),
    saveCheckpoint: async (name) => ({
      name,
      path: join('snapshots', `${name}.vsf`),
      bytes: 1,
      sha256: 'a'.repeat(64),
      manifestPath: join('snapshots', `${name}.json`),
      createdAt: '2026-01-01T00:00:00.000Z',
      machine: 'c64',
      videoStandard: 'PAL',
      projectDir: ''
    }),
    deleteCheckpoint: async () => undefined,
    loadSnapshot: async () => ({
      pc: MAIN,
      position: timing(),
      rearmed: 0,
      warnings: [],
      manifest: {
        name: 'x',
        path: '',
        bytes: 1,
        sha256: 'a'.repeat(64),
        manifestPath: '',
        createdAt: '2026-01-01T00:00:00.000Z',
        machine: 'c64',
        videoStandard: 'PAL',
        projectDir: ''
      }
    }),
    dumpSnapshot: async () => undefined,
    executionTrace: async () => ({ count: 0, instructions: [], raw: [] }),
    textAvailable: () => false,
    profileStart: async () => undefined,
    profileFlat: async () => '',
    profileOff: async () => undefined,
    measureBudget: async (request) => ({
      build: request.build,
      serverVersion: request.serverVersion,
      target: 'primary',
      framesRequested: request.frames,
      framesMeasured: request.frames,
      warmupFrames: request.warmupFrames,
      markersFound: request.frames,
      workCycles: { avg: 1, min: 1, max: 1, peak: 1 },
      budgetCycles: 19656,
      budgetModel: 'geometry',
      frameCycles: 19656,
      reservedCycles: 0,
      overrunFrames: 0,
      overrunPercent: 0,
      overrunCyclePercent: 0,
      peakOverrunCycles: 0,
      worstFrames: [],
      markerPolicy: 'strict',
      markerResolution: {
        source: 'request',
        kind: 'pc',
        address: 0x0812,
        method: 'checkpoint-pc',
        checkpointCount: 1
      },
      anomalies: [],
      excludedFrames: [],
      warnings: [],
      position: timing()
    })
  }
}

interface Harness {
  root: string
  projectDir: string
  store: ArtifactStore
  identity: BuildIdentity
  context: McpToolContext
  contexts: GameplayBackendContext[]
  cleanup: Array<{ resume: boolean }>
  tool: ReturnType<typeof gameplayTestTool>
  call: (args: unknown) => Promise<Record<string, unknown>>
}

async function makeHarness(
  options: {
    permissions?: ToolPermission[]
    withBuild?: boolean
  } = {}
): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), 'cs-gameplay-tool-'))
  tempRoots.push(root)
  const projectDir = join(root, 'project')
  mkdirSync(projectDir, { recursive: true })
  writeFileSync(join(projectDir, 'main.asm'), '* = $0801\n rts\n')
  writeFileSync(
    join(projectDir, 'commodore-studio.json'),
    JSON.stringify({
      schemaVersion: 1,
      name: 'gameplay-tool',
      machine: 'c64',
      toolchain: '64tass'
    })
  )
  const permissions = new Set<ToolPermission>(
    options.permissions ?? ['read', 'write', 'emulator-control', 'emulator-write']
  )
  const store = new ArtifactStore({
    projectDir,
    root: join(root, 'artifacts'),
    projectWrite: permissions.has('write')
  })
  const identity = computeBuildIdentity({
    projectDir,
    entryFile: 'main.asm',
    machine: 'c64',
    toolchain: '64tass',
    prg: PRG,
    labels: LABELS,
    entryAddress: MAIN,
    createdAt: '2026-01-01T00:00:00.000Z',
    serverVersion: '3.0.0'
  })
  if (options.withBuild !== false) await storeBuild(store, identity, PRG, LABELS)
  const lastBuild: BuildResult = {
    ok: true,
    problems: [],
    artifacts: { prg: join(projectDir, 'build', 'main.prg'), labels: LABELS, build: identity }
  }
  const session = {
    projectDir,
    config: JSON.parse(readFileSync(join(projectDir, 'commodore-studio.json'), 'utf8')),
    artifacts: store,
    videoStandard: 'PAL',
    lastBuild: options.withBuild === false ? undefined : lastBuild,
    vice: {
      state: 'idle',
      live: false,
      lastOptions: undefined
    },
    control: {
      videoStandard: 'PAL',
      machine: 'c64'
    },
    allows: (permission: ToolPermission) => permissions.has(permission)
  } as unknown as McpSession
  const context: McpToolContext = {
    session,
    signal: new AbortController().signal,
    tools: new Map()
  }
  const contexts: GameplayBackendContext[] = []
  const cleanup: Array<{ resume: boolean }> = []
  const tool = gameplayTestTool({
    createBackend: async (backendContext): Promise<GameplayBackendHandle> => {
      contexts.push(backendContext)
      return {
        backend: makeFakeBackend(),
        cleanup: async (record) => {
          cleanup.push(record)
        }
      }
    }
  })
  const call = async (args: unknown): Promise<Record<string, unknown>> =>
    (await tool.execute(tool.parse(args), context)) as Record<string, unknown>
  return {
    root,
    projectDir,
    store,
    identity,
    context,
    contexts,
    cleanup,
    tool,
    call
  }
}

describe('gameplay_test tool metadata and schema', () => {
  test('exports the registered emulator-control tool with a terse strict schema', () => {
    const tool = gameplayTestTool()
    expect(tool.name).toBe('gameplay_test')
    expect(tool.permission).toBe('emulator-control')
    expect(tool.description.length).toBeLessThanOrEqual(200)
    expect(tool.description).toMatch(/gameplay|scenario/i)
    const parameters = tool.parameters as {
      type: string
      additionalProperties: boolean
      required: string[]
      properties: Record<string, unknown>
    }
    expect(parameters).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: ['scenario']
    })
    expect(parameters.properties).toMatchObject({
      target: { type: 'string', enum: ['isolated', 'primary'], default: 'isolated' },
      source: { type: 'string', enum: ['last_build', 'running', 'build_id'] },
      maxFrames: { type: 'integer', minimum: 1, maximum: 3600, default: 1200 },
      stopOnFailure: { type: 'boolean', default: true },
      resume: { type: 'boolean', default: false },
      includeImages: {
        type: 'string',
        enum: ['none', 'failures', 'all'],
        default: 'failures'
      },
      includeImage: { type: 'boolean' },
      reportName: { type: 'string' },
      exportPath: { type: 'string' },
      snapshot: { type: 'string' },
      buildId: { type: 'string' }
    })
    const scenarios = parameters.properties.scenario as { oneOf?: unknown[] }
    expect(scenarios.oneOf?.length).toBe(2)
    const text = JSON.stringify(parameters)
    for (const op of [
      'waitFrames',
      'waitUntil',
      'joystick',
      'keyboard',
      'capture',
      'assert',
      'assertUntil',
      'checkpoint',
      'restore',
      'measure',
      'endMeasure',
      'label'
    ]) {
      expect(text).toContain(op)
    }
    expect(text).toContain('--full or --agent')
  })
})

describe('gameplay_test tool validation', () => {
  test('rejects missing, unknown, invalid and cross-field invalid arguments before execution', async () => {
    const h = await makeHarness()
    expect(() => h.tool.parse({})).toThrow(/scenario/)
    expect(() => h.tool.parse({ scenario: { schemaVersion: 1, steps: [] }, extra: 1 })).toThrow()
    expect(() =>
      h.tool.parse({ scenario: { schemaVersion: 1, steps: [] }, target: 'bogus' })
    ).toThrow(/target|invalid/i)
    expect(() =>
      h.tool.parse({ scenario: { schemaVersion: 1, steps: [] }, maxFrames: 3601 })
    ).toThrow(/maxFrames|<=|3600/i)
    expect(() =>
      h.tool.parse({ scenario: { schemaVersion: 1, steps: [] }, target: 'isolated', resume: true })
    ).toThrow(/resume/)
    expect(() =>
      h.tool.parse({
        scenario: { schemaVersion: 1, steps: [] },
        includeImages: 'all',
        includeImage: false
      })
    ).toThrow(/includeImage/)
    expect(() =>
      h.tool.parse({ scenario: { schemaVersion: 1, steps: [] }, source: 'build_id' })
    ).toThrow(/buildId/)
    expect(() =>
      h.tool.parse({ scenario: { schemaVersion: 1, steps: [{ op: 'batch_execute' }] } })
    ).toThrow(/batch_execute|not allowed/i)
    expect(() =>
      h.tool.parse({ scenario: { schemaVersion: 1, steps: [] }, reportName: '../x' })
    ).toThrow(/reportName/)
    await expect(h.call({ scenario: 'tests/scenarios/missing.json' })).rejects.toThrow()
    expect(h.contexts).toHaveLength(0)
  })

  test('rejects missing permissions before starting a backend', async () => {
    const h = await makeHarness({ permissions: ['read'] })
    await expect(
      h.call({ scenario: { schemaVersion: 1, steps: [{ op: 'waitFrames', count: 1 }] } })
    ).rejects.toThrow(/--emulator-control or --agent/)
    expect(h.contexts).toHaveLength(0)

    const h2 = await makeHarness({ permissions: ['read', 'emulator-control'] })
    await expect(
      h2.call({ scenario: { schemaVersion: 1, steps: [{ op: 'checkpoint', name: 'c' }] } })
    ).rejects.toThrow(/--full or --agent/)
    expect(h2.contexts).toHaveLength(0)
  })
})

describe('gameplay_test tool execution and result shape', () => {
  test('runs a scenario and attaches inline images through the MCP seam', async () => {
    const h = await makeHarness()
    const result = await h.call({
      scenario: {
        schemaVersion: 1,
        name: 'test scenario',
        steps: [
          { op: 'waitFrames', count: 2 },
          { op: 'capture', name: 'title', includeImage: true },
          { op: 'assert', assertion: { kind: 'screenText', contains: 'HELLO' } }
        ]
      },
      includeImages: 'all'
    })
    expect(result).toMatchObject({
      ok: true,
      target: 'isolated',
      serverVersion: '3.0.0',
      scenario: {
        name: 'test scenario',
        stepsTotal: 3,
        stepsPassed: 3,
        stepsFailed: 0,
        stepsSkipped: 0
      },
      framesAdvanced: 2,
      imagesOmitted: false
    })
    expect(result.build).toMatchObject({ buildId: h.identity.buildId })
    expect(Array.isArray(result.__mcpImages)).toBe(true)
    expect((result.__mcpImages as unknown[]).length).toBe(1)
    expect((result.reportPath as string).startsWith(join(h.store.root, 'reports'))).toBe(true)
    expect(existsSync(result.reportPath as string)).toBe(true)
    expect(h.cleanup).toEqual([{ resume: false }])
  })

  test('returns a structured failure result with failure evidence and report paths', async () => {
    const h = await makeHarness()
    const result = await h.call({
      scenario: {
        schemaVersion: 1,
        steps: [{ op: 'assert', assertion: { kind: 'memory', address: 0x2000, expected: 1 } }]
      }
    })
    expect(result.ok).toBe(false)
    expect(result.failure).toMatchObject({
      step: 1,
      op: 'assert',
      expected: '$01',
      actual: '$00'
    })
    expect((result.evidence as { screenshots: unknown[] }).screenshots.length).toBeGreaterThan(0)
    expect(existsSync(result.reportPath as string)).toBe(true)
  })

  test('accepts a confined scenario file path and truthful source defaults', async () => {
    const h = await makeHarness()
    mkdirSync(join(h.projectDir, 'tests', 'scenarios'), { recursive: true })
    writeFileSync(
      join(h.projectDir, 'tests', 'scenarios', 'run.json'),
      JSON.stringify({
        schemaVersion: 1,
        name: 'file scenario',
        steps: [{ op: 'label', text: 'ok' }]
      })
    )
    const result = await h.call({ scenario: 'tests/scenarios/run.json' })
    expect(result).toMatchObject({
      ok: true,
      scenario: { name: 'file scenario', stepsTotal: 1, stepsPassed: 1 }
    })
  })
})

describe('gameplay_test documentation', () => {
  test('manual documents section 9.23, schema, ops, permissions, cleanup and limits', () => {
    const manualPath = existsSync(join(process.cwd(), 'docs', 'mcp-manual.md'))
      ? join(process.cwd(), 'docs', 'mcp-manual.md')
      : join(process.cwd(), 'MANUAL.md')
    const manual = readFileSync(manualPath, 'utf8')
    expect(manual).toContain('### 9.23 Gameplay tests')
    expect(manual).toContain('gameplay_test')
    expect(manual).toContain('--full or --agent')
    expect(manual).toContain('--project-write')
    expect(manual).toContain('waitFrames')
    expect(manual).toContain('endMeasure')
    expect(manual).toContain('imagesOmitted')
    expect(manual).toContain('keyboard')
    expect(manual).toMatch(/ReDoS|safe regex/i)
  })
})
