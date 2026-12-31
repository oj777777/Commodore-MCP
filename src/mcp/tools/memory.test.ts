// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { describe, expect, test, vi } from 'vitest'
import type { MachineId } from '../../core/shared/types'
import type { MemorySpaceReader } from '../../core/main/vice/memorySpaces'
import { computeChecksum } from '../../core/main/vice/checksum'
import { NO_VICE_SESSION_MESSAGE } from '../../core/main/vice/sessionErrors'
import type { McpSession } from '../session'
import type { McpToolContext } from './types'
import { memoryChecksumTool, memoryCompareTool } from './memory'

class FakeReader implements MemorySpaceReader {
  banks: Array<{ id: number; name: string }> = [
    { id: 0, name: 'default' },
    { id: 1, name: 'ram' },
    { id: 2, name: 'io' },
    { id: 3, name: 'cart' }
  ]
  banksAvailableCalls = 0
  bankReads: Array<{ bank: string; start: number; end: number }> = []
  ioReads: Array<{ start: number; end: number; io?: boolean }> = []
  defaultMemory = new Map<number, number>()
  latches = new Map<number, number>()
  fill: (address: number, bank: string) => number = (address) => address & 0xff
  writeMemory = vi.fn(async () => undefined)

  async banksAvailable(): Promise<Array<{ id: number; name: string }>> {
    this.banksAvailableCalls += 1
    return this.banks.map((entry) => ({ ...entry }))
  }

  async readMemoryBank(bank: string, start: number, end: number): Promise<Buffer> {
    this.bankReads.push({ bank, start, end })
    const bytes = Buffer.alloc(end - start + 1)
    for (let index = 0; index < bytes.length; index += 1) {
      const address = start + index
      bytes[index] =
        (bank === 'default' || bank === 'ram' ? this.defaultMemory.get(address) : undefined) ??
        this.fill(address, bank)
    }
    return bytes
  }

  async readMemory(start: number, end: number, io?: boolean): Promise<number[]> {
    this.ioReads.push({ start, end, ...(io !== undefined ? { io } : {}) })
    const values: number[] = []
    for (let address = start; address <= end; address += 1) {
      values.push(
        io === true
          ? (this.latches.get(address) ?? this.fill(address, 'io'))
          : (this.defaultMemory.get(address) ?? this.fill(address, 'default'))
      )
    }
    return values
  }

  setBytes(address: number, values: readonly number[]): void {
    for (const [offset, value] of values.entries()) {
      this.defaultMemory.set(address + offset, value)
    }
  }

  setLatches(address: number, values: readonly number[]): void {
    for (const [offset, value] of values.entries()) {
      this.latches.set(address + offset, value)
    }
  }
}

interface FakeContext {
  context: McpToolContext
  reader: FakeReader
  withResume: ReturnType<typeof vi.fn>
}

function makeContext(options: { machine?: MachineId; idle?: boolean } = {}): FakeContext {
  const reader = new FakeReader()
  const withResume = vi.fn(async (fn: () => Promise<unknown>) => fn())
  const vice = Object.assign(reader, {
    state: options.idle ? 'idle' : 'running',
    live: !options.idle
  })
  const session = {
    vice,
    config: { machine: options.machine ?? 'c64' },
    withResume
  } as unknown as McpSession
  return {
    context: { session, signal: new AbortController().signal, tools: new Map() },
    reader,
    withResume
  }
}

