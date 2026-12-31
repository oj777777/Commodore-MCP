// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { rmSync } from 'node:fs'
import { chmod, lstat, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { BuildIdentity, MachineId } from '../../shared/types'
import type { ArtifactStore } from './artifacts'
import { validateBuildIdentityObject } from './buildStore'
import type { ViceControl } from './control'
import { SID_MODELS, decodeSidModelResource } from './cpuFlags'
import type { SidModel } from './cpuFlags'
import type { VideoStandard } from './machineProfiles'
import { VICE_BUILD_CHANGE_EVENT, type ViceSession } from './session'

export {
  SID_MODELS,
  cpuFlagsEqual,
  decodeSidModelResource,
  normalizeCpuFlags,
  type SidModel
} from './cpuFlags'

const SNAPSHOT_MACHINES: readonly MachineId[] = ['c64', 'c128', 'vic20', 'pet', 'plus4']
const SNAPSHOT_VIDEO_STANDARDS: readonly VideoStandard[] = ['PAL', 'NTSC']
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/
const SNAPSHOT_FIELDS = [
  'schema',
  'name',
  'file',
  'bytes',
  'sha256',
  'createdAt',
  'machine',
  'videoStandard',
  'model',
  'projectDir',
  'viceVersion',
  'labels',
  'build',
  'loadingMethod',
  'previousBuildId',
  'sidModel',
  'base'
] as const
const SNAPSHOT_FIELD_SET: ReadonlySet<string> = new Set(SNAPSHOT_FIELDS)
const MAX_SNAPSHOT_NAME_LENGTH = 115
const SNAPSHOT_EXTENSION_PATTERN = /\.(?:vsf|json)$/i
const UNSAFE_SNAPSHOT_NAME_PATTERN = /[^A-Za-z0-9._-]/g
const FILE_MODE = 0o600

export interface SnapshotManifest {
  schema: 1
  name: string
  file: string
  bytes: number
  sha256: string
  createdAt: string
  machine: MachineId
  videoStandard: 'PAL' | 'NTSC'
  model?: string
  projectDir?: string
  viceVersion?: string
  labels?: number
  build?: BuildIdentity
  loadingMethod?: 'prg' | 'hot_reload'
  previousBuildId?: string
  sidModel?: '6581' | '8580' | '8580-digiboost'
  base?: string
}

export interface ParsedSnapshotManifest {
  manifest: SnapshotManifest
  warnings: string[]
}

export interface PreparedSnapshot {
  ref: string
  path: string
  sha256: string
  bytes: number
  manifest: SnapshotManifest
  warnings: string[]
  cleanup(): void
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function snapshotName(raw: string): string {
  const base = raw.replace(SNAPSHOT_EXTENSION_PATTERN, '')
  if (base.length === 0) throw new Error('Snapshot name must not be empty.')
  if (base.includes('/') || base.includes('\\')) {
    throw new Error('Snapshot name must not contain path separators.')
  }
  const name = base.replace(UNSAFE_SNAPSHOT_NAME_PATTERN, '_')
  if (name === '.' || name === '..' || name.replaceAll('.', '').length === 0) {
    throw new Error(`Snapshot name "${raw}" is not a usable file name.`)
  }
  if (name.length > MAX_SNAPSHOT_NAME_LENGTH) {
    throw new Error(`Snapshot name must be ${MAX_SNAPSHOT_NAME_LENGTH} characters or fewer.`)
  }
  return name
}

/**
 * Strict schema-1 snapshot manifest reader shared by snapshot load, gameplay
 * and replay. Unknown fields (including `schemaVersion`) are rejected and all
 * existing v3 fields are preserved; absent `sidModel` and `viceVersion` warn
 * and are never assumed.
 */
export function parseSnapshotManifest(raw: unknown, manifestPath: string): ParsedSnapshotManifest {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error(`Snapshot manifest "${manifestPath}" must be a JSON object.`)
  }
  const record = raw as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (!SNAPSHOT_FIELD_SET.has(key)) {
      throw new Error(`Snapshot manifest "${manifestPath}" has an unknown field "${key}".`)
    }
  }
  const problems: string[] = []
  if (record.schema !== 1) problems.push('schema must be 1')
  if (typeof record.name !== 'string' || record.name.length === 0) {
    problems.push('name must be a non-empty string')
  }
  if (typeof record.file !== 'string' || record.file.length === 0) {
    problems.push('file must be a non-empty string')
  }
  if (!Number.isInteger(record.bytes) || (record.bytes as number) < 0) {
    problems.push('bytes must be a non-negative integer')
  }
  if (typeof record.sha256 !== 'string' || !SHA256_HEX_PATTERN.test(record.sha256)) {
    problems.push('sha256 must be 64 lowercase hexadecimal characters')
  }
  if (typeof record.createdAt !== 'string' || Number.isNaN(Date.parse(record.createdAt))) {
    problems.push('createdAt must be a valid date')
  }
  if (
    typeof record.machine !== 'string' ||
    !SNAPSHOT_MACHINES.includes(record.machine as MachineId)
  ) {
    problems.push(`machine must be one of ${SNAPSHOT_MACHINES.join(', ')}`)
  }
  if (
    typeof record.videoStandard !== 'string' ||
    !SNAPSHOT_VIDEO_STANDARDS.includes(record.videoStandard as VideoStandard)
  ) {
    problems.push('videoStandard must be PAL or NTSC')
  }
  if (
    record.model !== undefined &&
    (typeof record.model !== 'string' ||
      record.model.length === 0 ||
      record.model.length > 64 ||
      /[\0\r\n]/.test(record.model))
  ) {
    problems.push('model must be a short single-line string of at most 64 characters when present')
  }
  for (const key of ['projectDir', 'viceVersion'] as const) {
    if (
      record[key] !== undefined &&
      (typeof record[key] !== 'string' || (record[key] as string).length === 0)
    ) {
      problems.push(`${key} must be a non-empty string when present`)
    }
  }
  if (
    record.labels !== undefined &&
    (!Number.isInteger(record.labels) || (record.labels as number) < 0)
  ) {
    problems.push('labels must be a non-negative integer when present')
  }
  let build: BuildIdentity | undefined
  if (record.build !== undefined) {
    try {
      build = validateBuildIdentityObject(record.build, 'Snapshot manifest build')
    } catch (error) {
      problems.push(`build is invalid: ${errorMessage(error).replace(/[.!?]$/, '')}`)
    }
  }
  if (
    record.loadingMethod !== undefined &&
    record.loadingMethod !== 'prg' &&
    record.loadingMethod !== 'hot_reload'
  ) {
    problems.push('loadingMethod must be "prg" or "hot_reload" when present')
  }
  if (
    record.previousBuildId !== undefined &&
    (typeof record.previousBuildId !== 'string' || !SHA256_HEX_PATTERN.test(record.previousBuildId))
  ) {
    problems.push('previousBuildId must be a 64-character lowercase hexadecimal string')
  }
  if (
    record.sidModel !== undefined &&
    (typeof record.sidModel !== 'string' ||
      !(SID_MODELS as readonly string[]).includes(record.sidModel))
  ) {
    problems.push(`sidModel must be one of ${SID_MODELS.join(', ')} when present`)
  }
  if (record.base !== undefined && (typeof record.base !== 'string' || record.base.length === 0)) {
    problems.push('base must be a non-empty string when present')
  }
  if (problems.length > 0) {
    throw new Error(
      `Snapshot manifest "${manifestPath}" is not a valid schema 1 manifest: ${problems.join('; ')}.`
    )
  }

  const manifest: SnapshotManifest = {
    schema: 1,
    name: record.name as string,
    file: record.file as string,
    bytes: record.bytes as number,
    sha256: record.sha256 as string,
    createdAt: record.createdAt as string,
    machine: record.machine as MachineId,
    videoStandard: record.videoStandard as VideoStandard,
    ...(record.model !== undefined ? { model: record.model as string } : {}),
    ...(record.projectDir !== undefined ? { projectDir: record.projectDir as string } : {}),
    ...(record.viceVersion !== undefined ? { viceVersion: record.viceVersion as string } : {}),
    ...(record.labels !== undefined ? { labels: record.labels as number } : {}),
    ...(build !== undefined ? { build } : {}),
    ...(record.loadingMethod !== undefined
      ? { loadingMethod: record.loadingMethod as 'prg' | 'hot_reload' }
      : {}),
    ...(record.previousBuildId !== undefined
      ? { previousBuildId: record.previousBuildId as string }
      : {}),
    ...(record.sidModel !== undefined
      ? { sidModel: record.sidModel as SnapshotManifest['sidModel'] }
      : {}),
    ...(record.base !== undefined ? { base: record.base as string } : {})
  }
  const warnings: string[] = []
  if (manifest.sidModel === undefined) {
    warnings.push('Snapshot manifest has no sidModel; the SID model is unknown and is not assumed.')
  }
  if (manifest.viceVersion === undefined) {
    warnings.push('Snapshot manifest has no viceVersion; the VICE version is unknown.')
  }
  return { manifest, warnings }
}

