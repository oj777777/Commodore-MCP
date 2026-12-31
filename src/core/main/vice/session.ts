// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import type { ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import type {
  BuildIdentity,
  MachineId,
  ViceBreakpoint,
  ViceSessionState,
  ViceStartOptions,
  ViceStateEvent,
  ViceStopInfo,
  ViceWatchpoint,
  ViceWatchpointAction,
  ViceWatchpointKind
} from '../../shared/types'
import {
  encodePng,
  ViceClient,
  type CheckpointInfo,
  type CheckpointOptions,
  type ViceBank,
  type ViceClientOptions,
  type ViceInfo,
  type ViceRegisterMap,
  type ViceDisplay,
  type ViceResource
} from './client'
import type { ArtifactStore } from './artifacts'
import { verifyBuildArtifact } from './buildStore'
import {
  InternalCheckpointRegistry,
  isInternalCheckpointOwner,
  type InternalCheckpointOwner,
  type InternalCheckpointRecord
} from './checkpoints'
import type { MemoryWatchpointGroup, MemoryWatchpointInfo } from './conditions'
import { findViceBinary } from './discovery'
import {
  C128_STANDARD_ALIGNMENT_SUPPORTED,
  buildCropSidecar,
  resolveCrop,
  resolveDisplayGeometry,
  validateCropForMachine,
  type CropMetadata,
  type CropMode,
  type CropSidecar,
  type DisplayGeometry
} from './display'
import {
  NO_VICE_SESSION_MESSAGE,
  TEXT_MONITOR_UNAVAILABLE_MESSAGE,
  livenessError
} from './sessionErrors'
import { spawnVice as spawnViceProcess, type SpawnViceOptions, type SpawnViceResult } from './spawn'
import { TextMonitorClient, type TextCommandOptions } from './textMonitor'

export { TEXT_MONITOR_UNAVAILABLE_MESSAGE } from './sessionErrors'

export type { ViceSessionState }
export type { InternalCheckpointOwner } from './checkpoints'
export { InternalCheckpointRegistry } from './checkpoints'

export type ViceLoadingMethod = 'prg' | 'hot_reload'

/** Pinned user-facing message when no VICE binary can be located. */
export const VICE_NOT_FOUND_MESSAGE =
  'VICE not found. Install VICE 3.6 or newer, or set COMMODORE_STUDIO_VICE_PATH to the VICE binaries directory.'

/** Event name for state broadcasts; the payload mirrors IPC `vice:state`. */
export const VICE_SESSION_EVENT = 'state'

/**
 * Event emitted when the emulator instance is started, stopped, restored from a
 * snapshot or replaced after a disconnect. Caches that mirror VICE resource
 * values (such as the joystick port device selection) must reset. An in-place
 * VICE RESET preserves resources, so it does not emit this event.
 */
export const VICE_EMULATOR_CHANGE_EVENT = 'emulator-change'
/** Emitted when the verified running or last-built identity changes. */
export const VICE_BUILD_CHANGE_EVENT = 'build-change'

const CONNECT_TIMEOUT_MS = 10000
const CONNECT_RETRY = { attempts: 20, delayMs: 250 }
const KILL_GRACE_MS = 2000
const KILL_WAIT_MS = 5000
const READY_TIMEOUT_MS = 10000
const READY_POLL_MS = 250
const READY_SCREEN_START = 0x0400
const READY_SCREEN_END = 0x07e7
const READY_SCREEN_MARKER = Buffer.from([0x12, 0x05, 0x01, 0x04, 0x19, 0x2e])
const READY_TIMEOUT_MESSAGE = 'The emulator did not reach BASIC READY before running the program.'
/** BASIC's start-of-variables pointer (little-endian at $2d/$2e). */
const BASIC_VARTAB = 0x2d
/** BASIC's top-of-memory pointer (little-endian at $37/$38). */
const BASIC_MEMSIZ = 0x37
/** C64 BASIC programs load at $0801; the monitor-load path relies on this. */
const BASIC_LOAD_ADDRESS = 0x0801

/** A validated PRG ready to be written through the C64 monitor. */
interface MonitorLoadPrg {
  loadAddress: number
  data: Buffer
  end: number
}

/** Start options with the v2 spawn extensions. */
export interface ViceSessionStartOptions extends ViceStartOptions {
  textMonitor?: boolean
  soundDevice?: string
  soundArg?: string
  videoStandard?: 'pal' | 'ntsc'
  /**
   * Load address of the PRG the session is running, captured by `start()` (and
   * refreshed after a hot reload) so a rebuild never has to trust the mutable
   * artifact file for the layout that is actually loaded.
   */
  prgLoadAddress?: number
  /** Payload length (without the two-byte header) of that same running PRG. */
  prgPayloadLength?: number
  /** Artifact store used to verify an immutable build before spawning VICE. */
  buildStore?: ArtifactStore
  /** Optional SID chip model passed to VICE as `-sidmodel` after `-model`. */
  sidModel?: import('./cpuFlags').SidModel
  /** Explicit C128 borderless VIC-IIe alignment (`-VICIIborders 3`). */
  viciiBorders?: 3
  /** Requested screenshot crop mode; legacy/full isolated C128 starts omit borders. */
  crop?: CropMode
  /** Enable VICE warp mode at startup (`-warp`) when true. */
  warp?: boolean
}

/** Result of a screenshot capture with crop and geometry metadata. */
export interface CaptureScreenshotResult {
  dataUrl: string
  crop: CropMetadata
  display: DisplayGeometry
  sidecar: CropSidecar
}

/** The result of waiting for the emulator to stop. */
export interface StopInfo extends ViceStopInfo {
  registers: ViceRegisterMap
}

/** Internal event used by waitForStop to observe attributed stops. */
const VICE_STOP_INTERNAL_EVENT = 'vice-stop'

interface PendingStopContext {
  registers?: ViceRegisterMap
  hits: number[]
  generation: number
  resumeEpoch: number
  stopEpoch: number
  scheduled: boolean
  cancelled: boolean
}

/** User and internal checkpoints captured before a snapshot restore invalidates their IDs. */
export interface KnownCheckpointState {
  breakpoints: ViceBreakpoint[]
  watchpoints: ViceWatchpoint[]
  groups: MemoryWatchpointGroup[]
  internal?: InternalCheckpointRecord[]
}

const WAIT_FOR_STOP_TIMEOUT_MS = 10000
const WAIT_FOR_STOP_CANCELLED_MESSAGE = 'Wait for stop was cancelled.'

function formatAddress(address: number): string {
  return `$${address.toString(16).padStart(4, '0')}`
}

function isNotExistError(error: unknown): boolean {
  return error instanceof Error && /not exist|does not exist/i.test(error.message)
}

/**
 * The subset of ViceClient the session needs. Keeping it structural lets tests
 * inject a fake without opening a socket.
 */
export interface ViceSessionClient extends EventEmitter {
  getViceInfo(): Promise<ViceInfo>
  getRegisters(): Promise<ViceRegisterMap>
  setRegisters?(values: Record<string, number>): Promise<void>
  setExecBreakpoint(start: number, end: number): Promise<number>
  setWatchpoint(start: number, end: number, kind: ViceWatchpointKind): Promise<number>
  setCheckpoint(options: CheckpointOptions): Promise<number>
  /** Optional so existing structural fakes remain valid. */
  listCheckpoints?(): Promise<CheckpointInfo[]>
  setCondition(checkpoint: number, expression: string): Promise<void>
  deleteCheckpoint(checkpoint: number): Promise<void>
  dumpSnapshot(
    filename: string,
    options?: { saveRoms?: boolean; saveDisks?: boolean }
  ): Promise<void>
  undumpSnapshot(filename: string): Promise<number>
  getResource(name: string): Promise<ViceResource>
  setResource(name: string, value: string | number, type?: 0 | 1): Promise<void>
  reset(): Promise<void>
  setJoyport(port: 1 | 2, value: number): Promise<void>
  banksAvailable(): Promise<ViceBank[]>
  advanceInstructions(count: number, options?: { stepOver?: boolean }): Promise<void>
  getDisplay(): Promise<ViceDisplay>
  memGet(start: number, end: number, bank?: number): Promise<Buffer>
  memGetIo(start: number, end: number): Promise<Buffer>
  memSet(start: number, bytes: Buffer): Promise<void>
  keyboardFeed(text: string): Promise<void>
  run(): Promise<void>
  quit(): Promise<void>
}

/** Captured session/client/generation identity for one hidden entry attempt. */
interface EntryCheckpointIdentity {
  client: ViceSessionClient
  generation: number
  stateGeneration: number
  entryId: number
  entryRecord: InternalCheckpointRecord | undefined
}

/** Entry attempt identity plus the handshake flags to restore on failure. */
interface EntryOperation extends EntryCheckpointIdentity {
  flags: { sysInjected: boolean; basicRunPending: boolean }
}

const ENTRY_SESSION_CHANGED_MESSAGE =
  'The emulator session changed before the program entry completed.'

/** Injection seams for tests; production uses the real modules below. */
export interface ViceSessionDeps {
  findViceBinary(machine: MachineId): string | null
  spawnVice(options: SpawnViceOptions): Promise<SpawnViceResult>
  connect(options: ViceClientOptions): Promise<ViceSessionClient>
  /** Read a PRG for monitor loading; injected so session tests use no real file. */
  readPrgFile(path: string): Buffer
  /** Connect the optional text-monitor sidecar; injected for session tests. */
  connectText?: (port: number) => Promise<TextMonitorClient>
  /** Optional default artifact store for verifying build identities. */
  artifactStore?: ArtifactStore
}

const defaultDeps: ViceSessionDeps = {
  findViceBinary: (machine) => findViceBinary(machine),
  spawnVice: (options) => spawnViceProcess(options),
  connect: (options) => ViceClient.connect(options),
  readPrgFile: (path) => readFileSync(path),
  connectText: (port) => TextMonitorClient.connect({ port })
}

const STEP_OVER_NOT_STOPPED_MESSAGE =
  'Cannot step over: the emulator is not stopped. Pause or wait for a breakpoint, then try again.'
const STEP_OVER_TIMEOUT_MESSAGE =
  'Step-over timed out; the emulator was halted. Press Step or Stop and try again.'
const STEP_OVER_TIMEOUT_MS = 5000
const MEMORY_LIMIT = 4096
const MEMORY_LIMIT_MESSAGE = 'Memory reads are capped at 4096 bytes per request.'

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null
}

/**
 * Stop a VICE child with SIGTERM, escalating to SIGKILL when it does not exit
 * within the grace period. Resolves once the child is gone (or after a final
 * safety timeout) so callers never leak a running emulator.
 */
async function terminateChild(child: ChildProcess): Promise<void> {
  if (hasExited(child)) return

  let onExit: (() => void) | undefined
  const exited = new Promise<void>((resolve) => {
    onExit = () => resolve()
    child.once('exit', onExit)
  })

  let force: NodeJS.Timeout | undefined
  let wait: NodeJS.Timeout | undefined
  try {
    try {
      child.kill('SIGTERM')
    } catch {
      // The process already vanished; treat it as exited.
      return
    }

    force = setTimeout(() => {
      if (!hasExited(child)) {
        try {
          child.kill('SIGKILL')
        } catch {
          // Already gone.
        }
      }
    }, KILL_GRACE_MS)
    const waitTimeout = new Promise<void>((resolve) => {
      wait = setTimeout(resolve, KILL_WAIT_MS)
    })

    await Promise.race([exited, waitTimeout])
  } finally {
    if (force) clearTimeout(force)
    if (wait) clearTimeout(wait)
    if (onExit) child.off('exit', onExit)
  }
}

function formatVersion(info: ViceInfo): string {
  return `${info.version[0]}.${info.version[1]}.${info.version[2]}`
}

function isSupportedVersion(info: ViceInfo): boolean {
  return info.version[0] > 3 || (info.version[0] === 3 && info.version[1] >= 6)
}

/**
 * Owns at most one running VICE process: spawn, connect, breakpoints, resume,
 * screenshots and teardown. State changes are emitted as `VICE_SESSION_EVENT`
 * payloads matching the client's IPC `vice:state` event.
 */
export class ViceSession extends EventEmitter {
  state: ViceSessionState = 'idle'
  lastRegisters?: ViceRegisterMap
  lastScreenshot?: string
  lastError?: string
  checkpoint?: number
  breakpoints: ViceBreakpoint[] = []
  watchpoints: ViceWatchpoint[] = []
  /** Verified identity of the program currently loaded in VICE, when known. */
  runningBuild?: BuildIdentity
  /** How the current program was loaded: initial PRG start or in-place hot reload. */
  loadingMethod?: ViceLoadingMethod
  /** Build ID that was replaced by the most recent successful hot reload. */
  previousBuildId?: string

