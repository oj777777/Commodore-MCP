// SPDX-License-Identifier: GPL-3.0-or-later
import { EventEmitter } from 'node:events'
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
import { projectConfigSchema } from '../core/shared/types'
import { parseTomlDocument } from './toml'
import {
  MIN_NODE_VERSION,
  buildClientSnippet,
  formatInitHuman,
  mergeClientConfigText,
  minimalAsmFor,
  runInit,
  runInitCommand,
  runViceSmoke,
  type InitDeps,
  type InitOptions,
  type InitSignalHost
} from './init'
import { TOOLCHAIN_VERSION, type ResolvedToolchain } from './toolchain'

let root = ''

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cs-init-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function createEnv(homeName = 'home'): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    HOME: join(root, homeName),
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

interface FakeToolchain extends ResolvedToolchain {
  viceBinary: string
  petcatPath: string
  shareDir: string
}

function makeToolchain(dir: string, platform: NodeJS.Platform = 'linux'): FakeToolchain {
  const suffix = platform === 'win32' ? '.exe' : ''
  const viceBinDir = join(dir, 'vice', 'bin')
  const shareDir = join(dir, 'vice', 'share', 'vice')
  mkdirSync(viceBinDir, { recursive: true })
  mkdirSync(shareDir, { recursive: true })
  const viceBinary = join(viceBinDir, `x64sc${suffix}`)
  const tassPath = join(dir, `64tass${suffix}`)
  const petcatPath = join(viceBinDir, `petcat${suffix}`)
  for (const file of [viceBinary, tassPath, petcatPath]) {
    writeFileSync(file, '#!/bin/sh\nexit 0\n')
    chmodSync(file, 0o755)
  }
  return {
    root: dir,
    viceBinDir,
    tassPath,
    source: 'path',
    viceBinary,
    petcatPath,
    shareDir
  }
}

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

interface LooseToml {
  [key: string]: unknown
  model?: string
  boards?: string[]
  mcp_servers: Record<string, Record<string, unknown>>
  projects: Record<string, Record<string, unknown>>
  other: Record<string, unknown>
  top?: unknown
  arr?: unknown
}

function parseToml(text: string): LooseToml {
  expect(() => parseTomlDocument(text)).not.toThrow()
  return parseTomlDocument(text).value as unknown as LooseToml
}

interface Harness {
  env: NodeJS.ProcessEnv
  toolchain: FakeToolchain
  calls: {
    resolve: ReturnType<typeof vi.fn>
    install: ReturnType<typeof vi.fn>
    applyEnv: ReturnType<typeof vi.fn>
    probe: ReturnType<typeof vi.fn>
    findPetcat: ReturnType<typeof vi.fn>
    confirm: ReturnType<typeof vi.fn>
    buildProject: ReturnType<typeof vi.fn>
    smoke: ReturnType<typeof vi.fn>
  }
  deps: InitDeps
}

function makeHarness(
  overrides: Partial<InitDeps> = {},
  config: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; viceVersion?: string } = {}
): Harness {
  const platform = config.platform ?? 'linux'
  const env = config.env ?? createEnv()
  const toolchain = makeToolchain(join(root, 'toolchain'), platform)
  const viceVersion = config.viceVersion ?? '3.9'
  const calls = {
    resolve: vi.fn(() => toolchain),
    install: vi.fn(async () => toolchain),
    applyEnv: vi.fn(),
    probe: vi.fn(async (binary: string) => {
      const name = basename(binary).toLowerCase()
      if (name.includes('x64sc')) return viceVersion
      if (name.includes('64tass')) return '1.60.3243'
      return '3.9'
    }),
    findPetcat: vi.fn(() => toolchain.petcatPath),
    confirm: vi.fn(async () => true),
    buildProject: vi.fn(async (req: { projectDir: string }) => {
      mkdirSync(join(req.projectDir, 'build'), { recursive: true })
      const prg = join(req.projectDir, 'build', 'main.prg')
      writeFileSync(prg, 'PRG')
      return { ok: true, problems: [], artifacts: { prg } }
    }),
    smoke: vi.fn(async () => ({
      ran: true as const,
      ok: true,
      durationMs: 12,
      viceVersion: '3.9.0',
      binaryMonitor: true,
      warnings: [] as string[]
    }))
  }
  const deps: InitDeps = {
    env,
    platform,
    arch: 'x64',
    nodeVersion: MIN_NODE_VERSION,
    isTTY: false,
    cwd: root,
    now: () => 1000,
    resolveToolchain: calls.resolve,
    installToolchain: calls.install,
    applyToolchainEnv: calls.applyEnv,
    probeVersion: calls.probe,
    findPetcat: calls.findPetcat,
    confirm: calls.confirm,
    buildProject: calls.buildProject,
    runSmoke: calls.smoke,
    ...overrides
  }
  return { env, toolchain, calls, deps }
}

async function readConfig(projectDir: string): Promise<unknown> {
  return JSON.parse(readFileSync(join(projectDir, 'commodore-studio.json'), 'utf8'))
}

describe('failing-fast prerequisites', () => {
  test('rejects too-old Node with an actionable message', async () => {
    const { deps } = makeHarness()
    await expect(
      runInit(options(join(root, 'project')), { ...deps, nodeVersion: '22.22.1' })
    ).rejects.toThrow(/Node\.js >= 22\.22\.2/)
  })

  test('rejects unsupported platform and architecture', async () => {
    const { deps } = makeHarness()
    await expect(
      runInit(options(join(root, 'project')), { ...deps, platform: 'freebsd' })
    ).rejects.toThrow(/Unsupported platform/)
    await expect(
      runInit(options(join(root, 'project')), { ...deps, arch: 'ia32' })
    ).rejects.toThrow(/Unsupported platform/)
  })

  test('rejects an unwritable home or cache path', async () => {
    const homeFile = join(root, 'home-file')
    writeFileSync(homeFile, 'not a directory')
    const env = createEnv()
    const { deps } = makeHarness({}, { env: { ...env, HOME: homeFile } })
    await expect(runInit(options(join(root, 'project')), deps)).rejects.toThrow(/home|writable/i)

    const cacheFile = join(root, 'cache-file')
    writeFileSync(cacheFile, 'not a directory')
    const { deps: cacheDeps } = makeHarness({}, { env: { ...env, XDG_CACHE_HOME: cacheFile } })
    await expect(runInit(options(join(root, 'project')), cacheDeps)).rejects.toThrow(
      /cache|writable/i
    )
  })

  test('refuses non-TTY without --yes before creating or prompting', async () => {
    const { deps, calls } = makeHarness({ isTTY: false })
    const project = join(root, 'project')
    await expect(runInit(options(project, { yes: false }), deps)).rejects.toThrow(/--yes/)
    expect(existsSync(project)).toBe(false)
    expect(calls.confirm).not.toHaveBeenCalled()
  })

  test('non-TTY with --yes works without prompting', async () => {
    const { deps, calls } = makeHarness({ isTTY: false })
    const project = join(root, 'project')
    const result = await runInit(options(project, { yes: true }), deps)
    expect(result.ok).toBe(true)
    expect(calls.confirm).not.toHaveBeenCalled()
    expect(existsSync(join(project, 'main.asm'))).toBe(true)
  })

  test('TTY confirmation is required and declining cancels cleanly', async () => {
    const declineConfirm = vi.fn(async () => false)
    const { deps } = makeHarness({
      isTTY: true,
      confirm: declineConfirm
    })
    const project = join(root, 'project')
    await expect(runInit(options(project, { yes: false }), deps)).rejects.toThrow(/cancel/i)
    expect(declineConfirm).toHaveBeenCalledTimes(1)
    expect(existsSync(project)).toBe(false)

    const acceptConfirm = vi.fn(async () => true)
    const accepted = makeHarness({
      isTTY: true,
      confirm: acceptConfirm
    })
    const created = await runInit(options(join(root, 'project2'), { yes: false }), accepted.deps)
    expect(created.ok).toBe(true)
    expect(acceptConfirm).toHaveBeenCalledTimes(1)
  })
})

