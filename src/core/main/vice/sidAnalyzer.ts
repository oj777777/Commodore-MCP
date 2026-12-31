// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import type { BuildIdentity, BuildResult, MachineId } from '../../shared/types'
import type { ArtifactStore } from './artifacts'
import { verifyBuildArtifact } from './buildStore'
import type { CheckpointOptions, ViceRegisterMap } from './client'
import { rasterCondition } from './conditions'
import {
  createOwnedCheckpoint,
  deleteOwnedCheckpoint,
  supportsRunToEntry,
  type InternalCheckpointOwner
} from './checkpoints'
import { frameBoundaryFor, machineProfile, type VideoStandard } from './machineProfiles'
import { decodeSidState, type SidState, type SidVoice } from './state/sid'
import type { StopInfo, ViceSessionStartOptions } from './session'

export const MIN_SID_ANALYZER_FRAMES = 1
export const MAX_SID_ANALYZER_FRAMES = 1800
export const DEFAULT_SID_ANALYZER_FRAMES = 300
export const MIN_SID_ANALYZER_SAMPLE_EVERY = 1
export const MAX_SID_ANALYZER_FRAME_SAMPLE_EVERY = 1800
export const MAX_SID_ANALYZER_LINE_SAMPLE_EVERY = 312
export const DEFAULT_SID_ANALYZER_FRAME_SAMPLE_EVERY = 1
export const DEFAULT_SID_ANALYZER_LINE_SAMPLE_EVERY = 16
/** Measured line-stop feasibility bound from the VICE 3.9 spike (20k stops). */
export const MAX_SID_ANALYZER_LINE_SAMPLES = 20_000
export const MIN_SID_ANALYZER_MAX_EVENTS = 1
export const MAX_SID_ANALYZER_MAX_EVENTS = 50_000
export const DEFAULT_SID_ANALYZER_MAX_EVENTS = 5000
export const MAX_SID_ANALYZER_AUDIO_SECONDS = 60
export const SID_ANALYZER_CLEANUP_GRACE_MS = 10_000
export const MAX_SID_ANALYZER_TIMEOUT_MS = 120_000
export const SID_ANALYZER_MEASUREMENT_METHOD = 'checkpoint-sid-register-sampling'
export const UNSUPPORTED_SID_ANALYZER_MACHINE_MESSAGE =
  'SID analyzer is only supported on C64 and C128 because other machines do not have a SID chip.'

const SID_ANALYZER_TIMEOUT_FLOOR_MS = 10_000
const SID_ANALYZER_TIMEOUT_MARGIN_MS = 10_000
const SID_ANALYZER_PER_STOP_MS = 4
const CLEANUP_STOP_RESERVE_MS = 1_000
const STOP_TIMEOUT_PATTERN = /VICE did not stop within \d+ ms\./
const SID_REGISTER_START = 0xd400
const SID_REGISTER_END = 0xd418
const SID_REGISTER_COUNT = 0x19
const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const

export type SidAnalyzerTarget = 'primary' | 'isolated'
export type SidAnalyzerSampleMode = 'frame' | 'line'
export type SidAnalyzerVoiceSelection = 1 | 2 | 3 | 'all'
export type SidVoiceIndex = 1 | 2 | 3
export type SidWaveform = SidVoice['waveform']
export type SidAdsr = SidVoice['adsr']
export type SidSilentReason = 'waveform-off' | 'volume-zero' | 'filter-closed'
export type SidInterruptionKind =
  | 'retrigger-while-gate-held'
  | 'held-gate-frequency-change'
  | 'held-gate-waveform-change'
  | 'unexpected-gate-off'
  | 'voice-silent-while-gated'

export interface SidFrequencyNote {
  note: string
  midi: number
  cents: number
}

export interface SidObservedVoiceState {
  frequency: number
  frequencyHz: number
  note: string | null
  cents: number | null
  pulseWidth: number
  waveform: SidWaveform
  adsr: SidAdsr
  control: number
  gate: boolean
  silent: boolean
  silentReasons: SidSilentReason[]
}

export interface SidRegisterSample {
  frame: number
  line: number
  cycle?: number
  registers: Buffer | readonly number[]
}

export interface SidEventBase {
  frame: number
  line: number
  cycle?: number
  sample: number
  observedAtSample: true
}

export interface SidVoiceEventBase extends SidEventBase {
  voice: SidVoiceIndex
}

export interface SidGateEvent extends SidVoiceEventBase {
  type: 'gate-rise' | 'gate-fall'
  frequency: number
  frequencyHz: number
  note: string | null
  cents: number | null
  pulseWidth: number
  waveform: SidWaveform
  control: number
  adsr: SidAdsr
  retrigger?: boolean
  durationFrames?: number | null
  durationSeconds?: number | null
  durationSamples?: number | null
}

export interface SidFrequencyChangeEvent extends SidVoiceEventBase {
  type: 'freq-change'
  from: number
  to: number
  fromHz: number
  toHz: number
  note: string | null
  cents: number | null
}

export interface SidWaveformChangeEvent extends SidVoiceEventBase {
  type: 'waveform-change'
  from: SidWaveform
  to: SidWaveform
  fromControl: number
  toControl: number
}

export interface SidPulseChangeEvent extends SidVoiceEventBase {
  type: 'pulse-change'
  from: number
  to: number
}

export interface SidAdsrChangeEvent extends SidVoiceEventBase {
  type: 'adsr-change'
  from: SidAdsr
  to: SidAdsr
}

export interface SidSilenceEvent extends SidVoiceEventBase {
  type: 'voice-silent' | 'voice-audible'
  silent: boolean
  reasons: SidSilentReason[]
  gate: boolean
  initial?: boolean
}

export type SidVoiceEvent =
  | SidGateEvent
  | SidFrequencyChangeEvent
  | SidWaveformChangeEvent
  | SidPulseChangeEvent
  | SidAdsrChangeEvent
  | SidSilenceEvent

export interface SidFilterState {
  cutoff: number
  cutoffHz: number
  resonance: number
  routing: number
  mode: SidState['filter']['mode']
}

export interface SidFilterChangeEvent extends SidEventBase {
  type: 'filter-change'
  from: SidFilterState
  to: SidFilterState
}

export interface SidVolumeChangeEvent extends SidEventBase {
  type: 'volume-change'
  from: number
  to: number
}

export type SidGlobalChangeEvent = SidFilterChangeEvent | SidVolumeChangeEvent

export interface SidInterruption {
  kind: SidInterruptionKind
  voice: SidVoiceIndex
  frame: number
  line: number
  cycle?: number
  sample: number
  observedAtSample: true
  inferred?: boolean
  detail: string
}

export interface SidNoteEvent extends SidVoiceEventBase {
  type: 'note-on' | 'note-off'
  frequency: number
  frequencyHz: number
  note: string | null
  cents: number | null
  pulseWidth: number
  waveform: SidWaveform
  control: number
  adsr: SidAdsr
  retrigger?: boolean
  durationFrames?: number | null
  durationSeconds?: number | null
  durationSamples?: number | null
}

export interface SidVoiceSummary {
  index: SidVoiceIndex
  noteEvents: SidNoteEvent[]
  events: SidVoiceEvent[]
  interruptions: SidInterruption[]
  activeFrames: number
  activePercent: number
  silentFrames: number
  silentPercent: number
  gateRises: number
  gateFalls: number
  retriggers: number
  heldGateChanges: number
  samplesObserved: number
  initial: SidObservedVoiceState | null
  final: SidObservedVoiceState | null
}

export interface SidFilterSummary {
  initial: SidFilterState | null
  final: SidFilterState | null
  changes: number
  changeEvents: SidFilterChangeEvent[]
}

export interface SidVolumeSummary {
  initial: number | null
  final: number | null
  changes: number
  changeEvents: SidVolumeChangeEvent[]
}

export interface SidEventTotals {
  samples: number
  events: number
  storedEvents: number
  omittedEvents: number
  noteEvents: number
  storedNoteEvents: number
  interruptions: number
  storedInterruptions: number
}

export interface SidAnalyzerAggregateOptions {
  machine: MachineId
  videoStandard: VideoStandard
  model: SidState['model']
  voices: SidVoiceIndex[]
  detectInterruptions: boolean
  maxEvents?: number
  frames?: number
  sampleMode?: SidAnalyzerSampleMode
  sampleEvery?: number
  warnings?: string[]
}

export interface SidAnalyzerAggregateResult {
  model: SidState['model']
  clockHz: number
  voices: Partial<Record<'1' | '2' | '3', SidVoiceSummary>>
  filter: SidFilterSummary
  volume: SidVolumeSummary
  interruptions: SidInterruption[]
  totals: SidEventTotals
  warnings: string[]
}

export interface SidAnalyzerSampling {
  sampleMode: SidAnalyzerSampleMode
  sampleEvery: number
  intervalSeconds: number
  linesPerFrame: number
  samplesPerFrame: number
  sampledLines: number[]
  frameBoundaryLine: number
  samplesRequested: number
  samplesCollected: number
  missedStops: number
  duplicateStops: number
  complete: boolean
  writeOnlyRegisterReads: true
  missedWritesPossible: true
}

