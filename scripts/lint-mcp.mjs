#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Dependency-free standalone lint for the generated commodore-studio-mcp package.
 *
 * Upstream monorepo lint uses ESLint; the standalone package intentionally keeps
 * only TypeScript/Vitest dev dependencies, so `npm run lint` runs these checks:
 *
 *   - package.json metadata, scripts and declared dependency allowlist;
 *   - VERSION / package.json / README / MANUAL / architecture / registry test agreement;
 *   - GPL SPDX headers on source, scripts, bin, snapshots and sample scripts;
 *   - JavaScript syntax (`node --check`) for bin, scripts and sample scripts;
 *   - forbidden desktop/host references in source, scripts, sample scripts and built output.
 *
 * Usage:
 *   node scripts/lint-mcp.mjs [--root <dir>]
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { dirname, extname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

export const SPDX_TAG = 'SPDX-License-Identifier: GPL-3.0-or-later'

const SEMVER =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

const SOURCE_EXTENSIONS = new Set(['.ts', '.mts', '.mjs', '.js', '.cjs', '.snap'])
const JS_EXTENSIONS = new Set(['.js', '.cjs', '.mjs'])
const BINARY_EXTENSIONS = /\.(?:png|gif|prg|wav|vsf|tgz|zip|ico)$/i
const EXPECTED_DEPENDENCIES = ['pngjs', 'zod']
const EXPECTED_DEV_DEPENDENCIES = ['@types/node', '@types/pngjs', 'typescript', 'vitest']
const REQUIRED_FILES = [
  'package.json',
  'VERSION',
  'README.md',
  'MANUAL.md',
  'tsconfig.json',
  'vitest.config.mts',
  'bin/commodore-studio-mcp.cjs',
  'scripts/sync-version.mjs',
  'scripts/lint-mcp.mjs',
  '.github/workflows/ci.yml',
  '.github/workflows/release.yml',
  'docs/assets/architecture.mmd',
  'docs/assets/architecture.svg',
  'src/mcp/tools/registry.test.ts'
]
const REQUIRED_PACKAGE_FILES = [
  'dist',
  'bin',
  'THIRD_PARTY_NOTICES.md',
  'MANUAL.md',
  'VERSION',
  'docs',
  'examples'
]
const REQUIRED_SCRIPTS = [
  'build',
  'typecheck',
  'lint',
  'test',
  'version:check',
  'version:write',
  'verify',
  'prepack',
  'prepublishOnly',
  'start'
]
const REQUIRED_VERIFY_COMMANDS = [
  'npm run version:check',
  'npm run typecheck',
  'npm run lint',
  'npm run build',
  'npm run test'
]

// Constructed from fragments so this checker does not match its own source or
// trip the extractor's forbidden-reference scan. The tokens name desktop
// framework packages, a host path property and a UI bundle term that cannot
// appear in the stock-Node standalone package.
const FORBIDDEN_REFERENCE = new RegExp(
  [
    ['elec', 'tron'].join(''),
    ['resources', 'Path'].join(''),
    ['render', 'er'].join(''),
    ['vi', 'te'].join('')
  ]
    .map((token) => `\\b${token}\\b`)
    .join('|'),
  'i'
)

function toPosix(path) {
  return path.split(sep).join('/')
}

function displayPath(root, absolute) {
  return toPosix(relative(root, absolute))
}

function walkFiles(dir) {
  if (!existsSync(dir)) return []
  const files = []
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name)
  )
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue
    const absolute = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...walkFiles(absolute))
    else if (entry.isFile()) files.push(absolute)
  }
  return files
}

function sortedKeys(value) {
  return Object.keys(value && typeof value === 'object' ? value : {}).sort()
}

function sameList(actual, expected) {
  return (
    actual.length === expected.length && actual.every((entry, index) => entry === expected[index])
  )
}

/**
 * Run every standalone lint check without mutating the tree. Returns
 * `{ ok, root, checkedFiles, errors }` with deterministic, sorted violations.
 */
