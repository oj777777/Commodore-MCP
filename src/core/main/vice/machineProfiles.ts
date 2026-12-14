// SPDX-License-Identifier: GPL-3.0-or-later
import type { MachineId } from '../../shared/types'

export type VideoStandard = 'PAL' | 'NTSC'

export interface MachineProfile {
  machine: MachineId
  videoStandard: VideoStandard
  cyclesPerLine: number | null
  linesPerFrame: number | null
  refreshHz: number | null
  supportsVicII: boolean
  supportsSid: boolean
}

interface VideoGeometry {
  cyclesPerLine: number | null
  linesPerFrame: number | null
  refreshHz: number | null
}

/** C64 and C128 share the VIC-II timing; VIC-IIe keeps the same geometry. */
const VIC_II_GEOMETRY: Record<VideoStandard, VideoGeometry> = {
  PAL: { cyclesPerLine: 63, linesPerFrame: 312, refreshHz: 50.125 },
  NTSC: { cyclesPerLine: 65, linesPerFrame: 263, refreshHz: 59.826 }
}

const UNSUPPORTED_GEOMETRY: VideoGeometry = {
  cyclesPerLine: null,
  linesPerFrame: null,
  refreshHz: null
}

const VIC_II_MACHINES: ReadonlySet<MachineId> = new Set(['c64', 'c128'])

const DEFAULT_FRAME_BOUNDARY = 250

export function machineProfile(machine: MachineId, standard: VideoStandard): MachineProfile {
  const supportsVicII = VIC_II_MACHINES.has(machine)
  const geometry = supportsVicII ? VIC_II_GEOMETRY[standard] : UNSUPPORTED_GEOMETRY
  return {
    machine,
    videoStandard: standard,
    ...geometry,
    supportsVicII,
    supportsSid: supportsVicII
  }
}

/** VICE reports `MachineVideoStandard` as 1 (PAL) or 2 (NTSC). */
export function videoStandardFromResource(value: number | undefined): VideoStandard {
  return value === 2 ? 'NTSC' : 'PAL'
}

/**
 * The line where the server counts frames. C64/C128 always use line 250; other
 * machines keep that default only while their geometry is unknown.
 */
export function frameBoundaryFor(profile: MachineProfile): number {
  if (VIC_II_MACHINES.has(profile.machine) || profile.linesPerFrame === null) {
    return DEFAULT_FRAME_BOUNDARY
  }
  return Math.min(DEFAULT_FRAME_BOUNDARY, profile.linesPerFrame - 1)
}
