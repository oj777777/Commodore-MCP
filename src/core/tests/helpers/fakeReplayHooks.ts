// SPDX-License-Identifier: GPL-3.0-or-later
// T0 shared fixture (Agent B). Assumed copy destination:
//   src/core/tests/helpers/fakeReplayHooks.ts
// Compact fault-injection helpers for new replay/control tests. Agent A may
// adapt field names to the final ReplayRuntime/control observer signatures.
import { Buffer } from 'node:buffer'
import { EventEmitter } from 'node:events'
import type { ReplayRuntime } from '../../main/vice/replay'
import type { ControlJoystickObservation, TimingSnapshot } from '../../main/vice/control'
import { tinyPng, TINY_PNG_BASE64 } from './tinyPng'

export const FIXTURE_MEMORY_BYTE = (address: number): number => (address * 7 + 3) & 0xff

export interface FakeReplayCall {
  name: string
  args: unknown[]
}

export interface FakeReplayRuntimeOptions {
  screenshot?: 'valid' | 'invalid' | 'empty' | 'throw' | Buffer
  memory?: (start: number, end: number) => number[] | Promise<number[]>
  registers?:
    | Record<string, number>
    | (() => Record<string, number> | Promise<Record<string, number>>)
  advanceFrames?: (count: number, state: { frame: number }) => void | Promise<void>
  releaseInputs?: () => void | Promise<void>
  initialFrame?: number
}

export function createFakeReplayRuntime(options: FakeReplayRuntimeOptions = {}): {
  runtime: ReplayRuntime
  calls: FakeReplayCall[]
  state: { frame: number; advanced: number; joystick: Record<number, number> }
} {
  const calls: FakeReplayCall[] = []
  const state = { frame: options.initialFrame ?? 0, advanced: 0, joystick: {} as Record<number, number> }
  const memoryBytes = (start: number, end: number): number[] =>
    Array.from({ length: end - start + 1 }, (_value, index) => FIXTURE_MEMORY_BYTE(start + index))
  const runtime: ReplayRuntime = {
    async applyJoystick(port, action, mask) {
      calls.push({ name: 'applyJoystick', args: [port, action, mask] })
      if (action === 'release' || mask === 0) delete state.joystick[port]
      else state.joystick[port] = mask
    },
    async advanceFrames(count) {
      calls.push({ name: 'advanceFrames', args: [count] })
      if (options.advanceFrames) await options.advanceFrames(count, state)
      else {
        state.frame += count
        state.advanced += count
      }
    },
    async readMemory(start, end) {
      calls.push({ name: 'readMemory', args: [start, end] })
      const bytes = options.memory
        ? await options.memory(start, end)
        : memoryBytes(start, end)
      return Buffer.from(bytes)
    },
    async registers() {
      calls.push({ name: 'registers', args: [] })
      if (typeof options.registers === 'function') return options.registers()
      return options.registers ?? { PC: 0x0801, A: 7 }
    },
    async screenshot(cropMode) {
      calls.push({ name: 'screenshot', args: [cropMode] })
      if (options.screenshot === 'throw') throw new Error('screenshot failed')
      if (options.screenshot === 'empty') return Buffer.alloc(0)
      if (options.screenshot === 'invalid') return Buffer.from('PNG')
      if (Buffer.isBuffer(options.screenshot)) return options.screenshot
      return tinyPng()
    },
    async releaseInputs() {
      calls.push({ name: 'releaseInputs', args: [] })
      state.joystick = {}
      if (options.releaseInputs) await options.releaseInputs()
    }
  }
  return { runtime, calls, state }
}

/** Actual evidence with no screen/register/memory fields: strict compare must mismatch. */
export function missingActualEvidence(frame = 0): {
  frame: number
  memory: Array<{ start: number; end: number; sha256: string }>
} {
  return { frame, memory: [] }
}

