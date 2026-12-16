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
  unlink,
  writeFile
} from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { BuildIdentity, MachineId } from '../../shared/types'
import type { ArtifactStore } from './artifacts'
import { verifyBuildArtifact, validateBuildIdentityObject } from './buildStore'
import type { CheckpointOptions, ViceRegisterMap, ViceResource } from './client'
import { rasterCondition } from './conditions'
import type {
  ControlFrameAdvanceObservation,
  ControlJoystickObservation,
  TimingSnapshot
} from './control'
import { FrameStepper, type FrameHost, type FrameStop } from './frames'
import { machineProfile, type MachineProfile, type VideoStandard } from './machineProfiles'
import type { StopInfo, ViceSessionStartOptions } from './session'

export const REPLAY_SCHEMA_VERSION = 1
export const MAX_REPLAY_FRAMES = 1_000_000
export const MAX_REPLAY_EVENTS = 1_000_000
export const MAX_REPLAY_JSON_BYTES = 16 * 1024 * 1024
export const MAX_REPLAY_PRESS_FRAMES = 600
export const MAX_REPLAY_ID_LENGTH = 80
export const MAX_REPLAY_NAME_LENGTH = 120
export const KEYBOARD_MATRIX_UNAVAILABLE_MESSAGE =
  'Keyboard replay requires a verified keyboard_matrix capability, which is unavailable in this VICE build; use joystick-only replays.'

const MACHINES: ReadonlySet<MachineId> = new Set(['c64', 'c128', 'vic20', 'pet', 'plus4'])
const VIDEO_STANDARDS: ReadonlySet<VideoStandard> = new Set(['PAL', 'NTSC'])
const SHA256_PATTERN = /^[0-9a-f]{64}$/
const REPLAY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const REPLAY_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._ -]*$/
const SNAPSHOT_SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/
const KEY_PATTERN = /^[A-Za-z0-9_+\-*.]{1,32}$/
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
const EVENT_FIELDS: Record<'joystick' | 'keyboard', readonly string[]> = {
  joystick: ['frame', 'sequence', 'type', 'port', 'action', 'mask', 'frames'],
  keyboard: ['frame', 'sequence', 'type', 'action', 'keys', 'frames']
}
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

export type ReplayStart =
  | { kind: 'fresh' }
  | {
      kind: 'snapshot'
      snapshot: string
      snapshotSha256?: string
      snapshotBuildId?: string
    }

export interface InputReplay {
  schemaVersion: 1
  id: string
  name?: string
  createdAt: string
  serverVersion: string
  build: BuildIdentity
  machine: MachineId
  videoStandard: VideoStandard
  model?: string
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
  kind: 'memory' | 'screen' | 'register'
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
}

export interface ReplayRuntime {
  applyJoystick(port: 1 | 2, action: 'set' | 'release', mask: number): Promise<void>
  advanceFrames(count: number): Promise<void>
  readMemory(start: number, end: number): Promise<Buffer>
  registers(): Promise<Record<string, number>>
  screenshot(): Promise<Buffer>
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

function validateKeys(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`${label} keys must be a non-empty array of key names.`)
  }
  if (value.length > 64) {
    throw new Error(`${label} keys may contain at most 64 key names.`)
  }
  const keys: string[] = []
  const seen = new Set<string>()
  for (const entry of value) {
    if (typeof entry !== 'string' || !KEY_PATTERN.test(entry)) {
      throw new Error(`${label} keys must be safe key names of at most 32 characters.`)
    }
    if (seen.has(entry)) throw new Error(`${label} keys must not contain duplicates.`)
    seen.add(entry)
    keys.push(entry)
  }
  return keys
}

