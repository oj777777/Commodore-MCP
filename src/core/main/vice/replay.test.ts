// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { computeBuildIdentity } from '../build/identity'
import { TINY_PNG_ALT_SHA256, TINY_PNG_SHA256, tinyPng, tinyPngAlt } from '../../tests/helpers/tinyPng'
import { ArtifactStore } from './artifacts'
import {
  MAX_LIVE_REPLAY_CHECKPOINTS,
  ReplayRecorder,
  captureReplayCheckpointEvidence,
  compareReplayCheckpoint,
  executeReplay,
  hasReplayCheckpointAssertions,
  sha256Hex,
  validateReplayCheckpointSelection,
  type InputReplay,
  type ReplayCheckpoint,
  type ReplayRuntime
} from './replay'
import type { BuildIdentity } from '../../shared/types'

const tempRoots: string[] = []

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function tempDir(prefix = 'cs-replay-core-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempRoots.push(dir)
  return dir
}

function makeBuild(): BuildIdentity {
  return computeBuildIdentity({
    projectDir: '/tmp/replay-core-project',
    entryFile: 'main.asm',
    machine: 'c64',
    toolchain: '64tass',
    prg: Buffer.from([0x01, 0x08, 0xea, 0xea]),
    labels: { main: 0x0801 },
    entryAddress: 0x0801,
    createdAt: '2026-01-01T00:00:00.000Z',
    serverVersion: '4.0.2'
  })
}

function makeReplay(overrides: Partial<InputReplay> = {}): InputReplay {
  return {
    schemaVersion: 1,
    id: 'demo',
    createdAt: '2026-01-01T00:00:00.000Z',
    serverVersion: '4.0.2',
    build: makeBuild(),
    machine: 'c64',
    videoStandard: 'PAL',
    boundaryLine: 250,
    start: { kind: 'fresh' },
    frames: 4,
    events: [],
    checkpoints: [],
    ...overrides
  }
}

const memoryByte = (address: number): number => (address * 7 + 3) & 0xff
const fixtureMemory = (start: number, end: number): Buffer =>
  Buffer.from(Array.from({ length: end - start + 1 }, (_value, index) => memoryByte(start + index)))
const fixtureMemoryHash = (start: number, end: number): string =>
  sha256Hex(fixtureMemory(start, end))

interface RuntimeCall {
  name: string
  args: unknown[]
}

function createFakeRuntime(
  options: {
    screenshot?: Buffer | 'throw' | 'empty' | 'invalid'
    memory?: (start: number, end: number) => Buffer | number[]
    registers?: Record<string, number> | (() => Record<string, number>)
    advanceFrames?: (count: number) => void
  } = {}
): { runtime: ReplayRuntime; calls: RuntimeCall[]; state: { frame: number } } {
  const calls: RuntimeCall[] = []
  const state = { frame: 0 }
  const runtime: ReplayRuntime = {
    async applyJoystick(port, action, mask) {
      calls.push({ name: 'applyJoystick', args: [port, action, mask] })
    },
    async advanceFrames(count) {
      calls.push({ name: 'advanceFrames', args: [count] })
      if (options.advanceFrames) options.advanceFrames(count)
      else state.frame += count
    },
    async readMemory(start, end) {
      calls.push({ name: 'readMemory', args: [start, end] })
      const bytes = options.memory ? options.memory(start, end) : fixtureMemory(start, end)
      return Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
    },
    async registers() {
      calls.push({ name: 'registers', args: [] })
      if (typeof options.registers === 'function') return options.registers()
      return options.registers ?? { PC: 0x0801, A: 7, X: 2, FL: 0x24 }
    },
    async screenshot(cropMode) {
      calls.push({ name: 'screenshot', args: [cropMode] })
      if (options.screenshot === 'throw') throw new Error('screenshot failed')
      if (options.screenshot === 'empty') return Buffer.alloc(0)
      if (options.screenshot === 'invalid') return Buffer.from('PNG')
      return options.screenshot ?? tinyPng()
    },
    async releaseInputs() {
      calls.push({ name: 'releaseInputs', args: [] })
    }
  }
  return { runtime, calls, state }
}

function checkpointAt(
  frame: number,
  overrides: Partial<ReplayCheckpoint> = {}
): ReplayCheckpoint {
  return {
    frame,
    memory: [{ start: 0x100, end: 0x103, sha256: fixtureMemoryHash(0x100, 0x103) }],
    ...overrides
  }
}

