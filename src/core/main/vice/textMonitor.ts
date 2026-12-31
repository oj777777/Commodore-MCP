// SPDX-License-Identifier: GPL-3.0-or-later
import { connect as netConnect, type Socket } from 'node:net'
import { StringDecoder } from 'node:string_decoder'
import type { Duplex } from 'node:stream'
import { TEXT_MONITOR_PROTOCOL_ERROR } from './sessionErrors'

/** The text monitor prints the current PC as a prompt after every reply. */
export const TEXT_PROMPT = /(?:^|\n)\([A-Z]:\$[0-9a-fA-F]+\) $/
export const DEFAULT_TEXT_TIMEOUT_MS = 5_000
export const MAX_TEXT_OUTPUT_BYTES = 1024 * 1024

/**
 * Observed VICE 3.9 prompt letters from the Task 1 fixtures
 * (`tests/fixtures/v4/text-monitor-prompts.json`). All five machines use the
 * computer address-space `C:` prompt; the PC hex varies per boot.
 */
export const MACHINE_PROMPT_LETTERS: Readonly<
  Record<'c64' | 'c128' | 'vic20' | 'pet' | 'plus4', string>
> = Object.freeze({
  c64: 'C',
  c128: 'C',
  vic20: 'C',
  pet: 'C',
  plus4: 'C'
})

const DEFAULT_HOST = '127.0.0.1'
const DEFAULT_RETRY_ATTEMPTS = 1
const DEFAULT_RETRY_DELAY_MS = 250
const NOT_AVAILABLE = 'VICE text monitor is not available.'

export function stripTextPrompt(output: string): string {
  return output.replace(TEXT_PROMPT, '')
}

/**
 * Convert raw monitored output into the reply body: no trailing prompt and no
 * trailing line endings. Internal row spacing is preserved for `chis` tables.
 */
