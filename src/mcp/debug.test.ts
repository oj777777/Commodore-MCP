// SPDX-License-Identifier: GPL-3.0-or-later
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { CheckpointOptions } from '../core/main/vice/client'
import type { ViceSession } from '../core/main/vice/session'
import { VICE_SESSION_EVENT } from '../core/main/vice/session'
import { NO_VICE_SESSION_MESSAGE, SESSION_NOT_STOPPED_MESSAGE } from '../core/main/vice/sessionErrors'
import type {
  ViceBreakpoint,
  ViceSessionState,
  ViceStateEvent,
  ViceStopInfo,
  ViceWatchpoint
} from '../core/shared/types'
import {
  RUN_UNTIL_DEFAULT_MS,
  RUN_UNTIL_MAX_MS,
  SCREEN_BASES,
  disassembleAt,
  normaliseRegisters,
  runUntil,
  screenCodeToChar,
  screenText
} from './debug'

type RegisterMap = Record<string, number>

interface FakeInternalRecord {
  id: number
  owner: string
  options: CheckpointOptions
  meta: Record<string, unknown>
}

/**
 * EventEmitter fake for a stopped ViceSession. It records when `run()` is
 * called relative to listener registration so the run-until ordering test can
 * prove the state listener is armed first.
 */
class FakeVice extends EventEmitter {
  state: ViceSessionState = 'stopped'
  lastRegisters?: RegisterMap
  breakpoints: ViceBreakpoint[] = []
  watchpoints: ViceWatchpoint[] = []
  readonly internal = new Map<number, FakeInternalRecord>()
  readonly deletedInternal: Array<{ id: number; owner: string }> = []
  runCalls = 0
  registerCalls = 0
  pauseCalls = 0
  listenerCountAtRun: number | null = null
  runBody: (fake: FakeVice) => Promise<void> | void = () => undefined
  registersBody: () => Promise<RegisterMap> = async () => ({ PC: 0x1234 })
  private nextInternalId = 100
  private seq = 0

  get live(): boolean {
    return this.state === 'running' || this.state === 'stopped'
  }

  async createInternalCheckpoint(
    owner: string,
    options: CheckpointOptions,
    options2: { rearmable?: boolean; meta?: Record<string, unknown> } = {}
  ): Promise<number> {
    const id = this.nextInternalId
    this.nextInternalId += 1
    this.internal.set(id, { id, owner, options, meta: options2.meta ?? {} })
    return id
  }

  async deleteInternalCheckpoint(id: number, owner: string): Promise<void> {
    const record = this.internal.get(id)
    if (!record) throw new Error(`Internal checkpoint ${id} is not registered.`)
    if (record.owner !== owner) {
      throw new Error(`Internal checkpoint ${id} belongs to owner "${record.owner}".`)
    }
    this.internal.delete(id)
    this.deletedInternal.push({ id, owner })
  }

  async run(): Promise<void> {
    this.runCalls += 1
    this.listenerCountAtRun = this.listenerCount(VICE_SESSION_EVENT)
    this.state = 'running'
    await this.runBody(this)
  }

  async registers(): Promise<RegisterMap> {
    this.registerCalls += 1
    return this.registersBody()
  }

  async pause(): Promise<void> {
    this.pauseCalls += 1
    if (this.state !== 'running') return
    this.lastRegisters = await this.registersBody()
    this.state = 'stopped'
  }

  latestRunUntilInternal(): FakeInternalRecord | undefined {
    return [...this.internal.values()].filter((record) => record.owner === 'run_until').at(-1)
  }

  emitCheckpointStop(
    checkpoint: number,
    pc: number,
    registers: RegisterMap,
    checkpointKind: NonNullable<ViceStopInfo['checkpointKind']>,
    source: ViceStopInfo['source']
  ): void {
    const fullRegisters = { ...registers, PC: pc }
    this.emitStopped(fullRegisters, {
      seq: ++this.seq,
      pc,
      registers: fullRegisters,
      checkpoint,
      checkpointKind,
      cause: 'checkpoint',
      source
    })
  }

  emitStopped(registers?: RegisterMap, stopInfo?: ViceStopInfo): void {
    this.state = 'stopped'
    if (registers) this.lastRegisters = registers
    const event: ViceStateEvent = {
      state: 'stopped',
      ...(registers ? { registers } : {}),
      ...(stopInfo ? { stopInfo } : {})
    }
    this.emit(VICE_SESSION_EVENT, event)
  }

