// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import type { InputReplay, ReplayEvent } from './replay'

export const MAX_EXPANDED_REPLAY_EVENTS = 1_000_000
export const MAX_REPLAY_JSON_BYTES = 16 * 1024 * 1024
export const MAX_REPLAY_REPEAT = 1000
export const MAX_REPLAY_EVERY_FRAMES = 1_000_000
export const MAX_REPLAY_PRESS_FRAMES = 600

const EVENT_FIELDS: Record<'joystick' | 'keyboard', readonly string[]> = {
  joystick: [
    'frame',
    'sequence',
    'type',
    'port',
    'action',
    'mask',
    'frames',
    'repeat',
    'everyFrames'
  ],
  keyboard: ['frame', 'sequence', 'type', 'action', 'keys', 'frames', 'repeat', 'everyFrames']
}
const KEY_PATTERN = /^[A-Za-z0-9_+\-*.]{1,32}$/

export interface ExpandedReplayEvent extends ReplayEvent {
  expandedIndex: number
  repeatIndex: number
  synthetic?: boolean
}

export interface ReplayExpansionLimits {
  maxFrames: number
  maxExpandedEvents?: number
  maxJsonBytes?: number
  /** Event schema version; v1 rejects only v2 repeat/everyFrames fields. */
  schemaVersion?: 1 | 2
}

