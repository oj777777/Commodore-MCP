// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { ToolPermission } from '../core/shared/ai'
import type { BuildIdentity, BuildResult, ProjectConfig, ViceSessionState } from '../core/shared/types'
import { getActiveProjectDir, setActiveProjectDir } from '../core/main/project/manager'
import { ViceControl } from '../core/main/vice/control'
import {
  hashMemoryRange,
  readMemoryRangeWithSpace,
  type MemorySpaceReader
} from '../core/main/vice/memorySpaces'
import {
  VICE_BUILD_CHANGE_EVENT,
  ViceSession,
  type ViceSessionStartOptions
} from '../core/main/vice/session'
import { NO_VICE_SESSION_MESSAGE } from '../core/main/vice/sessionErrors'
import { McpSession } from './session'
import type { McpToolContext } from './tools/types'

const READ_ONLY: ReadonlySet<ToolPermission> = new Set(['read'])
const NO_PROJECT_MESSAGE = 'No project is open. Call project_open first.'
const NO_SOURCE_MESSAGE = 'No source file found; expected main.asm, main.bas or a single .asm/.bas file.'

interface FakeViceCalls {
  start: unknown[]
  run: number
  stop: number
  clearStartOptions: number
  order: string[]
}

interface FakeViceOptions {
  textClient?: { command: (command: string) => Promise<string> } | null
  registers?: Record<string, number>
  /** Override whether a monitor client is attached; defaults to live states. */
  client?: boolean
  checkpoint?: number
}

function fakeVice(
  state: ViceSessionState = 'idle',
  options: FakeViceOptions = {}
): {
  vice: ViceSession
  calls: FakeViceCalls
} {
  const calls: FakeViceCalls = { start: [], run: 0, stop: 0, clearStartOptions: 0, order: [] }
  const checkpointId = options.checkpoint ?? 7
  let rasterLine = options.registers?.LIN ?? 250
  let pendingLine: number | undefined
  const vice = {
    state,
    client:
      (options.client ?? (state === 'running' || state === 'stopped'))
        ? { attached: true }
        : undefined,
    lastOptions: undefined as ViceSessionStartOptions | undefined,
    textClient: options.textClient ?? null,
    get live(): boolean {
      return this.client !== undefined && (this.state === 'running' || this.state === 'stopped')
    },
    async registers(): Promise<Record<string, number>> {
      return { ...(options.registers ?? {}), LIN: rasterLine }
    },
    async setCheckpoint(): Promise<number> {
      return checkpointId
    },
    async setCondition(_checkpoint: number, expression: string): Promise<void> {
      const match = /RL == \$([0-9a-f]+)/.exec(expression)
      pendingLine = match ? Number.parseInt(match[1], 16) : undefined
    },
    async waitForStop(): Promise<{
      pc: number
      checkpoint: number
      registers: Record<string, number>
    }> {
      if (pendingLine !== undefined) rasterLine = pendingLine
      return {
        pc: 0x1000,
        checkpoint: checkpointId,
        registers: { ...(options.registers ?? {}), LIN: rasterLine }
      }
    },
    async removeBreakpoint(): Promise<void> {
      return Promise.resolve()
    },
    async start(options: ViceSessionStartOptions): Promise<void> {
      if (this.live) return
      calls.start.push(options)
      calls.order.push('start')
      this.lastOptions = options
      this.state = 'running'
      this.client = { attached: true }
    },
    async run(): Promise<void> {
      calls.run += 1
      calls.order.push('run')
      if (!this.client) {
        if (!this.lastOptions) {
          throw new Error(NO_VICE_SESSION_MESSAGE)
        }
        await this.start(this.lastOptions)
        if (this.state === 'running') return
      }
      this.state = 'running'
    },
    async stop(): Promise<void> {
      calls.stop += 1
      calls.order.push('stop')
      this.state = 'idle'
      this.client = undefined
    },
    clearStartOptions(): void {
      calls.clearStartOptions += 1
      calls.order.push('clearStartOptions')
      this.lastOptions = undefined
    }
  }
  return { vice: vice as unknown as ViceSession, calls }
}

let root = ''
let artifactsRoot = ''

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cs-session-'))
  artifactsRoot = join(root, 'artifacts')
  setActiveProjectDir(null)
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
  setActiveProjectDir(null)
})

function writeProject(dir: string, overrides: Partial<ProjectConfig> = {}): ProjectConfig {
  mkdirSync(dir, { recursive: true })
  const config: ProjectConfig = {
    schemaVersion: 1,
    name: 'demo',
    machine: 'c64',
    toolchain: '64tass',
    ...overrides
  }
  writeFileSync(join(dir, 'commodore-studio.json'), JSON.stringify(config, null, 2))
  return config
}

function write(relativePath: string, content = ''): void {
  const target = join(root, relativePath)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, content)
}

