// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod'
import type { McpToolDef } from './types'

const spriteViewerArgs = z.object({
  sprite: z.union([z.number().int().min(0).max(7), z.literal('all')]).default('all'),
  address: z.number().int().min(0).max(0xffff).optional(),
  bank: z.string().min(1).max(32).default('ram'),
  scale: z.number().int().min(1).max(8).default(4)
})

type SpriteViewerArgs = z.infer<typeof spriteViewerArgs>

/**
 * Render one VIC-II sprite, or a contact sheet of all enabled sprites, as an
 * inline PNG. Live colours, expand and multicolour flags, VIC bank and pointers
 * come from the machine; an explicit address bypasses only the pointer. The CPU
 * is left as it was found; a running machine resumes afterwards.
 */
export function spriteViewerTool(): McpToolDef<SpriteViewerArgs> {
  return {
    name: 'sprite_viewer',
    description:
      'Render one VIC-II sprite or a contact sheet of all enabled sprites as an inline PNG using live colours, expand/multicolour flags and pointers.',
    parameters: {
      type: 'object',
      properties: {
        sprite: {
          description: 'Sprite index 0-7, or all enabled sprites (default all).',
          oneOf: [{ type: 'integer', minimum: 0, maximum: 7 }, { const: 'all' }],
          default: 'all'
        },
        address: {
          type: 'integer',
          minimum: 0,
          maximum: 0xffff,
          description:
            'Absolute 16-bit address of 63 sprite bytes. Only valid with a single sprite; ' +
            'bypasses the live pointer but keeps live colours and flags.'
        },
        bank: {
          type: 'string',
          minLength: 1,
          maxLength: 32,
          default: 'ram',
          description:
            'VICE memory bank for the 63 data bytes (default ram). Pointers are always read from ram.'
        },
        scale: {
          type: 'integer',
          minimum: 1,
          maximum: 8,
          default: 4,
          description: 'Nearest-neighbour scale from 1 to 8 (default 4).'
        }
      },
      required: []
    },
    permission: 'read',
    parse: (args) => spriteViewerArgs.parse(args),
    execute: async (args, ctx) => {
      const result = await ctx.session.withResume(() => ctx.session.control.spriteViewer(args))
      const { png, ...metadata } = result
      return {
        __mcpImages: [{ data: png.toString('base64'), mimeType: 'image/png' }],
        ...metadata
      }
    }
  }
}

const charsetViewerArgs = z.object({
  address: z.number().int().min(0).max(0xffff).optional(),
  source: z.enum(['vic', 'ram', 'rom']).default('vic'),
  bank: z.string().min(1).max(32).optional(),
  compareTo: z.number().int().min(0).max(0xffff).optional(),
  scale: z.number().int().min(1).max(8).default(2)
})

type CharsetViewerArgs = z.infer<typeof charsetViewerArgs>

/**
 * Render the 256-character VIC charset as a 16x16 inline PNG. The live `vic`
 * source follows the current charset address and, without an explicit bank,
 * reads its character-ROM windows through `rom`; `ram` requires an address and
 * `rom` defaults to `$d000`. Per-glyph hashes, duplicate groups and an optional
 * comparison are returned alongside the image. The CPU is left as it was found.
 */
export function charsetViewerTool(): McpToolDef<CharsetViewerArgs> {
  return {
    name: 'charset_viewer',
    description:
      'Render a 256-glyph VIC charset as a 16x16 PNG grid from live VIC state, RAM or ROM, with per-glyph hashes, duplicates and an optional comparison.',
    parameters: {
      type: 'object',
      properties: {
        address: {
          type: 'integer',
          minimum: 0,
          maximum: 0xffff,
          description: 'Absolute 16-bit charset address.'
        },
        source: {
          type: 'string',
          enum: ['vic', 'ram', 'rom'],
          default: 'vic',
          description: 'Live VIC charset (vic), main RAM (ram) or ROM (rom).'
        },
        bank: {
          type: 'string',
          minLength: 1,
          maxLength: 32,
          description:
            'VICE memory bank name (default ram for ram, rom for rom; vic auto-selects rom for character-ROM windows).'
        },
        compareTo: {
          type: 'integer',
          minimum: 0,
          maximum: 0xffff,
          description: 'Absolute address of a second 2048-byte charset to compare.'
        },
        scale: {
          type: 'integer',
          minimum: 1,
          maximum: 8,
          default: 2,
          description: 'Nearest-neighbour scale from 1 to 8 (default 2).'
        }
      },
      required: []
    },
    permission: 'read',
    parse: (args) => charsetViewerArgs.parse(args),
    execute: async (args, ctx) => {
      const result = await ctx.session.withResume(() => ctx.session.control.charsetViewer(args))
      const { png, ...metadata } = result
      return {
        __mcpImages: [{ data: png.toString('base64'), mimeType: 'image/png' }],
        ...metadata
      }
    }
  }
}
