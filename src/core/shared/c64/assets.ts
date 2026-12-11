// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod'

export { C64_PALETTE } from './palette'
export type { Rgb } from './palette'

export const SPRITE_W = 24
export const SPRITE_H = 21
export type SpriteMode = 'hires' | 'multicolor'

/** A 24x21 sprite. Pixel values are 0 (transparent) or 1..3 (sprite colours). */
export interface SpriteAsset {
  version: 1
  mode: SpriteMode
  /** SPRITE_W * SPRITE_H pixels, row-major, values 0..3. */
  pixels: number[]
  /** Sprite colour, or multicolour 11. */
  color: number
  /** Multicolour 01. */
  mc1: number
  /** Multicolour 10. */
  mc2: number
  name?: string
}

/** A 256-character set; eight bytes per glyph. */
export interface CharsetAsset {
  version: 1
  mode: 'hires' | 'multicolor'
  /** 256 * 8 bytes, glyph by glyph. */
  bytes: number[]
  name?: string
}

/** A 40x25 screen with one screen code and one colour index per cell. */
export interface CharMapAsset {
  version: 1
  width: 40
  height: 25
  /** 1000 screen codes. */
  screen: number[]
  /** 1000 colour indices, 0..15. */
  color: number[]
  /** Global background colour index, 0..15. */
  background: number
}

export class AssetError extends Error {
  readonly code: 'INVALID' | 'UNSUPPORTED_VERSION'

  constructor(code: 'INVALID' | 'UNSUPPORTED_VERSION', message: string) {
    super(message)
    this.name = 'AssetError'
    this.code = code
  }
}

const pixelSchema = z.number().int().min(0).max(3)
const colourSchema = z.number().int().min(0).max(15)
const byteSchema = z.number().int().min(0).max(255)

export const spriteAssetSchema = z.object({
  version: z.literal(1),
  mode: z.enum(['hires', 'multicolor']),
  pixels: z.array(pixelSchema).length(SPRITE_W * SPRITE_H),
  color: colourSchema,
  mc1: colourSchema,
  mc2: colourSchema,
  name: z.string().optional()
})

export const charsetAssetSchema = z.object({
  version: z.literal(1),
  mode: z.enum(['hires', 'multicolor']),
  bytes: z.array(byteSchema).length(256 * 8),
  name: z.string().optional()
})

export const charMapAssetSchema = z.object({
  version: z.literal(1),
  width: z.literal(40),
  height: z.literal(25),
  screen: z.array(byteSchema).length(40 * 25),
  color: z.array(colourSchema).length(40 * 25),
  background: colourSchema
})

type AssetKind = 'sprite' | 'charset' | 'char-map'

function describeIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const field = issue.path.length > 0 ? issue.path.join('.') : 'asset'
      return `${field}: ${issue.message}`
    })
    .join('; ')
}

function checkVersion(value: unknown, kind: AssetKind): void {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return
  const version = (value as { version?: unknown }).version
  if (typeof version === 'number' && version !== 1) {
    throw new AssetError(
      'UNSUPPORTED_VERSION',
      `Unsupported ${kind} asset version ${version}; expected version 1.`
    )
  }
}

function parseJson(text: string, kind: AssetKind): unknown {
  try {
    return JSON.parse(text)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new AssetError('INVALID', `Invalid ${kind} asset: invalid JSON (${reason}).`)
  }
}

function validate<T>(schema: z.ZodType<T>, value: unknown, kind: AssetKind): T {
  checkVersion(value, kind)
  const result = schema.safeParse(value)
  if (!result.success) {
    throw new AssetError('INVALID', `Invalid ${kind} asset: ${describeIssues(result.error)}`)
  }
  return result.data
}

function parseAsset<T>(schema: z.ZodType<T>, text: string, kind: AssetKind): T {
  return validate(schema, parseJson(text, kind), kind)
}

function serializeAsset<T>(schema: z.ZodType<T>, value: unknown, kind: AssetKind): string {
  return JSON.stringify(validate(schema, value, kind), null, 2)
}

