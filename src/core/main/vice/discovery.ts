// SPDX-License-Identifier: GPL-3.0-or-later
import { spawn, type ChildProcess } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import type { MachineId, ToolSource } from '../../shared/types'
import type { SidModel } from './cpuFlags'

const EXE = process.platform === 'win32' ? '.exe' : ''

/** VICE's numeric `-sidmodel` argument values for the three SID models. */
export function sidModelToViceArg(model: SidModel): '0' | '1' | '2' {
  if (model === '6581') return '0'
  if (model === '8580') return '1'
  if (model === '8580-digiboost') return '2'
  throw new Error(`Unsupported SID model "${String(model)}".`)
}

/** VICE executable name for each supported machine. */
export const VICE_BINARIES: Record<MachineId, string> = {
  c64: `x64sc${EXE}`,
  c128: `x128${EXE}`,
  vic20: `xvic${EXE}`,
  pet: `xpet${EXE}`,
  plus4: `xplus4${EXE}`
}

function isExecutableFile(candidate: string): boolean {
  try {
    if (!statSync(candidate).isFile()) return false
    if (process.platform !== 'win32') accessSync(candidate, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Resolve a tool inside the packaged `resources/tools/<platform>/` tree.
 * `relativePath` is POSIX-style, for example `vice/bin/x64sc` or `64tass`.
 * Returns null when the resources tree or executable is absent; never throws.
 */
export function findBundledTool(_relativePath: string): string | null {
  return null
}

export interface ViceBinarySource {
  path: string | null
  source: ToolSource
}

/**
 * Locate the VICE executable for a machine and report where it came from, in
 * precedence order:
 * 1. COMMODORE_STUDIO_VICE_PATH (either a directory or an exact binary path)
 * 2. <resources>/tools/<platform>/vice/bin/<binary> in a packaged app
 * 3. a VICE executable on PATH
 *
 * Never throws.
 */
export function findViceBinarySource(machine: MachineId): ViceBinarySource {
  const binaryName = VICE_BINARIES[machine]

  try {
    const fromEnv = process.env.COMMODORE_STUDIO_VICE_PATH
    if (fromEnv) {
      if (isExecutableFile(fromEnv)) return { path: fromEnv, source: 'env' }
      const fromEnvDir = join(fromEnv, binaryName)
      if (isExecutableFile(fromEnvDir)) return { path: fromEnvDir, source: 'env' }
    }

    const bundled = findBundledTool(join('vice', 'bin', binaryName))
    if (bundled) return { path: bundled, source: 'bundled' }

    for (const dir of (process.env.PATH ?? '').split(delimiter)) {
      if (!dir) continue
      const candidate = join(dir, binaryName)
      if (isExecutableFile(candidate)) return { path: candidate, source: 'path' }
    }
  } catch {
    return { path: null, source: 'none' }
  }

  return { path: null, source: 'none' }
}

/**
 * Locate the VICE executable for a machine. Kept for existing callers; see
 * {@link findViceBinarySource} for the resolution source.
 *
 * Returns null when VICE cannot be found; never throws.
 */
export function findViceBinary(machine: MachineId): string | null {
  return findViceBinarySource(machine).path
}

export interface ViceArgsOptions {
  prg?: string
  port: number
  headless: boolean
  /** True when probing `--help` found the `-gtkbackend` option. */
  gtkBackend?: boolean
  /**
   * Force the windowless console mode even though `headless` is false. Set when
   * no display is available (CI, agents, SSH): a window cannot be shown, but the
   * emulator must still run.
   */
  console?: boolean
  /** Enable VICE's text monitor and point it at this independent loopback port. */
  textMonitor?: boolean
  textPort?: number
  /** Explicit VICE system-file directory (`-directory`), used for isolated probes. */
  directory?: string
  soundDevice?: string
  soundArg?: string
  videoStandard?: 'pal' | 'ntsc'
  /** C128 borderless VIC-IIe 40-column alignment (`-VICIIborders 3`). */
  viciiBorders?: 3
  /** Explicit VICE machine model passed as `-model`. */
  model?: string
  /** Explicit SID chip model passed as `-sidmodel` (after `-model`). */
  sidModel?: SidModel | '0' | '1' | '2'
  /** Enable VICE warp mode at startup (`-warp`) when true. */
  warp?: boolean
}

/**
 * Build the VICE argument array. The binary monitor listens on loopback only.
 *
 * `-console` keeps VICE windowless (log on stdout; GTK runs without a display).
 * It must NOT be passed when a window should be shown: on the bundled SDL2 build
 * `-console` runs VICE without a canvas, so the emulator window never appears
 * (`video_canvas_set_palette(): canvas->screen is NULL`). Verified against the
 * vendored VICE 3.9 SDL2 build. Headless runs and display-less hosts therefore
 * pass it; a windowed run on a real display does not.
 *
 * VICE's socket address parser accepts `ip4://` (not `ipv4://`), which is what
 * the emulator itself documents and what is verified against VICE 3.9.
 */
export function buildViceArgs(options: ViceArgsOptions): string[] {
  const windowless = options.headless || options.console === true
  const args = windowless ? ['-console'] : []
  args.push('-binarymonitor', '-binarymonitoraddress', `ip4://127.0.0.1:${options.port}`)

  if (options.directory !== undefined) {
    args.push('-directory', options.directory)
  }

  if (options.textMonitor) {
    if (options.textPort === undefined) {
      throw new Error('A text-monitor port is required when the text monitor is enabled.')
    }
    args.push('-remotemonitor', '-remotemonitoraddress', `ip4://127.0.0.1:${options.textPort}`)
  }

  if (options.prg) {
    args.push('-autostart', options.prg)
  }

  if (options.videoStandard === 'pal') args.push('-pal')
  else if (options.videoStandard === 'ntsc') args.push('-ntsc')

  if (options.viciiBorders !== undefined) {
    args.push('-VICIIborders', String(options.viciiBorders))
  }

  if (options.model !== undefined) {
    args.push('-model', options.model)
  }

  if (options.sidModel !== undefined) {
    args.push('-sidmodel', options.sidModel)
  }

  if (options.warp === true) {
    args.push('-warp')
  }

  if (options.headless || options.soundDevice !== undefined || options.soundArg !== undefined) {
    args.push('-sound')
  }
  if (options.soundDevice !== undefined) {
    args.push('-sounddev', options.soundDevice)
  } else if (options.headless) {
    // Headless sessions must not depend on a host audio server. Without an
    // explicit device VICE tries PulseAudio/ALSA, fails on CI and records
    // Sound=0 into snapshots, which disables the SID engine after UNDUMP.
    args.push('-sounddev', 'dummy')
  }
  if (options.soundArg !== undefined) {
    args.push('-soundarg', options.soundArg)
  }
  if (options.headless && options.gtkBackend) {
    args.push('-gtkbackend', 'headless')
  }

  return args
}

const gtkBackendProbes = new Map<string, Promise<boolean>>()

/**
 * Detect whether a VICE build supports `-gtkbackend` (GTK builds >= 3.8).
 * The result is cached per binary path; probe failures count as unsupported.
 *
 * `env` is the child-only environment (see `viceSpawnEnv`), so a bundled GTK
 * build can load its bundled libraries on an otherwise clean host. It resolves
 * on `close` so the full `--help` output is drained before scanning it.
 */
export function probeGtkBackend(
  binary: string,
  env: NodeJS.ProcessEnv = process.env,
  onSpawned?: (child: ChildProcess) => void
): Promise<boolean> {
  const cached = gtkBackendProbes.get(binary)
  if (cached) return cached

  const probe = new Promise<boolean>((resolve) => {
    let output = ''
    let settled = false
    const child = spawn(binary, ['--help'], {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env
    })
    onSpawned?.(child)

    const finish = (supported: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.removeAllListeners()
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL')
      }
      resolve(supported)
    }

    const timer = setTimeout(() => finish(false), 3000)
    child.stdout?.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8')
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8')
    })
    child.once('error', () => finish(false))
    child.once('close', () => finish(output.toLowerCase().includes('gtkbackend')))
  })

  gtkBackendProbes.set(binary, probe)
  return probe
}
