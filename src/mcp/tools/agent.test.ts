// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test, vi } from 'vitest'
import type { TimingSnapshot, ViceControl } from '../../core/main/vice/control'
import type { WaitExecutionResult } from '../../core/main/vice/conditions'
import {
  NO_VICE_SESSION_MESSAGE,
  SESSION_NOT_STOPPED_MESSAGE,
  TEXT_MONITOR_UNAVAILABLE_MESSAGE
} from '../../core/main/vice/sessionErrors'
import type { ToolPermission } from '../../core/shared/ai'
import type { McpSession } from '../session'
import type { McpToolContext, McpToolDef } from './types'
import { assertMemoryTool, batchExecuteTool, waitForConditionTool } from './agent'

const SNAPSHOT: TimingSnapshot = {
  cycles: 3_577_393,
  frame: 182,
  rasterLine: 250,
  rasterCycle: 9,
  videoStandard: 'PAL',
  cyclesPerLine: 63,
  linesPerFrame: 312,
  frameBoundaryLine: 250,
  atFrameBoundary: true
}

const WAIT_RESULT: WaitExecutionResult = {
  conditionMet: true,
  timedOut: false,
  elapsedMs: 12,
  position: SNAPSHOT,
  cycles: SNAPSHOT.cycles,
  pc: 0x1000,
  checkpoint: 21,
  conditions: [{ index: 0, type: 'memory', met: true }],
  matchedIndex: 0,
  granularity: 'stop',
  framesAdvanced: 0,
  attempts: 1,
  retries: [],
  minFrameSatisfied: true,
  sessionGeneration: 4
}

interface FakeContext {
  context: McpToolContext
  waitForCondition: ReturnType<typeof vi.fn>
  withResume: ReturnType<typeof vi.fn>
}

function fakeContext(result: WaitExecutionResult = WAIT_RESULT): FakeContext {
  const waitForCondition = vi.fn(async () => result)
  const withResume = vi.fn(async (fn: () => Promise<unknown>) => fn())
  const control = { waitForCondition } as unknown as ViceControl
  const session = {
    vice: { state: 'stopped', live: true, textAvailable: true },
    control,
    withResume
  } as unknown as McpSession
  const context: McpToolContext = {
    session,
    signal: new AbortController().signal,
    tools: new Map()
  }
  return { context, waitForCondition, withResume }
}

