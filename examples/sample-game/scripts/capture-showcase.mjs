#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Capture the real-VICE demo media used by the repository README:
 *   - docs/assets/hero/orbit-scoop-demo.gif (640x400, 2x nearest-neighbour)
 *   - docs/assets/gallery/title-2x.png and gameplay-2x.png (640x400)
 *   - docs/assets/MANIFEST.json (hashes, build identity, tool calls, source)
 *
 * Frames come only from real VICE through MCP tools (`screenshot_sequence`,
 * `capture_region`) against an isolated temporary copy of the sample project.
 * The GIF LZW encoder is dependency-free; PNG decode/encode uses the declared
 * `pngjs` runtime dependency.
 * Usage:
 *   node examples/sample-game/scripts/capture-showcase.mjs \
 *     --server dist/main.js [--toolchain <dir>] [--out docs/assets]
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PNG } from 'pngjs'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(scriptDir, '..', '..', '..')

export function parseArgs(argv) {
  const options = {
    server: null,
    toolchain: null,
    out: join(repoRoot, 'docs', 'assets'),
    project: join(repoRoot, 'examples', 'sample-game')
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--server') options.server = argv[++index]
    else if (arg === '--toolchain') options.toolchain = argv[++index]
    else if (arg === '--out') options.out = resolve(argv[++index])
    else if (arg === '--project') options.project = resolve(argv[++index])
    else if (arg === '--help' || arg === '-h') options.help = true
    else throw new Error(`Unknown argument ${arg}`)
  }
  return options
}

export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex')
}

/** Upscale a PNG 2x with nearest-neighbour sampling. */
export function upscale2x(pngBuffer) {
  const source = PNG.sync.read(pngBuffer)
  const out = new PNG({ width: source.width * 2, height: source.height * 2 })
  for (let y = 0; y < source.height; y += 1) {
    for (let x = 0; x < source.width; x += 1) {
      const sourceOffset = (y * source.width + x) * 4
      const r = source.data[sourceOffset]
      const g = source.data[sourceOffset + 1]
      const b = source.data[sourceOffset + 2]
      const a = source.data[sourceOffset + 3]
      for (let dy = 0; dy < 2; dy += 1) {
        for (let dx = 0; dx < 2; dx += 1) {
          const targetOffset = ((y * 2 + dy) * source.width * 2 + (x * 2 + dx)) * 4
          out.data[targetOffset] = r
          out.data[targetOffset + 1] = g
          out.data[targetOffset + 2] = b
          out.data[targetOffset + 3] = a
        }
      }
    }
  }
  return PNG.sync.write(out)
}

function lzwEncode(indices, minCodeSize) {
  const clearCode = 1 << minCodeSize
  const endCode = clearCode + 1
  let codeSize = minCodeSize + 1
  let nextCode = endCode + 1
  let dictionary = new Map()
  let bitBuffer = 0
  let bitCount = 0
  const bytes = []
  const emit = (code, size) => {
    bitBuffer |= code << bitCount
    bitCount += size
    while (bitCount >= 8) {
      bytes.push(bitBuffer & 0xff)
      bitBuffer >>= 8
      bitCount -= 8
    }
  }
  emit(clearCode, codeSize)
  let prefix = indices[0]
  for (let index = 1; index < indices.length; index += 1) {
    const suffix = indices[index]
    const key = (prefix << 8) | suffix
    const found = dictionary.get(key)
    if (found !== undefined) {
      prefix = found
      continue
    }
    emit(prefix, codeSize)
    if (nextCode < 4096) {
      dictionary.set(key, nextCode)
      nextCode += 1
      if (nextCode > 1 << codeSize && codeSize < 12) codeSize += 1
    } else {
      emit(clearCode, codeSize)
      dictionary = new Map()
      nextCode = endCode + 1
      codeSize = minCodeSize + 1
    }
    prefix = suffix
  }
  emit(prefix, codeSize)
  emit(endCode, codeSize)
  if (bitCount > 0) bytes.push(bitBuffer & 0xff)
  const blocks = []
  for (let offset = 0; offset < bytes.length; offset += 255) {
    const chunk = bytes.slice(offset, offset + 255)
    blocks.push(Buffer.from([chunk.length, ...chunk]))
  }
  blocks.push(Buffer.from([0]))
  return Buffer.concat(blocks)
}

