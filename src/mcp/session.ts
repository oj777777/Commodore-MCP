// SPDX-License-Identifier: GPL-3.0-or-later
import { stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, isAbsolute, join, resolve } from 'node:path'
import type { ToolPermission } from '../core/shared/ai'
import type { BuildResult, MachineId, ProjectConfig, ToolchainId } from '../core/shared/types'
import type { ToolContext } from '../core/main/ai/tools/registry'
import { tass64Adapter } from '../core/main/build/adapters/64tass'
import { PetcatAdapter } from '../core/main/build/adapters/petcat'
import type { BuildAndRunDeps, BuildAndRunStartOptions } from '../core/main/build/orchestrator'
import type { ToolchainAdapter } from '../core/main/build/toolchain'
import { resolveInsideProject } from '../core/main/fs'
import { collectProjectFiles } from '../core/main/project/files'
import { loadConfig, setActiveProjectDir } from '../core/main/project/manager'
import { ArtifactStore } from '../core/main/vice/artifacts'
import { ViceControl } from '../core/main/vice/control'
import { sweepSessionOrphans } from '../core/main/vice/projectExport'
import { VICE_BUILD_CHANGE_EVENT, ViceSession } from '../core/main/vice/session'
import { SymbolIndex } from '../core/main/vice/symbols'
import { createTestReportRun, type TestReportRun } from '../core/main/vice/testReport'
import { SERVER_VERSION } from './version'

export const NO_PROJECT_MESSAGE = 'No project is open. Call project_open first.'
export const NO_SOURCE_MESSAGE = 'No source file to build. Pass --entry or create main.asm.'

const PROCESS_START_MS = Math.floor(Date.now() - process.uptime() * 1000)

export interface McpSessionOptions {
  projectDir?: string
  headless: boolean
  permissions: ReadonlySet<ToolPermission>
  entryFile?: string
  machine?: MachineId
  artifactDir?: string
  /** VICE video standard; defaults to PAL when the session does not name one. */
  videoStandard?: 'pal' | 'ntsc'
  /** Test seam: production owns one real ViceSession. */
  vice?: ViceSession
}

/**
 * The MCP server's single project + emulator session. It reuses the desktop
 * project config, build orchestrator and ViceSession unchanged; the extra
 * surface is permissions, entry resolution and the CPU-resume policy.
 */
export class McpSession {
  readonly vice: ViceSession
  /** Rebuilt by openProject so it never serves the previous project's files. */
  artifacts: ArtifactStore
  /** Timing, frame and execution facade shared by the v2 control tools. */
  readonly control: ViceControl
  private readonly headlessFlag: boolean
  private readonly permissionSet: ReadonlySet<ToolPermission>
  private readonly entryFile?: string
  private readonly machine?: MachineId
  private readonly artifactDir?: string
  private videoStandardValue: 'PAL' | 'NTSC'
  private projectDirValue: string | null = null
  private configValue: ProjectConfig | null = null
  private lastBuildValue: BuildResult | undefined
  private symbolIndex: SymbolIndex | undefined
  private activeTestReportRun: TestReportRun | null = null
  private orphanSweep: Promise<{ removed: string[]; warnings: string[] }>

  constructor(options: McpSessionOptions) {
    this.vice = options.vice ?? new ViceSession()
    this.headlessFlag = options.headless
    this.permissionSet = options.permissions
    this.entryFile = options.entryFile
    this.machine = options.machine
    this.artifactDir = options.artifactDir ? resolve(options.artifactDir) : undefined
    this.videoStandardValue = options.videoStandard === 'ntsc' ? 'NTSC' : 'PAL'
    this.artifacts = this.createArtifactStore(
      options.projectDir ? resolve(options.projectDir) : process.cwd()
    )
    this.orphanSweep = sweepSessionOrphans(this.artifacts.root, tmpdir(), PROCESS_START_MS)
    if (typeof this.vice.setArtifactStore === 'function') {
      this.vice.setArtifactStore(this.artifacts)
    }

    if (options.projectDir) {
      const dir = resolve(options.projectDir)
      this.activate(dir)
      setActiveProjectDir(dir)
    }

    this.control = new ViceControl({
      session: this.vice,
      artifacts: this.artifacts,
      machine: options.machine ?? this.configValue?.machine ?? 'c64',
      videoStandard: this.videoStandardValue
    })
  }

  get projectDir(): string | null {
    return this.projectDirValue
  }

  get config(): ProjectConfig | null {
    return this.configValue
  }

  get headless(): boolean {
    return this.headlessFlag
  }

  /** The video standard in use by the session and its control facade. */
  get videoStandard(): 'PAL' | 'NTSC' {
    return this.videoStandardValue
  }