export interface ReplayCompactOptions {
  maxJsonBytes?: number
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

function requireInteger(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${label} must be an integer between ${min} and ${max}.`)
  }
  return value
}

function jsonBytesErrorMessage(maxBytes: number): string {
  return maxBytes === MAX_REPLAY_JSON_BYTES
    ? `Input replay JSON exceeds the 16 MB limit (${maxBytes} bytes).`
    : `Input replay JSON exceeds the ${maxBytes} bytes limit.`
}

function validateMaxJsonBytes(value: number | undefined): number {
  const maxBytes = value ?? MAX_REPLAY_JSON_BYTES
  if (!Number.isInteger(maxBytes) || maxBytes < 0) {
    throw new Error('Replay maxJsonBytes must be a non-negative integer.')
  }
  return maxBytes
}

export function validateReplayKeys(value: unknown, label: string): string[] {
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

function validateEvent(
  value: unknown,
  index: number,
  limits: ReplayExpansionLimits,
  schemaVersion: 1 | 2,
  previousFrame: number,
  frameSequences: Set<string>
): ReplayEvent {
  const label = `Replay event ${index}`
  const raw = assertObject(value, label)
  if (raw.type !== 'joystick' && raw.type !== 'keyboard') {
    throw new Error(`${label} type must be "joystick" or "keyboard".`)
  }
  const type = raw.type
  rejectUnknown(raw, EVENT_FIELDS[type], label)
  if (schemaVersion === 1 && (raw.repeat !== undefined || raw.everyFrames !== undefined)) {
    throw new Error(
      `${label} repeat and everyFrames are only supported in schemaVersion 2 replays.`
    )
  }
  const frame = requireInteger(raw.frame, `${label} frame`, 0, limits.maxFrames)
  const sequence = requireInteger(raw.sequence, `${label} sequence`, 0, Number.MAX_SAFE_INTEGER)
  if (frame < previousFrame) {
    throw new Error(`${label} frame must not be less than the previous event frame.`)
  }
  const frameSequenceKey = `${frame}:${sequence}`
  if (frameSequences.has(frameSequenceKey)) {
    throw new Error(
      `${label} sequence ${sequence} collides with another event on frame ${frame}; frame and sequence must be unique.`
    )
  }
  frameSequences.add(frameSequenceKey)
  if (raw.action !== 'set' && raw.action !== 'press' && raw.action !== 'release') {
    throw new Error(`${label} action must be "set", "press" or "release".`)
  }
  const action = raw.action
  let framesValue: number | undefined
  if (action === 'press') {
    framesValue = requireInteger(raw.frames, `${label} frames`, 1, MAX_REPLAY_PRESS_FRAMES)
  } else if (raw.frames !== undefined) {
    throw new Error(`${label} frames is only allowed for press events.`)
  }

  let repeat: number | undefined
  let everyFrames: number | undefined
  if (schemaVersion === 2) {
    if (raw.repeat !== undefined) {
      repeat = requireInteger(raw.repeat, `${label} repeat`, 1, MAX_REPLAY_REPEAT)
    }
    if (raw.everyFrames !== undefined) {
      everyFrames = requireInteger(
        raw.everyFrames,
        `${label} everyFrames`,
        1,
        MAX_REPLAY_EVERY_FRAMES
      )
    }
    const effectiveRepeat = repeat ?? 1
    if (effectiveRepeat > 1) {
      if (everyFrames === undefined) {
        throw new Error(`${label} everyFrames is required when repeat is greater than 1.`)
      }
      if (action === 'press' && framesValue !== undefined && everyFrames <= framesValue) {
        throw new Error(
          `${label} press repeat requires everyFrames > frames so repeated presses cannot overlap; everyFrames ${everyFrames} is not greater than frames ${framesValue}.`
        )
      }
    } else if (everyFrames !== undefined) {
      throw new Error(`${label} everyFrames is only allowed when repeat is greater than 1.`)
    }
  }

  const effectiveRepeat = repeat ?? 1
  const step = everyFrames ?? 0
  const lastBaseFrame = frame + (effectiveRepeat - 1) * step
  if (lastBaseFrame > limits.maxFrames) {
    throw new Error(
      `${label} expanded frame ${lastBaseFrame} exceeds the replay frame count ${limits.maxFrames}.`
    )
  }
  if (action === 'press' && framesValue !== undefined) {
    const lastEnd = lastBaseFrame + framesValue
    if (lastEnd > limits.maxFrames) {
      throw new Error(
        `${label} press frames must finish within the replay frame count ${limits.maxFrames} (last release frame ${lastEnd}).`
      )
    }
  }

  if (type === 'joystick') {
    const port = raw.port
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
    return {
      frame,
      sequence,
      type,
      ...(port !== undefined ? { port } : {}),
      action,
      ...(mask !== undefined ? { mask: mask as number } : {}),
      ...(framesValue !== undefined ? { frames: framesValue } : {}),
      ...(repeat !== undefined ? { repeat } : {}),
      ...(everyFrames !== undefined ? { everyFrames } : {})
    }
  }
  const keys = validateReplayKeys(raw.keys, label)
  return {
    frame,
    sequence,
    type,
    action,
    keys,
    ...(framesValue !== undefined ? { frames: framesValue } : {}),
    ...(repeat !== undefined ? { repeat } : {}),
    ...(everyFrames !== undefined ? { everyFrames } : {})
  }
}

function releaseTargetKey(event: ReplayEvent): string {
  if (event.type === 'joystick') {
    return `release:${event.frame}:joystick:${event.port ?? 2}`
  }
  return `release:${event.frame}:keyboard:${[...(event.keys ?? [])].sort().join(',')}`
}

function syntheticReleaseKey(event: ReplayEvent, releaseFrame: number): string {
  return releaseTargetKey({
    frame: releaseFrame,
    sequence: event.sequence,
    type: event.type,
    ...(event.type === 'joystick'
      ? { port: event.port, action: 'release', mask: 0 }
      : { action: 'release', keys: event.keys })
  })
}

function existingReleaseTargets(validated: readonly ReplayEvent[]): Set<string> {
  const releases = new Set<string>()
  for (const event of validated) {
    if (event.action === 'release') releases.add(releaseTargetKey(event))
  }
  return releases
}

function expansionCountForEvent(
  event: ReplayEvent,
  schemaVersion: 1 | 2,
  releases: ReadonlySet<string>
): number {
  const repeat = schemaVersion === 2 ? (event.repeat ?? 1) : 1
  const everyFrames = schemaVersion === 2 ? (event.everyFrames ?? 0) : 0
  let count = repeat
  if (event.action === 'press' && event.frames !== undefined) {
    for (let repeatIndex = 0; repeatIndex < repeat; repeatIndex += 1) {
      const releaseFrame = event.frame + repeatIndex * everyFrames + event.frames
      if (schemaVersion === 1 && releases.has(syntheticReleaseKey(event, releaseFrame))) {
        continue
      }
      count += 1
    }
  }
  return count
}

function validateInternal(
  events: readonly unknown[],
  limits: ReplayExpansionLimits
): ReplayEvent[] {
  if (!Array.isArray(events)) throw new Error('Replay events must be an array.')
  const schemaVersion = limits.schemaVersion ?? 2
  if (schemaVersion !== 1 && schemaVersion !== 2) {
    throw new Error('Replay event schemaVersion must be 1 or 2.')
  }
  if (!Number.isInteger(limits.maxFrames) || limits.maxFrames < 0) {
    throw new Error('Replay event maxFrames must be a non-negative integer.')
  }
  const cap = limits.maxExpandedEvents ?? MAX_EXPANDED_REPLAY_EVENTS
  if (!Number.isInteger(cap) || cap < 0) {
    throw new Error('Replay event maxExpandedEvents must be a non-negative integer.')
  }
  const maxJsonBytes = validateMaxJsonBytes(limits.maxJsonBytes)
  if (events.length > MAX_EXPANDED_REPLAY_EVENTS) {
    throw new Error(`Replay events may contain at most ${MAX_EXPANDED_REPLAY_EVENTS} entries.`)
  }
  if (maxJsonBytes < 2) throw new Error(jsonBytesErrorMessage(maxJsonBytes))
  const validated: ReplayEvent[] = []
  let previousFrame = -1
  const frameSequences = new Set<string>()
  let eventJsonBytes = 2
  for (let index = 0; index < events.length; index += 1) {
    const event = validateEvent(
      events[index],
      index,
      limits,
      schemaVersion,
      previousFrame,
      frameSequences
    )
    const eventBytes = Buffer.byteLength(JSON.stringify(event), 'utf8')
    const nextBytes = eventJsonBytes + eventBytes + (validated.length > 0 ? 1 : 0)
    if (nextBytes > maxJsonBytes) throw new Error(jsonBytesErrorMessage(maxJsonBytes))
    eventJsonBytes = nextBytes
    validated.push(event)
    previousFrame = event.frame
  }

  const releases = schemaVersion === 1 ? existingReleaseTargets(validated) : new Set<string>()
  let expandedCount = 0
  for (let index = 0; index < validated.length; index += 1) {
    const event = validated[index] as ReplayEvent
    const count = expansionCountForEvent(event, schemaVersion, releases)
    if (expandedCount + count > cap) {
      throw new Error(
        `Replay event ${index} (event ${index}) expands to ${count} events, bringing the expanded timeline to ${expandedCount + count} events and exceeding the ${cap} expanded event limit.`
      )
    }
    expandedCount += count
  }
  return validated
}

/** Validate a replay event list for its schema version and expansion limits. */
export function validateReplayEvents(
  events: readonly unknown[],
  limits: ReplayExpansionLimits
): ReplayEvent[] {
  return validateInternal(events, limits)
}

function typeRank(type: ReplayEvent['type']): number {
  return type === 'joystick' ? 0 : 1
}

function stripRepeatFields(event: ReplayEvent): ReplayEvent {
  const base: ReplayEvent = {
    frame: event.frame,
    sequence: event.sequence,
    type: event.type,
    action: event.action
  }
  if (event.port !== undefined) base.port = event.port
  if (event.mask !== undefined) base.mask = event.mask
  if (event.keys !== undefined) base.keys = [...event.keys]
  if (event.frames !== undefined) base.frames = event.frames
  return base
}

/**
 * Validate and expand replay events, including compact v2 repeat/everyFrames
 * loops and synthetic press releases. Expanded events are ordered
 * frame ascending, joystick before keyboard, sequence ascending, then repeat
 * index ascending.
 */
export function expandReplayEvents(
  events: readonly ReplayEvent[],
  limits: ReplayExpansionLimits
): ExpandedReplayEvent[] {
  const validated = validateInternal(events, limits)
  const schemaVersion = limits.schemaVersion ?? 2

  interface PendingEvent {
    event: ReplayEvent
    sourceIndex: number
    repeatIndex: number
    synthetic: boolean
  }
  const expanded: PendingEvent[] = []
  const existingReleases = existingReleaseTargets(validated)
  const declaredKeys = new Map<string, number>()
  for (let index = 0; index < validated.length; index += 1) {
    const event = validated[index] as ReplayEvent
    const repeat = schemaVersion === 2 ? (event.repeat ?? 1) : 1
    const everyFrames = schemaVersion === 2 ? (event.everyFrames ?? 0) : 0
    const baseFrame = event.frame
    for (let repeatIndex = 0; repeatIndex < repeat; repeatIndex += 1) {
      const frame = baseFrame + repeatIndex * everyFrames
      const copy = stripRepeatFields(event)
      copy.frame = frame
      expanded.push({ event: copy, sourceIndex: index, repeatIndex, synthetic: false })
    }
    if (event.action === 'press' && event.frames !== undefined) {
      for (let repeatIndex = 0; repeatIndex < repeat; repeatIndex += 1) {
        const expandedFrame = baseFrame + repeatIndex * everyFrames
        const releaseFrame = expandedFrame + event.frames
        if (schemaVersion === 1 && existingReleases.has(syntheticReleaseKey(event, releaseFrame))) {
          continue
        }
        const release: ReplayEvent = {
          frame: releaseFrame,
          sequence: event.sequence,
          type: event.type,
          ...(event.port !== undefined ? { port: event.port } : {}),
          action: 'release',
          ...(event.type === 'joystick' ? { mask: 0 } : {}),
          ...(event.keys !== undefined ? { keys: [...event.keys] } : {})
        }
        expanded.push({
          event: release,
          sourceIndex: index,
          repeatIndex,
          synthetic: true
        })
      }
    }
  }

  // Detect collisions after expansion using the declared/expanded (frame, sequence) key.
  for (let expandedIndex = 0; expandedIndex < expanded.length; expandedIndex += 1) {
    const entry = expanded[expandedIndex] as PendingEvent
    const key = `${entry.event.frame}:${entry.event.sequence}`
    const previous = declaredKeys.get(key)
    if (previous !== undefined) {
      throw new Error(
        `Replay event ${entry.sourceIndex} expanded event at expanded index ${expandedIndex} (${entry.synthetic ? 'synthetic release' : 'press/set/release'}) collides at frame ${entry.event.frame} sequence ${entry.event.sequence} with event ${previous}; each (frame,sequence) pair must be unique after expansion.`
      )
    }
    declaredKeys.set(key, entry.sourceIndex)
  }

  expanded.sort(
    (left, right) =>
      left.event.frame - right.event.frame ||
      typeRank(left.event.type) - typeRank(right.event.type) ||
      left.event.sequence - right.event.sequence ||
      left.repeatIndex - right.repeatIndex ||
      Number(left.synthetic) - Number(right.synthetic) ||
      left.sourceIndex - right.sourceIndex
  )
  return expanded.map((entry, expandedIndex): ExpandedReplayEvent => ({
    ...entry.event,
    expandedIndex,
    repeatIndex: entry.repeatIndex,
    ...(entry.synthetic ? { synthetic: true } : {})
  }))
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

/**
 * Measure deterministic compact JSON bytes recursively without allocating the
 * full serialized string. Throws as soon as the configured cap is exceeded.
 */
export function measureReplayCompactBytes(
  value: unknown,
  maxJsonBytes = MAX_REPLAY_JSON_BYTES
): number {
  const maxBytes = validateMaxJsonBytes(maxJsonBytes)
  let total = 0
  const add = (count: number): void => {
    total += count
    if (total > maxBytes) throw new Error(jsonBytesErrorMessage(maxBytes))
  }
  const visit = (entry: unknown): void => {
    if (entry === null) {
      add(4)
      return
    }
    if (typeof entry === 'string') {
      add(Buffer.byteLength(JSON.stringify(entry), 'utf8'))
      return
    }
    if (typeof entry === 'number') {
      add(Buffer.byteLength(JSON.stringify(entry) ?? 'null', 'utf8'))
      return
    }
    if (typeof entry === 'boolean') {
      add(entry ? 4 : 5)
      return
    }
    if (Array.isArray(entry)) {
      add(1)
      for (let index = 0; index < entry.length; index += 1) {
        if (index > 0) add(1)
        if (entry[index] === undefined) add(4)
        else visit(entry[index])
      }
      add(1)
      return
    }
    if (typeof entry === 'object') {
      add(1)
      const record = entry as Record<string, unknown>
      const keys = Object.keys(record)
        .filter((key) => record[key] !== undefined)
        .sort()
      for (let index = 0; index < keys.length; index += 1) {
        const key = keys[index] as string
        if (index > 0) add(1)
        add(Buffer.byteLength(JSON.stringify(key), 'utf8'))
        add(1)
        visit(record[key])
      }
      add(1)
    }
  }
  visit(value)
  return total
}

/** Deterministic compact replay JSON that preserves compact repeat fields. */
export function serializeReplayCompact(
  replay: InputReplay,
  options: ReplayCompactOptions = {}
): string {
  const schemaVersion = replay.schemaVersion === 2 ? 2 : 1
  const maxJsonBytes = validateMaxJsonBytes(options.maxJsonBytes)
  validateReplayEvents(replay.events, {
    maxFrames: replay.frames,
    schemaVersion,
    maxJsonBytes
  })
  measureReplayCompactBytes(replay, maxJsonBytes)
  return JSON.stringify(sortedValue(replay))
}
