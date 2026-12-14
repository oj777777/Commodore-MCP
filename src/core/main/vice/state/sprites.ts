// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { C64_PALETTE } from '../../../shared/c64/palette'
import { encodePng } from '../client'

/** One sprite's 63 data bytes plus the live attributes used to render it. */
export interface SpriteRenderSource {
  data: Buffer
  address: number
  pointer?: number
  color: number
  multicolor: boolean
  expandX: boolean
  expandY: boolean
}

/** Rendering parameters shared by every sprite in one image. */
export interface SpriteRenderConfig {
  scale: number
  multicolorColors: [number, number]
  backgroundColor: number
  columns?: number
  /** VICE bank the data bytes came from; mirrored into the result. */
  bank?: string
}

/** The rendered PNG plus the metadata mirrored from the sources and config. */
export interface SpriteRenderResult {
  png: Buffer
  width: number
  height: number
  addresses: number[]
  pointers: Array<number | null>
  colors: number[]
  multicolorColors: [number, number]
  backgroundColor: number
  bank: string
  blank: boolean
  warnings: string[]
}

const SPRITE_WIDTH = 24
const SPRITE_HEIGHT = 21
const SPRITE_BYTES = 63
const CELL_WIDTH = 48
const CELL_HEIGHT = 42
const MIN_SCALE = 1
const MAX_SCALE = 8
const NO_SOURCES_WARNING = 'No enabled sprites were found.'
const BLANK_WARNING = 'Sprite data is blank.'

/** Encode an indexed canvas with the fixed C64 palette. */
const PALETTE: [number, number, number][] = C64_PALETTE.map(
  ({ r, g, b }): [number, number, number] => [r, g, b]
)

interface LogicalSprite {
  width: number
  height: number
  pixels: number[]
}

function byteAt(data: Buffer, offset: number): number {
  return data[offset] ?? 0
}

function bitAt(data: Buffer, bit: number): number {
  return (byteAt(data, bit >> 3) >> (7 - (bit & 7))) & 1
}

function colourIndex(value: number): number {
  return value & 15
}

function validateScale(scale: number): void {
  if (!Number.isInteger(scale) || scale < MIN_SCALE || scale > MAX_SCALE) {
    throw new Error('scale must be an integer between 1 and 8.')
  }
}

function isBlank(source: SpriteRenderSource): boolean {
  for (let offset = 0; offset < SPRITE_BYTES; offset += 1) {
    if (byteAt(source.data, offset) !== 0) return false
  }
  return true
}

/**
 * Decode one sprite to its logical pixels before expansion and scaling. The
 * buffer holds palette indices, so the transparent background is represented by
 * `backgroundColor` rather than an alpha channel.
 */
function renderLogical(source: SpriteRenderSource, config: SpriteRenderConfig): LogicalSprite {
  const primary = colourIndex(source.color)
  const background = colourIndex(config.backgroundColor)
  const multicolorZero = colourIndex(config.multicolorColors[0])
  const multicolorOne = colourIndex(config.multicolorColors[1])
  const pixels: number[] = []

  for (let row = 0; row < SPRITE_HEIGHT; row += 1) {
    const rowPixels: number[] = []
    if (source.multicolor) {
      for (let pair = 0; pair < 12; pair += 1) {
        const high = bitAt(source.data, row * SPRITE_WIDTH + pair * 2)
        const low = bitAt(source.data, row * SPRITE_WIDTH + pair * 2 + 1)
        const value = (high << 1) | low
        const colour =
          value === 0
            ? background
            : value === 1
              ? multicolorZero
              : value === 2
                ? primary
                : multicolorOne
        // Each multicolour pair covers two logical pixels.
        rowPixels.push(colour, colour)
      }
    } else {
      for (let column = 0; column < SPRITE_WIDTH; column += 1) {
        rowPixels.push(bitAt(source.data, row * SPRITE_WIDTH + column) === 1 ? primary : background)
      }
    }

    if (source.expandX) {
      const expanded: number[] = []
      for (const pixel of rowPixels) expanded.push(pixel, pixel)
      pixels.push(...expanded)
      if (source.expandY) pixels.push(...expanded)
    } else {
      pixels.push(...rowPixels)
      if (source.expandY) pixels.push(...rowPixels)
    }
  }

  return {
    width: SPRITE_WIDTH * (source.expandX ? 2 : 1),
    height: SPRITE_HEIGHT * (source.expandY ? 2 : 1),
    pixels
  }
}

