// SPDX-License-Identifier: GPL-3.0-or-later
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, extname, isAbsolute, resolve } from 'node:path'
import { z } from 'zod'
import { buildProject } from '../../core/main/build/orchestrator'
import { CONFIG_FILE_NAME } from '../../core/main/project/config'
import { collectProjectFiles, toProjectRelative } from '../../core/main/project/files'
import {
  runEntrySchema,
  type BuildRequest,
  type BuildResult,
  type Problem,
  type ProjectConfig,
  type ResolvedEntry,
  type RunEntry
} from '../../core/shared/types'
import { NO_SOURCE_MESSAGE } from '../session'
import type { McpToolDef } from './types'

const SOURCE_EXTENSIONS: ReadonlySet<string> = new Set(['.asm', '.s', '.inc', '.bas'])
const DIRECTIVE_PATTERN =
  /(?:^|\s)(?:#include|\.include|!source|!include|incbin|\.binary|!binary)\s*(?:"([^"]+)"|<([^>]+)>)/gi
const PRG_LOAD_ADDRESS_BYTES = 2
const MAX_PRG_PAYLOAD = 0x10000
const ADDRESS_SPACE_END = 0x10000
const MAX_LABEL_LIST_LENGTH = 1000

/** One project analysis result returned by the MCP `project_analyze` tool. */
export interface ProjectAnalysis {
  projectDir: string
  machine: ProjectConfig['machine']
  entryFile?: string
  runEntry?: RunEntry
  resolvedEntry?: ResolvedEntry
  toolchain?: string
  sources: number
  assets: number
  totalBytes: number
  includes: Array<{ from: string; target: string; exists: boolean }>
  lastBuild?: {
    ok: boolean
    prg?: string
    loadAddress?: number
    size?: number
    endAddress?: number
    prgRange?: { start: number; end: number; startHex: string; endHex: string }
    labels: number
    labelList?: Array<{ name: string; address: number; addressHex: string }>
    labelsTruncated?: boolean
    buildId?: string
    prgSha256?: string
  }
  problems: Problem[]
  warnings: string[]
}

/** Inputs needed to analyse a project without going through an MCP session. */
export interface AnalyzeProjectInput {
  projectDir: string
  config: ProjectConfig
  /** Absolute path to the entry file; omitted when the project has no entry. */
  entryFile?: string
  /** Optional request-level runEntry override; falls back to config.runEntry. */
  runEntry?: RunEntry
  build: boolean
}

/** Test seam: the tool supplies the real build and the session's last build. */
export interface ProjectAnalyzeDeps {
  build: (request: BuildRequest) => Promise<BuildResult>
  lastBuild?: BuildResult
}

type LastBuildSummary = NonNullable<ProjectAnalysis['lastBuild']>

const analyzeArgs = z.object({
  build: z.boolean().default(false),
  runEntry: runEntrySchema.optional()
})

type AnalyzeArgs = z.infer<typeof analyzeArgs>

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function normalizeSlashes(value: string): string {
  return value.replace(/\\/g, '/')
}

function projectRelativeOrUndefined(projectDir: string, absolute: string): string | undefined {
  try {
    return toProjectRelative(projectDir, absolute)
  } catch {
    return undefined
  }
}

function hexAddress(address: number): string {
  return `$${address.toString(16).padStart(4, '0')}`
}

/**
 * Remove a `;` comment without touching semicolons inside a double-quoted
 * string. Escaped quotes (`\"`) stay inside the string.
 */
function stripComment(line: string): string {
  let inQuotes = false
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]
    if (inQuotes && char === '\\') {
      index += 1
    } else if (char === '"') {
      inQuotes = !inQuotes
    } else if (char === ';' && !inQuotes) {
      return line.slice(0, index)
    }
  }
  return line
}

/**
 * Resolve an include target relative to the including file, falling back to the
 * project root only when both candidates stay inside the project. Targets
 * outside the project use their raw normalized spelling and are never reported
 * as existing.
 */
