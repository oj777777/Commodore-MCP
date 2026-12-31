// SPDX-License-Identifier: GPL-3.0-or-later
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { runDoctor, type DoctorDeps, type DoctorSummary } from './doctor'
import { SERVER_VERSION } from './version'

let root = ''

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cs-doctor-entry-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function createEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    HOME: join(root, 'home'),
    XDG_CACHE_HOME: join(root, 'cache'),
    XDG_DATA_HOME: join(root, 'data'),
    PATH: ''
  }
  mkdirSync(env.HOME as string, { recursive: true })
  mkdirSync(env.XDG_CACHE_HOME as string, { recursive: true })
  const romDir = join(env.XDG_DATA_HOME as string, 'vice', 'C64')
  mkdirSync(romDir, { recursive: true })
  writeFileSync(join(romDir, 'kernal.bin'), 'rom')
  return env
}

function writeVersionDir(): string {
  const dir = join(root, 'version')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'VERSION'), `${SERVER_VERSION}\n`)
  writeFileSync(
    join(dir, 'package.json'),
    `${JSON.stringify({ name: 'commodore-mcp', version: SERVER_VERSION }, null, 2)}\n`
  )
  return dir
}

function makeExecutable(path: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, '#!/bin/sh\nexit 0\n')
  chmodSync(path, 0o755)
}

function healthyDeps(overrides: Partial<DoctorDeps> = {}): DoctorDeps {
  const env = createEnv()
  const toolchain = join(root, 'toolchain')
  const vice = join(toolchain, 'vice', 'bin', 'x64sc')
  const tass = join(toolchain, '64tass')
  const petcat = join(toolchain, 'vice', 'bin', 'petcat')
  for (const file of [vice, tass, petcat]) makeExecutable(file)
  return {
    env,
    platform: 'linux',
    arch: 'x64',
    nodeVersion: 'v22.23.0',
    cwd: root,
    now: () => Date.UTC(2026, 11, 15, 12, 0, 0),
    versionRoot: writeVersionDir(),
    findVice: () => ({ path: vice, source: 'flag' }),
    findTass: () => ({ path: tass, source: 'flag' }),
    findPetcat: () => ({ path: petcat, source: 'flag' }),
    probeVersion: async (binary) =>
      /^x(?:64sc|128|vic|pet|plus4)(?:\.exe)?$/i.test(basename(binary)) ? '3.9' : '1.60.3243',
    probeViceMonitor: async () => ({
      ok: true,
      version: '3.9.0',
      binaryMonitor: true,
      durationMs: 2
    }),
    defaultArtifactRoot: () => join(root, 'artifact-cache'),
    ...overrides
  }
}

function check(summary: DoctorSummary, id: string) {
  const found = summary.checks.find((entry) => entry.id === id)
  expect(found, `missing check ${id}`).toBeDefined()
  return found!
}

