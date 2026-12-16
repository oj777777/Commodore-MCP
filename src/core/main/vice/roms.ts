// SPDX-License-Identifier: GPL-3.0-or-later
import { randomUUID } from 'node:crypto'
import {
  copyFileSync,
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import type { MachineId } from '../../shared/types'

/** Canonical VICE ROM/data directories bundled by the vendoring step. */
export const ROM_DIRECTORIES = ['C64', 'C128', 'VIC20', 'PET', 'PLUS4', 'DRIVES', 'common'] as const

const MACHINE_ROM_DIRECTORIES: Record<MachineId, string> = {
  c64: 'C64',
  c128: 'C128',
  vic20: 'VIC20',
  pet: 'PET',
  plus4: 'PLUS4'
}

export interface RomInstallResult {
  /** True only when this call actually created at least one file. */
  installed: boolean
  /** Number of files created by this call. */
  copied: number
}

function homeDir(env: NodeJS.ProcessEnv): string {
  const home = env.HOME?.trim() || env.USERPROFILE?.trim()
  if (home) return home
  try {
    return homedir()
  } catch {
    return ''
  }
}

function absoluteOrUndefined(value: string | undefined): string | undefined {
  if (!value) return undefined
  const trimmed = value.trim()
  if (!trimmed || !isAbsolute(trimmed)) return undefined
  return trimmed
}

/**
 * Resolve VICE's per-user data directory for a platform, matching what VICE
 * itself consults on first run:
 * - linux: `$XDG_DATA_HOME/vice`, falling back to `$HOME/.local/share/vice`
 * - win32: `%APPDATA%\vice`, falling back to `%USERPROFILE%\AppData\Roaming\vice`
 * - darwin: `$XDG_DATA_HOME/vice`, falling back to `$HOME/.local/share/vice`
 *   (the macOS SDL build uses the XDG layout, not Application Support)
 *
 * Never throws; empty or relative environment values fall through to the next
 * sensible location, and an unresolvable home degrades to a relative path.
 */
export function viceDataDir(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): string {
  try {
    const home = homeDir(env)

    if (platform === 'win32') {
      const appData = absoluteOrUndefined(env.APPDATA)
      const base = appData ?? (home ? join(home, 'AppData', 'Roaming') : '')
      return join(base, 'vice')
    }

    // macOS SDL builds and every other Unix-like platform use the XDG layout.
    // VICE resolves $XDG_DATA_HOME when set, then $HOME/.local/share.
    const xdg = absoluteOrUndefined(env.XDG_DATA_HOME)
    const base = xdg ?? (home ? join(home, '.local', 'share') : '')
    return join(base, 'vice')
  } catch {
    return 'vice'
  }
}

/** The vendored VICE data tree inside a packaged app's `resources/tools`. */
export function bundledViceShareDir(_platform: NodeJS.Platform = process.platform): string {
  return ''
}

function isDirectory(candidate: string): boolean {
  try {
    return statSync(candidate).isDirectory()
  } catch {
    return false
  }
}

function pathExists(candidate: string): boolean {
  try {
    lstatSync(candidate)
    return true
  } catch {
    return false
  }
}

export interface EnsureRomDataOptions {
  /** Injectable for tests; defaults to the real filesystem operations. */
  copyFile?: (source: string, destination: string) => void
}

/** A same-directory temp name, so rename can never cross filesystems. */
function romTempPathFor(destination: string): string {
  return join(dirname(destination), `.${basename(destination)}.tmp-${randomUUID()}`)
}

/**
 * Install the bundled ROM/data tree into VICE's user data directory.
 *
 * Only missing files are created: an existing file (including a newer ROM set
 * the user installed) is never overwritten, so repeated calls are idempotent
 * and report `{ installed: false, copied: 0 }`. A missing bundled tree leaves
 * the user directory untouched and returns the same shape instead of throwing.
 *
 * Each file is copied to a temp name in the destination directory and renamed
 * into place only once the copy and chmod succeed. A killed or disk-full copy
 * therefore leaves at most a `.name.tmp-<uuid>` file, never a truncated ROM
 * under the real name that later runs would treat as already installed.
 */
export function ensureRomData(
  bundledDir: string,
  dataDir: string = viceDataDir(),
  options: EnsureRomDataOptions = {}
): RomInstallResult {
  if (!bundledDir || !isDirectory(bundledDir)) return { installed: false, copied: 0 }

  const copyFile = options.copyFile ?? copyFileSync
  let copied = 0

  const walk = (relative: string): void => {
    const source = relative ? join(bundledDir, relative) : bundledDir
    const destination = relative ? join(dataDir, relative) : dataDir

    try {
      mkdirSync(destination, { recursive: true, mode: 0o755 })
    } catch {
      return
    }

    let entries
    try {
      entries = readdirSync(source, { withFileTypes: true })
    } catch {
      return
    }

    for (const entry of entries) {
      const childRelative = relative ? join(relative, entry.name) : entry.name
      const childSource = join(bundledDir, childRelative)
      const childDestination = join(dataDir, childRelative)

      if (entry.isDirectory()) {
        walk(childRelative)
        continue
      }

      if (!entry.isFile() || pathExists(childDestination)) continue

      const temp = romTempPathFor(childDestination)
      try {
        mkdirSync(dirname(childDestination), { recursive: true, mode: 0o755 })
        copyFile(childSource, temp)
        chmodSync(temp, 0o644)
        // Re-check just before the rename: a user file that appeared while the
        // copy ran must still win.
        if (pathExists(childDestination)) {
          rmSync(temp, { force: true })
          continue
        }
        renameSync(temp, childDestination)
        copied += 1
      } catch {
        // A single unreadable file must not abort installing the rest. Remove
        // our partial temp so only complete files can ever appear, and the
        // next run retries the missing destination.
        try {
          rmSync(temp, { force: true })
        } catch {
          // Nothing more we can do; the temp has a unique name and is harmless.
        }
      }
    }
  }

  walk('')
  return { installed: copied > 0, copied }
}

function dirContainsBin(dir: string): boolean {
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.toLowerCase().endsWith('.bin')) return true
      if (entry.isDirectory() && dirContainsBin(join(dir, entry.name))) return true
    }
  } catch {
    return false
  }
  return false
}

