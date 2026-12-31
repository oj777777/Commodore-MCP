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
import { decodeSidModelResource, type SidModel } from './cpuFlags'

/** VICE resource names used to identify the active SID chip model. */
export const SID_MODEL_RESOURCE = 'SidModel'
export const SID_ENGINE_RESOURCE = 'SidEngine'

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
  /** Inner cropped width retained for legacy callers. */
  width: number
  height: number
  /** Inner cropped indexed pixels retained for legacy callers. */
  pixels: Buffer
  palette: [number, number, number][]
  /** Raw consumed DISPLAY_GET header dimensions and full debug buffer. */
  debugWidth: number
  debugHeight: number
  offsetX: number
  offsetY: number
  innerWidth: number
  innerHeight: number
  infoLength: number
  bitsPerPixel: number
  bufferLength: number
  debugPixels: Buffer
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

/** One checkpoint as reported by a VICE 0x11 checkpoint-info event. */
export interface CheckpointInfo {
  number: number
  hit: boolean
  start: number
  end: number
  stop: boolean
  enabled: boolean
  operation: number
  temporary: boolean
  hitCount: number
  ignoreCount: number
  hasCondition: boolean
  memspace: number
}

/** Options for VICE's 0x12 checkpoint command. */
export interface CheckpointOptions {
  start: number
  end: number
  operation: 0x01 | 0x02 | 0x04
  stop?: boolean
  enabled?: boolean
  temporary?: boolean
  memspace?: number
}

export interface ViceResource {
  type: 0 | 1
  value: string | number
}

export interface DisconnectedEvent {
  reason: string
}

