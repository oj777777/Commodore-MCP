// SPDX-License-Identifier: GPL-3.0-or-later

/** One decoded 6502/6510 instruction: its address, raw bytes and text. */
export interface DisasmLine {
  addr: number
  bytes: number[]
  text: string
}

type Mode =
  | 'imp'
  | 'acc'
  | 'imm'
  | 'zp'
  | 'zpx'
  | 'zpy'
  | 'abs'
  | 'abx'
  | 'aby'
  | 'ind'
  | 'izx'
  | 'izy'
  | 'rel'

interface Operation {
  mnemonic: string
  mode: Mode
}

/** Instruction length in bytes, by addressing mode. */
const MODE_LENGTH: Record<Mode, number> = {
  imp: 1,
  acc: 1,
  imm: 2,
  zp: 2,
  zpx: 2,
  zpy: 2,
  abs: 3,
  abx: 3,
  aby: 3,
  ind: 3,
  izx: 2,
  izy: 2,
  rel: 2
}

/**
 * The full NMOS 6510 opcode matrix. `jam` marks an opcode that halts the CPU
 * and carries no operands; it is rendered as a one-byte `.byte` directive,
 * like any byte that has no defined instruction.
 *
 * Rows are the high nibble, columns the low nibble.
 */
// prettier-ignore
const SPECS: readonly string[] = [
  // 0x00
  'brk imp', 'ora izx', 'jam', 'slo izx', 'nop zp', 'ora zp', 'asl zp', 'slo zp',
  'php imp', 'ora imm', 'asl acc', 'anc imm', 'nop abs', 'ora abs', 'asl abs', 'slo abs',
  // 0x10
  'bpl rel', 'ora izy', 'jam', 'slo izy', 'nop zpx', 'ora zpx', 'asl zpx', 'slo zpx',
  'clc imp', 'ora aby', 'nop imp', 'slo aby', 'nop abx', 'ora abx', 'asl abx', 'slo abx',
  // 0x20
  'jsr abs', 'and izx', 'jam', 'rla izx', 'bit zp', 'and zp', 'rol zp', 'rla zp',
  'plp imp', 'and imm', 'rol acc', 'anc imm', 'bit abs', 'and abs', 'rol abs', 'rla abs',
  // 0x30
  'bmi rel', 'and izy', 'jam', 'rla izy', 'nop zpx', 'and zpx', 'rol zpx', 'rla zpx',
  'sec imp', 'and aby', 'nop imp', 'rla aby', 'nop abx', 'and abx', 'rol abx', 'rla abx',
  // 0x40
  'rti imp', 'eor izx', 'jam', 'sre izx', 'nop zp', 'eor zp', 'lsr zp', 'sre zp',
  'pha imp', 'eor imm', 'lsr acc', 'alr imm', 'jmp abs', 'eor abs', 'lsr abs', 'sre abs',
  // 0x50
  'bvc rel', 'eor izy', 'jam', 'sre izy', 'nop zpx', 'eor zpx', 'lsr zpx', 'sre zpx',
  'cli imp', 'eor aby', 'nop imp', 'sre aby', 'nop abx', 'eor abx', 'lsr abx', 'sre abx',
  // 0x60
  'rts imp', 'adc izx', 'jam', 'rra izx', 'nop zp', 'adc zp', 'ror zp', 'rra zp',
  'pla imp', 'adc imm', 'ror acc', 'arr imm', 'jmp ind', 'adc abs', 'ror abs', 'rra abs',
  // 0x70
  'bvs rel', 'adc izy', 'jam', 'rra izy', 'nop zpx', 'adc zpx', 'ror zpx', 'rra zpx',
  'sei imp', 'adc aby', 'nop imp', 'rra aby', 'nop abx', 'adc abx', 'ror abx', 'rra abx',
  // 0x80
  'nop imm', 'sta izx', 'nop imm', 'sax izx', 'sty zp', 'sta zp', 'stx zp', 'sax zp',
  'dey imp', 'nop imm', 'txa imp', 'xaa imm', 'sty abs', 'sta abs', 'stx abs', 'sax abs',
  // 0x90
  'bcc rel', 'sta izy', 'jam', 'ahx izy', 'sty zpx', 'sta zpx', 'stx zpy', 'sax zpy',
  'tya imp', 'sta aby', 'txs imp', 'tas aby', 'shy abx', 'sta abx', 'shx aby', 'ahx aby',
  // 0xa0
  'ldy imm', 'lda izx', 'ldx imm', 'lax izx', 'ldy zp', 'lda zp', 'ldx zp', 'lax zp',
  'tay imp', 'lda imm', 'tax imp', 'lxa imm', 'ldy abs', 'lda abs', 'ldx abs', 'lax abs',
  // 0xb0
  'bcs rel', 'lda izy', 'jam', 'lax izy', 'ldy zpx', 'lda zpx', 'ldx zpy', 'lax zpy',
  'clv imp', 'lda aby', 'tsx imp', 'las aby', 'ldy abx', 'lda abx', 'ldx aby', 'lax aby',
  // 0xc0
  'cpy imm', 'cmp izx', 'nop imm', 'dcp izx', 'cpy zp', 'cmp zp', 'dec zp', 'dcp zp',
  'iny imp', 'cmp imm', 'dex imp', 'sbx imm', 'cpy abs', 'cmp abs', 'dec abs', 'dcp abs',
  // 0xd0
  'bne rel', 'cmp izy', 'jam', 'dcp izy', 'nop zpx', 'cmp zpx', 'dec zpx', 'dcp zpx',
  'cld imp', 'cmp aby', 'nop imp', 'dcp aby', 'nop abx', 'cmp abx', 'dec abx', 'dcp abx',
  // 0xe0
  'cpx imm', 'sbc izx', 'nop imm', 'isc izx', 'cpx zp', 'sbc zp', 'inc zp', 'isc zp',
  'inx imp', 'sbc imm', 'nop imp', 'usbc imm', 'cpx abs', 'sbc abs', 'inc abs', 'isc abs',
  // 0xf0
  'beq rel', 'sbc izy', 'jam', 'isc izy', 'nop zpx', 'sbc zpx', 'inc zpx', 'isc zpx',
  'sed imp', 'sbc aby', 'nop imp', 'isc aby', 'nop abx', 'sbc abx', 'inc abx', 'isc abx'
]

