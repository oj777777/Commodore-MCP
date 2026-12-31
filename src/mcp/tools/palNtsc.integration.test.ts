// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { hasWorkingVice } from '../../core/tests/helpers/viceCapability'
import { withViceLock } from '../../core/tests/helpers/viceLock'
import { computeBuildIdentity } from '../../core/main/build/identity'
import { ArtifactStore } from '../../core/main/vice/artifacts'
import { storeBuild } from '../../core/main/vice/buildStore'
import type { CheckpointOptions, ViceRegisterMap } from '../../core/main/vice/client'
import { frameStopBudgetMs, type PalNtscSession } from '../../core/main/vice/palNtsc'
import { ViceSession, type StopInfo, type ViceSessionStartOptions } from '../../core/main/vice/session'
import type { BuildResult } from '../../core/shared/types'
import { McpSession } from '../session'
import { palNtscTestTool } from './palNtsc'
import type { McpToolContext } from './types'

const hasRealVice = await hasWorkingVice()

/** Minimal C64 BASIC program `10 SYS 2064` plus a tight loop at $0810. */
function basicPrg(): Buffer {
  const stub = Buffer.from([
    0x0c, 0x08, 0x0a, 0x00, 0x9e, 0x20, 0x32, 0x30, 0x36, 0x34, 0x00, 0x00, 0x00, 0x00, 0x00
  ])
  const code = Buffer.from([0x4c, 0x10, 0x08])
  return Buffer.concat([Buffer.from([0x01, 0x08]), stub, code])
}

test.skipIf(!hasRealVice)(
  'resolves the verified last build and runs a real headless PAL/NTSC comparison',
  async () => {
    await withViceLock('pal_ntsc_test identity real-VICE probe', async () => {
      const root = mkdtempSync(join(tmpdir(), 'cs-palntsc-real-'))
      const projectDir = join(root, 'project')
      mkdirSync(join(projectDir, 'build'), { recursive: true })
      writeFileSync(
        join(projectDir, 'commodore-studio.json'),
        JSON.stringify({ schemaVersion: 1, name: 'probe', machine: 'c64', toolchain: '64tass' })
      )
      const prg = basicPrg()
      const convenience = join(projectDir, 'build', 'main.prg')
      writeFileSync(convenience, prg)
      const store = new ArtifactStore({
        projectDir,
        root: join(root, 'artifacts'),
        projectWrite: false
      })
      const identity = computeBuildIdentity({
        projectDir,
        entryFile: 'main.bas',
        machine: 'c64',
        toolchain: '64tass',
        prg
      })
      const stored = await storeBuild(store, identity, prg)
      const session = new McpSession({
        projectDir,
        headless: true,
        permissions: new Set(['read', 'emulator-control']),
        artifactDir: join(root, 'artifacts'),
        vice: undefined
      })
      session.artifacts = store
      session.vice.setArtifactStore(store)
      const buildResult: BuildResult = {
        ok: true,
        problems: [],
        artifacts: { prg: convenience, build: identity }
      }
      session.recordBuild(buildResult)

      try {
        const tool = palNtscTestTool()
        const context: McpToolContext = {
          session,
          signal: new AbortController().signal,
          tools: new Map()
        }
        const result = (await tool.execute(
          tool.parse({ frames: 1, includeImages: 'none', source: 'last_build' }),
          context
        )) as {
          build?: { buildId: string }
          sourceResolved?: string
          pal: { ok: boolean; error?: string }
          ntsc: { ok: boolean; error?: string }
          memoryRanges: Array<{ start: number; end: number }>
        }

        expect(result.build?.buildId).toBe(identity.buildId)
        expect(result.sourceResolved).toBe('last_build')
        expect(result.pal.ok, result.pal.error).toBe(true)
        expect(result.ntsc.ok, result.ntsc.error).toBe(true)
        expect(result.memoryRanges).toEqual([{ start: 0x0801, end: 0x0801 + prg.length - 3 }])
        expect(stored.prgPath).toContain(identity.buildId)
      } finally {
        await session.dispose().catch(() => undefined)
        rmSync(root, { recursive: true, force: true })
      }
    })
  },
  300000
)

