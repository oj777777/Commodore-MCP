// SPDX-License-Identifier: GPL-3.0-or-later
import { isAbsolute } from 'node:path'
import { z } from 'zod'
import { collectProjectFilesPage, type ProjectListRequest } from '../../core/main/project/files'
import { NO_PROJECT_MESSAGE } from '../session'
import type { McpToolDef } from './types'

const openArgs = z.object({
  path: z.string().min(1)
})
const WINDOWS_ABSOLUTE = /^[A-Za-z]:/

function isSafeRelativePosix(value: string): boolean {
  if (value.includes('\0') || value.includes('\\')) return false
  if (isAbsolute(value) || WINDOWS_ABSOLUTE.test(value)) return false
  return !value.split('/').some((part) => part === '..')
}

function hasPathContent(value: string): boolean {
  return value.split('/').some((part) => part.length > 0 && part !== '.')
}

const projectListArgs = z
  .object({
    limit: z.number().int().min(1).max(500).default(500),
    offset: z
      .number()
      .int()
      .min(0)
      .refine((value) => Number.isSafeInteger(value), {
        message: 'project_list offset must be a safe integer.'
      })
      .optional(),
    cursor: z
      .string()
      .min(1)
      .regex(/^[A-Za-z0-9_-]+$/, 'project_list cursor must be a valid base64url string.')
      .optional(),
    path: z
      .string()
      .refine(isSafeRelativePosix, {
        message:
          'project_list path must be a normalized project-relative POSIX directory prefix without NUL, absolute paths, ".." traversal or backslashes.'
      })
      .optional(),
    extensions: z
      .array(
        z
          .string()
          .min(1)
          .max(16)
          .regex(/^\.?[A-Za-z0-9]+$/)
      )
      .min(1)
      .max(16)
      .optional(),
    exclude: z
      .array(
        z
          .string()
          .min(1)
          .refine((value) => isSafeRelativePosix(value) && hasPathContent(value), {
            message:
              'project_list exclude entries must be project-relative POSIX names or prefixes without NUL, absolute paths, ".." traversal or backslashes.'
          })
      )
      .min(1)
      .max(32)
      .optional(),
    maxDepth: z.number().int().min(1).max(32).default(4)
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.offset !== undefined && value.cursor !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['cursor'],
        message: 'project_list accepts either offset or cursor, not both.'
      })
    }
  })

type OpenArgs = z.infer<typeof openArgs>
type ProjectListArgs = z.infer<typeof projectListArgs>

/** Project discovery and opening. */
export function projectTools(): McpToolDef[] {
  const openTool: McpToolDef<OpenArgs> = {
    name: 'project_open',
    description:
      'Open a Commodore MCP project directory containing commodore-studio.json. An emulator running the previous project is stopped first.',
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
      const resolvedEntry = ctx.session.lastBuild?.resolvedEntry
      return {
        ok: true,
        name: config.name,
        machine: config.machine,
        toolchain: config.toolchain,
        dir,
        ...(config.entryFile !== undefined ? { entryFile: config.entryFile } : {}),
        ...(config.runEntry !== undefined ? { runEntry: config.runEntry } : {}),
        ...(resolvedEntry !== undefined ? { resolvedEntry } : {})
      }
    }
  }

  const listTool: McpToolDef<ProjectListArgs> = {
    name: 'project_list',
    description:
      'List project files with deterministic pagination and optional path, extension, exclude and depth filters. Returns entries, pagination metadata, effective filters and warnings.',
    parameters: {
      type: 'object',
      properties: {
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 500,
          default: 500,
          description: 'Maximum entries per page (1-500, default 500).'
        },
        offset: {
          type: 'integer',
          minimum: 0,
          default: 0,
          description: 'Zero-based file offset; mutually exclusive with cursor (default 0).'
        },
        cursor: {
          type: 'string',
          description: 'Opaque base64url cursor from nextCursor; mutually exclusive with offset.'
        },
        path: {
          type: 'string',
          description: 'Project-relative POSIX directory prefix to list (default project root).'
        },
        extensions: {
          type: 'array',
          items: {
            type: 'string',
            minLength: 1,
            maxLength: 16,
            pattern: '^\\.?[A-Za-z0-9]+$'
          },
          minItems: 1,
          maxItems: 16,
          description: 'Extension allowlist (1-16 items, optional leading dot, case-insensitive).'
        },
        exclude: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          minItems: 1,
          maxItems: 32,
          description: 'Directory component names or project-relative prefixes to exclude (1-32).'
        },
        maxDepth: {
          type: 'integer',
          minimum: 1,
          maximum: 32,
          default: 4,
          description: 'Maximum directory depth below path (1-32, default 4).'
        }
      },
      required: [],
      additionalProperties: false
    },
    permission: 'read',
    parse: (args) => projectListArgs.parse(args ?? {}),
    execute: async (args, ctx) => {
      const { projectDir } = ctx.session.context()
      const request: ProjectListRequest = {
        limit: args.limit,
        maxDepth: args.maxDepth
      }
      if (args.offset !== undefined) request.offset = args.offset
      if (args.cursor !== undefined) request.cursor = args.cursor
      if (args.path !== undefined) request.path = args.path
      if (args.extensions !== undefined) request.extensions = args.extensions
      if (args.exclude !== undefined) request.exclude = args.exclude
      const page = await collectProjectFilesPage(projectDir, request)
      return {
        entries: page.entries,
        total: page.total,
        offset: page.effectiveOffset,
        limit: args.limit,
        returned: page.entries.length,
        hasMore: page.hasMore,
        truncated: page.hasMore,
        nextOffset: page.nextOffset,
        nextCursor: page.nextCursor,
        effective: page.effective,
        warnings: []
      }
    }
  }

  return [openTool, listTool] as McpToolDef[]
}
