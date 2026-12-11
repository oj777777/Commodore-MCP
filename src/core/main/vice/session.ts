// SPDX-License-Identifier: GPL-3.0-or-later
import { Buffer } from 'node:buffer'
import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import type {
  MachineId,
  ViceBreakpoint,
  ViceSessionState,
  ViceStartOptions,
  ViceStateEvent,
  ViceWatchpoint,
  ViceWatchpointKind
} from '../../shared/types'
import {
  encodePng,
  ViceClient,
  type ViceClientOptions,
  type ViceInfo,
  type ViceRegisterMap,
  type ViceDisplay
} from './client'
import { findViceBinary } from './discovery'
import { spawnVice as spawnViceProcess, type SpawnViceOptions, type SpawnViceResult } from './spawn'

export type { ViceSessionState }

/** Pinned user-facing message when no VICE binary can be located. */
export const VICE_NOT_FOUND_MESSAGE =
  'VICE not found. Install VICE 3.6 or newer, or set COMMODORE_STUDIO_VICE_PATH to the VICE binaries directory.'

/** Event name for state broadcasts; the payload mirrors IPC `vice:state`. */
export const VICE_SESSION_EVENT = 'state'

const CONNECT_TIMEOUT_MS = 10000
const CONNECT_RETRY = { attempts: 20, delayMs: 250 }
const KILL_GRACE_MS = 2000
const KILL_WAIT_MS = 5000
const READY_TIMEOUT_MS = 10000
const READY_POLL_MS = 250
const READY_SCREEN_START = 0x0400
const READY_SCREEN_END = 0x07e7
const READY_SCREEN_MARKER = Buffer.from([0x12, 0x05, 0x01, 0x04, 0x19, 0x2e])
const READY_TIMEOUT_MESSAGE = 'The emulator did not reach BASIC READY before running the program.'
/** BASIC's start-of-variables pointer (little-endian at $2d/$2e). */
const BASIC_VARTAB = 0x2d
/** BASIC's top-of-memory pointer (little-endian at $37/$38). */
const BASIC_MEMSIZ = 0x37
/** C64 BASIC programs load at $0801; the monitor-load path relies on this. */
const BASIC_LOAD_ADDRESS = 0x0801

/** A validated PRG ready to be written through the C64 monitor. */
interface MonitorLoadPrg {
  loadAddress: number
  data: Buffer
  end: number
}

function formatAddress(address: number): string {
  return `$${address.toString(16).padStart(4, '0')}`
}

/**
 * The subset of ViceClient the session needs. Keeping it structural lets tests
 * inject a fake without opening a socket.
 */
export interface ViceSessionClient extends EventEmitter {
  getViceInfo(): Promise<ViceInfo>
  getRegisters(): Promise<ViceRegisterMap>
  setExecBreakpoint(start: number, end: number): Promise<number>
  setWatchpoint(start: number, end: number, kind: ViceWatchpointKind): Promise<number>
  deleteCheckpoint(checkpoint: number): Promise<void>
  advanceInstructions(count: number, options?: { stepOver?: boolean }): Promise<void>
  getDisplay(): Promise<ViceDisplay>
  memGet(start: number, end: number, bank?: number): Promise<Buffer>
  memGetIo(start: number, end: number): Promise<Buffer>
  memSet(start: number, bytes: Buffer): Promise<void>
  keyboardFeed(text: string): Promise<void>
  run(): Promise<void>
  quit(): Promise<void>
}

/** Injection seams for tests; production uses the real modules below. */
export interface ViceSessionDeps {
  findViceBinary(machine: MachineId): string | null
  spawnVice(options: SpawnViceOptions): Promise<SpawnViceResult>
  connect(options: ViceClientOptions): Promise<ViceSessionClient>
  /** Read a PRG for monitor loading; injected so session tests use no real file. */
  readPrgFile(path: string): Buffer
}

