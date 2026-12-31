// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test } from 'vitest'
import { runCli, sampleReportRunId } from './cli-runner'

function captureIo(): {
  io: { stdout: (text: string) => void; stderr: (text: string) => void }
  stdout: () => string
  stderr: () => string
} {
  let out = ''
  let err = ''
  return {
    io: {
      stdout: (text) => {
        out += text
      },
      stderr: (text) => {
        err += text
      }
    },
    stdout: () => out,
    stderr: () => err
  }
}

describe('sample report run id environment override', () => {
  test('reads only a non-empty COMMODORE_MCP_SAMPLE_REPORT_RUN_ID and ignores legacy names', () => {
    const legacyKey = ['COMMODORE', 'STUDIO', 'SAMPLE_REPORT_RUN_ID'].join('_')
    expect(sampleReportRunId({})).toBeUndefined()
    expect(sampleReportRunId({ COMMODORE_MCP_SAMPLE_REPORT_RUN_ID: '' })).toBeUndefined()
    expect(
      sampleReportRunId({ COMMODORE_MCP_SAMPLE_REPORT_RUN_ID: 'orbit-scoop-v4-sample' })
    ).toBe('orbit-scoop-v4-sample')
    expect(sampleReportRunId({ [legacyKey]: 'legacy-run-id' })).toBeUndefined()
    expect(
      sampleReportRunId({
        [legacyKey]: 'legacy-run-id',
        COMMODORE_MCP_SAMPLE_REPORT_RUN_ID: 'orbit-scoop-v4-sample'
      })
    ).toBe('orbit-scoop-v4-sample')
  })
})

describe('init --json parse failures', () => {
  test.each([
    ['unknown machine', ['init', '--machine', 'amiga', '--json'], /Unknown machine/],
    ['unknown flag after --json', ['init', '--json', '--bogus'], /Unknown option/],
    ['unknown flag before --json', ['init', '--bogus', '--json'], /Unknown option/],
    ['missing value before --json', ['init', '--machine', '--json'], /--machine needs a value/],
    ['missing value after --json', ['init', '--json', '--machine'], /--machine needs a value/],
    ['serve-only option', ['init', '--project', '/tmp/other', '--yes', '--json'], /--project/],
    [
      'artifact-dir option',
      ['init', '--artifact-dir', '/tmp/artifacts', '--yes', '--json'],
      /--artifact-dir is only valid for serve and doctor, not init/
    ]
  ])('emits one stable JSON failure object for %s', async (_name, args, message) => {
    const capture = captureIo()
    const code = await runCli(args, capture.io)
    expect(code).toBe(1)
    const stdout = capture.stdout()
    expect(stdout.endsWith('\n')).toBe(true)
    const parsed = JSON.parse(stdout)
    expect(parsed).toEqual({
      schemaVersion: 1,
      command: 'init',
      ok: false,
      error: expect.stringMatching(message)
    })
    expect(stdout).toBe(`${JSON.stringify(parsed, null, 2)}\n`)
    expect(capture.stderr()).toMatch(message)
  })

  test('non-init parse failures stay plain stderr errors with empty stdout', async () => {
    const capture = captureIo()
    await expect(runCli(['frobnicate', '--json'], capture.io)).rejects.toThrow(/Unknown command/)
    expect(capture.stdout()).toBe('')
    expect(capture.stderr()).toBe('')
  })
})

describe('doctor --json parse failures', () => {
  test.each([
    ['unknown machine', ['doctor', '--machine', 'amiga', '--json'], /Unknown machine/],
    ['unknown flag after --json', ['doctor', '--json', '--bogus'], /Unknown option/],
    ['unknown flag before --json', ['doctor', '--bogus', '--json'], /Unknown option/],
    ['missing value before --json', ['doctor', '--project', '--json'], /--project needs a value/],
    ['missing value after --json', ['doctor', '--json', '--project'], /--project needs a value/],
    ['init-only option', ['doctor', '--yes', '--json'], /--yes/],
    ['serve-only option', ['doctor', '--headless', '--json'], /--headless/],
    ['positional target', ['doctor', 'some-dir', '--json'], /positional|--project/i]
  ])('emits one stable JSON failure object for %s', async (_name, args, message) => {
    const capture = captureIo()
    const code = await runCli(args, capture.io)
    expect(code).toBe(1)
    const stdout = capture.stdout()
    expect(stdout.endsWith('\n')).toBe(true)
    const parsed = JSON.parse(stdout)
    expect(parsed).toEqual({
      schemaVersion: 1,
      command: 'doctor',
      ok: false,
      error: expect.stringMatching(message)
    })
    expect(stdout).toBe(`${JSON.stringify(parsed, null, 2)}\n`)
    expect(capture.stderr()).toMatch(message)
  })

  test('non-json doctor parse failures keep the plain reject path', async () => {
    const capture = captureIo()
    await expect(runCli(['doctor', '--bogus'], capture.io)).rejects.toThrow(/Unknown option/)
    expect(capture.stdout()).toBe('')
    expect(capture.stderr()).toBe('')
  })
})
