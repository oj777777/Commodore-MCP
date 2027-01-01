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
import { dirname, join } from 'node:path'
import { PNG } from 'pngjs'
import { afterEach, describe, expect, test } from 'vitest'
import type { ToolPermission } from '../../core/shared/ai'
import { setActiveProjectDir } from '../../core/main/project/manager'
import { BATCH_ALLOWLIST } from '../../core/main/vice/batch'
import { REPORT_EXPORT_PERMISSION_MESSAGE } from '../../core/main/vice/testReport'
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
  serverVersion: '4.0.2'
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
  test('keeps the registry at 62 tools while the batch allowlist includes memory checksum and compare', () => {
    const registry = buildToolRegistry()
    expect(registry).toHaveLength(62)
    expect(BATCH_ALLOWLIST.size).toBe(28)
    expect(BATCH_ALLOWLIST.has('memory_checksum')).toBe(true)
    expect(BATCH_ALLOWLIST.has('memory_compare')).toBe(true)
    expect(BATCH_ALLOWLIST.has('snapshot_fork')).toBe(false)
    expect(BATCH_ALLOWLIST.has('run_frames')).toBe(false)
  })

  test('is registered, read-only, not batch-allowed and has a bounded schema', () => {
    const harness = makeHarness()
    expect(harness.tool.name).toBe('test_report')
    expect(harness.tool.permission).toBe('read')
    expect(harness.tool.description.length).toBeLessThanOrEqual(200)
    expect(harness.tool.parameters).toMatchObject({ type: 'object' })
    expect((harness.tool.parameters as { required?: string[] }).required).toContain('action')
    expect(
      (
        harness.tool.parameters as {
          properties?: { maxArtifactBytes?: { description?: string } }
        }
      ).properties?.maxArtifactBytes?.description
    ).toMatch(/export\s+(?:byte\s+)?cap/i)
    expect(BATCH_ALLOWLIST.has('test_report')).toBe(false)
    expect(BATCH_ALLOWLIST.has('gameplay_test')).toBe(false)
    const registry = buildToolRegistry()
    expect(registry).toHaveLength(62)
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
      serverVersion: '4.0.2'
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
      serverVersion: '4.0.2',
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
      kind: string
      tool: string
      status: string
      ok: boolean
      build: BuildIdentity | null
      results: Array<{ tool: string; timestamp: string; build: BuildIdentity | null }>
    }
    expect(manifest).toMatchObject({
      kind: 'test_report',
      tool: 'test_report',
      status: 'completed',
      ok: false
    })
    expect(manifest.build).toEqual(FIXED_BUILD)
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
      const exportParent = join(harness.projectDir, 'out')
      const exportDir = join(exportParent, 'report')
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
      chmodSync(exportParent, 0o500)
      let failure: unknown
      try {
        failure = await harness
          .invoke({ action: 'finish', exportPath: 'out/report' })
          .catch((error: unknown) => error)
      } finally {
        chmodSync(exportParent, 0o700)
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
    const exportParent = join(harness.projectDir, 'out')
    const exportDir = join(exportParent, 'report')
    const assetsDir = join(exportDir, 'assets')
    const reportsDir = join(harness.artifactsDir, 'reports')
    mkdirSync(assetsDir, { recursive: true })
    writeFileSync(join(exportDir, 'report.html'), 'old-html')
    writeFileSync(join(exportDir, 'report.json'), 'old-json')
    const results = [
      { tool: 'screen_diff', ok: true, summary: 'diff', evidenceRefs: ['diffs/shot.png'] }
    ]
    chmodSync(exportParent, 0o500)
    let failure: unknown
    try {
      failure = await harness
        .invoke({ action: 'generate', exportPath: 'out/report', results })
        .catch((error: unknown) => error)
    } finally {
      chmodSync(exportParent, 0o700)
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

const toolReportFixture = JSON.parse(
  readFileSync(join(process.cwd(), 'tests', 'fixtures', 'v4', 'report-manifests.json'), 'utf8')
) as { cases: Array<{ id: string; manifestPath: string; manifest?: Record<string, unknown> }> }

function toolFixtureManifest(id: string): Record<string, unknown> {
  const entry = toolReportFixture.cases.find((candidate) => candidate.id === id)
  if (!entry?.manifest) throw new Error(`Missing fixture manifest: ${id}`)
  return JSON.parse(JSON.stringify(entry.manifest)) as Record<string, unknown>
}

function writeArtifactFile(harness: Harness, relativePath: string, content: string | Buffer): void {
  const target = join(harness.artifactsDir, ...relativePath.split('/'))
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, content)
}

function writeToolFixture(harness: Harness, id: string, withHtml = false): string {
  const manifest = toolFixtureManifest(id)
  const runId = String(manifest.runId)
  writeArtifactFile(
    harness,
    `reports/${runId}/report.json`,
    `${JSON.stringify(manifest, null, 2)}\n`
  )
  if (withHtml) {
    writeArtifactFile(harness, `reports/${runId}/report.html`, '<!doctype html><p>fixture</p>\n')
  }
  return runId
}

describe('test_report six-kind list and export tool contract', () => {
  test('validates list kind filters, title length and export action-specific fields strictly', () => {
    const harness = makeHarness()
    expect(harness.tool.parse({ action: 'list', kind: 'test_report' })).toMatchObject({
      action: 'list',
      kind: 'test_report'
    })
    expect(
      harness.tool.parse({ action: 'list', kind: ['sid_compare', 'sprite_mux_check'] })
    ).toMatchObject({ action: 'list', kind: ['sid_compare', 'sprite_mux_check'] })
    expect(
      harness.tool.parse({
        action: 'generate',
        title: 't'.repeat(200),
        results: []
      }).title
    ).toHaveLength(200)
    for (const invalid of [
      { action: 'list', kind: [] },
      { action: 'list', kind: ['test_report', 'test_report'] },
      { action: 'list', kind: ['not_a_kind'] },
      {
        action: 'list',
        kind: [
          'test_report',
          'gameplay_test',
          'run_frames',
          'snapshot_fork',
          'sid_compare',
          'sprite_mux_check',
          'test_report'
        ]
      },
      { action: 'list', kind: 'test_report', runId: 'run-1' },
      { action: 'list', kind: 'test_report', includeEvidence: true },
      { action: 'list', kind: 'test_report', overwrite: true },
      { action: 'generate', title: 't'.repeat(201), results: [] },
      { action: 'generate', runId: 'run-1', results: [] },
      { action: 'generate', includeEvidence: true, results: [] },
      { action: 'generate', overwrite: true, results: [] },
      { action: 'finish', overwrite: true },
      { action: 'export' },
      { action: 'export', runId: 'run-1' },
      { action: 'export', exportPath: 'out' },
      { action: 'export', runId: '../escape', exportPath: 'out' },
      { action: 'export', runId: 'run-1', exportPath: '' },
      { action: 'export', runId: 'run-1', exportPath: 'out', kind: 'test_report' },
      { action: 'export', runId: 'run-1', exportPath: 'out', name: 'n' },
      { action: 'export', runId: 'run-1', exportPath: 'out', title: 't' },
      { action: 'export', runId: 'run-1', exportPath: 'out', includeImages: true },
      { action: 'export', runId: 'run-1', exportPath: 'out', maxReports: 2 },
      { action: 'export', runId: 'run-1', exportPath: '../escape' },
      { action: 'export', runId: 'run-1', exportPath: '/abs/out' },
      { action: 'export', runId: 'run-1', exportPath: 'bad\0out' }
    ]) {
      expect(() => harness.tool.parse(invalid), JSON.stringify(invalid)).toThrow()
    }
    const parsedExport = harness.tool.parse({
      action: 'export',
      runId: 'run-1',
      exportPath: 'out/report',
      includeEvidence: false,
      overwrite: true
    })
    expect(parsedExport).toMatchObject({
      action: 'export',
      runId: 'run-1',
      exportPath: 'out/report',
      includeEvidence: false,
      overwrite: true
    })
  })

  test('lists mixed six-kind artifacts with kind filters using static read only', async () => {
    const harness = makeHarness({ permissions: ['read'] })
    const testRun = writeToolFixture(harness, 'new-test_report', true)
    const gameplayRun = writeToolFixture(harness, 'new-gameplay_test')
    const sidRun = writeToolFixture(harness, 'new-sid_compare')
    writeArtifactFile(harness, 'reports/malformed-invalid-json/report.json', '{not json')

    const all = await harness.invoke({ action: 'list' })
    expect(all).toMatchObject({ action: 'list', ok: true, count: 3 })
    expect(
      (all.reports as Array<{ runId: string; kind: string }>).map((r) => r.runId).sort()
    ).toEqual([gameplayRun, sidRun, testRun].sort())
    const filtered = await harness.invoke({
      action: 'list',
      kind: ['gameplay_test', 'sid_compare']
    })
    expect(filtered).toMatchObject({ action: 'list', ok: true, count: 2 })
    expect(
      (filtered.reports as Array<{ kind: string }>).map((report) => report.kind).sort()
    ).toEqual(['gameplay_test', 'sid_compare'])
    expect(
      (all.reports as Array<{ kind: string; tool: string; status: string; ok: boolean }>)[0]
    ).toEqual(
      expect.objectContaining({
        kind: expect.any(String),
        tool: expect.any(String),
        status: expect.any(String),
        ok: expect.any(Boolean)
      })
    )
    expect(String((all.warnings as string[]).join(' '))).toContain('malformed-invalid-json')
  })

  test('requires write for export before reads, preflights paths and returns the exact response', async () => {
    const readOnly = makeHarness({ permissions: ['read'] })
    writeToolFixture(readOnly, 'new-test_report', true)
    const denied = await readOnly
      .invoke({ action: 'export', runId: 'missing-bundle', exportPath: 'out/report' })
      .catch((error: unknown) => error)
    expect(denied).toBeInstanceOf(Error)
    expect((denied as Error).message).toBe(REPORT_EXPORT_PERMISSION_MESSAGE)
    expect(existsSync(join(readOnly.projectDir, 'out', 'report'))).toBe(false)

    const harness = makeHarness({ permissions: ['read', 'write'] })
    const preflightBeforeRead = await harness
      .invoke({ action: 'export', runId: 'missing-bundle', exportPath: '../escape' })
      .catch((error: unknown) => error)
    expect(preflightBeforeRead).toBeInstanceOf(Error)
    expect((preflightBeforeRead as Error).message).toMatch(/outside|traversal|relative|project/i)
    expect((preflightBeforeRead as Error).message).not.toMatch(/not found/i)
    mkdirSync(join(harness.root, 'outside'), { recursive: true })
    symlinkSync(join(harness.root, 'outside'), join(harness.projectDir, 'link-dir'), 'dir')
    const symlinkBeforeRead = await harness
      .invoke({ action: 'export', runId: 'missing-bundle', exportPath: 'link-dir/out' })
      .catch((error: unknown) => error)
    expect((symlinkBeforeRead as Error).message).toMatch(/symlink/i)
    expect((symlinkBeforeRead as Error).message).not.toMatch(/not found/i)

    const png = writeEvidencePng(harness)
    const generated = await harness.invoke({
      action: 'generate',
      title: 'Export tool report',
      results: [
        {
          tool: 'screen_diff',
          ok: true,
          summary: 'diff',
          evidenceRefs: ['diffs/shot.png']
        }
      ]
    })
    const runId = String(generated.runId)
    const target = join(harness.projectDir, 'export', 'out')
    mkdirSync(target, { recursive: true })
    writeFileSync(join(target, 'keep.txt'), 'keep')
    const bundledJson = readFileSync(join(harness.artifactsDir, 'reports', runId, 'report.json'))
    const result = await harness.invoke({
      action: 'export',
      runId,
      exportPath: 'export/out'
    })
    expect(Object.keys(result).sort()).toEqual([
      'action',
      'exportPath',
      'files',
      'kind',
      'ok',
      'omitted',
      'runId',
      'warnings'
    ])
    expect(result).toMatchObject({
      action: 'export',
      ok: true,
      runId,
      kind: 'test_report',
      exportPath: target,
      omitted: [],
      warnings: []
    })
    expect((result.files as Array<{ path: string }>).map((file) => file.path)).toEqual([
      'assets/image-1.png',
      'diffs/shot.png',
      'report.html',
      'report.json'
    ])
    expect(readFileSync(join(target, 'keep.txt'), 'utf8')).toBe('keep')
    expect(readFileSync(join(target, 'report.json'))).toEqual(bundledJson)
    expect(readFileSync(join(target, 'assets', 'image-1.png'))).toEqual(png)
    expect(readFileSync(join(target, 'diffs', 'shot.png'))).toEqual(png)

    const conflict = await harness
      .invoke({ action: 'export', runId, exportPath: 'export/out' })
      .catch((error: unknown) => error)
    expect(conflict).toBeInstanceOf(Error)
    expect((conflict as Error).message).toMatch(/already exists/i)
    const overwritten = await harness.invoke({
      action: 'export',
      runId,
      exportPath: 'export/out',
      overwrite: true
    })
    expect(overwritten).toMatchObject({ action: 'export', ok: true, kind: 'test_report' })

    const coreOnly = await harness.invoke({
      action: 'export',
      runId,
      exportPath: 'export/core-only',
      includeEvidence: false
    })
    expect((coreOnly.files as Array<{ path: string }>).map((file) => file.path)).toEqual([
      'report.html',
      'report.json'
    ])
    expect(readdirSync(join(harness.projectDir, 'export', 'core-only')).sort()).toEqual([
      'report.html',
      'report.json'
    ])
  })

  test('collects new six-kind tools, action filters, batch warnings and compact results through dispatch', async () => {
    const harness = makeHarness({ permissions: ['read'] })
    const tools: McpToolDef[] = [
      fakeTool('memory_checksum', async () => ({
        address: 0,
        length: 4,
        algorithm: 'fnv1a32',
        digest: 'deadbeef',
        bytesRead: 4,
        space: 'ram',
        expected: 'deadbeef',
        compare: 'eq',
        matches: true
      })),
      fakeTool('memory_compare', async () => ({
        identical: false,
        lengthA: 4,
        lengthB: 4,
        comparedBytes: 4,
        lengthEqual: true,
        lengthMismatch: false,
        mismatchCount: 1,
        firstMismatch: null,
        mismatches: [],
        mismatchesTruncated: false,
        maxMismatches: 64,
        includeValues: true,
        a: { address: 0, length: 4, space: 'ram' },
        b: { address: 0, length: 4, space: 'ram' }
      })),
      fakeTool('run_frames', async () => ({
        ok: true,
        status: 'completed',
        framesRequested: 2,
        framesAdvanced: 2,
        checksSummary: { samples: 1, passed: true, failures: [] },
        failures: [],
        warnings: []
      })),
      fakeTool('snapshot_fork', async () => ({
        ok: false,
        status: 'completed',
        source: 'snapshot',
        summary: { total: 1, passed: 0, failed: 1 },
        trials: [],
        warnings: ['trial failed']
      })),
      fakeTool('sid_compare', async (args) => ({
        action: (args as { action?: string }).action ?? 'compare',
        ok: true,
        decision: 'PASS',
        warnings: []
      })),
      fakeTool('sprite_mux_check', async () => ({
        ok: false,
        supported: true,
        decision: 'INCONCLUSIVE',
        warnings: ['partial']
      })),
      fakeTool('visual_regression', async (args) => ({
        action: (args as { action?: string }).action,
        ok: true
      })),
      fakeTool('screenshot_sequence', async () => ({
        captures: [],
        __mcpImages: [{ data: 'BBBB', mimeType: 'image/png' }]
      })),
      fakeTool('screenshot', async () => ({ path: 'frames/x.png' })),
      fakeTool('artifact', async () => ({ action: 'list', ok: true })),
      fakeTool('batch_execute', async () => ({
        steps: [
          {
            tool: 'memory_checksum',
            ok: true,
            result: { algorithm: 'crc32', digest: 'abcd', address: 0, length: 2 }
          },
          { tool: 'memory_read', ok: true, result: { bytes: [1] } },
          { tool: 'assert_memory', ok: true },
          {
            tool: 'gameplay_test',
            ok: true,
            result: { ok: true, scenario: { name: 'nested' }, evidence: {} }
          },
          { tool: 'batch_execute', ok: true, result: { steps: [] } }
        ]
      })),
      fakeTool('test_report', async () => ({ ok: true }))
    ]
    const { call, rawCall } = makeServer(harness, tools)
    await call('memory_checksum', { address: 0, length: 4 })
    await call('test_report', { action: 'start', title: 'Six kind hook' })
    await call('memory_checksum', { address: 0, length: 4 })
    await call('memory_compare', { a: {}, b: {} })
    await call('run_frames', { frames: 2 })
    await call('snapshot_fork', { trials: [] })
    await call('sid_compare', { action: 'compare' })
    await call('sid_compare', { action: 'list' })
    await call('sprite_mux_check', {})
    await call('visual_regression', { action: 'list' })
    await call('visual_regression', { action: 'delete' })
    await call('screenshot', {})
    await call('artifact', { action: 'list' })
    await call('screenshot_sequence', {})
    await call('batch_execute', { steps: [] })
    const failed = await rawCall('test_report', { action: 'export', runId: 'x', exportPath: 'out' })
    expect(failed.isError).toBe(true)
    const finished = (await call('test_report', { action: 'finish' })) as Record<string, unknown>
    expect(finished.ok).toBe(true)
    const reportDir = join(harness.artifactsDir, 'reports', String(finished.runId))
    const rawManifest = readFileSync(join(reportDir, 'report.json'), 'utf8')
    expect(rawManifest).not.toContain('__mcpImage')
    expect(rawManifest).not.toContain('data:image')
    expect(rawManifest).not.toContain('AAAA')
    expect(rawManifest).not.toContain('BBBB')
    const manifest = JSON.parse(rawManifest) as {
      kind: string
      results: Array<{ tool: string; ok: boolean; details?: Record<string, unknown> }>
      warnings: string[]
      summary: { total: number; pass: number; fail: number; warn: number }
    }
    expect(manifest.kind).toBe('test_report')
    expect(manifest.results.map((entry) => entry.tool)).toEqual([
      'memory_checksum',
      'memory_compare',
      'run_frames',
      'snapshot_fork',
      'sid_compare',
      'sprite_mux_check',
      'screenshot_sequence',
      'memory_checksum'
    ])
    expect(manifest.results[1].ok).toBe(false)
    expect(manifest.results[3].ok).toBe(false)
    expect(manifest.results[5].ok).toBe(false)
    expect(manifest.results[6].details).not.toHaveProperty('__mcpImages')
    const warnings = manifest.warnings.join('\n')
    expect(warnings).toContain('non-collected')
    expect(warnings).toContain('memory_read')
    expect(warnings).toContain('missing')
    expect(warnings).toContain('assert_memory')
    expect(warnings).toContain('gameplay_test')
    expect(manifest.results.every((entry) => typeof entry.tool === 'string')).toBe(true)
  })
})

describe('test_report input_replay verification fields and defensive warnings', () => {
  const ZERO_WARNING =
    'input_replay verification found no meaningful checkpoints; add memory, screen, or register assertions or pass allowTimelineOnly: true for an explicit timeline-only pass'
  const TIMELINE_WARNING =
    'input_replay timeline-only verification passed without state assertions (allowTimelineOnly: true)'

  test('collects live verify fields, exact summaries/warnings and preserves historical entries', async () => {
    const harness = makeHarness()
    await harness.invoke({ action: 'start', title: 'Replay report' })
    const base = {
      action: 'verify',
      target: 'isolated',
      buildMismatch: false,
      framesRequested: 4,
      framesAdvanced: 4,
      eventsApplied: 0,
      mismatches: []
    }
    harness.session.recordToolResult('input_replay', { action: 'verify' }, {
      ...base,
      ok: true,
      passed: true,
      verificationMode: 'state',
      stateVerified: true,
      checkpointsSkipped: 0,
      finalCheckpointChecked: true,
      checkpointsChecked: 1,
      warnings: []
    })
    harness.session.recordToolResult('input_replay', { action: 'verify' }, {
      ...base,
      ok: true,
      passed: true,
      verificationMode: 'timeline_only',
      stateVerified: false,
      checkpointsSkipped: 0,
      finalCheckpointChecked: false,
      checkpointsChecked: 0,
      warnings: []
    })
    harness.session.recordToolResult('input_replay', { action: 'verify' }, {
      ...base,
      framesRequested: 6,
      ok: true,
      passed: true,
      verificationMode: 'state',
      stateVerified: true,
      checkpointsSkipped: 1,
      finalCheckpointChecked: false,
      checkpointsChecked: 1,
      warnings: []
    })
    harness.session.recordToolResult('input_replay', { action: 'verify' }, {
      ...base,
      framesRequested: 3,
      ok: false,
      passed: false,
      verificationMode: 'timeline_only',
      stateVerified: false,
      checkpointsSkipped: 2,
      finalCheckpointChecked: false,
      checkpointsChecked: 0,
      warnings: []
    })
    harness.session.recordToolResult('input_replay', { action: 'verify' }, {
      ...base,
      ok: true,
      passed: true,
      checkpointsChecked: 1,
      warnings: []
    })
    const finished = await harness.invoke({ action: 'finish', title: 'Replay report' })
    expect(finished.summary).toEqual({ total: 5, pass: 2, fail: 1, warn: 2 })
    const reportDir = join(harness.artifactsDir, 'reports', String(finished.runId))
    const manifest = JSON.parse(readFileSync(join(reportDir, 'report.json'), 'utf8')) as {
      schemaVersion: number
      results: Array<{
        tool: string
        ok: boolean
        summary: string
        warnings: string[]
        details?: Record<string, unknown>
      }>
      summary: { total: number; pass: number; fail: number; warn: number }
    }
    expect(manifest.schemaVersion).toBe(1)
    const results = manifest.results
    expect(results[0]).toMatchObject({
      ok: true,
      summary: 'Replay verified 1 checkpoint(s), 0 mismatch(es), skipped 0 empty checkpoint(s).',
      warnings: [],
      details: {
        verificationMode: 'state',
        stateVerified: true,
        checkpointsSkipped: 0,
        finalCheckpointChecked: true
      }
    })
    expect(results[1]).toMatchObject({
      ok: true,
      summary: 'Replay timeline-only pass: 0 state checkpoints checked, skipped 0 empty checkpoint(s).',
      warnings: [TIMELINE_WARNING],
      details: {
        verificationMode: 'timeline_only',
        stateVerified: false,
        checkpointsSkipped: 0,
        finalCheckpointChecked: false
      }
    })
    expect(results[2]).toMatchObject({
      ok: true,
      summary: 'Replay verified 1 checkpoint(s), 0 mismatch(es), skipped 1 empty checkpoint(s).',
      warnings: [
        'input_replay skipped 1 empty legacy checkpoint(s)',
        'input_replay verification checked no meaningful checkpoint at final frame 6'
      ],
      details: {
        verificationMode: 'state',
        stateVerified: true,
        checkpointsSkipped: 1,
        finalCheckpointChecked: false
      }
    })
    expect(results[3]).toMatchObject({
      ok: false,
      summary: 'Replay verification failed: no meaningful checkpoints (skipped 2 empty checkpoint(s)).',
      warnings: [ZERO_WARNING, 'input_replay skipped 2 empty legacy checkpoint(s)'],
      details: {
        verificationMode: 'timeline_only',
        stateVerified: false,
        checkpointsSkipped: 2,
        finalCheckpointChecked: false
      }
    })
    expect(results[4]).toMatchObject({
      ok: true,
      summary: 'Replay verified 1 checkpoint, 0 mismatches.',
      warnings: []
    })
    expect(results[4]?.details).not.toHaveProperty('verificationMode')
    expect(results[4]?.details).not.toHaveProperty('stateVerified')
  })

  test('explicit generate wakes defensive warnings with F=0 fallback and preserves legacy summaries', async () => {
    const harness = makeHarness()
    const generated = await harness.invoke({
      action: 'generate',
      title: 'Explicit replay report',
      results: [
        {
          tool: 'input_replay',
          ok: true,
          details: {
            action: 'verify',
            verificationMode: 'timeline_only',
            stateVerified: false,
            checkpointsSkipped: 0,
            finalCheckpointChecked: false,
            checkpointsChecked: 0,
            mismatches: [],
            framesRequested: 4
          }
        },
        {
          tool: 'input_replay',
          ok: true,
          details: {
            action: 'verify',
            verificationMode: 'state',
            stateVerified: true,
            checkpointsSkipped: 2,
            finalCheckpointChecked: false,
            checkpointsChecked: 1,
            mismatches: [],
            framesRequested: 9
          }
        },
        {
          tool: 'input_replay',
          ok: false,
          details: {
            action: 'verify',
            verificationMode: 'timeline_only',
            stateVerified: false,
            checkpointsSkipped: 1,
            finalCheckpointChecked: false,
            checkpointsChecked: 0,
            mismatches: [],
            framesRequested: 3
          }
        },
        {
          tool: 'input_replay',
          ok: true,
          summary: 'Legacy explicit summary.',
          warnings: [],
          details: {
            action: 'verify',
            checkpointsChecked: 1,
            mismatches: [],
            framesRequested: 2
          }
        },
        {
          tool: 'input_replay',
          ok: true,
          details: {
            action: 'verify',
            verificationMode: 'state',
            stateVerified: true,
            checkpointsSkipped: 0,
            finalCheckpointChecked: false,
            checkpointsChecked: 0,
            mismatches: []
          }
        }
      ]
    })
    expect(generated.summary).toEqual({ total: 5, pass: 1, fail: 1, warn: 3 })
    const reportDir = join(harness.artifactsDir, 'reports', String(generated.runId))
    const manifest = JSON.parse(readFileSync(join(reportDir, 'report.json'), 'utf8')) as {
      results: Array<{ ok: boolean; summary: string; warnings: string[] }>
    }
    const results = manifest.results
    expect(results[0]).toMatchObject({
      ok: true,
      summary: 'Replay timeline-only pass: 0 state checkpoints checked, skipped 0 empty checkpoint(s).',
      warnings: [TIMELINE_WARNING]
    })
    expect(results[1]).toMatchObject({
      ok: true,
      summary: 'Replay verified 1 checkpoint(s), 0 mismatch(es), skipped 2 empty checkpoint(s).',
      warnings: [
        'input_replay skipped 2 empty legacy checkpoint(s)',
        'input_replay verification checked no meaningful checkpoint at final frame 9'
      ]
    })
    expect(results[2]).toMatchObject({
      ok: false,
      summary: 'Replay verification failed: no meaningful checkpoints (skipped 1 empty checkpoint(s)).',
      warnings: [ZERO_WARNING, 'input_replay skipped 1 empty legacy checkpoint(s)']
    })
    expect(results[3]).toMatchObject({
      ok: true,
      summary: 'Legacy explicit summary.',
      warnings: []
    })
    expect(results[4]).toMatchObject({
      ok: true,
      summary: 'Replay verified 0 checkpoint(s), 0 mismatch(es), skipped 0 empty checkpoint(s).',
      warnings: ['input_replay verification checked no meaningful checkpoint at final frame 0']
    })
  })
})
