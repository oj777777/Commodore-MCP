// SPDX-License-Identifier: GPL-3.0-or-later
import { REFERENCE_SECTIONS } from '../core/main/ai/docs/reference'
import { collectProjectFiles } from '../core/main/project/files'
import type { ToolPermission } from '../core/shared/ai'
import {
  RPC_ERRORS,
  encodeMessage,
  errorResponse,
  isNotification,
  isRequest,
  negotiateVersion
} from './protocol'
import type { JsonRpcId, JsonRpcNotification, JsonRpcRequest } from './protocol'
import { NO_PROJECT_MESSAGE } from './session'
import type { McpSession } from './session'
import type { McpImage, McpToolContext, McpToolDef } from './tools/types'

export const SERVER_NAME = 'commodore-mcp'
export const MAX_INLINE_IMAGES = 8

const INSTRUCTIONS =
  'Build, run and debug Commodore 64, C128, VIC-20, PET and Plus4 projects with Commodore MCP.'
const UNKNOWN_RESOURCE_MESSAGE = 'Unknown resource URI.'
const NUL_PATH_MESSAGE = 'The resource path contains a NUL byte.'
const CANCELLED_MESSAGE = 'Run cancelled.'
const TOO_MANY_IMAGES_MESSAGE = `A tool can return at most ${MAX_INLINE_IMAGES} inline images.`
const BOTH_IMAGE_SEAMS_MESSAGE = 'A tool must return __mcpImage or __mcpImages, not both.'
const IMAGES_NOT_ARRAY_MESSAGE = 'A tool must return __mcpImages as an array.'
const INVALID_IMAGE_MESSAGE =
  'A tool returned an invalid __mcpImages entry: expected { data: string, mimeType: string }.'
const IMAGE_SEAM_KEYS = new Set(['__mcpImage', '__mcpImages'])

const RESOURCE_LIST = [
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
] as const

const RESOURCE_TEMPLATES = [
  {
    uriTemplate: 'project://file/{+path}',
    name: 'Project file',
    mimeType: 'text/plain'
  }
] as const

const PERMISSION_FLAGS: Partial<Record<ToolPermission, string>> = {
  write: '--project-write',
  'emulator-control': '--emulator-control or --agent',
  'emulator-write': '--full or --agent'
}

export interface McpServerOptions {
  session: McpSession
  tools: McpToolDef[]
  version: string
}

interface TextContent {
  type: 'text'
  text: string
}

interface ImageContent {
  type: 'image'
  data: string
  mimeType: string
}

interface ToolResultEnvelope {
  content: (TextContent | ImageContent)[]
  isError?: true
}

interface ResourceContent {
  uri: string
  mimeType: string
  text: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Ids are echoed with their exact JSON type, so 7 and "7" are different calls. */
function requestKey(id: JsonRpcId): string {
  return `${typeof id}:${id}`
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) return error.message
  const text = String(error)
  return text.length > 0 ? text : 'The tool failed.'
}

function permissionMessage(name: string, permission: ToolPermission): string {
  const base = `Tool "${name}" needs the ${permission} permission`
  const flag = PERMISSION_FLAGS[permission]
  return flag ? `${base}; start the server with ${flag}.` : `${base}.`
}

function errorContent(message: string): ToolResultEnvelope {
  return { content: [{ type: 'text', text: message }], isError: true }
}

function successContent(value: unknown): ToolResultEnvelope {
  const images = imagesFrom(value)
  const text = stringifyResult(value)
  const textBlock: TextContent = { type: 'text', text: text === undefined ? 'null' : text }
  if (!images) return { content: [textBlock] }
  return {
    content: [...images.map((image): ImageContent => ({ type: 'image', ...image })), textBlock]
  }
}

function asImage(value: unknown): McpImage | null {
  if (!isRecord(value) || typeof value.data !== 'string' || typeof value.mimeType !== 'string') {
    return null
  }
  return { data: value.data, mimeType: value.mimeType }
}

/**
 * Recognise the screenshot seams. `__mcpImages` wins when present and non-empty,
 * while a legacy `__mcpImage` keeps returning exactly one block. An empty
 * `__mcpImages` array is treated as absent so the legacy seam still works.
 */
