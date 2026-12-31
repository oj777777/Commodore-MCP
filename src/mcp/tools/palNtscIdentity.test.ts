// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { BuildIdentity, BuildResult, ViceSessionState } from '../../core/shared/types'
import { computeBuildIdentity } from '../../core/main/build/identity'
import { ArtifactStore } from '../../core/main/vice/artifacts'
import { storeBuild } from '../../core/main/vice/buildStore'
import type { ViceRegisterMap } from '../../core/main/vice/client'
import type { PalNtscSession } from '../../core/main/vice/palNtsc'
import type { StopInfo, ViceSessionStartOptions } from '../../core/main/vice/session'
import type { McpSession } from '../session'
import { palNtscTestTool } from './palNtsc'
import type { McpToolContext } from './types'

function makePrg(loadAddress: number, payload: Buffer | number): Buffer {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.alloc(payload, 0xea)
  const header = Buffer.alloc(2)
  header.writeUInt16LE(loadAddress, 0)
  return Buffer.concat([header, body])
}

class FakeSession implements PalNtscSession {
  readonly startOptions: ViceSessionStartOptions[] = []
  readonly stopCalls: number[] = []
  readonly createdCheckpoints: Array<{
    id: number
    options: Parameters<PalNtscSession['setCheckpoint']>[0]
  }> = []
  readonly conditions: Array<{ checkpoint: number; expression: string }> = []
  line = 100
  tickStops?: number
  private tickCheckpoint?: number
  private tickPc = 0x0801
  private frameCheckpoint?: number
  private tickCount = 0
  private entryReturned = false
  private cycle = 0
  private boundaryCheckpoint = 0
  private entryCheckpoint?: number
  private entryPc = 0x0801
  private targetLine = 250
  private pending?: { resolve: (stop: StopInfo) => void }

  get checkpoint(): number | undefined {
    return this.entryCheckpoint
  }

  async start(options: ViceSessionStartOptions): Promise<void> {
    this.startOptions.push(options)
    this.line = 100
    this.entryCheckpoint = options.breakpointAddr !== undefined ? 1000 : undefined
    this.entryPc = options.breakpointAddr ?? 0x0801
  }

  async stop(): Promise<void> {
    this.stopCalls.push(Date.now())
  }

  async registers(): Promise<ViceRegisterMap> {
    return { PC: this.entryPc, LIN: this.line, CYC: this.cycle }
  }

  async setCheckpoint(options: Parameters<PalNtscSession['setCheckpoint']>[0]): Promise<number> {
    this.boundaryCheckpoint += 1
    const id = this.boundaryCheckpoint
    this.createdCheckpoints.push({ id, options })
    if (options.operation === 0x02 || (options.operation === 0x04 && options.end !== 0xffff)) {
      if (this.tickCheckpoint === undefined) {
        this.tickCheckpoint = id
        this.tickPc = options.start
      }
    } else if (options.operation === 0x04 && options.start === 0x0000 && options.end === 0xffff) {
      this.frameCheckpoint = id
    }
    return id
  }

  async setCondition(checkpoint: number, expression: string): Promise<void> {
    this.conditions.push({ checkpoint, expression })
    const match = /\$([0-9a-f]+)$/i.exec(expression)
    this.targetLine = match ? Number.parseInt(match[1], 16) : 250
  }

  async removeBreakpoint(checkpoint: number): Promise<void> {
    if (this.entryCheckpoint === checkpoint) this.entryCheckpoint = undefined
  }

  waitForStop(): Promise<StopInfo> {
    return new Promise<StopInfo>((resolve) => {
      this.pending = { resolve }
    })
  }

  async run(): Promise<void> {
    if (!this.pending) throw new Error('run without wait')
    const pending = this.pending
    this.pending = undefined
    if (this.entryCheckpoint !== undefined && !this.entryReturned) {
      this.entryReturned = true
      this.entryPc = this.startOptions[0]?.breakpointAddr ?? 0x0801
      pending.resolve({
        registers: await this.registers(),
        pc: this.entryPc,
        checkpoint: this.entryCheckpoint,
        seq: 0,
        cause: 'checkpoint',
        source: 'entry'
      })
      return
    }
    if (this.tickStops !== undefined) {
      if (this.tickCount >= this.tickStops) throw new Error('tick script exhausted')
      this.tickCount += 1
      this.cycle += 1
      this.entryPc = this.tickPc
      pending.resolve({
        registers: await this.registers(),
        pc: this.tickPc,
        checkpoint: this.tickCheckpoint ?? this.boundaryCheckpoint,
        seq: 0,
        cause: 'checkpoint',
        source: 'target-checkpoint'
      })
      return
    }
    this.line = this.targetLine
    this.entryPc = 0x0801
    pending.resolve({
      registers: await this.registers(),
      pc: 0x0801,
      checkpoint: this.frameCheckpoint ?? this.boundaryCheckpoint,
      seq: 0,
      cause: 'checkpoint',
      source: 'target-checkpoint'
    })
  }

