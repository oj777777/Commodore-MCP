// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'

/**
 * Convert ASCII text to the PETSCII bytes VICE's keyboard feed expects.
 *
 * The 0x72 keyboard-feed command takes PETSCII, where lowercase ASCII letters
 * live in 0x41-0x5A and uppercase ASCII letters in 0xC1-0xDA. Space and newline
 * map to 0x20 and 0x0D. Digits and punctuation are identical in ASCII and
 * PETSCII, so they pass through unchanged.
 *
 * Characters outside 7-bit ASCII cannot be represented and throw instead of
 * silently producing the wrong keystroke.
 */
export function asciiToPetscii(text: string): Buffer {
  const bytes: number[] = []

  for (const character of text) {
    const code = character.codePointAt(0) as number

    if (code >= 0x61 && code <= 0x7a) {
      bytes.push(code - 0x20) // a-z -> 0x41-0x5A
    } else if (code >= 0x41 && code <= 0x5a) {
      bytes.push(code + 0x80) // A-Z -> 0xC1-0xDA
    } else if (code === 0x0a) {
      bytes.push(0x0d)
    } else if (code >= 0x20 && code <= 0x7e) {
      bytes.push(code)
    } else {
      throw new Error(
        `Character ${JSON.stringify(character)} cannot be encoded as PETSCII; ` +
          'use printable ASCII, space or newline.'
      )
    }
  }

  return Buffer.from(bytes)
}
