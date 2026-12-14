// SPDX-License-Identifier: GPL-3.0-or-later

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
