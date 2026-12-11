// SPDX-License-Identifier: GPL-3.0-or-later
import {
  lstat,
  mkdir,
  readdir,
  readFile as readFileNode,
  realpath,
  rename as renameNode,
  stat as statNode,
  writeFile as writeFileNode
} from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import type { FsEntry } from '../shared/types'
import { ProjectError } from './project/manager'

export async function listDir(dir: string): Promise<FsEntry[]> {
  const dirents = await readdir(dir, { withFileTypes: true })
  const entries: FsEntry[] = dirents
    .filter((dirent) => !dirent.name.startsWith('.'))
    .map((dirent) => ({
      name: dirent.name,
      path: join(dir, dirent.name),
      isDir: dirent.isDirectory()
    }))
  entries.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
    return a.name.localeCompare(b.name)
  })
  return entries
}

function isWithin(root: string, candidate: string): boolean {
  if (candidate === root) return true
  const prefix = root.endsWith(sep) ? root : root + sep
  return candidate.startsWith(prefix)
}

// Report only the project-relative part of a rejected path so an error result
// never leaks an absolute host path to the model.
function outsideError(target: string, projectDir: string): ProjectError {
  const rel = relative(resolve(projectDir), resolve(target))
  return new ProjectError(`Path "${rel === '' ? '.' : rel}" is outside the project.`, 'UNWRITABLE')
}

/**
 * Realpath of the nearest ancestor that actually exists. Missing components are
 * not created; we only need a real path to test confinement against.
 */
async function realpathExistingAncestor(target: string): Promise<string> {
  let current = target
  for (;;) {
    try {
      return await realpath(current)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      const parent = dirname(current)
      if (parent === current) throw err
      current = parent
    }
  }
}

async function lstatIfExists(target: string): Promise<Awaited<ReturnType<typeof lstat>> | null> {
  try {
    return await lstat(target)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

/**
 * Confine a path to the project directory.
 *
 * Defence in depth:
 *  1. lexical check against the resolved project root (no symlinks followed);
 *  2. realpath the project root and require the realpath of the nearest
 *     existing ancestor to stay inside it (blocks symlinked parent dirs);
 *  3. reject a symlink as the final component, so reads/writes/renames never
 *     follow a link out of the project (or quietly replace one).
 *
 * We use 'UNWRITABLE' for both read and write violations for consistency: the
 * plan pins it for write, and reusing the same code for a read outside the
 * project keeps the surface small (a caller can tell the two apart from the
 * message).
 */
export async function resolveInsideProject(target: string, projectDir: string): Promise<string> {
  const lexicalRoot = resolve(projectDir)
  const resolved = resolve(target)

  if (!isWithin(lexicalRoot, resolved)) throw outsideError(target, projectDir)

  let realRoot: string
  try {
    realRoot = await realpath(lexicalRoot)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new ProjectError(`Project directory not found: ${lexicalRoot}`, 'NOT_FOUND')
    }
    throw err
  }

  const realAncestor = await realpathExistingAncestor(resolved)
  if (!isWithin(realRoot, realAncestor)) throw outsideError(target, projectDir)

  // The project root itself is trusted (it was realpath'd above); every other
  // final component must not be a symlink.
  if (resolved !== lexicalRoot) {
    const existing = await lstatIfExists(resolved)
    if (existing?.isSymbolicLink()) throw outsideError(target, projectDir)
  }

  return resolved
}

export async function readFile(path: string, projectDir: string): Promise<string> {
  const resolved = await resolveInsideProject(path, projectDir)
  try {
    return await readFileNode(resolved, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new ProjectError(`File not found: ${resolved}`, 'NOT_FOUND')
    }
    throw err
  }
}

export async function writeFile(path: string, projectDir: string, content: string): Promise<void> {
  const resolved = await resolveInsideProject(path, projectDir)
  await mkdir(dirname(resolved), { recursive: true })
  await writeFileNode(resolved, content)
}

/**
 * Write an array of byte values as a true binary file. The client never sends
 * a hex string for binary exports, so there is no lossy text conversion here.
 */
export async function writeBytes(path: string, projectDir: string, bytes: number[]): Promise<void> {
  const resolved = await resolveInsideProject(path, projectDir)
  await mkdir(dirname(resolved), { recursive: true })
  await writeFileNode(resolved, Buffer.from(bytes))
}

export async function statFile(path: string, projectDir: string): Promise<{ mtimeMs: number }> {
  const resolved = await resolveInsideProject(path, projectDir)
  const s = await statNode(resolved)
  return { mtimeMs: s.mtimeMs }
}

/**
 * Move a file or directory within the project. Both paths are confined to
 * `projectDir`. A missing destination parent is created recursively (like
 * `writeFile`); the source is checked first so a failed move never leaves
 * empty destination directories behind.
 */
export async function renamePath(from: string, to: string, projectDir: string): Promise<void> {
  const resolvedFrom = await resolveInsideProject(from, projectDir)
  const resolvedTo = await resolveInsideProject(to, projectDir)

  if (!(await lstatIfExists(resolvedFrom))) {
    const relFrom = relative(resolve(projectDir), resolvedFrom)
    throw new ProjectError(`File not found: ${relFrom}`, 'NOT_FOUND')
  }

  await mkdir(dirname(resolvedTo), { recursive: true })
  await renameNode(resolvedFrom, resolvedTo)
}
