// SPDX-License-Identifier: GPL-3.0-or-later
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import type { ToolPermission } from '../core/shared/ai'
import type { ProjectConfig, ViceSessionState } from '../core/shared/types'
import { setActiveProjectDir } from '../core/main/project/manager'
import type { ViceSession } from '../core/main/vice/session'
import { NO_PROJECT_MESSAGE, McpSession } from './session'
import { SERVER_NAME, McpServer } from './server'
import { SERVER_VERSION as CANONICAL_SERVER_VERSION } from './version'
import { docsTools } from './tools/docs'
import { MAX_FILE_BYTES, fileTools } from './tools/file'
import { projectTools } from './tools/project'
import { buildToolRegistry } from './tools/registry'
import type { McpToolContext, McpToolDef } from './tools/types'

const SERVER_VERSION = '9.9.9'
const READ_ONLY: ReadonlySet<ToolPermission> = new Set(['read'])
const ALL_PERMISSIONS: ReadonlySet<ToolPermission> = new Set([
  'read',
  'write',
  'emulator-control',
  'emulator-write'
])
const PINNED_WRITE_MESSAGE =
  'Tool "file_write" needs the write permission; start the server with --project-write.'

const V3_TOOL_NAMES = [
  'gameplay_test',
  'frame_budget',
  'input_replay',
  'raster_heatmap',
  'sprite_conflicts',
  'sid_analyzer',
  'visual_regression',
  'performance_regression',
  'keyboard_matrix',
  'test_report'
] as const

const V4_TOOL_NAMES = [
  'artifact',
  'memory_checksum',
  'memory_compare',
  'run_frames',
  'sid_compare',
  'snapshot_fork',
  'sprite_mux_check'
] as const

interface RpcError {
  code: number
  message: string
}

interface RpcResponse {
  jsonrpc: '2.0'
  id: string | number | null
  result?: unknown
  error?: RpcError
}

interface ContentBlock {
  type: 'text' | 'image'
  text?: string
  data?: string
  mimeType?: string
}

interface ToolCallResult {
  content: ContentBlock[]
  isError?: boolean
}

interface FakeViceCalls {
  stop: number
}

function fakeVice(): { vice: ViceSession; calls: FakeViceCalls } {
  const calls: FakeViceCalls = { stop: 0 }
  const vice = {
    state: 'idle' as ViceSessionState,
    async stop(): Promise<void> {
      calls.stop += 1
      this.state = 'idle'
    }
  }
  return { vice: vice as unknown as ViceSession, calls }
}

interface FakeToolOptions {
  name: string
  permission?: ToolPermission
  preParsePermission?: (args: unknown) => ToolPermission | undefined
  parameters?: Record<string, unknown>
  parse?: (args: unknown) => unknown
  execute?: (args: unknown, ctx: McpToolContext) => Promise<unknown>
}

function fakeTool(options: FakeToolOptions): McpToolDef {
  return {
    name: options.name,
    description: `Fake ${options.name} tool.`,
    parameters: options.parameters ?? { type: 'object', properties: {}, required: [] },
    permission: options.permission ?? 'read',
    ...(options.preParsePermission !== undefined
      ? { preParsePermission: options.preParsePermission }
      : {}),
    parse: options.parse ?? ((args) => args),
    execute: options.execute ?? (async () => ({ ok: true }))
  }
}

let root = ''
let projectDir = ''

const PROJECT_CONFIG: ProjectConfig = {
  schemaVersion: 1,
  name: 'demo',
  machine: 'c64',
  toolchain: '64tass'
}

beforeEach(() => {
  setActiveProjectDir(null)
  root = mkdtempSync(join(tmpdir(), 'cs-mcp-server-'))
  projectDir = join(root, 'project')
  mkdirSync(projectDir, { recursive: true })
  writeFileSync(join(projectDir, 'commodore-studio.json'), JSON.stringify(PROJECT_CONFIG, null, 2))
  writeFileSync(join(projectDir, 'main.asm'), '* = $0801\n')
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
  setActiveProjectDir(null)
})

function writeFile(relativePath: string, content: string): void {
  const target = join(projectDir, relativePath)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, content)
}

interface MakeServerOptions {
  permissions?: ReadonlySet<ToolPermission>
  projectDir?: string
  tools?: McpToolDef[]
  version?: string
}

function makeServer(options: MakeServerOptions = {}): {
  server: McpServer
  session: McpSession
  viceCalls: FakeViceCalls
} {
  const fake = fakeVice()
  const session = new McpSession({
    projectDir: options.projectDir,
    headless: true,
    permissions: options.permissions ?? READ_ONLY,
    artifactDir: join(root, 'artifacts'),
    vice: fake.vice
  })
  const tools = options.tools ?? [...projectTools(), ...fileTools(), ...docsTools()]
  const server = new McpServer({ session, tools, version: options.version ?? SERVER_VERSION })
  return { server, session, viceCalls: fake.calls }
}

async function request(
  server: McpServer,
  id: string | number,
  method: string,
  params?: unknown
): Promise<RpcResponse> {
  const replies = await server.handleMessage({ jsonrpc: '2.0', id, method, params })
  return singleReply(replies)
}

function singleReply(replies: string[] | null): RpcResponse {
  if (replies === null) throw new Error('Expected a reply.')
  expect(replies).toHaveLength(1)
  return JSON.parse(replies[0]) as RpcResponse
}

async function notify(server: McpServer, method: string, params?: unknown): Promise<void> {
  const replies = await server.handleMessage({ jsonrpc: '2.0', method, params })
  expect(replies).toBeNull()
}

async function initialize(server: McpServer, id: string | number = 1): Promise<RpcResponse> {
  return request(server, id, 'initialize', { protocolVersion: '2025-06-18' })
}

function errorOf(response: RpcResponse): RpcError {
  if (!response.error) throw new Error('Expected a JSON-RPC error.')
  return response.error
}

function callResult(response: RpcResponse): ToolCallResult {
  return response.result as ToolCallResult
}

function firstText(response: RpcResponse): string {
  const block = callResult(response).content[0]
  if (!block || typeof block.text !== 'string') throw new Error('Expected text content.')
  return block.text
}

