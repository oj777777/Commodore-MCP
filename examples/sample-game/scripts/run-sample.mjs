#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Run the committed Orbit Scoop sample workflow against a real VICE session
 * over MCP stdio without modifying the checked-in sample project:
 *   build -> run -> test_report start ->
 *   gameplay_test -> visual_regression compare -> input_replay verify ->
 *   performance_regression compare -> test_report finish
 *
 * The project is copied to a temporary directory; the committed replay and
 * pinned performance baseline are seeded into a temporary artifact root.
 * Usage:
 *   node examples/sample-game/scripts/run-sample.mjs --server dist/main.js \
 *     [--toolchain <dir>] [--out <artifact-dir>]
 */

import { spawn } from 'node:child_process'
import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(scriptDir, '..', '..', '..')

/** Fixed internal run id used only by the sample-harness child server. */
export const SAMPLE_REPORT_RUN_ID = 'orbit-scoop-v4-sample'
export const SAMPLE_REPORT_NAME = 'orbit-scoop-v4-sample'

/** Exclude committed reports and local build output from the temporary project copy. */
export function sampleProjectCopyFilter(projectDir, source) {
  const rel = relative(projectDir, source)
  if (rel === '') return true
  const first = rel.split(/[\\/]/)[0]
  return first !== 'build' && first !== 'reports'
}

export function parseArgs(argv) {
  const options = {
    server: null,
    toolchain: null,
    out: null,
    project: join(repoRoot, 'examples', 'sample-game')
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--server') options.server = argv[++index]
    else if (arg === '--toolchain') options.toolchain = argv[++index]
    else if (arg === '--out') options.out = resolve(argv[++index])
    else if (arg === '--project') options.project = resolve(argv[++index])
    else if (arg === '--help' || arg === '-h') options.help = true
    else throw new Error(`Unknown argument ${arg}`)
  }
  return options
}

export function defaultServer() {
  const candidates = [join(repoRoot, 'dist', 'main.js'), join(repoRoot, 'out', 'main', 'mcp.js')]
  return candidates.find((candidate) => existsSync(candidate)) ?? null
}

class McpClient {
  constructor({ server, project, artifactDir, toolchain, env = process.env }) {
    const isScript = /\.(?:js|mjs|cjs)$/.test(server)
    const command = isScript ? process.execPath : server
    const args = isScript ? [server] : []
    args.push('--project', project, '--full', '--headless', '--artifact-dir', artifactDir)
    if (toolchain) args.push('--toolchain', toolchain)
    this.child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], env })
    this.buffer = ''
    this.pending = new Map()
    this.nextId = 1
    this.child.stdout.setEncoding('utf8')
    this.child.stdout.on('data', (chunk) => {
      this.buffer += chunk
      for (;;) {
        const newline = this.buffer.indexOf('\n')
        if (newline === -1) return
        const line = this.buffer.slice(0, newline)
        this.buffer = this.buffer.slice(newline + 1)
        if (!line.trim()) continue
        const message = JSON.parse(line)
        if (message.id !== undefined && this.pending.has(message.id)) {
          this.pending.get(message.id)(message)
          this.pending.delete(message.id)
        }
      }
    })
    this.child.stderr.on('data', (chunk) => process.stderr.write(chunk))
  }

  request(method, params) {
    const id = this.nextId
    this.nextId += 1
    return new Promise((resolveRequest, rejectRequest) => {
      const timer = setTimeout(
        () => rejectRequest(new Error(`Timed out calling ${method}`)),
        240000
      )
      this.pending.set(id, (message) => {
        clearTimeout(timer)
        resolveRequest(message)
      })
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  }

  async initialize() {
    await this.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'orbit-scoop-sample-runner', version: '1.0.0' }
    })
    this.child.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`
    )
  }

  async callTool(name, args = {}) {
    const response = await this.request('tools/call', { name, arguments: args })
    if (response.error) throw new Error(`${name}: ${JSON.stringify(response.error)}`)
    const blocks = response.result?.content ?? []
    const text = blocks.find((block) => block.type === 'text')?.text ?? 'null'
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = { text }
    }
    if (response.result?.isError) {
      throw new Error(`${name} failed: ${parsed?.text ?? text}`)
    }
    return parsed
  }

  async close() {
    try {
      await this.callTool('stop', {})
    } catch {
      // Tear down below regardless.
    }
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'exit' })}\n`)
    await new Promise((resolveExit) => {
      const timer = setTimeout(() => {
        this.child.kill('SIGKILL')
        resolveExit()
      }, 4000)
      this.child.once('exit', () => {
        clearTimeout(timer)
        resolveExit()
      })
    })
  }
}

