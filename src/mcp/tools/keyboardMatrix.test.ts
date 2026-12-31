// SPDX-License-Identifier: GPL-3.0-or-later
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test, vi } from 'vitest'
import type { ToolPermission } from '../../core/shared/ai'
import type { MachineId } from '../../core/shared/types'
import { BATCH_ALLOWLIST } from '../../core/main/vice/batch'
import { keyboardMatrixUnsupportedReason } from '../../core/main/vice/keyboardMatrix'
import type { ViceSession } from '../../core/main/vice/session'
import { McpServer } from '../server'
import { McpSession } from '../session'
import { keyboardMatrixTool } from './keyboardMatrix'
import { buildToolRegistry } from './registry'
import type { McpToolContext, McpToolDef } from './types'

const MACHINES: readonly MachineId[] = ['c64', 'c128', 'vic20', 'pet', 'plus4']
const VALID_REQUESTS = [
  { action: 'down', keys: ['A'] },
  { action: 'up', keys: ['A', 'SHIFT'] },
  { action: 'tap', keys: ['A', 'C=', 'F1', 'cursor_up', 'row:1,col:2'], frames: 600 },
  { action: 'release', keys: ['SPACE'], keymap: 'c128', target: 'isolated', resume: false }
] as const

interface FakeSessionOptions {
  machine?: MachineId
  runningBuildMachine?: MachineId
}

function fakeContext(options: FakeSessionOptions = {}): {
  context: McpToolContext
  calls: {
    keyboardFeed: ReturnType<typeof vi.fn>
    setJoyport: ReturnType<typeof vi.fn>
    joystick: ReturnType<typeof vi.fn>
    frameAdvance: ReturnType<typeof vi.fn>
    withResume: ReturnType<typeof vi.fn>
  }
} {
  const calls = {
    keyboardFeed: vi.fn(async () => undefined),
    setJoyport: vi.fn(async () => undefined),
    joystick: vi.fn(async () => undefined),
    frameAdvance: vi.fn(async () => undefined),
    withResume: vi.fn(async () => undefined)
  }
  const machine = options.machine ?? 'c64'
  const session = {
    config: { machine },
    vice: {
      ...(options.runningBuildMachine !== undefined
        ? { runningBuild: { machine: options.runningBuildMachine } }
        : {}),
      lastOptions: undefined,
      keyboardFeed: calls.keyboardFeed,
      setJoyport: calls.setJoyport
    },
    control: {
      machine,
      joystick: calls.joystick,
      frameAdvance: calls.frameAdvance
    },
    withResume: calls.withResume
  }
  const context: McpToolContext = {
    session: session as unknown as McpSession,
    signal: new AbortController().signal,
    tools: new Map()
  }
  return { context, calls }
}

describe('keyboard_matrix tool metadata', () => {
  const tool = keyboardMatrixTool()

  test('is an exported emulator-control capability tool with a terse schema object', () => {
    expect(tool.name).toBe('keyboard_matrix')
    expect(tool.permission).toBe('emulator-control')
    expect(tool.description.trim().length).toBeGreaterThan(0)
    expect(tool.description.length).toBeLessThanOrEqual(200)
    expect(tool.description).toMatch(/supported:false|no verified/i)
    expect(tool.description).not.toMatch(/drives? the (?:CIA1 )?keyboard matrix/i)
    expect(tool.parameters).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: ['action', 'keys']
    })
    expect(typeof tool.parse).toBe('function')
    expect(typeof tool.execute).toBe('function')
  })

  test('advertises all actions, key bounds, frame bounds, keymaps, targets and resume', () => {
    const properties = (tool.parameters as { properties: Record<string, unknown> }).properties

    expect(properties.action).toMatchObject({
      type: 'string',
      enum: ['down', 'up', 'tap', 'release']
    })
    expect(properties.keys).toMatchObject({
      type: 'array',
      minItems: 1,
      maxItems: 64,
      uniqueItems: true,
      items: { type: 'string', minLength: 1, maxLength: 32 }
    })
    expect(properties.frames).toMatchObject({ type: 'integer', minimum: 1, maximum: 600 })
    expect(properties.keymap).toMatchObject({
      type: 'string',
      enum: ['c64', 'c128'],
      default: 'c64'
    })
    expect(properties.target).toMatchObject({
      type: 'string',
      enum: ['primary', 'isolated'],
      default: 'primary'
    })
    expect(properties.resume).toMatchObject({ type: 'boolean', default: false })
    expect(properties).not.toHaveProperty('row')
    expect(properties).not.toHaveProperty('column')
  })

  test('is registered but not batch-allowlisted', () => {
    const registry = buildToolRegistry()

    expect(registry).toHaveLength(62)
    expect(registry.map((entry) => entry.name)).toContain('keyboard_matrix')
    expect(BATCH_ALLOWLIST.has('keyboard_matrix')).toBe(false)
    expect(BATCH_ALLOWLIST.size).toBe(28)
  })
})

