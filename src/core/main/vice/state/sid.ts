// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import type { MachineId } from '../../../shared/types'
import type { SidModel } from '../cpuFlags'
import type { VideoStandard } from '../machineProfiles'

export type SidStateModel = SidModel | 'unknown'

export interface SidVoice {
  frequency: number
  frequencyHz: number
  pulseWidth: number
  waveform: {
    triangle: boolean
    sawtooth: boolean
    pulse: boolean
    noise: boolean
    test: boolean
    ring: boolean
    sync: boolean
    gate: boolean
  }
  adsr: {
    attack: number
    decay: number
    sustain: number
    release: number
    attackMs: number | null
    decayMs: number | null
    releaseMs: number | null
  }
}

export interface SidState {
  supported: boolean
  machine: MachineId
  reason?: string
  model: SidStateModel
  clockHz: number
  voices: SidVoice[]
  filter: {
    cutoff: number
    cutoffHz: number
    resonance: number
    /** Raw `$d417` low nibble: bits 0-2 route voices 1-3, bit 3 is external input. */
    routing: number
    mode: 'low' | 'band' | 'high' | 'off'
    volume: number
  }
  raw: Record<string, number>
}

const SID_MACHINES: ReadonlySet<MachineId> = new Set(['c64', 'c128'])
const VOICE_COUNT = 3
const REGISTER_COUNT = 0x19
const PAL_CLOCK_HZ = 985248
const NTSC_CLOCK_HZ = 1022727
/** The SID frequency accumulator is 24 bits wide. */
const FREQUENCY_RANGE = 16777216
const ATTACK_MS = [2, 8, 16, 24, 38, 56, 68, 80, 100, 250, 500, 800, 1000, 3000, 5000, 8000]
const DECAY_RELEASE_MS = [
  6, 24, 48, 72, 114, 168, 204, 240, 300, 750, 1500, 2400, 3000, 9000, 15000, 24000
]

/** Read a register byte, treating a missing byte as zero. */
function byteAt(buffer: Buffer, offset: number): number {
  return buffer[offset] ?? 0
}

function unsupportedReason(machine: MachineId): string {
  return `SID state is not available on ${machine}.`
}

function unsupportedSidState(machine: MachineId): SidState {
  return {
    supported: false,
    machine,
    reason: unsupportedReason(machine),
    model: 'unknown',
    clockHz: 0,
    voices: [],
    filter: {
      cutoff: 0,
      cutoffHz: 0,
      resonance: 0,
      routing: 0,
      mode: 'off',
      volume: 0
    },
    raw: {}
  }
}

/**
 * Decode the SID register block. SID registers are write-only, so this reports
 * the last values written by the program; oscillator output and envelope state
 * cannot be read back from the chip. Only the C64 and C128 expose a SID in this
 * project; other machines return an unsupported shape without reading the
 * register buffer.
 */
export function decodeSidState(
  machine: MachineId,
  registers: Buffer,
  model: SidState['model'],
  videoStandard: VideoStandard
): SidState {
  if (!SID_MACHINES.has(machine)) return unsupportedSidState(machine)

  const clockHz = videoStandard === 'NTSC' ? NTSC_CLOCK_HZ : PAL_CLOCK_HZ
  const voices = Array.from({ length: VOICE_COUNT }, (_unused, index): SidVoice => {
    const base = index * 7
    const frequency = byteAt(registers, base) | (byteAt(registers, base + 1) << 8)
    const control = byteAt(registers, base + 4)
    const envelope = byteAt(registers, base + 5)
    const sustainRelease = byteAt(registers, base + 6)
    const attack = envelope >> 4
    const decay = envelope & 0x0f
    const release = sustainRelease & 0x0f

    return {
      frequency,
      frequencyHz: (frequency * clockHz) / FREQUENCY_RANGE,
      pulseWidth: ((byteAt(registers, base + 3) & 0x0f) << 8) | byteAt(registers, base + 2),
      waveform: {
        triangle: (control & 0x10) !== 0,
        sawtooth: (control & 0x20) !== 0,
        pulse: (control & 0x40) !== 0,
        noise: (control & 0x80) !== 0,
        test: (control & 0x08) !== 0,
        ring: (control & 0x04) !== 0,
        sync: (control & 0x02) !== 0,
        gate: (control & 0x01) !== 0
      },
      adsr: {
        attack,
        decay,
        sustain: sustainRelease >> 4,
        release,
        attackMs: ATTACK_MS[attack],
        decayMs: DECAY_RELEASE_MS[decay],
        releaseMs: DECAY_RELEASE_MS[release]
      }
    }
  })

  const cutoff = ((byteAt(registers, 0x15) & 0x07) << 8) | byteAt(registers, 0x16)
  const filterControl = byteAt(registers, 0x17)
  const volumeMode = byteAt(registers, 0x18)
  // The SID exposes one filter mode at a time, with high > band > low priority
  // when a program sets more than one mode bit.
  const mode =
    (volumeMode & 0x40) !== 0
      ? 'high'
      : (volumeMode & 0x20) !== 0
        ? 'band'
        : (volumeMode & 0x10) !== 0
          ? 'low'
          : 'off'
  // The 6581 and 8580 use different cutoff ranges; the 8580 digiboost board
  // keeps the 8580 filter curve, and an unknown model deliberately uses the
  // 6581 approximation so the value stays on a documented curve.
  const is8580Family = model === '8580' || model === '8580-digiboost'
  const cutoffHz = is8580Family ? (cutoff / 2047) * 12500 : 30 + 5.8 * cutoff

  const raw: Record<string, number> = {}
  for (let offset = 0; offset < REGISTER_COUNT; offset += 1) {
    raw[`d4${offset.toString(16).padStart(2, '0')}`] = byteAt(registers, offset)
  }

  return {
    supported: true,
    machine,
    model,
    clockHz,
    voices,
    filter: {
      cutoff,
      cutoffHz,
      resonance: filterControl >> 4,
      routing: filterControl & 0x0f,
      mode,
      volume: volumeMode & 0x0f
    },
    raw
  }
}
