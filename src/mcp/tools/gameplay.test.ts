// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs'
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
import { classifyReportManifest } from '../../core/main/vice/reportManifest'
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
    frameBudget?: unknown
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
      toolchain: '64tass',
      ...(options.frameBudget !== undefined
        ? { testing: { frameBudget: options.frameBudget } }
        : {})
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
    serverVersion: '4.0.0'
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
      buildId: { type: 'string' },
      retry: { type: 'object' },
      timeoutMs: { type: 'integer', minimum: 1000, maximum: 900000, default: 300000 },
      vars: { type: 'object' }
    })
    const scenarios = parameters.properties.scenario as { oneOf?: unknown[] }
    expect(scenarios.oneOf?.length).toBe(2)
    const text = JSON.stringify(parameters)
    for (const field of [
      'retry',
      'maxAttempts',
      'falseStopRetries',
      'timeoutMs',
      'vars',
      'memoryHash',
      'variables',
      'macros',
      'ready',
      'repeat',
      'for',
      'until',
      'conditions'
    ]) {
      expect(text, field).toContain(field)
    }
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

  test('validates v2 scenario/request fields and compiles inline plans before any backend', async () => {
    const h = await makeHarness()
    const parsed = h.tool.parse({
      scenario: {
        schemaVersion: 2,
        vars: { greeting: 'hi', count: 1 },
        macros: { m: { params: ['x'], steps: [{ op: 'label', text: '${x}' }] } },
        ready: { frames: 1 },
        steps: [
          { op: 'macro', name: 'm', args: { x: '${greeting}' } },
          { op: 'repeat', count: 2, body: [{ op: 'label', text: 'repeat ${count}' }] }
        ]
      },
      vars: { count: 2 },
      retry: { maxAttempts: 2 },
      timeoutMs: 5000
    }) as unknown as Record<string, unknown>
    expect(parsed).toMatchObject({
      timeoutMs: 5000,
      retry: { maxAttempts: 2, falseStopRetries: 2 },
      vars: { count: 2 }
    })
    expect(parsed.compiledScenario).toMatchObject({
      schemaVersion: 2,
      vars: { greeting: 'hi', count: 2 },
      compiledSteps: 3
    })
    expect(() =>
      h.tool.parse({
        scenario: { schemaVersion: 2, vars: { known: 1 }, steps: [] },
        vars: { unknown: 1 }
      })
    ).toThrow(/unknown.*declared|declared.*known/i)
    expect(() =>
      h.tool.parse({ scenario: { schemaVersion: 1, steps: [] }, timeoutMs: 999 })
    ).toThrow(/timeoutMs/)
    expect(() =>
      h.tool.parse({ scenario: { schemaVersion: 1, steps: [] }, timeoutMs: 900001 })
    ).toThrow(/timeoutMs/)
    expect(() =>
      h.tool.parse({ scenario: { schemaVersion: 1, steps: [] }, retry: { maxAttempts: 6 } })
    ).toThrow(/maxAttempts/)
    expect(() =>
      h.tool.parse({ scenario: { schemaVersion: 1, steps: [] }, retry: { extra: 1 } })
    ).toThrow()
    expect(() =>
      h.tool.parse({
        scenario: { schemaVersion: 1, steps: [] },
        vars: JSON.parse('{"__proto__":1}')
      })
    ).toThrow(/__proto__|reserved/)
    expect(() =>
      h.tool.parse({
        scenario: { schemaVersion: 1, steps: [] },
        vars: { bad: Number.NaN }
      })
    ).toThrow(/finite/)
    expect(() =>
      h.tool.parse({
        scenario: { schemaVersion: 1, steps: [] },
        vars: { bad: 'x'.repeat(1025) }
      })
    ).toThrow(/1024/)
    expect(() =>
      h.tool.parse({
        scenario: {
          schemaVersion: 2,
          steps: [
            {
              op: 'waitUntil',
              condition: { type: 'frame', frame: 1 },
              retry: { maxAttempts: 1 }
            }
          ]
        }
      })
    ).toThrow(/retry|unknown/i)
    expect(() =>
      h.tool.parse({
        scenario: {
          schemaVersion: 2,
          steps: [
            { op: 'measure', kind: 'budget', name: 'm', options: { frames: 10 } },
            { op: 'endMeasure', name: 'm' }
          ]
        }
      })
    ).toThrow(/frames.*inline|not supported/i)
    expect(h.contexts).toHaveLength(0)
  })

  test('accepts templated loop, until and macro container fields in v2 scenarios', async () => {
    const h = await makeHarness()
    const parsed = h.tool.parse({
      scenario: {
        schemaVersion: 2,
        vars: { n: 2, step: 2, flag: true, timeout: 10, iters: 5, minFrames: 1 },
        macros: {
          m: {
            params: ['n', 'timeout'],
            steps: [
              { op: 'repeat', count: '${n}', body: [{ op: 'label', text: 'mr' }] },
              {
                op: 'until',
                condition: { type: 'frame', frame: 1 },
                timeoutFrames: '${timeout}',
                body: [{ op: 'label', text: 'mu' }]
              }
            ]
          }
        },
        steps: [
          { op: 'repeat', count: '${n}', body: [{ op: 'label', text: 'r' }] },
          {
            op: 'for',
            var: 'i',
            from: 1,
            to: 5,
            step: '${step}',
            body: [{ op: 'label', text: 'f ${i}' }]
          },
          {
            op: 'until',
            condition: { type: 'frame', frame: 1 },
            atLeastOnce: '${flag}',
            timeoutFrames: '${timeout}',
            maxIterations: '${iters}',
            minFrames: '${minFrames}',
            body: [{ op: 'label', text: 'u' }]
          },
          { op: 'macro', name: 'm', args: { n: 1, timeout: 7 } }
        ]
      }
    }) as unknown as { compiledScenario: { steps: unknown[] } }
    expect(parsed.compiledScenario.steps.length).toBeGreaterThan(0)
    expect(() =>
      h.tool.parse({
        scenario: {
          schemaVersion: 2,
          vars: { n: 'two' },
          steps: [{ op: 'repeat', count: '${n}', body: [{ op: 'label', text: 'r' }] }]
        }
      })
    ).toThrow(/\/steps\/0\/count|count/)
  })

  test('accepts inline v1 input after frame 1200 with maxFrames larger than the default', async () => {
    const h = await makeHarness()
    const parsed = h.tool.parse({
      maxFrames: 1500,
      scenario: {
        schemaVersion: 1,
        steps: [
          { op: 'waitFrames', count: 1300 },
          { op: 'joystick', action: 'press', frames: 1, fire: true }
        ]
      }
    }) as unknown as {
      maxFrames: number
      scenario: { schemaVersion: number; steps: unknown[] }
      compiledScenario: { flags: { maxFrames: number }; steps: unknown[] }
    }
    expect(parsed.maxFrames).toBe(1500)
    expect(parsed.compiledScenario.flags.maxFrames).toBe(1500)
    expect(parsed.compiledScenario.steps).toHaveLength(2)
    expect(parsed.scenario).toMatchObject({
      schemaVersion: 1,
      steps: [
        { op: 'waitFrames', count: 1300 },
        { op: 'joystick', action: 'press', frames: 1, fire: true }
      ]
    })
    const boundary = h.tool.parse({
      maxFrames: 1500,
      scenario: {
        schemaVersion: 1,
        steps: [
          { op: 'waitFrames', count: 1499 },
          { op: 'joystick', action: 'press', frames: 1, fire: true }
        ]
      }
    }) as unknown as { compiledScenario: { steps: unknown[] } }
    expect(boundary.compiledScenario.steps).toHaveLength(2)
    expect(() =>
      h.tool.parse({
        maxFrames: 1500,
        scenario: {
          schemaVersion: 1,
          steps: [
            { op: 'waitFrames', count: 1500 },
            { op: 'joystick', action: 'press', frames: 1, fire: true }
          ]
        }
      })
    ).toThrow(/frame count|exceeds|frames/i)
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
      serverVersion: '4.0.0',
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

  test('executes v2 scenarios through the MCP seam and writes a classified flat gameplay report', async () => {
    const h = await makeHarness()
    const result = await h.call({
      reportName: 'tool-v2-flat',
      timeoutMs: 5000,
      vars: { count: 2 },
      includeImages: 'all',
      scenario: {
        schemaVersion: 2,
        name: 'tool v2 scenario',
        vars: { count: 1 },
        ready: { frames: 1 },
        steps: [
          { op: 'repeat', count: '${count}', body: [{ op: 'label', text: 'tick' }] },
          { op: 'waitFrames', count: 1 },
          { op: 'capture', name: 'title', includeImage: true }
        ]
      }
    })
    expect(result).toMatchObject({
      ok: true,
      status: 'completed',
      partial: false,
      target: 'isolated',
      framesAdvanced: 2,
      metadata: { warmupFrames: 1, barrierFrameAdvanced: true },
      scenario: {
        schemaVersion: 2,
        compiledSteps: 4,
        stepsTotal: 4,
        stepsPassed: 4,
        stepsFailed: 0,
        stepsSkipped: 0
      }
    })
    expect(
      (result.warnings as string[]).some((warning) =>
        /startup barrier.*warmup frame/i.test(warning)
      )
    ).toBe(true)
    expect(result.reportPath).toBe(join(h.store.root, 'reports', 'tool-v2-flat', 'report.json'))
    expect((result.__mcpImages as unknown[]).length).toBe(1)
    const report = JSON.parse(readFileSync(result.reportPath as string, 'utf8')) as Record<
      string,
      unknown
    >
    expect(report).toMatchObject({
      schemaVersion: 1,
      kind: 'gameplay_test',
      tool: 'gameplay_test',
      runId: 'tool-v2-flat',
      status: 'completed',
      ok: true
    })
    expect(typeof report.deterministicHash).toBe('string')
    const classified = classifyReportManifest(report, 'reports/tool-v2-flat/report.json')
    expect(classified.kind).toBe('gameplay_test')
    expect(classified.warnings).toEqual([])
    expect(readdirSync(join(h.store.root, 'reports', 'tool-v2-flat')).sort()).toEqual([
      'assets',
      'report.json'
    ])
  })

  test('returns structured failed status for fatal maxFrames in v2 execution', async () => {
    const h = await makeHarness()
    const result = await h.call({
      maxFrames: 1,
      scenario: {
        schemaVersion: 2,
        steps: [
          { op: 'waitFrames', count: 2 },
          { op: 'label', text: 'never' }
        ]
      }
    })
    expect(result).toMatchObject({
      ok: false,
      status: 'failed',
      partial: false,
      failure: { kind: 'maxFrames', op: 'waitFrames' },
      scenario: { stepsPassed: 0, stepsFailed: 1, stepsSkipped: 1 }
    })
    const report = JSON.parse(readFileSync(result.reportPath as string, 'utf8')) as Record<
      string,
      unknown
    >
    expect(report).toMatchObject({ kind: 'gameplay_test', status: 'failed', ok: false })
  })
})