  async step(): Promise<void> {
    await Promise.resolve()
  }

  async refreshScreenshot(options?: { crop?: 'legacy' | 'standard' }): Promise<string> {
    void options
    return 'data:image/png;base64,AAAA'
  }

  async readMemory(start: number, end: number): Promise<number[]> {
    return new Array<number>(end - start + 1).fill(0x42)
  }
}

interface BuildFixture {
  identity: BuildIdentity
  prg: Buffer
  storedPrgPath: string
  conveniencePath: string
  result: BuildResult
}

class Harness {
  readonly root = mkdtempSync(join(tmpdir(), 'cs-palntsc-identity-'))
  readonly projectDir = join(this.root, 'project')
  readonly store: ArtifactStore
  readonly vice: {
    state: ViceSessionState
    live: boolean
    runningBuild?: BuildIdentity
    loadingMethod?: 'prg' | 'hot_reload'
    lastOptions?: ViceSessionStartOptions
    start: ReturnType<typeof vi.fn>
    stop: ReturnType<typeof vi.fn>
    run: ReturnType<typeof vi.fn>
  }
  lastBuild?: BuildResult
  readonly sessions: FakeSession[] = []
  readonly createSession = vi.fn(() => {
    const session = new FakeSession()
    session.tickStops = this.tickStops
    this.sessions.push(session)
    return session
  })
  readonly tool = palNtscTestTool({ createSession: this.createSession })

  constructor(readonly tickStops?: number) {
    mkdirSync(join(this.projectDir, 'build'), { recursive: true })
    this.store = new ArtifactStore({
      projectDir: this.projectDir,
      root: join(this.root, 'artifacts'),
      projectWrite: false
    })
    this.vice = {
      state: 'idle',
      live: false,
      start: vi.fn(),
      stop: vi.fn(),
      run: vi.fn()
    }
  }

  async build(
    marker: number,
    loadAddress: number,
    payloadLength: number,
    labels: Record<string, number> = { main: loadAddress }
  ): Promise<BuildFixture> {
    const payload = Buffer.alloc(payloadLength, marker)
    const prg = makePrg(loadAddress, payload)
    const identity = computeBuildIdentity({
      projectDir: this.projectDir,
      entryFile: 'main.asm',
      machine: 'c64',
      toolchain: '64tass',
      prg,
      labels,
      entryAddress: labels.main
    })
    const stored = await storeBuild(this.store, identity, prg, labels)
    const conveniencePath = join(this.projectDir, 'build', 'main.prg')
    writeFileSync(conveniencePath, prg)
    return {
      identity,
      prg,
      storedPrgPath: stored.prgPath,
      conveniencePath,
      result: {
        ok: true,
        problems: [],
        artifacts: { prg: conveniencePath, labels, build: identity }
      }
    }
  }

  setRunning(build?: BuildIdentity, conveniencePath?: string): void {
    this.vice.state = build ? 'running' : 'idle'
    this.vice.live = build !== undefined
    this.vice.runningBuild = build
    this.vice.loadingMethod = build ? 'prg' : undefined
    this.vice.lastOptions = {
      machine: 'c64',
      prgPath: conveniencePath ?? '',
      headless: true,
      runAddress: 0x0801,
      breakpointAddr: 0x0801
    }
  }

  context(): McpToolContext {
    const session = {
      vice: this.vice,
      config: { schemaVersion: 1, name: 'demo', machine: 'c64', toolchain: '64tass' },
      lastBuild: this.lastBuild,
      artifacts: this.store
    } as unknown as McpSession
    return { session, signal: new AbortController().signal, tools: new Map() }
  }

  async run(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const parsed = this.tool.parse(args)
    return (await this.tool.execute(parsed, this.context())) as Record<string, unknown>
  }

