// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test, vi } from 'vitest'
import type { SnapshotInfo, SnapshotLoadResult, ViceControl } from '../../core/main/vice/control'
import { SymbolIndex } from '../../core/main/vice/symbols'
import type { McpSession } from '../session'
import { snapshotLoadTool, snapshotSaveTool } from './snapshot'
import type { McpToolContext } from './types'

const INFO: SnapshotInfo = {
  name: 'before-boss',
  path: '/tmp/artifacts/snapshots/before-boss.vsf',
  bytes: 193261,
  sha256: 'a'.repeat(64),
  manifestPath: '/tmp/artifacts/snapshots/before-boss.json',
  createdAt: '2026-12-13T12:00:00.000Z',
  machine: 'c64',
  videoStandard: 'PAL',
  projectDir: '/projects/demo'
}

interface FakeContext {
  context: McpToolContext
  withResume: ReturnType<typeof vi.fn>
  saveSnapshot: ReturnType<typeof vi.fn>
}

function fakeContext(options: { error?: Error; symbols?: SymbolIndex } = {}): FakeContext {
  const saveSnapshot = vi.fn(async () => {
    if (options.error) throw options.error
    return INFO
  })
  const withResume = vi.fn(async (fn: () => Promise<unknown>) => fn())
  const session = {
    control: { saveSnapshot } as unknown as ViceControl,
    withResume,
    symbols: options.symbols
  } as unknown as McpSession
  const context: McpToolContext = {
    session,
    signal: new AbortController().signal,
    tools: new Map()
  }
  return { context, withResume, saveSnapshot }
}

describe('snapshot_save tool metadata', () => {
  test('is an emulator-control tool with optional name and path arguments', () => {
    const tool = snapshotSaveTool()

    expect(tool.name).toBe('snapshot_save')
    expect(tool.permission).toBe('emulator-control')
    expect(tool.description.trim().length).toBeGreaterThan(0)
    expect(tool.parameters).toEqual({
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: expect.any(String)
        },
        path: {
          type: 'string',
          description: expect.any(String)
        },
        base: {
          type: 'string',
          description: expect.any(String)
        }
      },
      required: []
    })
  })
})

describe('snapshot_save parsing', () => {
  const tool = snapshotSaveTool()

  test('accepts no arguments, a name, a path or a base name', () => {
    expect(tool.parse({})).toEqual({})
    expect(tool.parse({ name: 'before-boss' })).toEqual({ name: 'before-boss' })
    expect(tool.parse({ path: 'snapshots/before-boss.vsf' })).toEqual({
      path: 'snapshots/before-boss.vsf'
    })
    expect(tool.parse({ name: 'before-boss', base: 'main' })).toEqual({
      name: 'before-boss',
      base: 'main'
    })
  })

  test('rejects empty names, paths and bases and overlong names', () => {
    expect(() => tool.parse({ name: '' })).toThrow()
    expect(() => tool.parse({ path: '' })).toThrow()
    expect(() => tool.parse({ base: '' })).toThrow()
    expect(() => tool.parse({ name: 'x'.repeat(116) })).toThrow()
  })
})

const LOAD_RESULT: SnapshotLoadResult = {
  pc: 0x0810,
  position: {
    cycles: 0,
    frame: 0,
    rasterLine: 250,
    rasterCycle: 0,
    videoStandard: 'PAL',
    cyclesPerLine: 63,
    linesPerFrame: 312,
    frameBoundaryLine: 250,
    atFrameBoundary: true
  },
  rearmed: 4,
  warnings: [],
  manifest: INFO
}

interface FakeLoadContext {
  context: McpToolContext
  withResume: ReturnType<typeof vi.fn>
  loadSnapshot: ReturnType<typeof vi.fn>
}

function fakeLoadContext(options: { error?: Error } = {}): FakeLoadContext {
  const loadSnapshot = vi.fn(async () => {
    if (options.error) throw options.error
    return LOAD_RESULT
  })
  const withResume = vi.fn(async (fn: () => Promise<unknown>) => fn())
  const session = {
    control: { loadSnapshot } as unknown as ViceControl,
    withResume
  } as unknown as McpSession
  const context: McpToolContext = {
    session,
    signal: new AbortController().signal,
    tools: new Map()
  }
  return { context, withResume, loadSnapshot }
}

