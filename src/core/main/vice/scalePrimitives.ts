// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { rmSync, rmdirSync, type Stats } from 'node:fs'
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  rmdir
} from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { ArtifactStore } from './artifacts'
import {
  CLEANUP_GRACE_MS,
  isRunAbortedError,
  raceAbort,
  throwIfAborted,
  type WallDeadline
} from './cancellation'
import type { ViceControl } from './control'
import { cpuFlagsEqual } from './cpuFlags'
import { artifactTempName } from './projectExport'
import {
  classifyReportManifest,
  validateRunId,
  writeFlatReportBundle,
  type ReportManifestCore,
  type ReportStatus
} from './reportManifest'
import type { ExpandedReplayEvent } from './replayEvents'
import type { ViceSession } from './session'
import type { PreparedSnapshot } from './snapshot'
import {
  DEFAULT_TEXT_TIMEOUT_MS,
  isTextMonitorErrorMessage,
  type TextCommandOptions
} from './textMonitor'

export const DEFAULT_REPORT_COMPACT_CAP_BYTES = 5 * 1024 * 1024
const WARP_OFF_PATTERN = /^Warp mode is off\.?$/i
const WARP_ON_PATTERN = /^Warp mode is on\.?$/i
const UNSUPPORTED_WARP_ERROR_PATTERN =
  /unknown command|unrecognized|not supported|unsupported|invalid command|syntax error|command not found/i
const KEYBOARD_TRIAL_INPUT_MESSAGE =
  'Keyboard input events are not supported for trial input because VICE KEYBOARD_FEED only fills the KERNAL buffer; use joystick events only.'
const SAFE_ASSET_NAME = /^[A-Za-z0-9._-]{1,120}$/
const REPORT_STATUSES: readonly ReportStatus[] = ['completed', 'failed', 'timeout', 'cancelled']

export interface SnapshotWorkerSource {
  name?: string
  path: string
  sha256: string
  bytes: number
  base?: string
}

export interface ResolvedTrialInput {
  events: ExpandedReplayEvent[]
  frames: number
}

export interface ProgressWriter {
  writeProgress(update: Record<string, unknown>, line?: Record<string, unknown>): Promise<void>
  finalize(status: 'completed' | 'failed' | 'timeout' | 'cancelled'): Promise<void>
  paths: { reportPath: string; progressPath: string | null }
}

interface TextRunner {
  command(command: string, timeoutMs?: number, options?: TextCommandOptions): Promise<string>
}

interface TruncationArray {
  path: string
  originalLength: number
  keptLength: number
}

interface TruncationString {
  path: string
  originalLength: number
  keptLength: number
}

