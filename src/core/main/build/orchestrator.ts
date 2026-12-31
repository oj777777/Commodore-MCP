// SPDX-License-Identifier: GPL-3.0-or-later
import { readFile } from 'node:fs/promises'
import { extname, join } from 'node:path'
import type {
  BuildIdentity,
  BuildRequest,
  BuildResult,
  MachineId,
  Problem,
  ToolchainId,
  ViceStartOptions
} from '../../shared/types'
import type { ArtifactStore } from '../vice/artifacts'
import { storeBuild } from '../vice/buildStore'
import type { BasicTokenizer } from './adapters/petcat'
import {
  entryResolutionProblem,
  entryWarningProblem,
  prgUnreadableError,
  resolveEntryPoint
} from './entryPoint'
import { computeBuildIdentity } from './identity'
import type { ToolchainAdapter } from './toolchain'

export const KICKASS_UNSUPPORTED_MESSAGE =
  'Kick Assembler support arrives in the Phase 2 plan. Switch this project to 64tass in commodore-studio.json.'

/**
 * Optional build-identity metadata and immutable artifact store. Callers that
 * omit the store keep the v2 result shape unchanged (desktop and fake-toolchain
 * tests); the MCP session injects its store and product version.
 */
export interface BuildIdentityDeps {
  artifactStore?: ArtifactStore
  serverVersion?: string
  toolchainVersion?: string
  /** Test seam for deterministic createdAt metadata. */
  now?: () => Date
}

/** Dependency-injection seam: tests supply fakes, the main process the real tools. */
export interface BuildDeps extends BuildIdentityDeps {
  adapters: Map<ToolchainId, ToolchainAdapter>
  basic: BasicTokenizer
}

/**
 * Emulator options forwarded by Build & Run and Build & Debug to `startVice`.
 * Kept separate from the PRG/run-address seam so callers can opt into a video
 * standard, text monitor, sound capture or an explicit machine model.
 */
export interface BuildStartOptions {
  videoStandard?: 'pal' | 'ntsc'
  textMonitor?: boolean
  soundDevice?: string
  soundArg?: string
  model?: string
}

/** Options for Build & Run: no breakpoint, just an optional SYS entry address. */
export interface BuildAndRunStartOptions extends BuildStartOptions {
  machine: MachineId
  prgPath: string
  runAddress?: number
  /** Verified identity for the just-built PRG, forwarded to ViceSession.start. */
  build?: BuildIdentity
}

/** Build plus the emulator start/resume seams used by Build & Run. */
export interface BuildAndRunDeps extends BuildDeps {
  startVice(opts: BuildAndRunStartOptions): Promise<void>
  /** Resume a session that startVice left stopped (BASIC/AUTOSTART runs). */
  runVice(): Promise<void>
  /**
   * Stop any live emulator first. `startVice` is a no-op while a session is
   * alive, so without this a second Build & Run would keep showing the old PRG.
   */
  stopVice?: () => Promise<void>
}

/** Build plus the emulator start seam used by Build & Debug. */
export interface BuildAndDebugDeps extends BuildDeps {
  startVice(opts: ViceStartOptions): Promise<void>
  /** Restart a live emulator so Debug always loads the freshly built PRG. */
  stopVice?: () => Promise<void>
}

export function buildOutputDir(projectDir: string): string {
  return join(projectDir, 'build')
}

function isBasicEntry(entryFile: string): boolean {
  return extname(entryFile).toLowerCase() === '.bas'
}

function errorResult(file: string, message: string): BuildResult {
  const problem: Problem = { severity: 'error', file, line: 1, message }
  return { ok: false, problems: [problem], artifacts: {} }
}

/**
 * Build a project into `<projectDir>/build`.
 *
 * Pure orchestration: it never spawns processes itself. BASIC entry files go to
 * the tokenizer; everything else goes to the adapter registered for the
 * project's toolchain. An unregistered toolchain is a user-facing problem, not
 * a crash.
 */
