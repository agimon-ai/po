import { assistantCardLabel } from '@agimon-ai/po-core/hubChannel';
import {
  HOME_GRID_SLOT,
  HOME_TAB_SLOT,
  parseHomeGridContribution,
  useT,
  type DashboardTileData,
  type HomeAttentionCountSource,
  type OpenSettingsOptions,
} from '@agimon-ai/po-core/web';
import {
  Badge,
  Button,
  CtaCard,
  EmptyState,
  type EmptyStateProps,
  GridIcon,
  MonitorIcon,
  Panel,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  ServerIcon,
  SidebarIcon,
  Tabs,
  TabsContent,
} from '@agimon-ai/po-web-components';
import { fetchWithStepUpForHost } from '@agimon-ai/po-web-security/browser';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { useStore } from '@tanstack/react-store';
import { createElement, Fragment, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';

import { homeActivity, type HomeHostRead, type HomeTarget } from '../lib/homeActivity';
import { homeAppEntries, homeFillId, homePageRoute } from '../lib/homeApps';
import { homeRequestFocus, localHomeRequest, type HomeRequestIntent } from '../lib/homeAttention';
import { HOME_TODAY_TAB, homeGridTab, homePluginTabs, homeTabEntries } from '../lib/homeTabs';
import { qualifyHostId, splitHostId } from '../lib/hostIdentity';
import { pendingCoordinationReviews } from '../lib/orgChartModel';
import {
  dashboardTileFills,
  dashboardTileFillsAcrossHosts,
  hostSlotFillsAcrossHosts,
  pluginActivityGroups,
  pluginHomeContributions,
  registeredWebPluginHostIds,
  webPluginRegistryForHost,
  HOST_SLOTS,
  legacyHomeAppFills,
  parseDashboardTileData,
  type InstalledHomeContribution,
} from '../lib/pluginRegistry';
import { workspaceName } from '../lib/sessionRailModel';
import { invokeServerMethod, transportForHost } from '../lib/transport';
import { accountStore } from '../stores/accountStore';
import { useCoordinationHosts } from '../stores/coordinationStore';
import { useDashboardState, useHostInventory, type DashboardHostInventory } from '../stores/dashboardStateStore';
import { setPendingNoticeFocus } from '../stores/inAppNoticeStore';
import { focusMessage, messageRows } from '../stores/messageFocus';
import { openGeneralSession } from '../stores/newSessionStore';
import { railSummaries } from '../stores/railSummaryStore';
import { pinnedIdsForScope, pinScopeKeyForAccount, sessionPinsStore } from '../stores/sessionPinsStore';
import { sessionsStore, useRailEntries } from '../stores/sessionsStore';
import { openTransientTab } from '../stores/transientTabsStore';
import { setDockOpen, setDockTab } from '../stores/uiStore';
import { useHomeReads } from '../stores/useHomeReads';
import { useHomeTabs } from '../stores/useHomeTabs';
import { usePluginSlotProps } from '../stores/usePluginSlotProps';
import { useSessionAvatars } from '../stores/useSessionAvatars';
import { useWebPluginRegistry } from '../stores/useWebPluginRegistry';
import { workspaceHostLabelsStore, workspacesStore } from '../stores/workspacesStore';
import { AccessCard } from './AccountJourney';
import { useAccountRelay, openRelay } from './accountRelay';
import { DashboardTileGrid, type DashboardTileView } from './DashboardTileGrid';
import { HomeActivity } from './HomeActivity';
import { HomeTabStrip } from './HomeTabStrip';
import { HomeTabWidgets } from './HomeTabWidgets';
import { OrganizationChartLink } from './OrganizationChartLink';
import { HomeSetupChecklist } from './SetupChecklist';

export interface HomeHost {
  id: string;
  name: string;
  connected?: boolean;
  person?: { issuer: string; subject: string };
  /** Local plugin ids admitted by the shell's package fingerprint check. Missing means none. */
  admittedPluginIds?: readonly string[];
  openOnHostUrl?: string;
}

export interface HomeViewProps {
  hosts?: readonly HomeHost[];
  hostInventory?: DashboardHostInventory;
  tiles?: readonly (DashboardTileView & { hostId?: string })[];
  /** Legacy callers may still supply full cards; new callers supply ordered tiles instead. */
  main?: readonly ReactNode[];
  side?: readonly ReactNode[];
  title?: string;
  emptyTitle?: string;
  emptyDescription?: string;
  /** How the empty card reads: a whole page for a missing workspace, an error tone with Retry for a failed load. */
  empty?: Pick<EmptyStateProps, 'size' | 'tone' | 'icon' | 'action'>;
  onShowSessions?: () => void;
  navigationToggle?: 'mobile' | 'always';
  /** Drawn on a template's own background, such as a desktop: no page background and no heading. */
  bare?: boolean;
}

function SessionsToggle({
  onShowSessions,
  navigationToggle,
}: {
  onShowSessions: () => void;
  navigationToggle: 'mobile' | 'always';
}) {
  const t = useT();
  return (
    <div className={`shrink-0 px-3 pt-2 ${navigationToggle === 'mobile' ? 'md:hidden' : ''}`}>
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
  );
}

function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  const platform =
    (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ??
    navigator.platform ??
    navigator.userAgent ??
    '';
  return /mac/iu.test(platform);
}

function localHostLabel(t: ReturnType<typeof useT>): string {
  return isMacPlatform() ? t('webDashboard.inventory.local', 'This Mac') : t('webDashboard.home.thisHost', 'This host');
}

function normalizeHostName(host: { id: string; name: string }, t: ReturnType<typeof useT>): string {
  if (
    host.id === 'local' &&
    (!host.name || host.name === 'This host' || host.name === t('webDashboard.home.thisHost', 'This host'))
  ) {
    return localHostLabel(t);
  }
  return host.name;
}

/** Shown only with more than one host: a single host has nothing to filter. */
function HostFilter({
  inventory,
  hosts,
  value,
  onChange,
}: {
  inventory: DashboardHostInventory;
  hosts: readonly HomeHost[];
  value: string;
  onChange: (value: string) => void;
}) {
  const t = useT();
  useEffect(() => {
    if (inventory?.status === 'available' && value !== 'all' && !hosts.some((host) => host.id === value))
      onChange('all');
  }, [inventory, hosts, value, onChange]);
  if (hosts.length < 2 && value === 'all') return null;
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger aria-label={t('webDashboard.home.filterByHost', 'Filter by host')} className="w-fit">
        <SelectValue>
          {value === 'all'
            ? t('webDashboard.home.allLocations', 'All locations')
            : (hosts.find((host) => host.id === value)?.name ?? value)}
        </SelectValue>
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="all">{t('webDashboard.home.allLocations', 'All locations')}</SelectItem>
        {hosts.map((host) => (
          <SelectItem key={host.id} value={host.id}>
            {host.name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** Calm status strip for offline or unreachable locations, with a retry action when available. */
function HostStatusNotice({ inventory, value }: { inventory: DashboardHostInventory; value: string }) {
  const t = useT();
  if (!inventory) return null;
  const disconnected = inventory.hosts
    .filter((host) => (value === 'all' || host.id === value) && host.connectivity !== 'connected')
    .map((host) => ({
      id: host.id,
      name: normalizeHostName(host, t),
      connectivity: host.connectivity,
    }));
  if (disconnected.length === 0 && inventory.status !== 'error') return null;
  return (
    <Panel role="status" className="flex flex-wrap items-center gap-3 bg-po-panel/80 px-4 py-3 text-sm text-po-text">
      <MonitorIcon aria-hidden className="size-4 shrink-0 text-po-dim" />
      <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {disconnected.length > 0 ? (
          disconnected.map((host) => (
            <span key={host.id}>
              {host.connectivity === 'reconnecting'
                ? t('webDashboard.home.hostReconnecting', '{host} is reconnecting', { host: host.name })
                : t('webDashboard.home.hostOffline', '{host} is offline', { host: host.name })}
            </span>
          ))
        ) : (
          <span>{t('webDashboard.home.locationsUnavailable', 'Some locations are offline')}</span>
        )}
      </span>
      <Button
        variant="link"
        size="sm"
        className="h-auto p-0 font-medium text-po-green underline underline-offset-4 hover:text-po-hi"
        onClick={() => inventory.retry()}
      >
        {t('webDashboard.home.retry', 'Retry')}
      </Button>
    </Panel>
  );
}

/** The Workspace dashboard frame, independent of plugins, navigation and data loading. */
export function HomeView({
  tiles,
  hosts: suppliedHosts = [],
  hostInventory: suppliedInventory,
  main = [],
  side = [],
  title: suppliedTitle,
  emptyTitle: suppliedEmptyTitle,
  emptyDescription: suppliedEmptyDescription,
  empty,
  onShowSessions,
  navigationToggle = 'mobile',
  bare = false,
}: HomeViewProps) {
  const t = useT();
  const title = suppliedTitle ?? t('webDashboard.home.title', 'Home');
  const emptyTitle = suppliedEmptyTitle ?? t('webDashboard.home.emptyTitle', 'Nothing on Home yet');
  const emptyDescription =
    suppliedEmptyDescription ?? t('webDashboard.home.emptyDescription', 'Apps you add show up here.');
  const shared = useHostInventory();
  const inventory = suppliedInventory ?? shared;
  const hosts = (inventory?.hosts ?? suppliedHosts).map((host) => ({ ...host, name: normalizeHostName(host, t) }));
  const [hostFilter, setHostFilter] = useState('all');
  const all = tiles ?? [
    ...main.map((body, index): DashboardTileView => ({ id: `main-${index}`, size: 'wide', body, legacy: true })),
    ...side.map((body, index): DashboardTileView => ({ id: `side-${index}`, size: 'small', body, legacy: true })),
  ];
  const entries = all.filter((tile) => hostFilter === 'all' || ('hostId' in tile && tile.hostId === hostFilter));
  return (
    <section
      aria-label={title}
      data-testid="home-page"
      data-scroll-restoration-id="workspace-page"
      className={`flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto font-sans text-base text-po-text ${bare ? '' : 'bg-po-bg'}`}
    >
      {onShowSessions ? <SessionsToggle onShowSessions={onShowSessions} navigationToggle={navigationToggle} /> : null}
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 px-4 py-6 md:px-8 md:py-8">
        <div className="flex flex-wrap items-center justify-between gap-4">
          {bare ? null : <h1 className="text-2xl font-semibold text-po-hi">{title}</h1>}
          <HostFilter inventory={inventory} hosts={hosts} value={hostFilter} onChange={setHostFilter} />
        </div>
        <HostStatusNotice inventory={inventory} value={hostFilter} />
        {entries.length === 0 && all.length > 0 ? (
          // The filter hides every app; Home itself is not empty.
          <EmptyState
            icon={<ServerIcon />}
            title={t('webDashboard.home.noHostAppsTitle', 'No apps on this host')}
            description={t(
              'webDashboard.home.noHostAppsDescription',
              'Apps from your other hosts are hidden by the host filter.',
            )}
            secondaryAction={{
              label: t('webDashboard.home.showAllHosts', 'Show all hosts'),
              onAction: () => setHostFilter('all'),
            }}
          />
        ) : entries.length === 0 ? (
          <EmptyState icon={<GridIcon />} title={emptyTitle} description={emptyDescription} {...empty} />
        ) : (
          <DashboardTileGrid tiles={entries} />
        )}
      </div>
    </section>
  );
}

type HostTile = DashboardTileView & {
  /** The plugin tab that holds it. Absent on Today. */
  tab?: string;
  hostId?: string;
};

const unique = (entries: readonly InstalledHomeContribution[]) => [
  ...new Map(entries.map((entry) => [JSON.stringify([entry.pluginId, entry.id, entry.mount]), entry])).values(),
];

function homePluginAdmitted(hosts: readonly Omit<HomeHost, 'name'>[], hostId: string, pluginId: string): boolean {
  return (
    hosts.find(({ id }) => id === hostId)?.admittedPluginIds?.includes(splitHostId(pluginId)?.localId ?? pluginId) ===
    true
  );
}
function homeAttentionFills(hosts: readonly Omit<HomeHost, 'name'>[]) {
  const local = hosts.find(({ id }) => id === 'local');
  return [
    ...(hosts.length === 0 || local !== undefined
      ? webPluginRegistryForHost()
          .hostSlotFills(HOST_SLOTS.homeAttention)
          .map((fill) => ({
            fill,
            hostId: local?.id,
            key: JSON.stringify([fill.pluginId, fill.id]),
          }))
      : []),
    ...hostSlotFillsAcrossHosts(
      hosts.filter(({ id }) => id !== 'local'),
      HOST_SLOTS.homeAttention,
      (hostId, pluginId) => homePluginAdmitted(hosts, hostId, pluginId),
    ),
  ];
}

function isHomeAttentionCountSource(data: unknown): data is HomeAttentionCountSource {
  return (
    typeof data === 'object' &&
    data !== null &&
    'subscribe' in data &&
    typeof data.subscribe === 'function' &&
    'getSnapshot' in data &&
    typeof data.getSnapshot === 'function'
  );
}

function useHomeMessages(order: readonly string[], byId: ReturnType<typeof useRailEntries>, filter: string) {
  const summaries = useStore(railSummaries);
  const readable = order.filter(
    (id) =>
      byId[id] &&
      byId[id].attach !== 'refused' &&
      (filter === 'all' || (splitHostId(id)?.hostId ?? 'local') === filter),
  );
  return { summaries, readable, messages: messageRows(readable, summaries) };
}

/** Subscribe while away from Home too; resolving a card, not visiting Home, changes the count. */
export function useHomeAttentionCount(hosts?: readonly HomeHost[]): number {
  const revision = useWebPluginRegistry();
  const [filter] = useDashboardState('home/reporting-host-filter', 'all');
  const order = useStore(sessionsStore, (state) => state.order);
  const byId = useRailEntries();
  const { messages } = useHomeMessages(order, byId, filter);
  const { subscribe, getSnapshot } = useMemo(() => {
    const sources = new Set(
      homeAttentionFills(hosts ?? registeredWebPluginHostIds().map((id) => ({ id })))
        .filter(
          ({ fill, hostId }) => fill.component !== undefined && (filter === 'all' || (hostId ?? 'local') === filter),
        )
        .map(({ fill }) => fill.data)
        .filter(isHomeAttentionCountSource),
    );
    return {
      subscribe: (listener: () => void) => {
        const stops = Array.from(sources, (source) => source.subscribe(listener));
        return () => stops.forEach((stop) => stop());
      },
      getSnapshot: () => {
        let total = 0;
        for (const source of sources) {
          const count = source.getSnapshot();
          if (Number.isSafeInteger(count) && count > 0) total += count;
        }
        return total;
      },
    };
  }, [hosts, revision, filter]);
  return messages.length + useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function openHomeTarget(
  target: HomeTarget,
  navigate: (
    options:
      | { to: '/session/$sessionId'; params: { sessionId: string } }
      | { to: '/session/$sessionId/$tabId'; params: { sessionId: string; tabId: string } },
  ) => unknown,
): void {
  // Request pointers belong to the Home approval fill, never a generic session or Activity queue.
  if (target.requestId !== undefined) return;
  if (target.destination !== undefined) {
    const group = pluginActivityGroups(target.sessionId).find((candidate) => candidate.name === target.destination);
    const tab = group?.transientTab?.();
    if (tab !== undefined) {
      openTransientTab(target.sessionId, tab);
      void navigate({ to: '/session/$sessionId/$tabId', params: { sessionId: target.sessionId, tabId: tab.id } });
      return;
    }
    setPendingNoticeFocus({ sessionId: target.sessionId, destination: target.destination });
    setDockTab(target.sessionId, 'activity');
    setDockOpen(true);
  }
  void navigate({ to: '/session/$sessionId', params: { sessionId: target.sessionId } });
}

/** Home joins host fills and session facts independently of the focused session or workspace. */
export function HomePageContent({
  SessionInventory,
  OrganizationChart,
  renderPageHeader,
  onShowSessions,
  navigationToggle = 'mobile',
  bare,
  hosts: suppliedHosts,
  hostInventory: suppliedInventory,
  requestIntent,
  onRequestConsumed,
}: {
  renderPageHeader?: import('./HomeActivity').HomeActivityProps['renderPageHeader'];
  SessionInventory: import('react').ComponentType<{
    inventory?: import('./accountRelay').ReviewWorkspace[];
    selection?: readonly import('./accountRelay').SelectedWorkspace[];
  }>;
  /** One computer's chart, lent to grid tiles: a plugin declares where it goes, and only Home can draw it. */
  OrganizationChart: import('react').ComponentType<{
    host: { id: string; name: string };
    sessionIds: readonly string[];
    onSetUp: () => void;
  }>;
  requestIntent?: HomeRequestIntent;
  onRequestConsumed?: () => void;
  onShowSessions?: () => void;
  navigationToggle?: 'mobile' | 'always';
  bare?: boolean;
  hosts?: readonly HomeHost[];
  hostInventory?: DashboardHostInventory;
}) {
  const t = useT();
  const props = usePluginSlotProps(null);
  const navigate = useNavigate();
  const labels = useStore(workspaceHostLabelsStore, (state) => state);
  const [hostFilter, setHostFilter] = useDashboardState('home/reporting-host-filter', 'all');
  const [showEarlier, setShowEarlier] = useState(false);
  // The open tab lives in the address, so a refresh, a bookmark and Back all keep it.
  const selectedTab: string | undefined = useSearch({ strict: false, select: (search) => search.tab });
  const order = useStore(sessionsStore, (state) => state.order);
  const byId = useRailEntries();
  const workspaceOrder = useStore(workspacesStore, (state) => state.order);
  const avatarUrls = useSessionAvatars(order, byId);
  const account = useStore(accountStore, (state) => state);
  const pins = useStore(sessionPinsStore, (state) => pinnedIdsForScope(state, pinScopeKeyForAccount(account)));
  const workspaces = useStore(workspacesStore, (state) => state.byId);
  const relay = useAccountRelay();
  const [inventoryAccount, showInventory] = useState<typeof account.account>();
  const shared = useHostInventory();
  const inventory = suppliedInventory ?? shared;
  const hosts: readonly HomeHost[] = (
    inventory?.hosts ??
    suppliedHosts ??
    registeredWebPluginHostIds().map((id) => ({
      id,
      name: labels[id] ?? t('webDashboard.home.computer', 'Computer {id}', { id: id.slice(0, 8) }),
    }))
  ).map((host) => ({ ...host, name: normalizeHostName(host, t) }));
  const several = hosts.length > 1;
  const remoteHosts = hosts.filter((host) => host.id !== 'local');
  const localHost = hosts.find((host) => host.id === 'local');
  const tabHosts = hosts.length === 0 ? [{ id: 'local', name: localHostLabel(t) }] : hosts;
  const tabSnapshots = useHomeTabs(tabHosts.map(({ id }) => id));
  const visible = (hostId: string | undefined) => hostFilter === 'all' || (hostId ?? 'local') === hostFilter;
  const admitted = (hostId: string, pluginId: string) => homePluginAdmitted(hosts, hostId, pluginId);
  const dashboardRequests = useMemo(
    () => Object.fromEntries(remoteHosts.map(({ id }) => [id, fetchWithStepUpForHost(id)])),
    [hosts],
  );
  const forHost = (hostId: string | undefined) =>
    hostId === undefined || hostId === 'local'
      ? props
      : {
          ...props,
          dashboardApi: { key: hostId, request: dashboardRequests[hostId] },
          spaceTransport: {
            hostId,
            hostLabel: hosts.find((entry) => entry.id === hostId)?.name,
            request: dashboardRequests[hostId],
          },
          // A remote host's fills know only its local session ids; the rail keys them by host.
          openSession: (sessionId: string, options?: { destination?: string; dockFace?: string }) =>
            props.openSession?.(qualifyHostId(hostId, sessionId), options),
          openPage: (pageId: string, itemId?: string) => {
            void navigate({
              to: '/page/$pageId',
              params: { pageId: homePageRoute(hostId, pageId).pageId },
              ...(itemId === undefined ? {} : { search: { item: itemId } }),
            });
          },
          openSettings: (section: string, options?: OpenSettingsOptions) => {
            void navigate({
              to: '/settings/$section',
              params: { section: qualifyHostId(hostId, section) },
              hash: options?.anchor,
            });
          },
        };
  // ponytail: an attention card left idle on another host still shows its host badge; render the badge inside the card when one renders nothing often.
  const tag = (hostId: string | undefined, body: ReactNode) =>
    hostId === undefined || hostId === 'local' || !several ? (
      body
    ) : (
      <>
        <Badge>{hosts.find((host) => host.id === hostId)?.name ?? hostId}</Badge>
        {body}
      </>
    );
  const localFills =
    hosts.length === 0 || localHost !== undefined
      ? [
          ...dashboardTileFills({ scope: 'host' }),
          ...webPluginRegistryForHost().hostSlotFills(HOME_GRID_SLOT),
          ...legacyHomeAppFills(),
        ].map((fill) => ({
          fill,
          hostId: localHost?.id,
          key: JSON.stringify([fill.pluginId, homeFillId(fill)]),
        }))
      : [];
  const fills = [
    ...localFills,
    ...dashboardTileFillsAcrossHosts(remoteHosts, admitted),
    ...hostSlotFillsAcrossHosts(remoteHosts, HOME_GRID_SLOT, admitted),
    ...homeAppEntries(remoteHosts, (id) =>
      webPluginRegistryForHost(id)
        .legacyHomeAppFills()
        .filter((fill) => admitted(id, fill.pluginId)),
    ),
  ].sort((left, right) => left.fill.order - right.fill.order || left.key.localeCompare(right.key));
  const pluginTabs = homePluginTabs([
    ...(hosts.length === 0 || localHost !== undefined ? webPluginRegistryForHost().hostSlotFills(HOME_TAB_SLOT) : []),
    ...hostSlotFillsAcrossHosts(remoteHosts, HOME_TAB_SLOT, admitted).map(({ fill }) => fill),
  ]);
  // What waits on the person leads the main column; each fill draws its own frame and hides when idle.
  const ownerEpochs = useStore(sessionsStore, (state) => state.hostAuthOwnerEpochs);
  const [selectedRequest, setSelectedRequest] = useState<HomeRequestIntent>();
  const [consumed, setConsumed] = useState<HomeRequestIntent>();
  const intent = selectedRequest ?? (requestIntent !== consumed ? requestIntent : undefined);
  const localRequest = useMemo(() => intent && localHomeRequest(intent, byId, intent.hostId), [intent, byId]);
  useEffect(() => {
    if (intent && localRequest && hostFilter !== 'all' && hostFilter !== intent.hostId) setHostFilter(intent.hostId);
  }, [intent, localRequest, hostFilter, setHostFilter]);
  // Session facts and each visible host's Home read, joined by the pure model.
  const readHosts = hosts.length === 0 ? [{ id: 'local', name: localHostLabel(t) }] : hosts;
  const visibleReadHosts = readHosts.filter((host) => visible(host.id));
  const reads = useHomeReads(visibleReadHosts.map((host) => (host.id === 'local' ? undefined : host.id)));
  const hostReads: HomeHostRead[] = visibleReadHosts.map((host) => {
    const local = host.id === 'local';
    const read = reads[local ? '' : host.id];
    const workspaces = workspaceOrder.filter((id) => (splitHostId(id)?.hostId ?? 'local') === host.id);
    const contributions = unique([
      ...(local
        ? pluginHomeContributions({ scope: 'host' })
        : webPluginRegistryForHost(host.id).pluginHomeContributions({ scope: 'host' })),
      ...workspaces.flatMap((workspaceId) => pluginHomeContributions({ scope: 'workspace', workspaceId })),
    ]).filter((entry) => local || admitted(host.id, entry.pluginId));
    return {
      ...(local ? {} : { hostId: host.id }),
      label: host.name,
      loading: read?.loading ?? true,
      ...(read?.snapshot === undefined ? {} : { snapshot: read.snapshot }),
      ...(read?.error === undefined ? {} : { error: read.error }),
      contributions: contributions.map((entry) => ({
        ...entry,
        data: { ...entry.data, label: entry.data.translateLabel?.(t) ?? entry.data.label },
      })),
    };
  });
  const homeProps = (hostId: string | undefined) => {
    const local = hostId === undefined || hostId === 'local';
    return {
      key: ownerEpochs?.[local ? 'default' : hostId] ?? 0,
      homeRevision: reads[local ? '' : hostId]?.updatedAt,
      homeInvoke: local ? invokeServerMethod : transportForHost(hostId).invokeServerMethod,
    };
  };
  const [requestPlugin, requestFill] = {
    approval: ['approval', 'approval'],
    user_feedback: ['ask-user', 'feedback'],
    blocker: ['blocker', 'blocker-decisions'],
  }[intent?.kind ?? requestIntent?.kind ?? 'approval'];
  const direct = requestIntent?.kind ? requestIntent : undefined;
  const matchesRequest = (hostId: string | undefined, pluginId: string, fillId: string) =>
    (intent ?? direct)?.hostId === (hostId ?? 'local') &&
    (splitHostId(pluginId)?.localId ?? pluginId) === requestPlugin &&
    fillId === requestFill;
  const attentionProps = (hostId: string | undefined, pluginId: string, fillId: string) => ({
    ...homeProps(hostId),
    ...(localRequest && intent && matchesRequest(hostId, pluginId, fillId)
      ? {
          requestIntent: localRequest,
          onRequestConsumed: () => {
            if (selectedRequest) setSelectedRequest(undefined);
            else {
              setConsumed(intent);
              onRequestConsumed?.();
            }
          },
        }
      : {}),
    ...forHost(hostId),
    resolveHomeRequest: homeRequestFocus(byId, hostId ?? 'local'),
  });
  const attention: HostTile[] = homeAttentionFills(hosts).flatMap(({ fill, hostId, key }) =>
    fill.component === undefined ||
    (direct && (!matchesRequest(hostId, fill.pluginId, fill.id) || (intent && !localRequest)))
      ? []
      : [
          {
            id: key,
            ...(hostId === undefined ? {} : { hostId }),
            size: 'wide' as const,
            column: 'main' as const,
            legacy: true,
            body: tag(hostId, createElement(fill.component, attentionProps(hostId, fill.pluginId, fill.id))),
          },
        ],
  );
  function homeProfiles(hostId?: string) {
    const rows = [];
    const seen = new Set<string>();
    for (const id of [...pins, ...order]) {
      const { workspaceId, profile } = byId[id]?.summary ?? {};
      if (!workspaceId || !profile?.name || (splitHostId(id)?.hostId ?? 'local') !== (hostId ?? 'local')) continue;
      const workspace = workspaces[workspaceId];
      if (!workspace || workspace.kind === 'session') continue;
      const key = JSON.stringify([workspaceId, profile.name]);
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push({
        workspaceId,
        name: profile.name,
        displayName: profile.displayName ?? profile.name,
        source: workspaceName(workspace),
        icon: avatarUrls[id],
        open: () =>
          void navigate({
            to: '/page/$pageId',
            params: { pageId: hostId && hostId !== 'local' ? homePageRoute(hostId, 'profiles').pageId : 'profiles' },
            search: { workspace: workspaceId, item: profile.name },
          }),
      });
      if (rows.length === 3) break;
    }
    return rows;
  }
  const sections: Record<'blockers' | 'health', ReactNode[]> = { blockers: [], health: [] };
  const tiles: HostTile[] = [];
  for (const { fill, hostId, key } of fills) {
    const component = fill.component;
    if (component === undefined) continue;
    const grid = fill.slot === HOME_GRID_SLOT;
    const data: DashboardTileData | null = grid
      ? parseHomeGridContribution(fill.data)
      : parseDashboardTileData(fill.data);
    const tab = grid ? homeGridTab(fill.data, pluginTabs) : HOME_TODAY_TAB;
    const destination = data?.open;
    const chartHost = tabHosts.find(({ id }) => id === (hostId ?? 'local'));
    const hostProps = {
      ...forHost(hostId),
      ...(fill.id === 'agents' ? { homeProfiles: homeProfiles(hostId) } : {}),
      ...(grid && chartHost
        ? {
            renderOrganizationChart: ({ sessionIds }: { sessionIds: readonly string[] }) => (
              <OrganizationChart host={chartHost} sessionIds={sessionIds} onSetUp={() => openGeneralSession()} />
            ),
          }
        : {}),
    };
    if (data?.homeSection === 'blockers' || data?.homeSection === 'health') {
      if (!visible(hostId)) continue;
      const read = hostReads.find((host) => (host.hostId ?? 'local') === (hostId ?? 'local'));
      const snapshot = read?.error === undefined ? read?.snapshot : undefined;
      const health = 'operational-health';
      const status = snapshot?.sources.find((source) => source.source === health);
      const homeSnapshot =
        data.homeSection === 'health' &&
        snapshot &&
        status?.counts &&
        status.coverage !== 'unavailable' &&
        read?.contributions.some((entry) => entry.data.source === health && entry.pluginId === fill.pluginId)
          ? {
              version: snapshot.version,
              observedAt: snapshot.observedAt,
              sources: [status],
              counts: status.counts,
              total: status.counts.failure,
              items: snapshot.items.filter((item) => item.source === health),
            }
          : undefined;
      const sectionProps = { ...hostProps, ...homeProps(hostId), homeSnapshot };
      sections[data.homeSection].push(
        <Fragment key={key}>{tag(hostId, createElement(component, sectionProps))}</Fragment>,
      );
      continue;
    }
    const open = destination?.kind === 'page' ? hostProps.openPage : hostProps.openSettings;
    const side =
      data === null ? (fill.data as { column?: unknown } | undefined)?.column === 'side' : data.column === 'side';
    tiles.push({
      id: key,
      ...(tab === HOME_TODAY_TAB ? {} : { tab }),
      ...(hostId === undefined ? {} : { hostId }),
      size: data === null ? (side ? 'small' : 'wide') : (data.size ?? 'small'),
      column: side ? 'side' : 'main',
      ...(data === null
        ? { legacy: true }
        : {
            title: t(
              `plugin.${splitHostId(fill.pluginId)?.localId ?? fill.pluginId}.${grid ? 'homeGrid' : 'dashboardTiles'}.${fill.id}.label`,
              data.title,
            ),
            icon: data.icon,
          }),
      ...(destination === undefined || open === undefined
        ? {}
        : {
            onOpen: () => open(destination.id),
          }),
      body: tag(hostId, createElement(component, hostProps)),
    });
  }
  for (const host of remoteHosts) {
    const registry = webPluginRegistryForHost(host.id);
    const rejected = [
      ...registry.dashboardTileFills({ scope: 'host' }),
      ...registry.legacyHomeAppFills(),
      ...registry.hostSlotFills(HOST_SLOTS.homeAttention),
      ...registry.hostSlotFills(HOME_GRID_SLOT),
    ].some((fill) => !admitted(host.id, fill.pluginId));
    if (!rejected && host.openOnHostUrl === undefined) continue;
    const url = host.openOnHostUrl;
    tiles.push({
      id: `open-on-host:${host.id}`,
      hostId: host.id,
      column: 'main',
      title: t('webDashboard.home.openOnHost', 'Open on {host}', { host: host.name }),
      body:
        url && /^https?:\/\//u.test(url) ? (
          <a href={url} className="text-po-green underline">
            {t('webDashboard.home.openOnHost', 'Open on {host}', { host: host.name })}
          </a>
        ) : (
          <p>{t('webDashboard.home.openOnHost', 'Open on {host}', { host: host.name })}</p>
        ),
    });
  }

  const { summaries, readable, messages } = useHomeMessages(order, byId, hostFilter);
  const sharedMessages =
    messages.length > 0 ||
    readable.some((id) => {
      const mode = summaries.get(id)?.hostMode;
      return mode === 'cloud' || mode === 'team';
    });
  const partialMessages = readable.some((id) => !summaries.has(id));
  const model = homeActivity({
    now: Date.now(),
    showEarlier,
    hosts: hostReads,
    ...(sections.blockers.length || sections.health.length ? { operations: true } : {}),
    sessions: order.flatMap((id) => {
      // Renders on what the rail shows; the recency sort reads `updatedAt` fresh from the store.
      const entry = sessionsStore.state.byId[id] ?? byId[id];
      if (entry === undefined || !visible(splitHostId(id)?.hostId)) return [];
      const avatarUrl = avatarUrls[id];
      return [{ id, entry, ...(avatarUrl === undefined ? {} : { avatarUrl }) }];
    }),
  });
  const open = (target: HomeTarget) => () => {
    if (target.requestId !== undefined && target.workspaceId && target.revision !== undefined) {
      setSelectedRequest({ ...target, workspaceId: target.workspaceId, revision: target.revision });
    } else openHomeTarget(target, navigate);
  };

  const coordinationHosts = useCoordinationHosts(hosts);
  const partialReporting = coordinationHosts.some(({ coverage }) => coverage !== 'live' && coverage !== 'unsupported');
  const reportingAttention = coordinationHosts
    .filter(({ id }) => visible(id))
    .flatMap((host) =>
      pendingCoordinationReviews(host).map(({ coordinatorWorkspaceId }) => ({
        host,
        id: coordinatorWorkspaceId,
        label: host.workspaces.find(({ id }) => id === coordinatorWorkspaceId)?.name ?? coordinatorWorkspaceId,
      })),
    );
  const lead = attention.filter((tile) => visible(tile.hostId));
  // This computer's setup, the same local-only rule as its tiles; hidden while the filter shows another computer.
  const setupShown = (hosts.length === 0 || localHost !== undefined) && visible('local');
  // A gentle ask: the person's choice to make whenever they like, never a blocker.
  const signIn = account.bridge && account.checked && !account.status.signedIn ? account.openAccount : undefined;
  const shown = tiles.filter((tile) => visible(tile.hostId));
  const todayTiles = shown.filter((tile) => tile.tab === undefined);
  const mainTiles = todayTiles.filter((tile) => tile.column !== 'side');
  const highlights = mainTiles.filter((tile) => !tile.legacy && tile.size === 'wide');
  const remaining = mainTiles.filter((tile) => tile.legacy || tile.size !== 'wide');
  const sideTiles = todayTiles.filter((tile) => tile.column === 'side');
  // A plugin tab shows only while a tile on the chosen computers fills it.
  const filledTabs = pluginTabs.flatMap((tab) => {
    const tabTiles = shown.filter((tile) => tile.tab === tab.key);
    if (tabTiles.length === 0) return [];
    const label = t(`plugin.${tab.pluginId}.homeTabs.${tab.id}.label`, tab.title);
    // A lone tile named like its tab draws its own surface, so the tab label is not repeated on a card around it.
    const tiles =
      tabTiles.length === 1 && tabTiles[0]!.title === label && tabTiles[0]!.onOpen === undefined
        ? [{ ...tabTiles[0]!, legacy: true }]
        : tabTiles;
    return [{ key: tab.key, label, tiles }];
  });
  if (relay && inventoryAccount === relay.account)
    return (
      <div className="min-h-0 overflow-auto">
        <Button variant="ghost" onClick={() => showInventory(undefined)}>
          {t('webDashboard.journey.back', 'Back to Home')}
        </Button>
        <SessionInventory inventory={relay.inventory} selection={relay.selection} />
      </div>
    );
  const tabs = homeTabEntries(
    tabHosts.filter(({ id }) => visible(id)),
    tabSnapshots,
  );
  // A tab that is still loading or was removed rests on Today; the address keeps it, so it opens once it arrives.
  const currentTab = [...filledTabs, ...(tabs ?? [])].some(({ key }) => key === selectedTab)
    ? selectedTab
    : HOME_TODAY_TAB;
  const openTab = (tab: string) => void navigate({ to: '/', search: tab === HOME_TODAY_TAB ? {} : { tab } });
  const page = (
    <HomeActivity
      tabs={{
        today: HOME_TODAY_TAB,
        strip: (
          <HomeTabStrip
            tabs={[...filledTabs, ...(tabs ?? [])]}
            waiting={model.waiting.length}
            {...(tabs === undefined ? {} : { onAsk: () => openGeneralSession() })}
          />
        ),
        panels: (
          <>
            {filledTabs.map(({ key, tiles: tabTiles }) => (
              <TabsContent key={key} value={key}>
                <DashboardTileGrid tiles={tabTiles} />
              </TabsContent>
            ))}
            {tabs?.map(({ key, tab }) => (
              <TabsContent key={key} value={key}>
                <HomeTabWidgets tab={tab} />
              </TabsContent>
            ))}
          </>
        ),
      }}
      renderPageHeader={renderPageHeader}
      operations={model.operations === true}
      blockers={sections.blockers}
      health={sections.health}
      summary={
        partialReporting || reportingAttention.length > 0
          ? model.summary
              .replace(t('webDashboard.home.summary.nothingWaiting', 'Nothing needs you right now.'), '')
              .trim()
          : model.summary
      }
      activity={model.activity.map(({ target, ...row }) => ({ ...row, onOpen: open(target) }))}
      waiting={model.waiting.map(({ target, ...row }) => ({ ...row, onOpen: open(target) }))}
      coverage={
        partialReporting
          ? `${model.coverage} ${t('webDashboard.home.reportingPartial', 'Some hosts could not be checked for reporting changes.')}`
          : model.coverage
      }
      {...(model.earlier ? { onShowEarlier: () => setShowEarlier(true) } : {})}
      {...(bare === undefined ? {} : { bare })}
      toolbar={
        onShowSessions ? <SessionsToggle onShowSessions={onShowSessions} navigationToggle={navigationToggle} /> : null
      }
      controls={<HostFilter inventory={inventory} hosts={hosts} value={hostFilter} onChange={setHostFilter} />}
      notice={<HostStatusNotice inventory={inventory} value={hostFilter} />}
      lead={
        <>
          {direct && attention.length === 0 ? (
            <Panel role="alert" className="grid gap-2 p-4">
              {t('webDashboard.orgChart.requestUnavailable', 'Request unavailable. Try again.')}
              <Button className="min-h-11" onClick={() => setSelectedRequest({ ...direct })}>
                {t('common.tryAgain', 'Try again')}
              </Button>
            </Panel>
          ) : null}
          {!direct &&
            reportingAttention.map(({ host, id, label }, index) => (
              <Panel key={`${host.id}:${id}`} className="grid gap-2 border-po-magenta/30 p-4">
                <h2 className="font-semibold">
                  {t('webDashboard.home.reviewReportingChangeOn', 'Review reporting change on {host}', {
                    host: host.name,
                  })}
                </h2>
                <p className="text-po-dim">{label}</p>
                <Button asChild variant={index === 0 ? 'primary' : 'outline'} className="min-h-11 w-fit">
                  <OrganizationChartLink
                    restoreFocus
                    search={{ host: host.id, workspace: id, review: id, view: 'canvas' }}
                  >
                    {t('webDashboard.home.reviewChange', 'Review change')}
                  </OrganizationChartLink>
                </Button>
              </Panel>
            ))}
          {lead.length > 0 ? (
            // Idle attention cards render nothing; the group then takes no room in the column.
            <div className="hidden has-[[data-tile-id]:not(:empty)]:block">
              <DashboardTileGrid tiles={lead} />
            </div>
          ) : null}
        </>
      }
      setup={
        setupShown ? (
          <HomeSetupChecklist onConnect={() => props.openSettings?.('providers', { anchor: 'chat-models' })} />
        ) : null
      }
      beforeToday={highlights.length > 0 ? <DashboardTileGrid tiles={highlights} /> : null}
      main={
        <>
          {sharedMessages && (
            <section className="grid gap-3">
              <h2 className="text-xl font-semibold text-po-hi">
                {t('webDashboard.home.messageCount', 'Mentions and replies · {count}', { count: messages.length })}
              </h2>
              {partialMessages && (
                <p role="status" className="text-po-dim">
                  {t('webDashboard.home.partialMessages', 'Only sessions with available summaries are included.')}
                </p>
              )}
              {!partialMessages && !messages.length && (
                <p>{t('webDashboard.home.noMessages', 'No new mentions or direct replies.')}</p>
              )}
              {messages.length > 0 && (
                <Panel className="divide-y divide-po-border-soft">
                  {messages.map(({ sessionId, item }) => {
                    const hostId = splitHostId(sessionId)?.hostId ?? 'local';
                    const summary = byId[sessionId]?.summary;
                    const name =
                      (summary && (assistantCardLabel(summary) ?? summary.name)) ||
                      t('webDashboard.home.untitled', 'Untitled');
                    return (
                      <article
                        key={JSON.stringify([sessionId, item.mentionId])}
                        className="flex flex-wrap items-center gap-3 p-4"
                      >
                        <div className="grid grow gap-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <Badge tone="blue">
                              {item.kind === 'mention'
                                ? t('webDashboard.home.mention', 'Mention')
                                : t('webDashboard.home.reply', 'Direct reply')}
                            </Badge>
                            <span className="text-po-dim">{new Date(item.createdAt).toLocaleString()}</span>
                          </div>
                          <p>
                            {hosts.find((host) => host.id === hostId)?.name ?? hostId} / {name}
                          </p>
                        </div>
                        <Button
                          className="min-h-11"
                          variant="outline"
                          onClick={() => {
                            focusMessage(sessionId, item.messageId);
                            void navigate({ to: '/session/$sessionId', params: { sessionId } });
                          }}
                        >
                          {t('webDashboard.home.openMessage', 'Open message')}
                        </Button>
                      </article>
                    );
                  })}
                </Panel>
              )}
            </section>
          )}
          {signIn ? (
            <CtaCard
              data-testid="home-sign-in-ask"
              artwork="/mascot/cta-sign-in.png"
              title={t('webDashboard.home.signInAskTitle', 'Your cloud sessions, here too')}
              description={t(
                'webDashboard.home.signInAskDescription',
                'Sign in to Po Cloud. Sessions on this computer stay as they are.',
              )}
              action={t('webDashboard.account.signIn', 'Sign in with Po')}
              onAction={signIn}
            />
          ) : null}
          {remaining.length > 0 ? <DashboardTileGrid tiles={remaining} /> : null}
        </>
      }
      aside={
        relay || sideTiles.length > 0 ? (
          <>
            {relay && (
              <>
                <AccessCard
                  account={relay}
                  open={() => (relay.access === 'on' ? showInventory(relay.account) : openRelay())}
                />
                {relay.access !== 'on' && (
                  <Button variant="ghost" onClick={() => showInventory(relay.account)}>
                    {t('webDashboard.inventory.title', 'Sessions')}
                  </Button>
                )}
              </>
            )}
            {sideTiles.length > 0 && <DashboardTileGrid tiles={sideTiles} />}
          </>
        ) : null
      }
    />
  );
  return (
    <Tabs value={currentTab} onValueChange={openTab} className="flex min-h-0 min-w-0 flex-1 flex-col">
      {page}
    </Tabs>
  );
}
