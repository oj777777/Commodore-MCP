// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { RunAbortedError, abortCause, raceAbort, type WallDeadline } from './cancellation'
import type { SymbolIndex } from './symbols'
import type { TextMonitorClient } from './textMonitor'
import { parseCpuHistoryRows } from './trace'

export const MAX_INSTRUCTION_SPAN_CYCLES = 7
export const MAX_CHIS_CHUNK_ROWS = 4096
export const MAX_CHIS_REPLY_BYTES = 1024 * 1024

export interface ChisSample {
  address: number
  cycle: number
  delta: number | null
}

export interface ChisDrainResult {
  samples: ChisSample[]
  rowsDrained: number
  complete: boolean
  warnings: string[]
}

export type ChisRange = { label: string; start: number; end: number }

export interface ChisAttributionInput {
  samples: readonly ChisSample[]
  payloadStart: number
  payloadEnd: number
  ranges?: readonly ChisRange[]
  symbols?: SymbolIndex
  /** Maximum routines returned after all coverage and IRQ totals are computed. */
  top?: number
  /** Optional frame-end timestamps used to mark boundary-spanning instructions. */
  frameEndCycles?: readonly number[]
}

export interface ChisAttributionRoutine {
  symbol: string | null
  address: number
  addressHex: string
  endAddress: number
  endAddressHex: string
  samples: number
  selfCycles: number
  selfPercent: number
  inclusiveCycles: null
  inclusivePercent: null
  irq: 'main' | 'irq' | 'unattributed'
}

export interface ChisAttributionIrqRange {
  label: string
  start: number
  end: number
  samples: number
  selfCycles: number
  selfPercent: number
}

export interface ChisAttributionResult {
  routines: ChisAttributionRoutine[]
  attributedCycles: number
  unattributedGapCycles: number
  spanningCyclesCarried: number
  sampleCount: number
  irqRanges: ChisAttributionIrqRange[]
  excludedSamples: number
  warnings: string[]
}

const MAX_CHIS_DRAIN_CHUNKS = 16
const CHIS_COMMAND_TIMEOUT_MS = 5_000

function hexAddress(address: number): string {
  return `$${address.toString(16).padStart(4, '0')}`
}

function roundPercent(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000
}

function validatePayloadRange(start: number, end: number): void {
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    start > 0xffff ||
    end < 0 ||
    end > 0xffff ||
    start > end
  ) {
    throw new Error(
      'Chis attribution requires an inclusive payload range with integer addresses 0..65535 and start <= end.'
    )
  }
}

function validateRanges(ranges: readonly ChisRange[]): ChisRange[] {
  const validated = ranges.map((range) => {
    if (
      typeof range.label !== 'string' ||
      range.label.length === 0 ||
      !Number.isInteger(range.start) ||
      !Number.isInteger(range.end) ||
      range.start < 0 ||
      range.start > 0xffff ||
      range.end < 0 ||
      range.end > 0xffff ||
      range.start > range.end
    ) {
      throw new Error(
        'Chis attribution ranges require a non-empty label and inclusive integer addresses with start <= end.'
      )
    }
    return { label: range.label, start: range.start, end: range.end }
  })
  return validated.sort(
    (left, right) => left.start - right.start || left.label.localeCompare(right.label)
  )
}

interface RoutineBucket {
  key: string
  symbol: string | null
  start: number
  end: number
  samples: number
  selfCycles: number
  irq: 'main' | 'irq' | 'unattributed'
}

function routineLookup(
  symbols: SymbolIndex | undefined,
  payloadStart: number,
  payloadEnd: number
): (address: number) => { key: string; symbol: string | null; start: number; end: number } {
  const entries = symbols
    ? symbols
        .all()
        .filter((entry) => entry.address >= payloadStart && entry.address <= payloadEnd)
        .slice()
        .sort((left, right) => left.address - right.address || left.name.localeCompare(right.name))
    : []

  return (address: number) => {
    if (entries.length === 0) {
      return { key: `u:${address}`, symbol: null, start: address, end: address }
    }
    const match = symbols!.nearest(address)
    if (!match || match.address < payloadStart || match.address > payloadEnd) {
      return { key: `u:${address}`, symbol: null, start: address, end: address }
    }
    let nextAddress: number | undefined
    for (const entry of entries) {
      if (entry.address > match.address) {
        nextAddress = entry.address
        break
      }
    }
    const end = nextAddress !== undefined ? Math.min(payloadEnd, nextAddress - 1) : payloadEnd
    return {
      key: `r:${match.address}`,
      symbol: match.name,
      start: match.address,
      end: Math.max(match.address, end)
    }
  }
}

