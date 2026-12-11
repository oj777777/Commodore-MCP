// SPDX-License-Identifier: GPL-3.0-or-later
import { randomUUID } from 'node:crypto'
import { accessSync, constants, statSync } from 'node:fs'
import { copyFile, mkdir, rename, rm, stat } from 'node:fs/promises'
import { basename, delimiter, dirname, extname, join } from 'node:path'
import type { DiskFile } from '../../shared/ipc'
import { runProcess, type RunResult } from '../build/run'
import { findViceBinary } from '../vice/discovery'

export type { DiskFile }

/** Pinned guidance used whenever c1541 cannot be located. */
export const C1541_NOT_FOUND_MESSAGE =
  'c1541 not found. Install VICE or set COMMODORE_STUDIO_C1541_PATH.'

export type DiskFormat = 'd64' | 'd81'

export type DiskImageErrorCode =
  'NOT_FOUND' | 'EXISTS' | 'DUPLICATE' | 'FULL' | 'BAD_IMAGE' | 'SPAWN' | 'INVALID'

/** An actionable disk-image failure; the message always starts with guidance. */
export class DiskImageError extends Error {
  readonly code: DiskImageErrorCode

  constructor(message: string, code: DiskImageErrorCode) {
    super(message)
    this.name = 'DiskImageError'
    this.code = code
  }
}

export type DiskRunner = (binary: string, args: string[], cwd: string) => Promise<RunResult>

/** Dependency-injection seam: tests supply a fake spawn, main uses runProcess. */
export interface DiskDeps {
  binary?: string | null
  runProcess?: DiskRunner
}

type DiskOp = 'create' | 'add' | 'list' | 'extract'

const EXE = process.platform === 'win32' ? '.exe' : ''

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
 * Locate c1541, in precedence order:
 * 1. COMMODORE_STUDIO_C1541_PATH (an exact executable or a directory containing it)
 * 2. the directory of a VICE emulator binary found by the existing VICE discovery
 * 3. a `c1541` executable on PATH
 *
 * Never throws; returns null when c1541 is absent.
 */
export function findC1541(): string | null {
  try {
    const fromEnv = process.env.COMMODORE_STUDIO_C1541_PATH
    if (fromEnv) {
      if (isExecutableFile(fromEnv)) return fromEnv
      const fromEnvDir = join(fromEnv, `c1541${EXE}`)
      if (isExecutableFile(fromEnvDir)) return fromEnvDir
    }

    for (const machine of ['c64', 'c128', 'vic20', 'pet', 'plus4'] as const) {
      const viceBinary = findViceBinary(machine)
      if (!viceBinary) continue
      for (const name of [`c1541${EXE}`, 'c1541.exe']) {
        const sibling = join(dirname(viceBinary), name)
        if (isExecutableFile(sibling)) return sibling
      }
    }

    for (const dir of (process.env.PATH ?? '').split(delimiter)) {
      if (!dir) continue
      const candidate = join(dir, `c1541${EXE}`)
      if (isExecutableFile(candidate)) return candidate
    }
  } catch {
    return null
  }

  return null
}

/** Trim a disk name and reject the values c1541 cannot format. */
export function validateDiskName(name: string): string {
  const trimmed = name.trim()
  if (trimmed === '') {
    throw new DiskImageError(
      'Disk name is required. Enter a name of up to 16 characters.',
      'INVALID'
    )
  }
  if (trimmed.includes(',')) {
    throw new DiskImageError(
      'Disk name cannot contain a comma. Enter the name and id separately.',
      'INVALID'
    )
  }
  if (trimmed.length > 16) {
    throw new DiskImageError(
      `Disk name "${trimmed}" is too long (${trimmed.length} characters). Use 16 characters or fewer.`,
      'INVALID'
    )
  }
  return trimmed
}

/** Disk ids are the two-character code after the comma, for example 01. */
export function validateDiskId(id?: string): string {
  const trimmed = (id ?? '01').trim()
  if (!/^[A-Za-z0-9]{2}$/.test(trimmed)) {
    throw new DiskImageError(
      'Disk id must be exactly two letters or digits (for example 01).',
      'INVALID'
    )
  }
  return trimmed
}

