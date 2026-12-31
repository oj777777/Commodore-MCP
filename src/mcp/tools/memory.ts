// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod'
import type { MachineId } from '../../core/shared/types'
import {
  memoryChecksum,
  memoryCompare,
  validateMemoryChecksumRequest,
  validateMemoryCompareRequest
} from '../../core/main/vice/memoryTools'
import { requireLiveness } from '../../core/main/vice/sessionErrors'
import type { McpToolContext, McpToolDef } from './types'

const checksumAlgorithms = ['fnv1a32', 'crc32', 'crc16ccitt', 'sha256'] as const

const spaceSelectorZod = {
  bank: z.string().min(1).optional(),
  io: z.literal(true).optional(),
  colorRam: z.literal(true).optional()
}

const checksumArgsSchema = z
  .object({
    address: z.number().int().min(0).max(0xffff),
    length: z.number().int().min(1).max(0x10000),
    algorithm: z.enum(checksumAlgorithms).default('fnv1a32'),
    ...spaceSelectorZod,
    includeHex: z.boolean().default(false),
    expected: z.string().optional(),
    compare: z.enum(['eq', 'ne']).optional()
  })
  .strict()
  .superRefine((value, ctx) => {
    try {
      validateMemoryChecksumRequest(value, 'c64')
    } catch (error) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: error instanceof Error ? error.message : String(error)
      })
    }
  })

type MemoryChecksumArgs = z.infer<typeof checksumArgsSchema>

const compareSideZod = z
  .object({
    address: z.number().int().min(0).max(0xffff),
    length: z.number().int().min(1).max(0x10000),
    ...spaceSelectorZod
  })
  .strict()

const compareArgsSchema = z
  .object({
    a: compareSideZod,
    b: compareSideZod,
    maxMismatches: z.number().int().min(1).max(256).default(64),
    includeValues: z.boolean().default(true)
  })
  .strict()
  .superRefine((value, ctx) => {
    try {
      validateMemoryCompareRequest(value, 'c64')
    } catch (error) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: error instanceof Error ? error.message : String(error)
      })
    }
  })

type MemoryCompareArgs = z.infer<typeof compareArgsSchema>

function sessionMachine(ctx: McpToolContext): MachineId {
  return (
    ctx.session.config?.machine ??
    (ctx.session.vice as unknown as { lastOptions?: { machine?: MachineId } } | undefined)
      ?.lastOptions?.machine ??
    'c64'
  )
}

const compareSideSchema = {
  type: 'object',
  properties: {
    address: {
      type: 'integer',
      minimum: 0,
      maximum: 65535,
      description: 'First address, 0-65535.'
    },
    length: {
      type: 'integer',
      minimum: 1,
      maximum: 65536,
      description: 'Number of bytes, 1-65536; address + length - 1 must not exceed $ffff.'
    },
    bank: {
      type: 'string',
      description: 'Optional VICE memory bank name; at most one selector.'
    },
    io: {
      const: true,
      description:
        'Read the I/O memory space (hardware register reads can have side effects); at most one selector.'
    },
    colorRam: {
      const: true,
      description:
        'Read color RAM $d800-$dbff (C64/C128), returning low nibbles only; at most one selector.'
    }
  },
  required: ['address', 'length'],
  additionalProperties: false
}

/**
 * Checksum an inclusive memory range across RAM, I/O, color RAM or a named VICE
 * bank with optional expected-digest comparison.
 */
export function memoryChecksumTool(): McpToolDef<MemoryChecksumArgs> {
  return {
    name: 'memory_checksum',
    description:
      'Checksum 1-65536 bytes from RAM, I/O, color RAM or a named VICE bank with FNV-1a32, CRC32, CRC16/CCITT-FALSE or SHA-256, with optional expected comparison.',
    parameters: {
      type: 'object',
      properties: {
        address: {
          type: 'integer',
          minimum: 0,
          maximum: 65535,
          description: 'First address, 0-65535.'
        },
        length: {
          type: 'integer',
          minimum: 1,
          maximum: 65536,
          description: 'Number of bytes, 1-65536; address + length - 1 must not exceed $ffff.'
        },
        algorithm: {
          type: 'string',
          enum: [...checksumAlgorithms],
          default: 'fnv1a32',
          description: 'Checksum algorithm (default fnv1a32).'
        },
        bank: {
          type: 'string',
          description: 'Optional VICE memory bank name; at most one selector.'
        },
        io: {
          const: true,
          description:
            'Read the I/O memory space (hardware register reads can have side effects); at most one selector.'
        },
        colorRam: {
          const: true,
          description:
            'Read color RAM $d800-$dbff (C64/C128), returning low nibbles only; at most one selector.'
        },
        includeHex: {
          type: 'boolean',
          default: false,
          description:
            'Include lowercase hex bytes; allowed only when length <= 4096 (default false).'
        },
        expected: {
          type: 'string',
          description:
            'Expected digest with exact algorithm width, optional 0x prefix and any case; mismatches are normal results.'
        },
        compare: {
          type: 'string',
          enum: ['eq', 'ne'],
          default: 'eq',
          description: 'Compare digest with expected; valid only with expected (default eq).'
        }
      },
      required: ['address', 'length'],
      additionalProperties: false,
      $comment:
        'Use at most one selector: bank, io or colorRam. Runtime validation enforces address + length - 1 <= $ffff, includeHex requires length <= 4096, and compare requires expected; JSON Schema cannot compare these fields.'
    },
    permission: 'read',
    parse: (args) => checksumArgsSchema.parse(args),
    execute: async (args, ctx) => {
      const machine = sessionMachine(ctx)
      requireLiveness(ctx.session.vice, {})
      validateMemoryChecksumRequest(args, machine)
      return ctx.session.withResume(() => memoryChecksum(ctx.session.vice, args, machine))
    }
  }
}

/**
 * Compare two memory ranges byte-by-byte across memory spaces with bounded
 * mismatch reporting and optional mismatch values.
 */
export function memoryCompareTool(): McpToolDef<MemoryCompareArgs> {
  return {
    name: 'memory_compare',
    description:
      'Compare two memory ranges byte-by-byte across RAM, I/O, color RAM or named VICE banks with bounded mismatch reporting and optional values.',
    parameters: {
      type: 'object',
      properties: {
        a: {
          ...compareSideSchema,
          description: 'First range side with address, length and optional selector.'
        },
        b: {
          ...compareSideSchema,
          description: 'Second range side with address, length and optional selector.'
        },
        maxMismatches: {
          type: 'integer',
          minimum: 1,
          maximum: 256,
          default: 64,
          description:
            'Maximum mismatches listed while mismatchCount counts every mismatch (1-256, default 64).'
        },
        includeValues: {
          type: 'boolean',
          default: true,
          description: 'Include a and b byte values in mismatch entries (default true).'
        }
      },
      required: ['a', 'b'],
      additionalProperties: false,
      $comment:
        'Only the a/b side shape is accepted; each side allows at most one selector (bank, io or colorRam) and address + length - 1 <= $ffff. The result has no matches key; JSON Schema cannot enforce the cross-field selector, overflow or equality rules.'
    },
    permission: 'read',
    parse: (args) => compareArgsSchema.parse(args),
    execute: async (args, ctx) => {
      const machine = sessionMachine(ctx)
      requireLiveness(ctx.session.vice, {})
      validateMemoryCompareRequest(args, machine)
      return ctx.session.withResume(() => memoryCompare(ctx.session.vice, args, machine))
    }
  }
}
