// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * CLI dispatch for the standalone `commodore-studio-mcp` entry point. Kept
 * separate from `main.ts` so tests can exercise argument parsing, output
 * streams and exit codes in-process without triggering process exit.
 */
import { Buffer } from 'node:buffer'
import { join } from 'node:path'
import { ensureRomData, viceDataDir } from '../core/main/vice/roms'
import { HELP_TEXT, parseArgs } from './cli'
import type { CliOptions } from './cli'
import {
  doctorFailureMessage,
  formatDoctorFailureJson,
  runDoctorCommand,
  type DoctorDeps,
  type DoctorOptions
} from './doctor'
import {
  formatInitFailureJson,
  initFailureMessage,
  runInitCommand,
  type InitDeps,
  type InitIO,
  type InitOptions
} from './init'
import {
  LINE_TOO_LONG_MESSAGE,
  LineDecoder,
  RPC_ERRORS,
  encodeMessage,
  errorResponse
} from './protocol'
import { McpServer } from './server'
import { McpSession } from './session'
import { applyToolchainEnv, installToolchain, resolveToolchain } from './toolchain'
import { buildToolRegistry } from './tools/registry'
import { SERVER_VERSION } from './version'

export interface CliRunnerIO extends InitIO {}

export interface CliRunnerDeps {
  init?: InitDeps
  doctor?: DoctorDeps
}

function isInitJsonInvocation(argv: string[]): boolean {
  return argv[0] === 'init' && argv.slice(1).some((token) => token === '--json')
}

function isDoctorJsonInvocation(argv: string[]): boolean {
  return argv[0] === 'doctor' && argv.slice(1).some((token) => token === '--json')
}

/**
 * Internal sample/test harness override read by the CLI server entry. The
 * public `test_report` schema does not accept a user-supplied runId; unset or
 * empty env leaves default timestamp/random generation unchanged.
 */
export function sampleReportRunId(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = env.COMMODORE_STUDIO_SAMPLE_REPORT_RUN_ID
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function printToolchain(options: CliOptions, io: CliRunnerIO): void {
  const tc = resolveToolchain({ flag: options.toolchainDir })
  io.stdout(
    `Toolchain: ${tc.root}\nSource: ${tc.source}\nVICE: ${tc.viceBinDir}\n64tass: ${tc.tassPath}\n`
  )
}

async function runToolchainInstall(io: CliRunnerIO): Promise<void> {
  const tc = await installToolchain({ platform: process.platform })
  io.stdout(`Installed the Commodore toolchain in ${tc.root}.\n`)
}

function isExitNotification(line: string): boolean {
  try {
    const value: unknown = JSON.parse(line)
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
    const record = value as Record<string, unknown>
    return record.jsonrpc === '2.0' && record.method === 'exit' && record.id === undefined
  } catch {
    return false
  }
}

async function serve(options: CliOptions, io: CliRunnerIO): Promise<void> {
  const projectDir = options.projectDir
  if (!projectDir) throw new Error('The serve command requires --project <dir>.')

  const toolchain = resolveToolchain({ flag: options.toolchainDir })
  applyToolchainEnv(toolchain)
  if (options.verbose) {
    io.stderr(`Using toolchain from ${toolchain.source}: ${toolchain.root}\n`)
  }

  const roms = ensureRomData(join(toolchain.root, 'vice', 'share', 'vice'), viceDataDir())
  io.stderr(`VICE data: ${roms.copied} file(s) installed.\n`)

  const session = new McpSession({
    projectDir,
    headless: options.headless,
    permissions: options.permissions,
    entryFile: options.entryFile,
    machine: options.machine,
    artifactDir: options.artifactDir
  })
  const reportRunId = sampleReportRunId()
  const server = new McpServer({
    session,
    tools: buildToolRegistry(reportRunId !== undefined ? { reportNewId: () => reportRunId } : {}),
    version: SERVER_VERSION
  })

  const decoder = new LineDecoder()
  let stopping = false
  const shutdown = async (): Promise<void> => {
    if (stopping) return
    stopping = true
    // Stop accepting work before the session is torn down: a line that arrives
    // after `exit` must not start an emulator that outlives dispose().
    process.stdin.pause()
    try {
      await server.dispose()
    } finally {
      process.exit(0)
    }
  }

  process.on('SIGINT', () => {
    void shutdown()
  })
  process.on('SIGTERM', () => {
    void shutdown()
  })

  process.stdin.on('data', (chunk: Buffer | string) => {
    if (stopping) return
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    for (const event of decoder.push(buffer)) {
      if (event.type === 'oversize') {
        io.stdout(encodeMessage(errorResponse(null, RPC_ERRORS.parse, LINE_TOO_LONG_MESSAGE)))
        continue
      }

      const isExit = isExitNotification(event.line)
      void server
        .handleLine(event.line)
        .then((replies) => {
          if (replies) {
            for (const reply of replies) io.stdout(reply)
          }
          if (isExit) void shutdown()
        })
        .catch((error: unknown) => {
          io.stderr(`${error instanceof Error ? error.message : String(error)}\n`)
        })
    }
  })
  process.stdin.on('end', () => {
    void shutdown()
  })
  process.stdin.resume()
}

export async function runCli(
  argv: string[],
  io: CliRunnerIO,
  deps: CliRunnerDeps = {}
): Promise<number> {
  let options: CliOptions
  try {
    options = parseArgs(argv)
  } catch (error) {
    if (isInitJsonInvocation(argv)) {
      const message = initFailureMessage(error)
      io.stdout(formatInitFailureJson(message))
      io.stderr(`${message}\n`)
      return 1
    }
    if (isDoctorJsonInvocation(argv)) {
      const message = doctorFailureMessage(error)
      io.stdout(formatDoctorFailureJson(message))
      io.stderr(`${message}\n`)
      return 1
    }
    throw error
  }

  if (options.command === 'help') {
    io.stdout(HELP_TEXT)
    return 0
  }
  if (options.command === 'version') {
    io.stdout(`${SERVER_VERSION}\n`)
    return 0
  }
  if (options.command === 'toolchain-install') {
    await runToolchainInstall(io)
    return 0
  }
  if (options.command === 'toolchain-status') {
    printToolchain(options, io)
    return 0
  }
  if (options.command === 'init') {
    const initOptions: InitOptions = {
      dir: options.initDir,
      yes: options.yes,
      machine: options.machine,
      machineExplicit: options.machineExplicit,
      entry: options.entryFile,
      toolchain: options.toolchainStrategy,
      client: options.client,
      writeClientConfig: options.writeClientConfig,
      noInstall: options.noInstall,
      force: options.force,
      smoke: options.smoke,
      json: options.json
    }
    return runInitCommand(initOptions, io, deps.init ?? {})
  }
  if (options.command === 'doctor') {
    const doctorOptions: DoctorOptions = {
      projectDir: options.projectDir,
      machine: options.machine,
      entryFile: options.entryFile,
      toolchainDir: options.toolchainDir,
      artifactDir: options.artifactDir,
      smoke: options.smoke,
      json: options.json,
      checkDownload: options.checkDownload
    }
    return runDoctorCommand(doctorOptions, io, deps.doctor ?? {})
  }

  await serve(options, io)
  return 0
}