const defaultDeps: ViceSessionDeps = {
  findViceBinary: (machine) => findViceBinary(machine),
  spawnVice: (options) => spawnViceProcess(options),
  connect: (options) => ViceClient.connect(options),
  readPrgFile: (path) => readFileSync(path)
}

const NO_SESSION_MESSAGE = 'No VICE session is running. Start the emulator first.'
const STEP_OVER_NOT_STOPPED_MESSAGE =
  'Cannot step over: the emulator is not stopped. Pause or wait for a breakpoint, then try again.'
const STEP_OVER_TIMEOUT_MESSAGE =
  'Step-over timed out; the emulator was halted. Press Step or Stop and try again.'
const STEP_OVER_TIMEOUT_MS = 5000
const MEMORY_LIMIT = 4096
const MEMORY_LIMIT_MESSAGE = 'Memory reads are capped at 4096 bytes per request.'

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null
}

/**
 * Stop a VICE child with SIGTERM, escalating to SIGKILL when it does not exit
 * within the grace period. Resolves once the child is gone (or after a final
 * safety timeout) so callers never leak a running emulator.
 */
async function terminateChild(child: ChildProcess): Promise<void> {
  if (hasExited(child)) return

  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => resolve())
  })

  try {
    child.kill('SIGTERM')
  } catch {
    // The process already vanished; treat it as exited.
    return
  }

  const force = setTimeout(() => {
    if (!hasExited(child)) {
      try {
        child.kill('SIGKILL')
      } catch {
        // Already gone.
      }
    }
  }, KILL_GRACE_MS)

  await Promise.race([exited, delay(KILL_WAIT_MS)])
  clearTimeout(force)
}

function formatVersion(info: ViceInfo): string {
  return `${info.version[0]}.${info.version[1]}.${info.version[2]}`
}

function isSupportedVersion(info: ViceInfo): boolean {
  return info.version[0] > 3 || (info.version[0] === 3 && info.version[1] >= 6)
}

/**
 * Owns at most one running VICE process: spawn, connect, breakpoints, resume,
 * screenshots and teardown. State changes are emitted as `VICE_SESSION_EVENT`
 * payloads matching the client's IPC `vice:state` event.
 */
export class ViceSession extends EventEmitter {
  state: ViceSessionState = 'idle'
  lastRegisters?: ViceRegisterMap
  lastScreenshot?: string
  lastError?: string
  checkpoint?: number
  breakpoints: ViceBreakpoint[] = []
  watchpoints: ViceWatchpoint[] = []

  private readonly deps: ViceSessionDeps
  private client?: ViceSessionClient
  private child?: ChildProcess
  private lastStartOptions?: ViceStartOptions
  private stopping = false
  /** True once `SYS <runAddress>` has been fed for the current emulator. */
  private sysInjected = false
  /** True when a monitor-loaded BASIC PRG still needs its `RUN` injected. */
  private basicRunPending = false
  /** Bumped by stop() so an in-flight start() aborts instead of resurrecting. */
  private generation = 0
  /** Bumped on every real stop so run() cannot overwrite a stop it raced with. */
  private stopEpoch = 0
  /** Suppresses state emissions for stops caused by an internal register read. */
  private quietStops = 0

  constructor(deps: Partial<ViceSessionDeps> = {}) {
    super()
    this.deps = { ...defaultDeps, ...deps }
  }

  /** PID of the current VICE child, for diagnostics and integration tests. */
  get childPid(): number | undefined {
    return this.child?.pid
  }

  /**
   * Copy of the most recent start options. Reset/load flows reuse them so an
   * agent cannot silently change machine or headless mode.
   */
  get lastOptions(): ViceStartOptions | undefined {
    return this.lastStartOptions ? { ...this.lastStartOptions } : undefined
  }

