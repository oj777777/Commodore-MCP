// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { describe, expect, test, vi } from 'vitest'
import type { CharsetViewResult, SpriteRenderResult, ViceControl } from '../../core/main/vice/control'
import type { McpSession } from '../session'
import { charsetViewerTool, spriteViewerTool } from './viewers'
import type { McpToolContext } from './types'

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47])

const SPRITE_RESULT: SpriteRenderResult = {
  png: PNG,
  width: 24,
  height: 21,
  addresses: [0xc000],
  pointers: [0x2a],
  colors: [1],
  multicolorColors: [2, 3],
  backgroundColor: 0,
  bank: 'ram',
  blank: false,
  warnings: []
}

interface FakeContext {
  context: McpToolContext
  withResume: ReturnType<typeof vi.fn>
  spriteViewer: ReturnType<typeof vi.fn>
}

function fakeContext(result: SpriteRenderResult = SPRITE_RESULT): FakeContext {
  const spriteViewer = vi.fn(async () => result)
  const withResume = vi.fn(async (fn: () => Promise<unknown>) => fn())
  const control = { spriteViewer } as unknown as ViceControl
  const session = { control, withResume } as unknown as McpSession
  const context: McpToolContext = {
    session,
    signal: new AbortController().signal,
    tools: new Map()
  }
  return { context, withResume, spriteViewer }
}

describe('sprite_viewer tool metadata', () => {
  test('is a read-only tool with bounded defaults', () => {
    const tool = spriteViewerTool()

    expect(tool.name).toBe('sprite_viewer')
    expect(tool.permission).toBe('read')
    expect(tool.description.trim().length).toBeGreaterThan(0)
    expect(tool.description.length).toBeLessThan(200)
    expect(tool.parameters).toMatchObject({
      type: 'object',
      properties: {
        sprite: {
          oneOf: [{ type: 'integer', minimum: 0, maximum: 7 }, { const: 'all' }],
          default: 'all'
        },
        address: { type: 'integer', minimum: 0, maximum: 0xffff },
        bank: { type: 'string', minLength: 1, default: 'ram' },
        scale: { type: 'integer', minimum: 1, maximum: 8, default: 4 }
      }
    })
    expect(tool.parse({})).toEqual({ sprite: 'all', bank: 'ram', scale: 4 })
  })

  test('parses a single sprite with an explicit address and bank', () => {
    const tool = spriteViewerTool()

    expect(tool.parse({ sprite: 3, address: 0xc000, bank: 'io', scale: 8 })).toEqual({
      sprite: 3,
      address: 0xc000,
      bank: 'io',
      scale: 8
    })
  })

  test('rejects out-of-range arguments', () => {
    const tool = spriteViewerTool()

    expect(() => tool.parse({ sprite: 8 })).toThrow()
    expect(() => tool.parse({ sprite: 'single' })).toThrow()
    expect(() => tool.parse({ address: 0x10000 })).toThrow()
    expect(() => tool.parse({ bank: '' })).toThrow()
    expect(() => tool.parse({ scale: 9 })).toThrow()
  })
})

describe('sprite_viewer tool execution', () => {
  test('returns one PNG through the image seam and metadata without the buffer', async () => {
    const { context } = fakeContext()
    const tool = spriteViewerTool()

    const result = (await tool.execute(tool.parse({ sprite: 0 }), context)) as Record<
      string,
      unknown
    >

    expect(result.__mcpImages).toEqual([{ data: PNG.toString('base64'), mimeType: 'image/png' }])
    expect(result).not.toHaveProperty('png')
    expect(result.width).toBe(24)
    expect(result.height).toBe(21)
    expect(result.addresses).toEqual([0xc000])
    expect(result.pointers).toEqual([0x2a])
    expect(result.colors).toEqual([1])
    expect(result.multicolorColors).toEqual([2, 3])
    expect(result.bank).toBe('ram')
    expect(result.blank).toBe(false)
    expect(result.warnings).toEqual([])
  })

  test('forwards a null pointer when an explicit address was used', async () => {
    const { context } = fakeContext({ ...SPRITE_RESULT, pointers: [null] })
    const tool = spriteViewerTool()

    const result = (await tool.execute(
      tool.parse({ sprite: 0, address: 0xc000 }),
      context
    )) as Record<string, unknown>

    expect(result.pointers).toEqual([null])
  })

  test('delegates parsed arguments through withResume', async () => {
    const { context, withResume, spriteViewer } = fakeContext()
    const tool = spriteViewerTool()
    const args = tool.parse({ sprite: 2, address: 0xc000, bank: 'io', scale: 2 })

    await tool.execute(args, context)

    expect(withResume).toHaveBeenCalledTimes(1)
    expect(spriteViewer).toHaveBeenCalledWith({
      sprite: 2,
      address: 0xc000,
      bank: 'io',
      scale: 2
    })
  })

  test('passes the parsed defaults to the control layer', async () => {
    const { context, spriteViewer } = fakeContext()
    const tool = spriteViewerTool()

    await tool.execute(tool.parse({}), context)

    expect(spriteViewer).toHaveBeenCalledWith({ sprite: 'all', bank: 'ram', scale: 4 })
  })
})

