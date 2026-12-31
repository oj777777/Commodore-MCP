// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'

/** One expected value at an address, optionally masked and inverted. */
export interface MemoryAssertion {
  address: number
  expected: number | number[]
  mask?: number
  compare?: 'eq' | 'ne'
}

/** The outcome of one assertion, with the raw bytes as `$xx` hex. */
export interface AssertionResult {
  address: number
  expected: string
  actual: string
  pass: boolean
  offset?: number
}

/** An assertion list is capped so one call cannot monopolise the monitor. */
const ASSERTION_LIMIT = 64

/** A sequence can never exceed the memory-read limit. */
const SEQUENCE_LIMIT = 4096

const BYTE_MAX = 0xff
const WORD_MAX = 0xffff
const ADDRESS_MAX = 0xffff
const DEFAULT_MASK = 0xff

export interface NormalisedAssertion {
  address: number
  expected: number[]
  mask: number
  compare: 'eq' | 'ne'
}

/** Format one byte as `$xx` (lower-case, two digits). */
function formatByte(value: number): string {
  return `$${value.toString(16).padStart(2, '0')}`
}

/** Format compared bytes as space-separated `$xx` values. */
function formatBytes(values: readonly number[]): string {
  return values.map(formatByte).join(' ')
}

function isIntegerInRange(value: number, min: number, max: number): boolean {
  return Number.isInteger(value) && value >= min && value <= max
}

/** Resolve the number of raw bytes a memory assertion expected value covers. */
export function memoryAssertionLength(expected: number | readonly number[]): number {
  if (Array.isArray(expected)) return expected.length
  return typeof expected === 'number' && expected > BYTE_MAX ? 2 : 1
}

/**
 * Validate one assertion and normalise its expected value to a byte sequence.
 * Numeric values 0..255 are one byte; 256..65535 are little-endian two-byte
 * words. Every failure is one actionable English sentence so the MCP client
 * can show it to the user unchanged.
 */
export function normalizeMemoryAssertion(
  assertion: MemoryAssertion,
  label = 'Assertion'
): NormalisedAssertion {
  if (!isIntegerInRange(assertion.address, 0, ADDRESS_MAX)) {
    throw new Error(`${label} has an invalid address; use an integer from 0 to 65535.`)
  }

  const rawExpected = assertion.expected
  const sequence = Array.isArray(rawExpected)
  let expected: number[]
  let word = false
  if (sequence) {
    const values = rawExpected
    if (values.length < 1 || values.length > SEQUENCE_LIMIT) {
      throw new Error(`${label} expected sequence must contain 1 to ${SEQUENCE_LIMIT} bytes.`)
    }
    for (const byte of values) {
      if (!isIntegerInRange(byte, 0, BYTE_MAX)) {
        throw new Error(`${label} expected bytes must be integers from 0 to 255.`)
      }
    }
    expected = [...values]
  } else {
    if (!isIntegerInRange(rawExpected, 0, WORD_MAX)) {
      throw new Error(`${label} expected value must be an integer from 0 to 65535.`)
    }
    if (rawExpected > BYTE_MAX) {
      word = true
      expected = [rawExpected & BYTE_MAX, (rawExpected >> 8) & BYTE_MAX]
    } else {
      expected = [rawExpected]
    }
  }

  const last = assertion.address + expected.length - 1
  if (last > ADDRESS_MAX) {
    throw new Error(
      `${label} at $${assertion.address.toString(16).padStart(4, '0')} with ` +
        `${expected.length} expected byte${expected.length === 1 ? '' : 's'} exceeds $ffff; ` +
        'move the address or shorten the value or sequence.'
    )
  }

  const mask = assertion.mask ?? DEFAULT_MASK
  if (!isIntegerInRange(mask, 0, BYTE_MAX)) {
    throw new Error(`${label} mask must be an integer from 0 to 255.`)
  }
  if (sequence && assertion.mask !== undefined) {
    throw new Error(`${label} cannot use mask with an expected sequence; mask one byte at a time.`)
  }
  if (word && assertion.mask !== undefined) {
    throw new Error(
      `${label} cannot use mask with a two-byte little-endian word; mask a single byte (0-255) only.`
    )
  }

  const compare = assertion.compare ?? 'eq'
  if (compare !== 'eq' && compare !== 'ne') {
    throw new Error(`${label} compare must be eq or ne.`)
  }

  return { address: assertion.address, expected, mask, compare }
}

/**
 * Evaluate assertions sequentially against main RAM. `read` receives an
 * inclusive range and must return at least the requested bytes. A mask affects
 * the comparison only: expected and actual strings always show the raw bytes,
 * while a failing `eq` reports the first differing compared byte offset and a
 * failing `ne` reports offset 0.
 */
export async function evaluateAssertions(
  assertions: MemoryAssertion[],
  read: (start: number, end: number) => Promise<Buffer>
): Promise<AssertionResult[]> {
  if (assertions.length < 1 || assertions.length > ASSERTION_LIMIT) {
    throw new Error(`assert_memory accepts 1 to ${ASSERTION_LIMIT} assertions.`)
  }

  const results: AssertionResult[] = []
  for (const [index, assertion] of assertions.entries()) {
    const { address, expected, mask, compare } = normalizeMemoryAssertion(
      assertion,
      `Assertion ${index + 1}`
    )
    const end = address + expected.length - 1
    const bytes = await read(address, end)
    if (bytes.length < expected.length) {
      throw new Error(
        `Assertion ${index + 1} memory read returned ${bytes.length} byte` +
          `${bytes.length === 1 ? '' : 's'} but ${expected.length} were requested.`
      )
    }

    const actual = Array.from(bytes.subarray(0, expected.length))
    const comparedExpected = expected.map((byte) => byte & mask)
    const comparedActual = actual.map((byte) => byte & mask)

    let pass: boolean
    let offset: number | undefined
    if (compare === 'eq') {
      const mismatch = comparedActual.findIndex(
        (byte, position) => byte !== comparedExpected[position]
      )
      pass = mismatch === -1
      if (!pass) offset = mismatch
    } else {
      pass = comparedActual.some((byte, position) => byte !== comparedExpected[position])
      // All compared bytes match, so the `ne` assertion failed at the start.
      if (!pass) offset = 0
    }

    results.push({
      address,
      expected: formatBytes(expected),
      actual: formatBytes(actual),
      pass,
      ...(offset !== undefined ? { offset } : {})
    })
  }

  return results
}
