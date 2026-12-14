// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { z } from 'zod'
import { evaluateAssertions, type AssertionResult } from '../../core/main/vice/assertions'
import { executeBatch } from '../../core/main/vice/batch'
import type { WaitCondition } from '../../core/main/vice/conditions'
import type { McpToolDef } from './types'

export { BATCH_ALLOWLIST } from '../../core/main/vice/batch'
export type { BatchResult, BatchStep } from '../../core/main/vice/batch'

const compare = z.enum(['eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'changed'])

const memoryCondition = z.object({
  type: z.literal('memory'),
  address: z.number().int().min(0).max(0xffff),
  size: z.union([z.literal(1), z.literal(2)]),
  compare,
  value: z.number().int().min(0).max(0xffff).optional()
})

const registerCondition = z.object({
  type: z.literal('register'),
  register: z.enum(['A', 'X', 'Y', 'SP', 'PC', 'FL']),
  compare,
  value: z.number().int().min(0).max(0xffff).optional()
})

const rasterCondition = z.object({
  type: z.literal('raster'),
  line: z.number().int().min(0).max(0xffff),
  cycle: z.number().int().min(0).max(0xffff).optional()
})

const frameCondition = z.object({
  type: z.literal('frame'),
  frame: z.number().int().min(0)
})

const expressionCondition = z.object({
  type: z.literal('expression'),
  expression: z
    .string()
    .min(1)
    .max(255)
    .refine((expression) => Buffer.byteLength(expression, 'utf8') <= 255, {
      message: 'Condition expression must be at most 255 UTF-8 bytes.'
    })
})

const waitCondition = z
  .discriminatedUnion('type', [
    memoryCondition,
    registerCondition,
    rasterCondition,
    frameCondition,
    expressionCondition
  ])
  .superRefine((condition, ctx) => {
    if (condition.type === 'memory') {
      if (condition.address + condition.size - 1 > 0xffff) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Memory address plus size must not exceed 65535.'
        })
      }
      const max = condition.size === 1 ? 0xff : 0xffff
      if (condition.compare !== 'changed' && condition.value === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'A memory condition needs a value unless compare is changed.'
        })
      }
      if (condition.value !== undefined && condition.value > max) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Memory value must be an integer between 0 and ${max}.`
        })
      }
      return
    }
    if (condition.type === 'register') {
      const max = condition.register === 'PC' ? 0xffff : 0xff
      if (condition.compare !== 'changed' && condition.value === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'A register condition needs a value unless compare is changed.'
        })
      }
      if (condition.value !== undefined && condition.value > max) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Register value must be an integer between 0 and ${max}.`
        })
      }
    }
  })

const waitForConditionArgs = z.object({
  condition: waitCondition,
  timeoutMs: z.number().int().min(1).max(300_000).default(10_000),
  resume: z.boolean().default(false)
})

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
  return {
    name: 'wait_for_condition',
    description:
      'Wait for a structured memory, register, raster, frame or VICE expression condition under one overall timeout, leaving the CPU stopped unless resume is true.',
    parameters: {
      type: 'object',
      properties: {
        condition: {
          oneOf: [
            {
              type: 'object',
              properties: {
                type: { const: 'memory' },
                address: { type: 'number', description: 'Address, 0-65535.' },
                size: { type: 'integer', enum: [1, 2], description: 'Bytes, little-endian.' },
                compare: compareSchema,
                value: { type: 'number', description: 'Comparison value unless changed.' }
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
                value: { type: 'number', description: 'Comparison value unless changed.' }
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
            }
          ],
          description: 'Structured condition to wait for.'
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
      required: ['condition']
    },
    permission: 'emulator-control',
    parse: (args) => waitForConditionArgs.parse(args),
    execute: async (args, ctx) =>
      ctx.session.control.waitForCondition({
        condition: args.condition as WaitCondition,
        timeoutMs: args.timeoutMs,
        resume: args.resume
      })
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
      z.number().int().min(0).max(0xff),
      z.array(z.number().int().min(0).max(0xff)).min(1).max(4096)
    ]),
    mask: z.number().int().min(0).max(0xff).optional(),
    compare: z.enum(['eq', 'ne']).optional()
  })
  .superRefine((assertion, ctx) => {
    if (Array.isArray(assertion.expected) && assertion.mask !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Mask is only allowed with a numeric expected value, not a sequence.'
      })
    }
    const length = Array.isArray(assertion.expected) ? assertion.expected.length : 1
    if (assertion.address + length - 1 > 0xffff) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Address plus expected length must not exceed $ffff.'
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
      'Check up to 64 byte or byte-sequence assertions against main RAM; expected and actual are raw hex bytes, mask affects comparison only.',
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
                description: 'One byte or a byte sequence starting at the address.',
                anyOf: [
                  { type: 'number', minimum: 0, maximum: 255 },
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
                  'Optional bit mask for a single numeric expected byte; affects comparison only, results show raw bytes.'
              },
              compare: {
                type: 'string',
                enum: ['eq', 'ne'],
                description: 'eq requires equality; ne requires at least one differing byte.'
              }
            },
            required: ['address', 'expected']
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
