// SPDX-License-Identifier: GPL-3.0-or-later
import type { MachineId } from '../../shared/types'
import {
  CHECKSUM_WIDTHS,
  computeChecksum,
  normalizeDigest,
  validateAddressRange,
  type ChecksumAlgorithm
} from './checksum'
import {
  hashMemoryRange,
  readMemoryRangeWithSpace,
  resolveMemorySpace,
  resolveMemorySpaceSelector,
  type MemorySpaceReader,
  type MemorySpaceSelector,
  type ResolvedMemorySpace
} from './memorySpaces'

const MAX_INCLUDE_HEX_BYTES = 4096
const DEFAULT_MAX_MISMATCHES = 64
const MIN_MAX_MISMATCHES = 1
const MAX_MAX_MISMATCHES = 256
const CHECKSUM_FIELDS = new Set([
  'address',
  'length',
  'algorithm',
  'bank',
  'io',
  'colorRam',
  'includeHex',
  'expected',
  'compare'
])
const COMPARE_FIELDS = new Set(['a', 'b', 'maxMismatches', 'includeValues'])
const COMPARE_SIDE_FIELDS = new Set(['address', 'length', 'bank', 'io', 'colorRam'])

export interface MemoryChecksumRequest {
  address: number
  length: number
  algorithm?: ChecksumAlgorithm
  bank?: string
  io?: true
  colorRam?: true
  includeHex?: boolean
  expected?: string
  compare?: 'eq' | 'ne'
}

export interface MemoryChecksumResult {
  address: number
  end: number
  length: number
  algorithm: ChecksumAlgorithm
  digest: string
  bytesRead: number
  space: string
  bank: string
  io: boolean
  colorRam: boolean
  normalized: 'low-nibble' | null
  hex?: string
  expected?: string
  compare?: 'eq' | 'ne'
  matches?: boolean
}

export interface MemoryCompareSide {
  address: number
  length: number
  bank?: string
  io?: true
  colorRam?: true
}

export interface MemoryCompareRequest {
  a: MemoryCompareSide
  b: MemoryCompareSide
  maxMismatches?: number
  includeValues?: boolean
}

export interface MemoryCompareMismatch {
  offset: number
  addressA: number
  addressB: number
  a?: number
  b?: number
}

export interface MemoryCompareSideResult {
  address: number
  endAddressInclusive: number
  length: number
  space: string
  bank: string
  io: boolean
  colorRam: boolean
}

export interface MemoryCompareResult {
  identical: boolean
  lengthA: number
  lengthB: number
  comparedBytes: number
  lengthEqual: boolean
  lengthMismatch: boolean
  mismatchCount: number
  firstMismatch: MemoryCompareMismatch | null
  mismatches: MemoryCompareMismatch[]
  mismatchesTruncated: boolean
  maxMismatches: number
  includeValues: boolean
  a: MemoryCompareSideResult
  b: MemoryCompareSideResult
}

export interface ValidatedMemoryChecksumRequest {
  address: number
  length: number
  algorithm: ChecksumAlgorithm
  selector: MemorySpaceSelector
  includeHex: boolean
  expected?: string
  compare: 'eq' | 'ne'
  hasExpected: boolean
}

export interface ValidatedMemoryCompareSide {
  address: number
  length: number
  selector: MemorySpaceSelector
}

export interface ValidatedMemoryCompareRequest {
  a: ValidatedMemoryCompareSide
  b: ValidatedMemoryCompareSide
  maxMismatches: number
  includeValues: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function rejectUnknownFields(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
  allowedList: string
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      throw new Error(`${label} has unknown field ${JSON.stringify(key)}; use ${allowedList}.`)
    }
  }
}

function selectorFrom(record: Record<string, unknown>): MemorySpaceSelector {
  return {
    ...(record.bank !== undefined ? { bank: record.bank as string } : {}),
    ...(record.io !== undefined ? { io: record.io as true } : {}),
    ...(record.colorRam !== undefined ? { colorRam: record.colorRam as true } : {})
  }
}

