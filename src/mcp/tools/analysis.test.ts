// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { BuildRequest, BuildResult, Problem, ProjectConfig } from '../../core/shared/types'
import { computeBuildIdentity } from '../../core/main/build/identity'
import { NO_PROJECT_MESSAGE, NO_SOURCE_MESSAGE, type McpSession } from '../session'
import {
  analyzeProject,
  projectAnalyzeTool,
  type AnalyzeProjectInput,
  type ProjectAnalysis,
  type ProjectAnalyzeDeps
} from './analysis'
import type { McpToolContext } from './types'

const CONFIG: ProjectConfig = {
  schemaVersion: 1,
  name: 'demo',
  machine: 'c64',
  toolchain: '64tass'
}

let root = ''
let projectDir = ''

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cs-analysis-'))
  projectDir = join(root, 'project')
  mkdirSync(projectDir, { recursive: true })
  write('commodore-studio.json', `${JSON.stringify(CONFIG, null, 2)}\n`)
  write('main.asm', '* = $0801\n')
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function write(relativePath: string, content: string): void {
  const target = join(projectDir, relativePath)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, content)
}

function writeBinary(relativePath: string, content: Buffer): void {
  const target = join(projectDir, relativePath)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, content)
}

function prg(loadAddress: number, payloadBytes: number): Buffer {
  const data = Buffer.alloc(2 + payloadBytes, 0xaa)
  data.writeUInt16LE(loadAddress, 0)
  return data
}

function buildResult(overrides: Partial<BuildResult> = {}): BuildResult {
  return {
    ok: true,
    problems: [],
    artifacts: {},
    ...overrides
  }
}

function input(overrides: Partial<AnalyzeProjectInput> = {}): AnalyzeProjectInput {
  return {
    projectDir,
    config: CONFIG,
    entryFile: join(projectDir, 'main.asm'),
    build: false,
    ...overrides
  }
}

function context(session: McpSession): McpToolContext {
  return { session, signal: new AbortController().signal, tools: new Map() }
}

function snapshot(dir: string): Record<string, string> {
  const files: Record<string, string> = {}
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        walk(full)
      } else if (entry.isFile()) {
        files[relative(dir, full)] = createHash('sha256').update(readFileSync(full)).digest('hex')
      }
    }
  }
  walk(dir)
  return files
}

function totalBytes(paths: string[]): number {
  return paths.reduce((sum, path) => sum + statSync(join(projectDir, path)).size, 0)
}

function fixture(): void {
  write(
    'main.asm',
    [
      '; #include "ignored.inc"',
      '* = $0801',
      '#INCLUDE "lib\\nested.inc"',
      '.Include <lib/nested.inc>',
      '!source "src/extra.asm"',
      '.INCLUDE "missing.inc"',
      'incbin "data.bin"',
      '!BINARY <data.bin>',
      ''
    ].join('\n')
  )
  write('src/extra.asm', ['.include "../lib/nested.inc"', '!binary "../data.bin"', ''].join('\n'))
  write('lib/nested.inc', '; nested include\n')
  write('data.bin', 'abcd')
}

function fakeSession(overrides: Record<string, unknown> = {}): McpSession {
  return {
    context: () => ({ projectDir, config: CONFIG, session: {} }),
    resolveEntry: async () => join(projectDir, 'main.asm'),
    lastBuild: undefined,
    recordBuild: vi.fn(),
    buildDeps: vi.fn(),
    ...overrides
  } as unknown as McpSession
}

