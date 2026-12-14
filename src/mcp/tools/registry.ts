// SPDX-License-Identifier: GPL-3.0-or-later
import { assertMemoryTool, batchExecuteTool, waitForConditionTool } from './agent'
import { projectAnalyzeTool } from './analysis'
import { sidAudioRecordTool } from './audio'
import { buildTools } from './build'
import {
  captureRegionTool,
  joystickInputTool,
  screenDiffTool,
  screenshotSequenceTool
} from './capture'
import { docsTools } from './docs'
import { emulatorTools } from './emulator'
import { fileTools } from './file'
import { palNtscTestTool } from './palNtsc'
import { projectTools } from './project'
import { hotReloadTool } from './reload'
import { snapshotLoadTool, snapshotSaveTool } from './snapshot'
import {
  collisionStateTool,
  memoryMapTool,
  sidStateTool,
  symbolLookupTool,
  vicStateTool
} from './state'
import {
  cpuProfileTool,
  cycleCountTool,
  executionTraceTool,
  frameAdvanceTool,
  memoryWatchpointTool,
  rasterBreakpointTool
} from './timing'
import type { McpToolDef } from './types'
import { charsetViewerTool, spriteViewerTool } from './viewers'

/**
 * Build the complete v2 tool surface from the per-area factories. Every call
 * returns fresh tool instances so no mutable state is shared between servers.
 */
export function buildToolRegistry(): McpToolDef[] {
  const tools = [
    ...projectTools(),
    ...fileTools(),
    ...docsTools(),
    ...buildTools(),
    ...emulatorTools(),
    cycleCountTool(),
    frameAdvanceTool(),
    screenshotSequenceTool(),
    sidAudioRecordTool(),
    memoryWatchpointTool(),
    cpuProfileTool(),
    snapshotSaveTool(),
    snapshotLoadTool(),
    screenDiffTool(),
    symbolLookupTool(),
    rasterBreakpointTool(),
    vicStateTool(),
    sidStateTool(),
    memoryMapTool(),
    hotReloadTool(),
    executionTraceTool(),
    joystickInputTool(),
    collisionStateTool(),
    palNtscTestTool(),
    batchExecuteTool(),
    waitForConditionTool(),
    assertMemoryTool(),
    captureRegionTool(),
    projectAnalyzeTool(),
    spriteViewerTool(),
    charsetViewerTool()
  ]
  return tools as unknown as McpToolDef[]
}
