// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, readFile, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import type { ToolPermission } from '../../core/shared/ai'
import type { BuildIdentity, BuildResult, MachineId } from '../../core/shared/types'
import type { ArtifactStore } from '../../core/main/vice/artifacts'
import {
  recordSidAudioFromPrg,
  type AudioDeps,
  type SidPrgAudioOptions
} from '../../core/main/vice/audio'
import { readBuildManifest, verifyBuildArtifact } from '../../core/main/vice/buildStore'
import {
  createWallDeadline,
  isRunAbortedError,
  type WallDeadline
} from '../../core/main/vice/cancellation'
import { findViceBinary } from '../../core/main/vice/discovery'
import { machineProfile } from '../../core/main/vice/machineProfiles'
import {
  preflightProjectPath,
  writeProjectExportGroup,
  type ExportedFileResult
} from '../../core/main/vice/projectExport'
import {
  deterministicReportHash,
  generateRunId,
  writeFlatReportBundle,
  type ReportManifestCore,
  type ReportStatus
} from '../../core/main/vice/reportManifest'
import {
  DEFAULT_SID_COMPARE_RULES,
  SID_COMPARE_MODELS,
  analyzeSidCompareAudio,
  captureSidModelTrace,
  compareSidModels,
  deleteSidBaseline,
  listSidBaselines,
  loadSidBaselineForCompare,
  loadSidBaselineManifest,
  resolveSidCompareRequestWithBaseline,
  saveSidBaseline,
  validateSidCompareRequest,
  validateSidSamplingForStandard,
  type NormalizedSidCompareRequest,
  type SidAudioMetrics,
  type SidCaptureInput,
  type SidCaptureResult,
  type SidCompareActionDeps,
  type SidCompareManifest,
  type SidCompareModel,
  type SidRisks,
  type SidSampleMode,
  type SidVoiceSelection
} from '../../core/main/vice/sidCompare'
import { DEFAULT_REPORT_COMPACT_CAP_BYTES } from '../../core/main/vice/scalePrimitives'
import { spawnVice as spawnViceProcess } from '../../core/main/vice/spawn'
import { ViceClient } from '../../core/main/vice/client'
import type { McpSession } from '../session'
import { SERVER_VERSION } from '../version'
import type { McpToolDef } from './types'

const MIN_FRAMES = 1
const MAX_FRAMES = 1800
const MIN_SAMPLE_EVERY = 1
const MAX_SAMPLE_EVERY = 600
const MIN_EVENTS = 1
const MAX_EVENTS = 50000
const MIN_TIMEOUT_MS = 1000
const MAX_TIMEOUT_MS = 300000
const DEFAULT_TIMEOUT_MS = 120000
const DEFAULT_FRAMES = 300
const DEFAULT_MAX_WRITE_EVENTS = 20000
const MAX_REPORT_NAME_LENGTH = 80
const MAX_PATH_LENGTH = 4096
const RAW_ARGS = new WeakMap<object, Record<string, unknown>>()

const tolerancesSchema = z
  .object({
    timingFrames: z.number().finite().min(0).max(1800).optional(),
    timingLines: z.number().finite().min(0).max(312).optional(),
    timingCycles: z.number().finite().min(0).max(65535).optional(),
    frequencyRegister: z.number().finite().min(0).max(4095).optional(),
    pulseRegister: z.number().finite().min(0).max(4095).optional(),
    volumeSteps: z.number().finite().min(0).max(15).optional(),
    adsrIndexes: z.number().finite().min(0).max(15).optional(),
    cutoffRegister: z.number().finite().min(0).max(2047).optional(),
    audioDurationSeconds: z.number().finite().min(0).max(5).optional(),
    audioRmsDb: z.number().finite().min(0).max(60).optional(),
    audioPeakDb: z.number().finite().min(0).max(60).optional()
  })
  .strict()

const rulesSchema = z
  .object({
    noCombinedWaveforms: z.boolean().optional(),
    forbidFilter: z.boolean().optional(),
    requireRegisterTimingExact: z.boolean().optional()
  })
  .strict()

const modelSchema = z.enum(['6581', '8580', '8580-digiboost'])
const voicesSchema = z.union([z.literal(1), z.literal(2), z.literal(3), z.literal('all')])

const sidCompareArgsSchema = z
  .object({
    action: z.enum(['compare', 'save_baseline', 'list', 'delete']).default('compare'),
    name: z.string().min(1).max(MAX_REPORT_NAME_LENGTH).optional(),
    baseline: z.string().min(1).max(MAX_REPORT_NAME_LENGTH).optional(),
    source: z.enum(['last_build', 'running', 'build_id']).optional(),
    buildId: z.string().min(1).max(128).optional(),
    models: z.array(modelSchema).min(1).max(3).optional(),
    frames: z.number().int().min(MIN_FRAMES).max(MAX_FRAMES).optional(),
    traceMode: z.enum(['writes', 'samples']).optional(),
    sampleMode: z.enum(['frame', 'line']).optional(),
    sampleEvery: z.number().int().min(MIN_SAMPLE_EVERY).max(MAX_SAMPLE_EVERY).optional(),
    voices: voicesSchema.optional(),
    detectInterruptions: z.boolean().optional(),
    maxEvents: z.number().int().min(MIN_EVENTS).max(MAX_EVENTS).optional(),
    maxWriteEvents: z.number().int().min(MIN_EVENTS).max(MAX_EVENTS).optional(),
    includeAudio: z.boolean().optional(),
    timeoutMs: z.number().int().min(MIN_TIMEOUT_MS).max(MAX_TIMEOUT_MS).optional(),
    includeReport: z.boolean().optional(),
    exportPath: z.string().min(1).max(MAX_PATH_LENGTH).optional(),
    audioExportDir: z.string().min(1).max(MAX_PATH_LENGTH).optional(),
    overwrite: z.boolean().optional(),
    force: z.boolean().optional(),
    tolerances: tolerancesSchema.optional(),
    rules: rulesSchema.optional(),
    allowViceVersionMismatch: z.boolean().optional()
  })
  .strict()

export type SidCompareArgs = z.infer<typeof sidCompareArgsSchema>

/** Injection seams so tool tests never spawn a real VICE child. */
export interface SidCompareToolDeps {
  captureTrace?: SidCompareActionDeps['captureTrace']
  recordAudio?: SidCompareActionDeps['recordAudio']
  spawnVice?: SidCompareActionDeps['spawnVice']
  connect?: SidCompareActionDeps['connect']
  viceVersion?: SidCompareActionDeps['viceVersion']
  now?: () => Date
  wallClock?: () => number
  newId?: () => string
  cleanupGraceMs?: number
  overallTimeoutMs?: number
  compactCapBytes?: number
}

interface CandidateSource {
  identity: BuildIdentity
  prgPath: string
  labels: Record<string, number>
  runAddress: number
}

