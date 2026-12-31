// SPDX-License-Identifier: GPL-3.0-or-later
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import type { ToolPermission } from '../../core/shared/ai'
import type { ProjectConfig } from '../../core/shared/types'
import { find64tass } from '../../core/main/build/toolchain'
import { setActiveProjectDir } from '../../core/main/project/manager'
import type { ViceSession } from '../../core/main/vice/session'
import { McpSession, NO_PROJECT_MESSAGE } from '../session'
import { buildTools, type BuildToolResult } from './build'
import { docsTools } from './docs'
import {
  BINARY_FILE_MESSAGE,
  FILE_TOO_LARGE_MESSAGE,
  GIT_WRITE_MESSAGE,
  MAX_FILE_BYTES,
  fileTools
} from './file'
import { projectTools } from './project'
import type { McpToolContext, McpToolDef } from './types'

const ALL_PERMISSIONS: ReadonlySet<ToolPermission> = new Set([
  'read',
  'write',
  'emulator-control',
  'emulator-write'
])

interface FakeViceCalls {
  start: number
  run: number
  stop: number
}

/** Minimal ViceSession fake: the tools must never spawn a real emulator. */
function fakeVice(): { vice: ViceSession; calls: FakeViceCalls } {
  const calls: FakeViceCalls = { start: 0, run: 0, stop: 0 }
  const vice = {
    state: 'idle',
    async start(): Promise<void> {
      calls.start += 1
      this.state = 'running'
    },
    async run(): Promise<void> {
      calls.run += 1
      this.state = 'running'
    },
    async stop(): Promise<void> {
      calls.stop += 1
      this.state = 'idle'
    }
  }
  return { vice: vice as unknown as ViceSession, calls }
}

let root = ''
let projectDir = ''
let artifactDir = ''

beforeEach(() => {
  setActiveProjectDir(null)
  root = mkdtempSync(join(tmpdir(), 'cs-mcp-tools-'))
  projectDir = join(root, 'project')
  artifactDir = join(root, 'artifacts')
  writeProject(projectDir)
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
  setActiveProjectDir(null)
})

function writeProject(dir: string, overrides: Partial<ProjectConfig> = {}): ProjectConfig {
  mkdirSync(dir, { recursive: true })
  const config: ProjectConfig = {
    schemaVersion: 1,
    name: 'demo',
    machine: 'c64',
    toolchain: '64tass',
    ...overrides
  }
  writeFileSync(join(dir, 'commodore-studio.json'), JSON.stringify(config, null, 2))
  return config
}

/** Write a file inside the current temp project. */
function write(relativePath: string, content: string): void {
  const target = join(projectDir, relativePath)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, content)
}

function makeSession(dir?: string): McpSession {
  const { vice } = fakeVice()
  return new McpSession({
    projectDir: dir,
    headless: true,
    permissions: ALL_PERMISSIONS,
    artifactDir,
    vice
  })
}

function findTool(tools: McpToolDef[], name: string): McpToolDef {
  const found = tools.find((entry) => entry.name === name)
  if (!found) throw new Error(`Missing tool: ${name}`)
  return found
}

function context(session: McpSession): McpToolContext {
  return { session, signal: new AbortController().signal, tools: new Map() }
}

async function callTool(
  tools: McpToolDef[],
  name: string,
  args: unknown,
  session: McpSession
): Promise<unknown> {
  const def = findTool(tools, name)
  return def.execute(def.parse(args), context(session))
}

interface ToolExpectation {
  name: string
  permission: ToolPermission
  properties: string[]
  required: string[]
  types?: Record<string, string>
}

const TOOL_EXPECTATIONS: ToolExpectation[] = [
  { name: 'project_open', permission: 'read', properties: ['path'], required: ['path'] },
  {
    name: 'project_list',
    permission: 'read',
    properties: ['limit', 'offset', 'cursor', 'path', 'extensions', 'exclude', 'maxDepth'],
    required: [],
    types: {
      limit: 'integer',
      offset: 'integer',
      cursor: 'string',
      path: 'string',
      extensions: 'array',
      exclude: 'array',
      maxDepth: 'integer'
    }
  },
  { name: 'file_read', permission: 'read', properties: ['path'], required: ['path'] },
  {
    name: 'file_write',
    permission: 'write',
    properties: ['path', 'content'],
    required: ['path', 'content']
  },
  { name: 'search_docs', permission: 'read', properties: ['query'], required: ['query'] },
  { name: 'build', permission: 'read', properties: [], required: [] }
]