function makeSession(
  options: {
    projectDir?: string
    headless?: boolean
    entryFile?: string
    artifactDir?: string
    useDefaultArtifactRoot?: boolean
    vice?: ViceSession
  } = {}
): { session: McpSession; calls: FakeViceCalls } {
  const fake = fakeVice()
  const session = new McpSession({
    projectDir: options.projectDir,
    headless: options.headless ?? true,
    permissions: READ_ONLY,
    entryFile: options.entryFile,
    // Never write artifacts to the real cache in unit tests.
    artifactDir: options.useDefaultArtifactRoot
      ? undefined
      : (options.artifactDir ?? artifactsRoot),
    vice: options.vice ?? fake.vice
  })
  return { session, calls: fake.calls }
}

function buildResult(overrides: Partial<BuildResult> = {}): BuildResult {
  return {
    ok: true,
    problems: [],
    artifacts: {},
    ...overrides
  }
}

function projectHash(projectDir: string): string {
  return createHash('sha256').update(projectDir).digest('hex').slice(0, 16)
}

describe('McpSession project state', () => {
  test('loads the config for a project passed to the constructor', () => {
    const config = writeProject(root)
    const { session } = makeSession({ projectDir: root })

    expect(session.projectDir).toBe(root)
    expect(session.config).toEqual(config)
    expect(session.headless).toBe(true)
    expect(session.permissions).toBe(READ_ONLY)
    expect(session.allows('read')).toBe(true)
    expect(session.allows('write')).toBe(false)
    expect(getActiveProjectDir()).toBe(root)
  })

  test('normalises a relative project dir before walking it', async () => {
    const dir = join(root, 'relative-proj')
    writeProject(dir)
    writeFileSync(join(dir, 'main.asm'), '* = $0801\nmain:\n  rts\n')
    const relativeDir = relative(process.cwd(), dir)
    const { session } = makeSession({ projectDir: relativeDir })

    expect(session.projectDir).toBe(dir)
    await expect(session.resolveEntry()).resolves.toBe(join(dir, 'main.asm'))
  })

  test('applies the --machine override without rewriting the config file', () => {
    writeProject(root)
    const session = new McpSession({
      projectDir: root,
      headless: true,
      permissions: READ_ONLY,
      machine: 'vic20'
    })

    expect(session.config?.machine).toBe('vic20')
    const onDisk = JSON.parse(
      readFileSync(join(root, 'commodore-studio.json'), 'utf8')
    ) as ProjectConfig
    expect(onDisk.machine).toBe('c64')
  })

  test('starts with no project and no config', () => {
    const { session } = makeSession()

    expect(session.projectDir).toBeNull()
    expect(session.config).toBeNull()
  })

  test('context throws the pinned message before any project is open', () => {
    const { session } = makeSession()

    try {
      session.context()
      throw new Error('context() should have thrown')
    } catch (error) {
      expect((error as Error).message).toBe(NO_PROJECT_MESSAGE)
    }
  })

  test('context returns the project dir, config and vice session', () => {
    const config = writeProject(root)
    const fake = fakeVice()
    const session = new McpSession({
      projectDir: root,
      headless: false,
      permissions: READ_ONLY,
      vice: fake.vice
    })

    expect(session.context()).toEqual({ projectDir: root, config, session: fake.vice })
  })

  test('projects opened after construction replace the previous config', async () => {
    const first = join(root, 'first')
    const second = join(root, 'second')
    writeProject(first, { name: 'first' })
    const secondConfig = writeProject(second, { name: 'second', machine: 'vic20' })

    const { session, calls } = makeSession({ projectDir: first })
    const opened = await session.openProject(second)

    expect(opened).toEqual(secondConfig)
    expect(calls.stop).toBe(0)
    expect(session.projectDir).toBe(second)
    expect(session.config).toEqual(secondConfig)
    expect(getActiveProjectDir()).toBe(second)
  })

  test('openProject stops a live session before switching projects', async () => {
    const first = join(root, 'first')
    const second = join(root, 'second')
    writeProject(first)
    writeProject(second)
    const fake = fakeVice('running')
    const session = new McpSession({
      projectDir: first,
      headless: true,
      permissions: READ_ONLY,
      vice: fake.vice
    })

    await session.openProject(second)

    expect(fake.calls.stop).toBe(1)
    expect(fake.calls.clearStartOptions).toBe(1)
    expect(fake.calls.order).toEqual(['stop', 'clearStartOptions'])
    expect(fake.vice.state).toBe('idle')
    expect(session.projectDir).toBe(second)
    expect(getActiveProjectDir()).toBe(second)
  })

  test('openProject clears idle start options so low-level run cannot respawn the old build', async () => {
    const first = join(root, 'first')
    const second = join(root, 'second')
    writeProject(first)
    writeProject(second)
    const fake = fakeVice()
    const session = new McpSession({
      projectDir: first,
      headless: true,
      permissions: READ_ONLY,
      vice: fake.vice
    })
    await session.buildDeps().startVice({
      machine: 'c64',
      prgPath: '/first/build/main.prg',
      runAddress: 0x0810
    })
    await fake.vice.stop()
    expect(fake.vice.state).toBe('idle')
    expect(fake.vice.lastOptions).toMatchObject({ prgPath: '/first/build/main.prg' })

    await session.openProject(second)

    expect(fake.calls.stop).toBe(1)
    expect(fake.calls.clearStartOptions).toBe(1)
    expect(fake.vice.lastOptions).toBeUndefined()
    expect(fake.calls.start).toHaveLength(1)
    await expect(fake.vice.run()).rejects.toThrow(NO_VICE_SESSION_MESSAGE)
    expect(fake.calls.start).toHaveLength(1)
  })

  test('dispose stops the emulator', async () => {
    writeProject(root)
    const fake = fakeVice('running')
    const session = new McpSession({
      projectDir: root,
      headless: true,
      permissions: READ_ONLY,
      vice: fake.vice
    })

    await session.dispose()

    expect(fake.calls.stop).toBe(1)
    expect(fake.vice.state).toBe('idle')
  })

  test('sweeps stale owned temp entries at startup without touching fresh or user files', async () => {
    const old = new Date('2020-01-01T00:00:00.000Z')
    const uuid = '12345678-1234-4123-8123-123456789abc'
    mkdirSync(artifactsRoot, { recursive: true })
    const staleArtifact = join(artifactsRoot, `.tmp-run-${uuid}`)
    const freshArtifact = join(artifactsRoot, `.fresh.tmp-${uuid}`)
    const userArtifact = join(artifactsRoot, 'user.txt')
    writeFileSync(staleArtifact, 'partial')
    writeFileSync(freshArtifact, 'fresh')
    writeFileSync(userArtifact, 'keep')
    utimesSync(staleArtifact, old, old)
    const deadPid = Number(
      execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], {
        encoding: 'utf8'
      })
    )
    const staleTempDir = join(tmpdir(), `commodore-snapshot-${deadPid}-session-test-${Date.now()}`)
    mkdirSync(staleTempDir, { recursive: true })
    writeFileSync(join(staleTempDir, 'snapshot.vsf'), 'partial')
    utimesSync(staleTempDir, old, old)
    const userTemp = join(tmpdir(), `commodore-user-snapshot-${process.pid}-${Date.now()}`)
    writeFileSync(userTemp, 'keep')
    utimesSync(userTemp, old, old)

    try {
      const session = new McpSession({
        headless: true,
        permissions: READ_ONLY,
        artifactDir: artifactsRoot,
        vice: fakeVice().vice
      })
      const cleaned = await session.waitForStartupCleanup()
      expect(cleaned.removed).toContain(staleArtifact)
      expect(existsSync(staleArtifact)).toBe(false)
      expect(existsSync(staleTempDir)).toBe(false)
      expect(existsSync(freshArtifact)).toBe(true)
      expect(existsSync(userArtifact)).toBe(true)
      expect(existsSync(userTemp)).toBe(true)
    } finally {
      rmSync(staleTempDir, { recursive: true, force: true })
      rmSync(userTemp, { force: true })
    }
  })
})

