// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { BuildRequest, BuildResult, MachineId } from '../../shared/types'
import { ArtifactStore } from '../vice/artifacts'
import type { BasicTokenizer } from './adapters/petcat'
import { buildAndDebug, buildAndRun, buildProject, type BuildDeps } from './orchestrator'
import type { ToolchainAdapter } from './toolchain'

const tempRoots: string[] = []

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function makeProject(): string {
  const root = mkdtempSync(join(tmpdir(), 'cs-orchestrator-entry-'))
  tempRoots.push(root)
  const project = join(root, 'project')
  mkdirSync(join(project, 'build'), { recursive: true })
  writeFileSync(join(project, 'main.asm'), '* = $0801\nmain:\n  rts\n')
  return project
}

function basicSysStub(target = 2061): Buffer {
  const stub = Buffer.concat([
    Buffer.from([0x0b, 0x08, 0xc7, 0x07, 0x9e]),
    Buffer.from(String(target), 'ascii'),
    Buffer.from([0x00, 0x00, 0x00])
  ])
  const code = Buffer.alloc(32, 0xea)
  return Buffer.concat([Buffer.from([0x01, 0x08]), stub, code])
}

function makeDeps(
  projectDir: string,
  prgBytes: Buffer,
  labels: Record<string, number> | undefined,
  options: {
    prgPathOverride?: string
    problems?: BuildResult['problems']
    tokenizer?: BasicTokenizer
    artifactStore?: ArtifactStore
    startVice?: BuildDeps extends never ? never : (options: unknown) => Promise<void>
  } = {}
): BuildDeps {
  const prgPath = options.prgPathOverride ?? join(projectDir, 'build', 'main.prg')
  if (options.prgPathOverride === undefined) writeFileSync(prgPath, prgBytes)
  const adapter: ToolchainAdapter = {
    id: '64tass',
    displayName: 'fake',
    async assemble(): Promise<BuildResult> {
      return {
        ok: true,
        problems: options.problems ?? [],
        artifacts: { prg: prgPath, ...(labels !== undefined ? { labels } : {}) }
      }
    }
  }
  const tokenizer =
    options.tokenizer ??
    ({
      displayName: 'fake petcat',
      async tokenize(): Promise<BuildResult> {
        return {
          ok: true,
          problems: options.problems ?? [],
          artifacts: { prg: prgPath, ...(labels !== undefined ? { labels } : {}) }
        }
      }
    } satisfies BasicTokenizer)
  return {
    adapters: new Map([['64tass', adapter]]),
    basic: tokenizer,
    ...(options.artifactStore !== undefined ? { artifactStore: options.artifactStore } : {}),
    serverVersion: '4.0.0',
    now: () => new Date('2026-01-01T00:00:00.000Z')
  }
}

function request(projectDir: string, overrides: Partial<BuildRequest> = {}): BuildRequest {
  return {
    projectDir,
    entryFile: join(projectDir, 'main.asm'),
    machine: 'c64' as MachineId,
    toolchain: '64tass',
    ...overrides
  }
}

