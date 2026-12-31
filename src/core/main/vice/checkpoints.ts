// SPDX-License-Identifier: GPL-3.0-or-later
import type { CheckpointOptions, ViceRegisterMap } from './client'

/** Every core subsystem that may own a hidden internal checkpoint. */
export type InternalCheckpointOwner =
  | 'entry'
  | 'frame'
  | 'wait'
  | 'run_until'
  | 'profile'
  | 'raster'
  | 'audio'
  | 'pal'
  | 'performance'
  | 'sprite'
  | 'sid'
  | 'replay'
  | 'gameplay'

export const INTERNAL_CHECKPOINT_OWNERS: readonly InternalCheckpointOwner[] = Object.freeze([
  'entry',
  'frame',
  'wait',
  'run_until',
  'profile',
  'raster',
  'audio',
  'pal',
  'performance',
  'sprite',
  'sid',
  'replay',
  'gameplay'
])

const OWNER_SET: ReadonlySet<string> = new Set(INTERNAL_CHECKPOINT_OWNERS)

/** True when a runtime value is one of the registered internal owners. */
export function isInternalCheckpointOwner(value: unknown): value is InternalCheckpointOwner {
  return typeof value === 'string' && OWNER_SET.has(value)
}

export interface InternalCheckpointRecord {
  id: number
  owner: InternalCheckpointOwner
  options: CheckpointOptions
  rearmable: boolean
  meta: Record<string, unknown>
  /** Condition expression attached through session.setCondition, preserved on re-arm. */
  condition?: string
}

