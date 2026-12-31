// SPDX-License-Identifier: GPL-3.0-or-later
import type { McpImage, McpToolContext, McpToolDef } from '../../../mcp/tools/types'
import type { ToolPermission } from '../../shared/ai'

/**
 * The only 28 tools a batch may call: the existing 26 v2 read/debug helpers
 * plus memory_checksum and memory_compare. Lifecycle, project, build, audio,
 * artifact and every v3/v4 control or analysis tool (including gameplay_test
 * and test_report) stay out.
 */
export const BATCH_ALLOWLIST: ReadonlySet<string> = new Set([
  'cycle_count',
  'frame_advance',
  'screenshot_sequence',
  'memory_watchpoint',
  'cpu_profile',
  'snapshot_save',
  'snapshot_load',
  'screen_diff',
  'symbol_lookup',
  'raster_breakpoint',
  'vic_state',
  'sid_state',
  'memory_map',
  'execution_trace',
  'sprite_viewer',
  'charset_viewer',
  'collision_state',
  'wait_for_condition',
  'assert_memory',
  'capture_region',
  'joystick_input',
  'project_analyze',
  'memory_checksum',
  'memory_compare',
  'memory_read',
  'memory_write',
  'disassemble',
  'registers'
])

export const BATCH_MAX_STEPS = 64
export const BATCH_MAX_IMAGES = 4

export interface BatchStep {
  tool: string
  arguments?: unknown
}

export interface BatchResult {
  steps: Array<{ tool: string; ok: boolean; result?: unknown; error?: string }>
  summary: { ok: number; failed: number }
  /** Inline images collected from executed steps, capped at four. */
  __mcpImages?: McpImage[]
  /** True when the four-image cap dropped one or more images. */
  imagesOmitted?: boolean
  /** Non-fatal notes such as dropped or malformed inline images. */
  warnings?: string[]
}

export interface BatchOptions {
  steps: readonly BatchStep[]
  continueOnError?: boolean
}

const PERMISSION_FLAGS: Partial<Record<ToolPermission, string>> = {
  'emulator-control': '--emulator-control or --agent',
  'emulator-write': '--full or --agent',
  write: '--project-write'
}

/**
 * Batch steps run the registered tool parser/executor, so the wait engine,
 * edge/gate/retry validation and shared deadline are identical to a direct
 * call. Keep the wait step's dynamic emulator-control check explicit even if a
 * custom tool map advertises a weaker permission.
 */
const BATCH_STEP_PERMISSION_OVERRIDES: Readonly<Partial<Record<string, ToolPermission>>> = {
  wait_for_condition: 'emulator-control'
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) return error.message
  const text = String(error)
  return text.length > 0 ? text : 'the tool failed'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asImage(value: unknown): McpImage | null {
  if (!isRecord(value) || typeof value.data !== 'string' || typeof value.mimeType !== 'string') {
    return null
  }
  return { data: value.data, mimeType: value.mimeType }
}

interface ImageScan {
  result: unknown
  images: McpImage[]
  malformed: number
}

/**
 * Copy a step result through JSON while dropping every image seam, including
 * nested ones, and collecting the images in traversal order. JSON round-tripping
 * keeps Buffer/Date `toJSON` shapes intact and guarantees the nested result is
 * serialisable before it is added to the batch.
 */
function stripImageSeams(value: unknown): ImageScan {
  const images: McpImage[] = []
  let malformed = 0

  const collect = (entries: readonly unknown[]): void => {
    for (const entry of entries) {
      const image = asImage(entry)
      if (image) images.push(image)
      else if (entry !== undefined) malformed += 1
    }
  }

  const text = JSON.stringify(value, (key, entry) => {
    if (key === '__mcpImage') {
      collect([entry])
      return undefined
    }
    if (key === '__mcpImages') {
      if (Array.isArray(entry)) collect(entry)
      else if (entry !== undefined) malformed += 1
      return undefined
    }
    return entry
  })

  return {
    result: text === undefined ? undefined : (JSON.parse(text) as unknown),
    images,
    malformed
  }
}

