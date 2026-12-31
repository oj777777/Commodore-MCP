// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod'
import { isAbsolute, resolve } from 'node:path'
import { REPORT_KINDS, validateRunId, type ReportKind } from '../../core/main/vice/reportManifest'
import {
  DEFAULT_MAX_ARTIFACT_BYTES,
  DEFAULT_REPORT_RETENTION_COUNT,
  DEFAULT_REPORT_RETENTION_DAYS,
  MAX_MAX_ARTIFACT_BYTES,
  MAX_REPORT_EVIDENCE_REFS,
  MAX_REPORT_NAME_LENGTH,
  MAX_REPORT_RESULTS,
  MAX_REPORT_SUMMARY_LENGTH,
  MAX_REPORT_TITLE_LENGTH_NEW,
  MAX_REPORT_WARNINGS,
  REPORT_EXPORT_PERMISSION_MESSAGE,
  exportReportBundle,
  generateReportRunId,
  listTestReports,
  preflightReportExport,
  prepareTestReport,
  pruneTestReports,
  removeTestReportBundle,
  writeReportExport,
  writeTestReportBundle,
  type PreparedTestReport,
  type ReportVideoStandard
} from '../../core/main/vice/testReport'
import type { BuildIdentity, MachineId } from '../../core/shared/types'
import { NO_PROJECT_MESSAGE } from '../session'
import type { McpSession } from '../session'
import { SERVER_VERSION } from '../version'
import type { McpToolDef } from './types'

const NO_ACTIVE_RUN_MESSAGE =
  'No test report run is active; call test_report with action "start" first.'

const buildSchema = z
  .object({
    schemaVersion: z.literal(1).optional(),
    buildId: z.string().min(1).max(200),
    prgSha256: z.string().min(1).max(128).optional(),
    prgBytes: z.number().int().min(0).optional(),
    loadAddress: z.number().int().min(0).max(0xffff).optional(),
    payloadLength: z.number().int().min(0).optional(),
    entryFile: z.string().max(500).optional(),
    machine: z.enum(['c64', 'c128', 'vic20', 'pet', 'plus4']).optional(),
    toolchain: z.enum(['64tass', 'kickass', 'acme']).optional(),
    toolchainVersion: z.string().max(200).optional(),
    entryAddress: z.number().int().min(0).max(0xffff).optional(),
    labelsSha256: z.string().max(128).optional(),
    createdAt: z.string().max(64).optional(),
    serverVersion: z.string().max(64).optional()
  })
  .strict()

const explicitResultSchema = z
  .object({
    tool: z.string().min(1).max(120),
    timestamp: z
      .string()
      .min(1)
      .max(64)
      .refine((value) => !Number.isNaN(Date.parse(value)), 'timestamp must be a valid ISO date.')
      .optional(),
    build: buildSchema.nullable().optional(),
    ok: z.boolean(),
    summary: z.string().max(MAX_REPORT_SUMMARY_LENGTH).optional(),
    warnings: z.array(z.string().max(1000)).max(MAX_REPORT_WARNINGS).optional(),
    evidenceRefs: z.array(z.string().min(1).max(1000)).max(MAX_REPORT_EVIDENCE_REFS).optional(),
    details: z.record(z.unknown()).optional()
  })
  .strict()

const reportKindSchema = z.enum(REPORT_KINDS as [ReportKind, ...ReportKind[]])

function exportPathSyntaxError(path: string): string | null {
  if (path.includes('\0')) return 'Test report exportPath must not contain NUL bytes.'
  if (path.trim().length === 0) {
    return 'Test report exportPath must be a non-empty relative directory.'
  }
  if (isAbsolute(path) || /^[A-Za-z]:[\\/]/.test(path)) {
    return 'Test report exportPath must be a relative path inside the project directory.'
  }
  const segments = path.replace(/\\/g, '/').split('/')
  if (segments.includes('..')) {
    return 'Test report exportPath must stay inside the project directory (traversal is not allowed).'
  }
  if (segments.some((segment) => segment.toLowerCase() === '.git')) {
    return 'Test report exportPath must not contain a .git segment.'
  }
  if (segments.filter((segment) => segment.length > 0 && segment !== '.').length === 0) {
    return 'Test report exportPath must name a directory inside the project.'
  }
  return null
}