describe('wait_for_condition tool metadata', () => {
  test('is an emulator-control tool with a discriminated condition and multi-condition schema', () => {
    const tool = waitForConditionTool()

    expect(tool.name).toBe('wait_for_condition')
    expect(tool.permission).toBe('emulator-control')
    expect(tool.description.trim().length).toBeGreaterThan(0)
    expect(tool.description.length).toBeLessThanOrEqual(200)
    expect(tool.parameters).toMatchObject({
      type: 'object',
      properties: {
        condition: {
          oneOf: [
            {
              properties: {
                type: { const: 'memory' },
                edge: { enum: ['rising', 'level'] },
                bank: { type: 'string' },
                io: { const: true },
                colorRam: { const: true }
              }
            },
            { properties: { type: { const: 'register' }, edge: { enum: ['rising', 'level'] } } },
            { properties: { type: { const: 'raster' } } },
            { properties: { type: { const: 'frame' } } },
            { properties: { type: { const: 'expression' } } },
            {
              properties: {
                type: { const: 'memoryHash' },
                length: { type: 'integer' },
                compare: { enum: ['eq', 'ne', 'changed'] },
                expected: { type: 'string' }
              }
            }
          ]
        },
        conditions: {
          type: 'array',
          minItems: 1,
          maxItems: 8
        },
        mode: { enum: ['all', 'any'] },
        minFrames: { type: 'integer' },
        afterFrame: { type: 'integer' },
        maxFrames: { type: 'integer' },
        retry: {
          type: 'object',
          properties: {
            maxAttempts: { type: 'integer' },
            falseStopRetries: { type: 'integer' }
          }
        },
        timeoutMs: { type: 'number' },
        resume: { type: 'boolean' }
      }
    })
  })

  test('defaults the timeout and resume flag', () => {
    const tool = waitForConditionTool()

    expect(
      tool.parse({
        condition: { type: 'memory', address: 49152, size: 1, compare: 'eq', value: 42 }
      })
    ).toEqual({
      condition: { type: 'memory', address: 49152, size: 1, compare: 'eq', value: 42 },
      timeoutMs: 10_000,
      resume: false
    })
  })

  test('parses every condition shape', () => {
    const tool = waitForConditionTool()

    expect(
      tool.parse({
        condition: { type: 'memory', address: 49152, size: 2, compare: 'changed' }
      }).condition
    ).toEqual({ type: 'memory', address: 49152, size: 2, compare: 'changed' })
    expect(
      tool.parse({
        condition: { type: 'register', register: 'A', compare: 'eq', value: 255 }
      }).condition
    ).toEqual({ type: 'register', register: 'A', compare: 'eq', value: 255 })
    expect(tool.parse({ condition: { type: 'raster', line: 250, cycle: 0 } }).condition).toEqual({
      type: 'raster',
      line: 250,
      cycle: 0
    })
    expect(tool.parse({ condition: { type: 'frame', frame: 120 } }).condition).toEqual({
      type: 'frame',
      frame: 120
    })
    expect(
      tool.parse({
        condition: { type: 'expression', expression: 'RL == $fa && A == $00' }
      }).condition
    ).toEqual({ type: 'expression', expression: 'RL == $fa && A == $00' })
    expect(
      tool.parse({
        condition: {
          type: 'memoryHash',
          address: 4096,
          length: 16,
          compare: 'eq',
          expected: '0XBB86B11C',
          edge: 'level'
        }
      }).condition
    ).toEqual({
      type: 'memoryHash',
      address: 4096,
      length: 16,
      compare: 'eq',
      expected: '0XBB86B11C',
      edge: 'level'
    })
    expect(
      tool.parse({
        condition: {
          type: 'memory',
          address: 49152,
          size: 1,
          compare: 'eq',
          value: 1,
          bank: 'ram',
          edge: 'rising'
        }
      }).condition
    ).toMatchObject({ bank: 'ram', edge: 'rising' })
  })

  test('parses multi-condition requests, mode, freshness gates and retry policy', () => {
    const tool = waitForConditionTool()
    const parsed = tool.parse({
      conditions: [
        { type: 'memory', address: 49152, size: 1, compare: 'eq', value: 1, edge: 'level' },
        { type: 'frame', frame: 2 }
      ],
      mode: 'any',
      minFrames: 2,
      afterFrame: 10,
      maxFrames: 20,
      retry: { maxAttempts: 2, falseStopRetries: 0 }
    })
    expect(parsed).toMatchObject({
      mode: 'any',
      minFrames: 2,
      afterFrame: 10,
      maxFrames: 20,
      retry: { maxAttempts: 2, falseStopRetries: 0 },
      timeoutMs: 10_000,
      resume: false
    })
  })

  test('rejects invalid multi-condition, memoryHash, selector and edge requests during parse', () => {
    const tool = waitForConditionTool()
    expect(() =>
      tool.parse({
        conditions: [
          { type: 'memory', address: 1, size: 1, compare: 'eq', value: 1 },
          { type: 'raster', line: 1 }
        ]
      })
    ).toThrow(/sequential/i)
    expect(() =>
      tool.parse({
        condition: { type: 'memory', address: 1, size: 1, compare: 'eq', value: 1 },
        mode: 'all'
      })
    ).toThrow(/mode/i)
    expect(() =>
      tool.parse({
        condition: {
          type: 'memoryHash',
          address: 0xffff,
          length: 2,
          compare: 'eq',
          expected: '00000000'
        }
      })
    ).toThrow(/\$ffff|65535|range/i)
    expect(() =>
      tool.parse({
        condition: { type: 'memoryHash', address: 1, length: 1, compare: 'eq', expected: '00' }
      })
    ).toThrow(/digest/i)
    expect(() =>
      tool.parse({
        condition: {
          type: 'memory',
          address: 1,
          size: 1,
          compare: 'eq',
          value: 1,
          io: true,
          bank: 'ram'
        }
      })
    ).toThrow(/selector|bank/i)
    expect(() =>
      tool.parse({
        condition: { type: 'raster', line: 1, edge: 'rising' }
      })
    ).toThrow()
    expect(() => tool.parse({})).toThrow(/condition/i)
  })

  test('rejects malformed conditions', () => {
    const tool = waitForConditionTool()

    expect(() => tool.parse({})).toThrow()
    expect(() =>
      tool.parse({
        condition: { type: 'memory', address: 49152, size: 3, compare: 'eq', value: 1 }
      })
    ).toThrow()
    expect(() =>
      tool.parse({
        condition: { type: 'memory', address: 49152, size: 1, compare: 'nope', value: 1 }
      })
    ).toThrow()
    expect(() =>
      tool.parse({ condition: { type: 'memory', address: 49152, size: 1, compare: 'eq' } })
    ).toThrow()
    expect(() =>
      tool.parse({
        condition: { type: 'memory', address: 49152, size: 1, compare: 'eq', value: 256 }
      })
    ).toThrow()
    expect(() =>
      tool.parse({
        condition: { type: 'memory', address: 0xffff, size: 2, compare: 'eq', value: 1 }
      })
    ).toThrow()
    expect(() =>
      tool.parse({ condition: { type: 'register', register: 'Q', compare: 'eq', value: 1 } })
    ).toThrow()
    expect(() =>
      tool.parse({ condition: { type: 'register', register: 'A', compare: 'eq' } })
    ).toThrow()
    expect(() =>
      tool.parse({ condition: { type: 'register', register: 'PC', compare: 'eq', value: 0x10000 } })
    ).toThrow()
    expect(() => tool.parse({ condition: { type: 'raster', line: 1.5 } })).toThrow()
    expect(() => tool.parse({ condition: { type: 'frame', frame: -1 } })).toThrow()
    expect(() =>
      tool.parse({ condition: { type: 'expression', expression: 'A'.repeat(256) } })
    ).toThrow()
    // 100 characters but 300 UTF-8 bytes: the character limit alone would pass.
    expect(() =>
      tool.parse({ condition: { type: 'expression', expression: '€'.repeat(100) } })
    ).toThrow(/255/)
    expect(
      tool.parse({ condition: { type: 'expression', expression: '€'.repeat(85) } }).condition
    ).toEqual({ type: 'expression', expression: '€'.repeat(85) })
  })

  test('bounds timeoutMs and resume', () => {
    const tool = waitForConditionTool()
    const condition = { type: 'frame' as const, frame: 1 }

    expect(tool.parse({ condition, timeoutMs: 1, resume: true })).toMatchObject({
      timeoutMs: 1,
      resume: true
    })
    expect(tool.parse({ condition, timeoutMs: 300_000 })).toMatchObject({ timeoutMs: 300_000 })
    expect(() => tool.parse({ condition, timeoutMs: 0 })).toThrow()
    expect(() => tool.parse({ condition, timeoutMs: 300_001 })).toThrow()
    expect(() => tool.parse({ condition, timeoutMs: 1.5 })).toThrow()
    expect(() => tool.parse({ condition, resume: 'yes' })).toThrow()
  })
})

