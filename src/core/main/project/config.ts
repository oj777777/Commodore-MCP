// SPDX-License-Identifier: GPL-3.0-or-later
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  parseFrameBudgetMarker,
  projectConfigSchema,
  type FrameBudgetMarker,
  type ProjectConfig
} from '../../shared/types'
import { ProjectError } from './manager'

export const CONFIG_FILE_NAME = 'commodore-studio.json'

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
    throw new ProjectError(`Invalid project config at ${file}`, 'INVALID_CONFIG')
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
