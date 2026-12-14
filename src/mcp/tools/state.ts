// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod'
import type { McpToolDef } from './types'

const stateArgs = z.object({})

type StateArgs = z.infer<typeof stateArgs>

/**
 * Inspect the VIC-II mode, addresses, colours, sprites and IRQ registers. The
 * CPU is left as it was found; a running machine resumes afterwards.
 */
export function vicStateTool(): McpToolDef<StateArgs> {
  return {
    name: 'vic_state',
    description:
      'Inspect the VIC-II video mode, bank, screen/bitmap/charset addresses, colours, sprite registers and IRQ state, with decoded sprite pointer addresses.',
    parameters: { type: 'object', properties: {}, required: [] },
    permission: 'read',
    parse: (args) => stateArgs.parse(args),
    execute: async (_args, ctx) => ctx.session.withResume(() => ctx.session.control.vicState())
  }
}

/**
 * Inspect the SID voice registers, waveform and envelope settings, and filter
 * state. The result reflects the last register writes because SID registers are
 * write-only. The CPU is left as it was found; a running machine resumes.
 */
export function sidStateTool(): McpToolDef<StateArgs> {
  return {
    name: 'sid_state',
    description:
      'Inspect the SID voice frequency, pulse width, waveform, ADSR and filter registers with approximate Hz, envelope times and cutoff values. Reflects the last written registers only.',
    parameters: { type: 'object', properties: {}, required: [] },
    permission: 'read',
    parse: (args) => stateArgs.parse(args),
    execute: async (_args, ctx) => ctx.session.withResume(() => ctx.session.control.sidState())
  }
}

/**
 * Inspect the VIC-II sprite collision latches and enabled sprites as decoded
 * matrices. The running program may already have acknowledged or cleared the
 * latches, so a zero result does not prove the sprites never collided. The CPU
 * is left as it was found; a running machine resumes.
 */
export function collisionStateTool(): McpToolDef<StateArgs> {
  return {
    name: 'collision_state',
    description:
      'Read the VIC-II sprite-sprite and sprite-background collision registers as decoded matrices plus enabled sprites; the program may already have cleared the latches.',
    parameters: { type: 'object', properties: {}, required: [] },
    permission: 'read',
    parse: (args) => stateArgs.parse(args),
    execute: async (_args, ctx) =>
      ctx.session.withResume(() => ctx.session.control.collisionState())
  }
}

const symbolLookupArgs = z.object({
  query: z.string().trim().min(1),
  mode: z.enum(['auto', 'exact', 'prefix', 'contains', 'address', 'nearest']).default('auto'),
  limit: z.number().int().min(1).default(20)
})

type SymbolLookupArgs = z.infer<typeof symbolLookupArgs>

/**
 * Look up labels from the last successful 64tass build by name or address.
 * Reads the session index only; the CPU and emulator are not touched.
 */
export function symbolLookupTool(): McpToolDef<SymbolLookupArgs> {
  return {
    name: 'symbol_lookup',
    description:
      'Look up 64tass build symbols by exact name, prefix, substring, address or nearest address, returning names, addresses, hex values and offsets.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          minLength: 1,
          description:
            'Symbol name or address to look up; auto mode parses $hex and 0xhex addresses.'
        },
        mode: {
          type: 'string',
          enum: ['auto', 'exact', 'prefix', 'contains', 'address', 'nearest'],
          default: 'auto',
          description:
            'Lookup mode (default auto); auto treats $ and 0x queries as addresses and otherwise matches exactly.'
        },
        limit: {
          type: 'integer',
          minimum: 1,
          default: 20,
          description: 'Maximum matches to return (default 20), capped at 200.'
        }
      },
      required: ['query']
    },
    permission: 'read',
    parse: (args) => symbolLookupArgs.parse(args),
    execute: async (args, ctx) => {
      const symbols = ctx.session.symbols
      if (!symbols) throw new Error('Build or start the project before using symbols.')
      return symbols.lookup(args.query, args.mode, args.limit)
    }
  }
}

/**
 * Decode the visible memory map from the CPU port, including ROM/I/O banking,
 * overlapping regions, RAM underneath ROM and candidate free ranges from the
 * last successful build. The CPU is left as it was found.
 */
export function memoryMapTool(): McpToolDef<StateArgs> {
  return {
    name: 'memory_map',
    description:
      'Inspect visible C64/C128 memory regions, ROM/I/O banking, overlaps and candidate free ranges from $01 and the last build.',
    parameters: { type: 'object', properties: {}, required: [] },
    permission: 'read',
    parse: (args) => stateArgs.parse(args),
    execute: async (_args, ctx) => ctx.session.withResume(() => ctx.session.control.memoryMap())
  }
}
