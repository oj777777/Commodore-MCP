// SPDX-License-Identifier: GPL-3.0-or-later
import type { MachineId } from '../../../shared/types'
import type { VideoStandard } from '../machineProfiles'

export interface VicState {
  supported: boolean
  machine: MachineId
  reason?: string
  mode: { ecm: boolean; bmm: boolean; mcm: boolean; den: boolean; rsel: boolean; csel: boolean }
  scrollX: number
  scrollY: number
  rasterHigh: boolean
  vicBank: number
  screenAddress: number
  bitmapAddress: number | null
  charsetAddress: number
  borderColor: number
  backgroundColor: number
  backgroundColors: number[]
  sprites: Array<{
    index: number
    x: number
    y: number
    color: number
    enabled: boolean
    expandX: boolean
    expandY: boolean
    priority: boolean
    multicolor: boolean
    pointer: number
  }>
  irq: { line: number; mask: number; status: number }
  raw: Record<string, number>
  warnings: string[]
}

export interface CollisionState {
  supported: boolean
  machine: MachineId
  reason?: string
  spriteSprite: { raw: number; matrix: boolean[][] }
  spriteBackground: { raw: number; matrix: boolean[][] }
  enabledSprites: number[]
}

const VIC_II_MACHINES: ReadonlySet<MachineId> = new Set(['c64', 'c128'])
/** KERNAL character ROM base address used by VIC-II data fetches. */
export const VIC_CHARACTER_ROM_BASE = 0xd000

/**
 * True when an absolute address lies in a VIC character-ROM window: VIC bank
 * base 0 (`$0000-$3fff`) or 2 (`$8000-$bfff`) with `(address & $3000) = $1000`,
 * i.e. `$1000-$1fff` or `$9000-$9fff`.
 */
export function isVicCharacterRomWindow(address: number): boolean {
  const bankBase = address & 0xc000
  return (bankBase === 0x0000 || bankBase === 0x8000) && (address & 0x3000) === 0x1000
}

/** Map a VIC character-ROM window address onto the KERNAL character ROM. */
export function vicCharacterRomAddress(address: number): number {
  return VIC_CHARACTER_ROM_BASE + (address & 0x0fff)
}
const SCREEN_RAM_SIZE = 0x400
const SPRITE_COUNT = 8
const DDR_OUTPUT_WARNING =
  'CIA2 port A bits 0-1 are not configured as outputs; the VIC bank may be wrong.'
const SCREEN_SHORT_WARNING =
  'Screen RAM is shorter than 1 KB; sprite pointer values may be incomplete.'

function unsupportedReason(machine: MachineId): string {
  return `VIC-II state is not available on ${machine}.`
}

function emptyMatrix(): boolean[][] {
  return Array.from({ length: SPRITE_COUNT }, () => new Array<boolean>(SPRITE_COUNT).fill(false))
}

function unsupportedVicState(machine: MachineId): VicState {
  return {
    supported: false,
    machine,
    reason: unsupportedReason(machine),
    mode: { ecm: false, bmm: false, mcm: false, den: false, rsel: false, csel: false },
    scrollX: 0,
    scrollY: 0,
    rasterHigh: false,
    vicBank: 0,
    screenAddress: 0,
    bitmapAddress: null,
    charsetAddress: 0,
    borderColor: 0,
    backgroundColor: 0,
    backgroundColors: [],
    sprites: [],
    irq: { line: 0, mask: 0, status: 0 },
    raw: {},
    warnings: []
  }
}

function unsupportedCollisionState(machine: MachineId): CollisionState {
  return {
    supported: false,
    machine,
    reason: unsupportedReason(machine),
    spriteSprite: { raw: 0, matrix: emptyMatrix() },
    spriteBackground: { raw: 0, matrix: emptyMatrix() },
    enabledSprites: []
  }
}

/** Read a register byte, treating a missing byte as zero. */
function byteAt(buffer: Buffer, offset: number): number {
  return buffer[offset] ?? 0
}

/**
 * Decode the VIC-II register block into absolute addresses and sprite state.
 * Only the C64 and C128 expose a VIC-II in this project; other machines return
 * an unsupported shape without touching the register buffers.
 */
