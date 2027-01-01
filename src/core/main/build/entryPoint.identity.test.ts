// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { describe, expect, test } from 'vitest'
import {
  buildRequestSchema,
  buildResultSchema,
  buildIdentitySchema,
  resolvedEntrySchema,
  runEntrySchema
} from '../../shared/types'
import { validateBuildIdentityObject } from '../vice/buildStore'
import { resolveEntryPoint } from './entryPoint'
import { buildIdManifest, computeBuildIdentity, type BuildIdFields } from './identity'

function scaffoldLikePrg(): Buffer {
  // 10 SYS 2064 stub at $0801, three padding bytes, code at $0810.
  const stub = Buffer.from([
    0x0b,
    0x08,
    0x0a,
    0x00,
    0x9e,
    0x32,
    0x30,
    0x36,
    0x34,
    0x00,
    0x00,
    0x00
  ])
  const padding = Buffer.alloc(3, 0x00)
  const code = Buffer.from([0xa9, 0x00, 0x8d, 0x20, 0xd0, 0x60])
  return Buffer.concat([Buffer.from([0x01, 0x08]), stub, padding, code])
}

const PRG = scaffoldLikePrg()
const LABELS = { unrelated: 0x0814, main: 0x0810, gameEntry: 0x0810 }

function resolvedAddressFor(
  mechanism: 'explicit-label' | 'explicit-address' | 'main' | 'basic-sys'
): number {
  const common = {
    machine: 'c64' as const,
    entryFile: 'main.asm',
    prgBytes: PRG
  }
  const result =
    mechanism === 'explicit-label'
      ? resolveEntryPoint({ ...common, labels: LABELS, runEntry: { kind: 'label', label: 'gameEntry' } })
      : mechanism === 'explicit-address'
        ? resolveEntryPoint({ ...common, labels: LABELS, runEntry: { kind: 'address', address: 0x0810 } })
        : mechanism === 'main'
          ? resolveEntryPoint({ ...common, labels: LABELS })
          : resolveEntryPoint({ ...common, labels: { unrelated: 0x0814, gameEntry: 0x0810 } })
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error('resolution failed')
  expect(result.entry.address).toBe(0x0810)
  return result.entry.address as number
}

function identityFor(
  entryAddress: number | undefined,
  overrides: {
    prg?: Buffer
    labels?: Record<string, number>
    entryFile?: string
    machine?: 'c64' | 'c128'
    toolchain?: '64tass' | 'acme'
  } = {}
) {
  return computeBuildIdentity({
    projectDir: '/project',
    entryFile: overrides.entryFile ?? 'main.asm',
    machine: overrides.machine ?? 'c64',
    toolchain: overrides.toolchain ?? '64tass',
    prg: overrides.prg ?? PRG,
    labels: overrides.labels ?? LABELS,
    ...(entryAddress !== undefined ? { entryAddress } : {}),
    createdAt: '2026-01-01T00:00:00.000Z',
    serverVersion: '4.0.2'
  })
}

