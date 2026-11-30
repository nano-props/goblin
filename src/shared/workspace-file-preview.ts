export const WORKSPACE_IMAGE_PREVIEW_MAX_BYTES = 8 * 1024 * 1024

export const WORKSPACE_IMAGE_PREVIEW_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const

export type WorkspaceImagePreviewMediaType = (typeof WORKSPACE_IMAGE_PREVIEW_MEDIA_TYPES)[number]