const ALL_TOOLS = [...projectTools(), ...fileTools(), ...docsTools(), ...buildTools()]

describe('tool metadata', () => {
  test('exposes each tool exactly once', () => {
    expect(ALL_TOOLS.map((tool) => tool.name).sort()).toEqual(
      TOOL_EXPECTATIONS.map((expectation) => expectation.name).sort()
    )
  })

  test.each(TOOL_EXPECTATIONS)(
    '$name advertises the $permission permission and a JSON-schema object',
    ({ name, permission, properties, required, types }) => {
      const def = findTool(ALL_TOOLS, name)

      expect(def.permission).toBe(permission)
      expect(def.description.trim().length).toBeGreaterThan(0)
      expect(def.parameters.type).toBe('object')
      const schemaProperties = def.parameters.properties as Record<string, unknown>
      expect(Object.keys(schemaProperties).sort()).toEqual([...properties].sort())
      for (const property of properties) {
        expect(schemaProperties[property]).toMatchObject({ type: types?.[property] ?? 'string' })
      }
      expect(def.parameters.required).toEqual(required)
    }
  )

  test('search_docs rejects an empty query in parse', () => {
    expect(() => findTool(ALL_TOOLS, 'search_docs').parse({ query: '' })).toThrow()
  })

  test('project-scoped tools ask for project_open before any project is open', async () => {
    const session = makeSession()
    const calls: Array<[McpToolDef[], string, unknown]> = [
      [projectTools(), 'project_list', {}],
      [fileTools(), 'file_read', { path: 'main.asm' }],
      [fileTools(), 'file_write', { path: 'new.asm', content: '' }],
      [buildTools(), 'build', {}]
    ]

    for (const [tools, name, args] of calls) {
      await expect(callTool(tools, name, args, session)).rejects.toThrow(NO_PROJECT_MESSAGE)
    }
  })
})

