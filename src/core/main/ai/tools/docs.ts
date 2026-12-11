// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod'
import { REFERENCE_SECTIONS, type DocSection } from '../docs/reference'
import type { ToolDef } from './registry'

const searchArgs = z.object({
  query: z.string().min(1).max(200)
})

type SearchArgs = z.infer<typeof searchArgs>

const MAX_RESULTS = 5

function tokenScore(section: DocSection, token: string): number {
  // Title and alias hits are far more useful than a passing mention in prose.
  if (section.title.toLowerCase().includes(token)) return 4
  if (section.aliases.some((alias) => alias.toLowerCase().includes(token))) return 3
  if (section.text.toLowerCase().includes(token)) return 1
  return 0
}

/**
 * Case-insensitive reference search. Every whitespace-separated token must
 * match somewhere in the section (title, aliases or body); matches are ranked
 * with title/alias hits ahead of body-only hits and capped at five sections.
 */
export function searchDocs(query: string): { title: string; text: string }[] {
  const tokens = query
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token.length > 0)
  if (tokens.length === 0) return []

  const scored: Array<{ section: DocSection; score: number; index: number }> = []
  REFERENCE_SECTIONS.forEach((section, index) => {
    let score = 0
    for (const token of tokens) {
      const value = tokenScore(section, token)
      if (value === 0) return
      score += value
    }
    scored.push({ section, score, index })
  })

  scored.sort((a, b) => b.score - a.score || a.index - b.index)

  return scored
    .slice(0, MAX_RESULTS)
    .map(({ section }) => ({ title: section.title, text: section.text }))
}

/** Bundled machine/toolchain reference lookup for the agent. */
export function createDocsTools(): ToolDef[] {
  const searchTool: ToolDef<SearchArgs> = {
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
    execute: async (args) => ({ query: args.query, results: searchDocs(args.query) })
  }

  return [searchTool] as unknown as ToolDef[]
}
