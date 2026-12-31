// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import type { ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { dirname, extname, join } from 'node:path'
import type { MachineId } from '../../shared/types'
import type { ArtifactStore } from './artifacts'
import type { ViceClient, ViceRegisterMap } from './client'
import { SID_MODELS, type SidModel } from './cpuFlags'
import {
  InternalCheckpointRegistry,
  createClientInternalCheckpoint,
  deleteClientInternalCheckpoint
} from './checkpoints'
import { rasterCondition } from './conditions'
import { artifactTempName } from './projectExport'
import {
  frameBoundaryFor,
  machineProfile,
  type MachineProfile,
  type VideoStandard
} from './machineProfiles'
import type { SpawnViceOptions, SpawnViceResult } from './spawn'

const MAX_SECONDS = 300
const MAX_FRAMES = 18000
const MAX_AUDIO_BYTES = 100 * 1024 * 1024
const SHORT_RECORDING_RATIO = 0.5
const LONG_RECORDING_MARGIN_SECONDS = 60
const STOP_TIMEOUT_MS = 10_000
const QUIT_TIMEOUT_MS = 10_000
const KILL_GRACE_MS = 2000
const KILL_WAIT_MS = 5000
const RIFF_HEADER_BYTES = 12
const PCM_FORMAT = 1
const MIN_CHANNELS = 1
const MAX_CHANNELS = 8
const MIN_SAMPLE_RATE = 8000
const MAX_SAMPLE_RATE = 192_000
const SUPPORTED_BITS = new Set([8, 16, 24, 32])

/** Options for one temporary SID recording. */
export interface AudioRecordOptions {
  seconds?: number
  frames?: number
  snapshot?: string
  path?: string
}

/** Options for one fresh PRG-build SID recording (sid_compare). */
export interface SidPrgAudioOptions {
  prgPath: string
  runAddress: number
  machine: MachineId
  videoStandard: 'PAL' | 'NTSC'
  sidModel: '6581' | '8580' | '8580-digiboost'
  frames: number
  path?: string
}

/** Injection seams and context for a temporary recording process. */
export interface AudioDeps {
  machine: MachineId
  videoStandard: VideoStandard
  snapshotPath: string
  spawnVice: (options: SpawnViceOptions) => Promise<SpawnViceResult>
  connect: (port: number) => Promise<ViceClient>
  /**
   * Optional test seam for connecting to VICE's remote text monitor. A live
   * text-monitor TCP connection keeps the bundled VICE 3.9 build from
   * segfaulting during graceful QUIT while the WAV driver is active.
   */
  connectText?: (port: number) => Promise<{ close(): void }>
  store: ArtifactStore
  /** Optional VICE -model from a snapshot manifest. */
  model?: string
  /** Optional SID chip model passed to VICE as `-sidmodel` after `-model`. */
  sidModel?: SidModel
  /** Test seam for the per-stop wait; defaults to 10 seconds. */
  stopTimeoutMs?: number
  /** Test seam for waiting for the child after graceful Quit; defaults to 10 seconds. */
  quitTimeoutMs?: number
  /** Optional cooperative cancellation for the fresh PRG recorder. */
  signal?: AbortSignal
}

/** Metadata for one stored WAV recording. */
export interface AudioRecordResult {
  path: string
  /** Actual WAV data duration: data bytes divided by the WAV byte rate. */
  seconds: number
  /** Requested whole frames. */
  frames: number
  /** Nominal duration: requested frames divided by the profile refresh rate. */
  nominalSeconds: number
  sampleRate: number
  channels: number
  /** WAV data chunk size in bytes. */
  bytes: number
  /** Actual sample frames: data bytes divided by channels times bytes per sample. */
  sampleFrames: number
  /** Nominal sample frames: round(frames * sampleRate / refreshHz). */
  nominalSampleFrames: number
  /** Audio preamble samples: sampleFrames - nominalSampleFrames. */
  preambleSamples: number
  snapshotUsed: string
  warnings: string[]
}

interface StopInfo {
  pc: number
  checkpoint?: number
  registers: ViceRegisterMap
}

interface StopWaiter {
  promise: Promise<StopInfo>
  cancel: () => void
}

interface WavInfo {
  sampleRate: number
  channels: number
  bytes: number
  byteRate: number
  blockAlign: number
  bitsPerSample: number
  dataOffset: number
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null
}

/**
 * Stop a temporary VICE child with SIGTERM, escalating to SIGKILL when it does
 * not exit within the grace period. Mirrors the primary session's cleanup so a
 * failed recording never leaves an emulator behind.
 */
async function terminateChild(child: ChildProcess): Promise<void> {
  if (hasExited(child)) return

  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => resolve())
  })

  try {
    child.kill('SIGTERM')
  } catch {
    // The process already vanished; treat it as exited.
    return
  }

  const force = setTimeout(() => {
    if (!hasExited(child)) {
      try {
        child.kill('SIGKILL')
      } catch {
        // Already gone.
      }
    }
  }, KILL_GRACE_MS)

  await Promise.race([exited, delay(KILL_WAIT_MS)])
  clearTimeout(force)
}

/**
 * Wait up to `timeoutMs` for a child to exit naturally. Returns false on
 * timeout so the caller can fall back to terminateChild().
 */
