// SPDX-License-Identifier: GPL-3.0-or-later
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'

const ROOT = process.cwd()
const SELF = 'tests/standaloneIdentity.test.ts'
const ALLOWED_CONFIG_FILENAME = 'commodore-studio.json'
const ALLOWED_CONFIG_PATTERN = /commodore-studio\\?\.json/g
const CONFIG_PLACEHOLDER = '<PROJECT_CONFIG_FILENAME>'

const FORBIDDEN_IDENTITY_PATTERNS: Array<{ label: string; pattern: RegExp }> = [
  { label: 'old commodore-studio name', pattern: /commodore[-_]studio/i },
  { label: 'old Commodore Studio product name', pattern: /Commodore Studio/i },
  { label: 'old commodore-studio-mcp package/command', pattern: /commodore-studio-mcp/i },
  { label: 'old COMMODORE_STUDIO_ env prefix', pattern: /COMMODORE_STUDIO_/i },
  { label: 'old commodore-studio-toolchain asset name', pattern: /commodore-studio-toolchain/i }
]

const DOC_PROSE_FILES = [
  'README.md',
  'MANUAL.md',
  'THIRD_PARTY_NOTICES.md',
  'docs/ROADMAP_V3.md',
  'docs/ROADMAP_V4.md',
  'docs/verification.md',
  'docs/development-workflow.md',
  'docs/migration-v4.md',
  'examples/sample-game/README.md',
  ...runGit(['ls-files', 'docs/spikes/*.md']).split('\n').filter(Boolean)
]

function runGit(args: string[]): string {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' })
}

function trackedFiles(): string[] {
  return runGit(['ls-files', '-co', '--exclude-standard'])
    .split('\n')
    .filter(Boolean)
    .filter((file) => file !== SELF && !file.startsWith('docs/superpowers/'))
}

function readText(file: string): string | null {
  const absolute = join(ROOT, file)
  if (!existsSync(absolute) || statSync(absolute).isDirectory()) return null
  const bytes = readFileSync(absolute)
  // Binary fixtures/assets (PNG, GIF, PRG, snapshots) cannot carry product text.
  if (bytes.includes(0)) return null
  return bytes.toString('utf8')
}

function scanIdentityViolations(): string[] {
  const violations: string[] = []
  for (const file of trackedFiles()) {
    const text = readText(file)
    if (text === null) continue
    const normalized = text.replace(ALLOWED_CONFIG_PATTERN, CONFIG_PLACEHOLDER)
    const lines = normalized.split(/\r?\n/)
    lines.forEach((line, index) => {
      for (const { label, pattern } of FORBIDDEN_IDENTITY_PATTERNS) {
        if (pattern.test(line)) {
          violations.push(`${file}:${index + 1}: ${label}: ${line.trim()}`)
        }
      }
    })
  }
  return violations
}

describe('standalone commodore-mcp identity', () => {
  test('no tracked file carries a forbidden old MCP identity token', () => {
    const violations = scanIdentityViolations()
    expect(
      violations,
      `Found forbidden old identity references:\n${violations.join('\n')}`
    ).toEqual([])
  })

  test('package metadata, lockfile, VERSION and bin expose commodore-mcp 4.0.0', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
      name: string
      version: string
      bin: Record<string, string>
    }
    const lock = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8')) as {
      name: string
      version: string
      packages: Record<string, { name?: string; version?: string; bin?: Record<string, string> }>
    }
    const version = readFileSync(join(ROOT, 'VERSION'), 'utf8').trim()

    expect(pkg.name).toBe('commodore-mcp')
    expect(pkg.version).toBe('4.0.0')
    expect(pkg.bin).toEqual({ 'commodore-mcp': 'bin/commodore-mcp.cjs' })
    expect(lock.name).toBe('commodore-mcp')
    expect(lock.version).toBe('4.0.0')
    expect(lock.packages['']?.name).toBe('commodore-mcp')
    expect(lock.packages['']?.version).toBe('4.0.0')
    expect(lock.packages['']?.bin).toEqual({ 'commodore-mcp': 'bin/commodore-mcp.cjs' })
    expect(version).toBe('4.0.0')
    expect(existsSync(join(ROOT, 'bin/commodore-mcp.cjs'))).toBe(true)
    expect(existsSync(join(ROOT, 'bin/commodore-studio-mcp.cjs'))).toBe(false)
  })

  test('README and MANUAL present the self-contained Commodore MCP identity and config filename', () => {
    const readme = readFileSync(join(ROOT, 'README.md'), 'utf8')
    const manual = readFileSync(join(ROOT, 'MANUAL.md'), 'utf8')

    expect(readme.startsWith('<!-- SPDX-License-Identifier: GPL-3.0-or-later -->')).toBe(true)
    expect(readme).toContain('# commodore-mcp')
    expect(readme).toContain('Commodore MCP')
    expect(readme).toContain('Version 4.0.0 exposes 62 tools')
    expect(readme).toContain('commodore-mcp init')
    expect(readme).toContain('"commodore-mcp"')
    expect(readme).toContain('~/.cache/commodore-mcp')
    expect(readme).toContain('COMMODORE_MCP_TOOLCHAIN')
    expect(readme).toContain(ALLOWED_CONFIG_FILENAME)
    expect(readme).toContain('https://github.com/oj777777/Commodore-MCP')
    expect(readme.toLowerCase()).toContain('not published to npm')

    expect(manual).toContain('# Commodore MCP')
    expect(manual).toContain('commodore-mcp --version')
    expect(manual).toContain('Version 4.0.0 ships **62 tools**')
    expect(manual).toContain('"commodore-mcp"')
    expect(manual).toContain('~/.cache/commodore-mcp')
    expect(manual).toContain('COMMODORE_MCP_TOOLCHAIN')
    expect(manual).toContain(ALLOWED_CONFIG_FILENAME)
    expect(manual).toContain('commodore-mcp-toolchain-3.9-linux-x64.tar.gz')
  })

  test('documentation is self-contained with no monorepo/extractor/workflow claims', () => {
    const violations: string[] = []
    for (const file of DOC_PROSE_FILES) {
      const text = readText(file)
      if (text === null) {
        violations.push(`${file}: missing documentation file`)
        continue
      }
      const normalized = text.replace(ALLOWED_CONFIG_PATTERN, CONFIG_PLACEHOLDER)
      const forbidden: Array<{ label: string; pattern: RegExp }> = [
        { label: 'monorepo reference', pattern: /\bmonorepo\b/i },
        { label: 'extractor reference', pattern: /\bextractor\b|extract-mcp\.mjs|check-mcp-parity/i },
        { label: 'local workspace path', pattern: /\/home\/adminnna|\.superpowers/i },
        { label: 'generated-from claim', pattern: /generated (?:from|by) (?:the )?Commodore|do not (?:hand-)?edit (?:this package|generated)/i }
      ]
      normalized.split(/\r?\n/).forEach((line, index) => {
        for (const { label, pattern } of forbidden) {
          if (pattern.test(line)) {
            violations.push(`${file}:${index + 1}: ${label}: ${line.trim()}`)
          }
        }
      })
    }
    expect(violations, `Non-standalone documentation:\n${violations.join('\n')}`).toEqual([])
  })
})