  /**
   * Start VICE and connect to its binary monitor. At most one emulator runs:
   * calling start again while a session is live is a no-op. An error state can
   * be retried; the previous child (if any) has already been cleaned up.
   */
  async start(options: ViceStartOptions): Promise<void> {
    if (this.state === 'starting') return
    if (this.client && (this.state === 'running' || this.state === 'stopped')) {
      return
    }

    this.lastStartOptions = options
    this.lastError = undefined
    this.lastRegisters = undefined
    this.checkpoint = undefined
    this.breakpoints = []
    this.watchpoints = []
    this.lastScreenshot = undefined
    this.sysInjected = false
    this.basicRunPending = false
    this.setState('starting')
    const generation = ++this.generation

    if (!this.deps.findViceBinary(options.machine)) {
      throw this.fail(VICE_NOT_FOUND_MESSAGE)
    }

    let child: ChildProcess | undefined
    let client: ViceSessionClient | undefined

    /*
     * A PRG with an entry breakpoint must not be autostarted by VICE.
     * Autostart runs the program as soon as the emulator boots, and on a slow
     * host the program can reach its entry (or even finish) before the first
     * monitor command arms the checkpoint; a one-shot entry breakpoint armed
     * after that never fires, and a debug start would report "stopped at the
     * entry" only after the entry side effects already ran. On the C64 only,
     * boot to BASIC instead, then load the PRG through the monitor and arm the
     * checkpoint. The READY screen scan and $2d/$2e VARTAB write are C64
     * specific; every other machine keeps the previous autostart behaviour
     * because per-machine screen/VARTAB handling is future work.
     */
    const useMonitorLoad =
      options.machine === 'c64' &&
      options.breakpointAddr !== undefined &&
      options.prgPath !== undefined
    const prgPath = options.prgPath

    try {
      // Read and validate the PRG before spawning so a bad build fails
      // immediately instead of after booting a real emulator.
      const monitorPrg =
        useMonitorLoad && prgPath !== undefined ? this.readPrgForMonitorLoad(prgPath) : undefined

      const spawned = await this.deps.spawnVice({
        machine: options.machine,
        prg: monitorPrg ? undefined : options.prgPath,
        headless: options.headless
      })
      child = spawned.child

      if (generation !== this.generation) {
        await this.cleanup(undefined, child, false)
        return
      }
      this.child = child

      client = await this.deps.connect({
        host: '127.0.0.1',
        port: spawned.port,
        timeoutMs: CONNECT_TIMEOUT_MS,
        retry: CONNECT_RETRY
      })

      // stop() bumped the generation while the connect was in flight: the
      // client is stale, so tear it down instead of attaching it.
      if (generation !== this.generation) {
        await this.cleanup(client, child, true)
        return
      }
      this.client = client
      this.attachClient(client)

      const info = await client.getViceInfo()

      // stop() may also land while the version query is in flight.
      if (generation !== this.generation) {
        await this.cleanup(client, child, true)
        return
      }
      if (!isSupportedVersion(info)) {
        throw new Error(`VICE >= 3.6 required (found ${formatVersion(info)})`)
      }

      if (monitorPrg) {
        await this.waitForBasicReady(client)
        if (generation !== this.generation) {
          await this.cleanup(client, child, true)
          return
        }
        await this.loadPrgViaMonitor(client, monitorPrg)
        if (generation !== this.generation) {
          await this.cleanup(client, child, true)
          return
        }
      }

      if (options.breakpointAddr !== undefined) {
        this.checkpoint = await client.setExecBreakpoint(
          options.breakpointAddr,
          options.breakpointAddr
        )
        this.breakpoints = [{ id: this.checkpoint, addr: options.breakpointAddr }]
      }

      // VICE halts as soon as the monitor connects and may emit the stopped
      // event before listeners attach. An explicit read guarantees the first
      // 'stopped' state always has registers.
      const registers = await this.safeGetRegisters(client)
      if (generation !== this.generation) {
        await this.cleanup(client, child, true)
        return
      }
      if (registers) this.lastRegisters = registers

      if (options.runAddress !== undefined && options.breakpointAddr === undefined) {
        // Stubless PRGs (raw machine code at $0801) cannot be started by the
        // autostart RUN; wait for READY, then type SYS <entry>.
        await this.readyAndSys(client, options.runAddress)
        if (generation !== this.generation) {
          await this.cleanup(client, child, true)
          return
        }
        // Holds for monitor-induced stops too: every memGet in the READY poll
        // halts the CPU and emits a stop, and SYS then resumes the program.
        this.setState('running')
      } else {
        // With a breakpoint (Build & Debug) the user's Run starts the program:
        // SYS for a raw PRG, RUN for a monitor-loaded BASIC PRG.
        this.basicRunPending = monitorPrg !== undefined && options.runAddress === undefined
        this.setState('stopped', { registers: this.lastRegisters })
      }
    } catch (error) {
      // A rejection caused by our own stop() is not a failure: stop() already
      // moved the session to idle, so clean up quietly instead of surfacing a
      // spurious 'error' event to the client.
      if (generation !== this.generation) {
        await this.cleanup(client, child, true)
        return
      }
      const message = error instanceof Error ? error.message : String(error)
      await this.cleanup(client, child, true)
      throw this.fail(message)
    }
  }