function validateFileName(name: string): string {
  const trimmed = name.trim()
  if (trimmed === '') {
    throw new DiskImageError('A file name is required.', 'INVALID')
  }
  if (trimmed.length > 16) {
    throw new DiskImageError(
      `File name "${trimmed}" is too long (${trimmed.length} characters). Use 16 characters or fewer.`,
      'INVALID'
    )
  }
  return trimmed
}

/**
 * Build the exact c1541 argv for an operation. Every argument stays a separate
 * array element, so no value can ever be interpreted by a shell.
 */
export function buildC1541Args(
  op: 'create',
  imagePath: string,
  format: DiskFormat,
  name: string,
  id?: string
): string[]
export function buildC1541Args(
  op: 'add',
  imagePath: string,
  prgPath: string,
  name: string
): string[]
export function buildC1541Args(op: 'list', imagePath: string): string[]
export function buildC1541Args(
  op: 'extract',
  imagePath: string,
  name: string,
  outPath: string
): string[]
export function buildC1541Args(
  op: DiskOp,
  imagePath: string,
  a?: string,
  b?: string,
  c?: string
): string[] {
  switch (op) {
    case 'create': {
      const format = a
      const name = b ?? ''
      const id = c
      if (format !== 'd64' && format !== 'd81') {
        throw new DiskImageError('Disk format must be d64 or d81.', 'INVALID')
      }
      return ['-format', `${validateDiskName(name)},${validateDiskId(id)}`, format, imagePath]
    }
    case 'add': {
      const prgPath = a ?? ''
      const name = b ?? ''
      return [imagePath, '-write', prgPath, validateFileName(name)]
    }
    case 'list':
      return [imagePath, '-list']
    case 'extract': {
      const name = a ?? ''
      const outPath = b ?? ''
      return [imagePath, '-read', validateFileName(name), outPath]
    }
  }
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error && error.message ? error.message : String(error)
}

function resolveBinary(deps?: DiskDeps): string {
  const binary = deps && 'binary' in deps ? (deps.binary ?? null) : findC1541()
  if (!binary) throw new DiskImageError(C1541_NOT_FOUND_MESSAGE, 'NOT_FOUND')
  return binary
}

/**
 * Ignore libcbm chatter and drive attach/detach notices when choosing the one
 * line worth showing after the actionable summary.
 */
function isMeaningfulLine(line: string): boolean {
  if (line === '') return false
  if (line.startsWith('OPENCBM:')) return false
  if (/^D(64|81) disk image recognised:/i.test(line)) return false
  if (/^Unit \d+ drive \d+:/i.test(line)) return false
  return true
}

function firstMeaningfulLine(text: string): string | undefined {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(isMeaningfulLine)
}

function sanitize(text: string, replacements: Array<[string, string]>): string {
  let output = text
  for (const [from, to] of replacements) {
    if (from !== '') output = output.split(from).join(to)
  }
  return output
}

function sanitizeNonPrintable(text: string): string {
  return text.replace(/[^\x20-\x7e]/g, '')
}

function isHumanReadable(text: string): boolean {
  return !/[^\x20-\x7e]/.test(text)
}

function errorCodeOf(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string') return code
  }
  return ''
}

/**
 * Wrap a filesystem failure with actionable guidance. Only the basename is
 * shown: raw Node messages embed absolute temp and project paths.
 */
function filesystemFailure(action: string, target: string, error: unknown): DiskImageError {
  const code = errorCodeOf(error)
  const hint =
    code === 'EACCES' || code === 'EPERM'
      ? 'Check that the folder is writable and try again.'
      : code === 'ENOSPC'
        ? 'Free some disk space and try again.'
        : code === 'ENOENT'
          ? 'Check that the folder exists and try again.'
          : 'Check the folder and try again.'
  return new DiskImageError(`${action} "${basename(target)}". ${hint}`, 'INVALID')
}

async function ensureOutputDir(dir: string): Promise<void> {
  try {
    await mkdir(dir, { recursive: true })
  } catch (error) {
    throw filesystemFailure('Could not create the output folder', dir, error)
  }
}

async function copyImageFile(source: string, target: string): Promise<void> {
  try {
    await copyFile(source, target)
  } catch (error) {
    throw filesystemFailure('Could not copy the disk image', source, error)
  }
}

