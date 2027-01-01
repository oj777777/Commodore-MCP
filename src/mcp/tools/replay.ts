// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { z } from 'zod'
import type { BuildIdentity, MachineId } from '../../core/shared/types'
import {
  DEFAULT_UNSUPPORTED_KEYBOARD,
  KEYBOARD_MATRIX_UNAVAILABLE_MESSAGE,
  MAX_REPLAY_EVENTS,
  MAX_REPLAY_FRAMES,
  ReplayRecorder,
  captureReplayCheckpointEvidence,
  createIsolatedReplayRuntime,
  deleteReplayArtifact,
  executeReplay,
  hasReplayCheckpointAssertions,
  installExclusiveFile,
  listReplayArtifacts,
  readReplayArtifact,
  resolveReplaySnapshot,
  serializeInputReplay,
  validateReplayCheckpointSelection,
  validateReplayId,
  validateReplayName,
  validateReplaySnapshotRef,
  verifyReplayBuild,
  type InputReplay,
  type ReplayKeyboardBackend,
  type ReplayRecorderResult,
  type ReplayRuntime,
  type ReplaySnapshotManifest,
  type ReplayTempSession
} from '../../core/main/vice/replay'
import type {
  ControlFrameAdvanceObservation,
  ControlJoystickBeforeObservation,
  ControlJoystickFailureObservation,
  ControlJoystickObservation,
  TimingSnapshot
} from '../../core/main/vice/control'
import { readBuildManifest } from '../../core/main/vice/buildStore'
import {
  VICE_BUILD_CHANGE_EVENT,
  VICE_EMULATOR_CHANGE_EVENT,
  VICE_SESSION_EVENT,
  ViceSession
} from '../../core/main/vice/session'
import { NO_PROJECT_MESSAGE } from '../session'
import {
  NO_VICE_SESSION_MESSAGE,
  livenessStateFor,
  requireLiveness
} from '../../core/main/vice/sessionErrors'
import type { McpSession } from '../session'
import { SERVER_VERSION } from '../version'
import type { McpToolContext, McpToolDef } from './types'

const replayIdSchema = z
  .string()
  .min(1)
  .max(80)
  .refine((value) => {
    try {
      validateReplayId(value)
      return true
    } catch {
      return false
    }
  }, 'Replay id must be a safe flat name.')

const replayNameSchema = z
  .string()
  .min(1)
  .max(120)
  .refine((value) => {
    try {
      validateReplayName(value)
      return true
    } catch {
      return false
    }
  }, 'Replay name must be a safe display name.')

const snapshotRefSchema = z
  .string()
  .min(1)
  .max(200)
  .refine((value) => {
    try {
      validateReplaySnapshotRef(value)
      return true
    } catch {
      return false
    }
  }, 'Snapshot reference must be a safe confined snapshot name or relative path.')

const listArgs = z
  .object({
    action: z.literal('list')
  })
  .strict()

const recordStartArgs = z
  .object({
    action: z.literal('record_start'),
    id: replayIdSchema.optional(),
    name: replayNameSchema.optional(),
    snapshot: snapshotRefSchema.optional(),
    maxFrames: z.number().int().min(1).max(MAX_REPLAY_FRAMES).optional(),
    maxEvents: z.number().int().min(1).max(MAX_REPLAY_EVENTS).optional(),
    target: z.enum(['primary', 'isolated']).optional()
  })
  .strict()

const recordStopArgs = z
  .object({
    action: z.literal('record_stop'),
    id: replayIdSchema.optional(),
    exportPath: z.string().min(1).max(4096).optional()
  })
  .strict()

const candidateSourceSchema = z.enum(['auto', 'replay', 'last_build', 'running', 'build_id'])

const playArgs = z
  .object({
    action: z.literal('play'),
    id: replayIdSchema,
    target: z.enum(['isolated', 'primary']).default('isolated'),
    source: candidateSourceSchema.default('auto'),
    buildId: z.string().min(1).optional(),
    resume: z.boolean().default(false)
  })
  .strict()

const verifyArgs = z
  .object({
    action: z.literal('verify'),
    id: replayIdSchema,
    target: z.enum(['isolated', 'primary']).default('isolated'),
    source: candidateSourceSchema.default('auto'),
    buildId: z.string().min(1).optional(),
    force: z.boolean().default(false),
    allowDifferentBuild: z.boolean().default(false),
    resume: z.boolean().default(false),
    allowTimelineOnly: z.boolean().default(false)
  })
  .strict()

const recordCheckpointArgs = z
  .object({
    action: z.literal('record_checkpoint'),
    id: replayIdSchema.optional(),
    checkpoint: z
      .object({
        memory: z
          .array(
            z
              .object({
                start: z.number(),
                end: z.number()
              })
              .strict()
          )
          .min(1)
          .max(64)
          .optional(),
        screen: z.boolean().optional(),
        registers: z.array(z.string()).min(1).max(64).optional()
      })
      .strict()
      .superRefine((value, ctx) => {
        try {
          validateReplayCheckpointSelection(value)
        } catch (error) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: error instanceof Error ? error.message : String(error)
          })
        }
      })
  })
  .strict()

const deleteArgs = z
  .object({
    action: z.literal('delete'),
    id: replayIdSchema
  })
  .strict()

const inputReplayArgs = z
  .discriminatedUnion('action', [
    recordStartArgs,
    recordStopArgs,
    recordCheckpointArgs,
    listArgs,
    playArgs,
    verifyArgs,
    deleteArgs
  ])
  .superRefine((value, ctx) => {
    if (value.action !== 'play' && value.action !== 'verify') return
    if (value.source === 'build_id' && (value.buildId === undefined || value.buildId === '')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['buildId'],
        message: "source 'build_id' requires buildId."
      })
    }
    if (value.buildId !== undefined && value.source !== 'auto' && value.source !== 'build_id') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['source'],
        message: `Input replay buildId cannot be combined with source '${value.source}'; omit source or use source 'build_id'.`
      })
    }
  })

export type InputReplayArgs = z.infer<typeof inputReplayArgs>

const REPLAY_ACTION_FIELDS = new Map<string, readonly string[]>([
  ['record_start', ['action', 'id', 'name', 'snapshot', 'target', 'maxFrames', 'maxEvents']],
  ['record_stop', ['action', 'id', 'exportPath']],
  ['record_checkpoint', ['action', 'id', 'checkpoint']],
  ['list', ['action']],
  ['play', ['action', 'id', 'target', 'source', 'buildId', 'resume']],
  [
    'verify',
    [
      'action',
      'id',
      'target',
      'source',
      'buildId',
      'force',
      'allowDifferentBuild',
      'resume',
      'allowTimelineOnly'
    ]
  ],
  ['delete', ['action', 'id']]
])

