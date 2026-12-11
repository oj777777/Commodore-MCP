// SPDX-License-Identifier: GPL-3.0-or-later
import { existsSync } from 'node:fs'
import { readFile as readFileNode, realpath } from 'node:fs/promises'
import { dirname, relative, resolve } from 'node:path'
import { z } from 'zod'
import { resolveInsideProject, writeFile } from '../../core/main/fs'
import { toProjectRelative } from '../../core/main/project/files'
import type { McpToolDef } from './types'

/** Mirrors the server-wide cap for a single file or resource read. */
export const MAX_FILE_BYTES = 1_048_576
export const BINARY_FILE_MESSAGE = 'This file is not text. Use a binary-aware tool.'
export const FILE_TOO_LARGE_MESSAGE = 'This file is larger than 1 MiB. Use a smaller file.'
export const GIT_WRITE_MESSAGE = 'Refusing to write inside .git.'

const readArgs = z.object({
  path: z.string().min(1)
})
const writeArgs = z.object({
  path: z.string().min(1),
  content: z.string()
})

type ReadArgs = z.infer<typeof readArgs>
type WriteArgs = z.infer<typeof writeArgs>

/** `.git` is match on any platform; Windows and macOS compare case-insensitively. */
function hasGitSegment(path: string): boolean {
  return path.split(/[\\/]/).some((segment) => segment.toLowerCase() === '.git')
}

/**
 * A lexical `.git` check is not enough: `resolveInsideProject` accepts a
 * symlinked parent whose real target stays inside the project, so an alias like
 * `gitlink -> .git` would otherwise let a write reach the repository metadata.
 * Resolve the target's nearest existing ancestor and inspect its real segments.
 */
async function assertWritablePath(projectDir: string, target: string): Promise<string> {
  const path = toProjectRelative(projectDir, target)
  if (hasGitSegment(path)) throw new Error(GIT_WRITE_MESSAGE)

  const realProject = await realpath(projectDir)
  let ancestor = dirname(target)
  while (!existsSync(ancestor)) {
    const parent = dirname(ancestor)
    if (parent === ancestor) break
    ancestor = parent
  }

  const realAncestor = await realpath(ancestor)
  const realRelative = relative(realProject, realAncestor)
  if (realRelative !== '' && !realRelative.startsWith('..') && hasGitSegment(realRelative)) {
    throw new Error(GIT_WRITE_MESSAGE)
  }

  return path
}

/** Project-confined text file access. */
export function fileTools(): McpToolDef[] {
  const readTool: McpToolDef<ReadArgs> = {
    name: 'file_read',
    description:
      'Read a UTF-8 text file from the open project. Files containing NUL bytes, invalid UTF-8, or more than 1 MiB are refused; use a binary-aware tool for those.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Project-relative file path.' }
      },
      required: ['path']
    },
    permission: 'read',
    parse: (args) => readArgs.parse(args),
    execute: async (args, ctx) => {
      const { projectDir } = ctx.session.context()
      const target = await resolveInsideProject(resolve(projectDir, args.path), projectDir)
      const bytes = await readFileNode(target)

      // Size first: a huge binary should not be decoded just to reject it.
      if (bytes.length > MAX_FILE_BYTES) throw new Error(FILE_TOO_LARGE_MESSAGE)
      if (bytes.includes(0)) throw new Error(BINARY_FILE_MESSAGE)

      let content: string
      try {
        content = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      } catch {
        // Invalid UTF-8 is binary data, not text with replacement characters.
        throw new Error(BINARY_FILE_MESSAGE)
      }

      return { path: toProjectRelative(projectDir, target), content }
    }
  }

  const writeTool: McpToolDef<WriteArgs> = {
    name: 'file_write',
    description:
      'Create or overwrite a UTF-8 text file in the open project. Missing parent directories are created. The path must stay inside the project and may not contain a .git segment.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Project-relative file path.' },
        content: { type: 'string', description: 'Full file content to write.' }
      },
      required: ['path', 'content']
    },
    permission: 'write',
    parse: (args) => writeArgs.parse(args),
    execute: async (args, ctx) => {
      const { projectDir } = ctx.session.context()
      const target = resolve(projectDir, args.path)
      const path = await assertWritablePath(projectDir, target)
      await writeFile(target, projectDir, args.content)
      return { ok: true, path, bytes: Buffer.byteLength(args.content, 'utf8') }
    }
  }

  return [readTool, writeTool] as McpToolDef[]
}
