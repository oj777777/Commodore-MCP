// SPDX-License-Identifier: GPL-3.0-or-later
import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { ViceSession } from '../core/main/vice/session'
import { VICE_SESSION_EVENT } from '../core/main/vice/session'
import type { ViceSessionState } from '../core/shared/types'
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

/**
 * EventEmitter fake for a stopped ViceSession. It records when `run()` is
 * called relative to listener registration so the run-until ordering test can
 * prove the state listener is armed first.
 */
class FakeVice extends EventEmitter {
  state: ViceSessionState = 'stopped'
  lastRegisters?: RegisterMap
  runCalls = 0
  registerCalls = 0
  listenerCountAtRun: number | null = null
  runBody: () => Promise<void> = async () => undefined
  registersBody: () => Promise<RegisterMap> = async () => ({ PC: 0x1234 })

  async run(): Promise<void> {
    this.runCalls += 1
    this.listenerCountAtRun = this.listenerCount(VICE_SESSION_EVENT)
    await this.runBody()
  }

  async registers(): Promise<RegisterMap> {
    this.registerCalls += 1
    return this.registersBody()
  }

  stopAt(registers?: RegisterMap): void {
    this.emit(VICE_SESSION_EVENT, { state: 'stopped', registers })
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
      expect(lines.every((line) => line.length === cols)).toBe(true)
      expect(text.endsWith('\n')).toBe(false)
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
    expect(lines[0]).toBe(`HELLO${' '.repeat(35)}`)
    expect(lines[1]).toBe(`A${' '.repeat(39)}`)
  })

  test('forwards the io flag', async () => {
    const fake = new FakeMemoryVice((start, end) => new Array(end - start + 1).fill(32))
    await screenText(asMemoryVice(fake), 'c64', true)
    expect(fake.reads).toEqual([{ start: 0x0400, end: 0x07e7, io: true }])
  })

  test('chunks reads above 4096 cells without losing order', async () => {
    const original = SCREEN_BASES.c64
    try {
      SCREEN_BASES.c64 = { base: 0x0400, cols: 100, rows: 50 }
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
      SCREEN_BASES.c64 = original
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
  test('requires a stopped emulator', async () => {
    const fake = new FakeVice()
    fake.state = 'running'
    await expect(runUntil(asVice(fake))).rejects.toThrow('The emulator is not stopped.')
    expect(fake.runCalls).toBe(0)
    expect(fake.listenerCount(VICE_SESSION_EVENT)).toBe(0)
  })

  test('resolves a breakpoint when the stopped PC matches the requested address', async () => {
    vi.useFakeTimers()
    const fake = new FakeVice()
    fake.runBody = async () => fake.stopAt({ PC: 0x0810 })

    const result = await runUntil(asVice(fake), { address: 0x0810 })

    expect(result.reason).toBe('breakpoint')
    expect(result.pc).toBe(0x0810)
    expect(result.registers.pc).toBe(0x0810)
    expect(result.registers.raw).toEqual({ PC: 0x0810 })
    expect(fake.listenerCountAtRun).toBe(1)
    expect(fake.listenerCount(VICE_SESSION_EVENT)).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  test('resolves stopped for a stop when no address was requested', async () => {
    vi.useFakeTimers()
    const fake = new FakeVice()
    fake.runBody = async () => fake.stopAt({ PC: 0x2222, A: 7 })

    const result = await runUntil(asVice(fake))

    expect(result.reason).toBe('stopped')
    expect(result.pc).toBe(0x2222)
    expect(result.registers.a).toBe(7)
    expect(fake.registerCalls).toBe(0)
    expect(fake.listenerCount(VICE_SESSION_EVENT)).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  test('falls back to registers() when the stop event carries none', async () => {
    vi.useFakeTimers()
    const fake = new FakeVice()
    fake.registersBody = async () => ({ PC: 0x3333, X: 9 })
    fake.runBody = async () => fake.stopAt()

    const result = await runUntil(asVice(fake))

    expect(result.reason).toBe('stopped')
    expect(result.pc).toBe(0x3333)
    expect(result.registers.x).toBe(9)
    expect(fake.registerCalls).toBe(1)
  })

  test('ignores a stop at a different PC while waiting for the requested address', async () => {
    vi.useFakeTimers()
    const fake = new FakeVice()
    fake.registersBody = async () => ({ PC: 0x4444 })
    fake.runBody = async () => fake.stopAt({ PC: 0x1111 })

    const promise = runUntil(asVice(fake), { address: 0x4444, timeoutMs: 5000 })
    await vi.advanceTimersByTimeAsync(5000)
    const result = await promise

    expect(result.reason).toBe('timeout')
    expect(result.pc).toBe(0x4444)
    expect(fake.registerCalls).toBe(1)
  })

  test('times out after the default and halts deterministically', async () => {
    vi.useFakeTimers()
    const fake = new FakeVice()
    fake.registersBody = async () => ({ PC: 0x5555 })

    const promise = runUntil(asVice(fake))
    await vi.advanceTimersByTimeAsync(RUN_UNTIL_DEFAULT_MS)
    const result = await promise

    expect(result.reason).toBe('timeout')
    expect(result.pc).toBe(0x5555)
    expect(result.elapsedMs).toBe(RUN_UNTIL_DEFAULT_MS)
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

  test('abort clears the timer and listener, halts with registers() and resolves stopped', async () => {
    vi.useFakeTimers()
    const fake = new FakeVice()
    fake.registersBody = async () => ({ PC: 0x6666, Y: 3 })
    const controller = new AbortController()

    const promise = runUntil(asVice(fake), { timeoutMs: 60_000 }, controller.signal)
    await vi.advanceTimersByTimeAsync(5)
    controller.abort()
    const result = await promise

    expect(result.reason).toBe('stopped')
    expect(result.pc).toBe(0x6666)
    expect(result.registers.y).toBe(3)
    expect(result.elapsedMs).toBe(5)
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

    expect(result.reason).toBe('stopped')
    expect(result.pc).toBe(0x7777)
    expect(fake.runCalls).toBe(0)
    expect(fake.registerCalls).toBe(1)
    expect(vi.getTimerCount()).toBe(0)
  })
})
