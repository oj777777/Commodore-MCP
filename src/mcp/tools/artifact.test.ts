// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { ToolPermission } from '../../core/shared/ai'
import { ArtifactStore, defaultArtifactRoot } from '../../core/main/vice/artifacts'
import { BATCH_ALLOWLIST } from '../../core/main/vice/batch'
import type { McpSession } from '../session'
import type { McpToolContext } from './types'
import { buildToolRegistry } from './registry'
import { artifactTool } from './artifact'

const cleanup: string[] = []
afterEach(() => {
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true })
})

interface Harness {
  root: string
  store: ArtifactStore
  session: {
    artifacts: ArtifactStore
    allows: (permission: ToolPermission) => boolean
    vice: { runningBuild?: { buildId: string } }
    lastBuild?: { ok: boolean; artifacts: { build?: { buildId: string } } }
  }
  ctx: McpToolContext
}

function makeHarness(allowed: ToolPermission[] = ['read', 'write']): Harness {
  const base = mkdtempSync(join(tmpdir(), 'commodore-artifact-mcp-'))
  cleanup.push(base)
  const projectDir = join(base, 'project')
  mkdirSync(projectDir, { recursive: true })
  const store = new ArtifactStore({
    projectDir,
    root: join(base, 'artifacts'),
    projectWrite: true
  })
  const permissions = new Set<ToolPermission>(allowed)
  const session = {
    artifacts: store,
    allows: (permission: ToolPermission) => permissions.has(permission),
    vice: {}
  }
  const ctx = {
    session: session as unknown as McpSession,
    signal: new AbortController().signal,
    tools: new Map()
  }
  return { root: base, store, session, ctx }
}

function writeRef(store: ArtifactStore, ref: string, bytes: string, mtimeMs?: number): string {
  const path = join(store.root, ...ref.split('/'))
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, bytes)
  if (mtimeMs !== undefined) {
    const date = new Date(mtimeMs)
    utimesSync(path, date, date)
  }
  return path
}

describe('artifact cache root', () => {
  test('default artifact root stays under the commodore-mcp cache directory', () => {
    const home = mkdtempSync(join(tmpdir(), 'commodore-artifact-home-'))
    cleanup.push(home)
    const originalHome = process.env.HOME
    const originalUserProfile = process.env.USERPROFILE
    process.env.HOME = home
    process.env.USERPROFILE = home
    try {
      const project = join(home, 'project')
      const hash = createHash('sha256').update(project).digest('hex').slice(0, 16)
      expect(defaultArtifactRoot(project)).toBe(join(home, '.cache', 'commodore-mcp', hash))
    } finally {
      if (originalHome === undefined) delete process.env.HOME
      else process.env.HOME = originalHome
      if (originalUserProfile === undefined) delete process.env.USERPROFILE
      else process.env.USERPROFILE = originalUserProfile
    }
  })
})

