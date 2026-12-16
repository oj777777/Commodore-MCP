// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * `commodore-studio-mcp doctor` diagnostics: validates the host, project
 * configuration and entry, toolchain (VICE, 64tass, petcat), ROM data,
 * display viability and artifact root, with optional `--smoke` build +
 * temporary headless VICE handshake and explicit `--check-download`
 * connectivity probe.
 *
 * Doctor is read-only with respect to the project: it never writes into the
 * project directory, never mutates client configuration and restores all
 * global state it touches. Temporary files and isolated VICE HOME/XDG trees
 * live under the per-user cache `tmp/` directory and are removed in `finally`;
 * newly created empty cache parents are removed while pre-existing directories
 * are kept. Smoke-build compiler process groups and temporary VICE children
 * are terminated in `finally` and on SIGINT/SIGTERM.
 */
import { Buffer } from 'node:buffer'
import type { ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  accessSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  rmdirSync,
  statSync,
  statfsSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { createTass64Adapter } from '../core/main/build/adapters/64tass'
import { PetcatAdapter } from '../core/main/build/adapters/petcat'
import { buildProject as buildProjectImpl } from '../core/main/build/orchestrator'
import type { RunProcessOptions } from '../core/main/build/run'
import type { ToolchainAdapter } from '../core/main/build/toolchain'
import { loadConfig as loadConfigImpl, ProjectError } from '../core/main/project/manager'
import { probeVersion as probeVersionImpl } from '../core/main/toolchain/status'
import { ArtifactStore, defaultArtifactRoot } from '../core/main/vice/artifacts'
import { ViceClient, type ViceClientOptions, type ViceInfo } from '../core/main/vice/client'
import { ViceControl, type TimingSnapshot } from '../core/main/vice/control'
import { hasMachineRomData, viceDataDir, viceSpawnEnv } from '../core/main/vice/roms'
import { ViceSession, type ViceSessionClient } from '../core/main/vice/session'
import {
  spawnVice as spawnViceImpl,
  type SpawnViceOptions,
  type SpawnViceResult
} from '../core/main/vice/spawn'
import type { TextMonitorClient } from '../core/main/vice/textMonitor'
import { normaliseRegisters } from '../core/shared/registers'
import type { BuildRequest, BuildResult, MachineId, ProjectConfig } from '../core/shared/types'
import {
  ActiveRunResources,
  CONFIG_FILE_NAME,
  MIN_NODE_VERSION,
  MIN_VICE_VERSION,
  RECOMMENDED_VICE_VERSION,
  compareSemver,
  defaultSignalHost,
  installInitSignalHandlers,
  isNodeVersionSupported,
  isSupportedPlatform,
  parseSemver,
  terminateSmokeChild,
  type BuildDepsLike,
  type InitSignalHost
} from './init'
import { TOOLCHAIN_VERSION, pathDirs, resolveToolchain, toolchainReleaseBaseUrl } from './toolchain'
import { SERVER_VERSION } from './version'

export const DOCTOR_SCHEMA_VERSION = 1

export const DEFAULT_CHECK_IDS = [
  'node',
  'platform',
  'version',
  'vice',
  'vice-version',
  'vice-monitor',
  'roms',
  'display',
  '64tass',
  'petcat',
  'config',
  'entry',
  'artifact-root'
] as const

export const SMOKE_CHECK_IDS = ['smoke-build', 'smoke-handshake'] as const
export const DOWNLOAD_CHECK_ID = 'download'

export type DoctorCheckStatus = 'ok' | 'warn' | 'fail'

export interface DoctorCheck {
  id: string
  status: DoctorCheckStatus
  message: string
  remediation: string
  details?: Record<string, unknown>
}

export interface DoctorSummary {
  schemaVersion: 1
  command: 'doctor'
  ok: boolean
  version: string
  platform: string
  checks: DoctorCheck[]
  timestamp: string
}

export interface DoctorOptions {
  projectDir?: string
  machine?: MachineId
  entryFile?: string
  toolchainDir?: string
  artifactDir?: string
  smoke: boolean
  json: boolean
  checkDownload?: boolean
}

export interface DoctorIO {
  stdout: (text: string) => void
  stderr: (text: string) => void
}

export interface DoctorToolLocation {
  path: string
  source: string
}

export interface DoctorToolLookupContext {
  flag?: string
  env: NodeJS.ProcessEnv
  platform: NodeJS.Platform
  cwd: string
  machine: MachineId
  vicePath?: string
  viceSource?: string
}

export interface ViceMonitorProbeOptions {
  viceBinary: string
  machine: MachineId
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
  timeoutMs: number
  /** Temp tree owned by doctor; when present, probe child state lives under it. */
  tempDir?: string
}

export interface ViceMonitorProbeResult {
  ok: boolean
  version?: string
  binaryMonitor?: boolean
  durationMs?: number
  error?: string
}

export interface ViceMonitorProbeClient {
  ping(): Promise<void>
  getViceInfo(): Promise<ViceInfo>
  quit(): Promise<void>
  quitVice?(): Promise<void>
}

export interface ViceMonitorProbeDeps {
  spawnVice?: (options: SpawnViceOptions) => Promise<SpawnViceResult>
  connect?: (options: ViceClientOptions) => Promise<ViceMonitorProbeClient>
  onSpawnedChild?: (child: ChildProcess) => void
}

export interface DoctorDisplayProbeContext {
  platform: NodeJS.Platform
  arch: string
  env: NodeJS.ProcessEnv
}

export interface DoctorDisplayProbeResult {
  status: DoctorCheckStatus
  message: string
  remediation: string
  details?: Record<string, unknown>
}

export interface DownloadProbeContext {
  platform: NodeJS.Platform
  arch: string
  env: NodeJS.ProcessEnv
  timeoutMs: number
  fetch?: typeof fetch
}

export interface DownloadProbeResult {
  ok: boolean
  message?: string
  error?: string
  checksum?: string
  url?: string
}

export interface DoctorSmokeBuildContext {
  projectDir: string
  stagingDir: string
  entry: { absolute: string; relative: string; kind: 'asm' | 'basic' }
  machine: MachineId
  toolchain: '64tass'
  tassPath?: string
  petcatPath?: string
}

export interface DoctorSmokeHandshakeOptions {
  machine: MachineId
  prgPath: string
  viceBinary: string
  tempDir: string
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
  timeoutMs: number
  settleDelayMs?: number
}

export interface DoctorSmokeHandshakeResult {
  ran: true
  ok: boolean
  durationMs: number
  viceVersion?: string
  binaryMonitor?: boolean
  textMonitor?: boolean
  cycleCount?: TimingSnapshot | null
  registers?: { pc: number; rasterLine: number; rasterCycle: number }
  warnings: string[]
  error?: string
}

export interface DoctorSmokeHandshakeDeps {
  spawnVice?: (options: SpawnViceOptions) => Promise<SpawnViceResult>
  connect?: (options: ViceClientOptions) => Promise<ViceSessionClient>
  connectText?: (port: number) => Promise<TextMonitorClient>
  readPrgFile?: (path: string) => Buffer
  onSpawnedChild?: (child: ChildProcess) => void
  sleep?: (ms: number) => Promise<void>
}

export interface DoctorSmokeControl {
  trackChild(child: ChildProcess): void
}

export interface DoctorDeps {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  arch?: string
  nodeVersion?: string
  cwd?: string
  now?: () => number
  versionRoot?: string
  signalHost?: InitSignalHost
  findVice?: (context: DoctorToolLookupContext) => DoctorToolLocation | string | null | undefined
  findTass?: (context: DoctorToolLookupContext) => DoctorToolLocation | string | null | undefined
  findPetcat?: (context: DoctorToolLookupContext) => DoctorToolLocation | string | null | undefined
  probeVersion?: (binary: string, env: NodeJS.ProcessEnv) => Promise<string | undefined>
  probeViceMonitor?: (
    options: ViceMonitorProbeOptions
  ) => Promise<ViceMonitorProbeResult> | ViceMonitorProbeResult
  probeDisplay?: (
    context: DoctorDisplayProbeContext
  ) => Promise<DoctorDisplayProbeResult> | DoctorDisplayProbeResult
  probeDownload?: (
    context: DownloadProbeContext
  ) => Promise<DownloadProbeResult> | DownloadProbeResult
  loadConfig?: (dir: string) => ProjectConfig
  buildProject?: (request: BuildRequest, deps: BuildDepsLike) => Promise<BuildResult>
  runSmokeHandshake?: (
    options: DoctorSmokeHandshakeOptions,
    control?: DoctorSmokeControl
  ) => Promise<DoctorSmokeHandshakeResult> | DoctorSmokeHandshakeResult
  defaultArtifactRoot?: (projectDir: string) => string
  monitorTimeoutMs?: number
  smokeBuildTimeoutMs?: number
  smokeTimeoutMs?: number
  settleDelayMs?: number
  downloadTimeoutMs?: number
  fetch?: typeof fetch
}

interface ConfigRead {
  path: string
  config?: ProjectConfig
  error?: string
  missing?: boolean
  malformed?: boolean
  code?: string
}

type EntryResolution =
  | {
      ok: true
      absolute: string
      relative: string
      kind: 'asm' | 'basic'
      source: 'flag' | 'default' | 'detected'
    }
  | {
      ok: false
      message: string
      remediation: string
      kind?: 'asm' | 'basic'
    }

interface DoctorContext {
  options: DoctorOptions
  deps: DoctorDeps
  env: NodeJS.ProcessEnv
  platform: NodeJS.Platform
  arch: string
  cwd: string
  projectDir: string
  now: () => number
  machine: MachineId
  configRead: ConfigRead
  config?: ProjectConfig
  entry: EntryResolution
  entryIsBasic: boolean
  vice?: DoctorToolLocation
  tass?: DoctorToolLocation
  petcat?: DoctorToolLocation
}

const MACHINE_VICE_BINARIES: Record<MachineId, string> = {
  c64: 'x64sc',
  c128: 'x128',
  vic20: 'xvic',
  pet: 'xpet',
  plus4: 'xplus4'
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function oneSentence(message: string): string {
  const trimmed = message.trim()
  if (trimmed.length === 0) return 'The operation failed.'
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`
}

export function doctorFailureMessage(error: unknown): string {
  return oneSentence(errorMessage(error))
}

export function formatDoctorFailureJson(message: string): string {
  return `${JSON.stringify(
    {
      schemaVersion: DOCTOR_SCHEMA_VERSION,
      command: 'doctor',
      ok: false,
      error: message
    },
    null,
    2
  )}\n`
}

function exeName(base: string, platform: NodeJS.Platform): string {
  return platform === 'win32' ? `${base}.exe` : base
}

function viceBinaryName(machine: MachineId, platform: NodeJS.Platform): string {
  return exeName(MACHINE_VICE_BINARIES[machine], platform)
}

const KNOWN_VICE_BINARY_BASENAMES = new Set(
  Object.values(MACHINE_VICE_BINARIES).map((name) => name.toLowerCase())
)

function isKnownOtherViceBinary(path: string, expectedBase: string): boolean {
  const name = basename(path)
    .replace(/\.exe$/i, '')
    .toLowerCase()
  return KNOWN_VICE_BINARY_BASENAMES.has(name) && name !== expectedBase.toLowerCase()
}

/** Existing ancestors (deepest first) that would be created by mkdir -p. */
function missingAncestors(path: string): string[] {
  const missing: string[] = []
  let current = resolve(path)
  while (!existsSync(current)) {
    missing.unshift(current)
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return missing
}

/** Remove only newly created empty directories, deepest first. */
function removeEmptyCreatedDirs(dirs: string[]): void {
  for (const dir of [...dirs].reverse()) {
    try {
      rmdirSync(dir)
    } catch {
      // Already removed, non-empty, or concurrently reused.
    }
  }
}

function isExecutableFile(path: string, platform: NodeJS.Platform): boolean {
  try {
    if (!statSync(path).isFile()) return false
    if (platform !== 'win32' && process.platform !== 'win32') {
      accessSync(path, constants.X_OK)
    }
    return true
  } catch {
    return false
  }
}

function homeDir(env: NodeJS.ProcessEnv): string {
  const fromEnv = env.HOME?.trim() || env.USERPROFILE?.trim()
  if (fromEnv) return fromEnv
  try {
    return homedir()
  } catch {
    return ''
  }
}

function cacheBaseDir(env: NodeJS.ProcessEnv): string {
  const xdg = env.XDG_CACHE_HOME?.trim()
  return xdg && isAbsolute(xdg) ? xdg : join(homeDir(env), '.cache')
}

function toolchainCacheDir(env: NodeJS.ProcessEnv): string {
  return join(cacheBaseDir(env), 'commodore-studio', 'toolchain', TOOLCHAIN_VERSION)
}

function candidateToolchainRoots(
  context: DoctorToolLookupContext
): Array<{ root: string; source: string }> {
  const roots: Array<{ root: string; source: string }> = []
  if (context.flag) roots.push({ root: resolve(context.cwd, context.flag), source: 'flag' })
  const fromEnv = context.env.COMMODORE_STUDIO_TOOLCHAIN?.trim()
  if (fromEnv) roots.push({ root: resolve(context.cwd, fromEnv), source: 'env' })
  roots.push({ root: toolchainCacheDir(context.env), source: 'cache' })
  roots.push({
    root: join(resolve(context.cwd), 'vendor', 'tools', context.platform),
    source: 'checkout'
  })
  return roots
}

function defaultFindVice(context: DoctorToolLookupContext): DoctorToolLocation | null {
  const expected = viceBinaryName(context.machine, context.platform)
  const direct = context.env.COMMODORE_STUDIO_VICE_PATH?.trim()
  if (direct) {
    // The documented override wins over every toolchain/PATH source. A set but
    // unusable override is reported as missing rather than silently ignored.
    if (isExecutableFile(direct, context.platform)) {
      if (!isKnownOtherViceBinary(direct, MACHINE_VICE_BINARIES[context.machine])) {
        return { path: direct, source: 'env' }
      }
      const sibling = join(dirname(direct), expected)
      if (isExecutableFile(sibling, context.platform)) return { path: sibling, source: 'env' }
      return null
    }
    const candidate = join(direct, expected)
    if (isExecutableFile(candidate, context.platform)) return { path: candidate, source: 'env' }
    return null
  }
  try {
    const toolchain = resolveToolchain({
      ...(context.flag ? { flag: context.flag } : {}),
      env: context.env,
      platform: context.platform,
      checkoutRoot: context.cwd
    })
    const path = join(toolchain.viceBinDir, expected)
    if (isExecutableFile(path, context.platform)) return { path, source: toolchain.source }
  } catch {
    // Fall through to the individual binary locator so a missing 64tass does
    // not hide an installed emulator.
  }
  for (const candidate of candidateToolchainRoots(context)) {
    const path = join(candidate.root, 'vice', 'bin', expected)
    if (isExecutableFile(path, context.platform)) return { path, source: candidate.source }
  }
  for (const dir of pathDirs(context.env.PATH, context.platform)) {
    const path = join(dir, expected)
    if (isExecutableFile(path, context.platform)) return { path, source: 'path' }
  }
  return null
}

function defaultFindTass(context: DoctorToolLookupContext): DoctorToolLocation | null {
  const direct = context.env.COMMODORE_STUDIO_64TASS_PATH?.trim()
  if (direct) {
    if (isExecutableFile(direct, context.platform)) return { path: direct, source: 'env' }
    return null
  }
  try {
    const toolchain = resolveToolchain({
      ...(context.flag ? { flag: context.flag } : {}),
      env: context.env,
      platform: context.platform,
      checkoutRoot: context.cwd
    })
    if (isExecutableFile(toolchain.tassPath, context.platform)) {
      return { path: toolchain.tassPath, source: toolchain.source }
    }
  } catch {
    // Locate 64tass independently below.
  }
  for (const candidate of candidateToolchainRoots(context)) {
    const path = join(candidate.root, exeName('64tass', context.platform))
    if (isExecutableFile(path, context.platform)) return { path, source: candidate.source }
  }
  for (const dir of pathDirs(context.env.PATH, context.platform)) {
    const path = join(dir, exeName('64tass', context.platform))
    if (isExecutableFile(path, context.platform)) return { path, source: 'path' }
  }
  return null
}

function defaultFindPetcat(context: DoctorToolLookupContext): DoctorToolLocation | null {
  const petcatName = exeName('petcat', context.platform)
  const direct = context.env.COMMODORE_STUDIO_PETCAT_PATH?.trim()
  if (direct) {
    // Like the VICE/64tass overrides, an explicitly set but unusable petcat
    // override is not silently ignored in favour of sibling/PATH copies.
    if (isExecutableFile(direct, context.platform)) return { path: direct, source: 'env' }
    return null
  }
  if (context.vicePath) {
    const sibling = join(dirname(context.vicePath), petcatName)
    if (isExecutableFile(sibling, context.platform)) {
      return { path: sibling, source: context.viceSource ?? 'toolchain' }
    }
  }
  for (const candidate of candidateToolchainRoots(context)) {
    const path = join(candidate.root, 'vice', 'bin', petcatName)
    if (isExecutableFile(path, context.platform)) return { path, source: candidate.source }
  }
  for (const dir of pathDirs(context.env.PATH, context.platform)) {
    const path = join(dir, petcatName)
    if (isExecutableFile(path, context.platform)) return { path, source: 'path' }
  }
  return null
}

function defaultDisplayProbe(context: DoctorDisplayProbeContext): DoctorDisplayProbeResult {
  const { platform, arch, env } = context
  if (!isSupportedPlatform(platform, arch)) {
    return {
      status: 'fail',
      message: `Headless VICE display support cannot be verified on unsupported platform "${platform}/${arch}".`,
      remediation:
        'Use Linux, macOS or Windows on x64/arm64 with a local VICE and 64tass toolchain.',
      details: { platform, arch, headless: false, display: false }
    }
  }
  if (platform === 'win32') {
    return {
      status: 'warn',
      message:
        'Windows VICE runs windowed because the bundled GTK3 build does not support headless console mode.',
      remediation:
        'Use a graphical desktop session (or --windowed) on Windows; use Linux or macOS for headless smoke tests.',
      details: { platform, arch, headless: false, display: false }
    }
  }
  const display = platform === 'linux' ? Boolean(env.DISPLAY || env.WAYLAND_DISPLAY) : true
  return {
    status: 'ok',
    message: display
      ? 'Display server detected; VICE can run headless via SDL dummy or the GTK headless backend.'
      : 'No display server detected; headless VICE uses console/SDL dummy mode.',
    remediation: '',
    details: { platform, arch, headless: true, display }
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms))
}

function isWithinPath(base: string, candidate: string): boolean {
  const rel = relative(resolve(base), resolve(candidate))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function canonicalizeExisting(path: string): string {
  const absolute = resolve(path)
  const missing: string[] = []
  let current = absolute
  for (;;) {
    try {
      const real = realpathSync(current)
      return missing.length === 0 ? real : resolve(real, ...missing)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return absolute
      const parent = dirname(current)
      if (parent === current) return absolute
      missing.unshift(basename(current))
      current = parent
    }
  }
}

function findSymlinkComponent(path: string, base: string): string | null {
  const absolute = resolve(path)
  if (!isWithinPath(base, absolute)) return null
  const remainder = relative(resolve(base), absolute)
  let current = resolve(base)
  for (const part of remainder.split(sep).filter((segment) => segment.length > 0)) {
    current = join(current, part)
    try {
      if (lstatSync(current).isSymbolicLink()) return current
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') return null
      throw error
    }
  }
  return null
}

function readProjectConfig(projectDir: string, deps: DoctorDeps): ConfigRead {
  const path = join(projectDir, CONFIG_FILE_NAME)
  try {
    const config = (deps.loadConfig ?? loadConfigImpl)(projectDir)
    return { path, config }
  } catch (error) {
    const message = errorMessage(error)
    const code = error instanceof ProjectError ? error.code : undefined
    const missing = code === 'NOT_FOUND' || /No project config found/i.test(message)
    const malformed = /not valid JSON/i.test(message)
    return {
      path,
      error: message,
      missing,
      malformed,
      ...(code ? { code } : {})
    }
  }
}

function entryKindFor(path: string): 'asm' | 'basic' {
  return extname(path).toLowerCase() === '.bas' ? 'basic' : 'asm'
}

function entryFailure(
  message: string,
  remediation: string,
  kind?: 'asm' | 'basic'
): EntryResolution {
  return { ok: false, message, remediation, ...(kind ? { kind } : {}) }
}

function resolveEntryCandidate(
  projectDir: string,
  raw: string,
  source: 'flag' | 'default' | 'detected'
): EntryResolution {
  if (raw.trim() === '' || raw.includes('\0')) {
    return entryFailure(
      'Entry path must be a non-empty project-relative file path.',
      'Pass a confined project-relative .asm/.bas file via --entry.'
    )
  }
  if (isAbsolute(raw)) {
    return entryFailure(
      `Entry "${raw}" must be a project-relative path.`,
      'Pass a confined project-relative .asm/.bas file via --entry.'
    )
  }
  const absolute = resolve(projectDir, raw)
  if (!isWithinPath(projectDir, absolute)) {
    return entryFailure(
      `Entry "${raw}" is outside the project directory.`,
      'Pass a confined project-relative .asm/.bas file via --entry.'
    )
  }
  const relativePath = relative(projectDir, absolute).split(sep).join('/')
  const extension = extname(absolute).toLowerCase()
  if (extension !== '.asm' && extension !== '.bas') {
    return entryFailure(
      `Entry "${relativePath}" must be an .asm or .bas source file.`,
      'Use a confined .asm or .bas entry file.'
    )
  }
  try {
    const symlink = findSymlinkComponent(absolute, projectDir)
    if (symlink !== null) {
      return entryFailure(
        `Entry "${relativePath}" is a symlink or traverses a symlinked component.`,
        'Replace the symlink with a confined regular .asm/.bas file inside the project.'
      )
    }
    const info = lstatSync(absolute)
    if (info.isSymbolicLink()) {
      return entryFailure(
        `Entry "${relativePath}" is a symlink.`,
        'Replace the symlink with a confined regular .asm/.bas file inside the project.'
      )
    }
    if (!info.isFile()) {
      return entryFailure(
        `Entry "${relativePath}" is not a regular file.`,
        'Use a confined regular .asm/.bas source file.'
      )
    }
    const realProject = realpathSync(projectDir)
    const realEntry = realpathSync(absolute)
    if (!isWithinPath(realProject, realEntry)) {
      return entryFailure(
        `Entry "${relativePath}" resolves outside the project directory.`,
        'Pass a confined project-relative .asm/.bas file via --entry.'
      )
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return entryFailure(
        `Entry file "${relativePath}" does not exist.`,
        `Create ${relativePath} or choose another source with --entry <file>.`,
        entryKindFor(absolute)
      )
    }
    return entryFailure(
      `Could not inspect entry "${relativePath}" (${errorMessage(error)}).`,
      'Use a confined regular .asm/.bas source file inside the project.',
      entryKindFor(absolute)
    )
  }
  return {
    ok: true,
    absolute,
    relative: relativePath,
    kind: entryKindFor(absolute),
    source
  }
}

function resolveProjectEntry(projectDir: string, override?: string): EntryResolution {
  try {
    if (!statSync(projectDir).isDirectory()) {
      return entryFailure(
        `Project directory "${projectDir}" is not a directory.`,
        'Pass a valid project directory with --project <dir> or create one with init.'
      )
    }
  } catch {
    return entryFailure(
      `Project directory "${projectDir}" does not exist.`,
      'Run "commodore-studio-mcp init <dir> --yes" to create it or pass --project <dir>.'
    )
  }
  if (override !== undefined) return resolveEntryCandidate(projectDir, override, 'flag')
  for (const candidate of ['main.asm', 'main.bas']) {
    try {
      lstatSync(join(projectDir, candidate))
      return resolveEntryCandidate(projectDir, candidate, 'default')
    } catch {
      // Try the next conventional name.
    }
  }
  let names: string[]
  try {
    names = readdirSync(projectDir, { withFileTypes: true })
      .filter((entry) => {
        const extension = extname(entry.name).toLowerCase()
        return (extension === '.asm' || extension === '.bas') && !entry.isDirectory()
      })
      .map((entry) => entry.name)
      .sort()
  } catch {
    names = []
  }
  if (names.length > 1) {
    return entryFailure(
      `Multiple source files found (${names.join(', ')}); pass --entry <file> to choose one.`,
      'Pass --entry <file> to select the entry source.'
    )
  }
  if (names.length === 1 && names[0] !== undefined) {
    return resolveEntryCandidate(projectDir, names[0], 'detected')
  }
  return entryFailure(
    'No source file found; expected main.asm, main.bas or a single .asm/.bas file.',
    'Create main.asm/main.bas or pass --entry <file>.'
  )
}

function safeLookup(
  fn: (context: DoctorToolLookupContext) => DoctorToolLocation | string | null | undefined,
  context: DoctorToolLookupContext
): DoctorToolLocation | undefined {
  try {
    const result = fn(context)
    if (!result) return undefined
    return typeof result === 'string' ? { path: result, source: 'custom' } : result
  } catch {
    return undefined
  }
}

function locateToolchain(context: DoctorContext): {
  vice?: DoctorToolLocation
  tass?: DoctorToolLocation
  petcat?: DoctorToolLocation
} {
  const lookupBase: DoctorToolLookupContext = {
    ...(context.options.toolchainDir ? { flag: context.options.toolchainDir } : {}),
    env: context.env,
    platform: context.platform,
    cwd: context.cwd,
    machine: context.machine
  }
  const vice = safeLookup(context.deps.findVice ?? defaultFindVice, lookupBase)
  const tass = safeLookup(context.deps.findTass ?? defaultFindTass, lookupBase)
  const petcat = safeLookup(context.deps.findPetcat ?? defaultFindPetcat, {
    ...lookupBase,
    ...(vice ? { vicePath: vice.path, viceSource: vice.source } : {})
  })
  return {
    ...(vice ? { vice } : {}),
    ...(tass ? { tass } : {}),
    ...(petcat ? { petcat } : {})
  }
}

function isMcpVersionRoot(root: string): boolean {
  const monorepoVersion = join(root, 'src', 'mcp', 'MCP_VERSION')
  const monorepoVersionTs = join(root, 'src', 'mcp', 'version.ts')
  if (existsSync(monorepoVersion) && existsSync(monorepoVersionTs)) return true
  const packagePath = join(root, 'package.json')
  if (!existsSync(packagePath)) return false
  try {
    const parsed = JSON.parse(readFileSync(packagePath, 'utf8')) as { name?: unknown }
    if (parsed.name !== 'commodore-studio-mcp') return false
    return existsSync(join(root, 'VERSION')) || existsSync(monorepoVersionTs)
  } catch {
    return false
  }
}

function findVersionRoot(deps: DoctorDeps): string | undefined {
  if (deps.versionRoot) {
    const explicit = resolve(deps.versionRoot)
    return isMcpVersionRoot(explicit) ? explicit : undefined
  }
  const starts: string[] = []
  // Prefer the verified installed module/executable location over the user's
  // current project: an arbitrary project may legitimately contain VERSION.
  if (typeof __dirname === 'string' && __dirname) starts.push(__dirname)
  const argv1 = process.argv[1]
  if (argv1) {
    try {
      starts.push(dirname(realpathSync(argv1)))
    } catch {
      starts.push(dirname(resolve(argv1)))
    }
  }
  starts.push(resolve(deps.cwd ?? process.cwd()))
  for (const start of starts) {
    let current = start
    for (let depth = 0; depth < 8; depth += 1) {
      if (isMcpVersionRoot(current)) return current
      const parent = dirname(current)
      if (parent === current) break
      current = parent
    }
  }
  return undefined
}

function checkVersion(context: DoctorContext): DoctorCheck {
  const serverVersion = SERVER_VERSION
  const issues: string[] = []
  const details: Record<string, unknown> = { serverVersion }
  const root = findVersionRoot(context.deps)
  if (!root) {
    return {
      id: 'version',
      status: 'fail',
      message:
        'Could not locate MCP_VERSION/VERSION/version.ts/package.json for version consistency.',
      remediation:
        'Run doctor from the Commodore MCP package directory or reinstall commodore-studio-mcp.',
      details
    }
  }
  details.root = root
  let foundSource = false
  let packageName: string | undefined
  const monorepoVersion = join(root, 'src', 'mcp', 'MCP_VERSION')
  const standaloneVersion = join(root, 'VERSION')
  if (existsSync(monorepoVersion)) {
    foundSource = true
    details.versionFile = monorepoVersion
    try {
      const raw = readFileSync(monorepoVersion, 'utf8').trim()
      if (raw !== serverVersion) {
        issues.push(`src/mcp/MCP_VERSION is "${raw}", expected "${serverVersion}"`)
      }
    } catch (error) {
      issues.push(`src/mcp/MCP_VERSION could not be read (${errorMessage(error)})`)
    }
  } else if (existsSync(standaloneVersion)) {
    foundSource = true
    details.versionFile = standaloneVersion
    try {
      const raw = readFileSync(standaloneVersion, 'utf8').trim()
      if (raw !== serverVersion) {
        issues.push(`VERSION is "${raw}", expected "${serverVersion}"`)
      }
    } catch (error) {
      issues.push(`VERSION could not be read (${errorMessage(error)})`)
    }
  } else {
    issues.push('no VERSION file was found (expected src/mcp/MCP_VERSION or VERSION)')
  }

  const packagePath = join(root, 'package.json')
  if (existsSync(packagePath)) {
    try {
      const parsed = JSON.parse(readFileSync(packagePath, 'utf8')) as {
        name?: unknown
        version?: unknown
      }
      if (typeof parsed.name === 'string') packageName = parsed.name
      if (parsed.name === 'commodore-studio-mcp') {
        foundSource = true
        details.packageVersion = parsed.version
        if (parsed.version !== serverVersion) {
          issues.push(
            `package.json version is "${String(parsed.version)}", expected "${serverVersion}"`
          )
        }
      }
    } catch (error) {
      issues.push(`package.json is not valid JSON (${errorMessage(error)})`)
    }
  }

  const versionTs = join(root, 'src', 'mcp', 'version.ts')
  if (existsSync(versionTs)) {
    foundSource = true
    try {
      const text = readFileSync(versionTs, 'utf8')
      const match = /SERVER_VERSION\s*=\s*['"]([^'"]+)['"]/.exec(text)
      details.versionTs = match?.[1] ?? null
      if (!match || match[1] !== serverVersion) {
        issues.push(
          `src/mcp/version.ts exports "${match?.[1] ?? 'unknown'}", expected "${serverVersion}"`
        )
      }
    } catch (error) {
      issues.push(`src/mcp/version.ts could not be read (${errorMessage(error)})`)
    }
  } else if (existsSync(monorepoVersion)) {
    issues.push('src/mcp/version.ts is missing')
  }

  const builtVersion = join(root, 'dist', 'mcp', 'version.js')
  if (existsSync(builtVersion)) {
    foundSource = true
    try {
      const text = readFileSync(builtVersion, 'utf8')
      const match = /SERVER_VERSION\s*=\s*['"]([^'"]+)['"]/.exec(text)
      if (!match || match[1] !== serverVersion) {
        issues.push(
          `dist/mcp/version.js exports "${match?.[1] ?? 'unknown'}", expected "${serverVersion}"`
        )
      }
    } catch (error) {
      issues.push(`dist/mcp/version.js could not be read (${errorMessage(error)})`)
    }
  }

  const lockPath = join(root, 'package-lock.json')
  if (packageName === 'commodore-studio-mcp' && existsSync(lockPath)) {
    try {
      const lock = JSON.parse(readFileSync(lockPath, 'utf8')) as {
        version?: unknown
        packages?: Record<string, { version?: unknown }>
      }
      if (lock.version !== serverVersion) {
        issues.push(
          `package-lock.json version is "${String(lock.version)}", expected "${serverVersion}"`
        )
      }
      const rootPackage = lock.packages?.['']
      if (rootPackage?.version !== serverVersion) {
        issues.push(
          `package-lock.json packages[""].version is "${String(rootPackage?.version)}", expected "${serverVersion}"`
        )
      }
    } catch (error) {
      issues.push(`package-lock.json is not valid JSON (${errorMessage(error)})`)
    }
  }

  if (!foundSource && issues.length === 0) {
    issues.push('no package.json, VERSION or version.ts metadata was found')
  }
  if (issues.length > 0) {
    return {
      id: 'version',
      status: 'fail',
      message: `Version consistency check failed: ${issues.join('; ')}.`,
      remediation:
        'Run "node scripts/sync-version.mjs --write" (or "npm run version:write") and rebuild/reinstall the package.',
      details
    }
  }
  return {
    id: 'version',
    status: 'ok',
    message: `Package and server version agree on ${serverVersion}.`,
    remediation: '',
    details
  }
}

async function probeMonitorCheck(
  context: DoctorContext,
  resources: ActiveRunResources
): Promise<DoctorCheck> {
  const expected = viceBinaryName(context.machine, context.platform)
  if (!context.vice) {
    return {
      id: 'vice-monitor',
      status: 'fail',
      message: `Cannot verify the VICE binary monitor because ${expected} for machine "${context.machine}" was not found.`,
      remediation: `Install VICE >=3.6 (3.9 recommended) with ${expected}, run "commodore-studio-mcp toolchain install", pass --toolchain <dir> or set COMMODORE_STUDIO_VICE_PATH, then re-run doctor.`,
      details: { binaryMonitor: false, machine: context.machine, binary: expected }
    }
  }
  let temp: DoctorTempDir | undefined
  try {
    temp = createDoctorTempDir(context.env)
    resources.trackTempDir(temp.dir, temp.createdParents)
    const probeFn =
      context.deps.probeViceMonitor ??
      ((options: ViceMonitorProbeOptions) =>
        runViceMonitorProbe(options, {
          onSpawnedChild: (child) => resources.trackChild(child)
        }))
    const result = await probeFn({
      viceBinary: context.vice.path,
      machine: context.machine,
      platform: context.platform,
      env: context.env,
      tempDir: temp.dir,
      timeoutMs: context.deps.monitorTimeoutMs ?? 15_000
    })
    if (!result.ok) {
      return {
        id: 'vice-monitor',
        status: 'fail',
        message: `VICE binary monitor probe failed: ${oneSentence(result.error ?? 'unknown error')}`,
        remediation:
          'Ensure VICE can start headless with -binarymonitor and ROM data; install the bundled VICE 3.9 toolchain and re-run doctor.',
        details: {
          viceBinary: context.vice.path,
          machine: context.machine,
          ...(result.version ? { version: result.version } : {}),
          ...(result.durationMs !== undefined ? { durationMs: result.durationMs } : {})
        }
      }
    }
    return {
      id: 'vice-monitor',
      status: 'ok',
      message: `VICE binary monitor handshake succeeded (${basename(context.vice.path)}, machine ${context.machine}, VICE_INFO ${result.version ?? 'unknown'}).`,
      remediation: '',
      details: {
        viceBinary: context.vice.path,
        machine: context.machine,
        ...(result.version ? { version: result.version } : {}),
        binaryMonitor: true,
        ...(result.durationMs !== undefined ? { durationMs: result.durationMs } : {})
      }
    }
  } catch (error) {
    return {
      id: 'vice-monitor',
      status: 'fail',
      message: `VICE binary monitor probe failed: ${oneSentence(errorMessage(error))}`,
      remediation:
        'Ensure VICE can start headless with -binarymonitor and ROM data; install the bundled VICE 3.9 toolchain and re-run doctor.',
      details: { viceBinary: context.vice.path, machine: context.machine }
    }
  } finally {
    if (temp) {
      cleanupDoctorTempDir(temp)
      resources.untrackTempDir(temp.dir)
    }
  }
}

function checkRoms(context: DoctorContext): DoctorCheck {
  const dataDir = viceDataDir(context.platform, context.env)
  const bundledDir = context.vice
    ? resolve(dirname(context.vice.path), '..', 'share', 'vice')
    : undefined
  const dataDirReady = hasMachineRomData(dataDir, context.machine)
  const bundledReady = bundledDir ? hasMachineRomData(bundledDir, context.machine) : false
  const details: Record<string, unknown> = {
    machine: context.machine,
    dataDir,
    dataDirReady,
    bundledReady,
    ...(bundledDir ? { bundledDir } : {})
  }
  if (!dataDirReady && !bundledReady) {
    return {
      id: 'roms',
      status: 'fail',
      message: `No VICE ROM data was found for machine "${context.machine}" in ${dataDir}${
        bundledDir ? ` or ${bundledDir}` : ''
      }.`,
      remediation:
        'Install the VICE ROM data (run "commodore-studio-mcp init . --yes" or use the bundled toolchain); doctor never downloads ROMs automatically.',
      details
    }
  }
  return {
    id: 'roms',
    status: 'ok',
    message: `VICE ROM data is available for machine "${context.machine}".`,
    remediation: '',
    details
  }
}

function scanArtifactRoot(rootPath: string): {
  files: number
  bytes: number
  captureFiles: number
  captureBytes: number
} {
  let files = 0
  let bytes = 0
  let captureFiles = 0
  let captureBytes = 0
  const walk = (dir: string, capture: boolean): void => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full, capture || entry.name === 'frames' || entry.name === 'diffs')
      } else if (entry.isFile()) {
        try {
          const size = statSync(full).size
          files += 1
          bytes += size
          if (capture) {
            captureFiles += 1
            captureBytes += size
          }
        } catch {
          // A file that vanished during the scan does not affect diagnostics.
        }
      }
    }
  }
  walk(rootPath, false)
  return { files, bytes, captureFiles, captureBytes }
}

function checkArtifactRoot(context: DoctorContext): DoctorCheck {
  const artifactRoot = context.options.artifactDir
    ? resolve(context.cwd, context.options.artifactDir)
    : (context.deps.defaultArtifactRoot ?? defaultArtifactRoot)(context.projectDir)
  const baseDetails: Record<string, unknown> = { path: artifactRoot }
  if (
    isWithinPath(context.projectDir, artifactRoot) ||
    isWithinPath(canonicalizeExisting(context.projectDir), canonicalizeExisting(artifactRoot))
  ) {
    return {
      id: 'artifact-root',
      status: 'fail',
      message: `Artifact root ${artifactRoot} is inside the project directory; doctor never writes inside project source.`,
      remediation:
        'Use a cache directory outside the project (or omit --artifact-dir for the default per-project cache).',
      details: baseDetails
    }
  }
  let existed = true
  let createdDirs: string[] = []
  try {
    const info = statSync(artifactRoot)
    if (!info.isDirectory()) {
      return {
        id: 'artifact-root',
        status: 'fail',
        message: `Artifact root ${artifactRoot} is not a directory.`,
        remediation:
          'Pass a writable directory path via --artifact-dir (or omit it for the default cache).',
        details: baseDetails
      }
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT') {
      return {
        id: 'artifact-root',
        status: 'fail',
        message: `Artifact root ${artifactRoot} is not accessible (${errorMessage(error)}).`,
        remediation:
          'Pass a writable directory path via --artifact-dir (or omit it for the default cache).',
        details: baseDetails
      }
    }
    existed = false
    createdDirs = missingAncestors(artifactRoot)
    try {
      mkdirSync(artifactRoot, { recursive: true, mode: 0o700 })
    } catch (createError) {
      removeEmptyCreatedDirs(createdDirs)
      return {
        id: 'artifact-root',
        status: 'fail',
        message: `Artifact root ${artifactRoot} could not be created (${errorMessage(createError)}).`,
        remediation:
          'Pass a writable directory path via --artifact-dir or fix cache directory permissions.',
        details: baseDetails
      }
    }
  }
  const probePath = join(artifactRoot, `.doctor-probe-${process.pid}-${randomUUID()}`)
  let probeOk = false
  let probeError: unknown
  try {
    writeFileSync(probePath, 'doctor', { mode: 0o600, flag: 'wx' })
    unlinkSync(probePath)
    probeOk = true
  } catch (error) {
    probeError = error
  } finally {
    try {
      rmSync(probePath, { force: true })
    } catch {
      // Best-effort probe cleanup.
    }
  }
  if (!probeOk) {
    if (!existed) removeEmptyCreatedDirs(createdDirs)
    return {
      id: 'artifact-root',
      status: 'fail',
      message: `Artifact root ${artifactRoot} is not writable (${errorMessage(probeError)}).`,
      remediation:
        'Fix directory permissions or choose a writable cache directory with --artifact-dir.',
      details: { ...baseDetails, writable: false }
    }
  }
  const stats = scanArtifactRoot(artifactRoot)
  let freeBytes: number | undefined
  try {
    const filesystem = statfsSync(artifactRoot)
    const available = Number(filesystem.bavail) * Number(filesystem.bsize)
    if (Number.isFinite(available)) freeBytes = available
  } catch {
    freeBytes = undefined
  }
  const prunable = stats.captureFiles > 500 || stats.captureBytes > 200 * 1024 * 1024
  const large =
    prunable ||
    stats.bytes > 512 * 1024 * 1024 ||
    (freeBytes !== undefined && freeBytes < 100 * 1024 * 1024)
  const details: Record<string, unknown> = {
    ...baseDetails,
    writable: true,
    files: stats.files,
    bytes: stats.bytes,
    captureFiles: stats.captureFiles,
    captureBytes: stats.captureBytes,
    prunable,
    ...(freeBytes !== undefined ? { freeBytes } : {})
  }
  if (!existed && stats.files === 0) {
    removeEmptyCreatedDirs(createdDirs)
  }
  if (large) {
    return {
      id: 'artifact-root',
      status: 'warn',
      message: prunable
        ? `Artifact root contains ${stats.captureFiles} capture file(s) (${stats.captureBytes} bytes), exceeding prune thresholds.`
        : `Artifact root is large (${stats.files} files, ${stats.bytes} bytes)` +
          (freeBytes !== undefined ? ` with ${freeBytes} bytes free.` : '.'),
      remediation:
        'Delete old artifacts or capture files (frames/diffs prune at 500 files or 200 MB), or choose another root with --artifact-dir.',
      details
    }
  }
  return {
    id: 'artifact-root',
    status: 'ok',
    message: `Artifact root ${artifactRoot} is writable (${stats.files} files, ${stats.bytes} bytes).`,
    remediation: '',
    details
  }
}

/**
 * Copy regular project files for `doctor --smoke`.
 * `.git`, `build` and `node_modules` are excluded only at the project root,
 * and all symlinks are skipped at every level. Projects that build through
 * symlinked include directories may build normally but fail staged smoke
 * builds, so those projects may need manual verification.
 */
function copyProjectForSmoke(sourceDir: string, destinationDir: string): void {
  mkdirSync(destinationDir, { recursive: true })
  const copyDir = (source: string, destination: string): void => {
    for (const entry of readdirSync(source, { withFileTypes: true })) {
      if (
        source === sourceDir &&
        (entry.name === '.git' || entry.name === 'build' || entry.name === 'node_modules')
      ) {
        continue
      }
      const from = join(source, entry.name)
      const to = join(destination, entry.name)
      const info = lstatSync(from)
      if (info.isSymbolicLink()) continue
      if (info.isDirectory()) {
        mkdirSync(to, { recursive: true })
        copyDir(from, to)
      } else if (info.isFile()) {
        copyFileSync(from, to)
      }
    }
  }
  copyDir(sourceDir, destinationDir)
}

interface DoctorTempDir {
  dir: string
  parent: string
  parentExisted: boolean
  /** Newly created empty-able ancestors of `dir` (topmost first). */
  createdParents: string[]
}

function createDoctorTempDir(env: NodeJS.ProcessEnv): DoctorTempDir {
  const parent = join(cacheBaseDir(env), 'commodore-studio-mcp', 'tmp')
  const parentExisted = existsSync(parent)
  const createdParents = parentExisted ? [] : missingAncestors(parent)
  mkdirSync(parent, { recursive: true, mode: 0o700 })
  return {
    dir: mkdtempSync(join(parent, 'doctor-')),
    parent,
    parentExisted,
    createdParents
  }
}

function cleanupDoctorTempDir(temp: DoctorTempDir): void {
  try {
    rmSync(temp.dir, { recursive: true, force: true })
  } catch {
    // Best-effort cleanup.
  }
  removeEmptyCreatedDirs(temp.createdParents)
}

interface ViceIsolation {
  root: string
  env: NodeJS.ProcessEnv
  directory?: string
}

function findViceRomDirectory(
  vicePath: string,
  machine: MachineId,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv
): string | undefined {
  const bundledDir = resolve(dirname(vicePath), '..', 'share', 'vice')
  if (hasMachineRomData(bundledDir, machine)) return bundledDir
  const userDataDir = viceDataDir(platform, env)
  if (hasMachineRomData(userDataDir, machine)) return userDataDir
  return undefined
}

/**
 * Create an isolated child-only HOME/XDG tree for a short-lived VICE process.
 * Nothing in process.env is touched; VICE still finds ROMs through the
 * explicit `-directory` path chosen from the bundled or user ROM source.
 */
function createViceIsolation(
  rootDir: string,
  baseEnv: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  vicePath: string,
  machine: MachineId
): ViceIsolation {
  const root = join(rootDir, 'vice-env')
  const home = join(root, 'home')
  const config = join(root, 'config')
  const cache = join(root, 'cache')
  const data = join(root, 'data')
  const state = join(root, 'state')
  const runtime = join(root, 'runtime')
  for (const dir of [
    home,
    config,
    join(config, 'vice'),
    cache,
    join(cache, 'vice'),
    data,
    join(data, 'vice'),
    state,
    join(state, 'vice'),
    runtime
  ]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
  }
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: config,
    XDG_CACHE_HOME: cache,
    XDG_DATA_HOME: data,
    XDG_STATE_HOME: state,
    XDG_RUNTIME_DIR: runtime
  }
  if (platform === 'win32') {
    const appData = join(home, 'AppData', 'Roaming')
    const localAppData = join(home, 'AppData', 'Local')
    mkdirSync(join(appData, 'vice'), { recursive: true, mode: 0o700 })
    mkdirSync(join(localAppData, 'vice'), { recursive: true, mode: 0o700 })
    env.APPDATA = appData
    env.LOCALAPPDATA = localAppData
  }
  const directory = findViceRomDirectory(vicePath, machine, platform, baseEnv)
  return { root, env, ...(directory ? { directory } : {}) }
}

function cleanupViceIsolation(isolation: ViceIsolation | undefined): void {
  if (!isolation) return
  try {
    rmSync(isolation.root, { recursive: true, force: true })
  } catch {
    // Best-effort cleanup.
  }
}

function normalizeProblemFile(file: string | undefined, stagingRoot: string): string | undefined {
  if (!file) return file
  if (isWithinPath(stagingRoot, file)) return relative(stagingRoot, file).split(sep).join('/')
  return basename(file)
}

function formatProblem(problem: BuildResult['problems'][number], stagingRoot: string): string {
  const file = normalizeProblemFile(problem.file, stagingRoot)
  return `${file || 'build'}:${problem.line}: ${problem.message}`
}

class SmokeBuildTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Smoke build timed out after ${timeoutMs} ms.`)
  }
}

function childExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null
}

function buildProcessGroupId(child: ChildProcess): number | undefined {
  if (process.platform === 'win32') return undefined
  const pid = child.pid
  return typeof pid === 'number' && pid > 0 ? pid : undefined
}

function isBuildProcessGroupAlive(child: ChildProcess): boolean {
  const pgid = buildProcessGroupId(child)
  if (pgid === undefined) return !childExited(child)
  try {
    process.kill(-pgid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function signalBuildTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform !== 'win32' && child.pid) {
    try {
      process.kill(-child.pid, signal)
      return
    } catch {
      // Fall back to signalling the direct child below.
    }
  }
  try {
    child.kill(signal)
  } catch {
    // Already gone.
  }
}

async function terminateBuildChild(child: ChildProcess): Promise<void> {
  const pgid = buildProcessGroupId(child)
  if (pgid === undefined) {
    if (childExited(child)) return
    await new Promise<void>((resolveTerminate) => {
      let done = false
      const finish = (): void => {
        if (done) return
        done = true
        clearTimeout(forceTimer)
        clearTimeout(giveUpTimer)
        child.off('exit', finish)
        resolveTerminate()
      }
      child.once('exit', finish)
      signalBuildTree(child, 'SIGTERM')
      const forceTimer = setTimeout(() => {
        if (!childExited(child)) signalBuildTree(child, 'SIGKILL')
      }, 2000)
      const giveUpTimer = setTimeout(finish, 5000)
    })
    return
  }
  // Keep signalling the saved process-group id even if the direct child has
  // already exited; descendants may still be alive in that group.
  if (childExited(child) && !isBuildProcessGroupAlive(child)) return
  await new Promise<void>((resolveTerminate) => {
    let done = false
    const finish = (): void => {
      if (done) return
      done = true
      clearTimeout(forceTimer)
      clearTimeout(giveUpTimer)
      clearInterval(pollTimer)
      child.off('close', check)
      resolveTerminate()
    }
    const check = (): void => {
      if (childExited(child) && !isBuildProcessGroupAlive(child)) finish()
    }
    child.once('close', check)
    signalBuildTree(child, 'SIGTERM')
    const pollTimer = setInterval(check, 25)
    const forceTimer = setTimeout(() => {
      if (isBuildProcessGroupAlive(child)) signalBuildTree(child, 'SIGKILL')
    }, 2000)
    const giveUpTimer = setTimeout(finish, 5000)
    check()
  })
}

class SmokeBuildProcessTracker {
  private readonly children = new Set<ChildProcess>()

  track(child: ChildProcess): void {
    this.children.add(child)
    const removeIfGroupGone = (): void => {
      if (childExited(child) && !isBuildProcessGroupAlive(child)) {
        this.children.delete(child)
      }
    }
    // Do not drop the child on 'exit': the process-group leader can exit while
    // descendants still hold stdio pipes or ignore SIGTERM. Retain it until
    // 'close' and the whole group is gone (or terminate() clears it).
    child.once('close', removeIfGroupGone)
    child.once('error', () => {
      this.children.delete(child)
    })
  }

  async terminate(): Promise<void> {
    const running = [...this.children]
    await Promise.all(running.map((child) => terminateBuildChild(child)))
    this.children.clear()
  }
}

async function checkSmokeBuild(
  context: DoctorContext,
  temp: DoctorTempDir,
  resources: ActiveRunResources
): Promise<{ check: DoctorCheck; prgPath?: string }> {
  if (!context.config) {
    return {
      check: {
        id: 'smoke-build',
        status: 'fail',
        message: 'Cannot run the smoke build because the project config check failed.',
        remediation: 'Fix the config check and entry check, then re-run doctor --smoke.',
        details: { ran: false }
      }
    }
  }
  if (!context.entry.ok) {
    return {
      check: {
        id: 'smoke-build',
        status: 'fail',
        message: `Cannot run the smoke build because the entry check failed: ${context.entry.message}`,
        remediation: 'Fix the config check and entry check, then re-run doctor --smoke.',
        details: { ran: false }
      }
    }
  }
  if (context.config.toolchain !== '64tass') {
    return {
      check: {
        id: 'smoke-build',
        status: 'fail',
        message: `Cannot run the smoke build with unsupported toolchain "${context.config.toolchain}".`,
        remediation:
          'Set "toolchain": "64tass" in commodore-studio.json and re-run doctor --smoke.',
        details: { ran: false, toolchain: context.config.toolchain }
      }
    }
  }
  if (context.entry.kind === 'asm' && !context.tass) {
    return {
      check: {
        id: 'smoke-build',
        status: 'fail',
        message: 'Cannot run the smoke build because 64tass was not found.',
        remediation: 'Install 64tass or the pinned toolchain, then re-run doctor --smoke.',
        details: { ran: false }
      }
    }
  }
  if (context.entry.kind === 'basic' && !context.petcat) {
    const override = context.env.COMMODORE_STUDIO_PETCAT_PATH?.trim()
    const expected = exeName('petcat', context.platform)
    return {
      check: {
        id: 'smoke-build',
        status: 'fail',
        message: override
          ? `Cannot run the smoke build because petcat is required for a BASIC entry and COMMODORE_STUDIO_PETCAT_PATH="${override}" is not an executable ${expected} file.`
          : 'Cannot run the smoke build because petcat is required for a BASIC entry.',
        remediation: override
          ? `Set COMMODORE_STUDIO_PETCAT_PATH to the petcat executable (currently "${override}" is not executable), or install VICE (petcat ships with it), then re-run doctor --smoke.`
          : 'Install VICE (petcat ships with it) or set COMMODORE_STUDIO_PETCAT_PATH, then re-run doctor --smoke.',
        details: { ran: false, ...(override ? { override, expected } : {}) }
      }
    }
  }
  const stagingDir = join(temp.dir, 'project')
  try {
    copyProjectForSmoke(context.projectDir, stagingDir)
  } catch (error) {
    return {
      check: {
        id: 'smoke-build',
        status: 'fail',
        message: `Could not stage the project for the smoke build (${errorMessage(error)}).`,
        remediation: 'Check project file permissions and re-run doctor --smoke.',
        details: { ran: false }
      }
    }
  }
  const entryFile = join(stagingDir, context.entry.relative)
  const tracker = new SmokeBuildProcessTracker()
  const processOptions: RunProcessOptions = {
    detached: process.platform !== 'win32',
    onSpawned: (child) => tracker.track(child)
  }
  const disposeCleanup = resources.trackCleanup(() => tracker.terminate())
  const adapters = new Map<string, ToolchainAdapter>([
    ['64tass', createTass64Adapter(context.tass?.path, { processOptions })]
  ])
  const buildDeps: BuildDepsLike = {
    adapters: adapters as unknown as BuildDepsLike['adapters'],
    basic: new PetcatAdapter(context.petcat?.path, { processOptions })
  }
  const buildFn = context.deps.buildProject ?? buildProjectImpl
  const started = context.now()
  const timeoutMs = context.deps.smokeBuildTimeoutMs ?? 30_000
  let timer: NodeJS.Timeout | undefined
  let observedBuild: Promise<unknown> | undefined
  let check: DoctorCheck | undefined
  let prgBytes = 0
  try {
    const buildPromise = buildFn(
      {
        projectDir: stagingDir,
        entryFile,
        machine: context.machine,
        toolchain: '64tass'
      },
      buildDeps
    )
    observedBuild = buildPromise.catch(() => undefined)
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new SmokeBuildTimeoutError(timeoutMs)), timeoutMs)
    })
    const result = await Promise.race([buildPromise, timeout])
    if (!result.ok || !result.artifacts.prg) {
      const problem =
        result.problems.find((entry) => entry.severity === 'error') ?? result.problems[0]
      const problems = result.problems.map((entry) => ({
        ...entry,
        ...(entry.file !== undefined ? { file: normalizeProblemFile(entry.file, stagingDir) } : {})
      }))
      check = {
        id: 'smoke-build',
        status: 'fail',
        message: problem
          ? `Smoke build failed: ${oneSentence(formatProblem(problem, stagingDir))}`
          : 'Smoke build failed without producing a PRG.',
        remediation:
          'Fix the build diagnostics reported by 64tass/petcat and re-run doctor --smoke.',
        details: {
          ran: true,
          entry: context.entry.relative,
          machine: context.machine,
          toolchain: '64tass',
          problems
        }
      }
      return { check }
    }
    try {
      prgBytes = statSync(result.artifacts.prg).size
    } catch (error) {
      check = {
        id: 'smoke-build',
        status: 'fail',
        message: `Smoke build reported a PRG that could not be read (${errorMessage(error)}).`,
        remediation: 'Fix the build output and re-run doctor --smoke.',
        details: { ran: true }
      }
      return { check }
    }
    check = {
      id: 'smoke-build',
      status: 'ok',
      message: `Smoke build produced ${prgBytes} bytes from a temporary copy.`,
      remediation: '',
      details: {
        ran: true,
        entry: context.entry.relative,
        machine: context.machine,
        toolchain: '64tass',
        prgBytes,
        staged: true
      }
    }
    return { check, prgPath: result.artifacts.prg }
  } catch (error) {
    if (error instanceof SmokeBuildTimeoutError) {
      check = {
        id: 'smoke-build',
        status: 'fail',
        message: error.message,
        remediation:
          'The staged smoke build exceeded its timeout; check for a hung 64tass/petcat process, fix it, and retry doctor --smoke.',
        details: {
          ran: true,
          entry: context.entry.relative,
          machine: context.machine,
          toolchain: '64tass',
          timeoutMs,
          timedOut: true
        }
      }
      return { check }
    }
    check = {
      id: 'smoke-build',
      status: 'fail',
      message: `Smoke build failed: ${oneSentence(errorMessage(error))}`,
      remediation: 'Fix the build diagnostics and retry doctor --smoke.',
      details: {
        ran: true,
        entry: context.entry.relative,
        machine: context.machine,
        toolchain: '64tass'
      }
    }
    return { check }
  } finally {
    if (timer) clearTimeout(timer)
    await tracker.terminate()
    disposeCleanup()
    void observedBuild
    if (check) {
      const durationMs = Math.max(0, context.now() - started)
      check.details = { ...check.details, durationMs }
      if (check.status === 'ok') {
        check.message = `Smoke build produced ${prgBytes} bytes in ${durationMs} ms from a temporary copy.`
      }
    }
  }
}

