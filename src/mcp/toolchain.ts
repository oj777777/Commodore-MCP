// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * The headless server's toolchain: resolve the root that holds VICE and
 * 64tass, publish it to the existing finders through `COMMODORE_STUDIO_*_PATH`,
 * and install the pinned release archive after verifying its digest and every
 * entry path.
 */
import { Buffer } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  accessSync,
  constants,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'

export const TOOLCHAIN_VERSION = '3.9'

/**
 * Release tag that carries the prebuilt toolchain archives. They live in the
 * standalone server's public repository so `toolchain install` does not depend
 * on the studio's own release cadence.
 */
export function toolchainReleaseBaseUrl(version: string = TOOLCHAIN_VERSION): string {
  return `https://github.com/oj777777/Commodore-MCP/releases/download/toolchain-v${version}`
}

/** Pinned release URL for the default toolchain version. */
export const TOOLCHAIN_RELEASE_BASE_URL = toolchainReleaseBaseUrl()

const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024
const CHECKSUM_MESSAGE = 'Toolchain archive checksum does not match the published sha256.'
const UNSAFE_PATH_MESSAGE = 'Toolchain archive contains an unsafe path.'
const NO_TOOLCHAIN_MESSAGE =
  'No Commodore toolchain found; pass --toolchain, set COMMODORE_STUDIO_TOOLCHAIN, or run "commodore-studio-mcp toolchain install".'

export interface ResolvedToolchain {
  root: string
  viceBinDir: string
  tassPath: string
  source: 'flag' | 'env' | 'cache' | 'checkout' | 'path'
}

interface Candidate {
  root: string
  source: ResolvedToolchain['source']
}

function exeName(base: string, platform: NodeJS.Platform): string {
  return platform === 'win32' ? `${base}.exe` : base
}

function isFile(candidate: string): boolean {
  try {
    return statSync(candidate).isFile()
  } catch {
    return false
  }
}

