// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Small, dependency-free TOML 1.0 validator/parser for client configuration
 * files. It intentionally covers the ordinary TOML surface used by Codex
 * configs: comments, bare/quoted keys, dotted keys, `[table]` and
 * `[[array-table]]` headers, basic/literal/multiline strings, integers,
 * floats, booleans, dates/times, arrays and inline tables. It rejects
 * malformed or duplicate definitions before a config is ever backed up or
 * rewritten, and keeps statement/value source spans so `init` can preserve
 * unrelated comments and sections textually when replacing one entry.
 */

export class TomlDate {
  constructor(readonly raw: string) {}
}

export type TomlValue = string | number | boolean | TomlDate | TomlValue[] | TomlTable

export interface TomlTable {
  [key: string]: TomlValue
}

export interface TomlAssignment {
  kind: 'assignment'
  /** Absolute key path, including the active table header path. */
  keyPath: string[]
  tablePath: string[]
  value: TomlValue
  valueKind: 'string' | 'number' | 'boolean' | 'date' | 'array' | 'inline-table'
  valueStart: number
  valueEnd: number
  statementStart: number
  statementEnd: number
}

export interface TomlHeader {
  kind: 'table' | 'array-table'
  path: string[]
  statementStart: number
  statementEnd: number
}

export type TomlStatement = TomlAssignment | TomlHeader

export interface TomlDocument {
  value: TomlTable
  statements: TomlStatement[]
  /** Tables created by inline-table syntax; they cannot be extended later. */
  sealed: WeakSet<object>
}

export class TomlError extends Error {
  constructor(
    message: string,
    readonly line: number,
    readonly column: number
  ) {
    super(`invalid TOML at line ${line}, column ${column}: ${message}`)
    this.name = 'TomlError'
  }
}

function createTable(): TomlTable {
  return Object.create(null) as TomlTable
}

export function isTomlTable(value: unknown): value is TomlTable {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof TomlDate)
  )
}

const DEC_INT = /^[+-]?(?:0|[1-9](?:_?[0-9])*)$/
const HEX_INT = /^0x[0-9A-Fa-f](?:_?[0-9A-Fa-f])*$/
const OCT_INT = /^0o[0-7](?:_?[0-7])*$/
const BIN_INT = /^0b[01](?:_?[01])*$/
const FLOAT_PATTERN =
  /^[+-]?(?:0|[1-9](?:_?[0-9])*)(?:\.[0-9](?:_?[0-9])*)?(?:[eE][+-]?[0-9](?:_?[0-9])*)?$/
const DATE_TIME_PATTERN =
  /^(?:\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})?)?|\d{2}:\d{2}:\d{2}(?:\.\d+)?)/

function validateDatePart(date: string, error: (message: string) => never): void {
  const [yearText, monthText, dayText] = date.split('-')
  const year = Number(yearText)
  const month = Number(monthText)
  const day = Number(dayText)
  if (year < 1 || year > 9999) error(`invalid year in date "${date}"`)
  if (month < 1 || month > 12) error(`invalid month in date "${date}"`)
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  if (day < 1 || day > (days[month - 1] as number)) error(`invalid day in date "${date}"`)
}

function validateTimePart(time: string, error: (message: string) => never): void {
  const match = /^(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:([Zz])|([+-])(\d{2}):(\d{2}))?$/.exec(time)
  if (!match) error(`invalid time "${time}"`)
  const hour = Number(match[1])
  const minute = Number(match[2])
  const second = Number(match[3])
  if (hour > 23 || minute > 59 || second > 59) error(`invalid time "${time}"`)
  if (match[7] !== undefined) {
    const offsetHour = Number(match[7])
    const offsetMinute = Number(match[8])
    if (offsetHour > 23 || offsetMinute > 59) error(`invalid time zone offset in "${time}"`)
  }
}

function validateDateTimeToken(token: string, error: (message: string) => never): void {
  const match = /^(\d{4}-\d{2}-\d{2})(?:[Tt ](.+))?$/.exec(token)
  if (match) {
    validateDatePart(match[1] as string, error)
    if (match[2] !== undefined) validateTimePart(match[2], error)
    return
  }
  validateTimePart(token, error)
}

