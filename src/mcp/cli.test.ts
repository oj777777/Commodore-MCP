// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test } from 'vitest'
import type { ToolPermission } from '../core/shared/ai'
import { HELP_TEXT, parseArgs } from './cli'
import { SERVER_VERSION } from './version'

const PROJECT = '/tmp/project'

function permissions(...values: ToolPermission[]): ToolPermission[] {
  return [...values].sort()
}

describe('parseArgs', () => {
  test('defaults to serve with read-only permissions', () => {
    const options = parseArgs(['--project', PROJECT])
    expect(options).toMatchObject({
      command: 'serve',
      projectDir: PROJECT,
      headless: false,
      verbose: false
    })
    expect(permissions(...options.permissions)).toEqual(['read'])
  })

  test('uses serve as the implicit command and accepts it explicitly', () => {
    expect(parseArgs(['--project', PROJECT]).command).toBe('serve')
    expect(parseArgs(['serve', '--project', PROJECT]).command).toBe('serve')
  })

  test('parses toolchain install and status commands in both spellings', () => {
    expect(parseArgs(['toolchain', 'install']).command).toBe('toolchain-install')
    expect(parseArgs(['toolchain', 'status']).command).toBe('toolchain-status')
    expect(parseArgs(['toolchain-install']).command).toBe('toolchain-install')
    expect(parseArgs(['toolchain-status']).command).toBe('toolchain-status')
  })

  test('parses every serve flag', () => {
    const options = parseArgs(
      [
        '--project',
        PROJECT,
        '--entry',
        'src/main.asm',
        '--toolchain',
        '/opt/cs',
        '--machine',
        'vic20',
        '--headless',
        '--verbose'
      ],
      'linux'
    )
    expect(options).toMatchObject({
      projectDir: PROJECT,
      entryFile: 'src/main.asm',
      toolchainDir: '/opt/cs',
      machine: 'vic20',
      headless: true,
      verbose: true
    })
  })

  test('last of --headless and --windowed wins', () => {
    expect(parseArgs(['--project', PROJECT, '--headless', '--windowed'], 'linux').headless).toBe(
      false
    )
    expect(parseArgs(['--project', PROJECT, '--windowed', '--headless'], 'linux').headless).toBe(
      true
    )
  })

  test('--headless parses on win32 but stays windowed', () => {
    const options = parseArgs(['--project', PROJECT, '--headless'], 'win32')
    expect(options.headless).toBe(false)
    expect(HELP_TEXT).toMatch(/Windows runs windowed/)
  })

  test('--agent grants emulator control and emulator write but never project write', () => {
    const options = parseArgs(['--project', PROJECT, '--agent'])

    expect(permissions(...options.permissions)).toEqual([
      'emulator-control',
      'emulator-write',
      'read'
    ])
    expect(options.permissions.has('write')).toBe(false)
  })

  test('--agent combines with --project-write but not implicitly', () => {
    expect(
      permissions(...parseArgs(['--project', PROJECT, '--agent', '--project-write']).permissions)
    ).toEqual(['emulator-control', 'emulator-write', 'read', 'write'])
    expect(
      permissions(...parseArgs(['--project', PROJECT, '--project-write', '--agent']).permissions)
    ).toEqual(['emulator-control', 'emulator-write', 'read', 'write'])
  })

  test('--read-only after --agent resets to read only and a later --agent re-adds the emulator permissions', () => {
    expect(
      permissions(...parseArgs(['--project', PROJECT, '--agent', '--read-only']).permissions)
    ).toEqual(['read'])
    expect(
      permissions(
        ...parseArgs(['--project', PROJECT, '--agent', '--read-only', '--agent']).permissions
      )
    ).toEqual(['emulator-control', 'emulator-write', 'read'])
  })

  test('--artifact-dir parses and requires a value', () => {
    expect(parseArgs(['--project', PROJECT, '--artifact-dir', '/tmp/x']).artifactDir).toBe('/tmp/x')
    expect(() => parseArgs(['--project', PROJECT, '--artifact-dir'])).toThrow(
      /--artifact-dir needs a value/
    )
  })

  test('grants permissions incrementally and resets with --read-only', () => {
    expect(
      permissions(...parseArgs(['--project', PROJECT, '--project-write']).permissions)
    ).toEqual(['read', 'write'])
    expect(
      permissions(...parseArgs(['--project', PROJECT, '--emulator-control']).permissions)
    ).toEqual(['emulator-control', 'read'])
    expect(
      permissions(
        ...parseArgs(['--project', PROJECT, '--project-write', '--emulator-control']).permissions
      )
    ).toEqual(['emulator-control', 'read', 'write'])
    expect(permissions(...parseArgs(['--project', PROJECT, '--full']).permissions)).toEqual([
      'emulator-control',
      'emulator-write',
      'read',
      'write'
    ])

    expect(
      permissions(...parseArgs(['--project', PROJECT, '--full', '--read-only']).permissions)
    ).toEqual(['read'])
    expect(
      permissions(
        ...parseArgs(['--project', PROJECT, '--project-write', '--read-only', '--emulator-control'])
          .permissions
      )
    ).toEqual(['emulator-control', 'read'])
  })

  test('--version and --help work without a project', () => {
    expect(parseArgs(['--version']).command).toBe('version')
    expect(parseArgs(['-v']).command).toBe('version')
    expect(parseArgs(['--help']).command).toBe('help')
    expect(parseArgs(['-h']).command).toBe('help')
    expect(parseArgs(['--project', PROJECT, '--help']).command).toBe('help')
    expect(SERVER_VERSION).toBe('4.0.0')
  })

  test('HELP_TEXT identifies commodore-mcp and has no old CLI identity', () => {
    expect(HELP_TEXT).toContain('Commodore MCP server (headless)')
    expect(HELP_TEXT).toContain('commodore-mcp --project <dir> [options]')
    expect(HELP_TEXT).toContain('commodore-mcp serve --project <dir> [options]')
    expect(HELP_TEXT).toContain('commodore-mcp init [dir] [options]')
    expect(HELP_TEXT).toContain('commodore-mcp doctor [options]')
    expect(HELP_TEXT).toContain('commodore-mcp toolchain install')
    expect(HELP_TEXT).toContain('commodore-mcp toolchain status')
    expect(HELP_TEXT).toContain('commodore-mcp --version | --help')
    expect(HELP_TEXT).toContain('~/.cache/commodore-mcp')
    expect(HELP_TEXT).toContain('COMMODORE_MCP_TOOLCHAIN')
    expect(HELP_TEXT).toContain('COMMODORE_MCP_VICE_PATH')
    expect(HELP_TEXT).toContain('COMMODORE_MCP_64TASS_PATH')
    expect(HELP_TEXT).toContain('COMMODORE_MCP_PETCAT_PATH')
    expect(HELP_TEXT).not.toContain(['commodore', 'studio', 'mcp'].join('-'))
    expect(HELP_TEXT).not.toContain(['Commodore', 'Studio'].join(' '))
    expect(HELP_TEXT).not.toContain(['COMMODORE', 'STUDIO'].join('_'))
  })

  test('HELP_TEXT documents the public flags, agent scope and permission reset semantics', () => {
    expect(HELP_TEXT).toContain('--project')
    expect(HELP_TEXT).toContain('--read-only')
    expect(HELP_TEXT).toContain('--full')
    expect(HELP_TEXT).toContain('--agent')
    expect(HELP_TEXT).toContain('--artifact-dir')
    expect(HELP_TEXT).toContain('toolchain install')
    expect(HELP_TEXT).toMatch(
      /--agent\s+Enable emulator control and emulator writes \(not project writes\)/i
    )
    expect(HELP_TEXT).toMatch(/--artifact-dir <dir>\s+Use this directory as the artifact root/)
    expect(HELP_TEXT).toMatch(/--read-only\s+Reset permissions to read only/i)
    expect(HELP_TEXT).toMatch(/clears earlier permission flags/i)
    expect(HELP_TEXT).toMatch(
      /--project-write\s+Allow file_write and project exports of snapshots and audio/i
    )
    expect(HELP_TEXT).toMatch(/--emulator-control\s+Allow emulator control tools[\s\S]*cpu_profile/)
  })

  test('requires --project for serve', () => {
    expect(() => parseArgs([])).toThrow(/--project/)
    expect(() => parseArgs(['--headless'])).toThrow(/--project/)
  })

  test('requires --project when --entry is used', () => {
    expect(() => parseArgs(['--entry', 'main.asm'])).toThrow(/--entry.*--project/)
  })

  test('rejects unknown flags, missing values and unknown machines', () => {
    expect(() => parseArgs(['--project', PROJECT, '--bogus'])).toThrow(/Unknown option/)
    expect(() => parseArgs(['--project', PROJECT, '--emulator-write'])).toThrow(
      /Unknown option "--emulator-write"/
    )
    expect(() => parseArgs(['--project'])).toThrow(/--project needs a value/)
    expect(() => parseArgs(['--project', PROJECT, '--machine'])).toThrow(/--machine needs a value/)
    expect(() => parseArgs(['--project', PROJECT, '--machine', 'amiga'])).toThrow(/Unknown machine/)
    expect(() => parseArgs(['--project', PROJECT, '--entry'])).toThrow(/--entry needs a value/)
    expect(() => parseArgs(['frobnicate'])).toThrow(/Unknown command/)
    expect(() => parseArgs(['toolchain', 'frobnicate'])).toThrow(/toolchain/)
  })
})

