// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test, vi } from 'vitest'
import type {
  CollisionState,
  MemoryMapResult,
  SidState,
  ViceControl,
  VicState
} from '../../core/main/vice/control'
import { SymbolIndex } from '../../core/main/vice/symbols'
import type { McpSession } from '../session'
import {
  collisionStateTool,
  memoryMapTool,
  sidStateTool,
  symbolLookupTool,
  vicStateTool
} from './state'
import type { McpToolContext } from './types'

const VIC_STATE: VicState = {
  supported: true,
  machine: 'c64',
  mode: { ecm: false, bmm: false, mcm: false, den: true, rsel: true, csel: true },
  scrollX: 0,
  scrollY: 0,
  rasterHigh: false,
  vicBank: 3,
  screenAddress: 0xc400,
  bitmapAddress: null,
  charsetAddress: 0xd000,
  borderColor: 14,
  backgroundColor: 6,
  backgroundColors: [6, 2, 8, 10],
  sprites: [],
  irq: { line: 0, mask: 0, status: 0 },
  raw: { dd00: 0, dd02: 3 },
  warnings: []
}

const COLLISION_STATE: CollisionState = {
  supported: true,
  machine: 'c64',
  spriteSprite: { raw: 0x81, matrix: [] },
  spriteBackground: { raw: 0x0a, matrix: [] },
  enabledSprites: [0, 2]
}

const SID_STATE: SidState = {
  supported: true,
  machine: 'c64',
  model: '8580',
  clockHz: 985248,
  voices: [],
  filter: {
    cutoff: 0x567,
    cutoffHz: 8000,
    resonance: 0xa,
    routing: 0xf,
    mode: 'low',
    volume: 0xf
  },
  raw: { d400: 0 }
}

const MEMORY_MAP: MemoryMapResult = {
  supported: true,
  machine: 'c64',
  cpuPort: 0x37,
  banking: { loram: true, hiram: true, charen: true },
  regions: [{ start: 0xa000, end: 0xbfff, name: 'BASIC ROM', kind: 'rom' }],
  overlaps: [],
  candidateFreeRanges: [{ start: 0x0200, end: 0x9fff, size: 0x9e00 }],
  warnings: [],
  cartridge: 'unknown'
}

interface FakeContext {
  context: McpToolContext
  withResume: ReturnType<typeof vi.fn>
  vicState: ReturnType<typeof vi.fn>
  collisionState: ReturnType<typeof vi.fn>
  sidState: ReturnType<typeof vi.fn>
  memoryMap: ReturnType<typeof vi.fn>
}

function fakeContext(): FakeContext {
  const vicState = vi.fn(async () => VIC_STATE)
  const collisionState = vi.fn(async () => COLLISION_STATE)
  const sidState = vi.fn(async () => SID_STATE)
  const memoryMap = vi.fn(async () => MEMORY_MAP)
  const withResume = vi.fn(async (fn: () => Promise<unknown>) => fn())
  const control = {
    vicState,
    collisionState,
    sidState,
    memoryMap
  } as unknown as ViceControl
  const session = { control, withResume } as unknown as McpSession
  const context: McpToolContext = {
    session,
    signal: new AbortController().signal,
    tools: new Map()
  }
  return { context, withResume, vicState, collisionState, sidState, memoryMap }
}

describe('vic_state tool metadata', () => {
  test('is a read-only tool that takes no arguments', () => {
    const tool = vicStateTool()

    expect(tool.name).toBe('vic_state')
    expect(tool.permission).toBe('read')
    expect(tool.description.trim().length).toBeGreaterThan(0)
    expect(tool.parameters).toEqual({ type: 'object', properties: {}, required: [] })
    expect(tool.parse({})).toEqual({})
  })
})

describe('vic_state tool execution', () => {
  test('delegates to control.vicState through withResume', async () => {
    const { context, withResume, vicState } = fakeContext()
    const tool = vicStateTool()

    await expect(tool.execute(tool.parse({}), context)).resolves.toBe(VIC_STATE)
    expect(vicState).toHaveBeenCalledTimes(1)
    expect(withResume).toHaveBeenCalledTimes(1)
  })
})

describe('collision_state tool metadata', () => {
  test('is a read-only tool that takes no arguments', () => {
    const tool = collisionStateTool()

    expect(tool.name).toBe('collision_state')
    expect(tool.permission).toBe('read')
    expect(tool.description.trim().length).toBeGreaterThan(0)
    expect(tool.parameters).toEqual({ type: 'object', properties: {}, required: [] })
    expect(tool.parse({})).toEqual({})
  })
})

