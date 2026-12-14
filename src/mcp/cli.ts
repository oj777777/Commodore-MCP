// SPDX-License-Identifier: GPL-3.0-or-later
import type { ToolPermission } from '../core/shared/ai'
import type { MachineId } from '../core/shared/types'

export interface CliOptions {
  command: 'serve' | 'toolchain-install' | 'toolchain-status' | 'help' | 'version'
  projectDir?: string
  toolchainDir?: string
  entryFile?: string
  machine?: MachineId
  artifactDir?: string
  headless: boolean
  verbose: boolean
  permissions: ReadonlySet<ToolPermission>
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
  commodore-studio-mcp toolchain install
  commodore-studio-mcp toolchain status
  commodore-studio-mcp --version | --help

Commands:
  serve                 Run the stdio MCP server (default).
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

The server speaks newline-delimited JSON-RPC on stdin/stdout; diagnostics go to
stderr. It is the headless server, not the desktop application.

Toolchain resolution: --toolchain, COMMODORE_STUDIO_TOOLCHAIN, the per-user
cache, a checkout's vendor/tools directory, then PATH.
`

function baseOptions(): CliOptions {
  return {
    command: 'serve',
    headless: false,
    verbose: false,
    permissions: new Set<ToolPermission>(['read'])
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
  } else if (first !== undefined && !first.startsWith('-')) {
    throw new Error(`Unknown command "${first}"; use serve, toolchain install or toolchain status.`)
  }

  for (; index < argv.length; index += 1) {
    const arg = argv[index]
    switch (arg) {
      case '--project':
        options.projectDir = valueAfter(argv, index, '--project')
        index += 1
        break
      case '--entry':
        options.entryFile = valueAfter(argv, index, '--entry')
        index += 1
        break
      case '--toolchain':
        options.toolchainDir = valueAfter(argv, index, '--toolchain')
        index += 1
        break
      case '--machine':
        options.machine = machineFrom(valueAfter(argv, index, '--machine'))
        index += 1
        break
      case '--artifact-dir':
        options.artifactDir = valueAfter(argv, index, '--artifact-dir')
        index += 1
        break
      case '--headless':
        // The bundled Windows GTK3 build cannot run windowless.
        options.headless = platform !== 'win32'
        break
      case '--windowed':
        options.headless = false
        break
      case '--verbose':
        options.verbose = true
        break
      case '--read-only':
        options.permissions = new Set<ToolPermission>(['read'])
        break
      case '--project-write':
        options.permissions = new Set([...options.permissions, 'write'])
        break
      case '--agent':
        options.permissions = new Set([
          ...options.permissions,
          'emulator-control',
          'emulator-write'
        ])
        break
      case '--emulator-control':
        options.permissions = new Set([...options.permissions, 'emulator-control'])
        break
      case '--full':
        options.permissions = new Set<ToolPermission>(ALL_PERMISSIONS)
        break
      default:
        throw new Error(`Unknown option "${arg}"; run --help for the supported flags.`)
    }
  }

  if (options.entryFile && !options.projectDir) {
    throw new Error('--entry requires --project.')
  }
  if (options.command === 'serve' && !options.projectDir) {
    throw new Error('The serve command requires --project <dir>.')
  }

  return options
}
