// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import type {
  BuildIdentity,
  BuildResult,
  MachineId,
  ViceBreakpoint,
  ViceSessionState,
  ViceWatchpoint
} from '../../shared/types'
import type { ArtifactStore } from './artifacts'
import { verifyBuildArtifact } from './buildStore'
import type { ViceLoadingMethod, ViceSessionStartOptions } from './session'

/** Largest monitor write hot reload issues in one MEM_SET command. */
export const HOT_RELOAD_WRITE_CHUNK = 4096
/** A PRG needs its two-byte header plus at least one payload byte. */
const MIN_PRG_BYTES = 3

const BASIC_REASON =
  'Hot reload requires an assembly build because BASIC programs are tokenized by petcat; build an assembly entry instead.'
const NO_BUILD_REASON =
  'The build produced no PRG, so rebuild the project before calling hot_reload.'
const NO_RUNNING_REASON =
  'Hot reload needs a previous running build, so call run or start before calling hot_reload.'
const BUILD_FAILED_REASON =
  'The build failed, so hot reload did not change the emulator; fix the build problems and try again.'

/**
 * CPU-visible addresses on the 40-column C64/C128 map that answer with ROM or
 * I/O rather than RAM. The default monitor memory view used by `memSet` writes
 * RAM underneath those regions, so injecting code there would not run. C128
 * banking is not modelled, so its lower ROM windows are refused conservatively.
 */
const NON_RAM_RANGES: Record<'c64' | 'c128', ReadonlyArray<{ start: number; end: number }>> = {
  c64: [
    { start: 0xa000, end: 0xbfff },
    { start: 0xd000, end: 0xdfff },
    { start: 0xe000, end: 0xffff }
  ],
  c128: [
    { start: 0x4000, end: 0x7fff },
    { start: 0x8000, end: 0xbfff },
    { start: 0xc000, end: 0xcfff },
    { start: 0xd000, end: 0xdfff },
    { start: 0xe000, end: 0xffff }
  ]
}

const SUPPORTED_MACHINES: ReadonlySet<MachineId> = new Set(['c64', 'c128'])

/** Inputs a caller can check before touching a live emulator. */
export interface HotReloadCheckOptions {
  oldLoadAddress?: number
  newPrg: Buffer
  projectType: 'asm' | 'basic'
  hasBuild: boolean
  hasRunningBuild: boolean
  /** Defaults to the C64 map for callers that predate machine-aware checks. */
  machine?: MachineId
}

/** A validated payload ready to inject, or the one-sentence reason not to. */
export type HotReloadDecision =
  { ok: true; loadAddress: number; payload: Buffer } | { ok: false; reason: string }

/** Everything a completed hot reload reports to the tool layer. */
export interface HotReloadResult {
  experimental: true
  loadAddress: number
  previousLoadAddress: number
  bytesWritten: number
  zeroFilled: number
  entryResolved: boolean
  pc: number
  warnings: string[]
  build: BuildResult
  /** Immutable identity of the build now running, when the build carries one. */
  buildIdentity?: BuildIdentity
  /** Identity replaced by this reload, when the previous session had one. */
  previousBuildId?: string
}

/** Entry selection for a hot reload. */
export interface HotReloadOptions {
  entry?: 'main' | 'current'
  resume?: boolean
}

/**
 * The slice of `ViceSession` hot reload needs. Keeping it structural lets tests
 * inject a fake without a socket, child process or text monitor.
 */
export interface HotReloadSession {
  state: ViceSessionState
  lastOptions?: ViceSessionStartOptions
  runningBuild?: BuildIdentity
  setRunningBuildState?(
    build: BuildIdentity | undefined,
    loadingMethod?: ViceLoadingMethod,
    previousBuildId?: string
  ): void
  breakpoints: readonly ViceBreakpoint[]
  watchpoints: readonly ViceWatchpoint[]
  pause(): Promise<void>
  registers(): Promise<Record<string, number>>
  writeMemory(start: number, bytes: Buffer): Promise<void>
  setPc(pc: number): Promise<void>
  markProgramStarted(): void
  resumeCpu(): Promise<void>
  updateStartOptions(options: Partial<ViceSessionStartOptions>): void
}

