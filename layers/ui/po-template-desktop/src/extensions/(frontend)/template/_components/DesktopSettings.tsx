import { PO_REGIONS, useT, type WebTemplateContribution } from '@agimon-ai/po-core/web';
import { useDashboardRoute } from '@agimon-ai/po-web-dashboard';
import { refreshWebPluginCompositions } from '@agimon-ai/po-web-dashboard';
import {
  DEFAULT_REPOSITORY_SETTINGS_SECTION,
  DEFAULT_SETTINGS_SECTION,
  movedSettingsLayer,
  settingsSection,
  usePreviousSettingsSection,
} from '@agimon-ai/po-web-dashboard';
import { useWebPluginRegistry } from '@agimon-ai/po-web-dashboard';
import { RepositoryWorkspace } from '@agimon-ai/po-web-dashboard/views';
import { SettingsMenu, SettingsScopeBar } from '@agimon-ai/po-web-dashboard/views';
import { SettingsSectionBody } from '@agimon-ai/po-web-dashboard/views';
import { Link, useNavigate } from '@tanstack/react-router';
import type { ComponentProps } from 'react';
import { useEffect, useState } from 'react';

/** Settings in a window: the window title says Settings and its close button leaves, so neither is repeated here. */
export function DesktopSettings({
  isSignedInWorkerOrigin = false,
  accountSettings,
  homeHosts,
  hostManagement = 'unavailable',
}: ComponentProps<WebTemplateContribution['app']> = {}) {
  const t = useT();
  useWebPluginRegistry();
  const { section, workspaceId } = useDashboardRoute();
  const navigate = useNavigate();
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
      data-po-region={PO_REGIONS.content}
      className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden"
    >
      {previous ? (
        <Link
          to="/settings/$section"
          params={{ section: previous.section }}
          search={{ workspace: previous.workspaceId }}
          className="px-4 py-2 text-sm text-po-text underline"
          data-testid="settings-back"
        >
          {t('webDashboard.settings.backToSection', 'Back to {section}', {
            section:
              previous.label ??
              settingsSection(previous.section, isSignedInWorkerOrigin, { canManageHosts })?.label ??
              previous.section,
          })}
        </Link>
      ) : null}
      <div className="shrink-0 border-b border-po-border px-4 py-2">
        <SettingsScopeBar
          hosts={homeHosts}
          isSignedInWorkerOrigin={isSignedInWorkerOrigin}
          canManageHosts={canManageHosts}
          active={current?.id ?? section}
          repositoryId={workspaceId}
        />
      </div>
      <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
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
                  <p role="status">{t('templateDesktop.settings.checkingHosts', 'Checking host access…')}</p>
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
