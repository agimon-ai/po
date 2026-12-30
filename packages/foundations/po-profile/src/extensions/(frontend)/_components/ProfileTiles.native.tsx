import {
  createApiClient,
  sessionApiAddress,
  useLocale,
  useT,
  type ApiTransport,
  type SettingsPanelProps,
  type WebPluginSlotProps,
} from '@agimon-ai/po-core/native';
import * as nativeHost from '@agimon-ai/po-core/native';
import { useEffect, useMemo, useState } from 'react';

import { routes } from '../../../types/apiRoutes';
import type { ManagementCatalog } from '../../../types/profileManagement';
import { computersOfOwner, profileHomeRows, type PairedComputer } from '../_lib/profileHomeRows';
import { socialProfile } from '../_lib/profileSocial';
import { useManagementCatalog } from '../_lib/useManagementCatalog';
import { ProfileDirectory } from './ProfileDirectory.native';
import { ProfileTileRows } from './ProfileTileRows.native';

function useTileApi(request: SettingsPanelProps['request'] | undefined, workspaceId?: string, key?: string) {
  return useMemo(() => {
    if (!request || key === undefined) return undefined;
    const client = createApiClient(routes, {
      scopes: ['host', 'workspace'],
      basePath: 'profile',
      transport: request,
      sessionAddress: sessionApiAddress,
    });
    return workspaceId === undefined ? client.host : client.workspace(workspaceId);
  }, [request, workspaceId, key]);
}

export function ProfileDashboardTile({ dashboardApi, openPage }: WebPluginSlotProps) {
  const locale = useLocale();
  const t = useT();
  const api = useTileApi(dashboardApi?.request, dashboardApi?.workspaceId, dashboardApi?.key);
  const { catalog, unavailable } = useManagementCatalog(api);
  return (
    <ProfileTileRows
      profiles={
        catalog?.profiles.slice(0, 3).map((profile) => socialProfile(t, profile, undefined, undefined, locale)) ??
        (unavailable ? [] : undefined)
      }
      defaultName={catalog?.default?.name}
      unavailable={unavailable}
      onOpen={openPage ? (name) => openPage('profiles', name) : undefined}
      onOpenAll={openPage ? () => openPage('profiles') : undefined}
    />
  );
}

export type NativeProfileSlotProps = WebPluginSlotProps & {
  combinedHostIds?: readonly string[];
  host?: { hostId?: string; connectedHosts?: readonly PairedComputer[] };
};

interface HostCatalogResult {
  readonly catalog?: ManagementCatalog;
  readonly failed?: boolean;
}

function CombinedProfiles({
  computers,
  full = false,
  transportForHost,
  openPage,
}: {
  computers: readonly PairedComputer[];
  full?: boolean;
  transportForHost: (hostId: string) => ApiTransport;
  openPage?: WebPluginSlotProps['openPage'];
}) {
  const locale = useLocale();
  const t = useT();
  const [retry, setRetry] = useState(0);
  const rosterKey = JSON.stringify(
    computers.map((computer) => [computer.hostId, computer.connected !== false, computer.person]),
  );
  const [loaded, setLoaded] = useState<{
    rosterKey: string;
    results: Record<string, HostCatalogResult>;
  }>();

  useEffect(() => {
    const abort = new AbortController();
    const roster = JSON.parse(rosterKey) as [string, boolean, PairedComputer['person']][];
    const connectedIds = roster.filter(([, connected]) => connected).map(([hostId]) => hostId);
    const collected: Record<string, HostCatalogResult> = {};
    const record = (hostId: string, entry: HostCatalogResult) => {
      if (abort.signal.aborted) return;
      collected[hostId] = entry;
      setLoaded({ rosterKey, results: { ...collected } });
    };
    // Function-scoped per host: Hermes runtime evaluation shares one binding across `for (const ... of ...)` closures.
    connectedIds.forEach((hostId) => {
      const client = createApiClient(routes, {
        scopes: ['host', 'workspace'],
        basePath: 'profile',
        transport: transportForHost(hostId),
        sessionAddress: sessionApiAddress,
      });
      void client.host
        .management({ signal: abort.signal })
        .then((result) => record(hostId, result.ok ? { catalog: result.data } : { failed: true }))
        .catch(() => record(hostId, { failed: true }));
    });
    return () => abort.abort();
  }, [rosterKey, transportForHost, retry]);

  const results = loaded?.rosterKey === rosterKey ? loaded.results : {};
  const connected = computers.filter((computer) => computer.connected !== false);
  const missing = computers.filter(
    ({ hostId, connected }) =>
      connected === false || results[hostId]?.failed || results[hostId]?.catalog?.readiness === 'unavailable',
  );
  const unavailable = missing.length > 0;
  const allSettled = connected.every((computer) => results[computer.hostId] !== undefined);
  const catalogs = Object.fromEntries(Object.entries(results).map(([hostId, entry]) => [hostId, entry.catalog]));
  const rows = profileHomeRows(computers, catalogs, full ? Infinity : 3);
  const profiles =
    rows.length > 0
      ? rows.map((row) => ({
          ...socialProfile(t, row.profile, undefined, undefined, locale),
          key: row.key,
          hostId: row.hostId,
          hostLabel: row.hostLabel,
          isDefault: row.isDefault,
        }))
      : allSettled
        ? []
        : undefined;

  if (full)
    return (
      <ProfileDirectory
        computers={computers.map(({ hostId, label }) => ({
          id: hostId,
          label,
          profiles: results[hostId]?.catalog && (profiles ?? []).filter((profile) => profile.hostId === hostId),
          unavailable: missing.some((host) => host.hostId === hostId),
        }))}
        onOpen={(name, hostId) => openPage?.(`${hostId}/profiles`, name)}
        onManage={(hostId) => openPage?.(`${hostId}/profiles`)}
        onRetry={() => setRetry((value) => value + 1)}
      />
    );
  return (
    <ProfileTileRows
      profiles={profiles}
      unavailable={unavailable}
      unavailableHosts={missing.map((host) => host.label).join(', ')}
      onOpen={openPage ? (name, hostId) => openPage(hostId ? `${hostId}/profiles` : 'profiles', name) : undefined}
      onOpenAll={openPage ? () => openPage('profiles') : undefined}
    />
  );
}

const profileTransport = (nativeHost as typeof nativeHost & { transportForHost?: (hostId: string) => ApiTransport })
  .transportForHost;

export function combinedProfileList(props: NativeProfileSlotProps) {
  const ids = props.combinedHostIds;
  const transport = profileTransport;
  if (!ids || !transport || !props.openPage || props.pageItemId || props.dashboardApi?.workspaceId) return null;
  const computers = computersOfOwner(props.host?.connectedHosts ?? [], props.host?.hostId).filter((host) =>
    ids.includes(host.hostId),
  );
  if (computers.length < 2) return null;
  return <CombinedProfiles full computers={computers} transportForHost={transport} openPage={props.openPage} />;
}

/** Native Home tile: aggregates profiles across the person's paired computers, falling back to single-host. */
export function ProfileHomeTile(props: NativeProfileSlotProps) {
  const transportForHost = profileTransport;
  const computers = computersOfOwner(props.host?.connectedHosts ?? [], props.host?.hostId);
  if (!transportForHost || computers.length === 0) return <ProfileDashboardTile {...props} />;
  return <CombinedProfiles computers={computers} transportForHost={transportForHost} openPage={props.openPage} />;
}
