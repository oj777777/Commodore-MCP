// SPDX-License-Identifier: GPL-3.0-or-later
import type { ToolPermission } from '../../core/shared/ai'
import type { McpSession } from '../session'

/** One inline image returned through the MCP result seam. */
export interface McpImage {
  data: string
  mimeType: string
}

/** Fields a tool may attach to its result to return one or more inline images. */
export interface ImageResult {
  __mcpImage?: McpImage
  __mcpImages?: McpImage[]
}

/** Everything a tool needs to reach the open project, the emulator and other tools. */
export interface McpToolContext {
  session: McpSession
  signal: AbortSignal
  tools: ReadonlyMap<string, McpToolDef>
}

/**
 * One MCP tool. `parameters` is the JSON schema advertised through `tools/list`;
 * `parse` (zod) MUST run before `execute` so the handler only ever sees
 * validated arguments. Handlers throw one actionable sentence on failure and
 * the server turns that throw into `isError: true`.
 */
export interface McpToolDef<A = unknown> {
  name: string
  description: string
  parameters: Record<string, unknown>
  permission: ToolPermission
  /**
   * Optional pure permission derivation from raw arguments, checked before
   * `parse` so dynamic permissions win over schema errors. Must not throw.
   */
  preParsePermission?: (args: unknown) => ToolPermission | undefined
  parse: (args: unknown) => A
  execute: (args: A, ctx: McpToolContext) => Promise<unknown>
}
