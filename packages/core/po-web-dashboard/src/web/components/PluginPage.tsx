import { useT, type WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { Button, EmptyState, LoadingState, PuzzleIcon, SidebarIcon } from '@agimon-ai/po-web-components';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { useStore } from '@tanstack/react-store';
import { Children, createElement, type ReactNode } from 'react';

import { PLUGINS_ROUTE } from '../lib/dashboardRoute';
import { defaultHostId, qualifyHostId, splitHostId } from '../lib/hostIdentity';
import { webPluginCompositionStore, webPluginMountState } from '../lib/pluginCompositions';
import { HOST_SLOTS, hostSlotFillsForHost, registeredWebPluginHostIds } from '../lib/pluginRegistry';
import { pluginSlotFills } from '../lib/pluginSlotProps';
import { usePluginSlotProps } from '../stores/usePluginSlotProps';
import { workspaceHostLabelsStore } from '../stores/workspacesStore';

/**
 * The plugin page at `/page/<pageId>`: the `page` fill with that id, filling the main
 * area. The page draws its own title, so the host adds only the sidebar toggle a layout
 * with a drawer sidebar needs. `children` replaces the fill for a host-owned page such as
 * Plugins, which the layout hands in so the page keeps the same frame.
 */
export function PluginPage({
  pageId,
  sessionId,
  workspaceId,
  onShowSessions,
  navigationToggle = 'mobile',
  children,
  pageCapabilities,
  renderPageHeader,
}: {
  pageId: string;
  sessionId: string | null;
  workspaceId?: string;
  onShowSessions?: () => void;
  navigationToggle?: 'mobile' | 'always';
  children?: ReactNode;
  renderPageHeader?: WebPluginSlotProps['renderPageHeader'];
  pageCapabilities?: Pick<
    ReturnType<typeof usePluginSlotProps>,
    | 'openActionTarget'
    | 'openOrgChart'
    | 'openPersonalProfiles'
    | 'renderOrganizationChart'
    | 'organizationAvatarUrls'
    | 'profileWorkspaces'
  >;
}) {
  const t = useT();
  const navigate = useNavigate();
  const pageItemId = useSearch({
    strict: false,
    select: (search) => (typeof search.item === 'string' ? search.item : undefined),
  });
  const pageTab = useSearch({
    strict: false,
    select: (search) => (typeof search.tab === 'string' ? search.tab : undefined),
  });
  const owner = splitHostId(pageId);
  const localPageId = owner?.localId ?? pageId;
  const hostLabels = useStore(workspaceHostLabelsStore, (state) => state);
  const defaultHost = defaultHostId();
  const isUnqualifiedHostSpace = owner === undefined && workspaceId === undefined && localPageId === 'space';
  const effectivePageHostId = owner?.hostId ?? (isUnqualifiedHostSpace ? defaultHost : undefined);
  const effectiveSessionId = isUnqualifiedHostSpace ? null : sessionId;
  const props = usePluginSlotProps(effectiveSessionId, undefined, undefined, workspaceId, effectivePageHostId);
  const candidateHostIds = Array.from(new Set([defaultHost ?? 'local', ...registeredWebPluginHostIds()]));
  const pageHosts = candidateHostIds
    .filter((id) =>
      hostSlotFillsForHost(HOST_SLOTS.page, id === 'local' ? undefined : id).some((entry) => entry.id === localPageId),
    )
    .map((id) => ({
      id,
      label:
        hostLabels[id] ??
        (id === 'local' || id === defaultHost
          ? t('webDashboard.plugins.thisComputerLabel', 'This computer')
          : id.slice(0, 8)),
    }));
  const switchHostPage = (targetHostId: string) => {
    const nextPageId =
      targetHostId === 'local' || targetHostId === defaultHost ? localPageId : qualifyHostId(targetHostId, localPageId);
    void navigate({ to: '/page/$pageId', params: { pageId: nextPageId } });
  };
  const fills =
    owner !== undefined
      ? hostSlotFillsForHost(HOST_SLOTS.page, owner.hostId)
      : isUnqualifiedHostSpace
        ? hostSlotFillsForHost(HOST_SLOTS.page, defaultHost)
        : pluginSlotFills(HOST_SLOTS.page, sessionId, workspaceId);
  const workspaceOwner = workspaceId === undefined ? undefined : splitHostId(workspaceId);
  const fill =
    owner && workspaceId !== undefined && owner.hostId !== workspaceOwner?.hostId
      ? undefined
      : fills.find((entry) => entry.id === (owner?.localId ?? pageId));
  // The plugin that draws this page may still be loading; only a settled composition can say it is missing.
  const phase = useStore(
    webPluginCompositionStore,
    (state) =>
      webPluginMountState(workspaceId === undefined ? { scope: 'host' } : { scope: 'workspace', workspaceId }, state)
        .phase,
  );
  const loading = owner === undefined && (phase === 'idle' || phase === 'loading');
  return (
    <div
      data-testid={`plugin-page-${pageId}`}
      className="group/page flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
    >
      {onShowSessions ? (
        <div
          className={`shrink-0 px-3 pt-2 group-has-[[data-po-page-header]]/page:hidden ${navigationToggle === 'mobile' ? 'md:hidden' : ''}`}
        >
          <Button
            variant="ghost"
            size="icon-md"
            data-testid="mobile-sessions-open"
            title={t('webDashboard.common.showSessions', 'Show sessions')}
            aria-label={t('webDashboard.common.showSessions', 'Show sessions')}
            onClick={onShowSessions}
            className="rounded-lg bg-po-panel/60 text-po-text hover:bg-po-panel hover:text-po-hi"
          >
            <SidebarIcon aria-hidden className="size-4" />
          </Button>
        </div>
      ) : null}
      {/* Layouts hand in several conditional children, so an array of nulls must still fall back to the fill. */}
      {Children.toArray(children).length > 0 ? (
        children
      ) : fill?.component === undefined && loading ? (
        <LoadingState data-testid="plugin-page-loading" label={t('webDashboard.pluginPage.loading', 'Loading page')} />
      ) : fill?.component === undefined ? (
        <EmptyState
          icon={<PuzzleIcon />}
          title={t('webDashboard.pluginPage.unavailableTitle', 'This page is not available')}
          description={t(
            'webDashboard.pluginPage.unavailableDescription',
            'The plugin that draws it is not installed here.',
          )}
          action={{
            label: t('webDashboard.pluginPage.goToPlugins', 'Go to Plugins'),
            onAction: () => void navigate({ to: PLUGINS_ROUTE, search: { workspace: workspaceId } }),
          }}
        />
      ) : (
        createElement(fill.component, {
          ...props,
          ...pageCapabilities,
          renderPageHeader,
          pageItemId,
          ...(pageTab === undefined ? {} : { pageTab }),
          ...(pageHosts.length > 0 ? { pageHosts, switchHostPage } : {}),
        })
      )}
    </div>
  );
}
