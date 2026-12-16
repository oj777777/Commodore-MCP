// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { ToolPermission } from '../../core/shared/ai'
import type { BuildIdentity, BuildResult, MachineId } from '../../core/shared/types'
import { computeBuildIdentity } from '../../core/main/build/identity'
import { ArtifactStore } from '../../core/main/vice/artifacts'
import { storeBuild } from '../../core/main/vice/buildStore'
import type {
  PerformanceMeasurement,
  PerformanceMeasureRequest,
  PerformanceMetricsSnapshot
} from '../../core/main/vice/performanceRegression'
import type { McpSession } from '../session'
import { performanceRegressionTool } from './performanceRegression'
import type { McpToolContext } from './types'

const tempRoots: string[] = []
afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const MAIN = 0x0810
const MARKER = 0x081f
const LABELS = { main: MAIN, marker: MARKER }
const PRG_A = Buffer.from([0x01, 0x08, 0xea, 0x01])
const PRG_B = Buffer.from([0x01, 0x08, 0xea, 0x02])

function tempDir(prefix = 'cs-performance-tool-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempRoots.push(dir)
  return dir
}

function metrics(overrides: Partial<PerformanceMetricsSnapshot> = {}): PerformanceMetricsSnapshot {
  return {
    schemaVersion: 1,
    totalCycles: 196_560,
    frameBudget: {
      available: true,
      framesMeasured: 10,
      avgWorkCycles: 19_656,
      minWorkCycles: 19_500,
      peakWorkCycles: 19_700,
      overrunFrames: 1,
      overrunCycles: 500,
      peakOverrunCycles: 300,
      budgetCycles: 19_656,
      budgetModel: 'geometry'
    },
    profile: {
      available: true,
      frames: 10,
      totalCycles: 196_560,
      profiledCycles: 196_560,
      routineCount: 1,
      routines: [
        {
          address: MAIN,
          symbol: 'main',
          totalCycles: 196_560,
          selfCycles: 196_560,
          totalPercent: 100,
          selfPercent: 100
        }
      ]
    },
    ...overrides
  }
}

function measurement(
  viceVersion = '3.9.0',
  overrides: Partial<PerformanceMetricsSnapshot> = {}
): PerformanceMeasurement {
  return {
    viceVersion,
    metrics: metrics(overrides),
    warnings: [],
    framesExecuted: 10
  }
}

interface FakeVice {
  live: boolean
  state: 'idle' | 'stopped' | 'running'
  runningBuild?: BuildIdentity
  lastOptions?: { model?: string }
}

interface HarnessOptions {
  allowed?: ToolPermission[]
  videoStandard?: 'PAL' | 'NTSC'
  machine?: MachineId
  configMarker?: boolean
  viceState?: 'idle' | 'stopped' | 'running'
  runningBuildPresent?: boolean
  withStoreBuild?: boolean
  createB?: boolean
  measure?: (request: PerformanceMeasureRequest) => Promise<PerformanceMeasurement>
  now?: () => Date
}

interface Harness {
  root: string
  projectDir: string
  store: ArtifactStore
  identity: BuildIdentity
  identityB?: BuildIdentity
  vice: FakeVice
  context: McpToolContext
  tool: ReturnType<typeof performanceRegressionTool>
  measure: ReturnType<typeof vi.fn>
  invoke: (args: unknown) => Promise<Record<string, unknown>>
  readBaseline: (name?: string) => Record<string, unknown>
}