export function lintPackage(root = defaultRoot()) {
  const resolvedRoot = resolve(root)
  const errors = []
  const checkedFiles = new Set()
  const addError = (message) => errors.push(message)

  for (const relativePath of REQUIRED_FILES) {
    if (!existsSync(join(resolvedRoot, relativePath))) {
      addError(`${relativePath}: missing required file`)
    }
  }

  let version = null
  const versionPath = join(resolvedRoot, 'VERSION')
  if (existsSync(versionPath)) {
    const raw = readFileSync(versionPath, 'utf8')
    version = raw.trim()
    if (!SEMVER.test(version)) {
      addError(`VERSION: invalid SemVer ${JSON.stringify(version)}`)
    }
    if (raw !== `${version}\n`) {
      addError('VERSION: must be exactly one SemVer line followed by one newline')
    }
  }

  let pkg = null
  const packagePath = join(resolvedRoot, 'package.json')
  if (existsSync(packagePath)) {
    try {
      pkg = JSON.parse(readFileSync(packagePath, 'utf8'))
    } catch (error) {
      addError(
        `package.json: invalid JSON: ${error instanceof Error ? error.message : String(error)}`
      )
    }
    if (pkg !== null && (typeof pkg !== 'object' || Array.isArray(pkg))) {
      addError('package.json: must contain a JSON object')
      pkg = null
    }
  }

  if (pkg) {
    if (pkg.name !== 'commodore-studio-mcp') {
      addError(
        `package.json: name must be "commodore-studio-mcp", found ${JSON.stringify(pkg.name)}`
      )
    }
    if (pkg.license !== 'GPL-3.0-or-later') {
      addError(
        `package.json: license must be "GPL-3.0-or-later", found ${JSON.stringify(pkg.license)}`
      )
    }
    if (version && pkg.version !== version) {
      addError(
        `package.json: version ${JSON.stringify(pkg.version)} does not match VERSION ${JSON.stringify(version)}`
      )
    }
    if (pkg.main !== 'dist/main.js') {
      addError(`package.json: main must be "dist/main.js", found ${JSON.stringify(pkg.main)}`)
    }
    if (pkg.bin?.['commodore-studio-mcp'] !== 'bin/commodore-studio-mcp.cjs') {
      addError(
        'package.json: bin must map "commodore-studio-mcp" to "bin/commodore-studio-mcp.cjs"'
      )
    }
    if (pkg.engines?.node !== '>=22.22.2') {
      addError(
        `package.json: engines.node must be ">=22.22.2", found ${JSON.stringify(pkg.engines?.node)}`
      )
    }
    const files = Array.isArray(pkg.files) ? pkg.files : []
    for (const required of REQUIRED_PACKAGE_FILES) {
      if (!files.includes(required)) {
        addError(`package.json: files list must include "${required}"`)
      }
    }
    const dependencies = sortedKeys(pkg.dependencies)
    if (!sameList(dependencies, EXPECTED_DEPENDENCIES)) {
      addError(
        `package.json: dependencies must stay [${EXPECTED_DEPENDENCIES.join(', ')}], found [${dependencies.join(', ')}]`
      )
    }
    const devDependencies = sortedKeys(pkg.devDependencies)
    if (!sameList(devDependencies, EXPECTED_DEV_DEPENDENCIES)) {
      addError(
        `package.json: devDependencies must stay [${EXPECTED_DEV_DEPENDENCIES.join(', ')}], found [${devDependencies.join(', ')}]`
      )
    }
    const scripts =
      pkg.scripts && typeof pkg.scripts === 'object' && !Array.isArray(pkg.scripts)
        ? pkg.scripts
        : {}
    for (const name of REQUIRED_SCRIPTS) {
      if (typeof scripts[name] !== 'string' || scripts[name].trim().length === 0) {
        addError(`package.json: missing scripts.${name}`)
      }
    }
    if (scripts.lint !== 'node scripts/lint-mcp.mjs') {
      addError(
        `package.json: scripts.lint must be "node scripts/lint-mcp.mjs", found ${JSON.stringify(scripts.lint)}`
      )
    }
    if (scripts['version:check'] !== 'node scripts/sync-version.mjs --check') {
      addError(
        `package.json: scripts["version:check"] must be "node scripts/sync-version.mjs --check", found ${JSON.stringify(scripts['version:check'])}`
      )
    }
    if (typeof scripts.verify === 'string') {
      for (const command of REQUIRED_VERIFY_COMMANDS) {
        if (!scripts.verify.includes(command)) {
          addError(`package.json: scripts.verify must include "${command}"`)
        }
      }
    }
    if (typeof scripts.prepack === 'string') {
      for (const command of ['npm run build', 'npm run version:check']) {
        if (!scripts.prepack.includes(command)) {
          addError(`package.json: scripts.prepack must include "${command}"`)
        }
      }
    }
    if (
      typeof scripts.prepublishOnly === 'string' &&
      !scripts.prepublishOnly.includes('npm run verify')
    ) {
      addError('package.json: scripts.prepublishOnly must include "npm run verify"')
    }
  }

  let toolCount = null
  const registryTestPath = join(resolvedRoot, 'src', 'mcp', 'tools', 'registry.test.ts')
  if (existsSync(registryTestPath)) {
    const registryTest = readFileSync(registryTestPath, 'utf8')
    const match = /expect\(tools\)\.toHaveLength\((\d+)\)/.exec(registryTest)
    if (!match) {
      addError('src/mcp/tools/registry.test.ts: could not find expect(tools).toHaveLength(<count>)')
    } else {
      toolCount = Number(match[1])
    }
  }

  const readmePath = join(resolvedRoot, 'README.md')
  if (existsSync(readmePath)) {
    const readme = readFileSync(readmePath, 'utf8')
    if (version && toolCount !== null) {
      const sentence = `Version ${version} exposes ${toolCount} tools`
      if (!readme.includes(sentence)) {
        addError(`README.md: missing "${sentence}"`)
      }
      const badge = `npm%20version-${version}%20%28unpublished%29`
      if (!readme.includes(badge)) {
        addError(`README.md: missing npm version badge "${badge}"`)
      }
    }
  }

  const manualPath = join(resolvedRoot, 'MANUAL.md')
  if (existsSync(manualPath)) {
    const manual = readFileSync(manualPath, 'utf8')
    if (version && toolCount !== null) {
      const sentence = `Version ${version} ships **${toolCount} tools**`
      if (!manual.includes(sentence)) {
        addError(`MANUAL.md: missing "${sentence}"`)
      }
      if (!manual.includes(`# ${version}`)) {
        addError(`MANUAL.md: missing "# ${version}" --version output line`)
      }
    }
  }

  if (version && toolCount !== null) {
    for (const asset of ['docs/assets/architecture.mmd', 'docs/assets/architecture.svg']) {
      const assetPath = join(resolvedRoot, asset)
      if (!existsSync(assetPath)) continue
      const text = readFileSync(assetPath, 'utf8')
      if (!text.includes(`${toolCount} tools`)) {
        addError(`${asset}: must mention "${toolCount} tools"`)
      }
      if (!text.includes(version)) {
        addError(`${asset}: must mention version "${version}"`)
      }
    }
  }

  const spdxFiles = []
  for (const relativeDir of ['src', 'scripts', 'bin', 'examples/sample-game/scripts']) {
    for (const file of walkFiles(join(resolvedRoot, relativeDir))) {
      const extension = extname(file).toLowerCase()
      if (!SOURCE_EXTENSIONS.has(extension)) continue
      spdxFiles.push(file)
    }
  }
  for (const extra of ['vitest.config.mts', 'examples/sample-game/main.asm']) {
    const absolute = join(resolvedRoot, extra)
    if (existsSync(absolute)) spdxFiles.push(absolute)
  }
  for (const file of spdxFiles) {
    checkedFiles.add(file)
    const header = readFileSync(file, 'utf8').split(/\r?\n/).slice(0, 2).join('\n')
    if (!header.includes(SPDX_TAG)) {
      addError(`${displayPath(resolvedRoot, file)}: missing SPDX header in the first two lines`)
    }
  }

  const jsFiles = []
  for (const relativeDir of ['bin', 'scripts', 'examples/sample-game/scripts']) {
    const absoluteDir = join(resolvedRoot, relativeDir)
    if (!existsSync(absoluteDir)) continue
    for (const file of walkFiles(absoluteDir)) {
      if (JS_EXTENSIONS.has(extname(file).toLowerCase())) jsFiles.push(file)
    }
  }
  for (const file of jsFiles) {
    checkedFiles.add(file)
    const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' })
    if (result.status !== 0) {
      const detail = (result.stderr || result.stdout || 'node --check failed')
        .trim()
        .split(/\r?\n/)
        .slice(0, 2)
        .join(' ')
      addError(`${displayPath(resolvedRoot, file)}: JavaScript syntax check failed: ${detail}`)
    }
  }

  const scanFiles = new Set()
  for (const relativeDir of ['src', 'scripts', 'bin', 'examples/sample-game/scripts', 'dist']) {
    for (const file of walkFiles(join(resolvedRoot, relativeDir))) {
      if (!BINARY_EXTENSIONS.test(file)) scanFiles.add(file)
    }
  }
  for (const file of [...scanFiles].sort()) {
    checkedFiles.add(file)
    const match = FORBIDDEN_REFERENCE.exec(readFileSync(file, 'utf8'))
    if (match) {
      addError(`${displayPath(resolvedRoot, file)}: forbidden desktop/host reference "${match[0]}"`)
    }
  }

  errors.sort()
  return {
    ok: errors.length === 0,
    root: resolvedRoot,
    checkedFiles: checkedFiles.size,
    errors
  }
}