function validateChecksumRequestShape(request: unknown): ValidatedMemoryChecksumRequest {
  if (!isRecord(request)) {
    throw new Error('Memory checksum request must be an object with address and length.')
  }
  rejectUnknownFields(
    request,
    CHECKSUM_FIELDS,
    'Memory checksum request',
    'address, length, algorithm, bank, io, colorRam, includeHex, expected or compare'
  )
  const address = request.address as number
  const length = request.length as number
  validateAddressRange(address, length)

  let algorithm: ChecksumAlgorithm = 'fnv1a32'
  if (request.algorithm !== undefined) {
    if (
      typeof request.algorithm !== 'string' ||
      !Object.prototype.hasOwnProperty.call(CHECKSUM_WIDTHS, request.algorithm)
    ) {
      throw new Error(
        `Unsupported checksum algorithm ${JSON.stringify(String(request.algorithm))}; use fnv1a32, crc32, crc16ccitt or sha256.`
      )
    }
    algorithm = request.algorithm as ChecksumAlgorithm
  }

  const selector = selectorFrom(request)
  resolveMemorySpaceSelector(selector, 'c64', address, length)

  let includeHex = false
  if (request.includeHex !== undefined) {
    if (typeof request.includeHex !== 'boolean') {
      throw new Error('includeHex must be a boolean.')
    }
    includeHex = request.includeHex
  }
  if (includeHex && length > MAX_INCLUDE_HEX_BYTES) {
    throw new Error(
      `includeHex is allowed only when length is at most ${MAX_INCLUDE_HEX_BYTES} bytes; received length ${length}.`
    )
  }

  let expected: string | undefined
  if (request.expected !== undefined) {
    expected = normalizeDigest(request.expected as string, algorithm)
  }

  let compare: 'eq' | 'ne' = 'eq'
  if (request.compare !== undefined) {
    if (request.compare !== 'eq' && request.compare !== 'ne') {
      throw new Error('compare must be eq or ne.')
    }
    if (expected === undefined) {
      throw new Error('compare requires expected; omit compare or supply an expected digest.')
    }
    compare = request.compare
  }

  return {
    address,
    length,
    algorithm,
    selector,
    includeHex,
    ...(expected !== undefined ? { expected } : {}),
    compare,
    hasExpected: expected !== undefined
  }
}

/**
 * Validate every checksum request field, selector, color bound and machine rule
 * without touching a VICE reader.
 */
export function validateMemoryChecksumRequest(
  request: unknown,
  machine: MachineId
): ValidatedMemoryChecksumRequest {
  const validated = validateChecksumRequestShape(request)
  resolveMemorySpaceSelector(validated.selector, machine, validated.address, validated.length)
  return validated
}

function validateCompareSide(
  raw: unknown,
  label: string,
  machine: MachineId
): ValidatedMemoryCompareSide {
  if (!isRecord(raw)) {
    throw new Error(
      `${label} must be an object with address, length and optional bank, io or colorRam.`
    )
  }
  rejectUnknownFields(raw, COMPARE_SIDE_FIELDS, label, 'address, length, bank, io or colorRam')
  const address = raw.address as number
  const length = raw.length as number
  validateAddressRange(address, length)
  const selector = selectorFrom(raw)
  resolveMemorySpaceSelector(selector, machine, address, length)
  return { address, length, selector }
}

/**
 * Validate every compare side, selector, color bound, overflow and limit
 * without touching a VICE reader.
 */
export function validateMemoryCompareRequest(
  request: unknown,
  machine: MachineId
): ValidatedMemoryCompareRequest {
  if (!isRecord(request)) {
    throw new Error('Memory compare request must be an object with a and b ranges.')
  }
  rejectUnknownFields(
    request,
    COMPARE_FIELDS,
    'Memory compare request',
    'a, b, maxMismatches or includeValues'
  )

  let maxMismatches = DEFAULT_MAX_MISMATCHES
  if (request.maxMismatches !== undefined) {
    if (
      typeof request.maxMismatches !== 'number' ||
      !Number.isInteger(request.maxMismatches) ||
      request.maxMismatches < MIN_MAX_MISMATCHES ||
      request.maxMismatches > MAX_MAX_MISMATCHES
    ) {
      throw new Error(
        `maxMismatches must be an integer from ${MIN_MAX_MISMATCHES} to ${MAX_MAX_MISMATCHES}.`
      )
    }
    maxMismatches = request.maxMismatches
  }

  let includeValues = true
  if (request.includeValues !== undefined) {
    if (typeof request.includeValues !== 'boolean') {
      throw new Error('includeValues must be a boolean.')
    }
    includeValues = request.includeValues
  }

  return {
    a: validateCompareSide(request.a, 'Compare side a', machine),
    b: validateCompareSide(request.b, 'Compare side b', machine),
    maxMismatches,
    includeValues
  }
}

function compareSideResult(
  address: number,
  length: number,
  space: ResolvedMemorySpace
): MemoryCompareSideResult {
  return {
    address,
    endAddressInclusive: address + length - 1,
    length,
    space: space.space,
    bank: space.bank,
    io: space.io,
    colorRam: space.colorRam
  }
}

