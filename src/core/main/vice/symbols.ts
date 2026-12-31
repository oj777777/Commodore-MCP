// SPDX-License-Identifier: GPL-3.0-or-later

export type SymbolLookupMode = 'auto' | 'exact' | 'prefix' | 'contains' | 'address' | 'nearest'

export interface SymbolEntry {
  name: string
  address: number
}

export interface SymbolMatch extends SymbolEntry {
  hex: string
  offset?: number
}

export interface SymbolLookupResult {
  query: string
  matches: SymbolMatch[]
  nearest?: SymbolMatch
}

const DEFAULT_LIMIT = 20
const MAX_LIMIT = 200
const ADDRESS_QUERY = /^(?:\$([0-9a-f]+)|0[xX]([0-9a-f]+)|([0-9]+))$/i

/**
 * Immutable reverse-lookup index over 64tass labels. Entries are sorted by
 * address once so nearest-symbol attribution is a binary search rather than a
 * scan, which matters for traces and profiles with many rows.
 */
export class SymbolIndex {
  private readonly entries: SymbolEntry[]

  constructor(labels: Record<string, number>) {
    this.entries = Object.entries(labels)
      .map(([name, address]) => ({ name, address }))
      .sort(compareEntries)
  }

  get size(): number {
    return this.entries.length
  }

  /** Deterministic read-only view of the sorted label entries. */
  all(): readonly SymbolEntry[] {
    return this.entries
  }

  lookup(
    query: string,
    mode: SymbolLookupMode = 'auto',
    limit = DEFAULT_LIMIT
  ): SymbolLookupResult {
    const resolvedMode = mode === 'auto' ? (isAddressQuery(query) ? 'address' : 'exact') : mode
    const cappedLimit = normaliseLimit(limit)

    if (resolvedMode === 'address' || resolvedMode === 'nearest') {
      const address = parseAddress(query)
      if (address === undefined) return { query, matches: [] }

      if (resolvedMode === 'nearest') {
        const match = this.nearest(address)
        return match ? { query, matches: [], nearest: match } : { query, matches: [] }
      }

      const matches = this.entries
        .filter((entry) => entry.address === address)
        .slice(0, cappedLimit)
        .map((entry) => toMatch(entry))
      return { query, matches }
    }

    if (query.length === 0) return { query, matches: [] }

    const matches = this.findMatches(query, resolvedMode)
    return { query, matches: matches.slice(0, cappedLimit).map((entry) => toMatch(entry)) }
  }

  /** Closest label at or below `address`, with the byte offset from that label. */
  nearest(address: number): SymbolMatch | undefined {
    const index = this.floorIndex(address)
    const entry = index < 0 ? undefined : this.entries[index]
    return entry ? toMatch(entry, address - entry.address) : undefined
  }

  private findMatches(query: string, mode: 'exact' | 'prefix' | 'contains'): SymbolEntry[] {
    if (mode === 'exact') {
      const exact = this.entries.filter((entry) => entry.name === query)
      if (exact.length > 0) return exact

      const folded = query.toLowerCase()
      return this.entries.filter((entry) => entry.name.toLowerCase() === folded)
    }

    const folded = query.toLowerCase()
    const hasExactCase = this.entries.some((entry) => entry.name === query)
    const matches = this.entries.filter((entry) => {
      if (mode === 'prefix') {
        return hasExactCase
          ? entry.name.startsWith(query)
          : entry.name.toLowerCase().startsWith(folded)
      }
      return hasExactCase ? entry.name.includes(query) : entry.name.toLowerCase().includes(folded)
    })

    // A case-sensitive exact name is the best match for a prefix/contains
    // query, so keep it ahead of the other hits.
    const exactIndex = matches.findIndex((entry) => entry.name === query)
    if (exactIndex > 0) {
      const exact = matches[exactIndex]
      if (exact) {
        matches.splice(exactIndex, 1)
        matches.unshift(exact)
      }
    }

    return matches
  }

  /** Rightmost entry whose address is at or below `address`, or -1. */
  private floorIndex(address: number): number {
    let low = 0
    let high = this.entries.length - 1
    let found = -1

    while (low <= high) {
      const middle = low + Math.floor((high - low) / 2)
      const entry = this.entries[middle]
      if (entry && entry.address <= address) {
        found = middle
        low = middle + 1
      } else {
        high = middle - 1
      }
    }

    if (found < 0) return -1

    // Choosing the first name among labels sharing an address keeps attribution
    // stable regardless of which duplicate the binary search happened to hit.
    let first = found
    while (first > 0) {
      const previous = this.entries[first - 1]
      const current = this.entries[first]
      if (!previous || !current || previous.address !== current.address) break
      first -= 1
    }
    return first
  }
}

function compareEntries(left: SymbolEntry, right: SymbolEntry): number {
  return left.address - right.address || left.name.localeCompare(right.name)
}

function isAddressQuery(query: string): boolean {
  return query.startsWith('$') || /^0x/i.test(query)
}

function parseAddress(query: string): number | undefined {
  const match = ADDRESS_QUERY.exec(query.trim())
  if (!match) return undefined

  const digits = match[1] ?? match[2] ?? match[3]
  if (digits === undefined) return undefined

  const address = Number.parseInt(digits, match[3] === undefined ? 16 : 10)
  if (!Number.isInteger(address) || address < 0 || address > 0xffff) return undefined
  return address
}

function normaliseLimit(limit: number): number {
  if (!Number.isFinite(limit)) return DEFAULT_LIMIT
  return Math.max(1, Math.min(MAX_LIMIT, Math.floor(limit)))
}

function toMatch(entry: SymbolEntry, offset?: number): SymbolMatch {
  const match: SymbolMatch = {
    name: entry.name,
    address: entry.address,
    hex: `$${entry.address.toString(16).padStart(4, '0')}`
  }
  if (offset !== undefined) match.offset = offset
  return match
}
