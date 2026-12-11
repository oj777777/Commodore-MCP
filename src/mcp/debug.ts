// SPDX-License-Identifier: GPL-3.0-or-later
import type { ViceSession } from '../core/main/vice/session'
import { VICE_SESSION_EVENT } from '../core/main/vice/session'
import { disassemble, type DisasmLine } from '../core/shared/c64/disasm'
import type { MachineId, ViceStateEvent } from '../core/shared/types'

/** Default wall-clock budget for `runUntil`. */
export const RUN_UNTIL_DEFAULT_MS = 10_000
/** Longest wall-clock budget `runUntil` accepts. */
export const RUN_UNTIL_MAX_MS = 300_000

const RUN_UNTIL_NOT_STOPPED_MESSAGE = 'The emulator is not stopped.'
const DISASSEMBLE_DEFAULT_COUNT = 16
const DISASSEMBLE_MAX_COUNT = 64
const MEMORY_READ_LIMIT = 4096

export type RunUntilReason = 'breakpoint' | 'timeout' | 'stopped'

/** CPU registers under stable lower-case names plus the raw VICE snapshot. */
export interface NormalisedRegisters {
  pc: number
  a: number
  x: number
  y: number
  sp: number
  flags: number
  lin: number
  cyc: number
  raw: Record<string, number>
}

export interface RunUntilResult {
  reason: RunUntilReason
  pc: number
  registers: NormalisedRegisters
  elapsedMs: number
}

/** Screen matrix base and geometry for every supported machine. */
export const SCREEN_BASES: Record<MachineId, { base: number; cols: number; rows: number }> = {
  c64: { base: 0x0400, cols: 40, rows: 25 },
  c128: { base: 0x0400, cols: 40, rows: 25 },
  vic20: { base: 0x1e00, cols: 22, rows: 23 },
  pet: { base: 0x8000, cols: 40, rows: 25 },
  plus4: { base: 0x0c00, cols: 40, rows: 25 }
}

/*
 * C64 screen codes to display glyphs:
 *   0-31   @ A-Z [ £ ] ↑ ←
 *   32-63  ASCII space through ?
 *   64-95  @ A-Z [ £ ] ↑ ←
 *   96-127 ` a-z { | } ~ ?
 * Codes 128-255 are reverse video, so they decode as `code & 0x7f`.
 */
const SCREEN_CHARS =
  '@ABCDEFGHIJKLMNOPQRSTUVWXYZ[£]↑←' +
  ' !"#$%&\'()*+,-./0123456789:;<=>?' +
  '@ABCDEFGHIJKLMNOPQRSTUVWXYZ[£]↑←' +
  '`abcdefghijklmnopqrstuvwxyz{|}~?'

/** Decode one C64 screen code; 128-255 render the same glyph as `code - 128`. */
export function screenCodeToChar(code: number): string {
  return SCREEN_CHARS.charAt(code & 0x7f)
}

/** Map VICE's upper-case register names onto the tool-facing shape. */
export function normaliseRegisters(raw: Record<string, number>): NormalisedRegisters {
  const byName = new Map<string, number>()
  for (const [name, value] of Object.entries(raw)) byName.set(name.toUpperCase(), value)
  const read = (name: string): number => byName.get(name) ?? 0

  return {
    pc: read('PC'),
    a: read('A'),
    x: read('X'),
    y: read('Y'),
    sp: read('SP'),
    flags: read('FL'),
    lin: read('LIN'),
    cyc: read('CYC'),
    raw: { ...raw }
  }
}

function clampTimeout(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return RUN_UNTIL_DEFAULT_MS
  return Math.min(RUN_UNTIL_MAX_MS, Math.max(1, Math.trunc(value)))
}

/**
 * Resume a stopped emulator and resolve on the next stop.
 *
 * The state listener is attached before `run()` because VICE can emit the stop
 * in the same socket tick as the resume reply. A requested address only
 * resolves when the stopped PC matches it; any stop is a result otherwise.
 * Timeout and abort never leave the CPU running: a register read is a monitor
 * command and therefore halts VICE deterministically.
 */
export function runUntil(
  vice: ViceSession,
  options: { address?: number; timeoutMs?: number } = {},
  signal?: AbortSignal
): Promise<RunUntilResult> {
  if (vice.state !== 'stopped') {
    return Promise.reject(new Error(RUN_UNTIL_NOT_STOPPED_MESSAGE))
  }

  const address = options.address
  const timeoutMs = clampTimeout(options.timeoutMs)
  const started = Date.now()

  return new Promise<RunUntilResult>((resolve, reject) => {
    let settled = false
    let timer: NodeJS.Timeout | undefined
    let onState: ((event: ViceStateEvent) => void) | undefined
    let onAbort: (() => void) | undefined

    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      if (onState) {
        vice.removeListener(VICE_SESSION_EVENT, onState)
        onState = undefined
      }
      if (onAbort && signal) {
        signal.removeEventListener('abort', onAbort)
        onAbort = undefined
      }
    }

    const result = (reason: RunUntilReason, registers: Record<string, number>): RunUntilResult => {
      const normalised = normaliseRegisters(registers)
      return {
        reason,
        pc: normalised.pc,
        registers: normalised,
        elapsedMs: Date.now() - started
      }
    }

    const haltAndFinish = async (reason: RunUntilReason): Promise<void> => {
      if (settled) return
      settled = true
      cleanup()
      let registers: Record<string, number>
      try {
        registers = await vice.registers()
      } catch {
        registers = vice.lastRegisters ?? {}
      }
      resolve(result(reason, registers))
    }

    onState = (event: ViceStateEvent): void => {
      if (settled || event.state !== 'stopped') return
      void (async () => {
        let registers = event.registers
        if (!registers || Object.keys(registers).length === 0) {
          try {
            registers = await vice.registers()
          } catch {
            registers = vice.lastRegisters
          }
        }
        if (settled) return

        const normalised = normaliseRegisters(registers ?? {})
        if (address !== undefined && normalised.pc !== address) return

        settled = true
        cleanup()
        resolve(result(address !== undefined ? 'breakpoint' : 'stopped', registers ?? {}))
      })()
    }

    timer = setTimeout(() => {
      void haltAndFinish('timeout')
    }, timeoutMs)

    // The listener must be live before the CPU can move.
    vice.on(VICE_SESSION_EVENT, onState)

    if (signal) {
      onAbort = (): void => {
        void haltAndFinish('stopped')
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }

    if (signal?.aborted) {
      void haltAndFinish('stopped')
      return
    }

    void (async () => {
      try {
        await vice.run()
      } catch (error) {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      }
    })()
  })
}

/**
 * Render the visible screen as text, one row per line and no trailing newline.
 * `readMemory` caps at 4096 bytes, so larger matrices are read in slices.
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

  const lines: string[] = []
  for (let row = 0; row < rows; row += 1) {
    let line = ''
    for (let col = 0; col < cols; col += 1) {
      line += screenCodeToChar(codes[row * cols + col] ?? 32)
    }
    lines.push(line)
  }
  return lines.join('\n')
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
