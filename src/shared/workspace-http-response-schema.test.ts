import { describe, expect, test } from 'vitest'
import * as v from 'valibot'
import {
  RemoteLifecycleResponseSchema,
  StringArrayResponseSchema,
  WorkspaceDirectoryOverviewResponseSchema,
  WorkspaceFilePreviewResponseSchema,
  WorkspaceFilesystemTreeResponseSchema,
  WorkspaceProbeStateResponseSchema,
  WorkspaceRuntimeOpenResponseSchema,
  WorkspaceRuntimeOpenIdResponseSchema,
} from '#/shared/workspace-http-response-schema.ts'
import { WORKSPACE_IMAGE_PREVIEW_MAX_BYTES } from '#/shared/workspace-file-preview.ts'
import { workspaceIdForTest } from '#/test-utils/workspace-id.ts'

describe('workspace HTTP response schemas', () => {
  test('rejects malformed runtime identities and unknown response fields', () => {
    expect(() =>
      v.parse(WorkspaceRuntimeOpenIdResponseSchema, {
        ok: true,
        workspaceRuntimeId: '',
      }),
    ).toThrow()
    expect(() =>
      v.parse(WorkspaceRuntimeOpenIdResponseSchema, {
        ok: true,
        workspaceRuntimeId: 'runtime_0123456789abcdef',
        legacyId: 'old',
      }),
    ).toThrow()
  })

  test('rejects partial filesystem nodes rather than accepting an incomplete authority', () => {
    expect(() =>
      v.parse(WorkspaceFilesystemTreeResponseSchema, {
        nodes: [{ id: 'src', path: 'src', name: 'src', parentId: null, kind: 'directory' }],
        truncated: false,
      }),
    ).toThrow()
  })

  test('accepts a full-sized raster preview and rejects unsupported media or malformed payloads', () => {
    const image = { kind: 'image', mediaType: 'image/png', base64: 'YQ==' }
    expect(v.parse(WorkspaceFilePreviewResponseSchema, image)).toEqual(image)
    const full = { ...image, base64: Buffer.alloc(WORKSPACE_IMAGE_PREVIEW_MAX_BYTES).toString('base64') }
    expect(v.safeParse(WorkspaceFilePreviewResponseSchema, full).success).toBe(true)
    const oversized = { ...image, base64: Buffer.alloc(WORKSPACE_IMAGE_PREVIEW_MAX_BYTES + 1).toString('base64') }
    expect(oversized.base64).toHaveLength(full.base64.length)
    expect(v.safeParse(WorkspaceFilePreviewResponseSchema, oversized).success).toBe(false)
    expect(v.safeParse(WorkspaceFilePreviewResponseSchema, { ...image, mediaType: 'image/svg+xml' }).success).toBe(
      false,
    )
    expect(v.safeParse(WorkspaceFilePreviewResponseSchema, { ...image, base64: 'bad!' }).success).toBe(false)
  })

  test('requires every path suggestion to be a string', () => {
    expect(() => v.parse(StringArrayResponseSchema, ['/repo', null])).toThrow()
  })

  test('requires a canonical directory modification timestamp', () => {
    const overview = {
      topLevelFileCount: 2,
      topLevelDirectoryCount: 1,
      lastModifiedAt: '2023-11-14T22:13:20.000Z',
    }
    expect(v.parse(WorkspaceDirectoryOverviewResponseSchema, overview)).toEqual(overview)
    for (const lastModifiedAt of ['not-a-date', '2023-11-14', '2023-11-14T22:13:20Z']) {
      expect(v.safeParse(WorkspaceDirectoryOverviewResponseSchema, { ...overview, lastModifiedAt }).success).toBe(false)
    }
  })

  test('rejects legacy workspace names in runtime response contracts', () => {
    const workspaceId = workspaceIdForTest('goblin+ssh://example/srv/Documents')
    const readyProbe = {
      status: 'ready' as const,
      capabilities: {
        files: { read: true as const, write: true },
        terminal: { available: true },
        git: { status: 'unavailable' as const },
      },
      diagnostics: [],
    }
    const target = {
      id: workspaceId,
      alias: 'example',
      remotePath: '/srv/Documents',
      displayName: 'example:Documents',
      host: 'example.test',
      user: 'developer',
      port: 22,
    }
    const runtimeOpenResponse = {
      ok: true as const,
      workspace: { id: workspaceId },
      workspaceRuntimeId: 'runtime_test000000000000',
      capabilities: readyProbe.capabilities,
      diagnostics: [],
    }
    const lifecycleResponse = {
      kind: 'settled' as const,
      workspaceId,
      lifecycle: { kind: 'ready' as const, attemptId: 1, target },
      workspaceProbe: readyProbe,
    }

    expect(v.parse(WorkspaceProbeStateResponseSchema, readyProbe)).toEqual(readyProbe)
    expect(v.parse(WorkspaceRuntimeOpenResponseSchema, runtimeOpenResponse)).toEqual(runtimeOpenResponse)
    expect(v.parse(RemoteLifecycleResponseSchema, lifecycleResponse)).toEqual(lifecycleResponse)
    expect(
      v.safeParse(RemoteLifecycleResponseSchema, {
        kind: lifecycleResponse.kind,
        workspaceId: lifecycleResponse.workspaceId,
        lifecycle: lifecycleResponse.lifecycle,
      }).success,
    ).toBe(false)
    expect(v.safeParse(WorkspaceProbeStateResponseSchema, { ...readyProbe, name: 'Documents' }).success).toBe(false)
    expect(
      v.safeParse(WorkspaceRuntimeOpenResponseSchema, {
        ...runtimeOpenResponse,
        workspace: { ...runtimeOpenResponse.workspace, name: 'Documents' },
      }).success,
    ).toBe(false)
    expect(
      v.safeParse(RemoteLifecycleResponseSchema, {
        ...lifecycleResponse,
        name: 'Documents',
      }).success,
    ).toBe(false)
  })
})
