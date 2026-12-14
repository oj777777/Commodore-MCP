// SPDX-License-Identifier: GPL-3.0-or-later
import { extname, join } from 'node:path'
import type {
  BuildRequest,
  BuildResult,
  MachineId,
  Problem,
  ToolchainId,
  ViceStartOptions
} from '../../shared/types'
import type { BasicTokenizer } from './adapters/petcat'
import type { ToolchainAdapter } from './toolchain'

export const KICKASS_UNSUPPORTED_MESSAGE =
  'Kick Assembler support arrives in the Phase 2 plan. Switch this project to 64tass in commodore-studio.json.'

/** Dependency-injection seam: tests supply fakes, the main process the real tools. */
export interface BuildDeps {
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

  if (isBasicEntry(req.entryFile)) {
    return deps.basic.tokenize(req, outDir)
  }

  const adapter = deps.adapters.get(req.toolchain)
  if (!adapter) {
    return errorResult(req.entryFile, KICKASS_UNSUPPORTED_MESSAGE)
  }

  return adapter.assemble(req, outDir)
}

/**
 * Entry point for Build & Debug: `main` wins, otherwise the first label in the
 * generated label file. Undefined when the build produced no labels (BASIC).
 */
function breakpointFromLabels(labels?: Record<string, number>): number | undefined {
  if (!labels) return undefined
  if (labels.main !== undefined) return labels.main
  const firstName = Object.keys(labels)[0]
  return firstName === undefined ? undefined : labels[firstName]
}

/**
 * BASIC PRGs autostart with RUN and need no SYS. Assembly builds have no BASIC
 * stub, so the entry label is fed to SYS once the READY prompt appears.
 */
function runAddressFromLabels(
  entryFile: string,
  labels?: Record<string, number>
): number | undefined {
  if (isBasicEntry(entryFile)) return undefined
  return breakpointFromLabels(labels)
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

  const runAddress = runAddressFromLabels(req.entryFile, result.artifacts.labels)
  // Rebuild + run must show the new binary, not whatever was loaded before.
  await deps.stopVice?.()
  await deps.startVice({
    machine: req.machine,
    prgPath: result.artifacts.prg,
    runAddress,
    ...startOptions
  })

  // Assembly builds are resumed by startVice itself (READY + SYS + resume);
  // BASIC autostart only loads/runs once the CPU is resumed.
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

  await deps.stopVice?.()
  await deps.startVice({
    machine: req.machine,
    prgPath: result.artifacts.prg,
    headless: false,
    breakpointAddr: breakpointFromLabels(result.artifacts.labels),
    runAddress: runAddressFromLabels(req.entryFile, result.artifacts.labels),
    ...startOptions
  })

  return result
}
