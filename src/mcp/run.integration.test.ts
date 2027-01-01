// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { hasWorkingVice } from '../core/tests/helpers/viceCapability'
import { withViceLock } from '../core/tests/helpers/viceLock'
import { ViceSession } from '../core/main/vice/session'

const hasVice = await hasWorkingVice()
const MAIN = 0x0810

/** `10 SYS 2064` stub followed by code that writes $42 to $c000 and loops. */
function markerProgram(): Buffer {
  const stub = [
    0x0c, 0x08, 0x0a, 0x00, 0x9e, 0x20, 0x32, 0x30, 0x36, 0x34, 0x00, 0x00, 0x00, 0x00, 0x00
  ]
  const code = [
    0xa9,
    0x42, // LDA #$42
    0x8d,
    0x00,
    0xc0, // STA $C000
    0x4c,
    MAIN & 0xff,
    MAIN >> 8 // JMP MAIN
  ]
  return Buffer.concat([Buffer.from([0x01, 0x08]), Buffer.from(stub), Buffer.from(code)])
}

async function waitForMarker(session: ViceSession): Promise<number[]> {
  const deadline = Date.now() + 5000
  let memory: number[] = []
  while (Date.now() < deadline) {
    memory = await session.readMemory(0xc000, 0xc000)
    if (memory[0] === 0x42) return memory
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return memory
}

test.skipIf(!hasVice)(
  'starts a C64 PRG with runAddress through monitor load and SYS',
  async () => {
    await withViceLock('mcp runAddress monitor load', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'commodore-mcp-run-'))
      const prgPath = join(dir, 'main.prg')
      writeFileSync(prgPath, markerProgram())
      const session = new ViceSession()
      try {
        await session.start({
          machine: 'c64',
          headless: true,
          prgPath,
          runAddress: MAIN
        })
        expect(session.state).toBe('running')
        expect(await waitForMarker(session)).toEqual([0x42])
      } finally {
        await session.stop().catch(() => undefined)
        rmSync(dir, { recursive: true, force: true })
      }
    })
  },
  300_000
)