describe('keyboard_matrix argument validation', () => {
  const tool = keyboardMatrixTool()

  test('parses minimal and explicit valid requests with documented defaults', () => {
    expect(tool.parse({ action: 'down', keys: ['A'] })).toEqual({
      action: 'down',
      keys: ['A'],
      keymap: 'c64',
      target: 'primary',
      resume: false
    })
    for (const request of VALID_REQUESTS) {
      expect(() => tool.parse(request), JSON.stringify(request)).not.toThrow()
    }
    expect(tool.parse({ action: 'up', keys: ['A'], frames: 1 })).toMatchObject({ frames: 1 })
  })

  test.each([
    ['missing action', { keys: ['A'] }],
    ['missing keys', { action: 'down' }],
    ['unknown action', { action: 'press', keys: ['A'] }],
    ['empty keys', { action: 'down', keys: [] }],
    ['duplicate keys', { action: 'down', keys: ['A', 'A'] }],
    ['too many keys', { action: 'down', keys: Array.from({ length: 65 }, (_, i) => `K${i}`) }],
    ['empty key name', { action: 'down', keys: [''] }],
    ['overlong key name', { action: 'down', keys: ['A'.repeat(33)] }],
    ['unsafe key name', { action: 'down', keys: ['A B'] }],
    ['frames below 1', { action: 'tap', keys: ['A'], frames: 0 }],
    ['frames above 600', { action: 'tap', keys: ['A'], frames: 601 }],
    ['non-integer frames', { action: 'tap', keys: ['A'], frames: 1.5 }],
    ['string frames', { action: 'tap', keys: ['A'], frames: '1' }],
    ['invalid keymap', { action: 'down', keys: ['A'], keymap: 'vic20' }],
    ['invalid target', { action: 'down', keys: ['A'], target: 'other' }],
    ['non-boolean resume', { action: 'down', keys: ['A'], resume: 'yes' }],
    ['isolated resume', { action: 'down', keys: ['A'], target: 'isolated', resume: true }],
    ['unknown field', { action: 'down', keys: ['A'], row: 1 }]
  ])('rejects %s', (_label, request) => {
    expect(() => tool.parse(request)).toThrow()
  })
})

describe('keyboard_matrix execution when no backend exists', () => {
  const tool = keyboardMatrixTool()

  test.each(MACHINES)(
    'returns structured supported:false on %s for every valid action without touching input',
    async (machine) => {
      for (const request of VALID_REQUESTS) {
        const { context, calls } = fakeContext({ machine })
        const result = await tool.execute(tool.parse(request), context)

        expect(result).toEqual({
          supported: false,
          machine,
          reason: keyboardMatrixUnsupportedReason(machine)
        })
        expect(calls.keyboardFeed).not.toHaveBeenCalled()
        expect(calls.setJoyport).not.toHaveBeenCalled()
        expect(calls.joystick).not.toHaveBeenCalled()
        expect(calls.frameAdvance).not.toHaveBeenCalled()
        expect(calls.withResume).not.toHaveBeenCalled()
      }
    }
  )

  test('resolves the reported machine from the running build, config, control or c64 fallback', async () => {
    const fromRunning = fakeContext({ machine: 'c64', runningBuildMachine: 'c128' })
    await expect(
      tool.execute(tool.parse({ action: 'down', keys: ['A'] }), fromRunning.context)
    ).resolves.toMatchObject({ supported: false, machine: 'c128' })

    const fromConfig = fakeContext({ machine: 'vic20' })
    await expect(
      tool.execute(tool.parse({ action: 'down', keys: ['A'] }), fromConfig.context)
    ).resolves.toMatchObject({ supported: false, machine: 'vic20' })

    const fallbackSession = {
      vice: {},
      config: undefined,
      control: undefined
    }
    const fallbackContext: McpToolContext = {
      session: fallbackSession as unknown as McpSession,
      signal: new AbortController().signal,
      tools: new Map()
    }
    await expect(
      tool.execute(tool.parse({ action: 'down', keys: ['A'] }), fallbackContext)
    ).resolves.toMatchObject({ supported: false, machine: 'c64' })
  })

  test('never reports supported:true even if a caller passes extra backend-like fields', async () => {
    const { context } = fakeContext({ machine: 'c64' })
    await expect(
      tool.execute(tool.parse({ action: 'tap', keys: ['A'], frames: 2 }), context)
    ).resolves.toEqual({
      supported: false,
      machine: 'c64',
      reason: keyboardMatrixUnsupportedReason('c64')
    })
  })
})

