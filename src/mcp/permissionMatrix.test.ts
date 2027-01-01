// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { ToolPermission } from '../core/shared/ai'
import { computeBuildIdentity } from '../core/main/build/identity'
import { ArtifactStore } from '../core/main/vice/artifacts'
import { storeBuild } from '../core/main/vice/buildStore'
import type { McpSession } from './session'
import { parseArgs } from './cli'
import { preflightCaptureExports } from './tools/capture'
import type { McpToolContext } from './tools/types'
import { buildToolRegistry } from './tools/registry'
import { artifactTool } from './tools/artifact'
import { captureRegionTool } from './tools/capture'
import { emulatorTools } from './tools/emulator'
import { gameplayTestTool } from './tools/gameplay'
import { inputReplayTool } from './tools/replay'
import { performanceRegressionTool } from './tools/performanceRegression'
import { rasterHeatmapTool } from './tools/rasterHeatmap'
import { runFramesTool } from './tools/runFrames'
import { sidAnalyzerTool } from './tools/sidAnalyzer'
import { sidCompareTool } from './tools/sidCompare'
import { snapshotForkTool } from './tools/snapshotFork'
import { spriteMuxTool } from './tools/spriteMux'
import { testReportTool } from './tools/testReport'
import { cpuProfileTool } from './tools/timing'
import { visualRegressionTool } from './tools/visualRegression'

const tempRoots: string[] = []
afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const ALL_PERMISSIONS: readonly ToolPermission[] = [
  'read',
  'write',
  'emulator-control',
  'emulator-write'
]

interface Profile {
  name: string
  flags: readonly string[]
  expected: readonly ToolPermission[]
}

const PROFILES: readonly Profile[] = [
  { name: 'default read-only', flags: [], expected: ['read'] },
  { name: '--read-only', flags: ['--read-only'], expected: ['read'] },
  { name: '--project-write', flags: ['--project-write'], expected: ['read', 'write'] },
  {
    name: '--emulator-control',
    flags: ['--emulator-control'],
    expected: ['read', 'emulator-control']
  },
  {
    name: '--agent',
    flags: ['--agent'],
    expected: ['read', 'emulator-control', 'emulator-write']
  },
  { name: '--full', flags: ['--full'], expected: ALL_PERMISSIONS },
  {
    name: '--project-write --read-only',
    flags: ['--project-write', '--read-only'],
    expected: ['read']
  },
  {
    name: '--emulator-control --read-only',
    flags: ['--emulator-control', '--read-only'],
    expected: ['read']
  },
  {
    name: '--agent --read-only',
    flags: ['--agent', '--read-only'],
    expected: ['read']
  },
  {
    name: '--full --read-only',
    flags: ['--full', '--read-only'],
    expected: ['read']
  },
  {
    name: '--project-write --agent --read-only',
    flags: ['--project-write', '--agent', '--read-only'],
    expected: ['read']
  },
  {
    name: '--project-write --agent',
    flags: ['--project-write', '--agent'],
    expected: ALL_PERMISSIONS
  },
  {
    name: '--project-write --emulator-control',
    flags: ['--project-write', '--emulator-control'],
    expected: ['read', 'write', 'emulator-control']
  },
  {
    name: '--agent --project-write',
    flags: ['--agent', '--project-write'],
    expected: ALL_PERMISSIONS
  }
]

const PERMISSION_SUFFIX: Partial<Record<ToolPermission, string>> = {
  write: ' requires the write permission; start the server with --project-write.',
  'emulator-control':
    ' requires the emulator-control permission; start the server with --emulator-control or --agent.',
  'emulator-write':
    ' requires the emulator-write permission; start the server with --full or --agent.'
}

interface CaseEnv {
  root: string
  projectDir: string
  store: ArtifactStore
  vice: Record<string, unknown>
  control: Record<string, unknown>
  session: McpSession
  ctx: McpToolContext
  calls: string[]
  seedReplayBuild: () => Promise<void>
}