describe('scaffolding and adoption', () => {
  test('creates deterministic config and minimal C64 asm atomically without build/', async () => {
    const { deps } = makeHarness()
    const project = join(root, 'hello-c64')
    const result = await runInit(options(project), deps)

    const configText = readFileSync(join(project, 'commodore-studio.json'), 'utf8')
    expect(configText).toBe(
      '{\n' +
        '  "schemaVersion": 1,\n' +
        '  "name": "hello-c64",\n' +
        '  "machine": "c64",\n' +
        '  "toolchain": "64tass",\n' +
        '  "entryFile": "main.asm"\n' +
        '}\n'
    )
    expect(projectConfigSchema.safeParse(JSON.parse(configText)).success).toBe(true)
    const asm = readFileSync(join(project, 'main.asm'), 'utf8')
    expect(asm).toContain('* = $0801')
    expect(asm).toContain('$0b,$08,$0a,$00,$9e,$32,$30,$36,$34,$00,$00,$00')
    expect(asm).toContain('* = $0810')
    expect(asm).toContain('main:')
    expect(existsSync(join(project, 'build'))).toBe(false)
    expect(result.actions.config).toBe('created')
    expect(result.actions.entry).toBe('created')
    expect(result.machine).toBe('c64')
    expect(result.entry).toBe('main.asm')
    expect(result.configPath).toBe(join(project, 'commodore-studio.json'))
  })

  test('renders machine-specific scaffolds for supported profiles', async () => {
    const { deps } = makeHarness()
    const project = join(root, 'vic-project')
    await runInit(options(project, { machine: 'vic20' }), deps)
    const asm = readFileSync(join(project, 'main.asm'), 'utf8')
    expect(asm).toContain('* = $1001')
    expect(asm).toContain('main:')
    expect(asm).toContain('$900f')
    expect(((await readConfig(project)) as { machine: string }).machine).toBe('vic20')
    expect(minimalAsmFor('c128')).toContain('* = $1c01')
  })

  test('does not clobber existing config, asm or bas files', async () => {
    const { deps } = makeHarness()
    const project = join(root, 'existing')
    mkdirSync(project, { recursive: true })
    const existingConfig = {
      schemaVersion: 1,
      name: 'my-game',
      machine: 'vic20',
      toolchain: '64tass'
    }
    const configText = `${JSON.stringify(existingConfig, null, 2)}\n`
    const asmText = '; user code\n* = $1001\nmain:\n        rts\n'
    writeFileSync(join(project, 'commodore-studio.json'), configText)
    writeFileSync(join(project, 'main.asm'), asmText)

    const result = await runInit(options(project, { machine: 'vic20' }), deps)
    expect(result.actions.config).toBe('updated')
    expect(result.actions.entry).toBe('adopted')
    expect(await readConfig(project)).toEqual({ ...existingConfig, entryFile: 'main.asm' })
    expect(readFileSync(join(project, 'main.asm'), 'utf8')).toBe(asmText)
    expect(result.machine).toBe('vic20')

    await expect(
      runInit(options(project, { machine: 'c64', machineExplicit: true }), deps)
    ).rejects.toThrow(/machine|--force/)
  })

  test('adopts existing main.bas, requires petcat, and creates config only', async () => {
    const { deps } = makeHarness()
    const project = join(root, 'basic')
    mkdirSync(project, { recursive: true })
    writeFileSync(join(project, 'main.bas'), '10 PRINT "HI"\n20 GOTO 10\n')
    const result = await runInit(options(project), deps)
    expect(result.entry).toBe('main.bas')
    expect(result.entryKind).toBe('basic')
    expect(result.actions.entry).toBe('adopted')
    expect(result.actions.config).toBe('created')
    expect(readFileSync(join(project, 'main.bas'), 'utf8')).toContain('PRINT')
    expect(((await readConfig(project)) as { toolchain: string }).toolchain).toBe('64tass')
    expect(result.toolchain.petcatRequired).toBe(true)
    expect(result.toolchain.petcatPath).toBeTruthy()
  })

  test('rejects an invalid existing config and --force replaces it', async () => {
    const { deps } = makeHarness()
    const project = join(root, 'broken')
    mkdirSync(project, { recursive: true })
    writeFileSync(join(project, 'commodore-studio.json'), '{broken')
    writeFileSync(join(project, 'main.asm'), '; old\n')
    await expect(runInit(options(project), deps)).rejects.toThrow(/commodore-studio\.json/)
    expect(readFileSync(join(project, 'commodore-studio.json'), 'utf8')).toBe('{broken')

    const forced = await runInit(options(project, { force: true, machine: 'c64' }), deps)
    expect(forced.actions.config).toBe('overwritten')
    expect(forced.actions.entry).toBe('overwritten')
    expect(projectConfigSchema.safeParse(await readConfig(project)).success).toBe(true)
    expect(readFileSync(join(project, 'main.asm'), 'utf8')).toContain('* = $0801')
  })

  test('--force overwrites an existing valid config and generated main.asm', async () => {
    const { deps } = makeHarness()
    const project = join(root, 'forced')
    mkdirSync(project, { recursive: true })
    writeFileSync(
      join(project, 'commodore-studio.json'),
      JSON.stringify({ schemaVersion: 1, name: 'old', machine: 'vic20', toolchain: '64tass' })
    )
    writeFileSync(join(project, 'main.asm'), '; old asm\n')
    const result = await runInit(
      options(project, { force: true, machine: 'c64', machineExplicit: true }),
      deps
    )
    expect(result.actions.config).toBe('overwritten')
    expect(result.actions.entry).toBe('overwritten')
    expect(((await readConfig(project)) as { machine: string }).machine).toBe('c64')
    expect(readFileSync(join(project, 'main.asm'), 'utf8')).toContain('* = $0801')
  })

  test('detects machine from an existing assembly stub', async () => {
    const { deps } = makeHarness()
    const project = join(root, 'detect')
    mkdirSync(project, { recursive: true })
    writeFileSync(join(project, 'main.asm'), '* = $1c01\nmain:\n        rts\n')
    const result = await runInit(options(project), deps)
    expect(result.machine).toBe('c128')
    expect(((await readConfig(project)) as { machine: string }).machine).toBe('c128')
  })

  test('validates --entry and adopts an existing confined entry', async () => {
    const { deps } = makeHarness()
    const project = join(root, 'entry')
    mkdirSync(join(project, 'src'), { recursive: true })
    writeFileSync(join(project, 'src', 'game.asm'), '* = $0801\nmain:\n rts\n')

    await expect(runInit(options(project, { entry: 'missing.asm' }), deps)).rejects.toThrow(
      /does not exist/
    )
    await expect(runInit(options(project, { entry: '../escape.asm' }), deps)).rejects.toThrow(
      /outside|confined/i
    )
    await expect(runInit(options(project, { entry: 'src/game.txt' }), deps)).rejects.toThrow(
      /\.asm|\.bas/
    )

    const result = await runInit(options(project, { entry: 'src/game.asm' }), deps)
    expect(result.entry).toBe('src/game.asm')
    expect(result.actions.entry).toBe('adopted')
    expect(result.actions.config).toBe('created')
    expect(readFileSync(join(project, 'src', 'game.asm'), 'utf8')).toContain('rts')
  })

  test('rejects --entry through a symlinked parent and auto-detected symlink entries', async () => {
    const { deps } = makeHarness()
    const project = join(root, 'symlink-entry-project')
    const outside = join(root, 'outside-entry')
    mkdirSync(join(project, 'src'), { recursive: true })
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, 'game.asm'), '* = $0801\nmain:\n        rts\n')
    symlinkSync(outside, join(project, 'linkdir'), 'dir')

    await expect(runInit(options(project, { entry: 'linkdir/game.asm' }), deps)).rejects.toThrow(
      /symlink|confined|outside/i
    )
    expect(existsSync(join(outside, 'game.asm'))).toBe(true)

    writeFileSync(join(project, 'src', 'game.asm'), '* = $0801\nmain:\n        rts\n')
    const ok = await runInit(options(project, { entry: 'src/game.asm' }), deps)
    expect(ok.entry).toBe('src/game.asm')
    expect(ok.actions.entry).toBe('adopted')

    const mainLinkProject = join(root, 'main-link-project')
    mkdirSync(mainLinkProject, { recursive: true })
    symlinkSync(join(outside, 'game.asm'), join(mainLinkProject, 'main.asm'))
    await expect(runInit(options(mainLinkProject), deps)).rejects.toThrow(/symlink|confined/i)
    expect(readFileSync(join(outside, 'game.asm'), 'utf8')).toContain('rts')

    const sourceLinkProject = join(root, 'source-link-project')
    mkdirSync(sourceLinkProject, { recursive: true })
    symlinkSync(join(outside, 'game.asm'), join(sourceLinkProject, 'game.asm'))
    await expect(runInit(options(sourceLinkProject), deps)).rejects.toThrow(/symlink|confined/i)

    const normalProject = join(root, 'normal-source-project')
    mkdirSync(normalProject, { recursive: true })
    writeFileSync(join(normalProject, 'game.asm'), '* = $0801\nmain:\n        rts\n')
    const auto = await runInit(options(normalProject), deps)
    expect(auto.entry).toBe('game.asm')
    expect(auto.actions.entry).toBe('adopted')
  })
})

