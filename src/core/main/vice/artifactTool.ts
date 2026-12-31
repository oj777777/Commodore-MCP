// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import type { Stats } from 'node:fs'
import { lstat, open, readdir, realpath, rmdir, unlink } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { ArtifactKind, ArtifactStore } from './artifacts'
export type { ArtifactKind } from './artifacts'
import { validateBuildIdentityObject } from './buildStore'
import {
  canonicalJson,
  classifyReportManifest,
  isPrunableReportKind,
  REPORT_KINDS
} from './reportManifest'
import { validateInputReplay } from './replay'
import { parseSnapshotManifest } from './snapshot'
import {
  DEFAULT_REPORT_RETENTION_COUNT,
  DEFAULT_REPORT_RETENTION_DAYS,
  listTestReports,
  removeTestReportBundle
} from './testReport'

export const ARTIFACT_KINDS = [
  'snapshots',
  'audio',
  'frames',
  'diffs',
  'builds',
  'replays',
  'reports',
  'benchmarks'
] as const satisfies readonly ArtifactKind[]

export const ARTIFACT_PRUNABLE_KINDS = ['frames', 'diffs', 'audio', 'reports'] as const
export const ARTIFACT_DEFAULT_PRUNE_KINDS: readonly ArtifactKind[] = ['frames', 'diffs']
export const ARTIFACT_PRUNE_PERMISSION_MESSAGE =
  'Artifact prune requires the write permission; start the server with --project-write.'

export const MAX_ARTIFACT_HASH_BYTES = 100_000_000
export const MAX_ARTIFACT_MANIFEST_BYTES = 256 * 1024
export const MAX_ARTIFACT_LIST_LIMIT = 500
export const DEFAULT_ARTIFACT_LIST_LIMIT = 100
export const MAX_ARTIFACT_PRUNE_AGE_DAYS = 3650
export const MAX_ARTIFACT_PRUNE_FILES = 1_000_000
export const MAX_ARTIFACT_PRUNE_BYTES = 10_000_000_000_000
export const MAX_ARTIFACT_RESULT_ENTRIES = 1000
export const DEFAULT_CAPTURE_MAX_FILES = 500
export const DEFAULT_CAPTURE_MAX_BYTES = 200 * 1024 * 1024
const DAY_MS = 24 * 60 * 60 * 1000
const MAX_MANIFEST_ERRORS = 10
const MAX_ERROR_LENGTH = 300
const MAX_PREFIX_LENGTH = 1024
const MAX_CURSOR_LENGTH = 4096
const MAX_REFERENCE_JSON_FILES = 4096
const MAX_REFERENCE_JSON_BYTES = 8 * 1024 * 1024
const MAX_REFERENCE_STRINGS = 20000
const MAX_REFERENCE_DEPTH = 16
const SHA256_PATTERN = /^[0-9a-f]{64}$/
const EXTENSION_PATTERN = /^\.[a-z0-9]{1,15}$/
const TEMP_NAME_PATTERN = /^(?:\.(?:tmp|del|bak)-|commodore-snapshot-)/
const TEXT_EXTENSIONS: ReadonlySet<string> = new Set([
  '.txt',
  '.log',
  '.html',
  '.htm',
  '.csv',
  '.md',
  '.text',
  '.jsonl',
  '.asm',
  '.s',
  '.bas',
  '.cfg',
  '.ini',
  '.xml',
  '.yaml',
  '.yml'
])
const PROTECTED_PRUNE_KINDS: ReadonlySet<string> = new Set([
  'snapshots',
  'builds',
  'replays',
  'benchmarks'
])
const ARTIFACT_SORTS = ['newest', 'oldest', 'largest', 'ref'] as const
const LIST_ACTION_FIELDS = new Set([
  'action',
  'kind',
  'prefix',
  'extension',
  'sort',
  'limit',
  'offset',
  'cursor'
])
const INSPECT_ACTION_FIELDS = new Set(['action', 'ref', 'hash'])
const PRUNE_ACTION_FIELDS = new Set([
  'action',
  'kind',
  'maxAgeDays',
  'maxFiles',
  'maxBytes',
  'apply'
])
const ALL_ACTION_FIELDS = new Set([
  ...LIST_ACTION_FIELDS,
  ...INSPECT_ACTION_FIELDS,
  ...PRUNE_ACTION_FIELDS
])

export type ArtifactAction = 'list' | 'inspect' | 'prune'
export type ArtifactSort = (typeof ARTIFACT_SORTS)[number]
export type ArtifactManifestKind = 'build' | 'snapshot' | 'replay' | 'report' | 'unknown'

export interface ArtifactListRequest {
  action: 'list'
  kind?: ArtifactKind[]
  prefix?: string
  extension?: string
  sort: ArtifactSort
  limit: number
  offset: number
  cursor?: string
}

export interface ArtifactInspectRequest {
  action: 'inspect'
  ref: string
  hash: boolean
}

export interface ArtifactPruneRequest {
  action: 'prune'
  kind: ArtifactKind[]
  maxAgeDays?: number
  maxFiles?: number
  maxBytes?: number
  apply: boolean
}

export type ArtifactRequest = ArtifactListRequest | ArtifactInspectRequest | ArtifactPruneRequest

export interface ArtifactManifestSummary {
  kind: ArtifactManifestKind
  schemaVersion: number | null
  validated: boolean
  buildId: string | null
  prgSha256: string | null
  status: string | null
  tool: string | null
  runId: string | null
  errors: string[]
}

export interface ArtifactListEntry {
  ref: string
  path: string
  kind: ArtifactKind
  bytes: number
  createdAt: string
  modifiedAt: string
  extension: string
}

export interface ArtifactListResponse {
  action: 'list'
  ok: true
  root: string
  entries: ArtifactListEntry[]
  totalEntries: number
  totalBytes: number
  byKind: Record<ArtifactKind, { entries: number; bytes: number }>
  limit: number
  offset: number
  returned: number
  hasMore: boolean
  truncated: boolean
  nextOffset: number | null
  nextCursor: string | null
  warnings: string[]
}

export interface ArtifactInspectResponse {
  action: 'inspect'
  ok: true
  ref: string
  path: string
  kind: ArtifactKind
  bytes: number
  createdAt: string
  modifiedAt: string
  extension: string
  mime: string
  sha256: string | null
  hashSkipped: boolean
  manifestSummary?: ArtifactManifestSummary
  warnings: string[]
}

export interface ArtifactPruneCandidate {
  ref: string
  path: string
  kind: ArtifactKind
  bytes: number
  createdAt: string
  modifiedAt: string
}

export interface ArtifactPruneRemoved {
  ref: string
  path: string
  bytes: number
}

export interface ArtifactPruneResponse {
  action: 'prune'
  ok: true
  applied: boolean
  dryRun: boolean
  candidates: ArtifactPruneCandidate[]
  candidateCount: number
  candidateBytes: number
  candidatesTruncated: boolean
  removed: ArtifactPruneRemoved[]
  removedCount: number
  removedTruncated: boolean
  removedBytes: number
  freedBytes: number
  keptCount: number
  errors: Array<{ path: string; message: string }>
  warnings: string[]
}

export type ArtifactResponse =
  ArtifactListResponse | ArtifactInspectResponse | ArtifactPruneResponse

export interface ReferenceScanResult {
  protectedRefs: ReadonlySet<string>
  warnings?: string[]
}

export interface ArtifactToolDeps {
  now?: () => Date
  currentBuildId?: string | null
  scanReferences?: (
    store: ArtifactStore,
    root: string
  ) => Promise<ReferenceScanResult> | ReferenceScanResult
}

interface InternalEntry {
  abs: string
  ref: string
  kind: ArtifactKind
  bytes: number
  createdAt: string
  modifiedAt: string
  createdMs: number
  modifiedAtMs: number
  extension: string
}

