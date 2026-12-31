// SPDX-License-Identifier: GPL-3.0-or-later
import { randomUUID } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { extname } from 'node:path'
import { z } from 'zod'
import type { MachineId } from '../../core/shared/types'
import {
  analyzeWav,
  audioFrames,
  recordSidAudio as recordSidAudioImpl,
  type AudioDeps,
  type AudioRecordOptions,
  type AudioRecordResult
} from '../../core/main/vice/audio'
import { ViceClient } from '../../core/main/vice/client'
import { machineProfile } from '../../core/main/vice/machineProfiles'
import {
  DEFAULT_SID_ANALYZER_FRAME_SAMPLE_EVERY,
  DEFAULT_SID_ANALYZER_FRAMES,
  DEFAULT_SID_ANALYZER_LINE_SAMPLE_EVERY,
  DEFAULT_SID_ANALYZER_MAX_EVENTS,
  MAX_SID_ANALYZER_AUDIO_SECONDS,
  MAX_SID_ANALYZER_FRAME_SAMPLE_EVERY,
  MAX_SID_ANALYZER_FRAMES,
  MAX_SID_ANALYZER_LINE_SAMPLE_EVERY,
  MAX_SID_ANALYZER_MAX_EVENTS,
  MIN_SID_ANALYZER_FRAMES,
  MIN_SID_ANALYZER_MAX_EVENTS,
  MIN_SID_ANALYZER_SAMPLE_EVERY,
  UNSUPPORTED_SID_ANALYZER_MACHINE_MESSAGE,
  isSidAnalyzerMachine,
  resolveSidAnalyzerTarget,
  runSidAnalyzer,
  type SidAnalyzerRequest,
  type SidAnalyzerSession,
  type SidAudioResult
} from '../../core/main/vice/sidAnalyzer'
import type { SpawnViceOptions, SpawnViceResult } from '../../core/main/vice/spawn'
import { spawnVice as spawnViceImpl } from '../../core/main/vice/spawn'
import { ViceSession } from '../../core/main/vice/session'
import { SERVER_VERSION } from '../version'
import type { McpToolDef } from './types'

const NO_STORE_MESSAGE =
  'SID analyzer needs the session artifact store; reopen the project before retrying.'
const AUDIO_DERIVED_WARNING =
  'Audio peak/RMS values are audio-derived from a temporary WAV recording and are not register-level, oscillator or envelope observations.'

const voicesSchema = z.union([z.literal(1), z.literal(2), z.literal(3), z.literal('all')])

const sidAnalyzerArgs = z
  .object({
    frames: z
      .number()
      .int()
      .min(MIN_SID_ANALYZER_FRAMES)
      .max(MAX_SID_ANALYZER_FRAMES)
      .default(DEFAULT_SID_ANALYZER_FRAMES),
    sampleMode: z.enum(['frame', 'line']).default('frame'),
    sampleEvery: z
      .number()
      .int()
      .min(MIN_SID_ANALYZER_SAMPLE_EVERY)
      .max(MAX_SID_ANALYZER_FRAME_SAMPLE_EVERY)
      .optional(),
    voices: voicesSchema.default('all'),
    detectInterruptions: z.boolean().default(true),
    includeAudio: z.boolean().default(false),
    seconds: z.number().gt(0).max(MAX_SID_ANALYZER_AUDIO_SECONDS).optional(),
    path: z.string().min(1).max(4096).optional(),
    maxEvents: z
      .number()
      .int()
      .min(MIN_SID_ANALYZER_MAX_EVENTS)
      .max(MAX_SID_ANALYZER_MAX_EVENTS)
      .default(DEFAULT_SID_ANALYZER_MAX_EVENTS),
    target: z.enum(['primary', 'isolated']).default('primary'),
    resume: z.boolean().default(false)
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      value.sampleMode === 'line' &&
      value.sampleEvery !== undefined &&
      value.sampleEvery > MAX_SID_ANALYZER_LINE_SAMPLE_EVERY
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['sampleEvery'],
        message: `sampleEvery must be at most ${MAX_SID_ANALYZER_LINE_SAMPLE_EVERY} in line mode.`
      })
    }
    if (value.target === 'isolated' && value.resume === true) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['resume'],
        message: 'resume is only supported when target is "primary".'
      })
    }
    if (value.seconds !== undefined && !value.includeAudio) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['seconds'],
        message: 'seconds requires includeAudio:true.'
      })
    }
    if (value.path !== undefined && !value.includeAudio) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['path'],
        message: 'path requires includeAudio:true.'
      })
    }
    if (value.path !== undefined) {
      const extension = extname(value.path)
      if (extension !== '' && !/\.wav$/i.test(value.path)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['path'],
          message: 'Audio export path must end in .wav.'
        })
      }
    }
  })

