// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { describe, expect, test } from 'vitest'
import type { BuildIdentity, ResolvedEntry, RunEntry } from '../../shared/types'
import {
  entryAddressForBuild,
  entryAddressForBuildTarget,
  entryResolutionProblem,
  entryWarningProblem,
  parseC64BasicSysStartup,
  resolveEntryPoint,
  type BasicSysParseResult
} from './entryPoint'

function lineBody(
  lineNumber: number,
  targetText: string,
  options: {
    leadingSpaces?: number
    afterTokenSpaces?: number
    trailingSpaces?: number
    terminator?: number
    rawAfterToken?: number[]
  } = {}
): Buffer {
  const bytes: number[] = [lineNumber & 0xff, (lineNumber >>> 8) & 0xff]
  for (let i = 0; i < (options.leadingSpaces ?? 0); i += 1) bytes.push(0x20)
  bytes.push(0x9e)
  if (options.rawAfterToken !== undefined) {
    bytes.push(...options.rawAfterToken)
  } else {
    for (let i = 0; i < (options.afterTokenSpaces ?? 0); i += 1) bytes.push(0x20)
    for (const char of Buffer.from(targetText, 'ascii')) bytes.push(char)
    for (let i = 0; i < (options.trailingSpaces ?? 0); i += 1) bytes.push(0x20)
    bytes.push(options.terminator ?? 0x00)
  }
  return Buffer.from(bytes)
}

function makeStubPrg(
  body: Buffer,
  options: {
    loadAddress?: number
    nextPointer?: number
    endPointer?: number
    afterEnd?: Buffer | number[]
    totalPayloadLength?: number
  } = {}
): Buffer {
  const loadAddress = options.loadAddress ?? 0x0801
  const nextLine = loadAddress + 2 + body.length
  const nextPointer = options.nextPointer ?? nextLine
  const payload = Buffer.alloc(2 + body.length + 2)
  payload.writeUInt16LE(nextPointer, 0)
  body.copy(payload, 2)
  payload.writeUInt16LE(options.endPointer ?? 0, 2 + body.length)
  const afterEnd = Buffer.from(options.afterEnd ?? Buffer.alloc(32, 0xea))
  const combined = Buffer.concat([payload, afterEnd])
  const finalPayload =
    options.totalPayloadLength !== undefined
      ? (() => {
          const resized = Buffer.alloc(options.totalPayloadLength, 0xea)
          combined.copy(resized, 0, 0, Math.min(resized.length, combined.length))
          return resized
        })()
      : combined
  const header = Buffer.alloc(2)
  header.writeUInt16LE(loadAddress, 0)
  return Buffer.concat([header, finalPayload])
}

function validStub(
  target = '2061',
  options: {
    lineNumber?: number
    leadingSpaces?: number
    afterTokenSpaces?: number
    trailingSpaces?: number
    afterEnd?: Buffer | number[]
    totalPayloadLength?: number
  } = {}
): Buffer {
  return makeStubPrg(
    lineBody(options.lineNumber ?? 1991, target, {
      leadingSpaces: options.leadingSpaces,
      afterTokenSpaces: options.afterTokenSpaces,
      trailingSpaces: options.trailingSpaces
    }),
    {
      afterEnd: options.afterEnd,
      totalPayloadLength: options.totalPayloadLength
    }
  )
}

function plainPrg(payload: Buffer, loadAddress = 0x0801): Buffer {
  const header = Buffer.alloc(2)
  header.writeUInt16LE(loadAddress, 0)
  return Buffer.concat([header, payload])
}

function resolve(
  overrides: Partial<Parameters<typeof resolveEntryPoint>[0]> = {}
): ReturnType<typeof resolveEntryPoint> {
  return resolveEntryPoint({
    machine: 'c64',
    entryFile: '/project/main.asm',
    prgBytes: validStub(),
    labels: {},
    ...overrides
  })
}

