// SPDX-License-Identifier: GPL-3.0-or-later
import type { ToolPermission } from '../core/shared/ai'
import type { MachineId } from '../core/shared/types'

export type InitToolchainStrategy = 'auto' | 'path' | 'download'
export type InitClient = 'opencode' | 'claude' | 'codex' | 'none'

export interface CliOptions {
  command:
    'serve' | 'toolchain-install' | 'toolchain-status' | 'init' | 'doctor' | 'help' | 'version'
  projectDir?: string
  toolchainDir?: string
  entryFile?: string
  machine?: MachineId
  machineExplicit?: boolean
  artifactDir?: string
  headless: boolean
  verbose: boolean
  permissions: ReadonlySet<ToolPermission>
  initDir?: string
  yes: boolean
  toolchainStrategy: InitToolchainStrategy
  client: InitClient
  writeClientConfig?: string | true
  noInstall: boolean
  force: boolean
  smoke: boolean
  json: boolean
  checkDownload: boolean
}

const MACHINES: readonly MachineId[] = ['c64', 'c128', 'vic20', 'pet', 'plus4']
const ALL_PERMISSIONS: readonly ToolPermission[] = [
  'read',
  'write',
  'emulator-control',
  'emulator-write'
]

export const HELP_TEXT = `Commodore Studio MCP server (headless)

Usage:
  commodore-studio-mcp --project <dir> [options]
  commodore-studio-mcp serve --project <dir> [options]
  commodore-studio-mcp init [dir] [options]
  commodore-studio-mcp doctor [options]
  commodore-studio-mcp toolchain install
  commodore-studio-mcp toolchain status
  commodore-studio-mcp --version | --help

Commands:
  serve                 Run the stdio MCP server (default).
  init                  Scaffold or adopt a project, verify the toolchain and print
                        the exact next steps and MCP client configuration.
  doctor                Diagnose the host, project, toolchain and optional smoke
                        handshake; never modifies project source or config.
  toolchain install     Download, verify and extract the pinned toolchain.
  toolchain status      Show the resolved VICE/64tass directories.

Options:
  --project <dir>       Project directory to open at startup (required for serve).
  --entry <file>        Source file to build (requires --project).
  --toolchain <dir>     Toolchain root containing vice/bin and 64tass.
  --machine <id>        Override the project machine: c64, c128, vic20, pet, plus4.
  --headless            Run VICE without a window. Windows runs windowed because
                        the GTK3 build cannot run headless.
  --windowed            Run VICE with a window (the default).
  --verbose             Write diagnostics to stderr.
  --read-only           Reset permissions to read only; clears earlier permission flags
                        (the default).
  --project-write       Allow file_write and project exports of snapshots and audio.
  --agent               Enable emulator control and emulator writes (not project writes).
  --artifact-dir <dir>  Use this directory as the artifact root (default: per-project
                        cache under ~/.cache/commodore-studio-mcp).
  --emulator-control    Allow emulator control tools (run, input, capture, snapshots,
                        cpu_profile and frame control).
  --full                Allow read, write, emulator-control and emulator-write.
  -h, --help            Print this help and exit.
  -v, --version         Print the server version and exit.

Init options:
  --dir <dir>           Target project directory (default: positional dir or .).
  --yes, -y             Non-interactive: accept safe defaults and never prompt.
  --machine <id>        Machine for init: c64 (default), c128, vic20, pet, plus4.
  --entry <file>        Existing source file to adopt (.asm or .bas).
  --toolchain auto|path|download
                        Dependency strategy (default auto). path and --no-install
                        only detect local toolchains and never download.
  --client opencode|claude|codex|none
                        Print a client config snippet (default none).
  --write-client-config [path]
                        Opt-in only: merge/write the explicit client config path
                        (or the selected client's default path), backing up an
                        existing file and preserving unrelated keys.
  --no-install          Detect only; skip toolchain downloads.
  --force               Overwrite generated scaffold/config with explicit consent.
  --smoke               Build, start a temporary headless VICE, verify the binary
                        monitor VICE_INFO response, then stop it.
  --json                Print a machine-readable plan/result JSON object.

Doctor options:
  --project <dir>       Project directory to inspect (default: current directory).
  --machine <id>        Override the project machine for checks: c64, c128, vic20,
                        pet, plus4.
  --entry <file>        Override the entry source checked and used by --smoke.
  --toolchain <dir>     Toolchain root containing vice/bin and 64tass (directory).
  --artifact-dir <dir>  Artifact root to inspect (default: per-project cache under
                        ~/.cache/commodore-studio-mcp).
  --smoke               Build a temporary copy of regular project files (root
                        .git/build/node_modules excluded; symlinks skipped at
                        every level, so symlinked includes may need manual
                        verification) and run a temporary headless VICE handshake
                        plus cycle_count, then clean up.
  --check-download      Opt-in only: check toolchain release connectivity and
                        published checksum metadata (reachability/format only;
                        the archive is not downloaded or hash-verified). Doctor
                        never uses the network otherwise.
  --json                Print a stable machine-readable diagnostics summary JSON
                        object on stdout; diagnostics stay on stderr.

The server speaks newline-delimited JSON-RPC on stdin/stdout; diagnostics go to
stderr. It is the headless server, not the desktop application.

Toolchain resolution: --toolchain, COMMODORE_STUDIO_TOOLCHAIN, the per-user
cache, a checkout's vendor/tools directory, then PATH.
Doctor path overrides: COMMODORE_STUDIO_VICE_PATH, COMMODORE_STUDIO_64TASS_PATH
and COMMODORE_STUDIO_PETCAT_PATH take precedence; an invalid override is
reported instead of falling back.
`

