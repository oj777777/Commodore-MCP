// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { EventEmitter } from 'node:events'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { ToolPermission } from '../core/shared/ai'
import type { BuildRequest, BuildResult, ProjectConfig, ViceSessionState } from '../core/shared/types'
import type { BuildAndRunDeps } from '../core/main/build/orchestrator'
import type { ToolchainAdapter } from '../core/main/build/toolchain'
import type { ViceSession } from '../core/main/vice/session'
import { McpSession } from './session'
import { analyzeProject } from './tools/analysis'
import { buildTools } from './tools/build'
import { projectTools } from './tools/project'
import type { McpToolContext } from './tools/types'

const roots: string[] = []
const READ_ONLY: ReadonlySet<ToolPermission> = new Set(['read'])

beforeEach(() => {
  // no global setup needed
})

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'cs-session-entry-'))
  roots.push(root)
  return root
}

class FakeVice extends EventEmitter {
  state: ViceSessionState = 'idle'
  live = false
  breakpoints: unknown[] = []
  watchpoints: unknown[] = []
  runningBuild?: undefined
  lastOptions?: undefined
  setArtifactStore(): void {}
  setRunningBuildState(): void {}
  clearStartOptions(): void {}
  async stop(): Promise<void> {
    this.state = 'idle'
    this.live = false
  }
}

function makeSession(
  root: string,
  options: { projectDir?: string; entryFile?: string } = {}
): McpSession {
  return new McpSession({
    ...(options.projectDir !== undefined ? { projectDir: options.projectDir } : {}),
    headless: true,
    permissions: READ_ONLY,
    ...(options.entryFile !== undefined ? { entryFile: options.entryFile } : {}),
    artifactDir: join(root, 'artifacts'),
    vice: new FakeVice() as unknown as ViceSession
  })
}

function writeConfig(project: string, overrides: Partial<ProjectConfig> = {}): void {
  mkdirSync(project, { recursive: true })
  const config: ProjectConfig = {
    schemaVersion: 1,
    name: 'demo',
    machine: 'c64',
    toolchain: '64tass',
    ...overrides
  }
  writeFileSync(join(project, 'commodore-studio.json'), `${JSON.stringify(config, null, 2)}\n`)
}

function writeFile(project: string, relative: string, content = ''): void {
  const target = join(project, relative)
  mkdirSync(join(target, '..'), { recursive: true })
  writeFileSync(target, content)
}

describe('McpSession shared source precedence', () => {
  test('reopens with persisted nested entryFile without --entry', async () => {
    const root = tempRoot()
    const project = join(root, 'project')
    writeConfig(project, { entryFile: 'src/deep/game.asm' })
    writeFile(project, 'src/deep/game.asm', '* = $0801\n')
    writeFile(project, 'main.asm', '')

    const session = makeSession(root, { projectDir: project })
    await expect(session.resolveEntry()).resolves.toBe(join(project, 'src', 'deep', 'game.asm'))
  })

  test('request level overrides CLI, CLI overrides persisted config, and missing configured sources are skipped by overrides', async () => {
    const root = tempRoot()
    const project = join(root, 'project')
    writeConfig(project, { entryFile: 'missing.asm' })
    writeFile(project, 'cli.asm', '')
    writeFile(project, 'request.asm', '')
    writeFile(project, 'main.asm', '')
    const session = makeSession(root, { projectDir: project, entryFile: 'cli.asm' })

    await expect(session.resolveEntry()).resolves.toBe(join(project, 'cli.asm'))
    await expect(session.resolveEntry('request.asm')).resolves.toBe(join(project, 'request.asm'))
    await expect(session.resolveEntry(join(project, 'request.asm'))).resolves.toBe(
      join(project, 'request.asm')
    )
  })

  test('selected config entry errors name the config path and reason without falling back to main.asm', async () => {
    const root = tempRoot()
    const project = join(root, 'project')
    writeConfig(project, { entryFile: 'missing.asm' })
    writeFile(project, 'main.asm', '')
    const session = makeSession(root, { projectDir: project })

    await expect(session.resolveEntry()).rejects.toThrow(/missing\.asm/)
    await expect(session.resolveEntry()).rejects.toThrow(/commodore-studio\.json/)
    await expect(session.resolveEntry()).rejects.toThrow(/does not exist/)
  })

  test('selected configured symlink source fails confinement', async () => {
    const root = tempRoot()
    const project = join(root, 'project')
    writeConfig(project, { entryFile: 'link.asm' })
    writeFile(project, 'real.asm')
    symlinkSync(join(project, 'real.asm'), join(project, 'link.asm'))
    const session = makeSession(root, { projectDir: project })
    await expect(session.resolveEntry()).rejects.toThrow(/symlink/i)
  })

  test('lexically or schema-invalid config always fails loading even with a CLI override', () => {
    const root = tempRoot()
    const project = join(root, 'project')
    writeConfig(project, { entryFile: '../escape.asm' })
    expect(() => makeSession(root, { projectDir: project, entryFile: 'main.asm' })).toThrow(
      /Invalid project config/
    )

    writeConfig(project, {
      entryFile: 'main.bas',
      runEntry: { kind: 'address', address: 2061 }
    })
    expect(() => makeSession(root, { projectDir: project, entryFile: 'main.asm' })).toThrow(
      /runEntry|BASIC/i
    )
  })

  test('shared discovery handles nested sole source and ambiguous multiple sources deterministically', async () => {
    const root = tempRoot()
    const project = join(root, 'project')
    writeConfig(project)
    writeFile(project, 'src/deep/only.asm')
    const session = makeSession(root, { projectDir: project })
    await expect(session.resolveEntry()).resolves.toBe(join(project, 'src', 'deep', 'only.asm'))

    writeFile(project, 'another.bas')
    await expect(session.resolveEntry()).rejects.toThrow(
      /Multiple source files found \(another\.bas, src\/deep\/only\.asm\)/
    )
  })

  test('symlink-only sole discovery fails with a symlink diagnostic', async () => {
    const root = tempRoot()
    const project = join(root, 'project')
    const outside = join(root, 'outside.asm')
    writeConfig(project)
    writeFileSync(outside, '')
    symlinkSync(outside, join(project, 'only.asm'))
    const session = makeSession(root, { projectDir: project })
    await expect(session.resolveEntry()).rejects.toThrow(/symlink/i)
  })
})

