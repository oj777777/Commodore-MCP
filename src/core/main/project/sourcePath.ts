// SPDX-License-Identifier: GPL-3.0-or-later
import { lstatSync, realpathSync, type Stats } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  validateLexicalEntryPath,
  type EntrySourceExtension
} from '../../shared/entryPath'

export type ProjectSourceErrorCode =
  | 'invalid-path'
  | 'outside-project'
  | 'symlink'
  | 'not-found'
  | 'not-regular-file'
  | 'unsupported-extension'
  | 'missing-project-root'

export interface ProjectSourceError {
  code: ProjectSourceErrorCode
  message: string
}

export interface ProjectSource {
  absolutePath: string
  relativePosixPath: string
  extension: EntrySourceExtension
}

export type ProjectSourceResult =
  | { ok: true; source: ProjectSource }
  | { ok: false; error: ProjectSourceError }

export interface ResolveProjectSourceOptions {
  mustExist: boolean
  allowedExtensions?: readonly string[]
}

const DEFAULT_EXTENSIONS = ['.asm', '.bas'] as const
const WINDOWS_DRIVE = /^[A-Za-z]:/

function failure(code: ProjectSourceErrorCode, message: string): ProjectSourceResult {
  return { ok: false, error: { code, message } }
}

function isWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function lstatIfExists(target: string): Stats | null {
  try {
    return lstatSync(target)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return null
    throw error
  }
}

/**
 * Canonicalize the longest existing prefix of a path and append the missing
 * tail. Missing components are never created. Symlinks in the existing prefix
 * are resolved (which is how system ancestors and a symlinked project root are
 * accepted).
 */