/**
 * Attribute instruction-start `chis` samples to routines in the verified PRG
 * payload. Deltas at or below the 7-cycle span cap (including instructions that
 * cross a routine/frame boundary) belong to the instruction at their start;
 * larger gaps are reported as unattributed. Every defined in-range cycle is
 * accounted for exactly once.
 */
export function attributeChisSamples(input: ChisAttributionInput): ChisAttributionResult {
  validatePayloadRange(input.payloadStart, input.payloadEnd)
  const ranges = validateRanges(input.ranges ?? [])
  const buckets = new Map<string, RoutineBucket>()
  const outOfRange = new Set<number>()
  const warnings: string[] = []
  let sampleCount = 0
  let excludedSamples = 0
  let attributedCycles = 0
  let unattributedGapCycles = 0
  let spanningCyclesCarried = 0
  const resolveRoutine = routineLookup(input.symbols, input.payloadStart, input.payloadEnd)
  const frameEnds = input.frameEndCycles ?? []

  for (let index = 0; index < input.samples.length; index += 1) {
    const sample = input.samples[index]!
    const { address } = sample
    if (address < input.payloadStart || address > input.payloadEnd) {
      excludedSamples += 1
      outOfRange.add(address)
      continue
    }
    sampleCount += 1
    const routine = resolveRoutine(address)
    let bucket = buckets.get(routine.key)
    if (!bucket) {
      bucket = {
        key: routine.key,
        symbol: routine.symbol,
        start: routine.start,
        end: routine.end,
        samples: 0,
        selfCycles: 0,
        irq: 'main'
      }
      buckets.set(routine.key, bucket)
    }
    bucket.samples += 1
    const delta = sample.delta
    if (delta === null) continue
    if (!Number.isInteger(delta) || delta < 0) {
      warnings.push(
        `Ignored an invalid chis delta (${String(delta)}) at ${hexAddress(address)}; only non-negative integer cycle deltas are attributable.`
      )
      continue
    }
    if (delta > MAX_INSTRUCTION_SPAN_CYCLES) {
      unattributedGapCycles += delta
      continue
    }
    bucket.selfCycles += delta
    attributedCycles += delta

    const next = input.samples[index + 1]
    let spanning = false
    if (next !== undefined && routine.symbol !== null) {
      if (next.address < input.payloadStart || next.address > input.payloadEnd) {
        spanning = true
      } else {
        const nextRoutine = resolveRoutine(next.address)
        if (nextRoutine.symbol !== null && nextRoutine.key !== routine.key) {
          spanning = true
        }
      }
    }
    if (frameEnds.some((boundary) => sample.cycle < boundary && sample.cycle + delta >= boundary)) {
      spanning = true
    }
    if (spanning) spanningCyclesCarried += delta
  }

  const rangeStats = ranges.map((range) => ({
    ...range,
    samples: 0,
    selfCycles: 0,
    selfPercent: 0
  }))
  const bucketList = [...buckets.values()]
  for (const bucket of bucketList) {
    const range = rangeStats.find(
      (candidate) => bucket.start >= candidate.start && bucket.start <= candidate.end
    )
    if (range) {
      bucket.irq = 'irq'
      range.samples += bucket.samples
      range.selfCycles += bucket.selfCycles
    } else {
      bucket.irq = bucket.symbol !== null ? 'main' : 'unattributed'
    }
  }
  for (const range of rangeStats) {
    range.selfPercent =
      attributedCycles > 0 ? roundPercent((range.selfCycles / attributedCycles) * 100) : 0
  }

  if (outOfRange.size > 0) {
    warnings.push(
      `Out-of-range chis samples outside the verified PRG payload ` +
        `${hexAddress(input.payloadStart)}-${hexAddress(input.payloadEnd)} were excluded: ` +
        `${[...outOfRange]
          .sort((left, right) => left - right)
          .map(hexAddress)
          .join(', ')}.`
    )
  }

  let routines: ChisAttributionRoutine[] = bucketList
    .map((bucket) => ({
      symbol: bucket.symbol,
      address: bucket.start,
      addressHex: hexAddress(bucket.start),
      endAddress: bucket.end,
      endAddressHex: hexAddress(bucket.end),
      samples: bucket.samples,
      selfCycles: bucket.selfCycles,
      selfPercent:
        attributedCycles > 0 ? roundPercent((bucket.selfCycles / attributedCycles) * 100) : 0,
      inclusiveCycles: null as null,
      inclusivePercent: null as null,
      irq: bucket.irq
    }))
    .sort((left, right) => right.selfCycles - left.selfCycles || left.address - right.address)
  if (input.top !== undefined) {
    const top = Math.max(0, Math.floor(input.top))
    routines = routines.slice(0, top)
  }

  return {
    routines,
    attributedCycles,
    unattributedGapCycles,
    spanningCyclesCarried,
    sampleCount,
    irqRanges: rangeStats,
    excludedSamples,
    warnings
  }
}