async function makeHarness(options: HarnessOptions = {}): Promise<Harness> {
  const root = tempDir()
  const projectDir = join(root, 'project')
  mkdirSync(projectDir, { recursive: true })
  const machine = options.machine ?? 'c64'
  if (options.configMarker !== false) {
    writeFileSync(
      join(projectDir, 'commodore-studio.json'),
      JSON.stringify({
        schemaVersion: 1,
        name: 'performance-tool',
        machine,
        toolchain: '64tass',
        testing: { frameBudget: { marker: { kind: 'pc', symbol: 'marker' } } }
      })
    )
  } else {
    writeFileSync(
      join(projectDir, 'commodore-studio.json'),
      JSON.stringify({
        schemaVersion: 1,
        name: 'performance-tool',
        machine,
        toolchain: '64tass'
      })
    )
  }
  const allowed = new Set<ToolPermission>(options.allowed ?? ['read', 'write', 'emulator-control'])
  const store = new ArtifactStore({
    projectDir,
    root: join(root, 'artifacts'),
    projectWrite: allowed.has('write')
  })
  const identity = computeBuildIdentity({
    projectDir,
    entryFile: 'main.asm',
    machine,
    toolchain: '64tass',
    prg: PRG_A,
    labels: LABELS,
    entryAddress: MAIN,
    createdAt: '2026-01-01T00:00:00.000Z',
    serverVersion: '3.0.0'
  })
  if (options.withStoreBuild !== false) {
    await storeBuild(store, identity, PRG_A, LABELS)
  }
  let identityB: BuildIdentity | undefined
  if (options.createB !== false) {
    identityB = computeBuildIdentity({
      projectDir,
      entryFile: 'main.asm',
      machine,
      toolchain: '64tass',
      prg: PRG_B,
      labels: LABELS,
      entryAddress: MAIN,
      createdAt: '2026-01-02T00:00:00.000Z',
      serverVersion: '3.0.0'
    })
    await storeBuild(store, identityB, PRG_B, LABELS)
  }
  const viceState = options.viceState ?? 'idle'
  const vice: FakeVice = {
    state: viceState,
    live: viceState === 'running' || viceState === 'stopped',
    ...(options.runningBuildPresent === true && viceState !== 'idle'
      ? { runningBuild: identity }
      : {}),
    ...(viceState !== 'idle' ? { lastOptions: {} } : {})
  }
  const lastBuild: BuildResult = {
    ok: true,
    problems: [],
    artifacts: {
      prg: join(projectDir, 'build', 'main.prg'),
      labels: LABELS,
      build: identity
    }
  }
  const session = {
    projectDir,
    config: JSON.parse(readFileSync(join(projectDir, 'commodore-studio.json'), 'utf8')),
    artifacts: store,
    videoStandard: options.videoStandard ?? 'PAL',
    lastBuild,
    vice,
    control: {
      videoStandard: options.videoStandard ?? 'PAL',
      machine
    },
    allows: (permission: ToolPermission) => allowed.has(permission)
  } as unknown as McpSession
  const context: McpToolContext = {
    session,
    signal: new AbortController().signal,
    tools: new Map()
  }
  const measure = vi.fn(
    options.measure ??
      (async (request: PerformanceMeasureRequest): Promise<PerformanceMeasurement> => {
        if (request.build.buildId === identityB?.buildId) {
          return measurement('3.9.0', {
            totalCycles: Math.round(196_560 * 1.1),
            frameBudget: {
              ...(metrics().frameBudget as Extract<
                PerformanceMetricsSnapshot['frameBudget'],
                { available: true }
              >),
              avgWorkCycles: 19_656 * 1.1,
              peakWorkCycles: 19_700 * 1.1
            }
          })
        }
        return measurement()
      })
  )
  const tool = performanceRegressionTool({
    measure,
    ...(options.now !== undefined ? { now: options.now } : {})
  })
  const invoke = async (args: unknown): Promise<Record<string, unknown>> =>
    (await tool.execute(tool.parse(args), context)) as Record<string, unknown>
  const readBaseline = (name = 'demo'): Record<string, unknown> =>
    JSON.parse(readFileSync(join(store.root, 'benchmarks', `${name}.json`), 'utf8')) as Record<
      string,
      unknown
    >
  return {
    root,
    projectDir,
    store,
    identity,
    ...(identityB !== undefined ? { identityB } : {}),
    vice,
    context,
    tool,
    measure,
    invoke,
    readBaseline
  }
}