test.skipIf(!hasRealVice)(
  'runs a real headless equal_time comparison with per-standard frame counts',
  async () => {
    await withViceLock('pal_ntsc_test equal_time real-VICE probe', async () => {
      const root = mkdtempSync(join(tmpdir(), 'cs-palntsc-equal-time-'))
      const projectDir = join(root, 'project')
      mkdirSync(join(projectDir, 'build'), { recursive: true })
      writeFileSync(
        join(projectDir, 'commodore-studio.json'),
        JSON.stringify({ schemaVersion: 1, name: 'probe', machine: 'c64', toolchain: '64tass' })
      )
      const prg = basicPrg()
      const convenience = join(projectDir, 'build', 'main.prg')
      writeFileSync(convenience, prg)
      const store = new ArtifactStore({
        projectDir,
        root: join(root, 'artifacts'),
        projectWrite: false
      })
      const identity = computeBuildIdentity({
        projectDir,
        entryFile: 'main.bas',
        machine: 'c64',
        toolchain: '64tass',
        prg
      })
      await storeBuild(store, identity, prg)
      const session = new McpSession({
        projectDir,
        headless: true,
        permissions: new Set(['read', 'emulator-control']),
        artifactDir: join(root, 'artifacts'),
        vice: undefined
      })
      session.artifacts = store
      session.vice.setArtifactStore(store)
      session.recordBuild({
        ok: true,
        problems: [],
        artifacts: { prg: convenience, build: identity }
      })

      try {
        const tool = palNtscTestTool()
        const context: McpToolContext = {
          session,
          signal: new AbortController().signal,
          tools: new Map()
        }
        const result = (await tool.execute(
          tool.parse({
            mode: 'equal_time',
            durationMs: 200,
            includeImages: 'none',
            source: 'last_build'
          }),
          context
        )) as {
          mode?: string
          requested?: Record<string, unknown>
          build?: { buildId: string }
          pal: { ok: boolean; error?: string; frames?: number; cycles?: number }
          ntsc: { ok: boolean; error?: string; frames?: number; cycles?: number }
          timing?: Record<string, unknown>
          __mcpImages?: unknown[]
        }

        expect(result.mode).toBe('equal_time')
        expect(result.requested).toEqual({ mode: 'equal_time', durationMs: 200 })
        expect(result.build?.buildId).toBe(identity.buildId)
        expect(result.pal.ok, result.pal.error).toBe(true)
        expect(result.ntsc.ok, result.ntsc.error).toBe(true)
        expect(result.pal.frames).toBe(10)
        expect(result.ntsc.frames).toBe(12)
        expect(result.pal.cycles).toBe(10 * 63 * 312)
        expect(result.ntsc.cycles).toBe(12 * 65 * 263)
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
        expect(result.__mcpImages).toEqual([])
      } finally {
        await session.dispose().catch(() => undefined)
        rmSync(root, { recursive: true, force: true })
      }
    })
  },
  300000
)

function codePrg(code: readonly number[]): Buffer {
  const stub = Buffer.from([
    0x0c, 0x08, 0x0a, 0x00, 0x9e, 0x20, 0x32, 0x30, 0x36, 0x34, 0x00, 0x00, 0x00, 0x00, 0x00
  ])
  return Buffer.concat([Buffer.from([0x01, 0x08]), stub, Buffer.from(code)])
}

class TrackingViceSession implements PalNtscSession {
  readonly inner = new ViceSession()
  readonly startOptions: ViceSessionStartOptions[] = []
  readonly created = new Set<number>()
  readonly removed = new Set<number>()
  readonly entryCheckpoints = new Set<number>()
  readonly conditions: Array<{ checkpoint: number; expression: string }> = []
  readonly stops: Array<{ checkpoint?: number; pc: number }> = []

  get checkpoint(): number | undefined {
    return this.inner.checkpoint
  }

  async start(options: ViceSessionStartOptions): Promise<void> {
    this.startOptions.push(options)
    await this.inner.start(options)
    if (this.inner.checkpoint !== undefined) this.entryCheckpoints.add(this.inner.checkpoint)
  }

  stop(): Promise<void> {
    return this.inner.stop()
  }

  registers(): Promise<ViceRegisterMap> {
    return this.inner.registers()
  }

  async createInternalCheckpoint(
    owner: Parameters<ViceSession['createInternalCheckpoint']>[0],
    options: CheckpointOptions,
    options2?: Parameters<ViceSession['createInternalCheckpoint']>[2]
  ): Promise<number> {
    const id = await this.inner.createInternalCheckpoint(owner, options, options2)
    this.created.add(id)
    return id
  }

