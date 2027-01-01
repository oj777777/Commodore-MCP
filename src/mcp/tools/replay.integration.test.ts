// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { requireViceWhenDemanded } from '../../core/tests/helpers/viceCapability'
import { withViceLock } from '../../core/tests/helpers/viceLock'
import { ArtifactStore } from '../../core/main/vice/artifacts'
import { computeBuildIdentity } from '../../core/main/build/identity'
import { storeBuild } from '../../core/main/vice/buildStore'
import {
  compareReplayCheckpoint,
  executeReplay,
  sha256Hex,
  writeReplayArtifact,
  type InputReplay,
  type ReplayCheckpoint
} from '../../core/main/vice/replay'
import {
  FIXTURE_ENTRY_ADDRESS,
  FIXTURE_EXPECTED,
  FIXTURE_BREAKPOINT_PC,
  FIXTURE_MEMORY_RANGE,
  seedFixtureBuild
} from '../../core/tests/helpers/replayFixture'
import {
  createFakeReplayRuntime,
  malformedCaptureRuntimes,
  missingActualEvidence
} from '../../core/tests/helpers/fakeReplayHooks'
import { TINY_PNG_SHA256 } from '../../core/tests/helpers/tinyPng'
import type { BuildIdentity } from '../../core/shared/types'
import { McpSession } from '../session'
import { inputReplayTool } from './replay'
import type { McpToolContext } from './types'

// Executable marker required by scripts/check-required-tests.mjs.
const hasRealVice = await requireViceWhenDemanded()

const ZERO_WARNING =
  'input_replay verification found no meaningful checkpoints; add memory, screen, or register assertions or pass allowTimelineOnly: true for an explicit timeline-only pass'
const TIMELINE_WARNING =
  'input_replay timeline-only verification passed without state assertions (allowTimelineOnly: true)'

interface ReplayFixtureEnv {
  root: string
  projectDir: string
  store: ArtifactStore
  session: McpSession
  identity: BuildIdentity
  call: (args: unknown) => Promise<Record<string, unknown>>
}

function decodeScreenshotDataUrl(dataUrl: string): Buffer {
  const prefix = 'data:image/png;base64,'
  if (!dataUrl.startsWith(prefix)) throw new Error('Expected a PNG data URL.')
  return Buffer.from(dataUrl.slice(prefix.length), 'base64')
}

async function withReplayFixture(run: (env: ReplayFixtureEnv) => Promise<void>): Promise<void> {
  await withViceLock('replay integration fixture', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cs-replay-integration-'))
    const projectDir = join(root, 'project')
    mkdirSync(join(projectDir, 'build'), { recursive: true })
    writeFileSync(
      join(projectDir, 'commodore-studio.json'),
      JSON.stringify({
        schemaVersion: 1,
        name: 'replay-fixture',
        machine: 'c64',
        toolchain: '64tass'
      })
    )
    const store = new ArtifactStore({
      projectDir,
      root: join(root, 'artifacts'),
      projectWrite: false
    })
    const { identity, stored } = await seedFixtureBuild(store, projectDir)
    const session = new McpSession({
      projectDir,
      headless: true,
      permissions: new Set(['read', 'emulator-control']),
      artifactDir: join(root, 'artifacts')
    })
    session.artifacts = store
    session.vice.setArtifactStore(store)
    session.recordBuild({
      ok: true,
      problems: [],
      artifacts: { prg: stored.prgPath, build: identity }
    })
    const tool = inputReplayTool()
    const context: McpToolContext = {
      session,
      signal: new AbortController().signal,
      tools: new Map()
    }
    const call = async (args: unknown): Promise<Record<string, unknown>> => {
      const parsed = tool.parse(args)
      return (await tool.execute(parsed, context)) as Record<string, unknown>
    }
    try {
      await session.vice.start({
        machine: 'c64',
        prgPath: stored.prgPath,
        headless: true,
        textMonitor: true,
        videoStandard: 'pal',
        crop: 'standard',
        build: identity,
        buildStore: store,
        runAddress: FIXTURE_ENTRY_ADDRESS,
        breakpointAddr: FIXTURE_ENTRY_ADDRESS
      })
      await session.vice.runToEntry(10_000)
      await session.vice.run()
      const aligned = await session.control.frameAdvance({ count: 0, align: true, resume: false })
      expect(aligned.completed).toBe(true)
      const settled = await session.control.frameAdvance({
        count: FIXTURE_EXPECTED.finalFrame,
        align: false,
        resume: false
      })
      expect(settled.completed).toBe(true)
      expect(settled.framesAdvanced).toBe(FIXTURE_EXPECTED.finalFrame)
      await run({ root, projectDir, store, session, identity, call })
    } finally {
      await session.vice.stop().catch(() => undefined)
      rmSync(root, { recursive: true, force: true })
    }
  })
}

