import { beforeEach, describe, expect, test, vi } from 'vitest'
import { resolveI18nSnapshot } from '#/shared/i18n/snapshot.ts'
import type * as ServerInvalidationModule from '#/shared/server-invalidation.ts'

const mocks = vi.hoisted(() => ({
  publishSettingsInvalidation: vi.fn(),
  setServerFetchIntervalSec: vi.fn(),
  updateUserSettings: vi.fn(),
  settingsInvalidationScopesForPrefsPatch: vi.fn(),
}))

vi.mock('#/server/realtime/invalidation-broker.ts', () => ({
  publishSettingsInvalidation: mocks.publishSettingsInvalidation,
}))

vi.mock('#/server/settings/source.ts', () => ({
  setServerFetchIntervalSec: mocks.setServerFetchIntervalSec,
  updateUserSettings: mocks.updateUserSettings,
}))

vi.mock('#/shared/server-invalidation.ts', async () => {
  const actual = await vi.importActual<typeof ServerInvalidationModule>('#/shared/server-invalidation.ts')
  return {
    ...actual,
    settingsInvalidationScopesForPrefsPatch: mocks.settingsInvalidationScopesForPrefsPatch,
  }
})

describe('settings command handlers', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  test('returns authoritative i18n snapshot together with updated prefs for language writes', async () => {
    const updatedSettings = {
      lang: 'ja',
      theme: 'auto',
      colorTheme: 'macos',
      fetchIntervalSec: 120,
      terminalNotificationsEnabled: false,
      shortcutsDisabled: false,
    } as const
    const i18nSnapshot = resolveI18nSnapshot('ja', 'ja-JP,ja;q=0.9,en;q=0.8')
    mocks.updateUserSettings.mockResolvedValue(updatedSettings)
    mocks.settingsInvalidationScopesForPrefsPatch.mockReturnValue(['i18n'])
    const { handleUpdateUserSettings } = await import('#/server/settings/write-paths.ts')

    await expect(
      handleUpdateUserSettings({ prefs: { lang: 'ja' } }, { acceptLanguage: 'ja-JP,ja;q=0.9,en;q=0.8' }),
    ).resolves.toEqual({
      ok: true,
      prefs: updatedSettings,
      i18n: i18nSnapshot,
    })
    expect(mocks.publishSettingsInvalidation).toHaveBeenCalledWith(['i18n'])
  })

  test('schema rejects malformed fetch interval at the perimeter', async () => {
    const { SETTINGS_PROCEDURE_SCHEMAS } = await import('#/shared/procedure-schemas.ts')
    const { parseHttpInput } = await import('#/server/common/http-validate.ts')
    expect(() => parseHttpInput(SETTINGS_PROCEDURE_SCHEMAS.fetchInterval, { sec: '5m' })).toThrow()
  })
})
