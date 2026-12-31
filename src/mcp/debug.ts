// SPDX-License-Identifier: GPL-3.0-or-later
import type { ViceSession } from '../core/main/vice/session'
import {
  RUN_UNTIL_DEFAULT_MS,
  RUN_UNTIL_MAX_MS,
  runUntil as runUntilCore,
  type RunUntilReason,
  type RunUntilResult
} from '../core/main/vice/runUntil'
import { disassemble, type DisasmLine } from '../core/shared/c64/disasm'
import type { MachineId } from '../core/shared/types'
import {
  SCREEN_BASES,
  decodeScreenCodes as decodeSharedScreenCodes
} from '../core/main/vice/screenDecoder'

export { normaliseRegisters, type NormalisedRegisters } from '../core/shared/registers'
export { RUN_UNTIL_DEFAULT_MS, RUN_UNTIL_MAX_MS, type RunUntilReason, type RunUntilResult }
export { SCREEN_BASES, SCREEN_CHARS, screenCodeToChar } from '../core/main/vice/screenDecoder'

const DISASSEMBLE_DEFAULT_COUNT = 16
const DISASSEMBLE_MAX_COUNT = 64
const MEMORY_READ_LIMIT = 4096

/**
 * Compatibility wrapper around the core stop operation. `options` and the
 * optional third `signal` argument forward into the core request.
 */
export function runUntil(
  vice: ViceSession,
  options: { address?: number; timeoutMs?: number } = {},
  signal?: AbortSignal
): Promise<RunUntilResult> {
  return runUntilCore(vice, {
    ...options,
    ...(signal !== undefined ? { signal } : {})
  })
}

/**
 * Render the static screen matrix as text, one row per line and no trailing
 * newline. `readMemory` caps at 4096 bytes, so larger matrices are read in
 * slices. Rows are right-trimmed by the shared decoder.
 */
export async function screenText(
  vice: ViceSession,
  machine: MachineId,
  io = false
): Promise<string> {
  const { base, cols, rows } = SCREEN_BASES[machine]
  const total = cols * rows
  const codes: number[] = []

  for (let offset = 0; offset < total; offset += MEMORY_READ_LIMIT) {
    const count = Math.min(MEMORY_READ_LIMIT, total - offset)
    const start = base + offset
    const values = await vice.readMemory(start, start + count - 1, io)
    codes.push(...values)
  }

  return decodeSharedScreenCodes(Uint8Array.from(codes), {
    rows,
    cols,
    stride: cols,
    colStart: 0
  })
}

/**
 * Disassemble up to `count` instructions at `address`. Reads at most three
 * bytes per requested line (the longest 6502 instruction) in one call.
 */
export async function disassembleAt(
  vice: ViceSession,
  address: number,
  count?: number
): Promise<DisasmLine[]> {
  const requested =
    count === undefined || !Number.isFinite(count) ? DISASSEMBLE_DEFAULT_COUNT : count
  const lines = Math.min(DISASSEMBLE_MAX_COUNT, Math.max(1, Math.trunc(requested)))
  const end = Math.min(0xffff, address + lines * 3 - 1)
  const bytes = await vice.readMemory(address, end)
  return disassemble(Uint8Array.from(bytes), address, lines)
}