  /** Hidden owned checkpoints created by core subsystems. */
  readonly internalCheckpoints = new InternalCheckpointRegistry()

  private watchpointGroups: MemoryWatchpointGroup[] = []
  private nextWatchpointGroup = 0
  /** Cleanup promises keyed by group so concurrent cleanup is idempotent. */
  private readonly watchpointCleanup = new Map<string, Promise<void>>()
  private readonly deps: ViceSessionDeps
  private client?: ViceSessionClient
  private child?: ChildProcess
  private text?: TextMonitorClient
  private textReady = false
  private lastTextError?: string
  private lastStartOptions?: ViceSessionStartOptions
  private artifactStore?: ArtifactStore
  private stopping = false
  /** True once `SYS <runAddress>` has been fed for the current emulator. */
  private sysInjected = false
  /** True when a monitor-loaded BASIC PRG still needs its `RUN` injected. */
  private basicRunPendingValue = false
  /** True when the last start loaded a BASIC PRG through the monitor. */
  private basicRunRequired = false
  /** Hidden entry checkpoint armed by start({breakpointAddr}). */
  private entryCheckpoint?: number
  private programStartedValue = false
  /** Bumped by stop() so an in-flight start() aborts instead of resurrecting. */
  private generation = 0
  /** Monotonic public lifecycle generation; never resets or decrements. */
  private stateGenerationValue = 0
  /** Bumped on every real stop so run() cannot overwrite a stop it raced with. */
  private stopEpoch = 0
  /** Bumped on every resume/command transition to discard stale async stops. */
  private resumeEpoch = 0
  /** Monotonic sequence for logical stops in this session. */
  private stopSeq = 0
  /** Most recent attributed stop, for diagnostics and tests. */
  lastStopInfo?: StopInfo
  /** Suppresses state emissions for stops caused by an internal register read. */
  private quietStops = 0

  constructor(deps: Partial<ViceSessionDeps> = {}) {
    super()
    this.deps = { ...defaultDeps, ...deps }
    this.artifactStore = this.deps.artifactStore
  }

  /** Read-only monotonic lifecycle generation. */
  get stateGeneration(): number {
    return this.stateGenerationValue
  }

  /** True once the program reached its entry/SYS/RUN handshake. */
  get programStarted(): boolean {
    return this.programStartedValue
  }

  /** True when a monitor-loaded BASIC PRG still needs its `RUN` keyboard feed. */
  get basicRunPending(): boolean {
    return this.basicRunPendingValue
  }

  /** Point the session at the active project's artifact store. */
  setArtifactStore(store: ArtifactStore | undefined): void {
    this.artifactStore = store
  }

  private bumpStateGeneration(): void {
    this.stateGenerationValue += 1
  }

  /**
   * Record (or clear) the verified program identity loaded in the emulator.
   * Passing no build and no loading method clears all identity/history.
   */
  setRunningBuildState(
    build: BuildIdentity | undefined,
    loadingMethod?: ViceLoadingMethod,
    previousBuildId?: string,
    options: { bumpGeneration?: boolean; emitChange?: boolean } = {}
  ): void {
    const previousBuildIdValue = this.runningBuild?.buildId
    this.runningBuild = build ? { ...build } : undefined
    if (previousBuildIdValue !== this.runningBuild?.buildId) {
      if (options.bumpGeneration !== false) this.bumpStateGeneration()
      if (options.emitChange !== false) this.emit(VICE_BUILD_CHANGE_EVENT)
    }
    if (build === undefined && loadingMethod === undefined) {
      this.loadingMethod = undefined
      this.previousBuildId = undefined
      return
    }
    this.loadingMethod = loadingMethod ?? 'prg'
    this.previousBuildId = previousBuildId
  }

  private clearRunningBuild(): void {
    this.runningBuild = undefined
    this.loadingMethod = undefined
    this.previousBuildId = undefined
  }

  private async verifyBuildForStart(
    build: BuildIdentity,
    options: ViceSessionStartOptions
  ): Promise<string> {
    const store = options.buildStore ?? this.artifactStore ?? this.deps.artifactStore
    if (!store) {
      throw new Error(
        `Cannot verify build "${build.buildId}" without the artifact store; rebuild through the MCP session or pass buildStore.`
      )
    }
    let verified: { prgPath: string }
    try {
      verified = await verifyBuildArtifact(store, build)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(/[.!?]$/.test(message) ? message : `${message}.`, { cause: error })
    }
    if (options.prgPath !== undefined) {
      let bytes: Buffer
      try {
        bytes = this.deps.readPrgFile(options.prgPath)
      } catch (error) {
        throw new Error(
          `Could not read the PRG at "${options.prgPath}" to verify build "${build.buildId}"; rebuild the project before starting the emulator.`,
          { cause: error }
        )
      }
      const digest = createHash('sha256').update(bytes).digest('hex')
      if (bytes.length !== build.prgBytes || digest !== build.prgSha256) {
        throw new Error(
          `The PRG at "${options.prgPath}" does not match build "${build.buildId}" (hash mismatch); rebuild the project or use the immutable build artifact.`
        )
      }
    }
    return verified.prgPath
  }

  /** PID of the current VICE child, for diagnostics and integration tests. */
  get childPid(): number | undefined {
    return this.child?.pid
  }

  /**
   * Copy of the most recent start options. Reset/load flows reuse them so an
   * agent cannot silently change machine or headless mode.
   */
  get lastOptions(): ViceSessionStartOptions | undefined {
    return this.lastStartOptions ? { ...this.lastStartOptions } : undefined
  }

  /**
   * Replace fields of the start options a later reset/restart reuses without
   * spawning a new emulator. Hot reload calls this after injecting a new PRG so
   * a restart loads that build and its entry address.
   */
  updateStartOptions(options: Partial<ViceSessionStartOptions>): void {
    if (!this.lastStartOptions) return
    this.lastStartOptions = { ...this.lastStartOptions, ...options }
  }

  /**
   * Forget the cached restart context so `run()` cannot respawn a previous
   * build. Called after a failed start and on an explicit project switch;
   * an intentional `stop()` keeps it for restarting the same verified build.
   */
  clearStartOptions(): void {
    this.lastStartOptions = undefined
    this.sysInjected = false
    this.basicRunPendingValue = false
    this.basicRunRequired = false
  }

  /**
   * Mark the current program as started so a later `run()` continues it instead
   * of replaying the READY + `SYS <entry>` or BASIC `RUN` bootstrap. Hot reload
   * calls this after it jumps to a newly resolved entry point.
   */
  markProgramStarted(): void {
    this.sysInjected = true
    this.basicRunPendingValue = false
    this.programStartedValue = true
  }

  private captureEntryIdentity(
    client: ViceSessionClient,
    entryId = this.entryCheckpoint
  ): EntryCheckpointIdentity | undefined {
    if (entryId === undefined) return undefined
    return {
      client,
      generation: this.generation,
      stateGeneration: this.stateGenerationValue,
      entryId,
      entryRecord: this.internalCheckpoints.get(entryId)
    }
  }

  private captureEntryOperation(client: ViceSessionClient): EntryOperation | undefined {
    const identity = this.captureEntryIdentity(client)
    if (!identity) return undefined
    return {
      ...identity,
      flags: {
        sysInjected: this.sysInjected,
        basicRunPending: this.basicRunPendingValue
      }
    }
  }

  private isEntryIdentityCurrent(identity: EntryCheckpointIdentity): boolean {
    return (
      this.client === identity.client &&
      this.generation === identity.generation &&
      this.stateGenerationValue === identity.stateGeneration
    )
  }

  private isEntryRecordCurrent(identity: EntryCheckpointIdentity): boolean {
    return (
      this.isEntryIdentityCurrent(identity) &&
      this.entryCheckpoint === identity.entryId &&
      identity.entryRecord !== undefined &&
      this.internalCheckpoints.get(identity.entryId) === identity.entryRecord
    )
  }

  private removeInternalCheckpointRecord(record: InternalCheckpointRecord): boolean {
    if (this.internalCheckpoints.get(record.id) !== record) return false
    this.internalCheckpoints.remove(record.id)
    if (this.entryCheckpoint === record.id) {
      this.entryCheckpoint = undefined
      if (this.checkpoint === record.id) this.checkpoint = undefined
    }
    return true
  }

  /**
   * Delete the exact hidden entry checkpoint captured for one operation.
   * Every VICE/registry step is guarded by the captured session identity so a
   * stale cleanup can never touch a newer session that reused the checkpoint
   * number. Returns true when this attempt removed the local entry metadata.
   */
  private async deleteEntryForIdentity(identity: EntryCheckpointIdentity): Promise<boolean> {
    if (!this.isEntryIdentityCurrent(identity)) return false
    const record = identity.entryRecord
    if (record?.owner === 'entry') {
      if (!this.isEntryRecordCurrent(identity)) return false
      try {
        await identity.client.deleteCheckpoint(identity.entryId)
      } catch (error) {
        if (!isNotExistError(error)) throw error
      }
      if (!this.isEntryIdentityCurrent(identity)) return false
      return this.removeInternalCheckpointRecord(record)
    }
    // No owned VICE entry record (malformed/legacy metadata): only clear the
    // exact local entry metadata for this same session.
    if (
      !this.isEntryIdentityCurrent(identity) ||
      this.entryCheckpoint !== identity.entryId ||
      this.internalCheckpoints.get(identity.entryId) !== record
    ) {
      return false
    }
    if (record) this.internalCheckpoints.remove(identity.entryId)
    this.entryCheckpoint = undefined
    if (this.checkpoint === identity.entryId) this.checkpoint = undefined
    return true
  }

  private clearStaleEntryStopInfo(entryId: number): void {
    const info = this.lastStopInfo
    if (
      info?.checkpoint === entryId &&
      (info.checkpointKind === 'entry' || info.source === 'entry')
    ) {
      this.lastStopInfo = undefined
    }
  }

  /** Clear hidden entry metadata without touching VICE (used during stop/start). */
  private clearEntryMetadata(): void {
    if (this.entryCheckpoint !== undefined) {
      this.internalCheckpoints.remove(this.entryCheckpoint)
      if (this.checkpoint === this.entryCheckpoint) this.checkpoint = undefined
      this.entryCheckpoint = undefined
    }
  }

  /** Delete the pending hidden entry checkpoint from VICE and local metadata. */
  private async deleteEntryCheckpoint(client?: ViceSessionClient): Promise<void> {
    const activeClient = client ?? this.client
    if (activeClient === undefined || this.client !== activeClient) return
    const identity = this.captureEntryIdentity(activeClient)
    if (!identity) return
    await this.deleteEntryForIdentity(identity)
  }

  /** True when the text-monitor sidecar is connected and usable. */
  get textAvailable(): boolean {
    return this.textReady && this.text?.available === true
  }

  /** True when a monitor client is attached to a running or stopped machine. */
  get live(): boolean {
    return this.client !== undefined && (this.state === 'running' || this.state === 'stopped')
  }

  /** The text-monitor client, or null when the sidecar is unavailable. */
  get textClient(): TextMonitorClient | null {
    return this.textAvailable ? (this.text ?? null) : null
  }

  /** Last text-monitor connection error, for diagnostics. */
  get textError(): string | undefined {
    return this.lastTextError
  }

