// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { realpathSync, type Stats } from 'node:fs'
import { chmod, lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { BuildIdentity, MachineId, ToolchainId } from '../../shared/types'
import {
  canonicalJson,
  canonicalLabelsJson,
  computeBuildId,
  computeLabelsSha256,
  validateLabels,
  validateNormalisedEntryFile
} from '../build/identity'
import type { ArtifactStore } from './artifacts'
import { artifactTempName } from './projectExport'

export const BUILD_ID_PATTERN = /^[0-9a-f]{64}$/
const SHA256_PATTERN = /^[0-9a-f]{64}$/
const MACHINES: ReadonlySet<MachineId> = new Set(['c64', 'c128', 'vic20', 'pet', 'plus4'])
const TOOLCHAINS: ReadonlySet<ToolchainId> = new Set(['64tass', 'kickass', 'acme'])
const DIRECTORY_MODE = 0o700
const FILE_MODE = 0o600
const BUILD_FILES = ['manifest.json', 'main.prg', 'labels.json'] as const

export type BuildArtifactReference = string | BuildIdentity | { buildId?: unknown; id?: unknown }

export interface StoredBuild {
  buildId: string
  directory: string
  prgPath: string
  labelsPath: string
  manifestPath: string
  identity: BuildIdentity
  labels: Record<string, number>
  reused: boolean
}

export interface VerifiedBuild {
  prgPath: string
  labels: Record<string, number>
}

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code
}

function isWithin(base: string, candidate: string): boolean {
  const rel = relative(base, candidate)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

async function lstatIfExists(path: string): Promise<Stats | null> {
  try {
    return await lstat(path)
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null
    throw error
  }
}

function normaliseBuildId(store: ArtifactStore, reference: BuildArtifactReference): string {
  let candidate: string
  if (typeof reference === 'string') {
    candidate = reference
  } else if (typeof reference === 'object' && reference !== null) {
    const record = reference as { buildId?: unknown; id?: unknown }
    if (typeof record.buildId === 'string') candidate = record.buildId
    else if (typeof record.id === 'string') candidate = record.id
    else {
      throw new Error('Build reference must include a 64-character lowercase build ID.')
    }
  } else {
    throw new Error('Build reference must be a build ID or a stored build identity.')
  }

  if (BUILD_ID_PATTERN.test(candidate)) return candidate

  let relativePath: string
  if (isAbsolute(candidate)) {
    const root = resolve(store.root)
    const rel = relative(root, resolve(candidate))
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new Error('Build reference must stay inside the artifact store builds directory.')
    }
    relativePath = rel.split(sep).join('/')
  } else {
    relativePath = candidate.replace(/\\/g, '/')
  }

  const parts = relativePath.split('/')
  if (parts[0] === 'builds' && (parts.length === 2 || parts.length === 3)) {
    const id = parts[1]
    const leaf = parts[2]
    if (
      id !== undefined &&
      BUILD_ID_PATTERN.test(id) &&
      (leaf === undefined || (BUILD_FILES as readonly string[]).includes(leaf))
    ) {
      return id
    }
  }

  throw new Error(
    'Build reference must be a 64-character lowercase build ID or a path under builds/.'
  )
}

async function assertNoSymlinkPath(
  store: ArtifactStore,
  target: string,
  label: string
): Promise<void> {
  const root = resolve(store.root)
  const absolute = resolve(target)
  if (!isWithin(root, absolute)) {
    throw new Error(`${label} is outside the artifact store root.`)
  }

  const rel = relative(root, absolute)
  const parts = rel === '' ? [] : rel.split(sep)
  let current = root
  for (const part of parts) {
    current = join(current, part)
    const info = await lstatIfExists(current)
    if (!info) break
    if (info.isSymbolicLink()) {
      throw new Error(`${label} uses a symlink, which is not allowed in the build store.`)
    }
  }

  const rootReal = realpathSync.native(root)
  const existing = await lstatIfExists(absolute)
  if (existing) {
    const targetReal = await realpath(absolute)
    if (!isWithin(rootReal, targetReal)) {
      throw new Error(`${label} resolves outside the artifact store root.`)
    }
  }
}

