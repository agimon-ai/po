import { t } from '@agimon-ai/po-core/native';
import { RailItem, UsersIcon } from '@agimon-ai/po-native-components';
import { nativeSlotProps } from '@agimon-ai/po-native-dashboard';
import {
  subscribeWebPluginRegistry,
  sessionsStore,
  splitHostId,
  webPluginRegistryForHost,
  HOST_SLOTS,
  webPluginRegistryRevision,
  ToolRendererBoundary,
} from '@agimon-ai/po-web-dashboard/core';
import { useStore } from '@tanstack/react-store';
import { type ComponentType, useEffect, useSyncExternalStore } from 'react';

import { homePageRoute } from '../../components/homeApps';
import { HostDrawer } from '../../screens/HostDrawer';
import { hostedTeam } from '../../services/accountClient';
import { hostDisplayName } from '../../services/deviceTrust';
import { useCachedRequest } from '../../services/requestCache';
import type { HostRuntimeState } from '../hostRuntimes';
import { computerStatus } from '../HostsRoutes';
import { HOSTED_TEAM_KEY } from './shared';

/** The host drawer over every tab; each host counts its own sessions waiting for the person. */
export function HostDrawerRoute({
  hostStates,
  onOpenPage,
  onOpenTeam,
  ...props
}: Omit<React.ComponentProps<typeof HostDrawer>, 'hosts' | 'menu'> & {
  hostStates: readonly HostRuntimeState[];
  onOpenPage: (route: { pageId: string; title: string }) => void;
  onOpenTeam: () => void;
}) {
  useSyncExternalStore(subscribeWebPluginRegistry, webPluginRegistryRevision);
  const waiting = useStore(sessionsStore, (value) =>
    Object.entries(value.byId)
      .filter(
        ([, item]) =>
          (!item.summary.dormant && item.summary.awaitingInput) || (item.summary.pendingApprovalCount ?? 0) > 0,
      )
      .map(([id]) => splitHostId(id)?.hostId)
      .join(','),
  );
  const owners = waiting.split(',');
  const team = useCachedRequest(HOSTED_TEAM_KEY, async () => (await hostedTeam())?.name);
  const reloadTeam = team.reload;
  useEffect(() => {
    if (props.open) void reloadTeam();
  }, [props.open, reloadTeam]);
  // The web rail's plugin rows, once per plugin even when several computers serve it; the first computer opens it.
  const seen = new Set<string>();
  const rows = hostStates.flatMap(({ host }) =>
    webPluginRegistryForHost(host.id)
      .hostSlotFills(HOST_SLOTS.rail)
      .flatMap((fill) => {
        const key = JSON.stringify([splitHostId(fill.pluginId)?.localId ?? fill.pluginId, fill.id]);
        if (fill.component === undefined || seen.has(key)) return [];
        seen.add(key);
        const itemProps = {
          ...nativeSlotProps(null, {}, () => undefined),
          openPage: (pageId: string) => {
            props.onClose();
            onOpenPage(homePageRoute(host.id, pageId));
          },
        };
        const Item = fill.component as ComponentType<typeof itemProps>;
        return [
          <ToolRendererBoundary key={key} toolName={fill.id}>
            {(failed) => (failed ? null : <Item {...itemProps} />)}
          </ToolRendererBoundary>,
        ];
      }),
  );
  const menu =
    rows.length > 0 || team.data ? (
      <>
        {rows}
        {team.data ? (
          <RailItem
            icon={UsersIcon}
            label={t('native.settings.team', 'Team')}
            testID="team-open"
            onPress={() => {
              props.onClose();
              onOpenTeam();
            }}
          />
        ) : null}
      </>
    ) : undefined;
  return (
    <HostDrawer
      {...props}
      {...(menu ? { menu } : {})}
      hosts={hostStates.map(({ host, status, closedAtLimit }) => ({
        id: host.id,
        label: hostDisplayName(host),
        address: new URL(host.origin).host,
        online: status === 'connected',
        ...(status === 'update_required' ? { statusLabel: computerStatus(status) } : {}),
        connecting: status === 'connecting',
        ...(closedAtLimit ? { closedAtLimit: true } : {}),
        waiting: owners.filter((owner) => owner === host.id).length,
      }))}
    />
  );
}