/** True when `dir` holds at least one ROM `.bin` inside the canonical tree. */
export function hasRomData(dir: string): boolean {
  if (!dir) return false
  try {
    if (!statSync(dir).isDirectory()) return false
    return ROM_DIRECTORIES.some((name) => dirContainsBin(join(dir, name)))
  } catch {
    return false
  }
}

/** True when `dir` holds ROM `.bin` data for a specific required machine. */
export function hasMachineRomData(dir: string, machine: MachineId): boolean {
  if (!dir) return false
  try {
    if (!statSync(dir).isDirectory()) return false
    return dirContainsBin(join(dir, MACHINE_ROM_DIRECTORIES[machine]))
  } catch {
    return false
  }
}

/**
 * Environment for a VICE child process. On Linux the bundled `vice/lib`
 * directory is prepended to any existing `LD_LIBRARY_PATH`. On Windows and
 * macOS the base environment is copied unchanged (VICE finds its own DLLs or
 * frameworks there). Every platform returns a fresh object, never `base`
 * itself, so a caller can add child-only values without mutating its input.
 *
 * Callers must pass this as a child's env; never assign it to `process.env`,
 * or desktop itself would load the bundled libX11/libsystemd.
 */
export function viceSpawnEnv(
  platform: NodeJS.Platform,
  viceBinPath: string,
  base: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  if (platform !== 'linux') return { ...base }

  const libDir = resolve(dirname(viceBinPath), '..', 'lib')
  const existing = base.LD_LIBRARY_PATH
  return {
    ...base,
    LD_LIBRARY_PATH: existing ? `${libDir}:${existing}` : libDir
  }
}
