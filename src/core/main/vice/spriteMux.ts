// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { PNG } from 'pngjs'
import type { ToolPermission } from '../../shared/ai'
import type { BuildIdentity, BuildResult, MachineId } from '../../shared/types'
import type { ArtifactStore } from './artifacts'
import { readBuildManifest, verifyBuildArtifact } from './buildStore'
import {
  abortCause,
  createWallDeadline,
  isRunAbortedError,
  raceAbort,
  runBoundedCleanup,
  throwIfAborted,
  type WallDeadline
} from './cancellation'
import { createOwnedCheckpoint, deleteOwnedCheckpoint, supportsRunToEntry } from './checkpoints'
import type { CheckpointOptions, ViceRegisterMap } from './client'
import { rasterCondition } from './conditions'
import { findViceBinary } from './discovery'
import { machineProfile, type VideoStandard } from './machineProfiles'
import { preflightProjectPath, writeProjectExport } from './projectExport'
import {
  deterministicReportHash,
  generateRunId,
  writeFlatReportBundle,
  type ReportManifestCore,
  type ReportStatus
} from './reportManifest'
import {
  copyVerifiedSnapshotForWorkers,
  validateSnapshotViceCompatibility
} from './scalePrimitives'
import { prepareSnapshot, restorePreparedSnapshot, type PreparedSnapshot } from './snapshot'
import { renderSprites } from './state/sprites'
import { decodeVicState, isVicCharacterRomWindow, vicCharacterRomAddress } from './state/vic'
import {
  analyzeSpriteTimeline,
  deriveSpriteConfiguration,
  parseRoleRules,
  validateSamplePlan,
  validateSpriteMuxLimits,
  validateSpriteSelection,
  type RoleCoverage,
  type RoleRule,
  type SpriteConfiguration,
  type SpriteLineSample,
  type SpriteMuxDecision,
  type SpriteMuxLimits,
  type SpriteMuxPolicy,
  type SpriteMuxScope,
  type SpriteMuxTimelineResult,
  type SpriteRegisterWrite
} from './spriteMuxModel'
import type { StopInfo, ViceSessionStartOptions } from './session'

export const MIN_SPRITE_MUX_FRAMES = 1
export const MAX_SPRITE_MUX_FRAMES = 600
export const DEFAULT_SPRITE_MUX_FRAMES = 60
export const MIN_SAMPLE_EVERY_LINES = 1
export const MAX_SAMPLE_EVERY_LINES = 311
export const DEFAULT_SAMPLE_EVERY_LINES = 16
export const MIN_MAX_WRITE_EVENTS = 1
export const MAX_MAX_WRITE_EVENTS = 50000
export const DEFAULT_MAX_WRITE_EVENTS = 20000
export const MIN_SPRITE_MUX_TIMEOUT_MS = 1000
export const MAX_SPRITE_MUX_TIMEOUT_MS = 300000
export const DEFAULT_SPRITE_MUX_TIMEOUT_MS = 120000
export const SPRITE_MUX_CLEANUP_GRACE_MS = 10_000
export const SPRITE_MUX_ARMED_WATCHPOINTS = 32
export const MAX_INLINE_SPRITE_MUX_IMAGE_BYTES = 1024 * 1024
export const MAX_INLINE_SPRITE_MUX_IMAGES = 2
export const SPRITE_MUX_COLLISION_WARNING =
  'Sprite collision latches $d01e/$d01f are cumulative and read-to-clear; observed samples are raw cumulative latch values and are never used in policy decisions.'
export const UNSUPPORTED_SPRITE_MUX_MACHINE_MESSAGE =
  'Sprite mux check is only supported on C64 and C128 because other machines do not have VIC-II sprite hardware.'

const MAX_REPORT_NAME_LENGTH = 80
const REPORT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/
const POINTER_WATCH_REGISTER_PATTERN = /^pointer:([0-7])$/
const STOP_TIMEOUT_PATTERN = /VICE did not stop within \d+ ms\./
const SAFE_REQUEST_FIELDS = [
  'target',
  'source',
  'buildId',
  'snapshot',
  'allowViceVersionMismatch',
  'frames',
  'sampleEveryLines',
  'captureSpriteWrites',
  'maxWriteEvents',
  'sprites',
  'roleRules',
  'policy',
  'limits',
  'includeCollisions',
  'includeReport',
  'includeImage',
  'includeSpriteSheet',
  'includePerLine',
  'reportName',
  'exportPath',
  'overwrite',
  'resume',
  'timeoutMs'
] as const
const LIMIT_KEYS = [
  'maxHardwareSlotsPerLine',
  'maxVirtualSpritesPerLine',
  'maxSwapsPerFrame',
  'maxSwapWriteSpanCycles',
  'requireRolesForFullProof'
] as const
const ROLE_RULE_KEYS = ['name', 'role', 'priority', 'addresses', 'pointers', 'dataSha256'] as const

export type SpriteMuxTarget = 'isolated' | 'primary'
export type SpriteMuxSource = 'last_build' | 'running' | 'build_id'
export type SpriteMuxStatus = 'completed' | 'failed' | 'timeout' | 'cancelled'

export interface SpriteMuxRequest {
  target: SpriteMuxTarget
  source?: SpriteMuxSource
  buildId?: string
  snapshot?: string
  allowViceVersionMismatch?: boolean
  frames: number
  sampleEveryLines: number
  captureSpriteWrites: boolean
  maxWriteEvents: number
  sprites: number[]
  roleRules: RoleRule[]
  policy: SpriteMuxPolicy
  limits: SpriteMuxLimits
  includeCollisions: boolean
  includeReport: boolean
  includeImage: boolean
  includeSpriteSheet: boolean
  includePerLine: boolean
  reportName?: string
  exportPath?: string
  overwrite: boolean
  resume: boolean
  timeoutMs: number
}

export interface SpriteMuxSession {
  readonly state?: string
  readonly live?: boolean
  readonly checkpoint?: number
  readonly runningBuild?: BuildIdentity
  readonly lastOptions?: { model?: string; sidModel?: string }
  start(options: ViceSessionStartOptions): Promise<void>
  stop(): Promise<void>
  pause?(): Promise<void>
  run?(): Promise<void>
  registers(): Promise<ViceRegisterMap>
  readMemory(start: number, end: number, io?: boolean): Promise<number[]>
  readMemoryBank(bank: string, start: number, end: number): Promise<Buffer | number[]>
  runToEntry?(timeoutMs?: number): Promise<{ pc: number; registers: ViceRegisterMap }>
  createInternalCheckpoint?(
    owner: Parameters<typeof deleteOwnedCheckpoint>[1],
    options: CheckpointOptions,
    options2?: { rearmable?: boolean; meta?: Record<string, unknown> }
  ): Promise<number>
  deleteInternalCheckpoint?(
    checkpoint: number,
    owner: Parameters<typeof deleteOwnedCheckpoint>[1]
  ): Promise<void>
  setCheckpoint?(options: CheckpointOptions): Promise<number>
  removeBreakpoint?(checkpoint: number): Promise<void>
  setCondition?(checkpoint: number, expression: string): Promise<void>
  waitForStop(timeoutMs?: number): Promise<StopInfo>
  getViceInfo?(): Promise<{ version: [number, number, number, number] }>
}

export interface SpriteMuxControlLike {
  restorePreparedSnapshot?(prepared: PreparedSnapshot): Promise<unknown>
  pausePrimary?(): Promise<{ wasRunning: boolean }>
  resumePrimary?(
    state: { wasRunning: boolean },
    options: { resume: boolean; succeeded: boolean }
  ): Promise<boolean>
}

export interface SpriteMuxPrimaryContext {
  live: boolean
  runningBuild?: BuildIdentity
  videoStandard: VideoStandard
  model?: string
  session?: SpriteMuxSession
  control?: SpriteMuxControlLike
}

export interface SpriteMuxDeps {
  store: ArtifactStore
  projectDir: string
  defaultVideoStandard: VideoStandard
  defaultModel?: string
  primary: SpriteMuxPrimaryContext
  lastBuild?: BuildResult
  serverVersion: string
  permissions: ReadonlySet<ToolPermission>
  createSession: () => SpriteMuxSession
  createControl?: (input: {
    session: SpriteMuxSession
    machine: MachineId
    videoStandard: VideoStandard
    artifacts: ArtifactStore
  }) => SpriteMuxControlLike
  viceVersion?: (machine: MachineId) => Promise<string> | string
  now?: () => Date
  wallClock?: () => number
  newId?: () => string
  cleanupGraceMs?: number
  signal?: AbortSignal
  /** Optional test seam for exercising inline image caps without huge PNG fixtures. */
  inlineImageMaxBytes?: number
  inlineImageMaxImages?: number
}

export interface SpriteMuxArtifact {
  path: string
  bytes: number
  sha256: string
}

export interface SpriteMuxCollisionSample {
  frame: number
  line: number
  cycle: number
  spriteSprite: number
  spriteBackground: number
}

export interface SpriteMuxCollisions {
  observed: true
  samples: SpriteMuxCollisionSample[]
  cumulativeLatchCaveat: true
  warning: string
}

export interface SpriteMuxInlineImage {
  data: string
  mimeType: 'image/png'
}

export interface SpriteMuxResult {
  schemaVersion: 1
  tool: 'sprite_mux_check'
  status: SpriteMuxStatus
  ok: boolean
  supported: true
  build: BuildIdentity
  serverVersion: string
  machine: 'c64' | 'c128'
  videoStandard: VideoStandard
  target: SpriteMuxTarget
  frames: number
  sampleEveryLines: number
  measurement: SpriteMuxTimelineResult['measurement']
  policy: SpriteMuxPolicy
  decision: SpriteMuxDecision
  scope: SpriteMuxScope
  roleCoverage: RoleCoverage
  limits: SpriteMuxLimits
  summary: SpriteMuxTimelineResult['summary']
  perFrame: SpriteMuxTimelineResult['perFrame']
  perLine?: SpriteMuxTimelineResult['perLine']
  swaps: SpriteMuxTimelineResult['swaps']
  drops: SpriteMuxTimelineResult['drops']
  violations: SpriteMuxTimelineResult['violations']
  totals: SpriteMuxTimelineResult['totals']
  fallback: SpriteMuxTimelineResult['fallback']
  collisions?: SpriteMuxCollisions
  artifacts: {
    timelinePng: SpriteMuxArtifact | null
    spriteSheet: SpriteMuxArtifact | null
  }
  __mcpImages?: SpriteMuxInlineImage[]
  imagesOmitted: number
  reportPath: string | null
  exportPath?: string
  error?: { code: string; message: string }
  warnings: string[]
  partial?: true
}

export interface SpriteMuxUnsupportedResult {
  supported: false
  machine: MachineId
  reason: string
}