function makeRecorder(
  options: { maxFrames?: number; startAbsoluteFrame?: number; id?: string } = {}
): { recorder: ReplayRecorder; store: ArtifactStore; root: string } {
  const root = tempDir()
  const projectDir = join(root, 'project')
  const store = new ArtifactStore({ projectDir, root: join(root, 'artifacts'), projectWrite: false })
  const recorder = new ReplayRecorder({
    store,
    serverVersion: '4.0.2',
    build: makeBuild(),
    machine: 'c64',
    videoStandard: 'PAL',
    boundaryLine: 250,
    start: { kind: 'fresh' },
    startAbsoluteFrame: options.startAbsoluteFrame ?? 100,
    ...(options.id !== undefined ? { id: options.id } : {}),
    ...(options.maxFrames !== undefined ? { maxFrames: options.maxFrames } : {}),
    now: () => new Date('2026-01-01T00:00:00.000Z')
  })
  return { recorder, store, root }
}

describe('replay selector validation and meaningful assertions', () => {
  test('validates memory/screen/register selectors and limits', () => {
    expect(MAX_LIVE_REPLAY_CHECKPOINTS).toBe(1024)
    expect(
      validateReplayCheckpointSelection({
        memory: [
          { start: 0, end: 0xfffe },
          { start: 0x100, end: 0x100 }
        ],
        screen: true,
        registers: ['A', 'x', 'FL']
      })
    ).toMatchObject({ screen: true })
    expect(validateReplayCheckpointSelection({ memory: [{ start: 0, end: 0xffff }] })).toBeTruthy()
    expect(validateReplayCheckpointSelection({ memory: [{ start: 0, end: 0xffff }] }).memory).toHaveLength(1)
    expect(validateReplayCheckpointSelection({ registers: ['a'] }).registers).toEqual(['a'])
    expect(validateReplayCheckpointSelection({ screen: false, memory: [{ start: 1, end: 1 }] })).toBeTruthy()
  })

  test('rejects unknown, empty, meaningless, invalid and oversized selections', () => {
    expect(() => validateReplayCheckpointSelection({})).toThrow()
    expect(() => validateReplayCheckpointSelection({ screen: false })).toThrow()
    expect(() => validateReplayCheckpointSelection({ screen: 'yes' })).toThrow()
    expect(() => validateReplayCheckpointSelection({ frame: 1 })).toThrow(/unknown/i)
    expect(() => validateReplayCheckpointSelection({ screenSha256: 'a'.repeat(64) })).toThrow(/unknown/i)
    expect(() => validateReplayCheckpointSelection({ memory: [] })).toThrow()
    expect(() => validateReplayCheckpointSelection({ memory: [{ start: 1, end: 1, sha256: 'a'.repeat(64) }] })).toThrow(/unknown/i)
    expect(() => validateReplayCheckpointSelection({ memory: [{ start: 2, end: 1 }] })).toThrow()
    expect(() => validateReplayCheckpointSelection({ memory: [{ start: -1, end: 1 }] })).toThrow()
    expect(() => validateReplayCheckpointSelection({ memory: [{ start: 0, end: 0x10000 }] })).toThrow()
    expect(() => validateReplayCheckpointSelection({ memory: [{ start: 0.5, end: 1 }] })).toThrow()
    expect(() =>
      validateReplayCheckpointSelection({
        memory: [{ start: 0, end: 1 }, { start: 0, end: 0xfffb }]
      })
    ).not.toThrow()
    expect(() =>
      validateReplayCheckpointSelection({
        memory: Array.from({ length: 64 }, () => ({ start: 1, end: 1 }))
      })
    ).not.toThrow()
    expect(() =>
      validateReplayCheckpointSelection({
        memory: Array.from({ length: 65 }, () => ({ start: 1, end: 1 }))
      })
    ).toThrow()
    expect(() =>
      validateReplayCheckpointSelection({
        memory: [{ start: 0, end: 0xffff }, { start: 0, end: 0 }]
      })
    ).toThrow()
    expect(() => validateReplayCheckpointSelection({ registers: [] })).toThrow()
    expect(() =>
      validateReplayCheckpointSelection({
        registers: Array.from({ length: 65 }, (_value, index) => `R${index}`)
      })
    ).toThrow()
    expect(() => validateReplayCheckpointSelection({ registers: ['A', 'a'] })).toThrow(/duplicate/i)
    expect(() => validateReplayCheckpointSelection({ registers: ['1A'] })).toThrow()
    expect(() => validateReplayCheckpointSelection({ registers: ['A'.repeat(33)] })).toThrow()
    expect(() => validateReplayCheckpointSelection([])).toThrow()
  })

  test('detects meaningful checkpoint assertions only', () => {
    expect(hasReplayCheckpointAssertions({ memory: [] })).toBe(false)
    expect(hasReplayCheckpointAssertions({ registers: {} })).toBe(false)
    expect(hasReplayCheckpointAssertions({})).toBe(false)
    expect(hasReplayCheckpointAssertions({ memory: [{ start: 0, end: 0, sha256: 'a'.repeat(64) }] })).toBe(true)
    expect(hasReplayCheckpointAssertions({ screenSha256: 'a'.repeat(64) })).toBe(true)
    expect(hasReplayCheckpointAssertions({ registers: { A: 1 } })).toBe(true)
  })
})