export interface SidAudioAnalysis {
  audioDerived: true
  bitsPerSample: number
  sampleFrames: number
  durationSeconds: number
  peak: number
  rms: number
  peakDbfs: number | null
  rmsDbfs: number | null
  clippedSamples: number
  silent: boolean
  note: string
}

export interface SidAudioResult {
  path: string
  sampleRate: number
  channels: number
  peak: number
  rms: number
  seconds: number
  frames: number
  nominalSeconds: number
  sampleFrames: number
  nominalSampleFrames: number
  preambleSamples: number
  warnings: string[]
  analysis: SidAudioAnalysis
}

export interface SidAnalyzerRequest {
  target: SidAnalyzerTarget
  build: BuildIdentity
  machine: MachineId
  videoStandard: VideoStandard
  labels: Record<string, number>
  prgPath?: string
  buildStore?: ArtifactStore
  model?: string
  runAddress?: number
  frames: number
  sampleMode: SidAnalyzerSampleMode
  sampleEvery: number
  voices: SidAnalyzerVoiceSelection
  detectInterruptions: boolean
  includeAudio: boolean
  audioSnapshotPath?: string
  maxEvents: number
  resume: boolean
  serverVersion: string
  warnings?: string[]
  /** Test seam; production uses the derived wall budget. */
  timeoutMs?: number
}

export interface SidAnalyzerSession {
  readonly checkpoint?: number
  readonly state?: string
  start(options: ViceSessionStartOptions): Promise<void>
  stop(): Promise<void>
  pause?(): Promise<void>
  registers(): Promise<ViceRegisterMap>
  readMemory(start: number, end: number, io?: boolean): Promise<number[]>
  getResource(name: string): Promise<{ value?: number | string }>
  dumpSnapshot?(filename: string): Promise<void>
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
  run(): Promise<void>
}

export interface SidAnalyzerDeps {
  createSession: () => SidAnalyzerSession
  primary?: SidAnalyzerSession
  /** Runs after sampling/cleanup and before an optional primary resume. */
  finalizeResult?: (result: SidAnalyzerResult) => Promise<void>
}

export interface SidAnalyzerResult {
  build: BuildIdentity
  serverVersion: string
  machine: MachineId
  videoStandard: VideoStandard
  model: SidState['model']
  clockHz: number
  frames: number
  sampleMode: SidAnalyzerSampleMode
  sampleEvery: number
  sampleIntervalSeconds: number
  measurementMethod: string
  sampling: SidAnalyzerSampling
  voices: Partial<Record<'1' | '2' | '3', SidVoiceSummary>>
  filter: SidFilterSummary
  volume: SidVolumeSummary
  interruptions: SidInterruption[]
  totals: SidEventTotals
  audio?: SidAudioResult
  warnings: string[]
}

export interface SidSampledEvent {
  seq: number
  observedAtSample: true
  missedWritesPossible: true
  frame: number
  line: number
  cycle: number
  register: string
  value: number
  voice: number | null
  eventKind: string
}

function sidRegister(offset: number): string {
  return `$d4${offset.toString(16).padStart(2, '0')}`
}

function sidFilterModeBits(mode: SidFilterState['mode']): number {
  if (mode === 'high') return 0x40
  if (mode === 'band') return 0x20
  if (mode === 'low') return 0x10
  return 0
}

/**
 * Convert aggregate observed-at-sample events into deterministic sample-trace
 * records. Every record is explicitly observed at a sample and may have missed
 * writes between samples.
 */
export function sidSampledEvents(aggregate: SidAnalyzerAggregateResult): SidSampledEvent[] {
  interface Pending {
    sample: number
    priority: number
    voice: number
    order: number
    event: SidSampledEvent
  }
  const pending: Pending[] = []
  let order = 0
  const volumeAt = (sampleIndex: number): number => {
    let volume = aggregate.volume.initial ?? 0
    for (const change of aggregate.volume.changeEvents) {
      if (change.sample <= sampleIndex) volume = change.to
      else break
    }
    return volume & 0x0f
  }
  const filterAt = (sampleIndex: number): SidFilterState | null => {
    let state = aggregate.filter.initial
    for (const change of aggregate.filter.changeEvents) {
      if (change.sample <= sampleIndex) state = change.to
      else break
    }
    return state
  }
  const pushGlobal = (
    sampleIndex: number,
    priority: number,
    frame: number,
    line: number,
    cycle: number,
    register: number,
    value: number,
    eventKind: string
  ): void => {
    pending.push({
      sample: sampleIndex,
      priority,
      voice: 0,
      order: order++,
      event: {
        seq: 0,
        observedAtSample: true,
        missedWritesPossible: true,
        frame,
        line,
        cycle,
        register: sidRegister(register),
        value: value & 0xff,
        voice: null,
        eventKind
      }
    })
  }
  for (const event of aggregate.filter.changeEvents) {
    const sampleIndex = event.sample
    const frame = event.frame
    const line = event.line
    const cycle = event.cycle ?? 0
    const from = event.from
    const to = event.to
    if (from.cutoff !== to.cutoff) {
      pushGlobal(sampleIndex, 0, frame, line, cycle, 0x15, (to.cutoff >> 8) & 0x07, 'filter-change')
      pushGlobal(sampleIndex, 0, frame, line, cycle, 0x16, to.cutoff & 0xff, 'filter-change')
    }
    if (from.routing !== to.routing || from.resonance !== to.resonance) {
      pushGlobal(
        sampleIndex,
        0,
        frame,
        line,
        cycle,
        0x17,
        ((to.resonance & 0x0f) << 4) | (to.routing & 0x0f),
        'filter-change'
      )
    }
    if (from.mode !== to.mode) {
      pushGlobal(
        sampleIndex,
        0,
        frame,
        line,
        cycle,
        0x18,
        sidFilterModeBits(to.mode) | volumeAt(sampleIndex),
        'filter-change'
      )
    }
  }
  for (const event of aggregate.volume.changeEvents) {
    const filter = filterAt(event.sample)
    const modeBits = filter === null ? 0 : sidFilterModeBits(filter.mode)
    pushGlobal(
      event.sample,
      1,
      event.frame,
      event.line,
      event.cycle ?? 0,
      0x18,
      modeBits | (event.to & 0x0f),
      'volume-change'
    )
  }
  const typePriority: Record<string, number> = {
    'gate-rise': 0,
    'gate-fall': 0,
    'freq-change': 1,
    'waveform-change': 2,
    'pulse-change': 3,
    'adsr-change': 4,
    'voice-silent': 5,
    'voice-audible': 5
  }
  const pushVoice = (
    event: SidVoiceEvent,
    base: number,
    register: number,
    value: number,
    voice: number,
    eventKind: string
  ): void => {
    pending.push({
      sample: event.sample,
      priority: 2,
      voice,
      order: order++,
      event: {
        seq: 0,
        observedAtSample: true,
        missedWritesPossible: true,
        frame: event.frame,
        line: event.line,
        cycle: event.cycle ?? 0,
        register: sidRegister(base + register),
        value,
        voice,
        eventKind
      }
    })
  }
  for (const voiceKey of ['1', '2', '3'] as const) {
    const summary = aggregate.voices[voiceKey]
    if (summary === undefined) continue
    const base = (summary.index - 1) * 7
    for (const event of summary.events) {
      if (
        event.type === 'gate-rise' ||
        event.type === 'gate-fall' ||
        event.type === 'waveform-change' ||
        event.type === 'voice-silent' ||
        event.type === 'voice-audible'
      ) {
        let value: number
        if (event.type === 'waveform-change') value = event.toControl
        else if (event.type === 'gate-rise' || event.type === 'gate-fall') value = event.control
        else if (event.type === 'voice-silent' || event.type === 'voice-audible') {
          value = event.gate ? 1 : 0
        } else value = 0
        pushVoice(event, base, 4, value & 0xff, event.voice, event.type)
      } else if (event.type === 'freq-change') {
        pushVoice(event, base, 0, event.to & 0xffff, event.voice, event.type)
      } else if (event.type === 'pulse-change') {
        pushVoice(event, base, 2, event.to & 0x0fff, event.voice, event.type)
      } else if (event.type === 'adsr-change') {
        if (event.from.attack !== event.to.attack || event.from.decay !== event.to.decay) {
          pushVoice(
            event,
            base,
            5,
            (event.to.attack << 4) | event.to.decay,
            event.voice,
            event.type
          )
        }
        if (event.from.sustain !== event.to.sustain || event.from.release !== event.to.release) {
          pushVoice(
            event,
            base,
            6,
            (event.to.sustain << 4) | event.to.release,
            event.voice,
            event.type
          )
        }
      }
    }
  }
  pending.sort(
    (left, right) =>
      left.sample - right.sample ||
      left.priority - right.priority ||
      left.voice - right.voice ||
      (typePriority[left.event.eventKind] ?? 9) - (typePriority[right.event.eventKind] ?? 9) ||
      left.order - right.order
  )
  return pending.map((entry, index) => ({ ...entry.event, seq: index }))
}

export interface SidAnalyzerResolveContext {
  store: ArtifactStore
  primary: { live: boolean; runningBuild?: BuildIdentity }
  lastBuild?: BuildResult
  videoStandard: VideoStandard
  model?: string
}

