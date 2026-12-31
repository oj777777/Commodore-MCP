// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash } from 'node:crypto'
import type { Dirent } from 'node:fs'
import { lstat, readdir, realpath } from 'node:fs/promises'
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path'

/** Hard caps shared by the chat context, MCP resources and project listing. */
export const MAX_PROJECT_FILES = 500
export const MAX_PROJECT_DEPTH = 4
export const MAX_PROJECT_SCAN_ENTRIES = 100000
const SKIPPED_DIRS_ORDER = ['node_modules', '.git', 'build', 'out'] as const
export const SKIPPED_DIRS: ReadonlySet<string> = new Set(SKIPPED_DIRS_ORDER)

const DEFAULT_LIST_LIMIT = 500
const MAX_LIST_LIMIT = 500
const DEFAULT_LIST_MAX_DEPTH = 4
const MAX_LIST_DEPTH = 32
const MAX_LIST_EXTENSIONS = 16
const MAX_EXTENSION_LENGTH = 16
const MAX_LIST_EXCLUDES = 32
const EXTENSION_PATTERN = /^\.?[A-Za-z0-9]+$/
const WINDOWS_ABSOLUTE = /^[A-Za-z]:/
const CURSOR_PATTERN = /^[A-Za-z0-9_-]+$/
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/

/** Effective normalized filters applied to a paginated project listing. */
export interface ProjectListFilters {
  path: string
  extensions: string[]
  exclude: string[]
  maxDepth: number
}

/** One file entry in a paginated project listing. */
export interface ProjectListPageEntry {
  name: string
  path: string
  isDir: false
}

/** One page of a deterministic, filtered project listing. */
export interface ProjectListPage {
  entries: ProjectListPageEntry[]
  total: number
  effectiveOffset: number
  hasMore: boolean
  nextOffset: number | null
  nextCursor: string | null
  effective: {
    path: string
    extensions: string[]
    exclude: string[]
    maxDepth: number
    skippedDirs: string[]
  }
}

/** Strict request accepted by `collectProjectFilesPage`. */
export interface ProjectListRequest {
  limit?: number
  offset?: number
  cursor?: string
  path?: string
  extensions?: string[]
  exclude?: string[]
  maxDepth?: number
}

interface NormalizedListRequest {
  limit: number
  offset: number
  cursor?: string
  filters: ProjectListFilters
}

interface CursorPayload {
  v: 1
  afterPath: string
  filtersHash: string
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code
}

function compareCodePoints(left: string, right: string): number {
  let leftIndex = 0
  let rightIndex = 0
  while (leftIndex < left.length && rightIndex < right.length) {
    const leftPoint = left.codePointAt(leftIndex) as number
    const rightPoint = right.codePointAt(rightIndex) as number
    if (leftPoint !== rightPoint) return leftPoint < rightPoint ? -1 : 1
    leftIndex += leftPoint > 0xffff ? 2 : 1
    rightIndex += rightPoint > 0xffff ? 2 : 1
  }
  if (leftIndex < left.length) return 1
  if (rightIndex < right.length) return -1
  return 0
}

function normalizeRelativePathInput(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(`${label} must be a string.`)
  if (value.includes('\0')) throw new Error(`${label} must not contain NUL bytes.`)
  if (isAbsolute(value) || WINDOWS_ABSOLUTE.test(value)) {
    throw new Error(`${label} "${value}" must be relative to the project root.`)
  }
  if (value.includes('\\')) throw new Error(`${label} must use POSIX forward slashes.`)
  const parts = value.split('/')
  if (parts.some((part) => part === '..')) {
    throw new Error(`${label} "${value}" is outside the project directory (traversal).`)
  }
  return parts.filter((part) => part.length > 0 && part !== '.').join('/')
}

function validateInteger(value: unknown, label: string, minimum: number, maximum?: number): number {
  const bounds = maximum === undefined ? `at least ${minimum}` : `between ${minimum} and ${maximum}`
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new Error(`${label} must be an integer ${bounds}.`)
  }
  if (value < minimum || (maximum !== undefined && value > maximum)) {
    throw new Error(`${label} must be an integer ${bounds}.`)
  }
  return value
}

