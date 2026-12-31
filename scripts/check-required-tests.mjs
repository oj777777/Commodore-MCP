#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Verify that the real-VICE test run was complete and honest: every required
 * real-VICE test file in the repository must appear in the Vitest JUnit and/or
 * JSON report with executed tests, no required test may be skipped, and no
 * test may have failed.
 *
 * Required files are discovered by scanning test sources for the shared VICE
 * capability helpers (`requireViceWhenDemanded`, `hasWorkingVice`). Skips in
 * unrelated files (for example optional network/key tests or platform-guarded
 * suites not present on this OS) are reported as allowed baseline skips, never
 * silently hidden. When REQUIRE_VICE=1 is demanded, a report showing zero
 * required real-VICE tests or any skipped required test fails.
 *
 * Usage:
 *   node scripts/check-required-tests.mjs \
 *     [--junit <junit.xml>] [--json <results.json>] [--root <dir>] [--require-vice]
 */

import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const TEST_FILE_PATTERN = /\.(?:test|spec)\.[cm]?[jt]sx?$/
const EXCLUDED_DIRS = new Set([
  '.git',
  '.superpowers',
  'node_modules',
  'dist',
  'out',
  'coverage',
  'mcp-standalone',
  '.cache',
  '.vitest'
])
const REQUIRED_MARKERS = [/\brequireViceWhenDemanded\s*\(/, /\bhasWorkingVice\s*\(/]

function toPosix(path) {
  return path.split(sep).join('/')
}

function normalizeRelative(root, filePath) {
  if (typeof filePath !== 'string' || filePath.length === 0) return ''
  let value = filePath.replace(/\\/g, '/')
  if (isAbsolute(filePath)) {
    value = toPosix(relative(resolve(root), resolve(filePath)))
  } else {
    value = value.replace(/^\.\//, '')
    if (value.startsWith(`${toPosix(root)}/`)) {
      value = value.slice(toPosix(root).length + 1)
    }
  }
  return value
}

/**
 * Remove comments and string/template literal contents before marker scanning
 * so fixture strings or docs-like comments cannot mark a pure unit test as a
 * required real-VICE suite.
 */
export function stripCommentsAndStrings(source) {
  let output = ''
  let index = 0
  let state = 'code'
  let quote = ''
  while (index < source.length) {
    const char = source[index]
    const next = source[index + 1]
    if (state === 'code') {
      if (char === '/' && next === '/') {
        state = 'line-comment'
        index += 2
        continue
      }
      if (char === '/' && next === '*') {
        state = 'block-comment'
        index += 2
        continue
      }
      if (char === "'" || char === '"' || char === '`') {
        state = 'string'
        quote = char
        index += 1
        continue
      }
      output += char
      index += 1
      continue
    }
    if (state === 'line-comment') {
      if (char === '\n') {
        output += '\n'
        state = 'code'
      }
      index += 1
      continue
    }
    if (state === 'block-comment') {
      if (char === '*' && next === '/') {
        state = 'code'
        index += 2
      } else {
        if (char === '\n') output += '\n'
        index += 1
      }
      continue
    }
    if (state === 'string') {
      if (char === '\\') {
        index += 2
        continue
      }
      if (char === quote) {
        state = 'code'
        quote = ''
      } else if (char === '\n') {
        output += '\n'
      }
      index += 1
    }
  }
  return output
}

function walkFiles(dir, root, files) {
  if (!existsSync(dir)) return
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name)
  )) {
    const absolute = join(dir, entry.name)
    const rel = normalizeRelative(root, absolute)
    if (entry.isDirectory()) {
      if (EXCLUDED_DIRS.has(entry.name)) continue
      walkFiles(absolute, root, files)
    } else if (entry.isFile() && TEST_FILE_PATTERN.test(entry.name)) {
      files.push(rel)
    }
  }
}

/** Discover repo-relative test files that depend on the shared real-VICE helpers. */
export function discoverRequiredRealViceFiles(root = process.cwd()) {
  const resolvedRoot = resolve(root)
  const files = []
  walkFiles(resolvedRoot, resolvedRoot, files)
  const required = []
  for (const rel of files) {
    const text = stripCommentsAndStrings(readFileSync(join(resolvedRoot, rel), 'utf8'))
    if (REQUIRED_MARKERS.some((marker) => marker.test(text))) required.push(rel)
  }
  return required.sort()
}

