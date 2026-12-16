// SPDX-License-Identifier: GPL-3.0-or-later
import {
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
import { join, relative } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { requireViceWhenDemanded } from '../core/tests/helpers/viceCapability'
import { withViceLock } from '../core/tests/helpers/viceLock'
import { find64tass } from '../core/main/build/toolchain'
import { hasMachineRomData, viceDataDir } from '../core/main/vice/roms'
import { minimalAsmFor } from './init'
import { runDoctor, runDoctorCommand, type DoctorDeps, type DoctorSummary } from './doctor'

const hasTass = Boolean(find64tass())
const hasVice = await requireViceWhenDemanded()
let resolvedToolchainRoot: string | undefined
try {
  const { resolveToolchain } = await import('./toolchain')
  resolvedToolchainRoot = resolveToolchain({ platform: process.platform, env: process.env }).root
} catch {
  resolvedToolchainRoot = undefined
}

let root = ''

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true })
  root = ''
})

function snapshot(dir: string): Record<string, string> {
  const files: Record<string, string> = {}
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      const rel = relative(dir, full).split('\\').join('/')
      if (entry.isDirectory()) {
        files[rel] = 'dir'
        walk(full)
      } else if (entry.isFile()) {
        files[rel] = `file:${readFileSync(full).toString('base64')}`
      }
    }
  }
  walk(dir)
  return files
}

function projectConfig(dir: string): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'commodore-studio.json'),
    `${JSON.stringify(
      { schemaVersion: 1, name: 'doctor-integration', machine: 'c64', toolchain: '64tass' },
      null,
      2
    )}\n`
  )
  writeFileSync(join(dir, 'main.asm'), minimalAsmFor('c64'))
}

function integrationDeps(base: string): DoctorDeps {
  return {
    env: { ...process.env, XDG_CACHE_HOME: join(base, 'cache') },
    cwd: base,
    versionRoot: process.cwd()
  }
}

test('doctor fails cleanly with remediation for a missing config and missing toolchain', async () => {
  root = mkdtempSync(join(tmpdir(), 'cs-doctor-missing-'))
  const projectDir = join(root, 'empty-project')
  mkdirSync(projectDir, { recursive: true })
  writeFileSync(join(projectDir, 'main.asm'), minimalAsmFor('c64'))
  const missingConfig = await runDoctor(
    {
      projectDir,
      smoke: false,
      json: false,
      artifactDir: join(root, 'artifacts')
    },
    integrationDeps(root)
  )
  expect(missingConfig.ok).toBe(false)
  const configCheck = missingConfig.checks.find((check) => check.id === 'config')
  expect(configCheck?.status).toBe('fail')
  expect(configCheck?.remediation).toMatch(/init|commodore-studio\.json/i)

  const env = {
    HOME: join(root, 'empty-home'),
    XDG_CACHE_HOME: join(root, 'empty-cache'),
    XDG_DATA_HOME: join(root, 'empty-data'),
    PATH: ''
  }
  mkdirSync(env.HOME, { recursive: true })
  const missingToolchainProject = join(root, 'missing-toolchain')
  projectConfig(missingToolchainProject)
  const missingToolchain = await runDoctor(
    {
      projectDir: missingToolchainProject,
      smoke: false,
      json: false,
      artifactDir: join(root, 'artifacts-2')
    },
    {
      env,
      cwd: root,
      versionRoot: process.cwd()
    }
  )
  expect(missingToolchain.ok).toBe(false)
  for (const id of ['vice', 'vice-version', 'vice-monitor', 'roms', '64tass']) {
    const check = missingToolchain.checks.find((entry) => entry.id === id)
    expect(check?.status, id).toBe('fail')
    expect(check?.remediation.length, id).toBeGreaterThan(0)
  }
  const petcat = missingToolchain.checks.find((entry) => entry.id === 'petcat')
  expect(petcat?.status).toBe('warn')
})