function parseListRequest(request: unknown): NormalizedListRequest {
  if (typeof request !== 'object' || request === null || Array.isArray(request)) {
    throw new Error('Project list request must be an object.')
  }
  const record = request as Record<string, unknown>
  const allowed = new Set([
    'limit',
    'offset',
    'cursor',
    'path',
    'extensions',
    'exclude',
    'maxDepth'
  ])
  const unknown = Object.keys(record).filter((key) => !allowed.has(key))
  if (unknown.length > 0) {
    throw new Error(`Project list request has unknown field(s): ${unknown.join(', ')}.`)
  }

  const limit =
    record.limit === undefined
      ? DEFAULT_LIST_LIMIT
      : validateInteger(record.limit, 'Project list limit', 1, MAX_LIST_LIMIT)
  const offset =
    record.offset === undefined ? 0 : validateInteger(record.offset, 'Project list offset', 0)
  if (record.offset !== undefined && record.cursor !== undefined) {
    throw new Error(
      'Project list offset and cursor are mutually exclusive; supply one or the other.'
    )
  }

  let cursor: string | undefined
  if (record.cursor !== undefined) {
    if (typeof record.cursor !== 'string' || record.cursor.length === 0) {
      throw new Error('Project list cursor must be a non-empty string.')
    }
    cursor = record.cursor
  }

  let path = ''
  if (record.path !== undefined) {
    path = normalizeRelativePathInput(record.path, 'Project list path')
  }

  let extensions: string[] = []
  if (record.extensions !== undefined) {
    if (!Array.isArray(record.extensions)) {
      throw new Error('Project list extensions must be an array of 1 to 16 extension strings.')
    }
    if (record.extensions.length < 1 || record.extensions.length > MAX_LIST_EXTENSIONS) {
      throw new Error(
        `Project list extensions must contain between 1 and ${MAX_LIST_EXTENSIONS} entries.`
      )
    }
    const normalized = new Set<string>()
    for (const raw of record.extensions) {
      if (
        typeof raw !== 'string' ||
        raw.length < 1 ||
        raw.length > MAX_EXTENSION_LENGTH ||
        !EXTENSION_PATTERN.test(raw)
      ) {
        throw new Error(
          `Project list extension ${JSON.stringify(raw)} must be 1 to ${MAX_EXTENSION_LENGTH} characters matching [A-Za-z0-9]+ with an optional leading dot.`
        )
      }
      normalized.add(`.${raw.replace(/^\./, '').toLowerCase()}`)
    }
    extensions = [...normalized].sort(compareCodePoints)
  }

  let exclude: string[] = []
  if (record.exclude !== undefined) {
    if (!Array.isArray(record.exclude)) {
      throw new Error(
        'Project list exclude must be an array of 1 to 32 project-relative prefixes or directory names.'
      )
    }
    if (record.exclude.length < 1 || record.exclude.length > MAX_LIST_EXCLUDES) {
      throw new Error(
        `Project list exclude must contain between 1 and ${MAX_LIST_EXCLUDES} entries.`
      )
    }
    const normalized = new Set<string>()
    for (const raw of record.exclude) {
      const value = normalizeRelativePathInput(raw, 'Project list exclude entry')
      if (value.length === 0) {
        throw new Error(
          `Project list exclude entry ${JSON.stringify(raw)} must name a project-relative directory or prefix.`
        )
      }
      normalized.add(value)
    }
    exclude = [...normalized].sort(compareCodePoints)
  }

  const maxDepth =
    record.maxDepth === undefined
      ? DEFAULT_LIST_MAX_DEPTH
      : validateInteger(record.maxDepth, 'Project list maxDepth', 1, MAX_LIST_DEPTH)

  return {
    limit,
    offset,
    ...(cursor !== undefined ? { cursor } : {}),
    filters: { path, extensions, exclude, maxDepth }
  }
}

function filtersHashFor(filters: ProjectListFilters): string {
  const canonical = JSON.stringify({
    exclude: filters.exclude,
    extensions: filters.extensions,
    maxDepth: filters.maxDepth,
    path: filters.path
  })
  return createHash('sha256').update(canonical, 'utf8').digest('hex')
}

function encodeProjectListCursor(afterPath: string, filtersHash: string): string {
  return Buffer.from(JSON.stringify({ v: 1, afterPath, filtersHash }), 'utf8').toString('base64url')
}