  /** Continue execution (VICE EXIT 0xaa) without closing the monitor socket. */
  async run(): Promise<void> {
    // After an unexpected disconnect the child and client are gone but the UI
    // keeps the stopped state and offers Run. Respawn from the last options so
    // Run recovers instead of failing with "No VICE session is running".
    if (!this.client) {
      if (!this.lastStartOptions) throw new Error(NO_SESSION_MESSAGE)
      await this.start(this.lastStartOptions)
      // Start already reached the program when it applied SYS on its own.
      if (this.state === 'running') return
    }

    const client = this.requireClient()
    const stopEpoch = this.stopEpoch
    const runAddress = this.lastStartOptions?.runAddress
    if (runAddress !== undefined && !this.sysInjected) {
      try {
        await this.readyAndSys(client, runAddress)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        throw this.fail(message)
      }
    } else if (this.basicRunPending) {
      // The PRG was loaded through the monitor while halted at BASIC READY.
      // RUN makes the BASIC stub SYS into the entry point, so the entry
      // checkpoint armed during start() is guaranteed to be live first.
      await client.keyboardFeed('run\n')
      await client.run()
      this.basicRunPending = false
    } else {
      await client.run()
    }
    // A stop event can arrive in the same socket tick as the resume reply.
    // handleStop() then already recorded stopped; do not overwrite it.
    if (this.state !== 'running' && this.stopEpoch === stopEpoch) this.setState('running')
  }

  /** Step one instruction; monitor semantics leave the emulator paused. */
  async step(): Promise<void> {
    const client = this.requireClient()
    const stopEpoch = this.stopEpoch
    await client.advanceInstructions(1)
    const registers = await this.safeGetRegisters(client)
    // The 0x71 reply and its 0x62 stop event can share a socket tick. If
    // handleStop() already applied that stop, emitting here would duplicate it.
    if (this.stopEpoch === stopEpoch) {
      this.setState('stopped', { registers: registers ?? this.lastRegisters })
    }
  }