  stopAt(registers?: RegisterMap): void {
    this.emitStopped(registers)
  }
}

function asVice(fake: FakeVice): ViceSession {
  return fake as unknown as ViceSession
}

class FakeMemoryVice {
  readonly reads: Array<{ start: number; end: number; io: boolean }> = []
  private readonly fill: (start: number, end: number) => number[]

  constructor(fill: (start: number, end: number) => number[]) {
    this.fill = fill
  }

  async readMemory(start: number, end: number, io = false): Promise<number[]> {
    this.reads.push({ start, end, io })
    return this.fill(start, end)
  }
}

function asMemoryVice(fake: FakeMemoryVice): ViceSession {
  return fake as unknown as ViceSession
}

afterEach(() => {
  vi.useRealTimers()
})

describe('screenCodeToChar', () => {
  // 0-31: @ A-Z [ £ ] ↑ ←
  // 32-63: ASCII space through ?
  // 64-95: @ A-Z [ £ ] ↑ ← (the lower-case/upper-case charset's text glyphs)
  // 96-127: ` a-z { | } ~ ?
  const EXPECTED_TABLE =
    '@ABCDEFGHIJKLMNOPQRSTUVWXYZ[£]↑←' +
    ' !"#$%&\'()*+,-./0123456789:;<=>?' +
    '@ABCDEFGHIJKLMNOPQRSTUVWXYZ[£]↑←' +
    '`abcdefghijklmnopqrstuvwxyz{|}~?'

  test('pins every glyph of the base table in order', () => {
    expect(EXPECTED_TABLE).toHaveLength(128)
    expect(Array.from({ length: 128 }, (_, code) => screenCodeToChar(code)).join('')).toBe(
      EXPECTED_TABLE
    )
  })

  test('pins the values called out by the plan', () => {
    expect(screenCodeToChar(0)).toBe('@')
    expect(screenCodeToChar(1)).toBe('A')
    expect(screenCodeToChar(26)).toBe('Z')
    expect(screenCodeToChar(27)).toBe('[')
    expect(screenCodeToChar(28)).toBe('£')
    expect(screenCodeToChar(29)).toBe(']')
    expect(screenCodeToChar(30)).toBe('↑')
    expect(screenCodeToChar(31)).toBe('←')
    expect(screenCodeToChar(32)).toBe(' ')
    expect(screenCodeToChar(35)).toBe('#')
    expect(screenCodeToChar(64)).toBe('@')
    expect(screenCodeToChar(65)).toBe('A')
    expect(screenCodeToChar(90)).toBe('Z')
    expect(screenCodeToChar(91)).toBe('[')
    expect(screenCodeToChar(92)).toBe('£')
    expect(screenCodeToChar(93)).toBe(']')
    expect(screenCodeToChar(94)).toBe('↑')
    expect(screenCodeToChar(95)).toBe('←')
    expect(screenCodeToChar(97)).toBe('a')
    expect(screenCodeToChar(122)).toBe('z')
    expect(screenCodeToChar(192)).toBe('@')
    expect(screenCodeToChar(255)).toBe('?')
  })

  test('decodes 128-255 as the same glyph as code - 128 (reverse video)', () => {
    for (let code = 128; code <= 255; code += 1) {
      expect(screenCodeToChar(code)).toBe(screenCodeToChar(code - 128))
    }
  })
})

describe('SCREEN_BASES', () => {
  test('pins the base and geometry for every machine', () => {
    expect(SCREEN_BASES).toEqual({
      c64: { base: 0x0400, cols: 40, rows: 25 },
      c128: { base: 0x0400, cols: 40, rows: 25 },
      vic20: { base: 0x1e00, cols: 22, rows: 23 },
      pet: { base: 0x8000, cols: 40, rows: 25 },
      plus4: { base: 0x0c00, cols: 40, rows: 25 }
    })
  })
})