  async deleteInternalCheckpoint(
    checkpoint: number,
    owner: Parameters<ViceSession['deleteInternalCheckpoint']>[1]
  ): Promise<void> {
    this.removed.add(checkpoint)
    await this.inner.deleteInternalCheckpoint(checkpoint, owner)
  }

  async runToEntry(timeoutMs?: number): Promise<{ pc: number; registers: ViceRegisterMap }> {
    const entry = this.inner.checkpoint
    if (entry !== undefined) this.entryCheckpoints.add(entry)
    try {
      const result = await this.inner.runToEntry(timeoutMs)
      if (entry !== undefined) this.removed.add(entry)
      return result
    } catch (error) {
      if (entry !== undefined && !this.inner.internalCheckpoints.has(entry)) {
        this.removed.add(entry)
      }
      throw error
    }
  }

  async setCheckpoint(options: CheckpointOptions): Promise<number> {
    const id = await this.inner.setCheckpoint(options)
    this.created.add(id)
    return id
  }

  setCondition(checkpoint: number, expression: string): Promise<void> {
    this.conditions.push({ checkpoint, expression })
    return this.inner.setCondition(checkpoint, expression)
  }

  async removeBreakpoint(checkpoint: number): Promise<void> {
    this.removed.add(checkpoint)
    await this.inner.removeBreakpoint(checkpoint)
  }

  waitForStop(timeoutMs?: number): Promise<StopInfo> {
    return this.inner.waitForStop(timeoutMs).then((stop) => {
      this.stops.push({
        ...(stop.checkpoint !== undefined ? { checkpoint: stop.checkpoint } : {}),
        pc: stop.pc
      })
      return stop
    })
  }

  run(): Promise<void> {
    return this.inner.run()
  }

  step(): Promise<void> {
    return this.inner.step()
  }

  refreshScreenshot(options?: { crop?: 'legacy' | 'standard' }): Promise<string> {
    return this.inner.refreshScreenshot(options)
  }

  readMemory(start: number, end: number, io?: boolean): Promise<number[]> {
    return this.inner.readMemory(start, end, io)
  }
}

async function withEqualGameTicksProject(options: {
  prg: Buffer
  labels: Record<string, number>
  run: (
    tool: ReturnType<typeof palNtscTestTool>,
    context: McpToolContext,
    wrappers: TrackingViceSession[],
    session: McpSession,
    identity: { buildId: string }
  ) => Promise<void>
}): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'cs-palntsc-game-ticks-'))
  const projectDir = join(root, 'project')
  mkdirSync(join(projectDir, 'build'), { recursive: true })
  writeFileSync(
    join(projectDir, 'commodore-studio.json'),
    JSON.stringify({
      schemaVersion: 1,
      name: 'probe',
      machine: 'c64',
      toolchain: '64tass',
      testing: { gameTick: { kind: 'pc', symbol: 'loop' } }
    })
  )
  const convenience = join(projectDir, 'build', 'main.prg')
  writeFileSync(convenience, options.prg)
  const store = new ArtifactStore({
    projectDir,
    root: join(root, 'artifacts'),
    projectWrite: false
  })
  const identity = computeBuildIdentity({
    projectDir,
    entryFile: 'main.asm',
    machine: 'c64',
    toolchain: '64tass',
    prg: options.prg,
    labels: options.labels
  })
  const stored = await storeBuild(store, identity, options.prg, options.labels)
  const session = new McpSession({
    projectDir,
    headless: true,
    permissions: new Set(['read', 'emulator-control']),
    artifactDir: join(root, 'artifacts'),
    vice: undefined
  })
  session.artifacts = store
  session.vice.setArtifactStore(store)
  const buildResult: BuildResult = {
    ok: true,
    problems: [],
    artifacts: { prg: convenience, labels: options.labels, build: identity }
  }
  session.recordBuild(buildResult)
  const wrappers: TrackingViceSession[] = []
  const tool = palNtscTestTool({
    createSession: () => {
      const wrapper = new TrackingViceSession()
      wrappers.push(wrapper)
      return wrapper
    }
  })
  const context: McpToolContext = {
    session,
    signal: new AbortController().signal,
    tools: new Map()
  }
  try {
    expect(stored.prgPath).toContain(identity.buildId)
    await options.run(tool, context, wrappers, session, identity)
  } finally {
    await session.dispose().catch(() => undefined)
    rmSync(root, { recursive: true, force: true })
  }
}