  get permissions(): ReadonlySet<ToolPermission> {
    return this.permissionSet
  }

  /** Resolves after the startup sweep of stale owned temp entries completes. */
  waitForStartupCleanup(): Promise<{ removed: string[]; warnings: string[] }> {
    return this.orphanSweep
  }

  allows(permission: ToolPermission): boolean {
    return this.permissionSet.has(permission)
  }

  /** The last successful build; failed builds never replace it. */
  get lastBuild(): BuildResult | undefined {
    return this.lastBuildValue
  }

  /** Labels from the last successful build that supplied them. */
  get symbols(): SymbolIndex | undefined {
    return this.symbolIndex
  }

  /** The in-memory test_report run being collected, if any. */
  get activeTestReport(): TestReportRun | null {
    return this.activeTestReportRun
  }

  /**
   * Start an in-memory test report run. Only one run may be active at a time;
   * an unfinished run is never persisted and disappears on dispose/project switch.
   */
  startTestReportRun(options: {
    name?: string
    title?: string
    includeImages?: boolean
    maxArtifactBytes?: number
    now?: () => Date
    newId?: () => string
  }): TestReportRun {
    if (this.activeTestReportRun !== null) {
      throw new Error(
        `A test report run is already active (runId "${this.activeTestReportRun.runId}"); call finish or abort before starting another.`
      )
    }
    const run = createTestReportRun(options)
    this.activeTestReportRun = run
    return run
  }

  clearTestReportRun(): TestReportRun | null {
    const active = this.activeTestReportRun
    this.activeTestReportRun = null
    return active
  }

  /** Observe a completed tool call while a test_report run is active. */
  recordToolResult(toolName: string, args: unknown, value: unknown): void {
    const active = this.activeTestReportRun
    if (active === null) return
    try {
      active.recordToolResult(toolName, args, value)
    } catch {
      // Result collection must never break the tool call that produced it.
    }
  }

  /** Observe a failed tool call while a test_report run is active. */
  recordToolError(toolName: string, args: unknown, message: string): void {
    const active = this.activeTestReportRun
    if (active === null) return
    try {
      active.recordToolError(toolName, args, message)
    } catch {
      // Result collection must never break the tool call that produced it.
    }
  }

  /**
   * Record a completed build. Failures change nothing; a successful build
   * without labels keeps the previous symbol index so lookup still works.
   */
  recordBuild(result: BuildResult): void {
    if (!result.ok) return

    const previousId =
      this.lastBuildValue?.artifacts.build?.buildId ?? this.vice.runningBuild?.buildId
    this.lastBuildValue = result
    this.control.setBuild(result)
    const labels = result.artifacts.labels
    if (labels) this.symbolIndex = new SymbolIndex(labels)
    const nextId = result.artifacts.build?.buildId
    if (nextId !== undefined && nextId !== previousId && typeof this.vice.emit === 'function') {
      this.vice.emit(VICE_BUILD_CHANGE_EVENT)
    }
  }

  /**
   * Open a project, stopping a live emulator first so it can never outlive the
   * files it was started from.
   */
  async openProject(input: string): Promise<ProjectConfig> {
    const dir = resolve(input)
    if (this.vice.state !== 'idle') await this.vice.stop()
    if (typeof this.vice.clearStartOptions === 'function') {
      this.vice.clearStartOptions()
    }
    const config = this.activate(dir)
    setActiveProjectDir(dir)
    // Artifacts, the last build and its symbols belong to the project that
    // produced them; keep an explicit --artifact-dir override, but never let
    // the previous project's root or build state leak into the new one.
    this.artifacts = this.createArtifactStore(dir)
    this.orphanSweep = sweepSessionOrphans(this.artifacts.root, tmpdir(), PROCESS_START_MS)
    if (typeof this.vice.setArtifactStore === 'function') {
      this.vice.setArtifactStore(this.artifacts)
    }
    if (typeof this.vice.setRunningBuildState === 'function') {
      this.vice.setRunningBuildState(undefined)
    }
    this.control.setArtifacts(this.artifacts)
    this.control.reconfigure(config.machine, this.videoStandardValue)
    this.control.setBuild(undefined)
    this.lastBuildValue = undefined
    this.symbolIndex = undefined
    this.activeTestReportRun = null
    return config
  }

  context(): ToolContext {
    if (!this.projectDirValue || !this.configValue) throw new Error(NO_PROJECT_MESSAGE)
    return {
      projectDir: this.projectDirValue,
      config: this.configValue,
      session: this.vice
    }
  }