interface InternalReportBundle extends InternalEntry {
  runId: string
  bundleDir: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function sentence(message: string): string {
  const trimmed = message.trim()
  if (trimmed === '') return 'The artifact operation failed.'
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`
}

function truncateMessage(message: string, limit = MAX_ERROR_LENGTH): string {
  const trimmed = message.trim()
  return trimmed.length > limit ? `${trimmed.slice(0, limit - 3)}...` : trimmed
}

function compareCodePoints(left: string, right: string): number {
  const leftPoints = Array.from(left)
  const rightPoints = Array.from(right)
  const length = Math.min(leftPoints.length, rightPoints.length)
  for (let index = 0; index < length; index += 1) {
    const a = leftPoints[index]!.codePointAt(0)!
    const b = rightPoints[index]!.codePointAt(0)!
    if (a !== b) return a - b
  }
  return leftPoints.length - rightPoints.length
}

function isArtifactKind(value: string): value is ArtifactKind {
  return (ARTIFACT_KINDS as readonly string[]).includes(value)
}

function validateKindField(raw: unknown, action: 'list' | 'prune'): ArtifactKind[] | undefined {
  if (raw === undefined) return undefined
  let values: unknown[]
  if (typeof raw === 'string') values = [raw]
  else if (Array.isArray(raw)) values = raw
  else {
    throw new Error(
      'Artifact kind must be an artifact kind string or an array of 1-8 unique artifact kinds.'
    )
  }
  if (values.length < 1 || values.length > ARTIFACT_KINDS.length) {
    throw new Error('Artifact kind list must contain between 1 and 8 unique artifact kinds.')
  }
  const seen = new Set<string>()
  const result: ArtifactKind[] = []
  for (const value of values) {
    if (typeof value !== 'string') {
      throw new Error('Artifact kind values must be strings.')
    }
    if (!isArtifactKind(value)) {
      throw new Error(
        `Artifact kind "${value}" is not supported; expected one of ${ARTIFACT_KINDS.join(', ')}.`
      )
    }
    if (seen.has(value)) {
      throw new Error(`Artifact kind list must contain unique kinds; "${value}" is duplicated.`)
    }
    seen.add(value)
    if (action === 'prune' && !(ARTIFACT_PRUNABLE_KINDS as readonly string[]).includes(value)) {
      if (PROTECTED_PRUNE_KINDS.has(value)) {
        throw new Error('protected kind cannot be pruned')
      }
    }
    result.push(value)
  }
  if (action === 'prune') {
    for (const value of result) {
      if (!(ARTIFACT_PRUNABLE_KINDS as readonly string[]).includes(value)) {
        if (PROTECTED_PRUNE_KINDS.has(value)) throw new Error('protected kind cannot be pruned')
        throw new Error(`Artifact prune kind "${value}" is not supported.`)
      }
    }
  }
  return result
}

function normalizePrefix(raw: unknown): string | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string') throw new Error('Artifact prefix must be a string.')
  if (raw.length === 0) throw new Error('Artifact prefix must not be empty.')
  if (raw.length > MAX_PREFIX_LENGTH) {
    throw new Error(`Artifact prefix must be at most ${MAX_PREFIX_LENGTH} characters.`)
  }
  if (raw.includes('\0')) throw new Error('Artifact prefix must not contain NUL bytes.')
  if (raw.includes('\\')) {
    throw new Error('Artifact prefix must be a normalized POSIX path prefix without backslashes.')
  }
  if (isAbsolute(raw) || /^[A-Za-z]:\//.test(raw)) {
    throw new Error('Artifact prefix must be relative to the artifact root, not absolute.')
  }
  const trimmed = raw.replace(/\/+$/, '')
  if (trimmed.length === 0) {
    throw new Error('Artifact prefix must name a path inside the artifact root.')
  }
  const segments = trimmed.split('/')
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new Error(
      'Artifact prefix must be a normalized artifact-root-relative POSIX prefix without traversal or empty segments.'
    )
  }
  if (segments.some((segment) => segment.toLowerCase() === '.git')) {
    throw new Error('Artifact prefix must not contain a .git segment.')
  }
  return trimmed
}

function normalizeExtension(raw: unknown): string | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string') throw new Error('Artifact extension must be a string.')
  if (!EXTENSION_PATTERN.test(raw)) {
    throw new Error(
      'Artifact extension must be a lowercase dot-prefixed extension matching ^\\.[a-z0-9]{1,15}$ (for example ".png").'
    )
  }
  return raw.toLowerCase()
}

function validateArtifactRef(raw: unknown): string[] {
  if (typeof raw !== 'string') throw new Error('Artifact ref must be a string.')
  if (raw.length === 0) throw new Error('Artifact ref must not be empty.')
  if (raw.length > 4096) throw new Error('Artifact ref is too long (maximum 4096 characters).')
  if (raw.includes('\0')) throw new Error('Artifact ref must not contain NUL bytes.')
  if (raw.includes('\\')) {
    throw new Error('Artifact ref must be a normalized artifact-root-relative POSIX path.')
  }
  if (isAbsolute(raw) || /^[A-Za-z]:\//.test(raw)) {
    throw new Error('Artifact ref must be relative to the artifact root, not absolute.')
  }
  const segments = raw.split('/')
  if (segments.some((segment) => segment === '')) {
    throw new Error('Artifact ref must not contain empty path segments.')
  }
  if (segments.some((segment) => segment === '.' || segment === '..')) {
    throw new Error('Artifact ref must not contain traversal or dot segments.')
  }
  if (segments.some((segment) => segment.toLowerCase() === '.git')) {
    throw new Error('Artifact ref must not contain a .git segment.')
  }
  if (segments.length < 2) {
    throw new Error('Artifact ref must have the form <kind>/<subpath> with a file path.')
  }
  const kind = segments[0]!
  if (!isArtifactKind(kind)) {
    throw new Error(
      `Artifact ref "${raw}" has unknown artifact kind "${kind}"; expected one of ${ARTIFACT_KINDS.join(', ')}.`
    )
  }
  return segments
}

function integerField(raw: unknown, label: string, min: number, max?: number): number | undefined {
  if (raw === undefined) return undefined
  if (
    typeof raw !== 'number' ||
    !Number.isInteger(raw) ||
    raw < min ||
    (max !== undefined && raw > max)
  ) {
    const range = max === undefined ? `at least ${min}` : `between ${min} and ${max}`
    throw new Error(`${label} must be an integer ${range}.`)
  }
  return raw
}

function booleanField(raw: unknown, label: string): boolean | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'boolean') throw new Error(`${label} must be a boolean.`)
  return raw
}

function effectiveFilterKinds(kind: ArtifactKind[] | undefined): ArtifactKind[] {
  const selected = kind === undefined ? [...ARTIFACT_KINDS] : [...kind]
  return selected.sort(compareCodePoints)
}

function filtersHashFor(
  kind: ArtifactKind[] | undefined,
  prefix: string | undefined,
  extension: string | undefined
): string {
  const filters = {
    kind: effectiveFilterKinds(kind),
    prefix: prefix ?? null,
    extension: extension ?? null
  }
  return createHash('sha256').update(canonicalJson(filters), 'utf8').digest('hex')
}

function encodeCursor(afterRef: string, sort: ArtifactSort, filtersHash: string): string {
  return Buffer.from(JSON.stringify({ v: 1, afterRef, sort, filtersHash }), 'utf8').toString(
    'base64url'
  )
}

function decodeCursor(
  cursor: string,
  sort: ArtifactSort,
  filtersHash: string
): { afterRef: string } {
  if (typeof cursor !== 'string' || cursor.length === 0) {
    throw new Error('Artifact cursor must be a non-empty opaque cursor string.')
  }
  if (cursor.length > MAX_CURSOR_LENGTH || !/^[A-Za-z0-9_-]+$/.test(cursor)) {
    throw new Error('Artifact cursor is not valid unpadded base64url.')
  }
  let text: string
  try {
    const bytes = Buffer.from(cursor, 'base64url')
    if (bytes.length === 0 || bytes.toString('base64url') !== cursor) {
      throw new Error('non-canonical base64url')
    }
    text = bytes.toString('utf8')
  } catch {
    throw new Error('Artifact cursor is not valid unpadded base64url.')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch {
    throw new Error('Artifact cursor does not contain valid JSON.')
  }
  if (!isRecord(parsed)) {
    throw new Error('Artifact cursor must decode to a JSON object.')
  }
  const expectedKeys = ['v', 'afterRef', 'sort', 'filtersHash']
  const keys = Object.keys(parsed)
  if (
    keys.length !== expectedKeys.length ||
    !expectedKeys.every((key) => Object.prototype.hasOwnProperty.call(parsed, key))
  ) {
    throw new Error(
      'Artifact cursor must contain exactly the fields v, afterRef, sort and filtersHash.'
    )
  }
  if (parsed.v !== 1) {
    throw new Error('Artifact cursor version must be 1.')
  }
  if (typeof parsed.afterRef !== 'string') {
    throw new Error('Artifact cursor afterRef must be a non-empty artifact ref string.')
  }
  validateArtifactRef(parsed.afterRef)
  if (
    typeof parsed.sort !== 'string' ||
    !(ARTIFACT_SORTS as readonly string[]).includes(parsed.sort)
  ) {
    throw new Error('Artifact cursor sort must be newest, oldest, largest or ref.')
  }
  if (parsed.sort !== sort) {
    throw new Error(
      `Artifact cursor sort "${parsed.sort}" does not match requested sort "${sort}".`
    )
  }
  if (typeof parsed.filtersHash !== 'string' || !SHA256_PATTERN.test(parsed.filtersHash)) {
    throw new Error('Artifact cursor filtersHash must be a lowercase SHA-256 hex string.')
  }
  if (parsed.filtersHash !== filtersHash) {
    throw new Error('Artifact cursor filtersHash does not match the active artifact filters.')
  }
  return { afterRef: parsed.afterRef }
}

function parseActionFields(record: Record<string, unknown>, action: ArtifactAction): void {
  for (const key of Object.keys(record)) {
    if (!ALL_ACTION_FIELDS.has(key)) {
      throw new Error(`Artifact request has unknown field "${key}".`)
    }
  }
  const allowed =
    action === 'list'
      ? LIST_ACTION_FIELDS
      : action === 'inspect'
        ? INSPECT_ACTION_FIELDS
        : PRUNE_ACTION_FIELDS
  for (const key of Object.keys(record)) {
    if (key === 'action') continue
    if (!allowed.has(key)) {
      throw new Error(`Artifact field "${key}" is not accepted for action "${action}".`)
    }
  }
}

export function parseArtifactRequest(input: unknown): ArtifactRequest {
  if (!isRecord(input)) {
    throw new Error('Artifact request must be a JSON object.')
  }
  const rawAction = input.action === undefined ? 'list' : input.action
  if (rawAction !== 'list' && rawAction !== 'inspect' && rawAction !== 'prune') {
    throw new Error('Artifact action must be "list", "inspect" or "prune".')
  }
  const action: ArtifactAction = rawAction
  parseActionFields(input, action)

  if (action === 'list') {
    const kinds = validateKindField(input.kind, 'list')
    const prefix = normalizePrefix(input.prefix)
    const extension = normalizeExtension(input.extension)
    const rawSort = input.sort === undefined ? 'newest' : input.sort
    if (typeof rawSort !== 'string' || !(ARTIFACT_SORTS as readonly string[]).includes(rawSort)) {
      throw new Error('Artifact list sort must be "newest", "oldest", "largest" or "ref".')
    }
    const sort = rawSort as ArtifactSort
    const limit =
      integerField(input.limit, 'Artifact list limit', 1, MAX_ARTIFACT_LIST_LIMIT) ??
      DEFAULT_ARTIFACT_LIST_LIMIT
    const offsetInput = integerField(input.offset, 'Artifact list offset', 0)
    if (input.cursor !== undefined && offsetInput !== undefined) {
      throw new Error('Artifact list accepts either offset or cursor, not both.')
    }
    let cursor: string | undefined
    if (input.cursor !== undefined) {
      if (typeof input.cursor !== 'string') {
        throw new Error('Artifact cursor must be a string.')
      }
      const hash = filtersHashFor(kinds, prefix, extension)
      decodeCursor(input.cursor, sort, hash)
      cursor = input.cursor
    }
    const request: ArtifactListRequest = {
      action: 'list',
      sort,
      limit,
      offset: offsetInput ?? 0
    }
    if (kinds !== undefined) request.kind = kinds
    if (prefix !== undefined) request.prefix = prefix
    if (extension !== undefined) request.extension = extension
    if (cursor !== undefined) request.cursor = cursor
    return request
  }

  if (action === 'inspect') {
    if (input.ref === undefined) {
      throw new Error('Artifact inspect requires a ref of the form <kind>/<subpath>.')
    }
    const segments = validateArtifactRef(input.ref)
    const hash = booleanField(input.hash, 'Artifact inspect hash') ?? false
    return { action: 'inspect', ref: segments.join('/'), hash }
  }

  const kinds = validateKindField(input.kind, 'prune') ?? [...ARTIFACT_DEFAULT_PRUNE_KINDS]
  const maxAgeDays = integerField(
    input.maxAgeDays,
    'Artifact prune maxAgeDays',
    1,
    MAX_ARTIFACT_PRUNE_AGE_DAYS
  )
  const maxFiles = integerField(
    input.maxFiles,
    'Artifact prune maxFiles',
    1,
    MAX_ARTIFACT_PRUNE_FILES
  )
  const maxBytes = integerField(
    input.maxBytes,
    'Artifact prune maxBytes',
    1,
    MAX_ARTIFACT_PRUNE_BYTES
  )
  const suppliedLimits: string[] = []
  if (maxAgeDays !== undefined) suppliedLimits.push('maxAgeDays')
  if (maxFiles !== undefined) suppliedLimits.push('maxFiles')
  if (maxBytes !== undefined) suppliedLimits.push('maxBytes')
  if (suppliedLimits.length > 1) {
    throw new Error(
      `Artifact prune accepts at most one of maxAgeDays, maxFiles or maxBytes; received ${suppliedLimits.join(', ')}.`
    )
  }
  if (kinds.includes('audio') && suppliedLimits.length === 0) {
    throw new Error('Artifact prune kind "audio" requires one of maxAgeDays, maxFiles or maxBytes.')
  }
  const apply = booleanField(input.apply, 'Artifact prune apply') ?? false
  const request: ArtifactPruneRequest = { action: 'prune', kind: kinds, apply }
  if (maxAgeDays !== undefined) request.maxAgeDays = maxAgeDays
  if (maxFiles !== undefined) request.maxFiles = maxFiles
  if (maxBytes !== undefined) request.maxBytes = maxBytes
  return request
}

function timestampFields(info: Stats): { createdAt: string; modifiedAt: string } {
  const created = info.birthtimeMs > 0 ? info.birthtime : info.mtime
  return { createdAt: created.toISOString(), modifiedAt: info.mtime.toISOString() }
}

function normalizedExtension(name: string): string {
  return extname(name).toLowerCase()
}

function isTempName(name: string): boolean {
  return TEMP_NAME_PATTERN.test(name)
}

function isInsideReal(baseReal: string, candidateReal: string): boolean {
  const rel = relative(resolve(baseReal), resolve(candidateReal))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function isInsideRoot(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

async function walkKind(
  kind: ArtifactKind,
  root: string,
  rootReal: string,
  warnings: string[],
  entries: InternalEntry[]
): Promise<void> {
  const kindDir = join(root, kind)
  const kindInfo = await lstatIfExists(kindDir)
  if (!kindInfo) return
  if (kindInfo.isSymbolicLink()) {
    warnings.push(`Skipped symlink artifact directory "${kind}".`)
    return
  }
  if (!kindInfo.isDirectory()) {
    warnings.push(`Skipped artifact path "${kind}" because it is not a directory.`)
    return
  }
  await walkDirectory(kind, kindDir, kind, rootReal, warnings, entries)
}

async function lstatIfExists(path: string): Promise<Stats | null> {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

async function walkDirectory(
  kind: ArtifactKind,
  directory: string,
  prefix: string,
  rootReal: string,
  warnings: string[],
  entries: InternalEntry[]
): Promise<void> {
  let directoryReal: string
  try {
    directoryReal = await realpath(directory)
  } catch (error) {
    warnings.push(
      `Could not resolve artifact directory "${prefix}": ${sentence(errorMessage(error))}`
    )
    return
  }
  if (!isInsideReal(rootReal, directoryReal)) {
    warnings.push(`Skipped artifact directory "${prefix}" because it resolves outside the root.`)
    return
  }
  let dirents
  try {
    dirents = await readdir(directory, { withFileTypes: true })
  } catch (error) {
    warnings.push(`Could not read artifact directory "${prefix}": ${sentence(errorMessage(error))}`)
    return
  }
  dirents.sort((left, right) => compareCodePoints(left.name, right.name))
  for (const dirent of dirents) {
    const abs = join(directory, dirent.name)
    const ref = `${prefix}/${dirent.name}`
    if (isTempName(dirent.name)) {
      warnings.push(`Skipped temporary artifact "${ref}".`)
      continue
    }
    let info: Stats
    try {
      info = await lstat(abs)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      warnings.push(`Could not inspect artifact "${ref}": ${sentence(errorMessage(error))}`)
      continue
    }
    if (info.isSymbolicLink()) {
      warnings.push(`Skipped symlink artifact "${ref}".`)
      continue
    }
    if (dirent.name.toLowerCase() === '.git') {
      warnings.push(`Skipped .git entry "${ref}".`)
      continue
    }
    if (info.isDirectory()) {
      let real: string
      try {
        real = await realpath(abs)
      } catch (error) {
        warnings.push(
          `Could not resolve artifact directory "${ref}": ${sentence(errorMessage(error))}`
        )
        continue
      }
      if (!isInsideReal(rootReal, real)) {
        warnings.push(
          `Skipped artifact directory "${ref}" because it resolves outside the artifact root.`
        )
        continue
      }
      await walkDirectory(kind, abs, ref, rootReal, warnings, entries)
      continue
    }
    if (!info.isFile()) {
      warnings.push(`Skipped non-regular artifact "${ref}".`)
      continue
    }
    let real: string
    try {
      real = await realpath(abs)
    } catch (error) {
      warnings.push(`Could not resolve artifact "${ref}": ${sentence(errorMessage(error))}`)
      continue
    }
    if (!isInsideReal(rootReal, real)) {
      warnings.push(`Skipped artifact "${ref}" because it resolves outside the artifact root.`)
      continue
    }
    const timestamps = timestampFields(info)
    entries.push({
      abs,
      ref,
      kind,
      bytes: info.size,
      createdAt: timestamps.createdAt,
      modifiedAt: timestamps.modifiedAt,
      createdMs: Date.parse(timestamps.createdAt),
      modifiedAtMs: info.mtimeMs,
      extension: normalizedExtension(dirent.name)
    })
  }
}

async function collectArtifactFiles(
  store: ArtifactStore,
  kinds: readonly ArtifactKind[]
): Promise<{ entries: InternalEntry[]; warnings: string[] }> {
  const root = resolve(store.root)
  const warnings: string[] = []
  const entries: InternalEntry[] = []
  let rootReal: string
  try {
    rootReal = await realpath(root)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { entries, warnings }
    }
    throw new Error(
      `Could not resolve the artifact root "${root}": ${sentence(errorMessage(error))}`,
      {
        cause: error
      }
    )
  }
  const sortedKinds = [...kinds].sort(compareCodePoints)
  for (const kind of sortedKinds) {
    try {
      await walkKind(kind, root, rootReal, warnings, entries)
    } catch (error) {
      warnings.push(`Could not scan artifact kind "${kind}": ${sentence(errorMessage(error))}`)
    }
  }
  return { entries, warnings }
}

function filterEntries(
  entries: readonly InternalEntry[],
  request: ArtifactListRequest
): InternalEntry[] {
  const kindFilter = request.kind === undefined ? null : new Set(request.kind)
  return entries.filter((entry) => {
    if (kindFilter !== null && !kindFilter.has(entry.kind)) return false
    if (
      request.prefix !== undefined &&
      entry.ref !== request.prefix &&
      !entry.ref.startsWith(`${request.prefix}/`)
    ) {
      return false
    }
    if (request.extension !== undefined && entry.extension !== request.extension) return false
    return true
  })
}

function sortEntries(entries: readonly InternalEntry[], sort: ArtifactSort): InternalEntry[] {
  const sorted = [...entries]
  sorted.sort((left, right) => {
    if (sort === 'newest') {
      return right.createdMs - left.createdMs || compareCodePoints(left.ref, right.ref)
    }
    if (sort === 'oldest') {
      return left.createdMs - right.createdMs || compareCodePoints(left.ref, right.ref)
    }
    if (sort === 'largest') {
      return right.bytes - left.bytes || compareCodePoints(left.ref, right.ref)
    }
    return compareCodePoints(left.ref, right.ref)
  })
  return sorted
}

async function executeList(
  store: ArtifactStore,
  request: ArtifactListRequest
): Promise<ArtifactListResponse> {
  const { entries, warnings } = await collectArtifactFiles(store, ARTIFACT_KINDS)
  const filtered = filterEntries(entries, request)
  const sorted = sortEntries(filtered, request.sort)
  const hash = filtersHashFor(request.kind, request.prefix, request.extension)
  let start = request.offset
  if (request.cursor !== undefined) {
    const decoded = decodeCursor(request.cursor, request.sort, hash)
    const index = sorted.findIndex((entry) => entry.ref === decoded.afterRef)
    if (index === -1) {
      throw new Error(
        `Artifact cursor afterRef "${decoded.afterRef}" was not found for the current filters.`
      )
    }
    start = index + 1
  }
  const totalEntries = sorted.length
  const totalBytes = sorted.reduce((sum, entry) => sum + entry.bytes, 0)
  const byKind = Object.fromEntries(
    ARTIFACT_KINDS.map((kind) => [kind, { entries: 0, bytes: 0 }])
  ) as Record<ArtifactKind, { entries: number; bytes: number }>
  for (const entry of sorted) {
    byKind[entry.kind].entries += 1
    byKind[entry.kind].bytes += entry.bytes
  }
  const page = sorted.slice(start, start + request.limit)
  const hasMore = start + page.length < totalEntries
  const lastRef = page.length > 0 ? page[page.length - 1]!.ref : null
  return {
    action: 'list',
    ok: true,
    root: resolve(store.root),
    entries: page.map((entry) => ({
      ref: entry.ref,
      path: entry.ref,
      kind: entry.kind,
      bytes: entry.bytes,
      createdAt: entry.createdAt,
      modifiedAt: entry.modifiedAt,
      extension: entry.extension
    })),
    totalEntries,
    totalBytes,
    byKind,
    limit: request.limit,
    offset: start,
    returned: page.length,
    hasMore,
    truncated: hasMore,
    nextOffset: hasMore ? start + page.length : null,
    nextCursor: hasMore && lastRef !== null ? encodeCursor(lastRef, request.sort, hash) : null,
    warnings
  }
}

function mimeForExtension(extension: string): string {
  if (extension === '.png') return 'image/png'
  if (extension === '.json') return 'application/json'
  if (TEXT_EXTENSIONS.has(extension)) return 'text/plain'
  return 'application/octet-stream'
}

async function sha256FileStreaming(path: string): Promise<string> {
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

async function readManifestPrefix(path: string, size: number): Promise<Buffer | 'oversized'> {
  if (size > MAX_ARTIFACT_MANIFEST_BYTES) return 'oversized'
  const handle = await open(path, 'r')
  try {
    const buffer = Buffer.allocUnsafe(MAX_ARTIFACT_MANIFEST_BYTES + 1)
    let position = 0
    for (;;) {
      const { bytesRead } = await handle.read(
        buffer,
        0,
        Math.min(64 * 1024, buffer.length - position),
        position
      )
      if (bytesRead === 0) break
      position += bytesRead
      if (position > MAX_ARTIFACT_MANIFEST_BYTES) return 'oversized'
      if (position >= buffer.length) break
    }
    return buffer.subarray(0, position)
  } finally {
    await handle.close()
  }
}

function boundedErrors(errors: readonly string[]): string[] {
  const result = errors
    .map((error) => truncateMessage(error))
    .filter((error) => error.length > 0)
    .slice(0, MAX_MANIFEST_ERRORS)
  return result.length > 0 ? result : ['Manifest validation failed.']
}

function isReportShape(record: Record<string, unknown>): boolean {
  if (
    typeof record.kind === 'string' &&
    (REPORT_KINDS as readonly string[]).includes(record.kind)
  ) {
    return true
  }
  if (record.tool === 'gameplay_test' && isRecord(record.scenario) && isRecord(record.evidence)) {
    return true
  }
  return Array.isArray(record.results) && isRecord(record.artifacts)
}

function detectManifestKind(
  ref: string,
  record: Record<string, unknown>
): Exclude<ArtifactManifestKind, 'unknown'> | null {
  const segments = ref.split('/')
  const kindDir = segments[0]
  const fileName = basename(ref)
  if (isReportShape(record)) return 'report'
  if (
    kindDir === 'reports' &&
    fileName === 'report.json' &&
    ('kind' in record ||
      'runId' in record ||
      'tool' in record ||
      'results' in record ||
      'schemaVersion' in record)
  ) {
    return 'report'
  }
  if (
    'schema' in record &&
    ('file' in record || 'sha256' in record || 'machine' in record) &&
    !('schemaVersion' in record)
  ) {
    return 'snapshot'
  }
  if (
    kindDir === 'snapshots' &&
    ('file' in record || 'sha256' in record || 'machine' in record || 'schema' in record)
  ) {
    return 'snapshot'
  }
  if (
    record.schemaVersion === 1 &&
    typeof record.buildId === 'string' &&
    typeof record.prgSha256 === 'string' &&
    typeof record.loadAddress === 'number'
  ) {
    return 'build'
  }
  if (
    kindDir === 'builds' &&
    fileName === 'manifest.json' &&
    ('buildId' in record ||
      'prgSha256' in record ||
      'loadAddress' in record ||
      'schemaVersion' in record)
  ) {
    return 'build'
  }
  if (
    typeof record.schemaVersion === 'number' &&
    typeof record.id === 'string' &&
    Array.isArray(record.events) &&
    'start' in record
  ) {
    return 'replay'
  }
  if (
    kindDir === 'replays' &&
    ('schemaVersion' in record || 'id' in record || 'events' in record || 'start' in record)
  ) {
    return 'replay'
  }
  return null
}

function numericOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value.slice(0, 256) : null
}

function manifestBaseFields(
  record: Record<string, unknown>
): Omit<ArtifactManifestSummary, 'kind' | 'validated' | 'errors'> {
  const schemaVersion = numericOrNull(record.schemaVersion ?? record.schema)
  const build = isRecord(record.build) ? record.build : null
  const pinned = isRecord(record.pinnedPrg) ? record.pinnedPrg : null
  return {
    schemaVersion,
    buildId: stringOrNull(record.buildId) ?? (build !== null ? stringOrNull(build.buildId) : null),
    prgSha256:
      stringOrNull(record.prgSha256) ??
      (build !== null ? stringOrNull(build.prgSha256) : null) ??
      (pinned !== null ? stringOrNull(pinned.sha256) : null),
    status: stringOrNull(record.status),
    tool: stringOrNull(record.tool),
    runId: stringOrNull(record.runId)
  }
}

function classifyManifestJson(parsed: unknown, ref: string): ArtifactManifestSummary {
  if (!isRecord(parsed)) {
    return {
      kind: 'unknown',
      schemaVersion: null,
      validated: false,
      buildId: null,
      prgSha256: null,
      status: null,
      tool: null,
      runId: null,
      errors: boundedErrors(['JSON manifest must be an object.'])
    }
  }
  const detected = detectManifestKind(ref, parsed)
  if (detected === null) {
    return {
      kind: 'unknown',
      ...manifestBaseFields(parsed),
      validated: false,
      errors: boundedErrors([
        'JSON document does not match a recognized build, snapshot, replay or report manifest.'
      ])
    }
  }
  try {
    if (detected === 'build') {
      const identity = validateBuildIdentityObject(parsed, `Build manifest "${ref}"`)
      return {
        kind: 'build',
        schemaVersion: identity.schemaVersion,
        validated: true,
        buildId: identity.buildId,
        prgSha256: identity.prgSha256,
        status: null,
        tool: null,
        runId: null,
        errors: []
      }
    }
    if (detected === 'snapshot') {
      const { manifest } = parseSnapshotManifest(parsed, ref)
      return {
        kind: 'snapshot',
        schemaVersion: manifest.schema,
        validated: true,
        buildId: manifest.build?.buildId ?? null,
        prgSha256: manifest.build?.prgSha256 ?? null,
        status: null,
        tool: null,
        runId: null,
        errors: []
      }
    }
    if (detected === 'replay') {
      const replay = validateInputReplay(parsed)
      return {
        kind: 'replay',
        schemaVersion: replay.schemaVersion,
        validated: true,
        buildId: replay.build.buildId,
        prgSha256: replay.build.prgSha256,
        status: null,
        tool: null,
        runId: null,
        errors: []
      }
    }
    const classified = classifyReportManifest(parsed, ref)
    if (classified.kind === null || classified.manifest === null) {
      return {
        kind: 'report',
        ...manifestBaseFields(parsed),
        validated: false,
        errors: boundedErrors(
          classified.warnings.length > 0
            ? classified.warnings.map((warning) => `${warning.path}: ${warning.reason}`)
            : ['Report manifest classification failed.']
        )
      }
    }
    return {
      kind: 'report',
      schemaVersion: classified.manifest.schemaVersion,
      validated: true,
      buildId: classified.manifest.build?.buildId ?? null,
      prgSha256: classified.manifest.build?.prgSha256 ?? null,
      status: classified.manifest.status,
      tool: classified.manifest.tool,
      runId: classified.manifest.runId,
      errors: []
    }
  } catch (error) {
    return {
      kind: detected,
      ...manifestBaseFields(parsed),
      validated: false,
      errors: boundedErrors([errorMessage(error)])
    }
  }
}

async function summarizeJsonManifest(
  path: string,
  size: number,
  ref: string
): Promise<ArtifactManifestSummary> {
  const empty = {
    kind: 'unknown' as const,
    schemaVersion: null,
    validated: false,
    buildId: null,
    prgSha256: null,
    status: null,
    tool: null,
    runId: null
  }
  try {
    const prefix = await readManifestPrefix(path, size)
    if (prefix === 'oversized') {
      return {
        ...empty,
        errors: boundedErrors([
          `JSON manifest exceeds the ${MAX_ARTIFACT_MANIFEST_BYTES}-byte (256 KiB) classification limit.`
        ])
      }
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(prefix.toString('utf8')) as unknown
    } catch (error) {
      return {
        ...empty,
        errors: boundedErrors([`Invalid JSON manifest: ${errorMessage(error)}`])
      }
    }
    return classifyManifestJson(parsed, ref)
  } catch (error) {
    return {
      ...empty,
      errors: boundedErrors([`Could not read JSON manifest: ${errorMessage(error)}`])
    }
  }
}

async function resolveInspectTarget(
  store: ArtifactStore,
  ref: string,
  segments: readonly string[]
): Promise<{ abs: string; info: Stats }> {
  const root = resolve(store.root)
  let rootReal: string
  try {
    rootReal = await realpath(root)
  } catch (error) {
    throw new Error(`Artifact "${ref}" was not found in the artifact root.`, { cause: error })
  }
  let current = root
  let finalInfo: Stats | null = null
  for (let index = 0; index < segments.length; index += 1) {
    current = join(current, segments[index]!)
    let info: Stats
    try {
      info = await lstat(current)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error(`Artifact "${ref}" was not found in the artifact root.`, { cause: error })
      }
      throw new Error(`Could not inspect artifact "${ref}": ${sentence(errorMessage(error))}`, {
        cause: error
      })
    }
    if (info.isSymbolicLink()) {
      throw new Error(`Artifact "${ref}" is or uses a symlink, which is not allowed.`)
    }
    if (index < segments.length - 1) {
      if (!info.isDirectory()) {
        throw new Error(`Artifact "${ref}" has a parent that is not a directory.`)
      }
    } else {
      if (!info.isFile()) {
        throw new Error(`Artifact "${ref}" is not a regular file.`)
      }
      finalInfo = info
    }
  }
  if (finalInfo === null) throw new Error(`Artifact "${ref}" was not found.`)
  const expected = resolve(root, ...segments)
  let resolved: string
  try {
    resolved = store.resolveRead(ref)
  } catch (error) {
    throw new Error(`Artifact "${ref}" cannot be read: ${sentence(errorMessage(error))}`, {
      cause: error
    })
  }
  if (resolve(resolved) !== expected) {
    throw new Error(`Artifact "${ref}" is outside the artifact root.`)
  }
  let targetReal: string
  try {
    targetReal = await realpath(expected)
  } catch (error) {
    throw new Error(`Could not resolve artifact "${ref}": ${sentence(errorMessage(error))}`, {
      cause: error
    })
  }
  if (!isInsideReal(rootReal, targetReal)) {
    throw new Error(`Artifact "${ref}" resolves outside the artifact root.`)
  }
  return { abs: expected, info: finalInfo }
}

async function executeInspect(
  store: ArtifactStore,
  request: ArtifactInspectRequest
): Promise<ArtifactInspectResponse> {
  const segments = validateArtifactRef(request.ref)
  const { abs, info } = await resolveInspectTarget(store, request.ref, segments)
  const timestamps = timestampFields(info)
  const extension = normalizedExtension(segments[segments.length - 1]!)
  const warnings: string[] = []
  let sha256: string | null = null
  let hashSkipped = false
  if (request.hash) {
    if (info.size > MAX_ARTIFACT_HASH_BYTES) {
      hashSkipped = true
      warnings.push(
        `SHA-256 hashing skipped for "${request.ref}": file size ${info.size} bytes exceeds the ${MAX_ARTIFACT_HASH_BYTES}-byte limit.`
      )
    } else {
      try {
        sha256 = await sha256FileStreaming(abs)
      } catch (error) {
        throw new Error(
          `Could not hash artifact "${request.ref}": ${sentence(errorMessage(error))}`,
          {
            cause: error
          }
        )
      }
    }
  }
  const manifestSummary =
    extension === '.json' ? await summarizeJsonManifest(abs, info.size, request.ref) : undefined
  return {
    action: 'inspect',
    ok: true,
    ref: request.ref,
    path: request.ref,
    kind: segments[0] as ArtifactKind,
    bytes: info.size,
    createdAt: timestamps.createdAt,
    modifiedAt: timestamps.modifiedAt,
    extension,
    mime: mimeForExtension(extension),
    sha256,
    hashSkipped,
    ...(manifestSummary !== undefined ? { manifestSummary } : {}),
    warnings
  }
}

function artifactRefFromString(value: string, root: string): string | null {
  if (value.length === 0 || value.length > 2048) return null
  if (value.includes('\0') || value.includes('\\')) return null
  let text = value
  if (isAbsolute(text) || /^[A-Za-z]:[\\/]/.test(text)) {
    if (!isInsideRoot(root, text)) return null
    text = relative(root, resolve(text)).split(sep).join('/')
  } else if (text.startsWith('./')) {
    text = text.slice(2)
  }
  const segments = text.split('/')
  if (segments.length < 2) return null
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return null
  }
  if (!isArtifactKind(segments[0]!)) return null
  return segments.join('/')
}

function collectReferenceStrings(
  value: unknown,
  root: string,
  refs: Set<string>,
  state: { count: number },
  depth = 0
): void {
  if (state.count >= MAX_REFERENCE_STRINGS) {
    throw new Error(
      `Artifact protection reference scan exceeded the ${MAX_REFERENCE_STRINGS}-reference bound.`
    )
  }
  if (depth > MAX_REFERENCE_DEPTH) {
    throw new Error(
      `Artifact protection reference scan exceeded the maximum JSON depth of ${MAX_REFERENCE_DEPTH}.`
    )
  }
  if (typeof value === 'string') {
    const ref = artifactRefFromString(value, root)
    if (ref !== null) {
      refs.add(ref)
      state.count += 1
    }
    return
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      collectReferenceStrings(entry, root, refs, state, depth + 1)
    }
    return
  }
  if (!isRecord(value)) return
  for (const [key, entry] of Object.entries(value)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue
    if (key === 'pinnedPrg' && isRecord(entry) && typeof entry.file === 'string') {
      const bare = basename(entry.file)
      if (bare.length > 0 && bare !== '.' && bare !== '..') {
        refs.add(`benchmarks/${bare}`)
        state.count += 1
      }
    }
    if (key === 'pinnedPrg' && typeof entry === 'string') {
      const ref = artifactRefFromString(entry, root)
      if (ref !== null) {
        refs.add(ref)
        state.count += 1
      } else {
        const bare = basename(entry)
        if (bare.length > 0 && bare !== '.' && bare !== '..') {
          refs.add(`benchmarks/${bare}`)
          state.count += 1
        }
      }
    }
    collectReferenceStrings(entry, root, refs, state, depth + 1)
  }
}

async function scanReferenceJsonTree(
  kind: ArtifactKind,
  root: string,
  rootReal: string,
  refs: Set<string>,
  state: { count: number; files: number },
  warnings: string[]
): Promise<void> {
  const kindDir = join(root, kind)
  if (!(await lstatIfExists(kindDir))) return
  const visit = async (directory: string, prefix: string): Promise<void> => {
    const dirInfo = await lstat(directory)
    if (dirInfo.isSymbolicLink()) {
      warnings.push(`Skipped symlink directory "${prefix}" during reference protection scan.`)
      return
    }
    if (!dirInfo.isDirectory()) return
    const realDir = await realpath(directory)
    if (!isInsideReal(rootReal, realDir)) {
      throw new Error(`Reference scan directory "${prefix}" resolves outside the artifact root.`)
    }
    const dirents = await readdir(directory, { withFileTypes: true })
    dirents.sort((left, right) => compareCodePoints(left.name, right.name))
    for (const dirent of dirents) {
      const abs = join(directory, dirent.name)
      const ref = `${prefix}/${dirent.name}`
      const info = await lstat(abs)
      if (info.isSymbolicLink()) {
        warnings.push(`Skipped symlink "${ref}" during reference protection scan.`)
        continue
      }
      if (info.isDirectory()) {
        await visit(abs, ref)
        continue
      }
      if (!info.isFile()) continue
      if (extname(dirent.name).toLowerCase() !== '.json') continue
      state.files += 1
      if (state.files > MAX_REFERENCE_JSON_FILES) {
        throw new Error(
          `Artifact protection reference scan exceeded the ${MAX_REFERENCE_JSON_FILES}-file bound.`
        )
      }
      if (info.size > MAX_REFERENCE_JSON_BYTES) {
        throw new Error(
          `Reference manifest "${ref}" exceeds the ${MAX_REFERENCE_JSON_BYTES}-byte scan bound.`
        )
      }
      let parsed: unknown
      try {
        const handle = await open(abs, 'r')
        let bytes: Buffer
        try {
          bytes = Buffer.allocUnsafe(info.size)
          let offset = 0
          while (offset < bytes.length) {
            const result = await handle.read(bytes, offset, bytes.length - offset, offset)
            if (result.bytesRead === 0) break
            offset += result.bytesRead
          }
          bytes = bytes.subarray(0, offset)
        } finally {
          await handle.close()
        }
        parsed = JSON.parse(bytes.toString('utf8')) as unknown
      } catch (error) {
        throw new Error(
          `Could not read protection reference JSON "${ref}": ${sentence(errorMessage(error))}`,
          { cause: error }
        )
      }
      const localRefs = new Set<string>()
      collectReferenceStrings(parsed, root, localRefs, state)
      const selfBundle =
        ref.startsWith('reports/') && ref.split('/').length >= 3
          ? `reports/${ref.split('/')[1]}`
          : null
      for (const found of localRefs) {
        if (selfBundle !== null && (found === selfBundle || found.startsWith(`${selfBundle}/`))) {
          continue
        }
        refs.add(found)
      }
    }
  }
  await visit(kindDir, kind)
}

async function defaultScanReferences(
  _store: ArtifactStore,
  root: string
): Promise<ReferenceScanResult> {
  const rootResolved = resolve(root)
  const rootReal = await realpath(rootResolved)
  const refs = new Set<string>()
  const warnings: string[] = []
  const state = { count: 0, files: 0 }
  for (const kind of ['reports', 'benchmarks'] as const) {
    await scanReferenceJsonTree(kind, rootResolved, rootReal, refs, state, warnings)
  }
  return { protectedRefs: refs, warnings }
}

async function measureReportBundle(
  root: string,
  rootReal: string,
  reportDir: string,
  runId: string,
  createdAt: string,
  warnings: string[]
): Promise<InternalReportBundle | null> {
  const bundleRef = `reports/${runId}`
  if (!isInsideRoot(root, resolve(reportDir))) {
    warnings.push(`Report bundle "${runId}" resolves outside the artifact root and was skipped.`)
    return null
  }
  let totalBytes = 0
  let latestMtimeMs = 0
  let skipped = false
  const visitedDirs = new Set<string>()
  const visit = async (directory: string, relativePrefix: string): Promise<void> => {
    let realDirectory: string
    try {
      realDirectory = await realpath(directory)
    } catch (error) {
      warnings.push(
        `Could not resolve report bundle "${runId}" directory "${relativePrefix}": ${sentence(errorMessage(error))}`
      )
      skipped = true
      return
    }
    if (!isInsideReal(rootReal, realDirectory)) {
      warnings.push(
        `Report bundle "${runId}" contains a directory outside the artifact root and was skipped.`
      )
      skipped = true
      return
    }
    if (visitedDirs.has(realDirectory)) return
    visitedDirs.add(realDirectory)
    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch (error) {
      warnings.push(
        `Could not read report bundle "${runId}" directory "${relativePrefix}": ${sentence(errorMessage(error))}`
      )
      skipped = true
      return
    }
    entries.sort((left, right) => compareCodePoints(left.name, right.name))
    for (const dirent of entries) {
      const abs = join(directory, dirent.name)
      const ref = `${bundleRef}/${relativePrefix}${dirent.name}`
      let info: Stats
      try {
        info = await lstat(abs)
      } catch (error) {
        warnings.push(
          `Could not inspect report bundle "${runId}" entry "${ref}": ${sentence(errorMessage(error))}`
        )
        skipped = true
        continue
      }
      if (info.isSymbolicLink()) {
        warnings.push(`Report bundle "${runId}" contains symlink "${ref}" and was skipped.`)
        skipped = true
        continue
      }
      if (info.isDirectory()) {
        await visit(abs, `${relativePrefix}${dirent.name}/`)
        continue
      }
      if (!info.isFile()) {
        warnings.push(`Report bundle "${runId}" contains non-regular "${ref}" and was skipped.`)
        skipped = true
        continue
      }
      totalBytes += info.size
      if (info.mtimeMs > latestMtimeMs) latestMtimeMs = info.mtimeMs
    }
  }
  if (!(await lstatIfExists(reportDir))) return null
  await visit(reportDir, '')
  if (skipped) return null
  if (latestMtimeMs === 0) {
    const dirInfo = await lstat(reportDir)
    latestMtimeMs = dirInfo.mtimeMs
  }
  const createdMs = Date.parse(createdAt)
  return {
    abs: reportDir,
    ref: bundleRef,
    kind: 'reports',
    bytes: totalBytes,
    createdAt,
    modifiedAt: new Date(latestMtimeMs).toISOString(),
    createdMs: Number.isNaN(createdMs) ? 0 : createdMs,
    modifiedAtMs: latestMtimeMs,
    extension: '',
    runId,
    bundleDir: reportDir
  }
}

async function collectReportBundles(
  store: ArtifactStore,
  root: string,
  rootReal: string,
  warnings: string[]
): Promise<{ bundles: InternalReportBundle[]; scopeCount: number }> {
  const listed = await listTestReports(store, { kind: 'test_report' })
  warnings.push(...listed.warnings)
  const bundles: InternalReportBundle[] = []
  for (const report of listed.reports) {
    if (report.kind !== 'test_report' || !isPrunableReportKind(report.kind)) continue
    const bundle = await measureReportBundle(
      root,
      rootReal,
      report.reportDir,
      report.runId,
      report.createdAt,
      warnings
    )
    if (bundle !== null) bundles.push(bundle)
  }
  return { bundles, scopeCount: bundles.length }
}

function oldestFirst(left: InternalEntry, right: InternalEntry): number {
  return left.modifiedAtMs - right.modifiedAtMs || compareCodePoints(left.ref, right.ref)
}

function selectFileCandidates(
  eligible: readonly InternalEntry[],
  request: ArtifactPruneRequest,
  nowMs: number
): InternalEntry[] {
  const selected = new Map<string, InternalEntry>()
  const add = (entry: InternalEntry): void => {
    selected.set(entry.ref, entry)
  }
  if (request.maxAgeDays !== undefined) {
    const cutoff = nowMs - request.maxAgeDays * DAY_MS
    for (const entry of eligible) {
      if (entry.modifiedAtMs < cutoff) add(entry)
    }
  } else if (request.maxFiles !== undefined) {
    const newest = [...eligible].sort(
      (left, right) =>
        right.modifiedAtMs - left.modifiedAtMs || compareCodePoints(right.ref, left.ref)
    )
    for (let index = request.maxFiles; index < newest.length; index += 1) {
      add(newest[index]!)
    }
  } else if (request.maxBytes !== undefined) {
    const oldest = [...eligible].sort(oldestFirst)
    let total = oldest.reduce((sum, entry) => sum + entry.bytes, 0)
    for (const entry of oldest) {
      if (total <= request.maxBytes) break
      add(entry)
      total -= entry.bytes
    }
  } else {
    const newest = [...eligible].sort(
      (left, right) =>
        right.modifiedAtMs - left.modifiedAtMs || compareCodePoints(right.ref, left.ref)
    )
    for (let index = DEFAULT_CAPTURE_MAX_FILES; index < newest.length; index += 1) {
      add(newest[index]!)
    }
    const oldest = [...eligible].sort(oldestFirst)
    let total = oldest.reduce((sum, entry) => sum + entry.bytes, 0)
    for (const entry of oldest) {
      if (total <= DEFAULT_CAPTURE_MAX_BYTES) break
      add(entry)
      total -= entry.bytes
    }
  }
  return [...selected.values()].sort(oldestFirst)
}

function reportNewestOrder(left: InternalEntry, right: InternalEntry): number {
  return right.createdMs - left.createdMs || compareCodePoints(right.ref, left.ref)
}

function reportOldestOrder(left: InternalEntry, right: InternalEntry): number {
  return left.createdMs - right.createdMs || compareCodePoints(left.ref, right.ref)
}

function selectReportCandidates(
  eligible: readonly InternalEntry[],
  request: ArtifactPruneRequest,
  nowMs: number
): InternalEntry[] {
  const selected = new Map<string, InternalEntry>()
  const add = (entry: InternalEntry): void => {
    selected.set(entry.ref, entry)
  }
  if (request.maxAgeDays !== undefined) {
    const cutoff = nowMs - request.maxAgeDays * DAY_MS
    for (const entry of eligible) if (entry.createdMs < cutoff) add(entry)
  } else if (request.maxFiles !== undefined) {
    const newest = [...eligible].sort(reportNewestOrder)
    for (let index = request.maxFiles; index < newest.length; index += 1) add(newest[index]!)
  } else if (request.maxBytes !== undefined) {
    const oldest = [...eligible].sort(reportOldestOrder)
    let total = oldest.reduce((sum, entry) => sum + entry.bytes, 0)
    for (const entry of oldest) {
      if (total <= request.maxBytes) break
      add(entry)
      total -= entry.bytes
    }
  } else {
    const cutoff = nowMs - DEFAULT_REPORT_RETENTION_DAYS * DAY_MS
    for (const entry of eligible) if (entry.createdMs < cutoff) add(entry)
    const newest = [...eligible].sort(reportNewestOrder)
    for (let index = DEFAULT_REPORT_RETENTION_COUNT; index < newest.length; index += 1) {
      add(newest[index]!)
    }
  }
  return [...selected.values()].sort(oldestFirst)
}

async function cleanupEmptyParents(startDirectory: string, root: string): Promise<void> {
  let current = resolve(startDirectory)
  const rootResolved = resolve(root)
  while (isInsideRoot(rootResolved, current) && current !== rootResolved) {
    let info: Stats
    try {
      info = await lstat(current)
    } catch {
      break
    }
    if (info.isSymbolicLink() || !info.isDirectory()) break
    try {
      await rmdir(current)
    } catch {
      break
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
}

async function executePrune(
  store: ArtifactStore,
  request: ArtifactPruneRequest,
  deps: ArtifactToolDeps
): Promise<ArtifactPruneResponse> {
  const root = resolve(store.root)
  const warnings: string[] = []
  const errors: Array<{ path: string; message: string }> = []
  const selectedKinds = new Set<ArtifactKind>(request.kind)
  const fileKinds = request.kind.filter((kind) => kind !== 'reports')
  const includeReports = selectedKinds.has('reports')

  let rootReal: string
  try {
    rootReal = await realpath(root)
  } catch (error) {
    throw new Error(
      `Could not resolve the artifact root "${root}": ${sentence(errorMessage(error))}`,
      {
        cause: error
      }
    )
  }

  const fileScopeResult = await collectArtifactFiles(store, fileKinds)
  warnings.push(...fileScopeResult.warnings)
  const reportScope = includeReports
    ? await collectReportBundles(store, root, rootReal, warnings)
    : { bundles: [], scopeCount: 0 }

  const scopeCount = fileScopeResult.entries.length + reportScope.scopeCount
  const nowMs = (deps.now ?? (() => new Date()))().getTime()

  let protectedRefs = new Set<string>()
  let scanFailed = false
  try {
    const scanner = deps.scanReferences ?? defaultScanReferences
    const scan = await scanner(store, root)
    protectedRefs = new Set(scan.protectedRefs)
    if (scan.warnings !== undefined) warnings.push(...scan.warnings)
  } catch (error) {
    scanFailed = true
    warnings.push(
      `Artifact protection reference scan failed: ${sentence(errorMessage(error))} No prune candidates were selected or removed.`
    )
  }
  if (deps.currentBuildId !== undefined && deps.currentBuildId !== null) {
    if (!/^[A-Za-z0-9._-]{1,200}$/.test(deps.currentBuildId)) {
      scanFailed = true
      warnings.push(
        'Current build identity is not safe for artifact protection; no prune candidates were selected or removed.'
      )
    } else {
      for (const name of ['manifest.json', 'main.prg', 'labels.json']) {
        protectedRefs.add(`builds/${deps.currentBuildId}/${name}`)
      }
    }
  }

  let candidates: InternalEntry[] = []
  if (!scanFailed) {
    const unprotectedFiles = fileScopeResult.entries.filter(
      (entry) => !protectedRefs.has(entry.ref)
    )
    const unprotectedReports = reportScope.bundles.filter((entry) => {
      if (protectedRefs.has(entry.ref)) return false
      for (const ref of protectedRefs) {
        if (ref.startsWith(`${entry.ref}/`)) return false
      }
      return true
    })
    const fileCandidates =
      fileKinds.length > 0 ? selectFileCandidates(unprotectedFiles, request, nowMs) : []
    const reportCandidates = includeReports
      ? selectReportCandidates(unprotectedReports, request, nowMs)
      : []
    candidates = [...fileCandidates, ...reportCandidates].sort(oldestFirst)
  }

  const candidateCount = candidates.length
  const candidateBytes = candidates.reduce((sum, entry) => sum + entry.bytes, 0)
  const candidatesTruncated = candidateCount > MAX_ARTIFACT_RESULT_ENTRIES
  const candidateOutput: ArtifactPruneCandidate[] = candidates
    .slice(0, MAX_ARTIFACT_RESULT_ENTRIES)
    .map((entry) => ({
      ref: entry.ref,
      path: entry.ref,
      kind: entry.kind,
      bytes: entry.bytes,
      createdAt: entry.createdAt,
      modifiedAt: entry.modifiedAt
    }))

  const removed: ArtifactPruneRemoved[] = []
  let removedCount = 0
  let removedBytes = 0
  let freedBytes = 0

  if (request.apply) {
    for (const candidate of candidates) {
      if (candidate.kind === 'reports') {
        const bundle = candidate as InternalReportBundle
        try {
          const info = await lstatIfExists(candidate.abs)
          if (!info) continue
          if (info.isSymbolicLink() || !info.isDirectory()) {
            warnings.push(
              `Artifact "${candidate.ref}" changed to a symlink or non-directory and was skipped.`
            )
            continue
          }
          if (!isInsideRoot(root, resolve(candidate.abs))) {
            warnings.push(
              `Artifact "${candidate.ref}" resolves outside the artifact root and was skipped.`
            )
            continue
          }
          const realBundle = await realpath(candidate.abs)
          if (!isInsideReal(rootReal, realBundle)) {
            warnings.push(
              `Artifact "${candidate.ref}" resolves outside the artifact root and was skipped.`
            )
            continue
          }
          await removeTestReportBundle(store, bundle.bundleDir)
          removedCount += 1
          removedBytes += candidate.bytes
          freedBytes += candidate.bytes
          if (removed.length < MAX_ARTIFACT_RESULT_ENTRIES) {
            removed.push({ ref: candidate.ref, path: candidate.ref, bytes: candidate.bytes })
          }
        } catch (error) {
          errors.push({
            path: candidate.ref,
            message: truncateMessage(errorMessage(error))
          })
        }
        continue
      }
      try {
        const info = await lstatIfExists(candidate.abs)
        if (!info) continue
        if (info.isSymbolicLink() || !info.isFile()) {
          warnings.push(
            `Artifact "${candidate.ref}" changed to a symlink or non-regular file and was skipped.`
          )
          continue
        }
        if (!isInsideRoot(root, resolve(candidate.abs))) {
          warnings.push(
            `Artifact "${candidate.ref}" resolves outside the artifact root and was skipped.`
          )
          continue
        }
        const realFile = await realpath(candidate.abs)
        if (!isInsideReal(rootReal, realFile)) {
          warnings.push(
            `Artifact "${candidate.ref}" resolves outside the artifact root and was skipped.`
          )
          continue
        }
        await unlink(candidate.abs)
        removedCount += 1
        removedBytes += candidate.bytes
        freedBytes += candidate.bytes
        if (removed.length < MAX_ARTIFACT_RESULT_ENTRIES) {
          removed.push({ ref: candidate.ref, path: candidate.ref, bytes: candidate.bytes })
        }
        await cleanupEmptyParents(dirname(candidate.abs), root)
      } catch (error) {
        errors.push({
          path: candidate.ref,
          message: truncateMessage(errorMessage(error))
        })
      }
    }
  }

  const keptCount = Math.max(0, scopeCount - (request.apply ? removedCount : candidateCount))
  return {
    action: 'prune',
    ok: true,
    applied: request.apply,
    dryRun: !request.apply,
    candidates: candidateOutput,
    candidateCount,
    candidateBytes,
    candidatesTruncated,
    removed,
    removedCount,
    removedTruncated: removedCount > MAX_ARTIFACT_RESULT_ENTRIES,
    removedBytes,
    freedBytes,
    keptCount,
    errors,
    warnings
  }
}

export async function executeArtifactRequest(
  store: ArtifactStore,
  request: ArtifactRequest,
  deps: ArtifactToolDeps = {}
): Promise<ArtifactResponse> {
  if (request.action === 'list') return executeList(store, request)
  if (request.action === 'inspect') return executeInspect(store, request)
  return executePrune(store, request, deps)
}

export async function runArtifactTool(
  store: ArtifactStore,
  input: unknown,
  deps: ArtifactToolDeps = {}
): Promise<ArtifactResponse> {
  const request = parseArtifactRequest(input)
  return executeArtifactRequest(store, request, deps)
}