describe('snapshot_load tool metadata', () => {
  test('is an emulator-write tool with optional name, path and force arguments', () => {
    const tool = snapshotLoadTool()

    expect(tool.name).toBe('snapshot_load')
    expect(tool.permission).toBe('emulator-write')
    expect(tool.description.trim().length).toBeGreaterThan(0)
    expect(tool.parameters).toEqual({
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: expect.any(String)
        },
        path: {
          type: 'string',
          description: expect.any(String)
        },
        force: {
          type: 'boolean',
          description: expect.any(String)
        }
      },
      required: []
    })
  })

  test('force description documents build mismatch bypass without bypassing integrity', () => {
    const tool = snapshotLoadTool()
    const properties = tool.parameters.properties as Record<string, { description?: string }>
    expect(properties.force?.description).toMatch(/build mismatch/i)
    expect(properties.force?.description).toMatch(/Hash and size verification are never bypassed/)
  })

  test('snapshot_save keeps emulator-control permission', () => {
    expect(snapshotSaveTool().permission).toBe('emulator-control')
  })
})

describe('snapshot_load parsing', () => {
  const tool = snapshotLoadTool()

  test('accepts no arguments, a name, a path or force', () => {
    expect(tool.parse({})).toEqual({ force: false })
    expect(tool.parse({ name: 'before-boss' })).toEqual({
      name: 'before-boss',
      force: false
    })
    expect(tool.parse({ path: 'snapshots/before-boss.vsf', force: true })).toEqual({
      path: 'snapshots/before-boss.vsf',
      force: true
    })
  })

  test('rejects empty and overlong names and empty paths', () => {
    expect(() => tool.parse({ name: '' })).toThrow()
    expect(() => tool.parse({ name: 'x'.repeat(116) })).toThrow()
    expect(() => tool.parse({ path: '' })).toThrow()
  })
})

describe('snapshot_load execution', () => {
  test('forwards the arguments without withResume', async () => {
    const { context, withResume, loadSnapshot } = fakeLoadContext()
    const tool = snapshotLoadTool()

    await expect(
      tool.execute(tool.parse({ name: 'before-boss', force: true }), context)
    ).resolves.toBe(LOAD_RESULT)

    expect(loadSnapshot).toHaveBeenCalledTimes(1)
    expect(loadSnapshot).toHaveBeenCalledWith({ name: 'before-boss', force: true })
    expect(withResume).not.toHaveBeenCalled()
  })

  test('keeps snapshot PC semantics and never resolves or reports a build entry', async () => {
    const loadSnapshot = vi.fn(async () => LOAD_RESULT)
    const resolveEntry = vi.fn(async () => {
      throw new Error('snapshot load must not resolve a build entry')
    })
    const session = {
      control: { loadSnapshot } as unknown as ViceControl,
      withResume: async <T>(fn: () => Promise<T>) => fn(),
      resolveEntry,
      lastBuild: {
        ok: true,
        problems: [],
        artifacts: {},
        resolvedEntry: { address: 2061, source: 'basic-sys', warnings: [] }
      }
    } as unknown as McpSession
    const context: McpToolContext = {
      session,
      signal: new AbortController().signal,
      tools: new Map()
    }
    const tool = snapshotLoadTool()

    const result = (await tool.execute(tool.parse({ name: 'before-boss' }), context)) as Record<
      string,
      unknown
    >

    expect(result.pc).toBe(0x0810)
    expect(result).not.toHaveProperty('resolvedEntry')
    expect(resolveEntry).not.toHaveBeenCalled()
  })

  test('propagates a control error', async () => {
    const { context } = fakeLoadContext({ error: new Error('Snapshot not found.') })
    const tool = snapshotLoadTool()

    await expect(tool.execute(tool.parse({ name: 'missing' }), context)).rejects.toThrow(
      'Snapshot not found.'
    )
  })
})

describe('snapshot_save execution', () => {
  test('runs through withResume and forwards the label count and base', async () => {
    const symbols = new SymbolIndex({ main: 0x0810, loop: 0x0813 })
    const { context, withResume, saveSnapshot } = fakeContext({ symbols })
    const tool = snapshotSaveTool()

    await expect(
      tool.execute(tool.parse({ name: 'before-boss', base: 'demo' }), context)
    ).resolves.toBe(INFO)

    expect(withResume).toHaveBeenCalledTimes(1)
    expect(saveSnapshot).toHaveBeenCalledTimes(1)
    expect(saveSnapshot).toHaveBeenCalledWith({ name: 'before-boss', base: 'demo', labels: 2 })
  })

  test('omits labels when the session has no symbol index', async () => {
    const { context, saveSnapshot } = fakeContext()
    const tool = snapshotSaveTool()

    await tool.execute(tool.parse({ path: 'exports/before-boss.vsf' }), context)

    expect(saveSnapshot).toHaveBeenCalledWith({ path: 'exports/before-boss.vsf' })
    expect(saveSnapshot.mock.calls[0]?.[0]).not.toHaveProperty('labels')
  })

  test('propagates a control error', async () => {
    const { context } = fakeContext({ error: new Error('DUMP failed') })
    const tool = snapshotSaveTool()

    await expect(tool.execute(tool.parse({}), context)).rejects.toThrow('DUMP failed')
  })
})
