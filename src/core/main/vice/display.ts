// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { PNG } from 'pngjs'
import type { MachineId } from '../../shared/types'

export type CropMode = 'standard' | 'legacy' | 'full' | 'active' | 'native'

export interface CropMetadata {
  mode: CropMode
  topRasterLine: number | null
  bottomRasterLine: number | null
  rows: number
  cols: number
}

export interface DisplayGeometry {
  debugWidth: number
  debugHeight: number
  offsetX: number
  offsetY: number
  innerWidth: number
  innerHeight: number
  machine: MachineId
  videoStandard: 'PAL' | 'NTSC'
}

/** Public crop result; rasterWindow is deliberately sidecar-only. */
export interface CropResult {
  crop: CropMetadata
  view: { x: number; y: number; width: number; height: number }
}

export interface CropSidecar {
  schemaVersion: 1
  machine: MachineId
  videoStandard: 'PAL' | 'NTSC'
  crop: CropMetadata
  display: {
    debugWidth: number
    debugHeight: number
    offsetX: number
    offsetY: number
    innerWidth: number
    innerHeight: number
  }
  rasterWindow: {
    topRasterLine: number
    bottomRasterLine: number
    rows: number
    cols: number
  } | null
}

/* Task 2 fixture `c128StandardAlignment` is GO with evidence verified pixel-for-pixel. */
export const C128_STANDARD_ALIGNMENT_SUPPORTED: boolean = true
export const C128_STANDARD_SPAWN_ARGS: readonly string[] = ['-VICIIborders', '3']

export function c128StandardCropAvailable(): boolean {
  return C128_STANDARD_ALIGNMENT_SUPPORTED
}

export const DEFAULT_CROP_MODE: Readonly<Record<MachineId, CropMode>> = {
  c64: 'standard',
  c128: 'standard',
  vic20: 'native',
  pet: 'native',
  plus4: 'native'
}

/** Structured capability/geometry error carrying a stable code. */
export class DisplayCapabilityError extends Error {
  readonly code: string
  readonly machine?: MachineId
  readonly capability = 'display-geometry'

  constructor(message: string, code: string, machine?: MachineId) {
    super(message)
    this.name = 'DisplayCapabilityError'
    this.code = code
    this.machine = machine
  }
}

const VIC_II_MACHINES: ReadonlySet<MachineId> = new Set(['c64', 'c128'])
const ALL_MACHINES: ReadonlySet<MachineId> = new Set(['c64', 'c128', 'vic20', 'pet', 'plus4'])
const CROP_MODES: ReadonlySet<CropMode> = new Set([
  'standard',
  'legacy',
  'full',
  'active',
  'native'
])

interface HeaderSpec {
  debugWidth: number
  debugHeight: number
  offsetX: number
  offsetY: number
  innerWidth: number
  innerHeight: number
}

const HEADER_SPECS: Record<string, HeaderSpec> = {
  'c64-pal': {
    debugWidth: 504,
    debugHeight: 312,
    offsetX: 136,
    offsetY: 51,
    innerWidth: 320,
    innerHeight: 200
  },
  'c64-ntsc': {
    debugWidth: 520,
    debugHeight: 263,
    offsetX: 136,
    offsetY: 31,
    innerWidth: 320,
    innerHeight: 200
  },
  'c128-native': {
    debugWidth: 384,
    debugHeight: 272,
    offsetX: 0,
    offsetY: 0,
    innerWidth: 384,
    innerHeight: 272
  },
  'c128-standard': {
    debugWidth: 320,
    debugHeight: 200,
    offsetX: 0,
    offsetY: 0,
    innerWidth: 320,
    innerHeight: 200
  },
  vic20: {
    debugWidth: 568,
    debugHeight: 284,
    offsetX: 0,
    offsetY: 0,
    innerWidth: 568,
    innerHeight: 284
  },
  pet: {
    debugWidth: 704,
    debugHeight: 266,
    offsetX: 0,
    offsetY: 0,
    innerWidth: 704,
    innerHeight: 266
  },
  plus4: {
    debugWidth: 384,
    debugHeight: 288,
    offsetX: 0,
    offsetY: 0,
    innerWidth: 384,
    innerHeight: 288
  }
}