  /**
   * Start VICE and connect to its binary monitor. At most one emulator runs:
   * calling start again while a session is live is a no-op. An error state can
   * be retried; the previous child (if any) has already been cleaned up.
   */
  async start(options: ViceSessionStartOptions): Promise<void> {
    if (this.state === 'starting') return
    if (this.live) return

    if (options.viciiBorders !== undefined && options.machine !== 'c128') {
      this.clearStartOptions()
      throw this.fail(
        `-VICIIborders is only supported for C128 sessions, not ${options.machine}; omit viciiBorders or use machine "c128".`
      )
    }
    if (options.crop !== undefined) {
      try {
        validateCropForMachine(options.machine, options.crop)
      } catch (error) {
        this.clearStartOptions()
        throw this.fail(error instanceof Error ? error.message : String(error))
      }
    }
    const resolvedViciiBorders: 3 | undefined =
      options.machine === 'c128'
        ? (options.viciiBorders ??
          (C128_STANDARD_ALIGNMENT_SUPPORTED && options.crop !== 'legacy' && options.crop !== 'full'
            ? 3
            : undefined))
        : undefined

    this.bumpStateGeneration()
    this.clearRunningBuild()
    const requestedBuild = options.build
    let prgPath = options.prgPath
    if (requestedBuild) {
      try {
        prgPath = await this.verifyBuildForStart(requestedBuild, options)
      } catch (error) {
        this.clearStartOptions()
        const message = error instanceof Error ? error.message : String(error)
        throw this.fail(message)
      }
    }
    const effectiveOptions = prgPath !== options.prgPath ? { ...options, prgPath } : options

    this.emitEmulatorChange()
    this.lastStartOptions = effectiveOptions
    this.lastError = undefined
    this.lastRegisters = undefined
    this.lastStopInfo = undefined
    this.checkpoint = undefined
    this.breakpoints = []
    this.watchpoints = []
    this.watchpointGroups = []
    this.watchpointCleanup.clear()
    this.nextWatchpointGroup = 0
    this.internalCheckpoints.clear()
    this.entryCheckpoint = undefined
    this.programStartedValue = false
    this.lastScreenshot = undefined
    this.sysInjected = false
    this.basicRunPendingValue = false
    this.basicRunRequired = false
    this.entryCheckpoint = undefined
    this.lastTextError = undefined
    this.closeText()
    this.setState('starting')
    const generation = ++this.generation

    if (!this.deps.findViceBinary(options.machine)) {
      this.clearStartOptions()
      throw this.fail(VICE_NOT_FOUND_MESSAGE)
    }

    let child: ChildProcess | undefined
    let client: ViceSessionClient | undefined
    let textPort: number | undefined

    /*
     * A C64 PRG that must stop at an entry breakpoint or be entered through
     * BASIC SYS must not be autostarted by VICE. Autostart runs the program as
     * soon as the emulator boots: on a slow host it can reach (or finish) its
     * entry before the first monitor command arms the checkpoint, and it races
     * the READY/SYS handshake when readyAndSys runs concurrently. Boot to BASIC
     * instead, load the PRG through the monitor, then arm the checkpoint or
     * type SYS. The READY screen scan and $2d/$2e VARTAB write are C64 specific;
     * every other machine keeps the previous autostart behaviour because
     * per-machine screen/VARTAB handling is future work.
     */
    const useMonitorLoad =
      options.machine === 'c64' &&
      prgPath !== undefined &&
      (options.breakpointAddr !== undefined || options.runAddress !== undefined)

    try {
      // Read and validate the PRG before spawning so a bad build fails
      // immediately instead of after booting a real emulator.
      const monitorPrg =
        useMonitorLoad && prgPath !== undefined ? this.readPrgForMonitorLoad(prgPath) : undefined
      // Capture the layout of the program VICE is about to load. A rebuild may
      // delete or overwrite the artifact, so hot reload must never read it back
      // to learn what is currently running.
      this.captureStartLayout(prgPath, monitorPrg)

      let textRequested = options.textMonitor === true
      let spawnAttempt = 0

      for (;;) {
        let spawned: SpawnViceResult
        try {
          spawned = await this.deps.spawnVice({
            machine: options.machine,
            prg: monitorPrg ? undefined : prgPath,
            headless: options.headless,
            ...(options.textMonitor ? { textMonitor: textRequested } : {}),
            ...(options.soundDevice !== undefined ? { soundDevice: options.soundDevice } : {}),
            ...(options.soundArg !== undefined ? { soundArg: options.soundArg } : {}),
            ...(options.videoStandard !== undefined
              ? { videoStandard: options.videoStandard }
              : {}),
            ...(resolvedViciiBorders !== undefined ? { viciiBorders: resolvedViciiBorders } : {}),
            ...(options.model !== undefined ? { model: options.model } : {}),
            ...(options.sidModel !== undefined ? { sidModel: options.sidModel } : {}),
            ...(options.warp !== undefined ? { warp: options.warp } : {})
          })
        } catch (error) {
          if (generation !== this.generation) return
          // Some VICE builds reject the spawn itself when given the text
          // monitor, before a child exists to observe exiting. Retry exactly
          // once with the sidecar off so the binary session still works.
          if (textRequested && spawnAttempt === 0) {
            spawnAttempt += 1
            textRequested = false
            continue
          }
          throw error
        }
        child = spawned.child
        textPort = textRequested ? spawned.textPort : undefined

        if (generation !== this.generation) {
          await this.cleanup(undefined, child, false)
          return
        }
        this.child = child

        let exited = hasExited(child)
        const onExit = (): void => {
          exited = true
        }
        child.once('exit', onExit)

        try {
          client = await this.deps.connect({
            host: '127.0.0.1',
            port: spawned.port,
            timeoutMs: CONNECT_TIMEOUT_MS,
            retry: CONNECT_RETRY
          })
        } catch (error) {
          child.removeListener('exit', onExit)
          // The text monitor can make a VICE build exit before the binary
          // monitor ever listens. Retry exactly once with the sidecar off so
          // the binary session still works.
          if (textRequested && spawnAttempt === 0 && exited) {
            spawnAttempt += 1
            textRequested = false
            await this.cleanup(undefined, child, false)
            child = undefined
            continue
          }
          throw error
        }
        child.removeListener('exit', onExit)
        break
      }

      // stop() bumped the generation while the connect was in flight: the
      // client is stale, so tear it down instead of attaching it.
      if (generation !== this.generation) {
        await this.cleanup(client, child, true)
        return
      }
      this.client = client
      this.attachClient(client)

      if (textRequested) {
        const connectText = this.deps.connectText
        if (textPort === undefined) {
          this.lastTextError = 'VICE did not report the text-monitor port requested at spawn.'
        } else if (connectText) {
          try {
            const text = await connectText(textPort)
            if (generation !== this.generation) {
              text.close()
              await this.cleanup(client, child, true)
              return
            }

            // Some VICE builds send the greeting prompt only after the first
            // command. Warm up before marking the sidecar ready so the first
            // real command cannot receive the delayed prompt-only reply.
            if (typeof text.warmUp === 'function') {
              try {
                await text.warmUp()
              } catch (error) {
                // Warm-up is non-fatal: keep the sidecar when it is still
                // usable and record the diagnostic for the UI.
                this.lastTextError = error instanceof Error ? error.message : String(error)
              }
              if (generation !== this.generation) {
                text.close()
                await this.cleanup(client, child, true)
                return
              }
            }

            if (text.available) {
              this.text = text
              this.textReady = true
            } else {
              text.close()
            }
          } catch (error) {
            // Startup is non-fatal: binary-monitor tools keep working.
            this.closeText()
            this.lastTextError = error instanceof Error ? error.message : String(error)
          }
        }
      }

      const info = await client.getViceInfo()

      // stop() may also land while the version query is in flight.
      if (generation !== this.generation) {
        await this.cleanup(client, child, true)
        return
      }
      if (!isSupportedVersion(info)) {
        throw new Error(`VICE >= 3.6 required (found ${formatVersion(info)})`)
      }

      if (monitorPrg) {
        await this.waitForBasicReady(client)
        if (generation !== this.generation) {
          await this.cleanup(client, child, true)
          return
        }
        await this.loadPrgViaMonitor(client, monitorPrg)
        if (generation !== this.generation) {
          await this.cleanup(client, child, true)
          return
        }
      }

      if (options.breakpointAddr !== undefined) {
        // The entry barrier is hidden from user breakpoint/watchpoint lists:
        // callers consume it through runToEntry() or run().
        const entryId = await this.createInternalCheckpoint(
          'entry',
          {
            start: options.breakpointAddr,
            end: options.breakpointAddr,
            operation: 0x04,
            stop: true,
            enabled: true,
            temporary: false
          },
          { rearmable: false, meta: { entryAddress: options.breakpointAddr } }
        )
        if (generation !== this.generation) {
          await client.deleteCheckpoint(entryId).catch(() => undefined)
          this.internalCheckpoints.remove(entryId)
          await this.cleanup(client, child, true)
          return
        }
        this.entryCheckpoint = entryId
        this.checkpoint = entryId
      }

      // VICE halts as soon as the monitor connects and may emit the stopped
      // event before listeners attach. An explicit read guarantees the first
      // 'stopped' state always has registers.
      const registers = await this.safeGetRegisters(client)
      if (generation !== this.generation) {
        await this.cleanup(client, child, true)
        return
      }
      if (registers) this.lastRegisters = registers

      if (options.runAddress !== undefined && options.breakpointAddr === undefined) {
        // Stubless PRGs (raw machine code at $0801) cannot be started by the
        // autostart RUN; wait for READY, then type SYS <entry>.
        await this.readyAndSys(client, options.runAddress)
        if (generation !== this.generation) {
          await this.cleanup(client, child, true)
          return
        }
        // The handshake ran the program itself; there is no hidden entry stop.
        this.programStartedValue = true
        // Holds for monitor-induced stops too: every memGet in the READY poll
        // halts the CPU and emits a stop, and SYS then resumes the program.
        this.setState('running')
      } else {
        // With a breakpoint (Build & Debug) the user's Run starts the program:
        // SYS for a raw PRG, RUN for a monitor-loaded BASIC PRG.
        this.basicRunRequired = monitorPrg !== undefined && options.runAddress === undefined
        this.basicRunPendingValue = this.basicRunRequired
        this.setState('stopped', { registers: this.lastRegisters })
      }
      this.setRunningBuildState(requestedBuild, 'prg')
    } catch (error) {
      // A rejection caused by our own stop() is not a failure: stop() already
      // moved the session to idle, so clean up quietly instead of surfacing a
      // spurious 'error' event to the client.
      if (generation !== this.generation) {
        await this.cleanup(client, child, true)
        return
      }
      const message = error instanceof Error ? error.message : String(error)
      this.clearRunningBuild()
      this.clearStartOptions()
      this.clearEntryMetadata()
      this.internalCheckpoints.clear()
      this.programStartedValue = false
      await this.cleanup(client, child, true)
      throw this.fail(message)
    }
  }

  /** Continue execution (VICE EXIT 0xaa) without closing the monitor socket. */
  async run(): Promise<void> {
    // After an unexpected disconnect the child and client are gone but the UI
    // keeps the stopped state and offers Run. Respawn from the last options so
    // Run recovers instead of failing with "No VICE session is running".
    if (!this.client) {
      if (!this.lastStartOptions) throw new Error(NO_VICE_SESSION_MESSAGE)
      await this.start(this.lastStartOptions)
      // Start already reached the program when it applied SYS on its own.
      if (this.state === 'running') return
    }

    const client = this.requireClient()
    if (this.entryCheckpoint !== undefined) {
      const operation = this.captureEntryOperation(client)
      if (!operation) throw new Error(NO_VICE_SESSION_MESSAGE)
      try {
        if (this.programStartedValue) {
          // The entry barrier was already bypassed (for example by hot reload);
          // drop the stale hidden checkpoint before resuming.
          await this.deleteEntryForIdentity(operation)
        } else {
          await this.awaitEntryStop(client, WAIT_FOR_STOP_TIMEOUT_MS, operation)
          if (!this.isEntryIdentityCurrent(operation)) {
            throw new Error(ENTRY_SESSION_CHANGED_MESSAGE)
          }
          await this.deleteEntryForIdentity(operation)
          if (!this.isEntryIdentityCurrent(operation)) {
            throw new Error(ENTRY_SESSION_CHANGED_MESSAGE)
          }
          this.basicRunPendingValue = false
          this.sysInjected = true
        }
        if (!this.isEntryIdentityCurrent(operation)) {
          throw new Error(ENTRY_SESSION_CHANGED_MESSAGE)
        }
        // Resume past the entry via raw EXIT so the same PC cannot retrigger it.
        const stopEpoch = this.stopEpoch
        this.resumeEpoch += 1
        await client.run()
        if (!this.isEntryIdentityCurrent(operation)) {
          throw new Error(ENTRY_SESSION_CHANGED_MESSAGE)
        }
        if (this.state !== 'running' && this.stopEpoch === stopEpoch) this.setState('running')
        this.programStartedValue = true
        return
      } catch (error) {
        throw await this.cleanupFailedEntry(operation, error)
      }
    }

    const stopEpoch = this.stopEpoch
    const runAddress = this.lastStartOptions?.runAddress
    if (runAddress !== undefined && !this.sysInjected) {
      try {
        await this.readyAndSys(client, runAddress)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        throw this.fail(message)
      }
      this.programStartedValue = true
    } else if (this.basicRunPendingValue) {
      // The PRG was loaded through the monitor while halted at BASIC READY.
      // RUN makes the BASIC stub SYS into the entry point.
      await client.keyboardFeed('run\n')
      this.resumeEpoch += 1
      await client.run()
      this.basicRunPendingValue = false
      this.programStartedValue = true
    } else {
      this.resumeEpoch += 1
      await client.run()
      this.programStartedValue = true
    }
    // A stop event can arrive in the same socket tick as the resume reply.
    // The stop handler already recorded stopped; do not overwrite it.
    if (this.state !== 'running' && this.stopEpoch === stopEpoch) this.setState('running')
  }

