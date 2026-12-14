// SPDX-License-Identifier: GPL-3.0-or-later
import type { MachineId } from '../../../shared/types'
import type { SymbolEntry } from '../symbols'

/** One visible address range and the memory that currently answers for it. */
export interface MemoryRegion {
  start: number
  end: number
  name: string
  kind: 'ram' | 'rom' | 'io' | 'color' | 'stack' | 'program'
}

/** Overlapping visible regions, plus the RAM that may sit underneath ROM or I/O. */
export interface MemoryMapResult {
  supported: boolean
  machine: MachineId
  reason?: string
  cpuPort: number
  banking: { loram: boolean; hiram: boolean; charen: boolean } | 'unsupported'
  regions: MemoryRegion[]
  overlaps: Array<{ start: number; end: number; names: string[] }>
  candidateFreeRanges: Array<{ start: number; end: number; size: number }>
  warnings: string[]
  /** Cartridge mapping is not inspected; reported as unknown. */
  cartridge: 'unknown'
}

/** Input for the CPU-port decoder; the PRG range wins over the label span. */
export interface MemoryMapInput {
  cpuPort: number
  machine?: MachineId
  programRange?: { start: number; end: number }
  labels?: SymbolEntry[]
}

const C128_BANKING_WARNING = 'C128 MMU banking is not modelled; this is the basic 40-column map.'
const LABEL_POINT_WARNING =
  'Candidate free ranges use labels as points, not complete allocation records.'
const ZERO_PAGE_RANGE = { start: 0x0000, end: 0x01ff }
const COLOR_RAM_RANGE = { start: 0xd800, end: 0xdbff }
const MIN_FREE_RANGE = 16

interface InclusiveRange {
  start: number
  end: number
}

function unsupportedMap(machine: MachineId): MemoryMapResult {
  return {
    supported: false,
    machine,
    reason: `Memory map is not available on ${machine}.`,
    cpuPort: 0,
    banking: 'unsupported',
    regions: [],
    overlaps: [],
    candidateFreeRanges: [],
    warnings: [],
    cartridge: 'unknown'
  }
}

/** Only RAM that the CPU can currently read or write, not RAM under ROM or I/O. */
function isVisibleRam(region: MemoryRegion): boolean {
  return (region.kind === 'ram' || region.kind === 'stack') && !region.name.startsWith('RAM under')
}

/** Sort and coalesce ranges, merging directly adjacent bytes into one range. */
function mergeRanges(ranges: InclusiveRange[]): InclusiveRange[] {
  const sorted = [...ranges].sort((left, right) => left.start - right.start || left.end - right.end)
  const merged: InclusiveRange[] = []
  for (const range of sorted) {
    const last = merged[merged.length - 1]
    if (last && range.start <= last.end + 1) {
      if (range.end > last.end) last.end = range.end
    } else {
      merged.push({ ...range })
    }
  }
  return merged
}

/** Remove every reserved interval from the base ranges. */
function subtractRanges(base: InclusiveRange[], reserved: InclusiveRange[]): InclusiveRange[] {
  let remaining = mergeRanges(base)
  for (const blocked of mergeRanges(reserved)) {
    const next: InclusiveRange[] = []
    for (const range of remaining) {
      if (blocked.end < range.start || blocked.start > range.end) {
        next.push(range)
        continue
      }
      if (blocked.start > range.start) {
        next.push({ start: range.start, end: blocked.start - 1 })
      }
      if (blocked.end < range.end) {
        next.push({ start: blocked.end + 1, end: range.end })
      }
    }
    remaining = next
  }
  return remaining
}

/**
 * Every pair of visible regions whose inclusive ranges intersect. Names are
 * unique within an entry, and entries with an identical range and name set are
 * reported once.
 */