function mapFailureCode(text: string): DiskImageErrorCode {
  const lower = text.toLowerCase()
  if (lower.includes('file exists')) return 'DUPLICATE'
  if (
    lower.includes('no space on image') ||
    lower.includes('illegal system t or s') ||
    lower.includes('disk full')
  ) {
    return 'FULL'
  }
  if (
    lower.includes('cannot read image header') ||
    lower.includes('unknown disk image') ||
    lower.includes('bad image') ||
    lower.includes('invalid image')
  ) {
    return 'BAD_IMAGE'
  }
  if (
    lower.includes('file not found') ||
    lower.includes('no such file or directory') ||
    lower.includes('cannot read file') ||
    lower.includes('cannot read `') ||
    lower.includes('invalid filename')
  ) {
    return 'NOT_FOUND'
  }
  return 'INVALID'
}

interface RunToolOptions {
  context: string
  tempReplacements?: Array<[string, string]>
}

async function runTool(
  binary: string,
  args: string[],
  cwd: string,
  deps: DiskDeps | undefined,
  options: RunToolOptions
): Promise<RunResult> {
  const runner = deps?.runProcess ?? runProcess
  let result: RunResult
  try {
    result = await runner(binary, args, cwd)
  } catch (error) {
    throw new DiskImageError(`${options.context}: ${messageOf(error)}`, 'SPAWN')
  }

  if (result.error !== undefined) {
    throw new DiskImageError(`${options.context}: ${result.error.trim()}`, 'SPAWN')
  }
  if (result.exitCode !== 0) {
    const replacements = options.tempReplacements ?? []
    const stderr = sanitize(result.stderr, replacements)
    const stdout = sanitize(result.stdout, replacements)
    const stderrLine = firstMeaningfulLine(stderr)
    // A PETSCII file name in stderr can arrive as mojibake. Prefer c1541's
    // human-readable stdout status line in that case, and never leak raw bytes.
    const fileExistsLine = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => /ERR\s*=\s*63,\s*FILE EXISTS/i.test(line))
    const detail =
      (stderrLine && isHumanReadable(stderrLine) ? stderrLine : undefined) ??
      fileExistsLine ??
      (stderrLine ? sanitizeNonPrintable(stderrLine) : undefined) ??
      firstMeaningfulLine(stdout) ??
      'c1541 failed without an error message.'
    throw new DiskImageError(
      `${options.context}: ${detail}`,
      mapFailureCode(`${stderr}\n${stdout}`)
    )
  }
  return result
}

function tempPathFor(target: string): string {
  return join(dirname(target), `.${basename(target)}.tmp-${randomUUID()}`)
}

async function replaceFile(temp: string, target: string, action: string): Promise<void> {
  try {
    await rename(temp, target)
  } catch (error) {
    throw filesystemFailure(action, target, error)
  }
}

/**
 * Create a new image without ever writing the target in place: c1541 formats a
 * same-directory temp, which replaces the target only after it exits cleanly.
 * Any failure deletes the temp and leaves a pre-existing image byte-identical.
 */
export async function createImage(
  imagePath: string,
  format: DiskFormat,
  name: string,
  id?: string,
  deps?: DiskDeps
): Promise<void> {
  const diskName = validateDiskName(name)
  const diskId = validateDiskId(id)
  const binary = resolveBinary(deps)

  const dir = dirname(imagePath)
  // `mkdir -p` creates only the requested output directory. It writes no image
  // data and leaves no stray files behind; c1541 only ever sees the temp path.
  await ensureOutputDir(dir)
  const temp = tempPathFor(imagePath)

  try {
    await runTool(binary, buildC1541Args('create', temp, format, diskName, diskId), dir, deps, {
      context: `Could not create disk image "${basename(imagePath)}"`,
      tempReplacements: [
        [temp, imagePath],
        [imagePath, basename(imagePath)]
      ]
    })
    await replaceFile(temp, imagePath, 'Could not replace the disk image')
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined)
    throw error
  }
}

/**
 * Add a PRG by writing to a copy of the image. A failed write therefore cannot
 * leave a half-updated directory or a mutated BAM behind.
 *
 * Concurrency limitation: this is read-copy-write with no cross-process image
 * lock. Two parallel `addFile` calls for the same image each copy the original
 * and the later rename wins, so one addition can be lost. The UI serialises its
 * own calls (`busy` in DiskImageDialog), and Phase 4 deliberately does not add
 * a lock file for this; document it rather than pretending the operation is
 * transactional across processes.
 */
