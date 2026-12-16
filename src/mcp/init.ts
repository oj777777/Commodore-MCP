// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * `commodore-studio-mcp init` onboarding: validate the host, adopt or scaffold
 * a project, verify the toolchain (and optionally build + smoke-test headless
 * VICE), and print the exact next steps and MCP client configuration.
 *
 * Filesystem writes are explicit and atomic; client config files are never
 * written unless `--write-client-config` is passed. Tests inject every
 * process/toolchain/emulator seam through `InitDeps` so unit tests never touch
 * the network or spawn a real emulator.
 */
import { Buffer } from 'node:buffer'
import type { ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  parse as parsePath,
  relative,
  resolve,
  sep
} from 'node:path'
import type { BasicTokenizer } from '../core/main/build/adapters/petcat'
import { findPetcat as findPetcatImpl, PetcatAdapter } from '../core/main/build/adapters/petcat'
import { tass64Adapter } from '../core/main/build/adapters/64tass'
import { buildProject as buildProjectImpl } from '../core/main/build/orchestrator'
import type { ToolchainAdapter } from '../core/main/build/toolchain'
import { probeVersion } from '../core/main/toolchain/status'
import type { ViceClientOptions } from '../core/main/vice/client'
import { ViceClient } from '../core/main/vice/client'
import {
  ensureRomData as ensureRomDataImpl,
  hasRomData as hasRomDataImpl,
  viceDataDir as viceDataDirImpl,
  viceSpawnEnv as viceSpawnEnvImpl,
  type RomInstallResult
} from '../core/main/vice/roms'
import { spawnVice as spawnViceImpl } from '../core/main/vice/spawn'
import type { SpawnViceOptions, SpawnViceResult } from '../core/main/vice/spawn'
import {
  projectConfigSchema,
  type BuildRequest,
  type BuildResult,
  type MachineId,
  type ProjectConfig,
  type ToolchainId
} from '../core/shared/types'
import type { InitClient, InitToolchainStrategy } from './cli'
import {
  decodeTomlUtf8,
  decodeUtf8Strict,
  isTomlTable,
  parseTomlDocument,
  serializeTomlValue,
  TomlError,
  tomlValuesEqual,
  type TomlDocument
} from './toml'
import {
  TOOLCHAIN_VERSION,
  applyToolchainEnv as applyToolchainEnvImpl,
  installToolchain as installToolchainImpl,
  resolveToolchain as resolveToolchainImpl,
  type ResolvedToolchain
} from './toolchain'

export type { InitClient, InitToolchainStrategy }

export const MIN_NODE_VERSION = '22.22.2'
export const MIN_VICE_VERSION = '3.6'
export const RECOMMENDED_VICE_VERSION = '3.9'
export const CONFIG_FILE_NAME = 'commodore-studio.json'
export const SCAFFOLD_ENTRY = 'main.asm'
const SUPPORTED_PLATFORMS: ReadonlySet<string> = new Set(['linux', 'darwin', 'win32'])
const SUPPORTED_ARCHS: ReadonlySet<string> = new Set(['x64', 'arm64'])
const CLIENT_SERVER_NAME = 'commodore-studio'

export type InitErrorCode =
  | 'PREREQUISITE'
  | 'TTY'
  | 'TARGET'
  | 'CONFIG'
  | 'ENTRY'
  | 'TOOLCHAIN'
  | 'CLIENT_CONFIG'
  | 'BUILD'
  | 'SMOKE'
  | 'CANCELLED'

export class InitError extends Error {
  constructor(
    message: string,
    readonly code: InitErrorCode = 'PREREQUISITE'
  ) {
    super(message)
    this.name = 'InitError'
  }
}

export interface InitOptions {
  dir?: string
  yes: boolean
  machine?: MachineId
  /** True only when --machine was passed explicitly (distinguishes the c64 default). */
  machineExplicit?: boolean
  entry?: string
  toolchain: InitToolchainStrategy
  client: InitClient
  writeClientConfig?: string | true
  noInstall: boolean
  force: boolean
  smoke: boolean
  json: boolean
}

export interface BuildDepsLike {
  adapters: Map<ToolchainId, ToolchainAdapter>
  basic: BasicTokenizer
}

export interface SmokeClient {
  ping(): Promise<void>
  getViceInfo(): Promise<{ version: [number, number, number, number]; revision: string }>
  quitVice(): Promise<void>
}

export interface SmokeRunOptions {
  machine: MachineId
  prgPath?: string
  tempDir: string
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
  timeoutMs?: number
  projectDir?: string
}

export interface SmokeResult {
  ran: true
  ok: boolean
  durationMs: number
  viceVersion?: string
  binaryMonitor?: boolean
  warnings: string[]
}

export interface ViceSmokeDeps {
  spawnVice?: (options: SpawnViceOptions) => Promise<SpawnViceResult>
  connect?: (options: ViceClientOptions) => Promise<SmokeClient>
  onSpawnedChild?: (child: ChildProcess) => void
}

export interface InitSignalHost {
  on(signal: NodeJS.Signals, listener: () => void): void
  off(signal: NodeJS.Signals, listener: () => void): void
  reRaise(signal: NodeJS.Signals): void
}

export interface SmokeControl {
  trackChild(child: ChildProcess): void
}

export interface InitDeps {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  arch?: string
  nodeVersion?: string
  isTTY?: boolean
  cwd?: string
  now?: () => number
  confirm?: (question: string) => Promise<boolean>
  signalHost?: InitSignalHost
  resolveToolchain?: (options: {
    flag?: string
    env?: NodeJS.ProcessEnv
    platform?: NodeJS.Platform
    checkoutRoot?: string
  }) => ResolvedToolchain
  installToolchain?: (options: {
    platform?: NodeJS.Platform
    cacheDir?: string
  }) => Promise<ResolvedToolchain>
  applyToolchainEnv?: (toolchain: ResolvedToolchain, platform?: NodeJS.Platform) => void
  probeVersion?: (binary: string, env: NodeJS.ProcessEnv) => Promise<string | undefined>
  findPetcat?: () => string | null
  ensureRomData?: (bundledDir: string, dataDir?: string) => RomInstallResult
  hasRomData?: (dir: string) => boolean
  viceDataDir?: (platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv) => string
  viceSpawnEnv?: (
    platform: NodeJS.Platform,
    viceBinPath: string,
    base?: NodeJS.ProcessEnv
  ) => NodeJS.ProcessEnv
  buildProject?: (request: BuildRequest, deps: BuildDepsLike) => Promise<BuildResult>
  runSmoke?: (options: SmokeRunOptions, control?: SmokeControl) => Promise<SmokeResult>
}

export interface InitIO {
  stdout: (text: string) => void
  stderr: (text: string) => void
}

export interface ClientSnippet {
  client: Exclude<InitClient, 'none'>
  containerKey: 'mcp' | 'mcpServers' | 'mcp_servers'
  entry: Record<string, unknown>
  snippet: Record<string, unknown>
  rendered: string
}

export interface MergeResult {
  text: string
  changed: boolean
  existingEntry: boolean
}

export interface InitToolchainReport {
  strategy: InitToolchainStrategy
  source: ResolvedToolchain['source']
  root: string
  viceBinDir: string
  viceBinary: string
  viceVersion: string
  viceRecommended: boolean
  tassPath: string
  tassVersion?: string
  petcatPath?: string
  petcatRequired: boolean
  roms: { dataDir: string; ready: boolean; copied: number }
  downloaded: boolean
  checksumVerified: boolean
}

export interface InitBuildReport {
  ran: boolean
  ok?: boolean
  prgPath?: string
  durationMs?: number
}

export interface InitSmokeReport {
  ran: boolean
  ok?: boolean
  durationMs?: number
  viceVersion?: string
  binaryMonitor?: boolean
  warnings?: string[]
}

export interface InitClientConfigInfo {
  path: string
  client: Exclude<InitClient, 'none'>
  action: 'created' | 'merged' | 'updated' | 'unchanged'
  backupPath?: string
}

export interface InitResult {
  schemaVersion: 1
  command: 'init'
  ok: true
  projectDir: string
  name: string
  machine: MachineId
  entry: string
  entryPath: string
  entryKind: 'asm' | 'basic'
  configPath: string
  actions: {
    directory: 'created' | 'existing'
    config: 'created' | 'adopted' | 'overwritten'
    entry: 'created' | 'adopted' | 'overwritten'
  }
  toolchain: InitToolchainReport
  build: InitBuildReport
  smoke: InitSmokeReport
  client: InitClient
  mcpConfig: Record<string, unknown>
  clientSnippet?: string
  clientConfig?: InitClientConfigInfo
  nextSteps: string[]
  warnings: string[]
}

interface MachineScaffold {
  loadAddress: number
  code: string[]
}