/** Decode PNG dimensions and upscale frames that are not already 640x400. */
export function upscaleFramesForGif(frames) {
  return frames.map((frame) => {
    const decoded = PNG.sync.read(frame)
    return decoded.width === 640 && decoded.height === 400 ? frame : upscale2x(frame)
  })
}

/** Encode RGBA frame PNGs as an animated GIF89a with one global palette. */
export function encodeGif(pngBuffers, delayCentiseconds = 8) {
  const frames = pngBuffers.map((buffer) => PNG.sync.read(buffer))
  const width = frames[0].width
  const height = frames[0].height
  const palette = []
  const paletteIndex = new Map()
  const indexedFrames = []
  for (const frame of frames) {
    if (frame.width !== width || frame.height !== height) {
      throw new Error('All GIF frames must have identical dimensions.')
    }
    const indexed = new Uint8Array(width * height)
    for (let pixel = 0; pixel < width * height; pixel += 1) {
      const offset = pixel * 4
      const key = `${frame.data[offset]},${frame.data[offset + 1]},${frame.data[offset + 2]}`
      let index = paletteIndex.get(key)
      if (index === undefined) {
        if (palette.length >= 256) {
          throw new Error(
            'GIF frame uses more than 256 colours; palette quantization is not implemented.'
          )
        }
        index = palette.length
        paletteIndex.set(key, index)
        palette.push([frame.data[offset], frame.data[offset + 1], frame.data[offset + 2]])
      }
      indexed[pixel] = index
    }
    indexedFrames.push(indexed)
  }
  while (palette.length < 256) palette.push([0, 0, 0])
  const header = Buffer.from('GIF89a', 'ascii')
  const logical = Buffer.alloc(7)
  logical.writeUInt16LE(width, 0)
  logical.writeUInt16LE(height, 2)
  logical[4] = 0xf7 // global color table, 8-bit colour resolution, 256 entries
  logical[5] = 0
  logical[6] = 0
  const colorTable = Buffer.alloc(256 * 3)
  for (let index = 0; index < 256; index += 1) {
    const [r, g, b] = palette[index]
    colorTable[index * 3] = r
    colorTable[index * 3 + 1] = g
    colorTable[index * 3 + 2] = b
  }
  const netscape = Buffer.from([
    0x21, 0xff, 0x0b, 0x4e, 0x45, 0x54, 0x53, 0x43, 0x41, 0x50, 0x45, 0x32, 0x2e, 0x30, 0x03, 0x01,
    0x00, 0x00, 0x00
  ])
  const chunks = [header, logical, colorTable, netscape]
  for (const indexed of indexedFrames) {
    const gce = Buffer.from([
      0x21,
      0xf9,
      0x04,
      0x04,
      delayCentiseconds & 0xff,
      (delayCentiseconds >> 8) & 0xff,
      0x00,
      0x00
    ])
    const descriptor = Buffer.alloc(10)
    descriptor[0] = 0x2c
    descriptor.writeUInt16LE(0, 1)
    descriptor.writeUInt16LE(0, 3)
    descriptor.writeUInt16LE(width, 5)
    descriptor.writeUInt16LE(height, 7)
    descriptor[9] = 0
    const lzw = Buffer.concat([Buffer.from([8]), lzwEncode(indexed, 8)])
    chunks.push(gce, descriptor, lzw)
  }
  chunks.push(Buffer.from([0x3b]))
  return Buffer.concat(chunks)
}

