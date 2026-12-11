// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { EventEmitter } from 'node:events'
import { connect as netConnect, type Socket } from 'node:net'
import { PNG } from 'pngjs'
import {
  CMD,
  ERR_CODES,
  EVT,
  FrameParser,
  decodeResponse,
  encodeRequest,
  type DecodedResponse
} from './binaryMonitor'
import { asciiToPetscii } from './asciiPetscii'

export interface ViceClientOptions {
  host: string
  port: number
  retry?: { attempts: number; delayMs: number }
  timeoutMs?: number
}

export interface ViceInfo {
  version: [number, number, number, number]
  revision: string
}

export type ViceRegisterMap = Record<string, number>

export interface ViceDisplay {
  width: number
  height: number
  pixels: Buffer
  palette: [number, number, number][]
}

/** A memory bank VICE reports for the running machine (0x82). */
export interface ViceBank {
  id: number
  name: string
}

export interface StoppedEvent {
  registers: ViceRegisterMap
}

export interface ResumedEvent {
  pc: number
}

export interface BreakpointHitEvent {
  checkpoint: number
  pc: number
}

export interface DisconnectedEvent {
  reason: string
}

interface PendingRequest {
  resolve: (response: DecodedResponse) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

const EVENT_REQUEST_ID = 0xffffffff
const DEFAULT_TIMEOUT_MS = 5000
const DEFAULT_RETRY_DELAY_MS = 250
const DISPLAY_INFO_LENGTH = 13
const DISPLAY_HEADER_SIZE = 4 + DISPLAY_INFO_LENGTH + 4

/**
 * Names VICE uses for the C64 register IDs. These are only a fallback for a
 * stopped/register event that arrives before `getRegisters()` has fetched the
 * authoritative 0x83 name table, whose IDs the manual explicitly says must not
 * be assumed stable.
 */
const FALLBACK_REGISTER_NAMES: Record<number, string> = {
  0x00: 'A',
  0x01: 'X',
  0x02: 'Y',
  0x03: 'PC',
  0x04: 'SP',
  0x05: 'FL',
  0x35: 'LIN',
  0x36: 'CYC',
  0x37: '00',
  0x38: '01'
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function isValidAddress(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= 0xffff
}

function errorMessage(code: number): string {
  return ERR_CODES[code] ?? `unknown error 0x${code.toString(16).padStart(2, '0')}`
}

function commandLabel(command: number): string {
  return `0x${command.toString(16).padStart(2, '0')}`
}

/**
 * Thin client for VICE's binary monitor: one TCP socket, request/response
 * matching by request id, and async monitor events demuxed separately.
 *
 * All multibyte fields are little-endian. Requests stop the emulator (monitor
 * semantics); ENTER/EXIT resumes it. A stop emits a 0x31 register event
 * followed by a 0x62 stopped event — see `handleEvent`.
 */
export class ViceClient extends EventEmitter {
  private readonly socket: Socket
  private readonly timeoutMs: number
  private readonly parser = new FrameParser()
  private readonly pending = new Map<number, PendingRequest>()
  private readonly registerNames = new Map<number, string>()
  private nextRequestId = 1
  private disconnectedReason: string | undefined
  private eventRegisters: ViceRegisterMap | undefined
  private lastRegisters: ViceRegisterMap | undefined
  private pendingCheckpoint: number | undefined
  private banks: ViceBank[] | undefined

  private constructor(socket: Socket, timeoutMs: number) {
    super()
    this.socket = socket
    this.timeoutMs = timeoutMs

    socket.setNoDelay(true)
    socket.on('data', this.handleData)
    socket.once('error', (error: Error) => {
      this.shutdown(`connection error: ${error.message}`)
    })
    socket.once('close', () => {
      this.shutdown('connection closed')
    })
  }

  /**
   * Connect to a running VICE binary monitor, retrying with a fixed delay
   * between attempts. VICE may take a moment to create its listener after the
   * process starts, so callers normally pass a retry budget.
   */
  static async connect(options: ViceClientOptions): Promise<ViceClient> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const attempts = Math.max(1, options.retry?.attempts ?? 1)
    const delayMs = Math.max(0, options.retry?.delayMs ?? DEFAULT_RETRY_DELAY_MS)
    let lastError: Error | undefined

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        return new ViceClient(await openSocket(options.host, options.port, timeoutMs), timeoutMs)
      } catch (error) {
        lastError = error as Error
        if (attempt < attempts) await delay(delayMs)
      }
    }

