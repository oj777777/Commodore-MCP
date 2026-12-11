// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * One exclusive lock for the whole test run, shared across Vitest workers.
 *
 * Real VICE (x64sc) is heavy: several E2E/integration files each boot an
 * emulator, and the default parallel file pool has them compete for the same
 * X server and CPU. That contention — not product logic — is what made the
 * border polls flaky. Every real-emulator flow wraps its work in
 * `withViceLock`, so every x64sc runs while its flow holds the lock and at
 * most one is alive per machine.
 *
 * The lock is a directory (atomic `mkdir`) with an owner file. A lock whose
 * owner process is gone can be reclaimed, but reclamation is itself
 * serialised behind a second atomic mutex (`<lock>.reclaim`) and always
 * re-reads the owner before removing anything. A live owner PID is never
 * stolen, no matter how old the lock's timestamp is. Re-entrant calls from the
 * same process are free, so a capability probe can be wrapped in the same
 * flow that later spawns VICE.
 */

const DEFAULT_TIMEOUT_MS = 180_000
const ORPHAN_GRACE_MS = 5_000
const POLL_MIN_MS = 20
const POLL_MAX_MS = 150

interface LockOwner {
  readonly pid: number
  readonly token: string
}

/** What the lock looked like when an acquire attempt decided it was stale. */
export type LockSnapshot =
  | { readonly kind: 'owner'; readonly owner: LockOwner }
  | { readonly kind: 'orphan'; readonly mtimeMs: number }

interface HeldLock {
  readonly dir: string
  readonly token: string
  depth: number
}

let held: HeldLock | undefined

function lockDir(): string {
  const configured = process.env.COMMODORE_STUDIO_VICE_LOCK
  if (configured) return configured
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'user'
  return join(tmpdir(), `commodore-studio-vice-${uid}.lock`)
}

function reclaimDirFor(dir: string): string {
  return `${dir}.reclaim`
}

