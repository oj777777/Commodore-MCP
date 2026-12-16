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
import { frameBudgetTool } from './frameBudget'
import { gameplayTestTool } from './gameplay'
import { keyboardMatrixTool } from './keyboardMatrix'
import { palNtscTestTool } from './palNtsc'
import { performanceRegressionTool } from './performanceRegression'
import { projectTools } from './project'
import { rasterHeatmapTool } from './rasterHeatmap'
import { hotReloadTool } from './reload'
import { inputReplayTool } from './replay'
import { sidAnalyzerTool } from './sidAnalyzer'
import { spriteConflictTool } from './spriteConflicts'
import { testReportTool } from './testReport'
import { visualRegressionTool } from './visualRegression'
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
 * Build the complete 3.0.0 tool surface (19 v1, 26 v2 and 10 v3 tools) from the
 * per-area factories. Every call returns fresh tool instances so no mutable
 * state is shared between servers.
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
    charsetViewerTool(),
    gameplayTestTool(),
    frameBudgetTool(),
    inputReplayTool(),
    rasterHeatmapTool(),
    spriteConflictTool(),
    sidAnalyzerTool(),
    visualRegressionTool(),
    performanceRegressionTool(),
    keyboardMatrixTool(),
    testReportTool()
  ]
  return tools as unknown as McpToolDef[]
}