function permissionSet(profile: Profile): Set<ToolPermission> {
  return new Set(parseArgs(['--project', '/tmp/permission-project', ...profile.flags]).permissions)
}

function snapshotTree(root: string): string[] {
  const entries: string[] = []
  const walk = (directory: string): void => {
    const children = readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    )
    for (const child of children) {
      const absolute = join(directory, child.name)
      const relative = absolute.slice(root.length + 1)
      if (child.isDirectory()) {
        entries.push(`${relative}/`)
        walk(absolute)
      } else if (child.isFile()) {
        entries.push(
          `${relative}:${createHash('sha256').update(readFileSync(absolute)).digest('hex')}`
        )
      }
    }
  }
  walk(root)
  return entries
}

function createEnv(permissions: ReadonlySet<ToolPermission>): CaseEnv {
  const root = mkdtempSync(join(tmpdir(), 'commodore-permission-matrix-'))
  tempRoots.push(root)
  const projectDir = join(root, 'project')
  mkdirSync(projectDir, { recursive: true })
  const store = new ArtifactStore({
    projectDir,
    root: join(root, 'artifacts'),
    projectWrite: permissions.has('write')
  })
  const calls: string[] = []
  const forbidden = (label: string) => (): never => {
    calls.push(label)
    throw new Error(`Unexpected side effect: ${label}`)
  }
  const recordOnly = (label: string) => (): void => {
    calls.push(label)
  }
  const timing = {
    cycles: 0,
    frame: 0,
    rasterLine: 250,
    rasterCycle: 0,
    videoStandard: 'PAL',
    cyclesPerLine: 63,
    linesPerFrame: 312,
    frameBoundaryLine: 250,
    atFrameBoundary: true
  }
  const vice: Record<string, unknown> = {
    state: 'running',
    live: true,
    textAvailable: true,
    lastOptions: { machine: 'c64' },
    start: forbidden('vice.start'),
    stop: forbidden('vice.stop'),
    pause: forbidden('vice.pause'),
    run: forbidden('vice.run'),
    dumpSnapshot: forbidden('vice.dumpSnapshot'),
    undumpSnapshot: forbidden('vice.undumpSnapshot'),
    refreshScreenshot: forbidden('vice.refreshScreenshot'),
    captureScreenshot: forbidden('vice.captureScreenshot'),
    setCheckpoint: forbidden('vice.setCheckpoint'),
    createInternalCheckpoint: forbidden('vice.createInternalCheckpoint'),
    deleteInternalCheckpoint: forbidden('vice.deleteInternalCheckpoint'),
    clearKnownCheckpoints: forbidden('vice.clearKnownCheckpoints'),
    removeBreakpoint: forbidden('vice.removeBreakpoint'),
    setCondition: forbidden('vice.setCondition'),
    readMemory: forbidden('vice.readMemory'),
    writeMemory: forbidden('vice.writeMemory'),
    registers: forbidden('vice.registers'),
    keyboardFeed: forbidden('vice.keyboardFeed'),
    setJoyport: forbidden('vice.setJoyport')
  }
  const control: Record<string, unknown> = {
    machine: 'c64',
    videoStandard: 'PAL',
    frame: 0,
    boundaryLine: 250,
    timing: vi.fn(async () => {
      calls.push('control.timing')
      return { ...timing }
    }),
    setInputObserver: recordOnly('control.setInputObserver'),
    frameAdvance: forbidden('control.frameAdvance'),
    joystick: forbidden('control.joystick'),
    captureRegion: forbidden('control.captureRegion'),
    pausePrimary: forbidden('control.pausePrimary'),
    resumePrimary: forbidden('control.resumePrimary'),
    restorePreparedSnapshot: forbidden('control.restorePreparedSnapshot'),
    resetEpoch: forbidden('control.resetEpoch')
  }
  const session = {
    projectDir,
    artifacts: store,
    config: { schemaVersion: 1, name: 'permission-demo', machine: 'c64', toolchain: '64tass' },
    videoStandard: 'PAL',
    permissions,
    vice,
    control,
    lastBuild: undefined,
    activeTestReport: null,
    symbols: undefined,
    allows: (permission: ToolPermission) => permissions.has(permission),
    withResume: async <T>(fn: () => Promise<T>): Promise<T> => fn()
  } as unknown as McpSession
  const ctx: McpToolContext = {
    session,
    signal: new AbortController().signal,
    tools: new Map()
  }
  const seedReplayBuild = async (): Promise<void> => {
    const prg = Buffer.from([0x01, 0x08, 0xea, 0x60])
    const labels = { main: 0x0810 }
    const identity = computeBuildIdentity({
      projectDir,
      entryFile: 'main.asm',
      machine: 'c64',
      toolchain: '64tass',
      prg,
      labels,
      entryAddress: 0x0810,
      createdAt: '2026-01-01T00:00:00.000Z',
      serverVersion: '4.0.2'
    })
    await storeBuild(store, identity, prg, labels)
    vice.runningBuild = identity
  }
  return { root, projectDir, store, vice, control, session, ctx, calls, seedReplayBuild }
}

