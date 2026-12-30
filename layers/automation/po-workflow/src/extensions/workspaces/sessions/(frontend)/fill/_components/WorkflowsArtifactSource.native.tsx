import { useT } from '@agimon-ai/po-core/native';
import { Badge, ChevronDownIcon, ChevronUpIcon, fontOf, Spinner } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useState, useSyncExternalStore } from 'react';
import { Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { ArtifactSourcePanelProps } from '../../../../../../types/artifactSource';
import {
  type ArtifactRun,
  type ArtifactRunFile,
  artifactFileLabel,
  artifactRunStatus,
  artifactRunSummary,
  isArtifactRunOpen,
  workflowArtifactRuns,
} from '../../_lib/workflowArtifactSource';
import { setArtifactRunOpen, workflows } from '../../_lib/workflowsStore.native';

const subscribe = (listener: () => void) => {
  const subscription = workflows.store.subscribe(listener);
  return () => subscription.unsubscribe();
};

function RunningNativeIcon() {
  return <Spinner size="small" />;
}

/** Native Workflows section of Artifacts: one row per run that opens to its files, then its logs and working files. */
export function WorkflowsBodyNative({ sessionId, items, now, query, Row }: ArtifactSourcePanelProps) {
  const runs = useSyncExternalStore(subscribe, () => workflows.select(workflows.store.state, sessionId).runs);
  const chosen = useSyncExternalStore(
    subscribe,
    () => workflows.select(workflows.store.state, sessionId).artifactRunsOpen,
  );
  const view = workflowArtifactRuns(runs, items, sessionId, query);
  if (view.length === 0) return null;
  return (
    <View>
      {view.map((run, index) => (
        <NativeRunRow
          key={run.key}
          run={run}
          now={now}
          searching={query.trim() !== ''}
          open={isArtifactRunOpen(run.key, index, chosen, query)}
          onOpenChange={(open) => setArtifactRunOpen(sessionId, run.key, open)}
          Row={Row}
        />
      ))}
    </View>
  );
}

function NativeRunRow({
  run,
  now,
  searching,
  open,
  onOpenChange,
  Row,
}: {
  run: ArtifactRun;
  now: number;
  searching: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  Row: ArtifactSourcePanelProps['Row'];
}) {
  const t = useT();
  const [otherOpen, setOtherOpen] = useState(false);
  const status = artifactRunStatus(run, t);
  const summary = artifactRunSummary(run, now, t);
  const heading = (
    <View style={styles.heading}>
      <View style={styles.titleLine}>
        <Text style={styles.title}>{run.title}</Text>
        {run.state && status ? <Text style={[styles.status, styles[run.state]]}>{status}</Text> : null}
      </View>
      <Text style={styles.meta}>{summary}</Text>
    </View>
  );
  const upcoming =
    run.upcoming === 0
      ? undefined
      : run.upcoming === 1
        ? t('workflow.artifacts.upcomingOne', '1 more file to come')
        : t('workflow.artifacts.upcomingMany', '{count} more files to come', { count: run.upcoming });
  if (run.results.length + run.other.length === 0 && upcoming === undefined)
    return <View style={[styles.run, styles.trigger]}>{heading}</View>;
  const rows = (files: readonly ArtifactRunFile[]) =>
    files.map((file) => <NativeFileRow key={file.item.path} file={file} Row={Row} />);
  const Chevron = open ? ChevronUpIcon : ChevronDownIcon;
  const OtherChevron = otherOpen ? ChevronUpIcon : ChevronDownIcon;
  return (
    <View style={styles.run}>
      <Pressable
        testID={`workflow-artifacts-${run.key}`}
        accessibilityRole="button"
        accessibilityLabel={[run.title, status, summary].filter(Boolean).join(', ')}
        accessibilityState={{ expanded: open }}
        onPress={() => onOpenChange(!open)}
        style={styles.trigger}
      >
        {heading}
        <Chevron size={16} />
      </Pressable>
      {open ? (
        <View style={styles.files}>
          {rows(run.results)}
          {upcoming ? <Text style={[styles.meta, styles.upcoming]}>{upcoming}</Text> : null}
          {run.other.length === 0 ? null : run.results.length === 0 || searching ? (
            // With no results, the log is what the person came for; a search shows every match.
            rows(run.other)
          ) : (
            <>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t('workflow.artifacts.logsAndWork', 'Logs and working files')}
                accessibilityState={{ expanded: otherOpen }}
                onPress={() => setOtherOpen((current) => !current)}
                style={[styles.trigger, styles.other]}
              >
                <Text style={styles.otherLabel}>{t('workflow.artifacts.logsAndWork', 'Logs and working files')}</Text>
                <Text style={styles.meta}>{String(run.other.length)}</Text>
                <OtherChevron size={16} />
              </Pressable>
              {otherOpen ? rows(run.other) : null}
            </>
          )}
        </View>
      ) : null}
    </View>
  );
}

function NativeFileRow({ file, Row }: { file: ArtifactRunFile; Row: ArtifactSourcePanelProps['Row'] }) {
  const t = useT();
  return (
    <Row
      item={file.item}
      label={artifactFileLabel(file, t)}
      icon={file.activity === 'writing' ? RunningNativeIcon : undefined}
      badge={
        file.activity === 'writing' ? (
          <Badge tone="green">{t('workflow.ui.writing', 'Writing')}</Badge>
        ) : file.activity === 'review' ? (
          <Badge tone="magenta">{t('workflow.ui.review', 'Review')}</Badge>
        ) : undefined
      }
    />
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => {
  const text = { fontFamily: fontOf(theme.fontFamily.sans), color: theme.colors.dim } as const;
  return {
    run: { borderBottomWidth: 1, borderBottomColor: theme.colors['border-soft'] },
    trigger: {
      minHeight: 44,
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(2),
      paddingVertical: theme.spacing(3),
    },
    heading: { flex: 1, minWidth: 0, gap: theme.spacing(1) },
    titleLine: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'baseline', columnGap: theme.spacing(2) },
    title: { ...text, fontSize: theme.fontSize.base, fontWeight: '600', color: theme.colors.hi },
    status: { ...text, fontSize: theme.fontSize.sm, fontWeight: '600' },
    waiting: { color: theme.colors.magenta },
    running: { color: theme.colors.green },
    failed: { color: theme.colors.red },
    stopped: { color: theme.colors.dim },
    done: { color: theme.colors.dim },
    meta: { ...text, fontSize: theme.fontSize.sm },
    files: { gap: theme.spacing(1), paddingBottom: theme.spacing(3) },
    upcoming: { paddingHorizontal: theme.spacing(3), paddingVertical: theme.spacing(2) },
    other: { paddingHorizontal: theme.spacing(3) },
    otherLabel: { ...text, flex: 1, fontSize: theme.fontSize.base },
  };
});
