// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import type { Stats } from 'node:fs'
import { lstat, readFile, readdir, realpath, rm } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { PNG } from 'pngjs'
import type { ArtifactStore } from './artifacts'
import {
  assertDiskSpaceForWrite,
  preflightProjectPath,
  writeConfinedDirectoryExport
} from './projectExport'
import {
  REPORT_KINDS,
  classifyReportManifest,
  isPrunableReportKind,
  validateRunId
} from './reportManifest'
import type { ReportKind, ReportStatus } from './reportManifest'
import type { BuildIdentity, MachineId } from '../../shared/types'

export const TEST_REPORT_SCHEMA_VERSION = 1

export const DEFAULT_MAX_ARTIFACT_BYTES = 25 * 1024 * 1024
export const MAX_MAX_ARTIFACT_BYTES = 100 * 1024 * 1024
export const MAX_REPORT_RESULTS = 500
export const MAX_REPORT_TITLE_LENGTH = 300
export const MAX_REPORT_TITLE_LENGTH_NEW = 200
export const MAX_REPORT_NAME_LENGTH = 300
export const MAX_REPORT_SUMMARY_LENGTH = 2000
export const MAX_REPORT_DETAILS_BYTES = 64 * 1024
export const MAX_REPORT_WARNINGS = 100
export const MAX_REPORT_EVIDENCE_REFS = 100
export const MAX_EVIDENCE_IMAGE_BYTES = 16 * 1024 * 1024
export const MAX_REPORT_JSON_BYTES = 2 * 1024 * 1024
export const MAX_REPORT_JSON_COMPACT_BYTES = 5 * 1024 * 1024

export const REPORT_HTML_NAME = 'report.html'
export const REPORT_JSON_NAME = 'report.json'
export const REPORT_ASSETS_DIR = 'assets'

export const DEFAULT_REPORT_RETENTION_COUNT = 20
export const DEFAULT_REPORT_RETENTION_DAYS = 30

export const REPORT_EXPORT_PERMISSION_MESSAGE =
  'Test report project export requires the write permission; start the server with --project-write.'

export const COLLECTED_REPORT_TOOLS: ReadonlySet<string> = new Set([
  'assert_memory',
  'pal_ntsc_test',
  'screenshot_sequence',
  'screen_diff',
  'gameplay_test',
  'frame_budget',
  'visual_regression',
  'performance_regression',
  'input_replay',
  'memory_checksum',
  'memory_compare',
  'run_frames',
  'snapshot_fork',
  'sprite_mux_check',
  'sid_compare',
  'batch_execute'
])

export type ReportVideoStandard = 'PAL' | 'NTSC'

export type ReportBuildIdentity = Partial<Omit<BuildIdentity, 'buildId'>> & { buildId: string }

export interface TestReportResultEntry {
  tool: string
  timestamp: string
  build: ReportBuildIdentity | null
  ok: boolean
  summary: string
  warnings: string[]
  evidenceRefs: string[]
  details?: Record<string, unknown>
}

export interface TestReportResultInput {
  tool: string
  timestamp?: string
  build?: ReportBuildIdentity | null
  ok: boolean
  summary?: string
  warnings?: string[]
  evidenceRefs?: string[]
  details?: Record<string, unknown>
}

export interface TestReportSummary {
  total: number
  pass: number
  fail: number
  warn: number
}

export interface ReportImageArtifact {
  index: number
  resultIndex: number
  evidenceIndex: number
  tool: string
  evidenceRef: string
  asset: string
  bytes: number
  sha256: string
  width: number
  height: number
  embedded: boolean
  omitted: boolean
  reason?: string
}

export interface TestReportArtifacts {
  html: string
  json: string
  assetsDir: string
  startedAt: string
  images: ReportImageArtifact[]
  warnings: string[]
}

export interface TestReportManifest {
  schemaVersion: 1
  kind: 'test_report'
  tool: 'test_report'
  runId: string
  title: string
  createdAt: string
  serverVersion: string
  build: ReportBuildIdentity | null
  machine: MachineId
  videoStandard: ReportVideoStandard
  status: ReportStatus
  ok: boolean
  summary: TestReportSummary
  warnings: string[]
  results: TestReportResultEntry[]
  artifacts: TestReportArtifacts
}

export interface PreparedTestReport {
  manifest: TestReportManifest
  html: string
  json: string
  assets: Array<{ name: string; data: Buffer }>
  warnings: string[]
}

export interface PrepareTestReportOptions {
  runId: string
  title: string
  name?: string
  createdAt: string
  startedAt?: string
  serverVersion: string
  build: ReportBuildIdentity | null
  machine: MachineId
  videoStandard: ReportVideoStandard
  results: TestReportResultInput[]
  store: Pick<ArtifactStore, 'root' | 'projectDir' | 'resolveRead'>
  includeImages?: boolean
  maxArtifactBytes?: number
  runWarnings?: string[]
}

export interface StoredTestReportSummary {
  id: string
  kind: ReportKind
  tool: string
  runId: string
  title: string
  status: ReportStatus
  ok: boolean
  createdAt: string
  serverVersion: string
  build: BuildIdentity | null
  machine: string
  videoStandard: string
  summary: Record<string, unknown>
  reportDir: string
  reportHtmlPath: string
  reportJsonPath: string
  assetsDir: string
}

export interface ListTestReportsOptions {
  kind?: ReportKind | readonly ReportKind[]
}

export interface ListTestReportsResult {
  reports: StoredTestReportSummary[]
  warnings: string[]
}

export interface ExportReportBundleOptions {
  runId: string
  exportPath: string
  includeEvidence?: boolean
  overwrite?: boolean
  maxArtifactBytes?: number
}

export interface ExportReportBundleFile {
  path: string
  bytes: number
  sha256: string
}

export interface ExportReportBundleOmitted {
  path: string
  bytes: number
  reason: string
}

export interface ExportReportBundleResult {
  action: 'export'
  ok: true
  runId: string
  kind: ReportKind
  exportPath: string
  files: ExportReportBundleFile[]
  omitted: ExportReportBundleOmitted[]
  warnings: string[]
}

export interface PruneTestReportsOptions {
  maxCount?: number
  maxAgeDays?: number
  now?: () => Date
}

export interface PruneTestReportsResult {
  removed: string[]
  warnings: string[]
}

const SAFE_RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/
const SAFE_ASSET_NAME = /^[A-Za-z0-9._-]{1,120}$/
const DANGEROUS_SCHEME = /^(?:javascript|data|vbscript|file|http|https|ftp|mailto):/i
const BUILD_FIELDS = [
  'schemaVersion',
  'buildId',
  'prgSha256',
  'prgBytes',
  'loadAddress',
  'payloadLength',
  'entryFile',
  'machine',
  'toolchain',
  'toolchainVersion',
  'entryAddress',
  'labelsSha256',
  'createdAt',
  'serverVersion'
] as const
const RESULT_INPUT_KEYS = new Set([
  'tool',
  'timestamp',
  'build',
  'ok',
  'summary',
  'warnings',
  'evidenceRefs',
  'details'
])
const IMAGE_PATH_KEYS = new Set([
  'diffPath',
  'path',
  'pngPath',
  'screenshotPath',
  'reportPath',
  'manifestPath'
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function sentence(message: string): string {
  const trimmed = message.trim()
  if (trimmed === '') return 'The operation failed.'
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`
}

export function validateReportRunId(value: string): string {
  if (typeof value !== 'string' || !SAFE_RUN_ID.test(value)) {
    throw new Error(
      'Test report runId must be a safe flat name of 1-80 characters using letters, digits, dot, underscore or dash.'
    )
  }
  return value
}

export function slugifyReportName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[._-]+|[._-]+$/g, '')
    .replace(/[._-]{2,}/g, '-')
    .slice(0, 40)
  return slug
}

function formatStamp(date: Date): string {
  const pad = (value: number): string => value.toString().padStart(2, '0')
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-` +
    `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`
  )
}

export function generateReportRunId(
  name: string | undefined,
  now: Date,
  newId?: () => string
): string {
  if (newId !== undefined) {
    return validateReportRunId(newId())
  }
  const slug = name === undefined ? '' : slugifyReportName(name)
  const stamp = formatStamp(now)
  const random = randomUUID().replace(/-/g, '').slice(0, 8)
  const prefix = slug.length > 0 ? `${slug}-` : 'report-'
  const id = `${prefix}${stamp}-${random}`
  return validateReportRunId(id.length <= 80 ? id : `${prefix.slice(0, 36)}-${stamp}-${random}`)
}

function copyBuildIdentity(value: unknown): ReportBuildIdentity | null {
  if (!isRecord(value)) return null
  if (typeof value.buildId !== 'string' || value.buildId.length === 0) return null
  const copy: Record<string, unknown> = { schemaVersion: 1 }
  for (const field of BUILD_FIELDS) {
    if (field === 'schemaVersion') {
      if (value.schemaVersion !== undefined && value.schemaVersion !== 1) continue
      continue
    }
    const entry = value[field]
    if (entry === undefined) continue
    if (typeof entry !== 'string' && typeof entry !== 'number') {
      continue
    }
    copy[field] = entry
  }
  copy.buildId = value.buildId
  return copy as unknown as ReportBuildIdentity
}

function cloneBuild(value: unknown): ReportBuildIdentity | null {
  const build = copyBuildIdentity(value)
  if (!build) return null
  return build
}

function dedupeStrings(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const value of values) {
    if (seen.has(value)) continue
    seen.add(value)
    result.push(value)
  }
  return result
}

function extractBuild(value: unknown): ReportBuildIdentity | null {
  if (!isRecord(value)) return null
  const direct = cloneBuild(value.build)
  if (direct) return direct
  if (isRecord(value.candidate)) {
    const candidate = cloneBuild(value.candidate.identity)
    if (candidate) return candidate
  }
  if (isRecord(value.baseline)) {
    const baseline = cloneBuild(value.baseline.identity)
    if (baseline) return baseline
  }
  return null
}

function extractWarnings(value: unknown): string[] {
  if (!isRecord(value) || !Array.isArray(value.warnings)) return []
  const warnings: string[] = []
  for (const warning of value.warnings) {
    if (typeof warning !== 'string') continue
    if (warning.length === 0) continue
    warnings.push(warning.length > 1000 ? `${warning.slice(0, 997)}...` : warning)
    if (warnings.length >= MAX_REPORT_WARNINGS) break
  }
  return warnings
}

function pushRef(refs: string[], value: unknown): void {
  if (typeof value !== 'string') return
  if (value.length === 0 || value.length > 1000) return
  if (/\0/.test(value)) return
  if (!refs.includes(value)) refs.push(value)
}

function actionOf(args: unknown, result: unknown): string | undefined {
  if (isRecord(args) && typeof args.action === 'string') return args.action
  if (isRecord(result) && typeof result.action === 'string') return result.action
  return undefined
}

function isCollectedAction(tool: string, action: string | undefined): boolean {
  if (tool === 'input_replay') return action === 'verify'
  if (tool === 'sid_compare') return action === 'compare' || action === 'save_baseline'
  if (tool === 'visual_regression' || tool === 'performance_regression') {
    return action !== 'list' && action !== 'delete'
  }
  return true
}

function sanitizeValue(value: unknown, depth: number): unknown {
  if (depth > 10) return '[truncated]'
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value
  if (typeof value === 'string') {
    if (value.startsWith('data:image/')) return '[inline image data omitted]'
    return value.length > 4000 ? `${value.slice(0, 3997)}...` : value
  }
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
    return undefined
  }
  if (typeof value === 'bigint') return value.toString()
  if (Buffer.isBuffer(value)) return '[binary data omitted]'
  if (Array.isArray(value)) {
    return value
      .slice(0, 100)
      .map((entry) => sanitizeValue(entry, depth + 1))
      .filter((entry) => entry !== undefined)
  }
  if (!isRecord(value)) return undefined
  if (value.type === 'Buffer' && Array.isArray(value.data)) return '[binary data omitted]'
  const output: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (key === '__mcpImage' || key === '__mcpImages') continue
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue
    const cleaned = sanitizeValue(entry, depth + 1)
    if (cleaned !== undefined) output[key] = cleaned
  }
  return output
}

function fitDetails(value: unknown): Record<string, unknown> | undefined {
  const clean = sanitizeValue(value, 0)
  if (!isRecord(clean)) return undefined
  const text = JSON.stringify(clean)
  if (Buffer.byteLength(text, 'utf8') > MAX_REPORT_DETAILS_BYTES) {
    return {
      truncated: true,
      note: `Details exceeded ${MAX_REPORT_DETAILS_BYTES} bytes and were omitted.`
    }
  }
  return clean
}

function collectEvidenceFromGeneric(value: unknown, refs: string[], depth: number): void {
  if (depth > 6) return
  if (typeof value === 'string') {
    if (!value.startsWith('data:')) pushRef(refs, value)
    return
  }
  if (Array.isArray(value)) {
    for (const entry of value.slice(0, 200)) {
      if (typeof entry === 'string') {
        if (!entry.startsWith('data:')) pushRef(refs, entry)
      } else if (isRecord(entry)) {
        if (typeof entry.path === 'string') pushRef(refs, entry.path)
        else if (typeof entry.id === 'string') pushRef(refs, entry.id)
        collectEvidenceFromGeneric(entry, refs, depth + 1)
      } else {
        collectEvidenceFromGeneric(entry, refs, depth + 1)
      }
    }
    return
  }
  if (!isRecord(value)) return
  for (const [key, entry] of Object.entries(value)) {
    if (key === '__mcpImage' || key === '__mcpImages' || key === 'screenshot') {
      continue
    }
    if (IMAGE_PATH_KEYS.has(key) || key === 'evidenceRefs') {
      if (typeof entry === 'string') {
        pushRef(refs, entry)
        continue
      }
      if (Array.isArray(entry)) {
        for (const item of entry) {
          if (typeof item === 'string') pushRef(refs, item)
          else if (isRecord(item)) pushRef(refs, item.path ?? item.id)
        }
        continue
      }
    }
    if (
      key === 'evidence' ||
      key === 'captures' ||
      key === 'screenshots' ||
      key === 'diffs' ||
      key === 'traces' ||
      key === 'memoryDumps' ||
      key === 'artifacts'
    ) {
      collectEvidenceFromGeneric(entry, refs, depth + 1)
      continue
    }
    if (isRecord(entry)) {
      collectEvidenceFromGeneric(entry, refs, depth + 1)
    }
  }
}

const INPUT_REPLAY_ZERO_WARNING =
  'input_replay verification found no meaningful checkpoints; add memory, screen, or register assertions or pass allowTimelineOnly: true for an explicit timeline-only pass'
const INPUT_REPLAY_TIMELINE_WARNING =
  'input_replay timeline-only verification passed without state assertions (allowTimelineOnly: true)'

function mergeReportWarnings(existing: readonly string[], extra: readonly string[]): string[] {
  const merged: string[] = []
  for (const warning of [...existing, ...extra]) {
    if (warning.length === 0 || merged.includes(warning)) continue
    merged.push(warning.length > 1000 ? `${warning.slice(0, 997)}...` : warning)
    if (merged.length >= MAX_REPORT_WARNINGS) break
  }
  return merged
}

