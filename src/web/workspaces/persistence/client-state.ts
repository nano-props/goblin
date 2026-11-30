import type { ClientWorkspaceState } from '#/shared/api-types.ts'
import {
  isClientWorkspaceStateDecodeError,
  parseClientWorkspaceStateJson,
  stringifyClientWorkspaceState,
} from '#/shared/client-workspace-state-schema.ts'
import { defaultClientWorkspaceState } from '#/shared/settings-defaults.ts'
import { sessionLog } from '#/web/logger.ts'

const WORKSPACE_VIEW_STORAGE_KEY = 'goblin.workspace-view'

// Client-local restorable presentation is stored in localStorage.
// Server workspace and repository authority never lives here.

export async function readClientWorkspaceState(): Promise<ClientWorkspaceState> {
  try {
    const storage = browserClientWorkspaceStorage()
    const raw = storage.getItem(WORKSPACE_VIEW_STORAGE_KEY)
    if (raw !== null) {
      try {
        return parseClientWorkspaceStateJson(raw)
      } catch (err) {
        if (!isClientWorkspaceStateDecodeError(err)) throw err
        sessionLog.warn('replacing invalid local workspace state with defaults', { err })
      }
    }
    const state = defaultClientWorkspaceState()
    storage.setItem(WORKSPACE_VIEW_STORAGE_KEY, stringifyClientWorkspaceState(state))
    return state
  } catch (err) {
    sessionLog.warn('failed to read local workspace state', { err })
    throw err
  }
}

export async function writeClientWorkspaceState(state: ClientWorkspaceState): Promise<void> {
  try {
    browserClientWorkspaceStorage().setItem(WORKSPACE_VIEW_STORAGE_KEY, stringifyClientWorkspaceState(state))
  } catch (err) {
    sessionLog.warn('failed to persist local workspace state', { err })
    throw err
  }
}

function browserClientWorkspaceStorage(): Storage {
  const storage = globalThis.localStorage
  if (!storage) throw new Error('Browser storage unavailable for client workspace state')
  return storage
}
