import { describe, expect, test } from 'vitest'
import { localWorkspaceNativePath } from '#/server/workspaces/path.ts'

describe('workspace native execution paths', () => {
  test('decodes a canonical local workspace only at the execution boundary', () => {
    const workspaceId = 'goblin+file:///repo'

    expect(localWorkspaceNativePath(workspaceId)).toBe('/repo')
  })

  test('does not turn remote or malformed targets into local paths', () => {
    expect(localWorkspaceNativePath('goblin+ssh://prod/srv/repo')).toBeNull()
    expect(localWorkspaceNativePath('/legacy/native/path')).toBeNull()
  })
})
