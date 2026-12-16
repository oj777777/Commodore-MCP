// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import type { Stats } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import { frameBudgetMarkerFromConfig } from '../../core/main/project/config'
import {
  DEFAULT_PERFORMANCE_FRAMES,
  DEFAULT_PERFORMANCE_WARMUP,
  MAX_PERFORMANCE_FRAMES,
  MAX_PERFORMANCE_NAME_LENGTH,
  MAX_PERFORMANCE_WARMUP,
  comparePerformanceRegression,
  deletePerformanceBaseline,
  listPerformanceBaselines,
  savePerformanceRegressionBaseline,
  validatePerformanceMetrics,
  validatePerformanceName,
  type PerformanceCandidateSource,
  type PerformanceCoreDeps,
  type PerformanceMeasurement,
  type PerformanceMeasureRequest,
  type PerformanceMetricName,
  type PerformanceSession,
  type PerformanceThresholdsInput
} from '../../core/main/vice/performanceRegression'
import { ViceSession } from '../../core/main/vice/session'
import { NO_PROJECT_MESSAGE } from '../session'
import { SERVER_VERSION } from '../version'
import type { McpToolContext, McpToolDef } from './types'
import type { BuildIdentity } from '../../core/shared/types'

const COMPARE_PERMISSION_MESSAGE =
  'Performance regression compare requires the emulator-control permission; start the server with --emulator-control or --agent.'
const SAVE_PERMISSION_MESSAGE =
  'Performance regression save_baseline requires the emulator-control permission; start the server with --emulator-control or --agent.'
const DELETE_WRITE_MESSAGE =
  'Performance regression delete requires the write permission; start the server with --project-write.'
const EXPORT_WRITE_MESSAGE =
  'Performance regression project export requires the write permission; start the server with --project-write.'

const thresholdsSchema = z
  .object({
    frameBudgetRegressionPercent: z
      .number()
      .min(0)
      .refine(Number.isFinite, 'frameBudgetRegressionPercent must be finite.')
      .optional(),
    totalCyclesRegressionPercent: z
      .number()
      .min(0)
      .refine(Number.isFinite, 'totalCyclesRegressionPercent must be finite.')
      .optional(),
    routineRegressionPercent: z
      .record(
        z
          .string()
          .min(1)
          .max(128)
          .refine(
            (value) => !/[\0\r\n]/.test(value),
            'Routine names must be single-line strings without NUL bytes.'
          ),
        z.number().min(0).refine(Number.isFinite, 'Routine threshold must be finite.')
      )
      .optional(),
    maxOverrunFramesDelta: z.number().int().min(0).optional()
  })
  .strict()

const metricsSchema = z
  .array(z.enum(['frameBudget', 'profile', 'overruns', 'heatmapPeak', 'sid']))
  .min(1)
  .max(5)
  .refine((values) => new Set(values).size === values.length, 'metrics must not repeat entries.')