function imagesFrom(value: unknown): McpImage[] | null {
  if (!isRecord(value)) return null

  const multiple = value.__mcpImages
  if (multiple !== undefined && !Array.isArray(multiple)) {
    throw new Error(IMAGES_NOT_ARRAY_MESSAGE)
  }

  const entries = Array.isArray(multiple) ? multiple : []
  if (entries.length > 0) {
    if (value.__mcpImage !== undefined) throw new Error(BOTH_IMAGE_SEAMS_MESSAGE)
    // Validate every entry before applying the cap: a malformed ninth entry
    // must report the malformed entry rather than the image count.
    const images = entries.map((entry): McpImage => {
      const image = asImage(entry)
      if (!image) throw new Error(INVALID_IMAGE_MESSAGE)
      return image
    })
    if (images.length > MAX_INLINE_IMAGES) throw new Error(TOO_MANY_IMAGES_MESSAGE)
    return images
  }

  const single = asImage(value.__mcpImage)
  return single ? [single] : null
}

/**
 * Serialise the result while dropping every image seam, at any depth. Using a
 * replacer keeps `Date`, `Buffer` and other `toJSON` behaviour intact instead of
 * rebuilding objects by hand.
 */
function stringifyResult(value: unknown): string | undefined {
  return JSON.stringify(value, (key, entry) => (IMAGE_SEAM_KEYS.has(key) ? undefined : entry))
}

function resultReply(id: JsonRpcId, result: unknown): string[] {
  return [encodeMessage({ jsonrpc: '2.0', id, result })]
}

function errorReply(id: JsonRpcId | null, code: number, message: string): string[] {
  return [encodeMessage(errorResponse(id, code, message))]
}

/**
 * The stdio MCP server's protocol state: lifecycle, tool dispatch, resources,
 * cancellation and orderly shutdown. Transport framing lives in `main.ts`; the
 * class is fed one decoded line at a time and returns encoded replies.
 */
export class McpServer {
  private readonly session: McpSession
  private readonly tools: McpToolDef[]
  private readonly toolMap: ReadonlyMap<string, McpToolDef>
  private readonly version: string
  private initializedValue = false
  private shuttingDownValue = false
  private readonly inflight = new Map<string, AbortController>()
  private chain: Promise<void> = Promise.resolve()
  private disposePromise: Promise<void> | null = null

  constructor(options: McpServerOptions) {
    this.session = options.session
    this.tools = options.tools
    this.toolMap = new Map(this.tools.map((tool) => [tool.name, tool]))
    this.version = options.version
  }

  get initialized(): boolean {
    return this.initializedValue
  }

  get shuttingDown(): boolean {
    return this.shuttingDownValue
  }

  /** Decode one line; malformed input becomes -32700 and never throws. */
  async handleLine(line: string): Promise<string[] | null> {
    let message: unknown
    try {
      message = JSON.parse(line)
    } catch {
      return errorReply(null, RPC_ERRORS.parse, 'Invalid JSON.')
    }

    try {
      return await this.handleMessage(message)
    } catch {
      return errorReply(null, RPC_ERRORS.internal, 'Internal error.')
    }
  }

  async handleMessage(message: unknown): Promise<string[] | null> {
    if (Array.isArray(message)) {
      return errorReply(null, RPC_ERRORS.invalidRequest, 'Batch requests are not supported.')
    }
    if (!isRecord(message)) {
      return errorReply(null, RPC_ERRORS.invalidRequest, 'Invalid request.')
    }

    if (isNotification(message)) return this.handleNotification(message)
    if (isRequest(message)) return this.handleRequest(message)

    // A JSON-RPC response object is for a peer's request; this server never
    // sends requests, so it is ignored rather than treated as an invalid call.
    if (
      (typeof message.id === 'string' || typeof message.id === 'number') &&
      ('result' in message || 'error' in message)
    ) {
      return null
    }

    return errorReply(null, RPC_ERRORS.invalidRequest, 'Invalid request.')
  }

  /**
   * Abort every in-flight call, let the serialised queue drain, then dispose the
   * project/emulator session. Repeated calls share the same promise.
   */
  async dispose(): Promise<void> {
    if (!this.disposePromise) {
      this.disposePromise = this.disposeOnce()
    }
    return this.disposePromise
  }

