// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import { requireViceWhenDemanded } from '../../tests/helpers/viceCapability'
import { withViceLock } from '../../tests/helpers/viceLock'
import type { ToolPermission } from '../../shared/ai'
import type { BuildResult } from '../../shared/types'
import { computeBuildIdentity } from '../build/identity'
import { ArtifactStore } from './artifacts'
import { storeBuild } from './buildStore'
import { ViceSession } from './session'
import { runSpriteMuxCheck, type SpriteMuxDeps, type SpriteMuxResult } from './spriteMux'
import {
  decideSpriteMux,
  type RoleRule,
  type SpriteConfiguration,
  type SpriteDrop,
  type SpriteMuxDecisionInput,
  type SpriteMuxLimits
} from './spriteMuxModel'

const hasRealVice = await requireViceWhenDemanded()
const fixturePath = join(process.cwd(), 'tests/fixtures/v4/sprite-mux-risk.json')
const fixture = JSON.parse(readFileSync(fixturePath, 'utf8')) as SpriteRiskFixture

interface SpriteProgramFixture {
  source: string
  loadAddress: number
  runAddress: number
  labels: Record<string, number>
  bytes: number
  sha256: string
  prgHex: string
}

interface ExpectedMeasurement {
  samplesRequested: number
  samplesCollected: number
  missedStops: number
  complete: boolean
  writeTrace: {
    armed: number
    events?: number
    complete: boolean
    truncated: boolean
    pointerTracking: 'current-screen-address' | 'screen-base-changed'
  }
}

interface SpriteRiskCase {
  id: string
  program: keyof SpriteRiskFixture['programs']
  useRoles: boolean
  request: Record<string, unknown>
  expected: {
    status: string
    ok: boolean
    decision: string
    scope: string
    roleCoverage: string
    measurement: ExpectedMeasurement
    writeTraceEventMin?: number
    fallback: { recommended: boolean; recommendation: string; reasons?: string[] }
    fallbackReasons?: string[]
    warningPattern?: string
    limitationsPattern?: string
    exactSwap?: {
      slot: number
      line: number
      fromPointer: number
      toPointer: number
      toY: number
      coarse: boolean
      role: string
    }
    allSwapsCoarse?: boolean
  }
}

interface PolicyMatrixRow {
  id: string
  policy: SpriteMuxDecisionInput['policy']
  lineComplete?: boolean
  exactTrace?: boolean
  measurementComplete?: boolean
  roleCoverage?: SpriteMuxDecisionInput['roleCoverage']
  limits?: Partial<SpriteMuxLimits>
  summary?: Partial<SpriteMuxDecisionInput['summary']>
  hazards?: Array<{ kind: SpriteDrop['kind']; role: SpriteDrop['role'] }>
  cosmeticPriorityInversion?: boolean
  expected: {
    decision: string
    scope: string
    recommendation: string
    reasons?: string[]
    violations?: string[]
  }
}

interface SpriteRiskFixture {
  schemaVersion: number
  fixture: string
  license: string
  provenance: Record<string, unknown>
  roleRules: RoleRule[]
  programs: Record<'multiplexer' | 'stalePointer', SpriteProgramFixture>
  cases: SpriteRiskCase[]
  policyMatrix: PolicyMatrixRow[]
  limitations: string[]
  observations: Record<string, unknown>
}

function prgBytes(program: SpriteProgramFixture): Buffer {
  const bytes = Buffer.from(program.prgHex, 'hex')
  expect(bytes.length).toBe(program.bytes)
  expect(createHash('sha256').update(bytes).digest('hex')).toBe(program.sha256)
  expect(bytes.readUInt16LE(0)).toBe(program.loadAddress)
  return bytes
}

interface SpriteHarness {
  root: string
  sessions: ViceSession[]
  call: (request: unknown) => Promise<SpriteMuxResult>
  cleanup: () => Promise<void>
}

