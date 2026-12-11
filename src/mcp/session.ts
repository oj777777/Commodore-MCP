// SPDX-License-Identifier: GPL-3.0-or-later
import { stat } from 'node:fs/promises'
import { extname, isAbsolute, join, resolve } from 'node:path'
import type { ToolPermission } from '../core/shared/ai'
import type { MachineId, ProjectConfig, ToolchainId } from '../core/shared/types'
import type { ToolContext } from '../core/main/ai/tools/registry'
import { tass64Adapter } from '../core/main/build/adapters/64tass'
import { PetcatAdapter } from '../core/main/build/adapters/petcat'
import type { BuildAndRunDeps, BuildAndRunStartOptions } from '../core/main/build/orchestrator'
import type { ToolchainAdapter } from '../core/main/build/toolchain'
import { resolveInsideProject } from '../core/main/fs'
import { collectProjectFiles } from '../core/main/project/files'
import { loadConfig, setActiveProjectDir } from '../core/main/project/manager'
import { ViceSession } from '../core/main/vice/session'

export const NO_PROJECT_MESSAGE = 'No project is open. Call project_open first.'
export const NO_SOURCE_MESSAGE = 'No source file to build. Pass --entry or create main.asm.'

export interface McpSessionOptions {
  projectDir?: string
  headless: boolean
  permissions: ReadonlySet<ToolPermission>
  entryFile?: string
  machine?: MachineId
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
  private readonly headlessFlag: boolean
  private readonly permissionSet: ReadonlySet<ToolPermission>
  private readonly entryFile?: string
  private readonly machine?: MachineId
  private projectDirValue: string | null = null
  private configValue: ProjectConfig | null = null

  constructor(options: McpSessionOptions) {
    this.vice = options.vice ?? new ViceSession()
    this.headlessFlag = options.headless
    this.permissionSet = options.permissions
    this.entryFile = options.entryFile
    this.machine = options.machine

    if (options.projectDir) {
      const dir = resolve(options.projectDir)
      this.activate(dir)
      setActiveProjectDir(dir)
    }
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

  get permissions(): ReadonlySet<ToolPermission> {
    return this.permissionSet
  }

  allows(permission: ToolPermission): boolean {
    return this.permissionSet.has(permission)
  }

  /**
   * Open a project, stopping a live emulator first so it can never outlive the
   * files it was started from.
   */
  async openProject(input: string): Promise<ProjectConfig> {
    const dir = resolve(input)
    if (this.vice.state !== 'idle') await this.vice.stop()
    const config = this.activate(dir)
    setActiveProjectDir(dir)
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
      await this.vice.start({
        machine: options.machine,
        prgPath: options.prgPath,
        headless: this.headlessFlag,
        runAddress: options.runAddress
      })
    }

    return {
      adapters: new Map<ToolchainId, ToolchainAdapter>([['64tass', tass64Adapter]]),
      basic: new PetcatAdapter(),
      startVice,
      runVice: () => this.vice.run(),
      stopVice: () => this.vice.stop()
    }
  }

  async dispose(): Promise<void> {
    await this.vice.stop()
  }

  private activate(dir: string): ProjectConfig {
    const loaded = loadConfig(dir)
    const config = this.machine ? { ...loaded, machine: this.machine } : loaded
    this.projectDirValue = dir
    this.configValue = config
    return config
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
