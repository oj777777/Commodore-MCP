// SPDX-License-Identifier: GPL-3.0-or-later
import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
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
import { basename, dirname, join, relative } from 'node:path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { minimalAsmFor, type InitSignalHost } from './init'
import { runCli } from './cli-runner'
import {
  DEFAULT_CHECK_IDS,
  SMOKE_CHECK_IDS,
  formatDoctorFailureJson,
  formatDoctorHuman,
  runDoctor,
  runDoctorCommand,
  runDoctorSmokeHandshake,
  runViceMonitorProbe,
  type DoctorCheck,
  type DoctorDeps,
  type DoctorOptions,
  type DoctorSummary,
  type DoctorSmokeHandshakeResult
} from './doctor'
import { SERVER_VERSION } from './version'
import type { ViceInfo } from '../core/main/vice/client'
import type { ViceSessionClient } from '../core/main/vice/session'

let root = ''

function legacyEnv(name: string): string {
  return ['COMMODORE', 'STUDIO', name].join('_')
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cs-doctor-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function createEnv(base: string = root): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    HOME: join(base, 'home'),
    XDG_CACHE_HOME: join(base, 'cache'),
    XDG_DATA_HOME: join(base, 'data'),
    PATH: ''
  }
  mkdirSync(env.HOME as string, { recursive: true })
  mkdirSync(env.XDG_CACHE_HOME as string, { recursive: true })
  const romDir = join(env.XDG_DATA_HOME as string, 'vice', 'C64')
  mkdirSync(romDir, { recursive: true })
  writeFileSync(join(romDir, 'kernal.bin'), 'rom')
  return env
}

const VICE_BINARY_NAMES = {
  c64: 'x64sc',
  c128: 'x128',
  vic20: 'xvic',
  pet: 'xpet',
  plus4: 'xplus4'
} as const

function makeExecutable(path: string, contents = '#!/bin/sh\nexit 0\n'): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, contents)
  chmodSync(path, 0o755)
}

function addMachineRoms(env: NodeJS.ProcessEnv, machine: keyof typeof VICE_BINARY_NAMES): void {
  const directory = join(env.XDG_DATA_HOME as string, 'vice', machine.toUpperCase())
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'kernal.bin'), 'rom')
}

function writeSlowTass(path: string, recordFile: string, sleepSeconds = 5): void {
  makeExecutable(
    path,
    [
      '#!/bin/sh',
      `printf '%s\\n' "$$" > "${recordFile}"`,
      `sleep ${sleepSeconds} &`,
      `printf '%s\\n' "$!" >> "${recordFile}"`,
      'wait',
      ''
    ].join('\n')
  )
}

function writeEarlyExitTass(path: string, recordFile: string, ignoreTerm = false): void {
  makeExecutable(
    path,
    [
      '#!/bin/sh',
      'if [ "$1" = "--version" ] || [ "$1" = "-version" ]; then',
      `  printf '%s\\n' '64tass V1.60.3243'`,
      '  exit 0',
      'fi',
      'out=""',
      'prev=""',
      'for arg in "$@"; do',
      '  if [ "$prev" = "-o" ]; then out="$arg"; fi',
      '  prev="$arg"',
      'done',
      `printf '%s\\n' "$$" > "${recordFile}"`,
      ignoreTerm ? `sh -c "trap '' TERM; exec sleep 60" &` : 'sleep 60 &',
      `printf '%s\\n' "$!" >> "${recordFile}"`,
      'if [ -n "$out" ]; then printf PRG > "$out"; fi',
      'exit 0',
      ''
    ].join('\n')
  )
}

function writeStubbornTass(path: string, recordFile: string): void {
  makeExecutable(
    path,
    [
      '#!/bin/sh',
      'if [ "$1" = "--version" ] || [ "$1" = "-version" ]; then',
      `  printf '%s\\n' '64tass V1.60.3243'`,
      '  exit 0',
      'fi',
      `printf '%s\\n' "$$" > "${recordFile}"`,
      `sh -c "trap '' TERM; exec sleep 60" &`,
      `printf '%s\\n' "$!" >> "${recordFile}"`,
      'wait',
      ''
    ].join('\n')
  )
}

function readRecordedPids(recordFile: string): number[] {
  try {
    return readFileSync(recordFile, 'utf8')
      .split('\n')
      .map((line) => Number(line.trim()))
      .filter((pid) => Number.isInteger(pid) && pid > 0)
  } catch {
    return []
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitForProcessesGone(pids: number[], timeoutMs = 3000): Promise<number[]> {
  const deadline = Date.now() + timeoutMs
  let remaining = pids.filter(isProcessAlive)
  while (remaining.length > 0 && Date.now() < deadline) {
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 50))
    remaining = pids.filter(isProcessAlive)
  }
  return remaining
}

async function waitForFile(path: string, timeoutMs = 3000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(path)) return true
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 25))
  }
  return existsSync(path)
}

class FakeSignalHost implements InitSignalHost {
  readonly listeners = new Map<NodeJS.Signals, Set<() => void>>()
  readonly reRaised: NodeJS.Signals[] = []

  on(target: NodeJS.Signals, listener: () => void): void {
    const set = this.listeners.get(target) ?? new Set<() => void>()
    set.add(listener)
    this.listeners.set(target, set)
  }

  off(target: NodeJS.Signals, listener: () => void): void {
    this.listeners.get(target)?.delete(listener)
  }

  reRaise(target: NodeJS.Signals): void {
    this.reRaised.push(target)
  }

  count(target: NodeJS.Signals): number {
    return this.listeners.get(target)?.size ?? 0
  }

  emit(target: NodeJS.Signals): void {
    for (const listener of [...(this.listeners.get(target) ?? [])]) listener()
  }
}

function writeVersionFixture(
  base: string,
  options: {
    canonical?: string
    versionTs?: string
    packageVersion?: string | null
    packageName?: string
    layout?: 'monorepo' | 'standalone'
  } = {}
): string {
  const dir = join(base, 'version-fixture')
  const layout = options.layout ?? 'monorepo'
  const canonical = options.canonical ?? SERVER_VERSION
  const versionTs = options.versionTs ?? canonical
  if (layout === 'monorepo') {
    mkdirSync(join(dir, 'src', 'mcp'), { recursive: true })
    writeFileSync(join(dir, 'src', 'mcp', 'MCP_VERSION'), `${canonical}\n`)
    if (versionTs !== null) {
      writeFileSync(
        join(dir, 'src', 'mcp', 'version.ts'),
        `export const SERVER_VERSION = '${versionTs}'\n`
      )
    }
  } else {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'VERSION'), `${canonical}\n`)
    if (versionTs !== undefined) {
      mkdirSync(join(dir, 'src', 'mcp'), { recursive: true })
      writeFileSync(
        join(dir, 'src', 'mcp', 'version.ts'),
        `export const SERVER_VERSION = '${versionTs}'\n`
      )
    }
  }
  if (options.packageVersion !== null) {
    writeFileSync(
      join(dir, 'package.json'),
      `${JSON.stringify(
        {
          name: options.packageName ?? 'commodore-mcp',
          version: options.packageVersion ?? SERVER_VERSION
        },
        null,
        2
      )}\n`
    )
  }
  return dir
}

interface ProjectOptions {
  machine?: 'c64' | 'c128' | 'vic20' | 'pet' | 'plus4'
  toolchain?: string
  entry?: 'asm' | 'basic' | 'none'
  name?: string
}

function writeProject(dir: string, options: ProjectOptions = {}): void {
  mkdirSync(dir, { recursive: true })
  const machine = options.machine ?? 'c64'
  const config = {
    schemaVersion: 1,
    name: options.name ?? 'doctor-test',
    machine,
    toolchain: options.toolchain ?? '64tass'
  }
  writeFileSync(join(dir, 'commodore-studio.json'), `${JSON.stringify(config, null, 2)}\n`)
  if (options.entry === 'basic') {
    writeFileSync(join(dir, 'main.bas'), '10 PRINT "HELLO"\n20 END\n')
  } else if (options.entry !== 'none') {
    writeFileSync(join(dir, 'main.asm'), minimalAsmFor(machine))
  }
}

function snapshotTree(dir: string): Record<string, string> {
  const files: Record<string, string> = {}
  if (!existsSync(dir)) return files
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      const rel = relative(dir, full).split('\\').join('/')
      const info = lstatSync(full)
      if (info.isSymbolicLink()) {
        files[rel] = 'symlink'
      } else if (info.isDirectory()) {
        files[rel] = 'dir'
        walk(full)
      } else {
        files[rel] = `file:${readFileSync(full).toString('base64')}`
      }
    }
  }
  walk(dir)
  return files
}

function healthyDeps(
  base: string,
  overrides: Partial<DoctorDeps> = {},
  explicitEnv?: NodeJS.ProcessEnv
): DoctorDeps {
  const env = explicitEnv ?? overrides.env ?? createEnv(base)
  const deps: DoctorDeps = {
    env,
    platform: 'linux',
    arch: 'x64',
    nodeVersion: 'v22.23.0',
    cwd: base,
    now: () => Date.UTC(2026, 11, 15, 12, 0, 0),
    versionRoot: writeVersionFixture(base),
    findVice: () => ({ path: join(base, 'toolchain', 'vice', 'bin', 'x64sc'), source: 'flag' }),
    findTass: () => ({ path: join(base, 'toolchain', '64tass'), source: 'flag' }),
    findPetcat: () => ({
      path: join(base, 'toolchain', 'vice', 'bin', 'petcat'),
      source: 'flag'
    }),
    probeVersion: async (binary) =>
      /^x(?:64sc|128|vic|pet|plus4)(?:\.exe)?$/i.test(basename(binary)) ? '3.9' : '1.60.3243',
    probeViceMonitor: async () => ({
      ok: true,
      version: '3.9.0',
      binaryMonitor: true,
      durationMs: 2
    }),
    defaultArtifactRoot: () => join(base, 'artifact-cache'),
    ...overrides
  }
  return deps
}

function depsForProject(projectDir: string, overrides: Partial<DoctorDeps> = {}): DoctorDeps {
  const base = dirname(projectDir)
  return healthyDeps(base, overrides)
}

function optionsFor(projectDir: string, overrides: Partial<DoctorOptions> = {}): DoctorOptions {
  return {
    projectDir,
    smoke: false,
    json: false,
    ...overrides
  }
}

function checkById(summary: DoctorSummary, id: string): DoctorCheck {
  const found = summary.checks.find((check) => check.id === id)
  expect(found, `missing check ${id}`).toBeDefined()
  return found as DoctorCheck
}

function smokeHandshakeResult(
  overrides: Partial<DoctorSmokeHandshakeResult> = {}
): DoctorSmokeHandshakeResult {
  return {
    ran: true,
    ok: true,
    durationMs: 5,
    viceVersion: '3.9.0',
    binaryMonitor: true,
    textMonitor: true,
    cycleCount: {
      cycles: 12345,
      frame: 1,
      rasterLine: 250,
      rasterCycle: 5,
      videoStandard: 'PAL',
      cyclesPerLine: 63,
      linesPerFrame: 312,
      frameBoundaryLine: 250,
      atFrameBoundary: true
    },
    warnings: [],
    ...overrides
  }
}

function captureIo(): {
  io: { stdout: (text: string) => void; stderr: (text: string) => void }
  stdout: () => string
  stderr: () => string
} {
  let out = ''
  let err = ''
  return {
    io: {
      stdout: (text) => {
        out += text
      },
      stderr: (text) => {
        err += text
      }
    },
    stdout: () => out,
    stderr: () => err
  }
}

