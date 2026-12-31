// SPDX-License-Identifier: GPL-3.0-or-later
import { extname } from 'node:path'

export const ENTRY_SOURCE_EXTENSIONS = ['.asm', '.bas'] as const

export type EntrySourceExtension = (typeof ENTRY_SOURCE_EXTENSIONS)[number]

export type LexicalEntryPathResult =
  | { ok: true; value: string; extension: EntrySourceExtension }
  | { ok: false; message: string }

function allowedExtension(value: string): EntrySourceExtension | null {
  const extension = extname(value).toLowerCase()
  return extension === '.asm' || extension === '.bas' ? extension : null
}

/**
 * Validate a persisted project-relative entry path. The rules are purely
 * lexical: no filesystem access and no normalisation of invalid input into
 * something acceptable. Valid input is returned unchanged (already POSIX
 * project-relative).
 */
export function validateLexicalEntryPath(
  raw: unknown,
  allowedExtensions: readonly string[] = ENTRY_SOURCE_EXTENSIONS
): LexicalEntryPathResult {
  if (typeof raw !== 'string' || raw.length === 0) {
    return { ok: false, message: 'Entry path must be a non-empty string.' }
  }
  if (raw.includes('\0')) {
    return { ok: false, message: 'Entry path must not contain NUL bytes.' }
  }
  if (raw.includes('\\')) {
    return { ok: false, message: 'Entry path must use POSIX forward slashes.' }
  }
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) {
    return { ok: false, message: 'Entry path must be relative to the project root.' }
  }
  const segments = raw.split('/')
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return {
      ok: false,
      message: 'Entry path must not contain empty, "." or ".." path segments.'
    }
  }
  const extension = extname(raw).toLowerCase()
  const allowed = new Set(allowedExtensions.map((entry) => entry.toLowerCase()))
  if (!allowed.has(extension) || (extension !== '.asm' && extension !== '.bas')) {
    return {
      ok: false,
      message: `Entry path must end with ${allowedExtensions.join(' or ')}.`
    }
  }
  const known = allowedExtension(raw)
  if (known === null) {
    return { ok: false, message: `Entry path must end with ${allowedExtensions.join(' or ')}.` }
  }
  return { ok: true, value: raw, extension: known }
}

/** True when a validated project-relative path names a BASIC source file. */
export function isBasicSourcePath(path: string): boolean {
  return path.toLowerCase().endsWith('.bas')
}

/** True when a validated project-relative path names an assembly source file. */
export function isAsmSourcePath(path: string): boolean {
  return path.toLowerCase().endsWith('.asm')
}
