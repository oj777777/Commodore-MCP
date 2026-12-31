// SPDX-License-Identifier: GPL-3.0-or-later
import type {
  BasicSysReason,
  BuildIdentity,
  BuildResult,
  EntryResolutionError,
  EntrySource,
  MachineId,
  Problem,
  ResolvedEntry,
  RunEntry
} from '../../shared/types'

export interface BasicSysParseResult {
  reason: BasicSysReason | 'found'
  address?: number
  warnings: string[]
}

export type EntryResolutionResult =
  | { ok: true; entry: ResolvedEntry }
  | { ok: false; error: EntryResolutionError }

export interface ResolveEntryPointInput {
  machine: MachineId
  entryFile: string
  prgBytes: Buffer | Uint8Array
  labels?: Record<string, number>
  runEntry?: RunEntry
}

const BASIC_LOAD_ADDRESS = 0x0801
const MAX_LINE_NUMBER = 63_999
const MAX_ADDRESS = 0xffff

function formatAddress(address: number): string {
  return `$${address.toString(16).padStart(4, '0')}`
}

function readU16(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] as number) | ((bytes[offset + 1] as number) << 8)) >>> 0
}

function basicAdvice(): string {
  return 'Configure runEntry in commodore-studio.json to select an entry explicitly.'
}

function basicWarning(reason: Exclude<BasicSysReason, 'not-applicable'>, detail: string): string {
  const label =
    reason === 'malformed'
      ? 'malformed'
      : reason === 'unsupported'
        ? 'unsupported'
        : 'outside the loaded payload'
  return `Ignoring ${label} C64 BASIC SYS startup stub (${detail}). ${basicAdvice()}`
}

/**
 * Bounded, zero-scan parser for a C64 tokenized BASIC startup stub at $0801.
 *
 * Classification order is fixed: non-C64/wrong load address first, then PRG
 * bounds, then presence of a first-line $9E token, and only then the complete
 * line-chain validation. Bytes after the $0000 end marker are opaque payload
 * and are never parsed.
 */