async function lstatIfExists(path: string): Promise<Awaited<ReturnType<typeof lstat>> | null> {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

async function rejectSymlinkOrNonRegular(path: string, label: string): Promise<void> {
  const info = await lstatIfExists(path)
  if (!info) return
  if (info.isSymbolicLink()) {
    throw new Error(`${label} is a symlink, which is not allowed.`)
  }
  if (!info.isFile()) {
    throw new Error(`${label} is not a regular file.`)
  }
}

/**
 * Validate every existing component from `base` to `target`: no ancestor may
 * be a symlink, non-directory or resolve outside the allowed root.
 */
async function assertAncestorComponentsSafe(
  base: string,
  target: string,
  label: string
): Promise<void> {
  const root = resolve(base)
  const absolute = resolve(target)
  const rel = relative(root, absolute)
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`${label} is outside the allowed directories.`)
  }
  let current = root
  const parts = rel === '' ? [] : rel.split(sep)
  for (let index = 0; index < parts.length; index += 1) {
    current = join(current, parts[index] as string)
    const info = await lstatIfExists(current)
    if (!info) break
    if (info.isSymbolicLink()) {
      throw new Error(`${label} uses a symlink, which is not allowed.`)
    }
    if (current !== absolute && !info.isDirectory()) {
      throw new Error(`${label} has a non-directory ancestor, which is not allowed.`)
    }
  }
  const existing = await lstatIfExists(absolute)
  if (!existing) return
  const rootReal = await realpath(root).catch(() => root)
  const targetReal = await realpath(absolute).catch(() => absolute)
  const realRel = relative(rootReal, targetReal)
  if (realRel === '..' || realRel.startsWith(`..${sep}`) || isAbsolute(realRel)) {
    throw new Error(`${label} resolves outside the allowed directories.`)
  }
}

