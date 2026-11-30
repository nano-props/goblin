import type { WorkspaceFilePreview } from '#/shared/api-types.ts'
import type { WorkspacePaneFilesystemExecutionTarget } from '#/shared/workspace-runtime.ts'
import { openWorkspaceFileStream } from '#/server/workspaces/filesystem/file-read.ts'

const MAX_PREVIEW_BYTES = 256 * 1024

export async function readWorkspaceFilePreview(
  target: WorkspacePaneFilesystemExecutionTarget,
  path: string,
  signal?: AbortSignal,
): Promise<WorkspaceFilePreview> {
  signal?.throwIfAborted()
  const { stream } = await openWorkspaceFileStream(target, path, signal)
  const buffer = new Uint8Array(MAX_PREVIEW_BYTES)
  let length = 0
  let truncated = false

  // The stream iterator cancels the underlying file or SSH read when we reach the limit.
  for await (const chunk of stream) {
    signal?.throwIfAborted()
    const accepted = chunk.subarray(0, buffer.length - length)
    buffer.set(accepted, length)
    length += accepted.length
    if (accepted.length < chunk.length) {
      truncated = true
      break
    }
  }
  signal?.throwIfAborted()

  const decoder = new TextDecoder('utf-8', { fatal: true })
  try {
    // A truncated preview may end in the middle of a UTF-8 character.
    const text = decoder.decode(buffer.subarray(0, length), { stream: truncated })
    return text.includes('\0') ? { kind: 'binary' } : { kind: 'text', text, truncated }
  } catch {
    return { kind: 'binary' }
  }
}