function isExecutableFile(candidate: string, platform: NodeJS.Platform): boolean {
  if (!isFile(candidate)) return false
  // Windows cannot express POSIX execute bits, and a POSIX host cannot set them
  // on a Windows filesystem, so presence is the strongest available check there.
  if (platform === 'win32' || process.platform === 'win32') return true
  try {
    accessSync(candidate, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** A valid candidate root has both `vice/bin/x64sc[.exe]` and `64tass[.exe]`. */
function isToolchainRoot(root: string, platform: NodeJS.Platform): boolean {
  return (
    isFile(join(root, 'vice', 'bin', exeName('x64sc', platform))) &&
    isFile(join(root, exeName('64tass', platform)))
  )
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

/** `$XDG_CACHE_HOME/commodore-studio/toolchain/<version>` or the home fallback. */
function cacheToolchainDir(version: string, env: NodeJS.ProcessEnv): string {
  const xdg = env.XDG_CACHE_HOME?.trim()
  const base = xdg && isAbsolute(xdg) ? xdg : join(homeDir(env), '.cache')
  return join(base, 'commodore-studio', 'toolchain', version)
}

/**
 * Split a PATH value into directories.
 *
 * A Windows-style drive prefix ("C:\vice") contains a colon that is part of the
 * path, not a separator. Tests simulate Linux while running on a Windows host,
 * and a POSIX-style list can therefore legitimately contain drive letters, so
 * the colon after a single leading letter is never treated as a separator.
 */
export function pathDirs(pathValue: string | undefined, platform: NodeJS.Platform): string[] {
  const value = pathValue ?? ''
  if (value.length === 0) return []
  if (platform === 'win32' || value.includes(';')) {
    return value.split(';').filter((dir) => dir.length > 0)
  }
  const dirs: string[] = []
  let start = 0
  for (let index = 0; index < value.length; index += 1) {
    if (value[index] !== ':') continue
    const isDrivePrefix =
      index === start + 1 &&
      /[A-Za-z]/.test(value[start] ?? '') &&
      /[\\/]/.test(value[index + 1] ?? '')
    if (isDrivePrefix) continue
    dirs.push(value.slice(start, index))
    start = index + 1
  }
  dirs.push(value.slice(start))
  return dirs.filter((dir) => dir.length > 0)
}

function searchPath(
  pathValue: string | undefined,
  name: string,
  platform: NodeJS.Platform
): string | null {
  const names = platform === 'win32' ? [`${name}.exe`, name] : [name]
  for (const dir of pathDirs(pathValue, platform)) {
    for (const candidateName of names) {
      const candidate = join(dir, candidateName)
      if (isExecutableFile(candidate, platform)) return candidate
    }
  }
  return null
}

function fromPath(
  pathValue: string | undefined,
  platform: NodeJS.Platform
): ResolvedToolchain | null {
  const vice = searchPath(pathValue, 'x64sc', platform)
  const tass = searchPath(pathValue, '64tass', platform)
  if (!vice || !tass) return null

  const viceBinDir = dirname(vice)
  // On PATH the two tools commonly live in separate bin directories; VICE's
  // own directory is the only root both env variables can be derived from.
  return {
    root: viceBinDir,
    viceBinDir,
    tassPath: tass,
    source: 'path'
  }
}

/**
 * Resolve a toolchain root in precedence order: `--toolchain`, the environment
 * variable, the per-user cache, the checkout's vendored tree, then PATH.
 */
export function resolveToolchain(options: {
  flag?: string
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  checkoutRoot?: string
}): ResolvedToolchain {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const candidates: Candidate[] = []

  if (options.flag) candidates.push({ root: resolve(options.flag), source: 'flag' })

  const fromEnv = env.COMMODORE_STUDIO_TOOLCHAIN?.trim()
  if (fromEnv) candidates.push({ root: resolve(fromEnv), source: 'env' })

  candidates.push({ root: cacheToolchainDir(TOOLCHAIN_VERSION, env), source: 'cache' })

  const checkoutRoot = resolve(options.checkoutRoot ?? process.cwd())
  candidates.push({ root: join(checkoutRoot, 'vendor', 'tools', platform), source: 'checkout' })

  for (const candidate of candidates) {
    if (isToolchainRoot(candidate.root, platform)) {
      return {
        root: candidate.root,
        viceBinDir: join(candidate.root, 'vice', 'bin'),
        tassPath: join(candidate.root, exeName('64tass', platform)),
        source: candidate.source
      }
    }
  }

  const onPath = fromPath(env.PATH, platform)
  if (onPath) return onPath

  throw new Error(NO_TOOLCHAIN_MESSAGE)
}

/**
 * Publish the resolved directories for the existing VICE/64tass finders. Only
 * these two variables are written; everything else in `process.env` is left
 * untouched.
 */
export function applyToolchainEnv(
  tc: ResolvedToolchain,
  platform: NodeJS.Platform = process.platform
): void {
  const tassPath =
    platform === 'win32' && !tc.tassPath.toLowerCase().endsWith('.exe')
      ? `${tc.tassPath}.exe`
      : tc.tassPath
  process.env.COMMODORE_STUDIO_VICE_PATH = tc.viceBinDir
  process.env.COMMODORE_STUDIO_64TASS_PATH = tassPath
}

function isUnsafeEntry(entry: string): boolean {
  const normal = entry.replace(/\\/g, '/')
  if (normal.startsWith('/') || /^[A-Za-z]:\//.test(normal)) return true
  return normal.split('/').some((segment) => segment === '..')
}

function publishedSha256(text: Buffer): string | null {
  const match = text.toString('utf8').match(/\b([a-fA-F0-9]{64})\b/)
  return match ? match[1].toLowerCase() : null
}

async function downloadBuffer(url: string): Promise<Buffer> {
  const response = await fetch(url, { redirect: 'follow' })
  if (!response.ok) {
    throw new Error(`Downloading the toolchain failed with HTTP ${response.status}.`)
  }

  const contentLength = Number(response.headers.get('content-length') ?? '')
  if (Number.isFinite(contentLength) && contentLength > MAX_ARCHIVE_BYTES) {
    throw new Error('The toolchain download exceeded the 512 MiB limit.')
  }

  if (!response.body) {
    const bytes = Buffer.from(await response.arrayBuffer())
    if (bytes.byteLength > MAX_ARCHIVE_BYTES) {
      throw new Error('The toolchain download exceeded the 512 MiB limit.')
    }
    return bytes
  }

  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value) continue
    total += value.byteLength
    if (total > MAX_ARCHIVE_BYTES) {
      await reader.cancel()
      throw new Error('The toolchain download exceeded the 512 MiB limit.')
    }
    chunks.push(Buffer.from(value))
  }
  return Buffer.concat(chunks)
}

/**
 * Download the pinned archive, verify its published sha256, reject unsafe tar
 * entries, then extract it into the cache directory. Linux and macOS only.
 */
export async function installToolchain(options: {
  version?: string
  platform?: NodeJS.Platform
  cacheDir?: string
  download?: (url: string) => Promise<Buffer>
}): Promise<ResolvedToolchain> {
  const platform = options.platform ?? process.platform
  if (platform !== 'linux' && platform !== 'darwin') {
    throw new Error('Toolchain install is only supported on Linux and macOS.')
  }

  const version = options.version ?? TOOLCHAIN_VERSION
  const archiveName = `commodore-studio-toolchain-${version}-${platform}-${process.arch}.tar.gz`
  const archiveUrl = `${toolchainReleaseBaseUrl(version)}/${archiveName}`
  const destination = resolve(options.cacheDir ?? cacheToolchainDir(version, process.env))
  const download = options.download ?? downloadBuffer

  const [archive, shaFile] = await Promise.all([
    download(archiveUrl),
    download(`${archiveUrl}.sha256`)
  ])

  const expected = publishedSha256(shaFile)
  const actual = createHash('sha256').update(archive).digest('hex')
  if (!expected || expected !== actual) throw new Error(CHECKSUM_MESSAGE)

  const workDir = mkdtempSync(join(tmpdir(), 'commodore-studio-toolchain-'))
  const archivePath = join(workDir, archiveName)
  try {
    writeFileSync(archivePath, archive)

    const listing = spawnSync('tar', ['-tzf', archivePath], {
      shell: false,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024
    })
    if (listing.status !== 0) throw new Error('The toolchain archive could not be read.')

    const entries = (listing.stdout ?? '').split('\n').filter((entry) => entry.length > 0)
    if (entries.some(isUnsafeEntry)) throw new Error(UNSAFE_PATH_MESSAGE)

    mkdirSync(destination, { recursive: true })
    const extracted = spawnSync('tar', ['-xzf', archivePath, '-C', destination], {
      shell: false,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024
    })
    if (extracted.status !== 0) {
      throw new Error('The toolchain archive could not be extracted.')
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }

  if (!isToolchainRoot(destination, platform)) {
    throw new Error('The downloaded toolchain is missing VICE or 64tass.')
  }

  return {
    root: destination,
    viceBinDir: join(destination, 'vice', 'bin'),
    tassPath: join(destination, exeName('64tass', platform)),
    source: 'cache'
  }
}