describe('parseC64BasicSysStartup classification and parser', () => {
  test('non-C64, too-short, wrong load address and empty payload follow classification order', () => {
    expect(parseC64BasicSysStartup(validStub(), 'vic20')).toEqual({
      reason: 'not-applicable',
      warnings: []
    })
    const short = parseC64BasicSysStartup(Buffer.from([0x01]), 'c64')
    expect(short.reason).toBe('malformed')
    expect(short.warnings).toHaveLength(1)

    expect(parseC64BasicSysStartup(plainPrg(Buffer.alloc(10, 0xea), 0x0802), 'c64')).toEqual({
      reason: 'not-applicable',
      warnings: []
    })
    expect(parseC64BasicSysStartup(plainPrg(Buffer.alloc(0)), 'c64')).toEqual({
      reason: 'not-applicable',
      warnings: []
    })
  })

  test('normal $0801 machine code without a first-line SYS token is not-applicable without warnings', () => {
    const prg = plainPrg(Buffer.from([0x0b, 0x08, 0x0a, 0x00, 0xa9, 0x00, 0x60]))
    expect(parseC64BasicSysStartup(prg, 'c64')).toEqual({
      reason: 'not-applicable',
      warnings: []
    })
    const tooShortHeader = parseC64BasicSysStartup(plainPrg(Buffer.from([1, 2])), 'c64')
    expect(tooShortHeader).toEqual({ reason: 'not-applicable', warnings: [] })
  })

  test('PRG payload overflow is malformed', () => {
    const header = Buffer.from([0x01, 0x08])
    const payload = Buffer.alloc(0xf800, 0x00)
    const result = parseC64BasicSysStartup(Buffer.concat([header, payload]), 'c64')
    expect(result.reason).toBe('malformed')
    expect(result.warnings[0]).toMatch(/overflows/i)
  })

  test('accepts valid stubs with arbitrary line numbers, spaces and no space after $9E', () => {
    const cases: Array<[number, Buffer]> = [
      [10, validStub('2061', { lineNumber: 10 })],
      [1991, validStub('2061', { lineNumber: 1991 })],
      [63999, validStub('2061', { lineNumber: 63999 })],
      [10, validStub('2061', { afterTokenSpaces: 1 })],
      [10, validStub('2061', { leadingSpaces: 3 })],
      [10, validStub('2061', { trailingSpaces: 2 })],
      [10, validStub('2061', { leadingSpaces: 2, afterTokenSpaces: 2, trailingSpaces: 2 })]
    ]
    for (const [lineNumber, prg] of cases) {
      const result = parseC64BasicSysStartup(prg, 'c64')
      expect(result, `line ${lineNumber}`).toMatchObject({
        reason: 'found',
        address: 2061,
        warnings: []
      })
    }
  })

  test('accepts opaque machine code after the end marker without parsing it', () => {
    const afterEnd = Buffer.from([0x00, 0x00, 0x9e, 0x32, 0x30, 0x36, 0x31, 0x00, 0xff])
    const prg = validStub('2061', { afterEnd })
    const result = parseC64BasicSysStartup(prg, 'c64')
    expect(result).toMatchObject({ reason: 'found', address: 2061, warnings: [] })
  })

  test('rejects malformed structural chains and decimal syntax', () => {
    const malformedCases: Array<[string, Buffer]> = [
      [
        'line number over 63999',
        makeStubPrg(lineBody(64000, '2061'), { afterEnd: Buffer.alloc(4) })
      ],
      [
        'next pointer mismatch',
        makeStubPrg(lineBody(10, '2061'), { nextPointer: 0x0801 })
      ],
      [
        'missing terminator',
        makeStubPrg(
          lineBody(10, '', { rawAfterToken: [...Buffer.from('2061'), 0x20, 0x20] }),
          { afterEnd: Buffer.alloc(0) }
        )
      ],
      [
        'truncated end marker',
        (() => {
          const prg = validStub('2061')
          return prg.subarray(0, 2 + 2 + lineBody(1991, '2061').length + 1)
        })()
      ],
      [
        'missing end marker',
        (() => {
          const prg = validStub('2061')
          return prg.subarray(0, 2 + 2 + lineBody(1991, '2061').length)
        })()
      ],
      [
        'leading zero',
        makeStubPrg(lineBody(10, '02061'), { afterEnd: Buffer.alloc(32) })
      ],
      [
        'value above 65535',
        makeStubPrg(lineBody(10, '65536'), { afterEnd: Buffer.alloc(32) })
      ],
      [
        'missing digits before terminator',
        makeStubPrg(lineBody(10, '', { rawAfterToken: [0x00] }), { afterEnd: Buffer.alloc(32) })
      ],
      [
        'end pointer outside payload',
        makeStubPrg(lineBody(10, '2061'), { endPointer: 0xffff, afterEnd: Buffer.alloc(4) })
      ],
      [
        'truncated first line after SYS token',
        Buffer.concat([
          Buffer.from([0x01, 0x08]),
          Buffer.from([0x08, 0x08, 0x0a, 0x00, 0x9e])
        ])
      ]
    ]
    for (const [label, prg] of malformedCases) {
      const result = parseC64BasicSysStartup(prg, 'c64')
      expect(result.reason, label).toBe('malformed')
      expect(result.warnings.length, label).toBeGreaterThan(0)
    }
  })

  test('rejects expressions, extra statements, leading signs and multi-line stubs as unsupported', () => {
    const unsupportedCases: Array<[string, Buffer]> = [
      ['negative sign', makeStubPrg(lineBody(10, '-2061'), { afterEnd: Buffer.alloc(32) })],
      ['plus sign', makeStubPrg(lineBody(10, '+2061'), { afterEnd: Buffer.alloc(32) })],
      ['parenthesized expression', makeStubPrg(lineBody(10, '(2061)'), { afterEnd: Buffer.alloc(32) })],
      ['variable expression', makeStubPrg(lineBody(10, 'A'), { afterEnd: Buffer.alloc(32) })],
      ['arithmetic expression after digits', makeStubPrg(lineBody(10, '2061+1'), { afterEnd: Buffer.alloc(32) })],
      [
        'colon extra statement',
        makeStubPrg(
          Buffer.concat([
            lineBody(10, '', { rawAfterToken: [...Buffer.from('2061:PRINT')] }),
            Buffer.from([0x00])
          ]),
          { afterEnd: Buffer.alloc(32) }
        )
      ],
      [
        'multi-line startup with malformed second line',
        makeStubPrg(lineBody(10, '2061'), { endPointer: 0x0810, afterEnd: Buffer.alloc(32) })
      ]
    ]
    for (const [label, prg] of unsupportedCases) {
      const result = parseC64BasicSysStartup(prg, 'c64')
      expect(result.reason, label).toBe('unsupported')
      expect(result.warnings.length, label).toBeGreaterThan(0)
    }
  })

  test('target boundaries classify out-of-payload and single-zero rule is accepted as out-of-payload', () => {
    const mid = parseC64BasicSysStartup(validStub('2061'), 'c64')
    expect(mid).toMatchObject({ reason: 'found', address: 2061 })

    // 2049 ($0801) is the first payload byte, so it is inside; below it is out.
    expect(parseC64BasicSysStartup(validStub('2049'), 'c64')).toMatchObject({
      reason: 'found',
      address: 2049
    })
    expect(parseC64BasicSysStartup(validStub('2048'), 'c64').reason).toBe('out-of-payload')

    // The target 2061 is the last byte when payload stops right after the code byte.
    const body = lineBody(1991, '2061')
    const exactLength = 2 + body.length + 2 + 1
    expect(
      parseC64BasicSysStartup(validStub('2061', { totalPayloadLength: exactLength }), 'c64')
    ).toMatchObject({ reason: 'found', address: 2061 })
    expect(
      parseC64BasicSysStartup(validStub('2061', { totalPayloadLength: exactLength - 1 }), 'c64')
        .reason
    ).toBe('out-of-payload')

    expect(parseC64BasicSysStartup(validStub('0'), 'c64').reason).toBe('out-of-payload')
  })

  test('On the Run-style 1991 SYS 2061 layout parses and accepts trailing data', () => {
    // 1991 = $07c7, no space after $9e, code begins at 2061 ($080d).
    const prg = makeStubPrg(
      Buffer.concat([
        Buffer.from([0xc7, 0x07, 0x9e]),
        Buffer.from('2061', 'ascii'),
        Buffer.from([0x00])
      ]),
      { afterEnd: Buffer.alloc(0x200, 0x42) }
    )
    expect(parseC64BasicSysStartup(prg, 'c64')).toMatchObject({
      reason: 'found',
      address: 2061
    })
  })
})