/** Malformed-capture runtime factories: each must throw/fail closed, never pass. */
export function malformedCaptureRuntimes(): Array<{ name: string; runtime: ReplayRuntime }> {
  const shortMemory = createFakeReplayRuntime({ memory: () => [1, 2, 3] }).runtime
  const invalidPng = createFakeReplayRuntime({ screenshot: 'invalid' }).runtime
  const emptyPng = createFakeReplayRuntime({ screenshot: 'empty' }).runtime
  const throwingScreenshot = createFakeReplayRuntime({ screenshot: 'throw' }).runtime
  const nonFiniteRegister = createFakeReplayRuntime({
    registers: { PC: 0x0801, A: Number.NaN }
  }).runtime
  const missingRegister = createFakeReplayRuntime({ registers: { PC: 0x0801 } }).runtime
  return [
    { name: 'short-memory', runtime: shortMemory },
    { name: 'invalid-png', runtime: invalidPng },
    { name: 'empty-png', runtime: emptyPng },
    { name: 'screenshot-throw', runtime: throwingScreenshot },
    { name: 'non-finite-register', runtime: nonFiniteRegister },
    { name: 'missing-register', runtime: missingRegister }
  ]
}

export function makeTimingSnapshot(overrides: Partial<TimingSnapshot> = {}): TimingSnapshot {
  return {
    cycles: 0,
    frame: 0,
    rasterLine: 250,
    rasterCycle: 0,
    videoStandard: 'PAL',
    cyclesPerLine: 63,
    linesPerFrame: 312,
    frameBoundaryLine: 250,
    atFrameBoundary: true,
    ...overrides
  }
}

/** Fake FrameAdvanceResult for joystick press partial/foreign-breakpoint tests. */
export function partialPressAdvance(frames: number, framesAdvanced = 1): {
  completed: false
  from: TimingSnapshot
  to: TimingSnapshot
  framesAdvanced: number
  cyclesDelta: number
  cyclesPerFrame: null
  boundaryLine: number
  breakpoint: { checkpoint: number; pc: number }
} {
  return {
    completed: false,
    from: makeTimingSnapshot({ frame: 0 }),
    to: makeTimingSnapshot({ frame: framesAdvanced }),
    framesAdvanced,
    cyclesDelta: framesAdvanced * 19656,
    cyclesPerFrame: null,
    boundaryLine: 250,
    breakpoint: { checkpoint: 77, pc: 0x0832 }
  }
}

/**
 * Minimal EventEmitter fake session for real ViceControl tests (joystick
 * rollback, same-frame observer ordering, raster/frame stepping). It models
 * two checkpoint stops per frame (boundary-1 then boundary), the stopwatch text
 * command, JOYPORT resources and user-visible joystick writes.
 */
export class FakeControlSession extends EventEmitter {
  state: 'idle' | 'running' | 'stopped' = 'stopped'
  runningBuild: unknown
  lastOptions = { machine: 'c64', videoStandard: 'pal' }
  readonly textAvailable = true
  readonly calls: FakeReplayCall[] = []
  readonly joyportWrites: Array<{ port: 1 | 2; value: number }> = []
  readonly checkpoints = new Map<number, { owner: string; start: number; end: number }>()
  readonly conditions = new Map<number, string>()
  readonly resources = new Map<string, { value: number; type: 0 | 1 }>()
  readonly registersValue: Record<string, number> = {
    PC: 0x0832,
    A: 0x42,
    X: 0x24,
    Y: 0x7e,
    SP: 0xf7,
    FL: 0x04,
    LIN: 250,
    CYC: 1
  }
  cycles = 0
  /** Trigger a foreign stop on the Nth resume after arming (1-based). */
  foreignStopOnResume: number | undefined
  foreignStop: { checkpoint: number; pc: number } = { checkpoint: 77, pc: 0x0832 }
  private resumeCalls = 0
  private nextCheckpoint = 10
  private pendingStop: ((stop: {
    pc: number
    checkpoint?: number
    registers: Record<string, number>
    seq: number
    cause: 'checkpoint'
    source: string
  }) => void) | undefined
  private activeConditionCheckpoint: number | undefined
  private stopSeq = 0
  readonly textClient = {
    command: async (command: string): Promise<string> => {
      this.calls.push({ name: 'textCommand', args: [command] })
      if (command === 'stopwatch') return `Stopwatch: ${this.cycles}`
      if (command === 'stopwatch reset') {
        this.cycles = 0
        return ''
      }
      return ''
    }
  }

