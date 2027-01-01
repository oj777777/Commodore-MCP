// SPDX-License-Identifier: GPL-3.0-or-later
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve, win32 } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { PNG } from 'pngjs'
import { afterEach, describe, expect, test } from 'vitest'
import { requireViceWhenDemanded } from '../core/tests/helpers/viceCapability'
import { withViceLock } from '../core/tests/helpers/viceLock'
import { loadConfig } from '../core/main/project/config'
import { type GameplayTestResult } from '../core/main/vice/gameplay'
import { compileGameplayScenario } from '../core/main/vice/scenarioCompiler'
import {
  parsePerformanceBaselineManifest,
  type PerformanceCompareResult
} from '../core/main/vice/performanceRegression'
import { parseInputReplayJson } from '../core/main/vice/replay'
import { parseVisualManifest, type VisualBaselineManifest } from '../core/main/vice/visualRegression'
import type { BuildIdentity } from '../core/shared/types'
import { McpSession } from './session'
import { SERVER_VERSION } from './version'
import { buildToolRegistry } from './tools/registry'
import type { McpToolContext, McpToolDef } from './tools/types'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const SAMPLE = join(ROOT, 'examples', 'sample-game')
const SAMPLE_BUILD_CREATED_AT = '2026-12-31T11:39:42.132Z'
const SAMPLE_VISUAL_APPROVED_AT = '2026-12-31T11:39:46.346Z'
const SAMPLE_BUILD_ID = '967cb5d99da2d1481b43b3eb6244d7131b249470a208c21f0090095147c2ab5c'
const SAMPLE_PRG_SHA256 = 'fa5457144b2992dff74e1add1e4446a8fe0555650584fc8d24d218441635f9e4'
const SAMPLE_VISUAL_SHA256 = '7186c827007d37d73c7eed5dcbe2614880c3d0112ef8a1b9f986f4d0bad95797'
const SAMPLE_MEMORY_HASH = '871ddb3e01eab5d83da50127571cf1a7e91c307dfa227c0167b21482f7e38a1b'
const hasRealVice = await requireViceWhenDemanded()
const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

function walk(dir: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...walk(path))
    else if (entry.isFile()) files.push(path)
  }
  return files
}

function readJson<T = Record<string, unknown>>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T
}

function findReportDir(): string {
  const reportsRoot = join(SAMPLE, 'reports')
  const candidates = readdirSync(reportsRoot, { withFileTypes: true })
    .filter(
      (entry) => entry.isDirectory() && existsSync(join(reportsRoot, entry.name, 'report.json'))
    )
    .map((entry) => join(reportsRoot, entry.name))
  expect(candidates.length, 'sample reports/<runId>/report.json is missing').toBeGreaterThan(0)
  return candidates.sort().at(-1) as string
}

function reportRunId(
  reportDir: string,
  pathBasename: (value: string) => string = basename
): string {
  return pathBasename(reportDir)
}

function runSampleHelperScript(body: string): {
  status: number | null
  stdout: string
  stderr: string
} {
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', body], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024
  })
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