interface TruncationMeta {
  capBytes: number
  arrays: TruncationArray[]
  strings?: TruncationString[]
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isReportStatus(value: unknown): value is ReportStatus {
  return typeof value === 'string' && (REPORT_STATUSES as readonly string[]).includes(value)
}

function isInsideDirectory(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function textRunnerFor(session: ViceSession): TextRunner | null {
  if (!session.live || !session.textAvailable) return null
  const client = session.textClient
  if (client && typeof client.command === 'function') {
    return {
      command: (command, timeoutMs, options) => client.command(command, timeoutMs, options)
    }
  }
  if (typeof session.textCommand === 'function') {
    return {
      command: (command, timeoutMs, options) => session.textCommand(command, timeoutMs, options)
    }
  }
  return null
}

function warpCapabilityError(cause?: unknown): Error {
  return new Error(
    'Primary warp control requires a live VICE text monitor with warp query support; ' +
      'start the session with the text monitor enabled or use the isolated target with warp:true.',
    cause === undefined ? undefined : { cause }
  )
}

function isUnsupportedWarpError(error: unknown): boolean {
  return (
    isTextMonitorErrorMessage(error) && UNSUPPORTED_WARP_ERROR_PATTERN.test(errorMessage(error))
  )
}

function parseWarpState(reply: string): boolean | null {
  const text = reply.trim()
  if (WARP_OFF_PATTERN.test(text)) return false
  if (WARP_ON_PATTERN.test(text)) return true
  return null
}

/** Query VICE's live warp state through the text monitor. */
export async function queryPrimaryWarp(
  session: ViceSession
): Promise<{ supported: boolean; enabled: boolean }> {
  const runner = textRunnerFor(session)
  if (!runner) return { supported: false, enabled: false }
  let reply: string
  try {
    reply = await runner.command('warp', DEFAULT_TEXT_TIMEOUT_MS, { discardUnsolicited: true })
  } catch (error) {
    if (isUnsupportedWarpError(error)) return { supported: false, enabled: false }
    throw new Error(`Could not query VICE warp mode: ${errorMessage(error)}`, { cause: error })
  }
  const enabled = parseWarpState(reply)
  if (enabled === null) {
    throw new Error(
      `VICE text monitor returned an unexpected warp mode reply "${reply.trim()}"; ` +
        'warp query support could not be verified.'
    )
  }
  return { supported: true, enabled }
}

/**
 * Set primary warp mode explicitly. The prior state is queried first; if the
 * change fails or is aborted, the prior state is restored best-effort. On
 * success the requested state remains applied so callers can run under warp
 * and restore the known prior state themselves in their finally block.
 */
export async function setPrimaryWarp(
  session: ViceSession,
  enabled: boolean,
  signal: AbortSignal,
  deadline: WallDeadline
): Promise<void> {
  throwIfAborted(signal, deadline)
  const runner = textRunnerFor(session)
  if (!runner) throw warpCapabilityError()

  const runAbortable = (command: string): Promise<string> => {
    throwIfAborted(signal, deadline)
    const timeoutMs = Math.max(1, Math.ceil(deadline.remainingMs()))
    return raceAbort(
      runner.command(command, timeoutMs, { discardUnsolicited: true }),
      signal,
      deadline
    )
  }

  let priorReply: string
  try {
    priorReply = await runAbortable('warp')
  } catch (error) {
    if (isUnsupportedWarpError(error)) throw warpCapabilityError(error)
    if (isRunAbortedError(error)) throw error
    throw new Error(`Could not query VICE warp mode: ${errorMessage(error)}`, { cause: error })
  }
  const priorEnabled = parseWarpState(priorReply)
  if (priorEnabled === null) {
    throw new Error(
      `Could not verify VICE warp query support: unexpected reply "${priorReply.trim()}".`
    )
  }
  if (priorEnabled === enabled) return

  const targetCommand = enabled ? 'warp on' : 'warp off'
  try {
    await runAbortable(targetCommand)
  } catch (failure) {
    let restoreFailure: unknown
    try {
      await runner.command(
        priorEnabled ? 'warp on' : 'warp off',
        Math.min(DEFAULT_TEXT_TIMEOUT_MS, CLEANUP_GRACE_MS),
        {
          discardUnsolicited: true
        }
      )
    } catch (error) {
      restoreFailure = error
    }
    if (restoreFailure !== undefined) {
      throw new Error(
        `Failed to set VICE warp mode to ${enabled ? 'on' : 'off'}: ${errorMessage(failure)}; ` +
          `restoring prior warp mode also failed: ${errorMessage(restoreFailure)}.`,
        { cause: failure }
      )
    }
    if (isRunAbortedError(failure)) throw failure
    throw new Error(
      `Failed to set VICE warp mode to ${enabled ? 'on' : 'off'}: ${errorMessage(failure)}. ` +
        'The prior warp mode was restored.',
      { cause: failure }
    )
  }
}

/**
 * Copy a verified prepared snapshot into one worker-owned temp file with mode
 * 0600. The source is only read; the returned cleanup removes the copy and is
 * idempotent and error-safe.
 */
export async function copyVerifiedSnapshotForWorkers(
  prepared: PreparedSnapshot,
  tempDir: string
): Promise<{ path: string; sha256: string; bytes: number; cleanup(): void }> {
  if (typeof tempDir !== 'string' || tempDir.trim().length === 0) {
    throw new Error('Snapshot worker temp directory must be a non-empty path.')
  }
  if (tempDir.includes('\0')) {
    throw new Error('Snapshot worker temp directory must not contain NUL bytes.')
  }
  const resolvedDir = resolve(tempDir)
  let createdTempDir = false
  let dirInfo: Stats | null
  try {
    dirInfo = await lstat(resolvedDir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    await mkdir(resolvedDir, { recursive: true, mode: 0o700 })
    await chmod(resolvedDir, 0o700).catch(() => undefined)
    createdTempDir = true
    dirInfo = await lstat(resolvedDir)
  }
  if (dirInfo.isSymbolicLink()) {
    throw new Error(
      `Snapshot worker temp directory "${resolvedDir}" is a symlink, which is not allowed.`
    )
  }
  if (!dirInfo.isDirectory()) {
    throw new Error(
      `Snapshot worker temp directory "${resolvedDir}" exists but is not a directory.`
    )
  }
  const realDir = await realpath(resolvedDir)
  const removeCreatedTempDir = (): void => {
    if (!createdTempDir) return
    try {
      rmdirSync(realDir)
      createdTempDir = false
    } catch {
      // Keep a non-empty directory; the caller may own other entries.
    }
  }
  const dirStat = await lstat(realDir)
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    removeCreatedTempDir()
    throw new Error(`Snapshot worker temp directory "${resolvedDir}" is not a safe directory.`)
  }

  let sourceBytes: Buffer
  try {
    sourceBytes = await readFile(prepared.path)
    if (sourceBytes.length !== prepared.bytes) {
      throw new Error(
        `Snapshot copy source size ${sourceBytes.length} bytes does not match the prepared byte count ${prepared.bytes}.`
      )
    }
    const sourceDigest = sha256Hex(sourceBytes)
    if (sourceDigest !== prepared.sha256) {
      throw new Error(
        `Snapshot copy source SHA-256 ${sourceDigest} does not match the prepared hash ${prepared.sha256}.`
      )
    }
  } catch (error) {
    removeCreatedTempDir()
    if (error instanceof Error && error.message.startsWith('Snapshot copy source')) throw error
    throw new Error(`Could not read snapshot "${prepared.path}": ${errorMessage(error)}`, {
      cause: error
    })
  }

  const target = join(realDir, artifactTempName('tmp', '.vsf'))
  const cleanup = (): void => {
    try {
      rmSync(target, { force: true })
    } catch {
      // Cleanup is best-effort and idempotent.
    }
    removeCreatedTempDir()
  }

  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(target, 'wx', 0o600)
    await handle.writeFile(sourceBytes)
    await handle.chmod(0o600).catch(() => undefined)
    await handle.close()
    handle = undefined

    const copied = await readFile(target)
    if (copied.length !== prepared.bytes) {
      throw new Error(
        `Snapshot copy size ${copied.length} bytes does not match the prepared byte count ${prepared.bytes}.`
      )
    }
    const copiedDigest = sha256Hex(copied)
    if (copiedDigest !== prepared.sha256) {
      throw new Error(
        `Snapshot copy SHA-256 ${copiedDigest} does not match the prepared hash ${prepared.sha256}.`
      )
    }
    const targetReal = await realpath(target)
    if (!isInsideDirectory(realDir, targetReal)) {
      throw new Error('Snapshot worker copy escaped the temp directory.')
    }
  } catch (error) {
    await handle?.close().catch(() => undefined)
    cleanup()
    throw error
  }

  return {
    path: target,
    sha256: prepared.sha256,
    bytes: prepared.bytes,
    cleanup
  }
}

/** Validate snapshot VICE version compatibility before worker spawn. */
export function validateSnapshotViceCompatibility(
  manifest: { viceVersion?: string },
  actualViceVersion: string,
  allowViceVersionMismatch: boolean
): { warning: string | null } {
  const manifestVersion =
    manifest && typeof manifest.viceVersion === 'string' ? manifest.viceVersion.trim() : ''
  const actualVersion = typeof actualViceVersion === 'string' ? actualViceVersion.trim() : ''
  if (manifestVersion.length === 0) {
    return {
      warning:
        'Snapshot manifest has no VICE version; continuing without a version compatibility check.'
    }
  }
  if (actualVersion.length > 0 && manifestVersion === actualVersion) {
    return { warning: null }
  }
  const actualDescription =
    actualVersion.length > 0 ? `VICE ${actualVersion}` : 'an unknown (empty) VICE version'
  if (!allowViceVersionMismatch) {
    throw new Error(
      `Snapshot was saved with VICE ${manifestVersion} but the running session has ${actualDescription}; ` +
        'use a snapshot saved with the running VICE version or set allowViceVersionMismatch:true to accept the mismatch.'
    )
  }
  return {
    warning:
      `Snapshot VICE version mismatch: snapshot ${manifestVersion}, running ${actualDescription}; ` +
      'continuing because allowViceVersionMismatch is true.'
  }
}

/** Apply expanded trial events at one exact frame boundary. */
export async function applyTrialInput(
  control: ViceControl,
  events: readonly ExpandedReplayEvent[],
  frame: number,
  signal: AbortSignal,
  deadline: WallDeadline
): Promise<number> {
  throwIfAborted(signal, deadline)
  if (!Number.isInteger(frame) || frame < 0) {
    throw new Error('Trial input frame must be a non-negative integer.')
  }
  if (events.some((event) => event.type === 'keyboard')) {
    throw new Error(KEYBOARD_TRIAL_INPUT_MESSAGE)
  }
  const selected = events.filter((event) => event.frame === frame)
  let applied = 0
  for (const event of selected) {
    throwIfAborted(signal, deadline)
    if (event.type !== 'joystick') {
      throw new Error(KEYBOARD_TRIAL_INPUT_MESSAGE)
    }
    const port = event.port ?? 2
    if (port !== 1 && port !== 2) {
      throw new Error(`Joystick event port must be 1 or 2, got ${String(event.port)}.`)
    }
    if (event.action === 'release') {
      await control.joystick({ port, action: 'release' })
    } else {
      const mask = event.mask ?? 0
      if (!Number.isInteger(mask) || mask < 0 || mask > 0x1f) {
        throw new Error(
          `Joystick event mask ${String(event.mask)} must be an integer between 0 and 31.`
        )
      }
      await control.joystick({
        port,
        action: 'set',
        up: (mask & 0x01) !== 0,
        down: (mask & 0x02) !== 0,
        left: (mask & 0x04) !== 0,
        right: (mask & 0x08) !== 0,
        fire: (mask & 0x10) !== 0
      })
    }
    applied += 1
    throwIfAborted(signal, deadline)
  }
  return applied
}

/** Release every joystick port held by the control session. */
export async function releaseAllInputs(control: ViceControl): Promise<void> {
  const host = control as ViceControl & {
    releaseHeldJoystickInputs?: () => Promise<void>
    heldJoystickPortsInUse?: () => Array<1 | 2>
  }
  if (typeof host.releaseHeldJoystickInputs === 'function') {
    await host.releaseHeldJoystickInputs()
    return
  }
  const ports =
    typeof host.heldJoystickPortsInUse === 'function' ? host.heldJoystickPortsInUse() : []
  if (ports.length === 0) return
  const failures: string[] = []
  for (const port of ports) {
    let lastError: unknown
    let released = false
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await control.joystick({ port, action: 'release' })
        released = true
        break
      } catch (error) {
        lastError = error
      }
    }
    if (!released) failures.push(`port ${port}: ${errorMessage(lastError)}`)
  }
  if (failures.length > 0) {
    throw new Error(
      `Could not release held joystick input (${failures.join('; ')}); ` +
        'call joystick_input with action "release" before continuing.'
    )
  }
}