  /**
   * Resolve the file to build: an explicit request (the `--entry` default)
   * wins, then `main.asm`, then `main.bas`, then the only `.asm`/`.bas` file in
   * the project. An empty or ambiguous project is actionable, not a crash.
   */
  async resolveEntry(requested?: string): Promise<string> {
    const projectDir = this.requireProjectDir()
    const wanted = requested || this.entryFile
    if (wanted) {
      const target = isAbsolute(wanted) ? wanted : join(projectDir, wanted)
      return resolveInsideProject(target, projectDir)
    }

    const mainAsm = await this.existingFile(projectDir, 'main.asm')
    if (mainAsm) return mainAsm
    const mainBas = await this.existingFile(projectDir, 'main.bas')
    if (mainBas) return mainBas

    const sources = (await collectProjectFiles(projectDir)).filter((file) => {
      const extension = extname(file).toLowerCase()
      return extension === '.asm' || extension === '.bas'
    })
    if (sources.length !== 1) throw new Error(NO_SOURCE_MESSAGE)
    return join(projectDir, sources[0])
  }

  /**
   * Run a monitor operation and restore the CPU only when the emulator was
   * running before it. Monitor commands halt VICE, so a read must not leave the
   * program paused; a session that was already stopped stays stopped.
   */
  async withResume<T>(fn: () => Promise<T>): Promise<T> {
    const wasRunning = this.vice.state === 'running'
    let result: T
    try {
      result = await fn()
    } catch (error) {
      if (wasRunning) {
        // Keep the operation's error; a failing resume must not mask it.
        await this.vice.run().catch(() => undefined)
      }
      throw error
    }
    // The resume happens exactly once and is not retried if it fails.
    if (wasRunning) await this.vice.run()
    return result
  }

  buildDeps(): BuildAndRunDeps {
    const startVice = async (options: BuildAndRunStartOptions): Promise<void> => {
      // start() is a no-op while a session is live (running or stopped with a
      // client). Only a fresh spawn may replace geometry or clear the epoch.
      const restarted = this.vice.state !== 'starting' && !this.vice.live
      const videoStandard =
        options.videoStandard ?? (this.videoStandardValue === 'NTSC' ? 'ntsc' : 'pal')
      await this.vice.start({
        machine: options.machine,
        prgPath: options.prgPath,
        headless: this.headlessFlag,
        runAddress: options.runAddress,
        textMonitor: true,
        videoStandard,
        ...(options.build !== undefined ? { build: options.build } : {}),
        ...(options.soundDevice !== undefined ? { soundDevice: options.soundDevice } : {}),
        ...(options.soundArg !== undefined ? { soundArg: options.soundArg } : {}),
        ...(options.model !== undefined ? { model: options.model } : {})
      })
      if (!restarted) return
      this.videoStandardValue = videoStandard === 'ntsc' ? 'NTSC' : 'PAL'
      this.control.reconfigure(options.machine, this.videoStandardValue)
      try {
        // Remote-monitor commands halt the CPU; resume a machine that start()
        // left running (the run path) once the stopwatch epoch is reset.
        await this.withResume(() => this.control.resetEpoch())
      } catch (error) {
        // The emulator is already running; a missing text monitor only leaves
        // cycles relative to its boot epoch, so start must still succeed.
        console.warn('Could not reset the VICE stopwatch epoch:', error)
      }
    }

    return {
      adapters: new Map<ToolchainId, ToolchainAdapter>([['64tass', tass64Adapter]]),
      basic: new PetcatAdapter(),
      artifactStore: this.artifacts,
      serverVersion: SERVER_VERSION,
      startVice,
      runVice: () => this.vice.run(),
      stopVice: () => this.vice.stop()
    }
  }

  async dispose(): Promise<void> {
    this.activeTestReportRun = null
    await this.vice.stop()
  }

  private activate(dir: string): ProjectConfig {
    const loaded = loadConfig(dir)
    const config = this.machine ? { ...loaded, machine: this.machine } : loaded
    this.projectDirValue = dir
    this.configValue = config
    return config
  }

  private createArtifactStore(projectDir: string): ArtifactStore {
    return new ArtifactStore({
      projectDir,
      root: this.artifactDir,
      projectWrite: this.permissionSet.has('write')
    })
  }

  private requireProjectDir(): string {
    if (!this.projectDirValue) throw new Error(NO_PROJECT_MESSAGE)
    return this.projectDirValue
  }

  /** A default entry file must exist and stay confined (no symlink escape). */
  private async existingFile(projectDir: string, name: string): Promise<string | null> {
    try {
      const target = await resolveInsideProject(join(projectDir, name), projectDir)
      return (await stat(target)).isFile() ? target : null
    } catch {
      return null
    }
  }
}