describe('project tools', () => {
  test('project_open switches directories and returns the config', async () => {
    const otherDir = join(root, 'other')
    const config = writeProject(otherDir, { name: 'other', machine: 'vic20' })
    const session = makeSession()

    const result = await callTool(projectTools(), 'project_open', { path: otherDir }, session)

    expect(result).toEqual({
      ok: true,
      name: config.name,
      machine: config.machine,
      toolchain: config.toolchain,
      dir: otherDir
    })
    expect(session.projectDir).toBe(otherDir)
    expect(session.config).toEqual(config)
  })

  test('project_open reports a missing config as an actionable throw', async () => {
    const session = makeSession()

    await expect(
      callTool(projectTools(), 'project_open', { path: join(root, 'missing') }, session)
    ).rejects.toThrow(/No project config found/)
  })

  test('project_list returns project-relative files only', async () => {
    write('main.asm', '* = $0801\nmain:\n  rts\n')
    write('src/extra.asm', '')
    const session = makeSession(projectDir)

    const result = (await callTool(projectTools(), 'project_list', {}, session)) as {
      entries: Array<{ name: string; path: string; isDir: boolean }>
    }

    const paths = result.entries.map((entry) => entry.path)
    expect(paths).toContain('main.asm')
    expect(paths).toContain('src/extra.asm')
    expect(result.entries.every((entry) => entry.isDir === false)).toBe(true)
    expect(result.entries.every((entry) => !isAbsolute(entry.path))).toBe(true)
    expect(result.entries.every((entry) => !entry.path.includes(projectDir))).toBe(true)
    expect(result.entries.find((entry) => entry.path === 'main.asm')?.name).toBe('main.asm')
    expect(result.entries.find((entry) => entry.path === 'src/extra.asm')?.name).toBe('extra.asm')
  })

  test('project_list exposes a strict pagination/filter schema and parses defaults', () => {
    const tool = findTool(projectTools(), 'project_list')
    expect(tool.permission).toBe('read')
    expect(tool.description.length).toBeLessThanOrEqual(200)
    expect(tool.parameters.type).toBe('object')
    expect(tool.parameters.required).toEqual([])
    const properties = tool.parameters.properties as Record<string, Record<string, unknown>>
    expect(Object.keys(properties).sort()).toEqual([
      'cursor',
      'exclude',
      'extensions',
      'limit',
      'maxDepth',
      'offset',
      'path'
    ])
    expect(properties.limit).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: 500,
      default: 500
    })
    expect(properties.offset).toMatchObject({ type: 'integer', minimum: 0, default: 0 })
    expect(properties.cursor).toMatchObject({ type: 'string' })
    expect(properties.path).toMatchObject({ type: 'string' })
    expect(properties.extensions).toMatchObject({
      type: 'array',
      minItems: 1,
      maxItems: 16
    })
    expect(properties.extensions.items).toMatchObject({
      type: 'string',
      minLength: 1,
      maxLength: 16,
      pattern: '^\\.?[A-Za-z0-9]+$'
    })
    expect(properties.exclude).toMatchObject({
      type: 'array',
      minItems: 1,
      maxItems: 32
    })
    expect(properties.maxDepth).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: 32,
      default: 4
    })

    expect(tool.parse({})).toEqual({ limit: 500, maxDepth: 4 })
    expect(
      tool.parse({
        limit: 1,
        offset: 0,
        path: 'src',
        extensions: ['ASM'],
        exclude: ['build'],
        maxDepth: 32
      })
    ).toEqual({
      limit: 1,
      offset: 0,
      path: 'src',
      extensions: ['ASM'],
      exclude: ['build'],
      maxDepth: 32
    })
    expect(() => tool.parse({ unknown: true })).toThrow()
    expect(() => tool.parse({ limit: 0 })).toThrow()
    expect(() => tool.parse({ limit: 501 })).toThrow()
    expect(() => tool.parse({ limit: 1.5 })).toThrow()
    expect(() => tool.parse({ offset: -1 })).toThrow()
    expect(() => tool.parse({ maxDepth: 0 })).toThrow()
    expect(() => tool.parse({ maxDepth: 33 })).toThrow()
    expect(() => tool.parse({ extensions: [] })).toThrow()
    expect(() => tool.parse({ extensions: ['a.b'] })).toThrow()
    expect(() => tool.parse({ exclude: [] })).toThrow()
    expect(() => tool.parse({ offset: 0, cursor: 'opaque' })).toThrow(
      /offset.*cursor|cursor.*offset|not both/i
    )
  })

  test('project_list no-arg response keeps legacy entry shapes plus exact metadata keys', async () => {
    write('main.asm', '* = $0801\nmain:\n  rts\n')
    write('src/extra.asm', '')
    const session = makeSession(projectDir)

    const result = (await callTool(projectTools(), 'project_list', {}, session)) as {
      entries: Array<Record<string, unknown>>
      total: number
      offset: number
      limit: number
      returned: number
      hasMore: boolean
      truncated: boolean
      nextOffset: number | null
      nextCursor: string | null
      effective: Record<string, unknown>
      warnings: string[]
    }

    expect(Object.keys(result).sort()).toEqual(
      [
        'entries',
        'total',
        'offset',
        'limit',
        'returned',
        'hasMore',
        'truncated',
        'nextOffset',
        'nextCursor',
        'effective',
        'warnings'
      ].sort()
    )
    expect(result.total).toBe(3)
    expect(result.offset).toBe(0)
    expect(result.limit).toBe(500)
    expect(result.returned).toBe(3)
    expect(result.hasMore).toBe(false)
    expect(result.truncated).toBe(false)
    expect(result.nextOffset).toBeNull()
    expect(result.nextCursor).toBeNull()
    expect(result.effective).toEqual({
      path: '',
      extensions: [],
      exclude: [],
      maxDepth: 4,
      skippedDirs: ['node_modules', '.git', 'build', 'out']
    })
    expect(result.warnings).toEqual([])
    expect(result.entries).toHaveLength(3)
    for (const entry of result.entries) {
      expect(Object.keys(entry).sort()).toEqual(['isDir', 'name', 'path'])
    }
    expect(result.entries).toContainEqual({
      name: 'main.asm',
      path: 'main.asm',
      isDir: false
    })
    expect(result.entries).toContainEqual({
      name: 'extra.asm',
      path: 'src/extra.asm',
      isDir: false
    })
  })

  test('project_list paginates with filters, offset and cursor', async () => {
    write('a.asm', '')
    write('b.asm', '')
    write('c.asm', '')
    write('sub/d.asm', '')
    write('skip/e.asm', '')
    write('notes.txt', '')
    const session = makeSession(projectDir)
    const args = {
      limit: 2,
      path: '',
      extensions: ['ASM'],
      exclude: ['sub'],
      maxDepth: 2
    }

    const first = (await callTool(projectTools(), 'project_list', args, session)) as {
      entries: Array<{ name: string; path: string; isDir: false }>
      total: number
      offset: number
      limit: number
      returned: number
      hasMore: boolean
      truncated: boolean
      nextOffset: number | null
      nextCursor: string | null
      effective: Record<string, unknown>
      warnings: string[]
    }
    expect(first.entries.map((entry) => entry.path)).toEqual(['a.asm', 'b.asm'])
    expect(first.total).toBe(4)
    expect(first.offset).toBe(0)
    expect(first.limit).toBe(2)
    expect(first.returned).toBe(2)
    expect(first.hasMore).toBe(true)
    expect(first.truncated).toBe(true)
    expect(first.nextOffset).toBe(2)
    expect(typeof first.nextCursor).toBe('string')
    expect(first.effective).toEqual({
      path: '',
      extensions: ['.asm'],
      exclude: ['sub'],
      maxDepth: 2,
      skippedDirs: ['node_modules', '.git', 'build', 'out']
    })
    expect(first.warnings).toEqual([])

    const second = (await callTool(
      projectTools(),
      'project_list',
      { ...args, offset: undefined, cursor: first.nextCursor },
      session
    )) as typeof first
    expect(Object.keys(second).sort()).toEqual(Object.keys(first).sort())
    expect(second.entries.map((entry) => entry.path)).toEqual(['c.asm', 'skip/e.asm'])
    expect(second.offset).toBe(2)
    expect(second.returned).toBe(2)
    expect(second.total).toBe(4)
    expect(second.hasMore).toBe(false)
    expect(second.truncated).toBe(false)
    expect(second.nextOffset).toBeNull()
    expect(second.nextCursor).toBeNull()

    const byOffset = (await callTool(
      projectTools(),
      'project_list',
      { ...args, offset: 2 },
      session
    )) as typeof first
    expect(byOffset.entries).toEqual(second.entries)
    expect(byOffset.offset).toBe(2)
  })

  test('project_list rejects strict-schema violations and unsafe paths', async () => {
    write('main.asm', '')
    const session = makeSession(projectDir)

    await expect(
      callTool(projectTools(), 'project_list', { unknown: true }, session)
    ).rejects.toThrow()
    await expect(callTool(projectTools(), 'project_list', { limit: 0 }, session)).rejects.toThrow()
    await expect(
      callTool(projectTools(), 'project_list', { maxDepth: 33 }, session)
    ).rejects.toThrow()
    await expect(
      callTool(projectTools(), 'project_list', { offset: 0, cursor: 'opaque' }, session)
    ).rejects.toThrow()
    await expect(
      callTool(projectTools(), 'project_list', { path: '../escape' }, session)
    ).rejects.toThrow(/traversal|outside/i)
    await expect(
      callTool(projectTools(), 'project_list', { path: '/etc' }, session)
    ).rejects.toThrow(/relative|absolute/i)
    await expect(
      callTool(projectTools(), 'project_list', { extensions: ['a.b'] }, session)
    ).rejects.toThrow()
  })

  test('documents project_list pagination and filters in the manual', () => {
    const manualPath = join(process.cwd(), 'docs', 'mcp-manual.md')
    if (!existsSync(manualPath)) return
    const manual = readFileSync(manualPath, 'utf8')
    for (const token of [
      'project_list',
      'filtersHash',
      'skippedDirs',
      'MAX_PROJECT_SCAN_ENTRIES',
      'nextCursor',
      'nextOffset',
      'hasMore',
      'truncated',
      'returned',
      'maxDepth',
      'extensions',
      'exclude'
    ]) {
      expect(manual).toContain(token)
    }
  })
})