describe('gameplay_test active budget config compilation', () => {
  test('inline measure compiles once with project frameBudget config defaults and overrides', async () => {
    const h = await makeHarness({
      frameBudget: {
        mode: 'active',
        active: {
          subsystems: [
            {
              name: 'project-main',
              start: { kind: 'pc', address: 0x0810 },
              end: { kind: 'pc', address: 0x0812 }
            }
          ],
          budgets: [{ name: 'project-budget', cycles: 19_656 }],
          includeVicDmaEstimate: false
        }
      }
    })
    const result = await h.call({
      scenario: {
        schemaVersion: 2,
        name: 'config-aware inline active measure',
        steps: [
          {
            op: 'measure',
            kind: 'budget',
            name: 'inline-active',
            options: {
              subsystems: [
                {
                  name: 'inline-main',
                  start: { kind: 'pc', address: 0x0810 },
                  end: { kind: 'pc', address: 0x0812 }
                }
              ],
              budgets: [{ name: 'inline-budget', cycles: 20_000 }],
              includeVicDmaEstimate: true,
              perFrame: true
            }
          },
          { op: 'waitFrames', count: 2 },
          { op: 'endMeasure', name: 'inline-active' }
        ]
      }
    })
    expect(result.ok).toBe(true)
    expect(result.framesAdvanced).toBe(2)
    const metric = (result.metrics as Array<Record<string, unknown>>)[0]!
    expect(metric).toMatchObject({
      name: 'inline-active',
      kind: 'budget',
      available: true,
      mode: 'active',
      framesRequested: 2,
      ok: true,
      vicDmaEstimate: { available: false }
    })
    const subsystems = metric.subsystems as Array<Record<string, unknown>>
    expect(subsystems).toHaveLength(1)
    expect(subsystems[0]).toMatchObject({ name: 'inline-main', start: { source: 'request' } })
    expect((metric.budgets as Array<{ name: string }>).map((budget) => budget.name)).toEqual([
      'inline-budget'
    ])
    expect(
      (result.warnings as string[]).some((warning) =>
        /optional VIC DMA estimate is unavailable/i.test(warning)
      )
    ).toBe(true)
    expect(h.contexts).toHaveLength(1)

    const defaults = await h.call({
      scenario: {
        schemaVersion: 2,
        steps: [
          { op: 'measure', kind: 'budget', name: 'config-defaults' },
          { op: 'waitFrames', count: 1 },
          { op: 'endMeasure', name: 'config-defaults' }
        ]
      }
    })
    expect(defaults.ok).toBe(true)
    const defaultMetric = (defaults.metrics as Array<Record<string, unknown>>)[0]!
    expect(defaultMetric).toMatchObject({
      name: 'config-defaults',
      mode: 'active',
      subsystems: [
        expect.objectContaining({
          name: 'project-main',
          start: expect.objectContaining({ source: 'project-config' })
        })
      ]
    })
    expect((defaultMetric.budgets as Array<{ name: string }>).map((budget) => budget.name)).toEqual(
      ['project-budget']
    )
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
    expect(manual).toContain('schemaVersion: 2')
    expect(manual).toContain('startup barrier')
    expect(manual).toContain('deterministicHash')
    expect(manual).toMatch(/untilTimeout|untilMaxIterations/)
    expect(manual).toMatch(/status.*cancelled|cancelled.*status/i)
  })
})