describe('performance_regression tool metadata and validation', () => {
  test('exports the registered tool with roadmap metadata and schema', () => {
    const tool = performanceRegressionTool()
    expect(tool.name).toBe('performance_regression')
    expect(tool.permission).toBe('emulator-control')
    expect(tool.description.length).toBeLessThanOrEqual(200)
    expect(tool.description).toMatch(/performance|baseline/i)
    expect(tool.parameters).toMatchObject({
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { enum: ['compare', 'save_baseline', 'list', 'delete'], default: 'compare' },
        candidate: { enum: ['last_build', 'running', 'build_id'], default: 'last_build' },
        frames: { type: 'integer', minimum: 1, maximum: 3600, default: 120 },
        warmupFrames: { type: 'integer', minimum: 0, maximum: 120, default: 2 },
        allowViceVersionMismatch: { type: 'boolean', default: false },
        includeReport: { type: 'boolean', default: false }
      }
    })
    expect(tool.parameters).not.toHaveProperty('required.0')
    expect(JSON.stringify(tool.parameters)).toContain('routineRegressionPercent')
    expect(JSON.stringify(tool.parameters)).toContain('frameBudgetRegressionPercent')
    expect(tool.parameters.properties).toMatchObject({
      name: { type: 'string', minLength: 1, maxLength: 48 },
      baseline: { type: 'string', minLength: 1, maxLength: 48 },
      videoStandard: { enum: ['PAL', 'NTSC'] },
      metrics: {
        type: 'array',
        items: { enum: ['frameBudget', 'profile', 'overruns', 'heatmapPeak', 'sid'] },
        uniqueItems: true
      }
    })
    const parameters = tool.parameters as {
      properties: {
        thresholds: {
          properties: {
            routineRegressionPercent: {
              propertyNames: { type: string; minLength: number; maxLength: number; pattern: string }
            }
          }
        }
      }
      $comment: string
    }
    const routineNames =
      parameters.properties.thresholds.properties.routineRegressionPercent.propertyNames
    expect(routineNames).toMatchObject({ type: 'string', minLength: 1, maxLength: 128 })
    const namePattern = new RegExp(routineNames.pattern)
    expect(namePattern.test('main')).toBe(true)
    expect(namePattern.test('a\nb')).toBe(false)
    expect(namePattern.test('a\rb')).toBe(false)
    expect(namePattern.test('a\0b')).toBe(false)
    expect(parameters.$comment).toMatch(/buildId[^.]*implies[^.]*build_id/i)
    expect(parameters.$comment).toMatch(/list[^.]*delete|delete[^.]*list/i)
  })

  test('parses defaults and rejects invalid bounds and cross-field combinations', () => {
    const tool = performanceRegressionTool()
    expect(tool.parse({ action: 'list' })).toMatchObject({
      action: 'list',
      candidate: 'last_build',
      frames: 120,
      warmupFrames: 2,
      allowViceVersionMismatch: false,
      includeReport: false
    })
    expect(tool.parse({ name: 'demo' })).toMatchObject({
      action: 'compare',
      name: 'demo',
      candidate: 'last_build'
    })
    expect(() => tool.parse({})).toThrow()
    const badCases: unknown[] = [
      { frames: 0 },
      { frames: 3601 },
      { frames: 1.5 },
      { warmupFrames: -1 },
      { warmupFrames: 121 },
      { unknownField: true },
      { action: 'bogus' },
      { action: 'compare' },
      { action: 'save_baseline' },
      { action: 'delete' },
      { action: 'compare', name: '../escape' },
      { action: 'compare', baseline: 'a', name: 'b' },
      { action: 'compare', name: 'a', scenario: 's.json', replay: 'r' },
      { action: 'compare', name: 'a', candidate: 'build_id' },
      { action: 'compare', name: 'a', candidate: 'last_build', buildId: 'x' },
      { action: 'compare', name: 'a', thresholds: { frameBudgetRegressionPercent: -1 } },
      { action: 'compare', name: 'a', thresholds: { maxOverrunFramesDelta: 0.5 } },
      { action: 'compare', name: 'a', thresholds: { extra: 1 } },
      { action: 'compare', name: 'a', metrics: [] },
      { action: 'compare', name: 'a', metrics: ['profile', 'profile'] },
      { action: 'compare', name: 'a', videoStandard: 'SECAM' },
      { action: 'compare', name: 'a', boundaryLine: 0 },
      { action: 'compare', name: 'a', exportPath: '' },
      { action: 'compare', name: 'a', thresholds: { routineRegressionPercent: { '': 1 } } },
      {
        action: 'compare',
        name: 'a',
        thresholds: { routineRegressionPercent: { ['x'.repeat(129)]: 1 } }
      },
      {
        action: 'compare',
        name: 'a',
        thresholds: { routineRegressionPercent: { 'a\nb': 1 } }
      },
      {
        action: 'compare',
        name: 'a',
        thresholds: { routineRegressionPercent: { 'a\rb': 1 } }
      },
      {
        action: 'compare',
        name: 'a',
        thresholds: { routineRegressionPercent: { 'a\0b': 1 } }
      },
      { action: 'list', exportPath: 'reports/list.json' },
      { action: 'list', includeReport: true },
      { action: 'delete', baseline: 'demo', exportPath: 'reports/delete.json' },
      { action: 'delete', baseline: 'demo', includeReport: true }
    ]
    for (const args of badCases) {
      expect(() => tool.parse(args), JSON.stringify(args)).toThrow()
    }
    expect(() => tool.parse({ action: 'list', exportPath: 'reports/list.json' })).toThrow(
      /exportPath.*compare.*save_baseline|exportPath.*save_baseline.*compare/i
    )
    expect(() => tool.parse({ action: 'delete', baseline: 'demo', includeReport: true })).toThrow(
      /includeReport.*compare.*save_baseline|includeReport.*save_baseline.*compare/i
    )
    expect(
      tool.parse({
        action: 'list',
        includeReport: false
      })
    ).toMatchObject({ action: 'list', includeReport: false })
    expect(
      tool.parse({
        action: 'save_baseline',
        baseline: 'speed',
        candidate: 'build_id',
        buildId: 'a'.repeat(64),
        frames: 3600,
        warmupFrames: 0,
        videoStandard: 'NTSC',
        model: 'c64c',
        boundaryLine: 249,
        metrics: ['profile'],
        thresholds: {
          frameBudgetRegressionPercent: 1,
          totalCyclesRegressionPercent: 2,
          routineRegressionPercent: { main: 3 },
          maxOverrunFramesDelta: 4
        },
        allowViceVersionMismatch: true,
        includeReport: true,
        exportPath: 'out/report.json'
      })
    ).toMatchObject({
      action: 'save_baseline',
      name: 'speed',
      candidate: 'build_id',
      buildId: 'a'.repeat(64)
    })
  })
})

