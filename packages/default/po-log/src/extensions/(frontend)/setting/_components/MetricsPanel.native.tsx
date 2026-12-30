import { createApiClient, useLocale, useT } from '@agimon-ai/po-core/native';
import type { SettingsPanelProps } from '@agimon-ai/po-core/native';
import { Button, EmptyState, fontOf, Spinner } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useMemo, useRef } from 'react';
import { Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { groupIssues } from '../../../../types/issueGrouping';
import {
  indexLiveSessionKeys,
  resolveActiveSessionQuickFilter,
  resolveSessionKey,
  type LiveSessionCandidate,
} from '../../../../types/sessionKey';
import {
  METRICS_DIMENSIONS,
  METRICS_PERIODS,
  type HostUsageRow,
  type MetricsDimension,
  type MetricsPeriod,
  type MetricsReport,
} from '../../../../types/webMetrics';
import { barFraction, formatTokens, formatUsage, seriesMax } from '../_lib/chartScale';
import { canInspectIssues } from '../_lib/issuesCapability';
import { createMetricsApi } from '../_lib/metricsApi';
import { useMetricsReport } from '../_lib/useMetricsReport';

function formatClock(iso: string | undefined, locale: string): string | undefined {
  if (iso === undefined) return undefined;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return undefined;
  return date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
}

function sourceLabel(report: MetricsReport, translate: ReturnType<typeof useT>): string {
  if (report.source === 'host-store') return translate('log.ui.sourceHostStore', 'Host metrics store');
  if (report.transport === 'http') return translate('log.ui.sourceLiveSink', 'Live log sink');
  if (report.transport === 'worker') return translate('log.ui.sourceLocalDb', 'Local log database');
  return translate('log.ui.sourceHostMetrics', 'Host metrics');
}

function dimensionOptionLabel(dimension: MetricsDimension, translate: ReturnType<typeof useT>): string {
  switch (dimension) {
    case 'session':
      return translate('log.ui.optionSession', 'Session');
    case 'agent':
      return translate('log.ui.optionAgent', 'Agent');
    case 'model':
      return translate('log.ui.optionModel', 'Model');
    case 'provider':
      return translate('log.ui.optionProvider', 'Provider');
  }
}

function periodLabel(period: MetricsPeriod, translate: ReturnType<typeof useT>): string {
  switch (period) {
    case 'day':
      return translate('log.ui.pastDay', 'Past day');
    case 'week':
      return translate('log.ui.pastWeek', 'Past week');
    case 'month':
      return translate('log.ui.pastMonth', 'Past month');
    case 'all':
      return translate('log.ui.allHistory', 'All history');
  }
}

function quotaTone(row: HostUsageRow): 'blue' | 'yellow' | 'red' | 'neutral' {
  if (row.limit === undefined) return 'neutral';
  if (row.limit === 0) return row.used > 0 ? 'red' : 'neutral';
  const ratio = row.used / row.limit;
  if (ratio >= 1) return 'red';
  if (ratio >= 0.8) return 'yellow';
  return 'blue';
}

function quotaPercent(row: HostUsageRow): number {
  if (row.limit === undefined) return 0;
  if (row.limit === 0) return row.used > 0 ? 100 : 0;
  return Math.min(100, Math.max(0, (row.used / row.limit) * 100));
}

export function MetricsPanel({ request, openSettings, listSessions, activeSessionId }: SettingsPanelProps) {
  const translate = useT();
  const locale = useLocale();

  const transportRef = useRef<{ request: SettingsPanelProps['request']; seq: number }>({ request, seq: 1 });
  if (transportRef.current.request !== request) {
    transportRef.current = { request, seq: transportRef.current.seq + 1 };
  }
  const transportKey = `native-host-${transportRef.current.seq}`;

  const api = useMemo(() => createMetricsApi({ request, createApiClient, translate }), [request, translate]);
  const {
    state,
    setDimension,
    setPeriod,
    setFocus,
    clearFocus,
    refresh,
    retryAuth,
    retryUsage,
    loadIssues,
    hideIssues,
  } = useMetricsReport({ transportKey, api });

  const sessionKeyIndex = useMemo(() => {
    const raw = listSessions?.() ?? [];
    const candidates: LiveSessionCandidate[] = raw.map((item) => ({
      id: item.id,
      name: item.name,
      workspace: item.workspaceId,
      status: item.state,
    }));
    return indexLiveSessionKeys(candidates);
  }, [listSessions]);

  const quickFilter = useMemo(
    () => resolveActiveSessionQuickFilter(activeSessionId ?? undefined, sessionKeyIndex),
    [activeSessionId, sessionKeyIndex],
  );

  if (state.authError !== undefined) {
    const is401 = state.authError === 'unauthorized';
    return (
      <View style={styles.root} testID="native-metrics-panel">
        <EmptyState
          size="panel"
          tone="neutral"
          title={
            is401
              ? translate('log.ui.signInRequired', 'Sign in required')
              : translate('log.ui.accessDenied', 'Access denied')
          }
          description={
            is401
              ? translate(
                  'log.ui.signInRequiredDetail',
                  'Your session with this host expired or is no longer signed in. Reconnect or sign in under Settings > Hosts, then try again. Retained metrics were cleared.',
                )
              : translate(
                  'log.ui.accessDeniedDetail',
                  'This account does not have permission to view metrics on this host. Retained metrics were cleared.',
                )
          }
          action={{ label: translate('log.ui.tryAgain', 'Try again'), onAction: retryAuth }}
          {...(is401 && openSettings !== undefined
            ? {
                secondaryAction: {
                  label: translate('log.ui.openHosts', 'Open Hosts'),
                  onAction: () => openSettings('hosts'),
                },
              }
            : {})}
        />
      </View>
    );
  }

  const report = state.report.lastGood;
  const isInitialLoading = state.report.status === 'loading' && report === undefined;
  const isRefreshing = state.report.status === 'refreshing';
  const busy = isInitialLoading || isRefreshing;
  const availableDimensions = state.supportedDimensions ?? METRICS_DIMENSIONS;
  const checkedTime = formatClock(state.report.fetchedAt, locale);
  const usageCheckedTime = formatClock(state.usage.fetchedAt, locale);
  const issuesSupported = canInspectIssues(report);
  const issueGroups = state.issues.view ? groupIssues(state.issues.view.samples) : [];
  const timelineMax = report ? seriesMax(report.timeline.map((b) => b.totalTokens)) : 0;

  const showQuickFilter =
    quickFilter !== undefined && !(state.dimension === 'session' && state.focus === quickFilter.key);

  return (
    <View style={styles.root} testID="native-metrics-panel">
      {state.usage.status === 'error' && !state.usage.loadedOnce ? (
        <View style={[styles.card, styles.errorCard]} accessibilityRole="alert">
          <Text style={[styles.sans, styles.errorText]}>
            {state.usage.error ??
              translate('log.ui.hostUsageCouldNotBeLoaded', 'Host account usage could not be loaded.')}
          </Text>
          <Button variant="outline" size="md" onPress={retryUsage}>
            {translate('log.ui.tryAgain', 'Try again')}
          </Button>
        </View>
      ) : state.usage.rows.length > 0 ? (
        <View style={styles.card}>
          <View style={styles.rowBetween}>
            <View style={styles.shrink}>
              <Text style={[styles.sans, styles.heading]}>
                {translate('log.ui.hostAccountUsage', 'Host account usage')}
              </Text>
              <Text style={[styles.sans, styles.dim]}>
                {translate('log.ui.accountWideQuotasForHost', 'Account-wide quotas for this host')}
              </Text>
            </View>
            {usageCheckedTime ? (
              <Text style={[styles.sans, styles.dim]}>
                {translate('log.ui.usageCheckedAt', 'Usage checked {time}', { time: usageCheckedTime })}
              </Text>
            ) : null}
          </View>
          {state.usage.status === 'error' && state.usage.loadedOnce ? (
            <View style={[styles.banner, styles.errorCard]}>
              <Text style={[styles.sans, styles.errorText]}>
                {state.usage.error ?? translate('log.ui.hostUsageRefreshFailed', 'Could not refresh host usage.')}
              </Text>
              <Button variant="outline" size="sm" onPress={retryUsage}>
                {translate('log.ui.tryAgain', 'Try again')}
              </Button>
            </View>
          ) : null}
          {state.usage.rows.map((row) => {
            const tone = quotaTone(row);
            const pct = quotaPercent(row);
            return (
              <View key={row.key} style={styles.meterRow}>
                <View style={styles.rowBetween}>
                  <Text style={[styles.sans, styles.dim]}>{row.label}</Text>
                  <Text style={[styles.sans, styles.value]}>
                    {formatUsage(row.used, row.unit, { locale, translate })}
                    {row.limit === undefined
                      ? ''
                      : translate('log.ui.usageLimit', ' of {limit}', {
                          limit: formatUsage(row.limit, row.unit, { locale, translate }),
                        })}
                  </Text>
                </View>
                {row.limit === undefined ? null : (
                  <View style={styles.track}>
                    <View
                      style={[
                        styles.fill,
                        tone === 'red'
                          ? styles.fillRed
                          : tone === 'yellow'
                            ? styles.fillYellow
                            : tone === 'blue'
                              ? styles.fillBlue
                              : styles.fillNeutral,
                        { width: `${pct}%` },
                      ]}
                    />
                  </View>
                )}
                <Text style={[styles.sans, styles.dim]}>{row.detail}</Text>
              </View>
            );
          })}
        </View>
      ) : null}

      <View style={styles.card}>
        {report !== undefined || isRefreshing ? (
          <View style={styles.rowBetween}>
            <Text style={[styles.sans, styles.dim]}>
              {report !== undefined ? sourceLabel(report, translate) : ''}
              {checkedTime ? ` · ${translate('log.ui.checkedAt', 'Checked {time}', { time: checkedTime })}` : ''}
            </Text>
            {isRefreshing ? (
              <Text style={[styles.sans, styles.text]}>{translate('log.ui.updating', 'Updating...')}</Text>
            ) : null}
          </View>
        ) : null}

        <Text style={[styles.sans, styles.label]}>{translate('log.ui.period', 'Period')}</Text>
        <View
          style={styles.pillRow}
          accessibilityRole="radiogroup"
          accessibilityLabel={translate('log.ui.metricsPeriod', 'Metrics period')}
        >
          {METRICS_PERIODS.map((candidate) => {
            const selected = state.period === candidate;
            return (
              <Pressable
                key={candidate}
                accessibilityRole="radio"
                accessibilityState={{ checked: selected }}
                onPress={() => setPeriod(candidate)}
                style={[styles.pill, selected && styles.pillActive]}
              >
                <Text style={[styles.sans, selected ? styles.pillTextActive : styles.pillText]}>
                  {periodLabel(candidate, translate)}
                </Text>
              </Pressable>
            );
          })}
        </View>

        <Text style={[styles.sans, styles.label]}>{translate('log.ui.groupBy', 'Group by')}</Text>
        <View style={styles.pillRow} accessibilityLabel={translate('log.ui.groupMetricsBy', 'Group metrics by')}>
          {availableDimensions.map((candidate) => {
            const selected = state.dimension === candidate;
            return (
              <Pressable
                key={candidate}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                onPress={() => setDimension(candidate)}
                style={[styles.pill, selected && styles.pillActive]}
              >
                <Text style={[styles.sans, selected ? styles.pillTextActive : styles.pillText]}>
                  {dimensionOptionLabel(candidate, translate)}
                </Text>
              </Pressable>
            );
          })}
        </View>

        <View style={styles.actionsRow}>
          {showQuickFilter ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                if (state.dimension !== 'session') setDimension('session');
                setFocus(quickFilter.key);
              }}
              style={styles.touchButton}
            >
              <Text style={[styles.sans, styles.text]}>
                {translate('log.ui.filterToSessionKey', 'Filter to session key: {name}', {
                  name: quickFilter.name,
                })}
              </Text>
            </Pressable>
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ disabled: busy }}
            disabled={busy}
            onPress={refresh}
            style={[styles.touchButton, busy && styles.disabled]}
          >
            <Text style={[styles.sans, styles.text]}>
              {isRefreshing
                ? translate('log.ui.refreshing', 'Refreshing...')
                : isInitialLoading
                  ? translate('log.ui.loading', 'Loading...')
                  : translate('log.ui.refresh', 'Refresh')}
            </Text>
          </Pressable>
        </View>
      </View>

      {state.focus !== '' ? (
        <View style={styles.card}>
          <View style={styles.rowBetween}>
            <Text style={[styles.sans, styles.text, styles.shrink]}>
              {report === undefined || state.report.status === 'unavailable'
                ? `${translate('log.ui.requestedFilter', 'Requested filter:')} ${state.focus}`
                : report.focus === undefined
                  ? translate(
                      'log.ui.focusUnsupported',
                      'This log sink does not support narrowing by {dimension}, so the numbers below are still everything.',
                      { dimension: state.dimension },
                    )
                  : `${translate('log.ui.narrowedTo', 'Narrowed to')} ${report.focus}`}
            </Text>
            <Pressable accessibilityRole="button" onPress={clearFocus} style={styles.touchButton}>
              <Text style={[styles.sans, styles.text]}>{translate('log.ui.clearFocus', 'Clear focus')}</Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {state.report.refreshError !== undefined && report !== undefined ? (
        <View style={[styles.card, styles.errorCard]} accessibilityRole="alert">
          <Text style={[styles.sans, styles.errorText]}>{state.report.refreshError}</Text>
          <Button variant="outline" size="md" onPress={refresh}>
            {translate('log.ui.retry', 'Retry')}
          </Button>
        </View>
      ) : null}

      {isInitialLoading ? (
        <View style={styles.loadingBox}>
          <Spinner />
          <Text style={[styles.sans, styles.dim]}>
            {translate('log.ui.loadingRecordedMetrics', 'Loading recorded metrics...')}
          </Text>
        </View>
      ) : null}

      {state.report.status === 'error' && report === undefined ? (
        state.report.errorCode === 'offline' ? (
          <EmptyState
            size="panel"
            tone="neutral"
            title={translate('log.ui.hostIsOffline', 'Host is offline')}
            description={translate('log.ui.hostIsOfflineDetail', 'Connect to this host to load usage metrics.')}
            action={{ label: translate('log.ui.retry', 'Retry'), onAction: refresh }}
          />
        ) : (
          <View style={[styles.card, styles.errorCard]} accessibilityRole="alert">
            <Text style={[styles.sans, styles.errorText]}>{state.report.error}</Text>
            <Button variant="outline" size="md" onPress={refresh}>
              {translate('log.ui.retry', 'Retry')}
            </Button>
          </View>
        )
      ) : null}

      {state.report.status === 'unavailable' && state.report.unavailable !== undefined ? (
        <EmptyState
          size="panel"
          tone={state.report.unavailable.unavailable === 'query-error' ? 'error' : 'neutral'}
          title={
            state.report.unavailable.unavailable === 'unsupported'
              ? translate('log.ui.metricsUnavailableOnHost', 'Metrics unavailable on this host')
              : state.report.unavailable.unavailable === 'no-data'
                ? translate('log.ui.nothingRecordedYet', 'Nothing recorded yet')
                : translate('log.ui.metricsCouldNotBeLoaded', 'Metrics could not be loaded')
          }
          description={
            state.report.unavailable.unavailable === 'unsupported'
              ? translate(
                  'log.ui.metricsUnavailableOnSharedHost',
                  'Per-organization host metrics are not enabled on shared signed-in hosts.',
                )
              : state.report.unavailable.detail
          }
          {...(state.report.unavailable.unavailable === 'query-error'
            ? { action: { label: translate('log.ui.retry', 'Retry'), onAction: refresh } }
            : {})}
        />
      ) : null}

      {report !== undefined &&
      state.report.status !== 'unavailable' &&
      !(state.report.status === 'error' && state.report.refreshError === undefined) ? (
        <>
          <View style={styles.summaryGrid}>
            <View style={styles.tile}>
              <Text style={[styles.sans, styles.dim]}>{translate('log.ui.totalTokens', 'Total tokens')}</Text>
              <Text style={[styles.sans, styles.tileValueBlue]}>
                {formatTokens(report.totals.totalTokens, { locale, translate })}
              </Text>
            </View>
            <View style={styles.tile}>
              <Text style={[styles.sans, styles.dim]}>{translate('log.ui.inputTokens', 'Input tokens')}</Text>
              <Text style={[styles.sans, styles.tileValue]}>
                {formatTokens(report.totals.inputTokens, { locale, translate })}
              </Text>
            </View>
            <View style={styles.tile}>
              <Text style={[styles.sans, styles.dim]}>{translate('log.ui.outputTokens', 'Output tokens')}</Text>
              <Text style={[styles.sans, styles.tileValue]}>
                {formatTokens(report.totals.outputTokens, { locale, translate })}
              </Text>
            </View>
            <View style={styles.tile}>
              <Text style={[styles.sans, styles.dim]}>{translate('log.ui.recordedIssues', 'Recorded issues')}</Text>
              <Text style={[styles.sans, report.totals.issueCount > 0 ? styles.tileValueYellow : styles.tileValue]}>
                {formatTokens(report.totals.issueCount, { locale, translate })}
              </Text>
            </View>
          </View>

          {report.timeline.length > 0 ? (
            <View style={styles.card}>
              <Text style={[styles.sans, styles.heading]}>{translate('log.ui.usageOverTime', 'Usage over time')}</Text>
              {report.pagination?.timelineHasMore === true ? (
                <Text style={[styles.sans, styles.warnText]}>
                  {translate(
                    'log.ui.partialTimelineBanner',
                    'Showing the latest {count} recorded {unit}buckets. Earlier history is omitted by the timeline limit.',
                    { count: report.timeline.length, unit: report.bucketUnit ? `${report.bucketUnit} ` : '' },
                  )}
                </Text>
              ) : null}
              {report.timeline.slice(-7).map((bucket) => (
                <View key={bucket.label} style={styles.barRow}>
                  <View style={styles.rowBetween}>
                    <Text style={[styles.sans, styles.dim]}>{bucket.label}</Text>
                    <Text style={[styles.sans, styles.value]}>
                      {formatTokens(bucket.totalTokens, { locale, translate })}
                    </Text>
                  </View>
                  <View style={styles.track}>
                    <View
                      style={[
                        styles.fill,
                        styles.fillBlue,
                        { width: `${barFraction(bucket.totalTokens, timelineMax) * 100}%` },
                      ]}
                    />
                  </View>
                </View>
              ))}
            </View>
          ) : null}

          <View style={styles.card}>
            <Text style={[styles.sans, styles.heading]}>
              {translate('log.ui.reportedCounters', 'Reported counters')}
            </Text>
            {[
              { label: translate('log.ui.cacheReads', 'Cache reads'), value: report.totals.cachedTokens },
              { label: translate('log.ui.reasoningTokens', 'Reasoning tokens'), value: report.totals.reasoningTokens },
              { label: translate('log.ui.usageEvents', 'Usage events'), value: report.totals.usageEventCount },
              {
                label: translate('log.ui.logAndSpanRecords', 'Log and span records'),
                value: report.totals.totalRecords,
              },
            ].map((counter) => (
              <View key={counter.label} style={styles.rowBetween}>
                <Text style={[styles.sans, styles.dim]}>{counter.label}</Text>
                <Text style={[styles.sans, styles.value]}>
                  {counter.value === undefined
                    ? translate('log.ui.notReported', 'Not reported')
                    : formatTokens(counter.value, { locale, translate })}
                </Text>
              </View>
            ))}
          </View>

          <View style={styles.card}>
            <Text style={[styles.sans, styles.heading]}>{dimensionOptionLabel(report.dimension, translate)}</Text>
            {report.groups.slice(0, 10).map((group) => {
              const unknown = group.key === 'unknown' || group.key === '';
              const selected = report.focus === group.key;
              const sessionMatch =
                !unknown && report.dimension === 'session' ? resolveSessionKey(group.key, sessionKeyIndex) : undefined;
              const title = unknown
                ? translate('log.ui.unattributed', 'Unattributed')
                : sessionMatch?.kind === 'match'
                  ? sessionMatch.session.name
                  : group.key;
              const pct = barFraction(group.totalTokens, report.totals.totalTokens) * 100;
              return (
                <Pressable
                  key={group.key}
                  disabled={unknown}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  onPress={() => setFocus(selected ? '' : group.key)}
                  style={[styles.groupButton, selected && styles.groupSelected]}
                >
                  <View style={styles.rowBetween}>
                    <Text style={[styles.sans, styles.text, styles.shrink]} numberOfLines={1}>
                      {title}
                    </Text>
                    <Text style={[styles.sans, styles.value]}>
                      {formatTokens(group.totalTokens, { locale, translate })}
                    </Text>
                  </View>
                  <View style={styles.track}>
                    <View style={[styles.fill, unknown ? styles.fillYellow : styles.fillBlue, { width: `${pct}%` }]} />
                  </View>
                </Pressable>
              );
            })}
          </View>

          {report.tools.length > 0 ? (
            <View style={styles.card}>
              <Text style={[styles.sans, styles.heading]}>
                {translate('log.ui.toolTokenSamples', 'Tool token samples')}
              </Text>
              {report.tools.map((tool) => (
                <View key={tool.name} style={styles.rowBetween}>
                  <Text style={[styles.sans, styles.text, styles.shrink]} numberOfLines={1}>
                    {tool.name}
                  </Text>
                  <Text style={[styles.sans, styles.dim]}>
                    {`${formatTokens(tool.calls, { locale, translate })} ${translate('log.ui.sampledCallsLower', 'sampled calls')} · ${formatTokens(tool.p90TotalTokens, { locale, translate })}`}
                  </Text>
                </View>
              ))}
            </View>
          ) : null}

          <View style={styles.card}>
            <View style={styles.rowBetween}>
              <Text style={[styles.sans, styles.heading, styles.shrink]}>
                {translate('log.ui.issuesToInvestigate', 'Issues to investigate')}
                {` · ${report.totals.issueCount}`}
              </Text>
              {issuesSupported ? (
                <View style={styles.actionsRow}>
                  <Pressable
                    accessibilityRole="button"
                    disabled={state.issues.status === 'loading'}
                    onPress={loadIssues}
                    style={styles.touchButton}
                  >
                    <Text style={[styles.sans, styles.text]}>
                      {state.issues.open
                        ? translate('log.ui.reloadDetails', 'Reload details')
                        : translate('log.ui.inspectIssues', 'Inspect issues')}
                    </Text>
                  </Pressable>
                  {state.issues.open ? (
                    <Pressable accessibilityRole="button" onPress={hideIssues} style={styles.touchButton}>
                      <Text style={[styles.sans, styles.dim]}>{translate('log.ui.hide', 'Hide')}</Text>
                    </Pressable>
                  ) : null}
                </View>
              ) : null}
            </View>

            {!issuesSupported ? (
              <Text style={[styles.sans, styles.dim]}>
                {translate(
                  'log.ui.issuesNotAvailableOnSource',
                  'Detailed issue inspection is not available from this host metrics source.',
                )}
              </Text>
            ) : state.issues.open ? (
              state.issues.status === 'loading' ? (
                <View style={styles.loadingBox}>
                  <Spinner />
                  <Text style={[styles.sans, styles.dim]}>
                    {translate('log.ui.readingRecordedIncidents', 'Reading recorded incidents...')}
                  </Text>
                </View>
              ) : state.issues.status === 'error' ? (
                <View style={[styles.banner, styles.errorCard]}>
                  <Text style={[styles.sans, styles.errorText]}>
                    {state.issues.error ??
                      translate('log.ui.issueDetailsCouldNotBeLoaded', 'Issue details could not be loaded.')}
                  </Text>
                  <Button variant="outline" size="sm" onPress={loadIssues}>
                    {translate('log.ui.retry', 'Retry')}
                  </Button>
                </View>
              ) : state.issues.status === 'unavailable' ? (
                <Text style={[styles.sans, styles.warnText]}>{state.issues.unavailable?.detail}</Text>
              ) : issueGroups.length === 0 ? (
                <Text style={[styles.sans, styles.dim]}>
                  {translate('log.ui.noIssuesDetected', 'No issues detected')}
                </Text>
              ) : (
                issueGroups.map((group) => (
                  <View key={group.key} style={styles.issueRow}>
                    <Text style={[styles.sans, styles.warnText]}>{`${group.occurrences}× ${group.detail}`}</Text>
                    <Text style={[styles.sans, styles.dim]}>{group.category}</Text>
                  </View>
                ))
              )
            ) : null}
          </View>
        </>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  root: {
    gap: 12,
  },
  card: {
    gap: 10,
    padding: 12,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.panel,
  },
  errorCard: {
    borderColor: theme.colors['edge-red'],
    backgroundColor: theme.colors['tint-red'],
  },
  banner: {
    gap: 8,
    padding: 10,
    borderRadius: 8,
    borderWidth: 1,
  },
  summaryGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  tile: {
    flexBasis: '48%',
    flexGrow: 1,
    gap: 4,
    padding: 12,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.panel,
  },
  tileValue: {
    fontSize: 18,
    fontWeight: '600',
    color: theme.colors.hi,
  },
  tileValueBlue: {
    fontSize: 18,
    fontWeight: '600',
    color: theme.colors.blue,
  },
  tileValueYellow: {
    fontSize: 18,
    fontWeight: '600',
    color: theme.colors.yellow,
  },
  rowBetween: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  shrink: {
    flexShrink: 1,
  },
  pillRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  pill: {
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: 12,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.deep,
  },
  pillActive: {
    borderColor: theme.colors.blue,
    backgroundColor: theme.colors['tint-blue'],
  },
  pillText: {
    color: theme.colors.dim,
  },
  pillTextActive: {
    color: theme.colors.hi,
    fontWeight: '600',
  },
  actionsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  touchButton: {
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: 12,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: theme.colors.border,
  },
  disabled: {
    opacity: 0.5,
  },
  loadingBox: {
    alignItems: 'center',
    gap: 8,
    paddingVertical: 16,
  },
  meterRow: {
    gap: 4,
  },
  barRow: {
    gap: 4,
  },
  track: {
    height: 6,
    borderRadius: 3,
    overflow: 'hidden',
    backgroundColor: theme.colors.border,
  },
  fill: {
    height: '100%',
    borderRadius: 3,
  },
  fillBlue: {
    backgroundColor: theme.colors.blue,
  },
  fillYellow: {
    backgroundColor: theme.colors.yellow,
  },
  fillRed: {
    backgroundColor: theme.colors.red,
  },
  fillNeutral: {
    backgroundColor: theme.colors.dim,
  },
  groupButton: {
    minHeight: 44,
    justifyContent: 'center',
    gap: 4,
    padding: 8,
    borderRadius: 8,
  },
  groupSelected: {
    backgroundColor: theme.colors['tint-blue'],
  },
  issueRow: {
    gap: 2,
    paddingVertical: 6,
    borderTopWidth: 1,
    borderTopColor: theme.colors.border,
  },
  sans: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: 14,
  },
  heading: {
    fontSize: 16,
    fontWeight: '600',
    color: theme.colors.hi,
  },
  label: {
    fontSize: 13,
    fontWeight: '500',
    color: theme.colors.dim,
  },
  text: {
    color: theme.colors.text,
  },
  value: {
    fontWeight: '600',
    color: theme.colors.hi,
  },
  dim: {
    color: theme.colors.dim,
  },
  warnText: {
    color: theme.colors.yellow,
  },
  errorText: {
    color: theme.colors.red,
  },
}));