  /**
   * Step over the current instruction.
   *
   * Uses ADVANCE_INSTRUCTIONS (0x71) with SO=1 and IC=1 rather than
   * EXECUTE_UNTIL_RETURN (0x73). On VICE 3.9 the latter answers immediately and
   * never traps at the return address of a JSR, so the caller would halt the
   * CPU at an arbitrary point (review finding B1).
   *
   * The 0x71 response is immediate; the real stop is the asynchronous `stopped`
   * event. Wait for it with a bounded timeout. If it never arrives, halt the CPU
   * with a register read before reporting, so the UI is never told "stopped"
   * while execution continues.
   */
  async stepOver(): Promise<void> {
    const client = this.requireClient()
    if (this.state !== 'stopped') {
      throw new Error(STEP_OVER_NOT_STOPPED_MESSAGE)
    }

    let timer: NodeJS.Timeout | undefined
    let onStopped: ((event: { registers?: ViceRegisterMap }) => void) | undefined
    const stopped = new Promise<ViceRegisterMap | undefined>((resolve, reject) => {
      onStopped = (event): void => resolve(event.registers)
      timer = setTimeout(() => reject(new Error(STEP_OVER_TIMEOUT_MESSAGE)), STEP_OVER_TIMEOUT_MS)
      client.once('stopped', onStopped)
    })
    const cancelWait = (): void => {
      if (timer !== undefined) clearTimeout(timer)
      if (onStopped) client.removeListener('stopped', onStopped)
    }

    try {
      await client.advanceInstructions(1, { stepOver: true })
    } catch (error) {
      cancelWait()
      throw error
    }

    try {
      await stopped
    } catch (error) {
      cancelWait()
      // Every monitor command halts the CPU; a register read is the
      // deterministic stop when the expected event never arrived. That read
      // can emit its own stop event, so suppress it and broadcast only the
      // explicit error state below.
      this.quietStops += 1
      try {
        const halted = this.client === client ? await this.safeGetRegisters(client) : undefined
        if (this.client === client) {
          this.setState('stopped', {
            registers: halted ?? this.lastRegisters,
            error: STEP_OVER_TIMEOUT_MESSAGE
          })
        }
      } finally {
        this.quietStops -= 1
      }
      throw error
    }

    cancelWait()
    // The client emits the 0x31 register snapshot immediately before the stop
    // event, so handleStop() has already applied fresh registers and the
    // stopped state. Do not emit a second stopped state for the same step.
    if (this.client !== client) return
  }

  /** Set an execution breakpoint at one address and remember its checkpoint. */
  async setBreakpoint(addr: number): Promise<void> {
    const id = await this.addBreakpoint(addr)
    this.checkpoint = id
    const client = this.requireClient()
    const registers = await this.safeGetRegisters(client)
    this.setState('stopped', { registers: registers ?? this.lastRegisters })
  }

  /**
   * Add an execution breakpoint and record it for the debugger panel. Setting
   * the same address twice reuses the existing checkpoint instead of leaving a
   * duplicate list entry.
   */
  async addBreakpoint(addr: number): Promise<number> {
    const client = this.requireClient()
    if (!Number.isInteger(addr) || addr < 0 || addr > 0xffff) {
      throw new Error(`Invalid breakpoint address 0x${addr.toString(16)}; use 0x0000-0xffff.`)
    }

    const existing = this.breakpoints.find((breakpoint) => breakpoint.addr === addr)
    if (existing) {
      this.checkpoint = existing.id
      return existing.id
    }

    const id = await client.setExecBreakpoint(addr, addr)
    this.breakpoints = [...this.breakpoints, { id, addr }]
    this.checkpoint = id
    this.broadcastMetadata()
    return id
  }

  /** Remove an execution breakpoint by checkpoint number. */
  async removeBreakpoint(id: number): Promise<void> {
    const client = this.requireClient()
    await client.deleteCheckpoint(id)
    this.breakpoints = this.breakpoints.filter((breakpoint) => breakpoint.id !== id)
    if (this.checkpoint === id) this.checkpoint = undefined
    this.broadcastMetadata()
  }

  /** Add a load/store watchpoint and record it for the debugger panel. */
  async addWatchpoint(start: number, end: number, kind: ViceWatchpointKind): Promise<number> {
    const client = this.requireClient()
    const id = await client.setWatchpoint(start, end, kind)
    this.watchpoints = [...this.watchpoints, { id, start, end, kind }]
    this.broadcastMetadata()
    return id
  }

  /** Remove a watchpoint by checkpoint number. */
  async removeWatchpoint(id: number): Promise<void> {
    const client = this.requireClient()
    await client.deleteCheckpoint(id)
    this.watchpoints = this.watchpoints.filter((watchpoint) => watchpoint.id !== id)
    this.broadcastMetadata()
  }