interface WavArtifactRef {
  path: string
  sha256: string
  bytes: number
}

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function sentence(message: string): string {
  const trimmed = message.trim()
  if (trimmed === '') return 'The operation failed.'
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function permissionSet(session: McpSession): ReadonlySet<ToolPermission> {
  const direct = (session as unknown as { permissions?: ReadonlySet<ToolPermission> }).permissions
  if (direct !== undefined) return direct
  const permissions = new Set<ToolPermission>()
  for (const permission of ['read', 'write', 'emulator-control', 'emulator-write'] as const) {
    if (session.allows(permission)) permissions.add(permission)
  }
  return permissions
}

function currentVideoStandard(session: McpSession): 'PAL' | 'NTSC' {
  const candidate = session as unknown as {
    videoStandard?: 'PAL' | 'NTSC'
    control?: { videoStandard?: 'PAL' | 'NTSC' }
  }
  const value = candidate.control?.videoStandard ?? candidate.videoStandard ?? 'PAL'
  return value === 'NTSC' ? 'NTSC' : 'PAL'
}

function assertPermission(
  permissions: ReadonlySet<ToolPermission>,
  permission: ToolPermission,
  action: string
): void {
  if (permissions.has(permission)) return
  const suffix =
    permission === 'emulator-control'
      ? ' requires the emulator-control permission; start the server with --emulator-control or --agent.'
      : permission === 'emulator-write'
        ? ' requires the emulator-write permission; start the server with --full or --agent.'
        : ' requires the write permission; start the server with --project-write.'
  throw new Error(`SID compare ${action}${suffix}`)
}

function emptyRisks(): SidRisks {
  return {
    combinedWaveforms: [],
    filter: { active: false, mode: null, routing: null, cutoffCodes: [] },
    ringSync: [],
    testBit: [],
    pulseExtremes: [],
    voiceOwnership: { inferred: true, transitions: [], possibleFifoRisks: [] }
  }
}

function serializeTraceDocument(input: {
  model: string
  traceMode: string
  frames: number
  complete: boolean
  events: SidCaptureResult['events']
  interruptions: unknown[]
  risks: SidRisks
}): Buffer {
  const document = {
    schemaVersion: 1,
    kind: 'sid_compare_trace',
    model: input.model,
    traceMode: input.traceMode,
    frames: input.frames,
    complete: input.complete,
    eventCount: input.events.length,
    events: input.events,
    interruptions: input.interruptions,
    risks: input.risks
  }
  return Buffer.from(`${JSON.stringify(document, null, 2)}\n`, 'utf8')
}

function syntheticCapture(
  model: SidCompareModel,
  manifest: SidCompareManifest,
  request: NormalizedSidCompareRequest,
  code: 'failed' | 'timeout' | 'cancelled',
  message: string
): SidCaptureResult {
  const stored = manifest.models[model]
  const risks = emptyRisks()
  const traceBytes = serializeTraceDocument({
    model,
    traceMode: request.traceMode,
    frames: manifest.frames,
    complete: false,
    events: [],
    interruptions: [],
    risks
  })
  return {
    model,
    sidModelRaw: stored?.sidModelRaw ?? SID_COMPARE_MODELS.indexOf(model),
    sidEngine: stored?.sidEngine ?? 1,
    resid: null,
    traceMode: request.traceMode,
    complete: false,
    eventCount: 0,
    events: [],
    interruptions: [],
    risks,
    trace: {
      mode: request.traceMode,
      path: null,
      sha256: sha256Hex(traceBytes),
      bytes: traceBytes.length,
      eventCount: 0,
      complete: false
    },
    audio: null,
    artifacts: { trace: null, wav: null },
    error: { code, message }
  }
}

function baselineCaptureFor(
  model: SidCompareModel,
  manifest: SidCompareManifest,
  loaded: Awaited<ReturnType<typeof loadSidBaselineForCompare>>,
  includeAudio: boolean
): SidCaptureResult {
  const entry = manifest.models[model]!
  const loadedModel = loaded.models[model]!
  return {
    model,
    sidModelRaw: entry.sidModelRaw,
    sidEngine: entry.sidEngine,
    resid: entry.resid,
    traceMode: manifest.traceMode,
    complete: entry.trace.complete,
    eventCount: entry.trace.eventCount,
    events: loadedModel.trace.events,
    interruptions: loadedModel.trace.interruptions,
    risks: loadedModel.trace.risks,
    trace: {
      mode: manifest.traceMode,
      path: entry.trace.path,
      sha256: entry.trace.sha256,
      bytes: entry.trace.bytes,
      eventCount: entry.trace.eventCount,
      complete: entry.trace.complete
    },
    audio: includeAudio ? (loadedModel.audio?.metrics ?? null) : null,
    artifacts: {
      trace: {
        path: entry.trace.path,
        sha256: entry.trace.sha256,
        bytes: entry.trace.bytes
      },
      wav:
        entry.audio !== null
          ? { path: entry.audio.path, sha256: entry.audio.sha256, bytes: entry.audio.bytes }
          : null
    },
    error: null
  }
}

function validateToolRequest(rawArgs: Record<string, unknown>): NormalizedSidCompareRequest {
  const action = rawArgs.action ?? 'compare'
  if (action === 'compare' && rawArgs.rules === undefined) {
    const validated = validateSidCompareRequest({
      ...rawArgs,
      rules: { ...DEFAULT_SID_COMPARE_RULES, requireRegisterTimingExact: false }
    })
    return { ...validated, rules: { ...DEFAULT_SID_COMPARE_RULES } }
  }
  return validateSidCompareRequest(rawArgs)
}

function assertDistinctExportTargets(
  exportRelative: string | undefined,
  audioExportRelatives: Record<string, string>,
  selectedModels: readonly SidCompareModel[]
): void {
  const planned: Array<{ path: string; label: string }> = []
  if (exportRelative !== undefined) planned.push({ path: exportRelative, label: 'report export' })
  for (const model of selectedModels) {
    const relative = audioExportRelatives[model]
    if (relative !== undefined) planned.push({ path: relative, label: `candidate-${model}.wav` })
  }
  const seen = new Set<string>()
  for (const entry of planned) {
    if (seen.has(entry.path)) {
      throw new Error(`Project export path "${entry.path}" is duplicated.`)
    }
    seen.add(entry.path)
  }
  for (const entry of planned) {
    for (const other of planned) {
      if (entry !== other && other.path.startsWith(`${entry.path}/`)) {
        throw new Error(
          `Project export path "${other.path}" conflicts with file "${entry.path}" used as a directory.`
        )
      }
    }
  }
}

function entryAddressFor(
  identity: BuildIdentity,
  labels: Record<string, number>
): number | undefined {
  if (identity.entryFile.toLowerCase().endsWith('.bas')) return identity.entryAddress
  if (identity.entryAddress !== undefined) return identity.entryAddress
  if (labels.main !== undefined) return labels.main
  const first = Object.keys(labels)[0]
  return first === undefined ? undefined : labels[first]
}

async function resolveCandidateSource(
  request: NormalizedSidCompareRequest,
  deps: SidCompareActionDeps,
  action: string
): Promise<CandidateSource> {
  let identity: BuildIdentity
  if (request.source === 'running') {
    if (!deps.primary?.live || deps.primary.runningBuild === undefined) {
      throw new Error(
        `SID compare ${action} source "running" requires a live primary session with a verified running build identity; call run or start first.`
      )
    }
    identity = deps.primary.runningBuild
  } else if (request.source === 'build_id') {
    if (request.buildId === undefined) {
      throw new Error(`SID compare ${action} source "build_id" requires buildId.`)
    }
    try {
      identity = await readBuildManifest(deps.store, request.buildId)
    } catch (error) {
      throw new Error(sentence(errorMessage(error)), { cause: error })
    }
  } else {
    const build = deps.lastBuild
    const candidate = build?.ok === true ? build.artifacts.build : undefined
    if (candidate === undefined) {
      throw new Error(
        `SID compare ${action} source "last_build" requires a successful last build with a verified build identity; build the project first.`
      )
    }
    identity = candidate
  }
  let verified: { prgPath: string; labels: Record<string, number> }
  try {
    verified = await verifyBuildArtifact(deps.store, identity)
  } catch (error) {
    throw new Error(sentence(errorMessage(error)), { cause: error })
  }
  const runAddress = entryAddressFor(identity, verified.labels)
  if (runAddress === undefined) {
    throw new Error(
      `Could not determine a run address for build "${identity.buildId}"; set an entryAddress or main label.`
    )
  }
  return { identity, prgPath: verified.prgPath, labels: verified.labels, runAddress }
}

function defaultAudioConnect(port: number): Promise<ViceClient> {
  return ViceClient.connect({
    host: '127.0.0.1',
    port,
    timeoutMs: 15000,
    retry: { attempts: 150, delayMs: 100 }
  })
}

function probeViceVersion(machine: MachineId): string {
  const binary = findViceBinary(machine)
  if (!binary) return ''
  try {
    const result = spawnSync(binary, ['--version'], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true
    })
    const text = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
    const match = /VICE\s+(\d+\.\d+)/i.exec(text)
    return match?.[1] ?? ''
  } catch {
    return ''
  }
}

