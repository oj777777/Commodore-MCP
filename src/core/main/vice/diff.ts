// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { PNG } from 'pngjs'

/** Pixel difference metrics plus an optional highlighted diff PNG. */
export interface DiffResult {
  changedPixels: number
  totalPixels: number
  percent: number
  boundingBox: { x: number; y: number; width: number; height: number } | null
  maxChannelDelta: number
  rows: number[]
  diffPng?: Buffer
}

const MIN_THRESHOLD = 0
const MAX_THRESHOLD = 255

/** Unchanged pixels keep their colour at a fraction of its brightness. */
const UNCHANGED_BRIGHTNESS = 0.35

/**
 * Compare two PNGs pixel by pixel. Alpha is ignored; a pixel differs when its
 * largest absolute R/G/B channel delta is strictly greater than `threshold`.
 * With `includeDiff`, also render a PNG that keeps changed pixels at full
 * brightness and dims unchanged pixels.
 */
export async function diffPng(
  before: Buffer,
  after: Buffer,
  threshold: number,
  includeDiff: boolean
): Promise<DiffResult> {
  if (!Number.isInteger(threshold) || threshold < MIN_THRESHOLD || threshold > MAX_THRESHOLD) {
    throw new Error('Screen diff threshold must be an integer from 0 to 255.')
  }

  const beforePng = decodePng(before, 'before')
  const afterPng = decodePng(after, 'after')
  if (beforePng.width !== afterPng.width || beforePng.height !== afterPng.height) {
    throw new Error(
      `The before and after images must have equal dimensions, but they are ` +
        `${beforePng.width}x${beforePng.height} and ${afterPng.width}x${afterPng.height}.`
    )
  }

  const width = beforePng.width
  const height = beforePng.height
  const totalPixels = width * height
  const rows = new Array<number>(height).fill(0)
  let changedPixels = 0
  let maxChannelDelta = 0
  let minX = width
  let minY = height
  let maxX = -1
  let maxY = -1

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4
      const delta = Math.max(
        Math.abs((beforePng.data[offset] ?? 0) - (afterPng.data[offset] ?? 0)),
        Math.abs((beforePng.data[offset + 1] ?? 0) - (afterPng.data[offset + 1] ?? 0)),
        Math.abs((beforePng.data[offset + 2] ?? 0) - (afterPng.data[offset + 2] ?? 0))
      )
      if (delta > maxChannelDelta) maxChannelDelta = delta
      if (delta <= threshold) continue

      changedPixels += 1
      rows[y] = (rows[y] ?? 0) + 1
      if (x < minX) minX = x
      if (x > maxX) maxX = x
      if (y < minY) minY = y
      if (y > maxY) maxY = y
    }
  }

  const boundingBox =
    changedPixels === 0
      ? null
      : { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 }
  const percent = Number(((changedPixels / totalPixels) * 100).toFixed(4))

  const result: DiffResult = {
    changedPixels,
    totalPixels,
    percent,
    boundingBox,
    maxChannelDelta,
    rows
  }
  if (includeDiff) result.diffPng = renderDiff(beforePng, afterPng, threshold)
  return result
}

function decodePng(png: Buffer, label: string): PNG {
  try {
    return PNG.sync.read(png)
  } catch {
    throw new Error(`The ${label} image is not a valid PNG.`)
  }
}

/** Draw changed pixels at full brightness and dim everything else. */
function renderDiff(before: PNG, after: PNG, threshold: number): Buffer {
  const output = new PNG({ width: after.width, height: after.height })

  for (let index = 0; index < after.width * after.height; index += 1) {
    const offset = index * 4
    const delta = Math.max(
      Math.abs((before.data[offset] ?? 0) - (after.data[offset] ?? 0)),
      Math.abs((before.data[offset + 1] ?? 0) - (after.data[offset + 1] ?? 0)),
      Math.abs((before.data[offset + 2] ?? 0) - (after.data[offset + 2] ?? 0))
    )
    const factor = delta > threshold ? 1 : UNCHANGED_BRIGHTNESS
    output.data[offset] = Math.round((after.data[offset] ?? 0) * factor)
    output.data[offset + 1] = Math.round((after.data[offset + 1] ?? 0) * factor)
    output.data[offset + 2] = Math.round((after.data[offset + 2] ?? 0) * factor)
    output.data[offset + 3] = after.data[offset + 3] ?? 0xff
  }

  return PNG.sync.write(output)
}
