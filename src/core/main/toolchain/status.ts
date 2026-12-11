// SPDX-License-Identifier: GPL-3.0-or-later
import { spawn, type ChildProcess } from 'node:child_process'
import { basename, dirname, resolve } from 'node:path'
import type { MachineId, ToolchainEntry, ToolchainStatus, ToolSource } from '../../shared/types'
import { findPetcat } from '../build/adapters/petcat'
import { find64tass } from '../build/toolchain'
import { findC1541 } from '../disk/c1541'
import { findBundledTool, findViceBinarySource, VICE_BINARIES } from '../vice/discovery'
import { bundledViceShareDir, hasRomData, viceDataDir, viceSpawnEnv } from '../vice/roms'

// Long enough for a cold bundled binary under a loaded CI box; still bounded so
// the first-run status check can never hang on a broken tool.
const PROBE_TIMEOUT_MS = 8000
const TOOL_EXE = process.platform === 'win32' ? '.exe' : ''
const MACHINES = Object.keys(VICE_BINARIES) as MachineId[]

interface RelatedTool {
  path: string | null
  source: ToolSource
}

function samePath(a: string, b: string): boolean {
  return resolve(a) === resolve(b)
}

/** Classify a resolved path using the bundled/env candidates the finder used. */
function classifySource(
  path: string | null,
  bundled: string | null,
  envValue: string | undefined,
  envMayBeDirectory = false,
  related?: RelatedTool
): ToolSource {
  if (!path) return 'none'
  if (bundled && samePath(path, bundled)) return 'bundled'

  if (envValue) {
    if (samePath(path, envValue)) return 'env'
    if (envMayBeDirectory && samePath(dirname(path), envValue)) return 'env'
  }

  // VICE utilities live next to the emulator binary; inherit its source when
  // they were found that way (for example via COMMODORE_STUDIO_VICE_PATH).
  if (
    related?.path &&
    related.source !== 'none' &&
    samePath(dirname(path), dirname(related.path))
  ) {
    return related.source
  }

  return 'path'
}

function parseVersion(binary: string, output: string): string | undefined {
  const name = basename(binary).toLowerCase()
  if (name.includes('64tass')) {
    const match = output.match(/\bV(\d+\.\d+(?:\.\d+)*)/i)
    return match?.[1]
  }

  const match = output.match(/VICE\s+(\d+\.\d+(?:\.\d+)*)/i)
  return match?.[1]
}

/**
 * VICE utilities do not share one version flag: c1541 rejects `--version`
 * (it prints `command '-version' unrecognized`) and only answers `-version`;
 * petcat accepts both but prints its whole help banner for `--version`, so it
 * is asked with `-version` too. The emulators and 64tass use `--version`.
 */
function versionArgs(binary: string): string[] {
  const name = basename(binary).toLowerCase()
  return /^(?:c1541|petcat)(?:\.exe)?$/.test(name) ? ['-version'] : ['--version']
}

/**
 * Ask a tool for its version and return the parsed value. VICE emulators are
 * never started here; the probe exits immediately. Never rejects.
 *
 * The promise settles on `close` (not `exit`) because `close` fires only after
 * stdout/stderr are fully drained; resolving on `exit` dropped the tail of a
 * large banner and made concurrent probes intermittently lose versions. The
 * timeout still bounds a tool that hangs, and kills it before resolving.
 */
export function probeVersion(
  binary: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number = PROBE_TIMEOUT_MS
): Promise<string | undefined> {
  return new Promise<string | undefined>((resolveVersion) => {
    let output = ''
    let settled = false
    let child: ChildProcess | undefined

    const finish = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child?.removeAllListeners()
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL')
      }
      resolveVersion(parseVersion(binary, output))
    }

    const timer = setTimeout(finish, timeoutMs)
    try {
      child = spawn(binary, versionArgs(binary), {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env
      })
    } catch {
      finish()
      return
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8')
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8')
    })
    child.once('error', finish)
    child.once('close', finish)
  })
}

function entry(
  found: boolean,
  path: string | null,
  source: ToolSource,
  version: string | undefined,
  roms: boolean
): ToolchainEntry {
  const result: ToolchainEntry = { found, path, source, roms }
  if (version) result.version = version
  return result
}

function findViceSource(): RelatedTool {
  for (const machine of MACHINES) {
    const found = findViceBinarySource(machine)
    if (found.path) return found
  }
  return { path: null, source: 'none' }
}

function emptyStatus(roms: boolean): ToolchainStatus {
  const missing = (): ToolchainEntry => entry(false, null, 'none', undefined, roms)
  return { vice: missing(), tass: missing(), c1541: missing(), petcat: missing() }
}

/**
 * Inspect the Commodore toolchain without starting an emulator. Versions come
 * from bounded `--version` probes and are best effort; a tool is still reported
 * as found when that probe cannot produce a version string.
 *
 * Never throws: every lookup and probe failure degrades to `found: false` or a
 * missing version.
 */
export async function getToolchainStatus(): Promise<ToolchainStatus> {
  const roms =
    hasRomData(bundledViceShareDir()) || hasRomData(viceDataDir(process.platform, process.env))

  try {
    const vice = findViceSource()
    const tassPath = find64tass()
    const c1541Path = findC1541()
    const petcatPath = findPetcat()

    const tassBundled = findBundledTool(`64tass${TOOL_EXE}`)
    const c1541Bundled = findBundledTool(`vice/bin/c1541${TOOL_EXE}`)
    const petcatBundled = findBundledTool(`vice/bin/petcat${TOOL_EXE}`)

    const viceEnv = vice.path ? viceSpawnEnv(process.platform, vice.path, process.env) : process.env

    const [viceVersion, tassVersion, c1541Version, petcatVersion] = await Promise.all([
      vice.path ? probeVersion(vice.path, viceEnv) : Promise.resolve(undefined),
      tassPath ? probeVersion(tassPath, process.env) : Promise.resolve(undefined),
      c1541Path ? probeVersion(c1541Path, viceEnv) : Promise.resolve(undefined),
      petcatPath ? probeVersion(petcatPath, viceEnv) : Promise.resolve(undefined)
    ])

    return {
      vice: entry(Boolean(vice.path), vice.path, vice.source, viceVersion, roms),
      tass: entry(
        Boolean(tassPath),
        tassPath,
        classifySource(tassPath, tassBundled, process.env.COMMODORE_STUDIO_64TASS_PATH),
        tassVersion,
        roms
      ),
      c1541: entry(
        Boolean(c1541Path),
        c1541Path,
        classifySource(
          c1541Path,
          c1541Bundled,
          process.env.COMMODORE_STUDIO_C1541_PATH,
          true,
          vice
        ),
        c1541Version,
        roms
      ),
      petcat: entry(
        Boolean(petcatPath),
        petcatPath,
        classifySource(
          petcatPath,
          petcatBundled,
          process.env.COMMODORE_STUDIO_PETCAT_PATH,
          false,
          vice
        ),
        petcatVersion,
        roms
      )
    }
  } catch {
    return emptyStatus(roms)
  }
}