describe('wait_for_condition tool execution', () => {
  test('delegates parsed defaults to the control layer without withResume', async () => {
    const { context, waitForCondition, withResume } = fakeContext()
    const tool = waitForConditionTool()

    const args = tool.parse({
      condition: { type: 'memory', address: 49152, size: 1, compare: 'eq', value: 42 }
    })
    await expect(tool.execute(args, context)).resolves.toBe(WAIT_RESULT)
    expect(waitForCondition).toHaveBeenCalledWith({
      condition: { type: 'memory', address: 49152, size: 1, compare: 'eq', value: 42 },
      timeoutMs: 10_000,
      resume: false,
      signal: context.signal
    })
    expect(withResume).not.toHaveBeenCalled()
  })

  test('passes a custom timeout, resume flag and condition through', async () => {
    const { context, waitForCondition } = fakeContext()
    const tool = waitForConditionTool()

    await tool.execute(
      tool.parse({
        condition: { type: 'expression', expression: 'A == $00' },
        timeoutMs: 2500,
        resume: true
      }),
      context
    )

    expect(waitForCondition).toHaveBeenCalledWith({
      condition: { type: 'expression', expression: 'A == $00' },
      timeoutMs: 2500,
      resume: true,
      signal: context.signal
    })
  })

  test('passes multi-condition, gates and retry fields through and preserves additive result fields', async () => {
    const { context, waitForCondition } = fakeContext()
    const tool = waitForConditionTool()
    const args = tool.parse({
      conditions: [
        { type: 'memory', address: 49152, size: 1, compare: 'eq', value: 42, edge: 'level' },
        { type: 'frame', frame: 3 }
      ],
      mode: 'any',
      minFrames: 1,
      afterFrame: 5,
      maxFrames: 10,
      retry: { maxAttempts: 2, falseStopRetries: 1 }
    })
    const result = await tool.execute(args, context)
    expect(waitForCondition).toHaveBeenCalledWith({
      ...args,
      signal: context.signal
    })
    expect(result).toBe(WAIT_RESULT)
    expect(result).toMatchObject({
      conditions: [{ index: 0, type: 'memory', met: true }],
      matchedIndex: 0,
      granularity: 'stop',
      framesAdvanced: 0,
      attempts: 1,
      retries: [],
      minFrameSatisfied: true,
      sessionGeneration: 4
    })
  })
})

