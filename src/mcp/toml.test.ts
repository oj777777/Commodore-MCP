// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test } from 'vitest'
import {
  decodeTomlUtf8,
  decodeUtf8Strict,
  isTomlTable,
  parseTomlDocument,
  TomlDate,
  tomlValuesEqual
} from './toml'

describe('parseTomlDocument', () => {
  test('parses realistic Codex-style TOML with comments, tables, arrays and inline tables', () => {
    const text = [
      '# Codex config',
      'model = "gpt-5"',
      'approval_policy = "on-request"',
      'sandbox_mode = "workspace-write"',
      'enabled = true',
      'timeout = 30',
      'ratio = 1.5e2',
      '',
      '[mcp_servers.other]',
      'command = "npx"',
      'args = ["-y", "foo"]',
      'env = { FOO = "bar", NESTED = { A = 1 } }',
      '',
      '[projects."/tmp/with.dots"]',
      'trust_level = "trusted"',
      ''
    ].join('\n')
    const parsed = parseTomlDocument(text).value
    expect(parsed.model).toBe('gpt-5')
    expect(parsed.enabled).toBe(true)
    expect(parsed.timeout).toBe(30)
    expect(parsed.ratio).toBe(150)
    expect(parsed.mcp_servers).toMatchObject({
      other: { command: 'npx', args: ['-y', 'foo'], env: { FOO: 'bar', NESTED: { A: 1 } } }
    })
    expect((parsed.projects as Record<string, unknown>)['/tmp/with.dots']).toEqual({
      trust_level: 'trusted'
    })
  })

  test('parses strings, dates, arrays of tables, dotted keys and multiline values', () => {
    const text = [
      'title = "TOML Example"',
      "literal = 'raw\\text'",
      'multiline = """',
      'line one',
      'line two"""',
      "multiline_literal = '''",
      "raw 'line'",
      "'''",
      'dob = 1979-05-27T07:32:00-08:00',
      'local_time = 07:32:00.999',
      'hex = 0xdead_beef',
      'negative = -inf',
      'a.b.c = 1',
      '[[products]]',
      'name = "Hammer"',
      '[[products]]',
      'name = "Nail"',
      ''
    ].join('\n')
    const parsed = parseTomlDocument(text).value
    expect(parsed.title).toBe('TOML Example')
    expect(parsed.literal).toBe('raw\\text')
    expect(parsed.multiline).toBe('line one\nline two')
    expect(parsed.multiline_literal).toBe("raw 'line'\n")
    expect(parsed.dob).toBeInstanceOf(TomlDate)
    expect((parsed.dob as TomlDate).raw).toBe('1979-05-27T07:32:00-08:00')
    expect((parsed.local_time as TomlDate).raw).toBe('07:32:00.999')
    expect(parsed.hex).toBe(0xdeadbeef)
    expect(parsed.negative).toBe(-Infinity)
    expect(parsed.a).toEqual({ b: { c: 1 } })
    expect(parsed.products).toEqual([{ name: 'Hammer' }, { name: 'Nail' }])
  })

  test.each([
    ['unclosed table header', '[mcp_servers.commodore-studio\ncommand = "old"\n'],
    ['unterminated string', 'model = "unterminated\n'],
    ['invalid value', 'model = bareword\n'],
    ['duplicate key', 'a = 1\na = 2\n'],
    ['duplicate table', '[a]\nx = 1\n[a]\ny = 2\n'],
    ['invalid date', 'when = 2020-13-01\n'],
    ['invalid array', 'args = [1 2]\n'],
    ['trailing inline comma', 'env = { A = 1, }\n'],
    ['inline newline', 'env = { A = 1\nB = 2 }\n'],
    ['leading-zero number', 'n = 01\n'],
    ['bad escape', 's = "\\q"\n']
  ])('rejects malformed TOML: %s', (_name, text) => {
    expect(() => parseTomlDocument(text)).toThrow(/invalid TOML/)
  })

  test.each([
    [
      'header-defined table extended by dotted key',
      '[mcp_servers.other]\ncommand = "npx"\n[mcp_servers]\nother.args = ["-y"]\n'
    ],
    ['dotted key extending header-defined subtable', '[a.b]\nx = 1\n[a]\nb.c = 2\n'],
    [
      'explicit header redefining dotted-defined table',
      '[fruit]\napple.color = "red"\n[fruit.apple]\ntaste = "sweet"\n'
    ],
    ['root dotted table followed by header', 'a.b = 1\n[a]\nc = 2\n'],
    [
      'header redefining table dotted-key-marked under implicit parent',
      '[a.b.c]\nx = 1\n[a]\nb.d = 2\n[a.b]\ny = 3\n'
    ],
    ['dotted container prefix previously defined by header', '[a.b]\nx = 1\n[a]\nb.c.d = 2\n'],
    [
      'dotted-defined table redeclared by header inside array-of-tables element',
      '[[a]]\nb.c = 1\n[a.b]\nx = 2\n'
    ]
  ])('rejects invalid TOML table redefinition: %s', (_name, text) => {
    expect(() => parseTomlDocument(text)).toThrow(/invalid TOML/)
  })

  test('allows dotted keys independently inside each array-of-tables element', () => {
    const officialDotted04 = [
      'top.key = 1',
      '',
      '[[arr]]',
      'a.b.c = 1',
      'a.b.d = 2',
      '',
      '[[arr]]',
      'a.b.c = 3',
      'a.b.d = 4',
      ''
    ].join('\n')
    expect(parseTomlDocument(officialDotted04).value).toEqual({
      top: { key: 1 },
      arr: [{ a: { b: { c: 1, d: 2 } } }, { a: { b: { c: 3, d: 4 } } }]
    })

    expect(parseTomlDocument('[[a]]\nb.c = 1\n[[a]]\nb.d = 2\n').value).toEqual({
      a: [{ b: { c: 1 } }, { b: { d: 2 } }]
    })
    expect(parseTomlDocument('[[a]]\n[a.b]\nx = 1\n[[a]]\nb.c = 1\n').value).toEqual({
      a: [{ b: { x: 1 } }, { b: { c: 1 } }]
    })
    expect(parseTomlDocument('[[a]]\n[a.b]\nx = 1\n[[a]]\n[a.b]\nx = 2\n').value).toEqual({
      a: [{ b: { x: 1 } }, { b: { x: 2 } }]
    })
  })

  test('accepts valid table ordering with implicit super-tables and dotted extensions', () => {
    const implicit = parseTomlDocument('[a.b.c]\nx = 1\n[a]\ny = 2\n[a.b]\nz = 3\n').value
    expect(implicit).toEqual({ a: { b: { c: { x: 1 }, z: 3 }, y: 2 } })

    const dottedThenSubtable = parseTomlDocument(
      '[fruit]\napple.color = "red"\napple.taste.sweet = true\n[fruit.apple.texture]\nsmooth = true\n'
    ).value
    expect(dottedThenSubtable).toEqual({
      fruit: {
        apple: {
          color: 'red',
          taste: { sweet: true },
          texture: { smooth: true }
        }
      }
    })

    const dottedUnderImplicit = parseTomlDocument(
      '[a.b.c]\nx = 1\n[a]\nb.d = 2\n[a.b.e]\nf = 3\n'
    ).value
    expect(dottedUnderImplicit).toEqual({ a: { b: { c: { x: 1 }, d: 2, e: { f: 3 } } } })

    const siblingDotted = parseTomlDocument('[a.b]\nx = 1\n[a]\nc.b.d = 2\n').value
    expect(siblingDotted).toEqual({ a: { b: { x: 1 }, c: { b: { d: 2 } } } })

    const inlineDotted = parseTomlDocument('a = { b.c = 1, b.d = 2 }\n').value
    expect(inlineDotted).toEqual({ a: { b: { c: 1, d: 2 } } })
  })

  test.each([
    ['form feed', 'x = 1 # \x0c\n'],
    ['NUL', '# \u0000\nx = 1\n'],
    ['DEL', 'x = 1 # \x7f\n'],
    ['vertical tab', 'x = 1 # \u000b\n'],
    ['array comment control character', 'a = [\n  1, # \u0001\n  2\n]\n']
  ])('rejects prohibited control characters in comments: %s', (_name, text) => {
    expect(() => parseTomlDocument(text)).toThrow(/invalid TOML/)
  })

  test('allows tabs and Unicode in comments and rejects raw controls in strings', () => {
    expect(parseTomlDocument('# tab\there café\nx = 1 # trailing\tcomment').value.x).toBe(1)
    expect(() => parseTomlDocument('s = "a\x0cb"\n')).toThrow(/invalid TOML/)
    expect(() => parseTomlDocument("s = 'a\x7fb'\n")).toThrow(/invalid TOML/)
    expect(() => parseTomlDocument("s = '''a\x0cb'''\n")).toThrow(/invalid TOML/)
  })

  test.each([
    ['leap second in UTC date-time', 'when = 2023-01-01T12:00:60Z\n'],
    ['leap second with lowercase separators', 'when = 2023-01-01t12:00:60z\n'],
    ['leap second in offset date-time', 'when = 2023-01-01T12:00:60+01:00\n'],
    ['leap second in space-separated date-time', 'when = 2023-01-01 12:00:60\n'],
    ['leap second in local date-time', 'when = 2023-01-01T12:00:60\n'],
    ['leap second with fraction', 'when = 12:00:60.5\n'],
    ['leap second in local time', 'when = 12:00:60\n'],
    ['year 0000 date', 'when = 0000-01-01\n'],
    ['year 0000 date-time', 'when = 0000-01-01T00:00:00Z\n']
  ])('rejects invalid date/time values: %s', (_name, text) => {
    expect(() => parseTomlDocument(text)).toThrow(/invalid TOML/)
  })

  test('accepts boundary second 59 and years 0001-9999 in all date/time forms', () => {
    const parsed = parseTomlDocument(
      [
        'utc = 2023-12-31T23:59:59Z',
        'offset = 2023-12-31T23:59:59-08:00',
        'space = 2023-12-31 23:59:59',
        'local = 2023-12-31T23:59:59',
        'time = 23:59:59.999',
        'earliest = 0001-01-01',
        'latest = 9999-12-31',
        ''
      ].join('\n')
    ).value
    expect((parsed.utc as TomlDate).raw).toBe('2023-12-31T23:59:59Z')
    expect((parsed.offset as TomlDate).raw).toBe('2023-12-31T23:59:59-08:00')
    expect((parsed.space as TomlDate).raw).toBe('2023-12-31 23:59:59')
    expect((parsed.local as TomlDate).raw).toBe('2023-12-31T23:59:59')
    expect((parsed.time as TomlDate).raw).toBe('23:59:59.999')
    expect((parsed.earliest as TomlDate).raw).toBe('0001-01-01')
    expect((parsed.latest as TomlDate).raw).toBe('9999-12-31')
  })

  test.each([
    ['invalid byte in comment', ['# ', 0xff, '\nmodel = "gpt"\n']],
    ['invalid byte in string', ['model = "a', 0xff, 'b"\n']],
    ['UTF-8 encoded surrogate in comment', ['# ', 0xed, 0xa0, 0x80, '\nx = 1\n']],
    ['UTF-8 encoded surrogate in string', ['model = "a', 0xed, 0xa0, 0x80, 'b"\n']],
    ['overlong encoding in comment', ['# ', 0xc0, 0xaf, '\nx = 1\n']]
  ])('rejects invalid UTF-8 bytes: %s', (_name, parts) => {
    const bytes = Buffer.concat(
      parts.map((part) => (typeof part === 'number' ? Buffer.from([part]) : Buffer.from(part)))
    )
    expect(() => decodeTomlUtf8(bytes)).toThrow(/invalid TOML.*UTF-8/i)
  })

  test('strictly decodes valid UTF-8 and preserves a BOM for parser rejection', () => {
    expect(decodeTomlUtf8(Buffer.from('# café\nmodel = "gpt-5"\n', 'utf8'))).toBe(
      '# café\nmodel = "gpt-5"\n'
    )
    const bomText = decodeTomlUtf8(Buffer.from([0xef, 0xbb, 0xbf, 0x78, 0x20, 0x3d, 0x20, 0x31]))
    expect(bomText).toBe('\ufeffx = 1')
    expect(() => parseTomlDocument(bomText)).toThrow(/invalid TOML/)
  })

  test.each([
    ['invalid byte', [0x7b, 0x22, 0xff, 0x22, 0x7d]],
    ['UTF-8 encoded surrogate', [0xed, 0xa0, 0x80]],
    ['overlong encoding', [0xc0, 0xaf]],
    ['truncated multibyte sequence', [0xe2, 0x82]],
    ['lone continuation byte', [0x80]]
  ])('decodeUtf8Strict rejects %s', (_name, bytes) => {
    expect(typeof decodeUtf8Strict).toBe('function')
    expect(() => decodeUtf8Strict(Buffer.from(bytes))).toThrow()
  })

  test('decodeUtf8Strict accepts valid Unicode and preserves a BOM', () => {
    const text = '{"label":"café 日本語 😀","pair":"\\ud83d\\ude00"}\r\n'
    expect(decodeUtf8Strict(Buffer.from(text, 'utf8'))).toBe(text)
    const bomText = decodeUtf8Strict(Buffer.from([0xef, 0xbb, 0xbf, 0x7b, 0x7d]))
    expect(bomText).toBe('\ufeff{}')
  })

  test('compares parsed tables structurally ignoring key order', () => {
    const left = parseTomlDocument('a = { x = 1, y = [1, 2] }\n').value.a
    const right = { y: [1, 2], x: 1 }
    expect(tomlValuesEqual(left, right)).toBe(true)
    expect(tomlValuesEqual(left, { y: [2, 1], x: 1 })).toBe(false)
    expect(isTomlTable(left)).toBe(true)
  })
})