describe('captureReplayCheckpointEvidence', () => {
  test('captures selected fields with chunked memory, valid PNG and uppercase finite registers', async () => {
    const { runtime, calls } = createFakeRuntime({
      registers: { a: 5, x: 2, fl: 4 }
    })
    const events: string[] = []
    const checkpoint = await captureReplayCheckpointEvidence({
      runtime,
      selection: {
        memory: [{ start: 0x100, end: 0x1100 }],
        screen: true,
        registers: ['a', 'X', 'FL']
      },
      frame: 7,
      cropMode: 'standard',
      beforeRead: () => {
        events.push('before')
      },
      afterRead: () => {
        events.push('after')
      }
    })

    expect(checkpoint.frame).toBe(7)
    expect(checkpoint.memory).toEqual([
      { start: 0x100, end: 0x1100, sha256: fixtureMemoryHash(0x100, 0x1100) }
    ])
    expect(checkpoint.screenSha256).toBe(TINY_PNG_SHA256)
    expect(checkpoint.registers).toEqual({ A: 5, X: 2, FL: 4 })
    expect(calls.filter((call) => call.name === 'readMemory')).toEqual([
      { name: 'readMemory', args: [0x100, 0x10ff] },
      { name: 'readMemory', args: [0x1100, 0x1100] }
    ])
    expect(calls.find((call) => call.name === 'screenshot')?.args).toEqual(['standard'])
    expect(events).toEqual(['before', 'after'])
  })

  test('reads only selected evidence and honors crop mode', async () => {
    const screenOnly = createFakeRuntime()
    const screenCheckpoint = await captureReplayCheckpointEvidence({
      runtime: screenOnly.runtime,
      selection: { screen: true },
      frame: 1,
      cropMode: 'legacy'
    })
    expect(screenCheckpoint).toEqual({ frame: 1, screenSha256: TINY_PNG_SHA256 })
    expect(screenOnly.calls.map((call) => call.name)).toEqual(['screenshot'])
    expect(screenOnly.calls[0]?.args).toEqual(['legacy'])

    const memoryOnly = createFakeRuntime()
    const memoryCheckpoint = await captureReplayCheckpointEvidence({
      runtime: memoryOnly.runtime,
      selection: { memory: [{ start: 0, end: 1 }] },
      frame: 2,
      cropMode: 'standard'
    })
    expect(memoryCheckpoint).toEqual({
      frame: 2,
      memory: [{ start: 0, end: 1, sha256: fixtureMemoryHash(0, 1) }]
    })
    expect(memoryOnly.calls.map((call) => call.name)).toEqual(['readMemory'])
  })

  test('guards reject before/after reads and fail closed on malformed evidence', async () => {
    let reads = 0
    const { runtime } = createFakeRuntime()
    await expect(
      captureReplayCheckpointEvidence({
        runtime,
        selection: { screen: true },
        frame: 0,
        cropMode: 'standard',
        beforeRead: () => {
          reads += 1
          throw new Error('before failed')
        }
      })
    ).rejects.toThrow('before failed')
    expect(reads).toBe(1)
    await expect(
      captureReplayCheckpointEvidence({
        runtime,
        selection: { screen: true },
        frame: 0,
        cropMode: 'standard',
        afterRead: () => {
          throw new Error('after failed')
        }
      })
    ).rejects.toThrow('after failed')

    const shortMemory = createFakeRuntime({ memory: () => [1, 2, 3] })
    await expect(
      captureReplayCheckpointEvidence({
        runtime: shortMemory.runtime,
        selection: { memory: [{ start: 0, end: 3 }] },
        frame: 0,
        cropMode: 'standard'
      })
    ).rejects.toThrow(/length|memory/i)
    for (const screenshot of ['invalid', 'empty', 'throw'] as const) {
      const bad = createFakeRuntime({ screenshot })
      await expect(
        captureReplayCheckpointEvidence({
          runtime: bad.runtime,
          selection: { screen: true },
          frame: 0,
          cropMode: 'standard'
        })
      ).rejects.toThrow()
    }
    const nonFinite = createFakeRuntime({ registers: { A: Number.NaN } })
    await expect(
      captureReplayCheckpointEvidence({
        runtime: nonFinite.runtime,
        selection: { registers: ['A'] },
        frame: 0,
        cropMode: 'standard'
      })
    ).rejects.toThrow(/register/i)
    const missing = createFakeRuntime({ registers: { X: 2 } })
    await expect(
      captureReplayCheckpointEvidence({
        runtime: missing.runtime,
        selection: { registers: ['A'] },
        frame: 0,
        cropMode: 'standard'
      })
    ).rejects.toThrow(/register/i)
  })

  test('does not resolve inherited registers', async () => {
    const registers = Object.assign(Object.create({ A: 99 }), { X: 2 }) as Record<string, number>
    const { runtime } = createFakeRuntime({ registers })
    await expect(
      captureReplayCheckpointEvidence({
        runtime,
        selection: { registers: ['A'] },
        frame: 0,
        cropMode: 'standard'
      })
    ).rejects.toThrow(/register/i)
  })
})