  /**
   * Perform the pending READY+SYS/RUN handshake, wait for the hidden entry
   * checkpoint, consume/delete it, and return the stopped registers at entry.
   */
  async runToEntry(
    timeoutMs = WAIT_FOR_STOP_TIMEOUT_MS
  ): Promise<{ pc: number; registers: ViceRegisterMap }> {
    const client = this.requireClient()
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new Error('Entry timeout must be a positive number of milliseconds.')
    }
    const entry = this.entryCheckpoint
    if (entry === undefined || !this.internalCheckpoints.has(entry)) {
      throw new Error(
        'No hidden entry checkpoint is armed; start the emulator with a breakpointAddr before calling runToEntry.'
      )
    }
    const operation = this.captureEntryOperation(client)
    if (!operation) throw new Error(NO_VICE_SESSION_MESSAGE)
    try {
      const stop = await this.awaitEntryStop(client, timeoutMs, operation)
      if (!this.isEntryIdentityCurrent(operation)) {
        throw new Error(ENTRY_SESSION_CHANGED_MESSAGE)
      }
      await this.deleteEntryForIdentity(operation)
      if (!this.isEntryIdentityCurrent(operation)) {
        throw new Error(ENTRY_SESSION_CHANGED_MESSAGE)
      }
      this.basicRunPendingValue = false
      this.sysInjected = true
      this.programStartedValue = true
      const registers = stop.registers
      if (this.state !== 'stopped') this.setState('stopped', { registers })
      return { pc: stop.pc, registers }
    } catch (error) {
      throw await this.cleanupFailedEntry(operation, error)
    }
  }

  /**
   * Clean up after any failed entry-barrier wait: remove the exact hidden entry
   * checkpoint (and its registry record) created for this attempt, halt the CPU
   * deterministically, restore handshake flags and leave the session usable in
   * stopped state. If stop()/disconnect/start replaced the session while the
   * operation was in flight, leave the new session completely untouched.
   * The original failure is propagated; cleanup failures are surfaced instead
   * of being hidden.
   */
  private async cleanupFailedEntry(operation: EntryOperation, failure: unknown): Promise<Error> {
    const failureError = failure instanceof Error ? failure : new Error(String(failure))
    if (!this.isEntryIdentityCurrent(operation)) return failureError
    const cleanupFailures: string[] = []
    let entryRemoved = false
    try {
      entryRemoved = await this.deleteEntryForIdentity(operation)
    } catch (error) {
      cleanupFailures.push(error instanceof Error ? error.message : String(error))
    }
    if (!this.isEntryIdentityCurrent(operation)) return failureError

    let registers: ViceRegisterMap | undefined
    try {
      // A monitor register read halts VICE deterministically even after a
      // timeout or a client.run() that left the CPU running.
      registers = await operation.client.getRegisters()
    } catch (error) {
      cleanupFailures.push(error instanceof Error ? error.message : String(error))
    }
    if (!this.isEntryIdentityCurrent(operation)) return failureError

    this.programStartedValue = false
    this.sysInjected = operation.flags.sysInjected
    this.basicRunPendingValue = operation.flags.basicRunPending
    this.resumeEpoch += 1
    if (entryRemoved) this.clearStaleEntryStopInfo(operation.entryId)
    this.setState('stopped', { registers: registers ?? this.lastRegisters })

    if (cleanupFailures.length > 0) {
      return new Error(
        `Entry cleanup failed after: ${failureError.message} Cleanup failed: ${cleanupFailures.join('; ')}. Stop the emulator before retrying.`,
        { cause: failureError }
      )
    }
    return failureError
  }

  /**
   * Prepare the entry launch (READY+SYS or BASIC RUN) and wait until the
   * hidden entry checkpoint stops the CPU.
   */
  private async awaitEntryStop(
    client: ViceSessionClient,
    timeoutMs: number,
    operation: EntryOperation
  ): Promise<StopInfo> {
    const entry = operation.entryId
    const deadline = Date.now() + timeoutMs
    const remaining = (): number => {
      const left = deadline - Date.now()
      if (left <= 0) throw new Error(`VICE did not stop within ${timeoutMs} ms.`)
      return left
    }
    const ensureCurrent = (): void => {
      if (!this.isEntryIdentityCurrent(operation)) {
        throw new Error(ENTRY_SESSION_CHANGED_MESSAGE)
      }
    }
    const runAddress = this.lastStartOptions?.runAddress
    if (runAddress !== undefined && !this.sysInjected) {
      await this.waitForBasicReady(client)
      ensureCurrent()
      await client.keyboardFeed(`sys ${runAddress}\n`)
      ensureCurrent()
      this.sysInjected = true
    } else if (this.basicRunPendingValue) {
      await client.keyboardFeed('run\n')
      ensureCurrent()
      this.basicRunPendingValue = false
    }

    let launched = false
    for (;;) {
      ensureCurrent()
      const controller = new AbortController()
      const wait = this.waitForStop(remaining(), controller.signal)
      // A timeout/abort may reject wait while client.run() is still pending.
      // Attach a handler immediately so that rejection is never unhandled; the
      // later await still observes and propagates the original rejection.
      void wait.catch(() => undefined)
      if (!launched) {
        launched = true
        this.resumeEpoch += 1
        try {
          await client.run()
        } catch (error) {
          controller.abort()
          throw error
        }
        if (!this.isEntryIdentityCurrent(operation)) {
          controller.abort()
          throw new Error(ENTRY_SESSION_CHANGED_MESSAGE)
        }
      }
      const stop = await wait
      ensureCurrent()
      if (stop.checkpoint === entry) return stop
      if (stop.checkpoint === undefined) {
        if (Date.now() >= deadline) throw new Error(`VICE did not stop within ${timeoutMs} ms.`)
        continue
      }
      throw new Error(
        `The emulator stopped at checkpoint ${stop.checkpoint} before reaching the program entry.`
      )
    }
  }

  /**
   * Resume a halted CPU without the READY poll, `SYS` injection or BASIC `RUN`
   * keyboard feed. Hot reload uses this so resuming a Build & Debug session
   * cannot type into the program or time out the READY bootstrap. The hidden
   * entry checkpoint is never injected, waited for, consumed or deleted here.
   */
  async resumeCpu(): Promise<void> {
    const client = this.requireClient()
    const stopEpoch = this.stopEpoch
    this.resumeEpoch += 1
    await client.run()
    // A stop event can arrive in the same socket tick as the resume reply.
    if (this.state !== 'running' && this.stopEpoch === stopEpoch) this.setState('running')
  }

  /**
   * Halt a running emulator without closing its monitor client. A register read
   * is a normal monitor command, so it both halts the CPU and supplies the
   * registers for the stopped state. Already-stopped, idle and error sessions
   * are a no-op.
   */
  async pause(): Promise<void> {
    if (this.state !== 'running') return
    const client = this.requireClient()
    const registers = await this.safeGetRegisters(client)
    if (this.client !== client) return
    this.setState('stopped', { registers: registers ?? this.lastRegisters })
  }

  /** Step one instruction; monitor semantics leave the emulator paused. */
  async step(): Promise<void> {
    const client = this.requireClient()
    const stopEpoch = this.stopEpoch
    await client.advanceInstructions(1)
    const registers = await this.safeGetRegisters(client)
    // The 0x71 reply and its 0x62 stop event can share a socket tick. If
    // handleStop() already applied that stop, emitting here would duplicate it.
    if (this.stopEpoch === stopEpoch) {
      this.setState('stopped', { registers: registers ?? this.lastRegisters })
    }
  }

  /**
   * Step over the current instruction.
   *
   * Uses ADVANCE_INSTRUCTIONS (0x71) with SO=1 and IC=1 rather than
   * EXECUTE_UNTIL_RETURN (0x73). On VICE 3.9 the latter answers immediately and
   * never traps at the return address of a JSR, so the caller would halt the
   * CPU at an arbitrary point (review finding B1).
   *
   * The 0x71 response is immediate; the real stop is the asynchronous `stopped`
   * event. Wait for it with a bounded timeout. If it never arrives, halt the CPU
   * with a register read before reporting, so the UI is never told "stopped"
   * while execution continues.
   */
  async stepOver(): Promise<void> {
    const client = this.requireClient()
    if (this.state !== 'stopped') {
      throw new Error(STEP_OVER_NOT_STOPPED_MESSAGE)
    }

    let timer: NodeJS.Timeout | undefined
    let onStopped: ((event: { registers?: ViceRegisterMap }) => void) | undefined
    const stopped = new Promise<ViceRegisterMap | undefined>((resolve, reject) => {
      onStopped = (event): void => resolve(event.registers)
      timer = setTimeout(() => reject(new Error(STEP_OVER_TIMEOUT_MESSAGE)), STEP_OVER_TIMEOUT_MS)
      client.once('stopped', onStopped)
    })
    const cancelWait = (): void => {
      if (timer !== undefined) clearTimeout(timer)
      if (onStopped) client.removeListener('stopped', onStopped)
    }

    try {
      await client.advanceInstructions(1, { stepOver: true })
    } catch (error) {
      cancelWait()
      throw error
    }

    try {
      await stopped
    } catch (error) {
      cancelWait()
      // Every monitor command halts the CPU; a register read is the
      // deterministic stop when the expected event never arrived. That read
      // can emit its own stop event, so suppress it and broadcast only the
      // explicit error state below.
      this.quietStops += 1
      try {
        const halted = this.client === client ? await this.safeGetRegisters(client) : undefined
        if (this.client === client) {
          this.setState('stopped', {
            registers: halted ?? this.lastRegisters,
            error: STEP_OVER_TIMEOUT_MESSAGE
          })
        }
      } finally {
        this.quietStops -= 1
      }
      throw error
    }

    cancelWait()
    // The client emits the 0x31 register snapshot immediately before the stop
    // event, so handleStop() has already applied fresh registers and the
    // stopped state. Do not emit a second stopped state for the same step.
    if (this.client !== client) return
  }

  /**
   * Resolve on the next logical stop. Stop metadata is paired with every
   * checkpoint-info frame FIFO by the client and attributed centrally, so a
   * waiter observes the same StopInfo broadcast on VICE_SESSION_EVENT.
   */
  async waitForStop(
    timeoutMs = WAIT_FOR_STOP_TIMEOUT_MS,
    signal?: AbortSignal,
    options: { requireCheckpoint?: boolean } = {}
  ): Promise<StopInfo> {
    const client = this.requireClient()
    if (signal?.aborted) throw new Error(WAIT_FOR_STOP_CANCELLED_MESSAGE)
    const requireCheckpoint = options.requireCheckpoint === true

    return new Promise<StopInfo>((resolve, reject) => {
      let settled = false
      const cleanup = (): void => {
        clearTimeout(timer)
        this.removeListener(VICE_STOP_INTERNAL_EVENT, onStop)
        client.removeListener('disconnected', onDisconnected)
        signal?.removeEventListener('abort', onAbort)
      }
      const finish = (info: StopInfo): void => {
        if (settled) return
        // Text-monitor commands can open VICE's monitor traps and emit an
        // unattributed stopped/resumed pair on the binary socket. Callers that
        // wait for a checkpoint must ignore those and keep waiting.
        if (requireCheckpoint && info.checkpoint === undefined) return
        settled = true
        cleanup()
        resolve(info)
      }
      const onStop = (info: StopInfo): void => {
        finish(info)
      }
      const onDisconnected = (event: { reason: string }): void => {
        if (settled) return
        settled = true
        cleanup()
        reject(new Error(`VICE disconnected while waiting for a stop (${event.reason}).`))
      }
      const onAbort = (): void => {
        if (settled) return
        settled = true
        cleanup()
        reject(new Error(WAIT_FOR_STOP_CANCELLED_MESSAGE))
      }
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        cleanup()
        reject(new Error(`VICE did not stop within ${timeoutMs} ms.`))
      }, timeoutMs)

      this.on(VICE_STOP_INTERNAL_EVENT, onStop)
      client.on('disconnected', onDisconnected)
      signal?.addEventListener('abort', onAbort, { once: true })
      // Cover an abort that landed between the early check and listener setup.
      if (signal?.aborted) onAbort()
    })
  }

  /** List the memory banks VICE exposes for the running machine. */
  async banksAvailable(): Promise<Array<{ id: number; name: string }>> {
    return this.requireClient().banksAvailable()
  }

  /** Read an inclusive range through a named VICE memory bank. */
  async readMemoryBank(bank: string, start: number, end: number): Promise<Buffer> {
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 0 ||
      start > 0xffff ||
      end < 0 ||
      end > 0xffff ||
      end < start
    ) {
      throw new Error(
        `Invalid memory range 0x${start.toString(16)}-0x${end.toString(16)}; ` +
          'use addresses 0x0000-0xffff with start <= end.'
      )
    }

    const client = this.requireClient()
    const target = (await client.banksAvailable()).find((entry) => entry.name === bank)
    if (!target) {
      throw new Error(
        `VICE did not report a "${bank}" memory bank. Use a bank name from banksAvailable().`
      )
    }
    return client.memGet(start, end, target.id)
  }

  /** Send a command to the text-monitor sidecar. */
  async textCommand(
    command: string,
    timeoutMs?: number,
    options?: TextCommandOptions
  ): Promise<string> {
    const error = livenessError(
      { live: this.live, hasTextMonitor: this.textAvailable, stopped: this.state === 'stopped' },
      { textMonitor: true }
    )
    if (error) throw new Error(error.message)
    const client = this.textClient
    if (!client) throw new Error(TEXT_MONITOR_UNAVAILABLE_MESSAGE)
    return client.command(command, timeoutMs, options)
  }

  /** Create a v2 checkpoint with explicit flags, operation and memory space. */
  async setCheckpoint(options: CheckpointOptions): Promise<number> {
    return this.requireClient().setCheckpoint(options)
  }

  /**
   * Create a hidden checkpoint owned by a core subsystem. It never appears in
   * the user breakpoint/watchpoint lists and can only be removed through
   * deleteInternalCheckpoint by the same owner.
   */
  async createInternalCheckpoint(
    owner: InternalCheckpointOwner,
    options: CheckpointOptions,
    options2: { rearmable?: boolean; meta?: Record<string, unknown> } = {}
  ): Promise<number> {
    if (!isInternalCheckpointOwner(owner)) {
      throw new Error(
        `Internal checkpoint owner "${String(owner)}" is not valid; use a registered core owner.`
      )
    }
    const client = this.requireClient()
    const id = await client.setCheckpoint(options)
    try {
      this.internalCheckpoints.register({
        id,
        owner,
        options,
        rearmable: options2.rearmable === true,
        meta: options2.meta ?? {}
      })
    } catch (error) {
      await client.deleteCheckpoint(id).catch(() => undefined)
      throw error
    }
    return id
  }

  /**
   * Delete an internal checkpoint only when the registry confirms the caller
   * owns it. Cross-owner and unknown deletions reject before any VICE call.
   */
  async deleteInternalCheckpoint(
    checkpoint: number,
    owner: InternalCheckpointOwner
  ): Promise<void> {
    if (!isInternalCheckpointOwner(owner)) {
      throw new Error(
        `Internal checkpoint owner "${String(owner)}" is not valid; use a registered core owner.`
      )
    }
    const record = this.internalCheckpoints.get(checkpoint)
    if (!record) {
      throw new Error(
        `Internal checkpoint ${checkpoint} is not registered for owner "${owner}"; no VICE checkpoint was deleted.`
      )
    }
    if (record.owner !== owner) {
      throw new Error(
        `Internal checkpoint ${checkpoint} belongs to owner "${record.owner}" and cannot be deleted by "${owner}"; only the owning tool may delete it.`
      )
    }
    const client = this.requireClient()
    const generation = this.generation
    const stateGeneration = this.stateGenerationValue
    try {
      await client.deleteCheckpoint(checkpoint)
    } catch (error) {
      // A checkpoint VICE no longer has is already removed; drop local
      // metadata after ownership validation rather than leaving a stale record.
      if (!isNotExistError(error)) throw error
    }
    if (
      this.client !== client ||
      this.generation !== generation ||
      this.stateGenerationValue !== stateGeneration ||
      this.internalCheckpoints.get(checkpoint) !== record
    ) {
      return
    }
    this.removeInternalCheckpointRecord(record)
  }

  /** Attach a condition expression to a checkpoint. */
  async setCondition(checkpoint: number, expression: string): Promise<void> {
    await this.requireClient().setCondition(checkpoint, expression)
    this.internalCheckpoints.setCondition(checkpoint, expression)
  }

  /** Save a snapshot to the given path. */
  async dumpSnapshot(
    filename: string,
    options?: { saveRoms?: boolean; saveDisks?: boolean }
  ): Promise<void> {
    await this.requireClient().dumpSnapshot(filename, options)
  }

  /** Read the running VICE version and revision. */
  async getViceInfo(): Promise<ViceInfo> {
    return this.requireClient().getViceInfo()
  }

  /**
   * Restore a snapshot and return its program counter. VICE is called before
   * any lifecycle metadata is mutated so a failed UNDUMP leaves the generation,
   * flags, entry checkpoint and emulator state untouched.
   */
  async undumpSnapshot(filename: string): Promise<number> {
    const client = this.requireClient()
    const pc = await client.undumpSnapshot(filename)
    this.bumpStateGeneration()
    this.resumeEpoch += 1
    try {
      await this.deleteEntryCheckpoint(client)
    } catch {
      // UNDUMP supersedes the old checkpoint table; local entry metadata must
      // still be cleared even if VICE already dropped the checkpoint.
      this.clearEntryMetadata()
    }
    this.clearEntryMetadata()
    this.sysInjected = false
    this.basicRunPendingValue = false
    this.basicRunRequired = false
    this.programStartedValue = false
    this.emitEmulatorChange()
    const registers = await this.safeGetRegisters(client)
    this.setState('stopped', { registers: registers ?? this.lastRegisters })
    return pc
  }

  /** Read a live VICE resource. */
  async getResource(name: string): Promise<ViceResource> {
    return this.requireClient().getResource(name)
  }

  /** Write a VICE resource. */
  async setResource(name: string, value: string | number, type?: 0 | 1): Promise<void> {
    await this.requireClient().setResource(name, value, type)
  }

  /**
   * Reset the emulated machine in place. VICE RESET preserves live resource
   * values, so this does not emit an emulator-change event.
   */
  async resetMachine(): Promise<void> {
    const client = this.requireClient()
    this.bumpStateGeneration()
    this.resumeEpoch += 1
    await this.deleteEntryCheckpoint(client)
    await client.reset()
    this.sysInjected = false
    this.basicRunPendingValue = this.basicRunRequired
    this.programStartedValue = false
    const registers = await this.safeGetRegisters(client)
    this.setState('stopped', { registers: registers ?? this.lastRegisters })
  }

  /** Set a joystick port's simulated output (VICE JOYPORT_SET). */
  async setJoyport(port: 1 | 2, value: number): Promise<void> {
    await this.requireClient().setJoyport(port, value)
  }

  /** Set an execution breakpoint at one address and remember its checkpoint. */
  async setBreakpoint(addr: number): Promise<void> {
    const id = await this.addBreakpoint(addr)
    this.checkpoint = id
    const client = this.requireClient()
    const registers = await this.safeGetRegisters(client)
    this.setState('stopped', { registers: registers ?? this.lastRegisters })
  }

  /**
   * Add an execution breakpoint and record it for the debugger panel. Setting
   * the same address twice reuses the existing checkpoint instead of leaving a
   * duplicate list entry.
   */
  async addBreakpoint(addr: number): Promise<number> {
    const client = this.requireClient()
    if (!Number.isInteger(addr) || addr < 0 || addr > 0xffff) {
      throw new Error(`Invalid breakpoint address 0x${addr.toString(16)}; use 0x0000-0xffff.`)
    }

    const existing = this.breakpoints.find((breakpoint) => breakpoint.addr === addr)
    if (existing) {
      this.checkpoint = existing.id
      return existing.id
    }

    const id = await client.setExecBreakpoint(addr, addr)
    this.breakpoints = [...this.breakpoints, { id, addr }]
    this.checkpoint = id
    this.broadcastMetadata()
    return id
  }

  /** Describe current user execution breakpoints for actionable errors. */
  private formatBreakpointList(): string {
    if (this.breakpoints.length === 0) return 'none'
    return this.breakpoints
      .map((breakpoint) => `${breakpoint.id} at ${formatAddress(breakpoint.addr)}`)
      .join(', ')
  }

  private unknownBreakpointMessage(id: number): string {
    return `No breakpoint with checkpoint ${id} exists; current breakpoints: ${this.formatBreakpointList()}.`
  }

  /** Describe current user watchpoints for actionable errors. */
  private formatWatchpointList(): string {
    if (this.watchpoints.length === 0) return 'none'
    return this.watchpoints
      .map(
        (watchpoint) =>
          `${watchpoint.id} ${formatAddress(watchpoint.start)}-${formatAddress(watchpoint.end)} ${watchpoint.kind}`
      )
      .join(', ')
  }

  /** Remove an execution breakpoint by checkpoint number. */
  async removeBreakpoint(id: number): Promise<void> {
    const client = this.requireClient()
    if (!Number.isInteger(id) || id < 0 || id > 0xffffffff) {
      throw new Error(`Invalid checkpoint number ${id}.`)
    }
    if (this.watchpoints.some((watchpoint) => watchpoint.id === id)) {
      throw new Error(
        `Checkpoint ${id} is a memory watchpoint; remove it with the memory_watchpoint tool instead.`
      )
    }
    const internal = this.internalCheckpoints.get(id)
    if (internal) {
      throw new Error(
        `Checkpoint ${id} is an active internal checkpoint (${internal.owner}) and cannot be removed with the breakpoint tool; current breakpoints: ${this.formatBreakpointList()}.`
      )
    }
    if (!this.breakpoints.some((breakpoint) => breakpoint.id === id)) {
      throw new Error(this.unknownBreakpointMessage(id))
    }
    try {
      await client.deleteCheckpoint(id)
    } catch (error) {
      if (!isNotExistError(error)) throw error
      this.breakpoints = this.breakpoints.filter((breakpoint) => breakpoint.id !== id)
      if (this.checkpoint === id) this.checkpoint = undefined
      this.broadcastMetadata()
      throw new Error(this.unknownBreakpointMessage(id), { cause: error })
    }
    this.breakpoints = this.breakpoints.filter((breakpoint) => breakpoint.id !== id)
    if (this.checkpoint === id) this.checkpoint = undefined
    this.broadcastMetadata()
  }

  /** Add a v1 load/store watchpoint and return its checkpoint number. */
  async addWatchpoint(start: number, end: number, kind: ViceWatchpointKind): Promise<number> {
    const group = await this.addWatchpointGroup({ start, end, kind })
    return group.ids[0]
  }

  /**
   * Create one grouped memory watchpoint. `access` is two checkpoints (load and
   * store) sharing a group ID.
   *
   * Checkpoints are always created non-temporarily on the wire: VICE 3.9
   * resumes the CPU as soon as `CHECKPOINT_SET` carries the temporary flag, so
   * a temporary watchpoint could be consumed before `add` returns. Temporary
   * groups keep the requested flag in local metadata and are deleted by
   * `cleanupTemporaryGroup` after their first hit.
   */
  async addWatchpointGroup(options: {
    start: number
    end: number
    kind: ViceWatchpointAction
    condition?: string
    temporary?: boolean
  }): Promise<MemoryWatchpointGroup> {
    return this.createWatchpointGroup(options, true)
  }

  private async createWatchpointGroup(
    options: {
      start: number
      end: number
      kind: ViceWatchpointAction
      condition?: string
      temporary?: boolean
    },
    broadcast: boolean
  ): Promise<MemoryWatchpointGroup> {
    const client = this.requireClient()
    const { start, end, kind } = options
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 0 ||
      start > 0xffff ||
      end < 0 ||
      end > 0xffff
    ) {
      throw new Error('Watchpoint addresses must be integers between 0 and 65535.')
    }
    if (start > end) {
      throw new Error('Watchpoint start must be less than or equal to end.')
    }
    if (kind !== 'read' && kind !== 'write' && kind !== 'access') {
      throw new Error('Watchpoint kind must be read, write or access.')
    }
    const condition = options.condition
    if (condition !== undefined && Buffer.byteLength(condition, 'utf8') > 255) {
      throw new Error(
        `Condition expression is ${Buffer.byteLength(condition, 'utf8')} bytes; ` +
          'VICE accepts at most 255.'
      )
    }

    const temporary = options.temporary === true
    const groupId = `wp-${this.nextWatchpointGroup++}`
    const operations: Array<0x01 | 0x02> =
      kind === 'access' ? [0x01, 0x02] : [kind === 'read' ? 0x01 : 0x02]
    const ids: number[] = []

    try {
      for (const operation of operations) {
        const id = await client.setCheckpoint({ start, end, operation, temporary: false })
        ids.push(id)
        if (condition !== undefined) await client.setCondition(id, condition)
      }
    } catch (error) {
      // VICE has no transaction for a two-checkpoint access group. Delete the
      // checkpoints that already exist so a failure does not leak a half group.
      for (const id of ids) {
        try {
          await client.deleteCheckpoint(id)
        } catch {
          // Best effort: the original failure is the actionable error.
        }
      }
      throw error
    }

    const entries: ViceWatchpoint[] = ids.map((id, index) => ({
      id,
      start,
      end,
      kind: index === 0 ? (kind === 'access' ? 'read' : kind) : 'write',
      groupId,
      ...(condition !== undefined ? { condition } : {}),
      temporary,
      hits: 0
    }))
    const group: MemoryWatchpointGroup = {
      groupId,
      ids: [...ids],
      start,
      end,
      kind,
      ...(condition !== undefined ? { condition } : {}),
      temporary,
      hits: 0
    }

    this.watchpoints = [...this.watchpoints, ...entries]
    this.watchpointGroups = [...this.watchpointGroups, group]
    try {
      if (broadcast) this.broadcastMetadata()
    } catch (error) {
      // A metadata listener throwing must not leave a newly created VICE group
      // behind or disturb previously registered groups. Remove only this
      // group's metadata and verify its VICE checkpoints are deleted.
      this.removeWatchpointGroupMetadata(groupId)
      const failed: number[] = []
      for (const id of ids) {
        try {
          await client.deleteCheckpoint(id)
        } catch {
          failed.push(id)
        }
      }
      if (failed.length > 0) {
        throw new Error(
          `Memory watchpoint creation failed after VICE created the group, and rollback could not delete checkpoint ${failed.join(', ')}; restart the emulator before retrying.`,
          { cause: error }
        )
      }
      throw error
    }
    return { ...group, ids: [...ids] }
  }

  /** Remove a v1 watchpoint by checkpoint number. */
  async removeWatchpoint(id: number): Promise<void> {
    const { failed } = await this.removeWatchpointGroup(id)
    if (failed.length > 0) {
      throw new Error(`VICE failed to delete checkpoint ${failed.join(', ')}.`)
    }
  }

  /**
   * Remove a whole watchpoint group by group ID or any member checkpoint ID.
   * A numeric or synthetic `checkpoint-<number>` ID VICE knows about but the
   * session does not is deleted directly so externally-created watchpoints can
   * still be removed. Every member is attempted; failures are reported instead
   * of being hidden, and local metadata is dropped either way.
   */
  async removeWatchpointGroup(
    id: number | string
  ): Promise<{ removed: number[]; failed: number[] }> {
    const client = this.requireClient()

    if (typeof id === 'string') {
      const synthetic = /^checkpoint-(\d+)$/.exec(id)
      if (synthetic) {
        const checkpoint = Number(synthetic[1])
        if (!Number.isSafeInteger(checkpoint) || checkpoint > 0xffffffff) {
          throw new Error(`Invalid checkpoint number ${synthetic[1]}.`)
        }
        // A synthetic ID usually names a VICE-only checkpoint, but if local
        // metadata still knows it, remove its whole group so siblings do not
        // linger behind stale metadata.
        const localGroup = this.watchpointGroups.find((entry) => entry.ids.includes(checkpoint))
        if (localGroup) return this.deleteWatchpointGroup(client, localGroup)
        if (this.breakpoints.some((breakpoint) => breakpoint.id === checkpoint)) {
          throw new Error(
            `Checkpoint ${checkpoint} is an execution breakpoint; remove it with the breakpoint tool instead.`
          )
        }
        const internal = this.internalCheckpoints.get(checkpoint)
        if (internal) {
          throw new Error(
            `Checkpoint ${checkpoint} is an active internal checkpoint (${internal.owner}) and cannot be removed with the memory_watchpoint tool; current watchpoints: ${this.formatWatchpointList()}.`
          )
        }
        const result = await this.deleteWatchpointCheckpoints([checkpoint], client)
        this.removeWatchpointGroupMetadata(id)
        this.broadcastMetadata()
        return result
      }
      const group = this.watchpointGroups.find((entry) => entry.groupId === id)
      if (!group) throw new Error(`No memory watchpoint matches "${id}".`)
      return this.deleteWatchpointGroup(client, group)
    }

    if (!Number.isInteger(id) || id < 0 || id > 0xffffffff) {
      throw new Error(`Invalid checkpoint number ${id}.`)
    }
    const group = this.watchpointGroups.find((entry) => entry.ids.includes(id))
    if (!group) {
      if (this.breakpoints.some((breakpoint) => breakpoint.id === id)) {
        throw new Error(
          `Checkpoint ${id} is an execution breakpoint; remove it with the breakpoint tool instead.`
        )
      }
      const internal = this.internalCheckpoints.get(id)
      if (internal) {
        throw new Error(
          `Checkpoint ${id} is an active internal checkpoint (${internal.owner}) and cannot be removed with the memory_watchpoint tool; current watchpoints: ${this.formatWatchpointList()}.`
        )
      }
      const result = await this.deleteWatchpointCheckpoints([id], client)
      this.broadcastMetadata()
      return result
    }
    return this.deleteWatchpointGroup(client, group)
  }

  private async deleteWatchpointGroup(
    client: ViceSessionClient,
    group: MemoryWatchpointGroup
  ): Promise<{ removed: number[]; failed: number[] }> {
    const result = await this.deleteWatchpointCheckpoints([...group.ids], client)
    this.removeWatchpointGroupMetadata(group.groupId)
    this.broadcastMetadata()
    return result
  }

  /** Delete every checkpoint, collecting per-checkpoint failures. */
  private async deleteWatchpointCheckpoints(
    ids: readonly number[],
    client: ViceSessionClient = this.requireClient()
  ): Promise<{ removed: number[]; failed: number[] }> {
    const removed: number[] = []
    const failed: number[] = []
    for (const checkpoint of ids) {
      try {
        await client.deleteCheckpoint(checkpoint)
        removed.push(checkpoint)
      } catch {
        failed.push(checkpoint)
      }
    }
    return { removed, failed }
  }

  /**
   * Delete a temporary group after its first hit. Metadata goes away and the
   * list is broadcast immediately; checkpoint deletes are best-effort but every
   * member is attempted, so an access sibling is never left behind because the
   * first delete failed. Concurrent callers share the in-flight cleanup so the
   * control `wait` path can await deletes the hit event already started.
   */
  cleanupTemporaryGroup(groupId: string): Promise<void> {
    const inFlight = this.watchpointCleanup.get(groupId)
    if (inFlight !== undefined) return inFlight
    const group = this.watchpointGroups.find((entry) => entry.groupId === groupId)
    if (!group) return Promise.resolve()

    const ids = [...group.ids]
    this.removeWatchpointGroupMetadata(groupId)
    this.broadcastMetadata()
    const client = this.client

    const cleanup = (async (): Promise<void> => {
      if (!client) return
      await this.deleteWatchpointCheckpoints(ids, client)
    })().finally(() => {
      this.watchpointCleanup.delete(groupId)
    })
    this.watchpointCleanup.set(groupId, cleanup)
    return cleanup
  }

  /** Copies of the grouped watchpoint metadata (Task 16 reuses this). */
  watchpointGroupsSnapshot(): MemoryWatchpointGroup[] {
    return this.watchpointGroups.map((group) => ({ ...group, ids: [...group.ids] }))
  }

  /**
   * Capture the user checkpoints whose VICE IDs a snapshot restore can
   * invalidate. The returned arrays and group ID lists are copies so callers
   * cannot mutate the session's live metadata.
   */
  snapshotKnownCheckpoints(): KnownCheckpointState {
    const internal = this.internalCheckpoints
      .list()
      .filter((record) => record.owner !== 'entry')
      .map((record) => ({
        ...record,
        options: { ...record.options },
        meta: { ...record.meta }
      }))
    return {
      breakpoints: this.breakpoints.map((breakpoint) => ({ ...breakpoint })),
      watchpoints: this.watchpoints.map((watchpoint) => ({ ...watchpoint })),
      groups: this.watchpointGroupsSnapshot(),
      ...(internal.length > 0 ? { internal } : {})
    }
  }

  /**
   * Delete every known user checkpoint before an UNDUMP. Deletes are
   * best-effort: an ID VICE no longer knows must not stop the remaining
   * deletes, and only successful deletions are counted. Local metadata is
   * cleared and broadcast once even when some deletes fail.
   */
  async clearKnownCheckpoints(): Promise<number> {
    const client = this.requireClient()
    const ids = new Set<number>()
    for (const breakpoint of this.breakpoints) ids.add(breakpoint.id)
    for (const watchpoint of this.watchpoints) ids.add(watchpoint.id)
    const internalRecords = this.internalCheckpoints
      .list()
      .filter((record) => record.owner !== 'entry')
    for (const record of internalRecords) ids.add(record.id)

    let removed = 0
    for (const id of ids) {
      try {
        await client.deleteCheckpoint(id)
        removed += 1
      } catch {
        // Already invalid in VICE; the restore still supersedes it.
      }
    }
    for (const record of internalRecords) {
      this.internalCheckpoints.remove(record.id)
      if (this.entryCheckpoint === record.id) this.entryCheckpoint = undefined
    }

    this.clearCheckpointMetadata()
    this.broadcastMetadata()
    return removed
  }

  /**
   * Recreate the checkpoints captured by `snapshotKnownCheckpoints` after an
   * UNDUMP. Groups always get fresh checkpoint IDs. Individual failures are
   * counted rather than thrown so the caller can report exactly what was
   * restored. The CPU is left stopped by the caller.
   */
  async rearmKnownCheckpoints(
    state: KnownCheckpointState,
    options: { rollback?: boolean } = {}
  ): Promise<{ rearmed: number; failed: number }> {
    const client = this.requireClient()
    this.clearCheckpointMetadata()
    let rearmed = 0
    let failed = 0

    for (const breakpoint of state.breakpoints) {
      try {
        const id = await client.setExecBreakpoint(breakpoint.addr, breakpoint.addr)
        this.breakpoints = [...this.breakpoints, { id, addr: breakpoint.addr }]
        this.checkpoint = id
        rearmed += 1
      } catch {
        failed += 1
      }
    }

    for (const group of state.groups) {
      try {
        const created = await this.createWatchpointGroup(
          {
            start: group.start,
            end: group.end,
            kind: group.kind,
            ...(group.condition !== undefined ? { condition: group.condition } : {}),
            temporary: group.temporary
          },
          false
        )
        rearmed += created.ids.length
      } catch {
        // One failed group can invalidate both checkpoints of an access pair.
        failed += group.ids.length
      }
    }

    for (const watchpoint of state.watchpoints) {
      if (watchpoint.groupId !== undefined) continue
      let id: number | undefined
      try {
        id = await client.setCheckpoint({
          start: watchpoint.start,
          end: watchpoint.end,
          operation: watchpoint.kind === 'read' ? 0x01 : 0x02,
          temporary: false
        })
        if (watchpoint.condition !== undefined) {
          await client.setCondition(id, watchpoint.condition)
        }
        this.watchpoints = [
          ...this.watchpoints,
          {
            id,
            start: watchpoint.start,
            end: watchpoint.end,
            kind: watchpoint.kind,
            ...(watchpoint.condition !== undefined ? { condition: watchpoint.condition } : {}),
            // The wire checkpoint is always non-temporary (VICE 3.9 resumes on
            // a temporary CHECKPOINT_SET), but local metadata keeps the requested
            // flag so a restored temporary watchpoint is cleaned up after a hit.
            temporary: watchpoint.temporary === true,
            hits: 0
          }
        ]
        rearmed += 1
      } catch {
        // A condition failure happens after CHECKPOINT_SET succeeded, so delete
        // the orphaned checkpoint instead of leaking it in VICE.
        if (id !== undefined) await client.deleteCheckpoint(id).catch(() => undefined)
        failed += 1
      }
    }

    for (const record of state.internal ?? []) {
      if (record.owner === 'entry') continue
      if (!record.rearmable && options.rollback !== true) continue
      let createdId: number | undefined
      try {
        createdId = await this.createInternalCheckpoint(record.owner, record.options, {
          rearmable: record.rearmable,
          meta: record.meta
        })
        if (record.condition !== undefined) {
          await this.setCondition(createdId, record.condition)
        }
        rearmed += 1
      } catch (error) {
        if (createdId !== undefined) {
          await this.requireClient()
            .deleteCheckpoint(createdId)
            .catch(() => undefined)
          this.internalCheckpoints.remove(createdId)
        }
        const message = error instanceof Error ? error.message : String(error)
        throw new Error(
          `Could not re-arm internal checkpoint owned by "${record.owner}": ${message}`,
          { cause: error }
        )
      }
    }

    this.broadcastMetadata()
    return { rearmed, failed }
  }

  /** Drop every local checkpoint record without touching VICE. */
  private clearCheckpointMetadata(): void {
    this.checkpoint = undefined
    this.breakpoints = []
    this.watchpoints = []
    this.watchpointGroups = []
    this.watchpointCleanup.clear()
  }

  /**
   * List load/store watchpoints, preferring VICE's authoritative checkpoint
   * table and falling back to local metadata when VICE cannot list them.
   * Execution checkpoints are never included.
   */
  async listWatchpoints(): Promise<{
    groups: MemoryWatchpointGroup[]
    watchpoints: MemoryWatchpointInfo[]
  }> {
    let checkpoints: CheckpointInfo[] | undefined
    if (this.client?.listCheckpoints) {
      try {
        checkpoints = await this.client.listCheckpoints()
      } catch {
        checkpoints = undefined
      }
    }
    if (checkpoints === undefined) return this.watchpointsFromMetadata()

    const watchpoints: MemoryWatchpointInfo[] = []
    for (const info of checkpoints) {
      if (this.internalCheckpoints.has(info.number)) continue
      if (info.operation !== 0x01 && info.operation !== 0x02) continue
      const metadata = this.watchpoints.find((entry) => entry.id === info.number)
      watchpoints.push({
        id: info.number,
        groupId: metadata?.groupId ?? `checkpoint-${info.number}`,
        start: info.start,
        end: info.end,
        kind: info.operation === 0x01 ? 'read' : 'write',
        ...(metadata?.condition !== undefined ? { condition: metadata.condition } : {}),
        temporary: metadata?.temporary ?? info.temporary,
        hits: info.hitCount
      })
    }

    return { groups: this.aggregateWatchpointGroups(watchpoints), watchpoints }
  }

  /**
   * Increment local hit metadata for one checkpoint. A temporary group is
   * scheduled for cleanup here, not only by the control wait path, so hits from
   * `run`, timing tools or the desktop Run button also disappear after their
   * first hit.
   */
  recordWatchpointHit(id: number): void {
    const entry = this.watchpoints.find((watchpoint) => watchpoint.id === id)
    if (!entry) return
    entry.hits = (entry.hits ?? 0) + 1
    if (entry.groupId === undefined) return
    const group = this.watchpointGroups.find((candidate) => candidate.groupId === entry.groupId)
    if (group) {
      group.hits += 1
      if (group.temporary) void this.cleanupTemporaryGroup(group.groupId)
    }
  }

  /**
   * Set the program counter through the binary monitor register-write command
   * when available. Hot reload uses this to jump to the newly injected entry
   * point without restarting the machine; avoiding the text monitor also
   * avoids monitor open/close event races after a binary reset.
   */
  async setPc(pc: number): Promise<void> {
    if (!Number.isInteger(pc) || pc < 0 || pc > 0xffff) {
      throw new Error(`Invalid program counter 0x${pc.toString(16)}; use 0x0000-0xffff.`)
    }
    const client = this.requireClient()
    if (typeof client.setRegisters === 'function') {
      await client.setRegisters({ PC: pc })
      return
    }
    await this.textCommand(`r pc=$${pc.toString(16).padStart(4, '0')}`)
  }

  /**
   * Feed text into the emulated keyboard and resume. VICE accepts PETSCII
   * (the client converts ASCII), so normalize Windows line endings first:
   * every monitor command halts the CPU, and this resumes it afterwards.
   */
  async keyboardFeed(text: string): Promise<void> {
    const client = this.requireClient()
    await client.keyboardFeed(text.replace(/\r\n/g, '\n'))
    await client.run()
  }

  /** Read an inclusive memory range; `io` selects live hardware registers. */
  async readMemory(start: number, end: number, io = false): Promise<number[]> {
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 0 ||
      start > 0xffff ||
      end < 0 ||
      end > 0xffff ||
      end < start
    ) {
      throw new Error(
        `Invalid memory range 0x${start.toString(16)}-0x${end.toString(16)}; ` +
          'use addresses 0x0000-0xffff with start <= end.'
      )
    }
    if (end - start + 1 > MEMORY_LIMIT) {
      throw new Error(MEMORY_LIMIT_MESSAGE)
    }

    const client = this.requireClient()
    const bytes = io ? await client.memGetIo(start, end) : await client.memGet(start, end)
    return Array.from(bytes)
  }

  /** Write a byte sequence into main memory. */
  async writeMemory(start: number, bytes: Buffer): Promise<void> {
    const client = this.requireClient()
    await client.memSet(start, bytes)
  }

  /** Read the live CPU registers. */
  async registers(): Promise<Record<string, number>> {
    const client = this.requireClient()
    return client.getRegisters()
  }

  /**
   * Capture the current screen with crop metadata and the sidecar that belongs
   * next to an exported PNG. The raw display header is validated before crop.
   */
  async captureScreenshot(
    options: {
      crop?: CropMode
    } = {}
  ): Promise<CaptureScreenshotResult> {
    const client = this.requireClient()
    const machine = this.lastStartOptions?.machine ?? 'c64'
    const videoStandard: 'PAL' | 'NTSC' =
      this.lastStartOptions?.videoStandard === 'ntsc' ? 'NTSC' : 'PAL'
    const mode = validateCropForMachine(machine, options.crop)
    const display = await client.getDisplay()
    const geometry = resolveDisplayGeometry(machine, videoStandard, {
      debugWidth: display.debugWidth,
      debugHeight: display.debugHeight,
      offsetX: display.offsetX,
      offsetY: display.offsetY,
      innerWidth: display.innerWidth,
      innerHeight: display.innerHeight
    })
    let rsel = true
    if (mode === 'active') {
      const raw = await client.memGetIo(0xd011, 0xd011)
      rsel = ((raw[0] ?? 0) & 0x08) !== 0
    }
    const resolved = resolveCrop({
      machine,
      videoStandard,
      geometry,
      crop: mode,
      rsel
    })
    const { x, y, width, height } = resolved.view
    if (
      x < 0 ||
      y < 0 ||
      width < 1 ||
      height < 1 ||
      x + width > display.debugWidth ||
      y + height > display.debugHeight
    ) {
      throw new Error(
        `Crop view ${x},${y} ${width}x${height} is outside the ${display.debugWidth}x${display.debugHeight} display header.`
      )
    }
    const pixels = Buffer.alloc(width * height)
    for (let row = 0; row < height; row += 1) {
      const sourceStart = (y + row) * display.debugWidth + x
      display.debugPixels.copy(pixels, row * width, sourceStart, sourceStart + width)
    }
    const png = encodePng(width, height, pixels, display.palette)
    const dataUrl = `data:image/png;base64,${png.toString('base64')}`
    this.lastScreenshot = dataUrl
    this.setState(this.state, { screenshot: dataUrl })
    return {
      dataUrl,
      crop: resolved.crop,
      display: geometry,
      sidecar: buildCropSidecar(machine, videoStandard, geometry, resolved)
    }
  }

  /** Capture the current screen as a PNG data URL (default crop per machine). */
  async refreshScreenshot(options: { crop?: CropMode } = {}): Promise<string> {
    return (await this.captureScreenshot(options)).dataUrl
  }

  /**
   * Stop the emulator: best-effort monitor quit, then SIGTERM/SIGKILL for the
   * child. Safe to call from any state, including idle and error.
   */
  async stop(): Promise<void> {
    this.bumpStateGeneration()
    this.generation += 1
    this.resumeEpoch += 1
    this.emitEmulatorChange()
    const client = this.client
    const child = this.child
    this.client = undefined
    this.child = undefined
    this.checkpoint = undefined
    this.breakpoints = []
    this.watchpoints = []
    this.watchpointGroups = []
    this.watchpointCleanup.clear()
    this.internalCheckpoints.clear()
    this.entryCheckpoint = undefined
    this.programStartedValue = false
    this.nextWatchpointGroup = 0
    this.lastScreenshot = undefined
    this.lastStopInfo = undefined
    this.sysInjected = false
    this.basicRunPendingValue = false
    this.basicRunRequired = false
    this.clearRunningBuild()
    this.closeText()

    this.stopping = true
    try {
      if (client) {
        await client.quit().catch(() => undefined)
      }
    } finally {
      this.stopping = false
    }

    if (child) await terminateChild(child)
    this.lastError = undefined
    this.setState('idle')
  }

  /**
   * Wait until the BASIC READY prompt is on screen. The first read runs while
   * the CPU is still halted from the preceding monitor command; only a read
   * that does not find READY resumes the CPU for another poll interval.
   */
  private async waitForBasicReady(client: ViceSessionClient): Promise<void> {
    const deadline = Date.now() + READY_TIMEOUT_MS

    while (Date.now() < deadline) {
      const screen = await client.memGet(READY_SCREEN_START, READY_SCREEN_END)
      if (screen.includes(READY_SCREEN_MARKER)) return
      await client.run()
      await delay(READY_POLL_MS)
    }

    throw new Error(READY_TIMEOUT_MESSAGE)
  }

  /**
   * Record the load address and payload length of the PRG this start will load.
   * The monitor-load path already read the file, so reuse it; every other
   * machine reads the header once, best-effort, before VICE autostarts it.
   */
  private captureStartLayout(prgPath: string | undefined, monitored?: MonitorLoadPrg): void {
    if (!this.lastStartOptions) return

    let loadAddress: number | undefined
    let payloadLength: number | undefined
    if (monitored) {
      loadAddress = monitored.loadAddress
      payloadLength = monitored.data.length
    } else if (prgPath !== undefined) {
      try {
        const prg = this.deps.readPrgFile(prgPath)
        if (prg.length >= 3) {
          loadAddress = prg[0] | (prg[1] << 8)
          payloadLength = prg.length - 2
        }
      } catch {
        // Autostart reports an unreadable PRG itself, but the previous
        // session's layout must not survive into this one.
        this.clearStartLayout()
        return
      }
    }

    if (loadAddress === undefined || payloadLength === undefined) {
      this.clearStartLayout()
      return
    }
    this.lastStartOptions = {
      ...this.lastStartOptions,
      prgLoadAddress: loadAddress,
      prgPayloadLength: payloadLength
    }
  }

  /** Drop a captured layout that no longer describes the program being started. */
  private clearStartLayout(): void {
    if (!this.lastStartOptions) return
    const next = { ...this.lastStartOptions }
    delete next.prgLoadAddress
    delete next.prgPayloadLength
    this.lastStartOptions = next
  }

  /**
   * Read and validate a BASIC PRG for the C64 monitor-load path. Runs before
   * the emulator is spawned so an unreadable, empty, misplaced or
   * 64 KiB-overflowing build fails immediately.
   */
  private readPrgForMonitorLoad(prgPath: string): MonitorLoadPrg {
    let prg: Buffer
    try {
      prg = this.deps.readPrgFile(prgPath)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(
        `Could not read the program to load (${message}). Run Build again, then start the emulator.`,
        { cause: error }
      )
    }

    if (prg.length < 3) {
      throw new Error('The built program is empty. Run Build again, then start the emulator.')
    }

    const loadAddress = prg[0] | (prg[1] << 8)
    const data = prg.subarray(2)
    if (loadAddress !== BASIC_LOAD_ADDRESS) {
      throw new Error(
        `The program loads at ${formatAddress(loadAddress)}, but BASIC debug starts require ` +
          `${formatAddress(BASIC_LOAD_ADDRESS)}. Rebuild the program with the BASIC start ` +
          'address $0801, then start the emulator again.'
      )
    }

    const end = loadAddress + data.length
    if (end > 0xffff) {
      throw new Error(
        `The program at ${formatAddress(loadAddress)} does not fit in 64 KiB of memory. ` +
          'Check the linker layout and build again.'
      )
    }

    return { loadAddress, data, end }
  }

  /**
   * Load a validated PRG through the monitor while BASIC is idle, then leave
   * the CPU halted. The program must fit below BASIC's MEMSIZ ($37/$38), or it
   * would overwrite memory BASIC does not own. BASIC's start-of-variables
   * pointer is moved past the loaded bytes (exactly what LOAD does) so a later
   * RUN cannot let variables overwrite the program. Nothing executes until
   * run() injects RUN.
   */
  private async loadPrgViaMonitor(client: ViceSessionClient, prg: MonitorLoadPrg): Promise<void> {
    const memSizBytes = await client.memGet(BASIC_MEMSIZ, BASIC_MEMSIZ + 1)
    const memSiz = memSizBytes[0] | (memSizBytes[1] << 8)
    if (prg.end > memSiz) {
      throw new Error(
        `The program ends at ${formatAddress(prg.end)}, past the BASIC memory limit ` +
          `${formatAddress(memSiz)} (MEMSIZ). Build a smaller program, then start the emulator again.`
      )
    }

    await client.memSet(prg.loadAddress, prg.data)
    await client.memSet(BASIC_VARTAB, Buffer.from([prg.end & 0xff, (prg.end >> 8) & 0xff]))
  }

  /**
   * Wait for the BASIC READY prompt, then type `SYS <runAddress>` and resume.
   *
   * Every monitor command halts VICE, so each failed poll resumes the CPU,
   * gives the ROM/autostart some time and only then reads screen RAM. A memGet
   * in a tight loop would freeze the boot sequence.
   */
  private async readyAndSys(client: ViceSessionClient, runAddress: number): Promise<void> {
    const deadline = Date.now() + READY_TIMEOUT_MS
    let ready = false

    while (Date.now() < deadline) {
      await client.run()
      await delay(READY_POLL_MS)
      const screen = await client.memGet(READY_SCREEN_START, READY_SCREEN_END)
      if (screen.includes(READY_SCREEN_MARKER)) {
        ready = true
        break
      }
    }

    if (!ready) throw new Error(READY_TIMEOUT_MESSAGE)

    await client.keyboardFeed(`sys ${runAddress}\n`)
    await client.run()
    this.sysInjected = true
  }

  private requireClient(): ViceSessionClient {
    if (!this.client || this.state === 'idle' || this.state === 'error') {
      throw new Error(NO_VICE_SESSION_MESSAGE)
    }
    return this.client
  }

  private attachClient(client: ViceSessionClient): void {
    let pending: PendingStopContext | undefined
    const schedule = (): void => {
      const context = pending
      if (!context || context.scheduled) return
      context.scheduled = true
      queueMicrotask(() => {
        if (pending === context) pending = undefined
        if (!context.cancelled) void this.finalizeStop(client, context)
      })
    }
    const ensureContext = (): PendingStopContext => {
      if (!pending) {
        pending = {
          hits: [],
          generation: this.stateGenerationValue,
          resumeEpoch: this.resumeEpoch,
          stopEpoch: ++this.stopEpoch,
          scheduled: false,
          cancelled: false
        }
      }
      return pending
    }
    client.on('stopped', (event: { registers?: ViceRegisterMap }) => {
      if (this.client !== client) return
      const context = ensureContext()
      if (event.registers && Object.keys(event.registers).length > 0) {
        context.registers = event.registers
      }
      schedule()
    })
    client.on('breakpointHit', (event: { checkpoint: number; pc?: number }) => {
      if (this.client !== client) return
      const context = ensureContext()
      context.hits.push(event.checkpoint)
      // Hit counts are metadata for list/wait and must be recorded even when
      // the companion stopped event already produced the UI state.
      this.recordWatchpointHit(event.checkpoint)
      schedule()
    })
    client.on('resumed', () => {
      if (this.client !== client) return
      // A RESUMED frame cancels any stop metadata queued for the same monitor
      // trap cycle (EXIT/RESUMED/new commands clear pending metadata).
      if (pending) {
        pending.cancelled = true
        pending = undefined
      }
      if (this.state !== 'running') this.setState('running')
    })
    client.on('disconnected', (event: { reason: string }) => {
      void this.handleDisconnected(client, event.reason)
    })
  }

  /** Attribute one logical stop and broadcast it with additive stopInfo. */
  private buildStopInfo(registers: ViceRegisterMap, checkpoint?: number): StopInfo {
    let checkpointKind: StopInfo['checkpointKind']
    let source: StopInfo['source']
    let cause: StopInfo['cause']
    if (checkpoint !== undefined) {
      cause = 'checkpoint'
      const internal = this.internalCheckpoints.get(checkpoint)
      if (internal) {
        if (internal.owner === 'entry') {
          checkpointKind = 'entry'
          source = 'entry'
        } else {
          checkpointKind = 'internal'
          source = 'target-checkpoint'
        }
      } else if (this.watchpoints.some((watchpoint) => watchpoint.id === checkpoint)) {
        checkpointKind = 'watchpoint'
        source = 'watchpoint'
      } else if (this.breakpoints.some((breakpoint) => breakpoint.id === checkpoint)) {
        checkpointKind = 'user-exec'
        source = 'user-checkpoint'
      } else {
        checkpointKind = 'foreign'
        source = 'foreign'
      }
    } else {
      checkpointKind = 'monitor-halt'
      cause = 'halt'
      source = 'monitor-halt'
    }
    return {
      seq: ++this.stopSeq,
      pc: registers.PC ?? 0,
      registers,
      ...(checkpoint !== undefined ? { checkpoint } : {}),
      checkpointKind,
      cause,
      source
    }
  }

  /**
   * Apply a stop after the client has delivered its companion checkpoint-info
   * frames. Stale stops from an earlier lifecycle generation are discarded.
   */
  private async finalizeStop(
    client: ViceSessionClient,
    context: PendingStopContext
  ): Promise<void> {
    if (context.cancelled) return
    if (this.client !== client) return
    if (this.stateGenerationValue !== context.generation) return
    if (this.resumeEpoch !== context.resumeEpoch) return
    let registers =
      context.registers && Object.keys(context.registers).length > 0 ? context.registers : undefined
    if (!registers) {
      registers = await this.safeGetRegisters(client)
      if (this.client !== client) return
      if (this.stateGenerationValue !== context.generation) return
      if (this.resumeEpoch !== context.resumeEpoch) return
      if (!registers || Object.keys(registers).length === 0) registers = this.lastRegisters
    }
    if (this.quietStops > 0) return
    const info = this.buildStopInfo(registers ?? {}, context.hits[0])
    this.lastStopInfo = info
    this.setState('stopped', {
      registers: registers ?? undefined,
      stopInfo: info
    })
    // Resolve stop waiters on the next turn, matching VICE's asynchronous
    // event cadence so text-monitor reads issued after a stop remain aligned.
    setImmediate(() => {
      if (this.client !== client) return
      if (this.stateGenerationValue !== context.generation) return
      if (this.resumeEpoch !== context.resumeEpoch) return
      this.emit(VICE_STOP_INTERNAL_EVENT, info)
    })
  }

  private async handleDisconnected(client: ViceSessionClient, reason: string): Promise<void> {
    if (this.client !== client) return
    if (this.stopping) return

    this.bumpStateGeneration()
    this.resumeEpoch += 1
    const child = this.child
    this.client = undefined
    this.child = undefined
    this.checkpoint = undefined
    this.breakpoints = []
    this.watchpoints = []
    this.watchpointGroups = []
    this.watchpointCleanup.clear()
    this.internalCheckpoints.clear()
    this.entryCheckpoint = undefined
    this.programStartedValue = false
    this.nextWatchpointGroup = 0
    this.sysInjected = false
    this.basicRunPendingValue = false
    this.basicRunRequired = false
    this.clearRunningBuild()
    this.closeText()
    this.emitEmulatorChange()
    if (child) await terminateChild(child)

    // Keep the UI in a stopped state (Review Focus #5) but tell the user what
    // happened. With no client, a later start() spawns a fresh emulator.
    this.setState('stopped', {
      error: `VICE disconnected (${reason}). Start the emulator again.`
    })
  }

  private async safeGetRegisters(client: ViceSessionClient): Promise<ViceRegisterMap | undefined> {
    try {
      const registers = await client.getRegisters()
      return registers
    } catch {
      return undefined
    }
  }

  private closeText(): void {
    const text = this.text
    this.text = undefined
    this.textReady = false
    if (text) text.close()
  }

  private async cleanup(
    client: ViceSessionClient | undefined,
    child: ChildProcess | undefined,
    quit: boolean
  ): Promise<void> {
    if (quit) this.closeText()
    this.stopping = true
    try {
      if (quit && client) {
        await client.quit().catch(() => undefined)
      }
    } finally {
      this.stopping = false
    }

    if (child) await terminateChild(child)
    if (this.client === client) this.client = undefined
    if (this.child === child) this.child = undefined
  }

  private fail(message: string): Error {
    this.setState('error', { error: message })
    return new Error(message)
  }

  private emitEmulatorChange(): void {
    this.emit(VICE_EMULATOR_CHANGE_EVENT)
  }

  private setState(
    state: ViceSessionState,
    extra: {
      registers?: ViceRegisterMap
      screenshot?: string
      error?: string
      stopInfo?: StopInfo
    } = {}
  ): void {
    this.state = state
    if (extra.registers) this.lastRegisters = extra.registers
    if (extra.screenshot) this.lastScreenshot = extra.screenshot
    if (extra.error !== undefined) this.lastError = extra.error
    this.broadcast(true, extra.stopInfo)
  }

  /** Local metadata as the same shape VICE's checkpoint list produces. */
  private watchpointsFromMetadata(): {
    groups: MemoryWatchpointGroup[]
    watchpoints: MemoryWatchpointInfo[]
  } {
    const watchpoints: MemoryWatchpointInfo[] = this.watchpoints.map((watchpoint) => ({
      id: watchpoint.id,
      groupId: watchpoint.groupId ?? `checkpoint-${watchpoint.id}`,
      start: watchpoint.start,
      end: watchpoint.end,
      kind: watchpoint.kind,
      ...(watchpoint.condition !== undefined ? { condition: watchpoint.condition } : {}),
      temporary: watchpoint.temporary === true,
      hits: watchpoint.hits ?? 0
    }))
    return { groups: this.aggregateWatchpointGroups(watchpoints), watchpoints }
  }

  /** Collapse checkpoint-level metadata into the groups an add created. */
  private aggregateWatchpointGroups(watchpoints: MemoryWatchpointInfo[]): MemoryWatchpointGroup[] {
    const groupOrder: string[] = []
    const membersByGroup = new Map<string, MemoryWatchpointInfo[]>()
    for (const watchpoint of watchpoints) {
      let members = membersByGroup.get(watchpoint.groupId)
      if (!members) {
        members = []
        membersByGroup.set(watchpoint.groupId, members)
        groupOrder.push(watchpoint.groupId)
      }
      members.push(watchpoint)
    }

    return groupOrder.map((groupId) => {
      const members = membersByGroup.get(groupId) ?? []
      const metadata = this.watchpointGroups.find((group) => group.groupId === groupId)
      const kinds = new Set(members.map((member) => member.kind))
      const kind: ViceWatchpointAction =
        metadata?.kind === 'access' || (kinds.has('read') && kinds.has('write'))
          ? 'access'
          : kinds.has('write')
            ? 'write'
            : 'read'
      const condition =
        metadata?.condition ?? members.find((member) => member.condition !== undefined)?.condition

      return {
        groupId,
        ids: members.map((member) => member.id),
        start: Math.min(...members.map((member) => member.start)),
        end: Math.max(...members.map((member) => member.end)),
        kind,
        ...(condition !== undefined ? { condition } : {}),
        temporary: metadata?.temporary ?? members.every((member) => member.temporary),
        hits: members.reduce((sum, member) => sum + member.hits, 0)
      }
    })
  }

  /** Remove local metadata only; returns whether anything changed. */
  private removeWatchpointGroupMetadata(groupId: string): boolean {
    const hadWatchpoints = this.watchpoints.some((entry) => entry.groupId === groupId)
    const hadGroup = this.watchpointGroups.some((entry) => entry.groupId === groupId)
    this.watchpoints = this.watchpoints.filter((entry) => entry.groupId !== groupId)
    this.watchpointGroups = this.watchpointGroups.filter((entry) => entry.groupId !== groupId)
    return hadWatchpoints || hadGroup
  }

  /**
   * Broadcast a list-only change. The state did not change, so this payload
   * deliberately omits registers and the screenshot: clients still receive
   * the updated breakpoint/watchpoint lists without refetching debugger memory
   * for an unchanged stop.
   */
  private broadcastMetadata(): void {
    this.broadcast(false)
  }

  private broadcast(includeDetails: boolean, stopInfo?: StopInfo): void {
    const payload: ViceStateEvent = {
      state: this.state,
      breakpoints: this.breakpoints.map((breakpoint) => ({ ...breakpoint })),
      watchpoints: this.watchpoints.map((watchpoint) => ({ ...watchpoint }))
    }
    if (includeDetails) {
      if (this.lastRegisters) payload.registers = this.lastRegisters
      if (this.lastScreenshot) payload.screenshot = this.lastScreenshot
    }
    if (this.lastError) payload.error = this.lastError
    if (stopInfo !== undefined) payload.stopInfo = stopInfo
    this.emit(VICE_SESSION_EVENT, payload)
  }
}