function matchesSpec(raw: HeaderSpec, spec: HeaderSpec): boolean {
  return (
    raw.debugWidth === spec.debugWidth &&
    raw.debugHeight === spec.debugHeight &&
    raw.offsetX === spec.offsetX &&
    raw.offsetY === spec.offsetY &&
    raw.innerWidth === spec.innerWidth &&
    raw.innerHeight === spec.innerHeight
  )
}

function acceptedHeaderSpecs(machine: MachineId, videoStandard: 'PAL' | 'NTSC'): HeaderSpec[] {
  if (machine === 'c64') {
    return [HEADER_SPECS[videoStandard === 'PAL' ? 'c64-pal' : 'c64-ntsc']!]
  }
  if (machine === 'c128') {
    return [HEADER_SPECS['c128-native']!, HEADER_SPECS['c128-standard']!]
  }
  if (machine === 'vic20' || machine === 'pet' || machine === 'plus4') {
    return [HEADER_SPECS[machine]!]
  }
  return []
}

export function validateCropForMachine(machine: MachineId, crop: CropMode | undefined): CropMode {
  const resolved = crop ?? DEFAULT_CROP_MODE[machine]
  if (!resolved || !CROP_MODES.has(resolved)) {
    throw new DisplayCapabilityError(
      `Crop mode "${String(crop)}" is not supported; use standard, legacy, full, active or native.`,
      'crop-unsupported',
      machine
    )
  }
  if (VIC_II_MACHINES.has(machine)) {
    if (resolved === 'native') {
      throw new DisplayCapabilityError(
        `Crop mode "native" is not supported on ${machine}; use standard, legacy, full or active.`,
        'crop-unsupported',
        machine
      )
    }
    return resolved
  }
  if (resolved !== 'native') {
    throw new DisplayCapabilityError(
      `Crop mode "${resolved}" is not supported on ${machine}; only native is available for non-VIC machines.`,
      'crop-unsupported',
      machine
    )
  }
  return resolved
}

/** Fixture-derived default header geometry used when callers synthesize metadata. */
export function defaultDisplayGeometry(
  machine: MachineId,
  videoStandard: 'PAL' | 'NTSC'
): DisplayGeometry {
  const spec =
    machine === 'c64'
      ? HEADER_SPECS[videoStandard === 'PAL' ? 'c64-pal' : 'c64-ntsc']!
      : machine === 'c128'
        ? HEADER_SPECS['c128-native']!
        : HEADER_SPECS[machine]!
  return {
    debugWidth: spec.debugWidth,
    debugHeight: spec.debugHeight,
    offsetX: spec.offsetX,
    offsetY: spec.offsetY,
    innerWidth: spec.innerWidth,
    innerHeight: spec.innerHeight,
    machine,
    videoStandard
  }
}

