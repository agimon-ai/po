// The story panel replaces native modal chrome only.
import { Button, ChevronLeftIcon, fontOf, InfoStrip, Panel, PoNativeProvider } from '@agimon-ai/po-native-components';
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { ScrollView, Text, useWindowDimensions, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import type { WebTask, WebTaskSummary } from '../../../../../../types/webTasks';
import { tasksTab } from '../../activity-group/_lib/tasksTab.native';
import { timeboxWindow, type TasksSession } from '../../channel/_lib/tasksModel';
import { createTaskNavigation, type TaskRoute } from './taskNavigation';
import { NativeTaskJourney } from './TasksActivitySection.native';
const summary: WebTaskSummary = {
  total: 17,
  completed: 14,
  inProgress: 2,
  waiting: 1,
  failed: 0,
  pending: 0,
  recurring: 1,
  runningDelegations: 2,
};
const workspace: WebTask = {
  id: 6,
  subject: 'Verify disposable Space files, workflows and spreadsheets',
  description: 'Po is testing files in a temporary Space. It will remove the test files after verification.',
  activeForm: 'Checking spreadsheet access',
  owner: 'Workspace agent',
  status: 'in_progress',
  blockedBy: [],
};
const calendar: WebTask = {
  id: 7,
  subject: 'Verify Calendar and enabled services, confirm cleanup',
  description: 'Po is checking which services are still enabled.',
  owner: 'Calendar agent',
  status: 'in_progress',
  blockedBy: [],
};
const browser: WebTask = {
  id: 13,
  subject: 'Retest hosted browser close and provider response after approval for one paid prompt',
  description: 'Po will continue when cleanup is confirmed. This task does not authorize a paid prompt.',
  status: 'pending',
  blockedBy: [7],
};
const completed: WebTask[] = [
  [4, 'Check browser access'],
  [3, 'Check account access'],
  [2, 'Verify file permissions'],
  [1, 'Confirm service settings'],
  [5, 'Verify time zone'],
  [8, 'Inspect storage limits'],
  [9, 'Check workspace membership'],
  [10, 'Confirm test account'],
  [11, 'Review sharing settings'],
  [12, 'Check browser profile'],
  [14, 'Inspect session settings'],
  [15, 'Review spreadsheet access'],
  [16, 'Verify test folder'],
  [17, 'Check workflows'],
].map(([id, subject]) => ({ id: Number(id), subject: String(subject), status: 'completed', blockedBy: [] }));
const short: Record<number, string> = {
  6: 'Space files and workflows',
  7: 'Calendar and cleanup',
  13: 'Hosted browser retest',
};
const now = Date.parse('2026-06-12T01:00:00Z');
const timebox = { window: '00:00', zone: 'Australia/Sydney', anchor: '2026-06-01T00:00:00Z', target: 2 };
const routine: WebTask = {
  id: 18,
  delegation: { runId: 'latest', state: 'completed' },
  subject: 'Check service availability',
  status: 'pending',
  blockedBy: [],
  timebox,
  runs: {
    window: timeboxWindow(timebox, now).counter,
    count: 1,
    total: 23,
    lastDoneAt: '2026-06-11T23:00:00Z',
    lastNote: 'All services available',
  },
};

type Scene =
  | 'compact'
  | 'finished'
  | 'loading'
  | 'error'
  | 'empty'
  | 'list'
  | 'history'
  | 'daily'
  | 'running'
  | 'waiting'
  | 'dependency'
  | 'failure'
  | 'evidence'
  | 'outcome'
  | 'failedFirst'
  | 'unknown'
  | 'refreshing'
  | 'refreshFailure'
  | 'recurringOnly'
  | 'expired'
  | 'translated'
  | 'rollover';
const detail: Partial<Record<Scene, WebTask>> = {
  running: workspace,
  waiting: browser,
  dependency: calendar,
  failure: calendar,
  evidence: completed[2],
  outcome: workspace,
  expired: calendar,
  translated: workspace,
};

export function TaskJourneyMockup({ scene, dark = false }: { scene: Scene; dark?: boolean }) {
  const { height } = useWindowDimensions();
  useEffect(() => {
    UnistylesRuntime.setAdaptiveThemes(false);
    UnistylesRuntime.setTheme(dark ? 'dark' : 'light');
  }, [dark]);

  const sessionId = 'journey-' + scene;
  const failed = ['failure', 'expired', 'failedFirst'].includes(scene);
  const finished = scene === 'finished';
  const only = scene === 'recurringOnly';
  const selected = detail[scene];
  const initial: TaskRoute = selected
    ? { kind: 'detail', taskId: selected.id }
    : scene === 'daily' || scene === 'rollover'
      ? { kind: 'recurring' }
      : scene === 'history'
        ? { kind: 'history' }
        : { kind: 'list' };
  const [navigation] = useState(() => createTaskNavigation(sessionId, initial, tasksTab));
  const stack = useSyncExternalStore(
    (listener) => navigation.subscribe(listener),
    navigation.snapshot,
    navigation.snapshot,
  );
  const route = stack[stack.length - 1]!;
  const [preview, setPreview] = useState(
    !selected && !['list', 'empty', 'history', 'daily', 'rollover'].includes(scene),
  );
  const [notice, setNotice] = useState('');
  const [refreshed, setRefreshed] = useState(false);
  const [host] = useState(
    () =>
      slotPropsFixture({
        sessionId,
        slotData: {
          'subagents.open-run': [
            {
              pluginId: 'team',
              id: 'run',
              order: 1,
              data: {
                version: 1,
                createTab: tasksTab,
                resolveRun: async () => ({ state: 'available', tab: tasksTab() }),
              },
            },
          ],
        },
      }).props,
  );
  const [items] = useState(() =>
    [workspace, calendar, browser, ...completed].map((item): WebTask => {
      const complete = finished || item.status === 'completed' || (scene === 'outcome' && item.id === 6);
      const failure = failed && item.id === 7;
      const evidence = item.id === 2;
      const output = evidence
        ? 'Test file removed. No changes remain.'
        : complete && item.id === 6
          ? 'Files, workflows and spreadsheets passed verification. Po removed the temporary files.'
          : undefined;
      return {
        ...item,
        subject:
          scene === 'translated' && item.id === 6
            ? 'Xác minh các tệp tạm thời, quy trình làm việc và bảng tính trong không gian dùng thử trước khi xác nhận dọn dẹp'
            : item.subject,
        description: evidence
          ? 'Po confirmed that the test account could create, edit and remove a file.'
          : complete
            ? undefined
            : item.description,
        status: failure ? 'failed' : complete ? 'completed' : item.status,
        blockedBy: complete ? [] : item.blockedBy,
        ...(complete
          ? {
              startedAt: '2026-06-12T09:' + (evidence ? '12' : '18') + ':00Z',
              updatedAt: '2026-06-12T09:' + (evidence ? '14' : '26') + ':00Z',
            }
          : {}),
        ...([2, 6, 7].includes(item.id) && scene !== 'expired'
          ? {
              delegation: {
                runId: 'run-' + item.id,
                state: failure ? 'failed' : complete ? 'completed' : 'running',
                ...(output ? { result: { status: 'completed', output } } : {}),
              },
            }
          : {}),
      };
    }),
  );
  const shortRows = items.map((item) => ({ ...item, subject: short[item.id] ?? item.subject }));
  const rows = failed ? [shortRows[1]!, shortRows[0]!, ...shortRows.slice(2)] : shortRows;
  const graph: TasksSession = {
    rev: 1,
    tasks:
      scene === 'empty'
        ? []
        : only
          ? [routine]
          : [
              ...('taskId' in route && !preview
                ? items.map((item, index) => (item.id === route.taskId ? item : shortRows[index]!))
                : rows),
              routine,
            ],
    preview: only ? [] : rows.slice(0, 3),
    readState:
      scene === 'empty'
        ? 'empty'
        : scene === 'loading'
          ? 'loading'
          : scene === 'error' && !refreshed
            ? 'unavailable'
            : scene === 'refreshing'
              ? 'refreshing'
              : 'ready',
    ...(scene === 'refreshFailure' && !refreshed ? { refreshError: 'unavailable' } : {}),
    ...(scene === 'unknown' || scene === 'empty'
      ? {}
      : {
          summary: {
            ...summary,
            ...(finished
              ? { completed: 17, inProgress: 0, waiting: 0 }
              : only
                ? { total: 0, completed: 0, inProgress: 0, waiting: 0 }
                : {}),
          },
        }),
  };
  return (
    <PoNativeProvider style={{ minHeight: height }}>
      <ScrollView style={[styles.screen, { minHeight: height }]} contentContainerStyle={styles.frame}>
        <NativeTaskJourney
          host={{
            ...host,
            handoffComposerDraft: (draft) => setNotice('Unsent draft: ' + draft),
            openTransientTab: () => setNotice('Run opened.'),
          }}
          refresh={() => setRefreshed(true)}
          openTasks={(next) => {
            setPreview(false);
            navigation.push(next);
          }}
          graph={graph}
          sessionId={sessionId}
          clock={scene === 'rollover' ? now + 86400000 : now}
          nav={preview ? null : { ...navigation, depth: stack.length, route }}
          renderPanel={(title, body, actions) => (
            <Panel style={styles.panel}>
              <View style={styles.header}>
                {stack.length > 1 ? (
                  <Button size="icon" variant="ghost" accessibilityLabel="Back" onPress={() => navigation.back()}>
                    <ChevronLeftIcon size={20} />
                  </Button>
                ) : null}
                <Text accessibilityRole="header" style={styles.heading}>
                  {title}
                </Text>
                {actions}
              </View>
              {body}
              {notice ? <InfoStrip message={notice} /> : null}
            </Panel>
          )}
        />
      </ScrollView>
    </PoNativeProvider>
  );
}
const styles = StyleSheet.create((theme) => ({
  screen: { backgroundColor: theme.colors.bg },
  frame: { padding: theme.spacing(3) },
  panel: { gap: theme.spacing(3), padding: theme.spacing(4) },
  header: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2), justifyContent: 'space-between' },
  heading: {
    flexShrink: 1,
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    lineHeight: theme.lineHeight.lg,
    fontWeight: theme.fontWeight.semibold,
  },
}));