function baseOptions(): CliOptions {
  return {
    command: 'serve',
    headless: false,
    verbose: false,
    permissions: new Set<ToolPermission>(['read']),
    yes: false,
    toolchainStrategy: 'auto',
    client: 'none',
    noInstall: false,
    force: false,
    smoke: false,
    json: false,
    checkDownload: false
  }
}

function valueAfter(argv: string[], index: number, flag: string): string {
  const value = argv[index + 1]
  if (value === undefined || value.startsWith('-')) {
    throw new Error(`${flag} needs a value.`)
  }
  return value
}

function machineFrom(value: string): MachineId {
  if (!(MACHINES as readonly string[]).includes(value)) {
    throw new Error(`Unknown machine "${value}"; use c64, c128, vic20, pet or plus4.`)
  }
  return value as MachineId
}

const TOOLCHAIN_STRATEGIES: readonly InitToolchainStrategy[] = ['auto', 'path', 'download']
const CLIENTS: readonly InitClient[] = ['opencode', 'claude', 'codex', 'none']

function toolchainStrategyFrom(value: string): InitToolchainStrategy {
  if (!(TOOLCHAIN_STRATEGIES as readonly string[]).includes(value)) {
    throw new Error(`Unknown --toolchain strategy "${value}" for init; use auto, path or download.`)
  }
  return value as InitToolchainStrategy
}

function clientFrom(value: string): InitClient {
  if (!(CLIENTS as readonly string[]).includes(value)) {
    throw new Error(`Unknown client "${value}"; use opencode, claude, codex or none.`)
  }
  return value as InitClient
}

/**
 * Parse the standalone CLI. Help and version win from anywhere so they work
 * without the otherwise mandatory `--project`.
 */
