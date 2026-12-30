import { PO_REGIONS, useT, type WebTemplateContribution } from '@agimon-ai/po-core/web';
import { ArrowLeftIcon, Button } from '@agimon-ai/po-web-components';
import { useDashboardRoute } from '@agimon-ai/po-web-dashboard';
import { refreshWebPluginCompositions } from '@agimon-ai/po-web-dashboard';
import {
  DEFAULT_REPOSITORY_SETTINGS_SECTION,
  DEFAULT_SETTINGS_SECTION,
  movedSettingsLayer,
  settingsSection,
} from '@agimon-ai/po-web-dashboard';
import {
  sessionsStore,
  settingsReturnLink,
  usePreviousSettingsSection,
  useSettingsReturn,
} from '@agimon-ai/po-web-dashboard';
import { useWebPluginRegistry } from '@agimon-ai/po-web-dashboard';
import { RepositoryWorkspace } from '@agimon-ai/po-web-dashboard/views';
import { SettingsMenu, SettingsScopeBar } from '@agimon-ai/po-web-dashboard/views';
import { SettingsSectionBody } from '@agimon-ai/po-web-dashboard/views';
import { Link, useNavigate } from '@tanstack/react-router';
import { useStore } from '@tanstack/react-store';
import type { ComponentProps } from 'react';
import { useEffect, useState } from 'react';