describe('keyboard_matrix permission matrix', () => {
  const tool = keyboardMatrixTool()

  function fakeVice(): ViceSession {
    const vice: { state: string; stop(): Promise<void> } = {
      state: 'idle',
      async stop(): Promise<void> {
        vice.state = 'idle'
      }
    }
    return vice as unknown as ViceSession
  }

  function makeServer(permissions: ToolPermission[]): McpServer {
    const session = new McpSession({
      headless: true,
      permissions: new Set(permissions),
      vice: fakeVice()
    })
    return new McpServer({
      session,
      tools: [tool as unknown as McpToolDef],
      version: '4.0.0'
    })
  }

  async function request(
    server: McpServer,
    id: number,
    method: string,
    params?: unknown
  ): Promise<Record<string, unknown>> {
    const replies = await server.handleMessage({ jsonrpc: '2.0', id, method, params })
    expect(replies).toHaveLength(1)
    if (replies === null) throw new Error('Expected a reply.')
    return JSON.parse(replies[0] as string) as Record<string, unknown>
  }

  test('filters the capability tool by emulator-control and denies calls with exact flags', async () => {
    const readOnly = makeServer(['read'])
    await request(readOnly, 1, 'initialize', { protocolVersion: '2025-06-18' })
    const readOnlyList = await request(readOnly, 2, 'tools/list')
    expect((readOnlyList.result as { tools: McpToolDef[] }).tools).toEqual([])

    const denied = await request(readOnly, 3, 'tools/call', {
      name: 'keyboard_matrix',
      arguments: { action: 'not-valid' }
    })
    const deniedResult = denied.result as {
      isError?: boolean
      content: Array<{ type: string; text: string }>
    }
    expect(deniedResult.isError).toBe(true)
    expect(deniedResult.content[0]?.text).toBe(
      'Tool "keyboard_matrix" needs the emulator-control permission; start the server with --emulator-control or --agent.'
    )

    const allowed = makeServer(['emulator-control'])
    await request(allowed, 1, 'initialize', { protocolVersion: '2025-06-18' })
    const allowedList = await request(allowed, 2, 'tools/list')
    const listed = (allowedList.result as { tools: Array<{ name: string }> }).tools
    expect(listed.map((entry) => entry.name)).toEqual(['keyboard_matrix'])

    const called = await request(allowed, 3, 'tools/call', {
      name: 'keyboard_matrix',
      arguments: { action: 'down', keys: ['A'] }
    })
    const callResult = called.result as {
      isError?: boolean
      content: Array<{ type: string; text: string }>
    }
    expect(callResult.isError).toBeUndefined()
    expect(JSON.parse(callResult.content[0]?.text ?? 'null')).toEqual({
      supported: false,
      machine: 'c64',
      reason: keyboardMatrixUnsupportedReason('c64')
    })
  })
})

describe('keyboard_matrix documentation', () => {
  test('manual documents the capability tool, honest reason, limits and spike reference', () => {
    const manualPath = existsSync(join(process.cwd(), 'docs', 'mcp-manual.md'))
      ? join(process.cwd(), 'docs', 'mcp-manual.md')
      : join(process.cwd(), 'MANUAL.md')
    const manual = readFileSync(manualPath, 'utf8')

    expect(manual).toContain('### 9.19 Keyboard matrix capability')
    expect(manual).toContain('`keyboard_matrix`')
    expect(manual).toContain('supported: false')
    expect(manual).toContain('type_text')
    expect(manual).toContain('docs/spikes/keyboard-matrix-vice39.md')
    expect(manual).toMatch(/never (?:fakes|claims)/i)
    expect(manual).toMatch(/JOYPORT_SET/)
    expect(manual).toMatch(/KEYBOARD_FEED[^\n]*KERNAL keyboard buffer/i)
    expect(manual).toMatch(/IRQ scanner/i)
    expect(manual).toMatch(/no verified public matrix injection/i)
    expect(manual).toMatch(/device 37[^\n]*shared CIA lines/i)
    expect(manual).toMatch(/never mapped as keyboard input|never maps[^\n]*keyboard/i)
    expect(manual).toMatch(/cannot inject raw CIA[^\n]*matrix scan codes/i)
    expect(manual).toMatch(/matrix-scanning programs/i)
    expect(manual).toMatch(
      /run_frames[^\n]*snapshot_fork[^\n]*input_replay|input_replay[^\n]*run_until/i
    )
  })
})