const testReportArgs = z
  .object({
    action: z.enum(['start', 'finish', 'abort', 'generate', 'list', 'export']),
    name: z.string().min(1).max(MAX_REPORT_NAME_LENGTH).optional(),
    title: z.string().min(1).max(MAX_REPORT_TITLE_LENGTH_NEW).optional(),
    results: z.array(explicitResultSchema).max(MAX_REPORT_RESULTS).optional(),
    includeImages: z.boolean().optional(),
    maxArtifactBytes: z.number().int().min(0).max(MAX_MAX_ARTIFACT_BYTES).optional(),
    exportPath: z.string().min(1).max(4096).optional(),
    maxReports: z.number().int().min(1).max(200).optional(),
    maxReportAgeDays: z.number().int().min(1).max(3650).optional(),
    kind: z
      .union([reportKindSchema, z.array(reportKindSchema).min(1).max(REPORT_KINDS.length)])
      .optional(),
    runId: z.string().min(1).max(128).optional(),
    includeEvidence: z.boolean().optional(),
    overwrite: z.boolean().optional()
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.results !== undefined && value.action !== 'generate') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['results'],
        message: "Test report results are only accepted for action 'generate'."
      })
    }
    if (
      value.exportPath !== undefined &&
      value.action !== 'finish' &&
      value.action !== 'generate' &&
      value.action !== 'export'
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['exportPath'],
        message:
          "Test report exportPath is only supported for actions 'finish', 'generate' and 'export'."
      })
    }
    if (
      (value.maxReports !== undefined || value.maxReportAgeDays !== undefined) &&
      value.action !== 'finish' &&
      value.action !== 'generate'
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['maxReports'],
        message: "Test report retention is only supported for actions 'finish' and 'generate'."
      })
    }
    if (value.kind !== undefined && value.action !== 'list') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['kind'],
        message: "Test report kind filter is only supported for action 'list'."
      })
    }
    if (Array.isArray(value.kind) && new Set(value.kind).size !== value.kind.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['kind'],
        message: 'Test report kind filter must contain unique report kinds.'
      })
    }
    if (value.runId !== undefined && value.action !== 'export') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['runId'],
        message: "Test report runId is only supported for action 'export'."
      })
    }
    if (value.includeEvidence !== undefined && value.action !== 'export') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['includeEvidence'],
        message: "Test report includeEvidence is only supported for action 'export'."
      })
    }
    if (value.overwrite !== undefined && value.action !== 'export') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['overwrite'],
        message: "Test report overwrite is only supported for action 'export'."
      })
    }
    if (value.action === 'export') {
      if (value.runId === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['runId'],
          message: "Test report action 'export' requires a runId."
        })
      } else {
        try {
          validateRunId(value.runId)
        } catch (error) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['runId'],
            message: error instanceof Error ? error.message : String(error)
          })
        }
      }
      if (value.exportPath === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['exportPath'],
          message: "Test report action 'export' requires an exportPath directory."
        })
      } else {
        const pathError = exportPathSyntaxError(value.exportPath)
        if (pathError !== null) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['exportPath'],
            message: pathError
          })
        }
      }
      for (const field of [
        'name',
        'title',
        'results',
        'includeImages',
        'maxReports',
        'maxReportAgeDays'
      ] as const) {
        if (value[field] !== undefined) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [field],
            message: `Test report ${field} is not supported for action 'export'.`
          })
        }
      }
    }
  })

export type TestReportArgs = z.infer<typeof testReportArgs>

export interface TestReportToolDeps {
  now?: () => Date
  newId?: () => string
}

