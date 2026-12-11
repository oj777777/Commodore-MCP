// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test } from 'vitest'
import {
  LATEST_PROTOCOL_VERSION,
  LINE_TOO_LONG_MESSAGE,
  LineDecoder,
  MAX_LINE_BYTES,
  PROTOCOL_VERSIONS,
  RPC_ERRORS,
  encodeMessage,
  errorResponse,
  isNotification,
  isRequest,
  negotiateVersion
} from './protocol'

const decoder = (): LineDecoder => new LineDecoder()

describe('protocol versions', () => {
  test('are ordered oldest to newest and end with the latest', () => {
    expect(PROTOCOL_VERSIONS).toEqual(['2024-11-05', '2025-03-26', '2025-06-18'])
    expect(PROTOCOL_VERSIONS[PROTOCOL_VERSIONS.length - 1]).toBe(LATEST_PROTOCOL_VERSION)
  })

  test('defines the line limit and error codes', () => {
    expect(MAX_LINE_BYTES).toBe(16 * 1024 * 1024)
    expect(LINE_TOO_LONG_MESSAGE).toMatch(/16 MiB/)
    expect(RPC_ERRORS).toEqual({
      parse: -32700,
      invalidRequest: -32600,
      methodNotFound: -32601,
      invalidParams: -32602,
      internal: -32603
    })
  })
})

describe('negotiateVersion', () => {
  test('echoes a supported requested version', () => {
    expect(negotiateVersion('2024-11-05')).toEqual({ ok: true, version: '2024-11-05' })
  })

  test('falls back to the latest version for an unknown string', () => {
    expect(negotiateVersion('2099-01-01')).toEqual({
      ok: true,
      version: LATEST_PROTOCOL_VERSION
    })
  })

  test('rejects missing and non-string versions', () => {
    const expected = { ok: false, message: 'protocolVersion must be a string.' }
    expect(negotiateVersion(undefined)).toEqual(expected)
    expect(negotiateVersion(42)).toEqual(expected)
    expect(negotiateVersion(null)).toEqual(expected)
  })
})

describe('encodeMessage', () => {
  test('appends exactly one newline and round-trips through JSON', () => {
    const encoded = encodeMessage({ jsonrpc: '2.0', id: 1, method: 'ping' })
    expect(encoded.endsWith('\n')).toBe(true)
    expect(encoded.endsWith('\n\n')).toBe(false)
    expect(encoded.split('\n')).toHaveLength(2)
    expect(JSON.parse(encoded)).toEqual({ jsonrpc: '2.0', id: 1, method: 'ping' })
  })
})

describe('LineDecoder', () => {
  test('emits two lines from one chunk', () => {
    expect(decoder().push(Buffer.from('first\nsecond\n'))).toEqual([
      { type: 'line', line: 'first' },
      { type: 'line', line: 'second' }
    ])
  })

  test('reassembles a line split across three chunks', () => {
    const d = decoder()
    expect(d.push(Buffer.from('{"jsonrpc":'))).toEqual([])
    expect(d.push(Buffer.from('"2.0",'))).toEqual([])
    expect(d.push(Buffer.from('"method":"ping"}\n'))).toEqual([
      { type: 'line', line: '{"jsonrpc":"2.0","method":"ping"}' }
    ])
  })

  test('strips exactly one trailing carriage return', () => {
    expect(decoder().push(Buffer.from('line\r\n'))).toEqual([{ type: 'line', line: 'line' }])
    expect(decoder().push(Buffer.from('line\r\r\n'))).toEqual([{ type: 'line', line: 'line\r' }])
  })

  test('keeps a multi-byte emoji split between chunks intact', () => {
    const bytes = Buffer.from('{"text":"😀"}\n')
    const split = bytes.indexOf(Buffer.from('😀')) + 2
    const d = decoder()
    expect(d.push(bytes.subarray(0, split))).toEqual([])
    expect(d.push(bytes.subarray(split))).toEqual([{ type: 'line', line: '{"text":"😀"}' }])
  })

  test('emits one oversize event, discards through the next newline, then recovers', () => {
    const d = decoder()
    let events: ReturnType<LineDecoder['push']> = []
    expect(() => {
      events = d.push(Buffer.alloc(MAX_LINE_BYTES + 1, 0x61))
    }).not.toThrow()
    expect(events).toEqual([{ type: 'oversize' }])

    expect(() => {
      events = d.push(Buffer.from('discarded-tail\n{"valid":true}\n'))
    }).not.toThrow()
    expect(events).toEqual([{ type: 'line', line: '{"valid":true}' }])
  })

  test('recovers when the oversized line ends inside the overflowing chunk', () => {
    const d = decoder()
    const chunk = Buffer.concat([
      Buffer.alloc(MAX_LINE_BYTES + 1, 0x61),
      Buffer.from('\n{"next":1}\n')
    ])
    expect(d.push(chunk)).toEqual([{ type: 'oversize' }, { type: 'line', line: '{"next":1}' }])
  })

  test('accepts a line exactly at the limit and never throws on arbitrary bytes', () => {
    const d = decoder()
    const atLimit = Buffer.alloc(MAX_LINE_BYTES, 0x62)
    expect(d.push(Buffer.concat([atLimit, Buffer.from('\n')]))).toEqual([
      { type: 'line', line: atLimit.toString('utf8') }
    ])
    expect(() => d.push(Buffer.from([0xff, 0xfe, 0x00, 0x0a]))).not.toThrow()
  })
})