function batchTool(
  name: string,
  permission: ToolPermission,
  execute: (args: unknown) => Promise<unknown> = async () => ({ tool: name })
): McpToolDef {
  return {
    name,
    description: name,
    parameters: { type: 'object' },
    permission,
    parse: (args) => args ?? {},
    execute: async (args) => execute(args)
  }
}

function batchContext(tools: McpToolDef[], permissions: ToolPermission[]): McpToolContext {
  const allowed = new Set(permissions)
  const session = {
    allows: (permission: ToolPermission) => allowed.has(permission)
  } as unknown as McpSession
  return {
    session,
    signal: new AbortController().signal,
    tools: new Map(tools.map((tool) => [tool.name, tool]))
  }
}

describe('batch_execute tool metadata', () => {
  test('is a read tool with a bounded steps schema', () => {
    const tool = batchExecuteTool()

    expect(tool.name).toBe('batch_execute')
    expect(tool.permission).toBe('read')
    expect(tool.description.trim().length).toBeGreaterThan(0)
    expect(tool.description.length).toBeLessThanOrEqual(200)
    expect(tool.parameters).toMatchObject({
      type: 'object',
      properties: {
        steps: {
          type: 'array',
          minItems: 1,
          maxItems: 64,
          items: {
            type: 'object',
            properties: {
              tool: { type: 'string' },
              arguments: {}
            },
            required: ['tool']
          }
        },
        continueOnError: { type: 'boolean', default: false }
      },
      required: ['steps']
    })
  })

  test('parses the default continueOnError flag and the 64-step boundary', () => {
    const tool = batchExecuteTool()

    expect(tool.parse({ steps: [{ tool: 'cycle_count' }] })).toEqual({
      steps: [{ tool: 'cycle_count' }],
      continueOnError: false
    })
    expect(
      tool.parse({
        steps: Array.from({ length: 64 }, () => ({ tool: 'cycle_count' })),
        continueOnError: true
      })
    ).toMatchObject({ continueOnError: true })
    expect(() => tool.parse({ steps: [] })).toThrow()
    expect(() =>
      tool.parse({ steps: Array.from({ length: 65 }, () => ({ tool: 'cycle_count' })) })
    ).toThrow()
    expect(() => tool.parse({})).toThrow()
    expect(() => tool.parse({ steps: [{ arguments: {} }] })).toThrow()
    expect(() => tool.parse({ steps: 'cycle_count' })).toThrow()
  })
})