export interface ResolvedSidAnalyzerTarget {
  target: SidAnalyzerTarget
  identity: BuildIdentity
  prgPath: string
  labels: Record<string, number>
  machine: MachineId
  videoStandard: VideoStandard
  model?: string
  runAddress?: number
  warnings: string[]
}

class CleanupTimeoutError extends Error {
  constructor() {
    super('Cleanup timed out.')
    this.name = 'CleanupTimeoutError'
  }
}

function roundDigit(value: number, digits: number): number {
  const scale = 10 ** digits
  return Math.round(value * scale) / scale
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function sentence(message: string): string {
  const trimmed = message.trim()
  if (trimmed === '') return 'The SID analyzer failed.'
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`
}

function formatAddress(address: number): string {
  return `$${address.toString(16).padStart(4, '0')}`
}

export function isSidAnalyzerMachine(machine: MachineId): boolean {
  return machine === 'c64' || machine === 'c128'
}

export function selectedSidVoices(selection: SidAnalyzerVoiceSelection): SidVoiceIndex[] {
  if (selection === 'all') return [1, 2, 3]
  if (selection === 1 || selection === 2 || selection === 3) return [selection]
  throw new Error('SID analyzer voices must be 1, 2, 3 or "all".')
}

/** Equal-tempered note and signed cents for a SID frequency in Hz. */
export function frequencyToNote(hz: number): SidFrequencyNote | null {
  if (!Number.isFinite(hz) || hz <= 0) return null
  const midiFloat = 69 + 12 * Math.log2(hz / 440)
  const midi = Math.round(midiFloat)
  const cents = roundDigit((midiFloat - midi) * 100, 2)
  const name = NOTE_NAMES[((midi % 12) + 12) % 12] ?? 'C'
  const octave = Math.floor(midi / 12) - 1
  return { note: `${name}${octave}`, midi, cents }
}

/** Deterministic raster sample lines for line mode. */
export function sidAnalyzerSampleLines(linesPerFrame: number, sampleEvery: number): number[] {
  if (!Number.isInteger(linesPerFrame) || linesPerFrame < 1) {
    throw new Error('SID analyzer linesPerFrame must be a positive integer.')
  }
  if (
    !Number.isInteger(sampleEvery) ||
    sampleEvery < MIN_SID_ANALYZER_SAMPLE_EVERY ||
    sampleEvery > MAX_SID_ANALYZER_LINE_SAMPLE_EVERY
  ) {
    throw new Error(
      `SID analyzer sampleEvery must be an integer between ${MIN_SID_ANALYZER_SAMPLE_EVERY} and ${MAX_SID_ANALYZER_LINE_SAMPLE_EVERY} for line mode.`
    )
  }
  const lines: number[] = []
  for (let line = 0; line < linesPerFrame; line += sampleEvery) lines.push(line)
  return lines
}

function registerByte(registers: Buffer, offset: number): number {
  return registers[offset] ?? 0
}

function voiceSilenceReasons(
  voice: SidVoice,
  state: SidState,
  voiceIndex: number
): SidSilentReason[] {
  const reasons: SidSilentReason[] = []
  const waveform = voice.waveform
  if (!waveform.triangle && !waveform.sawtooth && !waveform.pulse && !waveform.noise) {
    reasons.push('waveform-off')
  }
  if (state.filter.volume === 0) reasons.push('volume-zero')
  const routed = (state.filter.routing & (1 << voiceIndex)) !== 0
  if (routed && state.filter.mode === 'off') reasons.push('filter-closed')
  return reasons
}

function observeVoice(
  state: SidState,
  registers: Buffer,
  index: SidVoiceIndex
): SidObservedVoiceState {
  const voice = state.voices[index - 1]
  if (voice === undefined) throw new Error(UNSUPPORTED_SID_ANALYZER_MACHINE_MESSAGE)
  const control = registerByte(registers, (index - 1) * 7 + 4)
  const frequency = frequencyToNote(voice.frequencyHz)
  const silentReasons = voiceSilenceReasons(voice, state, index - 1)
  return {
    frequency: voice.frequency,
    frequencyHz: voice.frequencyHz,
    note: frequency?.note ?? null,
    cents: frequency?.cents ?? null,
    pulseWidth: voice.pulseWidth,
    waveform: voice.waveform,
    adsr: voice.adsr,
    control,
    gate: voice.waveform.gate,
    silent: silentReasons.length > 0,
    silentReasons
  }
}

function filterStateOf(state: SidState): SidFilterState {
  return {
    cutoff: state.filter.cutoff,
    cutoffHz: state.filter.cutoffHz,
    resonance: state.filter.resonance,
    routing: state.filter.routing,
    mode: state.filter.mode
  }
}

function filterChanged(before: SidFilterState, after: SidFilterState): boolean {
  return (
    before.cutoff !== after.cutoff ||
    before.resonance !== after.resonance ||
    before.routing !== after.routing ||
    before.mode !== after.mode
  )
}

function adsrChanged(before: SidAdsr, after: SidAdsr): boolean {
  return (
    before.attack !== after.attack ||
    before.decay !== after.decay ||
    before.sustain !== after.sustain ||
    before.release !== after.release
  )
}

interface InternalVoice {
  index: SidVoiceIndex
  events: SidVoiceEvent[]
  noteEvents: SidNoteEvent[]
  interruptions: SidInterruption[]
  activeFrames: Set<number>
  silentFrames: Set<number>
  gateRises: number
  gateFalls: number
  retriggers: number
  heldGateChanges: number
  samplesObserved: number
  initial: SidObservedVoiceState | null
  final: SidObservedVoiceState | null
  previous: SidObservedVoiceState | null
  silentWhileGated: boolean
  hadObservedGateHigh: boolean
  noteStart?: {
    frame: number
    line: number
    cycle?: number
    sample: number
    position: number | null
  }
}

interface PendingEntry {
  event: SidVoiceEvent | SidGlobalChangeEvent
  voice?: InternalVoice
  noteEvents?: SidNoteEvent[]
  interruptions?: SidInterruption[]
}

function voiceKey(index: SidVoiceIndex): '1' | '2' | '3' {
  return String(index) as '1' | '2' | '3'
}

/**
 * Aggregate sampled SID register latches into observed-at-sample voice events,
 * note spans, interruptions and filter/volume change summaries. The input is
 * decoded with the existing `decodeSidState` helper; write-only register limits
 * are always disclosed in the warnings.
 */
export function aggregateSidSamples(
  samples: readonly SidRegisterSample[],
  options: SidAnalyzerAggregateOptions
): SidAnalyzerAggregateResult {
  if (!isSidAnalyzerMachine(options.machine)) {
    throw new Error(UNSUPPORTED_SID_ANALYZER_MACHINE_MESSAGE)
  }
  const maxEvents = options.maxEvents ?? DEFAULT_SID_ANALYZER_MAX_EVENTS
  if (
    !Number.isInteger(maxEvents) ||
    maxEvents < MIN_SID_ANALYZER_MAX_EVENTS ||
    maxEvents > MAX_SID_ANALYZER_MAX_EVENTS
  ) {
    throw new Error(
      `SID analyzer maxEvents must be an integer between ${MIN_SID_ANALYZER_MAX_EVENTS} and ${MAX_SID_ANALYZER_MAX_EVENTS}.`
    )
  }
  const profile = machineProfile(options.machine, options.videoStandard)
  const linesPerFrame = profile.linesPerFrame
  const refreshHz = profile.refreshHz
  const selected = [...new Set(options.voices)].sort((left, right) => left - right)
  const frames =
    options.frames ??
    (samples.length > 0 ? Math.max(...samples.map((sample) => sample.frame)) + 1 : 0)
  const ordered = samples
    .map((sample, index) => ({ sample, index }))
    .sort(
      (left, right) =>
        left.sample.frame - right.sample.frame ||
        left.sample.line - right.sample.line ||
        (left.sample.cycle ?? 0) - (right.sample.cycle ?? 0) ||
        left.index - right.index
    )
    .map((entry) => entry.sample)

  const voices = new Map<SidVoiceIndex, InternalVoice>()
  for (const index of selected) {
    voices.set(index, {
      index,
      events: [],
      noteEvents: [],
      interruptions: [],
      activeFrames: new Set(),
      silentFrames: new Set(),
      gateRises: 0,
      gateFalls: 0,
      retriggers: 0,
      heldGateChanges: 0,
      samplesObserved: 0,
      initial: null,
      final: null,
      previous: null,
      silentWhileGated: false,
      hadObservedGateHigh: false
    })
  }

  const filterSummary: SidFilterSummary = {
    initial: null,
    final: null,
    changes: 0,
    changeEvents: []
  }
  const volumeSummary: SidVolumeSummary = {
    initial: null,
    final: null,
    changes: 0,
    changeEvents: []
  }
  const globalInterruptions: SidInterruption[] = []
  let totalEvents = 0
  let storedEvents = 0
  let omittedEvents = 0
  let totalNoteEvents = 0
  let storedNoteEvents = 0
  let totalInterruptions = 0
  let storedInterruptions = 0

  const pushEntry = (entry: PendingEntry): void => {
    totalEvents += 1
    const noteEvents = entry.noteEvents ?? []
    const interruptions = entry.interruptions ?? []
    totalNoteEvents += noteEvents.length
    totalInterruptions += interruptions.length
    if (storedEvents >= maxEvents) {
      omittedEvents += 1
      return
    }
    storedEvents += 1
    if (entry.event.type === 'filter-change') {
      filterSummary.changeEvents.push(entry.event)
    } else if (entry.event.type === 'volume-change') {
      volumeSummary.changeEvents.push(entry.event)
    } else {
      entry.voice?.events.push(entry.event)
    }
    for (const noteEvent of noteEvents) {
      entry.voice?.noteEvents.push(noteEvent)
      storedNoteEvents += 1
    }
    for (const interruption of interruptions) {
      entry.voice?.interruptions.push(interruption)
      globalInterruptions.push(interruption)
      storedInterruptions += 1
    }
  }

  const model = options.model
  let clockHz = 0
  const sortedSamples = ordered
  for (let sampleIndex = 0; sampleIndex < sortedSamples.length; sampleIndex += 1) {
    const sample = sortedSamples[sampleIndex]!
    const registers = Buffer.alloc(SID_REGISTER_COUNT, 0)
    const source = Buffer.isBuffer(sample.registers)
      ? sample.registers
      : Buffer.from(sample.registers)
    for (let index = 0; index < SID_REGISTER_COUNT; index += 1) {
      registers[index] = source[index] ?? 0
    }
    const state = decodeSidState(options.machine, registers, model, options.videoStandard)
    if (!state.supported) throw new Error(UNSUPPORTED_SID_ANALYZER_MACHINE_MESSAGE)
    clockHz = state.clockHz
    const filterNow = filterStateOf(state)
    const volumeNow = state.filter.volume
    const cycle = sample.cycle !== undefined ? { cycle: sample.cycle } : {}

    if (sampleIndex === 0) {
      filterSummary.initial = filterNow
      filterSummary.final = filterNow
      volumeSummary.initial = volumeNow
      volumeSummary.final = volumeNow
    } else {
      if (filterSummary.final === null) {
        filterSummary.initial = filterNow
        filterSummary.final = filterNow
      } else if (filterChanged(filterSummary.final, filterNow)) {
        filterSummary.changes += 1
        pushEntry({
          event: {
            type: 'filter-change',
            frame: sample.frame,
            line: sample.line,
            ...cycle,
            sample: sampleIndex,
            observedAtSample: true,
            from: filterSummary.final,
            to: filterNow
          }
        })
        filterSummary.final = filterNow
      } else {
        filterSummary.final = filterNow
      }
      if (volumeSummary.final === null) {
        volumeSummary.initial = volumeNow
        volumeSummary.final = volumeNow
      } else if (volumeSummary.final !== volumeNow) {
        volumeSummary.changes += 1
        pushEntry({
          event: {
            type: 'volume-change',
            frame: sample.frame,
            line: sample.line,
            ...cycle,
            sample: sampleIndex,
            observedAtSample: true,
            from: volumeSummary.final,
            to: volumeNow
          }
        })
        volumeSummary.final = volumeNow
      }
    }

    for (const index of selected) {
      const voice = voices.get(index)!
      const current = observeVoice(state, registers, index)
      voice.samplesObserved += 1
      if (current.gate) voice.activeFrames.add(sample.frame)
      if (current.silent) voice.silentFrames.add(sample.frame)
      voice.final = current

      if (voice.previous === null) {
        voice.initial = current
        voice.previous = current
        voice.hadObservedGateHigh = current.gate
        voice.silentWhileGated = current.silent && current.gate
        if (current.silent && current.gate) {
          const interruptions: SidInterruption[] = []
          if (current.gate && options.detectInterruptions) {
            interruptions.push({
              kind: 'voice-silent-while-gated',
              voice: index,
              frame: sample.frame,
              line: sample.line,
              ...cycle,
              sample: sampleIndex,
              observedAtSample: true,
              detail: `Voice ${index} was observed silent while its gate bit was set (${current.silentReasons.join(', ')}).`
            })
          }
          pushEntry({
            event: {
              type: 'voice-silent',
              voice: index,
              frame: sample.frame,
              line: sample.line,
              ...cycle,
              sample: sampleIndex,
              observedAtSample: true,
              silent: true,
              reasons: current.silentReasons,
              gate: current.gate,
              initial: true
            },
            voice,
            interruptions
          })
        }
        continue
      }

      const previous = voice.previous
      const gateRise = !previous.gate && current.gate
      const gateFall = previous.gate && !current.gate
      const held = previous.gate && current.gate
      const frequencyChanged = previous.frequency !== current.frequency
      const waveformChanged = (previous.control & 0xfe) !== (current.control & 0xfe)
      const pulseChanged = previous.pulseWidth !== current.pulseWidth
      const voiceAdsrChanged = adsrChanged(previous.adsr, current.adsr)
      const silentChanged = previous.silent !== current.silent
      const currentSilentWhileGated = current.silent && current.gate
      const becameSilentWhileGated = currentSilentWhileGated && !voice.silentWhileGated
      const base = {
        voice: index,
        frame: sample.frame,
        line: sample.line,
        ...cycle,
        sample: sampleIndex,
        observedAtSample: true as const
      }
      const silenceWhileGatedInterruption = (
        kind: SidInterruptionKind = 'voice-silent-while-gated'
      ): SidInterruption => ({
        kind,
        voice: index,
        frame: sample.frame,
        line: sample.line,
        ...cycle,
        sample: sampleIndex,
        observedAtSample: true,
        detail: `Voice ${index} was observed silent while its gate bit was set (${current.silentReasons.join(', ')}).`
      })
      const silentWhileGatedAttached = { value: false }
      const attachSilentWhileGated = (interruptions: SidInterruption[]): SidInterruption[] => {
        if (
          becameSilentWhileGated &&
          options.detectInterruptions &&
          !silentWhileGatedAttached.value
        ) {
          silentWhileGatedAttached.value = true
          interruptions.push(silenceWhileGatedInterruption())
        }
        return interruptions
      }

      if (gateRise) {
        voice.gateRises += 1
        const retrigger = voice.hadObservedGateHigh
        if (retrigger) voice.retriggers += 1
        voice.hadObservedGateHigh = true
        const noteEvent: SidNoteEvent = {
          type: 'note-on',
          ...base,
          frequency: current.frequency,
          frequencyHz: current.frequencyHz,
          note: current.note,
          cents: current.cents,
          pulseWidth: current.pulseWidth,
          waveform: current.waveform,
          control: current.control,
          adsr: current.adsr,
          retrigger
        }
        const interruptions = attachSilentWhileGated([])
        pushEntry({
          event: {
            type: 'gate-rise',
            ...base,
            frequency: current.frequency,
            frequencyHz: current.frequencyHz,
            note: current.note,
            cents: current.cents,
            pulseWidth: current.pulseWidth,
            waveform: current.waveform,
            control: current.control,
            adsr: current.adsr,
            retrigger
          },
          voice,
          noteEvents: [noteEvent],
          interruptions
        })
        voice.noteStart = {
          frame: sample.frame,
          line: sample.line,
          ...cycle,
          sample: sampleIndex,
          position:
            refreshHz !== null && linesPerFrame !== null
              ? sample.frame + sample.line / linesPerFrame
              : null
        }
      } else if (gateFall) {
        voice.gateFalls += 1
        const start = voice.noteStart
        const position =
          refreshHz !== null && linesPerFrame !== null
            ? sample.frame + sample.line / linesPerFrame
            : null
        let durationFrames: number | null = null
        let durationSeconds: number | null = null
        const durationSamples = start !== undefined ? sampleIndex - start.sample : null
        if (start !== undefined && start.position !== null && position !== null) {
          durationFrames = roundDigit(position - start.position, 4)
          if (refreshHz !== null) {
            durationSeconds = roundDigit((position - start.position) / refreshHz, 6)
          }
        }
        const effectChanged =
          frequencyChanged || waveformChanged || pulseChanged || voiceAdsrChanged
        const shortGate = start !== undefined && durationSamples !== null && durationSamples <= 1
        const interruptions: SidInterruption[] = []
        if (options.detectInterruptions && (effectChanged || shortGate)) {
          interruptions.push({
            kind: 'unexpected-gate-off',
            voice: index,
            frame: sample.frame,
            line: sample.line,
            ...cycle,
            sample: sampleIndex,
            observedAtSample: true,
            detail: effectChanged
              ? `Voice ${index} gate fell with a compound register change in the same sample interval (${[
                  frequencyChanged ? 'frequency' : '',
                  waveformChanged ? 'control/waveform' : '',
                  pulseChanged ? 'pulse' : '',
                  voiceAdsrChanged ? 'ADSR' : ''
                ]
                  .filter(Boolean)
                  .join(', ')}).`
              : `Voice ${index} gate was observed high at one sample and low at the next sample (single-sample observed pulse); the actual high duration between samples is unknown.`
          })
        }
        const noteEvent: SidNoteEvent = {
          type: 'note-off',
          ...base,
          frequency: current.frequency,
          frequencyHz: current.frequencyHz,
          note: current.note,
          cents: current.cents,
          pulseWidth: current.pulseWidth,
          waveform: current.waveform,
          control: current.control,
          adsr: current.adsr,
          durationFrames,
          durationSeconds,
          durationSamples
        }
        pushEntry({
          event: {
            type: 'gate-fall',
            ...base,
            frequency: current.frequency,
            frequencyHz: current.frequencyHz,
            note: current.note,
            cents: current.cents,
            pulseWidth: current.pulseWidth,
            waveform: current.waveform,
            control: current.control,
            adsr: current.adsr,
            durationFrames,
            durationSeconds,
            durationSamples
          },
          voice,
          noteEvents: [noteEvent],
          interruptions
        })
        voice.noteStart = undefined
      }

      if (frequencyChanged) {
        const interruptions: SidInterruption[] = []
        if (held && options.detectInterruptions) {
          interruptions.push({
            kind: 'held-gate-frequency-change',
            voice: index,
            frame: sample.frame,
            line: sample.line,
            ...cycle,
            sample: sampleIndex,
            observedAtSample: true,
            detail: `Voice ${index} frequency changed while its gate bit remained observed high (${previous.frequencyHz.toFixed(2)} Hz to ${current.frequencyHz.toFixed(2)} Hz).`
          })
        }
        const note = frequencyToNote(current.frequencyHz)
        pushEntry({
          event: {
            type: 'freq-change',
            ...base,
            from: previous.frequency,
            to: current.frequency,
            fromHz: previous.frequencyHz,
            toHz: current.frequencyHz,
            note: note?.note ?? null,
            cents: note?.cents ?? null
          },
          voice,
          interruptions
        })
      }

      if (waveformChanged) {
        const interruptions: SidInterruption[] = []
        if (held && options.detectInterruptions) {
          interruptions.push(
            {
              kind: 'held-gate-waveform-change',
              voice: index,
              frame: sample.frame,
              line: sample.line,
              ...cycle,
              sample: sampleIndex,
              observedAtSample: true,
              detail: `Voice ${index} control/waveform bits changed while its gate bit remained observed high.`
            },
            {
              kind: 'retrigger-while-gate-held',
              voice: index,
              frame: sample.frame,
              line: sample.line,
              ...cycle,
              sample: sampleIndex,
              observedAtSample: true,
              inferred: true,
              detail: `Voice ${index} control register was rewritten while the observed gate bit stayed set; this may indicate a retrigger write between samples, but a brief gate-low pulse between samples would be invisible.`
            }
          )
        }
        pushEntry({
          event: {
            type: 'waveform-change',
            ...base,
            from: previous.waveform,
            to: current.waveform,
            fromControl: previous.control,
            toControl: current.control
          },
          voice,
          interruptions
        })
      }

      if (pulseChanged) {
        pushEntry({
          event: {
            type: 'pulse-change',
            ...base,
            from: previous.pulseWidth,
            to: current.pulseWidth
          },
          voice
        })
      }

      if (voiceAdsrChanged) {
        pushEntry({
          event: {
            type: 'adsr-change',
            ...base,
            from: previous.adsr,
            to: current.adsr
          },
          voice
        })
      }

      if (silentChanged) {
        const interruptions = attachSilentWhileGated([])
        pushEntry({
          event: {
            type: current.silent ? 'voice-silent' : 'voice-audible',
            ...base,
            silent: current.silent,
            reasons: current.silentReasons,
            gate: current.gate
          },
          voice,
          interruptions
        })
      }

      if (held && (frequencyChanged || waveformChanged)) voice.heldGateChanges += 1
      voice.previous = current
      voice.silentWhileGated = currentSilentWhileGated
    }
  }

  const warnings: string[] = []
  const seenWarnings = new Set<string>()
  const pushWarning = (message: string): void => {
    if (seenWarnings.has(message)) return
    seenWarnings.add(message)
    warnings.push(message)
  }
  for (const message of options.warnings ?? []) pushWarning(message)
  pushWarning(
    'SID registers are write-only on VICE: sampled values are VICE I/O last-written register latches, not oscillator phase, envelope state or audio output; changes between samples can be missed.'
  )
  if (
    options.sampleMode === 'frame' &&
    options.sampleEvery !== undefined &&
    options.sampleEvery > 1
  ) {
    pushWarning(
      `Frame sampling observed only every ${options.sampleEvery} frame(s); transitions in skipped frames can be missed.`
    )
  }
  if (omittedEvents > 0) {
    pushWarning(
      `SID register events were capped at maxEvents=${maxEvents}; ${omittedEvents} event(s) were omitted and totals retains all ${totalEvents}.`
    )
  }

  const resultVoices: Partial<Record<'1' | '2' | '3', SidVoiceSummary>> = {}
  for (const index of selected) {
    const voice = voices.get(index)!
    resultVoices[voiceKey(index)] = {
      index,
      noteEvents: voice.noteEvents,
      events: voice.events,
      interruptions: voice.interruptions,
      activeFrames: voice.activeFrames.size,
      activePercent: frames > 0 ? roundDigit((voice.activeFrames.size / frames) * 100, 4) : 0,
      silentFrames: voice.silentFrames.size,
      silentPercent: frames > 0 ? roundDigit((voice.silentFrames.size / frames) * 100, 4) : 0,
      gateRises: voice.gateRises,
      gateFalls: voice.gateFalls,
      retriggers: voice.retriggers,
      heldGateChanges: voice.heldGateChanges,
      samplesObserved: voice.samplesObserved,
      initial: voice.initial,
      final: voice.final
    }
  }

  return {
    model,
    clockHz,
    voices: resultVoices,
    filter: filterSummary,
    volume: volumeSummary,
    interruptions: globalInterruptions,
    totals: {
      samples: sortedSamples.length,
      events: totalEvents,
      storedEvents,
      omittedEvents,
      noteEvents: totalNoteEvents,
      storedNoteEvents,
      interruptions: totalInterruptions,
      storedInterruptions
    },
    warnings
  }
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

async function verifyStoredTarget(
  store: ArtifactStore,
  identity: BuildIdentity
): Promise<{ prgPath: string; labels: Record<string, number> }> {
  try {
    return await verifyBuildArtifact(store, identity)
  } catch (error) {
    throw new Error(sentence(errorMessage(error)), { cause: error })
  }
}

/** Resolve one verified immutable build target for SID register analysis. */
export async function resolveSidAnalyzerTarget(
  target: SidAnalyzerTarget,
  context: SidAnalyzerResolveContext
): Promise<ResolvedSidAnalyzerTarget> {
  if (target !== 'primary' && target !== 'isolated') {
    throw new Error('SID analyzer target must be "primary" or "isolated".')
  }
  if (target === 'primary') {
    if (!context.primary.live || !context.primary.runningBuild) {
      throw new Error(
        'SID analyzer target "primary" requires a live primary session with a verified running build identity; call run or start first.'
      )
    }
    const identity = context.primary.runningBuild
    const verified = await verifyStoredTarget(context.store, identity)
    const entry = entryAddressFor(identity, verified.labels)
    return {
      target,
      identity,
      prgPath: verified.prgPath,
      labels: verified.labels,
      machine: identity.machine,
      videoStandard: context.videoStandard,
      ...(context.model !== undefined ? { model: context.model } : {}),
      ...(entry !== undefined ? { runAddress: entry } : {}),
      warnings: []
    }
  }

  let identity: BuildIdentity | undefined
  if (context.primary.live && context.primary.runningBuild !== undefined) {
    identity = context.primary.runningBuild
  } else if (context.lastBuild?.ok === true) {
    identity = context.lastBuild.artifacts.build
  }
  if (identity === undefined) {
    throw new Error(
      'SID analyzer target "isolated" requires a verified build in the builds/ store; build the project before retrying.'
    )
  }
  const verified = await verifyStoredTarget(context.store, identity)
  const entry = entryAddressFor(identity, verified.labels)
  const lastIdentity =
    context.lastBuild?.ok === true ? context.lastBuild.artifacts.build : undefined
  const warnings =
    context.primary.live &&
    context.primary.runningBuild !== undefined &&
    lastIdentity !== undefined &&
    lastIdentity.buildId !== identity.buildId
      ? [
          `The running primary build "${identity.buildId}" differs from the last build "${lastIdentity.buildId}"; the isolated SID analyzer run uses the running primary build.`
        ]
      : []
  return {
    target,
    identity,
    prgPath: verified.prgPath,
    labels: verified.labels,
    machine: identity.machine,
    videoStandard: context.videoStandard,
    ...(context.model !== undefined ? { model: context.model } : {}),
    ...(entry !== undefined ? { runAddress: entry } : {}),
    warnings
  }
}

function sidModelFromResource(resource: { value?: unknown }): SidState['model'] {
  const raw = typeof resource.value === 'string' ? resource.value.trim() : resource.value
  const value = typeof raw === 'string' && raw !== '' ? Number(raw) : raw
  if (raw === '' || typeof value !== 'number' || !Number.isInteger(value)) return 'unknown'
  if (value === 0) return '6581'
  if (value === 1 || value === 2) return '8580'
  return 'unknown'
}

export function sidAnalyzerTimeoutMs(
  sampleStopCount: number,
  frames: number,
  refreshHz: number | null
): number {
  const frameMs =
    refreshHz !== null && refreshHz > 0 ? Math.ceil((Math.max(1, frames) / refreshHz) * 1000) : 0
  const budget =
    frameMs * 2 +
    Math.max(1, sampleStopCount) * SID_ANALYZER_PER_STOP_MS +
    SID_ANALYZER_TIMEOUT_MARGIN_MS
  return Math.min(
    MAX_SID_ANALYZER_TIMEOUT_MS,
    Math.max(SID_ANALYZER_TIMEOUT_FLOOR_MS, Math.ceil(budget))
  )
}

function timeoutMessage(budgetMs: number, detail: string): string {
  return `SID analyzer timed out after ${budgetMs} ms while ${detail}; reduce frames or increase sampleEvery and retry.`
}

function cleanupTimeoutMessage(budgetMs: number): string {
  return `SID analyzer timed out during cleanup after ${budgetMs} ms; stop the emulator and retry.`
}

function remainingBudget(deadline: number, budgetMs: number, detail: string): number {
  const left = deadline - Date.now()
  if (left <= 0) throw new Error(timeoutMessage(budgetMs, detail))
  return left
}

async function awaitWithinDeadline<T>(
  operation: () => Promise<T>,
  deadline: number,
  budgetMs: number,
  detail: string
): Promise<T> {
  const left = remainingBudget(deadline, budgetMs, detail)
  const promise = operation()
  promise.catch(() => undefined)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(timeoutMessage(budgetMs, detail))),
          Math.max(1, Math.ceil(left))
        )
      })
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function awaitWithinTimeout<T>(timeoutMs: number, operation: () => Promise<T>): Promise<T> {
  if (timeoutMs <= 0) return Promise.reject(new CleanupTimeoutError())
  let promise: Promise<T>
  try {
    promise = operation()
  } catch (error) {
    return Promise.reject(error)
  }
  promise.catch(() => undefined)
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new CleanupTimeoutError()), Math.max(1, Math.ceil(timeoutMs)))
    })
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

async function resumeAndWait(session: SidAnalyzerSession, timeoutMs: number): Promise<StopInfo> {
  const bounded = Math.max(1, Math.ceil(timeoutMs))
  const stopped = session.waitForStop(timeoutMs)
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

async function waitForEntryStop(
  session: SidAnalyzerSession,
  entryCheckpoint: number,
  deadline: number,
  budgetMs: number
): Promise<void> {
  const timeoutError = (): Error =>
    new Error(timeoutMessage(budgetMs, 'waiting for the program entry'))
  const bounded = async <T>(promise: Promise<T>): Promise<T> => {
    const left = deadline - Date.now()
    if (left <= 0) throw timeoutError()
    promise.catch(() => undefined)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(timeoutError()), Math.max(1, Math.ceil(left)))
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
    if (deadline - Date.now() <= 0) throw timeoutError()
    currentWait = session.waitForStop(Math.max(1, deadline - Date.now()))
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
        if (deadline - Date.now() <= 0) throw timeoutError()
        currentWait = session.waitForStop(Math.max(1, deadline - Date.now()))
        currentWait.catch(() => undefined)
        continue
      }
      throw new Error(
        `SID analyzer saw an unexpected stop before the program entry (PC ${formatAddress(stop.pc)}); remove other breakpoints and watchpoints and retry.`
      )
    }
  } catch (error) {
    currentWait?.catch(() => undefined)
    runTracked?.catch(() => undefined)
    runFailure?.catch(() => undefined)
    if (error instanceof Error && STOP_TIMEOUT_PATTERN.test(error.message)) {
      throw timeoutError()
    }
    throw error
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

function validateRequestOptions(
  request: SidAnalyzerRequest,
  profile: ReturnType<typeof machineProfile>
): {
  selected: SidVoiceIndex[]
  linesPerFrame: number
  cyclesPerLine: number
  refreshHz: number
  boundaryLine: number
  sampleLines: number[]
  samplesPerFrame: number
  samplesRequested: number
  effectiveLineSpacing: number
  intervalSeconds: number
  stopCount: number
} {
  if (!isSidAnalyzerMachine(request.machine) || !profile.supportsSid) {
    throw new Error(UNSUPPORTED_SID_ANALYZER_MACHINE_MESSAGE)
  }
  if (
    profile.linesPerFrame === null ||
    profile.cyclesPerLine === null ||
    profile.refreshHz === null
  ) {
    throw new Error(UNSUPPORTED_SID_ANALYZER_MACHINE_MESSAGE)
  }
  if (
    !Number.isInteger(request.frames) ||
    request.frames < MIN_SID_ANALYZER_FRAMES ||
    request.frames > MAX_SID_ANALYZER_FRAMES
  ) {
    throw new Error(
      `SID analyzer frames must be an integer between ${MIN_SID_ANALYZER_FRAMES} and ${MAX_SID_ANALYZER_FRAMES}.`
    )
  }
  if (request.sampleMode !== 'frame' && request.sampleMode !== 'line') {
    throw new Error('SID analyzer sampleMode must be "frame" or "line".')
  }
  if (!Number.isInteger(request.sampleEvery) || request.sampleEvery < 1) {
    throw new Error(
      `SID analyzer sampleEvery must be an integer between ${MIN_SID_ANALYZER_SAMPLE_EVERY} and ${MAX_SID_ANALYZER_FRAME_SAMPLE_EVERY}.`
    )
  }
  if (request.sampleMode === 'frame' && request.sampleEvery > MAX_SID_ANALYZER_FRAME_SAMPLE_EVERY) {
    throw new Error(
      `SID analyzer sampleEvery must be an integer between ${MIN_SID_ANALYZER_SAMPLE_EVERY} and ${MAX_SID_ANALYZER_FRAME_SAMPLE_EVERY} for frame mode.`
    )
  }
  if (request.sampleMode === 'line' && request.sampleEvery > MAX_SID_ANALYZER_LINE_SAMPLE_EVERY) {
    throw new Error(
      `SID analyzer sampleEvery must be an integer between ${MIN_SID_ANALYZER_SAMPLE_EVERY} and ${MAX_SID_ANALYZER_LINE_SAMPLE_EVERY} for line mode.`
    )
  }
  const linesPerFrame = profile.linesPerFrame
  const cyclesPerLine = profile.cyclesPerLine
  const refreshHz = profile.refreshHz
  const boundaryLine = frameBoundaryFor(profile)
  const selected = selectedSidVoices(request.voices)
  const sampleLines =
    request.sampleMode === 'line'
      ? sidAnalyzerSampleLines(linesPerFrame, request.sampleEvery)
      : [boundaryLine]
  const samplesPerFrame = request.sampleMode === 'line' ? sampleLines.length : 1
  const samplesRequested =
    request.sampleMode === 'frame'
      ? Math.ceil(request.frames / request.sampleEvery)
      : request.frames * sampleLines.length
  if (request.sampleMode === 'line' && samplesRequested > MAX_SID_ANALYZER_LINE_SAMPLES) {
    throw new Error(
      `SID analyzer line sampling requested ${samplesRequested} samples, exceeding the ${MAX_SID_ANALYZER_LINE_SAMPLES}-sample feasibility bound measured on VICE 3.9; reduce frames or increase sampleEvery.`
    )
  }
  if (
    !Number.isInteger(request.maxEvents) ||
    request.maxEvents < MIN_SID_ANALYZER_MAX_EVENTS ||
    request.maxEvents > MAX_SID_ANALYZER_MAX_EVENTS
  ) {
    throw new Error(
      `SID analyzer maxEvents must be an integer between ${MIN_SID_ANALYZER_MAX_EVENTS} and ${MAX_SID_ANALYZER_MAX_EVENTS}.`
    )
  }
  if (typeof request.detectInterruptions !== 'boolean') {
    throw new Error('SID analyzer detectInterruptions must be a boolean.')
  }
  if (typeof request.includeAudio !== 'boolean') {
    throw new Error('SID analyzer includeAudio must be a boolean.')
  }
  if (typeof request.resume !== 'boolean') {
    throw new Error('SID analyzer resume must be a boolean.')
  }
  if (request.target !== 'primary' && request.target !== 'isolated') {
    throw new Error('SID analyzer target must be "primary" or "isolated".')
  }
  if (request.target === 'isolated' && request.resume === true) {
    throw new Error(
      'SID analyzer resume is only supported for target "primary"; omit resume or use target "primary".'
    )
  }
  if (
    request.includeAudio &&
    (request.audioSnapshotPath === undefined || request.audioSnapshotPath === '')
  ) {
    throw new Error('SID analyzer includeAudio requires a temporary snapshot path.')
  }
  if (request.target === 'isolated' && request.prgPath === undefined) {
    throw new Error(
      'SID analyzer target "isolated" requires a verified build PRG; build the project before retrying.'
    )
  }
  if (
    request.timeoutMs !== undefined &&
    (typeof request.timeoutMs !== 'number' ||
      !Number.isFinite(request.timeoutMs) ||
      request.timeoutMs <= 0)
  ) {
    throw new Error('SID analyzer timeoutMs must be a positive finite number.')
  }
  const effectiveLineSpacing =
    request.sampleMode === 'line' && sampleLines.length === 1 ? linesPerFrame : request.sampleEvery
  const intervalSeconds =
    request.sampleMode === 'frame'
      ? roundDigit(request.sampleEvery / refreshHz, 9)
      : roundDigit(effectiveLineSpacing / (refreshHz * linesPerFrame), 9)
  const stopCount =
    request.sampleMode === 'frame'
      ? request.frames * 2
      : request.frames * sampleLines.length +
        (sampleLines.length === 1 ? Math.max(0, request.frames - 1) : 0)
  return {
    selected,
    linesPerFrame,
    cyclesPerLine,
    refreshHz,
    boundaryLine,
    sampleLines,
    samplesPerFrame,
    samplesRequested,
    effectiveLineSpacing,
    intervalSeconds,
    stopCount
  }
}

function stopTimeoutDetail(line: number): string {
  return `waiting for raster line ${line}`
}

/**
 * Sample SID register latches at deterministic frame or line boundaries on the
 * live primary session or a fresh isolated VICE session. All checkpoints and
 * temporary children are removed in finally; the primary CPU stays stopped
 * unless resume:true and the run (including finalizeResult) succeeds.
 */
export async function runSidAnalyzer(
  request: SidAnalyzerRequest,
  deps: SidAnalyzerDeps
): Promise<SidAnalyzerResult> {
  const profile = machineProfile(request.machine, request.videoStandard)
  const validated = validateRequestOptions(request, profile)
  if (request.target === 'primary' && deps.primary === undefined) {
    throw new Error(
      'SID analyzer target "primary" requires the live primary session; call run or start first.'
    )
  }
  const budgetMs =
    request.timeoutMs ??
    sidAnalyzerTimeoutMs(validated.stopCount, request.frames, validated.refreshHz)
  const deadline = Date.now() + budgetMs
  let session: SidAnalyzerSession | undefined
  const ownsSession = request.target === 'isolated'
  const alignAfterEntry =
    ownsSession && request.machine === 'c64' && request.runAddress !== undefined
  const toDelete = new Map<number, InternalCheckpointOwner>()
  const coreWarnings: string[] = []
  const seenWarnings = new Set<string>()
  const pushWarning = (message: string): void => {
    if (seenWarnings.has(message)) return
    seenWarnings.add(message)
    coreWarnings.push(message)
  }
  for (const warning of request.warnings ?? []) pushWarning(warning)
  let missedStops = 0
  let duplicateStops = 0
  let samplesCollected = 0
  let failure: unknown
  let cleanupFailure: Error | undefined
  let result: SidAnalyzerResult | undefined
  const samples: SidRegisterSample[] = []

  const createCheckpoint = async (options: CheckpointOptions, detail: string): Promise<number> => {
    let pending: Promise<number> | undefined
    try {
      const id = await awaitWithinDeadline(
        () => {
          pending = createOwnedCheckpoint(session!, 'sid', options, { rearmable: true })
          return pending
        },
        deadline,
        budgetMs,
        detail
      )
      toDelete.set(id, 'sid')
      return id
    } catch (error) {
      if (pending !== undefined) {
        void pending.then(
          async (lateId) => {
            try {
              await deleteOwnedCheckpoint(session!, 'sid', lateId)
            } catch {
              // The stopped temporary session drops its checkpoints.
            }
          },
          () => undefined
        )
      }
      throw error
    }
  }

  const samplingWarning =
    request.sampleMode === 'frame'
      ? `SID analyzer sampled last-written SID register latches every ${request.sampleEvery} frame(s) (${validated.samplesRequested} requested sample(s) at frame boundary line ${validated.boundaryLine}, interval ${validated.intervalSeconds}s); register writes between samples can be missed.`
      : validated.sampleLines.length === 1
        ? `SID analyzer sampled last-written SID register latches only at raster line 0 once per frame on ${request.videoStandard} (effective spacing ${validated.effectiveLineSpacing} raster line(s), interval ${validated.intervalSeconds}s, ${validated.samplesRequested} requested sample(s)); register writes between samples can be missed.`
        : `SID analyzer sampled last-written SID register latches every ${request.sampleEvery} raster line(s) on ${request.videoStandard} (${validated.samplesPerFrame} line(s) per frame, ${validated.samplesRequested} requested sample(s), interval ${validated.intervalSeconds}s); register writes between samples can be missed.`
  pushWarning(samplingWarning)
  if (request.sampleMode === 'line' && validated.sampleLines.length === 1) {
    pushWarning(
      `SID analyzer sampled only raster line 0 per frame on ${request.videoStandard} because sampleEvery ${request.sampleEvery} is at least the ${validated.linesPerFrame}-line frame; effective spacing is ${validated.effectiveLineSpacing} raster line(s) per sample (${validated.intervalSeconds}s). Reduce sampleEvery to sample additional lines.`
    )
  }

  try {
    if (request.target === 'primary') {
      session = deps.primary
      await awaitWithinDeadline(
        () => (session?.pause !== undefined ? session.pause() : Promise.resolve()),
        deadline,
        budgetMs,
        'halting the primary session'
      )
    } else {
      session = deps.createSession()
      const useEntryBreakpoint = request.machine === 'c64' && request.runAddress !== undefined
      await awaitWithinDeadline(
        () =>
          session!.start({
            machine: request.machine,
            prgPath: request.prgPath,
            headless: true,
            textMonitor: false,
            videoStandard: request.videoStandard === 'PAL' ? 'pal' : 'ntsc',
            build: request.build,
            ...(request.buildStore !== undefined ? { buildStore: request.buildStore } : {}),
            ...(request.runAddress !== undefined ? { runAddress: request.runAddress } : {}),
            ...(useEntryBreakpoint && request.runAddress !== undefined
              ? { breakpointAddr: request.runAddress }
              : {}),
            ...(request.model !== undefined ? { model: request.model } : {})
          }),
        deadline,
        budgetMs,
        'starting the temporary emulator'
      )
      if (session === undefined) {
        throw new Error('SID analyzer did not open an emulator session; retry the run.')
      }
      if (useEntryBreakpoint) {
        const entryCheckpoint = session.checkpoint
        if (entryCheckpoint !== undefined) {
          toDelete.set(entryCheckpoint, 'entry')
          if (supportsRunToEntry(session)) {
            try {
              await awaitWithinDeadline(
                () => session!.runToEntry!(Math.max(1, deadline - Date.now())),
                deadline,
                budgetMs,
                'waiting for the program entry'
              )
            } finally {
              // runToEntry owns entry cleanup on both success and failure.
              toDelete.delete(entryCheckpoint)
            }
          } else {
            await waitForEntryStop(session, entryCheckpoint, deadline, budgetMs)
            await awaitWithinDeadline(
              () => deleteOwnedCheckpoint(session!, 'entry', entryCheckpoint),
              deadline,
              budgetMs,
              'removing the program entry checkpoint'
            )
            toDelete.delete(entryCheckpoint)
          }
        }
      }
      await awaitWithinDeadline(
        () => (session?.pause !== undefined ? session.pause() : Promise.resolve()),
        deadline,
        budgetMs,
        'halting the temporary emulator'
      )
    }
    if (session === undefined) {
      throw new Error('SID analyzer did not open an emulator session; retry the run.')
    }

    if (request.audioSnapshotPath !== undefined) {
      if (typeof session.dumpSnapshot !== 'function') {
        throw new Error(
          'SID analyzer includeAudio requires a session that can dump a temporary snapshot; retry with a live VICE session.'
        )
      }
      const snapshotPath = request.audioSnapshotPath
      await awaitWithinDeadline(
        () => session!.dumpSnapshot!(snapshotPath),
        deadline,
        budgetMs,
        'capturing the temporary audio snapshot'
      )
    }

    let model: SidState['model'] = 'unknown'
    try {
      const resource = await awaitWithinDeadline(
        () => session!.getResource('SidModel'),
        deadline,
        budgetMs,
        'reading the SID model resource'
      )
      model = sidModelFromResource(resource)
    } catch (error) {
      if (error instanceof Error && /SID analyzer timed out/.test(error.message)) throw error
    }
    if (model === 'unknown') {
      pushWarning(
        'VICE SidModel resource was unavailable or unrecognized; the SID model is reported as unknown and filter cutoff Hz uses the 6581 approximation.'
      )
    }

    const checkpoint = await createCheckpoint(
      {
        start: 0x0000,
        end: 0xffff,
        operation: 0x04,
        stop: true,
        enabled: true,
        temporary: false
      },
      'arming the SID sampling stop checkpoint'
    )

    let previousObservation: { line: number; cycle: number } | undefined
    const rasterDelta = (
      previous: { line: number; cycle: number },
      current: { line: number; cycle: number }
    ): number => {
      const lineDelta =
        (current.line - previous.line + validated.linesPerFrame) % validated.linesPerFrame
      const cycleDelta = current.cycle - previous.cycle
      if (lineDelta === 0 && cycleDelta <= 0) return 0
      const delta = lineDelta * validated.cyclesPerLine + cycleDelta
      if (delta <= 0)
        return lineDelta === 0 ? validated.cyclesPerLine * validated.linesPerFrame : -1
      return delta
    }

    const advanceTo = async (
      targetLine: number,
      sampleStop: boolean
    ): Promise<{ line: number; cycle: number; pc: number }> => {
      let attempts = 0
      for (;;) {
        await awaitWithinDeadline(
          () => session!.setCondition(checkpoint, rasterCondition(targetLine)),
          deadline,
          budgetMs,
          `arming the raster condition for line ${targetLine}`
        )
        let stop: StopInfo
        try {
          const left = remainingBudget(deadline, budgetMs, stopTimeoutDetail(targetLine))
          stop = await resumeAndWait(session!, left)
        } catch (error) {
          if (error instanceof Error && STOP_TIMEOUT_PATTERN.test(error.message)) {
            throw new Error(timeoutMessage(budgetMs, stopTimeoutDetail(targetLine)), {
              cause: error
            })
          }
          throw error
        }
        if (stop.checkpoint !== checkpoint) {
          throw new Error(
            stop.checkpoint === undefined
              ? `SID analyzer saw an unexpected stop at PC ${formatAddress(stop.pc)} without a checkpoint; remove other breakpoints and watchpoints and retry.`
              : `SID analyzer saw an unexpected stop at checkpoint ${stop.checkpoint} (PC ${formatAddress(stop.pc)}); remove other breakpoints and watchpoints and retry.`
          )
        }
        let registers = stop.registers ?? {}
        let line = readStopRegister(registers, 'LIN')
        let cycle = readStopRegister(registers, 'CYC')
        let pc = stop.pc ?? readStopRegister(registers, 'PC')
        if (line === undefined || cycle === undefined || pc === undefined) {
          registers = await awaitWithinDeadline(
            () => session!.registers(),
            deadline,
            budgetMs,
            'reading stop registers'
          )
          line = readStopRegister(registers, 'LIN') ?? 0
          cycle = readStopRegister(registers, 'CYC') ?? 0
          pc = readStopRegister(registers, 'PC') ?? stop.pc ?? 0
        }
        const observed = { line, cycle, pc }
        if (previousObservation !== undefined) {
          const delta = rasterDelta(previousObservation, observed)
          if (delta <= 0) {
            duplicateStops += 1
            attempts += 1
            if (attempts >= 3) {
              throw new Error(
                `SID analyzer saw repeated stops without progress at PC ${formatAddress(observed.pc)}; remove other breakpoints and retry the run.`
              )
            }
            continue
          }
        }
        previousObservation = observed
        if (sampleStop) {
          if (observed.line !== targetLine) missedStops += 1
        }
        return observed
      }
    }

    const captureSample = async (
      frame: number,
      stop: { line: number; cycle: number; pc: number }
    ): Promise<void> => {
      const bytes = await awaitWithinDeadline(
        () => session!.readMemory(SID_REGISTER_START, SID_REGISTER_END, true),
        deadline,
        budgetMs,
        'reading SID register latches'
      )
      const registers = Buffer.alloc(SID_REGISTER_COUNT, 0)
      for (let index = 0; index < SID_REGISTER_COUNT; index += 1) {
        registers[index] = bytes[index] ?? 0
      }
      samples.push({
        frame,
        line: stop.line,
        cycle: stop.cycle,
        registers
      })
      samplesCollected += 1
    }

    if (alignAfterEntry) {
      await advanceTo(1, false)
    }

    if (request.sampleMode === 'frame') {
      for (let frame = 0; frame < request.frames; frame += 1) {
        await advanceTo(validated.boundaryLine - 1, false)
        const selected = frame % request.sampleEvery === 0
        const stop = await advanceTo(validated.boundaryLine, selected)
        if (selected) await captureSample(frame, stop)
      }
    } else {
      for (let frame = 0; frame < request.frames; frame += 1) {
        if (validated.sampleLines.length === 1 && frame > 0) {
          const gapLine = validated.sampleLines[0] === 0 ? 1 : 0
          await advanceTo(gapLine, false)
        }
        for (const line of validated.sampleLines) {
          const stop = await advanceTo(line, true)
          await captureSample(frame, stop)
        }
      }
    }

    if (missedStops > 0) {
      pushWarning(
        `SID analyzer had ${missedStops} sample stop(s) whose observed raster line differed from the requested line; sample attribution may be shifted.`
      )
    }
    if (duplicateStops > 0) {
      pushWarning(
        `SID analyzer retried ${duplicateStops} duplicate stop(s); every retry recovered without reducing the collected sample count.`
      )
    }

    const aggregated = aggregateSidSamples(samples, {
      machine: request.machine,
      videoStandard: request.videoStandard,
      model,
      voices: validated.selected,
      detectInterruptions: request.detectInterruptions,
      maxEvents: request.maxEvents,
      frames: request.frames,
      sampleMode: request.sampleMode,
      sampleEvery: request.sampleEvery,
      warnings: coreWarnings
    })
    const sampling: SidAnalyzerSampling = {
      sampleMode: request.sampleMode,
      sampleEvery: request.sampleEvery,
      intervalSeconds: validated.intervalSeconds,
      linesPerFrame: validated.linesPerFrame,
      samplesPerFrame: validated.samplesPerFrame,
      sampledLines: validated.sampleLines,
      frameBoundaryLine: validated.boundaryLine,
      samplesRequested: validated.samplesRequested,
      samplesCollected,
      missedStops,
      duplicateStops,
      complete: samplesCollected === validated.samplesRequested && missedStops === 0,
      writeOnlyRegisterReads: true,
      missedWritesPossible: true
    }
    result = {
      build: request.build,
      serverVersion: request.serverVersion,
      machine: request.machine,
      videoStandard: request.videoStandard,
      model: aggregated.model,
      clockHz: aggregated.clockHz,
      frames: request.frames,
      sampleMode: request.sampleMode,
      sampleEvery: request.sampleEvery,
      sampleIntervalSeconds: validated.intervalSeconds,
      measurementMethod: SID_ANALYZER_MEASUREMENT_METHOD,
      sampling,
      voices: aggregated.voices,
      filter: aggregated.filter,
      volume: aggregated.volume,
      interruptions: aggregated.interruptions,
      totals: aggregated.totals,
      warnings: aggregated.warnings
    }
  } catch (error) {
    failure = error
  }

  if (session !== undefined) {
    const cleanupDeadline = Date.now() + SID_ANALYZER_CLEANUP_GRACE_MS
    if (!ownsSession && typeof session.pause === 'function') {
      const pauseLeft = Math.min(1_000, cleanupDeadline - Date.now())
      if (pauseLeft > 0) {
        try {
          await awaitWithinTimeout(pauseLeft, () => session!.pause!())
        } catch (error) {
          if (error instanceof CleanupTimeoutError) {
            if (cleanupFailure === undefined) {
              cleanupFailure = new Error(cleanupTimeoutMessage(budgetMs))
            }
          } else if (cleanupFailure === undefined) {
            cleanupFailure = new Error(
              sentence(
                `SID analyzer could not halt the primary session during cleanup: ${errorMessage(error)}`
              ),
              { cause: error }
            )
          }
        }
      }
    }
    const checkpointDeadline = ownsSession
      ? cleanupDeadline - CLEANUP_STOP_RESERVE_MS
      : cleanupDeadline
    for (const [id, owner] of [...toDelete].reverse()) {
      const left = checkpointDeadline - Date.now()
      if (left <= 0) {
        if (cleanupFailure === undefined) {
          cleanupFailure = new Error(cleanupTimeoutMessage(budgetMs))
        }
        break
      }
      try {
        await awaitWithinTimeout(left, () => deleteOwnedCheckpoint(session!, owner, id))
      } catch (error) {
        if (error instanceof CleanupTimeoutError) {
          if (cleanupFailure === undefined) {
            cleanupFailure = new Error(cleanupTimeoutMessage(budgetMs))
          }
          break
        }
        if (cleanupFailure === undefined) {
          cleanupFailure = new Error(
            sentence(
              `SID analyzer could not remove checkpoint ${id} during cleanup; stop the emulator and retry.`
            ),
            { cause: error }
          )
        }
      }
    }
    if (ownsSession) {
      const stopLeft = cleanupDeadline - Date.now()
      try {
        await awaitWithinTimeout(stopLeft > 0 ? stopLeft : 1, () => session!.stop())
      } catch (error) {
        if (cleanupFailure === undefined) {
          cleanupFailure =
            error instanceof CleanupTimeoutError
              ? new Error(cleanupTimeoutMessage(budgetMs))
              : new Error(
                  sentence(
                    `SID analyzer could not stop the temporary emulator during cleanup: ${errorMessage(error)}`
                  ),
                  { cause: error }
                )
        }
      }
    }
  }

  if (failure !== undefined) {
    if (failure instanceof Error) throw failure
    throw new Error(sentence(errorMessage(failure)))
  }
  if (cleanupFailure !== undefined) throw cleanupFailure
  if (result === undefined) {
    throw new Error('SID analyzer did not produce a result; retry the run.')
  }
  if (deps.finalizeResult !== undefined) {
    await deps.finalizeResult(result)
  }
  if (request.target === 'primary' && request.resume === true && session !== undefined) {
    try {
      await awaitWithinTimeout(SID_ANALYZER_CLEANUP_GRACE_MS, () => session!.run())
    } catch (error) {
      throw new Error(
        sentence(`SID analyzer could not resume the primary session: ${errorMessage(error)}`),
        { cause: error }
      )
    }
  } else if (
    request.target === 'primary' &&
    session !== undefined &&
    (session.state === 'running' || request.resume === false) &&
    typeof session.pause === 'function'
  ) {
    if (session.state === 'running') {
      await awaitWithinTimeout(1_000, () => session!.pause!()).catch(() => undefined)
    }
  }
  return result
}