/** Injection seams for the hot-reload coordinator. */
export interface HotReloadDeps {
  session: HotReloadSession
  projectType: 'asm' | 'basic'
  machine: MachineId
  /** Rebuild with the existing orchestrator and 64tass adapter. */
  build: () => Promise<BuildResult>
  readPrg: (path: string) => Buffer
  /** Record a successful build in `McpSession` (last build and symbols). */
  recordBuild: (result: BuildResult) => void
  /** Immutable artifact store used to verify the new build before injection. */
  artifactStore?: ArtifactStore
}

function formatAddress(address: number): string {
  return `$${address.toString(16).padStart(4, '0')}`
}

function layoutReason(loadAddress: number, previous: number): string {
  return (
    `The new build loads at ${formatAddress(loadAddress)} but the running build loaded at ` +
    `${formatAddress(previous)}; rebuild with the original load address before calling hot_reload.`
  )
}

function oversizeReason(loadAddress: number, end: number): string {
  return (
    `The payload at ${formatAddress(loadAddress)} ends at ${formatAddress(end)}, beyond $ffff; ` +
    'shorten the program or move its load address lower.'
  )
}

function unsupportedMachineReason(machine: MachineId): string {
  return (
    `Hot reload is only supported on C64 and C128 because the RAM and ROM layout ` +
    `of ${machine} is not modeled.`
  )
}

function ramAdvice(machine: 'c64' | 'c128'): string {
  return machine === 'c128'
    ? 'move it below $4000.'
    : 'move it below $a000 or between $c000 and $cfff.'
}

function nonRamReason(machine: 'c64' | 'c128', loadAddress: number, end: number): string {
  return (
    `The payload at ${formatAddress(loadAddress)}-${formatAddress(end)} targets ROM or I/O rather ` +
    `than RAM; ${ramAdvice(machine)}`
  )
}

/**
 * Validate a freshly built PRG against the running build without touching the
 * emulator. The load address comes from the little-endian first two bytes and
 * the payload excludes that header.
 */
export function planHotReload(options: HotReloadCheckOptions): HotReloadDecision {
  if (options.projectType === 'basic') return { ok: false, reason: BASIC_REASON }
  const machine = options.machine ?? 'c64'
  if (!SUPPORTED_MACHINES.has(machine)) {
    return { ok: false, reason: unsupportedMachineReason(machine) }
  }
  if (!options.hasBuild || options.newPrg.length < MIN_PRG_BYTES) {
    return { ok: false, reason: NO_BUILD_REASON }
  }
  if (!options.hasRunningBuild || options.oldLoadAddress === undefined) {
    return { ok: false, reason: NO_RUNNING_REASON }
  }

  const loadAddress = options.newPrg[0] | (options.newPrg[1] << 8)
  const payload = options.newPrg.subarray(2)
  if (loadAddress !== options.oldLoadAddress) {
    return { ok: false, reason: layoutReason(loadAddress, options.oldLoadAddress) }
  }

  const end = loadAddress + payload.length - 1
  if (end > 0xffff) return { ok: false, reason: oversizeReason(loadAddress, end) }

  const supported = machine as 'c64' | 'c128'
  const target = NON_RAM_RANGES[supported].find(
    (range) => loadAddress <= range.end && end >= range.start
  )
  if (target) return { ok: false, reason: nonRamReason(supported, loadAddress, end) }

  return { ok: true, loadAddress, payload }
}

interface RunningBuild {
  loadAddress?: number
  payloadLength?: number
}

/**
 * Recover the running build's layout from the snapshot captured by
 * `ViceSession.start`. The artifact path is deliberately never read: 64tass
 * deletes or overwrites it before a rebuild runs, so it cannot describe what is
 * actually loaded.
 */
function runningBuild(session: HotReloadSession): RunningBuild {
  const options = session.lastOptions
  return {
    ...(options?.prgLoadAddress !== undefined ? { loadAddress: options.prgLoadAddress } : {}),
    ...(options?.prgPayloadLength !== undefined ? { payloadLength: options.prgPayloadLength } : {})
  }
}

