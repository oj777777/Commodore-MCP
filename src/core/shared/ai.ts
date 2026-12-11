// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod'

export type PermissionMode = 'chat' | 'read' | 'write' | 'full'
/** Modes the supervised agent may run in; `chat` is chat-only. */
export type AgentMode = Exclude<PermissionMode, 'chat'>
export type ModelChoice = 'flash' | 'pro' | 'auto'
export type ToolPermission = 'read' | 'write' | 'emulator-control' | 'emulator-write'

export interface AiStatus {
  hasKey: boolean
  keyPersisted: boolean
  maskedKey: string | null
  model: ModelChoice
  baseUrl: string
  /** Custom chat model id for an OpenAI-compatible provider, if configured. */
  chatModel?: string | null
  /** Custom agent model id for an OpenAI-compatible provider, if configured. */
  agentModel?: string | null
}
export interface ChatDeltaEvent {
  requestId: string
  text: string
}
export interface ChatDoneEvent {
  requestId: string
}
export interface ChatErrorEvent {
  requestId: string
  message: string
}
export interface AgentActivity {
  id: string
  ts: number
  kind: 'assistant' | 'tool' | 'error' | 'denied'
  tool?: string
  summary: string
  status: 'ok' | 'error' | 'denied' | 'running'
}
export interface AgentConfirmRequest {
  id: string
  tool: string
  summary: string
  permission: ToolPermission
}
export interface AgentDoneEvent {
  requestId: string
  aborted: boolean
  steps: number
}
/** Sent when a pending confirmation timed out and the dialog must close. */
export interface AgentConfirmCancelEvent {
  id: string
}

/**
 * Model ids understood by the default endpoint (https://api.deepseek.com).
 * DeepSeek exposes `deepseek-chat` and `deepseek-reasoner`; the reasoner does
 * not support tool calls, so the agent keeps using the chat model. Gateways
 * with their own ids set a chat/agent model in Settings.
 */
export const MODEL_IDS = { flash: 'deepseek-chat', pro: 'deepseek-chat' } as const

export function resolveModel(choice: ModelChoice, toolsEnabled: boolean): string {
  const env = typeof process !== 'undefined' && process.env ? process.env : {}
  if (choice === 'flash') {
    return env.COMMODORE_STUDIO_MODEL_FLASH || MODEL_IDS.flash
  }
  if (choice === 'pro') {
    return env.COMMODORE_STUDIO_MODEL_PRO || MODEL_IDS.pro
  }
  return toolsEnabled
    ? env.COMMODORE_STUDIO_MODEL_PRO || MODEL_IDS.pro
    : env.COMMODORE_STUDIO_MODEL_FLASH || MODEL_IDS.flash
}

/** Provider model overrides; empty values keep the built-in DeepSeek ids. */
export interface ProviderModels {
  chatModel?: string | null
  agentModel?: string | null
}

/**
 * The model id sent to the provider: an explicit per-role override wins over
 * the built-in DeepSeek mapping, so any OpenAI-compatible endpoint can be used.
 */
export function resolveProviderModel(
  choice: ModelChoice,
  toolsEnabled: boolean,
  models: ProviderModels = {}
): string {
  const override = toolsEnabled ? models.agentModel : models.chatModel
  const trimmed = typeof override === 'string' ? override.trim() : ''
  return trimmed.length > 0 ? trimmed : resolveModel(choice, toolsEnabled)
}

export const aiSchemas = {
  permissionMode: z.enum(['chat', 'read', 'write', 'full']),
  modelChoice: z.enum(['flash', 'pro', 'auto']),
  chatSend: z.object({
    message: z.string().min(1).max(20000),
    // Optional project-relative (or absolute-inside-project) path; main reads
    // it with the project-confined reader and silently ignores dirty files.
    activeFilePath: z.string().min(1).max(4096).optional()
  }),
  agentRun: z.object({
    message: z.string().min(1).max(20000),
    mode: z.enum(['read', 'write', 'full'])
  }),
  confirmResponse: z.object({ id: z.string(), allow: z.boolean() }),
  // Keys are pasted by users, so surrounding whitespace is trimmed before the
  // length check; the trimmed value is what main stores.
  setKey: z.object({ key: z.string().trim().min(8).max(400) }),
  setModel: z.object({ model: z.enum(['flash', 'pro', 'auto']) }),
  provider: z.object({
    baseUrl: z.string().trim().min(1).max(2048),
    chatModel: z.string().trim().max(200).optional(),
    agentModel: z.string().trim().max(200).optional()
  })
}