function resolveTarget(
  projectDir: string,
  from: string,
  rawTarget: string
): { target: string; exists: boolean; outside: boolean } {
  const normalized = normalizeSlashes(rawTarget)
  const fromDir = dirname(resolve(projectDir, from))
  let candidates: string[]
  if (isAbsolute(normalized)) {
    candidates = [normalized]
  } else {
    const fromCandidate = resolve(fromDir, normalized)
    const rootCandidate = resolve(projectDir, normalized)
    candidates = [fromCandidate]
    if (
      projectRelativeOrUndefined(projectDir, fromCandidate) !== undefined &&
      projectRelativeOrUndefined(projectDir, rootCandidate) !== undefined
    ) {
      candidates.push(rootCandidate)
    }
  }
  const resolved = candidates.find((candidate) => existsSync(candidate)) ?? candidates[0]
  const relativeTarget = projectRelativeOrUndefined(projectDir, resolved)

  if (relativeTarget === undefined) {
    return { target: normalized, exists: false, outside: true }
  }
  return { target: relativeTarget, exists: existsSync(resolved), outside: false }
}

function parseSourceFile(
  projectDir: string,
  from: string,
  incoming: ProjectAnalysis['includes'],
  seen: Set<string>,
  warnings: string[]
): void {
  let text: string
  try {
    text = readFileSync(resolve(projectDir, from), 'utf8')
  } catch (error) {
    warnings.push(`Could not read source "${from}": ${errorMessage(error)}`)
    return
  }

  for (const line of text.split(/\r?\n/)) {
    const code = stripComment(line)
    if (code.trim() === '') continue

    for (const match of code.matchAll(DIRECTIVE_PATTERN)) {
      const rawTarget = match[1] ?? match[2]
      if (!rawTarget) continue

      const { target, exists, outside } = resolveTarget(projectDir, from, rawTarget)
      const key = `${from}\0${target}`
      if (seen.has(key)) continue
      seen.add(key)
      incoming.push({ from, target, exists })

      if (outside) {
        warnings.push(`Include "${target}" referenced from "${from}" is outside the project.`)
      } else if (!exists) {
        warnings.push(`Missing include "${target}" referenced from "${from}".`)
      }
    }
  }
}

interface FileAnalysis {
  sources: number
  assets: number
  totalBytes: number
  sourceFiles: string[]
  warnings: string[]
}

async function analyzeFiles(projectDir: string): Promise<FileAnalysis> {
  const files = await collectProjectFiles(projectDir)
  const sourceFiles: string[] = []
  const warnings: string[] = []
  let sources = 0
  let assets = 0
  let totalBytes = 0

  for (const file of files) {
    if (file === CONFIG_FILE_NAME) continue

    const isSource = SOURCE_EXTENSIONS.has(extname(file).toLowerCase())
    if (isSource) {
      sources += 1
      sourceFiles.push(file)
    } else {
      assets += 1
    }

    try {
      totalBytes += statSync(resolve(projectDir, file)).size
    } catch (error) {
      warnings.push(`Could not stat "${file}": ${errorMessage(error)}`)
    }
  }

  return { sources, assets, totalBytes, sourceFiles, warnings }
}

function checkLabels(
  labels: Record<string, number>,
  loadAddress: number,
  size: number,
  warnings: string[]
): void {
  const entries = Object.entries(labels)
  const first = loadAddress
  const last = loadAddress + size - 1
  const outside = entries.filter(([, address]) => address < first || address > last)
  if (outside.length > 0) {
    const names = outside
      .slice(0, 5)
      .map(([name, address]) => `${name} (${hexAddress(address)})`)
      .join(', ')
    warnings.push(
      `${outside.length} label(s) fall outside the PRG address range ${hexAddress(first)}-${hexAddress(last)}: ${names}.`
    )
  }

  const byAddress = new Map<number, string[]>()
  for (const [name, address] of entries) {
    const names = byAddress.get(address)
    if (names) names.push(name)
    else byAddress.set(address, [name])
  }
  for (const [address, names] of byAddress) {
    if (names.length > 1) {
      warnings.push(`Multiple labels share address ${hexAddress(address)}: ${names.join(', ')}.`)
    }
  }
}