const CHARSET_RESULT: CharsetViewResult = {
  png: PNG,
  width: 128,
  height: 128,
  address: 0x8000,
  hashes: ['9be17165'],
  blank: 256,
  allFF: 0,
  duplicates: [],
  differing: [],
  warnings: []
}

interface FakeCharsetContext {
  context: McpToolContext
  withResume: ReturnType<typeof vi.fn>
  charsetViewer: ReturnType<typeof vi.fn>
}

function fakeCharsetContext(result: CharsetViewResult = CHARSET_RESULT): FakeCharsetContext {
  const charsetViewer = vi.fn(async () => result)
  const withResume = vi.fn(async (fn: () => Promise<unknown>) => fn())
  const control = { charsetViewer } as unknown as ViceControl
  const session = { control, withResume } as unknown as McpSession
  const context: McpToolContext = {
    session,
    signal: new AbortController().signal,
    tools: new Map()
  }
  return { context, withResume, charsetViewer }
}

describe('charset_viewer tool metadata', () => {
  test('is a read-only tool with bounded defaults', () => {
    const tool = charsetViewerTool()

    expect(tool.name).toBe('charset_viewer')
    expect(tool.permission).toBe('read')
    expect(tool.description.trim().length).toBeGreaterThan(0)
    expect(tool.description.length).toBeLessThan(200)
    expect(tool.parameters).toMatchObject({
      type: 'object',
      properties: {
        address: { type: 'integer', minimum: 0, maximum: 0xffff },
        source: { enum: ['vic', 'ram', 'rom'], default: 'vic' },
        bank: { type: 'string', minLength: 1, maxLength: 32 },
        compareTo: { type: 'integer', minimum: 0, maximum: 0xffff },
        scale: { type: 'integer', minimum: 1, maximum: 8, default: 2 }
      }
    })
    expect(tool.parse({})).toEqual({ source: 'vic', scale: 2 })
  })

  test('parses explicit address, source, bank, compareTo and scale', () => {
    const tool = charsetViewerTool()

    expect(
      tool.parse({
        address: 0x2000,
        source: 'ram',
        bank: 'io',
        compareTo: 0x3000,
        scale: 3
      })
    ).toEqual({
      address: 0x2000,
      source: 'ram',
      bank: 'io',
      compareTo: 0x3000,
      scale: 3
    })
  })

  test('rejects out-of-range arguments', () => {
    const tool = charsetViewerTool()

    expect(() => tool.parse({ address: 0x10000 })).toThrow()
    expect(() => tool.parse({ source: 'other' })).toThrow()
    expect(() => tool.parse({ bank: '' })).toThrow()
    expect(() => tool.parse({ compareTo: -1 })).toThrow()
    expect(() => tool.parse({ scale: 9 })).toThrow()
  })
})

describe('charset_viewer tool execution', () => {
  test('returns one PNG through the image seam and metadata without the buffer', async () => {
    const { context } = fakeCharsetContext()
    const tool = charsetViewerTool()

    const result = (await tool.execute(tool.parse({}), context)) as Record<string, unknown>

    expect(result.__mcpImages).toEqual([{ data: PNG.toString('base64'), mimeType: 'image/png' }])
    expect(result).not.toHaveProperty('png')
    expect(result.width).toBe(128)
    expect(result.height).toBe(128)
    expect(result.address).toBe(0x8000)
    expect(result.hashes).toEqual(['9be17165'])
    expect(result.blank).toBe(256)
    expect(result.allFF).toBe(0)
    expect(result.duplicates).toEqual([])
    expect(result.differing).toEqual([])
    expect(result).not.toHaveProperty('similarity')
    expect(result.warnings).toEqual([])
  })

  test('passes similarity through metadata when a comparison is present', async () => {
    const { context } = fakeCharsetContext({ ...CHARSET_RESULT, similarity: 99.61 })
    const tool = charsetViewerTool()

    const result = (await tool.execute(tool.parse({ compareTo: 0xd000 }), context)) as Record<
      string,
      unknown
    >

    expect(result.similarity).toBe(99.61)
  })

  test('delegates parsed arguments through withResume', async () => {
    const { context, withResume, charsetViewer } = fakeCharsetContext()
    const tool = charsetViewerTool()
    const args = tool.parse({
      address: 0x2000,
      source: 'ram',
      bank: 'io',
      compareTo: 0x3000,
      scale: 4
    })

    await tool.execute(args, context)

    expect(withResume).toHaveBeenCalledTimes(1)
    expect(charsetViewer).toHaveBeenCalledWith({
      address: 0x2000,
      source: 'ram',
      bank: 'io',
      compareTo: 0x3000,
      scale: 4
    })
  })

  test('passes the parsed defaults to the control layer', async () => {
    const { context, charsetViewer } = fakeCharsetContext()
    const tool = charsetViewerTool()

    await tool.execute(tool.parse({}), context)

    expect(charsetViewer).toHaveBeenCalledWith({ source: 'vic', scale: 2 })
  })
})