async function makeSpriteHarness(program: SpriteProgramFixture): Promise<SpriteHarness> {
  const root = mkdtempSync(join(tmpdir(), 'cs-sprite-mux-risk-'))
  const projectDir = join(root, 'project')
  mkdirSync(join(projectDir, 'build'), { recursive: true })
  writeFileSync(
    join(projectDir, 'commodore-studio.json'),
    JSON.stringify({
      schemaVersion: 1,
      name: 'sprite-mux-risk-fixture',
      machine: 'c64',
      toolchain: '64tass'
    })
  )
  const prg = prgBytes(program)
  writeFileSync(join(projectDir, 'build', 'main.prg'), prg)
  const store = new ArtifactStore({
    projectDir,
    root: join(root, 'artifacts'),
    projectWrite: false
  })
  const identity = computeBuildIdentity({
    projectDir,
    entryFile: 'main.asm',
    machine: 'c64',
    toolchain: '64tass',
    prg,
    labels: program.labels,
    entryAddress: program.runAddress,
    createdAt: '2026-01-01T00:00:00.000Z',
    serverVersion: '4.0.0'
  })
  const stored = await storeBuild(store, identity, prg, program.labels)
  const lastBuild: BuildResult = {
    ok: true,
    problems: [],
    artifacts: { prg: stored.prgPath, labels: program.labels, build: identity }
  }
  const sessions: ViceSession[] = []
  const permissions: ReadonlySet<ToolPermission> = new Set([
    'read',
    'write',
    'emulator-control',
    'emulator-write'
  ])
  const deps: SpriteMuxDeps = {
    store,
    projectDir,
    defaultVideoStandard: 'PAL',
    primary: { live: false, videoStandard: 'PAL' },
    lastBuild,
    serverVersion: '4.0.0',
    permissions,
    createSession: () => {
      const session = new ViceSession()
      sessions.push(session)
      return session
    }
  }
  return {
    root,
    sessions,
    call: (request) => runSpriteMuxCheck(request, deps) as Promise<SpriteMuxResult>,
    cleanup: async () => {
      for (const session of sessions) {
        await session.stop().catch(() => undefined)
      }
      rmSync(root, { recursive: true, force: true })
    }
  }
}

function assertSessionCleanup(sessions: ViceSession[]): void {
  for (const session of sessions) {
    expect(session.state).toBe('idle')
    expect(session.childPid).toBeUndefined()
    expect(session.breakpoints).toEqual([])
    expect(session.watchpoints).toEqual([])
    const internal = (session as unknown as { internalCheckpoints?: { list(): unknown[] } })
      .internalCheckpoints
    expect(internal?.list() ?? []).toEqual([])
  }
}

function checkCaseResult(result: SpriteMuxResult, expected: SpriteRiskCase['expected']): void {
  expect(result.tool).toBe('sprite_mux_check')
  expect(result.status).toBe(expected.status)
  expect(result.ok).toBe(expected.ok)
  expect(result.decision).toBe(expected.decision)
  expect(result.scope).toBe(expected.scope)
  expect(result.roleCoverage).toBe(expected.roleCoverage)
  expect(result.measurement.samplesRequested).toBe(expected.measurement.samplesRequested)
  expect(result.measurement.samplesCollected).toBe(expected.measurement.samplesCollected)
  expect(result.measurement.missedStops).toBe(expected.measurement.missedStops)
  expect(result.measurement.complete).toBe(expected.measurement.complete)
  expect(result.measurement.writeTrace).toMatchObject(expected.measurement.writeTrace)
  if (expected.writeTraceEventMin !== undefined) {
    expect(result.measurement.writeTrace.events).toBeGreaterThanOrEqual(expected.writeTraceEventMin)
  }
  expect(result.fallback.recommended).toBe(expected.fallback.recommended)
  expect(result.fallback.recommendation).toBe(expected.fallback.recommendation)
  if (expected.fallback.reasons !== undefined) {
    expect(result.fallback.reasons).toEqual(expected.fallback.reasons)
  }
  if (expected.fallbackReasons !== undefined) {
    expect(result.fallback.reasons).toEqual(expected.fallbackReasons)
  }
  if (expected.warningPattern !== undefined) {
    expect(result.warnings.join(' ')).toMatch(new RegExp(expected.warningPattern, 'i'))
  }
  if (expected.limitationsPattern !== undefined) {
    expect(result.measurement.limitations.join(' ')).toMatch(
      new RegExp(expected.limitationsPattern, 'i')
    )
  }
  if (expected.exactSwap !== undefined) {
    const swap = result.swaps.find(
      (entry) =>
        entry.slot === expected.exactSwap!.slot &&
        entry.line === expected.exactSwap!.line &&
        entry.to.pointer === expected.exactSwap!.toPointer
    )
    expect(swap).toBeDefined()
    expect(swap).toMatchObject({
      slot: expected.exactSwap.slot,
      line: expected.exactSwap.line,
      coarse: expected.exactSwap.coarse,
      role: expected.exactSwap.role,
      from: { pointer: expected.exactSwap.fromPointer },
      to: { pointer: expected.exactSwap.toPointer, y: expected.exactSwap.toY }
    })
    expect(swap?.pc).not.toBeNull()
  }
  if (expected.allSwapsCoarse === true) {
    expect(result.swaps.length).toBeGreaterThan(0)
    expect(
      result.swaps.every((entry) => entry.coarse && entry.cycle === 0 && entry.pc === null)
    ).toBe(true)
  }
}