describe('McpSession.resolveEntry', () => {
  test('prefers the requested path over main.asm', async () => {
    writeProject(root)
    write('main.asm')
    write('custom/game.asm')
    const { session } = makeSession({ projectDir: root })

    expect(await session.resolveEntry('custom/game.asm')).toBe(join(root, 'custom', 'game.asm'))
  })

  test('sends requested paths through the project confinement', async () => {
    writeProject(root)
    write('main.asm')
    const { session } = makeSession({ projectDir: root })

    await expect(session.resolveEntry('../escape.asm')).rejects.toThrow(/outside the project/)
  })

  test('falls back from main.asm to main.bas to a single source file', async () => {
    writeProject(root)
    const { session } = makeSession({ projectDir: root })

    write('main.bas')
    write('other.asm')
    expect(await session.resolveEntry()).toBe(join(root, 'main.bas'))

    write('main.asm')
    expect(await session.resolveEntry()).toBe(join(root, 'main.asm'))

    rmSync(join(root, 'main.asm'))
    rmSync(join(root, 'main.bas'))
    expect(await session.resolveEntry()).toBe(join(root, 'other.asm'))
  })

  test('uses the configured entry file as the default', async () => {
    writeProject(root)
    write('main.asm')
    write('custom.asm')
    const { session } = makeSession({ projectDir: root, entryFile: 'custom.asm' })

    expect(await session.resolveEntry()).toBe(join(root, 'custom.asm'))
  })

  test('throws the pinned message when no source exists', async () => {
    writeProject(root)
    const { session } = makeSession({ projectDir: root })

    await expect(session.resolveEntry()).rejects.toThrow(NO_SOURCE_MESSAGE)
  })

  test('throws an actionable multiple-source message when ambiguous', async () => {
    writeProject(root)
    write('a.asm')
    write('b.bas')
    const { session } = makeSession({ projectDir: root })

    await expect(session.resolveEntry()).rejects.toThrow(/Multiple source files found \(a\.asm, b\.bas\)/)
  })
})