function validateEvents(value: unknown, frames: number): ReplayEvent[] {
  if (!Array.isArray(value)) throw new Error('Replay events must be an array.')
  if (value.length > MAX_REPLAY_EVENTS) {
    throw new Error(`Replay events may contain at most ${MAX_REPLAY_EVENTS} entries.`)
  }
  const events: ReplayEvent[] = []
  let previousFrame = -1
  let frameSequences = new Set<number>()
  for (let index = 0; index < value.length; index += 1) {
    const label = `Replay event ${index}`
    const raw = assertObject(value[index], label)
    if (raw.type !== 'joystick' && raw.type !== 'keyboard') {
      throw new Error(`${label} type must be "joystick" or "keyboard".`)
    }
    const type = raw.type
    rejectUnknown(raw, EVENT_FIELDS[type], label)
    const frame = requireInteger(raw.frame, `${label} frame`, 0, frames)
    const sequence = requireInteger(raw.sequence, `${label} sequence`, 0, Number.MAX_SAFE_INTEGER)
    if (frame < previousFrame) {
      throw new Error(`${label} frame must not be less than the previous event frame.`)
    }
    if (frame !== previousFrame) frameSequences = new Set<number>()
    if (frameSequences.has(sequence)) {
      throw new Error(`${label} sequence must be unique within a frame.`)
    }
    frameSequences.add(sequence)
    if (raw.action !== 'set' && raw.action !== 'press' && raw.action !== 'release') {
      throw new Error(`${label} action must be "set", "press" or "release".`)
    }
    const action = raw.action
    let framesValue: number | undefined
    if (action === 'press') {
      framesValue = requireInteger(raw.frames, `${label} frames`, 1, MAX_REPLAY_PRESS_FRAMES)
      if (frame + framesValue > frames) {
        throw new Error(`${label} press frames must finish within the replay frame count.`)
      }
    } else if (raw.frames !== undefined) {
      throw new Error(`${label} frames is only allowed for press events.`)
    }

    if (type === 'joystick') {
      const port = raw.port === undefined ? undefined : raw.port
      if (port !== undefined && port !== 1 && port !== 2) {
        throw new Error(`${label} port must be 1 or 2.`)
      }
      const mask = raw.mask
      if (action === 'release') {
        if (mask !== undefined && mask !== 0) {
          throw new Error(`${label} release mask must be 0 when present.`)
        }
      } else {
        if (mask === undefined) throw new Error(`${label} mask is required for ${action}.`)
        requireInteger(mask, `${label} mask`, 0, 31)
      }
      events.push({
        frame,
        sequence,
        type,
        ...(port !== undefined ? { port } : {}),
        action,
        ...(mask !== undefined ? { mask: mask as number } : {}),
        ...(framesValue !== undefined ? { frames: framesValue } : {})
      })
    } else {
      const keys = validateKeys(raw.keys, label)
      events.push({
        frame,
        sequence,
        type,
        action,
        keys,
        ...(framesValue !== undefined ? { frames: framesValue } : {})
      })
    }
    previousFrame = frame
  }
  return events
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

function sortedValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedValue)
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(record).sort()) {
      if (record[key] !== undefined) sorted[key] = sortedValue(record[key])
    }
    return sorted
  }
  return value
}

function stableReplayJson(value: unknown): string {
  return `${JSON.stringify(sortedValue(value), null, 2)}\n`
}

function normalizeReplay(value: unknown): InputReplay {
  const record = assertObject(value, 'Input replay')
  rejectUnknown(record, REPLAY_FIELDS, 'Input replay')
  if (record.schemaVersion !== REPLAY_SCHEMA_VERSION) {
    throw new Error('Replay schemaVersion must be 1.')
  }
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
  const events = validateEvents(record.events, frames)
  const checkpoints = validateCheckpoints(record.checkpoints, frames)
  const replay: InputReplay = {
    schemaVersion: 1,
    id,
    ...(name !== undefined ? { name } : {}),
    createdAt,
    serverVersion,
    build,
    machine,
    videoStandard,
    ...(model !== undefined ? { model } : {}),
    boundaryLine,
    start,
    frames,
    events,
    checkpoints
  }
  const bytes = Buffer.byteLength(stableReplayJson(replay), 'utf8')
  if (bytes > MAX_REPLAY_JSON_BYTES) {
    throw new Error('Input replay JSON exceeds the 16 MB limit.')
  }
  return replay
}

export function validateInputReplay(value: unknown): InputReplay {
  return normalizeReplay(value)
}

export function serializeInputReplay(replay: InputReplay): string {
  return stableReplayJson(normalizeReplay(replay))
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
        left.sequence - right.sequence
    )
}

export function expandReplayTimeline(events: readonly ReplayEvent[]): ReplayTimelineEvent[] {
  const expanded: ReplayTimelineEvent[] = events.map((event) => ({ ...event }))
  const existingReleases = new Set(
    events
      .filter((event) => event.action === 'release')
      .map((event) => `${event.frame}:${event.type}:${joystickKey(event)}:${keyKey(event)}`)
  )
  for (const event of events) {
    if (event.action !== 'press' || event.frames === undefined) continue
    const releaseFrame = event.frame + event.frames
    const key = `${releaseFrame}:${event.type}:${joystickKey(event)}:${keyKey(event)}`
    if (existingReleases.has(key)) continue
    existingReleases.add(key)
    const release: ReplayTimelineEvent = {
      frame: releaseFrame,
      sequence: event.sequence,
      type: event.type,
      ...(event.port !== undefined ? { port: event.port } : {}),
      action: 'release',
      ...(event.type === 'joystick' ? { mask: 0 } : {}),
      ...(event.keys !== undefined ? { keys: [...event.keys] } : {}),
      synthetic: true
    }
    expanded.push(release)
  }
  return orderReplayEvents(expanded) as ReplayTimelineEvent[]
}