export function textMonitorReply(output: string): string {
  return stripTextPrompt(output.replace(/\r\n/g, '\n')).trimEnd()
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function normalisePromptLetters(promptLetters: readonly string[]): string[] {
  const letters = [
    ...new Set(
      promptLetters.map((letter) => letter.toUpperCase()).filter((letter) => /^[A-Z]$/.test(letter))
    )
  ]
  if (letters.length > 0) return letters
  return [...new Set(Object.values(MACHINE_PROMPT_LETTERS).map((letter) => letter.toUpperCase()))]
}

interface PromptPatterns {
  candidateSource: string
  unsolicitedBody: RegExp
  knownFrameStart: RegExp
}

const patternCache = new Map<string, PromptPatterns>()

function patternsFor(promptLetters: readonly string[]): PromptPatterns {
  const letters = normalisePromptLetters(promptLetters)
  const key = letters.join('')
  const cached = patternCache.get(key)
  if (cached) return cached
  const cls = letters.map(escapeRegex).join('')
  const prompt = `\\((?:${cls}):\\$[0-9a-fA-F]+\\) `
  const patterns: PromptPatterns = {
    candidateSource: `(?:^|\\r?\\n)${prompt}`,
    unsolicitedBody: /^\s*(?:#\d+\s+\((?:Stop on|Trace)\b|Stepping through the next\b)/i,
    knownFrameStart: new RegExp(
      `^(?:#\\d+\\s+\\(|Stepping through the next\\b|\\((?:${cls}):\\$[0-9a-fA-F]+\\) |Stopwatch\\s*:|ERROR -- )`,
      'i'
    )
  }
  patternCache.set(key, patterns)
  return patterns
}

interface FramedReply {
  body: string
  nextIndex: number
}

/**
 * Persistent prompt-framed stream parser. Bytes stay buffered across chunks
 * and commands until a complete prompt-terminated frame arrives. Each reply is
 * framed at the first complete prompt delimiter; unsolicited stop/trace
 * banners and stepping notices are discarded wherever they appear as frames.
 */
class TextFrameParser {
  private bufferValue = ''
  private readonly patterns: PromptPatterns
  private readonly candidate: RegExp

  constructor(promptLetters: readonly string[]) {
    this.patterns = patternsFor(promptLetters)
    this.candidate = new RegExp(this.patterns.candidateSource, 'g')
  }

  get remainder(): string {
    return this.bufferValue
  }

  append(chunk: string): void {
    this.bufferValue += chunk
  }

  reset(): void {
    this.bufferValue = ''
  }

  private findNextFrame(): FramedReply | null {
    const buffer = this.bufferValue
    const candidate = this.candidate
    candidate.lastIndex = 0
    for (let match = candidate.exec(buffer); match; match = candidate.exec(buffer)) {
      const promptEnd = match.index + match[0].length
      const tail = buffer.slice(promptEnd)
      const body = buffer.slice(0, match.index).replace(/\r\n/g, '\n').trimEnd()
      const knownUnsolicited = this.patterns.unsolicitedBody.test(body)
      let consumeNewline = false
      if (tail.length > 0 && tail.trim().length > 0) {
        const startsLineBreak = tail.startsWith('\r\n') || tail.startsWith('\n')
        if (startsLineBreak) {
          const afterLineBreak = tail.replace(/^(?:\r?\n)+/, '')
          if (!knownUnsolicited && !this.patterns.knownFrameStart.test(afterLineBreak)) {
            continue
          }
          consumeNewline = true
        }
        // Direct non-newline content after the prompt is the next frame.
      }

      let nextIndex = promptEnd
      if (consumeNewline) {
        while (nextIndex < buffer.length) {
          if (buffer.startsWith('\r\n', nextIndex)) nextIndex += 2
          else if (buffer[nextIndex] === '\n') nextIndex += 1
          else break
        }
      } else if (tail.length > 0 && tail.trim().length === 0) {
        nextIndex = buffer.length
      }
      return { body, nextIndex }
    }
    return null
  }

  /**
   * Consume and return the next meaningful reply frame, or null while waiting
   * for its prompt. Known unsolicited frames are always discarded; leading
   * prompt-only preamble frames are skipped when `ignorePromptOnly` is set.
   */
  takeNext(options: { ignorePromptOnly: boolean }): string | null {
    for (;;) {
      const frame = this.findNextFrame()
      if (!frame) return null
      this.bufferValue = this.bufferValue.slice(frame.nextIndex)
      if (this.patterns.unsolicitedBody.test(frame.body)) continue
      if (frame.body.length === 0 && options.ignorePromptOnly) continue
      return frame.body
    }
  }

  /**
   * While no command is active every complete framed message is unsolicited
   * (stop banners, stepping notices, delayed greeting prompts). Consume them
   * frame by frame, preserving any unterminated tail for later chunks.
   */
  stripIdleFrames(): boolean {
    let stripped = false
    for (;;) {
      const frame = this.findNextFrame()
      if (!frame) return stripped
      this.bufferValue = this.bufferValue.slice(frame.nextIndex)
      stripped = true
    }
  }
}

export interface ParseTextMonitorFramesOptions {
  machine: string
  timeoutMs?: number
}

/**
 * Parse a sequence of stream chunks into complete prompt-framed replies. The
 * remainder is the unterminated tail waiting for its prompt. `timeoutMs` is
 * accepted for parity with the live client; framing itself is synchronous.
 */
export function parseTextMonitorFrames(
  chunks: readonly string[],
  promptLetters: readonly string[],
  options: ParseTextMonitorFramesOptions
): { replies: string[]; remainder: string } {
  void options.machine
  void options.timeoutMs
  const parser = new TextFrameParser(promptLetters)
  for (const chunk of chunks) parser.append(chunk)
  const replies: string[] = []
  for (;;) {
    const reply = parser.takeNext({ ignorePromptOnly: false })
    if (reply === null) break
    replies.push(reply)
  }
  return { replies, remainder: parser.remainder }
}

export interface TextMonitorRetryOptions {
  /** Total connection attempts, including the first. Defaults to one. */
  attempts?: number
  /** Delay between failed attempts in milliseconds. */
  delayMs?: number
}

export interface TextMonitorOptions {
  port: number
  host?: string
  timeoutMs?: number
  retry?: TextMonitorRetryOptions
  socketFactory?: () => Duplex
  /** Optional machine-specific prompt letters; defaults to the fixture table. */
  promptLetters?: readonly string[]
}

/** Options for one text-monitor command. */
export interface TextCommandOptions {
  /** Ignore leading empty prompts and unsolicited VICE stop banners. */
  discardUnsolicited?: boolean
}

interface QueuedCommand {
  command: string
  timeoutMs: number
  discardUnsolicited: boolean
  /** True only for the initial warm-up greeting: leading prompt-only frames are preamble. */
  ignorePromptOnlyPreamble: boolean
  resolve: (value: string) => void
  reject: (error: Error) => void
}

interface ActiveCommand extends QueuedCommand {
  timer?: NodeJS.Timeout
}

const ERROR_LINE = /^ERROR -- .*$/m

/** True when an error came from a VICE text-monitor `ERROR -- ...` reply. */
export function isTextMonitorErrorMessage(error: unknown): boolean {
  const message =
    error instanceof Error ? error.message : typeof error === 'string' ? error : String(error)
  return /^\s*ERROR --/i.test(message)
}

/**
 * Client for VICE's newline-delimited text monitor. Commands are serialised so
 * only one reply is ever in flight, and a persistent receive buffer frames
 * every reply by its machine prompt rather than by socket idleness.
 */
export class TextMonitorClient {
  private readonly socket: Duplex
  private readonly timeoutMs: number
  private readonly parser: TextFrameParser
  private readonly queue: QueuedCommand[] = []
  private active: ActiveCommand | undefined
  private decoder = new StringDecoder('utf8')
  private receivedBytes = 0
  private closed = false

  private constructor(socket: Duplex, timeoutMs: number, promptLetters: readonly string[]) {
    this.socket = socket
    this.timeoutMs = timeoutMs
    this.parser = new TextFrameParser(promptLetters)

    socket.on('data', this.handleData)
    socket.on('error', this.handleSocketError)
    socket.on('close', this.handleSocketClose)
  }

  static async connect(options: TextMonitorOptions): Promise<TextMonitorClient> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TEXT_TIMEOUT_MS
    const host = options.host ?? DEFAULT_HOST
    const attempts = normaliseAttempts(options.retry?.attempts)
    const delayMs = normaliseDelay(options.retry?.delayMs)
    const promptLetters = options.promptLetters ?? Object.values(MACHINE_PROMPT_LETTERS)

    let lastError: Error | undefined
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        if (options.socketFactory) {
          return new TextMonitorClient(options.socketFactory(), timeoutMs, promptLetters)
        }

        return new TextMonitorClient(
          await openSocket(host, options.port, timeoutMs),
          timeoutMs,
          promptLetters
        )
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error))
        if (attempt >= attempts) break
        if (delayMs > 0) await wait(delayMs)
      }
    }

    throw lastError ?? new Error(NOT_AVAILABLE)
  }

  get available(): boolean {
    return !this.closed
  }

  /**
   * Synchronise the monitor greeting. Some VICE builds send the initial prompt
   * only after the first command; unsolicited stop banners can also arrive
   * before that command's output. Both are discarded so the sidecar is aligned
   * before the first real command.
   */
  async warmUp(): Promise<void> {
    await this.enqueue('stopwatch', undefined, { discardUnsolicited: true }, true)
  }

  command(command: string, timeoutMs?: number, options?: TextCommandOptions): Promise<string> {
    return this.enqueue(command, timeoutMs, options, false)
  }

  private enqueue(
    command: string,
    timeoutMs: number | undefined,
    options: TextCommandOptions | undefined,
    ignorePromptOnlyPreamble: boolean
  ): Promise<string> {
    if (!this.available) {
      return Promise.reject(new Error(NOT_AVAILABLE))
    }

    return new Promise<string>((resolve, reject) => {
      this.queue.push({
        command,
        timeoutMs: timeoutMs ?? this.timeoutMs,
        discardUnsolicited: options?.discardUnsolicited === true,
        ignorePromptOnlyPreamble,
        resolve,
        reject
      })
      this.pump()
    })
  }

  close(): void {
    if (this.closed) return

    const active = this.active
    const error = new Error(
      active && this.hasPartialReply()
        ? TEXT_MONITOR_PROTOCOL_ERROR
        : 'VICE text monitor connection closed.'
    )
    this.closed = true
    this.rejectAll(error)
    if (!this.socket.destroyed) this.socket.destroy()
  }

  private pump(): void {
    if (this.closed || this.active || this.queue.length === 0) return

    const next = this.queue.shift()
    if (next) this.start(next)
  }

  private start(next: QueuedCommand): void {
    const active: ActiveCommand = { ...next }
    this.active = active
    this.receivedBytes = 0

    const delay = Number.isFinite(active.timeoutMs)
      ? Math.max(0, active.timeoutMs)
      : DEFAULT_TEXT_TIMEOUT_MS
    active.timer = setTimeout(() => {
      if (this.active !== active) return
      const message = this.hasPartialReply()
        ? TEXT_MONITOR_PROTOCOL_ERROR
        : `VICE text monitor timed out after ${active.timeoutMs} ms.`
      this.abort(new Error(message))
    }, delay)

    if (!this.writeCommand(active)) return
    this.processActive()
  }

  private writeCommand(active: ActiveCommand): boolean {
    try {
      this.socket.write(`${active.command}\n`)
      return true
    } catch (error) {
      this.abort(
        new Error(`Could not send command to VICE's text monitor: ${(error as Error).message}`)
      )
      return false
    }
  }

  private processActive(): void {
    const active = this.active
    if (!active || this.closed) return

    const reply = this.parser.takeNext({
      ignorePromptOnly: active.ignorePromptOnlyPreamble
    })
    if (reply === null) return

    const errorMatch = ERROR_LINE.exec(reply)
    if (errorMatch) {
      this.failActive(new Error(errorMatch[0].trim()))
      return
    }

    this.completeActive(reply)
  }

  private hasPartialReply(): boolean {
    return this.parser.remainder.trim().length > 0
  }

  private completeActive(value: string): void {
    const active = this.active
    if (!active) return

    this.clearActiveTimers(active)
    this.active = undefined
    active.resolve(value)
    if (this.queue.length === 0) {
      if (this.parser.stripIdleFrames() && this.parser.remainder.length === 0) {
        this.receivedBytes = 0
      }
      return
    }
    this.pump()
  }

  private failActive(error: Error): void {
    const active = this.active
    if (!active) return

    this.clearActiveTimers(active)
    this.active = undefined
    active.reject(error)
    this.pump()
  }

  private clearActiveTimers(active: ActiveCommand): void {
    if (active.timer) clearTimeout(active.timer)
    active.timer = undefined
  }

  private resetParser(): void {
    this.parser.reset()
    this.decoder = new StringDecoder('utf8')
    this.receivedBytes = 0
  }

  /**
   * Tear the connection down after an unrecoverable framing failure. Late bytes
   * from VICE must never be consumed as the reply to a later command.
   */
  private abort(activeError: Error): void {
    if (this.closed) return

    this.closed = true
    const active = this.active
    this.active = undefined
    if (active) this.clearActiveTimers(active)
    this.resetParser()

    if (active) active.reject(activeError)
    for (const queued of this.queue.splice(0)) queued.reject(new Error(NOT_AVAILABLE))
    if (!this.socket.destroyed) this.socket.destroy()
  }

  private rejectAll(error: Error): void {
    const active = this.active
    this.active = undefined
    if (active) this.clearActiveTimers(active)
    this.resetParser()

    if (active) active.reject(error)
    for (const queued of this.queue.splice(0)) queued.reject(error)
  }

  private readonly handleData = (chunk: Buffer): void => {
    this.receivedBytes += chunk.length
    if (this.receivedBytes > MAX_TEXT_OUTPUT_BYTES) {
      this.abort(
        new Error(
          `VICE text monitor output exceeded ${MAX_TEXT_OUTPUT_BYTES} bytes and was truncated.`
        )
      )
      return
    }

    this.parser.append(this.decoder.write(chunk))

    if (!this.active) {
      if (this.parser.stripIdleFrames() && this.parser.remainder.length === 0) {
        this.receivedBytes = 0
      }
      return
    }

    this.processActive()
  }

  private readonly handleSocketError = (error: Error): void => {
    this.shutdown(`connection error: ${error.message}`)
  }

  private readonly handleSocketClose = (): void => {
    this.shutdown('connection closed')
  }

  private shutdown(reason: string): void {
    if (this.closed) return

    const active = this.active
    const error = new Error(
      active && this.hasPartialReply()
        ? TEXT_MONITOR_PROTOCOL_ERROR
        : `VICE text monitor connection closed (${reason}).`
    )
    this.closed = true
    this.rejectAll(error)
  }
}

function normaliseAttempts(attempts: number | undefined): number {
  if (attempts === undefined || !Number.isFinite(attempts)) return DEFAULT_RETRY_ATTEMPTS
  return Math.max(1, Math.floor(attempts))
}

function normaliseDelay(delayMs: number | undefined): number {
  if (delayMs === undefined || !Number.isFinite(delayMs)) return DEFAULT_RETRY_DELAY_MS
  return Math.max(0, Math.floor(delayMs))
}

function wait(delayMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, delayMs))
}

function openSocket(host: string, port: number, timeoutMs: number): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    const socket = netConnect({ host, port })
    socket.setNoDelay(true)

    const timer = setTimeout(() => {
      socket.destroy()
      reject(
        new Error(
          `Timed out after ${timeoutMs} ms connecting to VICE's text monitor at ${host}:${port}.`
        )
      )
    }, timeoutMs)

    socket.once('connect', () => {
      clearTimeout(timer)
      resolve(socket)
    })
    socket.once('error', (error: Error) => {
      clearTimeout(timer)
      socket.destroy()
      reject(
        new Error(`Could not connect to VICE's text monitor at ${host}:${port}: ${error.message}`)
      )
    })
  })
}