function describeBuild(
  projectDir: string,
  result: BuildResult,
  warnings: string[]
): LastBuildSummary {
  const labels = result.artifacts.labels ?? {}
  const labelEntries = Object.entries(labels)
  const described: LastBuildSummary = {
    ok: result.ok,
    labels: labelEntries.length
  }
  const build = result.artifacts.build
  if (build) {
    described.buildId = build.buildId
    described.prgSha256 = build.prgSha256
  }
  if (result.ok && labelEntries.length > 0) {
    const sortedLabels = labelEntries
      .map(([name, address]) => ({ name, address, addressHex: hexAddress(address) }))
      .sort(
        (left, right) =>
          left.address - right.address ||
          (left.name < right.name ? -1 : left.name > right.name ? 1 : 0)
      )
    described.labelList = sortedLabels.slice(0, MAX_LABEL_LIST_LENGTH)
    described.labelsTruncated = sortedLabels.length > MAX_LABEL_LIST_LENGTH
  }

  if (!result.artifacts.prg) {
    if (result.ok) warnings.push('The build succeeded but did not produce a PRG.')
    return described
  }

  const prg = projectRelativeOrUndefined(projectDir, result.artifacts.prg)
  if (prg === undefined) {
    warnings.push(`PRG "${result.artifacts.prg}" is outside the project.`)
    return described
  }
  described.prg = prg

  let bytes: Buffer
  try {
    bytes = readFileSync(result.artifacts.prg)
  } catch (error) {
    warnings.push(`Could not read PRG "${prg}": ${errorMessage(error)}`)
    return described
  }

  if (bytes.length < PRG_LOAD_ADDRESS_BYTES) {
    warnings.push(`PRG "${prg}" is too short to contain a load address.`)
    return described
  }

  const loadAddress = bytes.readUInt16LE(0)
  const size = bytes.length - PRG_LOAD_ADDRESS_BYTES
  described.loadAddress = loadAddress
  described.size = size
  if (result.ok && size > 0) {
    const endAddress = loadAddress + size - 1
    described.endAddress = endAddress
    described.prgRange = {
      start: loadAddress,
      end: endAddress,
      startHex: hexAddress(loadAddress),
      endHex: hexAddress(endAddress)
    }
  }

  if (size === 0) {
    warnings.push(`PRG "${prg}" contains no data after its load address.`)
  }
  if (size > MAX_PRG_PAYLOAD) {
    warnings.push(`PRG payload is ${size} bytes, larger than ${MAX_PRG_PAYLOAD} bytes.`)
  }
  if (loadAddress + size > ADDRESS_SPACE_END) {
    warnings.push(
      `PRG range ${hexAddress(loadAddress)}-${hexAddress(loadAddress + size - 1)} crosses $10000.`
    )
  }
  if (size > 0) checkLabels(labels, loadAddress, size, warnings)

  return described
}

/**
 * Analyse the open project using bounded file discovery and best-effort source
 * parsing. With `build: true` the injected build runs exactly once; otherwise
 * the supplied last build is described unchanged.
 */
