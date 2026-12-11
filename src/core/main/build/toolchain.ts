// SPDX-License-Identifier: GPL-3.0-or-later
import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import type { BuildRequest, BuildResult, Problem, ToolchainId } from '../../shared/types'
import { findBundledTool } from '../vice/discovery'

export interface ToolchainAdapter {
  readonly id: ToolchainId
  readonly displayName: string
  assemble(req: BuildRequest, outDir: string): Promise<BuildResult>
}

function isExecutableFile(candidate: string): boolean {
  try {
    if (!statSync(candidate).isFile()) return false
    if (process.platform !== 'win32') accessSync(candidate, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Locate 64tass, in precedence order:
 * 1. COMMODORE_STUDIO_64TASS_PATH
 * 2. <resources>/tools/<platform>/64tass[.exe] in a packaged desktop app
 * 3. a `64tass` executable on PATH
 */
export function find64tass(): string | null {
  const fromEnv = process.env.COMMODORE_STUDIO_64TASS_PATH
  if (fromEnv && isExecutableFile(fromEnv)) return fromEnv

  const bundledName = process.platform === 'win32' ? '64tass.exe' : '64tass'
  const bundled = findBundledTool(bundledName)
  if (bundled) return bundled

  const pathValue = process.env.PATH ?? ''
  const extensions = process.platform === 'win32' ? ['.exe', ''] : ['']
  for (const dir of pathValue.split(delimiter)) {
    if (!dir) continue
    for (const extension of extensions) {
      const candidate = join(dir, `64tass${extension}`)
      if (isExecutableFile(candidate)) return candidate
    }
  }

  return null
}

export function build64tassArgs(src: string, prg: string, labels: string): string[] {
  return ['-a', '-i', '--no-caret-diag', '--simple-labels', '--labels', labels, '-o', prg, src]
}

const DIAGNOSTIC_RE = /^(.+):(\d+):(\d+):\s+(note|warning|error|fatal):\s+(.+)$/gm

export function parse64tassDiagnostics(stderr: string): Problem[] {
  const problems: Problem[] = []
  for (const match of stderr.matchAll(DIAGNOSTIC_RE)) {
    const [, file, line, column, severity, message] = match
    problems.push({
      severity: severity === 'warning' ? 'warning' : severity === 'note' ? 'note' : 'error',
      file,
      line: Number(line),
      column: Number(column),
      message
    })
  }
  return problems
}

const SIMPLE_LABEL_RE = /^(\S+)\s*=\s*(?:\$)?([0-9a-f]+)$/gim

export function parseSimpleLabels(text: string): Record<string, number> {
  const labels: Record<string, number> = {}
  for (const match of text.matchAll(SIMPLE_LABEL_RE)) {
    labels[match[1]] = parseInt(match[2], 16)
  }
  return labels
}
