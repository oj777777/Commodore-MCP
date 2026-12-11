// SPDX-License-Identifier: GPL-3.0-or-later
import { basename } from 'node:path'
import { z } from 'zod'
import { collectProjectFiles } from '../../core/main/project/files'
import { NO_PROJECT_MESSAGE } from '../session'
import type { McpToolDef } from './types'

const openArgs = z.object({
  path: z.string().min(1)
})
/** No-argument tools accept both an omitted `arguments` object and `{}`. */
const noArgs = z.object({}).optional()

type OpenArgs = z.infer<typeof openArgs>
type NoArgs = z.infer<typeof noArgs>

/** Project discovery and opening. */
export function projectTools(): McpToolDef[] {
  const openTool: McpToolDef<OpenArgs> = {
    name: 'project_open',
    description:
      'Open a Commodore Studio project directory containing commodore-studio.json. An emulator running the previous project is stopped first.',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Absolute or working-directory-relative path to the project directory.'
        }
      },
      required: ['path']
    },
    permission: 'read',
    parse: (args) => openArgs.parse(args),
    execute: async (args, ctx) => {
      const config = await ctx.session.openProject(args.path)
      const dir = ctx.session.projectDir
      if (!dir) throw new Error(NO_PROJECT_MESSAGE)
      return {
        ok: true,
        name: config.name,
        machine: config.machine,
        toolchain: config.toolchain,
        dir
      }
    }
  }

  const listTool: McpToolDef<NoArgs> = {
    name: 'project_list',
    description:
      'List the files in the open project (files only, no directories). Paths are relative to the project root and the walk is bounded to 500 files at four levels deep, skipping dependency and output directories.',
    parameters: {
      type: 'object',
      properties: {},
      required: []
    },
    permission: 'read',
    parse: (args) => noArgs.parse(args),
    execute: async (_args, ctx) => {
      const { projectDir } = ctx.session.context()
      const files = await collectProjectFiles(projectDir)
      return {
        entries: files.map((path) => ({ name: basename(path), path, isDir: false }))
      }
    }
  }

  return [openTool, listTool] as McpToolDef[]
}
