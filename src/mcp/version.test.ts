// SPDX-License-Identifier: GPL-3.0-or-later
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import { SERVER_VERSION } from './version'

interface PackageJson {
  version: string
}

describe('SERVER_VERSION', () => {
  test('matches the package version exactly', () => {
    const pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')) as PackageJson
    expect(SERVER_VERSION).toBe(pkg.version)
    expect(SERVER_VERSION).toBe('1.0.0')
  })
})