function ownerPath(dir: string): string {
  return join(dir, 'owner.json')
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM means the process exists but belongs to another user.
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

/**
 * Read the lock owner. `owner.json` is the current format; the legacy
 * `<pid>\n<token>` file is still understood so a lock left behind by an older
 * build can be identified (and reclaimed safely).
 */
function readOwner(dir: string): LockOwner | undefined {
  try {
    const raw = readFileSync(ownerPath(dir), 'utf8')
    const parsed = JSON.parse(raw) as { pid?: unknown; token?: unknown }
    if (
      typeof parsed.pid !== 'number' ||
      !Number.isInteger(parsed.pid) ||
      typeof parsed.token !== 'string' ||
      parsed.token.length === 0
    ) {
      return undefined
    }
    return { pid: parsed.pid, token: parsed.token }
  } catch {
    // Fall back to the pre-owner.json format.
  }

  try {
    const [pidLine, token] = readFileSync(join(dir, 'owner'), 'utf8').split('\n')
    const pid = Number(pidLine)
    if (!Number.isInteger(pid) || !token) return undefined
    return { pid, token }
  } catch {
    return undefined
  }
}

function writeOwner(dir: string, owner: LockOwner): void {
  writeFileSync(ownerPath(dir), `${JSON.stringify(owner)}\n`)
}

function snapshotLock(dir: string): LockSnapshot | undefined {
  const owner = readOwner(dir)
  if (owner) return { kind: 'owner', owner }
  try {
    return { kind: 'orphan', mtimeMs: statSync(dir).mtimeMs }
  } catch {
    // Vanished between the failed mkdir and this check.
    return undefined
  }
}

function sameSnapshot(expected: LockSnapshot, current: LockSnapshot): boolean {
  if (expected.kind === 'owner' && current.kind === 'owner') {
    return expected.owner.pid === current.owner.pid && expected.owner.token === current.owner.token
  }
  if (expected.kind === 'orphan' && current.kind === 'orphan') {
    return expected.mtimeMs === current.mtimeMs
  }
  return false
}

/**
 * A lock is reclaimable only when its owner is provably dead. A live PID is
 * never stolen — not even when the owner file is very old — because PID reuse
 * would otherwise let one worker delete another worker's lock.
 */
function isReclaimable(snapshot: LockSnapshot): boolean {
  if (snapshot.kind === 'owner') {
    if (snapshot.owner.pid === process.pid) return false
    return !isProcessAlive(snapshot.owner.pid)
  }
  // A directory with no owner is either a creator between mkdir and the
  // owner write, or debris from a crash in that same window.
  return Date.now() - snapshot.mtimeMs > ORPHAN_GRACE_MS
}

/** Atomically create `dir` and write its owner; never leave an anonymous lock. */
function tryCreate(dir: string, token: string): boolean {
  try {
    mkdirSync(dir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw error
  }

  try {
    writeOwner(dir, { pid: process.pid, token })
  } catch (error) {
    // Never leave a lock we cannot identify ourselves in.
    rmSync(dir, { recursive: true, force: true })
    throw error
  }
  return true
}

function releaseOwnedDir(dir: string, token: string): void {
  const current = readOwner(dir)
  if (current?.token !== token) return
  rmSync(dir, { recursive: true, force: true })
}

/**
 * Acquire the reclaim mutex. It is only ever held for a few file-system
 * operations and is token-checked on release. A live holder is never stolen;
 * if a reclaimer crashes the acquire timeout reports the directory so an
 * operator can remove it, exactly as for a stale lock.
 */
async function acquireReclaimMutex(dir: string, token: string, deadline: number): Promise<boolean> {
  let attempt = 0
  for (;;) {
    if (tryCreate(dir, token)) return true
    if (Date.now() >= deadline) return false
    const wait = Math.min(POLL_MAX_MS, POLL_MIN_MS + attempt * 10)
    attempt += 1
    await delay(wait)
  }
}

/**
 * Remove `dir` only after re-checking, under the reclaim mutex, that it is
 * still the exact stale lock we snapshotted and that its owner is still dead.
 * If another worker already reclaimed and recreated the lock we abort.
 */
async function reclaimStaleLock(
  dir: string,
  snapshot: LockSnapshot,
  deadline: number
): Promise<boolean> {
  const token = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2)}`
  const mutex = reclaimDirFor(dir)
  if (!(await acquireReclaimMutex(mutex, token, deadline))) return false

  try {
    const current = snapshotLock(dir)
    // Gone already: let the caller race for a fresh mkdir.
    if (!current) return true
    if (!sameSnapshot(snapshot, current)) return false
    if (!isReclaimable(current)) return false
    rmSync(dir, { recursive: true, force: true })
    return true
  } finally {
    releaseOwnedDir(mutex, token)
  }
}

function timeoutError(label: string, timeoutMs: number, dir: string): Error {
  const owner = readOwner(dir)
  const reclaim = readOwner(reclaimDirFor(dir))
  let message =
    `Timed out after ${timeoutMs} ms waiting for the VICE lock (${label}); ` +
    `owner pid ${owner?.pid ?? 'unknown'}; remove ${dir} if it is stale.`
  if (reclaim) {
    message +=
      ` The reclaim mutex ${reclaimDirFor(dir)} is held by pid ${reclaim.pid}; ` +
      'remove it too if that process is gone.'
  }
  return new Error(message)
}

export interface ViceLock {
  release(): void
}

function nestedRelease(lock: HeldLock): ViceLock {
  let released = false
  return {
    release: () => {
      if (released) return
      released = true
      if (held !== lock) return
      lock.depth -= 1
      if (lock.depth > 0) return
      held = undefined
      releaseOwnedDir(lock.dir, lock.token)
    }
  }
}

/**
 * Acquire the cross-worker VICE lock. Waits up to `timeoutMs`, reclaiming locks
 * left behind by crashed workers. A live owner is never reclaimed. Nested
 * acquisitions in the same process increment a depth counter and release when
 * the outermost call finishes.
 */
export async function acquireViceLock(
  label = 'VICE flow',
  timeoutMs = DEFAULT_TIMEOUT_MS
): Promise<ViceLock> {
  if (held) {
    held.depth += 1
    return nestedRelease(held)
  }

  const dir = lockDir()
  const token = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2)}`
  const deadline = Date.now() + timeoutMs
  let attempt = 0

  for (;;) {
    if (tryCreate(dir, token)) break

    const snapshot = snapshotLock(dir)
    if (snapshot && isReclaimable(snapshot)) {
      if (await reclaimStaleLock(dir, snapshot, deadline)) continue
    }

    if (Date.now() >= deadline) {
      throw timeoutError(label, timeoutMs, dir)
    }

    const wait = Math.min(POLL_MAX_MS, POLL_MIN_MS + attempt * 10)
    attempt += 1
    await delay(wait)
  }

  const lock: HeldLock = { dir, token, depth: 1 }
  held = lock
  return nestedRelease(lock)
}

/**
 * Run `fn` while holding the exclusive VICE lock and always release it.
 * Wrap every flow that spawns a real x64sc, including capability probes.
 */
export async function withViceLock<T>(
  label: string,
  fn: () => Promise<T>,
  timeoutMs = DEFAULT_TIMEOUT_MS
): Promise<T> {
  const lock = await acquireViceLock(label, timeoutMs)
  try {
    return await fn()
  } finally {
    lock.release()
  }
}

/** Internal seams used by `viceLock.test.ts`; not part of the test helper API. */
export const viceLockTesting = {
  readOwner,
  snapshotLock,
  reclaimStale: (dir: string, snapshot: LockSnapshot, timeoutMs = 5_000): Promise<boolean> =>
    reclaimStaleLock(dir, snapshot, Date.now() + timeoutMs)
}
