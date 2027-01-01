// SPDX-License-Identifier: GPL-3.0-or-later
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { TINY_PNG_BASE64 } from '../../tests/helpers/tinyPng'
import { ArtifactStore } from './artifacts'
import {
  ViceControl,
  type ControlFrameAdvanceObservation,
  type ControlJoystickBeforeObservation,
  type ControlJoystickFailureObservation,
  type ControlJoystickObservation
} from './control'
import type { ViceSession } from './session'

const tempRoots: string[] = []
afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const memoryByte = (address: number): number => (address * 7 + 3) & 0xff

class FakeControlSession extends EventEmitter {
  state: 'idle' | 'running' | 'stopped' = 'stopped'
  runningBuild: unknown
  lastOptions = { machine: 'c64', videoStandard: 'pal' }
  readonly textAvailable = true
  readonly calls: Array<{ name: string; args: unknown[] }> = []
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
  foreignStopOnResume: number | undefined
  foreignStop = { checkpoint: 77, pc: 0x0832 }
  private resumeCalls = 0
  private nextCheckpoint = 10
  private pendingStop:
    | ((stop: {
        pc: number
        checkpoint?: number
        registers: Record<string, number>
        seq: number
        cause: 'checkpoint'
        source: string
      }) => void)
    | undefined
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
    return Array.from({ length: end - start + 1 }, (_value, index) =>
      memoryByte(start + index)
    )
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

  async createInternalCheckpoint(
    owner: string,
    options: { start: number; end: number }
  ): Promise<number> {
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

function makeControl(): { session: FakeControlSession; control: ViceControl; root: string } {
  const root = mkdtempSync(join(tmpdir(), 'cs-control-'))
  tempRoots.push(root)
  const session = new FakeControlSession()
  const store = new ArtifactStore({
    projectDir: join(root, 'project'),
    root: join(root, 'artifacts'),
    projectWrite: false
  })
  const control = new ViceControl({
    session: session as unknown as ViceSession,
    artifacts: store,
    machine: 'c64',
    videoStandard: 'PAL'
  })
  return { session, control, root }
}

describe('ViceControl joystick observer hooks', () => {
  test('calls onBeforeJoystick after validation and before any device write or frame advance', async () => {
    const { session, control } = makeControl()
    const order: string[] = []
    let callsAtHook = -1
    let beforeEvent: ControlJoystickBeforeObservation | undefined
    let successEvent: ControlJoystickObservation | undefined
    const failures: ControlJoystickFailureObservation[] = []
    const advances: ControlFrameAdvanceObservation[] = []
    control.setInputObserver({
      onBeforeJoystick: (event) => {
        beforeEvent = event
        callsAtHook = session.calls.length
        order.push('before')
      },
      onJoystick: (event) => {
        successEvent = event
        order.push('success')
      },
      onJoystickFailure: (event) => {
        failures.push(event)
        order.push('failure')
      },
      onFrameAdvance: (event) => {
        advances.push(event)
        order.push('frame')
      }
    })

    const result = await control.joystick({ port: 2, action: 'press', frames: 1, fire: true })
    expect(result.mask).toBe(16)
    expect(callsAtHook).toBe(0)
    expect(beforeEvent).toEqual({ port: 2, action: 'press', mask: 16, frames: 1, frameBefore: 0 })
    expect(order[0]).toBe('before')
    expect(order.at(-1)).toBe('success')
    expect(advances).toEqual([])
    expect(failures).toEqual([])
    expect(successEvent).toMatchObject({
      port: 2,
      action: 'press',
      mask: 16,
      frames: 1,
      frameBefore: 0,
      frameAfter: 1
    })
    expect(session.joyportWrites[0]).toEqual({ port: 2, value: ~16 & 0x1f })
    expect(session.joyportWrites.at(-1)).toEqual({ port: 2, value: 0x1f })
    expect(control.frame).toBe(1)
  })

  test('a throwing pre-input hook aborts before any joystick side effect or success callback', async () => {
    const { session, control } = makeControl()
    const successes: unknown[] = []
    const failures: unknown[] = []
    control.setInputObserver({
      onBeforeJoystick: () => {
        throw new Error('same-frame input rejected')
      },
      onJoystick: (event) => {
        successes.push(event)
      },
      onJoystickFailure: (event) => {
        failures.push(event)
      }
    })
    await expect(
      control.joystick({ port: 2, action: 'press', frames: 1, fire: true })
    ).rejects.toThrow('same-frame input rejected')
    expect(session.calls).toEqual([])
    expect(session.joyportWrites).toEqual([])
    expect(successes).toEqual([])
    expect(failures).toEqual([])
    expect(control.frame).toBe(0)
    expect(session.state).toBe('stopped')
  })

  test('validation errors do not invoke the pre-input hook or touch the session', async () => {
    const { session, control } = makeControl()
    const hooks: unknown[] = []
    control.setInputObserver({ onBeforeJoystick: (event) => hooks.push(event) })
    await expect(control.joystick({ port: 3 as 1, action: 'set' })).rejects.toThrow(/port/i)
    await expect(control.joystick({ port: 2, action: 'press' })).rejects.toThrow(/frames/i)
    expect(hooks).toEqual([])
    expect(session.calls).toEqual([])
    expect(session.joyportWrites).toEqual([])
  })

  test('partial press with a foreign breakpoint neutralizes, invalidates, and does not report success', async () => {
    const { session, control } = makeControl()
    session.foreignStopOnResume = 1
    const successes: unknown[] = []
    const failures: ControlJoystickFailureObservation[] = []
    control.setInputObserver({
      onBeforeJoystick: () => undefined,
      onJoystick: (event) => {
        successes.push(event)
      },
      onJoystickFailure: (event) => {
        failures.push(event)
      }
    })

    await expect(
      control.joystick({ port: 2, action: 'press', frames: 1, fire: true })
    ).rejects.toThrow(/partial advance|breakpoint|checkpoint/i)
    expect(session.joyportWrites[0]).toEqual({ port: 2, value: ~16 & 0x1f })
    expect(session.joyportWrites.at(-1)).toEqual({ port: 2, value: 0x1f })
    expect(session.state).toBe('stopped')
    expect(successes).toEqual([])
    expect(failures).toHaveLength(1)
    expect(failures[0]).toMatchObject({
      port: 2,
      action: 'press',
      frames: 1,
      frameBefore: 0,
      framesAdvanced: 0,
      breakpoint: { checkpoint: 77, pc: 0x0832 }
    })
    expect(String((failures[0]?.error as Error).message)).toMatch(
      /partial advance|breakpoint|checkpoint/i
    )
    expect(control.frame).toBe(0)
    expect(session.calls.filter((call) => call.name === 'run').length).toBeGreaterThan(0)
    expect(session.calls.some((call) => call.name === 'setJoyport')).toBe(true)
  })

  test('failure observer errors are swallowed while the primary partial-press error wins', async () => {
    const { session, control } = makeControl()
    session.foreignStopOnResume = 1
    control.setInputObserver({
      onJoystickFailure: () => {
        throw new Error('observer failure')
      }
    })
    await expect(
      control.joystick({ port: 2, action: 'press', frames: 1, fire: true })
    ).rejects.toThrow(/partial advance|breakpoint|checkpoint/i)
    expect(session.joyportWrites.at(-1)).toEqual({ port: 2, value: 0x1f })
    expect(session.state).toBe('stopped')
  })
})
