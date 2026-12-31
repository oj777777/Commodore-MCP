// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod'
import { frameBudgetConfigFromConfig, frameBudgetMarkerFromConfig } from '../../core/main/project/config'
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
  runGameplayTest,
  scenarioFromCompiledV1,
  type GameplayBackend,
  type GameplayBackendContext,
  type GameplayBackendHandle,
  type GameplayKeyboardCapability,
  type GameplayScenarioV2,
  type GameplayTestDeps,
  type GameplayTestRequest
} from '../../core/main/vice/gameplay'
import {
  DEFAULT_SCENARIO_TIMEOUT_MS,
  MAX_SCENARIO_TIMEOUT_MS,
  MAX_SCENARIO_VARS,
  MAX_SCENARIO_VAR_STRING_LENGTH,
  MIN_SCENARIO_TIMEOUT_MS,
  compileGameplayScenario,
  normalizeScenarioRetryPolicy,
  normalizeScenarioTimeoutMs,
  type CompiledScenario,
  type ScenarioVars
} from '../../core/main/vice/scenarioCompiler'
import { ViceSession } from '../../core/main/vice/session'
import type { BuildIdentity, MachineId } from '../../core/shared/types'
import { NO_PROJECT_MESSAGE } from '../session'
import type { McpSession } from '../session'
import { SERVER_VERSION } from '../version'
import type { McpToolDef } from './types'

const includeImagesSchema = z.enum(['none', 'failures', 'all'])
const sourceSchema = z.enum(['last_build', 'running', 'build_id'])
const targetSchema = z.enum(['isolated', 'primary'])
const VARIABLE_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
const RESERVED_VARIABLE_NAMES = new Set(['__proto__', 'prototype', 'constructor'])
const retrySchema = z
  .object({
    maxAttempts: z.number().int().min(1).max(5).optional(),
    falseStopRetries: z.number().int().min(0).max(5).optional()
  })
  .strict()
const scenarioVarsSchema = z
  .custom<ScenarioVars>(
    (value) => typeof value === 'object' && value !== null && !Array.isArray(value),
    { message: 'vars must be an object of scalar values' }
  )
  .superRefine((value, ctx) => {
    const keys = Object.keys(value)
    if (keys.length > MAX_SCENARIO_VARS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `must contain at most ${MAX_SCENARIO_VARS} entries`
      })
    }
    for (const key of keys) {
      if (RESERVED_VARIABLE_NAMES.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: `variable name "${key}" is reserved`
        })
      } else if (!VARIABLE_NAME_PATTERN.test(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: `variable name "${key}" must match ^[A-Za-z_][A-Za-z0-9_]{0,63}$`
        })
      }
      const entry = (value as Record<string, unknown>)[key]
      if (typeof entry === 'boolean') continue
      if (typeof entry === 'number') {
        if (!Number.isFinite(entry)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [key],
            message: 'must be a finite number'
          })
        }
        continue
      }
      if (typeof entry === 'string') {
        if (entry.length > MAX_SCENARIO_VAR_STRING_LENGTH) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [key],
            message: `must be at most ${MAX_SCENARIO_VAR_STRING_LENGTH} characters`
          })
        }
        continue
      }
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [key],
        message: 'must be a boolean, finite number or string'
      })
    }
  })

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
    exportPath: z.string().min(1).max(4096).optional(),
    retry: retrySchema.optional(),
    timeoutMs: z
      .number()
      .int()
      .min(MIN_SCENARIO_TIMEOUT_MS)
      .max(MAX_SCENARIO_TIMEOUT_MS)
      .default(DEFAULT_SCENARIO_TIMEOUT_MS),
    vars: scenarioVarsSchema.optional()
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

const INLINE_RAW_SCENARIOS = new WeakMap<object, unknown>()