function joystickKey(event: ReplayEvent): string {
  return event.type === 'joystick' ? String(event.port ?? 2) : ''
}

function keyKey(event: ReplayEvent): string {
  return event.type === 'keyboard' ? [...(event.keys ?? [])].sort().join(',') : ''
}

function lookupRegister(raw: Record<string, number>, name: string): number | undefined {
  const direct = raw[name]
  if (direct !== undefined) return direct
  const upper = name.toUpperCase()
  for (const [key, value] of Object.entries(raw)) {
    if (key.toUpperCase() === upper) return value
  }
  return undefined
}

export function compareReplayCheckpoint(
  checkpoint: ReplayCheckpoint,
  actual: {
    frame: number
    memory: Array<{ start: number; end: number; sha256: string }>
    screenSha256?: string
    registers?: Record<string, number>
  },
  checkpointIndex: number
): ReplayCheckpointMismatch[] {
  const mismatches: ReplayCheckpointMismatch[] = []
  const memory = checkpoint.memory ?? []
  for (let index = 0; index < memory.length; index += 1) {
    const expected = memory[index]
    const actualHash = actual.memory[index]?.sha256 ?? ''
    if (!expected) continue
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
  if (
    checkpoint.screenSha256 !== undefined &&
    actual.screenSha256 !== undefined &&
    checkpoint.screenSha256 !== actual.screenSha256
  ) {
    mismatches.push({
      frame: checkpoint.frame,
      checkpointIndex,
      kind: 'screen',
      expected: checkpoint.screenSha256,
      actual: actual.screenSha256
    })
  }
  if (checkpoint.registers !== undefined) {
    const actualRegisters = actual.registers ?? {}
    for (const name of Object.keys(checkpoint.registers).sort()) {
      const expected = checkpoint.registers[name] as number
      const value = lookupRegister(actualRegisters, name)
      if (value !== expected) {
        mismatches.push({
          frame: checkpoint.frame,
          checkpointIndex,
          kind: 'register',
          register: name,
          expected,
          actual: value ?? null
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
    if (existing) continue
    const candidate: InputReplay = { ...validated, id }
    const text = serializeInputReplay(candidate)
    const data = Buffer.from(text, 'utf8')
    const temporary = join(directory, `.${id}.json.tmp-${randomUUID()}`)
    try {
      await writeFile(temporary, data, { mode: FILE_MODE, flag: 'wx' })
      await chmod(temporary, FILE_MODE).catch(() => undefined)
      try {
        await installExclusiveFile(temporary, target, data)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue
        throw error
      }
    } finally {
      await unlink(temporary).catch(() => undefined)
    }
    await chmod(target, FILE_MODE).catch(() => undefined)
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

export interface ReplaySnapshotManifest {
  name: string
  file: string
  bytes: number
  sha256: string
  createdAt: string
  machine: MachineId
  videoStandard: VideoStandard
  model?: string
  build?: BuildIdentity
  loadingMethod?: 'prg' | 'hot_reload'
  previousBuildId?: string
}

export async function resolveReplaySnapshot(
  store: ArtifactStore,
  replay: InputReplay
): Promise<{ path: string; sha256: string; manifest: ReplaySnapshotManifest }> {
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
  const manifest = parseReplaySnapshotManifest(manifestValue, ref)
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
  return { path: snapshotPath, sha256, manifest }
}

function parseReplaySnapshotManifest(value: unknown, ref: string): ReplaySnapshotManifest {
  const record = assertObject(value, `Replay snapshot manifest "${ref}"`)
  const problems: string[] = []
  if (record.schema !== 1) problems.push('schema must be 1')
  if (typeof record.name !== 'string' || record.name.length === 0) {
    problems.push('name must be a non-empty string')
  }
  if (typeof record.file !== 'string' || record.file.length === 0) {
    problems.push('file must be a non-empty string')
  }
  if (!Number.isInteger(record.bytes) || (record.bytes as number) < 0) {
    problems.push('bytes must be a non-negative integer')
  }
  if (typeof record.sha256 !== 'string' || !SHA256_PATTERN.test(record.sha256)) {
    problems.push('sha256 must be 64 lowercase hexadecimal characters')
  }
  if (typeof record.createdAt !== 'string' || Number.isNaN(Date.parse(record.createdAt))) {
    problems.push('createdAt must be a valid date')
  }
  if (typeof record.machine !== 'string' || !MACHINES.has(record.machine as MachineId)) {
    problems.push('machine is not a supported machine ID')
  }
  if (
    typeof record.videoStandard !== 'string' ||
    !VIDEO_STANDARDS.has(record.videoStandard as VideoStandard)
  ) {
    problems.push('videoStandard must be PAL or NTSC')
  }
  let build: BuildIdentity | undefined
  if (record.build !== undefined) {
    try {
      build = validateBuild(record.build)
    } catch (error) {
      problems.push(
        `build is invalid: ${(error instanceof Error ? error.message : String(error)).replace(/[.!?]$/, '')}`
      )
    }
  }
  if (
    record.loadingMethod !== undefined &&
    record.loadingMethod !== 'prg' &&
    record.loadingMethod !== 'hot_reload'
  ) {
    problems.push('loadingMethod must be "prg" or "hot_reload"')
  }
  if (
    record.previousBuildId !== undefined &&
    (typeof record.previousBuildId !== 'string' || !SHA256_PATTERN.test(record.previousBuildId))
  ) {
    problems.push('previousBuildId must be 64 lowercase hexadecimal characters')
  }
  if (record.model !== undefined && (typeof record.model !== 'string' || record.model === '')) {
    problems.push('model must be a non-empty string when present')
  }
  if (problems.length > 0) {
    throw new Error(`Replay snapshot manifest "${ref}" is invalid: ${problems.join('; ')}.`)
  }
  return {
    name: record.name as string,
    file: record.file as string,
    bytes: record.bytes as number,
    sha256: record.sha256 as string,
    createdAt: record.createdAt as string,
    machine: record.machine as MachineId,
    videoStandard: record.videoStandard as VideoStandard,
    ...(record.model !== undefined ? { model: record.model as string } : {}),
    ...(build !== undefined ? { build } : {}),
    ...(record.loadingMethod !== undefined
      ? { loadingMethod: record.loadingMethod as 'prg' | 'hot_reload' }
      : {}),
    ...(record.previousBuildId !== undefined
      ? { previousBuildId: record.previousBuildId as string }
      : {})
  }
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

async function captureCheckpoint(
  runtime: ReplayRuntime,
  checkpoint: ReplayCheckpoint
): Promise<ReplayCheckpointActual> {
  const memory: Array<{ start: number; end: number; sha256: string }> = []
  for (const range of checkpoint.memory ?? []) {
    const bytes = await runtime.readMemory(range.start, range.end)
    memory.push({ start: range.start, end: range.end, sha256: sha256Hex(bytes) })
  }
  const actual: ReplayCheckpointActual = { frame: checkpoint.frame, memory }
  if (checkpoint.screenSha256 !== undefined) {
    actual.screenSha256 = sha256Hex(await runtime.screenshot())
  }
  if (checkpoint.registers !== undefined) {
    actual.registers = await runtime.registers()
  }
  return actual
}

export async function executeReplay(options: {
  replay: InputReplay
  runtime: ReplayRuntime
  keyboard?: ReplayKeyboardBackend
  verify?: boolean
}): Promise<ReplayExecutionSummary> {
  const replay = normalizeReplay(options.replay)
  const verify = options.verify === true
  const timeline = expandReplayTimeline(replay.events)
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
  if (verify) {
    for (let index = 0; index < replay.checkpoints.length; index += 1) {
      const checkpoint = replay.checkpoints[index] as ReplayCheckpoint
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
          const actual = await captureCheckpoint(options.runtime, entry.checkpoint)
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
  const summary: ReplayExecutionSummary = {
    ok: verify ? mismatches.length === 0 : true,
    ...(verify ? { passed: mismatches.length === 0 } : {}),
    framesAdvanced: currentFrame,
    eventsApplied,
    checkpointsChecked,
    ...(verify
      ? {
          mismatches,
          ...(firstMismatch !== undefined ? { firstMismatch } : {})
        }
      : {})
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
  refreshScreenshot(): Promise<string>
  setCheckpoint(options: CheckpointOptions): Promise<number>
  setCondition(checkpoint: number, expression: string): Promise<void>
  removeBreakpoint(checkpoint: number): Promise<void>
  waitForStop(timeoutMs?: number): Promise<StopInfo>
  step(): Promise<void>
  undumpSnapshot(path: string): Promise<number>
  getResource(name: string): Promise<ViceResource>
  setResource(name: string, value: string | number, type?: 0 | 1): Promise<void>
  setJoyport(port: 1 | 2, value: number): Promise<void>
}

export function entryAddressForReplayBuild(
  build: BuildIdentity,
  labels: Record<string, number>
): number | undefined {
  if (build.entryFile.toLowerCase().endsWith('.bas')) return undefined
  if (build.entryAddress !== undefined) return build.entryAddress
  if (labels.main !== undefined) return labels.main
  const first = Object.keys(labels)[0]
  return first === undefined ? undefined : labels[first]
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
}

export async function createIsolatedReplayRuntime(options: {
  session: ReplayTempSession
  store: ArtifactStore
  replay: InputReplay
  candidateBuild: BuildIdentity
  prgPath: string
  labels: Record<string, number>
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
  let started = false
  try {
    if (options.snapshotPath !== undefined) {
      await session.start({
        machine: options.candidateBuild.machine,
        headless: true,
        textMonitor: false,
        videoStandard: replay.videoStandard === 'PAL' ? 'pal' : 'ntsc',
        ...(model !== undefined ? { model } : {})
      })
      started = true
      await session.undumpSnapshot(options.snapshotPath)
    } else {
      const runAddress = entryAddressForReplayBuild(options.candidateBuild, options.labels)
      await session.start({
        machine: options.candidateBuild.machine,
        prgPath: options.prgPath,
        headless: true,
        textMonitor: false,
        videoStandard: replay.videoStandard === 'PAL' ? 'pal' : 'ntsc',
        build: options.candidateBuild,
        buildStore: options.store,
        ...(runAddress !== undefined ? { runAddress, breakpointAddr: runAddress } : {}),
        ...(model !== undefined ? { model } : {})
      })
      started = true
      const entryCheckpoint = session.checkpoint
      if (runAddress !== undefined && entryCheckpoint !== undefined) {
        await waitForReplayEntryStop(session, entryCheckpoint, timeoutMs)
        await session.removeBreakpoint(entryCheckpoint)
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
        session.setCheckpoint({
          start: 0x0000,
          end: 0xffff,
          operation: 0x04,
          stop: true,
          enabled: true,
          temporary: false
        }),
      setBoundary: (checkpoint, line) => session.setCondition(checkpoint, rasterCondition(line)),
      resumeAndWait: async (waitTimeout): Promise<FrameStop> => {
        const stop: StopInfo = await replayResumeAndWait(session, waitTimeout)
        return {
          pc: stop.pc,
          ...(stop.checkpoint !== undefined ? { checkpoint: stop.checkpoint } : {}),
          registers: stop.registers
        }
      },
      deleteCheckpoint: (checkpoint) => session.removeBreakpoint(checkpoint),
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
      screenshot: async () => decodeScreenshotDataUrl(await session.refreshScreenshot()),
      releaseInputs: () => joystick.releaseAll()
    }
    return {
      runtime,
      session,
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

  get id(): string {
    return this.requestedId
  }

  get recordedAt(): string {
    return this.createdAt
  }

  get recording(): boolean {
    return !this.stopped
  }

  get currentFrame(): number {
    return this.relativeFrame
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
    const keys = validateKeys(observation.keys, 'Keyboard replay')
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

  addCheckpoint(checkpoint: ReplayCheckpoint): void {
    if (this.stopped) throw new Error('Input replay recording has already stopped.')
    const [validated] = validateCheckpoints(
      [checkpoint],
      Math.max(this.relativeFrame, checkpoint.frame)
    )
    if (validated) this.checkpoints.push(validated)
  }

  stop(reason = 'user'): Promise<ReplayRecorderResult> {
    if (this.stopPromise) return this.stopPromise
    this.stopped = true
    this.stopPromise = this.finalize(reason)
    return this.stopPromise
  }

  private async finalize(reason: string): Promise<ReplayRecorderResult> {
    const effectiveFrames = Math.min(Math.max(this.relativeFrame, 0), this.maxFrames)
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
    const checkpoints = [...this.checkpoints]
      .filter((checkpoint) => checkpoint.frame <= effectiveFrames)
      .sort((left, right) => left.frame - right.frame)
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