function isValidCheckpointId(id: number): boolean {
  return Number.isInteger(id) && id >= 0 && id <= 0xffffffff
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function assertOwner(owner: unknown): asserts owner is InternalCheckpointOwner {
  if (!isInternalCheckpointOwner(owner)) {
    throw new Error(
      `Internal checkpoint owner "${String(owner)}" is not valid; use one of ` +
        `${INTERNAL_CHECKPOINT_OWNERS.join(', ')}.`
    )
  }
}

/**
 * Hidden checkpoints owned by core subsystems. Records never appear in the
 * user breakpoint/watchpoint lists and can only be deleted by their owner.
 */
export class InternalCheckpointRegistry {
  private readonly records = new Map<number, InternalCheckpointRecord>()

  register(record: InternalCheckpointRecord): void {
    if (!isPlainRecord(record)) {
      throw new Error('Internal checkpoint record must be an object.')
    }
    if (!isValidCheckpointId(record.id)) {
      throw new Error(
        `Internal checkpoint id must be an integer between 0 and 4294967295; received ${String(record.id)}.`
      )
    }
    if (!isInternalCheckpointOwner(record.owner)) {
      throw new Error(
        `Internal checkpoint owner "${String(record.owner)}" is not valid; use one of ` +
          `${INTERNAL_CHECKPOINT_OWNERS.join(', ')}.`
      )
    }
    if (!isPlainRecord(record.options)) {
      throw new Error('Internal checkpoint options must be a checkpoint options object.')
    }
    if (typeof record.rearmable !== 'boolean') {
      throw new Error('Internal checkpoint rearmable must be a boolean.')
    }
    if (!isPlainRecord(record.meta)) {
      throw new Error('Internal checkpoint meta must be a plain object.')
    }
    if (this.records.has(record.id)) {
      throw new Error(`Internal checkpoint ${record.id} is already registered.`)
    }
    this.records.set(record.id, {
      id: record.id,
      owner: record.owner,
      options: { ...record.options },
      rearmable: record.rearmable,
      meta: { ...record.meta },
      ...(record.condition !== undefined ? { condition: record.condition } : {})
    })
  }

  /** Record the latest condition expression attached to an internal checkpoint. */
  setCondition(id: number, expression: string): boolean {
    const record = this.records.get(id)
    if (!record) return false
    this.records.set(id, { ...record, condition: expression })
    return true
  }

  has(id: number): boolean {
    return this.records.has(id)
  }

  get(id: number): InternalCheckpointRecord | undefined {
    return this.records.get(id)
  }

  list(owner?: InternalCheckpointOwner): InternalCheckpointRecord[] {
    if (owner !== undefined) assertOwner(owner)
    const records = [...this.records.values()]
    return owner === undefined ? records : records.filter((record) => record.owner === owner)
  }

  remove(id: number): boolean {
    return this.records.delete(id)
  }

  clear(): void {
    this.records.clear()
  }
}

/** Minimal client surface for internal checkpoints created on a raw client. */
export interface InternalCheckpointClient {
  setCheckpoint(options: CheckpointOptions): Promise<number>
  deleteCheckpoint(checkpoint: number): Promise<void>
}

/**
 * Create a VICE checkpoint and record it in an internal registry. Validates
 * the owner before touching VICE; if registry registration fails the created
 * VICE checkpoint is deleted best-effort.
 */
export async function createClientInternalCheckpoint(
  client: InternalCheckpointClient,
  registry: InternalCheckpointRegistry,
  owner: InternalCheckpointOwner,
  options: CheckpointOptions,
  options2: { rearmable?: boolean; meta?: Record<string, unknown> } = {}
): Promise<number> {
  assertOwner(owner)
  const id = await client.setCheckpoint(options)
  try {
    registry.register({
      id,
      owner,
      options,
      rearmable: options2.rearmable === true,
      meta: options2.meta ?? {}
    })
  } catch (error) {
    await client.deleteCheckpoint(id).catch(() => undefined)
    throw error
  }
  return id
}

/**
 * Delete an internal checkpoint only when the registry confirms the caller
 * owns it. Cross-owner and unknown deletions reject before any VICE call.
 */
export async function deleteClientInternalCheckpoint(
  client: InternalCheckpointClient,
  registry: InternalCheckpointRegistry,
  checkpoint: number,
  owner: InternalCheckpointOwner
): Promise<void> {
  assertOwner(owner)
  const record = registry.get(checkpoint)
  if (!record) {
    throw new Error(
      `Internal checkpoint ${checkpoint} is not registered for owner "${owner}"; no VICE checkpoint was deleted.`
    )
  }
  if (record.owner !== owner) {
    throw new Error(
      `Internal checkpoint ${checkpoint} belongs to owner "${record.owner}" and cannot be deleted by "${owner}"; only the owning tool may delete it.`
    )
  }
  await client.deleteCheckpoint(checkpoint)
  registry.remove(checkpoint)
}

/**
 * Structural host accepted by the core subsystems. Real sessions implement
 * the internal methods; the legacy methods remain accepted only so injected
 * test doubles and older structural adapters keep working.
 */
export interface InternalCheckpointHost {
  createInternalCheckpoint?(
    owner: InternalCheckpointOwner,
    options: CheckpointOptions,
    options2?: { rearmable?: boolean; meta?: Record<string, unknown> }
  ): Promise<number>
  deleteInternalCheckpoint?(checkpoint: number, owner: InternalCheckpointOwner): Promise<void>
  setCheckpoint?(options: CheckpointOptions): Promise<number>
  removeBreakpoint?(checkpoint: number): Promise<void>
}

/** Create an owned internal checkpoint on a session or structural fake. */
export async function createOwnedCheckpoint(
  host: InternalCheckpointHost,
  owner: InternalCheckpointOwner,
  options: CheckpointOptions,
  options2?: { rearmable?: boolean; meta?: Record<string, unknown> }
): Promise<number> {
  assertOwner(owner)
  if (typeof host.createInternalCheckpoint === 'function') {
    return host.createInternalCheckpoint(owner, options, options2)
  }
  if (typeof host.setCheckpoint === 'function') {
    return host.setCheckpoint(options)
  }
  throw new Error(
    `The session does not support creating internal checkpoints for owner "${owner}".`
  )
}

/** Delete an owned internal checkpoint on a session or structural fake. */
export async function deleteOwnedCheckpoint(
  host: InternalCheckpointHost,
  owner: InternalCheckpointOwner,
  checkpoint: number
): Promise<void> {
  assertOwner(owner)
  if (typeof host.deleteInternalCheckpoint === 'function') {
    return host.deleteInternalCheckpoint(checkpoint, owner)
  }
  if (typeof host.removeBreakpoint === 'function') {
    return host.removeBreakpoint(checkpoint)
  }
  throw new Error(
    `The session does not support deleting internal checkpoints for owner "${owner}".`
  )
}

/** Structural entry-barrier surface used by isolated tools. */
export interface EntryBarrierHost extends InternalCheckpointHost {
  readonly checkpoint?: number
  runToEntry?(timeoutMs?: number): Promise<{ pc: number; registers: ViceRegisterMap }>
}

/** True when the host implements the shared entry barrier API. */
export function supportsRunToEntry(host: EntryBarrierHost): host is EntryBarrierHost & {
  runToEntry(timeoutMs?: number): Promise<{ pc: number; registers: ViceRegisterMap }>
} {
  return typeof host.runToEntry === 'function'
}
