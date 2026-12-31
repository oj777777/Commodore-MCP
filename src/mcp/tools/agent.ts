// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { z } from 'zod'
import { evaluateAssertions, type AssertionResult } from '../../core/main/vice/assertions'
import { executeBatch } from '../../core/main/vice/batch'
import type { WaitCondition } from '../../core/main/vice/conditions'
import { validateWaitRequest } from '../../core/main/vice/waits'
import { requireLiveness } from '../../core/main/vice/sessionErrors'
import type { McpToolDef } from './types'

export { BATCH_ALLOWLIST } from '../../core/main/vice/batch'
export type { BatchResult, BatchStep } from '../../core/main/vice/batch'

const compare = z.enum(['eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'changed'])
const edge = z.enum(['rising', 'level'])
const checksumAlgorithm = z.enum(['fnv1a32', 'crc32', 'crc16ccitt', 'sha256'])
const spaceSelector = {
  bank: z.string().min(1).optional(),
  io: z.literal(true).optional(),
  colorRam: z.literal(true).optional()
}

const memoryCondition = z
  .object({
    type: z.literal('memory'),
    address: z.number().int().min(0).max(0xffff),
    size: z.union([z.literal(1), z.literal(2)]),
    compare,
    value: z.number().int().min(0).max(0xffff).optional(),
    edge: edge.optional(),
    ...spaceSelector
  })
  .strict()

const registerCondition = z
  .object({
    type: z.literal('register'),
    register: z.enum(['A', 'X', 'Y', 'SP', 'PC', 'FL']),
    compare,
    value: z.number().int().min(0).max(0xffff).optional(),
    edge: edge.optional()
  })
  .strict()

const rasterCondition = z
  .object({
    type: z.literal('raster'),
    line: z.number().int().min(0).max(0xffff),
    cycle: z.number().int().min(0).max(0xffff).optional()
  })
  .strict()

const frameCondition = z
  .object({
    type: z.literal('frame'),
    frame: z.number().int().min(0)
  })
  .strict()

const expressionCondition = z
  .object({
    type: z.literal('expression'),
    expression: z
      .string()
      .min(1)
      .max(255)
      .refine((expression) => Buffer.byteLength(expression, 'utf8') <= 255, {
        message: 'Condition expression must be at most 255 UTF-8 bytes.'
      })
  })
  .strict()

const memoryHashCondition = z
  .object({
    type: z.literal('memoryHash'),
    address: z.number().int().min(0).max(0xffff),
    length: z.number().int().min(1).max(4096),
    algorithm: checksumAlgorithm.optional(),
    compare: z.enum(['eq', 'ne', 'changed']),
    expected: z.string().optional(),
    edge: edge.optional(),
    ...spaceSelector
  })
  .strict()

const waitCondition = z.discriminatedUnion('type', [
  memoryCondition,
  registerCondition,
  rasterCondition,
  frameCondition,
  expressionCondition,
  memoryHashCondition
])

const retryPolicy = z
  .object({
    maxAttempts: z.number().int().min(1).max(5).optional(),
    falseStopRetries: z.number().int().min(0).max(5).optional()
  })
  .strict()

const waitForConditionArgs = z
  .object({
    condition: waitCondition.optional(),
    conditions: z.array(waitCondition).min(1).max(8).optional(),
    mode: z.enum(['all', 'any']).optional(),
    timeoutMs: z.number().int().min(1).max(300_000).default(10_000),
    resume: z.boolean().default(false),
    minFrames: z.number().int().min(0).max(3600).optional(),
    afterFrame: z.number().int().min(0).optional(),
    maxFrames: z.number().int().min(1).max(3600).optional(),
    retry: retryPolicy.optional()
  })
  .strict()

type WaitForConditionArgs = z.infer<typeof waitForConditionArgs>

const compareSchema = {
  type: 'string',
  enum: ['eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'changed'],
  description: 'Comparison operator; changed records the current value first.'
}

/**
 * Wait for one structured memory, register, raster, frame or raw expression
 * condition under one overall timeout, leaving the CPU stopped unless resume is
 * true. A foreign breakpoint stop is reported instead of being resumed past.
 */
export function waitForConditionTool(): McpToolDef<WaitForConditionArgs> {
  const conditionSchema = {
    oneOf: [
      {
        type: 'object',
        properties: {
          type: { const: 'memory' },
          address: { type: 'number', description: 'Address, 0-65535.' },
          size: { type: 'integer', enum: [1, 2], description: 'Bytes, little-endian.' },
          compare: compareSchema,
          value: { type: 'number', description: 'Comparison value unless changed.' },
          edge: { type: 'string', enum: ['rising', 'level'], description: 'Edge default rising.' },
          bank: { type: 'string', description: 'VICE memory bank name.' },
          io: { const: true, description: 'Read the I/O memory space.' },
          colorRam: { const: true, description: 'Read color RAM (C64/C128).' }
        },
        required: ['type', 'address', 'size', 'compare']
      },
      {
        type: 'object',
        properties: {
          type: { const: 'register' },
          register: {
            type: 'string',
            enum: ['A', 'X', 'Y', 'SP', 'PC', 'FL']
          },
          compare: compareSchema,
          value: { type: 'number', description: 'Comparison value unless changed.' },
          edge: { type: 'string', enum: ['rising', 'level'], description: 'Edge default rising.' }
        },
        required: ['type', 'register', 'compare']
      },
      {
        type: 'object',
        properties: {
          type: { const: 'raster' },
          line: { type: 'number', description: 'Raster line, 0-65535.' },
          cycle: { type: 'number', description: 'Optional raster cycle, 0-65535.' }
        },
        required: ['type', 'line']
      },
      {
        type: 'object',
        properties: {
          type: { const: 'frame' },
          frame: { type: 'number', description: 'Server frame number to reach.' }
        },
        required: ['type', 'frame']
      },
      {
        type: 'object',
        properties: {
          type: { const: 'expression' },
          expression: {
            type: 'string',
            description: 'Raw VICE monitor condition (at most 255 bytes).'
          }
        },
        required: ['type', 'expression']
      },
      {
        type: 'object',
        properties: {
          type: { const: 'memoryHash' },
          address: { type: 'number', description: 'First address, 0-65535.' },
          length: { type: 'integer', description: 'Bytes to hash, 1-4096.' },
          algorithm: {
            type: 'string',
            enum: ['fnv1a32', 'crc32', 'crc16ccitt', 'sha256']
          },
          compare: {
            type: 'string',
            enum: ['eq', 'ne', 'changed'],
            description: 'Compare digest; changed records the initial digest.'
          },
          expected: { type: 'string', description: 'Expected digest for eq/ne.' },
          edge: { type: 'string', enum: ['rising', 'level'], description: 'Edge default rising.' },
          bank: { type: 'string', description: 'VICE memory bank name.' },
          io: { const: true, description: 'Read the I/O memory space.' },
          colorRam: { const: true, description: 'Read color RAM (C64/C128).' }
        },
        required: ['type', 'address', 'length', 'compare']
      }
    ],
    description: 'Structured condition to wait for.'
  }

  return {
    name: 'wait_for_condition',
    description:
      'Wait for one or more conditions with rising/level edges, frame gates and bounded retries under one timeout, leaving the CPU stopped unless resume is true.',
    parameters: {
      type: 'object',
      properties: {
        condition: conditionSchema,
        conditions: {
          type: 'array',
          minItems: 1,
          maxItems: 8,
          items: conditionSchema,
          description: 'One to eight conditions evaluated together; mode all/any.'
        },
        mode: {
          type: 'string',
          enum: ['all', 'any'],
          description: 'Combine multi conditions with all (default) or any.'
        },
        minFrames: {
          type: 'integer',
          minimum: 0,
          maximum: 3600,
          description: 'Minimum deterministic frames to advance before success (default 0).'
        },
        afterFrame: {
          type: 'integer',
          minimum: 0,
          description: 'Absolute server frame floor for success.'
        },
        maxFrames: {
          type: 'integer',
          minimum: 1,
          maximum: 3600,
          description: 'Maximum deterministic frames to advance before failing.'
        },
        retry: {
          type: 'object',
          properties: {
            maxAttempts: {
              type: 'integer',
              minimum: 1,
              maximum: 5,
              description: 'Total attempts including initial (default 3).'
            },
            falseStopRetries: {
              type: 'integer',
              minimum: 0,
              maximum: 5,
              description: 'Host-verified false-stop retries (default 2).'
            }
          },
          description: 'Bounded transient and false-stop retry policy.'
        },
        timeoutMs: {
          type: 'number',
          description: 'Overall timeout in milliseconds, 1-300000 (default 10000).'
        },
        resume: {
          type: 'boolean',
          description: 'Resume after a successful wait or a timeout (default false).'
        }
      },
      anyOf: [{ required: ['condition'] }, { required: ['conditions'] }]
    },
    permission: 'emulator-control',
    parse: (args) => {
      const parsed = waitForConditionArgs.parse(args)
      validateWaitRequest(parsed)
      return parsed
    },
    execute: async (args, ctx) => {
      requireLiveness(ctx.session.vice, { textMonitor: true, stopped: true })
      return ctx.session.control.waitForCondition({
        ...args,
        ...(args.condition !== undefined ? { condition: args.condition as WaitCondition } : {}),
        ...(args.conditions !== undefined
          ? { conditions: args.conditions as WaitCondition[] }
          : {}),
        signal: ctx.signal
      })
    }
  }
}

const batchStep = z.object({
  tool: z.string().trim().min(1),
  arguments: z.unknown().optional()
})

const batchArgs = z.object({
  steps: z.array(batchStep).min(1).max(64),
  continueOnError: z.boolean().default(false)
})

type BatchArgs = z.infer<typeof batchArgs>

/**
 * Run up to 64 allowlisted debugging tools sequentially. Every step is checked
 * against the live session permission and parsed by its own tool, so a batch
 * can never escalate access or bypass argument validation.
 */
export function batchExecuteTool(): McpToolDef<BatchArgs> {
  return {
    name: 'batch_execute',
    description:
      'Run up to 64 allowlisted read and debug tools in order, checking each step permission and collecting up to four inline images.',
    parameters: {
      type: 'object',
      properties: {
        steps: {
          type: 'array',
          minItems: 1,
          maxItems: 64,
          description: 'Ordered steps; each names an allowlisted tool and its arguments.',
          items: {
            type: 'object',
            properties: {
              tool: {
                type: 'string',
                description: 'Allowlisted tool name such as memory_read or cycle_count.'
              },
              arguments: {
                description: 'Arguments validated by the target tool before execution.'
              }
            },
            required: ['tool']
          }
        },
        continueOnError: {
          type: 'boolean',
          default: false,
          description: 'Continue after a failed step and collect its error (default false).'
        }
      },
      required: ['steps']
    },
    permission: 'read',
    parse: (args) => batchArgs.parse(args),
    execute: async (args, ctx) => executeBatch(args, ctx)
  }
}

const memoryAssertion = z
  .object({
    address: z.number().int().min(0).max(0xffff),
    expected: z.union([
      z.number().int().min(0).max(0xffff),
      z.array(z.number().int().min(0).max(0xff)).min(1).max(4096)
    ]),
    mask: z.number().int().min(0).max(0xff).optional(),
    compare: z.enum(['eq', 'ne']).optional()
  })
  .superRefine((assertion, ctx) => {
    if (assertion.mask !== undefined) {
      if (Array.isArray(assertion.expected)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Mask is only allowed with a numeric expected value, not a sequence.'
        })
      } else if (assertion.expected > 0xff) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'Mask is only allowed with a single-byte expected value (0-255), not a two-byte little-endian word.'
        })
      }
    }
    const length = Array.isArray(assertion.expected)
      ? assertion.expected.length
      : assertion.expected > 0xff
        ? 2
        : 1
    if (assertion.address + length - 1 > 0xffff) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Address plus resolved expected length must not exceed $ffff.'
      })
    }
  })