export function parseC64BasicSysStartup(
  prgBytes: Buffer | Uint8Array,
  machine: MachineId
): BasicSysParseResult {
  if (machine !== 'c64') return { reason: 'not-applicable', warnings: [] }
  if (prgBytes.length < 2) {
    return {
      reason: 'malformed',
      warnings: [
        basicWarning('malformed', 'the PRG is missing its two-byte load address header')
      ]
    }
  }
  const loadAddress = readU16(prgBytes, 0)
  if (loadAddress !== BASIC_LOAD_ADDRESS) return { reason: 'not-applicable', warnings: [] }

  const payloadLength = prgBytes.length - 2
  if (payloadLength === 0) return { reason: 'not-applicable', warnings: [] }
  if (loadAddress + payloadLength > 0x10000) {
    return {
      reason: 'malformed',
      warnings: [basicWarning('malformed', 'the PRG payload overflows the 16-bit address space')]
    }
  }
  const payloadEnd = loadAddress + payloadLength - 1

  // First-line header: next-line pointer (2), line number (2), then optional
  // spaces and the SYS token. A normal machine-code PRG at $0801 has no $9E
  // here and is not-applicable without validating anything further.
  if (payloadLength < 4) return { reason: 'not-applicable', warnings: [] }
  const firstLineNext = readU16(prgBytes, 2)
  const lineNumber = readU16(prgBytes, 4)
  let cursor = 4
  while (cursor < payloadLength && prgBytes[2 + cursor] === 0x20) cursor += 1
  if (cursor >= payloadLength) return { reason: 'not-applicable', warnings: [] }
  if (prgBytes[2 + cursor] !== 0x9e) return { reason: 'not-applicable', warnings: [] }
  if (lineNumber > MAX_LINE_NUMBER) {
    return {
      reason: 'malformed',
      warnings: [
        basicWarning('malformed', `line number ${lineNumber} is outside 0..${MAX_LINE_NUMBER}`)
      ]
    }
  }

  // After $9E: spaces, decimal digits, optional trailing spaces, $00.
  cursor += 1
  while (cursor < payloadLength && prgBytes[2 + cursor] === 0x20) cursor += 1
  const digitsStart = cursor
  while (
    cursor < payloadLength &&
    prgBytes[2 + cursor]! >= 0x30 &&
    prgBytes[2 + cursor]! <= 0x39
  ) {
    cursor += 1
  }
  if (cursor === digitsStart) {
    if (cursor >= payloadLength) {
      return {
        reason: 'malformed',
        warnings: [
          basicWarning('malformed', 'the first line ends before the SYS address digits')
        ]
      }
    }
    const byte = prgBytes[2 + cursor] as number
    if (byte === 0x00) {
      return {
        reason: 'malformed',
        warnings: [basicWarning('malformed', 'the SYS statement has no decimal address')]
      }
    }
    if (byte >= 0x21 && byte <= 0x7e) {
      return {
        reason: 'unsupported',
        warnings: [
          basicWarning(
            'unsupported',
            'the SYS argument is an expression, variable or indirect form rather than a plain decimal address'
          )
        ]
      }
    }
    return {
      reason: 'malformed',
      warnings: [basicWarning('malformed', 'unexpected byte where the SYS address digits belong')]
    }
  }

  const digitBytes = prgBytes.subarray(2 + digitsStart, 2 + cursor)
  if (digitBytes.length > 1 && digitBytes[0] === 0x30) {
    return {
      reason: 'malformed',
      warnings: [basicWarning('malformed', 'the SYS address has a leading zero')]
    }
  }
  let target = 0
  for (const byte of digitBytes) {
    target = target * 10 + (byte - 0x30)
    if (target > MAX_ADDRESS) {
      return {
        reason: 'malformed',
        warnings: [basicWarning('malformed', 'the SYS address exceeds 65535')]
      }
    }
  }

  while (cursor < payloadLength && prgBytes[2 + cursor] === 0x20) cursor += 1
  if (cursor >= payloadLength) {
    return {
      reason: 'malformed',
      warnings: [basicWarning('malformed', 'the first BASIC line has no terminator')]
    }
  }
  if (prgBytes[2 + cursor] !== 0x00) {
    return {
      reason: 'unsupported',
      warnings: [
        basicWarning(
          'unsupported',
          'the SYS startup line contains an expression, colon or extra statement'
        )
      ]
    }
  }

  const terminatorOffset = cursor
  const addressAfterTerminator = loadAddress + terminatorOffset + 1
  if (firstLineNext !== addressAfterTerminator) {
    return {
      reason: 'malformed',
      warnings: [
        basicWarning(
          'malformed',
          `the next-line pointer ${formatAddress(firstLineNext)} does not match ${formatAddress(addressAfterTerminator)}`
        )
      ]
    }
  }

  const endMarkerOffset = terminatorOffset + 1
  if (endMarkerOffset + 1 >= payloadLength) {
    return {
      reason: 'malformed',
      warnings: [basicWarning('malformed', 'the BASIC end marker is truncated or missing')]
    }
  }
  const endPointer = readU16(prgBytes, 2 + endMarkerOffset)
  if (endPointer !== 0) {
    if (endPointer >= loadAddress && endPointer <= payloadEnd) {
      return {
        reason: 'unsupported',
        warnings: [
          basicWarning(
            'unsupported',
            'additional BASIC startup lines were found after the first SYS line'
          )
        ]
      }
    }
    return {
      reason: 'malformed',
      warnings: [
        basicWarning(
          'malformed',
          `the next-line pointer ${formatAddress(endPointer)} is outside the loaded payload`
        )
      ]
    }
  }

  if (target < loadAddress || target > payloadEnd) {
    return {
      reason: 'out-of-payload',
      warnings: [
        basicWarning(
          'out-of-payload',
          `SYS target ${formatAddress(target)} is outside ${formatAddress(loadAddress)}-${formatAddress(payloadEnd)}`
        )
      ]
    }
  }
  return { reason: 'found', address: target, warnings: [] }
}

interface PrgBounds {
  loadAddress: number
  payloadLength: number
  first: number
  last: number
}