describe('V4B sprite_mux_check portable fixture provenance', () => {
  test('fixture records original licensed source, exact PRG bytes/hashes and verdict expectations', () => {
    expect(fixture.schemaVersion).toBe(1)
    expect(fixture.fixture).toBe('sprite-mux-risk')
    expect(fixture.license).toBe('GPL-3.0-or-later')
    expect(fixture.provenance).toMatchObject({
      generatedPrgHex: true,
      sources: [
        'tests/fixtures/v4/sprite-mux-risk.asm',
        'tests/fixtures/v4/sprite-mux-risk-stale-pointer.asm'
      ]
    })
    for (const program of Object.values(fixture.programs)) {
      const sourcePath = join(process.cwd(), program.source)
      expect(existsSync(sourcePath)).toBe(true)
      expect(readFileSync(sourcePath, 'utf8')).toContain(
        'SPDX-License-Identifier: GPL-3.0-or-later'
      )
      expect(readFileSync(sourcePath, 'utf8')).toContain('No third-party code or assets')
      prgBytes(program)
    }
    expect(fixture.cases.map((entry) => entry.id)).toEqual([
      'exact-role-complete',
      'truncated-write-trace',
      'stale-pointer-base-mux-limits',
      'stale-pointer-base-observational',
      'line-only-mux-limits-inconclusive',
      'line-only-observational-honest-scope'
    ])
    expect(fixture.policyMatrix.length).toBeGreaterThanOrEqual(40)
    expect(fixture.observations.viceVersion).toBe('3.9')
  })
})

describe('V4B sprite_mux_check policy decision matrix (fixture rows)', () => {
  const baseConfig = (overrides: Partial<SpriteConfiguration> = {}): SpriteConfiguration => ({
    x: 100,
    y: 49,
    pointer: 1,
    dataAddress: 0x1000,
    expandX: false,
    expandY: false,
    multicolor: false,
    priority: false,
    enabled: true,
    widthPx: 24,
    heightPx: 21,
    visibleLineStart: 50,
    visibleLineEnd: 70,
    dataSha256: 'a'.repeat(64),
    ...overrides
  })
  const defaultLimits: SpriteMuxLimits = {
    maxHardwareSlotsPerLine: 8,
    maxVirtualSpritesPerLine: 8,
    maxSwapsPerFrame: 8,
    maxSwapWriteSpanCycles: null,
    requireRolesForFullProof: false
  }

  function matrixInput(row: PolicyMatrixRow): SpriteMuxDecisionInput {
    const summary: SpriteMuxDecisionInput['summary'] = {
      maxHardwareSlotsUsedPerLine: 0,
      maxProjectedVirtualDemandPerLine: 0,
      maxSwapsPerFrame: 0,
      maxSwapWriteSpanCycles: null,
      earlyOverwriteHazards: 0,
      overlappingRangeHazards: 0,
      unclassifiedDrops: 0,
      ...(row.summary ?? {})
    }
    const hazards: SpriteMuxDecisionInput['hazards'] = {
      earlyOverwrite: [],
      overlappingRange: [],
      lineDemandOverflow: [],
      unclassifiedDrops: []
    }
    const drops: SpriteDrop[] = []
    for (const [index, hazard] of (row.hazards ?? []).entries()) {
      const drop: SpriteDrop = {
        seq: index + 1,
        kind: hazard.kind,
        frame: 0,
        line: 50,
        cycle: null,
        slot: 0,
        role: hazard.role,
        remainingLines: hazard.kind === 'unclassified-drop' ? null : 10,
        from: baseConfig({ dataAddress: 0x1000 }),
        to: baseConfig({ dataAddress: 0x2000 }),
        detail: `fixture hazard ${hazard.kind}`
      }
      if (hazard.kind === 'early-overwrite') {
        hazards.earlyOverwrite.push(drop)
        summary.earlyOverwriteHazards += 1
      } else if (hazard.kind === 'overlapping-range') {
        hazards.overlappingRange.push(drop)
        summary.overlappingRangeHazards += 1
      } else if (hazard.kind === 'line-demand-overflow') {
        hazards.lineDemandOverflow.push(drop)
      } else if (hazard.kind === 'unclassified-drop') {
        hazards.unclassifiedDrops.push(drop)
        summary.unclassifiedDrops += 1
      }
      drops.push(drop)
    }
    let rules: RoleRule[] | undefined
    let observedConfigs: SpriteConfiguration[] | undefined
    let finalDrops = drops
    if (row.cosmeticPriorityInversion === true) {
      const high = baseConfig({ dataAddress: 0x1000, pointer: 1 })
      const low = baseConfig({ dataAddress: 0x2000, pointer: 2 })
      rules = [
        { name: 'high', role: 'cosmetic', priority: 9, addresses: [0x1000] },
        { name: 'low', role: 'cosmetic', priority: 1, addresses: [0x2000] }
      ]
      observedConfigs = [low]
      finalDrops = [
        {
          seq: 1,
          kind: 'early-overwrite',
          frame: 0,
          line: 50,
          cycle: null,
          slot: 0,
          role: 'cosmetic',
          remainingLines: 10,
          from: high,
          to: low,
          detail: 'fixture cosmetic priority inversion'
        }
      ]
    }
    return {
      policy: row.policy,
      limits: { ...defaultLimits, ...(row.limits ?? {}) },
      lineComplete: row.lineComplete ?? true,
      exactTrace: row.exactTrace ?? true,
      measurementComplete: row.measurementComplete ?? true,
      roleCoverage: row.roleCoverage ?? 'complete',
      summary,
      hazards,
      swaps: [],
      drops: finalDrops,
      violations: [],
      ...(rules !== undefined ? { rules } : {}),
      ...(observedConfigs !== undefined ? { observedConfigs } : {})
    }
  }

  test('covers every policy matrix row from the fixture with expected decision/scope/fallback', () => {
    for (const row of fixture.policyMatrix) {
      const result = decideSpriteMux(matrixInput(row))
      expect(result.decision, row.id).toBe(row.expected.decision)
      expect(result.scope, row.id).toBe(row.expected.scope)
      expect(result.fallback.recommendation, row.id).toBe(row.expected.recommendation)
      expect(result.fallback.recommended, row.id).toBe(row.expected.recommendation !== 'none')
      if (row.expected.reasons !== undefined) {
        expect(result.fallback.reasons, row.id).toEqual(row.expected.reasons)
      }
      if (row.expected.violations !== undefined) {
        expect(result.violations.map((entry) => entry.kind).sort(), row.id).toEqual(
          [...row.expected.violations].sort()
        )
      }
    }
  })
})