function schedule(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

describe('initialize lifecycle', () => {
  test('returns the pinned capabilities, server info and instructions', async () => {
    const { server } = makeServer()
    const response = await request(server, 'init-1', 'initialize', {
      protocolVersion: '2024-11-05'
    })

    expect(response.id).toBe('init-1')
    expect(response.error).toBeUndefined()
    expect(SERVER_NAME).toBe('commodore-mcp')
    expect(response.result).toMatchObject({
      protocolVersion: '2024-11-05',
      capabilities: {
        tools: { listChanged: false },
        resources: { subscribe: false, listChanged: false }
      },
      serverInfo: { name: 'commodore-mcp', version: SERVER_VERSION }
    })
    const result = response.result as { instructions?: unknown }
    expect(result.instructions).toBe(
      'Build, run and debug Commodore 64, C128, VIC-20, PET and Plus4 projects with Commodore MCP.'
    )
    expect(result.instructions).toContain('Commodore MCP')
    expect(result.instructions).not.toContain(['Commodore', 'Studio'].join(' '))
    expect(server.initialized).toBe(true)
  })

  test('awaits startup orphan cleanup on initialize and preserves user files', async () => {
    const artifacts = join(root, 'artifacts')
    mkdirSync(artifacts, { recursive: true })
    const stale = join(artifacts, '.tmp-run-12345678-1234-4123-8123-123456789abc')
    const user = join(artifacts, 'user.txt')
    writeFileSync(stale, 'partial')
    writeFileSync(user, 'keep')
    const old = new Date('2020-01-01T00:00:00.000Z')
    utimesSync(stale, old, old)

    const { server } = makeServer()
    const response = await initialize(server)
    expect(response.error).toBeUndefined()
    expect(existsSync(stale)).toBe(false)
    expect(readFileSync(user, 'utf8')).toBe('keep')
  })

  test('advertises the canonical 4.0.2 serverInfo version on initialize', async () => {
    const { server } = makeServer({ version: CANONICAL_SERVER_VERSION })
    const response = await request(server, 'init-version', 'initialize', {
      protocolVersion: '2025-06-18'
    })

    expect(response.error).toBeUndefined()
    expect(response.result).toMatchObject({
      serverInfo: { name: 'commodore-mcp', version: '4.0.2' }
    })
  })

  test('negotiates an unknown version to the latest and echoes id 0', async () => {
    const { server } = makeServer()
    const response = await request(server, 0, 'initialize', {
      protocolVersion: '2099-01-01'
    })

    expect(response.id).toBe(0)
    expect((response.result as { protocolVersion: string }).protocolVersion).toBe('2025-06-18')
  })

  test('rejects a missing or non-string protocolVersion with invalid params', async () => {
    const { server } = makeServer()

    const missing = await request(server, 1, 'initialize', {})
    expect(errorOf(missing).code).toBe(-32602)
    expect(server.initialized).toBe(false)

    const wrongType = await request(server, 2, 'initialize', { protocolVersion: 42 })
    expect(errorOf(wrongType).code).toBe(-32602)
  })

  test('handles notifications/initialized without a reply', async () => {
    const { server } = makeServer()
    await initialize(server)
    await notify(server, 'notifications/initialized')
  })

  test('answers ping before initialize and echoes exact id types', async () => {
    const { server } = makeServer()

    for (const id of ['ping-string', '0', 0, 42]) {
      const response = await request(server, id, 'ping')
      expect(response.id).toBe(id)
      expect(response.result).toEqual({})
    }
  })

  test('rejects other requests before initialize', async () => {
    const { server } = makeServer()
    const response = await request(server, 'early', 'tools/list')

    expect(errorOf(response)).toEqual({
      code: -32600,
      message: 'Server not initialized.'
    })
  })

  test('rejects unknown methods after initialize', async () => {
    const { server } = makeServer()
    await initialize(server)
    const response = await request(server, 3, 'not/a/method')

    expect(errorOf(response).code).toBe(-32601)
  })

  test('rejects batches with one invalid-request reply and id null', async () => {
    const { server } = makeServer()
    const replies = await server.handleMessage([
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      { jsonrpc: '2.0', id: 2, method: 'ping' }
    ])
    const response = singleReply(replies)

    expect(response.id).toBeNull()
    expect(errorOf(response)).toEqual({
      code: -32600,
      message: 'Batch requests are not supported.'
    })
  })

  test('reports parse errors for malformed and blank lines without throwing', async () => {
    const { server } = makeServer()

    for (const line of ['{not json', '', '   ']) {
      const response = singleReply(await server.handleLine(line))
      expect(response.id).toBeNull()
      expect(errorOf(response).code).toBe(-32700)
    }
  })

  test('reports non-object JSON as an invalid request', async () => {
    const { server } = makeServer()

    for (const line of ['"hello"', '42', 'null', 'true']) {
      const response = singleReply(await server.handleLine(line))
      expect(response.id).toBeNull()
      expect(errorOf(response).code).toBe(-32600)
    }
  })

  test('parses a valid line and dispatches it', async () => {
    const { server } = makeServer()
    const response = singleReply(
      await server.handleLine('{"jsonrpc":"2.0","id":"line-id","method":"ping"}')
    )

    expect(response.id).toBe('line-id')
    expect(response.result).toEqual({})
  })

  test('ignores notifications, including unknown methods and exit', async () => {
    const { server } = makeServer()
    await initialize(server)

    await notify(server, 'some/unknown-notification')
    await notify(server, 'exit')

    const ping = await request(server, 1, 'ping')
    expect(ping.result).toEqual({})
  })

  test('ignores JSON-RPC client response objects', async () => {
    const { server } = makeServer()
    const replies = await server.handleMessage({
      jsonrpc: '2.0',
      id: 7,
      result: { ok: true }
    })

    expect(replies).toBeNull()
  })
})

describe('shutdown', () => {
  test('answers shutdown, then rejects later requests', async () => {
    const { server } = makeServer()
    await initialize(server)

    const shutdown = await request(server, 'bye', 'shutdown')
    expect(shutdown.id).toBe('bye')
    expect(shutdown.result).toEqual({})
    expect(server.shuttingDown).toBe(true)

    const after = await request(server, 2, 'tools/list')
    expect(errorOf(after)).toEqual({
      code: -32600,
      message: 'Server is shutting down.'
    })

    await notify(server, 'exit')
  })
})

describe('tools/list', () => {
  test('filters by permission and projects exactly name, description and inputSchema', async () => {
    const { server } = makeServer()
    await initialize(server)

    const response = await request(server, 1, 'tools/list')
    const tools = (response.result as { tools: Record<string, unknown>[] }).tools
    const names = tools.map((tool) => tool.name)

    expect(names).toContain('file_read')
    expect(names).toContain('project_open')
    expect(names).not.toContain('file_write')
    for (const tool of tools) {
      expect(Object.keys(tool).sort()).toEqual(['description', 'inputSchema', 'name'])
    }
    expect(JSON.stringify(response.result)).not.toMatch(/"(permission|parse|execute)"/)

    const full = makeServer({ permissions: ALL_PERMISSIONS })
    await initialize(full.server)
    const fullResponse = await request(full.server, 2, 'tools/list')
    const fullNames = (fullResponse.result as { tools: { name: string }[] }).tools.map(
      (tool) => tool.name
    )
    expect(fullNames).toContain('file_write')
  })

  test('deep-clones inputSchema so a client cannot mutate tool definitions', async () => {
    const { server } = makeServer({ permissions: ALL_PERMISSIONS })
    await initialize(server)

    const first = await request(server, 1, 'tools/list')
    const tools = (first.result as { tools: { name: string; inputSchema: InputSchema }[] }).tools
    const writeTool = tools.find((tool) => tool.name === 'file_write')
    if (!writeTool) throw new Error('Expected file_write in the tool list.')
    writeTool.inputSchema.properties.path.description = 'mutated'

    const second = await request(server, 2, 'tools/list')
    const secondTools = (second.result as { tools: { name: string; inputSchema: InputSchema }[] })
      .tools
    const secondWrite = secondTools.find((tool) => tool.name === 'file_write')
    if (!secondWrite) throw new Error('Expected file_write in the tool list.')
    expect(secondWrite.inputSchema.properties.path.description).toBe('Project-relative file path.')
  })
})

describe('tool registry wiring', () => {
  async function listedNames(permissions: ReadonlySet<ToolPermission>): Promise<string[]> {
    const { server } = makeServer({ permissions, tools: buildToolRegistry() })
    await initialize(server)
    const response = await request(server, 1, 'tools/list')
    const tools = (response.result as { tools: { name: string }[] }).tools
    return tools.map((tool) => tool.name)
  }

  test('lists all 62 registry tools when every permission is granted', async () => {
    const registryNames = buildToolRegistry().map((tool) => tool.name)
    const names = await listedNames(ALL_PERMISSIONS)

    expect(names).toHaveLength(62)
    expect(new Set(names).size).toBe(62)
    expect(new Set(names)).toEqual(new Set(registryNames))
    for (const name of [...V3_TOOL_NAMES, ...V4_TOOL_NAMES]) {
      expect(names, name).toContain(name)
    }
  })

  test('filters the registry by each permission set', async () => {
    const registry = buildToolRegistry()
    const expectedFor = (permission: ToolPermission): string[] =>
      registry.filter((tool) => tool.permission === permission).map((tool) => tool.name)

    const cases: ReadonlyArray<readonly [ToolPermission[], ToolPermission[]]> = [
      [['read'], ['read']],
      [['emulator-control'], ['emulator-control']],
      [['emulator-write'], ['emulator-write']],
      [['write'], ['write']],
      [
        ['read', 'emulator-control'],
        ['read', 'emulator-control']
      ]
    ]

    for (const [granted, expectedPermissions] of cases) {
      const permissions = new Set<ToolPermission>(granted)
      const names = await listedNames(permissions)
      const expected = expectedPermissions.flatMap(expectedFor)
      expect(new Set(names), granted.join('+')).toEqual(new Set(expected))
      expect(names).toHaveLength(expected.length)
    }

    const readOnly = await listedNames(new Set<ToolPermission>(['read']))
    expect(readOnly).toContain('memory_read')
    expect(readOnly).not.toContain('file_write')
    expect(readOnly).not.toContain('run')
    expect(readOnly).not.toContain('memory_write')
    for (const name of [
      'input_replay',
      'visual_regression',
      'test_report',
      'artifact',
      'memory_checksum',
      'memory_compare'
    ]) {
      expect(readOnly, name).toContain(name)
    }
    for (const name of ['run_frames', 'snapshot_fork', 'sprite_mux_check', 'sid_compare']) {
      expect(readOnly, name).not.toContain(name)
    }
    for (const name of [
      'gameplay_test',
      'frame_budget',
      'raster_heatmap',
      'sprite_conflicts',
      'sid_analyzer',
      'performance_regression',
      'keyboard_matrix'
    ]) {
      expect(readOnly, name).not.toContain(name)
    }
    const control = await listedNames(new Set<ToolPermission>(['emulator-control']))
    for (const name of [
      'gameplay_test',
      'frame_budget',
      'raster_heatmap',
      'sprite_conflicts',
      'sid_analyzer',
      'performance_regression',
      'keyboard_matrix',
      'run_frames',
      'snapshot_fork',
      'sprite_mux_check',
      'sid_compare'
    ]) {
      expect(control, name).toContain(name)
    }
    expect(control).not.toContain('test_report')
    expect(control).not.toContain('visual_regression')
    expect(control).not.toContain('input_replay')
    expect(control).not.toContain('artifact')
    expect(control).not.toContain('memory_checksum')
    expect(control).not.toContain('memory_compare')
  })

  test('batch_execute denied steps name the step, tool and enabling flags', async () => {
    const { server } = makeServer({
      permissions: new Set<ToolPermission>(['read']),
      tools: buildToolRegistry()
    })
    await initialize(server)
    const response = await request(server, 1, 'tools/call', {
      name: 'batch_execute',
      arguments: {
        steps: [{ tool: 'frame_advance' }, { tool: 'memory_write' }],
        continueOnError: true
      }
    })
    const result = callResult(response)

    expect(result.isError).toBeUndefined()
    const payload = JSON.parse(firstText(response)) as {
      steps: Array<{ tool: string; ok: boolean; error?: string }>
      summary: { ok: number; failed: number }
    }
    expect(payload.summary).toEqual({ ok: 0, failed: 2 })
    expect(payload.steps[0]).toMatchObject({ tool: 'frame_advance', ok: false })
    expect(payload.steps[0].error).toContain('Step 1 (frame_advance)')
    expect(payload.steps[0].error).toContain('--emulator-control or --agent')
    expect(payload.steps[1]).toMatchObject({ tool: 'memory_write', ok: false })
    expect(payload.steps[1].error).toContain('Step 2 (memory_write)')
    expect(payload.steps[1].error).toContain('--full or --agent')
  })

  test('batch_execute rejects every new v3 and non-allowlisted v4 tool without executing it', async () => {
    const { server } = makeServer({
      permissions: ALL_PERMISSIONS,
      tools: buildToolRegistry()
    })
    await initialize(server)
    const blocked = [
      ...V3_TOOL_NAMES,
      'artifact',
      'run_frames',
      'snapshot_fork',
      'sprite_mux_check',
      'sid_compare'
    ]
    const response = await request(server, 1, 'tools/call', {
      name: 'batch_execute',
      arguments: {
        steps: blocked.map((tool) => ({ tool })),
        continueOnError: true
      }
    })
    const result = callResult(response)

    expect(result.isError).toBeUndefined()
    const payload = JSON.parse(firstText(response)) as {
      steps: Array<{ tool: string; ok: boolean; error?: string }>
      summary: { ok: number; failed: number }
    }
    expect(payload.summary).toEqual({ ok: 0, failed: blocked.length })
    for (const [index, name] of V3_TOOL_NAMES.entries()) {
      expect(payload.steps[index]).toEqual({
        tool: name,
        ok: false,
        error: `Step ${index + 1} (${name}) is not allowed in batch_execute; only allowlisted read and debug tools may run.`
      })
    }
  })

  test('batch_execute receives the full registry map, including non-allowlisted tools', async () => {
    const tools = buildToolRegistry()
    const registryNames = tools.map((tool) => tool.name)
    const projectAnalyzeIndex = tools.findIndex((tool) => tool.name === 'project_analyze')
    if (projectAnalyzeIndex === -1) throw new Error('Expected project_analyze in the registry.')
    const projectAnalyze = tools[projectAnalyzeIndex]
    let seen: ReadonlyMap<string, McpToolDef> | undefined
    tools[projectAnalyzeIndex] = {
      ...projectAnalyze,
      execute: async (args, ctx) => {
        seen = ctx.tools
        return projectAnalyze.execute(args, ctx)
      }
    }

    const { server } = makeServer({ permissions: ALL_PERMISSIONS, projectDir, tools })
    await initialize(server)
    const response = await request(server, 1, 'tools/call', {
      name: 'batch_execute',
      arguments: { steps: [{ tool: 'project_analyze', arguments: {} }] }
    })
    const result = callResult(response)
    const payload = JSON.parse(firstText(response)) as { summary: { ok: number; failed: number } }

    expect(result.isError).toBeUndefined()
    expect(payload.summary).toEqual({ ok: 1, failed: 0 })
    expect(seen).toBeDefined()
    expect([...(seen?.keys() ?? [])].sort()).toEqual([...registryNames].sort())
    expect(seen?.has('build')).toBe(true)
    expect(seen?.has('file_read')).toBe(true)
    expect(seen?.has('memory_read')).toBe(true)
  })
})

interface InputSchema {
  properties: Record<string, { description: string }>
}

describe('tools/call', () => {
  test('rejects an unknown tool with invalid params', async () => {
    const { server } = makeServer()
    await initialize(server)
    const response = await request(server, 1, 'tools/call', {
      name: 'no_such_tool',
      arguments: {}
    })

    expect(errorOf(response).code).toBe(-32602)
  })

  test('rejects invalid arguments with the zod message', async () => {
    const { server } = makeServer()
    await initialize(server)
    const response = await request(server, 1, 'tools/call', {
      name: 'file_read',
      arguments: {}
    })

    expect(errorOf(response).code).toBe(-32602)
    expect(errorOf(response).message).toContain('path')
  })

  test('refuses an unpermitted tool with the pinned sentence and writes nothing', async () => {
    const { server } = makeServer({ projectDir })
    await initialize(server)
    const response = await request(server, 1, 'tools/call', {
      name: 'file_write',
      arguments: { path: 'blocked.asm', content: 'nope' }
    })
    const result = callResult(response)

    expect(result.isError).toBe(true)
    expect(result.content).toEqual([{ type: 'text', text: PINNED_WRITE_MESSAGE }])
    expect(existsSync(join(projectDir, 'blocked.asm'))).toBe(false)
  })

  test('maps each permission to its exact enabling flags', async () => {
    const tools = [
      fakeTool({ name: 'control', permission: 'emulator-control' }),
      fakeTool({ name: 'memwrite', permission: 'emulator-write' }),
      fakeTool({ name: 'project', permission: 'write' })
    ]
    const { server } = makeServer({ tools })
    await initialize(server)

    const control = await request(server, 1, 'tools/call', {
      name: 'control',
      arguments: {}
    })
    expect(firstText(control)).toBe(
      'Tool "control" needs the emulator-control permission; start the server with --emulator-control or --agent.'
    )

    const memory = await request(server, 2, 'tools/call', {
      name: 'memwrite',
      arguments: {}
    })
    expect(firstText(memory)).toBe(
      'Tool "memwrite" needs the emulator-write permission; start the server with --full or --agent.'
    )

    const project = await request(server, 3, 'tools/call', {
      name: 'project',
      arguments: {}
    })
    expect(firstText(project)).toBe(
      'Tool "project" needs the write permission; start the server with --project-write.'
    )
  })

  test('reports the permission before argument errors for a denied tool', async () => {
    const tools = [
      fakeTool({
        name: 'file_write',
        permission: 'write',
        parse: () => {
          throw new Error('path is required')
        }
      })
    ]
    const { server } = makeServer({ tools })
    await initialize(server)

    const response = await request(server, 1, 'tools/call', {
      name: 'file_write',
      arguments: { nonsense: true }
    })

    const result = callResult(response)
    expect(result.isError).toBe(true)
    expect(result.content).toEqual([{ type: 'text', text: PINNED_WRITE_MESSAGE }])
  })

  test('reports a pre-parse dynamic permission before schema errors', async () => {
    let parseCalls = 0
    let executeCalls = 0
    const tools = [
      fakeTool({
        name: 'input_replay',
        permission: 'read',
        preParsePermission: (args) =>
          typeof args === 'object' &&
          args !== null &&
          (args as Record<string, unknown>).action === 'record_checkpoint'
            ? 'emulator-control'
            : undefined,
        parse: () => {
          parseCalls += 1
          throw new Error('schema failed')
        },
        execute: async () => {
          executeCalls += 1
          return { ok: true }
        }
      })
    ]
    const { server } = makeServer({ tools })
    await initialize(server)
    const denied = await request(server, 1, 'tools/call', {
      name: 'input_replay',
      arguments: { action: 'record_checkpoint', checkpoint: { bogus: true } }
    })
    const deniedResult = callResult(denied)
    expect(deniedResult.isError).toBe(true)
    expect(deniedResult.content).toEqual([
      {
        type: 'text',
        text: 'Tool "input_replay" needs the emulator-control permission; start the server with --emulator-control or --agent.'
      }
    ])
    expect(parseCalls).toBe(0)
    expect(executeCalls).toBe(0)

    const allowedServer = makeServer({ tools, permissions: ALL_PERMISSIONS }).server
    await initialize(allowedServer)
    const invalid = await request(allowedServer, 2, 'tools/call', {
      name: 'input_replay',
      arguments: { action: 'record_checkpoint', checkpoint: { bogus: true } }
    })
    expect(invalid.error?.code).toBe(-32602)
    expect(parseCalls).toBe(1)
    expect(executeCalls).toBe(0)

    const unknownAction = await request(allowedServer, 3, 'tools/call', {
      name: 'input_replay',
      arguments: { action: 'list' }
    })
    expect(unknownAction.error?.code).toBe(-32602)
  })

  test('returns a successful result as JSON text', async () => {
    const tools = [fakeTool({ name: 'build', execute: async () => ({ ok: true, problems: [] }) })]
    const { server } = makeServer({ tools })
    await initialize(server)
    const response = await request(server, 1, 'tools/call', {
      name: 'build',
      arguments: {}
    })

    expect(callResult(response).isError).toBeUndefined()
    expect(JSON.parse(firstText(response))).toEqual({ ok: true, problems: [] })
  })

  test('turns a thrown tool error into an isError text result', async () => {
    const tools = [
      fakeTool({
        name: 'explode',
        execute: async () => {
          throw new Error('It broke.')
        }
      })
    ]
    const { server } = makeServer({ tools })
    await initialize(server)
    const response = await request(server, 1, 'tools/call', {
      name: 'explode',
      arguments: {}
    })
    const result = callResult(response)

    expect(result.isError).toBe(true)
    expect(firstText(response)).toBe('It broke.')
  })

  test('emits an image block first and the remaining dimensions as text', async () => {
    const tools = [
      fakeTool({
        name: 'screenshot',
        execute: async () => ({
          __mcpImage: { data: 'iVBORw0KGgo=', mimeType: 'image/png' },
          width: 320,
          height: 200
        })
      })
    ]
    const { server } = makeServer({ tools })
    await initialize(server)
    const response = await request(server, 1, 'tools/call', {
      name: 'screenshot',
      arguments: {}
    })
    const result = callResult(response)

    expect(result.content).toHaveLength(2)
    expect(result.content[0]).toEqual({
      type: 'image',
      data: 'iVBORw0KGgo=',
      mimeType: 'image/png'
    })
    const textBlock = result.content[1]
    if (!textBlock || typeof textBlock.text !== 'string') {
      throw new Error('Expected a text block after the image.')
    }
    expect(JSON.parse(textBlock.text)).toEqual({ width: 320, height: 200 })
  })

  test('emits one image block per __mcpImages entry and the remaining fields as text', async () => {
    const tools = [
      fakeTool({
        name: 'capture',
        execute: async () => ({
          __mcpImages: [
            { data: 'RlJBTUUw', mimeType: 'image/png' },
            { data: 'RlJBTUUx', mimeType: 'image/png' }
          ],
          width: 1
        })
      })
    ]
    const { server } = makeServer({ tools })
    await initialize(server)
    const response = await request(server, 1, 'tools/call', {
      name: 'capture',
      arguments: {}
    })
    const result = callResult(response)

    expect(result.content).toHaveLength(3)
    expect(result.content[0]).toEqual({
      type: 'image',
      data: 'RlJBTUUw',
      mimeType: 'image/png'
    })
    expect(result.content[1]).toEqual({
      type: 'image',
      data: 'RlJBTUUx',
      mimeType: 'image/png'
    })
    const textBlock = result.content[2]
    if (!textBlock || typeof textBlock.text !== 'string') {
      throw new Error('Expected a text block after the images.')
    }
    expect(JSON.parse(textBlock.text)).toEqual({ width: 1 })
  })

  test('treats an empty __mcpImages array as absent and falls back to __mcpImage', async () => {
    const tools = [
      fakeTool({
        name: 'capture',
        execute: async () => ({
          __mcpImage: { data: 'RkFMTEJBQ0s=', mimeType: 'image/png' },
          __mcpImages: [],
          width: 320
        })
      })
    ]
    const { server } = makeServer({ tools })
    await initialize(server)
    const response = await request(server, 1, 'tools/call', {
      name: 'capture',
      arguments: {}
    })
    const result = callResult(response)

    expect(result.isError).toBeUndefined()
    expect(result.content).toHaveLength(2)
    expect(result.content[0]).toEqual({
      type: 'image',
      data: 'RkFMTEJBQ0s=',
      mimeType: 'image/png'
    })
    const textBlock = result.content[1]
    if (!textBlock || typeof textBlock.text !== 'string') {
      throw new Error('Expected a text block after the image.')
    }
    expect(JSON.parse(textBlock.text)).toEqual({ width: 320 })
  })

  test('rejects a result that uses both image seams', async () => {
    const tools = [
      fakeTool({
        name: 'capture',
        execute: async () => ({
          __mcpImage: { data: 'T05F', mimeType: 'image/png' },
          __mcpImages: [{ data: 'VFdP', mimeType: 'image/png' }]
        })
      })
    ]
    const { server } = makeServer({ tools })
    await initialize(server)
    const response = await request(server, 1, 'tools/call', {
      name: 'capture',
      arguments: {}
    })
    const result = callResult(response)

    expect(result.isError).toBe(true)
    expect(result.content).toEqual([
      {
        type: 'text',
        text: 'A tool must return __mcpImage or __mcpImages, not both.'
      }
    ])
  })

  test('rejects a non-array __mcpImages value', async () => {
    const tools = [
      fakeTool({
        name: 'capture',
        execute: async () => ({
          __mcpImages: { data: 'Tk9U', mimeType: 'image/png' }
        })
      })
    ]
    const { server } = makeServer({ tools })
    await initialize(server)
    const response = await request(server, 1, 'tools/call', {
      name: 'capture',
      arguments: {}
    })

    expect(callResult(response).isError).toBe(true)
    expect(firstText(response)).toBe('A tool must return __mcpImages as an array.')
  })

  test('rejects a malformed __mcpImages entry instead of dropping it', async () => {
    const tools = [
      fakeTool({
        name: 'capture',
        execute: async () => ({
          __mcpImages: [
            { data: 'R09PRA==', mimeType: 'image/png' },
            { data: 42, mimeType: 'image/png' }
          ],
          width: 1
        })
      })
    ]
    const { server } = makeServer({ tools })
    await initialize(server)
    const response = await request(server, 1, 'tools/call', {
      name: 'capture',
      arguments: {}
    })

    expect(callResult(response).isError).toBe(true)
    expect(firstText(response)).toBe(
      'A tool returned an invalid __mcpImages entry: expected { data: string, mimeType: string }.'
    )
  })

  test('validates every entry before enforcing the eight-image cap', async () => {
    const images = Array.from({ length: 8 }, (_value, index) => ({
      data: `SU1BR0U${index}`,
      mimeType: 'image/png'
    }))
    const tools = [
      fakeTool({
        name: 'capture',
        execute: async () => ({
          __mcpImages: [...images, { data: 'QkFE' }]
        })
      })
    ]
    const { server } = makeServer({ tools })
    await initialize(server)
    const response = await request(server, 1, 'tools/call', {
      name: 'capture',
      arguments: {}
    })

    expect(callResult(response).isError).toBe(true)
    expect(firstText(response)).toBe(
      'A tool returned an invalid __mcpImages entry: expected { data: string, mimeType: string }.'
    )
    expect(firstText(response)).not.toBe('A tool can return at most 8 inline images.')
  })

  test('preserves Date and Buffer values while stripping image seams', async () => {
    const tools = [
      fakeTool({
        name: 'inspect',
        execute: async () => ({
          __mcpImage: { data: 'SU1H', mimeType: 'image/png' },
          at: new Date('2026-12-13T10:20:30.000Z'),
          bytes: Buffer.from([1, 2, 3])
        })
      })
    ]
    const { server } = makeServer({ tools })
    await initialize(server)
    const response = await request(server, 1, 'tools/call', {
      name: 'inspect',
      arguments: {}
    })
    const result = callResult(response)

    expect(result.content).toHaveLength(2)
    expect(result.content[0]).toEqual({ type: 'image', data: 'SU1H', mimeType: 'image/png' })
    const textBlock = result.content[1]
    if (!textBlock || typeof textBlock.text !== 'string') {
      throw new Error('Expected a text block after the image.')
    }
    expect(JSON.parse(textBlock.text)).toEqual({
      at: '2026-12-13T10:20:30.000Z',
      bytes: { type: 'Buffer', data: [1, 2, 3] }
    })
  })

  test('strips nested image seams before serialising the text block', async () => {
    const nestedImage = { data: 'TkVTVEVE', mimeType: 'image/png' }
    const tools = [
      fakeTool({
        name: 'batch',
        execute: async () => ({
          __mcpImages: [{ data: 'VE9Q', mimeType: 'image/png' }],
          steps: [
            {
              tool: 'screenshot',
              ok: true,
              result: {
                __mcpImage: nestedImage,
                __mcpImages: [nestedImage],
                width: 320
              }
            }
          ]
        })
      })
    ]
    const { server } = makeServer({ tools })
    await initialize(server)
    const response = await request(server, 1, 'tools/call', {
      name: 'batch',
      arguments: {}
    })
    const result = callResult(response)

    expect(result.content).toHaveLength(2)
    expect(result.content[0]).toMatchObject({ type: 'image', data: 'VE9Q' })
    const textBlock = result.content[1]
    if (!textBlock || typeof textBlock.text !== 'string') {
      throw new Error('Expected a text block after the image.')
    }
    const text = textBlock.text
    expect(text).not.toContain('__mcpImage')
    expect(JSON.parse(text)).toEqual({
      steps: [{ tool: 'screenshot', ok: true, result: { width: 320 } }]
    })
  })

  test('allows eight inline images and rejects the ninth with one clear sentence', async () => {
    const images = Array.from({ length: 8 }, (_value, index) => ({
      data: `SU1BR0U${index}`,
      mimeType: 'image/png'
    }))
    const atCap = [
      fakeTool({
        name: 'capture',
        execute: async () => ({ __mcpImages: images, count: 8 })
      })
    ]
    const capServer = makeServer({ tools: atCap })
    await initialize(capServer.server)
    const capResponse = await request(capServer.server, 1, 'tools/call', {
      name: 'capture',
      arguments: {}
    })
    expect(callResult(capResponse).content).toHaveLength(9)
    expect(callResult(capResponse).isError).toBeUndefined()

    const overCap = [
      fakeTool({
        name: 'capture',
        execute: async () => ({
          __mcpImages: [...images, { data: 'TklOVEg=', mimeType: 'image/png' }]
        })
      })
    ]
    const overServer = makeServer({ tools: overCap })
    await initialize(overServer.server)
    const overResponse = await request(overServer.server, 1, 'tools/call', {
      name: 'capture',
      arguments: {}
    })
    const overResult = callResult(overResponse)

    expect(overResult.isError).toBe(true)
    expect(firstText(overResponse)).toBe('A tool can return at most 8 inline images.')
  })

  test('passes the registered tools to the tool context', async () => {
    let seen: ReadonlyMap<string, McpToolDef> | undefined
    const tools = [
      fakeTool({ name: 'alpha' }),
      fakeTool({
        name: 'beta',
        execute: async (_args, ctx) => {
          seen = ctx.tools
          return { ok: true }
        }
      })
    ]
    const { server } = makeServer({ tools })
    await initialize(server)
    await request(server, 1, 'tools/call', { name: 'beta', arguments: {} })

    expect(seen).toBeDefined()
    expect([...(seen?.keys() ?? [])].sort()).toEqual(['alpha', 'beta'])
    expect(seen?.get('alpha')?.name).toBe('alpha')
  })

  test('answers ping while a tool is still running', async () => {
    let release: () => void = () => undefined
    let markStarted: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    const tools = [
      fakeTool({
        name: 'slow',
        execute: async () => {
          markStarted()
          await gate
          return { ok: true }
        }
      })
    ]
    const { server } = makeServer({ tools })
    await initialize(server)

    const call = request(server, 1, 'tools/call', { name: 'slow', arguments: {} })
    await started
    const ping = await request(server, 2, 'ping')
    expect(ping.result).toEqual({})

    release()
    await call
  })

  test('serialises concurrent tool calls in arrival order', async () => {
    const order: string[] = []
    const tools = [
      fakeTool({
        name: 'ordered',
        execute: async (args) => {
          const { n, delay } = args as { n: number; delay: number }
          order.push(`start:${n}`)
          await schedule(delay)
          order.push(`end:${n}`)
          return { n }
        }
      })
    ]
    const { server } = makeServer({ tools })
    await initialize(server)

    const first = request(server, 1, 'tools/call', {
      name: 'ordered',
      arguments: { n: 1, delay: 30 }
    })
    const second = request(server, 2, 'tools/call', {
      name: 'ordered',
      arguments: { n: 2, delay: 1 }
    })

    await Promise.all([first, second])
    expect(order).toEqual(['start:1', 'end:1', 'start:2', 'end:2'])
  })
})

describe('cancellation', () => {
  test('aborts an in-flight call and reports Run cancelled after the tool resolves', async () => {
    let release: () => void = () => undefined
    let markStarted: () => void = () => undefined
    let sawAbort = false
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    const tools = [
      fakeTool({
        name: 'run_until',
        execute: async (_args, ctx) => {
          markStarted()
          await gate
          sawAbort = ctx.signal.aborted
          return { ok: true }
        }
      })
    ]
    const { server } = makeServer({ tools })
    await initialize(server)

    const call = request(server, 7, 'tools/call', {
      name: 'run_until',
      arguments: {}
    })
    await started
    await notify(server, 'notifications/cancelled', { requestId: 7 })
    release()

    const response = await call
    expect(sawAbort).toBe(true)
    expect(callResult(response).isError).toBe(true)
    expect(firstText(response)).toBe('Run cancelled.')
  })

  test('keys cancellations by the exact JSON-RPC id type', async () => {
    let release: () => void = () => undefined
    let markStarted: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    const tools = [
      fakeTool({
        name: 'slow',
        execute: async () => {
          markStarted()
          await gate
          return { ok: true }
        }
      })
    ]
    const { server } = makeServer({ tools })
    await initialize(server)

    const call = request(server, 7, 'tools/call', { name: 'slow', arguments: {} })
    await started
    await notify(server, 'notifications/cancelled', { requestId: '7' })
    release()

    const response = await call
    expect(callResult(response).isError).toBeUndefined()
    expect(JSON.parse(firstText(response))).toEqual({ ok: true })
  })

  test('ignores cancellations for unknown request ids', async () => {
    const { server } = makeServer()
    await initialize(server)
    await notify(server, 'notifications/cancelled', { requestId: 999 })

    const ping = await request(server, 1, 'ping')
    expect(ping.result).toEqual({})
  })

  test('cancellation returns isError true with exact Run cancelled text after tool cleanup and next queued tool runs', async () => {
    const order: string[] = []
    let releaseCleanup: () => void = () => undefined
    const cleanupGate = new Promise<void>((resolve) => {
      releaseCleanup = resolve
    })
    let markStarted: () => void = () => undefined
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    let markAborted: () => void = () => undefined
    const aborted = new Promise<void>((resolve) => {
      markAborted = resolve
    })
    const tools = [
      fakeTool({
        name: 'abortable',
        execute: async (_args, ctx) => {
          order.push('first:start')
          markStarted()
          await new Promise<void>((resolve) => {
            ctx.signal.addEventListener(
              'abort',
              () => {
                order.push('first:abort')
                markAborted()
                void cleanupGate.then(() => {
                  order.push('first:cleanup-done')
                  resolve()
                })
              },
              { once: true }
            )
          })
          return { ok: true }
        }
      }),
      fakeTool({
        name: 'queued',
        execute: async () => {
          order.push('second:start')
          return { ok: true }
        }
      })
    ]
    const { server } = makeServer({ tools })
    await initialize(server)

    const first = request(server, 21, 'tools/call', { name: 'abortable', arguments: {} })
    await started
    const second = request(server, 22, 'tools/call', { name: 'queued', arguments: {} })
    await notify(server, 'notifications/cancelled', { requestId: 21 })
    await aborted

    expect(order).toEqual(['first:start', 'first:abort'])
    releaseCleanup()
    const [firstResponse, secondResponse] = await Promise.all([first, second])

    expect(order).toEqual(['first:start', 'first:abort', 'first:cleanup-done', 'second:start'])
    expect(callResult(firstResponse).isError).toBe(true)
    expect(firstText(firstResponse)).toBe('Run cancelled.')
    expect(callResult(secondResponse).isError).toBeUndefined()
    expect(JSON.parse(firstText(secondResponse))).toEqual({ ok: true })
  })
})

describe('resources', () => {
  test('lists the project tree and C64 reference resources', async () => {
    const { server } = makeServer()
    await initialize(server)
    const response = await request(server, 1, 'resources/list')

    expect(response.result).toEqual({
      resources: [
        {
          uri: 'project://tree',
          name: 'Project tree',
          mimeType: 'application/json'
        },
        {
          uri: 'docs://c64',
          name: 'C64 reference',
          mimeType: 'text/markdown'
        }
      ]
    })
  })

  test('lists the project file template', async () => {
    const { server } = makeServer()
    await initialize(server)
    const response = await request(server, 1, 'resources/templates/list')

    expect(response.result).toEqual({
      resourceTemplates: [
        {
          uriTemplate: 'project://file/{+path}',
          name: 'Project file',
          mimeType: 'text/plain'
        }
      ]
    })
  })

  test('requires the read permission for every resource operation', async () => {
    const { server } = makeServer({ permissions: new Set<ToolPermission>() })
    await initialize(server)
    const response = await request(server, 1, 'resources/list')

    expect(errorOf(response)).toEqual({
      code: -32602,
      message: 'Tool "resources" needs the read permission.'
    })
  })

  test('reads the project tree as bounded relative paths', async () => {
    writeFile('src/deep/new.asm', '; new\n')
    const { server } = makeServer({ projectDir })
    await initialize(server)
    const response = await request(server, 1, 'resources/read', {
      uri: 'project://tree'
    })
    const contents = (response.result as { contents: ResourceContent[] }).contents
    const tree = JSON.parse(contents[0].text ?? '') as { files: string[] }

    expect(contents[0]).toMatchObject({
      uri: 'project://tree',
      mimeType: 'application/json'
    })
    expect(tree.files).toContain('main.asm')
    expect(tree.files).toContain('src/deep/new.asm')
    expect(tree.files.every((file) => !file.startsWith('/'))).toBe(true)
  })

  test('refuses the tree without an open project', async () => {
    const { server } = makeServer()
    await initialize(server)
    const response = await request(server, 1, 'resources/read', {
      uri: 'project://tree'
    })

    expect(errorOf(response)).toEqual({
      code: -32602,
      message: NO_PROJECT_MESSAGE
    })
  })

  test('renders the bundled reference as markdown', async () => {
    const { server } = makeServer()
    await initialize(server)
    const response = await request(server, 1, 'resources/read', {
      uri: 'docs://c64'
    })
    const contents = (response.result as { contents: ResourceContent[] }).contents

    expect(contents[0]).toMatchObject({ uri: 'docs://c64', mimeType: 'text/markdown' })
    expect(contents[0].text).toContain('C64 memory map')
    expect(contents[0].text).toContain('zero page')
  })

  test('reads a project file through file_read confinement', async () => {
    writeFile('src/deep/hello world.asm', '; hello\n')
    const { server } = makeServer({ projectDir })
    await initialize(server)
    const response = await request(server, 1, 'resources/read', {
      uri: 'project://file/src%2Fdeep%2Fhello%20world.asm'
    })
    const contents = (response.result as { contents: ResourceContent[] }).contents

    expect(contents[0]).toEqual({
      uri: 'project://file/src%2Fdeep%2Fhello%20world.asm',
      mimeType: 'text/plain',
      text: '; hello\n'
    })
  })

  test('rejects percent-encoded traversal as outside the project', async () => {
    writeFileSync(join(root, 'secret.asm'), 'TOP SECRET\n')
    const { server } = makeServer({ projectDir })
    await initialize(server)
    const response = await request(server, 1, 'resources/read', {
      uri: 'project://file/%2e%2e/secret.asm'
    })

    expect(errorOf(response).code).toBe(-32602)
    expect(errorOf(response).message).toMatch(/outside the project/i)
    expect(JSON.stringify(response)).not.toContain('TOP SECRET')
  })

  test('rejects a percent-decoded NUL byte', async () => {
    const { server } = makeServer({ projectDir })
    await initialize(server)
    const response = await request(server, 1, 'resources/read', {
      uri: 'project://file/bad%00name.asm'
    })

    expect(errorOf(response).code).toBe(-32602)
    expect(errorOf(response).message).toMatch(/NUL/i)
  })

  test('rejects a resource file larger than 1 MiB', async () => {
    writeFileSync(join(projectDir, 'big.txt'), Buffer.alloc(MAX_FILE_BYTES + 1, 0x61))
    const { server } = makeServer({ projectDir })
    await initialize(server)
    const response = await request(server, 1, 'resources/read', {
      uri: 'project://file/big.txt'
    })

    expect(errorOf(response).code).toBe(-32602)
    expect(errorOf(response).message).toMatch(/1 MiB/)
  })

  test('reports unknown resource URIs', async () => {
    const { server } = makeServer()
    await initialize(server)
    const response = await request(server, 1, 'resources/read', {
      uri: 'project://unknown'
    })

    expect(errorOf(response)).toEqual({
      code: -32602,
      message: 'Unknown resource URI.'
    })
  })
})

interface ResourceContent {
  uri: string
  mimeType: string
  text?: string
}

interface ManualToolRow {
  name: string
  permission: ToolPermission
}

function parseManualToolRows(manual: string): ManualToolRow[] {
  const start = manual.indexOf('## 9. Tool reference')
  const end = manual.indexOf('## 10.', start)
  expect(start, 'manual §9').toBeGreaterThanOrEqual(0)
  expect(end, 'manual §10').toBeGreaterThan(start)
  const section = manual.slice(start, end)
  const permissions = new Set<ToolPermission>([
    'read',
    'write',
    'emulator-control',
    'emulator-write'
  ])
  const rows: ManualToolRow[] = []

  for (const line of section.split('\n')) {
    const match = /^\|\s*`([^`]+)`\s*\|\s*([^|]+?)\s*\|/.exec(line)
    if (!match) continue
    const permission = match[2].split(/[,(\s]/)[0] as ToolPermission
    if (!permissions.has(permission)) continue
    rows.push({ name: match[1], permission })
  }
  return rows
}

describe('documentation', () => {
  test('the manual covers all 62 tools, v2/v3/v4 flags, artifacts, timing and the text-monitor bind address', () => {
    const manualPath = existsSync(join(process.cwd(), 'docs', 'mcp-manual.md'))
      ? join(process.cwd(), 'docs', 'mcp-manual.md')
      : join(process.cwd(), 'MANUAL.md')
    const manual = readFileSync(manualPath, 'utf8')
    const registry = buildToolRegistry()

    const rows = parseManualToolRows(manual)
    expect(rows).toHaveLength(62)
    expect(new Set(rows.map((row) => row.name)).size).toBe(62)
    expect(new Map(rows.map((row) => [row.name, row.permission]))).toEqual(
      new Map(registry.map((tool) => [tool.name, tool.permission]))
    )

    for (const tool of registry) {
      expect(manual, tool.name).toContain(tool.name)
    }
    for (const flag of [
      '--agent',
      '--artifact-dir',
      '--read-only',
      '--project-write',
      '--emulator-control',
      '--full'
    ]) {
      expect(manual, flag).toContain(flag)
    }
    expect(manual).toContain('~/.cache/commodore-mcp')
    expect(manual).toContain('19,656')
    expect(manual).toContain('17,095')
    expect(manual).toContain('127.0.0.1')
    expect(manual).toContain('r pc=<addr>')
    expect(manual).toContain('Version 4.0.2 ships **62 tools**')
    expect(manual).not.toContain('45 tools')
    expect(manual).not.toContain('45-tool')
    expect(manual).not.toContain('unregistered until')
    expect(manual).not.toContain('registry wiring for the new v3')
    expect(manual).toContain('commodore-mcp --version\n# 4.0.2')
    expect(manual).toContain('Version 4.0.2 tools are tested against VICE 3.9')
    expect(manual).not.toContain('Version 2.0')
    expect(manual).toContain('equal_time')
    expect(manual).toContain('durationMs')
    expect(manual).toContain('equal_game_ticks')
    expect(manual).toContain('testing.gameTick')
    expect(manual).toContain('checkpoint-pc')
    expect(manual).toContain('checkpoint-memory-write')
    expect(manual).toContain('maxFrames')
    expect(manual).toContain('3600')
    expect(manual).toContain('9.995012')
    expect(manual).toContain('0.000642')
    expect(manual).not.toContain('not accepted yet')
  })

  test('README stays presentation-focused while the manual carries full tool, flag, artifact and text-monitor reference', () => {
    const readme = readFileSync(join(process.cwd(), 'README.md'), 'utf8')
    const manualPath = existsSync(join(process.cwd(), 'MANUAL.md'))
      ? join(process.cwd(), 'MANUAL.md')
      : join(process.cwd(), 'docs', 'mcp-manual.md')
    const manual = readFileSync(manualPath, 'utf8')

    expect(readme).toContain('Commodore MCP')
    expect(readme).toContain('Version 4.0.2 exposes 62 tools')
    expect(readme).not.toContain('Version 2.0')
    expect(readme).not.toContain('45 tools')
    expect(readme).not.toContain('45-tool')
    expect(readme).toContain('62')
    expect(readme).toContain('VICE 3.9')
    expect(readme).toContain('--agent')
    expect(readme).toMatch(/docs\/mcp-manual\.md|MANUAL\.md/)
    expect(readme).toContain('docs/assets/hero/orbit-scoop-demo.gif')
    expect(readme).toContain('Orbit Scoop')

    expect(manual).toContain('Version 4.0.2 ships **62 tools**')
    for (const name of [...V3_TOOL_NAMES, ...V4_TOOL_NAMES]) {
      expect(manual, name).toContain(name)
    }
    for (const directory of ['builds/', 'replays/', 'reports/', 'benchmarks/']) {
      expect(manual, directory).toContain(directory)
    }
    expect(manual).toContain('VICE 3.9')
    expect(manual).toContain('batch_execute')
    expect(manual).toContain('--agent')
    expect(manual).toContain('--artifact-dir')
    expect(manual).toContain('~/.cache/commodore-mcp')
    expect(manual).toContain('r pc=<addr>')
    expect(manual).toContain('entryResolved: false')
    expect(manual).toMatch(/--emulator-control[^\n]*CPU profiling/)
  })
})

describe('dispose', () => {
  test('aborts in-flight calls, waits for them and disposes the session once', async () => {
    let markStarted: () => void = () => undefined
    let sawAbort = false
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    const tools = [
      fakeTool({
        name: 'wait',
        execute: async (_args, ctx) => {
          markStarted()
          await new Promise<void>((resolve) => {
            ctx.signal.addEventListener(
              'abort',
              () => {
                sawAbort = true
                resolve()
              },
              { once: true }
            )
          })
          return { ok: true }
        }
      })
    ]
    const { server, viceCalls } = makeServer({ tools })
    await initialize(server)

    const call = request(server, 1, 'tools/call', { name: 'wait', arguments: {} })
    await started
    await server.dispose()

    const response = await call
    expect(sawAbort).toBe(true)
    expect(callResult(response).isError).toBe(true)
    expect(firstText(response)).toBe('Run cancelled.')
    expect(viceCalls.stop).toBe(1)

    await server.dispose()
    expect(viceCalls.stop).toBe(1)
  })

  test('dispose aborts in-flight tools awaits queue and disposes session', async () => {
    const events: string[] = []
    let releaseCleanup: () => void = () => undefined
    const cleanupGate = new Promise<void>((resolve) => {
      releaseCleanup = resolve
    })
    let markStarted: () => void = () => undefined
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    let markAborted: () => void = () => undefined
    const aborted = new Promise<void>((resolve) => {
      markAborted = resolve
    })
    const tools = [
      fakeTool({
        name: 'inflight',
        execute: async (_args, ctx) => {
          events.push('inflight:start')
          markStarted()
          await new Promise<void>((resolve) => {
            ctx.signal.addEventListener(
              'abort',
              () => {
                events.push('inflight:abort')
                markAborted()
                void cleanupGate.then(() => {
                  events.push('inflight:cleanup-done')
                  resolve()
                })
              },
              { once: true }
            )
          })
          return { ok: true }
        }
      }),
      fakeTool({
        name: 'queued',
        execute: async () => {
          events.push('queued:start')
          return { ok: true }
        }
      })
    ]
    const vice = {
      state: 'idle' as ViceSessionState,
      async stop(): Promise<void> {
        events.push('session:dispose')
      }
    } as unknown as ViceSession
    const session = new McpSession({
      projectDir,
      headless: true,
      permissions: READ_ONLY,
      artifactDir: join(root, 'artifacts'),
      vice
    })
    const server = new McpServer({ session, tools, version: SERVER_VERSION })
    await initialize(server)

    const first = request(server, 31, 'tools/call', { name: 'inflight', arguments: {} })
    await started
    const second = request(server, 32, 'tools/call', { name: 'queued', arguments: {} })
    const disposing = server.dispose()
    await aborted

    expect(events).toEqual(['inflight:start', 'inflight:abort'])
    releaseCleanup()
    await disposing
    const [firstResponse, secondResponse] = await Promise.all([first, second])

    expect(events).toEqual([
      'inflight:start',
      'inflight:abort',
      'inflight:cleanup-done',
      'session:dispose'
    ])
    expect(callResult(firstResponse).isError).toBe(true)
    expect(firstText(firstResponse)).toBe('Run cancelled.')
    expect(callResult(secondResponse).isError).toBe(true)
    expect(firstText(secondResponse)).toBe('Run cancelled.')
    await server.dispose()
    expect(events.filter((event) => event === 'session:dispose')).toHaveLength(1)
  })
})