function connectTextMonitor(port: number): Promise<{ close(): void }> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port })
    function cleanup(): void {
      socket.off('connect', onConnect)
      socket.off('error', onError)
    }
    function onConnect(): void {
      cleanup()
      // The monitor protocol is not needed here; keeping the socket open is
      // enough to avoid the bundled VICE 3.9 shutdown crash with WAV output.
      socket.on('error', () => undefined)
      resolve({
        close: () => {
          socket.destroy()
        }
      })
    }
    function onError(error: Error): void {
      cleanup()
      socket.destroy()
      reject(
        new Error(
          `Could not connect to the VICE text monitor for audio recording: ${error.message}`,
          {
            cause: error
          }
        )
      )
    }
    socket.once('connect', onConnect)
    socket.once('error', onError)
  })
}

function waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (hasExited(child)) return Promise.resolve(true)

  return new Promise<boolean>((resolve) => {
    let settled = false
    function onExit(): void {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(true)
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.removeListener('exit', onExit)
      resolve(false)
    }, timeoutMs)
    child.once('exit', onExit)
  })
}

/** Rename over an existing output, retrying after a Windows EEXIST/EPERM. */
async function replaceFile(source: string, target: string): Promise<void> {
  try {
    await rename(source, target)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'EEXIST' && code !== 'EPERM') throw error
    await rm(target, { force: true })
    await rename(source, target)
  }
}

/** `audio-YYYYMMDD-HHMMSS-<hex>` using UTC and a random suffix. */
function generatedAudioName(): string {
  const now = new Date()
  const date = `${now.getUTCFullYear()}${pad2(now.getUTCMonth() + 1)}${pad2(now.getUTCDate())}`
  const time = `${pad2(now.getUTCHours())}${pad2(now.getUTCMinutes())}${pad2(now.getUTCSeconds())}`
  const random = randomUUID().replaceAll('-', '').slice(0, 12)
  return `audio-${date}-${time}-${random}.wav`
}

function pad2(value: number): string {
  return value.toString().padStart(2, '0')
}

/** Resolve the final WAV path and reject extensions VICE should never overwrite. */
function resolveOutputPath(store: ArtifactStore, requested: string | undefined): string {
  if (requested === undefined) {
    return store.resolveWrite('audio', generatedAudioName(), false)
  }

  const extension = extname(requested)
  if (extension !== '' && !/\.wav$/i.test(requested)) {
    throw new Error('Audio output path must end in .wav; choose a WAV file name.')
  }
  const target = extension === '' ? `${requested}.wav` : requested
  return store.resolveWrite('audio', target, true)
}

/** A unique same-directory file so VICE never writes over a user's output. */
function temporaryAudioPath(finalPath: string): string {
  return join(dirname(finalPath), artifactTempName('tmp', '.wav'))
}

/**
 * Validate the recording shape and convert the request to a frame count.
 * `seconds` uses the machine's geometry-derived refresh rate and rounds up;
 * `frames` is a positive integer. Exactly one is required, and the result must
 * stay within the 300-second and 18000-frame limits.
 */
export function audioFrames(options: AudioRecordOptions, profile: MachineProfile): number {
  const hasSeconds = options.seconds !== undefined
  const hasFrames = options.frames !== undefined
  if (hasSeconds === hasFrames) {
    throw new Error('Provide either seconds or frames (exactly one is required).')
  }
  if (!profile.supportsSid) {
    throw new Error(
      `SID recording is not available on ${profile.machine}; use c64 or c128 instead.`
    )
  }

  if (hasSeconds) {
    const seconds = options.seconds as number
    if (!Number.isFinite(seconds) || seconds <= 0 || seconds > MAX_SECONDS) {
      throw new Error(`Seconds must be greater than 0 and at most ${MAX_SECONDS}.`)
    }
    if (profile.refreshHz === null) {
      throw new Error('Seconds require a known refresh rate; use frames instead.')
    }
    const frames = Math.ceil(seconds * profile.refreshHz)
    if (frames > MAX_FRAMES) {
      throw new Error(`Seconds exceed the ${MAX_FRAMES}-frame recording limit.`)
    }
    return frames
  }

  const frames = options.frames as number
  if (!Number.isInteger(frames) || frames < 1 || frames > MAX_FRAMES) {
    throw new Error(`Frames must be an integer between 1 and ${MAX_FRAMES}.`)
  }
  if (profile.refreshHz === null) {
    throw new Error('Frames require a known refresh rate; this machine has no SID.')
  }
  if (frames / profile.refreshHz > MAX_SECONDS) {
    throw new Error(`Frames exceed the ${MAX_SECONDS}-second recording limit.`)
  }
  return frames
}

/**
 * Parse a RIFF/WAVE recording written by VICE. Only PCM is accepted, and the
 * format fields must describe a coherent stereo or mono stream. A missing or
 * empty data chunk means the recording did not complete.
 */
