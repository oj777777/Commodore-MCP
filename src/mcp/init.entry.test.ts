// SPDX-License-Identifier: GPL-3.0-or-later
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { MIN_NODE_VERSION, formatInitHuman, runInit, runInitCommand, type InitDeps, type InitOptions, type InitResult } from './init'
import type { ResolvedToolchain } from './toolchain'

let root = ''

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cs-init-entry-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function options(dir: string, overrides: Partial<InitOptions> = {}): InitOptions {
  return {
    dir,
    yes: true,
    machine: 'c64',
    machineExplicit: false,
    toolchain: 'auto',
    client: 'none',
    noInstall: false,
    force: false,
    smoke: false,
    json: false,
    ...overrides
  }
}

function createEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    HOME: join(root, 'home'),
    XDG_CACHE_HOME: join(root, 'cache'),
    XDG_DATA_HOME: join(root, 'data'),
    PATH: ''
  }
  mkdirSync(env.HOME as string, { recursive: true })
  mkdirSync(env.XDG_CACHE_HOME as string, { recursive: true })
  const romDir = join(env.XDG_DATA_HOME as string, 'vice', 'C64')
  mkdirSync(romDir, { recursive: true })
  writeFileSync(join(romDir, 'kernal.bin'), 'rom')
  return env
}

function makeHarness(overrides: Partial<InitDeps> = {}): {
  deps: InitDeps
  calls: { confirm: ReturnType<typeof vi.fn>; buildProject: ReturnType<typeof vi.fn> }
} {
  const env = createEnv()
  const toolchainDir = join(root, 'toolchain')
  const viceBinDir = join(toolchainDir, 'vice', 'bin')
  const shareDir = join(toolchainDir, 'vice', 'share', 'vice')
  mkdirSync(viceBinDir, { recursive: true })
  mkdirSync(shareDir, { recursive: true })
  const viceBinary = join(viceBinDir, 'x64sc')
  const tassPath = join(toolchainDir, '64tass')
  const petcatPath = join(viceBinDir, 'petcat')
  for (const file of [viceBinary, tassPath, petcatPath]) {
    writeFileSync(file, '#!/bin/sh\nexit 0\n')
    chmodSync(file, 0o755)
  }
  const toolchain: ResolvedToolchain & {
    viceBinary: string
    petcatPath: string
    shareDir: string
  } = {
    root: toolchainDir,
    viceBinDir,
    tassPath,
    source: 'path',
    viceBinary,
    petcatPath,
    shareDir
  }
  const confirm = vi.fn(async () => true)
  const buildProject = vi.fn(async () => ({
    ok: true,
    problems: [],
    artifacts: {}
  }))
  const deps: InitDeps = {
    env,
    platform: 'linux',
    arch: 'x64',
    nodeVersion: MIN_NODE_VERSION,
    isTTY: false,
    cwd: root,
    now: () => 1000,
    resolveToolchain: vi.fn(() => toolchain),
    installToolchain: vi.fn(async () => toolchain),
    applyToolchainEnv: vi.fn(),
    probeVersion: vi.fn(async (binary: string) => {
      const name = basename(binary).toLowerCase()
      if (name.includes('x64sc')) return '3.9'
      if (name.includes('64tass')) return '1.60.3243'
      return '3.9'
    }),
    findPetcat: vi.fn(() => petcatPath),
    confirm,
    buildProject,
    ...overrides
  }
  return { deps, calls: { confirm, buildProject } }
}

function readConfig(project: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(project, 'commodore-studio.json'), 'utf8')) as Record<
    string,
    unknown
  >
}

function writeFile(project: string, relative: string, content: string): void {
  const target = join(project, relative)
  mkdirSync(join(target, '..'), { recursive: true })
  writeFileSync(target, content)
}