describe('memory_checksum tool metadata', () => {
  test('is a strict read tool with the exact request schema and defaults', () => {
    const tool = memoryChecksumTool()

    expect(tool.name).toBe('memory_checksum')
    expect(tool.permission).toBe('read')
    expect(tool.description.trim().length).toBeGreaterThan(0)
    expect(tool.description.length).toBeLessThanOrEqual(200)
    expect(tool.parameters).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: ['address', 'length'],
      properties: {
        address: { type: 'integer', minimum: 0, maximum: 65535 },
        length: { type: 'integer', minimum: 1, maximum: 65536 },
        algorithm: {
          type: 'string',
          enum: ['fnv1a32', 'crc32', 'crc16ccitt', 'sha256'],
          default: 'fnv1a32'
        },
        bank: { type: 'string' },
        io: { const: true },
        colorRam: { const: true },
        includeHex: { type: 'boolean', default: false },
        expected: { type: 'string' },
        compare: { type: 'string', enum: ['eq', 'ne'], default: 'eq' }
      }
    })
    const parameters = tool.parameters as { properties: Record<string, unknown>; $comment?: string }
    expect(Object.keys(parameters.properties).sort()).toEqual(
      [
        'address',
        'algorithm',
        'bank',
        'colorRam',
        'compare',
        'expected',
        'includeHex',
        'io',
        'length'
      ].sort()
    )
    expect(parameters.$comment).toMatch(/at most one|one selector/i)
    expect(parameters.$comment).toMatch(/\$ffff/)
    expect(parameters.$comment).toMatch(/4096/)
  })

  test('parses strict requests, applies schema defaults and rejects every documented invalid shape', () => {
    const tool = memoryChecksumTool()

    expect(tool.parse({ address: 0x1000, length: 9 })).toEqual({
      address: 0x1000,
      length: 9,
      algorithm: 'fnv1a32',
      includeHex: false
    })
    expect(
      tool.parse({
        address: 0x1000,
        length: 9,
        algorithm: 'crc32',
        bank: 'ram',
        includeHex: true,
        expected: '0xCBF43926',
        compare: 'ne'
      })
    ).toMatchObject({
      algorithm: 'crc32',
      bank: 'ram',
      includeHex: true,
      expected: '0xCBF43926',
      compare: 'ne'
    })

    const invalid: unknown[] = [
      { address: 0x1000, length: 9, extra: true },
      { address: 65536, length: 1 },
      { address: -1, length: 1 },
      { address: 1.5, length: 1 },
      { address: 0, length: 0 },
      { address: 0, length: 65537 },
      { address: 0xffff, length: 2 },
      { address: 0, length: 1, algorithm: 'md5' },
      { address: 0, length: 1, bank: '' },
      { address: 0, length: 1, bank: 7 },
      { address: 0, length: 1, bank: 'ram', io: true },
      { address: 0xd800, length: 1, io: true, colorRam: true },
      { address: 0, length: 1, io: false },
      { address: 0, length: 1, colorRam: false },
      { address: 0, length: 4097, includeHex: true },
      { address: 0, length: 1, includeHex: 'yes' },
      { address: 0, length: 1, compare: 'eq' },
      { address: 0, length: 1, compare: 'ne' },
      { address: 0, length: 1, compare: 'gt' },
      { address: 0, length: 1, expected: 'bb86b11' },
      { address: 0, length: 1, algorithm: 'sha256', expected: 'bb86b11c' },
      { address: 0xd7ff, length: 1, colorRam: true },
      { address: 0xdbff, length: 2, colorRam: true }
    ]
    for (const args of invalid) {
      expect(() => tool.parse(args), JSON.stringify(args)).toThrow()
    }
  })
})