interface InputReplayVerificationView {
  action: string
  hasVerificationFields: boolean
  verificationMode?: 'state' | 'timeline_only'
  stateVerified?: boolean
  checkpointsSkipped?: number
  finalCheckpointChecked?: boolean
  checkpointsChecked: number
  mismatchCount: number
  framesRequested?: number
  warnings: string[]
}

function readInputReplayVerification(
  source: Record<string, unknown>,
  record: Record<string, unknown>,
  ok: boolean
): InputReplayVerificationView {
  const verificationMode =
    source.verificationMode === 'state' || source.verificationMode === 'timeline_only'
      ? source.verificationMode
      : undefined
  const stateVerified =
    typeof source.stateVerified === 'boolean' ? source.stateVerified : undefined
  const checkpointsSkipped =
    typeof source.checkpointsSkipped === 'number' &&
    Number.isInteger(source.checkpointsSkipped) &&
    source.checkpointsSkipped >= 0
      ? source.checkpointsSkipped
      : undefined
  const finalCheckpointChecked =
    typeof source.finalCheckpointChecked === 'boolean'
      ? source.finalCheckpointChecked
      : undefined
  const action =
    typeof source.action === 'string'
      ? source.action
      : typeof record.action === 'string'
        ? record.action
        : 'verify'
  const checkpointsChecked =
    typeof source.checkpointsChecked === 'number' && Number.isInteger(source.checkpointsChecked)
      ? source.checkpointsChecked
      : typeof record.checkpointsChecked === 'number' &&
          Number.isInteger(record.checkpointsChecked)
        ? record.checkpointsChecked
        : 0
  const mismatches = Array.isArray(source.mismatches)
    ? source.mismatches
    : Array.isArray(record.mismatches)
      ? record.mismatches
      : []
  const framesRequested =
    typeof source.framesRequested === 'number'
      ? source.framesRequested
      : typeof record.framesRequested === 'number'
        ? record.framesRequested
        : undefined
  const hasVerificationFields =
    verificationMode !== undefined ||
    stateVerified !== undefined ||
    checkpointsSkipped !== undefined ||
    finalCheckpointChecked !== undefined
  const warnings: string[] = []
  if (action === 'verify' && hasVerificationFields) {
    if (verificationMode === 'timeline_only') {
      if (!ok && checkpointsChecked === 0) warnings.push(INPUT_REPLAY_ZERO_WARNING)
      else if (ok) warnings.push(INPUT_REPLAY_TIMELINE_WARNING)
    }
    if (checkpointsSkipped !== undefined && checkpointsSkipped > 0) {
      warnings.push(`input_replay skipped ${checkpointsSkipped} empty legacy checkpoint(s)`)
    }
    if (finalCheckpointChecked === false && verificationMode !== 'timeline_only') {
      const frame =
        framesRequested !== undefined && Number.isFinite(framesRequested)
          ? framesRequested
          : 0
      warnings.push(
        `input_replay verification checked no meaningful checkpoint at final frame ${frame}`
      )
    }
  }
  return {
    action,
    hasVerificationFields,
    ...(verificationMode !== undefined ? { verificationMode } : {}),
    ...(stateVerified !== undefined ? { stateVerified } : {}),
    ...(checkpointsSkipped !== undefined ? { checkpointsSkipped } : {}),
    ...(finalCheckpointChecked !== undefined ? { finalCheckpointChecked } : {}),
    checkpointsChecked,
    mismatchCount: mismatches.length,
    ...(framesRequested !== undefined ? { framesRequested } : {}),
    warnings
  }
}

function inputReplaySummary(
  view: InputReplayVerificationView,
  ok: boolean,
  legacySummary: string
): string {
  if (view.action !== 'verify') return legacySummary
  const skipped = view.checkpointsSkipped ?? 0
  if (view.verificationMode === 'timeline_only') {
    return ok
      ? `Replay timeline-only pass: 0 state checkpoints checked, skipped ${skipped} empty checkpoint(s).`
      : `Replay verification failed: no meaningful checkpoints (skipped ${skipped} empty checkpoint(s)).`
  }
  if (view.verificationMode === 'state') {
    return `Replay verified ${view.checkpointsChecked} checkpoint(s), ${view.mismatchCount} mismatch(es), skipped ${skipped} empty checkpoint(s).`
  }
  return legacySummary
}

function normalizeProgressResult(
  tool: string,
  value: unknown
): {
  ok: boolean
  summary: string
  evidenceRefs: string[]
  details?: Record<string, unknown>
  warnings?: string[]
} {
  const record = isRecord(value) ? value : {}
  const refs: string[] = []
  let ok: boolean
  let summary: string
  let details: Record<string, unknown> | undefined
  let warnings: string[] | undefined

  switch (tool) {
    case 'assert_memory': {
      const assertions = Array.isArray(record.assertions) ? record.assertions : []
      const failed = assertions.filter((entry) => !isRecord(entry) || entry.pass !== true).length
      ok = typeof record.ok === 'boolean' ? record.ok : assertions.length > 0 && failed === 0
      const total = assertions.length
      summary =
        total === 0
          ? 'No memory assertions were evaluated.'
          : `${total} assertion${total === 1 ? '' : 's'} evaluated, ${failed} failed.`
      details = { assertions: assertions.slice(0, 64) }
      break
    }
    case 'pal_ntsc_test': {
      const pal = isRecord(record.pal) ? record.pal : {}
      const ntsc = isRecord(record.ntsc) ? record.ntsc : {}
      ok = typeof record.ok === 'boolean' ? record.ok : pal.ok === true && ntsc.ok === true
      const mode = typeof record.mode === 'string' ? record.mode : 'comparison'
      summary =
        `PAL/NTSC ${mode}: PAL ${pal.ok === true ? 'ok' : 'failed'}, ` +
        `NTSC ${ntsc.ok === true ? 'ok' : 'failed'}.`
      details = fitDetails({
        mode: record.mode,
        requested: record.requested,
        pal: record.pal,
        ntsc: record.ntsc,
        diff: record.diff,
        timing: record.timing,
        memoryRanges: record.memoryRanges,
        sourceResolved: record.sourceResolved
      })
      break
    }
    case 'screenshot_sequence': {
      const captures = Array.isArray(record.captures) ? record.captures : []
      for (const capture of captures) {
        if (!isRecord(capture)) continue
        if (typeof capture.path === 'string') pushRef(refs, capture.path)
        else pushRef(refs, capture.id)
      }
      pushRef(refs, record.manifestPath)
      ok = typeof record.ok === 'boolean' ? record.ok : true
      summary = `${captures.length} frame${captures.length === 1 ? '' : 's'} captured.`
      details = {
        captures: captures.slice(0, 300).map((capture) =>
          isRecord(capture)
            ? {
                id: capture.id,
                frame: capture.frame,
                path: capture.path,
                cycles: capture.cycles,
                rasterLine: capture.rasterLine
              }
            : capture
        ),
        manifestPath: record.manifestPath
      }
      break
    }
    case 'screen_diff': {
      ok = typeof record.ok === 'boolean' ? record.ok : true
      const changedPixels = typeof record.changedPixels === 'number' ? record.changedPixels : 0
      const percent = typeof record.percent === 'number' ? record.percent : 0
      summary = `${changedPixels} changed pixel${changedPixels === 1 ? '' : 's'} (${percent}%).`
      pushRef(refs, record.diffPath)
      details = {
        changedPixels: record.changedPixels,
        totalPixels: record.totalPixels,
        percent: record.percent,
        boundingBox: record.boundingBox,
        maxChannelDelta: record.maxChannelDelta,
        threshold: record.threshold,
        rowsChanged: Array.isArray(record.rows)
          ? record.rows.filter((count) => typeof count === 'number' && count > 0).length
          : undefined,
        diffPath: record.diffPath
      }
      break
    }
    case 'frame_budget': {
      const overruns = typeof record.overrunFrames === 'number' ? record.overrunFrames : 0
      ok = typeof record.ok === 'boolean' ? record.ok : overruns === 0
      const frames =
        typeof record.framesMeasured === 'number'
          ? record.framesMeasured
          : typeof record.framesRequested === 'number'
            ? record.framesRequested
            : 0
      const work = isRecord(record.workCycles) ? record.workCycles : {}
      const peak =
        typeof work.peakWorkCycles === 'number'
          ? work.peakWorkCycles
          : typeof record.peakOverrunCycles === 'number'
            ? record.peakOverrunCycles
            : 0
      summary = `${frames} frame${frames === 1 ? '' : 's'} measured, peak ${peak} work cycles, ${overruns} overrun${overruns === 1 ? '' : 's'}.`
      pushRef(refs, record.reportPath)
      details = {
        build: record.build,
        target: record.target,
        framesRequested: record.framesRequested,
        framesMeasured: record.framesMeasured,
        warmupFrames: record.warmupFrames,
        markersFound: record.markersFound,
        workCycles: record.workCycles,
        budgetCycles: record.budgetCycles,
        budgetModel: record.budgetModel,
        frameCycles: record.frameCycles,
        reservedCycles: record.reservedCycles,
        overrunFrames: record.overrunFrames,
        overrunPercent: record.overrunPercent,
        overrunCyclePercent: record.overrunCyclePercent,
        peakOverrunCycles: record.peakOverrunCycles,
        markerPolicy: record.markerPolicy,
        markerResolution: record.markerResolution,
        anomalies: record.anomalies,
        excludedFrames: record.excludedFrames,
        position: record.position,
        worstTraceAvailable:
          isRecord(record.worstTrace) && typeof record.worstTrace.available === 'boolean'
            ? record.worstTrace.available
            : undefined,
        reportPath: record.reportPath
      }
      break
    }
    case 'visual_regression': {
      ok =
        typeof record.ok === 'boolean'
          ? record.ok
          : typeof record.pass === 'boolean'
            ? record.pass
            : true
      const name = typeof record.name === 'string' ? record.name : 'baseline'
      const metrics = isRecord(record.metrics) ? record.metrics : {}
      const changed = typeof metrics.changedPixels === 'number' ? metrics.changedPixels : undefined
      summary =
        `Visual regression ${name}: ${ok ? 'passed' : 'failed'}` +
        `${changed === undefined ? '' : ` (${changed} changed pixels)`}.`
      if (isRecord(record.diff)) pushRef(refs, record.diff.path)
      pushRef(refs, record.diffPath)
      pushRef(refs, record.reportPath)
      details = {
        action: record.action,
        name: record.name,
        pass: record.pass,
        tolerance: record.tolerance,
        metrics: record.metrics,
        diff: record.diff,
        baseline: record.baseline,
        createdAt: record.createdAt
      }
      break
    }
    case 'performance_regression': {
      ok = typeof record.ok === 'boolean' ? record.ok : true
      const action = typeof record.action === 'string' ? record.action : 'compare'
      const regressions = Array.isArray(record.regressions) ? record.regressions : []
      summary =
        action === 'save_baseline'
          ? `Saved performance baseline${typeof record.name === 'string' ? ` ${record.name}` : ''}.`
          : `Performance ${action}: ${ok ? 'passed' : 'failed'}, ${regressions.length} regression${regressions.length === 1 ? '' : 's'}.`
      pushRef(refs, record.reportPath)
      details = {
        action: record.action,
        name: record.name,
        baseline: record.baseline,
        candidate: record.candidate,
        thresholds: record.thresholds,
        workload: record.workload,
        metrics: record.metrics,
        regressions: record.regressions,
        reportPath: record.reportPath,
        reportArtifactPath: record.reportArtifactPath
      }
      break
    }
    case 'input_replay': {
      ok =
        typeof record.ok === 'boolean'
          ? record.ok
          : typeof record.passed === 'boolean'
            ? record.passed
            : true
      const action = typeof record.action === 'string' ? record.action : 'verify'
      const checked = typeof record.checkpointsChecked === 'number' ? record.checkpointsChecked : 0
      const mismatches = Array.isArray(record.mismatches) ? record.mismatches.length : 0
      const verification = readInputReplayVerification(record, record, ok)
      const legacySummary =
        action === 'verify'
          ? `Replay verified ${checked} checkpoint${checked === 1 ? '' : 's'}, ${mismatches} mismatch${mismatches === 1 ? '' : 'es'}.`
          : `Replay ${action} ${ok ? 'succeeded' : 'failed'}.`
      summary = inputReplaySummary(verification, ok, legacySummary)
      warnings = verification.warnings
      if (typeof record.replayId === 'string' && SAFE_RUN_ID.test(record.replayId)) {
        pushRef(refs, `replays/${record.replayId}.json`)
      }
      details = {
        action: record.action,
        target: record.target,
        replayId: record.replayId,
        name: record.name,
        buildMismatch: record.buildMismatch,
        framesRequested: record.framesRequested,
        framesAdvanced: record.framesAdvanced,
        eventsApplied: record.eventsApplied,
        checkpointsChecked: record.checkpointsChecked,
        ...(record.verificationMode !== undefined
          ? { verificationMode: record.verificationMode }
          : {}),
        ...(record.stateVerified !== undefined ? { stateVerified: record.stateVerified } : {}),
        ...(record.checkpointsSkipped !== undefined
          ? { checkpointsSkipped: record.checkpointsSkipped }
          : {}),
        ...(record.finalCheckpointChecked !== undefined
          ? { finalCheckpointChecked: record.finalCheckpointChecked }
          : {}),
        mismatches: record.mismatches,
        firstMismatch: record.firstMismatch
      }
      break
    }
    case 'gameplay_test': {
      ok = typeof record.ok === 'boolean' ? record.ok : true
      const scenario = isRecord(record.scenario) ? record.scenario : {}
      const name = typeof scenario.name === 'string' ? scenario.name : 'scenario'
      const passed = typeof scenario.stepsPassed === 'number' ? scenario.stepsPassed : 0
      const total = typeof scenario.stepsTotal === 'number' ? scenario.stepsTotal : 0
      const failure =
        isRecord(record.failure) && typeof record.failure.message === 'string'
          ? record.failure.message
          : undefined
      summary =
        `${name}: ${passed}/${total} step${total === 1 ? '' : 's'} passed` +
        `${failure !== undefined ? `; failure: ${failure}` : ''}.`
      const evidence = isRecord(record.evidence) ? record.evidence : {}
      for (const key of ['screenshots', 'diffs', 'traces', 'memoryDumps']) {
        const list = evidence[key]
        if (!Array.isArray(list)) continue
        for (const entry of list) {
          if (typeof entry === 'string') pushRef(refs, entry)
          else if (isRecord(entry)) pushRef(refs, entry.path)
        }
      }
      if (isRecord(evidence.replay)) pushRef(refs, evidence.replay.path)
      else pushRef(refs, evidence.replay)
      pushRef(refs, record.reportPath)
      pushRef(refs, evidence.reportPath)
      details = {
        target: record.target,
        scenario: record.scenario,
        framesAdvanced: record.framesAdvanced,
        hostDurationMs: record.hostDurationMs,
        evidence: record.evidence,
        metrics: record.metrics,
        failure: record.failure,
        reportPath: record.reportPath
      }
      break
    }
    case 'memory_checksum': {
      const matches = typeof record.matches === 'boolean' ? record.matches : undefined
      ok = matches ?? true
      const algorithm = typeof record.algorithm === 'string' ? record.algorithm : 'checksum'
      const address = typeof record.address === 'number' ? record.address : 0
      const end = typeof record.end === 'number' ? record.end : address
      const digest = typeof record.digest === 'string' ? record.digest : ''
      summary =
        `${algorithm} checksum ${address}-${end}: ${digest}` +
        (matches === undefined
          ? '.'
          : matches
            ? ' matched expected digest.'
            : ' did not match expected digest.')
      details = fitDetails({
        address: record.address,
        end: record.end,
        length: record.length,
        algorithm: record.algorithm,
        digest: record.digest,
        bytesRead: record.bytesRead,
        space: record.space,
        bank: record.bank,
        io: record.io,
        colorRam: record.colorRam,
        normalized: record.normalized,
        expected: record.expected,
        compare: record.compare,
        matches: record.matches
      })
      break
    }
    case 'memory_compare': {
      ok = typeof record.identical === 'boolean' ? record.identical : true
      const mismatches =
        typeof record.mismatchCount === 'number'
          ? record.mismatchCount
          : Array.isArray(record.mismatches)
            ? record.mismatches.length
            : 0
      const compared = typeof record.comparedBytes === 'number' ? record.comparedBytes : 0
      summary = `Memory compare ${ok ? 'identical' : 'differed'}: ${mismatches} mismatch${mismatches === 1 ? '' : 'es'} over ${compared} bytes.`
      details = fitDetails({
        identical: record.identical,
        lengthA: record.lengthA,
        lengthB: record.lengthB,
        comparedBytes: record.comparedBytes,
        lengthEqual: record.lengthEqual,
        lengthMismatch: record.lengthMismatch,
        mismatchCount: record.mismatchCount,
        firstMismatch: record.firstMismatch,
        mismatches: record.mismatches,
        mismatchesTruncated: record.mismatchesTruncated,
        maxMismatches: record.maxMismatches,
        includeValues: record.includeValues,
        a: record.a,
        b: record.b
      })
      break
    }
    case 'run_frames': {
      ok = typeof record.ok === 'boolean' ? record.ok : true
      const requested = typeof record.framesRequested === 'number' ? record.framesRequested : 0
      const advanced = typeof record.framesAdvanced === 'number' ? record.framesAdvanced : 0
      const failures = Array.isArray(record.failures) ? record.failures.length : 0
      summary = `Run frames: ${advanced}/${requested} frames advanced, ${failures} failure${failures === 1 ? '' : 's'}.`
      pushRef(refs, record.reportPath)
      pushRef(refs, record.progressPath)
      const timing = isRecord(record.timing) ? record.timing : {}
      details = fitDetails({
        status: record.status,
        target: record.target,
        framesRequested: record.framesRequested,
        framesAdvanced: record.framesAdvanced,
        aligned: record.aligned,
        cyclesDelta: timing.cyclesDelta,
        cyclesPerFrame: timing.cyclesPerFrame,
        cycleDrift: timing.cycleDrift,
        checksSummary: record.checksSummary,
        invariantsSummary: record.invariantsSummary,
        failures: record.failures,
        warnings: record.warnings,
        reportPath: record.reportPath,
        progressPath: record.progressPath
      })
      break
    }
    case 'snapshot_fork': {
      ok = typeof record.ok === 'boolean' ? record.ok : true
      const forkSummary = isRecord(record.summary) ? record.summary : {}
      const total =
        typeof forkSummary.total === 'number'
          ? forkSummary.total
          : typeof forkSummary.trials === 'number'
            ? forkSummary.trials
            : Array.isArray(record.trials)
              ? record.trials.length
              : 0
      const completed = typeof forkSummary.completed === 'number' ? forkSummary.completed : 0
      const failed = typeof forkSummary.failed === 'number' ? forkSummary.failed : 0
      summary = `Snapshot fork: ${completed}/${total} trial${total === 1 ? '' : 's'} completed, ${failed} failed.`
      pushRef(refs, record.reportPath)
      pushRef(refs, record.progressPath)
      const trials = Array.isArray(record.trials)
        ? record.trials.slice(0, 200).map((trial) =>
            isRecord(trial)
              ? {
                  index: trial.index,
                  id: trial.id,
                  ok: trial.ok,
                  status: trial.status,
                  framesRequested: trial.framesRequested,
                  framesAdvanced: trial.framesAdvanced,
                  error: trial.error
                }
              : trial
          )
        : undefined
      details = fitDetails({
        status: record.status,
        source: record.source,
        summary: record.summary,
        concurrencyRequested: record.concurrencyRequested,
        effectiveConcurrency: record.effectiveConcurrency,
        workerMode: record.workerMode,
        framesSummary: record.framesSummary,
        trials,
        warnings: record.warnings,
        reportPath: record.reportPath,
        progressPath: record.progressPath
      })
      break
    }
    case 'sid_compare': {
      ok =
        typeof record.ok === 'boolean'
          ? record.ok
          : typeof record.pass === 'boolean'
            ? record.pass
            : true
      const action = typeof record.action === 'string' ? record.action : 'compare'
      const decision = typeof record.decision === 'string' ? record.decision : ''
      summary =
        decision.length > 0
          ? `SID compare ${action}: ${decision}.`
          : `SID compare ${action} ${ok ? 'passed' : 'failed'}.`
      pushRef(refs, record.reportPath)
      collectEvidenceFromGeneric(record, refs, 0)
      details = fitDetails({
        action: record.action,
        ok: record.ok,
        decision: record.decision,
        status: record.status,
        partial: record.partial,
        build: record.build,
        serverVersion: record.serverVersion,
        machine: record.machine,
        videoStandard: record.videoStandard,
        frames: record.frames,
        source: record.source,
        totals: record.totals,
        summary: record.summary,
        comparisons: Array.isArray(record.comparisons)
          ? record.comparisons.slice(0, 50)
          : record.comparisons,
        violations: record.violations,
        warnings: record.warnings,
        reportPath: record.reportPath
      })
      break
    }
    case 'sprite_mux_check': {
      ok = typeof record.ok === 'boolean' ? record.ok : true
      const decision = typeof record.decision === 'string' ? record.decision : ''
      const supported = typeof record.supported === 'boolean' ? record.supported : undefined
      summary =
        supported === false
          ? 'Sprite multiplexer check was not supported on this machine.'
          : `Sprite multiplexer check: ${decision.length > 0 ? decision : ok ? 'completed' : 'failed'}.`
      pushRef(refs, record.reportPath)
      collectEvidenceFromGeneric(record, refs, 0)
      details = fitDetails({
        supported: record.supported,
        decision: record.decision,
        policy: record.policy,
        scope: record.scope,
        roleCoverage: record.roleCoverage,
        target: record.target,
        frames: record.frames,
        measurement: record.measurement,
        summary: record.summary,
        limits: record.limits,
        fallback: record.fallback,
        totals: record.totals,
        artifacts: record.artifacts,
        warnings: record.warnings,
        reportPath: record.reportPath
      })
      break
    }
    default: {
      ok =
        typeof record.ok === 'boolean'
          ? record.ok
          : typeof record.pass === 'boolean'
            ? record.pass
            : true
      summary =
        typeof record.summary === 'string' && record.summary.length > 0
          ? record.summary
          : `${tool} completed.`
      collectEvidenceFromGeneric(record, refs, 0)
      details = fitDetails(record)
      break
    }
  }

  return {
    ok,
    summary:
      summary.length > MAX_REPORT_SUMMARY_LENGTH
        ? `${summary.slice(0, MAX_REPORT_SUMMARY_LENGTH - 3)}...`
        : summary,
    evidenceRefs: refs.slice(0, MAX_REPORT_EVIDENCE_REFS),
    ...(details !== undefined ? { details: fitDetails(details) } : {}),
    ...(warnings !== undefined ? { warnings } : {})
  }
}