describe('screenText', () => {
  const MACHINES = [
    { machine: 'c64' as const, base: 0x0400, cols: 40, rows: 25 },
    { machine: 'c128' as const, base: 0x0400, cols: 40, rows: 25 },
    { machine: 'vic20' as const, base: 0x1e00, cols: 22, rows: 23 },
    { machine: 'pet' as const, base: 0x8000, cols: 40, rows: 25 },
    { machine: 'plus4' as const, base: 0x0c00, cols: 40, rows: 25 }
  ]

  test.each(MACHINES)(
    'reads exactly the $machine screen range and renders $rows x $cols',
    async ({ machine, base, cols, rows }) => {
      const fake = new FakeMemoryVice((start, end) =>
        Array.from({ length: end - start + 1 }, () => 32)
      )
      const text = await screenText(asMemoryVice(fake), machine)
      const lines = text.split('\n')

      expect(fake.reads).toEqual([{ start: base, end: base + cols * rows - 1, io: false }])
      expect(lines).toHaveLength(rows)
      expect(lines.every((line) => line.length <= cols && line === line.trimEnd())).toBe(true)
    }
  )

  test('maps screen codes to glyphs in row order', async () => {
    // "HELLO" in C64 screen codes, then spaces and a reverse-video "A".
    const cells = new Array<number>(1000).fill(32)
    cells.splice(0, 5, 8, 5, 12, 12, 15)
    cells[40] = 129
    const fake = new FakeMemoryVice((start, end) => cells.slice(start - 0x0400, end - 0x0400 + 1))
    const text = await screenText(asMemoryVice(fake), 'c64')
    const lines = text.split('\n')
    expect(lines[0]).toBe('HELLO')
    expect(lines[1]).toBe('A')
  })

  test('forwards the io flag', async () => {
    const fake = new FakeMemoryVice((start, end) => new Array(end - start + 1).fill(32))
    await screenText(asMemoryVice(fake), 'c64', true)
    expect(fake.reads).toEqual([{ start: 0x0400, end: 0x07e7, io: true }])
  })

  test('chunks reads above 4096 cells without losing order', async () => {
    const bases = SCREEN_BASES as Record<string, { base: number; cols: number; rows: number }>
    const original = bases.c64
    try {
      bases.c64 = { base: 0x0400, cols: 100, rows: 50 }
      const fake = new FakeMemoryVice((start, end) =>
        Array.from({ length: end - start + 1 }, (_, index) => (start - 0x0400 + index) & 0x7f)
      )
      const text = await screenText(asMemoryVice(fake), 'c64')
      const lines = text.split('\n')

      expect(fake.reads).toEqual([
        { start: 0x0400, end: 0x13ff, io: false },
        { start: 0x1400, end: 0x1787, io: false }
      ])
      expect(lines).toHaveLength(50)
      expect(lines.every((line) => line.length === 100)).toBe(true)
      expect(lines[0]).toBe(
        Array.from({ length: 100 }, (_, index) => screenCodeToChar(index)).join('')
      )
      expect(lines[49]).toBe(
        Array.from({ length: 100 }, (_, index) => screenCodeToChar((4900 + index) & 0x7f)).join('')
      )
    } finally {
      bases.c64 = original
    }
  })
})

describe('normaliseRegisters', () => {
  test('maps every VICE register name and field', () => {
    const raw = { PC: 0x0810, A: 1, X: 2, Y: 3, SP: 0xff, FL: 0x30, LIN: 100, CYC: 200 }
    expect(normaliseRegisters(raw)).toEqual({
      pc: 0x0810,
      a: 1,
      x: 2,
      y: 3,
      sp: 0xff,
      flags: 0x30,
      lin: 100,
      cyc: 200,
      raw
    })
  })

  test('accepts lower-case keys case-insensitively', () => {
    expect(
      normaliseRegisters({ pc: 10, a: 11, x: 12, y: 13, sp: 14, fl: 15, lin: 16, cyc: 17 })
    ).toMatchObject({ pc: 10, a: 11, x: 12, y: 13, sp: 14, flags: 15, lin: 16, cyc: 17 })
  })

  test('accepts mixed-case keys', () => {
    expect(
      normaliseRegisters({ Pc: 1, a: 2, X: 3, y: 4, Sp: 5, fL: 6, Lin: 7, cYc: 8 })
    ).toMatchObject({ pc: 1, a: 2, x: 3, y: 4, sp: 5, flags: 6, lin: 7, cyc: 8 })
  })

  test('falls back to zero for missing registers', () => {
    expect(normaliseRegisters({ PC: 0x1234 })).toEqual({
      pc: 0x1234,
      a: 0,
      x: 0,
      y: 0,
      sp: 0,
      flags: 0,
      lin: 0,
      cyc: 0,
      raw: { PC: 0x1234 }
    })
  })

  test('keeps every original pair in raw, including unknown keys', () => {
    const raw = { PC: 1, A: 2, UNKNOWN: 3, '00': 4 }
    const result = normaliseRegisters(raw)
    expect(result.raw).toEqual(raw)
    expect(result.raw).not.toBe(raw)
  })
})