function canonicalizeWithMissing(target: string): { canonical: string; existed: boolean } {
  const absolute = resolve(target)
  const missing: string[] = []
  let current = absolute
  for (;;) {
    try {
      const real = realpathSync(current)
      return {
        canonical: missing.length === 0 ? real : resolve(real, ...missing),
        existed: missing.length === 0
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
      const parent = dirname(current)
      if (parent === current) {
        return { canonical: absolute, existed: false }
      }
      missing.unshift(basename(current))
      current = parent
    }
  }
}

interface ValidatedComponents {
  relativePosixPath: string
  segments: string[]
  extension: EntrySourceExtension
}

function validateRelativeComponents(
  raw: unknown,
  allowedExtensions: readonly string[]
): ValidatedComponents | ProjectSourceResult {
  const lexical = validateLexicalEntryPath(raw, allowedExtensions)
  if (!lexical.ok) {
    const unsupported = /must end with/i.test(lexical.message)
    return failure(unsupported ? 'unsupported-extension' : 'invalid-path', lexical.message)
  }
  return {
    relativePosixPath: lexical.value,
    segments: lexical.value.split('/'),
    extension: lexical.extension
  }
}

function isFailure(value: ValidatedComponents | ProjectSourceResult): value is ProjectSourceResult {
  return 'ok' in value && value.ok === false
}

/**
 * Inspect the components below the canonical project root. Every existing
 * component must be a real directory (intermediates) or regular file (final),
 * with no symlink below the root. A missing final file is allowed only for
 * `mustExist: false`.
 */
function validateContainedComponents(
  canonicalRoot: string,
  rootExists: boolean,
  components: ValidatedComponents,
  mustExist: boolean
): ProjectSourceError | null {
  let current = canonicalRoot
  const total = components.segments.length
  for (let index = 0; index < total; index += 1) {
    const segment = components.segments[index] as string
    const isFinal = index === total - 1
    current = join(current, segment)
    let info: Stats | null
    try {
      info = lstatIfExists(current)
    } catch (error) {
      return {
        code: 'invalid-path',
        message: `Could not inspect entry path "${components.relativePosixPath}" (${error instanceof Error ? error.message : String(error)}).`
      }
    }
    if (info === null) {
      if (!rootExists) {
        // The project root itself is planned (init scaffold); nothing below
        // it can exist yet. Keep the planned path without creating anything.
        return null
      }
      if (mustExist) {
        return {
          code: 'not-found',
          message: `Entry file "${components.relativePosixPath}" does not exist.`
        }
      }
      // Missing components are allowed for planned scaffold targets.
      return null
    }
    if (info.isSymbolicLink()) {
      return {
        code: 'symlink',
        message: isFinal
          ? `Entry file "${components.relativePosixPath}" is a symlink; use a confined regular source file.`
          : `Entry path "${components.relativePosixPath}" traverses a symlinked directory component; use a confined regular source file.`
      }
    }
    if (isFinal) {
      if (!info.isFile()) {
        return {
          code: 'not-regular-file',
          message: `Entry "${components.relativePosixPath}" is not a regular file.`
        }
      }
      let real: string
      try {
        real = realpathSync(current)
      } catch (error) {
        return {
          code: 'invalid-path',
          message: `Could not resolve entry "${components.relativePosixPath}" (${error instanceof Error ? error.message : String(error)}).`
        }
      }
      const expected = resolve(canonicalRoot, ...components.segments)
      if (real !== expected || !isWithin(canonicalRoot, real)) {
        return {
          code: 'outside-project',
          message: `Entry "${components.relativePosixPath}" resolves outside the project directory.`
        }
      }
    } else if (!info.isDirectory()) {
      return {
        code: 'invalid-path',
        message: `Entry path "${components.relativePosixPath}" traverses a non-directory component.`
      }
    }
  }
  return null
}

function canonicalizeRoot(projectDir: string):
  | { canonicalRoot: string; lexicalRoot: string; rootExists: boolean }
  | ProjectSourceError {
  if (typeof projectDir !== 'string' || projectDir.length === 0 || projectDir.includes('\0')) {
    return { code: 'invalid-path', message: 'Project directory must be a non-empty path.' }
  }
  const lexicalRoot = resolve(projectDir)
  try {
    const canonical = canonicalizeWithMissing(lexicalRoot)
    return {
      canonicalRoot: canonical.canonical,
      lexicalRoot,
      rootExists: canonical.existed
    }
  } catch (error) {
    return {
      code: 'missing-project-root',
      message: `Could not resolve the project directory "${lexicalRoot}" (${error instanceof Error ? error.message : String(error)}).`
    }
  }
}

/**
 * Synchronous confinement helper for entry-source paths. Validates lexical
 * form, extension and containment, rejecting symlinks below the canonical
 * project root. Supports a not-yet-existing project root for init scaffolding
 * by canonicalizing the nearest existing ancestor. Never creates files or
 * directories.
 */
export function resolveProjectSource(
  projectDir: string,
  input: string,
  options: ResolveProjectSourceOptions
): ProjectSourceResult {
  const allowedExtensions = options.allowedExtensions ?? DEFAULT_EXTENSIONS
  const rootResult = canonicalizeRoot(projectDir)
  if ('code' in rootResult) return { ok: false, error: rootResult }
  const { canonicalRoot, lexicalRoot, rootExists } = rootResult

  if (typeof input !== 'string' || input.length === 0) {
    return failure('invalid-path', 'Entry path must be non-empty.')
  }
  if (input.includes('\0')) {
    return failure('invalid-path', 'Entry path must not contain NUL bytes.')
  }
  if (input.includes('\\') || WINDOWS_DRIVE.test(input)) {
    return failure('invalid-path', 'Entry path must use POSIX forward slashes.')
  }

  let components: ValidatedComponents
  if (isAbsolute(input)) {
    const rawSegments = input.split('/')
    if (rawSegments.some((segment) => segment === '..')) {
      return failure('invalid-path', 'Entry path must not contain ".." traversal segments.')
    }
    const lexicalTarget = resolve(input)
    let candidateRelative: string | null = null
    const fromLexicalRoot = relative(lexicalRoot, lexicalTarget)
    if (isWithin(lexicalRoot, lexicalTarget) && fromLexicalRoot.length > 0) {
      candidateRelative = fromLexicalRoot.split(sep).join('/')
    } else {
      const canonicalTarget = canonicalizeWithMissing(lexicalTarget).canonical
      const fromCanonicalRoot = relative(canonicalRoot, canonicalTarget)
      if (isWithin(canonicalRoot, canonicalTarget) && fromCanonicalRoot.length > 0) {
        candidateRelative = fromCanonicalRoot.split(sep).join('/')
      }
    }
    if (candidateRelative === null) {
      return failure('outside-project', `Entry path "${input}" is outside the project directory.`)
    }
    const validated = validateRelativeComponents(candidateRelative, allowedExtensions)
    if (isFailure(validated)) return validated
    components = validated
  } else {
    if (input.split('/').includes('..')) {
      return failure(
        'outside-project',
        `Entry path "${input}" is outside the project directory (traversal is not allowed).`
      )
    }
    const validated = validateRelativeComponents(input, allowedExtensions)
    if (isFailure(validated)) return validated
    components = validated
  }

  const componentError = validateContainedComponents(
    canonicalRoot,
    rootExists,
    components,
    options.mustExist
  )
  if (componentError) return { ok: false, error: componentError }

  if (options.mustExist && !rootExists) {
    return failure(
      'missing-project-root',
      `Project directory "${lexicalRoot}" does not exist.`
    )
  }

  return {
    ok: true,
    source: {
      absolutePath: resolve(lexicalRoot, ...components.segments),
      relativePosixPath: components.relativePosixPath,
      extension: components.extension
    }
  }
}

export function projectSourceErrorMessage(
  source: ProjectSourceResult,
  fallback = 'Could not resolve the project entry source.'
): string {
  return source.ok ? '' : source.error.message
}

export { failure as projectSourceFailure }
