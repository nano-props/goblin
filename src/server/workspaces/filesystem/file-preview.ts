import type { WorkspaceFilePreview } from '#/shared/api-types.ts'
import { CodedError } from '#/shared/coded-error.ts'
import {
  WORKSPACE_IMAGE_PREVIEW_MAX_BYTES,
  WORKSPACE_IMAGE_PREVIEW_MEDIA_TYPES,
} from '#/shared/workspace-file-preview.ts'
import type { WorkspaceImagePreviewMediaType } from '#/shared/workspace-file-preview.ts'
import type { WorkspacePaneFilesystemExecutionTarget } from '#/shared/workspace-runtime.ts'
import { openWorkspaceFileStream } from '#/server/workspaces/filesystem/file-read.ts'

const MAX_TEXT_PREVIEW_BYTES = 256 * 1024
const IMAGE_SIGNATURE_BYTES = 12

const IMAGE_SIGNATURES: Readonly<Record<WorkspaceImagePreviewMediaType, RegExp>> = {
  'image/png': /^\x89PNG\r\n\x1a\n/,
  'image/jpeg': /^\xff\xd8\xff/,
  'image/gif': /^GIF8[79]a/,
  'image/webp': /^RIFF.{4}WEBP/s,
}

export async function readWorkspaceFilePreview(
  target: WorkspacePaneFilesystemExecutionTarget,
  path: string,
  signal?: AbortSignal,
): Promise<WorkspaceFilePreview> {
  signal?.throwIfAborted()
  const { stream } = await openWorkspaceFileStream(target, path, signal)
  const chunks: Uint8Array[] = []
  let length = 0
  let mediaType: WorkspaceImagePreviewMediaType | undefined

  // Returning or throwing before EOF cancels the underlying file or SSH read.
  for await (const chunk of stream) {
    signal?.throwIfAborted()
    const nextLength = length + chunk.length
    if (!mediaType && nextLength > MAX_TEXT_PREVIEW_BYTES) {
      const prefix = Buffer.concat(
        [...chunks, chunk.subarray(0, MAX_TEXT_PREVIEW_BYTES - length)],
        MAX_TEXT_PREVIEW_BYTES,
      )
      const text = decodeTextPreview(prefix, true)
      if (text !== undefined) return { kind: 'text', text, truncated: true }
      mediaType = detectImageMediaType(prefix)
      if (!mediaType) return { kind: 'binary' }
    }
    if (nextLength > WORKSPACE_IMAGE_PREVIEW_MAX_BYTES) {
      throw new CodedError({ code: 'BAD_REQUEST', message: 'filetree.preview-image-too-large' })
    }
    chunks.push(chunk)
    length = nextLength
  }
  signal?.throwIfAborted()

  const bytes = Buffer.concat(chunks, length)
  if (!mediaType) {
    const text = decodeTextPreview(bytes, false)
    if (text !== undefined) return { kind: 'text', text, truncated: false }
    mediaType = detectImageMediaType(bytes)
  }
  return mediaType ? { kind: 'image', mediaType, base64: bytes.toString('base64') } : { kind: 'binary' }
}

function detectImageMediaType(bytes: Buffer): WorkspaceImagePreviewMediaType | undefined {
  const header = bytes.toString('latin1', 0, IMAGE_SIGNATURE_BYTES)
  return WORKSPACE_IMAGE_PREVIEW_MEDIA_TYPES.find((type) => IMAGE_SIGNATURES[type].test(header))
}

function decodeTextPreview(bytes: Uint8Array, truncated: boolean): string | undefined {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  try {
    // A truncated preview may end in the middle of a UTF-8 character.
    const text = decoder.decode(bytes, { stream: truncated })
    return text.includes('\0') ? undefined : text
  } catch {
    return undefined
  }
}