describe('McpSession.withResume', () => {
  test('resumes exactly once when the session was running', async () => {
    const fake = fakeVice('running')
    const session = new McpSession({
      headless: true,
      permissions: READ_ONLY,
      vice: fake.vice
    })
    const fn = vi.fn(async () => {
      fake.calls.order.push('fn')
      return 'result'
    })

    await expect(session.withResume(fn)).resolves.toBe('result')

    expect(fn).toHaveBeenCalledTimes(1)
    expect(fake.calls.run).toBe(1)
    expect(fake.calls.order).toEqual(['fn', 'run'])
  })

  test('does not resume a session that was not running', async () => {
    for (const state of ['idle', 'stopped', 'error'] as const) {
      const fake = fakeVice(state)
      const session = new McpSession({
        headless: true,
        permissions: READ_ONLY,
        vice: fake.vice
      })

      await expect(session.withResume(async () => 'ok')).resolves.toBe('ok')
      expect(fake.calls.run).toBe(0)
    }
  })

  test('does not retry the resume when the resume itself fails', async () => {
    let runs = 0
    const vice = {
      state: 'running' as ViceSessionState,
      async run(): Promise<void> {
        runs += 1
        throw new Error(`run failed ${runs}`)
      }
    } as unknown as ViceSession
    const session = new McpSession({
      headless: true,
      permissions: READ_ONLY,
      vice
    })

    await expect(session.withResume(async () => 'ok')).rejects.toThrow('run failed 1')
    expect(runs).toBe(1)
  })

  test('propagates a throw and still resumes a previously running session', async () => {
    const fake = fakeVice('running')
    const session = new McpSession({
      headless: true,
      permissions: READ_ONLY,
      vice: fake.vice
    })

    await expect(
      session.withResume(async () => {
        throw new Error('boom')
      })
    ).rejects.toThrow('boom')
    expect(fake.calls.run).toBe(1)
  })
})

describe('McpSession memory space reader contract', () => {
  test('ctx.session.vice satisfies MemorySpaceReader and callers wrap withResume once', async () => {
    writeProject(root)
    const fake = fakeVice('running')
    const banks = [
      { id: 0, name: 'default' },
      { id: 1, name: 'ram' },
      { id: 3, name: 'io' }
    ]
    fake.vice.banksAvailable = vi.fn(async () => banks)
    fake.vice.readMemoryBank = vi.fn(async (bank: string, start: number, end: number) => {
      fake.calls.order.push(`readMemoryBank:${bank}:${start}:${end}`)
      return Buffer.alloc(end - start + 1, 0x41)
    })
    fake.vice.readMemory = vi.fn(async (start: number, end: number, io?: boolean) => {
      fake.calls.order.push(`readMemory:${start}:${end}:${String(io)}`)
      return Array.from({ length: end - start + 1 }, () => 0x42)
    })
    const session = new McpSession({
      projectDir: root,
      headless: true,
      permissions: READ_ONLY,
      artifactDir: artifactsRoot,
      vice: fake.vice
    })
    const ctx: McpToolContext = {
      session,
      signal: new AbortController().signal,
      tools: new Map()
    }
    const reader: MemorySpaceReader = ctx.session.vice
    const withResume = vi.spyOn(ctx.session, 'withResume')

    const range = await ctx.session.withResume(() =>
      readMemoryRangeWithSpace(reader, 0x2000, 4, {}, 'c64')
    )

    expect(range.bytes).toEqual(Buffer.alloc(4, 0x41))
    expect(range.bytesRead).toBe(4)
    expect(range.end).toBe(0x2003)
    expect(range.space).toEqual({
      space: 'default',
      bank: 'default',
      normalized: null,
      io: false,
      colorRam: false
    })
    expect(withResume).toHaveBeenCalledTimes(1)
    expect(fake.calls.run).toBe(1)
    expect(fake.calls.order.at(-1)).toBe('run')
    expect(fake.vice.banksAvailable).toHaveBeenCalledTimes(1)
    expect(fake.vice.readMemoryBank).toHaveBeenCalledWith('default', 0x2000, 0x2003)
    expect(fake.vice.readMemory).not.toHaveBeenCalled()

    const hashed = await ctx.session.withResume(() =>
      hashMemoryRange(reader, 0x2000, 4, 'fnv1a32', {}, 'c64')
    )

    expect(hashed.digest).toMatch(/^[0-9a-f]{8}$/)
    expect(hashed.bytesRead).toBe(4)
    expect(hashed.end).toBe(0x2003)
    expect(hashed.space.bank).toBe('default')
    expect(withResume).toHaveBeenCalledTimes(2)
    expect(fake.calls.run).toBe(2)
    expect(fake.calls.order.at(-1)).toBe('run')
  })
})

