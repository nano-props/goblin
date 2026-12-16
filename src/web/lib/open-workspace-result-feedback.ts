import { toast } from 'vue-sonner'
import type { CloseWorkspaceResult, OpenWorkspaceResult } from '#/web/stores/workspaces/types.ts'

export function reportOpenWorkspaceUncertainty(
  result: OpenWorkspaceResult,
  t: (key: string) => string,
  options: { descriptionPrefix?: string } = {},
): boolean {
  if (result.ok || result.kind !== 'uncertain') return false
  const description = options.descriptionPrefix
    ? `${options.descriptionPrefix}\n${t(result.message)}`
    : t(result.message)
  toast.warning(description, { id: 'workspace-open-outcome-uncertain' })
  return true
}

export function reportCloseWorkspaceFailure(result: CloseWorkspaceResult, t: (key: string) => string): boolean {
  if (result.ok) return false
  if (result.kind === 'uncertain') toast.warning(t(result.message))
  else toast.error(t(result.message))
  return true
}
