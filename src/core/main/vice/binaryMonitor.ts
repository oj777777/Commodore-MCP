// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'

/**
 * VICE binary monitor command numbers (API version 2, VICE >= 3.6).
 */
export const CMD = {
  MEM_GET: 0x01,
  MEM_SET: 0x02,
  CHECKPOINT_GET: 0x11,
  CHECKPOINT_SET: 0x12,
  CHECKPOINT_DELETE: 0x13,
  CHECKPOINT_LIST: 0x14,
  CHECKPOINT_TOGGLE: 0x15,
  CONDITION_SET: 0x22,
  REGISTERS_GET: 0x31,
  REGISTERS_SET: 0x32,
  DUMP: 0x41,
  UNDUMP: 0x42,
  RESOURCE_GET: 0x51,
  RESOURCE_SET: 0x52,
  ADVANCE_INSTRUCTIONS: 0x71,
  KEYBOARD_FEED: 0x72,
  EXECUTE_UNTIL_RETURN: 0x73,
  PING: 0x81,
  BANKS_AVAILABLE: 0x82,
  REGISTERS_AVAILABLE: 0x83,
  DISPLAY_GET: 0x84,
  VICE_INFO: 0x85,
  CPU_HISTORY: 0x86,
  PALETTE_GET: 0x91,
  EXIT: 0xaa,
  QUIT: 0xbb
} as const

/** Asynchronous event types; their frames carry requestId 0xffffffff. */
export const EVT = {
  STOPPED: 0x62,
  RESUMED: 0x63
} as const

/**
 * Error codes returned in a response frame's error byte. Strings mirror the
 * VICE manual / Appendix A of the implementation plan.
 */
export const ERR_CODES: Record<number, string> = {
  0x00: 'OK',
  0x01: 'not exist',
  0x02: 'invalid memspace',
  0x80: 'bad length',
  0x81: 'bad param',
  0x82: 'bad API version',
  0x83: 'unknown command',
  0x8f: 'general failure'
}

const STX = 0x02
const API_VERSION = 0x02

/** STX + API version + body length + request id + command byte. */
const REQUEST_HEADER_SIZE = 11

/**
 * STX + API version + body length + request id + response type + error code.
 * Note that responses put the type and error byte BEFORE the request id, so
 * the fixed prefix is one byte longer than a request's.
 */
const RESPONSE_HEADER_SIZE = 12

/**
 * Upper bound for a plausible body length. Anything larger is treated as
 * garbage so the parser can resync instead of waiting for gigabytes.
 */
const MAX_BODY_LENGTH = 16 * 1024 * 1024

/**
 * Build a binary monitor request frame:
 *
 * `STX | API(2) | bodyLen(LE32) | requestId(LE32) | cmd | body`
 *
 * There is no terminator byte; the length field is the frame sync point. The
 * length counts the body only — it excludes the request id and command byte.
 *
 * Verified against the VICE manual §13.3 example and real VICE 3.9.
 */
export function encodeRequest(cmd: number, requestId: number, body?: Buffer): Buffer {
  const payload = body ?? Buffer.alloc(0)
  const frame = Buffer.alloc(REQUEST_HEADER_SIZE + payload.length)

  frame[0] = STX
  frame[1] = API_VERSION
  frame.writeUInt32LE(payload.length, 2)
  frame.writeUInt32LE(requestId >>> 0, 6)
  frame[10] = cmd & 0xff
  payload.copy(frame, REQUEST_HEADER_SIZE)

  return frame
}

export interface DecodedResponse {
  type: number
  errorCode: number
  requestId: number
  body: Buffer
}

/**
 * Decode one complete response or event frame:
 *
 * `STX | API(2) | bodyLen(LE32) | type | errorCode | requestId(LE32) | body`
 *
 * Empirically verified on VICE 3.9. A captured ping reply with request id
 * 0x12345678 is `02 02 00 00 00 00 81 00 78 56 34 12` — type 0x81 and error 0
 * precede the little-endian request id. The length field counts the body only,
 * so a response frame is `12 + bodyLen` bytes. Event frames (request id
 * 0xffffffff) use the same layout.
 */
export function decodeResponse(frame: Buffer): DecodedResponse {
  if (frame.length < RESPONSE_HEADER_SIZE) {
    throw new Error(
      `Not a VICE monitor response frame: ${frame.length} bytes, ` +
        `need at least ${RESPONSE_HEADER_SIZE}.`
    )
  }
  if (frame[0] !== STX || frame[1] !== API_VERSION) {
    throw new Error('Not a VICE monitor response frame: expected STX 0x02 and API version 2.')
  }

  return {
    type: frame[6],
    errorCode: frame[7],
    requestId: frame.readUInt32LE(8),
    body: frame.subarray(RESPONSE_HEADER_SIZE)
  }
}

/**
 * Incremental parser for response/event frames arriving over a stream socket.
 *
 * Chunks may split or merge frames arbitrarily. `push` buffers partial data and
 * returns every complete frame in order. Garbage (for example a stale byte
 * before the next frame) is skipped: the parser resynchronises on the next
 * `02 02` header whose declared body length is within `MAX_BODY_LENGTH`, and
 * never throws on malformed input.
 *
 * This class frames responses, so it assumes the 12-byte response prefix
 * (`STX | API | len | type | error | requestId`). Requests are encoded whole
 * by `encodeRequest` and are not fed through the parser.
 */
export class FrameParser {
  private pending: Buffer = Buffer.alloc(0)

  push(chunk: Buffer): Buffer[] {
    if (chunk.length > 0) {
      // Copy so callers can safely reuse or mutate their chunk afterwards.
      this.pending =
        this.pending.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.pending, chunk])
    }

    const frames: Buffer[] = []
    let offset = 0

    while (offset < this.pending.length) {
      const start = this.findSyncOffset(offset)

      if (start < 0) {
        // No header in what we have. Keep a trailing 0x02, which may be the
        // first byte of a header split across chunks; drop the rest.
        offset = this.pending.length
        if (this.pending[this.pending.length - 1] === STX) offset -= 1
        break
      }

      const available = this.pending.length - start

      // Not enough bytes yet to read the body length field.
      if (available < 6) {
        offset = start
        break
      }

      const bodyLength = this.pending.readUInt32LE(start + 2)
      if (bodyLength > MAX_BODY_LENGTH) {
        // Implausible length: this was not a real header. Resume scanning
        // just past the sync bytes.
        offset = start + 2
        continue
      }

      const total = RESPONSE_HEADER_SIZE + bodyLength
      if (available < total) {
        // Wait for the rest of the frame.
        offset = start
        break
      }

      frames.push(Buffer.from(this.pending.subarray(start, start + total)))
      offset = start + total
    }

    this.pending =
      offset >= this.pending.length ? Buffer.alloc(0) : Buffer.from(this.pending.subarray(offset))

    return frames
  }

  /** Index of the next `02 02` pair at or after `from`, or -1. */
  private findSyncOffset(from: number): number {
    for (let i = from; i + 1 < this.pending.length; i++) {
      if (this.pending[i] === STX && this.pending[i + 1] === API_VERSION) return i
    }
    return -1
  }
}
