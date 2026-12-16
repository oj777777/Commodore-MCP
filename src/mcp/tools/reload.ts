// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { readFileSync } from 'node:fs'
import { extname } from 'node:path'
import { z } from 'zod'
import { buildProject as buildProjectImpl, type BuildDeps } from '../../core/main/build/orchestrator'
import { hotReload } from '../../core/main/vice/hotReload'
import type { BuildRequest, BuildResult } from '../../core/shared/types'
import type { McpToolDef } from './types'

/** Pinned message when hot reload is called before `run`/`start`. */
export const NO_VICE_SESSION_MESSAGE = 'No VICE session is running. Call run first.'

const hotReloadArgs = z.object({
  entry: z.enum(['main', 'current']).default('main'),
  resume: z.boolean().default(false)
})

type HotReloadArgs = z.infer<typeof hotReloadArgs>

/** Injection seams so tool tests never spawn VICE or invoke 64tass. */
export interface HotReloadToolDeps {
  buildProject: (request: BuildRequest, deps: BuildDeps) => Promise<BuildResult>
  readPrg: (path: string) => Buffer
}

function isBasicEntry(entryFile: string): boolean {
  return extname(entryFile).toLowerCase() === '.bas'
}

/** Rebuild and inject the running assembly program without restarting VICE. */
export function hotReloadTool(
  overrides: Partial<HotReloadToolDeps> = {}
): McpToolDef<HotReloadArgs> {
  return {
    name: 'hot_reload',
    description:
      'Experimental: rebuild and inject the running assembly program in place without restarting the emulator.',
    parameters: {
      type: 'object',
      properties: {
        entry: {
          type: 'string',
          enum: ['main', 'current'],
          description: "Entry to use: 'main' for the main/first label (default) or 'current'."
        },
        resume: {
          type: 'boolean',
          description: 'Resume the CPU after the reload; the CPU stays stopped by default.'
        }
      },
      required: []
    },
    permission: 'emulator-write',
    parse: (args) => hotReloadArgs.parse(args),
    execute: async (args, ctx) => {
      const vice = ctx.session.vice
      if (vice.state === 'idle' || vice.state === 'error') {
        throw new Error(NO_VICE_SESSION_MESSAGE)
      }

      const entryFile = await ctx.session.resolveEntry()
      const { projectDir, config } = ctx.session.context()
      const request: BuildRequest = {
        projectDir,
        entryFile,
        machine: config.machine,
        toolchain: config.toolchain
      }
      const buildDeps = ctx.session.buildDeps()
      const build = overrides.buildProject ?? buildProjectImpl
      const readPrg = overrides.readPrg ?? ((path: string) => readFileSync(path))

      return hotReload(
        {
          session: vice,
          projectType: isBasicEntry(entryFile) ? 'basic' : 'asm',
          // A project may be configured for c64 but started on another
          // machine; validate against what VICE is actually running.
          machine: vice.lastOptions?.machine ?? config.machine,
          build: () => build(request, buildDeps),
          readPrg,
          recordBuild: (result) => ctx.session.recordBuild(result),
          ...(ctx.session.artifacts ? { artifactStore: ctx.session.artifacts } : {})
        },
        { entry: args.entry, resume: args.resume }
      )
    }
  }
}