function resolveSmokeViceBinary(
  vicePath: string,
  machine: MachineId,
  platform: NodeJS.Platform
): { path: string } | { error: string; expected: string; found: string } {
  const expected = viceBinaryName(machine, platform)
  if (machine === 'c64' || basename(vicePath).toLowerCase() === expected.toLowerCase()) {
    return { path: vicePath }
  }
  const candidate = join(dirname(vicePath), expected)
  try {
    if (statSync(candidate).isFile()) return { path: candidate }
  } catch {
    // Report the mismatch below instead of silently running the wrong emulator.
  }
  return {
    error: `VICE ${expected} for machine "${machine}" was not found.`,
    expected,
    found: basename(vicePath)
  }
}

function isTextMonitorUnavailable(error: unknown): boolean {
  return /text monitor/i.test(errorMessage(error))
}

function formatViceInfoVersion(info: ViceInfo): string {
  return `${info.version[0]}.${info.version[1]}.${info.version[2]}`
}

/**
 * Spawn a temporary headless VICE, verify its binary monitor PING and
 * VICE_INFO, call the existing cycle_count primitive (`ViceControl.timing`),
 * and always stop the child in `finally`. A missing text monitor falls back to
 * binary-monitor registers and reports a warning instead of failing the
 * handshake.
 */