/** Draw a logical sprite at an already scaled origin using nearest-neighbour scaling. */
function drawScaled(
  canvas: Buffer,
  canvasWidth: number,
  sprite: LogicalSprite,
  originX: number,
  originY: number,
  scale: number
): void {
  for (let y = 0; y < sprite.height; y += 1) {
    for (let x = 0; x < sprite.width; x += 1) {
      const colour = sprite.pixels[y * sprite.width + x]
      for (let offsetY = 0; offsetY < scale; offsetY += 1) {
        const start = (originY + y * scale + offsetY) * canvasWidth + originX + x * scale
        canvas.fill(colour, start, start + scale)
      }
    }
  }
}

/**
 * Render one sprite at its natural expanded size, or several sprites as a
 * contact sheet with each sprite centred in a 48x42 cell. An explicit
 * `columns` requests the sheet even for a single sprite. The background fills
 * unused space and transparent sprite pixels.
 */
export function renderSprites(
  sources: SpriteRenderSource[],
  config: SpriteRenderConfig
): SpriteRenderResult {
  validateScale(config.scale)

  const background = colourIndex(config.backgroundColor)
  const anyBlank = sources.some(isBlank)
  const allBlank = sources.length === 0 || sources.every(isBlank)
  const base = {
    addresses: sources.map((source) => source.address),
    pointers: sources.map((source) => source.pointer ?? null),
    colors: sources.map((source) => source.color),
    multicolorColors: config.multicolorColors,
    backgroundColor: background,
    bank: config.bank ?? 'ram',
    blank: allBlank,
    warnings: sources.length === 0 ? [NO_SOURCES_WARNING] : anyBlank ? [BLANK_WARNING] : []
  }

  if (sources.length === 0) {
    return {
      ...base,
      png: encodePng(1, 1, Buffer.from([background]), PALETTE),
      width: 1,
      height: 1
    }
  }

  const scale = config.scale
  const sheet = sources.length > 1 || config.columns !== undefined
  if (!sheet) {
    const sprite = renderLogical(sources[0], config)
    const width = sprite.width * scale
    const height = sprite.height * scale
    const canvas = Buffer.alloc(width * height, background)
    drawScaled(canvas, width, sprite, 0, 0, scale)
    return { ...base, png: encodePng(width, height, canvas, PALETTE), width, height }
  }

  const columns = Math.max(1, Math.floor(config.columns ?? 2))
  const rows = Math.ceil(sources.length / columns)
  const width = columns * CELL_WIDTH * scale
  const height = rows * CELL_HEIGHT * scale
  const canvas = Buffer.alloc(width * height, background)

  sources.forEach((source, index) => {
    const sprite = renderLogical(source, config)
    const cellColumn = index % columns
    const cellRow = Math.floor(index / columns)
    const offsetX = Math.floor((CELL_WIDTH * scale - sprite.width * scale) / 2)
    const offsetY = Math.floor((CELL_HEIGHT * scale - sprite.height * scale) / 2)
    drawScaled(
      canvas,
      width,
      sprite,
      cellColumn * CELL_WIDTH * scale + offsetX,
      cellRow * CELL_HEIGHT * scale + offsetY,
      scale
    )
  })

  return { ...base, png: encodePng(width, height, canvas, PALETTE), width, height }
}