test.skipIf(!hasRealVice)(
  'real VICE runs the portable sprite mux fixture: complete roles GO, truncated/stale/line-only stay honest',
  async () => {
    await withViceLock('sprite_mux_check V4B real-VICE portable risk fixture', async () => {
      for (const fixtureCase of fixture.cases) {
        const harness = await makeSpriteHarness(fixture.programs[fixtureCase.program])
        try {
          const request = {
            ...fixtureCase.request,
            ...(fixtureCase.useRoles ? { roleRules: fixture.roleRules } : {})
          }
          const result = await harness.call(request)
          process.stdout.write(
            `[v4b-sprite-mux-risk] id=${fixtureCase.id} decision=${result.decision} scope=${result.scope} ` +
              `samples=${result.measurement.samplesCollected}/${result.measurement.samplesRequested} ` +
              `missed=${result.measurement.missedStops} complete=${result.measurement.complete} ` +
              `trace=${JSON.stringify(result.measurement.writeTrace)} ok=${result.ok}\n`
          )
          checkCaseResult(result, fixtureCase.expected)
          assertSessionCleanup(harness.sessions)
          expect(harness.sessions).toHaveLength(1)
        } finally {
          await harness.cleanup()
        }
      }
    })
  },
  300_000
)

test.skipIf(!hasRealVice)(
  'real VICE timeout partial sprite sampling reports missed stops and never GO',
  async () => {
    await withViceLock('sprite_mux_check V4B real-VICE partial timeout', async () => {
      const harness = await makeSpriteHarness(fixture.programs.multiplexer)
      try {
        const result = await harness.call({
          frames: 600,
          sampleEveryLines: 4,
          timeoutMs: 1000,
          policy: 'mux_limits'
        })
        process.stdout.write(
          `[v4b-sprite-mux-risk-level] id=timeout-partial status=${result.status} decision=${result.decision} ` +
            `samples=${result.measurement.samplesCollected}/${result.measurement.samplesRequested} ` +
            `missed=${result.measurement.missedStops} complete=${result.measurement.complete} ok=${result.ok}\n`
        )
        expect(result.status).toBe('timeout')
        expect(result.ok).toBe(false)
        expect(result.partial).toBe(true)
        expect(result.decision).toBe('INCONCLUSIVE')
        expect(result.measurement.complete).toBe(false)
        expect(result.measurement.missedStops).toBeGreaterThan(0)
        expect(result.measurement.writeTrace.pointerTracking).toBe('current-screen-address')
        assertSessionCleanup(harness.sessions)
      } finally {
        await harness.cleanup()
      }
    })
  },
  300_000
)
