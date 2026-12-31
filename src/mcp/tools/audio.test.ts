// SPDX-License-Identifier: GPL-3.0-or-later
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, test, vi } from 'vitest'
import { ArtifactStore } from '../../core/main/vice/artifacts'
import type { AudioRecordResult } from '../../core/main/vice/audio'
import type { ViceClient } from '../../core/main/vice/client'
import type { ViceSession } from '../../core/main/vice/session'
import type { McpSession } from '../session'
import { NO_VICE_SESSION_MESSAGE } from '../../core/main/vice/sessionErrors'
import { sidAudioRecordTool, type SidAudioToolDeps } from './audio'
import type { McpToolContext } from './types'

const RESULT: AudioRecordResult = {
  path: '/artifacts/audio/audio-20261214-120000-abcdef.wav',
  seconds: 17640 / 176400,
  frames: 10,
  nominalSeconds: 10 / 50.125,
  sampleRate: 44100,
  channels: 2,
  bytes: 17640,
  sampleFrames: 4410,
  nominalSampleFrames: Math.round((10 * 44100) / 50.125),
  preambleSamples: 4410 - Math.round((10 * 44100) / 50.125),
  snapshotUsed: '/artifacts/snapshots/demo.vsf',
  warnings: ['actual-duration-differs-from-nominal']
}

interface Harness {
  base: string
  projectDir: string
  root: string
  artifacts: ArtifactStore
  session: McpSession
  context: McpToolContext
  dumpSnapshot: ReturnType<typeof vi.fn>
  withResume: ReturnType<typeof vi.fn>
  recordSidAudio: ReturnType<typeof vi.fn>
  spawnVice: ReturnType<typeof vi.fn>
  connect: ReturnType<typeof vi.fn>
  cleanup: () => void
}

function makeHarness(
  options: {
    state?: 'idle' | 'starting' | 'running' | 'stopped' | 'error'
    videoStandard?: 'PAL' | 'NTSC'
    machine?: 'c64' | 'c128'
    result?: AudioRecordResult
  } = {}
): Harness {
  const base = mkdtempSync(join(tmpdir(), 'commodore-audio-tool-'))
  const projectDir = join(base, 'project')
  mkdirSync(projectDir, { recursive: true })
  const artifacts = new ArtifactStore({
    projectDir,
    root: join(base, 'artifacts'),
    projectWrite: false
  })
  const dumpSnapshot = vi.fn(async (path: string) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, 'VSF-DATA')
  })
  const withResume = vi.fn(async (fn: () => Promise<unknown>) => fn())
  const vice = {
    state: options.state ?? 'running',
    dumpSnapshot
  } as unknown as ViceSession
  const config = {
    schemaVersion: 1 as const,
    name: 'demo',
    machine: options.machine ?? 'c64',
    toolchain: '64tass' as const
  }
  const session = {
    vice,
    artifacts,
    withResume,
    config,
    videoStandard: options.videoStandard ?? 'PAL'
  } as unknown as McpSession
  const context: McpToolContext = {
    session,
    signal: new AbortController().signal,
    tools: new Map()
  }
  const recordSidAudio = vi.fn(async () => options.result ?? RESULT)
  const spawnVice = vi.fn(async () => ({
    child: {} as never,
    port: 6502,
    env: {}
  }))
  const connect = vi.fn(async () => ({}) as ViceClient)

  return {
    base,
    projectDir,
    root: artifacts.root,
    artifacts,
    session,
    context,
    dumpSnapshot,
    withResume,
    recordSidAudio,
    spawnVice,
    connect,
    cleanup: () => rmSync(base, { recursive: true, force: true })
  }
}

function toolFor(h: Harness): ReturnType<typeof sidAudioRecordTool> {
  return sidAudioRecordTool({
    spawnVice: h.spawnVice as unknown as SidAudioToolDeps['spawnVice'],
    connect: h.connect as unknown as SidAudioToolDeps['connect'],
    recordSidAudio: h.recordSidAudio as unknown as SidAudioToolDeps['recordSidAudio']
  })
}