function writeProject(project: string, config: Record<string, unknown> | undefined): void {
  mkdirSync(project, { recursive: true })
  if (config !== undefined) {
    writeFileSync(
      join(project, 'commodore-studio.json'),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          name: 'demo',
          machine: 'c64',
          toolchain: '64tass',
          ...config
        },
        null,
        2
      )}\n`
    )
  }
}

function doctor(project: string, overrides: Partial<Parameters<typeof runDoctor>[0]> = {}) {
  return runDoctor(
    { projectDir: project, smoke: false, json: false, ...overrides },
    healthyDeps()
  )
}

describe('doctor entry resolution across config, CLI and discovery', () => {
  test('uses persisted nested entryFile when no CLI override is supplied', async () => {
    const project = join(root, 'project')
    writeProject(project, { entryFile: 'src/deep/game.asm' })
    mkdirSync(join(project, 'src', 'deep'), { recursive: true })
    writeFileSync(join(project, 'src', 'deep', 'game.asm'), '* = $0801\nmain:\n  rts\n')

    const summary = await doctor(project)
    const entry = check(summary, 'entry')
    expect(entry.status).toBe('ok')
    expect(entry.details).toMatchObject({
      relative: 'src/deep/game.asm',
      source: 'config',
      kind: 'asm'
    })
  })

  test('CLI override wins over a missing configured source; selected config errors name the config path', async () => {
    const project = join(root, 'project')
    writeProject(project, { entryFile: 'missing.asm' })
    writeFileSync(join(project, 'other.asm'), '* = $0801\nmain:\n  rts\n')
    writeFileSync(join(project, 'main.asm'), '* = $0801\nmain:\n  rts\n')

    const failed = await doctor(project)
    const failedEntry = check(failed, 'entry')
    expect(failedEntry.status).toBe('fail')
    expect(failedEntry.message).toMatch(/Configured entryFile "missing\.asm"/)
    expect(failedEntry.message).toMatch(/commodore-studio\.json/)
    expect(failedEntry.message).toMatch(/does not exist/)
    expect(failedEntry.remediation).toMatch(/--entry|entryFile/)

    const overridden = await doctor(project, { entryFile: 'other.asm' })
    const entry = check(overridden, 'entry')
    expect(entry.status).toBe('ok')
    expect(entry.details).toMatchObject({ relative: 'other.asm', source: 'flag' })
  })

  test('uses shared recursive discovery for nested sole source and actionable multiple-source errors', async () => {
    const project = join(root, 'project')
    writeProject(project, {})
    mkdirSync(join(project, 'src', 'deep'), { recursive: true })
    writeFileSync(join(project, 'src', 'deep', 'only.asm'), '* = $0801\n')
    const sole = await doctor(project)
    expect(check(sole, 'entry').details).toMatchObject({
      relative: 'src/deep/only.asm',
      source: 'detected'
    })

    writeFileSync(join(project, 'src', 'second.bas'), '10 END\n')
    const multiple = await doctor(project)
    const entry = check(multiple, 'entry')
    expect(entry.status).toBe('fail')
    expect(entry.message).toMatch(/Multiple source files found \(src\/deep\/only\.asm, src\/second\.bas\)/)
    expect(entry.remediation).toMatch(/--entry/)
  })

  test('main.asm remains the default discovery source', async () => {
    const project = join(root, 'project')
    writeProject(project, {})
    writeFileSync(join(project, 'main.asm'), '* = $0801\n')
    const summary = await doctor(project)
    expect(check(summary, 'entry').details).toMatchObject({
      relative: 'main.asm',
      source: 'default'
    })
  })

  test('smoke build receives config runEntry and preserves nested relative entryFile in staging', async () => {
    const project = join(root, 'project')
    writeProject(project, {
      entryFile: 'src/deep/game.asm',
      runEntry: { kind: 'address', address: 2061 }
    })
    mkdirSync(join(project, 'src', 'deep'), { recursive: true })
    writeFileSync(
      join(project, 'src', 'deep', 'game.asm'),
      '* = $0801\nmain:\n  rts\n'
    )
    const requests: Array<Record<string, unknown>> = []
    const buildProject = vi.fn(async (request: Record<string, unknown>) => {
      requests.push(request)
      const outDir = join(request.projectDir as string, 'build')
      mkdirSync(outDir, { recursive: true })
      const prg = join(outDir, 'main.prg')
      writeFileSync(prg, 'PRG')
      return {
        ok: true,
        problems: [],
        artifacts: { prg, labels: { main: 0x0801 } },
        resolvedEntry: { address: 2061, source: 'explicit-address', warnings: [] }
      }
    })
    const runSmokeHandshake = vi.fn(async () => ({
      ran: true as const,
      ok: true,
      durationMs: 5,
      viceVersion: '3.9.0',
      binaryMonitor: true,
      textMonitor: true,
      warnings: []
    }))
    const summary = await runDoctor(
      { projectDir: project, smoke: true, json: false },
      healthyDeps({ buildProject, runSmokeHandshake })
    )
    expect(check(summary, 'smoke-build').status).toBe('ok')
    expect(buildProject).toHaveBeenCalledTimes(1)
    const request = requests[0] as {
      projectDir: string
      entryFile: string
      runEntry?: unknown
    }
    expect(request.projectDir).not.toBe(project)
    expect(request.entryFile).toBe(join(request.projectDir, 'src', 'deep', 'game.asm'))
    expect(request.runEntry).toEqual({ kind: 'address', address: 2061 })
  })

  test('schema-invalid .bas config with runEntry fails the config check actionably', async () => {
    const project = join(root, 'project')
    writeProject(project, {
      entryFile: 'main.bas',
      runEntry: { kind: 'label', label: 'main' }
    })
    writeFileSync(join(project, 'main.bas'), '10 END\n')
    const summary = await doctor(project)
    const config = check(summary, 'config')
    expect(config.status).toBe('fail')
    expect(config.message).toMatch(/runEntry|BASIC/i)
  })
})