interface InvokableTool {
  name: string
  permission: ToolPermission
  parse: (args: unknown) => unknown
  execute: (args: never, ctx: McpToolContext) => Promise<unknown>
}

interface DynamicCase {
  name: string
  toolName: string
  staticPermission: ToolPermission
  args: Record<string, unknown>
  /** Ordered dynamic checks inside the tool execution path. */
  requires: readonly ToolPermission[]
  /** True when execute itself re-checks emulator-control before other work. */
  checksStatic: boolean
  createTool: (env: CaseEnv) => InvokableTool
  prepare?: (
    env: CaseEnv,
    tool: InvokableTool,
    permissions: ReadonlySet<ToolPermission>
  ) => Promise<void>
}

const screenshotTool = (): InvokableTool => {
  const tool = emulatorTools().find((candidate) => candidate.name === 'screenshot')
  if (!tool) throw new Error('screenshot tool is missing from emulatorTools()')
  return tool
}

const DYNAMIC_CASES: readonly DynamicCase[] = [
  {
    name: 'screenshot exportPath',
    toolName: 'screenshot',
    staticPermission: 'read',
    args: { exportPath: 'shots/title.png', includeImage: false },
    requires: ['write'],
    checksStatic: false,
    createTool: screenshotTool
  },
  {
    name: 'screenshot overwrite',
    toolName: 'screenshot',
    staticPermission: 'read',
    args: { exportPath: 'shots/title.png', overwrite: true, includeImage: false },
    requires: ['write'],
    checksStatic: false,
    createTool: screenshotTool
  },
  {
    name: 'capture_region exportPath',
    toolName: 'capture_region',
    staticPermission: 'read',
    args: { x: 0, y: 0, width: 8, height: 8, exportPath: 'shots/region.png', includeImage: false },
    requires: ['write'],
    checksStatic: false,
    createTool: () => captureRegionTool()
  },
  {
    name: 'capture_region overwrite',
    toolName: 'capture_region',
    staticPermission: 'read',
    args: {
      x: 0,
      y: 0,
      width: 8,
      height: 8,
      exportPath: 'shots/region.png',
      overwrite: true,
      includeImage: false
    },
    requires: ['write'],
    checksStatic: false,
    createTool: () => captureRegionTool()
  },
  {
    name: 'cpu_profile snapshot',
    toolName: 'cpu_profile',
    staticPermission: 'emulator-control',
    args: { target: 'isolated', snapshot: 'steady' },
    requires: ['emulator-write'],
    checksStatic: false,
    createTool: (env) =>
      cpuProfileTool({
        createSession: () => {
          env.calls.push('cpu_profile.createSession')
          throw new Error('Unexpected side effect: cpu_profile.createSession')
        }
      })
  },
  {
    name: 'raster_heatmap snapshot',
    toolName: 'raster_heatmap',
    staticPermission: 'emulator-control',
    args: {
      target: 'isolated',
      snapshot: 'steady',
      sample: 'pc',
      frames: 1,
      lineRange: { start: 0, end: 15 }
    },
    requires: ['emulator-write'],
    checksStatic: false,
    createTool: (env) =>
      rasterHeatmapTool({
        createSession: () => {
          env.calls.push('raster_heatmap.createSession')
          throw new Error('Unexpected side effect: raster_heatmap.createSession')
        }
      })
  },
  {
    name: 'run_frames snapshot',
    toolName: 'run_frames',
    staticPermission: 'emulator-control',
    args: { frames: 1, snapshot: 'steady' },
    requires: ['emulator-write'],
    checksStatic: true,
    createTool: (env) => runFramesTool(envSpies(env, 'run_frames') as never)
  },
  {
    name: 'run_frames memoryWrites',
    toolName: 'run_frames',
    staticPermission: 'emulator-control',
    args: { frames: 1, memoryWrites: [{ address: 0x1000, bytes: [1] }] },
    requires: ['emulator-write'],
    checksStatic: true,
    createTool: (env) => runFramesTool(envSpies(env, 'run_frames') as never)
  },
  {
    name: 'run_frames exportPath',
    toolName: 'run_frames',
    staticPermission: 'emulator-control',
    args: { frames: 1, exportPath: 'exports/run.json' },
    requires: ['write'],
    checksStatic: true,
    createTool: (env) => runFramesTool(envSpies(env, 'run_frames') as never)
  },
  {
    name: 'run_frames overwrite',
    toolName: 'run_frames',
    staticPermission: 'emulator-control',
    args: { frames: 1, exportPath: 'exports/run.json', overwrite: true },
    requires: ['write'],
    checksStatic: true,
    createTool: (env) => runFramesTool(envSpies(env, 'run_frames') as never)
  },
  {
    name: 'snapshot_fork always requires emulator-write',
    toolName: 'snapshot_fork',
    staticPermission: 'emulator-control',
    args: { from: 'primary', branches: 1, run: { frames: 1 } },
    requires: ['emulator-write'],
    checksStatic: true,
    createTool: (env) => snapshotForkTool(envSpies(env, 'snapshot_fork') as never)
  },
  {
    name: 'snapshot_fork exportPath',
    toolName: 'snapshot_fork',
    staticPermission: 'emulator-control',
    args: {
      from: 'primary',
      branches: 1,
      run: { frames: 1 },
      exportPath: 'exports/fork.json'
    },
    requires: ['emulator-write', 'write'],
    checksStatic: true,
    createTool: (env) => snapshotForkTool(envSpies(env, 'snapshot_fork') as never)
  },
  {
    name: 'sprite_mux_check snapshot',
    toolName: 'sprite_mux_check',
    staticPermission: 'emulator-control',
    args: { frames: 1, snapshot: 'steady' },
    requires: ['emulator-write'],
    checksStatic: true,
    createTool: (env) => spriteMuxTool(envSpies(env, 'sprite_mux_check') as never)
  },
  {
    name: 'sprite_mux_check exportPath',
    toolName: 'sprite_mux_check',
    staticPermission: 'emulator-control',
    args: { frames: 1, exportPath: 'exports/mux.json' },
    requires: ['write'],
    checksStatic: true,
    createTool: (env) => spriteMuxTool(envSpies(env, 'sprite_mux_check') as never)
  },
  {
    name: 'sid_compare list static emulator-control',
    toolName: 'sid_compare',
    staticPermission: 'emulator-control',
    args: { action: 'list' },
    requires: [],
    checksStatic: true,
    createTool: (env) => sidCompareTool(envSpies(env, 'sid_compare') as never)
  },
  {
    name: 'sid_compare delete write',
    toolName: 'sid_compare',
    staticPermission: 'emulator-control',
    args: { action: 'delete', name: 'demo' },
    requires: ['write'],
    checksStatic: true,
    createTool: (env) => sidCompareTool(envSpies(env, 'sid_compare') as never)
  },
  {
    name: 'sid_compare compare includeAudio emulator-write',
    toolName: 'sid_compare',
    staticPermission: 'emulator-control',
    args: { name: 'demo', includeAudio: true },
    requires: ['emulator-write'],
    checksStatic: true,
    createTool: (env) => sidCompareTool(envSpies(env, 'sid_compare') as never)
  },
  {
    name: 'sid_compare save_baseline includeAudio emulator-write',
    toolName: 'sid_compare',
    staticPermission: 'emulator-control',
    args: { action: 'save_baseline', name: 'demo', includeAudio: true },
    requires: ['emulator-write'],
    checksStatic: true,
    createTool: (env) => sidCompareTool(envSpies(env, 'sid_compare') as never)
  },
  {
    name: 'sid_compare exportPath write',
    toolName: 'sid_compare',
    staticPermission: 'emulator-control',
    args: { name: 'demo', includeAudio: false, exportPath: 'exports/report.json' },
    requires: ['write'],
    checksStatic: true,
    createTool: (env) => sidCompareTool(envSpies(env, 'sid_compare') as never)
  },
  {
    name: 'sid_compare audioExportDir write',
    toolName: 'sid_compare',
    staticPermission: 'emulator-control',
    args: { name: 'demo', includeAudio: true, audioExportDir: 'exports/audio' },
    requires: ['emulator-write', 'write'],
    checksStatic: true,
    createTool: (env) => sidCompareTool(envSpies(env, 'sid_compare') as never)
  },
  {
    name: 'artifact prune apply write',
    toolName: 'artifact',
    staticPermission: 'read',
    args: { action: 'prune', kind: 'frames', maxAgeDays: 1, apply: true },
    requires: ['write'],
    checksStatic: false,
    createTool: (env) =>
      artifactTool({
        now: () => new Date('2026-06-01T12:00:00.000Z'),
        scanReferences: async () => {
          env.calls.push('artifact.scanReferences')
          throw new Error('Unexpected side effect: artifact.scanReferences')
        }
      })
  },
  {
    name: 'test_report exportPath write',
    toolName: 'test_report',
    staticPermission: 'read',
    args: { action: 'export', runId: 'run-test-1', exportPath: 'exports/report' },
    requires: ['write'],
    checksStatic: false,
    createTool: (env) => testReportTool(envSpies(env, 'test_report') as never)
  },
  {
    name: 'visual_regression compare emulator-control',
    toolName: 'visual_regression',
    staticPermission: 'read',
    args: { name: 'title' },
    requires: ['emulator-control'],
    checksStatic: false,
    createTool: (env) => visualRegressionTool(envSpies(env, 'visual_regression') as never)
  },
  {
    name: 'visual_regression approve write and emulator-control',
    toolName: 'visual_regression',
    staticPermission: 'read',
    args: { action: 'approve', name: 'title' },
    requires: ['write', 'emulator-control'],
    checksStatic: false,
    createTool: (env) => visualRegressionTool(envSpies(env, 'visual_regression') as never)
  },
  {
    name: 'visual_regression delete write',
    toolName: 'visual_regression',
    staticPermission: 'read',
    args: { action: 'delete', name: 'title' },
    requires: ['write'],
    checksStatic: false,
    createTool: (env) => visualRegressionTool(envSpies(env, 'visual_regression') as never)
  },
  {
    name: 'visual_regression exportPath emulator-control and write',
    toolName: 'visual_regression',
    staticPermission: 'read',
    args: { name: 'title', exportPath: 'exports/title' },
    requires: ['emulator-control', 'write'],
    checksStatic: false,
    createTool: (env) => visualRegressionTool(envSpies(env, 'visual_regression') as never)
  },
  {
    name: 'performance_regression delete write',
    toolName: 'performance_regression',
    staticPermission: 'emulator-control',
    args: { action: 'delete', name: 'demo' },
    requires: ['write'],
    checksStatic: false,
    createTool: (env) => performanceRegressionTool(envSpies(env, 'performance_regression') as never)
  },
  {
    name: 'performance_regression exportPath emulator-control and write',
    toolName: 'performance_regression',
    staticPermission: 'emulator-control',
    args: { action: 'save_baseline', name: 'demo', exportPath: 'exports/report.json' },
    requires: ['emulator-control', 'write'],
    checksStatic: true,
    createTool: (env) => performanceRegressionTool(envSpies(env, 'performance_regression') as never)
  },
  {
    name: 'gameplay_test static emulator-control',
    toolName: 'gameplay_test',
    staticPermission: 'emulator-control',
    args: { scenario: { schemaVersion: 1, steps: [{ op: 'waitFrames', count: 1 }] } },
    requires: [],
    checksStatic: true,
    createTool: (env) =>
      gameplayTestTool({
        createBackend: async () => {
          env.calls.push('gameplay_test.createBackend')
          throw new Error('Unexpected side effect: gameplay_test.createBackend')
        }
      })
  },
  {
    name: 'gameplay_test snapshot emulator-write',
    toolName: 'gameplay_test',
    staticPermission: 'emulator-control',
    args: {
      scenario: { schemaVersion: 1, steps: [{ op: 'waitFrames', count: 1 }] },
      snapshot: 'steady'
    },
    requires: ['emulator-write'],
    checksStatic: true,
    createTool: (env) =>
      gameplayTestTool({
        createBackend: async () => {
          env.calls.push('gameplay_test.createBackend')
          throw new Error('Unexpected side effect: gameplay_test.createBackend')
        }
      })
  },
  {
    name: 'gameplay_test restore step emulator-write',
    toolName: 'gameplay_test',
    staticPermission: 'emulator-control',
    args: { scenario: { schemaVersion: 1, steps: [{ op: 'restore', name: 'saved' }] } },
    requires: ['emulator-write'],
    checksStatic: true,
    createTool: (env) =>
      gameplayTestTool({
        createBackend: async () => {
          env.calls.push('gameplay_test.createBackend')
          throw new Error('Unexpected side effect: gameplay_test.createBackend')
        }
      })
  },
  {
    name: 'gameplay_test exportPath write',
    toolName: 'gameplay_test',
    staticPermission: 'emulator-control',
    args: {
      scenario: { schemaVersion: 1, steps: [{ op: 'waitFrames', count: 1 }] },
      exportPath: 'exports/gameplay.json'
    },
    requires: ['write'],
    checksStatic: true,
    createTool: (env) =>
      gameplayTestTool({
        createBackend: async () => {
          env.calls.push('gameplay_test.createBackend')
          throw new Error('Unexpected side effect: gameplay_test.createBackend')
        }
      })
  },
  {
    name: 'input_replay record_start emulator-control',
    toolName: 'input_replay',
    staticPermission: 'read',
    args: { action: 'record_start' },
    requires: ['emulator-control'],
    checksStatic: false,
    createTool: (env) => inputReplayTool(envSpies(env, 'input_replay') as never)
  },
  {
    name: 'input_replay record_stop emulator-control',
    toolName: 'input_replay',
    staticPermission: 'read',
    args: { action: 'record_stop' },
    requires: ['emulator-control'],
    checksStatic: false,
    createTool: (env) => inputReplayTool(envSpies(env, 'input_replay') as never)
  },
  {
    name: 'input_replay record_checkpoint emulator-control',
    toolName: 'input_replay',
    staticPermission: 'read',
    args: { action: 'record_checkpoint', checkpoint: { screen: true } },
    requires: ['emulator-control'],
    checksStatic: false,
    createTool: (env) => inputReplayTool(envSpies(env, 'input_replay') as never)
  },
  {
    name: 'input_replay play emulator-control',
    toolName: 'input_replay',
    staticPermission: 'read',
    args: { action: 'play', id: 'demo' },
    requires: ['emulator-control'],
    checksStatic: false,
    createTool: (env) => inputReplayTool(envSpies(env, 'input_replay') as never)
  },
  {
    name: 'input_replay verify emulator-control',
    toolName: 'input_replay',
    staticPermission: 'read',
    args: { action: 'verify', id: 'demo' },
    requires: ['emulator-control'],
    checksStatic: false,
    createTool: (env) => inputReplayTool(envSpies(env, 'input_replay') as never)
  },
  {
    name: 'input_replay delete write',
    toolName: 'input_replay',
    staticPermission: 'read',
    args: { action: 'delete', id: 'demo' },
    requires: ['write'],
    checksStatic: false,
    createTool: (env) => inputReplayTool(envSpies(env, 'input_replay') as never)
  },
  {
    name: 'input_replay export write',
    toolName: 'input_replay',
    staticPermission: 'read',
    args: { action: 'record_stop', exportPath: 'exports/replay.json' },
    requires: ['emulator-control', 'write'],
    checksStatic: false,
    createTool: (env) => inputReplayTool(envSpies(env, 'input_replay') as never),
    prepare: async (env, tool, permissions) => {
      if (!permissions.has('emulator-control')) return
      await env.seedReplayBuild()
      const started = tool.parse({ action: 'record_start', id: 'permission-recording' })
      await tool.execute(started as never, env.ctx)
      env.calls.length = 0
    }
  },
  {
    name: 'sid_analyzer includeAudio emulator-write',
    toolName: 'sid_analyzer',
    staticPermission: 'emulator-control',
    args: { target: 'isolated', frames: 1, includeAudio: true },
    requires: ['emulator-write'],
    checksStatic: false,
    createTool: (env) => sidAnalyzerTool(envSpies(env, 'sid_analyzer') as never)
  },
  {
    name: 'sid_analyzer project audio export write',
    toolName: 'sid_analyzer',
    staticPermission: 'emulator-control',
    args: { target: 'isolated', frames: 1, includeAudio: true, path: 'exports/sid.wav' },
    requires: ['emulator-write', 'write'],
    checksStatic: false,
    createTool: (env) => sidAnalyzerTool(envSpies(env, 'sid_analyzer') as never)
  }
]