describe('performance_regression permission preflight', () => {
  test('compare and save_baseline require emulator-control before side effects', async () => {
    const h = await makeHarness({ allowed: ['read', 'write'] })
    await expect(h.invoke({ action: 'compare', baseline: 'demo' })).rejects.toThrow(
      'Performance regression compare requires the emulator-control permission; start the server with --emulator-control or --agent.'
    )
    await expect(h.invoke({ action: 'save_baseline', name: 'demo' })).rejects.toThrow(
      'Performance regression save_baseline requires the emulator-control permission; start the server with --emulator-control or --agent.'
    )
    expect(h.measure).not.toHaveBeenCalled()
    expect(existsSync(join(h.store.root, 'benchmarks'))).toBe(false)
  })

  test('delete requires exact write flag and refuses before removing files', async () => {
    const saved = await makeHarness()
    await saved.invoke({ action: 'save_baseline', name: 'demo' })
    const manifestPath = join(saved.store.root, 'benchmarks', 'demo.json')
    const pinPath = join(saved.store.root, 'benchmarks', `demo-${saved.identity.buildId}.prg`)
    expect(existsSync(manifestPath)).toBe(true)

    const noWriteRoot = tempDir()
    const projectDir = join(noWriteRoot, 'project')
    mkdirSync(projectDir, { recursive: true })
    const noWrite = await makeHarness({
      allowed: ['read', 'emulator-control'],
      withStoreBuild: false,
      createB: false
    })
    // Point the no-write session at the same artifact directory.
    const noWriteStore = new ArtifactStore({
      projectDir: noWrite.projectDir,
      root: saved.store.root,
      projectWrite: false
    })
    ;(noWrite.context.session as unknown as { artifacts: ArtifactStore }).artifacts = noWriteStore
    await expect(noWrite.invoke({ action: 'delete', name: 'demo' })).rejects.toThrow(
      'Performance regression delete requires the write permission; start the server with --project-write.'
    )
    expect(existsSync(manifestPath)).toBe(true)
    expect(existsSync(pinPath)).toBe(true)

    const deleted = await saved.invoke({ action: 'delete', name: 'demo' })
    expect(deleted).toMatchObject({ action: 'delete', ok: true, name: 'demo' })
    expect(existsSync(manifestPath)).toBe(false)
    expect(existsSync(pinPath)).toBe(false)
  })

  test('exportPath requires write permission before sessions or writes and respects confinement', async () => {
    const h = await makeHarness({ allowed: ['read', 'emulator-control'] })
    await expect(
      h.invoke({ action: 'save_baseline', name: 'demo', exportPath: 'out/report.json' })
    ).rejects.toThrow(
      'Performance regression project export requires the write permission; start the server with --project-write.'
    )
    expect(h.measure).not.toHaveBeenCalled()
    expect(existsSync(join(h.projectDir, 'out', 'report.json'))).toBe(false)
    expect(existsSync(join(h.store.root, 'benchmarks'))).toBe(false)

    const writable = await makeHarness({ allowed: ['read', 'write', 'emulator-control'] })
    await expect(
      writable.invoke({ action: 'save_baseline', name: 'demo', exportPath: '../escape.json' })
    ).rejects.toThrow(/outside|project/i)
    expect(writable.measure).not.toHaveBeenCalled()
  })

  test('list is read-only and never starts measurement', async () => {
    const h = await makeHarness()
    const empty = await h.invoke({ action: 'list' })
    expect(empty).toMatchObject({ action: 'list', ok: true, baselines: [], warnings: [] })
    expect(h.measure).not.toHaveBeenCalled()
    expect(existsSync(join(h.store.root, 'benchmarks'))).toBe(false)
  })

  test('list/delete reject report fields and save_baseline preflights export targets before side effects', async () => {
    const h = await makeHarness()
    await expect(h.invoke({ action: 'list', exportPath: 'reports/list.json' })).rejects.toThrow(
      /exportPath.*compare.*save_baseline/i
    )
    await expect(
      h.invoke({ action: 'delete', baseline: 'demo', includeReport: true })
    ).rejects.toThrow(/includeReport.*compare.*save_baseline/i)

    mkdirSync(join(h.projectDir, 'reports'), { recursive: true })
    const realTarget = join(h.projectDir, 'reports', 'real.json')
    writeFileSync(realTarget, '{"keep":true}\n')
    const linkPath = join(h.projectDir, 'reports', 'link.json')
    symlinkSync(realTarget, linkPath)
    await expect(
      h.invoke({
        action: 'save_baseline',
        name: 'demo',
        exportPath: 'reports/link.json',
        includeReport: true
      })
    ).rejects.toThrow(/symlink/i)
    expect(h.measure).not.toHaveBeenCalled()
    expect(existsSync(join(h.store.root, 'benchmarks'))).toBe(false)
    expect(existsSync(join(h.store.root, 'reports'))).toBe(false)
    expect(readFileSync(realTarget, 'utf8')).toBe('{"keep":true}\n')

    mkdirSync(join(h.projectDir, 'reports', 'directory-target'), { recursive: true })
    await expect(
      h.invoke({
        action: 'save_baseline',
        name: 'demo',
        exportPath: 'reports/directory-target',
        includeReport: true
      })
    ).rejects.toThrow(/not a regular file/i)
    expect(h.measure).not.toHaveBeenCalled()
    expect(existsSync(join(h.store.root, 'benchmarks'))).toBe(false)
    expect(existsSync(join(h.store.root, 'reports'))).toBe(false)

    symlinkSync(join(h.projectDir, 'reports'), join(h.projectDir, 'linked-parent'), 'dir')
    await expect(
      h.invoke({
        action: 'save_baseline',
        name: 'demo',
        exportPath: 'linked-parent/report.json',
        includeReport: true
      })
    ).rejects.toThrow(/symlink/i)
    expect(h.measure).not.toHaveBeenCalled()
    expect(existsSync(join(h.store.root, 'benchmarks'))).toBe(false)

    writeFileSync(join(h.projectDir, 'not-a-directory'), 'file\\n')
    await expect(
      h.invoke({
        action: 'save_baseline',
        name: 'demo',
        exportPath: 'not-a-directory/report.json',
        includeReport: true
      })
    ).rejects.toThrow(/not a directory/i)
    expect(h.measure).not.toHaveBeenCalled()
    expect(existsSync(join(h.store.root, 'benchmarks'))).toBe(false)
    expect(existsSync(join(h.store.root, 'reports'))).toBe(false)
  })
})