export function resolveDisplayGeometry(
  machine: MachineId,
  videoStandard: 'PAL' | 'NTSC',
  raw: {
    debugWidth: number
    debugHeight: number
    offsetX: number
    offsetY: number
    innerWidth: number
    innerHeight: number
  }
): DisplayGeometry {
  if (!ALL_MACHINES.has(machine)) {
    throw new DisplayCapabilityError(
      `Display geometry is not available for machine "${String(machine)}".`,
      'display-header-unsupported',
      machine
    )
  }
  if (videoStandard !== 'PAL' && videoStandard !== 'NTSC') {
    throw new DisplayCapabilityError(
      `Display geometry video standard must be PAL or NTSC, not "${String(videoStandard)}".`,
      'display-header-unsupported',
      machine
    )
  }
  const specs = acceptedHeaderSpecs(machine, videoStandard)
  if (!specs.some((spec) => matchesSpec(raw, spec))) {
    const expected = specs
      .map(
        (spec) =>
          `${spec.debugWidth}x${spec.debugHeight} offset ${spec.offsetX},${spec.offsetY} inner ${spec.innerWidth}x${spec.innerHeight}`
      )
      .join(' or ')
    throw new DisplayCapabilityError(
      `Unexpected ${machine} ${videoStandard} display header ${raw.debugWidth}x${raw.debugHeight} offset ${raw.offsetX},${raw.offsetY} inner ${raw.innerWidth}x${raw.innerHeight}; expected ${expected}. A capability error prevents a wrong crop.`,
      'display-header-unsupported',
      machine
    )
  }
  return {
    debugWidth: raw.debugWidth,
    debugHeight: raw.debugHeight,
    offsetX: raw.offsetX,
    offsetY: raw.offsetY,
    innerWidth: raw.innerWidth,
    innerHeight: raw.innerHeight,
    machine,
    videoStandard
  }
}

export interface ResolveCropInput {
  machine: MachineId
  videoStandard: 'PAL' | 'NTSC'
  geometry: DisplayGeometry
  crop?: CropMode
  rsel: boolean
}

function cropResult(
  crop: CropMetadata,
  view: { x: number; y: number; width: number; height: number }
): CropResult {
  return { crop, view: { ...view } }
}

function c128StandardView(geometry: DisplayGeometry): {
  x: number
  y: number
  width: number
  height: number
} {
  if (geometry.debugWidth === 320 && geometry.debugHeight === 200) {
    return { x: 0, y: 0, width: 320, height: 200 }
  }
  // Native 384x272 header: the verified active 40-column window starts at (32,35).
  return { x: 32, y: 35, width: 320, height: 200 }
}

