// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import {
  TOOLCHAIN_VERSION,
  applyToolchainEnv,
  installToolchain,
  pathDirs,
  resolveToolchain
} from './toolchain'

const CHECKSUM_MESSAGE = 'Toolchain archive checksum does not match the published sha256.'
const UNSAFE_MESSAGE = 'Toolchain archive contains an unsafe path.'

function legacyEnv(name: string): string {
  return ['COMMODORE', 'STUDIO', name].join('_')
}

let root = ''

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cs-toolchain-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function exe(platform: NodeJS.Platform): string {
  return platform === 'win32' ? '.exe' : ''
}

/** Build a directory shaped like the published toolchain. */
function makeToolchain(dir: string, platform: NodeJS.Platform = 'linux'): string {
  const suffix = exe(platform)
  mkdirSync(join(dir, 'vice', 'bin'), { recursive: true })
  mkdirSync(join(dir, 'vice', 'share', 'vice'), { recursive: true })
  const vice = join(dir, 'vice', 'bin', `x64sc${suffix}`)
  const tass = join(dir, `64tass${suffix}`)
  writeFileSync(vice, '#!/bin/sh\nexit 0\n')
  writeFileSync(tass, '#!/bin/sh\nexit 0\n')
  chmodSync(vice, 0o755)
  chmodSync(tass, 0o755)
  return dir
}

interface ArchiveFixture {
  bytes: Buffer
  sha: string
}

/** One ustar header plus its zero-padded body; portable across tar flavours. */
function tarEntry(name: string, content = ''): Buffer {
  const header = Buffer.alloc(512)
  Buffer.from(name, 'utf8').copy(header, 0, 0, Math.min(Buffer.byteLength(name), 100))
  Buffer.from('0000644\0', 'ascii').copy(header, 100)
  Buffer.from('0000000\0', 'ascii').copy(header, 108)
  Buffer.from('0000000\0', 'ascii').copy(header, 116)
  Buffer.from(`${content.length.toString(8).padStart(11, '0')}\0`, 'ascii').copy(header, 124)
  Buffer.from('00000000000\0', 'ascii').copy(header, 136)
  header.fill(0x20, 148, 156)
  header.write('0', 156, 'ascii')
  Buffer.from('ustar\0', 'ascii').copy(header, 257)
  Buffer.from('00', 'ascii').copy(header, 263)
  let sum = 0
  for (const byte of header) sum += byte
  Buffer.from(`${sum.toString(8).padStart(6, '0')}\0 `, 'ascii').copy(header, 148)
  const body = Buffer.alloc(Math.ceil(content.length / 512) * 512)
  Buffer.from(content, 'utf8').copy(body, 0)
  return Buffer.concat([header, body])
}

/** A ustar symlink entry (typeflag 2) whose target is stored at 157..256. */
function tarSymlink(name: string, target: string): Buffer {
  const header = Buffer.alloc(512)
  Buffer.from(name, 'utf8').copy(header, 0, 0, Math.min(Buffer.byteLength(name), 100))
  Buffer.from('0000755\0', 'ascii').copy(header, 100)
  Buffer.from('0000000\0', 'ascii').copy(header, 108)
  Buffer.from('0000000\0', 'ascii').copy(header, 116)
  Buffer.from('00000000000\0', 'ascii').copy(header, 124)
  Buffer.from('00000000000\0', 'ascii').copy(header, 136)
  header.fill(0x20, 148, 156)
  header.write('2', 156, 'ascii')
  Buffer.from(target, 'utf8').copy(header, 157, 0, Math.min(Buffer.byteLength(target), 100))
  Buffer.from('ustar\0', 'ascii').copy(header, 257)
  Buffer.from('00', 'ascii').copy(header, 263)
  let sum = 0
  for (const byte of header) sum += byte
  Buffer.from(`${sum.toString(8).padStart(6, '0')}\0 `, 'ascii').copy(header, 148)
  return header
}

function makeArchiveWithLink(target: string): ArchiveFixture {
  const bytes = gzipSync(
    Buffer.concat([
      tarEntry('vice/bin/x64sc', ''),
      tarEntry('vice/lib/libmp3lame.0.dylib', 'x'),
      tarSymlink('vice/lib/libmp3lame.dylib', target),
      tarEntry('64tass', ''),
      Buffer.alloc(1024)
    ])
  )
  return { bytes, sha: createHash('sha256').update(bytes).digest('hex') }
}

/** Hand-built tar.gz so the fixture works with GNU, BSD and Windows tar alike. */
function makeArchive(options: { unsafe?: boolean; absolute?: boolean } = {}): ArchiveFixture {
  const entries: Array<[string, string]> = options.unsafe
    ? [['x/../../f', '']]
    : options.absolute
      ? [['/absolute/64tass', '']]
      : [
          ['vice/bin/x64sc', ''],
          ['vice/share/vice/.keep', ''],
          ['64tass', '']
        ]
  const bytes = gzipSync(
    Buffer.concat([...entries.map(([name, body]) => tarEntry(name, body)), Buffer.alloc(1024)])
  )
  return { bytes, sha: createHash('sha256').update(bytes).digest('hex') }
}