async function resolveViceVersion(deps: SidCompareActionDeps, machine: MachineId): Promise<string> {
  if (typeof deps.viceVersion === 'string') return deps.viceVersion
  if (typeof deps.viceVersion === 'function') return await deps.viceVersion(machine)
  return probeViceVersion(machine)
}

function validateViceVersion(
  baselineVersion: string,
  actualVersion: string,
  allowMismatch: boolean
): string | null {
  const manifestVersion = baselineVersion.trim()
  const actual = actualVersion.trim()
  if (manifestVersion.length === 0) {
    return 'SID compare baseline has no recorded viceVersion; continuing without a version compatibility check.'
  }
  if (actual.length > 0 && manifestVersion === actual) return null
  const actualDescription = actual.length > 0 ? `VICE ${actual}` : 'an unknown (empty) VICE version'
  if (!allowMismatch) {
    throw new Error(
      `SID compare viceVersion mismatch: baseline was saved with VICE ${manifestVersion} but the running VICE is ${actualDescription}; use a baseline saved with the running VICE version or set allowViceVersionMismatch:true to accept the mismatch.`
    )
  }
  return `SID compare viceVersion mismatch: baseline ${manifestVersion}, running ${actualDescription}; continuing because allowViceVersionMismatch is true.`
}

function signalTimeoutReason(signal: AbortSignal): boolean {
  if (!signal.aborted) return false
  const reason: unknown = signal.reason
  if (isRunAbortedError(reason) && reason.cause === 'timeout') return true
  if (reason === 'timeout') return true
  if (reason instanceof Error && /timeout|timed out/i.test(reason.message)) return true
  return false
}

async function lstatIfExists(path: string): Promise<Awaited<ReturnType<typeof lstat>> | null> {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

async function allocateReportRunId(
  store: ArtifactStore,
  reportDate: Date,
  newId: (() => string) | undefined
): Promise<string> {
  const reportsDir = join(resolve(store.root), 'reports')
  const reportsInfo = await lstatIfExists(reportsDir)
  if (reportsInfo) {
    if (reportsInfo.isSymbolicLink() || !reportsInfo.isDirectory()) {
      throw new Error('The reports artifact path uses a symlink or is not a directory.')
    }
  }
  const generate = (): string =>
    generateRunId(
      'sid_compare',
      reportDate,
      newId ?? (() => randomUUID().replaceAll('-', '').slice(0, 8))
    )
  let runId = generate()
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const existing = await lstatIfExists(join(reportsDir, runId))
    if (existing === null) return runId
    if (existing.isSymbolicLink()) {
      throw new Error(`Report bundle "${runId}" is a symlink, which is not allowed.`)
    }
    runId = generate()
  }
  throw new Error(
    `Could not allocate a unique sid_compare report bundle under reports/ for run "${runId}".`
  )
}

interface CaptureAudioSuccess {
  kind: 'success'
  metrics: SidAudioMetrics
  artifact: WavArtifactRef
  bytes: Buffer
}

interface CaptureAudioFailure {
  kind: 'failure'
  code: 'failed' | 'timeout' | 'cancelled'
  message: string
}

async function captureCandidateAudio(input: {
  model: SidCompareModel
  request: NormalizedSidCompareRequest
  candidate: CandidateSource
  manifest: SidCompareManifest
  profileRefreshHz: number
  deps: SidCompareActionDeps
  deadline: WallDeadline
  signal: AbortSignal
}): Promise<CaptureAudioSuccess | CaptureAudioFailure> {
  const { model, request, candidate, manifest, deps, deadline, signal } = input
  if (signal.aborted) {
    const cause = signalTimeoutReason(signal) ? 'timeout' : 'cancelled'
    return {
      kind: 'failure',
      code: cause,
      message:
        cause === 'timeout'
          ? `SID compare audio capture for model "${model}" timed out after ${request.timeoutMs} ms.`
          : 'SID compare was cancelled.'
    }
  }
  if (deadline.expired()) {
    return {
      kind: 'failure',
      code: 'timeout',
      message: `SID compare audio capture for model "${model}" timed out after ${request.timeoutMs} ms.`
    }
  }
  const recordAudio = deps.recordAudio ?? recordSidAudioFromPrg
  const controller = new AbortController()
  let timedOut = false
  let outputPath: string | undefined
  const onAbort = (): void => {
    controller.abort(signal.reason)
  }
  if (signal.aborted) controller.abort(signal.reason)
  else signal.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(
    () => {
      timedOut = true
      controller.abort(new Error('SID compare audio capture timed out.'))
    },
    Math.max(1, Math.ceil(deadline.remainingMs()))
  )
  try {
    const audioDeps: AudioDeps = {
      machine: manifest.machine,
      videoStandard: manifest.videoStandard,
      snapshotPath: '',
      spawnVice: deps.spawnVice ?? spawnViceProcess,
      connect: deps.connect ?? defaultAudioConnect,
      store: deps.store,
      signal: controller.signal
    }
    const audioOptions: SidPrgAudioOptions = {
      prgPath: candidate.prgPath,
      runAddress: candidate.runAddress,
      machine: manifest.machine,
      videoStandard: manifest.videoStandard,
      sidModel: model,
      frames: request.frames
    }
    const result = await recordAudio(audioDeps, audioOptions)
    outputPath = result.path
    const bytes = await readFile(result.path)
    const metrics = analyzeSidCompareAudio(bytes, {
      frames: request.frames,
      refreshHz: input.profileRefreshHz
    })
    metrics.path = result.path
    const artifact = {
      path: result.path,
      sha256: sha256Hex(bytes),
      bytes: bytes.length
    }
    outputPath = undefined
    return { kind: 'success', metrics, artifact, bytes }
  } catch (error) {
    if (outputPath !== undefined) {
      await rm(outputPath, { force: true }).catch(() => undefined)
    }
    if (signal.aborted) {
      const cause = signalTimeoutReason(signal) ? 'timeout' : 'cancelled'
      return {
        kind: 'failure',
        code: cause,
        message:
          cause === 'timeout'
            ? `SID compare audio capture for model "${model}" timed out after ${request.timeoutMs} ms.`
            : 'SID compare was cancelled.'
      }
    }
    if (timedOut || deadline.expired()) {
      return {
        kind: 'failure',
        code: 'timeout',
        message: `SID compare audio capture for model "${model}" timed out after ${request.timeoutMs} ms.`
      }
    }
    if (isRunAbortedError(error)) {
      return {
        kind: 'failure',
        code: error.cause === 'timeout' ? 'timeout' : 'cancelled',
        message: error.message
      }
    }
    return {
      kind: 'failure',
      code: 'failed',
      message: `SID compare audio capture for model "${model}" failed: ${sentence(errorMessage(error))}`
    }
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', onAbort)
  }
}

