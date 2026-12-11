// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { ToolPermission } from '../core/shared/ai'
import type { ProjectConfig, ViceSessionState } from '../core/shared/types'
import { getActiveProjectDir, setActiveProjectDir } from '../core/main/project/manager'
import type { ViceSession } from '../core/main/vice/session'
import { McpSession } from './session'

const READ_ONLY: ReadonlySet<ToolPermission> = new Set(['read'])
const NO_PROJECT_MESSAGE = 'No project is open. Call project_open first.'
const NO_SOURCE_MESSAGE = 'No source file to build. Pass --entry or create main.asm.'

interface FakeViceCalls {
  start: unknown[]
  run: number
  stop: number
  order: string[]
}

function fakeVice(state: ViceSessionState = 'idle'): {
  vice: ViceSession
  calls: FakeViceCalls
} {
  const calls: FakeViceCalls = { start: [], run: 0, stop: 0, order: [] }
  const vice = {
    state,
    async start(options: unknown): Promise<void> {
      calls.start.push(options)
      calls.order.push('start')
      this.state = 'running'
    },
    async run(): Promise<void> {
      calls.run += 1
      calls.order.push('run')
      this.state = 'running'
    },
    async stop(): Promise<void> {
      calls.stop += 1
      calls.order.push('stop')
      this.state = 'idle'
    }
  }
  return { vice: vice as unknown as ViceSession, calls }
}

let root = ''

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cs-session-'))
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
    vice?: ViceSession
  } = {}
): { session: McpSession; calls: FakeViceCalls } {
  const fake = fakeVice()
  const session = new McpSession({
    projectDir: options.projectDir,
    headless: options.headless ?? true,
    permissions: READ_ONLY,
    entryFile: options.entryFile,
    vice: options.vice ?? fake.vice
  })
  return { session, calls: fake.calls }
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
    expect(fake.calls.order).toEqual(['stop'])
    expect(fake.vice.state).toBe('idle')
    expect(session.projectDir).toBe(second)
    expect(getActiveProjectDir()).toBe(second)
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

  test('throws the pinned message when several source files are ambiguous', async () => {
    writeProject(root)
    write('a.asm')
    write('b.bas')
    const { session } = makeSession({ projectDir: root })

    await expect(session.resolveEntry()).rejects.toThrow(NO_SOURCE_MESSAGE)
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
        runAddress: 0x0810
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
        runAddress: undefined
      }
    ])
  })

  test('wires runVice and stopVice to the same session', async () => {
    const fake = fakeVice()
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
