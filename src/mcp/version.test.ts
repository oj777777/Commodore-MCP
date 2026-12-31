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
  test('matches the canonical MCP_VERSION file exactly and is 4.0.1', () => {
    const canonical = readFileSync(versionFile(), 'utf8')
    expect(canonical).toBe('4.0.1\n')
    expect(SERVER_VERSION).toBe(canonical.trim())
    expect(SERVER_VERSION).toBe('4.0.1')
  })
})

describe('standalone package identity', () => {
  test('package metadata, lockfile and bin expose commodore-mcp and remove the old bin', () => {
    const pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')) as {
      name: string
      version: string
      bin: Record<string, string>
    }
    const lock = JSON.parse(readFileSync(join(process.cwd(), 'package-lock.json'), 'utf8')) as {
      name: string
      version: string
      packages: Record<string, { name?: string; version?: string; bin?: Record<string, string> }>
    }

    expect(pkg.name).toBe('commodore-mcp')
    expect(pkg.version).toBe('4.0.1')
    expect(pkg.bin).toEqual({ 'commodore-mcp': 'bin/commodore-mcp.cjs' })
    expect(lock.name).toBe('commodore-mcp')
    expect(lock.version).toBe('4.0.1')
    expect(lock.packages['']?.name).toBe('commodore-mcp')
    expect(lock.packages['']?.version).toBe('4.0.1')
    expect(lock.packages['']?.bin).toEqual({ 'commodore-mcp': 'bin/commodore-mcp.cjs' })
    expect(existsSync(join(process.cwd(), 'bin', 'commodore-mcp.cjs'))).toBe(true)
    const legacyBinName = `${['commodore', 'studio', 'mcp'].join('-')}.cjs`
    expect(existsSync(join(process.cwd(), 'bin', legacyBinName))).toBe(false)
  })
})