describe('compareReplayCheckpoint strictness', () => {
  const hashA = 'a'.repeat(64)
  const hashB = 'b'.repeat(64)

  test('reports frame mismatch with additive frame kind', () => {
    expect(
      compareReplayCheckpoint(
        { frame: 2, memory: [{ start: 0, end: 1, sha256: hashA }] },
        { frame: 5, memory: [{ start: 0, end: 1, sha256: hashA }] },
        0
      )
    ).toEqual([
      {
        frame: 2,
        checkpointIndex: 0,
        kind: 'frame',
        expected: 2,
        actual: 5
      }
    ])
  })

  test('matches memory by exact start/end and reports missing or wrong hashes', () => {
    const checkpoint: ReplayCheckpoint = {
      frame: 1,
      memory: [
        { start: 10, end: 11, sha256: hashA },
        { start: 20, end: 21, sha256: hashB }
      ]
    }
    const reordered = {
      frame: 1,
      memory: [
        { start: 20, end: 21, sha256: hashB },
        { start: 10, end: 11, sha256: hashA }
      ]
    }
    expect(compareReplayCheckpoint(checkpoint, reordered, 0)).toEqual([])

    const missing = compareReplayCheckpoint(
      checkpoint,
      { frame: 1, memory: [{ start: 10, end: 11, sha256: hashA }] },
      3
    )
    expect(missing).toEqual([
      {
        frame: 1,
        checkpointIndex: 3,
        kind: 'memory',
        start: 20,
        end: 21,
        expected: hashB,
        actual: ''
      }
    ])
    const wrongEnd = compareReplayCheckpoint(checkpoint, {
      frame: 1,
      memory: [
        { start: 10, end: 12, sha256: hashA },
        { start: 20, end: 21, sha256: hashB }
      ]
    }, 0)
    expect(wrongEnd).toMatchObject([
      { kind: 'memory', start: 10, end: 11, expected: hashA, actual: '' }
    ])
  })

  test('treats missing actual screen and register evidence as mismatches', () => {
    const screen = compareReplayCheckpoint(
      { frame: 1, screenSha256: hashA },
      { frame: 1, memory: [] },
      0
    )
    expect(screen).toEqual([
      { frame: 1, checkpointIndex: 0, kind: 'screen', expected: hashA, actual: null }
    ])
    const register = compareReplayCheckpoint(
      { frame: 1, registers: { A: 7, X: 2 } },
      { frame: 1, memory: [], registers: { A: 7, X: Number.NaN } },
      0
    )
    expect(register).toEqual([
      { frame: 1, checkpointIndex: 0, kind: 'register', register: 'X', expected: 2, actual: null }
    ])
  })

  test('normalizes only FL bit 5 and is prototype-safe', () => {
    expect(
      compareReplayCheckpoint(
        { frame: 1, registers: { FL: 0x04, A: 0x04 } },
        { frame: 1, memory: [], registers: { FL: 0x24, A: 0x04 } },
        0
      )
    ).toEqual([])
    expect(
      compareReplayCheckpoint(
        { frame: 1, registers: { FL: 0x05 } },
        { frame: 1, memory: [], registers: { FL: 0x25 } },
        0
      )
    ).toEqual([])
    const nonFlags = compareReplayCheckpoint(
      { frame: 1, registers: { A: 0x04 } },
      { frame: 1, memory: [], registers: { A: 0x24 } },
      0
    )
    expect(nonFlags).toMatchObject([{ kind: 'register', register: 'A' }])

    const inherited = Object.create({ A: 7 }) as Record<string, number>
    const prototype = compareReplayCheckpoint(
      { frame: 1, registers: { A: 7 } },
      { frame: 1, memory: [], registers: inherited },
      0
    )
    expect(prototype).toEqual([
      { frame: 1, checkpointIndex: 0, kind: 'register', register: 'A', expected: 7, actual: null }
    ])
  })
})