describe('disassembleAt', () => {
  const LDA_IMM = [0xa9, 0x01]

  function disasmFake(): FakeMemoryVice {
    return new FakeMemoryVice((start, end) =>
      Array.from({ length: end - start + 1 }, (_, index) => LDA_IMM[index % LDA_IMM.length])
    )
  }

  test('defaults to 16 lines and reads at most 3 bytes per line', async () => {
    const fake = disasmFake()
    const lines = await disassembleAt(asMemoryVice(fake), 0x1000)

    expect(fake.reads).toEqual([{ start: 0x1000, end: 0x102f, io: false }])
    expect(lines).toHaveLength(16)
    expect(lines[0]).toEqual({ addr: 0x1000, bytes: [0xa9, 0x01], text: 'lda #$01' })
    expect(lines[15].addr).toBe(0x101e)
  })

  test('clamps the line count to 1..64', async () => {
    const high = disasmFake()
    const highLines = await disassembleAt(asMemoryVice(high), 0x2000, 1000)
    expect(high.reads).toEqual([{ start: 0x2000, end: 0x20bf, io: false }])
    expect(highLines).toHaveLength(64)

    const low = disasmFake()
    const lowLines = await disassembleAt(asMemoryVice(low), 0x3000, 0)
    expect(low.reads).toEqual([{ start: 0x3000, end: 0x3002, io: false }])
    expect(lowLines).toHaveLength(1)
  })

  test('starts decoding at the requested address', async () => {
    const fake = disasmFake()
    const lines = await disassembleAt(asMemoryVice(fake), 0xc000, 2)
    expect(lines.map((line) => line.addr)).toEqual([0xc000, 0xc002])
    expect(lines.map((line) => line.text)).toEqual(['lda #$01', 'lda #$01'])
  })

  test('never reads past $ffff', async () => {
    const fake = disasmFake()
    await disassembleAt(asMemoryVice(fake), 0xfffe, 16)
    expect(fake.reads).toEqual([{ start: 0xfffe, end: 0xffff, io: false }])
  })
})

