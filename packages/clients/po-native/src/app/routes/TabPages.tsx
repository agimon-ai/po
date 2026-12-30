import { t } from '@agimon-ai/po-core/native';
import { EmptyState, fontOf, GearIcon, HomeIcon, MessageIcon } from '@agimon-ai/po-native-components';
import { sessionsStore, useRailEntries, splitHostId } from '@agimon-ai/po-web-dashboard/core';
import type { BottomTabBarProps, BottomTabNavigationProp } from '@react-navigation/bottom-tabs';
import { useNavigation } from '@react-navigation/native';
import { useStore } from '@tanstack/react-store';
import { Store } from '@tanstack/store';
import { type ReactNode, useMemo, useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { TAB_BAR_CLEARANCE, TabBar, type TabBarItem } from '../../components/TabBar';
import { type SessionSummary, SessionListScreen } from '../../screens/SessionListScreen';
import { hostDisplayName } from '../../services/deviceTrust';
import type { HomeReadState } from '../homeState';
import { canRequest, type HostRuntimeState } from '../hostRuntimes';
import type { LiveRuntime } from '../liveRuntime';
import { useRailWorkspaces } from '../railWorkspaces';
import { SessionsRoute } from './SessionsRoute';
import type { TabRoutes } from './types';

const disconnectedBadge = new Store<HomeReadState>({ supported: null, loading: false });

// Labels read at render, so they follow the current language.
const TAB_ITEMS: Readonly<Record<keyof TabRoutes, () => Omit<TabBarItem, 'key' | 'badge'>>> = {
  Home: () => ({ label: t('native.app.tab.home', 'Home'), Icon: HomeIcon }),
  Sessions: () => ({ label: t('native.app.tab.sessions', 'Sessions'), Icon: MessageIcon }),
  Settings: () => ({ label: t('native.app.tab.settings', 'Settings'), Icon: GearIcon }),
};

/** The Po tab bar in bottom-tabs' slot. Home's badge counts sessions waiting for the person. */
export function PoTabBar({ state, navigation, runtime }: BottomTabBarProps & { runtime?: LiveRuntime }) {
  const supported = useStore(runtime?.home.store ?? disconnectedBadge, (value) => value.supported);
  const waiting = useStore(sessionsStore, (value) =>
    supported !== null
      ? Object.values(value.byId).filter(
          (item) =>
            (!item.summary.dormant && item.summary.awaitingInput) || (item.summary.pendingApprovalCount ?? 0) > 0,
        ).length
      : 0,
  );
  const items = state.routes.map((route) => ({
    key: route.name,
    ...TAB_ITEMS[route.name as keyof TabRoutes](),
    ...(route.name === 'Home' ? { badge: waiting } : {}),
  }));
  return (
    <TabBar
      items={items}
      activeKey={state.routes[state.index]?.name ?? 'Home'}
      onSelect={(key) => navigation.navigate(key)}
    />
  );
}

/** A tab's own title, since tabs hide the stack header; the body clears the floating tab bar. */
export function TabPage({
  title,
  rail = false,
  action,
  hostMenu,
  children,
}: {
  title: string;
  rail?: boolean;
  /** One control beside the title, such as a template's add button. */
  action?: ReactNode;
  /** The host menu button above the title. */
  hostMenu?: ReactNode;
  children: ReactNode;
}) {
  return (
    <View style={styles.tabPage(rail)}>
      {hostMenu ? <View style={styles.tabMenu}>{hostMenu}</View> : null}
      <View style={styles.tabHead}>
        <Text style={styles.tabTitle} accessibilityRole="header">
          {title}
        </Text>
        {action}
      </View>
      <View style={styles.tabBody}>{children}</View>
    </View>
  );
}

function useSessionList(hosts: readonly HostRuntimeState[]): SessionSummary[] {
  const workspaces = useRailWorkspaces(hosts);
  const order = useStore(sessionsStore, (state) => state.order);
  const byId = useRailEntries();
  return useMemo(
    () =>
      order.flatMap((id) => {
        const summary = byId[id]?.summary;
        if (!summary) return [];
        const ownerId = splitHostId(id)?.hostId;
        const host = ownerId === undefined ? undefined : hosts.find((entry) => entry.host.id === ownerId);
        if (ownerId !== undefined && host === undefined) return [];
        const card = workspaces.flatMap((workspace) => workspace.sessions).find((session) => session.id === id);
        return [
          {
            id,
            title: (card?.identity?.name ?? summary.name) || t('native.app.session', 'Session'),
            role: card?.identity?.role,
            preview:
              workspaces.find((workspace) => workspace.id === summary.workspaceId)?.kind === 'session'
                ? undefined
                : summary.cwd,
            hostLabel: host ? hostDisplayName(host.host) : undefined,
            status: card?.status,
            ...(card?.clock ? { clock: card.clock } : {}),
            stale: host !== undefined && host.status !== 'connected',
            inert: host !== undefined && !canRequest(host),
            active: card?.active,
            awaitingInput: summary.awaitingInput || (summary.pendingApprovalCount ?? 0) > 0,
            assistant: card?.assistant,
            coordinator: card?.coordinator,
            dormant: card?.dormant,
          },
        ];
      }),
    [order, byId, hosts, workspaces],
  );
}

export function SessionsTab({
  pairing,
  allowGlobalActions,
  hostStates,
  multi,
  hostMenu,
  hosts,
  connections,
}: {
  pairing: ReactNode;
  allowGlobalActions: boolean;
  /** The hosts in the drawer's scope. */
  hostStates: readonly HostRuntimeState[];
  /** More than one host is paired, whatever the scope. */
  multi: boolean;
  hostMenu?: ReactNode;
  hosts?: React.ComponentProps<typeof SessionListScreen>['hosts'];
  connections?: React.ComponentProps<typeof SessionListScreen>['connections'];
}) {
  const sessions = useSessionList(hostStates);
  const [headerAction, setHeaderAction] = useState<ReactNode>(null);
  return (
    <TabPage
      title={t('native.app.tab.sessions', 'Sessions')}
      rail
      action={pairing ? null : headerAction}
      hostMenu={hostMenu}
    >
      {pairing ?? (
        <SessionsRoute
          sessions={sessions}
          hostStates={hostStates}
          multi={multi}
          hosts={hosts}
          connections={connections}
          setHeaderAction={setHeaderAction}
          allowGlobalActions={allowGlobalActions}
        />
      )}
    </TabPage>
  );
}

/** Until the phone is connected, the other tabs point back to Home, or offer Restore when it is already paired. */
export function ConnectFirst({ restore }: { restore?: { onRestore: () => void; busy: boolean } }) {
  // Only the Sessions and Settings tabs draw this, so the nearest navigator is the tab bar.
  const tabs = useNavigation<BottomTabNavigationProp<TabRoutes>>();
  if (!restore) {
    return (
      <EmptyState
        size="page"
        icon={<HomeIcon size={24} />}
        title={t('native.app.notConnected', 'Not connected yet')}
        description={t('native.app.notConnected.hint', 'Connect this phone to Po from Home.')}
        action={{ label: t('native.app.goHome', 'Go to Home'), onAction: () => tabs.navigate('Home') }}
      />
    );
  }
  return (
    <EmptyState
      size="page"
      tone="error"
      title={t('native.app.unreachable', 'Not connected right now')}
      description={t('native.app.unreachable.hint', 'This phone is paired, but Po on your computer is not reachable.')}
      action={{
        label: t('native.app.restoreConnection', 'Restore connection'),
        onAction: restore.onRestore,
        loading: restore.busy,
      }}
    />
  );
}

const styles = StyleSheet.create((theme, rt) => ({
  // The session list sits on the rail surface, like the cockpit rail it mirrors.
  tabPage: (rail: boolean) => ({
    flex: 1,
    backgroundColor: rail ? theme.colors.rail : theme.colors.bg,
    paddingTop: rt.insets.top + theme.spacing(6),
  }),
  tabMenu: { paddingHorizontal: theme.spacing(5) },
  // The right inset matches the session list's, so a title action lines up with the workspace buttons.
  tabHead: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingRight: theme.spacing(5),
    paddingBottom: theme.spacing(2),
  },
  tabTitle: {
    flex: 1,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize['3xl'],
    lineHeight: theme.lineHeight['3xl'],
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
    paddingHorizontal: theme.spacing(5),
  },
  tabBody: { flex: 1, paddingBottom: rt.insets.bottom + TAB_BAR_CLEARANCE - theme.spacing(8) },
}));