describe('init entry persistence and idempotency', () => {
  test('persists a nested adopted entry and generated MCP client config works on reopen', async () => {
    const project = join(root, 'project')
    mkdirSync(join(project, 'src', 'nested'), { recursive: true })
    const source = '* = $0801\nmain:\n  rts\n'
    writeFileSync(join(project, 'src', 'nested', 'game.asm'), source)
    const { deps } = makeHarness()

    const result = await runInit(
      options(project, { entry: 'src/nested/game.asm', client: 'opencode' }),
      deps
    )
    expect(result.entry).toBe('src/nested/game.asm')
    expect(result.actions.config).toBe('created')
    expect(result.actions.entry).toBe('adopted')
    expect(readConfig(project)).toMatchObject({ entryFile: 'src/nested/game.asm' })
    expect(readFileSync(join(project, 'src', 'nested', 'game.asm'), 'utf8')).toBe(source)
    expect(result.mcpConfig).toMatchObject({
      mcpServers: {
        'commodore-mcp': {
          command: 'commodore-mcp',
          args: ['--project', project, '--full']
        }
      }
    })
    const serializedConfig = JSON.stringify(result.mcpConfig)
    expect(serializedConfig).not.toContain('--entry')

    // Running init again without --entry persists no change and writes nothing.
    const second = await runInit(options(project), deps)
    expect(second.entry).toBe('src/nested/game.asm')
    expect(second.actions).toMatchObject({ config: 'unchanged', entry: 'unchanged' })
  })

  test('reports updated on adding entryFile and unchanged on an exact semantic re-run', async () => {
    const project = join(root, 'project')
    mkdirSync(project, { recursive: true })
    writeFileSync(join(project, 'main.asm'), '* = $0801\nmain:\n  rts\n')
    const existing = {
      schemaVersion: 1,
      name: 'demo',
      machine: 'c64',
      toolchain: '64tass'
    }
    writeFileSync(join(project, 'commodore-studio.json'), `${JSON.stringify(existing, null, 2)}\n`)
    const { deps } = makeHarness()

    const first = await runInit(options(project), deps)
    expect(first.actions.config).toBe('updated')
    expect(first.actions.entry).toBe('adopted')
    expect(readConfig(project)).toEqual({ ...existing, entryFile: 'main.asm' })
    expect(formatInitHuman(first)).toContain('Entry: main.asm (asm, adopted)')
    expect(formatInitHuman(first)).toContain('(updated)')

    const bytesAfterFirst = readFileSync(join(project, 'commodore-studio.json'), 'utf8')
    const second = await runInit(options(project), deps)
    expect(second.actions.config).toBe('unchanged')
    expect(second.actions.entry).toBe('unchanged')
    expect(readFileSync(join(project, 'commodore-studio.json'), 'utf8')).toBe(bytesAfterFirst)
    expect(formatInitHuman(second)).toContain('(unchanged)')
  })

  test('compares semantic JSON equality rather than byte formatting and does not rewrite unchanged config bytes', async () => {
    const project = join(root, 'project')
    mkdirSync(project, { recursive: true })
    writeFileSync(join(project, 'main.asm'), '* = $0801\nmain:\n  rts\n')
    const compact = `{"schemaVersion":1,"name":"demo","machine":"c64","toolchain":"64tass","entryFile":"main.asm","custom":{"keep":true}}`
    writeFileSync(join(project, 'commodore-studio.json'), compact)
    const { deps } = makeHarness()

    const result = await runInit(options(project), deps)
    expect(result.actions).toMatchObject({ config: 'unchanged', entry: 'unchanged' })
    expect(readFileSync(join(project, 'commodore-studio.json'), 'utf8')).toBe(compact)
    expect(readConfig(project).custom).toEqual({ keep: true })
  })

  test('confirmation and needsProjectWrite follow updated/unchanged statuses', async () => {
    const project = join(root, 'project')
    mkdirSync(project, { recursive: true })
    writeFileSync(join(project, 'main.asm'), '* = $0801\nmain:\n  rts\n')
    writeFileSync(
      join(project, 'commodore-studio.json'),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          name: 'demo',
          machine: 'c64',
          toolchain: '64tass',
          entryFile: 'main.asm'
        },
        null,
        2
      )}\n`
    )
    const confirmUnchanged = vi.fn(async () => true)
    const unchangedHarness = makeHarness({ isTTY: true, confirm: confirmUnchanged })
    const unchanged = await runInit(options(project, { yes: false }), unchangedHarness.deps)
    expect(unchanged.actions).toMatchObject({ config: 'unchanged', entry: 'unchanged' })
    expect(confirmUnchanged).not.toHaveBeenCalled()

    writeFileSync(
      join(project, 'commodore-studio.json'),
      `${JSON.stringify({ schemaVersion: 1, name: 'demo', machine: 'c64', toolchain: '64tass' }, null, 2)}\n`
    )
    const confirmUpdated = vi.fn(async () => true)
    const updatedHarness = makeHarness({ isTTY: true, confirm: confirmUpdated })
    const updated = await runInit(options(project, { yes: false }), updatedHarness.deps)
    expect(updated.actions.config).toBe('updated')
    expect(confirmUpdated).toHaveBeenCalledTimes(1)
  })

  test('JSON command output includes updated/unchanged statuses', async () => {
    const project = join(root, 'project')
    const { deps } = makeHarness()
    let stdout = ''
    let stderr = ''
    const io = {
      stdout: (text: string) => {
        stdout += text
      },
      stderr: (text: string) => {
        stderr += text
      }
    }
    expect(await runInitCommand(options(project, { json: true }), io, deps)).toBe(0)
    const first = JSON.parse(stdout) as InitResult
    expect(first.actions).toEqual({ directory: 'created', config: 'created', entry: 'created' })

    stdout = ''
    expect(await runInitCommand(options(project, { json: true }), io, deps)).toBe(0)
    const second = JSON.parse(stdout) as InitResult
    expect(second.actions).toEqual({
      directory: 'existing',
      config: 'unchanged',
      entry: 'unchanged'
    })
    expect(stderr).toBe('')
  })
})

describe('init precedence, preservation and force reset', () => {
  test('CLI override skips a missing lower-precedence configured source, while selected config source fails explicitly', async () => {
    const project = join(root, 'project')
    mkdirSync(join(project, 'src'), { recursive: true })
    writeFileSync(join(project, 'main.asm'), '* = $0801\nmain:\n  rts\n')
    writeFileSync(join(project, 'src', 'game.asm'), '* = $0801\nmain:\n  rts\n')
    writeFileSync(
      join(project, 'commodore-studio.json'),
      `${JSON.stringify(
        { schemaVersion: 1, name: 'demo', machine: 'c64', toolchain: '64tass', entryFile: 'missing.asm' },
        null,
        2
      )}\n`
    )
    const { deps } = makeHarness()

    await expect(runInit(options(project), deps)).rejects.toThrow(
      /Configured entryFile "missing\.asm".*cannot be used.*does not exist/is
    )
    const configBefore = readFileSync(join(project, 'commodore-studio.json'), 'utf8')
    expect(configBefore).toContain('missing.asm')

    const overridden = await runInit(options(project, { entry: 'src/game.asm' }), deps)
    expect(overridden.entry).toBe('src/game.asm')
    expect(overridden.actions.config).toBe('updated')
    expect(readConfig(project).entryFile).toBe('src/game.asm')
  })

  test('non-force preserves unknown top-level keys, runEntry, aiModel and testing on rewrite', async () => {
    const project = join(root, 'project')
    mkdirSync(join(project, 'src'), { recursive: true })
    writeFileSync(join(project, 'src', 'old.asm'), '* = $0801\nmain:\n  rts\n')
    writeFileSync(join(project, 'src', 'new.asm'), '* = $0801\nmain:\n  rts\n')
    const existing = {
      schemaVersion: 1,
      name: 'demo',
      machine: 'c64',
      toolchain: '64tass',
      entryFile: 'src/old.asm',
      runEntry: { kind: 'label', label: 'gameEntry' },
      aiModel: 'pro',
      testing: { gameTick: { kind: 'pc', address: 2061 } },
      customTopLevel: { keep: ['yes'] }
    }
    writeFileSync(
      join(project, 'commodore-studio.json'),
      `${JSON.stringify(existing, null, 2)}\n`
    )
    const { deps } = makeHarness()
    const result = await runInit(options(project, { entry: 'src/new.asm' }), deps)
    expect(result.actions.config).toBe('updated')
    expect(result.actions.entry).toBe('adopted')
    expect(readConfig(project)).toEqual({ ...existing, entryFile: 'src/new.asm' })
  })

  test('--force ignores existing entryFile for selection and clears entryFile-related optional fields and unknown keys', async () => {
    const project = join(root, 'project')
    mkdirSync(join(project, 'src'), { recursive: true })
    writeFileSync(join(project, 'main.asm'), '; old main\n')
    writeFileSync(join(project, 'src', 'old.asm'), '* = $0801\nmain:\n  rts\n')
    writeFileSync(
      join(project, 'commodore-studio.json'),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          name: 'keep-name',
          machine: 'c64',
          toolchain: '64tass',
          entryFile: 'src/old.asm',
          runEntry: { kind: 'label', label: 'gameEntry' },
          aiModel: 'flash',
          testing: { gameTick: { kind: 'pc', address: 0x0801 } },
          unknownKey: 'gone'
        },
        null,
        2
      )}\n`
    )
    const { deps } = makeHarness()
    const result = await runInit(options(project, { force: true }), deps)
    expect(result.actions.config).toBe('overwritten')
    expect(result.actions.entry).toBe('overwritten')
    expect(result.entry).toBe('main.asm')
    expect(readConfig(project)).toEqual({
      schemaVersion: 1,
      name: 'keep-name',
      machine: 'c64',
      toolchain: '64tass',
      entryFile: 'main.asm'
    })
    expect(readFileSync(join(project, 'main.asm'), 'utf8')).toContain('* = $0801')
    expect(readFileSync(join(project, 'src', 'old.asm'), 'utf8')).toContain('main:')
  })

  test('rejects effective .bas with inherited runEntry before any config, source or build write', async () => {
    const project = join(root, 'project')
    mkdirSync(project, { recursive: true })
    writeFileSync(join(project, 'main.asm'), '; asm\n')
    writeFileSync(join(project, 'main.bas'), '10 PRINT "HI"\n')
    const configText = `${JSON.stringify(
      {
        schemaVersion: 1,
        name: 'demo',
        machine: 'c64',
        toolchain: '64tass',
        entryFile: 'main.asm',
        runEntry: { kind: 'label', label: 'main' }
      },
      null,
      2
    )}\n`
    writeFileSync(join(project, 'commodore-studio.json'), configText)
    const { deps, calls } = makeHarness()

    await expect(runInit(options(project, { entry: 'main.bas' }), deps)).rejects.toThrow(
      /runEntry|BASIC/
    )
    expect(readFileSync(join(project, 'commodore-studio.json'), 'utf8')).toBe(configText)
    expect(readFileSync(join(project, 'main.bas'), 'utf8')).toBe('10 PRINT "HI"\n')
    expect(readFileSync(join(project, 'main.asm'), 'utf8')).toBe('; asm\n')
    expect(calls.buildProject).not.toHaveBeenCalled()
    expect(existsSync(join(project, 'build'))).toBe(false)
  })

  test('rejects auto-discovered .bas when config already carries runEntry before writes', async () => {
    const project = join(root, 'project')
    mkdirSync(project, { recursive: true })
    writeFileSync(join(project, 'game.bas'), '10 PRINT "HI"\n')
    const configText = `${JSON.stringify({
      schemaVersion: 1,
      name: 'demo',
      machine: 'c64',
      toolchain: '64tass',
      runEntry: { kind: 'address', address: 2061 }
    })}\n`
    writeFileSync(join(project, 'commodore-studio.json'), configText)
    const { deps } = makeHarness()
    await expect(runInit(options(project), deps)).rejects.toThrow(/runEntry|BASIC/)
    expect(readFileSync(join(project, 'commodore-studio.json'), 'utf8')).toBe(configText)
  })
})