export async function addFile(
  imagePath: string,
  prgPath: string,
  name?: string,
  deps?: DiskDeps
): Promise<void> {
  const binary = resolveBinary(deps)

  if (!(await isFile(imagePath))) {
    throw new DiskImageError(
      `Disk image not found: ${basename(imagePath)}. Create the image first.`,
      'NOT_FOUND'
    )
  }

  if (!(await isFile(prgPath))) {
    throw new DiskImageError(
      `PRG file not found: ${basename(prgPath)}. Build the project first.`,
      'NOT_FOUND'
    )
  }

  const base = basename(prgPath)
  const defaultName = base.toLowerCase().endsWith('.prg')
    ? base.slice(0, -extname(base).length)
    : base
  const fileName = validateFileName(name ?? defaultName)

  const dir = dirname(imagePath)
  const temp = tempPathFor(imagePath)

  try {
    await copyImageFile(imagePath, temp)
    await runTool(binary, buildC1541Args('add', temp, prgPath, fileName), dir, deps, {
      context: `Could not add "${fileName}" to "${basename(imagePath)}"`,
      tempReplacements: [
        [temp, imagePath],
        [imagePath, basename(imagePath)],
        [prgPath, basename(prgPath)]
      ]
    })
    await replaceFile(temp, imagePath, 'Could not replace the disk image')
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined)
    throw error
  }
}

/** Parse `c1541 <image> -list` output, one directory entry per returned record. */
export function parseC1541List(output: string): DiskFile[] {
  const files: DiskFile[] = []
  for (const line of output.split(/\r?\n/)) {
    // The disk header has a single space before its name ("0 "name" id 2a");
    // directory entries use at least two spaces between blocks and the name.
    const match = /^\s*(\d+)\s{2,}"([^"]*)"(?:\s+(\S+))?/.exec(line)
    if (!match) continue
    const name = match[2].trimEnd()
    if (name === '') continue
    const type = (match[3] ?? 'prg').replace(/^[<*]+|[<*]+$/g, '').toLowerCase()
    files.push({ name, type, blocks: Number(match[1]) })
  }
  return files
}

/** Read the directory without mutating the image. */
export async function listFiles(imagePath: string, deps?: DiskDeps): Promise<DiskFile[]> {
  const binary = resolveBinary(deps)

  if (!(await isFile(imagePath))) {
    throw new DiskImageError(
      `Disk image not found: ${basename(imagePath)}. Create the image first.`,
      'NOT_FOUND'
    )
  }

  const result = await runTool(
    binary,
    buildC1541Args('list', imagePath),
    dirname(imagePath),
    deps,
    {
      context: `Could not list "${basename(imagePath)}"`,
      tempReplacements: [[imagePath, basename(imagePath)]]
    }
  )
  return parseC1541List(result.stdout)
}

/**
 * Extract a file into a same-directory temp, then rename it over the target.
 * A failed extraction therefore leaves any pre-existing output byte-identical
 * and removes only its own temp.
 *
 * Limitation: if the process is killed between c1541 writing the temp and the
 * rename, that `.name.tmp-<uuid>` file is left behind. A UUID suffix makes it
 * harmless (it can never be mistaken for the target or for another operation's
 * temp) and the next successful run replaces the target; it is not cleaned up
 * automatically because deleting a temp we do not own could race a live writer.
 */
export async function extractFile(
  imagePath: string,
  name: string,
  outPath: string,
  deps?: DiskDeps
): Promise<void> {
  const binary = resolveBinary(deps)

  if (!(await isFile(imagePath))) {
    throw new DiskImageError(
      `Disk image not found: ${basename(imagePath)}. Create the image first.`,
      'NOT_FOUND'
    )
  }

  const fileName = validateFileName(name)
  await ensureOutputDir(dirname(outPath))
  const temp = tempPathFor(outPath)

  try {
    await runTool(
      binary,
      buildC1541Args('extract', imagePath, fileName, temp),
      dirname(imagePath),
      deps,
      {
        context: `Could not extract "${fileName}" from "${basename(imagePath)}"`,
        tempReplacements: [
          [temp, basename(outPath)],
          [imagePath, basename(imagePath)],
          [outPath, basename(outPath)]
        ]
      }
    )
    await replaceFile(temp, outPath, 'Could not write the extracted file')
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined)
    throw error
  }
}
