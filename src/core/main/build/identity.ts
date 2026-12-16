// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type { BuildIdentity, MachineId, ToolchainId } from '../../shared/types'

/** Fallback metadata version when a direct caller does not pass the MCP version. */
export const DEFAULT_BUILD_SERVER_VERSION = '3.0.0'

const MACHINES: ReadonlySet<MachineId> = new Set(['c64', 'c128', 'vic20', 'pet', 'plus4'])
const TOOLCHAINS: ReadonlySet<ToolchainId> = new Set(['64tass', 'kickass', 'acme'])

/** Everything needed to compute a deterministic build identity. */
export interface BuildIdentityInput {
  projectDir: string
  /** Absolute or project-relative entry file; stored project-relative with forward slashes. */
  entryFile: string
  machine: MachineId
  toolchain: ToolchainId
  /** Exact PRG bytes, or a path to the built PRG file. */
  prg: Buffer | string
  labels?: Record<string, number>
  entryAddress?: number
  toolchainVersion?: string
  createdAt?: string
  serverVersion?: string
}

/** Fields that participate in the canonical buildId manifest hash. */
export interface BuildIdFields {
  schemaVersion: 1
  prgSha256: string
  prgBytes: number
  loadAddress: number
  payloadLength: number
  entryFile: string
  machine: MachineId
  toolchain: ToolchainId
  entryAddress?: number
  labelsSha256?: string
}

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

function hexAddress(value: number): string {
  return `$${value.toString(16).padStart(4, '0')}`
}