describe('performance_regression actions', () => {
  test('save_baseline, list, compare and delete work end-to-end with injected measurement', async () => {
    const h = await makeHarness({
      now: () => new Date('2026-02-03T04:05:06.000Z')
    })
    const saved = await h.invoke({
      action: 'save_baseline',
      name: 'demo',
      metrics: ['frameBudget', 'overruns']
    })
    expect(saved).toMatchObject({
      action: 'save_baseline',
      ok: true,
      build: { buildId: h.identity.buildId },
      serverVersion: '3.0.0',
      baseline: {
        identity: { buildId: h.identity.buildId },
        viceVersion: '3.9.0',
        videoStandard: 'PAL',
        metrics: { totalCycles: 196_560 }
      },
      thresholds: {
        frameBudgetRegressionPercent: 5,
        totalCyclesRegressionPercent: 5,
        maxOverrunFramesDelta: 0
      }
    })
    const manifest = h.readBaseline()
    expect(manifest).toMatchObject({
      schemaVersion: 1,
      name: 'demo',
      machine: 'c64',
      videoStandard: 'PAL',
      viceVersion: '3.9.0',
      createdAt: '2026-02-03T04:05:06.000Z',
      pinnedPrg: {
        file: `demo-${h.identity.buildId}.prg`,
        sha256: h.identity.prgSha256
      },
      build: { buildId: h.identity.buildId }
    })
    expect(h.measure).toHaveBeenCalledTimes(1)
    expect(h.measure.mock.calls[0]?.[0]).toMatchObject({
      prgPath: expect.stringContaining(join('builds', h.identity.buildId, 'main.prg')),
      marker: { kind: 'pc', symbol: 'marker' },
      frames: 120,
      warmupFrames: 2,
      boundaryLine: 250,
      metrics: ['frameBudget', 'overruns']
    })

    const listed = await h.invoke({ action: 'list' })
    expect(listed).toMatchObject({ action: 'list', ok: true, serverVersion: '3.0.0' })
    expect(listed.baselines).toHaveLength(1)
    expect((listed.baselines as Array<Record<string, unknown>>)[0]).toMatchObject({
      name: 'demo',
      buildId: h.identity.buildId,
      viceVersion: '3.9.0',
      artifactRef: {
        manifestRef: 'benchmarks/demo.json',
        prgRef: `benchmarks/demo-${h.identity.buildId}.prg`
      }
    })

    // Mutating the mutable convenience PRG must not affect the pinned baseline or candidate store.
    mkdirSync(join(h.projectDir, 'build'), { recursive: true })
    writeFileSync(join(h.projectDir, 'build', 'main.prg'), Buffer.from('mutated'))
    // Candidate B is the configured last build for the compare.
    const compareHarness = h
    const lastBuildB: BuildResult = {
      ok: true,
      problems: [],
      artifacts: {
        prg: join(h.projectDir, 'build', 'main.prg'),
        labels: LABELS,
        build: h.identityB as BuildIdentity
      }
    }
    ;(compareHarness.context.session as unknown as { lastBuild: BuildResult }).lastBuild =
      lastBuildB
    h.measure.mockClear()
    const compared = await h.invoke({
      action: 'compare',
      baseline: 'demo',
      metrics: ['frameBudget', 'overruns']
    })
    expect(compared).toMatchObject({
      action: 'compare',
      ok: false,
      build: { buildId: h.identityB?.buildId },
      baseline: {
        identity: { buildId: h.identity.buildId },
        artifactRef: {
          manifestRef: 'benchmarks/demo.json',
          prgRef: `benchmarks/demo-${h.identity.buildId}.prg`
        },
        viceVersion: '3.9.0'
      },
      candidate: {
        identity: { buildId: h.identityB?.buildId },
        viceVersion: '3.9.0'
      }
    })
    const baselineRequest = h.measure.mock.calls.find((call) =>
      /[\\/]benchmarks[\\/]demo-/.test(String(call[0].prgPath))
    )?.[0]
    expect(baselineRequest).toMatchObject({
      build: { buildId: h.identity.buildId }
    })
    expect(baselineRequest).not.toHaveProperty('buildStore')
    expect(String(baselineRequest?.prgPath)).toContain(
      join(h.store.root, 'benchmarks', `demo-${h.identity.buildId}.prg`)
    )
    expect(String(baselineRequest?.prgPath)).not.toContain('builds')
    const candidateRequest = h.measure.mock.calls.find(
      (call) => call[0].build.buildId === h.identityB?.buildId
    )?.[0]
    expect(candidateRequest).toMatchObject({
      build: { buildId: h.identityB?.buildId },
      buildStore: h.store
    })
    expect(
      (compared.regressions as Array<Record<string, unknown>>).map((entry) => entry.metric)
    ).toEqual(expect.arrayContaining(['totalCycles', 'frameBudget.avgWorkCycles']))
    expect((compared.regressions as Array<Record<string, unknown>>)[0]).toHaveProperty('severity')
    expect(readFileSync(join(h.projectDir, 'build', 'main.prg')).toString()).toBe('mutated')

    const deleted = await h.invoke({ action: 'delete', name: 'demo' })
    expect(deleted).toMatchObject({ action: 'delete', ok: true, name: 'demo' })
  })

  test('candidate resolution supports last_build, running and build_id', async () => {
    const h = await makeHarness({
      viceState: 'running',
      runningBuildPresent: true
    })
    await h.invoke({
      action: 'save_baseline',
      name: 'demo',
      metrics: ['frameBudget', 'overruns']
    })
    h.measure.mockClear()
    const viaLast = await h.invoke({
      action: 'compare',
      baseline: 'demo',
      candidate: 'last_build',
      metrics: ['frameBudget', 'overruns']
    })
    expect(viaLast.build).toMatchObject({ buildId: h.identity.buildId })
    expect(h.measure.mock.calls.some((call) => call[0].build.buildId === h.identity.buildId)).toBe(
      true
    )

    h.measure.mockClear()
    const viaRunning = await h.invoke({
      action: 'compare',
      baseline: 'demo',
      candidate: 'running',
      metrics: ['frameBudget', 'overruns']
    })
    expect(viaRunning.build).toMatchObject({ buildId: h.identity.buildId })
    expect((viaRunning.warnings as string[]).join(' ')).not.toMatch(/VICE version mismatch/i)

    h.measure.mockClear()
    const viaId = await h.invoke({
      action: 'compare',
      baseline: 'demo',
      candidate: 'build_id',
      buildId: h.identityB?.buildId,
      metrics: ['frameBudget', 'overruns']
    })
    expect(viaId.build).toMatchObject({ buildId: h.identityB?.buildId })
    expect(viaId.ok).toBe(false)
  })

  test('missing/tampered baseline refuses before measurement and never runs candidate as baseline', async () => {
    const h = await makeHarness()
    await expect(
      h.invoke({
        action: 'compare',
        baseline: 'missing',
        metrics: ['frameBudget', 'overruns']
      })
    ).rejects.toThrow(/not found/i)
    expect(h.measure).not.toHaveBeenCalled()

    await h.invoke({
      action: 'save_baseline',
      name: 'demo',
      metrics: ['frameBudget', 'overruns']
    })
    h.measure.mockClear()
    const pin = join(h.store.root, 'benchmarks', `demo-${h.identity.buildId}.prg`)
    writeFileSync(pin, Buffer.from([0x01, 0x08, 0xff, 0xff]))
    await expect(
      h.invoke({
        action: 'compare',
        baseline: 'demo',
        metrics: ['frameBudget', 'overruns']
      })
    ).rejects.toThrow(/hash mismatch|SHA-256/i)
    expect(h.measure).not.toHaveBeenCalled()
  })

  test('VICE version mismatch refuses unless allowViceVersionMismatch is true', async () => {
    const versions = ['3.9.0', '3.8.0']
    let call = 0
    const h = await makeHarness({
      measure: async () => measurement(versions[Math.min(call++, versions.length - 1)])
    })
    await h.invoke({
      action: 'save_baseline',
      name: 'demo',
      metrics: ['frameBudget', 'overruns']
    })
    call = 0
    await expect(
      h.invoke({
        action: 'compare',
        baseline: 'demo',
        metrics: ['frameBudget', 'overruns']
      })
    ).rejects.toThrow(/allowViceVersionMismatch/i)

    call = 0
    const allowed = await h.invoke({
      action: 'compare',
      baseline: 'demo',
      metrics: ['frameBudget', 'overruns'],
      allowViceVersionMismatch: true
    })
    expect(allowed.ok).toBe(true)
    expect((allowed.warnings as string[]).join(' ')).toMatch(/VICE version mismatch/i)
  })

  test('includeReport writes cache report and exportPath writes a confined atomic project export', async () => {
    const h = await makeHarness()
    await h.invoke({
      action: 'save_baseline',
      name: 'demo',
      metrics: ['frameBudget', 'overruns']
    })
    h.measure.mockClear()
    const result = await h.invoke({
      action: 'compare',
      baseline: 'demo',
      metrics: ['frameBudget', 'overruns'],
      includeReport: true,
      exportPath: 'reports/performance.json'
    })
    const reportPath = result.reportPath as string
    expect(reportPath).toBe(join(h.projectDir, 'reports', 'performance.json'))
    expect(existsSync(reportPath)).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(reportPath).mode & 0o777).toBe(0o600)
    }
    const report = JSON.parse(readFileSync(reportPath, 'utf8')) as Record<string, unknown>
    expect(report).toMatchObject({
      schemaVersion: 1,
      tool: 'performance_regression',
      action: 'compare',
      ok: true,
      thresholds: expect.any(Object)
    })
    expect(report.regressions).toEqual([])
    const cacheReport = result.reportArtifact as { path: string; id: string }
    expect(cacheReport.id.startsWith('reports/')).toBe(true)
    expect(existsSync(cacheReport.path)).toBe(true)
    expect(result.reportArtifactPath).toBe(cacheReport.path)
  })

  test('compare preflights export targets before measurement or cache report writes', async () => {
    const h = await makeHarness()
    await h.invoke({
      action: 'save_baseline',
      name: 'demo',
      metrics: ['frameBudget', 'overruns']
    })
    h.measure.mockClear()
    mkdirSync(join(h.projectDir, 'reports'), { recursive: true })
    const realTarget = join(h.projectDir, 'reports', 'real.json')
    writeFileSync(realTarget, '{"keep":true}\n')
    symlinkSync(realTarget, join(h.projectDir, 'reports', 'link.json'))
    await expect(
      h.invoke({
        action: 'compare',
        baseline: 'demo',
        metrics: ['frameBudget', 'overruns'],
        exportPath: 'reports/link.json',
        includeReport: true
      })
    ).rejects.toThrow(/symlink/i)
    expect(h.measure).not.toHaveBeenCalled()
    expect(existsSync(join(h.store.root, 'reports'))).toBe(false)
    expect(readFileSync(realTarget, 'utf8')).toBe('{"keep":true}\n')

    mkdirSync(join(h.projectDir, 'reports', 'existing-dir'), { recursive: true })
    await expect(
      h.invoke({
        action: 'compare',
        baseline: 'demo',
        metrics: ['frameBudget', 'overruns'],
        exportPath: 'reports/existing-dir',
        includeReport: true
      })
    ).rejects.toThrow(/not a regular file/i)
    expect(h.measure).not.toHaveBeenCalled()
    expect(existsSync(join(h.store.root, 'reports'))).toBe(false)
  })

  test('baseline thresholds are reused when compare omits thresholds and zero-baseline is a warning', async () => {
    const h = await makeHarness({
      measure: async () => measurement('3.9.0', { totalCycles: 0 })
    })
    await h.invoke({
      action: 'save_baseline',
      name: 'demo',
      metrics: ['frameBudget', 'overruns'],
      thresholds: { frameBudgetRegressionPercent: 20, totalCyclesRegressionPercent: 20 }
    })
    h.measure.mockClear()
    h.measure.mockImplementation(async (request: PerformanceMeasureRequest) =>
      measurement('3.9.0', {
        totalCycles: /[\\/]benchmarks[\\/]/.test(String(request.prgPath)) ? 0 : 100
      })
    )
    const result = await h.invoke({
      action: 'compare',
      baseline: 'demo',
      metrics: ['frameBudget', 'overruns']
    })
    expect(result.ok).toBe(true)
    expect(result.thresholds).toMatchObject({
      frameBudgetRegressionPercent: 20,
      totalCyclesRegressionPercent: 20
    })
    const regressions = result.regressions as Array<Record<string, unknown>>
    expect(regressions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          metric: 'totalCycles',
          baseline: 0,
          candidate: 100,
          delta: 100,
          percent: null,
          severity: 'warn'
        })
      ])
    )
  })
})