function deterministicReportProjection(value: unknown, key?: string): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => deterministicReportProjection(entry))
  }
  if (typeof value === 'object' && value !== null) {
    const projected: Record<string, unknown> = {}
    for (const [entryKey, entryValue] of Object.entries(value as Record<string, unknown>)) {
      if (entryKey === 'deterministicHash') continue
      projected[entryKey] = deterministicReportProjection(entryValue, entryKey)
    }
    return projected
  }
  if (typeof value === 'string') {
    const normalized = value.replace(/\\/g, '/')
    const reportAssets = /(?:^|\/)reports\/[^/]+\/assets\/(.+)$/.exec(normalized)
    if (reportAssets !== null) return `assets/${reportAssets[1]}`
    if (/(?:^|\/)reports\/[^/]+\/report\.json$/.test(normalized)) return 'report.json'
    if (/(?:^|\/)audio\/[^/]+\.wav$/.test(normalized)) return 'audio/candidate.wav'
    if (key === 'path' || key === 'ref') {
      if (normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized)) {
        const parts = normalized.split('/')
        return parts[parts.length - 1] ?? ''
      }
      return normalized
    }
    return value
  }
  return value
}

function reportHash(report: Record<string, unknown>): string {
  return deterministicReportHash(deterministicReportProjection(report))
}

function reportTraceAssets(
  selectedModels: readonly SidCompareModel[],
  candidateCaptures: Record<string, SidCaptureResult>,
  frames: number
): Array<{ name: string; bytes: Buffer }> {
  const assets: Array<{ name: string; bytes: Buffer }> = []
  for (const model of selectedModels) {
    const capture = candidateCaptures[model]
    if (capture === undefined || capture.trace.sha256 === null) continue
    const bytes = serializeTraceDocument({
      model,
      traceMode: capture.traceMode,
      frames,
      complete: capture.complete,
      events: capture.events,
      interruptions: capture.interruptions,
      risks: capture.risks
    })
    if (sha256Hex(bytes) !== capture.trace.sha256) continue
    assets.push({ name: `model-${model}-trace.json`, bytes })
  }
  return assets
}

interface TruncationArray {
  path: string
  originalLength: number
  keptLength: number
}

interface TruncationString {
  path: string
  originalLength: number
  keptLength: number
}

interface TruncationMeta {
  capBytes: number
  arrays: TruncationArray[]
  strings?: TruncationString[]
}

interface CompactReportResult {
  payload: Record<string, unknown>
  warnings: string[]
  truncation: TruncationMeta | null
}

function compactReportByteLength(report: Record<string, unknown>): number {
  // The persisted flat report adds the top-level deterministicHash after
  // compaction; reserve its exact 64-hex field bytes so the final file obeys
  // the compact cap on every platform/path length.
  const measured = { ...report, deterministicHash: '0'.repeat(64) }
  return Buffer.byteLength(`${JSON.stringify(measured, null, 2)}\n`, 'utf8')
}

function buildCompactReport(
  manifest: ReportManifestCore,
  payload: Record<string, unknown>,
  evidence: string[],
  capBytes: number,
  arrays: TruncationArray[],
  strings: TruncationString[]
): { report: Record<string, unknown>; warnings: string[] } {
  const truncated = arrays.length > 0 || strings.length > 0
  const warnings = [...manifest.warnings]
  if (truncated) {
    warnings.push(
      `Report payload exceeded the ${capBytes}-byte compact cap and was truncated; see truncation metadata for details.`
    )
    if (Array.isArray(payload.warnings)) {
      payload.warnings = [...warnings]
    }
  }
  const report: Record<string, unknown> = { ...manifest, warnings, payload, evidence }
  if (truncated) {
    report.truncated = true
    report.truncation = {
      capBytes,
      arrays,
      ...(strings.length > 0 ? { strings } : {})
    }
  }
  return { report, warnings }
}

interface ArrayRef {
  label: string
  parent: Record<string, unknown> | unknown[]
  key: string | number
  original: unknown[]
}

interface StringRef {
  label: string
  parent: Record<string, unknown> | unknown[]
  key: string | number
  original: string
}

function collectCompactArrayRefs(
  value: unknown,
  path: Array<string | number>,
  refs: ArrayRef[],
  parent?: Record<string, unknown> | unknown[],
  key?: string | number
): void {
  if (Array.isArray(value)) {
    if (parent !== undefined && key !== undefined) {
      refs.push({ label: path.join('.'), parent, key, original: value })
    }
    for (let index = 0; index < value.length; index += 1) {
      const child = value[index]
      if (typeof child === 'object' && child !== null) {
        collectCompactArrayRefs(child, [...path, index], refs, value, index)
      }
    }
    return
  }
  if (typeof value === 'object' && value !== null) {
    for (const childKey of Object.keys(value as Record<string, unknown>).sort()) {
      const child = (value as Record<string, unknown>)[childKey]
      if (typeof child === 'object' && child !== null) {
        collectCompactArrayRefs(
          child,
          [...path, childKey],
          refs,
          value as Record<string, unknown>,
          childKey
        )
      }
    }
  }
}

function collectCompactStringRefs(
  value: unknown,
  path: Array<string | number>,
  refs: StringRef[],
  parent?: Record<string, unknown> | unknown[],
  key?: string | number
): void {
  if (typeof value === 'string') {
    if (parent !== undefined && key !== undefined && value.length > 0) {
      refs.push({ label: path.join('.'), parent, key, original: value })
    }
    return
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const child = value[index]
      if (typeof child === 'string' || (typeof child === 'object' && child !== null)) {
        collectCompactStringRefs(child, [...path, index], refs, value, index)
      }
    }
    return
  }
  if (typeof value === 'object' && value !== null) {
    for (const childKey of Object.keys(value as Record<string, unknown>).sort()) {
      const child = (value as Record<string, unknown>)[childKey]
      if (typeof child === 'string' || (typeof child === 'object' && child !== null)) {
        collectCompactStringRefs(
          child,
          [...path, childKey],
          refs,
          value as Record<string, unknown>,
          childKey
        )
      }
    }
  }
}

