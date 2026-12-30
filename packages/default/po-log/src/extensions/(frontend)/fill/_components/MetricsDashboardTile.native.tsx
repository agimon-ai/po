import * as nativeHost from '@agimon-ai/po-core/native';
import { createApiClient, useLocale, useT, type WebPluginSlotProps } from '@agimon-ai/po-core/native';
import { fontOf } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { routes } from '../../../../types/apiRoutes';
import {
  isMetricsUnavailable,
  LOG_API_BASE_PATH,
  METRICS_QUERY_PARAMS,
  type HostUsageRow,
  type MetricsReport,
  type MetricsResponse,
} from '../../../../types/webMetrics';
import { groupByMetricsStore } from '../_lib/metricsStores';

function formatCompact(value: number, locale: string): string {
  if (!Number.isFinite(value)) return '-';
  if (locale !== 'en') {
    return new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 }).format(Math.round(value));
  }
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(Math.round(value));
}

function formatLocalClock(iso: string | undefined, locale: string): string | undefined {
  if (iso === undefined) return undefined;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return undefined;
  return new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' }).format(date);
}

function formatUtcClock(iso: string | undefined): string | undefined {
  if (iso === undefined) return undefined;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return undefined;
  return `${String(date.getUTCHours()).padStart(2, '0')}:${String(date.getUTCMinutes()).padStart(2, '0')} UTC`;
}

type TileState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready'; readonly report: MetricsReport }
  | { readonly kind: 'unsupported'; readonly detail: string }
  | { readonly kind: 'empty'; readonly detail: string; readonly storeId?: string }
  | { readonly kind: 'offline' };

type DashboardApi = NonNullable<WebPluginSlotProps['dashboardApi']>;
type MetricsProps = WebPluginSlotProps & {
  host?: { connectedHosts: readonly { hostId: string; label: string; connected: boolean }[] };
};

type MetricsHost = typeof nativeHost & {
  ownComputerRuntimes?: () => readonly { hostId: string }[];
  transportForHost?: (id: string) => DashboardApi['request'];
};

export function MetricsDashboardTile(props: MetricsProps) {
  const own = new Set((nativeHost as MetricsHost).ownComputerRuntimes?.().map(({ hostId }) => hostId));
  const hosts = props.host?.connectedHosts.filter(({ hostId }) => own.has(hostId)) ?? [];
  const transport = (nativeHost as MetricsHost).transportForHost;
  const [stores, setStores] = useState<Readonly<Record<string, string | undefined>>>({});
  const onStore = useCallback((hostId: string, storeId: string | undefined) => {
    setStores((current) => (current[hostId] === storeId ? current : { ...current, [hostId]: storeId }));
  }, []);
  if (props.workspaceId !== undefined || !transport || hosts.length < 2) return <HostMetrics {...props} />;
  const groups = groupByMetricsStore(hosts, stores, props.dashboardApi?.key);
  // Every host stays mounted, so one that leaves its group, by going offline for example, shows up again by itself.
  return (
    <View style={styles.root}>
      {hosts.map(({ hostId, connected }) => {
        const group = groups.find(({ lead }) => lead.hostId === hostId);
        return (
          <View key={hostId} style={group === undefined ? styles.hidden : styles.root}>
            {group === undefined ? null : (
              <Text accessibilityRole="header" style={[styles.sans, styles.hostLabel]}>
                {group.hosts.map(({ label }) => label).join(', ')}
              </Text>
            )}
            <ConnectedHostMetrics
              {...props}
              hostId={hostId}
              connected={connected}
              transport={transport}
              openSettings={hostId === props.dashboardApi?.key ? props.openSettings : undefined}
              hidden={group === undefined}
              onStore={onStore}
            />
          </View>
        );
      })}
    </View>
  );
}

