// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Normalize the 6502 FL register byte across VICE snapshot restores.
 *
 * VICE 3.9 sets bit 5 (`0x20`) during UNDUMP (`0x05 -> 0x25`, `0x85 -> 0xA5`)
 * even though it is not a stored flag in the snapshot. Mask only that bit so
 * every other flag comparison stays exact.
 */
export function normalizeCpuFlags(fl: number): number {
  return fl & ~0x20
}

/** Compare FL bytes while ignoring the snapshot-only bit-5 difference. */
export function cpuFlagsEqual(a: number, b: number): boolean {
  return normalizeCpuFlags(a) === normalizeCpuFlags(b)
}

/** Canonical SID chip model names shared by snapshots, spawn args and tools. */
export const SID_MODELS = ['6581', '8580', '8580-digiboost'] as const

export type SidModel = (typeof SID_MODELS)[number]

/**
 * Decode VICE's `SidModel` (and optional `SidEngine`) resource values.
 * `0 = 6581`, `1 = 8580`, `2 = 8580 + digiboost`; the ReSID engine id is 1.
 */
export function decodeSidModelResource(modelRaw: number, engineRaw?: number): SidModel {
  if (!Number.isInteger(modelRaw)) {
    throw new Error(
      `VICE SidModel resource ${String(modelRaw)} is not a supported SID model; expected 0 (6581), 1 (8580) or 2 (8580-digiboost).`
    )
  }
  if (engineRaw !== undefined) {
    if (!Number.isInteger(engineRaw)) {
      throw new Error(
        `VICE SidEngine resource ${String(engineRaw)} is not a valid SID engine id; expected 1 (ReSID).`
      )
    }
    if (engineRaw !== 1) {
      throw new Error(
        `VICE SidEngine resource ${engineRaw} does not select the SID engine; expected 1 (ReSID).`
      )
    }
  }
  if (modelRaw === 0) return '6581'
  if (modelRaw === 1) return '8580'
  if (modelRaw === 2) return '8580-digiboost'
  throw new Error(
    `VICE SidModel resource ${modelRaw} is not a supported SID model; expected 0 (6581), 1 (8580) or 2 (8580-digiboost).`
  )
}
