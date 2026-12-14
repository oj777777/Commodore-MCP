// SPDX-License-Identifier: GPL-3.0-or-later
import { connect as netConnect, type Socket } from 'node:net'
import { StringDecoder } from 'node:string_decoder'
import type { Duplex } from 'node:stream'

/** The text monitor prints the current PC as a prompt after every reply. */
export const TEXT_PROMPT = /(?:^|\n)\([A-Z]:\$[0-9a-fA-F]+\) $/
export const DEFAULT_TEXT_TIMEOUT_MS = 5_000
export const MAX_TEXT_OUTPUT_BYTES = 1024 * 1024
/**
 * How long a prompt-only reply is held when `discardUnsolicited` is set. A
 * straddled banner prompt arrives just before the real output; a genuine empty
 * reply (for example `chis` with no history) has no output after it.
 */
const DISCARD_EMPTY_GRACE_MS = 100

const DEFAULT_HOST = '127.0.0.1'
const DEFAULT_RETRY_ATTEMPTS = 1
const DEFAULT_RETRY_DELAY_MS = 250
const ERROR_LINE = /^ERROR -- .*$/m
const NOT_AVAILABLE = 'VICE text monitor is not available.'
/**
 * VICE can emit an unsolicited stop or trace banner after a command is written
 * but before its real reply. Each block ends in its own monitor prompt.
 */
const LEADING_STOP = /^\s*#\d+\s+\((?:Stop on|Trace)[\s\S]*?\([A-Z]:\$[0-9a-f]+\)[ \t]*(?:\r?\n)?/i
/** A prompt-only reply that arrived before the command's real output. */
const LEADING_PROMPT = /^\s*\([A-Z]:\$[0-9a-f]+\)[ \t]*(?:\r?\n)?/i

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

/**
 * Remove prompt-only replies and complete unsolicited stop blocks from the
 * start of a reply, leaving any real output that shared the buffer intact.
 */
function stripLeadingUnsolicited(output: string): string {
  let remaining = output
  for (;;) {
    const stop = LEADING_STOP.exec(remaining)
    if (stop) {
      remaining = remaining.slice(stop[0].length)
      continue
    }
    const prompt = LEADING_PROMPT.exec(remaining)
    if (prompt) {
      remaining = remaining.slice(prompt[0].length)
      continue
    }
    return remaining
  }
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
  resolve: (value: string) => void
  reject: (error: Error) => void
}

interface ActiveCommand extends QueuedCommand {
  timer?: NodeJS.Timeout
  emptyTimer?: NodeJS.Timeout
}

/**
 * Client for VICE's newline-delimited text monitor. Commands are serialised so
 * only one reply is ever in flight, and each reply is framed by the monitor
 * prompt rather than by socket idleness.
 */
export class TextMonitorClient {
  private readonly socket: Duplex
  private readonly timeoutMs: number
  private readonly queue: QueuedCommand[] = []
  private active: ActiveCommand | undefined
  private decoder = new StringDecoder('utf8')
  private buffer = ''
  private receivedBytes = 0
  private pendingError: string | undefined
  private closed = false

  private constructor(socket: Duplex, timeoutMs: number) {
    this.socket = socket
    this.timeoutMs = timeoutMs

    socket.on('data', this.handleData)
    socket.on('error', this.handleSocketError)
    socket.on('close', this.handleSocketClose)
  }

  static async connect(options: TextMonitorOptions): Promise<TextMonitorClient> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TEXT_TIMEOUT_MS
    const host = options.host ?? DEFAULT_HOST
    const attempts = normaliseAttempts(options.retry?.attempts)
    const delayMs = normaliseDelay(options.retry?.delayMs)

    let lastError: Error | undefined
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        if (options.socketFactory) {
          return new TextMonitorClient(options.socketFactory(), timeoutMs)
        }

