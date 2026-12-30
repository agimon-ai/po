import { t } from '@agimon-ai/po-core/native';
import { Button, Dot, fontOf, Panel, SegmentedControl } from '@agimon-ai/po-native-components';
import { useCallback, useEffect, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import {
  type IssueSample,
  type MetricsBucket,
  type MetricsDimension,
  type MetricsPeriod,
  type MetricsReport,
  type MetricsUnavailable,
  NOT_INSTALLED,
  readIssues,
  readMetrics,
} from '../services/settingsApi';
import { SelectRow, StateRow } from './SettingsFields';
import { Group, Row, SectionPage } from './SettingsScreen';

/*
 * Tokens and recurring failures from Po's own logs, as po-log's web Metrics page reports them. The
 * charts are plain Views: a column per bucket and a bar per consumer, scaled to the largest value.
 */

// Label lists are read at render so they follow the language.
const periods = (): readonly { value: MetricsPeriod; label: string }[] => [
  { value: 'day', label: t('native.metrics.period.day', 'Past day') },
  { value: 'week', label: t('native.metrics.period.week', 'Past week') },
  { value: 'month', label: t('native.metrics.period.month', 'Past month') },
  { value: 'all', label: t('native.metrics.period.all', 'All history') },
];

const dimensions = (): readonly { value: MetricsDimension; label: string }[] => [
  { value: 'model', label: t('native.metrics.dimension.model', 'Model') },
  { value: 'provider', label: t('native.metrics.dimension.provider', 'Provider') },
  { value: 'agent', label: t('native.metrics.dimension.agent', 'Agent') },
  { value: 'session', label: t('native.metrics.dimension.session', 'Session') },
];

type Series = 'totalTokens' | 'inputTokens' | 'outputTokens';
const seriesOptions = (): readonly { value: Series; label: string }[] => [
  { value: 'totalTokens', label: t('native.metrics.series.total', 'Total') },
  { value: 'inputTokens', label: t('native.metrics.series.input', 'Input') },
  { value: 'outputTokens', label: t('native.metrics.series.output', 'Output') },
];

const PLOT_HEIGHT = 140;
/** More columns than this and only the first, middle and last name their bucket. */
const LABELLED_COLUMNS = 7;
const ISSUE_ROWS = 5;

/** The web's token format: 4.2M, 310.0k, 96. A field the hub did not send is unknown, not zero. */
export function formatTokens(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return t('native.metrics.notReported', 'Not reported');
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(Math.round(value));
}

function Timeline({ buckets }: { buckets: readonly MetricsBucket[] }) {
  const [series, setSeries] = useState<Series>('totalTokens');
  const [picked, setPicked] = useState<number>();
  const peak = buckets.reduce((highest, bucket) => Math.max(highest, bucket[series]), 0);
  const active = picked !== undefined && picked < buckets.length ? picked : buckets.length - 1;
  const bucket = buckets[active];
  return (
    <Panel style={styles.chartPanel}>
      <View style={styles.chartHead}>
        <Text style={styles.chartTitle}>{t('native.metrics.timeline', 'Usage over time')}</Text>
        <Text style={styles.dim}>{t('native.metrics.timeline.detail', 'Recorded tokens, not estimated spend.')}</Text>
      </View>
      <SegmentedControl
        accessibilityLabel={t('native.metrics.timeline.counter', 'Timeline token counter')}
        options={seriesOptions()}
        value={series}
        onValueChange={(value) => setSeries(value as Series)}
      />
      {buckets.length === 0 ? (
        <Text style={styles.dim}>{t('native.metrics.timeline.empty', 'Nothing recorded in this period.')}</Text>
      ) : (
        <View style={styles.plot}>
          <View style={styles.axis}>
            {[peak, peak / 2, 0].map((tick, index) => (
              <Text key={index} style={styles.axisText}>
                {formatTokens(tick)}
              </Text>
            ))}
          </View>
          <View
            style={styles.columns}
            accessibilityLabel={t('native.metrics.timeline.columns', 'tokens per bucket, peak {peak}', {
              peak: formatTokens(peak),
            })}
          >
            {buckets.map((entry, index) => {
              const labelled =
                buckets.length <= LABELLED_COLUMNS ||
                index === 0 ||
                index === buckets.length - 1 ||
                index === Math.floor(buckets.length / 2);
              return (
                <Pressable
                  key={`${entry.label}:${String(index)}`}
                  style={styles.column}
                  accessibilityRole="button"
                  accessibilityLabel={t('native.metrics.timeline.column', '{label}, {count} tokens', {
                    label: entry.label,
                    count: formatTokens(entry[series]),
                  })}
                  onPress={() => setPicked(index)}
                >
                  <View style={styles.columnTrack}>
                    <View
                      style={[
                        styles.bar,
                        { height: peak > 0 ? (entry[series] / peak) * PLOT_HEIGHT : 0 },
                        index === active && styles.barActive,
                      ]}
                    />
                  </View>
                  <Text style={styles.axisText} numberOfLines={1}>
                    {labelled ? entry.label : ' '}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      )}
      {bucket ? (
        <Text style={styles.dim}>
          {bucket.label} ·{' '}
          <Text style={styles.readout}>
            {t('native.metrics.tokensCount', '{count} tokens', { count: formatTokens(bucket[series]) })}
          </Text>{' '}
          ·{' '}
          {buckets.length === 1
            ? t('native.metrics.bucketOne', '{count} recorded bucket', { count: buckets.length })
            : t('native.metrics.bucketMany', '{count} recorded buckets', { count: buckets.length })}
        </Text>
      ) : null}
    </Panel>
  );
}

function GroupBar({
  name,
  tokens,
  share,
  issues,
  onPress,
  last,
}: {
  name: string;
  tokens: number;
  share: number;
  issues: number;
  onPress: () => void;
  last: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityHint={t('native.metrics.group.hint', 'Filters the page to this one')}
      onPress={onPress}
      style={({ pressed }) => [styles.field, !last && styles.divider, pressed && styles.pressed]}
    >
      <View style={styles.inline}>
        <Text style={[styles.title, styles.flex]} numberOfLines={1}>
          {name}
        </Text>
        <Text style={styles.value}>{formatTokens(tokens)}</Text>
      </View>
      <View style={styles.barTrack}>
        <View style={[styles.barFill, { width: `${Math.min(100, share)}%` }]} />
      </View>
      <View style={styles.inline}>
        <Text style={[styles.dim, styles.flex]}>
          {t('native.metrics.group.share', '{share}% of total', { share: share.toFixed(1) })}
        </Text>
        <Text style={styles.dim}>
          {issues === 1
            ? t('native.metrics.group.issueOne', '{count} issue', { count: issues })
            : t('native.metrics.group.issueMany', '{count} issues', { count: issues })}
        </Text>
      </View>
    </Pressable>
  );
}

export interface MetricsScreenProps {
  period: MetricsPeriod;
  dimension: MetricsDimension;
  focus?: string;
  report?: MetricsReport | MetricsUnavailable;
  issues: readonly IssueSample[];
  error?: string;
  onPeriod: (period: MetricsPeriod) => void;
  onDimension: (dimension: MetricsDimension) => void;
  onFocus: (focus: string | undefined) => void;
  onRetry: () => void;
}

export function MetricsScreen(props: MetricsScreenProps) {
  const { report } = props;
  const dimensionOptions = dimensions();
  const dimensionLabel =
    dimensionOptions.find((entry) => entry.value === props.dimension)?.label ??
    t('native.metrics.dimension.model', 'Model');
  return (
    <SectionPage lede={t('native.metrics.lede', "Tokens and recurring failures from Po's own logs on your computer.")}>
      <View
        style={styles.periods}
        accessibilityRole="radiogroup"
        accessibilityLabel={t('native.metrics.period', 'Metrics period')}
      >
        {periods().map((period) => (
          <Pressable
            key={period.value}
            accessibilityRole="radio"
            accessibilityState={{ selected: period.value === props.period }}
            onPress={() => props.onPeriod(period.value)}
            style={[styles.period, period.value === props.period && styles.periodOn]}
          >
            <Text style={period.value === props.period ? styles.periodOnText : styles.dim}>{period.label}</Text>
          </Pressable>
        ))}
      </View>

      {props.error ? (
        <Group label={t('native.metrics.notLoaded', 'Not loaded')}>
          <StateRow
            title={
              props.error === NOT_INSTALLED
                ? t('native.metrics.notInstalled', 'Metrics are not part of this copy of Po')
                : t('native.metrics.readFailed', "Po couldn't read the metrics just now")
            }
            {...(props.error === NOT_INSTALLED ? {} : { description: props.error })}
            {...(props.error === NOT_INSTALLED ? {} : { onRetry: props.onRetry })}
          />
        </Group>
      ) : report === undefined ? (
        <Group label={t('native.metrics.title', 'Metrics')}>
          <StateRow
            title={t('native.metrics.reading', 'Reading the metrics')}
            description={t('native.common.takesAMoment', 'This takes a moment.')}
          />
        </Group>
      ) : 'unavailable' in report ? (
        <Group label={t('native.metrics.title', 'Metrics')}>
          <StateRow title={t('native.metrics.empty', 'No metrics to show yet')} description={report.detail} />
        </Group>
      ) : (
        <>
          {report.focus ? (
            <Group label={t('native.metrics.filtered', 'Filtered')}>
              <Row
                title={report.focus}
                description={t('native.metrics.onlyThis', 'Only this {dimension}.', {
                  dimension: dimensionLabel.toLowerCase(),
                })}
                last
              >
                <Button variant="ghost" size="sm" onPress={() => props.onFocus(undefined)}>
                  {t('native.metrics.showAll', 'Show all')}
                </Button>
              </Row>
            </Group>
          ) : null}
          <View style={styles.tiles}>
            {(
              [
                [
                  t('native.metrics.tile.total', 'Total tokens'),
                  formatTokens(report.totals.totalTokens),
                  t('native.metrics.tile.total.hint', 'Provider-reported total'),
                ],
                [
                  t('native.metrics.tile.input', 'Input tokens'),
                  formatTokens(report.totals.inputTokens),
                  t('native.metrics.tile.input.hint', 'Reported input counter'),
                ],
                [
                  t('native.metrics.tile.output', 'Output tokens'),
                  formatTokens(report.totals.outputTokens),
                  t('native.metrics.tile.output.hint', 'Reported output counter'),
                ],
                [
                  t('native.metrics.tile.issues', 'Recorded issues'),
                  String(report.totals.issueCount),
                  t('native.metrics.tile.issues.hint', 'Detected in this selection'),
                ],
              ] as const
            ).map(([label, value, hint]) => (
              <Panel key={label} style={styles.tile}>
                <Text style={styles.dim}>{label}</Text>
                <Text style={styles.tileValue}>{value}</Text>
                <Text style={styles.tileHint}>{hint}</Text>
              </Panel>
            ))}
          </View>

          <Timeline buckets={report.timeline} />

          <Group
            label={t('native.metrics.counters', 'Reported counters')}
            hint={t(
              'native.metrics.counters.hint',
              'Independent counters from providers. They may overlap and need not add up to the total.',
            )}
          >
            {(
              [
                [t('native.metrics.counter.cache', 'Cache reads'), formatTokens(report.totals.cachedTokens)],
                [
                  t('native.metrics.counter.reasoning', 'Reasoning tokens'),
                  formatTokens(report.totals.reasoningTokens),
                ],
                [
                  t('native.metrics.counter.events', 'Usage events'),
                  report.totals.usageEventCount?.toLocaleString() ?? t('native.metrics.notReported', 'Not reported'),
                ],
                [t('native.metrics.counter.records', 'Log and span records'), formatTokens(report.totals.totalRecords)],
              ] as const
            ).map(([name, value], index) => (
              <Row key={name} title={name} last={index === 3}>
                <Text style={styles.value}>{value}</Text>
              </Row>
            ))}
          </Group>

          <Group
            label={t('native.metrics.tokensBy', 'Tokens by {dimension}', { dimension: dimensionLabel.toLowerCase() })}
            hint={t('native.metrics.tokensBy.hint', 'Largest recorded consumers. Tap a named row to filter.')}
          >
            <SelectRow
              title={t('native.metrics.groupBy', 'Group by')}
              value={props.dimension}
              options={dimensionOptions}
              onValueChange={(value) => props.onDimension(value as MetricsDimension)}
              last={report.groups.length === 0}
            />
            {report.groups.map((group, index) => (
              <GroupBar
                key={group.key}
                name={group.key}
                tokens={group.totalTokens}
                share={report.totals.totalTokens > 0 ? (group.totalTokens / report.totals.totalTokens) * 100 : 0}
                issues={group.issueCount}
                onPress={() => props.onFocus(group.key)}
                last={index === report.groups.length - 1}
              />
            ))}
          </Group>

          {report.tools.length === 0 ? null : (
            <Group
              label={t('native.metrics.tools', 'Tool token samples')}
              hint={t(
                'native.metrics.tools.hint',
                'Which tools take part in token-heavy turns? The value is the 90th percentile.',
              )}
            >
              {report.tools.map((tool, index) => (
                <Row
                  key={tool.name}
                  title={tool.name}
                  description={
                    <Text style={styles.mono}>
                      {t('native.metrics.tools.calls', '{count} calls', { count: tool.calls.toLocaleString() })}
                    </Text>
                  }
                  last={index === report.tools.length - 1}
                >
                  <Text style={styles.value}>{formatTokens(tool.p90TotalTokens)}</Text>
                </Row>
              ))}
            </Group>
          )}

          <Group
            label={t('native.metrics.issues', 'Issues')}
            hint={
              report.dimension === 'session' && report.focus
                ? t('native.metrics.issues.session', 'Recurring failures for session {session}.', {
                    session: report.focus,
                  })
                : t('native.metrics.issues.all', 'Recurring failures across all sessions in this period.')
            }
          >
            {props.issues.length === 0 ? (
              <Row
                title={t('native.metrics.issues.none', 'Nothing recurring')}
                description={t('native.metrics.issues.none.detail', 'No failures came back in this period.')}
                last
              />
            ) : (
              props.issues.slice(0, ISSUE_ROWS).map((issue, index, shown) => (
                <Row
                  key={issue.fingerprint}
                  title={issue.message}
                  description={
                    issue.occurrenceCount === 1
                      ? t('native.metrics.issue.once', '{count} time · {source}', {
                          count: String(issue.occurrenceCount),
                          source: issue.tool ?? issue.model ?? issue.category,
                        })
                      : t('native.metrics.issue.many', '{count} times · {source}', {
                          count: String(issue.occurrenceCount),
                          source: issue.tool ?? issue.model ?? issue.category,
                        })
                  }
                  last={index === shown.length - 1}
                >
                  <Dot tone="yellow" />
                </Row>
              ))
            )}
          </Group>
        </>
      )}
    </SectionPage>
  );
}

export function useMetrics(hostId?: string): MetricsScreenProps {
  const [period, setPeriod] = useState<MetricsPeriod>('week');
  const [dimension, setDimension] = useState<MetricsDimension>('model');
  const [focus, setFocus] = useState<string>();
  const [report, setReport] = useState<MetricsReport | MetricsUnavailable>();
  const [issues, setIssues] = useState<IssueSample[]>([]);
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setReport(undefined);
    setIssues([]);
    setError(undefined);
    void readMetrics(dimension, period, focus, hostId).then((read) => {
      if (!live) return;
      if ('error' in read) {
        setError(read.error);
        return;
      }
      setReport(read.report);
      if ('unavailable' in read.report) return;
      const canReadIssues =
        typeof read.report.issuesAvailable === 'boolean'
          ? read.report.issuesAvailable
          : read.report.source !== 'host-store' && read.report.transport === 'worker';
      if (!canReadIssues) return;
      void readIssues(
        read.report.dimension !== 'session' ? undefined : read.report.focus,
        {
          ...(read.report.startTime ? { startTime: read.report.startTime } : {}),
          ...(read.report.endTime ? { endTime: read.report.endTime } : {}),
        },
        ...(hostId === undefined ? ([] as const) : ([hostId] as const)),
      ).then((found) => {
        if (live) setIssues('samples' in found ? found.samples : []);
      });
    });
    return () => {
      live = false;
    };
  }, [dimension, period, focus, attempt, hostId]);
  return {
    period,
    dimension,
    ...(focus ? { focus } : {}),
    ...(report ? { report } : {}),
    issues,
    ...(error ? { error } : {}),
    onPeriod: setPeriod,
    onDimension: (next) => {
      setDimension(next);
      setFocus(undefined);
    },
    onFocus: setFocus,
    onRetry: useCallback(() => setAttempt((value) => value + 1), []),
  };
}

const styles = StyleSheet.create((theme) => {
  const sans = fontOf(theme.fontFamily.sans);
  const text = (size: 'sm' | 'base' | 'lg' | '2xl', color: string) => ({
    fontFamily: sans,
    fontSize: theme.fontSize[size],
    lineHeight: theme.lineHeight[size],
    color,
  });
  return {
    flex: { flex: 1 },
    dim: { ...text('sm', theme.colors.dim), lineHeight: theme.lineHeightRelaxed.sm },
    mono: { ...text('sm', theme.colors.dim), fontFamily: fontOf(theme.fontFamily.mono) },
    title: { ...text('base', theme.colors.hi), fontWeight: theme.fontWeight.medium },
    value: { ...text('base', theme.colors.hi), fontWeight: theme.fontWeight.semibold, fontVariant: ['tabular-nums'] },
    inline: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
    field: { gap: theme.spacing(2), paddingHorizontal: theme.spacing(4), paddingVertical: theme.spacing(3) },
    divider: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.colors['border-soft'] },
    pressed: { backgroundColor: theme.colors['border-soft'] },
    periods: { flexDirection: 'row', gap: theme.spacing(1.5), flexWrap: 'wrap' },
    period: {
      paddingHorizontal: theme.spacing(3),
      paddingVertical: theme.spacing(1.5),
      borderRadius: 999,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.colors.border,
    },
    periodOn: { borderColor: theme.colors.green, borderWidth: 1.5 },
    periodOnText: { ...text('sm', theme.colors.green), fontWeight: theme.fontWeight.semibold },
    tiles: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing(3) },
    tile: { width: '47%', flexGrow: 1, gap: 2, padding: theme.spacing(3) },
    tileValue: { ...text('2xl', theme.colors.hi), fontWeight: theme.fontWeight.semibold },
    tileHint: text('sm', theme.colors.faint),
    chartPanel: { gap: theme.spacing(4), padding: theme.spacing(4) },
    chartHead: { gap: 2 },
    chartTitle: { ...text('lg', theme.colors.hi), fontWeight: theme.fontWeight.semibold },
    plot: { flexDirection: 'row', gap: theme.spacing(2) },
    axis: { justifyContent: 'space-between', alignItems: 'flex-end', height: PLOT_HEIGHT, width: 44 },
    axisText: { ...text('sm', theme.colors.dim), fontVariant: ['tabular-nums'] },
    columns: { flex: 1, flexDirection: 'row', justifyContent: 'space-between' },
    column: { flex: 1, alignItems: 'center', gap: theme.spacing(1) },
    columnTrack: {
      height: PLOT_HEIGHT,
      width: '100%',
      justifyContent: 'flex-end',
      alignItems: 'center',
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: theme.colors.border,
    },
    bar: { width: '62%', backgroundColor: theme.colors.blue, borderTopLeftRadius: 4, borderTopRightRadius: 4 },
    barActive: { backgroundColor: theme.colors.cyan },
    readout: { color: theme.colors.blue, fontWeight: theme.fontWeight.semibold },
    barTrack: { height: 6, borderRadius: 3, overflow: 'hidden', backgroundColor: theme.colors.border },
    barFill: { height: '100%', borderRadius: 3, backgroundColor: theme.colors.blue },
  };
});