function validateManifestCore(manifest: ReportManifestCore, runId: string): void {
  if (!isRecord(manifest)) {
    throw new Error('Flat report bundle requires a manifest object.')
  }
  if (manifest.runId !== runId) {
    throw new Error(
      `Flat report manifest runId "${String(manifest.runId)}" does not match bundle runId "${runId}".`
    )
  }
  let kindPayload: Record<string, unknown>
  switch (manifest.kind) {
    case 'test_report':
      kindPayload = { results: [], artifacts: {} }
      break
    case 'gameplay_test':
      kindPayload = {
        scenario: {
          name: 'placeholder',
          stepsTotal: 0,
          stepsPassed: 0,
          stepsFailed: 0,
          stepsSkipped: 0
        },
        evidence: { screenshots: [], diffs: [], traces: [], memoryDumps: [] }
      }
      break
    case 'run_frames':
    case 'snapshot_fork':
    case 'sid_compare':
    case 'sprite_mux_check':
    default:
      kindPayload = { payload: {}, evidence: [] }
      break
  }
  const classified = classifyReportManifest(
    { ...manifest, ...kindPayload },
    `reports/${runId}/report.json`
  )
  if (classified.kind === null || classified.warnings.length > 0) {
    const reason = classified.warnings[0]?.reason ?? 'unknown manifest validation error'
    throw new Error(`Flat report manifest is invalid: ${reason}.`)
  }
}

