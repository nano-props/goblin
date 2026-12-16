import { describe, expect, test } from 'vitest'
import {
  buildRuntimeSettingsSnapshot,
  buildSettingsSnapshot,
  runtimeSettingsSnapshotFromSettingsSnapshot,
} from '#/shared/settings-snapshot.ts'

const prefs = {
  lang: 'ja' as const,
  theme: 'dark' as const,
  colorTheme: 'github' as const,
  fetchIntervalSec: 300,
  terminalNotificationsEnabled: true,
  shortcutsDisabled: true,
}

describe('settings snapshot partitions', () => {
  test('builds runtime settings without workspace restore state', () => {
    expect(buildRuntimeSettingsSnapshot({ prefs })).toEqual({
      ...prefs,
    })
  })

  test('keeps workspace restore state out of the settings snapshot', () => {
    const snapshot = buildSettingsSnapshot({
      prefs,
      workspaceSettings: [],
    })

    expect(runtimeSettingsSnapshotFromSettingsSnapshot(snapshot)).toEqual(prefs)
    expect(snapshot).not.toHaveProperty('session')
    expect(snapshot).not.toHaveProperty('workspace')
  })
})
