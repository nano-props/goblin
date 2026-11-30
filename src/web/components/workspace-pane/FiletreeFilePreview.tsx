import { Download, Loader2, RefreshCw, X } from '@lucide/vue'
import { defineComponent, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import type { WorkspaceFilePreview } from '#/shared/api-types.ts'
import type { WorkspacePaneFilesystemExecutionTarget } from '#/shared/workspace-runtime.ts'
import { Button } from '#/web/components/ui/button.tsx'
import { focusRingVisibleInset } from '#/web/components/ui/focus.ts'
import { ScrollArea } from '#/web/components/ui/scroll-area.tsx'
import { useT } from '#/web/stores/i18n-vue.ts'
import { getWorkspaceFilePreview } from '#/web/workspaces/filesystem/client.ts'

interface FiletreeFilePreviewProps {
  target: WorkspacePaneFilesystemExecutionTarget
  path: string
  focusOnMount: boolean
  onClose: () => void
  onDownload: () => void
}

type PreviewState = WorkspaceFilePreview | { kind: 'loading' } | { kind: 'error'; messageKey: string }

const PREVIEW_READ_ERROR_KEYS: ReadonlySet<string> = new Set([
  'error.file-not-found',
  'error.workspace-permission-denied',
  'error.request-timeout',
  'filetree.preview-image-too-large',
])

export const FiletreeFilePreview = defineComponent<FiletreeFilePreviewProps>({
  name: 'FiletreeFilePreview',
  props: ['target', 'path', 'focusOnMount', 'onClose', 'onDownload'],

  setup(props) {
    const t = useT()
    const heading = ref<HTMLElement | null>(null)
    const state = shallowRef<PreviewState>({ kind: 'loading' })
    let pending: AbortController | undefined

    async function load(focus: boolean): Promise<void> {
      if (pending) return
      const request = new AbortController()
      pending = request
      if (focus) heading.value?.focus({ preventScroll: true })
      state.value = { kind: 'loading' }
      try {
        const preview = await getWorkspaceFilePreview(props.target, props.path, request.signal)
        if (!request.signal.aborted) state.value = preview
      } catch (error) {
        if (request.signal.aborted) return
        const messageKey =
          error instanceof Error && PREVIEW_READ_ERROR_KEYS.has(error.message)
            ? error.message
            : 'filetree.preview-error'
        state.value = { kind: 'error', messageKey }
      } finally {
        pending = undefined
      }
    }

    const reload = () => load(true)
    onMounted(() => load(props.focusOnMount))
    onBeforeUnmount(() => pending?.abort())

    return () => {
      const preview = state.value
      const closeLabel = t('filetree.preview-close')
      const downloadLabel = t('filetree.download')
      const refreshLabel = t('filetree.preview-refresh')
      return (
        <section
          aria-label={t('filetree.preview')}
          aria-keyshortcuts="Escape"
          class="flex min-h-0 min-w-0 flex-col border-t border-border bg-background @xl:border-t-0 @xl:border-l"
          onKeydown={(event: KeyboardEvent) => {
            if (event.defaultPrevented || event.key !== 'Escape') return
            event.preventDefault()
            event.stopPropagation()
            props.onClose()
          }}
        >
          <header class="flex min-h-9 shrink-0 items-center gap-1 border-b border-border bg-muted/40 px-2">
            <h3
              ref={heading}
              tabindex={-1}
              title={props.path}
              class={`min-w-0 flex-1 truncate rounded-sm px-1 py-0.5 font-mono text-xs outline-none ${focusRingVisibleInset}`}
            >
              {props.path}
            </h3>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              title={refreshLabel}
              aria-label={refreshLabel}
              disabled={preview.kind === 'loading'}
              onClick={reload}
            >
              <RefreshCw />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              title={downloadLabel}
              aria-label={downloadLabel}
              onClick={props.onDownload}
            >
              <Download />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              title={closeLabel}
              aria-label={closeLabel}
              onClick={props.onClose}
            >
              <X />
            </Button>
          </header>
          {preview.kind === 'image' ? (
            <div class="min-h-0 flex-1 bg-muted/20 p-3">
              <img
                src={`data:${preview.mediaType};base64,${preview.base64}`}
                alt={props.path}
                class="block size-full object-scale-down"
                onError={() => {
                  if (state.value !== preview) return
                  state.value = { kind: 'error', messageKey: 'filetree.preview-image-decode-error' }
                }}
              />
            </div>
          ) : preview.kind === 'text' && preview.text !== '' ? (
            <>
              {preview.truncated && (
                <p
                  role="status"
                  class="border-b border-warning-border bg-warning-surface px-3 py-1.5 text-xs text-warning"
                >
                  {t('filetree.preview-truncated')}
                </p>
              )}
              <ScrollArea class="min-h-0 flex-1" orientation="both" scrollbarMode="compact">
                <pre
                  tabindex={0}
                  class={`min-w-max px-3 py-2 font-mono text-xs leading-5 outline-none [tab-size:4] ${focusRingVisibleInset}`}
                >
                  {preview.text}
                </pre>
              </ScrollArea>
            </>
          ) : (
            <div class="flex flex-1 items-center justify-center gap-2 px-4 text-center text-sm text-muted-foreground">
              {preview.kind === 'loading' && (
                <p role="status" class="flex items-center gap-2">
                  <Loader2 class="size-4 motion-safe:animate-spin" />
                  {t('filetree.preview-loading')}
                </p>
              )}
              {preview.kind === 'error' && (
                <div class="space-y-2">
                  <p role="alert">{t(preview.messageKey)}</p>
                  <Button type="button" onClick={reload}>
                    {t('error.try-again')}
                  </Button>
                </div>
              )}
              {preview.kind === 'binary' && <p>{t('filetree.preview-binary')}</p>}
              {preview.kind === 'text' && <p>{t('filetree.preview-empty')}</p>}
            </div>
          )}
        </section>
      )
    }
  },
})