describe('memory_checksum tool execution', () => {
  test('wraps one withResume call around a chunked read and returns the core result', async () => {
    const { context, reader, withResume } = makeContext()
    const tool = memoryChecksumTool()

    const result = await tool.execute(
      tool.parse({ address: 0, length: 65536, algorithm: 'sha256' }),
      context
    )

    const expected = Buffer.alloc(65536)
    for (let index = 0; index < expected.length; index += 1) expected[index] = index & 0xff
    expect(result).toMatchObject({
      address: 0,
      end: 0xffff,
      length: 65536,
      algorithm: 'sha256',
      digest: computeChecksum(expected, 'sha256'),
      bytesRead: 65536,
      space: 'default',
      bank: 'default',
      io: false,
      colorRam: false,
      normalized: null
    })
    expect(result).not.toHaveProperty('hex')
    expect(result).not.toHaveProperty('expected')
    expect(result).not.toHaveProperty('compare')
    expect(result).not.toHaveProperty('matches')
    expect(result).not.toHaveProperty('__mcpImage')
    expect(result).not.toHaveProperty('__mcpImages')
    expect(withResume).toHaveBeenCalledTimes(1)
    expect(reader.bankReads).toHaveLength(16)
    for (const call of reader.bankReads) {
      expect(call.end - call.start + 1).toBeLessThanOrEqual(4096)
    }
    expect(reader.writeMemory).not.toHaveBeenCalled()
  })

  test('returns normalized expected/match fields and selector echoes', async () => {
    const { context, reader, withResume } = makeContext()
    reader.setBytes(0x1000, Array.from(Buffer.from('123456789', 'ascii')))
    reader.setLatches(0xd400, [0x20, 0x21])
    reader.setBytes(0xd800, [0xf5, 0x07])
    const tool = memoryChecksumTool()

    const checksum = await tool.execute(
      tool.parse({
        address: 0x1000,
        length: 9,
        algorithm: 'crc32',
        expected: '0XCBF43926',
        includeHex: true
      }),
      context
    )
    expect(checksum).toEqual({
      address: 0x1000,
      end: 0x1008,
      length: 9,
      algorithm: 'crc32',
      digest: 'cbf43926',
      bytesRead: 9,
      space: 'default',
      bank: 'default',
      io: false,
      colorRam: false,
      normalized: null,
      hex: Buffer.from('123456789', 'ascii').toString('hex'),
      expected: 'cbf43926',
      compare: 'eq',
      matches: true
    })

    const io = await tool.execute(tool.parse({ address: 0xd400, length: 2, io: true }), context)
    expect(io).toMatchObject({ space: 'io', bank: 'io', io: true, colorRam: false })

    const color = await tool.execute(
      tool.parse({ address: 0xd800, length: 2, colorRam: true, expected: '00000000' }),
      context
    )
    expect(color).toMatchObject({
      space: 'color',
      bank: 'default',
      io: false,
      colorRam: true,
      normalized: 'low-nibble',
      expected: '00000000',
      compare: 'eq',
      matches: false
    })
    expect(withResume).toHaveBeenCalledTimes(3)
    expect(reader.writeMemory).not.toHaveBeenCalled()
  })

  test('rejects machine-incompatible or tampered selectors before withResume and reader calls', async () => {
    const vic20 = makeContext({ machine: 'vic20' })
    const checksumTool = memoryChecksumTool()
    await expect(
      checksumTool.execute(
        checksumTool.parse({ address: 0xd800, length: 1, colorRam: true }),
        vic20.context
      )
    ).rejects.toThrow(/C64 and C128/)
    expect(vic20.withResume).not.toHaveBeenCalled()
    expect(vic20.reader.banksAvailableCalls).toBe(0)
    expect(vic20.reader.bankReads).toEqual([])

    const c64 = makeContext()
    const tampered = {
      address: 0,
      length: 1,
      algorithm: 'fnv1a32',
      includeHex: false,
      bank: 'ram',
      io: true
    }
    await expect(checksumTool.execute(tampered as never, c64.context)).rejects.toThrow(
      /at most one memory space selector/i
    )
    expect(c64.withResume).not.toHaveBeenCalled()
    expect(c64.reader.banksAvailableCalls).toBe(0)
    expect(c64.reader.bankReads).toEqual([])

    await expect(
      checksumTool.execute(
        checksumTool.parse({ address: 0, length: 1, bank: 'cartridge' }),
        c64.context
      )
    ).rejects.toThrow(/available banks: default, ram, io/i)
    expect(c64.reader.bankReads).toEqual([])
    expect(c64.reader.ioReads).toEqual([])
  })

  test('requires a live VICE session before running', async () => {
    const { context, reader, withResume } = makeContext({ idle: true })
    const tool = memoryChecksumTool()

    await expect(tool.execute(tool.parse({ address: 0, length: 1 }), context)).rejects.toThrow(
      NO_VICE_SESSION_MESSAGE
    )
    expect(withResume).not.toHaveBeenCalled()
    expect(reader.banksAvailableCalls).toBe(0)
    expect(reader.bankReads).toEqual([])
  })
})