describe('project_analyze tool metadata', () => {
  test('is read-only, defaults build to false and validates the boolean', () => {
    const tool = projectAnalyzeTool()

    expect(tool.name).toBe('project_analyze')
    expect(tool.permission).toBe('read')
    expect(tool.description.trim().length).toBeGreaterThan(0)
    expect(tool.description.length).toBeLessThanOrEqual(200)
    expect(tool.parameters).toMatchObject({ type: 'object', required: [] })
    const properties = tool.parameters.properties as Record<string, unknown>
    expect(properties.build).toMatchObject({ type: 'boolean', default: false })
    expect(tool.parse({})).toEqual({ build: false })
    expect(tool.parse({ build: true })).toEqual({ build: true })
    expect(() => tool.parse({ build: 'yes' })).toThrow()
  })

  test('a missing project propagates the project error before any work', async () => {
    const contextSpy = vi.fn(() => {
      throw new Error(NO_PROJECT_MESSAGE)
    })
    const withResume = vi.fn()
    const session = { context: contextSpy, withResume } as unknown as McpSession
    const tool = projectAnalyzeTool()

    await expect(tool.execute(tool.parse({}), context(session))).rejects.toThrow(NO_PROJECT_MESSAGE)
    expect(contextSpy).toHaveBeenCalledTimes(1)
    expect(withResume).not.toHaveBeenCalled()
  })

  test('a missing source becomes a warning instead of a throw', async () => {
    const session = fakeSession({
      resolveEntry: async () => {
        throw new Error(NO_SOURCE_MESSAGE)
      }
    })
    const tool = projectAnalyzeTool()

    const result = (await tool.execute(tool.parse({}), context(session))) as ProjectAnalysis

    expect(result.entryFile).toBeUndefined()
    expect(result.warnings).toContain(NO_SOURCE_MESSAGE)
  })

  test('the tool reads only and never resumes or starts the emulator', async () => {
    write('main.asm', '* = $0801\nmain:\n  rts\n')
    const before = snapshot(projectDir)
    const withResume = vi.fn()
    const buildDeps = vi.fn()
    const vice = { start: vi.fn(), run: vi.fn(), stop: vi.fn() }
    const session = fakeSession({
      context: () => ({ projectDir, config: CONFIG, session: vice }),
      buildDeps,
      withResume
    })
    const tool = projectAnalyzeTool()

    const result = (await tool.execute(tool.parse({}), context(session))) as ProjectAnalysis

    expect(result).toMatchObject({
      projectDir,
      entryFile: 'main.asm',
      toolchain: '64tass',
      sources: 1,
      assets: 0
    })
    expect(snapshot(projectDir)).toEqual(before)
    expect(buildDeps).not.toHaveBeenCalled()
    expect(withResume).not.toHaveBeenCalled()
    expect(vice.start).not.toHaveBeenCalled()
    expect(vice.run).not.toHaveBeenCalled()
    expect(vice.stop).not.toHaveBeenCalled()
  })
})

