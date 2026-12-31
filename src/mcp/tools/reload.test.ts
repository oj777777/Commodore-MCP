// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { describe, expect, test, vi } from 'vitest'
import type { BuildResult, MachineId, ViceBreakpoint, ViceWatchpoint } from '../../core/shared/types'
import type { McpSession } from '../session'
import type { ViceSessionStartOptions } from '../../core/main/vice/session'
import { NO_VICE_SESSION_MESSAGE } from '../../core/main/vice/sessionErrors'
import { hotReloadTool, type HotReloadToolDeps } from './reload'
import type { McpToolContext } from './types'

const PROJECT_DIR = '/project'
const OLD_PRG_PATH = '/project/build/old.prg'
const PRG_PATH = '/project/build/main.prg'

function makePrg(loadAddress: number, payload: Buffer | number[]): Buffer {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
  const header = Buffer.alloc(2)
  header.writeUInt16LE(loadAddress, 0)
  return Buffer.concat([header, body])
}

function makeBuild(labels?: Record<string, number>, prg = PRG_PATH): BuildResult {
  const resolvedLabels = labels ?? { main: 0x0801 }
  const firstName = Object.keys(resolvedLabels)[0]
  const address =
    resolvedLabels.main !== undefined
      ? resolvedLabels.main
      : firstName !== undefined
        ? resolvedLabels[firstName]
        : null
  return {
    ok: true,
    problems: [],
    artifacts: { prg, ...(labels !== undefined ? { labels } : {}) },
    resolvedEntry: {
      address: address ?? null,
      source:
        resolvedLabels.main !== undefined
          ? 'main'
          : firstName !== undefined
            ? 'first-label'
            : 'autostart',
      warnings: []
    }
  }
}

class FakeVice {
  state: 'idle' | 'starting' | 'running' | 'stopped' | 'error' = 'running'
  lastOptions?: ViceSessionStartOptions = {
    machine: 'c64',
    prgPath: OLD_PRG_PATH,
    headless: true,
    runAddress: 0x0801,
    prgLoadAddress: 0x0801,
    prgPayloadLength: 4
  }
  breakpoints: ViceBreakpoint[] = []
  watchpoints: ViceWatchpoint[] = []
  pc = 0x0810

  readonly writeCalls: Array<{ start: number; bytes: Buffer }> = []
  readonly setPcCalls: number[] = []
  readonly markProgramStartedCalls: number[] = []
  readonly optionUpdates: Array<Partial<ViceSessionStartOptions>> = []
  readonly resumeCalls: number[] = []

  pause(): Promise<void> {
    // The fake CPU is always halted; stopping is a no-op.
    return Promise.resolve()
  }

  async registers(): Promise<Record<string, number>> {
    return { PC: this.pc }
  }

  async writeMemory(start: number, bytes: Buffer): Promise<void> {
    this.writeCalls.push({ start, bytes: Buffer.from(bytes) })
  }

  async setPc(pc: number): Promise<void> {
    this.setPcCalls.push(pc)
    this.pc = pc
  }

  markProgramStarted(): void {
    this.markProgramStartedCalls.push(this.pc)
  }

  async resumeCpu(): Promise<void> {
    this.resumeCalls.push(this.pc)
    this.state = 'running'
  }

  updateStartOptions(options: Partial<ViceSessionStartOptions>): void {
    this.optionUpdates.push(options)
    this.lastOptions = { ...(this.lastOptions ?? { machine: 'c64', headless: true }), ...options }
  }
}

interface Harness {
  vice: FakeVice
  session: McpSession
  context: McpToolContext
  files: Map<string, Buffer>
  buildProject: ReturnType<typeof vi.fn>
  readPrg: ReturnType<typeof vi.fn>
  recordBuild: ReturnType<typeof vi.fn>
  resolveEntry: ReturnType<typeof vi.fn>
  tool: ReturnType<typeof hotReloadTool>
}

