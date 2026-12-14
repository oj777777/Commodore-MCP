// SPDX-License-Identifier: GPL-3.0-or-later
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, rm } from 'node:fs/promises'
import { z } from 'zod'
import type { MachineId } from '../../core/shared/types'
import {
  recordSidAudio as recordSidAudioImpl,
  type AudioDeps,
  type AudioRecordOptions
} from '../../core/main/vice/audio'
import { ViceClient } from '../../core/main/vice/client'
import type { VideoStandard } from '../../core/main/vice/machineProfiles'
import type { SpawnViceOptions, SpawnViceResult } from '../../core/main/vice/spawn'
import { spawnVice as spawnViceImpl } from '../../core/main/vice/spawn'
import { NO_PROJECT_MESSAGE } from '../session'
import type { McpSession } from '../session'
import type { McpToolDef } from './types'

/** Pinned message when a recording is requested without a live emulator. */
export const NO_VICE_SESSION_MESSAGE = 'No VICE session is running. Call run first.'

const MACHINE_IDS: ReadonlySet<string> = new Set(['c64', 'c128', 'vic20', 'pet', 'plus4'])

const sidAudioRecordArgs = z
  .object({
    seconds: z.number().gt(0).max(300).optional(),
    frames: z.number().int().min(1).max(18000).optional(),
    snapshot: z.string().min(1).optional(),
    path: z.string().min(1).optional()
  })
  .superRefine((value, ctx) => {
    const hasSeconds = value.seconds !== undefined
    const hasFrames = value.frames !== undefined
    if (hasSeconds === hasFrames) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['seconds'],
        message: 'Provide exactly one of seconds or frames.'
      })
    }
  })

type SidAudioRecordArgs = z.infer<typeof sidAudioRecordArgs>

interface SnapshotManifest {
  machine?: MachineId
  videoStandard?: VideoStandard
  model?: string
}

interface ResolvedSnapshot {
  path: string
  manifest?: SnapshotManifest
  temporary: boolean
}

/** Injection seams so tool tests never spawn a real VICE process. */
export interface SidAudioToolDeps {
  spawnVice: (options: SpawnViceOptions) => Promise<SpawnViceResult>
  connect: (port: number) => Promise<ViceClient>
  recordSidAudio: (deps: AudioDeps, options: AudioRecordOptions) => Promise<unknown>
}

/**
 * Store a short audio recording made by a temporary VICE process. The primary
 * session is only read for its snapshot and is resumed through withResume; its
 * sound device, video standard and CPU state are never changed.
 */
export function sidAudioRecordTool(
  overrides: Partial<SidAudioToolDeps> = {}
): McpToolDef<SidAudioRecordArgs> {
  return {
    name: 'sid_audio_record',
    description:
      'Record a short SID performance from a snapshot with a temporary VICE WAV backend, store it, and return the path, duration, sample rate and channels.',
    parameters: {
      type: 'object',
      properties: {
        seconds: {
          type: 'number',
          minimum: 0,
          maximum: 300,
          description: 'Recording length in seconds, greater than 0 and at most 300.'
        },
        frames: {
          type: 'integer',
          minimum: 1,
          maximum: 18000,
          description: 'Recording length in frames, 1-18000; use either seconds or frames.'
        },
        snapshot: {
          type: 'string',
          description:
            'Snapshot cache name or permitted .vsf path; the live machine is dumped when omitted.'
        },
        path: {
          type: 'string',
          description: 'Optional project WAV export path. Requires write permission.'
        }
      },
      required: []
    },
    permission: 'emulator-write',
    parse: (args) => sidAudioRecordArgs.parse(args),
    execute: async (args, ctx) => {
      if (ctx.session.vice.state === 'idle' || ctx.session.vice.state === 'error') {
        throw new Error(NO_VICE_SESSION_MESSAGE)
      }

      let temporaryPath: string | undefined
      try {
        const snapshot = await resolveSnapshot(args, ctx)
        if (snapshot.temporary) temporaryPath = snapshot.path

        const machine = snapshot.manifest?.machine ?? ctx.session.config?.machine
        if (machine === undefined) throw new Error(NO_PROJECT_MESSAGE)
        const videoStandard = snapshot.manifest?.videoStandard ?? ctx.session.videoStandard

        const deps: AudioDeps = {
          machine,
          videoStandard,
          snapshotPath: snapshot.path,
          spawnVice: overrides.spawnVice ?? spawnViceImpl,
          connect:
            overrides.connect ??
            ((port) =>
              ViceClient.connect({
                host: '127.0.0.1',
                port,
                retry: { attempts: 40, delayMs: 250 }
              })),
          store: ctx.session.artifacts,
          ...(snapshot.manifest?.model !== undefined ? { model: snapshot.manifest.model } : {})
        }

        return await (overrides.recordSidAudio ?? recordSidAudioImpl)(deps, args)
      } finally {
        if (temporaryPath !== undefined) {
          await rm(temporaryPath, { force: true }).catch(() => undefined)
        }
      }
    }
  }
}