describe('analyzeProject file and include analysis', () => {
  test('counts sources, assets and bytes and parses include/binary directives', async () => {
    fixture()
    const build = vi.fn(async () => {
      throw new Error('build must not run')
    })
    const deps: ProjectAnalyzeDeps = {
      build,
      lastBuild: buildResult({
        artifacts: {
          prg: join(projectDir, 'build', 'main.prg'),
          labels: { main: 0x0801, loop: 0x0802 }
        }
      })
    }
    writeBinary('build/main.prg', prg(0x0801, 3))

    const result = await analyzeProject(input(), deps)

    expect(build).not.toHaveBeenCalled()
    expect(result.projectDir).toBe(projectDir)
    expect(result.entryFile).toBe('main.asm')
    expect(result.toolchain).toBe('64tass')
    expect(result.sources).toBe(3)
    expect(result.assets).toBe(1)
    expect(result.totalBytes).toBe(
      totalBytes(['lib/nested.inc', 'main.asm', 'src/extra.asm', 'data.bin'])
    )
    expect(result.includes).toEqual([
      { from: 'main.asm', target: 'lib/nested.inc', exists: true },
      { from: 'main.asm', target: 'src/extra.asm', exists: true },
      { from: 'main.asm', target: 'missing.inc', exists: false },
      { from: 'main.asm', target: 'data.bin', exists: true },
      { from: 'src/extra.asm', target: 'lib/nested.inc', exists: true },
      { from: 'src/extra.asm', target: 'data.bin', exists: true }
    ])
    expect(result.includes.some((entry) => entry.target === 'ignored.inc')).toBe(false)
    expect(result.lastBuild).toEqual({
      ok: true,
      prg: 'build/main.prg',
      loadAddress: 0x0801,
      size: 3,
      endAddress: 0x0803,
      prgRange: { start: 0x0801, end: 0x0803, startHex: '$0801', endHex: '$0803' },
      labels: 2,
      labelList: [
        { name: 'main', address: 0x0801, addressHex: '$0801' },
        { name: 'loop', address: 0x0802, addressHex: '$0802' }
      ],
      labelsTruncated: false
    })
    expect(result.problems).toEqual([])
    expect(result.warnings).toEqual(['Missing include "missing.inc" referenced from "main.asm".'])
  })

  test('an include outside the project is reported but never counted as existing', async () => {
    write('main.asm', '#include "../outside.inc"\n')
    writeFileSync(join(root, 'outside.inc'), '; outside\n')

    const result = await analyzeProject(input(), { build: vi.fn() })

    expect(existsSync(join(root, 'outside.inc'))).toBe(true)
    expect(result.includes).toEqual([{ from: 'main.asm', target: '../outside.inc', exists: false }])
    expect(result.warnings).toHaveLength(1)
    expect(result.warnings[0]).toContain('outside the project')
    expect(result.warnings[0]).toContain('main.asm')
    expect(result.warnings.some((warning) => warning.startsWith('Missing include'))).toBe(false)
  })

  test('keeps semicolons inside quoted names and strips real comments', async () => {
    write(
      'main.asm',
      ['incbin "data;1.bin" ; trailing comment', '; incbin "ignored.bin"', ''].join('\n')
    )
    write('data;1.bin', 'abcd')

    const result = await analyzeProject(input(), { build: vi.fn() })

    expect(result.includes).toEqual([{ from: 'main.asm', target: 'data;1.bin', exists: true }])
    expect(result.warnings).toEqual([])
  })

  test('handles escaped quotes when locating a trailing comment', async () => {
    write('main.asm', 'incbin "data\\"" ; #include "ignored.inc"\n')

    const result = await analyzeProject(input(), { build: vi.fn() })

    expect(result.includes.some((entry) => entry.target.includes('ignored.inc'))).toBe(false)
    expect(result.warnings.some((warning) => warning.includes('ignored.inc'))).toBe(false)
  })

  test('parses directives with leading whitespace', async () => {
    write('main.asm', ['\t#include "lib/nested.inc"', '    incbin "data.bin"', ''].join('\n'))
    write('lib/nested.inc', '; nested include\n')
    write('data.bin', 'abcd')

    const result = await analyzeProject(input(), { build: vi.fn() })

    expect(result.includes).toEqual([
      { from: 'main.asm', target: 'lib/nested.inc', exists: true },
      { from: 'main.asm', target: 'data.bin', exists: true }
    ])
    expect(result.warnings).toEqual([])
  })

  test('falls back to the project root for a nested source inside the project', async () => {
    write('src/extra.asm', '#include "assets/root.bin"\n')
    write('assets/root.bin', 'abcd')

    const result = await analyzeProject(input({ entryFile: join(projectDir, 'src/extra.asm') }), {
      build: vi.fn()
    })

    expect(result.includes).toEqual([
      { from: 'src/extra.asm', target: 'assets/root.bin', exists: true }
    ])
    expect(result.warnings).toEqual([])
  })

  test('does not re-point a nested relative include at a file outside the project root', async () => {
    write('src/a.asm', '#include "../outside.inc"\n')
    writeFileSync(join(root, 'outside.inc'), '; outside\n')

    const result = await analyzeProject(input({ entryFile: join(projectDir, 'src/a.asm') }), {
      build: vi.fn()
    })

    expect(result.includes).toEqual([{ from: 'src/a.asm', target: 'outside.inc', exists: false }])
    expect(result.warnings).toEqual(['Missing include "outside.inc" referenced from "src/a.asm".'])
  })

  test('reports an escaping relative target as outside instead of resolving at the root', async () => {
    write('src/deep/a.asm', '#include "../../../outside.inc"\n')
    writeFileSync(join(root, 'outside.inc'), '; outside\n')
    write('outside.inc', '; project root\n')

    const result = await analyzeProject(input({ entryFile: join(projectDir, 'src/deep/a.asm') }), {
      build: vi.fn()
    })

    expect(result.includes).toEqual([
      { from: 'src/deep/a.asm', target: '../../../outside.inc', exists: false }
    ])
    expect(result.warnings).toHaveLength(1)
    expect(result.warnings[0]).toContain('outside the project')
  })

  test('normalizes a relative projectDir before analysing', async () => {
    const relativeDir = relative(process.cwd(), projectDir)

    const result = await analyzeProject(input({ projectDir: relativeDir }), { build: vi.fn() })

    expect(result.projectDir).toBe(projectDir)
    expect(result.entryFile).toBe('main.asm')
    expect(result.warnings).toEqual([])
  })
})