describe('buildProject entry resolution once per build', () => {
  test('resolves from BASIC SYS bytes without an artifact store and preserves the no-store shape', async () => {
    const project = makeProject()
    const prg = basicSysStub()
    const deps = makeDeps(project, prg, { patchCoordinateSources: 0x09c0, gameEntry: 2061 })
    const result = await buildProject(request(project), deps)

    expect(result.ok).toBe(true)
    expect(result.artifacts.build).toBeUndefined()
    expect(result.resolvedEntry).toEqual({
      address: 2061,
      source: 'basic-sys',
      warnings: []
    })
    expect(result.problems).toEqual([])
  })

  test('mirrors resolver warnings once into problems and resolvedEntry', async () => {
    const project = makeProject()
    const plain = Buffer.concat([Buffer.from([0x01, 0x08]), Buffer.alloc(0x40, 0xea)])
    const deps = makeDeps(project, plain, { start: 0x0810, second: 0x0820 })
    const result = await buildProject(request(project), deps)

    expect(result.ok).toBe(true)
    expect(result.resolvedEntry?.source).toBe('first-label')
    expect(result.resolvedEntry?.address).toBe(0x0810)
    expect(result.resolvedEntry?.warnings).toHaveLength(1)
    const warnings = result.problems.filter((problem) => problem.severity === 'warning')
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toMatchObject({
      file: join(project, 'main.asm'),
      line: 1,
      message: `entry: ${result.resolvedEntry?.warnings[0]}`
    })
  })

  test('explicit missing label and out-of-payload explicit address are build errors', async () => {
    const project = makeProject()
    const prg = basicSysStub()
    const missing = await buildProject(
      request(project, { runEntry: { kind: 'label', label: 'nope' } }),
      makeDeps(project, prg, { gameEntry: 2061 })
    )
    expect(missing.ok).toBe(false)
    expect(missing.problems[0]).toMatchObject({
      severity: 'error',
      line: 1,
      message: expect.stringContaining('entry: runEntry.label "nope"')
    })

    const outside = await buildProject(
      request(project, { runEntry: { kind: 'address', address: 0x1000 } }),
      makeDeps(project, prg, { gameEntry: 2061 })
    )
    expect(outside.ok).toBe(false)
    expect(outside.problems[0]?.message).toMatch(/outside the loaded PRG payload/)
  })

  test('missing or unreadable PRG after a successful adapter result is prg-unreadable', async () => {
    const project = makeProject()
    const prgPath = join(project, 'build', 'missing.prg')
    const result = await buildProject(
      request(project),
      makeDeps(project, basicSysStub(), { main: 0x0801 }, { prgPathOverride: prgPath })
    )
    expect(result.ok).toBe(false)
    expect(result.problems[0]?.message).toMatch(/^entry: could not read the built PRG/)
    expect(result.resolvedEntry).toBeUndefined()
  })

  test('successful result without a PRG path is prg-unreadable', async () => {
    const project = makeProject()
    const adapter: ToolchainAdapter = {
      id: '64tass',
      displayName: 'fake',
      async assemble(): Promise<BuildResult> {
        return { ok: true, problems: [], artifacts: {} }
      }
    }
    const result = await buildProject(request(project), {
      adapters: new Map([['64tass', adapter]]),
      basic: { displayName: 'petcat', async tokenize() { return { ok: true, problems: [], artifacts: {} } } }
    })
    expect(result.ok).toBe(false)
    expect(result.problems[0]?.message).toMatch(/did not produce a PRG/)
  })

  test('BASIC entry plus runEntry is rejected before tokenization', async () => {
    const project = makeProject()
    const tokenize = vi.fn()
    const deps = makeDeps(project, Buffer.alloc(4), undefined, {
      tokenizer: { displayName: 'petcat', tokenize }
    })
    const entry = join(project, 'main.bas')
    writeFileSync(entry, '10 END\n')
    const result = await buildProject(
      request(project, { entryFile: entry, runEntry: { kind: 'address', address: 0x0801 } }),
      deps
    )
    expect(result.ok).toBe(false)
    expect(result.problems[0]?.message).toMatch(/BASIC/)
    expect(tokenize).not.toHaveBeenCalled()
  })

  test('attaches a hashed BuildIdentity whose entryAddress matches resolvedEntry', async () => {
    const project = makeProject()
    const prg = basicSysStub()
    const store = new ArtifactStore({
      projectDir: project,
      root: join(project, '..', 'artifacts'),
      projectWrite: false
    })
    const labels = { patchCoordinateSources: 0x09c0, gameEntry: 2061 }
    const result = await buildProject(
      request(project),
      makeDeps(project, prg, labels, { artifactStore: store })
    )
    expect(result.ok).toBe(true)
    expect(result.resolvedEntry).toEqual({ address: 2061, source: 'basic-sys', warnings: [] })
    expect(result.artifacts.build?.entryAddress).toBe(2061)
    expect(result.artifacts.build?.entryAddress).toBe(result.resolvedEntry?.address)
    const manifestPath = join(store.root, 'builds', result.artifacts.build?.buildId as string, 'manifest.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
    expect(manifest.entryAddress).toBe(2061)
    expect(manifest).not.toHaveProperty('resolvedEntry')
  })

  test('.bas produces no entryAddress in BuildIdentity and autostart metadata', async () => {
    const project = makeProject()
    const store = new ArtifactStore({
      projectDir: project,
      root: join(project, '..', 'artifacts-bas'),
      projectWrite: false
    })
    const prg = Buffer.concat([Buffer.from([0x01, 0x08]), Buffer.alloc(16, 0x00)])
    const entry = join(project, 'main.bas')
    writeFileSync(entry, '10 END\n')
    const result = await buildProject(
      request(project, { entryFile: entry }),
      makeDeps(project, prg, undefined, { artifactStore: store })
    )
    expect(result.ok).toBe(true)
    expect(result.resolvedEntry).toEqual({ address: null, source: 'autostart', warnings: [] })
    expect(result.artifacts.build?.entryAddress).toBeUndefined()
  })

  test('buildAndRun and buildAndDebug reuse the resolved address from the single build', async () => {
    const project = makeProject()
    const prg = basicSysStub()
    const labels = { patchCoordinateSources: 0x09c0, gameEntry: 2061 }
    const deps = makeDeps(project, prg, labels)
    const start = vi.fn(async () => undefined)
    const stop = vi.fn(async () => undefined)
    const run = vi.fn(async () => undefined)
    const runResult = await buildAndRun(request(project), { ...deps, startVice: start, stopVice: stop, runVice: run })
    expect(runResult.ok).toBe(true)
    expect(start).toHaveBeenCalledWith(
      expect.objectContaining({ runAddress: 2061, prgPath: join(project, 'build/main.prg') })
    )
    expect(run).not.toHaveBeenCalled()

    const debugStart = vi.fn(async () => undefined)
    const debugResult = await buildAndDebug(request(project), {
      ...deps,
      startVice: debugStart,
      stopVice: stop
    })
    expect(debugResult.ok).toBe(true)
    expect(debugStart).toHaveBeenCalledWith(
      expect.objectContaining({ runAddress: 2061, breakpointAddr: 2061 })
    )
  })
})