function downloadFor(fixture: ArchiveFixture): (url: string) => Promise<Buffer> {
  return async (url) =>
    url.endsWith('.sha256') ? Buffer.from(`${fixture.sha}  file.tar.gz\n`) : fixture.bytes
}

describe('resolveToolchain order', () => {
  function envFor(parts: {
    cacheHome: string
    path?: string
    toolchain?: string
  }): NodeJS.ProcessEnv {
    return {
      HOME: join(root, 'home'),
      XDG_CACHE_HOME: parts.cacheHome,
      PATH: parts.path ?? '',
      ...(parts.toolchain ? { COMMODORE_MCP_TOOLCHAIN: parts.toolchain } : {})
    }
  }

  test('prefers flag, then env, then cache, then checkout', () => {
    const cacheHome = join(root, 'cache')
    const flagRoot = makeToolchain(join(root, 'flag'))
    const envRoot = makeToolchain(join(root, 'env'))
    const cacheRoot = makeToolchain(
      join(cacheHome, 'commodore-mcp', 'toolchain', TOOLCHAIN_VERSION)
    )
    const checkout = join(root, 'checkout')
    makeToolchain(join(checkout, 'vendor', 'tools', 'linux'))

    const withFlag = resolveToolchain({
      flag: flagRoot,
      env: envFor({ cacheHome, toolchain: envRoot }),
      platform: 'linux',
      checkoutRoot: checkout
    })
    expect(withFlag).toMatchObject({ root: flagRoot, source: 'flag' })

    const withEnv = resolveToolchain({
      env: envFor({ cacheHome, toolchain: envRoot }),
      platform: 'linux',
      checkoutRoot: checkout
    })
    expect(withEnv).toMatchObject({ root: envRoot, source: 'env' })

    const withCache = resolveToolchain({
      env: envFor({ cacheHome }),
      platform: 'linux',
      checkoutRoot: checkout
    })
    expect(withCache).toMatchObject({ root: cacheRoot, source: 'cache' })

    rmSync(cacheRoot, { recursive: true, force: true })
    const withCheckout = resolveToolchain({
      env: envFor({ cacheHome }),
      platform: 'linux',
      checkoutRoot: checkout
    })
    expect(withCheckout).toMatchObject({
      root: join(checkout, 'vendor', 'tools', 'linux'),
      source: 'checkout'
    })
  })

  test('ignores legacy toolchain env vars and cache directories', () => {
    const cacheHome = join(root, 'legacy-cache-home')
    const legacyEnvRoot = makeToolchain(join(root, 'legacy-env'))
    makeToolchain(
      join(cacheHome, ['commodore', 'studio'].join('-'), 'toolchain', TOOLCHAIN_VERSION)
    )
    expect(existsSync(join(cacheHome, 'commodore-mcp', 'toolchain', TOOLCHAIN_VERSION))).toBe(
      false
    )
    const env = envFor({ cacheHome })
    env[legacyEnv('TOOLCHAIN')] = legacyEnvRoot
    expect(() =>
      resolveToolchain({
        env,
        platform: 'linux',
        checkoutRoot: join(root, 'no-checkout')
      })
    ).toThrow(/No Commodore toolchain found/)
  })

  test('falls back to PATH and reports the directory of x64sc', () => {
    const bin = join(root, 'bin')
    mkdirSync(bin, { recursive: true })
    for (const name of ['x64sc', '64tass']) {
      const file = join(bin, name)
      writeFileSync(file, '#!/bin/sh\nexit 0\n')
      chmodSync(file, 0o755)
    }

    const resolved = resolveToolchain({
      env: envFor({ cacheHome: join(root, 'cache'), path: bin }),
      platform: 'linux',
      checkoutRoot: join(root, 'checkout')
    })

    expect(resolved).toEqual({
      root: bin,
      viceBinDir: bin,
      tassPath: join(bin, '64tass'),
      source: 'path'
    })
  })

  test('splits POSIX lists without breaking Windows drive prefixes', () => {
    expect(pathDirs('/usr/bin:/opt/vice', 'linux')).toEqual(['/usr/bin', '/opt/vice'])
    expect(pathDirs('C:\\vice:C:\\tass', 'linux')).toEqual(['C:\\vice', 'C:\\tass'])
    expect(pathDirs('C:\\only', 'linux')).toEqual(['C:\\only'])
    expect(pathDirs('C:\\vice;D:\\tass', 'win32')).toEqual(['C:\\vice', 'D:\\tass'])
    expect(pathDirs(undefined, 'linux')).toEqual([])
  })

  test('uses the x64sc directory when the two binaries live apart', () => {
    const viceDir = join(root, 'vice-bin')
    const tassDir = join(root, 'tass-bin')
    mkdirSync(viceDir, { recursive: true })
    mkdirSync(tassDir, { recursive: true })
    for (const [dir, name] of [
      [viceDir, 'x64sc'],
      [tassDir, '64tass']
    ] as const) {
      const file = join(dir, name)
      writeFileSync(file, '#!/bin/sh\nexit 0\n')
      chmodSync(file, 0o755)
    }

    const resolved = resolveToolchain({
      env: {
        HOME: join(root, 'home'),
        XDG_CACHE_HOME: join(root, 'cache'),
        PATH: `${viceDir}:${tassDir}`
      },
      platform: 'linux',
      checkoutRoot: join(root, 'checkout')
    })

    expect(resolved.source).toBe('path')
    expect(resolved.root).toBe(viceDir)
    expect(resolved.viceBinDir).toBe(viceDir)
    expect(resolved.tassPath).toBe(join(tassDir, '64tass'))
  })

  test('rejects a root that lacks either tool', () => {
    const incomplete = join(root, 'incomplete')
    mkdirSync(join(incomplete, 'vice', 'bin'), { recursive: true })
    writeFileSync(join(incomplete, 'vice', 'bin', 'x64sc'), '/bin/true\n')

    expect(() =>
      resolveToolchain({
        flag: incomplete,
        env: { HOME: join(root, 'home'), XDG_CACHE_HOME: join(root, 'cache'), PATH: '' },
        platform: 'linux',
        checkoutRoot: join(root, 'checkout')
      })
    ).toThrow(/No Commodore toolchain found/)
  })

  test('accepts .exe names on win32', () => {
    const win = makeToolchain(join(root, 'win'), 'win32')
    const resolved = resolveToolchain({
      flag: win,
      env: { PATH: '', HOME: join(root, 'home') },
      platform: 'win32',
      checkoutRoot: join(root, 'checkout')
    })
    expect(resolved).toMatchObject({
      root: win,
      viceBinDir: join(win, 'vice', 'bin'),
      tassPath: join(win, '64tass.exe'),
      source: 'flag'
    })
  })
})

