import { describe, expect, test, vi } from 'vitest'
import { getRemoteTreeWalk, resolveRemoteWorktree } from '#/system/ssh/git/worktrees.ts'
import type { RemoteCommandRunner } from '#/system/ssh/commands.ts'
import type { WorktreeInfo } from '#/shared/git-types.ts'
import type { RemoteCommandResult } from '#/system/ssh/commands.ts'
import { NUL, TARGET, failRemoteResult, okRemoteResult } from '#/system/ssh/git/test-utils.ts'

describe('remote git filesystem', () => {
  test('skips gitWorktreeList when knownWorktrees is supplied', async () => {
    // A caller that already resolved membership must not pay for another
    // `gitWorktreeList` SSH call.
    const knownWorktrees: WorktreeInfo[] = [
      { path: '/srv/repo-feature', branch: 'feature/test', isBare: false, isPrimary: false },
    ]
    const run = vi.fn<RemoteCommandRunner>(async (command: { type: string }) => {
      const NUL = String.fromCharCode(0)
      switch (command.type) {
        case 'gitDirectoryChildren':
          return okRemoteResult(`/srv/repo-feature/README.md${NUL}/srv/repo-feature/src/foo.ts`)
        default:
          return failRemoteResult('should not be called')
      }
    })

    const result = await getRemoteTreeWalk(TARGET, '/srv/repo-feature', {
      run: run,
      knownWorktrees,
    })

    expect(result).toMatchObject({ ok: true })
    const treeWalkCall = run.mock.calls.find(([command]) => command.type === 'gitDirectoryChildren')
    expect(treeWalkCall).toBeDefined()
    expect(run).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'gitWorktreeList' }),
      expect.anything(),
      expect.anything(),
    )
  })

  test('reads the authoritative worktree list when no prefetched list is supplied', async () => {
    const run = vi.fn<RemoteCommandRunner>(async (command: { type: string }) => {
      switch (command.type) {
        case 'gitWorktreeList':
          return okRemoteResult(
            [
              'worktree /srv/repo-feature',
              'HEAD aaaaaaa000000000000000000000000000000000',
              'branch refs/heads/feat',
            ].join(NUL) +
              NUL +
              NUL,
          )
        case 'gitDirectoryChildren':
          return okRemoteResult('')
        default:
          return failRemoteResult('unexpected')
      }
    })

    const result = await getRemoteTreeWalk(TARGET, '/srv/repo-feature', { run: run })

    expect(result).toMatchObject({ ok: true })
    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'gitWorktreeList' }),
      expect.anything(),
      expect.anything(),
    )
  })

  test('rejects a request for an unknown worktree path even when knownWorktrees is supplied', async () => {
    const knownWorktrees: WorktreeInfo[] = [{ path: '/srv/repo', branch: 'main', isBare: false, isPrimary: true }]
    const run = vi.fn<RemoteCommandRunner>()
    const result = await getRemoteTreeWalk(TARGET, '/srv/repo-missing', {
      run: run,
      knownWorktrees,
    })
    expect(result).toEqual({ ok: false, message: 'error.worktree-not-found' })
    expect(run).not.toHaveBeenCalled()
  })

  test('returns the canonical known worktree path after POSIX normalization', async () => {
    const knownWorktrees: WorktreeInfo[] = [
      { path: '/srv/repo-feature', branch: 'feature/test', isBare: false, isPrimary: false },
    ]
    const run = vi.fn<RemoteCommandRunner>()

    const result = await resolveRemoteWorktree(TARGET, '/srv/repo-feature/', {
      run: run,
      knownWorktrees,
    })

    expect(result).toEqual(knownWorktrees[0])
    expect(run).not.toHaveBeenCalled()
  })

  test('throws the remote read failure instead of returning an empty authority set', async () => {
    const run = vi.fn<RemoteCommandRunner>(async () => failRemoteResult('ssh unavailable'))

    await expect(resolveRemoteWorktree(TARGET, '/srv/repo-feature', { run: run })).rejects.toThrow('ssh unavailable')

    expect(run).toHaveBeenCalledWith({ type: 'gitWorktreeList', path: '/srv/repo' }, TARGET, { signal: undefined })
  })
})
