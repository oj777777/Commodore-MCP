// SPDX-License-Identifier: GPL-3.0-or-later
import type { Dirent } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

/** Hard caps shared by the chat context, MCP resources and project listing. */
export const MAX_PROJECT_FILES = 500
export const MAX_PROJECT_DEPTH = 4
export const SKIPPED_DIRS: ReadonlySet<string> = new Set(['node_modules', '.git', 'build', 'out'])

/**
 * Render a path relative to the project root with forward slashes. Paths that
 * resolve outside the project are rejected instead of leaking a `..` entry.
 */
export function toProjectRelative(projectDir: string, absolute: string): string {
  const root = resolve(projectDir)
  const rel = relative(root, resolve(root, absolute))
  if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) {
    throw new Error(`Path "${rel === '' ? '.' : rel}" is outside the project.`)
  }
  return rel.split(sep).join('/')
}

/**
 * Bounded, deterministic project walk used for chat context and MCP resources:
 * project-relative paths, at most `MAX_PROJECT_FILES` entries, at most four
 * directory levels deep, skipping dependency and output directories, dotfiles
 * and symlinks. Read failures are ignored.
 */
export async function collectProjectFiles(projectDir: string): Promise<string[]> {
  const files: string[] = []

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > MAX_PROJECT_DEPTH || files.length >= MAX_PROJECT_FILES) return

    let entries: Dirent[]
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }

    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))

    for (const entry of entries) {
      if (files.length >= MAX_PROJECT_FILES) return
      if (entry.name.startsWith('.')) continue
      const fullPath = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (SKIPPED_DIRS.has(entry.name)) continue
        await walk(fullPath, depth + 1)
      } else if (entry.isFile()) {
        files.push(toProjectRelative(projectDir, fullPath))
      }
    }
  }

  await walk(projectDir, 0)
  return files
}
