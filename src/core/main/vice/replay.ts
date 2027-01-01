// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import {
  chmod,
  link,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  unlink
} from 'node:fs/promises'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { PNG } from 'pngjs'
import type { BuildIdentity, MachineId } from '../../shared/types'
import type { ArtifactStore } from './artifacts'
import { verifyBuildArtifact, validateBuildIdentityObject } from './buildStore'
import { writeProjectExport } from './projectExport'
import type { CheckpointOptions, ViceRegisterMap, ViceResource } from './client'
import { rasterCondition } from './conditions'
import {
  createOwnedCheckpoint,
  deleteOwnedCheckpoint,
  supportsRunToEntry,
  type InternalCheckpointOwner
} from './checkpoints'
import type {
  ControlFrameAdvanceObservation,
  ControlJoystickObservation,
  TimingSnapshot
} from './control'
import { FrameStepper, type FrameHost, type FrameStop } from './frames'
import { machineProfile, type MachineProfile, type VideoStandard } from './machineProfiles'
import type { StopInfo, ViceSessionStartOptions } from './session'
import { parseSnapshotManifest, type SnapshotManifest } from './snapshot'
import { cpuFlagsEqual } from './cpuFlags'
import { entryAddressForBuild } from '../build/entryPoint'
import {
  expandReplayEvents,
  serializeReplayCompact,
  validateReplayEvents,
  validateReplayKeys
} from './replayEvents'

export const REPLAY_SCHEMA_VERSION = 1
export const MAX_REPLAY_FRAMES = 1_000_000
export const MAX_REPLAY_EVENTS = 1_000_000
export const MAX_REPLAY_JSON_BYTES = 16 * 1024 * 1024
export const MAX_REPLAY_PRESS_FRAMES = 600
export const MAX_REPLAY_ID_LENGTH = 80
export const MAX_REPLAY_NAME_LENGTH = 120
export const MAX_LIVE_REPLAY_CHECKPOINTS = 1024
export const KEYBOARD_MATRIX_UNAVAILABLE_MESSAGE =
  'Keyboard replay requires a verified keyboard_matrix capability, which is unavailable in this VICE build because KEYBOARD_FEED only fills the KERNAL keyboard buffer and there is no verified public matrix injection; use joystick-only replays or type_text for BASIC/editor input.'

const MACHINES: ReadonlySet<MachineId> = new Set(['c64', 'c128', 'vic20', 'pet', 'plus4'])
const VIDEO_STANDARDS: ReadonlySet<VideoStandard> = new Set(['PAL', 'NTSC'])
const SHA256_PATTERN = /^[0-9a-f]{64}$/
const REPLAY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const REPLAY_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._ -]*$/
const SNAPSHOT_SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/
const REGISTER_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,31}$/
const FILE_MODE = 0o600
const DIRECTORY_MODE = 0o700

const REPLAY_FIELDS = [
  'schemaVersion',
  'id',
  'name',
  'createdAt',
  'serverVersion',
  'build',
  'machine',
  'videoStandard',
  'model',
  'cropMode',
  'boundaryLine',
  'start',
  'frames',
  'events',
  'checkpoints'
] as const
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
const CHECKPOINT_FIELDS = ['frame', 'memory', 'screenSha256', 'registers'] as const
const MEMORY_HASH_FIELDS = ['start', 'end', 'sha256'] as const

/** One recorded input event anchored at a frame boundary relative to the start. */
export interface ReplayEvent {
  frame: number
  sequence: number
  type: 'joystick' | 'keyboard'
  port?: 1 | 2
  action: 'set' | 'press' | 'release'
  mask?: number
  keys?: string[]
  frames?: number
  /** Compact v2 repeat count (1..1000, default 1). */
  repeat?: number
  /** Compact v2 repeat spacing, required iff repeat > 1. */
  everyFrames?: number
}

export interface ReplayMemoryHash {
  start: number
  end: number
  sha256: string
}

export interface ReplayCheckpoint {
  frame: number
  memory?: ReplayMemoryHash[]
  screenSha256?: string
  registers?: Record<string, number>
}

/** Selectors accepted by `record_checkpoint` before actual evidence is captured. */
export interface ReplayCheckpointSelection {
  memory?: Array<{ start: number; end: number }>
  screen?: boolean
  registers?: string[]
}

export type ReplayStart =
  | { kind: 'fresh' }
  | {
      kind: 'snapshot'
      snapshot: string
      snapshotSha256?: string
      snapshotBuildId?: string
    }

export interface InputReplay {
  schemaVersion: 1 | 2
  id: string
  name?: string
  createdAt: string
  serverVersion: string
  build: BuildIdentity
  machine: MachineId
  videoStandard: VideoStandard
  model?: string
  cropMode?: 'legacy' | 'standard'
  boundaryLine: number
  start: ReplayStart
  frames: number
  events: ReplayEvent[]
  checkpoints: ReplayCheckpoint[]
}

export interface ReplayTimelineEvent extends ReplayEvent {
  synthetic?: boolean
}

export interface ReplayCheckpointMismatch {
  frame: number
  checkpointIndex: number
  kind: 'memory' | 'screen' | 'register' | 'frame'
  start?: number
  end?: number
  register?: string
  expected: string | number
  actual: string | number | null
}

export interface ReplayExecutionSummary {
  ok: boolean
  passed?: boolean
  framesAdvanced: number
  eventsApplied: number
  checkpointsChecked: number
  mismatches?: ReplayCheckpointMismatch[]
  firstMismatch?: ReplayCheckpointMismatch
  verificationMode?: 'state' | 'timeline_only'
  stateVerified?: boolean
  checkpointsSkipped?: number
  finalCheckpointChecked?: boolean
  warnings?: string[]
}

export interface ReplayRuntime {
  applyJoystick(port: 1 | 2, action: 'set' | 'release', mask: number): Promise<void>
  advanceFrames(count: number): Promise<void>
  readMemory(start: number, end: number): Promise<Buffer>
  registers(): Promise<Record<string, number>>
  screenshot(cropMode?: 'legacy' | 'standard'): Promise<Buffer>
  releaseInputs?(): Promise<void>
}

export interface ReplayKeyboardBackend {
  supported: boolean
  reason?: string
  down(keys: string[]): Promise<void>
  up(keys: string[]): Promise<void>
  releaseAll?(): Promise<void>
}

export const DEFAULT_UNSUPPORTED_KEYBOARD: ReplayKeyboardBackend = {
  supported: false,
  reason: KEYBOARD_MATRIX_UNAVAILABLE_MESSAGE,
  async down() {
    throw new Error(KEYBOARD_MATRIX_UNAVAILABLE_MESSAGE)
  },
  async up() {
    throw new Error(KEYBOARD_MATRIX_UNAVAILABLE_MESSAGE)
  }
}

function assertObject(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON object.`)
  }
  return value as Record<string, unknown>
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

function requireString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${label} must be a non-empty string.`)
  }
  return value
}