describe('doctor summary, checks and JSON contract', () => {
  test('reports the fixed check IDs, exact top-level fields and passes with healthy fakes', async () => {
    const projectDir = join(root, 'project')
    writeProject(projectDir)
    const before = snapshotTree(projectDir)
    const summary = await runDoctor(optionsFor(projectDir), depsForProject(projectDir))

    expect(summary.schemaVersion).toBe(1)
    expect(summary.command).toBe('doctor')
    expect(summary.ok).toBe(true)
    expect(summary.version).toBe(SERVER_VERSION)
    expect(summary.platform).toBe('linux/x64')
    expect(summary.timestamp).toBe('2026-12-15T12:00:00.000Z')
    expect(summary.checks.map((check) => check.id)).toEqual([...DEFAULT_CHECK_IDS])
    expect(summary.checks.map((check) => check.id)).not.toContain('smoke-build')
    expect(summary.checks.map((check) => check.id)).not.toContain('smoke-handshake')
    expect(summary.checks.map((check) => check.id)).not.toContain('download')
    expect(Object.keys(summary).sort()).toEqual(
      ['checks', 'command', 'ok', 'platform', 'schemaVersion', 'timestamp', 'version'].sort()
    )
    for (const check of summary.checks) {
      expect(Object.keys(check)).toEqual(
        expect.arrayContaining(['id', 'status', 'message', 'remediation'])
      )
      expect(check.status).toBe('ok')
      expect(check.message.length).toBeGreaterThan(0)
      expect(check.remediation).toBe('')
    }
    expect(checkById(summary, 'artifact-root').details).toMatchObject({
      path: join(root, 'artifact-cache'),
      writable: true
    })
    expect(snapshotTree(projectDir)).toEqual(before)
    expect(existsSync(join(projectDir, 'build'))).toBe(false)
  })

  test('warn checks leave ok true and exit 0 while fail checks set ok false and exit 1', async () => {
    const projectDir = join(root, 'project')
    writeProject(projectDir)
    const env = createEnv(root)
    const warnDeps = depsForProject(projectDir, {
      probeVersion: async () => '3.8'
    })
    const warnCapture = captureIo()
    const warnCode = await runDoctorCommand(
      optionsFor(projectDir, { json: true }),
      warnCapture.io,
      warnDeps
    )
    expect(warnCode).toBe(0)
    const warnParsed = JSON.parse(warnCapture.stdout()) as DoctorSummary
    expect(warnParsed.ok).toBe(true)
    expect(checkById(warnParsed, 'vice-version').status).toBe('warn')
    expect(checkById(warnParsed, 'vice-version').remediation).toContain('3.9')
    expect(warnCapture.stderr()).toContain('vice-version')

    const failCapture = captureIo()
    const failCode = await runDoctorCommand(
      optionsFor(projectDir, { json: true }),
      failCapture.io,
      depsForProject(projectDir, { nodeVersion: 'v22.22.1' })
    )
    expect(failCode).toBe(1)
    const failParsed = JSON.parse(failCapture.stdout()) as DoctorSummary
    expect(failParsed.ok).toBe(false)
    expect(checkById(failParsed, 'node').status).toBe('fail')
    expect(checkById(failParsed, 'node').remediation).toMatch(/Node\.js|22\.22\.2/i)
    expect(failCapture.stderr()).toContain('node')
    expect(failCapture.stderr()).toContain('22.22.2')
    expect(env).toBeDefined()
  })

  test('runs doctor through the CLI runner with pure JSON stdout and separate stderr', async () => {
    const projectDir = join(root, 'project')
    writeProject(projectDir)
    const deps = depsForProject(projectDir, { nodeVersion: 'v22.22.1' })
    const capture = captureIo()
    const code = await runCli(['doctor', '--project', projectDir, '--json'], capture.io, {
      doctor: deps
    })
    expect(code).toBe(1)
    const parsed = JSON.parse(capture.stdout()) as DoctorSummary
    expect(parsed.command).toBe('doctor')
    expect(parsed.ok).toBe(false)
    expect(capture.stdout()).not.toContain('[fail]')
    expect(capture.stderr()).toContain('node')
  })

  test('human output lists status, message, remediation, details and a summary', async () => {
    const projectDir = join(root, 'project')
    writeProject(projectDir)
    const summary = await runDoctor(
      optionsFor(projectDir),
      depsForProject(projectDir, { nodeVersion: 'v22.22.1' })
    )
    const human = formatDoctorHuman(summary)
    expect(human).toContain('Commodore MCP doctor')
    expect(human).toContain(SERVER_VERSION)
    expect(human).toContain('linux/x64')
    for (const check of summary.checks) {
      expect(human).toContain(check.id)
      expect(human).toContain(check.message)
    }
    expect(human).toContain('[fail]')
    expect(human).toContain('remediation:')
    expect(human).toContain('details:')
    expect(human).toContain('Summary:')
    expect(human).toMatch(/fail/i)
    expect(human.endsWith('\n')).toBe(true)
  })

  test('defaults the --project directory to the current working directory', async () => {
    const projectDir = join(root, 'cwd-project')
    writeProject(projectDir)
    const summary = await runDoctor(
      { smoke: false, json: false },
      depsForProject(projectDir, { cwd: projectDir })
    )
    expect(checkById(summary, 'config').status).toBe('ok')
    expect(checkById(summary, 'entry').status).toBe('ok')
    expect(summary.ok).toBe(true)
  })

  test('adds the download check only when --check-download is explicit and never probes by default', async () => {
    const projectDir = join(root, 'project')
    writeProject(projectDir)
    const probeDownload = vi.fn(async () => ({
      ok: true,
      message: 'Toolchain release checksum is reachable (3.9).',
      checksum: 'a'.repeat(64),
      url: 'https://example.invalid/checksum.sha256'
    }))
    const normal = await runDoctor(
      optionsFor(projectDir),
      depsForProject(projectDir, { probeDownload })
    )
    expect(probeDownload).not.toHaveBeenCalled()
    expect(normal.checks.map((check) => check.id)).not.toContain('download')

    const checked = await runDoctor(
      optionsFor(projectDir, { checkDownload: true }),
      depsForProject(projectDir, { probeDownload })
    )
    expect(probeDownload).toHaveBeenCalledTimes(1)
    expect(checkById(checked, 'download').status).toBe('ok')
    expect(checkById(checked, 'download').details).toMatchObject({
      checksumSha256: 'a'.repeat(64),
      version: '3.9'
    })

    const failed = await runDoctor(
      optionsFor(projectDir, { checkDownload: true }),
      depsForProject(projectDir, {
        probeDownload: async () => ({ ok: false, error: 'ECONNREFUSED' })
      })
    )
    expect(checkById(failed, 'download').status).toBe('fail')
    expect(checkById(failed, 'download').remediation).toMatch(/network|check-download/i)
    expect(failed.ok).toBe(false)
  })

  test('download check rejects malformed or missing checksum metadata', async () => {
    const projectDir = join(root, 'project')
    writeProject(projectDir)
    const urls: string[] = []
    const malformed = await runDoctor(
      optionsFor(projectDir, { checkDownload: true }),
      depsForProject(projectDir, {
        fetch: async (input) => {
          urls.push(String(input))
          return new Response('this is not a sha256 digest', { status: 200 })
        }
      })
    )
    expect(urls).toHaveLength(1)
    expect(urls[0]).toContain(
      'https://github.com/oj777777/Commodore-MCP/releases/download/toolchain-v3.9/'
    )
    expect(urls[0]).toContain('commodore-mcp-toolchain-3.9-linux-x64.tar.gz.sha256')
    expect(urls[0]).not.toContain(['commodore', 'studio'].join('-'))
    const malformedCheck = checkById(malformed, 'download')
    expect(malformedCheck.status).toBe('fail')
    expect(malformedCheck.message).toMatch(/checksum|digest|sha256/i)
    expect(malformedCheck.remediation).toMatch(/check-download|network/i)

    const shortDigest = await runDoctor(
      optionsFor(projectDir, { checkDownload: true }),
      depsForProject(projectDir, {
        fetch: async () => new Response(`sha256 ${'abc123'}`, { status: 200 })
      })
    )
    expect(checkById(shortDigest, 'download').status).toBe('fail')
    expect(checkById(shortDigest, 'download').message).toMatch(/checksum|digest|sha256/i)
  })

  test('formatDoctorFailureJson is stable and parse errors for doctor --json use it', async () => {
    const failure = JSON.parse(formatDoctorFailureJson('Unknown option "--bogus"; test.')) as {
      schemaVersion: number
      command: string
      ok: boolean
      error: string
    }
    expect(failure).toEqual({
      schemaVersion: 1,
      command: 'doctor',
      ok: false,
      error: 'Unknown option "--bogus"; test.'
    })

    const capture = captureIo()
    const code = await runCli(['doctor', '--bogus', '--json'], capture.io)
    expect(code).toBe(1)
    const parsed = JSON.parse(capture.stdout())
    expect(parsed).toEqual({
      schemaVersion: 1,
      command: 'doctor',
      ok: false,
      error: expect.stringMatching(/Unknown option/)
    })
    expect(capture.stderr()).toMatch(/Unknown option/)
  })
})