function permissionFailure(index: number, tool: string, permission: ToolPermission): string {
  const flag = PERMISSION_FLAGS[permission]
  const enabling = flag
    ? `start the server with ${flag}.`
    : 'this launch profile does not allow it.'
  return `Step ${index} (${tool}) needs the ${permission} permission; ${enabling}`
}

/**
 * Run allowlisted tools sequentially through the shared registry. Each step is
 * re-parsed and re-authorised against the live session, and every failure is
 * reported on that step rather than throwing the whole batch away.
 */
export async function executeBatch(
  options: BatchOptions,
  ctx: McpToolContext
): Promise<BatchResult> {
  if (options.steps.length < 1 || options.steps.length > BATCH_MAX_STEPS) {
    throw new Error(`batch_execute accepts 1 to ${BATCH_MAX_STEPS} steps.`)
  }

  const steps: BatchResult['steps'] = []
  const images: McpImage[] = []
  const warnings: string[] = []
  let ok = 0
  let failed = 0
  let dropped = 0
  let malformed = 0

  const fail = (tool: string, error: string): void => {
    failed += 1
    steps.push({ tool, ok: false, error })
  }

  for (const [offset, step] of options.steps.entries()) {
    const index = offset + 1
    const name = isRecord(step) && typeof step.tool === 'string' ? step.tool : ''

    if (name.length === 0) {
      fail('(malformed)', `Step ${index} has no tool name; provide an allowlisted tool name.`)
      if (!options.continueOnError) break
      continue
    }

    if (ctx.signal.aborted) {
      fail(name, `Step ${index} (${name}) was not run because batch_execute was cancelled.`)
      break
    }

    if (name === 'batch_execute') {
      fail(name, `Step ${index} (batch_execute) cannot call batch_execute recursively.`)
      if (!options.continueOnError) break
      continue
    }

    if (!BATCH_ALLOWLIST.has(name)) {
      fail(
        name,
        `Step ${index} (${name}) is not allowed in batch_execute; only allowlisted read and debug tools may run.`
      )
      if (!options.continueOnError) break
      continue
    }

    const target: McpToolDef | undefined = ctx.tools.get(name)
    if (!target) {
      fail(name, `Step ${index} (${name}) is not available in this server.`)
      if (!options.continueOnError) break
      continue
    }

    const requiredPermission = BATCH_STEP_PERMISSION_OVERRIDES[name] ?? target.permission
    if (!ctx.session.allows(requiredPermission)) {
      fail(name, permissionFailure(index, name, requiredPermission))
      if (!options.continueOnError) break
      continue
    }

    let parsed: unknown
    try {
      parsed = target.parse(step.arguments ?? {})
    } catch (error) {
      fail(name, `Step ${index} (${name}) rejected its arguments: ${errorMessage(error)}`)
      if (!options.continueOnError) break
      continue
    }

    let value: unknown
    try {
      value = await target.execute(parsed, ctx)
    } catch (error) {
      fail(name, `Step ${index} (${name}) failed: ${errorMessage(error)}`)
      if (!options.continueOnError) break
      continue
    }

    let scan: ImageScan
    try {
      scan = stripImageSeams(value)
    } catch (error) {
      fail(
        name,
        `Step ${index} (${name}) returned a result that is not JSON-serialisable: ${errorMessage(error)}`
      )
      if (!options.continueOnError) break
      continue
    }

    ok += 1
    steps.push({ tool: name, ok: true, result: scan.result })
    malformed += scan.malformed
    for (const image of scan.images) {
      if (images.length < BATCH_MAX_IMAGES) images.push(image)
      else dropped += 1
    }
  }

  if (dropped > 0) {
    warnings.push(
      `batch_execute received ${images.length + dropped} inline images; only the first ${BATCH_MAX_IMAGES} are included.`
    )
  }
  if (malformed > 0) {
    const noun = malformed === 1 ? 'entry' : 'entries'
    warnings.push(`batch_execute omitted ${malformed} malformed inline image ${noun}.`)
  }

  const result: BatchResult = { steps, summary: { ok, failed } }
  if (images.length > 0) result.__mcpImages = images
  if (dropped > 0) result.imagesOmitted = true
  if (warnings.length > 0) result.warnings = warnings
  return result
}
