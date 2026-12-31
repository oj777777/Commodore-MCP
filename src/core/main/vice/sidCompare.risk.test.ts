// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import type { ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { requireViceWhenDemanded } from '../../tests/helpers/viceCapability'
import { withViceLock } from '../../tests/helpers/viceLock'
import { ArtifactStore } from './artifacts'
import { analyzeWav, recordSidAudioFromPrg, validateWav, type AudioDeps } from './audio'
import { createWallDeadline } from './cancellation'
import type { InternalCheckpointOwner } from './checkpoints'
import { ViceClient } from './client'
import type { CheckpointOptions, ViceRegisterMap } from './client'
import { SID_MODELS, decodeSidModelResource } from './cpuFlags'
import { buildViceArgs, sidModelToViceArg } from './discovery'
import { ViceSession, type StopInfo, type ViceSessionStartOptions } from './session'
import {
  SID_COMPARE_MODELS,
  analyzeSidCompareAudio,
  captureSidModelTrace,
  type SidCaptureSession
} from './sidCompare'
import { spawnVice, type SpawnViceOptions } from './spawn'

const hasRealVice = await requireViceWhenDemanded()
const fixturePath = join(process.cwd(), 'tests/fixtures/v4/sid-compare-risk.json')
const fixture = JSON.parse(readFileSync(fixturePath, 'utf8')) as SidRiskFixture

interface SidModelFixture {
  model: (typeof SID_COMPARE_MODELS)[number]
  sidModelRaw: number
  sidEngine: number
  viceArg: string
  decoded: string
}

interface SidExpectedEvent {
  frame: number
  register: string
  value: number
}

interface SidRiskFixture {
  schemaVersion: number
  fixture: string
  license: string
  provenance: Record<string, unknown>
  source: string
  machine: 'c64'
  videoStandard: 'PAL'
  refreshHz: number
  loadAddress: number
  runAddress: number
  labels: Record<string, number>
  prgBytes: number
  prgSha256: string
  prgHex: string
  models: SidModelFixture[]
  frames: number
  trace: {
    mode: 'writes'
    expectedEvents: SidExpectedEvent[]
    expectedRiskFilterActive: boolean
    expectedCombinedWaveforms: number
  }
  audio: {
    frames: number
    format: { sampleRate: number; channels: number; bits: number }
    nominalSampleFrames: number
    preambleSamples: number
    bytes: number
    expected: Record<
      string,
      { peak: number; rms: number; peakTolerance: number; rmsTolerance: number }
    >
  }
  comparisonMatrix: Array<{
    id: string
    expected: Record<string, unknown>
  }>
  limitations: string[]
  observations: Record<string, unknown>
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function fixturePrg(): Buffer {
  const prg = Buffer.from(fixture.prgHex, 'hex')
  expect(prg.length).toBe(fixture.prgBytes)
  expect(sha256(prg)).toBe(fixture.prgSha256)
  expect(prg.readUInt16LE(0)).toBe(fixture.loadAddress)
  return prg
}

function expectedAudioMetrics(model: string): {
  peak: number
  rms: number
  peakTolerance: number
  rmsTolerance: number
} {
  const expected = fixture.audio.expected[model]
  if (expected === undefined) throw new Error(`Missing expected audio metrics for ${model}.`)
  return expected
}

class ObservedCaptureSession implements SidCaptureSession {
  readonly inner = new ViceSession()
  readonly startOptions: ViceSessionStartOptions[] = []
  readonly created = new Set<number>()
  readonly removed = new Set<number>()
  stopCalls = 0

  get state(): string {
    return this.inner.state
  }

  get childPid(): number | undefined {
    return this.inner.childPid
  }

  async start(options: ViceSessionStartOptions): Promise<void> {
    this.startOptions.push({ ...options })
    await this.inner.start(options)
  }

  async stop(): Promise<void> {
    this.stopCalls += 1
    await this.inner.stop()
  }

  pause(): Promise<void> {
    return this.inner.pause()
  }

  runToEntry(timeoutMs?: number): Promise<{ pc: number; registers: ViceRegisterMap }> {
    return this.inner.runToEntry(timeoutMs)
  }

  registers(): Promise<ViceRegisterMap> {
    return this.inner.registers()
  }

  readMemory(start: number, end: number, io = false): Promise<number[]> {
    return this.inner.readMemory(start, end, io)
  }

  getResource(name: string): Promise<{ value?: number | string }> {
    return this.inner.getResource(name) as Promise<{ value?: number | string }>
  }