function validateResultObject(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${label} must be a JSON object.`)
  let text: string
  try {
    text = JSON.stringify(value)
  } catch (error) {
    throw new Error(`${label} must be JSON-serializable: ${errorMessage(error)}`, { cause: error })
  }
  if (typeof text !== 'string') throw new Error(`${label} must be JSON-serializable.`)
  const parsed = JSON.parse(text) as unknown
  if (!isRecord(parsed)) throw new Error(`${label} must be a JSON object.`)
  return parsed
}

function validateReportAssets(
  assets: Array<{ name: string; bytes: Buffer }> | undefined
): Array<{ name: string; bytes: Buffer }> {
  const seen = new Set<string>()
  return (assets ?? []).map((asset) => {
    const name = asset.name
    if (
      typeof name !== 'string' ||
      !SAFE_ASSET_NAME.test(name) ||
      name === '.' ||
      name === '..' ||
      name.toLowerCase() === '.git' ||
      name.includes('/') ||
      name.includes('\\') ||
      name.includes('\0')
    ) {
      throw new Error(`Report asset name "${String(name)}" is not a safe flat asset file name.`)
    }
    if (seen.has(name)) throw new Error(`Report asset name "${name}" is duplicated.`)
    seen.add(name)
    if (!(asset.bytes instanceof Uint8Array)) {
      throw new Error(`Report asset "${name}" bytes must be a Buffer or Uint8Array.`)
    }
    return { name, bytes: asset.bytes }
  })
}

function formatPath(path: Array<string | number>): string {
  let label = '$'
  for (const part of path) {
    if (typeof part === 'number') label += `[${part}]`
    else label += `.${part}`
  }
  return label
}

interface NodeRef<T> {
  label: string
  parent: Record<string, unknown> | unknown[]
  key: string | number
  original: T
}

function collectArrayRefs(
  value: unknown,
  path: Array<string | number>,
  refs: Array<NodeRef<unknown[]>>,
  parent?: Record<string, unknown> | unknown[],
  key?: string | number
): void {
  if (Array.isArray(value)) {
    if (parent !== undefined && key !== undefined) {
      refs.push({ label: formatPath(path), parent, key, original: value })
    }
    for (let index = 0; index < value.length; index += 1) {
      const child = value[index]
      if (typeof child === 'object' && child !== null) {
        collectArrayRefs(child, [...path, index], refs, value, index)
      }
    }
    return
  }
  if (isRecord(value)) {
    for (const childKey of Object.keys(value).sort()) {
      const child = value[childKey]
      if (typeof child === 'object' && child !== null) {
        collectArrayRefs(child, [...path, childKey], refs, value, childKey)
      }
    }
  }
}

function collectStringRefs(
  value: unknown,
  path: Array<string | number>,
  refs: Array<NodeRef<string>>,
  parent?: Record<string, unknown> | unknown[],
  key?: string | number
): void {
  if (typeof value === 'string') {
    if (parent !== undefined && key !== undefined && value.length > 0) {
      refs.push({ label: formatPath(path), parent, key, original: value })
    }
    return
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const child = value[index]
      if (typeof child === 'string' || (typeof child === 'object' && child !== null)) {
        collectStringRefs(child, [...path, index], refs, value, index)
      }
    }
    return
  }
  if (isRecord(value)) {
    for (const childKey of Object.keys(value).sort()) {
      const child = value[childKey]
      if (typeof child === 'string' || (typeof child === 'object' && child !== null)) {
        collectStringRefs(child, [...path, childKey], refs, value, childKey)
      }
    }
  }
}

function truncationWarning(capBytes: number): string {
  return (
    `Report payload exceeded the ${capBytes}-byte compact cap and was truncated; ` +
    'see truncation metadata for details.'
  )
}

function buildReportForSize(
  baseManifest: ReportManifestCore,
  compact: Record<string, unknown>,
  evidence: string[],
  capBytes: number,
  arrays: TruncationArray[],
  strings: TruncationString[]
): { report: Record<string, unknown>; warnings: string[] } {
  const truncated = arrays.length > 0 || strings.length > 0
  const coreWarnings = [...baseManifest.warnings]
  if (truncated) coreWarnings.push(truncationWarning(capBytes))
  const report: Record<string, unknown> = {
    ...baseManifest,
    warnings: coreWarnings,
    payload: compact,
    evidence
  }
  if (truncated) {
    report.truncated = true
    report.truncation = {
      capBytes,
      arrays,
      ...(strings.length > 0 ? { strings } : {})
    }
  }
  return { report, warnings: coreWarnings }
}

function reportByteLength(report: Record<string, unknown>): number {
  return Buffer.byteLength(`${JSON.stringify(report, null, 2)}\n`, 'utf8')
}

function compactReportPayload(
  result: Record<string, unknown>,
  baseManifest: ReportManifestCore,
  evidence: string[],
  capBytes: number
): {
  result: Record<string, unknown>
  manifest: ReportManifestCore
  truncation: TruncationMeta | null
} {
  const compact = JSON.parse(JSON.stringify(result)) as Record<string, unknown>
  const initial = buildReportForSize(baseManifest, compact, evidence, capBytes, [], [])
  if (reportByteLength(initial.report) <= capBytes) {
    return {
      result: compact,
      manifest: { ...baseManifest, warnings: initial.warnings },
      truncation: null
    }
  }

  const arrays: TruncationArray[] = []
  const arrayRefs: Array<NodeRef<unknown[]>> = []
  collectArrayRefs(compact, [], arrayRefs)
  arrayRefs.sort((left, right) => {
    const sizeDiff =
      Buffer.byteLength(JSON.stringify(right.original)) -
      Buffer.byteLength(JSON.stringify(left.original))
    return sizeDiff !== 0 ? sizeDiff : left.label.localeCompare(right.label)
  })

  const sizeNow = (): number => {
    const built = buildReportForSize(baseManifest, compact, evidence, capBytes, arrays, [])
    return reportByteLength(built.report)
  }

  for (const ref of arrayRefs) {
    if (sizeNow() <= capBytes) break
    const originalLength = ref.original.length
    if (originalLength === 0) continue
    const record: TruncationArray = {
      path: ref.label,
      originalLength,
      keptLength: originalLength
    }
    arrays.push(record)
    const setLength = (kept: number): number => {
      const container = ref.parent as Record<string | number, unknown>
      container[ref.key] = kept === originalLength ? ref.original : ref.original.slice(0, kept)
      record.keptLength = kept
      return sizeNow()
    }
    if (setLength(0) > capBytes) continue
    let low = 0
    let high = originalLength - 1
    while (low < high) {
      const middle = Math.ceil((low + high) / 2)
      if (setLength(middle) <= capBytes) low = middle
      else high = middle - 1
    }
    setLength(low)
  }

  if (sizeNow() > capBytes) {
    const strings: TruncationString[] = []
    const stringRefs: Array<NodeRef<string>> = []
    collectStringRefs(compact, [], stringRefs)
    stringRefs.sort((left, right) => {
      const sizeDiff =
        Buffer.byteLength(JSON.stringify(right.original)) -
        Buffer.byteLength(JSON.stringify(left.original))
      return sizeDiff !== 0 ? sizeDiff : left.label.localeCompare(right.label)
    })
    const stringSizeNow = (): number => {
      const built = buildReportForSize(baseManifest, compact, evidence, capBytes, arrays, strings)
      return reportByteLength(built.report)
    }
    for (const ref of stringRefs) {
      if (stringSizeNow() <= capBytes) break
      const originalLength = ref.original.length
      const record: TruncationString = {
        path: ref.label,
        originalLength,
        keptLength: originalLength
      }
      strings.push(record)
      const setLength = (kept: number): number => {
        const container = ref.parent as Record<string | number, unknown>
        container[ref.key] = kept === originalLength ? ref.original : ref.original.slice(0, kept)
        record.keptLength = kept
        return stringSizeNow()
      }
      if (setLength(0) > capBytes) continue
      let low = 0
      let high = originalLength - 1
      while (low < high) {
        const middle = Math.ceil((low + high) / 2)
        if (setLength(middle) <= capBytes) low = middle
        else high = middle - 1
      }
      setLength(low)
    }
    if (stringSizeNow() > capBytes) {
      throw new Error(
        `Report compact cap of ${capBytes} bytes is too small to encode this report; increase compactCapBytes.`
      )
    }
    const built = buildReportForSize(baseManifest, compact, evidence, capBytes, arrays, strings)
    return {
      result: compact,
      manifest: { ...baseManifest, warnings: built.warnings },
      truncation: { capBytes, arrays, ...(strings.length > 0 ? { strings } : {}) }
    }
  }

  const built = buildReportForSize(baseManifest, compact, evidence, capBytes, arrays, [])
  return {
    result: compact,
    manifest: { ...baseManifest, warnings: built.warnings },
    truncation: { capBytes, arrays }
  }
}

async function lstatOrNull(path: string): Promise<Stats | null> {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

export async function createReportProgressWriter(
  store: ArtifactStore,
  input: { runId: string; tool: string; manifest: ReportManifestCore; compactCapBytes?: number }
): Promise<{
  writer: ProgressWriter
  finalReport: (
    result: Record<string, unknown>,
    extra?: { assets?: Array<{ name: string; bytes: Buffer }> }
  ) => Promise<{ reportPath: string; progressPath: string }>
}> {
  const runId = validateRunId(input.runId)
  if (typeof input.tool !== 'string' || input.tool.trim().length === 0) {
    throw new Error('Report tool must be a non-empty string.')
  }
  if (
    input.compactCapBytes !== undefined &&
    (!Number.isInteger(input.compactCapBytes) || input.compactCapBytes <= 0)
  ) {
    throw new RangeError('Report compact cap must be a positive integer number of bytes.')
  }
  const compactCapBytes = input.compactCapBytes ?? DEFAULT_REPORT_COMPACT_CAP_BYTES
  validateManifestCore(input.manifest, runId)
  const baseManifest = JSON.parse(JSON.stringify(input.manifest)) as ReportManifestCore
  if (!Array.isArray(baseManifest.warnings)) baseManifest.warnings = []

  const root = resolve(store.root)
  const reportsDir = join(root, 'reports')
  const bundleDir = join(reportsDir, runId)
  const reportPath = join(bundleDir, 'report.json')
  const progressJsonPath = join(bundleDir, 'progress.json')
  const progressJsonlPath = join(bundleDir, 'progress.jsonl')
  const assetsDir = join(bundleDir, 'assets')

  let createdReportsDir = false
  let createdBundle = false
  let latestProgress: Record<string, unknown> = {}
  let finalizedStatus: ReportStatus | null = null
  let jsonlLines: string[] = []
  let reportWritten = false
  let finalPromise: Promise<{ reportPath: string; progressPath: string }> | undefined
  let finalResult: { reportPath: string; progressPath: string } | undefined

  const inspectReportsDirectory = async (): Promise<boolean> => {
    const info = await lstatOrNull(reportsDir)
    if (!info) return false
    if (info.isSymbolicLink()) {
      throw new Error('Export directory "reports" is a symlink, which is not allowed.')
    }
    if (!info.isDirectory()) {
      throw new Error('Export directory "reports" exists but is not a directory.')
    }
    const rootReal = await realpath(root)
    const reportsReal = await realpath(reportsDir)
    if (!isInsideDirectory(rootReal, reportsReal)) {
      throw new Error('Export directory "reports" resolves outside the artifact root.')
    }
    return true
  }

  const assertBundleAvailable = async (): Promise<void> => {
    await inspectReportsDirectory()
    const info = await lstatOrNull(bundleDir)
    if (!info) return
    if (info.isSymbolicLink()) {
      throw new Error(`Report bundle "${runId}" is a symlink, which is not allowed.`)
    }
    throw new Error(
      `Report bundle "${runId}" already exists; choose another runId or set overwrite:true.`
    )
  }

  await assertBundleAvailable()

  const verifyLiveBundle = async (): Promise<void> => {
    const bundleInfo = await lstatOrNull(bundleDir)
    if (!bundleInfo) throw new Error(`Report bundle "${runId}" directory is missing.`)
    if (bundleInfo.isSymbolicLink()) {
      throw new Error(`Report bundle "${runId}" is a symlink, which is not allowed.`)
    }
    if (!bundleInfo.isDirectory()) {
      throw new Error(`Report bundle "${runId}" exists but is not a directory.`)
    }
    const assetsInfo = await lstatOrNull(assetsDir)
    if (!assetsInfo) throw new Error(`Report bundle "${runId}" assets directory is missing.`)
    if (assetsInfo.isSymbolicLink()) {
      throw new Error(
        `Report bundle "${runId}" assets directory is a symlink, which is not allowed.`
      )
    }
    if (!assetsInfo.isDirectory()) {
      throw new Error(`Report bundle "${runId}" assets path exists but is not a directory.`)
    }
    const rootReal = await realpath(root)
    const bundleReal = await realpath(bundleDir)
    const assetsReal = await realpath(assetsDir)
    if (!isInsideDirectory(rootReal, bundleReal) || !isInsideDirectory(rootReal, assetsReal)) {
      throw new Error(`Report bundle "${runId}" resolves outside the artifact root.`)
    }
  }

  const rollbackCreatedBundle = async (): Promise<void> => {
    if (createdBundle) {
      await rm(bundleDir, { recursive: true, force: true }).catch(() => undefined)
      createdBundle = false
    }
    if (createdReportsDir) {
      try {
        const entries = await readdir(reportsDir)
        if (entries.length === 0) await rmdir(reportsDir)
      } catch {
        // Best effort: keep a non-empty reports directory.
      }
      createdReportsDir = false
    }
  }

  const ensureLiveBundle = async (): Promise<void> => {
    if (createdBundle) {
      await verifyLiveBundle()
      return
    }
    await assertBundleAvailable()
    const reportsExists = await inspectReportsDirectory()
    if (!reportsExists) {
      await mkdir(reportsDir, { mode: 0o700 })
      await chmod(reportsDir, 0o700).catch(() => undefined)
      createdReportsDir = true
    }
    try {
      await inspectReportsDirectory()
      await mkdir(bundleDir, { mode: 0o700 })
      createdBundle = true
      await chmod(bundleDir, 0o700).catch(() => undefined)
      await mkdir(assetsDir, { mode: 0o700 })
      await chmod(assetsDir, 0o700).catch(() => undefined)
      await verifyLiveBundle()
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      await rollbackCreatedBundle()
      if (code === 'EEXIST') {
        throw new Error(
          `Report bundle "${runId}" already exists; choose another runId or set overwrite:true.`,
          { cause: error }
        )
      }
      throw error
    }
  }

  const assertRegularFileOrAbsent = async (path: string, label: string): Promise<Stats | null> => {
    const info = await lstatOrNull(path)
    if (!info) return null
    if (info.isSymbolicLink()) {
      throw new Error(`Report file "${label}" is a symlink, which is not allowed.`)
    }
    if (!info.isFile()) {
      throw new Error(`Report file "${label}" exists but is not a regular file.`)
    }
    return info
  }

  const writeProgressJson = async (value: Record<string, unknown>): Promise<void> => {
    await assertRegularFileOrAbsent(progressJsonPath, 'progress.json')
    const temporary = join(bundleDir, artifactTempName('tmp', 'json'))
    const text = `${JSON.stringify(value, null, 2)}\n`
    let handle: Awaited<ReturnType<typeof open>> | undefined
    try {
      handle = await open(temporary, 'wx', 0o600)
      await handle.writeFile(text, 'utf8')
      await handle.chmod(0o600).catch(() => undefined)
      await handle.close()
      handle = undefined
      await rename(temporary, progressJsonPath)
      await chmod(progressJsonPath, 0o600).catch(() => undefined)
    } catch (error) {
      await handle?.close().catch(() => undefined)
      await rm(temporary, { force: true }).catch(() => undefined)
      throw error
    }
  }

  const appendJsonlLine = async (serialized: string): Promise<void> => {
    await assertRegularFileOrAbsent(progressJsonlPath, 'progress.jsonl')
    const handle = await open(progressJsonlPath, 'a', 0o600)
    try {
      await handle.chmod(0o600).catch(() => undefined)
      await handle.writeFile(`${serialized}\n`, 'utf8')
    } finally {
      await handle.close()
    }
  }

  const ensureJsonlExists = async (): Promise<void> => {
    const info = await assertRegularFileOrAbsent(progressJsonlPath, 'progress.jsonl')
    if (info) return
    const handle = await open(progressJsonlPath, 'wx', 0o600)
    try {
      await handle.chmod(0o600).catch(() => undefined)
    } finally {
      await handle.close()
    }
  }

  const writer: ProgressWriter = {
    async writeProgress(update, line) {
      if (finalizedStatus !== null || reportWritten) {
        throw new Error('Cannot write progress after the report has been finalized.')
      }
      const updateClone = validateResultObject(update, 'Progress update')
      let serializedLine: string | undefined
      if (line !== undefined) {
        const lineClone = validateResultObject(line, 'Progress line')
        serializedLine = JSON.stringify(lineClone)
      }
      const nextProgress = { ...latestProgress, ...updateClone }
      const createdNow = !createdBundle
      if (createdNow) await ensureLiveBundle()
      try {
        await verifyLiveBundle()
        await writeProgressJson(nextProgress)
        await ensureJsonlExists()
        if (serializedLine !== undefined) await appendJsonlLine(serializedLine)
      } catch (error) {
        if (createdNow) await rollbackCreatedBundle()
        throw error
      }
      latestProgress = nextProgress
      if (serializedLine !== undefined) jsonlLines = [...jsonlLines, serializedLine]
    },

    async finalize(status) {
      if (!isReportStatus(status)) {
        throw new Error(`Report finalize status must be completed, failed, timeout or cancelled.`)
      }
      if (finalizedStatus !== null) {
        if (finalizedStatus === status) return
        throw new Error(
          `Report progress was already finalized with status "${finalizedStatus}"; cannot change it to "${status}".`
        )
      }
      if (reportWritten) {
        throw new Error('The final report bundle has already been written.')
      }
      const nextProgress = { ...latestProgress, status }
      const createdNow = !createdBundle
      if (createdNow) await ensureLiveBundle()
      try {
        await verifyLiveBundle()
        await writeProgressJson(nextProgress)
        await ensureJsonlExists()
      } catch (error) {
        if (createdNow) await rollbackCreatedBundle()
        throw error
      }
      latestProgress = nextProgress
      finalizedStatus = status
    },

    paths: {
      reportPath,
      progressPath: progressJsonPath
    }
  }

  const performFinalReport = async (
    result: Record<string, unknown>,
    extra?: { assets?: Array<{ name: string; bytes: Buffer }> }
  ): Promise<{ reportPath: string; progressPath: string }> => {
    const assets = validateReportAssets(extra?.assets)
    const resultClone = validateResultObject(result, 'Report result')
    let status: ReportStatus
    if (finalizedStatus !== null) {
      status = finalizedStatus
    } else if (resultClone.status === undefined) {
      status = baseManifest.status
    } else if (isReportStatus(resultClone.status)) {
      status = resultClone.status
    } else {
      throw new Error(
        `Report result status "${String(resultClone.status)}" must be completed, failed, timeout or cancelled.`
      )
    }
    if (!isReportStatus(status)) {
      throw new Error(
        `Report manifest status "${String(status)}" must be completed, failed, timeout or cancelled.`
      )
    }
    const ok =
      status === 'completed'
        ? typeof resultClone.ok === 'boolean'
          ? resultClone.ok
          : baseManifest.ok
        : false
    const manifestForReport: ReportManifestCore = {
      ...baseManifest,
      warnings: [...baseManifest.warnings],
      status,
      ok
    }
    const evidence = assets.map((asset) => `reports/${runId}/assets/${asset.name}`)
    const compacted = compactReportPayload(
      resultClone,
      manifestForReport,
      evidence,
      compactCapBytes
    )
    const payload: Record<string, unknown> = {
      payload: compacted.result,
      evidence,
      ...(compacted.truncation !== null
        ? { truncated: true, truncation: compacted.truncation }
        : {})
    }
    const progress = { ...latestProgress, status }
    const overwrite = createdBundle
    const written = await writeFlatReportBundle(store, {
      runId,
      manifest: compacted.manifest,
      payload,
      progress: { json: progress, jsonl: [...jsonlLines] },
      ...(assets.length > 0 ? { assets } : {}),
      overwrite
    })
    if (written.progressPath === null) {
      throw new Error('Flat report bundle did not write the required progress.json.')
    }
    createdBundle = true
    reportWritten = true
    finalizedStatus = status
    latestProgress = progress
    return { reportPath: written.reportPath, progressPath: written.progressPath }
  }

  const finalReport = (
    result: Record<string, unknown>,
    extra?: { assets?: Array<{ name: string; bytes: Buffer }> }
  ): Promise<{ reportPath: string; progressPath: string }> => {
    if (finalResult !== undefined) return Promise.resolve(finalResult)
    if (finalPromise !== undefined) return finalPromise
    finalPromise = performFinalReport(result, extra).then(
      (written) => {
        finalResult = written
        return written
      },
      (error) => {
        finalPromise = undefined
        throw error
      }
    )
    return finalPromise
  }

  return { writer, finalReport }
}

/** Compare worker RAM and effective registers with FL bit 5 masked. */
export function compareWorkerState(
  expected: { ram: Uint8Array; registers: Record<string, number> },
  actual: { ram: Uint8Array; registers: Record<string, number> }
): {
  equal: boolean
  ramEqual: boolean
  registerDiffs: Array<{ register: string; expected: number; actual: number }>
} {
  const ramEqual =
    expected.ram.length === actual.ram.length &&
    expected.ram.every((value, index) => value === actual.ram[index])
  const registerDiffs: Array<{ register: string; expected: number; actual: number }> = []
  const expectedKeys = Object.keys(expected.registers)
  const extraKeys = Object.keys(actual.registers).filter(
    (register) => !Object.prototype.hasOwnProperty.call(expected.registers, register)
  )
  for (const register of [...expectedKeys, ...extraKeys]) {
    const expectedValue = expected.registers[register] as number
    const actualValue = actual.registers[register] as number
    const equal =
      register === 'FL' && typeof expectedValue === 'number' && typeof actualValue === 'number'
        ? cpuFlagsEqual(expectedValue, actualValue)
        : expectedValue === actualValue
    if (!equal) {
      registerDiffs.push({
        register,
        expected: expectedValue,
        actual: actualValue
      })
    }
  }
  return {
    equal: ramEqual && registerDiffs.length === 0,
    ramEqual,
    registerDiffs
  }
}