  private async disposeOnce(): Promise<void> {
    for (const controller of this.inflight.values()) controller.abort()
    await this.chain
    await this.session.dispose()
  }

  private async handleNotification(notification: JsonRpcNotification): Promise<string[] | null> {
    if (notification.method === 'notifications/cancelled') {
      this.cancel(notification.params)
    }
    // `notifications/initialized`, `exit` and unknown notifications get no reply.
    return null
  }

  private cancel(params: unknown): void {
    if (!isRecord(params)) return
    const requestId = params.requestId
    if (typeof requestId !== 'string' && typeof requestId !== 'number') return
    this.inflight.get(requestKey(requestId))?.abort()
  }

  private async handleRequest(request: JsonRpcRequest): Promise<string[] | null> {
    if (this.shuttingDownValue) {
      return errorReply(request.id, RPC_ERRORS.invalidRequest, 'Server is shutting down.')
    }

    if (request.method === 'ping') return resultReply(request.id, {})
    if (request.method === 'initialize') return await this.initializeRequest(request)

    if (!this.initializedValue) {
      return errorReply(request.id, RPC_ERRORS.invalidRequest, 'Server not initialized.')
    }

    switch (request.method) {
      case 'shutdown':
        this.shuttingDownValue = true
        return resultReply(request.id, {})
      case 'tools/list':
        return resultReply(request.id, this.listTools())
      case 'tools/call':
        return this.callToolRequest(request)
      case 'resources/list':
        return this.resourcesListRequest(request)
      case 'resources/templates/list':
        return this.resourcesTemplatesRequest(request)
      case 'resources/read':
        return this.resourcesReadRequest(request)
      default:
        return errorReply(
          request.id,
          RPC_ERRORS.methodNotFound,
          `Unknown method: ${request.method}`
        )
    }
  }

  private async initializeRequest(request: JsonRpcRequest): Promise<string[] | null> {
    const params = isRecord(request.params) ? request.params : {}
    const negotiated = negotiateVersion(params.protocolVersion)
    if (!negotiated.ok) {
      return errorReply(request.id, RPC_ERRORS.invalidParams, negotiated.message)
    }

    await this.session.waitForStartupCleanup()
    this.initializedValue = true
    return resultReply(request.id, {
      protocolVersion: negotiated.version,
      capabilities: {
        tools: { listChanged: false },
        resources: { subscribe: false, listChanged: false }
      },
      serverInfo: { name: SERVER_NAME, version: this.version },
      instructions: INSTRUCTIONS
    })
  }