describe('resolveEntryPoint precedence and explicit errors', () => {
  const prg = validStub('2061')
  const labels = { patchCoordinateSources: 0x09c0, gameEntry: 2061 }

  test('explicit address and explicit label win, then main, then BASIC SYS, then first label', () => {
    const explicitAddress = resolve({ prgBytes: prg, labels, runEntry: { kind: 'address', address: 2061 } })
    expect(explicitAddress).toEqual({
      ok: true,
      entry: { address: 2061, source: 'explicit-address', warnings: [] }
    })

    const explicitLabel = resolve({ prgBytes: prg, labels, runEntry: { kind: 'label', label: 'gameEntry' } })
    expect(explicitLabel).toEqual({
      ok: true,
      entry: { address: 2061, source: 'explicit-label', warnings: [] }
    })

    const withMain = { ...labels, main: 0x0810 }
    const main = resolve({ prgBytes: prg, labels: withMain })
    expect(main).toMatchObject({ ok: true, entry: { address: 0x0810, source: 'main', warnings: [] } })

    const basic = resolve({ prgBytes: prg, labels })
    expect(basic).toMatchObject({
      ok: true,
      entry: { address: 2061, source: 'basic-sys', warnings: [] }
    })

    const plain = plainPrg(Buffer.alloc(0x200, 0xea))
    const first = resolve({ prgBytes: plain, labels })
    expect(first.ok).toBe(true)
    if (!first.ok) throw new Error('unexpected')
    expect(first.entry).toMatchObject({ address: 0x09c0, source: 'first-label' })
    expect(first.entry.warnings).toHaveLength(1)
    expect(first.entry.warnings[0]).toMatch(/runEntry/)
  })

  test('label ordering independence: main need not be first and BASIC ignores an earlier label', () => {
    const labels = { unrelated: 0x09c0, main: 0x0910, gameEntry: 2061 }
    expect(resolve({ prgBytes: prg, labels })).toMatchObject({
      ok: true,
      entry: { address: 0x0910, source: 'main' }
    })
    const basicLabels = { unrelated: 0x09c0, gameEntry: 2061 }
    expect(resolve({ prgBytes: prg, labels: basicLabels })).toMatchObject({
      ok: true,
      entry: { address: 2061, source: 'basic-sys' }
    })
  })

  test('explicit errors never fall back', () => {
    expect(
      resolve({ prgBytes: prg, labels, runEntry: { kind: 'label', label: 'missing' } })
    ).toEqual({
      ok: false,
      error: {
        code: 'explicit-label-missing',
        file: '/project/main.asm',
        message: expect.stringContaining('missing')
      }
    })
    expect(
      resolve({ prgBytes: prg, labels, runEntry: { kind: 'address', address: -1 } })
    ).toMatchObject({ ok: false, error: { code: 'explicit-address-invalid' } })
    expect(
      resolve({ prgBytes: prg, labels, runEntry: { kind: 'address', address: 1.5 } })
    ).toMatchObject({ ok: false, error: { code: 'explicit-address-invalid' } })
    expect(
      resolve({ prgBytes: prg, labels, runEntry: { kind: 'address', address: 70000 } })
    ).toMatchObject({ ok: false, error: { code: 'explicit-address-invalid' } })
    expect(
      resolve({ prgBytes: prg, labels, runEntry: { kind: 'address', address: 0x0800 } })
    ).toMatchObject({ ok: false, error: { code: 'explicit-address-outside-payload' } })
    expect(
      resolve({
        prgBytes: prg,
        labels: { ...labels, tail: 0xffff },
        runEntry: { kind: 'label', label: 'tail' }
      })
    ).toMatchObject({ ok: false, error: { code: 'explicit-address-outside-payload' } })
  })

  test('payload overflow with an explicit entry is a PRG error, not a fallback', () => {
    const bad = Buffer.concat([Buffer.from([0xff, 0xff]), Buffer.alloc(4, 0x00)])
    expect(
      resolve({ prgBytes: bad, labels, runEntry: { kind: 'address', address: 2061 } })
    ).toMatchObject({ ok: false, error: { code: 'prg-unreadable' } })
  })

  test('.bas returns autostart and rejects any runEntry', () => {
    const ok = resolveEntryPoint({
      machine: 'c64',
      entryFile: '/project/main.bas',
      prgBytes: plainPrg(Buffer.alloc(4)),
      labels: { main: 0x0801 },
      runEntry: undefined
    })
    expect(ok).toEqual({
      ok: true,
      entry: { address: null, source: 'autostart', warnings: [] }
    })
    const rejected = resolveEntryPoint({
      machine: 'c64',
      entryFile: '/project/main.bas',
      prgBytes: plainPrg(Buffer.alloc(4)),
      labels: {},
      runEntry: { kind: 'address', address: 0x0801 }
    })
    expect(rejected).toMatchObject({
      ok: false,
      error: { code: 'bas-run-entry-incompatible', file: '/project/main.bas' }
    })
  })

  test('malformed, unsupported and out-of-payload BASIC stubs warn and fall through', () => {
    const plainPayload = plainPrg(Buffer.alloc(0x200, 0xea))
    const malformed = parseC64BasicSysStartup(Buffer.from([0x01]), 'c64') as BasicSysParseResult
    expect(malformed.reason).toBe('malformed')

    const outOfPayloadPrg = validStub('0')
    const out = resolve({
      prgBytes: outOfPayloadPrg,
      labels: { start: 0x0801 }
    })
    expect(out.ok).toBe(true)
    if (!out.ok) throw new Error('unexpected')
    expect(out.entry).toMatchObject({
      address: 0x0801,
      source: 'first-label',
      basicSysReason: 'out-of-payload'
    })
    expect(out.entry.warnings.some((warning) => /out-of-payload|outside/i.test(warning))).toBe(true)

    const unsupported = resolve({
      prgBytes: makeStubPrg(lineBody(10, '-1'), { afterEnd: Buffer.alloc(32) }),
      labels: { start: 0x0801 }
    })
    expect(unsupported.ok).toBe(true)
    if (!unsupported.ok) throw new Error('unexpected')
    expect(unsupported.entry.basicSysReason).toBe('unsupported')
    expect(unsupported.entry.warnings.join(' ')).toMatch(/unsupported/i)

    const malformedPrg = resolve({ prgBytes: Buffer.from([0x01]), labels: { start: 0x0801 } })
    expect(malformedPrg.ok).toBe(true)
    if (!malformedPrg.ok) throw new Error('unexpected')
    expect(malformedPrg.entry).toMatchObject({ source: 'first-label', basicSysReason: 'malformed' })

    const plain = resolve({ prgBytes: plainPayload, labels: {} })
    expect(plain).toEqual({
      ok: true,
      entry: { address: null, source: 'autostart', warnings: [] }
    })
  })

  test('main and first-label outside payload preserve selection with warnings', () => {
    const labels = { main: 0x1234 }
    const main = resolve({ prgBytes: plainPrg(Buffer.alloc(8)), labels })
    expect(main.ok).toBe(true)
    if (!main.ok) throw new Error('unexpected')
    expect(main.entry).toMatchObject({ address: 0x1234, source: 'main' })
    expect(main.entry.warnings[0]).toMatch(/outside.*payload/i)

    const first = resolve({
      prgBytes: plainPrg(Buffer.alloc(8)),
      labels: { start: 0x1234 }
    })
    expect(first.ok).toBe(true)
    if (!first.ok) throw new Error('unexpected')
    expect(first.entry.address).toBe(0x1234)
    expect(first.entry.warnings.length).toBeGreaterThanOrEqual(2)
    expect(first.entry.warnings.join(' ')).toMatch(/runEntry/)
    expect(first.entry.warnings.join(' ')).toMatch(/outside.*payload/i)
  })

  test('problem conversion preserves deterministic entry prefix and file/line', () => {
    expect(
      entryResolutionProblem({
        code: 'explicit-label-missing',
        message: 'missing label',
        file: '/p/main.asm'
      })
    ).toEqual({
      severity: 'error',
      file: '/p/main.asm',
      line: 1,
      message: 'entry: missing label'
    })
    expect(entryWarningProblem('/p/main.asm', 'warn')).toEqual({
      severity: 'warning',
      file: '/p/main.asm',
      line: 1,
      message: 'entry: warn'
    })
  })
})