function resolveCropInternal(input: ResolveCropInput, c128Supported: boolean): CropResult {
  const { machine, videoStandard, geometry, rsel } = input
  if (
    geometry.machine !== machine ||
    geometry.videoStandard !== videoStandard ||
    !acceptedHeaderSpecs(machine, videoStandard).some((spec) => matchesSpec(geometry, spec))
  ) {
    throw new DisplayCapabilityError(
      `Display geometry does not match ${machine} ${videoStandard}; refusing to crop an unexpected header.`,
      'display-header-unsupported',
      machine
    )
  }
  const mode = validateCropForMachine(machine, input.crop)

  if (machine === 'c64') {
    if (mode === 'full') {
      return cropResult(
        {
          mode,
          topRasterLine: null,
          bottomRasterLine: null,
          rows: geometry.debugHeight,
          cols: geometry.debugWidth
        },
        { x: 0, y: 0, width: geometry.debugWidth, height: geometry.debugHeight }
      )
    }
    if (videoStandard === 'PAL') {
      const standardTop = geometry.offsetY - 1
      const standardRaster = geometry.offsetY
      if (mode === 'standard') {
        return cropResult(
          {
            mode,
            topRasterLine: standardRaster,
            bottomRasterLine: standardRaster + 199,
            rows: 200,
            cols: 320
          },
          { x: geometry.offsetX, y: standardTop, width: 320, height: 200 }
        )
      }
      if (mode === 'legacy') {
        const legacyTop = geometry.offsetY
        const legacyRaster = standardRaster + 1
        return cropResult(
          {
            mode,
            topRasterLine: legacyRaster,
            bottomRasterLine: legacyRaster + 199,
            rows: 200,
            cols: 320
          },
          { x: geometry.offsetX, y: legacyTop, width: 320, height: 200 }
        )
      }
      // active
      if (rsel) {
        return cropResult(
          {
            mode,
            topRasterLine: standardRaster,
            bottomRasterLine: standardRaster + 199,
            rows: 200,
            cols: 320
          },
          { x: geometry.offsetX, y: standardTop, width: 320, height: 200 }
        )
      }
      const activeRaster = standardRaster + 4
      return cropResult(
        {
          mode,
          topRasterLine: activeRaster,
          bottomRasterLine: activeRaster + 191,
          rows: 192,
          cols: 320
        },
        { x: geometry.offsetX, y: standardTop + 4, width: 320, height: 192 }
      )
    }
    // NTSC: standard and legacy share the consumed offsetY top.
    const standardTop = geometry.offsetY
    const standardRaster = geometry.offsetY
    if (mode === 'standard' || mode === 'legacy') {
      return cropResult(
        {
          mode,
          topRasterLine: standardRaster,
          bottomRasterLine: standardRaster + 199,
          rows: 200,
          cols: 320
        },
        { x: geometry.offsetX, y: standardTop, width: 320, height: 200 }
      )
    }
    if (rsel) {
      return cropResult(
        {
          mode,
          topRasterLine: standardRaster,
          bottomRasterLine: standardRaster + 199,
          rows: 200,
          cols: 320
        },
        { x: geometry.offsetX, y: standardTop, width: 320, height: 200 }
      )
    }
    const activeRaster = standardRaster + 4
    return cropResult(
      {
        mode,
        topRasterLine: activeRaster,
        bottomRasterLine: activeRaster + 191,
        rows: 192,
        cols: 320
      },
      { x: geometry.offsetX, y: standardTop + 4, width: 320, height: 192 }
    )
  }

  if (machine === 'c128') {
    if (mode === 'standard' || mode === 'active') {
      if (!c128Supported) {
        throw new DisplayCapabilityError(
          `C128 crop mode "${mode}" requires the verified -VICIIborders 3 320x200 pixel alignment, which is unavailable; use legacy or full instead.`,
          'c128-standard-unavailable',
          machine
        )
      }
      const normalized = c128StandardView(geometry)
      if (mode === 'standard') {
        return cropResult(
          { mode, topRasterLine: null, bottomRasterLine: null, rows: 200, cols: 320 },
          normalized
        )
      }
      return cropResult(
        { mode, topRasterLine: null, bottomRasterLine: null, rows: 192, cols: 304 },
        { x: normalized.x + 8, y: normalized.y + 4, width: 304, height: 192 }
      )
    }
    if (
      geometry.debugWidth === 320 &&
      geometry.debugHeight === 200 &&
      (mode === 'legacy' || mode === 'full')
    ) {
      throw new DisplayCapabilityError(
        `C128 ${mode} crop requires the native 384x272 display header; start without -VICIIborders 3 or use standard.`,
        'display-header-unsupported',
        machine
      )
    }
    return cropResult(
      {
        mode,
        topRasterLine: null,
        bottomRasterLine: null,
        rows: geometry.debugHeight,
        cols: geometry.debugWidth
      },
      { x: 0, y: 0, width: geometry.debugWidth, height: geometry.debugHeight }
    )
  }

  // Non-VIC native only.
  return cropResult(
    {
      mode: 'native',
      topRasterLine: null,
      bottomRasterLine: null,
      rows: geometry.debugHeight,
      cols: geometry.debugWidth
    },
    { x: 0, y: 0, width: geometry.debugWidth, height: geometry.debugHeight }
  )
}

export function resolveCrop(input: ResolveCropInput): CropResult {
  return resolveCropInternal(input, C128_STANDARD_ALIGNMENT_SUPPORTED)
}

/** Test/fallback seam: resolve with an explicit C128 alignment capability value. */
export function resolveCropWithAlignmentSupport(
  input: ResolveCropInput,
  c128Supported: boolean
): CropResult {
  return resolveCropInternal(input, c128Supported)
}

export function cropRasterWindow(crop: CropMetadata): {
  topRasterLine: number
  bottomRasterLine: number
  rows: number
  cols: number
} | null {
  if (crop.topRasterLine === null || crop.bottomRasterLine === null) return null
  return {
    topRasterLine: crop.topRasterLine,
    bottomRasterLine: crop.bottomRasterLine,
    rows: crop.rows,
    cols: crop.cols
  }
}