  get live(): boolean {
    return this.state !== 'idle'
  }

  async stop(): Promise<void> {
    this.state = 'idle'
  }

  async registers(): Promise<Record<string, number>> {
    this.calls.push({ name: 'registers', args: [] })
    return { ...this.registersValue }
  }

  async readMemory(start: number, end: number): Promise<number[]> {
    this.calls.push({ name: 'readMemory', args: [start, end] })
    return Array.from({ length: end - start + 1 }, (_value, index) => FIXTURE_MEMORY_BYTE(start + index))
  }

  async refreshScreenshot(options?: { crop?: string }): Promise<string> {
    this.calls.push({ name: 'refreshScreenshot', args: [options] })
    return `data:image/png;base64,${TINY_PNG_BASE64}`
  }

  async getResource(name: string): Promise<{ value: number; type: 0 | 1 }> {
    this.calls.push({ name: 'getResource', args: [name] })
    return this.resources.get(name) ?? { value: 1, type: 1 }
  }

  async setResource(name: string, value: string | number, type: 0 | 1 = 1): Promise<void> {
    this.calls.push({ name: 'setResource', args: [name, value, type] })
    this.resources.set(name, { value: Number(value), type })
  }

  async setJoyport(port: 1 | 2, value: number): Promise<void> {
    this.joyportWrites.push({ port, value })
    this.calls.push({ name: 'setJoyport', args: [port, value] })
  }

  async createInternalCheckpoint(owner: string, options: { start: number; end: number }): Promise<number> {
    const id = this.nextCheckpoint++
    this.checkpoints.set(id, { owner, start: options.start, end: options.end })
    return id
  }

  async deleteInternalCheckpoint(id: number, owner: string): Promise<void> {
    const record = this.checkpoints.get(id)
    if (!record || record.owner !== owner) throw new Error(`bad internal checkpoint ${id}`)
    this.checkpoints.delete(id)
    this.conditions.delete(id)
    if (this.activeConditionCheckpoint === id) this.activeConditionCheckpoint = undefined
  }

  async setCondition(checkpoint: number, expression: string): Promise<void> {
    this.conditions.set(checkpoint, expression)
    const match = /RL == \$([0-9a-f]+)/i.exec(expression)
    if (match) {
      this.activeConditionCheckpoint = checkpoint
      const line = Number.parseInt(match[1] as string, 16)
      this.registersValue.LIN = line
      this.calls.push({ name: 'setCondition', args: [checkpoint, expression, line] })
    }
  }

  async waitForStop(): Promise<{
    pc: number
    checkpoint?: number
    registers: Record<string, number>
    seq: number
    cause: 'checkpoint'
    source: string
  }> {
    return new Promise((resolve) => {
      this.pendingStop = resolve
    })
  }

  async run(): Promise<void> {
    this.calls.push({ name: 'run', args: [] })
    const resolve = this.pendingStop
    this.pendingStop = undefined
    if (!resolve) return
    this.resumeCalls += 1
    this.cycles += 100
    if (this.foreignStopOnResume !== undefined && this.resumeCalls >= this.foreignStopOnResume) {
      this.registersValue.PC = this.foreignStop.pc
      this.state = 'stopped'
      resolve({
        pc: this.foreignStop.pc,
        checkpoint: this.foreignStop.checkpoint,
        registers: { ...this.registersValue },
        seq: ++this.stopSeq,
        cause: 'checkpoint',
        source: 'user-checkpoint'
      })
      return
    }
    const checkpoint = this.activeConditionCheckpoint
    this.state = 'stopped'
    resolve({
      pc: this.registersValue.PC as number,
      ...(checkpoint !== undefined ? { checkpoint } : {}),
      registers: { ...this.registersValue },
      seq: ++this.stopSeq,
      cause: 'checkpoint',
      source: 'target-checkpoint'
    })
  }

  async step(): Promise<void> {
    this.calls.push({ name: 'step', args: [] })
  }
}

export const tinyPngBytes = (): Buffer => Buffer.from(TINY_PNG_BASE64, 'base64')
export type { ControlJoystickObservation }