function fixtureCheckpoint(overrides: Partial<ReplayCheckpoint> = {}): ReplayCheckpoint {
  return {
    frame: FIXTURE_EXPECTED.finalFrame,
    memory: [{ ...FIXTURE_MEMORY_RANGE, sha256: FIXTURE_EXPECTED.memory.sha256 }],
    screenSha256: FIXTURE_EXPECTED.screenPng.sha256,
    registers: { ...FIXTURE_EXPECTED.registers },
    ...overrides
  }
}

function fixtureReplay(
  identity: BuildIdentity,
  id: string,
  checkpoints: ReplayCheckpoint[] = [fixtureCheckpoint()]
): InputReplay {
  return {
    schemaVersion: 1,
    id,
    createdAt: '2026-01-01T00:00:00.000Z',
    serverVersion: '4.0.2',
    build: identity,
    machine: 'c64',
    videoStandard: 'PAL',
    boundaryLine: 250,
    start: { kind: 'fresh' },
    frames: FIXTURE_EXPECTED.finalFrame,
    events: [],
    checkpoints
  }
}

async function seedOtherBuild(env: ReplayFixtureEnv): Promise<BuildIdentity> {
  const prg = Buffer.from([0x01, 0x08, 0xea, 0x60])
  const identity = computeBuildIdentity({
    projectDir: env.projectDir,
    entryFile: 'other.asm',
    machine: 'c64',
    toolchain: '64tass',
    prg,
    labels: { main: 0x0801 },
    entryAddress: 0x0801,
    createdAt: '2026-01-01T00:00:00.000Z',
    serverVersion: '4.0.2'
  })
  await storeBuild(env.store, identity, prg, { main: 0x0801 })
  return identity
}

async function startFixtureRecording(
  env: ReplayFixtureEnv,
  id: string
): Promise<Record<string, unknown>> {
  await env.session.vice.run()
  const started = await env.call({ action: 'record_start', id, maxFrames: FIXTURE_EXPECTED.maxFrames })
  expect(started).toMatchObject({ action: 'record_start', recording: true, id })
  const advanced = await env.session.control.frameAdvance({
    count: FIXTURE_EXPECTED.finalFrame,
    align: false,
    resume: false
  })
  expect(advanced.completed).toBe(true)
  expect(advanced.framesAdvanced).toBe(FIXTURE_EXPECTED.finalFrame)
  return started
}