async function ensureBuildsDirectory(store: ArtifactStore): Promise<string> {
  const root = resolve(store.root)
  const builds = join(root, 'builds')
  const existing = await lstatIfExists(builds)
  if (existing) {
    if (existing.isSymbolicLink()) {
      throw new Error('The builds artifact directory uses a symlink, which is not allowed.')
    }
    if (!existing.isDirectory()) {
      throw new Error('The builds artifact path exists but is not a directory.')
    }
  } else {
    await mkdir(builds, { recursive: true, mode: DIRECTORY_MODE })
    await chmod(builds, DIRECTORY_MODE).catch(() => undefined)
  }
  await assertNoSymlinkPath(store, builds, 'The builds artifact directory')
  return builds
}

async function resolveBuildDirectory(
  store: ArtifactStore,
  buildId: string,
  requireExisting: boolean
): Promise<string> {
  const root = resolve(store.root)
  const builds = join(root, 'builds')
  const buildsExisting = await lstatIfExists(builds)
  if (!buildsExisting) {
    if (requireExisting) {
      throw new Error(
        `Build artifact "${buildId}" is missing from the artifact store; rebuild the project to recreate it.`
      )
    }
    return join(builds, buildId)
  }
  if (buildsExisting.isSymbolicLink()) {
    throw new Error('The builds artifact directory uses a symlink, which is not allowed.')
  }
  if (!buildsExisting.isDirectory()) {
    throw new Error('The builds artifact path exists but is not a directory.')
  }
  await assertNoSymlinkPath(store, builds, 'The builds artifact directory')

  const directory = join(builds, buildId)
  const existing = await lstatIfExists(directory)
  if (!existing) {
    if (requireExisting) {
      throw new Error(
        `Build artifact "${buildId}" is missing from the artifact store; rebuild the project to recreate it.`
      )
    }
    return directory
  }
  if (existing.isSymbolicLink()) {
    throw new Error(`Build artifact "${buildId}" uses a symlink, which is not allowed.`)
  }
  if (!existing.isDirectory()) {
    throw new Error(`Build artifact "${buildId}" is not a directory in the build store.`)
  }
  await assertNoSymlinkPath(store, directory, `Build artifact "${buildId}"`)
  return directory
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${label} must contain a JSON object.`)
  }
  return value as Record<string, unknown>
}

function requireSha(value: unknown, field: string, label: string): string {
  if (typeof value !== 'string' || !SHA256_PATTERN.test(value)) {
    throw new Error(`${label} ${field} must be a lowercase SHA-256 hex string.`)
  }
  return value
}

function requireInt(
  value: unknown,
  field: string,
  label: string,
  min: number,
  max: number
): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${label} ${field} must be an integer between ${min} and ${max}.`)
  }
  return value
}