function parseSpecs(): Array<Operation | null> {
  return SPECS.map((spec) => {
    if (spec === 'jam') return null
    const [mnemonic, rawMode] = spec.split(' ')
    if (!(rawMode in MODE_LENGTH)) {
      throw new Error(`Unknown addressing mode in disassembler table: ${spec}`)
    }
    return { mnemonic, mode: rawMode as Mode }
  })
}

const OPERATIONS = parseSpecs()

function hex(value: number, width: number): string {
  return value.toString(16).padStart(width, '0')
}

function formatOperand(operation: Operation, bytes: number[], addr: number): string {
  const operand = (bytes[1] ?? 0) | ((bytes[2] ?? 0) << 8)
  switch (operation.mode) {
    case 'imp':
      return operation.mnemonic
    case 'acc':
      return `${operation.mnemonic} a`
    case 'imm':
      return `${operation.mnemonic} #$${hex(bytes[1] ?? 0, 2)}`
    case 'zp':
      return `${operation.mnemonic} $${hex(bytes[1] ?? 0, 2)}`
    case 'zpx':
      return `${operation.mnemonic} $${hex(bytes[1] ?? 0, 2)},x`
    case 'zpy':
      return `${operation.mnemonic} $${hex(bytes[1] ?? 0, 2)},y`
    case 'abs':
      return `${operation.mnemonic} $${hex(operand, 4)}`
    case 'abx':
      return `${operation.mnemonic} $${hex(operand, 4)},x`
    case 'aby':
      return `${operation.mnemonic} $${hex(operand, 4)},y`
    case 'ind':
      return `${operation.mnemonic} ($${hex(operand, 4)})`
    case 'izx':
      return `${operation.mnemonic} ($${hex(bytes[1] ?? 0, 2)},x)`
    case 'izy':
      return `${operation.mnemonic} ($${hex(bytes[1] ?? 0, 2)}),y`
    case 'rel': {
      const offset = (bytes[1] ?? 0) < 0x80 ? (bytes[1] ?? 0) : (bytes[1] ?? 0) - 0x100
      const target = (addr + 2 + offset) & 0xffff
      return `${operation.mnemonic} $${hex(target, 4)}`
    }
  }
}

/**
 * Decode at most `max` instructions starting at `startAddr`.
 *
 * Pure: the only inputs are the byte buffer, the address and the line cap. It
 * never reads past the end of `bytes`; a final truncated instruction is
 * rendered as one `.byte $xx` per remaining byte. Undefined and JAM opcodes
 * consume exactly one byte so decoding resynchronises on the next byte.
 */
export function disassemble(bytes: Uint8Array, startAddr: number, max = 32): DisasmLine[] {
  const lines: DisasmLine[] = []
  const limit = Number.isFinite(max) ? Math.max(0, Math.floor(max)) : 0
  if (limit === 0) return lines

  let index = 0
  let addr = ((Math.floor(startAddr) % 0x10000) + 0x10000) % 0x10000

  while (index < bytes.length && lines.length < limit) {
    const opcode = bytes[index]
    const operation = OPERATIONS[opcode]

    if (!operation) {
      lines.push({
        addr,
        bytes: [opcode],
        text: `.byte $${hex(opcode, 2)}`
      })
      index += 1
      addr = (addr + 1) & 0xffff
      continue
    }

    const length = MODE_LENGTH[operation.mode]
    if (index + length > bytes.length) {
      // Truncated tail: emit one directive per available byte so the caller
      // can still see every byte without reading beyond the buffer.
      while (index < bytes.length && lines.length < limit) {
        const byte = bytes[index]
        lines.push({ addr, bytes: [byte], text: `.byte $${hex(byte, 2)}` })
        index += 1
        addr = (addr + 1) & 0xffff
      }
      break
    }

    const instructionBytes = Array.from(bytes.subarray(index, index + length))
    lines.push({
      addr,
      bytes: instructionBytes,
      text: formatOperand(operation, instructionBytes, addr)
    })
    index += length
    addr = (addr + length) & 0xffff
  }

  return lines
}