test.skipIf(!hasRealVice)(
  'scenario 1: records memory/screen/registers at final frame, captures read-only, verifies isolated, play unchanged',
  async () => {
    await withReplayFixture(async (env) => {
      await startFixtureRecording(env, 'fixture-rec')

      const frameBefore = env.session.control.frame
      const timingBefore = await env.session.control.timing()
      const registersBefore = await env.session.vice.registers()
      const memoryBefore = Buffer.from(
        await env.session.vice.readMemory(FIXTURE_MEMORY_RANGE.start, FIXTURE_MEMORY_RANGE.end)
      )
      const screenBefore = decodeScreenshotDataUrl(
        await env.session.vice.refreshScreenshot({ crop: 'standard' })
      )
      expect(sha256Hex(memoryBefore)).toBe(FIXTURE_EXPECTED.memory.sha256)
      expect(sha256Hex(screenBefore)).toBe(FIXTURE_EXPECTED.screenPng.sha256)
      expect(screenBefore.length).toBe(FIXTURE_EXPECTED.screenPng.bytes)

      const checkpointScreen = await env.call({
        action: 'record_checkpoint',
        id: 'fixture-rec',
        checkpoint: {
          memory: [{ start: FIXTURE_MEMORY_RANGE.start, end: FIXTURE_MEMORY_RANGE.end }],
          screen: true,
          registers: ['A', 'X', 'Y', 'FL']
        }
      })
      expect(Object.keys(checkpointScreen).sort()).toEqual([
        'action',
        'checkpoint',
        'checkpointCount',
        'frame',
        'id',
        'ok'
      ])
      expect(checkpointScreen).toMatchObject({
        action: 'record_checkpoint',
        ok: true,
        id: 'fixture-rec',
        frame: FIXTURE_EXPECTED.finalFrame,
        checkpointCount: 1,
        checkpoint: {
          frame: FIXTURE_EXPECTED.finalFrame,
          memory: [
            {
              start: FIXTURE_MEMORY_RANGE.start,
              end: FIXTURE_MEMORY_RANGE.end,
              sha256: FIXTURE_EXPECTED.memory.sha256
            }
          ],
          screenSha256: FIXTURE_EXPECTED.screenPng.sha256,
          registers: { ...FIXTURE_EXPECTED.registers }
        }
      })

      const timingAfter = await env.session.control.timing()
      const registersAfter = await env.session.vice.registers()
      const memoryAfter = Buffer.from(
        await env.session.vice.readMemory(FIXTURE_MEMORY_RANGE.start, FIXTURE_MEMORY_RANGE.end)
      )
      const screenAfter = decodeScreenshotDataUrl(
        await env.session.vice.refreshScreenshot({ crop: 'standard' })
      )
      expect(env.session.control.frame).toBe(frameBefore)
      expect(timingAfter).toEqual(timingBefore)
      expect(registersAfter).toEqual(registersBefore)
      expect(memoryAfter.equals(memoryBefore)).toBe(true)
      expect(screenAfter.equals(screenBefore)).toBe(true)
      expect(env.session.vice.state).toBe('stopped')

      const stopped = await env.call({ action: 'record_stop', id: 'fixture-rec' })
      expect(stopped).toMatchObject({
        action: 'record_stop',
        id: 'fixture-rec',
        checkpointCount: 1,
        frames: FIXTURE_EXPECTED.finalFrame,
        warnings: []
      })

      const verified = await env.call({
        action: 'verify',
        id: 'fixture-rec',
        target: 'isolated'
      })
      expect(verified).toMatchObject({
        action: 'verify',
        ok: true,
        passed: true,
        verificationMode: 'state',
        stateVerified: true,
        finalCheckpointChecked: true,
        checkpointsChecked: 1,
        checkpointsSkipped: 0,
        framesRequested: FIXTURE_EXPECTED.finalFrame,
        framesAdvanced: FIXTURE_EXPECTED.finalFrame,
        warnings: [],
        mismatches: []
      })
      expect(verified.firstMismatch).toBeUndefined()

      const played = await env.call({ action: 'play', id: 'fixture-rec', target: 'isolated' })
      expect(played).toMatchObject({
        action: 'play',
        ok: true,
        framesAdvanced: FIXTURE_EXPECTED.finalFrame
      })
      expect(played).not.toHaveProperty('verificationMode')
      expect(played).not.toHaveProperty('stateVerified')
      expect(played).not.toHaveProperty('checkpointsSkipped')
      expect(played).not.toHaveProperty('finalCheckpointChecked')
    })
  },
  300_000
)

