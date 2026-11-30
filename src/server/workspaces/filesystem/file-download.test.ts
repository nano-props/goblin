import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execa } from 'execa'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { workspaceIdForTest } from '#/test-utils/workspace-id.ts'
import { waitForMicrotaskCondition } from '#/test-utils/microtasks.ts'
import { advanceTimersAndFlush, useFakeTimers } from '#/test-utils/timers.ts'
import { WORKSPACE_IMAGE_PREVIEW_MAX_BYTES } from '#/shared/workspace-file-preview.ts'

const mocks = vi.hoisted(() => ({
  resolveWorkspaceFilesystemExecution: vi.fn(),
  buildCanonicalSshInvocation: vi.fn(),
  ensureSshControlDirectory: vi.fn(),
}))

vi.mock('#/server/workspaces/filesystem/execution.ts', () => ({
  resolveWorkspaceFilesystemExecution: mocks.resolveWorkspaceFilesystemExecution,
}))
vi.mock('#/system/ssh/invocation.ts', () => ({
  buildCanonicalSshInvocation: mocks.buildCanonicalSshInvocation,
  ensureSshControlDirectory: mocks.ensureSshControlDirectory,
}))
import { readWorkspaceFilePreview } from '#/server/workspaces/filesystem/file-preview.ts'
import { openWorkspaceFileStream } from '#/server/workspaces/filesystem/file-read.ts'

const target = {
  kind: 'workspace-root' as const,
  workspaceId: workspaceIdForTest('goblin+file:///tmp/download-workspace'),
  workspaceRuntimeId: 'workspace-runtime-download',
}
let root: string

function mockRemoteExecution(): void {
  mocks.resolveWorkspaceFilesystemExecution.mockResolvedValue({
    transport: 'remote',
    target,
    executionPath: root,
    worktree: null,
    remoteTarget: {
      id: workspaceIdForTest('goblin+ssh://example.test/workspace'),
      alias: 'example',
      host: 'example.test',
      user: 'test',
      port: 22,
      remotePath: root,
      displayName: 'example:workspace',
    },
    run: vi.fn(),
  })
}

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'goblin-download-'))
  mocks.resolveWorkspaceFilesystemExecution.mockResolvedValue({
    transport: 'local',
    target,
    executionPath: root,
    worktree: null,
  })
  mocks.ensureSshControlDirectory.mockResolvedValue(undefined)
})

afterEach(async () => {
  vi.clearAllMocks()
  await rm(root, { recursive: true, force: true })
})

describe('workspace file download', () => {
  test('streams local binary bytes', async () => {
    const bytes = new Uint8Array([0, 255, 128, 10, 0])
    await mkdir(path.join(root, 'fixtures'))
    await writeFile(path.join(root, 'fixtures', 'sample.bin'), bytes)

    const download = await openWorkspaceFileStream(target, 'fixtures/sample.bin')

    expect(download.filename).toBe('sample.bin')
    expect(new Uint8Array(await new Response(download.stream).arrayBuffer())).toEqual(bytes)
  })

  test('rejects a path resolved outside the execution root', async () => {
    const outside = await mkdtemp(path.join(os.tmpdir(), 'goblin-download-outside-'))
    try {
      await writeFile(path.join(outside, 'secret.txt'), 'private')
      await symlink(outside, path.join(root, 'linked'))

      await expect(openWorkspaceFileStream(target, 'linked/secret.txt')).rejects.toMatchObject({
        message: 'error.invalid-path',
      })
    } finally {
      await rm(outside, { recursive: true, force: true })
    }
  })

  test('rejects directories', async () => {
    await mkdir(path.join(root, 'folder'))
    await expect(openWorkspaceFileStream(target, 'folder')).rejects.toMatchObject({
      message: 'error.file-download-regular-file-required',
    })
  })

  test.runIf(process.platform !== 'win32')('rejects a named pipe without waiting for a writer', async () => {
    await execa('mkfifo', [path.join(root, 'pipe')])

    await expect(openWorkspaceFileStream(target, 'pipe')).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'error.file-download-regular-file-required',
    })
  })

  test('reports a missing file as a client error', async () => {
    await expect(openWorkspaceFileStream(target, 'missing.txt')).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'error.file-not-found',
    })
  })

  test.runIf(process.platform !== 'win32')('streams remote binary bytes after the protocol marker', async () => {
    const bytes = new Uint8Array([0, 255, 128, 10, 0])
    await writeFile(path.join(root, 'sample.bin'), bytes)
    mockRemoteExecution()
    mocks.buildCanonicalSshInvocation.mockImplementation((_target, script) => ({
      command: 'sh',
      args: ['-c', script],
      script,
    }))

    const download = await openWorkspaceFileStream(target, 'sample.bin')

    expect(new Uint8Array(await new Response(download.stream).arrayBuffer())).toEqual(bytes)
  })

  test.runIf(process.platform !== 'win32')('rejects remote login output before the protocol marker', async () => {
    await writeFile(path.join(root, 'sample.bin'), 'expected')
    mockRemoteExecution()
    mocks.buildCanonicalSshInvocation.mockImplementation((_target, script) => ({
      command: 'sh',
      args: ['-c', `printf profile-prefix; ${script}`],
      script,
    }))

    await expect(openWorkspaceFileStream(target, 'sample.bin')).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'error.file-download-protocol-invalid',
    })
  })

  test.runIf(process.platform !== 'win32')('classifies a remote protocol readiness timeout', async () => {
    useFakeTimers()
    mockRemoteExecution()
    mocks.buildCanonicalSshInvocation.mockReturnValue({
      command: 'sh',
      args: ['-c', 'exec sleep 60'],
      script: 'exec sleep 60',
    })

    const download = expect(openWorkspaceFileStream(target, 'sample.bin')).rejects.toMatchObject({
      name: 'RemoteWorkspaceRuntimeFailureError',
      reason: 'timeout',
      workspaceId: target.workspaceId,
      workspaceRuntimeId: target.workspaceRuntimeId,
    })
    await waitForMicrotaskCondition(() => mocks.buildCanonicalSshInvocation.mock.calls.length === 1)
    await new Promise<void>((resolve) => setImmediate(resolve))
    await advanceTimersAndFlush(15_000)

    await download
  })
})

