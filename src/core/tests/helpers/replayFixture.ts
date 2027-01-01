// SPDX-License-Identifier: GPL-3.0-or-later
// T0 shared fixture (Agent B). Copy destination assumed by imports:
//   src/core/tests/helpers/replayFixture.ts
// No 64tass dependency: raw PRG bytes are assembled below.
import { Buffer } from 'node:buffer'
import { computeBuildIdentity } from '../../main/build/identity'
import type { ArtifactStore } from '../../main/vice/artifacts'
import { storeBuild, type StoredBuild } from '../../main/vice/buildStore'
import type { BuildIdentity } from '../../shared/types'

/** C64 BASIC line `10 SYS 2064` at $0801, ending in a zero link/terminator. */
export const FIXTURE_BASIC_STUB = Buffer.from([
  0x0c, 0x08, 0x0a, 0x00, 0x9e, 0x20, 0x32, 0x30, 0x36, 0x34, 0x00, 0x00, 0x00, 0x00, 0x00
])

/*
 * Machine code at $0810 (37 bytes):
 *   SEI; border/background black; fill $0400-$07ff with spaces ($20);
 *   A=$42, X=$24, Y=$7e; JMP $0832 (stable loop).
 * PK = known breakpoint PC $0832 (2098); entry/start PC = $0810 (2064).
 */
export const FIXTURE_MACHINE_CODE = Buffer.from([
  0x78, // $0810 SEI
  0xa9, 0x00, // $0811 LDA #$00
  0x8d, 0x20, 0xd0, // $0813 STA $D020
  0x8d, 0x21, 0xd0, // $0816 STA $D021
  0xa9, 0x20, // $0819 LDA #$20
  0xa2, 0x00, // $081b LDX #$00
  0x9d, 0x00, 0x04, // $081d STA $0400,X
  0x9d, 0x00, 0x05, // $0820 STA $0500,X
  0x9d, 0x00, 0x06, // $0823 STA $0600,X
  0x9d, 0x00, 0x07, // $0826 STA $0700,X
  0xe8, // $0829 INX
  0xd0, 0xf1, // $082a BNE $081d
  0xa9, 0x42, // $082c LDA #$42
  0xa2, 0x24, // $082e LDX #$24
  0xa0, 0x7e, // $0830 LDY #$7e
  0x4c, 0x32, 0x08 // $0832 JMP $0832
])

export const FIXTURE_LOAD_ADDRESS = 0x0801
export const FIXTURE_ENTRY_ADDRESS = 0x0810
export const FIXTURE_ENTRY_DECIMAL = 2064
export const FIXTURE_BREAKPOINT_PC = 0x0832
export const FIXTURE_BREAKPOINT_PC_DECIMAL = 2098
export const FIXTURE_MEMORY_RANGE = { start: 0x0810, end: 0x0834 } as const
export const FIXTURE_PRG_BYTES = 54
export const FIXTURE_PRG_SHA256 =
  'fbf942fde508542d2b44a2a7e54d77b9ab5d6ab851995bdaf5f08302d8446566'
export const FIXTURE_PRG_BASE64 =
  'AQgMCAoAniAyMDY0AAAAAAB4qQCNINCNIdCpIKIAnQAEnQAFnQAGnQAH6NDxqUKiJKB+TDII'
export const FIXTURE_PRG_HEX =
  '01080c080a009e2032303634000000000078a9008d20d08d21d0a920a2009d00049d00059d00069d0007e8d0f1a942a224a07e4c3208'

/** Deterministic build ID for entryFile main.bas, toolchain 64tass, no labels/entryAddress. */
export const FIXTURE_BUILD_ID =
  '39206175f2fba40a6cb5c35bff9d33a88fff9768ff8c5a806033e19ba52a353c'

/** Expected checkpoint evidence observed at settled frame boundaries on VICE 3.9 PAL. */
export const FIXTURE_EXPECTED = {
  finalFrame: 4,
  maxFrames: 8,
  memory: { ...FIXTURE_MEMORY_RANGE, sha256: '6802d4bad66fc3cfd0f0f5d08468dcf56fe120bd2887b62edd538cf538eb7bd3' },
  screenRam: {
    start: 0x0400,
    end: 0x07e7,
    fill: 0x20,
    sha256: '08c9b52f61fadf1eff6fb89169f1735fbae7bb583b23cb119d0e1a0151bac952'
  },
  screenPng: {
    bytes: 656,
    sha256: '112bc9b1179f354ed4e9227690fd6a7549957b398dce7c70562a6b92e18861d0'
  },
  registers: { A: 0x42, X: 0x24, Y: 0x7e, FL: 0x04 },
  observed: { SP: 0xf7, PC: 0x0832, LIN: 250, CYC: 1 }
} as const

/** Fresh PRG bytes (load address header `01 08` + stub + code). */
export function fixturePrg(): Buffer {
  return Buffer.concat([Buffer.from([0x01, 0x08]), FIXTURE_BASIC_STUB, FIXTURE_MACHINE_CODE])
}

/** Deterministic build identity matching FIXTURE_BUILD_ID. */
export function fixtureIdentity(projectDir: string): BuildIdentity {
  return computeBuildIdentity({
    projectDir,
    entryFile: 'main.bas',
    machine: 'c64',
    toolchain: '64tass',
    prg: fixturePrg(),
    createdAt: '2026-01-01T00:00:00.000Z',
    serverVersion: '4.0.2'
  })
}

/** Store the fixture build in an ArtifactStore and assert its pinned hash/build ID. */
export async function seedFixtureBuild(
  store: ArtifactStore,
  projectDir: string
): Promise<{ identity: BuildIdentity; prg: Buffer; stored: StoredBuild }> {
  const prg = fixturePrg()
  const identity = fixtureIdentity(projectDir)
  if (identity.buildId !== FIXTURE_BUILD_ID) {
    throw new Error(`Fixture build ID drift: ${identity.buildId}`)
  }
  const stored = await storeBuild(store, identity, prg)
  return { identity, prg, stored }
}