describe('analyzeProject build handling', () => {
  test('build:true invokes the injected build once and uses its fresh artifacts', async () => {
    write('main.asm', '* = $0801\nmain:\n  rts\n')
    writeBinary('build/main.prg', prg(0x0801, 2))
    const request: BuildRequest = {
      projectDir,
      entryFile: join(projectDir, 'main.asm'),
      machine: 'c64',
      toolchain: '64tass'
    }
    const fresh = buildResult({
      artifacts: {
        prg: join(projectDir, 'build', 'main.prg'),
        labels: { main: 0x0801, loop: 0x0802 }
      }
    })
    const build = vi.fn(async () => fresh)

    const result = await analyzeProject(input({ build: true }), {
      build,
      lastBuild: buildResult({ artifacts: { labels: { stale: 0x0900 } } })
    })

    expect(build).toHaveBeenCalledTimes(1)
    expect(build).toHaveBeenCalledWith(request)
    expect(result.lastBuild).toEqual({
      ok: true,
      prg: 'build/main.prg',
      loadAddress: 0x0801,
      size: 2,
      endAddress: 0x0802,
      prgRange: { start: 0x0801, end: 0x0802, startHex: '$0801', endHex: '$0802' },
      labels: 2,
      labelList: [
        { name: 'main', address: 0x0801, addressHex: '$0801' },
        { name: 'loop', address: 0x0802, addressHex: '$0802' }
      ],
      labelsTruncated: false
    })
    expect(result.problems).toEqual([])
  })

  test('a failed fresh build still returns ok:false and its diagnostics', async () => {
    const problem: Problem = {
      severity: 'error',
      file: join(projectDir, 'main.asm'),
      line: 2,
      message: 'bogus opcode'
    }
    const fresh = buildResult({ ok: false, problems: [problem] })
    const build = vi.fn(async () => fresh)

    const result = await analyzeProject(input({ build: true }), {
      build,
      lastBuild: buildResult({
        artifacts: { prg: join(projectDir, 'build/last.prg') }
      })
    })

    expect(build).toHaveBeenCalledTimes(1)
    expect(result.lastBuild).toEqual({ ok: false, labels: 0 })
    expect(result.problems).toEqual([problem])
  })

  test('build:true without an entry warns and does not call build', async () => {
    const build = vi.fn(async () => buildResult())

    const result = await analyzeProject(input({ build: true, entryFile: undefined }), { build })

    expect(build).not.toHaveBeenCalled()
    expect(result.lastBuild).toBeUndefined()
    expect(result.warnings).toContain('Cannot build without an entry file.')
  })

  test('a rejecting build propagates instead of returning an analysis', async () => {
    const failure = new Error('orchestrator exploded')
    const build = vi.fn(async () => {
      throw failure
    })

    await expect(analyzeProject(input({ build: true }), { build })).rejects.toThrow(
      'orchestrator exploded'
    )
    expect(build).toHaveBeenCalledTimes(1)
  })

  test('build:false uses the supplied last build and does not build', async () => {
    const build = vi.fn(async () => buildResult())
    const lastBuild = buildResult({
      artifacts: {
        prg: join(projectDir, 'build', 'main.prg'),
        labels: { main: 0x0801, other: 0x0802 }
      }
    })
    writeBinary('build/main.prg', prg(0x0801, 1))

    const result = await analyzeProject(input(), { build, lastBuild })

    expect(build).not.toHaveBeenCalled()
    expect(result.lastBuild).toEqual({
      ok: true,
      prg: 'build/main.prg',
      loadAddress: 0x0801,
      size: 1,
      endAddress: 0x0801,
      prgRange: { start: 0x0801, end: 0x0801, startHex: '$0801', endHex: '$0801' },
      labels: 2,
      labelList: [
        { name: 'main', address: 0x0801, addressHex: '$0801' },
        { name: 'other', address: 0x0802, addressHex: '$0802' }
      ],
      labelsTruncated: false
    })
  })
})