  cleanup(): void {
    rmSync(this.root, { recursive: true, force: true })
  }
}

const harnesses: Harness[] = []
function harness(tickStops?: number): Harness {
  const h = new Harness(tickStops)
  harnesses.push(h)
  return h
}

afterEach(() => {
  for (const h of harnesses.splice(0)) h.cleanup()
})

describe('pal_ntsc_test identity schema', () => {
  test('accepts source and requireRunningMatch and requires buildId for build_id', () => {
    const tool = palNtscTestTool()
    expect(tool.parse({})).toMatchObject({
      frames: 50,
      includeImages: 'first-last',
      source: 'auto',
      requireRunningMatch: false
    })
    expect(tool.parse({ source: 'build_id', buildId: 'a'.repeat(64) })).toMatchObject({
      source: 'build_id',
      buildId: 'a'.repeat(64)
    })
    expect(() => tool.parse({ source: 'build_id' })).toThrow(/buildId/i)
    expect(() => tool.parse({ source: 'other' })).toThrow()
    expect(() => tool.parse({ requireRunningMatch: 'yes' })).toThrow()
  })
})

describe('pal_ntsc_test target resolution', () => {
  test('auto picks the live running build A and never mixes ranges with last build B', async () => {
    const h = harness()
    const buildA = await h.build(0x11, 0x0801, 100)
    const buildB = await h.build(0x22, 0x1000, 9000)
    h.setRunning(buildA.identity, buildB.conveniencePath)
    h.lastBuild = buildB.result

    const result = await h.run({ frames: 1, includeImages: 'none' })

    expect(result.build).toEqual(buildA.identity)
    expect(result.sourceResolved).toBe('running')
    expect(result.primaryBuild).toEqual(buildA.identity)
    expect(result.memoryRanges).toEqual([{ start: 0x0801, end: 0x0864 }])
    expect(h.sessions).toHaveLength(2)
    for (const session of h.sessions) {
      expect(session.startOptions[0]).toMatchObject({
        prgPath: buildA.storedPrgPath,
        build: buildA.identity,
        headless: true,
        textMonitor: false
      })
    }
    expect(h.sessions[0].startOptions[0].videoStandard).toBe('pal')
    expect(h.sessions[1].startOptions[0].videoStandard).toBe('ntsc')
    expect((result.warnings as string[]).some((warning) => /differ|mismatch/i.test(warning))).toBe(
      true
    )
    expect((result.warnings as string[]).join(' ')).toContain(buildB.identity.buildId)
    expect(h.vice.start).not.toHaveBeenCalled()
    expect(h.vice.stop).not.toHaveBeenCalled()
  })

  test('auto falls back to last_build only when no live running identity exists', async () => {
    const h = harness()
    const buildB = await h.build(0x22, 0x0801, 64)
    h.lastBuild = buildB.result

    const result = await h.run({ frames: 1, includeImages: 'none' })

    expect(result.build).toEqual(buildB.identity)
    expect(result.sourceResolved).toBe('last_build')
    expect(result.primaryBuild).toBeUndefined()
    expect(result.memoryRanges).toEqual([{ start: 0x0801, end: 0x0840 }])
    expect(h.sessions[0].startOptions[0].prgPath).toBe(buildB.storedPrgPath)
  })

  test('auto errors when neither a running identity nor a verified last build exists', async () => {
    const h = harness()
    await expect(h.run({ frames: 1, includeImages: 'none' })).rejects.toThrow(/build|start/i)
    expect(h.createSession).not.toHaveBeenCalled()
  })

  test('last_build selects B, warns with primaryBuild A, and requireRunningMatch refuses', async () => {
    const h = harness()
    const buildA = await h.build(0x11, 0x0801, 100)
    const buildB = await h.build(0x22, 0x1000, 9000)
    h.setRunning(buildA.identity, buildA.conveniencePath)
    h.lastBuild = buildB.result

    const result = await h.run({
      frames: 1,
      includeImages: 'none',
      source: 'last_build'
    })

    expect(result.build).toEqual(buildB.identity)
    expect(result.sourceResolved).toBe('last_build')
    expect(result.primaryBuild).toEqual(buildA.identity)
    expect(result.memoryRanges).toEqual([
      { start: 0x1000, end: 0x1fff },
      { start: 0x2000, end: 0x2fff },
      { start: 0x3000, end: 0x3327 }
    ])
    expect(h.sessions[0].startOptions[0].prgPath).toBe(buildB.storedPrgPath)
    expect((result.warnings as string[]).join(' ')).toContain(buildA.identity.buildId)

    const refused = harness()
    const a2 = await refused.build(0x11, 0x0801, 100)
    const b2 = await refused.build(0x22, 0x1000, 9000)
    refused.setRunning(a2.identity, a2.conveniencePath)
    refused.lastBuild = b2.result
    await expect(
      refused.run({
        frames: 1,
        includeImages: 'none',
        source: 'last_build',
        requireRunningMatch: true
      })
    ).rejects.toThrow(/primary|running|match/i)
    expect(refused.createSession).not.toHaveBeenCalled()
  })

  test('running requires a live verified identity and never falls back to last_build', async () => {
    const h = harness()
    const buildB = await h.build(0x22, 0x0801, 64)
    h.lastBuild = buildB.result

    await expect(h.run({ frames: 1, includeImages: 'none', source: 'running' })).rejects.toThrow(
      /running|live|session/i
    )
    expect(h.createSession).not.toHaveBeenCalled()

    h.vice.state = 'running'
    h.vice.live = true
    await expect(h.run({ frames: 1, includeImages: 'none', source: 'running' })).rejects.toThrow(
      /identity|verified/i
    )
    expect(h.createSession).not.toHaveBeenCalled()
  })

  test('last_build never falls back to a verified running build when lastBuild lacks identity', async () => {
    const h = harness()
    const buildA = await h.build(0x11, 0x0801, 100)
    h.setRunning(buildA.identity, buildA.conveniencePath)
    h.lastBuild = { ok: true, problems: [], artifacts: { prg: buildA.conveniencePath } }

    await expect(h.run({ frames: 1, includeImages: 'none', source: 'last_build' })).rejects.toThrow(
      /identity/i
    )
    expect(h.createSession).not.toHaveBeenCalled()
  })

  test('build_id resolves a stored manifest and verifies hashes', async () => {
    const h = harness()
    const buildA = await h.build(0x11, 0x0801, 100)
    const buildB = await h.build(0x22, 0x1000, 64)
    h.setRunning(buildA.identity, buildA.conveniencePath)
    h.lastBuild = buildA.result

    const result = await h.run({
      frames: 1,
      includeImages: 'none',
      source: 'build_id',
      buildId: buildB.identity.buildId
    })

    expect(result.build).toEqual(buildB.identity)
    expect(result.sourceResolved).toBe('build_id')
    expect(result.primaryBuild).toEqual(buildA.identity)
    expect(h.sessions[0].startOptions[0].prgPath).toBe(buildB.storedPrgPath)
    expect(result.memoryRanges).toEqual([{ start: 0x1000, end: 0x103f }])

    const refused = harness()
    const a2 = await refused.build(0x11, 0x0801, 100)
    const b2 = await refused.build(0x22, 0x1000, 64)
    refused.setRunning(a2.identity, a2.conveniencePath)
    refused.lastBuild = a2.result
    await expect(
      refused.run({
        frames: 1,
        includeImages: 'none',
        source: 'build_id',
        buildId: b2.identity.buildId,
        requireRunningMatch: true
      })
    ).rejects.toThrow(/primary|running|match/i)
    expect(refused.createSession).not.toHaveBeenCalled()
  })

  test('build_id refuses an unknown build before creating temp sessions', async () => {
    const h = harness()
    await expect(
      h.run({ frames: 1, includeImages: 'none', source: 'build_id', buildId: 'a'.repeat(64) })
    ).rejects.toThrow(/missing|not found|artifact/i)
    expect(h.createSession).not.toHaveBeenCalled()
  })

  test('corrupt store artifacts and mutated build/main.prg refuse before spawning', async () => {
    const h = harness()
    const buildA = await h.build(0x11, 0x0801, 100)
    const buildB = await h.build(0x22, 0x1000, 9000)
    h.setRunning(buildA.identity, buildA.conveniencePath)
    h.lastBuild = buildB.result

    writeFileSync(buildA.storedPrgPath, Buffer.from([0x01, 0x08, 0xff]))
    await expect(h.run({ frames: 1, includeImages: 'none' })).rejects.toThrow(
      /corrupt|hash mismatch/i
    )
    expect(h.createSession).not.toHaveBeenCalled()

    const h2 = harness()
    const b2 = await h2.build(0x22, 0x0801, 64)
    h2.lastBuild = b2.result
    writeFileSync(b2.conveniencePath, Buffer.from([0x01, 0x08, 0xff, 0xff]))
    await expect(h2.run({ frames: 1, includeImages: 'none' })).rejects.toThrow(
      /match|hash|corrupt/i
    )
    expect(h2.createSession).not.toHaveBeenCalled()

    const h3 = harness()
    const b3 = await h3.build(0x33, 0x0801, 64)
    h3.setRunning(b3.identity, b3.conveniencePath)
    h3.lastBuild = b3.result
    rmSync(b3.storedPrgPath)
    await expect(h3.run({ frames: 1, includeImages: 'none', source: 'running' })).rejects.toThrow(
      /missing|artifact/i
    )
    expect(h3.createSession).not.toHaveBeenCalled()
  })

  test('corrupt running artifact does not fall back to a valid last build', async () => {
    const h = harness()
    const buildA = await h.build(0x11, 0x0801, 100)
    const buildB = await h.build(0x22, 0x1000, 64)
    h.setRunning(buildA.identity, buildA.conveniencePath)
    h.lastBuild = buildB.result
    writeFileSync(buildA.storedPrgPath, Buffer.from([0x01, 0x08, 0xff]))

    await expect(h.run({ frames: 1, includeImages: 'none' })).rejects.toThrow(
      /corrupt|hash mismatch/i
    )
    expect(h.createSession).not.toHaveBeenCalled()
  })

  test('running source reports the live verified identity', async () => {
    const h = harness()
    const buildA = await h.build(0x11, 0x0801, 100)
    h.setRunning(buildA.identity, buildA.conveniencePath)
    h.lastBuild = buildA.result

    const result = await h.run({
      frames: 1,
      includeImages: 'none',
      source: 'running'
    })

    expect(result.build).toEqual(buildA.identity)
    expect(result.sourceResolved).toBe('running')
    expect(h.sessions[0].startOptions[0].prgPath).toBe(buildA.storedPrgPath)
  })

  test('auto falls back to last_build when a live session has no identity', async () => {
    const h = harness()
    const buildB = await h.build(0x22, 0x0801, 64)
    h.lastBuild = buildB.result
    h.vice.state = 'running'
    h.vice.live = true

    const result = await h.run({ frames: 1, includeImages: 'none' })

    expect(result.build).toEqual(buildB.identity)
    expect(result.sourceResolved).toBe('last_build')
    expect(result.primaryBuild).toBeUndefined()
  })

  test('build_id refuses a corrupt store artifact before creating sessions', async () => {
    const h = harness()
    const buildB = await h.build(0x22, 0x0801, 64)
    writeFileSync(buildB.storedPrgPath, Buffer.from([0x01, 0x08, 0xff]))

    await expect(
      h.run({
        frames: 1,
        includeImages: 'none',
        source: 'build_id',
        buildId: buildB.identity.buildId
      })
    ).rejects.toThrow(/corrupt|hash mismatch/i)
    expect(h.createSession).not.toHaveBeenCalled()
  })

  test('explicit compareMemory is still validated against the resolved target', async () => {
    const h = harness()
    const buildA = await h.build(0x11, 0x0801, 100)
    h.lastBuild = buildA.result

    const result = await h.run({
      frames: 1,
      includeImages: 'none',
      compareMemory: [{ start: 0x0801, end: 0x0802 }]
    })

    expect(result.build).toEqual(buildA.identity)
    expect(result.sourceResolved).toBe('last_build')
    expect(result.memoryRanges).toEqual([{ start: 0x0801, end: 0x0802 }])
  })

  test('equal_time carries resolved frames, timing and build identity from build_id', async () => {
    const h = harness()
    const buildA = await h.build(0x11, 0x0801, 100)
    const buildB = await h.build(0x22, 0x1000, 64)
    h.setRunning(buildA.identity, buildA.conveniencePath)
    h.lastBuild = buildA.result

    const result = await h.run({
      mode: 'equal_time',
      durationMs: 200,
      includeImages: 'none',
      source: 'build_id',
      buildId: buildB.identity.buildId
    })

    expect(result.mode).toBe('equal_time')
    expect(result.requested).toEqual({ mode: 'equal_time', durationMs: 200 })
    expect(result.build).toEqual(buildB.identity)
    expect(result.sourceResolved).toBe('build_id')
    expect(result.primaryBuild).toEqual(buildA.identity)
    expect(result.memoryRanges).toEqual([{ start: 0x1000, end: 0x103f }])
    expect(result.pal).toMatchObject({
      ok: true,
      frames: 10,
      elapsedSeconds: 0.199501,
      cycles: 10 * 63 * 312
    })
    expect(result.ntsc).toMatchObject({
      ok: true,
      frames: 12,
      elapsedSeconds: 0.200582,
      cycles: 12 * 65 * 263
    })
    expect(result.timing).toEqual({
      palFrames: 10,
      ntscFrames: 12,
      palSeconds: 0.199501,
      ntscSeconds: 0.200582,
      deltaSeconds: 0.00108,
      palCycles: 10 * 63 * 312,
      ntscCycles: 12 * 65 * 263,
      frameRatio: 0.833333
    })
    expect(h.sessions).toHaveLength(2)
    expect(h.sessions[0].startOptions[0]).toMatchObject({
      prgPath: buildB.storedPrgPath,
      build: buildB.identity,
      videoStandard: 'pal',
      textMonitor: false,
      headless: true
    })
    expect(h.sessions[1].startOptions[0]).toMatchObject({
      prgPath: buildB.storedPrgPath,
      build: buildB.identity,
      videoStandard: 'ntsc',
      textMonitor: false,
      headless: true
    })
    expect((result.warnings as string[]).join(' ')).toContain(buildA.identity.buildId)
    expect(h.vice.start).not.toHaveBeenCalled()
  })
})

