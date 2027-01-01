// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { requireViceWhenDemanded } from '../core/tests/helpers/viceCapability'
import { withViceLock } from '../core/tests/helpers/viceLock'
import { ViceSession } from '../core/main/vice/session'
import { runUntil, screenText } from './debug'

/*
 * Real-VICE proof for the MCP debug helpers. A tiny program is assembled by
 * hand into the same shape the sample project uses: a BASIC `10 SYS 2064` stub
 * at $0801 and machine code at the `main` label ($0810).
 *
 * Skipped cleanly when no working VICE is available. The flow holds the shared
 * VICE lock so only one emulator runs at a time.
 */
const hasVice = await requireViceWhenDemanded()

const MAIN = 0x0810

function tinyProgram(): Buffer {
  // 10 SYS 2064
  const stub = [
    0x0c,
    0x08, // pointer to the next BASIC line
    0x0a,
    0x00, // line number 10
    0x9e, // SYS token
    0x20,
    0x32,
    0x30,
    0x36,
    0x34, // " 2064"
    0x00, // end of line
    0x00,
    0x00, // end of program
    0x00,
    0x00 // padding so the code starts exactly at $0810
  ]
  // main: inc $d020
  //       jmp main
  const code = [0xee, 0x20, 0xd0, 0x4c, MAIN & 0xff, MAIN >> 8]
  return Buffer.concat([Buffer.from([0x01, 0x08]), Buffer.from(stub), Buffer.from(code)])
}

test.skipIf(!hasVice)(
  'runUntil stops at the main label and screenText reads the 40x25 screen',
  async () => {
    await withViceLock('mcp debug integration', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'commodore-mcp-debug-'))
      const prgPath = join(dir, 'main.prg')
      writeFileSync(prgPath, tinyProgram())
      const session = new ViceSession()

      try {
        await session.start({
          machine: 'c64',
          headless: true,
          prgPath,
          breakpointAddr: MAIN,
          runAddress: MAIN
        })
        const entry = await session.runToEntry(20_000)
        expect(entry.pc).toBe(MAIN)

        const result = await runUntil(session, { address: MAIN, timeoutMs: 30_000 })

        expect(result).toMatchObject({
          reason: 'breakpoint',
          pc: MAIN,
          address: MAIN,
          matchedAddress: true,
          cause: 'requested-address',
          autoArmed: true,
          autoCheckpointRemoved: true
        })
        expect(result.pc).toBeGreaterThanOrEqual(0x0801)
        expect(result.pc).toBeLessThanOrEqual(0xffff)
        expect(result.registers.pc).toBe(result.pc)
        expect(result.elapsedMs).toBeGreaterThanOrEqual(0)
        expect(session.state).toBe('stopped')
        expect(session.internalCheckpoints.list('run_until')).toEqual([])

        const text = await screenText(session, 'c64')
        const lines = text.split('\n')
        expect(lines).toHaveLength(25)
        expect(lines.every((line) => line.length <= 40 && line === line.trimEnd())).toBe(true)
      } finally {
        await session.stop().catch(() => undefined)
        rmSync(dir, { recursive: true, force: true })
      }
    })
  },
  300_000
)