function makeEntry(
  tool: string,
  timestamp: string,
  build: ReportBuildIdentity | null,
  ok: boolean,
  summary: string,
  warnings: string[] = [],
  evidenceRefs: string[] = [],
  details?: Record<string, unknown>
): TestReportResultEntry {
  return {
    tool,
    timestamp,
    build,
    ok,
    summary,
    warnings: warnings.slice(0, MAX_REPORT_WARNINGS),
    evidenceRefs: dedupeStrings(evidenceRefs).slice(0, MAX_REPORT_EVIDENCE_REFS),
    ...(details !== undefined ? { details } : {})
  }
}

export class TestReportRun {
  readonly runId: string
  readonly startedAt: string
  readonly name?: string
  readonly title: string
  readonly includeImages: boolean
  readonly maxArtifactBytes: number
  readonly results: TestReportResultEntry[] = []
  readonly warnings: string[] = []
  private readonly now: () => Date

  constructor(options: {
    runId: string
    name?: string
    title: string
    includeImages?: boolean
    maxArtifactBytes?: number
    now?: () => Date
  }) {
    this.runId = validateReportRunId(options.runId)
    this.name = options.name
    this.title = options.title.slice(0, MAX_REPORT_TITLE_LENGTH_NEW)
    this.now = options.now ?? (() => new Date())
    this.startedAt = this.now().toISOString()
    this.includeImages = options.includeImages ?? true
    this.maxArtifactBytes = Math.min(
      Math.max(options.maxArtifactBytes ?? DEFAULT_MAX_ARTIFACT_BYTES, 0),
      MAX_MAX_ARTIFACT_BYTES
    )
  }

  private addWarning(warning: string): void {
    if (this.warnings.includes(warning)) return
    if (this.warnings.length >= MAX_REPORT_WARNINGS) return
    this.warnings.push(warning)
  }

  private append(entry: TestReportResultEntry): void {
    if (this.results.length >= MAX_REPORT_RESULTS) {
      this.addWarning(
        `Result limit of ${MAX_REPORT_RESULTS} was reached; further tool results were not recorded.`
      )
      return
    }
    this.results.push(entry)
  }

  recordToolResult(tool: string, args: unknown, value: unknown): void {
    if (!COLLECTED_REPORT_TOOLS.has(tool) || tool === 'test_report') return
    try {
      const action = actionOf(args, value)
      if (!isCollectedAction(tool, action)) return

      if (tool === 'batch_execute') {
        if (!isRecord(value) || !Array.isArray(value.steps)) {
          this.addWarning(
            'Batch execution result had no steps array; no child results were collected.'
          )
          return
        }
        const skippedTools = new Set<string>()
        const missingTools: string[] = []
        let malformedSteps = 0
        for (const step of value.steps) {
          if (!isRecord(step) || typeof step.tool !== 'string') {
            malformedSteps += 1
            continue
          }
          const childTool = step.tool
          if (
            childTool === 'batch_execute' ||
            childTool === 'test_report' ||
            childTool === 'gameplay_test'
          ) {
            skippedTools.add(childTool)
            continue
          }
          if (!COLLECTED_REPORT_TOOLS.has(childTool)) {
            skippedTools.add(childTool)
            continue
          }
          const childResult = step.result
          const childAction = actionOf(undefined, childResult)
          if (!isCollectedAction(childTool, childAction)) {
            skippedTools.add(childTool)
            continue
          }
          if (step.ok === false) {
            const message =
              typeof step.error === 'string' && step.error.length > 0
                ? step.error
                : `Batch step ${childTool} failed.`
            this.append(
              makeEntry(childTool, this.now().toISOString(), null, false, sentence(message))
            )
            continue
          }
          if (childResult === undefined) {
            missingTools.push(childTool)
            continue
          }
          try {
            const normalized = normalizeProgressResult(childTool, childResult)
            this.append(
              makeEntry(
                childTool,
                this.now().toISOString(),
                extractBuild(childResult),
                normalized.ok,
                normalized.summary,
                mergeReportWarnings(extractWarnings(childResult), normalized.warnings ?? []),
                normalized.evidenceRefs,
                normalized.details
              )
            )
          } catch (error) {
            this.append(
              makeEntry(
                childTool,
                this.now().toISOString(),
                null,
                false,
                sentence(`Could not collect ${childTool} result: ${errorMessage(error)}`)
              )
            )
          }
        }
        if (skippedTools.size > 0) {
          this.addWarning(
            `Batch execution skipped ${skippedTools.size} non-collected child tool result${skippedTools.size === 1 ? '' : 's'}: ${[...skippedTools].sort().join(', ')}.`
          )
        }
        if (missingTools.length > 0) {
          this.addWarning(
            `Batch execution was missing child result${missingTools.length === 1 ? '' : 's'} for ${missingTools.length} collected step${missingTools.length === 1 ? '' : 's'}: ${missingTools.sort().join(', ')}.`
          )
        }
        if (malformedSteps > 0) {
          this.addWarning(
            `Batch execution skipped ${malformedSteps} malformed child step${malformedSteps === 1 ? '' : 's'}.`
          )
        }
        return
      }

      const normalized = normalizeProgressResult(tool, value)
      this.append(
        makeEntry(
          tool,
          this.now().toISOString(),
          extractBuild(value),
          normalized.ok,
          normalized.summary,
          mergeReportWarnings(extractWarnings(value), normalized.warnings ?? []),
          normalized.evidenceRefs,
          normalized.details
        )
      )
    } catch (error) {
      this.recordToolError(tool, args, `Could not collect ${tool} result: ${errorMessage(error)}`)
    }
  }

  recordToolError(tool: string, args: unknown, message: string): void {
    if (!COLLECTED_REPORT_TOOLS.has(tool) || tool === 'test_report') return
    const action = actionOf(args, undefined)
    if (tool === 'batch_execute') {
      this.append(makeEntry(tool, this.now().toISOString(), null, false, sentence(message)))
      return
    }
    if (!isCollectedAction(tool, action)) return
    this.append(makeEntry(tool, this.now().toISOString(), null, false, sentence(message)))
  }
}

export function createTestReportRun(options: {
  name?: string
  title?: string
  includeImages?: boolean
  maxArtifactBytes?: number
  now?: () => Date
  newId?: () => string
}): TestReportRun {
  const now = options.now ?? (() => new Date())
  const runId = generateReportRunId(options.name, now(), options.newId)
  const title = options.title ?? options.name ?? 'Commodore test report'
  return new TestReportRun({
    runId,
    ...(options.name !== undefined ? { name: options.name } : {}),
    title: title.slice(0, MAX_REPORT_TITLE_LENGTH_NEW),
    ...(options.includeImages !== undefined ? { includeImages: options.includeImages } : {}),
    ...(options.maxArtifactBytes !== undefined
      ? { maxArtifactBytes: options.maxArtifactBytes }
      : {}),
    now
  })
}

