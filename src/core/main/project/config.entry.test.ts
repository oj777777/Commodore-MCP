// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { projectConfigSchema, type ProjectConfig } from '../../shared/types'
import { loadConfig, saveConfig } from './config'
import { ProjectError } from './manager'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function project(): string {
  const root = mkdtempSync(join(tmpdir(), 'cs-config-entry-'))
  roots.push(root)
  const dir = join(root, 'project')
  mkdirSync(dir, { recursive: true })
  return dir
}

function baseConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    name: 'demo',
    machine: 'c64',
    toolchain: '64tass',
    ...overrides
  }
}

function writeConfig(dir: string, value: unknown): void {
  writeFileSync(join(dir, 'commodore-studio.json'), `${JSON.stringify(value, null, 2)}\n`)
}

describe('ProjectConfig schema for entry selection', () => {
  test('preserves existing configs and accepts nested entryFile and valid runEntry variants', () => {
    expect(projectConfigSchema.parse(baseConfig())).toEqual(baseConfig())
    expect(
      projectConfigSchema.parse(
        baseConfig({ entryFile: 'src/game.asm', runEntry: { kind: 'label', label: 'gameEntry' } })
      )
    ).toEqual(baseConfig({ entryFile: 'src/game.asm', runEntry: { kind: 'label', label: 'gameEntry' } }))
    expect(
      projectConfigSchema.parse(
        baseConfig({ entryFile: 'src/NESTED/Game.BAS', aiModel: 'auto', testing: {} })
      )
    ).toMatchObject({ entryFile: 'src/NESTED/Game.BAS', aiModel: 'auto' })
    expect(
      projectConfigSchema.parse(
        baseConfig({ entryFile: 'src/game.asm', runEntry: { kind: 'address', address: 2061 } })
      ).runEntry
    ).toEqual({ kind: 'address', address: 2061 })
  })

  test('keeps top level non-strict for unknown read compatibility while testing stays strict', () => {
    expect(projectConfigSchema.safeParse(baseConfig({ legacyTopLevel: true })).success).toBe(true)
    expect(
      projectConfigSchema.safeParse(baseConfig({ testing: { unknown: true } })).success
    ).toBe(false)
  })

  test('rejects invalid entryFile lexical paths', () => {
    for (const entryFile of [
      '',
      '/abs/main.asm',
      'C:/main.asm',
      'C:\\main.asm',
      'src\\main.asm',
      'src//main.asm',
      'src/./main.asm',
      'src/../main.asm',
      '../main.asm',
      './main.asm',
      'src/main.txt',
      'src/main',
      'main.asm\0',
      123
    ]) {
      expect(
        projectConfigSchema.safeParse(baseConfig({ entryFile })).success,
        JSON.stringify(entryFile)
      ).toBe(false)
    }
  })

  test('validates runEntry strictly: kinds, types, range, control characters and mutual exclusion', () => {
    for (const runEntry of [
      { kind: 'label', label: '' },
      { kind: 'label', label: '   ' },
      { kind: 'label', label: 'bad\0name' },
      { kind: 'label', label: 'bad\nname' },
      { kind: 'label', label: 'bad\tname' },
      { kind: 'label', label: 'x', address: 2061 },
      { kind: 'label', label: 'x', extra: true },
      { kind: 'address', address: -1 },
      { kind: 'address', address: 65536 },
      { kind: 'address', address: 1.5 },
      { kind: 'address', address: '2061' },
      { kind: 'address', address: 1, label: 'x' },
      { kind: 'address', address: 1, extra: true },
      { kind: 'label' },
      { kind: 'address' },
      { label: 'x' },
      'gameEntry',
      null,
      []
    ]) {
      expect(
        projectConfigSchema.safeParse(baseConfig({ runEntry })).success,
        JSON.stringify(runEntry)
      ).toBe(false)
    }
  })

  test('rejects .bas entryFile combined with runEntry at schema validation time', () => {
    for (const runEntry of [
      { kind: 'label', label: 'gameEntry' },
      { kind: 'address', address: 2061 }
    ]) {
      const result = projectConfigSchema.safeParse(
        baseConfig({ entryFile: 'src/main.bas', runEntry })
      )
      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.error.issues.some((issue) => issue.path.includes('runEntry'))).toBe(true)
      }
    }
  })
})

describe('loadConfig schema/lexical-only scope', () => {
  test('loads a config whose entryFile is missing or a symlink without filesystem selection checks', () => {
    const dir = project()
    writeConfig(dir, baseConfig({ entryFile: 'missing/deep.asm' }))
    expect(loadConfig(dir).entryFile).toBe('missing/deep.asm')

    writeConfig(dir, baseConfig({ entryFile: 'link.asm' }))
    symlinkSync(join(dir, 'does-not-exist.asm'), join(dir, 'link.asm'))
    expect(loadConfig(dir).entryFile).toBe('link.asm')
  })

  test('loadConfig reports the Zod issue path and message in INVALID_CONFIG', () => {
    const dir = project()
    writeConfig(dir, baseConfig({ runEntry: { kind: 'address', address: 70000 } }))
    expect(() => loadConfig(dir)).toThrow(ProjectError)
    try {
      loadConfig(dir)
      throw new Error('expected loadConfig to throw')
    } catch (error) {
      expect(error).toBeInstanceOf(ProjectError)
      expect((error as ProjectError).code).toBe('INVALID_CONFIG')
      expect((error as Error).message).toMatch(/runEntry\.address|address/)
      expect((error as Error).message).toMatch(/Invalid project config/)
    }

    writeConfig(dir, baseConfig({ entryFile: '../escape.asm' }))
    expect(() => loadConfig(dir)).toThrow(/entryFile|\.\.|relative|segments/i)
  })

  test('.bas plus runEntry fails config loading even if a CLI override exists elsewhere', () => {
    const dir = project()
    writeConfig(
      dir,
      baseConfig({ entryFile: 'main.bas', runEntry: { kind: 'label', label: 'gameEntry' } })
    )
    expect(() => loadConfig(dir)).toThrow(ProjectError)
  })

  test('saveConfig round-trips the new fields', () => {
    const dir = project()
    const config: ProjectConfig = {
      schemaVersion: 1,
      name: 'demo',
      machine: 'c64',
      toolchain: '64tass',
      entryFile: 'src/game.asm',
      runEntry: { kind: 'address', address: 2061 }
    }
    saveConfig(dir, config)
    expect(loadConfig(dir)).toEqual(config)
  })
})