describe.skipIf(!hasVice || !hasTass || !resolvedToolchainRoot)(
  'doctor real VICE default and smoke diagnostics',
  () => {
    test('default checks pass and smoke builds/handshakes in temp without mutating the project', async () => {
      await withViceLock('doctor real-VICE smoke', async () => {
        root = mkdtempSync(join(tmpdir(), 'cs-doctor-real-'))
        const projectDir = join(root, 'project')
        projectConfig(projectDir)
        const before = snapshot(projectDir)
        const deps = integrationDeps(root)
        const baseOptions = {
          projectDir,
          toolchainDir: resolvedToolchainRoot as string,
          artifactDir: join(root, 'artifacts'),
          json: false
        }
        const summary = await runDoctor({ ...baseOptions, smoke: false }, deps)
        expect(
          summary.checks
            .filter((check) => check.status === 'fail')
            .map((check) => `${check.id}: ${check.message}`)
        ).toEqual([])
        expect(summary.ok).toBe(true)
        expect(summary.checks.map((check) => check.id)).not.toContain('smoke-build')
        expect(snapshot(projectDir)).toEqual(before)
        expect(existsSync(join(projectDir, 'build'))).toBe(false)

        let stdout = ''
        let stderr = ''
        const code = await runDoctorCommand(
          { ...baseOptions, smoke: true, json: true },
          {
            stdout: (text) => {
              stdout += text
            },
            stderr: (text) => {
              stderr += text
            }
          },
          deps
        )
        const parsed = JSON.parse(stdout) as DoctorSummary
        expect(code, `${JSON.stringify(parsed.checks, null, 2)}\n${stderr}`).toBe(0)
        expect(parsed.ok).toBe(true)
        expect(parsed.checks.map((check) => check.id)).toContain('smoke-build')
        expect(parsed.checks.map((check) => check.id)).toContain('smoke-handshake')
        const buildCheck = parsed.checks.find((check) => check.id === 'smoke-build')
        const handshake = parsed.checks.find((check) => check.id === 'smoke-handshake')
        expect(buildCheck?.status, JSON.stringify(buildCheck)).toBe('ok')
        expect(handshake?.status, JSON.stringify(handshake)).toBe('ok')
        expect(handshake?.details).toMatchObject({ binaryMonitor: true, textMonitor: true })
        expect(
          (handshake?.details?.cycleCount as { cycles?: unknown } | undefined)?.cycles
        ).toEqual(expect.any(Number))
        expect(stdout).not.toContain('[ok]')
        expect(snapshot(projectDir)).toEqual(before)
        expect(existsSync(join(projectDir, 'build'))).toBe(false)
        const tmpPath = join(root, 'cache', 'commodore-studio-mcp', 'tmp')
        if (existsSync(tmpPath)) expect(readdirSync(tmpPath)).toEqual([])
      })
    }, 90_000)
    test('default and smoke probes keep HOME/XDG state isolated and leave no autostart files', async () => {
      await withViceLock('doctor VICE HOME isolation', async () => {
        root = mkdtempSync(join(tmpdir(), 'cs-doctor-isolation-'))
        const projectDir = join(root, 'project')
        projectConfig(projectDir)
        const env = {
          HOME: join(root, 'home'),
          USERPROFILE: join(root, 'home'),
          XDG_CONFIG_HOME: join(root, 'config'),
          XDG_CACHE_HOME: join(root, 'cache'),
          XDG_DATA_HOME: join(root, 'data'),
          XDG_STATE_HOME: join(root, 'state'),
          PATH: process.env.PATH ?? ''
        }
        for (const directory of [
          env.HOME,
          env.XDG_CONFIG_HOME,
          env.XDG_CACHE_HOME,
          env.XDG_DATA_HOME,
          env.XDG_STATE_HOME
        ]) {
          mkdirSync(directory, { recursive: true })
        }
        const romSource = [
          resolvedToolchainRoot
            ? join(resolvedToolchainRoot as string, 'vice', 'share', 'vice')
            : undefined,
          viceDataDir(process.platform, process.env)
        ].find((directory) => directory && hasMachineRomData(directory, 'c64'))
        if (romSource) {
          symlinkSync(romSource, join(env.XDG_DATA_HOME, 'vice'), 'dir')
        }
        const keys = [
          'HOME',
          'USERPROFILE',
          'XDG_CONFIG_HOME',
          'XDG_CACHE_HOME',
          'XDG_DATA_HOME',
          'XDG_STATE_HOME'
        ] as const
        const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]])) as Record<
          (typeof keys)[number],
          string | undefined
        >
        try {
          for (const key of keys) process.env[key] = env[key]
          const summary = await runDoctor(
            {
              projectDir,
              toolchainDir: resolvedToolchainRoot as string,
              artifactDir: join(root, 'artifacts'),
              smoke: true,
              json: false
            },
            { env, cwd: root, versionRoot: process.cwd() }
          )
          expect(
            summary.checks
              .filter((check) => check.status === 'fail')
              .map((check) => `${check.id}: ${check.message}`)
          ).toEqual([])
          expect(summary.checks.find((check) => check.id === 'smoke-handshake')?.status).toBe('ok')
        } finally {
          for (const key of keys) {
            const value = saved[key]
            if (value === undefined) delete process.env[key]
            else process.env[key] = value
          }
        }
        for (const directory of [
          env.HOME,
          env.XDG_CONFIG_HOME,
          env.XDG_CACHE_HOME,
          env.XDG_STATE_HOME
        ]) {
          expect(existsSync(join(directory, 'vice')), directory).toBe(false)
          expect(existsSync(join(directory, '.config', 'vice')), directory).toBe(false)
          expect(existsSync(join(directory, '.cache', 'vice')), directory).toBe(false)
          expect(existsSync(join(directory, '.local', 'state', 'vice')), directory).toBe(false)
          expect(existsSync(join(directory, 'pulse')), directory).toBe(false)
        }
        expect(existsSync(join(env.XDG_DATA_HOME, 'vice'))).toBe(Boolean(romSource))
        expect(existsSync(join(env.XDG_CACHE_HOME, 'commodore-studio-mcp'))).toBe(false)
        const autostartFiles: string[] = []
        const walk = (directory: string): void => {
          for (const entry of readdirSync(directory, { withFileTypes: true })) {
            const full = join(directory, entry.name)
            if (entry.isDirectory()) walk(full)
            else if (/autostart-.*\.d64$/i.test(entry.name)) autostartFiles.push(full)
          }
        }
        walk(root)
        expect(autostartFiles).toEqual([])
      })
    }, 90_000)
  }
)
