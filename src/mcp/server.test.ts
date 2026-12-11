// SPDX-License-Identifier: GPL-3.0-or-later
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import type { ToolPermission } from '../core/shared/ai'
import type { ProjectConfig, ViceSessionState } from '../core/shared/types'
import { setActiveProjectDir } from '../core/main/project/manager'
import type { ViceSession } from '../core/main/vice/session'
import { NO_PROJECT_MESSAGE, McpSession } from './session'
import { SERVER_NAME, McpServer } from './server'
import { docsTools } from './tools/docs'
import { MAX_FILE_BYTES, fileTools } from './tools/file'
import { projectTools } from './tools/project'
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
  'Tool "file_write" needs the write permission. Start the server with --project-write.'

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
    vice: fake.vice
  })
  const tools = options.tools ?? [...projectTools(), ...fileTools(), ...docsTools()]
  const server = new McpServer({ session, tools, version: SERVER_VERSION })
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
    expect(response.result).toMatchObject({
      protocolVersion: '2024-11-05',
      capabilities: {
        tools: { listChanged: false },
        resources: { subscribe: false, listChanged: false }
      },
      serverInfo: { name: SERVER_NAME, version: SERVER_VERSION }
    })
    const result = response.result as { instructions?: unknown }
    expect(typeof result.instructions).toBe('string')
    expect(server.initialized).toBe(true)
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

  test('maps each permission to its CLI flag', async () => {
    const tools = [
      fakeTool({ name: 'control', permission: 'emulator-control' }),
      fakeTool({ name: 'memwrite', permission: 'emulator-write' })
    ]
    const { server } = makeServer({ tools })
    await initialize(server)

    const control = await request(server, 1, 'tools/call', {
      name: 'control',
      arguments: {}
    })
    expect(firstText(control)).toBe(
      'Tool "control" needs the emulator-control permission. Start the server with --emulator-control.'
    )

    const memory = await request(server, 2, 'tools/call', {
      name: 'memwrite',
      arguments: {}
    })
    expect(firstText(memory)).toBe(
      'Tool "memwrite" needs the emulator-write permission. Start the server with --full.'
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
})
