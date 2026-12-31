// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import type { Stats } from 'node:fs'
import { chmod, lstat, mkdir, readFile, readdir, realpath, rename, rm } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { PNG } from 'pngjs'
import type { BuildIdentity, MachineId } from '../../shared/types'
import type { ArtifactRef, ArtifactStore } from './artifacts'
import { DISPLAY_HEIGHT, DISPLAY_WIDTH, type Region } from './capture'
import { diffPng, type DiffResult } from './diff'
import { machineProfile, type VideoStandard } from './machineProfiles'
import {
  artifactTempName,
  preflightProjectPath,
  writeConfinedDirectoryExport
} from './projectExport'

export const VISUAL_DIRECTORY = 'tests/visual'
export const DEFAULT_VISUAL_REGION: VisualRegion = {
  x: 0,
  y: 0,
  width: DISPLAY_WIDTH,
  height: DISPLAY_HEIGHT
}
export const MAX_VISUAL_NAME_LENGTH = 80
export const MAX_VISUAL_MASKS = 256
export const MAX_VISUAL_FRAMES = 3600
export const MAX_VISUAL_CHANGED_PIXELS = DISPLAY_WIDTH * DISPLAY_HEIGHT
export const MAX_VISUAL_INLINE_IMAGES = 2
export const MAX_VISUAL_INLINE_IMAGE_BYTES = 1024 * 1024

const DIRECTORY_MODE = 0o700
const SHA256_PATTERN = /^[0-9a-f]{64}$/
const SAFE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const MACHINES: ReadonlySet<MachineId> = new Set(['c64', 'c128', 'vic20', 'pet', 'plus4'])
const MANIFEST_KEYS = new Set([
  'schemaVersion',
  'name',
  'png',
  'sha256',
  'width',
  'height',
  'region',
  'machine',
  'videoStandard',
  'cropMode',
  'createdWithBuild',
  'tolerance',
  'masks',
  'approvedAt',
  'approvedBy'
])

export interface VisualRegion {
  x: number
  y: number
  width: number
  height: number
}

export type VisualMask = VisualRegion

export interface VisualTolerance {
  channelDelta: number
  maxChangedPixels: number
  maxPercent: number
}

export interface VisualToleranceInput {
  channelDelta?: number
  maxChangedPixels?: number
  maxPercent?: number
}

export interface VisualAfter {
  frames: number
  align: boolean
}

export interface VisualBuildProvenance {
  buildId: string
  prgSha256: string
}

export interface VisualBaselineManifest {
  schemaVersion: 1
  name: string
  png: string
  sha256: string
  width: number
  height: number
  region: VisualRegion
  machine: MachineId
  videoStandard: VideoStandard
  cropMode: 'legacy' | 'standard'
  createdWithBuild: VisualBuildProvenance
  tolerance: VisualTolerance
  masks: VisualMask[]
  approvedAt: string
  approvedBy: string
}

export interface VisualBaselineView extends VisualBaselineManifest {
  pngPath: string
  manifestPath: string
}

export interface VisualCaptureSession {
  isRunning(): boolean
  pause(): Promise<void>
  resume(): Promise<void>
  frameAdvance(options: { count: number; align: boolean; resume: boolean }): Promise<{
    completed: boolean
    framesAdvanced: number
    breakpoint?: { checkpoint: number; pc: number }
  }>
  captureRegion(
    region: Region,
    options?: { crop?: 'legacy' | 'standard' }
  ): Promise<{ png: Buffer; width: number; height: number }>
}

export interface VisualDiffStore {
  write(kind: 'diffs', name: string, data: Buffer): Promise<ArtifactRef>
  pruneCaptures(): Promise<void>
}

export interface VisualApproveRequest {
  name: string
  region?: VisualRegion
  tolerance?: VisualToleranceInput
  masks?: VisualMask[]
  after?: { frames?: number; align?: boolean }
  force?: boolean
  crop?: 'standard' | 'legacy'
}

export interface VisualApproveDeps {
  projectDir: string
  capture: VisualCaptureSession
  build: BuildIdentity
  videoStandard: VideoStandard
  serverVersion: string
  now?: () => Date
  newId?: () => string
  approvedBy?: string
}

export interface VisualApproveResult {
  action: 'approve'
  ok: true
  build: BuildIdentity
  serverVersion: string
  machine: MachineId
  videoStandard: VideoStandard
  cropMode: 'legacy' | 'standard'
  name: string
  baseline: VisualBaselineView
  overwritten: boolean
  warnings: string[]
}

export interface VisualApproveOutcome {
  result: VisualApproveResult
  png: Buffer
}

export interface VisualCompareRequest {
  name: string
  region?: VisualRegion
  tolerance?: VisualToleranceInput
  masks?: VisualMask[]
  after?: { frames?: number; align?: boolean }
  force?: boolean
  requireSameBuild?: boolean
  includeDiff?: boolean
  exportPath?: string
  exportCurrent?: boolean
  overwrite?: boolean
}

export interface VisualExportedFile {
  path: string
  bytes: number
  sha256: string
}

export interface VisualMaskDiagnostic {
  index: number
  x: number
  y: number
  width: number
  height: number
  excludedPixels: number
  changedPixelsInsideMask: number
  maxChannelDelta: number
}

export interface VisualDiffResult extends DiffResult {
  maskDiagnostics: VisualMaskDiagnostic[]
}

export interface VisualExportOptions {
  exportPath?: string
  exportCurrent?: boolean
  overwrite?: boolean
}

export interface VisualExportPlan {
  relativeDirectory: string
  absoluteDirectory: string
  files: Array<'difference.png' | 'current.png'>
  overwrite: boolean
}

export interface VisualCompareDeps {
  projectDir: string
  store: Pick<ArtifactStore, 'write' | 'pruneCaptures'>
  capture: VisualCaptureSession
  build: BuildIdentity
  videoStandard: VideoStandard
  serverVersion: string
  newId?: () => string
}

export interface VisualCompareMetrics {
  changedPixels: number
  changedPercent: number
  totalPixels: number
  maxChannelDelta: number
  bbox: VisualRegion | null
  rows: number[]
  region: VisualRegion
  masks: VisualMaskDiagnostic[]
}

export interface VisualDiffInfo {
  path: string
  id: string
  bytes: number
  width: number
  height: number
  sha256: string
}

export interface VisualCompareResult {
  action: 'compare'
  ok: boolean
  pass: boolean
  build: BuildIdentity
  serverVersion: string
  machine: MachineId
  videoStandard: VideoStandard
  cropMode: 'legacy' | 'standard'
  name: string
  baseline: VisualBaselineView
  baselineBuild: VisualBuildProvenance
  current: {
    build: BuildIdentity
    sha256: string
    width: number
    height: number
  }
  metrics: VisualCompareMetrics
  thresholds: VisualTolerance
  masks: VisualMask[]
  diff?: VisualDiffInfo
  exportedFiles: VisualExportedFile[]
  warnings: string[]
}

export interface VisualCompareOutcome {
  result: VisualCompareResult
  currentPng: Buffer
  diffPng?: Buffer
}

