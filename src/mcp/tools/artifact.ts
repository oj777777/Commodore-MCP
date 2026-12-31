// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod'
import {
  ARTIFACT_KINDS,
  ARTIFACT_PRUNE_PERMISSION_MESSAGE,
  MAX_ARTIFACT_LIST_LIMIT,
  MAX_ARTIFACT_PRUNE_AGE_DAYS,
  MAX_ARTIFACT_PRUNE_BYTES,
  MAX_ARTIFACT_PRUNE_FILES,
  executeArtifactRequest,
  parseArtifactRequest,
  type ArtifactRequest,
  type ArtifactToolDeps
} from '../../core/main/vice/artifactTool'
import type { ArtifactKind } from '../../core/main/vice/artifactTool'
import type { McpSession } from '../session'
import type { McpToolDef } from './types'

const artifactKindSchema = z.enum(ARTIFACT_KINDS as unknown as [ArtifactKind, ...ArtifactKind[]])

const artifactArgsSchema = z
  .object({
    action: z.enum(['list', 'inspect', 'prune']).default('list'),
    kind: z
      .union([artifactKindSchema, z.array(artifactKindSchema).min(1).max(ARTIFACT_KINDS.length)])
      .optional(),
    prefix: z.string().min(1).max(1024).optional(),
    extension: z
      .string()
      .regex(
        /^\.[a-z0-9]{1,15}$/,
        'Artifact extension must be a lowercase dot-prefixed extension matching ^\\.[a-z0-9]{1,15}$ (for example ".png").'
      )
      .optional(),
    sort: z.enum(['newest', 'oldest', 'largest', 'ref']).optional(),
    limit: z.number().int().min(1).max(MAX_ARTIFACT_LIST_LIMIT).optional(),
    offset: z.number().int().min(0).optional(),
    cursor: z.string().min(1).max(4096).optional(),
    ref: z.string().min(1).max(4096).optional(),
    hash: z.boolean().optional(),
    maxAgeDays: z.number().int().min(1).max(MAX_ARTIFACT_PRUNE_AGE_DAYS).optional(),
    maxFiles: z.number().int().min(1).max(MAX_ARTIFACT_PRUNE_FILES).optional(),
    maxBytes: z.number().int().min(1).max(MAX_ARTIFACT_PRUNE_BYTES).optional(),
    apply: z.boolean().optional()
  })
  .strict()
  .superRefine((value, ctx) => {
    try {
      parseArtifactRequest(value)
    } catch (error) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [],
        message: error instanceof Error ? error.message : String(error)
      })
    }
  })

export type ArtifactArgs = ArtifactRequest

function currentBuildId(session: McpSession): string | null {
  const vice = session.vice as unknown as { runningBuild?: { buildId?: string } } | undefined
  if (vice?.runningBuild?.buildId !== undefined) return vice.runningBuild.buildId
  const last = session.lastBuild
  if (last?.ok === true) return last.artifacts.build?.buildId ?? null
  return null
}

function toolDeps(overrides: Partial<ArtifactToolDeps>, session: McpSession): ArtifactToolDeps {
  const derivedBuildId =
    overrides.currentBuildId !== undefined ? overrides.currentBuildId : currentBuildId(session)
  return {
    ...overrides,
    ...(derivedBuildId !== undefined ? { currentBuildId: derivedBuildId } : {})
  }
}

export function artifactTool(overrides: Partial<ArtifactToolDeps> = {}): McpToolDef<ArtifactArgs> {
  return {
    name: 'artifact',
    description:
      'List, inspect or prune cached artifacts with confinement, filters, pagination, hash/manifest summaries and pin protection.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'inspect', 'prune'],
          default: 'list',
          description:
            'Action: list artifacts (default), inspect one artifact, or prune allowed kinds.'
        },
        kind: {
          anyOf: [
            { type: 'string', enum: [...ARTIFACT_KINDS] },
            {
              type: 'array',
              minItems: 1,
              maxItems: ARTIFACT_KINDS.length,
              uniqueItems: true,
              items: { type: 'string', enum: [...ARTIFACT_KINDS] }
            }
          ],
          description:
            'List kind filter, or prune kinds (frames/diffs/audio/reports only; default frames+diffs).'
        },
        prefix: {
          type: 'string',
          minLength: 1,
          maxLength: 1024,
          description: 'List-only normalized artifact-root-relative POSIX path prefix.'
        },
        extension: {
          type: 'string',
          minLength: 2,
          maxLength: 16,
          pattern: '^\\.[a-z0-9]{1,15}$',
          description: 'List-only lowercase dot-prefixed extension filter (for example ".png").'
        },
        sort: {
          type: 'string',
          enum: ['newest', 'oldest', 'largest', 'ref'],
          default: 'newest',
          description: 'List sort order; ties break by ref ascending.'
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_ARTIFACT_LIST_LIMIT,
          default: 100,
          description: 'List page size, 1-500 (default 100).'
        },
        offset: {
          type: 'integer',
          minimum: 0,
          default: 0,
          description: 'List-only start offset; mutually exclusive with cursor.'
        },
        cursor: {
          type: 'string',
          minLength: 1,
          maxLength: 4096,
          description: 'List-only opaque base64url pagination cursor bound to sort and filters.'
        },
        ref: {
          type: 'string',
          minLength: 1,
          maxLength: 4096,
          description: 'Inspect-only artifact-root-relative POSIX path <kind>/<subpath>.'
        },
        hash: {
          type: 'boolean',
          default: false,
          description:
            'Inspect-only: compute SHA-256 when the regular file is at most 100,000,000 bytes.'
        },
        maxAgeDays: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_ARTIFACT_PRUNE_AGE_DAYS,
          description:
            'Prune-only age limit in days (1-3650); at most one prune limit may be supplied.'
        },
        maxFiles: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_ARTIFACT_PRUNE_FILES,
          description: 'Prune-only keep-newest file/bundle count (1-1000000).'
        },
        maxBytes: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_ARTIFACT_PRUNE_BYTES,
          description: 'Prune-only keep-newest byte cap (1-10000000000000).'
        },
        apply: {
          type: 'boolean',
          default: false,
          description: 'Prune-only: apply deletions (requires write permission); false is dry-run.'
        }
      },
      additionalProperties: false,
      $comment:
        'Runtime validation rejects unknown fields and action-specific mismatches: list allows kind/prefix/extension/sort/limit/offset/cursor; inspect requires ref and allows hash; prune allows kind/maxAgeDays/maxFiles/maxBytes/apply (protected kinds and audio without an explicit limit are rejected).'
    },
    permission: 'read',
    parse: (args) => {
      const parsed = artifactArgsSchema.parse(args)
      return parseArtifactRequest(parsed)
    },
    execute: async (args, ctx) => {
      if (args.action === 'prune' && args.apply && !ctx.session.allows('write')) {
        throw new Error(ARTIFACT_PRUNE_PERMISSION_MESSAGE)
      }
      return executeArtifactRequest(ctx.session.artifacts, args, toolDeps(overrides, ctx.session))
    }
  }
}