function validateBuildInput(value: unknown, label: string): ReportBuildIdentity | null {
  if (value === undefined || value === null) return null
  if (!isRecord(value)) throw new Error(`${label} must be an object with buildId or null.`)
  for (const key of Object.keys(value)) {
    if (!(BUILD_FIELDS as readonly string[]).includes(key)) {
      throw new Error(`${label} has unsupported field "${key}".`)
    }
  }
  if (
    typeof value.buildId !== 'string' ||
    value.buildId.length === 0 ||
    value.buildId.length > 200
  ) {
    throw new Error(`${label}.buildId must be a non-empty string of at most 200 characters.`)
  }
  const copy = copyBuildIdentity(value)
  if (!copy) throw new Error(`${label} is not a valid build identity.`)
  return copy
}

function validateDetailsInput(value: unknown, label: string): Record<string, unknown> | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) throw new Error(`${label} must be a JSON object.`)
  const seen = new Set<unknown>()
  const walk = (entry: unknown, depth: number): unknown => {
    if (depth > 12) throw new Error(`${label} exceeds the maximum nesting depth of 12.`)
    if (entry === null || typeof entry === 'string' || typeof entry === 'boolean') return entry
    if (typeof entry === 'number') {
      if (!Number.isFinite(entry)) throw new Error(`${label} numbers must be finite.`)
      return entry
    }
    if (Array.isArray(entry)) {
      if (seen.has(entry)) throw new Error(`${label} must not contain circular references.`)
      seen.add(entry)
      if (entry.length > 1000) throw new Error(`${label} arrays may contain at most 1000 entries.`)
      const mapped = entry.map((item) => walk(item, depth + 1))
      seen.delete(entry)
      return mapped
    }
    if (!isRecord(entry)) throw new Error(`${label} must contain only JSON values.`)
    if (seen.has(entry)) throw new Error(`${label} must not contain circular references.`)
    seen.add(entry)
    const output: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(entry)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        throw new Error(`${label} contains an unsupported object key.`)
      }
      output[key] = walk(item, depth + 1)
    }
    seen.delete(entry)
    return output
  }
  const cloned = walk(value, 0) as Record<string, unknown>
  const bytes = Buffer.byteLength(JSON.stringify(cloned), 'utf8')
  if (bytes > MAX_REPORT_DETAILS_BYTES) {
    throw new Error(`${label} must be at most ${MAX_REPORT_DETAILS_BYTES} bytes of JSON.`)
  }
  return cloned
}

function normalizeResultInput(
  raw: unknown,
  index: number,
  defaultTimestamp: string
): TestReportResultEntry {
  const label = `Test report result ${index + 1}`
  if (!isRecord(raw)) throw new Error(`${label} must be an object.`)
  for (const key of Object.keys(raw)) {
    if (!RESULT_INPUT_KEYS.has(key)) {
      throw new Error(`${label} has unsupported field "${key}".`)
    }
  }
  if (typeof raw.tool !== 'string' || raw.tool.length < 1 || raw.tool.length > 120) {
    throw new Error(`${label}.tool must be a non-empty string of at most 120 characters.`)
  }
  if (/\0/.test(raw.tool)) throw new Error(`${label}.tool must not contain NUL bytes.`)
  if (typeof raw.ok !== 'boolean') {
    throw new Error(`${label}.ok must be a boolean.`)
  }
  const tool = raw.tool
  let timestamp = defaultTimestamp
  if (raw.timestamp !== undefined) {
    if (
      typeof raw.timestamp !== 'string' ||
      raw.timestamp.length === 0 ||
      raw.timestamp.length > 64
    ) {
      throw new Error(`${label}.timestamp must be an ISO date string of at most 64 characters.`)
    }
    if (Number.isNaN(Date.parse(raw.timestamp))) {
      throw new Error(`${label}.timestamp must be a valid ISO date string.`)
    }
    timestamp = raw.timestamp
  }
  const build = validateBuildInput(raw.build, `${label}.build`)
  const rawSummary =
    raw.summary === undefined ? (raw.ok ? `${tool} passed.` : `${tool} failed.`) : raw.summary
  if (typeof rawSummary !== 'string' || rawSummary.length > MAX_REPORT_SUMMARY_LENGTH) {
    throw new Error(
      `${label}.summary must be a string of at most ${MAX_REPORT_SUMMARY_LENGTH} characters.`
    )
  }
  let summary: string = rawSummary
  let warnings: string[] = []
  if (raw.warnings !== undefined) {
    if (!Array.isArray(raw.warnings) || raw.warnings.length > MAX_REPORT_WARNINGS) {
      throw new Error(
        `${label}.warnings must be an array of at most ${MAX_REPORT_WARNINGS} strings.`
      )
    }
    warnings = raw.warnings.map((entry, warningIndex) => {
      if (typeof entry !== 'string' || entry.length > 1000) {
        throw new Error(
          `${label}.warnings[${warningIndex}] must be a string of at most 1000 characters.`
        )
      }
      return entry
    })
  }
  let evidenceRefs: string[] = []
  if (raw.evidenceRefs !== undefined) {
    if (!Array.isArray(raw.evidenceRefs) || raw.evidenceRefs.length > MAX_REPORT_EVIDENCE_REFS) {
      throw new Error(
        `${label}.evidenceRefs must be an array of at most ${MAX_REPORT_EVIDENCE_REFS} strings.`
      )
    }
    evidenceRefs = raw.evidenceRefs.map((entry, refIndex) => {
      if (typeof entry !== 'string' || entry.length === 0 || entry.length > 1000) {
        throw new Error(
          `${label}.evidenceRefs[${refIndex}] must be a non-empty string of at most 1000 characters.`
        )
      }
      return entry
    })
  }
  const details = validateDetailsInput(raw.details, `${label}.details`)
  let finalWarnings = warnings
  if (tool === 'input_replay') {
    const detailsRecord = isRecord(details) ? details : {}
    const verification = readInputReplayVerification(detailsRecord, detailsRecord, raw.ok)
    if (verification.hasVerificationFields) {
      summary = inputReplaySummary(verification, raw.ok, summary)
      finalWarnings = mergeReportWarnings(warnings, verification.warnings)
    }
  }
  return makeEntry(tool, timestamp, build, raw.ok, summary, finalWarnings, evidenceRefs, details)
}

function relativeIfInside(base: string, candidate: string): string | null {
  const rel = relative(resolve(base), resolve(candidate))
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return rel === '' ? '' : null
  }
  return rel.split(sep).join('/')
}

function normalizeEvidenceRef(
  ref: string,
  store: Pick<ArtifactStore, 'root' | 'projectDir'>
): string {
  if (!isAbsolute(ref)) return ref
  const inRoot = relativeIfInside(store.root, ref)
  if (inRoot !== null && inRoot !== '') return inRoot
  const inProject = relativeIfInside(store.projectDir, ref)
  if (inProject !== null && inProject !== '') return inProject
  return ref
}

function summarizeCounts(results: readonly TestReportResultEntry[]): TestReportSummary {
  let pass = 0
  let fail = 0
  let warn = 0
  for (const result of results) {
    if (!result.ok) fail += 1
    else if (result.warnings.length > 0) warn += 1
    else pass += 1
  }
  return { total: results.length, pass, fail, warn }
}

export async function prepareTestReport(
  options: PrepareTestReportOptions
): Promise<PreparedTestReport> {
  const runId = validateReportRunId(options.runId)
  if (options.results.length > MAX_REPORT_RESULTS) {
    throw new Error(`Test report accepts at most ${MAX_REPORT_RESULTS} results.`)
  }
  const includeImages = options.includeImages ?? true
  const maxArtifactBytes = Math.min(
    Math.max(options.maxArtifactBytes ?? DEFAULT_MAX_ARTIFACT_BYTES, 0),
    MAX_MAX_ARTIFACT_BYTES
  )
  const results: TestReportResultEntry[] = options.results.map((raw, index) => {
    const normalized = normalizeResultInput(raw, index, options.createdAt)
    return {
      ...normalized,
      warnings: [...normalized.warnings],
      evidenceRefs: [...normalized.evidenceRefs]
    }
  })

  const primary = validateBuildInput(options.build, 'Test report build')

  const images: ReportImageArtifact[] = []
  const assets: Array<{ name: string; data: Buffer }> = []
  const embeddedData = new Map<string, string>()
  const warnings: string[] = [...(options.runWarnings ?? [])]
  let embeddedBytes = 0
  let imageIndex = 0

  for (const [resultIndex, result] of results.entries()) {
    const safeRefs: string[] = []
    for (const rawRef of result.evidenceRefs) {
      if (DANGEROUS_SCHEME.test(rawRef) || rawRef.includes('\0')) {
        result.warnings.push(
          `Evidence reference "${rawRef}" uses an unsupported URI scheme and was skipped.`
        )
        continue
      }
      const ref = normalizeEvidenceRef(rawRef, options.store)
      const isImage = /\.png$/i.test(ref)

      let resolvedPath: string
      try {
        resolvedPath = options.store.resolveRead(ref)
      } catch (error) {
        result.warnings.push(
          `Evidence reference "${ref}" could not be resolved: ${sentence(errorMessage(error))}`
        )
        continue
      }
      const safeRef = normalizeEvidenceRef(resolvedPath, options.store)
      safeRefs.push(safeRef)
      const evidenceIndex = safeRefs.length - 1

      let info: Stats
      try {
        info = await lstat(resolvedPath)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          result.warnings.push(`Evidence reference "${safeRef}" is missing and was omitted.`)
        } else {
          result.warnings.push(
            `Evidence reference "${safeRef}" could not be inspected: ${sentence(errorMessage(error))}`
          )
        }
        continue
      }
      if (info.isSymbolicLink()) {
        result.warnings.push(`Evidence reference "${safeRef}" is a symlink and was skipped.`)
        continue
      }
      if (!info.isFile()) {
        result.warnings.push(
          `Evidence reference "${safeRef}" is not a regular file and was skipped.`
        )
        continue
      }
      if (!isImage) continue
      if (info.size > MAX_EVIDENCE_IMAGE_BYTES) {
        result.warnings.push(
          `Evidence image "${safeRef}" exceeds the ${MAX_EVIDENCE_IMAGE_BYTES} byte evidence limit and was omitted.`
        )
        continue
      }

      let data: Buffer
      try {
        data = await readFile(resolvedPath)
      } catch (error) {
        result.warnings.push(
          `Evidence image "${safeRef}" could not be read: ${sentence(errorMessage(error))}`
        )
        continue
      }
      let png: PNG
      try {
        png = PNG.sync.read(data)
      } catch {
        result.warnings.push(`Evidence image "${safeRef}" could not be decoded and was omitted.`)
        continue
      }
      if (png.width < 1 || png.height < 1) {
        result.warnings.push(`Evidence image "${safeRef}" has invalid dimensions and was omitted.`)
        continue
      }

      imageIndex += 1
      const name = `image-${imageIndex}.png`
      const sha256 = createHash('sha256').update(data).digest('hex')
      let embedded = false
      let reason: string | undefined
      if (!includeImages) {
        reason = 'includeImages is false'
        result.warnings.push(
          `Evidence image "${safeRef}" was not embedded because includeImages is false; see artifact path.`
        )
      } else if (embeddedBytes + data.length > maxArtifactBytes) {
        reason = `maxArtifactBytes budget of ${maxArtifactBytes} bytes reached`
        result.warnings.push(
          `Evidence image "${safeRef}" (${data.length} bytes) was omitted from inline embedding because the report size budget (${maxArtifactBytes} bytes) was reached; see artifact path.`
        )
      } else {
        embedded = true
        embeddedBytes += data.length
        embeddedData.set(
          `${resultIndex}:${evidenceIndex}`,
          `data:image/png;base64,${data.toString('base64')}`
        )
      }
      assets.push({ name, data })
      images.push({
        index: imageIndex,
        resultIndex,
        evidenceIndex,
        tool: result.tool,
        evidenceRef: safeRef,
        asset: `${REPORT_ASSETS_DIR}/${name}`,
        bytes: data.length,
        sha256,
        width: png.width,
        height: png.height,
        embedded,
        omitted: !embedded,
        ...(reason !== undefined ? { reason } : {})
      })
    }
    result.evidenceRefs = safeRefs
  }

  const startedAt = options.startedAt ?? options.createdAt
  const summary = summarizeCounts(results)
  const manifest: TestReportManifest = {
    schemaVersion: TEST_REPORT_SCHEMA_VERSION,
    kind: 'test_report',
    tool: 'test_report',
    runId,
    title: options.title.slice(0, MAX_REPORT_TITLE_LENGTH_NEW),
    createdAt: options.createdAt,
    serverVersion: options.serverVersion,
    build: primary,
    machine: options.machine,
    videoStandard: options.videoStandard,
    status: 'completed',
    ok: summary.fail === 0,
    summary,
    warnings: [...warnings],
    results,
    artifacts: {
      html: `reports/${runId}/${REPORT_HTML_NAME}`,
      json: `reports/${runId}/${REPORT_JSON_NAME}`,
      assetsDir: `reports/${runId}/${REPORT_ASSETS_DIR}`,
      startedAt,
      images,
      warnings
    }
  }

  const json = `${JSON.stringify(manifest, null, 2)}\n`
  if (Buffer.byteLength(json, 'utf8') > MAX_REPORT_JSON_COMPACT_BYTES) {
    throw new Error(
      `Test report report.json exceeds the ${MAX_REPORT_JSON_COMPACT_BYTES}-byte compact manifest cap.`
    )
  }
  const html = renderTestReportHtml(manifest, embeddedData)
  return { manifest, html, json, assets, warnings: [...warnings] }
}

function escapeHtmlText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .split('\u0000')
    .join('\ufffd')
}

export function escapeHtml(value: string): string {
  return escapeHtmlText(String(value))
}

function statusOf(entry: TestReportResultEntry): 'pass' | 'fail' | 'warn' {
  if (!entry.ok) return 'fail'
  if (entry.warnings.length > 0) return 'warn'
  return 'pass'
}

function renderDetailsValue(value: unknown, depth: number): string {
  if (value === null || value === undefined) return '<span class="muted">null</span>'
  if (typeof value === 'string') return escapeHtml(value)
  if (typeof value === 'number' || typeof value === 'boolean') return escapeHtml(String(value))
  if (depth >= 6) {
    return `<pre>${escapeHtml(JSON.stringify(value))}</pre>`
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return '<span class="muted">[]</span>'
    if (value.every((entry) => typeof entry !== 'object' || entry === null)) {
      return `<ul>${value.map((entry) => `<li>${escapeHtml(String(entry))}</li>`).join('')}</ul>`
    }
    return (
      `<table class="nested"><thead><tr><th>#</th><th>Value</th></tr></thead><tbody>` +
      value
        .map(
          (entry, index) =>
            `<tr><td>${index + 1}</td><td>${renderDetailsValue(entry, depth + 1)}</td></tr>`
        )
        .join('') +
      '</tbody></table>'
    )
  }
  if (isRecord(value)) {
    const entries = Object.entries(value)
    if (entries.length === 0) return '<span class="muted">{}</span>'
    return (
      `<table class="nested"><thead><tr><th>Field</th><th>Value</th></tr></thead><tbody>` +
      entries
        .map(
          ([key, entry]) =>
            `<tr><td>${escapeHtml(key)}</td><td>${renderDetailsValue(entry, depth + 1)}</td></tr>`
        )
        .join('') +
      '</tbody></table>'
    )
  }
  return escapeHtml(String(value))
}