describe('parseArgs init', () => {
  test('uses safe defaults and defaults machine to c64', () => {
    const options = parseArgs(['init'])
    expect(options).toMatchObject({
      command: 'init',
      yes: false,
      machine: 'c64',
      toolchainStrategy: 'auto',
      client: 'none',
      noInstall: false,
      force: false,
      smoke: false,
      json: false
    })
    expect(options.initDir).toBeUndefined()
    expect(options.writeClientConfig).toBeUndefined()
  })

  test('parses positional and --dir targets', () => {
    expect(parseArgs(['init', 'my-project']).initDir).toBe('my-project')
    expect(parseArgs(['init', '--dir', 'my-project']).initDir).toBe('my-project')
    expect(parseArgs(['init', '--dir', 'a', '--yes']).initDir).toBe('a')
  })

  test('parses every init flag', () => {
    const options = parseArgs(
      [
        'init',
        'my-project',
        '--yes',
        '--machine',
        'c128',
        '--entry',
        'src/game.asm',
        '--toolchain',
        'download',
        '--client',
        'opencode',
        '--write-client-config',
        '/tmp/opencode.json',
        '--no-install',
        '--force',
        '--smoke',
        '--json'
      ],
      'linux'
    )
    expect(options).toMatchObject({
      command: 'init',
      initDir: 'my-project',
      yes: true,
      machine: 'c128',
      entryFile: 'src/game.asm',
      toolchainStrategy: 'download',
      client: 'opencode',
      writeClientConfig: '/tmp/opencode.json',
      noInstall: true,
      force: true,
      smoke: true,
      json: true
    })
    expect(parseArgs(['init', '-y']).yes).toBe(true)
    expect(parseArgs(['init', '--toolchain', 'path']).toolchainStrategy).toBe('path')
    expect(parseArgs(['init', '--toolchain', 'auto']).toolchainStrategy).toBe('auto')
    expect(parseArgs(['init', '--write-client-config']).writeClientConfig).toBe(true)
    expect(parseArgs(['init', '--write-client-config', '--force']).writeClientConfig).toBe(true)
  })

  test('rejects conflicting targets and invalid init values', () => {
    expect(() => parseArgs(['init', 'a', 'b'])).toThrow(/multiple|one target/i)
    expect(() => parseArgs(['init', 'a', '--dir', 'b'])).toThrow(/positional|--dir/i)
    expect(() => parseArgs(['init', '--client', 'vim'])).toThrow(/Unknown client/)
    expect(() => parseArgs(['init', '--toolchain', 'ftp'])).toThrow(/--toolchain/)
    expect(() => parseArgs(['init', '--machine', 'amiga'])).toThrow(/Unknown machine/)
    expect(() => parseArgs(['init', '--write-client-config', '--client'])).toThrow(
      /--client needs a value/
    )
  })

  test('serve-only and init-only flags do not leak into each other', () => {
    expect(() => parseArgs(['--project', PROJECT, '--yes'])).toThrow(/Unknown option/)
    expect(() => parseArgs(['--project', PROJECT, '--dir', 'x'])).toThrow(/Unknown option/)
    expect(() => parseArgs(['--project', PROJECT, '--smoke'])).toThrow(/Unknown option/)
    expect(() => parseArgs(['--project', PROJECT, '--json'])).toThrow(/Unknown option/)
    expect(() => parseArgs(['--project', PROJECT, '--no-install'])).toThrow(/Unknown option/)
    expect(() => parseArgs(['--project', PROJECT, '--force'])).toThrow(/Unknown option/)
    expect(() => parseArgs(['--project', PROJECT, '--client', 'claude'])).toThrow(/Unknown option/)
    expect(() => parseArgs(['--project', PROJECT, '--write-client-config'])).toThrow(
      /Unknown option/
    )
    expect(() => parseArgs(['toolchain', 'status', '--yes'])).toThrow(/Unknown option/)
    expect(parseArgs(['init', '--yes']).command).toBe('init')
    expect(parseArgs(['toolchain', 'status', '--verbose']).command).toBe('toolchain-status')
  })

  test('rejects serve-only flags for init with actionable errors', () => {
    const serveOnlyCases: string[][] = [
      ['--project', PROJECT],
      ['--artifact-dir', '/tmp/x'],
      ['--headless'],
      ['--windowed'],
      ['--verbose'],
      ['--read-only'],
      ['--project-write'],
      ['--agent'],
      ['--emulator-control'],
      ['--full']
    ]
    for (const flagArgs of serveOnlyCases) {
      const flag = flagArgs[0] as string
      expect(() => parseArgs(['init', '--yes', ...flagArgs], 'linux')).toThrow(
        new RegExp(flag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      )
      expect(() => parseArgs(['init', '--yes', ...flagArgs], 'linux')).toThrow(/init|serve/i)
    }
    expect(() => parseArgs(['init', '--yes', '--artifact-dir', '/tmp/x'], 'linux')).toThrow(
      /--artifact-dir is only valid for serve and doctor, not init\./
    )
    const defaults = parseArgs(['init', '--yes', '--json'], 'linux')
    expect(defaults.command).toBe('init')
    expect(defaults.headless).toBe(false)
    expect(defaults.verbose).toBe(false)
  })

  test('init does not require --project for --entry', () => {
    expect(parseArgs(['init', '--entry', 'main.asm']).entryFile).toBe('main.asm')
  })

  test('HELP_TEXT lists init and every init flag', () => {
    expect(HELP_TEXT).toContain('commodore-mcp init [dir]')
    expect(HELP_TEXT).toMatch(/--dir <dir>/)
    expect(HELP_TEXT).toMatch(/--yes, -y/)
    expect(HELP_TEXT).toMatch(/--machine <id>/)
    expect(HELP_TEXT).toMatch(/--entry <file>/)
    expect(HELP_TEXT).toMatch(/--toolchain auto\|path\|download/)
    expect(HELP_TEXT).toMatch(/--client opencode\|claude\|codex\|none/)
    expect(HELP_TEXT).toMatch(/--write-client-config \[path\]/)
    expect(HELP_TEXT).toMatch(/--no-install/)
    expect(HELP_TEXT).toMatch(/--force/)
    expect(HELP_TEXT).toMatch(/--smoke/)
    expect(HELP_TEXT).toMatch(/--json/)
  })
})

describe('parseArgs doctor', () => {
  test('defaults doctor flags so the project falls back to cwd', () => {
    const options = parseArgs(['doctor'])
    expect(options).toMatchObject({
      command: 'doctor',
      smoke: false,
      json: false,
      checkDownload: false
    })
    expect(options.projectDir).toBeUndefined()
    expect(options.machine).toBeUndefined()
    expect(options.artifactDir).toBeUndefined()
  })

  test('parses every doctor flag', () => {
    const options = parseArgs(
      [
        'doctor',
        '--project',
        PROJECT,
        '--json',
        '--smoke',
        '--machine',
        'c128',
        '--entry',
        'main.bas',
        '--toolchain',
        '/opt/cs',
        '--artifact-dir',
        '/tmp/artifacts',
        '--check-download'
      ],
      'linux'
    )
    expect(options).toMatchObject({
      command: 'doctor',
      projectDir: PROJECT,
      json: true,
      smoke: true,
      machine: 'c128',
      machineExplicit: true,
      entryFile: 'main.bas',
      toolchainDir: '/opt/cs',
      artifactDir: '/tmp/artifacts',
      checkDownload: true
    })
  })

  test('allows --entry without --project for doctor but keeps the serve guard', () => {
    expect(parseArgs(['doctor', '--entry', 'main.asm']).entryFile).toBe('main.asm')
    expect(() => parseArgs(['--entry', 'main.asm'])).toThrow(/--entry.*--project/)
  })

  test('rejects init-only flags for doctor with actionable errors', () => {
    const cases: Array<[string[], RegExp]> = [
      [['--yes'], /--yes/],
      [['-y'], /-y/],
      [['--dir', 'x'], /--dir/],
      [['--no-install'], /--no-install/],
      [['--force'], /--force/],
      [['--client', 'claude'], /--client/],
      [['--write-client-config', '/tmp/config.json'], /--write-client-config/]
    ]
    for (const [args, pattern] of cases) {
      expect(() => parseArgs(['doctor', ...args], 'linux')).toThrow(pattern)
      expect(() => parseArgs(['doctor', ...args], 'linux')).toThrow(/init|doctor/i)
    }
  })

  test('rejects serve-only and unrelated flags for doctor', () => {
    const flags: string[][] = [
      ['--headless'],
      ['--windowed'],
      ['--verbose'],
      ['--read-only'],
      ['--project-write'],
      ['--agent'],
      ['--emulator-control'],
      ['--full']
    ]
    for (const args of flags) {
      const flag = args[0] as string
      expect(() => parseArgs(['doctor', ...args], 'linux')).toThrow(
        new RegExp(flag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      )
      expect(() => parseArgs(['doctor', ...args], 'linux')).toThrow(/serve|doctor/i)
    }
    expect(() => parseArgs(['doctor', 'some-dir'], 'linux')).toThrow(/positional|--project/i)
    expect(() => parseArgs(['doctor', '--toolchain', 'auto'], 'linux')).toThrow(/directory/i)
    expect(() => parseArgs(['doctor', '--bogus'], 'linux')).toThrow(/Unknown option/)
  })

  test('--check-download is doctor-only and --smoke/--json remain valid for init', () => {
    expect(() => parseArgs(['--project', PROJECT, '--check-download'])).toThrow(/doctor/i)
    expect(() => parseArgs(['init', '--yes', '--check-download'])).toThrow(/doctor/i)
    expect(() => parseArgs(['toolchain', 'status', '--check-download'])).toThrow(/doctor/i)
    expect(parseArgs(['init', '--smoke', '--json']).command).toBe('init')
  })

  test('HELP_TEXT lists doctor and all doctor flags', () => {
    expect(HELP_TEXT).toContain('commodore-mcp doctor [options]')
    expect(HELP_TEXT).toMatch(/doctor\s+Diagnose/)
    expect(HELP_TEXT).toMatch(/--check-download/)
    expect(HELP_TEXT).toMatch(/--project <dir>.*default: current directory/i)
    expect(HELP_TEXT).toMatch(/--smoke/)
    expect(HELP_TEXT).toMatch(/--json/)
  })
})