function envSpies(env: CaseEnv, toolName: string): Record<string, unknown> {
  const unexpected = (label: string) => (): never => {
    env.calls.push(`${toolName}.${label}`)
    throw new Error(`Unexpected side effect: ${toolName}.${label}`)
  }
  if (toolName === 'run_frames' || toolName === 'snapshot_fork') {
    return {
      createSession: unexpected('createSession'),
      createControl: unexpected('createControl')
    }
  }
  if (toolName === 'sprite_mux_check') {
    return {
      createSession: unexpected('createSession'),
      createControl: unexpected('createControl')
    }
  }
  if (toolName === 'sid_compare') {
    return {
      captureTrace: unexpected('captureTrace'),
      recordAudio: unexpected('recordAudio'),
      spawnVice: unexpected('spawnVice'),
      connect: unexpected('connect')
    }
  }
  if (toolName === 'test_report') {
    return {
      newId: unexpected('newId')
    }
  }
  if (toolName === 'visual_regression' || toolName === 'performance_regression') {
    return {
      createSession: unexpected('createSession'),
      measure: unexpected('measure')
    }
  }
  if (toolName === 'input_replay') {
    return {
      createSession: unexpected('createSession')
    }
  }
  if (toolName === 'sid_analyzer') {
    return {
      createSession: unexpected('createSession'),
      recordSidAudio: unexpected('recordSidAudio'),
      spawnVice: unexpected('spawnVice'),
      connect: unexpected('connect')
    }
  }
  return {}
}