const REPORT_CSS = `
:root { color-scheme: light dark; }
* { box-sizing: border-box; }
body { margin: 0; padding: 1.5rem; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; line-height: 1.45; background: #f7f7f5; color: #1c1c1c; }
main { max-width: 1100px; margin: 0 auto; }
h1, h2, h3, h4 { line-height: 1.2; }
h1 { margin: 0 0 0.5rem; font-size: 1.8rem; }
h2 { margin: 2rem 0 0.75rem; border-bottom: 2px solid #444; padding-bottom: 0.25rem; }
h3 { margin: 0 0 0.5rem; font-size: 1.1rem; }
code, pre { font-family: inherit; }
pre { overflow-x: auto; padding: 0.75rem; background: #ecece8; border-radius: 6px; }
table { border-collapse: collapse; width: 100%; margin: 0.5rem 0 1rem; }
th, td { text-align: left; vertical-align: top; border: 1px solid #c9c9c2; padding: 0.35rem 0.5rem; word-break: break-word; }
th { background: #e6e6e0; }
.meta { margin: 0.25rem 0; color: #444; }
.counts { display: flex; flex-wrap: wrap; gap: 0.75rem; margin: 0.75rem 0; }
.count { border: 1px solid #999; border-radius: 6px; padding: 0.5rem 0.9rem; min-width: 110px; background: #fff; }
.count span { display: block; font-size: 0.75rem; letter-spacing: 0.08em; color: #555; }
.count strong { font-size: 1.5rem; }
.result { border: 1px solid #aaa; border-left-width: 6px; border-radius: 6px; padding: 1rem; margin: 1rem 0; background: #fff; }
.result.status-pass { border-left-color: #1c7c32; }
.result.status-fail { border-left-color: #b42318; }
.result.status-warn { border-left-color: #a15c00; }
.badge { display: inline-block; font-size: 0.75rem; padding: 0.1rem 0.45rem; border-radius: 999px; border: 1px solid currentColor; vertical-align: middle; }
.status-pass .badge, .count.status-pass { color: #1c7c32; }
.status-fail .badge, .count.status-fail { color: #b42318; }
.status-warn .badge, .count.status-warn { color: #a15c00; }
.warnings { color: #7a3800; }
.omitted { color: #7a3800; font-weight: bold; }
.muted { color: #777; }
figure { margin: 0.75rem 0; }
figure img { max-width: 100%; height: auto; image-rendering: pixelated; border: 1px solid #999; background: #000; }
figcaption { font-size: 0.85rem; color: #444; margin-top: 0.25rem; word-break: break-word; }
ul { margin: 0.25rem 0 0.75rem; padding-left: 1.25rem; }
@media (prefers-color-scheme: dark) {
  body { background: #181818; color: #e8e8e4; }
  .result, .count { background: #232323; }
  th { background: #2c2c2c; }
  pre { background: #202020; }
  .meta, figcaption, .muted { color: #b9b9b0; }
  th, td, .result, .count { border-color: #555; }
}
`

function renderBuildTable(builds: readonly ReportBuildIdentity[]): string {
  if (builds.length === 0) return '<p class="muted">No verified build identity was recorded.</p>'
  return (
    '<table><thead><tr><th>buildId</th><th>prgSha256</th><th>machine</th><th>entryFile</th><th>serverVersion</th></tr></thead><tbody>' +
    builds
      .map(
        (build) =>
          `<tr><td><code>${escapeHtml(build.buildId)}</code></td>` +
          `<td><code>${escapeHtml(build.prgSha256 ?? '')}</code></td>` +
          `<td>${escapeHtml(build.machine ?? '')}</td>` +
          `<td>${escapeHtml(build.entryFile ?? '')}</td>` +
          `<td>${escapeHtml(build.serverVersion ?? '')}</td></tr>`
      )
      .join('') +
    '</tbody></table>'
  )
}

function aggregateActivity(manifest: TestReportManifest): { frames: number; cycles: number } {
  let frames = 0
  let cycles = 0
  let hasFrames = false
  let hasCycles = false
  const addFrames = (value: number): void => {
    if (!Number.isFinite(value) || value <= 0) return
    hasFrames = true
    frames += value
  }
  const addCycles = (value: number): void => {
    if (!Number.isFinite(value) || value <= 0) return
    hasCycles = true
    cycles += value
  }
  const maxFrames = (value: number): void => {
    if (!Number.isFinite(value) || value <= 0) return
    hasFrames = true
    frames = Math.max(frames, value)
  }
  const maxCycles = (value: number): void => {
    if (!Number.isFinite(value) || value <= 0) return
    hasCycles = true
    cycles = Math.max(cycles, value)
  }
  for (const result of manifest.results) {
    const details = result.details
    if (!isRecord(details)) continue
    if (typeof details.framesMeasured === 'number') addFrames(details.framesMeasured)
    if (typeof details.framesAdvanced === 'number') addFrames(details.framesAdvanced)
    if (typeof details.totalCycles === 'number') addCycles(details.totalCycles)
    if (isRecord(details.position)) {
      if (typeof details.position.frame === 'number') maxFrames(details.position.frame)
      if (typeof details.position.cycles === 'number') maxCycles(details.position.cycles)
    }
    for (const key of ['pal', 'ntsc']) {
      const run = details[key]
      if (!isRecord(run)) continue
      if (typeof run.frames === 'number') addFrames(run.frames)
      if (typeof run.cycles === 'number') addCycles(run.cycles)
    }
    if (Array.isArray(details.captures)) {
      for (const capture of details.captures) {
        if (!isRecord(capture)) continue
        if (typeof capture.frame === 'number') maxFrames(capture.frame + 1)
        if (typeof capture.cycles === 'number') maxCycles(capture.cycles)
      }
    }
  }
  return { frames: hasFrames ? frames : 0, cycles: hasCycles ? cycles : 0 }
}

function collectManifestBuilds(manifest: TestReportManifest): ReportBuildIdentity[] {
  const builds: ReportBuildIdentity[] = []
  const seen = new Set<string>()
  const add = (build: ReportBuildIdentity | null): void => {
    if (!build) return
    const key = `${build.buildId}|${typeof build.prgSha256 === 'string' ? build.prgSha256 : ''}`
    if (seen.has(key)) return
    seen.add(key)
    builds.push(build)
  }
  add(manifest.build)
  for (const result of manifest.results) add(result.build)
  return builds
}

export function renderTestReportHtml(
  manifest: TestReportManifest,
  embeddedImages?: ReadonlyMap<string, string>
): string {
  const e = escapeHtml
  const activity = aggregateActivity(manifest)
  const counts: Array<[string, number, string]> = [
    ['PASS', manifest.summary.pass, 'pass'],
    ['FAIL', manifest.summary.fail, 'fail'],
    ['WARN', manifest.summary.warn, 'warn']
  ]
  const imageBySlot = new Map<string, ReportImageArtifact>()
  for (const image of manifest.artifacts.images) {
    imageBySlot.set(`${image.resultIndex}:${image.evidenceIndex}`, image)
  }

  const parts: string[] = []
  parts.push('<!DOCTYPE html>')
  parts.push(`<html lang="en" data-kind="${e(manifest.kind)}">`)
  parts.push('<head>')
  parts.push('<meta charset="utf-8">')
  parts.push(
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">`
  )
  parts.push('<meta name="viewport" content="width=device-width, initial-scale=1">')
  parts.push(`<title>${e(manifest.title)} - ${e(manifest.runId)}</title>`)
  parts.push(`<style>${REPORT_CSS}</style>`)
  parts.push('</head>')
  parts.push('<body>')
  parts.push('<main>')
  parts.push(`<h1>${e(manifest.title)}</h1>`)
  parts.push(
    `<p class="meta">Kind <code>${e(manifest.kind)}</code> | Tool <code>${e(manifest.tool)}</code> | Status <code>${e(manifest.status)}</code> | OK <code>${e(String(manifest.ok))}</code></p>`
  )
  parts.push(
    `<p class="meta">Run <code>${e(manifest.runId)}</code> | Server <code>${e(manifest.serverVersion)}</code> | Machine <code>${e(manifest.machine)}</code> | Video <code>${e(manifest.videoStandard)}</code></p>`
  )
  parts.push(
    `<p class="meta">Started <code>${e(manifest.artifacts.startedAt ?? manifest.createdAt)}</code> | Finished <code>${e(manifest.createdAt)}</code></p>`
  )
  parts.push(
    `<p class="meta">Frames <code>${e(String(activity.frames))}</code> | Cycles <code>${e(String(activity.cycles))}</code></p>`
  )

  parts.push('<section id="summary">')
  parts.push('<h2>Summary</h2>')
  parts.push('<div class="counts">')
  for (const [label, value, status] of counts) {
    parts.push(
      `<div class="count status-${status}"><span>${label}</span><strong>${e(String(value))}</strong></div>`
    )
  }
  parts.push(
    `<div class="count"><span>TOTAL</span><strong>${e(String(manifest.summary.total))}</strong></div>`
  )
  parts.push('</div>')
  parts.push(
    `<p class="meta">PASS ${e(String(manifest.summary.pass))} | FAIL ${e(String(manifest.summary.fail))} | WARN ${e(String(manifest.summary.warn))} | TOTAL ${e(String(manifest.summary.total))}</p>`
  )
  parts.push('<h3>Builds</h3>')
  parts.push(
    `<p class="meta">Primary build: <code>${e(manifest.build?.buildId ?? 'none')}</code> | PRG SHA-256: <code>${e(manifest.build?.prgSha256 ?? 'none')}</code></p>`
  )
  const builds = collectManifestBuilds(manifest)
  parts.push(renderBuildTable(builds))
  const reportWarnings =
    manifest.warnings.length > 0
      ? manifest.warnings
      : manifest.artifacts.warnings.length > 0
        ? manifest.artifacts.warnings
        : []
  if (reportWarnings.length > 0) {
    parts.push('<h3>Report warnings</h3><ul class="warnings">')
    for (const warning of reportWarnings) {
      parts.push(`<li>${e(warning)}</li>`)
    }
    parts.push('</ul>')
  }
  parts.push('</section>')

  parts.push('<section id="results">')
  parts.push('<h2>Results</h2>')
  if (manifest.results.length === 0) {
    parts.push('<p class="muted">No test results were recorded.</p>')
  }
  for (const [resultIndex, result] of manifest.results.entries()) {
    const status = statusOf(result)
    parts.push(`<section class="result status-${status}" id="result-${resultIndex + 1}">`)
    parts.push(
      `<h3>${resultIndex + 1}. ${e(result.tool)} <span class="badge">${status.toUpperCase()}</span></h3>`
    )
    parts.push(`<p>${e(result.summary)}</p>`)
    parts.push('<table class="meta-table"><tbody>')
    parts.push(`<tr><th>Tool</th><td>${e(result.tool)}</td></tr>`)
    parts.push(`<tr><th>Timestamp</th><td><code>${e(result.timestamp)}</code></td></tr>`)
    parts.push(
      `<tr><th>Build</th><td><code>${e(result.build?.buildId ?? 'unknown')}</code></td></tr>`
    )
    parts.push('<tr><th>Status</th><td>' + e(status.toUpperCase()) + '</td></tr>')
    parts.push('</tbody></table>')

    if (result.warnings.length > 0) {
      parts.push('<h4>Warnings</h4><ul class="warnings">')
      for (const warning of result.warnings) {
        parts.push(`<li>${e(warning)}</li>`)
      }
      parts.push('</ul>')
    }

    if (result.evidenceRefs.length > 0) {
      parts.push('<h4>Evidence</h4><ul class="evidence">')
      for (const [evidenceIndex, ref] of result.evidenceRefs.entries()) {
        const image = imageBySlot.get(`${resultIndex}:${evidenceIndex}`)
        if (image !== undefined) {
          const dataUri = image.embedded
            ? embeddedImages?.get(`${resultIndex}:${evidenceIndex}`)
            : undefined
          if (dataUri !== undefined) {
            parts.push(
              `<li><figure><img src="${e(dataUri)}" alt="${e(`Evidence image ${ref}`)}">` +
                `<figcaption><code>${e(ref)}</code> (${e(String(image.width))}x${e(String(image.height))}, ${e(String(image.bytes))} bytes, sha256 ${e(image.sha256)})</figcaption></figure></li>`
            )
          } else if (image.omitted) {
            parts.push(
              `<li><div class="omitted">Image omitted: ${e(image.reason ?? 'not embedded')}</div><code>${e(ref)}</code></li>`
            )
          } else {
            parts.push(
              `<li><code>${e(ref)}</code> (${e(String(image.width))}x${e(String(image.height))}, ${e(String(image.bytes))} bytes)</li>`
            )
          }
        } else {
          parts.push(`<li><code>${e(ref)}</code></li>`)
        }
      }
      parts.push('</ul>')
    }

    if (result.details !== undefined) {
      parts.push('<h4>Details</h4>')
      parts.push(renderDetailsValue(result.details, 0))
    }
    parts.push('</section>')
  }
  parts.push('</section>')
  parts.push('</main>')
  parts.push('</body>')
  parts.push('</html>')
  return `${parts.join('\n')}\n`
}