describe('toolchain verification', () => {
  test('verifies x64sc >= 3.6, recommends 3.9, and checks 64tass and ROMs', async () => {
    const { deps, calls, toolchain } = makeHarness()
    const project = join(root, 'project')
    const result = await runInit(options(project), deps)
    expect(result.toolchain.source).toBe('path')
    expect(result.toolchain.viceVersion).toBe('3.9')
    expect(result.toolchain.viceRecommended).toBe(true)
    expect(result.toolchain.tassPath).toBe(toolchain.tassPath)
    expect(result.toolchain.roms.ready).toBe(true)
    expect(calls.applyEnv).toHaveBeenCalledWith(toolchain)
    expect(result.warnings).toEqual([])

    const old = makeHarness({}, { viceVersion: '3.5' })
    await expect(runInit(options(join(root, 'old')), old.deps)).rejects.toThrow(/VICE >= 3\.6/)
    const recommended = makeHarness({}, { viceVersion: '3.7' })
    const warnResult = await runInit(options(join(root, 'warn')), recommended.deps)
    expect(warnResult.toolchain.viceRecommended).toBe(false)
    expect(warnResult.warnings.join('\n')).toMatch(/3\.9/)
  })

  test('fails when 64tass, petcat (BASIC) or ROM data is missing', async () => {
    const missingTass = makeHarness()
    rmSync(missingTass.toolchain.tassPath)
    await expect(runInit(options(join(root, 'no-tass')), missingTass.deps)).rejects.toThrow(
      /64tass/
    )

    const missingPetcat = makeHarness({ findPetcat: vi.fn(() => null) })
    const basicProject = join(root, 'no-petcat-basic')
    mkdirSync(basicProject, { recursive: true })
    writeFileSync(join(basicProject, 'main.bas'), '10 PRINT "HI"\n')
    await expect(runInit(options(basicProject), missingPetcat.deps)).rejects.toThrow(/petcat/)

    const noRomsEnv = createEnv()
    rmSync(join(noRomsEnv.XDG_DATA_HOME as string, 'vice'), { recursive: true, force: true })
    const missingRoms = makeHarness({}, { env: noRomsEnv })
    await expect(runInit(options(join(root, 'no-roms')), missingRoms.deps)).rejects.toThrow(/ROM/i)
  })

  test('detect-only strategies skip downloads and report guidance', async () => {
    const brokenResolve = vi.fn(() => {
      throw new Error(
        'No Commodore toolchain found; pass --toolchain, set COMMODORE_MCP_TOOLCHAIN, or run "commodore-mcp toolchain install".'
      )
    })
    const pathHarness = makeHarness({ resolveToolchain: brokenResolve })
    await expect(
      runInit(options(join(root, 'path-missing'), { toolchain: 'path' }), pathHarness.deps)
    ).rejects.toThrow(/toolchain/)
    expect(pathHarness.calls.install).not.toHaveBeenCalled()

    const noInstall = makeHarness({ resolveToolchain: brokenResolve })
    await expect(
      runInit(options(join(root, 'no-install'), { noInstall: true }), noInstall.deps)
    ).rejects.toThrow(/--no-install|toolchain/)
    expect(noInstall.calls.install).not.toHaveBeenCalled()
  })

  test('auto/download installs with pinned verification when missing', async () => {
    const brokenResolve = vi.fn(() => {
      throw new Error('No Commodore toolchain found.')
    })
    const { deps, calls, env } = makeHarness({ resolveToolchain: brokenResolve })
    const result = await runInit(options(join(root, 'download'), { toolchain: 'download' }), deps)
    expect(calls.install).toHaveBeenCalledTimes(1)
    expect(calls.install).toHaveBeenCalledWith(
      expect.objectContaining({
        cacheDir: join(env.XDG_CACHE_HOME as string, 'commodore-mcp', 'toolchain', TOOLCHAIN_VERSION)
      })
    )
    expect(result.toolchain.downloaded).toBe(true)
    expect(result.toolchain.checksumVerified).toBe(true)
  })

  test('unsupported download platform and checksum failures are actionable', async () => {
    const brokenResolve = vi.fn(() => {
      throw new Error('No Commodore toolchain found.')
    })
    const win = makeHarness({ resolveToolchain: brokenResolve }, { platform: 'win32' })
    await expect(runInit(options(join(root, 'win-missing')), win.deps)).rejects.toThrow(
      /Linux and macOS|--toolchain/
    )
    expect(win.calls.install).not.toHaveBeenCalled()

    const checksum = makeHarness({
      resolveToolchain: brokenResolve,
      installToolchain: vi.fn(async () => {
        throw new Error('Toolchain archive checksum does not match the published sha256.')
      })
    })
    await expect(runInit(options(join(root, 'checksum')), checksum.deps)).rejects.toThrow(
      /checksum/i
    )
  })
})