function readPrgBounds(
  prgBytes: Buffer | Uint8Array
): { ok: true; bounds: PrgBounds } | { ok: false; message: string } {
  if (prgBytes.length < 2) {
    return { ok: false, message: 'the PRG is missing its two-byte load address header' }
  }
  const loadAddress = readU16(prgBytes, 0)
  const payloadLength = prgBytes.length - 2
  if (loadAddress + payloadLength > 0x10000) {
    return {
      ok: false,
      message: `the PRG at ${formatAddress(loadAddress)} with payload ${payloadLength} bytes overflows the 16-bit address space`
    }
  }
  return {
    ok: true,
    bounds: {
      loadAddress,
      payloadLength,
      first: loadAddress,
      last: loadAddress + payloadLength - 1
    }
  }
}

function isBasicEntry(entryFile: string): boolean {
  return entryFile.toLowerCase().endsWith('.bas')
}

function error(
  entryFile: string,
  code: EntryResolutionError['code'],
  message: string
): EntryResolutionResult {
  return { ok: false, error: { code, message, file: entryFile } }
}

function validAddressValue(value: unknown): value is number {
  return (
    typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_ADDRESS
  )
}

function inPayload(bounds: PrgBounds, address: number): boolean {
  return bounds.payloadLength > 0 && address >= bounds.first && address <= bounds.last
}

function outsidePayloadWarning(
  bounds: PrgBounds,
  source: EntrySource,
  label: string | undefined,
  address: number
): string {
  const from = label !== undefined ? `${source} label "${label}"` : source
  return `Entry ${from} resolves to ${formatAddress(address)}, outside the loaded PRG payload ${formatAddress(bounds.first)}-${formatAddress(bounds.last)}; preserving the legacy selection.`
}

function firstLabelWarning(label: string, address: number): string {
  return `No explicit runEntry, main label, or valid C64 BASIC SYS startup stub was found; using the first emitted label "${label}" at ${formatAddress(address)}. ${basicAdvice()}`
}

/**
 * Resolve the effective build entry point. Explicit runEntry errors never fall
 * back; legacy main/first-label and BASIC parse problems are warnings that
 * preserve the established fallback behavior.
 */