describe('permission profiles', () => {
  test.each(PROFILES)('$name resolves to its exact permission set', ({ name, flags, expected }) => {
    const permissions = parseArgs(['--project', '/tmp/permission-project', ...flags]).permissions
    expect(name).toBeTruthy()
    expect([...permissions].sort()).toEqual([...expected].sort())
    expect(permissions.has('read')).toBe(true)
    for (const permission of permissions) {
      expect(ALL_PERMISSIONS).toContain(permission)
    }
  })

  test('registry static permissions match every dynamic matrix case', () => {
    const registry = new Map(buildToolRegistry().map((tool) => [tool.name, tool]))
    expect(registry.size).toBe(62)
    for (const definition of DYNAMIC_CASES) {
      const tool = registry.get(definition.toolName)
      expect(tool, definition.toolName).toBeDefined()
      expect(tool?.permission, definition.toolName).toBe(definition.staticPermission)
      for (const permission of definition.requires) {
        expect(ALL_PERMISSIONS, `${definition.name}: ${permission}`).toContain(permission)
      }
    }
  })
})

describe('full permission matrix', () => {
  test('every dynamic permission path denies every profile lacking a required permission without side effects', async () => {
    for (const definition of DYNAMIC_CASES) {
      let deniedProfiles = 0
      for (const profile of PROFILES) {
        const permissions = permissionSet(profile)
        const lacksStatic = !permissions.has(definition.staticPermission)
        if (lacksStatic && !definition.checksStatic) {
          // Server-side filtering removes tools whose static permission is not granted.
          continue
        }
        const expectedPermission = lacksStatic
          ? 'emulator-control'
          : definition.requires.find((permission) => !permissions.has(permission))
        if (expectedPermission === undefined) continue
        const suffix = PERMISSION_SUFFIX[expectedPermission]
        expect(suffix, `${definition.name} ${expectedPermission}`).toBeDefined()

        const env = createEnv(permissions)
        const tool = definition.createTool(env)
        await definition.prepare?.(env, tool, permissions)
        const before = snapshotTree(env.root)

        let error: unknown
        try {
          const parsed = tool.parse(definition.args)
          await tool.execute(parsed as never, env.ctx)
        } catch (caught) {
          error = caught
        }

        const label = `${definition.name} under ${profile.name}`
        expect(error, label).toBeInstanceOf(Error)
        const message = (error as Error).message
        expect(message.endsWith(suffix as string), `${label}: ${message}`).toBe(true)
        if (expectedPermission === 'write') {
          expect(message, `${label}: write errors never advertise --full`).not.toContain('--full')
        }
        expect(snapshotTree(env.root), `${label}: filesystem unchanged`).toEqual(before)
        expect(env.calls, `${label}: no child/checkpoint side effects`).toEqual([])
        deniedProfiles += 1
      }
      expect(
        deniedProfiles,
        `${definition.name} must be denied by at least one profile`
      ).toBeGreaterThan(0)
    }
  })

  test('screenshot and capture_region cache exports stay read-only and preflight without writes', async () => {
    const permissions = permissionSet(PROFILES[0]!)
    for (const label of ['Screenshot', 'Capture region'] as const) {
      const env = createEnv(permissions)
      const before = snapshotTree(env.root)
      const prepared = await preflightCaptureExports(
        { export: true, includeImage: false, overwrite: false },
        env.ctx,
        label
      )
      expect(prepared?.cache, label).toBeDefined()
      expect(snapshotTree(env.root), `${label}: preflight creates no files`).toEqual(before)
      expect(env.calls, `${label}: no emulator side effect`).toEqual([])
    }
  })

  test('profiles missing static control never expose v4 control tools in the registry filter', () => {
    const registry = buildToolRegistry()
    for (const profile of PROFILES) {
      const permissions = permissionSet(profile)
      const visible = new Set(
        registry.filter((tool) => permissions.has(tool.permission)).map((tool) => tool.name)
      )
      expect(visible.has('artifact'), profile.name).toBe(true)
      expect(visible.has('memory_checksum'), profile.name).toBe(true)
      expect(visible.has('memory_compare'), profile.name).toBe(true)
      for (const name of ['run_frames', 'snapshot_fork', 'sprite_mux_check', 'sid_compare']) {
        expect(visible.has(name), `${profile.name} ${name}`).toBe(
          permissions.has('emulator-control')
        )
      }
    }
  })
})
