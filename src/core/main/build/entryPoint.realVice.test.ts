// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { requireViceWhenDemanded } from '../../tests/helpers/viceCapability'
import { withViceLock } from '../../tests/helpers/viceLock'
import { ArtifactStore } from '../vice/artifacts'
import { ViceSession } from '../vice/session'
import { createTass64Adapter } from './adapters/64tass'
import { buildProject, type BuildDeps } from './orchestrator'

const hasRealVice = await requireViceWhenDemanded()

const SOURCE = `* = $0801
        ; 1991 SYS 2061: next pointer $080b, line 1991 ($07c7), token $9e, "2061", terminator, end marker
        .byte $0b,$08,$c7,$07,$9e,$32,$30,$36,$31,$00,$00,$00

; Deliberately declared before gameEntry so 64tass emits this label first.
* = $09c0
patchCoordinateSources:
        rts

* = $080d
gameEntry:
        lda #$42
        sta $0400
        sta $c050
        rts
`

test.skipIf(!hasRealVice)(
  'real 64tass + real VICE executes the BASIC SYS entry and records BuildIdentity.entryAddress',
  async () => {
    await withViceLock('entry point synthetic real VICE integration', async () => {
      const root = mkdtempSync(join(tmpdir(), 'cs-entry-real-vice-'))
      const projectDir = join(root, 'project')
      mkdirSync(projectDir, { recursive: true })
      const entryFile = join(projectDir, 'main.asm')
      writeFileSync(entryFile, SOURCE)
      const store = new ArtifactStore({
        projectDir,
        root: join(root, 'artifacts'),
        projectWrite: false
      })
      const deps: BuildDeps = {
        adapters: new Map([['64tass', createTass64Adapter()]]),
        basic: {
          displayName: 'petcat',
          async tokenize() {
            throw new Error('assembly fixture must not use petcat')
          }
        },
        artifactStore: store,
        serverVersion: '4.0.2',
        now: () => new Date('2026-01-01T00:00:00.000Z')
      }
      const session = new ViceSession()
      try {
        const result = await buildProject(
          {
            projectDir,
            entryFile,
            machine: 'c64',
            toolchain: '64tass'
          },
          deps
        )
        expect(result.ok).toBe(true)
        expect(result.problems).toEqual([])
        expect(result.artifacts.labels).toMatchObject({
          patchCoordinateSources: 0x09c0,
          gameEntry: 0x080d
        })
        expect(Object.keys(result.artifacts.labels ?? {})[0]).toBe('patchCoordinateSources')
        expect(result.resolvedEntry).toEqual({
          address: 2061,
          source: 'basic-sys',
          warnings: []
        })
        expect(result.artifacts.build?.entryAddress).toBe(2061)
        expect(result.artifacts.prg).toBeTruthy()

        await session.start({
          machine: 'c64',
          headless: true,
          prgPath: result.artifacts.prg as string,
          runAddress: 2061,
          breakpointAddr: 2061
        })
        const entered = await session.runToEntry(30_000)
        expect(entered.pc).toBe(2061)
        expect(result.artifacts.build?.entryAddress).toBe(entered.pc)
        expect(result.resolvedEntry?.address).toBe(entered.pc)

        // Execute lda #$42 then sta $0400 at the resolved entry;
        // the marker must be written by the code at 2061, not the $09c0 label.
        await session.step()
        await session.step()
        const marker = await session.readMemory(0x0400, 0x0400)
        expect(marker).toEqual([0x42])
        await session.step()
        const marker2 = await session.readMemory(0xc050, 0xc050)
        expect(marker2).toEqual([0x42])
      } finally {
        await session.stop().catch(() => undefined)
        rmSync(root, { recursive: true, force: true })
      }
    })
  },
  300_000
)