describe('host, version and toolchain checks', () => {
  test('node fails with upgrade remediation below 22.22.2 and passes at the minimum', async () => {
    const projectDir = join(root, 'project')
    writeProject(projectDir)
    const oldNode = await runDoctor(
      optionsFor(projectDir),
      depsForProject(projectDir, { nodeVersion: '22.22.1' })
    )
    expect(oldNode.ok).toBe(false)
    expect(checkById(oldNode, 'node')).toMatchObject({
      status: 'fail',
      remediation: expect.stringMatching(/22\.22\.2/)
    })
    expect(checkById(oldNode, 'node').details).toMatchObject({ found: '22.22.1' })

    const minimum = await runDoctor(
      optionsFor(projectDir),
      depsForProject(projectDir, { nodeVersion: 'v22.22.2' })
    )
    expect(checkById(minimum, 'node').status).toBe('ok')
  })

  test('platform supports linux/darwin/win32 and fails unsupported OS or architecture', async () => {
    const projectDir = join(root, 'project')
    writeProject(projectDir)
    const freebsd = await runDoctor(
      optionsFor(projectDir),
      depsForProject(projectDir, { platform: 'freebsd', arch: 'x64' })
    )
    expect(checkById(freebsd, 'platform').status).toBe('fail')
    expect(checkById(freebsd, 'platform').remediation).toMatch(/Linux|macOS|Windows/i)
    expect(checkById(freebsd, 'display').status).toBe('fail')

    const ia32 = await runDoctor(
      optionsFor(projectDir),
      depsForProject(projectDir, { platform: 'linux', arch: 'ia32' })
    )
    expect(checkById(ia32, 'platform').status).toBe('fail')
    expect(checkById(ia32, 'platform').remediation).toMatch(/x64|arm64/)
  })

  test('platform accepts win32 with local toolchain guidance and display warns about headless', async () => {
    const projectDir = join(root, 'project')
    writeProject(projectDir)
    const env = { ...createEnv(root), APPDATA: join(root, 'appdata') }
    mkdirSync(join(env.APPDATA, 'vice', 'C64'), { recursive: true })
    writeFileSync(join(env.APPDATA, 'vice', 'C64', 'kernal.bin'), 'rom')
    const summary = await runDoctor(
      optionsFor(projectDir),
      depsForProject(projectDir, {
        env,
        platform: 'win32',
        findVice: () => ({ path: join(root, 'x64sc.exe'), source: 'flag' }),
        defaultArtifactRoot: () => join(root, 'artifact-cache')
      })
    )
    expect(checkById(summary, 'platform').status).toBe('ok')
    expect(checkById(summary, 'display').status).toBe('warn')
    expect(checkById(summary, 'display').remediation).toMatch(/windowed|display/i)
    expect(summary.ok).toBe(true)
  })

  test('version fails on canonical/version.ts drift and ignores an unrelated desktop package version', async () => {
    const projectDir = join(root, 'project')
    writeProject(projectDir)
    const driftRoot = join(root, 'drift-fixture')
    mkdirSync(join(driftRoot, 'src', 'mcp'), { recursive: true })
    writeFileSync(join(driftRoot, 'src', 'mcp', 'MCP_VERSION'), '3.0.1\n')
    writeFileSync(
      join(driftRoot, 'src', 'mcp', 'version.ts'),
      "export const SERVER_VERSION = '4.0.0'\n"
    )
    writeFileSync(
      join(driftRoot, 'package.json'),
      `${JSON.stringify({ name: 'commodore-desktop', version: '1.0.0' })}\n`
    )
    const drift = await runDoctor(
      optionsFor(projectDir),
      depsForProject(projectDir, { versionRoot: driftRoot })
    )
    expect(checkById(drift, 'version').status).toBe('fail')
    expect(checkById(drift, 'version').message).toContain('VERSION')
    expect(checkById(drift, 'version').remediation).toContain('sync-version')

    const standalone = writeVersionFixture(join(root, 'standalone-case'), {
      layout: 'standalone',
      packageVersion: '4.0.1'
    })
    const standaloneDrift = await runDoctor(
      optionsFor(projectDir),
      depsForProject(projectDir, { versionRoot: standalone })
    )
    expect(checkById(standaloneDrift, 'version').status).toBe('fail')
    expect(checkById(standaloneDrift, 'version').message).toContain('package.json')

    const okMonorepo = writeVersionFixture(join(root, 'monorepo-case'))
    const ok = await runDoctor(
      optionsFor(projectDir),
      depsForProject(projectDir, { versionRoot: okMonorepo })
    )
    expect(checkById(ok, 'version').status).toBe('ok')

    const missing = join(root, 'missing-version-root')
    mkdirSync(missing, { recursive: true })
    const missingVersion = await runDoctor(
      optionsFor(projectDir),
      depsForProject(projectDir, { versionRoot: missing })
    )
    expect(checkById(missingVersion, 'version').status).toBe('fail')
    expect(checkById(missingVersion, 'version').remediation).toMatch(/version|reinstall/i)
  })

  test('version ignores a user project VERSION file and resolves the MCP package root', async () => {
    const projectDir = join(root, 'user-version-project')
    writeProject(projectDir)
    writeFileSync(join(projectDir, 'VERSION'), '1.0.0\n')
    writeFileSync(
      join(projectDir, 'package.json'),
      `${JSON.stringify({ name: 'user-application', version: '1.0.0' })}\n`
    )
    const summary = await runDoctor(
      optionsFor(projectDir),
      depsForProject(projectDir, { cwd: projectDir, versionRoot: undefined })
    )
    const check = checkById(summary, 'version')
    expect(check.status).toBe('ok')
    expect(check.details?.root).not.toBe(projectDir)
    expect(summary.ok).toBe(true)
  })

  test('version rejects a non-MCP directory with only a bare VERSION file', async () => {
    const projectDir = join(root, 'project')
    writeProject(projectDir)
    const fakeRoot = join(root, 'not-the-mcp-package')
    mkdirSync(fakeRoot, { recursive: true })
    writeFileSync(join(fakeRoot, 'VERSION'), '4.0.0\n')
    writeFileSync(
      join(fakeRoot, 'package.json'),
      `${JSON.stringify({ name: 'unrelated-app', version: '4.0.0' })}\n`
    )
    const summary = await runDoctor(
      optionsFor(projectDir),
      depsForProject(projectDir, { versionRoot: fakeRoot })
    )
    const check = checkById(summary, 'version')
    expect(check.status).toBe('fail')
    expect(check.message).toMatch(/locate|MCP package|package root/i)
    expect(check.remediation).toMatch(/package|reinstall/i)
  })

  test('vice fails with remediation when x64sc is missing and reports details when found', async () => {
    const projectDir = join(root, 'project')
    writeProject(projectDir)
    const missing = await runDoctor(
      optionsFor(projectDir),
      depsForProject(projectDir, { findVice: () => null })
    )
    expect(checkById(missing, 'vice').status).toBe('fail')
    expect(checkById(missing, 'vice').remediation).toMatch(/VICE|toolchain install|--toolchain/i)
    expect(checkById(missing, 'vice-version').status).toBe('fail')
    expect(checkById(missing, 'vice-monitor').status).toBe('fail')
    expect(missing.ok).toBe(false)

    const found = await runDoctor(optionsFor(projectDir), depsForProject(projectDir))
    expect(checkById(found, 'vice')).toMatchObject({
      status: 'ok',
      details: { path: join(root, 'toolchain', 'vice', 'bin', 'x64sc'), source: 'flag' }
    })
  })

  test.each(['c64', 'c128', 'vic20', 'pet', 'plus4'] as const)(
    'locates the machine-specific VICE binary and passes the machine to monitor checks for %s',
    async (machine) => {
      const base = join(root, `machine-${machine}`)
      const binDir = join(base, 'bin')
      for (const name of Object.values(VICE_BINARY_NAMES)) {
        makeExecutable(join(binDir, name))
      }
      makeExecutable(join(binDir, '64tass'))
      const env = createEnv(base)
      env.PATH = binDir
      addMachineRoms(env, machine)
      const projectDir = join(base, 'project')
      writeProject(projectDir, { machine })
      const monitorCalls: Array<{ machine: string; viceBinary: string }> = []
      const summary = await runDoctor(optionsFor(projectDir), {
        env,
        platform: 'linux',
        arch: 'x64',
        nodeVersion: 'v22.23.0',
        cwd: base,
        versionRoot: writeVersionFixture(base),
        probeVersion: async (binary) => (/^x/.test(basename(binary)) ? '3.9' : '1.60.3243'),
        probeViceMonitor: async (options) => {
          monitorCalls.push({ machine: options.machine, viceBinary: options.viceBinary })
          return { ok: true, version: '3.9.0', binaryMonitor: true }
        },
        defaultArtifactRoot: () => join(base, 'artifact-cache')
      })
      const expected = VICE_BINARY_NAMES[machine]
      const viceCheck = checkById(summary, 'vice')
      expect(viceCheck.status).toBe('ok')
      expect(basename(String(viceCheck.details?.path))).toBe(expected)
      expect(viceCheck.message).toContain(expected)
      expect(viceCheck.message).toContain(machine)
      const versionCheck = checkById(summary, 'vice-version')
      expect(versionCheck.status).toBe('ok')
      expect(basename(String(versionCheck.details?.path))).toBe(expected)
      expect(monitorCalls).toEqual([{ machine, viceBinary: join(binDir, expected) }])
    }
  )

  test('a c128 project with only x128 (no x64sc) passes VICE checks and smoke uses x128', async () => {
    const base = join(root, 'c128-only')
    const binDir = join(base, 'bin')
    makeExecutable(join(binDir, 'x128'))
    makeExecutable(join(binDir, '64tass'))
    const env = createEnv(base)
    env.PATH = binDir
    addMachineRoms(env, 'c128')
    const projectDir = join(base, 'project')
    writeProject(projectDir, { machine: 'c128' })
    const handshakeBinary: string[] = []
    const buildProject = vi.fn(async (req: { projectDir: string }) => {
      const outDir = join(req.projectDir, 'build')
      mkdirSync(outDir, { recursive: true })
      const prg = join(outDir, 'main.prg')
      writeFileSync(prg, 'PRG')
      return { ok: true, problems: [], artifacts: { prg } }
    })
    const summary = await runDoctor(optionsFor(projectDir, { smoke: true }), {
      env,
      platform: 'linux',
      arch: 'x64',
      nodeVersion: 'v22.23.0',
      cwd: base,
      versionRoot: writeVersionFixture(base),
      probeVersion: async (binary) => (/^x/.test(basename(binary)) ? '3.9' : '1.60.3243'),
      probeViceMonitor: async () => ({ ok: true, version: '3.9.0', binaryMonitor: true }),
      buildProject,
      runSmokeHandshake: async (options) => {
        handshakeBinary.push(options.viceBinary)
        return smokeHandshakeResult()
      },
      defaultArtifactRoot: () => join(base, 'artifact-cache')
    })
    expect(checkById(summary, 'vice').status).toBe('ok')
    expect(basename(String(checkById(summary, 'vice').details?.path))).toBe('x128')
    expect(checkById(summary, 'vice-version').status).toBe('ok')
    expect(checkById(summary, 'smoke-build').status).toBe('ok')
    expect(checkById(summary, 'smoke-handshake').status).toBe('ok')
    expect(handshakeBinary.map((binary) => basename(binary))).toEqual(['x128'])
  })

  test('missing machine-specific VICE binary fails without falling back to x64sc', async () => {
    const base = join(root, 'c128-missing-x128')
    const binDir = join(base, 'bin')
    makeExecutable(join(binDir, 'x64sc'))
    makeExecutable(join(binDir, '64tass'))
    const env = createEnv(base)
    env.PATH = binDir
    addMachineRoms(env, 'c128')
    const projectDir = join(base, 'project')
    writeProject(projectDir, { machine: 'c128' })
    const summary = await runDoctor(optionsFor(projectDir), {
      env,
      platform: 'linux',
      arch: 'x64',
      nodeVersion: 'v22.23.0',
      cwd: base,
      versionRoot: writeVersionFixture(base),
      probeVersion: async () => '3.9',
      probeViceMonitor: async () => ({ ok: true, version: '3.9.0', binaryMonitor: true }),
      defaultArtifactRoot: () => join(base, 'artifact-cache')
    })
    const vice = checkById(summary, 'vice')
    expect(vice.status).toBe('fail')
    expect(vice.message).toMatch(/x128/)
    expect(vice.message).toMatch(/c128/)
    expect(vice.remediation).toMatch(/x128|c128/)
    expect(checkById(summary, 'vice-version').status).toBe('fail')
    expect(checkById(summary, 'vice-version').message).toMatch(/x128/)
    expect(checkById(summary, 'vice-monitor').status).toBe('fail')
    expect(checkById(summary, 'vice-monitor').message).toMatch(/x128/)
  })

  test('COMMODORE_MCP_VICE_PATH and _64TASS_PATH override a complete PATH', async () => {
    const base = join(root, 'env-override-precedence')
    const pathDir = join(base, 'path-bin')
    makeExecutable(join(pathDir, 'x64sc'))
    makeExecutable(join(pathDir, '64tass'))
    const overrideViceDir = join(base, 'override-vice')
    makeExecutable(join(overrideViceDir, 'x64sc'))
    const overrideTass = join(base, 'override-bin', '64tass')
    makeExecutable(overrideTass)
    const env = createEnv(base)
    env.PATH = pathDir
    env.COMMODORE_MCP_VICE_PATH = overrideViceDir
    env.COMMODORE_MCP_64TASS_PATH = overrideTass
    const projectDir = join(base, 'project')
    writeProject(projectDir)
    const summary = await runDoctor(optionsFor(projectDir), {
      env,
      platform: 'linux',
      arch: 'x64',
      nodeVersion: 'v22.23.0',
      cwd: base,
      versionRoot: writeVersionFixture(base),
      probeVersion: async (binary) => (/^x/.test(basename(binary)) ? '3.9' : '1.60.3243'),
      probeViceMonitor: async () => ({ ok: true, version: '3.9.0', binaryMonitor: true }),
      defaultArtifactRoot: () => join(base, 'artifact-cache')
    })
    expect(checkById(summary, 'vice').details).toMatchObject({
      path: join(overrideViceDir, 'x64sc'),
      source: 'env'
    })
    expect(checkById(summary, '64tass').details).toMatchObject({
      path: overrideTass,
      source: 'env'
    })
  })

  test('ignores legacy path and toolchain overrides', async () => {
    const base = join(root, 'legacy-env-ignored')
    const pathDir = join(base, 'path-bin')
    makeExecutable(join(pathDir, 'x64sc'))
    makeExecutable(join(pathDir, '64tass'))
    makeExecutable(join(pathDir, 'petcat'))
    const env = createEnv(base)
    env.PATH = pathDir
    env[legacyEnv('VICE_PATH')] = join(base, 'missing-vice')
    env[legacyEnv('64TASS_PATH')] = join(base, 'missing-64tass')
    env[legacyEnv('PETCAT_PATH')] = join(base, 'missing-petcat')
    env[legacyEnv('TOOLCHAIN')] = join(base, 'missing-toolchain')
    const projectDir = join(base, 'project')
    writeProject(projectDir, { entry: 'basic' })
    const deps = depsForProject(projectDir, { env })
    delete deps.findVice
    delete deps.findTass
    delete deps.findPetcat
    const summary = await runDoctor(optionsFor(projectDir), deps)
    expect(checkById(summary, 'vice').details).toMatchObject({
      path: join(pathDir, 'x64sc'),
      source: 'path'
    })
    expect(checkById(summary, '64tass').details).toMatchObject({
      path: join(pathDir, '64tass'),
      source: 'path'
    })
    const petcat = checkById(summary, 'petcat')
    expect(petcat.status).toBe('ok')
    expect(petcat.details).toMatchObject({
      path: join(pathDir, 'petcat'),
      source: 'path',
      required: true,
      entryKind: 'basic'
    })
  })

  test('invalid VICE and 64tass path overrides produce actionable remediation', async () => {
    const base = join(root, 'env-override-invalid')
    const env = createEnv(base)
    env.COMMODORE_MCP_VICE_PATH = join(base, 'missing-vice')
    env.COMMODORE_MCP_64TASS_PATH = join(base, 'missing-64tass')
    const projectDir = join(base, 'project')
    writeProject(projectDir, { machine: 'c128' })
    const summary = await runDoctor(optionsFor(projectDir), {
      env,
      platform: 'linux',
      arch: 'x64',
      nodeVersion: 'v22.23.0',
      cwd: base,
      versionRoot: writeVersionFixture(base),
      probeVersion: async () => '3.9',
      probeViceMonitor: async () => ({ ok: true, version: '3.9.0', binaryMonitor: true }),
      defaultArtifactRoot: () => join(base, 'artifact-cache')
    })
    const vice = checkById(summary, 'vice')
    expect(vice.status).toBe('fail')
    expect(vice.message).toContain('COMMODORE_MCP_VICE_PATH')
    expect(vice.message).toMatch(/x128/)
    expect(vice.remediation).toMatch(/COMMODORE_MCP_VICE_PATH/)
    const tass = checkById(summary, '64tass')
    expect(tass.status).toBe('fail')
    expect(tass.message).toContain('COMMODORE_MCP_64TASS_PATH')
    expect(tass.remediation).toMatch(/COMMODORE_MCP_64TASS_PATH/)
  })

  test('COMMODORE_MCP_PETCAT_PATH overrides a complete PATH and VICE sibling for BASIC entries', async () => {
    const base = join(root, 'petcat-override-precedence')
    const pathDir = join(base, 'path-bin')
    makeExecutable(join(pathDir, 'x64sc'))
    makeExecutable(join(pathDir, 'petcat'))
    const overridePetcat = join(base, 'override-bin', 'petcat')
    makeExecutable(overridePetcat)
    const env = createEnv(base)
    env.PATH = pathDir
    env.COMMODORE_MCP_VICE_PATH = join(pathDir, 'x64sc')
    env.COMMODORE_MCP_PETCAT_PATH = overridePetcat
    const projectDir = join(base, 'basic-project')
    writeProject(projectDir, { entry: 'basic' })
    const deps = depsForProject(projectDir, { env })
    delete deps.findVice
    delete deps.findPetcat
    const summary = await runDoctor(optionsFor(projectDir), deps)
    const petcat = checkById(summary, 'petcat')
    expect(petcat.status).toBe('ok')
    expect(petcat.details).toMatchObject({
      path: overridePetcat,
      source: 'env',
      required: true,
      entryKind: 'basic'
    })
  })

  test('invalid COMMODORE_MCP_PETCAT_PATH does not fall back to a complete PATH', async () => {
    const base = join(root, 'petcat-override-invalid-path')
    const pathDir = join(base, 'path-bin')
    makeExecutable(join(pathDir, 'x64sc'))
    makeExecutable(join(pathDir, 'petcat'))
    const missingPetcat = join(base, 'missing-petcat')
    const env = createEnv(base)
    env.PATH = pathDir
    env.COMMODORE_MCP_VICE_PATH = join(pathDir, 'x64sc')
    env.COMMODORE_MCP_PETCAT_PATH = missingPetcat
    const projectDir = join(base, 'basic-project')
    writeProject(projectDir, { entry: 'basic' })
    const deps = depsForProject(projectDir, { env })
    delete deps.findVice
    delete deps.findPetcat
    const summary = await runDoctor(optionsFor(projectDir), deps)
    const petcat = checkById(summary, 'petcat')
    expect(petcat.status).toBe('fail')
    expect(petcat.message).toContain('COMMODORE_MCP_PETCAT_PATH')
    expect(petcat.message).toContain(missingPetcat)
    expect(petcat.message).toMatch(/petcat/)
    expect(petcat.remediation).toContain('COMMODORE_MCP_PETCAT_PATH')
    expect(petcat.remediation).toContain(missingPetcat)
    expect(petcat.details).toMatchObject({
      required: true,
      entryKind: 'basic',
      override: missingPetcat,
      expected: 'petcat'
    })
    expect(petcat.details?.path).toBeUndefined()
    expect(summary.ok).toBe(false)
  })

  test('invalid COMMODORE_MCP_PETCAT_PATH with no fallback fails for BASIC and warns for assembly', async () => {
    const base = join(root, 'petcat-override-invalid-nofallback')
    const env = createEnv(base)
    env.PATH = ''
    const missingPetcat = join(base, 'missing-petcat')
    env.COMMODORE_MCP_PETCAT_PATH = missingPetcat

    const basicProject = join(base, 'basic-project')
    writeProject(basicProject, { entry: 'basic' })
    const basicDeps = depsForProject(basicProject, { env })
    delete basicDeps.findVice
    delete basicDeps.findPetcat
    const basic = await runDoctor(optionsFor(basicProject), basicDeps)
    const basicPetcat = checkById(basic, 'petcat')
    expect(basicPetcat.status).toBe('fail')
    expect(basicPetcat.message).toContain('COMMODORE_MCP_PETCAT_PATH')
    expect(basicPetcat.message).toContain(missingPetcat)
    expect(basicPetcat.remediation).toContain('COMMODORE_MCP_PETCAT_PATH')
    expect(basicPetcat.remediation).toContain(missingPetcat)
    expect(basic.ok).toBe(false)

    const asmProject = join(base, 'asm-project')
    writeProject(asmProject)
    const asmDeps = depsForProject(asmProject, { env })
    delete asmDeps.findVice
    delete asmDeps.findPetcat
    const asm = await runDoctor(optionsFor(asmProject), asmDeps)
    const asmPetcat = checkById(asm, 'petcat')
    expect(asmPetcat.status).toBe('warn')
    expect(asmPetcat.message).toContain('COMMODORE_MCP_PETCAT_PATH')
    expect(asmPetcat.message).toContain(missingPetcat)
    expect(asmPetcat.remediation).toContain('COMMODORE_MCP_PETCAT_PATH')
    expect(asmPetcat.remediation).toContain(missingPetcat)
  })

  test.each([
    ['3.5.9', 'fail'],
    ['3.6', 'warn'],
    ['3.8.0', 'warn'],
    ['3.9', 'ok'],
    ['4.0.0', 'ok']
  ] as const)('vice-version %s is %s', async (version, status) => {
    const projectDir = join(root, 'project')
    writeProject(projectDir)
    const summary = await runDoctor(
      optionsFor(projectDir),
      depsForProject(projectDir, { probeVersion: async () => version })
    )
    const check = checkById(summary, 'vice-version')
    expect(check.status).toBe(status)
    if (status === 'fail') expect(check.remediation).toMatch(/3\.6|3\.9|VICE/)
    if (status === 'warn') expect(check.remediation).toMatch(/3\.9/)
  })

  test('vice-version treats an unparseable or failed probe as actionable failure', async () => {
    const projectDir = join(root, 'project')
    writeProject(projectDir)
    const summary = await runDoctor(
      optionsFor(projectDir),
      depsForProject(projectDir, { probeVersion: async () => undefined })
    )
    expect(checkById(summary, 'vice-version').status).toBe('fail')
    expect(checkById(summary, 'vice-version').remediation).toMatch(/VICE|x64sc|version/i)
  })

  test('vice-monitor fails on failed probe and throws are captured as check failures', async () => {
    const projectDir = join(root, 'project')
    writeProject(projectDir)
    const failed = await runDoctor(
      optionsFor(projectDir),
      depsForProject(projectDir, {
        probeViceMonitor: async () => ({ ok: false, error: 'connection refused' })
      })
    )
    expect(checkById(failed, 'vice-monitor').status).toBe('fail')
    expect(checkById(failed, 'vice-monitor').message).toContain('connection refused')
    expect(checkById(failed, 'vice-monitor').remediation).toMatch(/binary monitor|VICE|ROM/i)

    const thrown = await runDoctor(
      optionsFor(projectDir),
      depsForProject(projectDir, {
        probeViceMonitor: async () => {
          throw new Error('probe blew up')
        }
      })
    )
    expect(checkById(thrown, 'vice-monitor').status).toBe('fail')
    expect(checkById(thrown, 'vice-monitor').message).toContain('probe blew up')
  })

  test('vice-monitor creates a tracked temp tree for the probe and removes cache parents afterwards', async () => {
    const projectDir = join(root, 'project')
    writeProject(projectDir)
    const env = createEnv(root)
    let probeTemp: string | undefined
    const summary = await runDoctor(
      optionsFor(projectDir),
      depsForProject(projectDir, {
        env,
        probeViceMonitor: async (options) => {
          probeTemp = options.tempDir
          expect(options.tempDir).toBeDefined()
          expect(existsSync(options.tempDir as string)).toBe(true)
          return { ok: true, version: '3.9.0', binaryMonitor: true }
        }
      })
    )
    expect(checkById(summary, 'vice-monitor').status).toBe('ok')
    expect(probeTemp).toBeDefined()
    expect(existsSync(probeTemp as string)).toBe(false)
    expect(existsSync(join(env.XDG_CACHE_HOME as string, 'commodore-mcp'))).toBe(false)
  })

  test('roms requires ROM data for the required machine and never downloads', async () => {
    const projectDir = join(root, 'project')
    writeProject(projectDir)
    const env = createEnv(root)
    rmSync(join(env.XDG_DATA_HOME as string, 'vice'), { recursive: true, force: true })
    const missing = await runDoctor(optionsFor(projectDir), depsForProject(projectDir, { env }))
    expect(checkById(missing, 'roms').status).toBe('fail')
    expect(checkById(missing, 'roms').remediation).toMatch(/ROM|init|toolchain/i)

    mkdirSync(join(env.XDG_DATA_HOME as string, 'vice', 'C64'), { recursive: true })
    writeFileSync(join(env.XDG_DATA_HOME as string, 'vice', 'C64', 'kernal.bin'), 'rom')
    const c128Project = join(root, 'c128-project')
    writeProject(c128Project, { machine: 'c128' })
    const wrongMachine = await runDoctor(
      optionsFor(c128Project),
      depsForProject(c128Project, { env })
    )
    expect(checkById(wrongMachine, 'roms').status).toBe('fail')
    expect(checkById(wrongMachine, 'roms').message).toMatch(/c128/i)

    mkdirSync(join(env.XDG_DATA_HOME as string, 'vice', 'C128'), { recursive: true })
    writeFileSync(join(env.XDG_DATA_HOME as string, 'vice', 'C128', 'kernal.bin'), 'rom')
    const ready = await runDoctor(optionsFor(c128Project), depsForProject(c128Project, { env }))
    expect(checkById(ready, 'roms').status).toBe('ok')
  })

  test('display reports ok for headless linux, warns on win32 and honors injected display probes', async () => {
    const projectDir = join(root, 'project')
    writeProject(projectDir)
    const headless = await runDoctor(
      optionsFor(projectDir),
      depsForProject(projectDir, {
        env: createEnv(root)
      })
    )
    expect(checkById(headless, 'display').status).toBe('ok')
    expect(checkById(headless, 'display').details).toMatchObject({ headless: true })

    const withDisplay = await runDoctor(
      optionsFor(projectDir),
      depsForProject(projectDir, {
        env: { ...createEnv(root), DISPLAY: ':99' }
      })
    )
    expect(checkById(withDisplay, 'display').status).toBe('ok')
    expect(checkById(withDisplay, 'display').details).toMatchObject({ display: true })

    const failed = await runDoctor(
      optionsFor(projectDir),
      depsForProject(projectDir, {
        probeDisplay: () => ({
          status: 'fail',
          message: 'No usable headless display backend.',
          remediation: 'Install the bundled VICE 3.9 toolchain.',
          details: { headless: false }
        })
      })
    )
    expect(checkById(failed, 'display').status).toBe('fail')
    expect(checkById(failed, 'display').remediation).toContain('VICE 3.9')
  })

  test('64tass fails when missing or silent and passes with a probed version', async () => {
    const projectDir = join(root, 'project')
    writeProject(projectDir)
    const missing = await runDoctor(
      optionsFor(projectDir),
      depsForProject(projectDir, { findTass: () => null })
    )
    expect(checkById(missing, '64tass').status).toBe('fail')
    expect(checkById(missing, '64tass').remediation).toMatch(/64tass|toolchain/i)

    const silent = await runDoctor(
      optionsFor(projectDir),
      depsForProject(projectDir, { probeVersion: async () => undefined })
    )
    expect(checkById(silent, '64tass').status).toBe('fail')
    expect(checkById(silent, '64tass').remediation).toMatch(/64tass/i)

    const ok = await runDoctor(optionsFor(projectDir), depsForProject(projectDir))
    expect(checkById(ok, '64tass').status).toBe('ok')
    expect(checkById(ok, '64tass').details).toMatchObject({ version: '1.60.3243' })
  })

  test('petcat warns when optional for assembly but fails when a BASIC entry requires it', async () => {
    const projectDir = join(root, 'asm-project')
    writeProject(projectDir)
    const asm = await runDoctor(
      optionsFor(projectDir),
      depsForProject(projectDir, { findPetcat: () => null })
    )
    expect(checkById(asm, 'petcat').status).toBe('warn')
    expect(checkById(asm, 'petcat').remediation).toMatch(/petcat|VICE/i)
    expect(asm.ok).toBe(true)

    const basicProject = join(root, 'basic-project')
    writeProject(basicProject, { entry: 'basic' })
    const basic = await runDoctor(
      optionsFor(basicProject),
      depsForProject(basicProject, { findPetcat: () => null })
    )
    expect(checkById(basic, 'petcat').status).toBe('fail')
    expect(checkById(basic, 'petcat').message).toMatch(/BASIC|petcat/i)
    expect(checkById(basic, 'petcat').remediation).toMatch(/petcat|VICE/i)
    expect(basic.ok).toBe(false)

    const override = await runDoctor(
      optionsFor(projectDir, { entryFile: 'notes.bas' }),
      depsForProject(projectDir, { findPetcat: () => null })
    )
    expect(checkById(override, 'petcat').status).toBe('fail')
  })
})

