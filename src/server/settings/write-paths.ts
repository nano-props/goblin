import { publishSettingsInvalidation } from '#/server/realtime/invalidation-broker.ts'
import {
  setServerFetchIntervalSec,
  setServerWorkspaceExternalAppRecent,
  updateUserSettings,
} from '#/server/settings/source.ts'
import { resolveI18nSnapshot } from '#/shared/i18n/snapshot.ts'
import type { WorkspaceSettingsState, UserSettingsUpdateResponse } from '#/shared/api-types.ts'
import type { UserSettings } from '#/shared/settings.ts'
import type { WorkspaceId } from '#/shared/workspace-locator.ts'
import { settingsInvalidationScopesForPrefsPatch } from '#/shared/server-invalidation.ts'

/**
 * Typed inputs for the settings command handlers. The shape is validated at
 * the route perimeter with the valibot schemas in
 * `#/shared/procedure-schemas.ts` (SETTINGS_PROCEDURE_SCHEMAS /
 * SETTINGS_PATCH_SCHEMAS). These types are the boundary contract the
 * modules can rely on — the route layer guarantees well-formed
 * payloads, so the modules no longer need defensive `body as ...`
 * casting.
 */
export interface SetFetchIntervalInput {
  sec: number
}
export interface UpdateUserSettingsInput {
  prefs: Partial<UserSettings>
}
export interface SetWorkspaceExternalAppRecentInput {
  workspaceId: WorkspaceId
  targetKey: string
  itemId: string
}

export async function handleSetFetchInterval(
  input: SetFetchIntervalInput,
): Promise<{ ok: true; fetchIntervalSec: number }> {
  const fetchIntervalSec = await setServerFetchIntervalSec(input.sec)
  publishSettingsInvalidation(['settings-snapshot'])
  return { ok: true, fetchIntervalSec }
}

export async function handleUpdateUserSettings(
  input: UpdateUserSettingsInput,
  options: { acceptLanguage?: string },
): Promise<UserSettingsUpdateResponse> {
  const patch = input.prefs
  const settings = await updateUserSettings(patch)
  publishSettingsInvalidation(settingsInvalidationScopesForPrefsPatch(patch))
  return {
    ok: true,
    prefs: settings,
    ...('lang' in patch ? { i18n: resolveI18nSnapshot(settings.lang, options.acceptLanguage) } : {}),
  }
}

export async function handleSetWorkspaceExternalAppRecent(
  input: SetWorkspaceExternalAppRecentInput,
): Promise<{ ok: true } & WorkspaceSettingsState> {
  const workspaceSettings = await setServerWorkspaceExternalAppRecent(input)
  publishSettingsInvalidation(['settings-snapshot'])
  return { ok: true, workspaceSettings }
}