function compactReportResult(
  result: Record<string, unknown>,
  manifest: ReportManifestCore,
  evidence: string[],
  capBytes: number
): CompactReportResult {
  const payload = JSON.parse(JSON.stringify(result)) as Record<string, unknown>
  const initial = buildCompactReport(manifest, payload, evidence, capBytes, [], [])
  if (compactReportByteLength(initial.report) <= capBytes) {
    return { payload, warnings: [...manifest.warnings], truncation: null }
  }
  const arrays: TruncationArray[] = []
  const arrayRefs: ArrayRef[] = []
  collectCompactArrayRefs(payload, [], arrayRefs)
  arrayRefs.sort((left, right) => {
    const sizeDiff =
      Buffer.byteLength(JSON.stringify(right.original)) -
      Buffer.byteLength(JSON.stringify(left.original))
    return sizeDiff !== 0 ? sizeDiff : left.label.localeCompare(right.label)
  })
  const sizeNow = (): number =>
    compactReportByteLength(
      buildCompactReport(manifest, payload, evidence, capBytes, arrays, []).report
    )
  for (const ref of arrayRefs) {
    if (sizeNow() <= capBytes) break
    const originalLength = ref.original.length
    if (originalLength === 0) continue
    const record: TruncationArray = {
      path: ref.label,
      originalLength,
      keptLength: originalLength
    }
    arrays.push(record)
    const setLength = (kept: number): number => {
      ref.parent[ref.key as never] = ref.original.slice(0, kept) as never
      record.keptLength = kept
      return sizeNow()
    }
    if (setLength(0) > capBytes) continue
    let low = 0
    let high = originalLength - 1
    while (low < high) {
      const middle = Math.ceil((low + high) / 2)
      if (setLength(middle) <= capBytes) low = middle
      else high = middle - 1
    }
    setLength(low)
  }
  const strings: TruncationString[] = []
  if (sizeNow() > capBytes) {
    const stringRefs: StringRef[] = []
    collectCompactStringRefs(payload, [], stringRefs)
    stringRefs.sort((left, right) => {
      const sizeDiff =
        Buffer.byteLength(JSON.stringify(right.original)) -
        Buffer.byteLength(JSON.stringify(left.original))
      return sizeDiff !== 0 ? sizeDiff : left.label.localeCompare(right.label)
    })
    const stringSizeNow = (): number =>
      compactReportByteLength(
        buildCompactReport(manifest, payload, evidence, capBytes, arrays, strings).report
      )
    for (const ref of stringRefs) {
      if (stringSizeNow() <= capBytes) break
      const originalLength = ref.original.length
      const record: TruncationString = {
        path: ref.label,
        originalLength,
        keptLength: originalLength
      }
      strings.push(record)
      const setLength = (kept: number): number => {
        ref.parent[ref.key as never] = ref.original.slice(0, kept) as never
        record.keptLength = kept
        return stringSizeNow()
      }
      if (setLength(0) > capBytes) continue
      let low = 0
      let high = originalLength - 1
      while (low < high) {
        const middle = Math.ceil((low + high) / 2)
        if (setLength(middle) <= capBytes) low = middle
        else high = middle - 1
      }
      setLength(low)
    }
  }
  const finalReport = buildCompactReport(manifest, payload, evidence, capBytes, arrays, strings)
  if (compactReportByteLength(finalReport.report) > capBytes) {
    throw new Error(
      `Report compact cap of ${capBytes} bytes is too small to encode this report; increase compactCapBytes.`
    )
  }
  return {
    payload,
    warnings: finalReport.warnings,
    truncation: {
      capBytes,
      arrays,
      ...(strings.length > 0 ? { strings } : {})
    }
  }
}