  async createInternalCheckpoint(
    owner: InternalCheckpointOwner,
    options: CheckpointOptions,
    options2?: { rearmable?: boolean; meta?: Record<string, unknown> }
  ): Promise<number> {
    const id = await this.inner.createInternalCheckpoint(owner, options, options2)
    this.created.add(id)
    return id
  }

  async deleteInternalCheckpoint(
    checkpoint: number,
    owner: InternalCheckpointOwner
  ): Promise<void> {
    this.removed.add(checkpoint)
    await this.inner.deleteInternalCheckpoint(checkpoint, owner)
  }

  setCondition(checkpoint: number, expression: string): Promise<void> {
    return this.inner.setCondition(checkpoint, expression)
  }

  waitForStop(timeoutMs?: number): Promise<StopInfo> {
    return this.inner.waitForStop(timeoutMs)
  }

  run(): Promise<void> {
    return this.inner.run()
  }
}

function assertCaptureCleanup(session: ObservedCaptureSession): void {
  expect(session.state).toBe('idle')
  expect(session.childPid).toBeUndefined()
  expect(session.stopCalls).toBe(1)
  expect(session.startOptions).toHaveLength(1)
  for (const checkpoint of session.created) {
    expect(session.removed.has(checkpoint), `checkpoint ${checkpoint}`).toBe(true)
  }
  expect(session.inner.breakpoints).toEqual([])
  expect(session.inner.watchpoints).toEqual([])
  const internal = (session.inner as unknown as { internalCheckpoints?: { list(): unknown[] } })
    .internalCheckpoints
  expect(internal?.list() ?? []).toEqual([])
}

test('V4B sid_compare fixture records provenance, exact PRG bytes, model resources and arg order', () => {
  expect(fixture.schemaVersion).toBe(1)
  expect(fixture.fixture).toBe('sid-compare-risk')
  expect(fixture.license).toBe('GPL-3.0-or-later')
  expect(fixture.provenance).toMatchObject({
    source: 'tests/fixtures/v4/sid-compare-risk.asm'
  })
  const sourcePath = join(process.cwd(), fixture.source)
  expect(existsSync(sourcePath)).toBe(true)
  const source = readFileSync(sourcePath, 'utf8')
  expect(source).toContain('SPDX-License-Identifier: GPL-3.0-or-later')
  expect(source).toContain('No third-party code or assets')
  fixturePrg()
  expect(fixture.models.map((entry) => entry.model)).toEqual([...SID_COMPARE_MODELS])
  for (const [index, entry] of fixture.models.entries()) {
    expect(entry.sidModelRaw).toBe(index)
    expect(entry.sidEngine).toBe(1)
    expect(entry.decoded).toBe(entry.model)
    expect(decodeSidModelResource(entry.sidModelRaw, entry.sidEngine)).toBe(entry.model)
    expect(sidModelToViceArg(entry.model)).toBe(entry.viceArg)
    const args = buildViceArgs({
      port: 6502,
      headless: true,
      model: 'c64',
      sidModel: sidModelToViceArg(entry.model)
    })
    const modelIndex = args.indexOf('-model')
    const sidIndex = args.indexOf('-sidmodel')
    expect(modelIndex).toBeGreaterThanOrEqual(0)
    expect(sidIndex).toBeGreaterThan(modelIndex)
    expect(args[modelIndex + 1]).toBe('c64')
    expect(args[sidIndex + 1]).toBe(entry.viceArg)
  }
  expect(fixture.trace.expectedEvents.length).toBeGreaterThan(10)
  expect(fixture.comparisonMatrix.map((entry) => entry.id)).toEqual([
    'same-model-identical-all-models',
    'audio-format-mismatch',
    'audio-negative-preamble-incomplete',
    'sid-model-mismatch',
    'trace-truncated',
    'cross-model-audio-difference-informational'
  ])
  expect(fixture.observations.viceVersion).toBe('3.9')
})

test.skipIf(!hasRealVice)(
  'real VICE captures the portable sid_compare fixture trace with live model resources on all three models',
  async () => {
    await withViceLock('sid_compare V4B real-VICE portable trace fixture', async () => {
      const base = mkdtempSync(join(tmpdir(), 'commodore-sid-risk-trace-'))
      const projectDir = join(base, 'project')
      mkdirSync(projectDir, { recursive: true })
      const prgPath = join(base, 'sid-compare-risk.prg')
      writeFileSync(prgPath, fixturePrg())
      const decoySnapshot = join(base, 'must-not-cross-load.vsf')
      writeFileSync(decoySnapshot, Buffer.from('DECOY VSF SNAPSHOT MUST NOT BE USED\n'))
      const decoyHash = sha256(readFileSync(decoySnapshot))
      try {
        for (const model of fixture.models) {
          const session = new ObservedCaptureSession()
          const capture = await captureSidModelTrace({
            model: model.model,
            source: 'baseline',
            baselinePrg: prgPath,
            runAddress: fixture.runAddress,
            machine: 'c64',
            videoStandard: 'PAL',
            frames: fixture.frames,
            traceMode: 'writes',
            detectInterruptions: true,
            maxWriteEvents: 20000,
            timeoutMs: 60000,
            signal: new AbortController().signal,
            deadline: createWallDeadline(60000),
            createSession: () => session
          })
          expect(capture.error).toBeNull()
          expect(capture.complete).toBe(true)
          expect(capture.model).toBe(model.model)
          expect(capture.sidModelRaw).toBe(model.sidModelRaw)
          expect(capture.sidEngine).toBe(model.sidEngine)
          expect(decodeSidModelResource(capture.sidModelRaw, capture.sidEngine)).toBe(model.model)
          expect(capture.traceMode).toBe('writes')
          expect(capture.eventCount).toBe(capture.events.length)
          expect(capture.trace.mode).toBe('writes')
          expect(capture.trace.sha256).toMatch(/^[0-9a-f]{64}$/)
          expect(capture.risks.filter.active).toBe(fixture.trace.expectedRiskFilterActive)
          expect(capture.risks.combinedWaveforms).toHaveLength(
            fixture.trace.expectedCombinedWaveforms
          )
          const observedEvents = capture.events.map((event) => ({
            frame: event.frame,
            register: event.register,
            value: event.value
          }))
          expect(observedEvents).toEqual(fixture.trace.expectedEvents)
          expect(session.startOptions[0]).toMatchObject({
            machine: 'c64',
            prgPath,
            headless: true,
            textMonitor: false,
            videoStandard: 'pal',
            model: 'c64',
            sidModel: model.model,
            runAddress: fixture.runAddress,
            breakpointAddr: fixture.runAddress
          })
          expect(session.startOptions[0]).not.toHaveProperty('snapshot')
          expect(session.startOptions[0]).not.toHaveProperty('snapshotPath')
          expect(JSON.stringify(session.startOptions[0])).not.toContain(decoySnapshot)
          assertCaptureCleanup(session)
          process.stdout.write(
            `[v4b-sid-compare-trace-risk] model=${model.model} raw=${capture.sidModelRaw} ` +
              `engine=${capture.sidEngine} events=${capture.eventCount} ` +
              `sha256=${capture.trace.sha256} resid=${JSON.stringify(capture.resid)}\n`
          )
        }
        expect(sha256(readFileSync(decoySnapshot))).toBe(decoyHash)
      } finally {
        rmSync(base, { recursive: true, force: true })
      }
    })
  },
  300_000
)

test.skipIf(!hasRealVice)(
  'real VICE records deterministic portable sid_compare WAVs per fresh model and never cross-loads the decoy snapshot',
  async () => {
    await withViceLock('sid_compare V4B real-VICE portable audio fixture', async () => {
      const base = mkdtempSync(join(tmpdir(), 'commodore-sid-risk-audio-'))
      const projectDir = join(base, 'project')
      mkdirSync(projectDir, { recursive: true })
      const prgPath = join(base, 'sid-compare-risk.prg')
      writeFileSync(prgPath, fixturePrg())
      const decoySnapshot = join(base, 'must-not-cross-load.vsf')
      writeFileSync(decoySnapshot, Buffer.from('DECOY VSF SNAPSHOT MUST NOT BE USED\n'))
      const decoyHash = sha256(readFileSync(decoySnapshot))
      const store = new ArtifactStore({
        projectDir,
        root: join(base, 'artifacts'),
        projectWrite: false
      })
      const children: Array<ChildProcess | undefined> = []
      const spawnOptions: SpawnViceOptions[] = []
      const hashesByModel = new Map<string, string[]>()
      try {
        const deps: AudioDeps = {
          machine: 'c64',
          videoStandard: 'PAL',
          snapshotPath: decoySnapshot,
          spawnVice: async (options) => {
            spawnOptions.push({ ...options })
            const spawned = await spawnVice(options)
            children.push(spawned.child)
            return spawned
          },
          connect: (port) =>
            ViceClient.connect({
              host: '127.0.0.1',
              port,
              timeoutMs: 15000,
              retry: { attempts: 150, delayMs: 100 }
            }),
          store,
          stopTimeoutMs: 30000
        }
        for (const model of fixture.models) {
          const hashes: string[] = []
          for (let attempt = 0; attempt < 2; attempt += 1) {
            const spawnCountBefore = spawnOptions.length
            const result = await recordSidAudioFromPrg(deps, {
              prgPath,
              runAddress: fixture.runAddress,
              machine: 'c64',
              videoStandard: 'PAL',
              sidModel: model.model,
              frames: fixture.audio.frames
            })
            expect(spawnOptions).toHaveLength(spawnCountBefore + 1)
            const options = spawnOptions[spawnOptions.length - 1]!
            expect(options).toMatchObject({
              machine: 'c64',
              headless: true,
              videoStandard: 'pal',
              soundDevice: 'wav',
              model: 'c64',
              sidModel: model.model
            })
            expect(options.prg).toBeUndefined()
            expect(options).not.toHaveProperty('snapshot')
            expect(options).not.toHaveProperty('snapshotPath')
            expect(JSON.stringify(options)).not.toContain(decoySnapshot)
            expect(result.snapshotUsed).toBe('')
            expect(result.frames).toBe(fixture.audio.frames)
            expect(result.preambleSamples).toBe(fixture.audio.preambleSamples)
            expect(result.nominalSampleFrames).toBe(fixture.audio.nominalSampleFrames)
            expect(result.sampleFrames).toBe(fixture.audio.nominalSampleFrames)
            expect(result.bytes).toBe(fixture.audio.bytes)
            expect(result.sampleRate).toBe(fixture.audio.format.sampleRate)
            expect(result.channels).toBe(fixture.audio.format.channels)
            expect(result.warnings).toEqual([])
            const buffer = readFileSync(result.path)
            expect(validateWav(buffer)).toEqual({
              sampleRate: fixture.audio.format.sampleRate,
              channels: fixture.audio.format.channels,
              bytes: fixture.audio.bytes
            })
            const wav = analyzeWav(buffer)
            expect(wav.audioDerived).toBe(true)
            expect(wav.silent).toBe(false)
            expect(wav.bitsPerSample).toBe(fixture.audio.format.bits)
            const metrics = analyzeSidCompareAudio(buffer, {
              frames: fixture.audio.frames,
              refreshHz: fixture.refreshHz
            })
            expect(metrics.incomplete).toBe(false)
            expect(metrics.incompleteReason).toBeNull()
            expect(metrics.format).toEqual(fixture.audio.format)
            expect(metrics.sampleFrames).toBe(fixture.audio.nominalSampleFrames)
            expect(metrics.preambleSamples).toBe(fixture.audio.preambleSamples)
            const expected = expectedAudioMetrics(model.model)
            expect(metrics.peak).not.toBeNull()
            expect(metrics.rms).not.toBeNull()
            expect(
              Math.abs((metrics.peak ?? 0) - expected.peak),
              `${model.model} peak ${metrics.peak}`
            ).toBeLessThanOrEqual(expected.peakTolerance)
            expect(
              Math.abs((metrics.rms ?? 0) - expected.rms),
              `${model.model} rms ${metrics.rms}`
            ).toBeLessThanOrEqual(expected.rmsTolerance)
            const hash = sha256(buffer)
            hashes.push(hash)
            process.stdout.write(
              `[v4b-sid-compare-audio-risk] model=${model.model} attempt=${attempt} ` +
                `bytes=${result.bytes} sampleFrames=${metrics.sampleFrames} ` +
                `preamble=${metrics.preambleSamples} peak=${metrics.peak} rms=${metrics.rms} ` +
                `sha256=${hash}\n`
            )
          }
          expect(hashes[0], `${model.model} deterministic WAV`).toBe(hashes[1])
          hashesByModel.set(model.model, hashes)
        }
        expect(spawnOptions).toHaveLength(fixture.models.length * 2)
        expect(children).toHaveLength(fixture.models.length * 2)
        for (const child of children) {
          expect(child?.exitCode).toBe(0)
          expect(child?.signalCode).toBeNull()
        }
        expect(sha256(readFileSync(decoySnapshot))).toBe(decoyHash)
        expect(existsSync(join(store.root, 'snapshots'))).toBe(false)
        expect(hashesByModel.size).toBe(3)
        process.stdout.write(
          `[v4b-sid-compare-audio-summary] ${JSON.stringify(
            Object.fromEntries(
              [...hashesByModel.entries()].map(([model, hashes]) => [model, hashes[0]])
            )
          )}\n`
        )
      } finally {
        rmSync(base, { recursive: true, force: true })
      }
    })
  },
  300_000
)

test('fixture model list matches cpuFlags SID_MODELS export', () => {
  expect(fixture.models.map((entry) => entry.model)).toEqual([...SID_MODELS])
})