describe('file tools', () => {
  test('file_read returns the project-relative path and content', async () => {
    write('src/hello.asm', 'main:\n  rts\n')
    const session = makeSession(projectDir)

    await expect(
      callTool(fileTools(), 'file_read', { path: 'src/hello.asm' }, session)
    ).resolves.toEqual({ path: 'src/hello.asm', content: 'main:\n  rts\n' })
  })

  test('file_read refuses a file containing a NUL byte', async () => {
    writeFileSync(join(projectDir, 'binary.bin'), Buffer.from([0x41, 0x00, 0x42]))
    const session = makeSession(projectDir)

    await expect(
      callTool(fileTools(), 'file_read', { path: 'binary.bin' }, session)
    ).rejects.toThrow(BINARY_FILE_MESSAGE)
  })

  test('file_read refuses invalid UTF-8 instead of returning replacement characters', async () => {
    writeFileSync(join(projectDir, 'bad.bin'), Buffer.from([0x41, 0xff, 0x42]))
    const session = makeSession(projectDir)

    await expect(callTool(fileTools(), 'file_read', { path: 'bad.bin' }, session)).rejects.toThrow(
      BINARY_FILE_MESSAGE
    )
  })

  test('file_read refuses a file larger than 1 MiB', async () => {
    writeFileSync(join(projectDir, 'big.asm'), 'a'.repeat(MAX_FILE_BYTES + 1))
    const session = makeSession(projectDir)

    await expect(callTool(fileTools(), 'file_read', { path: 'big.asm' }, session)).rejects.toThrow(
      FILE_TOO_LARGE_MESSAGE
    )
  })

  test('file_read applies the size cap to bytes, not characters', async () => {
    // 'é' is two UTF-8 bytes: half as many characters fills the cap exactly.
    writeFileSync(join(projectDir, 'exact.asm'), 'é'.repeat(MAX_FILE_BYTES / 2))
    const session = makeSession(projectDir)

    await expect(
      callTool(fileTools(), 'file_read', { path: 'exact.asm' }, session)
    ).resolves.toMatchObject({ path: 'exact.asm' })

    writeFileSync(join(projectDir, 'over.asm'), 'é'.repeat(MAX_FILE_BYTES / 2 + 1))
    await expect(callTool(fileTools(), 'file_read', { path: 'over.asm' }, session)).rejects.toThrow(
      FILE_TOO_LARGE_MESSAGE
    )
  })

  test('file_write creates missing parents and returns the byte count', async () => {
    const content = '* = $0801\n; héllo\nmain:\n  rts\n'
    const session = makeSession(projectDir)

    const result = await callTool(
      fileTools(),
      'file_write',
      { path: 'src/deep/new.asm', content },
      session
    )

    expect(result).toEqual({
      ok: true,
      path: 'src/deep/new.asm',
      bytes: Buffer.byteLength(content, 'utf8')
    })
    expect(Buffer.byteLength(content, 'utf8')).toBeGreaterThan(content.length)
    expect(readFileSync(join(projectDir, 'src/deep/new.asm'), 'utf8')).toBe(content)
  })

  test('file_write refuses .git paths and creates nothing', async () => {
    const session = makeSession(projectDir)

    await expect(
      callTool(fileTools(), 'file_write', { path: '.git/config', content: 'x' }, session)
    ).rejects.toThrow(GIT_WRITE_MESSAGE)
    expect(existsSync(join(projectDir, '.git'))).toBe(false)
  })

  test('file_write refuses .git in any letter case', async () => {
    const session = makeSession(projectDir)

    await expect(
      callTool(fileTools(), 'file_write', { path: '.GIT/config', content: 'x' }, session)
    ).rejects.toThrow(GIT_WRITE_MESSAGE)
    expect(existsSync(join(projectDir, '.GIT'))).toBe(false)
  })

  test.skipIf(process.platform === 'win32')(
    'file_write refuses a symlinked alias of .git',
    async () => {
      mkdirSync(join(projectDir, '.git'))
      symlinkSync('.git', join(projectDir, 'gitlink'))
      const session = makeSession(projectDir)

      await expect(
        callTool(fileTools(), 'file_write', { path: 'gitlink/config', content: 'x' }, session)
      ).rejects.toThrow(GIT_WRITE_MESSAGE)
      expect(existsSync(join(projectDir, '.git/config'))).toBe(false)
    }
  )

  test('file_write refuses an escape and creates nothing outside the project', async () => {
    const session = makeSession(projectDir)
    const escaped = join(root, 'escape.asm')

    await expect(
      callTool(fileTools(), 'file_write', { path: '../escape.asm', content: 'x' }, session)
    ).rejects.toThrow(/outside the project/)
    expect(existsSync(escaped)).toBe(false)
  })
})