describe('batch_execute tool execution', () => {
  test('runs read steps through the injected registry and rejects denied steps', async () => {
    const tool = batchExecuteTool()
    const context = batchContext(
      [
        batchTool('cycle_count', 'read', async () => ({ cycles: 7 })),
        batchTool('frame_advance', 'emulator-control')
      ],
      ['read']
    )

    const result = await tool.execute(
      tool.parse({
        steps: [{ tool: 'cycle_count' }, { tool: 'frame_advance' }],
        continueOnError: true
      }),
      context
    )

    expect(result).toMatchObject({
      steps: [
        { tool: 'cycle_count', ok: true, result: { cycles: 7 } },
        { tool: 'frame_advance', ok: false }
      ],
      summary: { ok: 1, failed: 1 }
    })
    const denied = (result as { steps: Array<{ error?: string }> }).steps[1].error ?? ''
    expect(denied).toContain('Step 2 (frame_advance)')
    expect(denied).toContain('emulator-control')
    expect(denied).toContain('--emulator-control or --agent')
  })

  test('collects step images into one top-level __mcpImages seam', async () => {
    const tool = batchExecuteTool()
    const image = { data: 'AAAA', mimeType: 'image/png' }
    const context = batchContext(
      [batchTool('capture_region', 'read', async () => ({ label: 'shot', __mcpImage: image }))],
      ['read']
    )

    const result = (await tool.execute(
      tool.parse({ steps: [{ tool: 'capture_region' }] }),
      context
    )) as { steps: Array<{ result: unknown }>; __mcpImages?: unknown }

    expect(result.__mcpImages).toEqual([image])
    expect(result.steps[0].result).toEqual({ label: 'shot' })
  })
})

interface AssertContext {
  context: McpToolContext
  withResume: ReturnType<typeof vi.fn>
  readMemory: ReturnType<typeof vi.fn>
}

function assertContext(
  read: (start: number, end: number) => number[] = () => [0x00]
): AssertContext {
  const readMemory = vi.fn(async (start: number, end: number) => read(start, end))
  const withResume = vi.fn(async (fn: () => Promise<unknown>) => fn())
  const session = { vice: { readMemory }, withResume } as unknown as McpSession
  return {
    context: { session, signal: new AbortController().signal, tools: new Map() },
    withResume,
    readMemory
  }
}

