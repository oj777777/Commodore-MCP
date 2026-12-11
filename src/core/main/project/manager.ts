// SPDX-License-Identifier: GPL-3.0-or-later
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import type { ProjectConfig } from '../../shared/types'
import { loadConfig, saveConfig } from './config'

export class ProjectError extends Error {
  constructor(
    message: string,
    readonly code: 'INVALID_CONFIG' | 'NOT_FOUND' | 'UNWRITABLE'
  ) {
    super(message)
    this.name = 'ProjectError'
  }
}

const RECENTS_FILE_NAME = 'recent-projects.json'
const RECENTS_MAX = 10

/**
 * Starter program written into a brand-new project so Build & Run works on the
 * first click instead of requiring the user to author a file from scratch.
 * Matches the bundled sample: it returns to BASIC instead of spinning.
 */
const STARTER_SOURCE = `* = $0801
;
; main.asm — starter program created by Commodore Studio.
;
; Build & Run assembles this file with 64tass and calls the \`main\` label via
; SYS, so the program must return to BASIC rather than spin forever.
;
main:
        lda #$00
        sta $d020              ; black border
        sta $d021              ; black background

        ldx #$00
copy:
        lda message,x
        beq done
        sta $0400 + 12 * 40 + 8,x
        lda #$01               ; white text
        sta $d800 + 12 * 40 + 8,x
        inx
        bne copy

done:
        rts

message:
        ; "HELLO, C64!" as C64 screen codes (A=1 … Z=26, 32=space).
        .byte 8, 5, 12, 12, 15, 44, 32, 3, 54, 52, 33
        .byte $00
`

export const STARTER_FILE_NAME = 'main.asm'

let userDataDirOverride: string | null = null

// The currently open project directory. Set on project create/open and read by
// the fs read/write IPC handlers to confine file access to the active project.
let activeProjectDir: string | null = null

export function setActiveProjectDir(dir: string | null): void {
  activeProjectDir = dir
}

export function getActiveProjectDir(): string | null {
  return activeProjectDir
}

export function setUserDataDir(dir: string): void {
  userDataDirOverride = dir
}

function resolveUserDataDir(): string {
  const fromEnv = process.env.COMMODORE_STUDIO_USERDATA
  if (fromEnv) return fromEnv
  if (userDataDirOverride) return userDataDirOverride
  return join(homedir(), 'Commodore Studio')
}

export function createProject(dir: string, partial: Partial<ProjectConfig>): ProjectConfig {
  mkdirSync(dir, { recursive: true })
  const config: ProjectConfig = {
    schemaVersion: 1,
    name: basename(dir),
    machine: 'c64',
    toolchain: '64tass',
    ...partial
  }
  saveConfig(dir, config)
  // Never overwrite a file the user already has.
  const starter = join(dir, STARTER_FILE_NAME)
  if (!existsSync(starter)) writeFileSync(starter, STARTER_SOURCE)
  return config
}

export function addRecent(dir: string): string[] {
  const existing = listRecents()
  const next = [dir, ...existing.filter((entry) => entry !== dir)].slice(0, RECENTS_MAX)
  const userDataDir = resolveUserDataDir()
  mkdirSync(userDataDir, { recursive: true })
  writeFileSync(join(userDataDir, RECENTS_FILE_NAME), `${JSON.stringify(next, null, 2)}\n`)
  return next
}

export function listRecents(): string[] {
  const file = join(resolveUserDataDir(), RECENTS_FILE_NAME)
  if (!existsSync(file)) return []
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((entry): entry is string => typeof entry === 'string')
      .slice(0, RECENTS_MAX)
  } catch {
    return []
  }
}

export { loadConfig, saveConfig }