describe('project config, entry and artifact checks', () => {
  test('missing, malformed, invalid and unsupported configs fail with remediation', async () => {
    const missingDir = join(root, 'missing-config')
    mkdirSync(missingDir, { recursive: true })
    const missing = await runDoctor(optionsFor(missingDir), depsForProject(missingDir))
    expect(checkById(missing, 'config').status).toBe('fail')
    expect(checkById(missing, 'config').remediation).toMatch(/init|commodore-studio\.json/i)

    const malformedDir = join(root, 'malformed-config')
    mkdirSync(malformedDir, { recursive: true })
    writeFileSync(join(malformedDir, 'commodore-studio.json'), '{not json')
    writeFileSync(join(malformedDir, 'main.asm'), minimalAsmFor('c64'))
    const malformed = await runDoctor(optionsFor(malformedDir), depsForProject(malformedDir))
    expect(checkById(malformed, 'config').status).toBe('fail')
    expect(checkById(malformed, 'config').message).toMatch(/valid JSON/i)
    expect(checkById(malformed, 'config').remediation).toMatch(/commodore-studio\.json/i)

    const invalidDir = join(root, 'invalid-config')
    mkdirSync(invalidDir, { recursive: true })
    writeFileSync(
      join(invalidDir, 'commodore-studio.json'),
      `${JSON.stringify({ schemaVersion: 2, name: 'x', machine: 'c64', toolchain: '64tass' })}\n`
    )
    writeFileSync(join(invalidDir, 'main.asm'), minimalAsmFor('c64'))
    const invalid = await runDoctor(optionsFor(invalidDir), depsForProject(invalidDir))
    expect(checkById(invalid, 'config').status).toBe('fail')
    expect(checkById(invalid, 'config').remediation).toMatch(/commodore-studio\.json|schema/i)

    const kickassDir = join(root, 'kickass-config')
    writeProject(kickassDir, { toolchain: 'kickass' })
    const kickass = await runDoctor(optionsFor(kickassDir), depsForProject(kickassDir))
    expect(checkById(kickass, 'config').status).toBe('fail')
    expect(checkById(kickass, 'config').remediation).toMatch(/64tass/)
  })

  test('entry validates existence, extension, confinement and ambiguity', async () => {
    const projectDir = join(root, 'project')
    writeProject(projectDir, { entry: 'none' })
    const missing = await runDoctor(optionsFor(projectDir), depsForProject(projectDir))
    expect(checkById(missing, 'entry').status).toBe('fail')
    expect(checkById(missing, 'entry').remediation).toMatch(/main\.asm|--entry/)

    writeFileSync(join(projectDir, 'main.asm'), minimalAsmFor('c64'))
    const detected = await runDoctor(optionsFor(projectDir), depsForProject(projectDir))
    expect(checkById(detected, 'entry').status).toBe('ok')
    expect(checkById(detected, 'entry').details).toMatchObject({
      relative: 'main.asm',
      kind: 'asm'
    })

    const absentOverride = await runDoctor(
      optionsFor(projectDir, { entryFile: 'missing.asm' }),
      depsForProject(projectDir)
    )
    expect(checkById(absentOverride, 'entry').status).toBe('fail')
    expect(checkById(absentOverride, 'entry').message).toMatch(/missing\.asm/)

    const outside = await runDoctor(
      optionsFor(projectDir, { entryFile: '../outside.asm' }),
      depsForProject(projectDir)
    )
    expect(checkById(outside, 'entry').status).toBe('fail')
    expect(checkById(outside, 'entry').message).toMatch(/outside|confined/i)

    const wrongType = await runDoctor(
      optionsFor(projectDir, { entryFile: 'notes.txt' }),
      depsForProject(projectDir)
    )
    expect(checkById(wrongType, 'entry').status).toBe('fail')
    expect(checkById(wrongType, 'entry').message).toMatch(/\.asm|\.bas/)

    writeFileSync(join(projectDir, 'main.bas'), '10 PRINT "HI"\n')
    const basic = await runDoctor(
      optionsFor(projectDir, { entryFile: 'main.bas' }),
      depsForProject(projectDir)
    )
    expect(checkById(basic, 'entry').status).toBe('ok')
    expect(checkById(basic, 'entry').details).toMatchObject({ kind: 'basic' })

    const ambigProject = join(root, 'ambiguous')
    writeProject(ambigProject, { entry: 'none' })
    writeFileSync(join(ambigProject, 'one.asm'), minimalAsmFor('c64'))
    writeFileSync(join(ambigProject, 'two.asm'), minimalAsmFor('c64'))
    const ambiguous = await runDoctor(
      optionsFor(ambigProject, { entryFile: 'one.asm' }),
      depsForProject(ambigProject)
    )
    expect(checkById(ambiguous, 'entry').status).toBe('ok')
    const noOverride = await runDoctor(optionsFor(ambigProject), depsForProject(ambigProject))
    expect(checkById(noOverride, 'entry').status).toBe('fail')
    expect(checkById(noOverride, 'entry').remediation).toMatch(/--entry/)
  })

  test('entry rejects symlinked sources and symlinked path components', async () => {
    const projectDir = join(root, 'project')
    writeProject(projectDir)
    const outside = join(root, 'outside.asm')
    writeFileSync(outside, minimalAsmFor('c64'))
    rmSync(join(projectDir, 'main.asm'))
    symlinkSync(outside, join(projectDir, 'main.asm'))
    const summary = await runDoctor(optionsFor(projectDir), depsForProject(projectDir))
    expect(checkById(summary, 'entry').status).toBe('fail')
    expect(checkById(summary, 'entry').message).toMatch(/symlink|confined|outside/i)
  })

  test('artifact root checks writability, size/count details, prunable warnings and safety', async () => {
    const projectDir = join(root, 'project')
    writeProject(projectDir)
    const artifactDir = join(root, 'artifacts')
    const before = snapshotTree(projectDir)
    const ok = await runDoctor(optionsFor(projectDir, { artifactDir }), depsForProject(projectDir))
    const okCheck = checkById(ok, 'artifact-root')
    expect(okCheck.status).toBe('ok')
    expect(okCheck.details).toMatchObject({
      path: artifactDir,
      writable: true,
      files: 0,
      bytes: 0,
      captureFiles: 0,
      captureBytes: 0,
      prunable: false
    })
    expect(snapshotTree(projectDir)).toEqual(before)
    if (existsSync(artifactDir)) {
      expect(readdirSync(artifactDir).filter((name) => name.includes('doctor-probe'))).toEqual([])
    }

    const filePath = join(root, 'artifact-file')
    writeFileSync(filePath, 'not a directory')
    const unwritable = await runDoctor(
      optionsFor(projectDir, { artifactDir: filePath }),
      depsForProject(projectDir)
    )
    expect(checkById(unwritable, 'artifact-root').status).toBe('fail')
    expect(checkById(unwritable, 'artifact-root').remediation).toMatch(/directory|artifact-dir/i)

    const inside = await runDoctor(
      optionsFor(projectDir, { artifactDir: join(projectDir, 'artifacts') }),
      depsForProject(projectDir)
    )
    expect(checkById(inside, 'artifact-root').status).toBe('fail')
    expect(checkById(inside, 'artifact-root').remediation).toMatch(/outside|--artifact-dir/i)
    expect(snapshotTree(projectDir)).toEqual(before)

    const fullDir = join(root, 'full-artifacts')
    mkdirSync(join(fullDir, 'frames'), { recursive: true })
    for (let index = 0; index < 501; index += 1) {
      writeFileSync(join(fullDir, 'frames', `f-${index}.bin`), 'x')
    }
    const prunable = await runDoctor(
      optionsFor(projectDir, { artifactDir: fullDir }),
      depsForProject(projectDir)
    )
    const pruneCheck = checkById(prunable, 'artifact-root')
    expect(pruneCheck.status).toBe('warn')
    expect(pruneCheck.remediation).toMatch(/prune|artifact|delete/i)
    expect(pruneCheck.details).toMatchObject({
      captureFiles: 501,
      prunable: true
    })
  })

  test('artifact root probe removes newly created empty parents but keeps pre-existing directories', async () => {
    const projectDir = join(root, 'project')
    writeProject(projectDir)
    const existingParent = join(root, 'existing-cache')
    mkdirSync(existingParent, { recursive: true })
    const nestedRoot = join(existingParent, 'commodore-mcp', 'project-hash')
    const summary = await runDoctor(
      optionsFor(projectDir, { artifactDir: nestedRoot }),
      depsForProject(projectDir)
    )
    expect(checkById(summary, 'artifact-root').status).toBe('ok')
    expect(existsSync(nestedRoot)).toBe(false)
    expect(existsSync(join(existingParent, 'commodore-mcp'))).toBe(false)
    expect(existsSync(existingParent)).toBe(true)
  })
})