/** Settings have their own page frame, independent of session navigation. */
export function StudioSettings({
  onShowWorkspaces,
  isSignedInWorkerOrigin = false,
  accountSettings,
  homeHosts,
  hostManagement = 'unavailable',
}: ComponentProps<WebTemplateContribution['app']> & { onShowWorkspaces?: () => void } = {}) {
  const t = useT();
  useWebPluginRegistry();
  const { section, workspaceId } = useDashboardRoute();
  const navigate = useNavigate();
  const activeId = useStore(sessionsStore, (state) => state.activeId);
  const returnTarget = useSettingsReturn(activeId);
  const previous = usePreviousSettingsSection(section);
  const [loadError, setLoadError] = useState<string>();
  const [repositoryReady, setRepositoryReady] = useState(false);
  const canManageHosts = hostManagement === 'available';
  const current = settingsSection(section, isSignedInWorkerOrigin, { canManageHosts });
  const workspace = current?.workspace ?? (section?.startsWith('repository-') ? 'repository' : 'general');

  useEffect(() => {
    if (current || (section === 'hosts' && hostManagement === 'loading')) return;
    if (workspace === 'repository' && !repositoryReady) return;
    let cancelled = false;
    void refreshWebPluginCompositions()
      .then(() => {
        if (cancelled || settingsSection(section, isSignedInWorkerOrigin, { canManageHosts })) return;
        // A page that moved to its plugin's own page keeps working from old links and bookmarks.
        const moved = movedSettingsLayer(section);
        if (moved !== undefined) {
          void navigate({
            to: '/plugins/$pluginId',
            params: { pluginId: moved },
            search: {
              workspace: workspaceId,
              ...(workspace === 'repository' ? { scope: 'workspace' as const } : {}),
            },
            hash: 'settings',
            replace: true,
          });
          return;
        }
        void navigate({
          to: '/settings/$section',
          params: { section: DEFAULT_SETTINGS_SECTION },
          search: { workspace: workspaceId },
          replace: true,
        });
      })
      .catch((error: unknown) => {
        if (!cancelled) setLoadError(error instanceof Error ? error.message : String(error));
      });
    return () => {
      cancelled = true;
    };
  }, [
    current,
    section,
    navigate,
    workspace,
    workspaceId,
    repositoryReady,
    hostManagement,
    canManageHosts,
    isSignedInWorkerOrigin,
  ]);

  return (
    <div
      data-testid="settings"
      data-po-region={PO_REGIONS.settings}
      className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-po-bg [--po-backdrop-blur:0px]"
    >
      <header
        data-po-region={PO_REGIONS.header}
        data-po-window-drag
        className="grid shrink-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2 border-b border-po-border py-2 pr-3 pl-[max(0.75rem,var(--po-window-inset-left,0px))] sm:h-14 sm:grid-cols-[auto_minmax(0,1fr)_auto] sm:py-0 sm:pr-6 sm:pl-[max(1.5rem,var(--po-window-inset-left,0px))]"
      >
        <div className="order-1 flex min-w-0 items-center gap-2 sm:order-none">
          <h1 className="truncate text-xl font-semibold text-po-hi">{t('template3d.settings.title', 'Settings')}</h1>
          {onShowWorkspaces && (
            <Button variant="ghost" size="sm" onClick={onShowWorkspaces}>
              {t('template3d.camp.options', 'Camp options')}
            </Button>
          )}
        </div>
        <div className="order-3 col-span-2 min-w-0 sm:order-none sm:col-span-1">
          <SettingsScopeBar
            hosts={homeHosts}
            isSignedInWorkerOrigin={isSignedInWorkerOrigin}
            canManageHosts={canManageHosts}
            active={current?.id ?? section}
            repositoryId={workspaceId}
          />
        </div>
        <Button asChild variant="outline" size="sm" className="order-2 gap-1.5 sm:order-none sm:justify-self-end">
          <Link
            {...(previous
              ? {
                  to: '/settings/$section' as const,
                  params: { section: previous.section },
                  search: { workspace: previous.workspaceId },
                }
              : settingsReturnLink(returnTarget))}
            data-testid="settings-close"
          >
            <ArrowLeftIcon aria-hidden className="size-3.5" />
            <span className="sm:hidden">{t('template3d.settings.back', 'Back')}</span>
            <span className="hidden sm:inline">
              {previous
                ? t('webDashboard.settings.backToSection', 'Back to {section}', {
                    section:
                      previous.label ??
                      settingsSection(previous.section, isSignedInWorkerOrigin, { canManageHosts })?.label ??
                      previous.section,
                  })
                : returnTarget.kind === 'session'
                  ? t('template3d.settings.backToSession', 'Back to session')
                  : returnTarget.kind === 'workspace'
                    ? t('template3d.settings.backToWorkspace', 'Back to workspace')
                    : t('template3d.settings.back', 'Back')}
            </span>
          </Link>
        </Button>
      </header>
      <main data-po-region={PO_REGIONS.content} className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {workspace === 'repository' ? (
          <RepositoryWorkspace
            isSignedInWorkerOrigin={isSignedInWorkerOrigin}
            key={workspaceId ?? 'remembered-workspace'}
            current={current ?? { id: section ?? '', label: '', detail: '', workspace: 'repository' }}
            initialRepositoryId={workspaceId}
            onRepositoryChange={(nextWorkspaceId) => {
              void navigate({
                to: '/settings/$section',
                params: { section: current?.id ?? section ?? DEFAULT_REPOSITORY_SETTINGS_SECTION },
                search: { workspace: nextWorkspaceId },
                replace: true,
              });
            }}
            onReady={setRepositoryReady}
          />
        ) : (
          <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
            <SettingsMenu
              hosts={homeHosts}
              isSignedInWorkerOrigin={isSignedInWorkerOrigin}
              canManageHosts={canManageHosts}
              active={current?.id}
              workspace="general"
              repositoryId={workspaceId}
            />
            <section
              data-testid="settings-content"
              className="min-w-0 flex-1 overflow-y-auto px-4 py-6 sm:px-6 sm:py-8 lg:px-8 lg:py-10"
            >
              {/* One column width for every page, so moving between sections does
                  not re-flow the reading line. */}
              <div className="mx-auto flex w-full max-w-5xl flex-col gap-8">
                {!current && loadError ? <p role="alert">{loadError}</p> : null}
                {section === 'hosts' && hostManagement === 'loading' ? (
                  <output>{t('template3d.settings.checkingHosts', 'Checking host access…')}</output>
                ) : null}
                <SettingsSectionBody
                  current={current}
                  isSignedInWorkerOrigin={isSignedInWorkerOrigin}
                  accountSettings={accountSettings}
                />
              </div>
            </section>
          </div>
        )}
      </main>
    </div>
  );
}