test.skipIf(!hasRealVice)(
  'counts exact same-PC game ticks in real PAL/NTSC VICE and cleans temp checkpoints',
  async () => {
    await withViceLock('pal_ntsc_test equal_game_ticks same-PC real-VICE probe', async () => {
      const prg = codePrg([
        0xa9,
        0x00, // lda #$00
        0x8d,
        0x00,
        0xc0, // sta $c000 (deterministic counter start)
        0xee,
        0x00,
        0xc0, // inc $c000
        0x4c,
        0x15,
        0x08 // jmp $0815
      ])
      await withEqualGameTicksProject({
        prg,
        labels: { loop: 0x0815, main: 0x0810 },
        run: async (tool, context, wrappers, session, identity) => {
          const startedAt = Date.now()
          const result = (await tool.execute(
            tool.parse({
              mode: 'equal_game_ticks',
              gameTicks: 5,
              includeImages: 'none',
              compareMemory: [{ start: 0xc000, end: 0xc000 }],
              source: 'last_build'
            }),
            context
          )) as {
            mode: string
            requested: Record<string, unknown>
            build?: { buildId: string }
            pal: {
              ok: boolean
              error?: string
              gameTicks?: number
              frames?: number
              elapsedSeconds?: number
              cycles?: number
              gameTicksPerSecond?: number
              measurementMethod?: string
              registers?: Record<string, number>
              memory?: Record<string, string>
            }
            ntsc: {
              ok: boolean
              error?: string
              gameTicks?: number
              frames?: number
              elapsedSeconds?: number
              cycles?: number
              gameTicksPerSecond?: number
              measurementMethod?: string
              registers?: Record<string, number>
              memory?: Record<string, string>
            }
            __mcpImages: unknown[]
          }
          const elapsedHostMs = Date.now() - startedAt
          process.stdout.write(
            `[equal-game-ticks-proof pc] hostMs=${elapsedHostMs} ` +
              `pal=${JSON.stringify({
                ok: result.pal.ok,
                ticks: result.pal.gameTicks,
                frames: result.pal.frames,
                cycles: result.pal.cycles,
                pc: result.pal.registers?.PC,
                memory: result.pal.memory
              })} ` +
              `ntsc=${JSON.stringify({
                ok: result.ntsc.ok,
                ticks: result.ntsc.gameTicks,
                frames: result.ntsc.frames,
                cycles: result.ntsc.cycles,
                pc: result.ntsc.registers?.PC,
                memory: result.ntsc.memory
              })}\n`
          )

          expect(result.mode).toBe('equal_game_ticks')
          expect(result.build?.buildId).toBe(identity.buildId)
          expect(result.requested).toMatchObject({ gameTicks: 5, maxFrames: 1200 })
          expect(result.pal.ok, result.pal.error).toBe(true)
          expect(result.ntsc.ok, result.ntsc.error).toBe(true)
          for (const standard of [result.pal, result.ntsc]) {
            expect(standard.gameTicks).toBe(5)
            expect(standard.frames).toBe(1)
            expect(standard.measurementMethod).toBe('checkpoint-pc')
            expect(standard.registers?.PC).toBe(0x0815)
            // $c000 is initialized to 0; the 5th hit stops before the 5th inc,
            // proving each hit resumed exactly one iteration instead of
            // re-triggering at the same PC.
            expect(standard.memory?.['$c000-$c000']).toBe('04')
            expect(standard.gameTicksPerSecond).toBe(
              Math.round(
                (5 / (standard.elapsedSeconds ?? Number.NaN) + Number.EPSILON) * 1_000_000
              ) / 1_000_000
            )
          }
          expect(result.pal).toMatchObject({
            elapsedSeconds: 0.01995,
            cycles: 19_656
          })
          expect(result.ntsc).toMatchObject({
            elapsedSeconds: 0.016715,
            cycles: 17_095
          })
          expect(result.__mcpImages).toEqual([])
          expect(elapsedHostMs).toBeLessThan(120_000)
          expect(wrappers).toHaveLength(2)
          for (const wrapper of wrappers) {
            // Entry/breakpoint resolution must select main ($0810), not the
            // first iterated label (loop $0815), so `sta $c000` runs first.
            expect(wrapper.startOptions).toHaveLength(1)
            expect(wrapper.startOptions[0]).toMatchObject({
              runAddress: 0x0810,
              breakpointAddr: 0x0810
            })
            expect(wrapper.inner.state).toBe('idle')
            for (const id of [...wrapper.created, ...wrapper.entryCheckpoints]) {
              expect(wrapper.removed.has(id)).toBe(true)
            }
            expect(wrapper.inner.breakpoints).toEqual([])
            expect(wrapper.inner.watchpoints).toEqual([])
          }
          expect(session.vice.state).toBe('idle')
          expect(session.vice.lastOptions).toBeUndefined()
          expect(session.vice.breakpoints).toEqual([])
          expect(session.vice.watchpoints).toEqual([])
        }
      })
    })
  },
  300000
)

