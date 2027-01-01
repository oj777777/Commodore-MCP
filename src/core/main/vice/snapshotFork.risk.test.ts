// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import type { ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { connect as connectPort } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, test } from 'vitest'
import { requireViceWhenDemanded } from '../../tests/helpers/viceCapability'
import { withViceLock } from '../../tests/helpers/viceLock'
import { normaliseRegisters } from '../../shared/registers'
import type { BuildIdentity } from '../../shared/types'
import { computeBuildIdentity } from '../build/identity'
import { ArtifactStore } from './artifacts'
import { storeBuild } from './buildStore'
import {
  abortCause,
  createWallDeadline,
  isRunAbortedError,
  raceAbort,
  RunAbortedError,
  type WallDeadline
} from './cancellation'
import { ViceClient } from './client'
import { ViceControl } from './control'
import type { ReportManifestCore } from './reportManifest'
import type { ExpandedReplayEvent } from './replayEvents'
import { viceDataDir } from './roms'
import {
  applyTrialInput,
  compareWorkerState,
  copyVerifiedSnapshotForWorkers,
  createReportProgressWriter,
  releaseAllInputs
} from './scalePrimitives'
import { ViceSession, type ViceSessionStartOptions } from './session'
import {
  DEFAULT_HIDDEN_STATE_REUSE_DETERMINISTIC,
  HIDDEN_STATE_REUSE_FALLBACK_LABEL
} from './snapshotFork'
import { prepareSnapshot, restorePreparedSnapshot, type PreparedSnapshot } from './snapshot'
import { spawnVice } from './spawn'

const hasRealVice = await requireViceWhenDemanded()

const FIXTURE_DIR = join(process.cwd(), 'tests', 'fixtures', 'v4')
const FIXTURE_JSON_PATH = join(FIXTURE_DIR, 'snapshot-fork-risk.json')
const FIXTURE_ASM_PATH = join(FIXTURE_DIR, 'snapshot-fork-risk.asm')
const FIXTURE_PRG_PATH = join(FIXTURE_DIR, 'snapshot-fork-risk.prg')

const ENTRY = 0x0810
const BOUNDARY_LINE = 250
const LABEL_MAP = {
  entry: ENTRY,
  tick: 0xc000,
  joy2: 0xc010,
  joy1: 0xc011
}
const JOY_FIRE_EVENTS: ExpandedReplayEvent[] = [
  {
    frame: 0,
    sequence: 1,
    type: 'joystick',
    port: 2,
    action: 'set',
    mask: 0x10,
    expandedIndex: 0,
    repeatIndex: 0
  }
]

interface RiskFixtureJson {
  schemaVersion: number
  spike: string
  observationSource: string
  fixture: {
    name: string
    provenance: {
      origin: string
      license: string
      noPacMan: boolean
      sourceFile: string
      prgFile: string
      prgBytes: number
      prgSha256: string
      sourceSha256: string
      buildCommand: string
      entryAddress: number
      boundaryLine: number
      snapshotFrames: number
      trialFrames: number
    }
    labels: Record<string, string>
    programSummary: string
  }
  workerReuse: {
    verdict: string
    hiddenStateReuseDeterministic: boolean
    fallback: string
    freshVsReuseRamEqual: boolean
    freshVsReuseRegistersEqual: boolean
    flBit5Masked: boolean
    comparedWith: string
    evidence: string
    hiddenStateEvidence: string
  }
  inputIsolation: {
    verdict: string
    eventsReleasedBetweenTrials: boolean
    heldInputLeakFree: boolean
    evidence: string
  }
  checkpointLifecycle: {
    verdict: string
    ownershipEnforced: boolean
    registryClearedBetweenTrials: boolean
    undumpIncrementsStateGeneration: boolean
    evidence: string
  }
  cleanup: {
    verdict: string
    cancellation: {
      status: string
      workersStopped: boolean
      childrenExited: boolean
      portsClosed: boolean
      tempHomeRemoved: boolean
      workspaceRemoved: boolean
      tempSnapshotLeftovers: number
      partialReportStatus: string
      progressAccurate: boolean
    }
    timeout: {
      status: string
      workersStopped: boolean
      childrenExited: boolean
      portsClosed: boolean
      tempHomeRemoved: boolean
      workspaceRemoved: boolean
      tempSnapshotLeftovers: number
      partialReportStatus: string
      progressAccurate: boolean
    }
    workerFailure: {
      status: string
      actionableError: boolean
      recycledWorker: boolean
      otherTrialCompleted: boolean
      strayChildren: number
      tempSnapshotLeftovers: number
    }
  }
  partialReport: {
    writer: string
    progressShapeAccurate: boolean
    reportManifestAccurate: boolean
    evidence: string
  }
  longScaling: {
    smokeLocation: string
    labels: string[]
    note: string
  }
  goNoGo: {
    go: string[]
    noGo: string[]
    fallback: string
  }
}

const fixture = JSON.parse(readFileSync(FIXTURE_JSON_PATH, 'utf8')) as RiskFixtureJson

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function listSnapshotTempDirs(): string[] {
  try {
    return readdirSync(tmpdir())
      .filter((name) => name.startsWith('commodore-snapshot-'))
      .sort()
  } catch {
    return []
  }
}

interface RiskSpawnRecord {
  child: ChildProcess
  pid: number
  port: number
}

interface RiskWorker {
  session: ViceSession
  control: ViceControl
  spawned: RiskSpawnRecord[]
  ports: number[]
  stopped: boolean
  client?: ViceClient
  wavPath?: string
}