export async function analyzeProject(
  input: AnalyzeProjectInput,
  deps: ProjectAnalyzeDeps
): Promise<ProjectAnalysis> {
  const projectDir = resolve(input.projectDir)
  const { config } = input
  const warnings: string[] = []
  const entryAbsolute = input.entryFile
    ? isAbsolute(input.entryFile)
      ? input.entryFile
      : resolve(projectDir, input.entryFile)
    : undefined

  const effectiveRunEntry = input.runEntry ?? config.runEntry
  let result: BuildResult | undefined
  if (input.build) {
    if (entryAbsolute) {
      result = await deps.build({
        projectDir,
        entryFile: entryAbsolute,
        machine: config.machine,
        toolchain: config.toolchain,
        ...(effectiveRunEntry !== undefined ? { runEntry: effectiveRunEntry } : {})
      })
    } else {
      warnings.push('Cannot build without an entry file.')
    }
  } else {
    result = deps.lastBuild
  }

  const files = await analyzeFiles(projectDir)
  warnings.push(...files.warnings)

  const includes: ProjectAnalysis['includes'] = []
  const seen = new Set<string>()
  for (const source of files.sourceFiles) {
    parseSourceFile(projectDir, source, includes, seen, warnings)
  }

  const entryFile = entryAbsolute
    ? projectRelativeOrUndefined(projectDir, entryAbsolute)
    : undefined
  if (entryAbsolute && entryFile === undefined) {
    warnings.push(`Entry file "${entryAbsolute}" is outside the project.`)
  }

  const analysis: ProjectAnalysis = {
    projectDir,
    machine: config.machine,
    sources: files.sources,
    assets: files.assets,
    totalBytes: files.totalBytes,
    includes,
    problems: result?.problems ?? [],
    warnings
  }
  if (entryFile !== undefined) analysis.entryFile = entryFile
  if (effectiveRunEntry !== undefined) analysis.runEntry = effectiveRunEntry
  if (config.toolchain) analysis.toolchain = config.toolchain
  if (result) {
    analysis.lastBuild = describeBuild(projectDir, result, warnings)
    if (result.resolvedEntry !== undefined) analysis.resolvedEntry = result.resolvedEntry
  }

  return analysis
}

/**
 * Summarise the open project without touching the emulator. Setting `build`
 * runs the existing build pipeline once, records its result and reports fresh
 * diagnostics even when that build fails.
 */
export function projectAnalyzeTool(): McpToolDef<AnalyzeArgs> {
  return {
    name: 'project_analyze',
    description:
      'Summarise the open project: machine, entry, toolchain, counts, bytes, includes, build PRG range and labels, problems and warnings. Set build to rebuild for fresh diagnostics.',
    parameters: {
      type: 'object',
      properties: {
        build: {
          type: 'boolean',
          default: false,
          description: 'Run the build pipeline before analysing (default false).'
        },
        runEntry: {
          type: 'object',
          description:
            'Optional run entry override: {"kind":"label","label":"name"} or {"kind":"address","address":2061}.'
        }
      },
      required: []
    },
    permission: 'read',
    parse: (args) => analyzeArgs.parse(args ?? {}),
    execute: async (args, ctx) => {
      const { projectDir, config } = ctx.session.context()

      const resolutionWarnings: string[] = []
      let entryFile: string | undefined
      try {
        entryFile = await ctx.session.resolveEntry()
      } catch (error) {
        if (!(error instanceof Error) || error.message !== NO_SOURCE_MESSAGE) throw error
        resolutionWarnings.push(error.message)
      }

      const deps: ProjectAnalyzeDeps = {
        build: async (request) => {
          const result = await buildProject(request, ctx.session.buildDeps())
          ctx.session.recordBuild(result)
          return result
        }
      }
      const lastBuild = ctx.session.lastBuild
      if (lastBuild) deps.lastBuild = lastBuild

      const analysis = await analyzeProject(
        {
          projectDir,
          config,
          build: args.build,
          ...(entryFile ? { entryFile } : {}),
          ...(args.runEntry !== undefined ? { runEntry: args.runEntry } : {})
        },
        deps
      )

      if (resolutionWarnings.length === 0) return analysis
      return { ...analysis, warnings: [...resolutionWarnings, ...analysis.warnings] }
    }
  }
}