describe('memory_compare tool metadata', () => {
  test('is a strict read tool with the exact nested side schema and defaults', () => {
    const tool = memoryCompareTool()

    expect(tool.name).toBe('memory_compare')
    expect(tool.permission).toBe('read')
    expect(tool.description.trim().length).toBeGreaterThan(0)
    expect(tool.description.length).toBeLessThanOrEqual(200)
    const parameters = tool.parameters as {
      type: string
      additionalProperties: boolean
      required: string[]
      $comment?: string
      properties: Record<string, unknown>
    }
    expect(parameters).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: ['a', 'b'],
      properties: {
        a: {
          type: 'object',
          additionalProperties: false,
          required: ['address', 'length'],
          properties: {
            address: { type: 'integer', minimum: 0, maximum: 65535 },
            length: { type: 'integer', minimum: 1, maximum: 65536 },
            bank: { type: 'string' },
            io: { const: true },
            colorRam: { const: true }
          }
        },
        b: {
          type: 'object',
          additionalProperties: false,
          required: ['address', 'length'],
          properties: {
            address: { type: 'integer', minimum: 0, maximum: 65535 },
            length: { type: 'integer', minimum: 1, maximum: 65536 },
            bank: { type: 'string' },
            io: { const: true },
            colorRam: { const: true }
          }
        },
        maxMismatches: { type: 'integer', minimum: 1, maximum: 256, default: 64 },
        includeValues: { type: 'boolean', default: true }
      }
    })
    expect(Object.keys(parameters.properties).sort()).toEqual([
      'a',
      'b',
      'includeValues',
      'maxMismatches'
    ])
    expect(parameters.$comment).toMatch(/no matches|not.*matches/i)
    expect(parameters.$comment).toMatch(/at most one|one selector/i)
    expect(parameters.$comment).toMatch(/\$ffff/)
  })

  test('parses strict nested requests with defaults and rejects malformed shapes', () => {
    const tool = memoryCompareTool()

    expect(
      tool.parse({
        a: { address: 0x1000, length: 4 },
        b: { address: 0x2000, length: 4 }
      })
    ).toEqual({
      a: { address: 0x1000, length: 4 },
      b: { address: 0x2000, length: 4 },
      maxMismatches: 64,
      includeValues: true
    })
    expect(
      tool.parse({
        a: { address: 0x1000, length: 4, bank: 'ram' },
        b: { address: 0xd800, length: 4, colorRam: true },
        maxMismatches: 256,
        includeValues: false
      })
    ).toEqual({
      a: { address: 0x1000, length: 4, bank: 'ram' },
      b: { address: 0xd800, length: 4, colorRam: true },
      maxMismatches: 256,
      includeValues: false
    })

    const invalid: unknown[] = [
      {},
      { a: { address: 0, length: 1 } },
      { addressA: 0, addressB: 1, length: 1 },
      { a: { address: 0, length: 1 }, b: { address: 1, length: 1 }, extra: true },
      { a: { address: 0, length: 1, extra: true }, b: { address: 1, length: 1 } },
      { a: { address: 0, length: 1 }, b: { address: 1, length: 1, extra: true } },
      { a: { address: 0, length: 1, bank: 'ram', io: true }, b: { address: 1, length: 1 } },
      { a: { address: 0, length: 1 }, b: { address: 1, length: 1, io: true, colorRam: true } },
      { a: { address: 0, length: 1, io: false }, b: { address: 1, length: 1 } },
      { a: { address: 0, length: 1, colorRam: false }, b: { address: 1, length: 1 } },
      { a: { address: 0xffff, length: 2 }, b: { address: 1, length: 1 } },
      { a: { address: 0, length: 1 }, b: { address: 0xffff, length: 2 } },
      { a: { address: 0x10000, length: 1 }, b: { address: 1, length: 1 } },
      { a: { address: 0, length: 0 }, b: { address: 1, length: 1 } },
      { a: { address: 0, length: 1 }, b: { address: 1, length: 65537 } },
      { a: { address: 0, length: 1, bank: '' }, b: { address: 1, length: 1 } },
      { a: { address: 0, length: 1 }, b: { address: 0xd7ff, length: 1, colorRam: true } },
      { a: { address: 0, length: 1 }, b: { address: 1, length: 1 }, maxMismatches: 0 },
      { a: { address: 0, length: 1 }, b: { address: 1, length: 1 }, maxMismatches: 257 },
      { a: { address: 0, length: 1 }, b: { address: 1, length: 1 }, maxMismatches: 1.5 },
      { a: { address: 0, length: 1 }, b: { address: 1, length: 1 }, includeValues: 'yes' }
    ]
    for (const args of invalid) {
      expect(() => tool.parse(args), JSON.stringify(args)).toThrow()
    }
  })
})

