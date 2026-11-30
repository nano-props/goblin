import { computed, defineComponent, nextTick, ref, watch } from 'vue'
import type { FunctionalComponent } from 'vue'
import { toast } from 'vue-sonner'
import type { WorkspaceFilesystemNode } from '#/shared/api-types.ts'
import {
  workspacePaneFilesystemExecutionPath,
  workspacePaneFilesystemExecutionTargetKey,
  type WorkspaceCapabilities,
  type WorkspacePaneFilesystemExecutionTarget,
} from '#/shared/workspace-runtime.ts'
import { FiletreeFilePreview } from '#/web/components/workspace-pane/FiletreeFilePreview.tsx'
import { FiletreeView } from '#/web/components/workspace-pane/FiletreeView.tsx'
import { downloadWorkspaceFile } from '#/web/workspaces/filesystem/download.ts'
import { useWorkspaceFilesystemTree } from '#/web/hooks/useWorkspaceFilesystemTree.ts'
import { useStoreSelector } from '#/web/stores/store-selector.ts'
import { useT } from '#/web/stores/i18n-vue.ts'
import { filetreeActionDialogsStore } from '#/web/stores/workspaces/filetree-action-dialogs.ts'
import {
  emptyFiletreeInteractionSnapshot,
  filetreeInteractionScopeKey,
  filetreeInteractionStore,
} from '#/web/stores/workspaces/filetree-interaction-state.ts'
import {
  workspacePaneLocationExecutionTarget,
  type FilesystemWorkspacePaneLocation,
} from '#/web/workspace-pane/workspace-pane-location.ts'

interface WorkspaceFilesystemTabPanelProps {
  location: FilesystemWorkspacePaneLocation
  capabilities: WorkspaceCapabilities
}

export const WorkspaceFilesystemTabPanel: FunctionalComponent<WorkspaceFilesystemTabPanelProps> = (props) => {
  const executionTarget = workspacePaneLocationExecutionTarget(props.location)
  return (
    <ExecutionTargetFilesystemTabPanel
      key={workspacePaneFilesystemExecutionTargetKey(executionTarget)}
      location={props.location}
      capabilities={props.capabilities}
      executionTarget={executionTarget}
    />
  )
}

WorkspaceFilesystemTabPanel.props = ['location', 'capabilities']

interface ExecutionTargetFilesystemTabPanelProps extends WorkspaceFilesystemTabPanelProps {
  executionTarget: WorkspacePaneFilesystemExecutionTarget
}