/** Render any recognized flat report manifest as a self-contained HTML document. */
export function renderReportHtml(value: unknown): string {
  const manifest = isRecord(value) ? value : {}
  const e = escapeHtml
  const kind = typeof manifest.kind === 'string' ? manifest.kind : 'unknown'
  const payload = isRecord(manifest.payload) ? manifest.payload : {}
  const pick = (key: string): unknown =>
    manifest[key] !== undefined ? manifest[key] : payload[key]
  const title = typeof manifest.title === 'string' ? manifest.title : 'Report'
  const build = isRecord(manifest.build) ? manifest.build : null
  const warnings = Array.isArray(manifest.warnings)
    ? manifest.warnings.filter((warning): warning is string => typeof warning === 'string')
    : []

  const parts: string[] = []
  parts.push('<!DOCTYPE html>')
  parts.push(`<html lang="en" data-kind="${e(kind)}">`)
  parts.push('<head>')
  parts.push('<meta charset="utf-8">')
  parts.push(
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">`
  )
  parts.push('<meta name="viewport" content="width=device-width, initial-scale=1">')
  parts.push(`<title>${e(title)}</title>`)
  parts.push(`<style>${REPORT_CSS}</style>`)
  parts.push('</head>')
  parts.push('<body>')
  parts.push('<main>')
  parts.push(`<h1>${e(title)}</h1>`)
  const metaValue = (key: string, fallback = 'unknown'): string => {
    const entry = manifest[key]
    return typeof entry === 'string' || typeof entry === 'number' || typeof entry === 'boolean'
      ? String(entry)
      : fallback
  }
  parts.push(
    `<p class="meta">Kind <code>${e(kind)}</code> | Tool <code>${e(metaValue('tool'))}</code> | Status <code>${e(metaValue('status'))}</code> | OK <code>${e(metaValue('ok'))}</code></p>`
  )
  parts.push(
    `<p class="meta">Run <code>${e(metaValue('runId'))}</code> | Server <code>${e(metaValue('serverVersion'))}</code> | Machine <code>${e(metaValue('machine'))}</code> | Video <code>${e(metaValue('videoStandard'))}</code></p>`
  )
  parts.push(
    `<p class="meta">Created <code>${e(metaValue('createdAt'))}</code> | Build <code>${e(build && typeof build.buildId === 'string' ? build.buildId : 'none')}</code> | PRG SHA-256 <code>${e(build && typeof build.prgSha256 === 'string' ? build.prgSha256 : 'none')}</code></p>`
  )
  const timing = isRecord(pick('timing')) ? pick('timing') : {}
  const framesValue =
    typeof pick('framesAdvanced') === 'number'
      ? String(pick('framesAdvanced'))
      : typeof pick('frames') === 'number'
        ? String(pick('frames'))
        : typeof pick('framesRequested') === 'number'
          ? String(pick('framesRequested'))
          : isRecord(pick('framesSummary'))
            ? String((pick('framesSummary') as Record<string, unknown>).total ?? '0')
            : '0'
  const cyclesValue =
    typeof (timing as Record<string, unknown>).cyclesDelta === 'number'
      ? String((timing as Record<string, unknown>).cyclesDelta)
      : typeof pick('cyclesDelta') === 'number'
        ? String(pick('cyclesDelta'))
        : '0'
  parts.push(
    `<p class="meta">Frames <code>${e(framesValue)}</code> | Cycles <code>${e(cyclesValue)}</code></p>`
  )
  if (warnings.length > 0) {
    parts.push('<section id="warnings"><h2>Warnings</h2><ul class="warnings">')
    for (const warning of warnings) parts.push(`<li>${e(warning)}</li>`)
    parts.push('</ul></section>')
  }
  parts.push('<section id="summary"><h2>Summary</h2>')
  parts.push(
    manifest.summary === undefined
      ? '<p class="muted">No summary recorded.</p>'
      : renderDetailsValue(manifest.summary, 0)
  )
  if (payload.summary !== undefined && payload.summary !== manifest.summary) {
    parts.push('<h3>Detail summary</h3>')
    parts.push(renderDetailsValue(payload.summary, 0))
  }
  parts.push('</section>')

  const renderSection = (id: string, heading: string, content: unknown): void => {
    parts.push(`<section id="${e(id)}"><h2>${e(heading)}</h2>`)
    parts.push(
      content === undefined
        ? `<p class="muted">No ${e(heading.toLowerCase())} recorded.</p>`
        : renderDetailsValue(content, 0)
    )
    parts.push('</section>')
  }

  switch (kind) {
    case 'gameplay_test':
      renderSection('scenario', 'Scenario', pick('scenario'))
      renderSection('evidence', 'Evidence', pick('evidence'))
      if (pick('metrics') !== undefined) renderSection('metrics', 'Metrics', pick('metrics'))
      if (pick('failure') !== undefined) renderSection('failure', 'Failure', pick('failure'))
      if (pick('failures') !== undefined) renderSection('failures', 'Failures', pick('failures'))
      break
    case 'run_frames':
      renderSection('timing', 'Timing', pick('timing'))
      renderSection('checks', 'Checks', {
        checksSummary: pick('checksSummary'),
        invariantsSummary: pick('invariantsSummary'),
        failures: pick('failures')
      })
      if (pick('snapshot') !== undefined) renderSection('snapshot', 'Snapshot', pick('snapshot'))
      break
    case 'snapshot_fork':
      renderSection('trials', 'Trials', pick('trials'))
      renderSection('frames', 'Frames', pick('framesSummary'))
      break
    case 'sid_compare':
      renderSection('models', 'Models', pick('models'))
      renderSection('comparisons', 'Comparisons', pick('comparisons'))
      renderSection('violations', 'Violations', pick('violations'))
      renderSection('totals', 'Totals', pick('totals'))
      break
    case 'sprite_mux_check':
      renderSection('measurement', 'Measurement', pick('measurement'))
      renderSection('limits', 'Limits', pick('limits'))
      renderSection('fallback', 'Fallback', pick('fallback'))
      renderSection('totals', 'Totals', pick('totals'))
      break
    case 'test_report':
      renderSection('results', 'Results', manifest.results)
      break
    default:
      break
  }
  parts.push('</main>')
  parts.push('</body>')
  parts.push('</html>')
  return `${parts.join('\n')}\n`
}

async function lstatIfPresent(path: string): Promise<Stats | null> {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

function lexicalInside(base: string, candidate: string): boolean {
  const rel = relative(resolve(base), resolve(candidate))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

async function realInside(base: string, candidate: string): Promise<boolean> {
  const baseReal = await realpath(base)
  let nearest = resolve(candidate)
  const missing: string[] = []
  for (;;) {
    try {
      const real = await realpath(nearest)
      const target = missing.length === 0 ? real : join(real, ...missing)
      const rel = relative(baseReal, target)
      return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false
      const parent = dirname(nearest)
      if (parent === nearest) return false
      missing.unshift(basename(nearest))
      nearest = parent
    }
  }
}

function validatePreparedAssetNames(assets: ReadonlyArray<{ name: string }>): string[] {
  const names: string[] = []
  const seen = new Set<string>()
  for (const asset of assets) {
    if (!SAFE_ASSET_NAME.test(asset.name) || asset.name === '.' || asset.name === '..') {
      throw new Error(`Test report asset name "${asset.name}" is not a safe flat file name.`)
    }
    if (seen.has(asset.name)) {
      throw new Error(`Test report asset name "${asset.name}" is duplicated.`)
    }
    seen.add(asset.name)
    names.push(asset.name)
  }
  return names
}

export async function writeTestReportBundle(
  prepared: PreparedTestReport,
  store: Pick<ArtifactStore, 'root'>
): Promise<{ reportDir: string; htmlPath: string; jsonPath: string; assetsDir: string }> {
  const runId = validateReportRunId(prepared.manifest.runId)
  if (
    typeof prepared.manifest.title !== 'string' ||
    prepared.manifest.title.length > MAX_REPORT_TITLE_LENGTH_NEW
  ) {
    throw new Error(
      `Test report title must be a string of at most ${MAX_REPORT_TITLE_LENGTH_NEW} characters.`
    )
  }
  if (Buffer.byteLength(prepared.json, 'utf8') > MAX_REPORT_JSON_COMPACT_BYTES) {
    throw new Error(
      `Test report report.json exceeds the ${MAX_REPORT_JSON_COMPACT_BYTES}-byte compact manifest cap.`
    )
  }
  const root = resolve(store.root)
  const reportsDir = join(root, 'reports')
  const reportDir = join(reportsDir, runId)
  if (!lexicalInside(reportsDir, reportDir)) {
    throw new Error('Test report directory is outside the reports directory.')
  }
  const reportsInfo = await lstatIfPresent(reportsDir)
  if (reportsInfo) {
    if (reportsInfo.isSymbolicLink()) {
      throw new Error(
        `Test report reports path "${reportsDir}" is a symlink, which is not allowed.`
      )
    }
    if (!reportsInfo.isDirectory()) {
      throw new Error(
        `Test report reports path "${reportsDir}" exists but is not a directory; remove or rename the conflicting path and retry.`
      )
    }
  }
  const existing = await lstatIfPresent(reportDir)
  if (existing) {
    if (existing.isSymbolicLink()) {
      throw new Error(
        `Test report "${runId}" already exists in the artifact reports directory as a symlink, which is not allowed.`
      )
    }
    throw new Error(`Test report "${runId}" already exists in the artifact reports directory.`)
  }
  const assetNames = validatePreparedAssetNames(prepared.assets)
  const html = Buffer.from(prepared.html, 'utf8')
  const json = Buffer.from(prepared.json, 'utf8')
  const files = [
    { path: REPORT_HTML_NAME, bytes: html },
    { path: REPORT_JSON_NAME, bytes: json },
    ...prepared.assets.map((asset, index) => ({
      path: `${REPORT_ASSETS_DIR}/${assetNames[index]}`,
      bytes: asset.data
    }))
  ]
  const totalBytes = files.reduce((sum, file) => sum + file.bytes.byteLength, 0)
  await assertDiskSpaceForWrite(totalBytes, root)
  try {
    await writeConfinedDirectoryExport(root, `reports/${runId}`, files, {
      overwrite: false,
      directories: [REPORT_ASSETS_DIR]
    })
  } catch (error) {
    if (
      error instanceof Error &&
      /already exists|symlink|safe flat|duplicated|outside/i.test(error.message)
    ) {
      throw error
    }
    throw new Error(`Could not write test report "${runId}": ${sentence(errorMessage(error))}`, {
      cause: error
    })
  }
  return {
    reportDir,
    htmlPath: join(reportDir, REPORT_HTML_NAME),
    jsonPath: join(reportDir, REPORT_JSON_NAME),
    assetsDir: join(reportDir, REPORT_ASSETS_DIR)
  }
}

export async function removeTestReportBundle(
  store: Pick<ArtifactStore, 'root'>,
  reportDir: string
): Promise<void> {
  const reportsDir = join(resolve(store.root), 'reports')
  const target = resolve(reportDir)
  if (!lexicalInside(reportsDir, target) || target === reportsDir) {
    throw new Error('Test report directory is outside the reports directory.')
  }
  await rm(target, { recursive: true, force: true })
}

function relativeProjectTarget(projectDir: string, target: string, label: string): string {
  const root = resolve(projectDir)
  const targetPath = resolve(target)
  if (!lexicalInside(root, targetPath) || targetPath === root) {
    throw new Error(`Test report export path "${label}" is outside the project directory.`)
  }
  return relative(root, targetPath).split(sep).join('/')
}

export async function preflightReportExport(
  target: string,
  projectDir: string,
  label = target,
  prepared?: Pick<PreparedTestReport, 'assets'>
): Promise<void> {
  const assetNames = prepared === undefined ? [] : validatePreparedAssetNames(prepared.assets)
  const relativeTarget = relativeProjectTarget(projectDir, target, label)
  await preflightProjectPath(projectDir, relativeTarget, {
    expected: 'directory',
    allowExisting: true
  })
  const filePaths = [
    `${relativeTarget}/${REPORT_HTML_NAME}`,
    `${relativeTarget}/${REPORT_JSON_NAME}`,
    ...assetNames.map((name) => `${relativeTarget}/${REPORT_ASSETS_DIR}/${name}`)
  ]
  for (const filePath of filePaths) {
    await preflightProjectPath(projectDir, filePath, {
      expected: 'file',
      allowExisting: true,
      overwrite: true
    })
  }
  await preflightProjectPath(projectDir, `${relativeTarget}/${REPORT_ASSETS_DIR}`, {
    expected: 'directory',
    allowExisting: true
  })
}

export async function writeReportExport(
  projectDir: string,
  target: string,
  label: string,
  prepared: PreparedTestReport,
  options: { overwrite?: boolean } = {}
): Promise<void> {
  const assetNames = validatePreparedAssetNames(prepared.assets)
  const relativeTarget = relativeProjectTarget(projectDir, target, label)
  await preflightReportExport(target, projectDir, label, prepared)
  const files = [
    { path: REPORT_HTML_NAME, bytes: Buffer.from(prepared.html, 'utf8') },
    { path: REPORT_JSON_NAME, bytes: Buffer.from(prepared.json, 'utf8') },
    ...prepared.assets.map((asset, index) => ({
      path: `${REPORT_ASSETS_DIR}/${assetNames[index]}`,
      bytes: asset.data
    }))
  ]
  const totalBytes = files.reduce((sum, file) => sum + file.bytes.byteLength, 0)
  await assertDiskSpaceForWrite(totalBytes, resolve(projectDir))
  await writeConfinedDirectoryExport(projectDir, relativeTarget, files, {
    overwrite: options.overwrite === true,
    directories: [REPORT_ASSETS_DIR]
  })
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function codePointCompare(left: string, right: string): number {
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

function isSafeBundleRunId(runId: string): boolean {
  try {
    validateRunId(runId)
    return true
  } catch {
    return false
  }
}

function normalizeKindFilter(kind: ListTestReportsOptions['kind']): ReadonlySet<ReportKind> | null {
  if (kind === undefined) return null
  const raw = typeof kind === 'string' ? [kind] : kind
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > REPORT_KINDS.length) {
    throw new Error(
      `Test report kind filter must be a report kind or a non-empty array of 1-${REPORT_KINDS.length} unique report kinds.`
    )
  }
  const selected = new Set<ReportKind>()
  for (const value of raw) {
    if (typeof value !== 'string' || !(REPORT_KINDS as readonly string[]).includes(value)) {
      throw new Error(
        `Unknown test report kind "${String(value)}"; expected one of ${REPORT_KINDS.join(', ')}.`
      )
    }
    const typed = value as ReportKind
    if (selected.has(typed)) {
      throw new Error(
        `Test report kind filter must contain unique report kinds; "${typed}" is duplicated.`
      )
    }
    selected.add(typed)
  }
  return selected
}

interface ExportSourceFile {
  path: string
  bytes: Buffer
  mtimeMs: number
}

async function readBundleJson(
  bundleDir: string,
  runId: string
): Promise<{ bytes: Buffer; mtimeMs: number }> {
  const jsonPath = join(bundleDir, REPORT_JSON_NAME)
  let info: Stats | null
  try {
    info = await lstat(jsonPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`Report bundle "${runId}" is missing required file "${REPORT_JSON_NAME}".`, {
        cause: error
      })
    }
    throw new Error(
      `Could not inspect report bundle "${runId}" ${REPORT_JSON_NAME}: ${sentence(errorMessage(error))}`,
      { cause: error }
    )
  }
  if (info.isSymbolicLink()) {
    throw new Error(
      `Report bundle "${runId}" file "${REPORT_JSON_NAME}" is a symlink, which is not allowed.`
    )
  }
  if (!info.isFile()) {
    throw new Error(`Report bundle "${runId}" file "${REPORT_JSON_NAME}" is not a regular file.`)
  }
  if (info.size > MAX_REPORT_JSON_COMPACT_BYTES) {
    throw new Error(
      `Report bundle "${runId}" report.json exceeds the ${MAX_REPORT_JSON_COMPACT_BYTES}-byte manifest cap.`
    )
  }
  let bytes: Buffer
  try {
    bytes = await readFile(jsonPath)
  } catch (error) {
    throw new Error(
      `Could not read report bundle "${runId}" ${REPORT_JSON_NAME}: ${sentence(errorMessage(error))}`,
      { cause: error }
    )
  }
  return { bytes, mtimeMs: info.mtimeMs }
}

async function readRequiredBundleFile(
  bundleDir: string,
  runId: string,
  name: string
): Promise<ExportSourceFile> {
  const path = join(bundleDir, ...name.split('/'))
  let info: Stats | null
  try {
    info = await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`Report bundle "${runId}" is missing required file "${name}".`, {
        cause: error
      })
    }
    throw new Error(
      `Could not inspect report bundle "${runId}" file "${name}": ${sentence(errorMessage(error))}`,
      { cause: error }
    )
  }
  if (info.isSymbolicLink()) {
    throw new Error(`Report bundle "${runId}" file "${name}" is a symlink, which is not allowed.`)
  }
  if (!info.isFile()) {
    throw new Error(`Report bundle "${runId}" file "${name}" is not a regular file.`)
  }
  let bytes: Buffer
  try {
    bytes = await readFile(path)
  } catch (error) {
    throw new Error(
      `Could not read report bundle "${runId}" file "${name}": ${sentence(errorMessage(error))}`,
      { cause: error }
    )
  }
  return { path: name, bytes, mtimeMs: info.mtimeMs }
}

