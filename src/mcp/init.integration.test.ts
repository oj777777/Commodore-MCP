// SPDX-License-Identifier: GPL-3.0-or-later
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { requireViceWhenDemanded } from '../core/tests/helpers/viceCapability'
import { withViceLock } from '../core/tests/helpers/viceLock'
import { find64tass } from '../core/main/build/toolchain'
import { buildProject } from '../core/main/build/orchestrator'
import { tass64Adapter } from '../core/main/build/adapters/64tass'
import { PetcatAdapter } from '../core/main/build/adapters/petcat'
import type { MachineId } from '../core/shared/types'
import { minimalAsmFor, runInit } from './init'
import { resolveToolchain } from './toolchain'

const hasTass = Boolean(find64tass())
const hasVice = await requireViceWhenDemanded()
let hasResolvedToolchain: boolean
try {
  resolveToolchain({ platform: process.platform, env: process.env })
  hasResolvedToolchain = true
} catch {
  hasResolvedToolchain = false
}
const MACHINES: MachineId[] = ['c64', 'c128', 'vic20', 'pet', 'plus4']

let root = ''

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true })
  root = ''
})

describe.skipIf(!hasTass)('init scaffolds with the real 64tass', () => {
  test('minimal scaffolds for every supported machine assemble to a PRG', async () => {
    root = mkdtempSync(join(tmpdir(), 'cs-init-tass-'))
    for (const machine of MACHINES) {
      const projectDir = join(root, machine)
      mkdirSync(projectDir, { recursive: true })
      const entryFile = join(projectDir, 'main.asm')
      writeFileSync(entryFile, minimalAsmFor(machine))
      const result = await buildProject(
        { projectDir, entryFile, machine, toolchain: '64tass' },
        {
          adapters: new Map([['64tass', tass64Adapter]]),
          basic: new PetcatAdapter()
        }
      )
      expect(result.problems, `${machine}: ${JSON.stringify(result.problems)}`).toEqual([])
      expect(result.ok, machine).toBe(true)
      expect(existsSync(result.artifacts.prg as string), machine).toBe(true)
    }
  })
})

test.skipIf(!hasVice || !hasTass || !hasResolvedToolchain)(
  'init --smoke builds and verifies a temporary headless VICE session',
  async () => {
    await withViceLock('init real-VICE smoke', async () => {
      root = mkdtempSync(join(tmpdir(), 'cs-init-real-'))
      const projectDir = join(root, 'smoke-project')
      const result = await runInit({
        dir: projectDir,
        yes: true,
        machine: 'c64',
        machineExplicit: true,
        toolchain: 'auto',
        client: 'none',
        noInstall: true,
        force: false,
        smoke: true,
        json: false
      })
      expect(result.ok).toBe(true)
      expect(result.build.ran).toBe(true)
      expect(result.build.ok).toBe(true)
      expect(result.smoke.ran).toBe(true)
      expect(result.smoke.ok).toBe(true)
      expect(result.smoke.binaryMonitor).toBe(true)
      expect(result.toolchain.viceVersion).toBeTruthy()
      expect(existsSync(join(projectDir, 'build', 'main.prg'))).toBe(true)
      expect(readFileSync(join(projectDir, 'commodore-studio.json'), 'utf8')).toContain(
        '"schemaVersion": 1'
      )
    })
  },
  300_000
)