function decodeProjectListCursor(raw: string): CursorPayload {
  if (!CURSOR_PATTERN.test(raw)) {
    throw new Error('Project list cursor is not valid base64url.')
  }
  let text: string
  try {
    text = Buffer.from(raw, 'base64url').toString('utf8')
  } catch {
    throw new Error('Project list cursor is not valid base64url.')
  }
  if (Buffer.from(text, 'utf8').toString('base64url') !== raw) {
    throw new Error('Project list cursor is not valid base64url.')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error('Project list cursor is not valid JSON.')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(
      'Project list cursor must be a JSON object with exactly the fields v, afterPath and filtersHash.'
    )
  }
  const keys = Object.keys(parsed)
  if (
    keys.length !== 3 ||
    !keys.includes('v') ||
    !keys.includes('afterPath') ||
    !keys.includes('filtersHash')
  ) {
    throw new Error(
      'Project list cursor must contain exactly the fields v, afterPath and filtersHash.'
    )
  }
  const record = parsed as Record<string, unknown>
  if (record.v !== 1) {
    throw new Error(
      `Project list cursor has unsupported version ${JSON.stringify(record.v)}; expected version 1.`
    )
  }
  if (typeof record.afterPath !== 'string' || record.afterPath.length === 0) {
    throw new Error(
      'Project list cursor afterPath must be a non-empty project-relative path string.'
    )
  }
  if (typeof record.filtersHash !== 'string' || !SHA256_HEX_PATTERN.test(record.filtersHash)) {
    throw new Error('Project list cursor filtersHash must be a lowercase SHA-256 hex string.')
  }
  const afterPath = normalizeRelativePathInput(record.afterPath, 'Project list cursor afterPath')
  if (afterPath.length === 0) {
    throw new Error('Project list cursor afterPath must name a project file.')
  }
  if (afterPath !== record.afterPath) {
    throw new Error(
      'Project list cursor afterPath must be a normalized project-relative POSIX path.'
    )
  }
  return { v: 1, afterPath, filtersHash: record.filtersHash }
}

interface ProjectListStart {
  absolute: string
  skipped: boolean
}

async function resolveProjectListStart(
  projectDir: string,
  normalizedPath: string
): Promise<ProjectListStart> {
  const lexicalRoot = resolve(projectDir)
  let realRoot: string
  try {
    realRoot = await realpath(lexicalRoot)
  } catch (error) {
    throw new Error(`Project directory "${projectDir}" does not exist or cannot be read.`, {
      cause: error
    })
  }
  const rootState = await lstat(realRoot)
  if (!rootState.isDirectory()) {
    throw new Error(`Project directory "${projectDir}" must be a directory.`)
  }
  if (normalizedPath === '') return { absolute: lexicalRoot, skipped: false }

  const parts = normalizedPath.split('/')
  const targetLexical = resolve(lexicalRoot, ...parts)
  const lexicalRelative = relative(lexicalRoot, targetLexical)
  if (
    lexicalRelative === '..' ||
    lexicalRelative.startsWith(`..${sep}`) ||
    isAbsolute(lexicalRelative)
  ) {
    throw new Error(`Project list path "${normalizedPath}" is outside the project directory.`)
  }

  let targetState
  try {
    targetState = await lstat(targetLexical)
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      throw new Error(`Project list path "${normalizedPath}" does not exist.`, { cause: error })
    }
    throw new Error(
      `Could not inspect project list path "${normalizedPath}": ${errorMessage(error)}.`,
      { cause: error }
    )
  }
  if (targetState.isSymbolicLink()) {
    throw new Error(
      `Project list path "${normalizedPath}" is a symbolic link, which is not allowed.`
    )
  }
  if (!targetState.isDirectory()) {
    throw new Error(`Project list path "${normalizedPath}" must be a directory.`)
  }

  let targetReal: string
  try {
    targetReal = await realpath(targetLexical)
  } catch (error) {
    throw new Error(
      `Could not resolve project list path "${normalizedPath}": ${errorMessage(error)}.`,
      { cause: error }
    )
  }
  const realRelative = relative(realRoot, targetReal)
  if (realRelative === '..' || realRelative.startsWith(`..${sep}`) || isAbsolute(realRelative)) {
    throw new Error(`Project list path "${normalizedPath}" resolves outside the project directory.`)
  }
  const expectedReal = resolve(realRoot, ...parts)
  if (targetReal !== expectedReal) {
    throw new Error(
      `Project list path "${normalizedPath}" contains a symbolic link, which is not allowed.`
    )
  }
  const skipped = parts.some((part) => part.startsWith('.') || SKIPPED_DIRS.has(part))
  return { absolute: targetLexical, skipped }
}

function matchesExcludedPath(
  relativePath: string,
  isDirectory: boolean,
  exclude: readonly string[]
): boolean {
  if (exclude.length === 0) return false
  const parts = relativePath.split('/')
  const directoryParts = isDirectory ? parts : parts.slice(0, -1)
  for (const exclusion of exclude) {
    if (exclusion.includes('/')) {
      if (relativePath === exclusion || relativePath.startsWith(`${exclusion}/`)) return true
    } else if (directoryParts.includes(exclusion)) {
      return true
    }
  }
  return false
}