interface RiskHarness {
  root: string
  homeRoot: string
  childEnv: NodeJS.ProcessEnv
  projectDir: string
  store: ArtifactStore
  identity: BuildIdentity
  prgPath: string
  snapshotPath: string
  prepared: PreparedSnapshot
  workspace: string
  workerCopy: { path: string; sha256: string; bytes: number; cleanup(): void }
  workerPrepared: PreparedSnapshot
  spawned: RiskSpawnRecord[]
  workers: RiskWorker[]
  dispose(): Promise<void>
}

interface CapturedState {
  ram: Uint8Array
  registers: Record<string, number>
}

interface RiskTrialSpec {
  id: string
  frames: number
  boundaryLine?: number
  events?: ExpandedReplayEvent[]
}

interface RiskTrialOutcome {
  id: string
  status: 'completed' | 'failed' | 'timeout' | 'cancelled'
  ok: boolean
  framesAdvanced: number
  inputEventsApplied: number
  needsRecycle: boolean
  error?: { kind: string; message: string }
}

interface RiskTrialOptions {
  signal: AbortSignal
  deadline: WallDeadline
  onStarted?: () => void | Promise<void>
  onInputApplied?: () => void | Promise<void>
  onFrameAdvance?: (frameIndex: number) => void | Promise<void>
  onCleanupWarning?: (message: string) => void
}

function createTrackedSession(
  base: Pick<RiskHarness, 'childEnv' | 'store' | 'spawned'>,
  onClient?: (client: ViceClient) => void
): { session: ViceSession; spawned: RiskSpawnRecord[] } {
  const spawned: RiskSpawnRecord[] = []
  const session = new ViceSession({
    spawnVice: async (options) => {
      const result = await spawnVice({ ...options, env: base.childEnv })
      const record: RiskSpawnRecord = {
        child: result.child,
        pid: result.child.pid ?? -1,
        port: result.port
      }
      spawned.push(record)
      base.spawned.push(record)
      return result
    },
    connect: async (options) => {
      const client = await ViceClient.connect(options)
      onClient?.(client)
      return client
    }
  })
  session.setArtifactStore(base.store)
  return { session, spawned }
}

async function createBaseSnapshot(h: RiskHarness): Promise<string> {
  const { session } = createTrackedSession(h)
  try {
    await session.start({
      machine: 'c64',
      prgPath: h.prgPath,
      build: h.identity,
      buildStore: h.store,
      runAddress: ENTRY,
      breakpointAddr: ENTRY,
      headless: true,
      textMonitor: true,
      videoStandard: 'pal',
      model: 'c64',
      sidModel: '6581'
    })
    await session.runToEntry()
    const control = new ViceControl({
      session,
      artifacts: h.store,
      machine: 'c64',
      videoStandard: 'PAL'
    })
    await control.resetEpoch(BOUNDARY_LINE)
    await control.frameAdvance({
      count: 5,
      align: true,
      boundaryLine: BOUNDARY_LINE,
      resume: false,
      timeoutMs: 20_000
    })
    await control.saveSnapshot({ name: 'base', labels: 2 })
  } finally {
    await session.stop().catch(() => undefined)
  }
  return join(h.store.root, 'snapshots', 'base.vsf')
}

async function createRiskHarness(): Promise<RiskHarness> {
  const root = mkdtempSync(join(tmpdir(), 'commodore-snapshot-risk-'))
  let prepared: PreparedSnapshot | undefined
  let workspace: string | undefined
  let workerCopy: { path: string; sha256: string; bytes: number; cleanup(): void } | undefined
  try {
    const homeRoot = join(root, 'home')
    const xdgData = join(homeRoot, '.local', 'share')
    for (const directory of [
      homeRoot,
      xdgData,
      join(homeRoot, '.config'),
      join(homeRoot, '.cache')
    ]) {
      mkdirSync(directory, { recursive: true })
    }
    const hostData = viceDataDir(process.platform, process.env)
    if (hostData && existsSync(hostData)) {
      try {
        symlinkSync(hostData, join(xdgData, 'vice'), 'dir')
      } catch {
        // VICE also searches system data directories; isolation still cleans up.
      }
    }
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: homeRoot,
      USERPROFILE: homeRoot,
      XDG_DATA_HOME: xdgData,
      XDG_CONFIG_HOME: join(homeRoot, '.config'),
      XDG_CACHE_HOME: join(homeRoot, '.cache')
    }
    const projectDir = join(root, 'project')
    mkdirSync(join(projectDir, 'build'), { recursive: true })
    const prg = readFileSync(FIXTURE_PRG_PATH)
    const prgPath = join(projectDir, 'build', 'main.prg')
    writeFileSync(prgPath, prg)
    const store = new ArtifactStore({
      projectDir,
      root: join(root, 'artifacts'),
      projectWrite: false
    })
    const identity = computeBuildIdentity({
      projectDir,
      entryFile: 'snapshot-fork-risk.asm',
      machine: 'c64',
      toolchain: '64tass',
      prg,
      labels: LABEL_MAP,
      entryAddress: ENTRY,
      createdAt: '2026-01-01T00:00:00.000Z',
      serverVersion: '4.0.2'
    })
    const stored = await storeBuild(store, identity, prg, LABEL_MAP)
    const spawned: RiskSpawnRecord[] = []
    const workers: RiskWorker[] = []
    const h = {
      root,
      homeRoot,
      childEnv,
      projectDir,
      store,
      identity,
      prgPath: stored.prgPath,
      spawned,
      workers
    } as RiskHarness
    h.snapshotPath = await createBaseSnapshot(h)
    prepared = await prepareSnapshot({
      name: 'base',
      store,
      expected: { machine: 'c64', videoStandard: 'PAL' }
    })
    workspace = mkdtempSync(join(tmpdir(), 'commodore-snapshot-fork-risk-'))
    workerCopy = await copyVerifiedSnapshotForWorkers(prepared, workspace)
    const workerPrepared: PreparedSnapshot = {
      ...prepared,
      path: workerCopy.path,
      sha256: workerCopy.sha256,
      bytes: workerCopy.bytes,
      cleanup(): void {
        // Worker snapshot copy cleanup is owned by workerCopy.
      }
    }
    h.prepared = prepared
    h.workspace = workspace
    h.workerCopy = workerCopy
    h.workerPrepared = workerPrepared
    h.dispose = async (): Promise<void> => {
      for (const worker of workers) {
        await stopRiskWorker(worker)
      }
      try {
        workerCopy?.cleanup()
      } catch {
        // Best-effort test cleanup.
      }
      try {
        prepared?.cleanup()
      } catch {
        // Best-effort test cleanup.
      }
      try {
        if (workspace !== undefined) rmSync(workspace, { recursive: true, force: true })
      } catch {
        // Best-effort test cleanup.
      }
      try {
        rmSync(root, { recursive: true, force: true })
      } catch {
        // Best-effort test cleanup.
      }
    }
    return h
  } catch (error) {
    try {
      workerCopy?.cleanup()
    } catch {
      // Best-effort failure cleanup.
    }
    try {
      prepared?.cleanup()
    } catch {
      // Best-effort failure cleanup.
    }
    try {
      if (workspace !== undefined) rmSync(workspace, { recursive: true, force: true })
    } catch {
      // Best-effort failure cleanup.
    }
    rmSync(root, { recursive: true, force: true })
    throw error
  }
}