export function serializeTomlValue(value: TomlValue | Record<string, unknown>): string {
  if (value instanceof TomlDate) return value.raw
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'nan'
    if (value === Infinity) return 'inf'
    if (value === -Infinity) return '-inf'
    return String(value)
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (Array.isArray(value)) {
    return `[${value.map((item) => serializeTomlValue(item)).join(', ')}]`
  }
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value)
    return `{ ${entries
      .map(
        ([key, item]) =>
          `${/^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key)} = ${serializeTomlValue(
            item as TomlValue
          )}`
      )
      .join(', ')} }`
  }
  throw new Error('Cannot serialize an unsupported TOML value.')
}

class Parser {
  private pos = 0
  private readonly text: string
  private readonly root: TomlTable = createTable()
  private readonly sealed = new WeakSet<object>()
  private readonly arrayTables = new WeakSet<object>()
  private readonly explicitTables = new WeakSet<TomlTable>()
  private readonly pendingExplicitTables = new Set<TomlTable>()
  private readonly statements: TomlStatement[] = []
  private currentTable: TomlTable = this.root
  private currentPath: string[] = []

  constructor(text: string) {
    this.text = text
  }

  parse(): TomlDocument {
    for (;;) {
      this.skipDocumentTrivia()
      if (this.eof()) break
      const statementStart = this.lineStartOf(this.pos)
      if (this.peek() === '[') this.parseHeader(statementStart)
      else this.parseAssignment(statementStart)
    }
    return { value: this.root, statements: this.statements, sealed: this.sealed }
  }

  private error(message: string, at = this.pos): never {
    const before = this.text.slice(0, at)
    const line = before.split('\n').length
    const lineStart = before.lastIndexOf('\n') + 1
    const column = at - lineStart + 1
    throw new TomlError(message, line, column)
  }

  private lineStartOf(at: number): number {
    return this.text.lastIndexOf('\n', at - 1) + 1
  }

  private eof(): boolean {
    return this.pos >= this.text.length
  }

  private peek(offset = 0): string {
    return this.text[this.pos + offset] ?? ''
  }

  private startsWith(value: string): boolean {
    return this.text.startsWith(value, this.pos)
  }

  private advance(count = 1): void {
    this.pos += count
  }

  private skipInlineWhitespace(): void {
    while (this.peek() === ' ' || this.peek() === '\t') this.advance()
  }

  private skipComment(): void {
    if (this.peek() !== '#') return
    while (!this.eof() && this.peek() !== '\n' && this.peek() !== '\r') {
      const ch = this.peek()
      const code = ch.charCodeAt(0)
      if ((code < 0x20 && ch !== '\t') || code === 0x7f) {
        this.error('invalid control character in comment')
      }
      this.advance()
    }
  }

  private consumeNewlineOrEnd(): boolean {
    if (this.eof()) return false
    if (this.peek() === '\r') {
      if (this.peek(1) !== '\n') this.error('bare carriage return is not allowed in TOML')
      this.advance(2)
      return true
    }
    if (this.peek() === '\n') {
      this.advance()
      return true
    }
    return false
  }

  private finishStatement(): void {
    this.skipInlineWhitespace()
    this.skipComment()
    if (this.eof()) return
    if (this.consumeNewlineOrEnd()) return
    this.error('unexpected characters after statement')
  }

  private skipDocumentTrivia(): void {
    for (;;) {
      this.skipInlineWhitespace()
      if (this.eof()) return
      if (this.peek() === '#') {
        this.skipComment()
        continue
      }
      if (this.consumeNewlineOrEnd()) continue
      return
    }
  }

  private skipArrayTrivia(): void {
    for (;;) {
      this.skipInlineWhitespace()
      if (this.eof()) return
      if (this.peek() === '#') {
        this.skipComment()
        continue
      }
      if (this.consumeNewlineOrEnd()) continue
      return
    }
  }

  private parseHeader(statementStart: number): void {
    this.advance()
    let kind: TomlHeader['kind'] = 'table'
    if (this.peek() === '[') {
      kind = 'array-table'
      this.advance()
    }
    this.skipInlineWhitespace()
    const path = this.parseKeyPath()
    this.skipInlineWhitespace()
    if (this.peek() !== ']') this.error('expected "]" to close table header')
    this.advance()
    if (kind === 'array-table') {
      if (this.peek() !== ']') this.error('expected "]]" to close array table header')
      this.advance()
    }
    this.finishStatement()
    this.finalizePendingExplicitTables()
    const table = this.resolveHeader(path, kind === 'array-table', statementStart)
    this.currentTable = table
    this.currentPath = path
    this.statements.push({
      kind,
      path,
      statementStart,
      statementEnd: this.pos
    })
  }