function requireCondition(condition, message) {
  if (!condition) throw new Error(message)
}

/**
 * Copy an exported report bundle into `outDir` and rewrite the summary report
 * paths to the exported files before writing `summary.json`. Mutates and returns
 * the same summary object so printed and persisted output stay identical.
 */
export function writeExportSummary(summary, reportDir, outDir) {
  const target = resolve(outDir)
  let existing = false
  try {
    const stat = lstatSync(target)
    existing = true
    requireCondition(
      !stat.isSymbolicLink() && stat.isDirectory(),
      'Export target must be a real directory, not a symlink or file.'
    )
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  const parent = dirname(target)
  mkdirSync(parent, { recursive: true })
  const stageDir = mkdtempSync(join(parent, `.${basename(target)}.stage-`))
  try {
    cpSync(reportDir, stageDir, { recursive: true, force: true })
    const stageHtml = join(stageDir, 'report.html')
    const stageJson = join(stageDir, 'report.json')
    const stageAssets = join(stageDir, 'assets')
    requireCondition(existsSync(stageHtml), 'Exported report HTML is missing.')
    requireCondition(existsSync(stageJson), 'Exported report JSON is missing.')
    requireCondition(existsSync(stageAssets), 'Exported report assets are missing.')
    summary.report = {
      ...summary.report,
      exportDir: outDir,
      reportHtml: join(outDir, 'report.html'),
      reportJson: join(outDir, 'report.json'),
      assetsDir: join(outDir, 'assets')
    }
    writeFileSync(join(stageDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`)
    if (existing) rmSync(target, { recursive: true, force: true })
    renameSync(stageDir, target)
  } catch (error) {
    rmSync(stageDir, { recursive: true, force: true })
    throw error
  }
  return summary
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    process.stdout.write(
      'Usage: run-sample.mjs [--server <built entry or command>] [--toolchain <dir>] [--out <dir>]\n'
    )
    return
  }
  const serverPath = options.server ? resolve(options.server) : defaultServer()
  if (!serverPath) throw new Error('No built MCP server found; pass --server <path or command>.')
  const toolchain = options.toolchain ? resolve(options.toolchain) : null
  const workDir = mkdtempSync(join(tmpdir(), 'orbit-scoop-sample-'))
  const projectCopy = join(workDir, 'project')
  const artifactDir = join(workDir, 'artifacts')
  cpSync(options.project, projectCopy, {
    recursive: true,
    filter: (source) => sampleProjectCopyFilter(options.project, source)
  })
  mkdirSync(join(artifactDir, 'replays'), { recursive: true })
  mkdirSync(join(artifactDir, 'benchmarks'), { recursive: true })
  const committedReplayPath = join(options.project, 'tests', 'replays', 'orbit-demo.json')
  const committedReplay = JSON.parse(readFileSync(committedReplayPath, 'utf8'))
  copyFileSync(committedReplayPath, join(artifactDir, 'replays', 'orbit-demo.json'))
  const benchmarkDir = join(options.project, 'benchmarks')
  for (const name of ['orbit-scoop.json']) {
    copyFileSync(join(benchmarkDir, name), join(artifactDir, 'benchmarks', name))
  }
  const benchmarkManifest = JSON.parse(readFileSync(join(benchmarkDir, 'orbit-scoop.json'), 'utf8'))
  copyFileSync(
    join(benchmarkDir, benchmarkManifest.pinnedPrg.file),
    join(artifactDir, 'benchmarks', benchmarkManifest.pinnedPrg.file)
  )

  const client = new McpClient({
    server: serverPath,
    project: projectCopy,
    artifactDir,
    toolchain,
    env: {
      ...process.env,
      COMMODORE_MCP_SAMPLE_REPORT_RUN_ID: SAMPLE_REPORT_RUN_ID
    }
  })
  const checks = {}
  try {
    await client.initialize()
    const build = await client.callTool('build', {})
    requireCondition(build.ok === true && build.build, 'Sample build did not succeed.')
    requireCondition(
      build.build.buildId === committedReplay.build.buildId,
      `Sample build ${build.build.buildId} does not match the committed replay build ${committedReplay.build.buildId}; rebuild and refresh sample artifacts.`
    )
    checks.build = { ok: true, buildId: build.build.buildId, prgSha256: build.build.prgSha256 }

    await client.callTool('run', {})
    const started = await client.callTool('test_report', {
      action: 'start',
      name: SAMPLE_REPORT_NAME,
      title: 'Orbit Scoop sample workflow'
    })
    const runId = started.runId

    const gameplay = await client.callTool('gameplay_test', {
      scenario: 'tests/scenarios/gameplay.json',
      includeImages: 'all'
    })
    requireCondition(
      gameplay.ok === true &&
        gameplay.scenario?.stepsFailed === 0 &&
        gameplay.scenario?.stepsSkipped === 0 &&
        gameplay.scenario?.stepsPassed === gameplay.scenario?.stepsTotal,
      `Gameplay scenario failed: ${JSON.stringify(gameplay.failure ?? gameplay.scenario)}`
    )
    checks.gameplay_test = gameplay.scenario

    const visual = await client.callTool('visual_regression', {
      name: 'title',
      after: { frames: 2, align: true },
      requireSameBuild: true
    })
    requireCondition(
      visual.ok === true && visual.pass === true && visual.metrics?.changedPixels === 0,
      `Visual regression failed: ${JSON.stringify(visual.metrics ?? visual)}`
    )
    checks.visual_regression = { pass: visual.pass, metrics: visual.metrics }

    const replay = await client.callTool('input_replay', {
      action: 'verify',
      id: 'orbit-demo'
    })
    const replayWarnings = Array.isArray(replay.warnings) ? replay.warnings : []
    const replayMismatches = Array.isArray(replay.mismatches) ? replay.mismatches : []
    requireCondition(
      replay.ok === true &&
        replay.passed === true &&
        replay.verificationMode === 'state' &&
        replay.stateVerified === true &&
        replay.finalCheckpointChecked === true &&
        replay.checkpointsSkipped === 0 &&
        replay.checkpointsChecked >= 1 &&
        replayMismatches.length === 0 &&
        replayWarnings.length === 0,
      `Input replay verify failed: ${JSON.stringify(replay.firstMismatch ?? replay)}`
    )
    checks.input_replay = {
      passed: replay.passed,
      verificationMode: replay.verificationMode,
      stateVerified: replay.stateVerified,
      finalCheckpointChecked: replay.finalCheckpointChecked,
      checkpointsChecked: replay.checkpointsChecked,
      checkpointsSkipped: replay.checkpointsSkipped,
      warnings: replayWarnings,
      framesAdvanced: replay.framesAdvanced
    }

    const performance = await client.callTool('performance_regression', {
      action: 'compare',
      baseline: 'orbit-scoop',
      candidate: 'last_build',
      frames: 120,
      warmupFrames: 2,
      metrics: ['frameBudget', 'profile']
    })
    requireCondition(
      performance.ok === true && (performance.regressions ?? []).length === 0,
      `Performance regression failed: ${JSON.stringify(performance.regressions ?? performance)}`
    )
    checks.performance_regression = {
      ok: performance.ok,
      regressions: performance.regressions ?? [],
      warnings: performance.warnings ?? []
    }

    const finished = await client.callTool('test_report', {
      action: 'finish',
      includeImages: true,
      exportPath: `reports/${runId}`
    })
    requireCondition(
      finished.ok === true && finished.summary?.fail === 0,
      `Test report finish failed: ${JSON.stringify(finished.summary ?? finished)}`
    )
    const reportDir = join(projectCopy, 'reports', runId)
    requireCondition(existsSync(join(reportDir, 'report.html')), 'Report HTML was not exported.')
    requireCondition(existsSync(join(reportDir, 'report.json')), 'Report JSON was not exported.')

    requireCondition(
      runId === SAMPLE_REPORT_RUN_ID,
      `Sample report runId ${runId} did not use the fixed sample run id ${SAMPLE_REPORT_RUN_ID}.`
    )
    const summary = {
      schemaVersion: 1,
      ok: true,
      serverVersion: finished.serverVersion,
      runId,
      build: build.build,
      checks,
      report: {
        summary: finished.summary,
        resultsCount: finished.resultsCount,
        reportHtml: join(reportDir, 'report.html'),
        reportJson: join(reportDir, 'report.json'),
        assetsDir: join(reportDir, 'assets')
      }
    }
    if (options.out) {
      writeExportSummary(summary, reportDir, options.out)
    }
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
  } finally {
    await client.close().catch(() => undefined)
    rmSync(workDir, { recursive: true, force: true })
  }
}

const invokedDirectly =
  Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (invokedDirectly) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  })
}