describe('sid_audio_record tool metadata', () => {
  test('is an emulator-write tool with a bounded, documented schema', () => {
    const tool = sidAudioRecordTool()

    expect(tool.name).toBe('sid_audio_record')
    expect(tool.permission).toBe('emulator-write')
    expect(tool.description.trim().length).toBeGreaterThan(0)
    expect(tool.description.length).toBeLessThanOrEqual(200)
    expect(tool.parameters).toMatchObject({
      type: 'object',
      properties: {
        seconds: { type: 'number', minimum: 0, maximum: 300 },
        frames: { type: 'integer', minimum: 1, maximum: 18000 },
        snapshot: { type: 'string' },
        path: { type: 'string' }
      },
      required: []
    })
  })
})

describe('sid_audio_record parsing', () => {
  const tool = sidAudioRecordTool()

  test('accepts exactly one of seconds and frames', () => {
    expect(tool.parse({ seconds: 2 })).toEqual({ seconds: 2 })
    expect(tool.parse({ frames: 100 })).toEqual({ frames: 100 })
    expect(tool.parse({ seconds: 1, snapshot: 'demo', path: 'out.wav' })).toEqual({
      seconds: 1,
      snapshot: 'demo',
      path: 'out.wav'
    })
  })

  test('rejects both and neither', () => {
    expect(() => tool.parse({})).toThrow(/exactly one/)
    expect(() => tool.parse({ seconds: 1, frames: 1 })).toThrow(/exactly one/)
  })

  test('enforces the duration and frame bounds', () => {
    expect(() => tool.parse({ seconds: 0 })).toThrow()
    expect(() => tool.parse({ seconds: 300.1 })).toThrow()
    expect(() => tool.parse({ frames: 0 })).toThrow()
    expect(() => tool.parse({ frames: 1.5 })).toThrow()
    expect(() => tool.parse({ frames: 18001 })).toThrow()
  })
})