interface PendingRequest {
  resolve: (response: DecodedResponse) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

interface CheckpointListState {
  requestFrames: CheckpointInfo[]
  eventFrames: CheckpointInfo[]
}

const EVENT_REQUEST_ID = 0xffffffff
/** Commands the shared binary-monitor table does not need elsewhere. */
const CMD_JOYPORT_SET = 0xa2
const CMD_RESET = 0xcc
const RESOURCE_TYPE_STRING = 0
const RESOURCE_TYPE_INT = 1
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

/** Decode the 23-byte checkpoint-info body carried by 0x11 events. */
function decodeCheckpointInfo(body: Buffer): CheckpointInfo {
  return {
    number: body.readUInt32LE(0),
    hit: body[4] !== 0,
    start: body.readUInt16LE(5),
    end: body.readUInt16LE(7),
    stop: body[9] !== 0,
    enabled: body[10] !== 0,
    operation: body[11],
    temporary: body[12] !== 0,
    hitCount: body.readUInt32LE(13),
    ignoreCount: body.readUInt32LE(17),
    hasCondition: body[21] !== 0,
    memspace: body[22]
  }
}

/**
 * De-duplicate checkpoint-info frames by checkpoint number. VICE can repeat a
 * checkpoint across list frames (and a stray event can repeat one too), so the
 * final 0x14 count must be applied after this pass.
 */
function uniqueCheckpoints(items: readonly CheckpointInfo[]): CheckpointInfo[] {
  const seen = new Set<number>()
  const unique: CheckpointInfo[] = []
  for (const item of items) {
    if (seen.has(item.number)) continue
    seen.add(item.number)
    unique.push(item)
  }
  return unique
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
  private pendingCheckpoints: CheckpointInfo[] = []
  private banks: ViceBank[] | undefined
  private checkpointCollector: CheckpointListState | undefined
  private checkpointListRequest: number | undefined
  private checkpointListPromise: Promise<CheckpointInfo[]> | undefined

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
   * Create a checkpoint. The 9-byte body is
   * `start LE16 | end LE16 | ST | EN | OP | TM | MS`. ST defaults to 1 (stop
   * when hit), EN defaults to 1 (enabled), TM defaults to 0 (permanent), and
   * MS defaults to 0 (the machine's default memory space).
   */
  async setCheckpoint(options: CheckpointOptions): Promise<number> {
    const { start, end, operation } = options
    if (!isValidAddress(start) || !isValidAddress(end) || end < start) {
      throw new Error(
        `Invalid checkpoint range 0x${start.toString(16)}-0x${end.toString(16)}; ` +
          'use addresses 0x0000-0xffff with start <= end.'
      )
    }
    if (operation !== 0x01 && operation !== 0x02 && operation !== 0x04) {
      throw new Error(
        `Invalid checkpoint operation ${operation}; use 1 (load), 2 (store) or 4 (exec).`
      )
    }
    const memspace = options.memspace ?? 0
    if (!Number.isInteger(memspace) || memspace < 0 || memspace > 0xff) {
      throw new Error(`Invalid checkpoint memory space ${memspace}; use 0-255.`)
    }

    const body = Buffer.from([
      start & 0xff,
      (start >> 8) & 0xff,
      end & 0xff,
      (end >> 8) & 0xff,
      options.stop === false ? 0x00 : 0x01,
      options.enabled === false ? 0x00 : 0x01,
      operation & 0xff,
      options.temporary ? 0x01 : 0x00,
      memspace & 0xff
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
    return this.setCheckpoint({ start, end, operation: 0x04 })
  }

  /**
   * Set a load or store watchpoint on an inclusive address range and return
   * its checkpoint number. VICE's checkpoint OP byte is 1 for a load and 2 for
   * a store; see the real-VICE integration test for the observed semantics.
   */
  async setWatchpoint(start: number, end: number, kind: 'read' | 'write'): Promise<number> {
    const operation = kind === 'read' ? 0x01 : 0x02
    return this.setCheckpoint({ start, end, operation })
  }

  /** Attach a VICE condition expression to an existing checkpoint. */
  async setCondition(checkpoint: number, expression: string): Promise<void> {
    if (!Number.isInteger(checkpoint) || checkpoint < 0 || checkpoint > 0xffffffff) {
      throw new Error(`Invalid checkpoint number ${checkpoint}.`)
    }
    const condition = Buffer.from(expression, 'utf8')
    if (condition.length > 255) {
      throw new Error(
        `Condition expression is ${condition.length} bytes; VICE accepts at most 255.`
      )
    }

    const body = Buffer.alloc(5 + condition.length)
    body.writeUInt32LE(checkpoint >>> 0, 0)
    body[4] = condition.length
    condition.copy(body, 5)

    const response = await this.request(CMD.CONDITION_SET, body)
    this.ensureOk(response, CMD.CONDITION_SET)
  }

  /**
   * List every checkpoint VICE currently reports. VICE answers CHECKPOINT_LIST
   * with a series of 0x11 checkpoint-info frames followed by the 0x14 response
   * whose body is the total count. Real VICE tags the info frames with the list
   * request id; older/other builds may use event frames (0xffffffff). Those two
   * sources are kept in separate buckets: request-id frames are authoritative,
   * and event frames are only a fallback because stray checkpoint hits share
   * the event id. Duplicates are removed before the final count is applied.
   *
   * Concurrent callers share one in-flight request instead of stacking monitor
   * commands or rejecting a normal metadata refresh.
   */
  async listCheckpoints(): Promise<CheckpointInfo[]> {
    if (this.checkpointListPromise !== undefined) return this.checkpointListPromise

    const promise = this.collectCheckpoints()
    this.checkpointListPromise = promise
    try {
      return await promise
    } finally {
      if (this.checkpointListPromise === promise) this.checkpointListPromise = undefined
    }
  }

  private async collectCheckpoints(): Promise<CheckpointInfo[]> {
    const state: CheckpointListState = { requestFrames: [], eventFrames: [] }
    this.checkpointCollector = state
    try {
      const response = await this.request(CMD.CHECKPOINT_LIST, Buffer.alloc(0), (requestId) => {
        this.checkpointListRequest = requestId
      })
      this.ensureOk(response, CMD.CHECKPOINT_LIST)
      const source = state.requestFrames.length > 0 ? state.requestFrames : state.eventFrames
      const unique = uniqueCheckpoints(source)
      if (response.body.length < 4) return unique
      const count = response.body.readUInt32LE(0)
      return unique.slice(0, count)
    } finally {
      this.checkpointCollector = undefined
      this.checkpointListRequest = undefined
    }
  }

  /** Save a VICE snapshot; the filename length is a single byte. */
  async dumpSnapshot(
    filename: string,
    options: { saveRoms?: boolean; saveDisks?: boolean } = {}
  ): Promise<void> {
    const name = Buffer.from(filename, 'utf8')
    if (name.length === 0) throw new Error('dumpSnapshot needs a filename.')
    if (name.length > 255) {
      throw new Error(`Snapshot filename is ${name.length} bytes; VICE accepts at most 255.`)
    }

    const body = Buffer.alloc(3 + name.length)
    body[0] = options.saveRoms ? 0x01 : 0x00
    body[1] = options.saveDisks ? 0x01 : 0x00
    body[2] = name.length
    name.copy(body, 3)

    const response = await this.request(CMD.DUMP, body)
    this.ensureOk(response, CMD.DUMP)
  }

  /** Restore a VICE snapshot and return the restored program counter. */
  async undumpSnapshot(filename: string): Promise<number> {
    const name = Buffer.from(filename, 'utf8')
    if (name.length === 0) throw new Error('undumpSnapshot needs a filename.')
    if (name.length > 255) {
      throw new Error(`Snapshot filename is ${name.length} bytes; VICE accepts at most 255.`)
    }

    const body = Buffer.alloc(1 + name.length)
    body[0] = name.length
    name.copy(body, 1)

    const response = await this.request(CMD.UNDUMP, body)
    this.ensureOk(response, CMD.UNDUMP)
    if (response.body.length < 2) {
      throw new Error('VICE returned a truncated snapshot restore response.')
    }
    return response.body.readUInt16LE(0)
  }

  /**
   * Read the live SID model and engine resource values. The caller can pass
   * them to `decodeSidModelResource` to distinguish 6581/8580/8580-digiboost.
   */
  async getSidModelResources(): Promise<{ modelRaw: number; engineRaw: number }> {
    const parse = (resource: ViceResource, label: string): number => {
      const raw = typeof resource.value === 'string' ? resource.value.trim() : resource.value
      const value = typeof raw === 'string' && raw !== '' ? Number(raw) : raw
      if (raw === '' || typeof value !== 'number' || !Number.isInteger(value)) {
        throw new Error(`VICE ${label} resource was not a numeric value.`)
      }
      return value
    }
    const modelRaw = parse(await this.getResource(SID_MODEL_RESOURCE), SID_MODEL_RESOURCE)
    const engineRaw = parse(await this.getResource(SID_ENGINE_RESOURCE), SID_ENGINE_RESOURCE)
    return { modelRaw, engineRaw }
  }

  /** Decode the live VICE SID model resource, checking the SID engine. */
  async getSidModel(): Promise<SidModel> {
    const { modelRaw, engineRaw } = await this.getSidModelResources()
    return decodeSidModelResource(modelRaw, engineRaw)
  }

  /** Read a named VICE resource. The request body is `NL | RN` (no type byte). */
  async getResource(name: string): Promise<ViceResource> {
    const resourceName = Buffer.from(name, 'utf8')
    if (resourceName.length === 0) throw new Error('getResource needs a resource name.')
    if (resourceName.length > 255) {
      throw new Error(`Resource name is ${resourceName.length} bytes; VICE accepts at most 255.`)
    }

    const body = Buffer.alloc(1 + resourceName.length)
    body[0] = resourceName.length
    resourceName.copy(body, 1)

    const response = await this.request(CMD.RESOURCE_GET, body)
    this.ensureOk(response, CMD.RESOURCE_GET)
    if (response.body.length < 2) {
      throw new Error('VICE returned a truncated resource response.')
    }

    const type = response.body[0]
    const length = response.body[1]
    if (response.body.length < 2 + length) {
      throw new Error(
        `VICE returned a truncated resource response: announced ${length} value bytes, ` +
          `got ${response.body.length - 2}.`
      )
    }

    if (type === RESOURCE_TYPE_STRING) {
      return { type: 0, value: response.body.subarray(2, 2 + length).toString('utf8') }
    }
    if (type === RESOURCE_TYPE_INT) {
      if (length !== 1 && length !== 2 && length !== 4) {
        throw new Error(
          `VICE returned an integer resource with unsupported length ${length}; ` +
            'expected 1, 2 or 4 bytes.'
        )
      }
      const value =
        length === 1
          ? response.body[2]
          : length === 2
            ? response.body.readUInt16LE(2)
            : response.body.readUInt32LE(2)
      return { type: 1, value }
    }

    throw new Error(`VICE returned unknown resource type ${type}.`)
  }

  /** Write a named VICE resource; numbers default to an integer resource. */
  async setResource(name: string, value: string | number, type?: 0 | 1): Promise<void> {
    const resourceName = Buffer.from(name, 'utf8')
    if (resourceName.length === 0) throw new Error('setResource needs a resource name.')
    if (resourceName.length > 255) {
      throw new Error(`Resource name is ${resourceName.length} bytes; VICE accepts at most 255.`)
    }

    const valueType = type ?? (typeof value === 'number' ? RESOURCE_TYPE_INT : RESOURCE_TYPE_STRING)
    let resourceValue: Buffer
    if (valueType === RESOURCE_TYPE_STRING) {
      resourceValue = Buffer.from(String(value), 'utf8')
    } else {
      const integer = Number(value)
      if (!Number.isInteger(integer)) {
        throw new Error(`Resource value ${String(value)} is not an integer.`)
      }
      resourceValue = Buffer.alloc(4)
      resourceValue.writeUInt32LE(integer >>> 0, 0)
    }

    if (resourceValue.length === 0 || resourceValue.length > 255) {
      throw new Error(`Resource value is ${resourceValue.length} bytes; VICE accepts 1-255 bytes.`)
    }

    const body = Buffer.alloc(2 + resourceName.length + 1 + resourceValue.length)
    body[0] = valueType
    body[1] = resourceName.length
    resourceName.copy(body, 2)
    let offset = 2 + resourceName.length
    body[offset] = resourceValue.length
    offset += 1
    resourceValue.copy(body, offset)

    const response = await this.request(CMD.RESOURCE_SET, body)
    this.ensureOk(response, CMD.RESOURCE_SET)
  }

  /** Reset the machine with VICE's default reset type (body `[0]`). */
  async reset(): Promise<void> {
    const response = await this.request(CMD_RESET, Buffer.from([0]))
    this.ensureOk(response, CMD_RESET)
  }

  /** Set a joystick port's simulated output value (JOYPORT_SET). */
  async setJoyport(port: 1 | 2, value: number): Promise<void> {
    if (port !== 1 && port !== 2) {
      throw new Error(`Invalid joystick port ${port}; use 1 or 2.`)
    }
    if (!Number.isInteger(value) || value < 0 || value > 0xff) {
      throw new Error(`Invalid joystick value ${value}; use 0-255.`)
    }

    const body = Buffer.alloc(4)
    // VICE's JOYPORT_SET takes a zero-based port number.
    body.writeUInt16LE(port - 1, 0)
    body.writeUInt16LE(value, 2)

    const response = await this.request(CMD_JOYPORT_SET, body)
    this.ensureOk(response, CMD_JOYPORT_SET)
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

  private async ensureRegisterNames(): Promise<void> {
    if (this.registerNames.size > 0) return
    const available = await this.request(CMD.REGISTERS_AVAILABLE, Buffer.from([0]))
    this.ensureOk(available, CMD.REGISTERS_AVAILABLE)
    this.readRegisterNames(available.body)
  }

  /**
   * Read all CPU registers. The 0x83 "registers available" response supplies
   * the ID-to-name mapping; the 0x31 response supplies the values.
   */
  async getRegisters(): Promise<ViceRegisterMap> {
    await this.ensureRegisterNames()

    const response = await this.request(CMD.REGISTERS_GET, Buffer.from([0]))
    this.ensureOk(response, CMD.REGISTERS_GET)
    const registers = this.decodeRegisters(response.body)
    this.lastRegisters = registers
    return registers
  }

  /**
   * Write CPU registers through binary monitor command 0x32. The response is
   * the register-info list (0x83), not a value snapshot; callers that need the
   * registers read them back with getRegisters().
   */
  async setRegisters(values: Record<string, number>): Promise<void> {
    await this.ensureRegisterNames()
    const entries: Array<[number, number]> = []
    const fallback = Object.entries(FALLBACK_REGISTER_NAMES)

    for (const [requestedName, value] of Object.entries(values)) {
      if (!Number.isInteger(value) || value < 0 || value > 0xffff) {
        throw new Error(`Invalid value for register ${requestedName}: expected an integer 0-65535.`)
      }
      const wanted = requestedName.toUpperCase()
      const fromVice = [...this.registerNames.entries()].find(
        ([, name]) => name.toUpperCase() === wanted
      )
      const matched =
        fromVice ??
        (fallback.find(([, name]) => name.toUpperCase() === wanted) as [string, string] | undefined)
      if (!matched) {
        throw new Error(`VICE does not expose register "${requestedName}".`)
      }
      entries.push([Number(matched[0]), value])
    }

    const body = Buffer.alloc(3 + entries.length * 4)
    body[0] = 0
    body.writeUInt16LE(entries.length, 1)
    let offset = 3
    for (const [id, value] of entries) {
      body[offset] = 3
      body[offset + 1] = id
      body.writeUInt16LE(value, offset + 2)
      offset += 4
    }

    const response = await this.request(CMD.REGISTERS_SET, body)
    this.ensureOk(response, CMD.REGISTERS_SET)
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
   * This only disconnects from the monitor; it does not terminate VICE.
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
   * Shut VICE down cleanly with the binary-monitor Quit command (0xbb).
   *
   * Unlike EXIT (0xaa), which only resumes the CPU, QUIT makes VICE finalise
   * open output (including RIFF/WAVE headers) and exit with status 0. The
   * monitor still replies before closing the socket; this client waits for the
   * reply, then always disconnects. Process exit is asynchronous, so callers
   * that spawned VICE must wait for their child to exit before removing output.
   */
  async quitVice(): Promise<void> {
    if (this.disconnectedReason !== undefined) return

    try {
      const response = await this.request(CMD.QUIT)
      this.ensureOk(response, CMD.QUIT)
    } finally {
      this.shutdown('client quit')
      if (!this.socket.destroyed) this.socket.destroy()
    }
  }

  /**
   * Resume execution by sending EXIT (0xaa) and keep the monitor socket open.
   * VICE answers with a 0x63 "resumed" event carrying the program counter.
   * This is the normal continue command; `quit()` is the same EXIT followed by
   * closing the socket. Neither terminates the emulator; use `quitVice()` for a
   * graceful process shutdown.
   */
  async run(): Promise<void> {
    const response = await this.request(CMD.EXIT)
    this.ensureOk(response, CMD.EXIT)
  }

  private request(
    command: number,
    body: Buffer = Buffer.alloc(0),
    onRequestId?: (requestId: number) => void
  ): Promise<DecodedResponse> {
    if (this.disconnectedReason !== undefined) {
      return Promise.reject(
        new Error(
          `VICE monitor is disconnected (${this.disconnectedReason}). ` +
            'Start the emulator again and reconnect.'
        )
      )
    }

    // Any new monitor command starts a fresh command boundary; checkpoint
    // metadata queued for an earlier stop must not attach to this command.
    this.pendingCheckpoints = []

    const requestId = this.nextRequestId
    this.nextRequestId = requestId >= 0xfffffffe ? 1 : requestId + 1
    onRequestId?.(requestId)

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
    // CHECKPOINT_LIST streams 0x11 info frames tagged with the list request id
    // before its final 0x14 count response. Collect them without settling the
    // list request; only 0x14 carries the count that completes the operation.
    if (
      response.type === CMD.CHECKPOINT_GET &&
      this.checkpointListRequest !== undefined &&
      response.requestId === this.checkpointListRequest
    ) {
      if (response.body.length >= 23) {
        this.checkpointCollector?.requestFrames.push(decodeCheckpointInfo(response.body))
      }
      return
    }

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
        this.pendingCheckpoints = []
        const pc = event.body.length >= 2 ? event.body.readUInt16LE(0) : 0
        this.emit('resumed', { pc })
        break
      }

      case CMD.CHECKPOINT_GET:
        // A hit event carries 23-byte checkpoint info; only a stopping
        // checkpoint (ST at offset 9) should turn the next stop into a
        // breakpointHit. Non-stopping hits are just observations. Multiple
        // stopping checkpoint-info frames can precede one stop, so they are
        // queued FIFO. While a list is in flight these frames are metadata,
        // never hits: a stray hit frame must not become the checkpoint
        // attributed to the next stop.
        if (event.body.length >= 23) {
          const info = decodeCheckpointInfo(event.body)
          if (this.checkpointCollector !== undefined) {
            this.checkpointCollector.eventFrames.push(info)
          } else if (info.hit && info.stop) {
            this.pendingCheckpoints.push(info)
          }
        }
        break

      case CMD.EXIT:
        this.pendingCheckpoints = []
        break
    }
  }

  private emitStopped(pc: number): void {
    const emit = (): void => {
      const registers = this.eventRegisters ?? this.lastRegisters ?? {}
      this.eventRegisters = undefined
      this.lastRegisters = registers
      const pending = this.pendingCheckpoints
      this.pendingCheckpoints = []
      this.emit('stopped', { registers } satisfies StoppedEvent)
      for (const info of pending) {
        this.emit('breakpointHit', {
          checkpoint: info.number,
          pc
        } satisfies BreakpointHitEvent)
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

    const debugPixels = Buffer.alloc(frameBytes)
    indexed.copy(debugPixels, 0, 0, Math.min(indexed.length, frameBytes))

    return {
      width,
      height,
      pixels,
      debugWidth,
      debugHeight,
      offsetX,
      offsetY,
      innerWidth,
      innerHeight,
      infoLength,
      bitsPerPixel,
      bufferLength,
      debugPixels
    }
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