describe('executeReplay verification contract', () => {
  test('state mode verifies final memory checkpoint and emits exact fields', async () => {
    const { runtime, calls, state } = createFakeRuntime()
    const replay = makeReplay({
      checkpoints: [checkpointAt(4)]
    })
    const summary = await executeReplay({ replay, runtime, verify: true })
    expect(summary).toMatchObject({
      ok: true,
      passed: true,
      framesAdvanced: 4,
      eventsApplied: 0,
      checkpointsChecked: 1,
      checkpointsSkipped: 0,
      verificationMode: 'state',
      stateVerified: true,
      finalCheckpointChecked: true,
      mismatches: []
    })
    expect(summary.warnings).toBeUndefined()
    expect(state.frame).toBe(4)
    expect(calls.some((call) => call.name === 'readMemory')).toBe(true)
  })

  test('state mode mismatch fails, preserves original index and final flag', async () => {
    const { runtime } = createFakeRuntime()
    const replay = makeReplay({
      checkpoints: [
        { frame: 1 },
        checkpointAt(2, { memory: [{ start: 0x100, end: 0x103, sha256: '0'.repeat(64) }] }),
        checkpointAt(4)
      ]
    })
    const summary = await executeReplay({ replay, runtime, verify: true })
    expect(summary).toMatchObject({
      ok: false,
      passed: false,
      checkpointsChecked: 2,
      checkpointsSkipped: 1,
      verificationMode: 'state',
      stateVerified: false,
      finalCheckpointChecked: true
    })
    expect(summary.mismatches).toHaveLength(1)
    expect(summary.firstMismatch).toMatchObject({
      frame: 2,
      checkpointIndex: 1,
      kind: 'memory',
      expected: '0'.repeat(64),
      actual: fixtureMemoryHash(0x100, 0x103)
    })
    expect(summary.warnings).toEqual(['input_replay skipped 1 empty legacy checkpoint(s)'])
  })

  test('missing actual evidence mismatches and malformed capture throws', async () => {
    const missingRuntime = createFakeRuntime({ screenshot: 'invalid' })
    const screenReplay = makeReplay({
      frames: 4,
      checkpoints: [{ frame: 4, screenSha256: TINY_PNG_ALT_SHA256 }]
    })
    await expect(
      executeReplay({ replay: screenReplay, runtime: missingRuntime.runtime, verify: true })
    ).rejects.toThrow()

    const shortRuntime = createFakeRuntime({ memory: () => [1, 2] })
    const memReplay = makeReplay({ checkpoints: [checkpointAt(4)] })
    await expect(
      executeReplay({ replay: memReplay, runtime: shortRuntime.runtime, verify: true })
    ).rejects.toThrow()

    const missingScreenComparator = compareReplayCheckpoint(
      { frame: 4, screenSha256: TINY_PNG_ALT_SHA256 },
      { frame: 4, memory: [], screenSha256: TINY_PNG_SHA256 },
      0
    )
    expect(missingScreenComparator).toMatchObject([{ kind: 'screen', actual: TINY_PNG_SHA256 }])
  })

  test('default zero meaningful checkpoints fail with exact warning and allowTimelineOnly warns', async () => {
    const { runtime, calls } = createFakeRuntime()
    const zero = await executeReplay({ replay: makeReplay(), runtime, verify: true })
    expect(zero).toMatchObject({
      ok: false,
      passed: false,
      framesAdvanced: 4,
      checkpointsChecked: 0,
      checkpointsSkipped: 0,
      verificationMode: 'timeline_only',
      stateVerified: false,
      finalCheckpointChecked: false,
      mismatches: []
    })
    expect(zero.warnings).toEqual([
      'input_replay verification found no meaningful checkpoints; add memory, screen, or register assertions or pass allowTimelineOnly: true for an explicit timeline-only pass'
    ])
    expect(calls.some((call) => call.name === 'readMemory')).toBe(false)

    const timeline = await executeReplay({
      replay: makeReplay(),
      runtime,
      verify: true,
      allowTimelineOnly: true
    })
    expect(timeline).toMatchObject({
      ok: true,
      passed: true,
      checkpointsChecked: 0,
      checkpointsSkipped: 0,
      verificationMode: 'timeline_only',
      stateVerified: false,
      finalCheckpointChecked: false,
      mismatches: []
    })
    expect(timeline.warnings).toEqual([
      'input_replay timeline-only verification passed without state assertions (allowTimelineOnly: true)'
    ])

    const emptyLegacy = makeReplay({
      checkpoints: [{ frame: 1 }, { frame: 4, memory: [], registers: {} }]
    })
    const failedEmpty = await executeReplay({ replay: emptyLegacy, runtime, verify: true })
    expect(failedEmpty).toMatchObject({
      ok: false,
      verificationMode: 'timeline_only',
      stateVerified: false,
      checkpointsChecked: 0,
      checkpointsSkipped: 2,
      finalCheckpointChecked: false
    })
    expect(failedEmpty.warnings).toEqual([
      'input_replay verification found no meaningful checkpoints; add memory, screen, or register assertions or pass allowTimelineOnly: true for an explicit timeline-only pass',
      'input_replay skipped 2 empty legacy checkpoint(s)'
    ])
    const passedEmpty = await executeReplay({
      replay: emptyLegacy,
      runtime,
      verify: true,
      allowTimelineOnly: true
    })
    expect(passedEmpty).toMatchObject({
      ok: true,
      passed: true,
      verificationMode: 'timeline_only',
      stateVerified: false,
      checkpointsSkipped: 2
    })
    expect(passedEmpty.warnings).toEqual([
      'input_replay timeline-only verification passed without state assertions (allowTimelineOnly: true)',
      'input_replay skipped 2 empty legacy checkpoint(s)'
    ])
  })

  test('missing final checkpoint warns while stateVerified remains true; skipped counts', async () => {
    const { runtime } = createFakeRuntime()
    const replay = makeReplay({
      frames: 4,
      checkpoints: [{ frame: 0 }, checkpointAt(2)]
    })
    const summary = await executeReplay({ replay, runtime, verify: true })
    expect(summary).toMatchObject({
      ok: true,
      passed: true,
      checkpointsChecked: 1,
      checkpointsSkipped: 1,
      verificationMode: 'state',
      stateVerified: true,
      finalCheckpointChecked: false
    })
    expect(summary.warnings).toEqual([
      'input_replay skipped 1 empty legacy checkpoint(s)',
      'input_replay verification checked no meaningful checkpoint at final frame 4'
    ])

    const onlyMissingFinal = await executeReplay({
      replay: makeReplay({ frames: 4, checkpoints: [checkpointAt(2)] }),
      runtime,
      verify: true
    })
    expect(onlyMissingFinal.warnings).toEqual([
      'input_replay verification checked no meaningful checkpoint at final frame 4'
    ])
  })

  test('legacy verify accepts persisted checkpoint with more than 64 memory ranges', async () => {
    const { runtime } = createFakeRuntime()
    const memory = Array.from({ length: 65 }, () => ({
      start: 0,
      end: 0,
      sha256: fixtureMemoryHash(0, 0)
    }))
    const summary = await executeReplay({
      replay: makeReplay({ checkpoints: [{ frame: 4, memory }] }),
      runtime,
      verify: true
    })
    expect(summary).toMatchObject({
      ok: true,
      passed: true,
      verificationMode: 'state',
      stateVerified: true,
      checkpointsChecked: 1,
      mismatches: []
    })
  })

  test('legacy verify accepts persisted checkpoint with memory total over 65,536 bytes', async () => {
    const { runtime } = createFakeRuntime()
    const fullRangeHash = fixtureMemoryHash(0, 0xffff)
    const summary = await executeReplay({
      replay: makeReplay({
        checkpoints: [
          {
            frame: 4,
            memory: [
              { start: 0, end: 0xffff, sha256: fullRangeHash },
              { start: 0, end: 0xffff, sha256: fullRangeHash }
            ]
          }
        ]
      }),
      runtime,
      verify: true
    })
    expect(summary).toMatchObject({
      ok: true,
      passed: true,
      verificationMode: 'state',
      stateVerified: true,
      checkpointsChecked: 1,
      mismatches: []
    })
  })

  test('legacy verify accepts persisted checkpoint with mixed-case duplicate register keys', async () => {
    const { runtime } = createFakeRuntime({ registers: { PC: 0x0801, A: 7 } })
    const summary = await executeReplay({
      replay: makeReplay({
        checkpoints: [{ frame: 4, registers: { A: 7, a: 7 } }]
      }),
      runtime,
      verify: true
    })
    expect(summary).toMatchObject({
      ok: true,
      passed: true,
      verificationMode: 'state',
      stateVerified: true,
      checkpointsChecked: 1,
      mismatches: []
    })
  })

  test('verification crop mode is legacy-aware while capture helper uses explicit crop', async () => {
    const runtimeV1 = createFakeRuntime()
    await executeReplay({
      replay: makeReplay({
        schemaVersion: 1,
        checkpoints: [{ frame: 4, screenSha256: TINY_PNG_SHA256 }]
      }),
      runtime: runtimeV1.runtime,
      verify: true
    })
    expect(runtimeV1.calls.find((call) => call.name === 'screenshot')?.args).toEqual(['legacy'])

    const runtimeV2 = createFakeRuntime()
    await executeReplay({
      replay: makeReplay({
        schemaVersion: 2,
        cropMode: undefined,
        checkpoints: [{ frame: 4, screenSha256: TINY_PNG_SHA256 }]
      }),
      runtime: runtimeV2.runtime,
      verify: true
    })
    expect(runtimeV2.calls.find((call) => call.name === 'screenshot')?.args).toEqual(['standard'])

    const runtimeStandard = createFakeRuntime()
    await executeReplay({
      replay: makeReplay({
        schemaVersion: 1,
        cropMode: 'standard',
        checkpoints: [{ frame: 4, screenSha256: TINY_PNG_SHA256 }]
      }),
      runtime: runtimeStandard.runtime,
      verify: true
    })
    expect(runtimeStandard.calls.find((call) => call.name === 'screenshot')?.args).toEqual([
      'standard'
    ])
    expect(tinyPngAlt().length).toBeGreaterThan(0)
  })

  test('play remains unchanged and ignores checkpoint verification', async () => {
    const { runtime, calls } = createFakeRuntime()
    const summary = await executeReplay({
      replay: makeReplay({ checkpoints: [checkpointAt(4)] }),
      runtime,
      verify: false
    })
    expect(summary).toEqual({
      ok: true,
      framesAdvanced: 4,
      eventsApplied: 0,
      checkpointsChecked: 0
    })
    expect(summary.verificationMode).toBeUndefined()
    expect(summary.stateVerified).toBeUndefined()
    expect(summary.checkpointsSkipped).toBeUndefined()
    expect(summary.finalCheckpointChecked).toBeUndefined()
    expect(summary.warnings).toBeUndefined()
    expect(calls.some((call) => call.name === 'readMemory')).toBe(false)
  })

  test('core verification does not honor force or allowDifferentBuild bypasses', async () => {
    const { runtime } = createFakeRuntime()
    const mismatchReplay = makeReplay({
      checkpoints: [checkpointAt(4, { memory: [{ start: 0x100, end: 0x103, sha256: '0'.repeat(64) }] })]
    })
    const mismatch = await executeReplay({
      replay: mismatchReplay,
      runtime,
      verify: true,
      force: true,
      allowDifferentBuild: true
    } as Parameters<typeof executeReplay>[0])
    expect(mismatch.ok).toBe(false)
    expect(mismatch.stateVerified).toBe(false)

    const timeline = await executeReplay({
      replay: makeReplay(),
      runtime,
      verify: true,
      force: true,
      allowDifferentBuild: true
    } as Parameters<typeof executeReplay>[0])
    expect(timeline.ok).toBe(false)
    expect(timeline.verificationMode).toBe('timeline_only')
  })
})