describe('sid_audio_record execution', () => {
  test('idle session reports call run first before capability checks', async () => {
    for (const state of ['idle', 'error'] as const) {
      const h = makeHarness({ state })
      try {
        await expect(
          toolFor(h).execute(toolFor(h).parse({ frames: 1 }), h.context)
        ).rejects.toThrow(NO_VICE_SESSION_MESSAGE)
        expect(h.dumpSnapshot).not.toHaveBeenCalled()
        expect(h.recordSidAudio).not.toHaveBeenCalled()
      } finally {
        h.cleanup()
      }
    }
  })

  test('raw VICE errors never surface', async () => {
    const h = makeHarness({ state: 'idle' })
    h.dumpSnapshot.mockRejectedValue(new Error('ERROR -- Wrong syntax'))
    try {
      const rejection = toolFor(h).execute(toolFor(h).parse({ frames: 1 }), h.context)
      await expect(rejection).rejects.toThrow(NO_VICE_SESSION_MESSAGE)
      await expect(rejection).rejects.not.toThrow(/ERROR --/)
      expect(h.dumpSnapshot).not.toHaveBeenCalled()
    } finally {
      h.cleanup()
    }
  })

  test('dumps a temporary snapshot through withResume and deletes it afterwards', async () => {
    const h = makeHarness()
    try {
      const tool = toolFor(h)
      await tool.execute(tool.parse({ frames: 10 }), h.context)

      expect(h.withResume).toHaveBeenCalledTimes(1)
      expect(h.dumpSnapshot).toHaveBeenCalledTimes(1)
      const temporary = h.dumpSnapshot.mock.calls[0]?.[0] as string
      expect(temporary.startsWith(join(h.root, 'snapshots'))).toBe(true)
      expect(temporary.endsWith('.vsf')).toBe(true)
      expect(h.recordSidAudio).toHaveBeenCalledWith(
        expect.objectContaining({
          machine: 'c64',
          videoStandard: 'PAL',
          snapshotPath: temporary,
          store: h.artifacts,
          spawnVice: h.spawnVice,
          connect: h.connect
        }),
        expect.objectContaining({ frames: 10 })
      )
      expect(existsSync(temporary)).toBe(false)
    } finally {
      h.cleanup()
    }
  })

  test('resolves a cache base name to snapshots/<name>.vsf', async () => {
    const h = makeHarness()
    try {
      const snapshot = h.artifacts.path('snapshots', 'demo.vsf')
      writeFileSync(snapshot, 'VSF-DATA')
      const tool = toolFor(h)

      await tool.execute(tool.parse({ frames: 2, snapshot: 'demo' }), h.context)

      expect(h.dumpSnapshot).not.toHaveBeenCalled()
      expect(h.recordSidAudio.mock.calls[0]?.[0]).toMatchObject({ snapshotPath: snapshot })
    } finally {
      h.cleanup()
    }
  })

  test('resolves a supplied .vsf path through the artifact reader', async () => {
    const h = makeHarness()
    try {
      const snapshot = h.artifacts.path('snapshots', 'demo.vsf')
      writeFileSync(snapshot, 'VSF-DATA')
      const tool = toolFor(h)

      await tool.execute(tool.parse({ frames: 2, snapshot: 'snapshots/demo.vsf' }), h.context)

      expect(h.recordSidAudio.mock.calls[0]?.[0]).toMatchObject({ snapshotPath: snapshot })
    } finally {
      h.cleanup()
    }
  })

  test('rejects a supplied snapshot that does not exist', async () => {
    const h = makeHarness()
    try {
      const tool = toolFor(h)

      await expect(
        tool.execute(tool.parse({ frames: 2, snapshot: 'missing' }), h.context)
      ).rejects.toThrow(/not found/)
      expect(h.recordSidAudio).not.toHaveBeenCalled()
    } finally {
      h.cleanup()
    }
  })

  test('uses manifest machine, video standard and model over the session values', async () => {
    const h = makeHarness()
    try {
      const snapshot = h.artifacts.path('snapshots', 'demo.vsf')
      writeFileSync(snapshot, 'VSF-DATA')
      writeFileSync(
        h.artifacts.path('snapshots', 'demo.json'),
        JSON.stringify({ machine: 'c128', videoStandard: 'NTSC', model: 'c128' })
      )
      const tool = toolFor(h)

      await tool.execute(tool.parse({ frames: 3, snapshot: 'demo' }), h.context)

      expect(h.recordSidAudio.mock.calls[0]?.[0]).toMatchObject({
        machine: 'c128',
        videoStandard: 'NTSC',
        model: 'c128',
        snapshotPath: snapshot
      })
    } finally {
      h.cleanup()
    }
  })

  test('falls back to session values when no sidecar manifest exists', async () => {
    const h = makeHarness({ machine: 'c128', videoStandard: 'NTSC' })
    try {
      const snapshot = h.artifacts.path('snapshots', 'demo.vsf')
      writeFileSync(snapshot, 'VSF-DATA')
      const tool = toolFor(h)

      await tool.execute(tool.parse({ frames: 3, snapshot: 'demo' }), h.context)

      const deps = h.recordSidAudio.mock.calls[0]?.[0] as Record<string, unknown>
      expect(deps.machine).toBe('c128')
      expect(deps.videoStandard).toBe('NTSC')
      expect(deps).not.toHaveProperty('model')
    } finally {
      h.cleanup()
    }
  })

  test('returns the recording metadata unchanged and JSON-serialisable', async () => {
    const h = makeHarness()
    try {
      const tool = toolFor(h)
      const result = await tool.execute(tool.parse({ frames: 10 }), h.context)

      expect(result).toEqual(RESULT)
      expect(JSON.parse(JSON.stringify(result))).toEqual(RESULT)
    } finally {
      h.cleanup()
    }
  })
})
