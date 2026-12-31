// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import type { MachineId } from '../../shared/types'
import {
  CHECKSUM_WIDTHS,
  computeChecksum,
  validateAddressRange,
  type ChecksumAlgorithm
} from './checksum'

const MAX_READ_CHUNK_BYTES = 4096
const COLOR_RAM_START = 0xd800
const COLOR_RAM_END = 0xdbff

export type MemorySpace = 'default' | 'ram' | 'io' | 'color' | string

export interface MemorySpaceSelector {
  bank?: string
  io?: true
  colorRam?: true
}

export interface ResolvedMemorySpace {
  space: MemorySpace
  bank: string
  normalized: 'low-nibble' | null
  io: boolean
  colorRam: boolean
}

export interface MemorySpaceReader {
  banksAvailable(): Promise<Array<{ id: number; name: string }>>
  readMemoryBank(bank: string, start: number, end: number): Promise<Buffer>
  readMemory(start: number, end: number, io?: boolean): Promise<number[]>
}

function formatAddress(address: number): string {
  return `$${address.toString(16).padStart(4, '0')}`
}

function formatRange(start: number, end: number): string {
  return start === end ? formatAddress(start) : `${formatAddress(start)}-${formatAddress(end)}`
}

function formatRegisterLabel(address: number, length: number): string {
  if (length === 1) return `register ${formatAddress(address)}`
  return `register range ${formatRange(address, address + length - 1)}`
}

function quoteBankName(name: string): string {
  const quoted = JSON.stringify(name)
  return quoted === undefined ? '"unknown"' : quoted
}

function formatExternalBankName(name: string): string {
  return /^[A-Za-z0-9_.-]+$/.test(name) ? name : quoteBankName(name)
}

function formatBankNames(names: readonly string[]): string {
  return names.length === 0 ? 'none' : names.map(formatExternalBankName).join(', ')
}

function hasUnsafeBankCharacters(bank: string): boolean {
  for (let index = 0; index < bank.length; index += 1) {
    const code = bank.charCodeAt(index)
    if (code <= 0x1f || code === 0x7f) return true
    const character = bank[index]
    if (character === '/' || character === '\\') return true
  }
  return false
}

/**
 * Validate selector syntax, conflicts and the color RAM bounds without touching
 * a VICE session or reader. At most one of bank/io/colorRam may be set.
 */
export function resolveMemorySpaceSelector(
  selector: MemorySpaceSelector,
  machine: MachineId,
  address: number,
  length: number
): {
  space: MemorySpace
  normalized: 'low-nibble' | null
  io: boolean
  colorRam: boolean
} {
  if (typeof selector !== 'object' || selector === null || Array.isArray(selector)) {
    throw new Error(
      'Memory space selector must be an object with optional bank, io or colorRam fields.'
    )
  }
  const { bank } = selector
  if (bank !== undefined) {
    if (typeof bank !== 'string' || bank.trim().length === 0) {
      throw new Error('Memory space bank must be a non-empty VICE bank name.')
    }
    if (hasUnsafeBankCharacters(bank)) {
      throw new Error(
        `Memory space bank ${quoteBankName(bank)} must be a single-line VICE bank name without control characters or path separators.`
      )
    }
  }
  if (selector.io !== undefined && selector.io !== true) {
    throw new Error(
      'Memory space selector io must be true when set; omit it to keep the default space.'
    )
  }
  if (selector.colorRam !== undefined && selector.colorRam !== true) {
    throw new Error(
      'Memory space selector colorRam must be true when set; omit it to keep the default space.'
    )
  }

  const hasBank = bank !== undefined
  const hasIo = selector.io === true
  const hasColorRam = selector.colorRam === true
  if (Number(hasBank) + Number(hasIo) + Number(hasColorRam) > 1) {
    throw new Error('Choose at most one memory space selector: bank, io or colorRam.')
  }

  validateAddressRange(address, length)
  const end = address + length - 1

  if (hasColorRam) {
    if (machine !== 'c64' && machine !== 'c128') {
      throw new Error(
        `The colorRam space is available only on C64 and C128 machines; received "${machine}".`
      )
    }
    if (address < COLOR_RAM_START || end > COLOR_RAM_END) {
      throw new Error(
        `The colorRam space covers only $d800-$dbff; requested range ${formatRange(address, end)} is outside it.`
      )
    }
    return { space: 'color', normalized: 'low-nibble', io: false, colorRam: true }
  }
  if (hasIo) {
    return { space: 'io', normalized: null, io: true, colorRam: false }
  }
  if (hasBank) {
    return { space: bank as string, normalized: null, io: false, colorRam: false }
  }
  return { space: 'default', normalized: null, io: false, colorRam: false }
}

/**
 * Resolve and validate a space against the reader's actual VICE bank list.
 * Named and default selections query banksAvailable(); unknown names error with
 * the actual available bank names before any memory read.
 */
