// SPDX-License-Identifier: GPL-3.0-or-later
import type { ToolPermission } from '../../core/shared/ai'
import type { McpSession } from '../session'

/** Everything a tool needs to reach the open project and the emulator. */
export interface McpToolContext {
  session: McpSession
  signal: AbortSignal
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
  parse: (args: unknown) => A
  execute: (args: A, ctx: McpToolContext) => Promise<unknown>
}