describe('workspace file preview', () => {
  test.each([
    ['image/png', '89504e470d0a1a0a00000000'],
    ['image/jpeg', 'ffd8ff000000000000000000'],
    ['image/gif', '474946383761000000000000'],
    ['image/gif', '474946383961000000000000'],
    ['image/webp', '524946460000000057454250'],
  ])('identifies %s by its signature and preserves the original bytes', async (mediaType, hex) => {
    const bytes = Buffer.from(hex, 'hex')
    await writeFile(path.join(root, 'sample'), bytes)

    await expect(readWorkspaceFilePreview(target, 'sample')).resolves.toEqual({
      kind: 'image',
      mediaType,
      base64: bytes.toString('base64'),
    })
  })

  test('distinguishes empty text and unsupported content', async () => {
    await writeFile(path.join(root, 'empty.txt'), '')
    await writeFile(path.join(root, 'binary.dat'), new Uint8Array([0, 65]))
    await writeFile(path.join(root, 'invalid.txt'), new Uint8Array([255]))

    await expect(readWorkspaceFilePreview(target, 'empty.txt')).resolves.toEqual({
      kind: 'text',
      text: '',
      truncated: false,
    })
    await expect(readWorkspaceFilePreview(target, 'binary.dat')).resolves.toEqual({ kind: 'binary' })
    await expect(readWorkspaceFilePreview(target, 'invalid.txt')).resolves.toEqual({ kind: 'binary' })
  })

  test('keeps textual content as plain text even when the filename suggests an image', async () => {
    const text = '<svg xmlns="http://www.w3.org/2000/svg"></svg>'
    await writeFile(path.join(root, 'sample.png'), text)

    await expect(readWorkspaceFilePreview(target, 'sample.png')).resolves.toEqual({
      kind: 'text',
      text,
      truncated: false,
    })
  })

  test.each([false, true])('preserves text beginning with a GIF signature (truncated: %s)', async (truncated) => {
    const text = 'GIF89a is the header of the GIF89a format.' + (truncated ? 'a'.repeat(256 * 1024) : '')
    await writeFile(path.join(root, 'notes.txt'), text)

    await expect(readWorkspaceFilePreview(target, 'notes.txt')).resolves.toEqual({
      kind: 'text',
      text: text.slice(0, 256 * 1024),
      truncated,
    })
  })

  test('returns the whole image at the byte limit and rejects oversized images', async () => {
    const file = path.join(root, 'large.png')
    const bytes = Buffer.alloc(WORKSPACE_IMAGE_PREVIEW_MAX_BYTES)
    bytes.set(Buffer.from('89504e470d0a1a0a', 'hex'))
    await writeFile(file, bytes)

    const preview = await readWorkspaceFilePreview(target, 'large.png')
    if (preview.kind !== 'image') throw new Error('Expected image preview')
    expect(Buffer.from(preview.base64, 'base64').equals(bytes)).toBe(true)

    await writeFile(file, Buffer.concat([bytes, Buffer.from([0])]))
    await expect(readWorkspaceFilePreview(target, 'large.png')).rejects.toMatchObject({
      message: 'filetree.preview-image-too-large',
    })
  })

  test('reports complete text when the file is exactly the preview limit', async () => {
    const text = 'a'.repeat(256 * 1024)
    await writeFile(path.join(root, 'exact.txt'), text)

    await expect(readWorkspaceFilePreview(target, 'exact.txt')).resolves.toEqual({
      kind: 'text',
      text,
      truncated: false,
    })
  })

  test.runIf(process.platform !== 'win32')('preserves image bytes through the remote file stream', async () => {
    const base64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X8j8AAAAASUVORK5CYII='
    await writeFile(path.join(root, 'sample.png'), Buffer.from(base64, 'base64'))
    mockRemoteExecution()
    mocks.buildCanonicalSshInvocation.mockImplementation((_target, script) => ({
      command: 'sh',
      args: ['-c', script],
      script,
    }))

    await expect(readWorkspaceFilePreview(target, 'sample.png')).resolves.toEqual({
      kind: 'image',
      mediaType: 'image/png',
      base64,
    })
  })

  test.runIf(process.platform !== 'win32')('bounds remote text and omits a partial UTF-8 character', async () => {
    const prefix = 'a'.repeat(256 * 1024 - 1)
    await writeFile(path.join(root, 'large.txt'), prefix + '界' + 'b'.repeat(256 * 1024))
    mockRemoteExecution()
    mocks.buildCanonicalSshInvocation.mockImplementation((_target, script) => ({
      command: 'sh',
      args: ['-c', script],
      script,
    }))

    await expect(readWorkspaceFilePreview(target, 'large.txt')).resolves.toEqual({
      kind: 'text',
      text: prefix,
      truncated: true,
    })
  })
})