const performanceRegressionArgs = z
  .object({
    action: z.enum(['compare', 'save_baseline', 'list', 'delete']).default('compare'),
    name: z.string().min(1).max(MAX_PERFORMANCE_NAME_LENGTH).optional(),
    baseline: z.string().min(1).max(MAX_PERFORMANCE_NAME_LENGTH).optional(),
    candidate: z.enum(['last_build', 'running', 'build_id']).optional(),
    buildId: z.string().min(1).max(128).optional(),
    scenario: z.string().min(1).max(4096).optional(),
    replay: z.string().min(1).max(80).optional(),
    frames: z.number().int().min(1).max(MAX_PERFORMANCE_FRAMES).default(DEFAULT_PERFORMANCE_FRAMES),
    warmupFrames: z
      .number()
      .int()
      .min(0)
      .max(MAX_PERFORMANCE_WARMUP)
      .default(DEFAULT_PERFORMANCE_WARMUP),
    videoStandard: z.enum(['PAL', 'NTSC']).optional(),
    model: z
      .string()
      .min(1)
      .max(64)
      .refine((value) => !/[\0\r\n]/.test(value), 'model must be a single-line string.')
      .optional(),
    boundaryLine: z.number().int().min(1).max(0xffff).optional(),
    metrics: metricsSchema.optional(),
    thresholds: thresholdsSchema.optional(),
    allowViceVersionMismatch: z.boolean().default(false),
    includeReport: z.boolean().default(false),
    exportPath: z.string().min(1).max(4096).optional()
  })
  .strict()
  .superRefine((value, ctx) => {
    const name = value.baseline ?? value.name
    if (value.baseline !== undefined && value.name !== undefined && value.baseline !== value.name) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['name'],
        message: 'name and baseline must match when both are provided.'
      })
    }
    if (value.action !== 'list' && name === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['name'],
        message: `Performance regression ${value.action} requires a baseline name (name or baseline).`
      })
    }
    if (name !== undefined) {
      try {
        validatePerformanceName(name)
      } catch (error) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['name'],
          message: error instanceof Error ? error.message : String(error)
        })
      }
    }
    if (value.scenario !== undefined && value.replay !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['replay'],
        message: 'Performance regression accepts either scenario or replay, not both.'
      })
    }
    if (value.buildId !== undefined) {
      if (value.candidate !== undefined && value.candidate !== 'build_id') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['buildId'],
          message: "buildId requires candidate 'build_id' or an omitted candidate."
        })
      }
    } else if (value.candidate === 'build_id') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['buildId'],
        message: "candidate 'build_id' requires buildId."
      })
    }
    if (value.metrics !== undefined) {
      try {
        validatePerformanceMetrics(value.metrics)
      } catch (error) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['metrics'],
          message: error instanceof Error ? error.message : String(error)
        })
      }
    }
    if (
      value.thresholds?.routineRegressionPercent !== undefined &&
      Object.keys(value.thresholds.routineRegressionPercent).length > 100
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['thresholds', 'routineRegressionPercent'],
        message: 'routineRegressionPercent may contain at most 100 routines.'
      })
    }
    if (value.action === 'list' || value.action === 'delete') {
      if (value.exportPath !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['exportPath'],
          message: `Performance regression exportPath is only supported for compare and save_baseline, not action "${value.action}".`
        })
      }
      if (value.includeReport) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['includeReport'],
          message: `Performance regression includeReport is only supported for compare and save_baseline, not action "${value.action}".`
        })
      }
    }
  })

export interface PerformanceRegressionArgs {
  action: 'compare' | 'save_baseline' | 'list' | 'delete'
  name?: string
  baseline?: string
  candidate: PerformanceCandidateSource
  buildId?: string
  scenario?: string
  replay?: string
  frames: number
  warmupFrames: number
  videoStandard?: 'PAL' | 'NTSC'
  model?: string
  boundaryLine?: number
  metrics?: PerformanceMetricName[]
  thresholds?: PerformanceThresholdsInput
  allowViceVersionMismatch: boolean
  includeReport: boolean
  exportPath?: string
}