describe('artifactTool factory', () => {
  test('exposes metadata, static read permission and strict JSON parameters', () => {
    const tool = artifactTool()
    expect(tool.name).toBe('artifact')
    expect(tool.description.length).toBeLessThanOrEqual(200)
    expect(tool.description.trim().length).toBeGreaterThan(0)
    expect(tool.permission).toBe('read')
    expect(tool.parameters).toMatchObject({
      type: 'object',
      additionalProperties: false
    })
    const parameters = tool.parameters as {
      properties: Record<string, Record<string, unknown>>
    }
    expect(parameters.properties.action).toMatchObject({
      type: 'string',
      enum: ['list', 'inspect', 'prune'],
      default: 'list'
    })
    expect(parameters.properties.kind).toMatchObject({
      anyOf: expect.any(Array)
    })
    expect(parameters.properties.extension).toMatchObject({
      type: 'string',
      pattern: '^\\.[a-z0-9]{1,15}$'
    })
    expect(parameters.properties.sort).toMatchObject({
      enum: ['newest', 'oldest', 'largest', 'ref'],
      default: 'newest'
    })
    expect(parameters.properties.limit).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: 500,
      default: 100
    })
    expect(parameters.properties.offset).toMatchObject({
      type: 'integer',
      minimum: 0,
      default: 0
    })
    expect(parameters.properties.hash).toMatchObject({ type: 'boolean', default: false })
    expect(parameters.properties.maxAgeDays).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: 3650
    })
    expect(parameters.properties.maxFiles).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: 1_000_000
    })
    expect(parameters.properties.maxBytes).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: 10_000_000_000_000
    })
    expect(parameters.properties.apply).toMatchObject({ type: 'boolean', default: false })
  })

  test('parses defaults and enforces action-specific parity with the core parser', () => {
    const tool = artifactTool()
    expect(tool.parse({})).toMatchObject({
      action: 'list',
      sort: 'newest',
      limit: 100,
      offset: 0
    })
    expect(tool.parse({ action: 'inspect', ref: 'frames/a.png' })).toEqual({
      action: 'inspect',
      ref: 'frames/a.png',
      hash: false
    })
    expect(tool.parse({ action: 'prune' })).toEqual({
      action: 'prune',
      kind: ['frames', 'diffs'],
      apply: false
    })
    expect(() => tool.parse({ bogus: 1 })).toThrow(/bogus/)
    expect(() => tool.parse({ action: 'list', ref: 'frames/a.png' })).toThrow(/ref/)
    expect(() => tool.parse({ action: 'inspect' })).toThrow(/ref/i)
    expect(() => tool.parse({ action: 'inspect', ref: 'frames/a.png', kind: 'frames' })).toThrow(
      /kind/
    )
    expect(() => tool.parse({ action: 'list', limit: 501 })).toThrow(/limit/i)
    expect(() => tool.parse({ action: 'list', offset: -1 })).toThrow(/offset/i)
    expect(() => tool.parse({ action: 'list', extension: '.PNG' })).toThrow(/extension/i)
    expect(() => tool.parse({ action: 'list', cursor: 'x', offset: 0 })).toThrow(/offset|cursor/i)
    expect(() => tool.parse({ action: 'prune', kind: 'snapshots' })).toThrow(
      'protected kind cannot be pruned'
    )
    expect(() => tool.parse({ action: 'prune', kind: ['reports', 'builds'], maxFiles: 1 })).toThrow(
      'protected kind cannot be pruned'
    )
    expect(() => tool.parse({ action: 'prune', kind: 'audio' })).toThrow(/audio/i)
    expect(() => tool.parse({ action: 'prune', maxAgeDays: 1, maxBytes: 2 })).toThrow(
      /maxAgeDays|maxBytes|one/i
    )
  })

  test('registers the artifact tool in the complete registry with read permission', () => {
    const tools = buildToolRegistry()
    const names = tools.map((tool) => tool.name)
    expect(names).toHaveLength(62)
    expect(names).toContain('artifact')
    expect(tools.find((tool) => tool.name === 'artifact')?.permission).toBe('read')
    expect(BATCH_ALLOWLIST.has('artifact')).toBe(false)
  })

  test('propagates list and inspect results', async () => {
    const h = makeHarness(['read'])
    writeRef(h.store, 'frames/a.png', 'abc')
    const tool = artifactTool()
    const listed = (await tool.execute(tool.parse({ action: 'list', kind: 'frames' }), h.ctx)) as {
      entries: Array<{ ref: string }>
      action: string
    }
    expect(listed.action).toBe('list')
    expect(listed.entries.map((entry) => entry.ref)).toEqual(['frames/a.png'])
    const inspected = (await tool.execute(
      tool.parse({ action: 'inspect', ref: 'frames/a.png', hash: true }),
      h.ctx
    )) as { action: string; sha256: string }
    expect(inspected.action).toBe('inspect')
    expect(inspected.sha256).toMatch(/^[0-9a-f]{64}$/)
  })

  test('prune dry-run needs only read and performs no writes', async () => {
    const h = makeHarness(['read'])
    const now = Date.UTC(2026, 5, 1)
    const path = writeRef(h.store, 'frames/old.png', 'old', now - 5 * 24 * 3600 * 1000)
    const tool = artifactTool({ now: () => new Date(now) })
    const result = (await tool.execute(
      tool.parse({ action: 'prune', kind: 'frames', maxAgeDays: 1 }),
      h.ctx
    )) as { applied: boolean; dryRun: boolean; candidateCount: number }
    expect(result).toMatchObject({ applied: false, dryRun: true, candidateCount: 1 })
    expect(readFileSync(path, 'utf8')).toBe('old')
  })

  test('denies prune apply before any scan or deletion with the exact canonical message', async () => {
    const h = makeHarness(['read'])
    const now = Date.UTC(2026, 5, 1)
    const path = writeRef(h.store, 'frames/old.png', 'old', now - 5 * 24 * 3600 * 1000)
    const scanReferences = vi.fn(async () => ({ protectedRefs: new Set<string>(), warnings: [] }))
    const tool = artifactTool({ now: () => new Date(now), scanReferences })
    await expect(
      tool.execute(
        tool.parse({ action: 'prune', kind: 'frames', maxAgeDays: 1, apply: true }),
        h.ctx
      )
    ).rejects.toThrow(
      'Artifact prune requires the write permission; start the server with --project-write.'
    )
    expect(scanReferences).not.toHaveBeenCalled()
    expect(readFileSync(path, 'utf8')).toBe('old')
  })

  test('applies prune deletions when write permission is present and returns exact response', async () => {
    const h = makeHarness(['read', 'write'])
    const now = Date.UTC(2026, 5, 1)
    const oldPath = writeRef(h.store, 'frames/old.png', 'old', now - 5 * 24 * 3600 * 1000)
    const newPath = writeRef(h.store, 'frames/new.png', 'new', now - 1000)
    const tool = artifactTool({ now: () => new Date(now) })
    const result = (await tool.execute(
      tool.parse({ action: 'prune', kind: 'frames', maxFiles: 1, apply: true }),
      h.ctx
    )) as Record<string, unknown>
    expect(result).toMatchObject({
      action: 'prune',
      ok: true,
      applied: true,
      dryRun: false,
      candidateCount: 1,
      candidateBytes: 3,
      removedCount: 1,
      removedBytes: 3,
      freedBytes: 3,
      keptCount: 1,
      errors: []
    })
    expect(result).not.toHaveProperty('__mcpImage')
    expect(() => readFileSync(oldPath)).toThrow()
    expect(readFileSync(newPath, 'utf8')).toBe('new')
  })
})
