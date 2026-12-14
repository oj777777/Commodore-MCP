// SPDX-License-Identifier: GPL-3.0-or-later
import type { SymbolIndex } from './symbols'

/** One executed instruction as reported by the text monitor's `chis` history. */
export interface TraceInstruction {
  address: number
  bytes: number[]
  instruction: string
  registers: string
  flags: string
  cycles: number
  symbol?: string
  symbolOffset?: number
}

/** The parsed instructions plus every row that did not match the expected shape. */
export interface CpuHistoryParse {
  instructions: TraceInstruction[]
  raw: string[]
}

/** The result returned by `executionTrace`. */
export interface ExecutionTraceResult {
  count: number
  instructions: TraceInstruction[]
  raw: string[]
}

/*
 * Real `chis` rows are space-padded columns rather than fixed offsets:
 *
 *   .C:e5cd  A5 C6       LDA $C6        A:00 X:00 Y:0a SP:f3 ..-...Z.      3577377
 *
 * The bytes and instruction columns contain single spaces internally, so the
 * field separators must accept one or more spaces and the instruction/register
 * boundary requires a run of at least two.
 */
const TRACE_ROW =
  /^\s*(?:[.>]?[A-Z]:)?([0-9a-f]{4})\s+((?:[0-9a-f]{2}\s+)*[0-9a-f]{2})\s{2,}(.+?)\s{2,}(A:[0-9a-f]{2}\s+X:[0-9a-f]{2}\s+Y:[0-9a-f]{2}\s+SP:[0-9a-f]{2})\s+(\S+)\s+([0-9]+(?:,[0-9]{3})*)\s*$/i

function toInstruction(
  match: RegExpExecArray,
  symbols?: SymbolIndex
): TraceInstruction | undefined {
  const address = Number.parseInt(match[1] ?? '', 16)
  const cycles = Number.parseInt((match[6] ?? '').replaceAll(',', ''), 10)
  // Reject rows whose cycle count is not a finite, non-negative integer instead
  // of surfacing `NaN`/negative values as if they were real cycle totals.
  if (!Number.isFinite(cycles) || cycles < 0) return undefined

  const bytes = (match[2] ?? '')
    .trim()
    .split(/\s+/)
    .map((byte) => Number.parseInt(byte, 16))

  const instruction: TraceInstruction = {
    address,
    bytes,
    instruction: (match[3] ?? '').trim(),
    registers: (match[4] ?? '').trim(),
    flags: (match[5] ?? '').trim(),
    cycles
  }

  const symbol = symbols?.nearest(address)
  if (symbol) {
    // A label at the exact address still has an offset of zero; the spec keeps
    // both fields together whenever a label qualifies.
    instruction.symbol = symbol.name
    instruction.symbolOffset = symbol.offset ?? 0
  }

  return instruction
}

/**
 * Parse `chis` output into instructions, separating rows that do not match the
 * expected shape into `raw` instead of failing the whole trace.
 */
export function parseCpuHistoryRows(raw: string, symbols?: SymbolIndex): CpuHistoryParse {
  const instructions: TraceInstruction[] = []
  const unmatched: string[] = []

  for (const line of raw.split(/\r?\n/)) {
    if (line.trim().length === 0) continue
    const match = TRACE_ROW.exec(line)
    const instruction = match ? toInstruction(match, symbols) : undefined
    if (!instruction) {
      unmatched.push(line.trimEnd())
      continue
    }
    instructions.push(instruction)
  }

  return { instructions, raw: unmatched }
}

/** Parse `chis` output into only its instructions. */
export function parseCpuHistory(raw: string, symbols?: SymbolIndex): TraceInstruction[] {
  return parseCpuHistoryRows(raw, symbols).instructions
}