function isLive(session: HotReloadSession): boolean {
  return session.state === 'running' || session.state === 'stopped'
}

function readPc(registers: Record<string, number>): number {
  for (const [name, value] of Object.entries(registers)) {
    if (name.toUpperCase() === 'PC') return value
  }
  return 0
}

/** `main` is conventional; otherwise the first label emitted by the build. */
function entryFromLabels(labels?: Record<string, number>): number | undefined {
  if (!labels) return undefined
  if (labels.main !== undefined) return labels.main
  const first = Object.keys(labels)[0]
  return first === undefined ? undefined : labels[first]
}

/**
 * Write the payload and any zero-filled tail in monitor-sized chunks. If a
 * later chunk fails, some memory has already changed; report exactly how much
 * rather than leaving the caller with a generic MEM_SET error.
 */
async function writeProgram(
  session: HotReloadSession,
  loadAddress: number,
  payload: Buffer,
  zeroFilled: number
): Promise<void> {
  const segments: Array<{ start: number; bytes: Buffer }> = [{ start: loadAddress, bytes: payload }]
  if (zeroFilled > 0) {
    segments.push({
      start: loadAddress + payload.length,
      bytes: Buffer.alloc(zeroFilled)
    })
  }

  let written = 0
  try {
    for (const segment of segments) {
      for (let offset = 0; offset < segment.bytes.length; offset += HOT_RELOAD_WRITE_CHUNK) {
        const bytes = segment.bytes.subarray(offset, offset + HOT_RELOAD_WRITE_CHUNK)
        await session.writeMemory(segment.start + offset, bytes)
        written += bytes.length
      }
    }
  } catch (error) {
    if (written === 0) {
      throw new Error(
        `Hot reload failed to write at ${formatAddress(loadAddress)} before any bytes were ` +
          'written; the loaded program may be inconsistent, so restart the emulator or call ' +
          'hot_reload again.',
        { cause: error }
      )
    }
    throw new Error(
      `Hot reload wrote ${written} bytes at ${formatAddress(loadAddress)}-${formatAddress(
        loadAddress + written - 1
      )} before a monitor write failed; the loaded program is now inconsistent, so restart the ` +
        'emulator or call hot_reload again.',
      { cause: error }
    )
  }
}

function armedWarning(breakpoints: number, watchpoints: number): string {
  return (
    `${breakpoints} breakpoint(s) and ${watchpoints} watchpoint(s) stay at their absolute ` +
    'addresses; code that moved may no longer be stopped where intended.'
  )
}

/**
 * Rebuild, validate, inject and record one hot reload. Every refusal happens
 * before the CPU is stopped or memory is written, and a failed build never
 * updates the last build, symbols or restart options.
 */