const assertMemoryArgs = z.object({
  assertions: z.array(memoryAssertion).min(1).max(64),
  stopOnFailure: z.boolean().default(false)
})

type AssertMemoryArgs = z.infer<typeof assertMemoryArgs>

/**
 * Evaluate byte and byte-sequence assertions against main RAM. A mask affects
 * the comparison only; expected and actual are always the raw bytes. With
 * `stopOnFailure`, evaluation ends at the first failing assertion and only the
 * evaluated results are returned; otherwise every assertion runs.
 */
export function assertMemoryTool(): McpToolDef<AssertMemoryArgs> {
  return {
    name: 'assert_memory',
    description:
      'Check up to 64 byte, little-endian word (256-65535) or byte-sequence assertions against main RAM; expected/actual are raw hex bytes, mask affects comparison only.',
    parameters: {
      type: 'object',
      properties: {
        assertions: {
          type: 'array',
          minItems: 1,
          maxItems: 64,
          description: 'Assertions evaluated in order against main RAM.',
          items: {
            type: 'object',
            properties: {
              address: {
                type: 'integer',
                minimum: 0,
                maximum: 65535,
                description: 'First address, 0-65535.'
              },
              expected: {
                description:
                  'One byte (0-255), a little-endian two-byte word (256-65535) at the address, or a byte sequence.',
                anyOf: [
                  { type: 'number', minimum: 0, maximum: 65535 },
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
                  'Optional bit mask for a single-byte numeric expected value (0-255) only; forbidden with words or sequences. Affects comparison only; results show raw bytes.'
              },
              compare: {
                type: 'string',
                enum: ['eq', 'ne'],
                description: 'eq requires equality; ne requires at least one differing byte.'
              }
            },
            required: ['address', 'expected'],
            $comment:
              'Runtime validation resolves numeric expected values 256-65535 as two-byte little-endian words (length 2), rejects mask with words or sequences, and enforces address + resolved length - 1 <= $ffff (65535); JSON Schema cannot compare these fields.'
          }
        },
        stopOnFailure: {
          type: 'boolean',
          default: false,
          description:
            'Stop at the first failure and return only evaluated results (default false).'
        }
      },
      required: ['assertions']
    },
    permission: 'read',
    parse: (args) => assertMemoryArgs.parse(args),
    execute: async (args, ctx) =>
      ctx.session.withResume(async () => {
        const read = async (start: number, end: number): Promise<Buffer> =>
          Buffer.from(await ctx.session.vice.readMemory(start, end))
        const results: AssertionResult[] = []
        for (const assertion of args.assertions) {
          const [result] = await evaluateAssertions([assertion], read)
          results.push(result)
          if (args.stopOnFailure && !result.pass) break
        }
        return { assertions: results }
      })
  }
}
