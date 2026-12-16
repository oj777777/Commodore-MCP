// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod'
import { frameBudgetMarkerFromConfig } from '../../core/main/project/config'
import {
  DEFAULT_MAX_FRAMES,
  GAMEPLAY_WALL_BUDGET_MS,
  MAX_CAPTURE_NAME_LENGTH,
  MAX_FRAMES,
  MAX_LABEL_LENGTH,
  MAX_MEASURE_NAME_LENGTH,
  MAX_REPORT_NAME_LENGTH,
  MAX_SCENARIO_STEPS,
  MAX_SCREEN_TEXT_REGEX_LENGTH,
  parseGameplayScenario,
  runGameplayTest,
  type GameplayBackend,
  type GameplayBackendContext,
  type GameplayBackendHandle,
  type GameplayKeyboardCapability,
  type GameplayTestDeps,
  type GameplayTestRequest
} from '../../core/main/vice/gameplay'
import { ViceSession } from '../../core/main/vice/session'
import type { BuildIdentity, MachineId } from '../../core/shared/types'
import { NO_PROJECT_MESSAGE } from '../session'
import type { McpSession } from '../session'
import { SERVER_VERSION } from '../version'
import type { McpToolDef } from './types'

const includeImagesSchema = z.enum(['none', 'failures', 'all'])
const sourceSchema = z.enum(['last_build', 'running', 'build_id'])
const targetSchema = z.enum(['isolated', 'primary'])

const gameplayArgsSchema = z
  .object({
    name: z.string().min(1).max(120).optional(),
    target: targetSchema.default('isolated'),
    source: sourceSchema.optional(),
    buildId: z.string().min(1).max(128).optional(),
    snapshot: z.string().min(1).max(4096).optional(),
    scenario: z.union([z.record(z.unknown()), z.string().min(1).max(4096)]),
    maxFrames: z.number().int().min(1).max(MAX_FRAMES).default(DEFAULT_MAX_FRAMES),
    stopOnFailure: z.boolean().default(true),
    resume: z.boolean().default(false),
    includeImages: includeImagesSchema.optional(),
    includeImage: z.boolean().optional(),
    reportName: z.string().min(1).max(MAX_REPORT_NAME_LENGTH).optional(),
    exportPath: z.string().min(1).max(4096).optional()
  })
  .strict()

export type GameplayArgs = z.infer<typeof gameplayArgsSchema>

export interface GameplayToolDeps {
  createSession?: () => ViceSession
  createBackend?: (
    context: GameplayBackendContext
  ) => Promise<GameplayBackendHandle> | GameplayBackendHandle
  keyboardCapability?: (machine: MachineId) => GameplayKeyboardCapability
  now?: () => Date
  newId?: () => string
  wallTimeoutMs?: number
  cleanupGraceMs?: number
}