async function runCompare(
  raw: Record<string, unknown>,
  initial: NormalizedSidCompareRequest,
  deps: SidCompareActionDeps,
  overrides: Partial<SidCompareToolDeps>
): Promise<Record<string, unknown>> {
  const compactCapBytes = overrides.compactCapBytes ?? DEFAULT_REPORT_COMPACT_CAP_BYTES
  if (!Number.isInteger(compactCapBytes) || compactCapBytes <= 0) {
    throw new RangeError('SID compare compactCapBytes must be a positive integer number of bytes.')
  }
  const name = initial.name ?? initial.baseline
  if (name === undefined) throw new Error('SID compare compare requires name or baseline.')

  const loadedManifest = await loadSidBaselineManifest(deps.store, name)
  const manifest = loadedManifest.manifest
  const candidate = await resolveCandidateSource(initial, deps, 'compare')
  if (manifest.machine !== 'c64' || candidate.identity.machine !== 'c64') {
    throw new Error(
      `SID compare verified PRG comparison is only supported on c64; baseline "${manifest.name}" machine "${manifest.machine}" and candidate machine "${candidate.identity.machine}" must both be c64.`
    )
  }
  if (manifest.machine !== candidate.identity.machine) {
    throw new Error(
      `SID compare machine mismatch: baseline "${manifest.name}" machine "${manifest.machine}" does not match candidate machine "${candidate.identity.machine}".`
    )
  }
  if (manifest.videoStandard !== deps.videoStandard) {
    throw new Error(
      `SID compare videoStandard mismatch: baseline "${manifest.name}" videoStandard "${manifest.videoStandard}" does not match current videoStandard "${deps.videoStandard}".`
    )
  }
  const profile = machineProfile(manifest.machine, manifest.videoStandard)
  if (profile.linesPerFrame === null || profile.refreshHz === null) {
    throw new Error(`SID compare requires known SID raster geometry for ${manifest.machine}.`)
  }
  const resolved = resolveSidCompareRequestWithBaseline(raw, manifest, {
    videoStandard: manifest.videoStandard,
    linesPerFrame: profile.linesPerFrame
  })
  const request = resolved.request
  validateSidSamplingForStandard(request, {
    videoStandard: manifest.videoStandard,
    linesPerFrame: profile.linesPerFrame
  })
  const selectedModels = SID_COMPARE_MODELS.filter((model) =>
    request.models.includes(model)
  ) as SidCompareModel[]
  if (selectedModels.length === 0) {
    throw new Error('SID compare compare requires at least one selected model.')
  }
  const loaded = await loadSidBaselineForCompare(deps.store, name, {
    selectedModels,
    includeAudio: request.includeAudio
  })

  const warnings: string[] = []
  let exportRelative: string | undefined
  if (request.exportPath !== undefined) {
    try {
      const preflight = await preflightProjectPath(deps.projectDir, request.exportPath, {
        expected: 'file',
        overwrite: request.overwrite
      })
      exportRelative = preflight.relative
    } catch (error) {
      throw new Error(sentence(errorMessage(error)), { cause: error })
    }
  }
  let audioDirRelative: string | undefined
  const audioExportRelatives: Record<string, string> = {}
  if (request.audioExportDir !== undefined) {
    try {
      const preflight = await preflightProjectPath(deps.projectDir, request.audioExportDir, {
        expected: 'directory',
        allowExisting: true
      })
      audioDirRelative = preflight.relative
    } catch (error) {
      throw new Error(sentence(errorMessage(error)), { cause: error })
    }
    for (const model of selectedModels) {
      const relativePath = `${audioDirRelative}/candidate-${model}.wav`
      try {
        const preflight = await preflightProjectPath(deps.projectDir, relativePath, {
          expected: 'file',
          overwrite: request.overwrite
        })
        audioExportRelatives[model] = preflight.relative
      } catch (error) {
        throw new Error(sentence(errorMessage(error)), { cause: error })
      }
    }
  }

  assertDistinctExportTargets(exportRelative, audioExportRelatives, selectedModels)

  const reportingEnabled = request.includeReport || request.exportPath !== undefined
  const reportDate = deps.now?.() ?? new Date()
  let runId: string | undefined
  if (reportingEnabled) {
    runId = await allocateReportRunId(deps.store, reportDate, overrides.newId)
  }

  const actualViceVersion = await resolveViceVersion(deps, manifest.machine)
  const versionWarning = validateViceVersion(
    manifest.viceVersion,
    actualViceVersion,
    request.allowViceVersionMismatch
  )
  if (versionWarning !== null) warnings.push(versionWarning)

  const baselineCaptures: Record<string, SidCaptureResult> = {}
  const baselineAudio: Record<string, SidAudioMetrics | null> = {}
  for (const model of selectedModels) {
    baselineCaptures[model] = baselineCaptureFor(model, manifest, loaded, request.includeAudio)
    baselineAudio[model] = request.includeAudio
      ? (loaded.models[model]?.audio?.metrics ?? null)
      : null
  }

  const signal = deps.signal ?? new AbortController().signal
  const wallClock = deps.wallClock ?? Date.now
  const overallDeadline =
    overrides.overallTimeoutMs !== undefined
      ? createWallDeadline(overrides.overallTimeoutMs, wallClock)
      : undefined
  const candidateCaptures: Record<string, SidCaptureResult> = {}
  const wavArtifacts: Array<{ model: SidCompareModel } & WavArtifactRef> = []
  const createdWavPaths: string[] = []
  const captureTrace = deps.captureTrace ?? captureSidModelTrace
  let overallStatus: 'completed' | 'failed' | 'timeout' | 'cancelled' = 'completed'
  let overallMessage: string | undefined

  const stopForOverall = (status: 'timeout' | 'cancelled', message: string): void => {
    overallStatus = status
    overallMessage = message
  }

  try {
    for (const model of selectedModels) {
      if (signal.aborted || overallDeadline?.expired()) {
        const status =
          overallDeadline?.expired() || signalTimeoutReason(signal) ? 'timeout' : 'cancelled'
        stopForOverall(
          status,
          status === 'timeout'
            ? 'SID compare timed out before capturing all selected models.'
            : 'SID compare was cancelled.'
        )
        break
      }
      const modelDeadline = createWallDeadline(request.timeoutMs, wallClock)
      let capture: SidCaptureResult
      try {
        const captureInput: SidCaptureInput = {
          model,
          source: 'candidate',
          candidatePrg: candidate.prgPath,
          runAddress: candidate.runAddress,
          machine: manifest.machine,
          videoStandard: manifest.videoStandard,
          frames: request.frames,
          traceMode: request.traceMode,
          ...(request.traceMode === 'samples'
            ? {
                sampleMode: request.sampleMode as SidSampleMode,
                sampleEvery: request.sampleEvery as number,
                voices: request.voices as SidVoiceSelection,
                maxEvents: request.maxEvents as number
              }
            : {}),
          detectInterruptions: request.detectInterruptions,
          maxWriteEvents: request.maxWriteEvents,
          timeoutMs: request.timeoutMs,
          signal,
          deadline: modelDeadline
        }
        capture = await captureTrace(captureInput)
      } catch (error) {
        if (isRunAbortedError(error)) {
          stopForOverall(error.cause === 'timeout' ? 'timeout' : 'cancelled', error.message)
          break
        }
        if (signal.aborted || overallDeadline?.expired()) {
          const status =
            overallDeadline?.expired() || signalTimeoutReason(signal) ? 'timeout' : 'cancelled'
          stopForOverall(
            status,
            status === 'timeout' ? 'SID compare timed out.' : 'SID compare was cancelled.'
          )
          break
        }
        capture = syntheticCapture(
          model,
          manifest,
          request,
          'failed',
          `SID compare capture for model "${model}" failed: ${sentence(errorMessage(error))}`
        )
      }
      if (capture.error?.code === 'cancelled' || signal.aborted) {
        candidateCaptures[model] = capture
        const status =
          overallDeadline?.expired() || signalTimeoutReason(signal) ? 'timeout' : 'cancelled'
        stopForOverall(
          status,
          status === 'timeout'
            ? `SID compare capture for model "${model}" timed out.`
            : `SID compare capture for model "${model}" was cancelled.`
        )
        break
      }
      if (capture.error?.code === 'timeout' && overallDeadline?.expired()) {
        candidateCaptures[model] = capture
        stopForOverall('timeout', `SID compare capture for model "${model}" timed out.`)
        break
      }
      if (request.includeAudio && capture.error === null) {
        const audio = await captureCandidateAudio({
          model,
          request,
          candidate,
          manifest,
          profileRefreshHz: profile.refreshHz,
          deps,
          deadline: modelDeadline,
          signal
        })
        if (audio.kind === 'success') {
          capture = {
            ...capture,
            audio: audio.metrics,
            artifacts: { ...capture.artifacts, wav: audio.artifact }
          }
          wavArtifacts.push({ model, ...audio.artifact })
          createdWavPaths.push(audio.artifact.path)
        } else if (audio.code === 'cancelled') {
          capture = {
            ...capture,
            audio: null,
            error: { code: 'cancelled', message: audio.message }
          }
          candidateCaptures[model] = capture
          stopForOverall('cancelled', audio.message)
          break
        } else {
          capture = {
            ...capture,
            audio: null,
            error: { code: audio.code, message: audio.message }
          }
        }
      }
      candidateCaptures[model] = capture
    }

    if (
      (overallStatus as string) === 'completed' &&
      (signal.aborted || overallDeadline?.expired())
    ) {
      const status =
        overallDeadline?.expired() || signalTimeoutReason(signal) ? 'timeout' : 'cancelled'
      stopForOverall(
        status,
        status === 'timeout' ? 'SID compare timed out.' : 'SID compare was cancelled.'
      )
    }

    if (overallStatus !== 'completed') {
      const code = overallStatus === 'timeout' ? 'timeout' : 'cancelled'
      for (const model of selectedModels) {
        if (candidateCaptures[model] !== undefined) continue
        candidateCaptures[model] = syntheticCapture(
          model,
          manifest,
          request,
          code,
          overallMessage ??
            (code === 'timeout' ? 'SID compare timed out.' : 'SID compare was cancelled.')
        )
      }
    }

    const core = compareSidModels({
      baseline: manifest,
      candidateBuild: candidate.identity,
      selectedModels,
      baselineCaptures,
      candidateCaptures,
      tolerances: request.tolerances,
      rules: request.rules,
      includeAudio: request.includeAudio,
      baselineAudio
    })
    const topIncomplete =
      (overallStatus as string) === 'timeout' || (overallStatus as string) === 'cancelled'
    const decision = topIncomplete ? 'INCONCLUSIVE' : core.decision
    const ok = topIncomplete ? false : core.ok
    const partial = topIncomplete ? true : core.partial

    const reportPathPrecomputed = reportingEnabled
      ? join(resolve(deps.store.root), 'reports', runId as string, 'report.json')
      : null
    const result: Record<string, unknown> = {
      action: 'compare',
      ok,
      decision,
      status: overallStatus as string,
      partial,
      build: candidate.identity,
      serverVersion: deps.serverVersion,
      machine: manifest.machine,
      videoStandard: manifest.videoStandard,
      frames: manifest.frames,
      source: request.source ?? 'last_build',
      baseline: {
        name: manifest.name,
        viceVersion: manifest.viceVersion.trim().length > 0 ? manifest.viceVersion : null,
        createdAt: manifest.createdAt,
        build: manifest.build,
        models: SID_COMPARE_MODELS.filter((model) => manifest.models[model] !== undefined),
        frames: manifest.frames,
        traceMode: manifest.traceMode,
        sampleMode: request.traceMode === 'samples' ? request.sampleMode : null,
        sampleEvery: request.traceMode === 'samples' ? request.sampleEvery : null,
        voices: request.traceMode === 'samples' ? request.voices : null,
        detectInterruptions: request.detectInterruptions,
        maxEvents: request.traceMode === 'samples' ? request.maxEvents : null
      },
      candidate: {
        buildId: candidate.identity.buildId,
        build: candidate.identity,
        source: request.source ?? 'last_build'
      },
      models: core.models,
      comparisons: core.comparisons,
      violations: core.violations,
      totals: core.totals,
      warnings: [...new Set(warnings)],
      artifacts: {
        report: null,
        wavs: wavArtifacts.map((entry) => ({
          model: entry.model,
          path: entry.path,
          sha256: entry.sha256,
          bytes: entry.bytes
        })),
        audioExports: []
      },
      reportPath: reportPathPrecomputed,
      exportPaths: []
    }

    let createdReportPath: string | null = null
    try {
      if (reportingEnabled) {
        const reportRunId = runId as string
        const assets = reportTraceAssets(selectedModels, candidateCaptures, manifest.frames)
        const evidence = [
          `reports/${reportRunId}/report.json`,
          ...assets.map((asset) => `reports/${reportRunId}/assets/${asset.name}`)
        ]
        const resultWarnings = [...(result.warnings as string[])]
        const reportManifest: ReportManifestCore = {
          schemaVersion: 1,
          kind: 'sid_compare',
          tool: 'sid_compare',
          runId: reportRunId,
          title:
            `SID compare: baseline "${manifest.name}" on ${manifest.machine} ${manifest.videoStandard}`.slice(
              0,
              200
            ),
          createdAt: reportDate.toISOString(),
          serverVersion: deps.serverVersion,
          build: candidate.identity,
          machine: manifest.machine,
          videoStandard: manifest.videoStandard,
          status: overallStatus as ReportStatus,
          ok,
          summary: {
            decision,
            models: selectedModels,
            baseline: manifest.name,
            partial
          },
          warnings: resultWarnings
        }
        const compacted = compactReportResult(result, reportManifest, evidence, compactCapBytes)
        if (compacted.truncation !== null) {
          result.warnings = [...compacted.warnings]
        }
        const manifestForReport: ReportManifestCore = {
          ...reportManifest,
          warnings: [...compacted.warnings]
        }
        const reportPayloadBase = {
          payload: compacted.payload,
          evidence,
          ...(compacted.truncation !== null
            ? { truncated: true, truncation: compacted.truncation }
            : {})
        }
        const hash = reportHash({ ...manifestForReport, ...reportPayloadBase })
        const written = await writeFlatReportBundle(deps.store, {
          runId: reportRunId,
          manifest: manifestForReport,
          payload: { ...reportPayloadBase, deterministicHash: hash },
          ...(assets.length > 0 ? { assets } : {})
        })
        createdReportPath = written.reportPath
        const reportBytes = await readFile(written.reportPath)
        result.artifacts = {
          ...(result.artifacts as Record<string, unknown>),
          report: {
            path: written.reportPath,
            sha256: sha256Hex(reportBytes),
            bytes: reportBytes.length
          }
        }
        result.reportPath = written.reportPath
      }

      const exportFiles: Array<{ path: string; bytes: Buffer }> = []
      const exportMeta: Array<{ kind: 'report' } | { kind: 'audio'; model: SidCompareModel }> = []
      if (exportRelative !== undefined) {
        if (createdReportPath === null) {
          throw new Error('SID compare exportPath requires a report bundle.')
        }
        const reportBytes = await readFile(createdReportPath)
        exportFiles.push({ path: exportRelative, bytes: reportBytes })
        exportMeta.push({ kind: 'report' })
      }
      if (audioDirRelative !== undefined) {
        for (const model of selectedModels) {
          const artifact = wavArtifacts.find((entry) => entry.model === model)
          if (artifact === undefined) continue
          const bytes = await readFile(artifact.path)
          exportFiles.push({ path: audioExportRelatives[model]!, bytes })
          exportMeta.push({ kind: 'audio', model })
        }
      }
      if (exportFiles.length > 0) {
        let exported: ExportedFileResult[]
        try {
          exported = await writeProjectExportGroup(deps.projectDir, exportFiles, {
            overwrite: request.overwrite
          })
        } catch (error) {
          throw new Error(
            `SID compare could not export its artifacts: ${sentence(errorMessage(error))}`,
            { cause: error }
          )
        }
        const exportPaths: string[] = []
        const seenExportPaths = new Set<string>()
        const audioExports: Array<{ model: string; path: string; sha256: string; bytes: number }> =
          []
        for (let index = 0; index < exported.length; index += 1) {
          const entry = exported[index]!
          if (!seenExportPaths.has(entry.path)) {
            seenExportPaths.add(entry.path)
            exportPaths.push(entry.path)
          }
          const meta = exportMeta[index]!
          if (meta.kind === 'audio') {
            audioExports.push({
              model: meta.model,
              path: entry.path,
              sha256: entry.sha256,
              bytes: entry.bytes
            })
          }
        }
        result.exportPaths = exportPaths
        result.artifacts = {
          ...(result.artifacts as Record<string, unknown>),
          audioExports
        }
      }
    } catch (error) {
      if (createdReportPath !== null) {
        await rm(dirname(createdReportPath), { recursive: true, force: true }).catch(
          () => undefined
        )
      }
      for (const wavPath of createdWavPaths) {
        await rm(wavPath, { force: true }).catch(() => undefined)
      }
      throw error
    }
    return result
  } catch (error) {
    for (const wavPath of createdWavPaths) {
      await rm(wavPath, { force: true }).catch(() => undefined)
    }
    throw error
  }
}

