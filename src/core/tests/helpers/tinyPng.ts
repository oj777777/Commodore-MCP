// SPDX-License-Identifier: GPL-3.0-or-later
// Validated T0 fixture shared by replay tests (from evidence/fixtures/tinyPng.ts).
import { Buffer } from 'node:buffer'

export const TINY_PNG_WIDTH = 4
export const TINY_PNG_HEIGHT = 4
export const TINY_PNG_BYTES = 83
export const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAGklEQVR4AWNkYGD4z4AEmBjQABMDGmBiQAMAQRQBB4xFJUEAAAAASUVORK5CYII='
export const TINY_PNG_SHA256 =
  '1693c2226d79867ebb742ffdf31e5caee768e3efe73df76b01901baeac8056bc'

export const TINY_PNG_ALT_WIDTH = 4
export const TINY_PNG_ALT_HEIGHT = 4
export const TINY_PNG_ALT_BYTES = 82
export const TINY_PNG_ALT_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAGUlEQVR4AWP8DwQMSICJAQ0wMaABJgY0AAAGXQQEOHaWpAAAAABJRU5ErkJggg=='
export const TINY_PNG_ALT_SHA256 =
  '09adbb93ce39e64fdb6a99bc1108783ad784134ed4d6e06a6f61273266aecdf6'

/** Fresh 4x4 opaque black PNG bytes (83 bytes). */
export function tinyPng(): Buffer {
  return Buffer.from(TINY_PNG_BASE64, 'base64')
}

/** Fresh 4x4 opaque white PNG bytes (82 bytes), for mismatch cases. */
export function tinyPngAlt(): Buffer {
  return Buffer.from(TINY_PNG_ALT_BASE64, 'base64')
}

export function tinyPngDataUrl(bytes: Buffer = tinyPng()): string {
  return `data:image/png;base64,${bytes.toString('base64')}`
}