export async function prepareSnapshot(input: {
  name?: string
  path?: string
  store: ArtifactStore
  expected?: {
    machine?: MachineId
    videoStandard?: 'PAL' | 'NTSC'
    model?: string
    buildId?: string
  }
}): Promise<PreparedSnapshot> {
  const hasName = input.name !== undefined
  const hasPath = input.path !== undefined
  if (!hasName && !hasPath) throw new Error('Snapshot name or path is required.')
  if (hasName && hasPath) throw new Error('Use either name or path, not both.')
  if (input.path !== undefined && /\.json$/i.test(input.path)) {
    throw new Error('Snapshot path must target a .vsf file, not a JSON manifest.')
  }
  if (input.path !== undefined && !/\.vsf$/i.test(input.path)) {
    throw new Error('Snapshot path must end in .vsf.')
  }

  let snapshotPath: string
  let manifestPath: string
  let base: string
  if (input.name !== undefined) {
    const name = snapshotName(input.name)
    const snapshotsDir = join(resolve(input.store.root), 'snapshots')
    snapshotPath = join(snapshotsDir, `${name}.vsf`)
    manifestPath = join(snapshotsDir, `${name}.json`)
    base = input.store.root
  } else {
    snapshotPath = input.store.resolveRead(input.path as string)
    manifestPath = snapshotPath.replace(/\.vsf$/i, '.json')
    const root = resolve(input.store.root)
    const rel = relative(root, resolve(snapshotPath))
    base =
      rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)
        ? input.store.projectDir
        : input.store.root
  }
  await assertAncestorComponentsSafe(base, snapshotPath, `Snapshot "${snapshotPath}"`)
  await assertAncestorComponentsSafe(base, manifestPath, `Snapshot manifest "${manifestPath}"`)
  await rejectSymlinkOrNonRegular(snapshotPath, `Snapshot "${snapshotPath}"`)
  await rejectSymlinkOrNonRegular(manifestPath, `Snapshot manifest "${manifestPath}"`)

  let data: Buffer
  try {
    data = await readFile(snapshotPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(
        `Snapshot "${snapshotPath}" was not found. Save it with snapshot_save first.`,
        { cause: error }
      )
    }
    throw new Error(`Could not read snapshot "${snapshotPath}": ${errorMessage(error)}`, {
      cause: error
    })
  }

  let manifestText: string
  try {
    manifestText = await readFile(manifestPath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`Snapshot manifest "${manifestPath}" was not found.`, { cause: error })
    }
    throw new Error(`Could not read snapshot manifest "${manifestPath}": ${errorMessage(error)}`, {
      cause: error
    })
  }

  let manifestValue: unknown
  try {
    manifestValue = JSON.parse(manifestText) as unknown
  } catch (error) {
    throw new Error(`Snapshot manifest "${manifestPath}" contains invalid JSON.`, {
      cause: error
    })
  }
  const parsed = parseSnapshotManifest(manifestValue, manifestPath)
  const manifest = parsed.manifest
  if (manifest.file !== basename(snapshotPath)) {
    throw new Error(
      `Snapshot manifest "${manifestPath}" file "${manifest.file}" does not match snapshot "${basename(snapshotPath)}".`
    )
  }
  if (data.length !== manifest.bytes) {
    throw new Error(
      `Snapshot size ${data.length} bytes does not match the manifest byte count ${manifest.bytes}.`
    )
  }
  const digest = createHash('sha256').update(data).digest('hex')
  if (digest !== manifest.sha256) {
    throw new Error(
      `Snapshot SHA-256 ${digest} does not match the manifest hash ${manifest.sha256}.`
    )
  }

  const expected = input.expected
  if (expected?.machine !== undefined && manifest.machine !== expected.machine) {
    throw new Error(
      `Snapshot machine "${manifest.machine}" does not match the expected "${expected.machine}" machine.`
    )
  }
  if (expected?.videoStandard !== undefined && manifest.videoStandard !== expected.videoStandard) {
    throw new Error(
      `Snapshot video standard "${manifest.videoStandard}" does not match the expected "${expected.videoStandard}" video standard.`
    )
  }
  if (
    expected?.model !== undefined &&
    manifest.model !== undefined &&
    manifest.model !== expected.model
  ) {
    throw new Error(
      `Snapshot model "${manifest.model}" does not match the expected model "${expected.model}".`
    )
  }
  if (expected?.buildId !== undefined) {
    if (manifest.build === undefined) {
      throw new Error(
        `Snapshot manifest has no build identity; cannot verify expected build "${expected.buildId}".`
      )
    }
    if (manifest.build.buildId !== expected.buildId) {
      throw new Error(
        `Snapshot build "${manifest.build.buildId}" does not match the expected build "${expected.buildId}".`
      )
    }
  }

  const tempDir = await mkdtemp(join(tmpdir(), `commodore-snapshot-${process.pid}-`))
  const tempPath = join(tempDir, 'snapshot.vsf')
  try {
    await writeFile(tempPath, data, { mode: FILE_MODE, flag: 'wx' })
    await chmod(tempPath, FILE_MODE).catch(() => undefined)
  } catch (error) {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }
  let cleaned = false
  return {
    ref: input.name ?? (input.path as string),
    path: tempPath,
    sha256: digest,
    bytes: data.length,
    manifest,
    warnings: [...parsed.warnings],
    cleanup(): void {
      if (cleaned) return
      cleaned = true
      try {
        rmSync(tempDir, { recursive: true, force: true })
      } catch {
        // Cleanup is best-effort; the temp file is still removed on success.
      }
    }
  }
}

