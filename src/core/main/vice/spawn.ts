// SPDX-License-Identifier: GPL-3.0-or-later
import { spawn, type ChildProcess } from 'node:child_process'
import { createServer } from 'node:net'
import type { MachineId } from '../../shared/types'
import type { SidModel } from './cpuFlags'
import {
  buildViceArgs,
  findViceBinary,
  probeGtkBackend,
  sidModelToViceArg,
  VICE_BINARIES
} from './discovery'
import { viceSpawnEnv } from './roms'

export const HEADLESS_UNSUPPORTED_MESSAGE =
  'VICE could not start headless on this build. VICE >= 3.6 required (3.8 for GTK headless).'

const registeredChildren = new Set<ChildProcess>()
let quitHookRegistered = false

/** Ask every registered VICE child to terminate. */
function killRegisteredChildren(): void {
  for (const child of registeredChildren) {
    if (child.exitCode !== null || child.signalCode !== null || child.killed) continue
    child.kill('SIGTERM')
  }
}

function hookHostQuit(): void {
  // The standalone server keeps its own child list; there is no host app to hook.
}

/**
 * Track a spawned VICE process so app quit can terminate it. Children remove
 * themselves when they exit.
 */
export function registerChildForCleanup(child: ChildProcess): void {
  registeredChildren.add(child)
  child.once('exit', () => {
    registeredChildren.delete(child)
  })
  hookHostQuit()
}

/** Reserve an ephemeral loopback TCP port and release it for VICE to bind. */
export function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.unref()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('Could not allocate a local port for VICE.')))
        return
      }
      const { port } = address
      server.close(() => resolve(port))
    })
  })
}

function waitForEarlyExitOrDelay<T>(exitInfo: Promise<T>, ms: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined
  const fallback = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms)
  })
  return Promise.race([exitInfo, fallback]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

function waitForSpawn(child: ChildProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    const onSpawn = (): void => {
      child.off('error', onError)
      resolve()
    }
    const onError = (error: Error): void => {
      child.off('spawn', onSpawn)
      reject(error)
    }
    child.once('spawn', onSpawn)
    child.once('error', onError)
  })
}

function removeRegisteredChild(child: ChildProcess): void {
  registeredChildren.delete(child)
}

export interface SpawnViceOptions {
  machine: MachineId
  /** Explicit emulator binary; isolated callers avoid process-wide env lookups. */
  binary?: string
  /**
   * Complete child environment. When provided it replaces `process.env`; the
   * headless SDL variables and `viceSpawnEnv` (LD_LIBRARY_PATH on Linux) are
   * applied on top in a fresh copy, never to process.env or the caller's object.
   */
  env?: NodeJS.ProcessEnv
  /** Explicit VICE system-file directory passed as `-directory`. */
  directory?: string
  prg?: string
  headless: boolean
  textMonitor?: boolean
  soundDevice?: string
  soundArg?: string
  videoStandard?: 'pal' | 'ntsc'
  /** C128 borderless VIC-IIe alignment argument forwarded to buildViceArgs. */
  viciiBorders?: 3
  /** Explicit VICE machine model passed as `-model`. */
  model?: string
  /** Explicit SID chip model passed as `-sidmodel` after `-model`. */
  sidModel?: SidModel
  /** Enable VICE warp mode at startup (`-warp`) when true. */
  warp?: boolean
  /** Called immediately after the VICE child is spawned, before monitor setup. */
  onSpawned?: (child: ChildProcess) => void
}

export interface SpawnViceResult {
  child: ChildProcess
  port: number
  textPort?: number
  env: NodeJS.ProcessEnv
}

/**
 * Whether a windowed emulator can be shown at all. On CI, SSH sessions and
 * agents there is no display, so VICE must fall back to its windowless console
 * mode — otherwise it exits before the binary monitor answers.
 */
export function hasDisplay(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (platform === 'linux') return Boolean(env.DISPLAY || env.WAYLAND_DISPLAY)
  return true
}

/**
 * Start VICE with the binary monitor enabled and return as soon as the child is
 * spawned. Callers retry the monitor connection until the emulator is ready.
 */
export async function spawnVice(options: SpawnViceOptions): Promise<SpawnViceResult> {
  if (options.viciiBorders !== undefined && options.machine !== 'c128') {
    throw new Error(
      `-VICIIborders is only supported for C128 machines, not ${options.machine}; omit viciiBorders or use machine "c128".`
    )
  }
  const binary = options.binary ?? findViceBinary(options.machine)
  if (!binary) {
    throw new Error(
      `VICE (${VICE_BINARIES[options.machine]}) was not found. Install VICE 3.6 or newer, ` +
        'or set COMMODORE_STUDIO_VICE_PATH to the VICE directory or executable.'
    )
  }

  const port = await allocateFreePort()
  let textPort: number | undefined
  if (options.textMonitor) {
    do {
      textPort = await allocateFreePort()
    } while (textPort === port)
  }
  const baseEnv: NodeJS.ProcessEnv = options.env ? { ...options.env } : { ...process.env }
  if (options.headless) {
    // SDL builds use these; GTK builds ignore them and rely on -gtkbackend.
    baseEnv.SDL_VIDEODRIVER = 'dummy'
    baseEnv.SDL_AUDIODRIVER = 'dummy'
  }

  // Linux: point the child at the bundled VICE libraries. This stays on the
  // child env only — assigning it to process.env would make desktop itself
  // load the bundled libX11/libsystemd.
  const env = viceSpawnEnv(process.platform, binary, baseEnv)
  // The GTK probe spawns the same binary, so it needs the same child-only env
  // (notably LD_LIBRARY_PATH) to work on a clean host.
  const gtkBackend = options.headless
    ? await probeGtkBackend(binary, env, options.onSpawned)
    : false

  const args = buildViceArgs({
    prg: options.prg,
    port,
    headless: options.headless,
    gtkBackend,
    console: !hasDisplay(),
    textMonitor: options.textMonitor,
    textPort,
    ...(options.directory !== undefined ? { directory: options.directory } : {}),
    soundDevice: options.soundDevice,
    soundArg: options.soundArg,
    videoStandard: options.videoStandard,
    ...(options.viciiBorders !== undefined ? { viciiBorders: options.viciiBorders } : {}),
    model: options.model,
    ...(options.sidModel !== undefined ? { sidModel: sidModelToViceArg(options.sidModel) } : {}),
    ...(options.warp !== undefined ? { warp: options.warp } : {})
  })
  const child = spawn(binary, args, {
    shell: false,
    windowsHide: true,
    stdio: 'ignore',
    env
  })
  options.onSpawned?.(child)
  registerChildForCleanup(child)

  const exitInfo = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve) => {
      child.once('exit', (code, signal) => resolve({ code, signal }))
    }
  )

  try {
    await waitForSpawn(child)
  } catch (error) {
    removeRegisteredChild(child)
    child.removeAllListeners()
    throw new Error(`VICE (${binary}) could not be started: ${(error as Error).message}`, {
      cause: error
    })
  }

  if (options.headless && !gtkBackend) {
    // Give classic builds a moment to report that headless startup is impossible
    // without blocking on monitor readiness for builds that do start.
    const earlyExit = await waitForEarlyExitOrDelay(exitInfo, 1000)
    if (earlyExit && earlyExit.code !== 0) {
      throw new Error(HEADLESS_UNSUPPORTED_MESSAGE)
    }
  }

  return { child, port, ...(textPort !== undefined ? { textPort } : {}), env }
}