describe('docs tools', () => {
  test('search_docs returns a sprite reference section', async () => {
    const session = makeSession()

    const result = (await callTool(docsTools(), 'search_docs', { query: 'sprite' }, session)) as {
      results: Array<{ title: string; text: string }>
    }

    expect(result.results.length).toBeGreaterThanOrEqual(1)
    expect(result.results.length).toBeLessThanOrEqual(5)
    expect(result.results.some((entry) => entry.title.toLowerCase().includes('sprite'))).toBe(true)
    expect(result.results.every((entry) => entry.text.length > 0)).toBe(true)
  })
})

describe('build tool', () => {
  test.skipIf(find64tass() === null)(
    'a broken source returns ok:false with a file and line instead of throwing',
    async () => {
      write('main.asm', '* = $0801\nmain:\n        bogus_opcode #1\n')
      const session = makeSession(projectDir)

      const result = (await callTool(buildTools(), 'build', {}, session)) as BuildToolResult

      expect(result.ok).toBe(false)
      expect(result.problems.length).toBeGreaterThan(0)
      const problem = result.problems.find(
        (entry) => entry.file.endsWith('main.asm') && entry.line > 0
      )
      expect(problem).toBeDefined()
      expect(problem?.severity).toBe('error')
      expect(result.prg).toBeUndefined()
    }
  )

  test.skipIf(find64tass() === null)(
    'a valid source builds and returns a project-relative PRG',
    async () => {
      write('main.asm', '* = $0801\nmain:\n        lda #$00\n        rts\n')
      const session = makeSession(projectDir)

      const result = (await callTool(buildTools(), 'build', {}, session)) as BuildToolResult

      expect(result.ok).toBe(true)
      expect(result.problems).toEqual([])
      expect(result.prg).toBe('build/main.prg')
      expect(existsSync(join(projectDir, result.prg ?? ''))).toBe(true)
      expect(result.build).toMatchObject({
        schemaVersion: 1,
        entryFile: 'main.asm',
        machine: 'c64',
        toolchain: '64tass',
        serverVersion: '4.0.0'
      })
      expect(result.build?.buildId).toMatch(/^[0-9a-f]{64}$/)
      expect(result.build?.prgSha256).toMatch(/^[0-9a-f]{64}$/)
    }
  )

  test.skipIf(find64tass() === null)(
    'a successful build becomes the session last build with symbols',
    async () => {
      write('main.asm', '* = $0801\nmain:\n        lda #$00\n        rts\n')
      const session = makeSession(projectDir)

      const result = (await callTool(buildTools(), 'build', {}, session)) as BuildToolResult

      expect(result.ok).toBe(true)
      expect(session.lastBuild?.ok).toBe(true)
      expect(session.lastBuild?.artifacts.prg).toBe(join(projectDir, 'build', 'main.prg'))
      expect(session.lastBuild?.artifacts.build?.buildId).toBe(result.build?.buildId)
      expect(session.symbols?.lookup('main', 'exact').matches).toHaveLength(1)
    }
  )

  test.skipIf(find64tass() === null)(
    'a failed build leaves the previous successful build and symbols intact',
    async () => {
      write('main.asm', '* = $0801\nmain:\n        lda #$00\n        rts\n')
      const session = makeSession(projectDir)
      const first = (await callTool(buildTools(), 'build', {}, session)) as BuildToolResult
      expect(first.ok).toBe(true)
      const previousBuild = session.lastBuild
      const previousSymbols = session.symbols
      expect(previousBuild).toBeDefined()
      expect(previousSymbols).toBeDefined()

      write('main.asm', '* = $0801\nmain:\n        bogus_opcode #1\n')
      const failed = (await callTool(buildTools(), 'build', {}, session)) as BuildToolResult

      expect(failed.ok).toBe(false)
      expect(session.lastBuild).toBe(previousBuild)
      expect(session.symbols).toBe(previousSymbols)
    }
  )
})
