import { computed, onScopeDispose, toValue, watch } from 'vue'
import type { MaybeRefOrGetter } from 'vue'
import { useFetchSettings } from '#/web/settings/runtime-fetch.ts'
import { useRepoSnapshotReadModel } from '#/web/repos/queries.ts'
import type { WorkspaceId } from '#/shared/workspace-locator.ts'
import type { GitBackgroundSyncTarget } from '#/shared/git-background-sync.ts'
import { backgroundSyncRegistration } from '#/web/repos/background-sync-registration.ts'

export function useBackgroundFetch({
  workspaceId,
  workspaceRuntimeId,
}: {
  workspaceId: MaybeRefOrGetter<WorkspaceId>
  workspaceRuntimeId: MaybeRefOrGetter<string>
}) {
  const snapshotReadModel = useRepoSnapshotReadModel(
    () => toValue(workspaceId),
    () => toValue(workspaceRuntimeId),
  )
  const hasRemotes = computed(() => snapshotReadModel.data.value?.snapshot.remote.hasRemotes === true)
  const fetchSettings = useFetchSettings()
  const fetchEnabled = computed(() => fetchSettings.value.fetchIntervalSec > 0)

  // This watch owns the authoritative declaration. A generation advance aborts
  // in-flight commands from the stale generation, so this declarative projection
  // rehydrates from the complete current target instead of replaying an opaque mutation.
  watch(
    [() => toValue(workspaceId), () => toValue(workspaceRuntimeId), hasRemotes, fetchEnabled],
    ([currentWorkspaceId, currentWorkspaceRuntimeId, remoteAvailable, enabled]) => {
      const targets: GitBackgroundSyncTarget[] =
        enabled && remoteAvailable
          ? [{ workspaceId: currentWorkspaceId, workspaceRuntimeId: currentWorkspaceRuntimeId }]
          : []
      backgroundSyncRegistration.setTargets(targets)
    },
    { immediate: true },
  )

  onScopeDispose(backgroundSyncRegistration.clearTargets)
}
