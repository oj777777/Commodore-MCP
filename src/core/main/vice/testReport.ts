// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import type { Stats } from 'node:fs'
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile
} from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { PNG } from 'pngjs'
import type { ArtifactStore } from './artifacts'
import type { BuildIdentity, MachineId } from '../../shared/types'

export const TEST_REPORT_SCHEMA_VERSION = 1

export const DEFAULT_MAX_ARTIFACT_BYTES = 25 * 1024 * 1024
export const MAX_MAX_ARTIFACT_BYTES = 100 * 1024 * 1024
export const MAX_REPORT_RESULTS = 500
export const MAX_REPORT_TITLE_LENGTH = 300
export const MAX_REPORT_NAME_LENGTH = 300
export const MAX_REPORT_SUMMARY_LENGTH = 2000
export const MAX_REPORT_DETAILS_BYTES = 64 * 1024
export const MAX_REPORT_WARNINGS = 100
export const MAX_REPORT_EVIDENCE_REFS = 100
export const MAX_EVIDENCE_IMAGE_BYTES = 16 * 1024 * 1024
export const MAX_REPORT_JSON_BYTES = 2 * 1024 * 1024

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
  runId: string
  title: string
  createdAt: string
  serverVersion: string
  build: {
    primary: ReportBuildIdentity | null
    list: ReportBuildIdentity[]
  }
  machine: MachineId
  videoStandard: ReportVideoStandard
  results: TestReportResultEntry[]
  summary: TestReportSummary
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
  runId: string
  title: string
  createdAt: string
  serverVersion: string
  machine: string
  videoStandard: string
  summary: TestReportSummary
  reportDir: string
  reportHtmlPath: string
  reportJsonPath: string
  assetsDir: string
}