function parseWav(buffer: Buffer): WavInfo {
  if (
    buffer.length < RIFF_HEADER_BYTES ||
    buffer.toString('ascii', 0, 4) !== 'RIFF' ||
    buffer.toString('ascii', 8, 12) !== 'WAVE'
  ) {
    throw new Error('The recording is not a RIFF WAVE file; VICE did not write usable audio.')
  }

  let offset = RIFF_HEADER_BYTES
  let format: Buffer | undefined
  let dataBytes: number | undefined
  let dataOffset: number | undefined

  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4)
    const size = buffer.readUInt32LE(offset + 4)
    const start = offset + 8
    if (start + size > buffer.length) {
      throw new Error('The WAV file is truncated; the recording did not finish.')
    }

    if (id === 'fmt ') {
      if (size < 16) {
        throw new Error('The WAV fmt chunk is too short to describe a PCM recording.')
      }
      format = buffer.subarray(start, start + size)
    } else if (id === 'data') {
      if (size === 0) {
        throw new Error('The WAV file has no audio data; the recording did not complete.')
      }
      dataBytes = size
      dataOffset = start
    }

    offset = start + size + (size % 2)
  }

  if (format === undefined) {
    throw new Error('The WAV file has no fmt chunk; VICE did not write usable audio.')
  }
  if (dataBytes === undefined || dataOffset === undefined) {
    throw new Error('The WAV file has no data chunk; the recording did not complete.')
  }

  const audioFormat = format.readUInt16LE(0)
  if (audioFormat !== PCM_FORMAT) {
    throw new Error(
      `The WAV file uses unsupported audio format ${audioFormat}; only PCM is supported.`
    )
  }

  const channels = format.readUInt16LE(2)
  const sampleRate = format.readUInt32LE(4)
  const byteRate = format.readUInt32LE(8)
  const blockAlign = format.readUInt16LE(12)
  const bitsPerSample = format.readUInt16LE(14)

  if (channels < MIN_CHANNELS || channels > MAX_CHANNELS) {
    throw new Error(
      `The WAV channel count ${channels} is unsupported; use ${MIN_CHANNELS}-${MAX_CHANNELS} channels.`
    )
  }
  if (sampleRate < MIN_SAMPLE_RATE || sampleRate > MAX_SAMPLE_RATE) {
    throw new Error(
      `The WAV sample rate ${sampleRate} Hz is unsupported; use ${MIN_SAMPLE_RATE}-${MAX_SAMPLE_RATE} Hz.`
    )
  }
  if (!SUPPORTED_BITS.has(bitsPerSample)) {
    throw new Error(`The WAV bit depth ${bitsPerSample} is unsupported; use 8, 16, 24 or 32 bits.`)
  }

  const expectedBlockAlign = channels * (bitsPerSample / 8)
  if (blockAlign !== expectedBlockAlign) {
    throw new Error(
      `The WAV block align ${blockAlign} does not match ${channels} channels at ${bitsPerSample} bits.`
    )
  }
  if (byteRate !== sampleRate * blockAlign) {
    throw new Error(
      `The WAV byte rate ${byteRate} does not match ${sampleRate} Hz at ${blockAlign} bytes per sample.`
    )
  }
  if (dataBytes % blockAlign !== 0) {
    throw new Error(
      `The WAV data size ${dataBytes} is not a multiple of its ${blockAlign}-byte block size.`
    )
  }

  return {
    sampleRate,
    channels,
    bytes: dataBytes,
    byteRate,
    blockAlign,
    bitsPerSample,
    dataOffset
  }
}

/** Audio-derived PCM statistics from a finalised temporary WAV recording. */
export interface WavAnalysis {
  audioDerived: true
  sampleRate: number
  channels: number
  bitsPerSample: number
  sampleFrames: number
  durationSeconds: number
  /** Maximum absolute normalized sample across all channels (0..1). */
  peak: number
  /** Root-mean-square normalized amplitude across all channel samples (0..1). */
  rms: number
  peakDbfs: number | null
  rmsDbfs: number | null
  /** Channel sample values whose absolute normalized amplitude reached 1. */
  clippedSamples: number
  silent: boolean
  note: string
}

function roundDigit(value: number, digits: number): number {
  const scale = 10 ** digits
  return Math.round(value * scale) / scale
}

function wavSample(buffer: Buffer, offset: number, bitsPerSample: number): number {
  if (bitsPerSample === 8) return (buffer[offset]! - 128) / 128
  if (bitsPerSample === 16) return buffer.readInt16LE(offset) / 32768
  if (bitsPerSample === 24) return buffer.readIntLE(offset, 3) / 8388608
  return buffer.readInt32LE(offset) / 2147483648
}

/**
 * Compute normalized peak and RMS directly from a finalised PCM WAV buffer.
 * These values are audio-derived: they come from recorded samples, not SID
 * register/envelope observations, and use no OS audio processing.
 */