describe('ReplayRecorder exact frames, cap, input guard, desync and finalize', () => {
  test('uses exact current relative frame and meaningful checkpoint assertions', async () => {
    const { recorder } = makeRecorder({ startAbsoluteFrame: 100 })
    expect(recorder.checkpointCount).toBe(0)
    expect(recorder.currentRelativeFrame).toBe(0)
    expect(recorder.currentFrame).toBe(0)

    await recorder.observeFrameAdvance({ framesAdvanced: 2, frameBefore: 100, frameAfter: 102 })
    expect(recorder.currentRelativeFrame).toBe(2)
    expect(() => recorder.addCheckpoint({ frame: 1, screenSha256: TINY_PNG_SHA256 })).toThrow()
    expect(() => recorder.addCheckpoint({ frame: 3, screenSha256: TINY_PNG_SHA256 })).toThrow()
    expect(() => recorder.addCheckpoint({ frame: 2 })).toThrow()
    expect(() => recorder.addCheckpoint({ frame: 2, memory: [] })).toThrow()
    expect(() => recorder.addCheckpoint({ frame: 2, registers: {} })).toThrow()
    recorder.addCheckpoint({ frame: 2, screenSha256: TINY_PNG_SHA256 })
    expect(recorder.checkpointCount).toBe(1)

    await recorder.observeFrameAdvance({ framesAdvanced: 1, frameBefore: 102, frameAfter: 103 })
    expect(() => recorder.addCheckpoint({ frame: 2, screenSha256: TINY_PNG_SHA256 })).toThrow()
    recorder.addCheckpoint({ frame: 3, memory: [{ start: 0, end: 1, sha256: fixtureMemoryHash(0, 1) }] })
    expect(recorder.checkpointCount).toBe(2)
  })

  test('rejects frame beyond maxFrames and enforces live cap 1024', () => {
    const { recorder } = makeRecorder({ maxFrames: 4 })
    const beyond = makeRecorder({ maxFrames: 2 })
    beyond.recorder.observeFrameAdvance({ framesAdvanced: 1, frameBefore: 100, frameAfter: 101 })
    expect(() =>
      beyond.recorder.addCheckpoint({ frame: 2, screenSha256: TINY_PNG_SHA256 })
    ).toThrow()
    expect(beyond.recorder.checkpointCount).toBe(0)

    for (let index = 0; index < MAX_LIVE_REPLAY_CHECKPOINTS; index += 1) {
      recorder.addCheckpoint({ frame: 0, screenSha256: TINY_PNG_SHA256 })
    }
    expect(recorder.checkpointCount).toBe(MAX_LIVE_REPLAY_CHECKPOINTS)
    expect(() =>
      recorder.addCheckpoint({ frame: 0, screenSha256: TINY_PNG_SHA256 })
    ).toThrow(/1024|at most/i)
  })

  test('assertInputAllowed blocks same-frame input but allows frame advancement off it', async () => {
    const { recorder } = makeRecorder({ startAbsoluteFrame: 100 })
    expect(recorder.assertInputAllowed(100)).toBeUndefined()
    expect(() => recorder.assertInputAllowed(101)).toThrow()
    expect(() => recorder.assertInputAllowed(99)).toThrow()

    await recorder.observeFrameAdvance({ framesAdvanced: 2, frameBefore: 100, frameAfter: 102 })
    recorder.addCheckpoint({ frame: 2, screenSha256: TINY_PNG_SHA256 })
    expect(() => recorder.assertInputAllowed(102)).toThrow(/checkpoint|frame/i)
    expect(() => recorder.assertInputAllowed(101)).toThrow()
    await recorder.observeFrameAdvance({ framesAdvanced: 1, frameBefore: 102, frameAfter: 103 })
    expect(recorder.assertInputAllowed(103)).toBeUndefined()
    expect(() => recorder.assertInputAllowed(104)).toThrow()
  })

  test('stopped and desynchronized recorders reject input and checkpoints', async () => {
    const { recorder, store } = makeRecorder()
    recorder.addCheckpoint({ frame: 0, screenSha256: TINY_PNG_SHA256 })
    recorder.markDesynced()
    expect(recorder.desynced).toBe(true)
    expect(() => recorder.assertInputAllowed(100)).toThrow(/desynchronized/i)
    expect(() => recorder.addCheckpoint({ frame: 0, screenSha256: TINY_PNG_SHA256 })).toThrow(
      /desynchronized/i
    )
    const result = await recorder.stop('test-stop')
    expect(result.replay.checkpoints).toHaveLength(1)
    expect(() => recorder.addCheckpoint({ frame: 0, screenSha256: TINY_PNG_SHA256 })).toThrow(
      /stopped/i
    )
    expect(() => recorder.assertInputAllowed(100)).toThrow(/stopped/i)
    expect(existsSync(join(store.root, 'replays', `${result.replay.id}.json`))).toBe(true)
  })

  test('finalize preserves accepted checkpoints and rejects invariant violation without artifact mutation', async () => {
    const { recorder, store } = makeRecorder({ maxFrames: 4 })
    await recorder.observeFrameAdvance({ framesAdvanced: 2, frameBefore: 100, frameAfter: 102 })
    recorder.addCheckpoint({ frame: 2, screenSha256: TINY_PNG_SHA256 })
    await recorder.observeFrameAdvance({ framesAdvanced: 2, frameBefore: 102, frameAfter: 104 })
    const normal = await recorder.stop('test')
    expect(normal.replay.frames).toBe(4)
    expect(normal.replay.checkpoints.map((entry) => entry.frame)).toEqual([2])

    const broken = makeRecorder({ maxFrames: 4 })
    broken.recorder.addCheckpoint({ frame: 0, screenSha256: TINY_PNG_SHA256 })
    const internals = broken.recorder as unknown as { checkpoints: ReplayCheckpoint[] }
    internals.checkpoints.push({ frame: 99, screenSha256: TINY_PNG_SHA256 })
    await expect(broken.recorder.stop('broken')).rejects.toThrow(/checkpoint|frame/i)
    expect(existsSync(join(broken.store.root, 'replays', 'replay.json'))).toBe(false)
    expect(existsSync(join(broken.store.root, 'replays'))).toBe(false)
  })
})