export function parseArgs(
  argv: string[],
  platform: NodeJS.Platform = process.platform
): CliOptions {
  const options = baseOptions()

  for (const token of argv) {
    if (token === '--help' || token === '-h') return { ...options, command: 'help' }
    if (token === '--version' || token === '-v') return { ...options, command: 'version' }
  }

  let index = 0
  const first = argv[0]
  if (first === 'toolchain') {
    const subcommand = argv[1]
    if (subcommand === 'install') {
      options.command = 'toolchain-install'
      index = 2
    } else if (subcommand === 'status') {
      options.command = 'toolchain-status'
      index = 2
    } else {
      throw new Error('Use "toolchain install" or "toolchain status".')
    }
  } else if (first === 'toolchain-install') {
    options.command = 'toolchain-install'
    index = 1
  } else if (first === 'toolchain-status') {
    options.command = 'toolchain-status'
    index = 1
  } else if (first === 'serve') {
    index = 1
  } else if (first === 'init') {
    options.command = 'init'
    index = 1
  } else if (first === 'doctor') {
    options.command = 'doctor'
    index = 1
  } else if (first !== undefined && !first.startsWith('-')) {
    throw new Error(
      `Unknown command "${first}"; use serve, init, doctor, toolchain install or toolchain status.`
    )
  }

  let positionalDir: string | undefined
  let dirFromFlag = false
  const setInitDir = (value: string): void => {
    if (options.initDir !== undefined) {
      throw new Error('Pass only one target directory (positional or --dir).')
    }
    options.initDir = value
  }

  const rejectServeOnlyForInit = (flag: string): void => {
    if (options.command !== 'init') return
    if (flag === '--project') {
      throw new Error(
        '--project is a serve-only option; pass the init target directory positionally or with --dir <dir>.'
      )
    }
    if (flag === '--artifact-dir') {
      throw new Error('--artifact-dir is only valid for serve and doctor, not init.')
    }
    throw new Error(`${flag} is only valid for serve, not init.`)
  }

  const rejectInitOnlyForDoctor = (flag: string): void => {
    if (options.command !== 'doctor') return
    if (flag === '--dir') {
      throw new Error('--dir is only valid with init; pass --project <dir> for doctor.')
    }
    throw new Error(`${flag} is only valid with init, not doctor.`)
  }

  const rejectServeOnlyForDoctor = (flag: string): void => {
    if (options.command !== 'doctor') return
    throw new Error(`${flag} is only valid for serve, not doctor.`)
  }

  for (; index < argv.length; index += 1) {
    const arg = argv[index]
    switch (arg) {
      case '--project':
        rejectServeOnlyForInit('--project')
        options.projectDir = valueAfter(argv, index, '--project')
        index += 1
        break
      case '--entry':
        options.entryFile = valueAfter(argv, index, '--entry')
        index += 1
        break
      case '--toolchain': {
        const value = valueAfter(argv, index, '--toolchain')
        if (options.command === 'init') {
          options.toolchainStrategy = toolchainStrategyFrom(value)
        } else if (
          options.command === 'doctor' &&
          (TOOLCHAIN_STRATEGIES as readonly string[]).includes(value)
        ) {
          throw new Error(
            `--toolchain for doctor takes a toolchain directory, not the init strategy "${value}"; pass --toolchain <dir>.`
          )
        } else {
          options.toolchainDir = value
        }
        index += 1
        break
      }
      case '--machine':
        options.machine = machineFrom(valueAfter(argv, index, '--machine'))
        options.machineExplicit = true
        index += 1
        break
      case '--artifact-dir':
        rejectServeOnlyForInit('--artifact-dir')
        options.artifactDir = valueAfter(argv, index, '--artifact-dir')
        index += 1
        break
      case '--headless':
        rejectServeOnlyForDoctor('--headless')
        rejectServeOnlyForInit('--headless')
        // The bundled Windows GTK3 build cannot run windowless.
        options.headless = platform !== 'win32'
        break
      case '--windowed':
        rejectServeOnlyForDoctor('--windowed')
        rejectServeOnlyForInit('--windowed')
        options.headless = false
        break
      case '--verbose':
        rejectServeOnlyForDoctor('--verbose')
        rejectServeOnlyForInit('--verbose')
        options.verbose = true
        break
      case '--read-only':
        rejectServeOnlyForDoctor('--read-only')
        rejectServeOnlyForInit('--read-only')
        options.permissions = new Set<ToolPermission>(['read'])
        break
      case '--project-write':
        rejectServeOnlyForDoctor('--project-write')
        rejectServeOnlyForInit('--project-write')
        options.permissions = new Set([...options.permissions, 'write'])
        break
      case '--agent':
        rejectServeOnlyForDoctor('--agent')
        rejectServeOnlyForInit('--agent')
        options.permissions = new Set([
          ...options.permissions,
          'emulator-control',
          'emulator-write'
        ])
        break
      case '--emulator-control':
        rejectServeOnlyForDoctor('--emulator-control')
        rejectServeOnlyForInit('--emulator-control')
        options.permissions = new Set([...options.permissions, 'emulator-control'])
        break
      case '--full':
        rejectServeOnlyForDoctor('--full')
        rejectServeOnlyForInit('--full')
        options.permissions = new Set<ToolPermission>(ALL_PERMISSIONS)
        break
      case '--dir':
        rejectInitOnlyForDoctor('--dir')
        if (options.command !== 'init') {
          throw new Error('Unknown option "--dir"; --dir is only valid with init.')
        }
        if (dirFromFlag) throw new Error('--dir may only be passed once.')
        dirFromFlag = true
        setInitDir(valueAfter(argv, index, '--dir'))
        index += 1
        break
      case '--yes':
      case '-y':
        rejectInitOnlyForDoctor(arg)
        if (options.command !== 'init')
          throw new Error(`Unknown option "${arg}"; run --help for the supported flags.`)
        options.yes = true
        break
      case '--no-install':
        rejectInitOnlyForDoctor('--no-install')
        if (options.command !== 'init')
          throw new Error(`Unknown option "${arg}"; run --help for the supported flags.`)
        options.noInstall = true
        break
      case '--force':
        rejectInitOnlyForDoctor('--force')
        if (options.command !== 'init')
          throw new Error(`Unknown option "${arg}"; run --help for the supported flags.`)
        options.force = true
        break
      case '--smoke':
        if (options.command !== 'init' && options.command !== 'doctor')
          throw new Error(`Unknown option "${arg}"; run --help for the supported flags.`)
        options.smoke = true
        break
      case '--json':
        if (options.command !== 'init' && options.command !== 'doctor')
          throw new Error(`Unknown option "${arg}"; run --help for the supported flags.`)
        options.json = true
        break
      case '--check-download':
        if (options.command !== 'doctor') {
          throw new Error('Unknown option "--check-download"; it is only valid with doctor.')
        }
        options.checkDownload = true
        break
      case '--client':
        rejectInitOnlyForDoctor('--client')
        if (options.command !== 'init')
          throw new Error('Unknown option "--client"; --client is only valid with init.')
        options.client = clientFrom(valueAfter(argv, index, '--client'))
        index += 1
        break
      case '--write-client-config': {
        rejectInitOnlyForDoctor('--write-client-config')
        if (options.command !== 'init') {
          throw new Error('Unknown option "--write-client-config"; it is only valid with init.')
        }
        const next = argv[index + 1]
        if (next !== undefined && !next.startsWith('-')) {
          options.writeClientConfig = next
          index += 1
        } else {
          options.writeClientConfig = true
        }
        break
      }
      default: {
        if (!arg.startsWith('-') && options.command === 'init') {
          if (positionalDir !== undefined) {
            throw new Error('Pass only one target directory (positional or --dir).')
          }
          positionalDir = arg
          setInitDir(arg)
          break
        }
        if (!arg.startsWith('-') && options.command === 'doctor') {
          throw new Error('doctor does not take a positional directory; use --project <dir>.')
        }
        throw new Error(`Unknown option "${arg}"; run --help for the supported flags.`)
      }
    }
  }

  if (positionalDir !== undefined && dirFromFlag) {
    throw new Error('Pass the init target positionally or with --dir, not both.')
  }
  if (options.command === 'init' && !options.machine) options.machine = 'c64'
  if (
    options.entryFile &&
    !options.projectDir &&
    options.command !== 'init' &&
    options.command !== 'doctor'
  ) {
    throw new Error('--entry requires --project.')
  }
  if (options.command === 'serve' && !options.projectDir) {
    throw new Error('The serve command requires --project <dir>.')
  }

  return options
}
