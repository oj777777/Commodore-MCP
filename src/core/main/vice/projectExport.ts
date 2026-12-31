// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash, randomUUID } from 'node:crypto'
import type { Stats } from 'node:fs'
import {
  chmod,
  copyFile,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  statfs,
  unlink,
  writeFile
} from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const DIRECTORY_MODE = 0o700
const FILE_MODE = 0o600
const WINDOWS_ABS = /^[A-Za-z]:[\\/]/

export interface PathPreflightOptions {
  allowExisting?: boolean
  overwrite?: boolean
  expected?: 'file' | 'directory'
}

export interface ProjectPathResult {
  absolute: string
  relative: string
}

export interface ExportedFileResult {
  path: string
  bytes: number
  sha256: string
}

export interface ConfinedDirectoryExportOptions {
  overwrite?: boolean
  directories?: readonly string[]
  preserveExisting?: boolean
}

export interface ConfinedDirectoryFile {
  path: string
  bytes: Uint8Array
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function sentence(message: string): string {
  const trimmed = message.trim()
  if (trimmed === '') return 'The operation failed.'
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function hasGitSegment(value: string): boolean {
  return value
    .replace(/\\/g, '/')
    .split('/')
    .some((segment) => segment.toLowerCase() === '.git')
}

function normalizeRelativePath(value: string, label = 'Project path'): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${label} must be a non-empty relative path.`)
  }
  if (value.includes('\0')) throw new Error(`${label} must not contain NUL bytes.`)
  if (isAbsolute(value) || WINDOWS_ABS.test(value)) {
    throw new Error(`${label} "${value}" must be relative, not absolute.`)
  }
  const slash = value.replace(/\\/g, '/')
  if (hasGitSegment(slash)) {
    throw new Error(`${label} "${value}" must not contain a .git segment.`)
  }
  const raw = slash.split('/')
  if (raw.some((part) => part === '..')) {
    throw new Error(`${label} "${value}" is outside the allowed directory (traversal).`)
  }
  const parts = raw.filter((part) => part.length > 0 && part !== '.')
  if (parts.length === 0) {
    throw new Error(`${label} must name a file or directory inside the root.`)
  }
  if (parts.some((part) => part.length === 0)) {
    throw new Error(`${label} "${value}" contains an empty path segment.`)
  }
  return parts.join('/')
}

async function lstatIfExists(path: string): Promise<Stats | null> {
  try {
    return await lstat(path)
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null
    throw error
  }
}

function isInsideReal(rootReal: string, target: string): boolean {
  const rel = relative(rootReal, target)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

interface RootInfo {
  lexical: string
  real: string
}

async function readRoot(baseDir: string, description: string): Promise<RootInfo> {
  const lexical = resolve(baseDir)
  let info: Stats
  try {
    info = await stat(lexical)
  } catch (error) {
    throw new Error(`${description} "${baseDir}" does not exist or cannot be read.`, {
      cause: error
    })
  }
  if (!info.isDirectory()) {
    throw new Error(`${description} "${baseDir}" must be a directory.`)
  }
  const real = await realpath(lexical)
  return { lexical, real }
}

interface InspectedPath {
  absolute: string
  relative: string
  existing: Stats | null
}

async function inspectPath(
  root: RootInfo,
  relativePath: string,
  expected: 'file' | 'directory',
  label: string,
  rootDescription: string
): Promise<InspectedPath> {
  const normalized = normalizeRelativePath(relativePath, label)
  const absolute = resolve(root.lexical, normalized)
  const lexicalRel = relative(root.lexical, absolute)
  if (lexicalRel === '..' || lexicalRel.startsWith(`..${sep}`) || isAbsolute(lexicalRel)) {
    throw new Error(`${label} "${relativePath}" is outside the ${rootDescription}.`)
  }
  const parts = normalized.split('/')
  let current = root.lexical
  let nearestExisting = root.lexical
  for (const part of parts.slice(0, -1)) {
    current = join(current, part)
    const info = await lstatIfExists(current)
    if (!info) break
    if (info.isSymbolicLink()) {
      throw new Error(
        `${label} "${relativePath}" uses a symlink in its parent directory, which is not allowed.`
      )
    }
    if (!info.isDirectory()) {
      throw new Error(`${label} "${relativePath}" has a parent that is not a directory.`)
    }
    nearestExisting = current
  }
  const nearestReal = await realpath(nearestExisting)
  if (!isInsideReal(root.real, nearestReal)) {
    throw new Error(`${label} "${relativePath}" resolves outside the ${rootDescription}.`)
  }
  const existing = await lstatIfExists(absolute)
  if (existing) {
    if (existing.isSymbolicLink()) {
      throw new Error(`${label} "${relativePath}" is a symlink, which is not allowed.`)
    }
    if (expected === 'file' && !existing.isFile()) {
      throw new Error(
        `${label} "${relativePath}" exists but is not a regular file; remove or rename the conflicting path and retry.`
      )
    }
    if (expected === 'directory' && !existing.isDirectory()) {
      throw new Error(
        `${label} "${relativePath}" exists but is not a directory; remove or rename the conflicting path and retry.`
      )
    }
    const targetReal = await realpath(absolute)
    if (!isInsideReal(root.real, targetReal)) {
      throw new Error(`${label} "${relativePath}" resolves outside the ${rootDescription}.`)
    }
  }
  return { absolute, relative: normalized, existing }
}

async function ensureSafeDirectories(
  root: RootInfo,
  directory: string,
  label: string,
  rootDescription: string,
  created: string[]
): Promise<void> {
  const lexicalRel = relative(root.lexical, directory)
  if (lexicalRel === '..' || lexicalRel.startsWith(`..${sep}`) || isAbsolute(lexicalRel)) {
    throw new Error(`${label} is outside the ${rootDescription}.`)
  }
  if (lexicalRel === '') return
  let current = root.lexical
  for (const part of lexicalRel.split(sep).filter((entry) => entry.length > 0)) {
    current = join(current, part)
    let info = await lstatIfExists(current)
    if (!info) {
      try {
        await mkdir(current, { mode: DIRECTORY_MODE })
        created.push(current)
      } catch (error) {
        if (errorCode(error) !== 'EEXIST') throw error
      }
      info = await lstatIfExists(current)
      if (!info) {
        throw new Error(`Could not create directory "${current}".`)
      }
      await chmod(current, DIRECTORY_MODE).catch(() => undefined)
    }
    if (info.isSymbolicLink()) {
      throw new Error(`${label} uses a symlink in its parent directory, which is not allowed.`)
    }
    if (!info.isDirectory()) {
      throw new Error(`${label} has a parent that is not a directory.`)
    }
  }
  const real = await realpath(directory)
  if (!isInsideReal(root.real, real)) {
    throw new Error(`${label} resolves outside the ${rootDescription}.`)
  }
}

async function cleanupCreatedDirectories(paths: string[]): Promise<void> {
  for (const directory of [...paths].reverse()) {
    try {
      const info = await lstatIfExists(directory)
      if (!info || info.isSymbolicLink() || !info.isDirectory()) continue
      await rmdir(directory)
    } catch {
      // Best effort: non-empty directories and already-removed parents are left alone.
    }
  }
}

function conflictError(label: string, relativePath: string): Error {
  return new Error(
    `${label} "${relativePath}" already exists; choose another path or set overwrite:true to replace it.`
  )
}

function wrapWriteError(error: unknown, label: string, relativePath: string): Error {
  if (
    error instanceof Error &&
    /already exists|symlink|outside|not a regular file|not a directory|must not|must be|traversal/i.test(
      error.message
    )
  ) {
    return error
  }
  const code = errorCode(error)
  if (code === 'ENOSPC' || code === 'EDQUOT') {
    return new Error(
      `Could not write ${label} "${relativePath}": not enough free disk space after cleanup; free disk space and retry.`,
      { cause: error }
    )
  }
  return new Error(`Could not write ${label} "${relativePath}": ${sentence(errorMessage(error))}`, {
    cause: error
  })
}

/** Namespaced short temporary name owned by the current process. */
export function artifactTempName(prefix: 'tmp' | 'del' | 'bak' = 'tmp', extension = ''): string {
  const suffix = extension === '' ? '' : extension.startsWith('.') ? extension : `.${extension}`
  return `.${prefix}-${process.pid}-${randomUUID()}${suffix}`
}

async function writeTempFile(directory: string, bytes: Uint8Array): Promise<string> {
  const temporary = join(directory, artifactTempName('tmp'))
  try {
    await writeFile(temporary, bytes, { mode: FILE_MODE, flag: 'wx' })
    await chmod(temporary, FILE_MODE).catch(() => undefined)
    return temporary
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined)
    throw error
  }
}

async function installExclusive(
  temporary: string,
  target: string,
  bytes: Uint8Array,
  label: string,
  relativePath: string
): Promise<void> {
  try {
    try {
      await link(temporary, target)
      await chmod(target, FILE_MODE).catch(() => undefined)
      return
    } catch (error) {
      const code = errorCode(error)
      if (code === 'EEXIST') throw conflictError(label, relativePath)
      if (code !== 'EPERM' && code !== 'EACCES' && code !== 'ENOSYS' && code !== 'EXDEV') {
        throw error
      }
    }
    let handle
    try {
      handle = await open(target, 'wx', FILE_MODE)
      await handle.writeFile(bytes)
      await handle.chmod(FILE_MODE).catch(() => undefined)
    } catch (error) {
      await handle?.close().catch(() => undefined)
      if (errorCode(error) === 'EEXIST') throw conflictError(label, relativePath)
      if (handle !== undefined) await unlink(target).catch(() => undefined)
      throw error
    }
    await handle?.close().catch(() => undefined)
  } catch (error) {
    if (error instanceof Error && /already exists/.test(error.message)) throw error
    throw error
  }
}

/**
 * Validate and resolve a project-relative path without following symlinks.
 * Absolute paths, traversal, NUL, `.git` segments, symlink ancestors/finals,
 * non-regular files and file/directory mismatches are rejected before writes.
 */
export async function preflightProjectPath(
  projectDir: string,
  relativePath: string,
  options: PathPreflightOptions = {}
): Promise<ProjectPathResult> {
  const root = await readRoot(projectDir, 'Project directory')
  const expected = options.expected ?? 'file'
  const inspect = await inspectPath(
    root,
    relativePath,
    expected,
    'Project path',
    'project directory'
  )
  const allowExisting = options.allowExisting === true || options.overwrite === true
  if (inspect.existing && !allowExisting) {
    throw conflictError('Project path', inspect.relative)
  }
  return { absolute: inspect.absolute, relative: inspect.relative }
}

/** Atomically write one project file, refusing overwrite unless explicit. */
export async function writeProjectExport(
  projectDir: string,
  relativePath: string,
  bytes: Uint8Array,
  options: { overwrite?: boolean } = {}
): Promise<ExportedFileResult> {
  const root = await readRoot(projectDir, 'Project directory')
  const overwrite = options.overwrite === true
  const inspect = await inspectPath(
    root,
    relativePath,
    'file',
    'Project export path',
    'project directory'
  )
  if (inspect.existing && !overwrite) {
    throw conflictError('Project export path', inspect.relative)
  }
  const createdDirs: string[] = []
  let temporary: string | undefined
  try {
    await ensureSafeDirectories(
      root,
      dirname(inspect.absolute),
      'Project export path',
      'project directory',
      createdDirs
    )
    const current = await lstatIfExists(inspect.absolute)
    if (current) {
      if (current.isSymbolicLink()) {
        throw new Error(
          `Project export path "${inspect.relative}" is a symlink, which is not allowed.`
        )
      }
      if (!current.isFile()) {
        throw new Error(
          `Project export path "${inspect.relative}" exists but is not a regular file.`
        )
      }
      if (!overwrite) throw conflictError('Project export path', inspect.relative)
    }
    temporary = await writeTempFile(dirname(inspect.absolute), bytes)
    if (overwrite) {
      await rename(temporary, inspect.absolute)
      temporary = undefined
      await chmod(inspect.absolute, FILE_MODE).catch(() => undefined)
    } else {
      await installExclusive(
        temporary,
        inspect.absolute,
        bytes,
        'Project export path',
        inspect.relative
      )
      await rm(temporary, { force: true }).catch(() => undefined)
      temporary = undefined
    }
    return {
      path: inspect.absolute,
      bytes: bytes.byteLength,
      sha256: sha256Hex(bytes)
    }
  } catch (error) {
    if (temporary !== undefined) await rm(temporary, { force: true }).catch(() => undefined)
    await cleanupCreatedDirectories(createdDirs)
    throw wrapWriteError(error, 'project export', inspect.relative)
  }
}

export interface ProjectExportGroupFile {
  path: string
  bytes: Uint8Array
}

interface GroupExportEntry {
  absolute: string
  relative: string
  bytes: Uint8Array
  temp?: string
}

interface GroupBackup {
  target: string
  backup: string
}

/**
 * Atomically commit a small group of related project files (for example a PNG
 * and its sibling crop sidecar). Every target is preflighted before writes;
 * overwrite:false installs exclusively and rolls back any committed member,
 * temp files or created parent directories on failure; overwrite:true backs up
 * existing regular files by rename and restores the exact previous pair if any
 * commit fails. Restore/cleanup failures are reported with preserved backup
 * paths and are never silently swallowed.
 */
export async function writeProjectExportGroup(
  projectDir: string,
  files: ReadonlyArray<ProjectExportGroupFile>,
  options: { overwrite?: boolean } = {}
): Promise<ExportedFileResult[]> {
  const overwrite = options.overwrite === true
  if (files.length === 0) return []
  const root = await readRoot(projectDir, 'Project directory')
  const entries: GroupExportEntry[] = []
  const seen = new Set<string>()
  for (const file of files) {
    const inspect = await inspectPath(
      root,
      file.path,
      'file',
      'Project export path',
      'project directory'
    )
    if (seen.has(inspect.relative)) {
      throw new Error(`Project export path "${inspect.relative}" is duplicated.`)
    }
    seen.add(inspect.relative)
    if (inspect.existing && !overwrite) {
      throw conflictError('Project export path', inspect.relative)
    }
    entries.push({ absolute: inspect.absolute, relative: inspect.relative, bytes: file.bytes })
  }
  for (const entry of entries) {
    for (const other of entries) {
      if (entry !== other && other.relative.startsWith(`${entry.relative}/`)) {
        throw new Error(
          `Project export path "${other.relative}" conflicts with file "${entry.relative}" used as a directory.`
        )
      }
    }
  }

  const createdDirs: string[] = []
  const backups: GroupBackup[] = []
  const committed: string[] = []
  let activeRelative = entries[0]!.relative

  try {
    for (const entry of entries) {
      activeRelative = entry.relative
      await ensureSafeDirectories(
        root,
        dirname(entry.absolute),
        'Project export path',
        'project directory',
        createdDirs
      )
    }
    for (const entry of entries) {
      activeRelative = entry.relative
      entry.temp = await writeTempFile(dirname(entry.absolute), entry.bytes)
    }

    if (overwrite) {
      for (const entry of entries) {
        activeRelative = entry.relative
        const current = await lstatIfExists(entry.absolute)
        if (!current) continue
        if (current.isSymbolicLink()) {
          throw new Error(
            `Project export path "${entry.relative}" is a symlink, which is not allowed.`
          )
        }
        if (!current.isFile()) {
          throw new Error(
            `Project export path "${entry.relative}" exists but is not a regular file; remove or rename the conflicting path and retry.`
          )
        }
        const backup = join(dirname(entry.absolute), artifactTempName('bak'))
        await rename(entry.absolute, backup)
        backups.push({ target: entry.absolute, backup })
      }
    } else {
      for (const entry of entries) {
        activeRelative = entry.relative
        const current = await lstatIfExists(entry.absolute)
        if (!current) continue
        if (current.isSymbolicLink()) {
          throw new Error(
            `Project export path "${entry.relative}" is a symlink, which is not allowed.`
          )
        }
        if (!current.isFile()) {
          throw new Error(
            `Project export path "${entry.relative}" exists but is not a regular file; remove or rename the conflicting path and retry.`
          )
        }
        throw conflictError('Project export path', entry.relative)
      }
    }

    for (const entry of entries) {
      activeRelative = entry.relative
      const temporary = entry.temp
      if (temporary === undefined) {
        throw new Error(`Project export temp file for "${entry.relative}" is missing.`)
      }
      if (overwrite) {
        const current = await lstatIfExists(entry.absolute)
        if (current) {
          if (current.isSymbolicLink()) {
            throw new Error(
              `Project export path "${entry.relative}" is a symlink, which is not allowed.`
            )
          }
          if (!current.isFile()) {
            throw new Error(
              `Project export path "${entry.relative}" exists but is not a regular file; remove or rename the conflicting path and retry.`
            )
          }
          throw new Error(
            `Project export path "${entry.relative}" changed during export; retry the export.`
          )
        }
        await rename(temporary, entry.absolute)
        entry.temp = undefined
        committed.push(entry.absolute)
        await chmod(entry.absolute, FILE_MODE).catch(() => undefined)
      } else {
        await installExclusive(
          temporary,
          entry.absolute,
          entry.bytes,
          'Project export path',
          entry.relative
        )
        committed.push(entry.absolute)
        await chmod(entry.absolute, FILE_MODE).catch(() => undefined)
      }
    }

    for (const entry of entries) {
      if (entry.temp === undefined) continue
      activeRelative = entry.relative
      await rm(entry.temp, { force: true })
      entry.temp = undefined
    }
  } catch (error) {
    const cleanupIssues: string[] = []
    for (const target of [...committed].reverse()) {
      try {
        const info = await lstatIfExists(target)
        if (!info) continue
        if (info.isDirectory() && !info.isSymbolicLink()) {
          cleanupIssues.push(
            `Could not roll back project export "${target}": it is now a directory; remove it manually.`
          )
          continue
        }
        await rm(target, { force: true })
      } catch (cleanupError) {
        cleanupIssues.push(
          `Could not roll back project export "${target}": ${sentence(errorMessage(cleanupError))}`
        )
      }
    }
    for (const record of [...backups].reverse()) {
      try {
        await rename(record.backup, record.target)
      } catch (restoreError) {
        cleanupIssues.push(
          `Project export backup "${record.backup}" could not be restored to "${record.target}": ${sentence(errorMessage(restoreError))} The backup remains at "${record.backup}"; restore or remove it manually.`
        )
      }
    }
    for (const entry of entries) {
      if (entry.temp === undefined) continue
      try {
        await rm(entry.temp, { force: true })
      } catch (cleanupError) {
        cleanupIssues.push(
          `Could not remove project export temp "${entry.temp}": ${sentence(errorMessage(cleanupError))}`
        )
      }
    }
    for (const directory of [...createdDirs].reverse()) {
      try {
        const info = await lstatIfExists(directory)
        if (!info) continue
        if (info.isSymbolicLink() || !info.isDirectory()) continue
        await rmdir(directory)
      } catch (cleanupError) {
        if (errorCode(cleanupError) === 'ENOENT') continue
        cleanupIssues.push(
          `Could not remove created project export directory "${directory}": ${sentence(errorMessage(cleanupError))}`
        )
      }
    }
    const wrapped = wrapWriteError(error, 'project export', activeRelative)
    if (cleanupIssues.length > 0) {
      throw new Error(`${wrapped.message} ${cleanupIssues.join(' ')}`, { cause: error })
    }
    throw wrapped
  }

  const backupRemovalIssues: string[] = []
  for (const record of backups) {
    try {
      await rm(record.backup, { force: true })
    } catch (error) {
      backupRemovalIssues.push(
        `Project export backup "${record.backup}" could not be removed: ${sentence(errorMessage(error))} Remove the backup manually.`
      )
    }
  }
  if (backupRemovalIssues.length > 0) {
    throw new Error(
      `Project export ${entries.map((entry) => `"${entry.relative}"`).join(' and ')} was written, but ${backupRemovalIssues.join(' ')}`
    )
  }

  return entries.map((entry) => ({
    path: entry.absolute,
    bytes: entry.bytes.byteLength,
    sha256: sha256Hex(entry.bytes)
  }))
}

async function copyExistingTree(source: string, destination: string): Promise<void> {
  const entries = await readdir(source, { withFileTypes: true })
  for (const entry of entries) {
    const from = join(source, entry.name)
    const to = join(destination, entry.name)
    const info = await lstat(from)
    if (info.isSymbolicLink()) {
      throw new Error(
        `Existing export target contains a symlink ("${entry.name}"), which is not allowed.`
      )
    }
    if (info.isDirectory()) {
      await mkdir(to, { mode: DIRECTORY_MODE })
      await chmod(to, DIRECTORY_MODE).catch(() => undefined)
      await copyExistingTree(from, to)
    } else if (info.isFile()) {
      await copyFile(from, to)
      await chmod(to, info.mode & 0o777).catch(() => undefined)
    } else {
      throw new Error(
        `Existing export target contains a non-regular entry ("${entry.name}"), which is not allowed.`
      )
    }
  }
}

async function ensureStageDirectory(stage: string, relativeFile: string): Promise<void> {
  const parts = relativeFile.split('/').slice(0, -1)
  let current = stage
  for (const part of parts) {
    current = join(current, part)
    let info = await lstatIfExists(current)
    if (!info) {
      await mkdir(current, { mode: DIRECTORY_MODE })
      await chmod(current, DIRECTORY_MODE).catch(() => undefined)
      info = await lstatIfExists(current)
    }
    if (!info || info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error(`Export staging directory "${current}" is not a safe directory.`)
    }
  }
}

/**
 * Atomically export a directory bundle. The staged tree is built in the target
 * parent, written with 0600 files/0700 dirs, and renamed into place. Existing
 * targets are backed up and restored on failure; unrelated files are preserved.
 */
export async function writeConfinedDirectoryExport(
  baseDir: string,
  relativePath: string,
  files: ReadonlyArray<ConfinedDirectoryFile>,
  options: ConfinedDirectoryExportOptions = {}
): Promise<ExportedFileResult[]> {
  const root = await readRoot(baseDir, 'Export root')
  const overwrite = options.overwrite === true
  const target = await inspectPath(
    root,
    relativePath,
    'directory',
    'Export directory',
    'export root'
  )
  const normalizedFiles = files.map((file) => ({
    path: normalizeRelativePath(file.path, 'Export file path'),
    bytes: file.bytes
  }))
  const seenFiles = new Set<string>()
  for (const file of normalizedFiles) {
    if (seenFiles.has(file.path)) {
      throw new Error(`Export file path "${file.path}" is duplicated.`)
    }
    seenFiles.add(file.path)
  }
  for (const file of normalizedFiles) {
    const parts = file.path.split('/')
    for (let index = 1; index < parts.length; index += 1) {
      const prefix = parts.slice(0, index).join('/')
      if (seenFiles.has(prefix)) {
        throw new Error(
          `Export file path "${file.path}" conflicts with file "${prefix}" used as a directory.`
        )
      }
    }
  }
  const extraDirectories = (options.directories ?? []).map((directory) =>
    normalizeRelativePath(directory, 'Export directory path')
  )
  for (const directory of extraDirectories) {
    if (seenFiles.has(directory)) {
      throw new Error(`Export directory "${directory}" conflicts with a file path.`)
    }
    for (const file of normalizedFiles) {
      if (file.path === directory || directory.startsWith(`${file.path}/`)) {
        throw new Error(`Export directory "${directory}" conflicts with a file path.`)
      }
    }
  }

  let existingPlannedConflict = false
  for (const file of normalizedFiles) {
    const fullPath = `${target.relative}/${file.path}`
    const inspect = await inspectPath(root, fullPath, 'file', 'Export file path', 'export root')
    if (inspect.existing && !overwrite) existingPlannedConflict = true
  }
  for (const directory of extraDirectories) {
    await inspectPath(
      root,
      `${target.relative}/${directory}`,
      'directory',
      'Export directory path',
      'export root'
    )
  }
  if (existingPlannedConflict) {
    throw conflictError('Export directory', target.relative)
  }

  const createdDirs: string[] = []
  const parent = dirname(target.absolute)
  let stage: string | undefined
  let backup: string | undefined
  let backupToRemove: string | undefined
  let committed = false
  let result: ExportedFileResult[] | undefined
  try {
    await ensureSafeDirectories(root, parent, 'Export directory', 'export root', createdDirs)
    stage = join(parent, artifactTempName('tmp'))
    await mkdir(stage, { mode: DIRECTORY_MODE })
    await chmod(stage, DIRECTORY_MODE).catch(() => undefined)
    const targetInfo = await lstatIfExists(target.absolute)
    if (targetInfo) {
      if (targetInfo.isSymbolicLink()) {
        throw new Error(`Export directory "${target.relative}" is a symlink, which is not allowed.`)
      }
      if (!targetInfo.isDirectory()) {
        throw new Error(`Export directory "${target.relative}" exists but is not a directory.`)
      }
      if (options.preserveExisting !== false) await copyExistingTree(target.absolute, stage)
    }
    for (const directory of extraDirectories) {
      await ensureStageDirectory(stage, `${directory}/placeholder`)
    }
    for (const file of normalizedFiles) {
      await ensureStageDirectory(stage, file.path)
      const stagePath = join(stage, ...file.path.split('/'))
      const temporary = await writeTempFile(dirname(stagePath), file.bytes)
      try {
        await rename(temporary, stagePath)
        await chmod(stagePath, FILE_MODE).catch(() => undefined)
      } catch (error) {
        await rm(temporary, { force: true }).catch(() => undefined)
        throw error
      }
    }

    const currentTarget = await lstatIfExists(target.absolute)
    if (currentTarget) {
      if (!overwrite && target.existing === null) {
        throw conflictError('Export directory', target.relative)
      }
      if (currentTarget.isSymbolicLink()) {
        throw new Error(`Export directory "${target.relative}" is a symlink, which is not allowed.`)
      }
      if (!currentTarget.isDirectory()) {
        throw new Error(`Export directory "${target.relative}" exists but is not a directory.`)
      }
      const backupPath = join(parent, artifactTempName('bak'))
      await rename(target.absolute, backupPath)
      backup = backupPath
      await rename(stage, target.absolute)
      stage = undefined
      committed = true
      backupToRemove = backup
      backup = undefined
    } else {
      await rename(stage, target.absolute)
      stage = undefined
      committed = true
    }
    result = normalizedFiles.map((file) => ({
      path: join(target.absolute, ...file.path.split('/')),
      bytes: file.bytes.byteLength,
      sha256: sha256Hex(file.bytes)
    }))
  } catch (error) {
    if (stage !== undefined)
      await rm(stage, { recursive: true, force: true }).catch(() => undefined)
    let restoreFailure: unknown
    if (backup !== undefined) {
      try {
        await rename(backup, target.absolute)
        backup = undefined
      } catch (restoreError) {
        restoreFailure = restoreError
      }
    }
    if (!committed) await cleanupCreatedDirectories(createdDirs)
    const wrapped = wrapWriteError(error, 'export directory', target.relative)
    if (restoreFailure !== undefined) {
      throw new Error(
        `${wrapped.message} The original export backup could not be restored and remains at "${backup}": ${sentence(errorMessage(restoreFailure))} Restore or remove the backup manually.`,
        { cause: error }
      )
    }
    throw wrapped
  }
  if (backupToRemove !== undefined) {
    try {
      await rm(backupToRemove, { recursive: true, force: true })
    } catch (error) {
      throw new Error(
        `Export directory "${target.relative}" was written, but its backup "${backupToRemove}" could not be removed: ${sentence(errorMessage(error))} Remove the backup manually.`,
        { cause: error }
      )
    }
  }
  return result as ExportedFileResult[]
}

/** Atomically write a directory bundle into a confined project directory. */
export async function writeProjectDirectoryExport(
  projectDir: string,
  relativePath: string,
  files: ReadonlyArray<{ path: string; bytes: Uint8Array }>,
  options: { overwrite?: boolean } = {}
): Promise<ExportedFileResult[]> {
  return writeConfinedDirectoryExport(projectDir, relativePath, files, options)
}

const UUID_PATTERN = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}'
const PID_ARTIFACT_TEMP_PATTERN = new RegExp(
  `^(?:.*\\.)?(?:tmp|del|bak)-([A-Za-z0-9._]+)-${UUID_PATTERN}(?:\\.[A-Za-z0-9._-]+)?$`
)
const SHARED_SNAPSHOT_TEMP_PATTERN = /^commodore-snapshot-(\d+)-/
const MAX_PID = 2_147_483_647

function isOwnedArtifactTempName(name: string): boolean {
  return PID_ARTIFACT_TEMP_PATTERN.test(name)
}

function isOwnedSharedTempName(name: string): boolean {
  return SHARED_SNAPSHOT_TEMP_PATTERN.test(name)
}

function ownedTempOwnerPid(name: string): number | null {
  const slot =
    PID_ARTIFACT_TEMP_PATTERN.exec(name)?.[1] ?? SHARED_SNAPSHOT_TEMP_PATTERN.exec(name)?.[1]
  if (slot === undefined || !/^\d+$/.test(slot)) return null
  const pid = Number(slot)
  return Number.isInteger(pid) && pid > 0 && pid <= MAX_PID ? pid : null
}

function processIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid > MAX_PID) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return errorCode(error) !== 'ESRCH'
  }
}

/**
 * Remove stale tool-owned temporary files/directories older than process
 * startup. Symlinks are never followed, unrelated user files are ignored, and
 * entries owned by a still-live process are preserved.
 */
export async function sweepSessionOrphans(
  artifactRoot: string,
  tempDir: string,
  processStartMs: number
): Promise<{ removed: string[]; warnings: string[] }> {
  const removed: string[] = []
  const warnings: string[] = []
  const cutoff = Number.isFinite(processStartMs) ? processStartMs : Date.now()

  async function removeOwned(path: string, name: string, info: Stats): Promise<boolean> {
    const ownerPid = ownedTempOwnerPid(name)
    if (ownerPid !== null && processIsAlive(ownerPid)) return false
    if (info.mtimeMs >= cutoff) return false
    try {
      await rm(path, { recursive: true, force: true })
      removed.push(path)
      return true
    } catch (error) {
      warnings.push(`Could not remove stale temp "${path}": ${sentence(errorMessage(error))}`)
      return false
    }
  }

  async function scanArtifactDirectory(directory: string): Promise<void> {
    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') {
        warnings.push(
          `Could not scan artifact directory "${directory}": ${sentence(errorMessage(error))}`
        )
      }
      return
    }
    for (const entry of entries) {
      const path = join(directory, entry.name)
      let info: Stats
      try {
        info = await lstat(path)
      } catch (error) {
        if (errorCode(error) !== 'ENOENT') {
          warnings.push(
            `Could not inspect temp candidate "${path}": ${sentence(errorMessage(error))}`
          )
        }
        continue
      }
      if (info.isSymbolicLink()) continue
      if (isOwnedArtifactTempName(entry.name)) {
        const removedEntry = await removeOwned(path, entry.name, info)
        if (removedEntry) continue
        if (info.isDirectory()) continue
        continue
      }
      if (info.isDirectory()) await scanArtifactDirectory(path)
    }
  }

  async function scanTempDirectory(directory: string): Promise<void> {
    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') {
        warnings.push(
          `Could not scan temp directory "${directory}": ${sentence(errorMessage(error))}`
        )
      }
      return
    }
    for (const entry of entries) {
      if (!isOwnedSharedTempName(entry.name)) continue
      const path = join(directory, entry.name)
      let info: Stats
      try {
        info = await lstat(path)
      } catch (error) {
        if (errorCode(error) !== 'ENOENT') {
          warnings.push(
            `Could not inspect temp candidate "${path}": ${sentence(errorMessage(error))}`
          )
        }
        continue
      }
      if (info.isSymbolicLink()) continue
      await removeOwned(path, entry.name, info)
    }
  }

  await scanArtifactDirectory(resolve(artifactRoot))
  await scanTempDirectory(resolve(tempDir))
  removed.sort((left, right) => left.localeCompare(right))
  return { removed, warnings }
}

/** Check free disk space before a large write and fail with an actionable error. */
export async function assertDiskSpaceForWrite(
  requiredBytes: number,
  targetDir: string
): Promise<void> {
  if (
    typeof requiredBytes !== 'number' ||
    !Number.isFinite(requiredBytes) ||
    !Number.isInteger(requiredBytes) ||
    requiredBytes < 0
  ) {
    throw new Error('Required write size must be a non-negative integer number of bytes.')
  }
  if (requiredBytes === 0) return
  let current = resolve(targetDir)
  for (;;) {
    let info: Stats | null = null
    try {
      info = await stat(current)
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') {
        throw new Error(
          `Could not inspect disk space at "${current}": ${sentence(errorMessage(error))}`,
          {
            cause: error
          }
        )
      }
    }
    if (info) {
      if (!info.isDirectory()) {
        const parent = dirname(current)
        if (parent === current) {
          throw new Error(`Could not find an existing directory for "${targetDir}".`)
        }
        current = parent
        continue
      }
      let stats
      try {
        stats = await statfs(current)
      } catch (error) {
        throw new Error(
          `Could not check free disk space in "${current}": ${sentence(errorMessage(error))}`,
          {
            cause: error
          }
        )
      }
      const available = Math.floor(Number(stats.bavail) * Number(stats.bsize))
      if (!Number.isFinite(available)) {
        throw new Error(
          `Could not determine free disk space in "${current}"; free disk space and retry.`
        )
      }
      if (requiredBytes > available) {
        throw new Error(
          `Not enough free disk space in "${current}" to write ${requiredBytes} bytes (${available} bytes available); free disk space and retry.`
        )
      }
      return
    }
    const parent = dirname(current)
    if (parent === current) {
      throw new Error(`Could not find an existing directory for "${targetDir}".`)
    }
    current = parent
  }
}