test.skipIf(!hasRealVice)(
  'bounds a real 4096-byte masked memoryWrite range and cleans every checkpoint',
  async () => {
    await withViceLock('pal_ntsc_test equal_game_ticks masked 4096 real-VICE probe', async () => {
      const prg = codePrg([
        0xa9,
        0x00, // lda #$00
        0x8d,
        0x10,
        0xc0, // sta $c010 (zero the loop counter)
        // loop: $0815
        0xa9,
        0x25, // lda #$25
        0x8d,
        0xff,
        0xcf, // sta $cfff (matches mask $0f == $05)
        0xa9,
        0x14, // lda #$14
        0x8d,
        0x00,
        0xc0, // sta $c000 (non-matching)
        0xa9,
        0x05, // lda #$05
        0x8d,
        0xff,
        0xcf, // sta $cfff (matches)
        0xee,
        0x10,
        0xc0, // inc $c010 (non-matching write inside range)
        0x4c,
        0x15,
        0x08 // jmp $0815
      ])
      await withEqualGameTicksProject({
        prg,
        labels: { main: 0x0810, loop: 0x0815 },
        run: async (tool, context, wrappers, session, identity) => {
          const startedAt = Date.now()
          const result = (await tool.execute(
            tool.parse({
              mode: 'equal_game_ticks',
              gameTicks: 5,
              maxFrames: 10,
              includeImages: 'none',
              compareMemory: [{ start: 0xc010, end: 0xc010 }],
              source: 'last_build',
              tick: {
                kind: 'memoryWrite',
                address: 0xc000,
                endAddress: 0xcfff,
                value: 0x05,
                mask: 0x0f
              }
            }),
            context
          )) as {
            build?: { buildId: string }
            pal: {
              ok: boolean
              error?: string
              gameTicks?: number
              frames?: number
              measurementMethod?: string
              memory?: Record<string, string>
            }
            ntsc: {
              ok: boolean
              error?: string
              gameTicks?: number
              frames?: number
              measurementMethod?: string
              memory?: Record<string, string>
            }
          }
          const elapsedHostMs = Date.now() - startedAt
          process.stdout.write(
            `[equal-game-ticks-proof masked4096] hostMs=${elapsedHostMs} ` +
              `pal=${JSON.stringify({
                ok: result.pal.ok,
                ticks: result.pal.gameTicks,
                frames: result.pal.frames,
                method: result.pal.measurementMethod,
                memory: result.pal.memory
              })} ` +
              `ntsc=${JSON.stringify({
                ok: result.ntsc.ok,
                ticks: result.ntsc.gameTicks,
                frames: result.ntsc.frames,
                method: result.ntsc.measurementMethod,
                memory: result.ntsc.memory
              })}\n`
          )

          expect(result.build?.buildId).toBe(identity.buildId)
          expect(result.pal.ok, result.pal.error).toBe(true)
          expect(result.ntsc.ok, result.ntsc.error).toBe(true)
          for (const standard of [result.pal, result.ntsc]) {
            expect(standard.gameTicks).toBe(5)
            expect(standard.frames).toBe(1)
            expect(standard.measurementMethod).toBe('checkpoint-memory-write')
            // Two matching writes per loop: the 5th is the first matching
            // write of loop 3, so the counter is 2. Non-matching writes at
            // $c000 and $c010 inside the range did not count.
            expect(standard.memory?.['$c010-$c010']).toBe('02')
          }
          // Both standards together fit their documented per-standard wall
          // budgets; the old ascending per-byte cleanup took minutes.
          const documentedBudgetMs = frameStopBudgetMs(10, 50.125) + frameStopBudgetMs(10, 59.826)
          expect(elapsedHostMs).toBeLessThan(documentedBudgetMs)
          expect(wrappers).toHaveLength(2)
          for (const wrapper of wrappers) {
            expect(wrapper.inner.state).toBe('idle')
            for (const id of [...wrapper.created, ...wrapper.entryCheckpoints]) {
              expect(wrapper.removed.has(id)).toBe(true)
            }
            // 4096 byte watchpoints + one frame checkpoint + entry checkpoint.
            expect(wrapper.created.size).toBe(4097)
            expect(wrapper.conditions.length).toBeGreaterThanOrEqual(4096)
            expect(wrapper.inner.breakpoints).toEqual([])
            expect(wrapper.inner.watchpoints).toEqual([])
          }
          expect(session.vice.state).toBe('idle')
          expect(session.vice.breakpoints).toEqual([])
          expect(session.vice.watchpoints).toEqual([])
        }
      })
    })
  },
  300000
)

