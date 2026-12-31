// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, realpathSync, type Dirent, type Stats } from 'node:fs'
import {
  chmod,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  unlink,
  writeFile
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { artifactTempName } from './projectExport'

export type ArtifactKind =
  'snapshots' | 'audio' | 'frames' | 'diffs' | 'builds' | 'replays' | 'reports' | 'benchmarks'

export interface ArtifactRef {
  id: string
  kind: ArtifactKind
  path: string
  bytes: number
  sha256: string
  createdAt: string
}

export interface ArtifactStoreOptions {
  projectDir: string
  root?: string
  projectWrite: boolean
}

const CACHE_PARENT = join('.cache', 'commodore-studio-mcp')
const MAX_NAME_LENGTH = 120
const MAX_CAPTURE_FILES = 500
const MAX_CAPTURE_BYTES = 200 * 1024 * 1024
const MANIFEST_KIND: ArtifactKind = 'snapshots'
const CAPTURE_KINDS = ['frames', 'diffs'] as const satisfies readonly ArtifactKind[]
const UNSAFE_NAME_CHARACTERS = /[^A-Za-z0-9._-]/g
const DIRECTORY_MODE = 0o700
const FILE_MODE = 0o600

/**
 * Store for tool-produced files under a per-project cache directory. All names
 * are flat, sanitised components; all resolved paths must stay inside the
 * artifact root, and project exports must additionally stay inside the project.
 */
export class ArtifactStore {
  readonly root: string
  readonly projectDir: string
  private readonly projectWrite: boolean

  constructor(options: ArtifactStoreOptions) {
    this.projectDir = resolve(options.projectDir)
    this.root = options.root ? resolve(options.root) : defaultRoot(this.projectDir)
    this.projectWrite = options.projectWrite
    mkdirSync(this.root, { recursive: true, mode: DIRECTORY_MODE })
  }

  /**
   * Create the kind directory if necessary and return its path. VICE writes
   * directly into these directories, so they must exist before a path is
   * handed out.
   */
  ensureKind(kind: ArtifactKind): string {
    const directory = join(this.root, kind)
    let existing: Stats | null = null
    try {
      existing = lstatSync(directory)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    if (existing) {
      if (existing.isSymbolicLink()) {
        throw new Error(
          `Artifact path "${kind}" uses a symlink or resolves outside the artifact root.`
        )
      }
      if (!existing.isDirectory()) {
        throw new Error(`Artifact path "${kind}" is not a directory.`)
      }
      if (!isInside(this.root, directory)) {
        throw new Error(`Artifact path "${kind}" resolves outside the artifact root.`)
      }
    } else {
      mkdirSync(directory, { recursive: true, mode: DIRECTORY_MODE })
      try {
        chmodSync(directory, DIRECTORY_MODE)
      } catch {
        // Windows does not implement POSIX modes; the directory still exists.
      }
      const info = lstatSync(directory)
      if (info.isSymbolicLink() || !info.isDirectory()) {
        throw new Error(
          `Artifact path "${kind}" uses a symlink or resolves outside the artifact root.`
        )
      }
    }
    return directory
  }

  /** Resolve a flat artifact name inside its (created) kind directory. */
  path(kind: ArtifactKind, name: string): string {
    if (hasGitSegment(name)) {
      throw new Error(`Artifact name "${name}" must not contain a .git segment.`)
    }
    const fileName = sanitiseName(name)
    const directory = this.ensureKind(kind)
    const candidate = join(directory, fileName)
    const finalInfo = lstatIfExistsSync(candidate)
    if (finalInfo) {
      if (finalInfo.isSymbolicLink()) {
        throw new Error(
          `Artifact path "${fileName}" is a symlink or resolves outside the artifact root.`
        )
      }
      if (!finalInfo.isFile()) {
        throw new Error(`Artifact path "${fileName}" exists but is not a regular file.`)
      }
    }
    return candidate
  }

  /** Resolve an existing artifact or project-relative reference for reading. */
  resolveRead(ref: string): string {
    if (!ref) throw new Error('Artifact reference must not be empty.')
    rejectNul(ref, 'Artifact reference')

    let candidate: string
    if (isAbsolute(ref)) {
      candidate = resolve(ref)
    } else {
      const inRoot = resolve(this.root, ref)
      const inProject = resolve(this.projectDir, ref)
      candidate = !pathExists(inRoot) && pathExists(inProject) ? inProject : inRoot
    }

    if (!isInside(this.root, candidate) && !isInside(this.projectDir, candidate)) {
      throw new Error(`Artifact reference "${ref}" is outside the allowed directories.`)
    }
    return candidate
  }

  /**
   * Resolve a path for writing. Artifact writes use the artifact root; project
   * exports use the project directory and require the project write permission.
   */
  resolveWrite(kind: ArtifactKind, nameOrPath: string, project = false): string {
    if (!nameOrPath) throw new Error('Artifact path must not be empty.')
    rejectNul(nameOrPath, 'Artifact path')
    if (hasGitSegment(nameOrPath)) {
      throw new Error(`Artifact path "${nameOrPath}" must not contain a .git segment.`)
    }

    if (project) {
      if (!this.projectWrite) {
        throw new Error(
          'Project export requires the write permission; start the server with --project-write.'
        )
      }
      if (nameOrPath.split(/[\\/]+/).includes('..')) {
        throw new Error(`Artifact path "${nameOrPath}" is outside the project directory.`)
      }
      const candidate = isAbsolute(nameOrPath)
        ? resolve(nameOrPath)
        : resolve(this.projectDir, nameOrPath)
      validateTargetPath(this.projectDir, candidate, nameOrPath, 'the project directory')
      return candidate
    }

    if (isAbsolute(nameOrPath)) {
      const candidate = resolve(nameOrPath)
      if (hasParentSegment(nameOrPath)) {
        throw new Error(`Artifact path "${nameOrPath}" is outside the artifact root.`)
      }
      validateTargetPath(this.root, candidate, nameOrPath, 'the artifact root')
      return candidate
    }

    if (hasParentSegment(nameOrPath)) {
      throw new Error(`Artifact path "${nameOrPath}" is outside the artifact root.`)
    }

    // Artifact names are flat: sanitising the whole name strips any directory
    // components, matching `path()`. Project exports keep their directories.
    const candidate = join(this.ensureKind(kind), sanitiseName(nameOrPath))
    validateTargetPath(this.root, candidate, nameOrPath, 'the artifact root')
    return candidate
  }

  /** Write bytes and return a reference describing the stored artifact. */
  async write(kind: ArtifactKind, name: string, data: Buffer): Promise<ArtifactRef> {
    if (name.includes('\0')) throw new Error('Artifact path must not contain NUL bytes.')
    const target = this.path(kind, name)
    assertInside(this.root, target, 'the artifact root')
    await ensureDirectory(dirname(target))
    await writeAtomically(target, data)
    return describe(
      kind,
      target,
      this.idFor(target),
      await stat(target),
      createHash('sha256').update(data).digest('hex')
    )
  }

  /** Write a JSON sidecar manifest under `snapshots/`. */
  async writeManifest(name: string, manifest: unknown): Promise<string> {
    const fileName = manifestFileName(name)
    const target = this.resolveWrite(MANIFEST_KIND, fileName, false)
    await ensureDirectory(dirname(target))
    const json = `${JSON.stringify(manifest, null, 2)}\n`
    await writeAtomically(target, Buffer.from(json, 'utf8'))
    return target
  }

  /** Read and parse a JSON sidecar manifest with actionable errors. */
  async readManifest(name: string): Promise<unknown> {
    const fileName = manifestFileName(name)
    const target = this.resolveWrite(MANIFEST_KIND, fileName, false)

    let text: string
    try {
      text = await readFile(target, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error(`Artifact manifest "${fileName}" was not found.`, { cause: error })
      }
      throw new Error(`Could not read artifact manifest "${fileName}": ${errorMessage(error)}`, {
        cause: error
      })
    }

    try {
      return JSON.parse(text) as unknown
    } catch (error) {
      throw new Error(`Artifact manifest "${fileName}" contains invalid JSON.`, { cause: error })
    }
  }

  /** List stored files for a kind, oldest first. */
  async list(kind: ArtifactKind): Promise<ArtifactRef[]> {
    const directory = join(this.root, kind)
    const entries = await readDirectory(directory)
    if (!entries) return []

    const refs: ArtifactRef[] = []
    for (const entry of entries) {
      if (!entry.isFile()) continue

      const target = join(directory, entry.name)
      try {
        const info = await stat(target)
        refs.push(describe(kind, target, this.idFor(target), info, await sha256File(target)))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
    }

    return refs.sort(
      (left, right) =>
        Date.parse(left.createdAt) - Date.parse(right.createdAt) || left.id.localeCompare(right.id)
    )
  }

  /**
   * Delete the oldest captures across `frames/` and `diffs/` until their
   * combined contents hold at most 500 files and 200 MB. Snapshots and audio
   * are never touched.
   */
  async pruneCaptures(): Promise<void> {
    const files: Array<{ path: string; size: number; mtimeMs: number; name: string }> = []

    for (const kind of CAPTURE_KINDS) {
      const directory = join(this.root, kind)
      const entries = await readDirectory(directory)
      if (!entries) continue

      for (const entry of entries) {
        if (!entry.isFile()) continue

        const target = join(directory, entry.name)
        try {
          const info = await stat(target)
          files.push({ path: target, size: info.size, mtimeMs: info.mtimeMs, name: entry.name })
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
          throw error
        }
      }
    }

    interface CaptureUnit {
      owner: string
      mtimeMs: number
      name: string
      entries: typeof files
    }
    const byPath = new Map(files.map((file) => [file.path, file]))
    const units = new Map<string, CaptureUnit>()
    const sidecarSuffix = '.crop.json'
    for (const file of files) {
      let ownerPath = file.path
      if (file.name.endsWith(sidecarSuffix)) {
        const basePath = file.path.slice(0, -sidecarSuffix.length)
        const base = byPath.get(basePath)
        if (base && base.name.toLowerCase().endsWith('.png')) ownerPath = basePath
      }
      const existing = units.get(ownerPath)
      const ownerFile = byPath.get(ownerPath) ?? file
      if (existing) {
        existing.entries.push(file)
      } else {
        units.set(ownerPath, {
          owner: ownerPath,
          mtimeMs: ownerFile.mtimeMs,
          name: ownerFile.name,
          entries: [file]
        })
      }
    }

    const ordered = [...units.values()].sort(
      (left, right) => left.mtimeMs - right.mtimeMs || left.name.localeCompare(right.name)
    )
    let totalFiles = files.length
    let totalBytes = files.reduce((sum, file) => sum + file.size, 0)
    for (const unit of ordered) {
      if (totalFiles <= MAX_CAPTURE_FILES && totalBytes <= MAX_CAPTURE_BYTES) break
      for (const entry of unit.entries) {
        try {
          await unlink(entry.path)
          totalBytes -= entry.size
          totalFiles -= 1
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
      }
    }
  }

  private idFor(path: string): string {
    return relative(this.root, path).split(sep).join('/')
  }
}

export function defaultArtifactRoot(projectDir: string): string {
  const hash = createHash('sha256').update(projectDir).digest('hex').slice(0, 16)
  return join(homedir(), CACHE_PARENT, hash)
}

function defaultRoot(projectDir: string): string {
  return defaultArtifactRoot(projectDir)
}

function sanitiseName(value: string): string {
  // Strip directory components first so traversal and absolute paths cannot
  // survive as `.._-prefixed` names, then replace every remaining unsafe byte.
  const flattened = basename(value.replace(/\\/g, '/'))
  const sanitised = flattened.replace(UNSAFE_NAME_CHARACTERS, '_')
  if (!sanitised) throw new Error('Artifact name must not be empty.')
  if (sanitised.length > MAX_NAME_LENGTH) {
    throw new Error(`Artifact name must be ${MAX_NAME_LENGTH} characters or fewer.`)
  }
  if (sanitised === '.' || sanitised === '..') {
    throw new Error(`Artifact name "${sanitised}" is not a usable file name.`)
  }
  return sanitised
}

function hasParentSegment(value: string): boolean {
  return value.split(/[\\/]+/).includes('..')
}

function hasGitSegment(value: string): boolean {
  return value
    .replace(/\\/g, '/')
    .split('/')
    .some((segment) => segment.toLowerCase() === '.git')
}

function lstatIfExistsSync(path: string): Stats | null {
  try {
    return lstatSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

function isInsideLexical(base: string, candidate: string): boolean {
  const rel = relative(resolve(base), resolve(candidate))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function validateTargetPath(
  base: string,
  candidate: string,
  label: string,
  description: string
): void {
  const root = resolve(base)
  const absolute = resolve(candidate)
  if (!isInsideLexical(root, absolute)) {
    throw new Error(`Artifact path "${label}" is outside ${description}.`)
  }
  const rel = relative(root, absolute)
  const parts = rel === '' ? [] : rel.split(sep)
  if (parts.some((part) => part.toLowerCase() === '.git')) {
    throw new Error(`Artifact path "${label}" must not contain a .git segment.`)
  }
  let rootReal: string
  try {
    rootReal = realpathSync.native(root)
  } catch (error) {
    throw new Error(`Artifact path "${label}" is outside ${description}.`, { cause: error })
  }
  let current = root
  let nearestExisting = root
  for (const part of parts.slice(0, -1)) {
    current = join(current, part)
    const info = lstatIfExistsSync(current)
    if (!info) break
    if (info.isSymbolicLink()) {
      throw new Error(`Artifact path "${label}" uses a symlink or resolves outside ${description}.`)
    }
    if (!info.isDirectory()) {
      throw new Error(`Artifact path "${label}" has a parent that is not a directory.`)
    }
    nearestExisting = current
  }
  if (nearestExisting !== root) {
    const nearestReal = realpathSync.native(nearestExisting)
    if (!isInside(rootReal, nearestReal)) {
      throw new Error(`Artifact path "${label}" resolves outside ${description}.`)
    }
  }
  const finalInfo = lstatIfExistsSync(absolute)
  if (finalInfo) {
    if (finalInfo.isSymbolicLink()) {
      throw new Error(`Artifact path "${label}" is a symlink or resolves outside ${description}.`)
    }
    if (!finalInfo.isFile()) {
      throw new Error(`Artifact path "${label}" exists but is not a regular file.`)
    }
    const finalReal = realpathSync.native(absolute)
    if (!isInside(rootReal, finalReal)) {
      throw new Error(`Artifact path "${label}" resolves outside ${description}.`)
    }
  }
}

function manifestFileName(name: string): string {
  const fileName = sanitiseName(name)
  if (/\.json$/i.test(fileName)) return fileName

  const withSuffix = `${fileName}.json`
  if (withSuffix.length > MAX_NAME_LENGTH) {
    throw new Error(`Artifact name must be ${MAX_NAME_LENGTH - 5} characters or fewer.`)
  }
  return withSuffix
}

function rejectNul(value: string, label: string): void {
  if (value.includes('\0')) throw new Error(`${label} must not contain NUL bytes.`)
}

function pathExists(path: string): boolean {
  try {
    realpathSync.native(path)
    return true
  } catch {
    return false
  }
}

/**
 * Resolve a path as far as it exists. Existing ancestors are realpath'd so a
 * symlinked directory cannot hide an escape; missing components stay lexical.
 */
function resolveReal(path: string): string {
  let current = resolve(path)
  const missing: string[] = []

  for (;;) {
    try {
      const real = realpathSync.native(current)
      return missing.length === 0 ? real : join(real, ...missing)
    } catch {
      const parent = dirname(current)
      if (parent === current) return resolve(path)
      missing.unshift(basename(current))
      current = parent
    }
  }
}

function isInside(base: string, candidate: string): boolean {
  const rel = relative(resolveReal(base), resolveReal(candidate))
  if (rel === '') return true
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function assertInside(base: string, candidate: string, description: string): void {
  if (!isInside(base, candidate)) {
    throw new Error(`Artifact path "${candidate}" is outside ${description}.`)
  }
}

async function ensureDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: DIRECTORY_MODE })
  try {
    await chmod(directory, DIRECTORY_MODE)
  } catch {
    // Windows does not implement POSIX modes; the directory still exists.
  }
}

async function writeAtomically(target: string, data: Buffer): Promise<void> {
  const temporary = join(dirname(target), artifactTempName('tmp'))
  try {
    await writeFile(temporary, data, { mode: FILE_MODE })
    await chmod(temporary, FILE_MODE).catch(() => undefined)
    await rename(temporary, target)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined)
    throw error
  }
}

async function readDirectory(directory: string): Promise<Dirent<string>[] | undefined> {
  try {
    return await readdir(directory, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

function describe(
  kind: ArtifactKind,
  path: string,
  id: string,
  info: Stats,
  sha256: string
): ArtifactRef {
  const created = info.birthtimeMs > 0 ? info.birthtime : info.mtime
  return { id, kind, path, bytes: info.size, sha256, createdAt: created.toISOString() }
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256')
  const handle = await open(path, 'r')
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024)
    let position = 0
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position)
      if (bytesRead === 0) break
      hash.update(buffer.subarray(0, bytesRead))
      position += bytesRead
    }
  } finally {
    await handle.close()
  }
  return hash.digest('hex')
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