describe('McpSession artifacts and build state', () => {
  test('creates an artifact store at the per-project cache root', () => {
    writeProject(root)
    const home = join(root, 'home')
    mkdirSync(home, { recursive: true })
    const originalHome = process.env.HOME
    const originalUserProfile = process.env.USERPROFILE
    process.env.HOME = home
    process.env.USERPROFILE = home

    try {
      const { session } = makeSession({ projectDir: root, useDefaultArtifactRoot: true })

      const expected = join(home, '.cache', 'commodore-mcp', projectHash(root))
      expect(session.artifacts.root).toBe(expected)
      expect(session.artifacts.projectDir).toBe(root)
      expect(statSync(session.artifacts.root).isDirectory()).toBe(true)
    } finally {
      if (originalHome === undefined) delete process.env.HOME
      else process.env.HOME = originalHome
      if (originalUserProfile === undefined) delete process.env.USERPROFILE
      else process.env.USERPROFILE = originalUserProfile
    }
  })

  test('honours an --artifact-dir override exactly', () => {
    writeProject(root)
    const artifactDir = join(root, 'custom-artifacts')
    const { session } = makeSession({ projectDir: root, artifactDir })

    expect(session.artifacts.root).toBe(artifactDir)
    expect(session.artifacts.root).not.toContain(projectHash(root))
  })

  test('openProject rebuilds a default artifact store for the new project', async () => {
    const home = join(root, 'home')
    mkdirSync(home, { recursive: true })
    const originalHome = process.env.HOME
    const originalUserProfile = process.env.USERPROFILE
    process.env.HOME = home
    process.env.USERPROFILE = home

    try {
      const first = join(root, 'first')
      const second = join(root, 'second')
      writeProject(first)
      writeProject(second)
      const { session } = makeSession({ projectDir: first, useDefaultArtifactRoot: true })
      session.recordBuild(buildResult({ artifacts: { labels: { main: 0x0810 } } }))
      expect(session.artifacts.root).toBe(
        join(home, '.cache', 'commodore-mcp', projectHash(first))
      )

      await session.openProject(second)

      const expected = join(home, '.cache', 'commodore-mcp', projectHash(second))
      expect(session.artifacts.root).toBe(expected)
      expect(session.artifacts.projectDir).toBe(second)
      expect(session.control.artifacts).toBe(session.artifacts)
      expect(statSync(expected).isDirectory()).toBe(true)
      expect(session.lastBuild).toBeUndefined()
      expect(session.symbols).toBeUndefined()
    } finally {
      if (originalHome === undefined) delete process.env.HOME
      else process.env.HOME = originalHome
      if (originalUserProfile === undefined) delete process.env.USERPROFILE
      else process.env.USERPROFILE = originalUserProfile
    }
  })

  test('openProject keeps an explicit --artifact-dir override and clears build state', async () => {
    const first = join(root, 'first')
    const second = join(root, 'second')
    writeProject(first)
    writeProject(second)
    const artifactDir = join(root, 'custom-artifacts')
    const { session } = makeSession({ projectDir: first, artifactDir })
    session.recordBuild(buildResult({ artifacts: { labels: { main: 0x0810 } } }))

    await session.openProject(second)

    expect(session.artifacts.root).toBe(artifactDir)
    expect(session.artifacts.projectDir).toBe(second)
    expect(session.control.artifacts).toBe(session.artifacts)
    expect(session.lastBuild).toBeUndefined()
    expect(session.symbols).toBeUndefined()
  })

  test('openProject reconfigures control geometry for the new machine', async () => {
    const vic20 = join(root, 'vic20')
    writeProject(vic20, { machine: 'vic20' })
    const fake = fakeVice('idle', {
      registers: { LIN: 0, CYC: 0 },
      textClient: { command: async () => 'Stopwatch: 10' } as never
    })
    const { session } = makeSession({ vice: fake.vice })

    await session.openProject(vic20)
    await fake.vice.start({
      machine: 'vic20',
      prgPath: '/tmp/vic20-main.prg',
      headless: true
    })

    const timing = await session.control.timing()
    expect(timing.cyclesPerLine).toBeNull()
    expect(timing.linesPerFrame).toBeNull()
    expect(timing.frameBoundaryLine).toBe(250)
  })

  test('startVice reconfigures control geometry for NTSC', async () => {
    const { session } = makeSession({
      vice: fakeVice('idle', {
        registers: { LIN: 0, CYC: 0 },
        textClient: { command: async () => 'Stopwatch: 10' } as never
      }).vice
    })

    await session.buildDeps().startVice({
      machine: 'c64',
      prgPath: '/tmp/game.prg',
      videoStandard: 'ntsc'
    })

    const timing = await session.control.timing()
    expect(timing.videoStandard).toBe('NTSC')
    expect(timing.cyclesPerLine).toBe(65)
    expect(timing.linesPerFrame).toBe(263)
  })

  test('recordBuild stores a successful build and its symbol index', () => {
    writeProject(root)
    const { session } = makeSession({ projectDir: root })
    const result = buildResult({
      artifacts: { prg: '/tmp/game.prg', labels: { main: 0x0810, loop: 0x0816 } }
    })

    expect(session.lastBuild).toBeUndefined()
    expect(session.symbols).toBeUndefined()

    session.recordBuild(result)

    expect(session.lastBuild).toBe(result)
    expect(session.symbols?.size).toBe(2)
    expect(session.symbols?.lookup('main', 'exact').matches[0]).toMatchObject({
      name: 'main',
      address: 0x0810
    })
  })

  test('a successful build without labels keeps the previous symbol index', () => {
    writeProject(root)
    const { session } = makeSession({ projectDir: root })
    const withLabels = buildResult({ artifacts: { labels: { main: 0x0810 } } })
    session.recordBuild(withLabels)
    const previousSymbols = session.symbols

    const withoutLabels = buildResult({ artifacts: { prg: '/tmp/game.prg' } })
    session.recordBuild(withoutLabels)

    expect(session.lastBuild).toBe(withoutLabels)
    expect(session.symbols).toBe(previousSymbols)
    expect(session.symbols?.lookup('main', 'exact').matches).toHaveLength(1)
  })

  test('a successful build with labels replaces the symbol index', () => {
    writeProject(root)
    const { session } = makeSession({ projectDir: root })
    session.recordBuild(buildResult({ artifacts: { labels: { old: 0x1000 } } }))
    const previousSymbols = session.symbols

    session.recordBuild(buildResult({ artifacts: { labels: { main: 0x2000 } } }))

    expect(session.symbols).not.toBe(previousSymbols)
    expect(session.symbols?.lookup('old', 'exact').matches).toHaveLength(0)
    expect(session.symbols?.lookup('main', 'exact').matches[0]).toMatchObject({
      address: 0x2000
    })
  })

  test('a failed build leaves the last build and symbols untouched', () => {
    writeProject(root)
    const { session } = makeSession({ projectDir: root })
    const previousBuild = buildResult({ artifacts: { labels: { main: 0x0810 } } })
    session.recordBuild(previousBuild)
    const previousSymbols = session.symbols

    const failed = buildResult({
      ok: false,
      problems: [{ severity: 'error', file: join(root, 'main.asm'), line: 1, message: 'bad' }]
    })
    session.recordBuild(failed)

    expect(session.lastBuild).toBe(previousBuild)
    expect(session.symbols).toBe(previousSymbols)
  })

  test('recordBuild forwards only successful builds to control', () => {
    writeProject(root)
    const { session } = makeSession({ projectDir: root })
    const setBuild = vi.spyOn(session.control, 'setBuild')
    const success = buildResult({
      artifacts: { prg: '/tmp/game.prg', labels: { main: 0x0810 } }
    })

    session.recordBuild(success)
    expect(setBuild).toHaveBeenCalledTimes(1)
    expect(setBuild).toHaveBeenCalledWith(success)

    const failed = buildResult({
      ok: false,
      problems: [{ severity: 'error', file: join(root, 'main.asm'), line: 1, message: 'bad' }]
    })
    session.recordBuild(failed)

    expect(setBuild).toHaveBeenCalledTimes(1)
    expect(setBuild).toHaveBeenCalledWith(success)
  })

  test('recordBuild emits VICE_BUILD_CHANGE_EVENT when the effective build identity changes', () => {
    writeProject(root)
    const vice = new ViceSession()
    const session = new McpSession({
      projectDir: root,
      headless: true,
      permissions: READ_ONLY,
      artifactDir: artifactsRoot,
      vice
    })
    const identity = (buildId: string): BuildIdentity => ({
      schemaVersion: 1,
      buildId,
      prgSha256: 'a'.repeat(64),
      prgBytes: 4,
      loadAddress: 0x0801,
      payloadLength: 2,
      entryFile: 'main.asm',
      machine: 'c64',
      toolchain: '64tass',
      createdAt: '2026-01-01T00:00:00.000Z',
      serverVersion: '4.0.2'
    })
    let events = 0
    vice.on(VICE_BUILD_CHANGE_EVENT, () => {
      events += 1
    })
    const first = buildResult({ artifacts: { build: identity('1'.repeat(64)) } })
    const second = buildResult({ artifacts: { build: identity('2'.repeat(64)) } })

    session.recordBuild(first)
    expect(events).toBe(1)
    session.recordBuild(first)
    expect(events).toBe(1)
    session.recordBuild(second)
    expect(events).toBe(2)
    session.recordBuild(buildResult({ ok: false, problems: [] }))
    expect(events).toBe(2)
  })

  test('openProject clears the control build with the project state', async () => {
    const first = join(root, 'first')
    const second = join(root, 'second')
    writeProject(first)
    writeProject(second)
    const { session } = makeSession({ projectDir: first })
    const setBuild = vi.spyOn(session.control, 'setBuild')
    const previous = buildResult({ artifacts: { labels: { main: 0x0810 } } })

    session.recordBuild(previous)
    await session.openProject(second)

    expect(setBuild).toHaveBeenNthCalledWith(1, previous)
    expect(setBuild).toHaveBeenNthCalledWith(2, undefined)
  })
})