export function analyzeWav(buffer: Buffer): WavAnalysis {
  const wav = parseWav(buffer)
  const end = wav.dataOffset + wav.bytes
  const bytesPerSample = wav.bitsPerSample / 8
  let sampleFrames = 0
  let peak = 0
  let sumSquares = 0
  let count = 0
  let clippedSamples = 0

  for (let offset = wav.dataOffset; offset + wav.blockAlign <= end; offset += wav.blockAlign) {
    sampleFrames += 1
    for (let channel = 0; channel < wav.channels; channel += 1) {
      const sampleOffset = offset + channel * bytesPerSample
      const value = wavSample(buffer, sampleOffset, wav.bitsPerSample)
      const absolute = Math.abs(value)
      if (absolute > peak) peak = absolute
      if (absolute >= 1) clippedSamples += 1
      sumSquares += value * value
      count += 1
    }
  }

  const peakValue = Math.min(1, roundDigit(peak, 6))
  const rms = count > 0 ? roundDigit(Math.sqrt(sumSquares / count), 6) : 0
  return {
    audioDerived: true,
    sampleRate: wav.sampleRate,
    channels: wav.channels,
    bitsPerSample: wav.bitsPerSample,
    sampleFrames,
    durationSeconds: roundDigit(sampleFrames / wav.sampleRate, 8),
    peak: peakValue,
    rms,
    peakDbfs: peakValue > 0 ? roundDigit(20 * Math.log10(peakValue), 4) : null,
    rmsDbfs: rms > 0 ? roundDigit(20 * Math.log10(rms), 4) : null,
    clippedSamples,
    silent: peakValue === 0,
    note: 'PCM peak/RMS are audio-derived from the recorded WAV samples and are not register-level, oscillator or envelope observations.'
  }
}

/**
 * Parse a RIFF/WAVE recording and return its sample rate, channel count and
 * data-chunk byte count. Only complete PCM recordings are accepted.
 */
export function validateWav(buffer: Buffer): {
  sampleRate: number
  channels: number
  bytes: number
} {
  const { sampleRate, channels, bytes } = parseWav(buffer)
  return { sampleRate, channels, bytes }
}

/**
 * Wait for the next monitor stop, returning the checkpoint that hit. VICE can
 * emit the register snapshot and the breakpoint event in the same socket tick,
 * so the listeners stay armed until the next setImmediate has seen both.
 */
function waitForStop(client: ViceClient, timeoutMs: number, signal?: AbortSignal): StopWaiter {
  let registers: ViceRegisterMap = {}
  let checkpoint: number | undefined
  let settled = false
  let rejectPromise: (error: Error) => void = () => undefined

  const cleanup = (): void => {
    clearTimeout(timer)
    client.removeListener('stopped', onStopped)
    client.removeListener('breakpointHit', onHit)
    client.removeListener('disconnected', onDisconnected)
    signal?.removeEventListener('abort', onAbort)
  }
  const onAbort = (): void => {
    fail(new Error('SID PRG recording was cancelled.'))
  }
  const finish = (): void => {
    if (settled) return
    settled = true
    cleanup()
    resolve({
      pc: registers.PC ?? 0,
      ...(checkpoint !== undefined ? { checkpoint } : {}),
      registers
    })
  }
  const fail = (error: Error): void => {
    if (settled) return
    settled = true
    cleanup()
    rejectPromise(error)
  }
  const onStopped = (event: { registers?: ViceRegisterMap }): void => {
    registers = event.registers ?? {}
    setImmediate(finish)
  }
  const onHit = (event: { checkpoint: number; pc?: number }): void => {
    checkpoint = event.checkpoint
    if (event.pc !== undefined && registers.PC === undefined) {
      registers = { ...registers, PC: event.pc }
    }
  }
  const onDisconnected = (event: { reason: string }): void => {
    fail(new Error(`VICE monitor disconnected while recording audio (${event.reason}).`))
  }

  let resolve: (info: StopInfo) => void = () => undefined
  const timer = setTimeout(() => {
    fail(new Error(`VICE did not stop within ${timeoutMs} ms while recording audio.`))
  }, timeoutMs)
  const promise = new Promise<StopInfo>((resolvePromise, reject) => {
    resolve = resolvePromise
    rejectPromise = reject
  })
  client.on('stopped', onStopped)
  client.on('breakpointHit', onHit)
  client.on('disconnected', onDisconnected)
  if (signal?.aborted) {
    onAbort()
  } else {
    signal?.addEventListener('abort', onAbort, { once: true })
  }

  return {
    promise,
    cancel: () => fail(new Error('SID recording was cancelled.'))
  }
}

