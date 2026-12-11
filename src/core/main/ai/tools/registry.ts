// SPDX-License-Identifier: GPL-3.0-or-later
import type { PermissionMode, ToolPermission } from '../../../shared/ai'
import type { ProjectConfig } from '../../../shared/types'
import type { ViceSession } from '../../vice/session'

export interface ToolContext {
  projectDir: string
  config: ProjectConfig
  session: ViceSession
}

export interface ToolDef<A = unknown> {
  name: string
  description: string
  /** JSON schema advertised to the model. */
  parameters: Record<string, unknown>
  permission: ToolPermission
  /** Validate raw model arguments (zod); throws on bad input. */
  parse: (args: unknown) => A
  /**
   * Run with validated arguments. `parse` MUST be called before `execute`;
   * raw model arguments are not trusted and must never reach this handler.
   */
  execute: (args: A, ctx: ToolContext) => Promise<unknown>
}

export interface OpenAiTool {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

// Permission classes each mode may use. 'chat' gets no tools at all.
const ALLOWED: Record<PermissionMode, readonly ToolPermission[]> = {
  chat: [],
  read: ['read'],
  write: ['read', 'write'],
  full: ['read', 'write', 'emulator-control', 'emulator-write']
}

export function isAllowed(mode: PermissionMode, permission: ToolPermission): boolean {
  return ALLOWED[mode].includes(permission)
}

export class ToolRegistry {
  private readonly tools: ToolDef[]

  constructor(tools: ToolDef[]) {
    this.tools = [...tools]
  }

  list(): ToolDef[] {
    return [...this.tools]
  }

  get(name: string): ToolDef | undefined {
    return this.tools.find((tool) => tool.name === name)
  }

  toOpenAiTools(): OpenAiTool[] {
    return this.tools.map((tool) => ({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description,
        // Clone the schema so a caller mutating the advertised tool list cannot
        // weaken validation or otherwise change registry state.
        parameters: structuredClone(tool.parameters)
      }
    }))
  }
}
