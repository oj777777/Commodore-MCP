// SPDX-License-Identifier: GPL-3.0-or-later
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { resolveProjectSource } from './sourcePath'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'cs-source-path-'))
  roots.push(root)
  return root
}

function makeProject(): { root: string; project: string } {
  const root = tempRoot()
  const project = join(root, 'project')
  mkdirSync(join(project, 'src', 'nested'), { recursive: true })
  writeFileSync(join(project, 'main.asm'), '* = $0801\n')
  writeFileSync(join(project, 'src', 'game.asm'), '* = $0801\n')
  writeFileSync(join(project, 'src', 'nested', 'deep.bas'), '10 END\n')
  return { root, project }
}

describe('resolveProjectSource containment contract', () => {
  test('resolves project-relative paths, nested paths and inside-project absolute paths', () => {
    const { project } = makeProject()
    const relative = resolveProjectSource(project, 'src/nested/deep.bas', { mustExist: true })
    expect(relative).toEqual({
      ok: true,
      source: {
        absolutePath: join(project, 'src/nested/deep.bas'),
        relativePosixPath: 'src/nested/deep.bas',
        extension: '.bas'
      }
    })

    const absolute = resolveProjectSource(project, join(project, 'src/game.asm'), {
      mustExist: true
    })
    expect(absolute).toMatchObject({
      ok: true,
      source: { relativePosixPath: 'src/game.asm', extension: '.asm' }
    })
  })

  test('rejects absolute outside paths, traversal, Windows forms, NUL and bad extensions', () => {
    const { root, project } = makeProject()
    const outside = join(root, 'outside.asm')
    writeFileSync(outside, 'nope')
    const cases: Array<[string, Parameters<typeof resolveProjectSource>[1], string]> = [
      ['absolute outside', outside, 'outside-project'],
      ['relative traversal', '../outside.asm', 'outside-project'],
      ['nested traversal', 'src/../../outside.asm', 'outside-project'],
      ['backslashes', 'src\\game.asm', 'invalid-path'],
      ['Windows drive', 'C:/game.asm', 'invalid-path'],
      ['NUL byte', 'src/game.asm\0', 'invalid-path'],
      ['empty', '', 'invalid-path'],
      ['dot segment', './main.asm', 'invalid-path'],
      ['empty segment', 'src//game.asm', 'invalid-path'],
      ['dot-dot segment', 'src/../main.asm', 'outside-project'],
      ['unsupported extension', 'src/game.txt', 'unsupported-extension'],
      ['missing extension', 'src/game', 'unsupported-extension']
    ]
    for (const [label, input, code] of cases) {
      const result = resolveProjectSource(project, input, { mustExist: true })
      expect(result.ok, label).toBe(false)
      if (!result.ok) expect(result.error.code, label).toBe(code)
    }
  })

  test('allows symlinked project roots and symlinked ancestors above the root', () => {
    const { root, project } = makeProject()
    const rootLink = join(root, 'project-link')
    symlinkSync(project, rootLink, 'dir')

    const viaRootLink = resolveProjectSource(rootLink, 'src/game.asm', { mustExist: true })
    expect(viaRootLink).toMatchObject({
      ok: true,
      source: {
        relativePosixPath: 'src/game.asm'
      }
    })
    if (viaRootLink.ok) {
      expect(viaRootLink.source.absolutePath).toBe(join(rootLink, 'src/game.asm'))
    }

    const realParent = join(root, 'real-parent')
    mkdirSync(join(realParent, 'inner'), { recursive: true })
    writeFileSync(join(realParent, 'inner', 'main.asm'), '')
    const parentLink = join(root, 'parent-link')
    symlinkSync(realParent, parentLink, 'dir')
    const viaAncestor = resolveProjectSource(join(parentLink, 'inner'), 'main.asm', {
      mustExist: true
    })
    expect(viaAncestor).toMatchObject({ ok: true, source: { relativePosixPath: 'main.asm' } })
  })

  test('rejects symlinks inside the project including final-file symlinks', () => {
    const { root, project } = makeProject()
    const outside = join(root, 'outside')
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, 'game.asm'), '')
    symlinkSync(outside, join(project, 'linkdir'), 'dir')
    symlinkSync(join(outside, 'game.asm'), join(project, 'link.asm'))
    symlinkSync(join(project, 'main.asm'), join(project, 'alias.asm'))
    symlinkSync(join(project, 'src'), join(project, 'srclink'), 'dir')

    for (const input of ['linkdir/game.asm', 'link.asm', 'alias.asm', 'srclink/game.asm']) {
      const result = resolveProjectSource(project, input, { mustExist: true })
      expect(result.ok, input).toBe(false)
      if (!result.ok) expect(result.error.code, input).toBe('symlink')
    }
  })

  test('rejects non-regular files and non-directory intermediate components', () => {
    const { project } = makeProject()
    const dirResult = resolveProjectSource(project, 'src', { mustExist: true })
    expect(dirResult.ok).toBe(false)
    if (!dirResult.ok) expect(dirResult.error.code).toBe('unsupported-extension')

    const notRegular = resolveProjectSource(project, 'src/nested', { mustExist: true })
    expect(notRegular.ok).toBe(false)
    if (!notRegular.ok) {
      expect(notRegular.error.code).toBe('unsupported-extension')
    }

    writeFileSync(join(project, 'file.asm'), '')
    const badIntermediate = resolveProjectSource(project, 'file.asm/inner.asm', {
      mustExist: true
    })
    expect(badIntermediate.ok).toBe(false)
    if (!badIntermediate.ok) expect(badIntermediate.error.code).toBe('invalid-path')

    // A directory named with a source extension is rejected as not a regular file.
    mkdirSync(join(project, 'folder.asm'))
    const directoryWithExtension = resolveProjectSource(project, 'folder.asm', {
      mustExist: true
    })
    expect(directoryWithExtension.ok).toBe(false)
    if (!directoryWithExtension.ok) expect(directoryWithExtension.error.code).toBe('not-regular-file')
  })

  test('mustExist true requires a regular existing file', () => {
    const { project } = makeProject()
    const missing = resolveProjectSource(project, 'missing.asm', { mustExist: true })
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.error.code).toBe('not-found')
  })

  test('mustExist false plans a missing project root via nearest existing ancestor without creating anything', () => {
    const root = tempRoot()
    const plannedProject = join(root, 'future', 'nested', 'project')
    const result = resolveProjectSource(plannedProject, 'src/game.asm', { mustExist: false })
    expect(result).toMatchObject({
      ok: true,
      source: {
        absolutePath: join(plannedProject, 'src', 'game.asm'),
        relativePosixPath: 'src/game.asm',
        extension: '.asm'
      }
    })
    expect(existsSync(plannedProject)).toBe(false)
    expect(existsSync(join(root, 'future'))).toBe(false)

    const mustExistResult = resolveProjectSource(plannedProject, 'src/game.asm', {
      mustExist: true
    })
    expect(mustExistResult.ok).toBe(false)
    if (!mustExistResult.ok) expect(mustExistResult.error.code).toBe('missing-project-root')
  })

  test('mustExist false validates existing contained components and rejects symlinks', () => {
    const { root, project } = makeProject()
    const missingFile = resolveProjectSource(project, 'src/new.asm', { mustExist: false })
    expect(missingFile).toMatchObject({ ok: true, source: { relativePosixPath: 'src/new.asm' } })

    symlinkSync(root, join(project, 'escape'), 'dir')
    const symlinkResult = resolveProjectSource(project, 'escape/game.asm', { mustExist: false })
    expect(symlinkResult.ok).toBe(false)
    if (!symlinkResult.ok) expect(symlinkResult.error.code).toBe('symlink')
  })
})