describe('collision_state tool execution', () => {
  test('delegates to control.collisionState through withResume', async () => {
    const { context, withResume, collisionState } = fakeContext()
    const tool = collisionStateTool()

    await expect(tool.execute(tool.parse({}), context)).resolves.toBe(COLLISION_STATE)
    expect(collisionState).toHaveBeenCalledTimes(1)
    expect(withResume).toHaveBeenCalledTimes(1)
  })
})

describe('sid_state tool metadata', () => {
  test('is a read-only tool that takes no arguments', () => {
    const tool = sidStateTool()

    expect(tool.name).toBe('sid_state')
    expect(tool.permission).toBe('read')
    expect(tool.description.trim().length).toBeGreaterThan(0)
    expect(tool.description.length).toBeLessThan(200)
    expect(tool.parameters).toEqual({ type: 'object', properties: {}, required: [] })
    expect(tool.parse({})).toEqual({})
  })
})

describe('sid_state tool execution', () => {
  test('delegates to control.sidState through withResume', async () => {
    const { context, withResume, sidState } = fakeContext()
    const tool = sidStateTool()

    await expect(tool.execute(tool.parse({}), context)).resolves.toBe(SID_STATE)
    expect(sidState).toHaveBeenCalledTimes(1)
    expect(withResume).toHaveBeenCalledTimes(1)
  })
})

describe('memory_map tool metadata', () => {
  test('is a read-only tool that takes no arguments', () => {
    const tool = memoryMapTool()

    expect(tool.name).toBe('memory_map')
    expect(tool.permission).toBe('read')
    expect(tool.description.trim().length).toBeGreaterThan(0)
    expect(tool.description.length).toBeLessThan(200)
    expect(tool.parameters).toEqual({ type: 'object', properties: {}, required: [] })
    expect(tool.parse({})).toEqual({})
  })
})

describe('memory_map tool execution', () => {
  test('delegates to control.memoryMap through withResume', async () => {
    const { context, withResume, memoryMap } = fakeContext()
    const tool = memoryMapTool()

    await expect(tool.execute(tool.parse({}), context)).resolves.toBe(MEMORY_MAP)
    expect(memoryMap).toHaveBeenCalledTimes(1)
    expect(withResume).toHaveBeenCalledTimes(1)
  })
})

interface FakeSymbolContext {
  context: McpToolContext
  withResume: ReturnType<typeof vi.fn>
}

function fakeSymbolContext(symbols?: SymbolIndex): FakeSymbolContext {
  const withResume = vi.fn(async (fn: () => Promise<unknown>) => fn())
  const session = { symbols, withResume } as unknown as McpSession
  const context: McpToolContext = {
    session,
    signal: new AbortController().signal,
    tools: new Map()
  }
  return { context, withResume }
}

function bulkSymbolLabels(count: number): Record<string, number> {
  const labels: Record<string, number> = {}
  for (let index = 0; index < count; index += 1) {
    labels[`sym${index.toString().padStart(3, '0')}`] = 0x1000 + index * 2
  }
  return labels
}

async function runLookup(
  symbols: SymbolIndex,
  args: Record<string, unknown>
): Promise<{
  query: string
  matches: Array<Record<string, unknown>>
  nearest?: Record<string, unknown>
}> {
  const tool = symbolLookupTool()
  const { context } = fakeSymbolContext(symbols)
  return (await tool.execute(tool.parse(args), context)) as {
    query: string
    matches: Array<Record<string, unknown>>
    nearest?: Record<string, unknown>
  }
}

describe('symbol_lookup tool metadata', () => {
  test('is a read-only tool with query, mode and limit arguments', () => {
    const tool = symbolLookupTool()
    const properties = tool.parameters.properties as Record<string, Record<string, unknown>>

    expect(tool.name).toBe('symbol_lookup')
    expect(tool.permission).toBe('read')
    expect(tool.description.trim().length).toBeGreaterThan(0)
    expect(tool.description.length).toBeLessThan(200)
    expect(tool.parameters.required).toEqual(['query'])
    expect(Object.keys(properties)).toEqual(['query', 'mode', 'limit'])
    expect(properties.query).toMatchObject({ type: 'string', minLength: 1 })
    expect(properties.mode).toMatchObject({
      type: 'string',
      enum: ['auto', 'exact', 'prefix', 'contains', 'address', 'nearest'],
      default: 'auto'
    })
    expect(properties.limit).toMatchObject({ type: 'integer', minimum: 1, default: 20 })
    expect(properties.limit).not.toHaveProperty('maximum')
    expect(String(properties.limit?.description)).toContain('200')
    expect(tool.parse({ query: 'main' })).toEqual({ query: 'main', mode: 'auto', limit: 20 })
  })

  test('rejects an empty query and a limit below one', () => {
    const tool = symbolLookupTool()

    expect(() => tool.parse({ query: '' })).toThrow()
    expect(() => tool.parse({ query: '   ' })).toThrow()
    expect(tool.parse({ query: ' main ' })).toEqual({ query: 'main', mode: 'auto', limit: 20 })
    expect(() => tool.parse({})).toThrow()
    expect(() => tool.parse({ query: 'main', limit: 0 })).toThrow()
    expect(() => tool.parse({ query: 'main', limit: 1.5 })).toThrow()
  })
})