describe('pal_ntsc_test equal_game_ticks target identity', () => {
  test('resolves the tick symbol from the selected build labels and executes only that build', async () => {
    const h = harness(1)
    const buildA = await h.build(0x11, 0x0801, 100, { main: 0x0801, loop: 0x0810 })
    const buildB = await h.build(0x22, 0x1000, 64, { main: 0x1000, loop: 0x1020 })
    h.setRunning(buildA.identity, buildA.conveniencePath)
    h.lastBuild = buildB.result

    const result = await h.run({
      mode: 'equal_game_ticks',
      gameTicks: 1,
      includeImages: 'none',
      source: 'build_id',
      buildId: buildB.identity.buildId,
      tick: { kind: 'pc', symbol: 'loop' }
    })

    expect(result.mode).toBe('equal_game_ticks')
    expect(result.requested).toEqual({
      mode: 'equal_game_ticks',
      gameTicks: 1,
      maxFrames: 1200,
      tick: { kind: 'pc', symbol: 'loop' }
    })
    expect(result.build).toEqual(buildB.identity)
    expect(result.sourceResolved).toBe('build_id')
    expect(result.primaryBuild).toEqual(buildA.identity)
    expect(result.memoryRanges).toEqual([{ start: 0x1000, end: 0x103f }])
    expect(result.pal).toMatchObject({
      ok: true,
      gameTicks: 1,
      frames: 1,
      elapsedSeconds: 0.01995,
      cycles: 19_656,
      measurementMethod: 'checkpoint-pc'
    })
    expect(result.ntsc).toMatchObject({
      ok: true,
      gameTicks: 1,
      frames: 1,
      elapsedSeconds: 0.016715,
      cycles: 17_095,
      measurementMethod: 'checkpoint-pc'
    })
    expect(h.sessions).toHaveLength(2)
    for (const session of h.sessions) {
      expect(session.startOptions[0]).toMatchObject({
        prgPath: buildB.storedPrgPath,
        build: buildB.identity,
        videoStandard: expect.any(String),
        textMonitor: false,
        headless: true
      })
      const tickCheckpoint = session.createdCheckpoints.find(
        (entry) =>
          entry.options.operation === 0x04 &&
          !(entry.options.start === 0x0000 && entry.options.end === 0xffff)
      )
      expect(tickCheckpoint?.options).toMatchObject({ start: 0x1020, end: 0x1020 })
      expect(session.startOptions[0].prgPath).not.toBe(buildA.storedPrgPath)
    }
    expect((result.warnings as string[]).join(' ')).toContain(buildA.identity.buildId)
    expect(h.vice.start).not.toHaveBeenCalled()
  })
})