/** Holds one request per host: the app builds a new one on each call, and a new request reads the host again. */
function ConnectedHostMetrics({
  hostId,
  connected,
  transport,
  ...props
}: HostMetricsProps & {
  readonly hostId: string;
  readonly connected: boolean;
  readonly transport: NonNullable<MetricsHost['transportForHost']>;
}) {
  const dashboardApi = useMemo(
    () => (connected ? { key: hostId, request: transport(hostId) } : undefined),
    [connected, hostId, transport],
  );
  return <HostMetrics {...props} dashboardApi={dashboardApi} storeHostId={hostId} />;
}

type HostMetricsProps = WebPluginSlotProps & {
  /** Keeps loading but draws nothing, for a host whose store another host already shows. */
  readonly hidden?: boolean;
  readonly storeHostId?: string;
  readonly onStore?: (hostId: string, storeId: string | undefined) => void;
};

function HostMetrics({ dashboardApi, workspaceId, openSettings, hidden, storeHostId, onStore }: HostMetricsProps) {
  const translate = useT();
  const locale = useLocale();
  const [attempt, setAttempt] = useState(0);
  const [tileState, setTileState] = useState<TileState>({ kind: 'loading' });
  const [usage, setUsage] = useState<{ rows: readonly HostUsageRow[]; checkedAt?: string }>({ rows: [] });
  const request = dashboardApi?.request;
  const apiKey = dashboardApi?.key ?? '';
  const isWorkspace = workspaceId !== undefined;

  useEffect(() => {
    if (request === undefined) {
      setTileState({ kind: 'offline' });
      return;
    }
    const controller = new AbortController();
    setTileState({ kind: 'loading' });
    const client = createApiClient(routes, {
      scopes: ['host'],
      basePath: LOG_API_BASE_PATH,
      transport: request,
      sessionAddress: (sessionId) => ({ scope: 'session', workspaceId: '', sessionId }),
    });

    void client.host
      .metrics({
        query: {
          [METRICS_QUERY_PARAMS.dimension]: 'model',
          [METRICS_QUERY_PARAMS.period]: 'day',
        },
        signal: controller.signal,
      })
      .then((res) => {
        if (controller.signal.aborted) return;
        if (!res.ok || res.data === undefined) {
          setTileState({ kind: 'offline' });
          return;
        }
        const data = res.data as MetricsResponse;
        if (isMetricsUnavailable(data)) {
          if (data.unavailable === 'unsupported' || data.unavailable === 'unsupported-scope') {
            setTileState({
              kind: 'unsupported',
              detail: translate(
                'log.ui.metricsUnavailableOnSharedHost',
                'Per-organization host metrics are not enabled on shared signed-in hosts.',
              ),
            });
          } else {
            setTileState({
              kind: 'empty',
              detail: data.detail,
              ...(data.storeId === undefined ? {} : { storeId: data.storeId }),
            });
          }
          return;
        }
        setTileState({ kind: 'ready', report: data });
      })
      .catch(() => {
        if (!controller.signal.aborted) setTileState({ kind: 'offline' });
      });

    void client.host
      .usage({ signal: controller.signal })
      .then((res) => {
        const body = res.data as { rows?: HostUsageRow[] } | undefined;
        if (controller.signal.aborted || !res.ok || !Array.isArray(body?.rows)) return;
        setUsage({ rows: body.rows, checkedAt: new Date().toISOString() });
      })
      .catch(() => {
        if (!controller.signal.aborted) setUsage({ rows: [] });
      });

    return () => controller.abort();
  }, [request, apiKey, attempt, translate]);

  // A reload keeps the last known store, so a grouped host does not flash back while it loads.
  const loading = tileState.kind === 'loading';
  const storeId =
    tileState.kind === 'ready' ? tileState.report.storeId : 'storeId' in tileState ? tileState.storeId : undefined;
  useEffect(() => {
    if (!loading && storeHostId !== undefined) onStore?.(storeHostId, storeId);
  }, [loading, storeHostId, storeId, onStore]);

  if (hidden) return null;

  const utcClock = formatUtcClock(usage.checkedAt);
  const reportClock = tileState.kind === 'ready' ? formatLocalClock(tileState.report.generatedAt, locale) : undefined;

  return (
    <View style={styles.root} testID="metrics-dashboard-tile">
      {isWorkspace ? (
        <View style={styles.section}>
          <Text style={[styles.sans, styles.badgeText]}>{translate('log.ui.hostWide', 'Host-wide')}</Text>
          <Text style={[styles.sans, styles.dim]}>
            {translate(
              'log.ui.workspaceTotalsHostWide',
              'Workspace totals are not recorded separately yet. Metrics cover this host.',
            )}
          </Text>
        </View>
      ) : null}

      {tileState.kind === 'loading' ? (
        <Text style={[styles.sans, styles.dim]}>
          {translate('log.ui.loadingRecordedMetrics', 'Loading recorded metrics...')}
        </Text>
      ) : tileState.kind === 'offline' ? (
        <View style={styles.rowBetween}>
          <Text style={[styles.sans, styles.dim]}>{translate('log.ui.offline', 'Offline')}</Text>
          <Pressable accessibilityRole="button" onPress={() => setAttempt((n) => n + 1)} style={styles.button}>
            <Text style={[styles.sans, styles.text]}>{translate('log.ui.tryAgain', 'Try again')}</Text>
          </Pressable>
        </View>
      ) : tileState.kind === 'unsupported' ? (
        <View style={styles.section}>
          <Text style={[styles.sans, styles.badgeText]}>{translate('log.ui.unsupported', 'Unsupported')}</Text>
          <Text style={[styles.sans, styles.dim]}>{tileState.detail}</Text>
        </View>
      ) : tileState.kind === 'empty' ? (
        <Text style={[styles.sans, styles.dim]}>{tileState.detail}</Text>
      ) : (
        <View style={styles.section}>
          <View style={styles.rowBetween}>
            <View>
              <Text style={[styles.sans, styles.dim]}>
                {reportClock !== undefined
                  ? translate('log.ui.pastDayGenerated', 'Past day · {time}', { time: reportClock })
                  : translate('log.ui.pastDay', 'Past day')}
              </Text>
              <Text style={[styles.sans, styles.value]}>
                {translate('log.ui.tokens', '{count} tokens', {
                  count: formatCompact(tileState.report.totals.totalTokens, locale),
                })}
              </Text>
            </View>
            {tileState.report.totals.issueCount > 0 ? (
              <Text style={[styles.sans, styles.issueBadge]}>
                {tileState.report.totals.issueCount === 1
                  ? translate('log.ui.issueCountOne', '{count} issue', {
                      count: formatCompact(tileState.report.totals.issueCount, locale),
                    })
                  : translate('log.ui.issueCount', '{count} issues', {
                      count: formatCompact(tileState.report.totals.issueCount, locale),
                    })}
              </Text>
            ) : null}
          </View>
          {usage.rows.length > 0 && utcClock !== undefined ? (
            <Text style={[styles.sans, styles.dim]}>
              {translate('log.ui.quotaCheckedUtc', 'Host quotas checked {time}', { time: utcClock })}
            </Text>
          ) : null}
        </View>
      )}

      {openSettings === undefined ? null : (
        <Pressable accessibilityRole="button" onPress={() => openSettings('metrics')} style={styles.button}>
          <Text style={[styles.sans, styles.text]}>
            {isWorkspace
              ? translate('log.ui.openHostMetrics', 'Open host metrics')
              : translate('log.ui.openMetrics', 'Open metrics')}
          </Text>
        </Pressable>
      )}
    </View>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  root: {
    gap: 10,
  },
  hidden: {
    display: 'none',
  },
  section: {
    gap: 4,
  },
  rowBetween: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  button: {
    minHeight: 44,
    alignSelf: 'flex-start',
    justifyContent: 'center',
    paddingHorizontal: 12,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: theme.colors.border,
  },
  sans: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
  },
  hostLabel: {
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  badgeText: {
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.dim,
  },
  value: {
    fontSize: theme.fontSize.lg,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.blue,
  },
  issueBadge: {
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.yellow,
  },
  text: {
    color: theme.colors.hi,
  },
  dim: {
    color: theme.colors.dim,
  },
}));
