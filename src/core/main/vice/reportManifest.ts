// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import type { Stats } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { BuildIdentity, MachineId } from '../../shared/types'
import type { ArtifactStore } from './artifacts'
import { assertDiskSpaceForWrite, writeConfinedDirectoryExport } from './projectExport'

export type ReportKind =
  | 'test_report'
  | 'gameplay_test'
  | 'run_frames'
  | 'snapshot_fork'
  | 'sid_compare'
  | 'sprite_mux_check'

export type ReportStatus = 'completed' | 'failed' | 'timeout' | 'cancelled'

export const REPORT_KINDS: readonly ReportKind[] = [
  'test_report',
  'gameplay_test',
  'run_frames',
  'snapshot_fork',
  'sid_compare',
  'sprite_mux_check'
]

export const REPORT_STATUSES: readonly ReportStatus[] = [
  'completed',
  'failed',
  'timeout',
  'cancelled'
]

export interface ReportManifestCore {
  schemaVersion: 1
  kind: ReportKind
  tool: string
  runId: string
  title: string
  createdAt: string
  serverVersion: string
  build: BuildIdentity | null
  machine: MachineId | null
  videoStandard: 'PAL' | 'NTSC' | null
  status: ReportStatus
  ok: boolean
  summary: Record<string, unknown>
  warnings: string[]
}

export interface ClassifiedManifest {
  kind: ReportKind | null
  manifest: ReportManifestCore | null
  legacy: boolean
  warnings: Array<{ path: string; reason: string }>
}

export interface WriteFlatReportBundleInput {
  runId: string
  manifest: ReportManifestCore
  payload: Record<string, unknown>
  progress?: { json: Record<string, unknown>; jsonl?: string[] }
  assets?: Array<{ name: string; bytes: Buffer }>
  overwrite?: boolean
}

export interface WriteFlatReportBundleResult {
  reportPath: string
  progressPath: string | null
  assets: Array<{ path: string; bytes: number; sha256: string }>
}