/**
 * Compare SID models against saved baselines with fresh isolated VICE traces,
 * audio metrics, reports, exports and baseline actions. The factory is tested
 * directly in Task 35; registration happens in Task 36.
 */
export function sidCompareTool(
  overrides: Partial<SidCompareToolDeps> = {}
): McpToolDef<NormalizedSidCompareRequest> {
  return {
    name: 'sid_compare',
    description:
      'Compare SID models against saved baselines with fresh isolated VICE traces, audio metrics, reports, exports and baseline actions.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['compare', 'save_baseline', 'list', 'delete'],
          default: 'compare',
          description:
            'compare (default), save_baseline, list or delete; action-specific fields are rejected before any spawn or write.'
        },
        name: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_REPORT_NAME_LENGTH,
          pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$',
          description:
            'Baseline name 1-80 chars matching ^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$; alias of baseline.'
        },
        baseline: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_REPORT_NAME_LENGTH,
          pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$',
          description: 'Alias of name; both supplied values must match.'
        },
        source: {
          type: 'string',
          enum: ['last_build', 'running', 'build_id'],
          description:
            'Isolated candidate source: last_build (default), running (live verified primary) or build_id (requires buildId).'
        },
        buildId: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          pattern: '^[0-9a-f]{64}$',
          description: 'Verified build ID required iff source is build_id; rejected otherwise.'
        },
        models: {
          type: 'array',
          minItems: 1,
          maxItems: 3,
          uniqueItems: true,
          items: { type: 'string', enum: [...SID_COMPARE_MODELS] },
          description:
            'Unique SID models 6581, 8580, 8580-digiboost; save default 8580; compare default baseline models and subset.'
        },
        frames: {
          type: 'integer',
          minimum: MIN_FRAMES,
          maximum: MAX_FRAMES,
          default: DEFAULT_FRAMES,
          description:
            'Frames to capture, 1-1800 (default 300); compare must equal baseline frames.'
        },
        traceMode: {
          type: 'string',
          enum: ['writes', 'samples'],
          default: 'writes',
          description:
            'Trace capture mode writes (default) or samples; compare must equal baseline traceMode.'
        },
        sampleMode: {
          type: 'string',
          enum: ['frame', 'line'],
          description:
            'Samples-only sampling cadence frame or line; save default frame; compare inherits baseline or must match.'
        },
        sampleEvery: {
          type: 'integer',
          minimum: MIN_SAMPLE_EVERY,
          maximum: MAX_SAMPLE_EVERY,
          description:
            'Samples-only interval; frame 1-600, line 1..linesPerFrame-1 (PAL max 311, NTSC max 262); save default frame 1/line 16.'
        },
        voices: {
          oneOf: [{ type: 'integer', enum: [1, 2, 3] }, { const: 'all' }],
          description:
            'Samples-only voice selection 1|2|3|"all"; save default "all"; compare inherits baseline or must match.'
        },
        detectInterruptions: {
          type: 'boolean',
          default: true,
          description:
            'Interruption analysis flag in both modes; save default true; compare inherits baseline or must match.'
        },
        maxEvents: {
          type: 'integer',
          minimum: MIN_EVENTS,
          maximum: MAX_EVENTS,
          description:
            'Samples-only max events 1-50000; save default 5000; compare inherits baseline or must match.'
        },
        maxWriteEvents: {
          type: 'integer',
          minimum: MIN_EVENTS,
          maximum: MAX_EVENTS,
          default: DEFAULT_MAX_WRITE_EVENTS,
          description: 'Writes-only max events 1-50000 (default 20000); rejected with samples.'
        },
        includeAudio: {
          type: 'boolean',
          default: true,
          description:
            'Include audio capture/compare (default true; requires emulator-write); false skips audio; list/delete reject true.'
        },
        timeoutMs: {
          type: 'integer',
          minimum: MIN_TIMEOUT_MS,
          maximum: MAX_TIMEOUT_MS,
          default: DEFAULT_TIMEOUT_MS,
          description: 'Per-model wall timeout 1000-300000 ms (default 120000); compare/save only.'
        },
        includeReport: {
          type: 'boolean',
          default: false,
          description:
            'Write flat reports/<runId>/report.json kind sid_compare with compact payload and deterministicHash; compare only.'
        },
        exportPath: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_PATH_LENGTH,
          description:
            'Project-relative .json export target; copies compact report atomically; requires write; compare only.'
        },
        audioExportDir: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_PATH_LENGTH,
          description:
            'Project-relative directory for candidate-<model>.wav exports; requires includeAudio:true and write; compare only.'
        },
        overwrite: {
          type: 'boolean',
          default: false,
          description:
            'Allow replacing existing exportPath/audioExportDir targets; valid only with one of those compare fields.'
        },
        force: {
          type: 'boolean',
          default: false,
          description: 'Atomically replace an existing save_baseline baseline; save_baseline only.'
        },
        tolerances: {
          type: 'object',
          properties: {
            timingFrames: { type: 'number', minimum: 0, maximum: 1800, default: 0 },
            timingLines: { type: 'number', minimum: 0, maximum: 312, default: 0 },
            timingCycles: { type: 'number', minimum: 0, maximum: 65535, default: 0 },
            frequencyRegister: { type: 'number', minimum: 0, maximum: 4095, default: 0 },
            pulseRegister: { type: 'number', minimum: 0, maximum: 4095, default: 0 },
            volumeSteps: { type: 'number', minimum: 0, maximum: 15, default: 0 },
            adsrIndexes: { type: 'number', minimum: 0, maximum: 15, default: 0 },
            cutoffRegister: { type: 'number', minimum: 0, maximum: 2047, default: 0 },
            audioDurationSeconds: { type: 'number', minimum: 0, maximum: 5, default: 0.05 },
            audioRmsDb: { type: 'number', minimum: 0, maximum: 60, default: 1 },
            audioPeakDb: { type: 'number', minimum: 0, maximum: 60, default: 1 }
          },
          additionalProperties: false,
          description:
            'Strict compare tolerances with defaults; compare uses request else baseline else defaults; timing must be 0 when exact required.'
        },
        rules: {
          type: 'object',
          properties: {
            noCombinedWaveforms: { type: 'boolean', default: true },
            forbidFilter: { type: 'boolean', default: false },
            requireRegisterTimingExact: { type: 'boolean', default: true }
          },
          additionalProperties: false,
          description:
            'Strict compare rules; compare uses request else baseline else defaults; nonzero timing tolerances rejected when exact true.'
        },
        allowViceVersionMismatch: {
          type: 'boolean',
          default: false,
          description:
            'Allow a baseline VICE version mismatch with a warning; valid only with compare.'
        }
      },
      required: [],
      additionalProperties: false,
      $comment:
        'Strict action-specific request: compare default; name/baseline aliases; source/buildId; models 1..3 unique subset; frames 1..1800; traceMode writes|samples; samples-only sampleMode/sampleEvery/voices/maxEvents; writes-only maxWriteEvents; includeAudio true rejected for list/delete; timeoutMs 1000..300000; includeReport/exportPath/audioExportDir/overwrite/allowViceVersionMismatch compare only; force save_baseline only; strict tolerances/rules. Static emulator-control; emulator-write when includeAudio true for compare/save; write for delete/exportPath/audioExportDir. All permissions, baseline manifest/artifacts, sampling context, version policy, report/export conflicts and save force checks preflight before spawn or writes; fresh isolated VICE per model; no snapshot input or cross-load.'
    },
    permission: 'emulator-control',
    parse: (args) => {
      const parsed = sidCompareArgsSchema.safeParse(args)
      if (!parsed.success) {
        const unknownIssue = parsed.error.issues.find((issue) => issue.code === 'unrecognized_keys')
        if (unknownIssue !== undefined && 'keys' in unknownIssue && unknownIssue.keys.length > 0) {
          throw new Error(
            `SID compare request has an unknown field "${unknownIssue.keys[0] as string}".`
          )
        }
        throw parsed.error
      }
      const rawArgs = parsed.data as Record<string, unknown>
      const normalized = validateToolRequest(rawArgs)
      RAW_ARGS.set(normalized, rawArgs)
      return normalized
    },
    execute: async (args, ctx) => {
      const raw = RAW_ARGS.get(args as object) ?? (args as unknown as Record<string, unknown>)
      const initial = validateToolRequest(raw)
      const action = initial.action
      const permissions = permissionSet(ctx.session)
      assertPermission(permissions, 'emulator-control', action)
      if ((action === 'compare' || action === 'save_baseline') && initial.includeAudio) {
        assertPermission(permissions, 'emulator-write', action)
      }
      if (
        action === 'delete' ||
        (action === 'compare' &&
          (initial.exportPath !== undefined || initial.audioExportDir !== undefined))
      ) {
        assertPermission(permissions, 'write', action)
      }
      const store = ctx.session.artifacts
      if (!store) {
        throw new Error(
          'sid_compare needs the session artifact store; open a project before retrying.'
        )
      }
      const vice = ctx.session.vice as unknown as {
        live?: boolean
        state?: string
        runningBuild?: BuildIdentity
      }
      const live =
        typeof vice.live === 'boolean'
          ? vice.live
          : vice.state === 'running' || vice.state === 'stopped'
      const videoStandard = currentVideoStandard(ctx.session)
      const lastBuild: BuildResult | undefined = ctx.session.lastBuild
      const deps: SidCompareActionDeps = {
        store,
        projectDir: ctx.session.projectDir ?? store.projectDir,
        serverVersion: SERVER_VERSION,
        videoStandard,
        permissions,
        primary: {
          live,
          ...(vice.runningBuild !== undefined ? { runningBuild: vice.runningBuild } : {})
        },
        ...(lastBuild !== undefined ? { lastBuild } : {}),
        ...(overrides.captureTrace !== undefined ? { captureTrace: overrides.captureTrace } : {}),
        ...(overrides.recordAudio !== undefined ? { recordAudio: overrides.recordAudio } : {}),
        ...(overrides.spawnVice !== undefined ? { spawnVice: overrides.spawnVice } : {}),
        ...(overrides.connect !== undefined ? { connect: overrides.connect } : {}),
        ...(overrides.viceVersion !== undefined ? { viceVersion: overrides.viceVersion } : {}),
        ...(overrides.now !== undefined ? { now: overrides.now } : {}),
        ...(overrides.wallClock !== undefined ? { wallClock: overrides.wallClock } : {}),
        ...(overrides.cleanupGraceMs !== undefined
          ? { cleanupGraceMs: overrides.cleanupGraceMs }
          : {}),
        signal: ctx.signal
      }
      if (action === 'list') return await listSidBaselines(raw, deps)
      if (action === 'delete') return await deleteSidBaseline(raw, deps)
      if (action === 'save_baseline') return await saveSidBaseline(raw, deps)
      return await runCompare(raw, initial, deps, overrides)
    }
  }
}