export async function runDoctorSmokeHandshake(
  options: DoctorSmokeHandshakeOptions,
  deps: DoctorSmokeHandshakeDeps = {}
): Promise<DoctorSmokeHandshakeResult> {
  const started = Date.now()
  const warnings: string[] = []
  let session: ViceSession | undefined
  let isolation: ViceIsolation | undefined
  let timer: NodeJS.Timeout | undefined
  const spawnFn =
    deps.spawnVice ?? ((spawnOptions: SpawnViceOptions) => spawnViceImpl(spawnOptions))
  const connectFn =
    deps.connect ?? ((clientOptions: ViceClientOptions) => ViceClient.connect(clientOptions))
  try {
    const work = (async (): Promise<DoctorSmokeHandshakeResult> => {
      isolation = createViceIsolation(
        options.tempDir,
        options.env,
        options.platform,
        options.viceBinary,
        options.machine
      )
      const trackedSpawn = async (spawnOptions: SpawnViceOptions): Promise<SpawnViceResult> => {
        const spawned = await spawnFn({
          ...spawnOptions,
          binary: options.viceBinary,
          env: isolation?.env ?? options.env,
          ...(isolation?.directory ? { directory: isolation.directory } : {}),
          onSpawned: (child) => deps.onSpawnedChild?.(child)
        })
        deps.onSpawnedChild?.(spawned.child)
        return spawned
      }
      session = new ViceSession({
        findViceBinary: () => options.viceBinary,
        spawnVice: trackedSpawn,
        connect: connectFn,
        ...(deps.readPrgFile ? { readPrgFile: deps.readPrgFile } : {}),
        ...(deps.connectText ? { connectText: deps.connectText } : {})
      })
      await session.start({
        machine: options.machine,
        prgPath: options.prgPath,
        headless: true,
        textMonitor: true,
        videoStandard: 'pal'
      })
      const info = await session.getViceInfo()
      const viceVersion = formatViceInfoVersion(info)
      if (session.state !== 'running') await session.run()
      const settleDelayMs = options.settleDelayMs ?? 100
      if (settleDelayMs > 0) await (deps.sleep ?? delay)(settleDelayMs)
      const artifacts = new ArtifactStore({
        projectDir: options.tempDir,
        root: join(options.tempDir, 'artifacts'),
        projectWrite: false
      })
      const control = new ViceControl({
        session,
        artifacts,
        machine: options.machine,
        videoStandard: 'PAL'
      })
      let cycleCount: TimingSnapshot | null = null
      let textMonitor = true
      let registers: DoctorSmokeHandshakeResult['registers']
      try {
        cycleCount = await control.timing()
      } catch (error) {
        if (!isTextMonitorUnavailable(error)) throw error
        textMonitor = false
        const raw = await session.registers()
        const normalised = normaliseRegisters(raw)
        registers = {
          pc: normalised.pc,
          rasterLine: normalised.lin,
          rasterCycle: normalised.cyc
        }
        warnings.push(
          'The text monitor is unavailable; cycle_count was not available and the fallback used binary-monitor registers.'
        )
      }
      return {
        ran: true,
        ok: true,
        durationMs: Date.now() - started,
        viceVersion,
        binaryMonitor: true,
        textMonitor,
        cycleCount,
        ...(registers ? { registers } : {}),
        warnings
      }
    })()
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Smoke handshake timed out after ${options.timeoutMs} ms.`)),
        options.timeoutMs
      )
    })
    return await Promise.race([work, timeout])
  } catch (error) {
    return {
      ran: true,
      ok: false,
      durationMs: Date.now() - started,
      binaryMonitor: false,
      warnings,
      error: errorMessage(error)
    }
  } finally {
    if (timer) clearTimeout(timer)
    if (session) {
      try {
        await session.stop()
      } catch {
        // Teardown is best effort; the child is also tracked by the caller.
      }
    }
    cleanupViceIsolation(isolation)
  }
}

/**
 * Start temporary headless VICE, connect to its binary monitor, confirm PING
 * and VICE_INFO, then always quit and terminate the child in `finally`.
 */
export async function runViceMonitorProbe(
  options: ViceMonitorProbeOptions,
  deps: ViceMonitorProbeDeps = {}
): Promise<ViceMonitorProbeResult> {
  const started = Date.now()
  let child: ChildProcess | undefined
  let client: ViceMonitorProbeClient | undefined
  let isolation: ViceIsolation | undefined
  let quitAttempted = false
  let timer: NodeJS.Timeout | undefined
  const spawnFn =
    deps.spawnVice ?? ((spawnOptions: SpawnViceOptions) => spawnViceImpl(spawnOptions))
  const connectFn =
    deps.connect ?? ((clientOptions: ViceClientOptions) => ViceClient.connect(clientOptions))
  try {
    const work = (async (): Promise<ViceMonitorProbeResult> => {
      if (options.tempDir) {
        isolation = createViceIsolation(
          options.tempDir,
          options.env,
          options.platform,
          options.viceBinary,
          options.machine
        )
      }
      const spawned = await spawnFn({
        machine: options.machine,
        binary: options.viceBinary,
        headless: true,
        env: isolation?.env ?? options.env,
        ...(isolation?.directory ? { directory: isolation.directory } : {}),
        onSpawned: (spawnedChild) => {
          child = spawnedChild
          deps.onSpawnedChild?.(spawnedChild)
        }
      })
      child = spawned.child
      deps.onSpawnedChild?.(child)
      client = await connectFn({
        host: '127.0.0.1',
        port: spawned.port,
        timeoutMs: Math.min(options.timeoutMs, 10_000),
        retry: { attempts: 25, delayMs: 100 }
      })
      await client.ping()
      const info = await client.getViceInfo()
      const version = formatViceInfoVersion(info)
      quitAttempted = true
      try {
        if (typeof client.quitVice === 'function') await client.quitVice()
        else await client.quit()
      } catch {
        // Best effort; the child is still terminated below.
      }
      return {
        ok: true,
        version,
        binaryMonitor: true,
        durationMs: Date.now() - started
      }
    })()
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () =>
          reject(new Error(`VICE binary monitor probe timed out after ${options.timeoutMs} ms.`)),
        options.timeoutMs
      )
    })
    return await Promise.race([work, timeout])
  } catch (error) {
    return { ok: false, error: errorMessage(error), durationMs: Date.now() - started }
  } finally {
    if (timer) clearTimeout(timer)
    if (client && !quitAttempted) {
      try {
        if (typeof client.quitVice === 'function') await client.quitVice()
        else await client.quit()
      } catch {
        // Best effort.
      }
    }
    if (child) await terminateSmokeChild(child)
    cleanupViceIsolation(isolation)
  }
}

async function probeDownloadConnectivity(
  context: DownloadProbeContext
): Promise<DownloadProbeResult> {
  if (context.platform !== 'linux' && context.platform !== 'darwin') {
    return {
      ok: false,
      error: `Automatic toolchain download is not supported on ${context.platform}.`
    }
  }
  const archiveName = `commodore-studio-toolchain-${TOOLCHAIN_VERSION}-${context.platform}-${context.arch}.tar.gz`
  const url = `${toolchainReleaseBaseUrl(TOOLCHAIN_VERSION)}/${archiveName}.sha256`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), context.timeoutMs)
  try {
    const fetchFn = context.fetch ?? fetch
    const response = await fetchFn(url, { redirect: 'follow', signal: controller.signal })
    if (!response.ok) {
      throw new Error(`checksum request failed with HTTP ${response.status}`)
    }
    const text = await response.text()
    const match = /\b([a-fA-F0-9]{64})\b/.exec(text)
    if (!match) {
      throw new Error('published checksum file did not contain a sha256 digest')
    }
    return {
      ok: true,
      message: `Toolchain release checksum is reachable (${TOOLCHAIN_VERSION}, sha256 ${match[1].toLowerCase()}).`,
      checksum: match[1].toLowerCase(),
      url
    }
  } catch (error) {
    return { ok: false, error: errorMessage(error), url }
  } finally {
    clearTimeout(timer)
  }
}

function runSafeCheck(
  id: string,
  fn: () => DoctorCheck | Promise<DoctorCheck>
): Promise<DoctorCheck> {
  return Promise.resolve()
    .then(fn)
    .catch((error: unknown) => ({
      id,
      status: 'fail' as const,
      message: `Check "${id}" failed: ${oneSentence(errorMessage(error))}`,
      remediation: 'Fix the reported error and re-run doctor.'
    }))
}

async function runDoctorInternal(
  options: DoctorOptions,
  deps: DoctorDeps,
  resources: ActiveRunResources
): Promise<DoctorSummary> {
  const env = deps.env ?? process.env
  const platform = deps.platform ?? process.platform
  const arch = deps.arch ?? process.arch
  const cwd = deps.cwd ?? process.cwd()
  const now = deps.now ?? (() => Date.now())
  const projectDir = resolve(cwd, options.projectDir ?? '.')
  const configRead = readProjectConfig(projectDir, deps)
  let entry: EntryResolution
  try {
    entry = resolveProjectEntry(projectDir, options.entryFile)
  } catch (error) {
    entry = entryFailure(
      `Could not resolve the project entry (${errorMessage(error)}).`,
      'Pass a confined project-relative .asm/.bas file via --entry.'
    )
  }
  const machine: MachineId = options.machine ?? configRead.config?.machine ?? 'c64'
  const entryIsBasic =
    (entry.ok && entry.kind === 'basic') ||
    (options.entryFile !== undefined && extname(options.entryFile).toLowerCase() === '.bas')
  const context: DoctorContext = {
    options,
    deps,
    env,
    platform,
    arch,
    cwd,
    projectDir,
    now,
    machine,
    configRead,
    ...(configRead.config ? { config: configRead.config } : {}),
    entry,
    entryIsBasic
  }
  const toolchain = locateToolchain(context)
  context.vice = toolchain.vice
  context.tass = toolchain.tass
  context.petcat = toolchain.petcat

  const checks: DoctorCheck[] = []
  const nodeVersion = deps.nodeVersion ?? process.version
  checks.push(
    await runSafeCheck('node', () => {
      const found = nodeVersion.replace(/^v/, '')
      if (!isNodeVersionSupported(nodeVersion)) {
        return {
          id: 'node',
          status: 'fail',
          message: `Node.js ${found} is too old; Node.js >= ${MIN_NODE_VERSION} is required.`,
          remediation: `Upgrade Node.js to ${MIN_NODE_VERSION} or newer (for example with nvm) and re-run doctor.`,
          details: { found, required: MIN_NODE_VERSION }
        }
      }
      return {
        id: 'node',
        status: 'ok',
        message: `Node.js ${found} is supported (requires >= ${MIN_NODE_VERSION}).`,
        remediation: '',
        details: { found, required: MIN_NODE_VERSION }
      }
    })
  )
  checks.push(
    await runSafeCheck('platform', () => {
      if (!isSupportedPlatform(platform, arch)) {
        return {
          id: 'platform',
          status: 'fail',
          message: `Unsupported platform "${platform}/${arch}".`,
          remediation:
            'Use Linux or macOS on x64/arm64, or Windows x64/arm64 with a local VICE and 64tass toolchain.',
          details: { platform, arch, supported: false }
        }
      }
      const windows = platform === 'win32'
      return {
        id: 'platform',
        status: 'ok',
        message: windows
          ? 'Windows is supported with a local VICE/64tass toolchain; downloads and headless mode are unavailable.'
          : `Platform ${platform}/${arch} is supported.`,
        remediation: '',
        details: {
          platform,
          arch,
          supported: true,
          localToolchainOnly: windows
        }
      }
    })
  )
  checks.push(await runSafeCheck('version', () => checkVersion(context)))

  checks.push(
    await runSafeCheck('vice', () => {
      const expected = viceBinaryName(context.machine, context.platform)
      const override = context.env.COMMODORE_STUDIO_VICE_PATH?.trim()
      if (!context.vice) {
        return {
          id: 'vice',
          status: 'fail',
          message: `VICE ${expected} for machine "${context.machine}" was not found${
            override
              ? ` (COMMODORE_STUDIO_VICE_PATH="${override}" is not an executable or directory containing ${expected})`
              : ''
          }.`,
          remediation: `Install VICE >=3.6 (3.9 recommended) with ${expected} for machine "${context.machine}", run "commodore-studio-mcp toolchain install", pass --toolchain <dir>, or set COMMODORE_STUDIO_VICE_PATH to ${expected} or its directory.`,
          details: {
            machine: context.machine,
            binary: expected,
            ...(override ? { override } : {})
          }
        }
      }
      return {
        id: 'vice',
        status: 'ok',
        message: `Found VICE ${expected} (machine ${context.machine}) at ${context.vice.path} (source: ${context.vice.source}).`,
        remediation: '',
        details: {
          path: context.vice.path,
          source: context.vice.source,
          machine: context.machine,
          binary: expected
        }
      }
    })
  )

  checks.push(
    await runSafeCheck('vice-version', async () => {
      const expected = viceBinaryName(context.machine, context.platform)
      const override = context.env.COMMODORE_STUDIO_VICE_PATH?.trim()
      if (!context.vice) {
        return {
          id: 'vice-version',
          status: 'fail',
          message: `Cannot determine the VICE version because ${expected} for machine "${context.machine}" was not found${
            override ? ` (COMMODORE_STUDIO_VICE_PATH="${override}" is invalid)` : ''
          }.`,
          remediation: `Install VICE >=3.6 (${RECOMMENDED_VICE_VERSION} recommended) with ${expected}, run "commodore-studio-mcp toolchain install", pass --toolchain <dir> or set COMMODORE_STUDIO_VICE_PATH.`,
          details: {
            minimum: MIN_VICE_VERSION,
            recommended: RECOMMENDED_VICE_VERSION,
            machine: context.machine,
            binary: expected
          }
        }
      }
      const probe =
        context.deps.probeVersion ?? ((binary, probeEnv) => probeVersionImpl(binary, probeEnv))
      let version: string | undefined
      try {
        version = await probe(context.vice.path, viceSpawnEnv(platform, context.vice.path, env))
      } catch (error) {
        return {
          id: 'vice-version',
          status: 'fail',
          message: `Could not determine the VICE version from ${context.vice.path}: ${oneSentence(errorMessage(error))}`,
          remediation: `Install VICE >=3.6 (${RECOMMENDED_VICE_VERSION} recommended) and verify that ${expected} --version runs.`,
          details: { path: context.vice.path, machine: context.machine, binary: expected }
        }
      }
      const parsed = parseSemver(version)
      const minimum = parseSemver(MIN_VICE_VERSION)
      const recommended = parseSemver(RECOMMENDED_VICE_VERSION)
      if (!version || !parsed || !minimum || !recommended) {
        return {
          id: 'vice-version',
          status: 'fail',
          message: `Could not parse a VICE version from ${context.vice.path}${version ? ` ("${version}")` : ''}.`,
          remediation: `Install VICE >=3.6 (${RECOMMENDED_VICE_VERSION} recommended) and verify that ${expected} --version reports a version.`,
          details: {
            path: context.vice.path,
            machine: context.machine,
            binary: expected,
            minimum: MIN_VICE_VERSION,
            recommended: RECOMMENDED_VICE_VERSION
          }
        }
      }
      const details = {
        path: context.vice.path,
        machine: context.machine,
        binary: expected,
        version,
        minimum: MIN_VICE_VERSION,
        recommended: RECOMMENDED_VICE_VERSION
      }
      if (compareSemver(parsed, minimum) < 0) {
        return {
          id: 'vice-version',
          status: 'fail',
          message: `VICE ${version} is older than the required ${MIN_VICE_VERSION}.`,
          remediation: `Install VICE ${RECOMMENDED_VICE_VERSION} (for example with "commodore-studio-mcp toolchain install") and re-run doctor.`,
          details
        }
      }
      if (compareSemver(parsed, recommended) < 0) {
        return {
          id: 'vice-version',
          status: 'warn',
          message: `VICE ${version} is supported but older than the recommended ${RECOMMENDED_VICE_VERSION}.`,
          remediation: `Install VICE ${RECOMMENDED_VICE_VERSION} (pinned for CI/tests) or run "commodore-studio-mcp toolchain install", then re-run doctor.`,
          details
        }
      }
      return {
        id: 'vice-version',
        status: 'ok',
        message: `VICE ${version} is supported (recommended ${RECOMMENDED_VICE_VERSION}).`,
        remediation: '',
        details
      }
    })
  )
  checks.push(await runSafeCheck('vice-monitor', () => probeMonitorCheck(context, resources)))
  checks.push(await runSafeCheck('roms', () => checkRoms(context)))

  checks.push(
    await runSafeCheck('display', async () => {
      const probeFn = context.deps.probeDisplay ?? defaultDisplayProbe
      const result = await probeFn({ platform, arch, env })
      return {
        id: 'display',
        status: result.status,
        message: result.message,
        remediation: result.remediation,
        ...(result.details ? { details: result.details } : {})
      }
    })
  )

  checks.push(
    await runSafeCheck('64tass', async () => {
      if (!context.tass) {
        const override = context.env.COMMODORE_STUDIO_64TASS_PATH?.trim()
        return {
          id: '64tass',
          status: 'fail',
          message: `64tass was not found${
            override
              ? ` (COMMODORE_STUDIO_64TASS_PATH="${override}" is not an executable file)`
              : ''
          }.`,
          remediation:
            'Install 64tass or run "commodore-studio-mcp toolchain install"; you can also pass --toolchain <dir> or set COMMODORE_STUDIO_64TASS_PATH to the 64tass executable.',
          details: { ...(override ? { override } : {}) }
        }
      }
      const probe =
        context.deps.probeVersion ?? ((binary, probeEnv) => probeVersionImpl(binary, probeEnv))
      let version: string | undefined
      try {
        version = await probe(context.tass.path, env)
      } catch {
        version = undefined
      }
      if (!version) {
        return {
          id: '64tass',
          status: 'fail',
          message: `64tass --version did not report a version from ${context.tass.path}.`,
          remediation:
            'Install a working 64tass (or use the pinned toolchain) and verify that 64tass --version succeeds.',
          details: { path: context.tass.path }
        }
      }
      return {
        id: '64tass',
        status: 'ok',
        message: `Found 64tass ${version} at ${context.tass.path}.`,
        remediation: '',
        details: { path: context.tass.path, version, source: context.tass.source }
      }
    })
  )

  checks.push(
    await runSafeCheck('petcat', () => {
      const entryKind = context.entry.ok
        ? context.entry.kind
        : context.entryIsBasic
          ? 'basic'
          : 'asm'
      const required = context.entryIsBasic
      if (!context.petcat) {
        const override = context.env.COMMODORE_STUDIO_PETCAT_PATH?.trim()
        const expected = exeName('petcat', context.platform)
        const overrideDetail = override
          ? ` (COMMODORE_STUDIO_PETCAT_PATH="${override}" is not an executable ${expected} file)`
          : ''
        const overrideRemediation = override
          ? `Set COMMODORE_STUDIO_PETCAT_PATH to the ${expected} executable (currently "${override}" is not executable), or install VICE (petcat ships with it)${
              required ? ', then re-run doctor.' : ' if you later build a BASIC entry.'
            }`
          : undefined
        const overrideDetails = override ? { override, expected } : {}
        if (required) {
          return {
            id: 'petcat',
            status: 'fail',
            message: `petcat is required for BASIC entry but was not found${
              context.entry.ok ? ` for "${context.entry.relative}"` : ''
            }${overrideDetail}.`,
            remediation:
              overrideRemediation ??
              'Install VICE (petcat ships with it) or set COMMODORE_STUDIO_PETCAT_PATH, then re-run doctor.',
            details: { required: true, entryKind, ...overrideDetails }
          }
        }
        return {
          id: 'petcat',
          status: 'warn',
          message: `petcat was not found${overrideDetail}; it is optional for assembly projects but required for BASIC entries.`,
          remediation:
            overrideRemediation ??
            'Install VICE (petcat ships with it) or set COMMODORE_STUDIO_PETCAT_PATH if you later build a BASIC entry.',
          details: { required: false, entryKind, ...overrideDetails }
        }
      }
      return {
        id: 'petcat',
        status: 'ok',
        message: `Found petcat at ${context.petcat.path}.`,
        remediation: '',
        details: {
          path: context.petcat.path,
          source: context.petcat.source,
          required,
          entryKind
        }
      }
    })
  )

  checks.push(
    await runSafeCheck('config', () => {
      const read = context.configRead
      if (!read.config) {
        const missing = read.missing === true
        return {
          id: 'config',
          status: 'fail',
          message: missing
            ? `No commodore-studio.json found at ${read.path}.`
            : read.malformed
              ? `Project config at ${read.path} is not valid JSON.`
              : `Project config at ${read.path} is invalid: ${read.error ?? 'schema validation failed'}.`,
          remediation: missing
            ? `Run "commodore-studio-mcp init ${context.projectDir} --yes" to create a project config, or add commodore-studio.json with schemaVersion 1.`
            : 'Fix commodore-studio.json (valid JSON with schemaVersion 1, name, machine and toolchain "64tass") and re-run doctor.',
          details: { path: read.path, ...(read.error ? { error: read.error } : {}) }
        }
      }
      if (read.config.toolchain !== '64tass') {
        return {
          id: 'config',
          status: 'fail',
          message: `Project config uses unsupported toolchain "${read.config.toolchain}"; the MCP server supports 64tass only.`,
          remediation: 'Set "toolchain": "64tass" in commodore-studio.json and re-run doctor.',
          details: {
            path: read.path,
            schemaVersion: read.config.schemaVersion,
            machine: read.config.machine,
            toolchain: read.config.toolchain
          }
        }
      }
      return {
        id: 'config',
        status: 'ok',
        message: `Project config is valid (${read.config.name}, ${read.config.machine}, ${read.config.toolchain}).`,
        remediation: '',
        details: {
          path: read.path,
          schemaVersion: read.config.schemaVersion,
          name: read.config.name,
          machine: read.config.machine,
          toolchain: read.config.toolchain,
          effectiveMachine: context.machine
        }
      }
    })
  )

  checks.push(
    await runSafeCheck('entry', () => {
      if (!context.entry.ok) {
        return {
          id: 'entry',
          status: 'fail',
          message: context.entry.message,
          remediation: context.entry.remediation,
          details: { projectDir: context.projectDir }
        }
      }
      return {
        id: 'entry',
        status: 'ok',
        message: `Entry "${context.entry.relative}" (${context.entry.kind}) exists and is confined to the project.`,
        remediation: '',
        details: {
          path: context.entry.absolute,
          relative: context.entry.relative,
          kind: context.entry.kind,
          source: context.entry.source
        }
      }
    })
  )

  checks.push(await runSafeCheck('artifact-root', () => checkArtifactRoot(context)))

  if (options.checkDownload) {
    checks.push(
      await runSafeCheck(DOWNLOAD_CHECK_ID, async () => {
        const probeFn = context.deps.probeDownload ?? probeDownloadConnectivity
        const result = await probeFn({
          platform,
          arch,
          env,
          timeoutMs: context.deps.downloadTimeoutMs ?? 10_000,
          ...(context.deps.fetch ? { fetch: context.deps.fetch } : {})
        })
        if (!result.ok) {
          return {
            id: DOWNLOAD_CHECK_ID,
            status: 'fail',
            message: `Toolchain download connectivity check failed: ${oneSentence(result.error ?? result.message ?? 'unknown error')}`,
            remediation:
              'Check network connectivity (or proxy/firewall settings) and retry doctor --check-download; doctor never uses the network without this flag.',
            details: {
              ...(result.url ? { url: result.url } : {}),
              version: TOOLCHAIN_VERSION,
              platform,
              arch
            }
          }
        }
        return {
          id: DOWNLOAD_CHECK_ID,
          status: 'ok',
          message:
            result.message ?? `Toolchain release checksum is reachable (${TOOLCHAIN_VERSION}).`,
          remediation: '',
          details: {
            ...(result.url ? { url: result.url } : {}),
            ...(result.checksum ? { checksumSha256: result.checksum } : {}),
            version: TOOLCHAIN_VERSION,
            platform,
            arch
          }
        }
      })
    )
  }

  if (options.smoke) {
    const temp = createDoctorTempDir(env)
    resources.trackTempDir(temp.dir, temp.createdParents)
    try {
      let buildOutcome: { check: DoctorCheck; prgPath?: string }
      try {
        buildOutcome = await checkSmokeBuild(context, temp, resources)
      } catch (error) {
        buildOutcome = {
          check: {
            id: 'smoke-build',
            status: 'fail',
            message: `Check "smoke-build" failed: ${oneSentence(errorMessage(error))}`,
            remediation: 'Fix the reported error and re-run doctor --smoke.',
            details: { ran: false }
          }
        }
      }
      checks.push(buildOutcome.check)
      const prgPath = buildOutcome.check.status === 'ok' ? buildOutcome.prgPath : undefined
      const expectedVice = viceBinaryName(context.machine, context.platform)
      if (!prgPath) {
        checks.push({
          id: 'smoke-handshake',
          status: 'warn',
          message: 'Skipped: smoke-build did not produce a PRG.',
          remediation: 'Fix the smoke-build check and re-run doctor --smoke.',
          details: { ran: false, skipped: true }
        })
      } else if (!context.vice) {
        checks.push({
          id: 'smoke-handshake',
          status: 'fail',
          message: `Cannot run the smoke handshake because VICE ${expectedVice} for machine "${context.machine}" was not found.`,
          remediation: `Install VICE >=3.6 (3.9 recommended) with ${expectedVice}, run "commodore-studio-mcp toolchain install" or set COMMODORE_STUDIO_VICE_PATH, then re-run doctor --smoke.`,
          details: { ran: false, machine: context.machine, binary: expectedVice }
        })
      } else {
        checks.push(
          await runSafeCheck('smoke-handshake', async () => {
            const resolved = resolveSmokeViceBinary(
              context.vice!.path,
              context.machine,
              context.platform
            )
            if ('error' in resolved) {
              return {
                id: 'smoke-handshake',
                status: 'fail',
                message: resolved.error,
                remediation: `Install VICE with ${resolved.expected} for machine "${context.machine}" or set COMMODORE_STUDIO_VICE_PATH to a directory containing it, then re-run doctor --smoke.`,
                details: {
                  ran: false,
                  machine: context.machine,
                  expected: resolved.expected,
                  found: resolved.found
                }
              }
            }
            const viceBinary = resolved.path
            const handshakeOptions: DoctorSmokeHandshakeOptions = {
              machine: context.machine,
              prgPath: prgPath as string,
              viceBinary,
              tempDir: temp.dir,
              platform,
              env,
              timeoutMs: context.deps.smokeTimeoutMs ?? 20_000,
              settleDelayMs: context.deps.settleDelayMs ?? 100
            }
            const smokeControl: DoctorSmokeControl = {
              trackChild: (child) => resources.trackChild(child)
            }
            const handshakeFn =
              context.deps.runSmokeHandshake ??
              ((smokeOptions: DoctorSmokeHandshakeOptions) =>
                runDoctorSmokeHandshake(smokeOptions, {
                  onSpawnedChild: smokeControl.trackChild
                }))
            const result = await handshakeFn(handshakeOptions, smokeControl)
            const details: Record<string, unknown> = {
              ran: true,
              machine: context.machine,
              viceBinary,
              viceVersion: result.viceVersion,
              binaryMonitor: result.binaryMonitor ?? false,
              textMonitor: result.textMonitor ?? false,
              cycleCount: result.cycleCount ?? null,
              durationMs: result.durationMs,
              ...(result.registers ? { registers: result.registers } : {}),
              ...(result.warnings && result.warnings.length > 0
                ? { warnings: result.warnings }
                : {})
            }
            if (!result.ok) {
              return {
                id: 'smoke-handshake',
                status: 'fail',
                message: `Smoke handshake failed: ${oneSentence(result.error ?? 'unknown VICE error')}`,
                remediation:
                  'Ensure headless VICE starts with a working binary monitor and ROM data, then re-run doctor --smoke; temporary VICE processes are cleaned up automatically.',
                details
              }
            }
            if (result.textMonitor === false) {
              return {
                id: 'smoke-handshake',
                status: 'warn',
                message:
                  'Binary monitor handshake and VICE_INFO succeeded, but the text-monitor cycle_count was unavailable; the registers fallback was used.',
                remediation:
                  'Use the bundled VICE 3.9 toolchain (or ensure the text monitor sidecar starts) so cycle_count/stopwatch are available.',
                details
              }
            }
            const cycles = result.cycleCount ? result.cycleCount.cycles : null
            return {
              id: 'smoke-handshake',
              status: 'ok',
              message: `Binary monitor handshake, VICE_INFO ${result.viceVersion ?? 'unknown'} and cycle_count (${String(cycles)} cycles) succeeded.`,
              remediation: '',
              details
            }
          })
        )
      }
    } finally {
      cleanupDoctorTempDir(temp)
      resources.untrackTempDir(temp.dir)
    }
  }

  const ok = !checks.some((check) => check.status === 'fail')
  return {
    schemaVersion: DOCTOR_SCHEMA_VERSION,
    command: 'doctor',
    ok,
    version: SERVER_VERSION,
    platform: `${platform}/${arch}`,
    checks,
    timestamp: new Date(now()).toISOString()
  }
}

export async function runDoctor(
  options: DoctorOptions,
  deps: DoctorDeps = {}
): Promise<DoctorSummary> {
  const resources = new ActiveRunResources()
  const disposeSignals = installInitSignalHandlers(resources, deps.signalHost ?? defaultSignalHost)
  try {
    return await runDoctorInternal(options, deps, resources)
  } finally {
    await resources.cleanup()
    disposeSignals()
  }
}

export function formatDoctorHuman(summary: DoctorSummary): string {
  const lines: string[] = []
  lines.push(`Commodore Studio MCP doctor ${summary.version} (${summary.platform})`)
  lines.push(`Timestamp: ${summary.timestamp}`)
  lines.push('')
  for (const check of summary.checks) {
    lines.push(`[${check.status}] ${check.id}: ${check.message}`)
    lines.push(`  remediation: ${check.remediation || '(none)'}`)
    if (check.details) lines.push(`  details: ${JSON.stringify(check.details)}`)
  }
  const okCount = summary.checks.filter((check) => check.status === 'ok').length
  const warnCount = summary.checks.filter((check) => check.status === 'warn').length
  const failCount = summary.checks.filter((check) => check.status === 'fail').length
  lines.push('')
  lines.push(
    `Summary: ${summary.ok ? 'ok' : 'failed'} (${okCount} ok, ${warnCount} warn, ${failCount} fail)`
  )
  lines.push(
    `Version: ${summary.version}; Platform: ${summary.platform}; Timestamp: ${summary.timestamp}`
  )
  return `${lines.join('\n')}\n`
}

/** CLI wrapper: print human/JSON output, keep diagnostics on stderr, return exit code. */
export async function runDoctorCommand(
  options: DoctorOptions,
  io: DoctorIO,
  deps: DoctorDeps = {}
): Promise<number> {
  try {
    const summary = await runDoctor(options, deps)
    if (options.json) {
      io.stdout(`${JSON.stringify(summary, null, 2)}\n`)
      for (const check of summary.checks) {
        if (check.status === 'ok') continue
        io.stderr(
          `doctor ${check.status} ${check.id}: ${check.message}${check.remediation ? ` ${check.remediation}` : ''}\n`
        )
      }
    } else {
      io.stdout(formatDoctorHuman(summary))
    }
    return summary.ok ? 0 : 1
  } catch (error) {
    const message = doctorFailureMessage(error)
    if (options.json) io.stdout(formatDoctorFailureJson(message))
    io.stderr(`${message}\n`)
    return 1
  }
}
