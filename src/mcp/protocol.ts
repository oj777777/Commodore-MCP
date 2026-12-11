// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * JSON-RPC 2.0 framing and version negotiation for the MCP stdio transport.
 *
 * The transport is newline-delimited UTF-8 JSON. The decoder never throws: a
 * malformed or oversized line is reported to the caller and the bytes are
 * discarded through the next newline so the stream can continue.
 */
import { Buffer } from 'node:buffer'

export const PROTOCOL_VERSIONS = ['2024-11-05', '2025-03-26', '2025-06-18'] as const
export const LATEST_PROTOCOL_VERSION = '2025-06-18'
export const MAX_LINE_BYTES = 16 * 1024 * 1024
export const LINE_TOO_LONG_MESSAGE = 'Request line exceeds the 16 MiB limit.'

export const RPC_ERRORS = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603
} as const

export type JsonRpcId = string | number

export type DecodeEvent = { type: 'line'; line: string } | { type: 'oversize' }

export interface JsonRpcRequest {
  jsonrpc: '2.0'
  id: JsonRpcId
  method: string
  params?: unknown
}

export interface JsonRpcNotification {
  jsonrpc: '2.0'
  method: string
  params?: unknown
}

const NEWLINE = 0x0a
const CARRIAGE_RETURN = '\r'

/**
 * Incremental newline-delimited decoder. Bytes are concatenated before any
 * UTF-8 decoding so a multi-byte sequence split between chunks survives.
 */
export class LineDecoder {
  private remainder: Buffer = Buffer.alloc(0)
  private discarding = false

  push(chunk: Buffer): DecodeEvent[] {
    const events: DecodeEvent[] = []
    const data = this.remainder.length === 0 ? chunk : Buffer.concat([this.remainder, chunk])
    this.remainder = Buffer.alloc(0)

    let start = 0
    for (;;) {
      const newline = data.indexOf(NEWLINE, start)

      if (newline === -1) {
        if (this.discarding) return events

        const tail = data.subarray(start)
        if (tail.length > MAX_LINE_BYTES) {
          this.discarding = true
          events.push({ type: 'oversize' })
          return events
        }
        this.remainder = Buffer.from(tail)
        return events
      }

      if (this.discarding) {
        this.discarding = false
        start = newline + 1
        continue
      }

      const raw = data.subarray(start, newline)
      if (raw.length > MAX_LINE_BYTES) {
        events.push({ type: 'oversize' })
      } else {
        let line = raw.toString('utf8')
        if (line.endsWith(CARRIAGE_RETURN)) line = line.slice(0, -1)
        events.push({ type: 'line', line })
      }
      start = newline + 1
    }
  }
}

export function encodeMessage(value: unknown): string {
  return `${JSON.stringify(value)}\n`
}

export function negotiateVersion(
  requested: unknown
): { ok: true; version: string } | { ok: false; message: string } {
  if (typeof requested !== 'string') {
    return { ok: false, message: 'protocolVersion must be a string.' }
  }
  if ((PROTOCOL_VERSIONS as readonly string[]).includes(requested)) {
    return { ok: true, version: requested }
  }
  return { ok: true, version: LATEST_PROTOCOL_VERSION }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isRequest(value: unknown): value is JsonRpcRequest {
  if (!isRecord(value)) return false
  return (
    value.jsonrpc === '2.0' &&
    typeof value.method === 'string' &&
    (typeof value.id === 'string' || typeof value.id === 'number')
  )
}

export function isNotification(value: unknown): value is JsonRpcNotification {
  if (!isRecord(value)) return false
  return value.jsonrpc === '2.0' && typeof value.method === 'string' && value.id === undefined
}

export function errorResponse(id: JsonRpcId | null, code: number, message: string): unknown {
  return { jsonrpc: '2.0', id, error: { code, message } }
}