describe('applyToolchainEnv', () => {
  test('sets exactly the two variables and appends .exe on win32', () => {
    const savedVice = process.env.COMMODORE_MCP_VICE_PATH
    const savedTass = process.env.COMMODORE_MCP_64TASS_PATH
    const savedSentinel = process.env.CM_TOOLCHAIN_SENTINEL
    delete process.env.COMMODORE_MCP_VICE_PATH
    delete process.env.COMMODORE_MCP_64TASS_PATH
    process.env.CM_TOOLCHAIN_SENTINEL = 'keep'

    try {
      const before = new Set(Object.keys(process.env))
      applyToolchainEnv(
        {
          root: 'C:\\tools',
          viceBinDir: 'C:\\tools\\vice\\bin',
          tassPath: 'C:\\tools\\64tass',
          source: 'flag'
        },
        'win32'
      )

      expect(process.env.COMMODORE_MCP_VICE_PATH).toBe('C:\\tools\\vice\\bin')
      expect(process.env.COMMODORE_MCP_64TASS_PATH).toBe('C:\\tools\\64tass.exe')
      expect(process.env.CM_TOOLCHAIN_SENTINEL).toBe('keep')
      expect(
        Object.keys(process.env)
          .filter((key) => !before.has(key))
          .sort()
      ).toEqual(['COMMODORE_MCP_64TASS_PATH', 'COMMODORE_MCP_VICE_PATH'])
    } finally {
      if (savedVice === undefined) delete process.env.COMMODORE_MCP_VICE_PATH
      else process.env.COMMODORE_MCP_VICE_PATH = savedVice
      if (savedTass === undefined) delete process.env.COMMODORE_MCP_64TASS_PATH
      else process.env.COMMODORE_MCP_64TASS_PATH = savedTass
      if (savedSentinel === undefined) delete process.env.CM_TOOLCHAIN_SENTINEL
      else process.env.CM_TOOLCHAIN_SENTINEL = savedSentinel
    }
  })
})