describe('assert_memory tool metadata', () => {
  test('documents little-endian word values, mask restrictions and cross-field $comment', () => {
    const tool = assertMemoryTool()
    const parameters = tool.parameters as {
      properties: {
        assertions: {
          items: {
            $comment?: string
            properties: {
              expected: {
                description?: string
                anyOf: Array<Record<string, unknown>>
              }
              mask: { description?: string }
            }
          }
        }
      }
    }
    const item = parameters.properties.assertions.items
    expect(item.properties.expected.anyOf[0]).toMatchObject({
      type: 'number',
      minimum: 0,
      maximum: 65535
    })
    expect(item.properties.expected.description).toMatch(/little-endian|two-byte/i)
    expect(item.properties.expected.description).toMatch(/255|65535/)
    expect(item.properties.mask.description).toMatch(/single-byte/i)
    expect(item.properties.mask.description).toMatch(/word|sequence/i)
    expect(item.$comment).toMatch(/length|overflow|\$ffff/i)
    expect(item.$comment).toMatch(/mask/i)
  })

  test('accepts word values and boundaries while rejecting word masks and overflow', () => {
    const tool = assertMemoryTool()
    const assertion = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
      address: 0x1000,
      expected: 0x00,
      ...overrides
    })

    expect(tool.parse({ assertions: [assertion({ expected: 0x1234 })] })).toMatchObject({
      assertions: [{ address: 0x1000, expected: 0x1234 }]
    })
    expect(tool.parse({ assertions: [assertion({ expected: 0xffff })] })).toMatchObject({
      assertions: [{ expected: 0xffff }]
    })
    expect(
      tool.parse({ assertions: [assertion({ address: 0xffff, expected: 0x42 })] })
    ).toMatchObject({ assertions: [{ address: 0xffff, expected: 0x42 }] })
    expect(
      tool.parse({ assertions: [assertion({ address: 0xfffe, expected: 0xffff })] })
    ).toMatchObject({ assertions: [{ address: 0xfffe, expected: 0xffff }] })

    expect(() => tool.parse({ assertions: [assertion({ expected: 0x1234, mask: 0x0f })] })).toThrow(
      /mask/i
    )
    expect(() =>
      tool.parse({ assertions: [assertion({ address: 0xffff, expected: 0x1234 })] })
    ).toThrow(/\$ffff|exceed/i)
    expect(() => tool.parse({ assertions: [assertion({ expected: 0x10000 })] })).toThrow()
    expect(() => tool.parse({ assertions: [assertion({ expected: [0x01], mask: 0x0f })] })).toThrow(
      /mask/i
    )
  })

  test('is a read tool with bounded assertion and expected schemas', () => {
    const tool = assertMemoryTool()

    expect(tool.name).toBe('assert_memory')
    expect(tool.permission).toBe('read')
    expect(tool.description.trim().length).toBeGreaterThan(0)
    expect(tool.description.length).toBeLessThanOrEqual(200)
    expect(tool.parameters).toMatchObject({
      type: 'object',
      properties: {
        assertions: {
          type: 'array',
          minItems: 1,
          maxItems: 64,
          items: {
            type: 'object',
            properties: {
              address: { type: 'integer', minimum: 0, maximum: 65535 },
              expected: {
                anyOf: [
                  { type: 'number', minimum: 0, maximum: 65535 },
                  {
                    type: 'array',
                    minItems: 1,
                    maxItems: 4096,
                    items: { type: 'integer', minimum: 0, maximum: 255 }
                  }
                ]
              },
              mask: { type: 'integer', minimum: 0, maximum: 255 },
              compare: { type: 'string', enum: ['eq', 'ne'] }
            },
            required: ['address', 'expected']
          }
        },
        stopOnFailure: { type: 'boolean', default: false }
      },
      required: ['assertions']
    })
  })

  test('defaults stopOnFailure and accepts every assertion shape', () => {
    const tool = assertMemoryTool()

    expect(
      tool.parse({
        assertions: [
          { address: 0x1000, expected: 0x2a },
          { address: 0x2000, expected: [1, 2, 3], compare: 'ne' },
          { address: 0xd020, expected: 0x2f, mask: 0x0f, compare: 'eq' }
        ]
      })
    ).toEqual({
      assertions: [
        { address: 0x1000, expected: 0x2a },
        { address: 0x2000, expected: [1, 2, 3], compare: 'ne' },
        { address: 0xd020, expected: 0x2f, mask: 0x0f, compare: 'eq' }
      ],
      stopOnFailure: false
    })
    expect(
      tool.parse({ assertions: [{ address: 0, expected: 0 }], stopOnFailure: true })
    ).toMatchObject({ stopOnFailure: true })
  })

  test('rejects malformed assertions and enforces the documented limits', () => {
    const tool = assertMemoryTool()
    const assertion = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
      address: 0x1000,
      expected: 0x00,
      ...overrides
    })

    expect(() => tool.parse({})).toThrow()
    expect(() => tool.parse({ assertions: [] })).toThrow(/1/)
    expect(() =>
      tool.parse({
        assertions: Array.from({ length: 65 }, () => assertion())
      })
    ).toThrow(/64/)
    expect(() => tool.parse({ assertions: [assertion({ address: 0x10000 })] })).toThrow()
    expect(() => tool.parse({ assertions: [assertion({ address: -1 })] })).toThrow()
    expect(() => tool.parse({ assertions: [assertion({ address: 1.5 })] })).toThrow()
    expect(() => tool.parse({ assertions: [assertion({ expected: 65536 })] })).toThrow()
    expect(() => tool.parse({ assertions: [assertion({ expected: [] })] })).toThrow()
    expect(() =>
      tool.parse({
        assertions: [assertion({ expected: Array.from({ length: 4097 }, () => 0) })]
      })
    ).toThrow()
    expect(() =>
      tool.parse({
        assertions: [assertion({ address: 0xffff, expected: [0x00, 0x00] })]
      })
    ).toThrow(/\$ffff|exceed/i)
    expect(() => tool.parse({ assertions: [assertion({ expected: [0x00], mask: 0x0f })] })).toThrow(
      /mask/i
    )
    expect(() => tool.parse({ assertions: [assertion({ mask: 256 })] })).toThrow()
    expect(() => tool.parse({ assertions: [assertion({ compare: 'lt' })] })).toThrow()
    expect(() => tool.parse({ assertions: [assertion()], stopOnFailure: 'yes' })).toThrow()
  })
})

