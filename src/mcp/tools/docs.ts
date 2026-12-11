// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod'
import { searchDocs } from '../../core/main/ai/tools/docs'
import type { McpToolDef } from './types'

const searchArgs = z.object({
  query: z.string().min(1).max(200)
})

type SearchArgs = z.infer<typeof searchArgs>

/** Bundled Commodore 64 and assembler reference search. */
export function docsTools(): McpToolDef[] {
  const searchTool: McpToolDef<SearchArgs> = {
    name: 'search_docs',
    description:
      'Search the bundled Commodore 64 and assembler reference. Covers the memory map, VIC-II/SID/CIA registers, screen and colour RAM, sprite pointers, KERNAL routines, BASIC entry points and 64tass/KickAss/ACME directives. Returns up to five matching sections.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Keywords to look up, e.g. "border", "sprite pointers" or "chrout".'
        }
      },
      required: ['query']
    },
    permission: 'read',
    parse: (args) => searchArgs.parse(args),
    execute: async (args) => ({ results: searchDocs(args.query) })
  }

  return [searchTool] as McpToolDef[]
}