function decodeXmlEntities(text) {
  return text
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&')
}

function parseAttributes(text) {
  const attrs = {}
  for (const match of text.matchAll(/([A-Za-z_:][-A-Za-z0-9_:.]*)\s*=\s*"([^"]*)"/g)) {
    attrs[match[1]] = decodeXmlEntities(match[2])
  }
  return attrs
}

/** Parse Vitest JUnit XML into `{ tests: [{file,name,status}], suites }`. */
export function parseJUnitReport(xml, root) {
  const tests = []
  const suites = []
  let currentSuite = null
  let suiteFence = 0
  for (const match of xml.matchAll(
    /<\/?testsuite\b[^>]*>|<\/?testcase\b[^>]*>|<skipped\b[^>]*\/?>|<failure\b[^>]*>|<error\b[^>]*>/g
  )) {
    const token = match[0]
    if (token.startsWith('<testsuite')) {
      const attrs = parseAttributes(token)
      const name = normalizeRelative(root, attrs.name ?? '')
      currentSuite = { name, tests: [], skipped: Number(attrs.skipped ?? 0) }
      suites.push(currentSuite)
      suiteFence += 1
    } else if (token.startsWith('</testsuite')) {
      suiteFence = Math.max(0, suiteFence - 1)
      if (suiteFence === 0) currentSuite = null
    } else if (token.startsWith('<testcase')) {
      const attrs = parseAttributes(token)
      const file = normalizeRelative(root, attrs.classname ?? currentSuite?.name ?? '')
      const entry = {
        file,
        name: attrs.name ?? '',
        status: token.includes('skipped="true"') ? 'skipped' : 'passed'
      }
      tests.push(entry)
      currentSuite?.tests.push(entry)
    } else if (token.startsWith('<skipped')) {
      const last = tests.at(-1)
      if (last) last.status = 'skipped'
    } else if (token.startsWith('<failure') || token.startsWith('<error')) {
      const last = tests.at(-1)
      if (last) last.status = 'failed'
    }
  }
  return { tests, suites }
}

function asReportArray(value) {
  if (Array.isArray(value)) return value
  if (value !== null && typeof value === 'object') return [value]
  throw new Error('Invalid Vitest JSON report: expected an object or array')
}

/** Parse Vitest JSON reporter output into `{ tests: [{file,name,status}], suites }`. */
export function parseJsonReport(report, root) {
  const tests = []
  const suites = []
  for (const project of asReportArray(report)) {
    if (!project || typeof project !== 'object' || !Array.isArray(project.testResults)) {
      throw new Error('Invalid Vitest JSON report: missing testResults array')
    }
    for (const result of project.testResults) {
      if (!result || typeof result !== 'object') continue
      const file = normalizeRelative(root, result.name ?? '')
      const suite = { name: file, tests: [], skipped: 0 }
      suites.push(suite)
      for (const assertion of result.assertionResults ?? []) {
        if (!assertion || typeof assertion !== 'object') continue
        const rawStatus = String(assertion.status ?? 'unknown')
        const status =
          rawStatus === 'skipped' ||
          rawStatus === 'pending' ||
          rawStatus === 'todo' ||
          rawStatus === 'disabled'
            ? 'skipped'
            : rawStatus === 'failed'
              ? 'failed'
              : rawStatus === 'passed'
                ? 'passed'
                : rawStatus
        const entry = {
          file,
          name:
            typeof assertion.fullName === 'string' && assertion.fullName.length > 0
              ? assertion.fullName
              : [...(assertion.ancestorTitles ?? []), assertion.title].filter(Boolean).join(' ')
        }
        entry.status = status
        tests.push(entry)
        suite.tests.push(entry)
        if (status === 'skipped') suite.skipped += 1
      }
    }
  }
  return { tests, suites }
}

/**
 * Evaluate parsed reports against discovered required real-VICE files.
 * Returns `{ ok, requiredFiles, violations, requiredTests, allowedSkipped }`.
 */