async function readOptionalBundleFile(
  bundleDir: string,
  runId: string,
  name: string
): Promise<ExportSourceFile | null> {
  const path = join(bundleDir, ...name.split('/'))
  let info: Stats | null
  try {
    info = await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new Error(
      `Could not inspect report bundle "${runId}" file "${name}": ${sentence(errorMessage(error))}`,
      { cause: error }
    )
  }
  if (info.isSymbolicLink()) {
    throw new Error(`Report bundle "${runId}" file "${name}" is a symlink, which is not allowed.`)
  }
  if (!info.isFile()) {
    throw new Error(`Report bundle "${runId}" file "${name}" is not a regular file.`)
  }
  let bytes: Buffer
  try {
    bytes = await readFile(path)
  } catch (error) {
    throw new Error(
      `Could not read report bundle "${runId}" file "${name}": ${sentence(errorMessage(error))}`,
      { cause: error }
    )
  }
  return { path: name, bytes, mtimeMs: info.mtimeMs }
}

async function collectBundleAssetFiles(
  bundleDir: string,
  runId: string,
  warnings: string[]
): Promise<ExportSourceFile[]> {
  const assetsDir = join(bundleDir, REPORT_ASSETS_DIR)
  let info: Stats | null
  try {
    info = await lstat(assetsDir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    warnings.push(
      `Could not inspect report bundle "${runId}" assets directory: ${sentence(errorMessage(error))}`
    )
    return []
  }
  if (info.isSymbolicLink()) {
    warnings.push(`Report bundle "${runId}" assets path is a symlink and was skipped.`)
    return []
  }
  if (!info.isDirectory()) {
    warnings.push(`Report bundle "${runId}" assets path is not a directory and was skipped.`)
    return []
  }
  const files: ExportSourceFile[] = []
  const walk = async (directory: string, prefix: string): Promise<void> => {
    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch (error) {
      warnings.push(
        `Could not read report bundle "${runId}" assets directory: ${sentence(errorMessage(error))}`
      )
      return
    }
    entries.sort((left, right) => codePointCompare(left.name, right.name))
    for (const entry of entries) {
      const absolute = join(directory, entry.name)
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      let entryInfo: Stats
      try {
        entryInfo = await lstat(absolute)
      } catch (error) {
        warnings.push(
          `Could not inspect report asset "${relative}": ${sentence(errorMessage(error))}`
        )
        continue
      }
      if (entryInfo.isSymbolicLink()) {
        warnings.push(`Report asset "${relative}" is a symlink and was skipped.`)
        continue
      }
      if (entryInfo.isDirectory()) {
        await walk(absolute, relative)
        continue
      }
      if (!entryInfo.isFile()) {
        warnings.push(`Report asset "${relative}" is not a regular file and was skipped.`)
        continue
      }
      let bytes: Buffer
      try {
        bytes = await readFile(absolute)
      } catch (error) {
        warnings.push(
          `Report asset "${relative}" could not be read: ${sentence(errorMessage(error))}`
        )
        continue
      }
      files.push({
        path: `${REPORT_ASSETS_DIR}/${relative}`,
        bytes,
        mtimeMs: entryInfo.mtimeMs
      })
    }
  }
  await walk(assetsDir, '')
  return files
}

const EVIDENCE_COLLECTION_KEYS = new Set([
  'evidence',
  'evidenceRefs',
  'screenshots',
  'diffs',
  'traces',
  'memoryDumps',
  'captures'
])
const EVIDENCE_RECORD_KEYS = new Set([
  'path',
  'ref',
  'evidenceRef',
  'asset',
  'reportPath',
  'progressPath',
  'manifestPath',
  'diffPath',
  'pngPath',
  'screenshotPath',
  'replayPath',
  'tracePath'
])
const NON_EVIDENCE_KEYS = new Set([
  'assetsDir',
  'reportDir',
  'html',
  'json',
  'deterministicHash',
  'exportPath'
])
const BASE_BUNDLE_FILES = new Set([
  REPORT_JSON_NAME,
  REPORT_HTML_NAME,
  'progress.json',
  'progress.jsonl'
])
const SILENT_EVIDENCE_PREFIXES = ['snapshots/', 'builds/', 'benchmarks/', 'replays/']

function addReferencedString(value: string, output: Set<string>, budget: { count: number }): void {
  budget.count += 1
  if (value.length > 0 && value.length <= 4000) output.add(value)
}

function collectEvidenceValue(
  value: unknown,
  output: Set<string>,
  depth: number,
  budget: { count: number }
): void {
  if (depth > 12 || output.size >= 5000 || budget.count >= 20000) return
  if (typeof value === 'string') {
    addReferencedString(value, output, budget)
    return
  }
  if (Array.isArray(value)) {
    for (const entry of value.slice(0, 1000)) {
      collectEvidenceValue(entry, output, depth + 1, budget)
    }
    return
  }
  if (!isRecord(value)) return
  for (const [key, entry] of Object.entries(value)) {
    if (EVIDENCE_RECORD_KEYS.has(key)) {
      collectEvidenceValue(entry, output, depth + 1, budget)
    } else if (isRecord(entry) || Array.isArray(entry)) {
      collectEvidenceValue(entry, output, depth + 1, budget)
    }
  }
}

function collectReferencedStrings(
  value: unknown,
  output: Set<string>,
  depth = 0,
  budget: { count: number } = { count: 0 }
): void {
  if (depth > 12 || output.size >= 5000 || budget.count >= 20000) return
  if (Array.isArray(value)) {
    for (const entry of value.slice(0, 1000)) {
      collectReferencedStrings(entry, output, depth + 1, budget)
    }
    return
  }
  if (!isRecord(value)) return
  for (const [key, entry] of Object.entries(value)) {
    if (NON_EVIDENCE_KEYS.has(key)) continue
    if (EVIDENCE_COLLECTION_KEYS.has(key) || EVIDENCE_RECORD_KEYS.has(key)) {
      collectEvidenceValue(entry, output, depth + 1, budget)
    } else if (isRecord(entry) || Array.isArray(entry)) {
      collectReferencedStrings(entry, output, depth + 1, budget)
    }
  }
}

function classifyEvidenceRefPath(
  ref: string,
  storeRoot: string
): { normalized: string | null; warning?: string } {
  if (ref.length === 0) return { normalized: null }
  if (ref.length > 4000) {
    return {
      normalized: null,
      warning: `Referenced evidence "${ref.slice(0, 64)}..." is too long and was skipped.`
    }
  }
  if (ref.includes('\0')) {
    return {
      normalized: null,
      warning: `Referenced evidence "${ref.replace(/\0/g, '\\0')}" contains a NUL byte and was skipped.`
    }
  }
  if (DANGEROUS_SCHEME.test(ref)) {
    return {
      normalized: null,
      warning: `Referenced evidence "${ref}" uses an unsupported URI scheme and was skipped.`
    }
  }
  const slash = ref.replace(/\\/g, '/')
  let relativeRef = slash
  if (isAbsolute(slash) || /^[A-Za-z]:[\\/]/.test(slash)) {
    if (!isAbsolute(slash)) {
      return {
        normalized: null,
        warning: `Referenced evidence "${ref}" resolves outside the artifact root and was skipped.`
      }
    }
    const candidate = resolve(slash)
    const rel = relative(resolve(storeRoot), candidate)
    if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      return {
        normalized: null,
        warning: `Referenced evidence "${ref}" resolves outside the artifact root and was skipped.`
      }
    }
    relativeRef = rel.split(sep).join('/')
  }
  const rawSegments = relativeRef.split('/')
  if (rawSegments.some((segment) => segment === '..')) {
    return {
      normalized: null,
      warning: `Referenced evidence "${ref}" uses path traversal and was skipped.`
    }
  }
  if (rawSegments.some((segment) => segment.toLowerCase() === '.git')) {
    return {
      normalized: null,
      warning: `Referenced evidence "${ref}" contains a .git segment and was skipped.`
    }
  }
  const segments = rawSegments.filter((segment) => segment.length > 0 && segment !== '.')
  if (segments.length === 0) {
    return {
      normalized: null,
      warning: `Referenced evidence "${ref}" does not name a file and was skipped.`
    }
  }
  return { normalized: segments.join('/') }
}

async function readConfinedEvidenceFile(
  rootDir: string,
  sourcePath: string,
  displayRef: string
): Promise<{ bytes: Buffer; mtimeMs: number } | { warning: string }> {
  const root = resolve(rootDir)
  const target = resolve(sourcePath)
  const rel = relative(root, target)
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return {
      warning: `Referenced evidence file "${displayRef}" resolves outside the allowed evidence root and was skipped.`
    }
  }
  const segments = rel.split(sep).filter((segment) => segment.length > 0)
  let current = root
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!
    current = join(current, segment)
    let info: Stats
    try {
      info = await lstat(current)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return {
          warning: `Referenced evidence file "${displayRef}" is missing and was omitted.`
        }
      }
      return {
        warning: `Referenced evidence file "${displayRef}" could not be inspected: ${sentence(errorMessage(error))}`
      }
    }
    if (info.isSymbolicLink()) {
      return {
        warning: `Referenced evidence file "${displayRef}" uses a symlink component "${segments.slice(0, index + 1).join('/')}" and was skipped.`
      }
    }
    if (index < segments.length - 1) {
      if (!info.isDirectory()) {
        return {
          warning: `Referenced evidence file "${displayRef}" has a parent component "${segments.slice(0, index + 1).join('/')}" that is not a directory and was skipped.`
        }
      }
      continue
    }
    if (!info.isFile()) {
      return {
        warning: `Referenced evidence file "${displayRef}" is not a regular file and was skipped.`
      }
    }
    if (!(await realInside(root, current))) {
      return {
        warning: `Referenced evidence file "${displayRef}" resolves outside the allowed evidence root and was skipped.`
      }
    }
    let bytes: Buffer
    try {
      bytes = await readFile(current)
    } catch (error) {
      return {
        warning: `Referenced evidence file "${displayRef}" could not be read: ${sentence(errorMessage(error))}`
      }
    }
    return { bytes, mtimeMs: info.mtimeMs }
  }
  return {
    warning: `Referenced evidence file "${displayRef}" is missing and was omitted.`
  }
}

async function collectReferencedEvidence(
  storeRoot: string,
  bundleDir: string,
  runId: string,
  rawManifest: unknown,
  corePaths: ReadonlySet<string>,
  warnings: string[]
): Promise<ExportSourceFile[]> {
  const refs = new Set<string>()
  collectReferencedStrings(rawManifest, refs)
  const sorted = [...refs].sort(codePointCompare)
  const files: ExportSourceFile[] = []
  const warningSet = new Set<string>()
  const addWarning = (message: string): void => {
    if (warningSet.has(message)) return
    warningSet.add(message)
    warnings.push(message)
  }
  const bundlePrefix = `reports/${runId}/`
  for (const rawRef of sorted) {
    const check = classifyEvidenceRefPath(rawRef, storeRoot)
    if (check.warning !== undefined) {
      addWarning(check.warning)
      continue
    }
    const normalized = check.normalized
    if (normalized === null) continue
    let exportPath: string
    let sourcePath: string
    let rootDir: string
    if (normalized.startsWith(bundlePrefix)) {
      const subpath = normalized.slice(bundlePrefix.length)
      if (subpath.length === 0) {
        addWarning(`Referenced evidence file "${normalized}" does not name a file and was skipped.`)
        continue
      }
      const segments = subpath.split('/')
      const first = segments[0]?.toLowerCase()
      if (
        first === 'snapshots' ||
        first === 'builds' ||
        first === 'benchmarks' ||
        first === 'replays'
      ) {
        continue
      }
      exportPath = first === 'assets' || BASE_BUNDLE_FILES.has(subpath) ? subpath : normalized
      sourcePath = join(bundleDir, ...segments)
      rootDir = bundleDir
    } else if (normalized.startsWith('assets/')) {
      const segments = normalized.split('/')
      exportPath = normalized
      sourcePath = join(bundleDir, ...segments)
      rootDir = bundleDir
    } else if (normalized.startsWith('frames/') || normalized.startsWith('diffs/')) {
      exportPath = normalized
      sourcePath = join(storeRoot, ...normalized.split('/'))
      rootDir = storeRoot
    } else if (SILENT_EVIDENCE_PREFIXES.some((prefix) => normalized.startsWith(prefix))) {
      continue
    } else {
      addWarning(
        `Referenced evidence file "${normalized}" is outside the allowed evidence paths and was skipped.`
      )
      continue
    }
    if (corePaths.has(exportPath)) continue
    const source = await readConfinedEvidenceFile(rootDir, sourcePath, normalized)
    if ('warning' in source) {
      addWarning(source.warning)
      continue
    }
    files.push({ path: exportPath, bytes: source.bytes, mtimeMs: source.mtimeMs })
  }
  return files
}