describe('analyzeProject PRG warnings', () => {
  async function analyzeWith(result: BuildResult): Promise<ProjectAnalysis> {
    return analyzeProject(input(), { build: vi.fn(), lastBuild: result })
  }

  test('warns when a successful build produced no PRG', async () => {
    const result = await analyzeWith(buildResult())

    expect(result.lastBuild).toEqual({ ok: true, labels: 0 })
    expect(result.warnings).toContain('The build succeeded but did not produce a PRG.')
  })

  test('warns when the PRG is too short to hold a load address', async () => {
    writeBinary('build/main.prg', Buffer.alloc(1))
    const result = await analyzeWith(
      buildResult({ artifacts: { prg: join(projectDir, 'build/main.prg') } })
    )

    expect(result.lastBuild).toEqual({ ok: true, prg: 'build/main.prg', labels: 0 })
    expect(result.warnings).toContain(
      'PRG "build/main.prg" is too short to contain a load address.'
    )
  })

  test('warns when the PRG has a load address but no data', async () => {
    writeBinary('build/main.prg', prg(0x0801, 0))
    const result = await analyzeWith(
      buildResult({ artifacts: { prg: join(projectDir, 'build/main.prg') } })
    )

    expect(result.lastBuild).toEqual({
      ok: true,
      prg: 'build/main.prg',
      loadAddress: 0x0801,
      size: 0,
      labels: 0
    })
    expect(result.warnings).toContain(
      'PRG "build/main.prg" contains no data after its load address.'
    )
  })

  test('warns about an oversized payload and a range crossing $10000', async () => {
    writeBinary('build/main.prg', prg(0x0801, 0x10001))
    const result = await analyzeWith(
      buildResult({ artifacts: { prg: join(projectDir, 'build/main.prg') } })
    )

    expect(result.lastBuild).toMatchObject({ loadAddress: 0x0801, size: 0x10001 })
    expect(result.warnings).toContain('PRG payload is 65537 bytes, larger than 65536 bytes.')
    expect(result.warnings).toContain('PRG range $0801-$10801 crosses $10000.')
  })

  test('warns when the PRG cannot be read', async () => {
    const prgPath = join(projectDir, 'build/missing.prg')
    const result = await analyzeWith(buildResult({ artifacts: { prg: prgPath } }))

    expect(result.lastBuild).toEqual({ ok: true, prg: 'build/missing.prg', labels: 0 })
    expect(result.warnings).toHaveLength(1)
    expect(result.warnings[0]).toContain('Could not read PRG "build/missing.prg"')
  })

  test('warns when the PRG is outside the project', async () => {
    const outside = join(root, 'outside.prg')
    writeFileSync(outside, prg(0x0801, 1))
    const result = await analyzeWith(buildResult({ artifacts: { prg: outside } }))

    expect(result.lastBuild).toEqual({ ok: true, labels: 0 })
    expect(result.warnings).toContain(`PRG "${outside}" is outside the project.`)
  })

  test('warns about labels outside the PRG range and duplicate addresses', async () => {
    writeBinary('build/main.prg', prg(0x0801, 3))
    const result = await analyzeWith(
      buildResult({
        artifacts: {
          prg: join(projectDir, 'build/main.prg'),
          labels: {
            main: 0x0801,
            loop: 0x0802,
            alias: 0x0802,
            high: 0x0900
          }
        }
      })
    )

    expect(result.lastBuild?.labels).toBe(4)
    const outside = result.warnings.find((warning) =>
      warning.includes('outside the PRG address range')
    )
    expect(outside).toBeDefined()
    expect(outside).toContain('high')
    expect(result.warnings.some((warning) => warning.includes('$0900'))).toBe(true)
    const duplicate = result.warnings.find((warning) =>
      warning.includes('Multiple labels share address')
    )
    expect(duplicate).toBeDefined()
    expect(duplicate).toContain('$0802')
    expect(duplicate).toContain('loop')
    expect(duplicate).toContain('alias')
  })
})