describe('assert_memory tool execution', () => {
  test('reads main RAM through withResume and returns the assertion result', async () => {
    const { context, withResume, readMemory } = assertContext(() => [0x2a])
    const tool = assertMemoryTool()

    const result = await tool.execute(
      tool.parse({ assertions: [{ address: 0x1000, expected: 0x2a }] }),
      context
    )

    expect(result).toEqual({
      assertions: [{ address: 0x1000, expected: '$2a', actual: '$2a', pass: true }]
    })
    expect(withResume).toHaveBeenCalledTimes(1)
    expect(readMemory).toHaveBeenCalledWith(0x1000, 0x1000)
  })

  test('reads and compares a little-endian word with byte-length offsets', async () => {
    const passing = assertContext(() => [0x34, 0x12])
    const tool = assertMemoryTool()
    const result = await tool.execute(
      tool.parse({ assertions: [{ address: 0x1000, expected: 0x1234 }] }),
      passing.context
    )
    expect(result).toEqual({
      assertions: [{ address: 0x1000, expected: '$34 $12', actual: '$34 $12', pass: true }]
    })
    expect(passing.readMemory).toHaveBeenCalledWith(0x1000, 0x1001)
    expect(passing.withResume).toHaveBeenCalledTimes(1)

    const failing = assertContext(() => [0x34, 0x99])
    const mismatch = await tool.execute(
      tool.parse({ assertions: [{ address: 0x1000, expected: 0x1234 }] }),
      failing.context
    )
    expect(mismatch).toEqual({
      assertions: [
        {
          address: 0x1000,
          expected: '$34 $12',
          actual: '$34 $99',
          pass: false,
          offset: 1
        }
      ]
    })
  })

  test('reports raw bytes for a masked assertion', async () => {
    const { context } = assertContext(() => [0x3f])
    const tool = assertMemoryTool()

    const result = await tool.execute(
      tool.parse({ assertions: [{ address: 0xd020, expected: 0x2f, mask: 0x0f }] }),
      context
    )

    expect(result).toEqual({
      assertions: [{ address: 0xd020, expected: '$2f', actual: '$3f', pass: true }]
    })
  })

  test('reads a sequence with an inclusive end address', async () => {
    const { context, readMemory } = assertContext(() => [0x01, 0x02, 0x03])
    const tool = assertMemoryTool()

    const result = await tool.execute(
      tool.parse({ assertions: [{ address: 0x2000, expected: [0x01, 0x02, 0x03] }] }),
      context
    )

    expect(result).toMatchObject({
      assertions: [{ address: 0x2000, expected: '$01 $02 $03', actual: '$01 $02 $03', pass: true }]
    })
    expect(readMemory).toHaveBeenCalledWith(0x2000, 0x2002)
  })

  test('evaluates every assertion when stopOnFailure is false', async () => {
    const { context, readMemory } = assertContext((start) => (start === 0x1000 ? [0x00] : [0x02]))
    const tool = assertMemoryTool()

    const result = (await tool.execute(
      tool.parse({
        assertions: [
          { address: 0x1000, expected: 0x01 },
          { address: 0x1001, expected: 0x02 }
        ]
      }),
      context
    )) as { assertions: Array<{ pass: boolean }> }

    expect(readMemory).toHaveBeenCalledTimes(2)
    expect(result.assertions.map((entry) => entry.pass)).toEqual([false, true])
  })

  test('returns only evaluated assertions when stopOnFailure is true', async () => {
    const { context, readMemory } = assertContext((start) => (start === 0x2000 ? [0x00] : [0x01]))
    const tool = assertMemoryTool()

    const result = (await tool.execute(
      tool.parse({
        assertions: [
          { address: 0x2000, expected: 0x01 },
          { address: 0x2001, expected: 0x01 },
          { address: 0x2002, expected: 0x01 }
        ],
        stopOnFailure: true
      }),
      context
    )) as { assertions: Array<{ address: number; pass: boolean }> }

    expect(readMemory).toHaveBeenCalledTimes(1)
    expect(result.assertions).toEqual([
      { address: 0x2000, expected: '$01', actual: '$00', pass: false, offset: 0 }
    ])
  })
})

