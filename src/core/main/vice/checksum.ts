// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash } from 'node:crypto'

export type ChecksumAlgorithm = 'fnv1a32' | 'crc32' | 'crc16ccitt' | 'sha256'

export const CHECKSUM_WIDTHS: Readonly<Record<ChecksumAlgorithm, number>> = {
  fnv1a32: 8,
  crc32: 8,
  crc16ccitt: 4,
  sha256: 64
}

const CRC32_POLYNOMIAL = 0xedb88320
const CRC32_TABLE = new Uint32Array(256)
for (let index = 0; index < 256; index += 1) {
  let value = index
  for (let bit = 0; bit < 8; bit += 1) {
    value = (value & 1) !== 0 ? (value >>> 1) ^ CRC32_POLYNOMIAL : value >>> 1
  }
  CRC32_TABLE[index] = value >>> 0
}

function assertAlgorithm(algorithm: ChecksumAlgorithm): void {
  if (!Object.prototype.hasOwnProperty.call(CHECKSUM_WIDTHS, algorithm)) {
    throw new Error(
      `Unsupported checksum algorithm "${String(algorithm)}"; use fnv1a32, crc32, crc16ccitt or sha256.`
    )
  }
}

function describeInput(value: unknown): string {
  if (value === null) return 'null'
  if (value === undefined) return 'undefined'
  if (Array.isArray(value)) return 'Array'
  if (typeof value === 'object') {
    const name = (value as { constructor?: { name?: unknown } }).constructor?.name
    return typeof name === 'string' && name.length > 0 ? name : 'object'
  }
  return typeof value
}

function assertByteInput(bytes: unknown): asserts bytes is Uint8Array {
  if (!(bytes instanceof Uint8Array)) {
    throw new Error(
      `Checksum input must be a Uint8Array or Buffer; received ${describeInput(bytes)}.`
    )
  }
}

function fnv1a32(bytes: Uint8Array): string {
  let hash = 0x811c9dc5
  for (const byte of bytes) {
    hash ^= byte
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

function crc32(bytes: Uint8Array): string {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc = ((crc >>> 8) ^ (CRC32_TABLE[(crc ^ byte) & 0xff] ?? 0)) >>> 0
  }
  return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0')
}

function crc16ccitt(bytes: Uint8Array): string {
  let crc = 0xffff
  for (const byte of bytes) {
    crc ^= byte << 8
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 0x8000) !== 0 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff
    }
  }
  return crc.toString(16).padStart(4, '0')
}

/** Compute a lowercase hex digest for the exact byte sequence supplied. */
export function computeChecksum(bytes: Uint8Array, algorithm: ChecksumAlgorithm): string {
  assertAlgorithm(algorithm)
  assertByteInput(bytes)
  switch (algorithm) {
    case 'fnv1a32':
      return fnv1a32(bytes)
    case 'crc32':
      return crc32(bytes)
    case 'crc16ccitt':
      return crc16ccitt(bytes)
    case 'sha256':
      return createHash('sha256').update(bytes).digest('hex')
  }
}

/** Normalize an expected digest to lowercase hex without an optional 0x prefix. */
export function normalizeDigest(expected: string, algorithm: ChecksumAlgorithm): string {
  assertAlgorithm(algorithm)
  const width = CHECKSUM_WIDTHS[algorithm]
  const raw = typeof expected === 'string' && /^0x/i.test(expected) ? expected.slice(2) : expected
  if (typeof raw !== 'string' || raw.length !== width || !/^[0-9a-f]+$/i.test(raw)) {
    throw new Error(
      `Invalid ${algorithm} digest ${JSON.stringify(String(expected))}; expected exactly ${width} hex characters with an optional 0x prefix.`
    )
  }
  return raw.toLowerCase()
}

/** Validate an inclusive 6502 address range of 1..65536 bytes. */
export function validateAddressRange(address: number, length: number): void {
  if (!Number.isInteger(address) || address < 0 || address > 0xffff) {
    throw new Error(`Invalid memory address ${String(address)}; use an integer from 0 to 65535.`)
  }
  if (!Number.isInteger(length) || length < 1 || length > 0x10000) {
    throw new Error(`Invalid memory length ${String(length)}; use an integer from 1 to 65536.`)
  }
  if (address + length - 1 > 0xffff) {
    throw new Error(
      `Memory range 0x${address.toString(16)} with length ${length} runs past $ffff; shorten it so address + length - 1 <= 65535.`
    )
  }
}
