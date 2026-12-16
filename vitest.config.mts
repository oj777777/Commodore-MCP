// SPDX-License-Identifier: GPL-3.0-or-later
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    snapshotEnvironment: './src/mcp/tools/spdxSnapshotEnvironment.mjs',
    ...(process.env.MCP_JUNIT_OUTPUT
      ? { reporters: ['default', ['junit', { outputFile: process.env.MCP_JUNIT_OUTPUT }]] }
      : {})
  }
})