export interface PerformanceRegressionToolDeps {
  createSession?: () => PerformanceSession
  measure?: (request: PerformanceMeasureRequest) => Promise<PerformanceMeasurement>
  keyboard?: import('../../core/main/vice/replay').ReplayKeyboardBackend
  now?: () => Date
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function sentence(message: string): string {
  const trimmed = message.trim()
  if (trimmed === '') return 'The performance regression operation failed.'
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`
}

function parseArgs(raw: unknown): PerformanceRegressionArgs {
  const parsed = performanceRegressionArgs.parse(raw)
  const name = parsed.baseline ?? parsed.name
  const candidate: PerformanceCandidateSource =
    parsed.candidate ?? (parsed.buildId !== undefined ? 'build_id' : 'last_build')
  return {
    action: parsed.action,
    ...(name !== undefined ? { name } : {}),
    ...(parsed.baseline !== undefined ? { baseline: parsed.baseline } : {}),
    candidate,
    ...(parsed.buildId !== undefined ? { buildId: parsed.buildId } : {}),
    ...(parsed.scenario !== undefined ? { scenario: parsed.scenario } : {}),
    ...(parsed.replay !== undefined ? { replay: parsed.replay } : {}),
    frames: parsed.frames,
    warmupFrames: parsed.warmupFrames,
    ...(parsed.videoStandard !== undefined ? { videoStandard: parsed.videoStandard } : {}),
    ...(parsed.model !== undefined ? { model: parsed.model } : {}),
    ...(parsed.boundaryLine !== undefined ? { boundaryLine: parsed.boundaryLine } : {}),
    ...(parsed.metrics !== undefined ? { metrics: parsed.metrics } : {}),
    ...(parsed.thresholds !== undefined ? { thresholds: parsed.thresholds } : {}),
    allowViceVersionMismatch: parsed.allowViceVersionMismatch,
    includeReport: parsed.includeReport,
    ...(parsed.exportPath !== undefined ? { exportPath: parsed.exportPath } : {})
  }
}

function requirePermission(
  ctx: McpToolContext,
  permission: 'emulator-control' | 'write',
  message: string
): void {
  if (!ctx.session.allows(permission)) throw new Error(message)
}

function currentVideoStandard(ctx: McpToolContext): 'PAL' | 'NTSC' {
  const session = ctx.session as unknown as {
    videoStandard?: 'PAL' | 'NTSC'
    control?: { videoStandard?: 'PAL' | 'NTSC' }
  }
  const value = session.control?.videoStandard ?? session.videoStandard ?? 'PAL'
  return value === 'NTSC' ? 'NTSC' : 'PAL'
}

function knownBuildIdentity(ctx: McpToolContext): BuildIdentity | null {
  const vice = ctx.session.vice as unknown as { runningBuild?: BuildIdentity } | undefined
  if (vice?.runningBuild) return vice.runningBuild
  const last = ctx.session.lastBuild
  return last?.ok === true ? (last.artifacts.build ?? null) : null
}

async function lstatIfPresent(path: string): Promise<Stats | null> {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

async function preflightProjectReport(
  target: string,
  projectDir: string,
  label: string
): Promise<void> {
  const existing = await lstatIfPresent(target)
  if (existing) {
    if (existing.isSymbolicLink()) {
      throw new Error(
        `Performance regression export path "${label}" is a symlink, which is not allowed.`
      )
    }
    if (!existing.isFile()) {
      throw new Error(
        `Performance regression export path "${label}" exists but is not a regular file.`
      )
    }
  }
  const root = resolve(projectDir)
  const parent = dirname(resolve(target))
  const rel = relative(root, parent)
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(
      `Performance regression export path "${label}" is outside the project directory.`
    )
  }
  let current = root
  let nearestExisting = root
  if (rel !== '') {
    for (const part of rel.split(sep)) {
      current = join(current, part)
      const info = await lstatIfPresent(current)
      if (!info) break
      if (info.isSymbolicLink()) {
        throw new Error(
          `Performance regression export path "${label}" uses a symlink in its parent directory, which is not allowed.`
        )
      }
      if (!info.isDirectory()) {
        throw new Error(
          `Performance regression export path "${label}" has a parent that is not a directory.`
        )
      }
      nearestExisting = current
    }
  }
  const rootReal = await realpath(root)
  const ancestorReal = await realpath(nearestExisting)
  const realRel = relative(rootReal, ancestorReal)
  if (realRel === '..' || realRel.startsWith(`..${sep}`) || isAbsolute(realRel)) {
    throw new Error(
      `Performance regression export path "${label}" resolves outside the project directory.`
    )
  }
}

async function writeProjectReport(
  projectDir: string,
  target: string,
  data: Buffer,
  label: string
): Promise<void> {
  // Re-check at write time as well as in the pre-measurement preflight (TOCTOU).
  await preflightProjectReport(target, projectDir, label)
  const parent = dirname(target)
  await mkdir(parent, { recursive: true, mode: 0o700 })
  const temporary = `${target}.tmp-${randomUUID()}`
  try {
    await writeFile(temporary, data, { mode: 0o600, flag: 'wx' })
    await chmod(temporary, 0o600).catch(() => undefined)
    await rename(temporary, target)
    await chmod(target, 0o600).catch(() => undefined)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined)
    throw new Error(
      `Could not write performance regression export "${label}": ${sentence(errorMessage(error))}`,
      { cause: error }
    )
  }
}

function attachReport(
  result: Record<string, unknown>,
  extra: {
    reportPath?: string
    reportArtifact?: { id: string; path: string; bytes: number; createdAt: string }
  }
): Record<string, unknown> {
  return {
    ...result,
    ...(extra.reportPath !== undefined ? { reportPath: extra.reportPath } : {}),
    ...(extra.reportArtifact !== undefined
      ? {
          reportArtifact: extra.reportArtifact,
          reportArtifactPath: extra.reportArtifact.path
        }
      : {})
  }
}

function reportName(
  action: 'compare' | 'save_baseline',
  name: string,
  baselineBuildId: string,
  candidateBuildId?: string
): string {
  if (action === 'save_baseline') {
    return `performance-baseline-${name}-${baselineBuildId.slice(0, 12)}.json`
  }
  return `performance-${name}-${baselineBuildId.slice(0, 12)}-${(candidateBuildId ?? '').slice(0, 12)}.json`
}

/**
 * Compare deterministic emulated performance against pinned workload baselines,
 * or save, list and delete benchmark baselines. Registered in 3.0.0 and never
 * batch-allowlisted.
 */
export function performanceRegressionTool(
  overrides: Partial<PerformanceRegressionToolDeps> = {}
): McpToolDef<PerformanceRegressionArgs> {
  const createSession: () => PerformanceSession =
    overrides.createSession ?? (() => new ViceSession())

  return {
    name: 'performance_regression',
    description:
      'Compare deterministic emulated performance against pinned workload baselines, or save, list and delete benchmarks with thresholds and reports.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['compare', 'save_baseline', 'list', 'delete'],
          default: 'compare',
          description:
            'Action: compare against a baseline (default), save a baseline, list or delete.'
        },
        name: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_PERFORMANCE_NAME_LENGTH,
          description: `Safe flat baseline name (alias of baseline; 1-${MAX_PERFORMANCE_NAME_LENGTH} chars).`
        },
        baseline: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_PERFORMANCE_NAME_LENGTH,
          description: `Baseline name to compare against, delete or save (1-${MAX_PERFORMANCE_NAME_LENGTH} safe chars).`
        },
        candidate: {
          type: 'string',
          enum: ['last_build', 'running', 'build_id'],
          default: 'last_build',
          description:
            'Candidate build source: last_build (default), running or build_id (requires buildId; supplying buildId alone implies build_id).'
        },
        buildId: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          description: "Candidate build ID; required for candidate 'build_id'."
        },
        scenario: {
          type: 'string',
          minLength: 1,
          maxLength: 4096,
          description:
            'Confined project/artifact scenario JSON path for a fresh-boot waitFrames/joystick workload.'
        },
        replay: {
          type: 'string',
          minLength: 1,
          maxLength: 80,
          description: 'Stored fresh-start input replay id executed from fresh boot for each build.'
        },
        frames: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_PERFORMANCE_FRAMES,
          default: DEFAULT_PERFORMANCE_FRAMES,
          description: `Measured fresh-boot frame count, 1-${MAX_PERFORMANCE_FRAMES} (default ${DEFAULT_PERFORMANCE_FRAMES}; replay/scenario use their own frame count).`
        },
        warmupFrames: {
          type: 'integer',
          minimum: 0,
          maximum: MAX_PERFORMANCE_WARMUP,
          default: DEFAULT_PERFORMANCE_WARMUP,
          description: `Fresh-boot warmup frames excluded before measurement, 0-${MAX_PERFORMANCE_WARMUP} (default ${DEFAULT_PERFORMANCE_WARMUP}).`
        },
        videoStandard: {
          type: 'string',
          enum: ['PAL', 'NTSC'],
          description: 'Video standard for both runs; defaults to the session/profile standard.'
        },
        model: {
          type: 'string',
          minLength: 1,
          maxLength: 64,
          description:
            'Optional VICE machine model shared by both pinned baseline and candidate runs.'
        },
        boundaryLine: {
          type: 'integer',
          minimum: 1,
          maximum: 0xffff,
          description: 'VIC-II raster frame boundary line for both runs (default 250).'
        },
        metrics: {
          type: 'array',
          items: {
            type: 'string',
            enum: ['frameBudget', 'profile', 'overruns', 'heatmapPeak', 'sid']
          },
          minItems: 1,
          maxItems: 5,
          uniqueItems: true,
          description:
            'Optional metric subset; omitted defaults to frameBudget, overruns and profile.'
        },
        thresholds: {
          type: 'object',
          properties: {
            frameBudgetRegressionPercent: {
              type: 'number',
              minimum: 0,
              description:
                'Max allowed percent increase in frame-budget avg/peak work cycles (default 5).'
            },
            totalCyclesRegressionPercent: {
              type: 'number',
              minimum: 0,
              description: 'Max allowed percent increase in total emulated cycles (default 5).'
            },
            routineRegressionPercent: {
              type: 'object',
              propertyNames: {
                type: 'string',
                minLength: 1,
                maxLength: 128,
                pattern: '^[^\\u0000\\r\\n]+$'
              },
              additionalProperties: { type: 'number', minimum: 0 },
              description:
                'Per-routine (symbol or $/0x-prefixed or 4-digit hex/decimal address) max allowed percent increase in profile total cycles.'
            },
            maxOverrunFramesDelta: {
              type: 'integer',
              minimum: 0,
              description:
                'Max allowed absolute increase in frame-budget overrun frames (default 0).'
            }
          },
          additionalProperties: false,
          description:
            'Regression thresholds; omitted fields default to 5%, 5% and zero overrun-frame delta.'
        },
        allowViceVersionMismatch: {
          type: 'boolean',
          default: false,
          description:
            'Allow comparison when measured VICE version differs from the recorded baseline version (default refuses).'
        },
        includeReport: {
          type: 'boolean',
          default: false,
          description:
            'Write a deterministic JSON report under the artifact reports/ directory (compare/save_baseline only).'
        },
        exportPath: {
          type: 'string',
          minLength: 1,
          maxLength: 4096,
          description:
            'Project export path for the JSON report; compare/save_baseline only, requires write (--project-write).'
        }
      },
      additionalProperties: false,
      required: [],
      $comment:
        'Runtime validation requires a baseline name for compare/save_baseline/delete, requires buildId for candidate build_id, treats an omitted candidate with buildId as build_id (buildId implies build_id at runtime even though the candidate default advertises last_build), rejects scenario+replay together, rejects mismatched name/baseline and rejects exportPath/includeReport for list/delete. JSON Schema cannot express these cross-field constraints.'
    },
    permission: 'emulator-control',
    parse: (args) => parseArgs(args),
    execute: async (args, ctx) => {
      if (args.action === 'delete') {
        requirePermission(ctx, 'write', DELETE_WRITE_MESSAGE)
        if (!ctx.session.projectDir) throw new Error(NO_PROJECT_MESSAGE)
        const deleted = await deletePerformanceBaseline(ctx.session.artifacts, args.name as string)
        return {
          action: 'delete',
          ok: true,
          build: knownBuildIdentity(ctx),
          serverVersion: SERVER_VERSION,
          ...deleted
        }
      }

      if (args.action === 'list') {
        if (!ctx.session.projectDir) throw new Error(NO_PROJECT_MESSAGE)
        const listed = await listPerformanceBaselines(ctx.session.artifacts)
        return {
          action: 'list',
          ok: true,
          build: knownBuildIdentity(ctx),
          serverVersion: SERVER_VERSION,
          baselines: listed.baselines,
          warnings: listed.warnings
        }
      }

      if (args.action === 'compare') {
        requirePermission(ctx, 'emulator-control', COMPARE_PERMISSION_MESSAGE)
      } else {
        requirePermission(ctx, 'emulator-control', SAVE_PERMISSION_MESSAGE)
      }
      let exportTarget: string | undefined
      if (args.exportPath !== undefined) {
        requirePermission(ctx, 'write', EXPORT_WRITE_MESSAGE)
        try {
          exportTarget = ctx.session.artifacts.resolveWrite('reports', args.exportPath, true)
        } catch (error) {
          throw new Error(sentence(errorMessage(error)), { cause: error })
        }
      }
      const projectDir = ctx.session.projectDir
      if (!projectDir) throw new Error(NO_PROJECT_MESSAGE)
      if (exportTarget !== undefined) {
        try {
          await preflightProjectReport(exportTarget, projectDir, args.exportPath as string)
        } catch (error) {
          throw new Error(sentence(errorMessage(error)), { cause: error })
        }
      }

      let marker
      try {
        marker = frameBudgetMarkerFromConfig(ctx.session.config)
      } catch (error) {
        throw new Error(sentence(errorMessage(error)), { cause: error })
      }
      const vice = ctx.session.vice as unknown as {
        live?: boolean
        state?: string
        runningBuild?: BuildIdentity
      }
      const live =
        typeof vice.live === 'boolean'
          ? vice.live
          : vice.state === 'running' || vice.state === 'stopped'
      const primary = {
        live,
        ...(vice.runningBuild !== undefined ? { runningBuild: vice.runningBuild } : {})
      }
      const defaultVideoStandard = currentVideoStandard(ctx)
      const coreDeps: PerformanceCoreDeps = {
        createSession,
        ...(overrides.measure !== undefined ? { measure: overrides.measure } : {}),
        ...(overrides.keyboard !== undefined ? { keyboard: overrides.keyboard } : {}),
        ...(overrides.now !== undefined ? { now: overrides.now } : {})
      }
      const common = {
        store: ctx.session.artifacts,
        projectDir,
        candidate: args.candidate,
        ...(args.buildId !== undefined ? { buildId: args.buildId } : {}),
        ...(args.scenario !== undefined ? { scenario: args.scenario } : {}),
        ...(args.replay !== undefined ? { replay: args.replay } : {}),
        frames: args.frames,
        warmupFrames: args.warmupFrames,
        ...(args.videoStandard !== undefined ? { videoStandard: args.videoStandard } : {}),
        ...(args.model !== undefined ? { model: args.model } : {}),
        ...(args.boundaryLine !== undefined ? { boundaryLine: args.boundaryLine } : {}),
        ...(args.metrics !== undefined ? { metrics: args.metrics } : {}),
        ...(args.thresholds !== undefined ? { thresholds: args.thresholds } : {}),
        ...(marker !== undefined ? { markerFromConfig: marker } : {}),
        defaultVideoStandard,
        primary,
        ...(ctx.session.lastBuild !== undefined ? { lastBuild: ctx.session.lastBuild } : {}),
        serverVersion: SERVER_VERSION
      }

      let outcome
      if (args.action === 'save_baseline') {
        outcome = await savePerformanceRegressionBaseline(
          { ...common, name: args.name as string },
          coreDeps
        )
      } else {
        outcome = await comparePerformanceRegression(
          {
            ...common,
            baselineName: args.name as string,
            allowViceVersionMismatch: args.allowViceVersionMismatch
          },
          coreDeps
        )
      }

      const resultRecord = outcome.result as unknown as Record<string, unknown>
      const baselineIdentity = (outcome.result.baseline as { identity: BuildIdentity }).identity
      const candidateIdentity =
        outcome.result.action === 'compare'
          ? (outcome.result as { candidate: { identity: BuildIdentity } }).candidate.identity
          : undefined
      let reportArtifact: { id: string; path: string; bytes: number; createdAt: string } | undefined
      if (args.includeReport) {
        const fileName = reportName(
          outcome.result.action,
          args.name as string,
          baselineIdentity.buildId,
          candidateIdentity?.buildId
        )
        const stored = await ctx.session.artifacts.write(
          'reports',
          fileName,
          Buffer.from(outcome.reportJson, 'utf8')
        )
        reportArtifact = {
          id: stored.id,
          path: stored.path,
          bytes: stored.bytes,
          createdAt: stored.createdAt
        }
      }
      let reportPath: string | undefined
      if (exportTarget !== undefined) {
        await writeProjectReport(
          projectDir,
          exportTarget,
          Buffer.from(outcome.reportJson, 'utf8'),
          args.exportPath as string
        )
        reportPath = exportTarget
      } else if (reportArtifact !== undefined) {
        reportPath = reportArtifact.path
      }
      return attachReport(resultRecord, {
        ...(reportPath !== undefined ? { reportPath } : {}),
        ...(reportArtifact !== undefined ? { reportArtifact } : {})
      })
    }
  }
}
