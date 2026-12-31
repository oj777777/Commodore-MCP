// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod'
import { buildProject } from '../../core/main/build/orchestrator'
import { toProjectRelative } from '../../core/main/project/files'
import type { BuildIdentity, Problem, ResolvedEntry } from '../../core/shared/types'
import type { McpToolDef } from './types'

const noArgs = z.object({}).optional()

type NoArgs = z.infer<typeof noArgs>

/** Shape returned by the MCP `build` tool (one JSON block for the client). */
export interface BuildToolResult {
  ok: boolean
  problems: Problem[]
  /** Project-relative path to the assembled PRG, when one was produced. */
  prg?: string
  /** Immutable build identity written to the `builds/` artifact store. */
  build?: BuildIdentity
  /** Additive non-hashed entry resolution metadata for the build. */
  resolvedEntry?: ResolvedEntry
}

/**
 * Build the open project. A failed compile is a normal `ok: false` result with
 * diagnostics; only an unexpected orchestration failure throws.
 */
export function buildTools(): McpToolDef[] {
  const buildTool: McpToolDef<NoArgs> = {
    name: 'build',
    description:
      'Assemble or tokenize the open project without starting the emulator. Returns compiler diagnostics and, on success, the project-relative path to the built PRG.',
    parameters: {
      type: 'object',
      properties: {},
      required: []
    },
    permission: 'read',
    parse: (args) => noArgs.parse(args),
    execute: async (_args, ctx) => {
      const { projectDir, config } = ctx.session.context()
      const entryFile = await ctx.session.resolveEntry()
      const result = await buildProject(
        {
          projectDir,
          entryFile,
          machine: config.machine,
          toolchain: config.toolchain,
          ...(config.runEntry !== undefined ? { runEntry: config.runEntry } : {})
        },
        ctx.session.buildDeps()
      )

      // recordBuild ignores failed builds, preserving the previous good build
      // and symbol index for later lookups.
      ctx.session.recordBuild(result)

      const output: BuildToolResult = { ok: result.ok, problems: result.problems }
      if (result.artifacts.prg) {
        output.prg = toProjectRelative(projectDir, result.artifacts.prg)
      }
      if (result.artifacts.build) output.build = result.artifacts.build
      if (result.resolvedEntry) output.resolvedEntry = result.resolvedEntry
      return output
    }
  }

  return [buildTool] as McpToolDef[]
}