describe('McpSession control', () => {
  test('creates a ViceControl with the project machine and PAL by default', async () => {
    writeProject(root)
    const fake = fakeVice('stopped', {
      textClient: { command: async () => 'Stopwatch: 3,577,393' },
      registers: { LIN: 250, CYC: 9 }
    })
    const session = new McpSession({
      projectDir: root,
      headless: true,
      permissions: READ_ONLY,
      artifactDir: artifactsRoot,
      vice: fake.vice
    })

    expect(session.control).toBeInstanceOf(ViceControl)
    await expect(session.control.timing()).resolves.toEqual({
      cycles: 3577393,
      frame: 0,
      rasterLine: 250,
      rasterCycle: 9,
      videoStandard: 'PAL',
      cyclesPerLine: 63,
      linesPerFrame: 312,
      frameBoundaryLine: 250,
      atFrameBoundary: true
    })
  })

  test('uses the machine override and explicit video standard', async () => {
    writeProject(root)
    const fake = fakeVice('stopped', {
      textClient: { command: async () => 'Stopwatch: 4096' },
      registers: { LIN: 12, CYC: 4 }
    })
    const session = new McpSession({
      projectDir: root,
      headless: true,
      permissions: READ_ONLY,
      artifactDir: artifactsRoot,
      machine: 'vic20',
      videoStandard: 'ntsc',
      vice: fake.vice
    })

    await expect(session.control.timing()).resolves.toEqual({
      cycles: 4096,
      frame: 0,
      rasterLine: 12,
      rasterCycle: 4,
      videoStandard: 'NTSC',
      cyclesPerLine: null,
      linesPerFrame: null,
      frameBoundaryLine: 250,
      atFrameBoundary: false
    })
  })
})