function parseInputReplayArgs(args: unknown): InputReplayArgs {
  if (typeof args === 'object' && args !== null && !Array.isArray(args)) {
    const record = args as Record<string, unknown>
    const action = record.action
    if (typeof action === 'string') {
      const allowed = REPLAY_ACTION_FIELDS.get(action)
      if (allowed !== undefined) {
        const allowedSet = new Set(allowed)
        for (const key of Object.keys(record)) {
          if (!allowedSet.has(key)) {
            throw new Error(
              `Input replay ${action} does not accept field "${key}"; allowed fields for ${action}: ${allowed.join(', ')}.`
            )
          }
        }
      }
    }
  }
  return inputReplayArgs.parse(args)
}

function preParseInputReplayPermission(args: unknown): 'emulator-control' | undefined {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return undefined
  const action = (args as Record<string, unknown>).action
  return action === 'record_start' ||
    action === 'record_stop' ||
    action === 'record_checkpoint' ||
    action === 'play' ||
    action === 'verify'
    ? 'emulator-control'
    : undefined
}

/** Injection seams so tool tests never spawn a real VICE child. */
export interface ReplayToolDeps {
  createSession?: () => ReplayTempSession | ViceSession
  keyboard?: ReplayKeyboardBackend
  now?: () => Date
}

type ActiveRecording = {
  recorder: ReplayRecorder
  buildId: string
  machine: MachineId
  videoStandard: 'PAL' | 'NTSC'
  boundaryLine: number
  startAbsoluteFrame: number
  startStateGeneration: number
  maxFrames: number
  capturing: boolean
  captureToken: number
  desynced: boolean
  stopped: Promise<ReplayRecorderResult> | undefined
  detached: boolean
  detach: () => void
  stop: (reason: string) => Promise<ReplayRecorderResult>
}

const activeRecordings = new WeakMap<McpSession, ActiveRecording>()

interface ReplayCaptureFingerprint {
  capturing: boolean
  captureToken: number
  detached: boolean
  stopped: boolean
  desynced: boolean
  recording: boolean
  live: boolean
  state: string
  textAvailable: boolean
  buildId: string | undefined
  controlMachine: string | undefined
  configuredMachine: string | undefined
  sessionMachine: string | undefined
  controlVideoStandard: string
  configuredVideoStandard: string | undefined
  sessionVideoStandard: string
  boundaryLine: number
  stateGeneration: number
  controlFrame: number
  timing: {
    cycles: number
    frame: number
    rasterLine: number
    rasterCycle: number
    videoStandard: string
    cyclesPerLine: number | null
    linesPerFrame: number | null
    frameBoundaryLine: number
    atFrameBoundary: boolean
  }
  recorderRelativeFrame: number
  checkpointCount: number
}

function replayStateGeneration(vice: { stateGeneration?: unknown }): number {
  return typeof vice.stateGeneration === 'number' && Number.isInteger(vice.stateGeneration)
    ? vice.stateGeneration
    : 0
}

function buildReplayCaptureFingerprint(
  active: ActiveRecording,
  ctx: McpToolContext,
  timing: TimingSnapshot
): ReplayCaptureFingerprint {
  const vice = ctx.session.vice
  const control = ctx.session.control
  return {
    capturing: active.capturing,
    captureToken: active.captureToken,
    detached: active.detached,
    stopped: active.stopped !== undefined,
    desynced: active.desynced || active.recorder.desynced,
    recording: active.recorder.recording,
    live: vice.live === true,
    state: vice.state,
    textAvailable: vice.textAvailable === true,
    buildId: vice.runningBuild?.buildId,
    controlMachine: control.machine,
    configuredMachine: vice.lastOptions?.machine,
    sessionMachine: ctx.session.config?.machine,
    controlVideoStandard: control.videoStandard,
    configuredVideoStandard: vice.lastOptions?.videoStandard,
    sessionVideoStandard: ctx.session.videoStandard,
    boundaryLine: control.boundaryLine,
    stateGeneration: replayStateGeneration(vice),
    controlFrame: control.frame,
    timing: {
      cycles: timing.cycles,
      frame: timing.frame,
      rasterLine: timing.rasterLine,
      rasterCycle: timing.rasterCycle,
      videoStandard: timing.videoStandard,
      cyclesPerLine: timing.cyclesPerLine,
      linesPerFrame: timing.linesPerFrame,
      frameBoundaryLine: timing.frameBoundaryLine,
      atFrameBoundary: timing.atFrameBoundary
    },
    recorderRelativeFrame: active.recorder.currentRelativeFrame,
    checkpointCount: active.recorder.checkpointCount
  }
}

function fingerprintValuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (
    typeof left !== 'object' ||
    left === null ||
    typeof right !== 'object' ||
    right === null
  ) {
    return false
  }
  const leftKeys = Object.keys(left)
  const rightKeys = Object.keys(right)
  if (leftKeys.length !== rightKeys.length) return false
  return leftKeys.every(
    (key) =>
      Object.prototype.hasOwnProperty.call(right, key) &&
      fingerprintValuesEqual(
        (left as Record<string, unknown>)[key],
        (right as Record<string, unknown>)[key]
      )
  )
}

async function assertReplayCaptureUnchanged(
  active: ActiveRecording,
  ctx: McpToolContext,
  expected: ReplayCaptureFingerprint
): Promise<void> {
  if (activeRecordings.get(ctx.session) !== active) {
    throw new Error('Input replay recording changed during checkpoint capture; no checkpoint was recorded.')
  }
  const timing = await ctx.session.control.timing()
  const current = buildReplayCaptureFingerprint(active, ctx, timing)
  if (!fingerprintValuesEqual(expected, current)) {
    throw new Error(
      'Input replay state changed during checkpoint capture; no checkpoint was recorded.'
    )
  }
}

function requirePermission(
  ctx: McpToolContext,
  permission: 'emulator-control' | 'emulator-write' | 'write',
  message: string
): void {
  if (!ctx.session.allows(permission)) throw new Error(message)
}

function requireEmulatorControl(ctx: McpToolContext, action: string): void {
  requirePermission(
    ctx,
    'emulator-control',
    `Input replay ${action} requires the emulator-control permission; start the server with --emulator-control or --agent.`
  )
}

function requireWrite(ctx: McpToolContext, action: 'delete' | 'export'): void {
  const message =
    action === 'delete'
      ? 'Input replay delete requires the write permission; start the server with --project-write.'
      : 'Input replay project export requires the write permission; start the server with --project-write.'
  requirePermission(ctx, 'write', message)
}