describe('symbol_lookup tool execution', () => {
  test('rejects with an actionable error when there is no build', async () => {
    const tool = symbolLookupTool()
    const { context, withResume } = fakeSymbolContext()

    await expect(tool.execute(tool.parse({ query: 'main' }), context)).rejects.toThrow(
      'Build or start the project before using symbols.'
    )
    expect(withResume).not.toHaveBeenCalled()
  })

  test('does not use withResume when symbols exist', async () => {
    const tool = symbolLookupTool()
    const { context, withResume } = fakeSymbolContext(new SymbolIndex({ main: 0x0810 }))

    await expect(tool.execute(tool.parse({ query: 'main' }), context)).resolves.toMatchObject({
      query: 'main'
    })
    expect(withResume).not.toHaveBeenCalled()
  })

  test('prefers a case-sensitive exact match, then falls back case-insensitively', async () => {
    const exact = await runLookup(new SymbolIndex({ main: 0x1000, Main: 0x2000 }), {
      query: 'Main',
      mode: 'exact'
    })
    expect(exact.matches).toEqual([{ name: 'Main', address: 0x2000, hex: '$2000' }])

    const fallback = await runLookup(new SymbolIndex({ ReadKey: 0xc020 }), {
      query: 'readkey',
      mode: 'exact'
    })
    expect(fallback.matches).toEqual([{ name: 'ReadKey', address: 0xc020, hex: '$c020' }])
  })

  test('supports prefix and contains lookups', async () => {
    const prefix = await runLookup(
      new SymbolIndex({ main: 0x1000, mainLoop: 0x2000, other: 0x3000 }),
      {
        query: 'main',
        mode: 'prefix'
      }
    )
    expect(prefix.matches.map((match) => match.name)).toEqual(['main', 'mainLoop'])

    const contains = await runLookup(
      new SymbolIndex({ keyboard: 0x1000, readKey: 0x2000, other: 0x3000 }),
      { query: 'KEY', mode: 'contains' }
    )
    expect(contains.matches.map((match) => match.name)).toEqual(['keyboard', 'readKey'])
  })

  test('accepts $, 0x and decimal address queries', async () => {
    const symbols = new SymbolIndex({ start: 0x0810 })

    for (const query of ['$0810', '0x0810', '2064']) {
      const result = await runLookup(symbols, { query, mode: 'address' })
      expect(result.matches).toEqual([{ name: 'start', address: 0x0810, hex: '$0810' }])
    }
  })

  test('parses $ and 0x addresses in auto mode', async () => {
    const symbols = new SymbolIndex({ start: 0x0810 })

    for (const query of ['$0810', '0x0810']) {
      const result = await runLookup(symbols, { query })
      expect(result.matches).toEqual([{ name: 'start', address: 0x0810, hex: '$0810' }])
    }

    // A bare decimal stays a name query in auto mode.
    expect((await runLookup(symbols, { query: '2064' })).matches).toEqual([])
  })

  test('nearest returns the closest symbol at or below the address with an offset', async () => {
    const symbols = new SymbolIndex({ first: 0x1000, second: 0x2000, third: 0x3000 })

    const result = await runLookup(symbols, { query: '$2005', mode: 'nearest' })
    expect(result.matches).toEqual([])
    expect(result.nearest).toEqual({ name: 'second', address: 0x2000, hex: '$2000', offset: 5 })
  })

  test('nearest yields an empty result below the first symbol', async () => {
    const result = await runLookup(new SymbolIndex({ first: 0x1000 }), {
      query: '$0fff',
      mode: 'nearest'
    })

    expect(result.matches).toEqual([])
    expect(result.nearest).toBeUndefined()
  })

  test('defaults the limit to 20 and honours an explicit limit', async () => {
    const symbols = new SymbolIndex(bulkSymbolLabels(30))

    expect((await runLookup(symbols, { query: 'sym', mode: 'prefix' })).matches).toHaveLength(20)
    expect(
      (await runLookup(symbols, { query: 'sym', mode: 'prefix', limit: 5 })).matches
    ).toHaveLength(5)
  })

  test('accepts a limit above 200 and lets SymbolIndex cap it', async () => {
    const symbols = new SymbolIndex(bulkSymbolLabels(250))
    const result = await runLookup(symbols, { query: 'sym', mode: 'prefix', limit: 1000 })

    expect(result.matches).toHaveLength(200)
  })
})