function computeOverlaps(
  regions: MemoryRegion[]
): Array<{ start: number; end: number; names: string[] }> {
  const entries: Array<{ start: number; end: number; names: string[] }> = []
  for (let left = 0; left < regions.length; left += 1) {
    for (let right = left + 1; right < regions.length; right += 1) {
      const first = regions[left]
      const second = regions[right]
      const start = Math.max(first.start, second.start)
      const end = Math.min(first.end, second.end)
      if (start > end) continue
      entries.push({ start, end, names: [...new Set([first.name, second.name])] })
    }
  }

  const seen = new Set<string>()
  const unique = entries.filter((entry) => {
    const key = `${entry.start}:${entry.end}:${[...entry.names].sort().join('\u0000')}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  return unique.sort((left, right) => left.start - right.start || left.end - right.end)
}

/** Validate a caller-supplied PRG range before it reaches the region list. */
function validateProgramRange(range: InclusiveRange): void {
  const valid =
    Number.isInteger(range.start) &&
    Number.isInteger(range.end) &&
    range.start >= 0 &&
    range.end <= 0xffff &&
    range.start <= range.end
  if (!valid) {
    throw new Error('Program range must satisfy 0 <= start <= end <= $ffff.')
  }
}

/** The span covered by labels when no PRG range is available. */
function programRangeFromLabels(labels: SymbolEntry[] | undefined): InclusiveRange | undefined {
  if (labels === undefined) return undefined
  const addresses = labels
    .map((label) => label.address)
    .filter((address) => Number.isInteger(address) && address >= 0 && address <= 0xffff)
  if (addresses.length === 0) return undefined
  return { start: Math.min(...addresses), end: Math.max(...addresses) }
}

/** Candidate free RAM under the current banking, with reservations removed. */
function computeCandidateFreeRanges(
  regions: MemoryRegion[],
  programRange: InclusiveRange | undefined,
  labels: SymbolEntry[] | undefined
): Array<{ start: number; end: number; size: number }> {
  const reserved: InclusiveRange[] = [ZERO_PAGE_RANGE, COLOR_RAM_RANGE]
  if (programRange !== undefined) reserved.push(programRange)
  for (const label of labels ?? []) {
    if (Number.isInteger(label.address) && label.address >= 0 && label.address <= 0xffff) {
      reserved.push({ start: label.address, end: label.address })
    }
  }

  return subtractRanges(
    regions.filter(isVisibleRam).map(({ start, end }) => ({ start, end })),
    reserved
  )
    .filter((range) => range.end - range.start + 1 >= MIN_FREE_RANGE)
    .map((range) => ({ ...range, size: range.end - range.start + 1 }))
}

/**
 * Decode the C64 PLA mapping selected by the CPU port at `$01`. LORAM, HIRAM
 * and CHAREN are active-high. The C128 uses the same 40-column layout and marks
 * MMU banking unsupported; VIC-20, PET and Plus4 have no implemented map.
 */
export function decodeC64MemoryMap(input: MemoryMapInput): MemoryMapResult {
  const machine: MachineId = input.machine ?? 'c64'
  if (machine !== 'c64' && machine !== 'c128') return unsupportedMap(machine)
  if (input.programRange !== undefined) validateProgramRange(input.programRange)

  const cpuPort = input.cpuPort
  const loram = (cpuPort & 0x01) !== 0
  const hiram = (cpuPort & 0x02) !== 0
  const charen = (cpuPort & 0x04) !== 0

  const regions: MemoryRegion[] = []
  const add = (start: number, end: number, name: string, kind: MemoryRegion['kind']): void => {
    regions.push({ start, end, name, kind })
  }

  add(0x0000, 0x00ff, 'Zero page', 'ram')
  add(0x0100, 0x01ff, 'Stack', 'stack')
  add(0x0200, 0x03ff, 'System RAM', 'ram')
  add(0x0400, 0x07ff, 'Screen RAM', 'ram')
  add(0x0800, 0x9fff, 'BASIC RAM', 'ram')

  if (loram) {
    add(0xa000, 0xbfff, 'BASIC ROM', 'rom')
    add(0xa000, 0xbfff, 'RAM under BASIC ROM', 'ram')
  } else {
    add(0xa000, 0xbfff, 'RAM', 'ram')
  }

  add(0xc000, 0xcfff, 'RAM', 'ram')

  if (!loram && !hiram) {
    add(0xd000, 0xdfff, 'RAM', 'ram')
  } else if (charen) {
    add(0xd000, 0xdfff, 'I/O', 'io')
    add(0xd000, 0xdfff, 'RAM under I/O', 'ram')
  } else {
    add(0xd000, 0xdfff, 'Character ROM', 'rom')
    add(0xd000, 0xdfff, 'RAM under character ROM', 'ram')
  }

  if ((loram || hiram) && charen) {
    add(0xd800, 0xdbff, 'Color RAM', 'color')
  }

  if (hiram) {
    add(0xe000, 0xffff, 'KERNAL ROM', 'rom')
    add(0xe000, 0xffff, 'RAM under KERNAL', 'ram')
  } else {
    add(0xe000, 0xffff, 'RAM', 'ram')
  }

  const programRange = input.programRange ?? programRangeFromLabels(input.labels)
  if (programRange !== undefined) {
    add(programRange.start, programRange.end, 'Program', 'program')
  }

  const warnings: string[] = []
  if (machine === 'c128') warnings.push(C128_BANKING_WARNING)
  if (input.labels !== undefined) warnings.push(LABEL_POINT_WARNING)

  return {
    supported: true,
    machine,
    cpuPort,
    banking: machine === 'c128' ? 'unsupported' : { loram, hiram, charen },
    regions,
    overlaps: computeOverlaps(regions),
    candidateFreeRanges: computeCandidateFreeRanges(regions, programRange, input.labels),
    warnings,
    cartridge: 'unknown'
  }
}
