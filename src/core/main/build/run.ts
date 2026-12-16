// SPDX-License-Identifier: GPL-3.0-or-later
import { spawn, type ChildProcess } from 'node:child_process'

export interface RunProcessOptions {
  /** Child-only environment; when set it replaces `process.env` completely. */
  env?: NodeJS.ProcessEnv
  /** Run the child in its own process group so descendants can be signalled. */
  detached?: boolean
  /** Called immediately after the child is spawned, before output is read. */
  onSpawned?: (child: ChildProcess) => void
}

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
 *
 * Optional `options` is used by isolated callers (doctor's smoke build) to
 * provide a child-only environment, a dedicated process group and a spawn hook
 * for bounded timeout/signal cleanup. Existing callers keep the defaults.
 */
export function runProcess(
  binary: string,
  args: string[],
  cwd: string,
  options: RunProcessOptions = {}
): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn(binary, args, {
      cwd,
      shell: false,
      windowsHide: true,
      ...(options.env ? { env: options.env } : {}),
      ...(options.detached ? { detached: true } : {})
    })
    options.onSpawned?.(child)
    let stdout = ''
    let stderr = ''
    let settled = false
    let exitTimer: NodeJS.Timeout | undefined
    const finish = (result: RunResult): void => {
      if (settled) return
      settled = true
      if (exitTimer) {
        clearTimeout(exitTimer)
        exitTimer = undefined
      }
      resolve(result)
    }

    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk
    })
    child.on('error', (err) => {
      finish({ exitCode: -1, stdout, stderr, error: err.message })
    })
    child.on('exit', (code) => {
      // A descendant can inherit stdout/stderr and keep 'close' from firing
      // even though the direct child has exited. Give normal pipes a short
      // drain window, then close them and resolve with the direct child's
      // exit code. Process-group owners can still clean up descendants.
      if (exitTimer || settled) return
      exitTimer = setTimeout(() => {
        child.stdout?.destroy()
        child.stderr?.destroy()
        finish({ exitCode: code ?? -1, stdout, stderr })
      }, 500)
    })
    child.on('close', (code) => {
      finish({ exitCode: code ?? -1, stdout, stderr })
    })
  })
}