describe('shared consumer entry helper', () => {
  const identity = (entryAddress?: number): BuildIdentity => ({
    schemaVersion: 1,
    buildId: 'b'.repeat(64),
    prgSha256: 'a'.repeat(64),
    prgBytes: 5,
    loadAddress: 0x0801,
    payloadLength: 3,
    entryFile: 'main.asm',
    machine: 'c64',
    toolchain: '64tass',
    ...(entryAddress !== undefined ? { entryAddress } : {}),
    createdAt: '2026-01-01T00:00:00.000Z',
    serverVersion: '4.0.2'
  })

  test('fresh resolvedEntry works without an artifact store and rejects identity mismatch', () => {
    const resolvedEntry: ResolvedEntry = {
      address: 0x0810,
      source: 'main',
      warnings: ['w']
    }
    expect(entryAddressForBuild({ resolvedEntry })).toEqual({
      address: 0x0810,
      warnings: ['w']
    })
    expect(() =>
      entryAddressForBuild({ resolvedEntry, identity: identity(undefined) })
    ).toThrow(/inconsistent/i)
  })

  test('stored identity entryAddress is authoritative without legacy warnings', () => {
    expect(
      entryAddressForBuild({ identity: identity(0x0810), labels: { main: 0x0900 } })
    ).toEqual({ address: 0x0810, warnings: [] })
  })

  test('legacy identity without entryAddress warns on main/first-label fallback', () => {
    const result = entryAddressForBuild({
      identity: identity(),
      labels: { main: 0x0810, other: 0x0820 }
    })
    expect(result.address).toBe(0x0810)
    expect(result.warnings).toHaveLength(1)
    expect(result.warnings[0]).toMatch(/legacy/i)
    expect(entryAddressForBuild({ identity: identity(), labels: {} })).toEqual({
      address: undefined,
      warnings: []
    })
    expect(
      entryAddressForBuildTarget(identity(0x0802), { start: 0x0801 }, {
        ok: true,
        problems: [],
        artifacts: { build: identity(0x0802) },
        resolvedEntry: { address: 0x0802, source: 'main', warnings: [] }
      })
    ).toEqual({ address: 0x0802, warnings: [] })
  })

  test('.bas never produces a direct SYS address even if an identity has entryAddress', () => {
    expect(entryAddressForBuild({ entryFile: 'main.bas', identity: identity(0x0810) })).toEqual({
      address: undefined,
      warnings: []
    })
    expect(entryAddressForBuild({ entryFile: 'main.asm' })).toEqual({
      address: undefined,
      warnings: []
    })
    const runEntry: RunEntry = { kind: 'address', address: 0x0810 }
    expect(runEntry.address).toBe(0x0810)
  })
})