function requireEmulatorWrite(ctx: McpToolContext): void {
  requirePermission(
    ctx,
    'emulator-write',
    'Input replay snapshot replay requires the emulator-write permission; start the server with --full or --agent.'
  )
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function sentence(message: string): string {
  const trimmed = message.trim()
  if (trimmed === '') return 'The input replay operation failed.'
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`
}

function decodeScreenshotDataUrl(dataUrl: string): Buffer {
  const prefix = 'data:image/png;base64,'
  if (!dataUrl.startsWith(prefix)) throw new Error('VICE did not return a PNG screenshot data URL.')
  return Buffer.from(dataUrl.slice(prefix.length), 'base64')
}

function hasKeyboardEvents(replay: InputReplay): boolean {
  return replay.events.some((event) => event.type === 'keyboard')
}

function makeTool(deps: ReplayToolDeps): McpToolDef<InputReplayArgs> {
  const keyboard = deps.keyboard ?? DEFAULT_UNSUPPORTED_KEYBOARD
  const createSession = deps.createSession ?? (() => new ViceSession())
  const now = deps.now ?? (() => new Date())

  const recordStart = async (
    args: Extract<InputReplayArgs, { action: 'record_start' }>,
    ctx: McpToolContext
  ): Promise<unknown> => {
    requireEmulatorControl(ctx, 'record_start')
    if (args.target === 'isolated') {
      throw new Error(
        'Input replay record_start records the live primary session; omit target or use target "primary".'
      )
    }
    const existing = activeRecordings.get(ctx.session)
    if (existing) {
      if (existing.recorder.recording) {
        throw new Error('Input replay is already recording; call input_replay record_stop first.')
      }
      existing.detach()
      activeRecordings.delete(ctx.session)
    }
    const vice = ctx.session.vice
    requireLiveness(vice, { textMonitor: true })
    if (vice.state !== 'running') {
      throw new Error(
        'Input replay record_start requires a running emulator, not a stopped or idle session; call run first.'
      )
    }
    const build = vice.runningBuild
    if (!build) {
      throw new Error(
        'Input replay record_start requires a verified running build identity; start the program with run or start first.'
      )
    }
    await verifyReplayBuild(ctx.session.artifacts, build)
    const store = ctx.session.artifacts
    let timing = await ctx.session.control.timing()
    if (!timing.atFrameBoundary) {
      try {
        const aligned = await ctx.session.control.frameAdvance({
          count: 0,
          align: true,
          resume: false
        })
        if (!aligned.completed) {
          throw new Error(
            'Input replay record_start could not align to a frame boundary because another checkpoint stopped the emulator; remove it and retry.'
          )
        }
      } catch (error) {
        throw new Error(sentence(errorMessage(error)), { cause: error })
      }
      timing = await ctx.session.control.timing()
    }
    if (!timing.atFrameBoundary) {
      throw new Error(
        'Input replay record_start requires the emulator at a frame boundary; call frame_advance with align: true first.'
      )
    }
    const machine = build.machine
    const videoStandard = ctx.session.videoStandard
    const boundaryLine = timing.frameBoundaryLine ?? ctx.session.control.boundaryLine
    const model = vice.lastOptions?.model
    let start: InputReplay['start'] = { kind: 'fresh' }
    const snapshotWarnings: string[] = []
    if (args.snapshot !== undefined) {
      const provisional: InputReplay = {
        schemaVersion: 1,
        id: args.id ?? 'recording',
        createdAt: now().toISOString(),
        serverVersion: SERVER_VERSION,
        build,
        machine,
        videoStandard,
        ...(model !== undefined ? { model } : {}),
        boundaryLine,
        start: { kind: 'snapshot', snapshot: args.snapshot },
        frames: 0,
        events: [],
        checkpoints: []
      }
      const resolved = await resolveReplaySnapshot(store, provisional)
      snapshotWarnings.push(...(resolved.warnings ?? []))
      const manifest = resolved.manifest
      if (
        manifest.machine !== machine ||
        manifest.videoStandard !== videoStandard ||
        (manifest.model !== undefined && model !== undefined && manifest.model !== model)
      ) {
        throw new Error(
          `Replay record_start snapshot "${args.snapshot}" does not match the running machine, video standard or model.`
        )
      }
      if (manifest.build !== undefined && manifest.build.buildId !== build.buildId) {
        throw new Error(
          `Replay record_start snapshot "${args.snapshot}" was saved from build "${manifest.build.buildId}", not the running build "${build.buildId}".`
        )
      }
      start = {
        kind: 'snapshot',
        snapshot: args.snapshot,
        snapshotSha256: resolved.sha256,
        snapshotBuildId: manifest.build?.buildId ?? build.buildId
      }
    }
    const startAbsoluteFrame = ctx.session.control.frame
    const startStateGeneration = replayStateGeneration(vice)
    const maxFrames = args.maxFrames ?? MAX_REPLAY_FRAMES
    const recorder = new ReplayRecorder({
      store,
      serverVersion: SERVER_VERSION,
      build,
      machine,
      videoStandard,
      ...(model !== undefined ? { model } : {}),
      boundaryLine,
      start,
      startAbsoluteFrame,
      ...(args.id !== undefined ? { id: args.id } : {}),
      ...(args.name !== undefined ? { name: args.name } : {}),
      ...(args.maxFrames !== undefined ? { maxFrames: args.maxFrames } : {}),
      ...(args.maxEvents !== undefined ? { maxEvents: args.maxEvents } : {}),
      now
    })
    const active: ActiveRecording = {
      recorder,
      buildId: build.buildId,
      machine,
      videoStandard,
      boundaryLine,
      startAbsoluteFrame,
      startStateGeneration,
      maxFrames,
      capturing: false,
      captureToken: 0,
      desynced: false,
      stopped: undefined,
      detached: false,
      detach: () => {
        if (active.detached) return
        active.detached = true
        ctx.session.control.setInputObserver(undefined)
        if (typeof vice.off === 'function') {
          vice.off(VICE_EMULATOR_CHANGE_EVENT, onEmulatorChange)
          vice.off(VICE_BUILD_CHANGE_EVENT, onBuildChange)
          vice.off(VICE_SESSION_EVENT, onState)
        }
      },
      stop: (reason: string) => {
        if (!active.stopped) {
          active.detach()
          active.stopped = recorder.stop(reason)
        }
        return active.stopped
      }
    }
    const mismatch = (): boolean =>
      vice.runningBuild?.buildId !== build.buildId ||
      (vice.state !== 'running' && vice.state !== 'stopped')
    const observer = {
      onBeforeJoystick: async (event: ControlJoystickBeforeObservation): Promise<void> => {
        if (!recorder.recording) return
        if (mismatch()) {
          await active.stop('build-change')
          throw new Error('Input replay recording stopped because the running build changed.')
        }
        recorder.assertInputAllowed(event.frameBefore)
        if (!recorder.recording) active.detach()
      },
      onJoystickFailure: async (_event: ControlJoystickFailureObservation): Promise<void> => {
        active.desynced = true
        recorder.markDesynced()
      },
      onJoystick: async (event: ControlJoystickObservation): Promise<void> => {
        if (!recorder.recording) return
        if (mismatch()) {
          await active.stop('build-change')
          return
        }
        try {
          await recorder.observeJoystick(event)
        } finally {
          if (!recorder.recording) active.detach()
        }
      },
      onFrameAdvance: async (event: ControlFrameAdvanceObservation): Promise<void> => {
        if (!recorder.recording) return
        if (mismatch()) {
          await active.stop('build-change')
          return
        }
        try {
          await recorder.observeFrameAdvance(event)
        } finally {
          if (!recorder.recording) active.detach()
        }
      }
    }
    const onEmulatorChange = (): void => {
      const reason =
        vice.state === 'running' || vice.state === 'stopped' ? 'session-stop' : 'build-change'
      void active.stop(reason).catch(() => undefined)
    }
    const onBuildChange = (): void => {
      void active.stop('build-change').catch(() => undefined)
    }
    const onState = (payload: { state?: string }): void => {
      if (payload.state === 'idle' || payload.state === 'error') {
        void active.stop('session-stop').catch(() => undefined)
      } else if (payload.state === 'starting') {
        void active.stop('build-change').catch(() => undefined)
      }
    }
    ctx.session.control.setInputObserver(observer)
    if (typeof vice.on === 'function') {
      vice.on(VICE_EMULATOR_CHANGE_EVENT, onEmulatorChange)
      vice.on(VICE_BUILD_CHANGE_EVENT, onBuildChange)
      vice.on(VICE_SESSION_EVENT, onState)
    }
    activeRecordings.set(ctx.session, active)
    return {
      action: 'record_start',
      recording: true,
      id: recorder.id,
      ...(args.name !== undefined ? { name: args.name } : {}),
      build,
      serverVersion: SERVER_VERSION,
      machine,
      videoStandard,
      boundaryLine,
      startedAt: recorder.recordedAt,
      warnings: snapshotWarnings
    }
  }

  const recordStop = async (
    args: Extract<InputReplayArgs, { action: 'record_stop' }>,
    ctx: McpToolContext
  ): Promise<unknown> => {
    requireEmulatorControl(ctx, 'record_stop')
    const active = activeRecordings.get(ctx.session)
    if (!active) {
      throw new Error('No input replay recording is active; call input_replay record_start first.')
    }
    const baseId = active.recorder.baseId
    if (args.id !== undefined && args.id !== baseId) {
      throw new Error(
        `Input replay record_stop id "${args.id}" does not match the active recording base id "${baseId}"; omit id or use the active base id.`
      )
    }
    if (active.capturing) {
      throw new Error(
        'Input replay record_stop cannot stop while a checkpoint capture is in progress; wait for record_checkpoint to finish and retry.'
      )
    }
    let exportTarget: string | undefined
    if (args.exportPath !== undefined) {
      requireWrite(ctx, 'export')
      try {
        exportTarget = ctx.session.artifacts.resolveWrite('replays', args.exportPath, true)
      } catch (error) {
        throw new Error(sentence(errorMessage(error)), { cause: error })
      }
      const existing = await lstat(exportTarget).catch(() => null)
      if (existing) {
        throw new Error(
          `Replay export path "${args.exportPath}" already exists; choose a new path.`
        )
      }
    }
    let result: ReplayRecorderResult
    try {
      result = await active.stop('user')
    } finally {
      active.detach()
      if (activeRecordings.get(ctx.session) === active) activeRecordings.delete(ctx.session)
    }
    const warnings: string[] = []
    const meaningfulCheckpoints = result.replay.checkpoints.filter((checkpoint) =>
      hasReplayCheckpointAssertions(checkpoint)
    )
    if (meaningfulCheckpoints.length === 0) {
      warnings.push(
        'input_replay recording has no meaningful checkpoints; add memory, screen, or register assertions before record_stop'
      )
    } else if (!meaningfulCheckpoints.some((checkpoint) => checkpoint.frame === result.replay.frames)) {
      warnings.push(
        `input_replay recording has no meaningful checkpoint at final frame ${result.replay.frames}`
      )
    }
    let exportPath: string | undefined
    if (exportTarget !== undefined) {
      const data = Buffer.from(serializeInputReplay(result.replay), 'utf8')
      const parent = dirname(exportTarget)
      await mkdir(parent, { recursive: true, mode: 0o700 })
      const temporary = join(parent, `.${basename(exportTarget)}.tmp-${randomUUID()}`)
      try {
        await writeFile(temporary, data, { mode: 0o600, flag: 'wx' })
        await chmod(temporary, 0o600).catch(() => undefined)
        try {
          await installExclusiveFile(temporary, exportTarget, data)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
            throw new Error(
              `Replay export path "${args.exportPath ?? exportTarget}" already exists; choose a new path.`,
              { cause: error }
            )
          }
          throw error
        }
        await chmod(exportTarget, 0o600).catch(() => undefined)
      } finally {
        await rm(temporary, { force: true }).catch(() => undefined)
      }
      exportPath = exportTarget
    }
    return {
      action: 'record_stop',
      id: result.replay.id,
      ...(result.replay.name !== undefined ? { name: result.replay.name } : {}),
      path: result.path,
      ...(exportPath !== undefined ? { exportPath } : {}),
      bytes: result.bytes,
      sha256: result.sha256,
      build: result.replay.build,
      serverVersion: SERVER_VERSION,
      machine: result.replay.machine,
      videoStandard: result.replay.videoStandard,
      boundaryLine: result.replay.boundaryLine,
      frames: result.replay.frames,
      eventCount: result.replay.events.length,
      checkpointCount: result.replay.checkpoints.length,
      createdAt: result.replay.createdAt,
      autoStopped: result.autoStopped,
      reason: result.stopReason,
      warnings
    }
  }

  const recordCheckpoint = async (
    args: Extract<InputReplayArgs, { action: 'record_checkpoint' }>,
    ctx: McpToolContext
  ): Promise<unknown> => {
    requireEmulatorControl(ctx, 'record_checkpoint')
    const selection = validateReplayCheckpointSelection(args.checkpoint)
    const active = activeRecordings.get(ctx.session)
    if (!active) {
      throw new Error('No input replay recording is active; call input_replay record_start first.')
    }
    const baseId = active.recorder.baseId
    if (args.id !== undefined && args.id !== baseId) {
      throw new Error(
        `Input replay record_checkpoint id "${args.id}" does not match the active recording base id "${baseId}"; omit id or use the active base id.`
      )
    }
    if (active.detached || active.stopped !== undefined || !active.recorder.recording) {
      throw new Error('Input replay recording has already stopped.')
    }
    if (active.desynced || active.recorder.desynced) {
      throw new Error(
        'Input replay recording is desynchronized; stop the recording and start again.'
      )
    }
    if (active.capturing) {
      throw new Error(
        'Input replay record_checkpoint is already capturing a checkpoint; wait for it to finish and retry.'
      )
    }

    // Reserve synchronously before the first await so concurrent checkpoints
    // and manual record_stop see the in-flight capture during timing checks.
    const captureToken = active.captureToken + 1
    active.captureToken = captureToken
    active.capturing = true
    const assertReservation = (): void => {
      if (
        activeRecordings.get(ctx.session) !== active ||
        !active.capturing ||
        active.captureToken !== captureToken ||
        active.detached ||
        active.stopped !== undefined ||
        !active.recorder.recording ||
        active.desynced ||
        active.recorder.desynced
      ) {
        throw new Error(
          'Input replay recording changed during checkpoint capture; no checkpoint was recorded.'
        )
      }
    }

    try {
      const vice = ctx.session.vice
      const control = ctx.session.control
      requireLiveness(vice, { textMonitor: true, stopped: true })
      if (vice.state !== 'stopped') {
        throw new Error('Input replay record_checkpoint requires a stopped emulator.')
      }
      if (vice.runningBuild?.buildId !== active.buildId) {
        throw new Error(
          `Input replay record_checkpoint requires the recording build "${active.buildId}" but the running build is "${vice.runningBuild?.buildId ?? 'unknown'}".`
        )
      }
      const controlMachine =
        control.machine ?? vice.lastOptions?.machine ?? ctx.session.config?.machine
      if (controlMachine !== active.machine) {
        throw new Error(
          `Input replay record_checkpoint requires the recording machine "${active.machine}" but the live machine is "${String(controlMachine)}".`
        )
      }
      const configuredMachine = vice.lastOptions?.machine
      if (configuredMachine !== undefined && configuredMachine !== active.machine) {
        throw new Error(
          `Input replay record_checkpoint requires the recording machine "${active.machine}" but the configured machine is "${configuredMachine}".`
        )
      }
      const sessionMachine = ctx.session.config?.machine
      if (sessionMachine !== undefined && sessionMachine !== active.machine) {
        throw new Error(
          `Input replay record_checkpoint requires the recording machine "${active.machine}" but the session machine is "${sessionMachine}".`
        )
      }
      if (
        ctx.session.videoStandard !== active.videoStandard ||
        control.videoStandard !== active.videoStandard
      ) {
        throw new Error(
          `Input replay record_checkpoint requires the recording video standard "${active.videoStandard}".`
        )
      }
      const configuredVideoStandard = vice.lastOptions?.videoStandard
      if (
        configuredVideoStandard !== undefined &&
        configuredVideoStandard.toUpperCase() !== active.videoStandard
      ) {
        throw new Error(
          `Input replay record_checkpoint requires the recording video standard "${active.videoStandard}".`
        )
      }
      if (control.boundaryLine !== active.boundaryLine) {
        throw new Error(
          `Input replay record_checkpoint requires the recording boundary line ${active.boundaryLine}.`
        )
      }
      if (replayStateGeneration(vice) !== active.startStateGeneration) {
        throw new Error(
          'Input replay record_checkpoint requires the emulator lifecycle state to match record_start.'
        )
      }

      const timing = await control.timing()
      assertReservation()
      if (
        timing.atFrameBoundary !== true ||
        timing.frame !== control.frame ||
        timing.videoStandard !== active.videoStandard ||
        timing.frameBoundaryLine !== active.boundaryLine
      ) {
        throw new Error(
          'Input replay record_checkpoint requires the emulator stopped at the recording frame boundary.'
        )
      }
      const linesPerFrame = timing.linesPerFrame
      if (
        linesPerFrame === null ||
        !Number.isInteger(linesPerFrame) ||
        active.boundaryLine < 1 ||
        active.boundaryLine > linesPerFrame - 1
      ) {
        throw new Error(
          'Input replay record_checkpoint boundary line is not supported by this machine.'
        )
      }
      const relativeFrame = control.frame - active.startAbsoluteFrame
      if (
        !Number.isInteger(relativeFrame) ||
        relativeFrame < 0 ||
        relativeFrame > active.maxFrames ||
        relativeFrame !== active.recorder.currentRelativeFrame
      ) {
        throw new Error(
          `Input replay record_checkpoint relative frame ${relativeFrame} does not match the recorder frame ${active.recorder.currentRelativeFrame}.`
        )
      }

      const fingerprint = buildReplayCaptureFingerprint(active, ctx, timing)
      const runtime = {
        readMemory: async (start: number, end: number): Promise<Buffer> =>
          Buffer.from(await vice.readMemory(start, end)),
        registers: () => vice.registers(),
        screenshot: async (crop: 'legacy' | 'standard'): Promise<Buffer> =>
          decodeScreenshotDataUrl(await vice.refreshScreenshot({ crop }))
      }
      const checkpoint = await captureReplayCheckpointEvidence({
        runtime,
        selection,
        frame: relativeFrame,
        cropMode: 'standard',
        beforeRead: () => {
          assertReservation()
          return assertReplayCaptureUnchanged(active, ctx, fingerprint)
        },
        afterRead: () => {
          assertReservation()
          return assertReplayCaptureUnchanged(active, ctx, fingerprint)
        }
      })
      await assertReplayCaptureUnchanged(active, ctx, fingerprint)
      assertReservation()
      active.recorder.addCheckpoint(checkpoint)
      return {
        action: 'record_checkpoint',
        ok: true,
        id: baseId,
        frame: relativeFrame,
        checkpointCount: active.recorder.checkpointCount,
        checkpoint
      }
    } finally {
      if (active.capturing && active.captureToken === captureToken) {
        active.capturing = false
      }
    }
  }

  const list = async (ctx: McpToolContext): Promise<unknown> => {
    const { replays, warnings } = await listReplayArtifacts(ctx.session.artifacts)
    return {
      action: 'list',
      serverVersion: SERVER_VERSION,
      count: replays.length,
      replays,
      warnings
    }
  }

  const remove = async (
    args: Extract<InputReplayArgs, { action: 'delete' }>,
    ctx: McpToolContext
  ): Promise<unknown> => {
    requireWrite(ctx, 'delete')
    const deleted = await deleteReplayArtifact(ctx.session.artifacts, args.id)
    return {
      action: 'delete',
      ok: true,
      deleted: true,
      id: deleted.id,
      path: deleted.path,
      serverVersion: SERVER_VERSION
    }
  }

  const resolveCandidate = async (
    args: Extract<InputReplayArgs, { action: 'play' | 'verify' }>,
    replay: InputReplay,
    ctx: McpToolContext
  ): Promise<{
    identity: BuildIdentity
    target: 'isolated' | 'primary'
    prgPath?: string
    labels?: Record<string, number>
  }> => {
    const target = args.target
    const vice = ctx.session.vice
    const verifiedBuild = async (
      identity: BuildIdentity
    ): Promise<{
      identity: BuildIdentity
      prgPath: string
      labels: Record<string, number>
    }> => {
      const verified = await verifyReplayBuild(ctx.session.artifacts, identity)
      return { identity, prgPath: verified.prgPath, labels: verified.labels }
    }
    const storedBuild = async (
      buildId: string
    ): Promise<{
      identity: BuildIdentity
      prgPath: string
      labels: Record<string, number>
    }> => {
      let identity: BuildIdentity
      try {
        identity = await readBuildManifest(ctx.session.artifacts, buildId)
      } catch (error) {
        throw new Error(sentence(errorMessage(error)), { cause: error })
      }
      return verifiedBuild(identity)
    }
    const lastBuild = async (): Promise<{
      identity: BuildIdentity
      prgPath: string
      labels: Record<string, number>
    }> => {
      const last = ctx.session.lastBuild
      const identity = last?.ok === true ? last.artifacts.build : undefined
      if (!identity) {
        throw new Error(
          'Input replay source "last_build" requires a successful last build with a verified build identity; build the project first.'
        )
      }
      return verifiedBuild(identity)
    }
    const runningBuild = async (): Promise<{
      identity: BuildIdentity
      prgPath: string
      labels: Record<string, number>
    }> => {
      if (!vice.live) throw new Error(NO_VICE_SESSION_MESSAGE)
      if (!vice.runningBuild) {
        throw new Error(
          'Input replay source "running" requires a live primary session with a verified running build identity; call run or start first.'
        )
      }
      return verifiedBuild(vice.runningBuild)
    }

    if (target === 'primary') {
      if (!vice.live) throw new Error(NO_VICE_SESSION_MESSAGE)
      if (!vice.runningBuild) {
        throw new Error(
          'Input replay target "primary" requires a live primary session with a verified running build identity; call run or start first.'
        )
      }
      const runningIdentity = vice.runningBuild
      const verifiedRunning = await verifyReplayBuild(ctx.session.artifacts, runningIdentity)
      if (args.buildId !== undefined) {
        if (args.buildId !== runningIdentity.buildId) {
          throw new Error(
            `Input replay target "primary" uses the live running build "${runningIdentity.buildId}", not build "${args.buildId}"; omit buildId or use target "isolated".`
          )
        }
        await storedBuild(args.buildId)
      } else if (args.source === 'build_id') {
        throw new Error("Input replay source 'build_id' requires buildId.")
      } else if (args.source === 'replay') {
        if (replay.build.buildId !== runningIdentity.buildId) {
          throw new Error(
            `Input replay target "primary" uses the live running build "${runningIdentity.buildId}", not replay build "${replay.build.buildId}"; omit source, use source "running", or use target "isolated".`
          )
        }
      } else if (args.source === 'last_build') {
        const last = await lastBuild()
        if (last.identity.buildId !== runningIdentity.buildId) {
          throw new Error(
            `Input replay target "primary" uses the live running build "${runningIdentity.buildId}", not last build "${last.identity.buildId}"; omit source or use target "isolated".`
          )
        }
      }
      return {
        identity: runningIdentity,
        target,
        prgPath: verifiedRunning.prgPath,
        labels: verifiedRunning.labels
      }
    }

    if (args.buildId !== undefined) {
      if (args.source !== 'auto' && args.source !== 'build_id') {
        throw new Error(
          `Input replay buildId cannot be combined with source '${args.source}'; omit source or use source 'build_id'.`
        )
      }
      return { ...(await storedBuild(args.buildId)), target }
    }
    if (args.source === 'build_id') {
      throw new Error("Input replay source 'build_id' requires buildId.")
    }
    if (args.source === 'auto' || args.source === 'replay') {
      return { ...(await verifiedBuild(replay.build)), target }
    }
    if (args.source === 'last_build') {
      return { ...(await lastBuild()), target }
    }
    if (args.source === 'running') {
      return { ...(await runningBuild()), target }
    }
    throw new Error('Input replay source must be auto, replay, last_build, running or build_id.')
  }

  const evaluate = async (
    action: 'play' | 'verify',
    args: Extract<InputReplayArgs, { action: 'play' | 'verify' }>,
    ctx: McpToolContext
  ): Promise<unknown> => {
    requireEmulatorControl(ctx, action)
    if (args.target === 'primary' && !livenessStateFor(ctx.session.vice).live) {
      throw new Error(NO_VICE_SESSION_MESSAGE)
    }
    const loaded = await readReplayArtifact(ctx.session.artifacts, args.id)
    const replay = loaded.replay
    if (replay.start.kind === 'snapshot') requireEmulatorWrite(ctx)
    if (hasKeyboardEvents(replay) && !keyboard.supported) {
      throw new Error(KEYBOARD_MATRIX_UNAVAILABLE_MESSAGE)
    }
    const store = ctx.session.artifacts
    const force = action === 'verify' && 'force' in args && args.force === true
    const allowDifferentBuild =
      action === 'verify' && 'allowDifferentBuild' in args && args.allowDifferentBuild === true
    const allowTimelineOnly =
      action === 'verify' && 'allowTimelineOnly' in args && args.allowTimelineOnly === true
    const resolvedCandidate = await resolveCandidate(args, replay, ctx)
    const candidate = resolvedCandidate.identity
    let executedBuild: BuildIdentity | undefined = candidate
    let buildMismatch = candidate.buildId !== replay.build.buildId
    const warnings: string[] = []
    if (buildMismatch) {
      warnings.push(
        `Replay build "${replay.build.buildId}" differs from candidate build "${candidate.buildId}"; replaying against the candidate build.`
      )
    }
    let snapshotResolution:
      | {
          path: string
          sha256: string
          manifest: ReplaySnapshotManifest
          warnings?: string[]
        }
      | undefined
    if (replay.start.kind === 'snapshot') {
      snapshotResolution = await resolveReplaySnapshot(store, replay)
      for (const warning of snapshotResolution.warnings ?? []) {
        if (!warnings.includes(warning)) warnings.push(warning)
      }
      const manifest = snapshotResolution.manifest
      const contextProblems: string[] = []
      if (manifest.machine !== replay.machine) {
        contextProblems.push(
          `snapshot machine "${manifest.machine}" does not match replay machine "${replay.machine}"`
        )
      }
      if (manifest.videoStandard !== replay.videoStandard) {
        contextProblems.push(
          `snapshot video standard "${manifest.videoStandard}" does not match replay video standard "${replay.videoStandard}"`
        )
      }
      if (
        manifest.model !== undefined &&
        replay.model !== undefined &&
        manifest.model !== replay.model
      ) {
        contextProblems.push(
          `snapshot model "${manifest.model}" does not match replay model "${replay.model}"`
        )
      }
      if (args.target === 'isolated') {
        if (manifest.machine !== candidate.machine) {
          contextProblems.push(
            `snapshot machine "${manifest.machine}" does not match candidate build machine "${candidate.machine}"`
          )
        }
      } else {
        const controlWithContext = ctx.session.control as unknown as {
          machine?: MachineId
          videoStandard?: 'PAL' | 'NTSC'
        }
        const primaryMachine: MachineId =
          controlWithContext.machine ??
          ctx.session.vice.lastOptions?.machine ??
          ctx.session.config?.machine ??
          'c64'
        const primaryVideoStandard = controlWithContext.videoStandard ?? ctx.session.videoStandard
        const primaryModel = ctx.session.vice.lastOptions?.model
        if (manifest.machine !== primaryMachine) {
          contextProblems.push(
            `snapshot machine "${manifest.machine}" does not match primary session machine "${primaryMachine}"`
          )
        }
        if (replay.machine !== primaryMachine) {
          contextProblems.push(
            `replay machine "${replay.machine}" does not match primary session machine "${primaryMachine}"`
          )
        }
        if (manifest.videoStandard !== primaryVideoStandard) {
          contextProblems.push(
            `snapshot video standard "${manifest.videoStandard}" does not match primary session video standard "${primaryVideoStandard}"`
          )
        }
        if (replay.videoStandard !== primaryVideoStandard) {
          contextProblems.push(
            `replay video standard "${replay.videoStandard}" does not match primary session video standard "${primaryVideoStandard}"`
          )
        }
        if (
          manifest.model !== undefined &&
          primaryModel !== undefined &&
          manifest.model !== primaryModel
        ) {
          contextProblems.push(
            `snapshot model "${manifest.model}" does not match primary session model "${primaryModel}"`
          )
        }
        if (
          replay.model !== undefined &&
          primaryModel !== undefined &&
          replay.model !== primaryModel
        ) {
          contextProblems.push(
            `replay model "${replay.model}" does not match primary session model "${primaryModel}"`
          )
        }
      }
      if (contextProblems.length > 0) {
        const detail = contextProblems.join('; ')
        if (!force) {
          const hint =
            action === 'verify'
              ? 'pass force: true to ignore the mismatch'
              : 'use action "verify" with force: true to ignore the mismatch'
          throw new Error(`Input replay snapshot context does not match (${detail}); ${hint}.`)
        }
        warnings.push(`Input replay snapshot context mismatch (${detail}) was ignored with force.`)
      }
      const manifestBuildId = manifest.build?.buildId
      const declaredBuildId = replay.start.snapshotBuildId
      const snapshotBuildId = manifestBuildId ?? declaredBuildId
      if (
        (manifestBuildId !== undefined &&
          declaredBuildId !== undefined &&
          manifestBuildId !== declaredBuildId) ||
        (snapshotBuildId !== undefined && snapshotBuildId !== replay.build.buildId)
      ) {
        buildMismatch = true
        const detail =
          manifestBuildId !== undefined &&
          declaredBuildId !== undefined &&
          manifestBuildId !== declaredBuildId
            ? `Replay snapshot manifest build "${manifestBuildId}" differs from snapshotBuildId "${declaredBuildId}" and replay build "${replay.build.buildId}".`
            : `Replay snapshot build "${snapshotBuildId ?? replay.build.buildId}" differs from replay build "${replay.build.buildId}".`
        warnings.push(detail)
      }
      executedBuild = manifest.build
      if (manifest.build === undefined) {
        warnings.push(
          `Replay snapshot "${replay.start.snapshot}" has no build identity in its manifest; the executed build is unknown.`
        )
      }
    }
    if (action === 'verify' && buildMismatch && !force && !allowDifferentBuild) {
      throw new Error(
        `Replay build "${replay.build.buildId}" differs from candidate build "${candidate.buildId}"; pass force: true or allowDifferentBuild: true to verify a different build.`
      )
    }
    if (action === 'verify' && buildMismatch && (force || allowDifferentBuild)) {
      if (!warnings.some((warning) => warning.includes(candidate.buildId))) {
        warnings.push(
          `Replay build "${replay.build.buildId}" differs from candidate build "${candidate.buildId}"; verification continued with force.`
        )
      }
    }
    const target = args.target
    if (target === 'primary') {
      requireLiveness(ctx.session.vice, { textMonitor: true })
    }
    let summary
    if (target === 'isolated') {
      const session = createSession()
      let handle: Awaited<ReturnType<typeof createIsolatedReplayRuntime>> | undefined
      let operationFailure: unknown
      try {
        const freshResolvedEntry =
          ctx.session.lastBuild?.ok === true &&
          ctx.session.lastBuild.artifacts.build?.buildId === candidate.buildId
            ? ctx.session.lastBuild.resolvedEntry
            : undefined
        handle = await createIsolatedReplayRuntime({
          session,
          store,
          replay,
          candidateBuild: candidate,
          prgPath: resolvedCandidate.prgPath as string,
          labels: resolvedCandidate.labels as Record<string, number>,
          ...(freshResolvedEntry !== undefined ? { resolvedEntry: freshResolvedEntry } : {}),
          ...(snapshotResolution !== undefined
            ? {
                snapshotPath: snapshotResolution.path,
                ...(snapshotResolution.manifest.model !== undefined
                  ? { snapshotModel: snapshotResolution.manifest.model }
                  : {})
              }
            : {})
        })
        if (handle.warnings !== undefined) {
          for (const warning of handle.warnings) {
            if (!warnings.includes(warning)) warnings.push(warning)
          }
        }
        summary = await executeReplay({
          replay,
          runtime: handle.runtime,
          keyboard,
          verify: action === 'verify',
          ...(action === 'verify' ? { allowTimelineOnly } : {})
        })
      } catch (error) {
        operationFailure = error
      } finally {
        let cleanupFailure: unknown
        if (handle !== undefined) {
          try {
            await handle.cleanup()
          } catch (error) {
            cleanupFailure = error
          }
        } else {
          try {
            await session.stop()
          } catch (error) {
            cleanupFailure = error
          }
        }
        if (operationFailure === undefined && cleanupFailure !== undefined) {
          operationFailure = cleanupFailure
        }
      }
      if (operationFailure !== undefined) throw operationFailure
    } else {
      if (snapshotResolution === undefined && replay.videoStandard !== ctx.session.videoStandard) {
        throw new Error(
          `Replay video standard "${replay.videoStandard}" does not match the primary session video standard "${ctx.session.videoStandard}".`
        )
      }
      const vice = ctx.session.vice
      const control = ctx.session.control
      if (snapshotResolution !== undefined) {
        const loadedSnapshot = await control.loadSnapshot({
          path: snapshotResolution.path,
          force,
          allowBuildMismatch: buildMismatch
        })
        for (const warning of loadedSnapshot.warnings) {
          if (!warnings.includes(warning)) warnings.push(warning)
        }
        executedBuild = loadedSnapshot.manifest.build
      }
      const aligned = await control.frameAdvance({
        count: 0,
        align: true,
        resume: false,
        boundaryLine: replay.boundaryLine
      })
      if (!aligned.completed) {
        throw new Error(
          'Input replay could not align the primary emulator to the replay frame boundary because another checkpoint stopped it.'
        )
      }
      const touched = new Set<1 | 2>()
      const runtime: ReplayRuntime = {
        applyJoystick: async (port, joystickAction, mask) => {
          touched.add(port)
          await control.joystick({
            port,
            action: joystickAction === 'release' ? 'release' : 'set',
            up: (mask & 1) !== 0,
            down: (mask & 2) !== 0,
            left: (mask & 4) !== 0,
            right: (mask & 8) !== 0,
            fire: (mask & 16) !== 0
          })
          if (joystickAction === 'release' || mask === 0) touched.delete(port)
        },
        advanceFrames: async (count) => {
          let remaining = count
          while (remaining > 0) {
            const chunk = Math.min(1000, remaining)
            const advance = await control.frameAdvance({
              count: chunk,
              align: false,
              resume: false,
              boundaryLine: replay.boundaryLine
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
            throw new Error(
              'Replay memory range must use integers with 0 <= start <= end <= $ffff.'
            )
          }
          const chunks: Buffer[] = []
          for (let address = start; address <= end; address += 4096) {
            const chunkEnd = Math.min(end, address + 4095)
            chunks.push(Buffer.from(await vice.readMemory(address, chunkEnd)))
          }
          return Buffer.concat(chunks)
        },
        registers: () => vice.registers(),
        screenshot: async (crop) =>
          decodeScreenshotDataUrl(await vice.refreshScreenshot(crop !== undefined ? { crop } : {})),
        releaseInputs: async () => {
          for (const port of [...touched]) {
            await control.joystick({ port, action: 'release' }).catch(() => undefined)
            touched.delete(port)
          }
        }
      }
      let operationFailure: unknown
      try {
        summary = await executeReplay({
          replay,
          runtime,
          keyboard,
          verify: action === 'verify',
          ...(action === 'verify' ? { allowTimelineOnly } : {})
        })
      } catch (error) {
        operationFailure = error
      } finally {
        for (const port of [...touched]) {
          await control.joystick({ port, action: 'release' }).catch(() => undefined)
          touched.delete(port)
        }
        if (args.resume === true && operationFailure === undefined) {
          await vice.run()
        } else if (vice.live && vice.state === 'running') {
          await vice.pause().catch(() => undefined)
        }
      }
      if (operationFailure !== undefined) throw operationFailure
    }
    const verified = summary as NonNullable<typeof summary>
    if (action === 'verify') {
      for (const warning of verified.warnings ?? []) {
        if (!warnings.includes(warning)) warnings.push(warning)
      }
    }
    return {
      action,
      ok: verified.ok,
      ...(verified.passed !== undefined ? { passed: verified.passed } : {}),
      target,
      replayId: replay.id,
      ...(replay.name !== undefined ? { name: replay.name } : {}),
      ...(executedBuild !== undefined ? { build: executedBuild } : { buildUnknown: true }),
      replayBuild: replay.build,
      candidateBuild: candidate,
      buildMismatch,
      serverVersion: SERVER_VERSION,
      framesRequested: replay.frames,
      framesAdvanced: verified.framesAdvanced,
      eventsApplied: verified.eventsApplied,
      checkpointsChecked: verified.checkpointsChecked,
      ...(action === 'verify'
        ? {
            verificationMode: verified.verificationMode,
            stateVerified: verified.stateVerified,
            checkpointsSkipped: verified.checkpointsSkipped,
            finalCheckpointChecked: verified.finalCheckpointChecked
          }
        : {}),
      ...(verified.mismatches !== undefined ? { mismatches: verified.mismatches } : {}),
      ...(verified.firstMismatch !== undefined ? { firstMismatch: verified.firstMismatch } : {}),
      warnings
    }
  }

  return {
    name: 'input_replay',
    description:
      'Record joystick input and checkpoints at frame boundaries, then list, play, verify against checkpoints, or delete stored replays.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['record_start', 'record_stop', 'record_checkpoint', 'list', 'play', 'verify', 'delete'],
          description:
            'Replay action to perform; record_start accepts only target "primary", record_stop/record_checkpoint accept an optional active base id, and play/verify accept target "isolated" or "primary".'
        },
        id: {
          type: 'string',
          description:
            'Safe flat replay id (up to 80 characters). Required for play/verify/delete; optional requested base id for record_start and optional active base-id guard for record_stop/record_checkpoint (the record_stop response returns the stored actual id including any collision suffix).'
        },
        name: {
          type: 'string',
          description: 'Safe display name for a recording.'
        },
        snapshot: {
          type: 'string',
          description: 'Optional verified snapshot reference to record as the replay start.'
        },
        maxFrames: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_REPLAY_FRAMES,
          description: 'Auto-stop the recording after this many frames.'
        },
        maxEvents: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_REPLAY_EVENTS,
          description: 'Auto-stop the recording after this many events.'
        },
        exportPath: {
          type: 'string',
          description: 'Optional project path for exporting the finished replay; requires write.'
        },
        checkpoint: {
          type: 'object',
          description:
            'Selectors for actual captured checkpoint evidence: memory ranges, screen boolean, and/or register names. At least one meaningful selector is required.',
          properties: {
            memory: {
              type: 'array',
              minItems: 1,
              maxItems: 64,
              description: 'Inclusive 16-bit memory ranges; total at most 65,536 bytes.',
              items: {
                type: 'object',
                properties: {
                  start: { type: 'integer', minimum: 0, maximum: 65535 },
                  end: { type: 'integer', minimum: 0, maximum: 65535 }
                },
                required: ['start', 'end'],
                additionalProperties: false
              }
            },
            screen: { type: 'boolean', description: 'Capture and hash the standard-crop screen PNG.' },
            registers: {
              type: 'array',
              minItems: 1,
              maxItems: 64,
              description: 'CPU register names (case-insensitive unique); output keys are uppercase.',
              items: { type: 'string', pattern: '^[A-Za-z][A-Za-z0-9_]{0,31}$' }
            }
          },
          additionalProperties: false
        },
        target: {
          type: 'string',
          enum: ['isolated', 'primary'],
          description:
            'Replay session target for play/verify (fresh isolated VICE default, or live primary) and record_start (only "primary"; omit or use "primary", because recording does not support "isolated").'
        },
        source: {
          type: 'string',
          enum: ['auto', 'replay', 'last_build', 'running', 'build_id'],
          default: 'auto',
          description:
            "Candidate build source; auto uses the replay build for isolated targets (or buildId when given) and the live running build for primary; explicit 'replay' on primary must match the live running build."
        },
        buildId: {
          type: 'string',
          description:
            "Candidate build ID; required when source is 'build_id' and implies it when source is omitted or auto; primary targets require a match with the live running build."
        },
        force: {
          type: 'boolean',
          default: false,
          description:
            'Allow a build or snapshot-context mismatch during verify; invalid JSON is never skipped.'
        },
        allowDifferentBuild: {
          type: 'boolean',
          default: false,
          description:
            'Allow verify against a different candidate build and report both identities.'
        },
        allowTimelineOnly: {
          type: 'boolean',
          default: false,
          description:
            'Allow verify with zero meaningful state checkpoints as an explicit timeline-only WARN pass.'
        },
        resume: {
          type: 'boolean',
          default: false,
          description: 'Resume the primary CPU after a successful primary replay (default false).'
        }
      },
      required: ['action']
    },
    permission: 'read',
    preParsePermission: (args) => preParseInputReplayPermission(args),
    parse: (args) => parseInputReplayArgs(args),
    execute: async (args, ctx) => {
      if (!ctx.session.projectDir && !ctx.session.artifacts) {
        throw new Error(NO_PROJECT_MESSAGE)
      }
      switch (args.action) {
        case 'record_start':
          return recordStart(args, ctx)
        case 'record_stop':
          return recordStop(args, ctx)
        case 'record_checkpoint':
          return recordCheckpoint(args, ctx)
        case 'list':
          return list(ctx)
        case 'delete':
          return remove(args, ctx)
        case 'play':
        case 'verify':
          return evaluate(args.action, args, ctx)
      }
    }
  }
}

/**
 * Record joystick input at exact frame boundaries and replay or verify it from
 * the immutable build store in an isolated headless VICE session by default.
 */
export function inputReplayTool(
  overrides: Partial<ReplayToolDeps> = {}
): McpToolDef<InputReplayArgs> {
  return makeTool(overrides)
}
