// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { readClientWorkspaceState, writeClientWorkspaceState } from '#/web/workspaces/persistence/client-state.ts'
import type { ClientWorkspaceState } from '#/shared/api-types.ts'
import { defaultClientWorkspaceState } from '#/shared/settings-defaults.ts'
import { workspaceIdForTest } from '#/test-utils/workspace-id.ts'
import { withBrowserStorageUnavailable } from '#/test-utils/storage.ts'

beforeEach(() => {
  localStorage.clear()
})
afterEach(() => vi.restoreAllMocks())

describe('client workspace persistence', () => {
  test('replaces corrupt browser state with defaults', async () => {
    localStorage.setItem('goblin.workspace-view', '{broken json')
    await expect(readClientWorkspaceState()).resolves.toEqual(currentState())
    expect(JSON.parse(localStorage.getItem('goblin.workspace-view') ?? '')).toEqual(currentState())
  })

  test('replaces an empty value once and reads the committed defaults thereafter', async () => {
    localStorage.setItem('goblin.workspace-view', '')
    const setItem = vi.spyOn(localStorage, 'setItem')

    await expect(readClientWorkspaceState()).resolves.toEqual(currentState())
    await expect(readClientWorkspaceState()).resolves.toEqual(currentState())

    expect(JSON.parse(localStorage.getItem('goblin.workspace-view') ?? '')).toEqual(currentState())
    expect(setItem).toHaveBeenCalledOnce()
  })

  test('round-trips client-owned presentation without server workspace fields', async () => {
    const presentation = currentState({
      restoredWorkspaceId: workspaceIdForTest('goblin+file:///repo-a'),
      zenMode: true,
      workspacePaneSize: 52,
      selectedTerminalSessionIdByTerminalFilesystemTarget: {
        'goblin+file:///repo-a\0goblin+file:///worktree': 'term-111',
      },
      branchViewModeByWorkspace: { 'goblin+file:///repo-a': 'worktrees' },
      preferredWorkspacePaneTabByTargetByWorkspace: {
        'goblin+file:///repo-a': { 'goblin+file:///repo-a\0workspace-root': 'history' },
      },
      filetreeViewStateByFilesystemTargetByWorkspace: {
        'goblin+file:///repo-a': {
          'goblin+file:///worktree': {
            selectedKeys: ['README.md'],
            expandedKeys: ['src'],
            topVisibleRowIndex: 7,
            previewPath: 'src/example.png',
          },
        },
      },
    })

    await writeClientWorkspaceState(presentation)

    expect(await readClientWorkspaceState()).toEqual(presentation)
    const raw = JSON.parse(localStorage.getItem('goblin.workspace-view') ?? '{}')
    expect(raw).toEqual(presentation)
  })

  test.each([
    ['an invalid current field', { ...currentState(), zenMode: 'yes' }],
    ['an obsolete version envelope', { version: 2, state: {} }],
    ['an unknown root field', { ...currentState(), unknownRoot: 'reject' }],
  ])('replaces browser state containing %s', async (_case, invalidState) => {
    localStorage.setItem('goblin.workspace-view', JSON.stringify(invalidState))

    await expect(readClientWorkspaceState()).resolves.toEqual(currentState())
    expect(JSON.parse(localStorage.getItem('goblin.workspace-view') ?? '')).toEqual(currentState())
  })

  test('fails closed when browser storage is unavailable for reads and writes', async () => {
    await withBrowserStorageUnavailable('localStorage', async () => {
      await expect(readClientWorkspaceState()).rejects.toThrow('Browser storage unavailable')
      await expect(writeClientWorkspaceState(currentState())).rejects.toThrow('Browser storage unavailable')
    })
  })

  test('uses the atomic single-key storage boundary without Web Locks', async () => {
    const request = vi.fn(() => Promise.reject(new Error('lock must not be used')))
    Object.defineProperty(navigator, 'locks', { configurable: true, value: { request } })
    const state = currentState({ zenMode: true })

    await writeClientWorkspaceState(state)

    await expect(readClientWorkspaceState()).resolves.toEqual(state)
    expect(request).not.toHaveBeenCalled()
  })

  test('accepts a valid current state independently of object property order', async () => {
    const state = currentState({ zenMode: true, workspacePaneSize: 52 })
    const reordered = {
      filetreeViewStateByFilesystemTargetByWorkspace: state.filetreeViewStateByFilesystemTargetByWorkspace,
      preferredWorkspacePaneTabByTargetByWorkspace: state.preferredWorkspacePaneTabByTargetByWorkspace,
      selectedTerminalSessionIdByTerminalFilesystemTarget: state.selectedTerminalSessionIdByTerminalFilesystemTarget,
      branchViewModeByWorkspace: state.branchViewModeByWorkspace,
      showActiveWorkspaceOnly: state.showActiveWorkspaceOnly,
      workspacePaneSize: state.workspacePaneSize,
      zenMode: state.zenMode,
      restoredWorkspaceId: state.restoredWorkspaceId,
    }
    localStorage.setItem('goblin.workspace-view', JSON.stringify(reordered))

    await expect(readClientWorkspaceState()).resolves.toEqual(state)
  })
})

function currentState(overrides: Partial<ClientWorkspaceState> = {}): ClientWorkspaceState {
  return { ...defaultClientWorkspaceState(), ...overrides }
}