describe('smoke build and handshake checks', () => {
  test('smoke checks run only with --smoke, build in a temp copy and clean up without source writes', async () => {
    const projectDir = join(root, 'project')
    writeProject(projectDir)
    const before = snapshotTree(projectDir)
    const env = createEnv(root)
    const stagingDirs: string[] = []
    const buildProject = vi.fn(async (req: { projectDir: string; entryFile: string }) => {
      stagingDirs.push(req.projectDir)
      const outDir = join(req.projectDir, 'build')
      mkdirSync(outDir, { recursive: true })
      const prg = join(outDir, 'main.prg')
      writeFileSync(prg, 'PRG')
      return { ok: true, problems: [], artifacts: { prg, labels: { main: 0x810 } } }
    })
    const runSmokeHandshake = vi.fn(async (options: { prgPath: string; machine: string }) => {
      void options
      return smokeHandshakeResult()
    })
    const summary = await runDoctor(
      optionsFor(projectDir, { smoke: true }),
      depsForProject(projectDir, { env, buildProject, runSmokeHandshake })
    )
    expect(summary.checks.map((check) => check.id)).toEqual([
      ...DEFAULT_CHECK_IDS,
      ...SMOKE_CHECK_IDS
    ])
    expect(checkById(summary, 'smoke-build').status).toBe('ok')
    expect(checkById(summary, 'smoke-build').details).toMatchObject({
      machine: 'c64',
      toolchain: '64tass',
      prgBytes: 3
    })
    expect(checkById(summary, 'smoke-handshake').status).toBe('ok')
    expect(checkById(summary, 'smoke-handshake').details).toMatchObject({
      viceVersion: '3.9.0',
      binaryMonitor: true,
      textMonitor: true,
      cycleCount: { cycles: 12345, rasterLine: 250 }
    })
    expect(buildProject).toHaveBeenCalledTimes(1)
    expect(stagingDirs).toHaveLength(1)
    const stagingDir = stagingDirs[0] as string
    expect(stagingDir).not.toBe(projectDir)
    expect(
      stagingDir.startsWith(join(env.XDG_CACHE_HOME as string, 'commodore-mcp', 'tmp'))
    ).toBe(true)
    expect(runSmokeHandshake).toHaveBeenCalledTimes(1)
    const handshakeOptions = runSmokeHandshake.mock.calls[0]?.[0] as {
      prgPath: string
      machine: string
    }
    expect(handshakeOptions.prgPath.startsWith(stagingDir)).toBe(true)
    expect(handshakeOptions.machine).toBe('c64')
    expect(existsSync(stagingDir)).toBe(false)
    expect(existsSync(join(env.XDG_CACHE_HOME as string, 'commodore-mcp'))).toBe(false)
    expect(snapshotTree(projectDir)).toEqual(before)
    expect(existsSync(join(projectDir, 'build'))).toBe(false)
  })

  test('a failed smoke build fails smoke-build, marks handshake skipped and cleans the temp copy', async () => {
    const projectDir = join(root, 'project')
    writeProject(projectDir)
    const before = snapshotTree(projectDir)
    const env = createEnv(root)
    let stagingDir = ''
    const buildProject = vi.fn(async (req: { projectDir: string }) => {
      stagingDir = req.projectDir
      return {
        ok: false,
        problems: [
          { severity: 'error' as const, file: 'main.asm', line: 3, message: 'bad opcode' }
        ],
        artifacts: {}
      }
    })
    const runSmokeHandshake = vi.fn(async () => smokeHandshakeResult())
    const summary = await runDoctor(
      optionsFor(projectDir, { smoke: true }),
      depsForProject(projectDir, { env, buildProject, runSmokeHandshake })
    )
    expect(checkById(summary, 'smoke-build').status).toBe('fail')
    expect(checkById(summary, 'smoke-build').message).toContain('bad opcode')
    expect(checkById(summary, 'smoke-build').remediation).toMatch(/build|64tass/i)
    expect(checkById(summary, 'smoke-handshake').status).toBe('warn')
    expect(checkById(summary, 'smoke-handshake').message).toMatch(/skipped|did not produce/i)
    expect(runSmokeHandshake).not.toHaveBeenCalled()
    expect(stagingDir).not.toBe('')
    expect(existsSync(stagingDir)).toBe(false)
    expect(summary.ok).toBe(false)
    expect(snapshotTree(projectDir)).toEqual(before)
  })

  test('smoke-build details normalize diagnostics paths relative to the staging tree', async () => {
    const projectDir = join(root, 'project')
    writeProject(projectDir)
    const env = createEnv(root)
    const buildProject = vi.fn(async (req: { projectDir: string }) => ({
      ok: false,
      problems: [
        {
          severity: 'error' as const,
          file: join(req.projectDir, 'main.asm'),
          line: 2,
          message: 'bad opcode'
        }
      ],
      artifacts: {}
    }))
    const summary = await runDoctor(
      optionsFor(projectDir, { smoke: true }),
      depsForProject(projectDir, { env, buildProject })
    )
    const check = checkById(summary, 'smoke-build')
    expect(check.status).toBe('fail')
    const problems = check.details?.problems as Array<{ file?: string }>
    expect(problems[0]?.file).toBe('main.asm')
  })

  test('smoke-build timeout kills hanging compiler descendants and cleans temp/cache parents', async () => {
    if (process.platform === 'win32') return
    const base = join(root, 'smoke-timeout')
    const projectDir = join(base, 'project')
    writeProject(projectDir)
    const fakeTass = join(base, 'fake-bin', '64tass')
    const recordFile = join(base, 'timeout-pids.txt')
    writeSlowTass(fakeTass, recordFile, 3)
    const env = createEnv(base)
    const started = Date.now()
    let resultPids: number[] = []
    try {
      const summary = await runDoctor(
        optionsFor(projectDir, { smoke: true }),
        depsForProject(projectDir, {
          env,
          findTass: () => ({ path: fakeTass, source: 'flag' }),
          smokeBuildTimeoutMs: 150
        })
      )
      const check = checkById(summary, 'smoke-build')
      expect(check.status).toBe('fail')
      expect(check.message).toMatch(/timed out/i)
      expect(check.remediation).toMatch(/64tass|timeout|hang|retry/i)
      expect(check.details).toMatchObject({ ran: true, timedOut: true })
      expect(Date.now() - started).toBeLessThan(2500)
      resultPids = readRecordedPids(recordFile)
      expect(resultPids.length).toBeGreaterThanOrEqual(2)
      expect(await waitForProcessesGone(resultPids)).toEqual([])
      expect(existsSync(join(env.XDG_CACHE_HOME as string, 'commodore-mcp'))).toBe(false)
      expect(existsSync(join(projectDir, 'build'))).toBe(false)
    } finally {
      for (const pid of readRecordedPids(recordFile)) {
        try {
          if (isProcessAlive(pid)) process.kill(pid, 'SIGKILL')
        } catch {
          // Best-effort cleanup for the RED run.
        }
      }
      void resultPids
    }
  }, 15_000)

  test('SIGTERM during a slow smoke build kills the build process group and cleans temp/cache parents', async () => {
    if (process.platform === 'win32') return
    const host = new FakeSignalHost()
    const base = join(root, 'smoke-signal-build')
    const projectDir = join(base, 'project')
    writeProject(projectDir)
    const fakeTass = join(base, 'fake-bin', '64tass')
    const recordFile = join(base, 'signal-pids.txt')
    writeSlowTass(fakeTass, recordFile, 6)
    const env = createEnv(base)
    const running = runDoctorCommand(
      optionsFor(projectDir, { smoke: true, json: true }),
      captureIo().io,
      depsForProject(projectDir, {
        env,
        findTass: () => ({ path: fakeTass, source: 'flag' }),
        signalHost: host
      })
    )
    try {
      expect(await waitForFile(recordFile)).toBe(true)
      const pids = readRecordedPids(recordFile)
      expect(pids.length).toBeGreaterThanOrEqual(2)
      host.emit('SIGTERM')
      await vi.waitFor(() => {
        expect(host.reRaised).toContain('SIGTERM')
      })
      expect(await waitForProcessesGone(pids, 2500)).toEqual([])
      const code = await running
      expect(code).toBe(1)
      expect(existsSync(join(env.XDG_CACHE_HOME as string, 'commodore-mcp'))).toBe(false)
      expect(existsSync(join(projectDir, 'build'))).toBe(false)
    } finally {
      for (const pid of readRecordedPids(recordFile)) {
        try {
          if (isProcessAlive(pid)) process.kill(pid, 'SIGKILL')
        } catch {
          // Best-effort cleanup for the RED run.
        }
      }
      await running.catch(() => 1)
    }
  }, 15_000)

  test('smoke-build duration includes process-group cleanup for a stubborn descendant', async () => {
    if (process.platform === 'win32') return
    const base = join(root, 'smoke-duration-cleanup')
    const projectDir = join(base, 'project')
    writeProject(projectDir)
    const fakeTass = join(base, 'fake-bin', '64tass')
    const recordFile = join(base, 'duration-cleanup-pids.txt')
    writeEarlyExitTass(fakeTass, recordFile, true)
    const env = createEnv(base)
    const started = Date.now()
    try {
      const summary = await runDoctor(
        optionsFor(projectDir, { smoke: true }),
        depsForProject(projectDir, {
          env,
          now: () => Date.now(),
          findTass: () => ({ path: fakeTass, source: 'flag' }),
          smokeBuildTimeoutMs: 8000,
          runSmokeHandshake: async () => smokeHandshakeResult()
        })
      )
      const wallMs = Date.now() - started
      const check = checkById(summary, 'smoke-build')
      expect(check.status, JSON.stringify(check)).toBe('ok')
      const durationMs = (check.details as { durationMs?: number }).durationMs
      expect(durationMs).toEqual(expect.any(Number))
      expect(durationMs as number).toBeGreaterThanOrEqual(1800)
      expect(wallMs - (durationMs as number)).toBeLessThan(1500)
      expect(check.message).toContain(`${durationMs} ms`)
      const pids = readRecordedPids(recordFile)
      expect(pids.length).toBeGreaterThanOrEqual(2)
      expect(await waitForProcessesGone(pids, 4000)).toEqual([])
      expect(existsSync(join(env.XDG_CACHE_HOME as string, 'commodore-mcp'))).toBe(false)
    } finally {
      for (const pid of readRecordedPids(recordFile)) {
        try {
          if (isProcessAlive(pid)) process.kill(pid, 'SIGKILL')
        } catch {
          // Best-effort cleanup for the RED run.
        }
      }
    }
  }, 15_000)

  test('smoke-build settles normally and cleans pipe-holding descendants after the compiler exits', async () => {
    if (process.platform === 'win32') return
    const base = join(root, 'smoke-early-exit')
    const projectDir = join(base, 'project')
    writeProject(projectDir)
    const before = snapshotTree(projectDir)
    const fakeTass = join(base, 'fake-bin', '64tass')
    const recordFile = join(base, 'early-exit-pids.txt')
    writeEarlyExitTass(fakeTass, recordFile)
    const env = createEnv(base)
    try {
      const summary = await runDoctor(
        optionsFor(projectDir, { smoke: true }),
        depsForProject(projectDir, {
          env,
          findTass: () => ({ path: fakeTass, source: 'flag' }),
          smokeBuildTimeoutMs: 1500,
          runSmokeHandshake: async () => smokeHandshakeResult()
        })
      )
      const check = checkById(summary, 'smoke-build')
      expect(check.status, JSON.stringify(check)).toBe('ok')
      expect(check.details).toMatchObject({ ran: true, prgBytes: 3 })
      const pids = readRecordedPids(recordFile)
      expect(pids.length).toBeGreaterThanOrEqual(2)
      expect(await waitForProcessesGone(pids, 4000)).toEqual([])
      expect(existsSync(join(env.XDG_CACHE_HOME as string, 'commodore-mcp'))).toBe(false)
      expect(snapshotTree(projectDir)).toEqual(before)
      expect(existsSync(join(projectDir, 'build'))).toBe(false)
    } finally {
      for (const pid of readRecordedPids(recordFile)) {
        try {
          if (isProcessAlive(pid)) process.kill(pid, 'SIGKILL')
        } catch {
          // Best-effort cleanup for the RED run.
        }
      }
    }
  }, 15_000)

  test('SIGTERM cleans pipe-holding descendants after the direct compiler child already exited', async () => {
    if (process.platform === 'win32') return
    const host = new FakeSignalHost()
    const base = join(root, 'smoke-signal-early-exit')
    const projectDir = join(base, 'project')
    writeProject(projectDir)
    const before = snapshotTree(projectDir)
    const fakeTass = join(base, 'fake-bin', '64tass')
    const recordFile = join(base, 'signal-early-exit-pids.txt')
    writeEarlyExitTass(fakeTass, recordFile)
    const env = createEnv(base)
    const running = runDoctorCommand(
      optionsFor(projectDir, { smoke: true, json: true }),
      captureIo().io,
      depsForProject(projectDir, {
        env,
        findTass: () => ({ path: fakeTass, source: 'flag' }),
        signalHost: host,
        smokeBuildTimeoutMs: 1500,
        runSmokeHandshake: async () => smokeHandshakeResult()
      })
    )
    try {
      expect(await waitForFile(recordFile)).toBe(true)
      await vi.waitFor(() => {
        expect(readRecordedPids(recordFile).length).toBeGreaterThanOrEqual(2)
      })
      const pids = readRecordedPids(recordFile)
      host.emit('SIGTERM')
      await vi.waitFor(
        () => {
          expect(host.reRaised).toContain('SIGTERM')
        },
        { timeout: 5000 }
      )
      expect(await waitForProcessesGone(pids, 4000)).toEqual([])
      await running
      expect(existsSync(join(env.XDG_CACHE_HOME as string, 'commodore-mcp'))).toBe(false)
      expect(snapshotTree(projectDir)).toEqual(before)
      expect(existsSync(join(projectDir, 'build'))).toBe(false)
    } finally {
      for (const pid of readRecordedPids(recordFile)) {
        try {
          if (isProcessAlive(pid)) process.kill(pid, 'SIGKILL')
        } catch {
          // Best-effort cleanup for the RED run.
        }
      }
      await running.catch(() => 1)
    }
  }, 15_000)

  test('smoke-build timeout escalates SIGKILL to descendants that ignore SIGTERM', async () => {
    if (process.platform === 'win32') return
    const base = join(root, 'smoke-timeout-stubborn')
    const projectDir = join(base, 'project')
    writeProject(projectDir)
    const fakeTass = join(base, 'fake-bin', '64tass')
    const recordFile = join(base, 'timeout-stubborn-pids.txt')
    writeStubbornTass(fakeTass, recordFile)
    const env = createEnv(base)
    const started = Date.now()
    try {
      const summary = await runDoctor(
        optionsFor(projectDir, { smoke: true }),
        depsForProject(projectDir, {
          env,
          now: () => Date.now(),
          findTass: () => ({ path: fakeTass, source: 'flag' }),
          smokeBuildTimeoutMs: 150
        })
      )
      const check = checkById(summary, 'smoke-build')
      expect(check.status).toBe('fail')
      expect(check.message).toMatch(/timed out/i)
      expect(check.details).toMatchObject({ ran: true, timedOut: true })
      const durationMs = (check.details as { durationMs?: number }).durationMs
      expect(durationMs).toEqual(expect.any(Number))
      expect(durationMs as number).toBeGreaterThanOrEqual(1500)
      expect(Date.now() - started).toBeLessThan(6000)
      const pids = readRecordedPids(recordFile)
      expect(pids.length).toBeGreaterThanOrEqual(2)
      expect(await waitForProcessesGone(pids, 5000)).toEqual([])
      expect(existsSync(join(env.XDG_CACHE_HOME as string, 'commodore-mcp'))).toBe(false)
      expect(existsSync(join(projectDir, 'build'))).toBe(false)
    } finally {
      for (const pid of readRecordedPids(recordFile)) {
        try {
          if (isProcessAlive(pid)) process.kill(pid, 'SIGKILL')
        } catch {
          // Best-effort cleanup for the RED run.
        }
      }
    }
  }, 15_000)

  test('SIGTERM escalates SIGKILL to descendants that ignore SIGTERM', async () => {
    if (process.platform === 'win32') return
    const host = new FakeSignalHost()
    const base = join(root, 'smoke-signal-stubborn')
    const projectDir = join(base, 'project')
    writeProject(projectDir)
    const fakeTass = join(base, 'fake-bin', '64tass')
    const recordFile = join(base, 'signal-stubborn-pids.txt')
    writeStubbornTass(fakeTass, recordFile)
    const env = createEnv(base)
    const running = runDoctorCommand(
      optionsFor(projectDir, { smoke: true, json: true }),
      captureIo().io,
      depsForProject(projectDir, {
        env,
        findTass: () => ({ path: fakeTass, source: 'flag' }),
        signalHost: host
      })
    )
    try {
      expect(await waitForFile(recordFile)).toBe(true)
      await vi.waitFor(() => {
        expect(readRecordedPids(recordFile).length).toBeGreaterThanOrEqual(2)
      })
      const pids = readRecordedPids(recordFile)
      host.emit('SIGTERM')
      await vi.waitFor(
        () => {
          expect(host.reRaised).toContain('SIGTERM')
        },
        { timeout: 8000 }
      )
      expect(await waitForProcessesGone(pids, 4000)).toEqual([])
      await running
      expect(existsSync(join(env.XDG_CACHE_HOME as string, 'commodore-mcp'))).toBe(false)
      expect(existsSync(join(projectDir, 'build'))).toBe(false)
    } finally {
      for (const pid of readRecordedPids(recordFile)) {
        try {
          if (isProcessAlive(pid)) process.kill(pid, 'SIGKILL')
        } catch {
          // Best-effort cleanup for the RED run.
        }
      }
      await running.catch(() => 1)
    }
  }, 15_000)

  test('a failed smoke handshake returns fail and always cleans up the temp copy', async () => {
    const projectDir = join(root, 'project')
    writeProject(projectDir)
    const before = snapshotTree(projectDir)
    const env = createEnv(root)
    let stagingDir = ''
    const buildProject = vi.fn(async (req: { projectDir: string }) => {
      stagingDir = req.projectDir
      const outDir = join(req.projectDir, 'build')
      mkdirSync(outDir, { recursive: true })
      const prg = join(outDir, 'main.prg')
      writeFileSync(prg, 'PRG')
      return { ok: true, problems: [], artifacts: { prg } }
    })
    const runSmokeHandshake = vi.fn(async () =>
      smokeHandshakeResult({ ok: false, error: 'binary monitor did not answer', warnings: [] })
    )
    const summary = await runDoctor(
      optionsFor(projectDir, { smoke: true }),
      depsForProject(projectDir, { env, buildProject, runSmokeHandshake })
    )
    expect(checkById(summary, 'smoke-build').status).toBe('ok')
    expect(checkById(summary, 'smoke-handshake').status).toBe('fail')
    expect(checkById(summary, 'smoke-handshake').message).toContain('binary monitor did not answer')
    expect(checkById(summary, 'smoke-handshake').remediation).toMatch(/VICE|headless|handshake/i)
    expect(existsSync(stagingDir)).toBe(false)
    expect(snapshotTree(projectDir)).toEqual(before)
    expect(summary.ok).toBe(false)
  })

  test('handshake succeeds with a warning when the text monitor is unavailable', async () => {
    const projectDir = join(root, 'project')
    writeProject(projectDir)
    const env = createEnv(root)
    const buildProject = vi.fn(async (req: { projectDir: string }) => {
      const outDir = join(req.projectDir, 'build')
      mkdirSync(outDir, { recursive: true })
      const prg = join(outDir, 'main.prg')
      writeFileSync(prg, 'PRG')
      return { ok: true, problems: [], artifacts: { prg } }
    })
    const runSmokeHandshake = vi.fn(async () =>
      smokeHandshakeResult({
        textMonitor: false,
        cycleCount: null,
        registers: { pc: 0x810, rasterLine: 100, rasterCycle: 7 },
        warnings: ['The text monitor is unavailable; cycle_count was not available.']
      })
    )
    const summary = await runDoctor(
      optionsFor(projectDir, { smoke: true }),
      depsForProject(projectDir, { env, buildProject, runSmokeHandshake })
    )
    const check = checkById(summary, 'smoke-handshake')
    expect(check.status).toBe('warn')
    expect(check.details).toMatchObject({ textMonitor: false, cycleCount: null })
    expect(check.remediation).toMatch(/text monitor|VICE/i)
    expect(summary.ok).toBe(true)
  })

  test('smoke staging copies nested include files and BASIC entries tokenize via explicit petcat path', async () => {
    const includeProject = join(root, 'nested-project')
    writeProject(includeProject)
    mkdirSync(join(includeProject, 'inc'), { recursive: true })
    writeFileSync(join(includeProject, 'inc', 'constants.asm'), 'SCREEN = $0400\n')
    const includeBefore = snapshotTree(includeProject)
    let sawNestedInclude = false
    const includeBuild = vi.fn(async (req: { projectDir: string }) => {
      sawNestedInclude = existsSync(join(req.projectDir, 'inc', 'constants.asm'))
      const outDir = join(req.projectDir, 'build')
      mkdirSync(outDir, { recursive: true })
      const prg = join(outDir, 'main.prg')
      writeFileSync(prg, 'PRG')
      return { ok: true, problems: [], artifacts: { prg } }
    })
    const includeSummary = await runDoctor(
      optionsFor(includeProject, { smoke: true }),
      depsForProject(includeProject, {
        buildProject: includeBuild,
        runSmokeHandshake: async () => smokeHandshakeResult()
      })
    )
    expect(sawNestedInclude).toBe(true)
    expect(checkById(includeSummary, 'smoke-build').status).toBe('ok')
    expect(snapshotTree(includeProject)).toEqual(includeBefore)
    expect(existsSync(join(includeProject, 'build'))).toBe(false)

    if (process.platform !== 'win32') {
      // A POSIX shell-script fake cannot be spawned directly on Windows; real
      // Windows installs provide petcat.exe.
      const basicProject = join(root, 'basic-smoke-project')
      writeProject(basicProject, { entry: 'basic' })
      const basicBefore = snapshotTree(basicProject)
      const fakePetcat = join(root, 'fake-petcat')
      makeExecutable(
        fakePetcat,
        [
          '#!/bin/sh',
          'out=""',
          'while [ $# -gt 0 ]; do',
          '  if [ "$1" = "-o" ]; then out="$2"; shift; fi',
          '  shift',
          'done',
          '[ -n "$out" ] && printf PRG > "$out"',
          'exit 0',
          ''
        ].join('\n')
      )
      const basicSummary = await runDoctor(
        optionsFor(basicProject, { smoke: true }),
        depsForProject(basicProject, {
          findPetcat: () => ({ path: fakePetcat, source: 'flag' }),
          runSmokeHandshake: async () => smokeHandshakeResult()
        })
      )
      expect(checkById(basicSummary, 'smoke-build').status).toBe('ok')
      expect(checkById(basicSummary, 'smoke-build').details).toMatchObject({ prgBytes: 3 })
      expect(snapshotTree(basicProject)).toEqual(basicBefore)
      expect(existsSync(join(basicProject, 'build'))).toBe(false)
    }
  })

  test('smoke-build fails cleanly when config or entry checks already failed', async () => {
    const projectDir = join(root, 'no-config')
    mkdirSync(projectDir, { recursive: true })
    const env = createEnv(root)
    const buildProject = vi.fn()
    const runSmokeHandshake = vi.fn()
    const summary = await runDoctor(
      optionsFor(projectDir, { smoke: true }),
      depsForProject(projectDir, { env, buildProject, runSmokeHandshake })
    )
    expect(checkById(summary, 'smoke-build').status).toBe('fail')
    expect(checkById(summary, 'smoke-build').remediation).toMatch(/config|entry|doctor/i)
    expect(buildProject).not.toHaveBeenCalled()
    expect(runSmokeHandshake).not.toHaveBeenCalled()
  })
})