export function checkRequiredReports({ root = process.cwd(), reports }) {
  const resolvedRoot = resolve(root)
  const requiredFiles = discoverRequiredRealViceFiles(resolvedRoot)
  const violations = []
  if (requiredFiles.length === 0) {
    violations.push('No required real-VICE test files were discovered under the given root.')
  }
  if (!Array.isArray(reports) || reports.length === 0) {
    violations.push('No JUnit or JSON test report was provided.')
  }
  const requiredSet = new Set(requiredFiles)
  const requiredIdentities = new Set()
  const allowedSkipIdentities = new Set()
  const identityFor = (file, name) =>
    `${file}\0${String(name)
      .replace(/\s*>\s*/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()}`
  for (const report of reports) {
    const label = report.label ?? 'report'
    const seenRequiredFiles = new Set()
    let requiredCount = 0
    for (const test of report.tests) {
      const file = normalizeRelative(resolvedRoot, test.file)
      const identity = identityFor(file, test.name)
      if (requiredSet.has(file)) {
        seenRequiredFiles.add(file)
        requiredCount += 1
        requiredIdentities.add(identity)
        if (test.status === 'skipped') {
          violations.push(`${label}: required real-VICE test skipped: ${file} :: ${test.name}`)
        } else if (test.status !== 'passed') {
          violations.push(
            `${label}: required real-VICE test did not pass (${test.status}): ${file} :: ${test.name}`
          )
        }
      } else if (test.status === 'skipped') {
        allowedSkipIdentities.add(identity)
      } else if (test.status === 'failed' || test.status === 'error') {
        violations.push(`${label}: test failed (${test.status}): ${file} :: ${test.name}`)
      }
    }
    for (const file of requiredFiles) {
      if (!seenRequiredFiles.has(file)) {
        violations.push(`${label}: required real-VICE test file missing from report: ${file}`)
      }
    }
    if (requiredCount === 0 && requiredFiles.length > 0) {
      violations.push(`${label}: report contains zero required real-VICE tests`)
    }
  }
  return {
    ok: violations.length === 0,
    requiredFiles,
    violations,
    requiredTests: requiredIdentities.size,
    allowedSkipped: allowedSkipIdentities.size
  }
}

function parseArgs(argv) {
  const args = {
    root: process.cwd(),
    junit: undefined,
    json: undefined,
    requireVice: false,
    help: false
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--root') args.root = resolve(argv[++index])
    else if (arg === '--junit') args.junit = resolve(argv[++index])
    else if (arg === '--json') args.json = resolve(argv[++index])
    else if (arg === '--require-vice') args.requireVice = true
    else if (arg === '--help' || arg === '-h') args.help = true
    else throw new Error(`Unknown argument "${arg}".`)
  }
  return args
}

function usage() {
  return `Usage: node scripts/check-required-tests.mjs [--junit <file>] [--json <file>] [--root <dir>] [--require-vice]

Checks that every required real-VICE test file appears in the JUnit/JSON report(s)
with executed tests and zero skipped required tests.`
}

/** CLI entry point. Returns 0 when honest and complete, 1 otherwise. */
export function runCli(argv, io = { stdout: process.stdout, stderr: process.stderr }) {
  const args = parseArgs(argv)
  if (args.help) {
    io.stdout.write(`${usage()}\n`)
    return 0
  }
  if (!args.junit && !args.json) {
    io.stderr.write(`${usage()}\n`)
    return 1
  }
  if (args.requireVice && process.env.REQUIRE_VICE !== '1') {
    io.stderr.write('Required-test check with --require-vice demands REQUIRE_VICE=1.\n')
    return 1
  }
  const reports = []
  if (args.junit) {
    if (!existsSync(args.junit)) {
      io.stderr.write(`JUnit report not found: ${args.junit}\n`)
      return 1
    }
    reports.push({
      label: 'junit',
      ...parseJUnitReport(readFileSync(args.junit, 'utf8'), args.root)
    })
  }
  if (args.json) {
    if (!existsSync(args.json)) {
      io.stderr.write(`JSON report not found: ${args.json}\n`)
      return 1
    }
    reports.push({
      label: 'json',
      ...parseJsonReport(JSON.parse(readFileSync(args.json, 'utf8')), args.root)
    })
  }
  const result = checkRequiredReports({ root: args.root, reports })
  if (!result.ok) {
    for (const violation of result.violations) io.stderr.write(`${violation}\n`)
    io.stderr.write(`Required tests check failed with ${result.violations.length} violation(s).\n`)
    return 1
  }
  io.stdout.write(
    `Required tests check passed: ${result.requiredFiles.length} required real-VICE file(s), ` +
      `${result.requiredTests} required test(s), 0 skipped required, ` +
      `${result.allowedSkipped} allowed baseline skip(s) in non-required files.\n`
  )
  return 0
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
    process.exitCode = runCli(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