const VALIDATION_ACTIVE_BUDGET_CONFIG = {
  mode: 'active' as const,
  subsystems: [
    {
      name: 'validation',
      start: { kind: 'pc' as const, address: 0 },
      end: { kind: 'pc' as const, address: 1 }
    }
  ],
  budgets: [{ name: 'validation', cycles: 19_656 }]
}

function isConfigDependentActiveBudgetError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /active-only field .* is not supported in period mode|active mode requires 1 to 16 subsystems/i.test(
    message
  )
}

function hasActiveBudgetCompileInput(config: unknown): boolean {
  if (typeof config !== 'object' || config === null || Array.isArray(config)) return false
  const record = config as Record<string, unknown>
  return (
    record.mode !== undefined ||
    record.subsystems !== undefined ||
    record.budgets !== undefined ||
    record.includeVicDmaEstimate !== undefined
  )
}

function compileInlineGameplayRequest(
  scenario: unknown,
  request: Pick<
    GameplayTestRequest,
    'vars' | 'stopOnFailure' | 'retry' | 'timeoutMs' | 'maxFrames'
  >,
  activeBudgetConfig?: unknown
): CompiledScenario {
  return compileGameplayScenario({
    scenario,
    ...(request.vars !== undefined ? { requestVars: request.vars } : {}),
    ...(activeBudgetConfig !== undefined ? { activeBudgetConfig } : {}),
    flags: {
      stopOnFailure: request.stopOnFailure,
      ...(request.retry !== undefined ? { retry: request.retry } : {}),
      ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
      maxFrames: request.maxFrames
    }
  })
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
  const retry = normalizeScenarioRetryPolicy(parsed.retry)
  const timeoutMs = normalizeScenarioTimeoutMs(parsed.timeoutMs)
  const vars = parsed.vars === undefined ? undefined : (parsed.vars as ScenarioVars)
  let scenario: GameplayTestRequest['scenario']
  let compiledScenario: CompiledScenario | undefined
  if (typeof parsed.scenario === 'string') {
    scenario = parsed.scenario
  } else {
    const compileInput = {
      ...(vars !== undefined ? { vars } : {}),
      stopOnFailure: parsed.stopOnFailure,
      retry,
      timeoutMs,
      maxFrames: parsed.maxFrames
    }
    let validationCompiled: CompiledScenario
    try {
      validationCompiled = compileInlineGameplayRequest(parsed.scenario, compileInput)
      compiledScenario = validationCompiled
    } catch (error) {
      if (!isConfigDependentActiveBudgetError(error)) throw error
      // Validation only: the project config can supply active defaults or mode,
      // so parse accepts the config-dependent shape and execution compiles once
      // with the real project frame-budget config.
      validationCompiled = compileInlineGameplayRequest(
        parsed.scenario,
        compileInput,
        VALIDATION_ACTIVE_BUDGET_CONFIG
      )
    }
    scenario =
      validationCompiled.schemaVersion === 1
        ? scenarioFromCompiledV1(validationCompiled)
        : (parsed.scenario as GameplayScenarioV2)
  }
  const source = parsed.source
  const request: GameplayTestRequest = {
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
    retry,
    timeoutMs,
    ...(vars !== undefined ? { vars } : {}),
    ...(compiledScenario !== undefined ? { compiledScenario } : {}),
    ...(reportName !== undefined ? { reportName } : {}),
    ...(parsed.exportPath !== undefined ? { exportPath: parsed.exportPath } : {})
  }
  if (typeof parsed.scenario !== 'string') INLINE_RAW_SCENARIOS.set(request, parsed.scenario)
  return request
}

