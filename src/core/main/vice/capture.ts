// SPDX-License-Identifier: GPL-3.0-or-later
import { PNG } from 'pngjs'

/** Width of the VICE inner display for C64 and C128. */
export const DISPLAY_WIDTH = 320

/** Height of the VICE inner display for C64 and C128. */
export const DISPLAY_HEIGHT = 200

/** Largest nearest-neighbour scale a region capture accepts. */
export const MAX_REGION_SCALE = 8

/** A rectangle in 320x200 display coordinates plus its nearest-neighbour scale. */
export interface Region {
  x: number
  y: number
  width: number
  height: number
  scale: number
}

/** Reject a region that is not a whole-pixel rectangle inside the display. */
export function validateRegion(region: Region): void {
  const { x, y, width, height, scale } = region
  if (
    !Number.isInteger(x) ||
    !Number.isInteger(y) ||
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    x < 0 ||
    y < 0 ||
    width < 1 ||
    height < 1
  ) {
    throw new Error('Capture region coordinates must be integers with width and height at least 1.')
  }
  if (x + width > DISPLAY_WIDTH || y + height > DISPLAY_HEIGHT) {
    throw new Error(
      'Capture region must fit within the 320x200 display (x + width <= 320, y + height <= 200).'
    )
  }
  if (!Number.isInteger(scale) || scale < 1 || scale > MAX_REGION_SCALE) {
    throw new Error('Capture region scale must be an integer between 1 and 8.')
  }
}

/**
 * Crop a 320x200 VICE screenshot and enlarge it with nearest-neighbour sampling.
 * The region is validated before the PNG is decoded so a bad request never
 * depends on the screenshot being readable.
 */
export async function cropRegion(png: Buffer, region: Region): Promise<Buffer> {
  validateRegion(region)

  let source: PNG
  try {
    source = PNG.sync.read(png)
  } catch {
    throw new Error('The screenshot is not a valid PNG.')
  }
  if (source.width !== DISPLAY_WIDTH || source.height !== DISPLAY_HEIGHT) {
    throw new Error(
      `Region capture expects a 320x200 screenshot but received ${source.width}x${source.height}.`
    )
  }

  const { x, y, width, height, scale } = region
  const outputWidth = width * scale
  const outputHeight = height * scale
  const output = new PNG({ width: outputWidth, height: outputHeight })

  for (let row = 0; row < outputHeight; row += 1) {
    const sourceRow = y + Math.floor(row / scale)
    for (let column = 0; column < outputWidth; column += 1) {
      const sourceColumn = x + Math.floor(column / scale)
      const sourceOffset = (sourceRow * source.width + sourceColumn) * 4
      const outputOffset = (row * outputWidth + column) * 4
      output.data[outputOffset] = source.data[sourceOffset] ?? 0
      output.data[outputOffset + 1] = source.data[sourceOffset + 1] ?? 0
      output.data[outputOffset + 2] = source.data[sourceOffset + 2] ?? 0
      output.data[outputOffset + 3] = source.data[sourceOffset + 3] ?? 0
    }
  }

  return PNG.sync.write(output)
}
