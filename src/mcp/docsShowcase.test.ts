// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PNG } from 'pngjs'
import { describe, expect, test } from 'vitest'
import { parseInputReplayJson } from '../core/main/vice/replay'
import { buildToolRegistry } from './tools/registry'
import { SERVER_VERSION } from './version'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const standalone = existsSync(join(ROOT, 'MANUAL.md'))
const README = join(ROOT, 'README.md')
const MANUAL = standalone ? join(ROOT, 'MANUAL.md') : join(ROOT, 'docs', 'mcp-manual.md')
const ASSETS = join(ROOT, 'docs', 'assets')
const SAMPLE = join(ROOT, 'examples', 'sample-game')
const VERSION = SERVER_VERSION
const TOOL_COUNT = buildToolRegistry().length

function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

function readJson<T = Record<string, unknown>>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T
}

function markdownLinks(text: string): string[] {
  const links: string[] = []
  for (const match of text.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/g)) {
    links.push(match[1] as string)
  }
  return links
}

describe('README showcase, docs assets and manual', () => {
  test('generated media manifest matches real VICE files, build identity and source sample', () => {
    const manifestPath = join(ASSETS, 'MANIFEST.json')
    expect(existsSync(manifestPath)).toBe(true)
    const manifest = readJson<{
      schemaVersion: number
      generator: string
      sourceProject: string
      build: {
        buildId: string
        prgSha256: string
        serverVersion: string
        machine: string
        toolchain: string
      }
      assets: Array<{
        path: string
        bytes: number
        sha256: string
        kind: string
        width: number
        height: number
        frames?: number
        caption: string
        generatingTools: string[]
      }>
    }>(manifestPath)
    const replay = parseInputReplayJson(
      readFileSync(join(SAMPLE, 'tests', 'replays', 'orbit-demo.json'))
    )
    expect(manifest.schemaVersion).toBe(1)
    expect(manifest.generator).toBe('examples/sample-game/scripts/capture-showcase.mjs')
    expect(manifest.sourceProject).toBe('examples/sample-game')
    expect(manifest.build).toMatchObject({
      buildId: replay.build.buildId,
      prgSha256: replay.build.prgSha256,
      serverVersion: VERSION,
      machine: 'c64',
      toolchain: '64tass'
    })
    const byPath = new Map(manifest.assets.map((asset) => [asset.path, asset]))
    const hero = byPath.get('hero/orbit-scoop-demo.gif')
    const title = byPath.get('gallery/title-2x.png')
    const gameplay = byPath.get('gallery/gameplay-2x.png')
    expect(hero, 'hero GIF manifest entry missing').toBeTruthy()
    expect(title, 'title gallery entry missing').toBeTruthy()
    expect(gameplay, 'gameplay gallery entry missing').toBeTruthy()
    expect(manifest.assets).toHaveLength(3)

    for (const asset of manifest.assets) {
      const path = join(ASSETS, asset.path)
      expect(existsSync(path), path).toBe(true)
      const bytes = readFileSync(path)
      expect(bytes.length).toBe(asset.bytes)
      expect(sha256(bytes)).toBe(asset.sha256)
      expect(asset.width).toBe(640)
      expect(asset.height).toBe(400)
      expect(asset.caption.length).toBeGreaterThan(10)
    }

    const heroBytes = readFileSync(join(ASSETS, 'hero', 'orbit-scoop-demo.gif'))
    expect(heroBytes.subarray(0, 6).toString('ascii')).toBe('GIF89a')
    expect(heroBytes.readUInt16LE(6)).toBe(640)
    expect(heroBytes.readUInt16LE(8)).toBe(400)
    expect(heroBytes.length).toBeLessThanOrEqual(4 * 1024 * 1024)
    expect(hero?.frames ?? 0).toBeGreaterThanOrEqual(20)
    expect(hero?.generatingTools.join('\n')).toMatch(/screenshot_sequence/)
    expect(hero?.generatingTools.join('\n')).toMatch(/capture_region/)

    for (const pngAsset of [title, gameplay]) {
      const png = PNG.sync.read(readFileSync(join(ASSETS, pngAsset?.path as string)))
      expect(png.width).toBe(640)
      expect(png.height).toBe(400)
      expect(pngAsset?.generatingTools.join('\n')).toContain('capture_region')
    }
  })

  test('architecture diagram and SVG fallback stay in sync with the tool count and version', () => {
    const mermaidPath = join(ASSETS, 'architecture.mmd')
    const svgPath = join(ASSETS, 'architecture.svg')
    expect(existsSync(mermaidPath)).toBe(true)
    expect(existsSync(svgPath)).toBe(true)
    const mermaid = readFileSync(mermaidPath, 'utf8')
    const svg = readFileSync(svgPath, 'utf8')
    expect(mermaid.startsWith('%% SPDX-License-Identifier: GPL-3.0-or-later')).toBe(true)
    expect(svg).toContain('SPDX-License-Identifier: GPL-3.0-or-later')
    expect(mermaid).toMatch(/flowchart|graph/)
    expect(svg).toContain('<svg')
    expect(svg).toContain('</svg>')
    for (const text of [mermaid, svg]) {
      expect(text).toContain(`${TOOL_COUNT} tools`)
      expect(TOOL_COUNT).toBe(62)
      expect(text).toContain(VERSION)
      expect(text.toLowerCase()).toContain('client')
      expect(text.toLowerCase()).toContain('json-rpc')
      expect(text.toLowerCase()).toContain('registry')
      expect(text.toLowerCase()).toContain('session')
      expect(text.toLowerCase()).toContain('control')
      expect(text.toLowerCase()).toContain('artifacts')
      expect(text.toLowerCase()).toContain('vice')
      expect(text.toLowerCase()).toContain('64tass')
      expect(text.toLowerCase()).toContain('core')
    }
  })

  test('standalone README opens with the public Commodore MCP presentation and honest links', () => {
    if (!standalone) return
    const readme = readFileSync(README, 'utf8')
    expect(
      readme.startsWith(
        [
          '# Commodore MCP',
          '',
          '**Build a C64 program. Replay the bug. Check the fix on the same frame.**',
          '',
          'Commodore MCP connects an MCP client to 64tass and the VICE emulator. Assemble a program, stop at a label, inspect memory, or replay joystick input frame by frame. Save a screenshot baseline or turn the session into a regression test you can run again after the next change.'
        ].join('\n')
      )
    ).toBe(true)
    expect(readme).not.toContain('{{version}}')
    expect(readme).not.toContain('45 tools')
    expect(readme).not.toContain(`npx ${['commodore', 'studio', 'mcp'].join('-')}`)
    expect(readme.toLowerCase()).toContain('published on npm')
    expect(readme).toMatch(new RegExp(`npx -y commodore-mcp@${VERSION.replace(/\./g, '\\.')}`))
    expect(readme).toContain('https://www.npmjs.com/package/commodore-mcp')

    expect(readme).toContain('actions/workflows/ci.yml/badge.svg')
    expect(readme).toContain('img.shields.io/badge/real--VICE%20CI-VICE%203.9%20%2B%2064tass')
    expect(readme).toContain(`img.shields.io/badge/npm%20version-${VERSION}-blue`)
    expect(readme).toContain('img.shields.io/badge/node-%3E%3D22.22.2')
    expect(readme).toContain('img.shields.io/badge/license-GPL--3.0--or-later')

    const hero = readme.indexOf('docs/assets/hero/orbit-scoop-demo.gif')
    const quickStart = readme.indexOf('## Try it')
    const firstJob = readme.indexOf('## Debug a program')
    expect(hero).toBeGreaterThan(0)
    expect(quickStart).toBeGreaterThan(hero)
    expect(firstJob).toBeGreaterThan(quickStart)
    expect(
      readme.indexOf('git clone https://github.com/oj777777/Commodore-MCP.git')
    ).toBeGreaterThan(quickStart)
    expect(readme).toContain('commodore-mcp init ~/projects/hello-c64 --yes --smoke')
    expect(readme).toContain('commodore-mcp doctor --project ~/projects/hello-c64 --smoke')

    for (const heading of [
      '## Try it',
      '## Debug a program',
      '## Replay a bug',
      '## Catch a regression',
      '## Orbit Scoop sample',
      '## Gallery and architecture',
      '## Verification and current status',
      '## Documentation'
    ]) {
      expect(readme, heading).toContain(heading)
    }
    expect(readme).toContain('deterministic')
    expect(readme).toContain(`Version ${VERSION} exposes 62 tools`)
    expect(readme).toContain('BuildIdentity')
    expect(readme.replace(/\s+/g, ' ').toLowerCase()).toContain('read-only by default')
    expect(readme).not.toContain('| `--full`')
    expect(readme).not.toContain('49843503736')
    expect(readme).not.toContain('52947589528')
    for (const tool of [
      'breakpoint',
      'memory_read',
      'joystick_input',
      'input_replay',
      'frame_advance',
      'visual_regression',
      'gameplay_test',
      'performance_regression',
      'test_report',
      'run_frames',
      'snapshot_fork',
      'memory_checksum'
    ]) {
      expect(readme, tool).toContain(tool)
    }
    expect(readme).toMatch(/0 failures|zero-failure/)
    expect(readme.toLowerCase()).toContain('without warnings')
    expect(readme).toContain('init')
    expect(readme).toContain('doctor')
    expect(readme).toContain('"mcpServers"')
    expect(readme).toContain('"mcp"')
    expect(readme).toContain('--project-write')
    expect(readme).toContain('docs/assets/hero/orbit-scoop-demo.gif')
    expect(readme).toContain('docs/assets/gallery/title-2x.png')
    expect(readme).toContain('docs/assets/gallery/gameplay-2x.png')
    expect(readme).toContain('docs/assets/MANIFEST.json')
    expect(readme).toContain('docs/assets/architecture.svg')
    expect(readme).toContain('docs/assets/architecture.mmd')
    expect(readme).toContain('examples/sample-game/README.md')
    expect(readme).toContain('examples/sample-game/tests/scenarios/gameplay.json')
    expect(readme).toContain('examples/sample-game/tests/replays/orbit-demo.json')
    expect(readme).toContain('examples/sample-game/tests/visual/title.png')
    expect(readme).toContain('examples/sample-game/benchmarks/orbit-scoop.json')
    expect(readme).toContain('examples/sample-game/reports/')
    expect(readme).toContain('.mjs')
    expect(readme).toContain('MANUAL.md')
    expect(readme).toContain('docs/verification.md')
    expect(readme).toContain('docs/migration-v4.md')
    expect(readme).toContain('docs/development-workflow.md')
    expect(readme).toContain('https://github.com/oj777777/Commodore-MCP')
    expect(readme).toContain('toolchain-v3.9')
    expect(readme).toContain('macOS arm64')
    expect(readme).toContain('docs/spikes/keyboard-matrix-vice39.md')
    expect(readme.replace(/\s+/g, ' ')).not.toMatch(/not yet (?:been )?pushed|not pushed yet/i)

    for (const link of markdownLinks(readme)) {
      if (/^(?:https?:|mailto:|#)/.test(link)) continue
      const clean = link.split('#')[0]
      if (!clean) continue
      expect(existsSync(resolve(ROOT, clean)), `broken README link ${link}`).toBe(true)
    }
  })

  test('standalone README documents the no-client Orbit Scoop report workflow', () => {
    if (!standalone) return
    const readme = readFileSync(README, 'utf8')
    const quickStart = readme.indexOf('## Try it')
    const initSetup = readme.indexOf('`init` scaffolds')
    const sampleCommand =
      'node examples/sample-game/scripts/run-sample.mjs --server dist/main.js --out /tmp/orbit-scoop-report'
    const commandIndex = readme.indexOf(sampleCommand)
    expect(commandIndex).toBeGreaterThan(quickStart)
    expect(commandIndex).toBeLessThan(initSetup)
    expect(readme.indexOf('npm run build', quickStart)).toBeGreaterThan(quickStart)
    const workflow = readme.slice(quickStart, initSetup).replace(/\s+/g, ' ')
    expect(workflow).toContain('without configuring an MCP client')
    expect(workflow).toContain('VICE 3.9 + 64tass')
    expect(workflow).toContain('commodore-mcp toolchain install')
    expect(workflow).toContain('--toolchain <dir>')
    expect(workflow).toContain('`PATH`')
    expect(workflow).toContain('~/.cache/commodore-mcp/toolchain/3.9')
    expect(workflow).toContain('/tmp/orbit-scoop-report/report.html')
    expect(workflow).toContain('gameplay 95/95 steps')
    expect(workflow).toContain('0/64000 changed pixels')
    expect(workflow).toContain('replay 1 checkpoint / 0 mismatches')
    expect(workflow).toContain('performance 0 regressions')
    expect(workflow).toContain('total 4, pass 2, fail 0, warn 2')
    expect(workflow).toContain('0 failures')
    expect(workflow).toContain('**not** warning-free')
    expect(workflow).toContain('startup barrier')
    expect(workflow).toContain('inline image cap')
    expect(workflow).toContain('performance geometry')
    expect(workflow).toContain('profile attribution')
    expect(readme).not.toContain('not published yet')
    expect(readme).toMatch(new RegExp(`npx -y commodore-mcp@${VERSION.replace(/\./g, '\\.')}`))
    expect(readme).toContain(
      'Try the same workflow on a deliberate bug: [debug walkthrough](docs/debug-walkthrough.md).'
    )
  })

  test('monorepo README links the showcase, sample, manual and verification docs', () => {
    if (standalone) return
    const readme = readFileSync(README, 'utf8')
    expect(readme).toContain('A headless Model Context Protocol server for Commodore.')
    expect(readme).toContain(`Version ${VERSION} exposes 62 tools`)
    expect(readme).not.toContain('45 tools')
    expect(readme.replace(/\s+/g, ' ')).not.toMatch(/not yet (?:been )?pushed|not pushed yet/i)
    expect(readme).toContain('https://github.com/oj777777/Commodore-MCP/actions/runs/49843503736')
    for (const snippet of [
      `img.shields.io/badge/npm%20version-${VERSION}%20%28unpublished%29`,
      'img.shields.io/badge/real--VICE%20CI-VICE%203.9%20%2B%2064tass',
      'docs/assets/hero/orbit-scoop-demo.gif',
      'docs/assets/gallery/title-2x.png',
      'docs/assets/gallery/gameplay-2x.png',
      'docs/assets/MANIFEST.json',
      'docs/assets/architecture.svg',
      'docs/assets/architecture.mmd',
      'examples/sample-game/README.md',
      'examples/sample-game/tests/scenarios/gameplay.json',
      'examples/sample-game/tests/replays/orbit-demo.json',
      'examples/sample-game/tests/visual/title.png',
      'examples/sample-game/benchmarks/orbit-scoop.json',
      'examples/sample-game/reports/',
      'docs/verification.md',
      'docs/mcp-manual.md'
    ]) {
      expect(readme, snippet).toContain(snippet)
    }
    for (const link of markdownLinks(readme)) {
      if (/^(?:https?:|mailto:|#)/.test(link)) continue
      if (!/^(?:docs\/|examples\/|LICENSE$|THIRD_PARTY_NOTICES$)/.test(link.split('#')[0])) {
        continue
      }
      const clean = link.split('#')[0]
      expect(existsSync(resolve(ROOT, clean)), `broken README link ${link}`).toBe(true)
    }
  })

  test('manual documents the sample workflow and honest limitations in both layouts', () => {
    const manual = readFileSync(MANUAL, 'utf8')
    expect(manual).toContain('# Commodore MCP — user manual')
    expect(manual).toContain(`Version ${VERSION} ships **62 tools**`)
    expect(manual).not.toContain('{{version}}')
    for (const snippet of [
      'examples/sample-game',
      'tests/scenarios/gameplay.json',
      'tests/replays/orbit-demo.json',
      'tests/visual/title',
      'benchmarks/orbit-scoop.json',
      'reports/',
      'capture-showcase.mjs',
      'run-sample.mjs',
      'keyboard_matrix',
      'skipped',
      'CATCHES 02/08',
      'MISSES 01/03',
      '0 failures',
      'without warnings',
      'toolchain-v3.9',
      'darwin-arm64',
      'Linux x64'
    ]) {
      expect(manual, snippet).toContain(snippet)
    }
    for (const machine of ['C64', 'C128', 'VIC-20', 'PET', 'Plus4']) {
      expect(manual).toContain(machine)
    }
    for (const flag of [
      '--read-only',
      '--project-write',
      '--emulator-control',
      '--full',
      '--agent'
    ]) {
      expect(manual).toContain(flag)
    }
    expect(manual).toContain('entryResolved: false')
    expect(manual).toContain('r pc=<addr>')
  })

  test('v4 documentation links migration, development workflow and sample report from their required locations', () => {
    const readme = readFileSync(README, 'utf8')
    expect(readme).toContain('docs/migration-v4.md')
    expect(readme).toContain('docs/development-workflow.md')
    expect(readme).toContain('examples/sample-game/reports/orbit-scoop-v4-sample/report.html')
    expect(readme).not.toContain('orbit-scoop-sample-20261216-125619-3819372b')
    const manual = readFileSync(MANUAL, 'utf8')
    expect(manual).toContain('migration-v4.md')
    expect(manual).toContain('verification.md')
    expect(manual).toContain(
      standalone ? 'docs/spikes/keyboard-matrix-vice39.md' : 'spikes/keyboard-matrix-vice39.md'
    )
    const migrationPath = join(ROOT, 'docs', 'migration-v4.md')
    expect(existsSync(migrationPath)).toBe(true)
    expect(readFileSync(migrationPath, 'utf8')).toContain('No-opt-out changes')
    expect(existsSync(join(ROOT, 'docs', 'development-workflow.md'))).toBe(true)
  })

  test('migration guide maps legacy package, client, env and cache names with explicit non-migration', () => {
    const migration = readFileSync(join(ROOT, 'docs', 'migration-v4.md'), 'utf8')
    const oldSlug = ['commodore', 'studio'].join('-')
    const oldEnv = ['COMMODORE', 'STUDIO'].join('_')
    const start = migration.indexOf('<!-- legacy-identifiers:start -->')
    const end = migration.indexOf('<!-- legacy-identifiers:end -->')
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    const region = migration.slice(start, end)
    expect(region).toContain(`\`${oldSlug}-mcp\``)
    expect(region).toContain(`\`bin/${oldSlug}-mcp.cjs\``)
    expect(region).toContain(`\`"${oldSlug}"\``)
    expect(region).toContain(`\`"command": "${oldSlug}-mcp"\``)
    expect(region).toContain('mcpServers')
    expect(region).toContain('opencode')
    expect(region).toContain('"commodore-mcp"')
    expect(region).toContain('"command": "commodore-mcp"')
    for (const suffix of ['TOOLCHAIN', 'VICE_PATH', '64TASS_PATH', 'PETCAT_PATH']) {
      expect(region).toContain(`${oldEnv}_${suffix}`)
      expect(region).toContain(`COMMODORE_MCP_${suffix}`)
    }
    expect(region).toContain(`~/.cache/${oldSlug}/toolchain/<version>`)
    expect(region).toContain(`~/.cache/${oldSlug}-mcp/<project-hash>/`)
    expect(region).toContain('~/.cache/commodore-mcp/toolchain/<version>')
    expect(region).toContain('~/.cache/commodore-mcp/<project-hash>/')
    expect(region).toContain('XDG_CACHE_HOME')
    expect(region).toContain('COMMODORE_MCP_TOOLCHAIN')
    expect(region).toContain('commodore-studio.json')
    expect(region).toContain('kept unchanged')
    const prose = region.replace(/\s+/g, ' ')
    expect(prose).toContain('ignored')
    expect(prose).toContain('no compatibility alias')
    expect(prose).toContain('not migrated automatically')
    expect(prose).toContain('left untouched')
    expect(prose.toLowerCase()).toContain('reinstall')
    expect(migration).toContain('No-opt-out changes')
  })

  test('verification doc states local evidence, published CI results and pinned toolchain checksums', () => {
    const verificationPath = join(ROOT, 'docs', 'verification.md')
    expect(existsSync(verificationPath)).toBe(true)
    const doc = readFileSync(verificationPath, 'utf8')
    expect(doc).toContain('VICE 3.9')
    expect(doc).toContain('64tass 1.60.3243')
    expect(doc).toContain('Node.js')
    expect(doc).toContain('REQUIRE_VICE=1')
    expect(doc).toContain('40202b63455e26b87ecc63eb5a52322c6fa3f57cab12acf0c227cf9f4daec370')
    expect(doc).toContain('9d83be3d23a2c55e085b7c7a7856c2f96080447ea120a6a8c21a217ed76427f0')
    expect(doc.toLowerCase()).not.toContain('monorepo')
    expect(doc.toLowerCase()).not.toContain('extractor')
    expect(doc.toLowerCase()).toContain('standalone')
    expect(doc).toContain('ci.yml')
    expect(doc).toContain('release.yml')
    expect(doc).toContain('npm run lint')
    expect(doc).toContain('scripts/lint-mcp.mjs')
    expect(doc).not.toMatch(/not yet (?:been )?pushed|not pushed yet/i)
    expect(doc).toContain('https://github.com/oj777777/Commodore-MCP/actions/runs/49843503736')
    expect(doc).toContain('49843503736')
    expect(doc).toContain('17022430322')
    expect(doc).toContain('bbf5d7b')
    expect(doc).toContain('https://github.com/oj777777/Commodore-MCP/actions/runs/52947589528')
    expect(doc).toContain('52947589528')
    expect(doc).toContain('1243')
    expect(doc).toContain('1232')
    expect(doc).toContain('toolchain-v3.9')
    expect(doc).toContain('macOS arm64')
    expect(doc).toContain('53011174215')
    expect(doc).toContain('https://github.com/oj777777/Commodore-MCP/actions/runs/53011174215')
    expect(doc).toContain('53011170821')
    expect(doc).toContain('https://github.com/oj777777/Commodore-MCP/releases/tag/v4.0.0')
    expect(doc).toContain('https://www.npmjs.com/package/commodore-mcp')
    expect(doc).toContain('commodore-mcp@4.0.0')
    expect(doc).toContain('0 failures')
    expect(doc.toLowerCase()).toContain('without warnings')
    expect(doc).toMatch(/github\.com\/oj777777\/Commodore-MCP\/actions\/runs\/\d+/)
    expect(doc).not.toContain('TBD')
    expect(doc).not.toContain('.superpowers')
    expect(doc).not.toContain('/home/adminnna')
  })
})