describe('runUntil', () => {
  test('delegates to the core helper without a duplicate listener implementation', () => {
    const source = readFileSync(fileURLToPath(new URL('./debug.ts', import.meta.url)), 'utf8')
    expect(source).toContain("from '../core/main/vice/runUntil'")
    expect(source).not.toMatch(/\bVICE_SESSION_EVENT\b/)
    expect(source).not.toMatch(/setTimeout\s*\(/)
    expect(source).not.toMatch(/RUN_UNTIL_NOT_STOPPED_MESSAGE/)
  })

  test('requires a live stopped emulator with canonical liveness messages', async () => {
    const idle = new FakeVice()
    idle.state = 'idle'
    await expect(runUntil(asVice(idle))).rejects.toThrow(NO_VICE_SESSION_MESSAGE)
    expect(idle.runCalls).toBe(0)
    expect(idle.listenerCount(VICE_SESSION_EVENT)).toBe(0)

    const running = new FakeVice()
    running.state = 'running'
    await expect(runUntil(asVice(running))).rejects.toThrow(SESSION_NOT_STOPPED_MESSAGE)
    expect(running.runCalls).toBe(0)
    expect(running.listenerCount(VICE_SESSION_EVENT)).toBe(0)
  })

  test('address with existing user BP at target reuses it and keeps it intact', async () => {
    vi.useFakeTimers()
    const fake = new FakeVice()
    fake.breakpoints = [{ id: 7, addr: 0x0810 }]
    fake.runBody = (self) =>
      self.emitCheckpointStop(7, 0x0810, { PC: 0x0810 }, 'user-exec', 'user-checkpoint')

    const result = await runUntil(asVice(fake), { address: 0x0810 })

    expect(result).toMatchObject({
      reason: 'breakpoint',
      pc: 0x0810,
      address: 0x0810,
      matchedAddress: true,
      cause: 'requested-address',
      autoArmed: false,
      targetCheckpoint: 7,
      stoppedByCheckpoint: 7
    })
    expect(fake.breakpoints).toEqual([{ id: 7, addr: 0x0810 }])
    expect(fake.internal.size).toBe(0)
    expect(fake.deletedInternal).toEqual([])
    expect(fake.listenerCountAtRun).toBe(1)
    expect(fake.listenerCount(VICE_SESSION_EVENT)).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  test('address without user BP auto-arms, stops immediately, and removes its internal checkpoint', async () => {
    vi.useFakeTimers()
    const fake = new FakeVice()
    let targetId = -1
    fake.runBody = (self) => {
      const record = self.latestRunUntilInternal()
      targetId = record?.id as number
      self.emitCheckpointStop(targetId, 0x0810, { PC: 0x0810 }, 'internal', 'target-checkpoint')
    }

    const result = await runUntil(asVice(fake), { address: 0x0810 })

    expect(result).toMatchObject({
      reason: 'breakpoint',
      pc: 0x0810,
      address: 0x0810,
      matchedAddress: true,
      cause: 'requested-address',
      autoArmed: true,
      targetCheckpoint: targetId,
      autoCheckpointRemoved: true,
      stoppedByCheckpoint: targetId
    })
    expect(result.registers.pc).toBe(0x0810)
    expect(result.registers.raw).toEqual({ PC: 0x0810 })
    expect(fake.listenerCountAtRun).toBe(1)
    expect(fake.internal.size).toBe(0)
    expect(fake.deletedInternal).toEqual([{ id: targetId, owner: 'run_until' }])
    expect(fake.listenerCount(VICE_SESSION_EVENT)).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  test('other breakpoint stop returns immediately as other-checkpoint and cleans the target', async () => {
    vi.useFakeTimers()
    const fake = new FakeVice()
    fake.breakpoints = [{ id: 9, addr: 0x0900 }]
    let targetId = -1
    fake.runBody = async (self) => {
      targetId = self.latestRunUntilInternal()?.id as number
      await new Promise<void>((resolve) => setTimeout(resolve, 10))
      self.emitCheckpointStop(9, 0x0900, { PC: 0x0900 }, 'user-exec', 'user-checkpoint')
    }

    const promise = runUntil(asVice(fake), { address: 0x0810, timeoutMs: 5000 })
    await vi.advanceTimersByTimeAsync(10)
    const result = await promise

    expect(result).toMatchObject({
      reason: 'breakpoint',
      pc: 0x0900,
      address: 0x0810,
      matchedAddress: false,
      cause: 'other-checkpoint',
      autoArmed: true,
      targetCheckpoint: targetId,
      autoCheckpointRemoved: true,
      stoppedByCheckpoint: 9,
      elapsedMs: 10
    })
    expect(result.elapsedMs).toBeLessThan(5000 / 100)
    expect(fake.breakpoints).toEqual([{ id: 9, addr: 0x0900 }])
    expect(fake.internal.size).toBe(0)
    expect(fake.runCalls).toBe(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  test('address absent checkpoint stop returns breakpoint other-checkpoint', async () => {
    const fake = new FakeVice()
    fake.runBody = (self) =>
      self.emitCheckpointStop(8, 0x0810, { PC: 0x0810, A: 7 }, 'watchpoint', 'watchpoint')

    const result = await runUntil(asVice(fake))

    expect(result).toMatchObject({
      reason: 'breakpoint',
      pc: 0x0810,
      cause: 'other-checkpoint',
      autoArmed: false,
      stoppedByCheckpoint: 8
    })
    expect(result.registers.a).toBe(7)
    expect('address' in result).toBe(false)
    expect('matchedAddress' in result).toBe(false)
    expect(fake.internal.size).toBe(0)
    expect(fake.deletedInternal).toEqual([])
  })

  test('address absent halt returns stopped with cause halt', async () => {
    vi.useFakeTimers()
    const fake = new FakeVice()
    fake.runBody = async () => fake.stopAt({ PC: 0x2222, A: 7 })

    const result = await runUntil(asVice(fake))

    expect(result).toMatchObject({
      reason: 'stopped',
      pc: 0x2222,
      cause: 'halt',
      autoArmed: false
    })
    expect(result.registers.a).toBe(7)
    expect('address' in result).toBe(false)
    expect('matchedAddress' in result).toBe(false)
    expect(fake.registerCalls).toBe(0)
    expect(fake.listenerCount(VICE_SESSION_EVENT)).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  test('falls back to registers() when the stop event carries none', async () => {
    const fake = new FakeVice()
    fake.registersBody = async () => ({ PC: 0x3333, X: 9 })
    fake.runBody = async () => fake.stopAt()

    const result = await runUntil(asVice(fake))

    expect(result.reason).toBe('stopped')
    expect(result.cause).toBe('halt')
    expect(result.pc).toBe(0x3333)
    expect(result.registers.x).toBe(9)
    expect(fake.registerCalls).toBe(1)
  })

  test('times out after the default and halts deterministically', async () => {
    vi.useFakeTimers()
    const fake = new FakeVice()
    fake.registersBody = async () => ({ PC: 0x5555 })

    const promise = runUntil(asVice(fake))
    await vi.advanceTimersByTimeAsync(RUN_UNTIL_DEFAULT_MS)
    const result = await promise

    expect(result).toMatchObject({
      reason: 'timeout',
      cause: 'timeout',
      pc: 0x5555,
      autoArmed: false,
      elapsedMs: RUN_UNTIL_DEFAULT_MS
    })
    expect(fake.state).toBe('stopped')
    expect(fake.pauseCalls).toBe(1)
    expect(fake.registerCalls).toBe(1)
    expect(fake.listenerCount(VICE_SESSION_EVENT)).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  test('clamps a zero timeout up to 1 ms', async () => {
    vi.useFakeTimers()
    const fake = new FakeVice()

    const promise = runUntil(asVice(fake), { timeoutMs: 0 })
    await vi.advanceTimersByTimeAsync(0)
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    const result = await promise

    expect(result.reason).toBe('timeout')
    expect(result.elapsedMs).toBe(1)
  })

  test('clamps an over-long timeout to RUN_UNTIL_MAX_MS', async () => {
    vi.useFakeTimers()
    const fake = new FakeVice()

    const promise = runUntil(asVice(fake), { timeoutMs: 999_999 })
    await vi.advanceTimersByTimeAsync(RUN_UNTIL_MAX_MS - 1)
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    const result = await promise

    expect(result.reason).toBe('timeout')
    expect(result.elapsedMs).toBe(RUN_UNTIL_MAX_MS)
  })

  test('abort clears the timer and listener, halts with registers() and resolves stopped with cause abort', async () => {
    vi.useFakeTimers()
    const fake = new FakeVice()
    fake.registersBody = async () => ({ PC: 0x6666, Y: 3 })
    const controller = new AbortController()

    const promise = runUntil(asVice(fake), { timeoutMs: 60_000 }, controller.signal)
    await vi.advanceTimersByTimeAsync(5)
    controller.abort()
    const result = await promise

    expect(result).toMatchObject({
      reason: 'stopped',
      cause: 'abort',
      pc: 0x6666,
      autoArmed: false,
      elapsedMs: 5
    })
    expect(result.registers.y).toBe(3)
    expect(fake.state).toBe('stopped')
    expect(fake.pauseCalls).toBe(1)
    expect(fake.registerCalls).toBe(1)
    expect(fake.listenerCount(VICE_SESSION_EVENT)).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  test('an already-aborted signal never resumes the CPU', async () => {
    vi.useFakeTimers()
    const fake = new FakeVice()
    fake.registersBody = async () => ({ PC: 0x7777 })
    const controller = new AbortController()
    controller.abort()

    const result = await runUntil(asVice(fake), {}, controller.signal)

    expect(result).toMatchObject({
      reason: 'stopped',
      cause: 'abort',
      pc: 0x7777,
      autoArmed: false
    })
    expect(fake.runCalls).toBe(0)
    expect(fake.registerCalls).toBe(1)
    expect(vi.getTimerCount()).toBe(0)
  })
})