    const detail = lastError ? ` Last error: ${lastError.message}` : ''
    throw new Error(
      `Could not connect to VICE's binary monitor at ${options.host}:${options.port} ` +
        `after ${attempts} attempt(s). Make sure VICE is running with -binarymonitor ` +
        `and that the port is correct.${detail}`
    )
  }

  /** Round-trip a ping. Useful as a readiness check after connecting. */
  async ping(): Promise<void> {
    const response = await this.request(CMD.PING)
    this.ensureOk(response, CMD.PING)
  }

  /**
   * Read VICE's version. The wire format is a length-prefixed major/minor/
   * patch/build byte array plus a length-prefixed little-endian SVN revision;
   * the revision is returned as a decimal string, "0" for release builds.
   */
  async getViceInfo(): Promise<ViceInfo> {
    const response = await this.request(CMD.VICE_INFO)
    this.ensureOk(response, CMD.VICE_INFO)

    const body = response.body
    if (body.length < 1) throw new Error('VICE returned an empty version response.')

    let offset = 0
    const mainLength = body[offset]
    offset += 1
    if (offset + mainLength > body.length) {
      throw new Error('VICE returned a truncated version response.')
    }
    const main = body.subarray(offset, offset + mainLength)
    offset += mainLength

    const version: [number, number, number, number] = [
      main[0] ?? 0,
      main[1] ?? 0,
      main[2] ?? 0,
      main[3] ?? 0
    ]

    let revision = '0'
    if (offset < body.length) {
      const revisionLength = body[offset]
      offset += 1
      const revisionBytes = body.subarray(offset, offset + revisionLength)
      let value = 0
      for (let i = 0; i < revisionBytes.length && i < 4; i += 1) {
        value |= revisionBytes[i] << (8 * i)
      }
      revision = String(value >>> 0)
    }

    return { version, revision }
  }

  /**
   * List the memory banks VICE exposes for the running machine. The C64
   * reports `default`, `cpu`, `ram`, `rom`, `io` and `cart`; IDs are not
   * guaranteed stable across machines, so callers resolve them by name.
   */
  async banksAvailable(): Promise<ViceBank[]> {
    if (this.banks) return this.banks

    const response = await this.request(CMD.BANKS_AVAILABLE)
    this.ensureOk(response, CMD.BANKS_AVAILABLE)

    const body = response.body
    if (body.length < 2) throw new Error('VICE returned an empty bank list.')

    const count = body.readUInt16LE(0)
    const banks: ViceBank[] = []
    let offset = 2
    for (let index = 0; index < count; index += 1) {
      if (offset + 4 > body.length) break
      const itemSize = body[offset]
      const id = body.readUInt16LE(offset + 1)
      const nameLength = body[offset + 3]
      const nameStart = offset + 4
      if (nameStart + nameLength > body.length) break
      banks.push({ id, name: body.subarray(nameStart, nameStart + nameLength).toString('ascii') })
      offset += 1 + itemSize
    }

    this.banks = banks
    return banks
  }

  /** Read live I/O registers through the machine's `io` memory bank. */
  async memGetIo(start: number, end: number): Promise<Buffer> {
    const io = (await this.banksAvailable()).find((bank) => bank.name === 'io')
    if (!io) {
      throw new Error(
        'This VICE machine does not expose an "io" memory bank, so hardware registers cannot be read.'
      )
    }
    return this.memGet(start, end, io.id)
  }

  /**
   * Read an inclusive memory range from main memory.
   *
   * `bank` is a bank ID from `banksAvailable()`. Bank 0 is the default RAM view,
   * while the `io` bank exposes live hardware registers (for example $d020 is
   * the VIC-II border colour rather than the RAM byte underneath it).
   */
  async memGet(start: number, end: number, bank = 0): Promise<Buffer> {
    if (!isValidAddress(start) || !isValidAddress(end) || end < start) {
      throw new Error(
        `Invalid memory range 0x${start.toString(16)}-0x${end.toString(16)}; ` +
          'use addresses 0x0000-0xffff with start <= end.'
      )
    }
    if (!Number.isInteger(bank) || bank < 0 || bank > 0xffff) {
      throw new Error(`Invalid memory bank ${bank}; use an ID from banksAvailable().`)
    }

    const body = Buffer.alloc(8)
    body.writeUInt16LE(start, 1)
    body.writeUInt16LE(end, 3)
    body.writeUInt16LE(bank, 6)
    // byte 0 = side effects off, byte 5 = main memory.

    const response = await this.request(CMD.MEM_GET, body)
    this.ensureOk(response, CMD.MEM_GET)

    if (response.body.length < 2) {
      throw new Error('VICE returned a truncated memory response.')
    }

    const data = response.body.subarray(2)
    const declared = response.body.readUInt16LE(0)
    const expected = end - start + 1
    // The protocol uses 0 to mean a full 64 KiB range.
    const length = declared === 0 && expected === 0x10000 ? 0x10000 : declared

    if (length > data.length) {
      throw new Error(
        `VICE returned ${data.length} memory bytes but the response announced ${length}.`
      )
    }

    return Buffer.from(data.subarray(0, length))
  }

  /** Write a byte sequence to main memory, bank 0. */
  async memSet(start: number, bytes: Buffer): Promise<void> {
    if (!isValidAddress(start)) {
      throw new Error(`Invalid start address 0x${start.toString(16)}; use 0x0000-0xffff.`)
    }
    if (bytes.length === 0) {
      throw new Error('memSet needs at least one byte to write.')
    }
    const end = start + bytes.length - 1
    if (end > 0xffff) {
      throw new Error(
        `Writing ${bytes.length} bytes at 0x${start.toString(16)} runs past 0xffff; ` +
          'split the write into smaller ranges.'
      )
    }

    const body = Buffer.alloc(8 + bytes.length)
    body.writeUInt16LE(start, 1)
    body.writeUInt16LE(end, 3)
    bytes.copy(body, 8)

    const response = await this.request(CMD.MEM_SET, body)
    this.ensureOk(response, CMD.MEM_SET)
  }

  /**
   * Create a checkpoint. ST=1 (stop when hit), EN=1 (enabled), OP selects exec
   * (4), load (1) or store (2), TM=0 (permanent).
   */
  private async setCheckpoint(
    start: number,
    end: number,
    operation: number,
    label: string
  ): Promise<number> {
    if (!isValidAddress(start) || !isValidAddress(end) || end < start) {
      throw new Error(
        `Invalid ${label} range 0x${start.toString(16)}-0x${end.toString(16)}; ` +
          'use addresses 0x0000-0xffff with start <= end.'
      )
    }

    const body = Buffer.from([
      start & 0xff,
      (start >> 8) & 0xff,
      end & 0xff,
      (end >> 8) & 0xff,
      0x01,
      0x01,
      operation & 0xff,
      0x00
    ])

    const response = await this.request(CMD.CHECKPOINT_SET, body)
    this.ensureOk(response, CMD.CHECKPOINT_SET)
    if (response.body.length < 4) {
      throw new Error('VICE returned a truncated checkpoint response.')
    }
    return response.body.readUInt32LE(0)
  }

  /** Set an execution breakpoint on an inclusive address range. */
  async setExecBreakpoint(start: number, end: number): Promise<number> {
    return this.setCheckpoint(start, end, 0x04, 'breakpoint')
  }

  /**
   * Set a load or store watchpoint on an inclusive address range and return
   * its checkpoint number. VICE's checkpoint OP byte is 1 for a load and 2 for
   * a store; see the real-VICE integration test for the observed semantics.
   */
  async setWatchpoint(start: number, end: number, kind: 'read' | 'write'): Promise<number> {
    const operation = kind === 'read' ? 0x01 : 0x02
    return this.setCheckpoint(start, end, operation, 'watchpoint')
  }

  /** Delete a checkpoint by its number. */
  async deleteCheckpoint(checkpoint: number): Promise<void> {
    if (!Number.isInteger(checkpoint) || checkpoint < 0 || checkpoint > 0xffffffff) {
      throw new Error(`Invalid checkpoint number ${checkpoint}.`)
    }

    const body = Buffer.alloc(4)
    body.writeUInt32LE(checkpoint >>> 0)

    const response = await this.request(CMD.CHECKPOINT_DELETE, body)
    this.ensureOk(response, CMD.CHECKPOINT_DELETE)
  }

  /**
   * Read all CPU registers. The 0x83 "registers available" response supplies
   * the ID-to-name mapping; the 0x31 response supplies the values.
   */
  async getRegisters(): Promise<ViceRegisterMap> {
    if (this.registerNames.size === 0) {
      const available = await this.request(CMD.REGISTERS_AVAILABLE, Buffer.from([0]))
      this.ensureOk(available, CMD.REGISTERS_AVAILABLE)
      this.readRegisterNames(available.body)
    }

    const response = await this.request(CMD.REGISTERS_GET, Buffer.from([0]))
    this.ensureOk(response, CMD.REGISTERS_GET)
    const registers = this.decodeRegisters(response.body)
    this.lastRegisters = registers
    return registers
  }

  /**
   * Capture the current screen as indexed pixels plus the active palette.
   * The returned buffer is cropped to the inner screen (320x200 on a C64).
   */
  async getDisplay(): Promise<ViceDisplay> {
    const displayResponse = await this.request(
      CMD.DISPLAY_GET,
      Buffer.from([0x01, 0x00]) // use VIC-II; indexed 8-bit
    )
    this.ensureOk(displayResponse, CMD.DISPLAY_GET)

    const paletteResponse = await this.request(CMD.PALETTE_GET, Buffer.from([0x01]))
    this.ensureOk(paletteResponse, CMD.PALETTE_GET)

    return {
      ...this.decodeDisplay(displayResponse.body),
      palette: this.decodePalette(paletteResponse.body)
    }
  }

  /** Type text into the emulated keyboard buffer, converted to PETSCII. */
  async keyboardFeed(text: string): Promise<void> {
    const petscii = asciiToPetscii(text)
    if (petscii.length > 255) {
      throw new Error(
        `Keyboard text is ${petscii.length} PETSCII bytes; VICE accepts at most 255 per feed.`
      )
    }

    const body = Buffer.concat([Buffer.from([petscii.length]), petscii])
    const response = await this.request(CMD.KEYBOARD_FEED, body)
    this.ensureOk(response, CMD.KEYBOARD_FEED)
  }

  /**
   * Execute a fixed number of instructions without setting a breakpoint.
   *
   * The 0x71 body is `SO` (one byte: step over subroutines) followed by `IC`,
   * the little-endian 16-bit instruction count.
   */
  async advanceInstructions(count: number, options: { stepOver?: boolean } = {}): Promise<void> {
    if (!Number.isInteger(count) || count < 0 || count > 0xffff) {
      throw new Error(
        `Instruction count must be an integer between 0 and 65535; received ${count}.`
      )
    }

    const body = Buffer.alloc(3)
    body[0] = options.stepOver ? 1 : 0
    body.writeUInt16LE(count, 1)

    const response = await this.request(CMD.ADVANCE_INSTRUCTIONS, body)
    this.ensureOk(response, CMD.ADVANCE_INSTRUCTIONS)
  }

  /**
   * Execute until the current subroutine returns (VICE 0x73).
   *
   * NOT used by the UI: on VICE 3.9 `mon_instruction_return()` raises
   * `wait_for_return_level` to 2 for a JSR, so a single RTS only decrements it
   * to 1 and the temporary trap never fires. The monitor answers 0x73
   * immediately and the caller then halts the CPU at an arbitrary point. The
   * debugger uses `advanceInstructions(1, { stepOver: true })` instead.
   */
  async executeUntilReturn(): Promise<void> {
    const response = await this.request(CMD.EXECUTE_UNTIL_RETURN)
    this.ensureOk(response, CMD.EXECUTE_UNTIL_RETURN)
  }

  /**
   * Leave the monitor (EXIT resumes execution) and close the client socket.
   */
  async quit(): Promise<void> {
    if (this.disconnectedReason !== undefined) return

    try {
      const response = await this.request(CMD.EXIT)
      this.ensureOk(response, CMD.EXIT)
    } finally {
      this.shutdown('client quit')
      if (!this.socket.destroyed) this.socket.destroy()
    }
  }

  /**
   * Resume execution by sending EXIT (0xaa) and keep the monitor socket open.
   * VICE answers with a 0x63 "resumed" event carrying the program counter.
   * This is the normal continue command; `quit()` is the same EXIT followed by
   * closing the socket.
   */
  async run(): Promise<void> {
    const response = await this.request(CMD.EXIT)
    this.ensureOk(response, CMD.EXIT)
  }

  private request(command: number, body: Buffer = Buffer.alloc(0)): Promise<DecodedResponse> {
    if (this.disconnectedReason !== undefined) {
      return Promise.reject(
        new Error(
          `VICE monitor is disconnected (${this.disconnectedReason}). ` +
            'Start the emulator again and reconnect.'
        )
      )
    }

    const requestId = this.nextRequestId
    this.nextRequestId = requestId >= 0xfffffffe ? 1 : requestId + 1

    return new Promise<DecodedResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId)
        reject(
          new Error(
            `VICE monitor request timed out after ${this.timeoutMs} ms ` +
              `(command ${commandLabel(command)}). The emulator may be busy or not responding.`
          )
        )
      }, this.timeoutMs)

      this.pending.set(requestId, { resolve, reject, timer })

      try {
        this.socket.write(encodeRequest(command, requestId, body))
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(requestId)
        reject(
          new Error(
            `Could not send VICE monitor command ${commandLabel(command)}: ` +
              `${(error as Error).message}`
          )
        )
      }
    })
  }

  private ensureOk(response: DecodedResponse, command: number): void {
    if (response.errorCode === 0) return
    throw new Error(
      `VICE rejected command ${commandLabel(command)}: ` +
        `${errorMessage(response.errorCode)} (code 0x${response.errorCode
          .toString(16)
          .padStart(2, '0')}).`
    )
  }

  private readonly handleData = (chunk: Buffer): void => {
    for (const frame of this.parser.push(chunk)) {
      let decoded: DecodedResponse
      try {
        decoded = decodeResponse(frame)
      } catch {
        // The parser only returns frames with a valid header, so this is
        // defensive against a future protocol mismatch.
        continue
      }

      if (decoded.requestId === EVENT_REQUEST_ID) {
        this.handleEvent(decoded)
      } else {
        this.handleResponse(decoded)
      }
    }
  }

  private handleResponse(response: DecodedResponse): void {
    const pending = this.pending.get(response.requestId)
    if (!pending) return

    clearTimeout(pending.timer)
    this.pending.delete(response.requestId)
    pending.resolve(response)
  }

  private handleEvent(event: DecodedResponse): void {
    switch (event.type) {
      case CMD.REGISTERS_GET:
        // VICE emits a register snapshot immediately before the stopped event.
        this.eventRegisters = this.decodeRegisters(event.body)
        break

      case EVT.STOPPED: {
        const pc = event.body.length >= 2 ? event.body.readUInt16LE(0) : 0
        this.emitStopped(pc)
        break
      }

      case EVT.RESUMED: {
        const pc = event.body.length >= 2 ? event.body.readUInt16LE(0) : 0
        this.emit('resumed', { pc })
        break
      }

      case CMD.CHECKPOINT_GET:
        // A hit event carries the checkpoint number and hit flag.
        if (event.body.length >= 5 && event.body[4] !== 0) {
          this.pendingCheckpoint = event.body.readUInt32LE(0)
        }
        break
    }
  }

  private emitStopped(pc: number): void {
    const emit = (): void => {
      const registers = this.eventRegisters ?? this.lastRegisters ?? {}
      this.eventRegisters = undefined
      this.lastRegisters = registers
      this.emit('stopped', { registers } satisfies StoppedEvent)

      if (this.pendingCheckpoint !== undefined) {
        const checkpoint = this.pendingCheckpoint
        this.pendingCheckpoint = undefined
        this.emit('breakpointHit', { checkpoint, pc } satisfies BreakpointHitEvent)
      }
    }

    // Normal VICE order is 0x31 then 0x62. If a stop event arrives first, give
    // a register frame in the same chunk a chance to attach before emitting.
    if (this.eventRegisters !== undefined) {
      emit()
    } else {
      setImmediate(emit)
    }
  }

  private readRegisterNames(body: Buffer): void {
    if (body.length < 2) return

    const count = body.readUInt16LE(0)
    let offset = 2

    for (let index = 0; index < count; index += 1) {
      if (offset + 3 > body.length) break
      const itemSize = body[offset]
      const id = body[offset + 1]
      const nameLength = body[offset + 3]
      const nameStart = offset + 4
      if (nameStart + nameLength > body.length) break

      this.registerNames.set(id, body.subarray(nameStart, nameStart + nameLength).toString('ascii'))
      offset += 1 + itemSize
    }
  }

  private decodeRegisters(body: Buffer): ViceRegisterMap {
    if (body.length < 2) return {}

    const count = body.readUInt16LE(0)
    const registers: ViceRegisterMap = {}
    let offset = 2

    for (let index = 0; index < count; index += 1) {
      if (offset + 2 > body.length) break
      const itemSize = body[offset]
      const id = body[offset + 1]
      const valueLength = itemSize - 1
      if (valueLength < 0 || offset + 2 + valueLength > body.length) break

      let value = 0
      for (let byte = 0; byte < valueLength && byte < 4; byte += 1) {
        value |= body[offset + 2 + byte] << (8 * byte)
      }

      const name = this.registerNames.get(id) ?? FALLBACK_REGISTER_NAMES[id] ?? `R${id}`
      registers[name] = value >>> 0
      offset += 1 + itemSize
    }

    return registers
  }

  private decodeDisplay(body: Buffer): Omit<ViceDisplay, 'palette'> {
    if (body.length < DISPLAY_HEADER_SIZE) {
      throw new Error('VICE returned a truncated display response.')
    }

    const infoLength = body.readUInt32LE(0)
    if (infoLength !== DISPLAY_INFO_LENGTH) {
      throw new Error(
        `Unsupported VICE display layout: expected ${DISPLAY_INFO_LENGTH} info bytes, ` +
          `got ${infoLength}.`
      )
    }

    const debugWidth = body.readUInt16LE(4)
    const debugHeight = body.readUInt16LE(6)
    const offsetX = body.readUInt16LE(8)
    const offsetY = body.readUInt16LE(10)
    const innerWidth = body.readUInt16LE(12)
    const innerHeight = body.readUInt16LE(14)
    const bitsPerPixel = body[16]
    const bufferLength = body.readUInt32LE(17)

    if (bitsPerPixel !== 8) {
      throw new Error(
        `Unsupported VICE display depth ${bitsPerPixel} bits per pixel; expected indexed 8-bit.`
      )
    }

    const frameBytes = debugWidth * debugHeight
    if (bufferLength < frameBytes) {
      throw new Error(
        `VICE display buffer is ${bufferLength} bytes; expected at least ${frameBytes}.`
      )
    }

    // VICE 3.9 under-reports the response length by the 4-byte buffer-length
    // field, so the final bytes of the buffer can be absent. Pad them with
    // black rather than failing a screenshot.
    let indexed = body.subarray(DISPLAY_HEADER_SIZE)
    if (indexed.length < bufferLength) {
      const padded = Buffer.alloc(bufferLength)
      indexed.copy(padded)
      indexed = padded
    }

    const width = innerWidth > 0 ? innerWidth : debugWidth
    const height = innerHeight > 0 ? innerHeight : debugHeight
    const pixels = Buffer.alloc(width * height)

    if (indexed.length >= frameBytes) {
      for (let y = 0; y < height; y += 1) {
        const sourceY = offsetY + y
        if (sourceY >= debugHeight) break
        const sourceStart = sourceY * debugWidth + offsetX
        if (sourceStart + width > frameBytes) break
        indexed.copy(pixels, y * width, sourceStart, sourceStart + width)
      }
    }

    return { width, height, pixels }
  }

  private decodePalette(body: Buffer): [number, number, number][] {
    if (body.length < 2) {
      throw new Error('VICE returned an empty palette response.')
    }

    const count = body.readUInt16LE(0)
    const palette: [number, number, number][] = []
    let offset = 2

    for (let index = 0; index < count; index += 1) {
      if (offset + 1 > body.length) break
      const itemSize = body[offset]
      if (itemSize < 3 || offset + 1 + itemSize > body.length) break
      palette.push([body[offset + 1], body[offset + 2], body[offset + 3]])
      offset += 1 + itemSize
    }

    if (palette.length === 0) {
      throw new Error('VICE returned a palette with no colours.')
    }

    return palette
  }

  private shutdown(reason: string): void {
    if (this.disconnectedReason !== undefined) return
    this.disconnectedReason = reason

    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(
        new Error(`VICE monitor disconnected before the request completed (${reason}).`)
      )
    }
    this.pending.clear()

    this.emit('disconnected', { reason } satisfies DisconnectedEvent)
  }
}