test.skipIf(!hasRealVice)(
  'scenario 2: mutated expected evidence fails with first mismatch and cannot be hidden by force/allowDifferentBuild',
  async () => {
    await withReplayFixture(async (env) => {
      const mutatedMemory = fixtureReplay(env.identity, 'mut-memory', [
        fixtureCheckpoint({
          memory: [{ ...FIXTURE_MEMORY_RANGE, sha256: '0'.repeat(64) }]
        })
      ])
      await writeReplayArtifact(env.store, mutatedMemory)
      const memoryResult = await env.call({
        action: 'verify',
        id: 'mut-memory',
        target: 'isolated'
      })
      expect(memoryResult).toMatchObject({
        ok: false,
        passed: false,
        verificationMode: 'state',
        stateVerified: false,
        finalCheckpointChecked: true,
        checkpointsChecked: 1,
        firstMismatch: {
          frame: FIXTURE_EXPECTED.finalFrame,
          checkpointIndex: 0,
          kind: 'memory',
          start: FIXTURE_MEMORY_RANGE.start,
          end: FIXTURE_MEMORY_RANGE.end,
          expected: '0'.repeat(64),
          actual: FIXTURE_EXPECTED.memory.sha256
        }
      })

      const mutatedScreen = fixtureReplay(env.identity, 'mut-screen', [
        fixtureCheckpoint({ screenSha256: '1'.repeat(64) })
      ])
      await writeReplayArtifact(env.store, mutatedScreen)
      const screenResult = await env.call({
        action: 'verify',
        id: 'mut-screen',
        target: 'isolated'
      })
      expect(screenResult).toMatchObject({
        ok: false,
        passed: false,
        stateVerified: false,
        firstMismatch: {
          frame: FIXTURE_EXPECTED.finalFrame,
          checkpointIndex: 0,
          kind: 'screen',
          expected: '1'.repeat(64),
          actual: FIXTURE_EXPECTED.screenPng.sha256
        }
      })

      const mutatedRegister = fixtureReplay(env.identity, 'mut-register', [
        fixtureCheckpoint({
          registers: { ...FIXTURE_EXPECTED.registers, A: FIXTURE_EXPECTED.registers.A + 1 }
        })
      ])
      await writeReplayArtifact(env.store, mutatedRegister)
      const registerResult = await env.call({
        action: 'verify',
        id: 'mut-register',
        target: 'isolated'
      })
      expect(registerResult).toMatchObject({
        ok: false,
        passed: false,
        stateVerified: false,
        firstMismatch: {
          frame: FIXTURE_EXPECTED.finalFrame,
          checkpointIndex: 0,
          kind: 'register',
          register: 'A',
          expected: FIXTURE_EXPECTED.registers.A + 1,
          actual: FIXTURE_EXPECTED.registers.A
        }
      })

      const forced = await env.call({
        action: 'verify',
        id: 'mut-memory',
        target: 'isolated',
        force: true
      })
      expect(forced).toMatchObject({ ok: false, passed: false, stateVerified: false })
      expect(forced.mismatches).toHaveLength(1)

      const otherIdentity = await seedOtherBuild(env)
      const allowed = await env.call({
        action: 'verify',
        id: 'mut-memory',
        target: 'isolated',
        buildId: otherIdentity.buildId,
        allowDifferentBuild: true
      })
      expect(allowed).toMatchObject({
        ok: false,
        passed: false,
        stateVerified: false,
        buildMismatch: true
      })
      expect(allowed.warnings).toEqual(
        expect.arrayContaining([expect.stringContaining(otherIdentity.buildId)])
      )
      expect(allowed.mismatches).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            frame: FIXTURE_EXPECTED.finalFrame,
            checkpointIndex: 0,
            kind: 'memory',
            expected: '0'.repeat(64)
          })
        ])
      )
    })
  },
  300_000
)

