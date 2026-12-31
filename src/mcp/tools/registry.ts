// SPDX-License-Identifier: GPL-3.0-or-later
import { assertMemoryTool, batchExecuteTool, waitForConditionTool } from './agent'
import { projectAnalyzeTool } from './analysis'
import { artifactTool } from './artifact'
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
import { memoryChecksumTool, memoryCompareTool } from './memory'
import { palNtscTestTool } from './palNtsc'
import { performanceRegressionTool } from './performanceRegression'
import { projectTools } from './project'
import { rasterHeatmapTool } from './rasterHeatmap'
import { hotReloadTool } from './reload'
import { inputReplayTool } from './replay'
import { runFramesTool } from './runFrames'
import { sidAnalyzerTool } from './sidAnalyzer'
import { sidCompareTool } from './sidCompare'
import { snapshotForkTool } from './snapshotFork'
import { spriteConflictTool } from './spriteConflicts'
import { spriteMuxTool } from './spriteMux'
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
 * Build the complete 62-tool surface (19 v1, 26 v2, 10 v3 and 7 v4 tools) from
 * the per-area factories. Every call returns fresh tool instances so no mutable
 * state is shared between servers.
 */
export interface BuildToolRegistryOptions {
  /** Internal test/sample harness override for deterministic report run ids. */
  reportNewId?: () => string
}

export function buildToolRegistry(options: BuildToolRegistryOptions = {}): McpToolDef[] {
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
    testReportTool(options.reportNewId !== undefined ? { newId: options.reportNewId } : {}),
    memoryChecksumTool(),
    memoryCompareTool(),
    runFramesTool(),
    snapshotForkTool(),
    spriteMuxTool(),
    sidCompareTool(),
    artifactTool()
  ]
  return tools as unknown as McpToolDef[]
}
