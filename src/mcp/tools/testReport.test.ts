// SPDX-License-Identifier: GPL-3.0-or-later
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PNG } from 'pngjs'
import { afterEach, describe, expect, test } from 'vitest'
import type { ToolPermission } from '../../core/shared/ai'
import { setActiveProjectDir } from '../../core/main/project/manager'
import { BATCH_ALLOWLIST } from '../../core/main/vice/batch'
import type { BuildIdentity, BuildResult, ViceSessionState } from '../../core/shared/types'
import { McpSession } from '../session'
import { McpServer } from '../server'
import { SERVER_VERSION } from '../version'
import { buildToolRegistry } from './registry'
import { testReportTool } from './testReport'
import type { McpToolContext, McpToolDef } from './types'

const tempRoots: string[] = []
afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true })
  setActiveProjectDir(null)
})

const FIXED_BUILD: BuildIdentity = {
  schemaVersion: 1,
  buildId: 'sha256:' + 'a'.repeat(64),
  prgSha256: 'b'.repeat(64),
  prgBytes: 16,
  loadAddress: 0x0801,
  payloadLength: 14,
  entryFile: 'main.asm',
  machine: 'c64',
  toolchain: '64tass',
  createdAt: '2026-01-01T00:00:00.000Z',
  serverVersion: '3.0.0'
}

function makePng(): Buffer {
  const png = new PNG({ width: 4, height: 4 })
  for (let index = 0; index < 16; index += 1) {
    png.data[index * 4 + 3] = 0xff
  }
  return PNG.sync.write(png)
}

function writeEvidencePng(harness: Harness): Buffer {
  const png = makePng()
  const directory = join(harness.artifactsDir, 'diffs')
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'shot.png'), png)
  return png
}

interface Harness {
  root: string
  projectDir: string
  artifactsDir: string
  session: McpSession
  tool: ReturnType<typeof testReportTool>
  context: McpToolContext
  invoke: (args: unknown) => Promise<Record<string, unknown>>
  setNow: (date: Date) => void
  nextId: (id: string) => void
}

function makeHarness(options: { permissions?: ToolPermission[] } = {}): Harness {
  const root = mkdtempSync(join(tmpdir(), 'cs-test-report-tool-'))
  tempRoots.push(root)
  const projectDir = join(root, 'project')
  mkdirSync(projectDir, { recursive: true })
  writeFileSync(
    join(projectDir, 'commodore-studio.json'),
    JSON.stringify({
      schemaVersion: 1,
      name: 'report-demo',
      machine: 'c64',
      toolchain: '64tass'
    })
  )
  const artifactsDir = join(root, 'artifacts')
  let now = new Date('2026-06-01T12:00:00.000Z')
  let idCounter = 0
  let forcedId: string | undefined
  const newId = (): string => {
    if (forcedId !== undefined) {
      const value = forcedId
      forcedId = undefined
      return value
    }
    idCounter += 1
    return `run-test-${idCounter}`
  }
  const vice = {
    state: 'idle' as ViceSessionState,
    async stop(): Promise<void> {
      this.state = 'idle'
    },
    clearStartOptions(): void {
      // No start options in this unit harness.
    },
    setArtifactStore(): void {
      // Ignored.
    }
  }
  const session = new McpSession({
    projectDir,
    headless: true,
    permissions: new Set(options.permissions ?? ['read']),
    artifactDir: artifactsDir,
    vice: vice as never
  })
  const tool = testReportTool({ now: () => now, newId })
  const context: McpToolContext = {
    session,
    signal: new AbortController().signal,
    tools: new Map()
  }
  const invoke = async (args: unknown): Promise<Record<string, unknown>> =>
    (await tool.execute(tool.parse(args), context)) as Record<string, unknown>
  return {
    root,
    projectDir,
    artifactsDir,
    session,
    tool,
    context,
    invoke,
    setNow: (date) => {
      now = date
    },
    nextId: (id) => {
      forcedId = id
    }
  }
}

function contentText(envelope: unknown): string {
  const blocks = (envelope as { content?: Array<{ text?: string }> })?.content ?? []
  return blocks.find((block) => typeof block.text === 'string')?.text ?? 'null'
}

function parseContent(envelope: unknown): unknown {
  return JSON.parse(contentText(envelope))
}