export async function exportReportBundle(
  store: Pick<ArtifactStore, 'root' | 'projectDir'>,
  projectDir: string,
  options: ExportReportBundleOptions
): Promise<ExportReportBundleResult> {
  const runId = validateRunId(options.runId)
  const projectRoot = resolve(projectDir)
  const target = await preflightProjectPath(projectRoot, options.exportPath, {
    expected: 'directory',
    allowExisting: true
  })
  const includeEvidence = options.includeEvidence ?? true
  const overwrite = options.overwrite === true
  const maxArtifactBytes = Math.min(
    Math.max(options.maxArtifactBytes ?? DEFAULT_MAX_ARTIFACT_BYTES, 0),
    MAX_MAX_ARTIFACT_BYTES
  )
  const storeRoot = resolve(store.root)
  const reportsDir = join(storeRoot, 'reports')
  const reportsInfo = await lstatIfPresent(reportsDir)
  if (reportsInfo?.isSymbolicLink()) {
    throw new Error('Artifact reports directory is a symlink and cannot be exported.')
  }
  if (reportsInfo && !reportsInfo.isDirectory()) {
    throw new Error('Artifact reports path is not a directory and cannot be exported.')
  }
  const bundleDir = join(reportsDir, runId)
  let bundleInfo: Stats | null
  try {
    bundleInfo = await lstat(bundleDir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`Report "${runId}" was not found in the artifact reports directory.`, {
        cause: error
      })
    }
    throw new Error(
      `Could not inspect report bundle "${runId}": ${sentence(errorMessage(error))}`,
      { cause: error }
    )
  }
  if (bundleInfo.isSymbolicLink()) {
    throw new Error(`Report bundle "${runId}" is a symlink, which is not allowed.`)
  }
  if (!bundleInfo.isDirectory()) {
    throw new Error(`Report bundle "${runId}" is not a directory.`)
  }
  const json = await readBundleJson(bundleDir, runId)
  const jsonText = json.bytes.toString('utf8')
  const manifestPath = `reports/${runId}/${REPORT_JSON_NAME}`
  const classified = classifyReportManifest(jsonText, manifestPath)
  if (classified.kind === null || classified.manifest === null) {
    const reason = classified.warnings[0]?.reason ?? 'unknown reason'
    throw new Error(`Report bundle "${manifestPath}" is malformed: ${sentence(reason)}`)
  }
  if (classified.manifest.runId !== runId) {
    throw new Error(
      `Report bundle "${runId}" has manifest runId "${classified.manifest.runId}" that does not match its directory.`
    )
  }
  const kind = classified.kind
  const warnings: string[] = classified.warnings.map(
    (warning) => `${warning.path}: ${warning.reason}`
  )
  const rawManifest = JSON.parse(jsonText) as unknown
  const core = new Map<string, ExportSourceFile>()
  core.set(REPORT_JSON_NAME, {
    path: REPORT_JSON_NAME,
    bytes: json.bytes,
    mtimeMs: json.mtimeMs
  })
  const progressFiles: ExportSourceFile[] = []
  if (kind === 'test_report') {
    const html = await readRequiredBundleFile(bundleDir, runId, REPORT_HTML_NAME)
    core.set(REPORT_HTML_NAME, html)
  } else if (kind === 'gameplay_test') {
    const html = await readOptionalBundleFile(bundleDir, runId, REPORT_HTML_NAME)
    if (html !== null) core.set(REPORT_HTML_NAME, html)
  } else if (kind === 'run_frames' || kind === 'snapshot_fork') {
    if (includeEvidence) {
      for (const name of ['progress.json', 'progress.jsonl']) {
        progressFiles.push(await readRequiredBundleFile(bundleDir, runId, name))
      }
    }
  }

  const optional = new Map<string, ExportSourceFile>()
  if (includeEvidence) {
    for (const file of progressFiles) {
      if (!core.has(file.path) && !optional.has(file.path)) optional.set(file.path, file)
    }
    const assetFiles = await collectBundleAssetFiles(bundleDir, runId, warnings)
    for (const file of assetFiles) {
      if (!core.has(file.path) && !optional.has(file.path)) optional.set(file.path, file)
    }
    const referenced = await collectReferencedEvidence(
      storeRoot,
      bundleDir,
      runId,
      rawManifest,
      new Set(core.keys()),
      warnings
    )
    for (const file of referenced) {
      if (!core.has(file.path) && !optional.has(file.path)) optional.set(file.path, file)
    }
  }

  const coreBytes = [...core.values()].reduce((sum, file) => sum + file.bytes.length, 0)
  if (coreBytes > maxArtifactBytes) {
    throw new Error(
      `Report bundle "${runId}" core files require ${coreBytes} bytes, which exceeds maxArtifactBytes of ${maxArtifactBytes} bytes; increase maxArtifactBytes and retry.`
    )
  }
  const omitted: ExportReportBundleOmitted[] = []
  let totalBytes =
    coreBytes + [...optional.values()].reduce((sum, file) => sum + file.bytes.length, 0)
  if (totalBytes > maxArtifactBytes) {
    const candidates = [...optional.values()].sort(
      (left, right) =>
        left.mtimeMs - right.mtimeMs ||
        right.bytes.length - left.bytes.length ||
        codePointCompare(left.path, right.path)
    )
    for (const candidate of candidates) {
      if (totalBytes <= maxArtifactBytes) break
      if (!optional.delete(candidate.path)) continue
      totalBytes -= candidate.bytes.length
      omitted.push({
        path: candidate.path,
        bytes: candidate.bytes.length,
        reason: `exceeds maxArtifactBytes of ${maxArtifactBytes} bytes`
      })
    }
    if (omitted.length > 0) {
      const omittedBytes = omitted.reduce((sum, entry) => sum + entry.bytes, 0)
      const paths = omitted.map((entry) => `${entry.path} (${entry.bytes} bytes)`).join(', ')
      warnings.push(
        `Omitted ${omitted.length} optional evidence file${omitted.length === 1 ? '' : 's'} (${omittedBytes} bytes) to stay within the ${maxArtifactBytes}-byte export cap: ${paths}.`
      )
    }
  }

  const files = [...core.values(), ...optional.values()].sort((left, right) =>
    codePointCompare(left.path, right.path)
  )
  for (const file of files) {
    await preflightProjectPath(projectRoot, `${target.relative}/${file.path}`, {
      expected: 'file',
      allowExisting: overwrite
    })
  }
  await assertDiskSpaceForWrite(totalBytes, projectRoot)
  await writeConfinedDirectoryExport(
    projectRoot,
    target.relative,
    files.map((file) => ({ path: file.path, bytes: file.bytes })),
    { overwrite, preserveExisting: true }
  )
  return {
    action: 'export',
    ok: true,
    runId,
    kind,
    exportPath: target.absolute,
    files: files.map((file) => ({
      path: file.path,
      bytes: file.bytes.length,
      sha256: sha256Hex(file.bytes)
    })),
    omitted,
    warnings
  }
}

export async function listTestReports(
  store: Pick<ArtifactStore, 'root'>,
  options: ListTestReportsOptions = {}
): Promise<ListTestReportsResult> {
  const kindFilter = normalizeKindFilter(options.kind)
  const reportsDir = join(resolve(store.root), 'reports')
  const warnings: string[] = []
  const reports: StoredTestReportSummary[] = []
  const dirInfo = await lstatIfPresent(reportsDir)
  if (!dirInfo) return { reports, warnings }
  if (dirInfo.isSymbolicLink()) {
    return {
      reports,
      warnings: ['Artifact reports directory is a symlink and was not read.']
    }
  }
  if (!dirInfo.isDirectory()) {
    return {
      reports,
      warnings: ['Artifact reports path is not a directory and was not read.']
    }
  }
  let entries
  try {
    entries = await readdir(reportsDir, { withFileTypes: true })
  } catch (error) {
    return {
      reports,
      warnings: [`Could not read artifact reports directory: ${sentence(errorMessage(error))}`]
    }
  }
  entries.sort((left, right) => left.name.localeCompare(right.name))
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      warnings.push(`Report "${entry.name}" is a symlink and was skipped.`)
      continue
    }
    if (!entry.isDirectory()) continue
    const runId = entry.name
    if (!isSafeBundleRunId(runId)) {
      warnings.push(`Report directory "${runId}" has an unsafe name and was skipped.`)
      continue
    }
    const reportDir = join(reportsDir, runId)
    const jsonPath = join(reportDir, REPORT_JSON_NAME)
    let jsonInfo: Stats | null
    try {
      jsonInfo = await lstatIfPresent(jsonPath)
    } catch (error) {
      warnings.push(
        `Report "${runId}" report.json could not be inspected: ${sentence(errorMessage(error))}`
      )
      continue
    }
    if (!jsonInfo) {
      warnings.push(`Report "${runId}" is missing report.json and was skipped.`)
      continue
    }
    if (jsonInfo.isSymbolicLink()) {
      warnings.push(`Report "${runId}" report.json is a symlink and was skipped.`)
      continue
    }
    if (!jsonInfo.isFile()) {
      warnings.push(`Report "${runId}" report.json is not a regular file and was skipped.`)
      continue
    }
    if (jsonInfo.size > MAX_REPORT_JSON_COMPACT_BYTES) {
      warnings.push(`Report "${runId}" report.json is too large and was skipped.`)
      continue
    }
    let rawText: string
    try {
      rawText = await readFile(jsonPath, 'utf8')
    } catch (error) {
      warnings.push(
        `Report "${runId}" report.json could not be read: ${sentence(errorMessage(error))}`
      )
      continue
    }
    const manifestPath = `reports/${runId}/${REPORT_JSON_NAME}`
    const classified = classifyReportManifest(rawText, manifestPath)
    if (classified.kind === null || classified.manifest === null) {
      const warning = classified.warnings[0]
      warnings.push(
        `Report "${runId}" at "${warning?.path ?? manifestPath}" is malformed and was skipped: ${warning?.reason ?? 'unknown reason'}.`
      )
      continue
    }
    if (kindFilter !== null && !kindFilter.has(classified.kind)) continue
    if (classified.manifest.runId !== runId) {
      warnings.push(
        `Report "${runId}" at "${manifestPath}" has manifest runId "${classified.manifest.runId}" that does not match its directory "${runId}" and was skipped.`
      )
      continue
    }
    for (const warning of classified.warnings) {
      warnings.push(`${warning.path}: ${warning.reason}`)
    }
    const htmlPath = join(reportDir, REPORT_HTML_NAME)
    if (classified.kind === 'test_report') {
      try {
        const htmlInfo = await lstatIfPresent(htmlPath)
        if (!htmlInfo) {
          warnings.push(`Report "${runId}" is missing report.html.`)
        } else if (htmlInfo.isSymbolicLink() || !htmlInfo.isFile()) {
          warnings.push(`Report "${runId}" report.html is not a regular file.`)
        }
      } catch (error) {
        warnings.push(
          `Report "${runId}" report.html could not be inspected: ${sentence(errorMessage(error))}`
        )
      }
    }
    const assetsDir = join(reportDir, REPORT_ASSETS_DIR)
    try {
      const assetsInfo = await lstatIfPresent(assetsDir)
      if (assetsInfo && (assetsInfo.isSymbolicLink() || !assetsInfo.isDirectory())) {
        warnings.push(`Report "${runId}" assets path is not a regular directory.`)
      }
    } catch (error) {
      warnings.push(
        `Report "${runId}" assets path could not be inspected: ${sentence(errorMessage(error))}`
      )
    }
    reports.push({
      id: `reports/${runId}`,
      kind: classified.kind,
      tool: classified.manifest.tool,
      runId,
      title: classified.manifest.title.slice(0, MAX_REPORT_TITLE_LENGTH),
      status: classified.manifest.status,
      ok: classified.manifest.ok,
      createdAt: classified.manifest.createdAt.slice(0, 64),
      serverVersion: classified.manifest.serverVersion.slice(0, 64),
      build: classified.manifest.build,
      machine: (classified.manifest.machine ?? 'unknown').slice(0, 64),
      videoStandard: (classified.manifest.videoStandard ?? 'unknown').slice(0, 64),
      summary: classified.manifest.summary,
      reportDir,
      reportHtmlPath: htmlPath,
      reportJsonPath: jsonPath,
      assetsDir
    })
  }
  reports.sort(
    (left, right) =>
      (Date.parse(right.createdAt) || 0) - (Date.parse(left.createdAt) || 0) ||
      left.runId.localeCompare(right.runId)
  )
  return { reports, warnings }
}

export async function pruneTestReports(
  store: Pick<ArtifactStore, 'root'>,
  options: PruneTestReportsOptions = {}
): Promise<PruneTestReportsResult> {
  const maxCount = Math.max(
    1,
    Math.min(
      200,
      Number.isFinite(options.maxCount ?? DEFAULT_REPORT_RETENTION_COUNT)
        ? Math.floor(options.maxCount ?? DEFAULT_REPORT_RETENTION_COUNT)
        : DEFAULT_REPORT_RETENTION_COUNT
    )
  )
  const maxAgeDays = Math.max(
    1,
    Math.min(
      3650,
      Number.isFinite(options.maxAgeDays ?? DEFAULT_REPORT_RETENTION_DAYS)
        ? Math.floor(options.maxAgeDays ?? DEFAULT_REPORT_RETENTION_DAYS)
        : DEFAULT_REPORT_RETENTION_DAYS
    )
  )
  const now = (options.now ?? (() => new Date()))()
  const nowMs = now.getTime()
  const reportsDir = join(resolve(store.root), 'reports')
  const result: PruneTestReportsResult = { removed: [], warnings: [] }
  const dirInfo = await lstatIfPresent(reportsDir)
  if (!dirInfo || dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) return result
  let entries
  try {
    entries = await readdir(reportsDir, { withFileTypes: true })
  } catch (error) {
    result.warnings.push(
      `Could not read the reports directory for pruning: ${sentence(errorMessage(error))}`
    )
    return result
  }
  entries.sort((left, right) => left.name.localeCompare(right.name))
  const recognized: Array<{ runId: string; reportDir: string; createdMs: number }> = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue
    const runId = entry.name
    if (!isSafeBundleRunId(runId)) continue
    const reportDir = join(reportsDir, runId)
    const jsonPath = join(reportDir, REPORT_JSON_NAME)
    let info: Stats | null
    try {
      info = await lstatIfPresent(jsonPath)
    } catch (error) {
      result.warnings.push(
        `Could not inspect report "${runId}" report.json for pruning: ${sentence(errorMessage(error))}`
      )
      continue
    }
    if (
      !info ||
      info.isSymbolicLink() ||
      !info.isFile() ||
      info.size > MAX_REPORT_JSON_COMPACT_BYTES
    ) {
      continue
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(await readFile(jsonPath, 'utf8')) as unknown
    } catch {
      continue
    }
    const classified = classifyReportManifest(parsed, `reports/${runId}/${REPORT_JSON_NAME}`)
    if (
      classified.kind === null ||
      classified.manifest === null ||
      !isPrunableReportKind(classified.kind) ||
      classified.manifest.runId !== runId
    ) {
      continue
    }
    const createdMs = Date.parse(classified.manifest.createdAt)
    recognized.push({
      runId,
      reportDir,
      createdMs: Number.isNaN(createdMs) ? 0 : createdMs
    })
  }
  recognized.sort(
    (left, right) => right.createdMs - left.createdMs || left.runId.localeCompare(right.runId)
  )
  const cutoff = nowMs - maxAgeDays * 24 * 60 * 60 * 1000
  for (const [index, report] of recognized.entries()) {
    const tooOld = report.createdMs < cutoff
    const beyondCount = index >= maxCount
    if (!tooOld && !beyondCount) continue
    if (!lexicalInside(reportsDir, report.reportDir)) continue
    let info: Stats | null
    try {
      info = await lstatIfPresent(report.reportDir)
    } catch (error) {
      result.warnings.push(
        `Could not inspect report "${report.runId}" for pruning: ${sentence(errorMessage(error))}`
      )
      continue
    }
    if (!info || info.isSymbolicLink() || !info.isDirectory()) continue
    if (!(await realInside(reportsDir, report.reportDir))) {
      result.warnings.push(
        `Report "${report.runId}" resolves outside the reports directory and was not pruned.`
      )
      continue
    }
    try {
      await rm(report.reportDir, { recursive: true, force: true })
      result.removed.push(report.runId)
    } catch (error) {
      result.warnings.push(
        `Could not prune report "${report.runId}": ${sentence(errorMessage(error))}`
      )
    }
  }
  return result
}
