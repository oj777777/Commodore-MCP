// SPDX-License-Identifier: GPL-3.0-or-later
import type { MachineId } from '../../shared/types'

/** Planned matrix key actions; no verified VICE 3.9 backend exists yet. */
export const KEYBOARD_MATRIX_ACTIONS = ['down', 'up', 'tap', 'release'] as const
export const KEYBOARD_MATRIX_KEYMAPS = ['c64', 'c128'] as const
export const KEYBOARD_MATRIX_TARGETS = ['primary', 'isolated'] as const
export const MIN_KEYBOARD_MATRIX_FRAMES = 1
export const MAX_KEYBOARD_MATRIX_FRAMES = 600
export const MAX_KEYBOARD_MATRIX_KEYS = 64
export const MAX_KEYBOARD_MATRIX_KEY_LENGTH = 32
export const KEYBOARD_MATRIX_SPIKE_PATH = 'docs/spikes/keyboard-matrix-vice39.md'

export type KeyboardMatrixAction = (typeof KEYBOARD_MATRIX_ACTIONS)[number]
export type KeyboardMatrixKeymap = (typeof KEYBOARD_MATRIX_KEYMAPS)[number]
export type KeyboardMatrixTarget = (typeof KEYBOARD_MATRIX_TARGETS)[number]

/** The planned request shape kept compatible with later registry/gameplay wiring. */
export interface KeyboardMatrixRequest {
  action: KeyboardMatrixAction
  keys: string[]
  frames?: number
  keymap?: KeyboardMatrixKeymap
  target?: KeyboardMatrixTarget
  resume?: boolean
}

/** Honest capability result when no verified VICE matrix backend exists. */
export interface KeyboardMatrixUnsupportedResult {
  supported: false
  machine: MachineId
  reason: string
}

export function keyboardMatrixUnsupportedReason(machine: MachineId): string {
  return (
    `Keyboard matrix input is unavailable on ${machine}: VICE 3.9 provides no verified ` +
    'public matrix injection for CIA1 keyboard rows and columns ($dc00/$dc01); ' +
    'KEYBOARD_FEED only fills the KERNAL keyboard buffer after the program IRQ scanner ' +
    'consumes it, and JOYPORT_SET device 37 corrupts shared CIA lines instead of ' +
    'emulating keys. No fake backend or joyport keyboard mapping is used. Use type_text ' +
    'for BASIC/editor/KERNAL input or joystick_input for joystick-port programs; see ' +
    `${KEYBOARD_MATRIX_SPIKE_PATH}.`
  )
}

/**
 * Detect the keyboard-matrix backend for a machine. The mandatory VICE 3.9
 * spike found no public path that drives the CIA1 matrix, so this always
 * reports supported:false rather than faking input. A future maintained
 * backend must replace this gate only after repeating the real-VICE probe.
 */
export function keyboardMatrixCapability(machine: MachineId): KeyboardMatrixUnsupportedResult {
  return {
    supported: false,
    machine,
    reason: keyboardMatrixUnsupportedReason(machine)
  }
}