export type SpriteMuxCheckResult = SpriteMuxResult | SpriteMuxUnsupportedResult

export interface SpriteMuxTimelinePngInput {
  frames: number
  linesPerFrame: number
  videoStandard: VideoStandard
  policy: SpriteMuxPolicy
  decision: SpriteMuxDecision
  perFrame: SpriteMuxTimelineResult['perFrame']
  swaps: SpriteMuxTimelineResult['swaps']
  drops: SpriteMuxTimelineResult['drops']
  totals: SpriteMuxTimelineResult['totals']
}

export interface SpriteMuxSheetPngInput {
  slots: Array<SpriteConfiguration & { slot: number }>
  spriteData: Readonly<Record<number, Uint8Array>>
}

export interface SpriteMuxPng {
  png: Buffer
  width: number
  height: number
  sha256: string
}

export interface ResolvedSpriteMuxTarget {
  build: BuildIdentity
  labels: Record<string, number>
  prgPath: string
  machine: MachineId
  videoStandard: VideoStandard
  model?: string
  sidModel?: '6581' | '8580' | '8580-digiboost'
  snapshot: { name: string; path: string; sha256: string; bytes: number } | null
  prepared?: PreparedSnapshot
  runAddress?: number
  linesPerFrame: number
  warnings: string[]
}

type WatchDescriptor =
  | { kind: 'register'; address: number; register: string }
  | { kind: 'pointer'; address: number; register: string }

interface UnsupportedSpriteMuxResolution {
  unsupported: true
  machine: MachineId
  warnings: string[]
}

type SpriteMuxTargetResolution = ResolvedSpriteMuxTarget | UnsupportedSpriteMuxResolution

const normalizedRequests = new WeakSet<object>()

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value)
}

function isIntInRange(value: unknown, min: number, max: number): value is number {
  return isInteger(value) && value >= min && value <= max
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function sentence(message: string): string {
  const trimmed = message.trim().replace(/\s+/g, ' ')
  if (trimmed === '') return 'The sprite_mux_check operation failed.'
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`
}

function formatAddress(address: number): string {
  return `$${address.toString(16).padStart(4, '0')}`
}

function rejectUnknown(
  record: Record<string, unknown>,
  allowed: readonly string[],
  label: string
): void {
  const allowedSet = new Set(allowed)
  for (const key of Object.keys(record)) {
    if (!allowedSet.has(key)) {
      throw new Error(`${label} has an unknown field "${key}".`)
    }
  }
}

function requireObject(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${label} must be a JSON object.`)
  return value
}

function requireBoolean(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') throw new Error(`${label} must be a boolean.`)
  return value
}