function makeServer(
  harness: Harness,
  extraTools: McpToolDef[] = []
): {
  server: McpServer
  call: (name: string, args: unknown) => Promise<unknown>
  rawCall: (name: string, args: unknown) => Promise<Record<string, unknown>>
} {
  const tools = [harness.tool, ...extraTools] as unknown as McpToolDef[]
  const server = new McpServer({
    session: harness.session,
    tools,
    version: SERVER_VERSION
  })
  let id = 0
  const send = async (method: string, params?: unknown): Promise<unknown> => {
    id += 1
    const lines = await server.handleLine(
      JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) })
    )
    const message = JSON.parse(lines?.[0] ?? 'null') as {
      result?: unknown
      error?: { message?: string }
    }
    if (message.error) throw new Error(message.error.message)
    return message.result
  }
  const rawCall = async (name: string, args: unknown): Promise<Record<string, unknown>> => {
    const result = (await send('tools/call', { name, arguments: args })) as Record<string, unknown>
    return result
  }
  const call = async (name: string, args: unknown): Promise<unknown> => {
    const result = await rawCall(name, args)
    if (result.isError === true) {
      throw new Error(contentText(result))
    }
    return parseContent(result)
  }
  const initPromise = (async () => {
    await send('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'vitest', version: '1.0.0' }
    })
    await server.handleLine(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }))
  })()
  return {
    server,
    call: async (name, args) => {
      await initPromise
      return call(name, args)
    },
    rawCall: async (name, args) => {
      await initPromise
      return rawCall(name, args)
    }
  }
}

function fakeTool(
  name: string,
  execute: (args: unknown) => Promise<unknown> | unknown
): McpToolDef {
  return {
    name,
    description: `Fake ${name} tool.`,
    parameters: { type: 'object', properties: {}, required: [] },
    permission: 'read',
    parse: (args) => args,
    execute: async (args) => execute(args)
  }
}

describe('test_report tool contract', () => {
  test('is registered, read-only, not batch-allowed and has a bounded schema', () => {
    const harness = makeHarness()
    expect(harness.tool.name).toBe('test_report')
    expect(harness.tool.permission).toBe('read')
    expect(harness.tool.description.length).toBeLessThanOrEqual(200)
    expect(harness.tool.parameters).toMatchObject({ type: 'object' })
    expect((harness.tool.parameters as { required?: string[] }).required).toContain('action')
    expect(BATCH_ALLOWLIST.has('test_report')).toBe(false)
    expect(BATCH_ALLOWLIST.has('gameplay_test')).toBe(false)
    const registry = buildToolRegistry()
    expect(registry).toHaveLength(55)
    expect(registry.map((tool) => tool.name)).toContain('test_report')
    expect(harness.tool.parse({ action: 'generate', title: 'x', results: [] })).toMatchObject({
      action: 'generate',
      title: 'x'
    })
    expect(() =>
      harness.tool.parse({ action: 'list', results: [{ tool: 'assert_memory', ok: true }] })
    ).toThrow(/results/i)
    expect(() => harness.tool.parse({ action: 'list', exportPath: 'out' })).toThrow(/exportPath/i)
    expect(() =>
      harness.tool.parse({ action: 'generate', results: [{ tool: 'assert_memory' }] })
    ).toThrow(/ok/i)
    expect(() =>
      harness.tool.parse({
        action: 'generate',
        results: new Array(501).fill({ tool: 'assert_memory', ok: true })
      })
    ).toThrow(/500/)
    expect(() =>
      harness.tool.parse({ action: 'generate', maxArtifactBytes: 200 * 1024 * 1024 })
    ).toThrow()
  })

  test('start/finish/abort lifecycle writes cache reports with read permission and clears active', async () => {
    const harness = makeHarness({ permissions: ['read'] })
    const reportsDir = join(harness.artifactsDir, 'reports')

    const started = await harness.invoke({ action: 'start', name: 'My Run', title: 'Smoke Run' })
    expect(started).toMatchObject({
      action: 'start',
      ok: true,
      active: true,
      runId: 'run-test-1',
      title: 'Smoke Run',
      serverVersion: '3.0.0'
    })
    expect(existsSync(reportsDir)).toBe(false)
    await expect(harness.invoke({ action: 'start' })).rejects.toThrow(/already active/i)

    const aborted = await harness.invoke({ action: 'abort' })
    expect(aborted).toMatchObject({
      action: 'abort',
      ok: true,
      aborted: true,
      active: false,
      runId: 'run-test-1'
    })
    expect(existsSync(reportsDir)).toBe(false)
    const abortAgain = await harness.invoke({ action: 'abort' })
    expect(abortAgain).toMatchObject({ action: 'abort', ok: true, aborted: false, active: false })
    await expect(harness.invoke({ action: 'finish' })).rejects.toThrow(
      /No test report run is active/i
    )

    await harness.invoke({ action: 'start', title: 'Second Run' })
    harness.session.recordToolResult(
      'assert_memory',
      {},
      {
        assertions: [{ address: 0x1000, expected: '00', actual: '00', pass: true }]
      }
    )
    const finished = await harness.invoke({ action: 'finish' })
    expect(finished).toMatchObject({
      action: 'finish',
      ok: true,
      runId: 'run-test-2',
      reportPath: join(reportsDir, 'run-test-2', 'report.html'),
      reportJsonPath: join(reportsDir, 'run-test-2', 'report.json'),
      assetsPath: join(reportsDir, 'run-test-2', 'assets')
    })
    expect(finished.summary).toEqual({ total: 1, pass: 1, fail: 0, warn: 0 })
    const reportDir = join(reportsDir, 'run-test-2')
    expect(readdirSync(reportDir).sort()).toEqual(['assets', 'report.html', 'report.json'])
    const manifest = JSON.parse(readFileSync(join(reportDir, 'report.json'), 'utf8')) as Record<
      string,
      unknown
    >
    expect(manifest).toMatchObject({
      schemaVersion: 1,
      runId: 'run-test-2',
      title: 'Second Run',
      serverVersion: '3.0.0',
      machine: 'c64',
      videoStandard: 'PAL',
      summary: { total: 1, pass: 1, fail: 0, warn: 0 }
    })
    expect((manifest.results as Array<{ tool: string }>)[0].tool).toBe('assert_memory')
    expect(harness.session.activeTestReport).toBeNull()
    await expect(harness.invoke({ action: 'finish' })).rejects.toThrow(
      /No test report run is active/i
    )

    const listed = await harness.invoke({ action: 'list' })
    expect(listed).toMatchObject({ action: 'list', ok: true, count: 1 })
    expect((listed.reports as Array<{ runId: string }>)[0].runId).toBe('run-test-2')
  })

  test('active runs are memory-only and discarded on dispose without partial persistence', async () => {
    const harness = makeHarness()
    await harness.invoke({ action: 'start' })
    harness.session.recordToolResult('screen_diff', {}, { changedPixels: 1 })
    await harness.session.dispose()
    expect(existsSync(join(harness.artifactsDir, 'reports'))).toBe(false)
    expect(harness.session.activeTestReport).toBeNull()
  })
})