describe('client configuration', () => {
  test('prints MCP config by default without writing client files', async () => {
    const { deps, env } = makeHarness()
    const project = join(root, 'project')
    const result = await runInit(options(project), deps)
    expect(result.client).toBe('none')
    expect(result.clientConfig).toBeUndefined()
    expect(result.mcpConfig).toMatchObject({
      mcpServers: {
        'commodore-mcp': {
          command: 'commodore-mcp',
          args: ['--project', project, '--full']
        }
      }
    })
    expect(result.nextSteps.length).toBeGreaterThan(0)
    expect(result.nextSteps.join('\n')).toContain(project)
    expect(existsSync(join(env.HOME as string, '.config'))).toBe(false)
    expect(existsSync(join(env.XDG_CACHE_HOME as string, 'opencode'))).toBe(false)
  })

  test('client snippets are available for all requested clients', () => {
    const project = '/tmp/proj'
    expect(buildClientSnippet('claude', project).snippet).toMatchObject({
      mcpServers: { 'commodore-mcp': { command: 'commodore-mcp' } }
    })
    expect(buildClientSnippet('opencode', project).snippet).toMatchObject({
      mcp: {
        'commodore-mcp': {
          type: 'local',
          command: ['commodore-mcp', '--project', project, '--full']
        }
      }
    })
    expect(buildClientSnippet('codex', project).rendered).toContain(
      '[mcp_servers.commodore-mcp]'
    )
  })

  test('opt-in write merges JSON, preserves unrelated keys, and backs up existing file', async () => {
    const { deps } = makeHarness()
    const project = join(root, 'project')
    const configPath = join(root, 'client', 'config.json')
    mkdirSync(join(root, 'client'), { recursive: true })
    const original =
      JSON.stringify(
        {
          theme: 'dark',
          mcpServers: { other: { command: 'other-server', args: [] } }
        },
        null,
        2
      ) + '\n'
    writeFileSync(configPath, original)

    const result = await runInit(
      options(project, {
        client: 'claude',
        writeClientConfig: configPath
      }),
      deps
    )
    const parsed = JSON.parse(readFileSync(configPath, 'utf8'))
    expect(parsed.theme).toBe('dark')
    expect(parsed.mcpServers.other).toEqual({ command: 'other-server', args: [] })
    expect(parsed.mcpServers['commodore-mcp']).toMatchObject({
      command: 'commodore-mcp',
      args: ['--project', project, '--full']
    })
    expect(readFileSync(`${configPath}.bak`, 'utf8')).toBe(original)
    expect(result.clientConfig).toMatchObject({
      path: configPath,
      action: 'merged',
      backupPath: `${configPath}.bak`
    })
  })

  test('merges valid Unicode JSON with CRLF and preserves exact backup bytes', async () => {
    const { deps } = makeHarness()
    const project = join(root, 'json-unicode-project')
    const configPath = join(root, 'json-unicode.json')
    const original =
      '{\r\n' +
      '  "theme": "café 😀 日本語",\r\n' +
      '  "escaped": "\\ud83d\\ude00",\r\n' +
      '  "mcp": {\r\n' +
      '    "other": { "type": "local", "command": ["other"] }\r\n' +
      '  }\r\n' +
      '}\r\n'
    const originalBytes = Buffer.from(original, 'utf8')
    writeFileSync(configPath, originalBytes)
    const result = await runInit(
      options(project, { client: 'opencode', writeClientConfig: configPath }),
      deps
    )
    const next = readFileSync(configPath, 'utf8')
    const parsed = JSON.parse(next)
    expect(parsed.theme).toBe('café 😀 日本語')
    expect(parsed.escaped).toBe('😀')
    expect(parsed.mcp.other).toEqual({ type: 'local', command: ['other'] })
    expect(parsed.mcp['commodore-mcp']).toMatchObject({
      type: 'local',
      command: ['commodore-mcp', '--project', project, '--full']
    })
    expect(readFileSync(`${configPath}.bak`).equals(originalBytes)).toBe(true)
    expect(result.clientConfig).toMatchObject({
      path: configPath,
      action: 'merged',
      backupPath: `${configPath}.bak`
    })
  })

  test('creates a new client config and supports default client path', async () => {
    const xdgConfig = join(root, 'xdg-config')
    const env = createEnv()
    const { deps } = makeHarness({}, { env: { ...env, XDG_CONFIG_HOME: xdgConfig } })
    const project = join(root, 'project')
    const result = await runInit(
      options(project, { client: 'opencode', writeClientConfig: true }),
      deps
    )
    const expectedPath = join(xdgConfig, 'opencode', 'opencode.json')
    expect(result.clientConfig).toMatchObject({
      path: expectedPath,
      action: 'created'
    })
    expect(existsSync(expectedPath)).toBe(true)
    const parsed = JSON.parse(readFileSync(expectedPath, 'utf8'))
    expect(parsed.mcp['commodore-mcp'].command).toEqual([
      'commodore-mcp',
      '--project',
      project,
      '--full'
    ])
    expect(result.clientConfig && 'backupPath' in result.clientConfig).toBe(false)
  })

  test('refuses conflicting client server entry unless --force and backs up', async () => {
    const { deps } = makeHarness()
    const project = join(root, 'project')
    const configPath = join(root, 'config.json')
    const original =
      JSON.stringify(
        {
          mcpServers: {
            'commodore-mcp': { command: 'old-command', args: ['x'] },
            other: { command: 'other' }
          },
          unrelated: true
        },
        null,
        2
      ) + '\n'
    writeFileSync(configPath, original)

    await expect(
      runInit(options(project, { client: 'claude', writeClientConfig: configPath }), deps)
    ).rejects.toThrow(/--force/)
    expect(readFileSync(configPath, 'utf8')).toBe(original)
    expect(existsSync(`${configPath}.bak`)).toBe(false)

    const forced = await runInit(
      options(project, { client: 'claude', writeClientConfig: configPath, force: true }),
      deps
    )
    const parsed = JSON.parse(readFileSync(configPath, 'utf8'))
    expect(parsed.unrelated).toBe(true)
    expect(parsed.mcpServers.other).toEqual({ command: 'other' })
    expect(parsed.mcpServers['commodore-mcp'].command).toBe('commodore-mcp')
    expect(readFileSync(`${configPath}.bak`, 'utf8')).toBe(original)
    expect(forced.clientConfig?.action).not.toBe('created')
  })

  test.each([
    [
      'invalid byte in JSON string value',
      Buffer.concat([
        Buffer.from('{"theme":"a'),
        Buffer.from([0xff]),
        Buffer.from('b","mcp":{}}\n')
      ])
    ],
    [
      'invalid byte in JSON key',
      Buffer.concat([Buffer.from('{"a'), Buffer.from([0xff]), Buffer.from('b":1,"mcp":{}}\n')])
    ]
  ])(
    'rejects invalid UTF-8 JSON configs (%s) before backup or mutation',
    async (name, originalBytes) => {
      const { deps } = makeHarness()
      const slug = name.replace(/[^a-z0-9]+/gi, '-')
      const project = join(root, `json-invalid-unit-project-${slug}`)
      const configPath = join(root, `json-invalid-unit-${slug}.json`)
      writeFileSync(configPath, originalBytes)
      await expect(
        runInit(
          options(project, {
            client: 'claude',
            writeClientConfig: configPath,
            force: true
          }),
          deps
        )
      ).rejects.toThrow(/not valid JSON.*not valid UTF-8/i)
      expect(readFileSync(configPath).equals(originalBytes)).toBe(true)
      expect(existsSync(`${configPath}.bak`)).toBe(false)
      expect(existsSync(project)).toBe(false)
    }
  )

  test('rejects existing JSON with a UTF-8 BOM just as JSON.parse does', async () => {
    const { deps } = makeHarness()
    const project = join(root, 'json-bom-project')
    const configPath = join(root, 'json-bom.json')
    const originalBytes = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from('{"mcp":{}}\n')
    ])
    writeFileSync(configPath, originalBytes)
    await expect(
      runInit(options(project, { client: 'claude', writeClientConfig: configPath }), deps)
    ).rejects.toThrow(/is not valid JSON; fix/)
    expect(readFileSync(configPath).equals(originalBytes)).toBe(true)
    expect(existsSync(`${configPath}.bak`)).toBe(false)
    expect(existsSync(project)).toBe(false)
  })

  test('rejects invalid configs, directories, symlinks and paths inside the project', async () => {
    const { deps } = makeHarness()
    const project = join(root, 'project')
    const invalid = join(root, 'invalid.json')
    writeFileSync(invalid, '{nope')
    await expect(
      runInit(options(project, { client: 'claude', writeClientConfig: invalid }), deps)
    ).rejects.toThrow(/not valid JSON/)

    const dirPath = join(root, 'adir')
    mkdirSync(dirPath)
    await expect(
      runInit(options(project, { client: 'claude', writeClientConfig: dirPath }), deps)
    ).rejects.toThrow(/directory|file/i)

    const link = join(root, 'link.json')
    symlinkSync(invalid, link)
    await expect(
      runInit(options(project, { client: 'claude', writeClientConfig: link }), deps)
    ).rejects.toThrow(/symlink|confined/i)

    await expect(
      runInit(
        options(project, { client: 'claude', writeClientConfig: join(project, 'client.json') }),
        deps
      )
    ).rejects.toThrow(/outside the project|confined/i)

    await expect(
      runInit(options(project, { client: 'claude', writeClientConfig: 'relative.json' }), deps)
    ).rejects.toThrow(/absolute/i)

    await expect(
      runInit(
        options(project, { client: 'none', writeClientConfig: join(root, 'x.json'), yes: true }),
        deps
      )
    ).rejects.toThrow(/--client/)
  })

  test('rejects client config targets under symlinked parents (existing and nonexistent) without backup', async () => {
    const { deps } = makeHarness()
    const project = join(root, 'symlink-config-project')
    mkdirSync(project, { recursive: true })
    const alias = join(root, 'alias-project')
    symlinkSync(project, alias, 'dir')
    const existing = join(project, 'client.json')
    const original = '{"theme":"dark"}\n'
    writeFileSync(existing, original)

    await expect(
      runInit(
        options(project, { client: 'claude', writeClientConfig: join(alias, 'client.json') }),
        deps
      )
    ).rejects.toThrow(/symlink|confined|inside the project/i)
    expect(readFileSync(existing, 'utf8')).toBe(original)
    expect(existsSync(`${existing}.bak`)).toBe(false)

    await expect(
      runInit(
        options(project, { client: 'claude', writeClientConfig: join(alias, 'new.json') }),
        deps
      )
    ).rejects.toThrow(/symlink|confined|inside the project/i)
    expect(existsSync(join(project, 'new.json'))).toBe(false)
    expect(existsSync(`${join(project, 'new.json')}.bak`)).toBe(false)

    const outside = join(root, 'outside-config-dir')
    mkdirSync(outside, { recursive: true })
    const outsideAlias = join(root, 'link-to-outside')
    symlinkSync(outside, outsideAlias, 'dir')
    await expect(
      runInit(
        options(project, { client: 'claude', writeClientConfig: join(outsideAlias, 'new.json') }),
        deps
      )
    ).rejects.toThrow(/symlink|confined/i)
    expect(existsSync(join(outside, 'new.json'))).toBe(false)
  })

  test('rejects malformed Codex TOML before backup or mutation', async () => {
    const { deps } = makeHarness()
    const project = join(root, 'toml-malformed-project')
    const configPath = join(root, 'codex-malformed.toml')
    const original = 'model = "gpt"\n[mcp_servers.commodore-mcp\ncommand = "old"\n'
    writeFileSync(configPath, original)

    await expect(
      runInit(options(project, { client: 'codex', writeClientConfig: configPath }), deps)
    ).rejects.toThrow(/TOML/i)
    expect(readFileSync(configPath, 'utf8')).toBe(original)
    expect(existsSync(`${configPath}.bak`)).toBe(false)
    expect(existsSync(project)).toBe(false)

    const badStringPath = join(root, 'codex-bad-string.toml')
    const badString = 'model = "unterminated\n'
    writeFileSync(badStringPath, badString)
    await expect(
      runInit(options(project, { client: 'codex', writeClientConfig: badStringPath }), deps)
    ).rejects.toThrow(/TOML/i)
    expect(readFileSync(badStringPath, 'utf8')).toBe(badString)
    expect(existsSync(`${badStringPath}.bak`)).toBe(false)
  })

  test.each([
    [
      'dotted key extending header-defined table',
      '[mcp_servers.other]\ncommand = "npx"\n[mcp_servers]\nother.args = ["-y"]\n'
    ],
    [
      'header redefining dotted-defined table',
      '[fruit]\napple.color = "red"\n[fruit.apple]\ntaste = "sweet"\n'
    ],
    ['control character in comment', 'model = "gpt"\n# bad \u000c\n'],
    ['leap second in date-time', 'when = 2023-01-01T12:00:60Z\n'],
    ['leap second in local time', 'when = 12:00:60\n'],
    ['year 0000 in date', 'when = 0000-01-01\n']
  ])('rejects malformed Codex TOML (%s) with exit 1 and no mutation', async (name, original) => {
    const { deps } = makeHarness()
    const project = join(root, `toml-malformed-${name.replace(/[^a-z0-9]+/gi, '-')}`)
    const configPath = join(root, 'codex-malformed.toml')
    const originalBytes = Buffer.from(original, 'utf8')
    writeFileSync(configPath, originalBytes)
    let stdout = ''
    let stderr = ''
    const code = await runInitCommand(
      options(project, { client: 'codex', writeClientConfig: configPath, json: true }),
      {
        stdout: (text) => {
          stdout += text
        },
        stderr: (text) => {
          stderr += text
        }
      },
      deps
    )
    expect(code).toBe(1)
    const parsed = JSON.parse(stdout) as Record<string, unknown>
    expect(parsed).toMatchObject({ schemaVersion: 1, command: 'init', ok: false })
    expect(String(parsed.error)).toMatch(/not valid TOML/i)
    expect(stdout).toBe(`${JSON.stringify(parsed, null, 2)}\n`)
    expect(stderr).toBe(`${String(parsed.error)}\n`)
    expect(readFileSync(configPath).equals(originalBytes)).toBe(true)
    expect(existsSync(`${configPath}.bak`)).toBe(false)
    expect(existsSync(project)).toBe(false)
  })

  test.each([
    [
      'invalid UTF-8 in comment',
      Buffer.concat([Buffer.from('# '), Buffer.from([0xff]), Buffer.from('\nmodel = "gpt"\n')]),
      false
    ],
    [
      'invalid UTF-8 in string',
      Buffer.concat([Buffer.from('model = "a'), Buffer.from([0xff]), Buffer.from('b"\n')]),
      true
    ],
    [
      'UTF-8 encoded surrogate in comment',
      Buffer.concat([
        Buffer.from('# '),
        Buffer.from([0xed, 0xa0, 0x80]),
        Buffer.from('\nmodel = "gpt"\n')
      ]),
      false
    ],
    [
      'UTF-8 encoded surrogate in string',
      Buffer.concat([
        Buffer.from('model = "a'),
        Buffer.from([0xed, 0xa0, 0x80]),
        Buffer.from('b"\n')
      ]),
      true
    ]
  ])(
    'rejects invalid UTF-8 Codex TOML (%s) with exit 1 and no mutation',
    async (name, originalBytes, force) => {
      const { deps } = makeHarness()
      const project = join(root, `toml-invalid-utf8-${name.replace(/[^a-z0-9]+/gi, '-')}`)
      const configPath = join(root, 'codex-invalid-utf8.toml')
      writeFileSync(configPath, originalBytes)
      let stdout = ''
      let stderr = ''
      const code = await runInitCommand(
        options(project, {
          client: 'codex',
          writeClientConfig: configPath,
          json: true,
          force
        }),
        {
          stdout: (text) => {
            stdout += text
          },
          stderr: (text) => {
            stderr += text
          }
        },
        deps
      )
      expect(code).toBe(1)
      const parsed = JSON.parse(stdout) as Record<string, unknown>
      expect(parsed).toMatchObject({ schemaVersion: 1, command: 'init', ok: false })
      expect(String(parsed.error)).toMatch(/not valid TOML/i)
      expect(String(parsed.error)).toMatch(/UTF-8/i)
      expect(stdout).toBe(`${JSON.stringify(parsed, null, 2)}\n`)
      expect(stderr).toBe(`${String(parsed.error)}\n`)
      expect(readFileSync(configPath).equals(originalBytes)).toBe(true)
      expect(existsSync(`${configPath}.bak`)).toBe(false)
      expect(existsSync(project)).toBe(false)
    }
  )

  const invalidJsonUtf8Cases: Array<[string, Buffer]> = [
    [
      'invalid byte in JSON string value',
      Buffer.concat([
        Buffer.from('{"theme":"a'),
        Buffer.from([0xff]),
        Buffer.from('b","mcp":{}}\n')
      ])
    ],
    [
      'invalid byte in JSON key',
      Buffer.concat([Buffer.from('{"a'), Buffer.from([0xff]), Buffer.from('b":1,"mcp":{}}\n')])
    ],
    [
      'UTF-8 encoded surrogate in JSON string value',
      Buffer.concat([
        Buffer.from('{"theme":"a'),
        Buffer.from([0xed, 0xa0, 0x80]),
        Buffer.from('b","mcp":{}}\n')
      ])
    ],
    [
      'UTF-8 encoded surrogate in JSON key',
      Buffer.concat([
        Buffer.from('{"a'),
        Buffer.from([0xed, 0xa0, 0x80]),
        Buffer.from('b":1,"mcp":{}}\n')
      ])
    ],
    [
      'overlong encoding in JSON string value',
      Buffer.concat([
        Buffer.from('{"theme":"a'),
        Buffer.from([0xc0, 0xaf]),
        Buffer.from('b","mcp":{}}\n')
      ])
    ],
    [
      'truncated multibyte sequence in JSON string value',
      Buffer.concat([
        Buffer.from('{"theme":"a'),
        Buffer.from([0xe2, 0x82]),
        Buffer.from('","mcp":{}}\n')
      ])
    ],
    [
      'lone continuation byte in JSON key',
      Buffer.concat([Buffer.from('{"a'), Buffer.from([0x80]), Buffer.from('b":1,"mcp":{}}\n')])
    ]
  ]

  test.each(
    invalidJsonUtf8Cases.flatMap(([name, originalBytes]) =>
      [false, true].map(
        (force) => [`${name}${force ? ' with --force' : ''}`, originalBytes, force] as const
      )
    )
  )(
    'rejects invalid UTF-8 JSON (%s) with exit 1 and no mutation',
    async (name, originalBytes, force) => {
      const { deps } = makeHarness()
      const slug = name.replace(/[^a-z0-9]+/gi, '-')
      const project = join(root, `json-invalid-utf8-project-${slug}`)
      const configPath = join(root, `json-invalid-utf8-${slug}.json`)
      writeFileSync(configPath, originalBytes)
      let stdout = ''
      let stderr = ''
      const code = await runInitCommand(
        options(project, {
          client: 'opencode',
          writeClientConfig: configPath,
          json: true,
          force
        }),
        {
          stdout: (text) => {
            stdout += text
          },
          stderr: (text) => {
            stderr += text
          }
        },
        deps
      )
      expect(code).toBe(1)
      const parsed = JSON.parse(stdout) as Record<string, unknown>
      expect(parsed).toMatchObject({ schemaVersion: 1, command: 'init', ok: false })
      expect(String(parsed.error)).toMatch(/not valid JSON/i)
      expect(String(parsed.error)).toMatch(/not valid UTF-8/i)
      expect(stdout).toBe(`${JSON.stringify(parsed, null, 2)}\n`)
      expect(stderr).toBe(`${String(parsed.error)}\n`)
      expect(readFileSync(configPath).equals(originalBytes)).toBe(true)
      expect(existsSync(`${configPath}.bak`)).toBe(false)
      expect(existsSync(project)).toBe(false)
    }
  )

  test('merges valid array-of-tables dotted keys and preserves exact backup bytes', async () => {
    const { deps } = makeHarness()
    const project = join(root, 'toml-array-dotted-project')
    const configPath = join(root, 'codex-array-dotted.toml')
    const original = [
      '# café comment',
      'top.key = 1',
      'stamp = 2023-12-31T23:59:59Z',
      '',
      '[[arr]]',
      'a.b.c = 1',
      'a.b.d = 2',
      '',
      '[[arr]]',
      'a.b.c = 3',
      'a.b.d = 4',
      ''
    ].join('\n')
    const originalBytes = Buffer.from(original, 'utf8')
    writeFileSync(configPath, originalBytes)
    const result = await runInit(
      options(project, { client: 'codex', writeClientConfig: configPath }),
      deps
    )
    const next = readFileSync(configPath, 'utf8')
    const parsed = parseToml(next)
    expect(parsed.top).toEqual({ key: 1 })
    expect(parsed.arr).toEqual([{ a: { b: { c: 1, d: 2 } } }, { a: { b: { c: 3, d: 4 } } }])
    expect(parsed.mcp_servers['commodore-mcp']).toMatchObject({
      command: 'commodore-mcp',
      args: ['--project', project, '--full']
    })
    expect(next).toContain('# café comment')
    expect(readFileSync(`${configPath}.bak`).equals(originalBytes)).toBe(true)
    expect(result.clientConfig?.action).toBe('merged')
  })

  test('detects inline Codex TOML entries, requires --force and preserves unrelated content', async () => {
    const { deps } = makeHarness()
    const project = join(root, 'toml-inline-project')
    const configPath = join(root, 'codex-inline.toml')
    const original = [
      '# user comment',
      'model = "gpt-5"',
      '',
      '[mcp_servers]',
      'other = { command = "other", args = ["-x"] }',
      'commodore-mcp = { command = "old", args = ["x"] }',
      ''
    ].join('\n')
    writeFileSync(configPath, original)

    await expect(
      runInit(options(project, { client: 'codex', writeClientConfig: configPath }), deps)
    ).rejects.toThrow(/--force/)
    expect(readFileSync(configPath, 'utf8')).toBe(original)
    expect(existsSync(`${configPath}.bak`)).toBe(false)

    const forced = await runInit(
      options(project, { client: 'codex', writeClientConfig: configPath, force: true }),
      deps
    )
    const next = readFileSync(configPath, 'utf8')
    const parsed = parseToml(next)
    expect(parsed.model).toBe('gpt-5')
    expect(parsed.mcp_servers.other).toEqual({ command: 'other', args: ['-x'] })
    expect(parsed.mcp_servers['commodore-mcp']).toMatchObject({
      command: 'commodore-mcp',
      args: ['--project', project, '--full']
    })
    expect(next).toContain('# user comment')
    expect(next).not.toContain('command = "old"')
    expect(readFileSync(`${configPath}.bak`, 'utf8')).toBe(original)
    expect(forced.clientConfig?.action).toBe('updated')
  })

  test('detects dotted and table Codex TOML entries and requires --force', async () => {
    const { deps } = makeHarness()
    const dottedProject = join(root, 'toml-dotted-project')
    const dottedPath = join(root, 'codex-dotted.toml')
    const dottedOriginal =
      'model = "gpt"\n\nmcp_servers.commodore-mcp.command = "old"\n' +
      'mcp_servers.commodore-mcp.args = ["x"]\n'
    writeFileSync(dottedPath, dottedOriginal)
    await expect(
      runInit(options(dottedProject, { client: 'codex', writeClientConfig: dottedPath }), deps)
    ).rejects.toThrow(/--force/)
    expect(readFileSync(dottedPath, 'utf8')).toBe(dottedOriginal)
    expect(existsSync(`${dottedPath}.bak`)).toBe(false)

    await runInit(
      options(dottedProject, {
        client: 'codex',
        writeClientConfig: dottedPath,
        force: true
      }),
      deps
    )
    const dottedNext = readFileSync(dottedPath, 'utf8')
    const parsedDotted = parseToml(dottedNext)
    expect(parsedDotted.model).toBe('gpt')
    expect(parsedDotted.mcp_servers['commodore-mcp']).toMatchObject({
      command: 'commodore-mcp',
      args: ['--project', dottedProject, '--full']
    })
    expect(dottedNext).not.toContain('command = "old"')
    expect(readFileSync(`${dottedPath}.bak`, 'utf8')).toBe(dottedOriginal)

    const headerProject = join(root, 'toml-header-project')
    const headerPath = join(root, 'codex-header.toml')
    const headerOriginal =
      'model = "gpt"\n\n[mcp_servers."commodore-mcp"]\ncommand = "old"\nargs = ["x"]\n\n' +
      '[other]\nkeep = true\n'
    writeFileSync(headerPath, headerOriginal)
    await expect(
      runInit(options(headerProject, { client: 'codex', writeClientConfig: headerPath }), deps)
    ).rejects.toThrow(/--force/)
    expect(readFileSync(headerPath, 'utf8')).toBe(headerOriginal)
    expect(existsSync(`${headerPath}.bak`)).toBe(false)

    await runInit(
      options(headerProject, {
        client: 'codex',
        writeClientConfig: headerPath,
        force: true
      }),
      deps
    )
    const headerNext = readFileSync(headerPath, 'utf8')
    const parsedHeader = parseToml(headerNext)
    expect(parsedHeader.other.keep).toBe(true)
    expect(parsedHeader.mcp_servers['commodore-mcp']).toMatchObject({
      command: 'commodore-mcp',
      args: ['--project', headerProject, '--full']
    })
    expect(readFileSync(`${headerPath}.bak`, 'utf8')).toBe(headerOriginal)
  })

  test('appends a new Codex TOML entry while preserving unrelated keys and comments', async () => {
    const { deps } = makeHarness()
    const project = join(root, 'toml-append-project')
    const configPath = join(root, 'codex-append.toml')
    const original =
      '# header comment\nmodel = "gpt-5"\nboards = ["a", "b"]\n\n[mcp_servers]\n' +
      'other = { command = "other" }\n\n[projects."/tmp/x"]\ntrust_level = "trusted"\n'
    writeFileSync(configPath, original)

    const result = await runInit(
      options(project, { client: 'codex', writeClientConfig: configPath }),
      deps
    )
    const next = readFileSync(configPath, 'utf8')
    const parsed = parseToml(next)
    expect(parsed.model).toBe('gpt-5')
    expect(parsed.boards).toEqual(['a', 'b'])
    expect(parsed.mcp_servers.other).toEqual({ command: 'other' })
    expect(parsed.mcp_servers['commodore-mcp']).toMatchObject({
      command: 'commodore-mcp',
      args: ['--project', project, '--full']
    })
    expect(parsed.projects['/tmp/x'].trust_level).toBe('trusted')
    expect(next).toContain('# header comment')
    expect(readFileSync(`${configPath}.bak`, 'utf8')).toBe(original)
    expect(result.clientConfig?.action).toBe('merged')

    const rerun = await runInit(
      options(project, { client: 'codex', writeClientConfig: configPath }),
      deps
    )
    expect(rerun.clientConfig?.action).toBe('unchanged')
    expect(readFileSync(configPath, 'utf8')).toBe(next)
  })

  test('merges root inline mcp_servers TOML tables as valid TOML', async () => {
    const { deps } = makeHarness()
    const project = join(root, 'toml-root-inline-project')
    const configPath = join(root, 'codex-root-inline.toml')
    const original = 'model = "gpt"\nmcp_servers = { other = { command = "other" } }\n'
    writeFileSync(configPath, original)
    await runInit(options(project, { client: 'codex', writeClientConfig: configPath }), deps)
    const next = readFileSync(configPath, 'utf8')
    const parsed = parseToml(next)
    expect(parsed.mcp_servers.other).toEqual({ command: 'other' })
    expect(parsed.mcp_servers['commodore-mcp']).toMatchObject({
      command: 'commodore-mcp'
    })
    expect(readFileSync(`${configPath}.bak`, 'utf8')).toBe(original)

    const replacePath = join(root, 'codex-root-inline-replace.toml')
    const replaceOriginal =
      'model = "gpt"\nmcp_servers = { other = { command = "other" }, ' +
      'commodore-mcp = { command = "old" } }\n'
    writeFileSync(replacePath, replaceOriginal)
    const replaceProject = join(root, 'toml-root-inline-replace')
    await expect(
      runInit(options(replaceProject, { client: 'codex', writeClientConfig: replacePath }), deps)
    ).rejects.toThrow(/--force/)
    await runInit(
      options(replaceProject, { client: 'codex', writeClientConfig: replacePath, force: true }),
      deps
    )
    const replaced = readFileSync(replacePath, 'utf8')
    const parsedReplaced = parseToml(replaced)
    expect(parsedReplaced.mcp_servers.other).toEqual({ command: 'other' })
    expect(parsedReplaced.mcp_servers['commodore-mcp']).toMatchObject({
      command: 'commodore-mcp',
      args: ['--project', replaceProject, '--full']
    })
    expect(replaced).not.toContain('command = "old"')
  })

  test('does not treat a legacy server key as the commodore-mcp entry', () => {
    const project = '/tmp/proj'
    const legacyKey = ['commodore', 'studio'].join('-')
    const snippet = buildClientSnippet('claude', project)
    const existing = JSON.stringify({
      mcpServers: { [legacyKey]: { command: 'legacy-server', args: [] } }
    })
    const merged = mergeClientConfigText(existing, snippet)
    expect(merged.changed).toBe(true)
    expect(merged.existingEntry).toBe(false)
    const parsed = JSON.parse(merged.text)
    expect(parsed.mcpServers[legacyKey]).toEqual({ command: 'legacy-server', args: [] })
    expect(parsed.mcpServers['commodore-mcp']).toMatchObject({
      command: 'commodore-mcp',
      args: ['--project', project, '--full']
    })
  })

  test('mergeClientConfigText is deterministic and idempotent', () => {
    const snippet = buildClientSnippet('claude', '/tmp/proj')
    const first = mergeClientConfigText(null, snippet)
    expect(first.changed).toBe(true)
    const second = mergeClientConfigText(first.text, snippet)
    expect(second.changed).toBe(false)
    expect(second.existingEntry).toBe(true)
    expect(JSON.parse(second.text).mcpServers['commodore-mcp'].args).toEqual([
      '--project',
      '/tmp/proj',
      '--full'
    ])
  })
})

