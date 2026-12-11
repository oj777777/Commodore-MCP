// SPDX-License-Identifier: GPL-3.0-or-later
import { spawn } from 'node:child_process'

export interface RunResult {
  exitCode: number
  stdout: string
  stderr: string
  /** Set when the child process could not be spawned at all (for example ENOENT). */
  error?: string
}

/**
 * Run a tool with an argument array and capture its output.
 *
 * Always spawns with `shell: false`: no argument is ever interpreted by a
 * shell. Spawn failures resolve with `exitCode: -1` and `error` set so callers
 * can turn them into a single user-facing build problem.
 */
export function runProcess(binary: string, args: string[], cwd: string): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn(binary, args, { cwd, shell: false, windowsHide: true })
    let stdout = ''
    let stderr = ''

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk
    })
    child.on('error', (err) => {
      resolve({ exitCode: -1, stdout, stderr, error: err.message })
    })
    child.on('close', (code) => {
      resolve({ exitCode: code ?? -1, stdout, stderr })
    })
  })
}