describe('init path contract integration', () => {
  test('accepts an inside-project absolute --entry and persists the normalized relative path', async () => {
    const project = join(root, 'project')
    mkdirSync(join(project, 'src'), { recursive: true })
    writeFileSync(join(project, 'src', 'game.asm'), '* = $0801\nmain:\n  rts\n')
    const { deps } = makeHarness()
    const result = await runInit(
      options(project, { entry: join(project, 'src', 'game.asm') }),
      deps
    )
    expect(result.entry).toBe('src/game.asm')
    expect(readConfig(project).entryFile).toBe('src/game.asm')
  })

  test('rejects absolute outside, traversal, Windows forms and symlink entries without writing', async () => {
    const project = join(root, 'project')
    const outside = join(root, 'outside.asm')
    mkdirSync(project, { recursive: true })
    writeFileSync(outside, '')
    const { deps } = makeHarness()
    for (const entry of [
      outside,
      '../outside.asm',
      'C:/game.asm',
      'src\\game.asm',
      'src/game.txt'
    ]) {
      await expect(runInit(options(project, { entry }), deps), entry).rejects.toThrow()
      expect(existsSync(join(project, 'commodore-studio.json')), entry).toBe(false)
    }
    symlinkSync(outside, join(project, 'link.asm'))
    await expect(runInit(options(project, { entry: 'link.asm' }), deps)).rejects.toThrow(
      /symlink/i
    )
    expect(existsSync(join(project, 'commodore-studio.json'))).toBe(false)
  })

  test('allows symlinked project roots and missing project roots under existing symlinked ancestors', async () => {
    const real = join(root, 'real-project')
    mkdirSync(join(real, 'src'), { recursive: true })
    writeFileSync(join(real, 'src', 'game.asm'), '* = $0801\nmain:\n  rts\n')
    const linked = join(root, 'linked-project')
    symlinkSync(real, linked, 'dir')
    const { deps } = makeHarness()
    const viaLink = await runInit(options(linked, { entry: 'src/game.asm' }), deps)
    expect(viaLink.entry).toBe('src/game.asm')
    expect(readConfig(real).entryFile).toBe('src/game.asm')

    const parentReal = join(root, 'parent-real')
    mkdirSync(parentReal, { recursive: true })
    const parentLink = join(root, 'parent-link')
    symlinkSync(parentReal, parentLink, 'dir')
    const planned = join(parentLink, 'new-project')
    const created = await runInit(options(planned), deps)
    expect(created.entry).toBe('main.asm')
    expect(readConfig(join(parentReal, 'new-project')).entryFile).toBe('main.asm')
  })

  test('init auto-discovery uses the shared bounded recursive algorithm for nested sole sources', async () => {
    const project = join(root, 'project')
    mkdirSync(join(project, 'src', 'deep'), { recursive: true })
    writeFileSync(join(project, 'src', 'deep', 'only.asm'), '* = $0801\nmain:\n  rts\n')
    const { deps } = makeHarness()
    const result = await runInit(options(project), deps)
    expect(result.entry).toBe('src/deep/only.asm')
    expect(result.actions.entry).toBe('adopted')
    expect(result.actions.config).toBe('created')
  })

  test('init auto-discovery reports multiple nested sources with an actionable error and writes nothing', async () => {
    const project = join(root, 'project')
    mkdirSync(join(project, 'a'), { recursive: true })
    writeFileSync(join(project, 'a', 'one.asm'), '')
    writeFileSync(join(project, 'two.bas'), '')
    const { deps } = makeHarness()
    await expect(runInit(options(project), deps)).rejects.toThrow(
      /Multiple source files found \(a\/one\.asm, two\.bas\)/
    )
    expect(existsSync(join(project, 'commodore-studio.json'))).toBe(false)
  })
})