class McpClient {
  constructor({ server, project, artifactDir, toolchain }) {
    const args = []
    if (server.endsWith('.mjs') || server.endsWith('.js') || server.endsWith('.cjs')) {
      args.push(server)
    }
    const command =
      server.endsWith('.js') || server.endsWith('.mjs') || server.endsWith('.cjs')
        ? process.execPath
        : server
    const spawnArgs = command === process.execPath ? [server] : args
    const serverArgs = ['--project', project, '--full', '--headless', '--artifact-dir', artifactDir]
    if (toolchain) serverArgs.push('--toolchain', toolchain)
    this.child = spawn(command, [...spawnArgs, ...serverArgs], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env
    })
    this.buffer = ''
    this.pending = new Map()
    this.nextId = 1
    this.child.stdout.setEncoding('utf8')
    this.child.stdout.on('data', (chunk) => {
      this.buffer += chunk
      for (;;) {
        const newline = this.buffer.indexOf('\n')
        if (newline === -1) return
        const line = this.buffer.slice(0, newline)
        this.buffer = this.buffer.slice(newline + 1)
        if (!line.trim()) continue
        const message = JSON.parse(line)
        if (message.id !== undefined && this.pending.has(message.id)) {
          this.pending.get(message.id)(message)
          this.pending.delete(message.id)
        }
      }
    })
    this.child.stderr.on('data', (chunk) => process.stderr.write(chunk))
  }

  request(method, params) {
    const id = this.nextId
    this.nextId += 1
    return new Promise((resolveRequest, rejectRequest) => {
      const timer = setTimeout(
        () => rejectRequest(new Error(`Timed out calling ${method}`)),
        180000
      )
      this.pending.set(id, (message) => {
        clearTimeout(timer)
        resolveRequest(message)
      })
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  }

  async initialize() {
    await this.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'commodore-showcase-capture', version: '1.0.0' }
    })
    this.child.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`
    )
  }

  async callTool(name, args = {}) {
    const response = await this.request('tools/call', { name, arguments: args })
    if (response.error) throw new Error(`${name}: ${JSON.stringify(response.error)}`)
    const content = response.result?.content ?? []
    const textBlock = content.find((block) => block.type === 'text')
    const imageBlock = content.find((block) => block.type === 'image')
    let parsed
    try {
      parsed = JSON.parse(textBlock?.text ?? 'null')
    } catch {
      parsed = { text: textBlock?.text }
    }
    if (response.result?.isError) {
      throw new Error(`${name} failed: ${parsed?.text ?? textBlock?.text ?? 'unknown error'}`)
    }
    return { parsed, imageBlock }
  }

  async close() {
    try {
      await this.callTool('stop', {})
    } catch {
      // The server is torn down below regardless.
    }
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'exit' })}\n`)
    await new Promise((resolveExit) => {
      const timer = setTimeout(() => {
        this.child.kill('SIGKILL')
        resolveExit()
      }, 4000)
      this.child.once('exit', () => {
        clearTimeout(timer)
        resolveExit()
      })
    })
  }
}