export function assertNoActiveInternalCheckpoints(
  session: ViceSession,
  action: 'save' | 'load'
): void {
  const registry = (
    session as unknown as {
      internalCheckpoints?: { list(): Array<{ id: number; owner: string }> }
    }
  ).internalCheckpoints
  if (!registry) return
  const records = registry.list().filter((record) => record.owner !== 'entry')
  if (records.length === 0) return
  const owners = [...new Set(records.map((record) => record.owner))].join(', ')
  const verb = action === 'save' ? 'Snapshot save' : 'Snapshot load'
  throw new Error(
    `${verb} is unavailable while an in-flight internal ${owners} checkpoint is active; wait for the tool to finish and retry.`
  )
}

function parseResourceNumber(resource: { value?: unknown }, label: string): number {
  const raw = typeof resource.value === 'string' ? resource.value.trim() : resource.value
  const value = typeof raw === 'string' && raw !== '' ? Number(raw) : raw
  if (raw === '' || typeof value !== 'number' || !Number.isInteger(value)) {
    throw new Error(`VICE ${label} resource was not a numeric value.`)
  }
  return value
}

/**
 * Read and decode the live SidModel/SidEngine resources when the session
 * exposes getResource. Unknown or unavailable resources degrade to undefined.
 */
export async function detectLiveSidModel(session: ViceSession): Promise<SidModel | undefined> {
  const host = session as unknown as {
    getResource?: (name: string) => Promise<{ value?: unknown }>
  }
  if (typeof host.getResource !== 'function') return undefined
  let modelRaw: number
  try {
    modelRaw = parseResourceNumber(await host.getResource('SidModel'), 'SidModel')
  } catch {
    return undefined
  }
  let engineRaw: number | undefined
  try {
    engineRaw = parseResourceNumber(await host.getResource('SidEngine'), 'SidEngine')
  } catch {
    engineRaw = undefined
  }
  try {
    return decodeSidModelResource(modelRaw, engineRaw)
  } catch {
    return undefined
  }
}