  private finalizePendingExplicitTables(): void {
    for (const table of this.pendingExplicitTables) this.explicitTables.add(table)
    this.pendingExplicitTables.clear()
  }

  private resolveHeader(path: string[], isArray: boolean, at: number): TomlTable {
    let table = this.root
    for (let index = 0; index < path.length - 1; index += 1) {
      const segment = path[index] as string
      const existing = table[segment]
      if (existing === undefined) {
        const created = createTable()
        table[segment] = created
        table = created
      } else if (Array.isArray(existing) && this.arrayTables.has(existing)) {
        const last = existing[existing.length - 1]
        if (!isTomlTable(last)) this.error(`table "${path.join('.')}" is not a table`, at)
        table = last as TomlTable
      } else if (isTomlTable(existing)) {
        if (this.sealed.has(existing)) {
          this.error(`cannot extend inline table "${path.slice(0, index + 1).join('.')}"`, at)
        }
        table = existing
      } else {
        this.error(`key "${path.slice(0, index + 1).join('.')}" is not a table`, at)
      }
    }
    const lastKey = path[path.length - 1] as string
    const existing = table[lastKey]
    if (isArray) {
      if (existing === undefined) {
        const created = createTable()
        const array: TomlValue[] = [created]
        this.arrayTables.add(array)
        table[lastKey] = array
        return created
      }
      if (!Array.isArray(existing) || !this.arrayTables.has(existing)) {
        this.error(`cannot redefine key "${path.join('.')}" as an array of tables`, at)
      }
      const created = createTable()
      existing.push(created)
      return created
    }
    if (existing === undefined) {
      const created = createTable()
      table[lastKey] = created
      this.explicitTables.add(created)
      return created
    }
    if (isTomlTable(existing)) {
      if (this.sealed.has(existing)) {
        this.error(`cannot extend inline table "${path.join('.')}"`, at)
      }
      if (this.explicitTables.has(existing)) {
        this.error(`table "${path.join('.')}" is defined more than once`, at)
      }
      this.explicitTables.add(existing)
      return existing
    }
    this.error(`table "${path.join('.')}" conflicts with an existing value`, at)
  }

  private parseAssignment(statementStart: number): void {
    const keyParts = this.parseKeyPath()
    this.skipInlineWhitespace()
    if (this.peek() !== '=') this.error('expected "=" after key')
    this.advance()
    this.skipInlineWhitespace()
    if (this.eof() || this.peek() === '\n' || this.peek() === '\r' || this.peek() === '#') {
      this.error('expected a value after "="')
    }
    const valueStart = this.pos
    const parsed = this.parseValue()
    const valueEnd = this.pos
    this.finishStatement()
    this.assignValue(this.currentTable, keyParts, parsed.value, this.currentPath, statementStart)
    this.statements.push({
      kind: 'assignment',
      keyPath: [...this.currentPath, ...keyParts],
      tablePath: [...this.currentPath],
      value: parsed.value,
      valueKind: parsed.kind,
      valueStart,
      valueEnd,
      statementStart,
      statementEnd: this.pos
    })
  }

  private assignValue(
    table: TomlTable,
    parts: string[],
    value: TomlValue,
    basePath: string[],
    at: number,
    trackDottedPath = true
  ): void {
    let current = table
    for (let index = 0; index < parts.length - 1; index += 1) {
      const segment = parts[index] as string
      const path = [...basePath, ...parts.slice(0, index + 1)]
      const existing = current[segment]
      if (existing === undefined) {
        const created = createTable()
        current[segment] = created
        current = created
      } else if (isTomlTable(existing)) {
        if (this.sealed.has(existing)) {
          this.error(`cannot extend inline table "${path.join('.')}"`, at)
        }
        current = existing
      } else {
        this.error(`key "${path.join('.')}" is not a table`, at)
      }
      if (trackDottedPath) {
        if (this.explicitTables.has(current)) {
          this.error(`cannot redefine table "${path.join('.')}" via dotted key`, at)
        }
        this.pendingExplicitTables.add(current)
      }
    }
    const lastKey = parts[parts.length - 1] as string
    if (Object.prototype.hasOwnProperty.call(current, lastKey)) {
      this.error(`duplicate key "${[...basePath, ...parts].join('.')}"`, at)
    }
    current[lastKey] = value
  }

