#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * The `commodore-studio-mcp` stdio entry point. It resolves the toolchain,
 * opens the project eagerly, then pipes newline-delimited JSON-RPC through
 * `LineDecoder`/`McpServer`. Stdout carries protocol frames only; every
 * diagnostic goes to stderr.
 */
import { Buffer } from 'node:buffer'
import { join } from 'node:path'
import { ensureRomData, viceDataDir } from '../core/main/vice/roms'
import { HELP_TEXT, parseArgs } from './cli'
import type { CliOptions } from './cli'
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
import { buildTools } from './tools/build'
import { docsTools } from './tools/docs'
import { emulatorTools } from './tools/emulator'
import { fileTools } from './tools/file'
import { projectTools } from './tools/project'
import { SERVER_VERSION } from './version'

function diagnostic(message: string): void {
  process.stderr.write(`${message}\n`)
}

function failure(error: unknown): never {
  const message = error instanceof Error ? error.message : String(error)
  diagnostic(message)
  process.exit(1)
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

function printToolchain(options: CliOptions): void {
  const tc = resolveToolchain({ flag: options.toolchainDir })
  process.stdout.write(
    `Toolchain: ${tc.root}\nSource: ${tc.source}\nVICE: ${tc.viceBinDir}\n64tass: ${tc.tassPath}\n`
  )
}

async function runToolchainInstall(): Promise<void> {
  const tc = await installToolchain({ platform: process.platform })
  process.stdout.write(`Installed the Commodore toolchain in ${tc.root}.\n`)
}

async function serve(options: CliOptions): Promise<void> {
  const projectDir = options.projectDir
  if (!projectDir) throw new Error('The serve command requires --project <dir>.')

  const toolchain = resolveToolchain({ flag: options.toolchainDir })
  applyToolchainEnv(toolchain)
  if (options.verbose) {
    diagnostic(`Using toolchain from ${toolchain.source}: ${toolchain.root}`)
  }

  const roms = ensureRomData(join(toolchain.root, 'vice', 'share', 'vice'), viceDataDir())
  diagnostic(`VICE data: ${roms.copied} file(s) installed.`)

  const session = new McpSession({
    projectDir,
    headless: options.headless,
    permissions: options.permissions,
    entryFile: options.entryFile,
    machine: options.machine
  })
  const server = new McpServer({
    session,
    tools: [...projectTools(), ...fileTools(), ...docsTools(), ...buildTools(), ...emulatorTools()],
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
        process.stdout.write(
          encodeMessage(errorResponse(null, RPC_ERRORS.parse, LINE_TOO_LONG_MESSAGE))
        )
        continue
      }

      const isExit = isExitNotification(event.line)
      void server
        .handleLine(event.line)
        .then((replies) => {
          if (replies) {
            for (const reply of replies) process.stdout.write(reply)
          }
          if (isExit) void shutdown()
        })
        .catch((error: unknown) => {
          diagnostic(error instanceof Error ? error.message : String(error))
        })
    }
  })
  process.stdin.on('end', () => {
    void shutdown()
  })
  process.stdin.resume()
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2))

  if (options.command === 'help') {
    process.stdout.write(HELP_TEXT)
    return
  }
  if (options.command === 'version') {
    process.stdout.write(`${SERVER_VERSION}\n`)
    return
  }
  if (options.command === 'toolchain-install') {
    await runToolchainInstall()
    return
  }
  if (options.command === 'toolchain-status') {
    printToolchain(options)
    return
  }

  await serve(options)
}

main().catch(failure)