export type SidAnalyzerArgs = Omit<z.infer<typeof sidAnalyzerArgs>, 'sampleEvery'> & {
  sampleEvery: number
}

/** Injection seams so tool tests never spawn a real VICE child. */
export interface SidAnalyzerToolDeps {
  createSession?: () => SidAnalyzerSession
  recordSidAudio?: (deps: AudioDeps, options: AudioRecordOptions) => Promise<AudioRecordResult>
  spawnVice?: (options: SpawnViceOptions) => Promise<SpawnViceResult>
  connect?: (port: number) => Promise<ViceClient>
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

function defaultConnect(port: number): Promise<ViceClient> {
  return ViceClient.connect({
    host: '127.0.0.1',
    port,
    retry: { attempts: 40, delayMs: 250 }
  })
}

/**
 * Analyse SID register-latch activity across deterministic frame or line
 * samples, reporting observed-at-sample voice events, retriggers,
 * interruptions and filter/volume changes, with optional temporary WAV audio
 * analysis and project export.
 */
export function sidAnalyzerTool(
  overrides: Partial<SidAnalyzerToolDeps> = {}
): McpToolDef<SidAnalyzerArgs> {
  const createSession: () => SidAnalyzerSession =
    overrides.createSession ?? (() => new ViceSession())
  const recordSidAudio = overrides.recordSidAudio ?? recordSidAudioImpl
  const spawnVice = overrides.spawnVice ?? spawnViceImpl
  const connect = overrides.connect ?? defaultConnect

  return {
    name: 'sid_analyzer',
    description:
      'Analyze SID register-latch activity across frames or lines (gate/frequency/waveform/pulse/ADSR/filter/volume changes, retriggers, interruptions) with optional WAV audio analysis.',
    parameters: {
      type: 'object',
      properties: {
        frames: {
          type: 'integer',
          minimum: MIN_SID_ANALYZER_FRAMES,
          maximum: MAX_SID_ANALYZER_FRAMES,
          default: DEFAULT_SID_ANALYZER_FRAMES,
          description: `Frames to analyze, ${MIN_SID_ANALYZER_FRAMES}-${MAX_SID_ANALYZER_FRAMES} (default ${DEFAULT_SID_ANALYZER_FRAMES}).`
        },
        sampleMode: {
          type: 'string',
          enum: ['frame', 'line'],
          default: 'frame',
          description:
            'Sample at frame boundaries (default) or at deterministic raster lines within each frame.'
        },
        sampleEvery: {
          type: 'integer',
          minimum: MIN_SID_ANALYZER_SAMPLE_EVERY,
          maximum: MAX_SID_ANALYZER_FRAME_SAMPLE_EVERY,
          description: `Frames between samples in frame mode (default 1) or raster lines between samples in line mode (default 16, max ${MAX_SID_ANALYZER_LINE_SAMPLE_EVERY}).`
        },
        voices: {
          oneOf: [{ type: 'integer', enum: [1, 2, 3] }, { const: 'all' }],
          default: 'all',
          description: 'Voice to report (1, 2, 3) or "all" for all three voices.'
        },
        detectInterruptions: {
          type: 'boolean',
          default: true,
          description:
            'Report inferred interruptions from observed-at-sample held-gate changes, unexpected gate-off and gated silence (default true).'
        },
        includeAudio: {
          type: 'boolean',
          default: false,
          description:
            'Record a temporary WAV from a snapshot and report audio-derived peak/RMS; requires emulator-write.'
        },
        seconds: {
          type: 'number',
          exclusiveMinimum: 0,
          maximum: MAX_SID_ANALYZER_AUDIO_SECONDS,
          description:
            'Optional audio recording length in seconds with includeAudio:true (greater than 0, at most 60); defaults to the analyzed frame duration.'
        },
        path: {
          type: 'string',
          minLength: 1,
          maxLength: 4096,
          description:
            'Optional project WAV export path with includeAudio:true; requires write permission.'
        },
        maxEvents: {
          type: 'integer',
          minimum: MIN_SID_ANALYZER_MAX_EVENTS,
          maximum: MAX_SID_ANALYZER_MAX_EVENTS,
          default: DEFAULT_SID_ANALYZER_MAX_EVENTS,
          description: `Maximum stored register events before truncation (default ${DEFAULT_SID_ANALYZER_MAX_EVENTS}).`
        },
        target: {
          type: 'string',
          enum: ['primary', 'isolated'],
          default: 'primary',
          description:
            'primary samples the live verified session; isolated runs a fresh temporary VICE from the verified build without touching primary.'
        },
        resume: {
          type: 'boolean',
          default: false,
          description:
            'Resume the primary CPU after a successful primary run (primary only; default false).'
        }
      },
      required: [],
      additionalProperties: false,
      allOf: [
        {
          if: {
            properties: { sampleMode: { const: 'line' } },
            required: ['sampleMode']
          },
          then: {
            properties: { sampleEvery: { maximum: MAX_SID_ANALYZER_LINE_SAMPLE_EVERY } }
          }
        }
      ]
    },
    permission: 'emulator-control',
    parse: (args) => {
      const parsed = sidAnalyzerArgs.parse(args)
      const sampleEvery =
        parsed.sampleEvery ??
        (parsed.sampleMode === 'line'
          ? DEFAULT_SID_ANALYZER_LINE_SAMPLE_EVERY
          : DEFAULT_SID_ANALYZER_FRAME_SAMPLE_EVERY)
      return { ...parsed, sampleEvery }
    },
    execute: async (args, ctx) => {
      const vice = ctx.session.vice
      const control = ctx.session.control as unknown as
        { videoStandard?: 'PAL' | 'NTSC'; machine?: MachineId } | undefined
      const machine =
        vice.runningBuild?.machine ??
        ctx.session.config?.machine ??
        control?.machine ??
        ('c64' as MachineId)
      if (!isSidAnalyzerMachine(machine)) {
        return {
          supported: false,
          machine,
          reason: UNSUPPORTED_SID_ANALYZER_MACHINE_MESSAGE
        }
      }

      if (args.includeAudio) {
        if (!ctx.session.allows('emulator-write')) {
          throw new Error(
            'SID analyzer includeAudio requires the emulator-write permission; start the server with --full or --agent.'
          )
        }
        if (args.path !== undefined && !ctx.session.allows('write')) {
          throw new Error(
            'SID analyzer project audio export requires the write permission; start the server with --project-write.'
          )
        }
      }

      const store = ctx.session.artifacts
      if (!store) throw new Error(NO_STORE_MESSAGE)
      const videoStandard = control?.videoStandard ?? ctx.session.videoStandard ?? 'PAL'
      const live =
        typeof vice.live === 'boolean'
          ? vice.live
          : vice.state === 'running' || vice.state === 'stopped'
      const target = args.target
      const resolved = await resolveSidAnalyzerTarget(target, {
        store,
        primary: {
          live,
          ...(vice.runningBuild !== undefined ? { runningBuild: vice.runningBuild } : {})
        },
        ...(ctx.session.lastBuild !== undefined ? { lastBuild: ctx.session.lastBuild } : {}),
        videoStandard,
        ...(vice.lastOptions?.model !== undefined ? { model: vice.lastOptions.model } : {})
      })
      if (!isSidAnalyzerMachine(resolved.machine)) {
        return {
          supported: false,
          machine: resolved.machine,
          reason: UNSUPPORTED_SID_ANALYZER_MACHINE_MESSAGE
        }
      }

      if (args.path !== undefined) {
        const targetPath = extname(args.path) === '' ? `${args.path}.wav` : args.path
        store.resolveWrite('audio', targetPath, true)
      }
      const profile = machineProfile(resolved.machine, resolved.videoStandard)
      const audioFrameCount = args.includeAudio
        ? args.seconds !== undefined
          ? audioFrames({ seconds: args.seconds }, profile)
          : args.frames
        : 0
      const snapshotPath = args.includeAudio
        ? store.path(
            'snapshots',
            `sid-analyzer-${timestamp()}-${randomUUID().replaceAll('-', '').slice(0, 12)}.vsf`
          )
        : undefined

      const request: SidAnalyzerRequest = {
        target,
        build: resolved.identity,
        machine: resolved.machine,
        videoStandard: resolved.videoStandard,
        labels: resolved.labels,
        prgPath: resolved.prgPath,
        buildStore: store,
        ...(resolved.model !== undefined ? { model: resolved.model } : {}),
        ...(resolved.runAddress !== undefined ? { runAddress: resolved.runAddress } : {}),
        frames: args.frames,
        sampleMode: args.sampleMode,
        sampleEvery: args.sampleEvery,
        voices: args.voices,
        detectInterruptions: args.detectInterruptions,
        includeAudio: args.includeAudio,
        ...(snapshotPath !== undefined ? { audioSnapshotPath: snapshotPath } : {}),
        maxEvents: args.maxEvents,
        resume: args.resume,
        serverVersion: SERVER_VERSION,
        ...(resolved.warnings.length > 0 ? { warnings: resolved.warnings } : {})
      }

      try {
        return await runSidAnalyzer(request, {
          createSession,
          ...(target === 'primary' ? { primary: vice as unknown as SidAnalyzerSession } : {}),
          finalizeResult: async (result) => {
            if (!args.includeAudio) return
            if (snapshotPath === undefined) {
              throw new Error('SID analyzer includeAudio did not create a temporary snapshot path.')
            }
            const audioDeps: AudioDeps = {
              machine: resolved.machine,
              videoStandard: resolved.videoStandard,
              snapshotPath,
              spawnVice,
              connect,
              store,
              ...(resolved.model !== undefined ? { model: resolved.model } : {})
            }
            const recorded = await recordSidAudio(audioDeps, {
              frames: audioFrameCount,
              ...(args.path !== undefined ? { path: args.path } : {})
            })
            const buffer = await readFile(recorded.path)
            const analysis = analyzeWav(buffer)
            const audio: SidAudioResult = {
              path: recorded.path,
              sampleRate: recorded.sampleRate,
              channels: recorded.channels,
              peak: analysis.peak,
              rms: analysis.rms,
              seconds: recorded.seconds,
              frames: recorded.frames,
              nominalSeconds: recorded.nominalSeconds,
              sampleFrames: recorded.sampleFrames,
              nominalSampleFrames: recorded.nominalSampleFrames,
              preambleSamples: recorded.preambleSamples,
              warnings: [...recorded.warnings],
              analysis: {
                audioDerived: true,
                bitsPerSample: analysis.bitsPerSample,
                sampleFrames: analysis.sampleFrames,
                durationSeconds: analysis.durationSeconds,
                peak: analysis.peak,
                rms: analysis.rms,
                peakDbfs: analysis.peakDbfs,
                rmsDbfs: analysis.rmsDbfs,
                clippedSamples: analysis.clippedSamples,
                silent: analysis.silent,
                note: analysis.note
              }
            }
            result.audio = audio
            for (const warning of recorded.warnings) {
              if (!result.warnings.includes(warning)) result.warnings.push(warning)
            }
            if (!result.warnings.includes(AUDIO_DERIVED_WARNING)) {
              result.warnings.push(AUDIO_DERIVED_WARNING)
            }
          }
        })
      } finally {
        if (snapshotPath !== undefined) {
          await rm(snapshotPath, { force: true }).catch(() => undefined)
        }
      }
    }
  }
}