test.skipIf(!hasRealVice)(
  'scenario 3: legacy zero/empty checkpoints fail by default and warn only with allowTimelineOnly',
  async () => {
    await withReplayFixture(async (env) => {
      await writeReplayArtifact(env.store, fixtureReplay(env.identity, 'legacy-zero', []))
      const zeroFailed = await env.call({
        action: 'verify',
        id: 'legacy-zero',
        target: 'isolated'
      })
      expect(zeroFailed).toMatchObject({
        ok: false,
        passed: false,
        verificationMode: 'timeline_only',
        stateVerified: false,
        finalCheckpointChecked: false,
        checkpointsChecked: 0,
        checkpointsSkipped: 0,
        mismatches: [],
        warnings: [ZERO_WARNING]
      })
      const zeroAllowed = await env.call({
        action: 'verify',
        id: 'legacy-zero',
        target: 'isolated',
        allowTimelineOnly: true
      })
      expect(zeroAllowed).toMatchObject({
        ok: true,
        passed: true,
        verificationMode: 'timeline_only',
        stateVerified: false,
        finalCheckpointChecked: false,
        warnings: [TIMELINE_WARNING]
      })

      const emptyReplay = fixtureReplay(env.identity, 'legacy-empty', [
        { frame: 0 },
        { frame: FIXTURE_EXPECTED.finalFrame }
      ])
      await writeReplayArtifact(env.store, emptyReplay)
      const emptyFailed = await env.call({
        action: 'verify',
        id: 'legacy-empty',
        target: 'isolated'
      })
      expect(emptyFailed).toMatchObject({
        ok: false,
        passed: false,
        verificationMode: 'timeline_only',
        stateVerified: false,
        finalCheckpointChecked: false,
        checkpointsChecked: 0,
        checkpointsSkipped: 2,
        warnings: [ZERO_WARNING, 'input_replay skipped 2 empty legacy checkpoint(s)']
      })
      const emptyAllowed = await env.call({
        action: 'verify',
        id: 'legacy-empty',
        target: 'isolated',
        allowTimelineOnly: true
      })
      expect(emptyAllowed).toMatchObject({
        ok: true,
        passed: true,
        verificationMode: 'timeline_only',
        stateVerified: false,
        checkpointsSkipped: 2,
        warnings: [TIMELINE_WARNING, 'input_replay skipped 2 empty legacy checkpoint(s)']
      })

      const mixedReplay = fixtureReplay(env.identity, 'legacy-mixed', [
        { frame: 0 },
        fixtureCheckpoint()
      ])
      await writeReplayArtifact(env.store, mixedReplay)
      const mixed = await env.call({
        action: 'verify',
        id: 'legacy-mixed',
        target: 'isolated'
      })
      expect(mixed).toMatchObject({
        ok: true,
        passed: true,
        verificationMode: 'state',
        stateVerified: true,
        finalCheckpointChecked: true,
        checkpointsChecked: 1,
        checkpointsSkipped: 1,
        mismatches: [],
        warnings: ['input_replay skipped 1 empty legacy checkpoint(s)']
      })
    })
  },
  300_000
)

test.skipIf(!hasRealVice)(
  'scenario 4: missing/malformed evidence injected into real or fake adapters never passes',
  async () => {
    await withReplayFixture(async (env) => {
      await startFixtureRecording(env, 'malformed-rec')

      const readSpy = vi
        .spyOn(env.session.vice, 'readMemory')
        .mockResolvedValueOnce([1, 2, 3])
      await expect(
        env.call({
          action: 'record_checkpoint',
          checkpoint: {
            memory: [{ start: FIXTURE_MEMORY_RANGE.start, end: FIXTURE_MEMORY_RANGE.end }]
          }
        })
      ).rejects.toThrow(/memory|length|bytes/i)
      readSpy.mockRestore()

      const screenshotSpy = vi
        .spyOn(env.session.vice, 'refreshScreenshot')
        .mockResolvedValueOnce(
          `data:image/png;base64,${Buffer.from('PNG').toString('base64')}`
        )
      await expect(
        env.call({ action: 'record_checkpoint', checkpoint: { screen: true } })
      ).rejects.toThrow(/png/i)
      screenshotSpy.mockRestore()

      await expect(
        env.call({ action: 'record_checkpoint', checkpoint: { registers: ['ZZZ'] } })
      ).rejects.toThrow(/register/i)

      const stopped = await env.call({ action: 'record_stop', id: 'malformed-rec' })
      expect(stopped).toMatchObject({
        checkpointCount: 0,
        warnings: [
          'input_replay recording has no meaningful checkpoints; add memory, screen, or register assertions before record_stop'
        ]
      })
      const stored = JSON.parse(readFileSync(String(stopped.path), 'utf8')) as InputReplay
      expect(stored.checkpoints).toEqual([])

      const expectedCheckpoint: ReplayCheckpoint = {
        frame: 0,
        memory: [{ start: 0, end: 3, sha256: 'a'.repeat(64) }],
        screenSha256: TINY_PNG_SHA256,
        registers: { A: 7 }
      }
      const missing = compareReplayCheckpoint(
        expectedCheckpoint,
        missingActualEvidence(0),
        0
      )
      expect(missing.map((entry) => entry.kind).sort()).toEqual([
        'memory',
        'register',
        'screen'
      ])
      const inherited = Object.create({ A: 7 }) as Record<string, number>
      expect(
        compareReplayCheckpoint(
          { frame: 0, registers: { A: 7 } },
          { frame: 0, memory: [], registers: inherited },
          0
        )
      ).toMatchObject([{ kind: 'register', actual: null }])

      for (const malformed of malformedCaptureRuntimes()) {
        const replay = fixtureReplay(env.identity, `malformed-${malformed.name}`, [
          {
            frame: 0,
            memory: [{ start: 0, end: 3, sha256: 'a'.repeat(64) }],
            screenSha256: TINY_PNG_SHA256,
            registers: { A: 7 }
          }
        ])
        replay.frames = 0
        await expect(
          executeReplay({ replay, runtime: malformed.runtime, verify: true }),
          malformed.name
        ).rejects.toThrow()
      }
      const missingRuntime = createFakeReplayRuntime({
        screenshot: 'invalid'
      }).runtime
      const missingReplay = fixtureReplay(env.identity, 'malformed-extra', [
        { frame: 0, screenSha256: TINY_PNG_SHA256 }
      ])
      missingReplay.frames = 0
      await expect(
        executeReplay({ replay: missingReplay, runtime: missingRuntime, verify: true })
      ).rejects.toThrow()
    })
  },
  300_000
)