/**
 * Drain the text-monitor `chis` history in bounded chunks without closing the
 * sidecar. Replies are requested at most 4096 rows at a time and capped at
 * 1 MiB; abort and wall-deadline checks run before every command.
 */
export async function drainChisRows(
  text: TextMonitorClient,
  options: { signal: AbortSignal; deadline: WallDeadline; singleChunk?: boolean }
): Promise<ChisDrainResult> {
  const warnings: string[] = []
  const unique = new Map<string, { address: number; cycle: number; order: number }>()
  let complete = true
  let order = 0
  let chunks = 0

  for (;;) {
    const cause = abortCause(options.signal, options.deadline)
    if (cause) throw new RunAbortedError(cause, 'chis drain')
    if (chunks >= MAX_CHIS_DRAIN_CHUNKS) {
      complete = false
      warnings.push(
        `CPU history drain stopped after ${MAX_CHIS_DRAIN_CHUNKS} chunks; older chis rows were not drained.`
      )
      break
    }
    const remaining = options.deadline.remainingMs()
    const timeoutMs = Math.max(
      1,
      Math.min(CHIS_COMMAND_TIMEOUT_MS, Math.floor(remaining > 0 ? remaining : 1))
    )
    const raw = await raceAbort(
      text.command(`chis ${MAX_CHIS_CHUNK_ROWS}`, timeoutMs, { discardUnsolicited: true }),
      options.signal,
      options.deadline,
      'chis drain'
    )
    chunks += 1
    let usable = raw
    if (Buffer.byteLength(raw, 'utf8') > MAX_CHIS_REPLY_BYTES) {
      complete = false
      warnings.push(
        `A chis reply exceeded the ${MAX_CHIS_REPLY_BYTES}-byte drain cap; excess rows were discarded.`
      )
      const lines = raw.split(/\r?\n/)
      const kept: string[] = []
      let bytes = 0
      for (const line of lines) {
        const lineBytes = Buffer.byteLength(line, 'utf8') + (kept.length > 0 ? 1 : 0)
        if (bytes + lineBytes > MAX_CHIS_REPLY_BYTES) break
        kept.push(line)
        bytes += lineBytes
      }
      usable = kept.join('\n')
    }
    const parsed = parseCpuHistoryRows(usable)
    let pageRows = parsed.instructions.map((instruction) => ({
      address: instruction.address,
      cycle: instruction.cycles
    }))
    if (parsed.raw.length > 0) {
      warnings.push(`Ignored ${parsed.raw.length} unparsable chis row(s).`)
    }
    let replyExceededRows = false
    if (pageRows.length > MAX_CHIS_CHUNK_ROWS) {
      complete = false
      replyExceededRows = true
      warnings.push(
        `A chis reply contained ${pageRows.length} rows, exceeding the ${MAX_CHIS_CHUNK_ROWS}-row chunk cap; excess rows were discarded.`
      )
      pageRows = pageRows.slice(-MAX_CHIS_CHUNK_ROWS)
    }
    let added = 0
    for (const row of pageRows) {
      if (!Number.isFinite(row.cycle) || row.cycle < 0) continue
      const key = `${row.cycle}:${row.address}`
      if (unique.has(key)) continue
      unique.set(key, { ...row, order: order++ })
      added += 1
    }
    if (
      options.singleChunk === true ||
      replyExceededRows ||
      pageRows.length < MAX_CHIS_CHUNK_ROWS
    ) {
      break
    }
    if (added === 0) {
      complete = false
      warnings.push(
        `CPU history returned the same ${MAX_CHIS_CHUNK_ROWS}-row window on the next drain chunk; history may exceed the bounded drain.`
      )
      break
    }
  }

  const ordered = [...unique.values()].sort(
    (left, right) => left.cycle - right.cycle || left.order - right.order
  )
  const samples: ChisSample[] = ordered.map((row, index) => {
    const next = ordered[index + 1]
    return {
      address: row.address,
      cycle: row.cycle,
      delta: next === undefined ? null : next.cycle - row.cycle
    }
  })
  return { samples, rowsDrained: samples.length, complete, warnings }
}