export interface VisualListOutcome {
  baselines: VisualBaselineView[]
  warnings: string[]
}

export interface VisualDeleteOutcome {
  name: string
  deleted: { pngPath: string; manifestPath: string }
  warnings: string[]
}

export interface VisualInlineSelection {
  images: Array<{ data: string; mimeType: string }>
  omitted: boolean
  warnings: string[]
}

interface VisualDirectoryInfo {
  projectReal: string
  dirPath: string
  dirReal: string
}

interface LoadedBaseline {
  manifest: VisualBaselineManifest
  png: Buffer
  pngPath: string
  manifestPath: string
  view: VisualBaselineView
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

function sentence(message: string): string {
  const trimmed = message.trim()
  if (trimmed === '') return 'The visual regression operation failed.'
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`
}

function inlineErrorMessage(error: unknown): string {
  return sentence(errorMessage(error)).replace(/[.!?]+$/, '')
}

function formatPc(pc: number): string {
  return `$${pc.toString(16).padStart(4, '0')}`
}

async function lstatIfExists(path: string): Promise<Stats | null> {
  try {
    return await lstat(path)
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null
    throw error
  }
}

function isWithin(base: string, candidate: string): boolean {
  const rel = relative(base, candidate)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/** Validate a safe flat baseline name (`tests/visual/<name>.png` + `.json`). */
export function validateVisualName(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new Error('Visual baseline name must be a string.')
  }
  if (
    raw.length === 0 ||
    raw.length > MAX_VISUAL_NAME_LENGTH ||
    !SAFE_NAME_PATTERN.test(raw) ||
    raw.endsWith('.') ||
    /\.(?:png|json)$/i.test(raw)
  ) {
    throw new Error(
      `Visual baseline name "${raw}" is invalid; use 1-${MAX_VISUAL_NAME_LENGTH} characters ` +
        'from letters, digits, dot, underscore and dash, starting with a letter or digit and ' +
        'not ending in .png or .json.'
    )
  }
  return raw
}

/** Normalize optional deterministic timing; omit `after` to capture immediately. */
export function normalizeVisualAfter(input?: unknown): VisualAfter | undefined {
  if (input === undefined) return undefined
  if (!isRecord(input)) {
    throw new Error('Visual regression after must be an object with optional frames and align.')
  }
  for (const key of Object.keys(input)) {
    if (key !== 'frames' && key !== 'align') {
      throw new Error(
        `Visual regression after field "${key}" is not supported; use frames and align only.`
      )
    }
  }
  const frames = input.frames === undefined ? 0 : input.frames
  if (
    typeof frames !== 'number' ||
    !Number.isInteger(frames) ||
    frames < 0 ||
    frames > MAX_VISUAL_FRAMES
  ) {
    throw new Error(
      `Visual regression after frames must be an integer from 0 to ${MAX_VISUAL_FRAMES}.`
    )
  }
  const align = input.align === undefined ? true : input.align
  if (typeof align !== 'boolean') {
    throw new Error('Visual regression after align must be a boolean.')
  }
  return { frames, align }
}

function validateToleranceFields(input: Record<string, unknown>): Partial<VisualTolerance> {
  for (const key of Object.keys(input)) {
    if (key !== 'channelDelta' && key !== 'maxChangedPixels' && key !== 'maxPercent') {
      throw new Error(
        `Visual regression tolerance field "${key}" is not supported; use channelDelta, maxChangedPixels and maxPercent.`
      )
    }
  }
  const result: Partial<VisualTolerance> = {}
  if (input.channelDelta !== undefined) {
    if (
      typeof input.channelDelta !== 'number' ||
      !Number.isInteger(input.channelDelta) ||
      input.channelDelta < 0 ||
      input.channelDelta > 255
    ) {
      throw new Error('Visual regression tolerance channelDelta must be an integer from 0 to 255.')
    }
    result.channelDelta = input.channelDelta
  }
  if (input.maxChangedPixels !== undefined) {
    if (
      typeof input.maxChangedPixels !== 'number' ||
      !Number.isInteger(input.maxChangedPixels) ||
      input.maxChangedPixels < 0 ||
      input.maxChangedPixels > MAX_VISUAL_CHANGED_PIXELS
    ) {
      throw new Error(
        `Visual regression tolerance maxChangedPixels must be an integer from 0 to ${MAX_VISUAL_CHANGED_PIXELS}.`
      )
    }
    result.maxChangedPixels = input.maxChangedPixels
  }
  if (input.maxPercent !== undefined) {
    if (
      typeof input.maxPercent !== 'number' ||
      !Number.isFinite(input.maxPercent) ||
      input.maxPercent < 0 ||
      input.maxPercent > 100
    ) {
      throw new Error(
        'Visual regression tolerance maxPercent must be a finite number from 0 to 100.'
      )
    }
    result.maxPercent = input.maxPercent
  }
  return result
}

/** Normalize a tolerance input with zero defaults. */
export function normalizeVisualTolerance(input?: unknown): VisualTolerance {
  if (input === undefined) return { channelDelta: 0, maxChangedPixels: 0, maxPercent: 0 }
  if (!isRecord(input)) {
    throw new Error(
      'Visual regression tolerance must be an object with channelDelta, maxChangedPixels and maxPercent.'
    )
  }
  const provided = validateToleranceFields(input)
  return {
    channelDelta: provided.channelDelta ?? 0,
    maxChangedPixels: provided.maxChangedPixels ?? 0,
    maxPercent: provided.maxPercent ?? 0
  }
}

function validateToleranceOverride(input: unknown): Partial<VisualTolerance> {
  if (!isRecord(input)) {
    throw new Error(
      'Visual regression tolerance must be an object with channelDelta, maxChangedPixels and maxPercent.'
    )
  }
  return validateToleranceFields(input)
}

/** Validate a region rectangle inside the 320x200 VIC-II display. */
export function validateVisualRegion(
  input: unknown,
  label = 'Visual regression region'
): VisualRegion {
  if (!isRecord(input)) {
    throw new Error(`${label} must be an object with integer x, y, width and height.`)
  }
  for (const key of Object.keys(input)) {
    if (key !== 'x' && key !== 'y' && key !== 'width' && key !== 'height') {
      throw new Error(`${label} field "${key}" is not supported; use x, y, width and height only.`)
    }
  }
  const { x, y, width, height } = input
  if (
    typeof x !== 'number' ||
    typeof y !== 'number' ||
    typeof width !== 'number' ||
    typeof height !== 'number' ||
    !Number.isInteger(x) ||
    !Number.isInteger(y) ||
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    x < 0 ||
    y < 0 ||
    width < 1 ||
    height < 1
  ) {
    throw new Error(
      `${label} coordinates must be integers with x and y at least 0 and width and height at least 1.`
    )
  }
  if (x + width > DISPLAY_WIDTH || y + height > DISPLAY_HEIGHT) {
    throw new Error(
      `${label} must fit within the 320x200 display (x + width <= 320, y + height <= 200).`
    )
  }
  return { x, y, width, height }
}

/** Validate image-local mask rectangles against the captured image dimensions. */
export function validateVisualMasks(input: unknown, width: number, height: number): VisualMask[] {
  if (!Array.isArray(input)) {
    throw new Error('Visual regression masks must be an array of {x,y,width,height} rectangles.')
  }
  if (input.length > MAX_VISUAL_MASKS) {
    throw new Error(`Visual regression supports at most ${MAX_VISUAL_MASKS} masks.`)
  }
  return input.map((mask, index) => {
    const position = index + 1
    if (!isRecord(mask)) {
      throw new Error(
        `Visual regression mask ${position} must be an object with integer x, y, width and height.`
      )
    }
    for (const key of Object.keys(mask)) {
      if (key !== 'x' && key !== 'y' && key !== 'width' && key !== 'height') {
        throw new Error(
          `Visual regression mask ${position} field "${key}" is not supported; use x, y, width and height only.`
        )
      }
    }
    const { x, y, width: maskWidth, height: maskHeight } = mask
    if (
      typeof x !== 'number' ||
      typeof y !== 'number' ||
      typeof maskWidth !== 'number' ||
      typeof maskHeight !== 'number' ||
      !Number.isInteger(x) ||
      !Number.isInteger(y) ||
      !Number.isInteger(maskWidth) ||
      !Number.isInteger(maskHeight) ||
      x < 0 ||
      y < 0 ||
      maskWidth < 1 ||
      maskHeight < 1
    ) {
      throw new Error(
        `Visual regression mask ${position} must use integer x/y >= 0 and width/height >= 1.`
      )
    }
    if (x + maskWidth > width || y + maskHeight > height) {
      throw new Error(
        `Visual regression mask ${position} must fit inside the ${width}x${height} image ` +
          `(x + width <= ${width}, y + height <= ${height}).`
      )
    }
    return { x, y, width: maskWidth, height: maskHeight }
  })
}

function validateManifestTolerance(raw: unknown, name: string): VisualTolerance {
  if (!isRecord(raw)) {
    throw new Error(
      `Baseline manifest "${name}.json" tolerance must include channelDelta, maxChangedPixels and maxPercent; re-approve the baseline.`
    )
  }
  for (const key of ['channelDelta', 'maxChangedPixels', 'maxPercent']) {
    if (!(key in raw) || raw[key] === undefined) {
      throw new Error(
        `Baseline manifest "${name}.json" tolerance must include channelDelta, maxChangedPixels and maxPercent; re-approve the baseline.`
      )
    }
  }
  try {
    return normalizeVisualTolerance(raw)
  } catch (error) {
    throw new Error(
      `Baseline manifest "${name}.json" tolerance is invalid (${inlineErrorMessage(error)}); re-approve the baseline.`,
      { cause: error }
    )
  }
}

function validateManifestBuild(raw: unknown, name: string): VisualBuildProvenance {
  if (!isRecord(raw)) {
    throw new Error(
      `Baseline manifest "${name}.json" createdWithBuild must include buildId and prgSha256; re-approve the baseline.`
    )
  }
  for (const key of Object.keys(raw)) {
    if (key !== 'buildId' && key !== 'prgSha256') {
      throw new Error(
        `Baseline manifest "${name}.json" createdWithBuild field "${key}" is not supported; re-approve the baseline.`
      )
    }
  }
  if (
    typeof raw.buildId !== 'string' ||
    !SHA256_PATTERN.test(raw.buildId) ||
    typeof raw.prgSha256 !== 'string' ||
    !SHA256_PATTERN.test(raw.prgSha256)
  ) {
    throw new Error(
      `Baseline manifest "${name}.json" createdWithBuild must contain 64-character lowercase buildId and prgSha256 values; re-approve the baseline.`
    )
  }
  return { buildId: raw.buildId, prgSha256: raw.prgSha256 }
}

/** Validate every field of a schemaVersion 1 baseline manifest. */
export function parseVisualManifest(raw: unknown, expectedName: string): VisualBaselineManifest {
  const name = validateVisualName(expectedName)
  if (!isRecord(raw)) {
    throw new Error(
      `Baseline manifest "${name}.json" must be a JSON object; re-approve the baseline.`
    )
  }
  for (const key of Object.keys(raw)) {
    if (!MANIFEST_KEYS.has(key)) {
      throw new Error(
        `Baseline manifest "${name}.json" contains unsupported field "${key}"; re-approve the baseline.`
      )
    }
  }
  if (raw.schemaVersion !== 1) {
    throw new Error(
      `Baseline manifest "${name}.json" must use schemaVersion 1; re-approve the baseline.`
    )
  }
  if (raw.name !== name) {
    throw new Error(
      `Baseline manifest "${name}.json" name must be "${name}"; fix the manifest or re-approve the baseline.`
    )
  }
  const expectedPng = `${name}.png`
  if (typeof raw.png !== 'string' || raw.png !== expectedPng) {
    throw new Error(
      `Baseline manifest "${name}.json" png path must be the confined relative file "${expectedPng}" inside tests/visual; re-approve the baseline.`
    )
  }
  if (typeof raw.sha256 !== 'string' || !SHA256_PATTERN.test(raw.sha256)) {
    throw new Error(
      `Baseline manifest "${name}.json" sha256 must be 64 lowercase hexadecimal characters; re-approve the baseline.`
    )
  }
  let region: VisualRegion
  try {
    region = validateVisualRegion(raw.region, `Baseline manifest "${name}" region`)
  } catch (error) {
    throw new Error(sentence(errorMessage(error)), { cause: error })
  }
  if (
    typeof raw.width !== 'number' ||
    typeof raw.height !== 'number' ||
    !Number.isInteger(raw.width) ||
    !Number.isInteger(raw.height) ||
    raw.width !== region.width ||
    raw.height !== region.height
  ) {
    throw new Error(
      `Baseline manifest "${name}.json" width/height ${String(raw.width)}x${String(raw.height)} must match its region ${region.width}x${region.height}; re-approve the baseline.`
    )
  }
  if (typeof raw.machine !== 'string' || !MACHINES.has(raw.machine as MachineId)) {
    throw new Error(`Baseline manifest "${name}.json" machine is invalid; re-approve the baseline.`)
  }
  if (raw.videoStandard !== 'PAL' && raw.videoStandard !== 'NTSC') {
    throw new Error(
      `Baseline manifest "${name}.json" videoStandard must be PAL or NTSC; re-approve the baseline.`
    )
  }
  let cropMode: 'legacy' | 'standard'
  if (raw.cropMode === undefined) {
    cropMode = 'legacy'
  } else if (raw.cropMode === 'legacy' || raw.cropMode === 'standard') {
    cropMode = raw.cropMode
  } else {
    throw new Error(
      `Baseline manifest "${name}.json" cropMode must be legacy or standard; re-approve the baseline.`
    )
  }
  const createdWithBuild = validateManifestBuild(raw.createdWithBuild, name)
  const tolerance = validateManifestTolerance(raw.tolerance, name)
  let masks: VisualMask[]
  try {
    masks = validateVisualMasks(raw.masks, raw.width, raw.height)
  } catch (error) {
    throw new Error(
      `Baseline manifest "${name}.json" masks are invalid (${inlineErrorMessage(error)}); re-approve the baseline.`,
      { cause: error }
    )
  }
  if (
    typeof raw.approvedAt !== 'string' ||
    raw.approvedAt.trim() === '' ||
    Number.isNaN(Date.parse(raw.approvedAt))
  ) {
    throw new Error(
      `Baseline manifest "${name}.json" approvedAt must be an ISO timestamp; re-approve the baseline.`
    )
  }
  if (typeof raw.approvedBy !== 'string' || raw.approvedBy.trim() === '') {
    throw new Error(
      `Baseline manifest "${name}.json" approvedBy must be a non-empty string; re-approve the baseline.`
    )
  }
  return {
    schemaVersion: 1,
    name,
    png: expectedPng,
    sha256: raw.sha256,
    width: raw.width,
    height: raw.height,
    region,
    machine: raw.machine as MachineId,
    videoStandard: raw.videoStandard,
    cropMode,
    createdWithBuild,
    tolerance,
    masks,
    approvedAt: raw.approvedAt,
    approvedBy: raw.approvedBy
  }
}

async function inspectDirectoryComponent(
  projectReal: string,
  path: string,
  label: string,
  create: boolean
): Promise<'missing' | 'exists'> {
  let info = await lstatIfExists(path)
  if (!info) {
    if (!create) return 'missing'
    try {
      await mkdir(path, { mode: DIRECTORY_MODE })
      await chmod(path, DIRECTORY_MODE).catch(() => undefined)
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') throw error
    }
    info = await lstatIfExists(path)
    if (!info) {
      throw new Error(
        `Could not create visual baseline directory "${label}"; check project permissions and retry.`
      )
    }
  }
  if (info.isSymbolicLink()) {
    throw new Error(
      `Visual baseline directory "${label}" uses a symlink, which is not allowed; remove the symlink and retry.`
    )
  }
  if (!info.isDirectory()) {
    throw new Error(
      `Visual baseline path "${label}" must be a directory; remove or rename the conflicting file and retry.`
    )
  }
  const real = await realpath(path)
  if (!isWithin(projectReal, real)) {
    throw new Error(
      `Visual baseline directory "${label}" resolves outside the project directory; use a confined project directory and retry.`
    )
  }
  return 'exists'
}

async function locateVisualDirectory(
  projectDir: string,
  create: boolean
): Promise<VisualDirectoryInfo | null> {
  const projectLexical = resolve(projectDir)
  let projectReal: string
  try {
    projectReal = await realpath(projectLexical)
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      if (create) {
        throw new Error(
          `Project directory "${projectDir}" does not exist; open the project before saving visual baselines.`,
          { cause: error }
        )
      }
      return null
    }
    throw new Error(
      `Could not resolve project directory "${projectDir}" (${inlineErrorMessage(error)}).`,
      { cause: error }
    )
  }
  const testsPath = join(projectLexical, 'tests')
  const visualPath = join(testsPath, 'visual')
  const testsState = await inspectDirectoryComponent(projectReal, testsPath, 'tests', create)
  if (testsState === 'missing') return null
  const visualState = await inspectDirectoryComponent(
    projectReal,
    visualPath,
    VISUAL_DIRECTORY,
    create
  )
  if (visualState === 'missing') return null
  const dirReal = await realpath(visualPath)
  if (!isWithin(projectReal, dirReal)) {
    throw new Error(
      `Visual baseline directory "${VISUAL_DIRECTORY}" resolves outside the project directory; use a confined project directory and retry.`
    )
  }
  return { projectReal, dirPath: visualPath, dirReal }
}

async function inspectBaselineTarget(
  path: string,
  dirReal: string,
  label: string
): Promise<Stats | null> {
  const info = await lstatIfExists(path)
  if (!info) return null
  if (info.isSymbolicLink()) {
    throw new Error(
      `Baseline file "${label}" uses a symlink, which is not allowed; remove the symlink and retry.`
    )
  }
  if (!info.isFile()) {
    throw new Error(
      `Baseline path "${label}" exists but is not a regular file; remove it and retry.`
    )
  }
  const real = await realpath(path)
  if (!isWithin(dirReal, real)) {
    throw new Error(`Baseline file "${label}" resolves outside tests/visual; remove it and retry.`)
  }
  return info
}

function baselineLabel(name: string, extension: 'json' | 'png'): string {
  return `${VISUAL_DIRECTORY}/${name}.${extension}`
}

async function loadBaselineFromDirectory(
  dirInfo: VisualDirectoryInfo,
  name: string
): Promise<LoadedBaseline> {
  const pngPath = join(dirInfo.dirPath, `${name}.png`)
  const manifestPath = join(dirInfo.dirPath, `${name}.json`)
  const pngLabel = baselineLabel(name, 'png')
  const manifestLabel = baselineLabel(name, 'json')
  const pngStat = await inspectBaselineTarget(pngPath, dirInfo.dirReal, pngLabel)
  const manifestStat = await inspectBaselineTarget(manifestPath, dirInfo.dirReal, manifestLabel)
  if (!pngStat && !manifestStat) {
    throw new Error(
      `Visual baseline "${name}" was not found in tests/visual; run visual_regression approve to create it.`
    )
  }
  if (!manifestStat) {
    throw new Error(
      `Baseline "${name}" manifest "${manifestLabel}" is missing; re-approve or delete the baseline.`
    )
  }
  let text: string
  try {
    text = await readFile(manifestPath, 'utf8')
  } catch (error) {
    throw new Error(
      `Could not read baseline manifest "${manifestLabel}" (${inlineErrorMessage(error)}); fix its permissions or re-approve the baseline.`,
      { cause: error }
    )
  }
  let raw: unknown
  try {
    raw = JSON.parse(text) as unknown
  } catch (error) {
    throw new Error(
      `Baseline manifest "${manifestLabel}" contains invalid JSON; re-approve the baseline.`,
      { cause: error }
    )
  }
  const manifest = parseVisualManifest(raw, name)
  if (!pngStat) {
    throw new Error(
      `Baseline "${name}" PNG "${pngLabel}" is missing; re-approve or delete the baseline.`
    )
  }
  let png: Buffer
  try {
    png = await readFile(pngPath)
  } catch (error) {
    throw new Error(
      `Could not read baseline PNG "${pngLabel}" (${inlineErrorMessage(error)}); fix its permissions or re-approve the baseline.`,
      { cause: error }
    )
  }
  if (sha256Hex(png) !== manifest.sha256) {
    throw new Error(
      `Baseline "${name}" PNG sha256 does not match its manifest; re-approve the baseline or restore the matching PNG.`
    )
  }
  let decoded: PNG
  try {
    decoded = PNG.sync.read(png)
  } catch (error) {
    throw new Error(
      `Baseline "${name}" PNG "${pngLabel}" is not a valid PNG; re-approve the baseline.`,
      { cause: error }
    )
  }
  if (decoded.width !== manifest.width || decoded.height !== manifest.height) {
    throw new Error(
      `Baseline "${name}" PNG dimensions ${decoded.width}x${decoded.height} do not match manifest dimensions ${manifest.width}x${manifest.height}; re-approve the baseline.`
    )
  }
  const view: VisualBaselineView = { ...manifest, pngPath, manifestPath }
  return { manifest, png, pngPath, manifestPath, view }
}

/** Validate masked diff semantics on top of `diffPng`; masks are image-local. */
export async function diffVisualPng(
  before: Buffer,
  after: Buffer,
  options: { channelDelta: number; masks: VisualMask[]; includeDiff: boolean }
): Promise<VisualDiffResult> {
  if (
    typeof options.channelDelta !== 'number' ||
    !Number.isInteger(options.channelDelta) ||
    options.channelDelta < 0 ||
    options.channelDelta > 255
  ) {
    throw new Error('Visual regression channelDelta must be an integer from 0 to 255.')
  }
  if (!Array.isArray(options.masks)) {
    throw new Error('Visual regression masks must be an array of {x,y,width,height} rectangles.')
  }
  if (options.masks.length === 0) {
    const result = await diffPng(before, after, options.channelDelta, options.includeDiff)
    return { ...result, maskDiagnostics: [] }
  }

  let beforePng: PNG
  let afterPng: PNG
  try {
    beforePng = PNG.sync.read(before)
  } catch (error) {
    throw new Error('The before image is not a valid PNG.', { cause: error })
  }
  try {
    afterPng = PNG.sync.read(after)
  } catch (error) {
    throw new Error('The after image is not a valid PNG.', { cause: error })
  }
  if (beforePng.width !== afterPng.width || beforePng.height !== afterPng.height) {
    throw new Error(
      `The before and after images must have equal dimensions, but they are ` +
        `${beforePng.width}x${beforePng.height} and ${afterPng.width}x${afterPng.height}.`
    )
  }
  const masks = validateVisualMasks(options.masks, afterPng.width, afterPng.height)
  const maskDiagnostics: VisualMaskDiagnostic[] = masks.map((mask, index) => {
    let changedPixelsInsideMask = 0
    let maxChannelDelta = 0
    for (let y = mask.y; y < mask.y + mask.height; y += 1) {
      for (let x = mask.x; x < mask.x + mask.width; x += 1) {
        const offset = (y * afterPng.width + x) * 4
        const delta = Math.max(
          Math.abs((beforePng.data[offset] ?? 0) - (afterPng.data[offset] ?? 0)),
          Math.abs((beforePng.data[offset + 1] ?? 0) - (afterPng.data[offset + 1] ?? 0)),
          Math.abs((beforePng.data[offset + 2] ?? 0) - (afterPng.data[offset + 2] ?? 0))
        )
        if (delta > maxChannelDelta) maxChannelDelta = delta
        if (delta > options.channelDelta) changedPixelsInsideMask += 1
      }
    }
    return {
      index,
      x: mask.x,
      y: mask.y,
      width: mask.width,
      height: mask.height,
      excludedPixels: mask.width * mask.height,
      changedPixelsInsideMask,
      maxChannelDelta
    }
  })
  const maskedAfter = Buffer.from(afterPng.data)
  for (const mask of masks) {
    for (let y = mask.y; y < mask.y + mask.height; y += 1) {
      for (let x = mask.x; x < mask.x + mask.width; x += 1) {
        const offset = (y * afterPng.width + x) * 4
        maskedAfter[offset] = beforePng.data[offset] ?? 0
        maskedAfter[offset + 1] = beforePng.data[offset + 1] ?? 0
        maskedAfter[offset + 2] = beforePng.data[offset + 2] ?? 0
        maskedAfter[offset + 3] = beforePng.data[offset + 3] ?? 0xff
      }
    }
  }
  const sanitized = new PNG({ width: afterPng.width, height: afterPng.height })
  maskedAfter.copy(sanitized.data)
  const diff = await diffPng(
    before,
    PNG.sync.write(sanitized),
    options.channelDelta,
    options.includeDiff
  )
  return { ...diff, maskDiagnostics }
}

/** Pass only when both changed-pixel and changed-percent limits are respected. */
export function visualDiffPass(
  metrics: { changedPixels: number; changedPercent: number },
  tolerance: VisualTolerance
): boolean {
  return (
    metrics.changedPixels <= tolerance.maxChangedPixels &&
    metrics.changedPercent <= tolerance.maxPercent
  )
}

/** Reject live capture on machines without a VIC-II display before any command. */
export function assertVisualCaptureSupported(machine: MachineId): void {
  if (!machineProfile(machine, 'PAL').supportsVicII) {
    throw new Error(
      `Visual regression live capture is not supported on ${machine}; it requires a VIC-II display (C64 or C128).`
    )
  }
}

async function assertSafeExistingExportTree(
  directory: string,
  relativeLabel: string
): Promise<void> {
  const entries = await readdir(directory, { withFileTypes: true })
  for (const entry of entries) {
    const path = join(directory, entry.name)
    const info = await lstatIfExists(path)
    if (!info) continue
    if (info.isSymbolicLink()) {
      throw new Error(
        `Visual regression export directory "${relativeLabel}" contains a symlink ("${entry.name}"), which is not allowed; remove the symlink and retry.`
      )
    }
    if (info.isDirectory()) {
      await assertSafeExistingExportTree(path, `${relativeLabel}/${entry.name}`)
      continue
    }
    if (!info.isFile()) {
      throw new Error(
        `Visual regression export directory "${relativeLabel}" contains a non-regular entry ("${entry.name}"), which is not allowed; remove it and retry.`
      )
    }
  }
}

/**
 * Validate and preflight a project-relative compare export directory before
 * any capture or artifact side effect. Returns null when no export is requested.
 */
export async function preflightVisualExport(
  projectDir: string,
  options: VisualExportOptions
): Promise<VisualExportPlan | null> {
  if (options.exportCurrent !== undefined && typeof options.exportCurrent !== 'boolean') {
    throw new Error('Visual regression exportCurrent must be a boolean.')
  }
  if (options.overwrite !== undefined && typeof options.overwrite !== 'boolean') {
    throw new Error('Visual regression overwrite must be a boolean.')
  }
  const exportCurrent = options.exportCurrent === true
  const overwrite = options.overwrite === true
  if (options.exportPath === undefined) {
    if (exportCurrent) throw new Error('Visual regression exportCurrent requires exportPath.')
    if (overwrite) throw new Error('Visual regression overwrite requires exportPath.')
    return null
  }
  if (typeof options.exportPath !== 'string' || options.exportPath.length === 0) {
    throw new Error('Visual regression exportPath must be a non-empty relative directory path.')
  }
  const directory = await preflightProjectPath(projectDir, options.exportPath, {
    expected: 'directory',
    allowExisting: true
  })
  const files: Array<'difference.png' | 'current.png'> = [
    'difference.png',
    ...(exportCurrent ? (['current.png'] as const) : [])
  ]
  for (const file of files) {
    await preflightProjectPath(projectDir, `${directory.relative}/${file}`, {
      expected: 'file',
      allowExisting: overwrite
    })
  }
  if ((await lstatIfExists(directory.absolute)) !== null) {
    await assertSafeExistingExportTree(directory.absolute, directory.relative)
  }
  return {
    relativeDirectory: directory.relative,
    absoluteDirectory: directory.absolute,
    files,
    overwrite
  }
}

async function captureDeterministicFrame(
  capture: VisualCaptureSession,
  after: VisualAfter | undefined,
  region: VisualRegion,
  cropMode: 'legacy' | 'standard'
): Promise<{ png: Buffer; width: number; height: number }> {
  const wasRunning = capture.isRunning()
  let paused = false
  let failed = false
  try {
    if (wasRunning) {
      await capture.pause()
      paused = true
    }
    if (after !== undefined) {
      if (after.frames === 0) {
        const aligned = await capture.frameAdvance({
          count: 0,
          align: after.align,
          resume: false
        })
        if (!aligned.completed) {
          const at = aligned.breakpoint
            ? ` at checkpoint ${aligned.breakpoint.checkpoint} (PC ${formatPc(aligned.breakpoint.pc)})`
            : ''
          throw new Error(
            `Visual regression could not align to the frame boundary${at}; remove the stop or resume past it and retry.`
          )
        }
      } else {
        let remaining = after.frames
        let first = true
        while (remaining > 0) {
          const chunk = Math.min(1000, remaining)
          const step = await capture.frameAdvance({
            count: chunk,
            align: first ? after.align : false,
            resume: false
          })
          if (!step.completed || step.framesAdvanced !== chunk) {
            const at = step.breakpoint
              ? ` at checkpoint ${step.breakpoint.checkpoint} (PC ${formatPc(step.breakpoint.pc)})`
              : ''
            throw new Error(
              `Visual regression could not advance ${chunk} frames${at}; remove the stop or resume past it and retry.`
            )
          }
          remaining -= chunk
          first = false
        }
      }
    }
    const captured = await capture.captureRegion({ ...region, scale: 1 }, { crop: cropMode })
    if (captured.width !== region.width || captured.height !== region.height) {
      throw new Error(
        `Visual regression captured PNG dimensions ${captured.width}x${captured.height} do not match the region ${region.width}x${region.height}; retry the capture.`
      )
    }
    return captured
  } catch (error) {
    failed = true
    throw error
  } finally {
    if (wasRunning && paused) {
      if (failed) await capture.resume().catch(() => undefined)
      else await capture.resume()
    }
  }
}

/** Approve a deterministic live capture into `tests/visual/<name>.png + .json`. */
export async function approveVisualRegression(
  request: VisualApproveRequest,
  deps: VisualApproveDeps
): Promise<VisualApproveOutcome> {
  const name = validateVisualName(request.name)
  const region =
    request.region === undefined
      ? { ...DEFAULT_VISUAL_REGION }
      : validateVisualRegion(request.region)
  const tolerance = normalizeVisualTolerance(request.tolerance)
  const masks =
    request.masks === undefined
      ? []
      : validateVisualMasks(request.masks, region.width, region.height)
  const after = normalizeVisualAfter(request.after)
  const cropMode = request.crop ?? 'standard'
  if (cropMode !== 'standard' && cropMode !== 'legacy') {
    throw new Error('Visual regression approve crop must be standard or legacy.')
  }
  assertVisualCaptureSupported(deps.build.machine)

  const pngLabel = baselineLabel(name, 'png')
  const manifestLabel = baselineLabel(name, 'json')
  const preflightDir = await locateVisualDirectory(deps.projectDir, false)
  if (preflightDir) {
    const pngPath = join(preflightDir.dirPath, `${name}.png`)
    const manifestPath = join(preflightDir.dirPath, `${name}.json`)
    const existingPng = await inspectBaselineTarget(pngPath, preflightDir.dirReal, pngLabel)
    const existingManifest = await inspectBaselineTarget(
      manifestPath,
      preflightDir.dirReal,
      manifestLabel
    )
    if ((existingPng || existingManifest) && request.force !== true) {
      throw new Error(
        `Visual baseline "${name}" already exists in tests/visual; pass force:true to overwrite it.`
      )
    }
  }

  const captured = await captureDeterministicFrame(deps.capture, after, region, cropMode)
  let decoded: PNG
  try {
    decoded = PNG.sync.read(captured.png)
  } catch (error) {
    throw new Error('Visual regression capture did not return a valid PNG; retry the capture.', {
      cause: error
    })
  }
  if (decoded.width !== region.width || decoded.height !== region.height) {
    throw new Error(
      `Visual regression captured PNG dimensions ${decoded.width}x${decoded.height} do not match the region ${region.width}x${region.height}; retry the capture.`
    )
  }

  const now = deps.now ?? (() => new Date())
  const manifest: VisualBaselineManifest = {
    schemaVersion: 1,
    name,
    png: `${name}.png`,
    sha256: sha256Hex(captured.png),
    width: region.width,
    height: region.height,
    region,
    machine: deps.build.machine,
    videoStandard: deps.videoStandard,
    cropMode,
    createdWithBuild: {
      buildId: deps.build.buildId,
      prgSha256: deps.build.prgSha256
    },
    tolerance,
    masks,
    approvedAt: now().toISOString(),
    approvedBy: deps.approvedBy ?? 'local'
  }
  const manifestData = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8')

  const dirInfo = await locateVisualDirectory(deps.projectDir, true)
  if (!dirInfo) {
    throw new Error(
      `Could not create the visual baseline directory "${VISUAL_DIRECTORY}"; check project permissions and retry.`
    )
  }
  const pngPath = join(dirInfo.dirPath, `${name}.png`)
  const manifestPath = join(dirInfo.dirPath, `${name}.json`)
  const existingPng = await inspectBaselineTarget(pngPath, dirInfo.dirReal, pngLabel)
  const existingManifest = await inspectBaselineTarget(manifestPath, dirInfo.dirReal, manifestLabel)
  if ((existingPng || existingManifest) && request.force !== true) {
    throw new Error(
      `Visual baseline "${name}" already exists in tests/visual; pass force:true to overwrite it.`
    )
  }
  const overwritten = Boolean(existingPng || existingManifest)
  try {
    await writeConfinedDirectoryExport(
      deps.projectDir,
      VISUAL_DIRECTORY,
      [
        { path: `${name}.png`, bytes: captured.png },
        { path: `${name}.json`, bytes: manifestData }
      ],
      { overwrite: request.force === true }
    )
  } catch (error) {
    if (error instanceof Error && /already exists/i.test(error.message) && request.force !== true) {
      throw new Error(
        `Visual baseline "${name}" already exists in tests/visual; pass force:true to overwrite it.`,
        { cause: error }
      )
    }
    if (
      error instanceof Error &&
      /^(?:Visual baseline|Baseline path|Baseline file|Baseline )/.test(error.message)
    ) {
      throw error
    }
    throw new Error(
      `Could not write visual baseline "${name}" (${inlineErrorMessage(error)}); check permissions and retry.`,
      { cause: error }
    )
  }

  const view: VisualBaselineView = { ...manifest, pngPath, manifestPath }
  return {
    result: {
      action: 'approve',
      ok: true,
      build: deps.build,
      serverVersion: deps.serverVersion,
      machine: deps.build.machine,
      videoStandard: deps.videoStandard,
      cropMode,
      name,
      baseline: view,
      overwritten,
      warnings: []
    },
    png: captured.png
  }
}

/** Compare the live deterministic capture against an approved baseline. */
export async function compareVisualRegression(
  request: VisualCompareRequest,
  deps: VisualCompareDeps
): Promise<VisualCompareOutcome> {
  if (Object.prototype.hasOwnProperty.call(request as unknown as Record<string, unknown>, 'crop')) {
    throw new Error(
      'Visual regression compare has no crop override; the baseline cropMode is always used. Re-approve with crop if needed.'
    )
  }
  const name = validateVisualName(request.name)
  const requestedRegion =
    request.region === undefined ? undefined : validateVisualRegion(request.region)
  const after = normalizeVisualAfter(request.after)
  const toleranceOverride =
    request.tolerance === undefined ? {} : validateToleranceOverride(request.tolerance)
  if (request.masks !== undefined) {
    validateVisualMasks(request.masks, DISPLAY_WIDTH, DISPLAY_HEIGHT)
  }
  assertVisualCaptureSupported(deps.build.machine)
  const exportPlan = await preflightVisualExport(deps.projectDir, {
    ...(request.exportPath !== undefined ? { exportPath: request.exportPath } : {}),
    ...(request.exportCurrent !== undefined ? { exportCurrent: request.exportCurrent } : {}),
    ...(request.overwrite !== undefined ? { overwrite: request.overwrite } : {})
  })

  const dirInfo = await locateVisualDirectory(deps.projectDir, false)
  if (!dirInfo) {
    throw new Error(
      `Visual baseline "${name}" was not found in tests/visual; run visual_regression approve to create it.`
    )
  }
  const loaded = await loadBaselineFromDirectory(dirInfo, name)
  const { manifest, png: baselinePng, view } = loaded

  if (
    requestedRegion !== undefined &&
    (requestedRegion.x !== manifest.region.x ||
      requestedRegion.y !== manifest.region.y ||
      requestedRegion.width !== manifest.region.width ||
      requestedRegion.height !== manifest.region.height)
  ) {
    throw new Error(
      `Visual regression region override does not match baseline "${name}" region ` +
        `${manifest.region.x},${manifest.region.y} ${manifest.region.width}x${manifest.region.height}; omit region or match the manifest.`
    )
  }

  const masks =
    request.masks === undefined
      ? manifest.masks
      : validateVisualMasks(request.masks, manifest.width, manifest.height)
  const thresholds: VisualTolerance = { ...manifest.tolerance, ...toleranceOverride }
  const warnings: string[] = []

  if (manifest.machine !== deps.build.machine) {
    if (request.force !== true) {
      throw new Error(
        `Baseline "${name}" was approved on machine "${manifest.machine}", but the current machine is "${deps.build.machine}"; pass force:true to compare anyway.`
      )
    }
    warnings.push(
      `Baseline "${name}" machine "${manifest.machine}" differs from the current machine "${deps.build.machine}"; compared anyway because force is true.`
    )
  }
  if (manifest.videoStandard !== deps.videoStandard) {
    if (request.force !== true) {
      throw new Error(
        `Baseline "${name}" was approved for video standard "${manifest.videoStandard}", but the current video standard is "${deps.videoStandard}"; pass force:true to compare anyway.`
      )
    }
    warnings.push(
      `Baseline "${name}" video standard "${manifest.videoStandard}" differs from the current "${deps.videoStandard}"; compared anyway because force is true.`
    )
  }
  if (
    request.requireSameBuild === true &&
    (manifest.createdWithBuild.buildId !== deps.build.buildId ||
      manifest.createdWithBuild.prgSha256 !== deps.build.prgSha256)
  ) {
    throw new Error(
      `Baseline "${name}" was created with build "${manifest.createdWithBuild.buildId}", not the current build "${deps.build.buildId}"; re-approve the baseline or omit requireSameBuild.`
    )
  }

  const includeDiff = request.includeDiff !== false
  const renderDiff = includeDiff || exportPlan !== null
  const captured = await captureDeterministicFrame(
    deps.capture,
    after,
    manifest.region,
    manifest.cropMode
  )
  if (captured.width !== manifest.width || captured.height !== manifest.height) {
    throw new Error(
      `Visual regression captured PNG dimensions ${captured.width}x${captured.height} do not match baseline "${name}" manifest dimensions ${manifest.width}x${manifest.height}; retry the capture.`
    )
  }
  const diff = await diffVisualPng(baselinePng, captured.png, {
    channelDelta: thresholds.channelDelta,
    masks,
    includeDiff: renderDiff
  })
  const metrics: VisualCompareMetrics = {
    changedPixels: diff.changedPixels,
    changedPercent: diff.percent,
    totalPixels: diff.totalPixels,
    maxChannelDelta: diff.maxChannelDelta,
    bbox: diff.boundingBox,
    rows: diff.rows,
    region: { ...manifest.region },
    masks: diff.maskDiagnostics
  }
  const pass = visualDiffPass(metrics, thresholds)

  let exportedFiles: VisualExportedFile[] = []
  if (exportPlan !== null) {
    if (!diff.diffPng) {
      throw new Error(
        `Visual regression did not render a diff image for baseline "${name}"; retry the compare.`
      )
    }
    const exportFiles: Array<{ path: 'difference.png' | 'current.png'; bytes: Buffer }> = [
      { path: 'difference.png', bytes: diff.diffPng }
    ]
    if (exportPlan.files.includes('current.png')) {
      exportFiles.push({ path: 'current.png', bytes: captured.png })
    }
    const written = await writeConfinedDirectoryExport(
      deps.projectDir,
      exportPlan.relativeDirectory,
      exportFiles,
      { overwrite: exportPlan.overwrite }
    )
    if (written.length !== exportFiles.length) {
      throw new Error(
        `Visual regression export for baseline "${name}" returned an unexpected file count; retry the compare.`
      )
    }
    exportedFiles = exportFiles.map((file, index) => {
      const entry = written[index]
      if (!entry) {
        throw new Error(
          `Visual regression export for baseline "${name}" is missing metadata for "${file.path}"; retry the compare.`
        )
      }
      return {
        path: `${exportPlan.relativeDirectory}/${file.path}`,
        bytes: entry.bytes,
        sha256: entry.sha256
      }
    })
  }

  let diffInfo: VisualDiffInfo | undefined
  if (includeDiff) {
    if (!diff.diffPng) {
      throw new Error(
        `Visual regression did not render a diff image for baseline "${name}"; retry the compare.`
      )
    }
    const diffSha = sha256Hex(diff.diffPng)
    const fileName = `visual-${name}-${diffSha.slice(0, 16)}.png`
    const stored = await deps.store.write('diffs', fileName, diff.diffPng)
    // Pruning is housekeeping: a failure must not discard the stored diff.
    try {
      await deps.store.pruneCaptures()
    } catch {
      // Best effort.
    }
    diffInfo = {
      path: stored.path,
      id: stored.id,
      bytes: stored.bytes,
      width: manifest.width,
      height: manifest.height,
      sha256: diffSha
    }
  }

  const result: VisualCompareResult = {
    action: 'compare',
    ok: pass,
    pass,
    build: deps.build,
    serverVersion: deps.serverVersion,
    machine: deps.build.machine,
    videoStandard: deps.videoStandard,
    cropMode: manifest.cropMode,
    name,
    baseline: view,
    baselineBuild: manifest.createdWithBuild,
    current: {
      build: deps.build,
      sha256: sha256Hex(captured.png),
      width: captured.width,
      height: captured.height
    },
    metrics,
    thresholds,
    masks,
    ...(diffInfo !== undefined ? { diff: diffInfo } : {}),
    exportedFiles,
    warnings
  }
  return {
    result,
    currentPng: captured.png,
    ...(diff.diffPng !== undefined ? { diffPng: diff.diffPng } : {})
  }
}

/** List valid baselines under `tests/visual`, warning about corrupt or stray files. */
export async function listVisualBaselines(projectDir: string): Promise<VisualListOutcome> {
  const dirInfo = await locateVisualDirectory(projectDir, false)
  if (!dirInfo) return { baselines: [], warnings: [] }
  let entries
  try {
    entries = await readdir(dirInfo.dirPath, { withFileTypes: true })
  } catch (error) {
    throw new Error(
      `Could not read visual baseline directory "${VISUAL_DIRECTORY}" (${inlineErrorMessage(error)}); check permissions and retry.`,
      { cause: error }
    )
  }
  const sorted = [...entries].sort((left, right) => left.name.localeCompare(right.name))
  const names = new Set(sorted.map((entry) => entry.name))
  const baselines: VisualBaselineView[] = []
  const warnings: string[] = []

  for (const entry of sorted) {
    if (!entry.name.endsWith('.json')) continue
    const label = `${VISUAL_DIRECTORY}/${entry.name}`
    if (entry.isSymbolicLink()) {
      warnings.push(
        `Baseline entry "${label}" is a symlink and was skipped; remove the symlink and retry.`
      )
      continue
    }
    if (!entry.isFile()) continue
    const base = entry.name.slice(0, -'.json'.length)
    try {
      validateVisualName(base)
      const loaded = await loadBaselineFromDirectory(dirInfo, base)
      baselines.push(loaded.view)
    } catch (error) {
      warnings.push(sentence(errorMessage(error)))
    }
  }

  for (const entry of sorted) {
    if (!entry.name.endsWith('.png')) continue
    if (entry.isSymbolicLink()) {
      warnings.push(
        `Baseline entry "${VISUAL_DIRECTORY}/${entry.name}" is a symlink and was skipped; remove the symlink and retry.`
      )
      continue
    }
    const base = entry.name.slice(0, -'.png'.length)
    if (!names.has(`${base}.json`)) {
      warnings.push(
        `Baseline PNG "${VISUAL_DIRECTORY}/${entry.name}" has no manifest and was ignored; re-approve or delete it.`
      )
    }
  }

  baselines.sort((left, right) => left.name.localeCompare(right.name))
  return { baselines, warnings }
}

/** Delete a confined baseline PNG + manifest pair without touching other files. */
export async function deleteVisualBaseline(
  projectDir: string,
  name: string
): Promise<VisualDeleteOutcome> {
  const validated = validateVisualName(name)
  const dirInfo = await locateVisualDirectory(projectDir, false)
  if (!dirInfo) {
    throw new Error(
      `Visual baseline "${validated}" was not found in tests/visual; nothing was deleted.`
    )
  }
  const pngPath = join(dirInfo.dirPath, `${validated}.png`)
  const manifestPath = join(dirInfo.dirPath, `${validated}.json`)
  const pngLabel = baselineLabel(validated, 'png')
  const manifestLabel = baselineLabel(validated, 'json')
  const pngStat = await inspectBaselineTarget(pngPath, dirInfo.dirReal, pngLabel)
  const manifestStat = await inspectBaselineTarget(manifestPath, dirInfo.dirReal, manifestLabel)
  if (!pngStat && !manifestStat) {
    throw new Error(
      `Visual baseline "${validated}" was not found in tests/visual; nothing was deleted.`
    )
  }
  const warnings: string[] = []
  if (!pngStat) {
    warnings.push(`Baseline "${validated}" had no PNG file "${pngLabel}".`)
  }
  if (!manifestStat) {
    warnings.push(`Baseline "${validated}" had no manifest "${manifestLabel}".`)
  }
  const targets = [...(pngStat ? [pngPath] : []), ...(manifestStat ? [manifestPath] : [])]
  const moved: Array<{ target: string; temporary: string }> = []
  try {
    for (const target of targets) {
      const temporary = join(dirInfo.dirPath, artifactTempName('del'))
      await rename(target, temporary)
      moved.push({ target, temporary })
    }
  } catch (error) {
    for (const entry of [...moved].reverse()) {
      await rename(entry.temporary, entry.target).catch(() => undefined)
    }
    throw new Error(
      `Could not delete visual baseline "${validated}" (${inlineErrorMessage(error)}); check permissions and retry.`,
      { cause: error }
    )
  }
  for (const entry of moved) {
    await rm(entry.temporary, { force: true }).catch(() => undefined)
  }
  return {
    name: validated,
    deleted: { pngPath, manifestPath },
    warnings
  }
}

/** Choose at most two inline PNGs (current then diff) within the byte limit. */
export function selectVisualInlineImages(input: {
  currentPng?: Buffer
  diffPng?: Buffer
  includeImage: boolean
  includeDiff: boolean
  maxImages?: number
  maxBytes?: number
}): VisualInlineSelection {
  const maxImages = input.maxImages ?? MAX_VISUAL_INLINE_IMAGES
  const maxBytes = input.maxBytes ?? MAX_VISUAL_INLINE_IMAGE_BYTES
  const limitLabel =
    maxBytes > 0 && maxBytes % (1024 * 1024) === 0
      ? `${maxBytes / (1024 * 1024)} MiB`
      : `${maxBytes} bytes`
  const candidates: Array<{ kind: 'current' | 'diff'; png: Buffer }> = []
  if (input.includeImage && input.currentPng !== undefined) {
    candidates.push({ kind: 'current', png: input.currentPng })
  }
  if (input.includeDiff && input.diffPng !== undefined) {
    candidates.push({ kind: 'diff', png: input.diffPng })
  }
  const images: Array<{ data: string; mimeType: string }> = []
  const warnings: string[] = []
  let omitted = false
  for (const candidate of candidates) {
    if (images.length >= maxImages) {
      omitted = true
      warnings.push(
        `The visual regression ${candidate.kind} image was omitted from __mcpImages because the ${maxImages}-image cap was reached.`
      )
      continue
    }
    if (candidate.png.length > maxBytes) {
      omitted = true
      warnings.push(
        `The visual regression ${candidate.kind} image exceeded the ${limitLabel} inline limit and was omitted from __mcpImages.`
      )
      continue
    }
    images.push({ data: candidate.png.toString('base64'), mimeType: 'image/png' })
  }
  return { images, omitted, warnings }
}

export type { DiffResult }