  private parseKeyPath(): string[] {
    const parts: string[] = []
    for (;;) {
      this.skipInlineWhitespace()
      parts.push(this.parseSimpleKey())
      this.skipInlineWhitespace()
      if (this.peek() !== '.') break
      this.advance()
    }
    return parts
  }

  private parseSimpleKey(): string {
    const ch = this.peek()
    if (ch === '"') return this.parseBasicString()
    if (ch === "'") return this.parseLiteralString()
    const start = this.pos
    while (/[A-Za-z0-9_-]/.test(this.peek())) this.advance()
    if (this.pos === start) this.error('expected a key')
    return this.text.slice(start, this.pos)
  }

  private parseValue(): { value: TomlValue; kind: TomlAssignment['valueKind'] } {
    this.skipInlineWhitespace()
    const ch = this.peek()
    if (ch === '') this.error('expected a value')
    if (ch === '"') {
      if (this.startsWith('"""')) return { value: this.parseMultilineBasicString(), kind: 'string' }
      return { value: this.parseBasicString(), kind: 'string' }
    }
    if (ch === "'") {
      if (this.startsWith("'''"))
        return { value: this.parseMultilineLiteralString(), kind: 'string' }
      return { value: this.parseLiteralString(), kind: 'string' }
    }
    if (ch === '[') return { value: this.parseArray(), kind: 'array' }
    if (ch === '{') return { value: this.parseInlineTable(), kind: 'inline-table' }
    return this.parseBareValue()
  }

