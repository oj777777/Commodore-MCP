// SPDX-License-Identifier: GPL-3.0-or-later

/** Update feed the app follows. `beta` opts into pre-releases. */
export type UpdateChannel = 'stable' | 'beta'

/** Non-secret application settings shared by the main and client processes. */
export interface AppSettings {
  onboardingComplete: boolean
  updateChannel: UpdateChannel
  lastUpdateCheck: string | null
}

export const DEFAULT_APP_SETTINGS: AppSettings = {
  onboardingComplete: false,
  updateChannel: 'stable',
  lastUpdateCheck: null
}
