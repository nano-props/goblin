import { ExternalLink, Hash, Tag } from '@lucide/vue'
import { defineComponent } from 'vue'
import { toast } from 'vue-sonner'
import { Button } from '#/web/components/ui/button.tsx'
import { GitHubMark } from '#/web/components/GitHubMark.tsx'
import { SettingsCard, SettingsListItem } from '#/web/components/settings/SettingsPrimitives.tsx'
import { openProjectGitHub } from '#/web/app/shell-client.ts'
import { useT } from '#/web/stores/i18n-vue.ts'
import { cn } from '#/web/lib/cn.ts'
import { hostInfoStore, selectHostBuildInfo } from '#/web/stores/host-info.ts'
import { useStoreSelector } from '#/web/stores/store-selector.ts'

const appIconUrl = new URL('../../../../../assets/icon.png', import.meta.url).href

export const AboutSection = defineComponent({
  name: 'AboutSection',
  setup() {
    const t = useT()
    const build = useStoreSelector(hostInfoStore, selectHostBuildInfo)

    return () => (
      <SettingsCard as="ul">
        <SettingsListItem as="li" size="xl">
          <img src={appIconUrl} alt="Goblin" class="size-8 shrink-0 rounded-lg" />
          <div class="min-w-0 flex-1">
            <span class="truncate text-sm font-medium text-foreground">{t('about.app')}</span>
          </div>
        </SettingsListItem>
        <SettingsListItem as="li" size="xl">
          <span class="flex size-8 shrink-0 items-center justify-center rounded-xl bg-muted text-muted-foreground">
            <Tag size={16} />
          </span>
          <div class="min-w-0 flex-1">
            <span class="truncate text-sm font-medium text-foreground">{t('about.version')}</span>
          </div>
          <span class="shrink-0 font-mono text-xs text-muted-foreground">{build.value.version}</span>
        </SettingsListItem>
        <SettingsListItem as="li" size="xl">
          <span class="flex size-8 shrink-0 items-center justify-center rounded-xl bg-muted text-muted-foreground">
            <Hash size={16} />
          </span>
          <div class="min-w-0 flex-1">
            <span class="truncate text-sm font-medium text-foreground">{t('about.build')}</span>
          </div>
          <span class={cn('shrink-0 text-xs text-muted-foreground', build.value.commit ? 'font-mono' : 'font-sans')}>
            {build.value.commit ?? t('about.build.unknown')}
          </span>
        </SettingsListItem>
        <SettingsListItem as="li" size="xl">
          <span class="flex size-8 shrink-0 items-center justify-center rounded-xl bg-muted text-muted-foreground">
            <GitHubMark class="size-4" />
          </span>
          <div class="min-w-0 flex-1">
            <span class="truncate text-sm font-medium text-foreground">{t('about.github')}</span>
            <p class="mt-0.5 truncate text-xs text-muted-foreground">{t('about.github.body')}</p>
          </div>
          <Button
            type="button"
            data-interactive
            variant="ghost"
            size="icon-lg"
            onClick={() => {
              void openProjectGitHub().catch((err: unknown) => {
                toast.error(t('error.unknown'), { description: err instanceof Error ? err.message : String(err) })
              })
            }}
            class="shrink-0 text-muted-foreground hover:text-accent-foreground"
            aria-label={t('settings.open-github')}
          >
            <ExternalLink class="size-3.5" />
          </Button>
        </SettingsListItem>
      </SettingsCard>
    )
  },
})