describe('BuildIdentity entry determinism', () => {
  test('equivalent entry mechanisms with the same effective address produce the same identity', () => {
    const addresses = (
      ['explicit-label', 'explicit-address', 'main', 'basic-sys'] as const
    ).map((mechanism) => resolvedAddressFor(mechanism))
    const identities = addresses.map((address) => identityFor(address))
    for (const identity of identities) {
      expect(identity.buildId).toBe(identities[0]?.buildId)
      expect(identity.prgSha256).toBe(identities[0]?.prgSha256)
      expect(identity.labelsSha256).toBe(identities[0]?.labelsSha256)
      expect(identity.entryAddress).toBe(0x0810)
      expect(identity.schemaVersion).toBe(1)
    }
  })

  test('changing only the resolved address changes buildId but not PRG or label hashes', () => {
    const first = identityFor(0x0810)
    const second = identityFor(0x0812)
    expect(second.buildId).not.toBe(first.buildId)
    expect(second.prgSha256).toBe(first.prgSha256)
    expect(second.labelsSha256).toBe(first.labelsSha256)
  })

  test('changing resolution configuration alone cannot alter hashes when inputs and address are equal', () => {
    const viaMain = identityFor(0x0810)
    const viaBasic = identityFor(0x0810, { labels: { unrelated: 0x0814, gameEntry: 0x0810 } })
    expect(viaBasic.buildId).not.toBe(viaMain.buildId) // labels changed, as before
    expect(viaBasic.prgSha256).toBe(viaMain.prgSha256)

    const sameInputsAgain = identityFor(0x0810)
    expect(sameInputsAgain.buildId).toBe(viaMain.buildId)
    expect(sameInputsAgain.labelsSha256).toBe(viaMain.labelsSha256)
  })

  test('changing labels or source path continues to affect buildId through the existing fields', () => {
    const base = identityFor(0x0810)
    const differentLabels = identityFor(0x0810, { labels: { ...LABELS, extra: 0x0812 } })
    expect(differentLabels.labelsSha256).not.toBe(base.labelsSha256)
    expect(differentLabels.buildId).not.toBe(base.buildId)

    const differentPath = identityFor(0x0810, { entryFile: 'src/other.asm' })
    expect(differentPath.entryFile).toBe('src/other.asm')
    expect(differentPath.buildId).not.toBe(base.buildId)
    expect(differentPath.prgSha256).toBe(base.prgSha256)
  })

  test('BuildIdFields and manifest schemaVersion remain unchanged', () => {
    const fields: BuildIdFields = {
      schemaVersion: 1,
      prgSha256: 'a'.repeat(64),
      prgBytes: 5,
      loadAddress: 0x0801,
      payloadLength: 3,
      entryFile: 'main.asm',
      machine: 'c64',
      toolchain: '64tass'
    }
    expect(JSON.parse(buildIdManifest(fields))).toEqual(fields)
    expect('resolvedEntry' in (JSON.parse(buildIdManifest(fields)) as object)).toBe(false)
  })

  test('legacy manifests without entryAddress remain valid and authoritative for consumers', () => {
    const legacy = identityFor(undefined)
    expect(buildIdentitySchema.parse(legacy)).toEqual(legacy)
    expect(validateBuildIdentityObject(legacy, 'legacy build')).toEqual(legacy)
    expect(legacy).not.toHaveProperty('entryAddress')
  })
})

describe('resolvedEntry and runEntry schema plumbing', () => {
  test('runEntry schema accepts strict label/address variants and rejects malformed shapes', () => {
    expect(runEntrySchema.parse({ kind: 'label', label: 'gameEntry' })).toEqual({
      kind: 'label',
      label: 'gameEntry'
    })
    expect(runEntrySchema.parse({ kind: 'address', address: 2061 })).toEqual({
      kind: 'address',
      address: 2061
    })
    for (const bad of [
      { kind: 'label', label: '' },
      { kind: 'label', label: '   ' },
      { kind: 'label', label: 'bad\nname' },
      { kind: 'label', label: 'x', address: 1 },
      { kind: 'label', label: 'x', extra: true },
      { kind: 'address', address: -1 },
      { kind: 'address', address: 65536 },
      { kind: 'address', address: 1.5 },
      { kind: 'address', address: 1, label: 'x' },
      { kind: 'other' }
    ]) {
      expect(runEntrySchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false)
    }
  })

  test('buildRequestSchema and buildResultSchema accept additive optional metadata', () => {
    const request = {
      projectDir: '/project',
      entryFile: '/project/main.asm',
      machine: 'c64',
      toolchain: '64tass'
    }
    expect(buildRequestSchema.parse(request)).toEqual(request)
    expect(
      buildRequestSchema.parse({ ...request, runEntry: { kind: 'address', address: 2061 } })
    ).toMatchObject({ runEntry: { kind: 'address', address: 2061 } })
    expect(buildRequestSchema.safeParse({ ...request, runEntry: { kind: 'bad' } }).success).toBe(
      false
    )

    const result = { ok: true, problems: [], artifacts: { prg: 'build/main.prg' } }
    expect(buildResultSchema.parse(result)).toEqual(result)
    const resolvedEntry = {
      address: 2061,
      source: 'basic-sys' as const,
      warnings: []
    }
    expect(resolvedEntrySchema.parse(resolvedEntry)).toEqual(resolvedEntry)
    expect(resolvedEntrySchema.parse({ ...resolvedEntry, address: null, source: 'autostart' })).toEqual({
      address: null,
      source: 'autostart',
      warnings: []
    })
    expect(buildResultSchema.parse({ ...result, resolvedEntry })).toMatchObject({ resolvedEntry })
    expect(
      resolvedEntrySchema.safeParse({ ...resolvedEntry, address: 70000 }).success
    ).toBe(false)
  })
})
