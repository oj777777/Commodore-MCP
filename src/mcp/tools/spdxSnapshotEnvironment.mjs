// SPDX-License-Identifier: GPL-3.0-or-later
import { VitestSnapshotEnvironment } from 'vitest/runtime'

/** Adds the repository SPDX header to Vitest's generated snapshot file header. */
class SpdxSnapshotEnvironment extends VitestSnapshotEnvironment {
  // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
  getHeader() {
    return `// SPDX-License-Identifier: GPL-3.0-or-later\n${super.getHeader()}`
  }
}

export default new SpdxSnapshotEnvironment()