describe('installToolchain', () => {
  test('verifies the archive and extracts it into the cache directory', async () => {
    const fixture = makeArchive()
    const destination = join(root, 'install')
    const urls: string[] = []

    const resolved = await installToolchain({
      platform: 'linux',
      cacheDir: destination,
      download: async (url) => {
        urls.push(url)
        return downloadFor(fixture)(url)
      }
    })

    expect(resolved).toEqual({
      root: destination,
      viceBinDir: join(destination, 'vice', 'bin'),
      tassPath: join(destination, '64tass'),
      source: 'cache'
    })
    expect(existsSync(join(destination, 'vice', 'bin', 'x64sc'))).toBe(true)
    expect(existsSync(join(destination, '64tass'))).toBe(true)
    expect(
      urls.some((url) =>
        url.startsWith('https://github.com/oj777777/Commodore-MCP/releases/download/toolchain-v3.9/')
      )
    ).toBe(true)
    expect(
      urls.some((url) =>
        url.endsWith(`commodore-mcp-toolchain-3.9-linux-${process.arch}.tar.gz`)
      )
    ).toBe(true)
  })

  test('derives the release tag from the requested version', async () => {
    const fixture = makeArchive()
    const urls: string[] = []

    await installToolchain({
      version: '3.10',
      platform: 'linux',
      cacheDir: join(root, 'install-310'),
      download: async (url) => {
        urls.push(url)
        return downloadFor(fixture)(url)
      }
    })

    expect(urls.some((url) => url.includes('/download/toolchain-v3.10/'))).toBe(true)
    expect(
      urls.some((url) =>
        url.endsWith(`commodore-mcp-toolchain-3.10-linux-${process.arch}.tar.gz`)
      )
    ).toBe(true)
    expect(urls.some((url) => url.includes('toolchain-v3.9'))).toBe(false)
  })

  test('rejects a digest that does not match the published sha256', async () => {
    const fixture = makeArchive()
    const download = async (url: string): Promise<Buffer> =>
      url.endsWith('.sha256') ? Buffer.from(`${'0'.repeat(64)}  file\n`) : fixture.bytes

    await expect(
      installToolchain({ platform: 'linux', cacheDir: join(root, 'bad'), download })
    ).rejects.toThrow(CHECKSUM_MESSAGE)
  })

  test('rejects an archive entry with a .. segment', async () => {
    const fixture = makeArchive({ unsafe: true })

    await expect(
      installToolchain({
        platform: 'linux',
        cacheDir: join(root, 'unsafe'),
        download: downloadFor(fixture)
      })
    ).rejects.toThrow(UNSAFE_MESSAGE)
  })

  test('rejects an absolute archive entry', async () => {
    const fixture = makeArchive({ absolute: true })

    await expect(
      installToolchain({
        platform: 'linux',
        cacheDir: join(root, 'absolute'),
        download: downloadFor(fixture)
      })
    ).rejects.toThrow(UNSAFE_MESSAGE)
  })

  test('extracts without a system tar on the PATH', async () => {
    const fixture = makeArchive()
    const destination = join(root, 'install-no-tar')
    const savedPath = process.env.PATH

    process.env.PATH = ''
    try {
      const resolved = await installToolchain({
        platform: 'linux',
        cacheDir: destination,
        download: downloadFor(fixture)
      })

      expect(resolved.root).toBe(destination)
      expect(existsSync(join(destination, 'vice', 'bin', 'x64sc'))).toBe(true)
      expect(existsSync(join(destination, 'vice', 'share', 'vice', '.keep'))).toBe(true)
      expect(existsSync(join(destination, '64tass'))).toBe(true)
    } finally {
      if (savedPath === undefined) delete process.env.PATH
      else process.env.PATH = savedPath
    }
  })

  test('writes nothing when an entry escapes the archive root', async () => {
    const fixture = makeArchive({ unsafe: true })
    const destination = join(root, 'unsafe-writes-nothing')

    await expect(
      installToolchain({ platform: 'linux', cacheDir: destination, download: downloadFor(fixture) })
    ).rejects.toThrow(UNSAFE_MESSAGE)
    expect(existsSync(destination)).toBe(false)
  })

  test('recreates the relative symlinks a macOS bundle contains', async () => {
    const fixture = makeArchiveWithLink('libmp3lame.0.dylib')
    const destination = join(root, 'install-with-link')

    await installToolchain({
      platform: 'linux',
      cacheDir: destination,
      download: downloadFor(fixture)
    })

    const link = join(destination, 'vice', 'lib', 'libmp3lame.dylib')
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
    expect(readlinkSync(link)).toBe('libmp3lame.0.dylib')
  })

  test('writes nothing when a symlink points outside the archive root', async () => {
    const fixture = makeArchiveWithLink('../../../etc/passwd')
    const destination = join(root, 'unsafe-link')

    await expect(
      installToolchain({ platform: 'linux', cacheDir: destination, download: downloadFor(fixture) })
    ).rejects.toThrow(UNSAFE_MESSAGE)
    expect(existsSync(destination)).toBe(false)
  })

  test('refuses to install on Windows', async () => {
    await expect(
      installToolchain({ platform: 'win32', download: async () => Buffer.alloc(0) })
    ).rejects.toThrow(/Linux and macOS/)
  })
})
