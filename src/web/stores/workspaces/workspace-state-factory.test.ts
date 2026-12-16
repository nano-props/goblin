import { describe, expect, test } from 'vitest'
import { normalizeRemoteTarget } from '#/shared/remote-workspace.ts'
import { emptyWorkspace } from '#/web/stores/workspaces/workspace-state-factory.ts'
import {
  workspaceCanExecute,
  workspaceOperationalFailureReason,
  acceptWorkspaceProbeState,
} from '#/web/stores/workspaces/workspace-guards.ts'
import { requireRemoteAdmissionForTest } from '#/web/stores/workspaces/git-workspace-client-state.test-utils.ts'

const REMOTE_ID = 'goblin+ssh://example/srv/repo'

function remoteTargetFixture() {
  const target = normalizeRemoteTarget({
    alias: 'example',
    host: 'example.com',
    user: 'alice',
    port: 22,
    remotePath: '/srv/repo',
  })
  expect(target).not.toBeNull()
  return target!
}

describe('workspace capability and admission', () => {
  test('rejects a non-canonical workspace identity at aggregate creation', () => {
    expect(() => emptyWorkspace('/workspace', 'workspace-runtime-test')).toThrow(
      'Workspace state requires a canonical workspace ID',
    )
  })

  test('creates a capability-neutral local workspace shell', () => {
    const workspace = emptyWorkspace('goblin+file:///workspace', 'workspace-runtime-test')

    expect(workspace.admission).toEqual({ kind: 'local' })
    expect(workspace.capability).toEqual({ kind: 'probing', probe: { status: 'probing' } })
  })

  test('creates and clears the Git projection only at probe acceptance', () => {
    const workspace = emptyWorkspace('goblin+file:///workspace', 'workspace-runtime-test')
    acceptWorkspaceProbeState(workspace, {
      status: 'ready',
      capabilities: {
        files: { read: true, write: true },
        terminal: { available: true },
        git: { status: 'available', worktrees: true, pullRequests: { provider: 'none' } },
      },
      diagnostics: [],
    })

    expect(workspace.capability.kind).toBe('git')
    if (workspace.capability.kind !== 'git') throw new Error('Expected Git capability')
    expect(workspace.capability.git.operations.branchAction.phase).toBe('idle')
    expect(workspace.capability.git.events).toEqual([])

    acceptWorkspaceProbeState(workspace, {
      status: 'ready',
      capabilities: {
        files: { read: true, write: true },
        terminal: { available: true },
        git: { status: 'unavailable' },
      },
      diagnostics: [],
    })
    expect(workspace.capability.kind).toBe('filesystem')
  })

  test('preserves the accepted Git projection across a same-capability probe refresh', () => {
    const workspace = emptyWorkspace('goblin+file:///workspace', 'workspace-runtime-test')
    const gitProbe = {
      status: 'ready' as const,
      capabilities: {
        files: { read: true as const, write: true },
        terminal: { available: true },
        git: { status: 'available' as const, worktrees: true, pullRequests: { provider: 'none' as const } },
      },
      diagnostics: [],
    }
    acceptWorkspaceProbeState(workspace, gitProbe)
    if (workspace.capability.kind !== 'git') throw new Error('Expected Git capability')
    const acceptedProjection = workspace.capability.git
    const refreshedProbe = {
      ...gitProbe,
      diagnostics: [{ scope: 'transport' as const, message: 'Connection recovered' }],
    }

    acceptWorkspaceProbeState(workspace, refreshedProbe)

    if (workspace.capability.kind !== 'git') throw new Error('Expected Git capability')
    expect(workspace.capability.probe).toEqual(refreshedProbe)
    expect(workspace.capability.git).toBe(acceptedProjection)
  })

  test.each([
    [{ status: 'probing' as const }, 'probing'],
    [{ status: 'unavailable' as const, reason: 'error.workspace-path-not-found' as const }, 'unavailable'],
  ])('discards Git authority when the probe transitions to %s', (nextProbe, expectedKind) => {
    const workspace = emptyWorkspace('goblin+file:///workspace', 'workspace-runtime-test')
    acceptWorkspaceProbeState(workspace, {
      status: 'ready',
      capabilities: {
        files: { read: true, write: true },
        terminal: { available: true },
        git: { status: 'available', worktrees: true, pullRequests: { provider: 'none' } },
      },
      diagnostics: [],
    })

    acceptWorkspaceProbeState(workspace, nextProbe)

    expect(workspace.capability.kind).toBe(expectedKind)
    expect('git' in workspace.capability).toBe(false)
  })

  test('derives a local operational failure from the capability probe', () => {
    const workspace = emptyWorkspace('goblin+file:///workspace', 'workspace-runtime-test')
    acceptWorkspaceProbeState(workspace, {
      status: 'unavailable',
      reason: 'error.workspace-path-not-found',
    })

    expect(workspaceOperationalFailureReason(workspace)).toBe('error.workspace-path-not-found')
  })

  test('blocks execution while connecting', () => {
    const repo = emptyWorkspace(REMOTE_ID, 'repo-runtime-test')
    acceptWorkspaceProbeState(repo, {
      status: 'ready',
      capabilities: {
        files: { read: true, write: true },
        terminal: { available: true },
        git: { status: 'available', worktrees: true, pullRequests: { provider: 'none' } },
      },
      diagnostics: [],
    })
    requireRemoteAdmissionForTest(repo).lifecycle = { kind: 'connecting' }
    expect(workspaceCanExecute(repo)).toBe(false)
  })

  test('allows execution after remote admission and probe readiness', () => {
    const repo = emptyWorkspace(REMOTE_ID, 'repo-runtime-test')
    const target = remoteTargetFixture()
    requireRemoteAdmissionForTest(repo).lifecycle = { kind: 'ready', target }
    acceptWorkspaceProbeState(repo, {
      status: 'ready',
      capabilities: {
        files: { read: true, write: true },
        terminal: { available: true },
        git: { status: 'unavailable' },
      },
      diagnostics: [],
    })
    expect(workspaceCanExecute(repo)).toBe(true)
  })

  test('a remote workspace with lifecycle=failed reads as unreachable', () => {
    const repo = emptyWorkspace(REMOTE_ID, 'repo-runtime-test')
    requireRemoteAdmissionForTest(repo).lifecycle = { kind: 'failed', reason: 'unreachable' }
    expect(workspaceOperationalFailureReason(repo)).toBe('unreachable')
  })

  test('remote admission failure takes precedence over a capability probe failure', () => {
    const workspace = emptyWorkspace(REMOTE_ID, 'workspace-runtime-test')
    acceptWorkspaceProbeState(workspace, {
      status: 'unavailable',
      reason: 'error.workspace-transport-unavailable',
    })
    requireRemoteAdmissionForTest(workspace).lifecycle = { kind: 'failed', reason: 'timeout' }

    expect(workspaceOperationalFailureReason(workspace)).toBe('timeout')
  })
})
