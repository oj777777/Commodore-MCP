// SPDX-License-Identifier: GPL-3.0-or-later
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

const ALL_PERMISSIONS: ReadonlySet<ToolPermission> = new Set([
  'read',
  'write',
  'emulator-control',
  'emulator-write'
])

describe('buildToolRegistry', () => {
  test('contains exactly the 19 v1 and 26 v2 unique tool names', () => {
    const tools = buildToolRegistry()
    const names = tools.map((tool) => tool.name)

    expect(tools).toHaveLength(45)
    expect(new Set(names).size).toBe(45)
    expect(new Set(names)).toEqual(new Set([...V1_TOOLS, ...V2_TOOLS]))
    expect(V1_TOOLS).toHaveLength(19)
    expect(V2_TOOLS).toHaveLength(26)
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