describe('wait_for_condition tool liveness precedence', () => {
  function withVice(
    context: McpToolContext,
    vice: { state: string; live: boolean; textAvailable: boolean }
  ): void {
    ;(context.session as unknown as { vice: typeof vice }).vice = vice
  }

  test('idle session reports call run first before capability checks', async () => {
    const fake = fakeContext()
    withVice(fake.context, { state: 'idle', live: false, textAvailable: false })
    const tool = waitForConditionTool()

    await expect(
      tool.execute(tool.parse({ condition: { type: 'frame', frame: 1 } }), fake.context)
    ).rejects.toThrow(NO_VICE_SESSION_MESSAGE)
    expect(fake.waitForCondition).not.toHaveBeenCalled()
  })

  test('live stopped textless reports text monitor capability message', async () => {
    const fake = fakeContext()
    withVice(fake.context, { state: 'stopped', live: true, textAvailable: false })
    const tool = waitForConditionTool()

    await expect(
      tool.execute(tool.parse({ condition: { type: 'frame', frame: 1 } }), fake.context)
    ).rejects.toThrow(TEXT_MONITOR_UNAVAILABLE_MESSAGE)
    expect(fake.waitForCondition).not.toHaveBeenCalled()
  })

  test('stopped-only operation while running reports The emulator is not stopped.', async () => {
    const fake = fakeContext()
    withVice(fake.context, { state: 'running', live: true, textAvailable: true })
    const tool = waitForConditionTool()

    await expect(
      tool.execute(tool.parse({ condition: { type: 'frame', frame: 1 } }), fake.context)
    ).rejects.toThrow(SESSION_NOT_STOPPED_MESSAGE)
    expect(fake.waitForCondition).not.toHaveBeenCalled()
  })

  test('raw VICE errors never surface', async () => {
    const fake = fakeContext()
    withVice(fake.context, { state: 'idle', live: false, textAvailable: false })
    fake.waitForCondition.mockRejectedValue(new Error('ERROR -- Wrong syntax\n  bogus'))

    const rejection = waitForConditionTool().execute(
      waitForConditionTool().parse({ condition: { type: 'frame', frame: 1 } }),
      fake.context
    )
    await expect(rejection).rejects.toThrow(NO_VICE_SESSION_MESSAGE)
    await expect(rejection).rejects.not.toThrow(/ERROR --/)
    expect(fake.waitForCondition).not.toHaveBeenCalled()
  })
})