export function parseSpriteAsset(text: string): SpriteAsset {
  return parseAsset(spriteAssetSchema, text, 'sprite')
}

export function serializeSpriteAsset(asset: SpriteAsset): string {
  return serializeAsset(spriteAssetSchema, asset, 'sprite')
}

export function parseCharsetAsset(text: string): CharsetAsset {
  return parseAsset(charsetAssetSchema, text, 'charset')
}

export function serializeCharsetAsset(asset: CharsetAsset): string {
  return serializeAsset(charsetAssetSchema, asset, 'charset')
}

export function parseCharMapAsset(text: string): CharMapAsset {
  return parseAsset(charMapAssetSchema, text, 'char-map')
}

export function serializeCharMapAsset(asset: CharMapAsset): string {
  return serializeAsset(charMapAssetSchema, asset, 'char-map')
}

/**
 * Encode a sprite to the standard 64-byte `.spr` layout: 63 data bytes
 * followed by the sprite colour.
 *
 * Hires: one bit per pixel, three bytes per row, MSB first.
 * Multicolour: 12 double-wide pixels per row, each pair encoded as a 2-bit
 * value from the pair's left pixel, four pairs per byte, high bits first.
 */
export function spriteToBytes(asset: SpriteAsset): number[] {
  const sprite = validate(spriteAssetSchema, asset, 'sprite')
  const bytes: number[] = []

  for (let y = 0; y < SPRITE_H; y++) {
    const row = y * SPRITE_W
    for (let column = 0; column < 3; column++) {
      let byte = 0
      if (sprite.mode === 'hires') {
        for (let bit = 0; bit < 8; bit++) {
          if (sprite.pixels[row + column * 8 + bit] > 0) {
            byte |= 0x80 >> bit
          }
        }
      } else {
        for (let pair = 0; pair < 4; pair++) {
          const value = sprite.pixels[row + (column * 4 + pair) * 2]
          byte |= (value & 0x03) << (6 - pair * 2)
        }
      }
      bytes.push(byte)
    }
  }

  bytes.push(sprite.color & 0x0f)
  return bytes
}

function formatBytes(comment: string, label: string, bytes: number[]): string {
  const lines = [comment, `${label}:`]
  for (let index = 0; index < bytes.length; index += 8) {
    const chunk = bytes.slice(index, index + 8)
    lines.push(`.byte ${chunk.map((byte) => `$${byte.toString(16).padStart(2, '0')}`).join(',')}`)
  }
  return `${lines.join('\n')}\n`
}

export function spriteToAsm(asset: SpriteAsset, label = 'sprite_data'): string {
  const sprite = validate(spriteAssetSchema, asset, 'sprite')
  const bytes = spriteToBytes(sprite)
  return formatBytes(
    `; C64 sprite data (${sprite.mode}, color ${sprite.color}, ${bytes.length} bytes)`,
    label,
    bytes
  )
}

export function charsetToBytes(asset: CharsetAsset): number[] {
  const charset = validate(charsetAssetSchema, asset, 'charset')
  return [...charset.bytes]
}

export function charsetToAsm(asset: CharsetAsset, label = 'charset'): string {
  const charset = validate(charsetAssetSchema, asset, 'charset')
  return formatBytes(
    `; C64 charset data (${charset.mode}, ${charset.bytes.length} bytes)`,
    label,
    charset.bytes
  )
}

export function charMapToBytes(asset: CharMapAsset): { screen: number[]; color: number[] } {
  const map = validate(charMapAssetSchema, asset, 'char-map')
  return { screen: [...map.screen], color: [...map.color] }
}

export function charMapToAsm(asset: CharMapAsset, label?: string): string {
  const map = validate(charMapAssetSchema, asset, 'char-map')
  const screenLabel = label ?? 'screen_data'
  const colorLabel = label ? `${label}_color` : 'color_data'
  return (
    formatBytes(
      `; C64 char-map screen data (${map.screen.length} bytes)`,
      screenLabel,
      map.screen
    ) + formatBytes(`; C64 char-map color data (${map.color.length} bytes)`, colorLabel, map.color)
  )
}
