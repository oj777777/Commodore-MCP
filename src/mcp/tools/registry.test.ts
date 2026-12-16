// SPDX-License-Identifier: GPL-3.0-or-later
import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'
import type { ToolPermission } from '../../core/shared/ai'
import { buildToolRegistry } from './registry'

const V1_TOOLS = [
  'build',
  'run',
  'start',
  'stop',
  'file_read',
  'file_write',
  'breakpoint',
  'run_until',
  'step',
  'registers',
  'disassemble',
  'memory_read',
  'memory_write',
  'screen_text',
  'screenshot',
  'type_text',
  'project_open',
  'project_list',
  'search_docs'
] as const

const V2_TOOLS = [
  'cycle_count',
  'frame_advance',
  'screenshot_sequence',
  'sid_audio_record',
  'memory_watchpoint',
  'cpu_profile',
  'snapshot_save',
  'snapshot_load',
  'screen_diff',
  'symbol_lookup',
  'raster_breakpoint',
  'vic_state',
  'sid_state',
  'memory_map',
  'hot_reload',
  'execution_trace',
  'joystick_input',
  'collision_state',
  'pal_ntsc_test',
  'batch_execute',
  'wait_for_condition',
  'assert_memory',
  'capture_region',
  'project_analyze',
  'sprite_viewer',
  'charset_viewer'
] as const

const V3_TOOLS = [
  'gameplay_test',
  'frame_budget',
  'input_replay',
  'raster_heatmap',
  'sprite_conflicts',
  'sid_analyzer',
  'visual_regression',
  'performance_regression',
  'keyboard_matrix',
  'test_report'
] as const

const V3_PERMISSIONS: Record<(typeof V3_TOOLS)[number], ToolPermission> = {
  gameplay_test: 'emulator-control',
  frame_budget: 'emulator-control',
  input_replay: 'read',
  raster_heatmap: 'emulator-control',
  sprite_conflicts: 'emulator-control',
  sid_analyzer: 'emulator-control',
  visual_regression: 'read',
  performance_regression: 'emulator-control',
  keyboard_matrix: 'emulator-control',
  test_report: 'read'
}

const ALL_PERMISSIONS: ReadonlySet<ToolPermission> = new Set([
  'read',
  'write',
  'emulator-control',
  'emulator-write'
])

describe('buildToolRegistry', () => {
  test('contains exactly the 19 v1, 26 v2 and 10 v3 unique tool names', () => {
    const tools = buildToolRegistry()
    const names = tools.map((tool) => tool.name)

    expect(tools).toHaveLength(55)
    expect(new Set(names).size).toBe(55)
    expect(new Set(names)).toEqual(new Set([...V1_TOOLS, ...V2_TOOLS, ...V3_TOOLS]))
    expect(V1_TOOLS).toHaveLength(19)
    expect(V2_TOOLS).toHaveLength(26)
    expect(V3_TOOLS).toHaveLength(10)
  })

  test('registers the ten v3 tools with the expected static permissions', () => {
    const tools = new Map(buildToolRegistry().map((tool) => [tool.name, tool]))
    for (const name of V3_TOOLS) {
      expect(tools.get(name)?.permission, name).toBe(V3_PERMISSIONS[name])
    }
  })

  test('preserves the original 45 tool schemas and permissions', () => {
    const originalNames = new Set<string>([...V1_TOOLS, ...V2_TOOLS])
    const original = buildToolRegistry()
      .filter((tool) => originalNames.has(tool.name))
      .map((tool) => ({
        name: tool.name,
        permission: tool.permission,
        parameters: tool.parameters
      }))
      .sort((left, right) => left.name.localeCompare(right.name))

    expect(original).toHaveLength(45)
    expect(original).toMatchSnapshot()
  })

  test('keeps the SPDX header in the registry snapshot', () => {
    const snapshot = readFileSync(
      new URL('./__snapshots__/registry.test.ts.snap', import.meta.url),
      'utf8'
    )
    expect(snapshot.startsWith('// SPDX-License-Identifier: GPL-3.0-or-later\n')).toBe(true)
  })

  test('has no duplicate tool names', () => {
    const names = buildToolRegistry().map((tool) => tool.name)
    const duplicates = names.filter((name, index) => names.indexOf(name) !== index)
    expect(duplicates).toEqual([])
  })

  test('gives every tool an object schema, a terse description and a known permission', () => {
    const tooLong: string[] = []
    for (const tool of buildToolRegistry()) {
      expect(tool.parameters, tool.name).toMatchObject({ type: 'object' })
      expect(tool.parameters.type, tool.name).toBe('object')
      expect(typeof tool.description, tool.name).toBe('string')
      expect(tool.description.trim().length, tool.name).toBeGreaterThan(0)
      if (tool.description.length > 200) tooLong.push(tool.name)
      expect(ALL_PERMISSIONS.has(tool.permission), tool.name).toBe(true)
      expect(typeof tool.parse, tool.name).toBe('function')
      expect(typeof tool.execute, tool.name).toBe('function')
    }
    expect(tooLong).toEqual([])
  })

  test('is deterministic and returns fresh tool instances on every call', () => {
    const first = buildToolRegistry()
    const second = buildToolRegistry()

    expect(first.map((tool) => tool.name)).toEqual(second.map((tool) => tool.name))
    expect(first).not.toBe(second)
    for (const [index, tool] of first.entries()) {
      const other = second[index]
      expect(tool, tool.name).not.toBe(other)
      expect(tool.parameters, tool.name).not.toBe(other.parameters)
    }

    first[0].parameters.mutated = true
    expect(second[0].parameters).not.toHaveProperty('mutated')
  })
})