const edgeProperty = { type: 'string', enum: ['rising', 'level'] }
const spaceSelectorProperties = {
  bank: { type: 'string', minLength: 1 },
  io: { type: 'boolean', const: true },
  colorRam: { type: 'boolean', const: true }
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
        value: { type: 'integer', minimum: 0, maximum: 65535 },
        edge: edgeProperty,
        ...spaceSelectorProperties
      },
      required: ['type', 'address', 'size', 'compare'],
      additionalProperties: false,
      $comment:
        'At most one of bank/io/colorRam may be selected; compare changed rejects explicit edge; edge defaults to rising for boolean predicates.'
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
        value: { type: 'integer', minimum: 0, maximum: 65535 },
        edge: edgeProperty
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
    },
    {
      type: 'object',
      properties: {
        type: { type: 'string', const: 'memoryHash' },
        address: { type: 'integer', minimum: 0, maximum: 65535 },
        length: { type: 'integer', minimum: 1, maximum: 4096 },
        algorithm: {
          type: 'string',
          enum: ['fnv1a32', 'crc32', 'crc16ccitt', 'sha256'],
          default: 'fnv1a32'
        },
        compare: { type: 'string', enum: ['eq', 'ne', 'changed'] },
        expected: { type: 'string' },
        edge: edgeProperty,
        ...spaceSelectorProperties
      },
      required: ['type', 'address', 'length', 'compare'],
      additionalProperties: false,
      $comment:
        'expected is required for eq/ne and forbidden for changed; expected digests normalize from optional 0x and case to exact algorithm width; address+length-1 <= 65535; condition length cap 4096; compare changed rejects edge; at most one space selector.'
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
          description:
            'One byte (0-255), a little-endian two-byte word (256-65535) at the address, or a byte sequence.',
          oneOf: [
            { type: 'integer', minimum: 0, maximum: 65535 },
            {
              type: 'array',
              minItems: 1,
              maxItems: 4096,
              items: { type: 'integer', minimum: 0, maximum: 255 }
            }
          ]
        },
        mask: {
          type: 'integer',
          minimum: 0,
          maximum: 255,
          description:
            'Optional mask for a single-byte numeric expected value (0-255) only; forbidden with words or byte sequences.'
        },
        compare: { type: 'string', enum: ['eq', 'ne'] }
      },
      required: ['kind', 'address', 'expected'],
      additionalProperties: false,
      $comment:
        'Runtime validation resolves numeric expected values 256-65535 as two-byte little-endian words (length 2), rejects mask with words or sequences, and enforces address + resolved length - 1 <= $ffff (65535); JSON Schema cannot compare these fields.'
    },
    {
      type: 'object',
      properties: {
        kind: { type: 'string', const: 'memoryHash' },
        address: { type: 'integer', minimum: 0, maximum: 65535 },
        length: { type: 'integer', minimum: 1, maximum: 65536 },
        algorithm: {
          type: 'string',
          enum: ['fnv1a32', 'crc32', 'crc16ccitt', 'sha256'],
          default: 'fnv1a32'
        },
        expected: { type: 'string', minLength: 1 },
        compare: { type: 'string', enum: ['eq', 'ne'], default: 'eq' },
        bank: { type: 'string', minLength: 1 },
        io: { type: 'boolean', const: true },
        colorRam: { type: 'boolean', const: true }
      },
      required: ['kind', 'address', 'length', 'expected'],
      additionalProperties: false,
      $comment:
        'Runtime validation enforces address+length-1 <= 65535, at most one of bank/io/colorRam, expected digest normalization/width and condition cap 4096 when used as a condition.'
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

const v1ConditionalWaitProps = {
  op: { type: 'string' },
  condition: waitConditionSchema,
  timeoutFrames: { type: 'integer', minimum: 1, maximum: MAX_FRAMES },
  minFrames: { type: 'integer', minimum: 0, maximum: MAX_FRAMES }
}
const v2ConditionalWaitProps = {
  ...v1ConditionalWaitProps,
  conditions: {
    type: 'array',
    minItems: 1,
    maxItems: 8,
    items: waitConditionSchema
  },
  mode: { type: 'string', enum: ['all', 'any'] }
}
const v1StepsSchema = {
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
        properties: { ...v1ConditionalWaitProps, op: { type: 'string', const: 'waitUntil' } },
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
          ...v1ConditionalWaitProps,
          op: { type: 'string', const: 'assertUntil' },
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
const v2BodySchema = {
  type: 'array',
  minItems: 1,
  maxItems: 500,
  items: { type: 'object', additionalProperties: true },
  description: 'Nested scenario steps validated strictly by the compiler.'
}
const v2StepsSchema = {
  type: 'array',
  maxItems: MAX_SCENARIO_STEPS,
  items: {
    oneOf: [
      {
        type: 'object',
        properties: {
          ...v2ConditionalWaitProps,
          op: { type: 'string', const: 'waitUntil' }
        },
        required: ['op'],
        additionalProperties: false,
        $comment:
          'Provide exactly one of condition or conditions; mode only with conditions; multi sets support memory/register/memoryHash/frame.'
      },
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
          ...v2ConditionalWaitProps,
          op: { type: 'string', const: 'assertUntil' },
          message: { type: 'string', minLength: 1, maxLength: MAX_LABEL_LENGTH }
        },
        required: ['op'],
        additionalProperties: false,
        $comment: 'Provide exactly one of condition or conditions; mode only with conditions.'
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
          options: {
            type: 'object',
            additionalProperties: true,
            description:
              'Budget options accept mode period/active, subsystems (1..16), budgets (1..8), budgetCycles, includeVicDmaEstimate, markerPolicy and perFrame; frames and inline marker are rejected.'
          }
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
      },
      {
        type: 'object',
        properties: {
          op: { type: 'string', const: 'repeat' },
          count: {
            oneOf: [{ type: 'integer', minimum: 1, maximum: 1000 }, { type: 'string' }],
            description:
              'Integer 1..1000 or a scalar variable template validated after typed substitution.'
          },
          body: v2BodySchema
        },
        required: ['op', 'count', 'body'],
        additionalProperties: false
      },
      {
        type: 'object',
        properties: {
          op: { type: 'string', const: 'for' },
          var: { type: 'string', pattern: '^[A-Za-z_][A-Za-z0-9_]{0,63}$' },
          from: { oneOf: [{ type: 'integer' }, { type: 'string' }] },
          to: { oneOf: [{ type: 'integer' }, { type: 'string' }] },
          step: {
            oneOf: [{ type: 'integer' }, { type: 'string' }],
            description:
              'Optional nonzero integer or scalar variable template (default 1), validated after typed substitution.'
          },
          body: v2BodySchema
        },
        required: ['op', 'var', 'from', 'to', 'body'],
        additionalProperties: false,
        $comment:
          'After substitution bounds are integers in -1000000..1000000; step direction must match bounds and iteration count 1..1000.'
      },
      {
        type: 'object',
        properties: {
          op: { type: 'string', const: 'until' },
          condition: waitConditionSchema,
          conditions: {
            type: 'array',
            minItems: 1,
            maxItems: 8,
            items: waitConditionSchema
          },
          mode: { type: 'string', enum: ['all', 'any'] },
          atLeastOnce: {
            oneOf: [{ type: 'boolean' }, { type: 'string' }],
            default: false
          },
          timeoutFrames: {
            oneOf: [{ type: 'integer', minimum: 1, maximum: MAX_FRAMES }, { type: 'string' }],
            default: 120
          },
          maxIterations: {
            oneOf: [{ type: 'integer', minimum: 1, maximum: 1000 }, { type: 'string' }],
            default: 100
          },
          minFrames: {
            oneOf: [{ type: 'integer', minimum: 0, maximum: MAX_FRAMES }, { type: 'string' }],
            default: 0
          },
          body: v2BodySchema
        },
        required: ['op', 'body'],
        additionalProperties: false,
        $comment:
          'Provide exactly one of condition or conditions; conditions are host-evaluable memory/register/frame/memoryHash only; mode only with conditions; atLeastOnce default false.'
      },
      {
        type: 'object',
        properties: {
          op: { type: 'string', const: 'macro' },
          name: { type: 'string', pattern: '^[A-Za-z_][A-Za-z0-9_]{0,63}$' },
          args: {
            type: 'object',
            additionalProperties: {
              oneOf: [{ type: 'boolean' }, { type: 'number' }, { type: 'string', maxLength: 1024 }]
            }
          }
        },
        required: ['op', 'name'],
        additionalProperties: false
      }
    ]
  }
}
const v1ScenarioSchema = {
  type: 'object',
  properties: {
    schemaVersion: { type: 'integer', const: 1 },
    name: { type: 'string', minLength: 1, maxLength: 120 },
    steps: v1StepsSchema
  },
  required: ['schemaVersion', 'steps'],
  additionalProperties: false,
  $comment:
    'Legacy v1 accepts additive memoryHash, edge and minFrames fields; conditions, mode, ready, vars, macros, repeat, for and until are rejected.'
}
const v2ScenarioSchema = {
  type: 'object',
  properties: {
    schemaVersion: { type: 'integer', const: 2 },
    name: { type: 'string', minLength: 1, maxLength: 120 },
    vars: {
      type: 'object',
      maxProperties: 64,
      propertyNames: { pattern: '^[A-Za-z_][A-Za-z0-9_]{0,63}$' },
      additionalProperties: {
        oneOf: [{ type: 'boolean' }, { type: 'number' }, { type: 'string', maxLength: 1024 }]
      },
      description: 'Scenario variables; request vars override declared names.'
    },
    macros: {
      type: 'object',
      maxProperties: 64,
      additionalProperties: {
        type: 'object',
        properties: {
          params: {
            type: 'array',
            minItems: 1,
            maxItems: 16,
            uniqueItems: true,
            items: { type: 'string', pattern: '^[A-Za-z_][A-Za-z0-9_]{0,63}$' }
          },
          steps: {
            type: 'array',
            minItems: 1,
            maxItems: 1000,
            items: { type: 'object', additionalProperties: true }
          }
        },
        required: ['steps'],
        additionalProperties: false
      }
    },
    ready: {
      type: 'object',
      properties: {
        frames: { type: 'integer', minimum: 0, maximum: 600, default: 0 },
        condition: waitConditionSchema,
        conditions: {
          type: 'array',
          minItems: 1,
          maxItems: 8,
          items: waitConditionSchema
        },
        mode: { type: 'string', enum: ['all', 'any'] },
        timeoutFrames: { type: 'integer', minimum: 1, maximum: MAX_FRAMES, default: 120 },
        minFrames: { type: 'integer', minimum: 0, maximum: MAX_FRAMES, default: 0 }
      },
      additionalProperties: false,
      $comment:
        'Requires at least one of frames > 0, condition or conditions; condition and conditions are XOR; mode only with conditions; multi conditions support memory/register/memoryHash/frame; default edges and hash cap 4096 apply.'
    },
    steps: v2StepsSchema
  },
  required: ['schemaVersion', 'steps'],
  additionalProperties: false,
  $comment:
    'schemaVersion 2 requires explicit schemaVersion 2; compiler validates variables, macros, loops, measure pairing, provenance and all limits before any VICE/file/artifact side effect.'
}
const scenarioSchema = {
  oneOf: [v1ScenarioSchema, v2ScenarioSchema],
  description:
    'Inline scenario object (v1 legacy or explicit schemaVersion 2 with vars, macros, ready, loops and multi conditions) validated strictly before execution.'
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
            'Optional safe flat report runId (1-48 chars) used verbatim for reports/<runId>/report.json and assets/; existing bundle conflicts are rejected.'
        },
        exportPath: {
          type: 'string',
          minLength: 1,
          maxLength: 4096,
          description:
            'Optional project export path for report.json; requires write permission (--project-write).'
        },
        retry: {
          type: 'object',
          properties: {
            maxAttempts: { type: 'integer', minimum: 1, maximum: 5, default: 3 },
            falseStopRetries: { type: 'integer', minimum: 0, maximum: 5, default: 2 }
          },
          additionalProperties: false,
          description:
            'Request-level condition wait/assertUntil/until retry policy (defaults maxAttempts 3, falseStopRetries 2; {maxAttempts:1,falseStopRetries:0} disables retries). Not accepted on scenario steps.'
        },
        timeoutMs: {
          type: 'integer',
          minimum: MIN_SCENARIO_TIMEOUT_MS,
          maximum: MAX_SCENARIO_TIMEOUT_MS,
          default: DEFAULT_SCENARIO_TIMEOUT_MS,
          description:
            'Wall-clock timeout in milliseconds, 1000-900000 (default 300000), with a 10 s cleanup grace.'
        },
        vars: {
          type: 'object',
          maxProperties: MAX_SCENARIO_VARS,
          propertyNames: { pattern: '^[A-Za-z_][A-Za-z0-9_]{0,63}$' },
          additionalProperties: {
            oneOf: [
              { type: 'boolean' },
              { type: 'number' },
              { type: 'string', maxLength: MAX_SCENARIO_VAR_STRING_LENGTH }
            ]
          },
          description:
            'Request vars overriding declared schemaVersion 2 scenario vars (at most 64 identifiers; finite numbers, booleans or strings up to 1024 chars).'
        }
      },
      required: ['scenario'],
      additionalProperties: false,
      $comment:
        'Runtime validation rejects resume with target isolated, includeImage conflicts with includeImages, buildId/source and primary source mismatches, unsafe reportName, recursive gameplay_test/batch_execute/test_report scenario steps and invalid scenario ops before any VICE session or file side effect. snapshot/checkpoint/restore steps require emulator-write (--full or --agent) and exportPath requires write (--project-write), both preflighted before execution. Vars names reject __proto__/prototype/constructor and finite-number/string bounds apply; request retry is not allowed on steps. Results add status completed|failed|timeout|cancelled, partial, scenario schemaVersion/compiledSteps/retries, metadata warmupFrames/barrierFrameAdvanced, provenance sourcePointer/callPointers, structured timeout/cancel kind and a flat reports/<runId>/report.json bundle with assets under assets/.'
    },
    permission: 'emulator-control',
    parse: (args) => normalizedRequest(args),
    execute: async (args, ctx) => {
      const session = ctx.session
      const projectDir = session.projectDir
      if (!projectDir) throw new Error(NO_PROJECT_MESSAGE)
      let configMarker
      let frameBudgetConfig
      try {
        configMarker = frameBudgetMarkerFromConfig(session.config)
        frameBudgetConfig = frameBudgetConfigFromConfig(session.config)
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
        frameBudgetConfig,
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
          : {}),
        ...(ctx.signal !== undefined ? { signal: ctx.signal } : {})
      }
      const rawInlineScenario = INLINE_RAW_SCENARIOS.get(args)
      let request = args
      if (
        typeof request.scenario !== 'string' &&
        rawInlineScenario !== undefined &&
        (request.compiledScenario === undefined || hasActiveBudgetCompileInput(frameBudgetConfig))
      ) {
        request = {
          ...request,
          compiledScenario: compileInlineGameplayRequest(
            rawInlineScenario,
            request,
            frameBudgetConfig
          )
        }
      }
      const outcome = await runGameplayTest(request, deps)
      const result: Record<string, unknown> = { ...outcome.result }
      if (outcome.inlineImages.length > 0) result.__mcpImages = outcome.inlineImages
      return result
    }
  }
}

export const GAMEPLAY_WALL_BUDGET_DEFAULT_MS = GAMEPLAY_WALL_BUDGET_MS
export type { GameplayBackend }