export function decodeVicState(
  machine: MachineId,
  registers: Buffer,
  cia2: Buffer,
  cia2Ddr: Buffer,
  screenRam: Buffer,
  videoStandard: VideoStandard
): VicState {
  void videoStandard
  if (!VIC_II_MACHINES.has(machine)) return unsupportedVicState(machine)

  const dd00 = byteAt(cia2, 0)
  const dd02 = byteAt(cia2Ddr, 0)
  const d011 = byteAt(registers, 0x11)
  const d012 = byteAt(registers, 0x12)
  const d016 = byteAt(registers, 0x16)
  const d018 = byteAt(registers, 0x18)
  const d019 = byteAt(registers, 0x19)
  const d01a = byteAt(registers, 0x1a)
  const xMsb = byteAt(registers, 0x10)

  const warnings: string[] = []
  if ((dd02 & 3) !== 3) warnings.push(DDR_OUTPUT_WARNING)
  if (screenRam.length < SCREEN_RAM_SIZE) warnings.push(SCREEN_SHORT_WARNING)

  const vicBank = 3 - (dd00 & 3)
  const base = vicBank * 0x4000
  const bitmap = (d011 & 0x20) !== 0
  const screenAddress = base + ((d018 >> 4) & 15) * 0x400
  const bitmapAddress = bitmap ? base + ((d018 >> 3) & 1) * 0x2000 : null
  const charsetAddress = base + ((d018 >> 1) & 7) * 0x800

  const raw: Record<string, number> = { dd00, dd02 }
  for (let offset = 0; offset <= 0x2e; offset += 1) {
    raw[`d0${offset.toString(16).padStart(2, '0')}`] = byteAt(registers, offset)
  }

  const sprites = Array.from({ length: SPRITE_COUNT }, (_unused, index) => {
    const pointerValue = byteAt(screenRam, 0x3f8 + index)
    raw[`spritePointer${index}`] = pointerValue
    return {
      index,
      x: byteAt(registers, index * 2) | (((xMsb >> index) & 1) << 8),
      y: byteAt(registers, index * 2 + 1),
      color: byteAt(registers, 0x27 + index) & 15,
      enabled: (byteAt(registers, 0x15) & (1 << index)) !== 0,
      expandX: (byteAt(registers, 0x1d) & (1 << index)) !== 0,
      expandY: (byteAt(registers, 0x17) & (1 << index)) !== 0,
      priority: (byteAt(registers, 0x1b) & (1 << index)) !== 0,
      multicolor: (byteAt(registers, 0x1c) & (1 << index)) !== 0,
      pointer: screenAddress + 0x3f8 + index
    }
  })

  return {
    supported: true,
    machine,
    mode: {
      ecm: (d011 & 0x40) !== 0,
      bmm: bitmap,
      mcm: (d016 & 0x10) !== 0,
      den: (d011 & 0x10) !== 0,
      rsel: (d011 & 0x08) !== 0,
      csel: (d016 & 0x08) !== 0
    },
    scrollX: d016 & 7,
    scrollY: d011 & 7,
    rasterHigh: (d011 & 0x80) !== 0,
    vicBank,
    screenAddress,
    bitmapAddress,
    charsetAddress,
    borderColor: byteAt(registers, 0x20) & 15,
    backgroundColor: byteAt(registers, 0x21) & 15,
    backgroundColors: [0x21, 0x22, 0x23, 0x24].map((offset) => byteAt(registers, offset) & 15),
    sprites,
    irq: { line: d012, mask: d01a, status: d019 },
    raw,
    warnings
  }
}

/**
 * Decode the sprite collision registers. Sprite-sprite collisions are reported
 * as a symmetric 8x8 matrix with no self-collisions; sprite-background
 * collisions only use column zero because the background is a single source.
 */
export function decodeCollisionState(
  machine: MachineId,
  spriteSprite: number,
  spriteBackground: number,
  enabled: number
): CollisionState {
  if (!VIC_II_MACHINES.has(machine)) return unsupportedCollisionState(machine)

  const spriteSpriteRaw = spriteSprite & 0xff
  const spriteBackgroundRaw = spriteBackground & 0xff
  const spriteSpriteMatrix = emptyMatrix()
  for (let first = 0; first < SPRITE_COUNT; first += 1) {
    for (let second = first + 1; second < SPRITE_COUNT; second += 1) {
      if ((spriteSpriteRaw & (1 << first)) !== 0 && (spriteSpriteRaw & (1 << second)) !== 0) {
        spriteSpriteMatrix[first][second] = true
        spriteSpriteMatrix[second][first] = true
      }
    }
  }

  const spriteBackgroundMatrix = emptyMatrix()
  for (let sprite = 0; sprite < SPRITE_COUNT; sprite += 1) {
    spriteBackgroundMatrix[sprite][0] = (spriteBackgroundRaw & (1 << sprite)) !== 0
  }

  const enabledSprites: number[] = []
  for (let sprite = 0; sprite < SPRITE_COUNT; sprite += 1) {
    if ((enabled & 0xff & (1 << sprite)) !== 0) enabledSprites.push(sprite)
  }

  return {
    supported: true,
    machine,
    spriteSprite: { raw: spriteSpriteRaw, matrix: spriteSpriteMatrix },
    spriteBackground: { raw: spriteBackgroundRaw, matrix: spriteBackgroundMatrix },
    enabledSprites
  }
}