function matchesExtensionFilter(name: string, extensions: readonly string[]): boolean {
  if (extensions.length === 0) return true
  return extensions.includes(extname(name).toLowerCase())
}

async function walkProjectFilesPage(
  projectDir: string,
  startAbsolute: string,
  filters: ProjectListFilters,
  visited: { count: number }
): Promise<ProjectListPageEntry[]> {
  const entries: ProjectListPageEntry[] = []

  async function walk(dir: string, relativeDir: string, depth: number): Promise<void> {
    let children: Dirent[]
    try {
      children = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      throw new Error(
        `Could not read project directory "${relativeDir === '' ? '.' : relativeDir}": ${errorMessage(error)}.`,
        { cause: error }
      )
    }
    for (const entry of children) {
      visited.count += 1
      if (visited.count > MAX_PROJECT_SCAN_ENTRIES) {
        throw new Error(
          `Project listing exceeds the maximum scan of ${MAX_PROJECT_SCAN_ENTRIES} entries; narrow the listing with the path or exclude filters.`
        )
      }
      if (entry.name.startsWith('.')) continue
      if (entry.isSymbolicLink()) continue
      const relativePath = relativeDir === '' ? entry.name : `${relativeDir}/${entry.name}`
      if (entry.isDirectory()) {
        if (SKIPPED_DIRS.has(entry.name)) continue
        if (matchesExcludedPath(relativePath, true, filters.exclude)) continue
        if (depth + 1 > filters.maxDepth) continue
        await walk(join(dir, entry.name), relativePath, depth + 1)
      } else if (entry.isFile()) {
        if (matchesExcludedPath(relativePath, false, filters.exclude)) continue
        if (!matchesExtensionFilter(entry.name, filters.extensions)) continue
        entries.push({
          name: entry.name,
          path: toProjectRelative(projectDir, join(dir, entry.name)),
          isDir: false
        })
      }
    }
  }

  await walk(startAbsolute, filters.path, 0)
  entries.sort((left, right) => compareCodePoints(left.path, right.path))
  return entries
}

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

/**
 * Deterministic, strict paginated project listing with path/extension/exclude
 * filters, an immutable skipped-directory set and a bounded scan cap. Cursors
 * are exclusive and bound to the canonical filters hash.
 */
export async function collectProjectFilesPage(
  projectDir: string,
  request: ProjectListRequest = {}
): Promise<ProjectListPage> {
  const parsed = parseListRequest(request)
  const filtersHash = filtersHashFor(parsed.filters)
  const cursorPayload =
    parsed.cursor === undefined ? undefined : decodeProjectListCursor(parsed.cursor)
  if (cursorPayload && cursorPayload.filtersHash !== filtersHash) {
    throw new Error(
      'Project list cursor filtersHash does not match the current filters (path, extensions, exclude or maxDepth changed).'
    )
  }

  const start = await resolveProjectListStart(projectDir, parsed.filters.path)
  const visited = { count: 0 }
  const allEntries = start.skipped
    ? []
    : await walkProjectFilesPage(projectDir, start.absolute, parsed.filters, visited)

  let effectiveOffset = parsed.offset
  if (cursorPayload) {
    const index = allEntries.findIndex((entry) => entry.path === cursorPayload.afterPath)
    if (index === -1) {
      throw new Error(
        `Project list cursor afterPath "${cursorPayload.afterPath}" is not present in the current filtered listing; restart pagination without a cursor.`
      )
    }
    effectiveOffset = index + 1
  }

  const total = allEntries.length
  const entries = allEntries.slice(effectiveOffset, effectiveOffset + parsed.limit)
  const returned = entries.length
  const hasMore = effectiveOffset + returned < total
  const nextOffset = hasMore ? effectiveOffset + returned : null
  const lastEntry = returned > 0 ? entries[returned - 1] : undefined
  const nextCursor =
    hasMore && lastEntry ? encodeProjectListCursor(lastEntry.path, filtersHash) : null

  return {
    entries,
    total,
    effectiveOffset,
    hasMore,
    nextOffset,
    nextCursor,
    effective: {
      path: parsed.filters.path,
      extensions: [...parsed.filters.extensions],
      exclude: [...parsed.filters.exclude],
      maxDepth: parsed.filters.maxDepth,
      skippedDirs: [...SKIPPED_DIRS_ORDER]
    }
  }
}