describe('memory_compare tool execution', () => {
  test('wraps one withResume call around both chunked sides and returns no matches key', async () => {
    const { context, reader, withResume } = makeContext()
    reader.fill = (address, bank) => (bank === 'cart' && address === 0xffff ? 1 : 0)
    const tool = memoryCompareTool()

    const result = (await tool.execute(
      tool.parse({
        a: { address: 0, length: 65536 },
        b: { address: 0, length: 65536, bank: 'cart' },
        maxMismatches: 2
      }),
      context
    )) as Record<string, unknown>

    expect(result).toMatchObject({
      identical: false,
      lengthA: 65536,
      lengthB: 65536,
      comparedBytes: 65536,
      lengthEqual: true,
      lengthMismatch: false,
      mismatchCount: 1,
      firstMismatch: { offset: 65535, addressA: 65535, addressB: 65535, a: 0, b: 1 },
      mismatches: [{ offset: 65535, addressA: 65535, addressB: 65535, a: 0, b: 1 }],
      mismatchesTruncated: false,
      maxMismatches: 2,
      includeValues: true,
      a: {
        address: 0,
        endAddressInclusive: 65535,
        length: 65536,
        space: 'default',
        bank: 'default',
        io: false,
        colorRam: false
      },
      b: {
        address: 0,
        endAddressInclusive: 65535,
        length: 65536,
        space: 'cart',
        bank: 'cart',
        io: false,
        colorRam: false
      }
    })
    expect('matches' in result).toBe(false)
    expect(result).not.toHaveProperty('__mcpImage')
    expect(result).not.toHaveProperty('__mcpImages')
    expect(withResume).toHaveBeenCalledTimes(1)
    expect(reader.bankReads).toHaveLength(32)
    for (const call of reader.bankReads) {
      expect(call.end - call.start + 1).toBeLessThanOrEqual(4096)
    }
    expect(reader.writeMemory).not.toHaveBeenCalled()
  })

  test('handles length mismatch, truncation, includeValues false and selector echo', async () => {
    const { context, reader, withResume } = makeContext()
    reader.setBytes(0x1000, [1, 9, 3, 4])
    reader.setBytes(0x2000, [1, 2])
    const tool = memoryCompareTool()

    const result = await tool.execute(
      tool.parse({
        a: { address: 0x1000, length: 4, bank: 'ram' },
        b: { address: 0x2000, length: 2 },
        maxMismatches: 1,
        includeValues: false
      }),
      context
    )
    expect(result).toMatchObject({
      identical: false,
      lengthA: 4,
      lengthB: 2,
      comparedBytes: 2,
      lengthEqual: false,
      lengthMismatch: true,
      mismatchCount: 1,
      firstMismatch: { offset: 1, addressA: 0x1001, addressB: 0x2001 },
      mismatches: [{ offset: 1, addressA: 0x1001, addressB: 0x2001 }],
      mismatchesTruncated: false,
      maxMismatches: 1,
      includeValues: false,
      a: {
        address: 0x1000,
        endAddressInclusive: 0x1003,
        length: 4,
        space: 'ram',
        bank: 'ram',
        io: false,
        colorRam: false
      },
      b: {
        address: 0x2000,
        endAddressInclusive: 0x2001,
        length: 2,
        space: 'default',
        bank: 'default',
        io: false,
        colorRam: false
      }
    })
    expect(result).not.toHaveProperty('matches')
    const first = (result as { firstMismatch: Record<string, unknown> }).firstMismatch
    expect('a' in first).toBe(false)
    expect('b' in first).toBe(false)
    expect(withResume).toHaveBeenCalledTimes(1)
    expect(reader.writeMemory).not.toHaveBeenCalled()
  })

  test('rejects invalid or tampered selectors, machines and unknown banks before reads', async () => {
    const vic20 = makeContext({ machine: 'vic20' })
    const tool = memoryCompareTool()
    await expect(
      tool.execute(
        tool.parse({
          a: { address: 0, length: 1 },
          b: { address: 0xd800, length: 1, colorRam: true }
        }),
        vic20.context
      )
    ).rejects.toThrow(/C64 and C128/)
    expect(vic20.withResume).not.toHaveBeenCalled()
    expect(vic20.reader.banksAvailableCalls).toBe(0)
    expect(vic20.reader.bankReads).toEqual([])

    const c64 = makeContext()
    const tampered = {
      a: { address: 0, length: 1, bank: 'ram', io: true },
      b: { address: 1, length: 1 },
      maxMismatches: 64,
      includeValues: true
    }
    await expect(tool.execute(tampered as never, c64.context)).rejects.toThrow(
      /at most one memory space selector/i
    )
    expect(c64.withResume).not.toHaveBeenCalled()
    expect(c64.reader.banksAvailableCalls).toBe(0)
    expect(c64.reader.bankReads).toEqual([])

    await expect(
      tool.execute(
        tool.parse({
          a: { address: 0, length: 1 },
          b: { address: 1, length: 1, bank: 'cartridge' }
        }),
        c64.context
      )
    ).rejects.toThrow(/available banks: default, ram, io/i)
    expect(c64.reader.bankReads).toEqual([])
    expect(c64.reader.ioReads).toEqual([])
  })

  test('requires a live VICE session before running', async () => {
    const { context, reader, withResume } = makeContext({ idle: true })
    const tool = memoryCompareTool()

    await expect(
      tool.execute(
        tool.parse({ a: { address: 0, length: 1 }, b: { address: 1, length: 1 } }),
        context
      )
    ).rejects.toThrow(NO_VICE_SESSION_MESSAGE)
    expect(withResume).not.toHaveBeenCalled()
    expect(reader.banksAvailableCalls).toBe(0)
    expect(reader.bankReads).toEqual([])
  })
})