const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const SAFE_ASSET_NAME = /^[A-Za-z0-9._-]{1,120}$/
const MACHINES: ReadonlySet<string> = new Set(['c64', 'c128', 'vic20', 'pet', 'plus4'])
const VIDEO_STANDARDS: ReadonlySet<string> = new Set(['PAL', 'NTSC'])
const CORE_FIELDS = [
  'schemaVersion',
  'kind',
  'tool',
  'runId',
  'title',
  'createdAt',
  'serverVersion',
  'build',
  'machine',
  'videoStandard',
  'status',
  'ok',
  'summary',
  'warnings'
] as const
const CORE_FIELD_SET: ReadonlySet<string> = new Set(CORE_FIELDS)
const VOLATILE_FIELDS: ReadonlySet<string> = new Set([
  'runId',
  'createdAt',
  'reportPath',
  'progressPath',
  'exportPath',
  'wallMs',
  'elapsedMs',
  'speedFactor',
  'timeoutMs',
  'timestamp'
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sha256Hex(value: Uint8Array | string): string {
  return createHash('sha256').update(value).digest('hex')
}

function malformed(path: string, reason: string): ClassifiedManifest {
  return { kind: null, manifest: null, legacy: false, warnings: [{ path, reason }] }
}

function isStrictIsoUtcTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/.exec(value)
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = Number(match[6])
  const millisecond = Number((match[7] ?? '').padEnd(3, '0'))
  const date = new Date(Date.UTC(2000, month - 1, day, hour, minute, second, millisecond))
  date.setUTCFullYear(year)
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day &&
    date.getUTCHours() === hour &&
    date.getUTCMinutes() === minute &&
    date.getUTCSeconds() === second &&
    date.getUTCMilliseconds() === millisecond
  )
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

/** Canonical UTF-8 JSON: keys sorted by Unicode code point, no whitespace. */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error('Canonical JSON cannot encode a non-finite number.')
    }
    return JSON.stringify(value)
  }
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort(compareCodePoints)
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(',')}}`
  }
  throw new Error('Canonical JSON cannot encode this value.')
}

function stripVolatile(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => stripVolatile(entry))
  if (isRecord(value)) {
    const result: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value)) {
      if (VOLATILE_FIELDS.has(key)) continue
      result[key] = stripVolatile(entry)
    }
    return result
  }
  return value
}

/** SHA-256 over canonical JSON with volatile fields excluded at any depth. */
export function deterministicReportHash(value: unknown): string {
  return createHash('sha256')
    .update(canonicalJson(stripVolatile(value)), 'utf8')
    .digest('hex')
}

export function reportStatusFromVerdict(
  verdict: 'PASS' | 'FAIL' | 'GO' | 'NO-GO' | 'INCONCLUSIVE',
  ok: boolean
): { status: ReportStatus; ok: boolean } {
  void ok
  return {
    status: 'completed',
    ok: verdict === 'PASS' || verdict === 'GO'
  }
}

export function validateRunId(value: string): string {
  if (typeof value !== 'string' || !RUN_ID_PATTERN.test(value)) {
    throw new Error(
      'Report runId must be a safe flat name of 1-128 characters starting with a letter or digit and using letters, digits, dot, underscore or dash.'
    )
  }
  return value
}

function formatUtcTimestamp(date: Date): string {
  return date
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z')
}

export function generateRunId(
  tool: string,
  now: Date = new Date(),
  random: () => string = () => randomUUID().replaceAll('-', '').slice(0, 8)
): string {
  const safeTool =
    String(tool)
      .replace(/[^A-Za-z0-9._-]+/g, '_')
      .replace(/^[^A-Za-z0-9]+/, '')
      .replace(/-+$/g, '') || 'report'
  const randomValue = String(random())
    .replace(/[^A-Za-z0-9_-]+/g, '')
    .slice(0, 24)
  const suffix = randomValue.length > 0 ? randomValue : randomUUID().slice(0, 8)
  const stamp = formatUtcTimestamp(now)
  let prefix = safeTool
  let id = `${prefix}-${stamp}-${suffix}`
  if (id.length > 128) {
    prefix = prefix.slice(0, Math.max(1, 128 - stamp.length - suffix.length - 2))
    id = `${prefix}-${stamp}-${suffix}`
  }
  return validateRunId(id)
}

export function isPrunableReportKind(kind: ReportKind): boolean {
  return kind === 'test_report'
}

function isValidBuildIdentity(value: unknown): value is BuildIdentity {
  if (!isRecord(value)) return false
  if (value.schemaVersion !== 1) return false
  return typeof value.buildId === 'string' && value.buildId.length > 0
}

function isCoreSummary(value: unknown): value is Record<string, unknown> {
  return isRecord(value)
}

function isWarnings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string')
}

function validateCoreFields(
  record: Record<string, unknown>,
  options: { legacy: boolean }
): { error?: string; title?: string; runId?: string } {
  for (const field of CORE_FIELDS) {
    if (
      options.legacy &&
      (field === 'kind' || field === 'tool' || field === 'status' || field === 'ok')
    ) {
      continue
    }
    if (!(field in record) || record[field] === undefined) {
      return { error: `missing required core field "${field}"` }
    }
  }
  if (record.schemaVersion !== 1) {
    return { error: 'schemaVersion must be 1' }
  }
  if (typeof record.tool !== 'string' || record.tool.length === 0) {
    return { error: 'core field "tool" must be a non-empty string' }
  }
  if (typeof record.runId !== 'string' || !RUN_ID_PATTERN.test(record.runId)) {
    return { error: `unsafe runId "${String(record.runId)}"` }
  }
  if (typeof record.title !== 'string') {
    return { error: 'core field "title" must be a string' }
  }
  const titleLimit = options.legacy ? 300 : 200
  if (record.title.length > titleLimit) {
    return {
      error: options.legacy ? 'legacy title exceeds 300 characters' : 'title exceeds 200 characters'
    }
  }
  if (!isStrictIsoUtcTimestamp(record.createdAt)) {
    return { error: 'core field "createdAt" must be a strict ISO-8601 UTC timestamp string' }
  }
  if (typeof record.serverVersion !== 'string' || record.serverVersion.length === 0) {
    return { error: 'core field "serverVersion" must be a non-empty string' }
  }
  if (record.build !== null) {
    if (!isValidBuildIdentity(record.build)) {
      return { error: 'core field "build" must be a BuildIdentity object or null' }
    }
  }
  if (record.machine !== null) {
    if (typeof record.machine !== 'string' || !MACHINES.has(record.machine)) {
      return { error: 'core field "machine" must be a supported machine id or null' }
    }
  }
  if (record.videoStandard !== null) {
    if (typeof record.videoStandard !== 'string' || !VIDEO_STANDARDS.has(record.videoStandard)) {
      return { error: 'core field "videoStandard" must be "PAL", "NTSC" or null' }
    }
  }
  if (typeof record.ok !== 'boolean') {
    return { error: 'core field "ok" must be a boolean' }
  }
  if (!isCoreSummary(record.summary)) {
    return { error: 'core field "summary" must be an object' }
  }
  if (!isWarnings(record.warnings)) {
    return { error: 'core field "warnings" must be an array of strings' }
  }
  return {}
}

function validateKindPayload(kind: ReportKind, record: Record<string, unknown>): string | null {
  if (record.kind !== kind) return null
  const requireRecord = (key: string): string | null =>
    isRecord(record[key]) ? null : `explicit kind "${kind}" requires ${key} to be an object`
  const requireArray = (key: string): string | null =>
    Array.isArray(record[key]) ? null : `explicit kind "${kind}" requires ${key} to be an array`
  switch (kind) {
    case 'test_report':
      return requireArray('results') ?? requireRecord('artifacts')
    case 'gameplay_test': {
      const scenario = requireRecord('scenario')
      if (scenario !== null) return scenario
      const evidenceError = requireRecord('evidence')
      if (evidenceError !== null) return evidenceError
      const evidence = record.evidence as Record<string, unknown>
      for (const key of ['screenshots', 'diffs', 'traces', 'memoryDumps']) {
        if (!Array.isArray(evidence[key])) {
          return `explicit kind "gameplay_test" evidence.${key} must be an array`
        }
      }
      return null
    }
    case 'run_frames':
    case 'snapshot_fork':
    case 'sid_compare':
    case 'sprite_mux_check':
      return requireRecord('payload') ?? requireArray('evidence')
  }
}

function normalizeLegacyBuild(value: unknown): BuildIdentity | null {
  if (!isRecord(value)) return null
  if (isRecord(value.primary) && isValidBuildIdentity(value.primary)) {
    return value.primary
  }
  if (isValidBuildIdentity(value)) return value
  return null
}

function classifyKinded(record: Record<string, unknown>, path: string): ClassifiedManifest {
  const kind = record.kind
  if (typeof kind !== 'string') {
    return malformed(path, 'explicit report kind must be a string')
  }
  if (!(REPORT_KINDS as readonly string[]).includes(kind)) {
    return malformed(path, `unknown report kind "${kind}"`)
  }
  const typedKind = kind as ReportKind
  const fieldValidation = validateCoreFields(record, { legacy: false })
  if (fieldValidation.error !== undefined) return malformed(path, fieldValidation.error)
  if (!(REPORT_STATUSES as readonly string[]).includes(String(record.status))) {
    return malformed(
      path,
      `explicit kind "${typedKind}" has invalid status "${String(record.status)}"`
    )
  }
  const payloadError = validateKindPayload(typedKind, record)
  if (payloadError !== null) return malformed(path, payloadError)
  const manifest: ReportManifestCore = {
    schemaVersion: 1,
    kind: typedKind,
    tool: record.tool as string,
    runId: record.runId as string,
    title: record.title as string,
    createdAt: record.createdAt as string,
    serverVersion: record.serverVersion as string,
    build: record.build as BuildIdentity | null,
    machine: record.machine as MachineId | null,
    videoStandard: record.videoStandard as 'PAL' | 'NTSC' | null,
    status: record.status as ReportStatus,
    ok: record.ok as boolean,
    summary: record.summary as Record<string, unknown>,
    warnings: [...(record.warnings as string[])]
  }
  return { kind: typedKind, manifest, legacy: false, warnings: [] }
}

function legacyStatus(record: Record<string, unknown>): {
  status?: ReportStatus
  ok?: boolean
  error?: string
} {
  const raw = record.status
  if (raw === undefined) {
    return record.ok === true ? { status: 'completed', ok: true } : { status: 'failed', ok: false }
  }
  if (typeof raw !== 'string') return { error: 'legacy status must be a string' }
  switch (raw) {
    case 'passed':
      return { status: 'completed', ok: true }
    case 'failed':
    case 'error':
      return { status: 'failed', ok: false }
    case 'cancelled':
      return { status: 'cancelled', ok: false }
    case 'timeout':
      return { status: 'timeout', ok: false }
    default:
      return { error: `unknown legacy status "${raw}"` }
  }
}

function validateLegacyGameplayShape(record: Record<string, unknown>): string | null {
  if (!isRecord(record.scenario)) return 'legacy gameplay manifest requires a scenario object'
  if (!isRecord(record.evidence)) return 'legacy gameplay manifest requires an evidence object'
  const scenario = record.scenario
  if (typeof scenario.name !== 'string') {
    return 'legacy gameplay scenario requires a name string'
  }
  for (const key of ['stepsTotal', 'stepsPassed', 'stepsFailed', 'stepsSkipped']) {
    if (typeof scenario[key] !== 'number' || !Number.isInteger(scenario[key])) {
      return `legacy gameplay scenario.${key} must be an integer`
    }
  }
  const evidence = record.evidence
  for (const key of ['screenshots', 'diffs', 'traces', 'memoryDumps']) {
    if (!Array.isArray(evidence[key])) {
      return `legacy gameplay evidence.${key} must be an array`
    }
  }
  return null
}

function validateLegacyTestReportShape(record: Record<string, unknown>): string | null {
  if (!Array.isArray(record.results)) return 'legacy test_report requires a results array'
  if (!isRecord(record.artifacts)) return 'legacy test_report requires an artifacts object'
  const summary = record.summary
  if (!isRecord(summary)) return 'legacy test_report requires a summary object'
  for (const key of ['total', 'pass', 'fail', 'warn']) {
    if (typeof summary[key] !== 'number' || !Number.isInteger(summary[key])) {
      return `legacy test_report summary.${key} must be an integer`
    }
  }
  return null
}

function classifyLegacy(record: Record<string, unknown>, path: string): ClassifiedManifest {
  const isGameplay = record.tool === 'gameplay_test'
  if (isGameplay) {
    const shapeError = validateLegacyGameplayShape(record)
    if (shapeError !== null) return malformed(path, shapeError)
  } else {
    const shapeError = validateLegacyTestReportShape(record)
    if (shapeError !== null) return malformed(path, shapeError)
  }
  if (record.schemaVersion !== 1) return malformed(path, 'schemaVersion must be 1')
  if (typeof record.runId !== 'string' || !RUN_ID_PATTERN.test(record.runId)) {
    return malformed(path, `unsafe runId "${String(record.runId)}"`)
  }
  if (record.createdAt === undefined) return malformed(path, 'missing legacy field "createdAt"')
  if (!isStrictIsoUtcTimestamp(record.createdAt)) {
    return malformed(path, 'legacy createdAt must be a strict ISO-8601 UTC timestamp string')
  }
  if (typeof record.serverVersion !== 'string' || record.serverVersion.length === 0) {
    return malformed(path, 'legacy serverVersion must be a non-empty string')
  }
  if (record.machine !== null && record.machine !== undefined) {
    if (typeof record.machine !== 'string' || !MACHINES.has(record.machine)) {
      return malformed(path, 'legacy machine must be a supported machine id or null')
    }
  }
  if (record.videoStandard !== null && record.videoStandard !== undefined) {
    if (typeof record.videoStandard !== 'string' || !VIDEO_STANDARDS.has(record.videoStandard)) {
      return malformed(path, 'legacy videoStandard must be "PAL", "NTSC" or null')
    }
  }
  if (record.warnings !== undefined && !isWarnings(record.warnings)) {
    return malformed(path, 'legacy warnings must be an array of strings')
  }

  let title: string
  if (isGameplay) {
    if (record.title !== undefined) {
      if (typeof record.title !== 'string') return malformed(path, 'legacy title must be a string')
      if (record.title.length > 300) return malformed(path, 'legacy title exceeds 300 characters')
      title = record.title
    } else {
      const scenario = record.scenario as Record<string, unknown>
      const constructed = `Gameplay test: ${String(scenario.name)}`
      title = constructed.length > 300 ? constructed.slice(0, 300) : constructed
    }
  } else {
    if (typeof record.title !== 'string') return malformed(path, 'legacy title must be a string')
    if (record.title.length > 300) return malformed(path, 'legacy title exceeds 300 characters')
    title = record.title
  }

  const mapping = legacyStatus(record)
  if (mapping.error !== undefined || mapping.status === undefined || mapping.ok === undefined) {
    return malformed(path, mapping.error ?? 'invalid legacy status')
  }
  const scenario = isGameplay ? (record.scenario as Record<string, unknown>) : undefined
  const summary = isRecord(record.summary)
    ? record.summary
    : isGameplay
      ? {
          decision: mapping.ok ? 'PASS' : 'FAIL',
          stepsPassed: Number(scenario?.stepsPassed ?? 0),
          stepsTotal: Number(scenario?.stepsTotal ?? 0)
        }
      : null
  if (summary === null) return malformed(path, 'legacy test_report summary must be an object')
  const build = normalizeLegacyBuild(record.build)
  const kind: ReportKind = isGameplay ? 'gameplay_test' : 'test_report'
  const manifest: ReportManifestCore = {
    schemaVersion: 1,
    kind,
    tool: kind,
    runId: record.runId,
    title,
    createdAt: record.createdAt,
    serverVersion: record.serverVersion,
    build,
    machine: (record.machine as MachineId | null | undefined) ?? null,
    videoStandard: (record.videoStandard as 'PAL' | 'NTSC' | null | undefined) ?? null,
    status: mapping.status,
    ok: mapping.ok,
    summary,
    warnings: Array.isArray(record.warnings) ? [...(record.warnings as string[])] : []
  }
  const migrationWarnings = title.length > 200 ? [{ path, reason: 'legacy-title-over-200' }] : []
  return { kind, manifest, legacy: true, warnings: migrationWarnings }
}

/** Classify a new or legacy report manifest without ever throwing. */
export function classifyReportManifest(raw: unknown, path: string): ClassifiedManifest {
  let value = raw
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value) as unknown
    } catch {
      return malformed(path, 'invalid JSON manifest')
    }
  }
  if (!isRecord(value)) {
    return malformed(path, 'report manifest must be a JSON object')
  }
  if ('kind' in value && value.kind !== undefined) {
    return classifyKinded(value, path)
  }
  if (value.tool === 'gameplay_test' && isRecord(value.scenario) && isRecord(value.evidence)) {
    return classifyLegacy(value, path)
  }
  if (Array.isArray(value.results) && isRecord(value.artifacts)) {
    return classifyLegacy(value, path)
  }
  return malformed(path, 'report manifest is missing kind and does not match a legacy report shape')
}

function validateBundleManifest(manifest: ReportManifestCore, runId: string): void {
  if (!isRecord(manifest)) throw new Error('Flat report bundle requires a manifest object.')
  for (const key of Object.keys(manifest)) {
    if (!CORE_FIELD_SET.has(key)) {
      throw new Error(`Flat report manifest has unknown core field "${key}".`)
    }
  }
  const validation = validateCoreFields(manifest as unknown as Record<string, unknown>, {
    legacy: false
  })
  if (validation.error !== undefined)
    throw new Error(`Flat report manifest is invalid: ${validation.error}.`)
  if (manifest.runId !== runId) {
    throw new Error(
      `Flat report manifest runId "${manifest.runId}" does not match bundle runId "${runId}".`
    )
  }
  if (!(REPORT_STATUSES as readonly string[]).includes(manifest.status)) {
    throw new Error(`Flat report manifest has invalid status "${String(manifest.status)}".`)
  }
  if (!(REPORT_KINDS as readonly string[]).includes(manifest.kind)) {
    throw new Error(`Flat report manifest has invalid kind "${String(manifest.kind)}".`)
  }
}

function validateAssetName(name: string): string {
  if (
    typeof name !== 'string' ||
    !SAFE_ASSET_NAME.test(name) ||
    name === '.' ||
    name === '..' ||
    name.toLowerCase() === '.git' ||
    name.includes('/') ||
    name.includes('\\') ||
    name.includes('\0')
  ) {
    throw new Error(`Report asset name "${String(name)}" is not a safe flat asset file name.`)
  }
  return name
}

/** Write a flat report bundle under `reports/<runId>/` atomically. */
export async function writeFlatReportBundle(
  store: ArtifactStore,
  input: WriteFlatReportBundleInput
): Promise<WriteFlatReportBundleResult> {
  const runId = validateRunId(input.runId)
  validateBundleManifest(input.manifest, runId)
  if (!isRecord(input.payload)) {
    throw new Error('Flat report bundle payload must be an object.')
  }
  for (const key of Object.keys(input.payload)) {
    if (CORE_FIELD_SET.has(key)) {
      throw new Error(
        `Flat report payload must not overwrite core field "${key}"; put kind payload fields in payload.`
      )
    }
  }
  if (input.progress !== undefined) {
    if (!isRecord(input.progress.json)) {
      throw new Error('Flat report progress.json must be an object.')
    }
    if (
      input.progress.jsonl !== undefined &&
      (!Array.isArray(input.progress.jsonl) ||
        !input.progress.jsonl.every((line) => typeof line === 'string'))
    ) {
      throw new Error('Flat report progress.jsonl must be an array of JSON strings.')
    }
  }
  const assetNames = new Set<string>()
  const assets = (input.assets ?? []).map((asset) => {
    const name = validateAssetName(asset.name)
    if (assetNames.has(name)) {
      throw new Error(`Report asset name "${name}" is duplicated.`)
    }
    assetNames.add(name)
    if (!(asset.bytes instanceof Uint8Array)) {
      throw new Error(`Report asset "${name}" bytes must be a Buffer or Uint8Array.`)
    }
    return { name, bytes: asset.bytes }
  })
  const report = { ...input.manifest, ...input.payload }
  const files: Array<{ path: string; bytes: Uint8Array }> = [
    {
      path: 'report.json',
      bytes: Buffer.from(`${JSON.stringify(report, null, 2)}\n`, 'utf8')
    }
  ]
  if (input.progress !== undefined) {
    files.push({
      path: 'progress.json',
      bytes: Buffer.from(`${JSON.stringify(input.progress.json, null, 2)}\n`, 'utf8')
    })
    if (input.progress.jsonl !== undefined) {
      const lines = input.progress.jsonl
        .map((line) => (line.endsWith('\n') ? line : `${line}\n`))
        .join('')
      files.push({ path: 'progress.jsonl', bytes: Buffer.from(lines, 'utf8') })
    }
  }
  for (const asset of assets) {
    files.push({ path: `assets/${asset.name}`, bytes: asset.bytes })
  }
  const totalBytes = files.reduce((sum, file) => sum + file.bytes.byteLength, 0)
  const bundleDir = join(resolve(store.root), 'reports', runId)
  let existingBundle: Stats | null
  try {
    existingBundle = await lstat(bundleDir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    existingBundle = null
  }
  if (existingBundle && input.overwrite !== true) {
    if (existingBundle.isSymbolicLink()) {
      throw new Error(`Report bundle "${runId}" is a symlink, which is not allowed.`)
    }
    throw new Error(
      `Report bundle "${runId}" already exists; choose another runId or set overwrite:true.`
    )
  }
  await assertDiskSpaceForWrite(totalBytes, resolve(store.root))
  const relativePath = `reports/${runId}`
  const written = await writeConfinedDirectoryExport(store.root, relativePath, files, {
    overwrite: input.overwrite === true,
    directories: ['assets'],
    preserveExisting: false
  })
  const byPath = new Map(written.map((entry) => [entry.path, entry]))
  const reportPath = join(resolve(store.root), 'reports', runId, 'report.json')
  const progressPath =
    input.progress !== undefined
      ? join(resolve(store.root), 'reports', runId, 'progress.json')
      : null
  const assetResults = assets.map((asset) => {
    const path = join(resolve(store.root), 'reports', runId, 'assets', asset.name)
    const entry = byPath.get(path)
    if (!entry) throw new Error(`Flat report asset "${asset.name}" was not written.`)
    return { path, bytes: entry.bytes, sha256: entry.sha256 ?? sha256Hex(asset.bytes) }
  })
  return { reportPath, progressPath, assets: assetResults }
}