const buildParameterSchema = {
  type: 'object',
  properties: {
    schemaVersion: { type: 'integer', const: 1 },
    buildId: { type: 'string', minLength: 1, maxLength: 200 },
    prgSha256: { type: 'string', minLength: 1, maxLength: 128 },
    prgBytes: { type: 'integer', minimum: 0 },
    loadAddress: { type: 'integer', minimum: 0, maximum: 65535 },
    payloadLength: { type: 'integer', minimum: 0 },
    entryFile: { type: 'string', maxLength: 500 },
    machine: { type: 'string', enum: ['c64', 'c128', 'vic20', 'pet', 'plus4'] },
    toolchain: { type: 'string', enum: ['64tass', 'kickass', 'acme'] },
    toolchainVersion: { type: 'string', maxLength: 200 },
    entryAddress: { type: 'integer', minimum: 0, maximum: 65535 },
    labelsSha256: { type: 'string', maxLength: 128 },
    createdAt: { type: 'string', maxLength: 64 },
    serverVersion: { type: 'string', maxLength: 64 }
  },
  required: ['buildId'],
  additionalProperties: false
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function sentence(message: string): string {
  const trimmed = message.trim()
  if (trimmed === '') return 'The test report operation failed.'
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`
}

function primaryBuild(session: McpSession): BuildIdentity | null {
  const vice = session.vice as unknown as { runningBuild?: BuildIdentity } | undefined
  if (vice?.runningBuild) return vice.runningBuild
  const last = session.lastBuild
  return last?.ok === true ? (last.artifacts.build ?? null) : null
}

function manifestBuilds(manifest: PreparedTestReport['manifest']): BuildIdentity[] {
  const builds: BuildIdentity[] = []
  const seen = new Set<string>()
  const add = (build: BuildIdentity | null): void => {
    if (!build) return
    const key = `${build.buildId}|${typeof build.prgSha256 === 'string' ? build.prgSha256 : ''}`
    if (seen.has(key)) return
    seen.add(key)
    builds.push(build)
  }
  add(manifest.build as BuildIdentity | null)
  for (const result of manifest.results) add(result.build as BuildIdentity | null)
  return builds
}

function currentMachine(session: McpSession): MachineId {
  return session.config?.machine ?? 'c64'
}

function currentVideoStandard(session: McpSession): ReportVideoStandard {
  const candidate = session as unknown as {
    videoStandard?: ReportVideoStandard
    control?: { videoStandard?: ReportVideoStandard }
  }
  const value = candidate.videoStandard ?? candidate.control?.videoStandard ?? 'PAL'
  return value === 'NTSC' ? 'NTSC' : 'PAL'
}

interface ExportTarget {
  projectDir: string
  target: string
  label: string
}

async function resolveExportTarget(
  ctx: { session: McpSession },
  exportPath: string,
  prepared?: PreparedTestReport
): Promise<ExportTarget> {
  if (!ctx.session.allows('write')) {
    throw new Error(REPORT_EXPORT_PERMISSION_MESSAGE)
  }
  const projectDir = ctx.session.projectDir
  if (!projectDir) throw new Error(NO_PROJECT_MESSAGE)
  if (exportPath.includes('\0')) {
    throw new Error('Test report export path must not contain NUL bytes.')
  }
  const candidate = isAbsolute(exportPath) ? resolve(exportPath) : resolve(projectDir, exportPath)
  try {
    await preflightReportExport(candidate, projectDir, exportPath, prepared)
    return { projectDir, target: candidate, label: exportPath }
  } catch (error) {
    throw new Error(sentence(errorMessage(error)), { cause: error })
  }
}

async function preflightPreparedExport(
  exportTarget: ExportTarget,
  prepared: PreparedTestReport
): Promise<void> {
  try {
    await preflightReportExport(
      exportTarget.target,
      exportTarget.projectDir,
      exportTarget.label,
      prepared
    )
  } catch (error) {
    throw new Error(sentence(errorMessage(error)), { cause: error })
  }
}

async function exportReportOrRollback(
  ctx: { session: McpSession },
  exportTarget: ExportTarget,
  prepared: PreparedTestReport,
  bundle: { reportDir: string }
): Promise<void> {
  try {
    await writeReportExport(
      exportTarget.projectDir,
      exportTarget.target,
      exportTarget.label,
      prepared,
      { overwrite: true }
    )
  } catch (error) {
    let rollbackError: unknown
    try {
      await removeTestReportBundle(ctx.session.artifacts, bundle.reportDir)
    } catch (caught) {
      rollbackError = caught
    }
    const message =
      rollbackError === undefined
        ? sentence(errorMessage(error))
        : `${sentence(errorMessage(error))} Could not remove cached report bundle after export failure: ${sentence(errorMessage(rollbackError))}`
    throw new Error(message, { cause: error })
  }
}

async function pruneSafely(
  ctx: { session: McpSession },
  args: TestReportArgs,
  overrides: TestReportToolDeps
): Promise<{ removed: string[]; warnings: string[] }> {
  try {
    return await pruneTestReports(ctx.session.artifacts, {
      ...(args.maxReports !== undefined ? { maxCount: args.maxReports } : {}),
      ...(args.maxReportAgeDays !== undefined ? { maxAgeDays: args.maxReportAgeDays } : {}),
      ...(overrides.now !== undefined ? { now: overrides.now } : {})
    })
  } catch (error) {
    return {
      removed: [],
      warnings: [`Could not prune old test reports: ${sentence(errorMessage(error))}`]
    }
  }
}

/**
 * Collect results from an active run or an explicit schema-limited result list
 * and write a self-contained, JavaScript-free HTML report plus a stable JSON
 * manifest under the artifact reports directory.
 */
export function testReportTool(
  overrides: Partial<TestReportToolDeps> = {}
): McpToolDef<TestReportArgs> {
  const now = overrides.now ?? (() => new Date())
  return {
    name: 'test_report',
    description:
      'Collect tool results in an active run or explicit list, generate HTML/JSON reports under reports/, list report kinds and export bundles.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['start', 'finish', 'abort', 'generate', 'list', 'export'],
          description:
            'Action: start/finish/abort an in-memory run, generate an explicit report, list stored reports by kind, or export a stored bundle.'
        },
        name: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_REPORT_NAME_LENGTH,
          description:
            'Optional report display name; also provides a safe runId slug for start/generate.'
        },
        title: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_REPORT_TITLE_LENGTH_NEW,
          description: 'Optional report title (at most 200 characters) shown in HTML and JSON.'
        },
        results: {
          type: 'array',
          minItems: 0,
          maxItems: MAX_REPORT_RESULTS,
          description: 'Explicit schema-limited result entries for generate only (up to 500).',
          items: {
            type: 'object',
            properties: {
              tool: { type: 'string', minLength: 1, maxLength: 120 },
              timestamp: {
                type: 'string',
                minLength: 1,
                maxLength: 64,
                description: 'Optional ISO date; defaults to report createdAt.'
              },
              build: { anyOf: [{ type: 'null' }, buildParameterSchema] },
              ok: { type: 'boolean' },
              summary: { type: 'string', maxLength: MAX_REPORT_SUMMARY_LENGTH },
              warnings: {
                type: 'array',
                maxItems: MAX_REPORT_WARNINGS,
                items: { type: 'string', maxLength: 1000 }
              },
              evidenceRefs: {
                type: 'array',
                maxItems: MAX_REPORT_EVIDENCE_REFS,
                items: { type: 'string', minLength: 1, maxLength: 1000 }
              },
              details: {
                type: 'object',
                additionalProperties: true,
                description: 'Optional JSON details/metrics/assertions (at most 64 KiB, depth 12).'
              }
            },
            required: ['tool', 'ok'],
            additionalProperties: false
          }
        },
        includeImages: {
          type: 'boolean',
          default: true,
          description:
            'Inline valid PNG evidence as data URIs while under maxArtifactBytes (default true).'
        },
        maxArtifactBytes: {
          type: 'integer',
          minimum: 0,
          maximum: MAX_MAX_ARTIFACT_BYTES,
          default: DEFAULT_MAX_ARTIFACT_BYTES,
          description:
            'Total inline PNG evidence budget and export byte cap, 0-100 MiB (default 25 MiB); oversized images are referenced and warned, never truncated.'
        },
        exportPath: {
          type: 'string',
          minLength: 1,
          maxLength: 4096,
          description:
            'Project-relative directory to export report.html/report.json/assets/evidence (finish/generate/export; requires write --project-write).'
        },
        maxReports: {
          type: 'integer',
          minimum: 1,
          maximum: 200,
          default: DEFAULT_REPORT_RETENTION_COUNT,
          description:
            'Keep at most this many latest test_report bundles when pruning on finish/generate (default 20).'
        },
        maxReportAgeDays: {
          type: 'integer',
          minimum: 1,
          maximum: 3650,
          default: DEFAULT_REPORT_RETENTION_DAYS,
          description:
            'Prune test_report bundles older than this many days on finish/generate (default 30).'
        },
        kind: {
          anyOf: [
            { type: 'string', enum: [...REPORT_KINDS] },
            {
              type: 'array',
              minItems: 1,
              maxItems: REPORT_KINDS.length,
              uniqueItems: true,
              items: { type: 'string', enum: [...REPORT_KINDS] }
            }
          ],
          description: 'List-only report kind filter: one kind or 1-6 unique kinds.'
        },
        runId: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$',
          description: 'Export-only stored bundle runId.'
        },
        includeEvidence: {
          type: 'boolean',
          default: true,
          description:
            'Export-only: include permitted assets and referenced evidence (default true).'
        },
        overwrite: {
          type: 'boolean',
          default: false,
          description: 'Export-only: replace conflicting planned files atomically (default false).'
        }
      },
      required: ['action'],
      additionalProperties: false,
      $comment:
        'Runtime validation rejects results outside generate, retention outside finish/generate, kind outside list, runId/includeEvidence/overwrite outside export, and exportPath outside finish/generate/export; export requires safe runId and project-relative exportPath; explicit result details are checked for 64 KiB size, depth 12 and plain JSON values.'
    },
    permission: 'read',
    parse: (args) => testReportArgs.parse(args),
    execute: async (args, ctx) => {
      const projectDir = ctx.session.projectDir
      if (!projectDir) throw new Error(NO_PROJECT_MESSAGE)

      if (args.action === 'list') {
        const listed = await listTestReports(
          ctx.session.artifacts,
          args.kind !== undefined ? { kind: args.kind } : {}
        )
        const active = ctx.session.activeTestReport
        return {
          action: 'list',
          ok: true,
          build: primaryBuild(ctx.session),
          serverVersion: SERVER_VERSION,
          count: listed.reports.length,
          reports: listed.reports,
          warnings: listed.warnings,
          active:
            active === null
              ? null
              : {
                  runId: active.runId,
                  title: active.title,
                  startedAt: active.startedAt,
                  resultsCount: active.results.length
                }
        }
      }

      if (args.action === 'start') {
        const run = ctx.session.startTestReportRun({
          ...(args.name !== undefined ? { name: args.name } : {}),
          ...(args.title !== undefined ? { title: args.title } : {}),
          ...(args.includeImages !== undefined ? { includeImages: args.includeImages } : {}),
          ...(args.maxArtifactBytes !== undefined
            ? { maxArtifactBytes: args.maxArtifactBytes }
            : {}),
          ...(overrides.now !== undefined ? { now: overrides.now } : {}),
          ...(overrides.newId !== undefined ? { newId: overrides.newId } : {})
        })
        return {
          action: 'start',
          ok: true,
          active: true,
          runId: run.runId,
          ...(run.name !== undefined ? { name: run.name } : {}),
          title: run.title,
          startedAt: run.startedAt,
          includeImages: run.includeImages,
          maxArtifactBytes: run.maxArtifactBytes,
          resultsCount: run.results.length,
          build: primaryBuild(ctx.session),
          serverVersion: SERVER_VERSION
        }
      }

      if (args.action === 'abort') {
        const active = ctx.session.clearTestReportRun()
        if (active === null) {
          return {
            action: 'abort',
            ok: true,
            aborted: false,
            active: false,
            warnings: ['No test report run was active.'],
            build: primaryBuild(ctx.session),
            serverVersion: SERVER_VERSION
          }
        }
        return {
          action: 'abort',
          ok: true,
          aborted: true,
          active: false,
          runId: active.runId,
          resultsDiscarded: active.results.length,
          build: primaryBuild(ctx.session),
          serverVersion: SERVER_VERSION
        }
      }

      if (args.action === 'export') {
        if (!ctx.session.allows('write')) {
          throw new Error(REPORT_EXPORT_PERMISSION_MESSAGE)
        }
        if (args.runId === undefined) {
          throw new Error("Test report action 'export' requires a runId.")
        }
        if (args.exportPath === undefined) {
          throw new Error("Test report action 'export' requires an exportPath directory.")
        }
        try {
          return await exportReportBundle(ctx.session.artifacts, projectDir, {
            runId: args.runId,
            exportPath: args.exportPath,
            includeEvidence: args.includeEvidence ?? true,
            overwrite: args.overwrite ?? false,
            ...(args.maxArtifactBytes !== undefined
              ? { maxArtifactBytes: args.maxArtifactBytes }
              : {})
          })
        } catch (error) {
          throw new Error(sentence(errorMessage(error)), { cause: error })
        }
      }

      let exportTarget: ExportTarget | undefined
      if (args.action === 'finish') {
        if (ctx.session.activeTestReport === null) {
          throw new Error(NO_ACTIVE_RUN_MESSAGE)
        }
      }
      if (args.exportPath !== undefined) {
        exportTarget = await resolveExportTarget(ctx, args.exportPath)
      }

      if (args.action === 'finish') {
        const active = ctx.session.activeTestReport
        if (active === null) throw new Error(NO_ACTIVE_RUN_MESSAGE)
        const createdAt = now().toISOString()
        const prepared = await prepareTestReport({
          runId: active.runId,
          title: args.title ?? active.title,
          ...(args.name !== undefined
            ? { name: args.name }
            : active.name !== undefined
              ? { name: active.name }
              : {}),
          createdAt,
          startedAt: active.startedAt,
          serverVersion: SERVER_VERSION,
          build: primaryBuild(ctx.session),
          machine: currentMachine(ctx.session),
          videoStandard: currentVideoStandard(ctx.session),
          results: active.results,
          store: ctx.session.artifacts,
          includeImages: args.includeImages ?? active.includeImages,
          maxArtifactBytes: args.maxArtifactBytes ?? active.maxArtifactBytes,
          runWarnings: active.warnings
        })
        if (exportTarget !== undefined) {
          await preflightPreparedExport(exportTarget, prepared)
        }
        let bundle
        try {
          bundle = await writeTestReportBundle(prepared, ctx.session.artifacts)
        } catch (error) {
          throw new Error(sentence(errorMessage(error)), { cause: error })
        }
        if (exportTarget !== undefined) {
          await exportReportOrRollback(ctx, exportTarget, prepared, bundle)
        }
        ctx.session.clearTestReportRun()
        const pruned = await pruneSafely(ctx, args, overrides)
        return {
          action: 'finish',
          ok: true,
          runId: prepared.manifest.runId,
          title: prepared.manifest.title,
          build: prepared.manifest.build,
          builds: manifestBuilds(prepared.manifest),
          serverVersion: SERVER_VERSION,
          createdAt: prepared.manifest.createdAt,
          startedAt: active.startedAt,
          summary: prepared.manifest.summary,
          resultsCount: prepared.manifest.results.length,
          reportPath: bundle.htmlPath,
          reportJsonPath: bundle.jsonPath,
          assetsPath: bundle.assetsDir,
          reportDir: bundle.reportDir,
          artifacts: prepared.manifest.artifacts,
          ...(exportTarget !== undefined ? { exportPath: exportTarget.target } : {}),
          warnings: [...prepared.warnings, ...pruned.warnings],
          prunedReports: pruned.removed
        }
      }

      if (args.action !== 'generate') {
        throw new Error('Unsupported test_report action.')
      }
      const generatedAt = now()
      const createdAt = generatedAt.toISOString()
      const runId = generateReportRunId(args.name, generatedAt, overrides.newId)
      const title = args.title ?? args.name ?? 'Commodore test report'
      const prepared = await prepareTestReport({
        runId,
        title,
        ...(args.name !== undefined ? { name: args.name } : {}),
        createdAt,
        startedAt: createdAt,
        serverVersion: SERVER_VERSION,
        build: primaryBuild(ctx.session),
        machine: currentMachine(ctx.session),
        videoStandard: currentVideoStandard(ctx.session),
        results: args.results ?? [],
        store: ctx.session.artifacts,
        includeImages: args.includeImages ?? true,
        maxArtifactBytes: args.maxArtifactBytes ?? DEFAULT_MAX_ARTIFACT_BYTES,
        runWarnings: []
      })
      if (exportTarget !== undefined) {
        await preflightPreparedExport(exportTarget, prepared)
      }
      let bundle
      try {
        bundle = await writeTestReportBundle(prepared, ctx.session.artifacts)
      } catch (error) {
        throw new Error(sentence(errorMessage(error)), { cause: error })
      }
      if (exportTarget !== undefined) {
        await exportReportOrRollback(ctx, exportTarget, prepared, bundle)
      }
      const pruned = await pruneSafely(ctx, args, overrides)
      return {
        action: 'generate',
        ok: true,
        runId: prepared.manifest.runId,
        title: prepared.manifest.title,
        build: prepared.manifest.build,
        builds: manifestBuilds(prepared.manifest),
        serverVersion: SERVER_VERSION,
        createdAt,
        startedAt: createdAt,
        summary: prepared.manifest.summary,
        resultsCount: prepared.manifest.results.length,
        reportPath: bundle.htmlPath,
        reportJsonPath: bundle.jsonPath,
        assetsPath: bundle.assetsDir,
        reportDir: bundle.reportDir,
        artifacts: prepared.manifest.artifacts,
        ...(exportTarget !== undefined ? { exportPath: exportTarget.target } : {}),
        warnings: [...prepared.warnings, ...pruned.warnings],
        prunedReports: pruned.removed
      }
    }
  }
}