export function resolveEntryPoint(input: ResolveEntryPointInput): EntryResolutionResult {
  const { entryFile, labels = {}, runEntry } = input
  if (isBasicEntry(entryFile)) {
    if (runEntry !== undefined) {
      return error(
        entryFile,
        'bas-run-entry-incompatible',
        'runEntry cannot be used with a BASIC (.bas) entry source; remove runEntry and let BASIC RUN/autostart start the program'
      )
    }
    return {
      ok: true,
      entry: { address: null, source: 'autostart', warnings: [] }
    }
  }

  const boundsResult = readPrgBounds(input.prgBytes)
  const bounds = boundsResult.ok ? boundsResult.bounds : undefined

  if (runEntry !== undefined) {
    if (runEntry.kind === 'address') {
      if (!validAddressValue(runEntry.address)) {
        return error(
          entryFile,
          'explicit-address-invalid',
          `runEntry.address must be an integer between 0 and 65535 (received ${String(runEntry.address)})`
        )
      }
      if (bounds === undefined) {
        return error(
          entryFile,
          'prg-unreadable',
          `cannot validate runEntry.address ${formatAddress(runEntry.address)} because the PRG bounds are invalid: ${boundsResult.ok ? '' : boundsResult.message}`
        )
      }
      if (!inPayload(bounds, runEntry.address)) {
        return error(
          entryFile,
          'explicit-address-outside-payload',
          `runEntry.address ${formatAddress(runEntry.address)} is outside the loaded PRG payload ${formatAddress(bounds.first)}-${formatAddress(bounds.last)}`
        )
      }
      return {
        ok: true,
        entry: {
          address: runEntry.address,
          source: 'explicit-address',
          warnings: []
        }
      }
    }

    if (!Object.prototype.hasOwnProperty.call(labels, runEntry.label)) {
      return error(
        entryFile,
        'explicit-label-missing',
        `runEntry.label "${runEntry.label}" was not found in the build labels`
      )
    }
    const labelAddress = labels[runEntry.label]
    if (!validAddressValue(labelAddress)) {
      return error(
        entryFile,
        'explicit-address-invalid',
        `runEntry.label "${runEntry.label}" resolved to an invalid 16-bit address (${String(labelAddress)})`
      )
    }
    if (bounds === undefined) {
      return error(
        entryFile,
        'prg-unreadable',
        `cannot validate runEntry.label "${runEntry.label}" because the PRG bounds are invalid: ${boundsResult.ok ? '' : boundsResult.message}`
      )
    }
    if (!inPayload(bounds, labelAddress)) {
      return error(
        entryFile,
        'explicit-address-outside-payload',
        `runEntry.label "${runEntry.label}" resolves to ${formatAddress(labelAddress)}, outside the loaded PRG payload ${formatAddress(bounds.first)}-${formatAddress(bounds.last)}`
      )
    }
    return {
      ok: true,
      entry: {
        address: labelAddress,
        source: 'explicit-label',
        warnings: []
      }
    }
  }

  const warnings: string[] = []
  let basicSysReason: BasicSysReason | undefined

  if (Object.prototype.hasOwnProperty.call(labels, 'main') && labels.main !== undefined) {
    const mainAddress = labels.main
    if (validAddressValue(mainAddress)) {
      if (bounds !== undefined && !inPayload(bounds, mainAddress)) {
        warnings.push(outsidePayloadWarning(bounds, 'main', 'main', mainAddress))
      }
      return {
        ok: true,
        entry: { address: mainAddress, source: 'main', warnings }
      }
    }
    warnings.push(
      `The main label has an invalid 16-bit address (${String(mainAddress)}); ignoring it.`
    )
  }

  const basic = parseC64BasicSysStartup(input.prgBytes, input.machine)
  if (basic.reason === 'found' && basic.address !== undefined) {
    return {
      ok: true,
      entry: { address: basic.address, source: 'basic-sys', warnings }
    }
  }
  if (basic.reason !== 'not-applicable' && basic.reason !== 'found') {
    basicSysReason = basic.reason
    warnings.push(...basic.warnings)
  }

  const firstLabel = Object.keys(labels)[0]
  if (firstLabel !== undefined) {
    const firstAddress = labels[firstLabel]
    if (validAddressValue(firstAddress)) {
      warnings.push(firstLabelWarning(firstLabel, firstAddress))
      if (bounds !== undefined && !inPayload(bounds, firstAddress)) {
        warnings.push(outsidePayloadWarning(bounds, 'first-label', firstLabel, firstAddress))
      }
      return {
        ok: true,
        entry: {
          address: firstAddress,
          source: 'first-label',
          ...(basicSysReason !== undefined ? { basicSysReason } : {}),
          warnings
        }
      }
    }
    warnings.push(
      `The first emitted label "${firstLabel}" has an invalid 16-bit address (${String(firstAddress)}); no entry address was selected.`
    )
  }

  return {
    ok: true,
    entry: {
      address: null,
      source: 'autostart',
      ...(basicSysReason !== undefined ? { basicSysReason } : {}),
      warnings
    }
  }
}

/** Convert a typed resolver error to the deterministic build Problem shape. */
export function entryResolutionProblem(error: EntryResolutionError): Problem {
  return {
    severity: 'error',
    file: error.file,
    line: 1,
    message: `entry: ${error.message}`
  }
}

/** Convert one resolver warning to the deterministic build Problem shape. */
export function entryWarningProblem(file: string, warning: string): Problem {
  return {
    severity: 'warning',
    file,
    line: 1,
    message: `entry: ${warning}`
  }
}

export function prgUnreadableError(file: string, detail: string): EntryResolutionError {
  return {
    code: 'prg-unreadable',
    message: `could not read the built PRG: ${detail}`,
    file
  }
}

export interface EntryAddressInput {
  resolvedEntry?: ResolvedEntry
  identity?: BuildIdentity
  labels?: Record<string, number>
  entryFile?: string
}