describe('VICE probe cleanup and signal handling', () => {
  function makeFakeChild(): EventEmitter & {
    exitCode: number | null
    signalCode: NodeJS.Signals | null
    killed: boolean
    kill: ReturnType<typeof vi.fn>
  } {
    const child = new EventEmitter() as EventEmitter & {
      exitCode: number | null
      signalCode: NodeJS.Signals | null
      killed: boolean
      kill: ReturnType<typeof vi.fn>
    }
    child.exitCode = null
    child.signalCode = null
    child.killed = false
    child.kill = vi.fn((signal: NodeJS.Signals) => {
      child.signalCode = signal
      child.killed = true
      queueMicrotask(() => child.emit('exit', null, signal))
      return true
    })
    return child
  }

  function fakeMonitorClient(overrides: Record<string, unknown> = {}): EventEmitter & {
    ping: ReturnType<typeof vi.fn>
    getViceInfo: ReturnType<typeof vi.fn>
    quit: ReturnType<typeof vi.fn>
  } {
    const client = new EventEmitter() as EventEmitter & {
      ping: ReturnType<typeof vi.fn>
      getViceInfo: ReturnType<typeof vi.fn>
      quit: ReturnType<typeof vi.fn>
    }
    client.ping = vi.fn(async () => undefined)
    client.getViceInfo = vi.fn(async () => ({
      version: [3, 9, 0, 0] as [number, number, number, number],
      revision: '0'
    }))
    client.quit = vi.fn(async () => undefined)
    Object.assign(client, overrides)
    return client
  }

  test('runViceMonitorProbe pings, reads VICE_INFO and always closes the child', async () => {
    const child = makeFakeChild()
    const client = fakeMonitorClient()
    const spawnVice = vi.fn(
      async (options: { machine: string; headless: boolean; binary?: string }) => {
        void options
        return {
          child: child as unknown as ChildProcess,
          port: 6502,
          env: {}
        }
      }
    )
    const connect = vi.fn(async () => client as never)
    const result = await runViceMonitorProbe(
      {
        viceBinary: '/fake/x64sc',
        machine: 'c64',
        platform: 'linux',
        env: {},
        timeoutMs: 1000
      },
      { spawnVice, connect }
    )
    expect(result).toMatchObject({ ok: true, version: '3.9.0', binaryMonitor: true })
    expect(client.ping).toHaveBeenCalledTimes(1)
    expect(client.getViceInfo).toHaveBeenCalledTimes(1)
    expect(client.quit).toHaveBeenCalledTimes(1)
    expect(child.kill).toHaveBeenCalled()
    expect(spawnVice.mock.calls[0]?.[0]).toMatchObject({
      machine: 'c64',
      headless: true,
      binary: '/fake/x64sc'
    })
  })

  test('runViceMonitorProbe reports connection failure and still kills the child', async () => {
    const child = makeFakeChild()
    const connect = vi.fn(async () => {
      throw new Error('connection refused')
    })
    const result = await runViceMonitorProbe(
      {
        viceBinary: '/fake/x64sc',
        machine: 'c64',
        platform: 'linux',
        env: {},
        timeoutMs: 1000
      },
      {
        spawnVice: async () => ({
          child: child as unknown as ChildProcess,
          port: 6502,
          env: {}
        }),
        connect
      }
    )
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/connection refused/)
    expect(child.kill).toHaveBeenCalled()
    expect(connect).toHaveBeenCalledTimes(1)
  })

  test('runViceMonitorProbe forwards isolated HOME/XDG env, ROM directory and machine', async () => {
    const child = makeFakeChild()
    const client = fakeMonitorClient()
    const tempDir = join(root, 'probe-isolated')
    mkdirSync(tempDir, { recursive: true })
    const baseEnv = createEnv(root)
    addMachineRoms(baseEnv, 'c128')
    baseEnv.DOCTOR_BASE_MARKER = 'kept'
    const spawnVice = vi.fn(
      async (options: {
        machine: string
        headless: boolean
        binary?: string
        env?: NodeJS.ProcessEnv
        directory?: string
      }) => {
        void options
        return {
          child: child as unknown as ChildProcess,
          port: 6502,
          env: {}
        }
      }
    )
    const result = await runViceMonitorProbe(
      {
        viceBinary: '/fake/x64sc',
        machine: 'c128',
        platform: 'linux',
        env: baseEnv,
        tempDir,
        timeoutMs: 1000
      },
      { spawnVice, connect: async () => client as never }
    )
    expect(result.ok).toBe(true)
    const options = spawnVice.mock.calls[0]?.[0]
    expect(options?.machine).toBe('c128')
    expect(options?.env?.DOCTOR_BASE_MARKER).toBe('kept')
    expect(options?.env?.HOME).toContain(tempDir)
    expect(options?.env?.XDG_CONFIG_HOME).toContain(tempDir)
    expect(options?.env?.XDG_CACHE_HOME).toContain(tempDir)
    expect(options?.env?.XDG_DATA_HOME).toContain(tempDir)
    expect(options?.env?.XDG_STATE_HOME).toContain(tempDir)
    expect(options?.directory).toBe(join(baseEnv.XDG_DATA_HOME as string, 'vice'))
    expect(options?.env?.HOME).not.toBe(baseEnv.HOME)
    expect(existsSync(join(tempDir, 'vice-env'))).toBe(false)
  })

  test('runDoctorSmokeHandshake starts a temp session, calls cycle_count and stops VICE', async () => {
    const child = makeFakeChild()
    const textClient = {
      available: true,
      warmUp: vi.fn(async () => undefined),
      command: vi.fn(async () => 'Stopwatch: 12,345\n'),
      close: vi.fn(() => {
        textClient.available = false
      })
    }
    const client = new EventEmitter() as EventEmitter & Record<string, unknown>
    const info: ViceInfo = { version: [3, 9, 0, 0], revision: '0' }
    Object.assign(client, {
      getViceInfo: vi.fn(async () => info),
      getRegisters: vi.fn(async () => ({ PC: 0x0810, LIN: 250, CYC: 5, A: 0, X: 0, Y: 0 })),
      run: vi.fn(async () => undefined),
      quit: vi.fn(async () => undefined)
    })
    const tempDir = join(root, 'handshake-temp')
    mkdirSync(tempDir, { recursive: true })
    const prg = join(root, 'main.prg')
    writeFileSync(prg, 'PRG')
    const result = await runDoctorSmokeHandshake(
      {
        machine: 'c64',
        prgPath: prg,
        viceBinary: '/fake/x64sc',
        tempDir,
        platform: 'linux',
        env: {},
        timeoutMs: 1000,
        settleDelayMs: 0
      },
      {
        spawnVice: async () => ({
          child: child as unknown as ChildProcess,
          port: 6502,
          textPort: 6503,
          env: {}
        }),
        connect: async () => client as unknown as ViceSessionClient,
        connectText: async () => textClient as never,
        sleep: async () => undefined
      }
    )
    expect(result.ok).toBe(true)
    expect(result.viceVersion).toBe('3.9.0')
    expect(result.binaryMonitor).toBe(true)
    expect(result.textMonitor).toBe(true)
    expect(result.cycleCount).toMatchObject({ cycles: 12345, rasterLine: 250, rasterCycle: 5 })
    expect(child.kill).toHaveBeenCalled()
    expect(client.quit).toHaveBeenCalled()
  })

  test('runDoctorSmokeHandshake leaves no pending timers after stopping VICE', async () => {
    const child = makeFakeChild()
    const textClient = {
      available: true,
      warmUp: vi.fn(async () => undefined),
      command: vi.fn(async () => 'Stopwatch: 12,345\n'),
      close: vi.fn()
    }
    const client = new EventEmitter() as EventEmitter & Record<string, unknown>
    Object.assign(client, {
      getViceInfo: vi.fn(async () => ({ version: [3, 9, 0, 0], revision: '0' })),
      getRegisters: vi.fn(async () => ({ PC: 0x0810, LIN: 250, CYC: 5, A: 0, X: 0, Y: 0 })),
      run: vi.fn(async () => undefined),
      quit: vi.fn(async () => undefined)
    })
    const tempDir = join(root, 'handshake-no-timers')
    mkdirSync(tempDir, { recursive: true })
    const prg = join(root, 'main.prg')
    writeFileSync(prg, 'PRG')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    try {
      const result = await runDoctorSmokeHandshake(
        {
          machine: 'c64',
          prgPath: prg,
          viceBinary: '/fake/x64sc',
          tempDir,
          platform: 'linux',
          env: {},
          timeoutMs: 1000,
          settleDelayMs: 0
        },
        {
          spawnVice: async () => ({
            child: child as unknown as ChildProcess,
            port: 6502,
            textPort: 6503,
            env: {}
          }),
          connect: async () => client as unknown as ViceSessionClient,
          connectText: async () => textClient as never,
          sleep: async () => undefined
        }
      )
      expect(result.ok).toBe(true)
      expect(child.kill).toHaveBeenCalledWith('SIGTERM')
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  test('runDoctorSmokeHandshake forwards an isolated VICE env and ROM directory', async () => {
    const child = makeFakeChild()
    const textClient = {
      available: true,
      warmUp: vi.fn(async () => undefined),
      command: vi.fn(async () => 'Stopwatch: 12,345\n'),
      close: vi.fn()
    }
    const client = new EventEmitter() as EventEmitter & Record<string, unknown>
    const info: ViceInfo = { version: [3, 9, 0, 0], revision: '0' }
    Object.assign(client, {
      getViceInfo: vi.fn(async () => info),
      getRegisters: vi.fn(async () => ({ PC: 0x0810, LIN: 250, CYC: 5, A: 0, X: 0, Y: 0 })),
      run: vi.fn(async () => undefined),
      quit: vi.fn(async () => undefined)
    })
    const tempDir = join(root, 'handshake-isolated')
    mkdirSync(tempDir, { recursive: true })
    const baseEnv = createEnv(root)
    baseEnv.DOCTOR_BASE_MARKER = 'kept'
    const prg = join(root, 'main.prg')
    writeFileSync(prg, 'PRG')
    let spawnOptions:
      | {
          env?: NodeJS.ProcessEnv
          directory?: string
          machine: string
        }
      | undefined
    const result = await runDoctorSmokeHandshake(
      {
        machine: 'c64',
        prgPath: prg,
        viceBinary: '/fake/x64sc',
        tempDir,
        platform: 'linux',
        env: baseEnv,
        timeoutMs: 1000,
        settleDelayMs: 0
      },
      {
        spawnVice: async (options) => {
          spawnOptions = options
          return {
            child: child as unknown as ChildProcess,
            port: 6502,
            textPort: 6503,
            env: {}
          }
        },
        connect: async () => client as unknown as ViceSessionClient,
        connectText: async () => textClient as never,
        sleep: async () => undefined
      }
    )
    expect(result.ok).toBe(true)
    expect(spawnOptions?.machine).toBe('c64')
    expect(spawnOptions?.env?.DOCTOR_BASE_MARKER).toBe('kept')
    expect(spawnOptions?.env?.HOME).toContain(tempDir)
    expect(spawnOptions?.env?.XDG_CONFIG_HOME).toContain(tempDir)
    expect(spawnOptions?.env?.XDG_CACHE_HOME).toContain(tempDir)
    expect(spawnOptions?.env?.XDG_DATA_HOME).toContain(tempDir)
    expect(spawnOptions?.env?.XDG_STATE_HOME).toContain(tempDir)
    expect(spawnOptions?.env?.HOME).not.toBe(baseEnv.HOME)
    expect(spawnOptions?.directory).toBe(join(baseEnv.XDG_DATA_HOME as string, 'vice'))
    expect(existsSync(join(tempDir, 'vice-env'))).toBe(false)
  })

  test('runDoctorSmokeHandshake closes VICE when the monitor connection fails', async () => {
    const child = makeFakeChild()
    const tempDir = join(root, 'handshake-fail')
    mkdirSync(tempDir, { recursive: true })
    const prg = join(root, 'main.prg')
    writeFileSync(prg, 'PRG')
    const result = await runDoctorSmokeHandshake(
      {
        machine: 'c64',
        prgPath: prg,
        viceBinary: '/fake/x64sc',
        tempDir,
        platform: 'linux',
        env: {},
        timeoutMs: 1000,
        settleDelayMs: 0
      },
      {
        spawnVice: async () => ({
          child: child as unknown as ChildProcess,
          port: 6502,
          textPort: 6503,
          env: {}
        }),
        connect: async () => {
          throw new Error('handshake connection refused')
        },
        connectText: async () => {
          throw new Error('no text monitor')
        }
      }
    )
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/handshake connection refused/)
    expect(child.kill).toHaveBeenCalled()
  })

  test('runDoctorSmokeHandshake falls back to registers when the text monitor is unavailable', async () => {
    const child = makeFakeChild()
    const client = new EventEmitter() as EventEmitter & Record<string, unknown>
    Object.assign(client, {
      getViceInfo: vi.fn(async () => ({ version: [3, 9, 0, 0], revision: '0' })),
      getRegisters: vi.fn(async () => ({ PC: 0x0810, LIN: 120, CYC: 9, A: 0, X: 0, Y: 0 })),
      run: vi.fn(async () => undefined),
      quit: vi.fn(async () => undefined)
    })
    const tempDir = join(root, 'handshake-fallback')
    mkdirSync(tempDir, { recursive: true })
    const prg = join(root, 'main.prg')
    writeFileSync(prg, 'PRG')
    const result = await runDoctorSmokeHandshake(
      {
        machine: 'c64',
        prgPath: prg,
        viceBinary: '/fake/x64sc',
        tempDir,
        platform: 'linux',
        env: {},
        timeoutMs: 1000,
        settleDelayMs: 0
      },
      {
        spawnVice: async () => ({
          child: child as unknown as ChildProcess,
          port: 6502,
          textPort: 6503,
          env: {}
        }),
        connect: async () => client as unknown as ViceSessionClient,
        connectText: async () => {
          throw new Error('text monitor refused')
        },
        sleep: async () => undefined
      }
    )
    expect(result.ok).toBe(true)
    expect(result.textMonitor).toBe(false)
    expect(result.cycleCount).toBeNull()
    expect(result.registers).toMatchObject({ rasterLine: 120, rasterCycle: 9 })
    expect(result.warnings.length).toBeGreaterThan(0)
    expect(child.kill).toHaveBeenCalled()
  })

  test('runDoctorSmokeHandshake honors its timeout, kills the child and clears timers', async () => {
    const child = makeFakeChild()
    const tempDir = join(root, 'handshake-timeout')
    mkdirSync(tempDir, { recursive: true })
    const prg = join(root, 'main.prg')
    writeFileSync(prg, 'PRG')
    const timeoutSpy = vi.spyOn(globalThis, 'setTimeout')
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout')
    try {
      const started = Date.now()
      const result = await runDoctorSmokeHandshake(
        {
          machine: 'c64',
          prgPath: prg,
          viceBinary: '/fake/x64sc',
          tempDir,
          platform: 'linux',
          env: {},
          timeoutMs: 30,
          settleDelayMs: 0
        },
        {
          spawnVice: async () => ({
            child: child as unknown as ChildProcess,
            port: 6502,
            textPort: 6503,
            env: {}
          }),
          connect: () => new Promise<never>(() => undefined),
          connectText: async () => {
            throw new Error('not used')
          }
        }
      )
      expect(Date.now() - started).toBeLessThan(1000)
      expect(result.ok).toBe(false)
      expect(result.error).toMatch(/timed out/i)
      expect(child.kill).toHaveBeenCalled()
    } finally {
      timeoutSpy.mockRestore()
      clearSpy.mockRestore()
    }
  })

  test.each(['SIGINT', 'SIGTERM'] as const)(
    '%s during smoke terminates the child, removes the temp directory and re-raises',
    async (signal) => {
      const host = new FakeSignalHost()
      const child = makeFakeChild()
      const projectDir = join(root, `signal-${signal}-project`)
      writeProject(projectDir)
      const env = createEnv(root)
      let stagingDir = ''
      let signalStarted: (() => void) | undefined
      const started = new Promise<void>((resolveStarted) => {
        signalStarted = resolveStarted
      })
      const buildProject = vi.fn(async (req: { projectDir: string }) => {
        stagingDir = req.projectDir
        const outDir = join(req.projectDir, 'build')
        mkdirSync(outDir, { recursive: true })
        const prg = join(outDir, 'main.prg')
        writeFileSync(prg, 'PRG')
        return { ok: true, problems: [], artifacts: { prg } }
      })
      const runSmokeHandshake = vi.fn(async (_options, control) => {
        control?.trackChild(child as unknown as ChildProcess)
        signalStarted?.()
        await new Promise<void>((_resolveWait, rejectWait) => {
          const timer = setTimeout(() => rejectWait(new Error('signal cleanup timed out')), 500)
          child.once('exit', () => {
            clearTimeout(timer)
            rejectWait(new Error('smoke interrupted'))
          })
        })
        return smokeHandshakeResult()
      })
      const capture = captureIo()
      const running = runDoctorCommand(
        optionsFor(projectDir, { smoke: true, json: true }),
        capture.io,
        depsForProject(projectDir, {
          env,
          buildProject,
          runSmokeHandshake,
          signalHost: host
        })
      )
      await started
      host.emit(signal)
      await vi.waitFor(() => {
        expect(host.reRaised).toContain(signal)
      })
      const code = await vi.waitFor(() => running, { timeout: 2000 })
      expect(code).toBe(1)
      expect(child.kill).toHaveBeenCalledWith('SIGTERM')
      expect(stagingDir).not.toBe('')
      expect(existsSync(stagingDir)).toBe(false)
      expect(host.count('SIGINT')).toBe(0)
      expect(host.count('SIGTERM')).toBe(0)
      const parsed = JSON.parse(capture.stdout()) as DoctorSummary
      expect(checkById(parsed, 'smoke-handshake').status).toBe('fail')
    }
  )

  test('doctor command output remains parseable and check IDs stay stable on smoke failure', async () => {
    const projectDir = join(root, 'project')
    writeProject(projectDir)
    const env = createEnv(root)
    const buildProject = vi.fn(async (req: { projectDir: string }) => {
      const outDir = join(req.projectDir, 'build')
      mkdirSync(outDir, { recursive: true })
      const prg = join(outDir, 'main.prg')
      writeFileSync(prg, 'PRG')
      return { ok: true, problems: [], artifacts: { prg } }
    })
    const runSmokeHandshake = vi.fn(async () => {
      throw new Error('simulated handshake crash')
    })
    const capture = captureIo()
    const code = await runDoctorCommand(
      optionsFor(projectDir, { smoke: true, json: true }),
      capture.io,
      depsForProject(projectDir, { env, buildProject, runSmokeHandshake })
    )
    expect(code).toBe(1)
    const parsed = JSON.parse(capture.stdout()) as DoctorSummary
    expect(parsed.checks.map((check) => check.id)).toEqual([
      ...DEFAULT_CHECK_IDS,
      ...SMOKE_CHECK_IDS
    ])
    expect(checkById(parsed, 'smoke-handshake').status).toBe('fail')
  })
})