  /**
   * Feed text into the emulated keyboard and resume. VICE accepts PETSCII
   * (the client converts ASCII), so normalize Windows line endings first:
   * every monitor command halts the CPU, and this resumes it afterwards.
   */
  async keyboardFeed(text: string): Promise<void> {
    const client = this.requireClient()
    await client.keyboardFeed(text.replace(/\r\n/g, '\n'))
    await client.run()
  }

  /** Read an inclusive memory range; `io` selects live hardware registers. */
  async readMemory(start: number, end: number, io = false): Promise<number[]> {
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 0 ||
      start > 0xffff ||
      end < 0 ||
      end > 0xffff ||
      end < start
    ) {
      throw new Error(
        `Invalid memory range 0x${start.toString(16)}-0x${end.toString(16)}; ` +
          'use addresses 0x0000-0xffff with start <= end.'
      )
    }
    if (end - start + 1 > MEMORY_LIMIT) {
      throw new Error(MEMORY_LIMIT_MESSAGE)
    }

    const client = this.requireClient()
    const bytes = io ? await client.memGetIo(start, end) : await client.memGet(start, end)
    return Array.from(bytes)
  }

  /** Write a byte sequence into main memory. */
  async writeMemory(start: number, bytes: Buffer): Promise<void> {
    const client = this.requireClient()
    await client.memSet(start, bytes)
  }

  /** Read the live CPU registers. */
  async registers(): Promise<Record<string, number>> {
    const client = this.requireClient()
    return client.getRegisters()
  }

  /** Capture the current screen as a PNG data URL. */
  async refreshScreenshot(): Promise<string> {
    const client = this.requireClient()
    const display = await client.getDisplay()
    const png = encodePng(display.width, display.height, display.pixels, display.palette)
    const dataUrl = `data:image/png;base64,${png.toString('base64')}`
    this.lastScreenshot = dataUrl
    this.setState(this.state, { screenshot: dataUrl })
    return dataUrl
  }

  /**
   * Stop the emulator: best-effort monitor quit, then SIGTERM/SIGKILL for the
   * child. Safe to call from any state, including idle and error.
   */
  async stop(): Promise<void> {
    this.generation += 1
    const client = this.client
    const child = this.child
    this.client = undefined
    this.child = undefined
    this.checkpoint = undefined
    this.breakpoints = []
    this.watchpoints = []
    this.lastScreenshot = undefined
    this.sysInjected = false
    this.basicRunPending = false

    this.stopping = true
    try {
      if (client) {
        await client.quit().catch(() => undefined)
      }
    } finally {
      this.stopping = false
    }

    if (child) await terminateChild(child)
    this.lastError = undefined
    this.setState('idle')
  }

  /**
   * Wait until the BASIC READY prompt is on screen. The first read runs while
   * the CPU is still halted from the preceding monitor command; only a read
   * that does not find READY resumes the CPU for another poll interval.
   */
  private async waitForBasicReady(client: ViceSessionClient): Promise<void> {
    const deadline = Date.now() + READY_TIMEOUT_MS

    while (Date.now() < deadline) {
      const screen = await client.memGet(READY_SCREEN_START, READY_SCREEN_END)
      if (screen.includes(READY_SCREEN_MARKER)) return
      await client.run()
      await delay(READY_POLL_MS)
    }

    throw new Error(READY_TIMEOUT_MESSAGE)
  }

  /**
   * Read and validate a BASIC PRG for the C64 monitor-load path. Runs before
   * the emulator is spawned so an unreadable, empty, misplaced or
   * 64 KiB-overflowing build fails immediately.
   */
  private readPrgForMonitorLoad(prgPath: string): MonitorLoadPrg {
    let prg: Buffer
    try {
      prg = this.deps.readPrgFile(prgPath)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(
        `Could not read the program to load (${message}). Run Build again, then start the emulator.`,
        { cause: error }
      )
    }

    if (prg.length < 3) {
      throw new Error('The built program is empty. Run Build again, then start the emulator.')
    }

    const loadAddress = prg[0] | (prg[1] << 8)
    const data = prg.subarray(2)
    if (loadAddress !== BASIC_LOAD_ADDRESS) {
      throw new Error(
        `The program loads at ${formatAddress(loadAddress)}, but BASIC debug starts require ` +
          `${formatAddress(BASIC_LOAD_ADDRESS)}. Rebuild the program with the BASIC start ` +
          'address $0801, then start the emulator again.'
      )
    }

    const end = loadAddress + data.length
    if (end > 0xffff) {
      throw new Error(
        `The program at ${formatAddress(loadAddress)} does not fit in 64 KiB of memory. ` +
          'Check the linker layout and build again.'
      )
    }

    return { loadAddress, data, end }
  }

  /**
   * Load a validated PRG through the monitor while BASIC is idle, then leave
   * the CPU halted. The program must fit below BASIC's MEMSIZ ($37/$38), or it
   * would overwrite memory BASIC does not own. BASIC's start-of-variables
   * pointer is moved past the loaded bytes (exactly what LOAD does) so a later
   * RUN cannot let variables overwrite the program. Nothing executes until
   * run() injects RUN.
   */
  private async loadPrgViaMonitor(client: ViceSessionClient, prg: MonitorLoadPrg): Promise<void> {
    const memSizBytes = await client.memGet(BASIC_MEMSIZ, BASIC_MEMSIZ + 1)
    const memSiz = memSizBytes[0] | (memSizBytes[1] << 8)
    if (prg.end > memSiz) {
      throw new Error(
        `The program ends at ${formatAddress(prg.end)}, past the BASIC memory limit ` +
          `${formatAddress(memSiz)} (MEMSIZ). Build a smaller program, then start the emulator again.`
      )
    }

    await client.memSet(prg.loadAddress, prg.data)
    await client.memSet(BASIC_VARTAB, Buffer.from([prg.end & 0xff, (prg.end >> 8) & 0xff]))
  }

  /**
   * Wait for the BASIC READY prompt, then type `SYS <runAddress>` and resume.
   *
   * Every monitor command halts VICE, so each failed poll resumes the CPU,
   * gives the ROM/autostart some time and only then reads screen RAM. A memGet
   * in a tight loop would freeze the boot sequence.
   */
  private async readyAndSys(client: ViceSessionClient, runAddress: number): Promise<void> {
    const deadline = Date.now() + READY_TIMEOUT_MS
    let ready = false

    while (Date.now() < deadline) {
      await client.run()
      await delay(READY_POLL_MS)
      const screen = await client.memGet(READY_SCREEN_START, READY_SCREEN_END)
      if (screen.includes(READY_SCREEN_MARKER)) {
        ready = true
        break
      }
    }

    if (!ready) throw new Error(READY_TIMEOUT_MESSAGE)

    await client.keyboardFeed(`sys ${runAddress}\n`)
    await client.run()
    this.sysInjected = true
  }

  private requireClient(): ViceSessionClient {
    if (!this.client || this.state === 'idle' || this.state === 'error') {
      throw new Error(NO_SESSION_MESSAGE)
    }
    return this.client
  }

  private attachClient(client: ViceSessionClient): void {
    // One real stop is a `stopped` event plus, when a checkpoint was hit, a
    // `breakpointHit` event. Both used to call handleStop, emitting two stopped
    // states for one logical stop. Suppress the companion event that the client
    // emits synchronously right after `stopped`. VICE does not guarantee the
    // order of those two frames, so this timing-based pairing is best-effort;
    // the per-stop stopEpoch below still guarantees run() cannot overwrite a
    // stop that was applied first.
    let stoppedJustEmitted = false
    client.on('stopped', (event: { registers?: ViceRegisterMap }) => {
      stoppedJustEmitted = true
      void this.handleStop(client, event.registers)
      queueMicrotask(() => {
        stoppedJustEmitted = false
      })
    })
    client.on('breakpointHit', () => {
      if (stoppedJustEmitted) return
      void this.handleStop(client)
    })
    client.on('resumed', () => {
      if (this.client !== client) return
      if (this.state !== 'running') this.setState('running')
    })
    client.on('disconnected', (event: { reason: string }) => {
      void this.handleDisconnected(client, event.reason)
    })
  }

  /**
   * VICE halts on every monitor command. Apply a stopped state with the best
   * registers available, falling back to a register read when the 0x31 and
   * 0x62 frames were split across TCP chunks and the event carried none.
   */
  private async handleStop(client: ViceSessionClient, registers?: ViceRegisterMap): Promise<void> {
    if (this.client !== client) return
    // Record the stop before any await: run() may resume while this handler is
    // still fetching registers, and it must not overwrite the newer stop.
    this.stopEpoch += 1
    if (this.quietStops > 0) return

    let next = registers && Object.keys(registers).length > 0 ? registers : undefined
    if (!next) next = await this.safeGetRegisters(client)
    if (this.client !== client) return
    this.setState('stopped', { registers: next ?? this.lastRegisters })
  }

  private async handleDisconnected(client: ViceSessionClient, reason: string): Promise<void> {
    if (this.client !== client) return
    if (this.stopping) return

    const child = this.child
    this.client = undefined
    this.child = undefined
    this.checkpoint = undefined
    this.breakpoints = []
    this.watchpoints = []
    this.sysInjected = false
    this.basicRunPending = false
    if (child) await terminateChild(child)

    // Keep the UI in a stopped state (Review Focus #5) but tell the user what
    // happened. With no client, a later start() spawns a fresh emulator.
    this.setState('stopped', {
      error: `VICE disconnected (${reason}). Start the emulator again.`
    })
  }

  private async safeGetRegisters(client: ViceSessionClient): Promise<ViceRegisterMap | undefined> {
    try {
      const registers = await client.getRegisters()
      return registers
    } catch {
      return undefined
    }
  }

  private async cleanup(
    client: ViceSessionClient | undefined,
    child: ChildProcess | undefined,
    quit: boolean
  ): Promise<void> {
    this.stopping = true
    try {
      if (quit && client) {
        await client.quit().catch(() => undefined)
      }
    } finally {
      this.stopping = false
    }

    if (child) await terminateChild(child)
    if (this.client === client) this.client = undefined
    if (this.child === child) this.child = undefined
  }

  private fail(message: string): Error {
    this.setState('error', { error: message })
    return new Error(message)
  }

  private setState(
    state: ViceSessionState,
    extra: { registers?: ViceRegisterMap; screenshot?: string; error?: string } = {}
  ): void {
    this.state = state
    if (extra.registers) this.lastRegisters = extra.registers
    if (extra.screenshot) this.lastScreenshot = extra.screenshot
    if (extra.error !== undefined) this.lastError = extra.error
    this.broadcast(true)
  }

  /**
   * Broadcast a list-only change. The state did not change, so this payload
   * deliberately omits registers and the screenshot: clients still receive
   * the updated breakpoint/watchpoint lists without refetching debugger memory
   * for an unchanged stop.
   */
  private broadcastMetadata(): void {
    this.broadcast(false)
  }

  private broadcast(includeDetails: boolean): void {
    const payload: ViceStateEvent = {
      state: this.state,
      breakpoints: this.breakpoints.map((breakpoint) => ({ ...breakpoint })),
      watchpoints: this.watchpoints.map((watchpoint) => ({ ...watchpoint }))
    }
    if (includeDetails) {
      if (this.lastRegisters) payload.registers = this.lastRegisters
      if (this.lastScreenshot) payload.screenshot = this.lastScreenshot
    }
    if (this.lastError) payload.error = this.lastError
    this.emit(VICE_SESSION_EVENT, payload)
  }
}
