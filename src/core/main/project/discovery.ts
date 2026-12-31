// SPDX-License-Identifier: GPL-3.0-or-later
import { lstatSync, statSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { collectProjectFiles, MAX_PROJECT_DEPTH, SKIPPED_DIRS } from './files'
import { resolveProjectSource, type ProjectSource } from './sourcePath'

export type ProjectSourceDiscoveryResult =
  | {
      ok: true
      source: ProjectSource & { kind: 'asm' | 'basic' }
    }
  | {
      ok: false
      reason: 'missing-project' | 'none' | 'multiple' | 'invalid'
      message: string
      candidates?: string[]
    }


async function findSymlinkSource(
  projectDir: string,
  relativeDir = '',
  depth = 0
): Promise<string | null> {
  if (depth > MAX_PROJECT_DEPTH) return null
  let entries
  try {
    entries = await readdir(relativeDir === '' ? projectDir : join(projectDir, relativeDir), {
      withFileTypes: true
    })
  } catch {
    return null
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const relativePath = relativeDir === '' ? entry.name : `${relativeDir}/${entry.name}`
    if (entry.isSymbolicLink()) {
      const extension = extname(entry.name).toLowerCase()
      if (extension === '.asm' || extension === '.bas') return relativePath
      continue
    }
    if (entry.isDirectory()) {
      if (SKIPPED_DIRS.has(entry.name)) continue
      const found = await findSymlinkSource(projectDir, relativePath, depth + 1)
      if (found !== null) return found
    }
  }
  return null
}

function sourceKind(path: string): 'asm' | 'basic' {
  return extname(path).toLowerCase() === '.bas' ? 'basic' : 'asm'
}

function lstatExists(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

/**
 * One deterministic auto-discovery algorithm shared by init, doctor, session,
 * build/run/reload and project_analyze. Mirrors the established session
 * precedence: main.asm, then main.bas, then the sole bounded recursive source
 * (sorted project-relative POSIX name). Uses the shared confinement helper.
 */
export async function discoverProjectSource(
  projectDir: string
): Promise<ProjectSourceDiscoveryResult> {
  try {
    if (!statSync(projectDir).isDirectory()) {
      return {
        ok: false,
        reason: 'missing-project',
        message: `Project directory "${projectDir}" is not a directory.`
      }
    }
  } catch {
    return {
      ok: false,
      reason: 'missing-project',
      message: `Project directory "${projectDir}" does not exist.`
    }
  }

  for (const candidate of ['main.asm', 'main.bas']) {
    if (!lstatExists(join(projectDir, candidate))) continue
    const resolved = resolveProjectSource(projectDir, candidate, { mustExist: true })
    if (!resolved.ok) {
      return { ok: false, reason: 'invalid', message: resolved.error.message }
    }
    return {
      ok: true,
      source: { ...resolved.source, kind: sourceKind(resolved.source.relativePosixPath) }
    }
  }

  const candidates = (await collectProjectFiles(projectDir))
    .filter((file) => {
      const extension = extname(file).toLowerCase()
      return extension === '.asm' || extension === '.bas'
    })
    .sort()

  if (candidates.length > 1) {
    return {
      ok: false,
      reason: 'multiple',
      message: `Multiple source files found (${candidates.join(', ')}); pass --entry <file> to choose one.`,
      candidates
    }
  }
  if (candidates.length === 0) {
    const symlink = await findSymlinkSource(projectDir)
    if (symlink !== null) {
      return {
        ok: false,
        reason: 'invalid',
        message: `Entry file "${symlink}" is a symlink; use a confined regular source file.`
      }
    }
    return {
      ok: false,
      reason: 'none',
      message: 'No source file found; expected main.asm, main.bas or a single .asm/.bas file.'
    }
  }
  const only = candidates[0] as string
  const resolved = resolveProjectSource(projectDir, only, { mustExist: true })
  if (!resolved.ok) {
    return { ok: false, reason: 'invalid', message: resolved.error.message }
  }
  return {
    ok: true,
    source: { ...resolved.source, kind: sourceKind(resolved.source.relativePosixPath) }
  }
}