describe('analyzeProject build identity summary', () => {
  test('includes buildId and prgSha256 when the last build carries an identity', async () => {
    writeBinary('build/main.prg', prg(0x0801, 2))
    const prgPath = join(projectDir, 'build/main.prg')
    const identity = computeBuildIdentity({
      projectDir,
      entryFile: 'main.asm',
      machine: 'c64',
      toolchain: '64tass',
      prg: readFileSync(prgPath),
      labels: { main: 0x0801 }
    })
    const lastBuild = buildResult({
      artifacts: { prg: prgPath, labels: { main: 0x0801 }, build: identity }
    })

    const result = await analyzeProject(input(), { build: vi.fn(), lastBuild })

    expect(result.lastBuild).toMatchObject({
      ok: true,
      prg: 'build/main.prg',
      buildId: identity.buildId,
      prgSha256: identity.prgSha256
    })
  })

  test('build:true describes a fresh build identity', async () => {
    write('main.asm', '* = $0801\nmain:\n  rts\n')
    writeBinary('build/main.prg', prg(0x0801, 2))
    const prgPath = join(projectDir, 'build/main.prg')
    const identity = computeBuildIdentity({
      projectDir,
      entryFile: 'main.asm',
      machine: 'c64',
      toolchain: '64tass',
      prg: readFileSync(prgPath)
    })
    const fresh = buildResult({
      artifacts: { prg: prgPath, labels: { main: 0x0801 }, build: identity }
    })

    const result = await analyzeProject(input({ build: true }), {
      build: vi.fn(async () => fresh)
    })

    expect(result.lastBuild?.buildId).toBe(identity.buildId)
    expect(result.lastBuild?.prgSha256).toBe(identity.prgSha256)
  })

  test('a legacy last build without identity keeps the old summary without crashing', async () => {
    writeBinary('build/main.prg', prg(0x0801, 1))
    const lastBuild = buildResult({
      artifacts: { prg: join(projectDir, 'build/main.prg') }
    })

    const result = await analyzeProject(input(), { build: vi.fn(), lastBuild })

    expect(result.lastBuild).toEqual({
      ok: true,
      prg: 'build/main.prg',
      loadAddress: 0x0801,
      size: 1,
      endAddress: 0x0801,
      prgRange: { start: 0x0801, end: 0x0801, startHex: '$0801', endHex: '$0801' },
      labels: 0
    })
    expect(result.lastBuild?.buildId).toBeUndefined()
    expect(result.lastBuild?.prgSha256).toBeUndefined()
  })
})