function requireString(value: unknown, field: string, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${label} ${field} must be a non-empty string.`)
  }
  return value
}

function validateIdentityObject(raw: unknown, label: string): BuildIdentity {
  const record = requireRecord(raw, label)
  if (record.schemaVersion !== 1) {
    throw new Error(`${label} schemaVersion must be 1.`)
  }
  const buildId = requireSha(record.buildId, 'buildId', label)
  const prgSha256 = requireSha(record.prgSha256, 'prgSha256', label)
  const prgBytes = requireInt(record.prgBytes, 'prgBytes', label, 2, Number.MAX_SAFE_INTEGER)
  const loadAddress = requireInt(record.loadAddress, 'loadAddress', label, 0, 0xffff)
  const payloadLength = requireInt(
    record.payloadLength,
    'payloadLength',
    label,
    0,
    Number.MAX_SAFE_INTEGER
  )
  if (payloadLength !== prgBytes - 2) {
    throw new Error(`${label} payloadLength must equal prgBytes minus 2.`)
  }
  if (loadAddress + payloadLength > 0x10000) {
    throw new Error(`${label} loadAddress plus payloadLength overflows the 16-bit address space.`)
  }
  const entryFileRaw = requireString(record.entryFile, 'entryFile', label)
  let entryFile: string
  try {
    entryFile = validateNormalisedEntryFile(entryFileRaw)
  } catch {
    throw new Error(`${label} entryFile must be a normalised project-relative path.`)
  }
  if (typeof record.machine !== 'string' || !MACHINES.has(record.machine as MachineId)) {
    throw new Error(`${label} machine is not a supported machine ID.`)
  }
  if (typeof record.toolchain !== 'string' || !TOOLCHAINS.has(record.toolchain as ToolchainId)) {
    throw new Error(`${label} toolchain is not a supported toolchain ID.`)
  }
  const machine = record.machine as MachineId
  const toolchain = record.toolchain as ToolchainId

  let toolchainVersion: string | undefined
  if (record.toolchainVersion !== undefined) {
    toolchainVersion = requireString(record.toolchainVersion, 'toolchainVersion', label)
  }
  let entryAddress: number | undefined
  if (record.entryAddress !== undefined) {
    entryAddress = requireInt(record.entryAddress, 'entryAddress', label, 0, 0xffff)
  }
  let labelsSha256: string | undefined
  if (record.labelsSha256 !== undefined) {
    labelsSha256 = requireSha(record.labelsSha256, 'labelsSha256', label)
  }
  const createdAt = requireString(record.createdAt, 'createdAt', label)
  if (Number.isNaN(Date.parse(createdAt))) {
    throw new Error(`${label} createdAt must be an ISO timestamp.`)
  }
  const serverVersion = requireString(record.serverVersion, 'serverVersion', label)

  const identity: BuildIdentity = {
    schemaVersion: 1,
    buildId,
    prgSha256,
    prgBytes,
    loadAddress,
    payloadLength,
    entryFile,
    machine,
    toolchain,
    ...(toolchainVersion !== undefined ? { toolchainVersion } : {}),
    ...(entryAddress !== undefined ? { entryAddress } : {}),
    ...(labelsSha256 !== undefined ? { labelsSha256 } : {}),
    createdAt,
    serverVersion
  }
  const expectedBuildId = computeBuildId({
    schemaVersion: 1,
    prgSha256,
    prgBytes,
    loadAddress,
    payloadLength,
    entryFile,
    machine,
    toolchain,
    ...(entryAddress !== undefined ? { entryAddress } : {}),
    ...(labelsSha256 !== undefined ? { labelsSha256 } : {})
  })
  if (identity.buildId !== expectedBuildId) {
    throw new Error(`${label} buildId does not match its canonical manifest.`)
  }
  return identity
}

/** Validate an untrusted build identity object against the canonical manifest rules. */
export function validateBuildIdentityObject(raw: unknown, label: string): BuildIdentity {
  return validateIdentityObject(raw, label)
}

async function readFileBytes(
  store: ArtifactStore,
  path: string,
  buildId: string,
  fileName: string
): Promise<Buffer> {
  const info = await lstatIfExists(path)
  if (!info) {
    throw new Error(
      `Build artifact "${buildId}" is missing its ${fileName}; rebuild the project to recreate it.`
    )
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error(
      `Build artifact "${buildId}" ${fileName} is a symlink or corrupt non-regular file in the build store.`
    )
  }
  await assertNoSymlinkPath(store, path, `Build artifact "${buildId}" ${fileName}`)
  try {
    return await readFile(path)
  } catch {
    throw new Error(
      `Build artifact "${buildId}" ${fileName} could not be read; rebuild the project to recreate it.`
    )
  }
}

/** Read and validate a stored build manifest without checking its payload files. */
export async function readBuildManifest(
  store: ArtifactStore,
  reference: BuildArtifactReference
): Promise<BuildIdentity> {
  const buildId = normaliseBuildId(store, reference)
  const directory = await resolveBuildDirectory(store, buildId, true)
  const manifestPath = join(directory, 'manifest.json')
  const rawBytes = await readFileBytes(store, manifestPath, buildId, 'manifest.json')
  let parsed: unknown
  try {
    parsed = JSON.parse(rawBytes.toString('utf8')) as unknown
  } catch {
    throw new Error(
      `Build manifest "${buildId}" contains invalid JSON; rebuild the project to recreate it.`
    )
  }
  let identity: BuildIdentity
  try {
    identity = validateIdentityObject(parsed, `Build manifest "${buildId}"`)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (message.endsWith('.')) throw error
    throw new Error(`${message}.`, { cause: error })
  }
  if (identity.buildId !== buildId) {
    throw new Error(
      `Build manifest "${buildId}" buildId does not match its directory name; the artifact is corrupt.`
    )
  }
  return identity
}

function sameBuildFields(left: BuildIdentity, right: BuildIdentity): boolean {
  return (
    left.schemaVersion === right.schemaVersion &&
    left.prgSha256 === right.prgSha256 &&
    left.prgBytes === right.prgBytes &&
    left.loadAddress === right.loadAddress &&
    left.payloadLength === right.payloadLength &&
    left.entryFile === right.entryFile &&
    left.machine === right.machine &&
    left.toolchain === right.toolchain &&
    left.entryAddress === right.entryAddress &&
    left.labelsSha256 === right.labelsSha256
  )
}

/** Verify a stored build manifest, PRG bytes and labels before use. */
export async function verifyBuildArtifact(
  store: ArtifactStore,
  reference: BuildArtifactReference
): Promise<VerifiedBuild> {
  const buildId = normaliseBuildId(store, reference)
  const manifest = await readBuildManifest(store, buildId)
  if (typeof reference === 'object' && reference !== null && 'prgSha256' in reference) {
    const requested = validateIdentityObject(reference, `Build identity "${buildId}"`)
    if (!sameBuildFields(manifest, requested)) {
      throw new Error(
        `Build artifact "${buildId}" does not match the requested build identity; rebuild the project or use the matching build ID.`
      )
    }
  }

  const directory = await resolveBuildDirectory(store, buildId, true)
  const prgPath = join(directory, 'main.prg')
  const prgBytes = await readFileBytes(store, prgPath, buildId, 'main.prg')
  if (
    prgBytes.length !== manifest.prgBytes ||
    sha256Hex(prgBytes) !== manifest.prgSha256 ||
    prgBytes.length < 2 ||
    prgBytes.readUInt16LE(0) !== manifest.loadAddress ||
    prgBytes.length - 2 !== manifest.payloadLength
  ) {
    throw new Error(
      `Build artifact "${buildId}" main.prg is corrupt or has a hash mismatch; rebuild the project to recreate it.`
    )
  }

  const labelsPath = join(directory, 'labels.json')
  const labelsBytes = await readFileBytes(store, labelsPath, buildId, 'labels.json')
  const labelsText = labelsBytes.toString('utf8')
  let parsedLabels: unknown
  try {
    parsedLabels = JSON.parse(labelsText) as unknown
  } catch {
    throw new Error(`Build artifact "${buildId}" labels.json contains invalid JSON.`)
  }
  let labels: Record<string, number>
  try {
    labels = validateLabels(parsedLabels as Record<string, number>)
  } catch {
    throw new Error(
      `Build artifact "${buildId}" labels.json is corrupt; rebuild the project to recreate it.`
    )
  }
  const canonicalLabels = canonicalLabelsJson(labels)
  if (manifest.labelsSha256 !== undefined) {
    if (
      labelsText !== canonicalLabels ||
      sha256Hex(labelsBytes) !== manifest.labelsSha256 ||
      computeLabelsSha256(labels) !== manifest.labelsSha256
    ) {
      throw new Error(
        `Build artifact "${buildId}" labels.json has a hash mismatch; rebuild the project to recreate it.`
      )
    }
  } else if (labelsText !== '{}' || Object.keys(labels).length > 0) {
    throw new Error(
      `Build artifact "${buildId}" labels.json does not match the manifest; rebuild the project to recreate it.`
    )
  }

  return { prgPath, labels }
}

async function writeSecureFile(path: string, data: Buffer | string): Promise<void> {
  await writeFile(path, data, { mode: FILE_MODE, flag: 'wx' })
  await chmod(path, FILE_MODE).catch(() => undefined)
}

/**
 * Store an immutable copy of a build under `builds/<buildId>/`. An existing
 * build with the same id is verified and reused without rewriting files or
 * timestamps; any mismatch, corruption or missing file refuses.
 */
export async function storeBuild(
  store: ArtifactStore,
  identity: BuildIdentity,
  prgBytes: Buffer,
  labels?: Record<string, number>
): Promise<StoredBuild> {
  const rawRecord = requireRecord(identity, 'Build identity')
  const rawBuildId = rawRecord.buildId
  if (typeof rawBuildId !== 'string' || !BUILD_ID_PATTERN.test(rawBuildId)) {
    throw new Error('Build ID must be a 64-character lowercase SHA-256 hex digest.')
  }
  const parsed = validateIdentityObject(identity, `Build identity "${rawBuildId}"`)
  const buildId = parsed.buildId

  if (!Buffer.isBuffer(prgBytes)) {
    throw new Error(`PRG bytes for build "${buildId}" must be a Buffer.`)
  }
  if (
    prgBytes.length !== parsed.prgBytes ||
    prgBytes.length < 2 ||
    sha256Hex(prgBytes) !== parsed.prgSha256 ||
    prgBytes.readUInt16LE(0) !== parsed.loadAddress ||
    prgBytes.length - 2 !== parsed.payloadLength
  ) {
    throw new Error(
      `PRG bytes do not match build identity "${buildId}" (hash, length or header mismatch).`
    )
  }

  let normalisedLabels: Record<string, number>
  if (labels === undefined) {
    if (parsed.labelsSha256 !== undefined) {
      throw new Error(`Build identity "${buildId}" expects labels but none were provided.`)
    }
    normalisedLabels = {}
  } else {
    try {
      normalisedLabels = validateLabels(labels)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const detail = message.replace(/\.+$/, '')
      throw new Error(`Build labels for "${buildId}" are invalid: ${detail}.`, { cause: error })
    }
    if (parsed.labelsSha256 === undefined) {
      if (Object.keys(normalisedLabels).length > 0) {
        throw new Error(
          `Build labels were provided but build identity "${buildId}" has no labelsSha256.`
        )
      }
    } else if (computeLabelsSha256(normalisedLabels) !== parsed.labelsSha256) {
      throw new Error(`Build labels do not match build identity "${buildId}" labelsSha256.`)
    }
  }

  const builds = await ensureBuildsDirectory(store)
  const directory = join(builds, buildId)
  const existing = await lstatIfExists(directory)
  if (existing) {
    const storedIdentity = await readBuildManifest(store, buildId)
    const labelsPath = join(directory, 'labels.json')
    const verified = await verifyBuildArtifact(store, parsed)
    return {
      buildId,
      directory,
      prgPath: verified.prgPath,
      labelsPath,
      manifestPath: join(directory, 'manifest.json'),
      identity: storedIdentity,
      labels: verified.labels,
      reused: true
    }
  }

  const labelsJson = canonicalJson(normalisedLabels)
  const manifestJson = canonicalJson(parsed)
  const temporary = join(builds, artifactTempName('tmp'))
  let moved = false
  try {
    await mkdir(temporary, { mode: DIRECTORY_MODE })
    await chmod(temporary, DIRECTORY_MODE).catch(() => undefined)
    await writeSecureFile(join(temporary, 'main.prg'), prgBytes)
    await writeSecureFile(join(temporary, 'labels.json'), labelsJson)
    await writeSecureFile(join(temporary, 'manifest.json'), manifestJson)
    try {
      await rename(temporary, directory)
      moved = true
    } catch (error) {
      const code = errorCode(error)
      const nowExisting = await lstatIfExists(directory)
      if (nowExisting && (code === 'EEXIST' || code === 'ENOTEMPTY' || code === 'EPERM')) {
        const storedIdentity = await readBuildManifest(store, buildId)
        const verified = await verifyBuildArtifact(store, parsed)
        return {
          buildId,
          directory,
          prgPath: verified.prgPath,
          labelsPath: join(directory, 'labels.json'),
          manifestPath: join(directory, 'manifest.json'),
          identity: storedIdentity,
          labels: verified.labels,
          reused: true
        }
      }
      throw error
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (message.startsWith('Build ')) throw error
    const detail = message.replace(/\.+$/, '')
    throw new Error(`Could not store build artifact "${buildId}": ${detail}.`, { cause: error })
  } finally {
    if (!moved) await rm(temporary, { recursive: true, force: true }).catch(() => undefined)
  }

  const verified = await verifyBuildArtifact(store, parsed)
  return {
    buildId,
    directory,
    prgPath: verified.prgPath,
    labelsPath: join(directory, 'labels.json'),
    manifestPath: join(directory, 'manifest.json'),
    identity: parsed,
    labels: verified.labels,
    reused: false
  }
}