const SAFE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function sentence(message: string): string {
  const trimmed = message.trim().replace(/\s+/g, ' ')
  if (trimmed === '') return 'The gameplay test operation failed.'
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`
}

function formatZodError(error: unknown): Error {
  if (error instanceof z.ZodError) {
    const issue = error.issues[0]
    if (issue !== undefined) {
      const path = issue.path.length > 0 ? `${issue.path.join('.')}: ` : ''
      return new Error(sentence(`Invalid gameplay_test argument ${path}${issue.message}`))
    }
  }
  return error instanceof Error ? error : new Error(String(error))
}

function requireSafeReportName(value: string): string {
  if (
    value.length === 0 ||
    value.length > MAX_REPORT_NAME_LENGTH ||
    !SAFE_NAME_PATTERN.test(value) ||
    value.endsWith('.') ||
    /\.(?:json|html)$/i.test(value)
  ) {
    throw new Error(
      `Gameplay test reportName must be 1-${MAX_REPORT_NAME_LENGTH} characters from letters, digits, dot, underscore and dash and must not end in .json or .html.`
    )
  }
  return value
}

function normalizedRequest(raw: unknown): GameplayTestRequest {
  let parsed: GameplayArgs
  try {
    parsed = gameplayArgsSchema.parse(raw)
  } catch (error) {
    throw formatZodError(error)
  }
  if (parsed.target === 'isolated' && parsed.resume) {
    throw new Error(
      'Gameplay test resume is only supported for target "primary"; omit resume or use target "primary".'
    )
  }
  if (parsed.source === 'build_id' && parsed.buildId === undefined) {
    throw new Error('Gameplay test source "build_id" requires buildId.')
  }
  if (parsed.buildId !== undefined && parsed.source !== undefined && parsed.source !== 'build_id') {
    throw new Error('Gameplay test buildId requires source "build_id" or an omitted source.')
  }
  if (parsed.target === 'primary' && parsed.source !== undefined && parsed.source !== 'running') {
    throw new Error(
      'Gameplay test target "primary" always uses the live running build; use source "running" or omit source.'
    )
  }
  if (parsed.target === 'primary' && parsed.buildId !== undefined) {
    throw new Error(
      'Gameplay test target "primary" cannot select buildId; it uses the live running build.'
    )
  }
  if (parsed.includeImage !== undefined && parsed.includeImages !== undefined) {
    const conflict =
      (parsed.includeImage && parsed.includeImages !== 'all') ||
      (!parsed.includeImage && parsed.includeImages !== 'none')
    if (conflict) {
      throw new Error(
        'Gameplay test includeImage conflicts with includeImages; use includeImage:true with "all" or includeImage:false with "none".'
      )
    }
  }
  const includeImages =
    parsed.includeImages ??
    (parsed.includeImage === true ? 'all' : parsed.includeImage === false ? 'none' : 'failures')
  const reportName =
    parsed.reportName !== undefined ? requireSafeReportName(parsed.reportName) : undefined
  if (parsed.snapshot?.includes('\0') === true) {
    throw new Error('Gameplay test snapshot must not contain NUL bytes.')
  }
  if (parsed.exportPath?.includes('\0') === true) {
    throw new Error('Gameplay test exportPath must not contain NUL bytes.')
  }
  const scenario =
    typeof parsed.scenario === 'string' ? parsed.scenario : parseGameplayScenario(parsed.scenario)
  const source = parsed.source
  return {
    ...(parsed.name !== undefined ? { name: parsed.name } : {}),
    target: parsed.target,
    ...(source !== undefined ? { source } : {}),
    ...(parsed.buildId !== undefined ? { buildId: parsed.buildId } : {}),
    ...(parsed.snapshot !== undefined ? { snapshot: parsed.snapshot } : {}),
    scenario,
    maxFrames: parsed.maxFrames,
    stopOnFailure: parsed.stopOnFailure,
    resume: parsed.resume,
    includeImages,
    ...(reportName !== undefined ? { reportName } : {}),
    ...(parsed.exportPath !== undefined ? { exportPath: parsed.exportPath } : {})
  }
}

const waitConditionSchema = {
  oneOf: [
    {
      type: 'object',
      properties: {
        type: { type: 'string', const: 'memory' },
        address: { type: 'integer', minimum: 0, maximum: 65535 },
        size: { type: 'integer', enum: [1, 2] },
        compare: {
          type: 'string',
          enum: ['eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'changed']
        },
        value: { type: 'integer', minimum: 0, maximum: 65535 }
      },
      required: ['type', 'address', 'size', 'compare'],
      additionalProperties: false
    },
    {
      type: 'object',
      properties: {
        type: { type: 'string', const: 'register' },
        register: { type: 'string', enum: ['A', 'X', 'Y', 'SP', 'PC', 'FL'] },
        compare: {
          type: 'string',
          enum: ['eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'changed']
        },
        value: { type: 'integer', minimum: 0, maximum: 65535 }
      },
      required: ['type', 'register', 'compare'],
      additionalProperties: false
    },
    {
      type: 'object',
      properties: {
        type: { type: 'string', const: 'raster' },
        line: { type: 'integer', minimum: 0, maximum: 65535 },
        cycle: { type: 'integer', minimum: 0, maximum: 65535 }
      },
      required: ['type', 'line'],
      additionalProperties: false
    },
    {
      type: 'object',
      properties: {
        type: { type: 'string', const: 'frame' },
        frame: { type: 'integer', minimum: 0 }
      },
      required: ['type', 'frame'],
      additionalProperties: false
    },
    {
      type: 'object',
      properties: {
        type: { type: 'string', const: 'expression' },
        expression: { type: 'string', minLength: 1, maxLength: 255 }
      },
      required: ['type', 'expression'],
      additionalProperties: false
    }
  ]
}

const regionSchema = {
  type: 'object',
  properties: {
    x: { type: 'integer', minimum: 0, maximum: 319 },
    y: { type: 'integer', minimum: 0, maximum: 199 },
    width: { type: 'integer', minimum: 1, maximum: 320 },
    height: { type: 'integer', minimum: 1, maximum: 200 },
    scale: { type: 'integer', minimum: 1, maximum: 8 }
  },
  required: ['x', 'y', 'width', 'height', 'scale'],
  additionalProperties: false
}

const assertionSchema = {
  oneOf: [
    {
      type: 'object',
      properties: {
        kind: { type: 'string', const: 'memory' },
        address: { type: 'integer', minimum: 0, maximum: 65535 },
        expected: {
          oneOf: [
            { type: 'integer', minimum: 0, maximum: 255 },
            {
              type: 'array',
              minItems: 1,
              maxItems: 4096,
              items: { type: 'integer', minimum: 0, maximum: 255 }
            }
          ]
        },
        mask: { type: 'integer', minimum: 0, maximum: 255 },
        compare: { type: 'string', enum: ['eq', 'ne'] }
      },
      required: ['kind', 'address', 'expected'],
      additionalProperties: false
    },
    {
      type: 'object',
      properties: {
        kind: { type: 'string', const: 'register' },
        register: { type: 'string', enum: ['A', 'X', 'Y', 'SP', 'PC', 'FL'] },
        compare: { type: 'string', enum: ['eq', 'ne'] },
        value: { type: 'integer', minimum: 0, maximum: 65535 }
      },
      required: ['kind', 'register', 'compare', 'value'],
      additionalProperties: false
    },
    {
      type: 'object',
      properties: {
        kind: { type: 'string', const: 'screenText' },
        contains: { type: 'string', minLength: 1, maxLength: 200 },
        regex: { type: 'string', minLength: 1, maxLength: MAX_SCREEN_TEXT_REGEX_LENGTH }
      },
      required: ['kind'],
      additionalProperties: false
    },
    {
      type: 'object',
      properties: {
        kind: { type: 'string', const: 'pixel' },
        x: { type: 'integer', minimum: 0, maximum: 319 },
        y: { type: 'integer', minimum: 0, maximum: 199 },
        color: { type: 'integer', minimum: 0, maximum: 15 }
      },
      required: ['kind', 'x', 'y', 'color'],
      additionalProperties: false
    },
    {
      type: 'object',
      properties: {
        kind: { type: 'string', const: 'symbol' },
        symbol: { type: 'string', minLength: 1, maxLength: 128 },
        compare: { type: 'string', enum: ['eq', 'ne'] },
        value: { type: 'integer', minimum: 0, maximum: 65535 }
      },
      required: ['kind', 'symbol', 'compare', 'value'],
      additionalProperties: false
    }
  ]
}

const scenarioSchema = {
  type: 'object',
  properties: {
    schemaVersion: { type: 'integer', const: 1 },
    name: { type: 'string', minLength: 1, maxLength: 120 },
    steps: {
      type: 'array',
      maxItems: MAX_SCENARIO_STEPS,
      items: {
        oneOf: [
          {
            type: 'object',
            properties: {
              op: { type: 'string', const: 'waitFrames' },
              count: { type: 'integer', minimum: 1, maximum: MAX_FRAMES }
            },
            required: ['op', 'count'],
            additionalProperties: false
          },
          {
            type: 'object',
            properties: {
              op: { type: 'string', const: 'waitUntil' },
              condition: waitConditionSchema,
              timeoutFrames: { type: 'integer', minimum: 1, maximum: MAX_FRAMES }
            },
            required: ['op', 'condition'],
            additionalProperties: false
          },
          {
            type: 'object',
            properties: {
              op: { type: 'string', const: 'joystick' },
              port: { type: 'integer', enum: [1, 2] },
              action: { type: 'string', enum: ['set', 'press', 'release'] },
              up: { type: 'boolean' },
              down: { type: 'boolean' },
              left: { type: 'boolean' },
              right: { type: 'boolean' },
              fire: { type: 'boolean' },
              frames: { type: 'integer', minimum: 1, maximum: 600 }
            },
            required: ['op', 'action'],
            additionalProperties: false
          },
          {
            type: 'object',
            properties: {
              op: { type: 'string', const: 'keyboard' },
              action: { type: 'string', enum: ['down', 'up', 'tap', 'release'] },
              keys: {
                type: 'array',
                minItems: 1,
                maxItems: 64,
                uniqueItems: true,
                items: { type: 'string', minLength: 1, maxLength: 32 }
              },
              frames: { type: 'integer', minimum: 1, maximum: 600 }
            },
            required: ['op', 'action', 'keys'],
            additionalProperties: false
          },
          {
            type: 'object',
            properties: {
              op: { type: 'string', const: 'capture' },
              name: { type: 'string', minLength: 1, maxLength: MAX_CAPTURE_NAME_LENGTH },
              region: regionSchema,
              includeImage: { type: 'boolean' }
            },
            required: ['op', 'name'],
            additionalProperties: false
          },
          {
            type: 'object',
            properties: {
              op: { type: 'string', const: 'assert' },
              assertion: assertionSchema,
              message: { type: 'string', minLength: 1, maxLength: MAX_LABEL_LENGTH }
            },
            required: ['op', 'assertion'],
            additionalProperties: false
          },
          {
            type: 'object',
            properties: {
              op: { type: 'string', const: 'assertUntil' },
              condition: waitConditionSchema,
              timeoutFrames: { type: 'integer', minimum: 1, maximum: MAX_FRAMES },
              message: { type: 'string', minLength: 1, maxLength: MAX_LABEL_LENGTH }
            },
            required: ['op', 'condition'],
            additionalProperties: false
          },
          {
            type: 'object',
            properties: {
              op: { type: 'string', const: 'checkpoint' },
              name: { type: 'string', minLength: 1, maxLength: 64 }
            },
            required: ['op', 'name'],
            additionalProperties: false
          },
          {
            type: 'object',
            properties: {
              op: { type: 'string', const: 'restore' },
              name: { type: 'string', minLength: 1, maxLength: 80 }
            },
            required: ['op', 'name'],
            additionalProperties: false
          },
          {
            type: 'object',
            properties: {
              op: { type: 'string', const: 'measure' },
              kind: { type: 'string', enum: ['budget', 'profile', 'sid'] },
              name: { type: 'string', minLength: 1, maxLength: MAX_MEASURE_NAME_LENGTH },
              options: { type: 'object', additionalProperties: true }
            },
            required: ['op', 'kind', 'name'],
            additionalProperties: false
          },
          {
            type: 'object',
            properties: {
              op: { type: 'string', const: 'endMeasure' },
              name: { type: 'string', minLength: 1, maxLength: MAX_MEASURE_NAME_LENGTH }
            },
            required: ['op', 'name'],
            additionalProperties: false
          },
          {
            type: 'object',
            properties: {
              op: { type: 'string', const: 'label' },
              text: { type: 'string', minLength: 1, maxLength: MAX_LABEL_LENGTH }
            },
            required: ['op', 'text'],
            additionalProperties: false
          }
        ]
      }
    }
  },
  required: ['schemaVersion', 'steps'],
  additionalProperties: false,
  $comment:
    'Steps are validated strictly at runtime: known op fields only, no recursive gameplay_test/batch_execute/test_report ops, measure/endMeasure must pair and not nest, capture/checkpoint/restore names must be safe flat names, checkpoint/restore names must not end in .vsf or .json, screenText requires contains or regex and regexes must use the documented ReDoS-safe subset, and measure options are strict per kind.'
}

function permissionSet(
  session: McpSession
): ReadonlySet<'read' | 'write' | 'emulator-control' | 'emulator-write'> {
  const direct = (
    session as unknown as {
      permissions?: ReadonlySet<'read' | 'write' | 'emulator-control' | 'emulator-write'>
    }
  ).permissions
  if (direct !== undefined) return direct
  const permissions = new Set<'read' | 'write' | 'emulator-control' | 'emulator-write'>()
  for (const permission of ['read', 'write', 'emulator-control', 'emulator-write'] as const) {
    if (session.allows(permission)) permissions.add(permission)
  }
  return permissions
}

function currentVideoStandard(session: McpSession): 'PAL' | 'NTSC' {
  const candidate = session as unknown as {
    videoStandard?: 'PAL' | 'NTSC'
    control?: { videoStandard?: 'PAL' | 'NTSC' }
  }
  const value = candidate.control?.videoStandard ?? candidate.videoStandard ?? 'PAL'
  return value === 'NTSC' ? 'NTSC' : 'PAL'
}

/**
 * Run deterministic gameplay scenarios with waits, input, assertions, measures
 * and automatic failure evidence in isolated temporary or live primary VICE.
 * Registered in 3.0.0 and never batch-allowlisted.
 */
export function gameplayTestTool(
  overrides: Partial<GameplayToolDeps> = {}
): McpToolDef<GameplayTestRequest> {
  return {
    name: 'gameplay_test',
    description:
      'Run deterministic gameplay scenarios with waits, input, assertions, measures and failure evidence in isolated or primary VICE.',
    parameters: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          minLength: 1,
          maxLength: 120,
          description: 'Optional scenario run name of at most 120 characters.'
        },
        target: {
          type: 'string',
          enum: ['isolated', 'primary'],
          default: 'isolated',
          description:
            'isolated (default) spawns a fresh temporary VICE without touching primary; primary runs on the live session.'
        },
        source: {
          type: 'string',
          enum: ['last_build', 'running', 'build_id'],
          description:
            'Isolated build source: last_build (default), running (primary verified identity) or build_id (requires buildId); primary must use running or omit.'
        },
        buildId: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          description:
            'Verified immutable build ID for source build_id (or when source is omitted).'
        },
        snapshot: {
          type: 'string',
          minLength: 1,
          maxLength: 4096,
          description:
            'Confined snapshot cache name or .vsf path to start from; requires emulator-write (--full or --agent).'
        },
        scenario: {
          oneOf: [scenarioSchema, { type: 'string', minLength: 1, maxLength: 4096 }],
          description:
            'Inline scenario object or confined project/artifact JSON path (at most 1 MiB).'
        },
        maxFrames: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_FRAMES,
          default: DEFAULT_MAX_FRAMES,
          description: `Maximum frames advanced across the scenario, 1-${MAX_FRAMES} (default ${DEFAULT_MAX_FRAMES}).`
        },
        stopOnFailure: {
          type: 'boolean',
          default: true,
          description:
            'Stop remaining steps on the first failure (default true); false continues and collects all failures.'
        },
        resume: {
          type: 'boolean',
          default: false,
          description:
            'Resume the primary CPU after normal completion (primary only; default false leaves it stopped).'
        },
        includeImages: {
          type: 'string',
          enum: ['none', 'failures', 'all'],
          default: 'failures',
          description:
            'Inline PNG evidence policy: none, failures only (default), or all; capped at 4 images with imagesOmitted.'
        },
        includeImage: {
          type: 'boolean',
          description:
            'Alias for includeImages when includeImages is omitted: true means all, false means none.'
        },
        reportName: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_REPORT_NAME_LENGTH,
          description:
            'Optional safe flat label (1-48 chars) used in the reports/ run folder and report.json name.'
        },
        exportPath: {
          type: 'string',
          minLength: 1,
          maxLength: 4096,
          description:
            'Optional project export path for report.json; requires write permission (--project-write).'
        }
      },
      required: ['scenario'],
      additionalProperties: false,
      $comment:
        'Runtime validation rejects resume with target isolated, includeImage conflicts with includeImages, buildId/source and primary source mismatches, unsafe reportName, recursive gameplay_test/batch_execute/test_report scenario steps and invalid scenario ops before any VICE session or file side effect. snapshot/checkpoint/restore steps require emulator-write (--full or --agent) and exportPath requires write (--project-write), both preflighted before execution.'
    },
    permission: 'emulator-control',
    parse: (args) => normalizedRequest(args),
    execute: async (args, ctx) => {
      const session = ctx.session
      const projectDir = session.projectDir
      if (!projectDir) throw new Error(NO_PROJECT_MESSAGE)
      let configMarker
      try {
        configMarker = frameBudgetMarkerFromConfig(session.config)
      } catch (error) {
        throw new Error(sentence(errorMessage(error)), { cause: error })
      }
      const vice = session.vice as unknown as {
        live?: boolean
        state?: string
        runningBuild?: BuildIdentity
        lastOptions?: { model?: string }
      }
      const live =
        typeof vice.live === 'boolean'
          ? vice.live
          : vice.state === 'running' || vice.state === 'stopped'
      const defaultVideoStandard = currentVideoStandard(session)
      const deps: GameplayTestDeps = {
        store: session.artifacts,
        projectDir,
        defaultVideoStandard,
        machine: session.config?.machine ?? 'c64',
        primary: {
          live,
          ...(vice.runningBuild !== undefined ? { runningBuild: vice.runningBuild } : {}),
          videoStandard: defaultVideoStandard,
          ...(vice.lastOptions?.model !== undefined ? { model: vice.lastOptions.model } : {}),
          session: session.vice,
          control: session.control
        },
        ...(session.lastBuild !== undefined ? { lastBuild: session.lastBuild } : {}),
        serverVersion: SERVER_VERSION,
        permissions: permissionSet(session),
        ...(configMarker !== undefined ? { configMarker } : {}),
        ...(overrides.createSession !== undefined
          ? { createSession: overrides.createSession }
          : {}),
        ...(overrides.createBackend !== undefined
          ? { createBackend: overrides.createBackend }
          : {}),
        ...(overrides.keyboardCapability !== undefined
          ? { keyboardCapability: overrides.keyboardCapability }
          : {}),
        ...(overrides.now !== undefined ? { now: overrides.now } : {}),
        ...(overrides.newId !== undefined ? { newId: overrides.newId } : {}),
        ...(overrides.wallTimeoutMs !== undefined
          ? { wallTimeoutMs: overrides.wallTimeoutMs }
          : {}),
        ...(overrides.cleanupGraceMs !== undefined
          ? { cleanupGraceMs: overrides.cleanupGraceMs }
          : {})
      }
      const outcome = await runGameplayTest(args, deps)
      const result: Record<string, unknown> = { ...outcome.result }
      if (outcome.inlineImages.length > 0) result.__mcpImages = outcome.inlineImages
      return result
    }
  }
}

export const GAMEPLAY_WALL_BUDGET_DEFAULT_MS = GAMEPLAY_WALL_BUDGET_MS
export type { GameplayBackend }
