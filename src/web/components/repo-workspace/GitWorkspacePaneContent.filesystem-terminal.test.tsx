// @vitest-environment jsdom

import { workspacePaneLocationForRoot } from '#/web/workspace-pane/workspace-pane-location.ts'
import {
  GitWorkspacePaneContentHarness,
  REPO_ID,
  defaultBranchActionSurface,
  emptyWorktreeSnapshot,
  emptyTerminalReadContext,
  filetreeClientMocks,
  getTestGitWorkspacePanePresentation,
  gitWorkspacePaneProjection,
  navigationWith,
  staticEntry,
  terminalCommandContextWith,
  terminalEntry,
  terminalSession,
} from '#/web/test-utils/git-workspace-pane-content.tsx'
import {
  createRepoWorktreeSnapshotForTest,
  seedRepoWithReadModelForTest,
  createBranchSnapshot,
} from '#/web/test-utils/repo-store.ts'
import { fireEvent, screen, waitFor, within } from '@testing-library/vue'
import { flushTestUpdates } from '#/test-utils/render.tsx'
import { userEvent } from '@testing-library/user-event'
import { VueQueryClientScope } from '#/web/test-utils/VueQueryClientScope.tsx'
import { describe, expect, test, vi } from 'vitest'
import { workspaceIdForTest } from '#/test-utils/workspace-id.ts'
import { WorkspaceFilesystemTabPanel } from '#/web/components/workspace-pane/WorkspaceFilesystemTabPanel.tsx'
import { BranchActionSurfaceProvider } from '#/web/components/repo-workspace/branch-action-surface-context.ts'
import {
  TerminalSessionCommandScope,
  TerminalSessionReadScope,
} from '#/web/terminal/components/terminal-session-context.ts'
import { workspacesStore } from '#/web/stores/workspaces/store.ts'
import { terminalProjectionHydrationStore } from '#/web/stores/terminal-projection-hydration.ts'
import { formatTerminalFilesystemTargetKeyForPath } from '#/shared/terminal-filesystem-target-key.ts'
import { AppNavigationProvider } from '#/web/app/navigation/context.tsx'
import type {
  TerminalFilesystemTargetSnapshot,
  TerminalSessionReadContextValue,
} from '#/web/terminal/components/types.ts'
import { appQueryClient } from '#/web/app/query-client.ts'
import { workspaceFilesystemTreeChildrenQueryKey } from '#/web/workspaces/filesystem/query.ts'
import { restoreFiletreeViewStateFromSession } from '#/web/workspaces/filesystem/session-state.ts'
import { renderInJsdom } from '#/test-utils/render.tsx'
import type {
  WorkspaceFilePreview,
  WorkspaceFilesystemNode,
  WorkspaceFilesystemTreeResult,
} from '#/shared/api-types.ts'
import { setWorkspacePaneTabsForTargetQueryData } from '#/web/test-utils/workspace-pane-tabs.ts'
import { markRepoGitUnavailable } from '#/web/app/navigation/actions.test-utils.ts'

function cleanFileNode(id: string, parentId: string | null = null): WorkspaceFilesystemNode {
  return { id, path: id, name: id.split('/').at(-1) ?? id, parentId, kind: 'file', status: 'clean' }
}

function cleanDirectoryNode(id: string): WorkspaceFilesystemNode {
  return { id, path: id, name: id, parentId: null, kind: 'directory', status: 'clean' }
}

function filesystemTree(...nodes: WorkspaceFilesystemNode[]): WorkspaceFilesystemTreeResult {
  return { nodes, truncated: false }
}

