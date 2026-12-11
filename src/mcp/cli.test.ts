// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test } from 'vitest'
import type { ToolPermission } from '../core/shared/ai'
import { HELP_TEXT, parseArgs } from './cli'

const PROJECT = '/tmp/project'

function permissions(...values: ToolPermission[]): ToolPermission[] {
  return [...values].sort()
}

describe('parseArgs', () => {
  test('defaults to serve with read-only permissions', () => {
    const options = parseArgs(['--project', PROJECT])
    expect(options).toMatchObject({
      command: 'serve',
      projectDir: PROJECT,
      headless: false,
      verbose: false
    })
    expect(permissions(...options.permissions)).toEqual(['read'])
  })

  test('uses serve as the implicit command and accepts it explicitly', () => {
    expect(parseArgs(['--project', PROJECT]).command).toBe('serve')
    expect(parseArgs(['serve', '--project', PROJECT]).command).toBe('serve')
  })

  test('parses toolchain install and status commands in both spellings', () => {
    expect(parseArgs(['toolchain', 'install']).command).toBe('toolchain-install')
    expect(parseArgs(['toolchain', 'status']).command).toBe('toolchain-status')
    expect(parseArgs(['toolchain-install']).command).toBe('toolchain-install')
    expect(parseArgs(['toolchain-status']).command).toBe('toolchain-status')
  })

  test('parses every serve flag', () => {
    const options = parseArgs(
      [
        '--project',
        PROJECT,
        '--entry',
        'src/main.asm',
        '--toolchain',
        '/opt/cs',
        '--machine',
        'vic20',
        '--headless',
        '--verbose'
      ],
      'linux'
    )
    expect(options).toMatchObject({
      projectDir: PROJECT,
      entryFile: 'src/main.asm',
      toolchainDir: '/opt/cs',
      machine: 'vic20',
      headless: true,
      verbose: true
    })
  })

  test('last of --headless and --windowed wins', () => {
    expect(parseArgs(['--project', PROJECT, '--headless', '--windowed'], 'linux').headless).toBe(
      false
    )
    expect(parseArgs(['--project', PROJECT, '--windowed', '--headless'], 'linux').headless).toBe(
      true
    )
  })

  test('--headless parses on win32 but stays windowed', () => {
    const options = parseArgs(['--project', PROJECT, '--headless'], 'win32')
    expect(options.headless).toBe(false)
    expect(HELP_TEXT).toMatch(/Windows runs windowed/)
  })

  test('grants permissions incrementally and resets with --read-only', () => {
    expect(
      permissions(...parseArgs(['--project', PROJECT, '--project-write']).permissions)
    ).toEqual(['read', 'write'])
    expect(
      permissions(...parseArgs(['--project', PROJECT, '--emulator-control']).permissions)
    ).toEqual(['emulator-control', 'read'])
    expect(
      permissions(
        ...parseArgs(['--project', PROJECT, '--project-write', '--emulator-control']).permissions
      )
    ).toEqual(['emulator-control', 'read', 'write'])
    expect(permissions(...parseArgs(['--project', PROJECT, '--full']).permissions)).toEqual([
      'emulator-control',
      'emulator-write',
      'read',
      'write'
    ])

    expect(
      permissions(...parseArgs(['--project', PROJECT, '--full', '--read-only']).permissions)
    ).toEqual(['read'])
    expect(
      permissions(
        ...parseArgs(['--project', PROJECT, '--project-write', '--read-only', '--emulator-control'])
          .permissions
      )
    ).toEqual(['emulator-control', 'read'])
  })

  test('--version and --help work without a project', () => {
    expect(parseArgs(['--version']).command).toBe('version')
    expect(parseArgs(['-v']).command).toBe('version')
    expect(parseArgs(['--help']).command).toBe('help')
    expect(parseArgs(['-h']).command).toBe('help')
    expect(parseArgs(['--project', PROJECT, '--help']).command).toBe('help')
  })

  test('HELP_TEXT documents the public flags', () => {
    expect(HELP_TEXT).toContain('--project')
    expect(HELP_TEXT).toContain('--read-only')
    expect(HELP_TEXT).toContain('--full')
    expect(HELP_TEXT).toContain('toolchain install')
  })

  test('requires --project for serve', () => {
    expect(() => parseArgs([])).toThrow(/--project/)
    expect(() => parseArgs(['--headless'])).toThrow(/--project/)
  })

  test('requires --project when --entry is used', () => {
    expect(() => parseArgs(['--entry', 'main.asm'])).toThrow(/--entry.*--project/)
  })

  test('rejects unknown flags, missing values and unknown machines', () => {
    expect(() => parseArgs(['--project', PROJECT, '--bogus'])).toThrow(/Unknown option/)
    expect(() => parseArgs(['--project'])).toThrow(/--project needs a value/)
    expect(() => parseArgs(['--project', PROJECT, '--machine'])).toThrow(/--machine needs a value/)
    expect(() => parseArgs(['--project', PROJECT, '--machine', 'amiga'])).toThrow(/Unknown machine/)
    expect(() => parseArgs(['--project', PROJECT, '--entry'])).toThrow(/--entry needs a value/)
    expect(() => parseArgs(['frobnicate'])).toThrow(/Unknown command/)
    expect(() => parseArgs(['toolchain', 'frobnicate'])).toThrow(/toolchain/)
  })
})