describe('persisted runEntry and additive MCP output shapes', () => {
  test('project_open reports persisted entryFile and runEntry without building', async () => {
    const root = tempRoot()
    const project = join(root, 'project')
    writeConfig(project, {
      entryFile: 'src/game.asm',
      runEntry: { kind: 'label', label: 'gameEntry' }
    })
    writeFile(project, 'src/game.asm', '* = $0801\n')
    const session = makeSession(root)
    const openTool = projectTools().find((tool) => tool.name === 'project_open')!
    const context = {
      session,
      signal: new AbortController().signal,
      tools: new Map()
    } as unknown as McpToolContext
    const output = (await openTool.execute(openTool.parse({ path: project }), context)) as Record<
      string,
      unknown
    >
    expect(output).toMatchObject({
      ok: true,
      dir: project,
      entryFile: 'src/game.asm',
      runEntry: { kind: 'label', label: 'gameEntry' }
    })
    expect(output.resolvedEntry).toBeUndefined()
  })

  test('build tool threads config runEntry and reports resolvedEntry and build', async () => {
    const root = tempRoot()
    const project = join(root, 'project')
    mkdirSync(project, { recursive: true })
    const prgPath = join(project, 'build', 'main.prg')
    mkdirSync(join(project, 'build'), { recursive: true })
    const prg = Buffer.concat([Buffer.from([0x01, 0x08]), Buffer.alloc(0x200, 0xea)])
    writeFileSync(prgPath, prg)
    const config: ProjectConfig = {
      schemaVersion: 1,
      name: 'demo',
      machine: 'c64',
      toolchain: '64tass',
      entryFile: 'main.asm',
      runEntry: { kind: 'label', label: 'gameEntry' }
    }
    const requests: BuildRequest[] = []
    const adapter: ToolchainAdapter = {
      id: '64tass',
      displayName: 'fake',
      async assemble(request: BuildRequest): Promise<BuildResult> {
        requests.push(request)
        return {
          ok: true,
          problems: [],
          artifacts: { prg: prgPath, labels: { gameEntry: 0x0810 } }
        }
      }
    }
    const deps = {
      adapters: new Map([['64tass', adapter]]),
      basic: { displayName: 'petcat', async tokenize() { return { ok: false, problems: [], artifacts: {} } } }
    } as unknown as BuildAndRunDeps
    const recorded: BuildResult[] = []
    const fakeSession = {
      context: () => ({ projectDir: project, config, session: {} }),
      resolveEntry: async () => join(project, 'main.asm'),
      buildDeps: () => deps,
      recordBuild: (result: BuildResult) => recorded.push(result)
    } as unknown as McpSession
    const context = {
      session: fakeSession,
      signal: new AbortController().signal,
      tools: new Map()
    } as unknown as McpToolContext
    const buildTool = buildTools().find((tool) => tool.name === 'build')!
    const output = (await buildTool.execute(buildTool.parse({}), context)) as Record<string, unknown>
    expect(requests[0]?.runEntry).toEqual({ kind: 'label', label: 'gameEntry' })
    expect(output).toMatchObject({
      ok: true,
      prg: 'build/main.prg',
      resolvedEntry: { address: 0x0810, source: 'explicit-label', warnings: [] }
    })
    expect(output.build).toBeUndefined()
    expect(recorded).toHaveLength(1)
  })

  test('project_analyze carries effective runEntry and resolvedEntry metadata', async () => {
    const root = tempRoot()
    const project = join(root, 'project')
    writeFile(project, 'main.asm', '* = $0801\nmain:\n  rts\n')
    const config: ProjectConfig = {
      schemaVersion: 1,
      name: 'demo',
      machine: 'c64',
      toolchain: '64tass',
      runEntry: { kind: 'label', label: 'gameEntry' }
    }
    const buildRequest: BuildRequest[] = []
    const result = await analyzeProject(
      {
        projectDir: project,
        config,
        entryFile: join(project, 'main.asm'),
        build: true
      },
      {
        build: async (request) => {
          buildRequest.push(request)
          return {
            ok: true,
            problems: [],
            artifacts: {},
            resolvedEntry: { address: 2061, source: 'explicit-label', warnings: [] }
          }
        }
      }
    )
    expect(buildRequest[0]?.runEntry).toEqual(config.runEntry)
    expect(result.runEntry).toEqual(config.runEntry)
    expect(result.resolvedEntry).toEqual({
      address: 2061,
      source: 'explicit-label',
      warnings: []
    })
  })
})