describe('GitWorkspacePaneContent filesystem-terminal', () => {
  test('revalidates the file tree after switching away from and back to the files tab', async () => {
    const worktreePath = '/tmp/filetree-tab-refresh-worktree'
    const branchName = 'feature/filetree-tab-refresh'
    filetreeClientMocks.getWorkspaceFilesystemTree
      .mockResolvedValueOnce(filesystemTree(cleanFileNode('before.txt')))
      .mockResolvedValueOnce(filesystemTree(cleanFileNode('after.txt')))
    const repo = seedRepoWithReadModelForTest({
      id: REPO_ID,
      branchSnapshots: [createBranchSnapshot(branchName)],
      worktrees: [createRepoWorktreeSnapshotForTest(branchName, worktreePath, { isPrimary: false, isLocked: false })],
      currentBranchName: branchName,
      preferredWorkspacePaneTab: 'files',
      workspacePaneTabsByBranch: { [branchName]: [staticEntry('files'), staticEntry('status')] },
    })
    terminalProjectionHydrationStore.getState().markProjectionReady(REPO_ID, repo.workspaceRuntimeId)
    const renderSurface = () => {
      const currentRepo = workspacesStore.getState().workspaces[REPO_ID]!
      const projection = gitWorkspacePaneProjection(currentRepo)
      return (
        <TerminalSessionCommandScope value={terminalCommandContextWith()}>
          <TerminalSessionReadScope value={emptyTerminalReadContext}>
            <BranchActionSurfaceProvider value={defaultBranchActionSurface()}>
              <GitWorkspacePaneContentHarness
                repo={projection}
                detail={getTestGitWorkspacePanePresentation(projection)}
                workspacePaneId="workspace"
              />
            </BranchActionSurfaceProvider>
          </TerminalSessionReadScope>
        </TerminalSessionCommandScope>
      )
    }
    const rendered = renderInJsdom(renderSurface())

    expect(await screen.findByRole('treeitem', { name: 'before.txt' })).toBeTruthy()
    expect(filetreeClientMocks.getWorkspaceFilesystemTree).toHaveBeenCalledOnce()

    await flushTestUpdates(async () => {
      workspacesStore.getState().setWorkspacePaneTab(REPO_ID, branchName, 'status')
      await rendered.rerender(renderSurface())
    })
    expect(rendered.container.querySelector('#workspace-status-panel')).not.toBeNull()

    await flushTestUpdates(async () => {
      workspacesStore.getState().setWorkspacePaneTab(REPO_ID, branchName, 'files')
      await rendered.rerender(renderSurface())
    })

    expect(await screen.findByRole('treeitem', { name: 'after.txt' })).toBeTruthy()
    expect(filetreeClientMocks.getWorkspaceFilesystemTree).toHaveBeenCalledTimes(2)
  })

  test('isolates an in-flight directory read when the execution runtime changes', async () => {
    const workspaceId = workspaceIdForTest('goblin+file:///tmp/filetree-runtime-owner-workspace')
    const oldRuntimeId = 'runtime-filetree-owner-old'
    const currentRuntimeId = 'runtime-filetree-owner-current'
    const oldChildren = Promise.withResolvers<WorkspaceFilesystemTreeResult>()
    const currentChildren = Promise.withResolvers<WorkspaceFilesystemTreeResult>()
    filetreeClientMocks.getWorkspaceFilesystemTree.mockImplementation((target, options) => {
      if (options.prefix === 'src') {
        return target.workspaceRuntimeId === oldRuntimeId ? oldChildren.promise : currentChildren.promise
      }
      return Promise.resolve(filesystemTree(cleanDirectoryNode('src')))
    })
    const surface = (workspaceRuntimeId: string) => (
      <VueQueryClientScope client={appQueryClient}>
        <AppNavigationProvider value={navigationWith({})}>
          <TerminalSessionCommandScope value={terminalCommandContextWith()}>
            <WorkspaceFilesystemTabPanel
              location={workspacePaneLocationForRoot(workspaceId, workspaceRuntimeId)}
              capabilities={{
                files: { read: true, write: false },
                terminal: { available: false },
                git: { status: 'unavailable' },
              }}
            />
          </TerminalSessionCommandScope>
        </AppNavigationProvider>
      </VueQueryClientScope>
    )
    const rendered = renderInJsdom(surface(oldRuntimeId))
    const directory = await screen.findByRole('treeitem', { name: 'src' })

    await flushTestUpdates(() => directory.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    await waitFor(() => expect(filetreeClientMocks.getWorkspaceFilesystemTree).toHaveBeenCalledTimes(2))

    await rendered.rerender(surface(currentRuntimeId))
    await waitFor(() => expect(filetreeClientMocks.getWorkspaceFilesystemTree).toHaveBeenCalledTimes(4))

    await flushTestUpdates(async () => {
      oldChildren.resolve(filesystemTree(cleanFileNode('src/stale.ts', 'src')))
      await oldChildren.promise
    })
    expect(screen.queryByRole('treeitem', { name: 'stale.ts' })).toBeNull()

    await flushTestUpdates(async () => {
      currentChildren.resolve(filesystemTree(cleanFileNode('src/current.ts', 'src')))
      await currentChildren.promise
    })
    expect(await screen.findByRole('treeitem', { name: 'current.ts' })).toBeTruthy()
    expect(screen.queryByRole('treeitem', { name: 'stale.ts' })).toBeNull()
  })

  test('mounts the terminal session while terminal creation is pending with no sessions', async () => {
    const worktreePath = '/tmp/terminal-pending-worktree'
    const terminalFilesystemTargetKey = formatTerminalFilesystemTargetKeyForPath(REPO_ID, worktreePath)
    const repo = seedRepoWithReadModelForTest({
      id: REPO_ID,
      branchSnapshots: [createBranchSnapshot('feature/terminal-pending')],
      worktrees: [
        createRepoWorktreeSnapshotForTest('feature/terminal-pending', worktreePath, {
          isPrimary: false,
          isLocked: false,
        }),
      ],
      currentBranchName: 'feature/terminal-pending',
      preferredWorkspacePaneTab: 'terminal',
      workspacePaneTabsByBranch: { 'feature/terminal-pending': [staticEntry('status')] },
    })
    terminalProjectionHydrationStore.getState().markProjectionReady(REPO_ID, repo.workspaceRuntimeId)
    const detail = getTestGitWorkspacePanePresentation(gitWorkspacePaneProjection(repo))
    const terminalFilesystemTargetSnapshot: TerminalFilesystemTargetSnapshot = {
      ...emptyWorktreeSnapshot,
      terminalFilesystemTargetKey,
      createPending: true,
    }
    const readContext: TerminalSessionReadContextValue = {
      ...emptyTerminalReadContext,
      terminalFilesystemTargetSnapshot: () => terminalFilesystemTargetSnapshot,
    }

    const { container } = renderInJsdom(
      <TerminalSessionCommandScope value={terminalCommandContextWith()}>
        <TerminalSessionReadScope value={readContext}>
          <GitWorkspacePaneContentHarness
            repo={gitWorkspacePaneProjection(repo)}
            detail={detail}
            workspacePaneId="workspace"
          />
        </TerminalSessionReadScope>
      </TerminalSessionCommandScope>,
    )

    const panel = container.querySelector('#workspace-terminal-panel')
    expect(panel).not.toBeNull()
    expect(panel?.getAttribute('aria-labelledby')).toBe('workspace-terminal-pending-tab')
    expect(panel?.hasAttribute('aria-label')).toBe(false)
    expect(container.querySelector('.goblin-terminal-session__host')).not.toBeNull()
    expect(container.textContent).toContain('terminal.opening')
    expect(container.textContent).not.toContain('workspace-pane-tabs.empty')
  })

  test('mounts the terminal session while terminal creation is pending after every tab was closed', async () => {
    const worktreePath = '/tmp/terminal-pending-empty-strip-worktree'
    const terminalFilesystemTargetKey = formatTerminalFilesystemTargetKeyForPath(REPO_ID, worktreePath)
    const branchName = 'feature/terminal-pending-empty-strip'
    const seededRepo = seedRepoWithReadModelForTest({
      id: REPO_ID,
      branchSnapshots: [createBranchSnapshot(branchName)],
      worktrees: [createRepoWorktreeSnapshotForTest(branchName, worktreePath, { isPrimary: false, isLocked: false })],
      currentBranchName: branchName,
      preferredWorkspacePaneTab: 'terminal',
      workspacePaneTabsByBranch: { [branchName]: [] },
    })
    terminalProjectionHydrationStore.getState().markProjectionReady(REPO_ID, seededRepo.workspaceRuntimeId)
    const repo = workspacesStore.getState().workspaces[REPO_ID]!
    const detail = getTestGitWorkspacePanePresentation(gitWorkspacePaneProjection(repo))
    const terminalFilesystemTargetSnapshot: TerminalFilesystemTargetSnapshot = {
      ...emptyWorktreeSnapshot,
      terminalFilesystemTargetKey,
      createPending: true,
    }
    const readContext: TerminalSessionReadContextValue = {
      ...emptyTerminalReadContext,
      terminalFilesystemTargetSnapshot: () => terminalFilesystemTargetSnapshot,
    }

    renderInJsdom(
      <TerminalSessionCommandScope value={terminalCommandContextWith()}>
        <TerminalSessionReadScope value={readContext}>
          <GitWorkspacePaneContentHarness
            repo={gitWorkspacePaneProjection(repo)}
            detail={detail}
            workspacePaneId="workspace"
          />
        </TerminalSessionReadScope>
      </TerminalSessionCommandScope>,
    )

    expect(screen.getByRole('tabpanel').id).toBe('workspace-terminal-panel')
    expect(screen.queryByText('workspace-pane-tabs.empty')).toBeNull()
  })

  test('renders terminal loading without a create CTA while initial terminal sync is unresolved', async () => {
    const worktreePath = '/tmp/terminal-loading-worktree'
    const terminalFilesystemTargetKey = formatTerminalFilesystemTargetKeyForPath(REPO_ID, worktreePath)
    const repo = seedRepoWithReadModelForTest({
      id: REPO_ID,
      branchSnapshots: [createBranchSnapshot('feature/terminal-loading')],
      worktrees: [
        createRepoWorktreeSnapshotForTest('feature/terminal-loading', worktreePath, {
          isPrimary: false,
          isLocked: false,
        }),
      ],
      currentBranchName: 'feature/terminal-loading',
      preferredWorkspacePaneTab: 'terminal',
      workspacePaneTabsByBranch: { 'feature/terminal-loading': [staticEntry('status')] },
    })
    const detail = getTestGitWorkspacePanePresentation(gitWorkspacePaneProjection(repo))
    const createTerminal = vi.fn(async () => 'term-111111111111111111111')
    const terminalFilesystemTargetSnapshot: TerminalFilesystemTargetSnapshot = {
      ...emptyWorktreeSnapshot,
      terminalFilesystemTargetKey,
      createPending: false,
    }
    const readContext: TerminalSessionReadContextValue = {
      ...emptyTerminalReadContext,
      terminalFilesystemTargetSnapshot: () => terminalFilesystemTargetSnapshot,
    }

    const { container } = renderInJsdom(
      <TerminalSessionCommandScope value={terminalCommandContextWith({ createTerminal })}>
        <TerminalSessionReadScope value={readContext}>
          <GitWorkspacePaneContentHarness
            repo={gitWorkspacePaneProjection(repo)}
            detail={detail}
            workspacePaneId="workspace"
          />
        </TerminalSessionReadScope>
      </TerminalSessionCommandScope>,
    )

    const panel = container.querySelector('#workspace-terminal-panel')
    expect(panel).not.toBeNull()
    expect(panel?.getAttribute('aria-label')).toBe('terminal.loading')
    expect(panel?.hasAttribute('aria-labelledby')).toBe(false)
    expect(container.textContent).toContain('terminal.loading')
    expect(container.textContent).not.toContain('terminal.new')
    expect(container.querySelector('.goblin-terminal-session__empty-cta')).toBeNull()
    expect(createTerminal).not.toHaveBeenCalled()
  })

  test('labels terminal panels from the mixed tab list, not runtime session list', async () => {
    const worktreePath = '/tmp/terminal-reordered-worktree'
    const terminalFilesystemTargetKey = formatTerminalFilesystemTargetKeyForPath(REPO_ID, worktreePath)
    const repo = seedRepoWithReadModelForTest({
      id: REPO_ID,
      branchSnapshots: [createBranchSnapshot('feature/terminal-reordered')],
      worktrees: [
        createRepoWorktreeSnapshotForTest('feature/terminal-reordered', worktreePath, {
          isPrimary: false,
          isLocked: false,
        }),
      ],
      currentBranchName: 'feature/terminal-reordered',
      preferredWorkspacePaneTab: 'terminal',
      workspacePaneTabsByBranch: {
        'feature/terminal-reordered': [
          terminalEntry('term-222222222222222222222'),
          staticEntry('status'),
          terminalEntry('term-111111111111111111111'),
        ],
      },
    })
    terminalProjectionHydrationStore.getState().markProjectionReady(REPO_ID, repo.workspaceRuntimeId)
    const detail = getTestGitWorkspacePanePresentation(gitWorkspacePaneProjection(repo))
    const terminalFilesystemTargetSnapshot: TerminalFilesystemTargetSnapshot = {
      ...emptyWorktreeSnapshot,
      terminalFilesystemTargetKey,
      sessions: [
        terminalSession('term-111111111111111111111', 1, false, terminalFilesystemTargetKey),
        terminalSession('term-222222222222222222222', 2, true, terminalFilesystemTargetKey),
      ],
      count: 2,
    }
    const readContext: TerminalSessionReadContextValue = {
      ...emptyTerminalReadContext,
      terminalFilesystemTargetSnapshot: () => terminalFilesystemTargetSnapshot,
    }

    const { container } = renderInJsdom(
      <TerminalSessionCommandScope value={terminalCommandContextWith()}>
        <TerminalSessionReadScope value={readContext}>
          <GitWorkspacePaneContentHarness
            repo={gitWorkspacePaneProjection(repo)}
            detail={detail}
            workspacePaneId="workspace"
          />
        </TerminalSessionReadScope>
      </TerminalSessionCommandScope>,
    )

    expect(container.querySelector('#workspace-terminal-panel')?.getAttribute('aria-labelledby')).toBe(
      'workspace-workspace-pane-tab',
    )
  })

  test('previews a worktree file in the files tab without creating a terminal', async () => {
    const worktreePath = '/tmp/filetree-open-worktree'
    const branchName = 'feature/filetree-open'
    filetreeClientMocks.getWorkspaceFilesystemTree.mockResolvedValueOnce(filesystemTree(cleanFileNode('README.md')))
    const repo = seedRepoWithReadModelForTest({
      id: REPO_ID,
      branchSnapshots: [createBranchSnapshot(branchName)],
      worktrees: [createRepoWorktreeSnapshotForTest(branchName, worktreePath, { isPrimary: false, isLocked: false })],
      currentBranchName: branchName,
      preferredWorkspacePaneTab: 'files',
      workspacePaneTabsByBranch: { [branchName]: [staticEntry('files'), staticEntry('status')] },
    })
    terminalProjectionHydrationStore.getState().markProjectionReady(REPO_ID, repo.workspaceRuntimeId)
    const projection = gitWorkspacePaneProjection(repo)
    const createTerminalWithAdmission = vi.fn()

    renderInJsdom(
      <TerminalSessionCommandScope value={terminalCommandContextWith({ createTerminalWithAdmission })}>
        <TerminalSessionReadScope value={emptyTerminalReadContext}>
          <BranchActionSurfaceProvider value={defaultBranchActionSurface()}>
            <GitWorkspacePaneContentHarness
              repo={projection}
              detail={getTestGitWorkspacePanePresentation(projection)}
              workspacePaneId="workspace"
            />
          </BranchActionSurfaceProvider>
        </TerminalSessionReadScope>
      </TerminalSessionCommandScope>,
    )

    const row = await screen.findByRole('treeitem', { name: 'README.md' })
    await userEvent.setup().dblClick(row)
    const preview = await screen.findByRole('region', { name: 'filetree.preview' })
    expect(await within(preview).findByText('example')).toBeTruthy()
    expect(document.activeElement).toBe(within(preview).getByRole('heading', { name: 'README.md' }))
    const panel = screen.getByRole('tabpanel')
    expect(panel.contains(row) && panel.contains(preview)).toBe(true)
    expect(filetreeClientMocks.getWorkspaceFilePreview).toHaveBeenCalledWith(
      {
        kind: 'git-worktree',
        workspaceId: REPO_ID,
        workspaceRuntimeId: repo.workspaceRuntimeId,
        root: 'goblin+file:///tmp/filetree-open-worktree',
      },
      'README.md',
      expect.any(AbortSignal),
    )
    expect(createTerminalWithAdmission).not.toHaveBeenCalled()
  })

  test('opens image previews from the tree and allows retrying a failed display', async () => {
    const user = userEvent.setup()
    const workspaceId = workspaceIdForTest('goblin+file:///tmp/image-preview-workspace')
    const base64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X8j8AAAAASUVORK5CYII='
    filetreeClientMocks.getWorkspaceFilesystemTree.mockResolvedValueOnce(filesystemTree(cleanFileNode('sample.png')))
    filetreeClientMocks.getWorkspaceFilePreview.mockResolvedValue({ kind: 'image', mediaType: 'image/png', base64 })

    renderInJsdom(
      <VueQueryClientScope client={appQueryClient}>
        <WorkspaceFilesystemTabPanel
          location={workspacePaneLocationForRoot(workspaceId, 'runtime-image-preview')}
          capabilities={{
            files: { read: true, write: false },
            terminal: { available: false },
            git: { status: 'unavailable' },
          }}
        />
      </VueQueryClientScope>,
    )

    await user.dblClick(await screen.findByRole('treeitem', { name: 'sample.png' }))
    const image = await screen.findByRole('img', { name: 'sample.png' })
    expect(image.getAttribute('src')).toBe(`data:image/png;base64,${base64}`)

    await fireEvent.error(image)
    expect((await screen.findByRole('alert')).textContent).toBe('filetree.preview-image-decode-error')
    expect(screen.queryByRole('img', { name: 'sample.png' })).toBeNull()

    await user.click(screen.getByRole('button', { name: 'error.try-again' }))
    expect(await screen.findByRole('img', { name: 'sample.png' })).toBeTruthy()
    expect(filetreeClientMocks.getWorkspaceFilePreview).toHaveBeenCalledTimes(2)

    await user.click(screen.getByRole('button', { name: 'filetree.preview-close' }))
    expect(screen.queryByRole('img', { name: 'sample.png' })).toBeNull()
  })

  test('restores a nested preview while its directory loads and keeps it closed after dismissal', async () => {
    const user = userEvent.setup()
    const workspaceId = workspaceIdForTest('goblin+file:///tmp/restored-preview-workspace')
    const children = Promise.withResolvers<WorkspaceFilesystemTreeResult>()
    filetreeClientMocks.getWorkspaceFilesystemTree.mockImplementation((_target, options) =>
      options.prefix === 'docs' ? children.promise : Promise.resolve(filesystemTree(cleanDirectoryNode('docs'))),
    )
    restoreFiletreeViewStateFromSession({
      [workspaceId]: {
        [workspaceId]: {
          selectedKeys: ['docs'],
          expandedKeys: ['docs'],
          topVisibleRowIndex: 0,
          previewPath: 'docs/example.txt',
        },
      },
    })

    const surface = () => (
      <VueQueryClientScope client={appQueryClient}>
        <WorkspaceFilesystemTabPanel
          location={workspacePaneLocationForRoot(workspaceId, 'runtime-restored-preview')}
          capabilities={{
            files: { read: true, write: false },
            terminal: { available: false },
            git: { status: 'unavailable' },
          }}
        />
      </VueQueryClientScope>
    )
    const view = renderInJsdom(surface())

    expect(await screen.findByRole('treeitem', { name: 'docs' })).toBeTruthy()
    const preview = await screen.findByRole('region', { name: 'filetree.preview' })
    expect(await within(preview).findByText('example')).toBeTruthy()
    expect(preview.contains(document.activeElement)).toBe(false)
    expect(filetreeClientMocks.getWorkspaceFilePreview).toHaveBeenCalledWith(
      { kind: 'workspace-root', workspaceId, workspaceRuntimeId: 'runtime-restored-preview' },
      'docs/example.txt',
      expect.any(AbortSignal),
    )

    await flushTestUpdates(() => children.resolve(filesystemTree(cleanFileNode('docs/example.txt', 'docs'))))
    expect(await screen.findByRole('treeitem', { name: 'example.txt' })).toBeTruthy()
    await user.click(within(preview).getByRole('button', { name: 'filetree.preview-close' }))

    view.unmount()
    renderInJsdom(surface())
    expect(await screen.findByRole('treeitem', { name: 'example.txt' })).toBeTruthy()
    expect(screen.queryByRole('region', { name: 'filetree.preview' })).toBeNull()
    expect(filetreeClientMocks.getWorkspaceFilePreview).toHaveBeenCalledTimes(1)
  })

  test('previews read-only workspace files and ignores a replaced preview response', async () => {
    const user = userEvent.setup()
    const workspaceId = workspaceIdForTest('goblin+file:///tmp/read-only-filetree-workspace')
    const workspaceRuntimeId = 'runtime-read-only-filetree'
    const oldPreview = Promise.withResolvers<WorkspaceFilePreview>()
    filetreeClientMocks.getWorkspaceFilesystemTree.mockResolvedValueOnce(
      filesystemTree(cleanFileNode('old.txt'), cleanFileNode('current.txt')),
    )
    filetreeClientMocks.getWorkspaceFilePreview
      .mockReturnValueOnce(oldPreview.promise)
      .mockRejectedValueOnce(new Error('error.file-not-found'))
      .mockResolvedValueOnce({ kind: 'text', text: '<b>current content</b>', truncated: true })

    renderInJsdom(
      <VueQueryClientScope client={appQueryClient}>
        <WorkspaceFilesystemTabPanel
          location={workspacePaneLocationForRoot(workspaceId, workspaceRuntimeId)}
          capabilities={{
            files: { read: true, write: false },
            terminal: { available: false },
            git: { status: 'unavailable' },
          }}
        />
      </VueQueryClientScope>,
    )

    const oldRow = await screen.findByRole('treeitem', { name: 'old.txt' })
    oldRow.focus()
    await user.keyboard('{Enter}')
    expect(await screen.findByText('filetree.preview-loading')).toBeTruthy()
    const oldSignal = filetreeClientMocks.getWorkspaceFilePreview.mock.calls[0]?.[2]

    const currentRow = screen.getByRole('treeitem', { name: 'current.txt' })
    await user.click(within(currentRow).getByRole('button', { name: 'action.menu' }))
    expect(screen.getAllByRole('button', { name: 'filetree.download' })).toHaveLength(2)
    expect(screen.queryByRole('button', { name: 'menu.edit.delete' })).toBeNull()
    await user.click(screen.getByRole('button', { name: 'filetree.preview' }))
    expect(oldSignal?.aborted).toBe(true)
    expect((await screen.findByRole('alert')).textContent).toBe('error.file-not-found')

    await flushTestUpdates(() => oldPreview.resolve({ kind: 'text', text: 'old content', truncated: false }))
    expect(screen.queryByText('old content')).toBeNull()

    await user.click(screen.getByRole('button', { name: 'error.try-again' }))
    const preview = screen.getByRole('region', { name: 'filetree.preview' })
    expect((await within(preview).findByText('<b>current content</b>')).tagName).toBe('PRE')
    expect(document.activeElement).toBe(within(preview).getByRole('heading', { name: 'current.txt' }))
    expect(within(preview).getByText('filetree.preview-truncated')).toBeTruthy()
    expect(filetreeClientMocks.getWorkspaceFilePreview).toHaveBeenLastCalledWith(
      { kind: 'workspace-root', workspaceId, workspaceRuntimeId },
      'current.txt',
      expect.any(AbortSignal),
    )

    await user.keyboard('{Escape}')
    expect(screen.queryByRole('region', { name: 'filetree.preview' })).toBeNull()
    expect(document.activeElement).toBe(currentRow)

    const pending = Promise.withResolvers<WorkspaceFilePreview>()
    filetreeClientMocks.getWorkspaceFilePreview.mockReturnValueOnce(pending.promise)
    await user.keyboard('{Enter}')
    expect(await screen.findByText('filetree.preview-loading')).toBeTruthy()
    const pendingSignal = filetreeClientMocks.getWorkspaceFilePreview.mock.lastCall?.[2]

    filetreeClientMocks.getWorkspaceFilesystemTree.mockResolvedValueOnce(filesystemTree(cleanFileNode('old.txt')))
    await flushTestUpdates(() =>
      appQueryClient.invalidateQueries({
        queryKey: workspaceFilesystemTreeChildrenQueryKey(
          { kind: 'workspace-root', workspaceId, workspaceRuntimeId },
          '',
        ),
      }),
    )

    expect(screen.queryByRole('treeitem', { name: 'current.txt' })).toBeNull()
    expect(screen.queryByRole('region', { name: 'filetree.preview' })).toBeNull()
    expect(pendingSignal?.aborted).toBe(true)
    await flushTestUpdates(() => pending.resolve({ kind: 'text', text: 'removed file content', truncated: false }))
    expect(screen.queryByText('removed file content')).toBeNull()
  })
})