test.skipIf(!hasRealVice)(
  'scenario 5: same-frame input rejects pre-write; foreign breakpoint press rolls back and invalidates',
  async () => {
    await withReplayFixture(async (env) => {
      await startFixtureRecording(env, 'guard-rec')
      await env.call({
        action: 'record_checkpoint',
        checkpoint: { screen: true }
      })
      const setJoyportSpy = vi.spyOn(env.session.vice, 'setJoyport')
      const frameBefore = env.session.control.frame
      await expect(
        env.session.control.joystick({ port: 2, action: 'press', frames: 1, fire: true })
      ).rejects.toThrow(/checkpoint|advance/i)
      expect(setJoyportSpy).not.toHaveBeenCalled()
      expect(env.session.control.frame).toBe(frameBefore)
      expect(env.session.control.heldJoystickPortsInUse()).toEqual([])
      expect(env.session.vice.state).toBe('stopped')

      const advanced = await env.session.control.frameAdvance({
        count: 1,
        align: false,
        resume: false
      })
      expect(advanced.completed).toBe(true)
      expect(advanced.framesAdvanced).toBe(1)
      setJoyportSpy.mockClear()
      await env.session.vice.setBreakpoint(FIXTURE_BREAKPOINT_PC)
      const beforeFailure = env.session.control.frame
      await expect(
        env.session.control.joystick({ port: 2, action: 'press', frames: 2, fire: true })
      ).rejects.toThrow(/partial advance|breakpoint|checkpoint/i)
      expect(env.session.control.frame).toBeLessThan(beforeFailure + 2)
      expect(env.session.control.heldJoystickPortsInUse()).toEqual([])
      expect(env.session.vice.state).toBe('stopped')
      const writes = setJoyportSpy.mock.calls.map((call) => call[1])
      expect(writes.length).toBeGreaterThan(0)
      expect(writes.at(-1)).toBe(0x1f)
      const device = await env.session.vice.getResource('JoyPort2Device')
      expect(Number(device.value)).not.toBe(37)

      await expect(
        env.call({
          action: 'record_checkpoint',
          checkpoint: { screen: true }
        })
      ).rejects.toThrow(/desynchronized/i)
      const stopped = await env.call({ action: 'record_stop', id: 'guard-rec' })
      expect(stopped).toMatchObject({
        checkpointCount: 1,
        warnings: ['input_replay recording has no meaningful checkpoint at final frame 5']
      })
      const stored = JSON.parse(readFileSync(String(stopped.path), 'utf8')) as InputReplay
      expect(stored.checkpoints.map((entry) => entry.frame)).toEqual([
        FIXTURE_EXPECTED.finalFrame
      ])
      expect(stored.events).toEqual([])
    })
  },
  300_000
)