  private parseEscape(): string {
    this.advance() // backslash
    const ch = this.peek()
    switch (ch) {
      case 'b':
        this.advance()
        return '\b'
      case 't':
        this.advance()
        return '\t'
      case 'n':
        this.advance()
        return '\n'
      case 'f':
        this.advance()
        return '\f'
      case 'r':
        this.advance()
        return '\r'
      case '"':
        this.advance()
        return '"'
      case '\\':
        this.advance()
        return '\\'
      case 'u':
      case 'U': {
        const digits = ch === 'u' ? 4 : 8
        this.advance()
        const hex = this.text.slice(this.pos, this.pos + digits)
        if (!new RegExp(`^[0-9A-Fa-f]{${digits}}$`).test(hex)) {
          this.error(`invalid \\${ch} escape`)
        }
        const code = Number.parseInt(hex, 16)
        if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
          this.error(`invalid Unicode scalar value in \\${ch} escape`)
        }
        this.advance(digits)
        return String.fromCodePoint(code)
      }
      default:
        this.error(`invalid escape sequence "\\${ch || 'EOF'}"`)
    }
  }

  private parseBasicString(): string {
    if (this.peek() !== '"') this.error('expected a basic string')
    this.advance()
    let out = ''
    for (;;) {
      if (this.eof()) this.error('unterminated basic string')
      const ch = this.peek()
      if (ch === '"') {
        this.advance()
        return out
      }
      if (ch === '\n' || ch === '\r') this.error('newline in single-line basic string')
      if (ch === '\\') {
        out += this.parseEscape()
        continue
      }
      const code = ch.charCodeAt(0)
      if ((code < 0x20 && ch !== '\t') || code === 0x7f) {
        this.error('invalid control character in basic string')
      }
      out += ch
      this.advance()
    }
  }

  private parseLiteralString(): string {
    if (this.peek() !== "'") this.error('expected a literal string')
    this.advance()
    const start = this.pos
    for (;;) {
      if (this.eof()) this.error('unterminated literal string')
      const ch = this.peek()
      if (ch === "'") {
        const value = this.text.slice(start, this.pos)
        this.advance()
        return value
      }
      if (ch === '\n' || ch === '\r') this.error('newline in single-line literal string')
      const code = ch.charCodeAt(0)
      if ((code < 0x20 && ch !== '\t') || code === 0x7f) {
        this.error('invalid control character in literal string')
      }
      this.advance()
    }
  }

  private parseMultilineBasicString(): string {
    this.advance(3)
    this.trimFirstNewline()
    let out = ''
    for (;;) {
      if (this.eof()) this.error('unterminated multiline basic string')
      const ch = this.peek()
      if (ch === '"') {
        let run = 0
        while (this.peek(run) === '"') run += 1
        if (run >= 3) {
          if (run > 5) this.error('too many consecutive quotes in multiline basic string')
          out += '"'.repeat(run - 3)
          this.advance(run)
          return out
        }
        out += '""'.slice(0, run)
        this.advance(run)
        continue
      }
      if (ch === '\\') {
        const after = this.pos + 1
        let scan = after
        while (this.text[scan] === ' ' || this.text[scan] === '\t') scan += 1
        if (this.text[scan] === '\n' || this.text[scan] === '\r') {
          this.pos = scan
          if (!this.consumeNewlineOrEnd()) this.error('invalid line-ending backslash')
          while (!this.eof()) {
            const next = this.peek()
            if (next === ' ' || next === '\t' || next === '\n' || next === '\r') {
              if (next === '\r') {
                if (this.peek(1) !== '\n') this.error('bare carriage return in multiline string')
                this.advance(2)
              } else {
                this.advance()
              }
              continue
            }
            break
          }
          continue
        }
        out += this.parseEscape()
        continue
      }
      if (ch === '\r') {
        if (this.peek(1) !== '\n') this.error('bare carriage return in multiline string')
        out += '\n'
        this.advance(2)
        continue
      }
      if (ch === '\n') {
        out += '\n'
        this.advance()
        continue
      }
      const code = ch.charCodeAt(0)
      if ((code < 0x20 && ch !== '\t') || code === 0x7f) {
        this.error('invalid control character in multiline basic string')
      }
      out += ch
      this.advance()
    }
  }

  private parseMultilineLiteralString(): string {
    this.advance(3)
    this.trimFirstNewline()
    let out = ''
    for (;;) {
      if (this.eof()) this.error('unterminated multiline literal string')
      const ch = this.peek()
      if (ch === "'") {
        let run = 0
        while (this.peek(run) === "'") run += 1
        if (run >= 3) {
          if (run > 5) this.error('too many consecutive quotes in multiline literal string')
          out += "'".repeat(run - 3)
          this.advance(run)
          return out
        }
        out += "''".slice(0, run)
        this.advance(run)
        continue
      }
      if (ch === '\r') {
        if (this.peek(1) !== '\n') this.error('bare carriage return in multiline literal string')
        out += '\n'
        this.advance(2)
        continue
      }
      if (ch === '\n') {
        out += '\n'
        this.advance()
        continue
      }
      const code = ch.charCodeAt(0)
      if ((code < 0x20 && ch !== '\t') || code === 0x7f) {
        this.error('invalid control character in multiline literal string')
      }
      out += ch
      this.advance()
    }
  }

  private trimFirstNewline(): void {
    if (this.peek() === '\n') this.advance()
    else if (this.peek() === '\r' && this.peek(1) === '\n') this.advance(2)
  }

  private parseArray(): TomlValue[] {
    this.advance()
    const values: TomlValue[] = []
    for (;;) {
      this.skipArrayTrivia()
      if (this.eof()) this.error('unterminated array')
      if (this.peek() === ']') {
        this.advance()
        return values
      }
      values.push(this.parseValue().value)
      this.skipArrayTrivia()
      if (this.peek() === ',') {
        this.advance()
        continue
      }
      if (this.peek() === ']') {
        this.advance()
        return values
      }
      this.error('expected "," or "]" in array')
    }
  }

  private parseInlineTable(): TomlTable {
    this.advance()
    const table = createTable()
    this.skipInlineWhitespace()
    if (this.peek() === '}') {
      this.advance()
      this.sealed.add(table)
      return table
    }
    for (;;) {
      const keyParts = this.parseKeyPath()
      this.skipInlineWhitespace()
      if (this.peek() !== '=') this.error('expected "=" in inline table')
      this.advance()
      this.skipInlineWhitespace()
      const parsed = this.parseValue()
      this.assignValue(table, keyParts, parsed.value, [], this.pos, false)
      this.skipInlineWhitespace()
      if (this.peek() === ',') {
        this.advance()
        this.skipInlineWhitespace()
        if (this.peek() === '}') this.error('trailing comma is not allowed in an inline table')
        continue
      }
      if (this.peek() === '}') {
        this.advance()
        break
      }
      this.error('expected "," or "}" in inline table')
    }
    this.sealed.add(table)
    return table
  }

  private isValueDelimiter(at: number): boolean {
    if (at >= this.text.length) return true
    const ch = this.text[at] as string
    return (
      ch === ' ' ||
      ch === '\t' ||
      ch === '\n' ||
      ch === '\r' ||
      ch === ',' ||
      ch === ']' ||
      ch === '}' ||
      ch === '#'
    )
  }

  private parseBareValue(): { value: TomlValue; kind: TomlAssignment['valueKind'] } {
    const rest = this.text.slice(this.pos)
    const dateMatch = DATE_TIME_PATTERN.exec(rest)
    if (dateMatch && this.isValueDelimiter(this.pos + dateMatch[0].length)) {
      const token = dateMatch[0]
      validateDateTimeToken(token, (message) => this.error(message))
      this.advance(token.length)
      return { value: new TomlDate(token), kind: 'date' }
    }
    const start = this.pos
    while (!this.eof() && !this.isValueDelimiter(this.pos)) this.advance()
    const token = this.text.slice(start, this.pos)
    if (token.length === 0) this.error('expected a value')
    if (token === 'true') return { value: true, kind: 'boolean' }
    if (token === 'false') return { value: false, kind: 'boolean' }
    if (token === 'inf' || token === '+inf') return { value: Infinity, kind: 'number' }
    if (token === '-inf') return { value: -Infinity, kind: 'number' }
    if (token === 'nan' || token === '+nan' || token === '-nan') {
      return { value: Number.NaN, kind: 'number' }
    }
    if (HEX_INT.test(token))
      return { value: Number.parseInt(token.slice(2).replace(/_/g, ''), 16), kind: 'number' }
    if (OCT_INT.test(token))
      return { value: Number.parseInt(token.slice(2).replace(/_/g, ''), 8), kind: 'number' }
    if (BIN_INT.test(token))
      return { value: Number.parseInt(token.slice(2).replace(/_/g, ''), 2), kind: 'number' }
    if (DEC_INT.test(token)) return { value: Number(token.replace(/_/g, '')), kind: 'number' }
    if (FLOAT_PATTERN.test(token) && /[.eE]/.test(token)) {
      return { value: Number(token.replace(/_/g, '')), kind: 'number' }
    }
    this.error(`invalid value "${token}"`)
  }
}