/** Dump the live machine or resolve a supplied snapshot plus its sidecar. */
async function resolveSnapshot(
  args: SidAudioRecordArgs,
  ctx: McpToolContextLike
): Promise<ResolvedSnapshot> {
  if (args.snapshot === undefined) {
    const temporaryPath = ctx.session.artifacts.path(
      'snapshots',
      `audio-${timestamp()}-${randomUUID().replaceAll('-', '').slice(0, 12)}.vsf`
    )
    try {
      await ctx.session.withResume(() => ctx.session.vice.dumpSnapshot(temporaryPath))
    } catch (error) {
      await rm(temporaryPath, { force: true }).catch(() => undefined)
      throw error
    }
    return { path: temporaryPath, temporary: true }
  }

  const reference = args.snapshot
  const snapshotPath = /\.vsf$/i.test(reference)
    ? ctx.session.artifacts.resolveRead(reference)
    : ctx.session.artifacts.path('snapshots', `${reference.replace(/\.vsf$/i, '')}.vsf`)

  if (!existsSync(snapshotPath)) {
    throw new Error(`Snapshot "${reference}" was not found. Save it with snapshot_save first.`)
  }

  const manifest = await readSidecar(snapshotPath)
  return {
    path: snapshotPath,
    ...(manifest !== undefined ? { manifest } : {}),
    temporary: false
  }
}

/** Read and validate an optional JSON manifest next to the snapshot. */
async function readSidecar(snapshotPath: string): Promise<SnapshotManifest | undefined> {
  const manifestPath = snapshotPath.replace(/\.vsf$/i, '.json')
  let text: string
  try {
    text = await readFile(manifestPath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new Error(`Could not read snapshot manifest "${manifestPath}".`, { cause: error })
  }

  let value: unknown
  try {
    value = JSON.parse(text) as unknown
  } catch (error) {
    throw new Error(`Snapshot manifest "${manifestPath}" contains invalid JSON.`, {
      cause: error
    })
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`Snapshot manifest "${manifestPath}" is not a JSON object.`)
  }

  const record = value as Record<string, unknown>
  const manifest: SnapshotManifest = {}
  if (record.machine !== undefined) {
    if (typeof record.machine !== 'string' || !MACHINE_IDS.has(record.machine)) {
      throw new Error(`Snapshot manifest "${manifestPath}" has an invalid machine.`)
    }
    manifest.machine = record.machine as MachineId
  }
  if (record.videoStandard !== undefined) {
    if (record.videoStandard !== 'PAL' && record.videoStandard !== 'NTSC') {
      throw new Error(`Snapshot manifest "${manifestPath}" has an invalid video standard.`)
    }
    manifest.videoStandard = record.videoStandard
  }
  if (record.model !== undefined) {
    if (typeof record.model !== 'string' || record.model.length === 0) {
      throw new Error(`Snapshot manifest "${manifestPath}" has an invalid model.`)
    }
    manifest.model = record.model
  }
  return manifest
}

type McpToolContextLike = {
  session: Pick<McpSession, 'artifacts' | 'config' | 'videoStandard' | 'vice' | 'withResume'>
}

function timestamp(): string {
  const now = new Date()
  const date = `${now.getUTCFullYear()}${pad2(now.getUTCMonth() + 1)}${pad2(now.getUTCDate())}`
  const time = `${pad2(now.getUTCHours())}${pad2(now.getUTCMinutes())}${pad2(now.getUTCSeconds())}`
  return `${date}-${time}`
}

function pad2(value: number): string {
  return value.toString().padStart(2, '0')
}
