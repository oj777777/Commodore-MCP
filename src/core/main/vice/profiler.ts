// SPDX-License-Identifier: GPL-3.0-or-later
import type { SymbolIndex } from './symbols'

/** One routine row from `profile flat`. */
export interface ProfileRow {
  address: number
  totalCycles: number
  totalPercent: number
  selfCycles: number
  selfPercent: number
  symbol?: string
  offset?: number
}

/** The profiler sample for one frame in per-frame mode. */
export interface ProfileFrame {
  frame: number
  /** Emulated stopwatch cycles for the frame. */
  totalCycles: number
  /** Additive self-cycle time across the parsed rows for the frame. */
  profiledCycles: number
  routines: ProfileRow[]
}

/**
 * The result returned by `cpuProfile`.
 *
 * Profiler overhead affects host speed but never the emulated cycle accounting:
 * `totalCycles` and `profiledCycles` both describe emulated time.
 */
export interface ProfileResult {
  frames: number
  /**
   * Emulated stopwatch delta across the profiled window, measured by the frame
   * advance. It is independent of host-side profiler overhead.
   */
  totalCycles: number
  /**
   * Additive self-cycle time: the sum of each row's exclusive (`Self`) cycles
   * across every parsed row. Nested calls and interrupt handlers are counted
   * once, in the routine that actually executed the cycles.
   */
  profiledCycles: number
  routines: ProfileRow[]
  perFrame?: ProfileFrame[]
  /** Explains a partial sample or a mismatch between profiled and emulated time. */
  coverageNote?: string
}

/*
 * A cycle count is either plain digits or correctly grouped thousands:
 * `1`, `1234567`, `1,234,567`. Malformed groups such as `1,,2` or `12,34`
 * are rejected instead of being silently repaired.
 */
const CYCLE_COUNT = '(?:[0-9]+|[0-9]{1,3}(?:,[0-9]{3})+)'
const VALID_CYCLE_COUNT = /^(?:[0-9]+|[0-9]{1,3}(?:,[0-9]{3})+)$/

/*
 * Real `profile flat` rows are padded columns with optional thousands
 * separators:
 *
 *         Total      %          Self      %
 *   ------------- ------ ------------- ------
 *       1,245,975  48.0%     1,245,975  48.0% ffcf
 *       1,197,398  46.2%     1,197,384  46.2% fd50
 *
 * Header, separator and `ROOT`/`-nan%` rows do not match this shape and are
 * skipped instead of failing the whole profile.
 */
const PROFILE_ROW = new RegExp(
  `^\\s*(${CYCLE_COUNT})\\s+([0-9]+(?:\\.[0-9]+)?)%\\s+(${CYCLE_COUNT})` +
    `\\s+([0-9]+(?:\\.[0-9]+)?)%\\s+\\$?([0-9a-f]{4})\\s*$`,
  'i'
)

function toCycleCount(value: string | undefined): number | undefined {
  if (value === undefined || !VALID_CYCLE_COUNT.test(value)) return undefined
  const cycles = Number.parseInt(value.replaceAll(',', ''), 10)
  if (!Number.isSafeInteger(cycles) || cycles < 0) return undefined
  return cycles
}

function toPercent(value: string | undefined): number | undefined {
  if (value === undefined) return undefined
  const percent = Number.parseFloat(value)
  if (!Number.isFinite(percent) || percent < 0) return undefined
  return percent
}

function toRow(match: RegExpExecArray, symbols?: SymbolIndex): ProfileRow | undefined {
  const totalCycles = toCycleCount(match[1])
  const totalPercent = toPercent(match[2])
  const selfCycles = toCycleCount(match[3])
  const selfPercent = toPercent(match[4])
  const address = Number.parseInt(match[5] ?? '', 16)

  if (
    totalCycles === undefined ||
    totalPercent === undefined ||
    selfCycles === undefined ||
    selfPercent === undefined ||
    !Number.isInteger(address) ||
    address < 0 ||
    address > 0xffff
  ) {
    return undefined
  }

  const row: ProfileRow = {
    address,
    totalCycles,
    totalPercent,
    selfCycles,
    selfPercent
  }

  const symbol = symbols?.nearest(address)
  if (symbol) {
    // A label at the exact address still has an offset of zero; both fields
    // stay together whenever a label qualifies.
    row.symbol = symbol.name
    row.offset = symbol.offset ?? 0
  }

  return row
}

/**
 * Parse `profile flat` output into routine rows. Unsupported rows (headers,
 * separators, `ROOT` summaries and malformed numbers) are skipped so one odd
 * line cannot discard an otherwise usable profile.
 */
export function parseProfileFlat(raw: string, symbols?: SymbolIndex): ProfileRow[] {
  const rows: ProfileRow[] = []

  for (const line of raw.split(/\r?\n/)) {
    if (line.trim().length === 0) continue
    const match = PROFILE_ROW.exec(line)
    const row = match ? toRow(match, symbols) : undefined
    if (row) rows.push(row)
  }

  return rows
}
