// SPDX-License-Identifier: GPL-3.0-or-later
import type { ChildProcess } from 'node:child_process'
import type { MachineId } from '../../shared/types'
import { findViceBinary } from '../../main/vice/discovery'
import { spawnVice } from '../../main/vice/spawn'
import { ViceClient } from '../../main/vice/client'
import { withViceLock } from './viceLock'

const PROBE_TIMEOUT_MS = 5000

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Start headless VICE, connect to its binary monitor, ping it and read its
 * version. Returns false for every failure mode (missing binary, missing ROMs,
 * unsupported headless build, too-old VICE) so integration tests can skip
 * instead of failing on a machine where the emulator cannot actually run.
 *
 * A binary-only check is not enough: the Debian/Ubuntu `vice` package is DFSG
 * and may be installed without ROMs, in which case x64sc exits or never opens
 * the monitor even though `which x64sc` succeeds.
 */
async function probeWorkingVice(machine: MachineId): Promise<boolean> {
  if (!findViceBinary(machine)) return false

  // The probe itself boots a real emulator. Take the same exclusive lock as the
  // flows so a capability check in one worker cannot compete with a running
  // E2E emulator in another (the contention that made border polls flaky).
  return withViceLock(`VICE capability probe (${machine})`, async () => {
    let child: ChildProcess | undefined
    try {
      const spawned = await spawnVice({ machine, headless: true })
      child = spawned.child

      const client = await ViceClient.connect({
        host: '127.0.0.1',
        port: spawned.port,
        timeoutMs: PROBE_TIMEOUT_MS,
        retry: { attempts: 50, delayMs: 100 }
      })
      await client.ping()
      const info = await client.getViceInfo()
      await client.quit().catch(() => undefined)

      return info.version[0] > 3 || (info.version[0] === 3 && info.version[1] >= 6)
    } catch {
      return false
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) {
        const exited = new Promise<void>((resolve) => child?.once('exit', () => resolve()))
        child.kill('SIGKILL')
        await Promise.race([exited, delay(PROBE_TIMEOUT_MS)])
      }
    }
  })
}

const cachedProbes = new Map<MachineId, Promise<boolean>>()

/** Cached capability probe; one VICE spawn per machine and test worker at most. */
export function hasWorkingVice(machine: MachineId = 'c64'): Promise<boolean> {
  let cached = cachedProbes.get(machine)
  if (!cached) {
    cached = probeWorkingVice(machine)
    cachedProbes.set(machine, cached)
  }
  return cached
}

/**
 * CI turns a broken VICE probe into a hard failure instead of a silent skip.
 * Locally (and on Windows/macOS jobs) REQUIRE_VICE is unset, so this is inert.
 */
export function viceIsDemanded(): boolean {
  return process.env.REQUIRE_VICE === '1'
}

export async function requireViceWhenDemanded(): Promise<boolean> {
  const working = await hasWorkingVice()
  if (viceIsDemanded() && !working) {
    throw new Error(
      'REQUIRE_VICE=1 but no working VICE was found. CI must install VICE >= 3.6 and ' +
        'provision its ROMs (for example copy the src/data tree into ~/.local/share/vice).'
    )
  }
  return working
}
