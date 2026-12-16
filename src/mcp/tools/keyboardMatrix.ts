// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod'
import type { MachineId } from '../../core/shared/types'
import {
  KEYBOARD_MATRIX_ACTIONS,
  KEYBOARD_MATRIX_KEYMAPS,
  KEYBOARD_MATRIX_TARGETS,
  MAX_KEYBOARD_MATRIX_FRAMES,
  MAX_KEYBOARD_MATRIX_KEYS,
  MAX_KEYBOARD_MATRIX_KEY_LENGTH,
  MIN_KEYBOARD_MATRIX_FRAMES,
  keyboardMatrixCapability
} from '../../core/main/vice/keyboardMatrix'
import type { McpToolDef } from './types'

const KEY_NAME_PATTERN = /^[A-Za-z0-9_+*=.:,-]+$/

const keyboardMatrixArgs = z
  .object({
    action: z.enum(KEYBOARD_MATRIX_ACTIONS),
    keys: z
      .array(
        z
          .string()
          .min(1)
          .max(MAX_KEYBOARD_MATRIX_KEY_LENGTH)
          .regex(KEY_NAME_PATTERN, 'Key names may only use letters, digits and _ + * = . : , -')
      )
      .min(1)
      .max(MAX_KEYBOARD_MATRIX_KEYS)
      .superRefine((keys, ctx) => {
        if (new Set(keys).size !== keys.length) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [],
            message: 'keys must not contain duplicates.'
          })
        }
      }),
    frames: z
      .number()
      .int()
      .min(MIN_KEYBOARD_MATRIX_FRAMES)
      .max(MAX_KEYBOARD_MATRIX_FRAMES)
      .optional(),
    keymap: z.enum(KEYBOARD_MATRIX_KEYMAPS).default('c64'),
    target: z.enum(KEYBOARD_MATRIX_TARGETS).default('primary'),
    resume: z.boolean().default(false)
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.target === 'isolated' && value.resume === true) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['resume'],
        message: 'resume is only supported when target is "primary".'
      })
    }
  })

export type KeyboardMatrixArgs = z.infer<typeof keyboardMatrixArgs>

/**
 * Report keyboard-matrix input capability and validate the planned request
 * shape. The VICE 3.9 public interfaces have no verified way to drive the CIA1
 * matrix, so every valid request returns an honest structured supported:false
 * result without touching the emulator; input is never faked.
 */
export function keyboardMatrixTool(): McpToolDef<KeyboardMatrixArgs> {
  return {
    name: 'keyboard_matrix',
    description:
      'Report CIA1 keyboard-matrix input capability; VICE 3.9 has no verified matrix backend, so valid down/up/tap/release requests return supported:false.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [...KEYBOARD_MATRIX_ACTIONS],
          description:
            'Requested matrix action: down/up hold until release, tap holds frames then releases, release neutralises keys.'
        },
        keys: {
          type: 'array',
          items: {
            type: 'string',
            minLength: 1,
            maxLength: MAX_KEYBOARD_MATRIX_KEY_LENGTH,
            pattern: KEY_NAME_PATTERN.source
          },
          minItems: 1,
          maxItems: MAX_KEYBOARD_MATRIX_KEYS,
          uniqueItems: true,
          description:
            'Key names or row/column coordinates: 1-64 unique safe keys, each up to 32 characters.'
        },
        frames: {
          type: 'integer',
          minimum: MIN_KEYBOARD_MATRIX_FRAMES,
          maximum: MAX_KEYBOARD_MATRIX_FRAMES,
          description: 'Optional hold duration in frames, 1-600.'
        },
        keymap: {
          type: 'string',
          enum: [...KEYBOARD_MATRIX_KEYMAPS],
          default: 'c64',
          description: 'Matrix layout: c64 (default) or c128.'
        },
        target: {
          type: 'string',
          enum: [...KEYBOARD_MATRIX_TARGETS],
          default: 'primary',
          description: 'Target session: primary (default) or isolated temporary VICE.'
        },
        resume: {
          type: 'boolean',
          default: false,
          description:
            'Resume the primary CPU after a successful request (primary only; default false).'
        }
      },
      required: ['action', 'keys'],
      additionalProperties: false
    },
    permission: 'emulator-control',
    parse: (args) => keyboardMatrixArgs.parse(args),
    execute: async (_args, ctx) => {
      const vice = ctx.session.vice
      const control = ctx.session.control as unknown as { machine?: MachineId } | undefined
      const machine: MachineId =
        vice?.runningBuild?.machine ?? ctx.session.config?.machine ?? control?.machine ?? 'c64'
      return keyboardMatrixCapability(machine)
    }
  }
}