function requireInteger(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${label} must be an integer between ${min} and ${max}.`)
  }
  return value
}

function requireSha256(value: unknown, label: string): string {
  if (typeof value !== 'string' || !SHA256_PATTERN.test(value)) {
    throw new Error(`${label} must be 64 lowercase hexadecimal characters.`)
  }
  return value
}

export function sha256Hex(data: Buffer | Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex')
}

export function validateReplayId(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error('Replay id must be a non-empty string.')
  }
  if (value.length > MAX_REPLAY_ID_LENGTH) {
    throw new Error(`Replay id must be ${MAX_REPLAY_ID_LENGTH} characters or fewer.`)
  }
  if (!REPLAY_ID_PATTERN.test(value) || value.includes('..')) {
    throw new Error(
      'Replay id may only contain letters, digits, ".", "_" and "-" and must not contain "..".'
    )
  }
  return value
}

export function validateReplayName(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error('Replay name must be a non-empty string.')
  }
  if (value.length > MAX_REPLAY_NAME_LENGTH) {
    throw new Error(`Replay name must be ${MAX_REPLAY_NAME_LENGTH} characters or fewer.`)
  }
  if (
    value.trim() !== value ||
    value === '.' ||
    value === '..' ||
    !REPLAY_NAME_PATTERN.test(value) ||
    value.includes('..')
  ) {
    throw new Error(
      'Replay name may only contain letters, digits, spaces, ".", "_" and "-" without traversal.'
    )
  }
  return value
}

export function validateReplaySnapshotRef(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error('Replay snapshot reference must be a non-empty string.')
  }
  if (value.includes('\0')) {
    throw new Error('Replay snapshot reference must not contain NUL bytes.')
  }
  if (value.length > 200) {
    throw new Error('Replay snapshot reference must be 200 characters or fewer.')
  }
  if (value.startsWith('/') || value.startsWith('\\') || /^[A-Za-z]:/.test(value)) {
    throw new Error('Replay snapshot reference must be confined to the snapshot directories.')
  }
  if (value.includes('\\')) {
    throw new Error('Replay snapshot reference must use forward slashes only.')
  }
  const segments = value.split('/')
  for (const segment of segments) {
    if (
      segment === '' ||
      segment === '.' ||
      segment === '..' ||
      !SNAPSHOT_SEGMENT_PATTERN.test(segment)
    ) {
      throw new Error(
        'Replay snapshot reference must be a safe confined snapshot name or relative path.'
      )
    }
  }
  if (segments.length > 1 && !/\.vsf$/i.test(value)) {
    throw new Error('Replay snapshot paths must end in .vsf.')
  }
  return value
}

function validateBuild(value: unknown): BuildIdentity {
  const raw = assertObject(value, 'Replay build')
  rejectUnknown(raw, BUILD_FIELDS, 'Replay build')
  return validateBuildIdentityObject(raw, 'Replay build')
}

function validateStart(value: unknown): ReplayStart {
  const record = assertObject(value, 'Replay start')
  if (record.kind === 'fresh') {
    rejectUnknown(record, ['kind'], 'Replay start')
    return { kind: 'fresh' }
  }
  if (record.kind === 'snapshot') {
    rejectUnknown(record, ['kind', 'snapshot', 'snapshotSha256', 'snapshotBuildId'], 'Replay start')
    const snapshot = validateReplaySnapshotRef(record.snapshot)
    const start: ReplayStart = { kind: 'snapshot', snapshot }
    if (record.snapshotSha256 !== undefined) {
      start.snapshotSha256 = requireSha256(record.snapshotSha256, 'Replay snapshotSha256')
    }
    if (record.snapshotBuildId !== undefined) {
      start.snapshotBuildId = requireSha256(record.snapshotBuildId, 'Replay snapshotBuildId')
    }
    return start
  }
  throw new Error('Replay start kind must be "fresh" or "snapshot".')
}

function validateCheckpoints(value: unknown, frames: number): ReplayCheckpoint[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new Error('Replay checkpoints must be an array.')
  if (value.length > MAX_REPLAY_EVENTS) {
    throw new Error(`Replay checkpoints may contain at most ${MAX_REPLAY_EVENTS} entries.`)
  }
  const checkpoints: ReplayCheckpoint[] = []
  let previousFrame = -1
  for (let index = 0; index < value.length; index += 1) {
    const label = `Replay checkpoint ${index}`
    const raw = assertObject(value[index], label)
    rejectUnknown(raw, CHECKPOINT_FIELDS, label)
    const frame = requireInteger(raw.frame, `${label} frame`, 0, frames)
    if (frame < previousFrame) {
      throw new Error(`${label} frame must not be less than the previous checkpoint frame.`)
    }
    const checkpoint: ReplayCheckpoint = { frame }
    if (raw.memory !== undefined) {
      if (!Array.isArray(raw.memory)) throw new Error(`${label} memory must be an array.`)
      if (raw.memory.length > 4096) {
        throw new Error(`${label} memory may contain at most 4096 ranges.`)
      }
      const memory: ReplayMemoryHash[] = []
      for (let rangeIndex = 0; rangeIndex < raw.memory.length; rangeIndex += 1) {
        const rangeLabel = `${label} memory range ${rangeIndex}`
        const range = assertObject(raw.memory[rangeIndex], rangeLabel)
        rejectUnknown(range, MEMORY_HASH_FIELDS, rangeLabel)
        const start = requireInteger(range.start, `${rangeLabel} start`, 0, 0xffff)
        const end = requireInteger(range.end, `${rangeLabel} end`, 0, 0xffff)
        if (start > end) {
          throw new Error(`${rangeLabel} start must be less than or equal to end.`)
        }
        const sha256 = requireSha256(range.sha256, `${rangeLabel} sha256`)
        memory.push({ start, end, sha256 })
      }
      checkpoint.memory = memory
    }
    if (raw.screenSha256 !== undefined) {
      checkpoint.screenSha256 = requireSha256(raw.screenSha256, `${label} screenSha256`)
    }
    if (raw.registers !== undefined) {
      const rawRegisters = assertObject(raw.registers, `${label} registers`)
      const entries = Object.entries(rawRegisters)
      if (entries.length > 64) {
        throw new Error(`${label} registers may contain at most 64 registers.`)
      }
      const registers: Record<string, number> = {}
      for (const [name, registerValue] of entries) {
        if (!REGISTER_PATTERN.test(name)) {
          throw new Error(`${label} register name "${name}" is not valid.`)
        }
        registers[name] = requireInteger(registerValue, `${label} register "${name}"`, 0, 0xffff)
      }
      checkpoint.registers = registers
    }
    checkpoints.push(checkpoint)
    previousFrame = frame
  }
  return checkpoints
}

/**
 * Strictly validate a live `record_checkpoint` selector object. Callers never
 * supply hashes, paths, or frame numbers; at least one meaningful selector is
 * required before the recorder or emulator is touched.
 */
export function validateReplayCheckpointSelection(value: unknown): ReplayCheckpointSelection {
  const record = assertObject(value, 'Replay checkpoint selector')
  rejectUnknown(record, ['memory', 'screen', 'registers'], 'Replay checkpoint selector')
  const selection: ReplayCheckpointSelection = {}
  if (record.memory !== undefined) {
    if (!Array.isArray(record.memory)) {
      throw new Error('Replay checkpoint selector memory must be an array.')
    }
    if (record.memory.length === 0 || record.memory.length > 64) {
      throw new Error('Replay checkpoint selector memory must contain 1 to 64 ranges.')
    }
    const memory: Array<{ start: number; end: number }> = []
    let totalBytes = 0
    for (let index = 0; index < record.memory.length; index += 1) {
      const label = `Replay checkpoint selector memory range ${index}`
      const range = assertObject(record.memory[index], label)
      rejectUnknown(range, ['start', 'end'], label)
      const start = requireInteger(range.start, `${label} start`, 0, 0xffff)
      const end = requireInteger(range.end, `${label} end`, 0, 0xffff)
      if (start > end) {
        throw new Error(`${label} start must be less than or equal to end.`)
      }
      totalBytes += end - start + 1
      if (totalBytes > 65_536) {
        throw new Error('Replay checkpoint selector memory may read at most 65,536 bytes.')
      }
      memory.push({ start, end })
    }
    selection.memory = memory
  }
  if (record.screen !== undefined) {
    if (typeof record.screen !== 'boolean') {
      throw new Error('Replay checkpoint selector screen must be a boolean.')
    }
    selection.screen = record.screen
  }
  if (record.registers !== undefined) {
    if (!Array.isArray(record.registers)) {
      throw new Error('Replay checkpoint selector registers must be an array.')
    }
    if (record.registers.length === 0 || record.registers.length > 64) {
      throw new Error('Replay checkpoint selector registers must contain 1 to 64 names.')
    }
    const seen = new Set<string>()
    const registers: string[] = []
    for (const entry of record.registers) {
      if (typeof entry !== 'string' || !REGISTER_PATTERN.test(entry)) {
        throw new Error('Replay checkpoint selector register names must be valid CPU register names.')
      }
      const upper = entry.toUpperCase()
      if (seen.has(upper)) {
        throw new Error(`Replay checkpoint selector registers contain a duplicate "${entry}".`)
      }
      seen.add(upper)
      registers.push(entry)
    }
    selection.registers = registers
  }
  const meaningful =
    (selection.memory !== undefined && selection.memory.length > 0) ||
    selection.screen === true ||
    (selection.registers !== undefined && selection.registers.length > 0)
  if (!meaningful) {
    throw new Error(
      'Replay checkpoint selector must include memory, screen: true, or registers.'
    )
  }
  return selection
}

export function hasReplayCheckpointAssertions(
  checkpoint: Pick<ReplayCheckpoint, 'memory' | 'screenSha256' | 'registers'>
): boolean {
  return (
    (checkpoint.memory !== undefined && checkpoint.memory.length > 0) ||
    checkpoint.screenSha256 !== undefined ||
    (checkpoint.registers !== undefined && Object.keys(checkpoint.registers).length > 0)
  )
}

function normalizeReplay(value: unknown): InputReplay {
  const record = assertObject(value, 'Input replay')
  rejectUnknown(record, REPLAY_FIELDS, 'Input replay')
  if (record.schemaVersion !== 1 && record.schemaVersion !== 2) {
    throw new Error('Replay schemaVersion must be 1 or 2.')
  }
  const schemaVersion = record.schemaVersion as 1 | 2
  const id = validateReplayId(record.id)
  const name = record.name === undefined ? undefined : validateReplayName(record.name)
  const createdAt = requireString(record.createdAt, 'Replay createdAt')
  if (Number.isNaN(Date.parse(createdAt))) {
    throw new Error('Replay createdAt must be a valid ISO date.')
  }
  const serverVersion = requireString(record.serverVersion, 'Replay serverVersion')
  const build = validateBuild(record.build)
  if (typeof record.machine !== 'string' || !MACHINES.has(record.machine as MachineId)) {
    throw new Error(`Replay machine must be one of ${[...MACHINES].join(', ')}.`)
  }
  const machine = record.machine as MachineId
  if (machine !== build.machine) {
    throw new Error(`Replay machine "${machine}" must match the build machine "${build.machine}".`)
  }
  if (
    typeof record.videoStandard !== 'string' ||
    !VIDEO_STANDARDS.has(record.videoStandard as VideoStandard)
  ) {
    throw new Error('Replay videoStandard must be PAL or NTSC.')
  }
  const videoStandard = record.videoStandard as VideoStandard
  let model: string | undefined
  if (record.model !== undefined) {
    model = requireString(record.model, 'Replay model')
    if (model.length > 64 || /[\0\r\n]/.test(model)) {
      throw new Error('Replay model must be a short single-line string.')
    }
  }
  const profile = machineProfile(machine, videoStandard)
  const maxBoundary =
    profile.linesPerFrame === null ? 0xffff : Math.max(1, profile.linesPerFrame - 1)
  const boundaryLine = requireInteger(record.boundaryLine, 'Replay boundaryLine', 1, maxBoundary)
  const start = validateStart(record.start)
  const frames = requireInteger(record.frames, 'Replay frames', 0, MAX_REPLAY_FRAMES)
  let cropMode: 'legacy' | 'standard' | undefined
  if (record.cropMode !== undefined) {
    if (record.cropMode !== 'legacy' && record.cropMode !== 'standard') {
      throw new Error('Replay cropMode must be "legacy" or "standard".')
    }
    cropMode = record.cropMode
  } else if (schemaVersion === 2) {
    cropMode = 'standard'
  }
  const events = validateReplayEvents(record.events as readonly unknown[], {
    maxFrames: frames,
    schemaVersion,
    maxJsonBytes: MAX_REPLAY_JSON_BYTES
  })
  const checkpoints = validateCheckpoints(record.checkpoints, frames)
  const replay: InputReplay = {
    schemaVersion,
    id,
    ...(name !== undefined ? { name } : {}),
    createdAt,
    serverVersion,
    build,
    machine,
    videoStandard,
    ...(model !== undefined ? { model } : {}),
    ...(cropMode !== undefined ? { cropMode } : {}),
    boundaryLine,
    start,
    frames,
    events,
    checkpoints
  }
  const bytes = Buffer.byteLength(serializeReplayCompact(replay), 'utf8')
  if (bytes > MAX_REPLAY_JSON_BYTES) {
    throw new Error('Input replay JSON exceeds the 16 MB limit.')
  }
  return replay
}

export function validateInputReplay(value: unknown): InputReplay {
  return normalizeReplay(value)
}

/**
 * Effective screen crop for a replay: old v1 manifests without cropMode use
 * legacy compatibility, while v2 defaults to standard.
 */
export function effectiveReplayCropMode(
  replay: Pick<InputReplay, 'schemaVersion' | 'cropMode'>
): 'legacy' | 'standard' {
  return replay.cropMode ?? (replay.schemaVersion === 2 ? 'standard' : 'legacy')
}

export function serializeInputReplay(replay: InputReplay): string {
  return serializeReplayCompact(normalizeReplay(replay))
}

export function parseInputReplayJson(input: string | Buffer): InputReplay {
  let text: string
  if (Buffer.isBuffer(input)) {
    if (input.length > MAX_REPLAY_JSON_BYTES) {
      throw new Error('Input replay JSON exceeds the 16 MB limit.')
    }
    text = input.toString('utf8')
  } else {
    if (typeof input !== 'string') throw new Error('Input replay JSON must be a string or Buffer.')
    if (Buffer.byteLength(input, 'utf8') > MAX_REPLAY_JSON_BYTES) {
      throw new Error('Input replay JSON exceeds the 16 MB limit.')
    }
    text = input
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch (error) {
    throw new Error('Input replay contains invalid JSON.', { cause: error })
  }
  return validateInputReplay(parsed)
}

export function orderReplayEvents(events: readonly ReplayEvent[]): ReplayEvent[] {
  const typeRank = (type: ReplayEvent['type']): number => (type === 'joystick' ? 0 : 1)
  return [...events]
    .map((event) => ({ ...event }))
    .sort(
      (left, right) =>
        left.frame - right.frame ||
        typeRank(left.type) - typeRank(right.type) ||
        left.sequence - right.sequence ||
        ((left as { repeatIndex?: number }).repeatIndex ?? 0) -
          ((right as { repeatIndex?: number }).repeatIndex ?? 0)
    )
}

export function expandReplayTimeline(events: readonly ReplayEvent[]): ReplayTimelineEvent[] {
  return expandReplayEvents(events, {
    maxFrames: MAX_REPLAY_FRAMES,
    schemaVersion: 1,
    maxJsonBytes: MAX_REPLAY_JSON_BYTES
  })
}

function lookupRegister(raw: Record<string, number>, name: string): number | undefined {
  if (!Object.prototype.hasOwnProperty.call(raw, name)) {
    const upper = name.toUpperCase()
    for (const key of Object.keys(raw)) {
      if (key.toUpperCase() === upper) {
        return Object.prototype.hasOwnProperty.call(raw, key) ? raw[key] : undefined
      }
    }
    return undefined
  }
  return raw[name]
}

function validRegisterValue(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xffff
}

export function compareReplayCheckpoint(
  checkpoint: ReplayCheckpoint,
  actual: {
    frame: number
    memory?: Array<{ start: number; end: number; sha256: string }>
    screenSha256?: string
    registers?: Record<string, number>
  },
  checkpointIndex: number
): ReplayCheckpointMismatch[] {
  const mismatches: ReplayCheckpointMismatch[] = []
  if (actual.frame !== checkpoint.frame) {
    mismatches.push({
      frame: checkpoint.frame,
      checkpointIndex,
      kind: 'frame',
      expected: checkpoint.frame,
      actual: actual.frame
    })
  }
  const memory = checkpoint.memory ?? []
  const actualMemory = actual.memory ?? []
  for (const expected of memory) {
    const matched = actualMemory.find(
      (entry) => entry.start === expected.start && entry.end === expected.end
    )
    const actualHash = matched?.sha256 ?? ''
    if (expected.sha256 !== actualHash) {
      mismatches.push({
        frame: checkpoint.frame,
        checkpointIndex,
        kind: 'memory',
        start: expected.start,
        end: expected.end,
        expected: expected.sha256,
        actual: actualHash
      })
    }
  }
  if (checkpoint.screenSha256 !== undefined) {
    const actualHash = actual.screenSha256
    if (actualHash === undefined || checkpoint.screenSha256 !== actualHash) {
      mismatches.push({
        frame: checkpoint.frame,
        checkpointIndex,
        kind: 'screen',
        expected: checkpoint.screenSha256,
        actual: actualHash ?? null
      })
    }
  }
  if (checkpoint.registers !== undefined) {
    const actualRegisters = actual.registers ?? {}
    for (const name of Object.keys(checkpoint.registers).sort()) {
      const expected = checkpoint.registers[name] as number
      const value = lookupRegister(actualRegisters, name)
      // VICE 3.9 sets FL bit 5 during undump even though snapshots do not
      // store that bit; normalize only FL so all other register bits stay exact.
      const matches =
        validRegisterValue(value) &&
        (name.toUpperCase() === 'FL' ? cpuFlagsEqual(expected, value) : value === expected)
      if (!matches) {
        mismatches.push({
          frame: checkpoint.frame,
          checkpointIndex,
          kind: 'register',
          register: name,
          expected,
          actual: validRegisterValue(value) ? value : null
        })
      }
    }
  }
  return mismatches
}

function assertNoSymlinkPath(base: string, target: string, label: string): Promise<void> {
  const root = resolve(base)
  const absolute = resolve(target)
  if (!isWithinPath(root, absolute)) {
    return Promise.reject(new Error(`${label} is outside the allowed directory.`))
  }
  const rel = relative(root, absolute)
  const parts = rel === '' ? [] : rel.split(sep)
  return (async () => {
    let current = root
    for (const part of parts) {
      current = join(current, part)
      try {
        const info = await lstat(current)
        if (info.isSymbolicLink()) {
          throw new Error(`${label} uses a symlink, which is not allowed.`)
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') break
        throw error
      }
    }
    const exists = await lstatIfExists(absolute)
    if (exists) {
      const rootReal = await realpath(root)
      const targetReal = await realpath(absolute)
      if (!isWithinPath(rootReal, targetReal)) {
        throw new Error(`${label} resolves outside the allowed directory.`)
      }
    }
  })()
}

function isWithinPath(base: string, candidate: string): boolean {
  const rel = relative(resolve(base), resolve(candidate))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

async function lstatIfExists(path: string): Promise<Awaited<ReturnType<typeof lstat>> | null> {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

async function replayDirectory(store: ArtifactStore, create: boolean): Promise<string | null> {
  const root = resolve(store.root)
  const directory = join(root, 'replays')
  const existing = await lstatIfExists(directory)
  if (!existing) {
    if (!create) return null
    await mkdir(directory, { recursive: true, mode: DIRECTORY_MODE })
    await chmod(directory, DIRECTORY_MODE).catch(() => undefined)
  } else {
    if (existing.isSymbolicLink()) {
      throw new Error('The replays artifact directory uses a symlink, which is not allowed.')
    }
    if (!existing.isDirectory()) {
      throw new Error('The replays artifact path exists but is not a directory.')
    }
  }
  await assertNoSymlinkPath(root, directory, 'The replays artifact directory')
  return directory
}

export async function readReplayArtifact(
  store: ArtifactStore,
  id: string
): Promise<{ replay: InputReplay; path: string; bytes: number; sha256: string }> {
  validateReplayId(id)
  const directory = await replayDirectory(store, false)
  if (directory === null) throw new Error(`Replay "${id}" was not found.`)
  const path = join(directory, `${id}.json`)
  await assertNoSymlinkPath(store.root, path, `Replay "${id}"`)
  const info = await lstatIfExists(path)
  if (!info) throw new Error(`Replay "${id}" was not found.`)
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error(`Replay "${id}" is a symlink or non-regular file.`)
  }
  if (info.size > MAX_REPLAY_JSON_BYTES) {
    throw new Error('Input replay JSON exceeds the 16 MB limit.')
  }
  const raw = await readFile(path)
  const replay = parseInputReplayJson(raw)
  if (replay.id !== id) {
    throw new Error(`Replay file "${id}.json" declares a different id "${replay.id}".`)
  }
  return { replay, path, bytes: raw.length, sha256: sha256Hex(raw) }
}

export interface ReplayWriteResult {
  replay: InputReplay
  path: string
  bytes: number
  sha256: string
  collisionSuffixed: boolean
}

function suffixedId(base: string, suffix: number): string {
  if (suffix === 1) return base
  const tail = `-${suffix}`
  return `${base.slice(0, Math.max(1, MAX_REPLAY_ID_LENGTH - tail.length))}${tail}`
}

/**
 * Install an already-written temporary file at a fresh target without ever
 * replacing an existing path. Uses an atomic hard link first and falls back to
 * exclusive create (`O_CREAT|O_EXCL`) on filesystems without hard links; both
 * paths preserve `EEXIST` so callers can report or retry a collision.
 */
export async function installExclusiveFile(
  temporary: string,
  target: string,
  data: Buffer
): Promise<'linked' | 'written'> {
  try {
    await link(temporary, target)
    await chmod(target, FILE_MODE).catch(() => undefined)
    return 'linked'
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'EPERM' && code !== 'EACCES' && code !== 'ENOSYS' && code !== 'EXDEV') {
      throw error
    }
  }
  const handle = await open(target, 'wx', FILE_MODE)
  try {
    await handle.writeFile(data)
    await handle.chmod(FILE_MODE).catch(() => undefined)
  } catch (error) {
    await handle.close().catch(() => undefined)
    await unlink(target).catch(() => undefined)
    throw error
  }
  await handle.close().catch(() => undefined)
  return 'written'
}

export async function writeReplayArtifact(
  store: ArtifactStore,
  replay: InputReplay
): Promise<ReplayWriteResult> {
  const validated = normalizeReplay(replay)
  const directory = await replayDirectory(store, true)
  if (directory === null) throw new Error('Could not create the replays artifact directory.')
  const baseId = validated.id
  for (let suffix = 1; suffix <= 100_000; suffix += 1) {
    const id = suffixedId(baseId, suffix)
    const target = join(directory, `${id}.json`)
    await assertNoSymlinkPath(store.root, target, `Replay "${id}"`)
    const existing = await lstatIfExists(target)
    if (existing) {
      if (existing.isSymbolicLink()) {
        throw new Error(`Replay "${id}" target is a symlink, which is not allowed.`)
      }
      continue
    }
    const candidate: InputReplay = { ...validated, id }
    const text = serializeInputReplay(candidate)
    const data = Buffer.from(text, 'utf8')
    try {
      await writeProjectExport(store.root, `replays/${id}.json`, data, { overwrite: false })
    } catch (error) {
      if (error instanceof Error && /already exists/i.test(error.message)) continue
      throw error
    }
    return {
      replay: candidate,
      path: target,
      bytes: data.length,
      sha256: sha256Hex(data),
      collisionSuffixed: id !== baseId
    }
  }
  throw new Error('Could not allocate a unique replay id after 100000 attempts.')
}

export interface ReplayMetadata {
  id: string
  name?: string
  createdAt: string
  serverVersion: string
  buildId: string
  machine: MachineId
  videoStandard: VideoStandard
  boundaryLine: number
  frames: number
  eventCount: number
  checkpointCount: number
  bytes: number
  path: string
}

export async function listReplayArtifacts(store: ArtifactStore): Promise<{
  replays: ReplayMetadata[]
  warnings: string[]
}> {
  const directory = await replayDirectory(store, false)
  if (directory === null) return { replays: [], warnings: [] }
  const entries = await readdir(directory, { withFileTypes: true })
  const replays: ReplayMetadata[] = []
  const warnings: string[] = []
  for (const entry of entries) {
    if (!entry.name.endsWith('.json') || entry.isSymbolicLink()) continue
    const id = entry.name.slice(0, -'.json'.length)
    try {
      validateReplayId(id)
      const loaded = await readReplayArtifact(store, id)
      replays.push({
        id: loaded.replay.id,
        ...(loaded.replay.name !== undefined ? { name: loaded.replay.name } : {}),
        createdAt: loaded.replay.createdAt,
        serverVersion: loaded.replay.serverVersion,
        buildId: loaded.replay.build.buildId,
        machine: loaded.replay.machine,
        videoStandard: loaded.replay.videoStandard,
        boundaryLine: loaded.replay.boundaryLine,
        frames: loaded.replay.frames,
        eventCount: loaded.replay.events.length,
        checkpointCount: loaded.replay.checkpoints.length,
        bytes: loaded.bytes,
        path: join('replays', entry.name)
      })
    } catch (error) {
      warnings.push(
        `Skipped replay "${entry.name}": ${error instanceof Error ? error.message : String(error)}`
      )
    }
  }
  replays.sort((left, right) => left.id.localeCompare(right.id))
  return { replays, warnings }
}

export async function deleteReplayArtifact(
  store: ArtifactStore,
  id: string
): Promise<{ id: string; path: string }> {
  validateReplayId(id)
  const directory = await replayDirectory(store, false)
  if (directory === null) throw new Error(`Replay "${id}" was not found.`)
  const path = join(directory, `${id}.json`)
  await assertNoSymlinkPath(store.root, path, `Replay "${id}"`)
  const info = await lstatIfExists(path)
  if (!info) throw new Error(`Replay "${id}" was not found.`)
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error(`Replay "${id}" is a symlink or non-regular file.`)
  }
  await unlink(path)
  return { id, path }
}

export type ReplaySnapshotManifest = SnapshotManifest

export async function resolveReplaySnapshot(
  store: ArtifactStore,
  replay: InputReplay
): Promise<{ path: string; sha256: string; manifest: ReplaySnapshotManifest; warnings: string[] }> {
  if (replay.start.kind !== 'snapshot') {
    throw new Error('Replay does not start from a snapshot.')
  }
  const ref = validateReplaySnapshotRef(replay.start.snapshot)
  let snapshotPath: string
  let base: string
  if (ref.includes('/')) {
    snapshotPath = store.resolveRead(ref)
    base = isWithinPath(store.root, snapshotPath) ? store.root : store.projectDir
  } else {
    const name = ref.replace(/\.vsf$/i, '')
    const snapshotsDir = join(store.root, 'snapshots')
    await mkdir(snapshotsDir, { recursive: true, mode: DIRECTORY_MODE })
    snapshotPath = join(snapshotsDir, `${name}.vsf`)
    base = store.root
  }
  await assertNoSymlinkPath(base, snapshotPath, `Replay snapshot "${ref}"`)
  const info = await lstatIfExists(snapshotPath)
  if (!info) {
    throw new Error(`Replay snapshot "${ref}" was not found; save it with snapshot_save first.`)
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error(`Replay snapshot "${ref}" is a symlink or non-regular file.`)
  }
  const manifestPath = snapshotPath.replace(/\.vsf$/i, '.json')
  await assertNoSymlinkPath(base, manifestPath, `Replay snapshot manifest "${ref}"`)
  const manifestInfo = await lstatIfExists(manifestPath)
  if (!manifestInfo) {
    throw new Error(`Replay snapshot manifest for "${ref}" was not found.`)
  }
  if (manifestInfo.isSymbolicLink() || !manifestInfo.isFile()) {
    throw new Error(`Replay snapshot manifest for "${ref}" is a symlink or non-regular file.`)
  }
  let manifestValue: unknown
  try {
    manifestValue = JSON.parse(await readFile(manifestPath, 'utf8')) as unknown
  } catch (error) {
    throw new Error(`Replay snapshot manifest for "${ref}" contains invalid JSON.`, {
      cause: error
    })
  }
  const parsedManifest = parseSnapshotManifest(manifestValue, ref)
  const manifest = parsedManifest.manifest
  if (manifest.file !== basename(snapshotPath)) {
    throw new Error(
      `Replay snapshot manifest for "${ref}" file "${manifest.file}" does not match snapshot "${basename(snapshotPath)}".`
    )
  }
  const bytes = await readFile(snapshotPath)
  if (bytes.length !== manifest.bytes) {
    throw new Error(
      `Replay snapshot "${ref}" size ${bytes.length} bytes does not match the manifest byte count ${manifest.bytes}.`
    )
  }
  const sha256 = sha256Hex(bytes)
  if (sha256 !== manifest.sha256) {
    throw new Error(
      `Replay snapshot "${ref}" SHA-256 ${sha256} does not match the manifest hash ${manifest.sha256}.`
    )
  }
  if (replay.start.snapshotSha256 !== undefined && replay.start.snapshotSha256 !== sha256) {
    throw new Error(
      `Replay snapshot "${ref}" SHA-256 ${sha256} does not match the replay snapshotSha256 ${replay.start.snapshotSha256}.`
    )
  }
  return { path: snapshotPath, sha256, manifest, warnings: parsedManifest.warnings }
}

function decodeScreenshotDataUrl(dataUrl: string): Buffer {
  const prefix = 'data:image/png;base64,'
  if (!dataUrl.startsWith(prefix)) throw new Error('VICE did not return a PNG screenshot data URL.')
  return Buffer.from(dataUrl.slice(prefix.length), 'base64')
}

export interface ReplayCheckpointActual {
  frame: number
  memory: Array<{ start: number; end: number; sha256: string }>
  screenSha256?: string
  registers?: Record<string, number>
}

function validateReplayScreenshot(bytes: Buffer): Buffer {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
    throw new Error('Replay screenshot evidence must be a non-empty PNG buffer.')
  }
  try {
    PNG.sync.read(bytes)
  } catch (error) {
    throw new Error('Replay screenshot evidence is not a valid PNG.', { cause: error })
  }
  return bytes
}

/**
 * Shared read-only capture helper for verification and live checkpoints.
 * Reads only selected evidence with exact lengths/PNG validation and records
 * the actual frame supplied by the caller (never an expected checkpoint frame).
 */
/**
 * Structural validation for capture selections. Verification derives these
 * from already-normalized persisted checkpoints, so live `record_checkpoint`
 * limits (64 ranges, 65,536 total bytes, case-insensitive register uniqueness)
 * must not be re-applied here; malformed capture evidence still fails closed.
 */
function validateCaptureSelection(value: unknown): ReplayCheckpointSelection {
  const record = assertObject(value, 'Replay checkpoint selector')
  rejectUnknown(record, ['memory', 'screen', 'registers'], 'Replay checkpoint selector')
  const selection: ReplayCheckpointSelection = {}
  if (record.memory !== undefined) {
    if (!Array.isArray(record.memory) || record.memory.length === 0) {
      throw new Error('Replay checkpoint selector memory must be a non-empty array.')
    }
    const memory: Array<{ start: number; end: number }> = []
    for (let index = 0; index < record.memory.length; index += 1) {
      const label = `Replay checkpoint selector memory range ${index}`
      const range = assertObject(record.memory[index], label)
      rejectUnknown(range, ['start', 'end'], label)
      const start = requireInteger(range.start, `${label} start`, 0, 0xffff)
      const end = requireInteger(range.end, `${label} end`, 0, 0xffff)
      if (start > end) {
        throw new Error(`${label} start must be less than or equal to end.`)
      }
      memory.push({ start, end })
    }
    selection.memory = memory
  }
  if (record.screen !== undefined) {
    if (typeof record.screen !== 'boolean') {
      throw new Error('Replay checkpoint selector screen must be a boolean.')
    }
    selection.screen = record.screen
  }
  if (record.registers !== undefined) {
    if (!Array.isArray(record.registers) || record.registers.length === 0) {
      throw new Error('Replay checkpoint selector registers must be a non-empty array.')
    }
    const registers: string[] = []
    for (const entry of record.registers) {
      if (typeof entry !== 'string' || !REGISTER_PATTERN.test(entry)) {
        throw new Error('Replay checkpoint selector register names must be valid CPU register names.')
      }
      registers.push(entry)
    }
    selection.registers = registers
  }
  const meaningful =
    (selection.memory !== undefined && selection.memory.length > 0) ||
    selection.screen === true ||
    (selection.registers !== undefined && selection.registers.length > 0)
  if (!meaningful) {
    throw new Error('Replay checkpoint selector must include memory, screen: true, or registers.')
  }
  return selection
}

export async function captureReplayCheckpointEvidence(options: {
  runtime: Pick<ReplayRuntime, 'readMemory' | 'registers' | 'screenshot'>
  selection: ReplayCheckpointSelection
  frame: number
  cropMode: 'legacy' | 'standard'
  beforeRead?: () => void | Promise<void>
  afterRead?: () => void | Promise<void>
}): Promise<ReplayCheckpoint> {
  const selection = validateCaptureSelection(options.selection)
  const frame = requireInteger(options.frame, 'Replay capture frame', 0, MAX_REPLAY_FRAMES)
  await options.beforeRead?.()

  let memory: ReplayMemoryHash[] | undefined
  if (selection.memory !== undefined) {
    memory = []
    for (const range of selection.memory) {
      const chunks: Buffer[] = []
      for (let address = range.start; address <= range.end; address += 4096) {
        const chunkEnd = Math.min(range.end, address + 4095)
        const chunk = await options.runtime.readMemory(address, chunkEnd)
        if (!Buffer.isBuffer(chunk)) {
          throw new Error('Replay memory capture must return a Buffer.')
        }
        const expectedLength = chunkEnd - address + 1
        if (chunk.length !== expectedLength) {
          throw new Error(
            `Replay memory capture returned ${chunk.length} bytes for range ${address}-${chunkEnd}; expected ${expectedLength}.`
          )
        }
        chunks.push(chunk)
      }
      const bytes = Buffer.concat(chunks)
      const expectedTotal = range.end - range.start + 1
      if (bytes.length !== expectedTotal) {
        throw new Error(
          `Replay memory capture returned ${bytes.length} bytes for range ${range.start}-${range.end}; expected ${expectedTotal}.`
        )
      }
      memory.push({ start: range.start, end: range.end, sha256: sha256Hex(bytes) })
    }
  }

  let screenSha256: string | undefined
  if (selection.screen === true) {
    const screenshot = await options.runtime.screenshot(options.cropMode)
    screenSha256 = sha256Hex(validateReplayScreenshot(screenshot))
  }

  let registers: Record<string, number> | undefined
  if (selection.registers !== undefined) {
    const raw = await options.runtime.registers()
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new Error('Replay register capture must return a register object.')
    }
    registers = {}
    const names = [...selection.registers].sort((left, right) =>
      left.toUpperCase().localeCompare(right.toUpperCase())
    )
    for (const name of names) {
      const value = lookupRegister(raw, name)
      if (!validRegisterValue(value)) {
        throw new Error(`Replay capture register "${name}" is missing or invalid.`)
      }
      registers[name.toUpperCase()] = value
    }
  }

  const checkpoint: ReplayCheckpoint = { frame }
  if (memory !== undefined) checkpoint.memory = memory
  if (screenSha256 !== undefined) checkpoint.screenSha256 = screenSha256
  if (registers !== undefined) checkpoint.registers = registers
  await options.afterRead?.()
  return checkpoint
}

function selectionForCheckpoint(checkpoint: ReplayCheckpoint): ReplayCheckpointSelection {
  const selection: ReplayCheckpointSelection = {}
  if (checkpoint.memory !== undefined && checkpoint.memory.length > 0) {
    selection.memory = checkpoint.memory.map((range) => ({
      start: range.start,
      end: range.end
    }))
  }
  if (checkpoint.screenSha256 !== undefined) selection.screen = true
  if (checkpoint.registers !== undefined && Object.keys(checkpoint.registers).length > 0) {
    selection.registers = Object.keys(checkpoint.registers)
  }
  return selection
}

export async function executeReplay(options: {
  replay: InputReplay
  runtime: ReplayRuntime
  keyboard?: ReplayKeyboardBackend
  verify?: boolean
  allowTimelineOnly?: boolean
}): Promise<ReplayExecutionSummary> {
  const replay = normalizeReplay(options.replay)
  const verify = options.verify === true
  const timeline = expandReplayEvents(replay.events, {
    maxFrames: replay.frames,
    schemaVersion: replay.schemaVersion === 2 ? 2 : 1,
    maxJsonBytes: MAX_REPLAY_JSON_BYTES
  })
  if (timeline.some((event) => event.type === 'keyboard')) {
    if (!options.keyboard || !options.keyboard.supported) {
      throw new Error(KEYBOARD_MATRIX_UNAVAILABLE_MESSAGE)
    }
  }
  const keyboard = options.keyboard ?? DEFAULT_UNSUPPORTED_KEYBOARD
  const eventsByFrame = new Map<number, ReplayTimelineEvent[]>()
  for (const event of timeline) {
    const list = eventsByFrame.get(event.frame) ?? []
    list.push(event)
    eventsByFrame.set(event.frame, list)
  }
  const checkpointsByFrame = new Map<
    number,
    Array<{ checkpoint: ReplayCheckpoint; index: number }>
  >()
  let checkpointsSkipped = 0
  if (verify) {
    for (let index = 0; index < replay.checkpoints.length; index += 1) {
      const checkpoint = replay.checkpoints[index] as ReplayCheckpoint
      if (!hasReplayCheckpointAssertions(checkpoint)) {
        checkpointsSkipped += 1
        continue
      }
      const list = checkpointsByFrame.get(checkpoint.frame) ?? []
      list.push({ checkpoint, index })
      checkpointsByFrame.set(checkpoint.frame, list)
    }
  }

  const heldJoystick = new Map<1 | 2, number>()
  const heldKeys = new Set<string>()
  const mismatches: ReplayCheckpointMismatch[] = []
  let checkpointsChecked = 0
  let eventsApplied = 0
  let currentFrame = 0
  let finalCheckpointChecked = false
  let failure: unknown

  try {
    for (;;) {
      const actions = eventsByFrame.get(currentFrame) ?? []
      for (const event of actions) {
        if (event.type === 'joystick') {
          const port = event.port ?? 2
          const mask = event.mask ?? 0
          if (event.action === 'release') {
            await options.runtime.applyJoystick(port, 'release', 0)
            heldJoystick.delete(port)
          } else {
            await options.runtime.applyJoystick(port, 'set', mask)
            if (mask === 0) heldJoystick.delete(port)
            else heldJoystick.set(port, mask)
          }
        } else {
          const keys = event.keys ?? []
          if (event.action === 'release') {
            await keyboard.up(keys)
            for (const key of keys) heldKeys.delete(key)
          } else {
            await keyboard.down(keys)
            for (const key of keys) heldKeys.add(key)
          }
        }
        eventsApplied += 1
      }

      if (verify) {
        for (const entry of checkpointsByFrame.get(currentFrame) ?? []) {
          if (entry.checkpoint.frame === replay.frames) finalCheckpointChecked = true
          const actual = await captureReplayCheckpointEvidence({
            runtime: options.runtime,
            selection: selectionForCheckpoint(entry.checkpoint),
            frame: currentFrame,
            cropMode: effectiveReplayCropMode(replay)
          })
          checkpointsChecked += 1
          mismatches.push(...compareReplayCheckpoint(entry.checkpoint, actual, entry.index))
        }
      }

      if (currentFrame >= replay.frames) break
      const nextCandidates = [replay.frames]
      for (const frame of eventsByFrame.keys()) {
        if (frame > currentFrame) nextCandidates.push(frame)
      }
      if (verify) {
        for (const frame of checkpointsByFrame.keys()) {
          if (frame > currentFrame) nextCandidates.push(frame)
        }
      }
      const nextFrame = Math.min(...nextCandidates)
      const delta = nextFrame - currentFrame
      if (delta <= 0) break
      await options.runtime.advanceFrames(delta)
      currentFrame = nextFrame
    }
  } catch (error) {
    failure = error
  }

  let cleanupFailure: unknown
  for (const port of [...heldJoystick.keys()].sort((left, right) => left - right)) {
    try {
      await options.runtime.applyJoystick(port as 1 | 2, 'release', 0)
    } catch (error) {
      if (cleanupFailure === undefined) cleanupFailure = error
    }
  }
  if (heldKeys.size > 0) {
    try {
      if (keyboard.releaseAll) await keyboard.releaseAll()
      else await keyboard.up([...heldKeys])
    } catch (error) {
      if (cleanupFailure === undefined) cleanupFailure = error
    }
  }
  try {
    await options.runtime.releaseInputs?.()
  } catch (error) {
    if (cleanupFailure === undefined) cleanupFailure = error
  }

  if (failure !== undefined) throw failure
  if (cleanupFailure !== undefined) throw cleanupFailure

  const firstMismatch = mismatches[0]
  if (!verify) {
    return {
      ok: true,
      framesAdvanced: currentFrame,
      eventsApplied,
      checkpointsChecked
    }
  }

  const meaningful = checkpointsByFrame.size > 0
  const verificationMode: 'state' | 'timeline_only' = meaningful ? 'state' : 'timeline_only'
  const warnings: string[] = []
  let ok: boolean
  if (verificationMode === 'timeline_only') {
    if (options.allowTimelineOnly === true) {
      ok = true
      warnings.push(
        'input_replay timeline-only verification passed without state assertions (allowTimelineOnly: true)'
      )
    } else {
      ok = false
      warnings.push(
        'input_replay verification found no meaningful checkpoints; add memory, screen, or register assertions or pass allowTimelineOnly: true for an explicit timeline-only pass'
      )
    }
  } else {
    ok = mismatches.length === 0
  }
  if (checkpointsSkipped > 0) {
    warnings.push(`input_replay skipped ${checkpointsSkipped} empty legacy checkpoint(s)`)
  }
  if (meaningful && !finalCheckpointChecked) {
    warnings.push(
      `input_replay verification checked no meaningful checkpoint at final frame ${replay.frames}`
    )
  }

  const summary: ReplayExecutionSummary = {
    ok,
    passed: ok,
    framesAdvanced: currentFrame,
    eventsApplied,
    checkpointsChecked,
    verificationMode,
    stateVerified:
      verificationMode === 'state' && checkpointsChecked > 0 && mismatches.length === 0,
    checkpointsSkipped,
    finalCheckpointChecked,
    ...(warnings.length > 0 ? { warnings } : {}),
    mismatches,
    ...(firstMismatch !== undefined ? { firstMismatch } : {})
  }
  return summary
}

export interface ReplayTempSession {
  readonly checkpoint?: number
  start(options: ViceSessionStartOptions): Promise<void>
  stop(): Promise<void>
  run(): Promise<void>
  registers(): Promise<ViceRegisterMap>
  readMemory(start: number, end: number, io?: boolean): Promise<number[]>
  refreshScreenshot(options?: { crop?: 'legacy' | 'standard' }): Promise<string>
  setCheckpoint(options: CheckpointOptions): Promise<number>
  createInternalCheckpoint?(
    owner: InternalCheckpointOwner,
    options: CheckpointOptions,
    options2?: { rearmable?: boolean; meta?: Record<string, unknown> }
  ): Promise<number>
  deleteInternalCheckpoint?(checkpoint: number, owner: InternalCheckpointOwner): Promise<void>
  removeBreakpoint(checkpoint: number): Promise<void>
  setCondition(checkpoint: number, expression: string): Promise<void>
  waitForStop(timeoutMs?: number): Promise<StopInfo>
  runToEntry?(timeoutMs?: number): Promise<{ pc: number; registers: ViceRegisterMap }>
  step(): Promise<void>
  undumpSnapshot(path: string): Promise<number>
  getResource(name: string): Promise<ViceResource>
  setResource(name: string, value: string | number, type?: 0 | 1): Promise<void>
  setJoyport(port: 1 | 2, value: number): Promise<void>
}


function readRegister(registers: ViceRegisterMap, name: string): number {
  for (const [key, value] of Object.entries(registers)) {
    if (key.toUpperCase() === name) return value
  }
  return 0
}

function replayTiming(
  profile: MachineProfile,
  frame: number,
  boundaryLine: number,
  registers: ViceRegisterMap
): TimingSnapshot {
  const rasterLine = readRegister(registers, 'LIN')
  const rasterCycle = readRegister(registers, 'CYC')
  const cycles =
    profile.cyclesPerLine === null || profile.linesPerFrame === null
      ? 0
      : frame * profile.cyclesPerLine * profile.linesPerFrame +
        (rasterLine >= boundaryLine
          ? rasterLine - boundaryLine
          : rasterLine + profile.linesPerFrame - boundaryLine) *
          profile.cyclesPerLine +
        rasterCycle
  return {
    cycles,
    frame,
    rasterLine,
    rasterCycle,
    videoStandard: profile.videoStandard,
    cyclesPerLine: profile.cyclesPerLine,
    linesPerFrame: profile.linesPerFrame,
    frameBoundaryLine: boundaryLine,
    atFrameBoundary: rasterLine === boundaryLine
  }
}

function replayFrameBudgetMs(frames: number, profile: MachineProfile): number {
  const expectedMs =
    profile.refreshHz !== null && profile.refreshHz > 0
      ? Math.ceil((Math.max(1, frames) / profile.refreshHz) * 1000)
      : 0
  return Math.min(120_000, Math.max(10_000, expectedMs * 2 + 10_000))
}

async function replayResumeAndWait(
  session: ReplayTempSession,
  timeoutMs: number
): Promise<StopInfo> {
  const bounded = Math.max(1, Math.ceil(timeoutMs))
  const stopped = session.waitForStop(bounded)
  stopped.catch(() => undefined)
  const running = session.run()
  running.catch(() => undefined)
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`VICE did not stop within ${bounded} ms.`)), bounded)
  })
  deadline.catch(() => undefined)
  const stopRejection = stopped.then(
    () => new Promise<never>(() => undefined),
    (error) => Promise.reject(error)
  )
  stopRejection.catch(() => undefined)
  try {
    await Promise.race([running, stopRejection, deadline])
    return await Promise.race([stopped, deadline])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    running.catch(() => undefined)
    stopped.catch(() => undefined)
    stopRejection.catch(() => undefined)
  }
}

async function waitForReplayEntryStop(
  session: ReplayTempSession,
  entryCheckpoint: number,
  timeoutMs: number
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  const remaining = (): number => {
    const left = deadline - Date.now()
    if (left <= 0) throw new Error('VICE did not stop within the entry timeout.')
    return left
  }
  const bounded = async <T>(promise: Promise<T>): Promise<T> => {
    promise.catch(() => undefined)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error('VICE did not stop within the entry timeout.')),
            Math.max(1, Math.ceil(remaining()))
          )
        })
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }
  let currentWait: Promise<StopInfo> | undefined
  let runTracked: Promise<void> | undefined
  let runFailure: Promise<never> | undefined
  try {
    currentWait = session.waitForStop(remaining())
    currentWait.catch(() => undefined)
    let runDone = false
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
    runFailure = runTracked.then(
      () => new Promise<never>(() => undefined),
      (error) => Promise.reject(error)
    )
    runFailure.catch(() => undefined)
    for (;;) {
      const stop = await bounded(Promise.race([currentWait, runFailure]))
      if (stop.checkpoint === entryCheckpoint) {
        await bounded(runTracked)
        return
      }
      if (stop.checkpoint === undefined && !runDone) {
        currentWait = session.waitForStop(remaining())
        currentWait.catch(() => undefined)
        continue
      }
      throw new Error(
        `Input replay temp session saw an unexpected stop before the program entry (PC $${stop.pc.toString(16).padStart(4, '0')}).`
      )
    }
  } catch (error) {
    currentWait?.catch(() => undefined)
    runTracked?.catch(() => undefined)
    runFailure?.catch(() => undefined)
    throw error
  }
}

const JOYSTICK_NEUTRAL_LINES = 0x1f
const JOYPORT_DEVICE_RESOURCES: Record<1 | 2, string> = {
  1: 'JoyPort1Device',
  2: 'JoyPort2Device'
}
const JOYPORT_IO_SIMULATION_DEVICE = 37

interface TempJoystickController {
  apply(port: 1 | 2, action: 'set' | 'release', mask: number): Promise<void>
  releaseAll(): Promise<void>
}

function createTempJoystickController(session: ReplayTempSession): TempJoystickController {
  const originals = new Map<1 | 2, ViceResource>()
  const touched = new Set<1 | 2>()

  const ensure = async (port: 1 | 2): Promise<boolean> => {
    const name = JOYPORT_DEVICE_RESOURCES[port]
    const current = await session.getResource(name)
    const value =
      typeof current.value === 'number' ? current.value : Number.parseInt(current.value, 10)
    if (!Number.isInteger(value)) {
      throw new Error(
        `VICE resource ${name} returned a non-integer joystick device "${String(current.value)}".`
      )
    }
    if (value === JOYPORT_IO_SIMULATION_DEVICE) {
      if (!originals.has(port)) originals.set(port, current)
      return false
    }
    await session.setResource(name, JOYPORT_IO_SIMULATION_DEVICE, current.type)
    originals.set(port, current)
    return true
  }

  const restore = async (port: 1 | 2): Promise<void> => {
    const original = originals.get(port)
    if (!original) return
    await session.setResource(JOYPORT_DEVICE_RESOURCES[port], original.value, original.type)
    originals.delete(port)
  }

  const releasePort = async (port: 1 | 2): Promise<void> => {
    touched.delete(port)
    await ensure(port)
    try {
      await session.setJoyport(port, JOYSTICK_NEUTRAL_LINES)
    } catch (error) {
      await restore(port).catch(() => undefined)
      throw error
    }
    let failure: unknown
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await restore(port)
        return
      } catch (error) {
        failure = error
      }
    }
    throw new Error(
      `could not restore VICE joystick device resource ${JOYPORT_DEVICE_RESOURCES[port]} (${failure instanceof Error ? failure.message : String(failure)}).`
    )
  }

  return {
    async apply(port, action, mask) {
      touched.add(port)
      if (action === 'release') {
        await releasePort(port)
        return
      }
      const configured = await ensure(port)
      try {
        await session.setJoyport(port, ~mask & JOYSTICK_NEUTRAL_LINES)
      } catch (error) {
        if (configured) await restore(port).catch(() => undefined)
        touched.delete(port)
        throw error
      }
      if (mask === 0) {
        await restore(port)
        touched.delete(port)
      }
    },
    async releaseAll() {
      for (const port of [...touched].sort((left, right) => left - right)) {
        await releasePort(port).catch(() => undefined)
      }
    }
  }
}

export interface ReplayRuntimeHandle {
  runtime: ReplayRuntime
  session: ReplayTempSession
  cleanup(): Promise<void>
  warnings?: string[]
}

export async function createIsolatedReplayRuntime(options: {
  session: ReplayTempSession
  store: ArtifactStore
  replay: InputReplay
  candidateBuild: BuildIdentity
  prgPath: string
  labels: Record<string, number>
  resolvedEntry?: import('../../shared/types').ResolvedEntry
  snapshotPath?: string
  /** Snapshot manifest model used when the replay itself omits `model`. */
  snapshotModel?: string
  timeoutMs?: number
}): Promise<ReplayRuntimeHandle> {
  const replay = normalizeReplay(options.replay)
  const profile = machineProfile(options.candidateBuild.machine, replay.videoStandard)
  if (profile.linesPerFrame === null) {
    throw new Error(
      `Input replay frame stepping is not supported on ${profile.machine}; VIC-II raster geometry is unavailable.`
    )
  }
  const session = options.session
  const timeoutMs = options.timeoutMs ?? replayFrameBudgetMs(replay.frames, profile)
  const model =
    options.snapshotPath !== undefined ? (replay.model ?? options.snapshotModel) : replay.model
  const cropMode = effectiveReplayCropMode(replay)
  const entryWarnings: string[] = []
  let started = false
  try {
    if (options.snapshotPath !== undefined) {
      await session.start({
        machine: options.candidateBuild.machine,
        headless: true,
        textMonitor: false,
        videoStandard: replay.videoStandard === 'PAL' ? 'pal' : 'ntsc',
        crop: cropMode,
        ...(model !== undefined ? { model } : {})
      })
      started = true
      await session.undumpSnapshot(options.snapshotPath)
    } else {
      const entryResolution = entryAddressForBuild({
        identity: options.candidateBuild,
        labels: options.labels,
        ...(options.resolvedEntry !== undefined ? { resolvedEntry: options.resolvedEntry } : {})
      })
      entryWarnings.push(...entryResolution.warnings)
      const runAddress = entryResolution.address
      await session.start({
        machine: options.candidateBuild.machine,
        prgPath: options.prgPath,
        headless: true,
        textMonitor: false,
        videoStandard: replay.videoStandard === 'PAL' ? 'pal' : 'ntsc',
        crop: cropMode,
        build: options.candidateBuild,
        buildStore: options.store,
        ...(runAddress !== undefined ? { runAddress, breakpointAddr: runAddress } : {}),
        ...(model !== undefined ? { model } : {})
      })
      started = true
      const entryCheckpoint = session.checkpoint
      if (runAddress !== undefined && entryCheckpoint !== undefined) {
        if (supportsRunToEntry(session)) {
          await session.runToEntry(timeoutMs)
        } else {
          await waitForReplayEntryStop(session, entryCheckpoint, timeoutMs)
          await deleteOwnedCheckpoint(session, 'entry', entryCheckpoint)
        }
      } else {
        await session.run()
      }
    }

    const stepperRef: { current?: FrameStepper } = {}
    const host: FrameHost = {
      timing: async () => {
        const registers = await session.registers()
        return replayTiming(profile, stepperRef.current?.frame ?? 0, replay.boundaryLine, registers)
      },
      createBoundaryCheckpoint: () =>
        createOwnedCheckpoint(
          session,
          'replay',
          {
            start: 0x0000,
            end: 0xffff,
            operation: 0x04,
            stop: true,
            enabled: true,
            temporary: false
          },
          { rearmable: true }
        ),
      setBoundary: (checkpoint, line) => session.setCondition(checkpoint, rasterCondition(line)),
      resumeAndWait: async (waitTimeout): Promise<FrameStop> => {
        const stop: StopInfo = await replayResumeAndWait(session, waitTimeout)
        return {
          pc: stop.pc,
          ...(stop.checkpoint !== undefined ? { checkpoint: stop.checkpoint } : {}),
          registers: stop.registers
        }
      },
      deleteCheckpoint: (checkpoint) => deleteOwnedCheckpoint(session, 'replay', checkpoint),
      stepInstruction: () => session.step(),
      halt: async () => {
        await session.registers()
      }
    }
    const stepper = new FrameStepper(host)
    stepperRef.current = stepper
    stepper.reset(replay.boundaryLine)
    const aligned = await stepper.advance({
      count: 0,
      align: true,
      resume: false,
      timeoutMs
    })
    if (!aligned.completed || aligned.framesAdvanced !== 0) {
      throw new Error(
        'Input replay could not align the temporary emulator to the replay frame boundary.'
      )
    }

    const joystick = createTempJoystickController(session)
    const runtime: ReplayRuntime = {
      applyJoystick: (port, action, mask) => joystick.apply(port, action, mask),
      advanceFrames: async (count) => {
        let remaining = count
        while (remaining > 0) {
          const chunk = Math.min(1000, remaining)
          const advance = await stepper.advance({
            count: chunk,
            align: false,
            resume: false,
            timeoutMs: replayFrameBudgetMs(chunk, profile)
          })
          if (!advance.completed || advance.framesAdvanced !== chunk) {
            throw new Error(
              `Input replay advanced ${advance.framesAdvanced} of ${chunk} frames before an unexpected stop.`
            )
          }
          remaining -= chunk
        }
      },
      readMemory: async (start, end) => {
        if (
          !Number.isInteger(start) ||
          !Number.isInteger(end) ||
          start < 0 ||
          end > 0xffff ||
          start > end
        ) {
          throw new Error('Replay memory range must use integers with 0 <= start <= end <= $ffff.')
        }
        const chunks: Buffer[] = []
        for (let address = start; address <= end; address += 4096) {
          const chunkEnd = Math.min(end, address + 4095)
          const bytes = await session.readMemory(address, chunkEnd)
          chunks.push(Buffer.from(bytes))
        }
        return Buffer.concat(chunks)
      },
      registers: () => session.registers(),
      screenshot: async (crop) =>
        decodeScreenshotDataUrl(
          await session.refreshScreenshot(crop !== undefined ? { crop } : {})
        ),
      releaseInputs: () => joystick.releaseAll()
    }
    return {
      runtime,
      session,
      ...(entryWarnings.length > 0 ? { warnings: entryWarnings } : {}),
      cleanup: async () => {
        let failure: unknown
        try {
          await joystick.releaseAll()
        } catch (error) {
          failure = error
        }
        try {
          await session.stop()
        } catch (error) {
          if (failure === undefined) failure = error
        }
        if (failure !== undefined) throw failure
      }
    }
  } catch (error) {
    if (started) await session.stop().catch(() => undefined)
    throw error
  }
}

export interface ReplayRecorderOptions {
  store: ArtifactStore
  serverVersion: string
  build: BuildIdentity
  machine: MachineId
  videoStandard: VideoStandard
  model?: string
  boundaryLine: number
  start: ReplayStart
  startAbsoluteFrame: number
  id?: string
  name?: string
  maxFrames?: number
  maxEvents?: number
  now?: () => Date
}

export interface ReplayRecorderResult extends ReplayWriteResult {
  stopReason: string
  autoStopped: boolean
}

interface OrderedReplayEvent {
  event: ReplayEvent
  order: number
}

function generatedReplayId(now: Date): string {
  const pad2 = (value: number): string => value.toString().padStart(2, '0')
  const date = `${now.getUTCFullYear()}${pad2(now.getUTCMonth() + 1)}${pad2(now.getUTCDate())}`
  const time = `${pad2(now.getUTCHours())}${pad2(now.getUTCMinutes())}${pad2(now.getUTCSeconds())}`
  return `replay-${date}-${time}-${randomUUID().replaceAll('-', '').slice(0, 8)}`
}

function slugFromName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 60)
  return slug.length > 0 ? slug : 'replay'
}

export class ReplayRecorder {
  private readonly store: ArtifactStore
  private readonly serverVersion: string
  private readonly build: BuildIdentity
  private readonly machine: MachineId
  private readonly videoStandard: VideoStandard
  private readonly model?: string
  private readonly boundaryLine: number
  private readonly start: ReplayStart
  private readonly startAbsoluteFrame: number
  private readonly requestedId: string
  private readonly name?: string
  private readonly maxFrames: number
  private readonly maxEvents: number
  private readonly createdAt: string
  private readonly events: OrderedReplayEvent[] = []
  private readonly checkpoints: ReplayCheckpoint[] = []
  private relativeFrame = 0
  private nextOrder = 0
  private stopped = false
  private desynchronized = false
  private stopPromise: Promise<ReplayRecorderResult> | undefined

  constructor(options: ReplayRecorderOptions) {
    const build = validateBuildIdentityObject(options.build, 'Replay build')
    const machine = options.machine
    if (!MACHINES.has(machine)) throw new Error('Replay recorder machine is not supported.')
    if (!VIDEO_STANDARDS.has(options.videoStandard)) {
      throw new Error('Replay recorder videoStandard must be PAL or NTSC.')
    }
    if (options.name !== undefined) validateReplayName(options.name)
    if (options.id !== undefined) validateReplayId(options.id)
    const start = validateStart(options.start)
    const profile = machineProfile(machine, options.videoStandard)
    const maxBoundary =
      profile.linesPerFrame === null ? 0xffff : Math.max(1, profile.linesPerFrame - 1)
    const boundaryLine = requireInteger(options.boundaryLine, 'Replay boundaryLine', 1, maxBoundary)
    const maxFrames =
      options.maxFrames === undefined
        ? MAX_REPLAY_FRAMES
        : requireInteger(options.maxFrames, 'Replay maxFrames', 1, MAX_REPLAY_FRAMES)
    const maxEvents =
      options.maxEvents === undefined
        ? MAX_REPLAY_EVENTS
        : requireInteger(options.maxEvents, 'Replay maxEvents', 1, MAX_REPLAY_EVENTS)
    const now = options.now ? options.now() : new Date()
    if (Number.isNaN(now.getTime()))
      throw new Error('Replay recorder clock returned an invalid date.')
    this.store = options.store
    this.serverVersion = options.serverVersion
    this.build = build
    this.machine = machine
    this.videoStandard = options.videoStandard
    if (options.model !== undefined) this.model = options.model
    this.boundaryLine = boundaryLine
    this.start = start
    this.startAbsoluteFrame = options.startAbsoluteFrame
    this.name = options.name
    this.requestedId =
      options.id ?? (options.name ? slugFromName(options.name) : generatedReplayId(now))
    this.maxFrames = maxFrames
    this.maxEvents = maxEvents
    this.createdAt = now.toISOString()
  }

  /** Requested base id before any collision suffix is assigned on write. */
  get baseId(): string {
    return this.requestedId
  }

  get id(): string {
    return this.baseId
  }

  get recordedAt(): string {
    return this.createdAt
  }

  get recording(): boolean {
    return !this.stopped
  }

  get currentRelativeFrame(): number {
    return this.relativeFrame
  }

  /** Backward-compatible alias for `currentRelativeFrame`. */
  get currentFrame(): number {
    return this.currentRelativeFrame
  }

  get checkpointCount(): number {
    return this.checkpoints.length
  }

  get desynced(): boolean {
    return this.desynchronized
  }

  /** Mark the live recording untrusted after a partial input failure. */
  markDesynced(): void {
    this.desynchronized = true
  }

  get eventCount(): number {
    return this.events.length
  }

  get result(): Promise<ReplayRecorderResult> | undefined {
    return this.stopPromise
  }

  private relative(frame: number): number {
    return Math.max(0, frame - this.startAbsoluteFrame)
  }

  private pushEvents(events: ReplayEvent[]): boolean {
    if (events.length === 0) return false
    for (const event of events) {
      if (this.events.length >= this.maxEvents) break
      this.events.push({ event, order: this.nextOrder })
      this.nextOrder += 1
    }
    return this.events.length >= this.maxEvents
  }

  private async afterObservation(reason?: 'max-frames' | 'max-events'): Promise<void> {
    if (this.stopped) return
    if (reason !== undefined) {
      await this.stop(reason)
    }
  }

  async observeJoystick(observation: ControlJoystickObservation): Promise<void> {
    if (this.stopped) return
    const frame = this.relative(observation.frameBefore)
    const port = observation.port
    const events: ReplayEvent[] = []
    if (observation.action === 'press') {
      const frames = observation.frames ?? 0
      events.push({
        frame,
        sequence: 0,
        type: 'joystick',
        port,
        action: 'press',
        mask: observation.mask,
        frames
      })
      events.push({
        frame: frame + frames,
        sequence: 0,
        type: 'joystick',
        port,
        action: 'release',
        mask: 0
      })
    } else if (observation.action === 'release') {
      events.push({
        frame,
        sequence: 0,
        type: 'joystick',
        port,
        action: 'release',
        mask: 0
      })
    } else {
      events.push({
        frame,
        sequence: 0,
        type: 'joystick',
        port,
        action: 'set',
        mask: observation.mask
      })
    }
    const eventsFull = this.pushEvents(events)
    const pressEnd =
      observation.action === 'press' && observation.frames !== undefined
        ? frame + observation.frames
        : 0
    this.relativeFrame = Math.max(
      this.relativeFrame,
      this.relative(observation.frameAfter),
      pressEnd
    )
    const framesFull = this.relativeFrame >= this.maxFrames
    await this.afterObservation(framesFull ? 'max-frames' : eventsFull ? 'max-events' : undefined)
  }

  async observeFrameAdvance(observation: ControlFrameAdvanceObservation): Promise<void> {
    if (this.stopped) return
    this.relativeFrame = Math.max(this.relativeFrame, this.relative(observation.frameAfter))
    await this.afterObservation(this.relativeFrame >= this.maxFrames ? 'max-frames' : undefined)
  }

  async recordKeyboard(
    observation: {
      action: 'set' | 'press' | 'release'
      keys: string[]
      frames?: number
      frameBefore: number
      frameAfter?: number
    },
    keyboard: ReplayKeyboardBackend
  ): Promise<void> {
    if (this.stopped) return
    if (!keyboard.supported) throw new Error(KEYBOARD_MATRIX_UNAVAILABLE_MESSAGE)
    if (
      observation.action !== 'set' &&
      observation.action !== 'press' &&
      observation.action !== 'release'
    ) {
      throw new Error('Keyboard replay action must be "set", "press" or "release".')
    }
    const keys = validateReplayKeys(observation.keys, 'Keyboard replay')
    const frame = this.relative(observation.frameBefore)
    const events: ReplayEvent[] = []
    if (observation.action === 'press') {
      const frames = requireInteger(
        observation.frames,
        'Keyboard replay frames',
        1,
        MAX_REPLAY_PRESS_FRAMES
      )
      events.push({
        frame,
        sequence: 0,
        type: 'keyboard',
        action: 'press',
        keys,
        frames
      })
      events.push({
        frame: frame + frames,
        sequence: 0,
        type: 'keyboard',
        action: 'release',
        keys: [...keys]
      })
    } else {
      events.push({ frame, sequence: 0, type: 'keyboard', action: observation.action, keys })
    }
    const eventsFull = this.pushEvents(events)
    const frameAfter = observation.frameAfter ?? observation.frameBefore
    const pressEnd =
      observation.action === 'press' && observation.frames !== undefined
        ? frame + observation.frames
        : 0
    this.relativeFrame = Math.max(this.relativeFrame, this.relative(frameAfter), pressEnd)
    const framesFull = this.relativeFrame >= this.maxFrames
    await this.afterObservation(framesFull ? 'max-frames' : eventsFull ? 'max-events' : undefined)
  }

  /**
   * Reject joystick input at or below the last committed checkpoint frame until
   * the frame advances. `absoluteFrame` is the control layer's absolute frame.
   */
  assertInputAllowed(absoluteFrame: number): void {
    if (this.stopped) throw new Error('Input replay recording has already stopped.')
    if (this.desynchronized) {
      throw new Error(
        'Input replay recording is desynchronized; stop the recording and start again.'
      )
    }
    if (typeof absoluteFrame !== 'number' || !Number.isInteger(absoluteFrame)) {
      throw new Error('Input replay input frame must be an integer.')
    }
    const relative = absoluteFrame - this.startAbsoluteFrame
    if (relative < 0 || relative !== this.relativeFrame) {
      throw new Error(
        `Input replay input frame ${absoluteFrame} does not match the recorder relative frame ${this.relativeFrame}.`
      )
    }
    if (this.checkpoints.length > 0) {
      const lastCheckpointFrame = Math.max(...this.checkpoints.map((entry) => entry.frame))
      if (relative <= lastCheckpointFrame) {
        throw new Error(
          `Input replay input at frame ${relative} is not allowed at or before the last checkpoint frame ${lastCheckpointFrame}; advance frames before providing more input.`
        )
      }
    }
  }

  addCheckpoint(checkpoint: ReplayCheckpoint): void {
    if (this.stopped) throw new Error('Input replay recording has already stopped.')
    if (this.desynchronized) {
      throw new Error(
        'Input replay recording is desynchronized; stop the recording and start again.'
      )
    }
    const raw = assertObject(checkpoint, 'Replay checkpoint')
    const frame = requireInteger(raw.frame, 'Replay checkpoint frame', 0, this.maxFrames)
    if (frame !== this.currentRelativeFrame) {
      throw new Error(
        `Replay checkpoint frame ${frame} must equal the current relative frame ${this.currentRelativeFrame}.`
      )
    }
    const [validated] = validateCheckpoints([checkpoint], this.maxFrames)
    if (validated === undefined || !hasReplayCheckpointAssertions(validated)) {
      throw new Error('Replay checkpoint must include memory, screen, or register assertions.')
    }
    if (this.checkpoints.length >= MAX_LIVE_REPLAY_CHECKPOINTS) {
      throw new Error(
        `Input replay may record at most ${MAX_LIVE_REPLAY_CHECKPOINTS} checkpoints.`
      )
    }
    this.checkpoints.push(validated)
  }

  stop(reason = 'user'): Promise<ReplayRecorderResult> {
    if (this.stopPromise) return this.stopPromise
    this.stopped = true
    this.stopPromise = this.finalize(reason)
    return this.stopPromise
  }

  private async finalize(reason: string): Promise<ReplayRecorderResult> {
    const effectiveFrames = Math.min(Math.max(this.relativeFrame, 0), this.maxFrames)
    if (this.checkpoints.length > MAX_LIVE_REPLAY_CHECKPOINTS) {
      throw new Error(
        `Input replay may record at most ${MAX_LIVE_REPLAY_CHECKPOINTS} checkpoints.`
      )
    }
    for (const checkpoint of this.checkpoints) {
      if (
        !Number.isInteger(checkpoint.frame) ||
        checkpoint.frame < 0 ||
        checkpoint.frame > effectiveFrames
      ) {
        throw new Error(
          `Replay checkpoint frame ${checkpoint.frame} is outside finalized frames 0..${effectiveFrames}.`
        )
      }
    }
    const ordered = [...this.events].sort(
      (left, right) => left.event.frame - right.event.frame || left.order - right.order
    )
    const filtered = ordered.filter(({ event }) => {
      if (event.frame > effectiveFrames) return false
      if (event.action === 'press' && event.frames !== undefined) {
        return event.frame + event.frames <= effectiveFrames
      }
      return true
    })
    const events: ReplayEvent[] = filtered.map(({ event }, index) => ({
      ...event,
      sequence: index
    }))
    const checkpoints = [...this.checkpoints].sort((left, right) => left.frame - right.frame)
    const replay: InputReplay = {
      schemaVersion: 1,
      id: this.requestedId,
      ...(this.name !== undefined ? { name: this.name } : {}),
      createdAt: this.createdAt,
      serverVersion: this.serverVersion,
      build: this.build,
      machine: this.machine,
      videoStandard: this.videoStandard,
      ...(this.model !== undefined ? { model: this.model } : {}),
      cropMode: 'standard',
      boundaryLine: this.boundaryLine,
      start: this.start,
      frames: effectiveFrames,
      events,
      checkpoints
    }
    const written = await writeReplayArtifact(this.store, replay)
    return {
      ...written,
      stopReason: reason,
      autoStopped: reason !== 'user'
    }
  }
}

/** Read the verified build and labels for an isolated replay run. */
export async function verifyReplayBuild(
  store: ArtifactStore,
  build: BuildIdentity
): Promise<{ prgPath: string; labels: Record<string, number> }> {
  try {
    return await verifyBuildArtifact(store, build)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(/[.!?]$/.test(message) ? message : `${message}.`, { cause: error })
  }
}

export type { ControlFrameAdvanceObservation, ControlJoystickObservation }