function requireInteger(value: unknown, label: string, min: number, max: number): number {
  if (!/^[0-9]+$/.test(String(value))) {
    throw new Error(`${label} must be an integer between ${min} and ${max}.`)
  }
  if (!isIntInRange(value, min, max)) {
    throw new Error(`${label} must be an integer between ${min} and ${max}.`)
  }
  return value
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${label} must be a non-empty string.`)
  }
  return value
}

function parsePolicy(value: unknown): SpriteMuxPolicy {
  if (value === undefined) return 'observational'
  if (
    value !== 'observational' &&
    value !== 'mux_limits' &&
    value !== 'actors_auras_never_drop' &&
    value !== 'cosmetics_demote_lowest_first'
  ) {
    throw new Error(
      'Sprite mux check policy must be "observational", "mux_limits", "actors_auras_never_drop" or "cosmetics_demote_lowest_first".'
    )
  }
  return value
}

function parseLimits(value: unknown): SpriteMuxLimits {
  if (value === undefined) {
    return {
      maxHardwareSlotsPerLine: 8,
      maxVirtualSpritesPerLine: 8,
      maxSwapsPerFrame: 8,
      maxSwapWriteSpanCycles: null,
      requireRolesForFullProof: false
    }
  }
  if (!isRecord(value)) {
    throw new Error(
      'Sprite mux check limits must be a strict object when supplied; null and non-objects are rejected.'
    )
  }
  rejectUnknown(value, LIMIT_KEYS, 'Sprite mux check limits')
  return validateSpriteMuxLimits(value)
}

function validateRoleRuleShape(value: unknown): void {
  if (value === undefined) return
  if (!Array.isArray(value)) {
    throw new Error(
      'Sprite mux check roleRules must be an array when supplied; null and non-arrays are rejected.'
    )
  }
  for (let index = 0; index < value.length; index += 1) {
    const raw = value[index]
    const label = `Sprite mux check roleRules[${index}]`
    if (!isRecord(raw)) throw new Error(`${label} must be an object.`)
    rejectUnknown(raw, ROLE_RULE_KEYS, label)
  }
}

/** Strictly validate and normalize one sprite_mux_check request before I/O or spawn. */
export function parseSpriteMuxRequest(raw: unknown): SpriteMuxRequest {
  const record = requireObject(raw, 'Sprite mux check request')
  rejectUnknown(record, SAFE_REQUEST_FIELDS, 'Sprite mux check request')

  if (record.target !== undefined && record.target !== 'isolated' && record.target !== 'primary') {
    throw new Error('Sprite mux check target must be "isolated" or "primary".')
  }
  const target = (record.target ?? 'isolated') as SpriteMuxTarget

  const frames =
    record.frames === undefined
      ? DEFAULT_SPRITE_MUX_FRAMES
      : requireInteger(
          record.frames,
          'Sprite mux check frames',
          MIN_SPRITE_MUX_FRAMES,
          MAX_SPRITE_MUX_FRAMES
        )
  const sampleEveryLines =
    record.sampleEveryLines === undefined
      ? DEFAULT_SAMPLE_EVERY_LINES
      : requireInteger(
          record.sampleEveryLines,
          'Sprite mux check sampleEveryLines',
          MIN_SAMPLE_EVERY_LINES,
          MAX_SAMPLE_EVERY_LINES
        )
  const captureSpriteWrites =
    record.captureSpriteWrites === undefined
      ? true
      : requireBoolean(record.captureSpriteWrites, 'Sprite mux check captureSpriteWrites')
  const maxWriteEvents =
    record.maxWriteEvents === undefined
      ? DEFAULT_MAX_WRITE_EVENTS
      : requireInteger(
          record.maxWriteEvents,
          'Sprite mux check maxWriteEvents',
          MIN_MAX_WRITE_EVENTS,
          MAX_MAX_WRITE_EVENTS
        )

  let sprites: number[]
  try {
    sprites = validateSpriteSelection(record.sprites)
  } catch (error) {
    throw new Error(`Sprite mux check ${sentence(errorMessage(error))}`, { cause: error })
  }
  sprites = [...sprites].sort((left, right) => left - right)

  const policy = parsePolicy(record.policy)
  validateRoleRuleShape(record.roleRules)
  let roleRules: RoleRule[]
  try {
    roleRules = parseRoleRules(record.roleRules, policy)
  } catch (error) {
    throw new Error(`Sprite mux check ${sentence(errorMessage(error))}`, { cause: error })
  }
  const limits = parseLimits(record.limits)

  const includeCollisions =
    record.includeCollisions === undefined
      ? false
      : requireBoolean(record.includeCollisions, 'Sprite mux check includeCollisions')
  const includeReport =
    record.includeReport === undefined
      ? false
      : requireBoolean(record.includeReport, 'Sprite mux check includeReport')
  const includeImage =
    record.includeImage === undefined
      ? false
      : requireBoolean(record.includeImage, 'Sprite mux check includeImage')
  const includeSpriteSheet =
    record.includeSpriteSheet === undefined
      ? false
      : requireBoolean(record.includeSpriteSheet, 'Sprite mux check includeSpriteSheet')
  const includePerLine =
    record.includePerLine === undefined
      ? false
      : requireBoolean(record.includePerLine, 'Sprite mux check includePerLine')

  const overwrite =
    record.overwrite === undefined
      ? false
      : requireBoolean(record.overwrite, 'Sprite mux check overwrite')
  const resume =
    record.resume === undefined ? false : requireBoolean(record.resume, 'Sprite mux check resume')
  if (target === 'isolated' && resume) {
    throw new Error(
      'Sprite mux check resume is only supported for target "primary"; omit resume or use target "primary".'
    )
  }

  let exportPath: string | undefined
  if (record.exportPath !== undefined) {
    const value = requireString(record.exportPath, 'Sprite mux check exportPath')
    if (value.length > 4096) {
      throw new Error('Sprite mux check exportPath must be 4096 characters or fewer.')
    }
    if (value.includes('\0')) {
      throw new Error('Sprite mux check exportPath must not contain NUL bytes.')
    }
    if (!/\.json$/i.test(value)) {
      throw new Error('Sprite mux check exportPath must be a project-relative .json path.')
    }
    if (isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value)) {
      throw new Error('Sprite mux check exportPath must be project-relative, not absolute.')
    }
    exportPath = value
  }
  if (overwrite && exportPath === undefined) {
    throw new Error(
      'Sprite mux check overwrite:true is only supported with exportPath; set exportPath or omit overwrite.'
    )
  }

  const reportingEnabled = includeReport || exportPath !== undefined
  let reportName: string | undefined
  if (record.reportName !== undefined) {
    if (typeof record.reportName !== 'string') {
      throw new Error('Sprite mux check reportName must be a safe flat name.')
    }
    if (
      record.reportName.length < 1 ||
      record.reportName.length > MAX_REPORT_NAME_LENGTH ||
      !REPORT_NAME_PATTERN.test(record.reportName)
    ) {
      throw new Error(
        `Sprite mux check reportName must be 1-${MAX_REPORT_NAME_LENGTH} characters matching ^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$.`
      )
    }
    if (!reportingEnabled) {
      throw new Error(
        'Sprite mux check reportName requires reporting; set includeReport:true or supply exportPath.'
      )
    }
    reportName = record.reportName
  }

  let snapshot: string | undefined
  if (record.snapshot !== undefined) {
    if (typeof record.snapshot !== 'string' || record.snapshot.length === 0) {
      throw new Error('Sprite mux check snapshot must be a non-empty cache name or .vsf path.')
    }
    if (record.snapshot.length > 4096) {
      throw new Error('Sprite mux check snapshot must be 4096 characters or fewer.')
    }
    if (record.snapshot.includes('\0')) {
      throw new Error('Sprite mux check snapshot must not contain NUL bytes.')
    }
    snapshot = record.snapshot
  }
  if (snapshot !== undefined && target !== 'isolated') {
    throw new Error('Sprite mux check snapshot is only supported for target "isolated".')
  }

  let allowViceVersionMismatch: boolean | undefined
  if (record.allowViceVersionMismatch !== undefined) {
    const value = requireBoolean(
      record.allowViceVersionMismatch,
      'Sprite mux check allowViceVersionMismatch'
    )
    if (snapshot === undefined) {
      throw new Error('Sprite mux check allowViceVersionMismatch is only valid with snapshot.')
    }
    allowViceVersionMismatch = value
  } else if (snapshot !== undefined) {
    allowViceVersionMismatch = false
  }

  let source: SpriteMuxSource | undefined
  if (record.source !== undefined) {
    if (
      record.source !== 'last_build' &&
      record.source !== 'running' &&
      record.source !== 'build_id'
    ) {
      throw new Error('Sprite mux check source must be "last_build", "running" or "build_id".')
    }
    source = record.source
  }
  let buildId: string | undefined
  if (record.buildId !== undefined) {
    buildId = requireString(record.buildId, 'Sprite mux check buildId')
    if (buildId.length > 128) {
      throw new Error('Sprite mux check buildId must be 128 characters or fewer.')
    }
  }
  if (snapshot !== undefined) {
    if (source !== undefined) {
      throw new Error(
        'Sprite mux check snapshot cannot be combined with source; omit source when snapshot is supplied.'
      )
    }
    if (buildId !== undefined) {
      throw new Error(
        'Sprite mux check snapshot cannot be combined with buildId; omit buildId when snapshot is supplied.'
      )
    }
  } else if (target === 'primary') {
    if (buildId !== undefined) {
      throw new Error(
        'Sprite mux check target "primary" cannot select buildId; it uses the live verified running build.'
      )
    }
    if (source !== undefined && source !== 'running') {
      throw new Error(
        'Sprite mux check target "primary" always uses the live running build; use source "running" or omit source.'
      )
    }
  } else {
    const resolvedSource = source ?? 'last_build'
    if (resolvedSource === 'build_id') {
      if (buildId === undefined) {
        throw new Error('Sprite mux check source "build_id" requires buildId.')
      }
    } else if (buildId !== undefined) {
      throw new Error('Sprite mux check buildId requires source "build_id".')
    }
    source = resolvedSource
  }

  const timeoutMs =
    record.timeoutMs === undefined
      ? DEFAULT_SPRITE_MUX_TIMEOUT_MS
      : requireInteger(
          record.timeoutMs,
          'Sprite mux check timeoutMs',
          MIN_SPRITE_MUX_TIMEOUT_MS,
          MAX_SPRITE_MUX_TIMEOUT_MS
        )

  const request: SpriteMuxRequest = {
    target,
    ...(source !== undefined ? { source } : {}),
    ...(buildId !== undefined ? { buildId } : {}),
    ...(snapshot !== undefined ? { snapshot } : {}),
    ...(allowViceVersionMismatch !== undefined ? { allowViceVersionMismatch } : {}),
    frames,
    sampleEveryLines,
    captureSpriteWrites,
    maxWriteEvents,
    sprites,
    roleRules,
    policy,
    limits,
    includeCollisions,
    includeReport,
    includeImage,
    includeSpriteSheet,
    includePerLine,
    ...(reportName !== undefined ? { reportName } : {}),
    ...(exportPath !== undefined ? { exportPath } : {}),
    overwrite,
    resume,
    timeoutMs
  }
  normalizedRequests.add(request)
  return request
}

export function isSpriteMuxMachine(machine: MachineId): machine is 'c64' | 'c128' {
  return machine === 'c64' || machine === 'c128'
}

export function assertSpriteMuxPermissions(
  request: Pick<SpriteMuxRequest, 'snapshot' | 'exportPath'>,
  permissions: ReadonlySet<ToolPermission>
): void {
  if (!permissions.has('emulator-control')) {
    throw new Error(
      'Sprite mux check requires the emulator-control permission; start the server with --emulator-control or --agent.'
    )
  }
  if (request.snapshot !== undefined && !permissions.has('emulator-write')) {
    throw new Error(
      'Sprite mux check snapshot requires the emulator-write permission; start the server with --full or --agent.'
    )
  }
  if (request.exportPath !== undefined && !permissions.has('write')) {
    throw new Error(
      'Sprite mux check project export requires the write permission; start the server with --project-write.'
    )
  }
}

export function inlineSpriteMuxImages(
  generatedPngs: ReadonlyArray<{ name: string; png: Buffer }>,
  includeImage: boolean,
  options: { maxBytes?: number; maxImages?: number } = {}
): {
  images: SpriteMuxInlineImage[]
  imagesOmitted: number
  warnings: string[]
} {
  if (!includeImage) return { images: [], imagesOmitted: 0, warnings: [] }
  const maxBytes = options.maxBytes ?? MAX_INLINE_SPRITE_MUX_IMAGE_BYTES
  const maxImages = options.maxImages ?? MAX_INLINE_SPRITE_MUX_IMAGES
  const images: SpriteMuxInlineImage[] = []
  let imagesOmitted = 0
  const warnings: string[] = []
  for (const candidate of generatedPngs) {
    if (images.length >= maxImages) {
      imagesOmitted += 1
      continue
    }
    if (candidate.png.length > maxBytes) {
      imagesOmitted += 1
      warnings.push(
        `Sprite mux check ${candidate.name} PNG exceeds the 1 MiB inline image cap and was omitted from __mcpImages; use includeReport to store it.`
      )
      continue
    }
    images.push({ data: candidate.png.toString('base64'), mimeType: 'image/png' })
  }
  return { images, imagesOmitted, warnings }
}

function entryAddressFor(
  identity: BuildIdentity,
  labels: Record<string, number>
): number | undefined {
  if (identity.entryFile.toLowerCase().endsWith('.bas')) return undefined
  if (identity.entryAddress !== undefined) return identity.entryAddress
  if (labels.main !== undefined) return labels.main
  const first = Object.keys(labels)[0]
  return first === undefined ? undefined : labels[first]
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

function profileFor(machine: MachineId, videoStandard: VideoStandard): { linesPerFrame: number } {
  if (!isSpriteMuxMachine(machine)) return { linesPerFrame: 0 }
  const profile = machineProfile(machine, videoStandard)
  if (profile.linesPerFrame === null || !profile.supportsVicII) {
    return { linesPerFrame: 0 }
  }
  return { linesPerFrame: profile.linesPerFrame }
}

async function resolveSnapshotRef(
  store: ArtifactStore,
  ref: string
): Promise<{ name?: string; path?: string; originalPath: string }> {
  if (/\.json$/i.test(ref)) {
    throw new Error('Sprite mux check snapshot must target a .vsf snapshot, not a JSON manifest.')
  }
  const pathLike = isAbsolute(ref) || ref.includes('/') || ref.includes('\\')
  if (pathLike) {
    if (!/\.vsf$/i.test(ref)) {
      throw new Error('Sprite mux check snapshot path must end in .vsf.')
    }
    const originalPath = store.resolveRead(ref)
    return { path: ref, originalPath }
  }
  return {
    name: ref,
    originalPath: join(store.root, 'snapshots', `${ref.replace(/\.vsf$/i, '')}.vsf`)
  }
}

async function resolveTarget(
  request: SpriteMuxRequest,
  deps: SpriteMuxDeps,
  warnings: string[]
): Promise<SpriteMuxTargetResolution> {
  if (request.target === 'primary') {
    if (!deps.primary.live) {
      throw new Error(
        'Sprite mux check target "primary" requires a live primary session with a verified running build identity; call run or start first.'
      )
    }
    const identity = deps.primary.runningBuild
    if (identity === undefined) {
      throw new Error(
        'Sprite mux check target "primary" requires a live primary session with a verified running build identity; call run or start first.'
      )
    }
    if (deps.primary.session === undefined) {
      throw new Error('Sprite mux check target "primary" requires the live MCP primary session.')
    }
    if (!isSpriteMuxMachine(identity.machine)) {
      return { unsupported: true, machine: identity.machine, warnings }
    }
    let verified: { prgPath: string; labels: Record<string, number> }
    try {
      verified = await verifyBuildArtifact(deps.store, identity)
    } catch (error) {
      throw new Error(sentence(errorMessage(error)), { cause: error })
    }
    const { linesPerFrame } = profileFor(identity.machine, deps.primary.videoStandard)
    return {
      build: identity,
      labels: verified.labels,
      prgPath: verified.prgPath,
      machine: identity.machine,
      videoStandard: deps.primary.videoStandard,
      ...(deps.primary.model !== undefined ? { model: deps.primary.model } : {}),
      snapshot: null,
      linesPerFrame,
      warnings
    }
  }

  if (request.snapshot !== undefined) {
    const ref = request.snapshot
    let prepared: PreparedSnapshot | undefined
    try {
      const resolvedRef = await resolveSnapshotRef(deps.store, ref)
      prepared =
        resolvedRef.name !== undefined
          ? await prepareSnapshot({ name: resolvedRef.name, store: deps.store })
          : await prepareSnapshot({ path: resolvedRef.path as string, store: deps.store })
      const manifest = prepared.manifest
      if (!isSpriteMuxMachine(manifest.machine)) {
        prepared.cleanup()
        return { unsupported: true, machine: manifest.machine, warnings }
      }
      const originalPath =
        resolvedRef.name !== undefined
          ? join(deps.store.root, 'snapshots', manifest.file)
          : resolvedRef.originalPath
      if (manifest.build === undefined) {
        throw new Error(
          `Sprite mux check snapshot "${ref}" manifest has no build identity; save a build-identified snapshot with snapshot_save or use a build source.`
        )
      }
      let verified: { prgPath: string; labels: Record<string, number> }
      try {
        verified = await verifyBuildArtifact(deps.store, manifest.build)
      } catch (error) {
        throw new Error(sentence(errorMessage(error)), { cause: error })
      }
      if (manifest.build.machine !== manifest.machine) {
        throw new Error(
          `Sprite mux check snapshot "${ref}" build machine "${manifest.build.machine}" does not match snapshot machine "${manifest.machine}".`
        )
      }
      warnings.push(...prepared.warnings)
      const actualVersion =
        deps.viceVersion !== undefined
          ? await deps.viceVersion(manifest.machine)
          : probeViceVersion(manifest.machine)
      const compatibility = validateSnapshotViceCompatibility(
        manifest,
        actualVersion,
        request.allowViceVersionMismatch === true
      )
      if (compatibility.warning !== null) warnings.push(compatibility.warning)
      const { linesPerFrame } = profileFor(manifest.machine, manifest.videoStandard)
      return {
        build: manifest.build,
        labels: verified.labels,
        prgPath: verified.prgPath,
        machine: manifest.machine,
        videoStandard: manifest.videoStandard,
        ...(manifest.model !== undefined ? { model: manifest.model } : {}),
        ...(manifest.sidModel !== undefined ? { sidModel: manifest.sidModel } : {}),
        snapshot: {
          name: manifest.name,
          path: originalPath,
          sha256: prepared.sha256,
          bytes: prepared.bytes
        },
        prepared,
        linesPerFrame,
        warnings
      }
    } catch (error) {
      prepared?.cleanup()
      if (error instanceof Error && error.message.startsWith('Sprite mux check')) throw error
      throw new Error(sentence(errorMessage(error)), { cause: error })
    }
  }

  let identity: BuildIdentity
  const source = request.source ?? 'last_build'
  if (source === 'last_build') {
    const last = deps.lastBuild
    const candidate = last?.ok === true ? last.artifacts.build : undefined
    if (candidate === undefined) {
      throw new Error(
        'Sprite mux check source "last_build" requires a successful last build with a verified build identity; build the project first.'
      )
    }
    identity = candidate
  } else if (source === 'running') {
    if (!deps.primary.live || deps.primary.runningBuild === undefined) {
      throw new Error(
        'Sprite mux check source "running" requires a live primary session with a verified running build identity; call run or start first.'
      )
    }
    identity = deps.primary.runningBuild
  } else {
    try {
      identity = await readBuildManifest(deps.store, request.buildId as string)
    } catch (error) {
      throw new Error(sentence(errorMessage(error)), { cause: error })
    }
  }
  if (!isSpriteMuxMachine(identity.machine)) {
    return { unsupported: true, machine: identity.machine, warnings }
  }
  let verified: { prgPath: string; labels: Record<string, number> }
  try {
    verified = await verifyBuildArtifact(deps.store, identity)
  } catch (error) {
    throw new Error(sentence(errorMessage(error)), { cause: error })
  }
  const { linesPerFrame } = profileFor(identity.machine, deps.defaultVideoStandard)
  const runAddress = entryAddressFor(identity, verified.labels)
  return {
    build: identity,
    labels: verified.labels,
    prgPath: verified.prgPath,
    machine: identity.machine,
    videoStandard: deps.defaultVideoStandard,
    ...(deps.defaultModel !== undefined ? { model: deps.defaultModel } : {}),
    snapshot: null,
    ...(runAddress !== undefined ? { runAddress } : {}),
    linesPerFrame,
    warnings
  }
}

function readStopRegister(registers: ViceRegisterMap, name: string): number | undefined {
  const direct = registers[name]
  if (direct !== undefined) return direct
  const upper = name.toUpperCase()
  for (const [key, value] of Object.entries(registers)) {
    if (key.toUpperCase() === upper) return value
  }
  return undefined
}

function readByte(values: Buffer | number[]): number {
  return values[0] ?? 0
}

function watchedRegisters(): WatchDescriptor[] {
  const descriptors: WatchDescriptor[] = []
  const add = (address: number): void => {
    descriptors.push({
      kind: 'register',
      address,
      register: `$${address.toString(16).padStart(4, '0')}`
    })
  }
  for (let address = 0xd000; address <= 0xd010; address += 1) add(address)
  add(0xd015)
  add(0xd017)
  add(0xd01b)
  add(0xd01c)
  add(0xd01d)
  add(0xd018)
  add(0xdd00)
  for (let index = 0; index < 8; index += 1) {
    descriptors.push({ kind: 'pointer', address: 0, register: `pointer:${index}` })
  }
  return descriptors
}

function watchDescriptorsForScreenBase(screenBase: number): WatchDescriptor[] {
  return watchedRegisters().map((descriptor) => {
    const match = POINTER_WATCH_REGISTER_PATTERN.exec(descriptor.register)
    if (!match) return descriptor
    const index = Number.parseInt(match[1] ?? '0', 10)
    return {
      kind: 'pointer',
      address: screenBase + 0x3f8 + index,
      register: descriptor.register
    }
  })
}

function spriteDataKey(address: number): number {
  return address
}

async function readSpriteDataBytes(
  session: SpriteMuxSession,
  address: number,
  label: string,
  signal: AbortSignal,
  deadline: WallDeadline
): Promise<{ data: Uint8Array; characterRom: boolean }> {
  const characterRom = isVicCharacterRomWindow(address)
  const readAddress = characterRom ? vicCharacterRomAddress(address) : address
  const readBank = characterRom ? 'rom' : 'ram'
  const promise = session.readMemoryBank(readBank, readAddress, readAddress + 62)
  const value = await raceAbort(promise, signal, deadline, label)
  const bytes = Buffer.from(value)
  if (bytes.length < 63) {
    throw new Error(
      `Sprite mux check could not read 63 sprite data bytes at ${formatAddress(address)} (${label}).`
    )
  }
  return { data: new Uint8Array(bytes.subarray(0, 63)), characterRom }
}

function baseWarnings(analysis: SpriteMuxTimelineResult): string[] {
  const warnings: string[] = []
  if (analysis.measurement.writeTrace.truncated) {
    warnings.push(
      'Write trace reached maxWriteEvents; additional sprite register writes were truncated.'
    )
  }
  if (analysis.measurement.writeTrace.pointerTracking === 'screen-base-changed') {
    warnings.push(
      'Pointer tracking is stale: a write to $d018 or $dd00 changed the screen base (screen-base-changed); pointer watchpoints were not re-armed.'
    )
  }
  if (analysis.measurement.missedStops > 0) {
    warnings.push(
      `Line sampling missed ${analysis.measurement.missedStops} requested sample stop(s).`
    )
  }
  if (analysis.measurement.duplicateStops > 0) {
    warnings.push(
      `Line sampling ignored ${analysis.measurement.duplicateStops} duplicate stop notification(s).`
    )
  }
  return warnings
}

/** Render a deterministic sprite-mux timeline PNG. */
export function renderSpriteMuxTimelinePng(input: SpriteMuxTimelinePngInput): SpriteMuxPng {
  if (!Number.isInteger(input.frames) || input.frames < 1) {
    throw new Error('Sprite mux timeline PNG frames must be a positive integer.')
  }
  const columns = Math.max(1, input.frames)
  const width = Math.max(64, 32 + columns * 3)
  const height = Math.max(96, 48 + Math.min(240, input.linesPerFrame))
  const png = new PNG({ width, height })
  const background: [number, number, number] = [18, 20, 28]
  const border: [number, number, number] = [52, 56, 68]
  const text: [number, number, number] = [230, 232, 240]
  const enabledColor: [number, number, number] = [64, 140, 230]
  const swapColor: [number, number, number] = [230, 200, 64]
  const hazardColor: [number, number, number] = [230, 64, 64]
  const okColor: [number, number, number] = [64, 200, 96]
  const plotTop = 24
  const plotHeight = height - 40
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4
      png.data[offset] = background[0]
      png.data[offset + 1] = background[1]
      png.data[offset + 2] = background[2]
      png.data[offset + 3] = 255
    }
  }
  const setPixel = (x: number, y: number, color: [number, number, number]): void => {
    if (x < 0 || y < 0 || x >= width || y >= height) return
    const offset = (y * width + x) * 4
    png.data[offset] = color[0]
    png.data[offset + 1] = color[1]
    png.data[offset + 2] = color[2]
    png.data[offset + 3] = 255
  }
  const fillRect = (
    x: number,
    y: number,
    rectWidth: number,
    rectHeight: number,
    color: [number, number, number]
  ): void => {
    for (let py = y; py < y + rectHeight; py += 1) {
      for (let px = x; px < x + rectWidth; px += 1) setPixel(px, py, color)
    }
  }
  fillRect(0, 0, width, 1, border)
  fillRect(0, height - 1, width, 1, border)
  fillRect(0, 0, 1, height, border)
  fillRect(width - 1, 0, 1, height, border)
  fillRect(8, 8, 10, 8, input.decision === 'GO' ? okColor : hazardColor)
  for (let frame = 0; frame < columns; frame += 1) {
    const row = input.perFrame.find((entry) => entry.frame === frame)
    const x = 16 + frame * 3
    const enabled = row?.maxEnabled ?? 0
    const barHeight = Math.round((Math.min(8, enabled) / 8) * plotHeight)
    fillRect(x, plotTop + plotHeight - barHeight, 2, barHeight, enabledColor)
    if ((row?.swaps ?? 0) > 0) {
      fillRect(x, plotTop, 2, Math.min(plotHeight, 4 + row!.swaps), swapColor)
    }
    if (
      (row?.earlyOverwrites ?? 0) > 0 ||
      (row?.overlappingRanges ?? 0) > 0 ||
      input.drops.some((drop) => drop.frame === frame)
    ) {
      fillRect(x, plotTop + plotHeight - 4, 2, 4, hazardColor)
    }
    if (row?.badlineEligible === true) {
      fillRect(x, plotTop + plotHeight - 8, 2, 2, text)
    }
  }
  if (input.totals.totalSwaps > 0) {
    fillRect(width - 14, 8, 6, 6, swapColor)
  }
  if (input.totals.totalDrops > 0) {
    fillRect(width - 24, 8, 6, 6, hazardColor)
  }
  const bytes = PNG.sync.write(png, { colorType: 6 })
  return {
    png: bytes,
    width,
    height,
    sha256: createHash('sha256').update(bytes).digest('hex')
  }
}

/** Render a deterministic contact sheet of observed sprite slots. */
export function renderSpriteMuxSheetPng(input: SpriteMuxSheetPngInput): SpriteMuxPng {
  const sources = input.slots.map((slot) => {
    const data = input.spriteData[spriteDataKey(slot.dataAddress)]
    return {
      data: Buffer.from(data ?? new Uint8Array(63)),
      address: slot.dataAddress,
      pointer: slot.pointer,
      color: (slot.pointer + slot.slot) % 16,
      multicolor: slot.multicolor,
      expandX: slot.expandX,
      expandY: slot.expandY
    }
  })
  const rendered = renderSprites(sources, {
    scale: 2,
    multicolorColors: [1, 2],
    backgroundColor: 0,
    columns: 4,
    bank: 'ram'
  })
  return {
    png: rendered.png,
    width: rendered.width,
    height: rendered.height,
    sha256: createHash('sha256').update(rendered.png).digest('hex')
  }
}

interface OwnedSamplingState {
  rawSamples: SpriteLineSample[]
  rawWrites: SpriteRegisterWrite[]
  collisionSamples: SpriteMuxCollisionSample[]
  spriteData: Record<number, Uint8Array>
  totalWriteHits: number
  pointerStaleWriteSeen: boolean
  characterRomWarningAdded: boolean
  firstSampleSlots: Array<SpriteConfiguration & { slot: number }>
  samplesCollected: number
}

function composeAnalysis(
  request: SpriteMuxRequest,
  linesPerFrame: number,
  state: OwnedSamplingState
): SpriteMuxTimelineResult {
  return analyzeSpriteTimeline({
    samples: state.rawSamples,
    writeEvents: state.rawWrites,
    frames: request.frames,
    linesPerFrame,
    sampleEveryLines: request.sampleEveryLines,
    spriteData: state.spriteData,
    rules: request.roleRules,
    policy: request.policy,
    limits: request.limits,
    includePerLine: request.includePerLine,
    maxWriteEvents: request.maxWriteEvents,
    captureSpriteWrites: request.captureSpriteWrites
  })
}

function deterministicReportProjection(value: unknown, key?: string): unknown {
  if (Array.isArray(value)) return value.map((entry) => deterministicReportProjection(entry))
  if (isRecord(value)) {
    const projected: Record<string, unknown> = {}
    for (const [entryKey, entryValue] of Object.entries(value)) {
      if (entryKey === 'deterministicHash') continue
      projected[entryKey] = deterministicReportProjection(entryValue, entryKey)
    }
    return projected
  }
  if (typeof value === 'string') {
    const normalized = value.replace(/\\/g, '/')
    const reportAssets = /(?:^|\/)reports\/[^/]+\/assets\/(.+)$/.exec(normalized)
    if (reportAssets !== null) {
      return `assets/${reportAssets[1]}`
    }
    if (key === 'path' || key === 'ref') {
      const assetsMarker = '/assets/'
      const assetsIndex = normalized.lastIndexOf(assetsMarker)
      if (assetsIndex >= 0) {
        return `assets/${normalized.slice(assetsIndex + assetsMarker.length)}`
      }
      if (key === 'path' && (normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized))) {
        const parts = normalized.split('/')
        return `assets/${parts[parts.length - 1] ?? ''}`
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

async function writePngArtifact(
  store: ArtifactStore,
  kind: 'frames',
  name: string,
  png: Buffer
): Promise<SpriteMuxArtifact> {
  const ref = await store.write(kind, name, png)
  return { path: ref.path, bytes: ref.bytes, sha256: ref.sha256 }
}

function formatUtcStamp(date: Date): string {
  return date
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z')
}

function cacheArtifactName(kind: 'timeline' | 'sheet', date: Date, random: () => string): string {
  const suffix = String(random())
    .replace(/[^A-Za-z0-9_-]+/g, '')
    .slice(0, 24)
  const safeSuffix = suffix.length > 0 ? suffix : randomUUID().replaceAll('-', '').slice(0, 8)
  const base = kind === 'timeline' ? 'sprite-mux-timeline' : 'sprite-mux-sheet'
  return `${base}-${formatUtcStamp(date)}-${safeSuffix}.png`
}

async function resumeAndWait(
  session: SpriteMuxSession,
  signal: AbortSignal,
  deadline: WallDeadline,
  detail: string
): Promise<StopInfo> {
  throwIfAborted(signal, deadline)
  if (typeof session.run !== 'function' || typeof session.waitForStop !== 'function') {
    throw new Error(
      'The emulator session does not support run/waitForStop for sprite mux sampling.'
    )
  }
  const remaining = Math.max(1, Math.ceil(deadline.remainingMs()))
  const stopped = session.waitForStop(remaining)
  stopped.catch(() => undefined)
  const running = session.run()
  running.catch(() => undefined)
  const runFailure = running.then(
    () => new Promise<never>(() => undefined),
    (error) => Promise.reject(error)
  )
  runFailure.catch(() => undefined)
  try {
    try {
      return await raceAbort(Promise.race([stopped, runFailure]), signal, deadline, detail)
    } catch (error) {
      if (error instanceof Error && STOP_TIMEOUT_PATTERN.test(error.message)) {
        throw new Error(
          `Sprite mux check timed out while ${detail}; increase timeoutMs or reduce frames.`,
          {
            cause: error
          }
        )
      }
      throw error
    }
  } finally {
    stopped.catch(() => undefined)
    running.catch(() => undefined)
    runFailure.catch(() => undefined)
  }
}

async function waitForEntryStop(
  session: SpriteMuxSession,
  entryCheckpoint: number,
  signal: AbortSignal,
  deadline: WallDeadline
): Promise<void> {
  if (typeof session.waitForStop !== 'function' || typeof session.run !== 'function') {
    throw new Error(
      'The emulator session does not support runToEntry or waitForStop for program entry.'
    )
  }
  let currentWait: Promise<StopInfo> | undefined
  let runTracked: Promise<void> | undefined
  try {
    let runDone = false
    currentWait = session.waitForStop(Math.max(1, Math.ceil(deadline.remainingMs())))
    currentWait.catch(() => undefined)
    runTracked = session.run().then(
      () => {
        runDone = true
      },
      (error) => {
        runDone = true
        throw error
      }
    )
    runTracked.catch(() => undefined)
    const runFailure = runTracked.then(
      () => new Promise<never>(() => undefined),
      (error) => Promise.reject(error)
    )
    runFailure.catch(() => undefined)
    for (;;) {
      const stop = await raceAbort(
        Promise.race([currentWait, runFailure]),
        signal,
        deadline,
        'waiting for program entry'
      )
      if (stop.checkpoint === entryCheckpoint) {
        await raceAbort(runTracked, signal, deadline, 'waiting for program entry')
        return
      }
      if (stop.checkpoint === undefined && !runDone) {
        throwIfAborted(signal, deadline)
        currentWait = session.waitForStop(Math.max(1, Math.ceil(deadline.remainingMs())))
        currentWait.catch(() => undefined)
        continue
      }
      throw new Error(
        `Sprite mux check saw an unexpected stop before the program entry (PC ${formatAddress(stop.pc)}); remove other breakpoints and watchpoints and retry.`
      )
    }
  } finally {
    currentWait?.catch(() => undefined)
    runTracked?.catch(() => undefined)
  }
}

function knownRequestedMachine(
  request: SpriteMuxRequest,
  deps: SpriteMuxDeps
): MachineId | undefined {
  if (request.target === 'primary') {
    if (!deps.primary.live) return undefined
    return deps.primary.runningBuild?.machine
  }
  if (request.snapshot !== undefined) return undefined
  const source = request.source ?? 'last_build'
  if (source === 'last_build') {
    const candidate = deps.lastBuild?.ok === true ? deps.lastBuild.artifacts.build : undefined
    return candidate?.machine
  }
  if (source === 'running') {
    if (!deps.primary.live) return undefined
    return deps.primary.runningBuild?.machine
  }
  return undefined
}

/** Run the sprite multiplexer trace/check tool against isolated VICE or primary. */
export async function runSpriteMuxCheck(
  rawRequest: unknown,
  deps: SpriteMuxDeps
): Promise<SpriteMuxCheckResult> {
  const request =
    typeof rawRequest === 'object' && rawRequest !== null && normalizedRequests.has(rawRequest)
      ? (rawRequest as SpriteMuxRequest)
      : parseSpriteMuxRequest(rawRequest)
  assertSpriteMuxPermissions(request, deps.permissions)

  const now = deps.now ?? (() => new Date())
  const wallClock = deps.wallClock ?? Date.now
  const cleanupGraceMs = deps.cleanupGraceMs ?? SPRITE_MUX_CLEANUP_GRACE_MS
  const signal = deps.signal ?? new AbortController().signal
  const reportDate = now()
  const reportingEnabled = request.includeReport || request.exportPath !== undefined
  const knownMachine = knownRequestedMachine(request, deps)
  if (knownMachine !== undefined && !isSpriteMuxMachine(knownMachine)) {
    return {
      supported: false,
      machine: knownMachine,
      reason: UNSUPPORTED_SPRITE_MUX_MACHINE_MESSAGE
    }
  }

  let exportRelative: string | undefined
  const preflightWarnings: string[] = []
  let resolved: ResolvedSpriteMuxTarget | undefined
  let prepared: PreparedSnapshot | undefined
  let runId: string | undefined
  try {
    const resolution = await resolveTarget(request, deps, preflightWarnings)
    if ('unsupported' in resolution) {
      return {
        supported: false,
        machine: resolution.machine,
        reason: UNSUPPORTED_SPRITE_MUX_MACHINE_MESSAGE
      }
    }
    resolved = resolution
    prepared = resolved.prepared
    if (!isSpriteMuxMachine(resolved.machine)) {
      const { machine } = resolved
      prepared?.cleanup()
      prepared = undefined
      return {
        supported: false,
        machine,
        reason: UNSUPPORTED_SPRITE_MUX_MACHINE_MESSAGE
      }
    }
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
    if (reportingEnabled) {
      if (request.reportName !== undefined) {
        runId = request.reportName
        let existing: Awaited<ReturnType<typeof lstat>> | null = null
        try {
          existing = await lstat(join(deps.store.root, 'reports', runId))
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
        if (existing !== null) {
          throw new Error(
            `Sprite mux check report bundle "${runId}" already exists; choose another reportName or remove the existing run.`
          )
        }
      } else {
        const generate = (): string =>
          generateRunId(
            'sprite_mux_check',
            reportDate,
            deps.newId ?? (() => randomUUID().replaceAll('-', '').slice(0, 8))
          )
        runId = generate()
        let existingRunDir: Awaited<ReturnType<typeof lstat>> | null = null
        for (let attempt = 0; attempt < 5; attempt += 1) {
          try {
            existingRunDir = await lstat(join(deps.store.root, 'reports', runId))
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
            existingRunDir = null
          }
          if (existingRunDir === null) break
          runId = generate()
        }
        if (existingRunDir !== null) {
          throw new Error(
            `Could not allocate a unique sprite mux check report bundle under reports/ for run "${runId}".`
          )
        }
      }
    }
    try {
      validateSamplePlan(request.frames, resolved.linesPerFrame, request.sampleEveryLines)
    } catch (error) {
      throw new Error(`Sprite mux check ${sentence(errorMessage(error))}`, { cause: error })
    }
  } catch (error) {
    prepared?.cleanup()
    throw error
  }

  const target = resolved
  const linesPerFrame = target.linesPerFrame
  const targets: Array<{ frame: number; line: number }> = []
  for (let frame = 0; frame < request.frames; frame += 1) {
    for (let line = 0; line < linesPerFrame; line += request.sampleEveryLines) {
      targets.push({ frame, line })
    }
  }
  const deadline = createWallDeadline(request.timeoutMs, wallClock)
  const warnings: string[] = [...preflightWarnings]
  const state: OwnedSamplingState = {
    rawSamples: [],
    rawWrites: [],
    collisionSamples: [],
    spriteData: {},
    totalWriteHits: 0,
    pointerStaleWriteSeen: false,
    characterRomWarningAdded: false,
    firstSampleSlots: [],
    samplesCollected: 0
  }

  let session: SpriteMuxSession | undefined
  let control: SpriteMuxControlLike | undefined
  let workspace: string | undefined
  let workerCopy: { path: string; cleanup(): void } | undefined
  let delimiterId: number | undefined
  const ownedCheckpoints = new Map<number, 'sprite' | 'entry'>()
  const watchByCheckpoint = new Map<number, WatchDescriptor>()
  let armedScreenBase: number | undefined
  let watchpointArmCount = 0
  let watchpointsFullyArmed = false
  let status: SpriteMuxStatus = 'completed'
  let failureMessage: string | undefined
  let primaryWasRunning = false
  let primaryPauseState: { wasRunning: boolean } | undefined

  const ensureNoAbort = (): void => throwIfAborted(signal, deadline)
  const bounded = async <T>(label: string, operation: () => Promise<T>): Promise<T> => {
    ensureNoAbort()
    return await raceAbort(operation(), signal, deadline, `sprite_mux_check ${label}`)
  }
  const createCheckpointBounded = async (
    options: CheckpointOptions,
    detail: string
  ): Promise<number> => {
    let pending: Promise<number> | undefined
    try {
      const id = await raceAbort(
        (async () => {
          pending = createOwnedCheckpoint(session as SpriteMuxSession, 'sprite', options, {
            rearmable: true
          })
          return await pending
        })(),
        signal,
        deadline,
        `sprite_mux_check ${detail}`
      )
      ownedCheckpoints.set(id, 'sprite')
      return id
    } catch (error) {
      if (pending !== undefined) {
        void pending.then(
          async (lateId) => {
            if (session !== undefined) {
              await deleteOwnedCheckpoint(session, 'sprite', lateId).catch(() => undefined)
            }
          },
          () => undefined
        )
      }
      throw error
    }
  }

  const currentFrameRef = { value: 0 }
  const collectedByLine = new Map<number, SpriteLineSample>()

  const collectSample = async (
    frame: number,
    line: number,
    cycle: number,
    isFirst: boolean
  ): Promise<{ sample: SpriteLineSample; screenBase: number }> => {
    const targetMachine = target.machine as 'c64' | 'c128'
    const registerBytes = await bounded('sampling VIC-II registers', () =>
      (session as SpriteMuxSession).readMemory(0xd000, 0xd01d, true)
    )
    const registers = Buffer.alloc(0x30, 0)
    for (let index = 0; index <= 0x1d; index += 1) registers[index] = registerBytes[index] ?? 0
    const ciaBytes = await bounded('sampling CIA2 VIC bank registers', () =>
      (session as SpriteMuxSession).readMemory(0xdd00, 0xdd02, true)
    )
    const cia2 = Buffer.from([ciaBytes[0] ?? 0])
    const cia2Ddr = Buffer.from([ciaBytes[2] ?? 0])
    const preview = decodeVicState(
      targetMachine,
      registers,
      cia2,
      cia2Ddr,
      Buffer.alloc(0x400),
      target.videoStandard
    )
    if (!preview.supported) throw new Error(UNSUPPORTED_SPRITE_MUX_MACHINE_MESSAGE)
    for (const warning of preview.warnings) {
      if (!warnings.includes(warning)) warnings.push(warning)
    }
    const pointerStart = preview.screenAddress + 0x3f8
    let pointerBytes: Buffer
    try {
      const value = await bounded('sampling sprite pointers', () =>
        (session as SpriteMuxSession).readMemoryBank('ram', pointerStart, pointerStart + 7)
      )
      pointerBytes = Buffer.from(value)
    } catch (error) {
      if (isRunAbortedError(error)) throw error
      throw new Error(
        `Sprite mux check could not read the sprite pointer table at ${formatAddress(pointerStart)}: ${sentence(errorMessage(error))}`,
        { cause: error }
      )
    }
    const screen = Buffer.alloc(0x400, 0)
    for (let index = 0; index < 8; index += 1) {
      screen[0x3f8 + index] = pointerBytes[index] ?? 0
    }
    const decoded = decodeVicState(
      targetMachine,
      registers,
      cia2,
      cia2Ddr,
      screen,
      target.videoStandard
    )
    if (!decoded.supported) throw new Error(UNSUPPORTED_SPRITE_MUX_MACHINE_MESSAGE)
    if (isFirst) armedScreenBase = decoded.screenAddress
    const pointerBaseChanged =
      !isFirst && armedScreenBase !== undefined && decoded.screenAddress !== armedScreenBase
    const slots: Array<SpriteConfiguration & { slot: number }> = []
    for (const slot of request.sprites) {
      const sprite = decoded.sprites[slot]
      if (!sprite) continue
      const pointer = decoded.raw[`spritePointer${slot}`] ?? screen[0x3f8 + slot] ?? 0
      const dataAddress = decoded.vicBank * 0x4000 + pointer * 64
      let data = state.spriteData[spriteDataKey(dataAddress)]
      if (data === undefined) {
        const read = await readSpriteDataBytes(
          session as SpriteMuxSession,
          dataAddress,
          `sampling sprite ${slot} data`,
          signal,
          deadline
        )
        data = read.data
        state.spriteData[spriteDataKey(dataAddress)] = data
        if (read.characterRom && !state.characterRomWarningAdded) {
          state.characterRomWarningAdded = true
          warnings.push(
            'Sprite data block(s) in the VIC character-ROM window were read through the ROM bank because the VIC sees character ROM there rather than underlying RAM.'
          )
        }
      }
      const config = deriveSpriteConfiguration({
        x: sprite.x,
        y: sprite.y,
        pointer,
        dataAddress,
        expandX: sprite.expandX,
        expandY: sprite.expandY,
        multicolor: sprite.multicolor,
        priority: sprite.priority,
        enabled: sprite.enabled,
        data,
        linesPerFrame
      })
      slots.push({ slot, ...config })
    }
    if (request.includeCollisions) {
      const latch = await bounded('reading sprite collision latches', () =>
        (session as SpriteMuxSession).readMemory(0xd01e, 0xd01f, true)
      )
      state.collisionSamples.push({
        frame,
        line,
        cycle,
        spriteSprite: (latch[0] ?? 0) & 0xff,
        spriteBackground: (latch[1] ?? 0) & 0xff
      })
    }
    const sample: SpriteLineSample = {
      frame,
      line,
      sampleIndex: state.rawSamples.length,
      slots: slots.map((entry) => ({ ...entry })),
      ...(pointerBaseChanged ? { pointerBaseChanged: true } : {})
    }
    return { sample, screenBase: decoded.screenAddress }
  }

  const armWatchpoints = async (screenBase: number): Promise<void> => {
    if (!request.captureSpriteWrites) return
    const descriptors = watchDescriptorsForScreenBase(screenBase)
    for (const descriptor of descriptors) {
      const id = await createCheckpointBounded(
        {
          start: descriptor.address,
          end: descriptor.address,
          operation: 0x02,
          stop: true,
          enabled: true,
          temporary: false
        },
        `arming watchpoint ${descriptor.register}`
      )
      watchByCheckpoint.set(id, descriptor)
      watchpointArmCount += 1
    }
    watchpointsFullyArmed = descriptors.length === SPRITE_MUX_ARMED_WATCHPOINTS
    throwIfAborted(signal, deadline)
  }

  const waitForTarget = async (
    targetIndex: number
  ): Promise<{
    kind: 'collected' | 'missed'
    line: number
    cycle: number
    screenBase?: number
  }> => {
    const targetPoint = targets[targetIndex] as { frame: number; line: number }
    await bounded(`arming raster condition for line ${targetPoint.line}`, async () => {
      if (session?.setCondition === undefined) {
        throw new Error('The emulator session does not support raster checkpoint conditions.')
      }
      await session.setCondition(delimiterId as number, rasterCondition(targetPoint.line))
    })
    for (;;) {
      const stop = await resumeAndWait(
        session as SpriteMuxSession,
        signal,
        deadline,
        `waiting for raster line ${targetPoint.line}`
      )
      let registers = stop.registers ?? {}
      let line = readStopRegister(registers, 'LIN')
      let cycle = readStopRegister(registers, 'CYC')
      let pc = stop.pc ?? readStopRegister(registers, 'PC')
      if (line === undefined || cycle === undefined || pc === undefined) {
        registers = await bounded('reading stop registers', () =>
          (session as SpriteMuxSession).registers()
        )
        line = line ?? readStopRegister(registers, 'LIN') ?? 0
        cycle = cycle ?? readStopRegister(registers, 'CYC') ?? 0
        pc = pc ?? readStopRegister(registers, 'PC') ?? 0
      }
      if (stop.checkpoint !== delimiterId) {
        const descriptor =
          stop.checkpoint === undefined ? undefined : watchByCheckpoint.get(stop.checkpoint)
        if (descriptor === undefined) {
          throw new Error(
            stop.checkpoint === undefined
              ? `Sprite mux check saw an unexpected stop at PC ${formatAddress(pc ?? 0)} without a checkpoint; remove other breakpoints and watchpoints and retry.`
              : `Sprite mux check saw an unexpected stop at checkpoint ${stop.checkpoint} (PC ${formatAddress(pc ?? 0)}); remove other breakpoints and watchpoints and retry.`
          )
        }
        const frame = currentFrameRef.value
        state.totalWriteHits += 1
        const valueBytes =
          descriptor.kind === 'pointer'
            ? await bounded(`reading ${descriptor.register} value`, () =>
                (session as SpriteMuxSession).readMemoryBank(
                  'ram',
                  descriptor.address,
                  descriptor.address
                )
              )
            : await bounded(`reading ${descriptor.register} value`, () =>
                (session as SpriteMuxSession).readMemory(
                  descriptor.address,
                  descriptor.address,
                  true
                )
              )
        const value =
          descriptor.kind === 'pointer' ? readByte(valueBytes as Buffer) : (valueBytes[0] ?? 0)
        if (descriptor.address === 0xd018 || descriptor.address === 0xdd00) {
          state.pointerStaleWriteSeen = true
        }
        const event: SpriteRegisterWrite = {
          seq: state.totalWriteHits,
          frame,
          line: line ?? 0,
          cycle: cycle ?? 0,
          pc: pc ?? 0,
          register: descriptor.register,
          value
        }
        if (state.rawWrites.length < request.maxWriteEvents + 1) {
          state.rawWrites.push(event)
        } else if (state.pointerStaleWriteSeen) {
          const overflowIndex = request.maxWriteEvents
          const currentOverflow = state.rawWrites[overflowIndex]
          if (
            currentOverflow !== undefined &&
            currentOverflow.register !== '$d018' &&
            currentOverflow.register !== '$dd00'
          ) {
            state.rawWrites[overflowIndex] = event
          }
        }
        continue
      }
      const observedLine = line ?? 0
      const observedCycle = cycle ?? 0
      if (observedLine !== targetPoint.line) {
        const duplicateSample = collectedByLine.get(observedLine)
        if (duplicateSample !== undefined) {
          state.rawSamples.push({
            ...duplicateSample,
            sampleIndex: state.rawSamples.length
          })
          continue
        }
        return { kind: 'missed', line: observedLine, cycle: observedCycle }
      }
      const firstCollected = armedScreenBase === undefined
      const { sample, screenBase } = await collectSample(
        targetPoint.frame,
        targetPoint.line,
        observedCycle,
        firstCollected
      )
      state.rawSamples.push(sample)
      state.samplesCollected += 1
      collectedByLine.set(targetPoint.line, sample)
      currentFrameRef.value = targetPoint.frame
      if (firstCollected) {
        state.firstSampleSlots = sample.slots.map((entry) => ({ ...entry }))
        await armWatchpoints(screenBase)
      }
      return { kind: 'collected', line: observedLine, cycle: observedCycle, screenBase }
    }
  }

  try {
    const preAbort = abortCause(signal, deadline)
    if (preAbort !== null) {
      status = preAbort === 'timeout' ? 'timeout' : 'cancelled'
      failureMessage =
        preAbort === 'timeout'
          ? `Sprite mux check timed out after ${request.timeoutMs} ms.`
          : 'Sprite mux check was cancelled.'
    } else if (request.target === 'isolated') {
      session = deps.createSession()
      if (target.snapshot !== null) {
        workspace = await mkdtemp(join(tmpdir(), 'commodore-sprite-mux-'))
        const copy = await bounded('copying verified snapshot', () =>
          copyVerifiedSnapshotForWorkers(target.prepared as PreparedSnapshot, workspace as string)
        )
        workerCopy = { path: copy.path, cleanup: copy.cleanup }
        const workerPrepared: PreparedSnapshot = {
          ...(target.prepared as PreparedSnapshot),
          path: copy.path,
          sha256: copy.sha256,
          bytes: copy.bytes
        }
        await bounded('starting temporary emulator', () =>
          (session as SpriteMuxSession).start({
            machine: target.machine,
            headless: true,
            textMonitor: false,
            videoStandard: target.videoStandard === 'PAL' ? 'pal' : 'ntsc',
            ...(target.model !== undefined ? { model: target.model } : {}),
            ...(target.sidModel !== undefined ? { sidModel: target.sidModel } : {})
          })
        )
        control = deps.createControl?.({
          session,
          machine: target.machine,
          videoStandard: target.videoStandard,
          artifacts: deps.store
        })
        if (control?.restorePreparedSnapshot !== undefined) {
          await bounded('restoring snapshot', () =>
            control!.restorePreparedSnapshot!(workerPrepared)
          )
        } else {
          await bounded('restoring snapshot', () =>
            restorePreparedSnapshot(
              session as unknown as Parameters<typeof restorePreparedSnapshot>[0],
              control as unknown as Parameters<typeof restorePreparedSnapshot>[1],
              workerPrepared
            )
          )
        }
      } else {
        const useEntryBreakpoint = target.machine === 'c64' && target.runAddress !== undefined
        await bounded('starting temporary emulator', () =>
          (session as SpriteMuxSession).start({
            machine: target.machine,
            prgPath: target.prgPath,
            headless: true,
            textMonitor: false,
            videoStandard: target.videoStandard === 'PAL' ? 'pal' : 'ntsc',
            build: target.build,
            buildStore: deps.store,
            ...(target.runAddress !== undefined ? { runAddress: target.runAddress } : {}),
            ...(useEntryBreakpoint && target.runAddress !== undefined
              ? { breakpointAddr: target.runAddress }
              : {}),
            ...(target.model !== undefined ? { model: target.model } : {})
          })
        )
        control = deps.createControl?.({
          session,
          machine: target.machine,
          videoStandard: target.videoStandard,
          artifacts: deps.store
        })
        if (useEntryBreakpoint) {
          const entryCheckpoint = session.checkpoint
          if (entryCheckpoint !== undefined) {
            if (supportsRunToEntry(session)) {
              await bounded('waiting for program entry', () =>
                session!.runToEntry!(Math.max(1, deadline.remainingMs()))
              )
            } else {
              ownedCheckpoints.set(entryCheckpoint, 'entry')
              await waitForEntryStop(session, entryCheckpoint, signal, deadline)
              await bounded('removing entry checkpoint', () =>
                deleteOwnedCheckpoint(session as SpriteMuxSession, 'entry', entryCheckpoint)
              )
              ownedCheckpoints.delete(entryCheckpoint)
            }
          }
        }
      }
      if (typeof session.pause === 'function') {
        await bounded('halting temporary emulator', () => session!.pause!())
      }
    } else {
      session = deps.primary.session
      control = deps.primary.control
      if (session === undefined) {
        throw new Error('Sprite mux check target "primary" requires the live MCP primary session.')
      }
      if (control?.pausePrimary !== undefined) {
        primaryPauseState = await bounded('pausing primary session', () => control!.pausePrimary!())
        primaryWasRunning = primaryPauseState.wasRunning
      } else {
        primaryWasRunning = session.state === 'running'
        if (primaryWasRunning && typeof session.pause === 'function') {
          await bounded('pausing primary session', () => session!.pause!())
        }
        primaryPauseState = { wasRunning: primaryWasRunning }
      }
    }

    if (status === 'completed') {
      delimiterId = await createCheckpointBounded(
        {
          start: 0x0000,
          end: 0xffff,
          operation: 0x04,
          stop: true,
          enabled: true,
          temporary: false
        },
        'arming the raster frame delimiter'
      )
      if (
        request.target === 'isolated' &&
        target.snapshot === null &&
        target.machine === 'c64' &&
        target.runAddress !== undefined
      ) {
        await bounded('aligning after program entry', async () => {
          if (session?.setCondition === undefined) {
            throw new Error('The emulator session does not support raster checkpoint conditions.')
          }
          await session.setCondition(delimiterId as number, rasterCondition(1))
        })
        const alignmentStop = await resumeAndWait(
          session as SpriteMuxSession,
          signal,
          deadline,
          'waiting for post-entry raster line 1'
        )
        let alignmentRegisters = alignmentStop.registers ?? {}
        let alignmentLine = readStopRegister(alignmentRegisters, 'LIN')
        let alignmentPc = alignmentStop.pc ?? readStopRegister(alignmentRegisters, 'PC')
        if (alignmentLine === undefined || alignmentPc === undefined) {
          alignmentRegisters = await bounded('reading alignment stop registers', () =>
            (session as SpriteMuxSession).registers()
          )
          alignmentLine = alignmentLine ?? readStopRegister(alignmentRegisters, 'LIN') ?? 0
          alignmentPc = alignmentPc ?? readStopRegister(alignmentRegisters, 'PC') ?? 0
        }
        if (alignmentStop.checkpoint !== delimiterId) {
          throw new Error(
            alignmentStop.checkpoint === undefined
              ? `Sprite mux check saw an unexpected stop at PC ${formatAddress(alignmentPc ?? 0)} without a checkpoint while aligning to raster line 1; remove other breakpoints and watchpoints and retry.`
              : `Sprite mux check saw an unexpected stop at checkpoint ${alignmentStop.checkpoint} (PC ${formatAddress(alignmentPc ?? 0)}) while aligning to raster line 1; remove other breakpoints and watchpoints and retry.`
          )
        }
        if ((alignmentLine ?? 0) !== 1) {
          throw new Error(
            `Sprite mux check saw an unexpected alignment stop at raster line ${alignmentLine ?? 0} (PC ${formatAddress(alignmentPc ?? 0)}); expected line 1 at the raster delimiter, so remove other breakpoints and retry.`
          )
        }
      }
      for (let targetIndex = 0; targetIndex < targets.length; targetIndex += 1) {
        await waitForTarget(targetIndex)
      }
    }
  } catch (error) {
    const cause = abortCause(signal, deadline)
    if (cause !== null) {
      status = cause === 'timeout' ? 'timeout' : 'cancelled'
      failureMessage =
        cause === 'timeout'
          ? `Sprite mux check timed out after ${request.timeoutMs} ms.`
          : 'Sprite mux check was cancelled.'
    } else if (isRunAbortedError(error)) {
      status = error.cause === 'timeout' ? 'timeout' : 'cancelled'
      failureMessage = error.message
    } else {
      status = 'failed'
      failureMessage = sentence(errorMessage(error))
    }
  } finally {
    const cleanupIssues: string[] = []
    const cleanupOutcome = await runBoundedCleanup(
      'sprite_mux_check cleanup',
      async () => {
        const safe = async (label: string, action: () => Promise<void> | void): Promise<void> => {
          try {
            await action()
          } catch (error) {
            cleanupIssues.push(`${label}: ${sentence(errorMessage(error))}`)
          }
        }
        if (session !== undefined) {
          const owned = [...ownedCheckpoints.entries()].reverse()
          for (const [id, owner] of owned) {
            await safe(`removing checkpoint ${id}`, () =>
              deleteOwnedCheckpoint(session as SpriteMuxSession, owner, id)
            )
            ownedCheckpoints.delete(id)
          }
        }
        if (request.target === 'isolated' && session !== undefined) {
          await safe('stopping temporary emulator', () => session!.stop())
        } else if (request.target === 'primary' && session !== undefined) {
          if (session.state === 'running' && typeof session.pause === 'function') {
            await safe('leaving primary stopped', () => session!.pause!())
          }
        }
        await safe('cleaning snapshot copy', () => {
          workerCopy?.cleanup()
        })
        await safe('cleaning prepared snapshot', () => {
          prepared?.cleanup()
        })
        if (workspace !== undefined) {
          await safe('removing temporary workspace', () =>
            rm(workspace as string, { recursive: true, force: true })
          )
        }
      },
      cleanupGraceMs
    )
    if (!cleanupOutcome.ok) {
      cleanupIssues.push(cleanupOutcome.error ?? 'Cleanup failed.')
    }
    for (const issue of cleanupIssues) {
      const message = `Sprite mux check cleanup failed: ${issue}`
      warnings.push(message)
    }
    if (cleanupIssues.length > 0 && status === 'completed') {
      status = 'failed'
      failureMessage = `Sprite mux check cleanup failed: ${cleanupIssues.join('; ')}`
    }
  }

  const analysis = composeAnalysis(request, linesPerFrame, state)
  const actualArmedWatchpoints = request.captureSpriteWrites ? watchpointArmCount : 0
  if (
    request.captureSpriteWrites &&
    (!watchpointsFullyArmed || analysis.measurement.writeTrace.armed !== actualArmedWatchpoints)
  ) {
    analysis.measurement.writeTrace.armed = actualArmedWatchpoints
    analysis.measurement.writeTrace.complete = false
    const lineComplete =
      analysis.measurement.samplesCollected === analysis.measurement.samplesRequested
    analysis.measurement.complete = lineComplete && analysis.measurement.writeTrace.complete
    warnings.push(
      `Write trace did not arm all ${SPRITE_MUX_ARMED_WATCHPOINTS} watchpoints (armed ${actualArmedWatchpoints}); writeTrace is incomplete.`
    )
  } else if (!request.captureSpriteWrites) {
    analysis.measurement.writeTrace.armed = 0
  }
  const extraWarnings = baseWarnings(analysis)
  for (const warning of extraWarnings) {
    if (!warnings.includes(warning)) warnings.push(warning)
  }
  if (request.includeCollisions && !warnings.includes(SPRITE_MUX_COLLISION_WARNING)) {
    warnings.push(SPRITE_MUX_COLLISION_WARNING)
  }
  if (
    state.pointerStaleWriteSeen &&
    analysis.measurement.writeTrace.pointerTracking !== 'screen-base-changed'
  ) {
    // The model normally derives this from the write event; keep generation honest if the
    // stale write fell outside the stored trace cap.
    warnings.push(
      'Pointer tracking is stale: a write to $d018 or $dd00 changed the screen base (screen-base-changed); pointer watchpoints were not re-armed.'
    )
  }

  const timelineGenerated = request.includeImage || reportingEnabled
  const sheetGenerated = request.includeSpriteSheet
  let timelinePng: SpriteMuxPng | undefined
  let sheetPng: SpriteMuxPng | undefined
  if (timelineGenerated) {
    timelinePng = renderSpriteMuxTimelinePng({
      frames: request.frames,
      linesPerFrame,
      videoStandard: target.videoStandard,
      policy: analysis.policy,
      decision: analysis.decision,
      perFrame: analysis.perFrame,
      swaps: analysis.swaps,
      drops: analysis.drops,
      totals: analysis.totals
    })
  }
  if (sheetGenerated) {
    const sheetSlots =
      state.firstSampleSlots.length > 0
        ? state.firstSampleSlots
        : request.sprites.map((slot) => ({
            slot,
            x: 0,
            y: 0,
            pointer: 0,
            dataAddress: 0,
            expandX: false,
            expandY: false,
            multicolor: false,
            priority: false,
            enabled: false,
            widthPx: 24,
            heightPx: 21,
            visibleLineStart: 1,
            visibleLineEnd: 21,
            dataSha256: createHash('sha256').update(Buffer.alloc(63)).digest('hex')
          }))
    sheetPng = renderSpriteMuxSheetPng({
      slots: sheetSlots,
      spriteData: state.spriteData
    })
  }

  const candidates: Array<{ name: string; png: Buffer }> = []
  if (timelinePng !== undefined) candidates.push({ name: 'timeline.png', png: timelinePng.png })
  if (sheetPng !== undefined) candidates.push({ name: 'sprite-sheet.png', png: sheetPng.png })
  const inline = inlineSpriteMuxImages(candidates, request.includeImage, {
    ...(deps.inlineImageMaxBytes !== undefined ? { maxBytes: deps.inlineImageMaxBytes } : {}),
    ...(deps.inlineImageMaxImages !== undefined ? { maxImages: deps.inlineImageMaxImages } : {})
  })
  for (const warning of inline.warnings) {
    if (!warnings.includes(warning)) warnings.push(warning)
  }

  let timelineArtifact: SpriteMuxArtifact | null = null
  let sheetArtifact: SpriteMuxArtifact | null = null
  let reportPath: string | null = null

  if (reportingEnabled) {
    const reportRunId = runId as string
    const assets: Array<{ name: string; bytes: Buffer }> = []
    if (timelinePng !== undefined) {
      assets.push({ name: 'timeline.png', bytes: timelinePng.png })
      timelineArtifact = {
        path: join(deps.store.root, 'reports', reportRunId, 'assets', 'timeline.png'),
        bytes: timelinePng.png.length,
        sha256: timelinePng.sha256
      }
    }
    if (sheetPng !== undefined) {
      assets.push({ name: 'sprite-sheet.png', bytes: sheetPng.png })
      sheetArtifact = {
        path: join(deps.store.root, 'reports', reportRunId, 'assets', 'sprite-sheet.png'),
        bytes: sheetPng.png.length,
        sha256: sheetPng.sha256
      }
    }
    reportPath = join(deps.store.root, 'reports', reportRunId, 'report.json')
  }

  const resultBase = {
    schemaVersion: 1 as const,
    tool: 'sprite_mux_check' as const,
    status,
    ok: status === 'completed' && analysis.decision === 'GO',
    supported: true as const,
    build: target.build,
    serverVersion: deps.serverVersion,
    machine: target.machine as 'c64' | 'c128',
    videoStandard: target.videoStandard,
    target: request.target,
    frames: request.frames,
    sampleEveryLines: request.sampleEveryLines,
    measurement: analysis.measurement,
    policy: analysis.policy,
    decision: analysis.decision,
    scope: analysis.scope,
    roleCoverage: analysis.roleCoverage,
    limits: analysis.limits,
    summary: analysis.summary,
    perFrame: analysis.perFrame,
    ...(analysis.perLine !== undefined ? { perLine: analysis.perLine } : {}),
    swaps: analysis.swaps,
    drops: analysis.drops,
    violations: analysis.violations,
    totals: analysis.totals,
    fallback: analysis.fallback,
    ...(request.includeCollisions
      ? {
          collisions: {
            observed: true as const,
            samples: state.collisionSamples.map((entry) => ({ ...entry })),
            cumulativeLatchCaveat: true as const,
            warning: SPRITE_MUX_COLLISION_WARNING
          }
        }
      : {}),
    artifacts: { timelinePng: timelineArtifact, spriteSheet: sheetArtifact },
    imagesOmitted: inline.imagesOmitted,
    reportPath,
    ...(request.exportPath !== undefined ? { exportPath: request.exportPath } : {}),
    ...(status === 'timeout' || status === 'cancelled' ? { partial: true as const } : {}),
    ...(status !== 'completed'
      ? {
          error: {
            code: status,
            message:
              failureMessage ??
              (status === 'timeout'
                ? `Sprite mux check timed out after ${request.timeoutMs} ms.`
                : status === 'cancelled'
                  ? 'Sprite mux check was cancelled.'
                  : 'Sprite mux check failed.')
          }
        }
      : {}),
    warnings: [...new Set(warnings)]
  }

  if (reportingEnabled) {
    const reportRunId = runId as string
    const assets: Array<{ name: string; bytes: Buffer }> = []
    if (timelinePng !== undefined) assets.push({ name: 'timeline.png', bytes: timelinePng.png })
    if (sheetPng !== undefined) assets.push({ name: 'sprite-sheet.png', bytes: sheetPng.png })
    const evidence = assets.map((asset) => `reports/${reportRunId}/assets/${asset.name}`)
    const reportManifest: ReportManifestCore = {
      schemaVersion: 1,
      kind: 'sprite_mux_check',
      tool: 'sprite_mux_check',
      runId: reportRunId,
      title:
        `Sprite mux check: ${request.frames} frame(s) on ${target.machine} ${target.videoStandard}`.slice(
          0,
          200
        ),
      createdAt: reportDate.toISOString(),
      serverVersion: deps.serverVersion,
      build: target.build,
      machine: target.machine,
      videoStandard: target.videoStandard,
      status: status as ReportStatus,
      ok: resultBase.ok,
      summary: {
        target: request.target,
        frames: request.frames,
        sampleEveryLines: request.sampleEveryLines,
        policy: analysis.policy,
        decision: analysis.decision,
        scope: analysis.scope,
        roleCoverage: analysis.roleCoverage,
        totalSwaps: analysis.totals.totalSwaps,
        totalDrops: analysis.totals.totalDrops,
        totalViolations: analysis.totals.violations,
        partial: status === 'timeout' || status === 'cancelled'
      },
      warnings: [...resultBase.warnings]
    }
    const reportPayload: Record<string, unknown> = {
      payload: { ...resultBase, reportPath },
      evidence
    }
    const reportForHash = { ...reportManifest, ...reportPayload }
    const hash = reportHash(reportForHash)
    try {
      const written = await writeFlatReportBundle(deps.store, {
        runId: reportRunId,
        manifest: reportManifest,
        payload: { ...reportPayload, deterministicHash: hash },
        ...(assets.length > 0 ? { assets } : {})
      })
      reportPath = written.reportPath
    } catch (error) {
      throw new Error(
        `Sprite mux check could not write its report: ${sentence(errorMessage(error))}`,
        { cause: error }
      )
    }
    if (request.exportPath !== undefined && exportRelative !== undefined) {
      try {
        const bytes = await readFile(reportPath as string)
        await writeProjectExport(deps.projectDir, exportRelative, bytes, {
          overwrite: request.overwrite
        })
      } catch (error) {
        throw new Error(
          `Sprite mux check could not export its report: ${sentence(errorMessage(error))}`,
          { cause: error }
        )
      }
    }
  } else {
    if (timelinePng !== undefined) {
      timelineArtifact = await writePngArtifact(
        deps.store,
        'frames',
        cacheArtifactName('timeline', reportDate, deps.newId ?? (() => randomUUID())),
        timelinePng.png
      )
    }
    if (sheetPng !== undefined) {
      sheetArtifact = await writePngArtifact(
        deps.store,
        'frames',
        cacheArtifactName('sheet', reportDate, deps.newId ?? (() => randomUUID())),
        sheetPng.png
      )
    }
  }

  const result: SpriteMuxResult = {
    ...resultBase,
    artifacts: { timelinePng: timelineArtifact, spriteSheet: sheetArtifact },
    ...(request.includeImage && inline.images.length > 0 ? { __mcpImages: inline.images } : {}),
    imagesOmitted: inline.imagesOmitted,
    reportPath,
    warnings: [...new Set(resultBase.warnings)],
    ...(status === 'timeout' || status === 'cancelled' ? { partial: true as const } : {})
  }

  if (request.target === 'primary' && session !== undefined) {
    const stateForResume = primaryPauseState ?? { wasRunning: primaryWasRunning }
    const succeeded = status === 'completed'
    if (control?.resumePrimary !== undefined) {
      await control.resumePrimary(stateForResume, {
        resume: request.resume,
        succeeded
      })
    } else if (
      succeeded &&
      request.resume &&
      stateForResume.wasRunning &&
      typeof session.run === 'function'
    ) {
      await session.run()
    }
    if (!succeeded || !request.resume) {
      if (session.state === 'running' && typeof session.pause === 'function') {
        await session.pause().catch(() => undefined)
      }
    }
  }

  return result
}