function makeHarness(
  options: {
    entryFile?: string
    oldPayload?: Buffer
    newPayload?: Buffer
    oldLoad?: number
    newLoad?: number
    labels?: Record<string, number>
    buildResult?: BuildResult
    state?: FakeVice['state']
    machine?: MachineId
    liveMachine?: MachineId
  } = {}
): Harness {
  const vice = new FakeVice()
  if (options.state) vice.state = options.state
  const oldPayload = options.oldPayload ?? Buffer.from([1, 2, 3, 4])
  const files = new Map<string, Buffer>()
  files.set(OLD_PRG_PATH, makePrg(options.oldLoad ?? 0x0801, oldPayload))
  vice.lastOptions = {
    machine: options.liveMachine ?? options.machine ?? 'c64',
    prgPath: OLD_PRG_PATH,
    headless: true,
    runAddress: 0x0801,
    prgLoadAddress: options.oldLoad ?? 0x0801,
    prgPayloadLength: oldPayload.length
  }
  const newPrg = makePrg(
    options.newLoad ?? options.oldLoad ?? 0x0801,
    options.newPayload ?? Buffer.from([9, 9, 9, 9])
  )
  files.set(PRG_PATH, newPrg)

  const buildProject = vi.fn(
    async () => options.buildResult ?? makeBuild(options.labels ?? { main: 0x0801 })
  )
  const readPrg = vi.fn((path: string) => {
    const file = files.get(path)
    if (!file) throw new Error(`ENOENT: ${path}`)
    return file
  })
  const recordBuild = vi.fn()
  const resolveEntry = vi.fn(async () => options.entryFile ?? `${PROJECT_DIR}/main.asm`)

  const config = {
    schemaVersion: 1 as const,
    name: 'demo',
    machine: options.machine ?? ('c64' as const),
    toolchain: '64tass' as const
  }
  const session = {
    vice,
    resolveEntry,
    context: () => ({ projectDir: PROJECT_DIR, config, session: vice }),
    buildDeps: () => ({}) as never,
    recordBuild
  } as unknown as McpSession
  const context: McpToolContext = {
    session,
    signal: new AbortController().signal,
    tools: new Map()
  }

  const tool = hotReloadTool({
    buildProject: buildProject as unknown as HotReloadToolDeps['buildProject'],
    readPrg: readPrg as unknown as HotReloadToolDeps['readPrg']
  })

  return { vice, session, context, files, buildProject, readPrg, recordBuild, resolveEntry, tool }
}

describe('hot_reload tool metadata', () => {
  test('is an experimental emulator-write tool with a bounded schema', () => {
    const tool = hotReloadTool()

    expect(tool.name).toBe('hot_reload')
    expect(tool.permission).toBe('emulator-write')
    expect(tool.description).toMatch(/experimental/i)
    expect(tool.description.length).toBeLessThanOrEqual(200)
    expect(tool.parameters).toMatchObject({
      type: 'object',
      properties: {
        entry: { type: 'string', enum: ['main', 'current'] },
        resume: { type: 'boolean' }
      },
      required: []
    })
  })
})

describe('hot_reload parsing', () => {
  const tool = hotReloadTool()

  test('defaults to the main entry and a stopped CPU', () => {
    expect(tool.parse({})).toEqual({ entry: 'main', resume: false })
    expect(tool.parse({ entry: 'current', resume: true })).toEqual({
      entry: 'current',
      resume: true
    })
  })

  test('rejects an unknown entry', () => {
    expect(() => tool.parse({ entry: 'start' })).toThrow()
  })
})