const ExecutionTargetFilesystemTabPanel = defineComponent<ExecutionTargetFilesystemTabPanelProps>({
  name: 'ExecutionTargetFilesystemTabPanel',
  props: ['location', 'capabilities', 'executionTarget'],

  setup(props) {
    const t = useT()
    const { openTrashFileConfirm } = filetreeActionDialogsStore.getState()
    const rootPath = workspacePaneFilesystemExecutionPath(props.executionTarget)
    const interactionScopeKey = filetreeInteractionScopeKey(props.location.workspaceId, rootPath)
    const interactionByScope = useStoreSelector(filetreeInteractionStore, (state) => state.interactionByScope)
    const interactionSnapshot = computed(
      () => interactionByScope.value[interactionScopeKey] ?? emptyFiletreeInteractionSnapshot(),
    )
    const selectedKeys = computed(() => new Set(interactionSnapshot.value.selectedKeys))
    const expandedKeys = computed(() => new Set(interactionSnapshot.value.expandedKeys))
    const result = useWorkspaceFilesystemTree({
      target: props.executionTarget,
      expandedKeys: () => interactionSnapshot.value.expandedKeys,
    })
    const { setSelectedKeys, setExpandedKey, setTopVisibleRowIndex, setPreviewPath, pruneKeys } =
      filetreeInteractionStore.getState()
    const initialTopVisibleRowIndex = interactionSnapshot.value.topVisibleRowIndex
    const previewPath = computed(() => interactionSnapshot.value.previewPath)
    const filetreePanel = ref<HTMLDivElement | null>(null)
    let focusNewPreview = false

    function closePreview(): void {
      const panel = filetreePanel.value
      const focusedElement = document.activeElement
      const restoreFocus = panel?.parentElement?.contains(focusedElement) && !panel.contains(focusedElement)
      setPreviewPath(interactionScopeKey, undefined)
      if (!restoreFocus) return
      void nextTick(() => {
        if (!panel?.isConnected || previewPath.value) return
        if (document.activeElement !== focusedElement && document.activeElement !== document.body) return
        const row =
          panel.querySelector<HTMLElement>('[data-filetree-row][tabindex="0"]') ??
          panel.querySelector<HTMLElement>('[data-filetree-row]')
        const focusTarget = row ?? panel
        focusTarget.focus({ preventScroll: true })
      })
    }

    watch(
      () => {
        const path = previewPath.value
        return path && result.isFileMissing(path) ? path : undefined
      },
      (missingPath) => {
        if (missingPath) closePreview()
      },
      { immediate: true },
    )

    function downloadFile(path: string): void {
      downloadWorkspaceFile(props.executionTarget, path)
    }

    function changeSelectedKeys(keys: Set<string>): void {
      setSelectedKeys(interactionScopeKey, Array.from(keys))
    }

    function toggleDirectory(key: string, expanded: boolean): void {
      setExpandedKey(interactionScopeKey, key, expanded)
      if (!expanded) return
      void result.loadChildren(key).catch((error) => {
        const errorMessageKey = error instanceof Error ? error.message : 'dashboard.directory.read-failed'
        toast.error(t(errorMessageKey))
      })
    }

    function pruneInteractionKeys(validKeys: ReadonlySet<string>): void {
      pruneKeys(interactionScopeKey, validKeys, result.loadedPrefixes)
    }

    function updateTopVisibleRowIndex(topVisibleRowIndex: number): void {
      setTopVisibleRowIndex(interactionScopeKey, topVisibleRowIndex)
    }

    function requestTrashFile(node: WorkspaceFilesystemNode): void {
      if (node.kind !== 'file') return
      openTrashFileConfirm({ target: props.executionTarget, path: node.path, name: node.name })
    }

    return () => {
      const path = previewPath.value
      return (
        <div class="@container flex min-h-0 min-w-0 flex-1">
          <div
            class={
              path
                ? 'grid min-h-0 min-w-0 flex-1 grid-rows-[minmax(0,1fr)_minmax(0,2fr)] @xl:grid-cols-[minmax(12rem,1fr)_minmax(0,2fr)] @xl:grid-rows-[minmax(0,1fr)]'
                : 'flex min-h-0 min-w-0 flex-1'
            }
          >
            <div ref={filetreePanel} tabindex={-1} class="flex min-h-0 min-w-0 flex-1">
              <FiletreeView
                tree={result.tree}
                isInitialLoading={result.isInitialLoading}
                isReading={result.isReading}
                loadingKeys={result.loadingKeys}
                error={result.error}
                selectedKeys={selectedKeys.value}
                expandedKeys={expandedKeys.value}
                onSelectedKeysChange={changeSelectedKeys}
                onDirectoryRowToggle={toggleDirectory}
                onPruneKeys={pruneInteractionKeys}
                onRetry={result.refresh}
                initialTopVisibleRowIndex={initialTopVisibleRowIndex}
                scrollRestoreKey={interactionScopeKey}
                scrollRestoreReady={result.expandedDirectoryReadsSettled}
                onTopVisibleRowIndexChange={updateTopVisibleRowIndex}
                onOpenFile={(file) => {
                  focusNewPreview = true
                  setPreviewPath(interactionScopeKey, file.path)
                }}
                onDownloadFile={(file) => downloadFile(file.path)}
                onRequestTrashFile={props.capabilities.files.write ? requestTrashFile : undefined}
              />
            </div>
            {path && (
              <FiletreeFilePreview
                key={path}
                target={props.executionTarget}
                path={path}
                focusOnMount={focusNewPreview}
                onClose={closePreview}
                onDownload={() => downloadFile(path)}
              />
            )}
          </div>
        </div>
      )
    }
  },
})