describe('smoke test and build behavior', () => {
  test('does not build by default and builds only with --smoke', async () => {
    const normal = makeHarness()
    const plainProject = join(root, 'plain')
    await runInit(options(plainProject), normal.deps)
    expect(normal.calls.buildProject).not.toHaveBeenCalled()
    expect(normal.calls.smoke).not.toHaveBeenCalled()
    expect(existsSync(join(plainProject, 'build'))).toBe(false)

    const smoke = makeHarness()
    const smokeProject = join(root, 'smoked')
    const result = await runInit(options(smokeProject, { smoke: true }), smoke.deps)
    expect(smoke.calls.buildProject).toHaveBeenCalledTimes(1)
    expect(smoke.calls.buildProject.mock.calls[0][0]).toMatchObject({
      projectDir: smokeProject,
      machine: 'c64',
      toolchain: '64tass'
    })
    expect(smoke.calls.smoke).toHaveBeenCalledTimes(1)
    expect(result.build).toMatchObject({ ran: true, ok: true })
    expect(result.smoke).toMatchObject({ ran: true, ok: true, binaryMonitor: true })
    expect(result.smoke.durationMs).toBe(12)
    expect(existsSync(join(smokeProject, 'build'))).toBe(true)
  })

  test('build failure skips VICE and does not leak temp files', async () => {
    const runSmoke = vi.fn()
    const { deps } = makeHarness({
      buildProject: vi.fn(async () => ({
        ok: false,
        problems: [
          {
            severity: 'error' as const,
            file: 'main.asm',
            line: 1,
            message: 'syntax error'
          }
        ],
        artifacts: {}
      })),
      runSmoke
    })
    await expect(runInit(options(join(root, 'build-fail'), { smoke: true }), deps)).rejects.toThrow(
      /build failed.*syntax error/i
    )
    expect(runSmoke).not.toHaveBeenCalled()
  })

  test('smoke failure cleans up the temporary session directory', async () => {
    let capturedTemp = ''
    const { deps } = makeHarness({
      runSmoke: vi.fn(async (smokeOptions: { tempDir: string }) => {
        capturedTemp = smokeOptions.tempDir
        writeFileSync(join(smokeOptions.tempDir, 'scratch'), 'x')
        throw new Error('monitor did not answer')
      })
    })
    await expect(runInit(options(join(root, 'smoke-fail'), { smoke: true }), deps)).rejects.toThrow(
      /smoke.*monitor did not answer/i
    )
    expect(capturedTemp).not.toBe('')
    expect(existsSync(capturedTemp)).toBe(false)
  })

  test('runViceSmoke queries VICE_INFO and kills the child on success or failure', async () => {
    type FakeChild = EventEmitter & {
      exitCode: number | null
      signalCode: NodeJS.Signals | null
      killed: boolean
      kill: ReturnType<typeof vi.fn>
    }
    const fakeChild = (): FakeChild => {
      const child = new EventEmitter() as FakeChild
      child.exitCode = null
      child.signalCode = null
      child.killed = false
      child.kill = vi.fn((signal: NodeJS.Signals) => {
        child.signalCode = signal
        queueMicrotask(() => child.emit('exit', null, signal))
        return true
      })
      return child
    }

    const okChild = fakeChild()
    const quitVice = vi.fn(async () => undefined)
    const spawnOk = vi.fn(async () => ({ child: okChild, port: 1234, env: {} }))
    const connectOk = vi.fn(async () => ({
      ping: vi.fn(async () => undefined),
      getViceInfo: vi.fn(async () => ({ version: [3, 9, 0, 0], revision: '0' })),
      quitVice
    }))
    const okResult = await runViceSmoke(
      {
        machine: 'c64',
        prgPath: join(root, 'main.prg'),
        tempDir: root,
        platform: 'linux',
        env: {}
      },
      {
        spawnVice: spawnOk as never,
        connect: connectOk as never
      }
    )
    expect(okResult).toMatchObject({
      ran: true,
      ok: true,
      viceVersion: '3.9.0',
      binaryMonitor: true
    })
    expect(quitVice).toHaveBeenCalledTimes(1)
    expect(okChild.kill).toHaveBeenCalled()

    const failChild = fakeChild()
    const spawnFail = vi.fn(async () => ({ child: failChild, port: 2345, env: {} }))
    const connectFail = vi.fn(async () => {
      throw new Error('connection refused')
    })
    await expect(
      runViceSmoke(
        {
          machine: 'c64',
          prgPath: join(root, 'main.prg'),
          tempDir: root,
          platform: 'linux',
          env: {}
        },
        {
          spawnVice: spawnFail as never,
          connect: connectFail as never
        }
      )
    ).rejects.toThrow(/smoke.*connection refused/i)
    expect(failChild.kill).toHaveBeenCalled()
  })

  test('clears smoke termination fallback timers when the child exits promptly', async () => {
    const child = new EventEmitter() as EventEmitter & {
      exitCode: number | null
      signalCode: NodeJS.Signals | null
      killed: boolean
      kill: ReturnType<typeof vi.fn>
    }
    child.exitCode = null
    child.signalCode = null
    child.killed = false
    child.kill = vi.fn((signal: NodeJS.Signals) => {
      child.signalCode = signal
      queueMicrotask(() => child.emit('exit', null, signal))
      return true
    })

    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout')
    try {
      await runViceSmoke(
        {
          machine: 'c64',
          prgPath: join(root, 'main.prg'),
          tempDir: root,
          platform: 'linux',
          env: {}
        },
        {
          spawnVice: vi.fn(async () => ({ child, port: 1234, env: {} })) as never,
          connect: vi.fn(async () => ({
            ping: vi.fn(async () => undefined),
            getViceInfo: vi.fn(async () => ({
              version: [3, 9, 0, 0] as [number, number, number, number],
              revision: '0'
            })),
            quitVice: vi.fn(async () => undefined)
          })) as never
        }
      )
      const handlesByDelay = new Map<number, unknown>()
      setTimeoutSpy.mock.calls.forEach((call, index) => {
        const delay = typeof call[1] === 'number' ? call[1] : undefined
        const result = setTimeoutSpy.mock.results[index]
        if (delay !== undefined && result?.type === 'return') {
          handlesByDelay.set(delay, result.value)
        }
      })
      expect(handlesByDelay.has(2000)).toBe(true)
      expect(handlesByDelay.has(5000)).toBe(true)
      expect(clearTimeoutSpy).toHaveBeenCalledWith(handlesByDelay.get(2000))
      expect(clearTimeoutSpy).toHaveBeenCalledWith(handlesByDelay.get(5000))
    } finally {
      setTimeoutSpy.mockRestore()
      clearTimeoutSpy.mockRestore()
    }
  })

  test('init installs signal handlers only for the duration of the run', async () => {
    const beforeInt = process.listenerCount('SIGINT')
    const beforeTerm = process.listenerCount('SIGTERM')
    const { deps } = makeHarness()
    await runInit(options(join(root, 'handlers-ok')), deps)
    expect(process.listenerCount('SIGINT')).toBe(beforeInt)
    expect(process.listenerCount('SIGTERM')).toBe(beforeTerm)

    await expect(
      runInit(options(join(root, 'handlers-fail'), { yes: false }), deps)
    ).rejects.toThrow(/--yes/)
    expect(process.listenerCount('SIGINT')).toBe(beforeInt)
    expect(process.listenerCount('SIGTERM')).toBe(beforeTerm)
  })

  test.each(['SIGINT', 'SIGTERM'] as const)(
    '%s during smoke terminates the child, removes the temp dir and re-raises',
    async (signal) => {
      class FakeSignalHost implements InitSignalHost {
        readonly listeners = new Map<NodeJS.Signals, Set<() => void>>()
        readonly reRaised: NodeJS.Signals[] = []

        on(target: NodeJS.Signals, listener: () => void): void {
          const set = this.listeners.get(target) ?? new Set<() => void>()
          set.add(listener)
          this.listeners.set(target, set)
        }

        off(target: NodeJS.Signals, listener: () => void): void {
          this.listeners.get(target)?.delete(listener)
        }

        reRaise(target: NodeJS.Signals): void {
          this.reRaised.push(target)
        }

        count(target: NodeJS.Signals): number {
          return this.listeners.get(target)?.size ?? 0
        }

        emit(target: NodeJS.Signals): void {
          for (const listener of [...(this.listeners.get(target) ?? [])]) listener()
        }
      }

      const host = new FakeSignalHost()
      const child = new EventEmitter() as EventEmitter & {
        exitCode: number | null
        signalCode: NodeJS.Signals | null
        killed: boolean
        kill: ReturnType<typeof vi.fn>
      }
      child.exitCode = null
      child.signalCode = null
      child.killed = false
      child.kill = vi.fn((sig: NodeJS.Signals) => {
        child.signalCode = sig
        queueMicrotask(() => child.emit('exit', null, sig))
        return true
      })

      let capturedTempDir = ''
      let signalStarted: (() => void) | undefined
      const started = new Promise<void>((resolveStarted) => {
        signalStarted = resolveStarted
      })
      const { deps } = makeHarness({
        runSmoke: vi.fn(async (smokeOptions, control) => {
          capturedTempDir = smokeOptions.tempDir
          writeFileSync(join(smokeOptions.tempDir, 'scratch'), 'x')
          control?.trackChild(child as never)
          signalStarted?.()
          await new Promise<void>((_resolveWait, rejectWait) => {
            const timer = setTimeout(() => rejectWait(new Error('signal cleanup timed out')), 200)
            child.once('exit', () => {
              clearTimeout(timer)
              rejectWait(new Error('smoke interrupted'))
            })
          })
          return {
            ran: true as const,
            ok: true,
            durationMs: 1,
            warnings: [] as string[]
          }
        })
      })
      let stdout = ''
      let stderr = ''
      const runPromise = runInitCommand(
        options(join(root, `signal-${signal}`), { smoke: true }),
        {
          stdout: (text) => {
            stdout += text
          },
          stderr: (text) => {
            stderr += text
          }
        },
        { ...deps, signalHost: host }
      )
      await started
      host.emit(signal)
      const code = await runPromise
      await vi.waitFor(() => {
        expect(host.reRaised).toContain(signal)
      })
      expect(code).toBe(1)
      expect(child.kill).toHaveBeenCalledWith('SIGTERM')
      expect(capturedTempDir).not.toBe('')
      expect(existsSync(capturedTempDir)).toBe(false)
      expect(host.count('SIGINT')).toBe(0)
      expect(host.count('SIGTERM')).toBe(0)
      void stdout
      void stderr
    }
  )
})