export interface EntryAddressResolution {
  address: number | undefined
  warnings: string[]
}

function sameEntryAddress(identityAddress: number | undefined, resolved: number | null): boolean {
  return (identityAddress ?? null) === resolved
}

/**
 * Shared consumer helper for fresh build metadata, stored identities, labels
 * and entry source. Fresh resolvedEntry wins (works without an artifact store);
 * a stored identity entryAddress is authoritative; only legacy identities
 * without either fall back to main/first-label with an actionable warning.
 */
export function entryAddressForBuild(input: EntryAddressInput): EntryAddressResolution {
  const entryFile = input.entryFile ?? input.identity?.entryFile
  if (entryFile !== undefined && isBasicEntry(entryFile)) {
    return { address: undefined, warnings: [] }
  }

  if (input.resolvedEntry !== undefined) {
    if (
      input.identity !== undefined &&
      !sameEntryAddress(input.identity.entryAddress, input.resolvedEntry.address)
    ) {
      throw new Error(
        `Build entry metadata is inconsistent: BuildIdentity.entryAddress is ${
          input.identity.entryAddress === undefined
            ? 'omitted'
            : formatAddress(input.identity.entryAddress)
        } but resolvedEntry.address is ${
          input.resolvedEntry.address === null
            ? 'omitted'
            : formatAddress(input.resolvedEntry.address)
        }.`
      )
    }
    return {
      address: input.resolvedEntry.address ?? undefined,
      warnings: [...input.resolvedEntry.warnings]
    }
  }

  if (input.identity?.entryAddress !== undefined) {
    return { address: input.identity.entryAddress, warnings: [] }
  }

  const labels = input.labels ?? {}
  let selected: { name: string; address: number; source: 'main' | 'first-label' } | undefined
  if (Object.prototype.hasOwnProperty.call(labels, 'main') && validAddressValue(labels.main)) {
    selected = { name: 'main', address: labels.main, source: 'main' }
  } else {
    const firstName = Object.keys(labels)[0]
    if (firstName !== undefined && validAddressValue(labels[firstName])) {
      selected = {
        name: firstName,
        address: labels[firstName] as number,
        source: 'first-label'
      }
    }
  }
  if (selected === undefined) return { address: undefined, warnings: [] }
  const buildNote =
    input.identity !== undefined
      ? `Legacy build "${input.identity.buildId}" has no recorded entryAddress`
      : 'The stored build has no resolved entry metadata'
  return {
    address: selected.address,
    warnings: [
      `${buildNote}; using the legacy ${selected.source === 'main' ? 'main label' : `first label "${selected.name}"`} at ${formatAddress(selected.address)}. Configure runEntry in commodore-studio.json and rebuild to record the entry address.`
    ]
  }
}

export function entryAddressFromBuildResult(
  result: BuildResult,
  entryFile?: string
): EntryAddressResolution {
  return entryAddressForBuild({
    ...(result.resolvedEntry !== undefined ? { resolvedEntry: result.resolvedEntry } : {}),
    ...(result.artifacts.build !== undefined ? { identity: result.artifacts.build } : {}),
    ...(result.artifacts.labels !== undefined ? { labels: result.artifacts.labels } : {}),
    ...(entryFile !== undefined
      ? { entryFile }
      : result.artifacts.build !== undefined
        ? { entryFile: result.artifacts.build.entryFile }
        : {})
  })
}

/**
 * Resolve an isolated verified target's entry. A fresh resolvedEntry is reused
 * only when its build result is for the same identity; otherwise the stored
 * identity entryAddress (or documented legacy fallback) applies.
 */
export function entryAddressForBuildTarget(
  identity: BuildIdentity,
  labels: Record<string, number>,
  lastBuild?: BuildResult
): EntryAddressResolution {
  const resolvedEntry =
    lastBuild?.ok === true && lastBuild.artifacts.build?.buildId === identity.buildId
      ? lastBuild.resolvedEntry
      : undefined
  return entryAddressForBuild({
    identity,
    labels,
    ...(resolvedEntry !== undefined ? { resolvedEntry } : {})
  })
}