export function parseTomlDocument(text: string): TomlDocument {
  return new Parser(text).parse()
}

/**
 * Strictly decode raw bytes as UTF-8, throwing on invalid byte sequences
 * (including UTF-8-encoded surrogates, overlong encodings and truncated or
 * lone continuation bytes). A leading BOM is preserved so callers can apply
 * their native parser's BOM semantics instead of silently stripping it.
 */
export function decodeUtf8Strict(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
}

/**
 * Strictly decode a TOML file's bytes as UTF-8 before parsing. Invalid byte
 * sequences (including UTF-8-encoded surrogates and overlong encodings) are
 * rejected while a leading BOM is preserved so the parser can reject it, just
 * like a UTF-8 string passed to tomllib.
 */
export function decodeTomlUtf8(bytes: Uint8Array): string {
  try {
    return decodeUtf8Strict(bytes)
  } catch {
    throw new TomlError('file is not valid UTF-8', 1, 1)
  }
}

/**
 * Strict structural equality for parsed TOML values vs the desired JSON-ish
 * client snippet. Object key order is ignored; arrays are ordered.
 */
export function tomlValuesEqual(left: unknown, right: unknown): boolean {
  if (left instanceof TomlDate || right instanceof TomlDate) {
    return left instanceof TomlDate && right instanceof TomlDate && left.raw === right.raw
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) return false
    if (left.length !== right.length) return false
    return left.every((item, index) => tomlValuesEqual(item, right[index]))
  }
  if (isTomlTable(left) || isTomlTable(right)) {
    if (!isTomlTable(left) || !isTomlTable(right)) return false
    const leftKeys = Object.keys(left).sort()
    const rightKeys = Object.keys(right).sort()
    if (leftKeys.length !== rightKeys.length) return false
    if (!leftKeys.every((key, index) => key === rightKeys[index])) return false
    return leftKeys.every((key) => tomlValuesEqual(left[key], right[key]))
  }
  if (typeof left === 'number' && typeof right === 'number') {
    if (Number.isNaN(left) || Number.isNaN(right)) return Number.isNaN(left) && Number.isNaN(right)
  }
  return left === right
}
