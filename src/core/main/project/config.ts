// SPDX-License-Identifier: GPL-3.0-or-later
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  parseActiveFrameBudgetConfigBlock,
  parseFrameBudgetMarker,
  projectConfigSchema,
  type ActiveBudgetSpec,
  type ActiveSubsystemSpec,
  type FrameBudgetMarker,
  type ProjectConfig
} from '../../shared/types'
import { ProjectError } from './manager'

export const CONFIG_FILE_NAME = 'commodore-studio.json'

export interface FrameBudgetConfigView {
  mode?: 'period' | 'active'
  marker?: FrameBudgetMarker
  subsystems?: ActiveSubsystemSpec[]
  budgets?: ActiveBudgetSpec[]
  includeVicDmaEstimate?: boolean
}

/**
 * Return the validated project frame-budget configuration view, keeping the
 * existing period marker and additive active fields separate for the resolver.
 */
export function frameBudgetConfigFromConfig(
  config: ProjectConfig | null | undefined
): FrameBudgetConfigView {
  const frameBudget = config?.testing?.frameBudget
  if (frameBudget === undefined) return {}
  const view: FrameBudgetConfigView = {}
  if (frameBudget.mode !== undefined) view.mode = frameBudget.mode
  if (frameBudget.marker !== undefined) {
    view.marker = parseFrameBudgetMarker(frameBudget.marker)
  }
  if (frameBudget.active !== undefined) {
    const active = parseActiveFrameBudgetConfigBlock(frameBudget.active)
    view.subsystems = active.subsystems
    view.budgets = active.budgets
    if (active.includeVicDmaEstimate !== undefined) {
      view.includeVicDmaEstimate = active.includeVicDmaEstimate
    }
  }
  return view
}

/**
 * Return the validated project-configured frame-budget marker, if present.
 * Callers pass the inline request marker first and only fall back to this.
 */
export function frameBudgetMarkerFromConfig(
  config: ProjectConfig | null | undefined
): FrameBudgetMarker | undefined {
  const marker = config?.testing?.frameBudget?.marker
  return marker === undefined ? undefined : parseFrameBudgetMarker(marker)
}

export function loadConfig(dir: string): ProjectConfig {
  const file = join(dir, CONFIG_FILE_NAME)

  let raw: string
  try {
    raw = readFileSync(file, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new ProjectError(`No project config found at ${file}`, 'NOT_FOUND')
    }
    throw new ProjectError(`Cannot read project config at ${file}`, 'UNWRITABLE')
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new ProjectError(`Project config at ${file} is not valid JSON`, 'INVALID_CONFIG')
  }

  const result = projectConfigSchema.safeParse(parsed)
  if (!result.success) {
    const issue = result.error.issues[0]
    const where = issue?.path.length ? `${issue.path.join('.')}: ` : ''
    throw new ProjectError(
      `Invalid project config at ${file}: ${where}${issue?.message ?? 'schema validation failed'}`,
      'INVALID_CONFIG'
    )
  }
  return result.data
}

export function saveConfig(dir: string, cfg: ProjectConfig): void {
  const file = join(dir, CONFIG_FILE_NAME)
  try {
    writeFileSync(file, `${JSON.stringify(cfg, null, 2)}\n`)
  } catch (err) {
    throw new ProjectError(
      `Cannot write project config at ${file}: ${err instanceof Error ? err.message : String(err)}`,
      'UNWRITABLE'
    )
  }
}