describe('hot_reload tool behaviour', () => {
  test('returns the documented result shape without resuming by default', async () => {
    const h = makeHarness({ newPayload: Buffer.from([1, 2, 3]), labels: { main: 0x0900 } })

    const result = (await h.tool.execute({ entry: 'main', resume: false }, h.context)) as Record<
      string,
      unknown
    >

    expect(result.experimental).toBe(true)
    expect(result.loadAddress).toBe(0x0801)
    expect(result.previousLoadAddress).toBe(0x0801)
    expect(result.bytesWritten).toBe(3)
    expect(result.zeroFilled).toBe(1)
    expect(result.entryResolved).toBe(true)
    expect(result.pc).toBe(0x0900)
    expect(result.warnings).toEqual([])
    expect(result.build).toEqual(makeBuild({ main: 0x0900 }))
    expect(h.vice.resumeCalls).toEqual([])
    expect(h.recordBuild).toHaveBeenCalledOnce()
    expect(h.vice.optionUpdates).toHaveLength(1)
    expect(() => JSON.stringify(result)).not.toThrow()
    expect(h.buildProject).toHaveBeenCalledWith(
      {
        projectDir: PROJECT_DIR,
        entryFile: `${PROJECT_DIR}/main.asm`,
        machine: 'c64',
        toolchain: '64tass'
      },
      expect.anything()
    )
  })

  test('resumes the CPU when resume is true', async () => {
    const h = makeHarness({ labels: { main: 0x0801 } })

    const result = (await h.tool.execute({ entry: 'main', resume: true }, h.context)) as {
      pc: number
    }

    expect(h.vice.resumeCalls).toEqual([result.pc])
  })

  test('uses the fresh resolvedEntry address for the default/main restart instead of label lookup', async () => {
    const buildResult = makeBuild({ main: 0x0801 })
    buildResult.resolvedEntry = { address: 0x0900, source: 'basic-sys', warnings: [] }
    const h = makeHarness({ labels: { main: 0x0801 }, buildResult })

    const result = (await h.tool.execute({ entry: 'main', resume: false }, h.context)) as Record<
      string,
      unknown
    >

    expect(result.pc).toBe(0x0900)
    expect(result.entryResolved).toBe(true)
    expect(h.vice.setPcCalls).toEqual([0x0900])
    expect(h.vice.optionUpdates[0]?.runAddress).toBe(0x0900)
  })

  test('keeps the current PC when entry is current while still consuming resolved metadata', async () => {
    const buildResult = makeBuild({ main: 0x0801 })
    buildResult.resolvedEntry = { address: 0x0900, source: 'main', warnings: [] }
    const h = makeHarness({ labels: { main: 0x0801 }, buildResult })

    const result = (await h.tool.execute({ entry: 'current', resume: false }, h.context)) as Record<
      string,
      unknown
    >

    expect(result.pc).toBe(0x0810)
    expect(result.entryResolved).toBe(true)
    expect(h.vice.setPcCalls).toEqual([])
    expect(h.vice.optionUpdates[0]?.runAddress).toBe(0x0900)
  })

  test('propagates resolver warnings and keeps legacy fallback warnings actionable', async () => {
    const fresh = makeBuild({ main: 0x0801 })
    fresh.resolvedEntry = {
      address: 0x0801,
      source: 'first-label',
      warnings: ['resolver warning for reload']
    }
    const h = makeHarness({ labels: { main: 0x0801 }, buildResult: fresh })
    const withWarning = (await h.tool.execute(
      { entry: 'main', resume: false },
      h.context
    )) as Record<string, unknown>
    expect(withWarning.warnings).toContain('resolver warning for reload')

    const legacy: BuildResult = {
      ok: true,
      problems: [],
      artifacts: { prg: PRG_PATH, labels: { main: 0x0801 } }
    }
    const legacyHarness = makeHarness({ labels: { main: 0x0801 }, buildResult: legacy })
    const legacyResult = (await legacyHarness.tool.execute(
      { entry: 'main', resume: false },
      legacyHarness.context
    )) as { warnings: string[]; pc: number }
    expect(legacyResult.pc).toBe(0x0801)
    expect(legacyResult.warnings.join(' ')).toMatch(/legacy.*main label.*runEntry/is)
  })

  test('a failed build leaves memory and metadata unchanged', async () => {
    const h = makeHarness({
      buildResult: {
        ok: false,
        problems: [{ severity: 'error', file: '/project/main.asm', line: 1, message: 'nope' }],
        artifacts: {}
      }
    })

    await expect(h.tool.execute({ entry: 'main', resume: false }, h.context)).rejects.toThrow(
      /build failed/i
    )

    expect(h.vice.writeCalls).toEqual([])
    expect(h.vice.optionUpdates).toEqual([])
    expect(h.recordBuild).not.toHaveBeenCalled()
  })

  test('refuses a changed layout without touching memory or metadata', async () => {
    const h = makeHarness({ oldLoad: 0x0801, newLoad: 0xc000 })

    await expect(h.tool.execute({ entry: 'main', resume: false }, h.context)).rejects.toThrow(
      /loads at/i
    )

    expect(h.vice.writeCalls).toEqual([])
    expect(h.vice.optionUpdates).toEqual([])
    expect(h.recordBuild).not.toHaveBeenCalled()
  })

  test('refuses BASIC projects without rebuilding them', async () => {
    const h = makeHarness({ entryFile: `${PROJECT_DIR}/main.bas` })

    await expect(h.tool.execute({ entry: 'main', resume: false }, h.context)).rejects.toThrow(
      /petcat/
    )

    expect(h.buildProject).not.toHaveBeenCalled()
    expect(h.vice.writeCalls).toEqual([])
    expect(h.recordBuild).not.toHaveBeenCalled()
  })

  test('refuses machines without a modelled memory layout', async () => {
    const h = makeHarness({ machine: 'vic20' })

    await expect(h.tool.execute({ entry: 'main', resume: false }, h.context)).rejects.toThrow(
      /only supported on C64 and C128/
    )
    expect(h.buildProject).not.toHaveBeenCalled()
    expect(h.vice.writeCalls).toEqual([])
  })

  test('validates the layout against the live machine, not the project config', async () => {
    const h = makeHarness({
      machine: 'c64',
      liveMachine: 'c128',
      oldLoad: 0x4000,
      newLoad: 0x4000,
      labels: { main: 0x4000 }
    })

    await expect(h.tool.execute({ entry: 'main', resume: false }, h.context)).rejects.toThrow(
      /below \$4000/
    )
    expect(h.vice.writeCalls).toEqual([])
  })

  test('idle session reports call run first before capability checks', async () => {
    const h = makeHarness({ state: 'idle' })

    await expect(h.tool.execute({ entry: 'main', resume: false }, h.context)).rejects.toThrow(
      NO_VICE_SESSION_MESSAGE
    )
    expect(h.buildProject).not.toHaveBeenCalled()
    expect(h.vice.writeCalls).toEqual([])
  })

  test('raw VICE errors never surface', async () => {
    const h = makeHarness({ state: 'idle' })
    h.buildProject.mockRejectedValue(new Error('ERROR -- Wrong syntax'))

    const rejection = h.tool.execute({ entry: 'main', resume: false }, h.context)
    await expect(rejection).rejects.toThrow(NO_VICE_SESSION_MESSAGE)
    await expect(rejection).rejects.not.toThrow(/ERROR --/)
    expect(h.buildProject).not.toHaveBeenCalled()
    expect(h.vice.writeCalls).toEqual([])
  })
})
