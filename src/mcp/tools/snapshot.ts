// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod'
import type { McpToolDef } from './types'

const snapshotSaveArgs = z.object({
  name: z.string().min(1).max(115).optional(),
  path: z.string().min(1).optional(),
  base: z.string().min(1).max(115).optional()
})

type SnapshotSaveArgs = z.infer<typeof snapshotSaveArgs>

const snapshotLoadArgs = z.object({
  name: z.string().min(1).max(115).optional(),
  path: z.string().min(1).optional(),
  force: z.boolean().default(false)
})

type SnapshotLoadArgs = z.infer<typeof snapshotLoadArgs>

/**
 * Save the current machine state to the artifact cache and optionally export it
 * into the project as a `.vsf` plus sidecar manifest. A running machine resumes
 * afterwards; a stopped machine stays stopped.
 */
export function snapshotSaveTool(): McpToolDef<SnapshotSaveArgs> {
  return {
    name: 'snapshot_save',
    description:
      'Save the current VICE machine state to the artifact cache as a .vsf with a hashed JSON manifest, optionally exporting a copy into the project, and leave a running machine running.',
    parameters: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description:
            'Snapshot base name, at most 115 characters; a trailing .vsf or .json is stripped. Generated when omitted.'
        },
        path: {
          type: 'string',
          description:
            'Optional project .vsf export path. An extensionless path gets .vsf; ' +
            '.json and other extensions are rejected. Requires write permission.'
        },
        base: {
          type: 'string',
          description: 'Optional base name recorded in the snapshot manifest.'
        }
      },
      required: []
    },
    permission: 'emulator-control',
    parse: (args) => snapshotSaveArgs.parse(args),
    execute: async (args, ctx) =>
      ctx.session.withResume(() =>
        ctx.session.control.saveSnapshot({
          ...args,
          ...(ctx.session.symbols ? { labels: ctx.session.symbols.size } : {})
        })
      )
  }
}

/**
 * Restore a saved snapshot by cache name or readable path after verifying its
 * manifest. The CPU is left stopped; checkpoints are re-armed where possible.
 */
export function snapshotLoadTool(): McpToolDef<SnapshotLoadArgs> {
  return {
    name: 'snapshot_load',
    description:
      'Restore a saved .vsf snapshot by cache name or path, verifying its hash, machine context and build identity (legacy snapshots warn). CPU stays stopped.',
    parameters: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description:
            'Snapshot base name, at most 115 characters; a trailing .vsf or .json is stripped.'
        },
        path: {
          type: 'string',
          description:
            'Snapshot path inside the artifact cache or project directory. ' +
            'Provide either name or path, not both.'
        },
        force: {
          type: 'boolean',
          description:
            'Restore despite a machine, video standard, model or build mismatch (default false). ' +
            'Hash and size verification are never bypassed.'
        }
      },
      required: []
    },
    permission: 'emulator-write',
    parse: (args) => snapshotLoadArgs.parse(args),
    execute: async (args, ctx) => ctx.session.control.loadSnapshot(args)
  }
}