const MACHINE_SCAFFOLDS: Record<MachineId, MachineScaffold> = {
  c64: {
    loadAddress: 0x0801,
    code: [
      '        lda #$00',
      '        sta $d020              ; black border',
      '        sta $d021              ; black background',
      '        rts'
    ]
  },
  c128: {
    loadAddress: 0x1c01,
    code: [
      '        lda #$00',
      '        sta $d020              ; black border',
      '        sta $d021              ; black background',
      '        rts'
    ]
  },
  vic20: {
    loadAddress: 0x1001,
    code: [
      '        lda #$00',
      '        sta $900f              ; black border and background',
      '        rts'
    ]
  },
  pet: {
    loadAddress: 0x0401,
    code: ['        lda #$00', '        rts']
  },
  plus4: {
    loadAddress: 0x1001,
    code: [
      '        lda #$00',
      '        sta $ff19              ; black border and background',
      '        rts'
    ]
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function oneSentence(message: string): string {
  const trimmed = message.trim()
  if (trimmed.length === 0) return 'Initialization failed.'
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`
}

export function parseSemver(version: string | undefined): [number, number, number] | null {
  if (!version) return null
  const match = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(version.trim())
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3] ?? '0')]
}

export function compareSemver(
  left: [number, number, number],
  right: [number, number, number]
): number {
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] - right[index]
  }
  return 0
}

export function isNodeVersionSupported(version: string): boolean {
  const parsed = parseSemver(version)
  const minimum = parseSemver(MIN_NODE_VERSION)
  return parsed !== null && minimum !== null && compareSemver(parsed, minimum) >= 0
}

export function isSupportedPlatform(platform: string, arch: string): boolean {
  return SUPPORTED_PLATFORMS.has(platform) && SUPPORTED_ARCHS.has(arch)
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
  const base = xdg && isAbsolute(xdg) ? xdg : join(homeDir(env), '.cache')
  return base
}

function toolchainCacheDir(env: NodeJS.ProcessEnv): string {
  return join(cacheBaseDir(env), 'commodore-studio', 'toolchain', TOOLCHAIN_VERSION)
}

function writablePathError(label: string, target: string, guidance: string): string | null {
  if (!target) return `${label} is not set; ${guidance}.`
  let current = resolve(target)
  for (;;) {
    try {
      const info = statSync(current)
      if (!info.isDirectory()) {
        return `${label} ${target} is not a directory; ${guidance}.`
      }
      try {
        accessSync(current, constants.W_OK)
      } catch {
        return `${label} ${target} is not writable; ${guidance}.`
      }
      return null
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        return `${label} ${target} is not accessible (${errorMessage(error)}); ${guidance}.`
      }
      const parent = dirname(current)
      if (parent === current) {
        return `${label} ${target} is not accessible; ${guidance}.`
      }
      current = parent
    }
  }
}

function checkPrerequisites(
  options: InitOptions,
  deps: InitDeps,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  arch: string
): void {
  const nodeVersion = deps.nodeVersion ?? process.version
  if (!isNodeVersionSupported(nodeVersion)) {
    throw new InitError(
      `Node.js >= ${MIN_NODE_VERSION} is required (found ${nodeVersion.replace(/^v/, '')}); upgrade Node.js and re-run init.`,
      'PREREQUISITE'
    )
  }
  if (!isSupportedPlatform(platform, arch)) {
    throw new InitError(
      `Unsupported platform "${platform}/${arch}"; init supports linux, darwin and win32 on x64 or arm64.`,
      'PREREQUISITE'
    )
  }
  const home = homeDir(env)
  const homeError = writablePathError(
    'Home directory',
    home,
    'set HOME (or USERPROFILE) to a writable directory and retry'
  )
  if (homeError) throw new InitError(homeError, 'PREREQUISITE')
  const cache = cacheBaseDir(env)
  const cacheError = writablePathError(
    'Cache directory',
    cache,
    'set XDG_CACHE_HOME or HOME to a writable directory and retry'
  )
  if (cacheError) throw new InitError(cacheError, 'PREREQUISITE')

  const isTTY = deps.isTTY ?? Boolean(process.stdin.isTTY)
  if (!options.yes && !isTTY) {
    throw new InitError(
      'stdin is not a TTY; re-run init with --yes for non-interactive setup or run it in an interactive terminal.',
      'TTY'
    )
  }
}

export function createProjectConfig(name: string, machine: MachineId): ProjectConfig {
  return { schemaVersion: 1, name, machine, toolchain: '64tass' }
}

export function renderProjectConfig(config: ProjectConfig): string {
  return `${JSON.stringify(config, null, 2)}\n`
}

function hex4(value: number): string {
  return value.toString(16).padStart(4, '0')
}

function renderBasicStub(loadAddress: number, entryAddress: number): string {
  const digits = [...String(entryAddress)].map((char) => char.charCodeAt(0))
  const line = [0x0a, 0x00, 0x9e, ...digits, 0x00]
  const nextLine = loadAddress + 2 + line.length
  const bytes = [nextLine & 0xff, (nextLine >>> 8) & 0xff, ...line, 0x00, 0x00]
  return bytes.map((byte) => `$${byte.toString(16).padStart(2, '0')}`).join(',')
}

/** Deterministic minimal 64tass source with a BASIC SYS stub for every machine. */
export function minimalAsmFor(machine: MachineId): string {
  const scaffold = MACHINE_SCAFFOLDS[machine]
  const entryAddress = scaffold.loadAddress + 0x0f
  return [
    `* = $${hex4(scaffold.loadAddress)}`,
    `        ; 10 SYS ${entryAddress}`,
    `        .byte ${renderBasicStub(scaffold.loadAddress, entryAddress)}`,
    `* = $${hex4(entryAddress)}`,
    'main:',
    ...scaffold.code,
    ''
  ].join('\n')
}

function isWithin(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/**
 * Resolve symlinks in the longest existing prefix of `path`, then append any
 * missing tail components. This lets confinement checks compare canonical
 * locations before a target or project directory has been created.
 */
function canonicalizePath(path: string): string {
  const absolute = resolve(path)
  const missing: string[] = []
  let current = absolute
  for (;;) {
    try {
      const real = realpathSync(current)
      return missing.length === 0 ? real : resolve(real, ...missing)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
      const parent = dirname(current)
      if (parent === current) return absolute
      missing.unshift(basename(current))
      current = parent
    }
  }
}

/**
 * macOS ships root-level compatibility symlinks (`/var` -> `/private/var`,
 * `/tmp` -> `/private/tmp`, `/etc` -> `/private/etc`). Their paths are normal
 * system locations returned by APIs such as `os.tmpdir()` and are not
 * user-controlled symlink escapes, so they are not rejected as config/project
 * symlink components. Any user-created symlink below them is still rejected.
 */
const TRUSTED_SYSTEM_SYMLINKS: Readonly<Record<string, string>> =
  process.platform === 'darwin'
    ? {
        '/var': '/private/var',
        '/tmp': '/private/tmp',
        '/etc': '/private/etc'
      }
    : {}

function isTrustedSystemSymlink(candidate: string): boolean {
  const expected = TRUSTED_SYSTEM_SYMLINKS[resolve(candidate)]
  if (expected === undefined) return false
  try {
    return realpathSync(candidate) === expected
  } catch {
    return false
  }
}

/**
 * Return the first symlink component along `path` (optionally only below
 * `startAfter`, which is used to trust a project root that is itself a symlink).
 */
function findSymlinkComponent(path: string, startAfter?: string): string | null {
  const absolute = resolve(path)
  let current: string
  let remainder: string
  if (startAfter !== undefined) {
    const base = resolve(startAfter)
    if (!isWithin(base, absolute)) return null
    current = base
    remainder = relative(base, absolute)
  } else {
    current = parsePath(absolute).root
    remainder = absolute.slice(current.length)
  }
  for (const part of remainder.split(sep).filter((segment) => segment.length > 0)) {
    current = join(current, part)
    let info
    try {
      info = lstatSync(current)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') return null
      throw error
    }
    if (info.isSymbolicLink() && !isTrustedSystemSymlink(current)) return current
  }
  return null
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

function exeName(base: string, platform: NodeJS.Platform): string {
  return platform === 'win32' ? `${base}.exe` : base
}

function detectMachineFromSource(path: string, kind: 'asm' | 'basic'): MachineId | undefined {
  if (kind !== 'asm') return undefined
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
  const match = /\*\s*=\s*\$([0-9a-fA-F]{4})/.exec(text)
  if (!match) return undefined
  switch (match[1].toLowerCase()) {
    case '0801':
      return 'c64'
    case '1c01':
      return 'c128'
    case '0401':
      return 'pet'
    case '1001':
      return /ff19|\bplus4\b/i.test(text) ? 'plus4' : 'vic20'
    default:
      return undefined
  }
}

function entryKindFor(path: string): 'asm' | 'basic' {
  return extname(path).toLowerCase() === '.bas' ? 'basic' : 'asm'
}

function normalizeEntryPath(
  projectDir: string,
  raw: string
): { absolute: string; relative: string; kind: 'asm' | 'basic' } {
  if (raw.trim() === '' || raw.includes('\0')) {
    throw new InitError('--entry must be a non-empty project-relative file path.', 'ENTRY')
  }
  if (isAbsolute(raw)) {
    throw new InitError(
      '--entry must be a project-relative path; pass a confined path such as main.asm.',
      'ENTRY'
    )
  }
  const absolute = resolve(projectDir, raw)
  if (!isWithin(projectDir, absolute)) {
    throw new InitError(
      `Entry "${raw}" is outside the project directory; pass a confined project-relative path.`,
      'ENTRY'
    )
  }
  const extension = extname(absolute).toLowerCase()
  if (extension !== '.asm' && extension !== '.bas') {
    throw new InitError(`Entry "${raw}" must be an .asm or .bas source file.`, 'ENTRY')
  }
  return {
    absolute,
    relative: relative(projectDir, absolute).split(sep).join('/'),
    kind: entryKindFor(absolute)
  }
}

function assertConfinedEntryFile(projectDir: string, absolute: string, relativePath: string): void {
  const lexicalProject = resolve(projectDir)
  let realProject: string
  try {
    realProject = canonicalizePath(lexicalProject)
  } catch (error) {
    throw new InitError(
      `Could not resolve the project directory "${projectDir}" (${errorMessage(error)}); retry with a valid project path.`,
      'ENTRY'
    )
  }
  let symlink: string | null
  try {
    symlink = findSymlinkComponent(absolute, lexicalProject)
  } catch (error) {
    throw new InitError(
      `Could not inspect entry "${relativePath}" (${errorMessage(error)}); use a confined regular source file.`,
      'ENTRY'
    )
  }
  if (symlink !== null) {
    if (resolve(symlink) === resolve(absolute)) {
      throw new InitError(
        `Entry file "${relativePath}" is a symlink; use a confined regular source file.`,
        'ENTRY'
      )
    }
    throw new InitError(
      `Entry path "${relativePath}" traverses a symlinked directory component; use a confined regular source file.`,
      'ENTRY'
    )
  }
  let info
  try {
    info = lstatSync(absolute)
  } catch {
    throw new InitError(
      `Entry file "${relativePath}" does not exist; create it or omit --entry to use main.asm/main.bas.`,
      'ENTRY'
    )
  }
  if (info.isSymbolicLink()) {
    throw new InitError(
      `Entry file "${relativePath}" is a symlink; use a confined regular source file.`,
      'ENTRY'
    )
  }
  if (!info.isFile()) {
    throw new InitError(`Entry "${relativePath}" is not a regular file.`, 'ENTRY')
  }
  let realEntry: string
  try {
    realEntry = realpathSync(absolute)
  } catch (error) {
    throw new InitError(
      `Could not resolve entry "${relativePath}" (${errorMessage(error)}); use a confined regular source file.`,
      'ENTRY'
    )
  }
  if (!isWithin(realProject, realEntry)) {
    throw new InitError(
      `Entry "${relativePath}" resolves outside the project directory; pass a confined project-relative path.`,
      'ENTRY'
    )
  }
}

interface ExistingConfigRead {
  exists: boolean
  config?: ProjectConfig
  error?: string
}

function readExistingConfig(projectDir: string, exists: boolean): ExistingConfigRead {
  const file = join(projectDir, CONFIG_FILE_NAME)
  if (!exists) return { exists: false }
  let raw: string
  try {
    raw = readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { exists: false }
    return {
      exists: true,
      error: `Existing ${CONFIG_FILE_NAME} could not be read (${errorMessage(error)}); fix it or re-run init with --force to replace it.`
    }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {
      exists: true,
      error: `Existing ${CONFIG_FILE_NAME} is not valid JSON; fix it or re-run init with --force to replace it.`
    }
  }
  const validated = projectConfigSchema.safeParse(parsed)
  if (!validated.success) {
    const issue = validated.error.issues[0]
    const where = issue?.path.length ? `${issue.path.join('.')}: ` : ''
    return {
      exists: true,
      error: `Existing ${CONFIG_FILE_NAME} is invalid (${where}${issue?.message ?? 'schema error'}); fix it or re-run init with --force to replace it.`
    }
  }
  return { exists: true, config: validated.data }
}

interface InspectedTarget {
  projectDir: string
  dirExists: boolean
  finalConfig: ProjectConfig
  configAction: 'created' | 'adopted' | 'overwritten'
  finalEntryRelative: string
  finalEntryAbsolute: string
  entryKind: 'asm' | 'basic'
  entryAction: 'created' | 'adopted' | 'overwritten'
  scaffoldContent?: string
  warnings: string[]
}

function listTopLevelSources(
  projectDir: string,
  dirExists: boolean
): { sources: string[]; symlinks: string[] } {
  if (!dirExists) return { sources: [], symlinks: [] }
  const sources: string[] = []
  const symlinks: string[] = []
  try {
    for (const name of readdirSync(projectDir)) {
      const extension = extname(name).toLowerCase()
      if (extension !== '.asm' && extension !== '.bas') continue
      let info
      try {
        info = lstatSync(join(projectDir, name))
      } catch {
        continue
      }
      if (info.isSymbolicLink()) symlinks.push(name)
      else if (info.isFile()) sources.push(name)
    }
  } catch {
    return { sources: [], symlinks: [] }
  }
  sources.sort()
  symlinks.sort()
  return { sources, symlinks }
}

function detectAutoEntry(
  projectDir: string,
  candidate: string
): { absolute: string; relative: string; kind: 'asm' | 'basic' } | undefined {
  const absolute = join(projectDir, candidate)
  let info
  try {
    info = lstatSync(absolute)
  } catch {
    return undefined
  }
  if (info.isSymbolicLink()) {
    throw new InitError(
      `Entry file "${candidate}" is a symlink; use a confined regular source file.`,
      'ENTRY'
    )
  }
  if (!info.isFile()) return undefined
  assertConfinedEntryFile(projectDir, absolute, candidate)
  return { absolute, relative: candidate, kind: entryKindFor(absolute) }
}

function inspectTarget(projectDir: string, options: InitOptions, deps: InitDeps): InspectedTarget {
  let dirExists = false
  try {
    const info = statSync(projectDir)
    if (!info.isDirectory()) {
      throw new InitError(
        `Init target "${projectDir}" is not a directory; choose a directory path and retry.`,
        'TARGET'
      )
    }
    dirExists = true
  } catch (error) {
    if (error instanceof InitError) throw error
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new InitError(
        `Init target "${projectDir}" is not accessible (${errorMessage(error)}); choose a writable path and retry.`,
        'TARGET'
      )
    }
  }

  const warnings: string[] = []
  const existingConfig = readExistingConfig(projectDir, dirExists)
  if (existingConfig.exists && existingConfig.error && !options.force) {
    throw new InitError(existingConfig.error, 'CONFIG')
  }

  // Resolve the chosen entry before deciding the config machine: with no valid
  // config, the source's load address is a useful machine hint.
  let chosenEntry: { absolute: string; relative: string; kind: 'asm' | 'basic' } | undefined
  if (options.entry !== undefined) {
    const normalized = normalizeEntryPath(projectDir, options.entry)
    assertConfinedEntryFile(projectDir, normalized.absolute, normalized.relative)
    chosenEntry = normalized
  } else if (dirExists) {
    for (const candidate of ['main.asm', 'main.bas']) {
      const detected = detectAutoEntry(projectDir, candidate)
      if (detected) {
        chosenEntry = detected
        break
      }
    }
    if (!chosenEntry) {
      const { sources, symlinks } = listTopLevelSources(projectDir, dirExists)
      if (symlinks.length > 0 && sources.length <= 1) {
        throw new InitError(
          `Entry file "${symlinks[0]}" is a symlink; use a confined regular source file.`,
          'ENTRY'
        )
      }
      if (sources.length > 1) {
        throw new InitError(
          `Multiple source files found (${sources.join(', ')}); pass --entry <file> to choose one.`,
          'ENTRY'
        )
      }
      if (sources.length === 1 && sources[0] !== undefined) {
        const candidate = detectAutoEntry(projectDir, sources[0])
        if (candidate) chosenEntry = candidate
      }
    }
  }

  const detectedMachine = chosenEntry
    ? detectMachineFromSource(chosenEntry.absolute, chosenEntry.kind)
    : undefined
  const requestedMachine = options.machine ?? 'c64'
  const explicitMachine = options.machineExplicit ? requestedMachine : undefined
  const fallbackName = basename(resolve(projectDir)) || 'commodore-project'

  let finalConfig: ProjectConfig
  let configAction: InspectedTarget['configAction']
  const existingValid = existingConfig.exists && existingConfig.config !== undefined
  if (existingValid && existingConfig.config) {
    if (options.force) {
      const machine = explicitMachine ?? existingConfig.config.machine
      finalConfig = createProjectConfig(existingConfig.config.name, machine)
      configAction = 'overwritten'
      warnings.push(`Replaced existing ${CONFIG_FILE_NAME} because --force was set.`)
    } else {
      if (explicitMachine && explicitMachine !== existingConfig.config.machine) {
        throw new InitError(
          `Existing ${CONFIG_FILE_NAME} uses machine "${existingConfig.config.machine}"; re-run init with --force to regenerate it as "${explicitMachine}".`,
          'CONFIG'
        )
      }
      finalConfig = existingConfig.config
      configAction = 'adopted'
    }
  } else if (existingConfig.exists) {
    // Invalid config with --force replaces it; without --force was thrown above.
    const machine = explicitMachine ?? detectedMachine ?? requestedMachine
    finalConfig = createProjectConfig(fallbackName, machine)
    configAction = 'overwritten'
    warnings.push(`Replaced existing ${CONFIG_FILE_NAME} because --force was set.`)
  } else {
    const machine = explicitMachine ?? detectedMachine ?? requestedMachine
    finalConfig = createProjectConfig(fallbackName, machine)
    configAction = 'created'
  }

  let finalEntryRelative: string
  let finalEntryAbsolute: string
  let entryKind: 'asm' | 'basic'
  let entryAction: InspectedTarget['entryAction']
  let scaffoldContent: string | undefined

  if (chosenEntry) {
    finalEntryRelative = chosenEntry.relative
    finalEntryAbsolute = chosenEntry.absolute
    entryKind = chosenEntry.kind
    if (options.force && chosenEntry.relative === SCAFFOLD_ENTRY && options.entry === undefined) {
      entryAction = 'overwritten'
      scaffoldContent = minimalAsmFor(finalConfig.machine)
      warnings.push(`Replaced existing ${SCAFFOLD_ENTRY} because --force was set.`)
    } else {
      entryAction = 'adopted'
    }
  } else {
    finalEntryRelative = SCAFFOLD_ENTRY
    finalEntryAbsolute = join(projectDir, SCAFFOLD_ENTRY)
    entryKind = 'asm'
    entryAction = 'created'
    scaffoldContent = minimalAsmFor(finalConfig.machine)
  }

  // Touch deps here only to keep the injection seam discoverable for callers;
  // no side effects are performed during inspection.
  void deps

  return {
    projectDir,
    dirExists,
    finalConfig,
    configAction,
    finalEntryRelative,
    finalEntryAbsolute,
    entryKind,
    entryAction,
    ...(scaffoldContent !== undefined ? { scaffoldContent } : {}),
    warnings
  }
}

function tempPathFor(destination: string): string {
  return join(dirname(destination), `.${basename(destination)}.tmp-${process.pid}-${randomUUID()}`)
}

function writeAtomic(
  destination: string,
  content: string | Buffer,
  overwrite: boolean,
  mode: number = 0o644
): void {
  const temp = tempPathFor(destination)
  try {
    writeFileSync(temp, content, { mode })
    try {
      chmodSync(temp, mode)
    } catch {
      // Windows ignores most POSIX permission bits.
    }
    if (overwrite) {
      renameSync(temp, destination)
      return
    }
    try {
      // Hard-linking is an atomic no-clobber create on the same filesystem.
      linkSync(temp, destination)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EEXIST') {
        throw new InitError(
          `Refusing to overwrite existing file ${destination}; pass --force to replace generated files.`,
          'TARGET'
        )
      }
      if (code === 'EPERM' || code === 'ENOSYS' || code === 'EXDEV' || code === 'EACCES') {
        try {
          copyFileSync(temp, destination, constants.COPYFILE_EXCL)
        } catch (copyError) {
          if ((copyError as NodeJS.ErrnoException).code === 'EEXIST') {
            throw new InitError(
              `Refusing to overwrite existing file ${destination}; pass --force to replace generated files.`,
              'TARGET'
            )
          }
          throw copyError
        }
      } else {
        throw error
      }
    }
  } finally {
    rmSync(temp, { force: true })
  }
}

function quotePath(path: string): string {
  return /\s/.test(path) ? JSON.stringify(path) : path
}

export function buildMcpConfig(projectDir: string): Record<string, unknown> {
  return {
    mcpServers: {
      [CLIENT_SERVER_NAME]: {
        command: 'commodore-studio-mcp',
        args: ['--project', projectDir, '--full']
      }
    }
  }
}

export function buildClientSnippet(
  client: Exclude<InitClient, 'none'>,
  projectDir: string
): ClientSnippet {
  const args = ['--project', projectDir, '--full']
  if (client === 'opencode') {
    const entry = {
      type: 'local',
      command: ['commodore-studio-mcp', ...args]
    }
    const snippet = { mcp: { [CLIENT_SERVER_NAME]: entry } }
    return {
      client,
      containerKey: 'mcp',
      entry,
      snippet,
      rendered: `${JSON.stringify(snippet, null, 2)}\n`
    }
  }
  const entry = { command: 'commodore-studio-mcp', args }
  if (client === 'codex') {
    const snippet = { mcp_servers: { [CLIENT_SERVER_NAME]: entry } }
    const rendered =
      `[mcp_servers.${CLIENT_SERVER_NAME}]\n` +
      `command = "commodore-studio-mcp"\n` +
      `args = [${args.map((arg) => JSON.stringify(arg)).join(', ')}]\n`
    return { client, containerKey: 'mcp_servers', entry, snippet, rendered }
  }
  const snippet = { mcpServers: { [CLIENT_SERVER_NAME]: entry } }
  return {
    client,
    containerKey: 'mcpServers',
    entry,
    snippet,
    rendered: `${JSON.stringify(snippet, null, 2)}\n`
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function mergeClientConfigText(
  existingText: string | null,
  snippet: ClientSnippet
): MergeResult {
  let base: Record<string, unknown> = {}
  if (existingText !== null) {
    let parsed: unknown
    try {
      parsed = JSON.parse(existingText)
    } catch {
      throw new Error('not valid JSON')
    }
    if (!isPlainObject(parsed)) {
      throw new Error('must contain a JSON object at the top level')
    }
    base = parsed
  }
  const containerValue = base[snippet.containerKey]
  if (containerValue !== undefined && !isPlainObject(containerValue)) {
    throw new Error(`field "${snippet.containerKey}" must be an object`)
  }
  const container = isPlainObject(containerValue) ? containerValue : ({} as Record<string, unknown>)
  const existingEntry = Object.prototype.hasOwnProperty.call(container, CLIENT_SERVER_NAME)
  const nextContainer = { ...container, [CLIENT_SERVER_NAME]: snippet.entry }
  const next: Record<string, unknown> = { ...base, [snippet.containerKey]: nextContainer }
  const nextText = `${JSON.stringify(next, null, 2)}\n`
  if (existingText !== null) {
    const before = `${JSON.stringify(base, null, 2)}\n`
    if (before === nextText) {
      return { text: existingText, changed: false, existingEntry }
    }
  }
  return { text: nextText, changed: true, existingEntry }
}

function isServerPath(path: string[]): boolean {
  return path.length >= 2 && path[0] === 'mcp_servers' && path[1] === CLIENT_SERVER_NAME
}

function appendTomlBlock(existingText: string, desiredBlock: string): string {
  const newline = existingText.includes('\r\n') ? '\r\n' : '\n'
  const block = desiredBlock.split('\n').join(newline)
  const body = existingText.replace(/\s+$/, '')
  if (body.length === 0) return `${block}${newline}`
  return `${body}${newline}${newline}${block}${newline}`
}

function mergeRemovalRanges(ranges: Array<[number, number]>): Array<[number, number]> {
  const sorted = [...ranges].sort((left, right) => left[0] - right[0] || left[1] - right[1])
  const merged: Array<[number, number]> = []
  for (const range of sorted) {
    const last = merged[merged.length - 1]
    if (!last || range[0] > last[1]) merged.push([range[0], range[1]])
    else last[1] = Math.max(last[1], range[1])
  }
  return merged
}

function findHeaderSectionEnd(
  document: TomlDocument,
  headerIndex: number,
  headerEnd: number
): number {
  let end = headerEnd
  for (let index = headerIndex + 1; index < document.statements.length; index += 1) {
    const statement = document.statements[index]
    if (!statement || statement.kind !== 'assignment') break
    end = Math.max(end, statement.statementEnd)
  }
  return end
}

interface InlineMcpServersSpan {
  value: Record<string, unknown>
  valueStart: number
  valueEnd: number
}

function findRootInlineMcpServers(document: TomlDocument): InlineMcpServersSpan | undefined {
  for (const statement of document.statements) {
    if (
      statement.kind === 'assignment' &&
      statement.keyPath.length === 1 &&
      statement.keyPath[0] === 'mcp_servers' &&
      statement.valueKind === 'inline-table' &&
      isTomlTable(statement.value)
    ) {
      return {
        value: statement.value as Record<string, unknown>,
        valueStart: statement.valueStart,
        valueEnd: statement.valueEnd
      }
    }
  }
  return undefined
}

export function mergeTomlClientConfigText(
  existingText: string | null,
  snippet: ClientSnippet
): MergeResult {
  const desiredBlock = snippet.rendered.trimEnd()
  if (existingText === null || existingText.trim() === '') {
    return {
      text: `${desiredBlock}\n`,
      changed: true,
      existingEntry: false
    }
  }

  const document = parseTomlDocument(existingText)
  const root = document.value
  const mcpServers = root.mcp_servers
  if (mcpServers !== undefined && !isTomlTable(mcpServers)) {
    throw new Error('field "mcp_servers" must be a table')
  }
  const hasExisting =
    isTomlTable(mcpServers) && Object.prototype.hasOwnProperty.call(mcpServers, CLIENT_SERVER_NAME)
  const existingValue =
    hasExisting && isTomlTable(mcpServers) ? mcpServers[CLIENT_SERVER_NAME] : undefined
  if (hasExisting && tomlValuesEqual(existingValue, snippet.entry)) {
    return { text: existingText, changed: false, existingEntry: true }
  }

  const inlineMcpServers = findRootInlineMcpServers(document)
  if (inlineMcpServers) {
    const nextMcpServers = {
      ...inlineMcpServers.value,
      [CLIENT_SERVER_NAME]: snippet.entry
    }
    const replacement = serializeTomlValue(nextMcpServers)
    const nextText =
      existingText.slice(0, inlineMcpServers.valueStart) +
      replacement +
      existingText.slice(inlineMcpServers.valueEnd)
    return { text: nextText, changed: true, existingEntry: hasExisting }
  }

  if (!hasExisting) {
    return {
      text: appendTomlBlock(existingText, desiredBlock),
      changed: true,
      existingEntry: false
    }
  }

  const ranges: Array<[number, number]> = []
  let matched = false
  for (let index = 0; index < document.statements.length; index += 1) {
    const statement = document.statements[index]
    if (!statement) continue
    if (statement.kind === 'assignment') {
      if (isServerPath(statement.keyPath)) {
        matched = true
        ranges.push([statement.statementStart, statement.statementEnd])
      }
      continue
    }
    if (isServerPath(statement.path)) {
      matched = true
      ranges.push([
        statement.statementStart,
        findHeaderSectionEnd(document, index, statement.statementEnd)
      ])
    }
  }
  if (!matched) {
    throw new Error(`could not locate the existing "${CLIENT_SERVER_NAME}" TOML entry to replace`)
  }
  let stripped = existingText
  for (const [start, end] of mergeRemovalRanges(ranges).reverse()) {
    stripped = stripped.slice(0, start) + stripped.slice(end)
  }
  return {
    text: appendTomlBlock(stripped, desiredBlock),
    changed: true,
    existingEntry: true
  }
}

function defaultClientConfigPath(
  client: Exclude<InitClient, 'none'>,
  env: NodeJS.ProcessEnv
): string {
  const home = homeDir(env)
  const xdg = env.XDG_CONFIG_HOME?.trim()
  const configBase = xdg && isAbsolute(xdg) ? xdg : join(home, '.config')
  if (client === 'opencode') return join(configBase, 'opencode', 'opencode.json')
  if (client === 'claude') return join(home, '.claude.json')
  return join(home, '.codex', 'config.toml')
}

interface ClientConfigPlan {
  path: string
  projectDir: string
  client: Exclude<InitClient, 'none'>
  snippet: ClientSnippet
  existingBytes: Buffer | null
  existingText: string | null
  mergedText: string
  changed: boolean
  action: InitClientConfigInfo['action']
  backupPath?: string
}

/**
 * Validate a client-config target before it is inspected, read, backed up or
 * written. Symlink components are rejected and the canonical target must stay
 * outside the canonical project root (so an alias symlink cannot smuggle a
 * config into the project).
 */
function assertClientConfigPathSafe(configPath: string, projectDir: string): { exists: boolean } {
  let realProject: string
  let realTarget: string
  try {
    realProject = canonicalizePath(projectDir)
    realTarget = canonicalizePath(configPath)
  } catch (error) {
    throw new InitError(
      `Could not resolve client config path "${configPath}" (${errorMessage(error)}); pass a confined absolute file path outside the project.`,
      'CLIENT_CONFIG'
    )
  }
  let symlink: string | null
  try {
    symlink = findSymlinkComponent(configPath)
  } catch (error) {
    throw new InitError(
      `Could not inspect client config path "${configPath}" (${errorMessage(error)}).`,
      'CLIENT_CONFIG'
    )
  }
  if (symlink !== null) {
    const leaf = resolve(symlink) === resolve(configPath)
    const inside = isWithin(realProject, realTarget)
    const detail = leaf
      ? `path "${configPath}" is a symlink`
      : `path "${configPath}" contains a symlink component "${symlink}"`
    throw new InitError(
      `--write-client-config ${detail}${
        inside ? ' and resolves inside the project directory' : ''
      }; use a confined regular file path outside the project.`,
      'CLIENT_CONFIG'
    )
  }
  if (isWithin(realProject, realTarget)) {
    throw new InitError(
      `--write-client-config path "${configPath}" resolves inside the project directory; pass a path outside the project (non-confined paths are rejected).`,
      'CLIENT_CONFIG'
    )
  }
  if (isWithin(resolve(projectDir), resolve(configPath))) {
    throw new InitError(
      `--write-client-config path "${configPath}" is inside the project directory; pass a path outside the project (non-confined paths are rejected).`,
      'CLIENT_CONFIG'
    )
  }

  let exists = false
  try {
    const info = lstatSync(configPath)
    if (info.isSymbolicLink()) {
      throw new InitError(
        `--write-client-config path "${configPath}" is a symlink; use a confined regular file path outside the project.`,
        'CLIENT_CONFIG'
      )
    }
    if (info.isDirectory()) {
      throw new InitError(
        `--write-client-config path "${configPath}" is a directory; pass a file path.`,
        'CLIENT_CONFIG'
      )
    }
    if (!info.isFile()) {
      throw new InitError(
        `--write-client-config path "${configPath}" is not a regular file.`,
        'CLIENT_CONFIG'
      )
    }
    exists = true
  } catch (error) {
    if (error instanceof InitError) throw error
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT') {
      throw new InitError(
        `Could not inspect client config path "${configPath}" (${errorMessage(error)}).`,
        'CLIENT_CONFIG'
      )
    }
  }
  if (exists) {
    try {
      const parent = statSync(dirname(configPath))
      if (!parent.isDirectory()) {
        throw new InitError(
          `Client config parent "${dirname(configPath)}" is not a directory.`,
          'CLIENT_CONFIG'
        )
      }
    } catch (error) {
      if (error instanceof InitError) throw error
      throw new InitError(
        `Client config parent "${dirname(configPath)}" is not accessible.`,
        'CLIENT_CONFIG'
      )
    }
  }
  return { exists }
}

function planClientConfig(
  options: InitOptions,
  env: NodeJS.ProcessEnv,
  projectDir: string
): ClientConfigPlan | undefined {
  if (options.writeClientConfig === undefined) return undefined
  if (options.client === 'none') {
    throw new InitError(
      '--write-client-config requires --client opencode, claude or codex so the config format is known.',
      'CLIENT_CONFIG'
    )
  }
  const client = options.client
  let rawPath: string
  if (options.writeClientConfig === true) {
    rawPath = defaultClientConfigPath(client, env)
  } else {
    rawPath = options.writeClientConfig
  }
  if (rawPath.trim() === '' || rawPath.includes('\0')) {
    throw new InitError('--write-client-config needs a valid file path.', 'CLIENT_CONFIG')
  }
  if (!isAbsolute(rawPath)) {
    throw new InitError(
      '--write-client-config path must be absolute; pass an explicit absolute client config file path.',
      'CLIENT_CONFIG'
    )
  }
  const configPath = resolve(rawPath)
  const { exists: existing } = assertClientConfigPathSafe(configPath, projectDir)

  let existingBytes: Buffer | null = null
  let existingText: string | null = null
  if (existing) {
    try {
      existingBytes = readFileSync(configPath)
    } catch (error) {
      throw new InitError(
        `Could not read existing client config "${configPath}": ${errorMessage(error)}`,
        'CLIENT_CONFIG'
      )
    }
  }

  const snippet = buildClientSnippet(client, projectDir)
  const format = client === 'codex' && configPath.toLowerCase().endsWith('.toml') ? 'toml' : 'json'
  let merged: MergeResult
  try {
    if (existingBytes !== null) {
      if (format === 'toml') {
        existingText = decodeTomlUtf8(existingBytes)
      } else {
        try {
          existingText = decodeUtf8Strict(existingBytes)
        } catch {
          throw new Error('not valid JSON (not valid UTF-8)')
        }
      }
    }
    merged =
      format === 'toml'
        ? mergeTomlClientConfigText(existingText, snippet)
        : mergeClientConfigText(existingText, snippet)
  } catch (error) {
    const detail = errorMessage(error)
    if (detail === 'not valid JSON') {
      throw new InitError(
        `Existing client config at "${configPath}" is not valid JSON; fix it or remove it before retrying.`,
        'CLIENT_CONFIG'
      )
    }
    if (detail === 'not valid JSON (not valid UTF-8)') {
      throw new InitError(
        `Existing client config at "${configPath}" is not valid JSON (not valid UTF-8); fix it or remove it before retrying.`,
        'CLIENT_CONFIG'
      )
    }
    if (error instanceof TomlError) {
      throw new InitError(
        `Existing client config at "${configPath}" is not valid TOML (${detail}); fix it before retrying.`,
        'CLIENT_CONFIG'
      )
    }
    throw new InitError(
      `Existing client config at "${configPath}" is invalid (${detail}); fix it before retrying.`,
      'CLIENT_CONFIG'
    )
  }
  if (existingText !== null && merged.existingEntry && merged.changed && !options.force) {
    throw new InitError(
      `Client config at "${configPath}" already defines "${CLIENT_SERVER_NAME}"; re-run init with --force to replace it (a backup will be created).`,
      'CLIENT_CONFIG'
    )
  }

  let action: InitClientConfigInfo['action']
  if (existingText === null) action = 'created'
  else if (!merged.changed) action = 'unchanged'
  else if (merged.existingEntry) action = 'updated'
  else action = 'merged'
  return {
    path: configPath,
    projectDir,
    client,
    snippet,
    existingBytes,
    existingText,
    mergedText: merged.text,
    changed: merged.changed,
    action,
    ...(existingText !== null && merged.changed ? { backupPath: `${configPath}.bak` } : {})
  }
}

function applyClientConfigPlan(plan: ClientConfigPlan): InitClientConfigInfo {
  try {
    const check = assertClientConfigPathSafe(plan.path, plan.projectDir)
    if (check.exists !== (plan.existingText !== null)) {
      throw new InitError(
        `Client config path "${plan.path}" changed during initialization; retry init.`,
        'CLIENT_CONFIG'
      )
    }
    mkdirSync(dirname(plan.path), { recursive: true })
    assertClientConfigPathSafe(plan.path, plan.projectDir)
    if (plan.backupPath && plan.existingBytes !== null) {
      writeAtomic(plan.backupPath, plan.existingBytes, true, 0o600)
    }
    if (plan.action !== 'unchanged') {
      writeAtomic(plan.path, plan.mergedText, plan.existingText !== null, 0o600)
    }
  } catch (error) {
    if (error instanceof InitError) throw error
    throw new InitError(
      `Could not write client config at "${plan.path}": ${errorMessage(error)}`,
      'CLIENT_CONFIG'
    )
  }
  return {
    path: plan.path,
    client: plan.client,
    action: plan.action,
    ...(plan.backupPath ? { backupPath: plan.backupPath } : {})
  }
}

async function resolveAndVerifyToolchain(
  options: InitOptions,
  deps: InitDeps,
  entryKind: 'asm' | 'basic',
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  warnings: string[]
): Promise<InitToolchainReport> {
  const resolveFn = deps.resolveToolchain ?? resolveToolchainImpl
  let toolchain: ResolvedToolchain | undefined
  let resolveError: unknown
  try {
    toolchain = resolveFn({ env, platform })
  } catch (error) {
    resolveError = error
  }

  const canDownload = !options.noInstall && options.toolchain !== 'path'
  let downloaded = false
  if (!toolchain && canDownload) {
    if (platform !== 'linux' && platform !== 'darwin') {
      throw new InitError(
        `Automatic toolchain download is only supported on Linux and macOS (${platform}); install VICE >=${MIN_VICE_VERSION} and 64tass manually and add them to PATH or set COMMODORE_STUDIO_TOOLCHAIN.`,
        'TOOLCHAIN'
      )
    }
    const installFn = deps.installToolchain ?? installToolchainImpl
    try {
      toolchain = await installFn({
        platform,
        cacheDir: toolchainCacheDir(env)
      })
    } catch (error) {
      throw new InitError(
        `Automatic toolchain download failed: ${oneSentence(errorMessage(error)).replace(/\.$/, '')}. Install VICE >=${MIN_VICE_VERSION} and 64tass manually and add them to PATH or set COMMODORE_STUDIO_TOOLCHAIN.`,
        'TOOLCHAIN'
      )
    }
    downloaded = true
  } else if (!toolchain) {
    if (options.noInstall) {
      throw new InitError(
        'No Commodore toolchain found and --no-install was set; install VICE >=3.6 and 64tass, or omit --no-install to download the pinned toolchain.',
        'TOOLCHAIN'
      )
    }
    if (options.toolchain === 'path') {
      throw new InitError(
        'No local Commodore toolchain found with --toolchain path; install VICE >=3.6 and 64tass (or set COMMODORE_STUDIO_TOOLCHAIN) and retry, or use --toolchain auto.',
        'TOOLCHAIN'
      )
    }
    throw new InitError(oneSentence(errorMessage(resolveError)), 'TOOLCHAIN')
  }

  const applyEnv = deps.applyToolchainEnv ?? applyToolchainEnvImpl
  applyEnv(toolchain)

  const viceBinary = join(toolchain.viceBinDir, exeName('x64sc', platform))
  if (!isExecutableFile(viceBinary, platform)) {
    throw new InitError(
      `VICE x64sc was not found or is not executable at ${viceBinary}; reinstall the toolchain or select another with --toolchain.`,
      'TOOLCHAIN'
    )
  }
  if (!isExecutableFile(toolchain.tassPath, platform)) {
    throw new InitError(
      `64tass was not found or is not executable at ${toolchain.tassPath}; reinstall the toolchain.`,
      'TOOLCHAIN'
    )
  }

  const probe = deps.probeVersion ?? ((binary, probeEnv) => probeVersion(binary, probeEnv))
  const viceSpawnEnvFn = deps.viceSpawnEnv ?? viceSpawnEnvImpl
  const viceEnv = viceSpawnEnvFn(platform, viceBinary, env)
  const viceVersion = await probe(viceBinary, viceEnv)
  const viceParsed = parseSemver(viceVersion)
  const minimumVice = parseSemver(MIN_VICE_VERSION)
  if (!viceParsed || !minimumVice) {
    throw new InitError(
      `Could not determine the VICE version from ${viceBinary}; install VICE >=${MIN_VICE_VERSION} (${RECOMMENDED_VICE_VERSION} recommended) and retry.`,
      'TOOLCHAIN'
    )
  }
  if (compareSemver(viceParsed, minimumVice) < 0) {
    throw new InitError(
      `VICE >= ${MIN_VICE_VERSION} is required (found ${viceVersion}); install VICE ${RECOMMENDED_VICE_VERSION} and retry.`,
      'TOOLCHAIN'
    )
  }
  const recommendedParsed = parseSemver(RECOMMENDED_VICE_VERSION)
  const viceRecommended =
    recommendedParsed !== null && compareSemver(viceParsed, recommendedParsed) >= 0
  if (!viceRecommended) {
    warnings.push(`VICE ${viceVersion} detected; VICE ${RECOMMENDED_VICE_VERSION} is recommended.`)
  }
  const tassVersion = await probe(toolchain.tassPath, env)
  const petcatRequired = entryKind === 'basic'
  const findPetcatFn = deps.findPetcat ?? findPetcatImpl
  let petcatPath: string | null = petcatRequired ? findPetcatFn() : null
  if (!petcatRequired) {
    // For assembly projects petcat is optional, but still report it if present.
    try {
      petcatPath = findPetcatFn()
    } catch {
      petcatPath = null
    }
  }
  if (petcatRequired && (!petcatPath || !isExecutableFile(petcatPath, platform))) {
    throw new InitError(
      `petcat is required for BASIC entries but was not found or is not executable${petcatPath ? ` at ${petcatPath}` : ''}; install VICE (petcat ships with it) or set COMMODORE_STUDIO_PETCAT_PATH.`,
      'TOOLCHAIN'
    )
  }
  const validPetcatPath =
    petcatPath && isExecutableFile(petcatPath, platform) ? petcatPath : undefined

  const dataDirFn = deps.viceDataDir ?? viceDataDirImpl
  const dataDir = dataDirFn(platform, env)
  const bundledDir = join(toolchain.root, 'vice', 'share', 'vice')
  const ensureFn = deps.ensureRomData ?? ensureRomDataImpl
  let copied: number
  try {
    const result = ensureFn(bundledDir, dataDir)
    copied = result.copied
  } catch (error) {
    throw new InitError(
      `Could not install VICE ROM data into ${dataDir}: ${oneSentence(errorMessage(error))}`,
      'TOOLCHAIN'
    )
  }
  const hasRomsFn = deps.hasRomData ?? hasRomDataImpl
  const romsReady = hasRomsFn(dataDir) || hasRomsFn(bundledDir)
  if (!romsReady) {
    throw new InitError(
      `VICE ROM data was not found in ${bundledDir} or ${dataDir}; install VICE ROMs or use the pinned toolchain and retry.`,
      'TOOLCHAIN'
    )
  }

  return {
    strategy: options.toolchain,
    source: toolchain.source,
    root: toolchain.root,
    viceBinDir: toolchain.viceBinDir,
    viceBinary,
    viceVersion: viceVersion as string,
    viceRecommended,
    tassPath: toolchain.tassPath,
    ...(tassVersion ? { tassVersion } : {}),
    ...(validPetcatPath ? { petcatPath: validPetcatPath } : {}),
    petcatRequired,
    roms: { dataDir, ready: romsReady, copied },
    downloaded,
    checksumVerified: downloaded
  }
}

function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null
}

const terminatingChildren = new WeakMap<ChildProcess, Promise<void>>()

async function doTerminateSmokeChild(child: ChildProcess): Promise<void> {
  if (hasExited(child)) return
  let resolveExit: (() => void) | undefined
  const exited = new Promise<void>((resolve) => {
    resolveExit = resolve
  })
  const onExit = (): void => resolveExit?.()
  child.once('exit', onExit)
  let forceTimer: NodeJS.Timeout | undefined
  let graceTimer: NodeJS.Timeout | undefined
  const grace = new Promise<void>((resolve) => {
    graceTimer = setTimeout(resolve, 5000)
  })
  try {
    try {
      child.kill('SIGTERM')
    } catch {
      return
    }
    forceTimer = setTimeout(() => {
      if (!hasExited(child)) {
        try {
          child.kill('SIGKILL')
        } catch {
          // Already gone.
        }
      }
    }, 2000)
    await Promise.race([exited, grace])
  } finally {
    if (forceTimer) clearTimeout(forceTimer)
    if (graceTimer) clearTimeout(graceTimer)
    child.off('exit', onExit)
  }
}

export function terminateSmokeChild(child: ChildProcess): Promise<void> {
  if (hasExited(child)) return Promise.resolve()
  const existing = terminatingChildren.get(child)
  if (existing) return existing
  const promise = doTerminateSmokeChild(child).finally(() => {
    terminatingChildren.delete(child)
  })
  terminatingChildren.set(child, promise)
  return promise
}

export class ActiveRunResources {
  private readonly children = new Set<ChildProcess>()
  private readonly tempDirs = new Map<string, string[]>()
  private readonly cleanups = new Set<() => Promise<void> | void>()
  private cleanupPromise: Promise<void> | undefined
  private closed = false

  trackChild(child: ChildProcess): void {
    if (this.closed) {
      void terminateSmokeChild(child)
      return
    }
    if (hasExited(child) || this.children.has(child)) return
    this.children.add(child)
    child.once('exit', () => {
      this.children.delete(child)
    })
    child.once('error', () => {
      this.children.delete(child)
    })
  }

  /**
   * Track an extra task (for example killing an isolated build process group)
   * that must finish before temporary directories are removed on signal/exit.
   * Returns a disposer for normal cleanup paths.
   */
  trackCleanup(fn: () => Promise<void> | void): () => void {
    if (this.closed) {
      void Promise.resolve()
        .then(fn)
        .catch(() => undefined)
      return () => undefined
    }
    this.cleanups.add(fn)
    return () => {
      this.cleanups.delete(fn)
    }
  }

  trackTempDir(dir: string, cleanupParents: string[] = []): void {
    if (this.closed) {
      rmSync(dir, { recursive: true, force: true })
      for (const parent of [...cleanupParents].reverse()) {
        try {
          rmdirSync(parent)
        } catch {
          // Already removed or not empty.
        }
      }
      return
    }
    this.tempDirs.set(dir, cleanupParents)
  }

  untrackTempDir(dir: string): void {
    this.tempDirs.delete(dir)
  }

  cleanup(): Promise<void> {
    if (this.cleanupPromise) return this.cleanupPromise
    this.closed = true
    this.cleanupPromise = (async () => {
      const children = [...this.children]
      await Promise.all(children.map((child) => terminateSmokeChild(child)))
      this.children.clear()
      const cleanups = [...this.cleanups]
      this.cleanups.clear()
      for (const cleanup of cleanups) {
        try {
          await cleanup()
        } catch {
          // Best-effort cleanup while handling a signal.
        }
      }
      for (const [dir, cleanupParents] of [...this.tempDirs]) {
        try {
          rmSync(dir, { recursive: true, force: true })
        } catch {
          // Best-effort cleanup while handling a signal.
        }
        for (const parent of [...cleanupParents].reverse()) {
          try {
            rmdirSync(parent)
          } catch {
            // Already removed or not empty (for example a concurrent run).
          }
        }
        this.tempDirs.delete(dir)
      }
    })()
    return this.cleanupPromise
  }
}

export const defaultSignalHost: InitSignalHost = {
  on: (signal, listener) => {
    process.on(signal, listener)
  },
  off: (signal, listener) => {
    process.off(signal, listener)
  },
  reRaise: (signal) => {
    const code = signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 1
    process.exitCode = code
    try {
      process.kill(process.pid, signal)
    } catch {
      process.exit(code)
    }
  }
}

/**
 * Install SIGINT/SIGTERM cleanup only for the lifetime of an init run. On a
 * signal the active smoke child is terminated (bounded SIGTERM/SIGKILL) and
 * temporary directories are removed before the signal is re-raised so the
 * process still exits nonzero with the conventional signal status.
 */
export function installInitSignalHandlers(
  resources: ActiveRunResources,
  host: InitSignalHost
): () => void {
  let disposed = false
  let handling = false
  const listeners = new Map<NodeJS.Signals, () => void>()
  const dispose = (): void => {
    if (disposed) return
    disposed = true
    for (const [signal, listener] of listeners) host.off(signal, listener)
    listeners.clear()
  }
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    const listener = (): void => {
      if (handling) return
      handling = true
      void (async () => {
        try {
          await resources.cleanup()
        } finally {
          dispose()
          host.reRaise(signal)
        }
      })()
    }
    listeners.set(signal, listener)
    host.on(signal, listener)
  }
  return dispose
}

function formatViceInfoVersion(info: { version: [number, number, number, number] }): string {
  return `${info.version[0]}.${info.version[1]}.${info.version[2]}`
}

/**
 * Spawn a temporary headless VICE, connect to its binary monitor, confirm PING
 * and VICE_INFO, then always stop the child in `finally`.
 */
export async function runViceSmoke(
  options: SmokeRunOptions,
  deps: ViceSmokeDeps = {}
): Promise<SmokeResult> {
  const spawnFn = deps.spawnVice ?? spawnViceImpl
  const connectFn =
    deps.connect ?? ((clientOptions: ViceClientOptions) => ViceClient.connect(clientOptions))
  const started = Date.now()
  let child: ChildProcess | undefined
  let client: SmokeClient | undefined
  let quitAttempted = false
  try {
    const spawned = await spawnFn({
      machine: options.machine,
      ...(options.prgPath !== undefined ? { prg: options.prgPath } : {}),
      headless: true,
      ...(deps.onSpawnedChild ? { onSpawned: deps.onSpawnedChild } : {})
    })
    child = spawned.child
    deps.onSpawnedChild?.(child)
    client = await connectFn({
      host: '127.0.0.1',
      port: spawned.port,
      timeoutMs: options.timeoutMs ?? 10_000,
      retry: { attempts: 50, delayMs: 100 }
    })
    await client.ping()
    const info = await client.getViceInfo()
    const viceVersion = formatViceInfoVersion(info)
    quitAttempted = true
    await client.quitVice().catch(() => undefined)
    return {
      ran: true,
      ok: true,
      durationMs: Date.now() - started,
      viceVersion,
      binaryMonitor: true,
      warnings: []
    }
  } catch (error) {
    if (error instanceof InitError && error.code === 'SMOKE') throw error
    throw new InitError(`Smoke test failed: ${oneSentence(errorMessage(error))}`, 'SMOKE')
  } finally {
    if (client && !quitAttempted) {
      try {
        await client.quitVice()
      } catch {
        // Teardown is best effort; the child is still terminated below.
      }
    }
    if (child) await terminateSmokeChild(child)
  }
}

function defaultConfirm(question: string): Promise<boolean> {
  return new Promise((resolveConfirm) => {
    // Lazy import keeps non-interactive paths free of readline side effects.
    void import('node:readline').then(({ createInterface }) => {
      const rl = createInterface({ input: process.stdin, output: process.stdout })
      rl.question(question, (answer) => {
        rl.close()
        resolveConfirm(/^y(es)?$/i.test(answer.trim()))
      })
    })
  })
}

function formatNextSteps(projectDir: string, entry: string): string[] {
  const quoted = quotePath(projectDir)
  return [
    `cd ${quoted}`,
    `commodore-studio-mcp --project ${quoted} --full`,
    `Build and run through your MCP client using the configuration below, or use scoped flags instead of --full (${entry} is the entry source).`
  ]
}

function makeBuildDeps(): BuildDepsLike {
  return {
    adapters: new Map<ToolchainId, ToolchainAdapter>([['64tass', tass64Adapter]]),
    basic: new PetcatAdapter()
  }
}

export async function runInit(options: InitOptions, deps: InitDeps = {}): Promise<InitResult> {
  const resources = new ActiveRunResources()
  const disposeSignals = installInitSignalHandlers(resources, deps.signalHost ?? defaultSignalHost)
  try {
    return await runInitInternal(options, deps, resources)
  } finally {
    disposeSignals()
  }
}

async function runInitInternal(
  options: InitOptions,
  deps: InitDeps,
  resources: ActiveRunResources
): Promise<InitResult> {
  const env = deps.env ?? process.env
  const platform = deps.platform ?? process.platform
  const arch = deps.arch ?? process.arch
  const cwd = deps.cwd ?? process.cwd()
  const isTTY = deps.isTTY ?? Boolean(process.stdin.isTTY)
  const now = deps.now ?? (() => Date.now())
  const projectDir = resolve(cwd, options.dir ?? '.')

  checkPrerequisites(options, { ...deps, isTTY }, env, platform, arch)

  const inspected = inspectTarget(projectDir, options, deps)
  const warnings = [...inspected.warnings]
  const configPath = join(projectDir, CONFIG_FILE_NAME)
  const needsProjectWrite =
    inspected.configAction !== 'adopted' || inspected.entryAction !== 'adopted'

  if (!options.yes && isTTY && needsProjectWrite) {
    const confirm = deps.confirm ?? defaultConfirm
    const accepted = await confirm(`Write project files in ${projectDir}? [y/N] `)
    if (!accepted) {
      throw new InitError('Initialization cancelled.', 'CANCELLED')
    }
  }

  const toolchain = await resolveAndVerifyToolchain(
    options,
    deps,
    inspected.entryKind,
    env,
    platform,
    warnings
  )

  const clientPlan = planClientConfig(options, env, projectDir)

  if (!inspected.dirExists) {
    try {
      mkdirSync(projectDir, { recursive: true })
    } catch (error) {
      throw new InitError(
        `Could not create project directory "${projectDir}": ${errorMessage(error)}`,
        'TARGET'
      )
    }
  }

  if (inspected.configAction !== 'adopted') {
    try {
      writeAtomic(
        configPath,
        renderProjectConfig(inspected.finalConfig),
        inspected.configAction === 'overwritten'
      )
    } catch (error) {
      if (error instanceof InitError) throw error
      throw new InitError(`Could not write ${configPath}: ${errorMessage(error)}`, 'CONFIG')
    }
  }
  if (inspected.entryAction !== 'adopted') {
    const content = inspected.scaffoldContent ?? minimalAsmFor(inspected.finalConfig.machine)
    if (!inspected.finalEntryAbsolute) {
      throw new InitError('Could not resolve the scaffold entry path.', 'ENTRY')
    }
    try {
      mkdirSync(dirname(inspected.finalEntryAbsolute), { recursive: true })
      writeAtomic(inspected.finalEntryAbsolute, content, inspected.entryAction === 'overwritten')
    } catch (error) {
      if (error instanceof InitError) throw error
      throw new InitError(
        `Could not write entry ${inspected.finalEntryAbsolute}: ${errorMessage(error)}`,
        'ENTRY'
      )
    }
  }

  const clientConfig = clientPlan ? applyClientConfigPlan(clientPlan) : undefined
  const clientSnippet =
    clientPlan?.snippet.rendered ??
    (options.client !== 'none'
      ? buildClientSnippet(options.client, projectDir).rendered
      : undefined)

  let build: InitBuildReport = { ran: false }
  let smoke: InitSmokeReport = { ran: false }

  if (options.smoke) {
    const buildStarted = now()
    const buildFn = deps.buildProject ?? buildProjectImpl
    const buildResult = await buildFn(
      {
        projectDir,
        entryFile: inspected.finalEntryAbsolute,
        machine: inspected.finalConfig.machine,
        toolchain: inspected.finalConfig.toolchain
      },
      makeBuildDeps()
    )
    const buildDurationMs = Math.max(0, now() - buildStarted)
    if (!buildResult.ok || !buildResult.artifacts.prg) {
      const problem =
        buildResult.problems.find((entry) => entry.severity === 'error') ?? buildResult.problems[0]
      const detail = problem
        ? `${problem.file}:${problem.line}: ${problem.message}`
        : 'check the compiler diagnostics'
      throw new InitError(`Build failed: ${oneSentence(detail)}`, 'BUILD')
    }
    build = {
      ran: true,
      ok: true,
      prgPath: buildResult.artifacts.prg,
      durationMs: buildDurationMs
    }
    const tempDir = mkdtempSync(join(tmpdir(), 'commodore-init-smoke-'))
    resources.trackTempDir(tempDir)
    const smokeControl: SmokeControl = {
      trackChild: (child) => resources.trackChild(child)
    }
    try {
      const smokeFn =
        deps.runSmoke ??
        ((smokeOptions: SmokeRunOptions) =>
          runViceSmoke(smokeOptions, {
            onSpawnedChild: smokeControl.trackChild
          }))
      const smokeStarted = now()
      const smokeResult = await smokeFn(
        {
          machine: inspected.finalConfig.machine,
          prgPath: buildResult.artifacts.prg,
          tempDir,
          platform,
          env,
          projectDir
        },
        smokeControl
      )
      if (!smokeResult.ok) {
        throw new InitError(
          'Smoke test failed; VICE did not report a healthy binary monitor.',
          'SMOKE'
        )
      }
      smoke = {
        ran: true,
        ok: true,
        durationMs: smokeResult.durationMs || Math.max(0, now() - smokeStarted),
        ...(smokeResult.viceVersion ? { viceVersion: smokeResult.viceVersion } : {}),
        ...(smokeResult.binaryMonitor !== undefined
          ? { binaryMonitor: smokeResult.binaryMonitor }
          : {}),
        warnings: [...smokeResult.warnings]
      }
      warnings.push(...smokeResult.warnings)
    } catch (error) {
      if (error instanceof InitError && error.code === 'SMOKE') throw error
      throw new InitError(`Smoke test failed: ${oneSentence(errorMessage(error))}`, 'SMOKE')
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
      resources.untrackTempDir(tempDir)
    }
  }

  const mcpConfig = buildMcpConfig(projectDir)
  const nextSteps = formatNextSteps(projectDir, inspected.finalEntryRelative)
  const result: InitResult = {
    schemaVersion: 1,
    command: 'init',
    ok: true,
    projectDir,
    name: inspected.finalConfig.name,
    machine: inspected.finalConfig.machine,
    entry: inspected.finalEntryRelative,
    entryPath: inspected.finalEntryAbsolute,
    entryKind: inspected.entryKind,
    configPath,
    actions: {
      directory: inspected.dirExists ? 'existing' : 'created',
      config: inspected.configAction,
      entry: inspected.entryAction
    },
    toolchain,
    build,
    smoke,
    client: options.client,
    mcpConfig,
    ...(clientSnippet ? { clientSnippet } : {}),
    ...(clientConfig ? { clientConfig } : {}),
    nextSteps,
    warnings
  }
  return result
}

export function formatInitHuman(result: InitResult): string {
  const lines: string[] = []
  lines.push(`Initialized ${result.name} at ${result.projectDir}`)
  lines.push(`Machine: ${result.machine}`)
  lines.push(`Entry: ${result.entry} (${result.entryKind}, ${result.actions.entry})`)
  lines.push(`Config: ${result.configPath} (${result.actions.config})`)
  lines.push(
    `Toolchain: ${result.toolchain.source} at ${result.toolchain.root}` +
      (result.toolchain.downloaded ? ' (downloaded, sha256 verified)' : '')
  )
  lines.push(
    `  VICE: ${result.toolchain.viceBinary} (${result.toolchain.viceVersion}` +
      `${result.toolchain.viceRecommended ? '' : ', 3.9 recommended'})`
  )
  lines.push(
    `  64tass: ${result.toolchain.tassPath}` +
      (result.toolchain.tassVersion ? ` (${result.toolchain.tassVersion})` : '')
  )
  if (result.toolchain.petcatPath) lines.push(`  petcat: ${result.toolchain.petcatPath}`)
  lines.push(
    `  ROMs: ${result.toolchain.roms.ready ? 'ready' : 'missing'} at ${result.toolchain.roms.dataDir}`
  )
  if (result.build.ran) {
    lines.push(
      `Build: ok (${result.build.prgPath ?? 'PRG'}` +
        `${result.build.durationMs !== undefined ? `, ${result.build.durationMs} ms` : ''})`
    )
  }
  if (result.smoke.ran) {
    lines.push(
      `Smoke: ${result.smoke.ok ? 'ok' : 'failed'}` +
        (result.smoke.viceVersion ? `; VICE_INFO ${result.smoke.viceVersion}` : '') +
        (result.smoke.binaryMonitor ? '; binary monitor verified' : '') +
        (result.smoke.durationMs !== undefined ? `; ${result.smoke.durationMs} ms` : '')
    )
  }
  if (result.clientConfig) {
    lines.push(
      `Client config: ${result.clientConfig.action} at ${result.clientConfig.path}` +
        (result.clientConfig.backupPath ? ` (backup: ${result.clientConfig.backupPath})` : '')
    )
  }
  for (const warning of result.warnings) lines.push(`Warning: ${warning}`)
  lines.push('')
  lines.push('Next steps:')
  result.nextSteps.forEach((step, index) => {
    lines.push(`  ${index + 1}. ${step}`)
  })
  lines.push('')
  lines.push('MCP config (JSON):')
  lines.push(JSON.stringify(result.mcpConfig, null, 2))
  if (result.clientSnippet) {
    lines.push('')
    lines.push(`Client snippet (${result.client}):`)
    lines.push(result.clientSnippet.replace(/\n$/, ''))
  }
  lines.push('')
  return `${lines.join('\n')}`
}

export function initFailureMessage(error: unknown): string {
  return oneSentence(errorMessage(error))
}

export function formatInitFailureJson(message: string): string {
  return `${JSON.stringify(
    {
      schemaVersion: 1,
      command: 'init',
      ok: false,
      error: message
    },
    null,
    2
  )}\n`
}

/** CLI wrapper: print human/JSON output, keep diagnostics on stderr, return exit code. */
export async function runInitCommand(
  options: InitOptions,
  io: InitIO,
  deps: InitDeps = {}
): Promise<number> {
  try {
    const result = await runInit(options, deps)
    if (options.json) {
      io.stdout(`${JSON.stringify(result, null, 2)}\n`)
      for (const warning of result.warnings) {
        io.stderr(`Warning: ${warning}\n`)
      }
    } else {
      io.stdout(formatInitHuman(result))
    }
    return 0
  } catch (error) {
    const message = initFailureMessage(error)
    if (options.json) {
      io.stdout(formatInitFailureJson(message))
    }
    io.stderr(`${message}\n`)
    return 1
  }
}