export interface ListTestReportsResult {
  reports: StoredTestReportSummary[]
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
  const copy: Record<string, unknown> = {}
  for (const field of BUILD_FIELDS) {
    const entry = value[field]
    if (entry === undefined) continue
    if (field === 'schemaVersion') {
      if (entry !== 1) continue
    } else if (typeof entry !== 'string' && typeof entry !== 'number') {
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

function buildKey(build: ReportBuildIdentity): string {
  return `${build.buildId}|${typeof build.prgSha256 === 'string' ? build.prgSha256 : ''}`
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
  if (depth > 5) return
  if (Array.isArray(value)) {
    for (const entry of value.slice(0, 200)) collectEvidenceFromGeneric(entry, refs, depth + 1)
    return
  }
  if (!isRecord(value)) return
  for (const [key, entry] of Object.entries(value)) {
    if (
      ['__mcpImage', '__mcpImages', 'screenshot', 'screenshots', 'diffs', 'traces'].includes(key)
    ) {
      if (key === 'screenshot' && typeof entry === 'string' && entry.startsWith('data:')) continue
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
    if (key === 'evidence' || key === 'captures' || key === 'screenshots' || key === 'diffs') {
      collectEvidenceFromGeneric(entry, refs, depth + 1)
      continue
    }
    if (isRecord(entry)) collectEvidenceFromGeneric(entry, refs, depth + 1)
  }
}

function normalizeProgressResult(
  tool: string,
  value: unknown
): {
  ok: boolean
  summary: string
  evidenceRefs: string[]
  details?: Record<string, unknown>
} {
  const record = isRecord(value) ? value : {}
  const refs: string[] = []
  let ok: boolean
  let summary: string
  let details: Record<string, unknown> | undefined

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
      summary =
        action === 'verify'
          ? `Replay verified ${checked} checkpoint${checked === 1 ? '' : 's'}, ${mismatches} mismatch${mismatches === 1 ? '' : 'es'}.`
          : `Replay ${action} ${ok ? 'succeeded' : 'failed'}.`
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
    ...(details !== undefined ? { details: fitDetails(details) } : {})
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
    this.title = options.title
    this.now = options.now ?? (() => new Date())
    this.startedAt = this.now().toISOString()
    this.includeImages = options.includeImages ?? true
    this.maxArtifactBytes = Math.min(
      Math.max(options.maxArtifactBytes ?? DEFAULT_MAX_ARTIFACT_BYTES, 0),
      MAX_MAX_ARTIFACT_BYTES
    )
  }

  private append(entry: TestReportResultEntry): void {
    if (this.results.length >= MAX_REPORT_RESULTS) {
      const warning = `Result limit of ${MAX_REPORT_RESULTS} was reached; further tool results were not recorded.`
      if (!this.warnings.includes(warning)) this.warnings.push(warning)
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
          this.append(
            makeEntry(
              tool,
              this.now().toISOString(),
              extractBuild(value),
              true,
              'Batch execution completed with no collected child results.'
            )
          )
          return
        }
        for (const step of value.steps) {
          if (!isRecord(step) || typeof step.tool !== 'string') continue
          const childTool = step.tool
          if (childTool === 'batch_execute' || childTool === 'test_report') continue
          if (!COLLECTED_REPORT_TOOLS.has(childTool)) continue
          const childResult = step.result
          const childAction = actionOf(undefined, childResult)
          if (!isCollectedAction(childTool, childAction)) continue
          if (step.ok === false || childResult === undefined) {
            const message =
              typeof step.error === 'string' && step.error.length > 0
                ? step.error
                : `Batch step ${childTool} failed.`
            this.append(
              makeEntry(childTool, this.now().toISOString(), null, false, sentence(message))
            )
            continue
          }
          const normalized = normalizeProgressResult(childTool, childResult)
          this.append(
            makeEntry(
              childTool,
              this.now().toISOString(),
              extractBuild(childResult),
              normalized.ok,
              normalized.summary,
              extractWarnings(childResult),
              normalized.evidenceRefs,
              normalized.details
            )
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
          extractWarnings(value),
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
    title: title.slice(0, MAX_REPORT_TITLE_LENGTH),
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
  const summary =
    raw.summary === undefined ? (raw.ok ? `${tool} passed.` : `${tool} failed.`) : raw.summary
  if (typeof summary !== 'string' || summary.length > MAX_REPORT_SUMMARY_LENGTH) {
    throw new Error(
      `${label}.summary must be a string of at most ${MAX_REPORT_SUMMARY_LENGTH} characters.`
    )
  }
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
  return makeEntry(tool, timestamp, build, raw.ok, summary, warnings, evidenceRefs, details)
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
  const builds: ReportBuildIdentity[] = []
  const seenBuilds = new Set<string>()
  const addBuild = (build: ReportBuildIdentity | null): void => {
    if (!build) return
    const key = buildKey(build)
    if (seenBuilds.has(key)) return
    seenBuilds.add(key)
    builds.push(build)
  }
  addBuild(primary)
  for (const result of results) addBuild(result.build)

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
  const manifest: TestReportManifest = {
    schemaVersion: TEST_REPORT_SCHEMA_VERSION,
    runId,
    title: options.title,
    createdAt: options.createdAt,
    serverVersion: options.serverVersion,
    build: { primary, list: builds },
    machine: options.machine,
    videoStandard: options.videoStandard,
    results,
    summary: summarizeCounts(results),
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
  parts.push('<html lang="en">')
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
    `<p class="meta">Primary build: <code>${e(manifest.build.primary?.buildId ?? 'none')}</code> | PRG SHA-256: <code>${e(manifest.build.primary?.prgSha256 ?? 'none')}</code></p>`
  )
  parts.push(renderBuildTable(manifest.build.list))
  if (manifest.artifacts.warnings.length > 0) {
    parts.push('<h3>Report warnings</h3><ul class="warnings">')
    for (const warning of manifest.artifacts.warnings) {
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

async function ensureSafeArtifactDirectory(
  root: string,
  directory: string,
  label: string
): Promise<void> {
  const rootResolved = resolve(root)
  const target = resolve(directory)
  if (!lexicalInside(rootResolved, target)) {
    throw new Error(`${label} is outside the artifact root.`)
  }
  const rel = relative(rootResolved, target)
  let current = rootResolved
  for (const part of rel.split(sep).filter((entry) => entry.length > 0)) {
    current = join(current, part)
    const existing = await lstatIfPresent(current)
    if (!existing) {
      try {
        await mkdir(current, { mode: 0o700 })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
      await chmod(current, 0o700).catch(() => undefined)
    } else {
      if (existing.isSymbolicLink()) {
        throw new Error(`${label} uses a symlink in its path, which is not allowed.`)
      }
      if (!existing.isDirectory()) {
        throw new Error(`${label} has a parent that is not a directory.`)
      }
    }
  }
  if (!(await realInside(rootResolved, target))) {
    throw new Error(`${label} resolves outside the artifact root.`)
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
  const root = resolve(store.root)
  const reportsDir = join(root, 'reports')
  try {
    await ensureSafeArtifactDirectory(root, reportsDir, 'Artifact reports directory')
  } catch (error) {
    throw new Error(sentence(errorMessage(error)), { cause: error })
  }
  const reportDir = join(reportsDir, runId)
  if (!lexicalInside(reportsDir, reportDir)) {
    throw new Error('Test report directory is outside the reports directory.')
  }
  if (await lstatIfPresent(reportDir)) {
    throw new Error(`Test report "${runId}" already exists in the artifact reports directory.`)
  }
  const assetNames = validatePreparedAssetNames(prepared.assets)
  const temporary = join(reportsDir, `.tmp-${runId}-${randomUUID()}`)
  await mkdir(temporary, { mode: 0o700 })
  await chmod(temporary, 0o700).catch(() => undefined)
  try {
    const assetsDir = join(temporary, REPORT_ASSETS_DIR)
    await mkdir(assetsDir, { mode: 0o700 })
    await chmod(assetsDir, 0o700).catch(() => undefined)
    for (const [assetIndex, asset] of prepared.assets.entries()) {
      const assetName = assetNames[assetIndex]
      await writeFile(join(assetsDir, assetName), asset.data, { mode: 0o600 })
      await chmod(join(assetsDir, assetName), 0o600).catch(() => undefined)
    }
    await writeFile(join(temporary, REPORT_HTML_NAME), Buffer.from(prepared.html, 'utf8'), {
      mode: 0o600
    })
    await writeFile(join(temporary, REPORT_JSON_NAME), Buffer.from(prepared.json, 'utf8'), {
      mode: 0o600
    })
    await chmod(join(temporary, REPORT_HTML_NAME), 0o600).catch(() => undefined)
    await chmod(join(temporary, REPORT_JSON_NAME), 0o600).catch(() => undefined)
    if (await lstatIfPresent(reportDir)) {
      throw new Error(`Test report "${runId}" already exists in the artifact reports directory.`)
    }
    await rename(temporary, reportDir)
    await chmod(reportDir, 0o700).catch(() => undefined)
  } catch (error) {
    await rm(temporary, { recursive: true, force: true }).catch(() => undefined)
    if (error instanceof Error && /already exists|safe flat|duplicated/.test(error.message)) {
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

async function ensureSafeProjectDirectory(
  projectDir: string,
  target: string,
  label: string,
  requireExistingDirectory: boolean
): Promise<void> {
  const root = resolve(projectDir)
  const targetPath = resolve(target)
  if (!lexicalInside(root, targetPath)) {
    throw new Error(`Test report export path "${label}" is outside the project directory.`)
  }
  const existingTarget = await lstatIfPresent(targetPath)
  if (existingTarget) {
    if (existingTarget.isSymbolicLink()) {
      throw new Error(`Test report export path "${label}" is a symlink, which is not allowed.`)
    }
    if (!existingTarget.isDirectory()) {
      throw new Error(`Test report export path "${label}" exists but is not a directory.`)
    }
  } else if (requireExistingDirectory) {
    throw new Error(`Test report export path "${label}" does not exist.`)
  }
  const rel = relative(root, targetPath)
  if (rel.length > 0) {
    let current = root
    for (const part of rel.split(sep)) {
      current = join(current, part)
      const info = await lstatIfPresent(current)
      if (!info) break
      if (info.isSymbolicLink()) {
        throw new Error(
          `Test report export path "${label}" uses a symlink in its parent directory, which is not allowed.`
        )
      }
      if (!info.isDirectory()) {
        throw new Error(`Test report export path "${label}" has a parent that is not a directory.`)
      }
    }
  }
  const rootReal = await realpath(root)
  let nearest = targetPath
  while (!(await lstatIfPresent(nearest))) {
    const parent = dirname(nearest)
    if (parent === nearest) break
    nearest = parent
  }
  const nearestReal = await realpath(nearest)
  const realRel = relative(rootReal, nearestReal)
  if (realRel === '..' || realRel.startsWith(`..${sep}`) || isAbsolute(realRel)) {
    throw new Error(`Test report export path "${label}" resolves outside the project directory.`)
  }
}

async function preflightReportFile(
  projectDir: string,
  filePath: string,
  label: string
): Promise<void> {
  await ensureSafeProjectDirectory(projectDir, dirname(filePath), label, true)
  const existing = await lstatIfPresent(filePath)
  if (!existing) return
  if (existing.isSymbolicLink()) {
    throw new Error(`Test report export path "${label}" is a symlink, which is not allowed.`)
  }
  if (!existing.isFile()) {
    throw new Error(`Test report export path "${label}" exists but is not a regular file.`)
  }
  if (!(await realInside(resolve(projectDir), filePath))) {
    throw new Error(`Test report export path "${label}" resolves outside the project directory.`)
  }
}

export async function preflightReportExport(
  target: string,
  projectDir: string,
  label = target,
  prepared?: Pick<PreparedTestReport, 'assets'>
): Promise<void> {
  const assetNames = prepared === undefined ? [] : validatePreparedAssetNames(prepared.assets)
  await ensureSafeProjectDirectory(projectDir, target, label, false)
  const targetPath = resolve(target)
  const existing = await lstatIfPresent(targetPath)
  if (!existing) return
  for (const name of [REPORT_HTML_NAME, REPORT_JSON_NAME]) {
    await preflightReportFile(projectDir, join(targetPath, name), `${label}/${name}`)
  }
  const assetsDir = join(targetPath, REPORT_ASSETS_DIR)
  const assetsInfo = await lstatIfPresent(assetsDir)
  if (assetsInfo) {
    if (assetsInfo.isSymbolicLink()) {
      throw new Error(
        `Test report export path "${label}/${REPORT_ASSETS_DIR}" is a symlink, which is not allowed.`
      )
    }
    if (!assetsInfo.isDirectory()) {
      throw new Error(
        `Test report export path "${label}/${REPORT_ASSETS_DIR}" exists but is not a directory.`
      )
    }
    if (!(await realInside(resolve(projectDir), assetsDir))) {
      throw new Error(
        `Test report export path "${label}/${REPORT_ASSETS_DIR}" resolves outside the project directory.`
      )
    }
    for (const name of assetNames) {
      await preflightReportFile(
        projectDir,
        join(assetsDir, name),
        `${label}/${REPORT_ASSETS_DIR}/${name}`
      )
    }
  }
}

async function createSafeProjectDirectory(
  projectDir: string,
  target: string,
  label: string
): Promise<void> {
  await ensureSafeProjectDirectory(projectDir, target, label, false)
  const root = resolve(projectDir)
  const targetPath = resolve(target)
  const rel = relative(root, targetPath)
  let current = root
  for (const part of rel.split(sep).filter((entry) => entry.length > 0)) {
    current = join(current, part)
    const existing = await lstatIfPresent(current)
    if (!existing) {
      try {
        await mkdir(current, { mode: 0o700 })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
      await chmod(current, 0o700).catch(() => undefined)
    }
  }
}

interface PlannedReportExportFile {
  type: 'asset' | 'json' | 'html'
  relativePath: string
  path: string
  data: Buffer
}

function planReportExportFiles(
  targetPath: string,
  prepared: PreparedTestReport
): {
  htmlPath: string
  jsonPath: string
  assetsDir: string
  files: PlannedReportExportFile[]
} {
  const assetNames = validatePreparedAssetNames(prepared.assets)
  const htmlPath = join(targetPath, REPORT_HTML_NAME)
  const jsonPath = join(targetPath, REPORT_JSON_NAME)
  const assetsDir = join(targetPath, REPORT_ASSETS_DIR)
  return {
    htmlPath,
    jsonPath,
    assetsDir,
    files: [
      {
        type: 'html',
        relativePath: REPORT_HTML_NAME,
        path: htmlPath,
        data: Buffer.from(prepared.html, 'utf8')
      },
      {
        type: 'json',
        relativePath: REPORT_JSON_NAME,
        path: jsonPath,
        data: Buffer.from(prepared.json, 'utf8')
      },
      ...prepared.assets.map((asset, index) => ({
        type: 'asset' as const,
        relativePath: `${REPORT_ASSETS_DIR}/${assetNames[index]}`,
        path: join(assetsDir, assetNames[index]),
        data: asset.data
      }))
    ]
  }
}

export async function writeReportExport(
  projectDir: string,
  target: string,
  label: string,
  prepared: PreparedTestReport
): Promise<void> {
  const targetPath = resolve(target)
  const planned = planReportExportFiles(targetPath, prepared)
  await preflightReportExport(targetPath, projectDir, label, prepared)
  await createSafeProjectDirectory(projectDir, targetPath, label)
  await createSafeProjectDirectory(projectDir, planned.assetsDir, `${label}/${REPORT_ASSETS_DIR}`)
  await preflightReportExport(targetPath, projectDir, label, prepared)

  const staged: Array<{
    temporary: string
    path: string
    label: string
    type: PlannedReportExportFile['type']
  }> = []
  try {
    for (const file of planned.files) {
      const fileLabel = `${label}/${file.relativePath}`
      await preflightReportFile(projectDir, file.path, fileLabel)
      const temporary = join(dirname(file.path), `.${basename(file.path)}.tmp-${randomUUID()}`)
      staged.push({ temporary, path: file.path, label: fileLabel, type: file.type })
      await writeFile(temporary, file.data, { mode: 0o600, flag: 'wx' })
      await chmod(temporary, 0o600).catch(() => undefined)
    }
    const commitRank = { asset: 0, json: 1, html: 2 } as const
    const commitOrder = [...staged].sort(
      (left, right) => commitRank[left.type] - commitRank[right.type]
    )
    for (const entry of commitOrder) {
      await preflightReportFile(projectDir, entry.path, entry.label)
      await rename(entry.temporary, entry.path)
      await chmod(entry.path, 0o600).catch(() => undefined)
    }
  } catch (error) {
    await Promise.all(
      staged.map((entry) => rm(entry.temporary, { force: true }).catch(() => undefined))
    )
    throw error
  }
}

function validateStoredSummary(value: unknown): TestReportSummary | null {
  if (!isRecord(value)) return null
  const keys = ['total', 'pass', 'fail', 'warn'] as const
  const summary: Record<string, number> = {}
  for (const key of keys) {
    const entry = value[key]
    if (typeof entry !== 'number' || !Number.isInteger(entry) || entry < 0) return null
    summary[key] = entry
  }
  return summary as unknown as TestReportSummary
}

export async function listTestReports(
  store: Pick<ArtifactStore, 'root'>
): Promise<ListTestReportsResult> {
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
    if (!SAFE_RUN_ID.test(runId)) {
      warnings.push(`Report directory "${runId}" has an unsafe name and was skipped.`)
      continue
    }
    const reportDir = join(reportsDir, runId)
    const jsonPath = join(reportDir, REPORT_JSON_NAME)
    const jsonInfo = await lstatIfPresent(jsonPath).catch(() => null)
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
    if (jsonInfo.size > MAX_REPORT_JSON_BYTES) {
      warnings.push(`Report "${runId}" report.json is too large and was skipped.`)
      continue
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(await readFile(jsonPath, 'utf8')) as unknown
    } catch {
      warnings.push(`Report "${runId}" has invalid JSON in report.json and was skipped.`)
      continue
    }
    if (
      !isRecord(parsed) ||
      parsed.schemaVersion !== TEST_REPORT_SCHEMA_VERSION ||
      parsed.runId !== runId
    ) {
      warnings.push(`Report "${runId}" has an unsupported report.json and was skipped.`)
      continue
    }
    const summary = validateStoredSummary(parsed.summary)
    if (
      summary === null ||
      typeof parsed.title !== 'string' ||
      typeof parsed.createdAt !== 'string' ||
      typeof parsed.serverVersion !== 'string' ||
      typeof parsed.machine !== 'string' ||
      typeof parsed.videoStandard !== 'string'
    ) {
      warnings.push(`Report "${runId}" has a malformed manifest and was skipped.`)
      continue
    }
    const htmlPath = join(reportDir, REPORT_HTML_NAME)
    const htmlInfo = await lstatIfPresent(htmlPath).catch(() => null)
    if (!htmlInfo) {
      warnings.push(`Report "${runId}" is missing report.html.`)
    } else if (htmlInfo.isSymbolicLink() || !htmlInfo.isFile()) {
      warnings.push(`Report "${runId}" report.html is not a regular file.`)
    }
    const assetsDir = join(reportDir, REPORT_ASSETS_DIR)
    const assetsInfo = await lstatIfPresent(assetsDir).catch(() => null)
    if (assetsInfo && (assetsInfo.isSymbolicLink() || !assetsInfo.isDirectory())) {
      warnings.push(`Report "${runId}" assets path is not a regular directory.`)
    }
    reports.push({
      id: `reports/${runId}`,
      runId,
      title: parsed.title.slice(0, MAX_REPORT_TITLE_LENGTH),
      createdAt: parsed.createdAt.slice(0, 64),
      serverVersion: parsed.serverVersion.slice(0, 64),
      machine: parsed.machine.slice(0, 64),
      videoStandard: parsed.videoStandard.slice(0, 64),
      summary,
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
    if (!SAFE_RUN_ID.test(runId)) continue
    const reportDir = join(reportsDir, runId)
    const jsonPath = join(reportDir, REPORT_JSON_NAME)
    const info = await lstatIfPresent(jsonPath).catch(() => null)
    if (!info || info.isSymbolicLink() || !info.isFile() || info.size > MAX_REPORT_JSON_BYTES) {
      continue
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(await readFile(jsonPath, 'utf8')) as unknown
    } catch {
      continue
    }
    if (
      !isRecord(parsed) ||
      parsed.schemaVersion !== TEST_REPORT_SCHEMA_VERSION ||
      parsed.runId !== runId ||
      !isRecord(parsed.artifacts) ||
      parsed.artifacts.html !== `reports/${runId}/${REPORT_HTML_NAME}` ||
      parsed.artifacts.json !== `reports/${runId}/${REPORT_JSON_NAME}`
    ) {
      continue
    }
    const createdMs = typeof parsed.createdAt === 'string' ? Date.parse(parsed.createdAt) : NaN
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
    const info = await lstatIfPresent(report.reportDir).catch(() => null)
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
