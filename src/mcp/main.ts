#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * The `commodore-studio-mcp` stdio entry point. It dispatches the `init`,
 * `doctor`, `toolchain` and `serve` commands through `runCli`; `serve` opens
 * the project eagerly, then pipes newline-delimited JSON-RPC through
 * `LineDecoder`/`McpServer`. Stdout carries protocol or command JSON output
 * only; every diagnostic goes to stderr.
 */
import { runCli } from './cli-runner'

function diagnostic(message: string): void {
  process.stderr.write(`${message}\n`)
}

function failure(error: unknown): never {
  const message = error instanceof Error ? error.message : String(error)
  diagnostic(message)
  process.exit(1)
}

void runCli(process.argv.slice(2), {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text)
})
  .then((exitCode) => {
    if (exitCode !== 0) process.exitCode = exitCode
  })
  .catch(failure)