export async function buildProject(req: BuildRequest, deps: BuildDeps): Promise<BuildResult> {
  const outDir = buildOutputDir(req.projectDir)

  if (isBasicEntry(req.entryFile) && req.runEntry !== undefined) {
    return {
      ok: false,
      problems: [
        entryResolutionProblem({
          code: 'bas-run-entry-incompatible',
          message:
            'runEntry cannot be used with a BASIC (.bas) entry source; remove runEntry and let BASIC RUN/autostart start the program',
          file: req.entryFile
        })
      ],
      artifacts: {}
    }
  }

  let result: BuildResult
  if (isBasicEntry(req.entryFile)) {
    result = await deps.basic.tokenize(req, outDir)
  } else {
    const adapter = deps.adapters.get(req.toolchain)
    if (!adapter) {
      return errorResult(req.entryFile, KICKASS_UNSUPPORTED_MESSAGE)
    }
    result = await adapter.assemble(req, outDir)
  }

  if (!result.ok) return result

  const prgPath = result.artifacts.prg
  if (!prgPath) {
    return {
      ok: false,
      problems: [
        ...result.problems,
        entryResolutionProblem(
          prgUnreadableError(req.entryFile, 'the successful build did not produce a PRG path')
        )
      ],
      artifacts: result.artifacts
    }
  }

  let prgBytes: Buffer
  try {
    prgBytes = await readFile(prgPath)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return {
      ok: false,
      problems: [
        ...result.problems,
        entryResolutionProblem(prgUnreadableError(req.entryFile, `"${prgPath}" (${detail})`))
      ],
      artifacts: result.artifacts
    }
  }

  const resolution = resolveEntryPoint({
    machine: req.machine,
    entryFile: req.entryFile,
    prgBytes,
    ...(result.artifacts.labels !== undefined ? { labels: result.artifacts.labels } : {}),
    ...(req.runEntry !== undefined ? { runEntry: req.runEntry } : {})
  })
  if (!resolution.ok) {
    return {
      ok: false,
      problems: [...result.problems, entryResolutionProblem(resolution.error)],
      artifacts: result.artifacts
    }
  }

  const resolvedEntry = resolution.entry
  const warningProblems = resolvedEntry.warnings.map((warning) =>
    entryWarningProblem(req.entryFile, warning)
  )
  let resolvedResult: BuildResult = {
    ...result,
    problems: [...result.problems, ...warningProblems],
    resolvedEntry
  }

  if (!deps.artifactStore) return resolvedResult

  const identity = computeBuildIdentity({
    projectDir: req.projectDir,
    entryFile: req.entryFile,
    machine: req.machine,
    toolchain: req.toolchain,
    prg: prgBytes,
    labels: result.artifacts.labels,
    ...(resolvedEntry.address !== null ? { entryAddress: resolvedEntry.address } : {}),
    ...(deps.toolchainVersion !== undefined ? { toolchainVersion: deps.toolchainVersion } : {}),
    ...(deps.now ? { createdAt: deps.now().toISOString() } : {}),
    ...(deps.serverVersion !== undefined ? { serverVersion: deps.serverVersion } : {})
  })
  if ((identity.entryAddress ?? null) !== resolvedEntry.address) {
    throw new Error(
      'Build entry invariant failed: BuildIdentity.entryAddress does not match resolvedEntry.address.'
    )
  }
  // storeBuild verifies and reuses an immutable stored build directory, but
  // the build response must report the freshly computed metadata (current
  // serverVersion/createdAt) rather than the timestamp of an older cached build.
  await storeBuild(deps.artifactStore, identity, prgBytes, result.artifacts.labels)

  resolvedResult = {
    ...resolvedResult,
    artifacts: { ...resolvedResult.artifacts, build: identity }
  }
  return resolvedResult
}

/**
 * Build then run the result in VICE without a debugger breakpoint. Assembly
 * entry labels become the `SYS` address; BASIC keeps autostart RUN semantics.
 * The binary monitor halts the CPU on connect, so a BASIC run is resumed
 * explicitly after start. A failed build (or a build with no PRG) never
 * reaches VICE.
 */
export async function buildAndRun(
  req: BuildRequest,
  deps: BuildAndRunDeps,
  startOptions: BuildStartOptions = {}
): Promise<BuildResult> {
  const result = await buildProject(req, deps)
  if (!result.ok || !result.artifacts.prg) return result

  const runAddress = result.resolvedEntry?.address ?? undefined
  // Rebuild + run must show the new binary, not whatever was loaded before.
  await deps.stopVice?.()
  await deps.startVice({
    machine: req.machine,
    prgPath: result.artifacts.prg,
    runAddress,
    ...(result.artifacts.build ? { build: result.artifacts.build } : {}),
    ...startOptions
  })

  // Assembly builds are started by `session.start` itself (READY + SYS +
  // resume) with no hidden entry barrier or runToEntry wait. BASIC starts
  // stopped and needs runVice() to feed RUN / resume the autostart program.
  if (runAddress === undefined) await deps.runVice()

  return result
}

/**
 * Build, then start the emulator behind the injected seam. A failed build never
 * reaches VICE; the client still receives the problems to display.
 */
export async function buildAndDebug(
  req: BuildRequest,
  deps: BuildAndDebugDeps,
  startOptions: BuildStartOptions = {}
): Promise<BuildResult> {
  const result = await buildProject(req, deps)
  if (!result.ok) return result

  const entryAddress = result.resolvedEntry?.address ?? undefined
  await deps.stopVice?.()
  await deps.startVice({
    machine: req.machine,
    prgPath: result.artifacts.prg,
    headless: false,
    breakpointAddr: entryAddress,
    runAddress: entryAddress,
    ...(result.artifacts.build ? { build: result.artifacts.build } : {}),
    ...startOptions
  })

  return result
}
