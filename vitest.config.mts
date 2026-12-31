// SPDX-License-Identifier: GPL-3.0-or-later
import { defineConfig } from 'vitest/config'

const junitOutput = process.env.MCP_JUNIT_OUTPUT
const jsonOutput = process.env.MCP_JSON_OUTPUT
const reporters = [
  'default',
  ...(junitOutput ? [['junit', { outputFile: junitOutput }]] : []),
  ...(jsonOutput ? [['json', { outputFile: jsonOutput }]] : [])
]

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'tests/**/*.test.ts'],
    snapshotEnvironment: './src/mcp/tools/spdxSnapshotEnvironment.mjs',
    ...(junitOutput || jsonOutput ? { reporters } : {})
  }
})
