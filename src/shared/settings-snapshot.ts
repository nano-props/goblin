import type { WorkspaceSettingsEntry } from '#/shared/workspace-settings.ts'
import type { RuntimeSettingsSnapshot, SettingsSnapshot } from '#/shared/api-types.ts'
import type { UserSettings } from '#/shared/settings.ts'

export function buildRuntimeSettingsSnapshot(input: { prefs: UserSettings }): RuntimeSettingsSnapshot {
  return {
    lang: input.prefs.lang,
    theme: input.prefs.theme,
    colorTheme: input.prefs.colorTheme,
    fetchIntervalSec: input.prefs.fetchIntervalSec,
    terminalNotificationsEnabled: input.prefs.terminalNotificationsEnabled,
    shortcutsDisabled: input.prefs.shortcutsDisabled,
  }
}

export function buildSettingsSnapshot(input: {
  prefs: UserSettings
  workspaceSettings: WorkspaceSettingsEntry[]
}): SettingsSnapshot {
  return {
    ...buildRuntimeSettingsSnapshot({
      prefs: input.prefs,
    }),
    workspaceSettings: input.workspaceSettings,
  }
}

export function runtimeSettingsSnapshotFromSettingsSnapshot(
  snapshot: Pick<
    SettingsSnapshot,
    'lang' | 'theme' | 'colorTheme' | 'fetchIntervalSec' | 'terminalNotificationsEnabled' | 'shortcutsDisabled'
  >,
): RuntimeSettingsSnapshot {
  return {
    lang: snapshot.lang,
    theme: snapshot.theme,
    colorTheme: snapshot.colorTheme,
    fetchIntervalSec: snapshot.fetchIntervalSec,
    terminalNotificationsEnabled: snapshot.terminalNotificationsEnabled,
    shortcutsDisabled: snapshot.shortcutsDisabled,
  }
}