/** Canonical JSON: object keys sorted lexicographically at every depth, no whitespace. */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value === 'number') {
    if (!Number.isFinite(value))
      throw new Error('Canonical JSON cannot encode a non-finite number.')
    return JSON.stringify(value)
  }
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(',')}}`
  }
  throw new Error('Canonical JSON cannot encode this value.')
}

function validateAddress(value: number, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 0xffff) {
    throw new Error(`${label} must be an integer between 0 and 65535.`)
  }
  return value
}

/** Validate label names/values and return a copy with only integer 16-bit addresses. */
export function validateLabels(labels: Record<string, number>): Record<string, number> {
  if (typeof labels !== 'object' || labels === null || Array.isArray(labels)) {
    throw new Error('Build labels must be an object mapping label names to 16-bit addresses.')
  }

  const entries: Array<[string, number]> = []
  for (const [name, value] of Object.entries(labels)) {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 0xffff) {
      throw new Error(`Build label "${name}" must be an integer between 0 and 65535.`)
    }
    entries.push([name, value])
  }
  return Object.fromEntries(entries)
}

/** Canonical sorted-key, whitespace-free JSON for a labels record. */
export function canonicalLabelsJson(labels: Record<string, number>): string {
  return canonicalJson(validateLabels(labels))
}

/** Hash of the canonical sorted labels JSON. */
export function computeLabelsSha256(labels: Record<string, number>): string {
  return sha256Hex(canonicalLabelsJson(labels))
}

/** Normalise an entry file to a project-relative forward-slash path. */
export function normaliseEntryFile(projectDir: string, entryFile: string): string {
  if (typeof entryFile !== 'string' || entryFile.length === 0) {
    throw new Error('Build entry file must not be empty.')
  }
  if (entryFile.includes('\0')) {
    throw new Error('Build entry file must not contain NUL bytes.')
  }

  const normalised = entryFile.replace(/\\/g, '/')
  const root = resolve(projectDir)
  const absolute = isAbsolute(normalised) ? resolve(normalised) : resolve(root, normalised)
  const rel = relative(root, absolute)
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(
      `Build entry file "${entryFile}" must be a file inside the project directory "${root}".`
    )
  }
  return rel.split(sep).join('/')
}

/** Validate an already-normalised manifest entry file path. */
export function validateNormalisedEntryFile(entryFile: string): string {
  if (typeof entryFile !== 'string' || entryFile.length === 0) {
    throw new Error('Build manifest entryFile must not be empty.')
  }
  if (
    entryFile.includes('\0') ||
    entryFile.includes('\\') ||
    isAbsolute(entryFile) ||
    /^[A-Za-z]:\//.test(entryFile)
  ) {
    throw new Error(`Build manifest entryFile "${entryFile}" must be a contained relative path.`)
  }
  const segments = entryFile.split('/')
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new Error(`Build manifest entryFile "${entryFile}" must be a normalised relative path.`)
  }
  return entryFile
}

/** Canonical manifest JSON hashed to derive buildId. */
export function buildIdManifest(fields: BuildIdFields): string {
  const manifest: Record<string, unknown> = {
    schemaVersion: 1,
    prgSha256: fields.prgSha256,
    prgBytes: fields.prgBytes,
    loadAddress: fields.loadAddress,
    payloadLength: fields.payloadLength,
    entryFile: fields.entryFile,
    machine: fields.machine,
    toolchain: fields.toolchain
  }
  if (fields.entryAddress !== undefined) manifest.entryAddress = fields.entryAddress
  if (fields.labelsSha256 !== undefined) manifest.labelsSha256 = fields.labelsSha256
  return canonicalJson(manifest)
}

/** Compute the deterministic buildId from the identity's non-metadata fields. */
export function computeBuildId(fields: BuildIdFields): string {
  return sha256Hex(buildIdManifest(fields))
}

function readPrgBytes(prg: Buffer | string): Buffer {
  if (Buffer.isBuffer(prg)) return prg
  if (typeof prg === 'string') {
    try {
      return readFileSync(prg)
    } catch (error) {
      const detail = (error instanceof Error ? error.message : String(error)).replace(/\.+$/, '')
      throw new Error(`Could not read PRG file "${prg}" for build identity: ${detail}.`, {
        cause: error
      })
    }
  }
  throw new Error('Build identity requires PRG bytes or a PRG file path.')
}

/**
 * Build an immutable identity for a compiled PRG. Metadata fields (buildId,
 * createdAt, serverVersion, toolchainVersion) never alter the deterministic
 * buildId; absolute paths are normalised to the project-relative entry file.
 */
export function computeBuildIdentity(input: BuildIdentityInput): BuildIdentity {
  if (!MACHINES.has(input.machine)) {
    throw new Error(`Unsupported machine "${String(input.machine)}" for build identity.`)
  }
  if (!TOOLCHAINS.has(input.toolchain)) {
    throw new Error(`Unsupported toolchain "${String(input.toolchain)}" for build identity.`)
  }

  const entryFile = normaliseEntryFile(input.projectDir, input.entryFile)
  const prgBytes = readPrgBytes(input.prg)
  if (prgBytes.length < 2) {
    throw new Error('PRG must contain at least a two-byte load address header.')
  }

  const loadAddress = prgBytes.readUInt16LE(0)
  const prgLength = prgBytes.length
  const payloadLength = prgLength - 2
  if (loadAddress + payloadLength > 0x10000) {
    throw new Error(
      `PRG at ${hexAddress(loadAddress)} with payload ${payloadLength} bytes overflows the 16-bit address space.`
    )
  }

  let entryAddress: number | undefined
  if (input.entryAddress !== undefined) {
    entryAddress = validateAddress(input.entryAddress, 'Build entry address')
  }

  const labelsSha256 = input.labels === undefined ? undefined : computeLabelsSha256(input.labels)
  const prgSha256 = sha256Hex(prgBytes)
  const fields: BuildIdFields = {
    schemaVersion: 1,
    prgSha256,
    prgBytes: prgLength,
    loadAddress,
    payloadLength,
    entryFile,
    machine: input.machine,
    toolchain: input.toolchain,
    ...(entryAddress !== undefined ? { entryAddress } : {}),
    ...(labelsSha256 !== undefined ? { labelsSha256 } : {})
  }
  const buildId = computeBuildId(fields)
  const createdAt = input.createdAt ?? new Date().toISOString()
  const serverVersion = input.serverVersion ?? DEFAULT_BUILD_SERVER_VERSION

  return {
    schemaVersion: 1,
    buildId,
    prgSha256,
    prgBytes: prgLength,
    loadAddress,
    payloadLength,
    entryFile,
    machine: input.machine,
    toolchain: input.toolchain,
    ...(input.toolchainVersion !== undefined ? { toolchainVersion: input.toolchainVersion } : {}),
    ...(entryAddress !== undefined ? { entryAddress } : {}),
    ...(labelsSha256 !== undefined ? { labelsSha256 } : {}),
    createdAt,
    serverVersion
  }
}
