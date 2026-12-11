// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdir, readFile, rm } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import type { BuildRequest, BuildResult, Problem } from '../../../shared/types'
import { runProcess } from '../run'
import {
  build64tassArgs,
  find64tass,
  parse64tassDiagnostics,
  parseSimpleLabels,
  type ToolchainAdapter
} from '../toolchain'

const NOT_FOUND_MESSAGE = '64tass not found. Install 64tass or set COMMODORE_STUDIO_64TASS_PATH.'

function outputBase(entryFile: string): string {
  const name = basename(entryFile)
  const extension = extname(name)
  return extension ? name.slice(0, -extension.length) : name
}

async function readLabelsIfPresent(path: string): Promise<Record<string, number> | undefined> {
  try {
    return parseSimpleLabels(await readFile(path, 'utf8'))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw err
  }
}

function errorResult(file: string, message: string): BuildResult {
  const problem: Problem = { severity: 'error', file, line: 1, message }
  return { ok: false, problems: [problem], artifacts: {} }
}

export const tass64Adapter: ToolchainAdapter = {
  id: '64tass',
  displayName: '64tass',

  async assemble(req: BuildRequest, outDir: string): Promise<BuildResult> {
    const binary = find64tass()
    if (!binary) return errorResult(req.entryFile, NOT_FOUND_MESSAGE)

    await mkdir(outDir, { recursive: true })

    const base = outputBase(req.entryFile)
    const prgPath = join(outDir, `${base}.prg`)
    const labelsPath = join(outDir, `${base}.lbl`)
    await Promise.all([rm(prgPath, { force: true }), rm(labelsPath, { force: true })])

    const run = await runProcess(
      binary,
      build64tassArgs(req.entryFile, prgPath, labelsPath),
      req.projectDir
    )
    if (run.error !== undefined) {
      return errorResult(req.entryFile, `Failed to run 64tass: ${run.error}`)
    }

    const problems = parse64tassDiagnostics(run.stderr)
    const ok = run.exitCode === 0 && !problems.some((problem) => problem.severity === 'error')

    const artifacts: BuildResult['artifacts'] = {}
    if (ok) {
      artifacts.prg = prgPath
      const labels = await readLabelsIfPresent(labelsPath)
      if (labels) artifacts.labels = labels
    }

    return { ok, problems, artifacts }
  }
}
