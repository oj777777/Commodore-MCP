// SPDX-License-Identifier: GPL-3.0-or-later
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'

const ROOT = process.cwd()
const WORKFLOW_PATH = '.github/workflows/release.yml'
const workflowLines = readFileSync(join(ROOT, WORKFLOW_PATH), 'utf8').split(/\r?\n/)
const workflowText = workflowLines.join('\n')

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function extractTopLevelSection(key: string): string {
  const start = workflowLines.findIndex((line) =>
    new RegExp(`^${escapeRegExp(key)}:\\s*(?:#.*)?$`).test(line)
  )
  if (start === -1) throw new Error(`Missing top-level workflow section: ${key}`)
  let end = workflowLines.length
  for (let index = start + 1; index < workflowLines.length; index += 1) {
    if (/^\S/.test(workflowLines[index])) {
      end = index
      break
    }
  }
  return workflowLines.slice(start, end).join('\n')
}

function extractJob(name: string): string {
  const start = workflowLines.findIndex((line) =>
    new RegExp(`^  ${escapeRegExp(name)}:\\s*(?:#.*)?$`).test(line)
  )
  if (start === -1) throw new Error(`Missing workflow job: ${name}`)
  let end = workflowLines.length
  for (let index = start + 1; index < workflowLines.length; index += 1) {
    const line = workflowLines[index]
    if (/^\S/.test(line) || /^  [A-Za-z0-9_-]+:\s*(?:#.*)?$/.test(line)) {
      end = index
      break
    }
  }
  return workflowLines.slice(start, end).join('\n')
}

function extractStep(jobText: string, name: string): string {
  const lines = jobText.split(/\r?\n/)
  const start = lines.findIndex((line) =>
    new RegExp(`^\\s*-\\s+name:\\s*${escapeRegExp(name)}\\s*$`).test(line)
  )
  if (start === -1) throw new Error(`Missing workflow step: ${name}`)
  const indentation = lines[start].match(/^(\s*)/)?.[1].length ?? 0
  const nextStepPrefix = `${' '.repeat(indentation)}- `
  let end = lines.length
  for (let index = start + 1; index < lines.length; index += 1) {
    if (lines[index].startsWith(nextStepPrefix)) {
      end = index
      break
    }
  }
  return lines.slice(start, end).join('\n')
}

function jobIf(jobText: string): string | null {
  const match = /^    if:\s*(.+?)\s*$/m.exec(jobText)
  if (!match) return null
  const raw = match[1].trim()
  return raw.replace(/^(['"])(.*)\1$/, '$2')
}

function parseNeeds(jobText: string): string[] {
  const inline = /^    needs:\s*\[([^\]]*)\]\s*$/m.exec(jobText)
  if (inline) {
    return inline[1]
      .split(',')
      .map((entry) => entry.trim().replace(/^['"]|['"]$/g, ''))
      .filter(Boolean)
  }
  const scalar = /^    needs:\s*([A-Za-z0-9_-]+)\s*$/m.exec(jobText)
  if (scalar) return [scalar[1]]
  const block = /^    needs:\s*\n((?:      - .*(?:\n|$))+)/m.exec(jobText)
  if (block) {
    return block[1]
      .split(/\r?\n/)
      .map((line) => line.replace(/^\s*-\s*/, '').trim().replace(/^['"]|['"]$/g, ''))
      .filter(Boolean)
  }
  return []
}

function evaluateEventGuard(condition: string, eventName: string, ref: string): boolean {
  const expression = condition
    .replace(/\bgithub\.event_name\b/g, JSON.stringify(eventName))
    .replace(/\bgithub\.ref\b/g, JSON.stringify(ref))
    .replace(/\bstartsWith\(/g, '__startsWith(')
  const evaluator = new Function(
    '__startsWith',
    `"use strict"; return Boolean(${expression});`
  ) as (startsWith: (value: string, prefix: string) => boolean) => boolean
  return evaluator((value, prefix) => String(value).startsWith(String(prefix)))
}

describe('release workflow contract', () => {
  test('triggers on v* tag pushes and manual workflow_dispatch', () => {
    const onSection = extractTopLevelSection('on')
    expect(onSection).toMatch(/^  push:\s*(?:#.*)?$/m)
    const pushBlock = /^  push:\s*\n([\s\S]*?)(?=^  \S|^[^ ])/m.exec(onSection)?.[1] ?? ''
    expect(pushBlock).toMatch(/^    tags:\s*$/m)
    expect(pushBlock).toMatch(/^      -\s*['"]?v\*['"]?\s*$/m)
    expect(onSection).toMatch(/^  workflow_dispatch:\s*(?:#.*)?$/m)
    expect(onSection).not.toMatch(/^\s+(?:pull_request|schedule|branches):/m)
  })

  test('version check validates package agreement always and tag only on push', () => {
    const verify = extractJob('verify')
    const check = extractStep(verify, 'Verify VERSION and release tag')

    expect(check).toMatch(/EVENT_NAME:\s*\$\{\{\s*github\.event_name\s*\}\}/)
    expect(check).toMatch(/TAG:\s*\$\{\{\s*github\.ref_name\s*\}\}/)
    expect(check).toContain("version=\"$(tr -d '\\r\\n' < VERSION)\"")
    expect(check).toContain("require('./package.json').version")

    const packageCheckIndex = check.indexOf('if [ "$package_version" != "$version" ]')
    const caseIndex = check.indexOf('case "$EVENT_NAME" in')
    expect(packageCheckIndex).toBeGreaterThan(-1)
    expect(caseIndex).toBeGreaterThan(packageCheckIndex)

    const pushBranch = /\bpush\)\n([\s\S]*?)\n\s*;;/.exec(check)?.[1] ?? ''
    const dispatchBranch =
      /\bworkflow_dispatch\)\n([\s\S]*?)\n\s*;;/.exec(check)?.[1] ?? ''
    const unknownBranch = /\n\s*\*\)\n([\s\S]*?)\n\s*;;/.exec(check)?.[1] ?? ''

    expect(pushBranch).toContain('if [ "$TAG" != "v$version" ]; then')
    expect(pushBranch).toContain('exit 1')

    expect(dispatchBranch.length).toBeGreaterThan(0)
    expect(dispatchBranch).not.toMatch(/\bTAG\b/)
    expect(dispatchBranch).not.toContain('v$version')
    expect(dispatchBranch).not.toContain('exit 1')

    expect(unknownBranch).toContain('exit 1')
  })

  test('keeps package verification and real-VICE proof while packing exactly once', () => {
    const verify = extractJob('verify')
    expect(verify).toContain('npm run version:check')
    expect(verify).toContain('npm run typecheck')
    expect(verify).toContain('npm run build')
    expect(verify).toContain('npm run lint')
    expect(verify).toContain('npm test')
    expect(verify).toContain('npm pack --dry-run --json --ignore-scripts')
    expect(verify).toContain('examples/sample-game/reports/orbit-scoop-v4-sample/report.html')
    expect(verify).toContain('git status --porcelain')
    expect(verify).toContain('npm pack --pack-destination dist/npm')
    expect(verify).toMatch(/^\s*name:\s*npm-package\s*$/m)
    expect(verify).toMatch(/uses:\s*actions\/upload-artifact@v7\.0\.2/)

    const realVice = extractJob('real-vice')
    expect(realVice).toContain('https://sourceforge.net/projects/vice-emu/files/releases/vice-3.9.tar.gz/download')
    expect(realVice).toContain('40202b63455e26b87ecc63eb5a52322c6fa3f57cab12acf0c227cf9f4daec370')
    expect(realVice).toContain('https://sourceforge.net/projects/tass64/files/source/64tass-1.60.3243-src.zip/download')
    expect(realVice).toContain('9d83be3d23a2c55e085b7c7a7856c2f96080447ea120a6a8c21a217ed76427f0')
    expect(realVice).toMatch(/^\s*REQUIRE_VICE:\s*['"]?1['"]?\s*$/m)
    expect(realVice).toContain('npm run verify')
    expect(realVice).toMatch(/scripts\/check-required-tests\.mjs[\s\S]*--require-vice/)
    expect(realVice).toContain('run-sample.mjs --server dist/main.js --out test-results/sample')
    expect(realVice).not.toMatch(/\bnpm pack\b/)

    const packLines = workflowText
      .split(/\r?\n/)
      .filter((line) => /^\s*npm pack\b/.test(line))
    expect(packLines).toHaveLength(2)
    expect(packLines[0]).toContain('--dry-run')
    expect(packLines[1]).toContain('--pack-destination dist/npm')

    for (const jobName of ['clean-container-smoke', 'publish-npm', 'github-release']) {
      const job = extractJob(jobName)
      expect(job).not.toMatch(/\bnpm pack\b/)
      expect(job).toMatch(/uses:\s*actions\/download-artifact@v8\.0\.2/)
      expect(job).toMatch(/^\s*name:\s*npm-package\s*$/m)
      expect(job).toMatch(/^\s*path:\s*dist\/npm\s*$/m)
    }
  })

  test('clean-container smoke is clean, verifies installed CLI and retains output artifacts', () => {
    const clean = extractJob('clean-container-smoke')
    expect(parseNeeds(clean)).toContain('verify')
    expect(jobIf(clean)).toBeNull()

    expect(clean).toContain('node:22-bookworm')
    expect(clean).toContain('npm install -g /tmp/pkg.tgz')
    expect(clean).toContain('commodore-mcp --version')
    expect(clean).toContain('EXPECTED_VERSION')
    expect(clean).toContain('installed_version="$(commodore-mcp --version')

    expect(clean).toContain('for tool in x64sc 64tass')
    expect(clean).toContain('command -v "$tool"')
    expect(clean).toContain('$HOME/.cache/commodore-mcp')
    expect(clean).not.toMatch(
      /(?:-e|--env)\s+COMMODORE_MCP_(?:TOOLCHAIN|VICE_PATH|64TASS_PATH)/
    )
    expect(clean).not.toMatch(
      /^\s*COMMODORE_MCP_(?:TOOLCHAIN|VICE_PATH|64TASS_PATH):/m
    )

    const x64scIndex = clean.indexOf('for tool in x64sc 64tass')
    const cacheIndex = clean.indexOf('$HOME/.cache/commodore-mcp')
    const installIndex = clean.indexOf('npm install -g /tmp/pkg.tgz')
    expect(x64scIndex).toBeGreaterThan(-1)
    expect(cacheIndex).toBeGreaterThan(-1)
    expect(installIndex).toBeGreaterThan(Math.max(x64scIndex, cacheIndex))

    expect(clean).toContain('commodore-mcp init . --yes --toolchain download')
    expect(clean).toContain('commodore-mcp doctor --project /tmp/demo --smoke')
    const sampleCommand =
      'node examples/sample-game/scripts/run-sample.mjs --server "$(command -v commodore-mcp)" --out /results/sample'
    expect(clean).toContain(sampleCommand)
    expect(clean).not.toMatch(/run-sample\.mjs[^\n]*--server\s+dist\/main\.js/)
    expect(clean).not.toMatch(/run-sample\.mjs[^\n]*--toolchain/)

    const cleanupFunction =
      'cleanup_results() { chmod -R a+rX "$out" 2>/dev/null || true; }'
    const cleanupTrap = 'trap cleanup_results EXIT'
    expect(clean).toContain(cleanupFunction)
    expect(clean).toContain(cleanupTrap)
    expect(clean.indexOf(cleanupFunction)).toBeGreaterThan(clean.indexOf('out=/results'))
    expect(clean.indexOf(cleanupTrap)).toBeGreaterThan(clean.indexOf(cleanupFunction))
    expect(clean.indexOf(cleanupTrap)).toBeLessThan(clean.indexOf(sampleCommand))

    expect(clean).toContain('out="$PWD/test-results/clean-container"')
    const mkdirIndex = clean.indexOf('mkdir -p "$out"')
    const dockerIndex = clean.indexOf('docker run')
    expect(mkdirIndex).toBeGreaterThan(-1)
    expect(dockerIndex).toBeGreaterThan(mkdirIndex)
    expect(clean).toContain('-v "$out:/results"')
    expect(clean).toContain('-v "$PWD:/work:ro"')

    const upload = extractStep(clean, 'Upload clean-container smoke results')
    expect(upload).toMatch(/if:\s*always\(\)/)
    expect(upload).toMatch(/uses:\s*actions\/upload-artifact@v7\.0\.2/)
    expect(upload).toMatch(/^\s*name:\s*release-clean-container-results\s*$/m)
    expect(upload).toContain('test-results/clean-container/')
  })

  test('package metadata identifies the matching GitHub repository for provenance', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
      repository?: { type?: string; url?: string }
      homepage?: string
      bugs?: { url?: string }
    }
    expect(pkg.repository?.url).toBe('https://github.com/oj777777/Commodore-MCP')
    expect(pkg.repository?.type).toBe('git')
    expect(pkg.homepage).toContain('https://github.com/oj777777/Commodore-MCP')
    expect(pkg.bugs?.url).toBe('https://github.com/oj777777/Commodore-MCP/issues')
  })

  test('artifact actions use Node.js 24 runtime pins across ci and release workflows', () => {
    for (const path of ['.github/workflows/ci.yml', WORKFLOW_PATH]) {
      const text = readFileSync(join(ROOT, path), 'utf8')
      const uses = text
        .split(/\r?\n/)
        .filter((line) => /uses:\s*actions\/(?:upload|download)-artifact@/.test(line))
      expect(uses.length, `${path} must use artifact actions`).toBeGreaterThan(0)
      for (const line of uses) {
        expect(line).toMatch(/actions\/(?:upload-artifact@v7\.0\.2|download-artifact@v8\.0\.2)/)
        expect(line).not.toMatch(/artifact@v4\b/)
      }
    }
  })

  test('publishing and GitHub release require all gates and never run on workflow_dispatch', () => {
    const publish = extractJob('publish-npm')
    const release = extractJob('github-release')

    const publishNeeds = parseNeeds(publish).sort()
    expect(publishNeeds).toEqual(['clean-container-smoke', 'real-vice', 'verify'])
    const releaseNeeds = parseNeeds(release)
    expect(releaseNeeds).toContain('publish-npm')
    expect(releaseNeeds).toContain('verify')

    expect(publish).toContain('${{ secrets.NPM_TOKEN }}')
    expect(publish).toContain('test -f "$tarball"')
    expect(release).toContain('${{ secrets.GITHUB_TOKEN }}')
    expect(release).toContain('test "$TAG" = "v$version"')
    expect(release).toContain('test -f "$tarball"')

    for (const jobName of ['verify', 'real-vice', 'clean-container-smoke']) {
      expect(extractJob(jobName)).not.toContain('secrets.NPM_TOKEN')
    }

    for (const [jobName, job] of [
      ['publish-npm', publish],
      ['github-release', release]
    ] as const) {
      const condition = jobIf(job)
      expect(condition, `${jobName} must have an event guard`).not.toBeNull()
      const guard = condition ?? ''
      expect(guard).not.toMatch(/\b(?:always|failure|cancelled)\s*\(/)
      expect(job).not.toMatch(/\balways\s*\(/)

      expect(evaluateEventGuard(guard, 'push', 'refs/tags/v4.0.0')).toBe(true)
      expect(evaluateEventGuard(guard, 'workflow_dispatch', 'refs/tags/v4.0.0')).toBe(false)
      expect(evaluateEventGuard(guard, 'workflow_dispatch', 'refs/heads/main')).toBe(false)
      expect(evaluateEventGuard(guard, 'push', 'refs/heads/main')).toBe(false)
      expect(evaluateEventGuard(guard, 'push', 'refs/tags/4.0.0')).toBe(false)
    }
  })
})