describe('McpSession.buildDeps', () => {
  test('builds the orchestrator dependencies and forwards headless to startVice', async () => {
    const fake = fakeVice()
    const session = new McpSession({
      headless: true,
      permissions: READ_ONLY,
      vice: fake.vice
    })
    const deps = session.buildDeps()

    expect(deps.adapters.get('64tass')?.id).toBe('64tass')
    expect(deps.basic.displayName).toBe('petcat')
    expect(deps.basic).toBeDefined()

    await deps.startVice({ machine: 'c64', prgPath: '/tmp/game.prg', runAddress: 0x0810 })

    expect(fake.calls.start).toEqual([
      {
        machine: 'c64',
        prgPath: '/tmp/game.prg',
        headless: true,
        runAddress: 0x0810,
        textMonitor: true,
        videoStandard: 'pal'
      }
    ])
  })

  test('forwards headless false when the session is windowed', async () => {
    const fake = fakeVice()
    const session = new McpSession({
      headless: false,
      permissions: READ_ONLY,
      vice: fake.vice
    })

    await session.buildDeps().startVice({ machine: 'c64', prgPath: '/tmp/game.prg' })

    expect(fake.calls.start).toEqual([
      {
        machine: 'c64',
        prgPath: '/tmp/game.prg',
        headless: false,
        runAddress: undefined,
        textMonitor: true,
        videoStandard: 'pal'
      }
    ])
  })

  test('forwards video, sound and model options to startVice', async () => {
    const fake = fakeVice()
    const session = new McpSession({
      headless: true,
      permissions: READ_ONLY,
      vice: fake.vice
    })

    await session.buildDeps().startVice({
      machine: 'c64',
      prgPath: '/tmp/game.prg',
      runAddress: 0x0810,
      videoStandard: 'ntsc',
      soundDevice: 'wav',
      soundArg: '/tmp/out.wav',
      model: 'c64c'
    })

    expect(fake.calls.start).toEqual([
      {
        machine: 'c64',
        prgPath: '/tmp/game.prg',
        headless: true,
        runAddress: 0x0810,
        textMonitor: true,
        videoStandard: 'ntsc',
        soundDevice: 'wav',
        soundArg: '/tmp/out.wav',
        model: 'c64c'
      }
    ])
  })

  test('resets the stopwatch epoch after a fresh start', async () => {
    const fake = fakeVice('idle', {
      textClient: { command: async () => 'Stopwatch: 10' },
      registers: { LIN: 250, CYC: 0 }
    })
    const session = new McpSession({
      headless: true,
      permissions: READ_ONLY,
      vice: fake.vice
    })
    const reset = vi.spyOn(session.control, 'resetEpoch')

    await session.buildDeps().startVice({ machine: 'c64', prgPath: '/tmp/game.prg' })

    expect(reset).toHaveBeenCalledTimes(1)
    expect(session.control.frame).toBe(0)
    expect(session.control.boundaryLine).toBe(250)
  })

  test('a live no-op preserves frame, boundary and video standard without reconfiguring', async () => {
    const fake = fakeVice('stopped', {
      textClient: { command: async () => 'Stopwatch: 0' },
      registers: { LIN: 250, CYC: 0 }
    })
    const session = new McpSession({
      headless: true,
      permissions: READ_ONLY,
      vice: fake.vice
    })
    await session.control.frameAdvance({
      count: 1,
      boundaryLine: 200,
      align: false,
      resume: false
    })
    expect(session.control.frame).toBe(1)
    expect(session.control.boundaryLine).toBe(200)

    const reconfigure = vi.spyOn(session.control, 'reconfigure')
    const reset = vi.spyOn(session.control, 'resetEpoch')

    await session.buildDeps().startVice({
      machine: 'c64',
      prgPath: '/tmp/game.prg',
      videoStandard: 'ntsc'
    })

    expect(reconfigure).not.toHaveBeenCalled()
    expect(reset).not.toHaveBeenCalled()
    expect(fake.calls.start).toHaveLength(0)
    expect(session.control.frame).toBe(1)
    expect(session.control.boundaryLine).toBe(200)
    const timing = await session.control.timing()
    expect(timing.frame).toBe(1)
    expect(timing.videoStandard).toBe('PAL')
  })

  test.each([
    { label: 'error', state: 'error' as const, client: undefined },
    { label: 'disconnected stopped', state: 'stopped' as const, client: false }
  ])('resets control timing once when starting from $label', async ({ state, client }) => {
    const fake = fakeVice(state, {
      textClient: { command: async () => 'Stopwatch: 0' },
      registers: { LIN: 250, CYC: 0 },
      client
    })
    const session = new McpSession({
      headless: true,
      permissions: READ_ONLY,
      vice: fake.vice
    })
    const reconfigure = vi.spyOn(session.control, 'reconfigure')
    const reset = vi.spyOn(session.control, 'resetEpoch')

    await session.buildDeps().startVice({ machine: 'c64', prgPath: '/tmp/game.prg' })

    expect(reconfigure).toHaveBeenCalledTimes(1)
    expect(reconfigure).toHaveBeenCalledWith('c64', 'PAL')
    expect(reset).toHaveBeenCalledTimes(1)
    expect(session.control.frame).toBe(0)
  })

  test('forwards the session video standard when the request omits one', async () => {
    const fake = fakeVice('idle', {
      textClient: { command: async () => 'Stopwatch: 0' },
      registers: { LIN: 250, CYC: 0 }
    })
    const session = new McpSession({
      headless: true,
      permissions: READ_ONLY,
      videoStandard: 'ntsc',
      vice: fake.vice
    })

    await session.buildDeps().startVice({ machine: 'c64', prgPath: '/tmp/game.prg' })

    expect(fake.calls.start).toHaveLength(1)
    expect(fake.calls.start[0]).toMatchObject({ videoStandard: 'ntsc' })
    expect(session.videoStandard).toBe('NTSC')
  })

  test('starts successfully when the stopwatch epoch cannot be reset', async () => {
    const fake = fakeVice('idle')
    const session = new McpSession({
      headless: true,
      permissions: READ_ONLY,
      vice: fake.vice
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    try {
      await expect(
        session.buildDeps().startVice({ machine: 'c64', prgPath: '/tmp/game.prg' })
      ).resolves.toBeUndefined()
      expect(warn).toHaveBeenCalledTimes(1)
      expect(fake.calls.start).toHaveLength(1)
    } finally {
      warn.mockRestore()
    }
  })

  test('wires runVice and stopVice to the same session', async () => {
    const fake = fakeVice('running')
    const session = new McpSession({
      headless: true,
      permissions: READ_ONLY,
      vice: fake.vice
    })
    const deps = session.buildDeps()

    await deps.runVice()
    await deps.stopVice?.()

    expect(fake.calls.run).toBe(1)
    expect(fake.calls.stop).toBe(1)
  })
})