        return new TextMonitorClient(await openSocket(host, options.port, timeoutMs), timeoutMs)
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
    await this.command('stopwatch', undefined, { discardUnsolicited: true })
  }

  command(command: string, timeoutMs?: number, options?: TextCommandOptions): Promise<string> {
    if (!this.available) {
      return Promise.reject(new Error(NOT_AVAILABLE))
    }

    return new Promise<string>((resolve, reject) => {
      this.queue.push({
        command,
        timeoutMs: timeoutMs ?? this.timeoutMs,
        discardUnsolicited: options?.discardUnsolicited === true,
        resolve,
        reject
      })
      this.pump()
    })
  }

  close(): void {
    if (this.closed) return

    this.closed = true
    this.rejectAll(new Error('VICE text monitor connection closed.'))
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
    this.resetBuffer()

    const delay = Number.isFinite(active.timeoutMs)
      ? Math.max(0, active.timeoutMs)
      : DEFAULT_TEXT_TIMEOUT_MS
    active.timer = setTimeout(() => {
      if (this.active !== active) return
      this.abort(new Error(`VICE text monitor timed out after ${active.timeoutMs} ms.`))
    }, delay)

    try {
      this.socket.write(`${active.command}\n`)
    } catch (error) {
      this.failActive(
        new Error(`Could not send command to VICE's text monitor: ${(error as Error).message}`)
      )
    }
  }

  private completeActive(value: string): void {
    const active = this.active
    if (!active) return

    this.clearActiveTimers(active)
    this.active = undefined
    this.resetBuffer()
    active.resolve(value)
    this.pump()
  }

  private failActive(error: Error): void {
    const active = this.active
    if (!active) return

    this.clearActiveTimers(active)
    this.active = undefined
    this.resetBuffer()
    active.reject(error)
    this.pump()
  }

  private clearActiveTimers(active: ActiveCommand): void {
    if (active.timer) clearTimeout(active.timer)
    if (active.emptyTimer) clearTimeout(active.emptyTimer)
    active.timer = undefined
    active.emptyTimer = undefined
  }

  private resetBuffer(): void {
    this.buffer = ''
    this.receivedBytes = 0
    this.pendingError = undefined
    this.decoder = new StringDecoder('utf8')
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
    this.resetBuffer()

    if (active) active.reject(activeError)
    for (const queued of this.queue.splice(0)) queued.reject(new Error(NOT_AVAILABLE))
    if (!this.socket.destroyed) this.socket.destroy()
  }

  private rejectAll(error: Error): void {
    const active = this.active
    this.active = undefined
    if (active) this.clearActiveTimers(active)
    this.resetBuffer()

    if (active) active.reject(error)
    for (const queued of this.queue.splice(0)) queued.reject(error)
  }

  private readonly handleData = (chunk: Buffer): void => {
    const active = this.active
    if (!active) return

    this.receivedBytes += chunk.length
    if (this.receivedBytes > MAX_TEXT_OUTPUT_BYTES) {
      this.abort(
        new Error(
          `VICE text monitor output exceeded ${MAX_TEXT_OUTPUT_BYTES} bytes and was truncated.`
        )
      )
      return
    }

    this.buffer += this.decoder.write(chunk)
    this.scan()
  }

  private scan(): void {
    if (!this.active) return

    if (!this.pendingError) {
      const error = ERROR_LINE.exec(this.buffer)
      if (error) {
        const lineEnds = this.buffer.indexOf('\n', error.index) !== -1
        const promptEndsReply = TEXT_PROMPT.test(this.buffer)
        if (lineEnds || promptEndsReply) this.pendingError = error[0].trim()
      }
    }

    if (!TEXT_PROMPT.test(this.buffer)) return

    if (this.pendingError) {
      this.failActive(new Error(this.pendingError))
    } else {
      const active = this.active
      const replyText =
        active?.discardUnsolicited === true ? stripLeadingUnsolicited(this.buffer) : this.buffer
      const reply = textMonitorReply(replyText)
      // A command that expects output may first receive a delayed greeting or
      // an unsolicited stop banner. Drop that empty reply and keep waiting for
      // the command's real output. Hold the empty result briefly so a genuine
      // prompt-only reply (for example `chis` with no history) still resolves
      // instead of waiting for the command timeout.
      if (active?.discardUnsolicited === true && reply.length === 0) {
        this.resetBuffer()
        if (!active.emptyTimer) {
          active.emptyTimer = setTimeout(() => {
            if (this.active !== active) return
            this.completeActive('')
          }, DISCARD_EMPTY_GRACE_MS)
        }
        return
      }
      if (active?.emptyTimer) {
        clearTimeout(active.emptyTimer)
        active.emptyTimer = undefined
      }
      this.completeActive(reply)
    }
  }

  private readonly handleSocketError = (error: Error): void => {
    this.shutdown(`connection error: ${error.message}`)
  }

  private readonly handleSocketClose = (): void => {
    this.shutdown('connection closed')
  }

  private shutdown(reason: string): void {
    if (this.closed) return

    this.closed = true
    this.rejectAll(new Error(`VICE text monitor connection closed (${reason}).`))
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