describe('project_analyze metadata (§8.1)', () => {
  test('reports the project machine at the top level', async () => {
    const result = await analyzeProject(input({ config: { ...CONFIG, machine: 'vic20' } }), {
      build: vi.fn()
    })

    expect(result.machine).toBe('vic20')
  })

  test('reports inclusive endAddress and prgRange at the $ffff one-byte boundary', async () => {
    writeBinary('build/main.prg', prg(0xffff, 1))
    const result = await analyzeProject(input(), {
      build: vi.fn(),
      lastBuild: buildResult({ artifacts: { prg: join(projectDir, 'build/main.prg') } })
    })

    expect(result.machine).toBe('c64')
    expect(result.lastBuild).toMatchObject({
      loadAddress: 0xffff,
      size: 1,
      endAddress: 0xffff,
      prgRange: { start: 0xffff, end: 0xffff, startHex: '$ffff', endHex: '$ffff' }
    })
  })

  test('pads 16-bit hex to four lowercase digits and does not pad longer values', async () => {
    writeBinary('build/main.prg', prg(0xfffe, 4))
    const result = await analyzeProject(input(), {
      build: vi.fn(),
      lastBuild: buildResult({
        artifacts: {
          prg: join(projectDir, 'build/main.prg'),
          labels: { far: 0x10000, low: 0x0001 }
        }
      })
    })

    expect(result.lastBuild?.endAddress).toBe(0x10001)
    expect(result.lastBuild?.prgRange).toEqual({
      start: 0xfffe,
      end: 0x10001,
      startHex: '$fffe',
      endHex: '$10001'
    })
    expect(result.lastBuild?.labelList).toEqual([
      { name: 'low', address: 0x0001, addressHex: '$0001' },
      { name: 'far', address: 0x10000, addressHex: '$10000' }
    ])
  })

  test('sorts labelList by address ascending then name ascending', async () => {
    writeBinary('build/main.prg', prg(0x0801, 4))
    const result = await analyzeProject(input(), {
      build: vi.fn(),
      lastBuild: buildResult({
        artifacts: {
          prg: join(projectDir, 'build/main.prg'),
          labels: { zeta: 0x0802, alpha: 0x0802, main: 0x0801, beta: 0x0801 }
        }
      })
    })

    expect(result.lastBuild?.labels).toBe(4)
    expect(result.lastBuild?.labelList).toEqual([
      { name: 'beta', address: 0x0801, addressHex: '$0801' },
      { name: 'main', address: 0x0801, addressHex: '$0801' },
      { name: 'alpha', address: 0x0802, addressHex: '$0802' },
      { name: 'zeta', address: 0x0802, addressHex: '$0802' }
    ])
    expect(result.lastBuild?.labelsTruncated).toBe(false)
  })

  test('caps labelList at 1000 entries and preserves the total labels count', async () => {
    writeBinary('build/main.prg', prg(0x0800, 0x400))
    const labels: Record<string, number> = {}
    for (let index = 0; index < 1001; index += 1) {
      labels[`L${String(1000 - index).padStart(4, '0')}`] = 0x0800 + index
    }
    const result = await analyzeProject(input(), {
      build: vi.fn(),
      lastBuild: buildResult({
        artifacts: { prg: join(projectDir, 'build/main.prg'), labels }
      })
    })

    expect(result.lastBuild?.labels).toBe(1001)
    expect(result.lastBuild?.labelsTruncated).toBe(true)
    expect(result.lastBuild?.labelList).toHaveLength(1000)
    expect(result.lastBuild?.labelList?.[0]).toEqual({
      name: 'L1000',
      address: 0x0800,
      addressHex: '$0800'
    })
    expect(result.lastBuild?.labelList?.[999]).toEqual({
      name: 'L0001',
      address: 0x0800 + 999,
      addressHex: '$0be7'
    })
    expect(result.lastBuild?.labelList?.some((label) => label.address === 0x0800 + 1000)).toBe(
      false
    )
  })

  test('marks labelsTruncated false at exactly 1000 labels', async () => {
    writeBinary('build/main.prg', prg(0x0800, 0x400))
    const labels: Record<string, number> = {}
    for (let index = 0; index < 1000; index += 1) {
      labels[`L${String(index).padStart(4, '0')}`] = 0x0800 + index
    }
    const result = await analyzeProject(input(), {
      build: vi.fn(),
      lastBuild: buildResult({
        artifacts: { prg: join(projectDir, 'build/main.prg'), labels }
      })
    })

    expect(result.lastBuild?.labels).toBe(1000)
    expect(result.lastBuild?.labelsTruncated).toBe(false)
    expect(result.lastBuild?.labelList).toHaveLength(1000)
  })

  test('omits payload metadata when there is no last build', async () => {
    const result = await analyzeProject(input(), { build: vi.fn() })

    expect(result.lastBuild).toBeUndefined()
    expect(result.machine).toBe('c64')
  })

  test('omits payload metadata for a failed build and preserves its old shape', async () => {
    writeBinary('build/main.prg', prg(0x0801, 2))
    const result = await analyzeProject(input(), {
      build: vi.fn(),
      lastBuild: buildResult({
        ok: false,
        artifacts: { prg: join(projectDir, 'build/main.prg'), labels: { main: 0x0801 } }
      })
    })

    expect(result.lastBuild).toMatchObject({ ok: false, labels: 1 })
    expect(result.lastBuild).not.toHaveProperty('endAddress')
    expect(result.lastBuild).not.toHaveProperty('prgRange')
    expect(result.lastBuild).not.toHaveProperty('labelList')
    expect(result.lastBuild).not.toHaveProperty('labelsTruncated')
  })

  test('omits payload metadata when the PRG is missing, unreadable or has zero payload', async () => {
    const missing = await analyzeProject(input(), {
      build: vi.fn(),
      lastBuild: buildResult({
        artifacts: { prg: join(projectDir, 'build/missing.prg'), labels: { main: 0x0801 } }
      })
    })
    expect(missing.lastBuild).toMatchObject({ ok: true, prg: 'build/missing.prg', labels: 1 })
    expect(missing.lastBuild).not.toHaveProperty('endAddress')
    expect(missing.lastBuild).not.toHaveProperty('prgRange')
    expect(missing.lastBuild?.labelList).toEqual([
      { name: 'main', address: 0x0801, addressHex: '$0801' }
    ])

    writeBinary('build/empty.prg', prg(0x0801, 0))
    const empty = await analyzeProject(input(), {
      build: vi.fn(),
      lastBuild: buildResult({
        artifacts: { prg: join(projectDir, 'build/empty.prg') }
      })
    })
    expect(empty.lastBuild).toEqual({
      ok: true,
      prg: 'build/empty.prg',
      loadAddress: 0x0801,
      size: 0,
      labels: 0
    })
    expect(empty.lastBuild).not.toHaveProperty('endAddress')
    expect(empty.lastBuild).not.toHaveProperty('prgRange')
    expect(empty.lastBuild).not.toHaveProperty('labelList')
    expect(empty.lastBuild).not.toHaveProperty('labelsTruncated')
  })

  test('omits label metadata when a valid build has no labels', async () => {
    writeBinary('build/main.prg', prg(0x0801, 2))
    const result = await analyzeProject(input(), {
      build: vi.fn(),
      lastBuild: buildResult({ artifacts: { prg: join(projectDir, 'build/main.prg') } })
    })

    expect(result.lastBuild?.labels).toBe(0)
    expect(result.lastBuild?.endAddress).toBe(0x0802)
    expect(result.lastBuild?.prgRange).toBeDefined()
    expect(result.lastBuild).not.toHaveProperty('labelList')
    expect(result.lastBuild).not.toHaveProperty('labelsTruncated')
  })

  test('the tool reports machine metadata without resuming the emulator', async () => {
    const withResume = vi.fn()
    const session = fakeSession({ withResume })
    const tool = projectAnalyzeTool()

    const result = (await tool.execute(tool.parse({}), context(session))) as ProjectAnalysis

    expect(result.machine).toBe('c64')
    expect(withResume).not.toHaveBeenCalled()
  })

  test('documents the additive project_analyze metadata in the manual', () => {
    const manualPath = join(process.cwd(), 'docs', 'mcp-manual.md')
    if (!existsSync(manualPath)) return
    const manual = readFileSync(manualPath, 'utf8')
    for (const token of [
      'endAddress',
      'prgRange',
      'startHex',
      'endHex',
      'labelList',
      'addressHex',
      'labelsTruncated',
      'machine',
      '1000'
    ]) {
      expect(manual).toContain(token)
    }
  })
})