/** Resume and wait for the armed checkpoint's raster condition. */
async function runToBoundary(
  client: ViceClient,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<StopInfo> {
  const waiter = waitForStop(client, timeoutMs, signal)
  try {
    await client.run()
  } catch (error) {
    waiter.cancel()
    // The waiter is no longer meaningful; keep its rejection from surfacing.
    waiter.promise.catch(() => undefined)
    throw error
  }
  return waiter.promise
}

/** Read LIN from VICE's register map without depending on key casing. */
function registerLine(registers: ViceRegisterMap): number {
  for (const [name, value] of Object.entries(registers)) {
    if (name.toUpperCase() === 'LIN') return value
  }
  return 0
}

/** Fail when a user breakpoint or watchpoint wins the stop race. */
function assertOwnCheckpoint(stop: StopInfo, checkpoint: number): void {
  if (stop.checkpoint !== checkpoint) {
    throw new Error('SID recording was stopped by another checkpoint; remove it and retry.')
  }
}

/**
 * Record a short SID performance from a snapshot in a temporary VICE process.
 * The primary emulator session is never touched: the caller provides the
 * snapshot path and the child writes only to a temporary WAV that is renamed
 * into place after validation.
 */
export async function recordSidAudio(
  deps: AudioDeps,
  options: AudioRecordOptions
): Promise<AudioRecordResult> {
  const profile = machineProfile(deps.machine, deps.videoStandard)
  const frames = audioFrames(options, profile)
  const refreshHz = profile.refreshHz as number
  const outputPath = resolveOutputPath(deps.store, options.path)
  const temporaryPath = temporaryAudioPath(outputPath)
  const boundaryLine = frameBoundaryFor(profile)
  const stopTimeoutMs = deps.stopTimeoutMs ?? STOP_TIMEOUT_MS
  const quitTimeoutMs = deps.quitTimeoutMs ?? QUIT_TIMEOUT_MS

  let child: ChildProcess | undefined
  let client: ViceClient | undefined
  let textMonitor: { close(): void } | undefined
  let checkpoint: number | undefined
  const internalCheckpoints = new InternalCheckpointRegistry()

  try {
    await mkdir(dirname(outputPath), { recursive: true, mode: 0o700 })

    const spawned = await deps.spawnVice({
      machine: deps.machine,
      headless: true,
      textMonitor: true,
      soundDevice: 'wav',
      soundArg: temporaryPath,
      videoStandard: deps.videoStandard === 'PAL' ? 'pal' : 'ntsc',
      ...(deps.model !== undefined ? { model: deps.model } : {}),
      ...(deps.sidModel !== undefined ? { sidModel: deps.sidModel } : {})
    })
    child = spawned.child
    if (spawned.textPort === undefined) {
      throw new Error('VICE did not expose a text monitor port for audio recording.')
    }
    textMonitor = await (deps.connectText ?? connectTextMonitor)(spawned.textPort)
    client = await deps.connect(spawned.port)

    await client.undumpSnapshot(deps.snapshotPath)

    let operationFailure: unknown
    try {
      checkpoint = await createClientInternalCheckpoint(
        client,
        internalCheckpoints,
        'audio',
        {
          start: 0x0000,
          end: 0xffff,
          // OP 4 is an execution checkpoint. Not temporary: VICE 3.9 deletes a
          // temporary checkpoint on its first hit.
          operation: 0x04,
          stop: true,
          enabled: true,
          temporary: false
        },
        { rearmable: true }
      )

      // Align once without counting a frame, unless the CPU is already on the
      // boundary line.
      const line = registerLine(await client.getRegisters())
      if (line !== boundaryLine) {
        await client.setCondition(checkpoint, rasterCondition(boundaryLine))
        assertOwnCheckpoint(await runToBoundary(client, stopTimeoutMs), checkpoint)
      }

      // One frame is exactly one boundary-1 stop followed by one boundary stop.
      // A line-only condition retriggers on the same raster line without advancing.
      for (let index = 0; index < frames; index += 1) {
        await client.setCondition(checkpoint, rasterCondition(boundaryLine - 1))
        assertOwnCheckpoint(await runToBoundary(client, stopTimeoutMs), checkpoint)

        await client.setCondition(checkpoint, rasterCondition(boundaryLine))
        assertOwnCheckpoint(await runToBoundary(client, stopTimeoutMs), checkpoint)
      }
    } catch (error) {
      operationFailure = error
    }

    // Cleanup must never hide the operation that failed. A deletion error only
    // surfaces when every frame completed normally.
    let cleanupFailure: unknown
    if (checkpoint !== undefined) {
      try {
        await deleteClientInternalCheckpoint(client, internalCheckpoints, checkpoint, 'audio')
      } catch (error) {
        cleanupFailure = error
      }
    }
    if (operationFailure !== undefined) throw operationFailure
    if (cleanupFailure !== undefined) throw cleanupFailure

    // EXIT (0xaa) only resumes the CPU: it does not finalise the WAV headers or
    // end the child. The binary-monitor Quit command (0xbb) makes VICE flush and
    // finalise RIFF/data sizes and exit with status 0. Wait bounded for that
    // natural exit; only fall back to SIGTERM/SIGKILL if it hangs or errors.
    await client.quitVice()
    client = undefined
    const exitedNaturally = await waitForChildExit(child, quitTimeoutMs)
    if (!exitedNaturally) {
      await terminateChild(child)
      child = undefined
      textMonitor.close()
      textMonitor = undefined
      throw new Error(
        `VICE did not exit within ${quitTimeoutMs} ms after the graceful quit command; ` +
          'the recording may be incomplete.'
      )
    }
    child = undefined
    textMonitor.close()
    textMonitor = undefined

    let size: number
    try {
      size = (await stat(temporaryPath)).size
    } catch (error) {
      throw new Error(`VICE did not write the recording to ${temporaryPath}.`, { cause: error })
    }
    if (size > MAX_AUDIO_BYTES) {
      throw new Error(`The WAV recording is ${size} bytes; recordings are capped at 100 MB.`)
    }

    const wav = parseWav(await readFile(temporaryPath))
    const actualSeconds = wav.bytes / wav.byteRate
    const nominalSeconds = frames / refreshHz
    const sampleFrames = wav.bytes / (wav.channels * (wav.bitsPerSample / 8))
    const nominalSampleFrames = Math.round((frames * wav.sampleRate) / refreshHz)
    const preambleSamples = sampleFrames - nominalSampleFrames
    const warnings: string[] = []
    if (Math.abs(actualSeconds - nominalSeconds) > 1 / refreshHz) {
      warnings.push('actual-duration-differs-from-nominal')
    }
    if (actualSeconds < nominalSeconds * SHORT_RECORDING_RATIO) {
      throw new Error(
        `The WAV recording is too short (${actualSeconds.toFixed(3)} s) for the requested ` +
          `${nominalSeconds.toFixed(3)} s; VICE did not start the SID audio stream.`
      )
    }
    if (actualSeconds > MAX_SECONDS + LONG_RECORDING_MARGIN_SECONDS) {
      throw new Error(
        `The WAV recording is too long (${actualSeconds.toFixed(1)} s); the limit is ` +
          `${MAX_SECONDS + LONG_RECORDING_MARGIN_SECONDS} seconds.`
      )
    }

    await replaceFile(temporaryPath, outputPath)
    return {
      path: outputPath,
      seconds: actualSeconds,
      frames,
      nominalSeconds,
      sampleRate: wav.sampleRate,
      channels: wav.channels,
      bytes: wav.bytes,
      sampleFrames,
      nominalSampleFrames,
      preambleSamples,
      snapshotUsed: deps.snapshotPath,
      warnings
    }
  } catch (error) {
    if (child !== undefined) await terminateChild(child).catch(() => undefined)
    if (textMonitor !== undefined) {
      try {
        textMonitor.close()
      } catch {
        // The monitor socket is best-effort cleanup and must not mask the
        // recording error.
      }
    }
    // Only the temporary output belongs to this call; a pre-existing final
    // path must survive every failure mode.
    await rm(temporaryPath, { force: true }).catch(() => undefined)
    throw error
  }
}

function scratchAddressFor(loadAddress: number, end: number): number {
  const candidates = [0x033c, 0x02a0, 0x0370, 0x0388, 0x03c0, 0x03f0, 0x03f8]
  for (const candidate of candidates) {
    if (candidate + 2 < loadAddress || candidate >= end) return candidate
  }
  throw new Error(
    'Could not find a safe 3-byte RAM scratch address for deterministic PRG audio entry alignment.'
  )
}

/**
 * VICE starts writing the WAV at process start, so boot duration leaves a
 * variable leading prefix before the requested boundary-aligned frames. Keep
 * only the final requested nominal sample frames after the sound-rate phase
 * reset so same-model WAV hashes are stable across host load while the audio
 * remains VICE-derived and the standard WAV header/finalisation path is kept.
 */
function canonicalPrgWav(buffer: Buffer, wav: WavInfo, nominalSampleFrames: number): Buffer {
  const sampleFrames = wav.bytes / wav.blockAlign
  if (sampleFrames <= nominalSampleFrames) return buffer
  const dropFrames = sampleFrames - nominalSampleFrames
  const start = wav.dataOffset + dropFrames * wav.blockAlign
  const data = buffer.subarray(start, wav.dataOffset + wav.bytes)
  const header = Buffer.alloc(44)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(36 + data.length, 4)
  header.write('WAVE', 8, 'ascii')
  header.write('fmt ', 12, 'ascii')
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(PCM_FORMAT, 20)
  header.writeUInt16LE(wav.channels, 22)
  header.writeUInt32LE(wav.sampleRate, 24)
  header.writeUInt32LE(wav.byteRate, 28)
  header.writeUInt16LE(wav.blockAlign, 32)
  header.writeUInt16LE(wav.bitsPerSample, 34)
  header.write('data', 36, 'ascii')
  header.writeUInt32LE(data.length, 40)
  return Buffer.concat([header, data])
}

interface ValidatedPrgAudio {
  bytes: Buffer
  loadAddress: number
  payload: Buffer
  end: number
  frames: number
  refreshHz: number
  boundaryLine: number
}

async function validatePrgAudioOptions(options: SidPrgAudioOptions): Promise<ValidatedPrgAudio> {
  if (options.machine !== 'c64') {
    throw new Error(
      `SID PRG recording is only supported on c64; verified PRG entry is not supported on ${options.machine}.`
    )
  }
  if (options.videoStandard !== 'PAL' && options.videoStandard !== 'NTSC') {
    throw new Error('SID PRG recording videoStandard must be "PAL" or "NTSC".')
  }
  if (!(SID_MODELS as readonly string[]).includes(options.sidModel)) {
    throw new Error(`SID PRG recording sidModel must be one of ${SID_MODELS.join(', ')}.`)
  }
  if (
    !Number.isInteger(options.runAddress) ||
    options.runAddress < 0 ||
    options.runAddress > 0xffff
  ) {
    throw new Error('SID PRG recording runAddress must be an integer between 0 and 65535.')
  }
  if (!Number.isInteger(options.frames) || options.frames < 1 || options.frames > 1800) {
    throw new Error('SID PRG recording frames must be an integer between 1 and 1800.')
  }
  if (typeof options.prgPath !== 'string' || options.prgPath.length === 0) {
    throw new Error('SID PRG recording requires a non-empty prgPath.')
  }
  if (options.prgPath.includes('\0')) {
    throw new Error('SID PRG recording prgPath must not contain NUL bytes.')
  }
  const profile = machineProfile(options.machine, options.videoStandard)
  if (!profile.supportsSid || profile.refreshHz === null) {
    throw new Error(
      `SID PRG recording is only supported on c64; verified PRG entry is not supported on ${options.machine}.`
    )
  }
  let info: Awaited<ReturnType<typeof lstat>>
  try {
    info = await lstat(options.prgPath)
  } catch (error) {
    throw new Error(`Could not read the PRG at "${options.prgPath}" for SID audio.`, {
      cause: error
    })
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error(
      `The PRG at "${options.prgPath}" is a symlink or not a regular file; use a verified PRG copy.`
    )
  }
  let bytes: Buffer
  try {
    bytes = await readFile(options.prgPath)
  } catch (error) {
    throw new Error(`Could not read the PRG at "${options.prgPath}" for SID audio.`, {
      cause: error
    })
  }
  if (bytes.length < 3) {
    throw new Error('The PRG is too short to contain a load address and program payload.')
  }
  const loadAddress = bytes.readUInt16LE(0)
  const payload = bytes.subarray(2)
  const end = loadAddress + payload.length
  if (end > 0x10000) {
    throw new Error('The PRG payload overflows the 16-bit address space.')
  }
  if (options.runAddress < loadAddress || options.runAddress >= end) {
    throw new Error(
      `The PRG entry runAddress $${options.runAddress.toString(16).padStart(4, '0')} is outside the loaded PRG range $${loadAddress.toString(16).padStart(4, '0')}-$${(end - 1).toString(16).padStart(4, '0')}.`
    )
  }
  return {
    bytes,
    loadAddress,
    payload,
    end,
    frames: options.frames,
    refreshHz: profile.refreshHz,
    boundaryLine: frameBoundaryFor(profile)
  }
}

/**
 * Record a fresh isolated PRG run to a WAV with the requested SID model. The
 * child is spawned with `-model <machine>` before `-sidmodel <id>`, never
 * loads a snapshot, and reuses the snapshot recorder's deterministic boundary
 * alignment, graceful VICE quit and WAV validation path.
 */
export async function recordSidAudioFromPrg(
  deps: AudioDeps,
  options: SidPrgAudioOptions
): Promise<AudioRecordResult> {
  if (deps.signal?.aborted) throw new Error('SID PRG recording was cancelled.')
  const validated = await validatePrgAudioOptions(options)
  if (deps.signal?.aborted) throw new Error('SID PRG recording was cancelled.')
  const scratchAddress = scratchAddressFor(validated.loadAddress, validated.end)
  const outputPath = resolveOutputPath(deps.store, options.path)
  const temporaryPath = temporaryAudioPath(outputPath)
  const stopTimeoutMs = deps.stopTimeoutMs ?? STOP_TIMEOUT_MS
  const quitTimeoutMs = deps.quitTimeoutMs ?? QUIT_TIMEOUT_MS

  let child: ChildProcess | undefined
  let client: ViceClient | undefined
  let textMonitor: { close(): void } | undefined
  let checkpoint: number | undefined
  const internalCheckpoints = new InternalCheckpointRegistry()
  const warnings: string[] = []

  try {
    await mkdir(dirname(outputPath), { recursive: true, mode: 0o700 })

    const spawned = await deps.spawnVice({
      machine: options.machine,
      headless: true,
      textMonitor: true,
      soundDevice: 'wav',
      soundArg: temporaryPath,
      videoStandard: options.videoStandard === 'PAL' ? 'pal' : 'ntsc',
      model: options.machine,
      sidModel: options.sidModel
    })
    child = spawned.child
    if (spawned.textPort === undefined) {
      throw new Error('VICE did not expose a text monitor port for audio recording.')
    }
    textMonitor = await (deps.connectText ?? connectTextMonitor)(spawned.textPort)
    client = await deps.connect(spawned.port)
    if (typeof client.reset === 'function') await client.reset()
    if (typeof client.setResource === 'function') {
      try {
        await client.setResource('Sound', 0)
        await client.setResource('SoundSampleRate', 44100)
        await client.setResource('SoundSampleRate', 48000)
        await client.setResource('Sound', 1)
      } catch {
        warnings.push('sound-rate-reset-unavailable')
        await client.setResource('Sound', 1).catch(() => undefined)
      }
    }
    await client.memSet(validated.loadAddress, validated.payload)
    await client.memSet(
      scratchAddress,
      Buffer.from([0x4c, scratchAddress & 0xff, (scratchAddress >> 8) & 0xff])
    )
    await client.setRegisters({ PC: scratchAddress, SP: 0xfd, FL: 0x24 })

    let operationFailure: unknown
    try {
      checkpoint = await createClientInternalCheckpoint(
        client,
        internalCheckpoints,
        'audio',
        {
          start: 0x0000,
          end: 0xffff,
          operation: 0x04,
          stop: true,
          enabled: true,
          temporary: false
        },
        { rearmable: true }
      )

      const line = registerLine(await client.getRegisters())
      if (line !== validated.boundaryLine) {
        await client.setCondition(checkpoint, rasterCondition(validated.boundaryLine))
        assertOwnCheckpoint(await runToBoundary(client, stopTimeoutMs, deps.signal), checkpoint)
      }
      await client.setRegisters({ PC: options.runAddress, SP: 0xfd, FL: 0x24 })

      for (let index = 0; index < validated.frames; index += 1) {
        await client.setCondition(checkpoint, rasterCondition(validated.boundaryLine - 1))
        assertOwnCheckpoint(await runToBoundary(client, stopTimeoutMs, deps.signal), checkpoint)

        await client.setCondition(checkpoint, rasterCondition(validated.boundaryLine))
        assertOwnCheckpoint(await runToBoundary(client, stopTimeoutMs, deps.signal), checkpoint)
      }
    } catch (error) {
      operationFailure = error
    }

    let cleanupFailure: unknown
    if (checkpoint !== undefined) {
      const toDelete = checkpoint
      checkpoint = undefined
      try {
        await deleteClientInternalCheckpoint(client, internalCheckpoints, toDelete, 'audio')
      } catch (error) {
        cleanupFailure = error
      }
    }
    if (operationFailure !== undefined && cleanupFailure !== undefined) {
      const original =
        operationFailure instanceof Error ? operationFailure : new Error(String(operationFailure))
      const cleanupMessage =
        cleanupFailure instanceof Error ? cleanupFailure.message : String(cleanupFailure)
      throw new Error(`${original.message} Cleanup failed: ${cleanupMessage}`, {
        cause: original
      })
    }
    if (operationFailure !== undefined) throw operationFailure
    if (cleanupFailure !== undefined) throw cleanupFailure

    await client.quitVice()
    client = undefined
    const exitedNaturally = await waitForChildExit(child, quitTimeoutMs)
    if (!exitedNaturally) {
      await terminateChild(child)
      child = undefined
      textMonitor.close()
      textMonitor = undefined
      throw new Error(
        `VICE did not exit within ${quitTimeoutMs} ms after the graceful quit command; ` +
          'the recording may be incomplete.'
      )
    }
    child = undefined
    textMonitor.close()
    textMonitor = undefined

    let size: number
    try {
      size = (await stat(temporaryPath)).size
    } catch (error) {
      throw new Error(`VICE did not write the recording to ${temporaryPath}.`, { cause: error })
    }
    if (size > MAX_AUDIO_BYTES) {
      throw new Error(`The WAV recording is ${size} bytes; recordings are capped at 100 MB.`)
    }

    const rawBuffer = await readFile(temporaryPath)
    const rawWav = parseWav(rawBuffer)
    const rawActualSeconds = rawWav.bytes / rawWav.byteRate
    const nominalSeconds = validated.frames / validated.refreshHz
    if (rawActualSeconds < nominalSeconds * SHORT_RECORDING_RATIO) {
      throw new Error(
        `The WAV recording is too short (${rawActualSeconds.toFixed(3)} s) for the requested ` +
          `${nominalSeconds.toFixed(3)} s; VICE did not start the SID audio stream.`
      )
    }
    if (rawActualSeconds > MAX_SECONDS + LONG_RECORDING_MARGIN_SECONDS) {
      throw new Error(
        `The WAV recording is too long (${rawActualSeconds.toFixed(1)} s); the limit is ` +
          `${MAX_SECONDS + LONG_RECORDING_MARGIN_SECONDS} seconds.`
      )
    }
    const nominalSampleFramesForRaw = Math.round(
      (validated.frames * rawWav.sampleRate) / validated.refreshHz
    )
    const canonicalBuffer = canonicalPrgWav(rawBuffer, rawWav, nominalSampleFramesForRaw)
    if (canonicalBuffer !== rawBuffer) {
      await writeFile(temporaryPath, canonicalBuffer, { mode: 0o600 })
    }
    const wav = parseWav(canonicalBuffer)
    const actualSeconds = wav.bytes / wav.byteRate
    const sampleFrames = wav.bytes / (wav.channels * (wav.bitsPerSample / 8))
    const nominalSampleFrames = Math.round(
      (validated.frames * wav.sampleRate) / validated.refreshHz
    )
    const preambleSamples = sampleFrames - nominalSampleFrames
    if (Math.abs(actualSeconds - nominalSeconds) > 1 / validated.refreshHz) {
      warnings.push('actual-duration-differs-from-nominal')
    }

    await replaceFile(temporaryPath, outputPath)
    return {
      path: outputPath,
      seconds: actualSeconds,
      frames: validated.frames,
      nominalSeconds,
      sampleRate: wav.sampleRate,
      channels: wav.channels,
      bytes: wav.bytes,
      sampleFrames,
      nominalSampleFrames,
      preambleSamples,
      snapshotUsed: '',
      warnings
    }
  } catch (error) {
    const cleanupIssues: string[] = []
    if (client !== undefined && checkpoint !== undefined) {
      try {
        await deleteClientInternalCheckpoint(client, internalCheckpoints, checkpoint, 'audio')
      } catch (cleanupError) {
        cleanupIssues.push(
          `remove audio checkpoint: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`
        )
      }
    }
    if (child !== undefined) {
      try {
        await terminateChild(child)
      } catch (cleanupError) {
        cleanupIssues.push(
          `terminate temporary VICE child: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`
        )
      }
    }
    if (textMonitor !== undefined) {
      try {
        textMonitor.close()
        textMonitor = undefined
      } catch (cleanupError) {
        cleanupIssues.push(
          `close VICE text monitor: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`
        )
      }
    }
    try {
      await rm(temporaryPath, { force: true })
    } catch (cleanupError) {
      cleanupIssues.push(
        `remove temporary WAV: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`
      )
    }
    if (cleanupIssues.length > 0) {
      const original = error instanceof Error ? error.message : String(error)
      throw new Error(`${original} Cleanup failed: ${cleanupIssues.join('; ')}`, {
        cause: error
      })
    }
    throw error
  }
}