describe('test_report dispatch collection hook', () => {
  test('collects registered tool results, errors and batch children once without recursion', async () => {
    const harness = makeHarness()
    const diffPath = join(harness.artifactsDir, 'diffs', 'd.png')
    mkdirSync(join(diffPath, '..'), { recursive: true })
    writeFileSync(diffPath, makePng())
    const tools: McpToolDef[] = [
      fakeTool('assert_memory', async () => ({
        assertions: [{ address: 0x1000, expected: '00', actual: '01', pass: false }]
      })),
      fakeTool('pal_ntsc_test', async () => {
        throw new Error('pal_ntsc_test exploded')
      }),
      fakeTool('frame_budget', async () => ({
        framesMeasured: 4,
        workCycles: { avgWorkCycles: 10, peakWorkCycles: 12 },
        overrunFrames: 0,
        warnings: ['dma not modelled']
      })),
      fakeTool('batch_execute', async () => ({
        steps: [
          {
            tool: 'assert_memory',
            ok: true,
            result: { assertions: [{ address: 0x1000, expected: '00', actual: '00', pass: true }] }
          },
          {
            tool: 'screen_diff',
            ok: true,
            result: { changedPixels: 2, totalPixels: 64000, percent: 0, diffPath }
          },
          { tool: 'memory_read', ok: true, result: { bytes: [1] } },
          {
            tool: 'batch_execute',
            ok: true,
            result: { steps: [{ tool: 'assert_memory', ok: true, result: {} }] }
          }
        ],
        summary: { ok: 3, failed: 0 }
      })),
      fakeTool('memory_read', async () => ({ bytes: [1, 2] })),
      fakeTool('run', async () => ({ ok: true })),
      fakeTool('test_report', async () => ({ ok: true }))
    ]
    const { call, rawCall } = makeServer(harness, tools)

    // Calls before start and after finish are never collected.
    await call('assert_memory', { assertions: [] })
    const started = (await call('test_report', {
      action: 'start',
      title: '<script>alert(1)</script>'
    })) as Record<string, unknown>
    expect(started.ok).toBe(true)
    await call('assert_memory', { assertions: [] })
    const failed = await rawCall('pal_ntsc_test', { mode: 'equal_frames' })
    expect(failed.isError).toBe(true)
    expect(contentText(failed)).toContain('pal_ntsc_test exploded')
    await call('frame_budget', {})
    await call('batch_execute', { steps: [] })
    await call('memory_read', { start: 0, end: 1 })
    await call('run', {})
    await call('test_report', { action: 'list' })
    const finished = (await call('test_report', { action: 'finish' })) as Record<string, unknown>
    expect(finished.ok).toBe(true)
    await call('assert_memory', { assertions: [] })
    const reportDir = join(harness.artifactsDir, 'reports', String(finished.runId))
    const manifest = JSON.parse(readFileSync(join(reportDir, 'report.json'), 'utf8')) as {
      results: Array<{
        tool: string
        ok: boolean
        summary: string
        warnings: string[]
        evidenceRefs: string[]
      }>
      summary: { total: number; pass: number; fail: number; warn: number }
    }
    expect(manifest.results.map((entry) => entry.tool)).toEqual([
      'assert_memory',
      'pal_ntsc_test',
      'frame_budget',
      'assert_memory',
      'screen_diff'
    ])
    expect(manifest.results[0].ok).toBe(false)
    expect(manifest.results[1].ok).toBe(false)
    expect(manifest.results[1].summary).toContain('pal_ntsc_test exploded')
    expect(manifest.results[2].warnings).toEqual(['dma not modelled'])
    expect(manifest.results[3].ok).toBe(true)
    expect(manifest.results[4].evidenceRefs).toEqual(['diffs/d.png'])
    expect(manifest.summary).toEqual({ total: 5, pass: 2, fail: 2, warn: 1 })
    const html = readFileSync(join(reportDir, 'report.html'), 'utf8')
    expect(html).not.toMatch(/<script\b/i)
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).toContain(
      `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">`
    )
  })
})