test.skipIf(!hasRealVice)(
  'filters real memoryWrite range/mask ticks and preserves non-matching writes',
  async () => {
    await withViceLock('pal_ntsc_test equal_game_ticks memoryWrite real-VICE probe', async () => {
      const prg = codePrg([
        0xa9,
        0x00, // lda #$00
        0x8d,
        0x10,
        0xc0, // sta $c010 (zero the loop counter)
        // loop: $0815
        0xa9,
        0x25, // lda #$25
        0x8d,
        0x00,
        0xc0, // sta $c000 (matches mask $0f == $05)
        0xa9,
        0x14, // lda #$14
        0x8d,
        0x01,
        0xc0, // sta $c001 (non-matching)
        0xa9,
        0x05, // lda #$05
        0x8d,
        0x01,
        0xc0, // sta $c001 (matches)
        0xee,
        0x10,
        0xc0, // inc $c010
        0x4c,
        0x15,
        0x08 // jmp $0815
      ])
      await withEqualGameTicksProject({
        prg,
        labels: { main: 0x0810, loop: 0x0815 },
        run: async (tool, context, wrappers, session, identity) => {
          const startedAt = Date.now()
          const result = (await tool.execute(
            tool.parse({
              mode: 'equal_game_ticks',
              gameTicks: 5,
              includeImages: 'none',
              compareMemory: [{ start: 0xc010, end: 0xc010 }],
              source: 'last_build',
              tick: {
                kind: 'memoryWrite',
                address: 0xc000,
                endAddress: 0xc001,
                value: 0x05,
                mask: 0x0f
              }
            }),
            context
          )) as {
            build?: { buildId: string }
            pal: {
              ok: boolean
              error?: string
              gameTicks?: number
              frames?: number
              measurementMethod?: string
              memory?: Record<string, string>
              registers?: Record<string, number>
            }
            ntsc: {
              ok: boolean
              error?: string
              gameTicks?: number
              frames?: number
              measurementMethod?: string
              memory?: Record<string, string>
              registers?: Record<string, number>
            }
          }
          const elapsedHostMs = Date.now() - startedAt
          process.stdout.write(
            `[equal-game-ticks-proof memoryWrite] hostMs=${elapsedHostMs} ` +
              `pal=${JSON.stringify({
                ok: result.pal.ok,
                ticks: result.pal.gameTicks,
                frames: result.pal.frames,
                method: result.pal.measurementMethod,
                pc: result.pal.registers?.PC,
                memory: result.pal.memory
              })} ` +
              `ntsc=${JSON.stringify({
                ok: result.ntsc.ok,
                ticks: result.ntsc.gameTicks,
                frames: result.ntsc.frames,
                method: result.ntsc.measurementMethod,
                pc: result.ntsc.registers?.PC,
                memory: result.ntsc.memory
              })}\n`
          )

          expect(result.build?.buildId).toBe(identity.buildId)
          expect(result.pal.ok, result.pal.error).toBe(true)
          expect(result.ntsc.ok, result.ntsc.error).toBe(true)
          for (const standard of [result.pal, result.ntsc]) {
            expect(standard.gameTicks).toBe(5)
            expect(standard.frames).toBe(1)
            expect(standard.measurementMethod).toBe('checkpoint-memory-write')
            // Two matching writes per loop: the 5th matching write is the first
            // write of loop 3, before inc $c010, so the counter is 2. Counting
            // the non-matching $14 write would report 2 or 3 instead.
            expect(standard.memory?.['$c010-$c010']).toBe('02')
          }
          expect(elapsedHostMs).toBeLessThan(120_000)
          for (const wrapper of wrappers) {
            expect(wrapper.inner.state).toBe('idle')
            for (const id of [...wrapper.created, ...wrapper.entryCheckpoints]) {
              expect(wrapper.removed.has(id)).toBe(true)
            }
          }
          expect(session.vice.state).toBe('idle')
        }
      })
    })
  },
  300000
)