export interface RestoredSnapshotDetails {
  pc: number
  rearmed: number
  warnings: string[]
  resetEpochFailed: boolean
}

/** Internal detailed restore used by ViceControl to preserve its result shape. */
export async function restorePreparedSnapshotDetailed(
  session: ViceSession,
  control: ViceControl,
  prepared: PreparedSnapshot
): Promise<RestoredSnapshotDetails> {
  const warnings: string[] = []
  const known = session.snapshotKnownCheckpoints()
  const knownIds = new Set<number>()
  for (const breakpoint of known.breakpoints) knownIds.add(breakpoint.id)
  for (const watchpoint of known.watchpoints) knownIds.add(watchpoint.id)
  for (const record of known.internal ?? []) {
    if (record.owner !== 'entry') knownIds.add(record.id)
  }
  const removed = await session.clearKnownCheckpoints()
  if (removed < knownIds.size) {
    warnings.push(
      `Cleared ${removed} of ${knownIds.size} known checkpoints before restoring the snapshot.`
    )
  }

  const previousBuild = session.runningBuild
  const previousLoading = session.loadingMethod
  const previousBuildId = session.previousBuildId
  const manifest = prepared.manifest
  if (manifest.build !== undefined) {
    session.setRunningBuildState(
      manifest.build,
      manifest.loadingMethod ?? 'prg',
      manifest.previousBuildId,
      { bumpGeneration: false, emitChange: false }
    )
  } else {
    session.setRunningBuildState(undefined, undefined, undefined, {
      bumpGeneration: false,
      emitChange: false
    })
  }

  let pc: number
  try {
    pc = await session.undumpSnapshot(prepared.path)
  } catch (error) {
    const originalError = error instanceof Error ? error : new Error(String(error))
    const rollbackErrors: string[] = []
    try {
      session.setRunningBuildState(previousBuild, previousLoading, previousBuildId, {
        bumpGeneration: false,
        emitChange: false
      })
    } catch (rollbackError) {
      rollbackErrors.push(`build state rollback failed: ${errorMessage(rollbackError)}`)
    }
    try {
      const rollback = await session.rearmKnownCheckpoints(known, { rollback: true })
      if (rollback.failed > 0) {
        rollbackErrors.push(`checkpoint re-arm failed for ${rollback.failed} checkpoint(s)`)
      }
    } catch (rollbackError) {
      rollbackErrors.push(`checkpoint re-arm failed: ${errorMessage(rollbackError)}`)
    }
    if (rollbackErrors.length > 0) {
      throw new Error(
        `Snapshot restore failed: ${originalError.message} Rollback failed: ${rollbackErrors.join('; ')}. The emulator state may be inconsistent; inspect checkpoints before retrying.`,
        { cause: error }
      )
    }
    throw originalError
  }

  if (previousBuild?.buildId !== session.runningBuild?.buildId) {
    const emitter = session as unknown as { emit?: (event: string) => boolean }
    if (typeof emitter.emit === 'function') emitter.emit(VICE_BUILD_CHANGE_EVENT)
  }

  const host = control as ViceControl & {
    resetAfterSnapshotRestore?: () => Promise<{ resetEpochFailed: boolean }>
  }
  let resetEpochFailed = false
  if (typeof host.resetAfterSnapshotRestore === 'function') {
    resetEpochFailed = (await host.resetAfterSnapshotRestore()).resetEpochFailed
  } else {
    try {
      await control.resetEpoch(250)
    } catch {
      resetEpochFailed = true
    }
  }

  const rearm = await session.rearmKnownCheckpoints(known)
  if (rearm.failed > 0) {
    warnings.push(`Re-armed ${rearm.rearmed} checkpoints; ${rearm.failed} failed.`)
  }

  if (manifest.build !== undefined) {
    if (typeof session.markProgramStarted === 'function') session.markProgramStarted()
  }

  const detectedSidModel = (await detectLiveSidModel(session)) ?? manifest.sidModel
  const hostSession = session as unknown as {
    updateStartOptions?: (options: Record<string, unknown>) => void
  }
  if (
    detectedSidModel !== undefined &&
    typeof hostSession.updateStartOptions === 'function' &&
    session.lastOptions?.sidModel !== detectedSidModel
  ) {
    hostSession.updateStartOptions({ sidModel: detectedSidModel })
  }

  return { pc, rearmed: rearm.rearmed, warnings, resetEpochFailed }
}

/** Restore a verified snapshot copy, clearing and re-arming user and internal hooks. */
export async function restorePreparedSnapshot(
  session: ViceSession,
  control: ViceControl,
  prepared: PreparedSnapshot
): Promise<void> {
  await restorePreparedSnapshotDetailed(session, control, prepared)
}

/** Parse a manifest and decode the live SID model resource consistently. */
export function decodeSnapshotSidModel(modelRaw: number, engineRaw?: number): SidModel {
  return decodeSidModelResource(modelRaw, engineRaw)
}
