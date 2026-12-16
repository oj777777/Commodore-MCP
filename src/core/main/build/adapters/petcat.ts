// SPDX-License-Identifier: GPL-3.0-or-later
import { accessSync, constants, statSync } from 'node:fs'
import { mkdir, rm, stat } from 'node:fs/promises'
import { basename, delimiter, dirname, extname, join } from 'node:path'
import type { BuildRequest, BuildResult, MachineId, Problem } from '../../../shared/types'
import { findBundledTool } from '../../vice/discovery'
import { runProcess, type RunProcessOptions } from '../run'

export interface BasicTokenizer {
  readonly displayName: string
  tokenize(req: BuildRequest, outDir: string): Promise<BuildResult>
}

export interface PetcatAdapterOptions {
  /** Child-only process options for isolated, bounded smoke builds. */
  processOptions?: RunProcessOptions
  runProcess?: typeof runProcess
}

const NOT_FOUND_MESSAGE =
  'petcat not found. Install VICE (petcat ships with it) or set COMMODORE_STUDIO_PETCAT_PATH.'

// VICE ships petcat next to its emulator binaries; any of them locates the install directory.
const VICE_BINARIES = ['x64sc', 'x128', 'xvic', 'xpet', 'xplus4']

const DIALECTS: Record<MachineId, string> = {
  c64: '2',
  vic20: '2',
  pet: '1p',
  plus4: '3',
  c128: '70'
}

const LOAD_ADDRESSES: Record<MachineId, number> = {
  c64: 0x0801,
  c128: 0x1c01,
  vic20: 0x1001,
  pet: 0x0401,
  plus4: 0x1001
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

function findOnPath(names: string[]): string | null {
  const pathValue = process.env.PATH ?? ''
  const extensions = process.platform === 'win32' ? ['.exe', ''] : ['']
  for (const dir of pathValue.split(delimiter)) {
    if (!dir) continue
    for (const name of names) {
      for (const extension of extensions) {
        const candidate = join(dir, `${name}${extension}`)
        if (isExecutableFile(candidate)) return candidate
      }
    }
  }
  return null
}

/**
 * Locate petcat, in precedence order:
 * 1. COMMODORE_STUDIO_PETCAT_PATH
 * 2. sibling of the VICE install selected by COMMODORE_STUDIO_VICE_PATH (a
 *    directory or an exact emulator path), matching how c1541 is found
 * 3. <resources>/tools/<platform>/vice/bin/petcat in a packaged app
 * 4. sibling of a VICE emulator binary found on PATH (VICE ships petcat alongside x64sc and friends)
 * 5. a `petcat` executable on PATH
 */
export function findPetcat(): string | null {
  const fromEnv = process.env.COMMODORE_STUDIO_PETCAT_PATH
  if (fromEnv && isExecutableFile(fromEnv)) return fromEnv

  const petcatName = process.platform === 'win32' ? 'petcat.exe' : 'petcat'

  // COMMODORE_STUDIO_VICE_PATH may point at the bin directory or at one exact
  // emulator binary; either way petcat is its sibling.
  const viceOverride = process.env.COMMODORE_STUDIO_VICE_PATH
  if (viceOverride) {
    const binDir = isExecutableFile(viceOverride) ? dirname(viceOverride) : viceOverride
    const sibling = join(binDir, petcatName)
    if (isExecutableFile(sibling)) return sibling
  }

  const bundled = findBundledTool(join('vice', 'bin', petcatName))
  if (bundled) return bundled

  const viceBinary = findOnPath(VICE_BINARIES)
  if (viceBinary) {
    const sibling = join(dirname(viceBinary), petcatName)
    if (isExecutableFile(sibling)) return sibling
  }

  return findOnPath(['petcat'])
}

export function petcatDialect(machine: MachineId): string {
  return DIALECTS[machine]
}

export function basicLoadAddress(machine: MachineId): number {
  return LOAD_ADDRESSES[machine]
}

export function buildPetcatArgs(src: string, prg: string, machine: MachineId): string[] {
  // petcat wants bare hex with no leading chars, so c128 $1C01 becomes '1c01', never '0x1c01'.
  const loadAddress = basicLoadAddress(machine).toString(16).padStart(4, '0')
  return ['-w' + petcatDialect(machine), '-l', loadAddress, '-o', prg, '--', src]
}

const DIAGNOSTIC_RE = /^(.+):(\d+):(error|warning):(.+)$/gm

/**
 * Defensive parser for petcat diagnostics. VICE 3.9's petcat does not emit file:line
 * diagnostics (it tokenizes malformed BASIC and exits 0), so in practice this returns [];
 * its real error shape is a plain `petcat: Can't open file ...` line on stderr, which the
 * adapter surfaces verbatim as a build problem.
 */
export function parsePetcatDiagnostics(stderr: string): Problem[] {
  const problems: Problem[] = []
  for (const match of stderr.matchAll(DIAGNOSTIC_RE)) {
    const [, file, line, severity, message] = match
    problems.push({
      severity: severity === 'warning' ? 'warning' : 'error',
      file,
      line: Number(line),
      message: message.trim()
    })
  }
  return problems
}

function outputBase(entryFile: string): string {
  const name = basename(entryFile)
  const extension = extname(name)
  return extension ? name.slice(0, -extension.length) : name
}

function errorResult(file: string, message: string): BuildResult {
  const problem: Problem = { severity: 'error', file, line: 1, message }
  return { ok: false, problems: [problem], artifacts: {} }
}

async function fileExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

export class PetcatAdapter implements BasicTokenizer {
  readonly displayName = 'petcat'

  constructor(
    private readonly binaryOverride?: string,
    private readonly options: PetcatAdapterOptions = {}
  ) {}

  async tokenize(req: BuildRequest, outDir: string): Promise<BuildResult> {
    const binary = this.binaryOverride ?? findPetcat()
    if (!binary) return errorResult(req.entryFile, NOT_FOUND_MESSAGE)

    await mkdir(outDir, { recursive: true })

    const prgPath = join(outDir, `${outputBase(req.entryFile)}.prg`)
    await rm(prgPath, { force: true })

    const runner = this.options.runProcess ?? runProcess
    const run = await runner(
      binary,
      buildPetcatArgs(req.entryFile, prgPath, req.machine),
      req.projectDir,
      this.options.processOptions
    )

    if (run.error !== undefined) {
      return errorResult(req.entryFile, `Failed to run petcat: ${run.error}`)
    }

    const problems = parsePetcatDiagnostics(run.stderr)
    const ok = run.exitCode === 0

    if (!ok) {
      if (problems.length === 0) {
        problems.push({
          severity: 'error',
          file: req.entryFile,
          line: 1,
          message: run.stderr.trim() || `petcat exited with code ${run.exitCode}`
        })
      }
      return { ok: false, problems, artifacts: {} }
    }

    if (!(await fileExists(prgPath))) {
      problems.push({
        severity: 'error',
        file: req.entryFile,
        line: 1,
        message: `petcat reported success but did not create ${prgPath}. Check that the BASIC source is not empty and the build directory is writable.`
      })
      return { ok: false, problems, artifacts: {} }
    }

    return { ok: true, problems, artifacts: { prg: prgPath } }
  }
}
