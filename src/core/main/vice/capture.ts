// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { rm, rmdir } from 'node:fs/promises'
import { join } from 'node:path'
import { PNG } from 'pngjs'
import type { ArtifactRef, ArtifactStore } from './artifacts'
import type { CropSidecar } from './display'
import {
  preflightProjectPath,
  writeProjectExportGroup,
  type ExportedFileResult
} from './projectExport'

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

/** Reject a region that is not a whole-pixel rectangle inside the display view. */
export function validateRegion(
  region: Region,
  viewWidth = DISPLAY_WIDTH,
  viewHeight = DISPLAY_HEIGHT
): void {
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
  if (x + width > viewWidth || y + height > viewHeight) {
    throw new Error(
      `Capture region must fit within the ${viewWidth}x${viewHeight} display (x + width <= ${viewWidth}, y + height <= ${viewHeight}).`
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
export async function cropRegion(
  png: Buffer,
  region: Region,
  view: { width: number; height: number } = { width: DISPLAY_WIDTH, height: DISPLAY_HEIGHT }
): Promise<Buffer> {
  validateRegion(region, view.width, view.height)

  let source: PNG
  try {
    source = PNG.sync.read(png)
  } catch {
    throw new Error('The screenshot is not a valid PNG.')
  }
  if (source.width !== view.width || source.height !== view.height) {
    throw new Error(
      `Region capture expects a ${view.width}x${view.height} screenshot but received ${source.width}x${source.height}.`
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

/** Unique frames/ PNG name used by cache screenshot exports. */
export function captureFrameName(): string {
  const now = new Date()
  const date = `${now.getUTCFullYear()}${pad2(now.getUTCMonth() + 1)}${pad2(now.getUTCDate())}`
  const time = `${pad2(now.getUTCHours())}${pad2(now.getUTCMinutes())}${pad2(now.getUTCSeconds())}`
  const random = randomUUID().replaceAll('-', '').slice(0, 12)
  return `frame-${date}-${time}-${random}.png`
}

function pad2(value: number): string {
  return value.toString().padStart(2, '0')
}

/** The sibling crop sidecar name for an exported PNG. */
export function captureSidecarFileName(pngFileName: string): string {
  return `${pngFileName}.crop.json`
}

/** Serialize a Task 12 crop sidecar as the JSON bytes written beside the PNG. */
export function serializeCropSidecar(sidecar: CropSidecar): Buffer {
  return Buffer.from(`${JSON.stringify(sidecar, null, 2)}\n`, 'utf8')
}

export interface PrepareCaptureExportOptions {
  artifacts: ArtifactStore
  projectDir?: string | null
  cacheExport: boolean
  exportPath?: string
  overwrite?: boolean
}

export interface PreparedCacheExport {
  pngName: string
  sidecarName: string
}

export interface PreparedProjectExport {
  projectDir: string
  exportPath: string
  relativePath: string
  sidecarRelativePath: string
  overwrite: boolean
}

export interface PreparedCaptureExport {
  artifacts: ArtifactStore
  cache?: PreparedCacheExport
  project?: PreparedProjectExport
}

export interface CaptureExportCommitResult {
  artifactPath?: string
  artifact?: ArtifactRef
  exportPath?: string
  export?: ExportedFileResult
}

/**
 * Validate and preflight every requested export destination without creating
 * directories or writing files. The caller runs this before capturing so an
 * invalid path, missing permission preflight, or existing target cannot leave
 * capture side effects behind.
 */
export async function prepareCaptureExport(
  options: PrepareCaptureExportOptions
): Promise<PreparedCaptureExport> {
  const prepared: PreparedCaptureExport = { artifacts: options.artifacts }
  const overwrite = options.overwrite === true

  if (options.exportPath !== undefined) {
    if (options.exportPath.length === 0 || !/\.png$/i.test(options.exportPath)) {
      throw new Error('exportPath must be a project-relative .png file path.')
    }
    if (!options.projectDir) {
      throw new Error('Project export requires an open project directory.')
    }
    const target = await preflightProjectPath(options.projectDir, options.exportPath, {
      overwrite
    })
    const sidecarRelativePath = captureSidecarFileName(target.relative)
    await preflightProjectPath(options.projectDir, sidecarRelativePath, { overwrite })
    prepared.project = {
      projectDir: options.projectDir,
      exportPath: options.exportPath,
      relativePath: target.relative,
      sidecarRelativePath,
      overwrite
    }
  }

  if (options.cacheExport) {
    let cache: PreparedCacheExport | undefined
    let lastConflict: unknown
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const pngName = captureFrameName()
      const sidecarName = captureSidecarFileName(pngName)
      try {
        await preflightProjectPath(options.artifacts.root, `frames/${pngName}`, {
          overwrite: false
        })
        await preflightProjectPath(options.artifacts.root, `frames/${sidecarName}`, {
          overwrite: false
        })
        cache = { pngName, sidecarName }
        break
      } catch (error) {
        if (error instanceof Error && /already exists/i.test(error.message)) {
          lastConflict = error
          continue
        }
        throw error
      }
    }
    if (!cache) {
      throw lastConflict instanceof Error
        ? lastConflict
        : new Error('Could not allocate a unique screenshot frame name in frames/.')
    }
    prepared.cache = cache
  }

  return prepared
}

/**
 * Write every preflighted PNG and sibling sidecar. Cache files are rolled
 * back best-effort if a later write fails; project files use the hardened
 * atomic Task 11 writer and 0600 mode.
 */
export async function commitCaptureExport(
  prepared: PreparedCaptureExport,
  png: Buffer,
  sidecar: CropSidecar
): Promise<CaptureExportCommitResult> {
  const sidecarBytes = serializeCropSidecar(sidecar)
  const result: CaptureExportCommitResult = {}
  const cacheWritten: string[] = []
  const cacheFramesDir = join(prepared.artifacts.root, 'frames')
  const cacheFramesExisted = existsSync(cacheFramesDir)
  try {
    if (prepared.cache) {
      const pngPath = join(cacheFramesDir, prepared.cache.pngName)
      const sidecarPath = join(cacheFramesDir, prepared.cache.sidecarName)
      cacheWritten.push(pngPath, sidecarPath)
      const stored = await prepared.artifacts.write('frames', prepared.cache.pngName, png)
      await prepared.artifacts.write('frames', prepared.cache.sidecarName, sidecarBytes)
      result.artifactPath = stored.path
      result.artifact = stored
    }
    if (prepared.project) {
      const [exported] = await writeProjectExportGroup(
        prepared.project.projectDir,
        [
          { path: prepared.project.relativePath, bytes: png },
          { path: prepared.project.sidecarRelativePath, bytes: sidecarBytes }
        ],
        { overwrite: prepared.project.overwrite }
      )
      if (!exported) {
        throw new Error('Project export group did not return the PNG export result.')
      }
      result.exportPath = prepared.project.exportPath
      result.export = exported
    }
  } catch (error) {
    const cleanupIssues: string[] = []
    for (const path of cacheWritten) {
      try {
        await rm(path, { force: true })
      } catch (cleanupError) {
        cleanupIssues.push(
          `Could not roll back cache export "${path}": ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}.`
        )
      }
    }
    if (!cacheFramesExisted) {
      try {
        await rmdir(cacheFramesDir)
      } catch (cleanupError) {
        const code = (cleanupError as NodeJS.ErrnoException).code
        if (code !== 'ENOENT' && code !== 'ENOTEMPTY') {
          cleanupIssues.push(
            `Could not remove created cache directory "${cacheFramesDir}": ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}.`
          )
        }
      }
    }
    if (cleanupIssues.length > 0) {
      const base = error instanceof Error ? error.message : String(error)
      throw new Error(`${base} ${cleanupIssues.join(' ')}`, { cause: error })
    }
    throw error
  }
  return result
}