describe('isRequest', () => {
  test('accepts a request with a string or numeric id', () => {
    expect(isRequest({ jsonrpc: '2.0', id: 0, method: 'ping' })).toBe(true)
    expect(isRequest({ jsonrpc: '2.0', id: 7, method: 'ping', params: {} })).toBe(true)
    expect(isRequest({ jsonrpc: '2.0', id: '', method: 'ping' })).toBe(true)
    expect(isRequest({ jsonrpc: '2.0', id: 'abc', method: 'ping' })).toBe(true)
  })

  test('rejects requests without an id or with the wrong shape', () => {
    expect(isRequest({ jsonrpc: '2.0', method: 'x' })).toBe(false)
    expect(isRequest({ id: 1 })).toBe(false)
    expect(isRequest({ jsonrpc: '1.0', id: 1, method: 'x' })).toBe(false)
    expect(isRequest({ jsonrpc: '2.0', id: 1, method: 42 })).toBe(false)
    expect(isRequest({ jsonrpc: '2.0', id: null, method: 'x' })).toBe(false)
    expect(isRequest([{ jsonrpc: '2.0', id: 1, method: 'x' }])).toBe(false)
    expect(isRequest(null)).toBe(false)
    expect(isRequest('request')).toBe(false)
  })
})

describe('isNotification', () => {
  test('accepts a notification without an id', () => {
    expect(isNotification({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBe(true)
    expect(isNotification({ jsonrpc: '2.0', method: 'exit', params: {} })).toBe(true)
  })

  test('rejects notifications with an id or the wrong shape', () => {
    expect(isNotification({ jsonrpc: '2.0', id: 1, method: 'x' })).toBe(false)
    expect(isNotification({ jsonrpc: '2.0', id: null, method: 'x' })).toBe(false)
    expect(isNotification({ jsonrpc: '1.0', method: 'x' })).toBe(false)
    expect(isNotification({ jsonrpc: '2.0', method: 42 })).toBe(false)
    expect(isNotification({ method: 'x' })).toBe(false)
    expect(isNotification(null)).toBe(false)
    expect(isNotification([])).toBe(false)
  })
})

describe('errorResponse', () => {
  test('preserves a numeric zero id exactly', () => {
    expect(errorResponse(0, -32600, 'x')).toEqual({
      jsonrpc: '2.0',
      id: 0,
      error: { code: -32600, message: 'x' }
    })
  })

  test('preserves an empty string id and a null id', () => {
    expect(errorResponse('', -32700, 'parse error')).toEqual({
      jsonrpc: '2.0',
      id: '',
      error: { code: -32700, message: 'parse error' }
    })
    expect(errorResponse(null, -32700, 'parse error')).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'parse error' }
    })
  })
})