async function startRiskWorker(
  h: RiskHarness,
  options: { warp?: boolean; wavPath?: string } = {}
): Promise<RiskWorker> {
  let capturedClient: ViceClient | undefined
  const { session, spawned } = createTrackedSession(h, (client) => {
    capturedClient = client
  })
  const startOptions: ViceSessionStartOptions = {
    machine: 'c64',
    headless: true,
    textMonitor: true,
    videoStandard: 'pal',
    model: 'c64',
    sidModel: '6581',
    warp: options.warp ?? false,
    ...(options.wavPath !== undefined ? { soundDevice: 'wav', soundArg: options.wavPath } : {})
  }
  try {
    await session.start(startOptions)
  } catch (error) {
    await session.stop().catch(() => undefined)
    throw error
  }
  const control = new ViceControl({
    session,
    artifacts: h.store,
    machine: 'c64',
    videoStandard: 'PAL'
  })
  const worker: RiskWorker = {
    session,
    control,
    spawned,
    ports: spawned.map((record) => record.port),
    stopped: false,
    ...(capturedClient !== undefined ? { client: capturedClient } : {}),
    ...(options.wavPath !== undefined ? { wavPath: options.wavPath } : {})
  }
  h.workers.push(worker)
  return worker
}

async function withTimeout<T>(
  label: string,
  operation: () => Promise<T>,
  timeoutMs = 2000
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      operation(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} timed out after ${timeoutMs} ms.`)),
          timeoutMs
        )
      })
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function stopRiskWorker(worker: RiskWorker): Promise<void> {
  if (worker.stopped) return
  try {
    await withTimeout('release held inputs', () => releaseAllInputs(worker.control))
  } catch {
    // Cleanup continues so a failed worker is still stopped.
  }
  try {
    await withTimeout('clear checkpoints', () => worker.session.clearKnownCheckpoints())
  } catch {
    // A disconnected worker may no longer have a client.
  }
  try {
    await withTimeout('stop worker', () => worker.session.stop(), 5000)
  } catch {
    // Best-effort worker stop; child tracking assertions catch leaks.
  }
  worker.stopped = true
}

function settleOperations(active: Set<Promise<void>>, graceMs: number): Promise<boolean> {
  if (active.size === 0) return Promise.resolve(true)
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    Promise.all([...active]).then(() => true),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), graceMs)
      if (typeof timer.unref === 'function') timer.unref()
    })
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

async function applyRiskTrialInputs(
  worker: RiskWorker,
  spec: RiskTrialSpec,
  options: RiskTrialOptions,
  bounded: <T>(label: string, operation: () => Promise<T>) => Promise<T>
): Promise<number> {
  let applied = 0
  for (const frame of spec.events === undefined ? [] : [0]) {
    const events = spec.events?.filter((event) => event.frame === frame) ?? []
    if (events.length === 0) continue
    applied += await bounded('applying input events', () =>
      applyTrialInput(worker.control, events, frame, options.signal, options.deadline)
    )
    await options.onInputApplied?.()
  }
  return applied
}

async function runRiskTrial(
  worker: RiskWorker,
  prepared: PreparedSnapshot,
  spec: RiskTrialSpec,
  options: RiskTrialOptions
): Promise<RiskTrialOutcome> {
  const boundaryLine = spec.boundaryLine ?? BOUNDARY_LINE
  const outcome: RiskTrialOutcome = {
    id: spec.id,
    status: 'completed',
    ok: true,
    framesAdvanced: 0,
    inputEventsApplied: 0,
    needsRecycle: false
  }
  const activeOperations = new Set<Promise<void>>()
  const bounded = async <T>(label: string, operation: () => Promise<T>): Promise<T> => {
    const cause = abortCause(options.signal, options.deadline)
    if (cause !== null) {
      throw new RunAbortedError(cause, `risk ${label}`)
    }
    const promise = operation()
    let tracked: Promise<void> = Promise.resolve()
    tracked = promise.then(
      () => {
        activeOperations.delete(tracked)
      },
      () => {
        activeOperations.delete(tracked)
      }
    )
    activeOperations.add(tracked)
    promise.catch(() => undefined)
    return await raceAbort(promise, options.signal, options.deadline, `risk ${label}`)
  }

  try {
    await bounded('releasing held inputs', () => releaseAllInputs(worker.control))
    await bounded('restoring snapshot', async () => {
      if (typeof worker.control.restorePreparedSnapshot === 'function') {
        await worker.control.restorePreparedSnapshot(prepared)
        return
      }
      await restorePreparedSnapshot(worker.session, worker.control, prepared)
    })
    await bounded('resetting epoch', () => worker.control.resetEpoch(boundaryLine))
    const aligned = await bounded('aligning to boundary', () =>
      worker.control.frameAdvance({
        count: 0,
        align: true,
        boundaryLine,
        resume: false,
        timeoutMs: 10_000,
        signal: options.signal
      })
    )
    if (!aligned.completed) {
      throw new Error(`Foreign stop while aligning trial "${spec.id}".`)
    }
    await options.onStarted?.()
    outcome.inputEventsApplied = await applyRiskTrialInputs(worker, spec, options, bounded)
    for (let frame = 0; frame < spec.frames; frame += 1) {
      await options.onFrameAdvance?.(frame)
      const advanced = await bounded(`advancing frame ${frame + 1}`, () =>
        worker.control.frameAdvance({
          count: 1,
          align: false,
          boundaryLine,
          resume: false,
          timeoutMs: 10_000,
          signal: options.signal
        })
      )
      if (!advanced.completed) {
        throw new Error(`Foreign stop while advancing trial "${spec.id}" frame ${frame + 1}.`)
      }
      outcome.framesAdvanced += advanced.framesAdvanced
    }
  } catch (error) {
    const cause = isRunAbortedError(error)
      ? error.cause
      : abortCause(options.signal, options.deadline)
    if (cause === 'timeout' || cause === 'cancelled') {
      outcome.status = cause
      outcome.ok = false
      outcome.error = {
        kind: cause,
        message:
          cause === 'timeout'
            ? `Trial "${spec.id}" timed out after its deadline.`
            : `Trial "${spec.id}" was cancelled.`
      }
    } else {
      outcome.status = 'failed'
      outcome.ok = false
      outcome.needsRecycle = true
      outcome.error = {
        kind: 'worker-error',
        message: `Worker error while running trial "${spec.id}": ${errorMessage(error)}`
      }
    }
  } finally {
    const settled = await settleOperations(activeOperations, 300)
    if (!settled) {
      options.onCleanupWarning?.(
        `Trial "${spec.id}" still had an in-flight VICE command when cleanup started.`
      )
    }
    try {
      await withTimeout('release trial inputs', () => releaseAllInputs(worker.control), 3000)
    } catch (error) {
      const message = `Could not release trial "${spec.id}" inputs: ${errorMessage(error)}`
      options.onCleanupWarning?.(message)
      if (outcome.status === 'completed' && outcome.ok) {
        outcome.status = 'failed'
        outcome.ok = false
        outcome.needsRecycle = true
        outcome.error = { kind: 'worker-error', message }
      }
    }
  }
  return outcome
}

async function captureWorkerState(session: ViceSession): Promise<CapturedState> {
  const ram = Buffer.alloc(0x10000)
  for (let base = 0; base <= 0xffff; base += 0x1000) {
    const end = Math.min(0xffff, base + 0x0fff)
    const chunk = await session.readMemory(base, end)
    for (let index = 0; index < chunk.length; index += 1) {
      ram[base + index] = chunk[index] ?? 0
    }
  }
  const registers = normaliseRegisters(await session.registers())
  return {
    ram: Uint8Array.from(ram),
    registers: {
      PC: registers.pc,
      A: registers.a,
      X: registers.x,
      Y: registers.y,
      SP: registers.sp,
      FL: registers.flags
    }
  }
}

async function readByte(session: ViceSession, address: number): Promise<number> {
  const bytes = await session.readMemory(address, address)
  return bytes[0] ?? 0
}

function readWavData(path: string): { bytes: number; sha256: string } {
  const buffer = readFileSync(path)
  expect(buffer.length).toBeGreaterThan(44)
  expect(buffer.toString('ascii', 0, 4)).toBe('RIFF')
  expect(buffer.toString('ascii', 8, 12)).toBe('WAVE')
  expect(buffer.readUInt32LE(4) + 8).toBe(buffer.length)
  let offset = 12
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4)
    const size = buffer.readUInt32LE(4 + offset)
    const start = offset + 8
    expect(start + size).toBeLessThanOrEqual(buffer.length)
    if (id === 'data') {
      return {
        bytes: size,
        sha256: sha256(buffer.subarray(start, start + size))
      }
    }
    offset = start + size + (size % 2)
  }
  throw new Error(`WAV fixture ${path} has no data chunk.`)
}

async function finishAudioWorker(worker: RiskWorker): Promise<{ bytes: number; sha256: string }> {
  expect(worker.client).toBeDefined()
  expect(worker.wavPath).toBeDefined()
  expect(worker.spawned).toHaveLength(1)
  const spawn = worker.spawned[0] as RiskSpawnRecord
  const exited = new Promise<void>((resolve) => {
    if (spawn.child.exitCode !== null || spawn.child.signalCode !== null) resolve()
    else spawn.child.once('exit', () => resolve())
  })
  // The session's disconnect handler terminates children promptly for normal
  // monitor disconnects. Remove only that listener so QUIT can finalise WAV.
  worker.client!.removeAllListeners('disconnected')
  await worker.client!.quitVice()
  const naturalExit = await Promise.race([exited.then(() => true), delay(5000).then(() => false)])
  expect(naturalExit).toBe(true)
  expect(spawn.child.exitCode).toBe(0)
  expect(spawn.child.signalCode).toBeNull()
  await stopRiskWorker(worker)
  return readWavData(worker.wavPath as string)
}

async function runAudioCase(
  h: RiskHarness,
  name: string,
  reuse: boolean
): Promise<{ wav: { bytes: number; sha256: string }; state: CapturedState; joy2: number }> {
  const wavPath = join(h.root, `${name}.wav`)
  const worker = await startRiskWorker(h, { warp: false, wavPath })
  const warnings: string[] = []
  const run = async (id: string): Promise<void> => {
    const outcome = await runRiskTrial(
      worker,
      h.workerPrepared,
      { id, frames: 3 },
      {
        signal: new AbortController().signal,
        deadline: createWallDeadline(30_000),
        onCleanupWarning: (message) => warnings.push(message)
      }
    )
    expect(outcome, warnings.join('; ')).toMatchObject({
      status: 'completed',
      ok: true,
      framesAdvanced: 3
    })
  }
  if (reuse) {
    await run('audio-a')
    await run('audio-b')
  } else {
    await run('audio-fresh')
  }
  const state = await captureWorkerState(worker.session)
  const joy2 = await readByte(worker.session, 0xc010)
  const wav = await finishAudioWorker(worker)
  return { wav, state, joy2 }
}

async function waitForPidGone(pid: number, timeoutMs = 5000): Promise<boolean> {
  if (pid <= 0) return true
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true
    }
    await delay(25)
  }
  return false
}

async function isPortOpen(port: number, timeoutMs = 300): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connectPort({ host: '127.0.0.1', port })
    let settled = false
    const finish = (open: boolean): void => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(open)
    }
    socket.setTimeout(timeoutMs, () => finish(false))
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

async function assertHarnessCleaned(
  h: RiskHarness,
  beforeTempDirs: string[],
  expectedAbsent: string[] = []
): Promise<void> {
  for (const path of expectedAbsent) {
    expect(existsSync(path), `expected removed: ${path}`).toBe(false)
  }
  expect(existsSync(h.root), 'harness root removed').toBe(false)
  expect(existsSync(h.workspace), 'worker workspace removed').toBe(false)
  expect(existsSync(h.prepared.path), 'prepared snapshot temp removed').toBe(false)
  expect(existsSync(dirname(h.prepared.path)), 'prepared snapshot temp dir removed').toBe(false)
  expect(existsSync(h.workerCopy.path), 'worker snapshot copy removed').toBe(false)
  expect(existsSync(h.homeRoot), 'temp HOME removed').toBe(false)
  for (const record of h.spawned) {
    expect(record.pid).toBeGreaterThan(0)
    expect(await waitForPidGone(record.pid), `stray child pid ${record.pid}`).toBe(true)
    expect(await isPortOpen(record.port), `stray port ${record.port}`).toBe(false)
  }
  const afterTempDirs = listSnapshotTempDirs()
  expect(afterTempDirs.filter((name) => !beforeTempDirs.includes(name))).toEqual([])
}

test('snapshot-fork risk fixture provenance and deterministic verdict are complete', () => {
  const prg = readFileSync(FIXTURE_PRG_PATH)
  const asm = readFileSync(FIXTURE_ASM_PATH)
  expect(fixture.schemaVersion).toBe(1)
  expect(fixture.spike).toBe('docs/spikes/v4-snapshot-fork-risk.md')
  expect(fixture.fixture.provenance.origin).toBe('original')
  expect(fixture.fixture.provenance.license).toBe('GPL-3.0-or-later')
  expect(fixture.fixture.provenance.noPacMan).toBe(true)
  expect(fixture.fixture.provenance.prgBytes).toBe(prg.length)
  expect(fixture.fixture.provenance.prgSha256).toBe(sha256(prg))
  expect(fixture.fixture.provenance.sourceSha256).toBe(sha256(asm))
  expect(fixture.fixture.provenance.entryAddress).toBe(ENTRY)
  expect(fixture.fixture.provenance.boundaryLine).toBe(BOUNDARY_LINE)
  expect(fixture.fixture.labels).toEqual({
    entry: '$0810',
    tick: '$c000',
    joy2: '$c010',
    joy1: '$c011'
  })
  expect(fixture.workerReuse.fallback).toBe(HIDDEN_STATE_REUSE_FALLBACK_LABEL)
  expect(fixture.workerReuse.hiddenStateReuseDeterministic).toBe(
    DEFAULT_HIDDEN_STATE_REUSE_DETERMINISTIC
  )
  expect(fixture.workerReuse.verdict).toBe('GO')
  expect(fixture.workerReuse.comparedWith).toBe('compareWorkerState')
  expect(fixture.workerReuse.freshVsReuseRamEqual).toBe(true)
  expect(fixture.workerReuse.freshVsReuseRegistersEqual).toBe(true)
  expect(fixture.workerReuse.flBit5Masked).toBe(true)
  expect(fixture.goNoGo.fallback).toBe(HIDDEN_STATE_REUSE_FALLBACK_LABEL)
  expect(fixture.goNoGo.go.length).toBeGreaterThan(0)
  const goText = fixture.goNoGo.go.join(' ')
  expect(goText).toContain('6 runRiskTrial invocations (4/4/4/3/3/3 frames)')
  expect(goText).toContain('16-frame cancellation/timeout trials aborted after frame 1')
  expect(goText).toContain('30/5/2-frame worker-failure trials')
  expect(goText).toContain('no SID trace/sample cases in V4A')
  expect(goText).not.toContain('8-worker x 500-trial')
  expect(fixture.goNoGo.noGo.length).toBeGreaterThan(0)
  expect(fixture.cleanup.cancellation.tempSnapshotLeftovers).toBe(0)
  expect(fixture.cleanup.timeout.tempSnapshotLeftovers).toBe(0)
  expect(fixture.cleanup.workerFailure.strayChildren).toBe(0)
  expect(fixture.cleanup.workerFailure.tempSnapshotLeftovers).toBe(0)
  expect(fixture.longScaling.labels).toEqual(['measured', 'projected'])
  expect(fixture.longScaling.note).toContain(
    'Task 23 long smoke is separate from the V4A bounded risk tests'
  )
  expect(fixture.longScaling.note).toContain('RUN_LONG_VICE_TESTS=1')
  expect(fixture.longScaling.note).toContain('8 workers x 500 trials x 5 frames')
})

test.skipIf(!hasRealVice)(
  'bounded real-VICE risk: reuse/fresh hidden-state determinism, input release, checkpoint clearance and temp cleanup',
  async () => {
    await withViceLock('snapshot_fork V4A reuse and hidden-state risk', async () => {
      const beforeTempDirs = listSnapshotTempDirs()
      const prg = readFileSync(FIXTURE_PRG_PATH)
      expect(fixture.fixture.provenance.prgSha256).toBe(sha256(prg))
      expect(fixture.fixture.provenance.sourceSha256).toBe(sha256(readFileSync(FIXTURE_ASM_PATH)))
      let h: RiskHarness | undefined
      try {
        h = await createRiskHarness()
        const reused = await startRiskWorker(h, { warp: false })
        const fresh = await startRiskWorker(h, { warp: false })
        let heldPortsDuringTrial: number[] = []
        const firstTrial = await runRiskTrial(
          reused,
          h.workerPrepared,
          { id: 'reuse-warm', frames: 4, events: JOY_FIRE_EVENTS },
          {
            signal: new AbortController().signal,
            deadline: createWallDeadline(30_000),
            onInputApplied: () => {
              heldPortsDuringTrial = reused.control.heldJoystickPortsInUse()
            }
          }
        )
        expect(firstTrial).toMatchObject({
          status: 'completed',
          ok: true,
          framesAdvanced: 4,
          inputEventsApplied: 1
        })
        expect(heldPortsDuringTrial).toContain(2)
        expect(reused.control.heldJoystickPortsInUse()).toEqual([])
        const heldJoy2 = await readByte(reused.session, 0xc010)
        expect(heldJoy2 & 0x10).toBe(0)
        expect(reused.session.internalCheckpoints.list()).toEqual([])
        expect(reused.session.breakpoints).toEqual([])
        expect(reused.session.watchpoints).toEqual([])
        expect(reused.session.snapshotKnownCheckpoints()).toMatchObject({
          breakpoints: [],
          watchpoints: [],
          groups: []
        })

        const ownedCheckpoint = await reused.session.createInternalCheckpoint(
          'frame',
          {
            start: ENTRY,
            end: ENTRY,
            operation: 0x04,
            stop: true,
            enabled: true,
            temporary: false
          },
          { rearmable: false, meta: { risk: 'v4a' } }
        )
        expect(reused.session.internalCheckpoints.list().map((record) => record.id)).toContain(
          ownedCheckpoint
        )
        await expect(
          reused.session.deleteInternalCheckpoint(ownedCheckpoint, 'replay')
        ).rejects.toThrow(/belongs to owner "frame"/)
        expect(reused.session.internalCheckpoints.list().map((record) => record.id)).toContain(
          ownedCheckpoint
        )

        const generationBefore = reused.session.stateGeneration
        const secondTrial = await runRiskTrial(
          reused,
          h.workerPrepared,
          { id: 'reuse-clean', frames: 4 },
          {
            signal: new AbortController().signal,
            deadline: createWallDeadline(30_000)
          }
        )
        expect(secondTrial).toMatchObject({
          status: 'completed',
          ok: true,
          framesAdvanced: 4,
          inputEventsApplied: 0
        })
        expect(reused.session.stateGeneration).toBeGreaterThan(generationBefore)
        expect(reused.session.internalCheckpoints.list()).toEqual([])
        expect(reused.session.breakpoints).toEqual([])
        expect(reused.session.watchpoints).toEqual([])
        expect(reused.session.snapshotKnownCheckpoints()).toMatchObject({
          breakpoints: [],
          watchpoints: [],
          groups: []
        })
        expect(reused.control.heldJoystickPortsInUse()).toEqual([])
        const idleJoy2 = await readByte(reused.session, 0xc010)
        expect(idleJoy2 & 0x10).not.toBe(0)
        const reuseState = await captureWorkerState(reused.session)

        const freshTrial = await runRiskTrial(
          fresh,
          h.workerPrepared,
          { id: 'fresh-clean', frames: 4 },
          {
            signal: new AbortController().signal,
            deadline: createWallDeadline(30_000)
          }
        )
        expect(freshTrial).toMatchObject({
          status: 'completed',
          ok: true,
          framesAdvanced: 4,
          inputEventsApplied: 0
        })
        const freshJoy2 = await readByte(fresh.session, 0xc010)
        expect(freshJoy2 & 0x10).not.toBe(0)
        const freshState = await captureWorkerState(fresh.session)
        const compared = compareWorkerState(reuseState, freshState)
        expect(compared.ramEqual).toBe(true)
        expect(compared.registerDiffs).toEqual([])
        expect(compared.equal).toBe(true)

        await stopRiskWorker(reused)
        await stopRiskWorker(fresh)

        const audioFresh = await runAudioCase(h, 'audio-fresh', false)
        const audioReuse = await runAudioCase(h, 'audio-reuse', true)
        const audioState = compareWorkerState(audioReuse.state, audioFresh.state)
        const hiddenDeterministic =
          audioFresh.wav.bytes === audioReuse.wav.bytes &&
          audioFresh.wav.sha256 === audioReuse.wav.sha256 &&
          audioState.equal
        process.stdout.write(
          `[v4a-snapshot-fork-risk] ${JSON.stringify({
            reuseVsFresh: compared,
            input: {
              heldPorts: heldPortsDuringTrial,
              releasedAfterTrial: reused.control.heldJoystickPortsInUse(),
              heldJoy2,
              idleJoy2
            },
            checkpoints: {
              ownershipEnforced: true,
              clearedAcrossTrial: true,
              generationAdvanced: true
            },
            hiddenState: {
              freshWav: audioFresh.wav,
              reuseWav: audioReuse.wav,
              state: audioState,
              deterministic: hiddenDeterministic
            }
          })}\n`
        )
        expect(hiddenDeterministic).toBe(true)
        expect(fixture.workerReuse.hiddenStateReuseDeterministic).toBe(true)
        expect(fixture.workerReuse.verdict).toBe('GO')
      } finally {
        await h?.dispose()
      }
      if (h !== undefined) {
        await assertHarnessCleaned(h, beforeTempDirs, [
          join(h.root, 'audio-fresh.wav'),
          join(h.root, 'audio-reuse.wav')
        ])
      }
    })
  },
  300_000
)

test.skipIf(!hasRealVice)(
  'bounded real-VICE risk: forced cancellation and timeout clean workers/temp state and emit accurate partial report/progress',
  async () => {
    await withViceLock('snapshot_fork V4A cancellation and timeout risk', async () => {
      for (const mode of ['cancelled', 'timeout'] as const) {
        const beforeTempDirs = listSnapshotTempDirs()
        let h: RiskHarness | undefined
        try {
          h = await createRiskHarness()
          const worker = await startRiskWorker(h, { warp: false })
          const runId = `v4a-risk-${mode}`
          const manifest: ReportManifestCore = {
            schemaVersion: 1,
            kind: 'snapshot_fork',
            tool: 'snapshot_fork',
            runId,
            title: `V4A snapshot_fork risk ${mode}`,
            createdAt: '2026-12-31T00:00:00.000Z',
            serverVersion: '4.0.2',
            build: h.identity,
            machine: 'c64',
            videoStandard: 'PAL',
            status: 'completed',
            ok: false,
            summary: {
              source: 'snapshot',
              trials: 2,
              framesTotal: 16,
              workerMode: 'reuse',
              effectiveConcurrency: 1
            },
            warnings: []
          }
          const { writer, finalReport } = await createReportProgressWriter(h.store, {
            runId,
            tool: 'snapshot_fork',
            manifest
          })
          const progressBase = {
            schemaVersion: 1,
            runId,
            tool: 'snapshot_fork',
            totalTrials: 2,
            completedTrials: 0,
            passedTrials: 0,
            failedTrials: 0,
            skippedTrials: 0,
            timeoutTrials: 0,
            cancelledTrials: 0
          }
          await writer.writeProgress(
            { ...progressBase, status: 'running', updatedAt: '2026-12-31T00:00:01.000Z' },
            { ...progressBase, status: 'running', updatedAt: '2026-12-31T00:00:01.000Z' }
          )
          const controller = new AbortController()
          let clockMs = 0
          const deadline = createWallDeadline(30_000, () => clockMs)
          let stopTriggered = false
          const warnings: string[] = []
          const trial = await runRiskTrial(
            worker,
            h.workerPrepared,
            { id: 'running-trial', frames: 16, events: JOY_FIRE_EVENTS },
            {
              signal: controller.signal,
              deadline,
              onFrameAdvance: (frameIndex) => {
                if (frameIndex !== 1 || stopTriggered) return
                stopTriggered = true
                if (mode === 'cancelled') controller.abort()
                else clockMs = deadline.timeoutMs
              },
              onCleanupWarning: (message) => warnings.push(message)
            }
          )
          expect(stopTriggered).toBe(true)
          expect(trial.status, warnings.join('; ')).toBe(mode)
          expect(trial.ok).toBe(false)
          expect(trial.error).toMatchObject({ kind: mode })
          expect(trial.framesAdvanced).toBeLessThan(16)
          expect(worker.control.heldJoystickPortsInUse()).toEqual([])
          await stopRiskWorker(worker)
          expect(worker.session.state).toBe('idle')
          expect(worker.session.childPid).toBeUndefined()
          expect(worker.control.heldJoystickPortsInUse()).toEqual([])
          const finalStatus = mode
          const summary = {
            total: 2,
            completed: 0,
            passed: 0,
            failed: 0,
            skipped: 1,
            timeout: mode === 'timeout' ? 1 : 0,
            cancelled: mode === 'cancelled' ? 1 : 0
          }
          const queued = {
            index: 1,
            id: 'queued-trial',
            ok: false,
            status: 'skipped',
            framesRequested: 8,
            framesAdvanced: 0,
            inputEventsApplied: 0,
            error: {
              kind: 'skipped',
              message: `Trial "queued-trial" was skipped because snapshot_fork was ${mode}.`
            }
          }
          const finalProgress = {
            ...progressBase,
            status: finalStatus,
            completedTrials: summary.completed,
            passedTrials: summary.passed,
            failedTrials: summary.failed,
            skippedTrials: summary.skipped,
            timeoutTrials: summary.timeout,
            cancelledTrials: summary.cancelled,
            updatedAt: '2026-12-31T00:00:02.000Z'
          }
          await writer.writeProgress(finalProgress, finalProgress)
          const result = {
            schemaVersion: 1,
            tool: 'snapshot_fork',
            ok: false,
            status: finalStatus,
            source: 'snapshot',
            workerMode: 'reuse',
            concurrencyRequested: 1,
            effectiveConcurrency: 1,
            framesSummary: { min: 8, max: 16, total: 24, requested: 16 },
            wallMs: 1,
            summary,
            trials: [
              {
                index: 0,
                id: 'running-trial',
                ok: false,
                status: trial.status,
                framesRequested: 16,
                framesAdvanced: trial.framesAdvanced,
                inputEventsApplied: trial.inputEventsApplied,
                error: trial.error
              },
              queued
            ],
            warnings,
            reportPath: writer.paths.reportPath,
            progressPath: writer.paths.progressPath
          }
          const written = await finalReport(result)
          expect(written.reportPath).toBe(writer.paths.reportPath)
          expect(written.progressPath).toBe(writer.paths.progressPath)
          const reportJson = JSON.parse(readFileSync(written.reportPath, 'utf8')) as Record<
            string,
            unknown
          >
          expect(reportJson).toMatchObject({
            kind: 'snapshot_fork',
            tool: 'snapshot_fork',
            runId,
            status: finalStatus,
            ok: false,
            summary: manifest.summary
          })
          expect(reportJson.payload).toMatchObject({
            status: finalStatus,
            ok: false,
            summary,
            trials: [
              {
                id: 'running-trial',
                status: mode,
                ok: false
              },
              { id: 'queued-trial', status: 'skipped', ok: false }
            ]
          })
          const progressJson = JSON.parse(
            readFileSync(written.progressPath as string, 'utf8')
          ) as Record<string, unknown>
          expect(progressJson).toMatchObject({
            schemaVersion: 1,
            runId,
            tool: 'snapshot_fork',
            status: finalStatus,
            totalTrials: 2,
            completedTrials: 0,
            passedTrials: 0,
            failedTrials: 0,
            skippedTrials: 1,
            timeoutTrials: summary.timeout,
            cancelledTrials: summary.cancelled
          })
          const progressLines = readFileSync(
            join(dirname(written.progressPath as string), 'progress.jsonl'),
            'utf8'
          )
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line) as Record<string, unknown>)
          expect(progressLines.length).toBeGreaterThanOrEqual(2)
          expect(progressLines[0]).toMatchObject({
            status: 'running',
            totalTrials: 2,
            completedTrials: 0
          })
          expect(progressLines.at(-1)).toMatchObject({
            status: finalStatus,
            skippedTrials: 1,
            timeoutTrials: summary.timeout,
            cancelledTrials: summary.cancelled
          })
          process.stdout.write(
            `[v4a-snapshot-fork-risk ${mode}] ${JSON.stringify({
              trialStatus: trial.status,
              framesAdvanced: trial.framesAdvanced,
              reportStatus: reportJson.status,
              progressStatus: progressJson.status,
              summary,
              warnings
            })}\n`
          )
        } finally {
          await h?.dispose()
        }
        if (h !== undefined) {
          await assertHarnessCleaned(h, beforeTempDirs)
        }
      }
    })
  },
  300_000
)

test.skipIf(!hasRealVice)(
  'bounded real-VICE risk: forced worker failure while another trial runs fails actionably, recycles and leaves no stray children/temp state',
  async () => {
    await withViceLock('snapshot_fork V4A worker failure risk', async () => {
      const beforeTempDirs = listSnapshotTempDirs()
      let h: RiskHarness | undefined
      try {
        h = await createRiskHarness()
        const workerA = await startRiskWorker(h, { warp: false })
        const workerB = await startRiskWorker(h, { warp: false })
        let resolveAStarted: (() => void) | undefined
        const aStarted = new Promise<void>((resolve) => {
          resolveAStarted = resolve
        })
        let aDone = false
        const aPromise = runRiskTrial(
          workerA,
          h.workerPrepared,
          { id: 'other-running', frames: 30 },
          {
            signal: new AbortController().signal,
            deadline: createWallDeadline(30_000),
            onStarted: () => {
              resolveAStarted?.()
            }
          }
        ).then((result) => {
          aDone = true
          return result
        })
        await aStarted
        let aRunningAtKill = false
        const bPid = workerB.spawned[0]?.pid
        expect(bPid).toBeGreaterThan(0)
        const bResult = await runRiskTrial(
          workerB,
          h.workerPrepared,
          { id: 'killed-trial', frames: 5 },
          {
            signal: new AbortController().signal,
            deadline: createWallDeadline(30_000),
            onStarted: () => {
              aRunningAtKill = !aDone
              process.kill(bPid as number, 'SIGKILL')
            }
          }
        )
        expect(aRunningAtKill).toBe(true)
        expect(bResult).toMatchObject({
          status: 'failed',
          ok: false,
          needsRecycle: true,
          error: { kind: 'worker-error' }
        })
        expect(bResult.error?.message).toContain('killed-trial')
        expect(bResult.error?.message).toMatch(/worker|VICE|disconnect|exited|session/i)
        await stopRiskWorker(workerB)
        expect(workerB.session.state).toBe('idle')
        expect(workerB.session.childPid).toBeUndefined()
        expect(await waitForPidGone(bPid as number)).toBe(true)

        const recycled = await startRiskWorker(h, { warp: false })
        const cResult = await runRiskTrial(
          recycled,
          h.workerPrepared,
          { id: 'after-recycle', frames: 2 },
          {
            signal: new AbortController().signal,
            deadline: createWallDeadline(30_000)
          }
        )
        expect(cResult).toMatchObject({
          status: 'completed',
          ok: true,
          framesAdvanced: 2
        })
        const aResult = await aPromise
        expect(aResult).toMatchObject({
          status: 'completed',
          ok: true,
          framesAdvanced: 30
        })
        expect(aDone).toBe(true)
        process.stdout.write(
          `[v4a-snapshot-fork-risk worker-failure] ${JSON.stringify({
            killedTrial: bResult,
            otherTrial: { status: aResult.status, framesAdvanced: aResult.framesAdvanced },
            recycledTrial: { status: cResult.status, framesAdvanced: cResult.framesAdvanced },
            aRunningAtKill
          })}\n`
        )
      } finally {
        await h?.dispose()
      }
      if (h !== undefined) {
        await assertHarnessCleaned(h, beforeTempDirs)
      }
    })
  },
  300_000
)