describe('JSON and human output', () => {
  test('JSON command output is stable, parseable and keeps diagnostics on stderr', async () => {
    const { deps } = makeHarness()
    const project = join(root, 'json-project')
    let stdout = ''
    let stderr = ''
    const code = await runInitCommand(
      options(project, { json: true }),
      {
        stdout: (text) => {
          stdout += text
        },
        stderr: (text) => {
          stderr += text
        }
      },
      deps
    )
    expect(code).toBe(0)
    const parsed = JSON.parse(stdout)
    expect(parsed).toMatchObject({
      schemaVersion: 1,
      command: 'init',
      ok: true,
      projectDir: project,
      machine: 'c64',
      entry: 'main.asm',
      client: 'none'
    })
    expect(parsed).toHaveProperty('toolchain')
    expect(parsed).toHaveProperty('actions')
    expect(parsed).toHaveProperty('mcpConfig')
    expect(parsed).toHaveProperty('nextSteps')
    expect(parsed).toHaveProperty('warnings')
    expect(parsed).toHaveProperty('smoke')
    expect(parsed).toHaveProperty('build')
    expect(parsed.clientConfig).toBeUndefined()
    expect(stdout).not.toContain('Next steps:')
    expect(stderr).toBe('')
  })

  test('JSON errors exit nonzero with machine-readable stdout and stderr diagnostic', async () => {
    const { deps } = makeHarness({ isTTY: false })
    let stdout = ''
    let stderr = ''
    const code = await runInitCommand(
      options(join(root, 'json-fail'), { yes: false, json: true }),
      {
        stdout: (text) => {
          stdout += text
        },
        stderr: (text) => {
          stderr += text
        }
      },
      deps
    )
    expect(code).toBe(1)
    const parsed = JSON.parse(stdout)
    expect(parsed).toMatchObject({ schemaVersion: 1, command: 'init', ok: false })
    expect(parsed.error).toMatch(/--yes/)
    expect(stderr).toMatch(/--yes/)
  })

  test('human output prints next steps, MCP config and client snippet', async () => {
    const { deps } = makeHarness()
    const project = join(root, 'human')
    const result = await runInit(options(project, { client: 'opencode' }), deps)
    const text = formatInitHuman(result)
    expect(text).toContain(project)
    expect(text).toContain('commodore-mcp')
    expect(text).toContain('--project')
    expect(text).toContain('--full')
    expect(text).toContain('mcp')
    expect(text).toMatch(/next steps/i)
    expect(text).toContain('main.asm')
  })
})