describe('sample project manifests and artifacts', () => {
  test('report run id extraction is portable across POSIX and Windows report paths', () => {
    const runId = 'orbit-scoop-v4-sample'
    expect(reportRunId(join('/tmp', 'reports', runId))).toBe(runId)
    expect(reportRunId(`C:\\temp\\reports\\${runId}`, win32.basename)).toBe(runId)
  })

  test('config activates the frame tick and frame budget markers by symbol', () => {
    const config = loadConfig(SAMPLE)
    expect(config).toMatchObject({
      schemaVersion: 1,
      name: 'orbit-scoop',
      machine: 'c64',
      toolchain: '64tass',
      testing: {
        gameTick: { kind: 'pc', symbol: 'frame_tick' },
        frameBudget: { marker: { kind: 'pc', symbol: 'frame_tick' } }
      }
    })
    const source = readFileSync(join(SAMPLE, 'main.asm'), 'utf8')
    expect(source.startsWith('; SPDX-License-Identifier: GPL-3.0-or-later')).toBe(true)
    expect(source).toContain('ORBIT SCOOP')
    expect(source).toContain('frame_tick:')
    expect(source.toLowerCase()).not.toContain('space invaders')
  })

  test('scenario is a valid deterministic v2 gameplay scenario with ready, repeat and memoryHash', () => {
    const raw = readJson<{
      schemaVersion: number
      ready?: { frames?: number }
      steps: Array<{
        op: string
        assertion?: { kind?: string }
        count?: number
        body?: Array<{ op: string; assertion?: { kind?: string; expected?: string } }>
      }>
    }>(join(SAMPLE, 'tests', 'scenarios', 'gameplay.json'))
    expect(raw.schemaVersion).toBe(2)
    expect(raw.ready).toEqual({ frames: 5 })
    const ops = raw.steps.map((step) => step.op)
    for (const required of ['assert', 'capture', 'joystick', 'waitFrames', 'label', 'repeat']) {
      expect(ops).toContain(required)
    }
    expect(ops).not.toContain('keyboard')
    expect(
      raw.steps.some((step) => step.op === 'assert' && step.assertion?.kind === 'memory')
    ).toBe(true)
    const repeat = raw.steps.find((step) => step.op === 'repeat')
    expect(repeat?.count).toBe(2)
    expect(repeat?.body?.[0]).toMatchObject({
      op: 'assert',
      assertion: {
        kind: 'memoryHash',
        address: 49152,
        length: 11,
        expected: SAMPLE_MEMORY_HASH
      }
    })
    expect(JSON.stringify(raw)).toContain('"screenText"')
    expect(JSON.stringify(raw)).toContain('CATCHES 02/08')
    expect(JSON.stringify(raw)).toContain('MISSES 01/03')
    expect(JSON.stringify(raw)).toContain('YOU WIN')
    expect(JSON.stringify(raw)).toContain('YOU LOSE')
    const compiled = compileGameplayScenario({
      scenario: raw,
      schemaVersion: 2,
      flags: { maxFrames: 1200 }
    })
    expect(compiled.schemaVersion).toBe(2)
    expect(compiled.ready).toMatchObject({ frames: 5 })
    expect(compiled.compiledSteps).toBe(95)
    expect(compiled.steps).toHaveLength(95)
  })

  test('replay, visual baseline and pinned performance baseline share one verified build', () => {
    const replay = parseInputReplayJson(
      readFileSync(join(SAMPLE, 'tests', 'replays', 'orbit-demo.json'))
    )
    expect(replay.schemaVersion).toBe(1)
    expect(replay.id).toBe('orbit-demo')
    expect(replay.machine).toBe('c64')
    expect(replay.videoStandard).toBe('PAL')
    expect(replay.serverVersion).toBe(SERVER_VERSION)
    expect(replay.createdAt).toBe(SAMPLE_BUILD_CREATED_AT)
    expect(replay.build.serverVersion).toBe(SERVER_VERSION)
    expect(replay.build.createdAt).toBe(SAMPLE_BUILD_CREATED_AT)
    expect(replay.frames).toBe(153)
    expect(replay.events).toHaveLength(6)
    expect(replay.events.every((event) => event.type === 'joystick')).toBe(true)
    expect(replay.checkpoints).toHaveLength(1)
    expect(replay.checkpoints[0]).toMatchObject({ frame: replay.frames })
    expect(replay.checkpoints[0]?.memory?.[0]).toMatchObject({ start: 49152, end: 49162 })
    expect(replay.checkpoints[0]?.memory?.[0]?.sha256).toMatch(/^[0-9a-f]{64}$/)

    const visualDir = join(SAMPLE, 'tests', 'visual')
    const visual = parseVisualManifest(
      readJson(join(visualDir, 'title.json')),
      'title'
    ) as VisualBaselineManifest
    expect(visual).toMatchObject({
      schemaVersion: 1,
      name: 'title',
      png: 'title.png',
      width: 320,
      height: 200,
      machine: 'c64',
      videoStandard: 'PAL',
      cropMode: 'standard',
      createdWithBuild: {
        buildId: replay.build.buildId,
        prgSha256: replay.build.prgSha256
      }
    })
    expect(visual.approvedAt).toBe(SAMPLE_VISUAL_APPROVED_AT)
    const baselinePng = readFileSync(join(visualDir, 'title.png'))
    expect(sha256(baselinePng)).toBe(visual.sha256)
    const image = PNG.sync.read(baselinePng)
    expect(image.width).toBe(320)
    expect(image.height).toBe(200)

    const benchmarkDir = join(SAMPLE, 'benchmarks')
    const benchmarkFiles = readdirSync(benchmarkDir)
    const manifestFile = benchmarkFiles.find((name) => name === 'orbit-scoop.json')
    expect(manifestFile, 'benchmarks/orbit-scoop.json is missing').toBeTruthy()
    const benchmark = parsePerformanceBaselineManifest(
      readJson(join(benchmarkDir, manifestFile as string)),
      'orbit-scoop'
    )
    expect(benchmark.build.buildId).toBe(replay.build.buildId)
    expect(benchmark.build.prgSha256).toBe(replay.build.prgSha256)
    expect(benchmark.build.serverVersion).toBe(SERVER_VERSION)
    expect(benchmark.build.createdAt).toBe(SAMPLE_BUILD_CREATED_AT)
    expect(benchmark.createdAt).toBe(SAMPLE_BUILD_CREATED_AT)
    expect(benchmark.serverVersion).toBe(SERVER_VERSION)
    expect(benchmark.viceVersion).toBe('3.9.0')
    expect(benchmark.videoStandard).toBe('PAL')
    expect(benchmark.workload).toMatchObject({ kind: 'frames', frames: 120, warmupFrames: 2 })
    expect(benchmark.metrics.frameBudget?.available).toBe(true)
    expect(benchmark.metrics.profile?.available).toBe(true)
    expect(benchmark.thresholds).toMatchObject({
      frameBudgetRegressionPercent: 5,
      totalCyclesRegressionPercent: 5,
      maxOverrunFramesDelta: 0
    })
    const pinnedPath = join(benchmarkDir, benchmark.pinnedPrg.file)
    expect(existsSync(pinnedPath)).toBe(true)
    const pinned = readFileSync(pinnedPath)
    expect(pinned.length).toBe(benchmark.pinnedPrg.bytes)
    expect(sha256(pinned)).toBe(benchmark.pinnedPrg.sha256)
    expect(benchmark.pinnedPrg.sha256).toBe(SAMPLE_PRG_SHA256)
    expect(baselinePng.length).toBeGreaterThan(0)
    expect(sha256(baselinePng)).toBe(SAMPLE_VISUAL_SHA256)
    const rawReplay = readJson<Record<string, unknown>>(
      join(SAMPLE, 'tests', 'replays', 'orbit-demo.json')
    )
    expect(rawReplay.cropMode).toBe('standard')
    expect(rawReplay.build).toMatchObject({
      buildId: SAMPLE_BUILD_ID,
      prgSha256: SAMPLE_PRG_SHA256,
      createdAt: SAMPLE_BUILD_CREATED_AT,
      serverVersion: SERVER_VERSION
    })
    expect(rawReplay.createdAt).toBe(SAMPLE_BUILD_CREATED_AT)
    expect(rawReplay.serverVersion).toBe(SERVER_VERSION)
  })

  test('committed test report is self-contained, JavaScript-free and hash-consistent', () => {
    const reportDir = findReportDir()
    const manifest = readJson<{
      schemaVersion: number
      runId: string
      serverVersion: string
      build: { buildId: string; prgSha256: string }
      results: Array<{ tool: string; ok: boolean; warnings: string[]; summary: string }>
      summary: { total: number; pass: number; fail: number; warn: number }
      artifacts: {
        html: string
        json: string
        assetsDir: string
        images: Array<{
          asset: string
          bytes: number
          sha256: string
          width: number
          height: number
          embedded: boolean
          omitted: boolean
        }>
      }
    }>(join(reportDir, 'report.json'))
    const replay = parseInputReplayJson(
      readFileSync(join(SAMPLE, 'tests', 'replays', 'orbit-demo.json'))
    )
    expect(manifest.schemaVersion).toBe(1)
    expect(manifest.runId).toBe('orbit-scoop-v4-sample')
    expect(manifest.runId).toBe(reportRunId(reportDir))
    expect(manifest.runId).not.toMatch(/[\\/]/)
    expect(manifest.serverVersion).toBe(SERVER_VERSION)
    expect(manifest.build).toMatchObject({
      buildId: replay.build.buildId,
      prgSha256: replay.build.prgSha256
    })
    expect(manifest.results.map((entry) => entry.tool)).toEqual([
      'gameplay_test',
      'visual_regression',
      'input_replay',
      'performance_regression'
    ])
    expect(manifest.results.every((entry) => entry.ok)).toBe(true)
    expect(
      manifest.results.find((entry) => entry.tool === 'performance_regression')?.warnings
    ).not.toHaveLength(0)
    expect(manifest.summary).toMatchObject({ total: 4, pass: 2, fail: 0, warn: 2 })

    const reportRaw = readJson<{
      results: Array<{
        tool: string
        build?: { serverVersion?: string; createdAt?: string }
        details?: {
          baseline?: {
            identity?: { serverVersion?: string; createdAt?: string }
            createdAt?: string
            approvedAt?: string
          }
        }
      }>
    }>(join(reportDir, 'report.json'))
    const replayResult = reportRaw.results.find((entry) => entry.tool === 'input_replay')
    expect(replayResult?.build).toMatchObject({
      serverVersion: SERVER_VERSION,
      createdAt: SAMPLE_BUILD_CREATED_AT
    })
    const performanceResult = reportRaw.results.find(
      (entry) => entry.tool === 'performance_regression'
    )
    expect(performanceResult?.details?.baseline?.identity).toMatchObject({
      serverVersion: SERVER_VERSION,
      createdAt: SAMPLE_BUILD_CREATED_AT
    })
    expect(performanceResult?.details?.baseline?.createdAt).toBe(SAMPLE_BUILD_CREATED_AT)
    expect(performanceResult?.details?.baseline?.approvedAt).toBeUndefined()
    const reportText = JSON.stringify(reportRaw)
    expect(reportText).not.toContain('2026-12-16T12:56:02.855Z')
    expect(reportText).not.toContain('2026-12-16T12:56:12.825Z')
    expect(reportText).not.toContain('"3.0.0"')
    expect(reportText).toContain(SAMPLE_VISUAL_APPROVED_AT)

    const htmlPath = join(reportDir, 'report.html')
    expect(existsSync(htmlPath)).toBe(true)
    const html = readFileSync(htmlPath, 'utf8')
    expect(html).toContain("default-src 'none'")
    expect(html).toContain('img-src data:')
    expect(html).not.toMatch(/<script\b/i)
    expect(html).not.toMatch(/\son\w+\s*=/i)
    expect(html).not.toMatch(/(?:src|href)=["']https?:/i)
    expect(html).toContain('data:image/png;base64,')
    expect(html).toContain('Orbit Scoop sample workflow')
    expect(html).toContain(SAMPLE_BUILD_CREATED_AT)
    expect(html).toContain(SAMPLE_VISUAL_APPROVED_AT)
    expect(html).not.toContain('2026-12-16T12:56:02.855Z')
    expect(html).not.toContain('2026-12-16T12:56:12.825Z')
    expect(html).not.toContain('3.0.0')

    expect(manifest.artifacts.images).toHaveLength(7)
    for (const image of manifest.artifacts.images) {
      expect(image.embedded).toBe(true)
      expect(image.omitted).toBe(false)
      const assetPath = join(reportDir, image.asset)
      expect(existsSync(assetPath), assetPath).toBe(true)
      const bytes = readFileSync(assetPath)
      expect(bytes.length).toBe(image.bytes)
      expect(sha256(bytes)).toBe(image.sha256)
      const png = PNG.sync.read(bytes)
      expect(png.width).toBe(image.width)
      expect(png.height).toBe(image.height)
    }
  })

  test('run-sample export replaces an existing output directory, removes stale files and rewrites summary paths', () => {
    const root = mkdtempSync(join(tmpdir(), 'orbit-scoop-export-'))
    tempDirs.push(root)
    const reportDir = join(root, 'project', 'reports', 'run-1')
    const outDir = join(root, 'exported')
    mkdirSync(join(reportDir, 'assets', 'nested'), { recursive: true })
    writeFileSync(join(reportDir, 'report.html'), '<html>fresh</html>\n')
    writeFileSync(join(reportDir, 'report.json'), '{"fresh":true}\n')
    writeFileSync(join(reportDir, 'assets', 'image-1.png'), 'png-bytes')
    writeFileSync(join(reportDir, 'assets', 'nested', 'image-2.png'), 'nested-png')
    mkdirSync(join(outDir, 'stale-dir', 'deep'), { recursive: true })
    writeFileSync(join(outDir, 'stale.txt'), 'stale file must disappear\n')
    writeFileSync(join(outDir, 'stale-dir', 'deep', 'old.png'), 'stale nested file\n')
    const summary = {
      schemaVersion: 1,
      ok: true,
      report: {
        reportHtml: join(reportDir, 'report.html'),
        reportJson: join(reportDir, 'report.json'),
        assetsDir: join(reportDir, 'assets')
      }
    }
    const scriptUrl = pathToFileURL(join(SAMPLE, 'scripts', 'run-sample.mjs')).href
    const result = runSampleHelperScript(`
      import { writeExportSummary } from ${JSON.stringify(scriptUrl)}
      const summary = ${JSON.stringify(summary)}
      const returned = writeExportSummary(summary, ${JSON.stringify(reportDir)}, ${JSON.stringify(outDir)})
      if (returned !== summary) process.exit(2)
      process.stdout.write(JSON.stringify(returned))
    `)
    expect(result.status, result.stderr).toBe(0)
    const printed = JSON.parse(result.stdout) as typeof summary & {
      report: typeof summary.report & { exportDir?: string }
    }
    expect(printed.report.exportDir).toBe(outDir)
    expect(printed.report.reportHtml).toBe(join(outDir, 'report.html'))
    expect(printed.report.reportJson).toBe(join(outDir, 'report.json'))
    expect(printed.report.assetsDir).toBe(join(outDir, 'assets'))
    const written = readJson<typeof printed>(join(outDir, 'summary.json'))
    expect(written.report).toEqual(printed.report)
    expect(written.report.exportDir).toBe(outDir)
    expect(written.report.reportHtml).toBe(join(outDir, 'report.html'))
    expect(written.report.reportJson).toBe(join(outDir, 'report.json'))
    expect(written.report.assetsDir).toBe(join(outDir, 'assets'))
    expect(existsSync(join(outDir, 'stale.txt'))).toBe(false)
    expect(existsSync(join(outDir, 'stale-dir'))).toBe(false)
    expect(existsSync(join(outDir, 'summary.json'))).toBe(true)
    expect(readFileSync(join(outDir, 'report.html'), 'utf8')).toBe('<html>fresh</html>\n')
    expect(readFileSync(join(outDir, 'report.json'), 'utf8')).toBe('{"fresh":true}\n')
    expect(readFileSync(join(outDir, 'assets', 'image-1.png'), 'utf8')).toBe('png-bytes')
    expect(readFileSync(join(outDir, 'assets', 'nested', 'image-2.png'), 'utf8')).toBe('nested-png')
    for (const path of [
      written.report.reportHtml,
      written.report.reportJson,
      written.report.assetsDir
    ]) {
      expect(existsSync(path), path).toBe(true)
    }
    const stageLeftovers = readdirSync(root).filter((name) => name.includes('.stage-'))
    expect(stageLeftovers).toEqual([])
  })

  test('run-sample excludes committed reports and build output and rejects unsafe export targets', () => {
    const root = mkdtempSync(join(tmpdir(), 'orbit-scoop-filter-'))
    tempDirs.push(root)
    const project = join(root, 'project')
    const reportDir = join(project, 'reports', 'run-1')
    mkdirSync(join(reportDir, 'assets'), { recursive: true })
    writeFileSync(join(reportDir, 'report.html'), '<html></html>\n')
    writeFileSync(join(reportDir, 'report.json'), '{}\n')
    writeFileSync(join(reportDir, 'assets', 'image-1.png'), 'png')
    const fileTarget = join(root, 'not-a-directory')
    writeFileSync(fileTarget, 'file\n')
    const linkTarget = join(root, 'symlink-target')
    const linkPath = join(root, 'link-dir')
    mkdirSync(linkTarget)
    symlinkSync(linkTarget, linkPath, 'dir')
    const scriptUrl = pathToFileURL(join(SAMPLE, 'scripts', 'run-sample.mjs')).href
    const result = runSampleHelperScript(`
      import { join } from 'node:path'
      import {
        SAMPLE_REPORT_RUN_ID,
        sampleProjectCopyFilter,
        writeExportSummary
      } from ${JSON.stringify(scriptUrl)}
      if (SAMPLE_REPORT_RUN_ID !== 'orbit-scoop-v4-sample') process.exit(2)
      const project = ${JSON.stringify(project)}
      const excluded = [
        join(project, 'reports'),
        join(project, 'reports', 'run-1', 'report.json'),
        join(project, 'build'),
        join(project, 'build', 'main.prg')
      ]
      for (const source of excluded) {
        if (sampleProjectCopyFilter(project, source)) process.exit(3)
      }
      for (const source of [
        join(project, 'main.asm'),
        join(project, 'tests', 'scenarios', 'gameplay.json')
      ]) {
        if (!sampleProjectCopyFilter(project, source)) process.exit(4)
      }
      const summary = { schemaVersion: 1, ok: true, report: {} }
      for (const target of [${JSON.stringify(fileTarget)}, ${JSON.stringify(linkPath)}]) {
        let failed = false
        try {
          writeExportSummary(summary, ${JSON.stringify(reportDir)}, target)
        } catch (error) {
          failed = /real directory|symlink|file/i.test(String(error))
        }
        if (!failed) process.exit(5)
      }
      process.stdout.write('ok')
    `)
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toBe('ok')
  })

  test('capture-showcase normalizes frames from decoded PNG dimensions and preserves 640x400', () => {
    const makePng = (width: number, height: number): Buffer => {
      const png = new PNG({ width, height })
      png.data.fill(255)
      return PNG.sync.write(png)
    }
    const small = makePng(320, 200)
    const large = makePng(640, 400)
    const scriptUrl = pathToFileURL(join(SAMPLE, 'scripts', 'capture-showcase.mjs')).href
    const result = runSampleHelperScript(`
      import { upscaleFramesForGif } from ${JSON.stringify(scriptUrl)}
      const frames = [
        Buffer.from(${JSON.stringify(small.toString('base64'))}, 'base64'),
        Buffer.from(${JSON.stringify(large.toString('base64'))}, 'base64')
      ]
      const out = upscaleFramesForGif(frames)
      process.stdout.write(JSON.stringify(out.map((frame) => frame.toString('base64'))))
    `)
    expect(result.status, result.stderr).toBe(0)
    const outputs = (JSON.parse(result.stdout) as string[]).map((value) =>
      Buffer.from(value, 'base64')
    )
    const smallOutput = PNG.sync.read(outputs[0] as Buffer)
    expect(smallOutput.width).toBe(640)
    expect(smallOutput.height).toBe(400)
    expect((outputs[1] as Buffer).equals(large)).toBe(true)
  })

  test('sample runner and v4 client contract fixture use commodore-mcp identity', () => {
    const runner = readFileSync(join(SAMPLE, 'scripts', 'run-sample.mjs'), 'utf8')
    expect(runner).toContain('COMMODORE_MCP_SAMPLE_REPORT_RUN_ID: SAMPLE_REPORT_RUN_ID')
    expect(runner).not.toContain(['COMMODORE', 'STUDIO', 'SAMPLE_REPORT_RUN_ID'].join('_'))
    const contract = readJson<{
      observed: { mcpInitialize: { serverInfo: { name: string }; instructions: string } }
    }>(join(ROOT, 'tests', 'fixtures', 'v4', 'cli-client-contract.json'))
    expect(contract.observed.mcpInitialize.serverInfo.name).toBe('commodore-mcp')
    expect(contract.observed.mcpInitialize.instructions).toContain('Commodore MCP')
    expect(contract.observed.mcpInitialize.instructions).not.toContain(
      ['Commodore', 'Studio'].join(' ')
    )
  })

  test('sample README documents originality, license, commands, artifacts and unconfigured checks', () => {
    const readmePath = join(SAMPLE, 'README.md')
    expect(existsSync(readmePath)).toBe(true)
    const readme = readFileSync(readmePath, 'utf8')
    expect(readme).toContain('GPL-3.0-or-later')
    expect(readme.toLowerCase()).toContain('original')
    expect(readme.toLowerCase()).toContain('no third-party')
    expect(readme.toLowerCase()).not.toContain('space invaders')
    for (const tool of [
      'build',
      'run',
      'gameplay_test',
      'input_replay',
      'visual_regression',
      'performance_regression',
      'test_report'
    ]) {
      expect(readme).toContain(tool)
    }
    for (const artifact of [
      'tests/scenarios/gameplay.json',
      'tests/replays/orbit-demo.json',
      'tests/visual/title.png',
      'benchmarks/orbit-scoop.json',
      'reports/'
    ]) {
      expect(readme).toContain(artifact)
    }
    const reportName = reportRunId(findReportDir())
    expect(readme).toContain(reportName)
    expect(readme).toContain('keyboard_matrix')
    expect(readme.toLowerCase()).toContain('skipped')
    expect(readme).toContain('capture-showcase.mjs')
    expect(readme).toContain('run-sample.mjs')
    expect(readme).toContain(
      'Orbit Scoop is a one-screen C64 star catcher and a working example of automated game testing. Play a round, replay the same inputs, and check what the game stored in memory and drew on screen.'
    )
    expect(readme).toContain('CATCHES 02/08')
    expect(readme).toContain('MISSES 01/03')
    expect(readme).toContain('95/95')
    expect(readme).toContain('$c000-$c00a')
    expect(existsSync(join(SAMPLE, 'scripts', 'capture-showcase.mjs'))).toBe(true)
    expect(existsSync(join(SAMPLE, 'scripts', 'run-sample.mjs'))).toBe(true)
    for (const script of ['capture-showcase.mjs', 'run-sample.mjs']) {
      const text = readFileSync(join(SAMPLE, 'scripts', script), 'utf8')
      expect(
        text.startsWith('#!/usr/bin/env node\n// SPDX-License-Identifier: GPL-3.0-or-later')
      ).toBe(true)
    }
  })
})

interface ToolHarness {
  session: McpSession
  call: (name: string, args: unknown) => Promise<Record<string, unknown>>
  close: () => Promise<void>
}

function makeToolHarness(projectDir: string, artifactDir: string): ToolHarness {
  const session = new McpSession({
    projectDir,
    headless: true,
    permissions: new Set(['read', 'write', 'emulator-control', 'emulator-write']),
    artifactDir,
    videoStandard: 'pal'
  })
  const tools = new Map<string, McpToolDef>(buildToolRegistry().map((tool) => [tool.name, tool]))
  const context: McpToolContext = {
    session,
    signal: new AbortController().signal,
    tools
  }
  const call = async (name: string, args: unknown): Promise<Record<string, unknown>> => {
    const tool = tools.get(name)
    if (!tool) throw new Error(`Unknown tool ${name}`)
    const parsed = tool.parse(args)
    try {
      const result = (await tool.execute(parsed, context)) as Record<string, unknown>
      session.recordToolResult(name, parsed, result)
      return result
    } catch (error) {
      session.recordToolError(name, parsed, error instanceof Error ? error.message : String(error))
      throw error
    }
  }
  return {
    session,
    call,
    close: async () => {
      await session.dispose().catch(() => undefined)
      rmSync(projectDir, { recursive: true, force: true })
      rmSync(artifactDir, { recursive: true, force: true })
    }
  }
}

test.skipIf(!hasRealVice)(
  'builds and runs the committed sample workflow in isolated real VICE',
  async () => {
    await withViceLock('sample project real-VICE workflow', async () => {
      const root = mkdtempSync(join(tmpdir(), 'commodore-sample-realvice-'))
      tempDirs.push(root)
      const projectDir = join(root, 'project')
      const artifactDir = join(root, 'artifacts')
      cpSync(SAMPLE, projectDir, {
        recursive: true,
        filter: (source) => !source.includes(`${join(SAMPLE, 'build')}`)
      })
      mkdirSync(join(artifactDir, 'replays'), { recursive: true })
      mkdirSync(join(artifactDir, 'benchmarks'), { recursive: true })
      const replayBytes = readFileSync(join(SAMPLE, 'tests', 'replays', 'orbit-demo.json'))
      writeFileSync(join(artifactDir, 'replays', 'orbit-demo.json'), replayBytes, { mode: 0o600 })
      const benchmarkDir = join(SAMPLE, 'benchmarks')
      const benchmarkManifestRaw = readFileSync(join(benchmarkDir, 'orbit-scoop.json'))
      writeFileSync(join(artifactDir, 'benchmarks', 'orbit-scoop.json'), benchmarkManifestRaw)
      const benchmark = parsePerformanceBaselineManifest(
        JSON.parse(benchmarkManifestRaw.toString('utf8')),
        'orbit-scoop'
      )
      const pinned = readFileSync(join(benchmarkDir, benchmark.pinnedPrg.file))
      writeFileSync(join(artifactDir, 'benchmarks', benchmark.pinnedPrg.file), pinned)
      const committedBaseline = readFileSync(join(SAMPLE, 'tests', 'visual', 'title.png'))

      const harness = makeToolHarness(projectDir, artifactDir)
      try {
        const built = (await harness.call('build', {})) as { ok: boolean; build?: BuildIdentity }
        expect(built.ok).toBe(true)
        expect(built.build?.buildId).toBe(benchmark.build.buildId)
        const build = built.build as BuildIdentity

        const started = await harness.call('test_report', {
          action: 'start',
          name: 'orbit-scoop-realvice',
          title: 'Real VICE sample validation'
        })
        const runId = started.runId as string

        const gameplay = (await harness.call('gameplay_test', {
          scenario: 'tests/scenarios/gameplay.json',
          includeImages: 'all'
        })) as unknown as GameplayTestResult
        expect(gameplay.ok).toBe(true)
        expect(gameplay.build.buildId).toBe(build.buildId)
        expect(gameplay.scenario).toMatchObject({
          schemaVersion: 2,
          stepsTotal: 95,
          stepsPassed: 95,
          stepsFailed: 0,
          stepsSkipped: 0
        })
        expect(gameplay.evidence.screenshots).toHaveLength(6)

        await harness.call('run', {})
        const visual = await harness.call('visual_regression', {
          name: 'title',
          after: { frames: 2, align: true },
          requireSameBuild: true
        })
        expect(visual).toMatchObject({
          action: 'compare',
          ok: true,
          pass: true,
          metrics: { changedPixels: 0, totalPixels: 64000 }
        })
        expect(readFileSync(join(projectDir, 'tests', 'visual', 'title.png'))).toEqual(
          committedBaseline
        )
        await harness.call('stop', {})

        const replay = await harness.call('input_replay', {
          action: 'verify',
          id: 'orbit-demo'
        })
        expect(replay).toMatchObject({
          action: 'verify',
          ok: true,
          passed: true,
          target: 'isolated',
          framesRequested: 153,
          framesAdvanced: 153,
          eventsApplied: 6,
          checkpointsChecked: 1,
          checkpointsSkipped: 0,
          verificationMode: 'state',
          stateVerified: true,
          finalCheckpointChecked: true,
          warnings: [],
          mismatches: []
        })
        expect((replay.build as BuildIdentity).buildId).toBe(build.buildId)

        const performance = (await harness.call('performance_regression', {
          action: 'compare',
          baseline: 'orbit-scoop',
          candidate: 'last_build',
          frames: 120,
          warmupFrames: 2,
          metrics: ['frameBudget', 'profile']
        })) as unknown as PerformanceCompareResult
        expect(performance.ok).toBe(true)
        expect(performance.regressions).toEqual([])
        expect(performance.baseline.identity.buildId).toBe(build.buildId)
        expect(performance.candidate.identity.buildId).toBe(build.buildId)

        const finished = await harness.call('test_report', {
          action: 'finish',
          includeImages: true,
          exportPath: `reports/${runId}`
        })
        expect(finished).toMatchObject({
          ok: true,
          runId,
          summary: { total: 4, pass: 2, fail: 0, warn: 2 }
        })
        const startupBarrierWarning =
          'Isolated gameplay startup barrier advanced 1 warmup frame to initialize RAM and registers before the scenario timeline; the barrier frame is not counted in framesAdvanced or maxFrames.'
        expect(gameplay.warnings).toContain(startupBarrierWarning)
        const htmlPath = join(projectDir, 'reports', runId, 'report.html')
        const jsonPath = join(projectDir, 'reports', runId, 'report.json')
        expect(existsSync(htmlPath)).toBe(true)
        expect(existsSync(jsonPath)).toBe(true)
        const report = readJson<{
          runId: string
          summary: { total: number; pass: number; fail: number; warn: number }
          results: Array<{
            tool: string
            warnings: string[]
            details?: Record<string, unknown>
          }>
        }>(jsonPath)
        expect(report.runId).toBe(runId)
        expect(report.summary).toMatchObject({ total: 4, pass: 2, fail: 0, warn: 2 })
        expect(report.results.map((entry) => entry.tool)).toEqual([
          'gameplay_test',
          'visual_regression',
          'input_replay',
          'performance_regression'
        ])
        const resultsByTool = new Map(report.results.map((entry) => [entry.tool, entry]))
        expect(resultsByTool.get('gameplay_test')?.warnings).toContain(startupBarrierWarning)
        expect(resultsByTool.get('performance_regression')?.warnings.length).toBeGreaterThan(0)
        expect(resultsByTool.get('visual_regression')?.warnings).toEqual([])
        expect(resultsByTool.get('input_replay')?.warnings).toEqual([])
        expect(resultsByTool.get('input_replay')?.details).toMatchObject({
          verificationMode: 'state',
          stateVerified: true,
          checkpointsSkipped: 0,
          finalCheckpointChecked: true
        })
        const exportedAssets = walk(join(projectDir, 'reports', runId, 'assets'))
        expect(exportedAssets).toHaveLength(7)
      } finally {
        await harness.close()
      }
    })
  },
  300_000
)
