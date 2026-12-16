// SPDX-License-Identifier: GPL-3.0-or-later
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import { SERVER_VERSION } from './version'

function versionFile(): string {
  const nested = join(process.cwd(), 'src', 'mcp', 'MCP_VERSION')
  return existsSync(nested) ? nested : join(process.cwd(), 'VERSION')
}

describe('SERVER_VERSION', () => {
  test('matches the canonical MCP_VERSION file exactly and is 3.0.0', () => {
    const canonical = readFileSync(versionFile(), 'utf8')
    expect(canonical).toBe('3.0.0\n')
    expect(SERVER_VERSION).toBe(canonical.trim())
    expect(SERVER_VERSION).toBe('3.0.0')
  })
})