export async function resolveMemorySpace(
  reader: MemorySpaceReader,
  selector: MemorySpaceSelector,
  machine: MachineId,
  address: number,
  length: number
): Promise<ResolvedMemorySpace> {
  const local = resolveMemorySpaceSelector(selector, machine, address, length)
  const banks = await reader.banksAvailable()
  const names = banks.map((entry) => entry.name)
  const requestedBank = local.colorRam || local.space === 'default' ? 'default' : local.space
  const match = banks.find((entry) => entry.name === requestedBank)
  if (!match) {
    if (local.io) {
      throw new Error(
        `I/O read of ${formatRegisterLabel(address, length)} is unavailable because VICE did not report an "io" memory bank; available banks: ${formatBankNames(names)}.`
      )
    }
    throw new Error(
      `VICE did not report a ${quoteBankName(requestedBank)} memory bank; available banks: ${formatBankNames(names)}.`
    )
  }
  return { ...local, bank: match.name }
}

/** Keep only the low nibble of a color RAM byte. */
export function normalizeColorByte(value: number): number {
  return value & 0x0f
}

const IO_CAPABILITY_ERROR =
  /^This VICE machine does not expose an "io" memory bank(?:, so hardware registers cannot be read)?\.$/

function isIoCapabilityError(error: unknown): boolean {
  return error instanceof Error && IO_CAPABILITY_ERROR.test(error.message)
}

async function readBankChunk(
  reader: MemorySpaceReader,
  bank: string,
  start: number,
  end: number,
  expected: number
): Promise<Buffer> {
  const chunk = await reader.readMemoryBank(bank, start, end)
  if (chunk.length !== expected) {
    throw new Error(
      `VICE returned ${chunk.length} bytes for ${formatRange(start, end)}; expected ${expected}.`
    )
  }
  return chunk
}

async function readIoChunk(
  reader: MemorySpaceReader,
  start: number,
  end: number,
  expected: number
): Promise<Buffer> {
  let values: number[]
  try {
    values = await reader.readMemory(start, end, true)
  } catch (error) {
    if (isIoCapabilityError(error)) {
      throw new Error(
        `I/O read of ${formatRegisterLabel(start, expected)} is unavailable because this VICE build does not provide a side-effect-free latch read; use the ram bank for underlying memory (the default bank can return the I/O view or latches).`,
        { cause: error }
      )
    }
    throw error
  }
  if (!Array.isArray(values) || values.length !== expected) {
    const actual = Array.isArray(values) ? values.length : 0
    throw new Error(
      `VICE returned ${actual} I/O bytes for ${formatRange(start, end)}; expected ${expected}.`
    )
  }
  const bytes = Buffer.alloc(expected)
  for (let index = 0; index < expected; index += 1) {
    const value = values[index]
    if (!Number.isInteger(value) || value < 0 || value > 255) {
      throw new Error(
        `VICE returned invalid I/O byte data for ${formatRange(start, end)}; expected ${expected} values in 0-255.`
      )
    }
    bytes[index] = value as number
  }
  return bytes
}

/**
 * Read an inclusive address range in at most 4096-byte chunks. The helper does
 * not own withResume; MCP callers wrap the whole call once.
 */
export async function readMemoryRangeWithSpace(
  session: MemorySpaceReader,
  address: number,
  length: number,
  selector: MemorySpaceSelector,
  machine: MachineId
): Promise<{ bytes: Buffer; space: ResolvedMemorySpace; bytesRead: number; end: number }> {
  const space = await resolveMemorySpace(session, selector, machine, address, length)
  const end = address + length - 1
  const chunks: Buffer[] = []
  for (let start = address; start <= end; start += MAX_READ_CHUNK_BYTES) {
    const chunkEnd = Math.min(end, start + MAX_READ_CHUNK_BYTES - 1)
    const expected = chunkEnd - start + 1
    let chunk: Buffer
    if (space.space === 'io' && space.io) {
      chunk = await readIoChunk(session, start, chunkEnd, expected)
    } else {
      chunk = await readBankChunk(session, space.bank, start, chunkEnd, expected)
      if (space.normalized === 'low-nibble') {
        const normalized = Buffer.alloc(expected)
        for (let index = 0; index < expected; index += 1) {
          normalized[index] = normalizeColorByte(chunk[index] ?? 0)
        }
        chunk = normalized
      }
    }
    chunks.push(chunk)
  }
  const bytes = Buffer.concat(chunks, length)
  return { bytes, space, bytesRead: bytes.length, end }
}

/**
 * Read and hash an inclusive address range. Any read failure rejects the whole
 * operation without returning a digest computed from partial bytes.
 */
export async function hashMemoryRange(
  session: MemorySpaceReader,
  address: number,
  length: number,
  algorithm: ChecksumAlgorithm,
  selector: MemorySpaceSelector,
  machine: MachineId
): Promise<{ digest: string; bytesRead: number; end: number; space: ResolvedMemorySpace }> {
  if (!Object.prototype.hasOwnProperty.call(CHECKSUM_WIDTHS, algorithm)) {
    throw new Error(
      `Unsupported checksum algorithm "${String(algorithm)}"; use fnv1a32, crc32, crc16ccitt or sha256.`
    )
  }
  const { bytes, space, bytesRead, end } = await readMemoryRangeWithSpace(
    session,
    address,
    length,
    selector,
    machine
  )
  return { digest: computeChecksum(bytes, algorithm), bytesRead, end, space }
}