function openSocket(host: string, port: number, timeoutMs: number): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    const socket = netConnect({ host, port })

    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error(`Timed out after ${timeoutMs} ms connecting to ${host}:${port}.`))
    }, timeoutMs)

    const onConnect = (): void => {
      clearTimeout(timer)
      socket.off('error', onError)
      resolve(socket)
    }
    const onError = (error: Error): void => {
      clearTimeout(timer)
      socket.destroy()
      reject(error)
    }

    socket.once('connect', onConnect)
    socket.once('error', onError)
  })
}

/**
 * Convert indexed pixels plus an RGB palette into an RGBA PNG using pngjs.
 * Unknown palette indices are rendered black rather than throwing, because a
 * real screen can briefly reference a colour outside the active palette.
 */
export function encodePng(
  width: number,
  height: number,
  pixels: Buffer,
  palette: [number, number, number][]
): Buffer {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error(`Invalid PNG size ${width}x${height}; width and height must be positive.`)
  }
  if (pixels.length < width * height) {
    throw new Error(
      `PNG pixel buffer is ${pixels.length} bytes; expected at least ${width * height}.`
    )
  }

  const data = Buffer.alloc(width * height * 4)
  for (let index = 0; index < width * height; index += 1) {
    const rgb = palette[pixels[index]] ?? [0, 0, 0]
    data[index * 4] = rgb[0]
    data[index * 4 + 1] = rgb[1]
    data[index * 4 + 2] = rgb[2]
    data[index * 4 + 3] = 0xff
  }

  const png = new PNG({ width, height })
  png.data = data
  return PNG.sync.write(png)
}