function defaultRoot() {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..')
}

function usage() {
  return `Usage: node scripts/lint-mcp.mjs [--root <dir>]

Runs the dependency-free standalone package checks:
  - package.json metadata, scripts and dependency allowlist
  - VERSION / package.json / README / MANUAL / architecture / registry test agreement
  - SPDX headers on source, scripts, bin, snapshots and sample scripts
  - node --check syntax checks for bin, scripts and sample scripts
  - forbidden desktop/host references in source, scripts, sample scripts and dist (when present)
  --root <dir>  Package root to inspect (default: ${defaultRoot()})
  --help        Show this help`
}

function parseArgs(argv) {
  const parsed = { root: defaultRoot(), help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') {
      parsed.help = true
    } else if (arg === '--root') {
      const value = argv[index + 1]
      if (!value) throw new Error('--root requires a directory.')
      parsed.root = resolve(value)
      index += 1
    } else {
      throw new Error(`Unknown argument "${arg}".\n\n${usage()}`)
    }
  }
  return parsed
}

function runCli(argv) {
  const args = parseArgs(argv)
  if (args.help) {
    process.stdout.write(`${usage()}\n`)
    return
  }
  const result = lintPackage(args.root)
  if (result.ok) {
    process.stdout.write(
      `Standalone MCP lint passed (${result.checkedFiles} files checked; syntax, SPDX, forbidden references, package/VERSION/tool count).\n`
    )
    return
  }
  const lines = [
    `Standalone MCP lint failed with ${result.errors.length} violation(s):`,
    ...result.errors.map((error) => `  - ${error}`),
    'Remediation: fix the listed source/generated files in the upstream monorepo, re-extract the standalone package, and run "npm run lint" again.'
  ]
  process.stderr.write(`${lines.join('\n')}\n`)
  process.exitCode = 1
}

function invokedDirectly(metaUrl) {
  if (!process.argv[1]) return false
  try {
    return realpathSync(fileURLToPath(metaUrl)) === realpathSync(resolve(process.argv[1]))
  } catch {
    return false
  }
}

if (invokedDirectly(import.meta.url)) {
  try {
    runCli(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