function decodeImageBlock(block) {
  if (!block?.data) throw new Error('Expected an inline PNG from capture_region.')
  return Buffer.from(block.data, 'base64')
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    process.stdout.write(
      'Usage: capture-showcase.mjs --server <server.js|binary> [--toolchain <dir>] [--out docs/assets]\n'
    )
    return
  }
  if (!options.server) throw new Error('Pass --server <built MCP entry or command>.')
  const server = resolve(options.server)
  const toolchain = options.toolchain ? resolve(options.toolchain) : null
  const workDir = mkdtempSync(join(tmpdir(), 'commodore-showcase-'))
  const projectCopy = join(workDir, 'project')
  const artifactDir = join(workDir, 'artifacts')
  cpSync(options.project, projectCopy, {
    recursive: true,
    filter: (source) => !source.includes(`${join(options.project, 'build')}`)
  })
  mkdirSync(artifactDir, { recursive: true })
  const client = new McpClient({
    server,
    project: projectCopy,
    artifactDir,
    toolchain
  })
  try {
    await client.initialize()
    const build = (await client.callTool('build')).parsed
    if (!build.ok || !build.build) throw new Error('Sample build failed while capturing showcase.')
    await client.callTool('run')
    await client.callTool('frame_advance', { count: 0, align: true, resume: false })

    const titleCapture = await client.callTool('capture_region', {
      x: 0,
      y: 0,
      width: 320,
      height: 200,
      scale: 2
    })
    const title2x = decodeImageBlock(titleCapture.imageBlock)

    const joystickCalls = []
    await client.callTool('joystick_input', { port: 2, action: 'press', fire: true, frames: 3 })
    joystickCalls.push('joystick_input press fire 3 frames')

    const sequenceCalls = []
    const frames = []
    const captureSequence = async (args, label) => {
      const result = await client.callTool('screenshot_sequence', {
        ...args,
        includeImages: 'none',
        resume: false
      })
      sequenceCalls.push(`screenshot_sequence ${JSON.stringify(args)} (${label})`)
      for (const capture of result.parsed.captures) {
        frames.push(readFileSync(capture.path))
      }
    }

    await captureSequence({ count: 20, everyFrames: 2 }, 'first star falls and is caught')
    await client.callTool('joystick_input', { port: 2, action: 'set', left: true })
    joystickCalls.push('joystick_input set left')
    await captureSequence({ count: 6, everyFrames: 1 }, 'player moves left one column per frame')
    await client.callTool('joystick_input', { port: 2, action: 'release' })
    joystickCalls.push('joystick_input release')
    await captureSequence(
      { count: 8, everyFrames: 4 },
      'second star is missed and the HUD shows one catch and one miss'
    )

    const gameplayCapture = await client.callTool('capture_region', {
      x: 0,
      y: 0,
      width: 320,
      height: 200,
      scale: 2
    })
    const gameplay2x = decodeImageBlock(gameplayCapture.imageBlock)

    await captureSequence(
      { count: 20, everyFrames: 4 },
      'three misses end the round and show the YOU LOSE result screen'
    )

    const upscaledFrames = upscaleFramesForGif(frames)
    const titleFrames = Array.from({ length: 6 }, () => title2x)
    const gifFrames = [...titleFrames, ...upscaledFrames]
    const gif = encodeGif(gifFrames, 8)

    const outDir = options.out
    const heroDir = join(outDir, 'hero')
    const galleryDir = join(outDir, 'gallery')
    mkdirSync(heroDir, { recursive: true })
    mkdirSync(galleryDir, { recursive: true })
    writeFileSync(join(heroDir, 'orbit-scoop-demo.gif'), gif)
    writeFileSync(join(galleryDir, 'title-2x.png'), title2x)
    writeFileSync(join(galleryDir, 'gameplay-2x.png'), gameplay2x)

    const assetEntry = (path, data, extra) => {
      return {
        path,
        bytes: data.length,
        sha256: sha256Hex(data),
        ...extra
      }
    }
    const manifest = {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      generator: 'examples/sample-game/scripts/capture-showcase.mjs',
      sourceProject: 'examples/sample-game',
      build: {
        buildId: build.build.buildId,
        prgSha256: build.build.prgSha256,
        serverVersion: build.build.serverVersion,
        machine: build.build.machine,
        toolchain: build.build.toolchain
      },
      assets: [
        assetEntry('hero/orbit-scoop-demo.gif', gif, {
          kind: 'hero',
          width: 640,
          height: 400,
          frames: gifFrames.length,
          caption:
            'Real VICE frames of Orbit Scoop: title screen, fire starts the round, the collector catches one star, steers left, misses three stars and reaches the YOU LOSE result screen with CATCHES 01/08 and MISSES 03/03.',
          generatingTools: [
            'build',
            'run',
            'frame_advance',
            'capture_region { scale: 2 }',
            ...joystickCalls,
            ...sequenceCalls
          ],
          frameDelayCentiseconds: 8
        }),
        assetEntry('gallery/title-2x.png', title2x, {
          kind: 'gallery',
          width: 640,
          height: 400,
          caption:
            'Title screen, 320x200 live capture scaled 2x nearest-neighbour by capture_region.',
          generatingTools: ['build', 'run', 'frame_advance', 'capture_region { scale: 2 }']
        }),
        assetEntry('gallery/gameplay-2x.png', gameplay2x, {
          kind: 'gallery',
          width: 640,
          height: 400,
          caption:
            'Gameplay after the catch and first miss, with CATCHES 01/08 and MISSES 01/03, 320x200 live capture scaled 2x nearest-neighbour by capture_region.',
          generatingTools: [
            'build',
            'run',
            'frame_advance',
            ...joystickCalls,
            'screenshot_sequence',
            'capture_region { scale: 2 }'
          ]
        })
      ]
    }
    writeFileSync(join(outDir, 'MANIFEST.json'), `${JSON.stringify(manifest, null, 2)}\n`)
    process.stdout.write(
      `Captured showcase assets from build ${build.build.buildId} (${gifFrames.length} frames, GIF ${gif.length} bytes) into ${relative(repoRoot, outDir) || outDir}.\n`
    )
  } finally {
    await client.close().catch(() => undefined)
    rmSync(workDir, { recursive: true, force: true })
  }
}

const invokedDirectly =
  Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (invokedDirectly) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  })
}