  private listTools(): { tools: { name: string; description: string; inputSchema: unknown }[] } {
    const tools = this.tools
      .filter((tool) => this.session.allows(tool.permission))
      .map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: structuredClone(tool.parameters)
      }))
    return { tools }
  }

  private async callToolRequest(request: JsonRpcRequest): Promise<string[] | null> {
    const params = isRecord(request.params) ? request.params : {}
    const name = typeof params.name === 'string' ? params.name : null
    if (name === null) {
      return errorReply(request.id, RPC_ERRORS.invalidParams, 'tools/call requires a tool name.')
    }

    const tool = this.tools.find((candidate) => candidate.name === name)
    if (!tool) {
      return errorReply(request.id, RPC_ERRORS.invalidParams, `Unknown tool: ${name}`)
    }

    // Permission is decided before arguments are inspected: a tool the launch
    // profile does not allow must report the permission, not a parse error.
    if (!this.session.allows(tool.permission)) {
      return resultReply(request.id, errorContent(permissionMessage(tool.name, tool.permission)))
    }
    const dynamicPermission = tool.preParsePermission?.(params.arguments)
    if (dynamicPermission !== undefined && !this.session.allows(dynamicPermission)) {
      return resultReply(
        request.id,
        errorContent(permissionMessage(tool.name, dynamicPermission))
      )
    }

    let args: unknown
    try {
      args = tool.parse(params.arguments)
    } catch (error) {
      return errorReply(request.id, RPC_ERRORS.invalidParams, errorMessage(error))
    }

    const key = requestKey(request.id)
    const controller = new AbortController()
    this.inflight.set(key, controller)
    try {
      const result = await this.enqueue(async () => {
        if (controller.signal.aborted) return errorContent(CANCELLED_MESSAGE)

        const context: McpToolContext = {
          session: this.session,
          signal: controller.signal,
          tools: this.toolMap
        }
        try {
          const value = await tool.execute(args, context)
          if (controller.signal.aborted) return errorContent(CANCELLED_MESSAGE)
          if (typeof this.session.recordToolResult === 'function') {
            this.session.recordToolResult(tool.name, args, value)
          }
          return successContent(value)
        } catch (error) {
          if (controller.signal.aborted) return errorContent(CANCELLED_MESSAGE)
          const message = errorMessage(error)
          if (typeof this.session.recordToolError === 'function') {
            this.session.recordToolError(tool.name, args, message)
          }
          return errorContent(message)
        }
      })
      return resultReply(request.id, result)
    } finally {
      this.inflight.delete(key)
    }
  }

  /** One promise chain serialises every tool call; rejections never break it. */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = this.chain.then(task, task)
    this.chain = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }

  private resourcesListRequest(request: JsonRpcRequest): string[] | null {
    if (!this.session.allows('read')) {
      return errorReply(
        request.id,
        RPC_ERRORS.invalidParams,
        permissionMessage('resources', 'read')
      )
    }
    return resultReply(request.id, { resources: RESOURCE_LIST })
  }

  private resourcesTemplatesRequest(request: JsonRpcRequest): string[] | null {
    if (!this.session.allows('read')) {
      return errorReply(
        request.id,
        RPC_ERRORS.invalidParams,
        permissionMessage('resources', 'read')
      )
    }
    return resultReply(request.id, { resourceTemplates: RESOURCE_TEMPLATES })
  }

  private async resourcesReadRequest(request: JsonRpcRequest): Promise<string[] | null> {
    if (!this.session.allows('read')) {
      return errorReply(
        request.id,
        RPC_ERRORS.invalidParams,
        permissionMessage('resources', 'read')
      )
    }

    const params = isRecord(request.params) ? request.params : {}
    const uri = typeof params.uri === 'string' ? params.uri : ''
    try {
      const contents = await this.readResourceContents(uri)
      return resultReply(request.id, { contents })
    } catch (error) {
      return errorReply(request.id, RPC_ERRORS.invalidParams, errorMessage(error))
    }
  }

  private async readResourceContents(uri: string): Promise<ResourceContent[]> {
    if (uri === 'project://tree') {
      const projectDir = this.session.projectDir
      if (!projectDir) throw new Error(NO_PROJECT_MESSAGE)
      const files = await collectProjectFiles(projectDir)
      return [{ uri, mimeType: 'application/json', text: JSON.stringify({ files }) }]
    }

    if (uri.startsWith('project://file/')) {
      return [await this.readProjectFileResource(uri)]
    }

    if (uri === 'docs://c64') {
      const text = REFERENCE_SECTIONS.map(
        (section) => `## ${section.title}\n\n${section.text}`
      ).join('\n\n')
      return [{ uri, mimeType: 'text/markdown', text }]
    }

    throw new Error(UNKNOWN_RESOURCE_MESSAGE)
  }

  private async readProjectFileResource(uri: string): Promise<ResourceContent> {
    const encoded = uri.slice('project://file/'.length)
    let path: string
    try {
      // Decode exactly once: encoded traversal is caught by file_read's
      // confinement rather than by a second decode round.
      path = decodeURIComponent(encoded)
    } catch {
      throw new Error(UNKNOWN_RESOURCE_MESSAGE)
    }
    if (path.includes('\0')) throw new Error(NUL_PATH_MESSAGE)

    const tool = this.tools.find((candidate) => candidate.name === 'file_read')
    if (!tool) throw new Error('The file_read tool is not available.')

    // Reuse file_read (parse + execute) so confinement, the binary check and
    // the 1 MiB cap have one implementation.
    const args = tool.parse({ path })
    const result = await tool.execute(args, {
      session: this.session,
      signal: new AbortController().signal,
      tools: this.toolMap
    })
    if (!isRecord(result) || typeof result.content !== 'string') {
      throw new Error('The file_read tool returned no content.')
    }
    return { uri, mimeType: 'text/plain', text: result.content }
  }
}