export function buildCropSidecar(
  machine: MachineId,
  videoStandard: 'PAL' | 'NTSC',
  geometry: DisplayGeometry,
  crop: CropResult
): CropSidecar {
  return {
    schemaVersion: 1,
    machine,
    videoStandard,
    crop: {
      mode: crop.crop.mode,
      topRasterLine: crop.crop.topRasterLine,
      bottomRasterLine: crop.crop.bottomRasterLine,
      rows: crop.crop.rows,
      cols: crop.crop.cols
    },
    display: {
      debugWidth: geometry.debugWidth,
      debugHeight: geometry.debugHeight,
      offsetX: geometry.offsetX,
      offsetY: geometry.offsetY,
      innerWidth: geometry.innerWidth,
      innerHeight: geometry.innerHeight
    },
    rasterWindow: cropRasterWindow(crop.crop)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function exactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  const entries = Object.keys(record)
  return (
    entries.length === keys.length &&
    keys.every((key) => Object.prototype.hasOwnProperty.call(record, key))
  )
}

function isInt(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
}

function cropMetadataEqual(left: CropMetadata, right: CropMetadata): boolean {
  return (
    left.mode === right.mode &&
    left.topRasterLine === right.topRasterLine &&
    left.bottomRasterLine === right.bottomRasterLine &&
    left.rows === right.rows &&
    left.cols === right.cols
  )
}

/**
 * True only when crop metadata is a valid crop for the machine's accepted
 * display header and, for active mode, either RSEL value.
 */
export function isValidCropMetadataForGeometry(
  machine: MachineId,
  videoStandard: 'PAL' | 'NTSC',
  display: {
    debugWidth: number
    debugHeight: number
    offsetX: number
    offsetY: number
    innerWidth: number
    innerHeight: number
  },
  crop: CropMetadata
): boolean {
  if (!isRecord(crop) || typeof crop.mode !== 'string' || !CROP_MODES.has(crop.mode)) {
    return false
  }
  let geometry: DisplayGeometry
  try {
    geometry = resolveDisplayGeometry(machine, videoStandard, display)
    if (validateCropForMachine(machine, crop.mode) !== crop.mode) return false
  } catch {
    return false
  }
  for (const rsel of [true, false]) {
    try {
      const resolved = resolveCrop({
        machine,
        videoStandard,
        geometry,
        crop: crop.mode,
        rsel
      })
      if (
        cropMetadataEqual(resolved.crop, crop) &&
        resolved.view.width === crop.cols &&
        resolved.view.height === crop.rows
      ) {
        return true
      }
    } catch {
      return false
    }
  }
  return false
}

/** Strictly parse a schemaVersion 1 crop sidecar; invalid data returns null. */
export function parseCropSidecar(raw: unknown): CropSidecar | null {
  if (!isRecord(raw)) return null
  if (
    !exactKeys(raw, [
      'schemaVersion',
      'machine',
      'videoStandard',
      'crop',
      'display',
      'rasterWindow'
    ]) ||
    raw.schemaVersion !== 1 ||
    typeof raw.machine !== 'string' ||
    !ALL_MACHINES.has(raw.machine as MachineId) ||
    (raw.videoStandard !== 'PAL' && raw.videoStandard !== 'NTSC') ||
    !isRecord(raw.crop) ||
    !exactKeys(raw.crop, ['mode', 'topRasterLine', 'bottomRasterLine', 'rows', 'cols']) ||
    typeof raw.crop.mode !== 'string' ||
    !CROP_MODES.has(raw.crop.mode as CropMode) ||
    !(raw.crop.topRasterLine === null || isInt(raw.crop.topRasterLine, 0, 0xffff)) ||
    !(raw.crop.bottomRasterLine === null || isInt(raw.crop.bottomRasterLine, 0, 0xffff)) ||
    !isInt(raw.crop.rows, 1, 0xffff) ||
    !isInt(raw.crop.cols, 1, 0xffff) ||
    !isRecord(raw.display) ||
    !exactKeys(raw.display, [
      'debugWidth',
      'debugHeight',
      'offsetX',
      'offsetY',
      'innerWidth',
      'innerHeight'
    ]) ||
    !isInt(raw.display.debugWidth, 1, 0xffff) ||
    !isInt(raw.display.debugHeight, 1, 0xffff) ||
    !isInt(raw.display.offsetX, 0, 0xffff) ||
    !isInt(raw.display.offsetY, 0, 0xffff) ||
    !isInt(raw.display.innerWidth, 1, 0xffff) ||
    !isInt(raw.display.innerHeight, 1, 0xffff)
  ) {
    return null
  }
  if (raw.rasterWindow !== null) {
    if (
      !isRecord(raw.rasterWindow) ||
      !exactKeys(raw.rasterWindow, ['topRasterLine', 'bottomRasterLine', 'rows', 'cols']) ||
      !isInt(raw.rasterWindow.topRasterLine, 0, 0xffff) ||
      !isInt(raw.rasterWindow.bottomRasterLine, 0, 0xffff) ||
      !isInt(raw.rasterWindow.rows, 1, 0xffff) ||
      !isInt(raw.rasterWindow.cols, 1, 0xffff)
    ) {
      return null
    }
  }
  const sidecar = raw as unknown as CropSidecar
  if (
    !isValidCropMetadataForGeometry(
      sidecar.machine,
      sidecar.videoStandard,
      sidecar.display,
      sidecar.crop
    )
  ) {
    return null
  }
  const expectedWindow = cropRasterWindow(sidecar.crop)
  if (expectedWindow === null) {
    if (sidecar.rasterWindow !== null) return null
  } else {
    if (
      sidecar.rasterWindow === null ||
      sidecar.rasterWindow.topRasterLine !== expectedWindow.topRasterLine ||
      sidecar.rasterWindow.bottomRasterLine !== expectedWindow.bottomRasterLine ||
      sidecar.rasterWindow.rows !== expectedWindow.rows ||
      sidecar.rasterWindow.cols !== expectedWindow.cols
    ) {
      return null
    }
  }
  return {
    schemaVersion: 1,
    machine: sidecar.machine,
    videoStandard: sidecar.videoStandard,
    crop: { ...sidecar.crop },
    display: { ...sidecar.display },
    rasterWindow: sidecar.rasterWindow === null ? null : { ...sidecar.rasterWindow }
  }
}

export async function cropPngWithGeometry(png: Buffer, result: CropResult): Promise<Buffer> {
  let source: PNG
  try {
    source = PNG.sync.read(png)
  } catch {
    throw new DisplayCapabilityError('The image to crop is not a valid PNG.', 'invalid-png')
  }
  const { x, y, width, height } = result.view
  if (
    !Number.isInteger(x) ||
    !Number.isInteger(y) ||
    width < 1 ||
    height < 1 ||
    x < 0 ||
    y < 0 ||
    x + width > source.width ||
    y + height > source.height
  ) {
    throw new DisplayCapabilityError(
      `Crop view ${x},${y} ${width}x${height} is outside the ${source.width}x${source.height} source image.`,
      'crop-out-of-bounds'
    )
  }
  const output = new PNG({ width, height })
  for (let row = 0; row < height; row += 1) {
    for (let column = 0; column < width; column += 1) {
      const sourceOffset = ((y + row) * source.width + (x + column)) * 4
      const outputOffset = (row * width + column) * 4
      output.data[outputOffset] = source.data[sourceOffset] ?? 0
      output.data[outputOffset + 1] = source.data[sourceOffset + 1] ?? 0
      output.data[outputOffset + 2] = source.data[sourceOffset + 2] ?? 0
      output.data[outputOffset + 3] = source.data[sourceOffset + 3] ?? 0xff
    }
  }
  return PNG.sync.write(output)
}