export async function hotReload(
  deps: HotReloadDeps,
  options: HotReloadOptions = {}
): Promise<HotReloadResult> {
  const entry = options.entry ?? 'main'
  const resume = options.resume === true

  // Check the cheap refusals before rebuilding: a rebuild deletes the previous
  // PRG, so refusing first leaves the running artifact untouched.
  if (deps.projectType === 'basic') throw new Error(BASIC_REASON)
  if (!SUPPORTED_MACHINES.has(deps.machine)) {
    throw new Error(unsupportedMachineReason(deps.machine))
  }
  const previous = runningBuild(deps.session)
  if (!isLive(deps.session) || previous.loadAddress === undefined) {
    throw new Error(NO_RUNNING_REASON)
  }

  const previousBuildId = deps.session.runningBuild?.buildId
  const build = await deps.build()
  if (!build.ok) throw new Error(BUILD_FAILED_REASON)
  let prgPath = build.artifacts.prg
  if (prgPath === undefined) throw new Error(NO_BUILD_REASON)
  const identity = build.artifacts.build

  if (identity !== undefined) {
    try {
      if (!deps.artifactStore) {
        throw new Error(
          `Cannot verify build "${identity.buildId}" without the artifact store; reload through the MCP session or pass artifactStore.`
        )
      }
      const verified = await verifyBuildArtifact(deps.artifactStore, identity)
      prgPath = verified.prgPath
      const mutablePath = build.artifacts.prg
      if (mutablePath !== undefined) {
        let mutableBytes: Buffer
        try {
          mutableBytes = deps.readPrg(mutablePath)
        } catch (error) {
          throw new Error(
            `Could not read the built PRG at "${mutablePath}"; rebuild the project before calling hot_reload.`,
            { cause: error }
          )
        }
        const digest = createHash('sha256').update(mutableBytes).digest('hex')
        if (mutableBytes.length !== identity.prgBytes || digest !== identity.prgSha256) {
          throw new Error(
            `The built PRG at "${mutablePath}" does not match build "${identity.buildId}" (hash mismatch); rebuild the project before calling hot_reload.`
          )
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(/[.!?]$/.test(message) ? message : `${message}.`, { cause: error })
    }
  }

  let newPrg: Buffer
  try {
    newPrg = deps.readPrg(prgPath)
  } catch (error) {
    throw new Error(
      `Could not read the built PRG at ${prgPath}; build the project again before calling hot_reload.`,
      { cause: error }
    )
  }
  if (identity !== undefined) {
    const digest = createHash('sha256').update(newPrg).digest('hex')
    if (newPrg.length !== identity.prgBytes || digest !== identity.prgSha256) {
      throw new Error(
        `The PRG for build "${identity.buildId}" is corrupt or has a hash mismatch; rebuild the project before calling hot_reload.`
      )
    }
  }

  const decision = planHotReload({
    oldLoadAddress: previous.loadAddress,
    newPrg,
    projectType: deps.projectType,
    hasBuild: true,
    hasRunningBuild: true,
    machine: deps.machine
  })
  if (!decision.ok) throw new Error(decision.reason)

  await deps.session.pause()
  const registers = await deps.session.registers()
  let pc = readPc(registers)
  const warnings: string[] = [
    ...(deps.session.breakpoints.length + deps.session.watchpoints.length > 0
      ? [armedWarning(deps.session.breakpoints.length, deps.session.watchpoints.length)]
      : [])
  ]

  const zeroFilled =
    previous.payloadLength !== undefined && decision.payload.length < previous.payloadLength
      ? previous.payloadLength - decision.payload.length
      : 0
  await writeProgram(deps.session, decision.loadAddress, decision.payload, zeroFilled)

  const runAddress = entryFromLabels(build.artifacts.labels)
  let entryResolved = true
  if (entry !== 'current') {
    if (runAddress === undefined) {
      entryResolved = false
      warnings.push(
        `The new build has no main or first label, so the CPU stayed at ${formatAddress(pc)}.`
      )
    } else {
      try {
        await deps.session.setPc(runAddress)
        pc = runAddress
        // The new entry is now the starting point; a later ordinary run() must
        // continue it instead of replaying the READY/SYS bootstrap.
        deps.session.markProgramStarted()
      } catch {
        entryResolved = false
        warnings.push(
          `The entry label ${formatAddress(runAddress)} could not be applied, so the CPU ` +
            `stayed at ${formatAddress(pc)}.`
        )
      }
    }
  }

  deps.recordBuild(build)
  if (deps.session.setRunningBuildState) {
    deps.session.setRunningBuildState(identity, 'hot_reload', previousBuildId)
  }
  deps.session.updateStartOptions({
    prgPath,
    ...(identity !== undefined ? { build: identity } : {}),
    ...(runAddress !== undefined ? { runAddress } : {}),
    prgLoadAddress: decision.loadAddress,
    prgPayloadLength: decision.payload.length
  })

  if (resume) await deps.session.resumeCpu()

  return {
    experimental: true,
    loadAddress: decision.loadAddress,
    previousLoadAddress: previous.loadAddress,
    bytesWritten: decision.payload.length,
    zeroFilled,
    entryResolved,
    pc,
    warnings,
    build,
    ...(identity !== undefined ? { buildIdentity: identity } : {}),
    ...(previousBuildId !== undefined ? { previousBuildId } : {})
  }
}