describe('test_report generate, export permissions and pruning', () => {
  test('generates explicit reports without an active run and validates schema-limited input', async () => {
    const harness = makeHarness()
    harness.session.recordBuild({
      ok: true,
      problems: [],
      artifacts: { build: FIXED_BUILD }
    } satisfies BuildResult)
    const result = await harness.invoke({
      action: 'generate',
      title: 'Explicit <b>title</b>',
      results: [
        {
          tool: 'assert_memory',
          ok: true,
          summary: 'explicit pass',
          build: FIXED_BUILD,
          details: { assertions: [{ address: 4096, pass: true }] }
        },
        { tool: 'frame_budget', ok: false, summary: 'failed explicitly' }
      ]
    })
    expect(result).toMatchObject({ action: 'generate', ok: true, runId: 'run-test-1' })
    expect(result.summary).toEqual({ total: 2, pass: 1, fail: 1, warn: 0 })
    const reportDir = join(harness.artifactsDir, 'reports', 'run-test-1')
    const manifest = JSON.parse(readFileSync(join(reportDir, 'report.json'), 'utf8')) as {
      build: { primary: BuildIdentity; list: BuildIdentity[] }
      results: Array<{ tool: string; timestamp: string; build: BuildIdentity | null }>
    }
    expect(manifest.build.primary).toEqual(FIXED_BUILD)
    expect(manifest.build.list.map((build) => build.buildId)).toEqual([FIXED_BUILD.buildId])
    expect(manifest.results[0].timestamp).toBe('2026-06-01T12:00:00.000Z')
    expect(manifest.results[0].build).toEqual(FIXED_BUILD)
    expect(manifest.results[1].build).toBeNull()
    const html = readFileSync(join(reportDir, 'report.html'), 'utf8')
    expect(html).not.toContain('<b>title</b>')
    expect(html).toContain('Explicit &lt;b&gt;title&lt;/b&gt;')

    await expect(
      harness.invoke({
        action: 'generate',
        results: [{ tool: 'assert_memory', ok: true, details: { huge: 'x'.repeat(70_000) } }]
      })
    ).rejects.toThrow(/details/i)
    await expect(
      harness.invoke({ action: 'generate', results: [{ tool: '', ok: true }] })
    ).rejects.toThrow()
  })

  test('requires write for project export with the exact flag message and preflights before side effects', async () => {
    const readOnly = makeHarness({ permissions: ['read'] })
    const denied = await readOnly
      .invoke({ action: 'generate', exportPath: 'out/report', results: [] })
      .catch((error: unknown) => error)
    expect(denied).toBeInstanceOf(Error)
    expect((denied as Error).message).toBe(
      'Test report project export requires the write permission; start the server with --project-write.'
    )
    expect(existsSync(join(readOnly.artifactsDir, 'reports'))).toBe(false)

    await readOnly.invoke({ action: 'start' })
    const finishDenied = await readOnly
      .invoke({ action: 'finish', exportPath: 'out/report' })
      .catch((error: unknown) => error)
    expect((finishDenied as Error).message).toBe(
      'Test report project export requires the write permission; start the server with --project-write.'
    )
    expect(existsSync(join(readOnly.artifactsDir, 'reports'))).toBe(false)
    expect(readOnly.session.activeTestReport).not.toBeNull()

    const writable = makeHarness({ permissions: ['read', 'write', 'emulator-control'] })
    const fileTarget = join(writable.projectDir, 'existing-file')
    writeFileSync(fileTarget, 'x')
    const badFile = await writable
      .invoke({ action: 'generate', exportPath: 'existing-file', results: [] })
      .catch((error: unknown) => error)
    expect(badFile).toBeInstanceOf(Error)
    expect((badFile as Error).message).toMatch(/not a directory/i)
    expect(existsSync(join(writable.artifactsDir, 'reports'))).toBe(false)

    const symlinkParent = join(writable.projectDir, 'link-parent')
    mkdirSync(join(writable.root, 'outside'), { recursive: true })
    symlinkSync(join(writable.root, 'outside'), symlinkParent, 'dir')
    const badLink = await writable
      .invoke({ action: 'generate', exportPath: 'link-parent/report', results: [] })
      .catch((error: unknown) => error)
    expect((badLink as Error).message).toMatch(/symlink/i)
    expect(existsSync(join(writable.artifactsDir, 'reports'))).toBe(false)

    const traversal = await writable
      .invoke({ action: 'generate', exportPath: '../escape', results: [] })
      .catch((error: unknown) => error)
    expect((traversal as Error).message).toMatch(/outside|project/i)
    expect(existsSync(join(writable.artifactsDir, 'reports'))).toBe(false)

    const ok = await writable.invoke({
      action: 'generate',
      exportPath: 'out/report',
      results: [{ tool: 'assert_memory', ok: true, summary: 'ok' }]
    })
    expect(ok).toMatchObject({ action: 'generate', ok: true, runId: 'run-test-1' })
    const exportDir = join(writable.projectDir, 'out', 'report')
    expect(ok.exportPath).toBe(exportDir)
    expect(existsSync(join(exportDir, 'report.html'))).toBe(true)
    expect(existsSync(join(exportDir, 'report.json'))).toBe(true)
    expect(existsSync(join(exportDir, 'assets'))).toBe(true)
    expect(readFileSync(join(exportDir, 'report.html'), 'utf8')).toBe(
      readFileSync(join(writable.artifactsDir, 'reports', 'run-test-1', 'report.html'), 'utf8')
    )
  })

  test('rejects symlink and directory asset export targets for generate without side effects', async () => {
    const harness = makeHarness({ permissions: ['read', 'write'] })
    const png = writeEvidencePng(harness)
    const exportDir = join(harness.projectDir, 'out', 'report')
    const assetsDir = join(exportDir, 'assets')
    const reportsDir = join(harness.artifactsDir, 'reports')
    mkdirSync(assetsDir, { recursive: true })
    writeFileSync(join(exportDir, 'report.html'), 'old-html')
    writeFileSync(join(exportDir, 'report.json'), 'old-json')
    writeFileSync(join(assetsDir, 'keep.png'), 'keep')
    const outside = join(harness.root, 'outside.png')
    writeFileSync(outside, 'outside')
    const assetPath = join(assetsDir, 'image-1.png')
    symlinkSync(outside, assetPath)
    const results = [
      { tool: 'screen_diff', ok: true, summary: 'diff', evidenceRefs: ['diffs/shot.png'] }
    ]

    const symlinkError = await harness
      .invoke({ action: 'generate', exportPath: 'out/report', results })
      .catch((error: unknown) => error)
    expect(symlinkError).toBeInstanceOf(Error)
    expect((symlinkError as Error).message).toMatch(/symlink/i)
    expect(existsSync(reportsDir)).toBe(false)
    expect(readFileSync(join(exportDir, 'report.html'), 'utf8')).toBe('old-html')
    expect(readFileSync(join(exportDir, 'report.json'), 'utf8')).toBe('old-json')
    expect(readFileSync(join(assetsDir, 'keep.png'), 'utf8')).toBe('keep')
    expect(lstatSync(assetPath).isSymbolicLink()).toBe(true)
    expect(readFileSync(outside, 'utf8')).toBe('outside')
    expect(readdirSync(assetsDir).sort()).toEqual(['image-1.png', 'keep.png'])
    expect(readdirSync(exportDir).sort()).toEqual(['assets', 'report.html', 'report.json'])

    rmSync(assetPath)
    mkdirSync(assetPath)
    writeFileSync(join(assetPath, 'nested'), 'dir')
    const directoryError = await harness
      .invoke({ action: 'generate', exportPath: 'out/report', results })
      .catch((error: unknown) => error)
    expect(directoryError).toBeInstanceOf(Error)
    expect((directoryError as Error).message).toMatch(/not a regular file/i)
    expect(existsSync(reportsDir)).toBe(false)
    expect(readFileSync(join(exportDir, 'report.html'), 'utf8')).toBe('old-html')
    expect(readFileSync(join(exportDir, 'report.json'), 'utf8')).toBe('old-json')
    expect(readFileSync(join(assetsDir, 'keep.png'), 'utf8')).toBe('keep')
    expect(readFileSync(join(assetPath, 'nested'), 'utf8')).toBe('dir')
    expect(readdirSync(assetsDir).sort()).toEqual(['image-1.png', 'keep.png'])

    rmSync(assetPath, { recursive: true, force: true })
    const ok = await harness.invoke({ action: 'generate', exportPath: 'out/report', results })
    expect(ok).toMatchObject({ action: 'generate', ok: true })
    const runId = String(ok.runId)
    expect(readdirSync(reportsDir)).toEqual([runId])
    const cacheDir = join(reportsDir, runId)
    expect(readFileSync(join(exportDir, 'report.html'), 'utf8')).toBe(
      readFileSync(join(cacheDir, 'report.html'), 'utf8')
    )
    expect(readFileSync(join(exportDir, 'report.json'), 'utf8')).toBe(
      readFileSync(join(cacheDir, 'report.json'), 'utf8')
    )
    expect(readFileSync(join(assetsDir, 'image-1.png'))).toEqual(png)
    expect(readFileSync(join(assetsDir, 'keep.png'), 'utf8')).toBe('keep')
    expect(readdirSync(assetsDir).sort()).toEqual(['image-1.png', 'keep.png'])
    expect(readdirSync(exportDir).sort()).toEqual(['assets', 'report.html', 'report.json'])
  })

  test('preserves active run and rolls back cache on finish export asset failures, allowing abort and retry', async () => {
    const harness = makeHarness({ permissions: ['read', 'write'] })
    const png = writeEvidencePng(harness)
    const exportDir = join(harness.projectDir, 'out', 'report')
    const assetsDir = join(exportDir, 'assets')
    const reportsDir = join(harness.artifactsDir, 'reports')
    mkdirSync(assetsDir, { recursive: true })
    writeFileSync(join(exportDir, 'report.html'), 'old-html')
    writeFileSync(join(exportDir, 'report.json'), 'old-json')
    writeFileSync(join(assetsDir, 'keep.png'), 'keep')
    const outside = join(harness.root, 'outside.png')
    writeFileSync(outside, 'outside')
    const assetPath = join(assetsDir, 'image-1.png')
    symlinkSync(outside, assetPath)
    const recordEvidence = (): void => {
      harness.session.recordToolResult(
        'screen_diff',
        {},
        { changedPixels: 4, totalPixels: 64000, percent: 0, diffPath: 'diffs/shot.png' }
      )
    }

    await harness.invoke({ action: 'start', name: 'Retry Run' })
    const firstActive = harness.session.activeTestReport
    expect(firstActive).not.toBeNull()
    recordEvidence()
    const symlinkError = await harness
      .invoke({ action: 'finish', exportPath: 'out/report' })
      .catch((error: unknown) => error)
    expect(symlinkError).toBeInstanceOf(Error)
    expect((symlinkError as Error).message).toMatch(/symlink/i)
    expect(harness.session.activeTestReport?.runId).toBe(firstActive?.runId)
    expect(harness.session.activeTestReport?.results).toHaveLength(1)
    expect(existsSync(reportsDir)).toBe(false)
    expect(readFileSync(join(exportDir, 'report.html'), 'utf8')).toBe('old-html')
    expect(readFileSync(join(exportDir, 'report.json'), 'utf8')).toBe('old-json')
    expect(readFileSync(join(assetsDir, 'keep.png'), 'utf8')).toBe('keep')
    expect(lstatSync(assetPath).isSymbolicLink()).toBe(true)
    expect(readFileSync(outside, 'utf8')).toBe('outside')
    expect(readdirSync(assetsDir).sort()).toEqual(['image-1.png', 'keep.png'])
    expect(readdirSync(exportDir).sort()).toEqual(['assets', 'report.html', 'report.json'])

    const aborted = await harness.invoke({ action: 'abort' })
    expect(aborted).toMatchObject({
      action: 'abort',
      ok: true,
      aborted: true,
      runId: firstActive?.runId
    })
    expect(harness.session.activeTestReport).toBeNull()
    expect(existsSync(reportsDir)).toBe(false)

    await harness.invoke({ action: 'start', name: 'Retry Run' })
    const secondActive = harness.session.activeTestReport
    expect(secondActive).not.toBeNull()
    recordEvidence()
    rmSync(assetPath)
    mkdirSync(assetPath)
    writeFileSync(join(assetPath, 'nested'), 'dir')
    const directoryError = await harness
      .invoke({ action: 'finish', exportPath: 'out/report' })
      .catch((error: unknown) => error)
    expect(directoryError).toBeInstanceOf(Error)
    expect((directoryError as Error).message).toMatch(/not a regular file/i)
    expect(harness.session.activeTestReport?.runId).toBe(secondActive?.runId)
    expect(harness.session.activeTestReport?.results).toHaveLength(1)
    expect(existsSync(reportsDir)).toBe(false)
    expect(readFileSync(join(exportDir, 'report.html'), 'utf8')).toBe('old-html')
    expect(readFileSync(join(exportDir, 'report.json'), 'utf8')).toBe('old-json')
    expect(readFileSync(join(assetsDir, 'keep.png'), 'utf8')).toBe('keep')
    expect(readFileSync(join(assetPath, 'nested'), 'utf8')).toBe('dir')
    expect(readdirSync(assetsDir).sort()).toEqual(['image-1.png', 'keep.png'])

    rmSync(assetPath, { recursive: true, force: true })
    const retried = await harness.invoke({ action: 'finish', exportPath: 'out/report' })
    expect(retried).toMatchObject({
      action: 'finish',
      ok: true,
      runId: secondActive?.runId
    })
    expect(harness.session.activeTestReport).toBeNull()
    const runId = String(secondActive?.runId)
    const cacheDir = join(reportsDir, runId)
    expect(readdirSync(reportsDir)).toEqual([runId])
    expect(readFileSync(join(exportDir, 'report.html'), 'utf8')).toBe(
      readFileSync(join(cacheDir, 'report.html'), 'utf8')
    )
    expect(readFileSync(join(exportDir, 'report.json'), 'utf8')).toBe(
      readFileSync(join(cacheDir, 'report.json'), 'utf8')
    )
    expect(readFileSync(join(assetsDir, 'image-1.png'))).toEqual(png)
    expect(readFileSync(join(assetsDir, 'keep.png'), 'utf8')).toBe('keep')
    expect(readdirSync(assetsDir).sort()).toEqual(['image-1.png', 'keep.png'])
    expect(readdirSync(exportDir).sort()).toEqual(['assets', 'report.html', 'report.json'])
  })

  test.skipIf(
    process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0)
  )(
    'rolls back cache bundle on late finish export failure and preserves the active run',
    async () => {
      const harness = makeHarness({ permissions: ['read', 'write'] })
      const png = writeEvidencePng(harness)
      const exportDir = join(harness.projectDir, 'out', 'report')
      const assetsDir = join(exportDir, 'assets')
      const reportsDir = join(harness.artifactsDir, 'reports')
      mkdirSync(assetsDir, { recursive: true })
      writeFileSync(join(exportDir, 'report.html'), 'old-html')
      writeFileSync(join(exportDir, 'report.json'), 'old-json')
      await harness.invoke({ action: 'start', name: 'Late Failure' })
      const active = harness.session.activeTestReport
      expect(active).not.toBeNull()
      harness.session.recordToolResult(
        'screen_diff',
        {},
        { changedPixels: 4, totalPixels: 64000, percent: 0, diffPath: 'diffs/shot.png' }
      )
      chmodSync(assetsDir, 0o500)
      let failure: unknown
      try {
        failure = await harness
          .invoke({ action: 'finish', exportPath: 'out/report' })
          .catch((error: unknown) => error)
      } finally {
        chmodSync(assetsDir, 0o700)
      }
      expect(failure).toBeInstanceOf(Error)
      expect((failure as Error).message).toMatch(/EACCES|permission|export/i)
      expect(harness.session.activeTestReport?.runId).toBe(active?.runId)
      expect(harness.session.activeTestReport?.results).toHaveLength(1)
      expect(existsSync(join(reportsDir, String(active?.runId)))).toBe(false)
      expect(existsSync(reportsDir) ? readdirSync(reportsDir) : []).toEqual([])
      expect(readFileSync(join(exportDir, 'report.html'), 'utf8')).toBe('old-html')
      expect(readFileSync(join(exportDir, 'report.json'), 'utf8')).toBe('old-json')
      expect(readdirSync(assetsDir)).toEqual([])
      expect(readdirSync(exportDir).sort()).toEqual(['assets', 'report.html', 'report.json'])

      const retried = await harness.invoke({ action: 'finish', exportPath: 'out/report' })
      expect(retried).toMatchObject({ action: 'finish', ok: true, runId: active?.runId })
      expect(harness.session.activeTestReport).toBeNull()
      expect(readFileSync(join(assetsDir, 'image-1.png'))).toEqual(png)
    }
  )

  test.skipIf(
    process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0)
  )('rolls back cache bundle on late generate export failure and allows retry', async () => {
    const harness = makeHarness({ permissions: ['read', 'write'] })
    const png = writeEvidencePng(harness)
    const exportDir = join(harness.projectDir, 'out', 'report')
    const assetsDir = join(exportDir, 'assets')
    const reportsDir = join(harness.artifactsDir, 'reports')
    mkdirSync(assetsDir, { recursive: true })
    writeFileSync(join(exportDir, 'report.html'), 'old-html')
    writeFileSync(join(exportDir, 'report.json'), 'old-json')
    const results = [
      { tool: 'screen_diff', ok: true, summary: 'diff', evidenceRefs: ['diffs/shot.png'] }
    ]
    chmodSync(assetsDir, 0o500)
    let failure: unknown
    try {
      failure = await harness
        .invoke({ action: 'generate', exportPath: 'out/report', results })
        .catch((error: unknown) => error)
    } finally {
      chmodSync(assetsDir, 0o700)
    }
    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error).message).toMatch(/EACCES|permission|export/i)
    expect(existsSync(reportsDir) ? readdirSync(reportsDir) : []).toEqual([])
    expect(readFileSync(join(exportDir, 'report.html'), 'utf8')).toBe('old-html')
    expect(readFileSync(join(exportDir, 'report.json'), 'utf8')).toBe('old-json')
    expect(readdirSync(assetsDir)).toEqual([])
    expect(readdirSync(exportDir).sort()).toEqual(['assets', 'report.html', 'report.json'])

    const retried = await harness.invoke({
      action: 'generate',
      exportPath: 'out/report',
      results
    })
    expect(retried).toMatchObject({ action: 'generate', ok: true })
    const runId = String(retried.runId)
    expect(readdirSync(reportsDir)).toEqual([runId])
    expect(readFileSync(join(exportDir, 'report.html'), 'utf8')).toBe(
      readFileSync(join(reportsDir, runId, 'report.html'), 'utf8')
    )
    expect(readFileSync(join(assetsDir, 'image-1.png'))).toEqual(png)
  })

  test('lists corrupt reports with warnings and prunes old reports while preserving pins', async () => {
    const harness = makeHarness({ permissions: ['read', 'write'] })
    harness.setNow(new Date('2026-01-01T00:00:00.000Z'))
    await harness.invoke({ action: 'generate', results: [{ tool: 'assert_memory', ok: true }] })
    harness.setNow(new Date('2026-02-01T00:00:00.000Z'))
    await harness.invoke({ action: 'generate', results: [{ tool: 'assert_memory', ok: true }] })
    harness.setNow(new Date('2026-02-02T00:00:00.000Z'))
    const newest = await harness.invoke({
      action: 'generate',
      maxReports: 2,
      maxReportAgeDays: 30,
      results: [{ tool: 'assert_memory', ok: true }]
    })
    expect(newest.runId).toBe('run-test-3')
    const reportsDir = join(harness.artifactsDir, 'reports')
    expect(readdirSync(reportsDir).sort()).toEqual(['run-test-2', 'run-test-3'])

    const pin = join(harness.artifactsDir, 'benchmarks', 'speed.json')
    mkdirSync(join(pin, '..'), { recursive: true })
    writeFileSync(pin, '{"pin":true}')
    const replay = join(harness.artifactsDir, 'replays', 'r1.json')
    mkdirSync(join(replay, '..'), { recursive: true })
    writeFileSync(replay, '{"replay":true}')
    const baseline = join(harness.projectDir, 'tests', 'visual', 'title.png')
    mkdirSync(join(baseline, '..'), { recursive: true })
    writeFileSync(baseline, 'baseline')

    harness.setNow(new Date('2026-06-02T00:00:00.000Z'))
    await harness.invoke({
      action: 'generate',
      maxReports: 1,
      maxReportAgeDays: 30,
      exportPath: 'export/latest',
      results: [{ tool: 'screen_diff', ok: true, summary: 'with export' }]
    })
    expect(readdirSync(reportsDir).sort()).toEqual(['run-test-4'])

    const corruptDir = join(reportsDir, 'corrupt')
    mkdirSync(corruptDir, { recursive: true })
    writeFileSync(join(corruptDir, 'report.json'), '{bad')
    const listed = await harness.invoke({ action: 'list' })
    expect(listed).toMatchObject({ action: 'list', ok: true, count: 1 })
    expect((listed.reports as Array<{ runId: string }>)[0].runId).toBe('run-test-4')
    expect((listed.warnings as string[]).join(' ')).toContain('corrupt')
    expect(existsSync(pin)).toBe(true)
    expect(existsSync(replay)).toBe(true)
    expect(existsSync(baseline)).toBe(true)
    expect(existsSync(join(harness.projectDir, 'export', 'latest', 'report.html'))).toBe(true)
  })
})