/**
 * Hash one inclusive memory range using the shared space reader. The caller
 * owns withResume; this helper never resumes or touches artifacts.
 */
export async function memoryChecksum(
  reader: MemorySpaceReader,
  request: MemoryChecksumRequest,
  machine: MachineId
): Promise<MemoryChecksumResult> {
  const validated = validateMemoryChecksumRequest(request, machine)
  let digest: string
  let space: ResolvedMemorySpace
  let bytesRead: number
  let end: number
  let hex: string | undefined

  if (validated.includeHex) {
    const range = await readMemoryRangeWithSpace(
      reader,
      validated.address,
      validated.length,
      validated.selector,
      machine
    )
    digest = computeChecksum(range.bytes, validated.algorithm)
    space = range.space
    bytesRead = range.bytesRead
    end = range.end
    hex = range.bytes.toString('hex')
  } else {
    const hashed = await hashMemoryRange(
      reader,
      validated.address,
      validated.length,
      validated.algorithm,
      validated.selector,
      machine
    )
    digest = hashed.digest
    space = hashed.space
    bytesRead = hashed.bytesRead
    end = hashed.end
  }

  const result: MemoryChecksumResult = {
    address: validated.address,
    end,
    length: validated.length,
    algorithm: validated.algorithm,
    digest,
    bytesRead,
    space: space.space,
    bank: space.bank,
    io: space.io,
    colorRam: space.colorRam,
    normalized: space.normalized
  }
  if (hex !== undefined) result.hex = hex
  if (validated.hasExpected && validated.expected !== undefined) {
    result.expected = validated.expected
    result.compare = validated.compare
    result.matches =
      validated.compare === 'eq' ? digest === validated.expected : digest !== validated.expected
  }
  return result
}

/**
 * Compare two inclusive memory ranges in ascending offset order. Both sides
 * and their spaces are resolved before any bytes are read; every compared byte
 * is counted even when the mismatch list is truncated. The caller owns
 * withResume; this helper never resumes or touches artifacts.
 */
export async function memoryCompare(
  reader: MemorySpaceReader,
  request: MemoryCompareRequest,
  machine: MachineId
): Promise<MemoryCompareResult> {
  const validated = validateMemoryCompareRequest(request, machine)
  const resolvedA = await resolveMemorySpace(
    reader,
    validated.a.selector,
    machine,
    validated.a.address,
    validated.a.length
  )
  const resolvedB = await resolveMemorySpace(
    reader,
    validated.b.selector,
    machine,
    validated.b.address,
    validated.b.length
  )

  const rangeA = await readMemoryRangeWithSpace(
    reader,
    validated.a.address,
    validated.a.length,
    validated.a.selector,
    machine
  )
  const rangeB = await readMemoryRangeWithSpace(
    reader,
    validated.b.address,
    validated.b.length,
    validated.b.selector,
    machine
  )
  const aBytes = rangeA.bytes
  const bBytes = rangeB.bytes
  const comparedBytes = Math.min(validated.a.length, validated.b.length)
  const mismatches: MemoryCompareMismatch[] = []
  let mismatchCount = 0
  let firstMismatch: MemoryCompareMismatch | null = null

  for (let offset = 0; offset < comparedBytes; offset += 1) {
    const aValue = aBytes[offset] ?? 0
    const bValue = bBytes[offset] ?? 0
    if (aValue === bValue) continue
    mismatchCount += 1
    if (mismatches.length < validated.maxMismatches) {
      const entry: MemoryCompareMismatch = {
        offset,
        addressA: validated.a.address + offset,
        addressB: validated.b.address + offset,
        ...(validated.includeValues ? { a: aValue, b: bValue } : {})
      }
      if (firstMismatch === null) firstMismatch = entry
      mismatches.push(entry)
    }
  }

  const lengthMismatch = validated.a.length !== validated.b.length
  const lengthEqual = !lengthMismatch
  const identical = lengthEqual && mismatchCount === 0
  return {
    identical,
    lengthA: validated.a.length,
    lengthB: validated.b.length,
    comparedBytes,
    lengthEqual,
    lengthMismatch,
    mismatchCount,
    firstMismatch: mismatchCount === 0 ? null : firstMismatch,
    mismatches,
    mismatchesTruncated: mismatchCount > mismatches.length,
    maxMismatches: validated.maxMismatches,
    includeValues: validated.includeValues,
    a: compareSideResult(validated.a.address, validated.a.length, resolvedA),
    b: compareSideResult(validated.b.address, validated.b.length, resolvedB)
  }
}
